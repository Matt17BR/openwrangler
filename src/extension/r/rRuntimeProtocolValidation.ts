import { isDeepStrictEqual } from "node:util";
import {
  decodeRFramePage,
  R_FRAME_CONTRACT_VERSION,
  R_FRAME_CONTRACT_LIMITS,
  type RColumnSchema,
  type RColumnType,
  type RFrameCell,
  type RFramePageContract
} from "./rFrameContract";
import { supportsViewPredicate } from "../../shared/filterModel";
import { isFormulaLiteral } from "../../shared/formulaLiteral";
import { hasAtMostViewValueTextCodePoints } from "../../shared/viewValueLimits";
import type {
  CellValue,
  ColumnSummary,
  DataDiff,
  DatasetStats,
  ExpressionNode,
  FillMissingReplacement,
  PredicateFilter
} from "../../shared/protocol";
import { portableRegexContract, validatePortableRegexOutputName } from "../../shared/portableRegex";
import { isOpenWranglerResponse, isRetainedTransformStep, isTransformStep } from "../../shared/protocolValidation";
import { hasUnpairedSurrogate, isRecord } from "../../shared/runtimeGuards";
import { operationColumnReferences } from "../../shared/operationColumnParams";
import {
  R_KERNEL_MAX_CUSTOM_CODE_BYTES,
  identifierPattern,
  maximumFillDirectionalGap,
  maximumFillFallbackColumns,
  maximumStepIdBytes,
  maximumVariableNameBytes,
  maximumViewValueTextBytes,
  type RKernelByExampleStep,
  type RKernelExportFormat,
  type RKernelResponseDecodeContext,
  type RKernelRetainedByExampleStep,
  type RKernelViewQuery
} from "./rRuntimeProtocolTypes";

export function assertRKernelCustomCodeTransportCode(code: string): void {
  const validated = boundedText(code, "request.request.step.params.code", R_KERNEL_MAX_CUSTOM_CODE_BYTES, false);
  const hasExecutableLine = validated.split(/\r\n|[\n\r]/u).some((line) => {
    const trimmed = line.trimStart();
    return trimmed.length > 0 && !trimmed.startsWith("#");
  });
  if (!hasExecutableLine) {
    fail("Native R custom code must contain an executable expression, not only whitespace or comments.");
  }
}

export function assertRKernelByExampleTransportStrings(step: RKernelByExampleStep): void {
  const pending: unknown[] = [step];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (value.includes("\u0000")) {
        throw new TypeError("Native R Transform by Example strings may not contain U+0000.");
      }
      continue;
    }
    if (value === null || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) pending.push(...value);
    else pending.push(...Object.values(value));
  }
}

export function assertNoTransportNulOrSurrogate(value: unknown, label: string): void {
  const pending: unknown[] = [value];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.includes("\u0000") || hasUnpairedSurrogate(current)) {
        fail(`${label} contains invalid characters.`);
      }
      continue;
    }
    if (current === null || typeof current !== "object" || visited.has(current)) continue;
    visited.add(current);
    if (Array.isArray(current)) pending.push(...current);
    else pending.push(...Object.values(current));
  }
}

