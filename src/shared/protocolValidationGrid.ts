import type {
  CellValue,
  ColumnSchema,
  ColumnSummary,
  DataDiff,
  GridPage,
  LiveGridPage,
  RowAxis,
  SessionMetadata
} from "./protocol.generated";
import { compareExactNumericExtremumCells, isExactNumericExtremumCell } from "./exactNumericExtrema";
import { isExactNumericSummaryCell, isExactNumericZeroCell } from "./numericSummary";
import { isRecord } from "./runtimeGuards";
import { hasAtMostViewValueTextCodePoints } from "./viewValueLimits";
import {
  COLUMN_TYPES,
  MAX_ROW_LABEL_CODE_POINTS,
  exactRecord,
  hasAtMostCodePoints,
  isArrayOf,
  isBoolean,
  isCellValue,
  isEnumMember,
  isFiniteNumber,
  isJsonValue,
  isNonEmptyString,
  isNonNegativeInteger,
  isNullableString,
  isOneOf,
  isPositiveInteger,
  isString,
  isUniqueNonEmptyStringArray,
  optional,
  type UnknownRecord
} from "./protocolValidationPrimitives";

export function isGridPage(value: unknown, schema?: readonly ColumnSchema[]): boolean {
  const candidate = exactRecord(value, ["offset", "limit", "totalRows", "columnIds", "rows"]);
  if (candidate === undefined) return false;
  const columnIds = candidate.columnIds;
  const rows = candidate.rows;
  if (
    !isNonNegativeInteger(candidate.offset) ||
    !isPositiveInteger(candidate.limit) ||
    !isNonNegativeInteger(candidate.totalRows) ||
    !isUniqueNonEmptyStringArray(columnIds) ||
    !Array.isArray(rows) ||
    rows.length > candidate.limit
  ) {
    return false;
  }
  if (schema !== undefined && !isOrderedSchemaProjection(columnIds, schema)) return false;
  return (
    candidate.offset + rows.length <= candidate.totalRows &&
    rows.every(
      (row, position) => isDataRow(row, columnIds.length) && row.rowNumber === Number(candidate.offset) + position
    )
  );
}

export function isLiveGridPageForMetadata(value: unknown, metadata: SessionMetadata): value is LiveGridPage {
  if (!isGridPageForRowAxis(value, metadata.schema, metadata.rowAxis)) return false;
  return metadata.filteredShape.rows === (value as { totalRows: number }).totalRows;
}

export function isGridPageForRowAxis(
  value: unknown,
  schema: readonly ColumnSchema[],
  rowAxis: RowAxis | undefined
): value is GridPage {
  if (!isGridPage(value, schema)) return false;
  if (rowAxis === undefined) return true;
  const rows = (value as { rows: Array<{ rowLabel?: string }> }).rows;
  return rowAxis.kind === "positional"
    ? rows.every((row) => row.rowLabel === undefined)
    : rows.every((row) => row.rowLabel !== undefined);
}

export function isRowAxis(value: unknown): value is RowAxis {
  const candidate = exactRecord(value, ["kind", "levelNames"]);
  if (
    candidate === undefined ||
    !isOneOf(candidate.kind, ["positional", "index", "multiIndex"]) ||
    !Array.isArray(candidate.levelNames) ||
    candidate.levelNames.length > 64 ||
    !candidate.levelNames.every(
      (name) => name === null || (isString(name) && hasAtMostCodePoints(name, MAX_ROW_LABEL_CODE_POINTS))
    )
  ) {
    return false;
  }
  if (candidate.kind === "positional") return candidate.levelNames.length === 0;
  if (candidate.kind === "index") return candidate.levelNames.length === 1;
  return candidate.levelNames.length >= 2;
}

function isDataRow(value: unknown, expectedWidth?: number): boolean {
  const candidate = exactRecord(value, ["id", "rowNumber", "values"], ["rowLabel"]);
  if (candidate === undefined) return false;
  const values = candidate.values;
  if (!Array.isArray(values) || !values.every(isCellValue)) return false;
  return (
    isString(candidate.id) &&
    isNonNegativeInteger(candidate.rowNumber) &&
    optional(
      candidate,
      "rowLabel",
      (rowLabel) => isString(rowLabel) && hasAtMostCodePoints(rowLabel, MAX_ROW_LABEL_CODE_POINTS)
    ) &&
    (expectedWidth === undefined || values.length === expectedWidth)
  );
}

