import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { request as httpsRequest } from "node:https";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readBoundedRegularFile } from "./bounded-file-read.mjs";
import { createEditorAcceptanceEnvironment, runBoundedEditorCommand } from "./editor-acceptance.mjs";

export const PINNED_VSCODE_VERSION = "1.130.0";
export const PINNED_VSCODE_COMMIT = "1b6a188127eeaf9194f945eb6eb89a657e93c54c";

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const COMMAND_TIMEOUT_MS = 5 * 60_000;
const COMMAND_OUTPUT_LIMIT_BYTES = 32 * 1024;
const MAX_ARCHIVE_ENTRIES = 5_000;
const MAX_ARCHIVE_PATH_BYTES = 8 * 1024;
const PINNED_VSCODE_CLIENT_LICENSE_SHA256 = "318c800dec8b7a7d4faa013f4d688680c6fdb591c3516c939f6214e702586b0c";

export const PINNED_VSCODE_CLIENT_TARGET = Object.freeze({
  archiveRoot: "VSCode-linux-x64",
  artifactName: "vscode-linux-x64.tar.gz",
  decodedBytes: 356_926_919,
  decodedSha256: "7d6ad3d3a78ac4551c14631f78d7e03c85282ab505c3ce8b1bc04e01fafe88ea",
  format: "tar.gz",
  identity: "vscode",
  redirectUrl:
    "https://vscode.download.prss.microsoft.com/dbazure/download/stable/1b6a188127eeaf9194f945eb6eb89a657e93c54c/code-stable-x64-1784734420.tar.gz",
  url: "https://update.code.visualstudio.com/commit:1b6a188127eeaf9194f945eb6eb89a657e93c54c/linux-x64/stable",
  wireBytes: 356_926_919,
  wireContentEncoding: "identity",
  wireSha256: "7d6ad3d3a78ac4551c14631f78d7e03c85282ab505c3ce8b1bc04e01fafe88ea"
});

export async function acquirePinnedVSCodeClient(
  parent,
  {
    downloadArtifact = downloadPinnedVSCodeClientArtifact,
    extractTar = extractPinnedVSCodeClientTar,
    inspectionPython = process.env.OPEN_WRANGLER_REMOTE_INSPECTION_PYTHON,
    openResponse,
    runCommand,
    validateInstallation = validatePinnedVSCodeClientInstallation
  } = {}
) {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Pinned VS Code client acquisition supports only Linux x64.");
  }
  if (
    typeof downloadArtifact !== "function" ||
    typeof extractTar !== "function" ||
    typeof validateInstallation !== "function"
  ) {
    throw new TypeError(
      "Pinned VS Code client acquisition requires bounded download, extraction, and validation functions."
    );
  }
  const exactInspectionPython = resolveRemoteInspectionPython(inspectionPython);
  const parentRoot = assertPrivateDirectory(parent);
  const root = join(parentRoot.path, `vscode-client-${randomUUID()}`);
  mkdirSync(root, { mode: 0o700 });
  const rootDir = assertPrivateDirectory(root, parentRoot.canonicalPath);
  const target = validatePinnedVSCodeClientTarget(PINNED_VSCODE_CLIENT_TARGET);
  const artifact = await downloadArtifact(target, rootDir, { openResponse });
  const installationRoot = join(rootDir.path, "installation");
  mkdirSync(installationRoot, { mode: 0o700 });
  await extractTar(artifact, installationRoot, {
    archiveRoot: target.archiveRoot,
    inspectionPython: exactInspectionPython,
    runCommand
  });
  const editor = validateInstallation(installationRoot);
  return Object.freeze({
    editor: Object.freeze({
      name: "VS Code",
      key: "vscode",
      executable: editor.executable,
      cli: editor.cli,
      sharedDataDir: true
    }),
    root,
    target,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  });
}

