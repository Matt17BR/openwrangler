import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolveCliPathFromVSCodeExecutablePath } from "@vscode/test-electron";
import {
  EDITOR_ACCEPTANCE_FAILURE_STRING_MAX_BYTES,
  redactEditorAcceptanceText
} from "./editor-acceptance-evidence.mjs";
import {
  describeEditorAcceptanceHarnessFailure,
  EDITOR_ACCEPTANCE_PROGRESS_MAX_BYTES,
  EDITOR_ACCEPTANCE_PROGRESS_PROTOCOL,
  EDITOR_HARNESS_ERROR_MAX_CHARACTERS,
  EDITOR_HARNESS_RESULT_MAX_BYTES,
  OVERSIZED_EDITOR_DIAGNOSTIC,
  serializeEditorAcceptanceHarnessOutcome,
  writeEditorAcceptanceHarness,
  writeEditorSettings,
  writeFakeJupyterExtension
} from "./editor-acceptance-harness-writers.mjs";
import {
  assertJupyterExtensionAcceptanceVsixSnapshot,
  stageJupyterExtensionAcceptanceVsix,
  validateJupyterExtensionAcceptanceVsix
} from "./editor-acceptance-jupyter-vsix.mjs";
import { PUBLIC_MEDIA_PIXEL_RATIO } from "./public-media-contract.mjs";
import { parseStrictJson } from "./strict-json.mjs";

export {
  assertJupyterExtensionAcceptanceVsixSnapshot,
  describeEditorAcceptanceHarnessFailure,
  EDITOR_ACCEPTANCE_PROGRESS_MAX_BYTES,
  EDITOR_ACCEPTANCE_PROGRESS_PROTOCOL,
  EDITOR_HARNESS_ERROR_MAX_CHARACTERS,
  EDITOR_HARNESS_RESULT_MAX_BYTES,
  serializeEditorAcceptanceHarnessOutcome,
  stageJupyterExtensionAcceptanceVsix,
  validateJupyterExtensionAcceptanceVsix,
  writeEditorAcceptanceHarness,
  writeEditorSettings,
  writeFakeJupyterExtension
};

const DISPLAY_MODE_ENV = "OPEN_WRANGLER_EDITOR_DISPLAY";
const XVFB_EXECUTABLE_ENV = "OPEN_WRANGLER_XVFB_EXECUTABLE";
const TEMP_ROOT_ENV = "OPEN_WRANGLER_EDITOR_TEMP_ROOT";
const PYTHON_EXTENSION_VSIX_ENV = "OPEN_WRANGLER_PYTHON_EXTENSION_VSIX";
const DAILY_CORE_SELECTOR = "daily-core";
const GRID_RANGE_COPY_SELECTOR = "grid-range-copy";
const PUBLIC_MEDIA_SELECTOR = "public-media";
const PYSPARK_PRERELEASE_DENIAL_SELECTOR = "pyspark-prerelease-denial";
export const REAL_JUPYTER_EXTENSION_ENV = "OPEN_WRANGLER_REAL_JUPYTER_EXTENSION";
export const JUPYTER_EXTENSION_VSIX_ENV = "OPEN_WRANGLER_JUPYTER_EXTENSION_VSIX";
export const REAL_DATA_WRANGLER_EXTENSION_ENV = "OPEN_WRANGLER_REAL_DATA_WRANGLER";
const XVFB_START_TIMEOUT_MS = 10_000;
const XVFB_STOP_TIMEOUT_MS = 5_000;
export const PINNED_PYTHON_EXTENSION_VERSION = "2026.4.0";
export const PINNED_PYTHON_EXTENSION_ID = `ms-python.python@${PINNED_PYTHON_EXTENSION_VERSION}`;
export const PINNED_JUPYTER_EXTENSION_VERSION = "2025.9.1";
export const PINNED_JUPYTER_EXTENSION_ID = `ms-toolsai.jupyter@${PINNED_JUPYTER_EXTENSION_VERSION}`;
export const PINNED_DATA_WRANGLER_EXTENSION_VERSION = "1.24.2";
export const PINNED_DATA_WRANGLER_EXTENSION_ID = `ms-toolsai.datawrangler@${PINNED_DATA_WRANGLER_EXTENSION_VERSION}`;
export const EDITOR_ACCEPTANCE_PHASE_TIMEOUT_MS = 300_000;
export const EDITOR_ACCEPTANCE_INACTIVITY_TIMEOUT_MS = 180_000;
export const EDITOR_ACCEPTANCE_RESULT_MAX_BYTES = 1024 * 1024;
export const EDITOR_COMMAND_OUTPUT_MAX_BYTES = 1024 * 1024;
export const EDITOR_ACCEPTANCE_ARTIFACT_RECEIPT_PROTOCOL = "openwrangler-editor-acceptance-artifact-receipt-v1";
export const EDITOR_DOWNLOAD_ATTEMPT_TIMEOUT_MS = 300_000;
export const EDITOR_DOWNLOAD_RESULT_MAX_BYTES = 32 * 1024;
const EDITOR_ACCEPTANCE_POLL_INTERVAL_MS = 100;
// Live timing output uses only these fixed fixture labels from correlated progress.
const R_ACCEPTANCE_TIMED_CHECKPOINTS = new Set([
  "jupyter-r:file:start",
  "jupyter-r:file:complete",
  "jupyter-r:variable-discovery:start",
  "jupyter-r:variable-discovery:complete",
  ...[
    "comprehensive",
    "platform-lifecycle",
    "representative",
    "categorical-operations",
    "value-operations",
    "pivot-wider",
    "kernel-restart"
  ].flatMap((profile) =>
    ["notebook", "grid", "editing", "collapse-open", "native-viewing", "native-editing", "document", "restart"].flatMap(
      (section) => ["start", "complete"].map((boundary) => `jupyter-r:coverage:${profile}:${section}:${boundary}`)
    )
  ),
  ...["comprehensive", "platform-lifecycle", "native-frames"].flatMap((profile) =>
    ["collapse_frame", "collapse_tibble", "collapse_table"].flatMap((frame) =>
      ["start", "notebook-shown", "selection-submitted", "complete"].map(
        (stage) => `jupyter-r:coverage:${profile}:native-frame:${frame}:view-open:${stage}`
      )
    )
  ),
  ...[
    "switch",
    "return",
    "fill-missing-preview-apply-undo",
    "mark-duplicates-preview-apply-undo",
    "dense-rank-preview-apply-undo",
    "preview-discard",
    "preview-apply",
    "export-cleaned-csv",
    "inspect",
    "edit-latest",
    "copy-export",
    "undo",
    "redo",
    "drop-preview-discard",
    "drop-preview-apply-inspect-undo",
    "select-preview-discard",
    "select-preview-apply-undo",
    "clone-preview-discard",
    "clone-preview-apply-inspect-edit-undo",
    "text-length-preview-discard",
    "text-length-preview-apply-undo",
    "formula-preview-apply-undo",
    "format-datetime-preview-apply-undo",
    "group-by-preview-apply-undo",
    "one-hot-preview-apply-undo",
    "multi-label-preview-apply-undo",
    "persistent-sort",
    "drop-code-preview"
  ].map((stage) => `jupyter-r:editing:${stage}`)
]);
const VIEWING_QUERY_TIMED_CHECKPOINTS = new Set(
  ["pandas", "polars", "duckdb"].flatMap((backend) =>
    ["openSession", "getPage", "getSummary", "getDatasetStats", "getColumnValues", "closeSession", "idle"].flatMap(
      (operation) =>
        ["start", "complete"].map((boundary) => `verify:viewing-queries:${backend}:${operation}:${boundary}`)
    )
  )
);
const EDITOR_COMMAND_TERMINATION_GRACE_MS = 2_000;
const EDITOR_COMMAND_KILL_GRACE_MS = 5_000;
const WINDOWS_TREE_KILL_TIMEOUT_MS = 5_000;
const EDITOR_DOWNLOAD_COMMAND_OUTPUT_MAX_BYTES = 64 * 1024;
const EDITOR_COMMAND_RESOURCE_FAILURE_CODE = "EDITOR_COMMAND_RESOURCE_RELEASE_FAILED";
const EDITOR_DOWNLOAD_HELPER_PATH = fileURLToPath(new URL("./download-editor.mjs", import.meta.url));
const DEFAULT_PACKAGED_VSCODE_EXECUTABLE = "/usr/share/code/code";
const DEFAULT_PACKAGED_VSCODE_CLI = "/usr/share/code/bin/code";
const EDITOR_PROCESS_TREE_UNVERIFIED_CODE = "EDITOR_PROCESS_TREE_UNVERIFIED";
const ACCEPTANCE_FILE_REPLACED_DURING_READ_CODE = "ACCEPTANCE_FILE_REPLACED_DURING_READ";
const XVFB_DISPLAY_OUTPUT_MAX_BYTES = 64;
const XVFB_DIAGNOSTIC_MAX_BYTES = 16 * 1024;
const EDITOR_OUTPUT_CLOSE_TIMEOUT_MS = 5_000;
const EDITOR_DEBUG_PORT_RELEASE_GRACE_MS = 100;
export const MACOS_EDITOR_IPC_PATH_LIMIT_BYTES = 103;
const LINUX_EDITOR_IPC_PATH_LIMIT_BYTES = 108;
const LINUX_EDITOR_IPC_SUFFIX_BUDGET_BYTES = 64;
const SENSITIVE_EDITOR_DIAGNOSTIC = "Sensitive harness details were suppressed.";
const INCOMPLETE_EDITOR_OUTPUT_DIAGNOSTIC =
  "Editor output was suppressed because complete stream closure could not be verified.";
const RETAINED_EDITOR_OUTPUT_MAX_BYTES = EDITOR_ACCEPTANCE_FAILURE_STRING_MAX_BYTES;
const RETAINED_EDITOR_OUTPUT_PREFIX = "<earlier editor output omitted>\n";
const ACCEPTANCE_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ACCEPTANCE_PHASE = /^[a-z][a-z0-9-]{0,63}$/u;
const PRIVATE_DIAGNOSTIC_PATH_ENV_KEYS = [
  "OPEN_WRANGLER_XVFB_EXECUTABLE",
  "OPEN_WRANGLER_VSCODE_EXECUTABLE",
  "OPEN_WRANGLER_VSCODE_CLI",
  "OPEN_WRANGLER_CURSOR_EXECUTABLE",
  "OPEN_WRANGLER_CURSOR_CLI",
  "OPEN_WRANGLER_TEST_PYTHON",
  PYTHON_EXTENSION_VSIX_ENV,
  JUPYTER_EXTENSION_VSIX_ENV,
  "OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS"
];

export function validateEditorAcceptancePrivatePathOverrides() {
  for (const key of [...PRIVATE_DIAGNOSTIC_PATH_ENV_KEYS, "pythonLocation"]) {
    const value = process.env[key];
    if (value !== undefined && value.length > 0 && !isAbsolute(value)) {
      throw new Error("Editor acceptance path overrides must be absolute paths.");
    }
  }
}

export function collectEditorAcceptancePrivateDiagnosticPaths(additionalPaths = []) {
  if (!Array.isArray(additionalPaths)) {
    throw new TypeError("Additional editor acceptance private paths must be an array.");
  }
  const paths = new Set();
  const add = (value) => {
    if (typeof value !== "string" || value.length === 0) return;
    const absolute = resolve(value);
    paths.add(absolute);
    if (!existsSync(absolute)) return;
    try {
      paths.add(realpathSync(absolute));
    } catch {
      // The lexical path still remains private if canonicalization races or fails.
    }
  };
  add(process.env.HOME);
  add(process.env.USERPROFILE);
  for (const key of PRIVATE_DIAGNOSTIC_PATH_ENV_KEYS) add(process.env[key]);
  const hostedPythonRoot = process.env.pythonLocation;
  add(hostedPythonRoot);
  if (hostedPythonRoot) {
    add(
      process.platform === "win32"
        ? resolve(hostedPythonRoot, "python.exe")
        : resolve(hostedPythonRoot, "bin", "python")
    );
  }
  const busPath = /^unix:(?:[^,]*,)*path=([^,;]+)(?:[,;]|$)/u.exec(process.env.DBUS_SESSION_BUS_ADDRESS ?? "")?.[1];
  if (busPath) {
    add(busPath);
    try {
      const decodedBusPath = decodeURIComponent(busPath);
      // A Unix D-Bus address can be present while the coordinator itself runs
      // on Windows (for example, in a cross-platform diagnostic test). Keep the
      // literal transport path as well as the host-normalized path so neither
      // spelling can escape redaction.
      paths.add(decodedBusPath);
      add(decodedBusPath);
    } catch {
      // Malformed encoded transports remain covered by whole-address redaction.
    }
  }
  for (const value of additionalPaths) add(value);
  return [...paths].sort((left, right) => right.length - left.length);
}

export function resolvePythonExtensionAcceptanceInstallTarget(environment = process.env) {
  const enabled = environment.OPEN_WRANGLER_REAL_PYTHON_EXTENSION;
  if (enabled === undefined || enabled === "" || enabled === "0") return undefined;
  if (enabled !== "1") {
    throw new Error("Real Python-extension acceptance must be explicitly enabled with the literal value 1.");
  }

  const vsix = environment[PYTHON_EXTENSION_VSIX_ENV];
  if (vsix === undefined || vsix === "") return PINNED_PYTHON_EXTENSION_ID;
  if (!isAbsolute(vsix) || /[\0\r\n]/u.test(vsix)) {
    throw new Error("The real Python-extension acceptance VSIX path must be one absolute single-line path.");
  }
  let metadata;
  try {
    metadata = lstatSync(vsix, { bigint: true });
  } catch {
    throw new Error("The real Python-extension acceptance VSIX was not found.");
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("The real Python-extension acceptance VSIX must be a regular file and not a symbolic link.");
  }
  return vsix;
}

export function resolveJupyterExtensionAcceptanceInstallTarget(environment = process.env) {
  const enabled = environment[REAL_JUPYTER_EXTENSION_ENV];
  if (enabled === undefined || enabled === "" || enabled === "0") return undefined;
  if (enabled !== "1") {
    throw new Error("Real Jupyter-extension acceptance must be explicitly enabled with the literal value 1.");
  }

  const vsix = environment[JUPYTER_EXTENSION_VSIX_ENV];
  if (vsix === undefined || vsix === "") return PINNED_JUPYTER_EXTENSION_ID;
  if (!isAbsolute(vsix) || /[\0\r\n]/u.test(vsix)) {
    throw new Error("The real Jupyter-extension acceptance VSIX path must be one absolute single-line path.");
  }
  let metadata;
  try {
    metadata = lstatSync(vsix, { bigint: true });
  } catch {
    throw new Error("The real Jupyter-extension acceptance VSIX was not found.");
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("The real Jupyter-extension acceptance VSIX must be a regular file and not a symbolic link.");
  }
  return vsix;
}

export function resolveDataWranglerExtensionAcceptanceInstallTarget(environment = process.env) {
  const enabled = environment[REAL_DATA_WRANGLER_EXTENSION_ENV];
  if (enabled === undefined || enabled === "" || enabled === "0") return undefined;
  if (enabled !== "1") {
    throw new Error("Real Data Wrangler coexistence acceptance must be explicitly enabled with the literal value 1.");
  }
  return PINNED_DATA_WRANGLER_EXTENSION_ID;
}

const INCOMPLETE_XVFB_DIAGNOSTIC =
  "Xvfb stderr was suppressed because its complete stream contents were not available.";
const UNREADABLE_EDITOR_DIAGNOSTIC = "Unreadable acceptance failure";
const UNREADABLE_AGGREGATE_DIAGNOSTIC = "Nested acceptance failures were omitted because the aggregate was unreadable.";
const CURSOR_HEADLESS_XVFB_REMEDIATION =
  "Cursor failed before the acceptance harness started on Linux's zero-window headless Ozone platform. This can be an editor-platform incompatibility; install Xvfb and rerun explicitly with OPEN_WRANGLER_EDITOR_DISPLAY=xvfb (and set OPEN_WRANGLER_XVFB_EXECUTABLE if the binary is not on PATH). The compatibility run remains isolated and invisible.";
