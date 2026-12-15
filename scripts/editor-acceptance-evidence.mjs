import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { parseStrictJson } from "./strict-json.mjs";

const MAX_LOG_FILES = 24;
const MAX_LOG_BYTES = 512 * 1024;
const MAX_TOTAL_LOG_BYTES = 8 * 1024 * 1024;
const MAX_EVIDENCE_SOURCE_CANDIDATES = 64;
const MAX_TOTAL_EVIDENCE_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_EVIDENCE_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_JSON_EVIDENCE_DEPTH = 64;
const MAX_JSON_EVIDENCE_ENTRIES = 100_000;
const MAX_MANIFEST_ENTRIES = 4_000;
const MAX_FAILURE_BYTES = 128 * 1024;
const MAX_FAILURE_DEPTH = 8;
const MAX_FAILURE_ENTRIES = 256;
export const EDITOR_ACCEPTANCE_FAILURE_STRING_MAX_BYTES = 8 * 1024;
const OVERSIZED_DIAGNOSTIC_MARKER = "<diagnostic-omitted-size-budget>";
const MAX_FAILURE_BIGINT_DIGITS = 1_024;
const MAX_FAILURE_BIGINT_ABSOLUTE = 10n ** BigInt(MAX_FAILURE_BIGINT_DIGITS);
const MAX_FAILURE_LIST_ENTRIES = 256;
const MAX_PATH_METADATA_BYTES = 1_024;

const ANSI_CSI_SEQUENCE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
const PEM_PRIVATE_KEY = /-----BEGIN [^\r\n]*PRIVATE KEY(?: [A-Z0-9_-]+)*-----/iu;
const SSH2_PRIVATE_KEY = /-{4,5}\s*BEGIN SSH2 (?:ENCRYPTED )?PRIVATE KEY\s*-{4,5}/iu;
const SECRET_HEADER = /((?:authorization|cookie)\s*[:=]\s*)[^\r\n]*/giu;
const JSON_SECRET_FIELD =
  /("(?:[^"\\]|\\.)*(?:authorization|auth|cookie|password|passwd|secret|credential|api[_-]?key|account[_-]?key|private[_-]?key|access[_-]?(?:token|key(?:[_-]?id)?)|refresh[_-]?token|signing[_-]?key|token)(?:[^"\\]|\\.)*"\s*:\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,}\r\n]*)/giu;
const SECRET_ASSIGNMENT =
  /(\b[a-z0-9_.-]*(?:authorization|auth|cookie|password|passwd|secret|credential|api[_-]?key|account[_-]?key|private[_-]?key|access[_-]?(?:token|key(?:[_-]?id)?)|refresh[_-]?token|signing[_-]?key|token)[a-z0-9_.-]*\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]]+)/giu;
const CLI_SECRET_OPTION =
  /((?:^|[\s,;])--?(?:authorization|auth|cookie|password|passwd|secret|credential|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|token|pat)(?:\s+|=))(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;]+)/gimu;
