import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DependencyInstallError } from "../extension/dependencyInstaller";
import {
  LifecycleChildProcess,
  TEST_DEPENDENCIES,
  createDependencyHarness,
  setWorkspaceTrust
} from "./pythonBridge.testSupport";

vi.mock("../extension/pythonEnvironment", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../extension/pythonEnvironment")>();
  return {
    ...actual,
    probeDependencies: vi.fn(),
    resolvePythonEnvironment: vi.fn()
  };
});

describe("PythonBridge dependency installation", () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let warningSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setWorkspaceTrust(true);
    infoSpy = vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined);
    warningSpy = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    errorSpy = vi.spyOn(vscode.window, "showErrorMessage").mockResolvedValue(undefined);
  });

  afterEach(() => {
    setWorkspaceTrust(true);
    vi.restoreAllMocks();
  });

  it("enforces Workspace Trust before prompting or installing", async () => {
    const { bridge, installDependencies } = createDependencyHarness();
    setWorkspaceTrust(false);

    await expect(bridge.installMissingDependencies()).resolves.toBe(false);
    expect(errorSpy).toHaveBeenCalledWith("Trust this workspace before installing Python dependencies.");
    expect(warningSpy).not.toHaveBeenCalled();
    expect(installDependencies).not.toHaveBeenCalled();
  });

  it("reports when there are no unresolved missing dependencies", async () => {
    const { bridge, raw, installDependencies } = createDependencyHarness();
    raw.lastMissingDependencies = undefined;

    await expect(bridge.installMissingDependencies()).resolves.toBe(false);
    expect(infoSpy).toHaveBeenCalledWith("Open Wrangler has no unresolved runtime dependencies.");
    expect(installDependencies).not.toHaveBeenCalled();
  });

  it("prompts with exact requirements and installs only when the user clicks Install", async () => {
    const { bridge, raw, installDependencies } = createDependencyHarness();
    const expectedEnv = raw.lastMissingDependencies!.environment;

    warningSpy.mockResolvedValueOnce(undefined);
    await expect(bridge.installMissingDependencies()).resolves.toBe(false);
    expect(installDependencies).not.toHaveBeenCalled();

    warningSpy.mockResolvedValueOnce("Install" as never);
    await expect(bridge.installMissingDependencies()).resolves.toBe(true);
    expect(installDependencies).toHaveBeenCalledOnce();
    expect(installDependencies.mock.calls[0]?.[0]).toEqual(expectedEnv);
    expect(installDependencies.mock.calls[0]?.[1]).toEqual(TEST_DEPENDENCIES);
    expect(raw.lastMissingDependencies).toBeUndefined();

    await expect(bridge.installMissingDependencies()).resolves.toBe(false);
  });

  it("joins concurrent install invocations to a single modal and pip run", async () => {
    const { bridge, installDependencies } = createDependencyHarness();
    let resolveModal!: (value: unknown) => void;
    warningSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveModal = resolve;
        }) as never
    );

    const first = bridge.installMissingDependencies();
    const second = bridge.installMissingDependencies();
    resolveModal("Install");

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(warningSpy).toHaveBeenCalledOnce();
    expect(installDependencies).toHaveBeenCalledOnce();
  });

  it("surfaces pip stderr diagnostics and logs them to the output channel on failure", async () => {
    const { bridge, raw, installDependencies } = createDependencyHarness(
      vi.fn(async () => {
        throw new DependencyInstallError("pip install exited with code 1.", "ERROR: No matching distribution found");
      })
    );
    warningSpy.mockResolvedValueOnce("Install" as never);

    await expect(bridge.installMissingDependencies()).rejects.toThrow("pip install exited with code 1.");
    expect(raw.output.appendLine).toHaveBeenCalledWith(
      expect.stringContaining("ERROR: No matching distribution found")
    );
    expect(installDependencies).toHaveBeenCalledOnce();
    expect(raw.dependencyMutations.size).toBe(0);
  });

  it("stops active runtime processes on the same package root before running pip", async () => {
    const { bridge, raw, installDependencies } = createDependencyHarness();
    const target = raw.lastMissingDependencies!;
    const runtime = raw.runtimeSlots.get(target.selection.key)!;
    const child = new LifecycleChildProcess();
    runtime.process = child as unknown as ChildProcessWithoutNullStreams;
    runtime.processSelection = { selection: target.selection, environment: target.environment };

    const stopSpy = vi.spyOn(raw, "stopRuntime").mockImplementation((slot) => {
      slot.process = undefined;
      slot.processStop = Promise.resolve();
    });
    warningSpy.mockResolvedValueOnce("Install" as never);

    await expect(bridge.installMissingDependencies()).resolves.toBe(true);
    expect(stopSpy).toHaveBeenCalledWith(runtime, expect.stringContaining("installing packages"));
    expect(installDependencies).toHaveBeenCalledOnce();
  });
});
