import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { request as httpsRequest } from "node:https";
import { arch as hostArchitecture, platform as hostPlatform } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createEditorAcceptanceEnvironment, runBoundedEditorCommand } from "./editor-acceptance.mjs";

export const PINNED_CURSOR_VERSION = "3.13.10";
// Cursor 3.13.10's product.json commit (ac1f0) genuinely differs from its CDN path hash (ac1f7); verified by RC v2.7.0.
export const PINNED_CURSOR_PRODUCT_COMMIT = "4f02290ccd9304f0e6bf8ee85f6e9106f02ac1f0";
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const EXTRACTION_TIMEOUT_MS = 5 * 60_000;
const COMMAND_OUTPUT_LIMIT_BYTES = 16 * 1024;
const WINDOWS_AUTHENTICODE_TIMEOUT_MS = 2 * 60_000;
const CURSOR_MACOS_TEAM_IDENTIFIER = "VDXQ22DGB9";
const CURSOR_WINDOWS_SIGNER_NAME = "Anysphere, Inc.";
const CURSOR_WINDOWS_SIGNER_CERTIFICATE_SHA256 = "A64BA881C8D4EEAA0E9556856B750CB3C658E0C9765BABFDCEAB3A2797B905AB";

export const PINNED_CURSOR_TARGETS = Object.freeze({
  "darwin-universal": Object.freeze({
    architecture: "universal",
    artifactName: "Cursor-darwin-universal.dmg",
    bytes: 430_139_751,
    format: "dmg",
    platform: "darwin",
    productCommit: PINNED_CURSOR_PRODUCT_COMMIT,
    sha256: "42b1edea8912eb0b2fc686ea89a4a0047aaaf43da4f7d8eb34a4bafa35d477b1",
    url: "https://downloads.cursor.com/production/4f02290ccd9304f0e6bf8ee85f6e9106f02ac1f7/darwin/universal/Cursor-darwin-universal.dmg",
    version: PINNED_CURSOR_VERSION
  }),
  "linux-x64": Object.freeze({
    architecture: "x64",
    artifactName: "cursor_3.13.10_amd64.deb",
    bytes: 209_277_476,
    format: "deb",
    platform: "linux",
    productCommit: PINNED_CURSOR_PRODUCT_COMMIT,
    sha256: "8a5b734be3bccc3de6daf96c536daa644c715e5fe3e5eaf21721538072ea104c",
    url: "https://downloads.cursor.com/production/4f02290ccd9304f0e6bf8ee85f6e9106f02ac1f7/linux/x64/deb/amd64/deb/cursor_3.13.10_amd64.deb",
    version: PINNED_CURSOR_VERSION
  }),
  "win32-x64": Object.freeze({
    architecture: "x64",
    artifactName: "CursorUserSetup-x64-3.13.10.exe",
    bytes: 199_233_712,
    format: "inno",
    platform: "win32",
    productCommit: PINNED_CURSOR_PRODUCT_COMMIT,
    sha256: "2f99ebb41bcce62cd6c8e4611e56a613b9abaf2399a8ce02e7925798e0f64522",
    url: "https://downloads.cursor.com/production/4f02290ccd9304f0e6bf8ee85f6e9106f02ac1f7/win32/x64/user-setup/CursorUserSetup-x64-3.13.10.exe",
    version: PINNED_CURSOR_VERSION
  })
});

export function resolvePinnedCursorTarget(platform = hostPlatform(), architecture = hostArchitecture()) {
  const key =
    platform === "darwin" && (architecture === "arm64" || architecture === "x64")
      ? "darwin-universal"
      : platform === "linux" && architecture === "x64"
        ? "linux-x64"
        : platform === "win32" && architecture === "x64"
          ? "win32-x64"
          : undefined;
  if (!key) {
    throw new Error(
      `Pinned Cursor acceptance does not support ${JSON.stringify(platform)} ${JSON.stringify(architecture)}.`
    );
  }
  return validatePinnedCursorTarget(PINNED_CURSOR_TARGETS[key]);
}