export function validateTransformStep(value: unknown): void {
  const step = exactRecord(value, ["id", "kind", "params"], "R kernel transform step");
  boundedText(step.id, "request.payload.step.id", maximumStepIdBytes, false);
  if (step.kind === "customCode") {
    const params = exactRecord(step.params, ["code"], "R kernel custom-code parameters");
    if (typeof params.code !== "string") fail("R kernel custom code must be a string.");
    assertRKernelCustomCodeTransportCode(params.code);
    return;
  }
  if (step.kind === "byExample") {
    if (!isTransformStep(value)) {
      fail("R kernel by-example parameters are malformed or exceed their bounded public contract.");
    }
    assertRKernelByExampleTransportStrings(value as RKernelByExampleStep);
    return;
  }
  if (step.kind === "sortRows") {
    const params = exactRecord(step.params, ["rules"], "R kernel sort-rows parameters");
    validateSorts(params.rules, "request.payload.step.params.rules", false);
    return;
  }
  if (step.kind === "filterRows") {
    const params = exactRecord(step.params, ["filterModel"], "R kernel filter-rows parameters");
    validateTransformFilterModel(params.filterModel);
    return;
  }
  if (!isTransformStep(value)) {
    fail("R kernel transform step has invalid fields.");
  }
  assertNoTransportNulOrSurrogate(value.params, "request.payload.step.params");
  const params = value.params as Record<string, unknown>;
  if ("column" in params && params.column !== undefined) {
    validateColumnReference(params.column, "request.payload.step.params.column");
  }
  if (
    "columns" in params &&
    Array.isArray(params.columns) &&
    value.kind !== "lookupColumns" &&
    value.kind !== "joinTables"
  ) {
    validateRowReductionColumnReferences(params.columns, String(value.kind), value.kind === "dropMissingRows");
  }
  for (const field of ["newName", "newColumn", "labelColumn", "valueColumn", "variable"] as const) {
    if (typeof params[field] === "string") {
      boundedText(params[field], `request.payload.step.params.${field}`, maximumVariableNameBytes, false);
    }
  }
  for (const field of [
    "delimiter",
    "format",
    "find",
    "replacement",
    "prefixSeparator",
    "prefix",
    "characters"
  ] as const) {
    if (typeof params[field] === "string") {
      const allowEmpty =
        field === "prefixSeparator" ||
        field === "prefix" ||
        field === "replacement" ||
        (field === "find" && value.kind !== "replaceMatches");
      const limit = value.kind === "replaceMatches" ? 4096 : R_FRAME_CONTRACT_LIMITS.textBytes;
      boundedText(params[field], `request.payload.step.params.${field}`, limit, allowEmpty);
    }
  }
  switch (value.kind) {
    case "expression":
      validateRExpressionNode(value.params.expression, "request.payload.step.params.expression");
      return;
    case "conditionalColumn":
      if (!isRColumnType(value.params.columnType)) fail("R kernel conditional-column type is invalid.");
      validatePredicate(value.params.predicate, "request.payload.step.params.predicate", value.params.columnType);
      for (const arm of [value.params.trueValue, value.params.falseValue, value.params.missingValue]) {
        if (typeof arm === "string")
          boundedText(arm, "request.payload.step.params.arm", R_FRAME_CONTRACT_LIMITS.textBytes, true);
      }
      return;
    case "formula":
      validateColumnReference(value.params.leftColumn, "request.payload.step.params.leftColumn");
      if (value.params.terms !== undefined) {
        value.params.terms.forEach((term, index) => {
          if ("rightColumn" in term) {
            validateColumnReference(term.rightColumn, `request.payload.step.params.terms[${index}].rightColumn`);
          } else if (!isFormulaLiteral(term.value)) {
            fail("R kernel formula value must be finite or canonical integer text.");
          }
        });
      } else if (value.params.rightColumn !== undefined) {
        validateColumnReference(value.params.rightColumn, "request.payload.step.params.rightColumn");
      } else if (!isFormulaLiteral(value.params.value)) {
        fail("R kernel formula value must be finite or canonical integer text.");
      }
      return;
    case "fillMissingValues":
      validateFillMissingReplacement(
        value.params.replacement,
        new Set(operationColumnReferences(value.params).map((column) => column.id))
      );
      return;
    case "roundNumber":
      if (value.params.decimals !== undefined) {
        boundedSignedInteger(value.params.decimals, "request.payload.step.params.decimals", 2_147_483_647);
      }
      return;
    case "dateDiff":
      validateColumnReference(value.params.startColumn, "request.payload.step.params.startColumn");
      validateColumnReference(value.params.endColumn, "request.payload.step.params.endColumn");
      return;
    case "convertTimezone":
      boundedText(value.params.timezone, "request.payload.step.params.timezone", 1_024, false);
      return;
    case "windowFunction":
      value.params.partitionBy.forEach((candidate, index) =>
        validateColumnReference(candidate, `request.payload.step.params.partitionBy[${index}]`)
      );
      value.params.orderBy.forEach((rule, index) =>
        validateColumnReference(rule.column, `request.payload.step.params.orderBy[${index}].column`)
      );
      return;
    case "groupBy": {
      if (value.params.keys.length > R_FRAME_CONTRACT_LIMITS.columns) {
        fail("R kernel group-by keys must be a bounded non-empty array.");
      }
      if (value.params.keys.length + value.params.aggregations.length > R_FRAME_CONTRACT_LIMITS.columns) {
        fail("R kernel group-by aggregations exceed the output-column limit.");
      }
      for (const [index, candidate] of value.params.keys.entries()) {
        validateColumnReference(candidate, `request.payload.step.params.keys[${index}]`);
      }
      for (const [index, aggregation] of value.params.aggregations.entries()) {
        validateColumnReference(aggregation.column, `request.payload.step.params.aggregations[${index}].column`);
        boundedText(
          aggregation.alias,
          `request.payload.step.params.aggregations[${index}].alias`,
          maximumVariableNameBytes,
          false
        );
      }
      return;
    }
    case "extractStructFields":
      for (const field of value.params.fields) {
        boundedText(field.field, "extracted field", maximumVariableNameBytes, false);
        boundedText(field.newColumn, "extracted column", maximumVariableNameBytes, false);
      }
      return;
    case "splitText":
      boundedInteger(value.params.index, "request.payload.step.params.index", 2_147_483_647);
      return;
    case "splitTextColumns":
      value.params.newColumns.forEach((name, index) =>
        boundedText(name, `request.payload.step.params.newColumns[${index}]`, maximumVariableNameBytes, false)
      );
      return;
    case "pivotWider":
      validateColumnReference(value.params.namesFrom, "request.payload.step.params.namesFrom");
      validateColumnReference(value.params.valuesFrom, "request.payload.step.params.valuesFrom");
      value.params.outputs.forEach((output, index) => {
        validatePivotWiderKey(output.key, `request.payload.step.params.outputs[${index}].key`);
        boundedText(output.name, `request.payload.step.params.outputs[${index}].name`, maximumVariableNameBytes, false);
      });
      return;
    case "lookupColumns":
      value.params.keys.forEach((key, index) => {
        validateColumnReference(key.column, `request.payload.step.params.keys[${index}].column`);
        boundedText(
          key.lookupColumn,
          `request.payload.step.params.keys[${index}].lookupColumn`,
          maximumVariableNameBytes,
          false
        );
      });
      value.params.columns.forEach((column, index) => {
        boundedText(
          column.lookupColumn,
          `request.payload.step.params.columns[${index}].lookupColumn`,
          maximumVariableNameBytes,
          false
        );
        boundedText(
          column.newColumn,
          `request.payload.step.params.columns[${index}].newColumn`,
          maximumVariableNameBytes,
          false
        );
      });
      return;
    case "extractRegexGroup": {
      const pattern = boundedText(value.params.pattern, "request.payload.step.params.pattern", 16_384, false);
      const group = boundedInteger(value.params.group, "request.payload.step.params.group", 9);
      portableRegexContract(pattern, group);
      validatePortableRegexOutputName(value.params.newColumn);
      return;
    }
    case "replaceMatches":
      if (value.params.spelling !== "portable" && value.params.spelling !== "r") {
        fail("R kernel Replace parameters must match portable or R display text.");
      }
      if (value.params.row !== undefined) {
        boundedInteger(value.params.row, "request.payload.step.params.row", R_FRAME_CONTRACT_LIMITS.rows - 1);
      }
      return;
    case "sliceRows":
      if (value.params.stratifyColumn !== undefined) {
        validateColumnReference(value.params.stratifyColumn, "request.payload.step.params.stratifyColumn");
      }
      return;
    case "joinTables":
      value.params.keys.forEach((key, index) => {
        validateColumnReference(key.column, `request.payload.step.params.keys[${index}].column`);
        boundedText(
          key.rightColumn,
          `request.payload.step.params.keys[${index}].rightColumn`,
          maximumVariableNameBytes,
          false
        );
      });
      value.params.columns.forEach((column, index) => {
        boundedText(
          column.rightColumn,
          `request.payload.step.params.columns[${index}].rightColumn`,
          maximumVariableNameBytes,
          false
        );
        boundedText(
          column.newColumn,
          `request.payload.step.params.columns[${index}].newColumn`,
          maximumVariableNameBytes,
          false
        );
      });
      return;
    default:
      return;
  }
}

