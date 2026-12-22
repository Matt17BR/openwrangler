import * as vscode from "vscode";
import type { OpenWranglerRequest, OpenWranglerResponse, SessionOpenedResponse } from "../shared/protocol";
import type { GridViewState } from "../shared/viewState";
import { CUSTOM_EDITOR_IDS } from "./files/customEditorIds";
import { OpenWranglerCustomEditorProvider, registerFileCommands, type RFileBridgeFactory } from "./files/fileOpen";
import { registerTrustedPickleConversion } from "./files/trustedPickleConversion";
import { TrustedPickleWorkerLifecycle } from "./files/trustedPickleWorker";
import {
  registerNativeViews,
  type NativeTreeViewId,
  type NativeViewsOwner,
  type NotebookInsertionDiagnosticStatus,
  type ViewSortDispatchStatus
} from "./nativeViews";
import { registerNotebookCommands } from "./notebooks/jupyterBridge";
import {
  NotebookCellResultTracker,
  registerNotebookCellResultAction,
  type NotebookCellResultTrackerDiagnostics
} from "./notebooks/notebookCellResult";
import { NotebookPreviewCoordinator } from "./notebooks/notebookPreviewCoordinator";
import {
  registerPythonInteractiveCommands,
  type PythonInteractiveCommandProvider,
  type PythonInteractiveDiagnostics
} from "./notebooks/pythonInteractiveCommands";
import { registerNotebookRendererMessaging } from "./notebooks/rendererMessaging";
import { PythonBridge } from "./pythonBridge";
import { registerRDocumentCommands } from "./r/rDocumentCommands";
import { createRFileBridge } from "./r/rFileSource";
import {
  registerRInteractiveCommands,
  type LiterateRVariableProvider,
  type RLiveVariableProvider
} from "./r/rInteractiveCommands";
import { registerRuntimeCommands } from "./runtimeCommands";
import { SessionCoordinator } from "./sessionCoordinator";
import { trackSideBarViews } from "./sideBarReveal";
import { OpenWranglerPanel } from "./webviewPanel";

const NOTEBOOK_EDITOR_TITLE_ACTION_CONTEXT = "openWrangler.forceNotebookEditorTitleAction";
const NATIVE_TREE_VIEW_IDS: readonly NativeTreeViewId[] = [
  "openWrangler.dataSources",
  "openWrangler.operations",
  "openWrangler.summary",
  "openWrangler.filters",
  "openWrangler.cleaningSteps"
];

export interface OpenWranglerTestApi {
  request: ReturnType<SessionCoordinator["createBridge"]>["request"];
  setActiveSession(sessionId: string | undefined): void;
  activeSession(): ReturnType<SessionCoordinator["activeSession"]>;
  sessionSnapshot(sessionId: string): ReturnType<SessionCoordinator["sessionSnapshot"]>;
  updateViewState(sessionId: string, state: GridViewState): Promise<void>;
  synchronizePanel(sessionId: string): Promise<boolean>;
  ensurePanelSynchronized(sessionId: string, deadlineMs: number): Promise<boolean>;
  previewPanelStep(
    request: Extract<OpenWranglerRequest, { kind: "previewStep" }>
  ): Promise<SessionOpenedResponse | undefined>;
  rewriteCleaningPlan(
    sessionId: string,
    revision: number,
    stepId: string,
    action: "applyDraft" | "deleteStep"
  ): Promise<OpenWranglerResponse | undefined>;
  panelHydrated(sessionId: string): boolean;
  panelSynchronizable(sessionId: string): boolean;
  panelSynchronizationReceipt(
    sessionId: string
  ): Readonly<{ syncId: string; sessionId: string; revision: number; layoutTransitionPending: boolean }> | undefined;
  retirePanelRenderer(sessionId: string): boolean;
  cancelViewRequests(sessionId: string, viewRequestIds: readonly string[]): void;
  requestExecutionCheckpoint: SessionCoordinator["testingRequestExecutionCheckpoint"];
  sessionSchedulerState(sessionId: string): ReturnType<SessionCoordinator["testingSessionSchedulerState"]>;
  panelOpenResponse(): OpenWranglerResponse | undefined;
  observeNextNotebookPanelOpen(expected: { uri: string; variableName: string }): () => OpenWranglerResponse | undefined;
  diagnostics(): ReturnType<SessionCoordinator["diagnostics"]>;
  restartRuntime(reason?: string): void;
  runtimeGeneration(): number;
  runtimeRunning(): boolean;
  runtimeEnvironment(): Readonly<{ executable: string; source: string; version: string }> | undefined;
  declineRuntimeDependencyInstallation(): Promise<boolean>;
  declineRuntimeDependencyRevalidation(): Promise<boolean>;
  shutdownRuntimeBridgeForTesting(): Promise<void>;
  disposePanelForSession(sessionId: string): Promise<OpenWranglerResponse | undefined>;
  setCodeForExport(code: string): void;
  exportCodeTo(destination: vscode.Uri): Promise<void>;
  notebookInsertionStatus(): NotebookInsertionDiagnosticStatus | undefined;
  viewSortDispatchStatus(): ViewSortDispatchStatus | undefined;
  notebookCellResultDiagnostics(): NotebookCellResultTrackerDiagnostics | undefined;
  pythonInteractiveDiagnostics(): PythonInteractiveDiagnostics | undefined;
}

