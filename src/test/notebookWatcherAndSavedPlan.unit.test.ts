import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listeners: new Set<(event: unknown) => void>()
}));

vi.mock("vscode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vscode.mock")>();
  return {
    ...actual,
    workspace: {
      ...actual.workspace,
      onDidChangeNotebookDocument: vi.fn((listener: (event: unknown) => void) => {
        mocks.listeners.add(listener);
        return {
          dispose: () => {
            mocks.listeners.delete(listener);
          }
        };
      })
    }
  };
});

import * as vscode from "vscode";
import { NotebookVariableWatcher } from "../extension/notebooks/notebookVariableWatcher";
import {
  buildAutoSavedRecipe,
  clearAutoSavedFilePlan,
  getAutoSavedFilePlan,
  rememberAutoSavedFilePlan
} from "../extension/files/savedFilePlanStore";
import { decodeWebviewMessage } from "../extension/webviewMessage";
import type { ColumnSchema, SessionMetadata } from "../shared/protocol";

function createMemoryMemento(): Pick<vscode.Memento, "get" | "update"> {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string): T | undefined => map.get(key) as T | undefined,
    update: async (key: string, value: unknown): Promise<void> => {
      map.set(key, value);
    }
  };
}

describe("notebook variable watcher and saved file plan store", () => {
  it("decodes notebook reload and saved-plan restore/dismiss messages strictly", () => {
    const context = { sessionId: "s1", sessionRevision: 1, snapshot: undefined };
    expect(decodeWebviewMessage({ kind: "reloadNotebookVariable" }, context)).toEqual({
      kind: "reloadNotebookVariable"
    });
    expect(decodeWebviewMessage({ kind: "restoreSavedFilePlan" }, context)).toEqual({
      kind: "restoreSavedFilePlan"
    });
    expect(decodeWebviewMessage({ kind: "dismissSavedFilePlan" }, context)).toEqual({
      kind: "dismissSavedFilePlan"
    });
    expect(decodeWebviewMessage({ kind: "setAutoRefreshPaused", paused: true }, context)).toEqual({
      kind: "setAutoRefreshPaused",
      paused: true
    });
    expect(decodeWebviewMessage({ kind: "setAutoRefreshPaused", paused: false }, context)).toEqual({
      kind: "setAutoRefreshPaused",
      paused: false
    });
    expect(decodeWebviewMessage({ kind: "setAutoRefreshPaused", paused: "yes" }, context)).toBeUndefined();
    expect(decodeWebviewMessage({ kind: "setAutoRefreshPaused", paused: true, extra: 1 }, context)).toBeUndefined();
    expect(decodeWebviewMessage({ kind: "reloadNotebookVariable", extra: 1 }, context)).toBeUndefined();
  });

  it("fires NotebookVariableWatcher only for executed cells in the matching notebook", async () => {
    vi.useFakeTimers();
    try {
      const onExecuted = vi.fn();
      const targetUri = vscode.Uri.file("/workspace/analysis.ipynb");
      const otherUri = vscode.Uri.file("/workspace/other.ipynb");
      const watcher = new NotebookVariableWatcher(targetUri.toString(), onExecuted, 50);

      for (const listener of mocks.listeners) {
        // Different notebook is ignored.
        listener({
          notebook: { uri: otherUri },
          cellChanges: [{ cell: {}, executionSummary: { executionOrder: 1, success: true } }]
        });
        // Metadata-only edit on target notebook is ignored.
        listener({
          notebook: { uri: targetUri },
          cellChanges: [{ cell: {}, metadata: { collapsed: true } }]
        });
        // Mid-stream output updates without a completed executionSummary are ignored.
        listener({
          notebook: { uri: targetUri },
          cellChanges: [{ cell: {}, outputs: [{ items: [] }], executionSummary: {} }]
        });
      }
      vi.advanceTimersByTime(100);
      expect(onExecuted).not.toHaveBeenCalled();

      // Completed cell execution triggers once after debounce.
      for (const listener of mocks.listeners) {
        listener({
          notebook: { uri: targetUri },
          cellChanges: [{ cell: {}, executionSummary: { executionOrder: 2, success: true } }]
        });
      }
      vi.advanceTimersByTime(60);
      expect(onExecuted).toHaveBeenCalledTimes(1);

      watcher.dispose();
      for (const listener of mocks.listeners) {
        listener({
          notebook: { uri: targetUri },
          cellChanges: [{ cell: {}, executionSummary: { executionOrder: 3, success: true } }]
        });
      }
      vi.advanceTimersByTime(100);
      expect(onExecuted).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists, retrieves, and clears auto-saved plans per file URI", async () => {
    const memento = createMemoryMemento();
    const uri = vscode.Uri.file("/workspace/sales.csv");
    const schema: ColumnSchema[] = [
      { id: "c:0", name: "region", position: 0, type: "string", rawType: "Utf8", nullable: true },
      { id: "c:1", name: "amount", position: 1, type: "float", rawType: "Float64", nullable: true }
    ];
    const metadata = {
      sessionId: "s1",
      revision: 2,
      backend: "polars",
      mode: "editing",
      source: { kind: "file", label: "sales.csv", path: "/workspace/sales.csv", uri: uri.toString() },
      schema,
      steps: [
        {
          id: "step-1",
          kind: "dropColumns",
          params: { columns: [{ id: "c:1", name: "amount" }] }
        }
      ]
    } as unknown as SessionMetadata;

    const recipe = buildAutoSavedRecipe(metadata, schema);
    expect(recipe).toBeDefined();
    expect(recipe?.steps).toHaveLength(1);

    await rememberAutoSavedFilePlan(memento, uri, recipe!);
    const loaded = getAutoSavedFilePlan(memento, uri);
    expect(loaded?.uri).toBe(uri.toString());
    expect(loaded?.recipe.steps).toHaveLength(1);

    await clearAutoSavedFilePlan(memento, uri);
    expect(getAutoSavedFilePlan(memento, uri)).toBeUndefined();
  });
});