export function decodeRetainedByExampleStep(
  value: unknown,
  requested: RKernelByExampleStep
): RKernelRetainedByExampleStep {
  if (!isRetainedTransformStep(value) || value.kind !== "byExample") {
    fail("R kernel by-example preview must return one valid retained by-example step.");
  }
  assertRKernelByExampleTransportStrings(value);
  const params = value.params;
  if (
    !Object.prototype.hasOwnProperty.call(params, "warnings") ||
    !Object.prototype.hasOwnProperty.call(params, "candidateCount")
  ) {
    fail("R kernel retained by-example parameters must include warnings and candidateCount.");
  }
  const requestedIdentity = {
    id: requested.id,
    kind: requested.kind,
    sourceColumns: requested.params.sourceColumns,
    newColumn: requested.params.newColumn,
    examples: requested.params.examples
  };
  const returnedIdentity = {
    id: value.id,
    kind: value.kind,
    sourceColumns: params.sourceColumns,
    newColumn: params.newColumn,
    examples: params.examples
  };
  if (!isDeepStrictEqual(returnedIdentity, requestedIdentity)) {
    fail("R kernel retained by-example step does not match the exact preview request.");
  }
  if (requested.params.program !== undefined && !isDeepStrictEqual(params.program, requested.params.program)) {
    fail("R kernel changed a saved by-example program instead of revalidating it.");
  }
  return value as RKernelRetainedByExampleStep;
}

export function validateRExpressionNode(node: ExpressionNode, label: string): void {
  switch (node.kind) {
    case "column":
      validateColumnReference(node.column, `${label}.column`);
      return;
    case "literal":
      if (typeof node.value === "string") {
        boundedText(node.value, `${label}.value`, R_FRAME_CONTRACT_LIMITS.textBytes, true);
      }
      return;
    case "binary":
      validateRExpressionNode(node.left, `${label}.left`);
      validateRExpressionNode(node.right, `${label}.right`);
      return;
    case "call":
      node.arguments.forEach((argument, index) => validateRExpressionNode(argument, `${label}.arguments[${index}]`));
      return;
    case "condition":
      validateColumnReference(node.column, `${label}.column`);
      if (!isRColumnType(node.columnType)) fail(`${label}.columnType is invalid.`);
      validatePredicate(node.predicate, `${label}.predicate`, node.columnType);
      for (const key of ["value", "secondValue"] as const) {
        const expressionValue = node.predicate[key];
        if (typeof expressionValue === "string") {
          boundedText(expressionValue, `${label}.predicate.${key}`, R_FRAME_CONTRACT_LIMITS.textBytes, true);
        }
      }
      return;
    case "logic":
      node.operands.forEach((operand, index) => validateRExpressionNode(operand, `${label}.operands[${index}]`));
      return;
    case "case":
      node.branches.forEach((branch, index) => {
        validateRExpressionNode(branch.when, `${label}.branches[${index}].when`);
        validateRExpressionNode(branch.then, `${label}.branches[${index}].then`);
      });
      validateRExpressionNode(node.otherwise, `${label}.otherwise`);
      return;
  }
}