function isOrderedSchemaProjection(columnIds: readonly string[], schema: readonly ColumnSchema[]): boolean {
  if (columnIds.length === 0) return true;
  const firstIndex = schema.findIndex((column) => column.id === columnIds[0]);
  return (
    firstIndex >= 0 &&
    firstIndex + columnIds.length <= schema.length &&
    columnIds.every((columnId, index) => schema[firstIndex + index]?.id === columnId)
  );
}

function isColumnSummary(value: unknown): boolean {
  const candidate = exactRecord(
    value,
    ["columnId", "column", "type", "rawType", "totalCount", "nullCount", "nanCount", "topValues"],
    ["distinctCount", "numeric", "text", "visualization"]
  );
  if (!(
    candidate !== undefined &&
    isNonEmptyString(candidate.columnId) &&
    isString(candidate.column) &&
    isEnumMember(candidate.type, COLUMN_TYPES) &&
    isString(candidate.rawType) &&
    isNonNegativeInteger(candidate.totalCount) &&
    isNonNegativeInteger(candidate.nullCount) &&
    isNonNegativeInteger(candidate.nanCount) &&
    optional(candidate, "distinctCount", isNonNegativeInteger) &&
    optional(candidate, "numeric", (numeric) =>
      isNumericSummary(
        numeric,
        candidate.type,
        (candidate.totalCount as number) - (candidate.nullCount as number) - (candidate.nanCount as number)
      )
    ) &&
    optional(candidate, "visualization", isColumnVisualization) &&
    isArrayOf(candidate.topValues, isValueCount)
  )) {
    return false;
  }
  if ((candidate.nullCount as number) + (candidate.nanCount as number) > (candidate.totalCount as number)) {
    return false;
  }
  const hasNumeric = Object.prototype.hasOwnProperty.call(candidate, "numeric");
  const requiresNumeric = candidate.type === "integer" || candidate.type === "float" || candidate.type === "decimal";
  if ((requiresNumeric && !hasNumeric) || (hasNumeric && !requiresNumeric && candidate.type !== "duration")) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(candidate, "text")) {
    return true;
  }
  return (
    candidate.type === "string" &&
    isTextSummary(candidate.text, candidate.totalCount - candidate.nullCount - candidate.nanCount)
  );
}

export function isColumnSummaryArray(value: unknown, schema?: readonly ColumnSchema[]): value is ColumnSummary[] {
  if (!Array.isArray(value) || !value.every(isColumnSummary)) return false;
  const summaries = value as ColumnSummary[];
  const columnIds = summaries.map((summary) => summary.columnId);
  if (new Set(columnIds).size !== columnIds.length) return false;
  if (!schema) return true;
  const schemaById = new Map(schema.map((column) => [column.id, column]));
  return summaries.every((summary) => {
    const column = schemaById.get(summary.columnId);
    return (
      column !== undefined &&
      column.name === summary.column &&
      column.type === summary.type &&
      column.rawType === summary.rawType
    );
  });
}

function isNumericSummary(value: unknown, columnType: unknown, valueCount: number): boolean {
  const candidate = exactRecord(
    value,
    [],
    ["min", "max", "mean", "median", "q1", "q3", "std", "sum", "exactMin", "exactMax", "exactSum"]
  );
  if (
    candidate === undefined ||
    !Number.isInteger(valueCount) ||
    valueCount < 0 ||
    !optional(candidate, "min", isFiniteNumber) ||
    !optional(candidate, "max", isFiniteNumber) ||
    !optional(candidate, "mean", isFiniteNumber) ||
    !optional(candidate, "median", isFiniteNumber) ||
    !optional(candidate, "q1", isFiniteNumber) ||
    !optional(candidate, "q3", isFiniteNumber) ||
    !optional(candidate, "std", isFiniteNumber) ||
    !optional(candidate, "sum", isFiniteNumber) ||
    (isFiniteNumber(candidate.q1) &&
      isFiniteNumber(candidate.q3) &&
      (candidate.q1 > candidate.q3 ||
        (isFiniteNumber(candidate.min) && candidate.q1 < candidate.min) ||
        (isFiniteNumber(candidate.max) && candidate.q3 > candidate.max)))
  ) {
    return false;
  }

  const exactType = columnType === "integer" || columnType === "decimal" ? columnType : undefined;
  const hasExactSum = Object.prototype.hasOwnProperty.call(candidate, "exactSum");
  if (hasExactSum && (!exactType || !isExactNumericSummaryCell(candidate.exactSum, exactType))) return false;
  if (valueCount === 0) {
    if (candidate.sum !== 0) return false;
    if (exactType && (!hasExactSum || !isExactNumericZeroCell(candidate.exactSum as CellValue, exactType))) {
      return false;
    }
  }

  const hasExactMin = Object.prototype.hasOwnProperty.call(candidate, "exactMin");
  const hasExactMax = Object.prototype.hasOwnProperty.call(candidate, "exactMax");
  if (!hasExactMin && !hasExactMax) return true;
  if (!hasExactMin || !hasExactMax || (columnType !== "integer" && columnType !== "decimal")) return false;
  if (
    !isExactNumericExtremum(candidate.exactMin, columnType) ||
    !isExactNumericExtremum(candidate.exactMax, columnType)
  ) {
    return false;
  }

  try {
    return compareExactNumericExtremumCells(candidate.exactMin, candidate.exactMax, columnType) <= 0;
  } catch {
    return false;
  }
}

