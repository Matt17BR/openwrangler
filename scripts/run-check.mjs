import { spawn } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";

const checks = [
  "format:check",
  "lint",
  "lint:python",
  "protocol:check",
  "reference:check",
  "typecheck",
  "docs:check",
  "brand:check",
  "check:remote-jupyter-lock",
  "license:check"
];

function runScript(name) {
  return new Promise((resolveResult) => {
    const child = spawn(npmCommand, ["run", name], {
      cwd: root,
      env: process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      resolveResult({ name, ok: false, code: 1, output: `${output}\n${error.message}`.trim() });
    });
    child.on("close", (code) => {
      resolveResult({ name, ok: code === 0, code: code ?? 1, output: output.trim() });
    });
  });
}

const startedAt = Date.now();
const results = await Promise.all(checks.map((name) => runScript(name)));
const failed = results.filter((result) => !result.ok);

if (failed.length > 0) {
  for (const result of failed) {
    console.error(`\n=== ${result.name} (exit ${result.code}) ===`);
    if (result.output) console.error(result.output);
  }
  process.exit(1);
}

const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`All ${checks.length} checks passed in ${elapsedSeconds}s.`);