export function validateFillMissingReplacement(
  replacement: FillMissingReplacement,
  targetColumnIds: ReadonlySet<string>
): void {
  if (
    replacement.kind === "mean" ||
    replacement.kind === "median" ||
    replacement.kind === "mostFrequent" ||
    replacement.kind === "boolean"
  ) {
    return;
  }
  if (replacement.kind === "fallbackColumns") {
    if (replacement.columns.length > maximumFillFallbackColumns) {
      fail("R kernel fallback columns must be a bounded non-empty array.");
    }
    const seen = new Set<string>();
    for (const [index, candidate] of replacement.columns.entries()) {
      const reference = validateColumnReference(candidate, `request.payload.step.params.replacement.columns[${index}]`);
      if (targetColumnIds.has(reference.id)) fail("The fill target cannot also be a fallback column.");
      if (seen.has(reference.id)) fail("R kernel fallback columns contain a repeated identity.");
      seen.add(reference.id);
    }
    return;
  }
  if (replacement.kind === "directional") {
    validateSorts(replacement.orderBy, "request.payload.step.params.replacement.orderBy", false);
    for (const rule of replacement.orderBy) {
      if (targetColumnIds.has(rule.column.id)) fail("The fill target cannot also be a directional ordering column.");
    }
    if (replacement.maxGap !== undefined) {
      if (
        boundedInteger(
          replacement.maxGap,
          "request.payload.step.params.replacement.maxGap",
          maximumFillDirectionalGap
        ) < 1
      ) {
        fail("request.payload.step.params.replacement.maxGap must be positive.");
      }
    }
    return;
  }
  if (replacement.kind === "groupedStatistic") {
    if (replacement.keys.length > R_FRAME_CONTRACT_LIMITS.columns) {
      fail("R kernel grouping columns must be a bounded non-empty array.");
    }
    const seen = new Set<string>();
    for (const [index, candidate] of replacement.keys.entries()) {
      const reference = validateColumnReference(candidate, `request.payload.step.params.replacement.keys[${index}]`);
      if (targetColumnIds.has(reference.id)) fail("The fill target cannot also be a grouping column.");
      if (seen.has(reference.id)) fail("R kernel grouping columns contain a repeated identity.");
      seen.add(reference.id);
    }
    return;
  }
  if (replacement.kind === "linearInterpolation") {
    const coordinate = validateColumnReference(
      replacement.coordinate,
      "request.payload.step.params.replacement.coordinate"
    );
    if (targetColumnIds.has(coordinate.id)) fail("The fill target cannot also be the interpolation coordinate.");
    if (replacement.maxGap !== undefined) {
      if (
        boundedInteger(
          replacement.maxGap,
          "request.payload.step.params.replacement.maxGap",
          maximumFillDirectionalGap
        ) < 1
      ) {
        fail("request.payload.step.params.replacement.maxGap must be positive.");
      }
    }
    return;
  }
  const maximumBytes =
    replacement.kind === "string"
      ? R_FRAME_CONTRACT_LIMITS.textBytes
      : replacement.kind === "integer"
        ? 40
        : replacement.kind === "float" || replacement.kind === "datetime"
          ? 64
          : replacement.kind === "decimal"
            ? 128
            : 10;
  boundedText(
    replacement.value,
    "request.payload.step.params.replacement.value",
    maximumBytes,
    replacement.kind === "string"
  );
}

export function validateRowReductionColumnReferences(value: unknown, operation: string, allowEmpty = false): void {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail(`R kernel ${operation} columns must be a bounded${allowEmpty ? "" : " non-empty"} array.`);
  }
  const seen = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    const reference = validateColumnReference(candidate, `request.payload.step.params.columns[${index}]`);
    if (seen.has(reference.id)) fail(`R kernel ${operation} columns contain a repeated identity.`);
    seen.add(reference.id);
  }
}

export function validateMutationDiff(
  value: unknown,
  outputPage: RFramePageContract,
  inputSchema: readonly RColumnSchema[],
  allowDuplicateAddedColumns = false
): DataDiff {
  const diff = exactRecord(value, [
    "addedRows",
    "removedRows",
    "addedColumns",
    "removedColumns",
    "changedCells",
    "cells",
    "truncated"
  ]);
  const addedRows = boundedInteger(diff.addedRows, "response.diff.addedRows", R_FRAME_CONTRACT_LIMITS.rows);
  const removedRows = boundedInteger(diff.removedRows, "response.diff.removedRows", R_FRAME_CONTRACT_LIMITS.rows);
  const changedCells = boundedInteger(
    diff.changedCells,
    "response.diff.changedCells",
    R_FRAME_CONTRACT_LIMITS.pageCells
  );
  if (!Array.isArray(diff.addedColumns) || diff.addedColumns.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail("R kernel added-column diff is invalid.");
  }
  if (!Array.isArray(diff.removedColumns) || diff.removedColumns.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail("R kernel removed-column diff is invalid.");
  }
  if (!Array.isArray(diff.cells) || diff.cells.length > R_FRAME_CONTRACT_LIMITS.pageCells) {
    fail("R kernel changed-cell diff is invalid.");
  }
  if (typeof diff.truncated !== "boolean") fail("R kernel diff truncation flag is invalid.");
  if (changedCells < diff.cells.length || (!diff.truncated && changedCells !== diff.cells.length)) {
    fail("R kernel changed-cell totals are inconsistent.");
  }
  const addedColumns = diff.addedColumns.map((column, index) =>
    boundedText(column, `response.diff.addedColumns[${index}]`, maximumVariableNameBytes, true)
  );
  const removedColumns = diff.removedColumns.map((column, index) =>
    boundedText(column, `response.diff.removedColumns[${index}]`, maximumVariableNameBytes, true)
  );
  if (!allowDuplicateAddedColumns && new Set(addedColumns).size !== addedColumns.length) {
    fail("R kernel added-column diff names must be unique.");
  }
  const outputById = new Map(outputPage.schema.map((column) => [column.id, column]));
  const inputById = new Map(inputSchema.map((column) => [column.id, column]));
  const projectedPositionById = new Map(outputPage.page.columnIds.map((id, position) => [id, position]));
  const outputRowByNumber = new Map(outputPage.page.rows.map((row) => [row.rowNumber, row]));
  const seenCells = new Set<string>();
  const cells = diff.cells.map((value, index) => {
    const label = `response.diff.cells[${index}]`;
    const cell = exactRecord(value, ["rowNumber", "columnId", "column", "before", "after"], label);
    const rowNumber = boundedInteger(cell.rowNumber, `${label}.rowNumber`, Math.max(0, outputPage.shape.rows - 1));
    const columnId = boundedText(cell.columnId, `${label}.columnId`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false);
    const column = boundedText(cell.column, `${label}.column`, maximumVariableNameBytes, true);
    const schema = outputById.get(columnId);
    if (!schema || schema.name !== column) fail("R kernel diff cell targets the wrong output column.");
    const projectedPosition = projectedPositionById.get(columnId);
    const outputRow = outputRowByNumber.get(rowNumber);
    if (projectedPosition === undefined || !outputRow) {
      fail("R kernel diff cell is outside the returned page projection.");
    }
    const key = `${rowNumber}\u0000${columnId}`;
    if (seenCells.has(key)) fail("R kernel diff contains a repeated changed cell.");
    seenCells.add(key);
    const inputColumn = inputById.get(columnId);
    const beforeCell =
      cell.before === null
        ? null
        : inputColumn
          ? validateDiffCell(cell.before, inputColumn, `${label}.before`)
          : fail(`${label}.before targets a column absent from the input schema.`);
    const afterCell = cell.after === null ? null : validateDiffCell(cell.after, schema, `${label}.after`);
    if (beforeCell === null && afterCell === null) fail("R kernel diff cell cannot omit both values.");
    if (afterCell === null || !isDeepStrictEqual(afterCell, outputRow.values[projectedPosition])) {
      fail("R kernel diff after-value does not match the returned page.");
    }
    const before = beforeCell === null ? null : canonicalDiffCell(beforeCell);
    const after = canonicalDiffCell(afterCell);
    return Object.freeze({ rowNumber, columnId, column, before, after });
  });
  const result: DataDiff = {
    addedRows,
    removedRows,
    addedColumns,
    removedColumns,
    changedCells,
    cells,
    truncated: diff.truncated
  };
  Object.freeze(result.addedColumns);
  Object.freeze(result.removedColumns);
  Object.freeze(result.cells);
  return Object.freeze(result);
}

