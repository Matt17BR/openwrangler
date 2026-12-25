import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const tests = readdirSync(resolve(root, "scripts"))
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => `scripts/${name}`);

if (tests.length === 0) {
  throw new Error("No script test files were found under scripts/*.test.mjs.");
}

const result = spawnSync(process.execPath, ["--test", "--test-concurrency=4", ...tests], {
  cwd: root,
  env: process.env,
  stdio: "inherit"
});

if (result.error) throw result.error;
process.exit(result.status ?? 1);