export async function downloadPinnedVSCodeClientArtifact(
  rawTarget,
  rootDir,
  { openResponse = openHttpsResponse, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}
) {
  const target = validatePinnedVSCodeClientTarget(rawTarget);
  const verifiedRoot = assertPrivateDirectory(rootDir?.path ?? rootDir);
  if (typeof openResponse !== "function") {
    throw new Error("Pinned VS Code client acquisition requires an HTTPS response provider.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > DOWNLOAD_TIMEOUT_MS) {
    throw new Error(`Pinned VS Code client download timeout must be no larger than ${DOWNLOAD_TIMEOUT_MS} ms.`);
  }
  const wirePath = join(verifiedRoot.path, `.vscode-wire-${randomUUID()}.tmp`);
  const finalPath = join(verifiedRoot.path, target.artifactName);
  const descriptor = openSync(
    wirePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let closed = false;
  let completed = false;
  try {
    let response = await openResponse(target.url, { signal: controller.signal });
    if (target.redirectUrl) {
      assertRedirectResponse(response, target.redirectUrl);
      response = await openResponse(target.redirectUrl, { signal: controller.signal });
    }
    assertArtifactResponse(response, target);
    const digest = createHash("sha256");
    let bytes = 0;
    for await (const rawChunk of response.body) {
      const chunk = Buffer.from(rawChunk);
      bytes += chunk.length;
      if (bytes > target.wireBytes) {
        throw new Error("The pinned VS Code client artifact exceeded its pinned wire size.");
      }
      digest.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const written = writeSync(descriptor, chunk, offset, chunk.length - offset, null);
        if (!Number.isSafeInteger(written) || written <= 0) {
          throw new Error("The pinned VS Code client artifact write made no progress.");
        }
        offset += written;
      }
    }
    if (bytes !== target.wireBytes || digest.digest("hex") !== target.wireSha256) {
      throw new Error("The pinned VS Code client artifact did not match its pinned wire checksum.");
    }
    fsyncSync(descriptor);
    closeSync(descriptor);
    closed = true;
    renameSync(wirePath, finalPath);
    completed = true;
    return Object.freeze({
      path: finalPath,
      canonicalPath: realpathSync(finalPath),
      sha256: target.decodedSha256,
      target
    });
  } finally {
    clearTimeout(timer);
    if (!closed) {
      try {
        closeSync(descriptor);
      } catch {
        // The original acquisition error remains authoritative.
      }
    }
    if (!completed) {
      try {
        unlinkSync(wirePath);
      } catch {
        // Ignore missing temporary file during failed download cleanup.
      }
    }
  }
}

export function validatePinnedVSCodeClientTarget(target) {
  let url;
  let redirectUrl;
  try {
    url = new URL(target?.url);
    redirectUrl = new URL(target?.redirectUrl);
  } catch {
    throw new Error("The pinned VS Code client target is malformed.");
  }
  if (
    !target ||
    typeof target !== "object" ||
    target.identity !== "vscode" ||
    typeof target.artifactName !== "string" ||
    basename(target.artifactName) !== target.artifactName ||
    !/^[A-Za-z0-9._-]+$/u.test(target.artifactName) ||
    target.format !== "tar.gz" ||
    typeof target.archiveRoot !== "string" ||
    !/^[A-Za-z0-9._-]+$/u.test(target.archiveRoot) ||
    !isExactHttpsUrl(url, target.url) ||
    !isExactHttpsUrl(redirectUrl, target.redirectUrl) ||
    url.hostname !== "update.code.visualstudio.com" ||
    redirectUrl.hostname !== "vscode.download.prss.microsoft.com" ||
    !Number.isSafeInteger(target.wireBytes) ||
    target.wireBytes <= 0 ||
    target.decodedBytes !== target.wireBytes ||
    !/^[0-9a-f]{64}$/u.test(target.wireSha256) ||
    target.decodedSha256 !== target.wireSha256 ||
    target.wireContentEncoding !== "identity"
  ) {
    throw new Error("The pinned VS Code client target is malformed.");
  }
  return target;
}

export function validateTarManifest(entries, { archiveRoot, maximumEntries = MAX_ARCHIVE_ENTRIES } = {}) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > maximumEntries) {
    throw new Error("The pinned tar archive has an invalid entry count.");
  }
  const seen = new Set();
  const files = new Set();
  const normalizedRoot = archiveRoot ? `${archiveRoot}/` : undefined;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !["file", "directory"].includes(entry.type) ||
      typeof entry.name !== "string" ||
      Buffer.byteLength(entry.name, "utf8") <= 0 ||
      Buffer.byteLength(entry.name, "utf8") > MAX_ARCHIVE_PATH_BYTES ||
      entry.name.includes("\\") ||
      hasControlCharacters(entry.name)
    ) {
      throw new Error("The pinned tar archive contains an unsafe entry.");
    }
    const name = entry.name.replace(/\/+$/u, "");
    const parts = name.split("/");
    if (
      !name ||
      name.startsWith("/") ||
      parts.some((part) => !part || part === "." || part === "..") ||
      (normalizedRoot && name !== archiveRoot && !name.startsWith(normalizedRoot)) ||
      seen.has(name)
    ) {
      throw new Error("The pinned tar archive contains an unsafe or duplicate path.");
    }
    let ancestor = "";
    for (const part of parts.slice(0, -1)) {
      ancestor = ancestor ? `${ancestor}/${part}` : part;
      if (files.has(ancestor)) {
        throw new Error("The pinned tar archive places an entry below a file.");
      }
    }
    seen.add(name);
    if (entry.type === "file") files.add(name);
  }
  return Object.freeze({ entries: entries.length });
}

