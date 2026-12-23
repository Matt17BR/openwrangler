import * as path from "path";
import { randomUUID } from "crypto";
import * as vscode from "vscode";
import {
  hasActiveFilters,
  hasActiveSort,
  isViewFilterRemovalTarget,
  viewFilterRemovalSignature,
  viewSortModelSignature
} from "../shared/filterModel";
import {
  canEditLatestStep,
  canStartOperation,
  operationByKind,
  operationCatalog,
  supportsOperation
} from "../shared/operations";
import { isRemoteSource, supportsViewingCapability } from "../shared/protocol";
import type { OperationKind } from "../shared/protocol";
import { runtimeIdentityForSessionMetadata } from "../shared/runtimeIdentity";
import { cleaningUnavailableReason } from "../shared/sessionMode";
import { SessionCoordinator, type ActiveSessionSnapshot } from "./sessionCoordinator";
import { OpenWranglerPanel, SESSION_BOUND_EXPORT_DATA_COMMAND } from "./webviewPanel";
import { sessionSourceFileUris } from "./sessionOrigin";
import { createNativeViewsDataExport } from "./nativeViewsDataExport";
import {
  createNativeViewsRunnableScriptExport,
  exportScriptFile,
  runnableScriptUnavailableReason
} from "./nativeViewsRunnableScript";
import { insertGeneratedNotebookCell, type NotebookInsertionResult } from "./notebooks/notebookInsertion";
import { captureExportSourceProtection } from "./files/safeFileExport";
import { insertGeneratedRDocumentCode } from "./r/rDocumentInsertion";
import type { OpenWranglerBridge } from "./dataBridge";
import type { NotebookLiveVariableProvider } from "./notebooks/pythonInteractiveCommands";
import { DatabaseExplorerTreeProvider } from "./nativeViewsDatabaseExplorer";
import { explorerDatabaseBackend, rememberExplorerDatabase } from "./files/databaseExplorerStore";
import type { RLiveVariableProvider } from "./r/rInteractiveCommands";
import {
  CodePreviewDocumentProvider,
  codePreviewActionFailureMessage,
  reportCodePreviewActionFailure
} from "./nativeViewsCodePreview";
import { RecipeCodeLinkStore } from "./recipes/recipeCodeLinks";
import {
  VIEW_SORT_HANDLE_KIND,
  ViewGroupNode,
  ViewNode,
  cleaningStepNodes,
  cleaningStepsContext,
  dataSourceNodes,
  decodeViewSortTargetToken,
  filterNodes,
  isStepInspectionActive,
  operationNodes,
  selectedCleaningStepHandle,
  summaryNodes,
  viewSortRegistryContext,
  type ViewSortHandle,
  type ViewSortTarget,
  type ViewSortTargetResolution,
  type ViewTreeNode
} from "./nativeViewsTreeNodes";

type ViewKind = "dataSources" | "operations" | "summary" | "filters" | "steps";
type ViewSortAction = "moveUp" | "moveDown" | "remove";
export type ViewSortDispatchStatus =
  | "sent"
  | "invalid-target"
  | "stale-target"
  | "inspection-active"
  | "priority-boundary"
  | "panel-unavailable"
  | "unsupported";

export type NotebookInsertionDiagnosticStatus =
  | NotebookInsertionResult["status"]
  | "untrusted"
  | "missing-code"
  | "unsupported-source"
  | "missing-notebook"
  | "missing-source-document"
  | "dispatching";

class OpenWranglerTreeProvider implements vscode.TreeDataProvider<ViewTreeNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<ViewTreeNode | undefined>();
  private readonly subscriptions: vscode.Disposable[] = [this.changeEmitter];
  private snapshot: ActiveSessionSnapshot | undefined;
  private sortRegistryContext: string;
  private cleaningStepsContext: string | undefined;
  private readonly sortTargets = new Map<string, ViewSortTarget>();
  private readonly sortTokens = new Map<string, string>();
  private disposed = false;

  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(
    private readonly kind: ViewKind,
    coordinator: SessionCoordinator,
    private readonly notebookVariables?: NotebookLiveVariableProvider,
    private readonly rVariables?: RLiveVariableProvider
  ) {
    this.snapshot = coordinator.activeSession();
    this.sortRegistryContext = this.kind === "filters" ? viewSortRegistryContext(this.snapshot) : "";
    this.cleaningStepsContext = this.kind === "steps" ? cleaningStepsContext(this.snapshot) : undefined;
    try {
      this.subscriptions.push(
        coordinator.onDidChangeActiveSession((snapshot) => {
          this.snapshot = snapshot;
          if (this.kind === "filters") {
            const nextContext = viewSortRegistryContext(snapshot);
            if (nextContext === this.sortRegistryContext) return;
            this.sortRegistryContext = nextContext;
            this.sortTargets.clear();
            this.sortTokens.clear();
          }
          if (this.kind === "steps") {
            const nextStepsContext = cleaningStepsContext(snapshot);
            if (nextStepsContext === this.cleaningStepsContext) return;
            this.cleaningStepsContext = nextStepsContext;
          }
          this.changeEmitter.fire(undefined);
        })
      );
      if (this.kind === "dataSources" && this.notebookVariables) {
        this.subscriptions.push(this.notebookVariables.onDidChangeVariables(() => this.changeEmitter.fire(undefined)));
      }
      if (this.kind === "dataSources" && this.rVariables) {
        this.subscriptions.push(this.rVariables.onDidChangeVariables(() => this.changeEmitter.fire(undefined)));
      }
    } catch (error) {
      throw withNativeCleanupFailures(
        error,
        disposeNativeDisposables(this.subscriptions.splice(0)),
        "Open Wrangler could not roll back a partial native tree provider."
      );
    }
  }

  getTreeItem(element: ViewTreeNode): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ViewTreeNode): ViewTreeNode[] {
    if (element) return element instanceof ViewGroupNode ? [...element.children] : [];
    if (this.kind === "dataSources") {
      return dataSourceNodes(this.notebookVariables?.snapshot(), this.rVariables?.snapshot());
    }
    if (this.kind === "operations") return operationNodes(this.snapshot?.metadata);
    if (!this.snapshot) return [new ViewNode("No active dataframe", "Open a data file or notebook variable", "info")];
    if (this.kind === "summary") return summaryNodes(this.snapshot);
    if (this.kind === "filters") {
      return filterNodes(this.snapshot, (target) => this.registerViewSortTarget(target));
    }
    return cleaningStepNodes(this.snapshot);
  }

  resolveViewSortTarget(value: unknown): ViewSortTargetResolution {
    const decoded = decodeViewSortTargetToken(value);
    if (decoded.kind !== "token") return decoded;
    const target = this.sortTargets.get(decoded.token);
    return target ? { kind: "resolved", target } : { kind: "stale" };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sortTargets.clear();
    this.sortTokens.clear();
    const failures = disposeNativeDisposables(this.subscriptions.splice(0));
    if (failures.length > 0) {
      throw new AggregateError(failures, "Open Wrangler native tree provider cleanup failed.");
    }
  }

  private registerViewSortTarget(target: ViewSortTarget): ViewSortHandle {
    const key = `${target.index}\u0000${target.column}`;
    let token = this.sortTokens.get(key);
    if (!token) {
      token = randomUUID();
      this.sortTokens.set(key, token);
    }
    this.sortTargets.set(token, target);
    return { kind: VIEW_SORT_HANDLE_KIND, token };
  }
}

