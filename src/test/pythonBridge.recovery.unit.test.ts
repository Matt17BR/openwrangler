import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ErrorResponse } from "../shared/protocol";
import {
  DEPENDENCY_GUARD_PROTOCOL,
  DependencyGuardCommandError,
  DependencyGuardCommandTimeoutError,
  type DependencyGuardStatus,
  type DependencyGuardValidation,
  startDependencyGuardStatus,
  startDependencyGuardValidation
} from "../extension/dependencyInstaller";
import * as pythonEnvironment from "../extension/pythonEnvironment";
import {
  LifecycleChildProcess,
  type RawBridgeInternals,
  TEST_DEPENDENCY_TOKEN,
  TEST_EXECUTABLE_IDENTITY,
  TEST_PACKAGE_ROOT_IDENTITY,
  type TestPythonEnvironment,
  controlledDependencyGuardCommand,
  controlledDependencyInstall,
  createDependencyHarness,
  createEnvironmentHarness,
  createRecoveryHarness,
  deferred,
  openSessionRequest,
  ownedDependencyGuardCommand,
  remoteFileSource,
  remoteSourceAt,
  resetDependencyGuardMocks,
  setWorkspaceTrust,
  testEnvironmentSelection,
  testExecutableIdentity,
  testPackageRootIdentity,
  testPythonExecutablePath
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

describe("PythonBridge dependency guard recovery", () => {
  const environment: TestPythonEnvironment = {
    executable: testPythonExecutablePath("/env/bin/python"),
    executableIdentity: TEST_EXECUTABLE_IDENTITY,
    packageRoot: "/env",
    packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
    version: "3.12.4",
    source: "configuration"
  };

  beforeEach(() => {
    setWorkspaceTrust(true);
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
    vi.mocked(pythonEnvironment.probeDependencies).mockReset();
    vi.mocked(startDependencyGuardStatus).mockClear();
    vi.mocked(startDependencyGuardValidation).mockClear();
  });

  afterEach(() => {
    setWorkspaceTrust(true);
    vi.restoreAllMocks();
  });

  it("retains the exact dependency records selected by the missing requirement set", async () => {
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({
      missing: ["pandas>=2.3.3,<4", "xlrd>=2.0.2,<3"]
    });

    await expect(
      internals.prepareRequest({
        ...openSessionRequest(remoteSourceAt("/data.xls")),
        backend: "pandas"
      })
    ).resolves.toMatchObject({ kind: "error", code: "missing_dependencies" });

    expect(internals.lastMissingDependencies?.dependencies).toEqual([
      {
        importModule: "pandas",
        distribution: "pandas",
        installSpec: "pandas>=2.3.3,<4",
        minimumVersion: "2.3.3",
        maximumVersionExclusive: "4"
      },
      {
        importModule: "xlrd",
        distribution: "xlrd",
        installSpec: "xlrd>=2.0.2,<3",
        minimumVersion: "2.0.2",
        maximumVersionExclusive: "3"
      }
    ]);
  });

  it("shares only an in-flight exact status check and never caches a clean result", async () => {
    const status = deferred<DependencyGuardStatus>();
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    vi.mocked(startDependencyGuardStatus).mockImplementationOnce((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable, status.promise)
    );
    const request = openSessionRequest(remoteFileSource());

    const first = internals.prepareRequest(request);
    const second = internals.prepareRequest(request);
    await vi.waitFor(() => expect(startDependencyGuardStatus).toHaveBeenCalledOnce());
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);
    status.resolve({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "status",
      state: "clean",
      token: null
    });
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ kind: "openSession", backend: "polars" }),
      expect.objectContaining({ kind: "openSession", backend: "polars" })
    ]);
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(0));

    await expect(internals.prepareRequest(request)).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });
    expect(startDependencyGuardStatus).toHaveBeenCalledTimes(2);
    expect(raw.activeDependencyGuardCommands?.size).toBe(0);
  });

  it("unrefs an active ordinary status during shutdown without killing or awaiting it", async () => {
    const controlled = controlledDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable);
    vi.mocked(startDependencyGuardStatus).mockReturnValueOnce(controlled.command);
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    const preparation = internals.prepareRequest(openSessionRequest(remoteFileSource()));
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(1));

    await expect(bridge.shutdown()).resolves.toBeUndefined();
    expect(controlled.command.unref).toHaveBeenCalledOnce();
    expect(controlled.command.didClose()).toBe(false);
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);

    controlled.closeSuccessfully({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "status",
      state: "clean",
      token: null
    });
    await expect(preparation).resolves.toMatchObject({ kind: "error", code: "runtime_selection_changed" });
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(0));

    vi.mocked(startDependencyGuardStatus).mockClear();
    await expect(raw.dependencyGuardStatusForEnvironment(environment)).rejects.toThrow("bridge disposed");
    expect(startDependencyGuardStatus).not.toHaveBeenCalled();
  });

  it("unrefs the exact status owner when close races shutdown and then removes it on completion", async () => {
    const controlled = controlledDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable);
    vi.mocked(startDependencyGuardStatus).mockReturnValueOnce(controlled.command);
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });

    const preparation = internals.prepareRequest(openSessionRequest(remoteFileSource()));
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(1));
    controlled.closeSuccessfully({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "status",
      state: "clean",
      token: null
    });
    expect(controlled.command.didClose()).toBe(true);

    const shutdown = bridge.shutdown();
    expect(controlled.command.unref).toHaveBeenCalledOnce();
    await expect(shutdown).resolves.toBeUndefined();
    await expect(preparation).resolves.toMatchObject({ kind: "error", code: "runtime_selection_changed" });
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(0));
  });

  it("surfaces an active dependency-guard unref failure from shutdown", async () => {
    const unrefFailure = new Error("dependency guard unref failed");
    const controlled = controlledDependencyGuardCommand<DependencyGuardStatus>(
      "status",
      environment.executable,
      vi.fn(() => {
        throw unrefFailure;
      })
    );
    vi.mocked(startDependencyGuardStatus).mockReturnValueOnce(controlled.command);
    const { bridge, internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);

    const preparation = internals.prepareRequest(openSessionRequest(remoteFileSource()));
    await vi.waitFor(() => expect(startDependencyGuardStatus).toHaveBeenCalledOnce());

    await expect(bridge.shutdown()).rejects.toBe(unrefFailure);
    expect(controlled.command.unref).toHaveBeenCalledOnce();

    controlled.closeWithFailure(new Error("status stopped after shutdown"));
    await expect(preparation).resolves.toMatchObject({ kind: "error", code: "runtime_selection_changed" });
  });

  it("retains a timed-out status owner until its authoritative late close", async () => {
    const controlled = controlledDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable);
    vi.mocked(startDependencyGuardStatus).mockReturnValueOnce(controlled.command);
    const { bridge } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const status = raw.dependencyGuardStatusForEnvironment(environment);
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);

    controlled.failCompletionBeforeClose(
      new DependencyGuardCommandTimeoutError("status", environment.executable, 30_000)
    );
    await expect(status).rejects.toBeInstanceOf(DependencyGuardCommandTimeoutError);
    expect(controlled.command.didClose()).toBe(false);
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);

    controlled.releaseOwnershipAfterClose();
    await expect(controlled.command.ownershipReleased).resolves.toBeUndefined();
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(0));
  });

  it("retries and surfaces a timed-out status command's partial unref failure during shutdown", async () => {
    const detachFailure = new Error("status stdout unref failed");
    const unref = vi.fn(() => {
      throw detachFailure;
    });
    const controlled = controlledDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable, unref);
    vi.mocked(startDependencyGuardStatus).mockReturnValueOnce(controlled.command);
    const { bridge } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const status = raw.dependencyGuardStatusForEnvironment(environment);

    expect(() => controlled.command.unref()).toThrow(detachFailure);
    controlled.failCompletionBeforeClose(
      new AggregateError(
        [new DependencyGuardCommandTimeoutError("status", environment.executable, 30_000), detachFailure],
        "Open Wrangler could not release its timed-out dependency guard."
      )
    );
    await expect(status).rejects.toBeInstanceOf(AggregateError);
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);

    await expect(bridge.shutdown()).rejects.toBe(detachFailure);
    expect(unref).toHaveBeenCalledTimes(2);
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);

    controlled.releaseOwnershipAfterClose();
    await expect(controlled.command.ownershipReleased).resolves.toBeUndefined();
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(0));
  });

  it("serializes status by package environment without transferring an exact token across identities", async () => {
    const status = deferred<DependencyGuardStatus>();
    const alias: TestPythonEnvironment = {
      ...environment,
      executable: testPythonExecutablePath("/env/bin/python3"),
      executableIdentity: testExecutableIdentity("/env/bin/python3")
    };
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockImplementation(async (_context, resource) =>
      resource?.path.includes("/alias/") ? alias : environment
    );
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    vi.mocked(startDependencyGuardStatus).mockImplementationOnce((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable, status.promise)
    );
    const ownerRequest = openSessionRequest(remoteSourceAt("/owner/data.csv"));
    const aliasRequest = openSessionRequest(remoteSourceAt("/alias/data.csv"));

    const ownerPreparation = internals.prepareRequest(ownerRequest);
    await vi.waitFor(() => expect(startDependencyGuardStatus).toHaveBeenCalledOnce());
    const aliasPreparation = internals.prepareRequest(aliasRequest);
    status.resolve({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "status",
      state: "clean",
      token: null
    });

    await expect(ownerPreparation).resolves.toMatchObject({ kind: "openSession", backend: "polars" });
    await expect(aliasPreparation).resolves.toMatchObject({
      kind: "error",
      code: "dependency_environment_uncertain"
    });
    expect(startDependencyGuardStatus).toHaveBeenCalledOnce();

    await expect(internals.prepareRequest(aliasRequest)).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });
    expect(startDependencyGuardStatus).toHaveBeenCalledTimes(2);
  });

  it("lets an exact clean status clear a matching retained token", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValue({ missing: [] });
    raw.markDependencyEnvironmentUncertain(environment, TEST_DEPENDENCY_TOKEN, new Error("validation failed"));

    await expect(internals.prepareRequest(openSessionRequest(remoteFileSource()))).resolves.toMatchObject({
      kind: "openSession",
      backend: "polars"
    });
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(0);
  });

  it("blocks a dirty journal without exposing its exact recovery token", async () => {
    const { bridge, internals } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(startDependencyGuardStatus).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.resolve({
          protocol: DEPENDENCY_GUARD_PROTOCOL,
          kind: "status",
          state: "dirty",
          token: TEST_DEPENDENCY_TOKEN
        })
      )
    );

    const response = await internals.prepareRequest(openSessionRequest(remoteFileSource()));

    expect(response).toMatchObject({ kind: "error", code: "dependency_environment_uncertain", recoverable: true });
    expect((response as ErrorResponse).detail).toContain("Revalidate Runtime Dependencies");
    expect(JSON.stringify(response)).not.toContain(TEST_DEPENDENCY_TOKEN);
    await expect(bridge.installFileDependencies(remoteFileSource(), "polars")).resolves.toEqual(response);
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([
      expect.objectContaining({ environment, token: TEST_DEPENDENCY_TOKEN })
    ]);
    expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
  });

  it.each([
    ["busy", /currently owns this environment/],
    ["malformed_state", /journal could not be verified/],
    ["environment_changed", /environment changed/]
  ] as const)("fails closed for guard status %s", async (code, detailPattern) => {
    const { internals } = createEnvironmentHarness();
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    vi.mocked(startDependencyGuardStatus).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.reject(new DependencyGuardCommandError("status", code, environment.executable))
      )
    );

    const response = await internals.prepareRequest(openSessionRequest(remoteFileSource()));

    expect(response).toMatchObject({ kind: "error", code: "dependency_environment_uncertain" });
    expect((response as ErrorResponse).detail).toMatch(detailPattern);
    expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
  });

  it("does not authorize writes when the confirmed target becomes stale while READY is pending", async () => {
    const controlled = controlledDependencyInstall(testPythonExecutablePath("/env/bin/python"), true);
    const { bridge, raw, launchDependencyInstall } = createDependencyHarness();
    launchDependencyInstall.mockReturnValue(controlled.operation);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);

    const installation = bridge.installMissingDependencies();
    await vi.waitFor(() => expect(launchDependencyInstall).toHaveBeenCalledOnce());
    setWorkspaceTrust(false);
    controlled.publishReady();

    await expect(installation).resolves.toBe(false);
    expect(controlled.operation.abortBeforeWrites).toHaveBeenCalledOnce();
    expect(controlled.operation.authorizeWrites).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(1);
    controlled.closeWithFailure(new Error("aborted before writes"));
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
  });

  it("retains exact uncertainty after validation failure and rediscovers its durable marker", async () => {
    const { bridge, raw } = createDependencyHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Install" as never);
    vi.mocked(startDependencyGuardValidation).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardValidation>(
        "validate",
        environment.executable,
        Promise.reject(new DependencyGuardCommandError("validate", "validation_failed", environment.executable))
      )
    );

    await expect(bridge.installMissingDependencies()).rejects.toMatchObject({
      code: "validation_failed"
    });
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([
      expect.objectContaining({ token: TEST_DEPENDENCY_TOKEN })
    ]);

    vi.mocked(startDependencyGuardStatus).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.resolve({
          protocol: DEPENDENCY_GUARD_PROTOCOL,
          kind: "status",
          state: "dirty",
          token: TEST_DEPENDENCY_TOKEN
        })
      )
    );
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
    await expect(raw.prepareRequest(openSessionRequest(remoteFileSource()))).resolves.toMatchObject({
      kind: "error",
      code: "dependency_environment_uncertain"
    });
    expect(pythonEnvironment.probeDependencies).not.toHaveBeenCalled();
  });

  it("bounds retained uncertainty while preserving recently refreshed identities", () => {
    const { bridge } = createEnvironmentHarness();
    const raw = bridge as unknown as RawBridgeInternals;
    const environments = Array.from({ length: 130 }, (_, index): TestPythonEnvironment => {
      const executable = testPythonExecutablePath(`/env-${index}/bin/python`);
      return {
        ...environment,
        executable,
        executableIdentity: testExecutableIdentity(executable),
        packageRoot: `/env-${index}`,
        packageRootIdentity: { device: "1", inode: String(10_000 + index) }
      };
    });
    for (const candidate of environments.slice(0, 128)) {
      raw.markDependencyEnvironmentUncertain(candidate, undefined, new Error("transient"));
    }
    raw.markDependencyEnvironmentUncertain(environments[0]!, undefined, new Error("refreshed"));
    raw.markDependencyEnvironmentUncertain(environments[128]!, undefined, new Error("new"));
    raw.markDependencyEnvironmentUncertain(environments[129]!, undefined, new Error("newest"));

    const retainedExecutables = [...raw.dependencyEnvironmentUncertainty.values()].map(
      (entry) => (entry as { environment: TestPythonEnvironment }).environment.executable
    );
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(128);
    expect(retainedExecutables).toContain(environments[0]!.executable);
    expect(retainedExecutables).not.toContain(environments[1]!.executable);
    expect(retainedExecutables).not.toContain(environments[2]!.executable);
  });
});