export async function extractPinnedVSCodeClientTar(
  artifact,
  destination,
  {
    archiveRoot = artifact?.target?.archiveRoot,
    runCommand = runBoundedEditorCommand,
    inspectionPython = process.env.OPEN_WRANGLER_REMOTE_INSPECTION_PYTHON
  } = {}
) {
  if (!artifact?.path || artifact.target?.format !== "tar.gz") {
    throw new Error("Pinned VS Code client extraction requires a validated tar artifact.");
  }
  const destinationDir = assertPrivateDirectory(destination);
  const listing = await inspectTarManifest(artifact.path, {
    archiveRoot,
    inspectionPython: resolveRemoteInspectionPython(inspectionPython),
    runCommand
  });
  validateTarManifest(listing, { archiveRoot });
  const args = [
    "--extract",
    "--gzip",
    "--file",
    artifact.path,
    "--directory",
    destinationDir.path,
    "--no-same-owner",
    "--no-same-permissions",
    "--delay-directory-restore",
    "--numeric-owner"
  ];
  if (archiveRoot) args.push("--strip-components=1");
  await runCommand(
    {
      executable: "/usr/bin/tar",
      args,
      environment: createEditorAcceptanceEnvironment(),
      label: `Pinned ${artifact.target.identity} extraction`
    },
    { timeoutMs: COMMAND_TIMEOUT_MS, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
  );
  return destinationDir;
}

export function validatePinnedVSCodeClientInstallation(clientRoot) {
  const client = assertPrivateDirectory(clientRoot);
  const product = readBoundedJson(
    join(client.path, "resources", "app", "product.json"),
    2 * 1024 * 1024,
    client.canonicalPath
  );
  const packageJson = readBoundedJson(
    join(client.path, "resources", "app", "package.json"),
    2 * 1024 * 1024,
    client.canonicalPath
  );
  if (
    product?.nameLong !== "Visual Studio Code" ||
    product?.nameShort !== "Code" ||
    product?.applicationName !== "code" ||
    product?.version !== PINNED_VSCODE_VERSION ||
    product?.commit !== PINNED_VSCODE_COMMIT ||
    product?.quality !== "stable"
  ) {
    throw new Error("The pinned VS Code product identity drifted.");
  }
  if (packageJson.name !== "Code" || packageJson.version !== PINNED_VSCODE_VERSION) {
    throw new Error("The pinned VS Code client package identity drifted.");
  }
  const licenseHash = createHash("sha256")
    .update(
      readBoundedRegularFile(join(client.path, "resources", "app", "LICENSE.rtf"), 2 * 1024 * 1024, {
        containedBy: client.canonicalPath,
        label: "Pinned VS Code runtime or license"
      })
    )
    .digest("hex");
  if (licenseHash !== PINNED_VSCODE_CLIENT_LICENSE_SHA256) {
    throw new Error("The pinned VS Code client license checksum drifted.");
  }
  return Object.freeze({
    executable: assertContainedRegularFile(client.canonicalPath, join(client.path, "code")),
    cli: assertContainedRegularFile(client.canonicalPath, join(client.path, "bin", "code")),
    installationRoot: client.path,
    version: PINNED_VSCODE_VERSION,
    commit: PINNED_VSCODE_COMMIT
  });
}

export function resolveRemoteInspectionPython(value = process.env.OPEN_WRANGLER_REMOTE_INSPECTION_PYTHON) {
  if (typeof value !== "string" || !isAbsolute(value) || /[\0\r\n]/u.test(value)) {
    throw new Error(
      "OW_REMOTE_INSPECTION_PYTHON_PREREQUISITE: set OPEN_WRANGLER_REMOTE_INSPECTION_PYTHON to one prepared absolute interpreter."
    );
  }
  try {
    if (!statSync(value).isFile()) throw new Error("not a file");
    accessSync(value, constants.X_OK);
  } catch {
    throw new Error(
      "OW_REMOTE_INSPECTION_PYTHON_PREREQUISITE: OPEN_WRANGLER_REMOTE_INSPECTION_PYTHON must identify one executable file."
    );
  }
  return value;
}

async function inspectTarManifest(tarPath, { archiveRoot, inspectionPython, runCommand }) {
  const script = [
    "import json,sys,tarfile",
    "p=sys.argv[1]",
    "with tarfile.open(p,'r:gz') as t:",
    " m=t.getmembers()",
    " if len(m)>5000: raise SystemExit(43)",
    " for x in m:",
    "  k='directory' if x.isdir() else 'file' if x.isfile() else 'forbidden'",
    "  print(json.dumps({'name':x.name,'type':k},ensure_ascii=True,separators=(',',':')))"
  ].join("\n");
  const result = await runCommand(
    {
      executable: inspectionPython,
      args: ["-I", "-c", script, tarPath],
      environment: createEditorAcceptanceEnvironment(),
      label: "Pinned VS Code client tar inspection"
    },
    { timeoutMs: COMMAND_TIMEOUT_MS, maxOutputBytes: 1024 * 1024 }
  );
  const entries = result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  validateTarManifest(entries, { archiveRoot });
  return entries;
}

function openHttpsResponse(url, { signal }) {
  return new Promise((resolveResponse, reject) => {
    const request = httpsRequest(
      url,
      {
        headers: {
          "Accept-Encoding": "identity",
          "User-Agent": `OpenWrangler-Installed-Performance/${PINNED_VSCODE_VERSION}`
        },
        method: "GET",
        signal
      },
      (response) => resolveResponse({ statusCode: response.statusCode, headers: response.headers, body: response })
    );
    request.once("error", reject);
    request.end();
  });
}

function assertRedirectResponse(response, expectedLocation) {
  if (
    !response ||
    ![301, 302, 303, 307, 308].includes(response.statusCode) ||
    headerValue(response.headers, "location") !== expectedLocation
  ) {
    throw new Error("The pinned VS Code client redirect target drifted.");
  }
  response.body?.resume?.();
}

function assertArtifactResponse(response, target) {
  const contentLength = headerValue(response?.headers, "content-length");
  const contentEncoding = headerValue(response?.headers, "content-encoding") ?? "identity";
  if (
    response?.statusCode !== 200 ||
    !response.body ||
    contentLength !== String(target.wireBytes) ||
    contentEncoding.toLowerCase() !== target.wireContentEncoding
  ) {
    throw new Error("The pinned VS Code client endpoint returned an unexpected response.");
  }
}

function headerValue(headers, name) {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined;
  return value;
}

function hasControlCharacters(value) {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint <= 0x1f || codePoint === 0x7f) return true;
  }
  return false;
}

