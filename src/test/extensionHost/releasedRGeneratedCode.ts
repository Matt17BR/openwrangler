import * as assert from "node:assert/strict";
import { assertCodePreviewDocumentChecks } from "./playwrightLifecycle";

type ReleasedRGeneratedSource =
  string | Readonly<{ path: string; header: boolean; delimiter: string; encoding?: string; quoteChar?: string }>;

export function assertReleasedRGeneratedSourceBoundary(
  code: string,
  source: ReleasedRGeneratedSource = "orders_frame"
): void {
  assertCodePreviewDocumentChecks(code, [
    { stage: "released-r:source-boundary:prefix", passed: /^clean_data <- function\(df\) \{/u.test(code) },
    {
      stage:
        typeof source === "string" ? "released-r:source-boundary:caller-read" : "released-r:source-boundary:file-read",
      passed:
        typeof source === "string"
          ? code.includes(`open_wrangler_result <- clean_data(${source})`) ||
            code.includes(`open_wrangler_result <- clean_data(\`${source}\`)`)
          : code.includes(`source_df <- read_delimited_source(${JSON.stringify(source.path)},`) &&
            code.includes("open_wrangler_result <- clean_data(source_df)")
    },
    {
      stage: "released-r:source-boundary:no-evalq-wrapper",
      passed: !code.includes("base::evalq") && !code.includes("list2env") && !code.includes("bindingIsActive")
    },
    {
      stage: "released-r:source-boundary:no-private-ow",
      passed: !/(?<![A-Za-z0-9_])\.ow_/u.test(code)
    },
    {
      stage: "released-r:source-boundary:dynamic-parent-absent",
      passed: !/parent\.env\(environment\(\)\)/u.test(code)
    }
  ]);
}

function assertReleasedROnly(code: string): void {
  assert.doesNotMatch(code, /\b(?:pandas|polars|python)\b/iu);
}

export function assertReleasedRGeneratedCode(
  code: string,
  newName: string,
  source: ReleasedRGeneratedSource = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, source);
  assert.ok(code.includes(JSON.stringify(newName)), `Generated R code must contain ${JSON.stringify(newName)}.`);
  assertReleasedROnly(code);
}

export function assertReleasedRCustomCodeGeneratedCode(
  code: string,
  customCode: string,
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assert.ok(
    code.includes(JSON.stringify(customCode)),
    "Generated R must preserve the exact Custom code source as one quoted scalar."
  );
  assert.ok(code.includes("parse(text = "), "Generated R Custom code must parse only the safely quoted scalar.");
  assertReleasedROnly(code);
}

export function assertReleasedRDropGeneratedCode(
  code: string,
  sourceName: string,
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assertCodePreviewDocumentChecks(code, [
    { stage: "released-r:drop:title", passed: code.includes("# Drop columns") },
    { stage: "released-r:drop:source-reference", passed: code.includes(JSON.stringify(sourceName)) },
    { stage: "released-r:drop:r-only", passed: !/\b(?:pandas|polars|python)\b/iu.test(code) }
  ]);
}
