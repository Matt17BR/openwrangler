import { randomUUID } from "crypto";
import * as vscode from "vscode";
import { canEditLatestStep } from "../shared/operations";
import type { SessionCoordinator, ActiveSessionSnapshot } from "./sessionCoordinator";
import { runnableScriptUnavailableReason } from "./nativeViewsRunnableScript";
import type { NotebookLiveVariableProvider } from "./notebooks/pythonInteractiveCommands";
import type { RLiveVariableProvider } from "./r/rInteractiveCommands";
import {
  VIEW_SORT_HANDLE_KIND,
  ViewGroupNode,
  ViewNode,
  cleaningStepNodes,
  cleaningStepsContext,
  dataSourceNodes,
  decodeViewSortTargetToken,
  filterNodes,
  operationNodes,
  summaryNodes,
  viewSortRegistryContext,
  type ViewSortHandle,
  type ViewSortTarget,
  type ViewSortTargetResolution,
  type ViewTreeNode
} from "./nativeViewsTreeNodes";

export type ViewKind = "dataSources" | "operations" | "summary" | "filters" | "steps";

export function nativeFailures(error: unknown): unknown[] {
  return error instanceof AggregateError ? error.errors.flatMap(nativeFailures) : [error];
}

export function disposeNativeDisposables(disposables: readonly vscode.Disposable[]): unknown[] {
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

export function withNativeCleanupFailures(
  primary: unknown,
  cleanupFailures: readonly unknown[],
  message: string
): unknown {
  const failures = [...nativeFailures(primary), ...cleanupFailures.flatMap(nativeFailures)];
  return failures.length === 1 ? failures[0] : new AggregateError(failures, message);
}

export class OpenWranglerTreeProvider implements vscode.TreeDataProvider<ViewTreeNode>, vscode.Disposable {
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

const NATIVE_PLAN_CONTEXT_KEYS = [
  "openWrangler.hasActiveSession",
  "openWrangler.hasDraft",
  "openWrangler.canChangePlan",
  "openWrangler.canInsertNotebookCode",
  "openWrangler.canInsertRDocumentCode",
  "openWrangler.canExportRunnableScript"
] as const;
type NativePlanContextValues = readonly [boolean, boolean, boolean, boolean, boolean, boolean];
const CLEARED_NATIVE_PLAN_CONTEXTS: NativePlanContextValues = [false, false, false, false, false, false];

export class NativePlanContextOwner implements vscode.Disposable {
  private latest: NativePlanContextValues | undefined;
  private drainActive = false;
  private disposed = false;

  update(snapshot: ActiveSessionSnapshot | undefined): void {
    if (this.disposed) return;
    this.enqueue([
      snapshot !== undefined,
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
