import * as assert from "node:assert/strict";
import { R_FRAME_CONTRACT_LIMITS } from "../../extension/r/rFrameContract";
import { assertCodePreviewDocumentChecks } from "./playwrightLifecycle";

export type ReleasedRCategoricalGeneratedExpectation =
  | Readonly<{
      kind: "oneHotEncode";
      sourceId: string;
      sourceName: string;
      sourcePosition: number;
      sourceKind: string;
      sourceStorageMode: string;
      sourceClasses: readonly string[];
      sourceTimezone: string | null;
      sourceUnits: string | null;
      prefixSeparator: string;
      dropOriginal: boolean;
      stepId: string;
    }>
  | Readonly<{
      kind: "multiLabelBinarize";
      sourceId: string;
      sourceName: string;
      sourcePosition: number;
      sourceKind: string;
      sourceStorageMode: string;
      sourceClasses: readonly string[];
      sourceTimezone: string | null;
      sourceUnits: string | null;
      delimiter: string;
      prefix: string;
      dropOriginal: boolean;
      stepId: string;
    }>;

type ReleasedRGeneratedSource =
  string | Readonly<{ path: string; header: boolean; delimiter: string; encoding?: string; quoteChar?: string }>;

export function assertReleasedRGeneratedSourceBoundary(
  code: string,
  source: ReleasedRGeneratedSource = "orders_frame"
): void {
  assertCodePreviewDocumentChecks(code, [
    { stage: "released-r:source-boundary:prefix", passed: /^base::evalq\(\{/u.test(code) },
    {
      stage: "released-r:source-boundary:clean-data",
      passed: code.includes("clean_data <- function(df)")
    },
    {
      stage:
        typeof source === "string" ? "released-r:source-boundary:caller-read" : "released-r:source-boundary:file-read",
      passed:
        typeof source === "string"
          ? code.includes(`get(${JSON.stringify(source)}, envir = caller_env, inherits = FALSE)`)
          : code.includes("read_csv <- function") &&
            code.includes(
              `source_df <- read_csv(${JSON.stringify(source.path)}, header = ${source.header ? "TRUE" : "FALSE"}, delimiter = ${JSON.stringify(source.delimiter)}, encoding = ${JSON.stringify(source.encoding ?? "utf-8")}, quote_char = ${JSON.stringify(source.quoteChar ?? '"')}, maximum_columns = ${R_FRAME_CONTRACT_LIMITS.columns}L)`
            ) &&
            !code.includes("source_df <- get(")
    },
    {
      stage: "released-r:source-boundary:caller-environment",
      passed: code.includes("base::list(caller_env = base::environment())")
    },
    {
      stage: "released-r:source-boundary:publication",
      passed: code.includes("assign(result_name, result_df, envir = caller_env, inherits = FALSE)")
    },
    { stage: "released-r:source-boundary:base-parent", passed: code.includes("parent = base::baseenv()") },
    {
      stage: "released-r:source-boundary:no-private-ow",
      passed: !/(?<![A-Za-z0-9_])\.ow_/u.test(code)
    },
    {
      stage: "released-r:source-boundary:legacy-result-absent",
      passed: !/open_wrangler_result <- base::evalq/u.test(code)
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

export function assertReleasedRRowGeneratedCode(code: string, kind: "sortRows" | "filterRows"): void {
  assertReleasedRGeneratedSourceBoundary(code);
  assert.ok(code.includes(kind === "sortRows" ? "# Sort rows" : "# Filter rows"));
  assert.ok(code.includes("slice_rows("));
  if (kind === "sortRows") assert.ok(code.includes("sort_order("));
  assertReleasedROnly(code);
}

export function assertReleasedRRowReductionGeneratedCode(
  code: string,
  kind: "dropMissingRows" | "dropDuplicates"
): void {
  assertReleasedRGeneratedSourceBoundary(code);
  assert.ok(code.includes(kind === "dropMissingRows" ? "# Drop missing rows" : "# Drop duplicates"));
  assert.ok(code.includes("slice_rows("));
  assertReleasedROnly(code);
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

export function releasedRCategoricalGeneratedCall(expected: ReleasedRCategoricalGeneratedExpectation): string {
  if (expected.kind === "oneHotEncode") {
    return (
      `    df <- one_hot_encode(df, c(${JSON.stringify(expected.sourceName)}), ` +
      `sep = ${JSON.stringify(expected.prefixSeparator)}, ` +
      `drop_original = ${expected.dropOriginal ? "TRUE" : "FALSE"})`
    );
  }
  return (
    `    df <- multi_label_binarize(df, ${JSON.stringify(expected.sourceName)}, ` +
    `${JSON.stringify(expected.delimiter)}, ${JSON.stringify(expected.prefix)}, ` +
    `drop_original = ${expected.dropOriginal ? "TRUE" : "FALSE"})`
  );
}

export function assertReleasedRCategoricalGeneratedCode(
  code: string,
  expected: ReleasedRCategoricalGeneratedExpectation
): void {
  assertReleasedRGeneratedSourceBoundary(code);
  const expectedCall = releasedRCategoricalGeneratedCall(expected);
  const lines = code.split(/\r?\n/u);
  const prefix = expected.kind === "oneHotEncode" ? "    df <- one_hot_encode(" : "    df <- multi_label_binarize(";
  const calls = lines.filter((line) => line.startsWith(prefix));
  assert.deepEqual(calls, [expectedCall], "Generated R must contain one exact categorical operation call.");
  assertReleasedROnly(code);
}

export function assertReleasedRFormulaGeneratedCode(
  code: string,
  sourceName: string,
  newName: string,
  operator: "add" | "subtract" | "multiply" | "divide" | "modulo" | "power",
  value: number,
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assert.ok(code.includes("# Formula column"));
  assert.ok(code.includes("checked_formula("));
  assert.ok(code.includes(JSON.stringify(sourceName)));
  assert.ok(code.includes(JSON.stringify(newName)));
  assert.ok(code.includes(String(value)));
  assert.ok(code.includes(JSON.stringify(operator)));
  assertReleasedROnly(code);
}

export function assertReleasedRFormatDatetimeGeneratedCode(
  code: string,
  sourceName: string,
  newName: string,
  format: string,
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assert.ok(code.includes("# Format datetime"));
  assert.ok(code.includes("format_datetime_values("));
  assert.ok(code.includes(JSON.stringify(sourceName)));
  assert.ok(code.includes(JSON.stringify(newName)));
  assert.ok(code.includes(JSON.stringify(format)));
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

export function assertReleasedRTextLengthGeneratedCode(
  code: string,
  sourceName: string,
  newColumn: string,
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assert.ok(code.includes("# Text length"));
  assert.ok(code.includes("nchar("));
  assert.ok(code.includes(JSON.stringify(sourceName)));
  assert.ok(code.includes(JSON.stringify(newColumn)));
  assertReleasedROnly(code);
}

export function assertReleasedRFindReplaceGeneratedCode(
  code: string,
  sourceName: string,
  find: string,
  replacement: string,
  variableName = "orders_frame"
): void {
  assertReleasedRFindReplaceCodeSurface(code, sourceName, find, replacement, variableName);
  assert.ok(code.includes("gsub("));
}

export function assertReleasedRFindReplaceCodeSurface(
  code: string,
  sourceName: string,
  find: string,
  replacement: string,
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assert.ok(code.includes("# Find and replace"));
  assert.ok(code.includes(JSON.stringify(sourceName)));
  assert.ok(code.includes(JSON.stringify(find)));
  assert.ok(code.includes(JSON.stringify(replacement)));
  assertReleasedROnly(code);
}

export function assertReleasedRCloneGeneratedCode(
  code: string,
  sourceName: string,
  newName: string,
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assert.ok(code.includes("# Clone column"));
  assert.ok(code.includes(JSON.stringify(sourceName)));
  assert.ok(code.includes(JSON.stringify(newName)));
  assertReleasedROnly(code);
}

export function assertReleasedRSelectGeneratedCode(
  code: string,
  selectedNames: readonly string[],
  variableName = "orders_frame"
): void {
  assertReleasedRGeneratedSourceBoundary(code, variableName);
  assert.ok(code.includes("# Select columns"));
  assert.ok(code.includes("select_columns("));
  for (const name of selectedNames) assert.ok(code.includes(JSON.stringify(name)));
  assertReleasedROnly(code);
}
