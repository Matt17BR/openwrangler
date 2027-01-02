import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import type {
  ColumnSchema,
  DataBackend,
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
import {
  engineLabel,
  isFileDatasetSource,
  isReadOnlySource,
  isRemoteSource,
  sourceDisplayLabel
} from "../shared/protocol";
import {
  isRecoveryViewContextId,
  SNAPSHOT_VIEW_CONTEXT_PREFIX,
  type SessionPresentation,
  type SessionRecoveryContext
} from "../shared/sessionRecovery";
import { canRequestLiveSessionMode, sessionModeAction } from "../shared/sessionMode";
import { encodeGridViewState, type GridViewState } from "../shared/viewState";
import type { SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import type { ProgressResponse } from "../shared/protocol";
import type { FileEngine } from "../shared/operations";
import { recipeOwnEngine, recipeSupportsEngine, type RecipePlan } from "../shared/recipes";
import type {
  BridgeRequestOptions,
  FilePlanColumnMappingChooser,
  FileReconfigurationOptions,
  OpenWranglerBridge
} from "./dataBridge";
import { configuredRLibrary, getSetting } from "./configuration";
import { rememberConfirmedFileConfiguration } from "./files/confirmedFileConfigurations";
import {
  buildAutoSavedRecipe,
  clearAutoSavedFilePlan,
  getAutoSavedFilePlan,
  rememberAutoSavedFilePlan
} from "./files/savedFilePlanStore";
import { SourceFileWatcher } from "./files/sourceFileWatcher";
import { NotebookVariableWatcher } from "./notebooks/notebookVariableWatcher";
import { dependencyGuardRecoveryGuidance } from "./pythonDependencyState";
import { automaticBackends } from "./pythonEnvironmentModel";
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
import { evaluateEngineAdvisor } from "./webviewPanelAdvisor";
import { renderOpenWranglerWebviewHtml } from "./webviewPanelHtml";
import {
  isCurrentBackendChange,
  runBackendChange,
  runExcelSheetSwitch,
  runImportOptionsChange,
  runRecipeApply,
  runSourceFileReload,
  type FailedBackendChange,
  type WebviewPanelReconfigurationHost
} from "./webviewPanelReconfiguration";
import {
  publishPendingRecoveryOffer,
  publishRecoveryOffer,
  scheduleRecoveryRefresh,
  type PendingRuntimeReplacement,
  type WebviewPanelRecoveryHost
} from "./webviewPanelRecovery";
import {
  isProgressReportingRequest,
  mergeDatasetStatsIntoSnapshot,
  mergePageIntoSnapshot,
  mergeSummariesIntoSnapshot,
  reportApplyDraftErrorDiagnostic,
  untrustedRequestError
} from "./webviewPanelRequestHelpers";
import {
  canChangeImportOptions,
  correlateViewError,
  fetchGridBlockSize,
  fileEngine,
  fileSourceUri,
  isRecoveryForegroundRequest,
  modeName,
  panelRuntimeCleanupOptions,
  viewRequestIdProperty,
  withoutDatasetStats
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
  private excelSheets: { sessionId: string; sheets: readonly string[]; activeSheet?: string } | undefined;
  private excelSheetsCancellation: vscode.CancellationTokenSource | undefined;
  private sourceFileWatcher: SourceFileWatcher | undefined;
  private watchedSourceFilePath: string | undefined;
  private sourceFileChangedSessionId: string | undefined;
  private notebookVariableWatcher: NotebookVariableWatcher | undefined;
  private watchedNotebookUri: string | undefined;
  private notebookVariableStaleSessionId: string | undefined;
  private autoRefreshPaused = false;
  private pendingRefreshNotice:
    { readonly previousRows: number | null; readonly previousColumns: number; readonly automatic: boolean } | undefined;
  private cachedReconfigurationHost: WebviewPanelReconfigurationHost | undefined;
  private sourceSchemaForAutoSave: readonly ColumnSchema[] | undefined;
  private pendingSavedFilePlan: { readonly sessionId: string; readonly stepCount: number } | undefined;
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
    private initialMode?: SessionMode,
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
    this.sourceFileWatcher?.dispose();
    this.sourceFileWatcher = undefined;
    this.watchedSourceFilePath = undefined;
    this.sourceFileChangedSessionId = undefined;
    this.notebookVariableWatcher?.dispose();
    this.notebookVariableWatcher = undefined;
    this.watchedNotebookUri = undefined;
    this.notebookVariableStaleSessionId = undefined;
    this.pendingSavedFilePlan = undefined;
    this.excelSheetsCancellation?.cancel();
    this.excelSheetsCancellation?.dispose();
    this.excelSheetsCancellation = undefined;
    this.excelSheets = undefined;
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
      if (this.excelSheets && this.excelSheets.sessionId === this.sessionId) {
        void this.postRendererMessage({ kind: "excelSheets", ...this.excelSheets });
      }
      if (this.sourceFileChangedSessionId && this.sourceFileChangedSessionId === this.sessionId) {
        void this.postRendererMessage({ kind: "sourceFileChanged", sessionId: this.sessionId, changed: true });
      }
      if (this.notebookVariableStaleSessionId && this.notebookVariableStaleSessionId === this.sessionId) {
        void this.postRendererMessage({ kind: "notebookVariableStale", sessionId: this.sessionId, stale: true });
      }
      if (this.pendingSavedFilePlan && this.pendingSavedFilePlan.sessionId === this.sessionId) {
        void this.postRendererMessage({ kind: "savedFilePlanAvailable", ...this.pendingSavedFilePlan });
      }
      void this.postRendererMessage({ kind: "autoRefreshState", paused: this.autoRefreshPaused });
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

    if (decoded.kind === "applyImportOptions") {
      await this.enqueueFileReconfiguration((generation) =>
        runImportOptionsChange(this.reconfigurationHost(), generation, decoded.importOptions)
      );
      return;
    }

    if (decoded.kind === "switchExcelSheet") {
      await this.enqueueExcelSheetSwitch(decoded.sheetName);
      return;
    }

    if (decoded.kind === "reloadSourceFile") {
      await this.enqueueSourceFileReload();
      return;
    }

    if (decoded.kind === "dismissSourceFileChanged") {
      this.sourceFileChangedSessionId = undefined;
      return;
    }

    if (decoded.kind === "reloadNotebookVariable") {
      await this.reloadNotebookVariable();
      return;
    }

    if (decoded.kind === "dismissNotebookVariableStale") {
      this.notebookVariableStaleSessionId = undefined;
      return;
    }

    if (decoded.kind === "setAutoRefreshPaused") {
      this.autoRefreshPaused = decoded.paused;
      void this.postRendererMessage({ kind: "autoRefreshState", paused: this.autoRefreshPaused });
      return;
    }

    if (decoded.kind === "restoreSavedFilePlan") {
      await this.restoreSavedFilePlan();
      return;
    }

    if (decoded.kind === "dismissSavedFilePlan") {
      await this.dismissSavedFilePlan();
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

    if (decoded.kind === "changeRuntime") {
      const updated = await vscode.commands.executeCommand<string | undefined>("openWrangler.changeRuntime");
      if (updated !== undefined && !this.disposed && !this.sessionId) {
        await this.open();
      }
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

  private enqueueFileReconfiguration(run: (generation: number) => Promise<void>): Promise<void> {
    this.failedBackendChange = undefined;
    const generation = ++this.openAttemptGeneration;
    this.sessionOpenCancellation?.cancel();
    this.importChangeCancellation?.cancel();
    const task = this.importChangeTail.catch(() => undefined).then(() => run(generation));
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

  private enqueueImportOptionsChange(): Promise<void> {
    return this.enqueueFileReconfiguration((generation) => this.changeImportOptions(generation));
  }

  private enqueueExcelSheetSwitch(sheetName: string): Promise<void> {
    return this.enqueueFileReconfiguration((generation) =>
      runExcelSheetSwitch(this.reconfigurationHost(), generation, sheetName)
    );
  }

  private enqueueSourceFileReload(automatic = false): Promise<void> {
    const previousShape = this.snapshot?.metadata.shape;
    this.pendingRefreshNotice = previousShape
      ? { previousRows: previousShape.rows, previousColumns: previousShape.columns, automatic }
      : undefined;
    return this.enqueueFileReconfiguration(async (generation) => {
      try {
        await runSourceFileReload(this.reconfigurationHost(), generation);
      } finally {
        this.pendingRefreshNotice = undefined;
      }
    });
  }

  private canSilentlyAutoRefresh(): boolean {
    const metadata = this.snapshot?.metadata;
    return (
      !this.disposed &&
      !this.autoRefreshPaused &&
      !this.opening &&
      !this.changingImportOptions &&
      !this.sessionModeChangeTask &&
      metadata !== undefined &&
      metadata.steps.length === 0 &&
      metadata.draftStep === undefined
    );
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
          if (isCurrentBackendChange(this.reconfigurationHost(), retry)) await this.enqueueBackendChange(retry);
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

  private reconfigurationHost(): WebviewPanelReconfigurationHost {
    this.cachedReconfigurationHost ??= OpenWranglerPanel.createReconfigurationHost(this);
    return this.cachedReconfigurationHost;
  }

  private static createReconfigurationHost(panel: OpenWranglerPanel): WebviewPanelReconfigurationHost {
    return {
      get disposed() {
        return panel.disposed;
      },
      get openAttemptGeneration() {
        return panel.openAttemptGeneration;
      },
      get opening() {
        return panel.opening;
      },
      get sessionId() {
        return panel.sessionId;
      },
      get sessionRevision() {
        return panel.sessionRevision;
      },
      get snapshot() {
        return panel.snapshot;
      },
      get sessionModeChangeTask() {
        return panel.sessionModeChangeTask;
      },
      get hasPendingRuntimeReplacement() {
        return panel.currentRuntimeReplacement() !== undefined;
      },
      get cachedExcelSheets() {
        return panel.excelSheets && panel.excelSheets.sessionId === panel.sessionId
          ? panel.excelSheets.sheets
          : undefined;
      },
      get source() {
        return panel.source;
      },
      set source(value) {
        panel.source = value;
      },
      get bridge() {
        return panel.bridge;
      },
      set bridge(value) {
        panel.bridge = value;
      },
      get backendPreference() {
        return panel.backendPreference;
      },
      set backendPreference(value) {
        panel.backendPreference = value;
      },
      get changingImportOptions() {
        return panel.changingImportOptions;
      },
      set changingImportOptions(value) {
        panel.changingImportOptions = value;
      },
      get importActivity() {
        return panel.importActivity;
      },
      set importActivity(value) {
        panel.importActivity = value;
      },
      get importChangeCancellation() {
        return panel.importChangeCancellation;
      },
      set importChangeCancellation(value) {
        panel.importChangeCancellation = value;
      },
      get failedBackendChange() {
        return panel.failedBackendChange;
      },
      set failedBackendChange(value) {
        panel.failedBackendChange = value;
      },
      get engineAdvisorOfferedSession() {
        return panel.engineAdvisorOfferedSession;
      },
      set engineAdvisorOfferedSession(value) {
        panel.engineAdvisorOfferedSession = value;
      },
      cancelSessionOpen: () => panel.sessionOpenCancellation?.cancel(),
      drainForwardedRequests: () => panel.drainForwardedRequests(),
      fileEngineBridge: (source, engine) => panel.fileEngineBridge(source, engine),
      reconfigureOnBridge: (target, sessionId, revision, source, options) =>
        panel.reconfigureOnBridge(target, sessionId, revision, source, options),
      adoptReconfiguredSession: (response) => panel.adoptReconfiguredSession(response),
      subscribeToRuntimeReplacement: () => panel.subscribeToRuntimeReplacement(),
      finishImportChange: (generation) => panel.finishImportChange(generation),
      fileOpenRequest: (source) => panel.fileOpenRequest(source),
      forward: (request, viewRequestId, options, openAttemptGeneration) =>
        panel.forward(request, viewRequestId, options, openAttemptGeneration),
      postRendererMessage: (message) => panel.postRendererMessage(message),
      postImportResponse: (response) => panel.postImportResponse(response),
      postUnpublishedAuthoritativeSnapshot: () => panel.postUnpublishedAuthoritativeSnapshot()
    };
  }

  private changeImportOptions(generation: number): Promise<void> {
    return runImportOptionsChange(this.reconfigurationHost(), generation);
  }

  private changeBackend(generation: number, retry?: FailedBackendChange, preferredEngine?: FileEngine): Promise<void> {
    return runBackendChange(this.reconfigurationHost(), generation, retry, preferredEngine);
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

  private applyRecipe(
    recipe: RecipePlan,
    targetEngine: FileEngine,
    chooseColumnMapping: FilePlanColumnMappingChooser
  ): Promise<ErrorResponse | undefined> {
    return runRecipeApply(this.reconfigurationHost(), recipe, targetEngine, chooseColumnMapping);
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
    this.attachSourceFileWatcher(response.metadata);
    this.attachNotebookVariableWatcher(response.metadata);
    this.syncAutoSavedFilePlan(response.metadata, false);
    void this.refreshExcelSheets(response.metadata);
    const refreshNotice = this.pendingRefreshNotice;
    if (refreshNotice) {
      this.pendingRefreshNotice = undefined;
      void this.postRendererMessage({
        kind: "sourceRefreshed",
        sessionId: response.metadata.sessionId,
        previousRows: refreshNotice.previousRows,
        nextRows: response.metadata.shape.rows,
        previousColumns: refreshNotice.previousColumns,
        nextColumns: response.metadata.shape.columns,
        automatic: refreshNotice.automatic
      });
    }
    if (OpenWranglerPanel.activePanel === this) this.bridge.setActiveSession?.(this.sessionId);
    if (blockSizeChanged) this.rendererSync.replaceRenderer();
  }

  private attachSourceFileWatcher(metadata: SessionMetadata): void {
    const uri = this.editableLocalFileUri(metadata);
    const filePath = uri?.fsPath;
    const hadPendingFileChange = this.sourceFileChangedSessionId !== undefined;
    this.sourceFileChangedSessionId = undefined;
    if (hadPendingFileChange) {
      void this.postRendererMessage({
        kind: "sourceFileChanged",
        sessionId: metadata.sessionId,
        changed: false
      });
    }
    if (!filePath) {
      this.sourceFileWatcher?.dispose();
      this.sourceFileWatcher = undefined;
      this.watchedSourceFilePath = undefined;
      return;
    }
    if (this.watchedSourceFilePath === filePath && this.sourceFileWatcher) {
      void this.sourceFileWatcher.refreshBaseline();
      return;
    }
    this.sourceFileWatcher?.dispose();
    this.watchedSourceFilePath = filePath;
    this.sourceFileWatcher = new SourceFileWatcher(filePath, () => {
      if (this.disposed || !this.sessionId || this.changingImportOptions) return;
      if (this.canSilentlyAutoRefresh()) {
        void this.enqueueSourceFileReload(true);
        return;
      }
      this.sourceFileChangedSessionId = this.sessionId;
      void this.postRendererMessage({
        kind: "sourceFileChanged",
        sessionId: this.sessionId,
        changed: true
      });
    });
  }

  private attachNotebookVariableWatcher(metadata: SessionMetadata): void {
    const notebookUri =
      metadata.source.kind === "notebookVariable" &&
      typeof metadata.source.uri === "string" &&
      metadata.source.uri.length > 0
        ? metadata.source.uri
        : undefined;
    const hadStale = this.notebookVariableStaleSessionId !== undefined;
    this.notebookVariableStaleSessionId = undefined;
    if (hadStale) {
      void this.postRendererMessage({
        kind: "notebookVariableStale",
        sessionId: metadata.sessionId,
        stale: false
      });
    }
    if (!notebookUri) {
      this.notebookVariableWatcher?.dispose();
      this.notebookVariableWatcher = undefined;
      this.watchedNotebookUri = undefined;
      return;
    }
    if (this.watchedNotebookUri === notebookUri && this.notebookVariableWatcher) return;
    this.notebookVariableWatcher?.dispose();
    this.watchedNotebookUri = notebookUri;
    this.notebookVariableWatcher = new NotebookVariableWatcher(notebookUri, () => {
      if (this.disposed || !this.sessionId || this.opening) return;
      if (this.canSilentlyAutoRefresh()) {
        void this.reloadNotebookVariable(true);
        return;
      }
      this.notebookVariableStaleSessionId = this.sessionId;
      void this.postRendererMessage({
        kind: "notebookVariableStale",
        sessionId: this.sessionId,
        stale: true
      });
    });
  }

  private editableLocalFileUri(metadata: SessionMetadata): vscode.Uri | undefined {
    if (
      metadata.source.kind !== "file" ||
      isReadOnlySource(metadata.source) ||
      isRemoteSource(metadata.source) ||
      isFileDatasetSource(metadata.source) ||
      metadata.source.importOptions?.lakehouse !== undefined
    ) {
      return undefined;
    }
    const uri = fileSourceUri(metadata.source);
    return uri?.scheme === "file" ? uri : undefined;
  }

  private syncAutoSavedFilePlan(metadata: SessionMetadata, offerOnEmpty: boolean): void {
    const uri = this.editableLocalFileUri(metadata);
    if (!uri) {
      this.sourceSchemaForAutoSave = undefined;
      this.clearPendingSavedFilePlan(metadata.sessionId);
      return;
    }
    if (metadata.steps.length === 0) {
      this.sourceSchemaForAutoSave = metadata.schema;
      if (offerOnEmpty) {
        const copiedPending = this.bridge.getSessionPresentation?.(metadata.sessionId)?.copiedPlanPending === true;
        const saved = copiedPending ? undefined : getAutoSavedFilePlan(this.context.workspaceState, uri);
        if (saved && saved.recipe.steps.length > 0) {
          this.pendingSavedFilePlan = { sessionId: metadata.sessionId, stepCount: saved.recipe.steps.length };
          void this.postRendererMessage({ kind: "savedFilePlanAvailable", ...this.pendingSavedFilePlan });
          return;
        }
      } else {
        void clearAutoSavedFilePlan(this.context.workspaceState, uri);
      }
      this.clearPendingSavedFilePlan(metadata.sessionId);
      return;
    }
    this.clearPendingSavedFilePlan(metadata.sessionId);
    const recipe = buildAutoSavedRecipe(metadata, this.sourceSchemaForAutoSave);
    if (recipe) {
      void rememberAutoSavedFilePlan(this.context.workspaceState, uri, recipe);
    }
  }

  private clearPendingSavedFilePlan(sessionId: string | undefined): void {
    if (!this.pendingSavedFilePlan) return;
    const targetSessionId = sessionId ?? this.pendingSavedFilePlan.sessionId;
    this.pendingSavedFilePlan = undefined;
    void this.postRendererMessage({ kind: "savedFilePlanAvailable", sessionId: targetSessionId, stepCount: 0 });
  }

  private async reloadNotebookVariable(automatic = false): Promise<void> {
    if (
      this.disposed ||
      this.opening ||
      this.changingImportOptions ||
      this.sessionModeChangeTask ||
      this.source.kind !== "notebookVariable"
    ) {
      return;
    }
    const previousMetadata = this.snapshot?.metadata;
    if (
      !automatic &&
      previousMetadata?.backend === "r" &&
      (previousMetadata.steps.length > 0 || previousMetadata.draftStep !== undefined)
    ) {
      const choice = await vscode.window.showWarningMessage(
        "Refreshing this R notebook dataframe will reset its current cleaning steps.",
        { modal: true },
        "Refresh and Reset"
      );
      if (choice !== "Refresh and Reset" || this.disposed) return;
    }
    const previousSessionId = this.sessionId;
    const previousRevision = this.sessionRevision;
    const previousMode = previousMetadata?.mode;
    const previousShape = previousMetadata?.shape;
    this.notebookVariableStaleSessionId = undefined;
    await this.postRendererMessage({
      kind: "importOptionsState",
      busy: true,
      activity: "Refreshing notebook variable…"
    });
    try {
      await this.drainForwardedRequests();
      if (this.disposed) return;
      if (previousSessionId) {
        this.sessionId = undefined;
        this.snapshot = undefined;
        this.openResponse = undefined;
        try {
          await this.bridge.request(
            { kind: "closeSession", sessionId: previousSessionId, revision: previousRevision },
            panelRuntimeCleanupOptions()
          );
        } catch {
          // Best-effort cleanup before reopening the updated notebook variable.
        }
      }
      if (this.disposed) return;
      if (previousMode) this.initialMode = previousMode;
      await this.open();
      if (!this.disposed && previousShape && this.snapshot?.metadata) {
        void this.postRendererMessage({
          kind: "sourceRefreshed",
          sessionId: this.snapshot.metadata.sessionId,
          previousRows: previousShape.rows,
          nextRows: this.snapshot.metadata.shape.rows,
          previousColumns: previousShape.columns,
          nextColumns: this.snapshot.metadata.shape.columns,
          automatic
        });
      }
    } finally {
      if (!this.disposed) {
        await this.postRendererMessage({ kind: "importOptionsState", busy: false });
      }
    }
  }

  private async restoreSavedFilePlan(): Promise<void> {
    const metadata = this.snapshot?.metadata;
    if (this.disposed || !metadata || metadata.sessionId !== this.sessionId) return;
    const uri = this.editableLocalFileUri(metadata);
    this.clearPendingSavedFilePlan(metadata.sessionId);
    if (!uri) return;
    const saved = getAutoSavedFilePlan(this.context.workspaceState, uri);
    if (!saved) return;
    const currentEngine: FileEngine =
      metadata.backend === "r"
        ? { backend: "r", rLibrary: metadata.rLibrary ?? "base" }
        : { backend: metadata.backend === "duckdb" || metadata.backend === "pandas" ? metadata.backend : "polars" };
    const targetEngine = recipeSupportsEngine(saved.recipe, currentEngine)
      ? currentEngine
      : recipeOwnEngine(saved.recipe);
    const error = await this.applyRecipe(saved.recipe, targetEngine, async () => undefined);
    if (error && !this.disposed) {
      await this.post(error);
    }
  }

  private async dismissSavedFilePlan(): Promise<void> {
    const metadata = this.snapshot?.metadata;
    this.clearPendingSavedFilePlan(metadata?.sessionId ?? this.sessionId);
    if (!metadata) return;
    const uri = this.editableLocalFileUri(metadata);
    if (uri) {
      await clearAutoSavedFilePlan(this.context.workspaceState, uri);
    }
  }

  private async refreshExcelSheets(metadata: SessionMetadata): Promise<void> {
    this.excelSheetsCancellation?.cancel();
    this.excelSheetsCancellation?.dispose();
    this.excelSheetsCancellation = undefined;
    const uri = metadata.source.kind === "file" ? fileSourceUri(metadata.source) : undefined;
    const extension = uri ? path.extname(uri.fsPath).toLowerCase() : "";
    if (!uri || (extension !== ".xlsx" && extension !== ".xls") || !this.bridge.listExcelSheets) {
      this.excelSheets = undefined;
      return;
    }
    const cancellation = new vscode.CancellationTokenSource();
    this.excelSheetsCancellation = cancellation;
    let sheets: readonly string[] | undefined;
    try {
      sheets = await this.bridge.listExcelSheets(metadata.sessionId, metadata.source, metadata.backend, {
        cancellation: cancellation.token
      });
    } catch {
      return;
    } finally {
      if (this.excelSheetsCancellation === cancellation) {
        this.excelSheetsCancellation = undefined;
        cancellation.dispose();
      }
    }
    if (this.disposed || this.sessionId !== metadata.sessionId || !sheets || sheets.length === 0) return;
    const indexedSheet =
      metadata.source.importOptions?.sheetIndex !== undefined
        ? sheets[metadata.source.importOptions.sheetIndex]
        : undefined;
    const activeSheet = metadata.source.importOptions?.sheetName ?? indexedSheet ?? sheets[0];
    this.excelSheets = { sessionId: metadata.sessionId, sheets, activeSheet };
    void this.postRendererMessage({ kind: "excelSheets", ...this.excelSheets });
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
    const trustError = untrustedRequestError(request, this.snapshot, vscode.workspace.isTrusted);
    if (trustError) {
      await this.post(trustError);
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
    const reportsProgress = isProgressReportingRequest(request, this.source, requestOptions);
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
        reportApplyDraftErrorDiagnostic(this.bridge, request, response);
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
        this.attachSourceFileWatcher(response.metadata);
        this.attachNotebookVariableWatcher(response.metadata);
        this.syncAutoSavedFilePlan(response.metadata, true);
        void this.refreshExcelSheets(response.metadata);
      }
      if (response.kind === "planUpdated") {
        this.syncAutoSavedFilePlan(response.metadata, false);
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
          this.snapshot = mergePageIntoSnapshot(this.snapshot, response, sameView);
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
        this.snapshot = mergeSummariesIntoSnapshot(this.snapshot, response.summaries);
      }
      if (
        response.kind === "datasetStats" &&
        request.kind === "getDatasetStats" &&
        response.viewRequestId === request.viewRequestId &&
        this.snapshot &&
        viewContextId !== undefined &&
        viewContextId === this.snapshotViewContextId
      ) {
        this.snapshot = mergeDatasetStatsIntoSnapshot(this.snapshot, response.stats);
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
      response.kind === "cancelled"
    ) {
      return;
    }
    const metadata =
      response.kind === "sessionOpened"
        ? response.metadata
        : this.snapshot?.metadata && this.snapshot.metadata.sessionId === this.sessionId
          ? this.snapshot.metadata
          : undefined;
    const advisor = evaluateEngineAdvisor({
      source: this.source,
      metadata,
      requestKind: request.kind,
      startedAt,
      alreadyOfferedSessionId: this.engineAdvisorOfferedSession
    });
    if (!advisor) return;
    this.engineAdvisorOfferedSession = advisor.sessionId;
    void this.postRendererMessage({ kind: "engineAdvisor", advisor });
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

  private recoveryHost(): WebviewPanelRecoveryHost {
    return {
      bridge: this.bridge,
      currentRuntimeReplacement: () => this.currentRuntimeReplacement(),
      isRendererReady: () => this.rendererSync.rendererReady,
      isSessionModeChanging: () => this.sessionModeChangeTask !== undefined,
      hasForwardedForegroundRequests: () =>
        [...this.forwardedRequests.values()].some(({ generation }) => generation !== undefined),
      backend: () => this.backend,
      snapshot: () => this.snapshot,
      latestPageViewRequestId: () => this.latestPageViewRequestId,
      post: (response) => this.post(response),
      postRendererMessage: (message) => this.postRendererMessage(message)
    };
  }

  private publishPendingRecoveryOffer(): void {
    publishPendingRecoveryOffer(this.recoveryHost());
  }

  private scheduleRecoveryRefresh(): void {
    scheduleRecoveryRefresh(this.recoveryHost());
  }

  private publishRecovery(
    pending: PendingRuntimeReplacement,
    response: Extract<OpenWranglerResponse, { kind: "sessionOpened" | "page" | "stepPreview" | "planUpdated" }>,
    viewIsCurrent: () => boolean
  ): Promise<void> {
    return publishRecoveryOffer(this.recoveryHost(), pending, response, viewIsCurrent);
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
