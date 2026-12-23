import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { packagedPythonJupyterEditorPlan, resolvePackagedPythonJupyterProfile } from "./packaged-python-jupyter.mjs";
import {
  acceptancePythonProfileModulesForTesting,
  packagedEditorPythonPreflightProfile,
  preflightAcceptancePython
} from "./packaged-python-preflight.mjs";
import {
  createJupyterAcceptanceCoreKernelPython,
  createJupyterAcceptanceKernelPython
} from "./jupyter-acceptance-environment.mjs";

const focusedInput = {
  value: "python-notebooks",
  acceptanceMode: "full",
  jupyterExtensionEnabled: true,
  remoteJupyterEnabled: false,
  requestedEditors: ["vscode"]
};
const notebookVersions = {
  ipykernel: "6.30.1",
  "jupyter-client": "8.9.1",
  pandas: "2.3.3",
  polars: "1.35.2",
  duckdb: "1.5.4",
  pytz: "2026.3.post1"
};

// Package installation is represented at the existing command boundary; real
// temporary paths still pass through production private-root identity checks.
function provisioning(t, { versions = notebookVersions, runtimePresent = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "openwrangler-python-notebook-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "kernel");
  const commands = [];
  const options = {
    containedBy: root,
    environment: { PATH: "" },
    async runCommand(input) {
      commands.push(input);
      if (input.args.includes("venv")) {
        const python = join(input.args.at(-1), process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
        mkdirSync(dirname(python), { recursive: true });
        writeFileSync(python, "private interpreter fixture", { mode: 0o700 });
      }
      if (input.args.includes("-c")) {
        return { stdout: JSON.stringify({ ...versions, openwranglerRuntimePresent: runtimePresent }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    }
  };
  return { root, directory, commands, options };
}

test("focused Python notebooks retains both real journeys and needs only a bootstrap host", () => {
  const profile = resolvePackagedPythonJupyterProfile(focusedInput);
  const plan = packagedPythonJupyterEditorPlan(profile, "vscode", false);
  assert.deepEqual(plan, {
    phases: ["jupyter-deny", "jupyter-allow"],
    remote: false,
    allowSelector: undefined,
    integrationOnly: true
  });
  const host = packagedEditorPythonPreflightProfile({ ...focusedInput, pythonJupyterProfile: profile });
  assert.equal(host, "jupyter-bootstrap");
  assert.deepEqual(acceptancePythonProfileModulesForTesting(host), ["venv", "ensurepip"]);
});

test("only the Linux VS Code core R journey requires the Python file engines", () => {
  const r = { acceptanceMode: "r-jupyter", jupyterExtensionEnabled: true, remoteOnly: false, literateDocuments: false };
  assert.equal(packagedEditorPythonPreflightProfile(r), "jupyter-host");
  const files = packagedEditorPythonPreflightProfile({ ...r, fileEngineSwitch: true });
  assert.equal(files, "jupyter-host-files");
  assert.deepEqual(acceptancePythonProfileModulesForTesting(files), [
    "jupyter_client",
    "pandas",
    "polars",
    "duckdb",
    "pyarrow"
  ]);
});

test("Python preflight distinguishes prerequisites from probe failures without exposing private details", () => {
  const privateDetail = "PRIVATE_PREFLIGHT_PATH_OUTPUT_AND_CAUSE";
  const failures = [
    [{ status: 10 }, "OW_ACCEPTANCE_PYTHON_INTERPRETER"],
    [{ status: 20 }, "OW_ACCEPTANCE_PYTHON_DEPENDENCIES"],
    [{ code: "ETIMEDOUT", status: null, signal: "SIGTERM" }, "OW_ACCEPTANCE_PYTHON_TIMEOUT"],
    [{ code: "ETIMEDOUT", status: 10 }, "OW_ACCEPTANCE_PYTHON_TIMEOUT"],
    [{ code: "ETIMEDOUT", status: 20 }, "OW_ACCEPTANCE_PYTHON_TIMEOUT"],
    [{ status: null, signal: "SIGTERM" }, "OW_ACCEPTANCE_PYTHON_PROBE"],
    [{ code: "ENOENT" }, "OW_ACCEPTANCE_PYTHON_PROBE"],
    [{ status: 1 }, "OW_ACCEPTANCE_PYTHON_PROBE"],
    [{ code: privateDetail }, "OW_ACCEPTANCE_PYTHON_PROBE"]
  ];
  let calls = 0;
  const execute = (failure) => (python, args, options) => {
    calls++;
    assert.equal(python, process.execPath);
    assert.deepEqual(args.slice(0, 2), ["-I", "-c"]);
    assert.equal(args.at(-1), "jupyter_client");
    assert.deepEqual(options, { stdio: "ignore", timeout: 15_000, windowsHide: true });
    if (failure) {
      throw Object.assign(new Error(privateDetail), failure, {
        path: privateDetail,
        spawnargs: [privateDetail],
        stdout: privateDetail,
        stderr: privateDetail,
        cause: new Error(privateDetail)
      });
    }
  };
  assert.equal(preflightAcceptancePython(process.execPath, "jupyter-host", execute()), process.execPath);
  for (const [failure, code] of failures) {
    assert.throws(
      () => preflightAcceptancePython(process.execPath, "jupyter-host", execute(failure)),
      (error) => {
        assert.equal(error.code, code);
        assert.ok(error.message.startsWith(`${code}: `));
        assert.doesNotMatch(error.message, new RegExp(privateDetail, "u"));
        assert.doesNotMatch(JSON.stringify(error), new RegExp(privateDetail, "u"));
        assert.equal(Object.hasOwn(error, "cause"), false);
        return true;
      }
    );
  }
  assert.equal(calls, failures.length + 1);
});

test("focused Python notebooks rejects requests for coverage it cannot run", () => {
  for (const invalid of [
    { value: "unknown" },
    { acceptanceMode: "platform-smoke" },
    { jupyterExtensionEnabled: false },
    { remoteJupyterEnabled: true },
    { requestedEditors: undefined },
    { requestedEditors: ["cursor"] },
    { requestedEditors: ["vscode", "cursor"] }
  ]) {
    assert.throws(() => resolvePackagedPythonJupyterProfile({ ...focusedInput, ...invalid }));
  }
});

test("default and focused profiles preserve their qualification scope", () => {
  assert.deepEqual(packagedPythonJupyterEditorPlan(undefined, "vscode", true), {
    phases: ["jupyter-deny", "jupyter-allow"],
    remote: true,
    allowSelector: undefined,
    integrationOnly: false
  });
  assert.equal(
    packagedEditorPythonPreflightProfile({ ...focusedInput, pythonJupyterProfile: undefined }),
    "editor-jupyter"
  );
});

test("ordinary notebook environment pins every local engine without a host engine probe", async (t) => {
  const fixture = provisioning(t);
  const python = await createJupyterAcceptanceKernelPython(fixture.directory, process.execPath, fixture.options);
  assert.ok(existsSync(python));
  assert.equal(fixture.commands.length, 3);
  const [venv, install, probe] = fixture.commands;
  assert.deepEqual(venv.args.slice(0, 3), ["-I", "-m", "venv"]);
  assert.equal(venv.executable, process.execPath);
  assert.equal(install.executable, python);
  assert.ok(install.args.includes("--isolated"));
  assert.ok(install.args.includes("--only-binary=:all:"));
  assert.deepEqual(
    install.args.filter((arg) => arg.includes("==")),
    Object.entries(notebookVersions).map(([name, version]) => `${name}==${version}`)
  );
  assert.equal(probe.executable, python);
  for (const name of Object.keys(notebookVersions))
    assert.ok(probe.args.at(-1).includes(`import ${name.replaceAll("-", "_")}`));
});

for (const dependency of ["polars", "duckdb", "pytz"]) {
  test(`ordinary notebook environment rejects missing and wrong ${dependency}`, async (t) => {
    for (const version of [undefined, "0.0.1"]) {
      const fixture = provisioning(t, { versions: { ...notebookVersions, [dependency]: version } });
      await assert.rejects(
        createJupyterAcceptanceKernelPython(fixture.directory, process.execPath, fixture.options),
        new RegExp(dependency, "u")
      );
    }
  });
}

test("ordinary notebook environment rejects an already installed Open Wrangler runtime", async (t) => {
  const fixture = provisioning(t, { runtimePresent: true });
  await assert.rejects(
    createJupyterAcceptanceKernelPython(fixture.directory, process.execPath, fixture.options),
    /exposes openwrangler_runtime/u
  );
});

test("core environment keeps its smaller package boundary", async (t) => {
  const fixture = provisioning(t);
  await createJupyterAcceptanceCoreKernelPython(fixture.directory, process.execPath, fixture.options);
  const install = fixture.commands.find((command) => command.args.includes("install"));
  assert.deepEqual(
    install.args.filter((argument) => argument.includes("==")),
    ["ipykernel==6.30.1", "jupyter-client==8.9.1", "pandas==2.3.3"]
  );
});
