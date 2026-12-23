import type { Kernel } from "@vscode/jupyter-extension";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KernelBridge,
  NotebookFormatterPreparationPendingError,
  isIdempotentKernelReadRequest,
  shouldInspectNotebookAutomatically,
  withKernelSessionIdentity
} from "../extension/notebooks/kernelBridge";
import { DetachedBridgeRequestError } from "../extension/dataBridge";
import * as kernelRuntimeBundle from "../extension/notebooks/kernelRuntimeBundle";
import { SessionCoordinator } from "../extension/sessionCoordinator";
import { KernelGenerationBinding } from "../extension/notebooks/kernelLifecycle";
import {
  buildDuckDBConnectionDiscoveryCode,
  parseDuckDBConnectionDiscoveryOutput
} from "../extension/notebooks/notebookVariableDiscovery";
import type {
  OpenSessionRequest,
  OpenWranglerRequest,
  OpenWranglerResponse,
  RuntimeRequestEnvelope
} from "../shared/protocol";
import {
  bootstrapKernelExecution,
  cancellationSource,
  closeRequest,
  controllableKernel,
  controlledFakeKernel,
  createKernelBridge,
  deferred,
  fakeKernel,
  initializeRequest,
  initializedResponse,
  kernelExecution,
  kernelPythonSource,
  mockKernel,
  notebookDocument,
  openedResponse,
  openRequest,
  resetKernelBridgeTestState,
  resultBinding,
  setOpenNotebookDocuments,
  unpinnedOpenRequest
} from "./kernelBridge.testFixtures";

const connectionPicker = vi.hoisted(() => vi.fn());
vi.mock("vscode", async (importOriginal) => {
  const actual = await importOriginal<typeof vscode>();
  return { ...actual, window: { ...actual.window, showQuickPick: connectionPicker } };
});

afterEach(() => {
  resetKernelBridgeTestState();
  connectionPicker.mockReset();
});

describe("explicit DuckDB notebook connection preparation", () => {
  function connectionKernel(names = ["_owned", "con"], isDuckDB = true) {
    const controller = controllableKernel((code) => {
      const marker = code.match(/__OPEN_WRANGLER_DUCKDB_CONNECTIONS_START_([a-f0-9]{32})__/)?.[1];
      if (!marker) return bootstrapKernelExecution(code);
      return (async function* () {
        yield {
          items: [
            {
              mime: "application/vnd.code.notebook.stdout",
              data: Buffer.from(
                [
                  `__OPEN_WRANGLER_DUCKDB_CONNECTIONS_START_${marker}__`,
                  JSON.stringify({ isDuckDB, names, truncated: false }),
                  `__OPEN_WRANGLER_DUCKDB_CONNECTIONS_END_${marker}__`
                ].join("\n")
              )
            }
          ]
        };
      })();
    });
    mockKernel(controller.kernel);
    return controller;
  }

  it("discovers only bounded explicit global connection names without traversing objects or using the default", () => {
    const marker = "0123456789abcdef0123456789abcdef";
    const code = buildDuckDBConnectionDiscoveryCode(marker, "frame");
    const result = spawnSync(process.env.OPEN_WRANGLER_TEST_PYTHON ?? "python3", ["-I", "-"], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
      input: `
import builtins, contextlib, io, json, sys, types
class Relation: pass
class Connection: pass
class Private:
    @property
    def connection(self): raise AssertionError("must not traverse an object's owner")
duckdb = types.ModuleType("duckdb")
duckdb.DuckDBPyRelation, duckdb.DuckDBPyConnection = Relation, Connection
def default(): raise AssertionError("default connection requires explicit selection")
duckdb.default_connection = default
sys.modules["duckdb"] = duckdb
runtime = types.ModuleType("openwrangler_runtime")
resolver = types.ModuleType("openwrangler_runtime.session_source")
frame = Relation()
def resolve(source):
    assert source == {"variableName": "frame"}
    return frame
resolver.resolve_notebook_variable = resolve
sys.modules[runtime.__name__] = runtime
sys.modules[resolver.__name__] = resolver
namespace = {"__builtins__": builtins, "frame": frame, "con": Connection(), "_owned": Connection(), "private": Private(), "not valid": Connection(), "x" * 129: Connection()}
before = dict(namespace)
out = io.StringIO()
with contextlib.redirect_stdout(out): exec(${JSON.stringify(code)}, namespace)
assert namespace.keys() == before.keys() and all(namespace[key] is value for key, value in before.items())
print(out.getvalue(), end="")
`
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(parseDuckDBConnectionDiscoveryOutput(result.stdout, marker)).toEqual({
      isDuckDB: true,
      names: ["_owned", "con"],
      truncated: false
    });
  });

  it.each(["variable", "default"] as const)(
    "requires an explicit %s selection before enriching the source",
    async (kind) => {
      const controlled = connectionKernel();
      const bridge = createKernelBridge();
      const source = openRequest().source;
      const restore = vi.spyOn(vscode.commands, "executeCommand");
      connectionPicker.mockImplementation(async (items) =>
        items.find(
          (item: { connection: { kind: string; name?: string } }) =>
            item.connection.kind === kind && (kind === "default" || item.connection.name === "con")
        )
      );
      try {
        const prepared = await bridge.prepareLiveSource(source);
        expect(prepared).toEqual({
          source: { ...source, duckdbConnection: kind === "default" ? { kind } : { kind, name: "con" } },
          backend: "duckdb"
        });
        expect(source).not.toHaveProperty("duckdbConnection");
        expect(connectionPicker).toHaveBeenCalledOnce();
        expect(restore).toHaveBeenCalledWith("workbench.action.focusActiveEditorGroup");
        expect(controlled.executionTokens()).toHaveLength(2);
        expect(controlled.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
      } finally {
        bridge.dispose();
      }
      expect(controlled.statusListenerCount()).toBe(0);
    }
  );

  it("does not silently select the default connection after cancellation", async () => {
    connectionKernel([]);
    const bridge = createKernelBridge();
    connectionPicker.mockResolvedValue(undefined);
    try {
      await expect(bridge.prepareLiveSource(openRequest().source, "duckdb")).resolves.toBeUndefined();
      expect(connectionPicker.mock.calls[0]?.[0]).toEqual([
        expect.objectContaining({ connection: { kind: "default" } })
      ]);
    } finally {
      bridge.dispose();
    }
  });

  it.each(["kernel", "notebook"] as const)(
    "rejects changed %s ownership after restoring picker focus",
    async (changed) => {
      const original = connectionKernel();
      const document = notebookDocument();
      setOpenNotebookDocuments(document);
      const bridge = createKernelBridge(document);
      connectionPicker.mockImplementation(async (items) => items[0]);
      vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async () => {
        if (changed === "kernel") original.setStatus("restarting");
        else setOpenNotebookDocuments(notebookDocument());
        return undefined;
      });
      try {
        await expect(bridge.prepareLiveSource(openRequest().source, "duckdb")).rejects.toThrow();
      } finally {
        bridge.dispose();
      }
    }
  );

  it("leaves other backends unpinned and refuses malformed discovered connection names", async () => {
    connectionKernel([], false);
    const bridge = createKernelBridge();
    try {
      await expect(bridge.prepareLiveSource(openRequest().source)).resolves.toEqual({
        source: openRequest().source,
        backend: undefined
      });
      expect(connectionPicker).not.toHaveBeenCalled();
    } finally {
      bridge.dispose();
    }
    connectionKernel(["duplicate", "duplicate"]);
    const invalid = createKernelBridge();
    try {
      await expect(invalid.prepareLiveSource(openRequest().source, "duckdb")).rejects.toThrow();
    } finally {
      invalid.dispose();
    }
    expect(connectionPicker).not.toHaveBeenCalled();
  });
});

it("refuses Redo on an already bootstrapped kernel when workspace trust is lost", async () => {
  const requests: string[] = [];
  const controlled = controlledFakeKernel((request) => {
    requests.push(request.kind);
    return initializedResponse;
  });
  mockKernel(controlled.kernel);
  const bridge = createKernelBridge();
  try {
    await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, writable: true, value: false });
    await expect(
      bridge.request({
        kind: "previewStep",
        sessionId: "sql-session",
        revision: 0,
        step: { id: "sql", kind: "sqlQuery", params: { query: "SELECT * FROM df" } },
        offset: 0,
        limit: 25,
        columnOffset: 0,
        columnLimit: 16
      })
    ).resolves.toMatchObject({
      kind: "error",
      code: "workspace_untrusted",
      message: "Trust this workspace before running a SQL query.",
      sessionId: "sql-session"
    });
    await expect(
      bridge.request({
        kind: "redoStep",
        sessionId: "redo-session",
        revision: 0,
        viewRequestId: "kernel-trust",
        offset: 0,
        limit: 25,
        columnOffset: 0,
        columnLimit: 16
      })
    ).resolves.toMatchObject({
      kind: "error",
      code: "workspace_untrusted",
      sessionId: "redo-session",
      viewRequestId: "kernel-trust"
    });
    expect(requests).toEqual(["initialize"]);
    expect(controlled.bootstrapExecutionCount()).toBe(1);
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, writable: true, value: true });
    await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);
    expect(controlled.bootstrapExecutionCount()).toBe(1);
  } finally {
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, writable: true, value: true });
    bridge.dispose();
  }
});

