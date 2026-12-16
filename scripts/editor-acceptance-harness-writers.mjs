import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const EDITOR_ACCEPTANCE_PROGRESS_MAX_BYTES = 1024;
export const EDITOR_ACCEPTANCE_PROGRESS_PROTOCOL = 1;
export const EDITOR_HARNESS_ERROR_MAX_CHARACTERS = 16_000;
export const EDITOR_HARNESS_RESULT_MAX_BYTES = 128 * 1024;
export const OVERSIZED_EDITOR_DIAGNOSTIC =
  "Diagnostic text was suppressed because its complete value exceeded the fixed safety limit.";

export function describeEditorAcceptanceHarnessFailure(error) {
  let description;
  try {
    description = error instanceof Error ? error.stack || error.message : String(error);
  } catch {
    description = "Acceptance failed with an unreadable thrown value.";
  }
  if (description.length <= EDITOR_HARNESS_ERROR_MAX_CHARACTERS) return description;
  return OVERSIZED_EDITOR_DIAGNOSTIC;
}

export function serializeEditorAcceptanceHarnessOutcome(outcome, fallbackEnvelope = {}) {
  try {
    const serialized = JSON.stringify(outcome);
    if (Buffer.byteLength(serialized, "utf8") <= EDITOR_HARNESS_RESULT_MAX_BYTES) return serialized;
  } catch {
    // The fixed fallback below remains valid and bounded.
  }
  return JSON.stringify({
    protocol: fallbackEnvelope.protocol,
    runId: fallbackEnvelope.runId,
    phase: fallbackEnvelope.phase,
    ok: false,
    error: "Acceptance result could not be serialized within its bounded envelope."
  });
}

export function writeEditorAcceptanceHarness(directory) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    resolve(directory, "package.json"),
    JSON.stringify({
      name: "openwrangler-packaged-test-harness",
      displayName: "Open Wrangler packaged test harness",
      version: "0.0.0",
      publisher: "openwrangler-tests",
      engines: { vscode: "^1.106.0" },
      extensionKind: ["workspace"],
      main: "./extension.js",
      files: ["extension.js"],
      activationEvents: ["*"],
      capabilities: {
        untrustedWorkspaces: {
          supported: true
        }
      },
      contributes: {
        customEditors: [
          {
            viewType: "openwrangler-tests.csvEditor",
            displayName: "Acceptance CSV Editor",
            selector: [{ filenamePattern: "*.csv" }],
            priority: "option"
          }
        ]
      }
    })
  );
  writeFileSync(
    resolve(directory, "extension.js"),
    `const fs = require("node:fs");
	const crypto = require("node:crypto");
	const vscode = require("vscode");

	function publishProgressFile(targetPath, contents) {
	  const temporaryPath = targetPath + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
	  try {
	    fs.writeFileSync(temporaryPath, contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
	    const temporary = fs.lstatSync(temporaryPath, { bigint: true });
	    if (!temporary.isFile() || temporary.isSymbolicLink() || temporary.nlink !== 1n) {
	      throw new Error("The editor acceptance progress temporary is not exclusively owned.");
	    }
	    fs.renameSync(temporaryPath, targetPath);
	  } finally {
	    try { fs.rmSync(temporaryPath, { force: true }); } catch {}
	  }
	}

	function recordProgress(runId, phase, checkpoint) {
	  const progressPath = process.env.OPEN_WRANGLER_TEST_PROGRESS;
	  if (!progressPath) return;
	  const serialized = JSON.stringify({ protocol: ${EDITOR_ACCEPTANCE_PROGRESS_PROTOCOL}, runId, phase, checkpoint }) + "\\n";
	  if (Buffer.byteLength(serialized, "utf8") > ${EDITOR_ACCEPTANCE_PROGRESS_MAX_BYTES}) {
	    throw new Error("The editor acceptance progress envelope exceeded its fixed byte limit.");
	  }
	  publishProgressFile(progressPath, serialized);
	  const signalPath = progressPath + "." + runId.replaceAll("-", "") + "." + phase + ".heartbeat";
	  publishProgressFile(signalPath, "");
	}

const EDITOR_HARNESS_ERROR_MAX_CHARACTERS = ${EDITOR_HARNESS_ERROR_MAX_CHARACTERS};
const EDITOR_HARNESS_RESULT_MAX_BYTES = ${EDITOR_HARNESS_RESULT_MAX_BYTES};
const OVERSIZED_EDITOR_DIAGNOSTIC = ${JSON.stringify(OVERSIZED_EDITOR_DIAGNOSTIC)};
const describeFailure = ${describeEditorAcceptanceHarnessFailure.toString()};
const serializeOutcome = ${serializeEditorAcceptanceHarnessOutcome.toString()};

exports.activate = async function (context) {
  const phase = process.env.OPEN_WRANGLER_TEST_PHASE || "unknown";
  const runId = process.env.OPEN_WRANGLER_TEST_RUN_ID || "missing-run-id";
  const envelope = { protocol: 1, runId, phase };
  recordProgress(runId, phase, phase + ":harness-start");
  context.subscriptions.push(vscode.window.registerCustomEditorProvider("openwrangler-tests.csvEditor", {
    openCustomDocument(uri) {
      return { uri, dispose() {} };
    },
    resolveCustomEditor(document, panel) {
      panel.webview.html = '<!doctype html><html><body><main aria-label="Acceptance CSV Editor">Third-party CSV editor acceptance double</main></body></html>';
    }
  }));
  let outcome;
  try {
    const evidence = await require(process.env.OPEN_WRANGLER_TEST_MODULE).run();
    outcome = evidence === undefined ? { ...envelope, ok: true } : { ...envelope, ok: true, evidence };
  } catch (error) {
    const description = describeFailure(error);
    outcome = { ...envelope, ok: false, error: description };
  }
  const resultPath = process.env.OPEN_WRANGLER_TEST_RESULT;
  const temporaryResultPath = resultPath + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporaryResultPath, serializeOutcome(outcome, envelope), { encoding: "utf8", flag: "wx" });
    fs.renameSync(temporaryResultPath, resultPath);
  } finally {
    try { fs.rmSync(temporaryResultPath, { force: true }); } catch {}
  }
  setTimeout(() => void vscode.commands.executeCommand("workbench.action.quit"), 2_000);
  setTimeout(() => void vscode.commands.executeCommand("workbench.action.closeWindow"), 500);
};
`
  );
}