const TOKEN_VALUE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|owr_[A-Za-z0-9_-]{39}|AIza[A-Za-z0-9_-]{20,}|(?:sk|rk|pk)_live_[A-Za-z0-9]{16,}|ya29\.[A-Za-z0-9_-]{10,}|sq0(?:atp|csp)-[A-Za-z0-9_-]{10,}|(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA|A3T)[A-Z0-9]{16})\b|\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/gu;
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/giu;
const BASIC_VALUE = /\bBasic\s+[A-Za-z0-9._~+/-]{2,}={0,2}/giu;
const URL_USER_INFO = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s?#@]+@/giu;
const SIGNED_QUERY_PARAMETER =
  /([?&](?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential|security-token)|signature|sig|credential|aws[_-]?access[_-]?key[_-]?id|access[_-]?(?:token|key(?:[_-]?id)?)|auth(?:orization)?|api[_-]?key|private[_-]?key|key|token|code|client[_-]?secret|password|passwd)=)[^&#\s]*/giu;
const UNIX_DBUS_ADDRESS = /\bunix:(?=[^\s\r\n]*(?:path|abstract)=)[^\s\r\n]*/giu;
const SECRET_KEY =
  /(?:authorization|auth|cookie|password|passwd|pwd|passphrase|connection[_-]?string|api[_-]?key|account[_-]?key|private[_-]?key|access[_-]?(?:token|key(?:[_-]?id)?)|refresh[_-]?token|signing[_-]?key|session[_-]?key|encryption[_-]?key|shared[_-]?access[_-]?(?:signature|key)|sas[_-]?token|secret|credential|token)/iu;
const PAT_SECRET_KEY = /^(?:pat|[a-z0-9][a-z0-9_.-]*[_.-]pat)$/iu;
const UNICODE_FORMAT_CONTROL = /\p{Cf}/u;

export function clearEditorAcceptanceEvidence(evidenceRoot) {
  if (typeof evidenceRoot !== "string" || evidenceRoot.length === 0) {
    throw new Error("Editor acceptance evidence root must be a non-empty path.");
  }
  const retainedRoot = resolve(evidenceRoot);
  if (retainedRoot === parse(retainedRoot).root) {
    throw new Error("Refusing to clear a filesystem root as editor acceptance evidence.");
  }
  rmSync(retainedRoot, { recursive: true, force: true });
}

export function retainEditorAcceptanceEvidence({
  evidenceRoot,
  temporaryRoot,
  profile,
  editor,
  phase,
  attempt = 1,
  error,
  hostHome,
  hostHomes = [],
  resultPath,
  resultPaths = { [phase]: resultPath },
  progressPaths = {},
  logRoot,
  evidenceMode = "full",
  evidenceReason
}) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("Editor acceptance evidence attempt must be a positive safe integer.");
  }
  if (evidenceMode !== "full" && evidenceMode !== "metadata-only") {
    throw new Error('Editor acceptance evidence mode must be either "full" or "metadata-only".');
  }
  if (evidenceMode === "metadata-only" && (typeof evidenceReason !== "string" || evidenceReason.trim().length === 0)) {
    throw new Error("Metadata-only editor acceptance evidence requires a non-empty reason.");
  }
  const isolatedRoot = resolve(temporaryRoot);
  const isolatedProfile = resolve(profile);
  const retainedRoot = resolve(evidenceRoot);
  const requestedLogRoot = logRoot ?? resolve(isolatedProfile, "user-data", "logs");
  if (typeof requestedLogRoot !== "string" || requestedLogRoot.length === 0 || !isAbsolute(requestedLogRoot)) {
    throw new Error("Editor acceptance log root must be an absolute path.");
  }
  const resolvedLogRoot = resolve(requestedLogRoot);
  requireContainedPath(isolatedProfile, resolvedLogRoot, "editor acceptance log root");
  if (!Array.isArray(hostHomes)) {
    throw new Error("Editor acceptance host homes must be an array of absolute paths.");
  }
  const allHostHomes = [...(hostHome === undefined ? [] : [hostHome]), ...hostHomes];
  if (allHostHomes.some((value) => typeof value !== "string" || value.length === 0 || !isAbsolute(value))) {
    throw new Error("Every editor acceptance host home must be an absolute path when provided.");
  }
  requireContainedPath(isolatedRoot, isolatedProfile, "acceptance profile");
  if (retainedRoot === isolatedRoot || isContainedPath(isolatedRoot, retainedRoot)) {
    throw new Error("Editor acceptance evidence must live outside the disposable editor root.");
  }

  if (typeof resultPath !== "string") {
    throw new Error("Editor acceptance result path must be provided.");
  }
  requireContainedPath(isolatedProfile, resolve(resultPath), "acceptance result");
  for (const [resultPhase, phaseResultPath] of Object.entries(resultPaths)) {
    if (typeof phaseResultPath !== "string") {
      throw new Error(`Editor acceptance result path for ${resultPhase} must be provided.`);
    }
    requireContainedPath(isolatedProfile, resolve(phaseResultPath), `acceptance result for ${resultPhase}`);
  }
  for (const [progressPhase, phaseProgressPath] of Object.entries(progressPaths)) {
    if (!(progressPhase in resultPaths) || typeof phaseProgressPath !== "string") {
      throw new Error(`Editor acceptance progress path for ${progressPhase} must match a result phase.`);
    }
    requireContainedPath(isolatedProfile, resolve(phaseProgressPath), `acceptance progress for ${progressPhase}`);
  }

  const lexicalReplacements = createFailureReplacements({ isolatedProfile, isolatedRoot, allHostHomes });
  if (evidenceMode === "metadata-only") {
    const { target, editorKey } = prepareEvidenceTarget({
      retainedRoot,
      editor,
      phase,
      attempt,
      replacements: lexicalReplacements
    });
    writeFailureMetadata({
      target,
      isolatedProfile,
      editor,
      editorKey,
      phase,
      attempt,
      error,
      resultPath,
      replacements: lexicalReplacements,
      evidenceMode,
      evidenceReason,
      jupyterLogCategories: [],
      copiedFiles: [],
      skippedFiles: []
    });
    return target;
  }

  const canonicalIsolatedRoot = canonicalizePath(isolatedRoot);
  const canonicalIsolatedProfile = canonicalizePath(isolatedProfile);
  const canonicalRetainedRoot = canonicalizePath(retainedRoot);
  requireContainedPath(canonicalIsolatedRoot, canonicalIsolatedProfile, "acceptance profile");
  if (
    canonicalRetainedRoot === canonicalIsolatedRoot ||
    isContainedPath(canonicalIsolatedRoot, canonicalRetainedRoot)
  ) {
    throw new Error("Editor acceptance evidence must live outside the disposable editor root.");
  }
  requireContainedPath(canonicalIsolatedProfile, canonicalizePath(resultPath), "acceptance result");
  for (const [resultPhase, phaseResultPath] of Object.entries(resultPaths)) {
    requireContainedPath(
      canonicalIsolatedProfile,
      canonicalizePath(phaseResultPath),
      `acceptance result for ${resultPhase}`
    );
  }
  for (const [progressPhase, phaseProgressPath] of Object.entries(progressPaths)) {
    requireContainedPath(
      canonicalIsolatedProfile,
      canonicalizePath(phaseProgressPath),
      `acceptance progress for ${progressPhase}`
    );
  }

  const replacements = createFailureReplacements({
    isolatedProfile,
    canonicalIsolatedProfile,
    isolatedRoot,
    canonicalIsolatedRoot,
    allHostHomes
  });
  const { target, editorKey } = prepareEvidenceTarget({ retainedRoot, editor, phase, attempt, replacements });

  const copiedFiles = [];
  const skippedFiles = [];
  const evidenceByProfilePath = new Map();
  const sourceBudget = createEvidenceSourceBudget();
  const copyText = (source, destination, byteLimit = MAX_LOG_BYTES, format = "text") => {
    const sourceProfilePath = profileRelativePath(isolatedProfile, source);
    let retained;
    try {
      sourceBudget.beginCandidate();
      retained = readEvidenceUtf8Tail(source, canonicalIsolatedProfile, byteLimit, sourceBudget);
    } catch (error) {
      if (error instanceof EvidenceFileError && error.reason === "missing") return false;
      recordSkippedEvidence(
        sourceProfilePath,
        error instanceof EvidenceFileError ? error.reason : "unreadable",
        skippedFiles,
        evidenceByProfilePath,
        replacements
      );
      return false;
    }
    if (format === "json" && retained.truncated) {
      recordSkippedEvidence(sourceProfilePath, "json-size-budget", skippedFiles, evidenceByProfilePath, replacements);
      return false;
    }
    const redacted =
      format === "json"
        ? redactEditorAcceptanceJson(retained.text, replacements, byteLimit)
        : redactEditorAcceptanceText(retained.text, replacements);
    if (redacted === undefined) {
      recordSkippedEvidence(sourceProfilePath, "redaction-rejected", skippedFiles, evidenceByProfilePath, replacements);
      return false;
    }
    const boundedRedacted = boundedUtf8Tail(redacted, byteLimit);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    writeFileSync(destination, boundedRedacted, { encoding: "utf8", mode: 0o600 });
    const targetPath = redactPathMetadata(relative(target, destination).replaceAll(sep, "/"), replacements);
    const retainedBytes = statSync(destination).size;
    copiedFiles.push(targetPath);
    evidenceByProfilePath.set(sourceProfilePath, {
      status: "retained",
      target: targetPath,
      sourceBytes: retained.sourceBytes,
      retainedBytes,
      truncated: retained.truncated || retainedBytes < Buffer.byteLength(redacted)
    });
    return true;
  };

  for (const [resultPhase, phaseResultPath] of Object.entries(resultPaths)) {
    const phaseDirectory = resolve(target, "phases", safeSegment(redactFailureText(resultPhase, replacements, 128)));
    copyText(phaseResultPath, resolve(phaseDirectory, "result.json"), MAX_LOG_BYTES, "json");
    const phaseProgressPath = progressPaths[resultPhase];
    if (phaseProgressPath) {
      copyText(phaseProgressPath, resolve(phaseDirectory, "progress.json"), MAX_LOG_BYTES, "json");
    }
  }

  let retainedLogBytes = 0;
  let retainedLogFiles = 0;
  let logEvidenceOrdinal = 0;
  const jupyterLogCategories = new Set();
  const logEntries = listProfileEntries(resolvedLogRoot, canonicalIsolatedProfile);
  const latestJupyterLogPath = selectLatestJupyterOutputPath(logEntries, resolvedLogRoot, phase);
  for (const source of logEntries) {
    const logRelativePath = relative(resolvedLogRoot, source.path).replaceAll(sep, "/");
    if (isJupyterOutputLog(logRelativePath, phase)) {
      if (source.path !== latestJupyterLogPath) continue;
      if (source.type !== "file") {
        jupyterLogCategories.add("log-unavailable");
        recordSkippedEvidence(
          profileRelativePath(isolatedProfile, source.path),
          "not-regular",
          skippedFiles,
          evidenceByProfilePath,
          replacements
        );
        continue;
      }
      try {
        sourceBudget.beginCandidate();
        const retained = readEvidenceUtf8Tail(source.path, canonicalIsolatedProfile, MAX_LOG_BYTES, sourceBudget);
        for (const category of classifyJupyterOutput(retained.text)) jupyterLogCategories.add(category);
      } catch (error) {
        jupyterLogCategories.add("log-unavailable");
        recordSkippedEvidence(
          profileRelativePath(isolatedProfile, source.path),
          error instanceof EvidenceFileError ? error.reason : "unreadable",
          skippedFiles,
          evidenceByProfilePath,
          replacements
        );
      }
      continue;
    }
    if (!isAllowlistedEditorLog(logRelativePath)) continue;
    if (source.type !== "file") {
      recordSkippedEvidence(
        profileRelativePath(isolatedProfile, source.path),
        "not-regular",
        skippedFiles,
        evidenceByProfilePath,
        replacements
      );
      continue;
    }
    if (retainedLogFiles >= MAX_LOG_FILES || retainedLogBytes >= MAX_TOTAL_LOG_BYTES) {
      recordSkippedEvidence(
        profileRelativePath(isolatedProfile, source.path),
        "bundle-budget",
        skippedFiles,
        evidenceByProfilePath,
        replacements
      );
      continue;
    }
    const availableBytes = Math.min(MAX_LOG_BYTES, MAX_TOTAL_LOG_BYTES - retainedLogBytes);
    logEvidenceOrdinal += 1;
    const destination = resolve(
      target,
      "logs",
      `${String(logEvidenceOrdinal).padStart(3, "0")}-${editorLogKind(logRelativePath)}.log`
    );
    if (copyText(source.path, destination, availableBytes)) {
      retainedLogFiles += 1;
      retainedLogBytes += statSync(destination).size;
    }
  }
  if (/^jupyter-/u.test(phase)) {
    if (latestJupyterLogPath === undefined) jupyterLogCategories.add("log-not-found");
    else if (jupyterLogCategories.size === 0) jupyterLogCategories.add("unclassified");
  }

  const manifest = listProfileEntries(isolatedProfile, canonicalIsolatedProfile, MAX_MANIFEST_ENTRIES).map((entry) => {
    const rawPath = relative(isolatedProfile, entry.path).replaceAll(sep, "/") || ".";
    return {
      path: redactPathMetadata(rawPath, replacements),
      type: entry.type,
      ...(entry.size === undefined ? {} : { size: entry.size }),
      ...(evidenceByProfilePath.has(rawPath) ? { evidence: evidenceByProfilePath.get(rawPath) } : {})
    };
  });
  writeFileSync(resolve(target, "profile-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  copiedFiles.push("profile-manifest.json");

  writeFailureMetadata({
    target,
    isolatedProfile,
    editor,
    editorKey,
    phase,
    attempt,
    error,
    resultPath,
    replacements,
    evidenceMode,
    evidenceReason,
    jupyterLogCategories: [...jupyterLogCategories].sort(),
    copiedFiles,
    skippedFiles
  });
  return target;
}

function createFailureReplacements({
  isolatedProfile,
  canonicalIsolatedProfile,
  isolatedRoot,
  canonicalIsolatedRoot,
  allHostHomes
}) {
  return [
    [isolatedProfile, "<profile>"],
    ...(canonicalIsolatedProfile === undefined ? [] : [[canonicalIsolatedProfile, "<profile>"]]),
    [isolatedRoot, "<editor-temp>"],
    ...(canonicalIsolatedRoot === undefined ? [] : [[canonicalIsolatedRoot, "<editor-temp>"]]),
    [resolve(process.cwd()), "<repository>"],
    ...allHostHomes.map((value) => [resolve(value), "<host-home>"])
  ]
    .filter(([source], index, all) => all.findIndex(([candidate]) => candidate === source) === index)
    .sort((left, right) => right[0].length - left[0].length);
}

function prepareEvidenceTarget({ retainedRoot, editor, phase, attempt, replacements }) {
  const editorKey = safeSegment(redactFailureText(editor.key ?? editor.name, replacements, 128));
  const version = safeSegment(redactFailureText(editor.version ?? "unknown", replacements, 128));
  const target = resolve(
    retainedRoot,
    `${editorKey}-${version}-${safeSegment(redactFailureText(phase, replacements, 128))}-attempt-${attempt}`
  );
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true, mode: 0o700 });
  return { target, editorKey };
}