export interface NativeViewsTestController {
  exportCodeTo(destination: vscode.Uri): Promise<void>;
  notebookInsertionStatus(): NotebookInsertionDiagnosticStatus | undefined;
  viewSortDispatchStatus(): ViewSortDispatchStatus | undefined;
}

export type NativeTreeViewId =
  | "openWrangler.dataSources"
  | "openWrangler.databaseExplorer"
  | "openWrangler.operations"
  | "openWrangler.summary"
  | "openWrangler.filters"
  | "openWrangler.cleaningSteps";

export interface NativeViewsOwner extends NativeViewsTestController {
  treeProvider(id: NativeTreeViewId): vscode.TreeDataProvider<vscode.TreeItem>;
  codePreviewProvider(): CodePreviewDocumentProvider;
}

type RetainNativeDisposable = <T extends vscode.Disposable>(disposable: T) => T;
type RegisterNativeCommand = <T extends unknown[]>(
  command: string,
  callback: (...args: T) => unknown,
  thisArg?: unknown
) => vscode.Disposable;
type NativeRegistrationContext = Pick<vscode.ExtensionContext, "extensionPath" | "subscriptions">;

const NATIVE_PLAN_CONTEXT_KEYS = [
  "openWrangler.hasDraft",
  "openWrangler.canChangePlan",
  "openWrangler.canInsertNotebookCode",
  "openWrangler.canInsertRDocumentCode",
  "openWrangler.canExportRunnableScript"
] as const;
type NativePlanContextValues = readonly [boolean, boolean, boolean, boolean, boolean];
const CLEARED_NATIVE_PLAN_CONTEXTS: NativePlanContextValues = [false, false, false, false, false];

class NativePlanContextOwner implements vscode.Disposable {
  private latest: NativePlanContextValues | undefined;
  private drainActive = false;
  private disposed = false;

  update(snapshot: ActiveSessionSnapshot | undefined): void {
    if (this.disposed) return;
    this.enqueue([
      Boolean(snapshot?.metadata.draftStep),
      canEditLatestStep(snapshot?.metadata),
      snapshot?.metadata.capabilities?.notebookInsert === true,
      snapshot?.metadata.capabilities?.documentInsert === true,
      snapshot !== undefined && runnableScriptUnavailableReason(snapshot.metadata) === undefined
    ]);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.latest = CLEARED_NATIVE_PLAN_CONTEXTS;
    this.startDrain();
  }

  private enqueue(values: NativePlanContextValues): void {
    this.latest = values;
    this.startDrain();
  }

  private startDrain(): void {
    if (this.drainActive) return;
    this.drainActive = true;
    const drain = this.drain();
    void drain.then(
      () => this.finishDrain(),
      () => this.finishDrain()
    );
  }

  private async drain(): Promise<void> {
    while (this.latest) {
      const values = this.latest;
      this.latest = undefined;
      for (let index = 0; index < NATIVE_PLAN_CONTEXT_KEYS.length; index += 1) {
        try {
          await vscode.commands.executeCommand("setContext", NATIVE_PLAN_CONTEXT_KEYS[index], values[index]);
        } catch {
          // Context keys are advisory UI state. Own every rejection here so a
          // failed key cannot break sequencing or strand the final rollback.
        }
      }
    }
  }

  private finishDrain(): void {
    this.drainActive = false;
    if (this.latest) this.startDrain();
  }
}