function isExactNumericExtremum(value: unknown, columnType: "integer" | "decimal"): value is CellValue {
  return isExactNumericExtremumCell(value, columnType);
}

function isTextSummary(value: unknown, valueCount: number): boolean {
  const candidate = exactRecord(value, ["emptyCount"], ["minLength", "maxLength", "meanLength"]);
  if (
    candidate === undefined ||
    !isNonNegativeInteger(candidate.emptyCount) ||
    !Number.isInteger(valueCount) ||
    valueCount < 0 ||
    candidate.emptyCount > valueCount
  ) {
    return false;
  }

  const lengthKeys = ["minLength", "maxLength", "meanLength"] as const;
  const presentLengthCount = lengthKeys.filter((key) => Object.prototype.hasOwnProperty.call(candidate, key)).length;
  if (presentLengthCount === 0) {
    return valueCount === 0 && candidate.emptyCount === 0;
  }
  if (presentLengthCount !== lengthKeys.length || valueCount === 0) {
    return false;
  }

  const { minLength, maxLength, meanLength } = candidate;
  if (
    !isNonNegativeInteger(minLength) ||
    !isNonNegativeInteger(maxLength) ||
    !isFiniteNumber(meanLength) ||
    meanLength < 0 ||
    minLength > maxLength ||
    meanLength < minLength ||
    meanLength > maxLength
  ) {
    return false;
  }
  if (candidate.emptyCount > 0 !== (minLength === 0)) {
    return false;
  }
  if (candidate.emptyCount === valueCount) {
    return minLength === 0 && maxLength === 0 && meanLength === 0;
  }
  return maxLength > 0 && meanLength > 0;
}

export function isColumnVisualization(value: unknown): boolean {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "numeric": {
      const candidate = exactRecord(value, ["kind", "bins"]);
      return candidate !== undefined && isArrayOf(candidate.bins, isNumericBin);
    }
    case "categorical": {
      const candidate = exactRecord(value, ["kind", "categories", "otherCount"]);
      return (
        candidate !== undefined &&
        isArrayOf(candidate.categories, isValueCount) &&
        isNonNegativeInteger(candidate.otherCount)
      );
    }
    case "boolean": {
      const candidate = exactRecord(value, ["kind", "trueCount", "falseCount"]);
      return (
        candidate !== undefined &&
        isNonNegativeInteger(candidate.trueCount) &&
        isNonNegativeInteger(candidate.falseCount)
      );
    }
    case "datetime": {
      const candidate = exactRecord(value, ["kind"], ["min", "max"]);
      return (
        candidate !== undefined &&
        optional(candidate, "min", isNullableString) &&
        optional(candidate, "max", isNullableString)
      );
    }
    default:
      return false;
  }
}

function isNumericBin(value: unknown): boolean {
  const candidate = exactRecord(value, ["min", "max", "count"]);
  return (
    candidate !== undefined &&
    isFiniteNumber(candidate.min) &&
    isFiniteNumber(candidate.max) &&
    isNonNegativeInteger(candidate.count)
  );
}

export function isValueCount(value: unknown): boolean {
  const candidate = exactRecord(value, ["value", "count"], ["selectionValue"]);
  return (
    candidate !== undefined &&
    isString(candidate.value) &&
    isNonNegativeInteger(candidate.count) &&
    optional(candidate, "selectionValue", (selection) => selection === null || isTypedSelectionToken(selection))
  );
}