export interface OpenWranglerExtensionApi {
  getTestingApi(): Promise<OpenWranglerTestApi>;
}

interface ExtensionOwners {
  readonly coordinator: SessionCoordinator;
  readonly pythonBridge: PythonBridge;
  readonly pickleWorkers: TrustedPickleWorkerLifecycle;
  readonly notebookPreview: NotebookPreviewCoordinator;
  readonly cellResults: NotebookCellResultTracker;
  readonly notebookVariables: PythonInteractiveCommandProvider;
  readonly rVariables: RLiveVariableProvider & LiterateRVariableProvider;
  readonly nativeViews: NativeViewsOwner;
  readonly coordinatedBridge: ReturnType<SessionCoordinator["createBridge"]>;
  readonly getDiagnosticOutput: () => vscode.OutputChannel | undefined;
  readonly disposables: vscode.Disposable[];
}

interface ActivationState {
  readonly owners: ExtensionOwners;
  phase: "activating" | "active";
  shutdown?: Promise<void>;
}

let activationState: ActivationState | undefined;
let activeDeactivation: Promise<void> | undefined;

export function isCursorAppName(appName: string): boolean {
  const normalized = appName.trim().toLowerCase();
  return normalized === "cursor" || normalized.startsWith("cursor ");
}

export async function activate(context: vscode.ExtensionContext): Promise<OpenWranglerExtensionApi | undefined> {
  while (activeDeactivation) await activeDeactivation;
  if (activationState) throw new Error("Open Wrangler is already active or activating.");

  const owners = initializeOwners(context);
  const state: ActivationState = { owners, phase: "activating" };
  activationState = state;
  try {
    await vscode.commands.executeCommand(
      "setContext",
      NOTEBOOK_EDITOR_TITLE_ACTION_CONTEXT,
      isCursorAppName(vscode.env.appName)
    );
    assertCurrentActivation(state);
    state.phase = "active";
    if (process.env.OPEN_WRANGLER_EXTENSION_TESTS !== "1") return undefined;
    return {
      getTestingApi: async () => createTestingApi(owners)
    };
  } catch (error) {
    if (activationState === state) activationState = undefined;
    try {
      await (state.shutdown ??= beginDeactivation(owners));
    } catch (shutdownError) {
      throw new AggregateError(
        [...flattenErrors(error), ...flattenErrors(shutdownError)],
        "Open Wrangler activation failed and its initialized owners could not shut down cleanly."
      );
    }
    throw error;
  }
}

export function deactivate(): Promise<void> {
  const state = activationState;
  if (state) {
    activationState = undefined;
    return (state.shutdown ??= beginDeactivation(state.owners));
  }
  return activeDeactivation ?? Promise.resolve();
}