export function validatePinnedCursorTarget(target) {
  let url;
  try {
    url = new URL(target?.url);
  } catch {
    throw new Error("The pinned Cursor acquisition target is malformed.");
  }
  const validPlatformFormat =
    (target.platform === "darwin" && target.architecture === "universal" && target.format === "dmg") ||
    (target.platform === "linux" && target.architecture === "x64" && target.format === "deb") ||
    (target.platform === "win32" && target.architecture === "x64" && target.format === "inno");
  if (
    !target ||
    typeof target !== "object" ||
    typeof target.url !== "string" ||
    url.href !== target.url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hostname !== "downloads.cursor.com" ||
    url.search ||
    url.hash ||
    typeof target.artifactName !== "string" ||
    basename(target.artifactName) !== target.artifactName ||
    !/^[A-Za-z0-9._-]+$/u.test(target.artifactName) ||
    !Number.isSafeInteger(target.bytes) ||
    target.bytes <= 0 ||
    typeof target.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(target.sha256) ||
    target.version !== PINNED_CURSOR_VERSION ||
    target.productCommit !== PINNED_CURSOR_PRODUCT_COMMIT ||
    !validPlatformFormat
  ) {
    throw new Error("The pinned Cursor acquisition target is malformed.");
  }
  return target;
}

export async function acquirePinnedCursor(
  parent,
  {
    platform = hostPlatform(),
    architecture = hostArchitecture(),
    openResponse = openPinnedCursorResponse,
    extractTarget = extractPinnedCursorTarget
  } = {}
) {
  const target = resolvePinnedCursorTarget(platform, architecture);
  const parentRoot = assertPrivateDirectory(parent);
  const root = join(parentRoot.path, `cursor-${randomUUID()}`);
  mkdirSync(root, { mode: 0o700 });
  const rootDir = assertPrivateDirectory(root, parentRoot.canonicalPath);
  const artifact = await downloadPinnedCursorArtifact(target, rootDir, { openResponse });
  const extracted = await extractTarget(target, artifact, rootDir);
  assertPrivateDirectory(extracted.installationRoot, rootDir.canonicalPath);
  let editor;
  try {
    editor = validatePinnedCursorInstallation(target, extracted.installationRoot);
  } catch (error) {
    try {
      await extracted.cleanup?.();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "The pinned Cursor installation was invalid and its private installation could not be removed."
      );
    }
    throw error;
  }
  return Object.freeze({
    editor: Object.freeze({
      name: "Cursor",
      key: "cursor",
      executable: editor.executable,
      cli: editor.cli,
      sharedDataDir: false
    }),
    root,
    target,
    cleanup: extracted.cleanup ?? (async () => undefined)
  });
}

export async function downloadPinnedCursorArtifact(
  rawTarget,
  rootDir,
  { openResponse = openPinnedCursorResponse, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}
) {
  const target = validatePinnedCursorTarget(rawTarget);
  const verifiedRoot = assertPrivateDirectory(rootDir?.path ?? rootDir);
  if (typeof openResponse !== "function") {
    throw new Error("Pinned Cursor acquisition requires an HTTPS response provider.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > DOWNLOAD_TIMEOUT_MS) {
    throw new Error(`Pinned Cursor download timeout must be no larger than ${DOWNLOAD_TIMEOUT_MS} ms.`);
  }

  const temporaryPath = join(verifiedRoot.path, `.cursor-download-${randomUUID()}.tmp`);
  const finalPath = join(verifiedRoot.path, target.artifactName);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const descriptor = openSync(temporaryPath, flags, 0o600);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let closed = false;
  let completed = false;
  try {
    const response = await openResponse(target.url, { signal: controller.signal, version: target.version });
    try {
      if (response?.statusCode !== 200 || !response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
        throw new Error("The pinned Cursor artifact endpoint did not return a successful response body.");
      }
      const contentLength = singleHeaderValue(response.headers, "content-length");
      if (contentLength !== undefined && contentLength !== String(target.bytes)) {
        throw new Error("The pinned Cursor artifact endpoint returned an unexpected content length.");
      }
    } catch (error) {
      response?.body?.destroy?.();
      throw error;
    }

    const digest = createHash("sha256");
    let bytes = 0;
    for await (const rawChunk of response.body) {
      const chunk = Buffer.from(rawChunk);
      bytes += chunk.length;
      if (bytes > target.bytes) {
        throw new Error("The pinned Cursor artifact exceeded its pinned byte size.");
      }
      digest.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const written = writeSync(descriptor, chunk, offset, chunk.length - offset, null);
        if (!Number.isSafeInteger(written) || written <= 0) {
          throw new Error("The pinned Cursor artifact write made no progress.");
        }
        offset += written;
      }
    }
    if (bytes !== target.bytes || digest.digest("hex") !== target.sha256) {
      throw new Error("The pinned Cursor artifact did not match its pinned size and SHA-256 checksum.");
    }
    fsyncSync(descriptor);
    closeSync(descriptor);
    closed = true;
    renameSync(temporaryPath, finalPath);
    completed = true;
    return Object.freeze({ path: finalPath, canonicalPath: realpathSync(finalPath), sha256: target.sha256 });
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
        unlinkSync(temporaryPath);
      } catch {
        // Ignore missing temporary file during failed download cleanup.
      }
    }
  }
}