export function validateDiffCell(value: unknown, column: RColumnSchema, label: string): RFrameCell {
  const normalizedColumn = Object.freeze({ ...column, position: 0 });
  try {
    const decoded = decodeRFramePage({
      contractVersion: R_FRAME_CONTRACT_VERSION,
      dataframeFlavor: "r.data.frame",
      shape: { rows: 1, columns: 1 },
      frameSemantics: { classes: ["data.frame"], rowNames: "positional", keyColumnIds: [] },
      schema: [normalizedColumn],
      page: {
        offset: 0,
        limit: 1,
        totalRows: 1,
        columnOffset: 0,
        columnLimit: 1,
        columnIds: [column.id],
        rows: [{ id: "r:r:0", rowNumber: 0, values: [value] }]
      }
    });
    return decoded.page.rows[0]?.values[0] as RFrameCell;
  } catch (error) {
    fail(`${label} is invalid: ${error instanceof Error ? error.message : "unknown R cell error"}`);
  }
}

export function expectedMutationInputSchema(
  context: RKernelResponseDecodeContext,
  operation: "step preview" | "step inspection"
): readonly RColumnSchema[] {
  const schema = context.inputSchema;
  if (!schema || schema.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail(`R kernel ${operation} requires the exact host input schema.`);
  }
  return schema;
}

export function expectedMutationOutputSchema(
  context: RKernelResponseDecodeContext,
  operation: "step inspection"
): readonly RColumnSchema[] {
  const schema = context.outputSchema;
  if (!schema || schema.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail(`R kernel ${operation} requires the exact host output schema.`);
  }
  return schema;
}

export function decodeInspectionPage(
  value: unknown,
  schema: readonly RColumnSchema[],
  label: "response.page"
): RFramePageContract {
  const record = exactRecord(value, ["contractVersion", "dataframeFlavor", "shape", "frameSemantics", "page"], label);
  return decodeRFramePage({ ...record, schema });
}

export function canonicalDiffCell(cell: RFrameCell): CellValue {
  if (cell.kind === "number") {
    const raw = Number(cell.raw);
    if (!Number.isFinite(raw)) fail("R kernel diff contains a non-finite value as a finite double.");
    return Object.freeze({ ...cell, raw });
  }
  return Object.freeze({ ...cell });
}

export function validateColumnReferences(
  value: unknown,
  maximumColumns: number = R_FRAME_CONTRACT_LIMITS.profileColumns
): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > maximumColumns) {
    fail("R kernel summary columns exceed the supported limit.");
  }
  const seen = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    const reference = validateColumnReference(candidate, `request.payload.columns[${index}]`);
    const id = reference.id;
    if (seen.has(id)) fail("R kernel summary columns contain a repeated identity.");
    seen.add(id);
  }
}

export function validateColumnReference(value: unknown, label: string): Readonly<{ id: string; name: string }> {
  const reference = exactRecord(value, ["id", "name"], label);
  return Object.freeze({
    id: boundedText(reference.id, `${label}.id`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false),
    name: boundedText(reference.name, `${label}.name`, maximumVariableNameBytes, true)
  });
}

export function decodeExportFormat(value: unknown, label: string): RKernelExportFormat {
  if (
    value !== "csv" &&
    value !== "parquet" &&
    value !== "jsonl" &&
    value !== "xlsx" &&
    value !== "feather" &&
    value !== "rds"
  ) {
    fail(`${label} must be csv, parquet, jsonl, xlsx, feather, or rds.`);
  }
  return value;
}

export function decodeExportFormats(value: unknown, label: string): readonly RKernelExportFormat[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 6) {
    fail(`${label} must be a non-empty export-format array.`);
  }
  const formats = value.map((format, index) => decodeExportFormat(format, `${label}[${index}]`));
  if (formats[0] !== "csv" || new Set(formats).size !== formats.length) {
    fail(`${label} must contain csv first without duplicates.`);
  }
  return Object.freeze(formats);
}

export function validateViewQuery(value: unknown): void {
  const view = exactRecord(value, ["filters", "sorts"], ["logic"], "R kernel view query");
  if (view.logic !== undefined && view.logic !== "and" && view.logic !== "or") {
    fail("R kernel view logic is invalid.");
  }
  validateFilters(view.filters, "request.view.filters", false);
  validateSorts(view.sorts, "request.view.sorts");
}