function initializeOwners(context: vscode.ExtensionContext): ExtensionOwners {
  const disposables: vscode.Disposable[] = [];
  const track = <T extends vscode.Disposable>(item: T): T => {
    disposables.push(item);
    context.subscriptions.push(item);
    return item;
  };

  let diagnosticOutput: vscode.OutputChannel | undefined;
  const coordinator = new SessionCoordinator(context.workspaceState, (message) => {
    diagnosticOutput ??= vscode.window.createOutputChannel("Open Wrangler");
    diagnosticOutput.appendLine(message);
  });
  const pythonBridge = new PythonBridge(context);
  const coordinatedBridge = coordinator.createBridge(pythonBridge);
  const pickleWorkers = new TrustedPickleWorkerLifecycle();
  const notebookPreview = new NotebookPreviewCoordinator(context);
  const cellResults = new NotebookCellResultTracker();

  const createRBridge: RFileBridgeFactory = async (source, bindDelegate) => {
    const native = createRFileBridge(context, source);
    try {
      const coordinated = bindDelegate ? bindDelegate(native) : coordinator.createBridge(native);
      return Object.assign(coordinated, { onIdle: () => native.onIdle() });
    } catch (error) {
      native.onIdle();
      throw error;
    }
  };

  const notebookVariables = registerPythonInteractiveCommands(context, coordinator);
  const rVariables = registerRInteractiveCommands(context, coordinator);
  const nativeViews = registerNativeViews(context, coordinator, notebookVariables, rVariables);

  const customEditorProvider = new OpenWranglerCustomEditorProvider(context, coordinatedBridge, createRBridge);
  for (const id of CUSTOM_EDITOR_IDS) {
    track(
      vscode.window.registerCustomEditorProvider(id, customEditorProvider, {
        supportsMultipleEditorsPerDocument: false,
        webviewOptions: { retainContextWhenHidden: true }
      })
    );
  }

  registerFileCommands(context, coordinatedBridge, createRBridge);
  registerTrustedPickleConversion(context, pythonBridge, { runWorker: (options) => pickleWorkers.run(options) });
  registerNotebookCommands(context, coordinator);
  registerNotebookCellResultAction(context, coordinator, cellResults);
  registerNotebookRendererMessaging(context, coordinator, cellResults, notebookPreview);
  registerRDocumentCommands(context, coordinator, { python: notebookVariables, r: rVariables });
  registerRuntimeCommands(context, pythonBridge);

  const treeViews = NATIVE_TREE_VIEW_IDS.map((id) => {
    const view = track(vscode.window.createTreeView(id, { treeDataProvider: nativeViews.treeProvider(id) }));
    return [id, view] as const;
  });
  track(trackSideBarViews(treeViews));
  track(vscode.workspace.registerTextDocumentContentProvider("openwrangler-code", nativeViews.codePreviewProvider()));

  track(
    vscode.commands.registerCommand("openWrangler.openWalkthrough", () =>
      vscode.commands.executeCommand("workbench.action.openWalkthrough", "Matt17BR.openwrangler#gettingStarted", false)
    )
  );
  track(
    vscode.commands.registerCommand("openWrangler.openSettings", () =>
      vscode.commands.executeCommand("workbench.action.openSettings", "@ext:Matt17BR.openwrangler")
    )
  );
  track(
    vscode.commands.registerCommand("openWrangler.reportIssue", () =>
      vscode.env.openExternal(
        vscode.Uri.parse(
          `https://github.com/Matt17BR/openwrangler/issues/new?title=${encodeURIComponent("Open Wrangler issue")}&body=${encodeURIComponent(`VS Code: ${vscode.version}\nOS: ${process.platform}\n\nSteps to reproduce:\n`)}`
        )
      )
    )
  );

  cellResults.start();
  rVariables.startAutomaticDiscovery();

  return {
    coordinator,
    pythonBridge,
    pickleWorkers,
    notebookPreview,
    cellResults,
    notebookVariables,
    rVariables,
    nativeViews,
    coordinatedBridge,
    getDiagnosticOutput: () => diagnosticOutput,
    disposables
  };
}