describe("discovered Python variable kernel binding", () => {
  it("retiring an unconfirmed discovery during bootstrap cannot execute a replacement kernel", async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    const original = controllableKernel((code) => {
      if (!code.includes("__ow_payload ="))
        return (async function* () {
          started.resolve();
          await gate.promise;
          yield* bootstrapKernelExecution(code);
        })();
      return kernelExecution(code, (request) =>
        request.kind === "openSession" ? openedResponse(request.requestedSessionId!) : initializedResponse
      );
    });
    const replacement = controlledFakeKernel((request) =>
      request.kind === "openSession" ? openedResponse(request.requestedSessionId!) : initializedResponse
    );
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const bridge = KernelBridge.fromDiscoveredVariable(
      { extensionPath: process.cwd() } as vscode.ExtensionContext,
      document,
      new KernelGenerationBinding(original.kernel)
    );
    mockKernel(original.kernel);
    const opening = bridge.request(openRequest());
    await started.promise;
    bridge.onIdle();
    mockKernel(replacement.kernel);
    gate.resolve();
    await opening.catch(() => undefined);
    expect(replacement.executionTokens()).toHaveLength(0);
    bridge.dispose();
  });

  it("does not bootstrap or execute a replacement kernel before the initial open", async () => {
    const original = controlledFakeKernel(() => initializedResponse);
    const replacement = controlledFakeKernel(() => initializedResponse);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const binding = new KernelGenerationBinding(original.kernel);
    const bridge = KernelBridge.fromDiscoveredVariable(
      { extensionPath: process.cwd() } as vscode.ExtensionContext,
      document,
      binding
    );
    mockKernel(replacement.kernel);

    await expect(bridge.request(openRequest())).rejects.toThrow("kernel changed");

    expect(original.bootstrapExecutionCount()).toBe(0);
    expect(replacement.executionTokens()).toHaveLength(0);
    bridge.dispose();
    expect(original.statusListenerCount()).toBe(0);
  });

  it("rejects a same-object restart before its initial open", async () => {
    const original = controlledFakeKernel(() => initializedResponse);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const binding = new KernelGenerationBinding(original.kernel);
    const bridge = KernelBridge.fromDiscoveredVariable(
      { extensionPath: process.cwd() } as vscode.ExtensionContext,
      document,
      binding
    );
    mockKernel(original.kernel);
    original.setStatus("restarting");
    original.setStatus("idle");

    await expect(bridge.request(openRequest())).rejects.toThrow("kernel changed");

    expect(original.executionTokens()).toHaveLength(0);
    bridge.dispose();
  });

  it("hands a successful open to session ownership and releases its discovery observation", async () => {
    const original = controlledFakeKernel((request) =>
      request.kind === "openSession"
        ? openedResponse(request.requestedSessionId!)
        : request.kind === "closeSession"
          ? { kind: "sessionClosed", sessionId: request.sessionId }
          : initializedResponse
    );
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const binding = new KernelGenerationBinding(original.kernel);
    const bridge = KernelBridge.fromDiscoveredVariable(
      { extensionPath: process.cwd() } as vscode.ExtensionContext,
      document,
      binding
    );
    mockKernel(original.kernel);

    const opened = await bridge.request(openRequest("discovered-session"));

    expect(opened.kind).toBe("sessionOpened");
    expect(binding.isValid()).toBe(false);
    expect(original.statusListenerCount()).toBe(1);
    await expect(bridge.request(closeRequest("discovered-session"))).resolves.toMatchObject({ kind: "sessionClosed" });
    bridge.dispose();
    expect(original.statusListenerCount()).toBe(0);
  });
});

describe("notebook cell-result provider authority", () => {
  it.each([
    ["ask", true],
    ["openWrangler", true],
    ["dataWrangler", false],
    ["disabled", false]
  ] as const)("maps the %s preview provider to inspection=%s", (provider, expected) => {
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: <T>(key: string, fallback: T): T => (key === "notebookPreviewProvider" ? provider : fallback) as T
    } as never);

    expect(shouldInspectNotebookAutomatically()).toBe(expected);
  });
});