function writeFailureMetadata({
  target,
  isolatedProfile,
  editor,
  editorKey,
  phase,
  attempt,
  error,
  resultPath,
  replacements,
  evidenceMode,
  evidenceReason,
  jupyterLogCategories,
  copiedFiles,
  skippedFiles
}) {
  const details = redactStructuredValue(error?.details ?? {}, replacements);
  const failure = {
    schemaVersion: 1,
    evidenceMode,
    evidenceReason: evidenceReason === undefined ? null : redactFailureText(evidenceReason, replacements),
    editor: {
      key: redactFailureText(editor.key ?? editorKey, replacements),
      name: redactFailureText(editor.name ?? editorKey, replacements),
      version: redactFailureText(editor.version ?? "unknown", replacements)
    },
    attempt,
    phase: redactFailureText(phase, replacements),
    classification: redactFailureText(error?.kind ?? "unclassified", replacements),
    elapsedMs: typeof error?.details?.elapsedMs === "number" ? error.details.elapsedMs : null,
    exitCode: redactFailureScalar(error?.details?.exitCode, replacements),
    signal: redactFailureScalar(error?.details?.signal, replacements),
    timeoutKind: redactFailureScalar(error?.details?.timeoutKind, replacements),
    resultPath: `<profile>/${redactPathMetadata(relative(isolatedProfile, resultPath).replaceAll(sep, "/"), replacements)}`,
    lastProgress:
      typeof error?.details?.progress === "string" ? redactFailureText(error.details.progress, replacements) : null,
    message: redactFailureText(error instanceof Error ? error.message : String(error), replacements),
    details,
    jupyterLogCategories,
    copiedFiles: [...copiedFiles].sort(),
    skippedFiles
  };
  writeFileSync(resolve(target, "failure.json"), serializeBoundedFailure(failure), {
    encoding: "utf8",
    mode: 0o600
  });
}