export async function extractPinnedCursorTarget(
  target,
  artifact,
  rootDir,
  { environment = createEditorAcceptanceEnvironment(), runCommand = runBoundedEditorCommand } = {}
) {
  const verifiedRoot = assertPrivateDirectory(rootDir?.path ?? rootDir);
  if (!artifact?.path || typeof runCommand !== "function") {
    throw new Error("Pinned Cursor extraction requires a downloaded artifact and command runner.");
  }
  const installationRoot = join(verifiedRoot.path, "installation");
  mkdirSync(installationRoot, { mode: 0o700 });
  if (target.platform === "darwin") {
    return extractDarwinTarget(artifact, verifiedRoot, installationRoot, { environment, runCommand });
  }
  if (target.platform === "linux") {
    return extractLinuxTarget(artifact, verifiedRoot, installationRoot, { environment, runCommand });
  }
  return extractWindowsTarget(artifact, verifiedRoot, installationRoot, { environment, runCommand });
}

export function validatePinnedCursorInstallation(rawTarget, installationRoot) {
  const target = validatePinnedCursorTarget(rawTarget);
  const rootDir = assertPrivateDirectory(installationRoot);
  const appRoot =
    target.platform === "darwin"
      ? join(rootDir.path, "Cursor.app", "Contents", "Resources", "app")
      : join(rootDir.path, "resources", "app");
  const executable =
    target.platform === "darwin"
      ? join(rootDir.path, "Cursor.app", "Contents", "MacOS", "Cursor")
      : target.platform === "linux"
        ? join(rootDir.path, "cursor")
        : join(rootDir.path, "Cursor.exe");
  const cli =
    target.platform === "darwin"
      ? join(appRoot, "bin", "cursor")
      : target.platform === "linux"
        ? join(rootDir.path, "bin", "cursor")
        : join(appRoot, "bin", "cursor.cmd");
  const packageJson = readBoundedJson(join(appRoot, "package.json"), 2 * 1024 * 1024, rootDir.canonicalPath);
  const productJson = readBoundedJson(join(appRoot, "product.json"), 2 * 1024 * 1024, rootDir.canonicalPath);
  if (
    packageJson.name !== "Cursor" ||
    packageJson.version !== target.version ||
    productJson.nameLong !== "Cursor" ||
    productJson.nameShort !== "Cursor" ||
    productJson.applicationName !== "cursor" ||
    productJson.version !== target.version ||
    productJson.commit !== target.productCommit ||
    productJson.quality !== "stable"
  ) {
    throw new Error("The extracted Cursor product identity does not match the pinned acceptance target.");
  }
  assertContainedRegularFile(rootDir.canonicalPath, executable);
  assertContainedRegularFile(rootDir.canonicalPath, cli);
  return Object.freeze({ executable, cli, installationRoot: rootDir.path });
}

