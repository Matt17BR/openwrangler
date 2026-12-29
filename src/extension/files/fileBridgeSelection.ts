import * as vscode from "vscode";
import type { ColumnSchema, DataBackend, SessionSource } from "../../shared/protocol";
import { isLakehouseSource, isRemoteSource } from "../../shared/protocol";
import {
  FileBackendUnavailableError,
  type CancellationTokenLike,
  type FilePlanColumnMappingRequest,
  type OpenWranglerBridge
} from "../dataBridge";
import { formatQuickPickName } from "../quickPickName";

export type FileDataBackend = Extract<DataBackend, "polars" | "duckdb" | "pandas" | "r">;

export type RFileBridgeFactory = (
  source: SessionSource,
  bindDelegate?: (delegate: OpenWranglerBridge) => OpenWranglerBridge
) => Promise<OpenWranglerBridge>;

export async function selectFileBridge(
  source: SessionSource,
  backend: FileDataBackend | undefined,
  pythonBridge: OpenWranglerBridge,
  createRBridge: RFileBridgeFactory | undefined,
  cancellation?: CancellationTokenLike
): Promise<{ bridge: OpenWranglerBridge; backend: FileDataBackend | undefined; isCurrent(): boolean }> {
  const current = (): boolean => vscode.workspace.isTrusted && !cancellation?.isCancellationRequested;
  const preflight =
    backend === undefined && createRBridge && !isRemoteSource(source) && !isLakehouseSource(source)
      ? await pythonBridge.prepareFileAutoFallback?.(source, { cancellation })
      : undefined;
  const fallback = preflight && !("kind" in preflight) ? preflight : undefined;
  if (backend !== "r" && !fallback)
    return { bridge: pythonBridge, backend, isCurrent: () => !cancellation?.isCancellationRequested };
  if (!current() || (fallback && !fallback.isCurrent()))
    throw new Error("The file runtime selection changed. Open the file again.");
  if (!createRBridge) throw new Error("Native R file opening is unavailable in this extension host.");
  try {
    return {
      bridge: await createRBridge(source),
      backend: "r",
      isCurrent: () => current() && (!fallback || fallback.isCurrent())
    };
  } catch (error) {
    if (fallback && error instanceof FileBackendUnavailableError)
      return { bridge: pythonBridge, backend, isCurrent: () => current() && fallback.isCurrent() };
    throw error;
  }
}

/** Ask which selected-file column replaces each unmatched plan column, then confirm the complete mapping. */
export async function chooseFilePlanColumnMapping(
  request: FilePlanColumnMappingRequest,
  cancellation: CancellationTokenLike | undefined
): Promise<ReadonlyMap<string, string> | undefined> {
  const dismiss = new vscode.CancellationTokenSource();
  const subscription = cancellation?.onCancellationRequested(() => dismiss.cancel());
  try {
    return await chooseColumns(request, dismiss.token);
  } finally {
    subscription?.dispose();
    dismiss.dispose();
  }
}

async function chooseColumns(
  request: FilePlanColumnMappingRequest,
  cancellation: vscode.CancellationToken
): Promise<ReadonlyMap<string, string> | undefined> {
  const mapping = new Map<string, ColumnSchema>();
  for (const [index, original] of request.unmatched.entries()) {
    if (cancellation.isCancellationRequested) return undefined;
    const used = new Set([...mapping.values()].map((column) => column.id));
    const choices = request.candidates
      .filter((column) => !used.has(column.id) && column.type === original.type && column.rawType === original.rawType)
      .map((column) => ({ label: formatQuickPickName(column.name), description: column.rawType, column }));
    const picked =
      choices.length === 1
        ? choices[0]
        : await vscode.window.showQuickPick(
            choices,
            {
              title: `Match Plan Columns (${index + 1} of ${request.unmatched.length})`,
              placeHolder: `Choose the column in the selected file that replaces “${original.name}”`,
              ignoreFocusOut: true
            },
            cancellation
          );
    if (!picked) return undefined;
    mapping.set(original.id, picked.column);
  }
  if (cancellation.isCancellationRequested) return undefined;
  const detail = request.unmatched
    .map((original) => `“${original.name}” uses “${mapping.get(original.id)!.name}”`)
    .join("\n");
  const answer = await vscode.window.showInformationMessage(
    "Copy the plan with these column matches?",
    { modal: true, detail },
    "Use Matches"
  );
  if (answer !== "Use Matches") return undefined;
  return new Map([...mapping].map(([id, column]) => [id, column.id]));
}