const EDITOR_DOWNLOAD_VERSION = /^(?:stable|insiders|(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/u;
const ISOLATED_EDITOR_ARGS = [
  "--force-disable-user-env",
  "--disable-updates",
  "--disable-crash-reporter",
  "--disable-telemetry",
  "--use-inmemory-secretstorage",
  "--password-store=basic",
  "--skip-add-to-recently-opened"
];
// Keep this list explicit: the extension host and its Python children inherit
// the editor environment, so an exclusion list would turn every new loader,
// credential, or tool-specific variable into an unreviewed injection path.
const INHERITED_EDITOR_ENVIRONMENT_KEYS = new Set([
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "COMMONPROGRAMW6432",
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "GDK_BACKEND",
  "HOME",
  "LANG",
  "LANGUAGE",
  "LOCALAPPDATA",
  "LC_ADDRESS",
  "LC_ALL",
  "LC_COLLATE",
  "LC_CTYPE",
  "LC_IDENTIFICATION",
  "LC_MEASUREMENT",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NAME",
  "LC_NUMERIC",
  "LC_PAPER",
  "LC_TELEPHONE",
  "LC_TIME",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL",
  "PROCESSOR_REVISION",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMW6432",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
  "USERPROFILE",
  "WAYLAND_DISPLAY",
  "WINDIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_SESSION_TYPE",
  "XDG_STATE_HOME"
]);
// These values are never copied implicitly. The runner must deliberately pass
// each one from its phase inputs or explicit capture configuration.
const CONTROLLED_EDITOR_ENVIRONMENT_KEYS = new Set([
  DISPLAY_MODE_ENV,
  TEMP_ROOT_ENV,
  "OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS",
  "OPEN_WRANGLER_EDITOR_CDP_PORT",
  "OPEN_WRANGLER_EXTENSION_TESTS",
  "OPEN_WRANGLER_PUBLIC_MEDIA_PIXEL_RATIO",
  "OPEN_WRANGLER_TEST_EDITOR",
  "OPEN_WRANGLER_TEST_EDITOR_PRODUCT_VERSION",
  "OPEN_WRANGLER_TEST_MODULE",
  "OPEN_WRANGLER_TEST_PHASE",
  "OPEN_WRANGLER_TEST_PROGRESS",
  "OPEN_WRANGLER_TEST_PYTHON",
  "OPEN_WRANGLER_TEST_RSCRIPT",
  "OPEN_WRANGLER_TEST_SELECTOR",
  "OPEN_WRANGLER_TEST_REMOTE_JUPYTER_DESCRIPTOR",
  "OPEN_WRANGLER_TEST_RUN_ID",
  "OPEN_WRANGLER_TEST_RESULT"
]);
const DETACHED_SESSION_ENVIRONMENT_KEYS = [
  "DESKTOP_SESSION",
  "ELECTRON_RENDERER_URL",
  "GDMSESSION",
  "GNOME_DESKTOP_SESSION_ID",
  "GNOME_KEYRING_CONTROL",
  "GNOME_SETUP_DISPLAY",
  "ICEAUTHORITY",
  "KDE_FULL_SESSION",
  "KDE_SESSION_UID",
  "SESSION_MANAGER",
  "SSH_AUTH_SOCK",
  "XAUTHORITY",
  "XDG_CURRENT_DESKTOP"
];
export function resolveEditorAcceptanceTemporaryParent(environment = process.env, platform = process.platform) {
  if (platform !== "win32") {
    const effectiveUid = process.geteuid?.();
    if (effectiveUid === undefined) throw new Error("Editor acceptance requires a protected POSIX temporary parent.");
    const inherited = environment.TMPDIR || environment.TMP || environment.TEMP;
    for (const candidate of [inherited, "/tmp"]) {
      if (typeof candidate !== "string" || !isAbsolute(candidate) || /[\0\r\n]/u.test(candidate)) continue;
      try {
        const parent = realpathSync(candidate);
        let protectedAncestry = true;
        // Match the kernel bootstrap's POSIX ancestry rule before preparing an editor.
        // A private runner child cannot protect a group-writable checkout above it.
        for (let component = parent; ; component = dirname(component)) {
          const metadata = lstatSync(component);
          if (
            !metadata.isDirectory() ||
            (metadata.uid !== 0 && metadata.uid !== effectiveUid) ||
            ((metadata.mode & 0o022) !== 0 && (metadata.mode & 0o1000) === 0)
          ) {
            protectedAncestry = false;
            break;
          }
          if (dirname(component) === component) break;
        }
        if (protectedAncestry) return parent;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(error?.code)) throw error;
      }
    }
    throw new Error("Editor acceptance requires a protected POSIX temporary parent; check TMPDIR and /tmp ancestry.");
  }
  const localAppData = platformEnvironmentEntries(environment, platform, "temporary-parent").find(
    ([key]) => key.toUpperCase() === "LOCALAPPDATA"
  )?.[1];
  if (typeof localAppData !== "string" || !/^[A-Za-z]:[\\/]/u.test(localAppData) || /[\0\r\n]/u.test(localAppData)) {
    throw new Error("Windows editor acceptance requires the original absolute local-drive LOCALAPPDATA profile.");
  }
  return win32.join(localAppData, "Temp");
}

export function configureEditorAcceptanceTempRoot(path, environment = process.env, platform = process.platform) {
  const root = resolve(path);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const privateDirectories = {
    HOME: join(root, "home"),
    USERPROFILE: join(root, "home"),
    XDG_RUNTIME_DIR: join(root, "runtime"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state")
  };
  if (platform === "win32") {
    privateDirectories.LOCALAPPDATA = join(root, "home", "AppData", "Local");
    for (const key of Object.keys(environment)) {
      if (key.toUpperCase() === "LOCALAPPDATA") delete environment[key];
    }
  }
  for (const directory of new Set(Object.values(privateDirectories))) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  Object.assign(environment, privateDirectories);
  environment[TEMP_ROOT_ENV] = root;
  // Keep editor, kernel and compiler temporary data inside this owned cleanup
  // root. Windows kernels require their profile's exact LocalAppData/Temp.
  const temporaryDirectory = platform === "win32" ? join(privateDirectories.LOCALAPPDATA, "Temp") : root;
  if (platform === "win32") mkdirSync(temporaryDirectory, { recursive: true, mode: 0o700 });
  environment.TMPDIR = temporaryDirectory;
  environment.TMP = temporaryDirectory;
  environment.TEMP = temporaryDirectory;
  for (const key of Object.keys(environment)) {
    if (key.toUpperCase() === "HOMEDRIVE" || key.toUpperCase() === "HOMEPATH") delete environment[key];
  }
  return root;
}

export function createEditorAcceptanceEnvironment(environment = process.env, overrides = {}) {
  return createEditorAcceptanceEnvironmentForPlatform(environment, overrides, process.platform);
}

export function createEditorAcceptanceEnvironmentForPlatform(
  environment = process.env,
  overrides = {},
  platform = process.platform
) {
  const isolated = {};
  for (const [key, value] of platformEnvironmentEntries(environment, platform, "inherited")) {
    if (value === undefined) continue;
    const normalizedKey = platform === "win32" ? key.toUpperCase() : key;
    if (!INHERITED_EDITOR_ENVIRONMENT_KEYS.has(normalizedKey)) continue;
    if (normalizedKey !== "DBUS_SESSION_BUS_ADDRESS" && isSensitiveEditorEnvironmentValue(value)) continue;
    validateEditorEnvironmentValue(normalizedKey, value);
    isolated[normalizedKey] = value;
  }
  for (const [key, value] of platformEnvironmentEntries(overrides, platform, "override")) {
    const normalizedKey = platform === "win32" ? key.toUpperCase() : key;
    if (
      !INHERITED_EDITOR_ENVIRONMENT_KEYS.has(normalizedKey) &&
      !CONTROLLED_EDITOR_ENVIRONMENT_KEYS.has(normalizedKey)
    ) {
      throw new Error(`Editor acceptance does not allow the ${JSON.stringify(key)} environment override.`);
    }
    if (value === undefined) {
      delete isolated[normalizedKey];
      continue;
    }
    if (normalizedKey !== "DBUS_SESSION_BUS_ADDRESS" && isSensitiveEditorEnvironmentValue(value)) {
      throw new Error(`Editor acceptance rejected a credential-bearing value for ${JSON.stringify(key)}.`);
    }
    validateEditorEnvironmentValue(normalizedKey, value);
    isolated[normalizedKey] = value;
  }
  return isolated;
}

function platformEnvironmentEntries(environment, platform, description) {
  const entries = Object.entries(environment);
  if (platform !== "win32") return entries;
  const seen = new Map();
  for (const [key] of entries) {
    const normalizedKey = key.toUpperCase();
    if (seen.has(normalizedKey)) {
      throw new Error(
        `Editor acceptance rejected colliding Windows ${description} environment keys ${JSON.stringify(seen.get(normalizedKey))} and ${JSON.stringify(key)}.`
      );
    }
    seen.set(normalizedKey, key);
  }
  return entries;
}

function validateEditorEnvironmentValue(key, value) {
  if (key === "DBUS_SESSION_BUS_ADDRESS" && !isSafeLocalDbusAddress(value)) {
    throw new Error(
      "Editor acceptance requires DBUS_SESSION_BUS_ADDRESS to name one local unix:path or unix:abstract transport."
    );
  }
}

function isSafeLocalDbusAddress(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes(";") || /[\0\r\n]/u.test(value)) return false;
  const match = /^unix:(.+)$/u.exec(value);
  if (!match) return false;
  const parameters = new Map();
  for (const part of match[1].split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) return false;
    const key = part.slice(0, separator);
    const rawValue = part.slice(separator + 1);
    if (parameters.has(key) || !/^(?:path|abstract|guid)$/u.test(key)) return false;
    let decoded;
    try {
      decoded = decodeURIComponent(rawValue);
    } catch {
      return false;
    }
    if (!decoded || /[\0\r\n]/u.test(decoded)) return false;
    parameters.set(key, decoded);
  }
  const path = parameters.get("path");
  const abstract = parameters.get("abstract");
  if (Boolean(path) === Boolean(abstract)) return false;
  if (path && !path.startsWith("/")) return false;
  const guid = parameters.get("guid");
  if (guid && !/^[0-9a-f]{32}$/iu.test(guid)) return false;
  return parameters.size === (guid ? 2 : 1);
}

function isSensitiveEditorEnvironmentValue(value) {
  if (typeof value !== "string") return true;
  const redacted = redactEditorAcceptanceText(value);
  // Evidence normalization also decodes security-looking backslash escapes.
  // A legitimate Windows path such as C:\tool\x64 therefore changes even
  // though it contains no credential. Every actual credential substitution
  // uses the redaction marker below; private-key material fails with undefined.
  return redacted === undefined || redacted.includes("<redacted");
}