async function extractLinuxTarget(artifact, rootDir, installationRoot, { environment, runCommand }) {
  await runCommand(
    {
      executable: "/usr/bin/dpkg-deb",
      args: ["--extract", artifact.path, installationRoot],
      environment,
      label: "Pinned Cursor Debian package extraction"
    },
    { timeoutMs: EXTRACTION_TIMEOUT_MS, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
  );
  const applicationRoot = join(installationRoot, "usr", "share", "cursor");
  const metadata = lstatSync(applicationRoot);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("The pinned Cursor Debian package did not contain a regular application directory.");
  }
  chmodSync(applicationRoot, 0o700);
  assertPrivateDirectory(applicationRoot, rootDir.canonicalPath);
  return { installationRoot: applicationRoot };
}

async function extractDarwinTarget(artifact, rootDir, installationRoot, { environment, runCommand }) {
  const mountPoint = join(rootDir.path, "mount");
  mkdirSync(mountPoint, { mode: 0o700 });
  let attached = false;
  let primaryError;
  try {
    await runCommand(
      {
        executable: "/usr/bin/hdiutil",
        args: ["attach", artifact.path, "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mountPoint, "-quiet"],
        environment,
        label: "Pinned Cursor DMG attachment"
      },
      { timeoutMs: EXTRACTION_TIMEOUT_MS, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
    );
    attached = true;
    const sourceApp = join(mountPoint, "Cursor.app");
    const sourceMetadata = lstatSync(sourceApp);
    if (!sourceMetadata.isDirectory() || sourceMetadata.isSymbolicLink()) {
      throw new Error("The pinned Cursor DMG did not contain a regular Cursor.app bundle.");
    }
    const targetApp = join(installationRoot, "Cursor.app");
    await runCommand(
      {
        executable: "/usr/bin/ditto",
        args: ["--rsrc", "--extattr", sourceApp, targetApp],
        environment,
        label: "Pinned Cursor application extraction"
      },
      { timeoutMs: EXTRACTION_TIMEOUT_MS, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
    );
    await runCommand(
      {
        executable: "/usr/bin/codesign",
        args: ["--verify", "--deep", "--strict", targetApp],
        environment,
        label: "Pinned Cursor code-signature verification"
      },
      { timeoutMs: 60_000, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
    );
    const signature = await runCommand(
      {
        executable: "/usr/bin/codesign",
        args: ["--display", "--verbose=4", targetApp],
        environment,
        label: "Pinned Cursor signing-team inspection"
      },
      { timeoutMs: 60_000, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
    );
    if (
      !new RegExp(`^TeamIdentifier=${CURSOR_MACOS_TEAM_IDENTIFIER}$`, "mu").test(
        `${signature.stdout}\n${signature.stderr}`
      )
    ) {
      throw new Error("The pinned Cursor application did not retain its expected Apple signing team.");
    }
  } catch (error) {
    primaryError = error;
  }
  let detachError;
  if (attached) {
    try {
      await runCommand(
        {
          executable: "/usr/bin/hdiutil",
          args: ["detach", mountPoint, "-force", "-quiet"],
          environment,
          label: "Pinned Cursor DMG detachment"
        },
        { timeoutMs: 60_000, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
      );
    } catch (error) {
      detachError = error;
    }
  }
  if (primaryError && detachError) {
    throw new AggregateError(
      [primaryError, detachError],
      "Pinned Cursor extraction failed and its DMG did not detach."
    );
  }
  if (primaryError) throw primaryError;
  if (detachError) throw detachError;
  return { installationRoot };
}

async function extractWindowsTarget(artifact, rootDir, installationRoot, { environment, runCommand }) {
  const systemRoot = environment.SYSTEMROOT;
  if (!systemRoot) throw new Error("Pinned Cursor Windows acquisition requires SYSTEMROOT.");
  const encodedArtifactPath = Buffer.from(artifact.path, "utf16le").toString("base64");
  const authenticodeScript = [
    "$ErrorActionPreference = 'Stop'",
    `$literalPath = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedArtifactPath}'))`,
    "$sig = Get-AuthenticodeSignature -LiteralPath $literalPath",
    "if ($sig.Status -ne 'Valid' -or $null -eq $sig.SignerCertificate) { exit 42 }",
    "$cert = $sig.SignerCertificate",
    "$simpleName = $cert.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)",
    "$sha256 = [System.Security.Cryptography.SHA256]::Create()",
    "try { $leafSha256 = [BitConverter]::ToString($sha256.ComputeHash($cert.RawData)).Replace('-', '') } finally { $sha256.Dispose() }",
    `if ($simpleName -cne '${CURSOR_WINDOWS_SIGNER_NAME}') { exit 43 }`,
    `if ($leafSha256 -cne '${CURSOR_WINDOWS_SIGNER_CERTIFICATE_SHA256}') { exit 44 }`
  ].join("\n");
  await runCommand(
    {
      executable: join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(authenticodeScript, "utf16le").toString("base64")
      ],
      environment,
      label: "Pinned Cursor Authenticode verification"
    },
    { timeoutMs: WINDOWS_AUTHENTICODE_TIMEOUT_MS, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
  );
  await runCommand(
    {
      executable: artifact.path,
      args: [
        "/VERYSILENT",
        "/SUPPRESSMSGBOXES",
        "/NORESTART",
        "/NOICONS",
        "/CURRENTUSER",
        "/TASKS=",
        "/SP-",
        `/DIR=${installationRoot}`
      ],
      environment,
      label: "Pinned Cursor private installation"
    },
    { timeoutMs: EXTRACTION_TIMEOUT_MS, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
  );
  const uninstaller = join(installationRoot, "unins000.exe");
  assertContainedRegularFile(rootDir.canonicalPath, uninstaller);
  return {
    installationRoot,
    cleanup: async () => {
      await runCommand(
        {
          executable: uninstaller,
          args: ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"],
          environment,
          label: "Pinned Cursor private uninstallation"
        },
        { timeoutMs: EXTRACTION_TIMEOUT_MS, maxOutputBytes: COMMAND_OUTPUT_LIMIT_BYTES }
      );
    }
  };
}

function openPinnedCursorResponse(url, { signal, version }) {
  return new Promise((resolveResponse, reject) => {
    const request = httpsRequest(
      url,
      {
        headers: {
          "Accept-Encoding": "identity",
          "User-Agent": `OpenWrangler-Cursor-Acceptance/${version}`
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

function singleHeaderValue(headers, name) {
  if (headers === undefined) return undefined;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error("The pinned Cursor artifact endpoint returned malformed headers.");
  }
  const matches = Object.entries(headers).filter(([header]) => header.toLowerCase() === name.toLowerCase());
  if (matches.length === 0) return undefined;
  if (matches.length !== 1 || typeof matches[0][1] !== "string") {
    throw new Error("The pinned Cursor artifact endpoint returned an ambiguous content length.");
  }
  return matches[0][1];
}

function readBoundedJson(filePath, maximumBytes, containedBy) {
  const canonicalPath = realpathSync(filePath);
  if (containedBy !== undefined) assertContainedPath(realpathSync(containedBy), canonicalPath);
  const fd = openSync(canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size <= 0 || metadata.size > maximumBytes) {
      throw new Error("Extracted Cursor metadata is not one bounded regular file.");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function assertPrivateDirectory(dirPath, containedBy) {
  if (typeof dirPath !== "string" || !isAbsolute(dirPath)) {
    throw new Error("Pinned Cursor acquisition requires an absolute private directory.");
  }
  const resolved = resolve(dirPath);
  const metadata = lstatSync(resolved, { bigint: true });
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (process.platform !== "win32" && (metadata.mode & 0o777n) !== 0o700n)
  ) {
    throw new Error("Pinned Cursor acquisition requires a real mode-0700 private directory.");
  }
  const canonicalPath = realpathSync(resolved);
  if (containedBy) assertContainedPath(containedBy, canonicalPath);
  return Object.freeze({ path: resolved, canonicalPath });
}

function assertContainedRegularFile(root, filePath) {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("The extracted Cursor installation is incomplete.");
    }
  } finally {
    closeSync(fd);
  }
  assertContainedPath(root, realpathSync(filePath));
}

function assertContainedPath(root, candidate) {
  const relation = relative(root, candidate);
  if (!relation || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new Error("Pinned Cursor acquisition escaped its private root.");
  }
}
