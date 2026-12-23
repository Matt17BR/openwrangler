import * as path from "path";
import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import type {
  DataBackend,
  CancelledResponse,
  ErrorResponse,
  LookupFile,
  OpenWranglerRequest,
  OpenWranglerResponse,
  RLibrary,
  SessionMetadata,
  SessionMode,
  SessionOpenedResponse,
  SessionSource
} from "../shared/protocol";
import { engineLabel, isReadOnlySource, isRemoteSource, rLibraries, sourceDisplayLabel } from "../shared/protocol";
import {
  isRecoveryViewContextId,
  RECOVERY_VIEW_CONTEXT_PREFIX,
  SNAPSHOT_VIEW_CONTEXT_PREFIX,
  type SessionPresentation,
  type SessionRecoveryContext,
  type SessionRecoveryMessage
} from "../shared/sessionRecovery";
import { canRequestLiveSessionMode, sessionModeAction } from "../shared/sessionMode";
import { encodeGridViewState, type GridViewState } from "../shared/viewState";
import type { SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import type { ProgressResponse } from "../shared/protocol";
import { stepReplaysOnEngine, type FileEngine } from "../shared/operations";
import type { RecipePlan } from "../shared/recipes";
import type {
  BridgeRequestOptions,
  FilePlanColumnMappingChooser,
  FileReconfigurationOptions,
  OpenWranglerBridge,
  SessionRuntimeReplacement
} from "./dataBridge";
import { configuredRLibrary, getSetting } from "./configuration";
import { rememberConfirmedFileConfiguration } from "./files/confirmedFileConfigurations";
import { ImportCancelledError, promptImportOptions } from "./files/importOptions";
import { dependencyGuardRecoveryGuidance } from "./pythonDependencyState";
import { automaticBackends } from "./pythonEnvironmentModel";
import { supportsRFileExecution } from "./r/rscriptPath";
import {
  RendererSynchronizationCoordinator,
  type ImportActivity,
  type RendererImportPreparation,
  type RendererSynchronizationIdentity
} from "./rendererSynchronizationCoordinator";
import { createSecureNonce } from "./secureNonce";
import { revealSideBar } from "./sideBarReveal";
import { decodeWebviewMessage } from "./webviewMessage";
import { describeLookupFile } from "./webviewPanelLookup";
import { recipePanelError, type EditorActionMessage } from "./webviewPanelActions";
import { renderOpenWranglerWebviewHtml } from "./webviewPanelHtml";
import {
  canChangeImportOptions,
  chooseEngineSwitchPlan,
  confirmCustomCodeRerun,
  correlateViewError,
  engineAdvisorTargetsFor,
  DEFAULT_ENGINE_ADVISOR_MIN_FILE_MB,
  DEFAULT_ENGINE_ADVISOR_THRESHOLD_MS,
  engineSwitchDescription,
  fetchGridBlockSize,
  fileEngine,
  fileSourceUri,
  isRecoveryForegroundRequest,
  modeName,
  panelRuntimeCleanupOptions,
  reconfigurationCancelledResponse,
  sameEngine,
  viewRequestIdProperty,
  withoutDatasetStats,
  type EngineSwitch
} from "./webviewPanelHelpers";

const RENDERER_SYNCHRONIZATION_ACK_TIMEOUT_MS = 5_000;

function sameSourceUri(left: vscode.Uri, right: vscode.Uri): boolean {
  if (left.scheme !== right.scheme || left.authority !== right.authority) return false;
  return process.platform === "win32"
    ? left.fsPath.toLowerCase() === right.fsPath.toLowerCase()
    : left.fsPath === right.fsPath;
}
const RETIRED_RENDERER_TEST_HTML =
  '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';"></head><body></body></html>';
export const SESSION_BOUND_EXPORT_DATA_COMMAND = "openWrangler.internal.exportSessionData";

interface PendingRuntimeReplacement {
  replacement: SessionRuntimeReplacement;
  rendererGeneration: number;
  context: SessionRecoveryContext;
  error?: ErrorResponse | CancelledResponse;
  refresh?: Promise<void>;
  attemptedContext?: SessionRecoveryContext;
  offer?: { message: SessionRecoveryMessage; snapshot: SessionOpenedResponse; isCurrent(): boolean };
}

interface FailedBackendChange {
  readonly source: SessionSource;
  readonly engine: FileEngine;
  readonly plan: NonNullable<FileReconfigurationOptions["plan"]>;
  readonly sessionId: string;
  readonly revision: number;
  readonly generation: number;
}

/** Resolves the coordinated bridge that runs a file with an engine. */
export type FileEngineBridgeSelector = (source: SessionSource, engine: FileEngine) => Promise<OpenWranglerBridge>;

export async function restoreEditorGroupAfterQuickPick(): Promise<void> {
  try {
    await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
  } catch {
    // Experimental forks may not expose this workbench command. Creating the
    // panel still works with their native Quick Input focus behavior.
  }
}

export class OpenWranglerPanel {
  private static activePanel: OpenWranglerPanel | undefined;
  private static readonly panels = new Set<OpenWranglerPanel>();
  private static fileEngineBridges: FileEngineBridgeSelector | undefined;
  private sessionId: string | undefined;
  private sessionRevision = 0;
  private snapshot: SessionOpenedResponse | undefined;
  private snapshotViewContextId: string | undefined;
  private snapshotOffer: { viewContextId: string; sent: boolean } | undefined;
  private latestPageViewRequestId: string | undefined;
  private opening: Promise<void> | undefined;
  private openResponse: OpenWranglerResponse | undefined;
  private importChangeTail: Promise<void> = Promise.resolve();
  private currentImportChangeTask: Promise<void> | undefined;
  private nativeImportCommand: Promise<boolean> | undefined;
  private runtimeDependencyInstallTask: Promise<void> | undefined;
  private failedBackendChange: FailedBackendChange | undefined;
  private sessionModeChangeTask: Promise<void> | undefined;
  private importChangeCancellation: vscode.CancellationTokenSource | undefined;
  private sessionOpenCancellation: vscode.CancellationTokenSource | undefined;
  private readonly forwardedRequests = new Map<
    Promise<void>,
    { generation: number | undefined; page?: { sessionId: string; requestId: string } }
  >();
  private pendingRuntimeReplacement: PendingRuntimeReplacement | undefined;
  private changingImportOptions = false;
  private importActivity: ImportActivity | undefined;
  private replacementSubscription: { dispose(): void } | undefined;
  private readonly rendererSync: RendererSynchronizationCoordinator;
  private codePreviewReveal: { sessionId: string; pending: boolean } | undefined;
  private unpublishedAuthoritativeSnapshot = false;
  private openAttemptGeneration = 0;
  private activeSessionOpenProgressGeneration: number | undefined;
  private activeProgressRequest: { token: symbol; cancel: () => void; published: boolean } | undefined;
  private engineAdvisorOfferedSession: string | undefined;
  private sessionOpenProgress:
    | {
        generation: number;
        stage: SessionOpenProgressStage;
      }
    | undefined;
  private sessionOpenProgressPublication: Promise<void> = Promise.resolve();
  private closing: Promise<OpenWranglerResponse> | undefined;
  private disposed = false;
  private disposeNotified = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private bridge: OpenWranglerBridge,
    private source: SessionSource,
    private backend?: DataBackend,
    openImmediately = true,
    private backendPreference: DataBackend | "auto" = backend ?? "auto",
    private readonly initialMode?: SessionMode,
    private rLibrary?: RLibrary,
    private readonly onDispose?: () => void | Promise<void>
  ) {
    this.panel.iconPath = {
      light: vscode.Uri.joinPath(this.context.extensionUri, "media", "action-icon-light.svg"),
      dark: vscode.Uri.joinPath(this.context.extensionUri, "media", "action-icon-dark.svg")
    };
    this.panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(path.join(this.context.extensionPath, "media"))]
    };
    this.rendererSync = new RendererSynchronizationCoordinator({
      postMessage: (message) => {
        if (
          message &&
          typeof message === "object" &&
          "kind" in message &&
          (message.kind === "sessionOpened" || message.kind === "stepPreview" || message.kind === "planUpdated")
        ) {
          const response = message as Extract<
            OpenWranglerResponse,
            { kind: "sessionOpened" | "stepPreview" | "planUpdated" }
          >;
          const state = this.bridge.getViewState?.(response.metadata.sessionId);
          const viewState = state && encodeGridViewState(state);
          if (state && !viewState) return Promise.resolve(false);
          const publication = { ...response, ...(viewState ? { viewState } : {}) };
          if (response.kind !== "sessionOpened") return this.panel.webview.postMessage(publication);
          const presentation = this.bridge.getSessionPresentation?.(response.metadata.sessionId);
          let rendererPresentation: Omit<SessionPresentation, "code"> | undefined;
          if (
            presentation?.sessionId === response.metadata.sessionId &&
            presentation.revision === response.metadata.revision
          ) {
            const { code: _code, ...rest } = presentation;
            rendererPresentation = rest;
          }
          const offer =
            this.snapshotOffer && !this.snapshotOffer.sent
              ? this.snapshotOffer
              : { viewContextId: `${SNAPSHOT_VIEW_CONTEXT_PREFIX}${createSecureNonce()}`, sent: false };
          this.snapshotOffer = offer;
          offer.sent = true;
          const offeredViewContextId = offer.viewContextId;
          this.latestPageViewRequestId = undefined;
          this.snapshotViewContextId = undefined;
          if (this.sessionId) this.bridge.setViewContext?.(this.sessionId, undefined);
          return this.panel.webview.postMessage({
            ...publication,
            offeredViewContextId,
            ...(rendererPresentation ? { presentation: rendererPresentation } : {})
          });
        }
        return this.panel.webview.postMessage(message);
      },
      replaceRenderer: () => {
        this.panel.webview.html = this.renderHtml();
      },
      isVisible: () => this.panel.visible,
      getSnapshot: () => this.snapshot,
      prepareSnapshot: () => this.prepareSnapshot(),
      getOpenResponse: () => this.openResponse,
      isSnapshotPending: () => this.currentRuntimeReplacement() !== undefined,
      isImportBusy: () => this.changingImportOptions,
      importActivity: () => this.importActivity,
      ensureSessionOpen: () => this.open(),
      clearStepInspection: () => {
        if (this.sessionId) this.bridge.clearStepInspection?.(this.sessionId);
      },
      layoutTransitionPending: () => this.codePreviewLayoutTransitionPending(),
      didSynchronize: (synchronization) => this.revealCodePreviewAfterRendererSynchronization(synchronization),
      didPublishAuthoritativeSnapshot: () => {
        this.unpublishedAuthoritativeSnapshot = false;
        const pending = this.currentRuntimeReplacement();
        if (pending) {
          pending.context = this.recoveryContext(null);
          pending.error = undefined;
          pending.offer = undefined;
          this.scheduleRecoveryRefresh();
        }
      },
      reportDiagnostic: (message) => this.bridge.reportDiagnostic?.(message)
    });
    this.subscribeToRuntimeReplacement();
    this.panel.webview.onDidReceiveMessage(
      (message: unknown) => this.handleMessage(message),
      undefined,
      this.disposables
    );
    this.rendererSync.replaceRenderer();
    this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
    this.panel.onDidChangeViewState(
      ({ webviewPanel }) => {
        if (webviewPanel.active) this.activate();
        else if (!webviewPanel.visible) this.deactivate();
        else this.scheduleRendererStartupRecovery();
      },
      undefined,
      this.disposables
    );
    OpenWranglerPanel.panels.add(this);
    if (this.panel.active) this.activate();
    if (openImmediately) void this.open();
  }

  static sendEditorAction(message: EditorActionMessage): boolean {
    const target =
      "expectedSessionId" in message && typeof message.expectedSessionId === "string"
        ? OpenWranglerPanel.visiblePanelForSession(message.expectedSessionId)
        : OpenWranglerPanel.activePanel;
    if (!target?.panel.visible) return false;
    if (message.action === "openOperation" || message.action === "editLatest") {
      target.panel.reveal(target.panel.viewColumn, false);
    }
    void target.postRendererMessage({ kind: "editorAction", ...message });
    return true;
  }

  static async sendEditorActionForSession(
    message: EditorActionMessage & { expectedSessionId: string; expectedRevision: number }
  ): Promise<boolean> {
    let target = OpenWranglerPanel.visiblePanelForSession(message.expectedSessionId);
    if (
      !target ||
      target.snapshot?.metadata.sessionId !== message.expectedSessionId ||
      target.snapshot.metadata.revision !== message.expectedRevision
    ) {
      return false;
    }
    if (!target.hasHydratedRenderer()) {
      const synchronized = await OpenWranglerPanel.ensurePanelSynchronizedForSession(
        message.expectedSessionId,
        Date.now() + RENDERER_SYNCHRONIZATION_ACK_TIMEOUT_MS
      );
      if (!synchronized) return false;
      target = OpenWranglerPanel.visiblePanelForSession(message.expectedSessionId);
    }
    if (
      !target ||
      !target.hasHydratedRenderer() ||
      target.snapshot?.metadata.sessionId !== message.expectedSessionId ||
      target.snapshot.metadata.revision !== message.expectedRevision
    ) {
      return false;
    }
    if (message.action === "openOperation" || message.action === "editLatest") {
      target.panel.reveal(target.panel.viewColumn, false);
    }
    if (message.action === "openDatasetSummary") target.panel.reveal(target.panel.viewColumn, false);
    return target.postRendererMessage({ kind: "editorAction", ...message });
  }

  private static visiblePanelForSession(sessionId: string): OpenWranglerPanel | undefined {
    const matches = [...OpenWranglerPanel.panels].filter(
      (panel) => !panel.disposed && panel.panel.visible && panel.sessionId === sessionId
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  static retireRendererForSessionForTesting(sessionId: string): boolean {
    if (process.env.OPEN_WRANGLER_EXTENSION_TESTS !== "1") return false;
    const target = OpenWranglerPanel.visiblePanelForSession(sessionId);
    if (!target?.hasHydratedRenderer()) return false;
    // Replace only the physical document while keeping the host receipt,
    // session, and runtime intact to reproduce a silently retired webview.
    target.panel.webview.html = RETIRED_RENDERER_TEST_HTML;
    return true;
  }

  static async disposePanelForSession(sessionId: string): Promise<OpenWranglerResponse | undefined> {
    const target = [...OpenWranglerPanel.panels].find((panel) => panel.sessionId === sessionId);
    if (!target) return undefined;
    target.dispose();
    target.panel.dispose();
    return target.closing;
  }

  static async synchronizePanelForSession(sessionId: string): Promise<boolean> {
    const target = [...OpenWranglerPanel.panels].find((panel) => panel.sessionId === sessionId);
    if (!target?.rendererSync.rendererReady || target.disposed) return false;
    target.invalidateRendererSynchronization();
    await target.enqueueRendererSynchronization(false);
    const synchronization = target.rendererSync.currentSynchronization;
    if (!synchronization) return false;
    return target.waitForRendererSynchronizationAcknowledgement(synchronization.syncId);
  }

  static async ensurePanelSynchronizedForSession(
    sessionId: string,
    deadlineMs = Number.POSITIVE_INFINITY
  ): Promise<boolean> {
    const target = [...OpenWranglerPanel.panels].find((panel) => panel.sessionId === sessionId);
    if (!target?.isRendererSynchronizableForSession(sessionId)) return false;

    const current = target.rendererSync.currentSynchronization;
    if (current?.sessionId === sessionId && current.revision === target.snapshot?.metadata.revision) {
      const acknowledged = await target.waitForRendererSynchronizationAcknowledgement(current.syncId, deadlineMs);
      if (acknowledged && target.rendererSync.currentSynchronization === current && target.hasHydratedRenderer()) {
        return true;
      }
      if (target.hasHydratedRenderer()) return true;
      if (!target.isRendererSynchronizableForSession(sessionId)) return false;
      // A concurrent renderer pull may have replaced the marker while waiting.
      // Never retire that newer generation.
      if (target.rendererSync.currentSynchronization !== current) return target.hasHydratedRenderer();
    }

    if (Date.now() >= deadlineMs) return false;
    target.invalidateRendererSynchronization();
    await target.enqueueRendererSynchronization(false);
    const synchronization = target.rendererSync.currentSynchronization;
    if (
      !synchronization ||
      synchronization.sessionId !== sessionId ||
      synchronization.revision !== target.snapshot?.metadata.revision
    ) {
      return false;
    }
    const acknowledged = await target.waitForRendererSynchronizationAcknowledgement(synchronization.syncId, deadlineMs);
    return (
      acknowledged && target.rendererSync.currentSynchronization === synchronization && target.hasHydratedRenderer()
    );
  }

  static panelSynchronizableForSession(sessionId: string): boolean {
    const target = [...OpenWranglerPanel.panels].find((panel) => panel.sessionId === sessionId);
    return target?.isRendererSynchronizableForSession(sessionId) ?? false;
  }

  static async previewStepForSessionForTesting(
    request: Extract<OpenWranglerRequest, { kind: "previewStep" }>
  ): Promise<SessionOpenedResponse | undefined> {
    const target = [...OpenWranglerPanel.panels].find((panel) => panel.sessionId === request.sessionId);
    if (!target?.rendererSync.rendererReady || target.disposed) return undefined;
    await target.forward(request);
    return target.snapshot?.metadata.draftStep?.id === request.step.id &&
      target.snapshot.metadata.revision > request.revision
      ? target.snapshot
      : undefined;
  }

  static panelHydratedForSession(sessionId: string): boolean {
    const target = [...OpenWranglerPanel.panels].find((panel) => panel.sessionId === sessionId);
    return Boolean(
      target && !target.disposed && !target.opening && target.sessionId === sessionId && target.hasHydratedRenderer()
    );
  }

  static panelSynchronizationReceiptForSession(
    sessionId: string
  ): Readonly<{ syncId: string; sessionId: string; revision: number; layoutTransitionPending: boolean }> | undefined {
    const target = [...OpenWranglerPanel.panels].find((panel) => panel.sessionId === sessionId);
    const synchronization = target?.rendererSync.currentSynchronization;
    return target?.hasHydratedRenderer() &&
      synchronization?.sessionId === sessionId &&
      synchronization.revision !== null
      ? {
          syncId: synchronization.syncId,
          sessionId: synchronization.sessionId,
          revision: synchronization.revision,
          layoutTransitionPending: synchronization.layoutTransitionPending
        }
      : undefined;
  }

  static openResponseForTesting(): OpenWranglerResponse | undefined {
    return OpenWranglerPanel.activePanel?.openResponse ?? [...OpenWranglerPanel.panels].at(-1)?.openResponse;
  }

  static observeNextNotebookPanelOpenForTesting(expected: {
    uri: string;
    variableName: string;
  }): () => OpenWranglerResponse | undefined {
    const { uri, variableName } = expected;
    const previousPanels = new WeakSet(OpenWranglerPanel.panels);
    let observed: OpenWranglerPanel | undefined;
    return () => {
      const matches = [...OpenWranglerPanel.panels].filter(
        (panel) =>
          !previousPanels.has(panel) &&
          panel.source.kind === "notebookVariable" &&
          panel.source.uri === uri &&
          panel.source.variableName === variableName
      );
      if (matches.length > 1) {
        throw new Error("More than one new notebook panel matches the observed opening.");
      }
      observed ??= matches[0];
      return observed && matches[0] === observed && !observed.disposed && observed.openAttemptGeneration === 1
        ? observed.openResponse
        : undefined;
    };
  }

  static changeActiveImportOptions(): Promise<boolean> {
    const active = OpenWranglerPanel.activePanel;
    if (!active?.panel.active || !canChangeImportOptions(active.source)) return Promise.resolve(false);
    return active.runNativeImportOptionsCommand();
  }

  /** The focused file panel that can preview a saved recipe in place, when it is idle. */
  static activeRecipeTarget(): { readonly sourceLabel: string; readonly engine: FileEngine } | undefined {
    const target = OpenWranglerPanel.activePanel;
    if (
      !target ||
      target.disposed ||
      !target.panel.active ||
      target.opening ||
      !target.sessionId ||
      !target.snapshot ||
      target.changingImportOptions ||
      target.sessionModeChangeTask ||
      target.currentRuntimeReplacement()
    )
      return undefined;
    const metadata = target.snapshot.metadata;
    if (metadata.source.kind !== "file" || isReadOnlySource(metadata.source)) return undefined;
    if (target.bridge.getSessionPresentation?.(target.sessionId)?.copiedPlanPending) return undefined;
    const engine = fileEngine(metadata);
    if (!engine) return undefined;
    return { sourceLabel: metadata.source.label, engine };
  }

  /** Applies a saved recipe to the focused file session as a copied-plan preview. */
  static async applyRecipeToActiveFile(
    recipe: RecipePlan,
    targetEngine: FileEngine,
    chooseColumnMapping: FilePlanColumnMappingChooser
  ): Promise<ErrorResponse | undefined> {
    const target = OpenWranglerPanel.activePanel;
    if (!target || !OpenWranglerPanel.activeRecipeTarget())
      return recipePanelError(
        "recipe_target_unavailable",
        "Open a data file in Open Wrangler before applying a recipe to the active file."
      );
    return target.applyRecipe(recipe, targetEngine, chooseColumnMapping);
  }

  /** Reopens an already-open file session matching a source URI, or reports no match. */
  static async applyRecipeToMatchingSourceFile(
    sourceUri: string,
    recipe: RecipePlan,
    targetEngine: FileEngine,
    chooseColumnMapping: FilePlanColumnMappingChooser
  ): Promise<{ readonly matched: boolean; readonly failure?: ErrorResponse }> {
    let requested: vscode.Uri;
    try {
      requested = vscode.Uri.parse(sourceUri, true);
    } catch {
      return { matched: false };
    }
    if (requested.scheme !== "file" && requested.scheme !== "vscode-remote") return { matched: false };
    const matches = [...OpenWranglerPanel.panels].filter((panel) => {
      if (panel.disposed || !panel.sessionId || !panel.snapshot) return false;
      try {
        const current = fileSourceUri(panel.snapshot.metadata.source);
        return current !== undefined && sameSourceUri(current, requested);
      } catch {
        return false;
      }
    });
    const target = matches.find((panel) => panel.panel.visible) ?? matches[0];
    if (!target) return { matched: false };
    target.panel.reveal(target.panel.viewColumn, false);
    target.activate();
    const failure = await target.applyRecipe(recipe, targetEngine, chooseColumnMapping);
    return failure ? { matched: true, failure } : { matched: true };
  }

  static create(
    context: vscode.ExtensionContext,
    bridge: OpenWranglerBridge,
    source: SessionSource,
    backend?: DataBackend,
    backendPreference: DataBackend | "auto" = backend ?? "auto",
    initialMode?: SessionMode,
    rLibrary?: RLibrary,
    onDispose?: () => void | Promise<void>
  ): OpenWranglerPanel {
    const panel = vscode.window.createWebviewPanel(
      "openWrangler.session",
      `Open Wrangler: ${sourceDisplayLabel(source)}`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(path.join(context.extensionPath, "media"))]
      }
    );

    return new OpenWranglerPanel(
      panel,
      context,
      bridge,
      source,
      backend,
      true,
      backendPreference,
      initialMode,
      rLibrary,
      onDispose
    );
  }

  async open(): Promise<void> {
    if (this.opening) return this.opening;
    if (this.disposed || this.sessionId) return;
    if (this.backend === "r" && this.rLibrary === undefined) {
      this.rLibrary = configuredRLibrary(this.source.uri ? vscode.Uri.parse(this.source.uri) : undefined);
    }
    const { pageSize, columnLimit } = fetchGridBlockSize(this.backend);
    const isFile = this.source.kind === "file" || this.source.kind === "documentVariable";
    const mode = isReadOnlySource(this.source)
      ? "viewing"
      : (this.initialMode ??
        getSetting<"editing" | "viewing">(
          isFile ? "fileStartMode" : "notebookStartMode",
          isFile ? "editing" : "viewing"
        ));
    const generation = ++this.openAttemptGeneration;
    this.engineAdvisorOfferedSession = undefined;
    const reportsNotebookOpenProgress = this.source.kind === "notebookVariable";
    if (reportsNotebookOpenProgress) this.activeSessionOpenProgressGeneration = generation;
    const cancellation = new vscode.CancellationTokenSource();
    this.sessionOpenCancellation?.cancel();
    this.sessionOpenCancellation?.dispose();
    this.sessionOpenCancellation = cancellation;
    const opening = this.forward(
      {
        kind: "openSession",
        source: this.source,
        backend: this.backend,
        ...(this.backend === "r" ? { rLibrary: this.rLibrary } : {}),
        pageSize,
        columnOffset: 0,
        columnLimit,
        mode
      },
      undefined,
      {
        // KernelBridge treats this as a host-only detach signal. It never
        // forwards cancellation to Jupyter's executeCode token.
        cancellation: cancellation.token,
        backendPreference: this.backendPreference,
        ...(reportsNotebookOpenProgress
          ? { onOpenProgress: (stage: SessionOpenProgressStage) => this.updateSessionOpenProgress(generation, stage) }
          : {})
      },
      generation
    );
    this.opening = opening;
    try {
      await opening;
    } finally {
      await this.clearSessionOpenProgress(generation);
      if (this.opening === opening) this.opening = undefined;
      if (this.sessionOpenCancellation === cancellation) {
        this.sessionOpenCancellation = undefined;
        cancellation.dispose();
      }
    }
  }

  /** Registers how panels reach each file engine's runtime; the file commands own the bridges. */
  static registerFileEngineBridges(selector: FileEngineBridgeSelector): vscode.Disposable {
    OpenWranglerPanel.fileEngineBridges = selector;
    return {
      dispose: () => {
        if (OpenWranglerPanel.fileEngineBridges === selector) OpenWranglerPanel.fileEngineBridges = undefined;
      }
    };
  }

  private subscribeToRuntimeReplacement(): void {
    this.replacementSubscription?.dispose();
    this.replacementSubscription = this.bridge.onDidReplaceRuntime?.((replacement) => {
      if (this.disposed || this.sessionId !== replacement.sessionId || !replacement.isCurrent()) return;
      this.pendingRuntimeReplacement = {
        replacement,
        rendererGeneration: this.rendererSync.rendererGeneration,
        context: this.recoveryContext(null)
      };
      this.rendererSync.invalidate();
      this.rendererSync.clearStartupRecoveryTimer();
      // Let the reporting request enrol before deciding whether an idle read is needed.
      void Promise.resolve().then(() => this.scheduleRecoveryRefresh());
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failedBackendChange = undefined;
    this.pendingRuntimeReplacement = undefined;
    this.openAttemptGeneration += 1;
    this.activeSessionOpenProgressGeneration = undefined;
    this.sessionOpenProgress = undefined;
    this.sessionOpenCancellation?.cancel();
    this.sessionOpenCancellation?.dispose();
    this.sessionOpenCancellation = undefined;
    this.importChangeCancellation?.cancel();
    this.importChangeCancellation?.dispose();
    this.importChangeCancellation = undefined;
    this.rendererSync.dispose();
    OpenWranglerPanel.panels.delete(this);
    this.deactivate();
    const pendingLifecycle: Promise<unknown>[] = [];
    if (this.sessionId) {
      this.closing = this.bridge.request(
        {
          kind: "closeSession",
          sessionId: this.sessionId,
          revision: this.sessionRevision
        },
        panelRuntimeCleanupOptions()
      );
      void this.closing.catch(() => undefined);
      pendingLifecycle.push(this.closing);
      this.sessionId = undefined;
    }
    if (this.opening) pendingLifecycle.push(this.opening);
    this.replacementSubscription?.dispose();
    this.replacementSubscription = undefined;
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
    if (pendingLifecycle.length === 0) {
      this.notifyDisposed();
    } else {
      void Promise.allSettled(pendingLifecycle).then(() => this.notifyDisposed());
    }
  }

  private notifyDisposed(): void {
    if (this.disposeNotified) return;
    this.disposeNotified = true;
    try {
      const result = this.onDispose?.();
      if (result instanceof Promise) void result.catch(() => undefined);
    } catch {
      // Cleanup callbacks must not escape editor disposal.
    }
  }

  private async handleMessage(message: unknown): Promise<void> {
    const decoded = decodeWebviewMessage(message, {
      sessionId: this.sessionId,
      sessionRevision: this.sessionRevision,
      snapshot: this.snapshot
    });
    if (!decoded) {
      return;
    }

    if (decoded.kind === "ready") {
      this.rendererSync.rendererStarted(true);
      const recovery = this.currentRuntimeReplacement();
      if (recovery) {
        this.latestPageViewRequestId = undefined;
        this.snapshotViewContextId = undefined;
        recovery.context = this.recoveryContext(null);
        recovery.error = undefined;
        recovery.offer = undefined;
      }
      await this.publishSessionOpenProgress();
      if (!this.rendererSync.rendererReady) return;
      await this.enqueueRendererSynchronization(true);
      this.rendererSync.scheduleStartupRecovery();
      this.publishPendingRecoveryOffer();
      return;
    }

    if (decoded.kind === "webviewFailure") {
      this.bridge.reportDiagnostic?.(
        decoded.phase === "message"
          ? "Open Wrangler webview message handling stopped. A renderer reload was offered."
          : "Open Wrangler webview rendering stopped. A renderer reload was offered."
      );
      return;
    }

    if (decoded.kind === "requestSessionSnapshot") {
      this.rendererSync.rendererStarted();
      await this.publishSessionOpenProgress();
      if (!this.rendererSync.rendererReady) return;
      await this.enqueueRendererSynchronization(false);
      this.rendererSync.scheduleStartupRecovery();
      this.publishPendingRecoveryOffer();
      return;
    }

    if (decoded.kind === "rendererSynchronized") {
      this.rendererSync.acknowledge(decoded);
      return;
    }

    if (decoded.kind === "rendererRetiring") {
      this.rendererSync.retire(decoded);
      return;
    }

    if (decoded.kind === "setViewContext") {
      if (isRecoveryViewContextId(decoded.viewContextId) && decoded.viewContextId !== this.snapshotViewContextId) {
        const pending = this.currentRuntimeReplacement();
        const offer = pending?.offer;
        if (
          this.sessionModeChangeTask ||
          !offer ||
          offer.message.offeredViewContextId !== decoded.viewContextId ||
          !offer.isCurrent()
        )
          return;
        this.pendingRuntimeReplacement = undefined;
        this.snapshotOffer = undefined;
        this.snapshot = offer.snapshot;
        this.sessionRevision = offer.snapshot.metadata.revision;
        if (offer.message.result?.kind === "stepPreview" || offer.message.result?.kind === "planUpdated") {
          this.latestPageViewRequestId = undefined;
        }
        this.snapshotViewContextId = decoded.viewContextId;
        this.bridge.setViewContext?.(pending.replacement.sessionId, decoded.viewContextId);
        const persistence = decoded.state
          ? this.bridge.updateViewState?.(pending.replacement.sessionId, decoded.state)
          : undefined;
        void this.rendererSync.synchronizeAcceptedSnapshot();
        await persistence;
        return;
      }
      if (decoded.state) return;
      if (this.snapshotOffer) {
        if (!this.snapshotOffer.sent || decoded.viewContextId !== this.snapshotOffer.viewContextId) return;
      } else if (
        decoded.viewContextId.startsWith(SNAPSHOT_VIEW_CONTEXT_PREFIX) &&
        decoded.viewContextId !== this.snapshotViewContextId
      ) {
        return;
      }
      const pending = this.currentRuntimeReplacement();
      const currentForeground = [...this.forwardedRequests.values()].some(
        ({ generation }) => generation === this.rendererSync.rendererGeneration
      );
      if (pending && pending.rendererGeneration !== this.rendererSync.rendererGeneration && currentForeground) return;
      this.snapshotOffer = undefined;
      this.snapshotViewContextId = decoded.viewContextId;
      if (this.sessionId) this.bridge.setViewContext?.(this.sessionId, decoded.viewContextId);
      if (pending?.context.request === null && !currentForeground) {
        pending.context = this.recoveryContext(null);
        pending.offer = undefined;
        this.scheduleRecoveryRefresh();
      }
      return;
    }

    if (decoded.kind === "cancelViewRequests") {
      if (this.sessionId && decoded.viewRequestIds.length) {
        this.bridge.cancelViewRequests?.(this.sessionId, decoded.viewRequestIds);
      }
      return;
    }

    if (decoded.kind === "prioritizeViewRequest") {
      if (this.sessionId) this.bridge.prioritizeViewRequest?.(this.sessionId, decoded.viewRequestId);
      return;
    }

    if (decoded.kind === "updateViewState") {
      if (this.currentRuntimeReplacement()) return;
      if (this.changingImportOptions || this.rendererSync.rendererViewStateLocked) return;
      if (this.sessionId) {
        await this.bridge.updateViewState?.(this.sessionId, decoded.state);
      }
      return;
    }

    if (decoded.kind === "cancelImportChange") {
      if (this.importActivity) this.importChangeCancellation?.cancel();
      return;
    }
    if (decoded.kind === "clearStepInspection") {
      if (this.sessionId) this.bridge.clearStepInspection?.(this.sessionId);
      return;
    }

    if (decoded.kind === "rewriteCleaningPlan") {
      if (!this.sessionId || !this.snapshot || !this.bridge.rewriteCleaningPlan) return;
      try {
        const response = await this.bridge.rewriteCleaningPlan(
          this.sessionId,
          this.sessionRevision,
          decoded.stepId,
          decoded.action,
          {
            offset: decoded.offset,
            limit: decoded.limit,
            columnOffset: decoded.columnOffset,
            columnLimit: decoded.columnLimit
          }
        );
        if (response.kind === "planUpdated") {
          this.invalidateRendererSynchronization();
          this.sessionId = response.metadata.sessionId;
          this.sessionRevision = response.revision;
          this.latestPageViewRequestId = undefined;
          this.snapshotViewContextId = undefined;
          this.snapshot = {
            ...this.snapshot,
            metadata: withoutDatasetStats(response.metadata),
            page: response.page,
            summaries: []
          };
        }
        const published = await this.post(response);
        if (published && response.kind === "planUpdated" && this.rendererSync.rendererReady) {
          this.rendererSync.schedulePublishedViewSynchronization();
        }
      } catch (error) {
        await this.post({
          kind: "error",
          code: "bridge_error",
          message: error instanceof Error ? error.message : String(error),
          recoverable: true,
          sessionId: this.sessionId
        });
      }
      return;
    }

    if (decoded.kind === "changeImportOptions") {
      let task: Promise<void>;
      if (decoded.actionId !== undefined) {
        if (!this.rendererSync.expectsImportAction(decoded.actionId)) return;
        task = this.enqueueImportOptionsChange();
        this.rendererSync.settleImportAction(decoded.actionId, { task });
      } else if (this.nativeImportCommand && this.currentImportChangeTask) {
        task = this.currentImportChangeTask;
        this.rendererSync.settleImportAction(undefined, { task });
      } else {
        task = this.enqueueImportOptionsChange();
        this.rendererSync.settleImportAction(undefined, { task });
      }
      await task;
      return;
    }

    if (decoded.kind === "changeBackend") {
      await this.enqueueBackendChange();
      return;
    }

    if (decoded.kind === "applyEngineAdvisor") {
      const metadata = this.snapshot?.metadata;
      if (
        this.disposed ||
        !metadata ||
        metadata.backend !== "pandas" ||
        metadata.sessionId !== this.sessionId ||
        this.changingImportOptions ||
        !automaticBackends(this.source).includes(decoded.engine)
      ) {
        return;
      }
      await this.enqueueBackendChange(undefined, { backend: decoded.engine });
      return;
    }

    if (decoded.kind === "cancelActiveRequest") {
      this.activeProgressRequest?.cancel();
      return;
    }

    if (decoded.kind === "installRuntimeDependencies") {
      await this.installRuntimeDependencies();
      return;
    }

    if (decoded.kind === "keepCopiedPlan") {
      await this.keepCopiedPlan();
      return;
    }

    if (decoded.kind === "discardCopiedPlan") {
      if (this.sessionId && this.bridge.getSessionPresentation?.(this.sessionId)?.copiedPlanPending)
        this.panel.dispose();
      return;
    }

    if (decoded.kind === "lookupFile") {
      await this.describeLookupFile(decoded.requestId, decoded.file);
      return;
    }

    if (decoded.kind === "exportData") {
      const sessionId = this.sessionId;
      const revision = this.sessionRevision;
      if (!sessionId) return;
      await vscode.commands.executeCommand(SESSION_BOUND_EXPORT_DATA_COMMAND, sessionId, revision);
      return;
    }

    if (decoded.kind === "switchSessionMode") {
      await this.switchSessionMode(decoded.mode, decoded.state);
      return;
    }

    if (this.changingImportOptions || this.sessionModeChangeTask) {
      await this.post({
        kind: "error",
        code: "session_reconfiguring",
        message: "Wait for the current session change to finish.",
        recoverable: true,
        ...viewRequestIdProperty(decoded.request)
      });
      return;
    }

    if (!this.sessionId) {
      await this.post({
        kind: "error",
        code: "session_not_open",
        message: "Session has not been opened yet.",
        recoverable: true,
        ...viewRequestIdProperty(decoded.request)
      });
      return;
    }

    const request = decoded.request;
    const requestOptions: BridgeRequestOptions | undefined =
      decoded.purpose === "clipboardColumn"
        ? { ephemeralPage: true }
        : decoded.priority === undefined
          ? undefined
          : { priority: decoded.priority };
    await this.forward(request, decoded.viewContextId, requestOptions);
  }

  private describeLookupFile(requestId: string, requested: LookupFile | undefined): Promise<void> {
    return describeLookupFile(
      {
        bridge: this.bridge,
        source: () => this.source,
        session: () => (this.sessionId ? { sessionId: this.sessionId, revision: this.sessionRevision } : undefined),
        isDisposed: () => this.disposed,
        postRendererMessage: (message) => this.postRendererMessage(message)
      },
      requestId,
      requested
    );
  }

  private switchSessionMode(mode: SessionMode, viewState: GridViewState): Promise<void> {
    if (this.sessionModeChangeTask) return this.sessionModeChangeTask;
    const task = (async () => {
      const sessionId = this.sessionId;
      const revision = this.sessionRevision;
      const metadata = this.snapshot?.metadata;
      if (!sessionId || !metadata || this.disposed) return;
      if (!canRequestLiveSessionMode(metadata, mode)) {
        const action = sessionModeAction(metadata);
        await this.post({
          kind: "error",
          code: `${mode}_mode_unavailable`,
          message:
            action?.target === mode && action.disabledReason
              ? action.disabledReason
              : `This Open Wrangler session cannot switch to ${modeName(mode)} mode.`,
          recoverable: true,
          sessionId
        });
        return;
      }
      if (!this.bridge.reconfigureLiveSessionMode) {
        await this.post({
          kind: "error",
          code: `${mode}_mode_unavailable`,
          message: `This Open Wrangler session cannot switch to ${modeName(mode)} mode.`,
          recoverable: true,
          sessionId
        });
        return;
      }

      await this.postRendererMessage({ kind: "sessionModeChangeState", busy: true, mode });
      try {
        const response = await this.bridge.reconfigureLiveSessionMode(sessionId, revision, mode, viewState, {
          priority: "interactive",
          backendPreference: this.backendPreference
        });
        if (this.disposed || this.sessionId !== sessionId || this.sessionRevision !== revision) return;
        if (response.kind === "sessionOpened") {
          if (
            response.metadata.sessionId !== sessionId ||
            response.metadata.revision <= revision ||
            response.metadata.mode !== mode ||
            response.metadata.source.kind !== metadata.source.kind
          ) {
            await this.post({
              kind: "error",
              code: "invalid_runtime_response",
              message: `Open Wrangler rejected an invalid ${modeName(mode)}-mode response.`,
              recoverable: true,
              sessionId
            });
            return;
          }
          this.pendingRuntimeReplacement = undefined;
          this.invalidateRendererSynchronization();
          this.source = response.metadata.source;
          this.openResponse = response;
          this.sessionId = response.metadata.sessionId;
          this.sessionRevision = response.metadata.revision;
          this.snapshot = response;
          this.snapshotViewContextId = undefined;
          this.latestPageViewRequestId = undefined;
          if ((await this.post(response)) && this.rendererSync.rendererReady) {
            this.rendererSync.schedulePublishedViewSynchronization();
          }
          return;
        }
        await this.post(response);
      } catch (error) {
        if (this.disposed || this.sessionId !== sessionId || this.sessionRevision !== revision) return;
        await this.post({
          kind: "error",
          code: `${mode}_mode_open_failed`,
          message: error instanceof Error ? error.message : String(error),
          recoverable: true,
          sessionId
        });
      }
    })().finally(async () => {
      if (this.sessionModeChangeTask !== task) return;
      this.sessionModeChangeTask = undefined;
      if (!this.disposed) {
        await this.postRendererMessage({ kind: "sessionModeChangeState", busy: false, mode });
      }
      const pending = this.currentRuntimeReplacement();
      if (!pending) return;
      if (!pending.offer?.isCurrent()) {
        pending.offer = undefined;
        pending.context = { ...pending.context };
      }
      this.publishPendingRecoveryOffer();
    });
    this.sessionModeChangeTask = task;
    return task;
  }

  private async keepCopiedPlan(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || !this.bridge.keepCopiedPlan) return;
    const failure = await this.bridge.keepCopiedPlan(sessionId);
    if (this.disposed || this.sessionId !== sessionId) return;
    const presentation = this.bridge.getSessionPresentation?.(sessionId);
    if (presentation) {
      const { code: _code, ...rendererPresentation } = presentation;
      await this.postRendererMessage({ kind: "sessionPresentation", presentation: rendererPresentation });
    }
    if (failure) void vscode.window.showErrorMessage(failure.message);
  }

  private enqueueImportOptionsChange(): Promise<void> {
    this.failedBackendChange = undefined;
    const generation = ++this.openAttemptGeneration;
    this.sessionOpenCancellation?.cancel();
    this.importChangeCancellation?.cancel();
    const task = this.importChangeTail.catch(() => undefined).then(() => this.changeImportOptions(generation));
    this.importChangeTail = task.catch(() => undefined);
    this.currentImportChangeTask = task;
    void task.then(
      () => {
        if (this.currentImportChangeTask === task) this.currentImportChangeTask = undefined;
      },
      () => {
        if (this.currentImportChangeTask === task) this.currentImportChangeTask = undefined;
      }
    );
    return task;
  }

  private enqueueBackendChange(retry?: FailedBackendChange, preferredEngine?: FileEngine): Promise<void> {
    const generation = retry?.generation ?? ++this.openAttemptGeneration;
    if (!retry) this.failedBackendChange = undefined;
    this.sessionOpenCancellation?.cancel();
    this.importChangeCancellation?.cancel();
    const task = this.importChangeTail
      .catch(() => undefined)
      .then(() => this.changeBackend(generation, retry, preferredEngine));
    this.importChangeTail = task.catch(() => undefined);
    this.currentImportChangeTask = task;
    void task.then(
      () => {
        if (this.currentImportChangeTask === task) this.currentImportChangeTask = undefined;
      },
      () => {
        if (this.currentImportChangeTask === task) this.currentImportChangeTask = undefined;
      }
    );
    return task;
  }

  private runNativeImportOptionsCommand(): Promise<boolean> {
    if (this.nativeImportCommand) return this.nativeImportCommand;
    const command = (async () => {
      const current = this.currentImportChangeTask;
      if (current) {
        await current;
        return true;
      }
      if (this.hasHydratedRenderer()) {
        const preparation = await this.requestRendererImportOptionsChange();
        if (preparation) {
          await preparation.task;
          return true;
        }
      }
      await (this.currentImportChangeTask ?? this.enqueueImportOptionsChange());
      return true;
    })();
    this.nativeImportCommand = command;
    void command.then(
      () => {
        if (this.nativeImportCommand === command) this.nativeImportCommand = undefined;
      },
      () => {
        if (this.nativeImportCommand === command) this.nativeImportCommand = undefined;
      }
    );
    return command;
  }

  private installRuntimeDependencies(): Promise<void> {
    if (this.runtimeDependencyInstallTask) return this.runtimeDependencyInstallTask;
    const task = (async () => {
      const retry = this.failedBackendChange;
      if (retry) {
        try {
          if (this.isCurrentBackendChange(retry)) await this.enqueueBackendChange(retry);
          else this.failedBackendChange = undefined;
        } finally {
          if (!this.disposed) await this.postRendererMessage({ kind: "runtimeDependencyInstallState", busy: false });
        }
        return;
      }
      const generation = this.openAttemptGeneration;
      const source = this.source;
      const backend = this.backend;
      await this.opening?.catch(() => undefined);
      if (
        this.disposed ||
        generation !== this.openAttemptGeneration ||
        this.sessionId ||
        this.source.kind !== "file" ||
        this.openResponse?.kind !== "error" ||
        this.openResponse.code !== "missing_dependencies"
      ) {
        if (!this.disposed) await this.postRendererMessage({ kind: "runtimeDependencyInstallState", busy: false });
        return;
      }
      const cancellation = new vscode.CancellationTokenSource();
      this.sessionOpenCancellation?.cancel();
      this.sessionOpenCancellation?.dispose();
      this.sessionOpenCancellation = cancellation;
      const isCurrent = (): boolean =>
        !this.disposed &&
        !this.sessionId &&
        generation === this.openAttemptGeneration &&
        this.source === source &&
        this.backend === backend &&
        !cancellation.token.isCancellationRequested;
      try {
        await this.postRendererMessage({ kind: "runtimeDependencyInstallState", busy: true });
        if (!isCurrent()) return;
        const ready = await this.bridge.installFileDependencies?.(source, backend, {
          cancellation: cancellation.token
        });
        if (!ready || !isCurrent()) return;
        if (ready !== true) {
          this.openResponse = ready;
          await this.post(ready);
          if (isCurrent() && this.rendererSync.rendererReady) this.scheduleRendererSynchronization(false);
          return;
        }
        this.openResponse = undefined;
        await this.open();
      } catch (error) {
        if (isCurrent()) {
          await this.post({
            kind: "error",
            code: "dependency_install_failed",
            message: dependencyGuardRecoveryGuidance(error),
            recoverable: true
          });
        }
      } finally {
        if (this.sessionOpenCancellation === cancellation) {
          this.sessionOpenCancellation = undefined;
          cancellation.dispose();
        }
        if (!this.disposed) {
          await this.postRendererMessage({ kind: "runtimeDependencyInstallState", busy: false });
        }
      }
    })();
    this.runtimeDependencyInstallTask = task;
    void task.then(
      () => {
        if (this.runtimeDependencyInstallTask === task) this.runtimeDependencyInstallTask = undefined;
      },
      () => {
        if (this.runtimeDependencyInstallTask === task) this.runtimeDependencyInstallTask = undefined;
      }
    );
    return task;
  }

  private async changeImportOptions(generation: number): Promise<void> {
    if (this.disposed || generation !== this.openAttemptGeneration || !canChangeImportOptions(this.source)) {
      return;
    }
    if (this.opening) {
      this.sessionOpenCancellation?.cancel();
      await this.opening.catch(() => undefined);
      if (this.disposed || generation !== this.openAttemptGeneration) return;
    }

    const cancellation = new vscode.CancellationTokenSource();
    this.importChangeCancellation?.dispose();
    this.importChangeCancellation = cancellation;
    const announceBusy = !this.changingImportOptions;
    this.changingImportOptions = true;
    let targetBridge: OpenWranglerBridge | undefined;
    try {
      if (announceBusy) {
        await this.postRendererMessage({ kind: "importOptionsState", busy: true });
      }
      const uri = fileSourceUri(this.source);
      if (!uri) {
        await this.postUnpublishedAuthoritativeSnapshot();
        await this.postImportResponse({
          kind: "error",
          code: "invalid_import_source",
          message: "Open Wrangler cannot resolve the file behind this session.",
          recoverable: true
        });
        return;
      }

      let importOptions: NonNullable<SessionSource["importOptions"]> | undefined;
      try {
        const extension = path.extname(uri.fsPath).toLowerCase();
        const isExcelSource = extension === ".xlsx" || extension === ".xls";
        const sheetNames =
          isExcelSource && this.sessionId && this.snapshot?.metadata.backend
            ? await this.bridge.listExcelSheets?.(this.sessionId, this.source, this.snapshot.metadata.backend, {
                cancellation: cancellation.token
              })
            : undefined;
        if (this.disposed || generation !== this.openAttemptGeneration) return;
        if (cancellation.token.isCancellationRequested) throw new ImportCancelledError();
        importOptions = await promptImportOptions(uri, this.source.importOptions, cancellation.token, sheetNames);
      } catch (error) {
        if (error instanceof ImportCancelledError) {
          if (this.disposed || generation !== this.openAttemptGeneration) return;
          await this.postUnpublishedAuthoritativeSnapshot();
          await this.postImportResponse(reconfigurationCancelledResponse());
          return;
        }
        throw error;
      }
      if (this.disposed || generation !== this.openAttemptGeneration) return;
      if (cancellation.token.isCancellationRequested) {
        await this.postUnpublishedAuthoritativeSnapshot();
        await this.postImportResponse(reconfigurationCancelledResponse());
        return;
      }
      if (this.sessionId) {
        await this.drainForwardedRequests();
        if (this.disposed || generation !== this.openAttemptGeneration) return;
        if (cancellation.token.isCancellationRequested) {
          await this.postUnpublishedAuthoritativeSnapshot();
          await this.postImportResponse(reconfigurationCancelledResponse());
          return;
        }
      }

      const nextSource: SessionSource = {
        ...this.source,
        ...(importOptions === undefined ? { importOptions: undefined } : { importOptions })
      };
      if (!this.sessionId) {
        const previousSource = this.source;
        this.source = nextSource;
        await this.forward(
          this.fileOpenRequest(nextSource),
          undefined,
          { cancellation: cancellation.token, backendPreference: this.backendPreference },
          generation
        );
        if (!this.sessionId) this.source = previousSource;
        return;
      }

      const metadata = this.snapshot?.metadata;
      const engine = metadata && fileEngine(metadata);
      if (!engine) return;
      this.importActivity = { activity: "Reopening with the new import options…" };
      await this.postRendererMessage({ kind: "importOptionsState", busy: true, ...this.importActivity });
      targetBridge = await this.fileEngineBridge(nextSource, engine);
      if (this.disposed || generation !== this.openAttemptGeneration) return;
      const response = await this.reconfigureOnBridge(targetBridge, this.sessionId, this.sessionRevision, nextSource, {
        cancellation: cancellation.token
      });
      if (response.kind === "sessionOpened") await this.adoptReconfiguredSession(response);
      if (this.disposed || generation !== this.openAttemptGeneration) return;
      if (response.kind !== "sessionOpened") await this.postUnpublishedAuthoritativeSnapshot();
      await this.postImportResponse(response);
    } catch (error) {
      if (this.disposed || generation !== this.openAttemptGeneration) return;
      await this.postUnpublishedAuthoritativeSnapshot();
      await this.postImportResponse({
        kind: "error",
        code: "bridge_error",
        message: error instanceof Error ? error.message : String(error),
        recoverable: true
      });
    } finally {
      if (targetBridge && targetBridge !== this.bridge) targetBridge.onIdle?.();
      if (this.importChangeCancellation === cancellation) {
        this.importChangeCancellation = undefined;
        cancellation.dispose();
      }
      await this.finishImportChange(generation);
    }
  }

  private isCurrentBackendChange(attempt: FailedBackendChange): boolean {
    return (
      !this.disposed &&
      attempt.generation === this.openAttemptGeneration &&
      attempt.source === this.source &&
      attempt.sessionId === this.sessionId &&
      attempt.revision === this.sessionRevision
    );
  }

  private async changeBackend(
    generation: number,
    retry?: FailedBackendChange,
    preferredEngine?: FileEngine
  ): Promise<void> {
    if (
      this.disposed ||
      generation !== this.openAttemptGeneration ||
      (this.source.kind !== "file" && this.snapshot?.metadata.backend !== "r") ||
      isReadOnlySource(this.source) ||
      !this.sessionId ||
      !this.snapshot ||
      (retry !== undefined && !this.isCurrentBackendChange(retry))
    ) {
      return;
    }
    if (this.opening) {
      await this.opening.catch(() => undefined);
      if (this.disposed || generation !== this.openAttemptGeneration || !this.sessionId || !this.snapshot) return;
    }

    const cancellation = new vscode.CancellationTokenSource();
    this.importChangeCancellation?.dispose();
    this.importChangeCancellation = cancellation;
    this.changingImportOptions = true;
    let targetBridge: OpenWranglerBridge | undefined;
    try {
      await this.postRendererMessage({ kind: "importOptionsState", busy: true });
      const source = this.source;
      const sessionId = this.sessionId;
      const revision = this.sessionRevision;
      const current = (): boolean =>
        !this.disposed &&
        generation === this.openAttemptGeneration &&
        source === this.source &&
        sessionId === this.sessionId &&
        revision === this.sessionRevision &&
        !cancellation.token.isCancellationRequested;
      const metadata = this.snapshot.metadata;
      const from = fileEngine(metadata);
      if (!from) return;
      const engines: FileEngine[] =
        source.kind === "file" ? automaticBackends(source).map((backend) => ({ backend })) : [];
      if (
        from.backend === "r" ||
        (fileSourceUri(source)?.scheme === "file" &&
          /\.(csv|tsv|parquet|jsonl|ndjson|xlsx|xls)$/iu.test(source.path ?? "") &&
          supportsRFileExecution())
      ) {
        engines.push(...rLibraries.map((rLibrary) => ({ backend: "r" as const, rLibrary })));
      }
      const switches = engines.map((engine) => this.engineSwitch(metadata, from, engine));
      const preferred = preferredEngine && switches.find((candidate) => sameEngine(candidate.engine, preferredEngine));
      if (preferredEngine && !preferred) return;
      const picked =
        retry?.engine ??
        preferred?.engine ??
        (await vscode.window.showQuickPick(
          switches.map((candidate) => ({
            label: engineLabel(candidate.engine.backend, candidate.engine.rLibrary),
            description: engineSwitchDescription(metadata, candidate),
            ...candidate.engine
          })),
          {
            title: "Dataframe engine",
            placeHolder: `Current: ${engineLabel(from.backend, from.rLibrary)}`,
            matchOnDescription: true
          },
          cancellation.token
        ));
      const selected = picked && switches.find((candidate) => sameEngine(candidate.engine, picked));
      if (!selected || selected.current || !current()) return;
      const plan = retry?.plan ?? (await chooseEngineSwitchPlan(metadata, from, selected));
      if (!plan || !current()) return;
      if (source.kind !== "file" && !(await confirmCustomCodeRerun(metadata, plan, selected.engine))) return;
      if (!current()) return;

      await this.drainForwardedRequests();
      if (!current() || (retry !== undefined && !this.isCurrentBackendChange(retry))) return;
      const attempt: FailedBackendChange = retry ?? {
        source,
        engine: selected.engine,
        plan,
        sessionId,
        revision,
        generation
      };
      const pendingEngine = engineLabel(attempt.engine.backend, attempt.engine.rLibrary);
      this.importActivity = { activity: `Switching to ${pendingEngine}…`, pendingEngine };
      await this.postRendererMessage({ kind: "importOptionsState", busy: true, ...this.importActivity });
      targetBridge = await this.fileEngineBridge(attempt.source, attempt.engine);
      if (!this.isCurrentBackendChange(attempt) || cancellation.token.isCancellationRequested) return;
      if (retry) {
        await this.postRendererMessage({ kind: "runtimeDependencyInstallState", busy: true });
        if (!this.isCurrentBackendChange(attempt) || cancellation.token.isCancellationRequested) return;
        const ready = await targetBridge.installFileDependencies?.(attempt.source, attempt.engine.backend, {
          cancellation: cancellation.token
        });
        if (!ready || !this.isCurrentBackendChange(attempt) || cancellation.token.isCancellationRequested) return;
        if (ready !== true) {
          await this.postImportResponse(ready);
          return;
        }
      }
      const response =
        attempt.source.kind === "file"
          ? await this.reconfigureOnBridge(targetBridge, attempt.sessionId, attempt.revision, attempt.source, {
              cancellation: cancellation.token,
              backendPreference: attempt.engine.backend,
              ...(attempt.engine.rLibrary ? { rLibrary: attempt.engine.rLibrary } : {}),
              plan: attempt.plan
            })
          : await this.switchLiveRLibrary(attempt, cancellation.token);
      if (!this.isCurrentBackendChange(attempt) || cancellation.token.isCancellationRequested) return;
      this.failedBackendChange =
        response.kind === "error" && response.code === "missing_dependencies" ? attempt : undefined;
      if (response.kind === "sessionOpened") {
        this.backendPreference = attempt.engine.backend;
        this.engineAdvisorOfferedSession = undefined;
        await this.adoptReconfiguredSession(response);
        await this.postRendererMessage({ kind: "engineAdvisor", advisor: null });
      } else {
        await this.postUnpublishedAuthoritativeSnapshot();
      }
      if (this.disposed || generation !== this.openAttemptGeneration) return;
      await this.postImportResponse(response);
    } catch (error) {
      if (this.disposed || generation !== this.openAttemptGeneration || (retry && !this.isCurrentBackendChange(retry)))
        return;
      await this.postUnpublishedAuthoritativeSnapshot();
      await this.postImportResponse({
        kind: "error",
        code: retry ? "dependency_install_failed" : "bridge_error",
        message: retry
          ? dependencyGuardRecoveryGuidance(error)
          : error instanceof Error
            ? error.message
            : String(error),
        recoverable: true,
        sessionId: this.sessionId
      });
    } finally {
      if (targetBridge && targetBridge !== this.bridge) targetBridge.onIdle?.();
      if (this.importChangeCancellation === cancellation) {
        this.importChangeCancellation = undefined;
        cancellation.dispose();
      }
      await this.finishImportChange(generation);
    }
  }

  private engineSwitch(metadata: SessionMetadata, from: FileEngine, engine: FileEngine): EngineSwitch {
    if (sameEngine(from, engine))
      return { engine, current: true, saved: undefined, portableSteps: metadata.steps.length, blocked: undefined };
    const blockedIndex = metadata.steps.findIndex((step) => !stepReplaysOnEngine(step, from, engine));
    const draft = metadata.draftStep;
    return {
      engine,
      current: false,
      saved: this.bridge.savedFileWork?.(this.source, engine),
      portableSteps: blockedIndex < 0 ? metadata.steps.length : blockedIndex,
      blocked:
        blockedIndex >= 0
          ? metadata.steps[blockedIndex]
          : draft && !stepReplaysOnEngine(draft, from, engine)
            ? draft
            : undefined
    };
  }

  /** Python engines share one runtime, and one R runtime serves every library for the same import options. */
  private async fileEngineBridge(source: SessionSource, engine: FileEngine): Promise<OpenWranglerBridge> {
    const current = this.snapshot?.metadata.backend;
    if (
      engine.backend === "r"
        ? current === "r" && isDeepStrictEqual(source.importOptions, this.source.importOptions)
        : current !== "r"
    )
      return this.bridge;
    const select = OpenWranglerPanel.fileEngineBridges;
    if (!select) throw new Error(`${engineLabel(engine.backend, engine.rLibrary)} is unavailable in this window.`);
    return select(source, engine);
  }

  private async reconfigureOnBridge(
    target: OpenWranglerBridge,
    sessionId: string,
    revision: number,
    source: SessionSource,
    options: FileReconfigurationOptions
  ): Promise<OpenWranglerResponse> {
    if (!this.bridge.reconfigureFileSession) {
      return {
        kind: "error",
        code: "import_reconfiguration_unavailable",
        message: "This Open Wrangler session does not support changing its file configuration.",
        recoverable: true
      };
    }
    const response = await this.bridge.reconfigureFileSession(
      sessionId,
      revision,
      source,
      target === this.bridge ? options : { ...options, targetBridge: target }
    );
    if (response.kind === "sessionOpened" && target !== this.bridge) {
      this.bridge = target;
      this.subscribeToRuntimeReplacement();
    }
    return response;
  }

  private isCurrentRecipeApply(sessionId: string, revision: number, generation: number): boolean {
    return (
      !this.disposed &&
      this.openAttemptGeneration === generation &&
      this.sessionId === sessionId &&
      this.sessionRevision === revision &&
      this.snapshot?.metadata.sessionId === sessionId
    );
  }

  private async applyRecipe(
    recipe: RecipePlan,
    targetEngine: FileEngine,
    chooseColumnMapping: FilePlanColumnMappingChooser
  ): Promise<ErrorResponse | undefined> {
    const sessionId = this.sessionId;
    const revision = this.sessionRevision;
    const generation = this.openAttemptGeneration;
    if (
      this.disposed ||
      !sessionId ||
      !this.snapshot ||
      this.opening ||
      this.changingImportOptions ||
      this.sessionModeChangeTask ||
      this.currentRuntimeReplacement()
    )
      return recipePanelError(
        "recipe_target_busy",
        "Wait for the current file operation to finish, then apply the recipe.",
        sessionId
      );
    if (this.bridge.getSessionPresentation?.(sessionId)?.copiedPlanPending)
      return recipePanelError("copied_plan_pending", "Keep the copied plan before applying another recipe.", sessionId);
    if (this.source.kind !== "file" || isReadOnlySource(this.source))
      return recipePanelError(
        "invalid_recipe_target",
        "Saved recipes can only be applied to editable data files.",
        sessionId
      );
    const applyRecipeToFileSession = this.bridge.applyRecipeToFileSession;
    if (!applyRecipeToFileSession)
      return recipePanelError(
        "recipe_apply_unavailable",
        "Applying saved recipes to the active file is unavailable in this extension host.",
        sessionId
      );

    this.changingImportOptions = true;
    this.importActivity = { activity: "Applying recipe…" };
    await this.postRendererMessage({ kind: "importOptionsState", busy: true, ...this.importActivity });
    let targetBridge: OpenWranglerBridge | undefined;
    try {
      await this.drainForwardedRequests();
      if (!this.isCurrentRecipeApply(sessionId, revision, generation))
        return recipePanelError(
          "recipe_target_busy",
          "The active file changed before the recipe could be applied.",
          sessionId
        );
      targetBridge = await this.fileEngineBridge(this.source, targetEngine);
      if (!this.isCurrentRecipeApply(sessionId, revision, generation))
        return recipePanelError(
          "recipe_target_busy",
          "The active file changed before the recipe could be applied.",
          sessionId
        );
      const response = await applyRecipeToFileSession.call(this.bridge, sessionId, revision, recipe, {
        backend: targetEngine.backend,
        ...(targetEngine.backend === "r" ? { rLibrary: targetEngine.rLibrary ?? "base" } : {}),
        ...(targetBridge !== this.bridge ? { targetBridge } : {}),
        chooseColumnMapping
      });
      if (
        this.disposed ||
        generation !== this.openAttemptGeneration ||
        this.sessionId !== sessionId ||
        this.sessionRevision !== revision
      )
        return undefined;
      if (response.kind === "sessionOpened") {
        if (targetBridge !== this.bridge) {
          this.bridge = targetBridge;
          this.subscribeToRuntimeReplacement();
        }
        this.backendPreference = targetEngine.backend;
        await this.adoptReconfiguredSession(response);
        return undefined;
      }
      await this.postUnpublishedAuthoritativeSnapshot();
      return response.kind === "error" ? response : undefined;
    } catch (error) {
      if (!this.disposed) await this.postUnpublishedAuthoritativeSnapshot();
      return recipePanelError("recipe_apply_failed", error instanceof Error ? error.message : String(error), sessionId);
    } finally {
      if (targetBridge && targetBridge !== this.bridge) targetBridge.onIdle?.();
      await this.finishImportChange(generation);
    }
  }

  private async adoptReconfiguredSession(response: SessionOpenedResponse): Promise<void> {
    this.invalidateRendererSynchronization();
    const blockSizeChanged =
      fetchGridBlockSize(this.backend).pageSize !== fetchGridBlockSize(response.metadata.backend).pageSize;
    this.source = response.metadata.source;
    this.openResponse = response;
    this.sessionId = response.metadata.sessionId;
    this.sessionRevision = response.metadata.revision;
    this.snapshot = response;
    this.snapshotViewContextId = undefined;
    this.latestPageViewRequestId = undefined;
    this.unpublishedAuthoritativeSnapshot = true;
    await this.rememberConfirmedFileImportOptions(response.metadata);
    if (OpenWranglerPanel.activePanel === this) this.bridge.setActiveSession?.(this.sessionId);
    if (blockSizeChanged) this.rendererSync.replaceRenderer();
  }

  private async switchLiveRLibrary(
    attempt: FailedBackendChange,
    cancellation: vscode.CancellationToken
  ): Promise<OpenWranglerResponse> {
    const { rLibrary } = attempt.engine;
    if (!this.bridge.switchLiveRLibrary || !rLibrary || attempt.plan === "saved") {
      return {
        kind: "error",
        code: "import_reconfiguration_unavailable",
        message: "This R session cannot change its library.",
        recoverable: true
      };
    }
    return this.bridge.switchLiveRLibrary(attempt.sessionId, attempt.revision, rLibrary, {
      cancellation,
      plan: attempt.plan
    });
  }

  private async finishImportChange(generation: number): Promise<void> {
    if (this.disposed || generation !== this.openAttemptGeneration) return;
    this.changingImportOptions = false;
    this.importActivity = undefined;
    if (this.rendererSync.rendererReady) await this.enqueueRendererSynchronization(false);
    if (this.disposed || generation !== this.openAttemptGeneration) return;
    if (!this.rendererSync.rendererReady || this.currentRuntimeReplacement()) {
      await this.postRendererMessage({ kind: "importOptionsState", busy: false });
      if (generation === this.openAttemptGeneration) this.publishPendingRecoveryOffer();
    }
  }

  private fileOpenRequest(source: SessionSource): Extract<OpenWranglerRequest, { kind: "openSession" }> {
    const { pageSize, columnLimit } = fetchGridBlockSize(this.backend);
    return {
      kind: "openSession",
      source,
      ...(this.backendPreference === "auto" ? {} : { backend: this.backendPreference }),
      pageSize,
      columnOffset: 0,
      columnLimit,
      mode: this.initialMode ?? getSetting<"editing" | "viewing">("fileStartMode", "editing")
    };
  }

  private forward(
    request: OpenWranglerRequest,
    viewContextId?: string,
    requestOptions?: BridgeRequestOptions,
    openAttemptGeneration?: number
  ): Promise<void> {
    const generation = this.rendererSync.rendererGeneration;
    const task = this.forwardRequest(request, viewContextId, requestOptions, openAttemptGeneration);
    this.forwardedRequests.set(task, {
      generation: isRecoveryForegroundRequest(request, requestOptions) ? generation : undefined,
      ...(request.kind === "getPage" && requestOptions?.ephemeralPage !== true
        ? { page: { sessionId: request.sessionId, requestId: request.viewRequestId } }
        : {})
    });
    const settled = (): void => {
      this.forwardedRequests.delete(task);
      this.scheduleRecoveryRefresh();
    };
    void task.then(settled, settled);
    return task;
  }

  private async drainForwardedRequests(): Promise<void> {
    while (this.forwardedRequests.size > 0) {
      await Promise.allSettled(this.forwardedRequests.keys());
    }
  }

  private async forwardRequest(
    request: OpenWranglerRequest,
    viewContextId?: string,
    requestOptions?: BridgeRequestOptions,
    openAttemptGeneration?: number
  ): Promise<void> {
    if (
      request.kind === "previewStep" &&
      (request.step.kind === "customCode" || request.step.kind === "sqlQuery") &&
      !vscode.workspace.isTrusted
    ) {
      await this.post({
        kind: "error",
        code: "workspace_untrusted",
        message:
          request.step.kind === "sqlQuery"
            ? "Trust this workspace before running a SQL query."
            : "Trust this workspace before running custom code.",
        recoverable: true
      });
      return;
    }
    if (
      request.kind === "applyDraft" &&
      (this.snapshot?.metadata.draftStep?.kind === "customCode" ||
        this.snapshot?.metadata.draftStep?.kind === "sqlQuery") &&
      !vscode.workspace.isTrusted
    ) {
      await this.post({
        kind: "error",
        code: "workspace_untrusted",
        message:
          this.snapshot.metadata.draftStep.kind === "sqlQuery"
            ? "Trust this workspace before running a SQL query."
            : "Trust this workspace before running custom code.",
        recoverable: true,
        sessionId: request.sessionId
      });
      return;
    }
    if (request.kind === "redoStep" && !vscode.workspace.isTrusted) {
      await this.post({
        kind: "error",
        code: "workspace_untrusted",
        message: "Trust this workspace before redoing a cleaning step.",
        recoverable: true,
        sessionId: request.sessionId,
        viewRequestId: request.viewRequestId
      });
      return;
    }
    const ephemeralPage = request.kind === "getPage" && requestOptions?.ephemeralPage === true;
    if (
      request.kind === "getPage" &&
      !ephemeralPage &&
      viewContextId !== undefined &&
      (this.snapshotViewContextId === undefined || this.snapshotOffer !== undefined)
    ) {
      await this.post({
        kind: "error",
        code: "stale_response",
        message: "Ignored a page from a view awaiting snapshot confirmation.",
        recoverable: true,
        sessionId: request.sessionId,
        viewRequestId: request.viewRequestId
      });
      return;
    }
    if (request.kind === "getPage" && !ephemeralPage) {
      this.latestPageViewRequestId = request.viewRequestId;
    }
    const recoveryContext = this.recoveryContext(isRecoveryForegroundRequest(request, requestOptions) ? request : null);
    const rendererGeneration = this.rendererSync.rendererGeneration;
    const pendingAtStart = this.currentRuntimeReplacement();
    if (pendingAtStart && isRecoveryForegroundRequest(request, requestOptions)) pendingAtStart.offer = undefined;
    const startedAt = Date.now();
    const progressToken = Symbol("requestProgress");
    const datasetSource = this.source.kind === "file" && this.source.importOptions?.glob !== undefined;
    const cancellableKind =
      request.kind === "openSession"
        ? datasetSource
        : request.kind === "getPage" ||
          request.kind === "getSummary" ||
          request.kind === "getDatasetStats" ||
          request.kind === "getColumnValues" ||
          request.kind === "getColumnPairAnalysis" ||
          request.kind === "scanDataHealth" ||
          request.kind === "findCells" ||
          request.kind === "inspectStep";
    const reportsProgress = cancellableKind && requestOptions?.ephemeralPage !== true;
    const ownCancellation =
      reportsProgress && requestOptions?.cancellation === undefined && request.kind !== "openSession"
        ? new vscode.CancellationTokenSource()
        : undefined;
    if (reportsProgress) {
      if (this.activeProgressRequest?.published) {
        void this.postRendererMessage({ kind: "requestProgress", progress: null });
      }
      this.activeProgressRequest = {
        token: progressToken,
        published: false,
        cancel: () => {
          if (ownCancellation) ownCancellation.cancel();
          else if (request.kind === "openSession") this.sessionOpenCancellation?.cancel();
        }
      };
    }
    try {
      const bridgeOptions: BridgeRequestOptions | undefined =
        requestOptions !== undefined || viewContextId !== undefined || reportsProgress || ownCancellation !== undefined
          ? {
              ...requestOptions,
              ...(viewContextId ? { viewContextId } : {}),
              ...(reportsProgress
                ? { onProgress: (progress: ProgressResponse) => this.publishRequestProgress(progressToken, progress) }
                : {}),
              ...(ownCancellation ? { cancellation: ownCancellation.token } : {})
            }
          : undefined;
      const response = correlateViewError(request, await this.bridge.request(request, bridgeOptions));
      if (request.kind === "applyDraft" && response.kind === "error") {
        try {
          // Error codes are arbitrary protocol strings. Retain only known
          // categories, before recovery or disposal can suppress publication.
          const code = [
            "engine_error",
            "runtime_error",
            "stale_request",
            "stale_response",
            "unknown_session",
            "invalid_runtime_response",
            "runtime_recovery_failed",
            "persistence_unavailable",
            "live_source_invalidated",
            "r_kernel_changed"
          ].includes(response.code)
            ? response.code
            : "other";
          this.bridge.reportDiagnostic?.(
            `Open Wrangler Apply returned an error: ${JSON.stringify({
              code,
              recoverable: response.recoverable,
              requestedRevision:
                Number.isSafeInteger(request.revision) && request.revision >= 0 ? request.revision : null,
              responseSessionMatches: response.sessionId === undefined ? null : response.sessionId === request.sessionId
            })}`
          );
        } catch {
          // A diagnostic sink must not replace the returned refusal.
        }
      }
      if (
        request.kind === "openSession" &&
        openAttemptGeneration !== undefined &&
        openAttemptGeneration !== this.openAttemptGeneration
      ) {
        if (response.kind === "sessionOpened") {
          await this.bridge.request(
            {
              kind: "closeSession",
              sessionId: response.metadata.sessionId,
              revision: response.metadata.revision
            },
            panelRuntimeCleanupOptions()
          );
        }
        return;
      }
      if (this.disposed) {
        if (response.kind === "sessionOpened") {
          await this.bridge.request(
            {
              kind: "closeSession",
              sessionId: response.metadata.sessionId,
              revision: response.metadata.revision
            },
            panelRuntimeCleanupOptions()
          );
        }
        return;
      }
      const recovery = this.currentRuntimeReplacement();
      if (recovery && request.kind !== "openSession") {
        if (isRecoveryForegroundRequest(request, requestOptions)) {
          const retiredPublication = rendererGeneration !== this.rendererSync.rendererGeneration;
          if (retiredPublication && this.latestPageViewRequestId !== undefined) return;
          const currentPage =
            request.kind !== "getPage" ||
            this.latestPageViewRequestId === request.viewRequestId ||
            (retiredPublication && this.latestPageViewRequestId === undefined);
          if (currentPage) {
            recovery.context = retiredPublication ? this.recoveryContext(null) : recoveryContext;
            recovery.error = undefined;
            if (response.kind === "page" || response.kind === "stepPreview" || response.kind === "planUpdated") {
              const current = recovery.replacement.captureView(
                response.kind === "page" ? response.viewRequestId : null
              );
              if (current) {
                await this.publishRecovery(recovery, response, current);
                return;
              }
            } else if (response.kind === "error" || response.kind === "cancelled") {
              if (!retiredPublication) recovery.error = response;
              return;
            }
          }
        }
        // Old profile and Find owners will be retired by the accepted atomic view.
        if (
          response.kind === "summary" ||
          response.kind === "datasetStats" ||
          response.kind === "columnValues" ||
          response.kind === "columnPairAnalysis" ||
          response.kind === "dataHealth" ||
          response.kind === "cellsFound"
        ) {
          return;
        }
      }
      if (
        request.kind === "redoStep" &&
        response.kind === "error" &&
        response.code === "redo_unavailable" &&
        response.sessionId === request.sessionId &&
        response.viewRequestId === request.viewRequestId &&
        this.snapshot?.metadata.sessionId === request.sessionId &&
        this.snapshot.metadata.revision === request.revision
      ) {
        this.invalidateRendererSynchronization();
        this.snapshot = { ...this.snapshot, metadata: { ...this.snapshot.metadata, canRedo: false } };
      }
      if (request.kind === "openSession") {
        this.openResponse = response;
        this.scheduleRendererStartupRecovery();
      }
      if (response.kind === "sessionOpened") {
        this.pendingRuntimeReplacement = undefined;
        this.invalidateRendererSynchronization();
        this.sessionId = response.metadata.sessionId;
        this.sessionRevision = response.metadata.revision;
        this.snapshot = response;
        this.snapshotViewContextId = undefined;
        if (OpenWranglerPanel.activePanel === this) this.bridge.setActiveSession?.(this.sessionId);
      }
      if (request.kind === "openSession" && response.kind === "sessionOpened") {
        await this.rememberConfirmedFileImportOptions(response.metadata);
      }
      if (response.kind === "page" || response.kind === "stepPreview" || response.kind === "planUpdated") {
        if (response.kind !== "page") this.invalidateRendererSynchronization();
        const acceptsPage =
          response.kind !== "page" ||
          (ephemeralPage && request.kind === "getPage" && response.viewRequestId === request.viewRequestId) ||
          (request.kind === "getPage" &&
            response.viewRequestId === request.viewRequestId &&
            this.latestPageViewRequestId === response.viewRequestId);
        if (acceptsPage && !ephemeralPage) {
          this.sessionId = response.metadata.sessionId;
          this.sessionRevision = response.revision;
          if (response.kind !== "page") this.latestPageViewRequestId = undefined;
        }
        if (this.snapshot && acceptsPage && !ephemeralPage) {
          const sameView =
            response.kind === "page" && viewContextId !== undefined && viewContextId === this.snapshotViewContextId;
          const metadata =
            sameView && this.snapshot.metadata.stats
              ? { ...response.metadata, stats: this.snapshot.metadata.stats }
              : withoutDatasetStats(response.metadata);
          this.snapshot = {
            ...this.snapshot,
            metadata,
            page: response.page,
            summaries: sameView ? this.snapshot.summaries : []
          };
          this.snapshotViewContextId = response.kind === "page" ? viewContextId : undefined;
        }
      }
      if (
        response.kind === "summary" &&
        request.kind === "getSummary" &&
        response.viewRequestId === request.viewRequestId &&
        this.snapshot &&
        viewContextId !== undefined &&
        viewContextId === this.snapshotViewContextId
      ) {
        const summaries = new Map(this.snapshot.summaries.map((summary) => [summary.columnId, summary]));
        for (const summary of response.summaries) summaries.set(summary.columnId, summary);
        const schemaOrder = new Map(this.snapshot.metadata.schema.map((column, index) => [column.id, index]));
        this.snapshot = {
          ...this.snapshot,
          summaries: [...summaries.values()].sort(
            (left, right) =>
              (schemaOrder.get(left.columnId) ?? Number.MAX_SAFE_INTEGER) -
              (schemaOrder.get(right.columnId) ?? Number.MAX_SAFE_INTEGER)
          )
        };
      }
      if (
        response.kind === "datasetStats" &&
        request.kind === "getDatasetStats" &&
        response.viewRequestId === request.viewRequestId &&
        this.snapshot &&
        viewContextId !== undefined &&
        viewContextId === this.snapshotViewContextId
      ) {
        this.snapshot = {
          ...this.snapshot,
          metadata: { ...this.snapshot.metadata, stats: response.stats }
        };
      }
      if (request.kind === "openSession" && response.kind === "sessionOpened" && this.changingImportOptions) {
        await this.postImportResponse(response);
        return;
      }
      this.considerEngineAdvisor(request, response, startedAt);
      const published = await this.postRuntimeResponse(request, response);
      if (
        published &&
        this.rendererSync.rendererReady &&
        (response.kind === "sessionOpened" || response.kind === "stepPreview" || response.kind === "planUpdated")
      ) {
        this.rendererSync.schedulePublishedViewSynchronization();
      }
    } catch (error) {
      if (this.disposed) return;
      if (
        request.kind === "openSession" &&
        openAttemptGeneration !== undefined &&
        openAttemptGeneration !== this.openAttemptGeneration
      ) {
        return;
      }
      const response: OpenWranglerResponse = {
        kind: "error",
        code: "bridge_error",
        message: error instanceof Error ? error.message : String(error),
        recoverable: true,
        ...viewRequestIdProperty(request)
      };
      const recovery = this.currentRuntimeReplacement();
      if (recovery && isRecoveryForegroundRequest(request, requestOptions)) {
        const retiredPublication = rendererGeneration !== this.rendererSync.rendererGeneration;
        if (retiredPublication && this.latestPageViewRequestId !== undefined) return;
        if (
          request.kind !== "getPage" ||
          this.latestPageViewRequestId === request.viewRequestId ||
          (retiredPublication && this.latestPageViewRequestId === undefined)
        ) {
          recovery.context = retiredPublication ? this.recoveryContext(null) : recoveryContext;
          recovery.error = retiredPublication ? undefined : response;
        }
        return;
      }
      if (request.kind === "openSession") {
        this.openResponse = response;
        this.scheduleRendererStartupRecovery();
      }
      await this.postRuntimeResponse(request, response);
      if (request.kind === "openSession" && this.rendererSync.rendererReady) {
        this.scheduleRendererSynchronization(false);
      }
    } finally {
      if (reportsProgress && this.activeProgressRequest?.token === progressToken) {
        const published = this.activeProgressRequest.published;
        this.activeProgressRequest = undefined;
        if (published && !this.disposed) {
          void this.postRendererMessage({ kind: "requestProgress", progress: null });
        }
      }
      ownCancellation?.dispose();
    }
  }

  private publishRequestProgress(token: symbol, progress: ProgressResponse): void {
    if (this.disposed || this.activeProgressRequest?.token !== token) return;
    this.activeProgressRequest.published = true;
    void this.postRendererMessage({
      kind: "requestProgress",
      progress: {
        stage: progress.stage,
        message: progress.message,
        ...(progress.completed === undefined ? {} : { completed: progress.completed }),
        ...(progress.total === undefined ? {} : { total: progress.total })
      }
    });
  }

  private considerEngineAdvisor(request: OpenWranglerRequest, response: OpenWranglerResponse, startedAt: number): void {
    if (
      this.disposed ||
      this.changingImportOptions ||
      this.sessionModeChangeTask ||
      response.kind === "error" ||
      response.kind === "cancelled" ||
      this.source.kind !== "file"
    ) {
      return;
    }
    const metadata =
      response.kind === "sessionOpened"
        ? response.metadata
        : this.snapshot?.metadata && this.snapshot.metadata.sessionId === this.sessionId
          ? this.snapshot.metadata
          : undefined;
    if (!metadata || metadata.backend !== "pandas" || this.engineAdvisorOfferedSession === metadata.sessionId) return;
    const thresholdValue = getSetting<unknown>("engineAdvisorThresholdMs", DEFAULT_ENGINE_ADVISOR_THRESHOLD_MS);
    const thresholdMs =
      typeof thresholdValue === "number" && Number.isInteger(thresholdValue) && thresholdValue >= 100
        ? Math.min(thresholdValue, 60_000)
        : DEFAULT_ENGINE_ADVISOR_THRESHOLD_MS;
    const minFileValue = getSetting<unknown>("engineAdvisorMinFileMb", DEFAULT_ENGINE_ADVISOR_MIN_FILE_MB);
    const minFileMb =
      typeof minFileValue === "number" && Number.isInteger(minFileValue) && minFileValue >= 1
        ? Math.min(minFileValue, 1_048_576)
        : DEFAULT_ENGINE_ADVISOR_MIN_FILE_MB;
    let fileBytes: number | undefined;
    if (this.source.path && this.source.importOptions?.glob === undefined) {
      try {
        const details = statSync(this.source.path);
        if (details.isFile()) fileBytes = details.size;
      } catch {
        fileBytes = undefined;
      }
    }
    const elapsedMs = Date.now() - startedAt;
    const engines = engineAdvisorTargetsFor({
      backend: metadata.backend,
      requestKind: request.kind,
      elapsedMs,
      thresholdMs,
      fileBytes,
      minFileMb,
      dataset: this.source.importOptions?.glob !== undefined,
      available: automaticBackends(this.source)
    });
    if (engines.length === 0) return;
    this.engineAdvisorOfferedSession = metadata.sessionId;
    const sizeLabel = fileBytes === undefined ? "" : ` (${Math.max(1, Math.round(fileBytes / (1024 * 1024)))} MB)`;
    const reason = `Pandas took ${(elapsedMs / 1000).toFixed(1)} s on this file${sizeLabel}. Polars and DuckDB can replay the confirmed plan with faster streaming execution.`;
    void this.postRendererMessage({
      kind: "engineAdvisor",
      advisor: {
        sessionId: metadata.sessionId,
        revision: metadata.revision,
        current: "pandas",
        engines,
        reason
      }
    });
  }

  private recoveryContext(request: OpenWranglerRequest | null): SessionRecoveryContext {
    return {
      sessionId: this.sessionId ?? "",
      revision: request && "revision" in request ? request.revision : this.sessionRevision,
      viewContextId: this.snapshotViewContextId ?? null,
      lastPageRequestId: this.latestPageViewRequestId ?? null,
      request:
        request && isRecoveryForegroundRequest(request)
          ? { kind: request.kind, ...viewRequestIdProperty(request) }
          : null
    };
  }

  private currentRuntimeReplacement(): PendingRuntimeReplacement | undefined {
    const pending = this.pendingRuntimeReplacement;
    if (
      pending &&
      (this.disposed || this.sessionId !== pending.replacement.sessionId || !pending.replacement.isCurrent())
    ) {
      this.pendingRuntimeReplacement = undefined;
      return undefined;
    }
    return pending;
  }

  private publishPendingRecoveryOffer(): void {
    const pending = this.currentRuntimeReplacement();
    if (!pending || !this.rendererSync.rendererReady || this.sessionModeChangeTask) return;
    if (pending.offer?.isCurrent()) {
      void this.postRendererMessage(pending.offer.message);
    } else {
      pending.offer = undefined;
      this.scheduleRecoveryRefresh();
    }
  }

  private scheduleRecoveryRefresh(): void {
    const pending = this.currentRuntimeReplacement();
    if (
      !pending ||
      pending.refresh ||
      pending.attemptedContext === pending.context ||
      pending.offer ||
      this.sessionModeChangeTask ||
      !this.rendererSync.rendererReady ||
      [...this.forwardedRequests.values()].some(({ generation }) => generation !== undefined)
    )
      return;
    const context = pending.context;
    pending.attemptedContext = context;
    const { pageSize: limit, columnLimit } = fetchGridBlockSize(this.backend);
    const window = {
      limit,
      columnOffset: Math.max(
        0,
        this.snapshot?.metadata.schema.findIndex((column) => column.id === this.snapshot?.page.columnIds[0]) ?? 0
      ),
      columnLimit: this.snapshot?.page.columnIds.length || columnLimit
    };
    pending.refresh = (async () => {
      try {
        const read = await pending.replacement.readPage(window);
        if (
          this.currentRuntimeReplacement() !== pending ||
          pending.context !== context ||
          this.sessionModeChangeTask ||
          [...this.forwardedRequests.values()].some(({ generation }) => generation !== undefined)
        )
          return;
        if (!read || !read.isCurrent()) return;
        if (read.response.kind === "page") {
          await this.publishRecovery(
            pending,
            { kind: "sessionOpened", metadata: read.response.metadata, page: read.response.page, summaries: [] },
            read.isCurrent
          );
        } else if (pending.error) {
          // A failed refresh cannot invent a complete replacement. Preserve
          // the originating terminal failure and let later user work refresh.
          const error = pending.error;
          pending.error = undefined;
          await this.post(error);
        } else {
          this.warnRecoveryReadFailure();
        }
      } catch {
        if (
          this.currentRuntimeReplacement() !== pending ||
          pending.context !== context ||
          this.sessionModeChangeTask ||
          [...this.forwardedRequests.values()].some(({ generation }) => generation !== undefined)
        )
          return;
        if (pending.error) {
          const error = pending.error;
          pending.error = undefined;
          await this.post(error);
        } else this.warnRecoveryReadFailure();
      }
    })().finally(() => {
      if (this.currentRuntimeReplacement() === pending) {
        pending.refresh = undefined;
        // A newer completed request can supersede this read. This is not a
        // retry of a failed read: only that newly owned outcome is scheduled.
        if (pending.context !== context) this.scheduleRecoveryRefresh();
      }
    });
  }

  private warnRecoveryReadFailure(): void {
    void vscode.window.showWarningMessage(
      "Open Wrangler recovered the runtime but could not refresh the grid. Try another page or reopen the dataset."
    );
  }

  private async publishRecovery(
    pending: PendingRuntimeReplacement,
    response: Extract<OpenWranglerResponse, { kind: "sessionOpened" | "page" | "stepPreview" | "planUpdated" }>,
    viewIsCurrent: () => boolean
  ): Promise<void> {
    const presentation = this.bridge.getSessionPresentation?.(pending.replacement.sessionId);
    const state = this.bridge.getViewState?.(pending.replacement.sessionId);
    const viewState = state && encodeGridViewState(state);
    if (
      !presentation ||
      !viewState ||
      presentation.sessionId !== response.metadata.sessionId ||
      presentation.revision !== response.metadata.revision ||
      this.currentRuntimeReplacement() !== pending ||
      this.sessionModeChangeTask ||
      !viewIsCurrent()
    )
      return;
    const context = pending.context;
    const metadata = withoutDatasetStats(response.metadata);
    const snapshot: SessionOpenedResponse = { kind: "sessionOpened", metadata, page: response.page, summaries: [] };
    const { code: _code, ...rendererPresentation } = presentation;
    const message: SessionRecoveryMessage = {
      kind: "sessionRecovered",
      offeredViewContextId: `${RECOVERY_VIEW_CONTEXT_PREFIX}${createSecureNonce()}`,
      context,
      presentation: rendererPresentation,
      viewState,
      ...(response.kind === "sessionOpened" || context.request === null
        ? { snapshot, ...(pending.error ? { result: pending.error } : {}) }
        : { result: { ...response, metadata } })
    };
    pending.offer = {
      message,
      snapshot,
      isCurrent: () =>
        this.currentRuntimeReplacement() === pending &&
        pending.context === context &&
        (this.latestPageViewRequestId ?? null) === context.lastPageRequestId &&
        viewIsCurrent()
    };
    if (this.rendererSync.rendererReady) await this.postRendererMessage(message);
    // The exact offered context, not completion of this await, owns retirement.
  }

  private post(response: OpenWranglerResponse): Promise<boolean> {
    return this.postRendererMessage(response);
  }

  private postRendererMessage(message: unknown): Promise<boolean> {
    return this.rendererSync.postMessage(message);
  }

  private updateSessionOpenProgress(generation: number, stage: SessionOpenProgressStage): void {
    if (
      this.disposed ||
      generation !== this.openAttemptGeneration ||
      generation !== this.activeSessionOpenProgressGeneration
    ) {
      return;
    }
    this.sessionOpenProgress = { generation, stage };
    void this.publishSessionOpenProgress();
  }

  private async clearSessionOpenProgress(generation: number): Promise<void> {
    if (this.activeSessionOpenProgressGeneration === generation) {
      this.activeSessionOpenProgressGeneration = undefined;
    }
    if (this.sessionOpenProgress?.generation !== generation) return;
    this.sessionOpenProgress = undefined;
    if (!this.disposed && this.rendererSync.rendererReady) {
      await this.enqueueSessionOpenProgressPublication(null);
    }
  }

  private publishSessionOpenProgress(): Promise<void> {
    if (this.disposed || !this.rendererSync.rendererReady || !this.sessionOpenProgress) return Promise.resolve();
    return this.enqueueSessionOpenProgressPublication(this.sessionOpenProgress.stage);
  }

  private enqueueSessionOpenProgressPublication(stage: SessionOpenProgressStage | null): Promise<void> {
    this.sessionOpenProgressPublication = this.sessionOpenProgressPublication.then(async () => {
      if (this.disposed) return;
      try {
        await this.postRendererMessage({ kind: "sessionOpenProgress", stage });
      } catch {
        // A renderer may disappear between scheduling and delivery. Progress is
        // presentational and must never change the session-open outcome.
      }
    });
    return this.sessionOpenProgressPublication;
  }

  private async postImportResponse(response: OpenWranglerResponse): Promise<void> {
    await this.rendererSync.postImportResponse(response);
  }

  private hasHydratedRenderer(): boolean {
    return this.rendererSync.hasHydratedRenderer();
  }

  private isRendererSynchronizableForSession(sessionId: string): boolean {
    return Boolean(
      !this.disposed &&
      !this.opening &&
      this.rendererSync.rendererReady &&
      this.sessionId === sessionId &&
      this.snapshot?.metadata.sessionId === sessionId
    );
  }

  private invalidateRendererSynchronization(): void {
    this.rendererSync.invalidate();
  }

  private waitForRendererSynchronizationAcknowledgement(
    syncId: string,
    deadlineMs = Number.POSITIVE_INFINITY
  ): Promise<boolean> {
    return this.rendererSync.waitForAcknowledgement(syncId, deadlineMs);
  }

  private scheduleRendererStartupRecovery(): void {
    this.rendererSync.scheduleStartupRecovery();
  }

  private clearRendererStartupRecoveryTimer(): void {
    this.rendererSync.clearStartupRecoveryTimer();
  }

  private codePreviewLayoutTransitionPending(): boolean {
    if (this.codePreviewReveal?.pending) return true;
    const snapshot = this.snapshot;
    if (!snapshot || !this.panel.active || OpenWranglerPanel.activePanel !== this) return false;
    const behavior = getSetting<"onDraft" | "always" | "never">("panelRevealBehavior", "onDraft");
    const draftStepId = snapshot.metadata.draftStep?.id;
    const changedSession = this.codePreviewReveal?.sessionId !== snapshot.metadata.sessionId;
    if (behavior === "never") return false;

    return changedSession && (behavior === "always" || draftStepId !== undefined);
  }

  private revealCodePreviewAfterRendererSynchronization(synchronization: RendererSynchronizationIdentity): void {
    if (!synchronization.layoutTransitionPending || this.codePreviewReveal?.pending) return;
    const snapshot = this.snapshot;
    const canReveal =
      snapshot !== undefined &&
      synchronization.sessionId === snapshot.metadata.sessionId &&
      synchronization.revision === snapshot.metadata.revision &&
      this.hasHydratedRenderer() &&
      this.codePreviewLayoutTransitionPending();
    if (!canReveal || !snapshot) {
      if (this.hasHydratedRenderer()) this.rendererSync.schedulePublishedViewSynchronization();
      else this.scheduleRendererSynchronization(false);
      return;
    }

    const reveal = { sessionId: snapshot.metadata.sessionId, pending: true };
    this.codePreviewReveal = reveal;
    const settleLayout = (): void => {
      reveal.pending = false;
      if (!this.disposed && this.codePreviewReveal === reveal) {
        this.rendererSync.schedulePublishedViewSynchronization();
      }
    };
    void vscode.commands
      .executeCommand("openWrangler.showCodePreview", { preserveFocus: true })
      .then(settleLayout, (error: unknown) => {
        this.bridge.reportDiagnostic?.(
          `Open Wrangler could not reveal Code Preview: ${error instanceof Error ? error.message : String(error)}`
        );
        settleLayout();
      });
  }

  private requestRendererImportOptionsChange(): Promise<RendererImportPreparation | undefined> {
    return this.rendererSync.requestImportOptionsChange();
  }

  private scheduleRendererSynchronization(clearInspection: boolean): void {
    this.rendererSync.scheduleSynchronization(clearInspection);
  }

  private prepareSnapshot(): void | Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId || !this.snapshot) return;
    const generation = this.rendererSync.rendererGeneration;
    const offer = { viewContextId: `${SNAPSHOT_VIEW_CONTEXT_PREFIX}${createSecureNonce()}`, sent: false };
    this.snapshotOffer = offer;
    const settle = (): void | Promise<void> => {
      if (
        this.disposed ||
        this.sessionId !== sessionId ||
        generation !== this.rendererSync.rendererGeneration ||
        this.snapshotOffer !== offer ||
        this.currentRuntimeReplacement()
      )
        return;
      const committed = this.bridge.getPagePublication?.(sessionId);
      const requestId = committed?.viewRequestId;
      const publication =
        requestId === undefined
          ? undefined
          : [...this.forwardedRequests].find(
              ([, owner]) => owner.page?.sessionId === sessionId && owner.page.requestId === requestId
            )?.[0];
      if (publication) return publication.then(settle, settle);
      if (
        committed &&
        this.snapshot &&
        (this.snapshot.page !== committed.page ||
          this.snapshot.metadata.revision !== committed.revision ||
          this.snapshot.metadata.filterModel !== committed.metadata.filterModel)
      ) {
        this.snapshot = {
          ...this.snapshot,
          metadata: withoutDatasetStats(committed.metadata),
          page: committed.page,
          summaries: []
        };
        this.sessionRevision = committed.revision;
      }
      this.latestPageViewRequestId = undefined;
      this.snapshotViewContextId = undefined;
      this.bridge.setViewContext?.(sessionId, undefined);
    };
    return settle();
  }

  private enqueueRendererSynchronization(clearInspection: boolean): Promise<void> {
    return this.rendererSync.enqueueSynchronization(clearInspection);
  }

  private activate(): void {
    if (this.disposed) return;
    const previous = OpenWranglerPanel.activePanel;
    if (previous !== this) {
      OpenWranglerPanel.activePanel = this;
      if (previous) void previous.postStepInspectionCleared(false);
      void this.postStepInspectionCleared(true);
      revealSideBar((message) => this.bridge.reportDiagnostic?.(message));
    }
    void vscode.commands.executeCommand(
      "setContext",
      "openWrangler.canChangeImportOptions",
      canChangeImportOptions(this.source)
    );
    this.bridge.setActiveSession?.(this.sessionId);
    this.scheduleRendererStartupRecovery();
  }

  private deactivate(): void {
    this.clearRendererStartupRecoveryTimer();
    if (OpenWranglerPanel.activePanel !== this) return;
    OpenWranglerPanel.activePanel = undefined;
    this.bridge.setActiveSession?.(undefined);
    void vscode.commands.executeCommand("setContext", "openWrangler.canChangeImportOptions", false);
  }

  private async postStepInspectionCleared(resumeProfiling: boolean): Promise<void> {
    if (this.disposed) return;
    await this.postRendererMessage({ kind: "stepInspectionCleared", resumeProfiling });
  }

  private postRuntimeResponse(request: OpenWranglerRequest, response: OpenWranglerResponse): Promise<boolean> {
    if (request.kind === "inspectStep") {
      return this.postRendererMessage({
        kind: "stepInspectionResult",
        stepId: request.stepId,
        offset: request.offset,
        limit: request.limit,
        columnOffset: request.columnOffset,
        columnLimit: request.columnLimit,
        response
      });
    }
    return this.post(response);
  }

  private async postUnpublishedAuthoritativeSnapshot(): Promise<void> {
    if (!this.unpublishedAuthoritativeSnapshot || !this.snapshot) return;
    if (this.changingImportOptions && this.rendererSync.rendererReady) return;
    this.unpublishedAuthoritativeSnapshot = false;
    await this.post(this.snapshot);
  }

  private async rememberConfirmedFileImportOptions(metadata: SessionMetadata): Promise<void> {
    const { source, backend, rLibrary } = metadata;
    this.backend = backend;
    this.rLibrary = rLibrary;
    this.panel.title = `Open Wrangler: ${sourceDisplayLabel(source)} (${engineLabel(backend, rLibrary)})`;
    if (isRemoteSource(source)) return;
    const uri = fileSourceUri(source);
    if (!uri) return;
    try {
      await rememberConfirmedFileConfiguration(
        this.context.workspaceState,
        uri,
        source.importOptions,
        backend,
        this.backendPreference,
        rLibrary
      );
    } catch (error) {
      try {
        this.bridge.reportDiagnostic?.(
          `Open Wrangler could not remember confirmed import options for ${source.label}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      } catch {
        // A diagnostic failure must not undo an accepted session.
      }
      if (this.disposed) return;
      try {
        void Promise.resolve(
          vscode.window.showWarningMessage(
            "Open Wrangler could not save this file's import settings and dataframe engine. The current session remains available, but reopening may use different settings or a different engine."
          )
        ).catch(() => undefined);
      } catch {
        // A failed warning surface must not destabilize the active session.
      }
    }
  }

  private renderHtml(): string {
    const webview = this.panel.webview;
    return renderOpenWranglerWebviewHtml({
      extensionPath: this.context.extensionPath,
      backend: this.backend,
      source: this.source,
      webview,
      asWebviewUri: (uri) => webview.asWebviewUri(uri)
    });
  }
}

export type { EditorActionMessage };
