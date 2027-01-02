import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SYSTEM_PYTHON_CANDIDATES,
  PYTHON_ENVIRONMENT_RESOLUTION_TIMEOUT_MS,
  PythonEnvironmentApiBroker,
  PythonEnvironmentApiBrokerDisposedError,
  PythonEnvironmentResolutionCancelledError,
  PythonEnvironmentResolutionSupersededError,
  PythonEnvironmentResolutionTimeoutError,
  PythonEnvironmentResolutionWorkspaceTrustError,
  PythonEnvironmentUnavailableError,
  resolvePythonEnvironment,
  type PythonEnvironmentProcessExecutor,
  type PythonEnvironmentResolutionClock
} from "../extension/pythonEnvironment";

describe("bounded Python environment resolution", () => {
  beforeEach(() => {
    vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: <T>(_key: string, fallback: T): T => fallback
    } as vscode.WorkspaceConfiguration);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("applies one aggregate deadline to Python-extension activation and ignores its late completion", async () => {
    const clock = new VirtualClock();
    const activation = deferred<unknown>();
    const executeProcess = vi.fn<PythonEnvironmentProcessExecutor>();
    const activate = vi.fn(() => activation.promise);
    mockExtensionLookup({ activate } as unknown as vscode.Extension<unknown>);
    const broker = new PythonEnvironmentApiBroker();

    const resolution = resolvePythonEnvironment(context(), undefined, broker, {
      clock,
      executeProcess
    });
    await flushMicrotasks();
    expect(activate).toHaveBeenCalledOnce();

    await clock.advance(PYTHON_ENVIRONMENT_RESOLUTION_TIMEOUT_MS);
    await expect(resolution).rejects.toBeInstanceOf(PythonEnvironmentResolutionTimeoutError);

    activation.resolve(pythonApi("/late/python"));
    await flushMicrotasks();
    expect(executeProcess).not.toHaveBeenCalled();
    broker.dispose();
  });

  it("bounds selected-environment resolution under the same activation budget", async () => {
    const clock = new VirtualClock();
    const selected = deferred<{ executable: { uri: vscode.Uri } }>();
    mockExtensionLookup({
      activate: vi.fn(async () => pythonApi("/selected/python", () => selected.promise))
    } as unknown as vscode.Extension<unknown>);
    const broker = new PythonEnvironmentApiBroker();

    const resolution = resolvePythonEnvironment(context(), undefined, broker, { clock });
    await flushMicrotasks();
    await clock.advance(PYTHON_ENVIRONMENT_RESOLUTION_TIMEOUT_MS);

    await expect(resolution).rejects.toBeInstanceOf(PythonEnvironmentResolutionTimeoutError);
    selected.resolve({ executable: { uri: vscode.Uri.file("/selected/python") } });
    broker.dispose();
  });

  it("does not begin API activation after configuration lookup makes the attempt terminal", async () => {
    const state = { trusted: true };
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: <T>(_key: string, fallback: T): T => {
        state.trusted = false;
        return fallback;
      }
    } as vscode.WorkspaceConfiguration);
    const activate = vi.fn();
    mockExtensionLookup({ activate } as unknown as vscode.Extension<unknown>);

    await expect(
      resolvePythonEnvironment(context(), undefined, undefined, {
        isTrusted: () => state.trusted
      })
    ).rejects.toBeInstanceOf(PythonEnvironmentResolutionWorkspaceTrustError);
    expect(activate).not.toHaveBeenCalled();
  });

  it("does not begin selected-environment resolution after synchronous selection makes the attempt terminal", async () => {
    const state = { current: true };
    const resolveEnvironment = vi.fn();
    mockExtensionLookup({
      isActive: true,
      exports: {
        environments: {
          getActiveEnvironmentPath: vi.fn(() => {
            state.current = false;
            return { id: "selected", path: "/selected/python" };
          }),
          resolveEnvironment,
          onDidChangeActiveEnvironmentPath: vi.fn(() => ({ dispose: vi.fn() }))
        }
      },
      activate: vi.fn()
    } as unknown as vscode.Extension<unknown>);

    await expect(
      resolvePythonEnvironment(context(), undefined, undefined, {
        isCurrent: () => state.current
      })
    ).rejects.toBeInstanceOf(PythonEnvironmentResolutionSupersededError);
    expect(resolveEnvironment).not.toHaveBeenCalled();
  });

  it("absorbs abandoned API rejection when its synchronous call makes the attempt terminal", async () => {
    const state = { current: true };
    const abandonedFailure = new Error("abandoned selected-environment failure");
    const resolveEnvironment = vi.fn(() => {
      state.current = false;
      return Promise.reject(abandonedFailure);
    });
    mockExtensionLookup({
      isActive: true,
      exports: {
        environments: {
          getActiveEnvironmentPath: vi.fn(() => ({ id: "selected", path: "/selected/python" })),
          resolveEnvironment,
          onDidChangeActiveEnvironmentPath: vi.fn(() => ({ dispose: vi.fn() }))
        }
      },
      activate: vi.fn()
    } as unknown as vscode.Extension<unknown>);
    const executeProcess = vi.fn<PythonEnvironmentProcessExecutor>();

    await expect(
      resolvePythonEnvironment(context(), undefined, undefined, {
        executeProcess,
        isCurrent: () => state.current
      })
    ).rejects.toBeInstanceOf(PythonEnvironmentResolutionSupersededError);
    await flushMicrotasks();
    expect(resolveEnvironment).toHaveBeenCalledOnce();
    expect(executeProcess).not.toHaveBeenCalled();
  });

  it("stops after a Windows launcher consumes the aggregate deadline", async () => {
    mockExtensionLookup();
    const clock = new VirtualClock();
    const launcher = deferred<{ stdout: string; stderr: string }>();
    const executeProcess = vi.fn<PythonEnvironmentProcessExecutor>(() => launcher.promise);

    const resolution = resolvePythonEnvironment(context(), undefined, undefined, {
      clock,
      environment: { Path: "C:\\Tools" },
      executeProcess,
      isExecutable: (candidate) => candidate.toLocaleLowerCase("en-US") === "c:\\tools\\py.exe",
      platform: "win32"
    });
    await flushMicrotasks();
    expect(executeProcess).toHaveBeenCalledOnce();

    await clock.advance(PYTHON_ENVIRONMENT_RESOLUTION_TIMEOUT_MS);
    await expect(resolution).rejects.toBeInstanceOf(PythonEnvironmentResolutionTimeoutError);
    launcher.resolve({
      stdout: " -3.14-64 C:\\Python314\\python.exe",
      stderr: ""
    });
    await flushMicrotasks();
    expect(executeProcess).toHaveBeenCalledOnce();
  });

  it("ranks, deduplicates, and caps Windows candidates before executable checks or probes", async () => {
    mockExtensionLookup();
    const clock = new VirtualClock();
    const listing = [
      " -3.12t C:\\Python12t\\python.exe",
      " -3.14t C:\\Python14t\\python.exe",
      " -3.14 C:\\Python14B\\python.exe",
      " -3.14 C:\\Python14A\\python.exe",
      " -3.14 C:\\PYTHON14A\\PYTHON.EXE",
      ...Array.from({ length: 20 }, (_, index) => ` -3.13 C:\\Python13-${String(index).padStart(2, "0")}\\python.exe`)
    ].join("\r\n");
    const checked: string[] = [];
    const probed: string[] = [];
    const executeProcess: PythonEnvironmentProcessExecutor = async (executable, arguments_) => {
      if (arguments_[0] === "-0p") return { stdout: listing, stderr: "" };
      probed.push(executable);
      throw new Error("candidate failed");
    };

    await expect(
      resolvePythonEnvironment(context(), undefined, undefined, {
        clock,
        environment: { Path: "C:\\Tools" },
        executeProcess,
        isExecutable: (candidate) => {
          checked.push(candidate);
          return true;
        },
        platform: "win32"
      })
    ).rejects.toThrow("No compatible Python");

    expect(probed).toHaveLength(MAX_SYSTEM_PYTHON_CANDIDATES);
    expect(probed.slice(0, 3)).toEqual([
      "C:\\Python14A\\python.exe",
      "C:\\Python14B\\python.exe",
      "C:\\Python14t\\python.exe"
    ]);
    expect(probed).not.toContain("C:\\PYTHON14A\\PYTHON.EXE");
    expect(new Set(checked.filter((candidate) => !candidate.toLocaleLowerCase("en-US").endsWith("\\py.exe")))).toEqual(
      new Set(probed)
    );
    expect(new Set(probed)).toHaveLength(MAX_SYSTEM_PYTHON_CANDIDATES);
  });

  it("reduces every command ceiling to the remaining shared budget", async () => {
    mockExtensionLookup();
    const clock = new VirtualClock();
    const listing = Array.from({ length: 4 }, (_, index) => ` -3.14 C:\\Python${index}\\python.exe`).join("\r\n");
    const observedTimeouts: number[] = [];
    let command = 0;
    const executeProcess: PythonEnvironmentProcessExecutor = (_executable, arguments_, options) => {
      observedTimeouts.push(options.timeout);
      command += 1;
      if (arguments_[0] === "-0p") {
        return settleAfter(clock, 9_000, { stdout: listing, stderr: "" });
      }
      return rejectAfter(clock, command === 2 ? 10_000 : command === 3 ? 10_000 : 1_000);
    };
    const resolution = resolvePythonEnvironment(context(), undefined, undefined, {
      clock,
      environment: { Path: "C:\\Tools" },
      executeProcess,
      isExecutable: () => true,
      platform: "win32"
    });

    await clock.advance(9_000);
    await clock.advance(10_000);
    await clock.advance(10_000);
    await clock.advance(1_000);

    await expect(resolution).rejects.toBeInstanceOf(PythonEnvironmentResolutionTimeoutError);
    expect(observedTimeouts.slice(0, 3)).toEqual([10_000, 10_000, 10_000]);
    expect(observedTimeouts[3]).toBeGreaterThan(0);
    expect(observedTimeouts[3]).toBeLessThanOrEqual(1_000);
  });

  it("allows exactly one wrapper re-probe inside the aggregate budget", async () => {
    setConfiguredPython("/wrapper/python");
    const executeProcess = vi
      .fn<PythonEnvironmentProcessExecutor>()
      .mockResolvedValueOnce({ stdout: probePayload("/env/bin/python"), stderr: "" })
      .mockResolvedValueOnce({ stdout: probePayload("/env/bin/python"), stderr: "" });

    const environment = await resolvePythonEnvironment(context(), undefined, undefined, {
      executeProcess,
      isExecutable: () => true,
      pathExists: () => true,
      platform: "linux"
    });

    expect(environment.executable).toBe("/env/bin/python");
    expect(executeProcess).toHaveBeenCalledTimes(2);
    expect(executeProcess.mock.calls[0]?.[0]).toBe("/wrapper/python");
    expect(executeProcess.mock.calls[1]?.[0]).toBe("/env/bin/python");
  });

  it("distinguishes exhausted unconfigured discovery from a failed explicit interpreter pin", async () => {
    mockExtensionLookup(undefined);
    const failure = Object.assign(new Error("executable not found"), { code: "ENOENT" });
    const executeProcess = vi.fn<PythonEnvironmentProcessExecutor>().mockRejectedValue(failure);
    const control = { executeProcess, platform: "linux" as const, isExecutable: () => true, pathExists: () => true };
    await expect(resolvePythonEnvironment(context(), undefined, undefined, control)).rejects.toBeInstanceOf(
      PythonEnvironmentUnavailableError
    );
    setConfiguredPython("/pinned/python");
    await expect(resolvePythonEnvironment(context(), undefined, undefined, control)).rejects.not.toBeInstanceOf(
      PythonEnvironmentUnavailableError
    );
  });

  it.each([
    { name: "malformed JSON", stdout: "not JSON" },
    { name: "invalid identity", stdout: probePayload("/selected/python").replace('"size":"16384"', '"size":"0"') }
  ])("does not classify an exhausted malformed probe as interpreter absence: $name", async ({ stdout }) => {
    mockExtensionLookup({
      isActive: true,
      exports: pythonApi("/selected/python"),
      activate: vi.fn()
    } as unknown as vscode.Extension<unknown>);
    const executeProcess = vi
      .fn<PythonEnvironmentProcessExecutor>()
      .mockResolvedValueOnce({ stdout, stderr: "" })
      .mockRejectedValue(Object.assign(new Error("executable not found"), { code: "ENOENT" }));
    const failure = await resolvePythonEnvironment(context(), undefined, undefined, {
      executeProcess,
      platform: "linux",
      isExecutable: () => true,
      pathExists: () => true
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(PythonEnvironmentUnavailableError);
    expect((failure as Error).message).toContain("Python environment probe");
    expect(executeProcess).toHaveBeenCalledTimes(3);
  });

  it("still uses a valid system alternative after an unexpected selected-interpreter probe failure", async () => {
    mockExtensionLookup({
      isActive: true,
      exports: pythonApi("/selected/python"),
      activate: vi.fn()
    } as unknown as vscode.Extension<unknown>);
    const executeProcess = vi
      .fn<PythonEnvironmentProcessExecutor>()
      .mockResolvedValueOnce({ stdout: "not JSON", stderr: "" })
      .mockImplementation(async (executable) => ({ stdout: probePayload(executable), stderr: "" }));
    const resolved = await resolvePythonEnvironment(context(), undefined, undefined, {
      executeProcess,
      platform: "linux",
      isExecutable: () => true,
      pathExists: () => true
    });
    expect(resolved.source).toBe("system");
    expect(resolved.executable).toBe(executeProcess.mock.calls[1]?.[0]);
    expect(executeProcess).toHaveBeenCalledTimes(2);
  });

  it("cancels a pending attempt without launching fallback candidates", async () => {
    const activation = deferred<unknown>();
    mockExtensionLookup({
      activate: vi.fn(() => activation.promise)
    } as unknown as vscode.Extension<unknown>);
    const controller = new AbortController();
    const executeProcess = vi.fn<PythonEnvironmentProcessExecutor>();
    const resolution = resolvePythonEnvironment(context(), undefined, undefined, {
      executeProcess,
      signal: controller.signal
    });

    controller.abort(new PythonEnvironmentResolutionCancelledError());
    await expect(resolution).rejects.toBeInstanceOf(PythonEnvironmentResolutionCancelledError);
    activation.resolve(pythonApi("/late/python"));
    await flushMicrotasks();
    expect(executeProcess).not.toHaveBeenCalled();
  });

  it("settles immediately when the shared API broker is disposed", async () => {
    const activation = deferred<unknown>();
    mockExtensionLookup({
      activate: vi.fn(() => activation.promise)
    } as unknown as vscode.Extension<unknown>);
    const broker = new PythonEnvironmentApiBroker();
    const resolution = resolvePythonEnvironment(context(), undefined, broker);

    broker.dispose();
    await expect(resolution).rejects.toBeInstanceOf(PythonEnvironmentApiBrokerDisposedError);
  });

  it.each([
    {
      name: "Workspace Trust loss",
      error: PythonEnvironmentResolutionWorkspaceTrustError,
      reason: () => new PythonEnvironmentResolutionWorkspaceTrustError()
    },
    {
      name: "selection supersession",
      error: PythonEnvironmentResolutionSupersededError,
      reason: () => new PythonEnvironmentResolutionSupersededError()
    }
  ])("aborts immediately on $name while activation is pending without polling", async ({ error, reason }) => {
    const clock = new VirtualClock();
    const setTimeoutSpy = vi.spyOn(clock, "setTimeout");
    const activation = deferred<unknown>();
    const controller = new AbortController();
    mockExtensionLookup({
      activate: vi.fn(() => activation.promise)
    } as unknown as vscode.Extension<unknown>);
    const resolution = resolvePythonEnvironment(context(), undefined, undefined, {
      clock,
      signal: controller.signal
    });

    await flushMicrotasks();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), PYTHON_ENVIRONMENT_RESOLUTION_TIMEOUT_MS);
    controller.abort(reason());
    await expect(resolution).rejects.toBeInstanceOf(error);
  });

  it("lets the deadline win when a process result arrives at the exact boundary", async () => {
    setConfiguredPython("/env/bin/python");
    const clock = new VirtualClock();
    const executeProcess: PythonEnvironmentProcessExecutor = () =>
      settleAfter(clock, PYTHON_ENVIRONMENT_RESOLUTION_TIMEOUT_MS, {
        stdout: probePayload("/env/bin/python"),
        stderr: ""
      });
    const resolution = resolvePythonEnvironment(context(), undefined, undefined, {
      clock,
      executeProcess,
      isExecutable: () => true,
      pathExists: () => true,
      platform: "linux"
    });

    await clock.advance(PYTHON_ENVIRONMENT_RESOLUTION_TIMEOUT_MS);
    await expect(resolution).rejects.toBeInstanceOf(PythonEnvironmentResolutionTimeoutError);
  });
});

