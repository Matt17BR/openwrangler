import * as vscode from "vscode";

const DEFAULT_DEBOUNCE_MS = 250;

function didCellFinishExecution(change: vscode.NotebookDocumentCellChange): boolean {
  if (change.executionSummary?.executionOrder !== undefined) return true;
  if (change.executionSummary?.success !== undefined) return true;
  return change.outputs !== undefined && change.cell.executionSummary?.executionOrder !== undefined;
}

/**
 * Watches a notebook document for completed cell executions and notifies the
 * caller so an open variable session can offer a one-click refresh.
 */
export class NotebookVariableWatcher implements vscode.Disposable {
  private readonly subscription: vscode.Disposable | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly notebookUri: string,
    private readonly onExecuted: () => void,
    private readonly debounceMs: number = DEFAULT_DEBOUNCE_MS
  ) {
    if (typeof vscode.workspace?.onDidChangeNotebookDocument === "function") {
      this.subscription = vscode.workspace.onDidChangeNotebookDocument((event) => {
        if (this.disposed || event.notebook.uri.toString() !== this.notebookUri) return;
        if (!event.cellChanges.some(didCellFinishExecution)) return;
        this.schedule();
      });
    }
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.disposed) this.onExecuted();
    }, this.debounceMs);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.subscription?.dispose();
  }
}