export function decodeViewQuery(value: unknown): RKernelViewQuery {
  validateViewQuery(value);
  const view = value as RKernelViewQuery;
  return Object.freeze({
    ...(view.logic === undefined ? {} : { logic: view.logic }),
    filters: Object.freeze(
      view.filters.map((filter) =>
        Object.freeze({
          column: Object.freeze({ ...filter.column }),
          type: filter.type,
          ...(filter.logic === undefined ? {} : { logic: filter.logic }),
          ...(filter.valueFilter === undefined
            ? {}
            : {
                valueFilter: Object.freeze({
                  ...filter.valueFilter,
                  selectedValues: Object.freeze([...filter.valueFilter.selectedValues])
                })
              }),
          predicates: Object.freeze(filter.predicates.map((predicate) => Object.freeze({ ...predicate })))
        })
      )
    ),
    sorts: Object.freeze(
      view.sorts.map((rule) => Object.freeze({ ...rule, column: Object.freeze({ ...rule.column }) }))
    )
  });
}

export function validateTransformFilterModel(value: unknown): void {
  const model = exactRecord(value, ["filters", "sort"], ["logic"], "R kernel transform filter model");
  if (model.logic !== undefined && model.logic !== "and" && model.logic !== "or") {
    fail("R kernel transform filter logic is invalid.");
  }
  validateFilters(model.filters, "request.payload.step.params.filterModel.filters", true);
  validateSorts(model.sort, "request.payload.step.params.filterModel.sort");
}

export function validateFilters(values: unknown, label: string, requireUniqueColumns: boolean): void {
  if (!Array.isArray(values) || values.length > R_FRAME_CONTRACT_LIMITS.filters) {
    fail("R kernel view filters exceed the supported limit.");
  }
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    const filter = exactRecord(value, ["column", "type", "predicates"], ["logic", "valueFilter"], `${label}[${index}]`);
    const column = validateColumnReference(filter.column, `${label}[${index}].column`);
    if (requireUniqueColumns && seen.has(column.id)) fail("R kernel filters contain a repeated column identity.");
    seen.add(column.id);
    if (!isRColumnType(filter.type)) fail("R kernel view filter type is invalid.");
    if (filter.logic !== undefined && filter.logic !== "and" && filter.logic !== "or") {
      fail("R kernel column-filter logic is invalid.");
    }
    if (!Array.isArray(filter.predicates) || filter.predicates.length > R_FRAME_CONTRACT_LIMITS.predicatesPerFilter) {
      fail("R kernel view predicates exceed the supported limit.");
    }
    for (const [predicateIndex, predicate] of filter.predicates.entries()) {
      validatePredicate(predicate, `${label}[${index}].predicates[${predicateIndex}]`, filter.type);
    }
    if (filter.valueFilter !== undefined) {
      validateValueFilter(filter.valueFilter, `${label}[${index}].valueFilter`, filter.type);
    }
  }
}

export function validatePredicate(value: unknown, label: string, columnType: RColumnType): void {
  const predicate = exactRecord(value, ["kind", "operator"], ["value", "secondValue"], label);
  if (
    predicate.kind !== "predicate" ||
    !isPredicateOperator(predicate.operator) ||
    !supportsViewPredicate(columnType, predicate.operator)
  ) {
    fail(`${label} is invalid.`);
  }
  const nullary = new Set(["isNull", "isNotNull", "isNaN", "isNotNaN"]);
  if (!nullary.has(predicate.operator) && !("value" in predicate)) fail(`${label}.value is required.`);
  if (predicate.operator === "between" && !("secondValue" in predicate)) fail(`${label}.secondValue is required.`);
  if ("value" in predicate) validateViewValue(predicate.value, `${label}.value`, columnType);
  if ("secondValue" in predicate) validateViewValue(predicate.secondValue, `${label}.secondValue`, columnType);
}

export function validateValueFilter(value: unknown, label: string, columnType: RColumnType): void {
  const filter = exactRecord(value, ["kind", "selectedValues", "includeNulls", "includeNaN"], ["search"], label);
  if (
    filter.kind !== "values" ||
    typeof filter.includeNulls !== "boolean" ||
    typeof filter.includeNaN !== "boolean" ||
    !Array.isArray(filter.selectedValues) ||
    filter.selectedValues.length > R_FRAME_CONTRACT_LIMITS.selectedValuesPerFilter
  ) {
    fail(`${label} is invalid.`);
  }
  for (const [index, selected] of filter.selectedValues.entries()) {
    validateViewValue(selected, `${label}.selectedValues[${index}]`, columnType);
  }
  if (filter.search !== undefined)
    boundedText(filter.search, `${label}.search`, R_FRAME_CONTRACT_LIMITS.textBytes, true);
}

export function validateViewValue(value: unknown, label: string, columnType: RColumnType): void {
  if (typeof value === "string") {
    boundedText(value, label, 65_536, true);
    return;
  }
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return;
  if (!isRecord(value)) fail(`${label} is not a supported view value.`);
  const token = exactRecord(value, ["kind", "version", "columnType", "cell"], label);
  if (token.kind !== "typedSelection" || token.version !== 1 || token.columnType !== columnType) {
    fail(`${label} is not a valid typed selection.`);
  }
  const candidate: unknown = {
    kind: "columnValues",
    revision: 0,
    viewRequestId: "r-kernel-request-validation",
    column: "value",
    values: [{ value: "value", count: 1, selectionValue: value }],
    hasMore: false
  };
  if (!isOpenWranglerResponse(candidate)) fail(`${label} is not a valid typed selection.`);
}

