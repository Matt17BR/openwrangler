import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ErrorResponse, OpenWranglerRequest, SessionBoundRequest, SessionSource } from "../shared/protocol";
import * as pythonEnvironment from "../extension/pythonEnvironment";
import { PythonBridge } from "../extension/pythonBridge";
import { requiredDependencies } from "../extension/pythonEnvironmentModel";
import {
  LifecycleChildProcess,
  ManualCancellation,
  type RawBridgeInternals,
  TEST_EXECUTABLE_IDENTITY,
  TEST_PACKAGE_ROOT_IDENTITY,
  addInactiveScopePressure,
  automaticOpenSessionRequest,
  createHarness,
  createLifecycleHarness,
  createMultiScopeHarness,
  deferred,
  initializeRequest,
  missingDependencies,
  openSessionRequest,
  openedFor,
  remoteFileSource,
  remoteSourceAt,
  resetDependencyGuardMocks,
  setWorkspaceTrust,
  testExecutableIdentity,
  testExtensionContext,
  testPackageRootIdentity,
  testPythonExecutablePath,
  testRuntimeSlot
} from "./pythonBridge.testSupport";

vi.mock("../extension/files/duckdbTableNames", () => ({ discoverDuckDBTableNames: vi.fn() }));
vi.mock("../extension/files/excelSheetNames", () => ({ discoverExcelSheetNames: vi.fn() }));

vi.mock("../extension/pythonEnvironment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../extension/pythonEnvironment")>();
  return {
    ...actual,
    probeDependencies: vi.fn(),
    resolvePythonEnvironment: vi.fn()
  };
});

vi.mock("../extension/dependencyInstaller", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../extension/dependencyInstaller")>();
  return {
    ...actual,
    startDependencyGuardStatus: vi.fn(),
    startDependencyGuardValidation: vi.fn()
  };
});

beforeEach(() => {
  resetDependencyGuardMocks();
});

