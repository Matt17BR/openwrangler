import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeRequestEnvelope, RuntimeResponseEnvelope, SessionSource } from "../shared/protocol";
import { startDependencyGuardValidation } from "../extension/dependencyInstaller";
import * as pythonEnvironment from "../extension/pythonEnvironment";
import { PythonBridge } from "../extension/pythonBridge";
import { requiredDependencies } from "../extension/pythonEnvironmentModel";
import { discoverDuckDBTableNames } from "../extension/files/duckdbTableNames";
import {
  LifecycleChildProcess,
  type RawBridgeInternals,
  TEST_EXECUTABLE_IDENTITY,
  TEST_PACKAGE_ROOT_IDENTITY,
  type TestMissingDependencies,
  type TestPythonEnvironment,
  automaticOpenSessionRequest,
  createEnvironmentHarness,
  deferred,
  missingDependencies,
  openSessionRequest,
  openedFor,
  parseRuntimeWrites,
  remoteFileSource,
  remoteSourceAt,
  resetDependencyGuardMocks,
  testEnvironmentSelection,
  testExecutableIdentity,
  testExtensionContext,
  testPackageRootIdentity,
  testPythonExecutablePath,
  workspaceFolder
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

describe("PythonBridge environment resource selection", () => {
  const environment = {
    executable: testPythonExecutablePath("/env/bin/python"),
    executableIdentity: TEST_EXECUTABLE_IDENTITY,
    packageRoot: "/env",
    packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
    version: "3.12.4",
    source: "pythonExtension" as const
  };

  beforeEach(() => {
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockClear();
    vi.mocked(pythonEnvironment.probeDependencies).mockClear();
    vi.mocked(discoverDuckDBTableNames).mockReset();
  });

  it("prepares DuckDB discovery through normal dependency admission without starting a file session", async () => {
    const { bridge, context, internals } = createEnvironmentHarness();
    const source: SessionSource = {
      kind: "file",
      label: "analytics",
      path: testPythonExecutablePath("/data/analytics")
    };
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    vi.mocked(discoverDuckDBTableNames).mockResolvedValue([{ schema: "main", name: "orders", kind: "table" as const }]);
    const result = await bridge.discoverDuckDBTables(source);
    expect(result).toMatchObject({ tables: [{ schema: "main", name: "orders", kind: "table" as const }] });
    if (!result || "kind" in result) throw new Error("Expected a discovered catalog");
    expect(result.isCurrent()).toBe(true);
    expect(vi.mocked(pythonEnvironment.resolvePythonEnvironment).mock.calls[0]?.slice(0, 2)).toEqual([
      context,
      expect.objectContaining({ fsPath: source.path })
    ]);
    expect(vi.mocked(pythonEnvironment.probeDependencies).mock.calls[0]?.[1]).toEqual(
      requiredDependencies("duckdb", source)
    );
    expect(discoverDuckDBTableNames).toHaveBeenCalledWith({
      pythonPath: environment.executable,
      extensionPath: "/extension",
      sourcePath: source.path,
      signal: expect.any(AbortSignal)
    });
    expect(internals.spawnProcess).not.toHaveBeenCalled();
    bridge.clearRuntimeSelection();
    expect(result.isCurrent()).toBe(false);
  });

  it("permits Auto's R fallback only after every compatible Python dependency probe fails", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    const source: SessionSource = {
      kind: "file",
      label: "data.xlsx",
      path: testPythonExecutablePath("/data/data.xlsx")
    };
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockImplementation(async (_environment, dependencies) => ({
      missing: dependencies.map((dependency) => dependency.installSpec)
    }));
    const result = await bridge.prepareFileAutoFallback(source);
    if (!result || "kind" in result) throw new Error("Expected an absence receipt");
    expect(result.isCurrent()).toBe(true);
    expect(vi.mocked(pythonEnvironment.probeDependencies).mock.calls[0]?.[0]).toBe(environment);
    expect(vi.mocked(pythonEnvironment.probeDependencies).mock.calls.map((call) => call[1])).toEqual([
      requiredDependencies("polars", source),
      requiredDependencies("pandas", source)
    ]);
    expect(internals.spawnProcess).not.toHaveBeenCalled();
    await bridge.prepareFileAutoFallback(source);
    expect(result.isCurrent()).toBe(true);
    bridge.clearRuntimeSelection();
    expect(result.isCurrent()).toBe(false);
  });

  it("does not permit R fallback when a compatible Python engine is available", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    await expect(
      bridge.prepareFileAutoFallback({ kind: "file", label: "data.csv", path: "/data/data.csv" })
    ).resolves.toBeUndefined();
    expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce();
    expect(internals.spawnProcess).not.toHaveBeenCalled();
  });

  it("does not classify a failed dependency probe as engine absence", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    const failure = new Error("Invalid dependency probe response");
    vi.mocked(pythonEnvironment.probeDependencies).mockRejectedValueOnce(failure);
    await expect(
      bridge.prepareFileAutoFallback({ kind: "file", label: "data.csv", path: "/data/data.csv" })
    ).rejects.toBe(failure);
    expect(internals.spawnProcess).not.toHaveBeenCalled();
  });

  it.each([false, true])("re-probes interpreter absence (selection cleared: %s)", async (cleared) => {
    const { bridge, internals } = createEnvironmentHarness();
    const source: SessionSource = { kind: "file", label: "data.csv", path: "/data/data.csv" };
    vi.mocked(pythonEnvironment.resolvePythonEnvironment)
      .mockRejectedValueOnce(
        new pythonEnvironment.PythonEnvironmentUnavailableError("No compatible Python interpreter")
      )
      .mockResolvedValueOnce(environment);
    const result = await bridge.prepareFileAutoFallback(source);
    if (!result || "kind" in result) throw new Error("Expected an interpreter absence receipt");
    expect(result.isCurrent()).toBe(true);
    if (cleared) {
      bridge.clearRuntimeSelection();
      expect(result.isCurrent()).toBe(false);
    }
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    await expect(bridge.prepareFileAutoFallback(source)).resolves.toBeUndefined();
    expect(result.isCurrent()).toBe(false);
    expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledTimes(2);
    expect(internals.spawnProcess).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps a pending R handoff current through another failed Auto lookup (unexpected: %s)",
    async (unexpected) => {
      const { bridge, internals } = createEnvironmentHarness();
      const source: SessionSource = { kind: "file", label: "data.csv", path: "/data/data.csv" };
      const absent = new pythonEnvironment.PythonEnvironmentUnavailableError("No compatible Python interpreter");
      const retryFailure = unexpected ? new Error("Python environment probe did not return valid JSON") : absent;
      vi.mocked(pythonEnvironment.resolvePythonEnvironment)
        .mockRejectedValueOnce(absent)
        .mockRejectedValueOnce(retryFailure);
      const first = await bridge.prepareFileAutoFallback(source);
      if (!first || "kind" in first) throw new Error("Expected an interpreter absence receipt");
      const second = bridge.prepareFileAutoFallback(source);
      if (unexpected) await expect(second).rejects.toBe(retryFailure);
      else {
        const receipt = await second;
        if (!receipt || "kind" in receipt) throw new Error("Expected the second absence receipt");
        expect(receipt.isCurrent()).toBe(true);
      }
      // The first command is still awaiting its source-pinned R factory.
      expect(first.isCurrent()).toBe(true);
      expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledTimes(2);
      expect(internals.spawnProcess).not.toHaveBeenCalled();
      bridge.clearRuntimeSelection();
      expect(first.isCurrent()).toBe(false);
    }
  );

  it("cancels only one Auto preflight while another open awaits the same Python selection", async () => {
    const { bridge } = createEnvironmentHarness();
    const pending = deferred<typeof environment>();
    const cancellation = new vscode.CancellationTokenSource();
    let signal: AbortSignal | undefined;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockImplementation(
      (_context, _resource, _broker, control) => {
        signal = control?.signal;
        const selectionSignal = signal;
        return new Promise((resolve, reject) => {
          selectionSignal?.addEventListener("abort", () => reject(selectionSignal.reason), { once: true });
          void pending.promise.then(resolve, reject);
        });
      }
    );
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    const source: SessionSource = { kind: "file", label: "data.csv", path: "/data/data.csv" };
    const first = bridge.prepareFileAutoFallback(source, { cancellation: cancellation.token });
    const second = bridge.prepareFileAutoFallback(source);
    void second.catch(() => undefined);
    try {
      cancellation.cancel();
      await expect(first).rejects.toBeInstanceOf(pythonEnvironment.PythonEnvironmentResolutionCancelledError);
      expect(signal?.aborted).toBe(false);
      expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
      pending.resolve(environment);
      await expect(second).resolves.toBeUndefined();
      expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce();
      expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce();
    } finally {
      pending.resolve(environment);
      cancellation.dispose();
      await second.catch(() => undefined);
    }
  });

  it.each([
    new pythonEnvironment.PythonEnvironmentResolutionTimeoutError(),
    new pythonEnvironment.PythonEnvironmentResolutionWorkspaceTrustError(),
    new pythonEnvironment.PythonEnvironmentResolutionCancelledError(),
    new Error("Configured Python failed to report its executable")
  ])("preserves terminal or unexpected preflight failure: $message", async (failure) => {
    const { bridge, internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockRejectedValueOnce(failure);
    await expect(
      bridge.prepareFileAutoFallback({ kind: "file", label: "data.csv", path: "/data/data.csv" })
    ).rejects.toBe(failure);
    expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
    expect(internals.spawnProcess).not.toHaveBeenCalled();
  });

  it("retains the ordinary missing-dependency diagnostic without launching DuckDB discovery", async () => {
    const { bridge } = createEnvironmentHarness();
    const source: SessionSource = {
      kind: "file",
      label: "analytics",
      path: testPythonExecutablePath("/data/analytics")
    };
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: ["duckdb>=1.5.4,<3"] });
    await expect(bridge.discoverDuckDBTables(source)).resolves.toMatchObject({
      kind: "error",
      code: "missing_dependencies"
    });
    expect(discoverDuckDBTableNames).not.toHaveBeenCalled();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
  });

  it("aborts and discards DuckDB metadata when discovery is cancelled", async () => {
    const { bridge } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    let finish!: (tables: readonly { schema: string; name: string; kind: "table" | "view" }[]) => void;
    vi.mocked(discoverDuckDBTableNames).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const cancellation = new vscode.CancellationTokenSource();
    const pending = bridge.discoverDuckDBTables(
      { kind: "file", label: "analytics", path: testPythonExecutablePath("/data/analytics") },
      { cancellation: cancellation.token }
    );
    await vi.waitFor(() => expect(discoverDuckDBTableNames).toHaveBeenCalledOnce());
    const signal = vi.mocked(discoverDuckDBTableNames).mock.calls[0]![0].signal!;
    cancellation.cancel();
    expect(signal.aborted).toBe(true);
    finish([{ schema: "main", name: "orders", kind: "table" as const }]);
    await expect(pending).resolves.toBeUndefined();
    cancellation.dispose();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
    vi.mocked(pythonEnvironment.probeDependencies).mockReset();
  });

  it("skips DuckDB when pytz is missing for an automatic multibyte-delimiter import", async () => {
    const source = { ...remoteFileSource(), importOptions: { delimiter: "§" } };
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies)
      .mockResolvedValueOnce({ missing: ["pytz>=2026.3.post1,<2027"] })
      .mockResolvedValueOnce({ missing: [] });

    await expect(internals.prepareRequest(automaticOpenSessionRequest(source))).resolves.toMatchObject({
      kind: "openSession",
      backend: "pandas"
    });

    expect(
      vi
        .mocked(pythonEnvironment.probeDependencies)
        .mock.calls.map(([, dependencies]) => dependencies.map((dependency) => dependency.importModule))
    ).toEqual([["duckdb", "pytz"], ["pandas"]]);
  });

  it("probes only Pandas for an automatic multibyte-quote import", async () => {
    const source = { ...remoteFileSource(), importOptions: { quoteChar: "“" } };
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    await expect(internals.prepareRequest(automaticOpenSessionRequest(source))).resolves.toMatchObject({
      kind: "openSession",
      backend: "pandas"
    });

    expect(
      vi
        .mocked(pythonEnvironment.probeDependencies)
        .mock.calls.map(([, dependencies]) => dependencies.map((dependency) => dependency.importModule))
    ).toEqual([["pandas"]]);
  });

  it("reports only the preferred automatic Excel backend and its exact missing requirement", async () => {
    const source = remoteSourceAt("/data/workbook.xlsx");
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies)
      .mockResolvedValueOnce({ missing: ["fastexcel>=0.20.2,<1"] })
      .mockResolvedValueOnce({ missing: ["openpyxl>=3.1.5,<4"] });

    const response = await internals.prepareRequest(automaticOpenSessionRequest(source));
    expect(response).toMatchObject({
      kind: "error",
      code: "missing_dependencies",
      recoverable: true
    });
    if (response.kind !== "error") throw new Error("Expected missing dependencies.");
    expect(response.message).toContain(
      "cannot open this source with Polars. Missing or incompatible packages: fastexcel>=0.20.2,<1."
    );
    expect(response.message).not.toContain("openpyxl");
    expect(internals.lastMissingDependencies).toMatchObject({
      requirements: ["fastexcel>=0.20.2,<1"]
    });
  });

  it.each([
    ["configuration", "openWrangler.pythonPath setting"],
    ["pythonExtension", "Python extension's active environment for this file"],
    ["system", "system Python fallback"]
  ] as const)(
    "keeps %s provenance and recovery with the failed backend across another open",
    async (origin, reason) => {
      const { internals } = createEnvironmentHarness();
      const selected = { ...environment, source: origin };
      const other = {
        ...environment,
        executable: testPythonExecutablePath("/other/python"),
        executableIdentity: testExecutableIdentity("/other/python"),
        packageRoot: "/other",
        packageRootIdentity: testPackageRootIdentity("/other"),
        version: "3.13.9",
        source: "configuration" as const
      };
      vi.mocked(pythonEnvironment.resolvePythonEnvironment)
        .mockResolvedValueOnce(selected)
        .mockResolvedValueOnce(other);
      const pendingProbe = deferred<pythonEnvironment.DependencyProbe>();
      vi.mocked(pythonEnvironment.probeDependencies).mockImplementation(async (target) =>
        target === selected ? pendingProbe.promise : { missing: ["duckdb>=1.5.4,<3"] }
      );

      const first = internals.prepareRequest(openSessionRequest(remoteSourceAt("/data/first.csv")));
      await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
      const second = await internals.prepareRequest({
        ...openSessionRequest(remoteSourceAt("/data/second.csv")),
        backend: "duckdb",
        mode: "viewing"
      });
      pendingProbe.resolve({ missing: ["polars>=1.35.2,!=1.44.0,<2"] });
      const response = await first;

      expect(second).toMatchObject({ kind: "error", message: expect.stringContaining(other.executable) });
      expect(response).toMatchObject({ kind: "error", code: "missing_dependencies", recoverable: true });
      if (response.kind !== "error") throw new Error("Expected missing dependencies.");
      expect(response.message).toContain(`Python ${selected.version} at "${selected.executable}"`);
      expect(response.message).toContain(reason);
      expect(response.message).toContain(
        "cannot open this source with Polars. Missing or incompatible packages: polars>=1.35.2,!=1.44.0,<2."
      );
      expect(response.message).toContain("Command Palette");
      expect(response.message).toContain("Open Wrangler: Change Runtime");
      expect(response.message).toContain("Open Wrangler: Install Runtime Dependencies");
      expect(response.message).not.toContain(other.executable);
      expect(response.message).not.toContain("DuckDB");
      expect(internals.lastMissingDependencies).toMatchObject({
        environment: selected,
        requirements: ["polars>=1.35.2,!=1.44.0,<2"]
      });
      expect(internals.spawnProcess).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      backend: "polars" as const,
      importOptions: { delimiter: "§" },
      option: "delimiter",
      alternative: "DuckDB or Pandas"
    },
    {
      backend: "polars" as const,
      importOptions: { quoteChar: "“" },
      option: "quote character",
      alternative: "Pandas"
    },
    {
      backend: "duckdb" as const,
      importOptions: { quoteChar: "“" },
      option: "quote character",
      alternative: "Pandas"
    }
  ])(
    "rejects an explicit $backend backend with a multibyte $option before probing or process startup",
    async ({ backend, importOptions, option, alternative }) => {
      const source = { ...remoteFileSource(), importOptions };
      const { bridge, internals } = createEnvironmentHarness();
      const ensureProcess = vi.spyOn(internals, "ensureProcess");

      await expect(bridge.request({ ...openSessionRequest(source), backend })).resolves.toMatchObject({
        kind: "error",
        code: "unsupported_import_options",
        message: expect.stringContaining(option),
        detail: expect.stringContaining(alternative),
        recoverable: true
      });

      expect(pythonEnvironment.resolvePythonEnvironment).not.toHaveBeenCalled();
      expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
      expect(ensureProcess).not.toHaveBeenCalled();
    }
  );

  it("passes the exact remote source URI to dependency preparation without rebuilding it as file://", async () => {
    const source = remoteFileSource();
    const { context, internals } = createEnvironmentHarness();
    const parse = vi.spyOn(vscode.Uri, "parse");
    const file = vi.spyOn(vscode.Uri, "file");
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    await expect(internals.prepareRequest(openSessionRequest(source))).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });

    expect(parse).toHaveBeenCalledWith(source.uri, true);
    expect(file).not.toHaveBeenCalled();
    const resource = vi.mocked(pythonEnvironment.resolvePythonEnvironment).mock.calls[0]?.[1];
    expect(resource?.scheme).toBe("vscode-remote");
    expect(resource?.authority).toBe("ssh-remote+example");
    expect(resource?.toString()).toBe(source.uri);
    expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledWith(
      context,
      resource,
      undefined,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        isCurrent: expect.any(Function),
        isTrusted: expect.any(Function)
      })
    );
  });

  it("passes the exact remote source URI to process startup without rebuilding it as file://", async () => {
    const source = remoteFileSource();
    const { context, internals } = createEnvironmentHarness({ disposed: true });
    const parse = vi.spyOn(vscode.Uri, "parse");
    const file = vi.spyOn(vscode.Uri, "file");
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);

    await expect(internals.startProcess(openSessionRequest(source), 0)).rejects.toThrow("runtime start was cancelled");

    expect(parse).toHaveBeenCalledWith(source.uri, true);
    expect(file).not.toHaveBeenCalled();
    const resource = vi.mocked(pythonEnvironment.resolvePythonEnvironment).mock.calls[0]?.[1];
    expect(resource?.scheme).toBe("vscode-remote");
    expect(resource?.authority).toBe("ssh-remote+example");
    expect(resource?.toString()).toBe(source.uri);
    expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledWith(
      context,
      resource,
      undefined,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
        isCurrent: expect.any(Function),
        isTrusted: expect.any(Function)
      })
    );
  });

  it("falls back to the concrete path when a persisted source URI is malformed", async () => {
    const source = remoteFileSource();
    const { internals } = createEnvironmentHarness();
    const malformed = { ...source, uri: "missing-scheme" };
    const parse = vi.spyOn(vscode.Uri, "parse");
    const file = vi.spyOn(vscode.Uri, "file");
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    await internals.prepareRequest(openSessionRequest(malformed));

    expect(parse).toHaveBeenCalledWith(malformed.uri, true);
    expect(file).toHaveBeenCalledWith(malformed.path);
    const resource = vi.mocked(pythonEnvironment.resolvePythonEnvironment).mock.calls[0]?.[1];
    expect(resource?.scheme).toBe("file");
    expect(resource?.fsPath).toBe(malformed.path);
  });

  it("shares one selection inside a workspace folder but resolves different roots independently", async () => {
    const firstFolder = workspaceFolder("vscode-remote://ssh-remote+example/first", "first", 0);
    const secondFolder = workspaceFolder("vscode-remote://ssh-remote+example/second", "second", 1);
    vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockImplementation((resource) =>
      resource.path.startsWith("/first/") ? firstFolder : secondFolder
    );
    const firstSource = remoteSourceAt("/first/one.csv");
    const siblingSource = remoteSourceAt("/first/two.csv");
    const secondSource = remoteSourceAt("/second/three.csv");
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    await internals.prepareRequest(openSessionRequest(firstSource));
    await internals.prepareRequest(openSessionRequest(siblingSource));
    await internals.prepareRequest(openSessionRequest(secondSource));

    expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledTimes(2);
    expect(vi.mocked(pythonEnvironment.resolvePythonEnvironment).mock.calls[0]?.[1]?.toString()).toBe(firstSource.uri);
    expect(vi.mocked(pythonEnvironment.resolvePythonEnvironment).mock.calls[1]?.[1]?.toString()).toBe(secondSource.uri);
    expect(internals.environmentSelections.size).toBe(2);
  });

  it("isolates real process selection, startup, invalidation, and stop barriers across workspace roots", async () => {
    const firstFolder = workspaceFolder("vscode-remote://ssh-remote+example/first", "first", 0);
    const secondFolder = workspaceFolder("vscode-remote://ssh-remote+example/second", "second", 1);
    vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockImplementation((resource) =>
      resource.path.startsWith("/first/") ? firstFolder : secondFolder
    );
    const firstEnvironment: TestPythonEnvironment = {
      executable: testPythonExecutablePath("/envs/first/python"),
      executableIdentity: testExecutableIdentity("/envs/first/python"),
      packageRoot: "/envs/first",
      packageRootIdentity: testPackageRootIdentity("/envs/first"),
      version: "3.12.4",
      source: "pythonExtension"
    };
    const secondEnvironment: TestPythonEnvironment = {
      executable: testPythonExecutablePath("/envs/second/python"),
      executableIdentity: testExecutableIdentity("/envs/second/python"),
      packageRoot: "/envs/second",
      packageRootIdentity: testPackageRootIdentity("/envs/second"),
      version: "3.13.2",
      source: "pythonExtension"
    };
    const secondResolution = deferred<TestPythonEnvironment>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockImplementation(async (_context, resource) =>
      resource?.path.startsWith("/first/") ? firstEnvironment : secondResolution.promise
    );
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({
      missing: []
    });
    const firstProcess = new LifecycleChildProcess();
    const secondProcess = new LifecycleChildProcess();
    const firstWrites: string[] = [];
    const secondWrites: string[] = [];
    firstProcess.stdin.on("data", (chunk: Buffer) => firstWrites.push(chunk.toString()));
    secondProcess.stdin.on("data", (chunk: Buffer) => secondWrites.push(chunk.toString()));
    const bridge = new PythonBridge(testExtensionContext());
    const raw = bridge as unknown as RawBridgeInternals;
    const spawnProcess = vi.fn((executable: string) =>
      executable === firstEnvironment.executable
        ? (firstProcess as unknown as ChildProcessWithoutNullStreams)
        : (secondProcess as unknown as ChildProcessWithoutNullStreams)
    );
    Object.assign(bridge as object, { spawnProcess });
    const firstRequest = {
      ...openSessionRequest(remoteSourceAt("/first/data.csv")),
      requestedSessionId: "first-live-session"
    };
    const secondRequest = {
      ...openSessionRequest(remoteSourceAt("/second/data.csv")),
      requestedSessionId: "second-live-session"
    };

    const firstOpen = bridge.request(firstRequest);
    const secondOpen = bridge.request(secondRequest);
    await vi.waitFor(() => expect(firstWrites).toHaveLength(1));
    expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledTimes(2);
    expect(secondWrites).toEqual([]);
    expect(spawnProcess).toHaveBeenCalledOnce();
    const firstRuntime = raw.runtimeSlots.get(firstFolder.uri.toString(true));
    expect(firstRuntime).toBeDefined();
    raw.runtimeTransport.handleLine(
      firstRuntime!,
      firstProcess as unknown as ChildProcessWithoutNullStreams,
      JSON.stringify({
        protocolVersion: 5,
        requestId: (parseRuntimeWrites(firstWrites[0]) as RuntimeRequestEnvelope).requestId,
        response: openedFor(firstRequest, "first-live-session")
      } satisfies RuntimeResponseEnvelope)
    );
    await expect(firstOpen).resolves.toMatchObject({ kind: "sessionOpened" });
    const firstOwner = bridge.captureFileSessionOwner("first-live-session");
    expect(firstOwner?.()).toBe(true);
    const firstGeneration = bridge.runtimeGeneration;

    secondResolution.resolve(secondEnvironment);
    await vi.waitFor(() => expect(secondWrites).toHaveLength(1));
    const secondRuntime = raw.runtimeSlots.get(secondFolder.uri.toString(true));
    expect(secondRuntime).toBeDefined();
    expect(firstRuntime).not.toBe(secondRuntime);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(bridge.runtimeGeneration).toBe(firstGeneration + 1);
    expect(firstOwner?.()).toBe(true);
    raw.runtimeTransport.handleLine(
      secondRuntime!,
      secondProcess as unknown as ChildProcessWithoutNullStreams,
      JSON.stringify({
        protocolVersion: 5,
        requestId: (parseRuntimeWrites(secondWrites[0]) as RuntimeRequestEnvelope).requestId,
        response: openedFor(secondRequest, "second-live-session")
      } satisfies RuntimeResponseEnvelope)
    );
    await expect(secondOpen).resolves.toMatchObject({ kind: "sessionOpened" });
    const secondOwner = bridge.captureFileSessionOwner("second-live-session");
    expect(secondOwner?.()).toBe(true);

    const secondClose = bridge.request({
      kind: "closeSession",
      sessionId: "second-live-session",
      revision: 0
    });
    await vi.waitFor(() => expect(secondWrites).toHaveLength(2));
    raw.handlePythonEnvironmentSelectionChange({
      id: "first-replacement",
      path: "/envs/first-replacement/python",
      resource: firstFolder
    });

    expect(firstProcess.stdin.end).toHaveBeenCalledOnce();
    expect(secondProcess.stdin.end).not.toHaveBeenCalled();
    expect(firstOwner?.()).toBe(false);
    expect(bridge.captureFileSessionOwner("first-live-session")).toBeUndefined();
    expect(secondOwner?.()).toBe(true);
    expect(raw.sessionOwnership.confirmedOwner("first-live-session")).toBeUndefined();
    expect(raw.sessionOwnership.confirmedOwner("second-live-session")).toBe(secondRuntime);
    expect(secondRuntime!.pendingIds.size).toBe(1);
    raw.runtimeTransport.handleLine(
      secondRuntime!,
      secondProcess as unknown as ChildProcessWithoutNullStreams,
      JSON.stringify({
        protocolVersion: 5,
        requestId: (parseRuntimeWrites(secondWrites[1]) as RuntimeRequestEnvelope).requestId,
        response: { kind: "sessionClosed", sessionId: "second-live-session" }
      } satisfies RuntimeResponseEnvelope)
    );
    await expect(secondClose).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: "second-live-session"
    });
    expect(secondProcess.stdin.end).toHaveBeenCalledOnce();
    expect(secondOwner?.()).toBe(false);

    const firstStop = firstRuntime!.processStop;
    const secondStop = secondRuntime!.processStop;
    firstProcess.emit("exit", 0, null);
    secondProcess.emit("exit", 0, null);
    await expect(firstStop).resolves.toBeUndefined();
    await expect(secondStop).resolves.toBeUndefined();
    await bridge.shutdown();
  });

  it("invalidates cached selection state only for a relevant Python extension event", async () => {
    const firstFolder = workspaceFolder("vscode-remote://ssh-remote+example/first", "first", 0);
    const secondFolder = workspaceFolder("vscode-remote://ssh-remote+example/second", "second", 1);
    vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockImplementation((resource) =>
      resource.path.startsWith("/first/") ? firstFolder : secondFolder
    );
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    await internals.prepareRequest(openSessionRequest(remoteSourceAt("/first/data.csv")));
    const authorizedSelection = raw.environmentSelections.get(firstFolder.uri.toString(true));
    expect(authorizedSelection?.resolvedEnvironment).toEqual(environment);
    Object.assign(bridge as object, {
      dependencyInstallOperation: {
        phase: "quiescing",
        authorizationEpoch: 0,
        authorizationSelection: authorizedSelection
      }
    });

    internals.handlePythonEnvironmentSelectionChange({
      id: "second-env",
      path: "/envs/second/python",
      resource: secondFolder
    });
    expect(internals.selectionEpoch).toBe(0);
    expect(internals.runtimeEpoch).toBe(0);
    expect(internals.environmentSelections.size).toBe(1);
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(1);
    expect(raw.dependencyAuthorizationEpoch).toBe(0);

    internals.handlePythonEnvironmentSelectionChange({
      id: "first-env",
      path: "/envs/first/python",
      resource: firstFolder
    });
    expect(internals.selectionEpoch).toBe(1);
    expect(internals.runtimeEpoch).toBe(0);
    expect(internals.environmentSelections.size).toBe(0);
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(raw.dependencyAuthorizationEpoch).toBe(1);
  });

  it("treats an event URI in the same workspace folder as affecting sibling file selections", async () => {
    const firstFolder = workspaceFolder("vscode-remote://ssh-remote+example/first", "first", 0);
    const secondFolder = workspaceFolder("vscode-remote://ssh-remote+example/second", "second", 1);
    vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockImplementation((resource) =>
      resource.path.startsWith("/first/") ? firstFolder : secondFolder
    );
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    await internals.prepareRequest(openSessionRequest(remoteSourceAt("/first/data.csv")));

    internals.handlePythonEnvironmentSelectionChange({
      id: "first-env",
      path: "/envs/first/python",
      resource: vscode.Uri.parse("vscode-remote://ssh-remote+example/first/sibling.py", true)
    });

    expect(internals.selectionEpoch).toBe(1);
    expect(internals.environmentSelections.size).toBe(0);
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
  });

  it("ignores Python extension events while an explicit Open Wrangler interpreter wins", async () => {
    const source = remoteFileSource();
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      ...environment,
      source: "configuration"
    });
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: <T>(key: string, fallback: T): T => (key === "pythonPath" ? ("/configured/python" as T) : fallback)
    } as vscode.WorkspaceConfiguration);
    await internals.prepareRequest(openSessionRequest(source));

    internals.handlePythonEnvironmentSelectionChange({
      id: "python-extension-env",
      path: "/extension/python",
      resource: vscode.Uri.parse(source.uri!, true)
    });

    expect(internals.selectionEpoch).toBe(0);
    expect(internals.environmentSelections.size).toBe(1);
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(1);
  });

  it("clears a stale install target after successful dependency resolution without discarding the probe cache", async () => {
    const source = remoteFileSource();
    const { internals } = createEnvironmentHarness();
    internals.lastMissingDependencies = missingDependencies(
      testEnvironmentSelection(source.uri!, environment, {
        resource: vscode.Uri.parse(source.uri!, true)
      })
    );
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    await expect(internals.prepareRequest(openSessionRequest(source))).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });

    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(1);
    await internals.prepareRequest(openSessionRequest(source));
    expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(1);
  });

  it("re-probes a missing-dependency diagnostic after an earlier target is cleared", async () => {
    const source = remoteFileSource();
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: ["polars"] });

    await expect(internals.prepareRequest(openSessionRequest(source))).resolves.toMatchObject({
      kind: "error",
      code: "missing_dependencies"
    });
    internals.lastMissingDependencies = undefined;
    await internals.prepareRequest(openSessionRequest(source));

    expect(pythonEnvironment.probeDependencies).toHaveBeenCalledTimes(2);
    expect(internals.lastMissingDependencies).toMatchObject({
      environment,
      requirements: ["polars"],
      selectionEpoch: 0
    });
    const republished = internals.lastMissingDependencies as TestMissingDependencies | undefined;
    expect(republished?.selection.key).toBe(source.uri);
  });

  it("runs one deferred dependency probe for exact environments and descriptors across independent scopes", async () => {
    const firstSource = remoteSourceAt("/single-flight/first.csv");
    const secondSource = remoteSourceAt("/single-flight/second.csv");
    const probe = deferred<{ missing: string[] }>();
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockReturnValue(probe.promise);

    const first = internals.prepareRequest(openSessionRequest(firstSource));
    const second = internals.prepareRequest(openSessionRequest(secondSource));
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());

    expect(raw.dependencyProbes.diagnostics()).toMatchObject({ inFlightCount: 1, completedCount: 0 });
    probe.resolve({ missing: [] });

    await expect(first).resolves.toMatchObject({ kind: "openSession", backend: "polars" });
    await expect(second).resolves.toMatchObject({ kind: "openSession", backend: "polars" });
    expect(raw.dependencyProbes.diagnostics()).toMatchObject({ inFlightCount: 0, completedCount: 1 });
    expect([...raw.environmentSelections.get(firstSource.uri!)!.dependencyKeys]).toEqual([
      ...raw.environmentSelections.get(secondSource.uri!)!.dependencyKeys
    ]);
  });

  it("does not let a detached old completion overwrite newer cached or install state", async () => {
    const source = remoteSourceAt("/single-flight/newer-state.csv");
    const staleProbe = deferred<{ missing: string[] }>();
    const currentProbe = deferred<{ missing: string[] }>();
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies)
      .mockReturnValueOnce(staleProbe.promise)
      .mockReturnValueOnce(currentProbe.promise);

    const stalePreparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
    internals.handlePythonEnvironmentSelectionChange({
      id: "same-environment-replacement",
      path: environment.executable,
      resource: vscode.Uri.parse(source.uri!, true)
    });
    const currentPreparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledTimes(2));
    currentProbe.resolve({ missing: ["polars"] });
    await expect(currentPreparation).resolves.toMatchObject({
      kind: "error",
      code: "missing_dependencies"
    });
    const currentTarget = raw.lastMissingDependencies;
    const currentSelection = raw.environmentSelections.get(source.uri!);
    const key = [...currentSelection!.dependencyKeys][0]!;
    expect(raw.dependencyProbes.completedMissing(key)).toEqual(["polars"]);

    staleProbe.resolve({ missing: [] });
    await expect(stalePreparation).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(raw.dependencyProbes.completedMissing(key)).toEqual(["polars"]);
    expect(raw.lastMissingDependencies).toBe(currentTarget);
    expect(raw.lastMissingDependencies?.selection).toBe(currentSelection);
  });

  it("makes every joined consumer stale when explicit invalidation lands after probe publication", async () => {
    const firstSource = remoteSourceAt("/single-flight/post-resolution-first.csv");
    const secondSource = remoteSourceAt("/single-flight/post-resolution-second.csv");
    const probe = deferred<{ missing: string[] }>();
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockReturnValue(probe.promise);

    const first = internals.prepareRequest(openSessionRequest(firstSource));
    const second = internals.prepareRequest(openSessionRequest(secondSource));
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
    const key = [...raw.environmentSelections.get(firstSource.uri!)!.dependencyKeys][0]!;
    const missing = ["polars"];
    const result = {
      get missing(): string[] {
        queueMicrotask(() => raw.dependencyProbes.invalidateKey(key));
        return missing;
      }
    };
    probe.resolve(result);

    await expect(first).resolves.toMatchObject({ kind: "error", code: "runtime_selection_changed" });
    await expect(second).resolves.toMatchObject({ kind: "error", code: "runtime_selection_changed" });
    expect(raw.dependencyProbes.isEmpty).toBe(true);
    expect(raw.lastMissingDependencies).toBeUndefined();
  });

  it("does not publish an old deferred probe after runtime selection is cleared", async () => {
    const source = remoteFileSource();
    const { internals } = createEnvironmentHarness();
    const probe = deferred<{ missing: string[] }>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockReturnValue(probe.promise);

    const preparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
    internals.handlePythonEnvironmentSelectionChange({
      id: "changed",
      path: "/changed/python",
      resource: vscode.Uri.parse(source.uri!, true)
    });
    probe.resolve({ missing: ["polars"] });

    await expect(preparation).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed",
      recoverable: true
    });
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(internals.selectionEpoch).toBe(1);
  });

  it("does not probe or publish an environment resolved after runtime selection is cleared", async () => {
    const source = remoteFileSource();
    const { internals } = createEnvironmentHarness();
    const resolution = deferred<typeof environment>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReturnValue(resolution.promise);

    const preparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce());
    const selection = internals.environmentSelections.get(source.uri!);
    internals.handlePythonEnvironmentSelectionChange({
      id: "changed",
      path: "/changed/python",
      resource: vscode.Uri.parse(source.uri!, true)
    });
    expect(selection?.resolutionController.signal.reason).toBeInstanceOf(
      pythonEnvironment.PythonEnvironmentResolutionSupersededError
    );
    resolution.resolve(environment);

    await expect(preparation).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
  });

  it("terminally invalidates a deferred environment resolution before shutdown awaits cleanup", async () => {
    const source = remoteFileSource();
    const resolution = deferred<typeof environment>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReturnValue(resolution.promise);
    const bridge = new PythonBridge(testExtensionContext());
    const internals = bridge as unknown as RawBridgeInternals;

    const preparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce());
    const selection = internals.environmentSelections.get(source.uri!);
    await bridge.shutdown();
    expect(selection?.resolutionController.signal.reason).toBeInstanceOf(
      pythonEnvironment.PythonEnvironmentResolutionDisposedError
    );
    expect(internals.environmentSelections.size).toBe(0);
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(internals.lastMissingDependencies).toBeUndefined();

    resolution.resolve(environment);
    await expect(preparation).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
    expect(internals.environmentSelections.size).toBe(0);
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(internals.lastMissingDependencies).toBeUndefined();
  });

  it("does not let a dependency probe republish cache or install state after shutdown", async () => {
    const source = remoteFileSource();
    const probe = deferred<{ missing: string[] }>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockReturnValue(probe.promise);
    const bridge = new PythonBridge(testExtensionContext());
    const internals = bridge as unknown as RawBridgeInternals;

    const preparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
    expect(internals.dependencyProbes.diagnostics().inFlightCount).toBe(1);
    await bridge.shutdown();
    expect(internals.dependencyProbes.diagnostics().inFlightCount).toBe(0);
    probe.resolve({ missing: ["polars"] });

    await expect(preparation).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(internals.environmentSelections.size).toBe(0);
    expect(internals.dependencyProbes.isEmpty).toBe(true);
    expect(internals.lastMissingDependencies).toBeUndefined();
  });

  it("leases one exact scope through deferred environment resolution and dependency probing", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const targetSource = remoteSourceAt("/retention/deferred.csv");
    const targetEnvironment = {
      ...environment,
      executable: testPythonExecutablePath("/envs/deferred/python"),
      packageRoot: "/envs/deferred",
      packageRootIdentity: testPackageRootIdentity("/envs/deferred")
    };
    const healthyEnvironment = {
      ...environment,
      executable: testPythonExecutablePath("/envs/healthy/python"),
      packageRoot: "/envs/healthy",
      packageRootIdentity: testPackageRootIdentity("/envs/healthy")
    };
    const resolution = deferred<TestPythonEnvironment>();
    const probe = deferred<{ missing: string[] }>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockImplementation((_context, resource) =>
      resource?.toString(true) === targetSource.uri ? resolution.promise : Promise.resolve(healthyEnvironment)
    );
    vi.mocked(pythonEnvironment.probeDependencies).mockImplementation((selectedEnvironment) =>
      selectedEnvironment.executable === targetEnvironment.executable ? probe.promise : Promise.resolve({ missing: [] })
    );

    const preparation = internals.prepareRequest(openSessionRequest(targetSource));
    await vi.waitFor(() => expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce());
    const targetRuntime = raw.runtimeSlots.get(targetSource.uri!);
    expect(targetRuntime?.leaseCount).toBe(1);

    for (let index = 0; index < 144; index += 1) {
      await internals.prepareRequest(openSessionRequest(remoteSourceAt(`/retention/deferred-peer-${index}.csv`)));
    }
    expect(raw.runtimeSlots.get(targetSource.uri!)).toBe(targetRuntime);
    expect(targetRuntime?.leaseCount).toBe(1);

    resolution.resolve(targetEnvironment);
    await vi.waitFor(() =>
      expect(pythonEnvironment.probeDependencies).toHaveBeenCalledWith(
        targetEnvironment,
        expect.any(Array),
        join("/extension", "python", "openwrangler_runtime", "dependency_guard.py")
      )
    );
    expect(raw.runtimeSlots.get(targetSource.uri!)).toBe(targetRuntime);
    expect(targetRuntime?.leaseCount).toBe(1);

    probe.resolve({ missing: [] });
    await expect(preparation).resolves.toMatchObject({ kind: "openSession", backend: "polars" });
    expect(targetRuntime?.leaseCount).toBe(0);

    await internals.prepareRequest(openSessionRequest(remoteSourceAt("/retention/deferred-peer-final.csv")));
    expect(raw.runtimeSlots.has(targetSource.uri!)).toBe(false);
    expect(raw.environmentSelections.has(targetSource.uri!)).toBe(false);
    expect(raw.dependencyProbes.diagnostics().completedCount).toBe(2);
  });

  it("does not let a stale environment-resolution callback overwrite a same-key recreation", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const source = remoteSourceAt("/recreated/resolution.csv");
    const staleEnvironment = {
      ...environment,
      executable: testPythonExecutablePath("/envs/stale/python"),
      packageRoot: "/envs/stale",
      packageRootIdentity: testPackageRootIdentity("/envs/stale")
    };
    const currentEnvironment = {
      ...environment,
      executable: testPythonExecutablePath("/envs/current/python"),
      packageRoot: "/envs/current",
      packageRootIdentity: testPackageRootIdentity("/envs/current")
    };
    const staleResolution = deferred<TestPythonEnvironment>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment)
      .mockReturnValueOnce(staleResolution.promise)
      .mockResolvedValue(currentEnvironment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    const stalePreparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.resolvePythonEnvironment).toHaveBeenCalledOnce());
    internals.handlePythonEnvironmentSelectionChange({
      id: "replacement",
      path: currentEnvironment.executable,
      resource: vscode.Uri.parse(source.uri!, true)
    });
    await expect(internals.prepareRequest(openSessionRequest(source))).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });
    const currentSelection = raw.environmentSelections.get(source.uri!);
    expect(currentSelection?.resolvedEnvironment).toEqual(currentEnvironment);

    staleResolution.resolve(staleEnvironment);
    await expect(stalePreparation).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(raw.environmentSelections.get(source.uri!)).toBe(currentSelection);
    expect(currentSelection?.resolvedEnvironment).toEqual(currentEnvironment);
    expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce();
    expect(vi.mocked(pythonEnvironment.probeDependencies).mock.calls[0]?.[0]).toEqual(currentEnvironment);
  });

  it("does not let a stale dependency probe publish after a same-key recreation", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const source = remoteSourceAt("/recreated/probe.csv");
    const staleEnvironment = {
      ...environment,
      executable: testPythonExecutablePath("/envs/stale-probe/python"),
      packageRoot: "/envs/stale-probe",
      packageRootIdentity: testPackageRootIdentity("/envs/stale-probe")
    };
    const currentEnvironment = {
      ...environment,
      executable: testPythonExecutablePath("/envs/current-probe/python"),
      packageRoot: "/envs/current-probe",
      packageRootIdentity: testPackageRootIdentity("/envs/current-probe")
    };
    const staleProbe = deferred<{ missing: string[] }>();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment)
      .mockResolvedValueOnce(staleEnvironment)
      .mockResolvedValue(currentEnvironment);
    vi.mocked(pythonEnvironment.probeDependencies)
      .mockReturnValueOnce(staleProbe.promise)
      .mockResolvedValue({ missing: [] });

    const stalePreparation = internals.prepareRequest(openSessionRequest(source));
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
    internals.handlePythonEnvironmentSelectionChange({
      id: "replacement",
      path: currentEnvironment.executable,
      resource: vscode.Uri.parse(source.uri!, true)
    });
    await expect(internals.prepareRequest(openSessionRequest(source))).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });
    const currentSelection = raw.environmentSelections.get(source.uri!);

    staleProbe.resolve({ missing: ["polars"] });
    await expect(stalePreparation).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(raw.environmentSelections.get(source.uri!)).toBe(currentSelection);
    expect(currentSelection?.resolvedEnvironment).toEqual(currentEnvironment);
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(raw.dependencyProbes.diagnostics().completedCount).toBe(1);
    expect([...currentSelection!.dependencyKeys]).toEqual(raw.dependencyProbes.diagnostics().completedKeys);
  });
});
