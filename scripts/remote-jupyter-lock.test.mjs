import assert from "node:assert/strict";
import test from "node:test";
import {
  REMOTE_JUPYTER_LOCK_PYTHON_VERSION,
  REMOTE_R_JUPYTER_LOCK_PYTHON_VERSION,
  checkRemoteJupyterLockFiles,
  checkRemoteRJupyterLockFiles,
  isRemoteJupyterLockToolVersionOutput,
  parseRemoteJupyterDockerfilePythonVersion,
  remoteJupyterCompileArguments,
  remoteRJupyterCompileArguments
} from "./remote-jupyter-lock.mjs";

test("derives Python lock target from Dockerfile and keeps R container Python decoupled", () => {
  assert.equal(
    parseRemoteJupyterDockerfilePythonVersion("FROM python:3.15.3-slim-bookworm@sha256:abc\nRUN true\n"),
    "3.15"
  );
  assert.equal(parseRemoteJupyterDockerfilePythonVersion("FROM python:3.16-slim\n"), "3.16");
  assert.throws(() => parseRemoteJupyterDockerfilePythonVersion("FROM ubuntu:26.04\n"), /FROM python:/u);
  assert.equal(REMOTE_JUPYTER_LOCK_PYTHON_VERSION, "3.15");
  assert.equal(REMOTE_R_JUPYTER_LOCK_PYTHON_VERSION, "3.14");

  const pyArgs = remoteJupyterCompileArguments("/tmp/requirements.txt");
  const rArgs = remoteRJupyterCompileArguments("/tmp/requirements.r.txt");
  assert.equal(pyArgs[pyArgs.indexOf("--python-version") + 1], REMOTE_JUPYTER_LOCK_PYTHON_VERSION);
  assert.equal(rArgs[rArgs.indexOf("--python-version") + 1], REMOTE_R_JUPYTER_LOCK_PYTHON_VERSION);
});

test("accepts uv versions at or above minimum floor and rejects older or malformed versions", () => {
  assert.equal(isRemoteJupyterLockToolVersionOutput("uv 0.7.0\n"), true);
  assert.equal(isRemoteJupyterLockToolVersionOutput("uv 0.7.15 (abc1234)\n"), true);
  assert.equal(isRemoteJupyterLockToolVersionOutput("uv 0.14.0\n"), true);
  assert.equal(isRemoteJupyterLockToolVersionOutput("uv 0.6.9\n"), false);
  assert.equal(isRemoteJupyterLockToolVersionOutput("uv 0.14.0"), false);
  assert.equal(isRemoteJupyterLockToolVersionOutput("pip 25.0\n"), false);
});

test("checked-in remote Jupyter Python and R lockfiles satisfy the lock contract", async () => {
  const [pyLock, rLock] = await Promise.all([checkRemoteJupyterLockFiles(), checkRemoteRJupyterLockFiles()]);
  assert.ok(pyLock.lockedEntries.length >= 50);
  assert.ok(rLock.lockedEntries.length >= 40);
  assert.ok(pyLock.lockedEntries.some(({ name }) => /^polars-runtime-/u.test(name)));
});
