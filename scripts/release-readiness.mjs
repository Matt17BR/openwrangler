import { inspectNativeRSupportDisclosure, inspectPrimaryParityMatrix } from "./release-documents.mjs";
import { classifyNumericReleaseVersion, NUMERIC_RELEASE_VERSION } from "./release-metadata.mjs";

const PRIMARY_PARITY_SCOPE = Object.freeze([
  ["File entry points; Windows Polars JSONL excludes glob paths", "Yes", "Yes"],
  ["Notebook variable viewer and toolbar", "Yes", "Yes"],
  ["Inline notebook renderer and full-view expansion", "Yes", "Yes"],
  ["Virtual grid, column sizing, navigation", "Yes", "Yes"],
  ["Dataset summary and quick insights", "Yes", "Yes"],
  ["Basic and advanced viewing filters", "Yes", "Yes"],
  ["Multi-column viewing sorts", "Yes", "Yes"],
  ["Editing mode and operation catalog", "Yes", "Yes"],
  ["Draft preview and data diff", "Yes", "Yes"],
  ["Cleaning-step history, edit, discard, undo", "Yes", "Yes"],
  ["Generated code preview", "Yes", "Yes"],
  ["Sort/filter cleaning steps", "Yes", "Yes"],
  ["Select/drop/rename/clone/cast/formula/length", "Yes", "Yes"],
  ["Drop missing/duplicate rows", "Yes", "Yes"],
  ["Mark duplicate groups", "Yes", "Yes"],
  ["Fill missing values", "Yes", "Yes"],
  ["One-hot and multi-label binarization", "Yes", "Yes"],
  ["Find/replace/strip/split/case transforms", "Yes", "Yes"],
  ["Scale/rank/round/floor/ceiling/datetime format", "Yes", "Yes"],
  ["Group and aggregate", "Yes", "Yes"],
  ["Custom engine-native code", "Yes", "Yes"],
  ["String/datetime/new-column by example", "Yes", "Yes"],
  ["Copy/script/notebook code export", "Yes", "Yes"],
  ["CSV and Parquet data export", "Yes", "Yes"],
  ["Runtime selection, setup, change, clear", "Yes", "Yes"],
  ["Original icons, native views, themes, accessibility", "N/A", "N/A"],
  ["Runtime crash/reload/session replay", "Yes", "Yes"],
  ["Column-projected grid-block transport", "Yes", "Yes"],
  ["Duplicate/non-string Pandas column operations", "Yes", "N/A"],
  ["Restricted Mode and trust-gated execution", "N/A", "N/A"],
  ["Installed-editor first-usable-grid performance", "Yes", "Yes"],
  ["VS Code package acceptance and compatibility seam", "N/A", "N/A"]
]);

function numericReleaseMajor(version) {
  const match = typeof version === "string" ? NUMERIC_RELEASE_VERSION.exec(version) : null;
  return match === null ? undefined : BigInt(match.groups?.major ?? "");
}

function stableRParityProblems(featureParity, version) {
  const major = numericReleaseMajor(version);
  return major !== undefined && major >= 2n ? inspectNativeRSupportDisclosure(featureParity) : [];
}

export function inspectReleaseDocumentationSource({
  featureParity,
  preview,
  trackedEvidencePaths = new Set(),
  version
}) {
  const classification = classifyNumericReleaseVersion(version);
  const problems = [
    ...(classification === undefined ? ["Source version must use major.minor.patch syntax."] : []),
    ...(typeof preview === "boolean" ? [] : ['Source package.json "preview" must be an explicit boolean.']),
    ...(classification !== undefined &&
    typeof preview === "boolean" &&
    preview !== (classification.channel === "preview")
      ? [
          classification.channel === "preview"
            ? `Preview-channel version ${version} requires source package.json "preview" to be true.`
            : `Stable-channel version ${version} requires source package.json "preview" to be false.`
        ]
      : [])
  ];
  if (problems.length > 0 || classification === undefined) {
    return problems;
  }
  return classification.channel === "preview"
    ? inspectNativeRSupportDisclosure(featureParity)
    : [
        ...inspectPrimaryParityMatrix(featureParity, PRIMARY_PARITY_SCOPE, trackedEvidencePaths, {
          requireComplete: false
        }),
        ...stableRParityProblems(featureParity, version)
      ];
}