export function registerNativeViews(
  extensionContext: vscode.ExtensionContext,
  coordinator: SessionCoordinator,
  notebookVariables?: NotebookLiveVariableProvider,
  rVariables?: RLiveVariableProvider,
  bridge?: OpenWranglerBridge,
  recipeCodeLinks?: RecipeCodeLinkStore
): NativeViewsOwner {
  const registrations: vscode.Disposable[] = [];
  const retained = new Set<vscode.Disposable>();
  const retain = <T extends vscode.Disposable>(disposable: T): T => {
    if (!retained.has(disposable)) {
      retained.add(disposable);
      registrations.push(disposable);
    }
    return disposable;
  };
  const transactionalSubscriptions = {
    push: (...disposables: vscode.Disposable[]): number => {
      for (const disposable of disposables) retain(disposable);
      return registrations.length;
    }
  } as vscode.Disposable[];
  const context: NativeRegistrationContext = {
    extensionPath: extensionContext.extensionPath,
    subscriptions: transactionalSubscriptions
  };
  const codeLinks =
    recipeCodeLinks ?? retain(new RecipeCodeLinkStore(extensionContext.workspaceState as vscode.Memento | undefined));
  const registerCommand = <T extends unknown[]>(
    command: string,
    callback: (...args: T) => unknown,
    thisArg?: unknown
  ): vscode.Disposable => retain(vscode.commands.registerCommand(command, callback, thisArg));
  try {
    const owner = registerNativeViewsTransactional(
      context,
      coordinator,
      notebookVariables,
      rVariables,
      extensionContext.workspaceState,
      bridge,
      retain,
      registerCommand,
      codeLinks
    );
    extensionContext.subscriptions.push(...registrations);
    return owner;
  } catch (error) {
    throw withNativeCleanupFailures(
      error,
      disposeNativeDisposables(registrations),
      "Open Wrangler could not roll back partial native view registration."
    );
  }
}

