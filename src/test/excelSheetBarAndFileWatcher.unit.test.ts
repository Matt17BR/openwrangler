import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeWebviewMessage } from "../extension/webviewMessage";
import { runExcelSheetSwitch, runSourceFileReload } from "../extension/webviewPanelReconfiguration";
import type { WebviewPanelReconfigurationHost } from "../extension/webviewPanelReconfiguration";
import type { SessionOpenedResponse, SessionSource } from "../shared/protocol";
import { SourceFileWatcher } from "../extension/files/sourceFileWatcher";

const watchCallbacks = vi.hoisted(() => ({
  onChange: new Set<() => void>(),
  onCreate: new Set<() => void>(),
  disposed: false
}));

vi.mock("vscode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vscode.mock")>();
  class RelativePattern {
    constructor(
      readonly base: string,
      readonly pattern: string
    ) {}
  }
  return {
    ...actual,
    RelativePattern,
    workspace: {
      ...actual.workspace,
      createFileSystemWatcher: () => {
        watchCallbacks.disposed = false;
        return {
          onDidChange: (cb: () => void) => {
            watchCallbacks.onChange.add(cb);
            return { dispose: () => watchCallbacks.onChange.delete(cb) };
          },
          onDidCreate: (cb: () => void) => {
            watchCallbacks.onCreate.add(cb);
            return { dispose: () => watchCallbacks.onCreate.delete(cb) };
          },
          onDidDelete: () => ({ dispose: () => undefined }),
          dispose: () => {
            watchCallbacks.disposed = true;
          }
        };
      }
    }
  };
});

describe("Excel sheet switching and source file watcher", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    watchCallbacks.onChange.clear();
    watchCallbacks.onCreate.clear();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("decodes valid switchExcelSheet and reloadSourceFile webview messages and rejects malformed payloads", () => {
    const context = { sessionId: "s1", sessionRevision: 1, snapshot: undefined };
    expect(decodeWebviewMessage({ kind: "switchExcelSheet", sheetName: "Q2 Sales" }, context)).toEqual({
      kind: "switchExcelSheet",
      sheetName: "Q2 Sales"
    });
    expect(decodeWebviewMessage({ kind: "switchExcelSheet", sheetName: "" }, context)).toBeUndefined();
    expect(decodeWebviewMessage({ kind: "switchExcelSheet", sheetName: "bad\0name" }, context)).toBeUndefined();
    expect(decodeWebviewMessage({ kind: "switchExcelSheet", sheetName: "a".repeat(256) }, context)).toBeUndefined();
    expect(
      decodeWebviewMessage({ kind: "switchExcelSheet", sheetName: "Sheet1", extra: true }, context)
    ).toBeUndefined();

    expect(decodeWebviewMessage({ kind: "reloadSourceFile" }, context)).toEqual({ kind: "reloadSourceFile" });
    expect(decodeWebviewMessage({ kind: "reloadSourceFile", extra: 1 }, context)).toBeUndefined();
  });

  it("notifies only when file size or mtime actually changes and stops after dispose", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ow-watch-"));
    tempDirs.push(dir);
    const file = path.join(dir, "orders.csv");
    await writeFile(file, "id,amount\n1,10\n", "utf8");

    const changed = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const watcher = new SourceFileWatcher(file, changed);
    try {
      await watcher.refreshBaseline();

      for (const cb of watchCallbacks.onChange) cb();
      await vi.advanceTimersByTimeAsync(320);
      expect(changed).not.toHaveBeenCalled();

      await writeFile(file, "id,amount\n1,10\n2,25\n", "utf8");
      for (const cb of watchCallbacks.onChange) cb();
      await vi.advanceTimersByTimeAsync(320);
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce(), { interval: 1 });

      watcher.dispose();
      expect(watchCallbacks.disposed).toBe(true);
      await writeFile(file, "id,amount\n1,10\n2,25\n3,30\n", "utf8");
      for (const cb of watchCallbacks.onChange) cb();
      await vi.advanceTimersByTimeAsync(320);
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      watcher.dispose();
      vi.useRealTimers();
    }
  });

  it("reconfigures directly on sheet switch and source file reload", async () => {
    const excelSource: SessionSource = {
      kind: "file",
      label: "workbook.xlsx",
      path: "/tmp/workbook.xlsx",
      uri: "file:///tmp/workbook.xlsx",
      importOptions: { sheetName: "Sheet1" }
    };
    const opened: SessionOpenedResponse = {
      kind: "sessionOpened",
      metadata: {
        protocolVersion: 5,
        sessionId: "s1",
        revision: 2,
        backend: "pandas",
        mode: "editing",
        source: excelSource,
        capabilities: {
          editable: true,
          lazy: false,
          cancel: true,
          exportCsv: true,
          exportParquet: true,
          notebookInsert: false
        },
        shape: { rows: 1, columns: 1 },
        filteredShape: { rows: 1, columns: 1 },
        filterModel: { filters: [], sort: [] },
        steps: [],
        schema: [{ id: "c:0", name: "a", position: 0, rawType: "int64", type: "integer", nullable: false }]
      },
      page: {
        offset: 0,
        limit: 50,
        totalRows: 1,
        columnIds: ["c:0"],
        rows: []
      },
      summaries: []
    };
    const reconfigureOnBridge = vi.fn(async () => opened);
    const adoptReconfiguredSession = vi.fn(async () => undefined);
    const finishImportChange = vi.fn(async () => undefined);
    const postImportResponse = vi.fn(async () => undefined);
    const host: WebviewPanelReconfigurationHost = {
      disposed: false,
      openAttemptGeneration: 1,
      opening: undefined,
      sessionId: "s1",
      sessionRevision: 2,
      snapshot: opened,
      sessionModeChangeTask: undefined,
      hasPendingRuntimeReplacement: false,
      source: excelSource,
      bridge: { request: vi.fn() },
      backendPreference: "pandas",
      changingImportOptions: false,
      importActivity: undefined,
      importChangeCancellation: undefined,
      failedBackendChange: undefined,
      engineAdvisorOfferedSession: undefined,
      cancelSessionOpen: vi.fn(),
      drainForwardedRequests: vi.fn(async () => undefined),
      fileEngineBridge: vi.fn(async () => host.bridge),
      reconfigureOnBridge,
      adoptReconfiguredSession,
      subscribeToRuntimeReplacement: vi.fn(),
      finishImportChange,
      fileOpenRequest: vi.fn(),
      forward: vi.fn(async () => undefined),
      postRendererMessage: vi.fn(async () => true),
      postImportResponse,
      postUnpublishedAuthoritativeSnapshot: vi.fn(async () => undefined)
    };

    await runExcelSheetSwitch(host, 1, "Summary");
    expect(reconfigureOnBridge).toHaveBeenCalledWith(
      host.bridge,
      "s1",
      2,
      { ...excelSource, importOptions: { sheetName: "Summary" } },
      expect.objectContaining({ cancellation: expect.anything() })
    );
    expect(adoptReconfiguredSession).toHaveBeenCalledWith(opened);
    expect(finishImportChange).toHaveBeenCalledWith(1);

    reconfigureOnBridge.mockClear();
    await runSourceFileReload(host, 1);
    expect(reconfigureOnBridge).toHaveBeenCalledWith(
      host.bridge,
      "s1",
      2,
      excelSource,
      expect.objectContaining({ cancellation: expect.anything() })
    );
  });
});