function stripAnsiCsiSequences(text) {
  return text.replaceAll(ANSI_CSI_SEQUENCE, "");
}

export function redactEditorAcceptanceText(text, replacements = []) {
  try {
    let redacted = stripAnsiCsiSequences(String(text));
    if (containsBinaryControl(redacted)) return undefined;
    if (containsPrivateKeyContainer(redacted)) return undefined;
    for (const [source, replacement] of replacements) {
      if (source) redacted = replaceKnownPath(redacted, source, replacement);
    }
    return redactCredentialSyntax(redacted);
  } catch {
    return undefined;
  }
}

export function redactEditorAcceptanceJson(text, replacements = [], maxBytes = MAX_EVIDENCE_SOURCE_BYTES) {
  try {
    const source = String(text);
    const value = parseStrictJson(source, { maxBytes, maxDepth: MAX_JSON_EVIDENCE_DEPTH });
    const state = { entries: 0, failed: false };
    const redacted = redactJsonEvidenceValue(value, replacements, state, 0);
    if (state.failed) return undefined;
    const serialized = `${JSON.stringify(redacted)}\n`;
    return Buffer.byteLength(serialized, "utf8") <= maxBytes ? serialized : undefined;
  } catch {
    return undefined;
  }
}

function redactJsonEvidenceValue(value, replacements, state, depth) {
  if (depth > MAX_JSON_EVIDENCE_DEPTH) {
    state.failed = true;
    return null;
  }
  if (typeof value === "string") {
    const redacted = redactEditorAcceptanceText(value, replacements);
    if (redacted === undefined) state.failed = true;
    return redacted ?? null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) state.failed = true;
    return value;
  }
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    const result = [];
    for (const child of value) {
      if (!consumeJsonEvidenceEntry(state)) return null;
      result.push(redactJsonEvidenceValue(child, replacements, state, depth + 1));
      if (state.failed) return null;
    }
    return result;
  }
  if (typeof value === "object") {
    const result = Object.create(null);
    for (const [rawKey, child] of Object.entries(value)) {
      if (!consumeJsonEvidenceEntry(state)) return null;
      if (isSecretKey(rawKey)) {
        result[uniqueStructuredKey(result, "<redacted-key>")] = "<redacted>";
        continue;
      }
      const redactedKey = redactEditorAcceptanceText(rawKey, replacements);
      if (redactedKey === undefined) {
        state.failed = true;
        return null;
      }
      result[uniqueStructuredKey(result, redactedKey)] = redactJsonEvidenceValue(child, replacements, state, depth + 1);
      if (state.failed) return null;
    }
    return result;
  }
  state.failed = true;
  return null;
}