export function isTypedSelectionToken(value: unknown): boolean {
  const candidate = exactRecord(value, ["kind", "version", "columnType", "cell"]);
  return (
    candidate !== undefined &&
    candidate.kind === "typedSelection" &&
    candidate.version === 1 &&
    isEnumMember(candidate.columnType, COLUMN_TYPES) &&
    isCellValue(candidate.cell) &&
    isCompatibleTypedSelectionCell(candidate.columnType as string, candidate.cell)
  );
}

function isCompatibleTypedSelectionCell(columnType: string, value: unknown): boolean {
  const cell = value as UnknownRecord;
  if (
    cell.isNull !== false ||
    cell.isNaN !== false ||
    typeof cell.display !== "string" ||
    !hasAtMostViewValueTextCodePoints(cell.display) ||
    !Object.prototype.hasOwnProperty.call(cell, "raw") ||
    !isJsonValue(cell.raw)
  ) {
    return false;
  }
  if (typeof cell.raw === "string" && !hasAtMostViewValueTextCodePoints(cell.raw)) return false;

  const compatibleKinds: Readonly<Record<string, readonly string[]>> = {
    string: ["string", "integer", "number", "infinity", "boolean", "decimal", "datetime", "date", "duration"],
    integer: ["integer"],
    float: ["integer", "number", "infinity"],
    decimal: ["decimal"],
    boolean: ["boolean"],
    date: ["date"],
    datetime: ["datetime"],
    duration: ["duration"],
    binary: [],
    list: [],
    struct: [],
    unknown: []
  };
  if (!compatibleKinds[columnType]?.includes(String(cell.kind))) return false;

  switch (cell.kind) {
    case "string":
    case "decimal":
    case "date":
    case "datetime":
      return typeof cell.raw === "string";
    case "integer":
      return (
        (typeof cell.raw === "number" && Number.isSafeInteger(cell.raw)) ||
        (typeof cell.raw === "string" && /^[+-]?\d+$/u.test(cell.raw))
      );
    case "number":
      return typeof cell.raw === "number" && Number.isFinite(cell.raw);
    case "infinity":
      return cell.raw === null && (cell.sign === -1 || cell.sign === 1);
    case "boolean":
      return typeof cell.raw === "boolean";
    case "duration":
      return (
        (typeof cell.raw === "number" && Number.isFinite(cell.raw)) ||
        (typeof cell.raw === "string" && cell.raw.length > 0)
      );
    default:
      return false;
  }
}

export function isDatasetStats(value: unknown): boolean {
  const candidate = exactRecord(value, ["missingCells", "missingRows", "duplicateRows", "missingValuesByColumn"]);
  return (
    candidate !== undefined &&
    isNonNegativeInteger(candidate.missingCells) &&
    isNonNegativeInteger(candidate.missingRows) &&
    (candidate.duplicateRows === null || isNonNegativeInteger(candidate.duplicateRows)) &&
    isArrayOf(candidate.missingValuesByColumn, isMissingValueCount)
  );
}

function isMissingValueCount(value: unknown): boolean {
  const candidate = exactRecord(value, ["column", "count"]);
  return candidate !== undefined && isString(candidate.column) && isNonNegativeInteger(candidate.count);
}

export function isDataDiff(value: unknown, outputSchema?: readonly ColumnSchema[]): value is DataDiff {
  const candidate = exactRecord(value, [
    "addedRows",
    "removedRows",
    "addedColumns",
    "removedColumns",
    "changedCells",
    "cells",
    "truncated"
  ]);
  return (
    candidate !== undefined &&
    isNonNegativeInteger(candidate.addedRows) &&
    isNonNegativeInteger(candidate.removedRows) &&
    isArrayOf(candidate.addedColumns, isString) &&
    isArrayOf(candidate.removedColumns, isString) &&
    isNonNegativeInteger(candidate.changedCells) &&
    isArrayOf(candidate.cells, (cell) => isCellDiff(cell, outputSchema)) &&
    isBoolean(candidate.truncated)
  );
}

function isCellDiff(value: unknown, outputSchema?: readonly ColumnSchema[]): boolean {
  const candidate = exactRecord(value, ["rowNumber", "columnId", "column", "before", "after"]);
  if (!(
    candidate !== undefined &&
    isNonNegativeInteger(candidate.rowNumber) &&
    isNonEmptyString(candidate.columnId) &&
    isString(candidate.column) &&
    (candidate.before === null || isCellValue(candidate.before)) &&
    (candidate.after === null || isCellValue(candidate.after))
  )) {
    return false;
  }
  return (
    outputSchema === undefined ||
    outputSchema.some((column) => column.id === candidate.columnId && column.name === candidate.column)
  );
}