describe("PythonBridge remote source gating", () => {
  const remote = (): SessionSource => ({
    kind: "file",
    label: "Remote Parquet source",
    path: "https://private.example.test/vault/orders.parquet?signature=top-secret",
    importOptions: { remoteFormat: "parquet" }
  });

  it("requires Workspace Trust and explicit opt-in before dispatching remote URLs", async () => {
    const harness = createHarness();
    setWorkspaceTrust(false);
    try {
      await expect(harness.bridge.request(openSessionRequest(remote()))).resolves.toMatchObject({
        kind: "error",
        code: "workspace_untrusted"
      });
      expect(harness.ensureProcess).not.toHaveBeenCalled();
      expect(harness.writes()).toEqual([]);

      setWorkspaceTrust(true);
      await expect(harness.bridge.request(openSessionRequest(remote()))).resolves.toMatchObject({
        kind: "error",
        code: "remote_sources_disabled"
      });
      expect(harness.ensureProcess).not.toHaveBeenCalled();
      expect(harness.writes()).toEqual([]);
    } finally {
      setWorkspaceTrust(true);
    }
  });

  it("requires Workspace Trust before previewing SQL queries", async () => {
    const harness = createHarness();
    setWorkspaceTrust(false);
    try {
      await expect(
        harness.bridge.request({
          kind: "previewStep",
          sessionId: "session",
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
        message: "Trust this workspace before running a SQL query."
      });
      expect(harness.ensureProcess).not.toHaveBeenCalled();
      expect(harness.writes()).toEqual([]);
    } finally {
      setWorkspaceTrust(true);
    }
  });
});

describe("PythonBridge cancellation", () => {
  it("does not start the runtime when cancellation arrives during request preparation", async () => {
    const prepared = deferred<OpenWranglerRequest | ErrorResponse>();
    const token = new ManualCancellation();
    const harness = createHarness(() => prepared.promise);

    const response = harness.bridge.request(initializeRequest, { cancellation: token, timeoutMs: 5_000 });
    token.cancel();
    prepared.resolve(initializeRequest);

    await expect(response).resolves.toEqual({ kind: "cancelled", targetRequestId: "not-started" });
    expect(harness.ensureProcess).not.toHaveBeenCalled();
    expect(harness.writes()).toEqual([]);
  });

  it("retries one transient runtime-selection change before an open-session request is dispatched", async () => {
    const request = automaticOpenSessionRequest({ ...remoteFileSource(), importOptions: { encoding: "utf-16le" } });
    const preparedRequest = { ...request, backend: "pandas" as const };
    const prepare = vi
      .fn<(request: OpenWranglerRequest) => Promise<OpenWranglerRequest | ErrorResponse>>()
      .mockRejectedValueOnce(new pythonEnvironment.PythonEnvironmentResolutionSupersededError())
      .mockResolvedValueOnce(preparedRequest);
    const harness = createHarness(prepare);

    const response = harness.bridge.request(request);
    await harness.waitForWrites(1);

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(harness.ensureProcess).toHaveBeenCalledOnce();
    const dispatched = harness.writes()[0]!;
    const opened = openedFor(preparedRequest, "session");
    opened.metadata.rowAxis = { kind: "positional", levelNames: [] };
    harness.respond(dispatched.requestId, opened);
    await expect(response).resolves.toMatchObject({ kind: "sessionOpened" });
    expect(harness.writes()).toHaveLength(1);
    expect(dispatched.request).toEqual(preparedRequest);
  });

  it("bounds pre-dispatch open-session recovery to one retry when runtime selection keeps changing", async () => {
    const request = openSessionRequest(remoteFileSource());
    const prepare = vi.fn(async () => {
      throw new pythonEnvironment.PythonEnvironmentResolutionSupersededError();
    });
    const harness = createHarness(prepare);

    await expect(harness.bridge.request(request)).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed",
      recoverable: true
    });

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(harness.ensureProcess).not.toHaveBeenCalled();
    expect(harness.writes()).toEqual([]);
  });

  it("never retries a runtime-selection error returned after the open-session request was dispatched", async () => {
    const request = openSessionRequest(remoteFileSource());
    const prepare = vi.fn(async () => request);
    const harness = createHarness(prepare);

    const response = harness.bridge.request(request);
    await harness.waitForWrites(1);
    const dispatched = harness.writes()[0]!;
    harness.respond(dispatched.requestId, {
      kind: "error",
      code: "runtime_selection_changed",
      message: "The runtime changed after dispatch.",
      recoverable: true
    });

    await expect(response).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(harness.writes()).toHaveLength(1);
  });

  it("aborts an unresolved scope selection and returns the existing not-started cancellation", async () => {
    const token = new ManualCancellation();
    const source = remoteSourceAt("/resolution/cancelled.csv");
    vi.mocked(pythonEnvironment.resolvePythonEnvironment)
      .mockReset()
      .mockImplementation(
        (_context, _resource, _broker, control) =>
          new Promise<pythonEnvironment.PythonEnvironment>((_resolve, reject) => {
            control?.signal?.addEventListener("abort", () => reject(control.signal?.reason), { once: true });
          })
      );
    const bridge = new PythonBridge(testExtensionContext());
    const raw = bridge as unknown as RawBridgeInternals;

    const response = bridge.request(openSessionRequest(source), { cancellation: token });
    await vi.waitFor(() => expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce());
    const selection = raw.environmentSelections.get(source.uri!);
    expect(selection?.resolvedEnvironment).toBeUndefined();

    token.cancel();

    await expect(response).resolves.toEqual({ kind: "cancelled", targetRequestId: "not-started" });
    expect(selection?.resolutionController.signal.reason).toBeInstanceOf(
      pythonEnvironment.PythonEnvironmentResolutionCancelledError
    );
    await vi.waitFor(() => expect(raw.environmentSelections.has(source.uri!)).toBe(false));
    await bridge.shutdown();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
  });

  it("fails same-scope joiners stale when one caller cancels the shared unresolved selection", async () => {
    const cancellingToken = new ManualCancellation();
    const joinedToken = new ManualCancellation();
    const source = remoteSourceAt("/resolution/joined.csv");
    vi.mocked(pythonEnvironment.resolvePythonEnvironment)
      .mockReset()
      .mockImplementation(
        (_context, _resource, _broker, control) =>
          new Promise<pythonEnvironment.PythonEnvironment>((_resolve, reject) => {
            control?.signal?.addEventListener("abort", () => reject(control.signal?.reason), { once: true });
          })
      );
    const bridge = new PythonBridge(testExtensionContext());

    const cancelling = bridge.request(openSessionRequest(source), { cancellation: cancellingToken });
    const joined = bridge.request(openSessionRequest(source), { cancellation: joinedToken });
    await vi.waitFor(() => expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce());

    cancellingToken.cancel();

    await expect(cancelling).resolves.toEqual({ kind: "cancelled", targetRequestId: "not-started" });
    await expect(joined).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed",
      recoverable: true
    });
    expect(joinedToken.isCancellationRequested).toBe(false);
    await bridge.shutdown();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
  });

  it("does not abort or evict a confirmed environment when cancellation arrives later", async () => {
    const token = new ManualCancellation();
    const subscribe = vi.spyOn(token, "onCancellationRequested");
    const source = remoteSourceAt("/resolution/confirmed.csv");
    const probeStarted = deferred<void>();
    const probe = deferred<{ missing: string[] }>();
    const confirmedEnvironment: pythonEnvironment.PythonEnvironment = {
      executable: testPythonExecutablePath("/env/bin/python"),
      executableIdentity: TEST_EXECUTABLE_IDENTITY,
      packageRoot: "/env",
      packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
      version: "3.12.4",
      source: "configuration"
    };
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset().mockResolvedValue(confirmedEnvironment);
    vi.mocked(pythonEnvironment.probeDependencies)
      .mockReset()
      .mockImplementationOnce(() => {
        probeStarted.resolve();
        return probe.promise;
      })
      .mockResolvedValue({
        missing: requiredDependencies("pandas", source).map((dependency) => dependency.installSpec)
      });
    const bridge = new PythonBridge(testExtensionContext());
    const generation = bridge.runtimeGeneration;
    try {
      const opening = bridge.request(openSessionRequest(source), { cancellation: token });
      await probeStarted.promise;
      const signal = vi.mocked(pythonEnvironment.resolvePythonEnvironment).mock.calls[0]?.[3]?.signal;
      expect(signal).toBeDefined();
      expect(signal?.aborted).toBe(false);
      expect(subscribe).toHaveBeenCalledOnce();
      expect(token.dispose).not.toHaveBeenCalled();

      token.cancel();
      const remainedUnaborted = signal?.aborted === false;
      probe.resolve({ missing: [] });
      await expect(opening).resolves.toEqual({ kind: "cancelled", targetRequestId: "not-started" });
      expect(token.dispose).toHaveBeenCalledOnce();
      expect(bridge.runtimeRunning).toBe(false);
      expect(bridge.runtimeGeneration).toBe(generation);

      await expect(bridge.request({ ...openSessionRequest(source), backend: "pandas" })).resolves.toMatchObject({
        kind: "error",
        code: "missing_dependencies"
      });
      expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce();
      expect(remainedUnaborted).toBe(true);
    } finally {
      probe.resolve({ missing: [] });
      await bridge.shutdown();
      subscribe.mockRestore();
      vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
      vi.mocked(pythonEnvironment.probeDependencies).mockReset();
    }
  });

  it.each<SessionBoundRequest>([
    {
      kind: "closeSession",
      sessionId: "missing-close-session",
      revision: 0
    },
    {
      kind: "getSummary",
      sessionId: "missing-summary-session",
      revision: 3,
      viewRequestId: "summary-without-owner",
      filterModel: { filters: [], sort: [] }
    }
  ])("rejects an unowned session-bound request $kind without preparing a runtime", async (request) => {
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockClear();
    vi.mocked(pythonEnvironment.probeDependencies).mockClear();
    const bridge = new PythonBridge(testExtensionContext());
    const generation = bridge.runtimeGeneration;
    try {
      await expect(bridge.request(request)).resolves.toMatchObject({
        kind: "error",
        code: "unknown_session",
        message: expect.stringContaining(request.sessionId),
        sessionId: request.sessionId
      });
      expect(pythonEnvironment.resolvePythonEnvironment).not.toHaveBeenCalled();
      expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
      expect(bridge.runtimeRunning).toBe(false);
      expect(bridge.runtimeGeneration).toBe(generation);
    } finally {
      await bridge.shutdown();
    }
  });

  it("rejects an unowned cancellation request without preparing a runtime", async () => {
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockClear();
    vi.mocked(pythonEnvironment.probeDependencies).mockClear();
    const bridge = new PythonBridge(testExtensionContext());
    const generation = bridge.runtimeGeneration;
    try {
      await expect(
        bridge.request({ kind: "cancelRequest", targetRequestId: "missing-request" })
      ).resolves.toMatchObject({
        kind: "error",
        code: "cancellation_unavailable",
        message: expect.stringContaining("missing-request")
      });
      expect(pythonEnvironment.resolvePythonEnvironment).not.toHaveBeenCalled();
      expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
      expect(bridge.runtimeRunning).toBe(false);
      expect(bridge.runtimeGeneration).toBe(generation);
    } finally {
      await bridge.shutdown();
    }
  });

  it("rejects a file request when selection changes after preparation resolves but before dispatch", async () => {
    const request = openSessionRequest(remoteFileSource());
    const prepared = deferred<OpenWranglerRequest | ErrorResponse>();
    const harness = createHarness(() => prepared.promise);

    const response = harness.bridge.request(request);
    harness.advanceSelectionEpoch();
    prepared.resolve(request);

    await expect(response).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(harness.ensureProcess).not.toHaveBeenCalled();
  });

  it("rejects a file request when selection changes while process acquisition is pending", async () => {
    const request = openSessionRequest(remoteFileSource());
    const processReady = deferred<ChildProcessWithoutNullStreams>();
    const harness = createHarness();
    harness.ensureProcess.mockReturnValue(processReady.promise);

    const response = harness.bridge.request(request);
    await vi.waitFor(() => expect(harness.ensureProcess).toHaveBeenCalledOnce());
    harness.advanceSelectionEpoch();
    processReady.resolve({} as ChildProcessWithoutNullStreams);

    await expect(response).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(harness.writes()).toEqual([]);
  });
});

