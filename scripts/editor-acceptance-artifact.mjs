import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync
} from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { redactEditorAcceptanceJson, redactEditorAcceptanceText } from "./editor-acceptance-evidence.mjs";

const MAX_RECEIPTS = 64;
const MAX_RECEIPT_ENTRIES = 512;
const MAX_SEALED_ENTRIES = 2_048;
const MAX_SEALED_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_SEALED_ARTIFACT_BYTES = 40 * 1024 * 1024;
const OMITTED_SENSITIVE_SOURCE = "<sealed-source-omitted-sensitive-content>";

function isContainedPath(root, target) {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function requireContainedPath(root, target, label) {
  if (!isContainedPath(root, target)) {
    throw new Error(`The ${label} escaped its required root.`);
  }
}

function requireRealDirectory(directory, label) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`The ${label} must be a real directory.`);
  }
  return realpathSync(directory);
}

function readRegularFileNoFollow(filePath, invalidMessage, maxBytes) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(invalidMessage);
    }
    if (stat.size > maxBytes) {
      throw new Error(`Sealed editor evidence exceeds its ${maxBytes}-byte budget.`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function isSafeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\\") || value.includes("\0")) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function isStructuredEvidencePath(path) {
  return (
    path === "failure.json" ||
    path === "profile-manifest.json" ||
    /^phases\/[^/]+\/(?:progress|result)\.json$/u.test(path)
  );
}

export function createEditorAcceptanceArtifactParent(base) {
  const resolvedBase = resolve(base);
  mkdirSync(resolvedBase, { recursive: true, mode: 0o700 });
  const canonicalBase = requireRealDirectory(resolvedBase, "sealed editor evidence base");
  const path = mkdtempSync(resolve(resolvedBase, "p-"));
  chmodSync(path, 0o700);
  const canonicalPath = requireRealDirectory(path, "sealed editor evidence parent");
  requireContainedPath(canonicalBase, canonicalPath, "sealed editor evidence parent");
  return Object.freeze({ path, canonicalPath });
}

export function removeEditorAcceptanceArtifactParent(receipt) {
  if (!receipt || typeof receipt !== "object" || typeof receipt.path !== "string") {
    throw new Error("An artifact parent receipt is required.");
  }
  requireRealDirectory(receipt.path, "sealed editor evidence parent");
  if (readdirSync(receipt.path).length > 0) {
    throw new Error("The sealed editor evidence parent is not empty.");
  }
  rmdirSync(receipt.path);
}

export function createEditorAcceptanceEvidenceStagingRoot(parent) {
  const resolvedParent = resolve(parent);
  mkdirSync(resolvedParent, { recursive: true, mode: 0o700 });
  const canonicalParent = requireRealDirectory(resolvedParent, "editor evidence staging parent");
  const root = mkdtempSync(resolve(resolvedParent, "s-"));
  const canonicalRoot = requireRealDirectory(root, "editor evidence staging root");
  requireContainedPath(canonicalParent, canonicalRoot, "editor evidence staging root");
  return Object.freeze({ root, canonicalRoot });
}

export function assertEditorAcceptanceEvidenceStagingRoot(receipt, { requireEmpty = false } = {}) {
  if (!receipt || typeof receipt !== "object" || typeof receipt.root !== "string") {
    throw new Error("An evidence staging root receipt is required.");
  }
  const canonical = requireRealDirectory(receipt.root, "editor evidence staging root");
  if (canonical !== receipt.canonicalRoot) {
    throw new Error("The editor evidence staging root changed its identity.");
  }
  if (requireEmpty && readdirSync(receipt.root).length > 0) {
    throw new Error("The prelaunch editor evidence staging root was modified by the editor process.");
  }
  return receipt.root;
}

function walkRegularFiles(target, relativePrefix, entries) {
  for (const name of readdirSync(target).sort()) {
    if (entries.length >= MAX_RECEIPT_ENTRIES) {
      throw new Error(`A retained evidence target exceeds its ${MAX_RECEIPT_ENTRIES}-entry limit.`);
    }
    const full = resolve(target, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error("Retained evidence must not contain symbolic links.");
    }
    const rel = relativePrefix ? `${relativePrefix}/${name}` : name;
    if (stat.isDirectory()) {
      entries.push(Object.freeze({ path: rel, type: "directory" }));
      walkRegularFiles(full, rel, entries);
    } else if (stat.isFile()) {
      entries.push(Object.freeze({ path: rel, type: "file" }));
    } else {
      throw new Error("Retained evidence may contain only regular files and directories.");
    }
  }
}

export function captureEditorAcceptanceEvidenceReceipt({ evidenceRoot, target }) {
  const root = resolve(evidenceRoot);
  const resolvedTarget = resolve(target);
  requireContainedPath(root, resolvedTarget, "retained evidence target");
  const canonicalRoot = requireRealDirectory(root, "retained evidence root");
  const canonicalTarget = requireRealDirectory(resolvedTarget, "retained evidence target");
  requireContainedPath(canonicalRoot, canonicalTarget, "canonical retained evidence target");
  const targetName = relative(root, resolvedTarget);
  if (!isSafeRelativePath(targetName) || targetName.includes(sep)) {
    throw new Error("A retained evidence target must be one safe direct child of its root.");
  }
  const entries = [];
  walkRegularFiles(resolvedTarget, "", entries);
  return Object.freeze({ root, target: resolvedTarget, targetName, entries: Object.freeze(entries) });
}

export function sealEditorAcceptanceEvidence({ evidenceRoot, artifactParent, receipts }) {
  const root = resolve(evidenceRoot);
  if (!artifactParent || typeof artifactParent !== "object" || typeof artifactParent.path !== "string") {
    throw new Error("An artifact parent receipt is required.");
  }
  const canonicalParent = requireRealDirectory(artifactParent.path, "sealed editor evidence parent");
  const canonicalRoot = requireRealDirectory(root, "retained evidence root");
  if (canonicalParent === canonicalRoot || isContainedPath(canonicalRoot, canonicalParent)) {
    throw new Error("Sealed editor evidence must live outside its untrusted staging root.");
  }
  if (!Array.isArray(receipts) || receipts.length === 0 || receipts.length > MAX_RECEIPTS) {
    throw new Error(`Sealed editor evidence requires between 1 and ${MAX_RECEIPTS} in-memory receipts.`);
  }

  const entries = [];
  let sourceBytes = 0;
  for (let receiptIndex = 0; receiptIndex < receipts.length; receiptIndex += 1) {
    const receipt = receipts[receiptIndex];
    if (!receipt || typeof receipt !== "object" || receipt.root !== root) {
      throw new Error("A sealed evidence receipt does not belong to the requested staging root.");
    }
    requireContainedPath(root, receipt.target, "receipt target");
    if (
      !Array.isArray(receipt.entries) ||
      receipt.entries.length === 0 ||
      receipt.entries.length > MAX_RECEIPT_ENTRIES
    ) {
      throw new Error("A sealed evidence receipt has an invalid inventory.");
    }
    for (const entry of receipt.entries) {
      if (entry.type !== "file") continue;
      if (entries.length >= MAX_SEALED_ENTRIES) {
        throw new Error(`Sealed editor evidence exceeds its ${MAX_SEALED_ENTRIES}-file inventory limit.`);
      }
      if (!isSafeRelativePath(entry.path)) throw new Error("A retained evidence file has an unsafe relative path.");
      const sourcePath = resolve(receipt.target, entry.path);
      requireContainedPath(receipt.target, sourcePath, "retained evidence file");
      const remainingSourceBytes = MAX_SEALED_SOURCE_BYTES - sourceBytes;
      const bytes = readRegularFileNoFollow(
        sourcePath,
        "A retained evidence file must be a regular file.",
        remainingSourceBytes
      );
      sourceBytes += bytes.length;
      let text;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error("A retained evidence file is not strict UTF-8 text.");
      }
      const redacted = isStructuredEvidencePath(entry.path)
        ? redactEditorAcceptanceJson(text)
        : redactEditorAcceptanceText(text);
      entries.push({
        path: `evidence-${String(receiptIndex + 1).padStart(3, "0")}/${entry.path}`,
        text: redacted ?? OMITTED_SENSITIVE_SOURCE
      });
    }
  }

  const serialized = `${JSON.stringify({ schemaVersion: 1, entries }, null, 2)}\n`;
  const payloadBytes = Buffer.from(serialized, "utf8");
  if (payloadBytes.length > MAX_SEALED_ARTIFACT_BYTES) {
    throw new Error(`Sealed editor evidence exceeds its ${MAX_SEALED_ARTIFACT_BYTES}-byte artifact limit.`);
  }
  const artifactPath = resolve(artifactParent.path, `a-${randomUUID()}.json`);
  requireContainedPath(artifactParent.path, artifactPath, "sealed evidence artifact");
  writeFileSync(artifactPath, payloadBytes, { flag: "wx", mode: 0o600 });
  const receipt = Object.freeze({
    path: artifactPath,
    parent: artifactParent,
    sha256: createHash("sha256").update(payloadBytes).digest("hex"),
    snapshot: Object.freeze({ size: BigInt(payloadBytes.length) })
  });
  assertSealedEditorAcceptanceArtifact(receipt);
  return receipt;
}

export function assertSealedEditorAcceptanceArtifact(receipt) {
  if (
    !receipt ||
    typeof receipt !== "object" ||
    typeof receipt.path !== "string" ||
    typeof receipt.sha256 !== "string"
  ) {
    throw new Error("A sealed evidence artifact receipt is required.");
  }
  requireRealDirectory(receipt.parent.path, "sealed editor evidence parent");
  requireContainedPath(receipt.parent.path, receipt.path, "sealed evidence artifact");
  const bytes = readRegularFileNoFollow(
    receipt.path,
    "The sealed evidence artifact no longer matches its pinned identity.",
    MAX_SEALED_ARTIFACT_BYTES
  );
  if (
    BigInt(bytes.length) !== receipt.snapshot.size ||
    createHash("sha256").update(bytes).digest("hex") !== receipt.sha256
  ) {
    throw new Error("The sealed evidence artifact changed during handoff validation.");
  }
  return receipt.path;
}