export function validatePivotWiderKey(value: unknown, label: string): void {
  const token = exactRecord(value, ["kind", "version", "columnType", "cell"], label);
  if (token.kind !== "typedSelection" || token.version !== 1 || token.columnType !== "string") {
    fail(`${label} must be a canonical present string typed selection token.`);
  }
  const cell = exactRecord(token.cell, ["kind", "raw", "display", "isNull", "isNaN"], `${label}.cell`);
  if (
    cell.kind !== "string" ||
    cell.isNull !== false ||
    cell.isNaN !== false ||
    typeof cell.raw !== "string" ||
    typeof cell.display !== "string"
  ) {
    fail(`${label} must be a canonical present string typed selection token.`);
  }
  const raw = boundedText(cell.raw, `${label}.cell.raw`, maximumViewValueTextBytes, true);
  const display = boundedText(cell.display, `${label}.cell.display`, maximumViewValueTextBytes, true);
  if (!hasAtMostViewValueTextCodePoints(raw) || !hasAtMostViewValueTextCodePoints(display) || display !== raw) {
    fail(`${label} must be a canonical present string typed selection token.`);
  }
}

const R_COLUMN_TYPES = new Set<RColumnType>([
  "string",
  "integer",
  "float",
  "boolean",
  "datetime",
  "date",
  "duration",
  "list",
  "struct"
]);

const PREDICATE_OPERATORS = new Set<PredicateFilter["operator"]>([
  "equals",
  "notEquals",
  "contains",
  "startsWith",
  "endsWith",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "isNull",
  "isNotNull",
  "isNaN",
  "isNotNaN"
]);

export function isRColumnType(value: unknown): value is RColumnType {
  return R_COLUMN_TYPES.has(value as RColumnType);
}

export function isPredicateOperator(value: unknown): value is PredicateFilter["operator"] {
  return PREDICATE_OPERATORS.has(value as PredicateFilter["operator"]);
}

export function validateRColumnSummaries(summaries: readonly ColumnSummary[]): void {
  for (const [index, summary] of summaries.entries()) {
    const label = `R kernel summary ${index}`;
    boundedText(summary.columnId, `${label}.columnId`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false);
    boundedText(summary.column, `${label}.column`, maximumVariableNameBytes, true);
    boundedText(summary.rawType, `${label}.rawType`, maximumVariableNameBytes, false);
    const nested = summary.type === "list" || summary.type === "struct";
    if (
      nested &&
      (summary.nanCount !== 0 ||
        summary.distinctCount !== undefined ||
        summary.topValues.length !== 0 ||
        summary.visualization !== undefined ||
        summary.numeric !== undefined ||
        summary.text !== undefined)
    )
      fail(`${label} has unsupported nested profile statistics.`);
    const present = summary.totalCount - summary.nullCount - summary.nanCount;
    const visualization = summary.visualization;
    if (
      present < 0 ||
      (!nested && summary.distinctCount === undefined) ||
      (summary.distinctCount !== undefined &&
        (summary.distinctCount > present ||
          summary.topValues.length !== Math.min(R_FRAME_CONTRACT_LIMITS.topValues, summary.distinctCount)))
    ) {
      fail(`${label} has inconsistent value counts.`);
    }
    let topValueCount = 0;
    for (const [valueIndex, entry] of summary.topValues.entries()) {
      boundedText(entry.value, `${label}.topValues[${valueIndex}].value`, R_FRAME_CONTRACT_LIMITS.textBytes, true);
      if (entry.count <= 0 || entry.selectionValue !== undefined) {
        fail(`${label} has an invalid native R top value.`);
      }
      topValueCount += entry.count;
    }
    if (topValueCount > present) fail(`${label} has top-value counts outside the column.`);
    if ((summary.type === "string") !== (summary.text !== undefined)) {
      fail(`${label} has text statistics for the wrong column type.`);
    }

    if (!visualization) {
      if (
        summary.type === "boolean" ||
        summary.type === "string" ||
        summary.type === "duration" ||
        summary.type === "date" ||
        summary.type === "datetime"
      ) {
        fail(`${label} is missing its native R visualization.`);
      }
      continue;
    }
    if (visualization.kind === "numeric") {
      if (summary.type !== "integer" && summary.type !== "float") {
        fail(`${label} has a numeric visualization for the wrong column type.`);
      }
      let binCount = 0;
      let previousMaximum: number | undefined;
      for (const bin of visualization.bins) {
        if (bin.min > bin.max || (previousMaximum !== undefined && bin.min !== previousMaximum)) {
          fail(`${label} has unordered numeric histogram bins.`);
        }
        previousMaximum = bin.max;
        binCount += bin.count;
      }
      if (binCount > present) {
        fail(`${label} has histogram counts outside the column.`);
      }
    } else if (visualization.kind === "boolean") {
      if (summary.type !== "boolean" || visualization.trueCount + visualization.falseCount !== present) {
        fail(`${label} has inconsistent boolean counts.`);
      }
    } else if (visualization.kind === "categorical") {
      const categoryValues = new Set(visualization.categories.map((entry) => entry.value));
      const categoryCount =
        visualization.categories.reduce((count, entry) => count + entry.count, 0) + visualization.otherCount;
      if (
        (summary.type !== "string" && summary.type !== "duration") ||
        categoryValues.size !== visualization.categories.length ||
        visualization.categories.length !==
          Math.min(R_FRAME_CONTRACT_LIMITS.chartCategories, summary.topValues.length) ||
        visualization.categories.some(
          (entry, categoryIndex) =>
            entry.value !== summary.topValues[categoryIndex]?.value ||
            entry.count !== summary.topValues[categoryIndex]?.count ||
            entry.selectionValue !== undefined
        ) ||
        categoryCount !== present
      ) {
        fail(`${label} has inconsistent categorical counts.`);
      }
    } else {
      if (summary.type !== "date" && summary.type !== "datetime") {
        fail(`${label} has a datetime visualization for the wrong column type.`);
      }
      const hasMinimum = visualization.min !== undefined;
      const hasMaximum = visualization.max !== undefined;
      if ((present === 0 && (hasMinimum || hasMaximum)) || (present > 0 && (!hasMinimum || !hasMaximum))) {
        fail(`${label} has inconsistent datetime bounds.`);
      }
      if (visualization.min !== undefined && visualization.max !== undefined) {
        boundedText(visualization.min, `${label}.visualization.min`, R_FRAME_CONTRACT_LIMITS.textBytes, false);
        boundedText(visualization.max, `${label}.visualization.max`, R_FRAME_CONTRACT_LIMITS.textBytes, false);
      }
    }
  }
}

