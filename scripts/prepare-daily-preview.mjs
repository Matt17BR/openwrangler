import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dailyPreviewVersionFromDate } from "./release-metadata.mjs";

const root = resolve(import.meta.dirname, "..");

function currentUtcDate() {
  const now = new Date();
  const y = String(now.getUTCFullYear());
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

export function prepareDailyPreview({ cwd = root, date = currentUtcDate() } = {}) {
  const packageJsonPath = join(cwd, "package.json");
  const versionPyPath = join(cwd, "python", "openwrangler_runtime", "version.py");
  const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const previewVersion = dailyPreviewVersionFromDate(date, manifest.version);
  if (previewVersion === undefined) {
    throw new Error(
      `Cannot compute daily preview version from stable version ${String(manifest.version)} and date ${String(date)}.`
    );
  }
  const updatedManifest = { ...manifest, version: previewVersion, preview: true };
  writeFileSync(packageJsonPath, `${JSON.stringify(updatedManifest, null, 2)}\n`, "utf8");
  writeFileSync(versionPyPath, `__version__ = "${previewVersion}"\n`, "utf8");
  return Object.freeze({
    version: previewVersion,
    releaseTag: `v${previewVersion}`,
    previewDate: date
  });
}

function main() {
  const date = process.env.PREVIEW_DATE || currentUtcDate();
  const result = prepareDailyPreview({ date });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version=${result.version}\nrelease_tag=${result.releaseTag}\npreview_date=${result.previewDate}\n`,
      "utf8"
    );
  }
  console.log(`Prepared daily preview ${result.releaseTag} (${result.previewDate}).`);
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
