import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createVSIX } from "@vscode/vsce";
import { inspectReleaseMetadata } from "./release-metadata.mjs";
import { canonicalizeVsixArchive } from "./reproducible-vsix.mjs";
import { inspectVsixArchive } from "./vsix-archive.mjs";
import { inspectVsixPreReleaseMetadata } from "./vsix-contents.mjs";

const root = resolve(import.meta.dirname, "..");

export function parsePackageVsixArgs(argv, cwd = root) {
  let outPath;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--out" || arg === "-o") {
      const value = argv[++index];
      if (!value) throw new Error(`${arg} requires an output path.`);
      outPath = resolve(cwd, value);
      continue;
    }
    throw new Error(`Unknown package-vsix option: ${arg}`);
  }
  return { outPath };
}

export async function packageVsix({ cwd = root, outPath, createVsix = createVSIX } = {}) {
  const packageJson = readFileSync(join(cwd, "package.json"), "utf8");
  const metadata = inspectReleaseMetadata({ packageJson });
  if (metadata.problems.length > 0 || metadata.version === undefined || metadata.prerelease === undefined) {
    throw new Error(`Cannot package invalid release metadata:\n- ${metadata.problems.join("\n- ")}`);
  }

  const destination = outPath ?? resolve(cwd, `openwrangler-${metadata.version}.vsix`);
  const stagingDir = mkdtempSync(join(tmpdir(), "openwrangler-package-"));
  const rawPath = join(stagingDir, "raw.vsix");
  const tempDest = join(dirname(destination), `.${basename(destination)}.${process.pid}.tmp`);

  try {
    await createVsix({
      cwd,
      packagePath: rawPath,
      preRelease: metadata.prerelease,
      dependencies: false,
      allowUnusedFilesPattern: false
    });
    const rawBytes = readFileSync(rawPath);
    const canonical = await canonicalizeVsixArchive(rawBytes);
    const archive = await inspectVsixArchive(canonical.bytes);
    const preReleaseProblems = inspectVsixPreReleaseMetadata(archive.packagedPackageJson, archive.vsixManifest);
    if (preReleaseProblems.length > 0) {
      throw new Error(`Packaged VSIX failed pre-release metadata checks: ${preReleaseProblems.join(" ")}`);
    }
    writeFileSync(tempDest, canonical.bytes);
    renameSync(tempDest, destination);
    return Object.freeze({
      outputPath: destination,
      version: metadata.version,
      prerelease: metadata.prerelease,
      sha256: canonical.receipt.canonicalSha256,
      bytes: canonical.bytes.length,
      entries: archive.archiveEntries.length
    });
  } catch (error) {
    rmSync(tempDest, { force: true });
    throw error;
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function main() {
  const { outPath } = parsePackageVsixArgs(process.argv.slice(2));
  const result = await packageVsix({ outPath });
  console.log(
    `Packaged ${basename(result.outputPath)} v${result.version} (${result.prerelease ? "preview" : "stable"}, ${result.entries} entries, ${result.bytes} bytes, sha256=${result.sha256}).`
  );
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
