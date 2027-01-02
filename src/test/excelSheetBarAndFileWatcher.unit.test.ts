import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeWebviewMessage } from "../extension/webviewMessage";
import { runExcelSheetSwitch, runSourceFileReload } from "../extension/webviewPanelReconfiguration";
import type { WebviewPanelReconfigurationHost } from "../extension/webviewPanelReconfiguration";
import type { OpenWranglerRequest, SessionOpenedResponse, SessionSource } from "../shared/protocol";
import { SourceFileWatcher } from "../extension/files/sourceFileWatcher";
import { SessionCoordinator } from "../extension/sessionCoordinator";
import { openedResponse, openRequest, pageResponseForMetadata } from "./sessionCoordinatorTestFixtures";

const watchCallbacks = vi.hoisted(() => ({
  onChange: new Set<() => void>(),
  onCreate: new Set<() => void>(),
  onDelete: new Set<() => void>(),
  lastPattern: undefined as string | undefined,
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
      createFileSystemWatcher: (pattern: { pattern?: string }) => {
        watchCallbacks.disposed = false;
        watchCallbacks.lastPattern = pattern?.pattern;
        return {
          onDidChange: (cb: () => void) => {
            watchCallbacks.onChange.add(cb);
            return { dispose: () => watchCallbacks.onChange.delete(cb) };
          },
          onDidCreate: (cb: () => void) => {
            watchCallbacks.onCreate.add(cb);
            return { dispose: () => watchCallbacks.onCreate.delete(cb) };
          },
          onDidDelete: (cb: () => void) => {
            watchCallbacks.onDelete.add(cb);
            return { dispose: () => watchCallbacks.onDelete.delete(cb) };
          },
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
    watchCallbacks.onDelete.clear();
    watchCallbacks.lastPattern = undefined;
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
    expect(decodeWebviewMessage({ kind: "dismissSourceFileChanged" }, context)).toEqual({
      kind: "dismissSourceFileChanged"
    });
    expect(decodeWebviewMessage({ kind: "dismissNotebookVariableStale" }, context)).toEqual({
      kind: "dismissNotebookVariableStale"
    });
  });

  it("escapes glob metacharacters in watched file names", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ow-watch-glob-"));
    tempDirs.push(dir);
    const file = path.join(dir, "sales [2025].csv");
    await writeFile(file, "a\n1\n", "utf8");
    const watcher = new SourceFileWatcher(file, vi.fn());
    try {
      await watcher.refreshBaseline();
      expect(watchCallbacks.lastPattern).toBe("sales [[]2025[]].csv");
    } finally {
      watcher.dispose();
    }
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
      expect.objectContaining({ cancellation: expect.anything(), forceReload: true })
    );
  });

  it("allows forceReload on SessionCoordinator when import options and engine are unchanged", async () => {
    const csvSource: SessionSource = {
      ...openRequest.source,
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    let openCalls = 0;
    let lastOpened = openedResponse("runtime-1", "polars");
    const runtimeBridge = {
      request: vi.fn(async (req: OpenWranglerRequest) => {
        if (req.kind === "openSession") {
          openCalls += 1;
          const base = openedResponse(req.requestedSessionId ?? `runtime-${openCalls}`, "polars");
          lastOpened = {
            ...base,
            metadata: {
              ...base.metadata,
              source: csvSource,
              shape: { rows: openCalls, columns: 0 },
              filteredShape: { rows: openCalls, columns: 0 }
            },
            page: { ...base.page, totalRows: openCalls }
          };
          return lastOpened;
        }
        if (req.kind === "getPage") {
          return pageResponseForMetadata(req, lastOpened.metadata);
        }
        return { kind: "sessionClosed" as const, sessionId: lastOpened.metadata.sessionId };
      })
    };
    const coordinator = new SessionCoordinator();
    const bridge = coordinator.createBridge(runtimeBridge);
    try {
      const opened = await bridge.request({
        ...openRequest,
        source: csvSource
      });
      expect(opened.kind).toBe("sessionOpened");
      if (opened.kind !== "sessionOpened") return;

      const unchanged = await bridge.reconfigureFileSession!(
        opened.metadata.sessionId,
        opened.metadata.revision,
        csvSource
      );
      expect(unchanged.kind).toBe("error");
      if (unchanged.kind === "error") expect(unchanged.code).toBe("import_options_unchanged");

      const reloaded = await bridge.reconfigureFileSession!(
        opened.metadata.sessionId,
        opened.metadata.revision,
        csvSource,
        { forceReload: true }
      );
      expect(reloaded.kind === "error" ? reloaded : reloaded.kind).toBe("sessionOpened");
      if (reloaded.kind === "sessionOpened") expect(reloaded.metadata.shape.rows).toBe(2);
    } finally {
      coordinator.dispose();
    }
  });
});
