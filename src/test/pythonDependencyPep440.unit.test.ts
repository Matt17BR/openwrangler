import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  classifyDependencyProbe,
  probeDependencies,
  PYTHON_DEPENDENCY_VERSION_MAX_LENGTH,
  type PythonEnvironment
} from "../extension/pythonEnvironment";
import type { PythonDependency } from "../extension/pythonEnvironmentModel";

const execFileAsync = promisify(execFile);

interface VersionContract {
  maximumVersionLength: number;
  dependency: PythonDependency;
  cases: { name: string; version: string; supported: boolean }[];
}

describe("selected-interpreter PEP 440 dependency probing", () => {
  it("trusts only the selected interpreter's compatibility decision", () => {
    const dependency = contract().dependency;
    expect(classifyDependencyProbe([dependency], [true])).toEqual({
      missing: []
    });
    for (const observed of [false, "true"] as const) {
      expect(classifyDependencyProbe([dependency], [observed] as readonly boolean[])).toEqual({
        missing: [dependency.installSpec]
      });
    }
    const ordered = [dependency, { ...dependency, installSpec: "middle" }, { ...dependency, installSpec: "last" }];
    expect(classifyDependencyProbe(ordered, [false, true, false])).toEqual({
      missing: [dependency.installSpec, "last"]
    });
  });

  it("matches the post-install PEP 440 contract in a real isolated probe", async () => {
    const fixture = contract();
    expect(fixture.maximumVersionLength).toBe(PYTHON_DEPENDENCY_VERSION_MAX_LENGTH);
    const root = await mkdtemp(path.join(tmpdir(), "openwrangler-pep440-probe-"));
    try {
      const environmentRoot = path.join(root, "venv");
      await execFileAsync(selectedPython(), ["-m", "venv", "--without-pip", environmentRoot], { timeout: 30_000 });
      const executable = path.join(
        environmentRoot,
        process.platform === "win32" ? "Scripts" : "bin",
        process.platform === "win32" ? "python.exe" : "python"
      );
      const { stdout } = await execFileAsync(
        executable,
        [
          "-I",
          "-c",
          [
            "import json,os,sys,sysconfig",
            "executable=os.path.abspath(sys.executable); root=os.path.realpath(os.path.abspath(sys.prefix))",
            "e=os.stat(executable); r=os.stat(root)",
            "print(json.dumps({'purelib':sysconfig.get_path('purelib'),'environment':{",
            "'executable':executable,'executableIdentity':{",
            "'device':str(e.st_dev),'inode':str(e.st_ino),'size':str(e.st_size),",
            "'mtimeNs':str(e.st_mtime_ns),'ctimeNs':str(e.st_ctime_ns)},",
            "'version':'.'.join(str(p) for p in sys.version_info[:3]),",
            "'packageRoot':root,'packageRootIdentity':{'device':str(r.st_dev),'inode':str(r.st_ino)},",
            "'source':'configuration'}}))"
          ].join("\n")
        ],
        { timeout: 10_000 }
      );
      const { purelib, environment } = JSON.parse(stdout) as {
        purelib: string;
        environment: PythonEnvironment;
      };
      const probe = (dependencies: readonly PythonDependency[]) =>
        probeDependencies(
          environment,
          dependencies,
          path.join(process.cwd(), "python", "openwrangler_runtime", "dependency_guard.py")
        );
      const modulePath = path.join(purelib, `${fixture.dependency.importModule}.py`);
      const metadataRoot = path.join(purelib, `${fixture.dependency.importModule}-0.dist-info`);
      await mkdir(metadataRoot);
      const metadataPath = path.join(metadataRoot, "METADATA");
      await writeFile(
        metadataPath,
        ["Metadata-Version: 2.1", `Name: ${fixture.dependency.distribution}`, "Version: 1.5.4", ""].join("\n"),
        "utf8"
      );
      await expect(probe([fixture.dependency]), "missing import module").resolves.toEqual({
        missing: [fixture.dependency.installSpec]
      });

      await writeFile(modulePath, "VALUE = 1\n", "utf8");
      for (const entry of fixture.cases) {
        await writeFile(
          metadataPath,
          ["Metadata-Version: 2.1", `Name: ${fixture.dependency.distribution}`, `Version: ${entry.version}`, ""].join(
            "\n"
          ),
          "utf8"
        );
        await expect(probe([fixture.dependency]), entry.name).resolves.toEqual(
          entry.supported ? { missing: [] } : { missing: [fixture.dependency.installSpec] }
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

function contract(): VersionContract {
  return JSON.parse(
    readFileSync(path.join(process.cwd(), "fixtures", "dependency-version-contract.json"), "utf8")
  ) as VersionContract;
}

function selectedPython(): string {
  return (
    process.env.OPEN_WRANGLER_TEST_PYTHON ??
    process.env.OPEN_WRANGLER_PYTHON ??
    (process.platform === "win32" ? "python" : "python3")
  );
}
