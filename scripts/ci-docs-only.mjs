import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DOC_ROOT_FILES = new Set(["README.md", "CHANGELOG.md", "CONTRIBUTING.md", "AGENTS.md", "LICENSE", "SECURITY.md"]);

const SPARK_PYTHON_PATH =
  /(?:spark|pyproject\.toml$|^python\/openwrangler_runtime\/(?:__init__|session|protocol|kernel_agent)\.py$)/iu;
const WINDOWS_PYTHON_PATH =
  /(?:dependency_guard|dependency_integrity|_pep440|export_target|duckdb_engine|trusted_pickle_to_parquet|pyproject\.toml$)/u;
const WINDOWS_R_PATH = /(?:windows-job-supervisor|rPrivateArtifactBoundary|rProcessTransport)/u;
const WINDOWS_UNIT_TEST_PATH =
  /^src\/test\/(?:dependencyInstaller|pythonDependencyPep440|processShutdown|kernelRuntimeBootstrap|rPrivateArtifactBoundary)\.unit\.test\.ts$/u;
const R_TEST_SUPPORT_PATH =
  /^src\/test\/(?:rExportTestOptions\.ts|rKernelBridgeTestFixtures\.ts|extensionHost\/releasedRGeneratedCode\.ts)$/u;
const SHARED_TEST_RUNTIME_PATH = /^src\/test\/vscode\.mock\.ts$/u;
const PYTHON_EXTENSION_PATH =
  /^src\/extension\/(?:.*(?:python|dependency|jupyter|notebook|session|workspace)|extension\.ts)/iu;
const PYTHON_SCRIPT_PATH = /^scripts\/(?:python|run-python|run-pyright|packaged-python-|remote-jupyter)/u;
const R_SCRIPT_PATH = /^scripts\/(?:r-|run-r-|jupyter-acceptance|editor-acceptance|packaged-editor|packaged-r-)/u;
const WINDOWS_SCRIPT_PATH =
  /^scripts\/(?:windows-job-supervisor|editor-acceptance|python|run-python|run-pyright|packaged-python-)/u;

function isRegularFileRecord(header) {
  return (
    /^:100(?:644|755) 100(?:644|755) [0-9a-f]{40} [0-9a-f]{40} M$/u.test(header) ||
    /^:000000 100(?:644|755) 0{40} [0-9a-f]{40} A$/u.test(header) ||
    /^:100(?:644|755) 000000 [0-9a-f]{40} 0{40} D$/u.test(header)
  );
}