function consumeJsonEvidenceEntry(state) {
  state.entries += 1;
  if (state.entries <= MAX_JSON_EVIDENCE_ENTRIES) return true;
  state.failed = true;
  return false;
}

function redactCredentialSyntax(text) {
  return text
    .replaceAll(URL_USER_INFO, "$1<redacted>@")
    .replaceAll(SIGNED_QUERY_PARAMETER, "$1<redacted>")
    .replaceAll(UNIX_DBUS_ADDRESS, "unix:<redacted>")
    .replaceAll(SECRET_HEADER, "$1<redacted>")
    .replaceAll(JSON_SECRET_FIELD, "$1<redacted>")
    .replaceAll(CLI_SECRET_OPTION, "$1<redacted>")
    .replaceAll(SECRET_ASSIGNMENT, "$1<redacted>")
    .replaceAll(BEARER_VALUE, "Bearer <redacted>")
    .replaceAll(BASIC_VALUE, "Basic <redacted>")
    .replaceAll(TOKEN_VALUE, "<redacted>");
}

function replaceKnownPath(text, sourceValue, replacement) {
  const source = String(sourceValue);
  const forward = source.replaceAll("\\", "/").replace(/\/+$/u, "");
  if (!forward) return text;
  const windows = forward.replaceAll("/", "\\");
  const encodedForward = forward
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const variants = new Set([
    source,
    forward,
    windows,
    windows.replaceAll("\\", "\\\\"),
    `file://${forward.startsWith("/") ? forward : `/${forward}`}`,
    `file://${encodedForward.startsWith("/") ? encodedForward : `/${encodedForward}`}`
  ]);
  let result = text;
  for (const variant of [...variants].sort((a, b) => b.length - a.length)) {
    if (variant) result = result.replaceAll(variant, replacement);
  }
  return result;
}

function containsPrivateKeyContainer(text) {
  return PEM_PRIVATE_KEY.test(text) || SSH2_PRIVATE_KEY.test(text);
}

function isSecretKey(value) {
  return SECRET_KEY.test(value) || PAT_SECRET_KEY.test(value);
}

function redactStructuredValue(value, replacements) {
  const state = { remainingEntries: MAX_FAILURE_ENTRIES, seen: new WeakSet() };
  const visit = (item, depth) => {
    if (typeof item === "string") return redactFailureText(item, replacements);
    if (typeof item === "number") return Number.isFinite(item) ? item : String(item);
    if (typeof item === "bigint") return redactFailureBigInt(item, replacements);
    if (typeof item === "boolean" || item === null) return item;
    if (item === undefined) return "<undefined>";
    if (typeof item !== "object") return `<unsupported-${typeof item}>`;
    if (depth >= MAX_FAILURE_DEPTH) return "<truncated-depth>";
    if (state.seen.has(item)) return "<circular>";
    state.seen.add(item);
    try {
      if (Array.isArray(item)) {
        const result = [];
        for (const child of item) {
          if (state.remainingEntries <= 0) {
            result.push("<truncated-entry-budget>");
            break;
          }
          state.remainingEntries -= 1;
          result.push(visit(child, depth + 1));
        }
        return result;
      }

      const result = Object.create(null);
      try {
        for (const rawKey in item) {
          if (!Object.hasOwn(item, rawKey)) continue;
          const descriptor = Object.getOwnPropertyDescriptor(item, rawKey);
          if (!descriptor?.enumerable) continue;
          if (state.remainingEntries <= 0) {
            result[uniqueStructuredKey(result, "<truncated-entry-budget>")] = true;
            break;
          }
          state.remainingEntries -= 1;
          const redactedKey = isSecretKey(rawKey) ? "<redacted-key>" : redactFailureText(rawKey, replacements, 256);
          const key = uniqueStructuredKey(result, redactedKey);
          if (isSecretKey(rawKey)) result[key] = "<redacted>";
          else if (!("value" in descriptor)) result[key] = "<accessor-omitted>";
          else result[key] = visit(descriptor.value, depth + 1);
        }
      } catch {
        result[uniqueStructuredKey(result, "<unreadable-object>")] = true;
      }
      return result;
    } finally {
      state.seen.delete(item);
    }
  };
  return visit(value, 0);
}

function uniqueStructuredKey(target, desired) {
  if (!Object.hasOwn(target, desired)) return desired;
  let suffix = 2;
  while (Object.hasOwn(target, `${desired}-${suffix}`)) suffix += 1;
  return `${desired}-${suffix}`;
}

function redactFailureScalar(value, replacements) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return redactFailureBigInt(value, replacements);
  if (typeof value === "boolean") return value;
  return redactFailureText(value, replacements);
}

function redactFailureBigInt(value, replacements) {
  if (value >= MAX_FAILURE_BIGINT_ABSOLUTE || value <= -MAX_FAILURE_BIGINT_ABSOLUTE) {
    return `<bigint-truncated-${MAX_FAILURE_BIGINT_DIGITS}-digits>`;
  }
  return redactFailureText(value.toString(), replacements);
}

function redactFailureText(value, replacements, byteLimit = EDITOR_ACCEPTANCE_FAILURE_STRING_MAX_BYTES) {
  const raw = String(value);
  if (raw.length > byteLimit || Buffer.byteLength(raw, "utf8") > byteLimit) {
    return boundedUtf8Head(OVERSIZED_DIAGNOSTIC_MARKER, byteLimit);
  }
  const redacted = redactEditorAcceptanceText(raw, replacements) ?? "<redacted-private-key>";
  return boundedUtf8Head(redacted, byteLimit);
}