function registerNativeViewsTransactional(
  context: NativeRegistrationContext,
  coordinator: SessionCoordinator,
  notebookVariables: NotebookLiveVariableProvider | undefined,
  rVariables: RLiveVariableProvider | undefined,
  workspaceState: vscode.Memento,
  bridge: OpenWranglerBridge | undefined,
  retain: RetainNativeDisposable,
  registerCommand: RegisterNativeCommand,
  codeLinks: RecipeCodeLinkStore
): NativeViewsOwner {
  const recordSnapshotCode = async (snapshot: ActiveSessionSnapshot | undefined, code: string): Promise<void> => {
    if (!snapshot || !code.trim() || snapshot.metadata.steps.length === 0) return;
    if (typeof (coordinator as { activeRecipePlan?: unknown }).activeRecipePlan !== "function") return;
    if (coordinator.activeSession()?.sessionId !== snapshot.sessionId) return;
    const plan = coordinator.activeRecipePlan({ allowCopiedPlan: true });
    if (!plan || "kind" in plan) return;
    const source = snapshot.metadata.source;
    await codeLinks.record({
      code,
      language: snapshot.metadata.backend === "r" ? "r" : "python",
      plan,
      ...(source.uri ? { sourceUri: source.uri } : {}),
      ...(source.kind === "file" && source.path ? { sourcePath: source.path } : {})
    });
  };
  const planContexts = retain(new NativePlanContextOwner());
  const initialSnapshot = coordinator.activeSession();
  planContexts.update(initialSnapshot);
  if (initialSnapshot) void recordSnapshotCode(initialSnapshot, initialSnapshot.code).catch(() => undefined);
  const contextSubscription = retain(
    coordinator.onDidChangeActiveSession((snapshot) => {
      planContexts.update(snapshot);
      if (snapshot) void recordSnapshotCode(snapshot, snapshot.code).catch(() => undefined);
    })
  );
  const filterProvider = retain(new OpenWranglerTreeProvider("filters", coordinator));
  const databaseExplorer = retain(new DatabaseExplorerTreeProvider(workspaceState, bridge));
  const providers = {
    "openWrangler.dataSources": retain(
      new OpenWranglerTreeProvider("dataSources", coordinator, notebookVariables, rVariables)
    ),
    "openWrangler.databaseExplorer": databaseExplorer,
    "openWrangler.operations": retain(new OpenWranglerTreeProvider("operations", coordinator)),
    "openWrangler.summary": retain(new OpenWranglerTreeProvider("summary", coordinator)),
    "openWrangler.filters": filterProvider,
    "openWrangler.cleaningSteps": retain(new OpenWranglerTreeProvider("steps", coordinator))
  };
  context.subscriptions.push(
    registerCommand("openWrangler.refreshLiveDataframes", async () => {
      if (notebookVariables?.snapshot()) {
        await notebookVariables.refreshFromCommand();
        return;
      }
      if (rVariables) {
        await rVariables.refreshFromCommand();
        return;
      }
      void vscode.window.showInformationMessage("Focus a notebook or R session before refreshing live dataframes.");
    })
  );
  const codePreview = retain(new CodePreviewDocumentProvider(coordinator));
  context.subscriptions.push(
    registerCommand("openWrangler.refreshDatabaseExplorer", () => databaseExplorer.refresh()),
    registerCommand("openWrangler.removeDatabaseFromExplorer", async (node?: unknown) => {
      if (!(await databaseExplorer.forget(node))) {
        void vscode.window.showInformationMessage("Select a database in the Database Explorer to remove it.");
      }
    }),
    registerCommand("openWrangler.openDatabase", async () => {
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showInformationMessage("Trust this workspace before browsing a local database.");
        return;
      }
      const files = await vscode.window.showOpenDialog({
        title: "Open Database",
        canSelectMany: false,
        canSelectFolders: false,
        canSelectFiles: true,
        filters: { Databases: ["duckdb", "ddb", "sqlite", "db"] }
      });
      const selected = files?.[0];
      if (!selected || selected.scheme !== "file") return;
      if (!explorerDatabaseBackend(selected.fsPath)) {
        void vscode.window.showWarningMessage("Choose a .duckdb, .sqlite, or .db database file.");
        return;
      }
      try {
        const stat = await vscode.workspace.fs.stat(selected);
        if ((stat.type & vscode.FileType.File) === 0) {
          void vscode.window.showWarningMessage("Choose a regular database file.");
          return;
        }
      } catch {
        void vscode.window.showErrorMessage(`Open Wrangler could not access ${selected.toString()}.`);
        return;
      }
      await rememberExplorerDatabase(workspaceState, selected.fsPath);
      databaseExplorer.refresh();
      void vscode.commands.executeCommand("openWrangler.databaseExplorer.focus");
    })
  );
  let lastNotebookInsertionStatus: NotebookInsertionDiagnosticStatus | undefined;
  let lastViewSortDispatchStatus: ViewSortDispatchStatus | undefined;
  const exportPinnedData = createNativeViewsDataExport(coordinator, {
    defaultExportUri,
    requireTrustedWorkspace
  });
  const exportRunnableScript = createNativeViewsRunnableScriptExport(coordinator, {
    defaultExportUri,
    requireTrustedWorkspace,
    recordCode: recordSnapshotCode
  });
  const sendViewSortAction = (node: unknown, action: ViewSortAction): ViewSortDispatchStatus => {
    const resolution = filterProvider.resolveViewSortTarget(node);
    if (resolution.kind === "invalid") return "invalid-target";
    if (resolution.kind === "stale") return "stale-target";
    const target = resolution.target;
    const snapshot = target ? coordinator.sessionSnapshot(target.sessionId) : undefined;
    const active = coordinator.activeSession();
    if (!snapshot || active?.sessionId !== target.sessionId || target.sessionId !== snapshot.sessionId) {
      return "stale-target";
    }
    if (!supportsViewingCapability(snapshot.metadata.capabilities, "sort")) return "unsupported";
    if (isStepInspectionActive(snapshot)) return "inspection-active";
    if (target.modelSignature !== viewSortModelSignature(snapshot.viewState.filterModel)) return "stale-target";
    const matchingIndexes = snapshot.viewState.filterModel.sort.flatMap((rule, index) =>
      rule.column === target.column ? [index] : []
    );
    if (matchingIndexes.length !== 1 || matchingIndexes[0] !== target.index) return "stale-target";
    const index = target.index;
    if (
      (action === "moveUp" && index === 0) ||
      (action === "moveDown" && index === snapshot.viewState.filterModel.sort.length - 1)
    ) {
      return "priority-boundary";
    }
    return OpenWranglerPanel.sendEditorAction({
      action: "changeViewSort",
      column: target.column,
      sortAction: action,
      expectedSessionId: target.sessionId,
      expectedSortModelSignature: target.modelSignature,
      expectedSortIndex: target.index
    })
      ? "sent"
      : "panel-unavailable";
  };
  const runViewSortAction = (node: unknown, action: ViewSortAction): boolean => {
    const status = sendViewSortAction(node, action);
    lastViewSortDispatchStatus = status;
    if (status === "invalid-target") {
      void vscode.window.showInformationMessage(
        "This editor could not identify that sort action. Reopen Filters / Sorts and try again."
      );
    } else if (status === "stale-target") {
      void vscode.window.showInformationMessage("The sort order changed. Use the refreshed Filters / Sorts action.");
    } else if (status === "inspection-active") {
      void vscode.window.showInformationMessage("Return to the current view before changing sort priority.");
    } else if (status === "priority-boundary") {
      void vscode.window.showInformationMessage(
        action === "moveUp"
          ? "This sort already has the highest priority."
          : "This sort already has the lowest priority."
      );
    } else if (status === "panel-unavailable") {
      void vscode.window.showInformationMessage("Open the active dataframe editor before changing sort order.");
    } else if (status === "unsupported") {
      void vscode.window.showInformationMessage("Sorting is unavailable for this dataframe.");
    }
    return status === "sent";
  };
  const promoteViewingQuery = async (kind: "filterRows" | "sortRows"): Promise<void> => {
    const snapshot = coordinator.activeSession();
    if (!snapshot) {
      void vscode.window.showInformationMessage(
        "Open a dataframe in Open Wrangler before promoting a viewing filter or sort."
      );
      return;
    }
    if (isStepInspectionActive(snapshot)) {
      void vscode.window.showInformationMessage(
        "Return to the current view before promoting viewing filters or sorts."
      );
      return;
    }
    const hasQuery =
      kind === "filterRows"
        ? hasActiveFilters(snapshot.viewState.filterModel)
        : hasActiveSort(snapshot.viewState.filterModel);
    if (!hasQuery) {
      void vscode.window.showInformationMessage(
        kind === "filterRows"
          ? "Add a viewing filter before promoting it to a cleaning step."
          : "Add a viewing sort before promoting it to a cleaning step."
      );
      return;
    }
    const capability = kind === "filterRows" ? "filter" : "sort";
    if (
      !supportsViewingCapability(snapshot.metadata.capabilities, capability) ||
      !supportsOperation(snapshot.metadata.capabilities, kind)
    ) {
      void vscode.window.showInformationMessage(`${operationByKind(kind).title} is not available for this dataframe.`);
      return;
    }
    if (!canStartOperation(snapshot.metadata, kind)) {
      void vscode.window.showInformationMessage(cleaningUnavailableReason(snapshot.metadata));
      return;
    }
    if (
      !(await OpenWranglerPanel.sendEditorActionForSession({
        action: kind === "filterRows" ? "promoteViewFilters" : "promoteViewSort",
        expectedSessionId: snapshot.sessionId,
        expectedRevision: snapshot.metadata.revision
      }))
    ) {
      void vscode.window.showInformationMessage(
        "Open the active dataframe editor before promoting viewing filters or sorts."
      );
    }
  };
  context.subscriptions.push(
    contextSubscription,
    registerCommand("openWrangler.clearViewFilterColumn", async (target?: unknown) => {
      if (!isViewFilterRemovalTarget(target)) return;
      const snapshot = coordinator.activeSession();
      if (
        !snapshot ||
        snapshot.sessionId !== target.expectedSessionId ||
        !supportsViewingCapability(snapshot.metadata.capabilities, "filter") ||
        isStepInspectionActive(snapshot) ||
        viewFilterRemovalSignature(snapshot.viewState.filterModel.filters, target.column) !==
          target.expectedFilterSignature
      ) {
        return;
      }
      if (
        !OpenWranglerPanel.sendEditorAction({
          action: "clearFilterColumn",
          column: target.column,
          expectedSessionId: target.expectedSessionId,
          expectedFilterSignature: target.expectedFilterSignature
        })
      ) {
        void vscode.window.showInformationMessage("Open the active dataframe editor before removing a viewing filter.");
      }
    }),
    registerCommand("openWrangler.openViewSort", async (column?: unknown) => {
      const snapshot = coordinator.activeSession();
      if (!snapshot || isStepInspectionActive(snapshot)) {
        void vscode.window.showInformationMessage(
          snapshot && isStepInspectionActive(snapshot)
            ? "Return to the current view before editing viewing sorts."
            : "Open a dataframe in Open Wrangler before editing viewing sorts."
        );
        return;
      }
      if (!supportsViewingCapability(snapshot.metadata.capabilities, "sort")) {
        void vscode.window.showInformationMessage("Sorting is unavailable for this dataframe.");
        return;
      }
      if (
        column !== undefined &&
        (typeof column !== "string" ||
          snapshot.viewState.filterModel.sort.filter((rule) => rule.column === column).length !== 1)
      ) {
        return;
      }
      if (!OpenWranglerPanel.sendEditorAction({ action: "openFilters", ...(column ? { column } : {}) })) {
        void vscode.window.showInformationMessage("Open the active dataframe editor before editing viewing sorts.");
      }
    }),
    registerCommand("openWrangler.promoteViewFilters", () => promoteViewingQuery("filterRows")),
    registerCommand("openWrangler.promoteViewSort", () => promoteViewingQuery("sortRows")),
    registerCommand("openWrangler.moveViewSortUp", (node?: unknown) => runViewSortAction(node, "moveUp")),
    registerCommand("openWrangler.moveViewSortDown", (node?: unknown) => runViewSortAction(node, "moveDown")),
    registerCommand("openWrangler.removeViewSort", (node?: unknown) => runViewSortAction(node, "remove")),
    registerCommand("openWrangler.internal.openDatasetSummary", async (sessionId: unknown, revision: unknown) => {
      const snapshot = coordinator.activeSession();
      if (
        typeof sessionId !== "string" ||
        !Number.isInteger(revision) ||
        !snapshot ||
        snapshot.sessionId !== sessionId ||
        snapshot.metadata.revision !== revision ||
        !supportsViewingCapability(snapshot.metadata.capabilities, "profile")
      ) {
        void vscode.window.showInformationMessage("Select dataset statistics from the current dataframe's Summary.");
        return;
      }
      if (
        !(await OpenWranglerPanel.sendEditorActionForSession({
          action: "openDatasetSummary",
          expectedSessionId: snapshot.sessionId,
          expectedRevision: snapshot.metadata.revision
        }))
      ) {
        void vscode.window.showInformationMessage(
          "Open this dataframe's editor before calculating dataset statistics."
        );
      }
    }),
    registerCommand("openWrangler.startOperation", async (kind?: OperationKind) => {
      if (kind !== undefined && !operationCatalog.some((operation) => operation.kind === kind)) return;
      const snapshot = coordinator.activeSession();
      if (!snapshot) {
        void vscode.window.showInformationMessage("Open a dataframe in Open Wrangler before adding a cleaning step.");
        return;
      }
      if (kind !== undefined && !supportsOperation(snapshot.metadata.capabilities, kind)) {
        void vscode.window.showInformationMessage(
          `${operationByKind(kind).title} is not available for this dataframe.`
        );
        return;
      }
      if (!canStartOperation(snapshot.metadata, kind)) {
        void vscode.window.showInformationMessage(cleaningUnavailableReason(snapshot.metadata));
        return;
      }
      if (
        !(await OpenWranglerPanel.sendEditorActionForSession({
          action: "openOperation",
          expectedSessionId: snapshot.sessionId,
          expectedRevision: snapshot.metadata.revision,
          ...(kind === undefined ? {} : { operationKind: kind })
        }))
      ) {
        void vscode.window.showInformationMessage("Open a dataframe in Open Wrangler before adding a cleaning step.");
      }
    }),
    registerCommand("openWrangler.applyStep", () => OpenWranglerPanel.sendEditorAction({ action: "applyDraft" })),
    registerCommand("openWrangler.discardStep", () => OpenWranglerPanel.sendEditorAction({ action: "discardDraft" })),
    registerCommand("openWrangler.editLatestStep", async () => {
      const snapshot = coordinator.activeSession();
      if (!snapshot || !canEditLatestStep(snapshot.metadata)) {
        void vscode.window.showInformationMessage(
          snapshot?.metadata.mode === "viewing"
            ? cleaningUnavailableReason(snapshot.metadata)
            : snapshot?.metadata.draftStep
              ? "Apply or discard the current draft before editing the latest step."
              : "Apply a cleaning step before editing the latest step."
        );
        return;
      }
      if (
        !(await OpenWranglerPanel.sendEditorActionForSession({
          action: "editLatest",
          expectedSessionId: snapshot.sessionId,
          expectedRevision: snapshot.metadata.revision
        }))
      ) {
        void vscode.window.showInformationMessage(
          "Open the active dataframe editor before editing the latest cleaning step."
        );
      }
    }),
    registerCommand("openWrangler.editSelectedStep", async (target?: unknown) => {
      const snapshot = coordinator.activeSession();
      const handle = selectedCleaningStepHandle(target);
      const step =
        snapshot && handle?.sessionId === snapshot.sessionId && handle.revision === snapshot.metadata.revision
          ? snapshot.metadata.steps.find((candidate) => candidate.id === handle.stepId)
          : undefined;
      if (!snapshot || !step || !canStartOperation(snapshot.metadata, step.kind)) {
        void vscode.window.showInformationMessage(
          snapshot?.metadata.draftStep
            ? "Apply or discard the current draft before editing an applied step."
            : "Select an available cleaning step before editing it."
        );
        return;
      }
      if (
        !(await OpenWranglerPanel.sendEditorActionForSession({
          action: "editStep",
          stepId: step.id,
          expectedSessionId: snapshot.sessionId,
          expectedRevision: snapshot.metadata.revision
        }))
      ) {
        void vscode.window.showInformationMessage(
          "Open the active dataframe editor before editing the selected cleaning step."
        );
      }
    }),
    registerCommand("openWrangler.deleteSelectedStep", async (target?: unknown) => {
      const snapshot = coordinator.activeSession();
      const handle = selectedCleaningStepHandle(target);
      const step =
        snapshot && handle?.sessionId === snapshot.sessionId && handle.revision === snapshot.metadata.revision
          ? snapshot.metadata.steps.find((candidate) => candidate.id === handle.stepId)
          : undefined;
      if (!snapshot || !step || !canStartOperation(snapshot.metadata, step.kind)) {
        void vscode.window.showInformationMessage(
          snapshot?.metadata.draftStep
            ? "Apply or discard the current draft before deleting an applied step."
            : "Select an available cleaning step before deleting it."
        );
        return;
      }
      const title = operationByKind(step.kind).title;
      const confirmation = await vscode.window.showWarningMessage(
        `Delete ${title} and replay every later cleaning step?`,
        { modal: true },
        "Delete step"
      );
      if (confirmation !== "Delete step") return;
      if (
        !(await OpenWranglerPanel.sendEditorActionForSession({
          action: "deleteStep",
          stepId: step.id,
          expectedSessionId: snapshot.sessionId,
          expectedRevision: snapshot.metadata.revision
        }))
      ) {
        void vscode.window.showInformationMessage(
          "Open the active dataframe editor before deleting the selected cleaning step."
        );
      }
    }),
    registerCommand("openWrangler.selectStep", async (target?: unknown) => {
      const snapshot = coordinator.activeSession();
      if (!snapshot) {
        void vscode.window.showInformationMessage(
          "Open a dataframe in Open Wrangler before selecting a cleaning step."
        );
        return;
      }
      const handle =
        target === undefined || typeof target === "string"
          ? { sessionId: snapshot.sessionId, revision: snapshot.metadata.revision, stepId: target ?? null }
          : selectedCleaningStepHandle(target);
      if (
        !handle ||
        handle.sessionId !== snapshot.sessionId ||
        handle.revision !== snapshot.metadata.revision ||
        (handle.stepId !== null && !snapshot.metadata.steps.some((step) => step.id === handle.stepId))
      ) {
        void vscode.window.showWarningMessage("That cleaning step is no longer available in the active dataframe.");
        return;
      }
      if (handle.stepId === null) coordinator.clearActiveStepInspection();
      if (
        !(await OpenWranglerPanel.sendEditorActionForSession({
          action: "selectStep",
          expectedSessionId: snapshot.sessionId,
          expectedRevision: snapshot.metadata.revision,
          ...(handle.stepId !== null ? { stepId: handle.stepId } : {})
        }))
      ) {
        void vscode.window.showInformationMessage("Open the active dataframe editor before selecting a cleaning step.");
      }
    }),
    registerCommand("openWrangler.undoStep", () => OpenWranglerPanel.sendEditorAction({ action: "undoStep" })),
    registerCommand("openWrangler.redoStep", () => OpenWranglerPanel.sendEditorAction({ action: "redoStep" })),
    registerCommand("openWrangler.goToRow", () => {
      if (!OpenWranglerPanel.sendEditorAction({ action: "goToRow" })) {
        void vscode.window.showInformationMessage("Open a dataframe in Open Wrangler before going to a row.");
      }
    }),
    registerCommand("openWrangler.find", () => {
      if (!OpenWranglerPanel.sendEditorAction({ action: "find" })) {
        void vscode.window.showInformationMessage("Open a dataframe in Open Wrangler before using Find.");
      }
    }),
    registerCommand("openWrangler.replace", () => {
      if (!OpenWranglerPanel.sendEditorAction({ action: "replace" })) {
        void vscode.window.showInformationMessage("Open a dataframe in Open Wrangler before using Replace.");
      }
    }),
    registerCommand("openWrangler.showCodePreview", async (options?: { readonly preserveFocus?: boolean }) =>
      codePreview.show(options)
    ),
    registerCommand("openWrangler.copyCode", async () => {
      const acquired = await codePreview.acquireCodeForAction();
      if (acquired.kind !== "available") return reportCodePreviewActionFailure(acquired, "copying");
      await vscode.env.clipboard.writeText(acquired.code);
      await recordSnapshotCode(acquired.snapshot, acquired.code).catch(() => undefined);
      void vscode.window.showInformationMessage("Open Wrangler code copied to the clipboard.");
      return acquired.code;
    }),
    registerCommand("openWrangler.exportCode", async () => {
      if (!vscode.workspace.isTrusted) {
        await requireTrustedWorkspace("export code");
        return false;
      }
      const origin = coordinator.activeSession();
      if (!origin) return reportCodePreviewActionFailure({ kind: "missing" }, "exporting");
      try {
        const sourceProtection = await captureExportSourceProtection(
          sessionSourceFileUris(origin.metadata.source),
          origin.sourceProtection
        );
        if (!(await requireTrustedWorkspace("export code"))) return false;
        const acquired = await codePreview.acquireCodeForAction();
        if (acquired.kind !== "available") return reportCodePreviewActionFailure(acquired, "exporting");
        const { snapshot, code } = acquired;
        if (
          snapshot.sessionId !== origin.sessionId ||
          snapshot.sourceProtection !== origin.sourceProtection ||
          snapshot.metadata.source.uri !== origin.metadata.source.uri ||
          snapshot.metadata.source.path !== origin.metadata.source.path
        )
          return false;
        const destination = await vscode.window.showSaveDialog(generatedScriptSaveOptions(snapshot));
        if (!destination) return false;
        if (!(await requireTrustedWorkspace("export code"))) return false;
        await exportScriptFile(snapshot, code, destination, sourceProtection);
        await recordSnapshotCode(snapshot, code).catch(() => undefined);
        const destinationLabel = destination.scheme === "file" ? destination.fsPath : destination.toString();
        void vscode.window.showInformationMessage(`Exported Open Wrangler code to ${destinationLabel}.`);
        return true;
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not export Open Wrangler code: ${error instanceof Error ? error.message : String(error)}`
        );
        return false;
      }
    }),
    registerCommand("openWrangler.exportRunnableScript", () => exportRunnableScript()),
    registerCommand("openWrangler.insertRDocumentCode", async () => {
      lastNotebookInsertionStatus = undefined;
      const originatingSessionId = coordinator.activeSession()?.sessionId;
      const origin = coordinator.activeTextDocumentOrigin();
      if (!(await requireTrustedWorkspace("insert generated code into an R document"))) {
        lastNotebookInsertionStatus = "untrusted";
        return false;
      }
      const acquired = await codePreview.acquireCodeForAction();
      if (acquired.kind !== "available") {
        lastNotebookInsertionStatus = "missing-code";
        return reportCodePreviewActionFailure(acquired, "inserting");
      }
      const { snapshot, code } = acquired;
      if (snapshot.sessionId !== originatingSessionId) {
        lastNotebookInsertionStatus = "stale";
        void vscode.window.showWarningMessage("The active dataframe changed before code insertion. Try again.");
        return false;
      }
      if (!snapshot.metadata.capabilities.documentInsert || snapshot.metadata.source.kind !== "documentVariable") {
        lastNotebookInsertionStatus = "unsupported-source";
        void vscode.window.showWarningMessage("The active Open Wrangler session did not come from an R document.");
        return false;
      }
      if (snapshot.metadata.backend !== "r") {
        lastNotebookInsertionStatus = "unsupported-source";
        void vscode.window.showWarningMessage("Only generated R can be inserted into an R source document.");
        return false;
      }
      if (!origin) {
        lastNotebookInsertionStatus = "missing-source-document";
        void vscode.window.showWarningMessage(
          "Reopen and run the originating R document before inserting generated code."
        );
        return false;
      }
      lastNotebookInsertionStatus = "dispatching";
      const insertion = await insertGeneratedRDocumentCode(origin, code);
      lastNotebookInsertionStatus = insertion.status;
      if (insertion.status === "stale") {
        void vscode.window.showWarningMessage(
          "The originating R document changed before Open Wrangler could insert the generated code. Run the document again."
        );
        return false;
      }
      if (insertion.status === "indeterminate") {
        void vscode.window.showWarningMessage(
          "VS Code accepted the R source edit, but Open Wrangler could not confirm its result. Inspect the file before retrying."
        );
        return false;
      }
      if (insertion.status === "rejected") {
        void vscode.window.showErrorMessage("VS Code could not insert the generated Open Wrangler R code.");
        return false;
      }
      await recordSnapshotCode(snapshot, code).catch(() => undefined);
      void vscode.window.showInformationMessage(
        `Inserted generated R into ${path.basename(origin.document.uri.fsPath)}.`
      );
      return true;
    }),
    registerCommand("openWrangler.insertNotebookCode", async () => {
      lastNotebookInsertionStatus = undefined;
      const originatingSessionId = coordinator.activeSession()?.sessionId;
      const notebook = coordinator.activeNotebookDocument();
      if (!(await requireTrustedWorkspace("insert generated code into a notebook"))) {
        lastNotebookInsertionStatus = "untrusted";
        return false;
      }
      const acquired = await codePreview.acquireCodeForAction();
      if (acquired.kind !== "available") {
        lastNotebookInsertionStatus = "missing-code";
        return reportCodePreviewActionFailure(acquired, "inserting");
      }
      const { snapshot, code } = acquired;
      if (snapshot.sessionId !== originatingSessionId) {
        lastNotebookInsertionStatus = "stale";
        void vscode.window.showWarningMessage("The active dataframe changed before code insertion. Try again.");
        return false;
      }
      if (!snapshot.metadata.capabilities.notebookInsert || snapshot.metadata.source.kind !== "notebookVariable") {
        lastNotebookInsertionStatus = "unsupported-source";
        void vscode.window.showWarningMessage("The active Open Wrangler session did not come from a notebook.");
        return false;
      }
      if (!notebook || notebook.isClosed || !vscode.workspace.notebookDocuments.includes(notebook)) {
        lastNotebookInsertionStatus = "missing-notebook";
        void vscode.window.showWarningMessage("Reopen the originating notebook before inserting generated code.");
        return false;
      }
      lastNotebookInsertionStatus = "dispatching";
      const activeEditor = vscode.window.activeNotebookEditor;
      const insertionIndex =
        activeEditor?.notebook === notebook
          ? (activeEditor.selections[0]?.end ?? notebook.cellCount)
          : notebook.cellCount;
      const insertion = await insertGeneratedNotebookCell(notebook, insertionIndex, code, {
        source: snapshot.metadata.source.label,
        backend: snapshot.metadata.backend,
        languageId: runtimeIdentityForSessionMetadata(snapshot.metadata).runtimeLanguage
      });
      lastNotebookInsertionStatus = insertion.status;
      if (insertion.status === "stale") {
        void vscode.window.showWarningMessage(
          "The originating notebook changed or was replaced before Open Wrangler could insert the generated code. Reopen it and try again."
        );
        return false;
      }
      if (insertion.status === "indeterminate") {
        void vscode.window.showWarningMessage(
          "VS Code accepted the notebook edit, but Open Wrangler could not confirm it was applied to the originating notebook. Inspect the notebook before retrying."
        );
        return false;
      }
      if (insertion.status === "rejected") {
        void vscode.window.showErrorMessage("VS Code could not insert the generated Open Wrangler code.");
        return false;
      }
      await recordSnapshotCode(snapshot, code).catch(() => undefined);
      void vscode.window.showInformationMessage("Inserted the generated cleaning code into its notebook.");
      return true;
    }),
    registerCommand("openWrangler.exportData", async () => {
      const snapshot = coordinator.activeSession();
      if (!snapshot) {
        if (!(await requireTrustedWorkspace("export cleaned data"))) return false;
        void vscode.window.showInformationMessage("Open a dataframe in Open Wrangler before exporting cleaned data.");
        return false;
      }
      return exportPinnedData(snapshot.sessionId, snapshot.metadata.revision);
    }),
    registerCommand(SESSION_BOUND_EXPORT_DATA_COMMAND, async (sessionId: unknown, revision: unknown) =>
      typeof sessionId === "string" &&
      sessionId.length > 0 &&
      typeof revision === "number" &&
      Number.isSafeInteger(revision) &&
      revision >= 0
        ? exportPinnedData(sessionId, revision)
        : false
    ),
    codePreview
  );

  context.subscriptions.push(
    registerCommand("openWrangler.openSourceFile", async () => {
      const snapshot = coordinator.activeSession();
      const source = snapshot ? sourceUri(snapshot) : undefined;
      if (!source) {
        void vscode.window.showInformationMessage("The active Open Wrangler session has no reopenable source.");
        return;
      }
      await vscode.commands.executeCommand("vscode.open", source);
    })
  );

  const owner: NativeViewsOwner = {
    notebookInsertionStatus: () => lastNotebookInsertionStatus,
    viewSortDispatchStatus: () => lastViewSortDispatchStatus,
    treeProvider: (id) => providers[id] as vscode.TreeDataProvider<vscode.TreeItem>,
    codePreviewProvider: () => codePreview,
    exportCodeTo: async (destination) => {
      if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before Open Wrangler can export code.");
      const origin = coordinator.activeSession();
      if (!origin) throw new Error("Open a dataframe before exporting code.");
      const sourceProtection = await captureExportSourceProtection(
        sessionSourceFileUris(origin.metadata.source),
        origin.sourceProtection
      );
      const acquired = await codePreview.acquireCodeForAction();
      if (acquired.kind !== "available") throw new Error(codePreviewActionFailureMessage(acquired, "exporting"));
      if (
        acquired.snapshot.sessionId !== origin.sessionId ||
        acquired.snapshot.sourceProtection !== origin.sourceProtection
      )
        throw new Error("The source changed before code could be exported.");
      await exportScriptFile(acquired.snapshot, acquired.code, destination, sourceProtection);
    }
  };
  return owner;
}

function disposeNativeDisposables(disposables: readonly vscode.Disposable[]): unknown[] {
  const failures: unknown[] = [];
  for (const disposable of [...disposables].reverse()) {
    try {
      disposable.dispose();
    } catch (error) {
      failures.push(...nativeFailures(error));
    }
  }
  return failures;
}

function withNativeCleanupFailures(primary: unknown, cleanupFailures: readonly unknown[], message: string): unknown {
  const failures = [...nativeFailures(primary), ...cleanupFailures.flatMap(nativeFailures)];
  return failures.length === 1 ? failures[0] : new AggregateError(failures, message);
}

function nativeFailures(error: unknown): unknown[] {
  return error instanceof AggregateError ? error.errors.flatMap(nativeFailures) : [error];
}

export function sourceUri(snapshot: ActiveSessionSnapshot): vscode.Uri | undefined {
  const source = snapshot.metadata.source;
  if (isRemoteSource(source)) return undefined;
  if (source.uri) {
    try {
      return vscode.Uri.parse(source.uri, true);
    } catch {
      // Fall back to a concrete path retained by older or malformed source metadata.
    }
  }
  return source.path ? vscode.Uri.file(source.path) : undefined;
}

export function defaultExportUri(snapshot: ActiveSessionSnapshot, suffix: string): vscode.Uri {
  const baseName = path.basename(snapshot.metadata.source.label, path.extname(snapshot.metadata.source.label));
  const fileName = `${baseName || "cleaned-data"}${suffix}`;
  const source = sourceUri(snapshot);
  if (source && (source.scheme === "file" || source.scheme === "vscode-remote")) {
    return vscode.Uri.joinPath(source, "..", fileName);
  }
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
  return workspace ? vscode.Uri.joinPath(workspace, fileName) : vscode.Uri.file(path.join(process.cwd(), fileName));
}

function generatedScriptSaveOptions(snapshot: ActiveSessionSnapshot): vscode.SaveDialogOptions {
  const runtimeIdentity = runtimeIdentityForSessionMetadata(snapshot.metadata);
  if (runtimeIdentity.runtimeLanguage === "r") {
    return {
      title: "Export Open Wrangler R Code",
      defaultUri: defaultExportUri(snapshot, ".clean.R"),
      filters: { "R script": ["R", "r"] },
      saveLabel: "Export code"
    };
  }
  return {
    title: "Export Open Wrangler Python Code",
    defaultUri: defaultExportUri(snapshot, ".clean.py"),
    filters: { "Python script": ["py"] },
    saveLabel: "Export code"
  };
}

async function requireTrustedWorkspace(action: string): Promise<boolean> {
  if (vscode.workspace.isTrusted) return true;
  void vscode.window.showWarningMessage(`Trust this workspace before Open Wrangler can ${action}.`);
  return false;
}
