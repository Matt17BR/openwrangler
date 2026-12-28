import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSource } from "../shared/protocol";
import {
  DEPENDENCY_GUARD_PROTOCOL,
  DependencyGuardCommandError,
  DependencyInstallExitUnconfirmedError,
  type DependencyGuardValidation,
  startDependencyGuardValidation
} from "../extension/dependencyInstaller";
import * as pythonEnvironment from "../extension/pythonEnvironment";
import { PythonBridge } from "../extension/pythonBridge";
import { requiredDependencies } from "../extension/pythonEnvironmentModel";
import { discoverDuckDBTableNames } from "../extension/files/duckdbTableNames";
import { discoverExcelSheetNames } from "../extension/files/excelSheetNames";
import {
  type DependencyBridgeInternals,
  LifecycleChildProcess,
  ManualCancellation,
  type RawBridgeInternals,
  TEST_DEPENDENCY_REQUIREMENTS,
  TEST_DEPENDENCY_TOKEN,
  TEST_EXECUTABLE_IDENTITY,
  TEST_PACKAGE_ROOT_IDENTITY,
  type TestMissingDependencies,
  type TestProgressWindow,
  type TestPythonEnvironment,
  type TestWorkspace,
  cacheDependencyProbe,
  controlledDependencyGuardCommand,
  controlledDependencyInstall,
  createDependencyHarness,
  deferred,
  initializeRequest,
  missingDependencies,
  openSessionRequest,
  openedFor,
  remoteFileSource,
  remoteSourceAt,
  resetDependencyGuardMocks,
  setWorkspaceTrust,
  testEnvironmentSelection,
  testExecutableIdentity,
  testExtensionContext,
  testPackageRootIdentity,
  testPythonExecutablePath,
  testRuntimeSlot,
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

describe("PythonBridge dependency installation", () => {
  const originalExtensionTests = process.env.OPEN_WRANGLER_EXTENSION_TESTS;

  beforeEach(() => {
    delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
    setWorkspaceTrust(true);
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
    vi.mocked(pythonEnvironment.probeDependencies).mockReset();
  });

  afterEach(() => {
    if (originalExtensionTests === undefined) delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
    else process.env.OPEN_WRANGLER_EXTENSION_TESTS = originalExtensionTests;
    setWorkspaceTrust(true);
    vi.restoreAllMocks();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
    vi.mocked(pythonEnvironment.probeDependencies).mockReset();
  });

  it.each(["Excel", "DuckDB"] as const)(
    "blocks package writes through cancelled %s discovery settlement",
    async (kind) => {
      const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
      const target = raw.lastMissingDependencies!;
      const source: SessionSource = {
        kind: "file",
        label: "input.xlsx",
        path: testPythonExecutablePath("/data/input.xlsx")
      };
      const resource = vscode.Uri.file(source.path!);
      const selection = testEnvironmentSelection(resource.toString(true), target.environment, { resource });
      raw.environmentSelections.set(selection.key, selection);
      raw.selectionEpochs.set(selection.key, selection.epoch);
      const runtime = raw.runtimeSlot(selection.key);
      const child = new LifecycleChildProcess();
      child.stdin.once("finish", () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
      runtime.process = child as unknown as ChildProcessWithoutNullStreams;
      runtime.processSelection = { selection, environment: target.environment };
      const open = openSessionRequest(source);
      raw.sessionOwnership.finalizeResponse(
        { requestId: "metadata-owner", request: open, runtime },
        openedFor(open, "metadata-session")
      );
      const closed = deferred<void>();
      let signal: AbortSignal | undefined;
      vi.mocked(discoverExcelSheetNames).mockImplementationOnce(async (request) => {
        signal = request.signal;
        await closed.promise;
        return ["Sheet1"];
      });
      vi.mocked(discoverDuckDBTableNames).mockImplementationOnce(async (request) => {
        signal = request.signal;
        await closed.promise;
        return [{ schema: "main", name: "orders", kind: "table" as const }];
      });
      vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
      const cancellation = new vscode.CancellationTokenSource();
      const discovery =
        kind === "Excel"
          ? bridge.listExcelSheets("metadata-session", source, "pandas", { cancellation: cancellation.token })
          : bridge.discoverDuckDBTables(source, { cancellation: cancellation.token });
      const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
      try {
        await vi.waitFor(() => expect(signal).toBeDefined());
        raw.lastMissingDependencies = target;
        await expect(bridge.installMissingDependencies()).resolves.toBe(false);
        expect(warning).not.toHaveBeenCalled();
        expect(launchDependencyInstall).not.toHaveBeenCalled();
        cancellation.cancel();
        expect(signal?.aborted).toBe(true);
        await expect(bridge.installMissingDependencies()).resolves.toBe(false);
        expect(warning).not.toHaveBeenCalled();
        expect(launchDependencyInstall).not.toHaveBeenCalled();
        closed.resolve();
        await expect(discovery).resolves.toBeUndefined();
        warning.mockResolvedValue("Install" as never);
        await expect(bridge.installMissingDependencies()).resolves.toBe(true);
        expect(launchDependencyInstall).toHaveBeenCalledOnce();
      } finally {
        closed.resolve();
        await discovery;
        cancellation.dispose();
        vi.mocked(discoverExcelSheetNames).mockReset();
        vi.mocked(discoverDuckDBTableNames).mockReset();
      }
    }
  );

  it.each(["ready", "missing"] as const)(
    "installs the original file requirements after another file becomes %s",
    async (otherState) => {
      const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
      const folder = workspaceFolder("vscode-remote://ssh-remote+example/workspace", "workspace", 0);
      vi.spyOn(vscode.workspace, "getWorkspaceFolder").mockReturnValue(folder);
      const source = { ...remoteSourceAt("/workspace/A.xlsx"), kind: "file" as const };
      const other = remoteSourceAt("/workspace/B.csv");
      const excelDependency = requiredDependencies("pandas", source).filter((item) => item.importModule === "openpyxl");
      const otherDependencies = requiredDependencies("polars", other);
      vi.mocked(pythonEnvironment.probeDependencies).mockImplementation(async (_environment, dependencies) => ({
        missing: dependencies.some((item) => item.importModule === "openpyxl")
          ? excelDependency.map((item) => item.installSpec)
          : otherState === "missing"
            ? otherDependencies.map((item) => item.installSpec)
            : []
      }));
      const warning = vi.spyOn(vscode.window, "showWarningMessage").mockImplementation(async () => {
        // Another file may replace the global command target while A's modal is open.
        await internals.prepareRequest(openSessionRequest(other));
        return "Install" as never;
      });

      await expect(
        internals.prepareRequest({ ...openSessionRequest(source), backend: "pandas" })
      ).resolves.toMatchObject({
        kind: "error",
        code: "missing_dependencies"
      });
      await internals.prepareRequest(openSessionRequest(other));
      expect(internals.lastMissingDependencies?.requirements).toEqual(
        otherState === "missing" ? otherDependencies.map((item) => item.installSpec) : undefined
      );

      await expect(bridge.installFileDependencies(source, "pandas")).resolves.toBe(true);

      expect(warning).toHaveBeenCalledWith(
        `Install ${excelDependency.map((item) => item.installSpec).join(", ")} into ${missingDependencies().environment.executable}?`,
        { modal: true, detail: "Open Wrangler never installs packages without this confirmation." },
        "Install"
      );
      expect(launchDependencyInstall).toHaveBeenCalledWith(missingDependencies().environment, excelDependency, {
        helperPath: join("/extension", "python", "openwrangler_runtime", "dependency_guard.py")
      });
    }
  );

  it.each([
    { name: "engine", requirements: ["duckdb>=1.5.4,<3"], modules: ["duckdb"], supporting: false },
    {
      name: "supporting packages",
      requirements: ["pytz>=2026.3.post1,<2027"],
      modules: ["pytz"],
      supporting: true
    }
  ])("explains unmet DuckDB $name requirements and installs only that subset", async (testCase) => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    const source = remoteFileSource();
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: testCase.requirements });
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const response = await internals.prepareRequest({ ...openSessionRequest(source), backend: "duckdb" });
    expect(response).toMatchObject({ kind: "error", code: "missing_dependencies", recoverable: true });
    if (response.kind !== "error") throw new Error("Expected unmet dependency requirements.");
    expect(response.message).toContain(`Missing or incompatible packages: ${testCase.requirements.join(", ")}.`);
    expect(response.message.includes("DuckDB is available.")).toBe(testCase.supporting);
    if (testCase.supporting) {
      expect(response.message).toContain("pytz for timezone-aware values");
      expect(response.message).not.toContain("duckdb>=");
    }
    expect(internals.lastMissingDependencies?.requirements).toEqual(testCase.requirements);

    await expect(bridge.installFileDependencies(source, "duckdb")).resolves.toBe(true);

    expect(warning).toHaveBeenCalledExactlyOnceWith(
      `Install ${testCase.requirements.join(", ")} into ${missingDependencies().environment.executable}?`,
      { modal: true, detail: "Open Wrangler never installs packages without this confirmation." },
      "Install"
    );
    expect(launchDependencyInstall).toHaveBeenCalledExactlyOnceWith(
      missingDependencies().environment,
      requiredDependencies("duckdb", source).filter((dependency) => testCase.modules.includes(dependency.importModule)),
      { helperPath: join("/extension", "python", "openwrangler_runtime", "dependency_guard.py") }
    );
  });

  it.each(["ready", "declined"] as const)(
    "rechecks a file whose dependency action is %s without package writes",
    async (state) => {
      const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
      const source = remoteFileSource();
      vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({
        missing: state === "ready" ? [] : ["pandas>=2.3.3,<4"]
      });
      const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);

      await expect(bridge.installFileDependencies(source, "pandas")).resolves.toBe(state === "ready");

      expect(launchDependencyInstall).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledTimes(state === "ready" ? 0 : 1);
      if (state === "declined") expect(internals.lastMissingDependencies?.requirements).toEqual(["pandas>=2.3.3,<4"]);
    }
  );

  it("does not prompt after a file dependency preflight is cancelled", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    const probe = deferred<{ missing: string[] }>();
    vi.mocked(pythonEnvironment.probeDependencies).mockReturnValue(probe.promise);
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const cancellation = new ManualCancellation();
    const action = bridge.installFileDependencies(remoteFileSource(), "pandas", { cancellation });
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
    cancellation.cancel();
    probe.resolve({ missing: ["pandas>=2.3.3,<4"] });

    await expect(action).resolves.toBe(false);
    expect(warning).not.toHaveBeenCalled();
    expect(launchDependencyInstall).not.toHaveBeenCalled();
  });

  it("keeps a source-bound install separate from another file action", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    vi.mocked(pythonEnvironment.probeDependencies).mockImplementation(async (_environment, dependencies) => ({
      missing: dependencies.map((item) => item.installSpec)
    }));
    const choice = deferred<"Install">();
    const warning = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockReturnValue(choice.promise as unknown as Thenable<never>);
    const first = bridge.installFileDependencies(remoteSourceAt("/workspace/A.csv"), "pandas");
    await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce());

    await expect(bridge.installFileDependencies(remoteSourceAt("/workspace/B.csv"), "polars")).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    choice.resolve("Install");
    await expect(first).resolves.toBe(true);
    expect(warning).toHaveBeenCalledOnce();
    expect(launchDependencyInstall).toHaveBeenCalledWith(
      missingDependencies().environment,
      requiredDependencies("pandas", remoteSourceAt("/workspace/A.csv")),
      expect.any(Object)
    );
  });

  it("refuses a source-bound install when its environment changes during confirmation", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: ["pandas>=2.3.3,<4"] });
    const choice = deferred<"Install">();
    const warning = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockReturnValue(choice.promise as unknown as Thenable<never>);
    const action = bridge.installFileDependencies(remoteFileSource(), "pandas");
    await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce());
    bridge.clearRuntimeSelection();
    choice.resolve("Install");
    await expect(action).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
  });

  it("aborts a cancelled file install at READY without authorizing writes", async () => {
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: ["pandas>=2.3.3,<4"] });
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const controlled = controlledDependencyInstall(undefined, true);
    launchDependencyInstall.mockReturnValue(controlled.operation);
    const cancellation = new ManualCancellation();
    const action = bridge.installFileDependencies(remoteFileSource(), "pandas", { cancellation });
    try {
      await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
      cancellation.cancel();
      controlled.publishReady();
      await expect(action).resolves.toBe(false);
      expect(controlled.operation.authorizeWrites).not.toHaveBeenCalled();
      expect(controlled.operation.abortBeforeWrites).toHaveBeenCalledOnce();
      expect(raw.dependencyMutations.size).toBe(1);
    } finally {
      cancellation.cancel();
      controlled.publishReady();
      controlled.closeSuccessfully();
      await action;
    }
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
  });

  it("requires the exact production modal and retains its diagnostic when the user cancels", async () => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);

    await expect(bridge.installMissingDependencies()).resolves.toBe(false);

    expect(warning).toHaveBeenCalledWith(
      `Install ${TEST_DEPENDENCY_REQUIREMENTS.join(", ")} into ${testPythonExecutablePath("/env/bin/python")}?`,
      { modal: true, detail: "Open Wrangler never installs packages without this confirmation." },
      "Install"
    );
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(internals.lastMissingDependencies).toMatchObject({
      environment: missingDependencies().environment,
      requirements: missingDependencies().requirements,
      selectionEpoch: 0
    });
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(internals.runtimeEpoch).toBe(0);
  });

  it("installs the exact requirements only after the production modal returns Install", async () => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    await expect(bridge.installMissingDependencies()).resolves.toBe(true);

    expect(launchDependencyInstall).toHaveBeenCalledOnce();
    expect(launchDependencyInstall).toHaveBeenCalledWith(
      missingDependencies().environment,
      missingDependencies().dependencies,
      { helperPath: join("/extension", "python", "openwrangler_runtime", "dependency_guard.py") }
    );
    expect(startDependencyGuardValidation).toHaveBeenCalledWith(
      missingDependencies().environment,
      TEST_DEPENDENCY_TOKEN,
      {
        helperPath: join("/extension", "python", "openwrangler_runtime", "dependency_guard.py")
      }
    );
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(internals.runtimeEpoch).toBe(1);
    expect(internals.selectionEpoch).toBe(1);
    expect(information).toHaveBeenCalledWith("Open Wrangler runtime dependencies were installed.");
  });

  it("releases the mutation barrier before an informational success toast is dismissed", async () => {
    const { bridge, raw } = createDependencyHarness();
    const toast = deferred<undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    vi.spyOn(vscode.window, "showInformationMessage").mockReturnValue(toast.promise as unknown as Thenable<never>);

    await expect(bridge.installMissingDependencies()).resolves.toBe(true);

    expect(raw.dependencyMutations.size).toBe(0);
    expect(raw.dependencyInstallOperation).toBeUndefined();
    toast.resolve(undefined);
  });

  it("releases install single-flight and its mutation barrier without waiting for an invalid-target toast", async () => {
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const expectedEnvironment = missingDependencies().environment;
    const neverSettlingToast = new Promise<never>(() => undefined);
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi
      .spyOn(vscode.window, "showInformationMessage")
      .mockReturnValue(neverSettlingToast as unknown as Thenable<never>);
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      ...expectedEnvironment,
      version: "3.13.0"
    } as pythonEnvironment.PythonEnvironment);

    const first = bridge.installMissingDependencies();
    const joined = bridge.installMissingDependencies();
    await expect(Promise.all([first, joined])).resolves.toEqual([false, false]);

    expect(warning).toHaveBeenCalledOnce();
    expect(information).toHaveBeenCalledWith(
      "The selected Python runtime or its missing dependencies changed before installation. Run Install Runtime Dependencies again."
    );
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
    expect(raw.dependencyInstallOperation).toBeUndefined();

    const retrySelection = testEnvironmentSelection("<workspace-default>", expectedEnvironment, {
      epoch: raw.selectionEpochs.get("<workspace-default>") ?? 0
    });
    raw.environmentSelections.set(retrySelection.key, retrySelection);
    raw.lastMissingDependencies = missingDependencies(retrySelection);
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(
      expectedEnvironment as pythonEnvironment.PythonEnvironment
    );

    await expect(bridge.installMissingDependencies()).resolves.toBe(true);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(launchDependencyInstall).toHaveBeenCalledOnce();
  });

  it("unrefs post-install validation during shutdown without waiting or publishing success", async () => {
    const validation = controlledDependencyGuardCommand<DependencyGuardValidation>(
      "validate",
      testPythonExecutablePath("/env/bin/python")
    );
    vi.mocked(startDependencyGuardValidation).mockReturnValueOnce(validation.command);
    const { bridge, raw } = createDependencyHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(startDependencyGuardValidation).toHaveBeenCalledOnce());
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);
    expect(raw.dependencyMutations.size).toBe(1);

    await expect(bridge.shutdown()).resolves.toBeUndefined();
    expect(validation.command.unref).toHaveBeenCalledOnce();
    expect(validation.command.didClose()).toBe(false);
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);

    validation.closeSuccessfully({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "validated",
      token: TEST_DEPENDENCY_TOKEN
    });
    await expect(installation).resolves.toBe(false);
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(0));
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(information).not.toHaveBeenCalledWith("Open Wrangler runtime dependencies were installed.");
  });

  it("exposes only a safe decline behind the environment-gated test method", async () => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");

    await expect(bridge.declineMissingDependencyInstallForTesting()).rejects.toThrow(
      "available only to the Open Wrangler test harness"
    );

    process.env.OPEN_WRANGLER_EXTENSION_TESTS = "1";
    await expect(bridge.declineMissingDependencyInstallForTesting()).resolves.toBe(false);
    expect(warning).not.toHaveBeenCalled();
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(internals.lastMissingDependencies).toMatchObject({
      environment: missingDependencies().environment,
      requirements: missingDependencies().requirements,
      selectionEpoch: 0
    });
  });

  it("keeps a test decline independent from an already-open production install", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    const modal = deferred<"Install" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    process.env.OPEN_WRANGLER_EXTENSION_TESTS = "1";

    const productionInstallation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());
    const testDecline = bridge.declineMissingDependencyInstallForTesting();
    modal.resolve("Install");

    await expect(Promise.all([productionInstallation, testDecline])).resolves.toEqual([true, false]);
    expect(launchDependencyInstall).toHaveBeenCalledOnce();
  });

  it("never lets a test decline suppress the next production confirmation modal", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    const modal = deferred<"Install" | undefined>();
    const warning = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockReturnValue(modal.promise as unknown as Thenable<never>);
    process.env.OPEN_WRANGLER_EXTENSION_TESTS = "1";

    const testDecline = bridge.declineMissingDependencyInstallForTesting();
    const productionInstallation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce());
    modal.resolve(undefined);

    await expect(Promise.all([testDecline, productionInstallation])).resolves.toEqual([false, false]);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
  });

  it("joins concurrent install commands to one modal and one pip invocation", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    const modal = deferred<"Install" | undefined>();
    const warning = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockReturnValue(modal.promise as unknown as Thenable<never>);

    const first = bridge.installMissingDependencies();
    const second = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce());
    modal.resolve("Install");

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(warning).toHaveBeenCalledOnce();
    expect(launchDependencyInstall).toHaveBeenCalledOnce();
  });

  it("rejects an affirmative modal when its exact dependency target was replaced", async () => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    const modal = deferred<"Install" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());
    const replacement = {
      environment: {
        executable: testPythonExecutablePath("/env/bin/python"),
        executableIdentity: TEST_EXECUTABLE_IDENTITY,
        packageRoot: "/env",
        packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
        version: "3.12.4",
        source: "configuration" as const
      },
      dependencies: [{ importModule: "polars", distribution: "polars", installSpec: "polars" }],
      requirements: ["polars"],
      selection: missingDependencies().selection,
      selectionEpoch: 0
    };
    internals.lastMissingDependencies = replacement;

    modal.resolve("Install");
    await expect(installation).resolves.toBe(false);

    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(internals.lastMissingDependencies).toBe(replacement);
  });

  it("revalidates selection and trust after an affirmative modal before running pip", async () => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    const modal = deferred<"Install" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());

    setWorkspaceTrust(false);
    modal.resolve("Install");
    await expect(installation).resolves.toBe(false);

    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(internals.lastMissingDependencies).toMatchObject({
      environment: missingDependencies().environment,
      requirements: missingDependencies().requirements,
      selectionEpoch: 0
    });
  });

  it("lets shutdown complete while its modal is open and never runs pip after the decision arrives", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    const modal = deferred<"Install" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    const information = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());

    const shutdown = bridge.shutdown();
    await expect(shutdown).resolves.toBeUndefined();
    modal.resolve("Install");

    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(information).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not run pip when shutdown wins before a deferred progress callback starts", async () => {
    const { bridge, launchDependencyInstall } = createDependencyHarness();
    let progressTask: (() => Promise<boolean>) | undefined;
    const progressResult = deferred<boolean>();
    const progressWindow = vscode.window as unknown as TestProgressWindow;
    vi.spyOn(progressWindow, "withProgress").mockImplementation((_options, task) => {
      progressTask = task as () => Promise<boolean>;
      return progressResult.promise;
    });
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(progressTask).toBeDefined());
    await expect(bridge.shutdown()).resolves.toBeUndefined();

    const result = await progressTask!();
    progressResult.resolve(result);
    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
  });

  it("awaits an active pip process during shutdown without killing it or publishing stale success", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    const shutdown = bridge.shutdown();
    let settled = false;
    void shutdown.finally(() => {
      settled = true;
    });
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(controlled.child.kill).not.toHaveBeenCalled();
    controlled.closeSuccessfully();

    await expect(shutdown).resolves.toBeUndefined();
    await expect(installation).resolves.toBe(false);
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(controlled.child.kill).not.toHaveBeenCalled();
    expect(controlled.child.unref).not.toHaveBeenCalled();
    expect(information).not.toHaveBeenCalled();
  });

  it("reports a nonzero pip result after invalidating stale dependency state and releases its barrier", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, internals, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(raw.dependencyMutations.size).toBe(1);

    controlled.closeWithFailure(new Error("pip exited with code 9"));
    await expect(installation).rejects.toThrow("pip exited with code 9");
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(controlled.child.kill).not.toHaveBeenCalled();
    expect(information).not.toHaveBeenCalled();
  });

  it("does not retain mutation uncertainty when the authorized pre-write integrity check finds a prior conflict", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const failure = new DependencyGuardCommandError(
      "install",
      "environment_inconsistent",
      missingDependencies().environment.executable
    );

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    controlled.closeWithFailure(failure);

    await expect(installation).rejects.toBe(failure);
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(0);
  });

  it("retains the exact mutation token when the post-write integrity check finds a new conflict", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const failure = new DependencyGuardCommandError(
      "install",
      "post_install_inconsistent",
      missingDependencies().environment.executable
    );

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    controlled.closeWithFailure(failure);

    await expect(installation).rejects.toBe(failure);
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([
      expect.objectContaining({ token: TEST_DEPENDENCY_TOKEN })
    ]);
  });

  it("treats exact nonzero pip close as sufficient shutdown proof without reporting install success", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    const shutdown = bridge.shutdown();
    controlled.closeWithFailure(new Error("pip exited with code 17"));

    await expect(shutdown).resolves.toBeUndefined();
    await expect(installation).resolves.toBe(false);
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(controlled.child.kill).not.toHaveBeenCalled();
    expect(information).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("fails shutdown closed after its pip wait bound, unreferences once, and releases only on late close", async () => {
    vi.useFakeTimers();
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    const firstShutdown = bridge.shutdown();
    const secondShutdown = bridge.shutdown();
    expect(secondShutdown).toBe(firstShutdown);
    const shutdownError = firstShutdown.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(5_000);
    const error = await shutdownError;
    expect(error).toBeInstanceOf(DependencyInstallExitUnconfirmedError);
    expect(await secondShutdown.catch((reason: unknown) => reason)).toBe(error);
    expect(controlled.child.unref).toHaveBeenCalledOnce();
    expect(controlled.child.kill).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(1);

    controlled.closeSuccessfully();
    await expect(installation).resolves.toBe(false);
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(controlled.child.kill).not.toHaveBeenCalled();
    expect(information).not.toHaveBeenCalled();
  });

  it("retains the mutation barrier after the command timeout and latches that exact uncertainty through shutdown", async () => {
    vi.useFakeTimers();
    const controlled = controlledDependencyInstall();
    const { bridge, raw, internals, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    const installError = installation.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(600_000);
    const error = await installError;
    expect(error).toBeInstanceOf(DependencyInstallExitUnconfirmedError);
    expect(controlled.operation.unref).toHaveBeenCalledOnce();
    expect(controlled.child.kill).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(1);
    expect(raw.dependencyInstallOperation?.phase).toBe("uncertain");
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(information).not.toHaveBeenCalled();

    const firstShutdown = bridge.shutdown();
    const secondShutdown = bridge.shutdown();
    expect(secondShutdown).toBe(firstShutdown);
    expect(await firstShutdown.catch((reason: unknown) => reason)).toBe(error);
    expect(await secondShutdown.catch((reason: unknown) => reason)).toBe(error);
    expect(controlled.operation.unref).toHaveBeenCalledOnce();
    expect(raw.dependencyMutations.size).toBe(1);

    controlled.closeSuccessfully();
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(controlled.child.kill).not.toHaveBeenCalled();
    expect(information).not.toHaveBeenCalled();
  });

  it("cancels a pending replacement and waits for its same-interpreter predecessor before pip", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    bridge.onIdle();
    expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce();
    const pendingReplacement = raw.ensureProcess(runtime, {
      selection,
      environment: missingDependencies().environment
    });
    await Promise.resolve();
    const installation = bridge.installMissingDependencies();
    await Promise.resolve();
    await Promise.resolve();
    expect(launchDependencyInstall).not.toHaveBeenCalled();

    runtimeProcess.emit("exit", 0, null);
    await expect(pendingReplacement).rejects.toThrow("runtime start was cancelled");
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    controlled.closeSuccessfully();
    await expect(installation).resolves.toBe(true);
    expect(runtimeProcess.kill).not.toHaveBeenCalled();
  });

  it("does not wait for an already-stopping runtime owned by a different interpreter", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = {
      selection,
      environment: {
        executable: testPythonExecutablePath("/other/bin/python"),
        executableIdentity: testExecutableIdentity("/other/bin/python"),
        packageRoot: "/other",
        packageRootIdentity: testPackageRootIdentity("/other"),
        version: "3.12.4",
        source: "configuration"
      }
    };
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    bridge.onIdle();
    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());

    controlled.closeSuccessfully();
    await expect(installation).resolves.toBe(true);
    expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce();
    expect(runtimeProcess.kill).not.toHaveBeenCalled();
    runtimeProcess.emit("exit", 0, null);
  });

  it("keeps a colon-prefixed but distinct package root independent during cache invalidation", async () => {
    const { bridge, raw, internals } = createDependencyHarness();
    const installTarget = internals.lastMissingDependencies!;
    const independentEnvironment: TestPythonEnvironment = {
      executable: testPythonExecutablePath("/env:independent/bin/python"),
      executableIdentity: testExecutableIdentity("/env:independent/bin/python"),
      packageRoot: "/env:independent",
      packageRootIdentity: testPackageRootIdentity("/env:independent"),
      version: "3.12.4",
      source: "pythonExtension"
    };
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(independentEnvironment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: ["polars"] });

    await expect(
      internals.prepareRequest(openSessionRequest(remoteSourceAt("/independent/data.csv")))
    ).resolves.toMatchObject({
      kind: "error",
      code: "missing_dependencies"
    });
    const independentSelection = [...raw.environmentSelections.values()].find(
      (selection) => selection.resolvedEnvironment === independentEnvironment
    );
    expect(independentSelection).toBeDefined();
    const independentDependencyKeys = [...independentSelection!.dependencyKeys];
    expect(independentDependencyKeys).toHaveLength(1);
    internals.lastMissingDependencies = installTarget;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(
      installTarget.environment as pythonEnvironment.PythonEnvironment
    );
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    await expect(bridge.installMissingDependencies()).resolves.toBe(true);

    expect(raw.environmentSelections.get(independentSelection!.key)).toBe(independentSelection);
    expect(raw.dependencyProbes.completedMissing(independentDependencyKeys[0]!)).toEqual(["polars"]);
  });

  it("keeps a failed pre-pip quiescence barrier until late runtime exit, then permits a clean retry", async () => {
    vi.useFakeTimers();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    const rejected = installation.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(4_000);
    const error = await rejected;

    expect(error).toMatchObject({
      message: expect.stringContaining("could not confirm that its Python runtime exited")
    });
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(1);
    expect(raw.dependencyInstallOperation?.phase).toBe("uncertain");
    expect(runtimeProcess.kill).toHaveBeenCalledOnce();

    runtimeProcess.emit("exit", null, "SIGKILL");
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(raw.dependencyInstallOperation).toBeUndefined();

    const retrySelection = testEnvironmentSelection("<workspace-default>", missingDependencies().environment, {
      epoch: raw.selectionEpochs.get("<workspace-default>") ?? 0
    });
    raw.environmentSelections.set(retrySelection.key, retrySelection);
    raw.lastMissingDependencies = missingDependencies(retrySelection);

    await expect(bridge.installMissingDependencies()).resolves.toBe(true);
    expect(launchDependencyInstall).toHaveBeenCalledOnce();
  });

  it("blocks probes and process starts through an executable alias of the mutating package environment", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const aliasEnvironment = {
      ...missingDependencies().environment,
      executable: testPythonExecutablePath("/env/bin/python3")
    };
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(aliasEnvironment);
    await expect(raw.prepareRequest(openSessionRequest(remoteFileSource()))).resolves.toMatchObject({
      kind: "error",
      code: "runtime_selection_changed"
    });
    expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();

    const selection = testEnvironmentSelection("<workspace-default>", aliasEnvironment);
    const runtime = raw.runtimeSlot(selection.key);
    await expect(raw.ensureProcess(runtime, { selection, environment: aliasEnvironment })).rejects.toThrow(
      "while its Python dependencies are being changed"
    );

    controlled.closeSuccessfully();
    await expect(installation).resolves.toBe(true);
  });

  it("quiesces a live runtime reached through another executable alias before starting pip", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const target = missingDependencies();
    const aliasEnvironment: TestPythonEnvironment = {
      ...target.environment,
      executable: testPythonExecutablePath("/env/bin/python3")
    };
    const aliasSelection = testEnvironmentSelection("alias-scope", aliasEnvironment);
    const runtimeProcess = new LifecycleChildProcess();
    const aliasRuntime = testRuntimeSlot(
      aliasSelection.key,
      runtimeProcess as unknown as ChildProcessWithoutNullStreams,
      { selection: aliasSelection, environment: aliasEnvironment }
    );
    raw.environmentSelections.set(aliasSelection.key, aliasSelection);
    raw.runtimeSlots.set(aliasRuntime.key, aliasRuntime);
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce());
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(aliasRuntime.stoppingProcesses.size).toBe(1);

    runtimeProcess.emit("exit", 0, null);
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    controlled.closeSuccessfully();
    await expect(installation).resolves.toBe(true);
    expect(runtimeProcess.kill).not.toHaveBeenCalled();
  });

  it("retains child ownership when a pending cancellation listener throws during quiescence cleanup", async () => {
    const controlled = controlledDependencyInstall();
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    const dispose = vi.fn(() => {
      throw new Error("listener cleanup failed");
    });
    const pending = raw.runtimeTransport
      .dispatch(
        runtime,
        runtimeProcess as unknown as ChildProcessWithoutNullStreams,
        initializeRequest,
        {
          timeoutMs: 60_000,
          cancellation: {
            isCancellationRequested: false,
            onCancellationRequested: () => ({ dispose })
          }
        },
        vi.fn()
      )
      .catch((error: unknown) => error);
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce());
    expect(dispose).toHaveBeenCalledOnce();
    await expect(pending).resolves.toBeInstanceOf(Error);
    expect(runtime.stoppingProcesses.has(runtimeProcess as unknown as ChildProcessWithoutNullStreams)).toBe(true);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining("could not dispose a runtime cancellation listener")
    );

    runtimeProcess.emit("exit", 0, null);
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    controlled.closeSuccessfully();
    await expect(installation).resolves.toBe(true);
    expect(runtimeProcess.kill).not.toHaveBeenCalled();
  });

  it("rechecks Workspace Trust after runtime quiescence and before starting pip", async () => {
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce());
    setWorkspaceTrust(false);
    runtimeProcess.emit("exit", 0, null);

    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
  });

  it("rejects a dependency-target authorization event that arrives during runtime quiescence", async () => {
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce());
    raw.dependencyAuthorizationEpoch += 1;
    runtimeProcess.emit("exit", 0, null);

    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
  });

  it("freshly resolves the approved interpreter after quiescence and rejects a replacement target", async () => {
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce());
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      ...missingDependencies().environment,
      executable: testPythonExecutablePath("/replacement/bin/python"),
      packageRoot: "/replacement",
      packageRootIdentity: testPackageRootIdentity("/replacement")
    } as pythonEnvironment.PythonEnvironment);
    runtimeProcess.emit("exit", 0, null);

    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
  });

  it("rejects a same-path package root whose filesystem identity changed during quiescence", async () => {
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce());
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      ...missingDependencies().environment,
      packageRootIdentity: { device: "1", inode: "2" }
    } as pythonEnvironment.PythonEnvironment);
    runtimeProcess.emit("exit", 0, null);

    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
  });

  it("rejects Python version drift within the same executable and package root after quiescence", async () => {
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    const runtime = raw.runtimeSlots.get("<workspace-default>")!;
    const selection = raw.environmentSelections.get("<workspace-default>")!;
    const runtimeProcess = new LifecycleChildProcess();
    runtime.process = runtimeProcess as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection, environment: missingDependencies().environment };
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(runtimeProcess.stdin.end).toHaveBeenCalledOnce());
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue({
      ...missingDependencies().environment,
      version: "3.14.0"
    } as pythonEnvironment.PythonEnvironment);
    runtimeProcess.emit("exit", 0, null);

    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
  });

  it("revalidates the target inside the progress callback immediately before pip", async () => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    const enteredProgress = deferred<void>();
    const releaseProgress = deferred<void>();
    const progressWindow = vscode.window as unknown as TestProgressWindow;
    vi.spyOn(progressWindow, "withProgress").mockImplementation(async (_options, task) => {
      enteredProgress.resolve();
      await releaseProgress.promise;
      return task();
    });
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await enteredProgress.promise;
    internals.lastMissingDependencies = {
      environment: {
        executable: testPythonExecutablePath("/env/bin/python"),
        executableIdentity: TEST_EXECUTABLE_IDENTITY,
        packageRoot: "/env",
        packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
        version: "3.12.4",
        source: "configuration"
      },
      dependencies: [{ importModule: "polars", distribution: "polars", installSpec: "polars" }],
      requirements: ["polars"],
      selection: missingDependencies().selection,
      selectionEpoch: 0
    };
    releaseProgress.resolve();

    await expect(installation).resolves.toBe(false);
    expect(launchDependencyInstall).not.toHaveBeenCalled();
  });

  it("never clears or restarts a newer selection after an old pip process finishes", async () => {
    const execution = deferred<void>();
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness(() => execution.promise);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());

    bridge.clearRuntimeSelection();
    const newerTarget = {
      environment: {
        executable: testPythonExecutablePath("/new/bin/python"),
        executableIdentity: testExecutableIdentity("/new/bin/python"),
        packageRoot: "/new",
        packageRootIdentity: testPackageRootIdentity("/new"),
        version: "3.13.1",
        source: "configuration" as const
      },
      dependencies: [{ importModule: "polars", distribution: "polars", installSpec: "polars" }],
      requirements: ["polars"],
      selection: testEnvironmentSelection(
        "<workspace-default>",
        {
          executable: testPythonExecutablePath("/new/bin/python"),
          executableIdentity: testExecutableIdentity("/new/bin/python"),
          packageRoot: "/new",
          packageRootIdentity: testPackageRootIdentity("/new"),
          version: "3.13.1",
          source: "configuration"
        },
        { epoch: 1 }
      ),
      selectionEpoch: 1
    };
    internals.lastMissingDependencies = newerTarget;
    const newerDependencyKey = await cacheDependencyProbe(
      internals.dependencyProbes,
      newerTarget.environment,
      newerTarget.dependencies,
      ["polars"]
    );
    newerTarget.selection.dependencyKeys.add(newerDependencyKey);
    const runtimeEpochAfterSelectionChange = internals.runtimeEpoch;
    execution.resolve();

    await expect(installation).resolves.toBe(true);
    expect(internals.lastMissingDependencies).toBe(newerTarget);
    expect(internals.dependencyProbes.completedMissing(newerDependencyKey)).toEqual(["polars"]);
    expect(internals.runtimeEpoch).toBe(runtimeEpochAfterSelectionChange);
  });

  it("invalidates every current scope still using the interpreter mutated by a stale pip target", async () => {
    const execution = deferred<void>();
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness(() => execution.promise);
    const raw = bridge as unknown as RawBridgeInternals;
    const sharedEnvironment = missingDependencies().environment;
    const sharedSelection = testEnvironmentSelection("shared-second-scope", sharedEnvironment);
    const sharedRuntime = testRuntimeSlot("shared-second-scope", undefined, {
      selection: sharedSelection,
      environment: sharedEnvironment
    });
    raw.environmentSelections.set(sharedSelection.key, sharedSelection);
    raw.runtimeSlots.set(sharedRuntime.key, sharedRuntime);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());

    raw.environmentSelections.delete("<workspace-default>");
    const newerEnvironment: TestPythonEnvironment = {
      executable: testPythonExecutablePath("/new/bin/python"),
      executableIdentity: testExecutableIdentity("/new/bin/python"),
      packageRoot: "/new",
      packageRootIdentity: testPackageRootIdentity("/new"),
      version: "3.13.1",
      source: "configuration"
    };
    const newerSelection = testEnvironmentSelection("<workspace-default>", newerEnvironment, { epoch: 1 });
    raw.environmentSelections.set(newerSelection.key, newerSelection);
    const newerTarget: TestMissingDependencies = {
      environment: newerEnvironment,
      dependencies: [{ importModule: "polars", distribution: "polars", installSpec: "polars" }],
      requirements: ["polars"],
      selection: newerSelection,
      selectionEpoch: 1
    };
    internals.lastMissingDependencies = newerTarget;
    const newerDependencyKey = await cacheDependencyProbe(
      internals.dependencyProbes,
      newerTarget.environment,
      newerTarget.dependencies,
      ["polars"]
    );
    newerTarget.selection.dependencyKeys.add(newerDependencyKey);
    execution.resolve();

    await expect(installation).resolves.toBe(true);
    expect(raw.environmentSelections.get("<workspace-default>")).toBe(newerSelection);
    expect(raw.environmentSelections.has(sharedSelection.key)).toBe(false);
    expect(sharedRuntime.runtimeEpoch).toBe(1);
    expect(internals.lastMissingDependencies).toBe(newerTarget);
    expect(internals.dependencyProbes.completedMissing(newerDependencyKey)).toEqual(["polars"]);
  });

  it("invalidates a completed shared probe when pip completes in the same selection epoch", async () => {
    const request = openSessionRequest(remoteFileSource());
    const sharedProbe = deferred<{ missing: string[] }>();
    const { bridge, internals } = createDependencyHarness();
    vi.mocked(pythonEnvironment.probeDependencies)
      .mockReturnValueOnce(sharedProbe.promise)
      .mockResolvedValueOnce({ missing: [] });
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(missingDependencies().environment);

    const firstPreparation = internals.prepareRequest(request);
    const overlappingPreparation = internals.prepareRequest(request);
    await vi.waitFor(() => expect(pythonEnvironment.probeDependencies).toHaveBeenCalledOnce());
    sharedProbe.resolve({ missing: ["polars>=1.35.2,!=1.44.0,<2"] });
    await expect(firstPreparation).resolves.toMatchObject({ kind: "error", code: "missing_dependencies" });
    await expect(overlappingPreparation).resolves.toMatchObject({
      kind: "error",
      code: "missing_dependencies"
    });
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    await expect(bridge.installMissingDependencies()).resolves.toBe(true);
    expect(internals.selectionEpoch).toBe(1);
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(internals.environmentSelections.size).toBe(0);

    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);

    await expect(internals.prepareRequest(request)).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(1);
  });

  it("enforces Workspace Trust before production confirmation", async () => {
    const { bridge, internals, launchDependencyInstall } = createDependencyHarness();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    setWorkspaceTrust(false);

    await expect(bridge.installMissingDependencies()).resolves.toBe(false);

    expect(error).toHaveBeenCalledWith("Trust this workspace before installing Python dependencies.");
    expect(warning).not.toHaveBeenCalled();
    expect(launchDependencyInstall).not.toHaveBeenCalled();
    expect(internals.lastMissingDependencies).toMatchObject({
      environment: missingDependencies().environment,
      requirements: missingDependencies().requirements,
      selectionEpoch: 0
    });
  });

  it("invalidates an actionable dependency target when runtime selection changes", () => {
    const { bridge, internals } = createDependencyHarness();

    bridge.clearRuntimeSelection();

    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);
    expect(internals.runtimeEpoch).toBe(1);
    expect(internals.selectionEpoch).toBe(1);
  });

  it("does not advance either epoch when a repeated invalidation has no selection state left", () => {
    const { bridge, internals } = createDependencyHarness();
    bridge.clearRuntimeSelection();
    const runtimeEpoch = internals.runtimeEpoch;
    const selectionEpoch = internals.selectionEpoch;

    bridge.clearRuntimeSelection();

    expect(internals.runtimeEpoch).toBe(runtimeEpoch);
    expect(internals.selectionEpoch).toBe(selectionEpoch);
  });

  it("invalidates runtime selection on direct pythonPath configuration changes and disposes the listener", async () => {
    const bridge = new PythonBridge(testExtensionContext());
    const internals = bridge as unknown as DependencyBridgeInternals;
    const target = missingDependencies();
    internals.lastMissingDependencies = target;
    internals.environmentSelections.set(target.selection.key, target.selection);
    const configuredDependencyKey = await cacheDependencyProbe(
      internals.dependencyProbes,
      target.environment,
      target.dependencies,
      ["pandas"]
    );
    target.selection.dependencyKeys.add(configuredDependencyKey);
    const workspace = vscode.workspace as unknown as TestWorkspace;

    workspace.__fireDidChangeConfiguration("editor.fontSize");
    expect(internals.selectionEpoch).toBe(0);
    workspace.__fireDidChangeConfiguration("openWrangler.pythonPath");
    expect(internals.selectionEpoch).toBe(1);
    expect(internals.lastMissingDependencies).toBeUndefined();
    expect(internals.dependencyProbes.diagnostics().completedCount).toBe(0);

    bridge.dispose();
    workspace.__fireDidChangeConfiguration("openWrangler.pythonPath");
    expect(internals.selectionEpoch).toBe(1);
  });
});