export async function startIsolatedEditorDisplay({
  platform = process.platform,
  environment = process.env,
  spawnProcess = spawn,
  startupTimeoutMs = XVFB_START_TIMEOUT_MS,
  isolateRuntime = isolateLinuxEditorEnvironment,
  readDisplayNumber = readXvfbDisplayNumber,
  stopProcess = stopChild
} = {}) {
  const mode = editorDisplayMode(environment);
  if (platform !== "linux" || mode === "current") {
    if (platform === "linux") {
      console.warn(
        `Linux editor acceptance is using the current desktop because ${DISPLAY_MODE_ENV}=current was set explicitly.`
      );
    }
    return { display: environment.DISPLAY, isolated: false, mode: "current", stop: async () => undefined };
  }

  if (mode === "headless") {
    const runtime = isolateRuntime(environment, mode);
    console.log(
      "Editor acceptance is using Chromium's zero-window headless platform; it cannot open or focus a desktop window."
    );
    const stop = createRuntimeCleanup(runtime);
    return {
      display: undefined,
      isolated: true,
      mode,
      stop
    };
  }

  const executable = environment[XVFB_EXECUTABLE_ENV] || "Xvfb";
  const child = spawnProcess(
    executable,
    [
      "-displayfd",
      "3",
      "-screen",
      "0",
      "1920x1080x24",
      "-dpi",
      "96",
      "-nolisten",
      "tcp",
      "-noreset",
      "-extension",
      "GLX"
    ],
    {
      env: createEditorAcceptanceEnvironmentForPlatform(environment, {}, platform),
      stdio: ["ignore", "ignore", "pipe", "pipe"]
    }
  );
  const exit = childExit(child);
  let displayNumber;
  let runtime;
  try {
    displayNumber = await readDisplayNumber(child, exit, startupTimeoutMs);
    runtime = isolateRuntime(environment, mode, `:${displayNumber}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const startupError = new Error(
      `Linux editor acceptance could not start its private Xvfb display: ${detail} Install Xvfb (for example, \`sudo apt-get install xvfb\` on Ubuntu/Debian), configure ${XVFB_EXECUTABLE_ENV}, or set ${DISPLAY_MODE_ENV}=current only when a visible, focus-stealing debug run is intentional.`,
      { cause: error }
    );
    try {
      await stopPrivateDisplayProcess(stopProcess, child, exit);
    } catch (stopError) {
      throw new AggregateError(
        [startupError, stopError],
        "The private Xvfb display failed during setup and its child process did not shut down cleanly."
      );
    }
    throw startupError;
  }

  const display = `:${displayNumber}`;
  console.log(`Editor acceptance is isolated on private Xvfb display ${display}; it cannot take desktop focus.`);

  const stopDisplay = retryableCleanup(
    [{ run: () => stopPrivateDisplayProcess(stopProcess, child, exit), complete: false }],
    "The private Xvfb process did not shut down cleanly."
  );
  const restoreRuntime = createRuntimeCleanup(runtime);
  const stop = async ({ preservePrivateFiles = false } = {}) => {
    let displayError;
    try {
      await stopDisplay();
    } catch (error) {
      displayError = error;
    }
    let runtimeError;
    try {
      await restoreRuntime({
        preservePrivateFiles: preservePrivateFiles || editorProcessTreeMayBeLive(displayError)
      });
    } catch (error) {
      runtimeError = error;
    }
    if (displayError && runtimeError) {
      throw new AggregateError(
        [displayError, runtimeError],
        "The private Xvfb editor environment did not shut down cleanly."
      );
    }
    if (displayError) throw displayError;
    if (runtimeError) throw runtimeError;
  };
  return {
    display,
    isolated: true,
    mode,
    stop
  };
}

function retryableCleanup(steps, message) {
  let activeAttempt;
  return async function stop() {
    if (steps.every((step) => step.complete)) return;
    if (activeAttempt) return activeAttempt;
    activeAttempt = (async () => {
      const errors = [];
      for (const step of steps) {
        if (step.complete) continue;
        try {
          await step.run();
          step.complete = true;
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, message);
    })();
    try {
      await activeAttempt;
    } finally {
      activeAttempt = undefined;
    }
  };
}

function createRuntimeCleanup(runtime) {
  let fullyRemoved = false;
  let activeAttempt;
  return async function cleanupRuntime({ preservePrivateFiles = false } = {}) {
    if (fullyRemoved) return;
    if (activeAttempt) return activeAttempt;
    const removePrivateFiles = !preservePrivateFiles;
    activeAttempt = Promise.resolve()
      .then(() => runtime.restore({ removePrivateFiles }))
      .then(() => {
        if (removePrivateFiles) fullyRemoved = true;
      });
    try {
      await activeAttempt;
    } finally {
      activeAttempt = undefined;
    }
  };
}

export function editorDisplayLaunchArgs(platform = process.platform, environment = process.env) {
  if (platform !== "linux") return [...ISOLATED_EDITOR_ARGS];
  const mode = editorDisplayMode(environment);
  if (mode === "headless") {
    return [
      "--ozone-platform=headless",
      "--ozone-override-screen-size=1920,1080",
      "--disable-gpu",
      ...ISOLATED_EDITOR_ARGS
    ];
  }
  if (mode === "xvfb") return ["--ozone-platform=x11", ...ISOLATED_EDITOR_ARGS];
  return [...ISOLATED_EDITOR_ARGS];
}

export function assertEditorUserDataIpcPathSafe(userData, editorVersion, platform = process.platform) {
  if (platform !== "darwin") return;
  if (typeof userData !== "string" || !posix.isAbsolute(userData) || /[\0\r\n]/u.test(userData)) {
    throw new Error("macOS editor acceptance requires one absolute, single-line user-data path.");
  }
  if (typeof editorVersion !== "string" || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(editorVersion)) {
    throw new Error("macOS editor acceptance requires a numeric major.minor.patch editor version.");
  }
  // VS Code derives its static main-process socket from --user-data-dir and
  // truncates only the version component. Node 24 rejects rather than silently
  // truncating an overlong sockaddr_un path, so fail before any process starts.
  const handle = posix.join(posix.resolve(userData), `${editorVersion.slice(0, 4)}-main.sock`);
  if (Buffer.byteLength(handle, "utf8") >= MACOS_EDITOR_IPC_PATH_LIMIT_BYTES) {
    throw new Error(
      `macOS editor acceptance requires its main IPC handle to be shorter than ${MACOS_EDITOR_IPC_PATH_LIMIT_BYTES} UTF-8 bytes; shorten the isolated profile layout.`
    );
  }
}

function editorDisplayMode(environment) {
  const mode = environment[DISPLAY_MODE_ENV] ?? "headless";
  if (mode !== "headless" && mode !== "xvfb" && mode !== "current") {
    throw new Error(`${DISPLAY_MODE_ENV} must be "headless", "xvfb", or "current".`);
  }
  return mode;
}

function isolateLinuxEditorEnvironment(environment, mode, display) {
  const temporaryRoot = environment[TEMP_ROOT_ENV] ? resolve(environment[TEMP_ROOT_ENV]) : tmpdir();
  mkdirSync(temporaryRoot, { recursive: true, mode: 0o700 });
  // VS Code places a Unix-domain socket below XDG_RUNTIME_DIR. Keep the
  // generated component deliberately short so ordinary workspace paths stay
  // below Linux's 107-byte sockaddr_un limit.
  const runtimeDirectory = mkdtempSync(join(temporaryRoot, "r-"));
  chmodSync(runtimeDirectory, 0o700);
  const homeDirectory = join(runtimeDirectory, "home");
  const configDirectory = join(runtimeDirectory, "config");
  const cacheDirectory = join(runtimeDirectory, "cache");
  const dataDirectory = join(runtimeDirectory, "data");
  const stateDirectory = join(runtimeDirectory, "state");
  for (const directory of [homeDirectory, configDirectory, cacheDirectory, dataDirectory, stateDirectory]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const changedEnvironment = new Map();
  setEnvironmentValue(environment, changedEnvironment, "HOME", homeDirectory);
  setEnvironmentValue(environment, changedEnvironment, "USERPROFILE", homeDirectory);
  setEnvironmentValue(environment, changedEnvironment, "XDG_RUNTIME_DIR", runtimeDirectory);
  setEnvironmentValue(environment, changedEnvironment, "XDG_CONFIG_HOME", configDirectory);
  setEnvironmentValue(environment, changedEnvironment, "XDG_CACHE_HOME", cacheDirectory);
  setEnvironmentValue(environment, changedEnvironment, "XDG_DATA_HOME", dataDirectory);
  setEnvironmentValue(environment, changedEnvironment, "XDG_STATE_HOME", stateDirectory);
  setEnvironmentValue(environment, changedEnvironment, "DISPLAY", display);
  setEnvironmentValue(environment, changedEnvironment, "WAYLAND_DISPLAY", undefined);
  setEnvironmentValue(environment, changedEnvironment, "GDK_BACKEND", mode === "xvfb" ? "x11" : undefined);
  setEnvironmentValue(environment, changedEnvironment, "XDG_SESSION_TYPE", mode === "xvfb" ? "x11" : "tty");
  for (const key of DETACHED_SESSION_ENVIRONMENT_KEYS) {
    setEnvironmentValue(environment, changedEnvironment, key, undefined);
  }
  for (const key of Object.keys(environment)) {
    if (/^(?:VSCODE|CURSOR).*IPC/iu.test(key)) {
      setEnvironmentValue(environment, changedEnvironment, key, undefined);
    }
  }
  let environmentRestored = false;
  let privateFilesRemoved = false;
  return {
    restore({ removePrivateFiles = true } = {}) {
      if (!environmentRestored) {
        restoreEnvironment(environment, changedEnvironment);
        environmentRestored = true;
      }
      if (removePrivateFiles && !privateFilesRemoved) {
        rmSync(runtimeDirectory, { recursive: true, force: true });
        privateFilesRemoved = true;
      }
    }
  };
}

function linuxEditorPhaseLaunchDirectory(environment, phaseEnvironment, platform) {
  if (platform !== "linux") return undefined;
  const runtimeDirectory = phaseEnvironment.XDG_RUNTIME_DIR;
  if (
    typeof runtimeDirectory !== "string" ||
    !isAbsolute(runtimeDirectory) ||
    Buffer.byteLength(runtimeDirectory, "utf8") + 1 + LINUX_EDITOR_IPC_SUFFIX_BUDGET_BYTES <
      LINUX_EDITOR_IPC_PATH_LIMIT_BYTES
  ) {
    return undefined;
  }

  const privateRoot = environment[TEMP_ROOT_ENV];
  if (typeof privateRoot !== "string" || !isAbsolute(privateRoot)) {
    throw new Error(
      "Linux editor acceptance cannot shorten an oversized runtime socket path without its owned private root."
    );
  }
  const resolvedRoot = resolve(privateRoot);
  const resolvedRuntime = resolve(runtimeDirectory);
  const relativeRuntime = relative(resolvedRoot, resolvedRuntime);
  if (
    relativeRuntime.length === 0 ||
    relativeRuntime === ".." ||
    relativeRuntime.startsWith(`..${sep}`) ||
    isAbsolute(relativeRuntime) ||
    relativeRuntime.includes(sep)
  ) {
    throw new Error(
      "Linux editor acceptance requires an oversized runtime directory to be one direct child of its owned private root."
    );
  }

  let rootMetadata;
  let runtimeMetadata;
  let canonicalRoot;
  let canonicalRuntime;
  try {
    rootMetadata = lstatSync(resolvedRoot, { bigint: true });
    runtimeMetadata = lstatSync(resolvedRuntime, { bigint: true });
    canonicalRoot = realpathSync(resolvedRoot);
    canonicalRuntime = realpathSync(resolvedRuntime);
  } catch {
    throw new Error("Linux editor acceptance could not verify its oversized private runtime directory.");
  }
  const expectedUid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
  if (
    !rootMetadata.isDirectory() ||
    rootMetadata.isSymbolicLink() ||
    !runtimeMetadata.isDirectory() ||
    runtimeMetadata.isSymbolicLink() ||
    (rootMetadata.mode & 0o777n) !== 0o700n ||
    (runtimeMetadata.mode & 0o777n) !== 0o700n ||
    (expectedUid !== undefined && (rootMetadata.uid !== expectedUid || runtimeMetadata.uid !== expectedUid)) ||
    relative(canonicalRoot, canonicalRuntime) !== relativeRuntime
  ) {
    throw new Error("Linux editor acceptance rejected an unowned or redirected private runtime directory.");
  }

  // VS Code and Cursor derive a Unix-domain IPC socket below XDG_RUNTIME_DIR.
  // A deeply nested checkout can make that absolute name exceed Linux's
  // sockaddr_un limit before the acceptance harness starts. Keep the real
  // directory inside the one owned private root, launch from that root, and
  // expose only its direct-child name to the editor.
  phaseEnvironment.XDG_RUNTIME_DIR = relativeRuntime;
  return resolvedRoot;
}

export async function readXvfbDisplayNumber(child, exit, timeoutMs) {
  const displayOutput = child.stdio?.[3];
  if (!displayOutput || typeof displayOutput.on !== "function") {
    throw new Error("Xvfb did not expose its display-number pipe.");
  }
  const stderrChunks = [];
  let stderrBytes = 0;
  let stderrExceeded = false;
  let stderrComplete = child.stderr?.readableEnded === true;
  const onStderr = (chunk) => {
    if (stderrExceeded) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (stderrBytes + buffer.length > XVFB_DIAGNOSTIC_MAX_BYTES) {
      stderrChunks.length = 0;
      stderrBytes = 0;
      stderrExceeded = true;
      return;
    }
    stderrChunks.push(Buffer.from(buffer));
    stderrBytes += buffer.length;
  };
  child.stderr?.on("data", onStderr);
  const onStderrEnd = () => {
    stderrComplete = true;
  };
  child.stderr?.once("end", onStderrEnd);

  const stderrSuffix = () => {
    if (child.stderr && !stderrComplete) return ` ${INCOMPLETE_XVFB_DIAGNOSTIC}`;
    if (stderrExceeded) return ` ${OVERSIZED_EDITOR_DIAGNOSTIC}`;
    const complete = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
    if (!complete) return "";
    return ` ${sanitizeHarnessFailure(complete)}`;
  };

  let timer;
  let output = "";
  let outputBytes = 0;
  let onDisplayData;
  let onChildError;
  try {
    return await Promise.race([
      new Promise((resolveDisplay, rejectDisplay) => {
        onDisplayData = (chunk) => {
          const text = String(chunk);
          outputBytes += Buffer.byteLength(text, "utf8");
          if (outputBytes > XVFB_DISPLAY_OUTPUT_MAX_BYTES) {
            rejectDisplay(
              new Error(`Xvfb display-number output exceeded ${XVFB_DISPLAY_OUTPUT_MAX_BYTES} UTF-8 bytes.`)
            );
            return;
          }
          output += text;
          const lineEnd = output.indexOf("\n");
          if (lineEnd < 0) return;
          const value = output.slice(0, lineEnd).trim();
          if (!/^(?:0|[1-9][0-9]{0,4})$/u.test(value)) {
            rejectDisplay(new Error("Xvfb returned an invalid display number."));
            return;
          }
          resolveDisplay(Number(value));
        };
        onChildError = rejectDisplay;
        displayOutput.on("data", onDisplayData);
        child.once("error", onChildError);
      }),
      exit.then(({ code, signal }) => {
        throw new Error(`Xvfb exited before it became ready (code ${code}, signal ${signal}).${stderrSuffix()}`);
      }),
      new Promise((_, rejectTimeout) => {
        timer = setTimeout(() => {
          rejectTimeout(new Error(`Xvfb did not become ready within ${timeoutMs}ms.${stderrSuffix()}`));
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
    if (onDisplayData) displayOutput.off("data", onDisplayData);
    if (onChildError) child.off("error", onChildError);
    child.stderr?.off("data", onStderr);
    child.stderr?.off("end", onStderrEnd);
  }
}

function setEnvironmentValue(environment, previousValues, key, value) {
  previousValues.set(key, {
    existed: Object.prototype.hasOwnProperty.call(environment, key),
    value: environment[key]
  });
  if (value === undefined) delete environment[key];
  else environment[key] = value;
}

function restoreEnvironment(environment, previousValues) {
  for (const [key, previous] of previousValues) {
    if (previous.existed) environment[key] = previous.value;
    else delete environment[key];
  }
}

function childExit(child) {
  return new Promise((resolveExit) => {
    let settled = false;
    const settle = (state) => {
      if (settled) return;
      settled = true;
      child.off("error", onError);
      child.off("exit", onExit);
      resolveExit(state);
    };
    const onError = (error) => {
      // A late stream/process error is not proof that an already-started child exited.
      // Only a spawn failure (no pid) may settle this lifecycle without an exit event.
      if (child.pid === undefined) settle({ error });
    };
    const onExit = (code, signal) => settle({ code, signal });
    child.on("error", onError);
    child.once("exit", onExit);
  });
}

function createChildCloseObserver(child) {
  let release;
  const promise = new Promise((resolveClose) => {
    let settled = false;
    let firstError;
    let firstErrorReason;
    let lateErrorSink;
    let lateClose;
    const removeListeners = () => {
      child.off("error", onError);
      child.off("close", onClose);
    };
    const settle = (state) => {
      if (settled) return;
      settled = true;
      removeListeners();
      resolveClose(state);
    };
    const onError = (error) => {
      // Neither a spawn failure nor a late process/stream error proves that
      // every inherited output handle has closed. Preserve the first error for
      // classification, but require the ChildProcess close event itself.
      if (firstError === undefined) {
        firstError = error;
        firstErrorReason = child.pid === undefined ? "spawn-error" : "child-error";
      }
    };
    const onClose = (code, signal) =>
      settle(firstError ? { error: firstError, errorReason: firstErrorReason, code, signal } : { code, signal });
    release = () => {
      if (settled) return firstError;
      lateErrorSink = () => undefined;
      lateClose = () => {
        child.off("error", lateErrorSink);
        child.off("close", lateClose);
      };
      child.on("error", lateErrorSink);
      child.once("close", lateClose);
      settle(firstError ? { released: true, error: firstError, errorReason: firstErrorReason } : { released: true });
      return firstError;
    };
    child.on("error", onError);
    child.once("close", onClose);
  });
  return Object.freeze({ promise, release });
}

function childClose(child) {
  return createChildCloseObserver(child).promise;
}

async function stopChild(child, exit) {
  try {
    return await stopChildWithVerifiedExit(child, exit);
  } catch (error) {
    if (editorProcessTreeMayBeLive(error)) throw error;
    throw unverifiedEditorProcessTreeError("The private Xvfb process could not be verified as stopped.", error);
  }
}

async function stopPrivateDisplayProcess(stopProcess, child, exit) {
  try {
    await stopProcess(child, exit);
  } catch (error) {
    if (editorProcessTreeMayBeLive(error)) throw error;
    throw unverifiedEditorProcessTreeError("The private Xvfb process could not be verified as stopped.", error);
  }
}

async function stopChildWithVerifiedExit(child, exit) {
  const isRunning = () => child.exitCode === null && child.signalCode === null && child.pid !== undefined;
  if (!isRunning()) return;
  child.kill("SIGTERM");
  await waitForChildExit(exit, XVFB_STOP_TIMEOUT_MS);
  if (!isRunning()) return;
  if (isRunning()) child.kill("SIGKILL");
  await waitForChildExit(exit, XVFB_STOP_TIMEOUT_MS);
  if (!isRunning()) return;
  throw unverifiedEditorProcessTreeError("The private Xvfb process remained after forced termination.");
}

export function resolvePackagedVscodeAcquisitionPlan(environment, pathExists) {
  if (environment === null || typeof environment !== "object" || Array.isArray(environment)) {
    throw new TypeError("Packaged VS Code acquisition requires an environment object.");
  }
  if (typeof pathExists !== "function") {
    throw new TypeError("Packaged VS Code acquisition requires a path-existence function.");
  }
  if (Object.hasOwn(environment, "VSCODE_TEST_VERSION")) {
    return { kind: "download", version: environment.VSCODE_TEST_VERSION };
  }

  const executable = environment.OPEN_WRANGLER_VSCODE_EXECUTABLE ?? DEFAULT_PACKAGED_VSCODE_EXECUTABLE;
  const cli = environment.OPEN_WRANGLER_VSCODE_CLI ?? DEFAULT_PACKAGED_VSCODE_CLI;
  if (pathExists(executable) && pathExists(cli)) {
    return {
      kind: "existing",
      editor: { name: "VS Code", key: "vscode", executable, cli, sharedDataDir: true }
    };
  }
  return { kind: "download", version: "stable" };
}

export async function downloadEditorWithRetry(
  version,
  attempts = 3,
  {
    attemptTimeoutMs = EDITOR_DOWNLOAD_ATTEMPT_TIMEOUT_MS,
    retryWait = delay,
    runCommand = runBoundedEditorCommand,
    helperPath = EDITOR_DOWNLOAD_HELPER_PATH,
    environment = createEditorAcceptanceEnvironment()
  } = {}
) {
  if (
    typeof version !== "string" ||
    version.length > 128 ||
    /[\0\r\n\u2028\u2029]/u.test(version) ||
    !EDITOR_DOWNLOAD_VERSION.test(version) ||
    isSensitiveEditorEnvironmentValue(version)
  ) {
    throw new Error('An editor download version must be "stable", "insiders", or a numeric major.minor.patch version.');
  }
  if (!Number.isSafeInteger(attempts) || attempts <= 0) {
    throw new Error("An editor download attempt count must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(attemptTimeoutMs) || attemptTimeoutMs <= 0) {
    throw new Error("An editor download attempt timeout must be a positive safe integer.");
  }
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const { stdout } = await runCommand(
        {
          executable: process.execPath,
          args: [helperPath, version],
          environment,
          label: `Editor download attempt ${attempt}/${attempts}`
        },
        {
          timeoutMs: attemptTimeoutMs,
          maxOutputBytes: EDITOR_DOWNLOAD_COMMAND_OUTPUT_MAX_BYTES,
          terminationGraceMs: 0
        }
      );
      return parseEditorDownloadResult(stdout, version);
    } catch (error) {
      lastError = error;
      if (error?.code === EDITOR_COMMAND_RESOURCE_FAILURE_CODE || attempt === attempts) break;
      const waitMs = attempt * 2_000;
      // Downloader failures can contain signed CDN URLs. Final details are retained
      // only through the sanitized acceptance-evidence path.
      console.warn(`Editor download failed on attempt ${attempt}/${attempts}; retrying in ${waitMs}ms.`);
      await retryWait(waitMs);
    }
  }
  throw sanitizeEditorDownloadFailure(lastError, version, attempts);
}

function sanitizeEditorDownloadFailure(error, version, attempts) {
  let rawDetail;
  try {
    rawDetail = error instanceof Error ? error.message : String(error);
  } catch {
    rawDetail = "The isolated downloader failed with an unreadable value.";
  }
  const replacements = [...new Set([process.env.HOME, process.env.USERPROFILE].filter(Boolean))].map((value) => [
    value,
    "<host-home>"
  ]);
  const redacted = redactEditorAcceptanceText(rawDetail, replacements);
  const detail = redacted === undefined ? "Sensitive helper details were suppressed." : redacted.slice(0, 16_000);
  const failure = new Error(
    `Editor download failed after ${attempts} bounded attempt${attempts === 1 ? "" : "s"}: ${detail}`
  );
  if (error?.code === EDITOR_COMMAND_RESOURCE_FAILURE_CODE) failure.code = EDITOR_COMMAND_RESOURCE_FAILURE_CODE;
  if (editorProcessTreeMayBeLive(error)) {
    failure.details = { treeVerifiedStopped: false };
  }
  return failure;
}

function parseEditorDownloadResult(stdout, version) {
  if (typeof stdout !== "string" || Buffer.byteLength(stdout, "utf8") > EDITOR_DOWNLOAD_RESULT_MAX_BYTES) {
    throw new Error(`Editor download ${version} returned an oversized or non-text result.`);
  }
  const lines = stdout.endsWith("\n") ? stdout.slice(0, -1).split("\n") : stdout.split("\n");
  if (lines.length !== 1 || lines[0].length === 0 || lines[0].includes("\r")) {
    throw new Error(`Editor download ${version} returned a malformed result envelope.`);
  }
  let result;
  try {
    result = JSON.parse(lines[0]);
  } catch (error) {
    throw new Error(`Editor download ${version} returned invalid JSON.`, { cause: error });
  }
  if (!result || typeof result !== "object" || result.protocol !== 1 || typeof result.ok !== "boolean") {
    throw new Error(`Editor download ${version} returned an unsupported result envelope.`);
  }
  if (!result.ok) {
    const detail =
      typeof result.error === "string" && result.error.length > 0 && result.error.length <= 16_000
        ? result.error
        : "The isolated downloader did not provide a bounded error.";
    throw new Error(`Editor download ${version} failed: ${detail}`);
  }
  if (
    typeof result.executablePath !== "string" ||
    result.executablePath.length === 0 ||
    result.executablePath.length > 16_384 ||
    /[\0\r\n]/u.test(result.executablePath) ||
    !isAbsolute(result.executablePath)
  ) {
    throw new Error(`Editor download ${version} returned an invalid executable path.`);
  }
  return result.executablePath;
}

export function resolveDownloadedEditorCliPath(executablePath, platform = process.platform) {
  if (platform === "win32") {
    const executableName = win32.basename(executablePath).toLowerCase();
    if (executableName !== "code.exe" && executableName !== "code - insiders.exe") {
      throw new Error("A downloaded Windows VS Code executable has an unsupported product filename.");
    }
    return win32.resolve(
      win32.dirname(executablePath),
      "bin",
      executableName === "code - insiders.exe" ? "code-insiders.cmd" : "code.cmd"
    );
  }
  if (platform === "darwin") {
    return posix.resolve(posix.dirname(executablePath), "../Resources/app/bin/code");
  }
  return resolveCliPathFromVSCodeExecutablePath(executablePath, platform);
}

function isContainedWindowsPath(parent, candidate) {
  const child = win32.relative(parent, candidate);
  return child.length > 0 && child !== ".." && !child.startsWith(`..${win32.sep}`) && !win32.isAbsolute(child);
}

function validateWindowsEditorCliPath(path, description) {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.length > 16_384 ||
    /[\0\r\n]/u.test(path) ||
    !win32.isAbsolute(path)
  ) {
    throw new Error(`The Windows editor ${description} must be one absolute, bounded path.`);
  }
  return win32.resolve(path);
}

function readBoundedWindowsEditorInstallationEntries(root) {
  const directory = opendirSync(root);
  const entries = [];
  try {
    while (true) {
      const entry = directory.readSync();
      if (!entry) return entries;
      if (entries.length >= 4_096) {
        throw new Error("The Windows editor installation root contains too many entries for bounded discovery.");
      }
      entries.push(entry);
    }
  } finally {
    directory.closeSync();
  }
}

/**
 * Resolve the direct equivalent of VS Code's Windows `bin/code.cmd` launcher.
 * The wrapper itself is deliberately never executed: setup remains shell-free,
 * while Electron runs the installation's own CLI entry point in Node mode.
 */
export function resolveEditorCliLaunch(
  editor,
  environment = createEditorAcceptanceEnvironment(),
  {
    platform = process.platform,
    lstatPath = lstatSync,
    realpathPath = realpathSync,
    readInstallationEntries = readBoundedWindowsEditorInstallationEntries
  } = {}
) {
  if (!editor || typeof editor !== "object") throw new Error("An editor CLI launch requires editor metadata.");
  if (platform !== "win32") {
    if (typeof editor.cli !== "string" || editor.cli.length === 0) {
      throw new Error("An editor CLI launch requires a CLI executable.");
    }
    return { executable: editor.cli, argsPrefix: [], environment };
  }

  const executable = validateWindowsEditorCliPath(editor.executable, "executable");
  const wrapper = validateWindowsEditorCliPath(editor.cli, "CLI wrapper");
  const installationRoot = win32.dirname(executable);
  const executableName = win32.basename(executable).toLowerCase();
  const expectedWrapper =
    editor.key === "cursor" && executableName === "cursor.exe"
      ? win32.resolve(installationRoot, "resources", "app", "bin", "cursor.cmd")
      : editor.key === "vscode" && executableName === "code.exe"
        ? win32.resolve(installationRoot, "bin", "code.cmd")
        : editor.key === "vscode" && executableName === "code - insiders.exe"
          ? win32.resolve(installationRoot, "bin", "code-insiders.cmd")
          : undefined;
  if (
    expectedWrapper === undefined ||
    wrapper.toLowerCase() !== expectedWrapper.toLowerCase() ||
    win32.extname(wrapper).toLowerCase() !== ".cmd"
  ) {
    throw new Error("The Windows editor executable and CLI wrapper must match one supported product layout.");
  }
  let canonicalRoot;
  let canonicalExecutable;
  let canonicalWrapper;
  let canonicalEntryPoint;
  let cliEntryPoint;
  try {
    const rootSnapshot = lstatPath(installationRoot);
    const executableSnapshot = lstatPath(executable);
    const wrapperSnapshot = lstatPath(wrapper);
    if (
      rootSnapshot.isSymbolicLink() ||
      !rootSnapshot.isDirectory() ||
      executableSnapshot.isSymbolicLink() ||
      !executableSnapshot.isFile() ||
      wrapperSnapshot.isSymbolicLink() ||
      !wrapperSnapshot.isFile()
    ) {
      throw new Error("invalid editor installation file type");
    }

    const entryPointCandidates = [win32.resolve(installationRoot, "resources", "app", "out", "cli.js")];
    const entries = readInstallationEntries(installationRoot);
    if (!Array.isArray(entries) || entries.length > 4_096) throw new Error("invalid bounded directory result");
    for (const entry of entries) {
      if (!entry || typeof entry.name !== "string" || entry.name.length > 255) {
        throw new Error("invalid editor installation directory entry");
      }
      if (!/^[0-9a-f]{10}$/iu.test(entry.name)) continue;
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("invalid versioned editor directory");
      const versionRoot = win32.resolve(installationRoot, entry.name);
      const versionSnapshot = lstatPath(versionRoot);
      if (versionSnapshot.isSymbolicLink() || !versionSnapshot.isDirectory()) {
        throw new Error("invalid versioned editor directory type");
      }
      entryPointCandidates.push(win32.resolve(versionRoot, "resources", "app", "out", "cli.js"));
    }

    const verifiedEntryPoints = [];
    for (const candidate of entryPointCandidates) {
      let candidateSnapshot;
      try {
        candidateSnapshot = lstatPath(candidate);
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
        throw error;
      }
      if (candidateSnapshot.isSymbolicLink() || !candidateSnapshot.isFile()) {
        throw new Error("invalid editor CLI entry point type");
      }
      verifiedEntryPoints.push(candidate);
    }
    if (verifiedEntryPoints.length !== 1) throw new Error("ambiguous editor CLI entry point layout");
    [cliEntryPoint] = verifiedEntryPoints;

    canonicalRoot = realpathPath(installationRoot);
    canonicalExecutable = realpathPath(executable);
    canonicalWrapper = realpathPath(wrapper);
    canonicalEntryPoint = realpathPath(cliEntryPoint);
  } catch {
    throw new Error("The Windows editor CLI launch requires a complete regular installation layout.");
  }
  if (
    !isContainedWindowsPath(canonicalRoot, canonicalExecutable) ||
    !isContainedWindowsPath(canonicalRoot, canonicalWrapper) ||
    !isContainedWindowsPath(canonicalRoot, canonicalEntryPoint)
  ) {
    throw new Error("The Windows editor CLI launch escaped its verified installation root.");
  }

  return {
    executable,
    argsPrefix: [cliEntryPoint],
    environment: {
      ...createEditorAcceptanceEnvironmentForPlatform(environment, {}, "win32"),
      ELECTRON_RUN_AS_NODE: "1"
    }
  };
}

export function spawnOwnedEditorProcess(executable, args, options, { spawnProcess = spawn } = {}) {
  return spawnProcess(executable, args, options);
}

export async function runBoundedEditorCommand(
  {
    executable,
    args = [],
    environment = createEditorAcceptanceEnvironment(),
    label = "Editor command",
    beforeSpawnCheck,
    input
  },
  {
    platform = process.platform,
    spawnProcess,
    timeoutMs = 60_000,
    maxOutputBytes = EDITOR_COMMAND_OUTPUT_MAX_BYTES,
    terminationGraceMs = EDITOR_COMMAND_TERMINATION_GRACE_MS,
    killGraceMs = EDITOR_COMMAND_KILL_GRACE_MS,
    windowsTreeKill,
    windowsTreeKillTimeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS,
    signalSource = process,
    now = () => performance.now()
  } = {}
) {
  if (
    input !== undefined &&
    (!Buffer.isBuffer(input) || input.length <= 0 || input.length > 65_536 || platform === "win32")
  ) {
    throw new Error("A bounded editor command input must be one non-empty POSIX Buffer no larger than 65536 bytes.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("An editor command timeout must be a positive safe integer.");
  }
  if (
    !Number.isSafeInteger(maxOutputBytes) ||
    maxOutputBytes <= 0 ||
    maxOutputBytes > EDITOR_COMMAND_OUTPUT_MAX_BYTES
  ) {
    throw new Error(
      `An editor command output limit must be a positive safe integer no larger than ${EDITOR_COMMAND_OUTPUT_MAX_BYTES}.`
    );
  }

  const startedAt = now();
  let child;
  try {
    if (beforeSpawnCheck !== undefined && typeof beforeSpawnCheck !== "function") {
      throw new Error("An editor command pre-spawn check must be one synchronous callback.");
    }
    if (beforeSpawnCheck?.() !== undefined) {
      throw new Error("An editor command pre-spawn check must complete synchronously without a result.");
    }
    const launchProcess = spawnProcess ?? spawnOwnedEditorProcess;
    child = launchProcess(executable, args, {
      detached: platform !== "win32",
      env: environment,
      windowsHide: true,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
    });
  } catch (error) {
    throw editorCommandError(label, "could not start", startedAt, "", "", error);
  }
  const remainingObservationTimeoutMs = Math.max(0, timeoutMs - Math.max(0, now() - startedAt));

  const output = createBoundedCommandOutput(maxOutputBytes);
  let resolveOverflow;
  const overflow = new Promise((resolveOverflowObservation) => {
    resolveOverflow = resolveOverflowObservation;
  });
  const onStdout = (chunk) => {
    if (!output.append("stdout", chunk)) resolveOverflow({ kind: "output-limit" });
  };
  const onStderr = (chunk) => {
    if (!output.append("stderr", chunk)) resolveOverflow({ kind: "output-limit" });
  };
  child.stdout?.on("data", onStdout);
  child.stderr?.on("data", onStderr);

  let inputError;
  let resolveInputFailure;
  const inputFailure = new Promise((resolve) => {
    resolveInputFailure = resolve;
  });
  if (input !== undefined) {
    const recordInputFailure = (error) => {
      inputError ??= error instanceof Error ? error : new Error("The bounded command input stream failed.");
      resolveInputFailure({ kind: "input-error" });
    };
    if (!child.stdin || typeof child.stdin.end !== "function") {
      recordInputFailure(new Error("The bounded command did not expose its owned input stream."));
    } else {
      child.stdin.once("error", recordInputFailure);
      try {
        child.stdin.end(input);
      } catch (error) {
        recordInputFailure(error);
      }
    }
  }

  let exitState;
  const exit = childExit(child).then((state) => (exitState ??= state));
  const close = childClose(child).then((state) => (exitState ??= state));
  let interruptedSignal;
  let resolveInterruption;
  const interruption = new Promise((resolveInterrupted) => {
    resolveInterruption = resolveInterrupted;
  });
  const recordInterruption = (signal) => {
    if (interruptedSignal) {
      void signalEditorTree(
        child,
        () => child.exitCode === null && child.signalCode === null && child.pid !== undefined,
        platform !== "win32",
        "SIGKILL",
        platform,
        windowsTreeKill,
        windowsTreeKillTimeoutMs
      ).catch(() => undefined);
      return;
    }
    interruptedSignal = signal;
    resolveInterruption({ kind: "interrupted", signal });
  };
  const onSigint = () => recordInterruption("SIGINT");
  const onSigterm = () => recordInterruption("SIGTERM");
  signalSource.on("SIGINT", onSigint);
  signalSource.on("SIGTERM", onSigterm);
  let timeout;
  let observation;
  try {
    observation =
      remainingObservationTimeoutMs <= 0
        ? { kind: "timeout" }
        : await Promise.race([
            close.then((state) => ({ kind: "exit", state })),
            overflow,
            inputFailure,
            interruption,
            new Promise((resolveTimeout) => {
              timeout = setTimeout(() => resolveTimeout({ kind: "timeout" }), remainingObservationTimeoutMs);
            })
          ]);
  } finally {
    clearTimeout(timeout);
  }

  const isRunning = () => child.exitCode === null && child.signalCode === null && child.pid !== undefined;
  let terminationError;
  let stdioError;
  try {
    await terminateEditorChild(child, exit, isRunning, platform !== "win32", 0, {
      platform,
      windowsTreeKill,
      windowsTreeKillTimeoutMs,
      terminationGraceMs,
      killGraceMs
    });
  } catch (error) {
    terminationError = error;
  } finally {
    signalSource.off("SIGINT", onSigint);
    signalSource.off("SIGTERM", onSigterm);
    child.stdout?.off("data", onStdout);
    child.stderr?.off("data", onStderr);
    try {
      destroyCapturedCommandStdio(child);
    } catch (error) {
      stdioError = error;
    }
  }

  const outputExceeded = output.exceeded();
  const stdout = outputExceeded ? "" : output.text("stdout");
  const stderr = outputExceeded ? "" : output.text("stderr");
  let commandFailure;
  if (inputError || observation.kind === "input-error") {
    commandFailure = editorCommandError(
      label,
      "could not write its bounded input",
      startedAt,
      stdout,
      stderr,
      inputError
    );
  } else if (observation.kind === "exit" && outputExceeded) {
    commandFailure = editorCommandError(
      label,
      `exceeded its ${maxOutputBytes}-byte combined output limit`,
      startedAt,
      stdout,
      stderr
    );
  } else if (observation.kind === "timeout") {
    commandFailure = editorCommandError(label, `timed out after ${timeoutMs} ms`, startedAt, stdout, stderr);
  } else if (observation.kind === "output-limit") {
    commandFailure = editorCommandError(
      label,
      `exceeded its ${maxOutputBytes}-byte combined output limit`,
      startedAt,
      stdout,
      stderr
    );
  } else if (observation.kind === "interrupted") {
    commandFailure = editorCommandError(label, `was interrupted by ${observation.signal}`, startedAt, stdout, stderr);
  } else if (observation.state?.error) {
    commandFailure = editorCommandError(
      label,
      "failed while starting",
      startedAt,
      stdout,
      stderr,
      observation.state.error
    );
  } else if (observation.state?.code !== 0) {
    commandFailure = editorCommandError(
      label,
      `exited with code ${String(observation.state?.code)} and signal ${String(observation.state?.signal ?? "none")}`,
      startedAt,
      stdout,
      stderr
    );
  }

  const resourceFailures = [terminationError, stdioError].filter(Boolean);
  if (resourceFailures.length > 0) {
    const failure = new AggregateError(
      [commandFailure, ...resourceFailures].filter(Boolean),
      `${label} failed or did not release all owned process resources.`
    );
    failure.code = EDITOR_COMMAND_RESOURCE_FAILURE_CODE;
    throw failure;
  }
  if (commandFailure) throw commandFailure;
  return { stdout, stderr };
}

export async function runBoundedEditorCliCommand(
  { editor, args = [], environment = createEditorAcceptanceEnvironment(), label = "Editor CLI command" },
  {
    platform = process.platform,
    lstatPath = lstatSync,
    realpathPath = realpathSync,
    readInstallationEntries = readBoundedWindowsEditorInstallationEntries,
    ...commandOptions
  } = {}
) {
  const launch = resolveEditorCliLaunch(editor, environment, {
    platform,
    lstatPath,
    realpathPath,
    readInstallationEntries
  });
  return runBoundedEditorCommand(
    {
      executable: launch.executable,
      args: [...launch.argsPrefix, ...args],
      environment: launch.environment,
      label
    },
    { ...commandOptions, platform }
  );
}

function destroyCapturedCommandStdio(child) {
  const errors = [];
  for (const stream of new Set([child.stdin, child.stdout, child.stderr])) {
    if (!stream || typeof stream.destroy !== "function") continue;
    try {
      stream.destroy();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Captured editor command pipes could not be destroyed.");
}

function createBoundedCommandOutput(maximumBytes) {
  const buffers = {
    stdout: Buffer.allocUnsafe(maximumBytes),
    stderr: Buffer.allocUnsafe(maximumBytes)
  };
  const lengths = { stdout: 0, stderr: 0 };
  let retainedBytes = 0;
  let exceeded = false;
  return {
    append(stream, chunk) {
      if (exceeded) return false;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maximumBytes - retainedBytes;
      const retained = Math.min(buffer.length, remaining);
      if (retained > 0) {
        buffer.copy(buffers[stream], lengths[stream], 0, retained);
        lengths[stream] += retained;
        retainedBytes += retained;
      }
      if (buffer.length > remaining) {
        exceeded = true;
        return false;
      }
      return true;
    },
    text(stream) {
      if (exceeded) return "";
      return buffers[stream].subarray(0, lengths[stream]).toString("utf8");
    },
    exceeded() {
      return exceeded;
    }
  };
}

function editorCommandError(label, detail, startedAt, stdout, stderr, cause) {
  const output = [stdout.trim() ? `stdout:\n${stdout.trim()}` : "", stderr.trim() ? `stderr:\n${stderr.trim()}` : ""]
    .filter(Boolean)
    .join("\n");
  const message = `${label} ${detail} after ${Math.max(0, Math.round(performance.now() - startedAt))} ms.${output ? `\n${output}` : ""}`;
  return new Error(message, cause ? { cause } : undefined);
}

export function createAcceptanceProgressEnvelope(runId, phase, checkpoint) {
  const envelope = {
    protocol: EDITOR_ACCEPTANCE_PROGRESS_PROTOCOL,
    runId,
    phase,
    checkpoint
  };
  validateAcceptanceProgressEnvelope(envelope);
  return envelope;
}

export function editorAcceptanceProgressPath(resultPath, runId, phase) {
  createAcceptanceProgressEnvelope(runId, phase, "path-reservation");
  if (typeof resultPath !== "string" || resultPath.length === 0 || /[\0\r\n]/u.test(resultPath)) {
    throw new Error("An editor acceptance result path must be a non-empty single-line filesystem path.");
  }
  return `${resultPath}.${runId}.${phase}.progress`;
}

export function editorAcceptanceProgressSignalPath(progressPath, runId, phase) {
  createAcceptanceProgressEnvelope(runId, phase, "signal-path-reservation");
  if (typeof progressPath !== "string" || progressPath.length === 0 || /[\0\r\n]/u.test(progressPath)) {
    throw new Error("An editor acceptance progress path must be a non-empty single-line filesystem path.");
  }
  return `${progressPath}.${runId.replaceAll("-", "")}.${phase}.heartbeat`;
}

export function resolveEditorAcceptanceJupyterEnvironment(jupyterEnvironment, privateRoot) {
  if (jupyterEnvironment === undefined) return {};
  if (jupyterEnvironment === null || typeof jupyterEnvironment !== "object" || Array.isArray(jupyterEnvironment)) {
    throw new Error("An editor acceptance Jupyter environment must be an object.");
  }
  if (
    typeof privateRoot !== "string" ||
    privateRoot.length === 0 ||
    !isAbsolute(privateRoot) ||
    /[\0\r\n]/u.test(privateRoot)
  ) {
    throw new Error("An editor acceptance Jupyter environment requires one absolute private runner root.");
  }
  let canonicalRoot;
  try {
    const rootMetadata = lstatSync(privateRoot, { bigint: true });
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) throw new Error("invalid root");
    canonicalRoot = realpathSync(privateRoot);
  } catch {
    throw new Error("An editor acceptance Jupyter environment requires an existing non-symbolic-link private root.");
  }
  const fields = [
    ["dataDir", "JUPYTER_DATA_DIR"],
    ["runtimeDir", "JUPYTER_RUNTIME_DIR"],
    ["configDir", "JUPYTER_CONFIG_DIR"],
    ["path", "JUPYTER_PATH"]
  ];
  const ownKeys = Reflect.ownKeys(jupyterEnvironment);
  const hasRProcessEnvironment =
    Object.prototype.hasOwnProperty.call(jupyterEnvironment, "rscriptPath") ||
    Object.prototype.hasOwnProperty.call(jupyterEnvironment, "rLibraryDir");
  const expectedOwnKeyCount = fields.length + (hasRProcessEnvironment ? 3 : 0);
  if (
    ownKeys.length !== expectedOwnKeyCount ||
    fields.some(([field]) => !Object.prototype.hasOwnProperty.call(jupyterEnvironment, field))
  ) {
    throw new Error(
      "An editor acceptance Jupyter environment must define its four Jupyter directories and, when present, the exact R process fields and selected collapse version."
    );
  }
  const environment = {};
  for (const [field, key] of fields) {
    const value = jupyterEnvironment[field];
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      !isAbsolute(value) ||
      /[\0\r\n]/u.test(value) ||
      isSensitiveEditorEnvironmentValue(value)
    ) {
      throw new Error(`An editor acceptance Jupyter environment ${field} must be one safe absolute single-line path.`);
    }
    let canonicalPath;
    try {
      const metadata = lstatSync(value, { bigint: true });
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("invalid directory");
      canonicalPath = realpathSync(value);
    } catch {
      throw new Error(
        `An editor acceptance Jupyter environment ${field} must be an existing non-symbolic-link directory.`
      );
    }
    const containedPath = relative(canonicalRoot, canonicalPath);
    if (
      containedPath.length === 0 ||
      containedPath === ".." ||
      containedPath.startsWith(`..${sep}`) ||
      isAbsolute(containedPath)
    ) {
      throw new Error(`An editor acceptance Jupyter environment ${field} must stay inside its private runner root.`);
    }
    environment[key] = value;
  }
  if (hasRProcessEnvironment) {
    const rscriptPath = jupyterEnvironment.rscriptPath;
    const rLibraryDir = jupyterEnvironment.rLibraryDir;
    const rCollapseVersion = jupyterEnvironment.rCollapseVersion;
    if (
      rCollapseVersion !== null &&
      (typeof rCollapseVersion !== "string" || !/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/u.test(rCollapseVersion))
    ) {
      throw new Error("An editor acceptance R environment requires a selected collapse version or null when omitted.");
    }
    if (
      typeof rscriptPath !== "string" ||
      !isAbsolute(rscriptPath) ||
      /[\0\r\n]/u.test(rscriptPath) ||
      typeof rLibraryDir !== "string" ||
      !isAbsolute(rLibraryDir) ||
      /[\0\r\n]/u.test(rLibraryDir) ||
      isSensitiveEditorEnvironmentValue(rscriptPath) ||
      isSensitiveEditorEnvironmentValue(rLibraryDir)
    ) {
      throw new Error("An editor acceptance R process environment must use safe absolute single-line paths.");
    }
    let canonicalRscript;
    let canonicalRLibrary;
    try {
      const rscriptMetadata = lstatSync(rscriptPath, { bigint: true });
      const libraryMetadata = lstatSync(rLibraryDir, { bigint: true });
      if (!rscriptMetadata.isFile() || rscriptMetadata.isSymbolicLink()) throw new Error("invalid Rscript");
      if (!libraryMetadata.isDirectory() || libraryMetadata.isSymbolicLink()) throw new Error("invalid R library");
      canonicalRscript = realpathSync(rscriptPath);
      canonicalRLibrary = realpathSync(rLibraryDir);
    } catch {
      throw new Error(
        "An editor acceptance R process environment requires an existing exact Rscript and private R library."
      );
    }
    for (const [label, path] of [["library", canonicalRLibrary]]) {
      const containedPath = relative(canonicalRoot, path);
      if (
        containedPath.length === 0 ||
        containedPath === ".." ||
        containedPath.startsWith(`..${sep}`) ||
        isAbsolute(containedPath)
      ) {
        throw new Error(`The editor acceptance R ${label} must stay inside its private runner root.`);
      }
    }
    environment.OPEN_WRANGLER_TEST_RSCRIPT = canonicalRscript;
    environment.R_LIBS_USER = canonicalRLibrary;
    if (rCollapseVersion !== null) environment.OPEN_WRANGLER_TEST_COLLAPSE_VERSION = rCollapseVersion;
  }
  return environment;
}

function resolveEditorAcceptanceRemoteJupyterDescriptor(descriptorPath, privateRoot, platform) {
  if (descriptorPath === undefined) return undefined;
  if (platform !== "linux") {
    throw new Error("Container-isolated remote Jupyter acceptance is supported only on Linux.");
  }
  if (
    typeof descriptorPath !== "string" ||
    descriptorPath.length === 0 ||
    !isAbsolute(descriptorPath) ||
    /[\0\r\n]/u.test(descriptorPath) ||
    typeof privateRoot !== "string" ||
    !isAbsolute(privateRoot) ||
    /[\0\r\n]/u.test(privateRoot)
  ) {
    throw new Error("Remote Jupyter acceptance requires one absolute private descriptor path and runner root.");
  }
  let canonicalRoot;
  let canonicalDescriptor;
  try {
    const rootMetadata = lstatSync(privateRoot, { bigint: true });
    const descriptorMetadata = lstatSync(descriptorPath, { bigint: true });
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) throw new Error("invalid root");
    if (
      !descriptorMetadata.isFile() ||
      descriptorMetadata.isSymbolicLink() ||
      descriptorMetadata.nlink !== 1n ||
      descriptorMetadata.size <= 0n ||
      descriptorMetadata.size > 2_048n ||
      (descriptorMetadata.mode & 0o777n) !== 0o400n ||
      (typeof process.getuid === "function" && descriptorMetadata.uid !== BigInt(process.getuid()))
    ) {
      throw new Error("invalid descriptor");
    }
    canonicalRoot = realpathSync(privateRoot);
    canonicalDescriptor = realpathSync(descriptorPath);
  } catch {
    throw new Error("Remote Jupyter acceptance requires one owned mode-0400 single-link bounded descriptor.");
  }
  const containedPath = relative(canonicalRoot, canonicalDescriptor);
  if (
    containedPath.length === 0 ||
    containedPath === ".." ||
    containedPath.startsWith(`..${sep}`) ||
    isAbsolute(containedPath)
  ) {
    throw new Error("The remote Jupyter descriptor must stay inside its private runner root.");
  }
  return descriptorPath;
}

export async function runEditorAcceptancePhase(
  {
    editor,
    workspace,
    userData,
    extensions,
    developmentPaths,
    testModule,
    python,
    phase,
    testSelector,
    resultPath,
    editorProductVersion,
    workspaceTrust = "trusted",
    requiresWorkbenchCdp = false,
    jupyterEnvironment,
    remoteJupyterDescriptorPath,
    runId = randomUUID(),
    progressPath = editorAcceptanceProgressPath(resultPath, runId, phase)
  },
  {
    spawnProcess,
    environment = process.env,
    now = () => performance.now(),
    wait = delay,
    phaseTimeoutMs = EDITOR_ACCEPTANCE_PHASE_TIMEOUT_MS,
    inactivityTimeoutMs = EDITOR_ACCEPTANCE_INACTIVITY_TIMEOUT_MS,
    gracefulExitMs = 3_500,
    outputCloseTimeoutMs = EDITOR_OUTPUT_CLOSE_TIMEOUT_MS,
    platform = process.platform,
    windowsTreeKill,
    windowsTreeKillTimeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS,
    reserveDebugPort = reserveEditorDebugPort,
    signalSource = process
  } = {}
) {
  if (workspaceTrust !== "trusted" && workspaceTrust !== "restricted") {
    throw new Error('An editor acceptance phase workspace-trust mode must be "trusted" or "restricted".');
  }
  if (typeof requiresWorkbenchCdp !== "boolean") {
    throw new Error("An editor acceptance phase requiresWorkbenchCdp value must be a boolean.");
  }
  if (
    testSelector !== undefined &&
    testSelector !== PYSPARK_PRERELEASE_DENIAL_SELECTOR &&
    testSelector !== "core-operations" &&
    testSelector !== "categorical-operations" &&
    testSelector !== "value-operations" &&
    testSelector !== "pivot-wider" &&
    testSelector !== "kernel-restart" &&
    testSelector !== "native-frames" &&
    testSelector !== "interactive-terminal" &&
    testSelector !== "literate-documents" &&
    testSelector !== DAILY_CORE_SELECTOR &&
    testSelector !== GRID_RANGE_COPY_SELECTOR &&
    testSelector !== PUBLIC_MEDIA_SELECTOR
  ) {
    throw new Error(
      'An editor acceptance test selector must be unset, "pyspark-prerelease-denial", "core-operations", "categorical-operations", "value-operations", "pivot-wider", "kernel-restart", "native-frames", "interactive-terminal", "literate-documents", "daily-core", "grid-range-copy", or "public-media".'
    );
  }
  if (
    (testSelector === DAILY_CORE_SELECTOR ||
      testSelector === GRID_RANGE_COPY_SELECTOR ||
      testSelector === PUBLIC_MEDIA_SELECTOR) &&
    phase !== "platform-smoke"
  ) {
    throw new Error('A focused platform-smoke selector requires the "platform-smoke" phase.');
  }
  if (
    testSelector === PUBLIC_MEDIA_SELECTOR &&
    (platform !== "linux" || !isAbsolute(environment.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS ?? ""))
  ) {
    throw new Error(
      "The public-media selector requires Linux and an absolute OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS output directory."
    );
  }
  if (
    testSelector === PYSPARK_PRERELEASE_DENIAL_SELECTOR &&
    (phase !== "jupyter-pyspark" || editor?.key !== "vscode")
  ) {
    throw new Error('The PySpark prerelease-denial selector requires the "jupyter-pyspark" phase in VS Code.');
  }
  if (
    testSelector !== undefined &&
    testSelector !== DAILY_CORE_SELECTOR &&
    testSelector !== GRID_RANGE_COPY_SELECTOR &&
    testSelector !== PUBLIC_MEDIA_SELECTOR &&
    testSelector !== PYSPARK_PRERELEASE_DENIAL_SELECTOR &&
    phase !== "jupyter-r"
  ) {
    throw new Error('An R editor acceptance selector requires the "jupyter-r" phase.');
  }
  if (
    editorProductVersion !== undefined &&
    (typeof editorProductVersion !== "string" ||
      !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(editorProductVersion))
  ) {
    throw new Error("An editor acceptance phase product version must be numeric major.minor.patch.");
  }
  const jupyterEnvironmentOverrides = resolveEditorAcceptanceJupyterEnvironment(
    jupyterEnvironment,
    environment[TEMP_ROOT_ENV]
  );
  const remoteJupyterDescriptor = resolveEditorAcceptanceRemoteJupyterDescriptor(
    remoteJupyterDescriptorPath,
    environment[TEMP_ROOT_ENV],
    platform
  );
  assertEditorUserDataIpcPathSafe(userData, editor.version, platform);
  const expectedProgressPath = editorAcceptanceProgressPath(resultPath, runId, phase);
  if (progressPath !== expectedProgressPath) {
    throw new Error("An editor acceptance progress path must be the unique path derived for its run and phase.");
  }
  const startedAt = now();
  rmSync(resultPath, { force: true });
  rmSync(progressPath, { force: true });
  const progressCorrelation = { runId, phase };
  const displayMode = platform === "linux" ? editorDisplayMode(environment) : undefined;
  const progressReader = platform === "win32" ? acceptanceProgressFileSnapshot : acceptanceProgressCheckpoint;
  const progressReadOptions = { expectedRunId: runId, expectedPhase: phase };
  writeAcceptanceProgress(
    progressPath,
    createAcceptanceProgressEnvelope(progressCorrelation.runId, progressCorrelation.phase, `${phase}:runner-spawn`)
  );
  const initialProgressCheckpoint = progressReader(progressPath, progressReadOptions);
  const initialProgressAt = now();
  const deadlineState = () => {
    const currentTime = now();
    const phaseElapsedMs = Math.max(0, currentTime - startedAt);
    const inactivityElapsedMs = Math.max(0, currentTime - initialProgressAt);
    if (phaseElapsedMs >= phaseTimeoutMs) {
      return { expired: true, kind: "phase", phaseElapsedMs, inactivityElapsedMs, remainingMs: 0 };
    }
    if (inactivityElapsedMs >= inactivityTimeoutMs) {
      return { expired: true, kind: "inactivity", phaseElapsedMs, inactivityElapsedMs, remainingMs: 0 };
    }
    const remainingPhaseMs = phaseTimeoutMs - phaseElapsedMs;
    const remainingInactivityMs = inactivityTimeoutMs - inactivityElapsedMs;
    return {
      expired: false,
      kind: remainingPhaseMs <= remainingInactivityMs ? "phase" : "inactivity",
      phaseElapsedMs,
      inactivityElapsedMs,
      remainingMs: Math.min(remainingPhaseMs, remainingInactivityMs)
    };
  };
  const deadlineDescription = (kind) =>
    kind === "inactivity" ? `${inactivityTimeoutMs} ms without a new checkpoint` : `${phaseTimeoutMs} ms phase limit`;
  let cdpPort;
  if (phase === "verify" || requiresWorkbenchCdp || environment.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS) {
    const portDeadline = deadlineState();
    if (portDeadline.expired) {
      throw createEditorAcceptanceFailure(
        "outer-timeout",
        `${editor.name} ${phase} acceptance timed out after ${deadlineDescription(portDeadline.kind)} during debugging-port reservation.`,
        {
          editor,
          phase,
          elapsedMs: portDeadline.phaseElapsedMs,
          resultPath,
          progressPath,
          platform,
          displayMode,
          runId,
          timeoutKind: portDeadline.kind
        }
      );
    }
    try {
      cdpPort = await reserveDebugPort(Math.max(1, Math.floor(portDeadline.remainingMs)));
    } catch (error) {
      const completedDeadline = deadlineState();
      const timedOut =
        completedDeadline.expired ||
        (error && typeof error === "object" && error.code === "EDITOR_ACCEPTANCE_DEADLINE");
      const timeoutKind = completedDeadline.expired ? completedDeadline.kind : portDeadline.kind;
      throw createEditorAcceptanceFailure(
        timedOut ? "outer-timeout" : "spawn-failure",
        timedOut
          ? `${editor.name} ${phase} acceptance timed out after ${deadlineDescription(timeoutKind)} during debugging-port reservation.`
          : `${editor.name} ${phase} acceptance could not reserve its private debugging port: ${error instanceof Error ? error.message : String(error)}`,
        {
          editor,
          phase,
          elapsedMs: completedDeadline.phaseElapsedMs,
          resultPath,
          progressPath,
          platform,
          displayMode,
          runId,
          ...(timedOut ? { timeoutKind } : {}),
          exitState: { error }
        },
        error
      );
    }
  }
  const sandboxArgs = [
    ...(platform === "linux" ? ["--no-sandbox"] : []),
    ...editorDisplayLaunchArgs(platform, environment)
  ];
  const sharedDataArgs = editor.sharedDataDir ? ["--shared-data-dir", resolve(userData, "shared-data")] : [];
  const beforeSpawnDeadline = deadlineState();
  if (beforeSpawnDeadline.expired) {
    throw createEditorAcceptanceFailure(
      "outer-timeout",
      `${editor.name} ${phase} acceptance timed out after ${deadlineDescription(beforeSpawnDeadline.kind)} during owned-process preparation.`,
      {
        editor,
        phase,
        elapsedMs: beforeSpawnDeadline.phaseElapsedMs,
        resultPath,
        progressPath,
        platform,
        displayMode,
        runId,
        timeoutKind: beforeSpawnDeadline.kind
      }
    );
  }
  let child;
  try {
    const launchProcess = spawnProcess ?? spawnOwnedEditorProcess;
    const phaseEnvironment = createEditorAcceptanceEnvironmentForPlatform(
      environment,
      {
        [TEMP_ROOT_ENV]: environment[TEMP_ROOT_ENV],
        OPEN_WRANGLER_EXTENSION_TESTS: "1",
        OPEN_WRANGLER_TEST_PHASE: phase,
        OPEN_WRANGLER_TEST_SELECTOR: testSelector,
        OPEN_WRANGLER_TEST_EDITOR: editor.key ?? editor.name.toLowerCase().replaceAll(" ", "-"),
        OPEN_WRANGLER_TEST_EDITOR_PRODUCT_VERSION: editorProductVersion,
        ...(cdpPort ? { OPEN_WRANGLER_EDITOR_CDP_PORT: String(cdpPort) } : {}),
        OPEN_WRANGLER_TEST_PYTHON: python,
        OPEN_WRANGLER_TEST_MODULE: testModule,
        OPEN_WRANGLER_TEST_RESULT: resultPath,
        OPEN_WRANGLER_TEST_PROGRESS: progressPath,
        OPEN_WRANGLER_TEST_RUN_ID: runId,
        OPEN_WRANGLER_TEST_REMOTE_JUPYTER_DESCRIPTOR: remoteJupyterDescriptor,
        OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS: environment.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS,
        OPEN_WRANGLER_PUBLIC_MEDIA_PIXEL_RATIO: environment.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS
          ? String(PUBLIC_MEDIA_PIXEL_RATIO)
          : undefined
      },
      platform
    );
    Object.assign(phaseEnvironment, jupyterEnvironmentOverrides);
    const launchDirectory = linuxEditorPhaseLaunchDirectory(environment, phaseEnvironment, platform);
    child = launchProcess(
      editor.executable,
      [
        workspace,
        "--user-data-dir",
        userData,
        "--extensions-dir",
        extensions,
        ...sharedDataArgs,
        ...(workspaceTrust === "trusted" ? ["--disable-workspace-trust"] : []),
        "--skip-welcome",
        "--skip-release-notes",
        "--locale=en",
        ...(editor.key === "cursor" ? ["--skip-onboarding"] : []),
        "--new-window",
        "--wait",
        ...(cdpPort ? [`--remote-debugging-port=${cdpPort}`] : []),
        ...(environment.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS
          ? [`--force-device-scale-factor=${PUBLIC_MEDIA_PIXEL_RATIO}`]
          : []),
        ...developmentPaths.map((value) => `--extensionDevelopmentPath=${value}`),
        ...sandboxArgs
      ],
      {
        detached: platform !== "win32",
        env: phaseEnvironment,
        encoding: "utf8",
        ...(launchDirectory ? { cwd: launchDirectory } : {}),
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
  } catch (error) {
    const completedDeadline = deadlineState();
    const timedOut = completedDeadline.expired;
    const treeMayBeLive = editorProcessTreeMayBeLive(error);
    throw createEditorAcceptanceFailure(
      timedOut ? "outer-timeout" : "spawn-failure",
      timedOut
        ? `${editor.name} ${phase} acceptance timed out after ${deadlineDescription(completedDeadline.kind)} during owned-process launch.`
        : `${editor.name} ${phase} acceptance could not start: ${error instanceof Error ? error.message : String(error)}`,
      {
        editor,
        phase,
        elapsedMs: completedDeadline.phaseElapsedMs,
        resultPath,
        progressPath,
        platform,
        displayMode,
        runId,
        ...(timedOut ? { timeoutKind: completedDeadline.kind } : {}),
        exitState: { error },
        ...(treeMayBeLive ? { treeVerifiedStopped: false, readProgress: false } : {})
      },
      error
    );
  }

  const editorOutput = createBoundedCommandOutput(EDITOR_COMMAND_OUTPUT_MAX_BYTES);
  const onEditorStdout = (chunk) => editorOutput.append("stdout", chunk);
  const onEditorStderr = (chunk) => editorOutput.append("stderr", chunk);
  child.stdout?.on("data", onEditorStdout);
  child.stderr?.on("data", onEditorStderr);

  let exitState;
  const exit = childExit(child).then((state) => (exitState ??= state));
  const close = childClose(child);
  const isRunning = () => child.exitCode === null && child.signalCode === null && child.pid !== undefined;
  const ownsProcessGroup = platform !== "win32";
  let interruptedSignal;
  const recordInterruption = (signal) => {
    if (interruptedSignal) {
      void signalEditorTree(
        child,
        isRunning,
        ownsProcessGroup,
        "SIGKILL",
        platform,
        windowsTreeKill,
        windowsTreeKillTimeoutMs
      ).catch(() => undefined);
      return;
    }
    interruptedSignal = signal;
  };
  const onSigint = () => recordInterruption("SIGINT");
  const onSigterm = () => recordInterruption("SIGTERM");
  signalSource.on("SIGINT", onSigint);
  signalSource.on("SIGTERM", onSigterm);
  const observationStartedAfterMs = Math.max(0, now() - startedAt);
  const remainingPhaseTimeoutMs = Math.max(0, phaseTimeoutMs - observationStartedAfterMs);
  let outcome;
  let failure;
  let resultContext;
  try {
    const observation = await waitForEditorAcceptanceObservation({
      resultPath,
      progressPath,
      exit,
      isRunning,
      isInterrupted: () => interruptedSignal,
      now,
      wait,
      phaseTimeoutMs: remainingPhaseTimeoutMs,
      inactivityTimeoutMs,
      runId,
      phase,
      progressReader,
      initialProgressCheckpoint,
      progressStartedAt: initialProgressAt,
      phaseStartedAt: startedAt
    });
    const context = {
      editor,
      phase,
      elapsedMs: observationStartedAfterMs + observation.elapsedMs,
      resultPath,
      progressPath,
      platform,
      displayMode,
      runId,
      editorSpawned: true,
      exitState: observation.exitState,
      resultSnapshot: observation.resultSnapshot
    };
    if (observation.kind === "interrupted") {
      failure = {
        kind: "interrupted",
        summary: `${editor.name} ${phase} acceptance was interrupted by ${observation.signal}.`,
        context
      };
    } else if (observation.kind === "timeout") {
      const timeoutDescription =
        observation.timeout === "inactivity"
          ? `${inactivityTimeoutMs} ms without a new checkpoint`
          : `${phaseTimeoutMs} ms phase limit`;
      failure = {
        kind: "outer-timeout",
        summary: `${editor.name} ${phase} acceptance timed out after ${timeoutDescription}.`,
        context: { ...context, timeoutKind: observation.timeout }
      };
    } else if (observation.kind === "exit") {
      const spawnError = observation.exitState?.error;
      failure = {
        kind: spawnError ? "spawn-failure" : "premature-exit",
        summary: spawnError
          ? `${editor.name} ${phase} acceptance could not start: ${spawnError instanceof Error ? spawnError.message : String(spawnError)}`
          : `${editor.name} ${phase} acceptance exited before writing a result.`,
        context,
        cause: spawnError
      };
    } else resultContext = context;
  } catch (error) {
    failure = {
      kind: "runner-failure",
      summary: `${editor.name} ${phase} acceptance runner failed: ${error instanceof Error ? error.message : String(error)}`,
      context: {
        editor,
        phase,
        elapsedMs: Math.max(0, now() - startedAt),
        resultPath,
        progressPath,
        platform,
        displayMode,
        runId,
        exitState
      },
      cause: error
    };
  }

  let shutdownError;
  let outputCloseError;
  let outputCleanupError;
  try {
    await terminateEditorChild(child, exit, isRunning, ownsProcessGroup, interruptedSignal ? 0 : gracefulExitMs, {
      platform,
      windowsTreeKill,
      windowsTreeKillTimeoutMs
    });
  } catch (error) {
    shutdownError = error;
  } finally {
    signalSource.off("SIGINT", onSigint);
    signalSource.off("SIGTERM", onSigterm);
    if (!shutdownError) {
      try {
        await promiseWithDeadline(
          close,
          outputCloseTimeoutMs,
          `Captured editor output did not close within ${outputCloseTimeoutMs} ms.`
        );
      } catch (error) {
        outputCloseError = unverifiedEditorProcessTreeError(
          "The spawned editor's captured output streams did not reach a verified close.",
          error
        );
      }
    }
    child.stdout?.off("data", onEditorStdout);
    child.stderr?.off("data", onEditorStderr);
    try {
      destroyCapturedCommandStdio(child);
    } catch (error) {
      outputCleanupError = error;
    }
  }
  const cleanupErrors = [shutdownError, outputCloseError, outputCleanupError].filter(Boolean);
  const cleanupError =
    cleanupErrors.length > 1
      ? new AggregateError(cleanupErrors, "Editor tree or captured output cleanup failed.")
      : cleanupErrors[0];
  const retainedEditorOutput =
    shutdownError || outputCloseError ? INCOMPLETE_EDITOR_OUTPUT_DIAGNOSTIC : sanitizeEditorPhaseOutput(editorOutput);
  const processResourcesUnverified = editorProcessTreeMayBeLive(cleanupError);

  if (resultContext && !failure) {
    if (shutdownError || outputCloseError) {
      failure = {
        kind: "result-protocol-failure",
        summary: `${editor.name} ${phase} acceptance result was not opened because its editor process resources did not close cleanly.`,
        context: {
          ...resultContext,
          ...(processResourcesUnverified ? { readProgress: false, treeVerifiedStopped: false } : {}),
          ...(retainedEditorOutput ? { editorOutput: retainedEditorOutput } : {})
        }
      };
    } else {
      try {
        outcome = parseStrictJson(
          readBoundedAcceptanceText(resultPath, EDITOR_ACCEPTANCE_RESULT_MAX_BYTES, "acceptance result", {
            expectedPathSnapshot: resultContext.resultSnapshot
          }),
          { maxBytes: EDITOR_ACCEPTANCE_RESULT_MAX_BYTES }
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        failure = {
          kind: "result-protocol-failure",
          summary: `${editor.name} ${phase} acceptance wrote an unreadable result: ${detail}`,
          context: resultContext,
          cause: error
        };
      }
      if (!failure && (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean")) {
        failure = {
          kind: "result-protocol-failure",
          summary: `${editor.name} ${phase} acceptance wrote a malformed result payload.`,
          context: resultContext
        };
      }
      if (!failure) {
        const protocolError = validateEditorAcceptanceOutcome(outcome, runId, phase);
        if (protocolError) {
          failure = {
            kind: "result-protocol-failure",
            summary: `${editor.name} ${phase} acceptance wrote a malformed or mis-correlated result: ${protocolError}`,
            context: resultContext
          };
        }
      }
      if (!failure && !outcome.ok) {
        failure = {
          kind: "explicit-test-failure",
          summary: `${editor.name} ${phase} acceptance reported a test failure:\n${sanitizeHarnessFailure(outcome.error)}`,
          context: resultContext
        };
      }
    }
  }

  const cleanupFailure = cleanupError
    ? createEditorAcceptanceCleanupFailure(cleanupError, {
        editor,
        phase,
        elapsedMs: Math.max(0, now() - startedAt),
        resultPath,
        progressPath,
        platform,
        displayMode,
        runId,
        exitState,
        ...(retainedEditorOutput ? { editorOutput: retainedEditorOutput } : {})
      })
    : undefined;

  if (failure) {
    failure.context.exitState ??= exitState;
    if (retainedEditorOutput) failure.context.editorOutput ??= retainedEditorOutput;
    if (processResourcesUnverified) {
      failure.context.readProgress = false;
      failure.context.treeVerifiedStopped = false;
    }
    const acceptanceError = createEditorAcceptanceFailure(
      failure.kind,
      failure.summary,
      failure.context,
      failure.cause
    );
    if (cleanupFailure) {
      throw new AggregateError(
        [acceptanceError, cleanupFailure],
        `${editor.name} ${phase} acceptance failed and its editor process did not shut down cleanly.`
      );
    }
    throw acceptanceError;
  }

  if (cleanupFailure) throw cleanupFailure;
  console.log(
    `${editor.name} ${phase} acceptance: result observed at ${Math.max(0, Math.round(resultContext.elapsedMs))} ms; phase settled at ${Math.max(0, Math.round(now() - startedAt))} ms.`
  );
  return outcome?.evidence;
}

export async function waitForEditorAcceptanceObservation({
  resultPath,
  progressPath,
  exit,
  isRunning,
  isInterrupted = () => undefined,
  now = () => performance.now(),
  wait = delay,
  phaseTimeoutMs = EDITOR_ACCEPTANCE_PHASE_TIMEOUT_MS,
  inactivityTimeoutMs = EDITOR_ACCEPTANCE_INACTIVITY_TIMEOUT_MS,
  pollIntervalMs = EDITOR_ACCEPTANCE_POLL_INTERVAL_MS,
  runId,
  phase,
  progressReader = acceptanceProgressCheckpoint,
  initialProgressCheckpoint,
  progressStartedAt,
  phaseStartedAt
}) {
  const progressReadOptions = {
    ...(runId === undefined ? {} : { expectedRunId: runId }),
    ...(phase === undefined ? {} : { expectedPhase: phase })
  };
  const startedAt = now();
  let checkpoint = initialProgressCheckpoint;
  let checkpointInitialized = initialProgressCheckpoint !== undefined;
  let lastProgressAt = progressStartedAt ?? startedAt;
  const refreshCheckpoint = () => {
    const nextCheckpoint = progressReader(progressPath, progressReadOptions);
    if (!checkpointInitialized) {
      checkpoint = nextCheckpoint;
      checkpointInitialized = true;
    } else if (nextCheckpoint !== undefined && nextCheckpoint !== checkpoint) {
      checkpoint = nextCheckpoint;
      lastProgressAt = now();
      const timingLabel =
        phase === "jupyter-r" && R_ACCEPTANCE_TIMED_CHECKPOINTS.has(checkpoint)
          ? "R editor"
          : phase === "verify" && VIEWING_QUERY_TIMED_CHECKPOINTS.has(checkpoint)
            ? "Viewing-query editor"
            : undefined;
      if (timingLabel) {
        console.log(
          `${timingLabel} checkpoint observed at ${Math.max(0, Math.round(lastProgressAt - (phaseStartedAt ?? startedAt)))} ms: ${checkpoint}`
        );
      }
    }
  };
  const authoritativeDeadline = () => {
    let currentTime = now();
    let elapsedMs = Math.max(0, currentTime - startedAt);
    if (elapsedMs >= phaseTimeoutMs) return { kind: "timeout", timeout: "phase", elapsedMs };
    if (Math.max(0, currentTime - lastProgressAt) < inactivityTimeoutMs) return undefined;
    try {
      refreshCheckpoint();
    } catch {
      currentTime = now();
      elapsedMs = Math.max(0, currentTime - startedAt);
      if (elapsedMs >= phaseTimeoutMs) return { kind: "timeout", timeout: "phase", elapsedMs };
      return { kind: "timeout", timeout: "inactivity", elapsedMs };
    }
    currentTime = now();
    elapsedMs = Math.max(0, currentTime - startedAt);
    if (elapsedMs >= phaseTimeoutMs) return { kind: "timeout", timeout: "phase", elapsedMs };
    if (Math.max(0, currentTime - lastProgressAt) >= inactivityTimeoutMs) {
      return { kind: "timeout", timeout: "inactivity", elapsedMs };
    }
    return undefined;
  };
  const observeResult = (initialObservation = false) => {
    let deadline = authoritativeDeadline();
    if (deadline) return deadline;
    const resultSnapshot = acceptanceFileSnapshotIfExists(resultPath);
    deadline = authoritativeDeadline();
    if (deadline) return deadline;
    const elapsedMs = Math.max(0, now() - startedAt);
    return resultSnapshot
      ? { kind: "result", elapsedMs: initialObservation ? 0 : elapsedMs, resultSnapshot }
      : { kind: "pending", elapsedMs };
  };
  let resultObservation = observeResult(true);
  if (resultObservation.kind !== "pending") return resultObservation;
  try {
    refreshCheckpoint();
  } catch (error) {
    resultObservation = observeResult();
    if (resultObservation.kind !== "pending") return resultObservation;
    throw error;
  }
  while (true) {
    resultObservation = observeResult();
    if (resultObservation.kind !== "pending") return resultObservation;
    const elapsedMs = resultObservation.elapsedMs;
    const signal = isInterrupted();
    if (signal) return { kind: "interrupted", signal, elapsedMs };
    if (!isRunning()) {
      const observedExit = await exit;
      resultObservation = observeResult();
      if (resultObservation.kind !== "pending") return resultObservation;
      return { kind: "exit", exitState: observedExit, elapsedMs: resultObservation.elapsedMs };
    }

    try {
      refreshCheckpoint();
    } catch (error) {
      resultObservation = observeResult();
      if (resultObservation.kind !== "pending") return resultObservation;
      throw error;
    }
    const currentTime = now();
    const currentElapsedMs = Math.max(0, currentTime - startedAt);
    if (currentElapsedMs >= phaseTimeoutMs) {
      return { kind: "timeout", timeout: "phase", elapsedMs: currentElapsedMs };
    }
    if (Math.max(0, currentTime - lastProgressAt) >= inactivityTimeoutMs) {
      return { kind: "timeout", timeout: "inactivity", elapsedMs: currentElapsedMs };
    }
    await wait(pollIntervalMs);
  }
}

export class EditorAcceptanceFailure extends Error {
  constructor(kind, message, details, options) {
    super(message, options);
    this.name = "EditorAcceptanceFailure";
    this.kind = kind;
    this.details = details;
  }
}

export function editorProcessTreeMayBeLive(error, seen = new Set()) {
  if (seen.size >= 256) return true;
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return false;
  if (seen.has(error)) return false;
  seen.add(error);
  try {
    if (error.code === EDITOR_PROCESS_TREE_UNVERIFIED_CODE || error.details?.treeVerifiedStopped === false) {
      return true;
    }
    if (error instanceof AggregateError) {
      for (const nested of error.errors.slice(0, 256)) {
        if (editorProcessTreeMayBeLive(nested, seen)) return true;
      }
      if (error.errors.length > 256) return true;
    }
    if ("cause" in error && editorProcessTreeMayBeLive(error.cause, seen)) return true;
  } catch {
    return true;
  }
  return false;
}

function sanitizeHarnessFailure(value, additionalPrivatePaths = []) {
  let raw;
  try {
    raw = typeof value === "string" ? value : String(value ?? "Unknown error");
  } catch {
    raw = "The acceptance harness failed with an unreadable value.";
  }
  if (raw.length > EDITOR_HARNESS_ERROR_MAX_CHARACTERS) return OVERSIZED_EDITOR_DIAGNOSTIC;
  const replacements = editorDiagnosticReplacements(additionalPrivatePaths);
  const redacted = redactEditorAcceptanceText(raw, replacements);
  if (redacted === undefined) return SENSITIVE_EDITOR_DIAGNOSTIC;
  return redacted.length > EDITOR_HARNESS_ERROR_MAX_CHARACTERS ? OVERSIZED_EDITOR_DIAGNOSTIC : redacted;
}

function sanitizeEditorPhaseOutput(output) {
  if (output.exceeded()) return OVERSIZED_EDITOR_DIAGNOSTIC;
  const stdout = output.text("stdout").trim();
  const stderr = output.text("stderr").trim();
  const combined = [stdout ? `stdout:\n${stdout}` : "", stderr ? `stderr:\n${stderr}` : ""].filter(Boolean).join("\n");
  if (!combined) return undefined;
  const redacted = redactEditorAcceptanceText(combined, editorDiagnosticReplacements());
  if (redacted === undefined) return SENSITIVE_EDITOR_DIAGNOSTIC;
  return boundedUtf8Tail(redacted, RETAINED_EDITOR_OUTPUT_MAX_BYTES, RETAINED_EDITOR_OUTPUT_PREFIX);
}

function editorDiagnosticReplacements(additionalPrivatePaths = []) {
  const repository = process.cwd();
  return [
    [repository, "<repository>"],
    ...[process.env.HOME, process.env.USERPROFILE].filter(Boolean).map((path) => [path, "<host-home>"]),
    ...additionalPrivatePaths
      .filter((path) => typeof path === "string" && isAbsolute(path))
      .slice(0, 32)
      .map((path) => [path, "<host-home>"])
  ]
    .filter(([source], index, all) => all.findIndex(([candidate]) => candidate === source) === index)
    .sort((left, right) => right[0].length - left[0].length);
}

function boundedUtf8Tail(value, maxBytes, prefix) {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length <= maxBytes) return value;
  const prefixBytes = Buffer.from(prefix, "utf8");
  const retainedBytes = Math.max(0, maxBytes - prefixBytes.length);
  let start = encoded.length - retainedBytes;
  while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) start += 1;
  return `${prefix}${encoded.subarray(start).toString("utf8")}`;
}

function validateEditorAcceptanceOutcome(outcome, runId, phase) {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return "the envelope is not an object";
  if (outcome.protocol !== 1) return "the protocol version is not 1";
  if (outcome.runId !== runId) return "the run ID does not match the launched phase";
  if (outcome.phase !== phase) return "the phase does not match the launched phase";
  if (typeof outcome.ok !== "boolean") return "the outcome flag is not boolean";
  const hasEvidence = Object.hasOwn(outcome, "evidence");
  const expectedKeys = outcome.ok
    ? hasEvidence
      ? ["evidence", "ok", "phase", "protocol", "runId"]
      : ["ok", "phase", "protocol", "runId"]
    : ["error", "ok", "phase", "protocol", "runId"];
  const actualKeys = Object.keys(outcome).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    return "the envelope contains missing or unexpected fields";
  }
  if (
    !outcome.ok &&
    (typeof outcome.error !== "string" ||
      outcome.error.length === 0 ||
      outcome.error.length > EDITOR_HARNESS_ERROR_MAX_CHARACTERS + 64)
  ) {
    return "the failure detail is absent, non-text, or oversized";
  }
  if (hasEvidence) {
    const evidence = outcome.evidence;
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
      return "the success evidence is not an object";
    }
    const evidenceKeys = Object.keys(evidence).sort();
    const expectedEvidenceKeys = ["bytes", "protocol", "sha256"];
    if (
      evidenceKeys.length !== expectedEvidenceKeys.length ||
      evidenceKeys.some((key, index) => key !== expectedEvidenceKeys[index])
    ) {
      return "the success evidence contains missing or unexpected fields";
    }
    if (evidence.protocol !== EDITOR_ACCEPTANCE_ARTIFACT_RECEIPT_PROTOCOL) {
      return "the success evidence protocol is unsupported";
    }
    if (
      !Number.isSafeInteger(evidence.bytes) ||
      evidence.bytes <= 0 ||
      evidence.bytes > EDITOR_HARNESS_RESULT_MAX_BYTES
    ) {
      return "the success evidence byte count is invalid";
    }
    if (typeof evidence.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(evidence.sha256)) {
      return "the success evidence digest is invalid";
    }
  }
  return undefined;
}

export function sanitizeEditorAcceptanceDiagnostic(error, additionalPrivatePaths = []) {
  try {
    const summaries = [];
    const pending = [{ value: error, depth: 0 }];
    const seen = new Set();
    let cursor = 0;
    let omitted = false;
    while (cursor < pending.length && summaries.length < 32) {
      const { value, depth, fixedSummary } = pending[cursor];
      cursor += 1;
      if ((typeof value === "object" || typeof value === "function") && value !== null) {
        if (seen.has(value)) continue;
        seen.add(value);
      }
      const summary = fixedSummary ?? boundedEditorDiagnosticSummary(value);
      summaries.push(`${"  ".repeat(Math.min(depth, 8))}${summary}`);
      if (fixedSummary !== undefined || depth >= 8 || !isAggregateError(value)) continue;

      const remainingCapacity = Math.max(0, 32 - summaries.length - (pending.length - cursor));
      const children = boundedAggregateChildren(value, remainingCapacity);
      omitted ||= children.omitted;
      for (const child of children.values) pending.push({ ...child, depth: depth + 1 });
    }
    if (cursor < pending.length || omitted) summaries.push("<additional acceptance failures omitted>");
    return sanitizeHarnessFailure(summaries.join("\n"), additionalPrivatePaths);
  } catch {
    // Diagnostics must never replace the original failure with another exception.
    return UNREADABLE_EDITOR_DIAGNOSTIC;
  }
}

function boundedEditorDiagnosticSummary(value) {
  try {
    if (value instanceof Error) {
      const name = value.name;
      const message = value.message;
      if (typeof name !== "string" || typeof message !== "string") return UNREADABLE_EDITOR_DIAGNOSTIC;
      return name.length + message.length + 2 > EDITOR_HARNESS_ERROR_MAX_CHARACTERS
        ? OVERSIZED_EDITOR_DIAGNOSTIC
        : `${name}: ${message}`;
    }
    const rendered = String(value);
    return rendered.length > EDITOR_HARNESS_ERROR_MAX_CHARACTERS ? OVERSIZED_EDITOR_DIAGNOSTIC : rendered;
  } catch {
    return UNREADABLE_EDITOR_DIAGNOSTIC;
  }
}

function isAggregateError(value) {
  try {
    return value instanceof AggregateError;
  } catch {
    return false;
  }
}

function boundedAggregateChildren(value, capacity) {
  try {
    const errors = value.errors;
    if (!Array.isArray(errors)) {
      return { values: [{ fixedSummary: UNREADABLE_AGGREGATE_DIAGNOSTIC }], omitted: false };
    }
    const length = errors.length;
    if (!Number.isSafeInteger(length) || length < 0) {
      return { values: [{ fixedSummary: UNREADABLE_AGGREGATE_DIAGNOSTIC }], omitted: false };
    }
    const retainedLength = Math.min(length, capacity);
    const values = [];
    for (let index = 0; index < retainedLength; index += 1) {
      try {
        values.push({ value: errors[index] });
      } catch {
        values.push({ fixedSummary: UNREADABLE_EDITOR_DIAGNOSTIC });
      }
    }
    return { values, omitted: length > retainedLength };
  } catch {
    return { values: [{ fixedSummary: UNREADABLE_AGGREGATE_DIAGNOSTIC }], omitted: false };
  }
}

export function createEditorAcceptanceFailure(kind, summary, context, cause) {
  const exitState = context.exitState;
  const exitDetail = exitState?.error
    ? `spawn error: ${exitState.error instanceof Error ? exitState.error.message : String(exitState.error)}`
    : exitState
      ? `code=${String(exitState.code ?? "none")}, signal=${String(exitState.signal ?? "none")}`
      : "not observed";
  const editorKey = context.editor.key ?? context.editor.name.toLowerCase().replaceAll(" ", "-");
  const editorVersion = context.editor.version ?? "unknown";
  const readProgress = context.readProgress !== false;
  let progress = null;
  if (readProgress) {
    try {
      progress =
        acceptanceProgressCheckpoint(context.progressPath, {
          expectedRunId: context.runId,
          expectedPhase: context.phase === "cleanup" ? context.cleanupOfPhase : context.phase
        }) ?? null;
    } catch {
      // The user-facing detail below reports malformed or unsafe checkpoint files.
    }
  }
  const remediation = editorAcceptanceRemediation(kind, context, editorKey, progress, readProgress);
  const details = {
    kind,
    editor: context.editor.name,
    editorKey,
    editorVersion,
    phase: context.phase,
    elapsedMs: context.elapsedMs,
    exitCode: exitState && !exitState.error ? (exitState.code ?? null) : null,
    signal: exitState && !exitState.error ? (exitState.signal ?? null) : null,
    timeoutKind: context.timeoutKind ?? null,
    resultPath: context.resultPath,
    progressPath: context.progressPath,
    runId: context.runId ?? null,
    progress,
    ...(remediation ? { remediation } : {}),
    ...(context.treeVerifiedStopped === false ? { treeVerifiedStopped: false } : {}),
    ...(typeof context.editorOutput === "string" ? { editorOutput: context.editorOutput } : {})
  };
  const message = [
    summary,
    `Editor: ${context.editor.name} ${editorVersion} (${editorKey}).`,
    `Phase: ${context.phase}.`,
    `Elapsed: ${context.elapsedMs} ms.`,
    `Exit: ${exitDetail}.`,
    `Result: ${context.resultPath}.`,
    readProgress
      ? acceptanceProgressDetail(context.progressPath, {
          expectedRunId: context.runId,
          expectedPhase: context.phase === "cleanup" ? context.cleanupOfPhase : context.phase
        })
      : "Acceptance checkpoint content was not opened because editor-tree shutdown is unverified.",
    remediation ? `Remediation: ${remediation}` : "",
    typeof context.editorOutput === "string" ? `Sanitized editor output:\n${context.editorOutput}` : ""
  ]
    .filter(Boolean)
    .join("\n");
  return new EditorAcceptanceFailure(kind, message, details, cause ? { cause } : undefined);
}

function editorAcceptanceRemediation(kind, context, editorKey, progress, readProgress) {
  const knownHeadlessCursorStartupFailure =
    (kind === "premature-exit" && context.exitState?.error === undefined && context.exitState?.signal === "SIGABRT") ||
    (kind === "outer-timeout" && context.timeoutKind === "inactivity");
  if (
    knownHeadlessCursorStartupFailure &&
    context.platform === "linux" &&
    context.displayMode === "headless" &&
    editorKey === "cursor" &&
    context.editorSpawned === true &&
    readProgress &&
    context.treeVerifiedStopped !== false &&
    progress === `${context.phase}:runner-spawn`
  ) {
    return CURSOR_HEADLESS_XVFB_REMEDIATION;
  }
  return undefined;
}

function createEditorAcceptanceCleanupFailure(error, context) {
  const treeMayBeLive = editorProcessTreeMayBeLive(error);
  const cleanupFailure = createEditorAcceptanceFailure(
    "cleanup-failure",
    `${context.editor.name} ${context.phase} acceptance completed, but its editor process tree did not shut down cleanly: ${error instanceof Error ? error.message : String(error)}`,
    {
      ...context,
      phase: "cleanup",
      cleanupOfPhase: context.phase,
      readProgress: !treeMayBeLive,
      ...(treeMayBeLive ? { treeVerifiedStopped: false } : {})
    },
    error
  );
  cleanupFailure.details.cleanupOfPhase = context.phase;
  return cleanupFailure;
}

function validateAcceptanceProgressEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("An editor acceptance checkpoint must be an object envelope.");
  }
  const keys = Object.keys(envelope).sort();
  if (keys.length !== 4 || keys.join(",") !== "checkpoint,phase,protocol,runId") {
    throw new Error("An editor acceptance checkpoint must contain exactly protocol, runId, phase, and checkpoint.");
  }
  if (envelope.protocol !== EDITOR_ACCEPTANCE_PROGRESS_PROTOCOL) {
    throw new Error(`An editor acceptance checkpoint must use protocol ${EDITOR_ACCEPTANCE_PROGRESS_PROTOCOL}.`);
  }
  if (typeof envelope.runId !== "string" || !ACCEPTANCE_RUN_ID.test(envelope.runId)) {
    throw new Error("An editor acceptance checkpoint run ID must be a canonical UUID.");
  }
  if (typeof envelope.phase !== "string" || !ACCEPTANCE_PHASE.test(envelope.phase)) {
    throw new Error("An editor acceptance checkpoint phase must be a bounded safe identifier.");
  }
  if (
    typeof envelope.checkpoint !== "string" ||
    envelope.checkpoint.length === 0 ||
    /[\0\r\n]/u.test(envelope.checkpoint)
  ) {
    throw new Error("An editor acceptance checkpoint must be a non-empty single-line string.");
  }
}

export function writeAcceptanceProgress(progressPath, envelope) {
  validateAcceptanceProgressEnvelope(envelope);
  const serialized = `${JSON.stringify(envelope)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > EDITOR_ACCEPTANCE_PROGRESS_MAX_BYTES) {
    throw new Error("An editor acceptance checkpoint envelope must be at most 1024 UTF-8 bytes including its newline.");
  }
  publishAcceptanceProgressFile(progressPath, serialized, "checkpoint");
  publishAcceptanceProgressFile(
    editorAcceptanceProgressSignalPath(progressPath, envelope.runId, envelope.phase),
    "",
    "heartbeat"
  );
}

function publishAcceptanceProgressFile(targetPath, content, description) {
  const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor;
  let ownedIdentity;
  let renamed = false;
  let operationError;
  try {
    descriptor = openSync(
      temporaryPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600
    );
    ownedIdentity = fstatSync(descriptor, { bigint: true });
    if (!ownedIdentity.isFile() || ownedIdentity.nlink !== 1n) {
      throw new Error(`The acceptance ${description} temporary must be one exclusively owned regular file.`);
    }
    writeFileSync(descriptor, content, { encoding: "utf8" });
    const completed = fstatSync(descriptor, { bigint: true });
    if (
      !completed.isFile() ||
      completed.nlink !== 1n ||
      completed.dev !== ownedIdentity.dev ||
      completed.ino !== ownedIdentity.ino
    ) {
      throw new Error(`The acceptance ${description} temporary changed while it was written.`);
    }
    closeSync(descriptor);
    descriptor = undefined;
    const pathIdentity = lstatSync(temporaryPath, { bigint: true });
    if (
      !pathIdentity.isFile() ||
      pathIdentity.isSymbolicLink() ||
      pathIdentity.nlink !== 1n ||
      pathIdentity.dev !== completed.dev ||
      pathIdentity.ino !== completed.ino
    ) {
      throw new Error(`The acceptance ${description} temporary path changed before publication.`);
    }
    renameSync(temporaryPath, targetPath);
    renamed = true;
  } catch (error) {
    operationError = error;
  }

  const cleanupErrors = [];
  if (descriptor !== undefined) {
    try {
      closeSync(descriptor);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (!renamed && ownedIdentity) {
    try {
      const current = lstatSync(temporaryPath, { bigint: true });
      if (
        current.isFile() &&
        !current.isSymbolicLink() &&
        current.dev === ownedIdentity.dev &&
        current.ino === ownedIdentity.ino
      ) {
        rmSync(temporaryPath, { force: true });
      }
    } catch (error) {
      if (!error || typeof error !== "object" || error.code !== "ENOENT") cleanupErrors.push(error);
    }
  }
  if (operationError && cleanupErrors.length > 0) {
    throw new AggregateError(
      [operationError, ...cleanupErrors],
      `Acceptance ${description} publication and temporary cleanup both failed.`
    );
  }
  if (operationError) throw operationError;
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, `Acceptance ${description} temporary cleanup failed.`);
  }
}

export function acceptanceProgressCheckpoint(progressPath, { expectedRunId, expectedPhase, ...readOptions } = {}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const text = readBoundedAcceptanceText(
        progressPath,
        EDITOR_ACCEPTANCE_PROGRESS_MAX_BYTES,
        "acceptance checkpoint",
        {
          ...readOptions,
          allowAtomicPathReplacement: true
        }
      );
      if (!text.endsWith("\n") || text.slice(0, -1).includes("\n") || text.includes("\r")) {
        throw new Error("The acceptance checkpoint envelope must contain exactly one newline-terminated line.");
      }
      let envelope;
      try {
        envelope = JSON.parse(text.slice(0, -1));
      } catch {
        throw new Error("The acceptance checkpoint envelope must be valid JSON.");
      }
      validateAcceptanceProgressEnvelope(envelope);
      if (expectedRunId !== undefined && envelope.runId !== expectedRunId) return undefined;
      if (expectedPhase !== undefined && envelope.phase !== expectedPhase) return undefined;
      return envelope.checkpoint;
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
      if (error && typeof error === "object" && error.code === ACCEPTANCE_FILE_REPLACED_DURING_READ_CODE) {
        if (attempt < 2) continue;
        return undefined;
      }
      throw error;
    }
  }
  return undefined;
}

function acceptanceProgressFileSnapshot(progressPath, { expectedRunId, expectedPhase } = {}) {
  if (expectedRunId === undefined || expectedPhase === undefined) {
    throw new Error("Windows editor acceptance heartbeat polling requires the exact launched run and phase.");
  }
  const signalPath = editorAcceptanceProgressSignalPath(progressPath, expectedRunId, expectedPhase);
  let metadata;
  try {
    metadata = lstatSync(signalPath, { bigint: true });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n) {
    throw new Error("The acceptance heartbeat must be one non-linked regular file.");
  }
  if (metadata.size !== 0n) {
    throw new Error("The acceptance heartbeat must be an empty metadata-only file.");
  }
  // Windows libuv exposes neither O_NOFOLLOW nor nonblocking file opens. While
  // the editor Job Object is live, observe only the exact run/phase-scoped
  // heartbeat's lstat metadata. Envelope content remains unopened until the
  // complete owned process tree has stopped.
  return [metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs, metadata.birthtimeNs].join(
    ":"
  );
}

export function acceptanceProgressDetail(progressPath, correlation = {}) {
  try {
    if (!acceptancePathExists(progressPath)) return "No acceptance checkpoint was recorded.";
    const checkpoint = acceptanceProgressCheckpoint(progressPath, correlation);
    return checkpoint
      ? `Last acceptance checkpoint: ${checkpoint}.`
      : "No acceptance checkpoint matched the launched run and phase.";
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return "No acceptance checkpoint was recorded.";
    }
    return `The acceptance checkpoint could not be read: ${error instanceof Error ? error.message : String(error)}.`;
  }
}

function acceptancePathExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return false;
    throw error;
  }
}

function acceptanceFileSnapshotIfExists(path) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function readBoundedAcceptanceText(
  path,
  maximumBytes,
  description,
  {
    afterInitialPathSnapshot,
    afterDescriptorOpen,
    beforeFinalPathSnapshot,
    expectedPathSnapshot,
    allowAtomicPathReplacement = false
  } = {}
) {
  const maximumSize = BigInt(maximumBytes);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let descriptor;
  try {
    descriptor = openSync(path, flags);
  } catch (error) {
    if (error && typeof error === "object" && (error.code === "ELOOP" || error.code === "EMLINK")) {
      throw new Error(`The ${description} must be a regular file and may not be a symbolic link.`, {
        cause: error
      });
    }
    throw error;
  }
  try {
    afterDescriptorOpen?.();
    const openedMetadata = fstatSync(descriptor, { bigint: true });
    if (!openedMetadata.isFile()) {
      throw new Error(`The ${description} must be a regular file while it is read.`);
    }
    if (openedMetadata.size > maximumSize) {
      throw new Error(`The ${description} exceeds its ${maximumBytes}-byte limit.`);
    }
    // An atomic checkpoint publisher may replace the path after open() but
    // before the descriptor's first fstat(). POSIX then reports the securely
    // opened old inode with zero links. Discard it and retry the path; never
    // accept bytes from an unlinked descriptor.
    if (allowAtomicPathReplacement && openedMetadata.nlink === 0n) {
      throw acceptanceFileReplacedDuringRead(description);
    }
    if (openedMetadata.nlink !== 1n) {
      throw new Error(`The ${description} must not be hard-linked.`);
    }
    if (expectedPathSnapshot && !sameAcceptanceFileSnapshot(openedMetadata, expectedPathSnapshot)) {
      throw new Error(`The ${description} path changed after it was first observed.`);
    }

    const pathMetadata = lstatSync(path, { bigint: true });
    if (expectedPathSnapshot && !sameAcceptanceFileSnapshot(pathMetadata, expectedPathSnapshot)) {
      throw new Error(`The ${description} path changed after it was first observed.`);
    }
    if (
      acceptancePathSnapshotShowsAtomicPublication(
        pathMetadata,
        openedMetadata,
        maximumSize,
        allowAtomicPathReplacement
      )
    ) {
      throw acceptanceFileReplacedDuringRead(description);
    }
    if (!pathMetadata.isFile() || pathMetadata.isSymbolicLink()) {
      throw new Error(`The ${description} must be a regular file and may not be a symbolic link.`);
    }
    if (pathMetadata.nlink !== 1n) {
      throw new Error(`The ${description} must not be hard-linked.`);
    }
    if (pathMetadata.size > maximumSize) {
      throw new Error(`The ${description} exceeds its ${maximumBytes}-byte limit.`);
    }
    if (!sameAcceptanceFileSnapshot(openedMetadata, pathMetadata)) {
      throw new Error(`The ${description} changed before it could be read safely.`);
    }
    afterInitialPathSnapshot?.();

    const readyMetadata = fstatSync(descriptor, { bigint: true });
    if (!sameAcceptanceFileSnapshot(readyMetadata, openedMetadata)) {
      if (
        allowAtomicPathReplacement &&
        (sameAcceptanceDescriptorAfterUnlink(readyMetadata, openedMetadata) ||
          sameAcceptanceFileSnapshotExceptCtime(readyMetadata, openedMetadata))
      ) {
        throw acceptanceFileReplacedDuringRead(description);
      }
      throw new Error(`The ${description} changed before it could be read safely.`);
    }
    const readyPathMetadata = lstatSync(path, { bigint: true });
    if (
      acceptancePathSnapshotShowsAtomicPublication(
        readyPathMetadata,
        readyMetadata,
        maximumSize,
        allowAtomicPathReplacement
      )
    ) {
      throw acceptanceFileReplacedDuringRead(description);
    }
    if (
      !readyPathMetadata.isFile() ||
      readyPathMetadata.isSymbolicLink() ||
      readyPathMetadata.nlink !== 1n ||
      !sameAcceptanceFileSnapshot(readyPathMetadata, readyMetadata)
    ) {
      const descriptorAfterPathChange = fstatSync(descriptor, { bigint: true });
      if (
        allowAtomicPathReplacement &&
        readyPathMetadata.isFile() &&
        !readyPathMetadata.isSymbolicLink() &&
        readyPathMetadata.nlink === 1n &&
        readyPathMetadata.size <= maximumSize &&
        (sameAcceptanceDescriptorAfterUnlink(descriptorAfterPathChange, readyMetadata) ||
          sameAcceptanceFileSnapshotExceptCtime(descriptorAfterPathChange, readyMetadata))
      ) {
        throw acceptanceFileReplacedDuringRead(description);
      }
      throw new Error(`The ${description} changed before it could be read safely.`);
    }

    const buffer = Buffer.alloc(Number(readyMetadata.size));
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
      if (count === 0) throw new Error(`The ${description} ended before its declared size.`);
      offset += count;
    }
    const completedMetadata = fstatSync(descriptor, { bigint: true });
    if (!sameAcceptanceFileSnapshot(completedMetadata, readyMetadata)) {
      if (
        allowAtomicPathReplacement &&
        (sameAcceptanceDescriptorAfterUnlink(completedMetadata, readyMetadata) ||
          sameAcceptanceFileSnapshotExceptCtime(completedMetadata, readyMetadata))
      ) {
        throw acceptanceFileReplacedDuringRead(description);
      }
      throw new Error(`The ${description} changed while it was being read.`);
    }
    beforeFinalPathSnapshot?.();
    const finalPathMetadata = lstatSync(path, { bigint: true });
    if (
      acceptancePathSnapshotShowsAtomicPublication(
        finalPathMetadata,
        completedMetadata,
        maximumSize,
        allowAtomicPathReplacement
      )
    ) {
      throw acceptanceFileReplacedDuringRead(description);
    }
    if (
      !finalPathMetadata.isFile() ||
      finalPathMetadata.isSymbolicLink() ||
      finalPathMetadata.nlink !== 1n ||
      !sameAcceptanceFileSnapshot(finalPathMetadata, completedMetadata)
    ) {
      const descriptorAfterPathChange = fstatSync(descriptor, { bigint: true });
      if (
        allowAtomicPathReplacement &&
        finalPathMetadata.isFile() &&
        !finalPathMetadata.isSymbolicLink() &&
        finalPathMetadata.nlink === 1n &&
        finalPathMetadata.size <= maximumSize &&
        (sameAcceptanceDescriptorAfterUnlink(descriptorAfterPathChange, completedMetadata) ||
          sameAcceptanceFileSnapshotExceptCtime(descriptorAfterPathChange, completedMetadata))
      ) {
        throw acceptanceFileReplacedDuringRead(description);
      }
      throw new Error(`The ${description} path changed while it was being read.`);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch (error) {
      throw new Error(`The ${description} is not valid UTF-8.`, { cause: error });
    }
  } finally {
    closeSync(descriptor);
  }
}

export function acceptancePathSnapshotShowsAtomicPublication(
  pathMetadata,
  openedMetadata,
  maximumSize,
  allowAtomicPathReplacement
) {
  if (
    !allowAtomicPathReplacement ||
    !pathMetadata.isFile() ||
    pathMetadata.isSymbolicLink() ||
    pathMetadata.size > maximumSize
  ) {
    return false;
  }
  if (pathMetadata.nlink === 0n) return true;
  if (pathMetadata.nlink !== 1n || openedMetadata.nlink !== 1n) return false;
  if (pathMetadata.dev !== openedMetadata.dev || pathMetadata.ino !== openedMetadata.ino) return true;
  return sameAcceptanceFileSnapshotExceptCtime(pathMetadata, openedMetadata);
}

function acceptanceFileReplacedDuringRead(description) {
  const error = new Error(`The ${description} was atomically replaced while it was being read.`);
  error.code = ACCEPTANCE_FILE_REPLACED_DURING_READ_CODE;
  return error;
}

function sameAcceptanceDescriptorAfterUnlink(current, opened) {
  return (
    current.isFile() &&
    current.dev === opened.dev &&
    current.ino === opened.ino &&
    current.mode === opened.mode &&
    current.size === opened.size &&
    current.mtimeNs === opened.mtimeNs &&
    opened.nlink === 1n &&
    current.nlink === 0n
  );
}

function sameAcceptanceFileSnapshotExceptCtime(left, right) {
  return (
    left.ctimeNs !== right.ctimeNs &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs
  );
}

function sameAcceptanceFileSnapshot(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

async function terminateEditorChild(child, exit, isRunning, ownsProcessGroup, gracefulExitMs, options) {
  try {
    return await terminateEditorChildWithOptions(child, exit, isRunning, ownsProcessGroup, gracefulExitMs, options);
  } catch (error) {
    if (editorProcessTreeMayBeLive(error)) throw error;
    const failure = new AggregateError([error], "The spawned editor process tree could not be verified as stopped.");
    failure.code = EDITOR_PROCESS_TREE_UNVERIFIED_CODE;
    throw failure;
  }
}

async function terminateEditorChildWithOptions(
  child,
  exit,
  isRunning,
  ownsProcessGroup,
  gracefulExitMs,
  {
    platform = process.platform,
    windowsTreeKill,
    windowsTreeKillTimeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS,
    terminationGraceMs = 10_000,
    killGraceMs = 10_000
  } = {}
) {
  const exitedWithinGrace = await waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, gracefulExitMs);
  if (exitedWithinGrace) return;

  let gracefulError;
  try {
    await signalEditorTree(
      child,
      isRunning,
      ownsProcessGroup,
      "SIGTERM",
      platform,
      windowsTreeKill,
      windowsTreeKillTimeoutMs
    );
  } catch (error) {
    gracefulError = error;
  }
  if (!gracefulError && (await waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, terminationGraceMs))) {
    return;
  }

  let forcedError;
  try {
    await signalEditorTree(
      child,
      isRunning,
      ownsProcessGroup,
      "SIGKILL",
      platform,
      windowsTreeKill,
      windowsTreeKillTimeoutMs
    );
  } catch (error) {
    forcedError = error;
  }
  if (!forcedError && (await waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, killGraceMs))) {
    return;
  }

  const errors = [gracefulError, forcedError].filter(Boolean);
  if (!forcedError) {
    errors.push(new Error(`The spawned editor process tree ${child.pid ?? "(unknown pid)"} remained after SIGKILL.`));
  }
  const details = errors
    .map((error, index) => `${index === 0 && gracefulError ? "graceful" : "forced"}: ${boundedErrorMessage(error)}`)
    .join("; ");
  const failure = new AggregateError(
    errors,
    `The spawned editor process tree could not be verified as stopped (${details}).`
  );
  failure.code = EDITOR_PROCESS_TREE_UNVERIFIED_CODE;
  throw failure;
}

function unverifiedEditorProcessTreeError(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = EDITOR_PROCESS_TREE_UNVERIFIED_CODE;
  error.details = { treeVerifiedStopped: false };
  return error;
}

function defaultWindowsTreeKill(pid, force) {
  return new Promise((resolveKill, rejectKill) => {
    const args = ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])];
    execFile("taskkill", args, { windowsHide: true }, (error) => {
      // Exit code 128 indicates the process tree already exited.
      if (!error || error.code === 128) {
        resolveKill();
        return;
      }
      rejectKill(error);
    });
  });
}

async function waitForEditorTreeExit(child, exit, isRunning, ownsProcessGroup, timeoutMs) {
  if (!ownsProcessGroup || child.pid === undefined) return waitForChildExit(exit, timeoutMs);
  const deadline = performance.now() + timeoutMs;
  do {
    if (!editorProcessGroupRunning(child.pid) && !isRunning()) return true;
    await delay(50);
  } while (performance.now() < deadline);
  return !editorProcessGroupRunning(child.pid) && !isRunning();
}

async function signalEditorTree(
  child,
  isRunning,
  ownsProcessGroup,
  signal,
  platform = process.platform,
  windowsTreeKill,
  windowsTreeKillTimeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS
) {
  if (platform === "win32" && child.pid !== undefined) {
    const killTree = typeof windowsTreeKill === "function" ? windowsTreeKill : defaultWindowsTreeKill;
    await promiseWithDeadline(
      Promise.resolve().then(() => killTree(child.pid, signal === "SIGKILL")),
      windowsTreeKillTimeoutMs,
      `Windows editor process-tree cleanup exceeded ${windowsTreeKillTimeoutMs} ms.`
    );
    return;
  }
  signalPosixEditorTree(child, isRunning, ownsProcessGroup, signal);
}

export function signalPosixEditorTree(child, isRunning, ownsProcessGroup, signal, signalProcess = process.kill) {
  let groupPermissionError;
  if (ownsProcessGroup && child.pid !== undefined) {
    try {
      signalProcess(-child.pid, signal);
      return;
    } catch (error) {
      if (error && typeof error === "object" && error.code === "EPERM") groupPermissionError = error;
      else if (!(error && typeof error === "object" && error.code === "ESRCH")) throw error;
    }
  }
  if (isRunning()) {
    const signaled = child.kill(signal);
    if (signaled || !groupPermissionError) return;
  }
  if (groupPermissionError) throw groupPermissionError;
}

function boundedErrorMessage(error) {
  let message;
  try {
    message = error instanceof Error ? error.message : String(error);
  } catch {
    message = "unreadable cleanup error";
  }
  return message.length <= 2_048 ? message : OVERSIZED_EDITOR_DIAGNOSTIC;
}

async function promiseWithDeadline(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rejectTimeout) => {
        timer = setTimeout(() => {
          const error = new Error(message);
          error.code = "EDITOR_ACCEPTANCE_DEADLINE";
          rejectTimeout(error);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function editorProcessGroupRunning(pid, signalProcess = process.kill) {
  try {
    signalProcess(-pid, 0);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ESRCH") return false;
    // Darwin reports EPERM when any member of a process group cannot be
    // signalled. The group still exists, so keep treating it as live and let
    // termination fall back to the owned group leader before re-probing.
    if (error && typeof error === "object" && error.code === "EPERM") return true;
    throw error;
  }
}

async function waitForChildExit(exit, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      exit.then(() => true),
      new Promise((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function reserveEditorDebugPort(
  timeoutMs,
  { createServerFactory = createServer, schedule = setTimeout, cancelSchedule = clearTimeout } = {}
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("An editor debugging-port reservation timeout must be a positive safe integer.");
  }
  const server = createServerFactory();
  const controller = new AbortController();
  server.unref?.();
  return await new Promise((resolvePort, rejectPort) => {
    let settled = false;
    let closeRequested = false;
    let pendingError;
    let reservationTimer;
    let hardDeadlineTimer;
    const finish = (error, port) => {
      if (settled) return;
      settled = true;
      cancelSchedule(reservationTimer);
      cancelSchedule(hardDeadlineTimer);
      if (error) rejectPort(error);
      else resolvePort(port);
    };
    const closeServer = (error) => {
      pendingError ??= error;
      controller.abort();
      if (closeRequested) return;
      if (!server.listening) {
        finish(pendingError);
        return;
      }
      closeRequested = true;
      try {
        server.close((closeError) => finish(pendingError ?? closeError));
      } catch (closeError) {
        finish(pendingError ?? closeError);
      }
    };
    const deadlineError = () => {
      const error = new Error(`Editor debugging-port reservation exceeded ${timeoutMs} ms.`);
      error.code = "EDITOR_ACCEPTANCE_DEADLINE";
      return error;
    };
    const releaseGraceMs = Math.min(EDITOR_DEBUG_PORT_RELEASE_GRACE_MS, Math.max(1, Math.floor(timeoutMs / 4)));
    reservationTimer = schedule(() => closeServer(deadlineError()), Math.max(1, timeoutMs - releaseGraceMs));
    hardDeadlineTimer = schedule(() => {
      controller.abort();
      try {
        if (!closeRequested && server.listening) {
          closeRequested = true;
          server.close();
        }
      } catch {
        // The server was never listening or is already closing; it is unref'ed above.
      }
      finish(deadlineError());
    }, timeoutMs);
    server.once("error", (error) => closeServer(pendingError ?? error));
    try {
      server.listen({ port: 0, host: "127.0.0.1", exclusive: true, signal: controller.signal }, () => {
        let port;
        try {
          const address = server.address();
          port = typeof address === "object" && address ? address.port : undefined;
        } catch (error) {
          closeServer(error);
          return;
        }
        try {
          closeRequested = true;
          server.close((error) => {
            const finalError = pendingError ?? error;
            if (finalError) finish(finalError);
            else if (!port) finish(new Error("Could not reserve an editor debugging port."));
            else finish(undefined, port);
          });
        } catch (error) {
          finish(error);
        }
      });
    } catch (error) {
      closeServer(error);
    }
  });
}