describe("PythonBridge transport validation and timeout isolation", () => {
  it("uses the dedicated configured deadline for a cold session open", async () => {
    vi.useFakeTimers();
    const configuration = vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: <T>(key: string, fallback: T): T =>
        (key === "sessionOpenTimeoutMs" ? 1_000 : key === "requestTimeoutMs" ? 5_000 : fallback) as T
    } as vscode.WorkspaceConfiguration);
    try {
      const harness = createHarness();
      const response = harness.bridge.request(openSessionRequest(remoteFileSource()));
      const settled = vi.fn();
      void response.then(settled, settled);
      const outcome = response.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.writes()[0]?.request.kind).toBe("openSession");
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).not.toHaveBeenCalled();
      expect(harness.restart).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("openSession timed out after 1000 ms");
      expect(harness.restart).toHaveBeenCalledOnce();
    } finally {
      configuration.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("PythonBridge process-slot routing", () => {
  it("retains Redo correlation when cancelled before finding its process", async () => {
    const harness = createMultiScopeHarness();
    const cancellation = new ManualCancellation();
    cancellation.cancel();
    await expect(
      harness.bridge.request(
        {
          kind: "redoStep",
          sessionId: "redo-session",
          revision: 0,
          viewRequestId: "early-cancel",
          offset: 0,
          limit: 25,
          columnOffset: 0,
          columnLimit: 16
        },
        { cancellation }
      )
    ).resolves.toEqual({
      kind: "cancelled",
      targetRequestId: "not-started",
      viewRequestId: "early-cancel"
    });
    expect(harness.writes("first")).toEqual([]);
    expect(harness.writes("second")).toEqual([]);
    expect(harness.restartRuntime).not.toHaveBeenCalled();
  });

  it.each(["trust", "cancellation"] as const)(
    "refuses Redo after an owned process wait encounters %s and releases its request lease",
    async (reason) => {
      setWorkspaceTrust(true);
      const harness = createMultiScopeHarness();
      const open = { ...openSessionRequest(remoteSourceAt("/first/data.csv")), requestedSessionId: "redo-session" };
      const opening = harness.bridge.request(open);
      await harness.waitForWrites("first", 1);
      harness.respond("first", harness.writes("first")[0].requestId, openedFor(open, "redo-session"));
      await opening;
      const processReady = deferred<ChildProcessWithoutNullStreams>();
      harness.runtimes.first.process = undefined;
      harness.runtimes.first.processStart = processReady.promise;
      const leaseBefore = harness.runtimes.first.leaseCount;
      const cancellation = new ManualCancellation();
      const redo = harness.bridge.request(
        {
          kind: "redoStep",
          sessionId: "redo-session",
          revision: 0,
          viewRequestId: "process-trust",
          offset: 0,
          limit: 25,
          columnOffset: 0,
          columnLimit: 16
        },
        { cancellation }
      );
      try {
        expect(harness.runtimes.first.leaseCount).toBe(leaseBefore + 1);
        if (reason === "trust") setWorkspaceTrust(false);
        else cancellation.cancel();
        processReady.resolve(harness.processes.first);
        await expect(redo).resolves.toMatchObject(
          reason === "trust"
            ? {
                kind: "error",
                code: "workspace_untrusted",
                sessionId: "redo-session",
                viewRequestId: "process-trust"
              }
            : { kind: "cancelled", targetRequestId: "not-started", viewRequestId: "process-trust" }
        );
        expect(harness.writes("first")).toHaveLength(1);
        expect(harness.runtimes.first.pendingIds.size).toBe(0);
        expect(harness.runtimes.first.leaseCount).toBe(leaseBefore);
        expect(harness.sessionOwnership.confirmedOwner("redo-session")).toBe(harness.runtimes.first);
        expect(harness.restartRuntime).not.toHaveBeenCalled();
      } finally {
        setWorkspaceTrust(true);
        processReady.resolve(harness.processes.first);
        harness.runtimes.first.processStart = undefined;
        harness.runtimes.first.process = harness.processes.first;
      }
    }
  );

  it("keeps independent workspace sessions on their owning process even with the same interpreter", async () => {
    const harness = createMultiScopeHarness();
    const firstRequest = {
      ...openSessionRequest(remoteSourceAt("/first/data.csv")),
      requestedSessionId: "first-session"
    };
    const secondRequest = {
      ...openSessionRequest(remoteSourceAt("/second/data.csv")),
      requestedSessionId: "second-session"
    };

    const firstOpen = harness.bridge.request(firstRequest);
    const secondOpen = harness.bridge.request(secondRequest);
    await harness.waitForWrites("first", 1);
    await harness.waitForWrites("second", 1);
    expect(harness.sessionOwnership.confirmedOwner("first-session")).toBeUndefined();
    expect(harness.bridge.captureFileSessionOwner("first-session")).toBeUndefined();
    expect(harness.bridge.captureFileSessionOwner("missing-session")).toBeUndefined();
    expect(harness.sessionOwnership.provisionalClaim("first-session")?.runtime).toBe(harness.runtimes.first);
    harness.respond("first", harness.writes("first")[0].requestId, openedFor(firstRequest, "first-session"));
    harness.respond("second", harness.writes("second")[0].requestId, openedFor(secondRequest, "second-session"));
    await expect(firstOpen).resolves.toMatchObject({ kind: "sessionOpened" });
    await expect(secondOpen).resolves.toMatchObject({ kind: "sessionOpened" });
    expect(harness.sessionOwnership.provisionalClaim("first-session")).toBeUndefined();
    expect(harness.sessionOwnership.confirmedOwner("first-session")).toBe(harness.runtimes.first);

    const closeFirst = harness.bridge.request({
      kind: "closeSession",
      sessionId: "first-session",
      revision: 0
    });
    await harness.waitForWrites("first", 2);
    expect(harness.writes("second")).toHaveLength(1);
    harness.respond("first", harness.writes("first")[1].requestId, {
      kind: "sessionClosed",
      sessionId: "first-session"
    });
    await expect(closeFirst).resolves.toEqual({ kind: "sessionClosed", sessionId: "first-session" });

    expect(harness.stopRuntime).toHaveBeenCalledOnce();
    expect(harness.stopRuntime).toHaveBeenCalledWith(
      harness.runtimes.first,
      "Open Wrangler runtime stopped after its last session closed."
    );
    expect(harness.runtimes.second.process).toBe(harness.processes.second);
    expect(harness.sessionOwnership.confirmedOwner("second-session")).toBe(harness.runtimes.second);
  });

  it("routes cancellation to the process that owns the pending request", async () => {
    const harness = createMultiScopeHarness();
    const token = new ManualCancellation();
    const request = {
      ...openSessionRequest(remoteSourceAt("/first/data.csv")),
      requestedSessionId: "first-candidate"
    };
    const response = harness.bridge.request(request, { cancellation: token, timeoutMs: 5_000 });
    await harness.waitForWrites("first", 1);

    token.cancel();
    await harness.waitForWrites("first", 2);
    expect(harness.writes("second")).toEqual([]);
    const original = harness.writes("first")[0];
    const cancellation = harness.writes("first")[1];
    expect(cancellation.request).toEqual({ kind: "cancelRequest", targetRequestId: original.requestId });

    harness.respond("first", cancellation.requestId, {
      kind: "cancelled",
      targetRequestId: original.requestId
    });
    harness.respond("first", original.requestId, {
      kind: "cancelled",
      targetRequestId: original.requestId
    });
    await expect(response).resolves.toEqual({ kind: "cancelled", targetRequestId: original.requestId });
    expect(harness.sessionOwnership.confirmedOwner("first-candidate")).toBeUndefined();
  });

  it("does not route ordinary session queries through an unconfirmed candidate reservation", async () => {
    const harness = createMultiScopeHarness();
    const request = {
      ...openSessionRequest(remoteSourceAt("/first/data.csv")),
      requestedSessionId: "pending-candidate"
    };
    const opening = harness.bridge.request(request);
    await harness.waitForWrites("first", 1);

    await expect(
      harness.bridge.request({
        kind: "getSummary",
        sessionId: "pending-candidate",
        revision: 0,
        viewRequestId: "pending-query",
        filterModel: { filters: [], sort: [] }
      })
    ).resolves.toMatchObject({
      kind: "error",
      code: "unknown_session",
      sessionId: "pending-candidate"
    });
    expect(harness.writes("first")).toHaveLength(1);

    const closing = harness.bridge.request({
      kind: "closeSession",
      sessionId: "pending-candidate",
      revision: 0
    });
    await harness.waitForWrites("first", 2);
    expect(harness.sessionOwnership.provisionalClaim("pending-candidate")?.state).toBe("closing");
    harness.respond("first", harness.writes("first")[1].requestId, {
      kind: "error",
      code: "engine_error",
      message: "Cleanup did not confirm absence.",
      recoverable: true,
      sessionId: "pending-candidate"
    });
    await expect(closing).resolves.toMatchObject({ kind: "error", code: "engine_error" });

    harness.respond("first", harness.writes("first")[0].requestId, openedFor(request, "pending-candidate"));
    await expect(opening).resolves.toMatchObject({
      kind: "error",
      code: "invalid_runtime_response",
      sessionId: "pending-candidate"
    });
    expect(harness.restartRuntime).toHaveBeenCalledWith(
      harness.runtimes.first,
      expect.stringContaining("reservation ended")
    );
  });

  it("forces a targeted restart when an open timeout explicitly suppresses generic restart", async () => {
    vi.useFakeTimers();
    try {
      const harness = createMultiScopeHarness();
      const request = {
        ...openSessionRequest(remoteSourceAt("/first/data.csv")),
        requestedSessionId: "timeout-candidate"
      };
      const opening = harness.bridge.request(request, {
        timeoutMs: 10,
        restartRuntimeOnTimeout: false
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.sessionOwnership.provisionalClaim("timeout-candidate")).toBeDefined();

      const rejection = expect(opening).rejects.toThrow("timed out after 10 ms");
      await vi.advanceTimersByTimeAsync(10);
      await rejection;
      expect(harness.sessionOwnership.provisionalClaim("timeout-candidate")).toBeUndefined();
      expect(harness.sessionOwnership.confirmedOwner("timeout-candidate")).toBeUndefined();
      expect(harness.restartRuntime).toHaveBeenCalledOnce();
      expect(harness.restartRuntime).toHaveBeenCalledWith(harness.runtimes.first, expect.stringContaining("timed out"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts only the timed-out process slot", async () => {
    vi.useFakeTimers();
    try {
      const harness = createMultiScopeHarness();
      const firstRequest = openSessionRequest(remoteSourceAt("/first/data.csv"));
      const secondRequest = openSessionRequest(remoteSourceAt("/second/data.csv"));
      const firstOpen = harness.bridge.request(firstRequest, { timeoutMs: 10 });
      const secondOpen = harness.bridge.request(secondRequest, { timeoutMs: 5_000 });
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.writes("first")).toHaveLength(1);
      expect(harness.writes("second")).toHaveLength(1);
      harness.respond("second", harness.writes("second")[0].requestId, openedFor(secondRequest, "second-session"));
      await expect(secondOpen).resolves.toMatchObject({ kind: "sessionOpened" });

      const rejection = expect(firstOpen).rejects.toThrow("timed out after 10 ms");
      await vi.advanceTimersByTimeAsync(10);
      await rejection;
      expect(harness.restartRuntime).toHaveBeenCalledOnce();
      expect(harness.restartRuntime).toHaveBeenCalledWith(harness.runtimes.first, expect.stringContaining("timed out"));
      expect(harness.runtimes.second.process).toBe(harness.processes.second);
      expect(harness.sessionOwnership.confirmedOwner("second-session")).toBe(harness.runtimes.second);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PythonBridge process lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
  });

  it("reports the runtime as running until graceful shutdown confirms process exit", async () => {
    const { bridge, internals, process } = createLifecycleHarness();

    expect(bridge.runtimeRunning).toBe(true);
    bridge.onIdle();

    expect(process.stdin.end).toHaveBeenCalledOnce();
    expect(bridge.runtimeRunning).toBe(true);
    const stopping = internals.processStop;
    expect(stopping).toBeDefined();

    process.emit("exit", 0, null);
    await expect(stopping).resolves.toBeUndefined();
    await Promise.resolve();
    expect(bridge.runtimeRunning).toBe(false);
  });

  it("joins terminal shutdown until the exact process exits and disposes owned resources once", async () => {
    const { bridge, internals, process, configurationSubscription, output } = createLifecycleHarness();

    const first = bridge.shutdown();
    const second = bridge.shutdown();

    expect(second).toBe(first);
    expect(internals.disposed).toBe(true);
    expect(process.stdin.end).toHaveBeenCalledOnce();
    expect(configurationSubscription.dispose).toHaveBeenCalledOnce();
    expect(output.dispose).not.toHaveBeenCalled();

    process.emit("exit", 0, null);
    await expect(first).resolves.toBeUndefined();
    expect(output.dispose).toHaveBeenCalledOnce();

    bridge.dispose();
    await expect(bridge.shutdown()).resolves.toBeUndefined();
    expect(configurationSubscription.dispose).toHaveBeenCalledOnce();
    expect(output.dispose).toHaveBeenCalledOnce();
  });

  it("still stops the child and disposes output when configuration-listener disposal fails", async () => {
    const { bridge, process, configurationSubscription, output } = createLifecycleHarness();
    const listenerFailure = new Error("configuration listener disposal failed");
    configurationSubscription.dispose.mockImplementation(() => {
      throw listenerFailure;
    });

    const shutdown = bridge.shutdown();
    expect(process.stdin.end).toHaveBeenCalledOnce();
    expect(output.dispose).not.toHaveBeenCalled();

    process.emit("exit", 0, null);
    await expect(shutdown).rejects.toBe(listenerFailure);
    expect(output.dispose).toHaveBeenCalledOnce();
  });

  it("still stops the child when the shutdown diagnostic channel is unavailable", async () => {
    const { bridge, process, output } = createLifecycleHarness();
    output.appendLine.mockImplementationOnce(() => {
      throw new Error("diagnostic channel unavailable");
    });

    const shutdown = bridge.shutdown();
    expect(process.stdin.end).toHaveBeenCalledOnce();

    process.emit("exit", 0, null);
    await expect(shutdown).resolves.toBeUndefined();
    expect(output.dispose).toHaveBeenCalledOnce();
  });

  it("retains process-stop and output-disposal failures in cleanup order", async () => {
    vi.useFakeTimers();
    const { bridge, process, output } = createLifecycleHarness();
    const outputFailure = new Error("output disposal failed");
    output.dispose.mockImplementation(() => {
      throw outputFailure;
    });

    const shutdown = bridge.shutdown();
    const rejected = shutdown.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_000);
    const error = await rejected;

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as AggregateError).errors[0]).toMatchObject({
      message: expect.stringContaining("could not confirm that its Python runtime exited")
    });
    expect((error as AggregateError).errors[1]).toBe(outputFailure);
    expect(process.kill).toHaveBeenCalledOnce();

    process.emit("exit", null, "SIGKILL");
  });

  it("awaits every process slot and preserves shutdown failures in stable slot order", async () => {
    vi.useFakeTimers();
    const { bridge, internals, process: first } = createLifecycleHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const second = new LifecycleChildProcess();
    first.kill.mockReturnValue(false);
    second.kill.mockImplementation(() => {
      throw new Error("second slot termination failed");
    });
    const secondRuntime = testRuntimeSlot(
      "second-scope",
      second as unknown as ChildProcessWithoutNullStreams,
      internals.runtime.processSelection
    );
    raw.runtimeSlots.set(secondRuntime.key, secondRuntime);

    const shutdown = bridge.shutdown();
    const rejected = shutdown.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_000);
    const error = await rejected;

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as AggregateError).errors[0]).toMatchObject({
      message: expect.stringContaining("operating system did not accept the termination signal")
    });
    expect((error as AggregateError).errors[1]).toMatchObject({
      message: expect.stringContaining("second slot termination failed")
    });
    first.emit("exit", null, "SIGKILL");
    second.emit("exit", null, "SIGKILL");
  });

  it("surfaces missing exit confirmation through awaited shutdown while synchronous dispose observes it", async () => {
    vi.useFakeTimers();
    const { bridge, process, configurationSubscription, output } = createLifecycleHarness();

    const shutdown = bridge.shutdown();
    bridge.dispose();
    const rejection = expect(shutdown).rejects.toThrow("could not confirm that its Python runtime exited");

    await vi.advanceTimersByTimeAsync(4_000);
    await rejection;
    expect(process.kill).toHaveBeenCalledOnce();
    expect(configurationSubscription.dispose).toHaveBeenCalledOnce();
    expect(output.dispose).toHaveBeenCalledOnce();
    expect(bridge.shutdown()).toBe(shutdown);

    process.emit("exit", null, "SIGKILL");
  });

  it("does not start a replacement until the preceding shutdown settles", async () => {
    const { bridge, internals, process } = createLifecycleHarness();
    bridge.onIdle();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockClear();

    const starting = internals.ensureProcess(initializeRequest);
    await Promise.resolve();
    expect(internals.spawnProcess).not.toHaveBeenCalled();

    bridge.restart();
    process.emit("exit", 0, null);
    await expect(starting).rejects.toThrow("runtime start was cancelled");
    expect(internals.spawnProcess).not.toHaveBeenCalled();
  });

  it("fails closed instead of spawning after forced shutdown lacks exit confirmation", async () => {
    vi.useFakeTimers();
    const { bridge, internals, process } = createLifecycleHarness();
    const raw = bridge as unknown as RawBridgeInternals;

    bridge.onIdle();
    const stopping = internals.processStop;
    expect(stopping).toBeDefined();
    addInactiveScopePressure(raw, 160, "failed-stop-pressure");
    expect(raw.runtimeSlots.get(internals.runtime.key)).toBe(internals.runtime);
    expect(internals.runtime.leaseCount).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(4_000);
    const stopFailure = await stopping!.catch((error: unknown) => error);
    expect(stopFailure).toMatchObject({
      message: expect.stringContaining("could not confirm that its Python runtime exited")
    });
    expect(process.kill).toHaveBeenCalledOnce();
    expect(bridge.runtimeRunning).toBe(true);
    expect(raw.runtimeSlots.get(internals.runtime.key)).toBe(internals.runtime);
    expect(internals.runtime.stoppingProcesses.has(process as unknown as ChildProcessWithoutNullStreams)).toBe(true);
    await expect(internals.ensureProcess(initializeRequest)).rejects.toThrow(
      "could not confirm shutdown of its previous Python runtime"
    );
    expect(internals.spawnProcess).not.toHaveBeenCalled();
    expect(raw.runtimeSlots.get(internals.runtime.key)).toBe(internals.runtime);

    const shutdown = bridge.shutdown();
    await expect(shutdown).rejects.toBe(stopFailure);
    expect(raw.runtimeSlots.get(internals.runtime.key)).toBe(internals.runtime);
    expect(bridge.runtimeRunning).toBe(true);

    process.emit("exit", null, "SIGKILL");
    await Promise.resolve();
    expect(bridge.runtimeRunning).toBe(false);
  });

  it("releases an overlapping rejected stop barrier after every exact child later exits", async () => {
    vi.useFakeTimers();
    const { bridge, internals, process: first } = createLifecycleHarness();
    const second = new LifecycleChildProcess();
    internals.process = undefined;

    internals.trackProcessStop(first as unknown as ChildProcessWithoutNullStreams, 0);
    await vi.advanceTimersByTimeAsync(1_000);
    internals.trackProcessStop(second as unknown as ChildProcessWithoutNullStreams, 0);
    const overlappingStop = internals.processStop;
    expect(overlappingStop).toBeDefined();
    let stopSettled = false;
    void overlappingStop?.then(
      () => {
        stopSettled = true;
      },
      () => {
        stopSettled = true;
      }
    );
    const rejection = expect(overlappingStop).rejects.toThrow("could not confirm that its Python runtime exited");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopSettled).toBe(false);
    expect(bridge.runtimeRunning).toBe(true);

    second.emit("exit", null, "SIGKILL");
    await rejection;
    expect(stopSettled).toBe(true);
    expect(bridge.runtimeRunning).toBe(true);

    first.emit("exit", null, "SIGKILL");
    await Promise.resolve();
    expect(internals.processStop).toBeUndefined();
    expect(bridge.runtimeRunning).toBe(false);
  });

  it("waits for and preserves every overlapping bounded stop failure in order", async () => {
    vi.useFakeTimers();
    const { bridge, internals, process: first } = createLifecycleHarness();
    const second = new LifecycleChildProcess();
    first.kill.mockReturnValue(false);
    second.kill.mockImplementation(() => {
      throw new Error("second child termination threw");
    });
    internals.process = undefined;

    internals.trackProcessStop(first as unknown as ChildProcessWithoutNullStreams, 0);
    internals.trackProcessStop(second as unknown as ChildProcessWithoutNullStreams, 0);
    const overlappingStop = internals.processStop;
    expect(overlappingStop).toBeDefined();
    const rejected = overlappingStop?.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(2_000);
    const error = await rejected;
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as AggregateError).errors[0]).toMatchObject({
      message: expect.stringContaining("operating system did not accept the termination signal")
    });
    expect((error as AggregateError).errors[1]).toMatchObject({
      message: expect.stringContaining("second child termination threw")
    });
    expect(bridge.runtimeRunning).toBe(true);

    first.emit("exit", null, "SIGKILL");
    second.emit("exit", null, "SIGKILL");
    await Promise.resolve();
    expect(internals.processStop).toBeUndefined();
    expect(bridge.runtimeRunning).toBe(false);
  });

  it("releases a pre-exited overlapping child independently of an earlier failed stop", async () => {
    vi.useFakeTimers();
    const { bridge, internals, process: first } = createLifecycleHarness();
    const alreadyExited = new LifecycleChildProcess();
    alreadyExited.exitCode = 0;
    internals.process = undefined;

    internals.trackProcessStop(first as unknown as ChildProcessWithoutNullStreams, 0);
    internals.trackProcessStop(alreadyExited as unknown as ChildProcessWithoutNullStreams, 0);
    const overlappingStop = internals.processStop;
    expect(overlappingStop).toBeDefined();
    const rejection = expect(overlappingStop).rejects.toThrow("could not confirm that its Python runtime exited");

    await vi.advanceTimersByTimeAsync(2_000);
    await rejection;
    expect(bridge.runtimeRunning).toBe(true);

    first.emit("exit", null, "SIGKILL");
    await Promise.resolve();
    expect(internals.processStop).toBeUndefined();
    expect(bridge.runtimeRunning).toBe(false);
  });

  it("forces restart termination immediately but retains ownership until exit", async () => {
    vi.useFakeTimers();
    const { bridge, internals, process } = createLifecycleHarness();

    bridge.restart("Acceptance restart.");

    expect(process.kill).toHaveBeenCalledOnce();
    expect(process.kill).toHaveBeenCalledWith("SIGKILL");
    expect(bridge.runtimeRunning).toBe(true);
    const stopping = internals.processStop;
    expect(stopping).toBeDefined();
    process.emit("exit", null, "SIGTERM");
    await expect(stopping).resolves.toBeUndefined();
    await Promise.resolve();
    expect(bridge.runtimeRunning).toBe(false);
  });

  it("spawns one replacement only after restart observes the prior process exit", async () => {
    const { bridge, internals, process } = createLifecycleHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const request = openSessionRequest(remoteFileSource());
    raw.sessionOwnership.finalizeResponse(
      { requestId: "initial-open", request, runtime: internals.runtime },
      openedFor(request, "retained-session")
    );
    const owner = bridge.captureFileSessionOwner("retained-session");
    expect(owner?.()).toBe(true);
    const replacement = new LifecycleChildProcess();
    internals.spawnProcess.mockReturnValue(replacement as unknown as ChildProcessWithoutNullStreams);
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      executable: testPythonExecutablePath("/env/bin/python"),
      executableIdentity: TEST_EXECUTABLE_IDENTITY,
      packageRoot: "/env",
      packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
      version: "3.12.4",
      source: "configuration"
    });

    bridge.restart("Acceptance restart.");
    expect(owner?.()).toBe(false);
    expect(bridge.captureFileSessionOwner("retained-session")).toBeUndefined();
    const starting = internals.ensureProcess(initializeRequest);
    await Promise.resolve();
    await Promise.resolve();
    expect(internals.spawnProcess).not.toHaveBeenCalled();

    process.emit("exit", null, "SIGKILL");
    await expect(starting).resolves.toBe(replacement);
    expect(internals.spawnProcess).toHaveBeenCalledOnce();
    const [executable, args, options] = internals.spawnProcess.mock.calls[0] ?? [];
    expect(executable).toBe(testPythonExecutablePath("/env/bin/python"));
    expect(args).toEqual(["-s", "-m", "openwrangler_runtime.server"]);
    expect(options).toMatchObject({
      cwd: "/extension",
      shell: false,
      windowsHide: true,
      env: expect.objectContaining({
        PYTHONNOUSERSITE: "1",
        PYTHONPATH: join("/extension", "python"),
        PYTHONSAFEPATH: "1"
      })
    });

    raw.sessionOwnership.finalizeResponse(
      { requestId: "replacement-open", request, runtime: internals.runtime },
      openedFor(request, "retained-session")
    );
    const replacementOwner = bridge.captureFileSessionOwner("retained-session");
    expect(replacementOwner?.()).toBe(true);
    expect(owner?.()).toBe(false);

    replacement.emit("exit", 1, null);
    expect(replacementOwner?.()).toBe(false);
    expect(owner?.()).toBe(false);
    expect(bridge.captureFileSessionOwner("retained-session")).toBeUndefined();
    expect(internals.process).toBeUndefined();
  });

  it("rejects an unpinned runtime executable before spawning", async () => {
    const { internals } = createLifecycleHarness();
    internals.process = undefined;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      executable: process.platform === "win32" ? "\\root-relative\\python.exe" : "python3",
      executableIdentity: TEST_EXECUTABLE_IDENTITY,
      packageRoot: "/env",
      packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
      version: "3.12.4",
      source: "configuration"
    });

    await expect(internals.ensureProcess(initializeRequest)).rejects.toThrow(
      "requires an absolute Python executable path"
    );
    expect(internals.spawnProcess).not.toHaveBeenCalled();
  });

  it("keeps a concurrent reopen attached to its exact slot while the prior process stops", async () => {
    const { bridge, internals, process } = createLifecycleHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const replacement = new LifecycleChildProcess();
    internals.spawnProcess.mockReturnValue(replacement as unknown as ChildProcessWithoutNullStreams);

    bridge.onIdle();
    const stopping = internals.processStop;
    expect(stopping).toBeDefined();
    const reopening = internals.ensureProcess(initializeRequest);
    await Promise.resolve();
    await Promise.resolve();
    expect(internals.spawnProcess).not.toHaveBeenCalled();

    addInactiveScopePressure(raw, 160, "reopen-pressure");
    expect(raw.runtimeSlots.get(internals.runtime.key)).toBe(internals.runtime);
    expect(internals.runtime.leaseCount).toBeGreaterThanOrEqual(2);

    process.emit("exit", 0, null);
    await expect(stopping).resolves.toBeUndefined();
    await expect(reopening).resolves.toBe(replacement);
    expect(internals.spawnProcess).toHaveBeenCalledOnce();
    expect(raw.runtimeSlots.get(internals.runtime.key)).toBe(internals.runtime);
    expect(internals.runtime.process).toBe(replacement);

    bridge.onIdle();
    const cleanup = internals.processStop;
    replacement.emit("exit", 0, null);
    await expect(cleanup).resolves.toBeUndefined();
  });

  it("rotates the shared process only after a different selected interpreter shuts down cleanly", async () => {
    const { bridge, internals, process } = createLifecycleHarness();
    const replacement = new LifecycleChildProcess();
    const nextEnvironment = {
      executable: testPythonExecutablePath("/second-env/bin/python"),
      executableIdentity: testExecutableIdentity("/second-env/bin/python"),
      packageRoot: "/second-env",
      packageRootIdentity: testPackageRootIdentity("/second-env"),
      version: "3.13.2",
      source: "pythonExtension" as const
    };
    internals.spawnProcess.mockReturnValue(replacement as unknown as ChildProcessWithoutNullStreams);
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(nextEnvironment);

    const starting = internals.ensureProcess(openSessionRequest(remoteFileSource()));
    await vi.waitFor(() => expect(process.stdin.end).toHaveBeenCalledOnce());
    expect(internals.spawnProcess).not.toHaveBeenCalled();

    process.emit("exit", 0, null);
    await expect(starting).resolves.toBe(replacement);
    expect(internals.spawnProcess).toHaveBeenCalledOnce();
    expect(internals.spawnProcess.mock.calls[0]?.[0]).toBe(nextEnvironment.executable);

    bridge.restart("Interpreter rotation cleanup.");
    const cleanup = internals.processStop;
    replacement.emit("exit", null, "SIGKILL");
    await expect(cleanup).resolves.toBeUndefined();
  });

  it("reuses the shared process when another resource resolves to the same interpreter", async () => {
    const { internals, process } = createLifecycleHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      executable: testPythonExecutablePath("/env/bin/python"),
      executableIdentity: TEST_EXECUTABLE_IDENTITY,
      packageRoot: "/env",
      packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
      version: "3.12.4",
      source: "pythonExtension"
    });

    await expect(internals.ensureProcess(openSessionRequest(remoteFileSource()))).resolves.toBe(process);
    expect(process.stdin.end).not.toHaveBeenCalled();
    expect(internals.spawnProcess).not.toHaveBeenCalled();
  });
});

