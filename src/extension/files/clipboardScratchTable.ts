import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { serializeClipboardTableCsv } from "../../shared/clipboardTable";
import type { SessionSource } from "../../shared/protocol";

export interface ClipboardScratchTable {
  readonly source: SessionSource;
  readonly filePath: string;
  readonly directoryPath: string;
  cleanup(): Promise<void>;
}

/** Creates a private CSV scratch table inside the workspace storage area for one clipboard import. */
export async function createClipboardScratchTable(
  context: Pick<vscode.ExtensionContext, "storageUri" | "globalStorageUri">,
  rows: readonly (readonly string[])[]
): Promise<ClipboardScratchTable> {
  const root = context.storageUri?.fsPath ?? context.globalStorageUri?.fsPath;
  if (!root) throw new Error("Open Wrangler workspace storage is unavailable.");
  return createClipboardScratchTableIn(root, rows);
}

/** Creates a scratch table below an explicit storage root without ever replacing an existing path. */
export async function createClipboardScratchTableIn(
  rootPath: string,
  rows: readonly (readonly string[])[]
): Promise<ClipboardScratchTable> {
  const scratchRoot = path.join(rootPath, "workspace-temp", "clipboard-tables");
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
  const directoryPath = await mkdtemp(path.join(scratchRoot, "clipboard-"));
  const filePath = path.join(directoryPath, "clipboard.csv");
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    try {
      await rm(directoryPath, { recursive: true, force: true });
    } catch {
      // A host cleanup failure must not interrupt editor disposal.
    }
  };
  try {
    await writeFile(filePath, serializeClipboardTableCsv(rows), { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    await cleanup();
    throw error;
  }
  const source: SessionSource = {
    kind: "file",
    label: "Clipboard Table",
    path: filePath,
    uri: vscode.Uri.file(filePath).toString(),
    importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
  };
  return { source, filePath, directoryPath, cleanup };
}