export function proveRuntimeOmissions({ cwd = process.cwd(), env = process.env } = {}) {
  const required = {
    docsOnly: false,
    rOmittable: false,
    pythonOmittable: false,
    nativeSparkOmittable: false,
    windowsOmittable: false
  };
  const { CI_EVENT, CI_BASE_REF, CI_BASE_SHA, CI_HEAD_SHA, CI_MERGE_SHA } = env;
  if (
    CI_EVENT !== "pull_request" ||
    CI_BASE_REF !== "main" ||
    ![CI_BASE_SHA, CI_HEAD_SHA, CI_MERGE_SHA].every((sha) => typeof sha === "string" && /^[0-9a-f]{40}$/u.test(sha))
  ) {
    return required;
  }

  let diff;
  try {
    const git = (args) =>
      execFileSync("git", args, {
        cwd,
        timeout: 15_000,
        maxBuffer: 256 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true
      });
    const identity = git(["show", "--no-patch", "--format=%H%n%P", "HEAD"]).toString("ascii").trim();
    if (identity !== `${CI_MERGE_SHA}\n${CI_BASE_SHA} ${CI_HEAD_SHA}`) return required;
    diff = git([
      "diff",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "-z",
      CI_BASE_SHA,
      CI_MERGE_SHA,
      "--"
    ]);
  } catch {
    return required;
  }

  const text = diff.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(diff)) return required;
  const records = text.split("\0");
  if (records.pop() !== "" || records.length === 0 || records.length % 2 !== 0) return required;

  let docsOnly = true;
  let rOmittable = true;
  let pythonOmittable = true;
  let nativeSparkOmittable = true;
  let windowsOmittable = true;

  for (let index = 0; index < records.length; index += 2) {
    const header = records[index];
    const path = records[index + 1];
    if (!isRegularFileRecord(header) || typeof path !== "string" || path.length === 0 || /\p{Cc}/u.test(path)) {
      return required;
    }

    if (DOC_ROOT_FILES.has(path) || /^docs\/.*\.md$/u.test(path) || /^docs\/performance\/.*\.json$/u.test(path)) {
      continue;
    }

    docsOnly = false;

    if (path.startsWith("docs/")) {
      continue;
    }

    if (path.startsWith("python/")) {
      pythonOmittable = false;
      if (SPARK_PYTHON_PATH.test(path)) nativeSparkOmittable = false;
      if (WINDOWS_PYTHON_PATH.test(path)) windowsOmittable = false;
      continue;
    }

    if (path.startsWith("r/")) {
      rOmittable = false;
      if (WINDOWS_R_PATH.test(path)) windowsOmittable = false;
      continue;
    }

    if (path.startsWith("src/webviews/")) {
      continue;
    }

    if (path === "src/test/pythonEnvironment.smoke.ts") {
      pythonOmittable = false;
      continue;
    }

    if (SHARED_TEST_RUNTIME_PATH.test(path)) {
      rOmittable = false;
      windowsOmittable = false;
      continue;
    }

    if (/^src\/test\/r[^/]+\.(?:cross|integration)\.test\.ts$/u.test(path) || R_TEST_SUPPORT_PATH.test(path)) {
      rOmittable = false;
      if (WINDOWS_R_PATH.test(path)) windowsOmittable = false;
      continue;
    }

    if (path.startsWith("src/test/")) {
      if (WINDOWS_UNIT_TEST_PATH.test(path)) windowsOmittable = false;
      continue;
    }

    if (path.startsWith("src/extension/r/")) {
      rOmittable = false;
      if (WINDOWS_R_PATH.test(path)) windowsOmittable = false;
      continue;
    }

    if (path.startsWith("src/extension/")) {
      windowsOmittable = false;
      if (PYTHON_EXTENSION_PATH.test(path)) pythonOmittable = false;
      continue;
    }

    if (path.startsWith("src/shared/") || path.startsWith("fixtures/")) {
      pythonOmittable = false;
      rOmittable = false;
      windowsOmittable = false;
      if (path.startsWith("fixtures/") || path.includes("protocol")) nativeSparkOmittable = false;
      continue;
    }

    if (path.startsWith("scripts/")) {
      if (path === "scripts/ci-docs-only.mjs") return required;
      if (PYTHON_SCRIPT_PATH.test(path)) pythonOmittable = false;
      if (R_SCRIPT_PATH.test(path)) rOmittable = false;
      if (WINDOWS_SCRIPT_PATH.test(path)) windowsOmittable = false;
      continue;
    }

    if (path === "package.json" || path === "package-lock.json") {
      windowsOmittable = false;
      continue;
    }

    return required;
  }

  return {
    docsOnly,
    rOmittable,
    pythonOmittable,
    nativeSparkOmittable: !pythonOmittable && nativeSparkOmittable,
    windowsOmittable
  };
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 2) throw new Error("The CI scope check takes no arguments.");
  const scope = proveRuntimeOmissions();
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `docs_only=${scope.docsOnly}`,
      `r_omittable=${scope.rOmittable}`,
      `python_omittable=${scope.pythonOmittable}`,
      `native_spark_omittable=${scope.nativeSparkOmittable}`,
      `windows_omittable=${scope.windowsOmittable}`
    ].join("\n") + "\n"
  );
  const skipped = [
    scope.docsOnly && "non-doc checks",
    scope.pythonOmittable && "Python",
    !scope.pythonOmittable && scope.nativeSparkOmittable && "native Spark",
    scope.rOmittable && "R",
    scope.windowsOmittable && "Windows runtime"
  ].filter(Boolean);
  console.log(skipped.length > 0 ? `CI scope skips: ${skipped.join(", ")}.` : "Full CI runtime checks required.");
}
