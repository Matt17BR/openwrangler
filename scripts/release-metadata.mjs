import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DuplicateJsonKeyError, parseStrictJson } from "./strict-json.mjs";

export const NUMERIC_RELEASE_VERSION = /^(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)$/u;
export const MAIN_RELEASE_BRANCH = "main";
const DAILY_PREVIEW_VERSION =
  /^(?:[2-9]|[1-9]\d+)\.(?:0|[1-9]\d*)\.(?<year>[2-9]\d{3})(?<month>0[1-9]|1[0-2])(?<day>0[1-9]|[12]\d|3[01])$/u;

export function dailyPreviewDateFromVersion(version) {
  const match = typeof version === "string" ? DAILY_PREVIEW_VERSION.exec(version) : null;
  if (match === null) return undefined;
  const year = Number(match.groups?.year);
  const month = Number(match.groups?.month);
  const day = Number(match.groups?.day);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return undefined;
  }
  return `${match.groups.year}${match.groups.month}${match.groups.day}`;
}

function numericVersionParts(version) {
  const match = typeof version === "string" ? NUMERIC_RELEASE_VERSION.exec(version) : null;
  if (match === null) return undefined;
  return Object.freeze([
    BigInt(match.groups?.major ?? ""),
    BigInt(match.groups?.minor ?? ""),
    BigInt(match.groups?.patch ?? "")
  ]);
}

function compareNumericVersionParts(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] < right[index]) return -1;
    if (left[index] > right[index]) return 1;
  }
  return 0;
}

export function isDailyPreviewVersion(version) {
  return dailyPreviewDateFromVersion(version) !== undefined;
}

export function classifyNumericReleaseVersion(version) {
  const parts = numericVersionParts(version);
  if (parts === undefined) return undefined;
  const [major, minor] = parts;
  const isLegacyPreview = (major === 0n && minor % 2n === 1n) || (major === 1n && minor === 99n);
  return Object.freeze({
    channel: isLegacyPreview || isDailyPreviewVersion(version) ? "preview" : "stable",
    version
  });
}

export function dailyPreviewVersionFromDate(date, stableVersion) {
  if (typeof date !== "string" || !/^\d{8}$/u.test(date)) return undefined;
  const classification = classifyNumericReleaseVersion(stableVersion);
  const stableParts = numericVersionParts(stableVersion);
  if (classification?.channel !== "stable" || stableParts === undefined || stableParts[0] < 2n) {
    return undefined;
  }
  const version = `${stableParts[0]}.${stableParts[1]}.${date}`;
  const previewParts = numericVersionParts(version);
  return dailyPreviewDateFromVersion(version) === date &&
    previewParts !== undefined &&
    compareNumericVersionParts(previewParts, stableParts) > 0
    ? version
    : undefined;
}

export function inspectReleaseMetadata({ releaseTag, packageJson }) {
  const problems = [];
  let manifest;
  try {
    manifest = parseStrictJson(packageJson);
  } catch (error) {
    problems.push(
      error instanceof DuplicateJsonKeyError
        ? "package.json must not contain duplicate object keys."
        : "package.json must contain valid bounded JSON."
    );
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    if (manifest !== undefined) problems.push("package.json must contain a JSON object.");
    return { problems, prerelease: undefined, version: undefined };
  }

  const version = typeof manifest.version === "string" ? manifest.version : undefined;
  const classification = classifyNumericReleaseVersion(version);
  if (classification === undefined) {
    problems.push(
      `Release versions must use Marketplace-compatible major.minor.patch numbers; received ${String(manifest.version)}.`
    );
  }
  if (typeof manifest.preview !== "boolean") {
    problems.push('package.json "preview" must be an explicit boolean for every release.');
  }
  if (classification !== undefined && typeof manifest.preview === "boolean") {
    const isPreview = classification.channel === "preview";
    if (manifest.preview !== isPreview) {
      problems.push(
        isPreview
          ? `Preview-channel version ${version} requires package.json "preview" to be true.`
          : `Stable version ${version} requires package.json "preview" to be false.`
      );
    }
  }
  if (version !== undefined && releaseTag !== undefined && releaseTag !== `v${version}`) {
    problems.push(`Release tag ${String(releaseTag)} does not match package version v${version}.`);
  }

  return {
    problems,
    prerelease: typeof manifest.preview === "boolean" ? manifest.preview : undefined,
    version
  };
}

function runCli() {
  const mode = process.argv[2];
  if (process.argv.length > 3 || (mode !== undefined && mode !== "--preview-only" && mode !== "--stable-only")) {
    throw new Error("Usage: node scripts/release-metadata.mjs [--preview-only|--stable-only]");
  }
  const root = resolve(import.meta.dirname, "..");
  const result = inspectReleaseMetadata({
    releaseTag: process.env.RELEASE_TAG || undefined,
    packageJson: readFileSync(resolve(root, "package.json"), "utf8")
  });
  if (mode === "--preview-only" && result.prerelease === false) {
    result.problems.push("Expected a preview release (preview: true).");
  }
  if (mode === "--stable-only" && result.prerelease === true) {
    result.problems.push("Expected a stable release (preview: false).");
  }
  if (result.problems.length > 0 || result.version === undefined || result.prerelease === undefined) {
    throw new Error(`Release metadata validation failed:\n- ${result.problems.join("\n- ")}`);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `version=${result.version}\nprerelease=${String(result.prerelease)}\n`,
      "utf8"
    );
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runCli();
}