function redactPathMetadata(path, replacements) {
  const raw = String(path);
  if (raw.length > MAX_PATH_METADATA_BYTES || Buffer.byteLength(raw, "utf8") > MAX_PATH_METADATA_BYTES) {
    return OVERSIZED_DIAGNOSTIC_MARKER;
  }
  const redacted = redactEditorAcceptanceText(raw, replacements) ?? "<redacted-private-key>";
  if (redacted.length > MAX_PATH_METADATA_BYTES || Buffer.byteLength(redacted, "utf8") > MAX_PATH_METADATA_BYTES) {
    return OVERSIZED_DIAGNOSTIC_MARKER;
  }
  return redacted;
}

function serializeBoundedFailure(failure) {
  let candidate = failure;
  let serialized = `${JSON.stringify(candidate, null, 2)}\n`;
  if (Buffer.byteLength(serialized) > MAX_FAILURE_BYTES) {
    candidate = {
      ...failure,
      message: boundedUtf8Head(failure.message, 2_048),
      lastProgress: typeof failure.lastProgress === "string" ? boundedUtf8Head(failure.lastProgress, 2_048) : null,
      details: { truncated: "failure-size-budget" },
      copiedFiles: failure.copiedFiles.slice(0, 64),
      skippedFiles: failure.skippedFiles.slice(0, 64)
    };
    serialized = `${JSON.stringify(candidate, null, 2)}\n`;
  }
  if (Buffer.byteLength(serialized) > MAX_FAILURE_BYTES) {
    candidate = {
      schemaVersion: failure.schemaVersion,
      evidenceMode: failure.evidenceMode,
      evidenceReason: failure.evidenceReason,
      editor: failure.editor,
      attempt: failure.attempt,
      phase: failure.phase,
      classification: failure.classification,
      elapsedMs: failure.elapsedMs,
      exitCode: failure.exitCode,
      signal: failure.signal,
      timeoutKind: failure.timeoutKind,
      resultPath: failure.resultPath,
      lastProgress: null,
      message: boundedUtf8Head(failure.message, 1_024),
      details: { truncated: "failure-size-budget" },
      jupyterLogCategories: failure.jupyterLogCategories,
      copiedFiles: [],
      skippedFiles: []
    };
    serialized = `${JSON.stringify(candidate, null, 2)}\n`;
  }
  if (Buffer.byteLength(serialized) > MAX_FAILURE_BYTES) {
    throw new Error("Bounded editor acceptance failure metadata exceeded its hard byte limit.");
  }
  return serialized;
}

function readEvidenceUtf8Source(descriptor, size, byteLimit) {
  const bytes = Buffer.alloc(size);
  let position = 0;
  while (position < size) {
    const count = readSync(descriptor, bytes, position, size - position, null);
    if (count === 0) throw new EvidenceFileError("unreadable");
    position += count;
  }
  let text;
  try {
    text = stripAnsiCsiSequences(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new EvidenceFileError("not-utf8");
  }
  if (containsBinaryControl(text)) throw new EvidenceFileError("binary");
  if (containsPrivateKeyContainer(text)) throw new EvidenceFileError("private-key");
  return { text, sourceBytes: size, truncated: size > byteLimit };
}

function readEvidenceUtf8Tail(path, canonicalProfile, byteLimit, sourceBudget) {
  let descriptor;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error?.code === "ENOENT") throw new EvidenceFileError("missing");
    if (error?.code === "ELOOP") throw new EvidenceFileError("not-regular");
    throw new EvidenceFileError("unreadable");
  }
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || opened.nlink > 1n) {
      throw new EvidenceFileError(opened.nlink > 1n ? "multiple-links" : "not-regular");
    }
    assertOpenEvidencePath(path, canonicalProfile, descriptor, opened);
    if (opened.size < 0n || opened.size > BigInt(MAX_EVIDENCE_SOURCE_BYTES)) {
      throw new EvidenceFileError("source-too-large");
    }
    const size = Number(opened.size);
    if (!Number.isSafeInteger(size)) throw new EvidenceFileError("unreadable");
    sourceBudget.reserveScan(size);
    const retained = readEvidenceUtf8Source(descriptor, size, byteLimit);
    assertOpenEvidencePath(path, canonicalProfile, descriptor, opened);
    return retained;
  } finally {
    closeSync(descriptor);
  }
}

function createEvidenceSourceBudget() {
  let candidates = 0;
  let scannedBytes = 0;
  return {
    beginCandidate() {
      if (candidates >= MAX_EVIDENCE_SOURCE_CANDIDATES) {
        throw new EvidenceFileError("source-candidate-budget");
      }
      candidates += 1;
    },
    reserveScan(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new EvidenceFileError("unreadable");
      if (scannedBytes + bytes > MAX_TOTAL_EVIDENCE_SCAN_BYTES) {
        throw new EvidenceFileError("source-scan-budget");
      }
      scannedBytes += bytes;
    }
  };
}

function assertCanonicalEvidenceContainment(path, canonicalProfile) {
  let canonicalPath;
  try {
    canonicalPath = realpathSync(path);
  } catch {
    throw new EvidenceFileError("path-race");
  }
  if (!isContainedPath(canonicalProfile, canonicalPath)) throw new EvidenceFileError("outside-profile");
}