describe("PythonBridge dependency recovery command", () => {
  const originalExtensionTests = process.env.OPEN_WRANGLER_EXTENSION_TESTS;

  beforeEach(() => {
    delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
    setWorkspaceTrust(true);
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockReset();
    vi.mocked(pythonEnvironment.probeDependencies).mockReset();
    vi.mocked(startDependencyGuardStatus).mockClear();
    vi.mocked(startDependencyGuardValidation).mockClear();
  });

  afterEach(() => {
    if (originalExtensionTests === undefined) delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
    else process.env.OPEN_WRANGLER_EXTENSION_TESTS = originalExtensionTests;
    setWorkspaceTrust(true);
    vi.restoreAllMocks();
  });

  it("does not run a helper or show a modal without an exact retained target", async () => {
    const { bridge } = createDependencyHarness();
    const information = vi.spyOn(vscode.window, "showInformationMessage");
    const warning = vi.spyOn(vscode.window, "showWarningMessage");

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);

    expect(information).toHaveBeenCalledWith(
      "Open Wrangler has no exact dependency recovery target. Reopen the affected source and try again."
    );
    expect(startDependencyGuardStatus).not.toHaveBeenCalled();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });

  it("deterministically revalidates the most recently confirmed current blocked source", async () => {
    const { bridge, raw, target } = createRecoveryHarness();
    const secondEnvironment: TestPythonEnvironment = {
      ...target.environment,
      executable: testPythonExecutablePath("/second/bin/python"),
      executableIdentity: testExecutableIdentity("/second/bin/python"),
      packageRoot: "/second",
      packageRootIdentity: testPackageRootIdentity("/second")
    };
    const secondSelection = testEnvironmentSelection("second", secondEnvironment, {
      resource: vscode.Uri.parse("vscode-remote://ssh-remote+test/second/data.csv", true)
    });
    const secondToken = "44444444-4444-4444-8444-444444444444";
    raw.environmentSelections.set(secondSelection.key, secondSelection);
    raw.markDependencyEnvironmentUncertain(
      secondEnvironment,
      secondToken,
      new Error("newer blocked source"),
      secondSelection
    );
    vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockImplementation(async (_context, resource) =>
      resource === secondSelection.resource ? secondEnvironment : target.environment
    );
    vi.mocked(startDependencyGuardStatus).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.resolve({
          protocol: DEPENDENCY_GUARD_PROTOCOL,
          kind: "status",
          state: "dirty",
          token: environment.executable === secondEnvironment.executable ? secondToken : TEST_DEPENDENCY_TOKEN
        })
      )
    );
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(true);

    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining(secondEnvironment.executable),
      expect.anything(),
      "Revalidate"
    );
    expect(startDependencyGuardValidation).toHaveBeenCalledWith(secondEnvironment, secondToken, expect.anything());
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([
      expect.objectContaining({ environment: target.environment, token: TEST_DEPENDENCY_TOKEN })
    ]);
  });

  it("checks trust before status, resolution, or confirmation", async () => {
    const { bridge } = createRecoveryHarness();
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");
    setWorkspaceTrust(false);

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);

    expect(error).toHaveBeenCalledWith("Trust this workspace before revalidating Python dependencies.");
    expect(pythonEnvironment.resolvePythonEnvironment).not.toHaveBeenCalled();
    expect(startDependencyGuardStatus).not.toHaveBeenCalled();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
  });

  it("joins concurrent calls to one status check and one modal", async () => {
    const { bridge } = createRecoveryHarness();
    const modal = deferred<"Revalidate" | undefined>();
    const warning = vi
      .spyOn(vscode.window, "showWarningMessage")
      .mockReturnValue(modal.promise as unknown as Thenable<never>);

    const first = bridge.revalidateRuntimeDependencies();
    const second = bridge.revalidateRuntimeDependencies();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(warning).toHaveBeenCalledOnce());
    modal.resolve(undefined);

    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(startDependencyGuardStatus).toHaveBeenCalledOnce();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
  });

  it("is mutually exclusive with dependency installation in either order", async () => {
    const installFirst = createRecoveryHarness();
    const installBlock = deferred<boolean>();
    installFirst.raw.dependencyInstallOperation = {
      phase: "confirming",
      promise: installBlock.promise
    };
    await expect(installFirst.bridge.revalidateRuntimeDependencies()).resolves.toBe(false);
    expect(startDependencyGuardStatus).not.toHaveBeenCalled();
    installBlock.resolve(false);

    vi.mocked(startDependencyGuardStatus).mockClear();
    const recoveryFirst = createRecoveryHarness();
    const modal = deferred<"Revalidate" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    const recovery = recoveryFirst.bridge.revalidateRuntimeDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());

    await expect(recoveryFirst.bridge.installMissingDependencies()).resolves.toBe(false);
    expect(recoveryFirst.launchDependencyInstall).not.toHaveBeenCalled();
    modal.resolve(undefined);
    await expect(recovery).resolves.toBe(false);
  });

  it("uses the exact warning and clears only after exact-token validation", async () => {
    const { bridge, raw, target } = createRecoveryHarness();
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(true);

    expect(warning).toHaveBeenCalledWith(
      `Revalidate runtime dependencies in ${target.environment.executable}?`,
      {
        modal: true,
        detail:
          "Open Wrangler found an interrupted dependency change. Revalidation waits for any package writer to exit, imports and version-checks the recorded dependencies, and clears the retained recovery marker only if every check succeeds. It does not install, remove, or overwrite packages."
      },
      "Revalidate"
    );
    expect(startDependencyGuardStatus).toHaveBeenCalledTimes(2);
    expect(startDependencyGuardValidation).toHaveBeenCalledWith(target.environment, TEST_DEPENDENCY_TOKEN, {
      helperPath: join("/extension", "python", "openwrangler_runtime", "dependency_guard.py")
    });
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(0);
    expect(raw.dependencyMutations.size).toBe(0);
    await vi.waitFor(() => expect(raw.dependencyRecoveryOperation).toBeUndefined());
    expect(information).toHaveBeenCalledWith("Open Wrangler runtime dependencies were revalidated.");
  });

  it("quiesces the package-root runtime before the second status and validation", async () => {
    const { bridge, raw, target } = createRecoveryHarness();
    const runtime = raw.runtimeSlots.get(target.selection.key)!;
    const process = new LifecycleChildProcess();
    runtime.process = process as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection: target.selection, environment: target.environment };
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);

    const recovery = bridge.revalidateRuntimeDependencies();
    await vi.waitFor(() => expect(process.stdin.end).toHaveBeenCalledOnce());
    expect(startDependencyGuardStatus).toHaveBeenCalledOnce();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    process.emit("exit", 0, null);

    await expect(recovery).resolves.toBe(true);
    expect(startDependencyGuardStatus).toHaveBeenCalledTimes(2);
    expect(startDependencyGuardValidation).toHaveBeenCalledOnce();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("rejects selection replacement while the modal is open", async () => {
    const { bridge, raw, target } = createRecoveryHarness();
    const modal = deferred<"Revalidate" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    const recovery = bridge.revalidateRuntimeDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());
    raw.environmentSelections.set(
      target.selection.key,
      testEnvironmentSelection(target.selection.key, target.environment, {
        epoch: target.selection.epoch + 1
      })
    );
    modal.resolve("Revalidate");

    await expect(recovery).resolves.toBe(false);
    expect(startDependencyGuardStatus).toHaveBeenCalledOnce();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
  });

  it("rechecks trust after the modal before quiescence or another helper", async () => {
    const { bridge, raw } = createRecoveryHarness();
    const modal = deferred<"Revalidate" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    const recovery = bridge.revalidateRuntimeDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());
    setWorkspaceTrust(false);
    modal.resolve("Revalidate");

    await expect(recovery).resolves.toBe(false);
    expect(startDependencyGuardStatus).toHaveBeenCalledOnce();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
  });

  it("rejects full environment identity drift after confirmation", async () => {
    const { bridge, target } = createRecoveryHarness();
    const changed = {
      ...target.environment,
      executableIdentity: {
        ...target.environment.executableIdentity,
        ctimeNs: String(BigInt(target.environment.executableIdentity.ctimeNs) + 1n)
      }
    };
    vi.mocked(pythonEnvironment.resolvePythonEnvironment)
      .mockResolvedValueOnce(target.environment as pythonEnvironment.PythonEnvironment)
      .mockResolvedValueOnce(changed as pythonEnvironment.PythonEnvironment);
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);

    expect(startDependencyGuardStatus).toHaveBeenCalledOnce();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
  });

  it("requires a new invocation and modal for a newly observed token", async () => {
    const nextToken = "22222222-2222-4222-8222-222222222222";
    const { bridge, raw } = createRecoveryHarness();
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    vi.mocked(startDependencyGuardStatus).mockImplementationOnce((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.resolve({
          protocol: DEPENDENCY_GUARD_PROTOCOL,
          kind: "status",
          state: "dirty",
          token: nextToken
        })
      )
    );

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);
    expect(warning).not.toHaveBeenCalled();
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([expect.objectContaining({ token: nextToken })]);

    vi.mocked(startDependencyGuardStatus).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.resolve({
          protocol: DEPENDENCY_GUARD_PROTOCOL,
          kind: "status",
          state: "dirty",
          token: nextToken
        })
      )
    );
    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(true);
    expect(warning).toHaveBeenCalledOnce();
    expect(startDependencyGuardValidation).toHaveBeenCalledWith(expect.anything(), nextToken, expect.anything());
  });

  it("retains a changed post-modal token and permits a direct confirmed retry", async () => {
    const nextToken = "33333333-3333-4333-8333-333333333333";
    const { bridge, raw } = createRecoveryHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    vi.mocked(startDependencyGuardStatus)
      .mockImplementationOnce((environment) =>
        ownedDependencyGuardCommand<DependencyGuardStatus>(
          "status",
          environment.executable,
          Promise.resolve({
            protocol: DEPENDENCY_GUARD_PROTOCOL,
            kind: "status",
            state: "dirty",
            token: TEST_DEPENDENCY_TOKEN
          })
        )
      )
      .mockImplementationOnce((environment) =>
        ownedDependencyGuardCommand<DependencyGuardStatus>(
          "status",
          environment.executable,
          Promise.resolve({
            protocol: DEPENDENCY_GUARD_PROTOCOL,
            kind: "status",
            state: "dirty",
            token: nextToken
          })
        )
      );

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    expect(raw.dependencyMutations.size).toBe(0);
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([
      expect.objectContaining({ token: nextToken, selectionDetached: true })
    ]);

    vi.mocked(startDependencyGuardStatus).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.resolve({
          protocol: DEPENDENCY_GUARD_PROTOCOL,
          kind: "status",
          state: "dirty",
          token: nextToken
        })
      )
    );
    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(true);
    expect(startDependencyGuardValidation).toHaveBeenCalledWith(expect.anything(), nextToken, expect.anything());
  });

  it.each(["before confirmation", "after confirmation"] as const)(
    "clears an exact clean blocker %s but never reports validation success",
    async (phase) => {
      const { bridge, raw } = createRecoveryHarness();
      const clean = {
        protocol: DEPENDENCY_GUARD_PROTOCOL,
        kind: "status",
        state: "clean",
        token: null
      } as const;
      if (phase === "before confirmation") {
        vi.mocked(startDependencyGuardStatus).mockImplementationOnce((environment) =>
          ownedDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable, Promise.resolve(clean))
        );
      } else {
        vi.mocked(startDependencyGuardStatus).mockImplementationOnce((environment) =>
          ownedDependencyGuardCommand<DependencyGuardStatus>(
            "status",
            environment.executable,
            Promise.resolve({
              protocol: DEPENDENCY_GUARD_PROTOCOL,
              kind: "status",
              state: "dirty",
              token: TEST_DEPENDENCY_TOKEN
            })
          )
        );
        vi.mocked(startDependencyGuardStatus).mockImplementationOnce((environment) =>
          ownedDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable, Promise.resolve(clean))
        );
        vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
      }

      await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);

      expect(raw.dependencyEnvironmentUncertainty.size).toBe(0);
      expect(raw.dependencyMutations.size).toBe(0);
      expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    }
  );

  it.each([
    new DependencyGuardCommandError("status", "busy", testPythonExecutablePath("/env/bin/python")),
    new DependencyGuardCommandError("status", "malformed_state", testPythonExecutablePath("/env/bin/python")),
    new DependencyGuardCommandTimeoutError("status", testPythonExecutablePath("/env/bin/python"), 30_000)
  ])("retains the target when a status helper fails safely: $name", async (failure) => {
    const { bridge, raw } = createRecoveryHarness();
    vi.mocked(startDependencyGuardStatus).mockImplementationOnce((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable, Promise.reject(failure))
    );
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    const error = vi.spyOn(vscode.window, "showErrorMessage");

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);

    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
    expect(raw.dependencyMutations.size).toBe(0);
    expect(warning).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
    expect(JSON.stringify(error.mock.calls)).not.toContain(TEST_DEPENDENCY_TOKEN);
  });

  it.each([
    new DependencyGuardCommandError("status", "busy", testPythonExecutablePath("/env/bin/python")),
    new DependencyGuardCommandError("status", "malformed_state", testPythonExecutablePath("/env/bin/python")),
    new DependencyGuardCommandTimeoutError("status", testPythonExecutablePath("/env/bin/python"), 30_000)
  ])("releases the mutation barrier when the post-modal status fails: $name", async (failure) => {
    const { bridge, raw } = createRecoveryHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    vi.mocked(startDependencyGuardStatus)
      .mockImplementationOnce((environment) =>
        ownedDependencyGuardCommand<DependencyGuardStatus>(
          "status",
          environment.executable,
          Promise.resolve({
            protocol: DEPENDENCY_GUARD_PROTOCOL,
            kind: "status",
            state: "dirty",
            token: TEST_DEPENDENCY_TOKEN
          })
        )
      )
      .mockImplementationOnce((environment) =>
        ownedDependencyGuardCommand<DependencyGuardStatus>("status", environment.executable, Promise.reject(failure))
      );

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);

    expect(raw.dependencyMutations.size).toBe(0);
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
  });

  it.each([
    new DependencyGuardCommandError("validate", "busy", testPythonExecutablePath("/env/bin/python")),
    new DependencyGuardCommandError("validate", "malformed_state", testPythonExecutablePath("/env/bin/python")),
    new DependencyGuardCommandTimeoutError("validate", testPythonExecutablePath("/env/bin/python"), 30_000)
  ])("retains the exact target when validator recovery fails: $name", async (failure) => {
    const { bridge, raw } = createRecoveryHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    vi.mocked(startDependencyGuardValidation).mockImplementationOnce((environment) =>
      ownedDependencyGuardCommand<DependencyGuardValidation>(
        "validate",
        environment.executable,
        Promise.reject(failure)
      )
    );

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);

    expect(raw.dependencyMutations.size).toBe(0);
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([
      expect.objectContaining({ token: TEST_DEPENDENCY_TOKEN, selectionDetached: true })
    ]);
  });

  it("retains failed validation, releases its barrier, and permits direct retry", async () => {
    const { bridge, raw } = createRecoveryHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    vi.mocked(startDependencyGuardValidation).mockImplementationOnce((environment) =>
      ownedDependencyGuardCommand<DependencyGuardValidation>(
        "validate",
        environment.executable,
        Promise.reject(
          new DependencyGuardCommandError("validate", "validation_failed", testPythonExecutablePath("/env/bin/python"))
        )
      )
    );

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(false);
    expect(raw.dependencyMutations.size).toBe(0);
    expect([...raw.dependencyEnvironmentUncertainty.values()]).toEqual([
      expect.objectContaining({ token: TEST_DEPENDENCY_TOKEN, selectionDetached: true })
    ]);

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(true);
    expect(startDependencyGuardValidation).toHaveBeenCalledTimes(2);
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(0);
  });

  it("releases recovery single-flight and its mutation barrier without waiting for an error toast", async () => {
    const { bridge, raw } = createRecoveryHarness();
    const neverSettlingToast = new Promise<never>(() => undefined);
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    const error = vi
      .spyOn(vscode.window, "showErrorMessage")
      .mockReturnValue(neverSettlingToast as unknown as Thenable<never>);
    vi.mocked(startDependencyGuardValidation).mockImplementationOnce((environment) =>
      ownedDependencyGuardCommand<DependencyGuardValidation>(
        "validate",
        environment.executable,
        Promise.reject(
          new DependencyGuardCommandError("validate", "validation_failed", testPythonExecutablePath("/env/bin/python"))
        )
      )
    );

    const first = bridge.revalidateRuntimeDependencies();
    const joined = bridge.revalidateRuntimeDependencies();
    expect(joined).toBe(first);
    await expect(Promise.all([first, joined])).resolves.toEqual([false, false]);

    expect(error).toHaveBeenCalledOnce();
    expect(raw.dependencyMutations.size).toBe(0);
    expect(raw.dependencyRecoveryOperation).toBeUndefined();

    await expect(bridge.revalidateRuntimeDependencies()).resolves.toBe(true);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(startDependencyGuardValidation).toHaveBeenCalledTimes(2);
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(0);
  });

  it("lets shutdown win an open modal without status-after-modal, validation, or success", async () => {
    const { bridge, raw } = createRecoveryHarness();
    const modal = deferred<"Revalidate" | undefined>();
    vi.spyOn(vscode.window, "showWarningMessage").mockReturnValue(modal.promise as unknown as Thenable<never>);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const recovery = bridge.revalidateRuntimeDependencies();
    await vi.waitFor(() => expect(vscode.window.showWarningMessage).toHaveBeenCalledOnce());
    await expect(bridge.shutdown()).resolves.toBeUndefined();
    modal.resolve("Revalidate");

    await expect(recovery).resolves.toBe(false);
    expect(startDependencyGuardStatus).toHaveBeenCalledOnce();
    expect(startDependencyGuardValidation).not.toHaveBeenCalled();
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
    expect(information).not.toHaveBeenCalledWith("Open Wrangler runtime dependencies were revalidated.");
  });

  it("ignores a successful validation completion that arrives after shutdown", async () => {
    const validation = controlledDependencyGuardCommand<DependencyGuardValidation>(
      "validate",
      testPythonExecutablePath("/env/bin/python")
    );
    vi.mocked(startDependencyGuardValidation).mockReturnValueOnce(validation.command);
    const { bridge, raw } = createRecoveryHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const recovery = bridge.revalidateRuntimeDependencies();
    await vi.waitFor(() => expect(startDependencyGuardValidation).toHaveBeenCalledOnce());
    expect(raw.activeDependencyGuardCommands?.size).toBe(1);
    await expect(bridge.shutdown()).resolves.toBeUndefined();
    expect(validation.command.unref).toHaveBeenCalledOnce();
    expect(validation.command.didClose()).toBe(false);
    validation.closeSuccessfully({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "validated",
      token: TEST_DEPENDENCY_TOKEN
    });

    await expect(recovery).resolves.toBe(false);
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    await vi.waitFor(() => expect(raw.activeDependencyGuardCommands?.size).toBe(0));
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
    expect(information).not.toHaveBeenCalledWith("Open Wrangler runtime dependencies were revalidated.");
  });

  it("ignores exact validation that completes after the authorized selection changes", async () => {
    const validation = deferred<DependencyGuardValidation>();
    const { bridge, raw } = createRecoveryHarness();
    vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue("Revalidate" as never);
    vi.mocked(startDependencyGuardValidation).mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardValidation>("validate", environment.executable, validation.promise)
    );
    const information = vi.spyOn(vscode.window, "showInformationMessage");

    const recovery = bridge.revalidateRuntimeDependencies();
    await vi.waitFor(() => expect(startDependencyGuardValidation).toHaveBeenCalledOnce());
    bridge.clearRuntimeSelection();
    validation.resolve({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "validated",
      token: TEST_DEPENDENCY_TOKEN
    });

    await expect(recovery).resolves.toBe(false);
    await vi.waitFor(() => expect(raw.dependencyMutations.size).toBe(0));
    expect(raw.dependencyEnvironmentUncertainty.size).toBe(1);
    expect(information).not.toHaveBeenCalledWith("Open Wrangler runtime dependencies were revalidated.");
  });
});