describe("verified kernel bootstrap acknowledgment", () => {
  const corruptions = [
    "missing",
    "text traceback",
    "wrong nonce",
    "wrong digest",
    "duplicate",
    "malformed",
    "extra field",
    "unknown status",
    "outdated",
    "unsafe_temp",
    "unsupported_python",
    "oversize",
    "oversize error"
  ] as const;

  describe.each(["request", "formatter", "capture"] as const)("%s", (route) => {
    it.each(corruptions)(
      "refuses %s before dispatch without reacquiring or interrupting the kernel",
      async (corruption) => {
        const executions: string[] = [];
        const controller = controllableKernel((code) => {
          executions.push(code);
          return (async function* () {
            if (corruption === "oversize error") {
              yield {
                items: [
                  {
                    mime: "application/vnd.code.notebook.error",
                    data: JSON.stringify({
                      name: "ImportError",
                      message: "private-diagnostic-".repeat(64 * 1024)
                    })
                  }
                ]
              };
              return;
            }
            let text = "";
            for await (const item of bootstrapKernelExecution(code)) text += (item as { text: string }).text;
            const nonce = code.match(/__OPEN_WRANGLER_BOOTSTRAP_START_([a-f0-9]{32})__/u)![1];
            const digest = kernelPythonSource(code).match(/expected_id = "([a-f0-9]{64})"/u)![1];
            switch (corruption) {
              case "missing":
                text = "";
                break;
              case "text traceback":
                text = "Traceback: ImportError: original import failed\n";
                break;
              case "wrong nonce":
                text = text.replaceAll(nonce, "0".repeat(32));
                break;
              case "wrong digest":
                text = text.replace(digest, "0".repeat(64));
                break;
              case "duplicate":
                text += `\n${text}`;
                break;
              case "malformed":
                text = text.replace('"ready"', "undefined");
                break;
              case "extra field":
                text = text.replace('"status":', '"extra": true, "status":');
                break;
              case "unknown status":
                text = text.replace('"ready"', '"error"');
                break;
              case "outdated":
              case "unsafe_temp":
              case "unsupported_python":
                text = text.replace('"ready"', JSON.stringify(corruption));
                break;
              case "oversize":
                text += "x".repeat(64 * 1024);
                break;
            }
            yield { text };
          })();
        });
        const acquisition = mockKernel(controller.kernel);
        const bridge = createKernelBridge();
        const operation =
          route === "request"
            ? bridge.request(openRequest())
            : route === "formatter"
              ? bridge.prepareNotebookFormatter()
              : bridge.captureExecutedCellResult(7, "a".repeat(64), resultBinding(controller.kernel, "pandas"));
        const expected =
          corruption === "outdated"
            ? "Restart the Python kernel"
            : corruption === "unsafe_temp"
              ? "private or protected temporary directory"
              : corruption === "unsupported_python"
                ? "CPython 3.10.15+ in 3.10"
                : corruption === "oversize" || corruption === "oversize error"
                  ? "bootstrap output exceeds"
                  : "could not verify";
        await expect(operation).rejects.toThrow(expected);
        expect(acquisition).toHaveBeenCalledOnce();
        expect(executions).toHaveLength(1);
        expect(executions[0]).not.toContain("__ow_payload =");
        expect(controller.executionTokens()).toHaveLength(1);
        expect(controller.executionTokens()[0]?.isCancellationRequested).toBe(false);
        bridge.dispose();
      }
    );
  });

  it("requires a fresh receipt after the observed kernel generation changes", async () => {
    let firstReceipt = "";
    const requests: OpenWranglerRequest[] = [];
    const controller = controllableKernel((code) => {
      if (code.includes("__OPEN_WRANGLER_BOOTSTRAP_START_"))
        return (async function* () {
          if (!firstReceipt) {
            for await (const item of bootstrapKernelExecution(code)) firstReceipt += (item as { text: string }).text;
          }
          yield { text: firstReceipt };
        })();
      return kernelExecution(code, (request) => {
        requests.push(request);
        return initializedResponse;
      });
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);
    controller.setStatus("restarting");
    controller.setStatus("idle");
    await expect(bridge.request(initializeRequest())).rejects.toThrow("could not verify");
    expect(requests).toHaveLength(1);
    expect(controller.executionTokens()).toHaveLength(3);
    bridge.dispose();
  });

  it("preserves structured import errors and the existing generic bootstrap retry", async () => {
    let attempts = 0;
    const controller = controllableKernel(() =>
      (async function* () {
        attempts += 1;
        yield {
          items: [
            {
              mime: "application/vnd.code.notebook.error",
              data: JSON.stringify({
                name: "ImportError",
                message: "original dependency detail"
              })
            }
          ]
        };
      })()
    );
    const acquisition = mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    await expect(bridge.request(initializeRequest())).rejects.toThrow("ImportError): original dependency detail");
    expect(attempts).toBe(2);
    expect(acquisition).toHaveBeenCalledTimes(2);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
    bridge.dispose();
  });

  it.each(["settle", "transport error"] as const)(
    "drains oversized bootstrap output through %s after the host detaches, without decoding or dispatching",
    async (ending) => {
      vi.useFakeTimers();
      const overflowRead = deferred<void>();
      const finish = deferred<void>();
      let iteratorClosed = false;
      let executions = 0;
      const controller = controllableKernel(() =>
        (async function* () {
          executions += 1;
          try {
            yield { text: "x".repeat(64 * 1024 + 1) };
            overflowRead.resolve();
            await finish.promise;
            yield {
              get text(): never {
                throw new Error("Discarded output was decoded");
              }
            };
            if (ending === "transport error") throw new Error("late transport failure");
          } finally {
            iteratorClosed = true;
          }
        })()
      );
      const acquisition = mockKernel(controller.kernel);
      const bridge = createKernelBridge();
      const opening = bridge.request(openRequest("oversize-detached"), { timeoutMs: 30 });
      await overflowRead.promise;
      expect(iteratorClosed).toBe(false);
      await vi.advanceTimersByTimeAsync(30);
      await expect(opening).resolves.toMatchObject({ kind: "cancelled" });
      expect(iteratorClosed).toBe(false);
      const joined = bridge.request(openRequest("oversize-joined"), { timeoutMs: 60_000 });
      const rejection = expect(joined).rejects.toThrow("bootstrap output exceeds the byte limit");
      finish.resolve();
      await rejection;
      expect(iteratorClosed).toBe(true);
      expect(executions).toBe(1);
      expect(acquisition).toHaveBeenCalledOnce();
      expect(controller.executionTokens()).toHaveLength(1);
      expect(controller.executionTokens()[0]?.isCancellationRequested).toBe(false);
      bridge.dispose();
    }
  );
});

describe("kernel retry classification", () => {
  it("reports notebook open progress for pinned backends", async () => {
    const kernel = fakeKernel((request) => {
      if (request.kind === "openSession")
        return openedResponse(request.requestedSessionId!, request.backend ?? "polars");
      return initializedResponse;
    });
    mockKernel(kernel);
    const bridge = createKernelBridge();
    const polarsStages: string[] = [];

    await expect(
      bridge.request(openRequest(undefined, "polars"), {
        onOpenProgress: (stage) => polarsStages.push(stage)
      })
    ).resolves.toMatchObject({ kind: "sessionOpened", metadata: { backend: "polars" } });
    expect(polarsStages).toEqual(["acquiringKernel", "bootstrappingRuntime", "openingNotebookVariable"]);

    const unpinnedStages: string[] = [];
    await expect(
      createKernelBridge().request(unpinnedOpenRequest(), {
        onOpenProgress: (stage) => unpinnedStages.push(stage)
      })
    ).resolves.toMatchObject({ kind: "sessionOpened", metadata: { backend: "polars" } });
    expect(unpinnedStages).toEqual(["acquiringKernel", "bootstrappingRuntime", "openingNotebookVariable"]);
  });

  it("keeps an unpinned notebook variable on the generic one-dispatch open path", async () => {
    const requests: OpenWranglerRequest[] = [];
    const controller = controlledFakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") {
        return openedResponse(request.requestedSessionId!, "pandas");
      }
      return initializedResponse;
    });
    mockKernel(controller.kernel);
    const stages: string[] = [];

    await expect(
      createKernelBridge().request(unpinnedOpenRequest("auto-pandas"), {
        onOpenProgress: (stage) => stages.push(stage)
      })
    ).resolves.toMatchObject({ kind: "sessionOpened", metadata: { backend: "pandas", sessionId: "auto-pandas" } });

    expect(requests.map((request) => request.kind)).toEqual(["openSession"]);
    expect(stages).toEqual(["acquiringKernel", "bootstrappingRuntime", "openingNotebookVariable"]);
  });

  it("never redirects a live-source recovery open to a newly selected kernel", async () => {
    const requestsA: OpenWranglerRequest[] = [];
    const requestsB: OpenWranglerRequest[] = [];
    const respond =
      (requests: OpenWranglerRequest[]) =>
      (request: OpenWranglerRequest): OpenWranglerResponse => {
        requests.push(request);
        if (request.kind === "openSession") {
          return openedResponse(request.requestedSessionId!, "polars");
        }
        return initializedResponse;
      };
    const kernelA = controlledFakeKernel(respond(requestsA));
    const kernelB = controlledFakeKernel(respond(requestsB));
    let currentKernel = kernelA.kernel;
    vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => ({ kernels: { getKernel: async () => currentKernel } })
    } as never);
    const bridge = createKernelBridge();

    await expect(bridge.request(openRequest("originating-live-session", "polars"))).resolves.toMatchObject({
      kind: "sessionOpened",
      metadata: { sessionId: "originating-live-session" }
    });
    currentKernel = kernelB.kernel;

    await expect(
      bridge.request(openRequest("rebound-live-session", "polars"), {
        requiredKernelSessionId: "originating-live-session"
      })
    ).rejects.toThrow("recover the live variable on its originating kernel");

    expect(requestsA.map((request) => request.kind)).toEqual(["openSession"]);
    expect(requestsB).toEqual([]);
  });

  it("never redirects a panel open away from its exact executed-result kernel during bootstrap", async () => {
    const document = notebookDocument("/workspace/pinned-inline-panel.ipynb");
    setOpenNotebookDocuments(document);
    const bootstrapStarted = deferred<void>();
    const releaseBootstrap = deferred<void>();
    const requestsA: OpenWranglerRequest[] = [];
    const requestsB: OpenWranglerRequest[] = [];
    const kernelA = controllableKernel((code) => {
      if (!code.includes("__ow_payload =")) {
        return (async function* () {
          bootstrapStarted.resolve(undefined);
          await releaseBootstrap.promise;
          yield* bootstrapKernelExecution(code);
        })();
      }
      return kernelExecution(code, (request) => {
        requestsA.push(request);
        return request.kind === "openSession"
          ? openedResponse(request.requestedSessionId!, "polars")
          : initializedResponse;
      });
    });
    const kernelB = controlledFakeKernel((request) => {
      requestsB.push(request);
      return request.kind === "openSession"
        ? openedResponse(request.requestedSessionId!, "polars")
        : initializedResponse;
    });
    let currentKernel = kernelA.kernel;
    vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => ({ kernels: { getKernel: async () => currentKernel } })
    } as never);
    const binding = resultBinding(kernelA.kernel, "polars");
    type PinnedKernelBridgeConstructor = new (
      context: vscode.ExtensionContext,
      notebook: vscode.NotebookDocument,
      registerFormatters: boolean,
      fileOperations: Record<string, never>,
      requiredBinding: typeof binding
    ) => KernelBridge;
    const PinnedKernelBridge = KernelBridge as unknown as PinnedKernelBridgeConstructor;
    const bridge = new PinnedKernelBridge(
      { extensionPath: process.cwd() } as vscode.ExtensionContext,
      document,
      true,
      {},
      binding
    );

    const opening = bridge.request(openRequest("pinned-inline-panel", "polars"));
    await bootstrapStarted.promise;
    currentKernel = kernelB.kernel;
    releaseBootstrap.resolve(undefined);

    await expect(opening).rejects.toThrow("selected notebook kernel changed");
    expect(requestsA).toEqual([]);
    expect(requestsB).toEqual([]);
  });

  it("keeps a Viewing session when Editing mode would open on a newly selected Python kernel", async () => {
    const document = notebookDocument("/workspace/editing-kernel.ipynb");
    setOpenNotebookDocuments(document);
    const requestsA: OpenWranglerRequest[] = [];
    const requestsB: OpenWranglerRequest[] = [];
    const respond =
      (requests: OpenWranglerRequest[]) =>
      (request: OpenWranglerRequest): OpenWranglerResponse => {
        requests.push(request);
        if (request.kind === "openSession") {
          const opened = openedResponse(request.requestedSessionId!, "pandas");
          if (opened.kind !== "sessionOpened") throw new Error("Expected a session-opened fixture.");
          return {
            ...opened,
            metadata: {
              ...opened.metadata,
              source: request.source,
              mode: request.mode ?? "viewing",
              capabilities: {
                ...opened.metadata.capabilities,
                notebookInsert: true,
                supportedOperations: ["sortRows"]
              }
            }
          };
        }
        if (request.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: request.sessionId };
        }
        return initializedResponse;
      };
    const kernelA = controlledFakeKernel(respond(requestsA));
    const kernelB = controlledFakeKernel(respond(requestsB));
    let currentKernel = kernelA.kernel;
    vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => ({ kernels: { getKernel: async () => currentKernel } })
    } as never);
    const coordinator = new SessionCoordinator();
    const bridge = coordinator.createBridge(createKernelBridge(document), document);
    const source = {
      kind: "notebookVariable" as const,
      label: "orders",
      variableName: "orders",
      uri: document.uri.toString()
    };

    try {
      const opened = await bridge.request({ ...openRequest(undefined, "pandas"), source });
      if (opened.kind !== "sessionOpened") throw new Error("Expected the Viewing session to open.");
      currentKernel = kernelB.kernel;
      kernelA.setStatus("restarting");

      await expect(
        bridge.reconfigureLiveSessionMode?.(opened.metadata.sessionId, opened.metadata.revision, "editing", {
          columnWidths: new Map(),
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        })
      ).resolves.toMatchObject({ kind: "error", code: "editing_mode_open_failed" });

      expect(requestsA.map((request) => request.kind)).toEqual(["openSession"]);
      expect(requestsB).toEqual([]);
      expect(coordinator.activeSession()).toMatchObject({
        sessionId: opened.metadata.sessionId,
        metadata: { mode: "viewing" }
      });
    } finally {
      await coordinator.shutdown();
    }
  });

  it("assigns a stable host-known identity to kernel session opens", () => {
    const request: OpenSessionRequest = {
      kind: "openSession",
      source: { kind: "notebookVariable", label: "df", variableName: "df" },
      backend: "polars",
      mode: "viewing",
      pageSize: 200,
      columnOffset: 0,
      columnLimit: 16
    };

    expect(withKernelSessionIdentity(request, () => "candidate-session")).toEqual({
      ...request,
      requestedSessionId: "candidate-session"
    });
    expect(
      withKernelSessionIdentity({ ...request, requestedSessionId: "existing-session" }, () => "unused-session")
    ).toMatchObject({ requestedSessionId: "existing-session" });
  });

  it.each(["getPage", "getSummary", "getDatasetStats", "getColumnValues"] as const)(
    "marks %s as an explicitly idempotent read",
    (kind) => {
      expect(isIdempotentKernelReadRequest({ kind } as OpenWranglerRequest)).toBe(true);
    }
  );

  it.each([
    "initialize",
    "openSession",
    "previewStep",
    "applyDraft",
    "discardDraft",
    "undoStep",
    "exportData",
    "closeSession",
    "cancelRequest"
  ] as const)("never treats %s as replay-safe after dispatch", (kind) => {
    expect(isIdempotentKernelReadRequest({ kind } as OpenWranglerRequest)).toBe(false);
  });

  it.each(["restarting", "autorestarting", "terminating", "dead"] as const)(
    "bootstraps once per observed kernel generation and rebootstraps after %s",
    async (invalidatingStatus) => {
      const controller = controlledFakeKernel(() => initializedResponse);
      const getExtension = mockKernel(controller.kernel);
      const bridge = createKernelBridge();

      await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);
      await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);

      expect(controller.bootstrapExecutionCount()).toBe(1);
      expect(controller.statusListenerCount()).toBe(1);
      expect(getExtension).toHaveBeenCalledOnce();

      controller.setStatus(invalidatingStatus);
      expect(controller.statusListenerCount()).toBe(0);
      expect(controller.statusListenerDisposalCount()).toBe(1);
      controller.setStatus("idle");

      await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);

      expect(controller.bootstrapExecutionCount()).toBe(2);
      expect(controller.statusListenerCount()).toBe(1);
      expect(getExtension).toHaveBeenCalledTimes(2);
    }
  );

  it("keeps formatter preparation single-flight after its host deadline until the kernel execution settles", async () => {
    vi.useFakeTimers();
    const formatterStarted = deferred<void>();
    const releaseFormatter = deferred<void>();
    let formatterExecutions = 0;
    const controller = controllableKernel((code) => {
      return (async function* () {
        if (code.includes("__ow_payload =")) return;
        formatterExecutions += 1;
        formatterStarted.resolve();
        await releaseFormatter.promise;
        yield* bootstrapKernelExecution(code);
      })();
    });
    const getExtension = mockKernel(controller.kernel);
    const bridge = createKernelBridge();

    const first = bridge.prepareNotebookFormatter().then(
      () => undefined,
      (error: unknown) => error
    );
    await formatterStarted.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    const timeout = await first;
    expect(timeout).toBeInstanceOf(NotebookFormatterPreparationPendingError);
    expect((timeout as NotebookFormatterPreparationPendingError).message).toContain("timed out after 30000 ms");

    await expect(bridge.prepareNotebookFormatter()).rejects.toBeInstanceOf(NotebookFormatterPreparationPendingError);
    expect(formatterExecutions).toBe(1);
    expect(controller.executionTokens()).toHaveLength(1);
    expect(controller.executionTokens()[0]?.isCancellationRequested).toBe(false);

    releaseFormatter.resolve();
    await expect((timeout as NotebookFormatterPreparationPendingError).settlement).resolves.toEqual({
      kind: "prepared"
    });
    await bridge.prepareNotebookFormatter();

    expect(formatterExecutions).toBe(1);
    expect(controller.executionTokens()).toHaveLength(1);
    expect(controller.executionTokens()[0]?.isCancellationRequested).toBe(false);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("prepares formatters without replacing user bindings or producing a display value", async () => {
    vi.spyOn(kernelRuntimeBundle, "readRuntimeFiles").mockReturnValue({
      "openwrangler_runtime/__init__.py": "",
      "openwrangler_runtime/kernel_agent.py": "manager = object()\n",
      "openwrangler_runtime/notebook.py":
        "handles = {'frame': object()}\ncalls = 0\ndef register_formatters():\n    global calls\n    calls += 1\n"
    });
    let formatterBootstrap = "";
    const controller = controllableKernel((code) => {
      formatterBootstrap = code;
      return bootstrapKernelExecution(code);
    });
    mockKernel(controller.kernel);
    await createKernelBridge().prepareNotebookFormatter();
    expect(formatterBootstrap).not.toBe("");
    const result = spawnSync(process.env.OPEN_WRANGLER_TEST_PYTHON ?? "python3", ["-I", "-"], {
      encoding: "utf8",
      input: `
import ast, builtins, contextlib, io, json, os, pathlib, sys, tempfile
code = ${JSON.stringify(formatterBootstrap)}
with tempfile.TemporaryDirectory(prefix="ow-formatter-scope-") as fixture:
    parent = pathlib.Path(fixture) / "Temp"
    parent.mkdir(mode=0o700)
    os.environ["LOCALAPPDATA"] = fixture
    tempfile.tempdir = str(parent)
    try:
        source = object()
        history = {17: source}
        sentinels = {name: object() for name in ("__ow_bootstrap_runtime", "__ow_bootstrap_status", "__ow_bootstrap_json")}
        retained = None
        for builtin_namespace, seeded in ((builtins, True), (builtins.__dict__, True), (builtins, False)):
            namespace = {**(sentinels if seeded else {}), "source": source, "Out": history, "__builtins__": builtin_namespace}
            original = dict(namespace)
            tree = ast.parse(code)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                if isinstance(tree.body[-1], ast.Expr):
                    exec(compile(ast.Module(body=tree.body[:-1], type_ignores=[]), "<formatter-prefix>", "exec"), namespace)
                    value = eval(compile(ast.Expression(tree.body[-1].value), "<formatter-result>", "eval"), namespace)
                else:
                    value = exec(compile(tree, "<formatter>", "exec"), namespace)
            assert value is None, "formatter preparation produced a display value"
            assert json.loads(output.getvalue().splitlines()[1])["status"] == "ready"
            assert namespace.keys() == original.keys() and all(namespace[name] is value for name, value in original.items()), "formatter helpers changed user bindings"
            assert namespace["source"] is source and namespace["Out"] is history and history == {17: source}
            owner = sys.modules["openwrangler_runtime"]
            current = (owner.__openwrangler_bundle_provenance__, sys.modules["openwrangler_runtime.kernel_agent"].manager, sys.modules["openwrangler_runtime.notebook"].handles["frame"])
            if retained is None:
                retained = current
            else:
                assert all(value is previous for value, previous in zip(current, retained))
        assert sys.modules["openwrangler_runtime.notebook"].calls == 3
    finally:
        owner = sys.modules.get("openwrangler_runtime")
        if owner is not None:
            owner.__openwrangler_bundle_provenance__[1].cleanup()
`,
      maxBuffer: 128 * 1024,
      timeout: 30_000,
      windowsHide: true
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("preserves user bindings through framed request success and refusal", async () => {
    const programs: string[] = [];
    const controller = controllableKernel((code) => {
      if (code.includes("__ow_payload =")) programs.push(code);
      return kernelExecution(code, () => initializedResponse);
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    await bridge.request(initializeRequest());
    expect(programs).toHaveLength(1);
    const result = spawnSync(process.env.OPEN_WRANGLER_TEST_PYTHON ?? "python3", ["-I", "-"], {
      encoding: "utf8",
      input: `
import builtins, contextlib, io, json, sys, types
source = object()
package = types.ModuleType("openwrangler_runtime")
agent = types.ModuleType("openwrangler_runtime.kernel_agent")
package.kernel_agent = agent
sys.modules[package.__name__] = package
sys.modules[agent.__name__] = agent
sentinels = {name: object() for name in ("__ow_base64", "__ow_kernel_agent", "__ow_payload", "__ow_response")}
for outcome in ("success", "refusal", "exception", "absent"):
    namespace = {**(sentinels if outcome != "absent" else {}), "source": source, "__builtins__": builtins}
    original = dict(namespace)
    def dispatch(payload):
        request = json.loads(payload)
        assert request["request"]["kind"] == "initialize"
        if outcome == "exception":
            raise RuntimeError("synthetic dispatch failure")
        return json.dumps({"protocolVersion": 5, "requestId": request["requestId"], "response": {"kind": "error" if outcome == "refusal" else "initialized"}})
    agent.dispatch_json = dispatch
    output = io.StringIO()
    try:
        with contextlib.redirect_stdout(output):
            exec(${JSON.stringify(programs[0])}, namespace)
        assert outcome != "exception", "expected dispatch failure"
    except RuntimeError as error:
        assert outcome == "exception" and str(error) == "synthetic dispatch failure"
    lines = output.getvalue().splitlines()
    if outcome == "exception":
        assert lines == []
    else:
        response = json.loads(lines[1])
        marker = response["requestId"].replace("-", "")
        assert lines[0] == "__OPEN_WRANGLER_START_" + marker + "__"
        assert lines[2] == "__OPEN_WRANGLER_END_" + marker + "__"
        assert response["response"]["kind"] == ("error" if outcome == "refusal" else "initialized")
    assert namespace.keys() == original.keys() and all(namespace[name] is value for name, value in original.items()), "request helpers changed user bindings"
    assert namespace["source"] is source and "get_ipython" not in namespace
`,
      maxBuffer: 128 * 1024,
      timeout: 30_000,
      windowsHide: true
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("allows a timed-out formatter retry only after the exact observed kernel generation changes", async () => {
    vi.useFakeTimers();
    const firstFormatterStarted = deferred<void>();
    let formatterExecutions = 0;
    const controller = controllableKernel((code) => {
      return (async function* () {
        if (code.includes("__ow_payload =")) return;
        formatterExecutions += 1;
        if (formatterExecutions === 1) {
          firstFormatterStarted.resolve();
          await new Promise<never>(() => undefined);
        }
        yield* bootstrapKernelExecution(code);
      })();
    });
    const getExtension = mockKernel(controller.kernel);
    const bridge = createKernelBridge();

    const first = bridge.prepareNotebookFormatter().catch((error: unknown) => error);
    await firstFormatterStarted.promise;
    await vi.advanceTimersByTimeAsync(30_000);
    const timeout = await first;
    expect(timeout).toBeInstanceOf(NotebookFormatterPreparationPendingError);
    expect(formatterExecutions).toBe(1);

    controller.setStatus("restarting");
    controller.setStatus("idle");
    await expect((timeout as NotebookFormatterPreparationPendingError).settlement).resolves.toEqual({
      kind: "generationChanged"
    });
    await bridge.prepareNotebookFormatter();

    expect(formatterExecutions).toBe(2);
    expect(controller.executionTokens()).toHaveLength(2);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
    expect(getExtension).toHaveBeenCalledTimes(2);
  });

  it("keeps old and replacement DuckDB sessions mapped to their exact kernel generations", async () => {
    const oldRequests: OpenWranglerRequest[] = [];
    const replacementRequests: OpenWranglerRequest[] = [];
    const oldKernel = controlledFakeKernel((request) => {
      oldRequests.push(request);
      if (request.kind === "openSession") {
        return openedResponse(request.requestedSessionId!, request.backend ?? "polars");
      }
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const replacementKernel = controlledFakeKernel((request) => {
      replacementRequests.push(request);
      if (request.kind === "openSession") {
        return openedResponse(request.requestedSessionId!, request.backend ?? "polars");
      }
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    let currentKernel = oldKernel.kernel;
    const getExtension = vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => ({ kernels: { getKernel: async () => currentKernel } })
    } as never);
    const bridge = createKernelBridge();

    await expect(bridge.request(openRequest("old-duckdb-session", "duckdb"))).resolves.toMatchObject({
      kind: "sessionOpened",
      metadata: { sessionId: "old-duckdb-session", backend: "duckdb" }
    });
    currentKernel = replacementKernel.kernel;
    oldKernel.setStatus("restarting");
    await expect(bridge.request(openRequest("replacement-duckdb-session", "duckdb"))).resolves.toMatchObject({
      kind: "sessionOpened",
      metadata: { sessionId: "replacement-duckdb-session", backend: "duckdb" }
    });

    await expect(bridge.request(closeRequest("old-duckdb-session"))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "old-duckdb-session"
    });
    await expect(bridge.request(closeRequest("replacement-duckdb-session"))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "replacement-duckdb-session"
    });

    expect(
      oldRequests.map((request) =>
        request.kind === "openSession"
          ? `open:${request.requestedSessionId}`
          : request.kind === "closeSession"
            ? `close:${request.sessionId}`
            : request.kind
      )
    ).toEqual(["open:old-duckdb-session", "close:old-duckdb-session"]);
    expect(
      replacementRequests.map((request) =>
        request.kind === "openSession"
          ? `open:${request.requestedSessionId}`
          : request.kind === "closeSession"
            ? `close:${request.sessionId}`
            : request.kind
      )
    ).toEqual(["open:replacement-duckdb-session", "close:replacement-duckdb-session"]);
    expect(getExtension).toHaveBeenCalledTimes(2);
  });

  it("does not replay a non-idempotent request when status invalidates its dispatched generation", async () => {
    const requests: OpenWranglerRequest[] = [];
    let invalidateOnce = true;
    const controller = controlledFakeKernel((request) => {
      requests.push(request);
      if (invalidateOnce) {
        invalidateOnce = false;
        controller.setStatus("restarting");
        controller.setStatus("idle");
      }
      return initializedResponse;
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();

    await expect(bridge.request(initializeRequest())).rejects.toThrow("stale kernel generation");
    expect(requests).toEqual([initializeRequest()]);

    await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);
    expect(requests).toEqual([initializeRequest(), initializeRequest()]);
    expect(controller.bootstrapExecutionCount()).toBe(2);
  });

  it("does not let a late stale request invalidate a newer observation of the same kernel", async () => {
    const firstDispatched = deferred<void>();
    const releaseFirst = deferred<void>();
    let initializeRequests = 0;
    const controller = controlledFakeKernel(async (request) => {
      if (request.kind === "initialize" && initializeRequests++ === 0) {
        firstDispatched.resolve();
        await releaseFirst.promise;
      }
      return initializedResponse;
    });
    const getExtension = mockKernel(controller.kernel);
    const bridge = createKernelBridge();

    const staleRequest = bridge.request(initializeRequest());
    await firstDispatched.promise;
    controller.setStatus("restarting");
    controller.setStatus("idle");

    await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);
    releaseFirst.resolve();
    await expect(staleRequest).rejects.toThrow("stale kernel generation");
    await expect(bridge.request(initializeRequest())).resolves.toEqual(initializedResponse);

    expect(initializeRequests).toBe(3);
    expect(controller.bootstrapExecutionCount()).toBe(2);
    expect(controller.statusListenerCount()).toBe(1);
    expect(getExtension).toHaveBeenCalledTimes(2);
  });

  it.each(["timeout", "cancellation"] as const)(
    "does not let an old generation %s invalidate a concurrently executing replacement",
    async (abortKind) => {
      if (abortKind === "timeout") vi.useFakeTimers();
      const firstDispatched = deferred<void>();
      const secondDispatched = deferred<void>();
      const releaseFirst = deferred<void>();
      const releaseSecond = deferred<void>();
      let initializeRequests = 0;
      const controller = controlledFakeKernel(async (request) => {
        if (request.kind === "initialize") {
          initializeRequests += 1;
          if (initializeRequests === 1) {
            firstDispatched.resolve();
            await releaseFirst.promise;
          } else if (initializeRequests === 2) {
            secondDispatched.resolve();
            await releaseSecond.promise;
          }
        }
        return initializedResponse;
      });
      const getExtension = mockKernel(controller.kernel);
      const cancellation = cancellationSource();
      const bridge = createKernelBridge();

      const staleRequest = bridge.request(initializeRequest(), {
        timeoutMs: abortKind === "timeout" ? 30 : 60_000,
        ...(abortKind === "cancellation" ? { cancellation: cancellation.token } : {})
      });
      const staleRejection = expect(staleRequest).rejects.toMatchObject({
        name: "DetachedBridgeRequestError",
        reason: abortKind,
        dispatched: true
      });
      await firstDispatched.promise;
      controller.setStatus("restarting");
      controller.setStatus("idle");

      const replacementRequest = bridge.request(initializeRequest(), { timeoutMs: 60_000 });
      await secondDispatched.promise;
      expect(controller.statusListenerCount()).toBe(1);

      if (abortKind === "timeout") await vi.advanceTimersByTimeAsync(30);
      else cancellation.cancel();
      await staleRejection;
      expect(controller.statusListenerCount()).toBe(1);

      releaseSecond.resolve();
      await expect(replacementRequest).resolves.toEqual(initializedResponse);
      releaseFirst.resolve();
      await Promise.resolve();

      expect(initializeRequests).toBe(2);
      expect(controller.bootstrapExecutionCount()).toBe(2);
      expect(controller.statusListenerCount()).toBe(1);
      expect(getExtension).toHaveBeenCalledTimes(2);
    }
  );

  it.each(["error", "cancelled"] as const)(
    "closes the host-known candidate after an open returns %s",
    async (outcome) => {
      const requests: OpenWranglerRequest[] = [];
      const kernel = fakeKernel((request, requestId) => {
        requests.push(request);
        if (request.kind === "openSession") {
          return outcome === "error"
            ? { kind: "error", code: "engine_error", message: "open failed", recoverable: true }
            : { kind: "cancelled", targetRequestId: requestId };
        }
        if (request.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: request.sessionId };
        }
        return initializedResponse;
      });
      mockKernel(kernel);
      const bridge = createKernelBridge();

      const response = await bridge.request(openRequest());

      expect(response.kind).toBe(outcome);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({ kind: "openSession", requestedSessionId: expect.any(String) });
      expect(requests[1]).toEqual({
        kind: "closeSession",
        sessionId: (requests[0] as Extract<OpenWranglerRequest, { kind: "openSession" }>).requestedSessionId,
        revision: 0
      });
    }
  );

  it("closes the host-known candidate after a malformed open response", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") return { kind: "sessionOpened" };
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();

    await expect(bridge.request(openRequest())).rejects.toThrow("invalid or stale protocol response");

    const candidate = (requests[0] as Extract<OpenWranglerRequest, { kind: "openSession" }>).requestedSessionId!;
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual({
      kind: "closeSession",
      sessionId: candidate,
      revision: 0
    });
    await expect(bridge.request(closeRequest(candidate))).resolves.toMatchObject({
      kind: "error",
      code: "unknown_session",
      sessionId: candidate
    });
    await expect(bridge.request(openRequest(candidate))).rejects.toThrow(`already retired kernel session ${candidate}`);
    expect(requests).toHaveLength(2);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("drains a failed open before dispatching its exact-kernel cleanup", async () => {
    const advance = deferred<"draining" | "cleanup">();
    const release = deferred<void>();
    const requests: OpenWranglerRequest[] = [];
    let executionSettled = false;
    const controller = controllableKernel(async function* (code) {
      let opening = false;
      for await (const output of kernelExecution(code, (request) => {
        requests.push(request);
        if (request.kind === "openSession") {
          opening = true;
          return openedResponse(request.requestedSessionId!);
        }
        if (request.kind === "closeSession") {
          advance.resolve("cleanup");
          expect(executionSettled).toBe(true);
          return { kind: "sessionClosed", sessionId: request.sessionId };
        }
        return initializedResponse;
      })) {
        if (opening) {
          yield {
            items: [{ mime: "application/vnd.code.notebook.error", data: Buffer.from("synthetic kernel failure") }]
          };
          advance.resolve("draining");
          await release.promise;
          executionSettled = true;
        }
        yield output;
      }
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    const pending = bridge.request(openRequest("drained-open")).catch((error: unknown) => error);
    try {
      expect(await advance.promise).toBe("draining");
      expect(requests.map((request) => request.kind)).toEqual(["openSession"]);
      expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
    } finally {
      release.resolve();
      await pending;
      bridge.dispose();
    }
    expect(executionSettled).toBe(true);
    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
  });

  it("publishes a noisy open only after its framed response and kernel execution both settle", async () => {
    const frameReceived = deferred<void>();
    const release = deferred<void>();
    const requests: OpenWranglerRequest[] = [];
    const controller = controllableKernel(async function* (code) {
      let opening = false;
      for await (const output of kernelExecution(code, (request) => {
        requests.push(request);
        if (request.kind === "openSession") {
          opening = true;
          return openedResponse(request.requestedSessionId!);
        }
        if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
        return initializedResponse;
      })) {
        yield { text: "synthetic inspection output\n" };
        yield output;
        if (opening) {
          frameReceived.resolve();
          await release.promise;
          yield { text: "synthetic trailing output\n" };
        }
      }
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    let settled = false;
    const opening = bridge.request(openRequest("noisy-open"));
    const observed = opening.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    try {
      await frameReceived.promise;
      expect(settled).toBe(false);
      expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
      release.resolve();
      await expect(opening).resolves.toEqual(openedResponse("noisy-open"));
      await expect(bridge.request(closeRequest("noisy-open"))).resolves.toEqual({
        kind: "sessionClosed",
        sessionId: "noisy-open"
      });
      expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    } finally {
      release.resolve();
      await observed;
      bridge.dispose();
    }
  });

  it.each([
    ["pandas", "cancellation"],
    ["polars", "cancellation"],
    ["duckdb", "cancellation"]
  ] as const)(
    "detaches a dispatched %s live open on host %s without interrupting Jupyter",
    async (backend, abortKind) => {
      const openDispatched = deferred<void>();
      const releaseOpen = deferred<void>();
      const requests: OpenWranglerRequest[] = [];
      let openSettled = false;
      const controller = controlledFakeKernel(async (request) => {
        requests.push(request);
        if (request.kind === "openSession") {
          openDispatched.resolve();
          await releaseOpen.promise;
          openSettled = true;
          return openedResponse(request.requestedSessionId!, backend);
        }
        if (request.kind === "closeSession") {
          if (!openSettled) throw new Error("Candidate cleanup overtook its original open execution.");
          return { kind: "sessionClosed", sessionId: request.sessionId };
        }
        return initializedResponse;
      });
      const getExtension = mockKernel(controller.kernel);
      const bridge = createKernelBridge();
      const cancellation = cancellationSource();

      const pending = bridge.request(openRequest(undefined, backend), {
        ...(abortKind === "cancellation" ? { cancellation: cancellation.token } : {}),
        timeoutMs: 30
      });
      await openDispatched.promise;
      cancellation.cancel();

      await expect(pending).resolves.toMatchObject({
        kind: "error",
        code: "kernel_open_indeterminate",
        message: expect.stringContaining(`host ${abortKind}`)
      });
      // The cleanup must not even be dispatched until the exact open has
      // settled; an early unknown_session response is not authoritative.
      expect(requests.map((request) => request.kind)).toEqual(["openSession"]);
      expect(controller.executionTokens()).toHaveLength(2);
      expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
      bridge.onIdle();
      expect(controller.statusListenerCount()).toBe(1);

      releaseOpen.resolve();
      await vi.waitFor(() => expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]));
      expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
      expect(controller.executionTokens()).toHaveLength(3);
      expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
      await vi.waitFor(() => expect(controller.statusListenerCount()).toBe(0));
      expect(getExtension).toHaveBeenCalledOnce();
    }
  );

  it("bounds an exact close without interrupting it and retires a late correlated response", async () => {
    vi.useFakeTimers();
    const closeDispatched = deferred<void>();
    const releaseClose = deferred<void>();
    const requests: OpenWranglerRequest[] = [];
    const controller = controlledFakeKernel(async (request) => {
      requests.push(request);
      if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
      if (request.kind === "closeSession") {
        closeDispatched.resolve();
        await releaseClose.promise;
        return { kind: "sessionClosed", sessionId: request.sessionId };
      }
      return initializedResponse;
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    await expect(bridge.request(openRequest("late-close"))).resolves.toMatchObject({
      kind: "sessionOpened"
    });

    const pending = bridge.request(closeRequest("late-close"), {
      timeoutMs: 30
    });
    const rejection = expect(pending).rejects.toMatchObject({
      name: "DetachedBridgeRequestError",
      reason: "timeout",
      dispatched: true
    });
    await closeDispatched.promise;
    await vi.advanceTimersByTimeAsync(30);
    await rejection;

    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(controller.executionTokens()).toHaveLength(3);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
    const detached = await pending.catch((error: unknown) => error);
    if (!(detached instanceof DetachedBridgeRequestError)) throw new Error("Expected a detached exact close.");
    let settled = false;
    const settlement = detached.settlement.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    releaseClose.resolve();
    vi.useRealTimers();
    await settlement;

    await expect(bridge.request(openRequest("late-close"))).rejects.toThrow(
      "already retired kernel session late-close"
    );
    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
  });

  it("detaches a timed-out page request without cancelling its Jupyter execution token", async () => {
    vi.useFakeTimers();
    const pageDispatched = deferred<void>();
    const releasePage = deferred<void>();
    const opened = openedResponse("safe-page-session") as Extract<OpenWranglerResponse, { kind: "sessionOpened" }>;
    const requests: OpenWranglerRequest[] = [];
    const controller = controlledFakeKernel(async (request) => {
      requests.push(request);
      if (request.kind === "openSession") return opened;
      if (request.kind === "getPage") {
        pageDispatched.resolve();
        await releasePage.promise;
        return {
          kind: "page",
          revision: 0,
          viewRequestId: request.viewRequestId,
          metadata: opened.metadata,
          page: { offset: 0, limit: request.limit, totalRows: 0, columnIds: [], rows: [] }
        };
      }
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    await expect(bridge.request(openRequest("safe-page-session"))).resolves.toMatchObject({
      kind: "sessionOpened"
    });

    const pending = bridge.request(
      {
        kind: "getPage",
        sessionId: "safe-page-session",
        revision: 0,
        viewRequestId: "timed-page",
        offset: 0,
        limit: 20,
        columnOffset: 0,
        columnLimit: 16,
        filterModel: { logic: "and", filters: [], sort: [] }
      },
      { timeoutMs: 30 }
    );
    const rejection = expect(pending).rejects.toMatchObject({
      name: "DetachedBridgeRequestError",
      reason: "timeout",
      dispatched: true
    });
    await pageDispatched.promise;
    await vi.advanceTimersByTimeAsync(30);
    await rejection;

    expect(controller.executionTokens()).toHaveLength(3);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);

    releasePage.resolve();
    vi.useRealTimers();
    await expect(bridge.request(closeRequest("safe-page-session"))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "safe-page-session"
    });
    expect(requests.map((request) => request.kind)).toEqual(["openSession", "getPage", "closeSession"]);
    expect(controller.executionTokens()).toHaveLength(4);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
  });

  it("closes both identities on the exact kernel when a wrong-id response arrives after provenance is lost", async () => {
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const openDispatched = deferred<void>();
    const releaseOpen = deferred<void>();
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel(async (request) => {
      requests.push(request);
      if (request.kind === "openSession") {
        openDispatched.resolve();
        await releaseOpen.promise;
        return openedResponse("unexpected-runtime-session");
      }
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge(document);

    const pending = bridge.request(openRequest());
    await openDispatched.promise;
    (document as unknown as { isClosed: boolean }).isClosed = true;
    setOpenNotebookDocuments(notebookDocument());
    releaseOpen.resolve();

    await expect(pending).rejects.toThrow("originated this Open Wrangler session is no longer open");

    const candidate = (requests[0] as Extract<OpenWranglerRequest, { kind: "openSession" }>).requestedSessionId;
    expect(
      new Set(
        requests
          .slice(1)
          .map((request) => (request.kind === "closeSession" ? request.sessionId : `unexpected:${request.kind}`))
      )
    ).toEqual(new Set([candidate, "unexpected-runtime-session"]));
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("closes a candidate directly on its exact kernel after a thrown transport failure", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") throw new Error("kernel transport failed");
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();

    await expect(bridge.request(openRequest())).rejects.toThrow("kernel transport failed");

    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("returns cancellation before dispatch without acquiring a kernel or creating a candidate", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();
    const cancellation = cancellationSource();
    cancellation.cancel();

    await expect(
      bridge.request(openRequest(), { cancellation: cancellation.token, timeoutMs: 60_000 })
    ).resolves.toEqual({ kind: "cancelled", targetRequestId: "session-open" });
    expect(requests).toEqual([]);
    expect(getExtension).not.toHaveBeenCalled();
  });

  it("returns ordinary cancellation when an open reporting deadline expires before kernel acquisition", async () => {
    vi.useFakeTimers();
    const getKernel = vi.fn(() => new Promise<Kernel>(() => undefined));
    vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => ({ kernels: { getKernel } })
    } as never);
    const bridge = createKernelBridge();

    const pending = bridge.request(openRequest(), { timeoutMs: 30 });
    await vi.waitFor(() => expect(getKernel).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(30);

    await expect(pending).resolves.toEqual({ kind: "cancelled", targetRequestId: "session-open" });
    expect((bridge as unknown as { sessionKernels: ReadonlyMap<string, Kernel> }).sessionKernels.size).toBe(0);
  });

  it.each(["timeout", "cancellation"] as const)(
    "joins one already-dispatched bootstrap after host %s instead of starting another kernel execution",
    async (abortKind) => {
      if (abortKind === "timeout") vi.useFakeTimers();
      const bootstrapStarted = deferred<void>();
      const releaseBootstrap = deferred<void>();
      let bootstrapExecutions = 0;
      const controller = controllableKernel((code) => {
        if (!code.includes("__ow_payload =")) {
          bootstrapExecutions += 1;
          return (async function* (): AsyncIterable<unknown> {
            bootstrapStarted.resolve(undefined);
            await releaseBootstrap.promise;
            yield* bootstrapKernelExecution(code);
          })();
        }
        return kernelExecution(code, (request) => {
          if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
          if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
          return initializedResponse;
        });
      });
      const getExtension = mockKernel(controller.kernel);
      const firstCancellation = cancellationSource();
      const secondCancellation = cancellationSource();
      const bridge = createKernelBridge();

      const first = bridge.request(openRequest("bootstrap-detached"), {
        timeoutMs: abortKind === "timeout" ? 30 : 60_000,
        ...(abortKind === "cancellation" ? { cancellation: firstCancellation.token } : {})
      });
      await bootstrapStarted.promise;
      if (abortKind === "timeout") await vi.advanceTimersByTimeAsync(30);
      else firstCancellation.cancel();
      await expect(first).resolves.toEqual({ kind: "cancelled", targetRequestId: "session-open" });

      // Coordinator release may request idleness immediately after the host
      // waiter detaches. The bridge must retain the in-flight bootstrap so a
      // fresh open joins it rather than queuing another executeCode call. A
      // second detached joiner must preserve that same generation for a third
      // request as well.
      bridge.onIdle();
      const joined = bridge.request(openRequest("bootstrap-joined"), {
        timeoutMs: abortKind === "timeout" ? 30 : 60_000,
        ...(abortKind === "cancellation" ? { cancellation: secondCancellation.token } : {})
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(bootstrapExecutions).toBe(1);
      expect(controller.executionTokens()).toHaveLength(1);
      expect(controller.executionTokens()[0]?.isCancellationRequested).toBe(false);
      if (abortKind === "timeout") await vi.advanceTimersByTimeAsync(30);
      else secondCancellation.cancel();
      await expect(joined).resolves.toEqual({ kind: "cancelled", targetRequestId: "session-open" });

      bridge.onIdle();
      const retry = bridge.request(openRequest("bootstrap-retry"), { timeoutMs: 60_000 });
      await Promise.resolve();
      await Promise.resolve();
      expect(bootstrapExecutions).toBe(1);
      expect(controller.executionTokens()).toHaveLength(1);

      releaseBootstrap.resolve(undefined);
      await expect(retry).resolves.toMatchObject({
        kind: "sessionOpened",
        metadata: { sessionId: "bootstrap-retry" }
      });
      expect(bootstrapExecutions).toBe(1);
      expect(controller.executionTokens()).toHaveLength(2);
      expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
      expect(getExtension).toHaveBeenCalledOnce();
      await expect(bridge.request(closeRequest("bootstrap-retry"))).resolves.toEqual({
        kind: "sessionClosed",
        sessionId: "bootstrap-retry"
      });
    }
  );

  it("does not retain a failed bootstrap marker while its retry acquisition is detached", async () => {
    vi.useFakeTimers();
    const hungRetryAcquisition = deferred<Kernel>();
    const failedBootstrap = controllableKernel((code) => {
      if (!code.includes("__ow_payload =")) {
        return (async function* (): AsyncIterable<unknown> {
          yield await Promise.reject(new Error("first bootstrap failed"));
        })();
      }
      return kernelExecution(code, () => initializedResponse);
    });
    const replacement = controlledFakeKernel((request) => {
      if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const retryAcquisitionStarted = deferred<void>();
    const getKernel = vi
      .fn<() => Promise<Kernel>>()
      .mockResolvedValueOnce(failedBootstrap.kernel)
      .mockImplementationOnce(() => {
        retryAcquisitionStarted.resolve(undefined);
        return hungRetryAcquisition.promise;
      })
      .mockResolvedValueOnce(replacement.kernel);
    vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => ({ kernels: { getKernel } })
    } as never);
    const bridge = createKernelBridge();

    const detached = bridge.request(openRequest("failed-bootstrap"), { timeoutMs: 30 });
    await retryAcquisitionStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    await expect(detached).resolves.toEqual({ kind: "cancelled", targetRequestId: "session-open" });

    // This mirrors coordinator release after an open that never dispatched.
    // The rejected generation must not remain in detachedKernelOperations and
    // prevent onIdle from discarding the hung retry acquisition.
    bridge.onIdle();
    const reopened = bridge.request(openRequest("replacement-after-bootstrap-failure"), {
      timeoutMs: 60_000
    });
    await expect(reopened).resolves.toMatchObject({
      kind: "sessionOpened",
      metadata: { sessionId: "replacement-after-bootstrap-failure" }
    });

    expect(getKernel).toHaveBeenCalledTimes(3);
    expect(failedBootstrap.executionTokens()).toHaveLength(1);
    expect(replacement.bootstrapExecutionCount()).toBe(1);
    expect(replacement.executionTokens()).toHaveLength(2);
    expect(
      [...failedBootstrap.executionTokens(), ...replacement.executionTokens()].every(
        (token) => !token.isCancellationRequested
      )
    ).toBe(true);
    await expect(bridge.request(closeRequest("replacement-after-bootstrap-failure"))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "replacement-after-bootstrap-failure"
    });

    hungRetryAcquisition.resolve(failedBootstrap.kernel);
    vi.useRealTimers();
  });

  it("classifies a pre-dispatch cancelled non-open request as host detachment, not transport loss", async () => {
    const kernel = fakeKernel(() => initializedResponse);
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();
    const cancellation = cancellationSource();
    cancellation.cancel();

    const outcome = await bridge
      .request(initializeRequest(), { cancellation: cancellation.token, timeoutMs: 60_000 })
      .catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(DetachedBridgeRequestError);
    expect(outcome).toMatchObject({ reason: "cancellation", dispatched: false });
    expect(getExtension).not.toHaveBeenCalled();
  });

  it("rejects a duplicate requested session identity before dispatch without replacing its kernel mapping", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();

    await expect(bridge.request(openRequest("fixed-session"))).resolves.toMatchObject({ kind: "sessionOpened" });
    await expect(bridge.request(openRequest("fixed-session"))).rejects.toThrow(
      "already has a live kernel session named fixed-session"
    );
    await expect(bridge.request(closeRequest("fixed-session"))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "fixed-session"
    });

    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("does not close an existing mapped session when a second open returns its identity", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") {
        return openedResponse(
          request.requestedSessionId === "candidate-session" ? "existing-session" : request.requestedSessionId!
        );
      }
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();

    await expect(bridge.request(openRequest("existing-session"))).resolves.toMatchObject({
      kind: "sessionOpened",
      metadata: { sessionId: "existing-session" }
    });
    await expect(bridge.request(openRequest("candidate-session"))).rejects.toThrow(
      "session identity that did not match"
    );
    await expect(bridge.request(closeRequest("existing-session"))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "existing-session"
    });

    expect(
      requests.map((request) =>
        request.kind === "openSession"
          ? `open:${request.requestedSessionId}`
          : request.kind === "closeSession"
            ? `close:${request.sessionId}`
            : request.kind
      )
    ).toEqual(["open:existing-session", "open:candidate-session", "close:candidate-session", "close:existing-session"]);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("retains exact-kernel mappings across an early onIdle for delayed terminal cleanup", async () => {
    const requests: OpenWranglerRequest[] = [];
    const controller = controlledFakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      return initializedResponse;
    });
    const getExtension = mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    const opened = await bridge.request(openRequest("delayed-close-session"));
    if (opened.kind !== "sessionOpened") throw new Error("Expected the test session to open.");
    expect(controller.statusListenerCount()).toBe(1);

    bridge.onIdle();
    bridge.onIdle();
    expect(controller.statusListenerCount()).toBe(1);
    expect(controller.statusListenerDisposalCount()).toBe(0);
    await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "delayed-close-session"
    });
    bridge.onIdle();
    expect(controller.statusListenerCount()).toBe(0);
    expect(controller.statusListenerDisposalCount()).toBe(1);

    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("retires an exact-kernel mapping when close confirms the session is already absent", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
      if (request.kind === "closeSession") {
        return {
          kind: "error",
          code: "unknown_session",
          message: `Unknown session: ${request.sessionId}`,
          recoverable: true,
          sessionId: request.sessionId
        };
      }
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();
    const opened = await bridge.request(openRequest("already-absent-session"));
    if (opened.kind !== "sessionOpened") throw new Error("Expected the test session to open.");

    await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toMatchObject({
      kind: "error",
      code: "unknown_session",
      sessionId: "already-absent-session"
    });
    await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toMatchObject({
      kind: "error",
      code: "unknown_session",
      sessionId: "already-absent-session"
    });
    await expect(bridge.request(openRequest(opened.metadata.sessionId))).rejects.toThrow(
      "already retired kernel session already-absent-session"
    );

    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("retires only the exact kernel mapping after terminal session cleanup fails", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
      if (request.kind === "closeSession") {
        return {
          kind: "error",
          code: "session_cleanup_failed",
          message: "The stopped session could not release its owned Open Wrangler frame.",
          recoverable: false,
          sessionId: request.sessionId
        };
      }
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();
    const opened = await bridge.request(openRequest("cleanup-failed-session"));
    if (opened.kind !== "sessionOpened") throw new Error("Expected the test session to open.");

    await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toMatchObject({
      kind: "error",
      code: "session_cleanup_failed",
      recoverable: false,
      sessionId: "cleanup-failed-session"
    });
    await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toMatchObject({
      kind: "error",
      code: "unknown_session",
      sessionId: "cleanup-failed-session"
    });
    await expect(bridge.request(openRequest(opened.metadata.sessionId))).rejects.toThrow(
      "already retired kernel session cleanup-failed-session"
    );

    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(getExtension).toHaveBeenCalledOnce();
  });

  it("does not retire a kernel mapping for a malformed recoverable cleanup-failure response", async () => {
    const requests: OpenWranglerRequest[] = [];
    const kernel = fakeKernel((request) => {
      requests.push(request);
      if (request.kind === "openSession") return openedResponse(request.requestedSessionId!);
      if (request.kind === "closeSession") {
        return {
          kind: "error",
          code: "session_cleanup_failed",
          message: "Malformed cleanup response that still claims recovery is possible.",
          recoverable: true,
          sessionId: request.sessionId
        };
      }
      return initializedResponse;
    });
    const getExtension = mockKernel(kernel);
    const bridge = createKernelBridge();
    const opened = await bridge.request(openRequest("malformed-cleanup-session"));
    if (opened.kind !== "sessionOpened") throw new Error("Expected the test session to open.");

    await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toMatchObject({
      kind: "error",
      code: "session_cleanup_failed",
      recoverable: true,
      sessionId: "malformed-cleanup-session"
    });
    await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toMatchObject({
      kind: "error",
      code: "session_cleanup_failed",
      recoverable: true,
      sessionId: "malformed-cleanup-session"
    });

    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession", "closeSession"]);
    expect(getExtension).toHaveBeenCalledOnce();
  });
});

describe("kernel data export publication", () => {
  it("sends only the reserved target to the kernel and reports the final destination", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openwrangler-kernel-export-"));
    try {
      const destinationPath = join(directory, "cleaned.parquet");
      await writeFile(destinationPath, "prior destination");
      let runtimeExport: Extract<OpenWranglerRequest, { kind: "exportData" }> | undefined;
      const kernel = fakeKernel(async (request) => {
        if (request.kind === "openSession") return openedResponse(request.requestedSessionId!, "pandas");
        if (request.kind === "exportData") {
          runtimeExport = request;
          await writeFile(request.path, "PAR1cleanedPAR1");
          return {
            kind: "dataExported",
            revision: request.revision,
            path: request.path,
            format: request.options.format,
            shape: { rows: 1, columns: 1 }
          };
        }
        if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
        return initializedResponse;
      });
      mockKernel(kernel);
      const bridge = createKernelBridge();
      const opened = await bridge.request(openRequest("kernel-export-session", "pandas"));
      if (opened.kind !== "sessionOpened") throw new Error("Expected the kernel session to open.");

      await expect(
        bridge.request({
          kind: "exportData",
          sessionId: opened.metadata.sessionId,
          revision: 0,
          path: destinationPath,
          options: { format: "parquet", rowAxisPolicy: "preserve" }
        })
      ).resolves.toMatchObject({ kind: "dataExported", path: destinationPath });

      expect(runtimeExport?.path).not.toBe(destinationPath);
      expect(runtimeExport?.targetIdentity).toEqual({
        device: expect.stringMatching(/^(?:0|[1-9][0-9]*)$/u),
        inode: expect.stringMatching(/^(?:0|[1-9][0-9]*)$/u)
      });
      expect(await readFile(destinationPath, "utf8")).toBe("PAR1cleanedPAR1");
      expect((await readdir(directory)).filter((entry) => entry.startsWith(".openwrangler-"))).toEqual([]);
      await expect(bridge.request(closeRequest(opened.metadata.sessionId))).resolves.toEqual({
        kind: "sessionClosed",
        sessionId: opened.metadata.sessionId
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it.each(["undoStep", "getPage"] as const)(
  "forwards confirmed %s intent in notebook envelopes while preserving direct requests",
  async (kind) => {
    const envelopes: RuntimeRequestEnvelope[] = [];
    const controller = controllableKernel((code) => {
      const payload = kernelPythonSource(code).match(/__ow_payload = __ow_base64\.b64decode\("([A-Za-z0-9+/=]+)"\)/);
      if (payload)
        envelopes.push(JSON.parse(Buffer.from(payload[1], "base64").toString("utf8")) as RuntimeRequestEnvelope);
      return kernelExecution(code, (request) =>
        request.kind === "openSession"
          ? openedResponse(request.requestedSessionId!)
          : request.kind === "undoStep" || request.kind === "getPage"
            ? {
                kind: "error",
                code: "invalid_request",
                message: "Fixed request refusal",
                recoverable: true,
                sessionId: request.sessionId,
                ...(request.kind === "getPage" ? { viewRequestId: request.viewRequestId } : {})
              }
            : initializedResponse
      );
    });
    mockKernel(controller.kernel);
    const bridge = createKernelBridge();
    try {
      await bridge.request(openRequest("confirmed-edit"));
      const request: OpenWranglerRequest = {
        ...(kind === "getPage"
          ? { kind, viewRequestId: "page-current", filterModel: { filters: [], sort: [] } }
          : { kind }),
        sessionId: "confirmed-edit",
        revision: 0,
        offset: 0,
        limit: 1,
        columnOffset: 0,
        columnLimit: 1
      };
      const confirmedView = { filterModel: { filters: [], sort: [] }, viewChangeEpoch: 7 };
      for (const options of [{}, { confirmedView }]) {
        await expect(bridge.request(request, options)).resolves.toMatchObject({
          kind: "error",
          code: "invalid_request"
        });
        const envelope = envelopes.at(-1)!;
        expect(envelope).toEqual({
          protocolVersion: 5,
          requestId: envelope.requestId,
          priority: "interactive",
          request,
          ...options
        });
      }
    } finally {
      bridge.dispose();
    }
  }
);