function assertOpenEvidencePath(path, canonicalProfile, descriptor, opened) {
  let current;
  try {
    current = lstatSync(path, { bigint: true });
  } catch {
    throw new EvidenceFileError("path-race");
  }
  if (!current.isFile() || current.isSymbolicLink() || !sameFileIdentity(current, opened)) {
    throw new EvidenceFileError("path-race");
  }
  if (!sameImmutableFileSnapshot(current, opened)) throw new EvidenceFileError("file-changed");
  assertCanonicalEvidenceContainment(path, canonicalProfile);
  const stillOpened = fstatSync(descriptor, { bigint: true });
  if (!sameFileIdentity(stillOpened, opened)) throw new EvidenceFileError("path-race");
  if (!sameImmutableFileSnapshot(stillOpened, opened)) throw new EvidenceFileError("file-changed");
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameImmutableFileSnapshot(left, right) {
  return (
    sameFileIdentity(left, right) &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function listProfileEntries(root, canonicalProfile, limit = MAX_MANIFEST_ENTRIES) {
  if (!existsSync(root)) return [];
  const entries = [];
  const pending = [resolve(root)];
  while (pending.length > 0 && entries.length < limit) {
    const path = pending.pop();
    const metadata = containedProfileEntry(path, canonicalProfile);
    if (!metadata) continue;
    if (metadata.snapshot.isSymbolicLink()) {
      entries.push({ path, type: "symlink" });
      continue;
    }
    if (metadata.snapshot.isDirectory()) {
      entries.push({ path, type: "directory" });
      const remainingSlots = Math.max(0, limit - entries.length - pending.length);
      const children = readBoundedDirectoryChildren(path, canonicalProfile, metadata.snapshot, remainingSlots);
      pending.push(...children);
      continue;
    }
    entries.push({
      path,
      type: metadata.snapshot.isFile() ? "file" : "special",
      size: safeMetadataSize(metadata.snapshot.size)
    });
  }
  return entries;
}

function readBoundedDirectoryChildren(path, canonicalProfile, expected, limit) {
  if (limit <= 0) return [];
  let descriptor;
  let directory;
  try {
    if (process.platform !== "linux") {
      directory = opendirSync(path, { bufferSize: Math.min(32, limit) });
      const current = containedProfileEntry(path, canonicalProfile);
      if (!current || !sameImmutableFileSnapshot(current.snapshot, expected)) {
        directory.closeSync();
        return [];
      }
    } else {
      descriptor = openSync(
        path,
        constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      );
      const opened = fstatSync(descriptor, { bigint: true });
      if (!opened.isDirectory() || !sameImmutableFileSnapshot(opened, expected)) {
        closeSync(descriptor);
        descriptor = undefined;
        return [];
      }
      directory = opendirSync(`/proc/self/fd/${descriptor}`, { bufferSize: Math.min(32, limit) });
    }
  } catch {
    if (descriptor !== undefined) closeSync(descriptor);
    return [];
  }
  const children = [];
  try {
    let inspected = 0;
    while (inspected < limit) {
      const entry = directory.readSync();
      if (entry === null) break;
      inspected += 1;
      const childPath = join(path, entry.name);
      if (containedProfileEntry(childPath, canonicalProfile)) children.push(childPath);
    }
  } finally {
    try {
      directory.closeSync();
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }
  const current = containedProfileEntry(path, canonicalProfile);
  if (!current || !sameImmutableFileSnapshot(current.snapshot, expected)) return [];
  children.sort((left, right) => basename(right).localeCompare(basename(left)));
  return children;
}

function containedProfileEntry(path, canonicalProfile) {
  let initial;
  try {
    initial = lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
  const containmentPath = initial.isSymbolicLink() ? dirname(path) : path;
  let canonicalPath;
  try {
    canonicalPath = realpathSync(containmentPath);
  } catch {
    return undefined;
  }
  if (!isPathAtOrInside(canonicalProfile, canonicalPath)) return undefined;
  let current;
  try {
    current = lstatSync(path, { bigint: true });
  } catch {
    return undefined;
  }
  if (!sameImmutableFileSnapshot(initial, current)) return undefined;
  return { snapshot: current };
}

function safeMetadataSize(size) {
  if (size < 0n) return 0;
  return size > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(size);
}

function isAllowlistedEditorLog(path) {
  return (
    /^[^/]+\/(?:main|sharedprocess)\.log$/u.test(path) ||
    /^[^/]+\/window[0-9]+\/(?:renderer|notebook\.rendering)\.log$/u.test(path) ||
    /^[^/]+\/window[0-9]+\/exthost\/exthost\.log$/u.test(path) ||
    /^[^/]+\/window[0-9]+\/exthost\/output_logging_[^/]+\/[^/]*Open Wrangler[^/]*\.log$/iu.test(path)
  );
}

function isJupyterOutputLog(path, phase) {
  return /^jupyter-/u.test(phase) && JUPYTER_OUTPUT_PATH_PATTERN.test(path);
}

const JUPYTER_OUTPUT_PATH_PATTERN =
  /^([^/]+)\/window([0-9]+)\/exthost\/output_logging_([^/]+)\/([0-9]+)-Jupyter\.log$/iu;

function selectLatestJupyterOutputPath(entries, logRoot, phase) {
  if (!/^jupyter-/u.test(phase)) return undefined;
  let latest;
  let latestRelativePath;
  for (const entry of entries) {
    const relativePath = relative(logRoot, entry.path).replaceAll(sep, "/");
    if (!isJupyterOutputLog(relativePath, phase)) continue;
    if (latestRelativePath === undefined || compareJupyterOutputRecency(relativePath, latestRelativePath) > 0) {
      latest = entry.path;
      latestRelativePath = relativePath;
    }
  }
  return latest;
}

function compareJupyterOutputRecency(leftPath, rightPath) {
  const left = JUPYTER_OUTPUT_PATH_PATTERN.exec(leftPath);
  const right = JUPYTER_OUTPUT_PATH_PATTERN.exec(rightPath);
  if (!left || !right) return leftPath < rightPath ? -1 : leftPath === rightPath ? 0 : 1;
  for (const index of [1, 3]) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  for (const index of [2, 4]) {
    const difference = Number(left[index]) - Number(right[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

function classifyJupyterOutput(text) {
  const categories = new Set();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.toLowerCase();
    const launchContext = /(?:spawn|executable|launcher|kernel command|rscript|r\.exe)/u.test(line);
    if (
      /(?:spawn[^\n]*(?:enoent|cannot find)|(?:enoent|cannot find)[^\n]*spawn|executable[^\n]*not found|cannot find[^\n]*(?:rscript|r\.exe))/u.test(
        line
      )
    ) {
      categories.add("kernel-executable-missing");
    }
    if (launchContext && /(?:eacces|eperm|permission denied)/u.test(line)) {
      categories.add("kernel-permission-denied");
    }
    if (launchContext && /(?:einval|invalid argument|not a valid win32 application)/u.test(line)) {
      categories.add("kernel-launch-invalid");
    }
    if (/(?:dll load failed|loadlibrary[^\n]*(?:error|fail)|(?:cannot|failed to)[^\n]*shared librar)/u.test(line)) {
      categories.add("native-library-load-failed");
    }
    if (/(?:zeromq|\bzmq\b)/u.test(line) && /(?:error|fail|cannot|not found)/u.test(line)) {
      categories.add("kernel-transport-failed");
    }
    if (
      /there is no package called[^\n]*irkernel/u.test(line) ||
      /(?:loadnamespace|namespace)[^\n]*(?:irkernel)[^\n]*(?:error|fail)/u.test(line) ||
      /(?:error|fail)[^\n]*(?:loadnamespace|namespace)[^\n]*irkernel/u.test(line)
    ) {
      categories.add("r-runtime-failed");
    }
    if (
      /(?:failed to|cannot) (?:read|load|open|parse|find)[^\n]*(?:connection[_ ]file|kernel\.json)/u.test(line) ||
      /(?:connection[_ ]file|kernel\.json)(?: is| was)? (?:invalid|missing|not found|not present)/u.test(line)
    ) {
      categories.add("kernel-configuration-failed");
    }
    if (/(?:kernel[^\n]*(?:timed out|timeout)|(?:timed out|timeout)[^\n]*kernel)/u.test(line)) {
      categories.add("kernel-start-timeout");
    }
    if (/(?:kernel process exited|kernel (?:has )?died)/u.test(line)) categories.add("kernel-exited");
    if (/(?:failed to start (?:the )?kernel|kernel startup failed)/u.test(line)) {
      categories.add("kernel-start-failed");
    }
    if (/\[error\][^\n]*(?:jupyter|kernel)|(?:jupyter|kernel)[^\n]*\[error\]/u.test(line)) {
      categories.add("extension-error");
    }
  }
  return categories;
}

function editorLogKind(path) {
  if (path.endsWith("/main.log")) return "main";
  if (path.endsWith("/sharedprocess.log")) return "sharedprocess";
  if (path.endsWith("/notebook.rendering.log")) return "notebook-rendering";
  if (path.endsWith("/renderer.log")) return "renderer";
  if (path.endsWith("/exthost.log")) return "extension-host";
  return "open-wrangler-output";
}

function profileRelativePath(profile, path) {
  const result = relative(profile, resolve(path)).replaceAll(sep, "/");
  return result.startsWith("../") ? basename(path) : result;
}

function requireContainedPath(parent, child, description) {
  if (!isContainedPath(parent, child)) throw new Error(`${description} must be inside its private temporary root.`);
}

function isContainedPath(parent, child) {
  const nested = relative(resolve(parent), resolve(child));
  return nested !== "" && !nested.startsWith(`..${sep}`) && nested !== ".." && !isAbsolute(nested);
}

function isPathAtOrInside(parent, child) {
  return resolve(parent) === resolve(child) || isContainedPath(parent, child);
}

function canonicalizePath(path) {
  const resolvedPath = resolve(path);
  const suffix = [];
  let existingPath = resolvedPath;
  while (!existsSync(existingPath)) {
    const parent = dirname(existingPath);
    if (parent === existingPath) break;
    suffix.unshift(basename(existingPath));
    existingPath = parent;
  }
  return resolve(realpathSync(existingPath), ...suffix);
}

function discardLeadingUtf8ContinuationBytes(buffer) {
  let index = 0;
  while (index < buffer.length && (buffer[index] & 0xc0) === 0x80) index += 1;
  return buffer.subarray(index);
}

function boundedUtf8Tail(text, byteLimit) {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= byteLimit) return text;
  const aligned = discardLeadingUtf8ContinuationBytes(encoded.subarray(encoded.length - byteLimit));
  return new TextDecoder("utf-8", { fatal: true }).decode(aligned);
}

function boundedUtf8Head(text, byteLimit) {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= byteLimit) return text;
  for (let end = byteLimit; end >= Math.max(0, byteLimit - 3); end -= 1) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(encoded.subarray(0, end));
    } catch {
      // A byte limit may split the final UTF-8 code point by at most three bytes.
    }
  }
  return "";
}

function containsBinaryControl(text) {
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (isBinaryControlCodePoint(codePoint)) return true;
  }
  return false;
}

function isBinaryControlCodePoint(codePoint) {
  return (
    codePoint <= 0x08 ||
    codePoint === 0x0b ||
    codePoint === 0x0c ||
    (codePoint >= 0x0e && codePoint <= 0x1f) ||
    codePoint === 0x7f ||
    (codePoint >= 0x80 && codePoint <= 0x9f) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    UNICODE_FORMAT_CONTROL.test(String.fromCodePoint(codePoint))
  );
}

function recordSkippedEvidence(path, reason, skippedFiles, evidenceByProfilePath, replacements) {
  if (evidenceByProfilePath.has(path)) return;
  if (skippedFiles.length < MAX_FAILURE_LIST_ENTRIES) {
    skippedFiles.push({ path: redactPathMetadata(path, replacements), reason });
  }
  evidenceByProfilePath.set(path, { status: "skipped", reason });
}

class EvidenceFileError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function safeSegment(value) {
  const normalized = String(value)
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
  return normalized || "unknown";
}