export function writeEditorSettings(userDataDirectory, settings) {
  const userDirectory = resolve(userDataDirectory, "User");
  const settingsPath = resolve(userDirectory, "settings.json");
  mkdirSync(userDirectory, { recursive: true });
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
}

export function writeFakeJupyterExtension(directory) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    resolve(directory, "package.json"),
    JSON.stringify({
      name: "jupyter",
      displayName: "Open Wrangler stable Jupyter API acceptance double",
      version: "0.0.0",
      publisher: "ms-toolsai",
      engines: { vscode: "^1.106.0" },
      main: "./extension.js",
      activationEvents: []
    })
  );
  writeFileSync(
    resolve(directory, "kernel_server.py"),
    `import base64
import contextlib
import io
import json
import sys
import traceback

namespace = vars(sys.modules["__main__"])
for line in sys.stdin:
    try:
        request = json.loads(line)
        code = base64.b64decode(request["code"]).decode("utf-8")
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            exec(compile(code, "<openwrangler-kernel>", "exec"), namespace, namespace)
        response = {"id": request["id"], "ok": True, "text": output.getvalue()}
    except BaseException:
        response = {
            "id": request.get("id", "unknown") if "request" in locals() else "unknown",
            "ok": False,
            "error": traceback.format_exc(),
        }
    print(json.dumps(response), flush=True)
`
  );
  writeFileSync(
    resolve(directory, "extension.js"),
    `const { spawn } = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");

let denied = false;
let denialCalls = 0;
let generation = 0;
const kernels = new Map();
const kernelLookupCalls = new Map();

class AcceptanceKernel {
  constructor(key) {
    this.key = key;
    this.generation = ++generation;
    this.status = "idle";
    this.language = "python";
    this.onDidChangeStatus = () => ({ dispose() {} });
    this.process = undefined;
    this.pending = new Map();
    this.invalidated = false;
    this.executions = 0;
  }

  executeCode(code, token) {
    const execution = this.executeText(code, token);
    return (async function* () {
      const text = await execution;
      yield {
        items: [{ mime: "application/x.notebook.stream.stdout", data: Buffer.from(text, "utf8") }],
        metadata: {}
      };
    })();
  }

  executeText(code, token) {
    if (this.invalidated) return Promise.reject(new Error("kernel restarted"));
    if (token && token.isCancellationRequested) return Promise.reject(new Error("cancelled"));
    const process = this.ensureProcess();
    const id = String(this.generation) + "-" + String(++this.executions);
    return new Promise((resolve, reject) => {
      const cancellation = token && token.onCancellationRequested
        ? token.onCancellationRequested(() => {
            this.pending.delete(id);
            reject(new Error("cancelled"));
          })
        : undefined;
      this.pending.set(id, {
        resolve: (value) => {
          if (cancellation) cancellation.dispose();
          resolve(value);
        },
        reject: (error) => {
          if (cancellation) cancellation.dispose();
          reject(error);
        }
      });
      process.stdin.write(JSON.stringify({ id, code: Buffer.from(code, "utf8").toString("base64") }) + "\\n");
    });
  }

  ensureProcess() {
    if (this.process) return this.process;
    const executable = process.env.OPEN_WRANGLER_TEST_PYTHON;
    if (!executable) throw new Error("The acceptance kernel requires its exact prepared Python interpreter.");
    const child = spawn(executable, [path.join(__dirname, "kernel_server.py")], {
      cwd: __dirname,
      env: { ...process.env, PYTHONPATH: "" }
    });
    const lines = readline.createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      let response;
      try { response = JSON.parse(line); } catch (error) { return; }
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.ok) pending.resolve(response.text || "");
      else pending.reject(new Error(response.error || "kernel execution failed"));
    });
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.on("exit", () => {
      if (this.process === child) this.process = undefined;
      for (const pending of this.pending.values()) pending.reject(new Error("kernel process exited"));
      this.pending.clear();
    });
    this.process = child;
    return child;
  }

  invalidate() {
    this.invalidated = true;
    const child = this.process;
    this.process = undefined;
    if (child) child.kill();
    for (const pending of this.pending.values()) pending.reject(new Error("kernel restarted"));
    this.pending.clear();
  }
}

function keyFor(uri) {
  return uri && uri.toString ? uri.toString() : String(uri);
}

function kernelFor(uri) {
  const key = keyFor(uri);
  let kernel = kernels.get(key);
  if (!kernel) {
    kernel = new AcceptanceKernel(key);
    kernels.set(key, kernel);
  }
  return kernel;
}

async function executeForTesting(kernel, code) {
  let text = "";
  for await (const output of kernel.executeCode(code)) {
    for (const item of output.items || []) {
      if (item.mime === "application/x.notebook.stream.stdout") text += Buffer.from(item.data).toString("utf8");
    }
  }
  return text;
}

const api = {
  kernels: {
    getKernel(uri) {
      const key = keyFor(uri);
      kernelLookupCalls.set(key, (kernelLookupCalls.get(key) || 0) + 1);
      if (denied) {
        denialCalls += 1;
        throw new Error("Jupyter kernel access denied for acceptance testing");
      }
      // Match @vscode/jupyter-extension's stable contract: getKernel() only
      // returns a user-started kernel and must never synthesize one for an
      // API lookup. The testing.execute()/restart() helpers below model the
      // user-owned start paths used by packaged acceptance.
      return kernels.get(key);
    }
  },
  testing: {
    execute(uri, code) {
      return executeForTesting(kernelFor(uri), code);
    },
    async restart(uri, setupCode) {
      const key = keyFor(uri);
      const previous = kernels.get(key);
      if (previous) previous.invalidate();
      const replacement = new AcceptanceKernel(key);
      kernels.set(key, replacement);
      if (setupCode) await executeForTesting(replacement, setupCode);
      return replacement.generation;
    },
    setDenied(value) {
      denied = Boolean(value);
    },
    denialCalls() {
      return denialCalls;
    },
    stats(uri) {
      const kernel = kernels.get(keyFor(uri));
      return kernel ? { generation: kernel.generation, executions: kernel.executions } : undefined;
    },
    lookupCalls(uri) {
      return kernelLookupCalls.get(keyFor(uri)) || 0;
    }
  }
};

exports.activate = function () { return api; };
exports.deactivate = function () {
  for (const kernel of kernels.values()) kernel.invalidate();
  kernels.clear();
  kernelLookupCalls.clear();
};
`
  );
}