function createTestingApi(owners: ExtensionOwners): OpenWranglerTestApi {
  const { coordinator, pythonBridge, coordinatedBridge, nativeViews, cellResults, notebookVariables } = owners;
  return {
    request: (request, options) => coordinatedBridge.request(request, options),
    setActiveSession: (sessionId) => coordinator.setActive(sessionId),
    activeSession: () => coordinator.activeSession(),
    sessionSnapshot: (sessionId) => coordinator.sessionSnapshot(sessionId),
    updateViewState: async (sessionId, state) => coordinatedBridge.updateViewState?.(sessionId, state),
    synchronizePanel: (sessionId) => OpenWranglerPanel.synchronizePanelForSession(sessionId),
    ensurePanelSynchronized: (sessionId, deadlineMs) =>
      OpenWranglerPanel.ensurePanelSynchronizedForSession(sessionId, deadlineMs),
    previewPanelStep: (request) => OpenWranglerPanel.previewStepForSessionForTesting(request),
    rewriteCleaningPlan: async (sessionId, revision, stepId, action) =>
      coordinatedBridge.rewriteCleaningPlan?.(sessionId, revision, stepId, action, {
        offset: 0,
        limit: 20,
        columnOffset: 0,
        columnLimit: 32
      }),
    panelHydrated: (sessionId) => OpenWranglerPanel.panelHydratedForSession(sessionId),
    panelSynchronizable: (sessionId) => OpenWranglerPanel.panelSynchronizableForSession(sessionId),
    panelSynchronizationReceipt: (sessionId) => OpenWranglerPanel.panelSynchronizationReceiptForSession(sessionId),
    retirePanelRenderer: (sessionId) => OpenWranglerPanel.retireRendererForSessionForTesting(sessionId),
    cancelViewRequests: (sessionId, viewRequestIds) =>
      coordinatedBridge.cancelViewRequests?.(sessionId, viewRequestIds),
    requestExecutionCheckpoint: (sessionId, requestKind, viewRequestId) =>
      coordinator.testingRequestExecutionCheckpoint(sessionId, requestKind, viewRequestId),
    sessionSchedulerState: (sessionId) => coordinator.testingSessionSchedulerState(sessionId),
    panelOpenResponse: () => OpenWranglerPanel.openResponseForTesting(),
    observeNextNotebookPanelOpen: (expected) => OpenWranglerPanel.observeNextNotebookPanelOpenForTesting(expected),
    diagnostics: () => coordinator.diagnostics(),
    restartRuntime: (reason) => pythonBridge.restart(reason),
    runtimeGeneration: () => pythonBridge.runtimeGeneration,
    runtimeRunning: () => pythonBridge.runtimeRunning,
    runtimeEnvironment: () => pythonBridge.runtimeEnvironmentForTesting(),
    declineRuntimeDependencyInstallation: () => pythonBridge.declineMissingDependencyInstallForTesting(),
    declineRuntimeDependencyRevalidation: () => pythonBridge.declineRuntimeDependencyRevalidationForTesting(),
    shutdownRuntimeBridgeForTesting: () => pythonBridge.shutdown(),
    disposePanelForSession: (sessionId) => OpenWranglerPanel.disposePanelForSession(sessionId),
    setCodeForExport: (code) => nativeViews.setCodeForExport(code),
    exportCodeTo: (destination) => nativeViews.exportCodeTo(destination),
    notebookInsertionStatus: () => nativeViews.notebookInsertionStatus(),
    viewSortDispatchStatus: () => nativeViews.viewSortDispatchStatus(),
    notebookCellResultDiagnostics: () => cellResults.diagnosticsForTesting(),
    pythonInteractiveDiagnostics: () => notebookVariables.diagnosticsForTesting()
  };
}

function assertCurrentActivation(state: ActivationState): void {
  if (activationState !== state || state.phase !== "activating") {
    throw new Error("Open Wrangler activation was cancelled before it completed.");
  }
}

function beginDeactivation(owners: ExtensionOwners): Promise<void> {
  if (activeDeactivation) return activeDeactivation;
  const shutdown = shutdownOwners(owners);
  activeDeactivation = shutdown;
  void shutdown.then(
    () => {
      if (activeDeactivation === shutdown) activeDeactivation = undefined;
    },
    () => {
      if (activeDeactivation === shutdown) activeDeactivation = undefined;
    }
  );
  return shutdown;
}

async function shutdownOwners(owners: ExtensionOwners): Promise<void> {
  const failures: unknown[] = [];
  const runSync = (action: () => void): void => {
    try {
      action();
    } catch (error) {
      failures.push(...flattenErrors(error));
    }
  };
  const runAsync = async (action: () => Promise<unknown>): Promise<void> => {
    try {
      await action();
    } catch (error) {
      failures.push(...flattenErrors(error));
    }
  };

  for (const disposable of [...owners.disposables].reverse()) {
    runSync(() => disposable.dispose());
  }
  await Promise.all([
    runAsync(() => owners.pickleWorkers.shutdown()),
    runAsync(() => owners.rVariables.shutdown()),
    runAsync(() => owners.coordinator.shutdown()),
    runAsync(() => owners.pythonBridge.shutdown())
  ]);
  runSync(() => owners.notebookVariables.dispose());
  runSync(() => owners.cellResults.dispose());
  runSync(() => owners.notebookPreview.dispose());
  runSync(() => owners.getDiagnosticOutput()?.dispose());

  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "Open Wrangler extension deactivation encountered multiple shutdown failures.");
  }
}

function flattenErrors(error: unknown): unknown[] {
  return error instanceof AggregateError ? error.errors.flatMap(flattenErrors) : [error];
}
