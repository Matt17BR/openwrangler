import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repositoryRoot = resolve(import.meta.dirname, "..");
const EXTENSION_TEST_ENTRYPOINT = "dist-test/test/extensionHost/installedPerformance.js";
const ENTRYPOINT_PREFLIGHT = String.raw`
const Module = require("node:module");
const entrypoint = process.argv[1];
const originalLoad = Module._load;
Module._load = function(request) {
  if (request === "vscode") return Object.freeze({});
  return Reflect.apply(originalLoad, this, arguments);
};
const loaded = require(entrypoint);
if (typeof loaded.run !== "function") {
  throw new TypeError("The installed-performance extension-test entrypoint must export run.");
}
`;

// TypeScript resolves the sibling .d.cts declarations for these CommonJS
// modules and therefore does not emit their implementations.
export const EXTENSION_TEST_RUNTIME_ASSETS = Object.freeze([
  Object.freeze({
    source: "src/shared/installedPerformanceFixtureManifest.cjs",
    output: "dist-test/shared/installedPerformanceFixtureManifest.cjs"
  }),
  Object.freeze({
    source: "src/shared/strictJson.cjs",
    output: "dist-test/shared/strictJson.cjs"
  })
]);

export const EXTENSION_TEST_COMPILED_MODULES = Object.freeze([
  EXTENSION_TEST_ENTRYPOINT,
  "dist-test/test/extensionHost/fragmentPublication.js",
  "dist-test/test/extensionHost/identifiedTemporary.js",
  "dist-test/test/extensionHost/progress.js",
  "dist-test/test/extensionHost/rendererGridScrollMeasurement.js"
]);

export function assertExtensionTestOutputTreeSafe({ root = repositoryRoot } = {}) {
  const outputDir = resolve(root, "dist-test");
  try {
    const stat = lstatSync(outputDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("The extension-test compiler output must be absent or a directory.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

export function verifyExtensionTestRuntimeAssets({ root = repositoryRoot, spawnPreflight = spawnSync } = {}) {
  for (const asset of EXTENSION_TEST_RUNTIME_ASSETS) {
    const sourceBytes = readFileSync(resolve(root, asset.source));
    const outputBytes = readFileSync(resolve(root, asset.output));
    if (!sourceBytes.equals(outputBytes)) {
      throw new Error(`Extension-test output ${asset.output} does not match ${asset.source}.`);
    }
  }
  const entrypointPath = resolve(root, EXTENSION_TEST_ENTRYPOINT);
  const result = spawnPreflight(process.execPath, ["-e", ENTRYPOINT_PREFLIGHT, entrypointPath], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    windowsHide: true
  });
  if (result.error !== undefined || result.status !== 0 || result.signal !== null) {
    const detail = `${result.stderr ?? ""}`.trim();
    throw new Error(
      `Extension-test entrypoint ${EXTENSION_TEST_ENTRYPOINT} could not load without an editor.${detail ? `\n${detail}` : ""}`
    );
  }
}

export function copyExtensionTestRuntimeAssets({ root = repositoryRoot } = {}) {
  assertExtensionTestOutputTreeSafe({ root });
  for (const asset of EXTENSION_TEST_RUNTIME_ASSETS) {
    const outputPath = resolve(root, asset.output);
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, readFileSync(resolve(root, asset.source)));
  }
  verifyExtensionTestRuntimeAssets({ root });
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length === 2) {
    copyExtensionTestRuntimeAssets();
  } else if (process.argv.length === 3 && process.argv[2] === "--guard-output-tree") {
    assertExtensionTestOutputTreeSafe();
  } else {
    throw new Error("copy-extension-test-runtime-assets accepts only --guard-output-tree.");
  }
}