class VirtualClock implements PythonEnvironmentResolutionClock {
  private current = 0;
  private sequence = 0;
  private readonly timers = new Map<number, { callback: () => void; due: number; sequence: number }>();

  now(): number {
    return this.current;
  }

  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const id = ++this.sequence;
    this.timers.set(id, {
      callback,
      due: this.current + Math.max(0, delayMs),
      sequence: id
    });
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    this.timers.delete(handle as unknown as number);
  }

  async advance(milliseconds: number): Promise<void> {
    await flushMicrotasks();
    const target = this.current + milliseconds;
    for (;;) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.due <= target)
        .sort((left, right) => left[1].due - right[1].due || left[1].sequence - right[1].sequence)[0];
      if (!next) break;
      const [id, timer] = next;
      this.timers.delete(id);
      this.current = timer.due;
      timer.callback();
      await flushMicrotasks();
    }
    this.current = target;
    await flushMicrotasks();
  }
}

function context(): vscode.ExtensionContext {
  return { extensionPath: "/extension" } as vscode.ExtensionContext;
}

function mockExtensionLookup(extension?: vscode.Extension<unknown>): void {
  vi.spyOn(vscode.extensions, "getExtension").mockReturnValue(extension);
}

function pythonApi(
  selectedPath: string,
  resolveEnvironment: () => Promise<{ executable: { uri: vscode.Uri } } | undefined> = async () => ({
    executable: { uri: vscode.Uri.file(selectedPath) }
  })
): unknown {
  return {
    environments: {
      getActiveEnvironmentPath: vi.fn(() => ({ id: "selected", path: selectedPath })),
      resolveEnvironment: vi.fn(resolveEnvironment),
      onDidChangeActiveEnvironmentPath: vi.fn(() => ({ dispose: vi.fn() }))
    }
  };
}

function setConfiguredPython(executable: string): void {
  vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
    get: <T>(key: string, fallback: T): T => (key === "pythonPath" ? (executable as T) : fallback)
  } as vscode.WorkspaceConfiguration);
}

function probePayload(executable: string): string {
  return JSON.stringify({
    executable,
    executableIdentity: {
      device: "1",
      inode: "2",
      size: "16384",
      mtimeNs: "1700000000000000000",
      ctimeNs: "1700000000000000001"
    },
    version: [3, 12, 4],
    packageRoot: executable.startsWith("C:\\") ? "C:\\Environment" : "/env",
    packageRootIdentity: {
      device: "1",
      inode: "2"
    }
  });
}

function settleAfter<T>(clock: VirtualClock, delayMs: number, value: T): Promise<T> {
  return new Promise<T>((resolve) => {
    clock.setTimeout(() => resolve(value), delayMs);
  });
}

function rejectAfter(clock: VirtualClock, delayMs: number): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    clock.setTimeout(() => reject(new Error("candidate failed")), delayMs);
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