function isExactHttpsUrl(url, raw) {
  return (
    url.href === raw &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    !raw.includes("\\")
  );
}

function readBoundedJson(filePath, maximumBytes, containedBy) {
  return JSON.parse(
    readBoundedRegularFile(filePath, maximumBytes, {
      containedBy,
      label: "Pinned VS Code metadata"
    }).toString("utf8")
  );
}

function assertPrivateDirectory(dirPath, containedBy) {
  if (typeof dirPath !== "string" || !isAbsolute(dirPath)) {
    throw new Error("Pinned VS Code client acquisition requires an absolute private directory.");
  }
  const resolved = resolve(dirPath);
  const metadata = lstatSync(resolved, { bigint: true });
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (process.platform !== "win32" && (metadata.mode & 0o777n) !== 0o700n)
  ) {
    throw new Error("Pinned VS Code client acquisition requires a real mode-0700 private directory.");
  }
  const canonicalPath = realpathSync(resolved);
  if (containedBy) assertContainedPath(containedBy, canonicalPath);
  return Object.freeze({ path: resolved, canonicalPath });
}

function assertContainedRegularFile(root, filePath) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("The pinned VS Code installation is incomplete.");
    }
  } finally {
    closeSync(fd);
  }
  assertContainedPath(root, realpathSync(filePath));
  return filePath;
}

function assertContainedPath(root, candidate) {
  const relation = relative(root, candidate);
  if (!relation || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new Error("Pinned VS Code client acquisition escaped its private root.");
  }
}