describe("PythonBridge trusted pickle preflight", () => {
  afterEach(() => {
    setWorkspaceTrust(true);
    vi.restoreAllMocks();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
    vi.mocked(pythonEnvironment.probeDependencies).mockReset();
  });

  it("probes the conversion dependencies and re-resolves only immediately before execution", async () => {
    setWorkspaceTrust(true);
    const source = vscode.Uri.file("/workspace/orders.pkl");
    const environment: pythonEnvironment.PythonEnvironment = {
      executable: testPythonExecutablePath("/env/bin/python"),
      executableIdentity: TEST_EXECUTABLE_IDENTITY,
      packageRoot: "/env",
      packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
      version: "3.12.4",
      source: "configuration"
    };
    const context = testExtensionContext();
    const bridge = new PythonBridge(context);
    const raw = bridge as unknown as RawBridgeInternals;
    const ensureProcess = vi.spyOn(raw, "ensureProcess");
    const spawnProcess = vi.fn();
    const unrelatedTarget = missingDependencies();
    raw.lastMissingDependencies = unrelatedTarget;
    Object.assign(bridge as object, { spawnProcess });
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({
      missing: ["pandas>=2.3.3,<4", "pyarrow>=25,<26"]
    });
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);

    try {
      const preflight = await bridge.preflightTrustedPickleConversion(source);

      expect(preflight).toEqual({
        executable: environment.executable,
        version: environment.version,
        source: environment.source,
        missing: ["pandas>=2.3.3,<4", "pyarrow>=25,<26"]
      });
      expect(pythonEnvironment.probeDependencies).toHaveBeenCalledWith(
        environment,
        [
          {
            importModule: "pandas",
            distribution: "pandas",
            installSpec: "pandas>=2.3.3,<4",
            minimumVersion: "2.3.3",
            maximumVersionExclusive: "4"
          },
          {
            importModule: "pyarrow",
            distribution: "pyarrow",
            installSpec: "pyarrow>=25,<26",
            minimumVersion: "25",
            maximumVersionExclusive: "26"
          }
        ],
        join("/extension", "python", "openwrangler_runtime", "dependency_guard.py")
      );
      expect(raw.lastMissingDependencies).toBe(unrelatedTarget);

      const leaseGate = deferred<void>();
      const leasedConversion = bridge.withTrustedPicklePreflightLease(preflight, () => leaseGate.promise);
      await expect(bridge.installTrustedPickleDependencies(preflight)).resolves.toBe(false);
      expect(warning).not.toHaveBeenCalled();
      leaseGate.resolve();
      await expect(leasedConversion).resolves.toBeUndefined();

      await expect(bridge.installTrustedPickleDependencies(preflight)).resolves.toBe(false);
      expect(warning).toHaveBeenCalledWith(
        `Install pandas>=2.3.3,<4, pyarrow>=25,<26 into ${environment.executable}?`,
        { modal: true, detail: "Open Wrangler never installs packages without this confirmation." },
        "Install"
      );
      expect(raw.lastMissingDependencies).toBe(unrelatedTarget);

      vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockClear();
      expect(bridge.isTrustedPicklePreflightCurrent(preflight)).toBe(true);
      expect(bridge.isTrustedPicklePreflightCurrent(preflight)).toBe(true);
      expect(pythonEnvironment.resolvePythonEnvironment).not.toHaveBeenCalled();

      await expect(bridge.revalidateTrustedPicklePreflight(preflight)).resolves.toBe(true);
      expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce();
      expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledWith(
        context,
        source,
        expect.anything(),
        expect.objectContaining({ isCurrent: expect.any(Function), isTrusted: expect.any(Function) })
      );

      bridge.clearRuntimeSelection();
      vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockClear();
      expect(bridge.isTrustedPicklePreflightCurrent(preflight)).toBe(false);
      await expect(bridge.revalidateTrustedPicklePreflight(preflight)).resolves.toBe(false);
      expect(pythonEnvironment.resolvePythonEnvironment).not.toHaveBeenCalled();
      expect(ensureProcess).not.toHaveBeenCalled();
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(bridge.runtimeRunning).toBe(false);
    } finally {
      await bridge.shutdown();
    }
  });
});
