import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DependencyInstallError,
  installPythonDependencies,
  probePythonDependencies,
  type DependencyCommandExecutor
} from "../extension/dependencyInstaller";
import type { PythonEnvironment } from "../extension/pythonEnvironment";
import type { PythonDependency } from "../extension/pythonEnvironmentModel";

const ENVIRONMENT: PythonEnvironment = {
  executable: path.resolve("/env/bin/python"),
  executableIdentity: { device: "1", inode: "2", size: "100", mtimeNs: "1", ctimeNs: "1" },
  version: "3.15.0",
  packageRoot: path.resolve("/env"),
  packageRootIdentity: { device: "1", inode: "3" },
  source: "configuration"
};

const POLARS: PythonDependency = {
  importModule: "polars",
  distribution: "polars",
  installSpec: "polars>=1.35.2,!=1.44.0",
  minimumVersion: "1.35.2"
};

describe("dependencyInstaller", () => {
  it("probes dependencies via the standalone helper and decodes supported flags", async () => {
    const execute = vi.fn<DependencyCommandExecutor>(async (_exe, args, options) => {
      expect(args).toEqual(["-I", "/ext/dependency_guard.py", "probe"]);
      const request = JSON.parse(options.input) as { dependencies: Array<{ distribution: string }> };
      expect(request.dependencies.map((d) => d.distribution)).toEqual(["polars"]);
      return { stdout: '{"ok":true,"supported":[true]}\n', stderr: "", exitCode: 0 };
    });

    const result = await probePythonDependencies(ENVIRONMENT, [POLARS], {
      helperPath: "/ext/dependency_guard.py",
      execute
    });
    expect(result).toEqual({ supported: [true] });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("rejects malformed probe output with a clear diagnostic", async () => {
    const execute = vi.fn<DependencyCommandExecutor>(async () => ({
      stdout: "not-json\n",
      stderr: "Traceback: boom",
      exitCode: 1
    }));

    await expect(
      probePythonDependencies(ENVIRONMENT, [POLARS], {
        helperPath: "/ext/dependency_guard.py",
        execute
      })
    ).rejects.toThrow(/Traceback: boom/);
  });

  it("installs dependencies and succeeds when helper returns ok", async () => {
    const execute = vi.fn<DependencyCommandExecutor>(async (_exe, args) => {
      expect(args).toEqual(["-I", "/ext/dependency_guard.py", "install"]);
      return { stdout: '{"ok":true}\n', stderr: "", exitCode: 0 };
    });

    await expect(
      installPythonDependencies(ENVIRONMENT, [POLARS], {
        helperPath: "/ext/dependency_guard.py",
        execute
      })
    ).resolves.toBeUndefined();
  });

  it("throws DependencyInstallError with captured pip output when install fails", async () => {
    const execute = vi.fn<DependencyCommandExecutor>(async () => ({
      stdout:
        '{"ok":false,"code":"pip_failed","message":"pip install exited with code 1.","output":"ERROR: ResolutionImpossible"}\n',
      stderr: "",
      exitCode: 1
    }));

    await expect(
      installPythonDependencies(ENVIRONMENT, [POLARS], {
        helperPath: "/ext/dependency_guard.py",
        execute
      })
    ).rejects.toMatchObject({
      name: "DependencyInstallError",
      message: "pip install exited with code 1.",
      output: "ERROR: ResolutionImpossible"
    } satisfies Partial<DependencyInstallError>);
  });
});