export function validateRDatasetStats(stats: DatasetStats, totalRows: number): void {
  if (
    stats.missingRows > totalRows ||
    (stats.duplicateRows !== null && stats.duplicateRows > Math.max(0, totalRows - 1)) ||
    stats.missingCells > totalRows * stats.missingValuesByColumn.length
  ) {
    fail("R kernel dataset statistics exceed the filtered row count.");
  }
  let missingCells = 0;
  for (const [index, entry] of stats.missingValuesByColumn.entries()) {
    boundedText(entry.column, `R kernel dataset stats column ${index}`, maximumVariableNameBytes, true);
    if (entry.count > totalRows) fail("R kernel dataset statistics exceed the filtered row count.");
    missingCells += entry.count;
  }
  if (missingCells !== stats.missingCells) {
    fail("R kernel dataset statistics have inconsistent missing-value totals.");
  }
}

export function validatePage(value: unknown): void {
  const page = exactRecord(value, ["rowOffset", "rowLimit", "columnOffset", "columnLimit", "view"], "R kernel page");
  boundedInteger(page.rowOffset, "page.rowOffset", R_FRAME_CONTRACT_LIMITS.rows);
  boundedInteger(page.rowLimit, "page.rowLimit", R_FRAME_CONTRACT_LIMITS.pageRows);
  boundedInteger(page.columnOffset, "page.columnOffset", R_FRAME_CONTRACT_LIMITS.columns);
  boundedInteger(page.columnLimit, "page.columnLimit", R_FRAME_CONTRACT_LIMITS.pageColumns);
  validateViewQuery(page.view);
}

export function validateSorts(values: unknown, label: string, allowEmpty = true): void {
  if (
    !Array.isArray(values) ||
    (!allowEmpty && values.length === 0) ||
    values.length > R_FRAME_CONTRACT_LIMITS.sortRules
  ) {
    fail("R page sorts exceed the supported limit.");
  }
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    const rule = exactRecord(value, ["column", "direction", "nulls"], `R kernel page sort ${index}`);
    const column = exactRecord(rule.column, ["id", "name"], `R kernel page sort ${index} column`);
    const id = boundedText(column.id, `${label}[${index}].column.id`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false);
    boundedText(column.name, `${label}[${index}].column.name`, maximumVariableNameBytes, true);
    if (seen.has(id)) fail("R page sorts contain a repeated column identity.");
    seen.add(id);
    if (rule.direction !== "asc" && rule.direction !== "desc") fail("R page sort direction is invalid.");
    if (rule.nulls !== "first" && rule.nulls !== "last") fail("R page null placement is invalid.");
  }
}

export function exactRecord(
  value: unknown,
  fields: readonly string[],
  optionalFieldsOrLabel: readonly string[] | string = [],
  suppliedLabel?: string
): Record<string, unknown> {
  const optionalFields = typeof optionalFieldsOrLabel === "string" ? [] : optionalFieldsOrLabel;
  const label =
    typeof optionalFieldsOrLabel === "string" ? optionalFieldsOrLabel : (suppliedLabel ?? "R kernel response");
  if (!isRecord(value)) fail(`${label} must be an object.`);
  const keys = Object.keys(value);
  if (
    fields.some((field) => !Object.prototype.hasOwnProperty.call(value, field)) ||
    keys.some((key) => !fields.includes(key) && !optionalFields.includes(key))
  ) {
    fail(`${label} has invalid fields.`);
  }
  return value;
}

export function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !identifierPattern.test(value)) fail(`${label} must be a canonical UUID.`);
  return value;
}

export function boundedText(value: unknown, label: string, maximumBytes: number, allowEmpty: boolean): string {
  if (
    typeof value !== "string" ||
    (!allowEmpty && value.length === 0) ||
    value.includes("\u0000") ||
    hasUnpairedSurrogate(value)
  ) {
    fail(`${label} must be a bounded string.`);
  }
  if (Buffer.byteLength(value, "utf8") > maximumBytes) fail(`${label} exceeds its UTF-8 byte limit.`);
  return value;
}

export function boundedBase64(value: unknown, label: string, maximumBytes: number): Uint8Array {
  const text = boundedText(value, label, Math.ceil(maximumBytes / 3) * 4, true);
  if (text.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(text)) {
    fail(`${label} must be canonical base64.`);
  }
  const decoded = Buffer.from(text, "base64");
  if (decoded.byteLength > maximumBytes || decoded.toString("base64") !== text) {
    fail(`${label} exceeds its decoded byte limit or is not canonical base64.`);
  }
  return Uint8Array.from(decoded);
}

export function boundedInteger(value: unknown, label: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) {
    fail(`${label} is outside its supported range.`);
  }
  return value;
}

export function boundedSignedInteger(value: unknown, label: string, maximumAbsolute: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || Math.abs(value) > maximumAbsolute) {
    fail(`${label} is outside its supported range.`);
  }
  return value;
}

export function fail(message: string): never {
  throw new TypeError(message);
}
