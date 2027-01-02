import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { R_BRIDGE_CAPABILITIES } from "../../extension/r/rKernelBridgeContract";
import type { ColumnReference, GridPage, LiveGridPage, SessionMetadata } from "../../shared/protocol";

export const RELEASED_R_SUPPORTED_OPERATIONS = R_BRIDGE_CAPABILITIES.supportedOperations!;
export const GRID_COLUMN_WINDOW = { columnOffset: 0, columnLimit: 16 } as const;
export const RELEASED_JUPYTER_VARIABLE_DISCOVERY_TIMEOUT_MS = 120_000;

export function acceptanceProcessIsAlive(pid: number): boolean {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

export function columnReference(metadata: SessionMetadata, name: string): ColumnReference {
  const column = metadata.schema.find((candidate) => candidate.name === name);
  assert.ok(column, `Expected ${name} in the opened session schema.`);
  return { id: column.id, name: column.name };
}

export function gridColumnCells(page: LiveGridPage, columnId: string): GridPage["rows"][number]["values"] {
  const position = page.columnIds.indexOf(columnId);
  assert.notEqual(position, -1, `Expected projected page column ${columnId}.`);
  return page.rows.map((row) => {
    const value = row.values[position];
    assert.ok(value, `Expected a cell for projected page column ${columnId}.`);
    return value;
  });
}

export function gridColumnDisplays(page: LiveGridPage, columnId: string): string[] {
  return gridColumnCells(page, columnId).map((value) => value.display);
}

export function textDocumentTab(uri: vscode.Uri): vscode.Tab | undefined {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString());
}

export function assertViewingDuckDbRelationCapabilities(
  capabilities: SessionMetadata["capabilities"],
  context: string
): void {
  const { supportedOperations = [], ...flags } = capabilities;
  assert.deepEqual(
    flags,
    {
      editable: false,
      lazy: false,
      cancel: true,
      exportCsv: false,
      exportParquet: false,
      exportJsonl: false,
      exportExcel: false,
      exportFeather: false,
      find: true,
      notebookInsert: true,
      pairAnalysis: true,
      dataHealth: true
    },
    context
  );
  assert.equal(supportedOperations.includes("sortRows"), true, context);
  assert.equal(supportedOperations.includes("customCode"), false, context);
}

export async function withBoundedAcceptancePromise<T>(
  promise: Thenable<T>,
  timeoutMs: number,
  description: string
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${description}.`)), timeoutMs);
      })
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
