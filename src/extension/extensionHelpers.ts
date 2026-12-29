import * as vscode from "vscode";

export type RDataframeFlavor = "r.data.frame" | "r.tibble" | "r.data.table";

export function registerAtomically<T>(
  subscriptions: vscode.Disposable[],
  register: () => T,
  rollbackMessage = "Open Wrangler registration failed during rollback."
): T {
  const start = subscriptions.length;
  try {
    return register();
  } catch (error) {
    const failures: unknown[] = [error];
    for (const disposable of subscriptions.splice(start).reverse()) {
      try {
        disposable.dispose();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    }
    if (failures.length === 1) throw error;
    throw new AggregateError(failures, rollbackMessage);
  }
}

export function isSoleOpenTextDocument(document: vscode.TextDocument): boolean {
  if (document.isClosed) return false;
  const uri = document.uri.toString();
  let found = false;
  for (const openDocument of vscode.workspace.textDocuments) {
    if (openDocument.isClosed || openDocument.uri.toString() !== uri) continue;
    if (openDocument !== document || found) return false;
    found = true;
  }
  return found;
}

export function rDataframeFlavorLabel(flavor: RDataframeFlavor): string {
  switch (flavor) {
    case "r.data.frame":
      return "data.frame";
    case "r.tibble":
      return "tibble";
    case "r.data.table":
      return "data.table";
  }
}
