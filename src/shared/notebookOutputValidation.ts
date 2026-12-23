import type { GridPage, RowAxis, SessionMetadata } from "./protocol.generated";
import { hasExactKeys, isRecord } from "./runtimeGuards";

type UnknownRecord = Record<string, unknown>;
type ValueGuard = (value: unknown) => boolean;

const COLUMN_TYPES = new Set<string>([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration",
  "binary",
  "list",
  "struct",
  "unknown"
]);
const CELL_KINDS = new Set<string>([
  "null",
  "nan",
  "infinity",
  "boolean",
  "number",
  "integer",
  "string",
  "decimal",
  "datetime",
  "date",
  "duration",
  "binary",
  "list",
  "struct",
  "unknown"
]);
const MAX_ROW_LABEL_CODE_POINTS = 1_024;
const METADATA_REQUIRED_KEYS = [
  "protocolVersion",
  "sessionId",
  "revision",
  "backend",
  "mode",
  "source",
  "capabilities",
  "shape",
  "filteredShape",
  "schema",
  "filterModel",
  "steps"
] as const;
const METADATA_OPTIONAL_KEYS = [
  "latestStepInputSchema",
  "draftStep",
  "draftReplacesStepId",
  "stats",
  "rDataframeFlavor",
  "rLibrary",
  "rowAxis",
  "canRedo"
] as const;
const CAPABILITY_REQUIRED_KEYS = [
  "editable",
  "lazy",
  "cancel",
  "exportCsv",
  "exportParquet",
  "notebookInsert"
] as const;
const CAPABILITY_OPTIONAL_KEYS = [
  "exportJsonl",
  "exportExcel",
  "exportFeather",
  "documentInsert",
  "filter",
  "sort",
  "profile",
  "columnValues",
  "find",
  "pairAnalysis",
  "dataHealth",
  "supportedOperations"
] as const;

export function isSavedNotebookMetadata(value: unknown): value is SessionMetadata {
  const candidate = exactRecord(value, METADATA_REQUIRED_KEYS, METADATA_OPTIONAL_KEYS);
  if (
    candidate === undefined ||
    candidate.protocolVersion !== 5 ||
    !isString(candidate.sessionId) ||
    !isNonNegativeInteger(candidate.revision) ||
    !isOneOf(candidate.backend, ["polars", "duckdb", "pandas"]) ||
    hasOwn(candidate, "rDataframeFlavor") ||
    hasOwn(candidate, "rLibrary") ||
    !isOneOf(candidate.mode, ["viewing", "editing"])
  ) {
    return false;
  }
  const backend = candidate.backend as string;
  return (
    isSavedNotebookSource(candidate.source, backend) &&
    isSavedSourceCapabilities(candidate.capabilities) &&
    isSavedShape(candidate.shape) &&
    isSavedShape(candidate.filteredShape) &&
    isColumnSchemaArray(candidate.schema) &&
    (backend === "pandas" ? isRowAxis(candidate.rowAxis) : !hasOwn(candidate, "rowAxis")) &&
    isSavedFilterModel(candidate.filterModel) &&
    Array.isArray(candidate.steps) &&
    candidate.steps.length === 0 &&
    !hasOwn(candidate, "latestStepInputSchema") &&
    !hasOwn(candidate, "draftStep") &&
    !hasOwn(candidate, "draftReplacesStepId") &&
    optional(candidate, "canRedo", isBoolean) &&
    optional(candidate, "stats", isDatasetStats)
  );
}

export function isSavedNotebookGridPage(value: unknown, metadata: SessionMetadata): value is GridPage {
  const candidate = exactRecord(value, ["offset", "limit", "totalRows", "columnIds", "rows"]);
  if (candidate === undefined) return false;
  const columnIds = candidate.columnIds;
  const rows = candidate.rows;
  if (
    !isNonNegativeInteger(candidate.offset) ||
    !isPositiveInteger(candidate.limit) ||
    !isNonNegativeInteger(candidate.totalRows) ||
    !Array.isArray(columnIds) ||
    !columnIds.every(isNonEmptyString) ||
    new Set(columnIds).size !== columnIds.length ||
    columnIds.length !== metadata.schema.length ||
    !columnIds.every((columnId, position) => columnId === metadata.schema[position]?.id) ||
    metadata.filteredShape.rows !== candidate.totalRows ||
    !Array.isArray(rows) ||
    rows.length > candidate.limit ||
    candidate.offset + rows.length > candidate.totalRows
  ) {
    return false;
  }
  const rowAxis = metadata.rowAxis;
  return rows.every((row, position) =>
    isSavedDataRow(row, columnIds.length, rowAxis, Number(candidate.offset) + position)
  );
}

function exactRecord(
  value: unknown,
  required: readonly string[],
  optionalKeys: readonly string[] = []
): UnknownRecord | undefined {
  if (!hasExactKeys(value, required, optionalKeys)) return undefined;
  return value;
}

function hasOwn(record: UnknownRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function optional(record: UnknownRecord, key: string, guard: ValueGuard): boolean {
  return !hasOwn(record, key) || guard(record[key]);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1;
}

function isOneOf(value: unknown, values: readonly string[]): boolean {
  return typeof value === "string" && values.includes(value);
}

function isSetMember(value: unknown, values: ReadonlySet<string>): value is string {
  return typeof value === "string" && values.has(value);
}

function hasAtMostCodePoints(value: string, maximum: number): boolean {
  let count = 0;
  for (const _character of value) {
    count += 1;
    if (count > maximum) return false;
  }
  return true;
}

function isSavedNotebookSource(value: unknown, backend: string): boolean {
  const candidate = exactRecord(
    value,
    ["kind", "label"],
    ["path", "uri", "variableName", "importOptions", "duckdbConnection"]
  );
  if (candidate === undefined || candidate.kind !== "notebookOutput" || !isNonEmptyString(candidate.label)) {
    return false;
  }
  if (hasOwn(candidate, "path") || hasOwn(candidate, "uri") || hasOwn(candidate, "importOptions")) return false;
  if (!optional(candidate, "variableName", isString)) return false;
  if (!optional(candidate, "duckdbConnection", isDuckDBConnectionSource)) return false;
  return candidate.duckdbConnection === undefined || backend === "duckdb";
}

function isDuckDBConnectionSource(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === "default") return exactRecord(value, ["kind"]) !== undefined;
  const candidate = exactRecord(value, ["kind", "name"]);
  return (
    candidate !== undefined &&
    candidate.kind === "variable" &&
    isNonEmptyString(candidate.name) &&
    Array.from(candidate.name).length <= 128
  );
}

function isSavedSourceCapabilities(value: unknown): boolean {
  const candidate = exactRecord(value, CAPABILITY_REQUIRED_KEYS, CAPABILITY_OPTIONAL_KEYS);
  return (
    candidate !== undefined &&
    isBoolean(candidate.editable) &&
    isBoolean(candidate.lazy) &&
    isBoolean(candidate.cancel) &&
    isBoolean(candidate.exportCsv) &&
    isBoolean(candidate.exportParquet) &&
    isBoolean(candidate.notebookInsert) &&
    optional(candidate, "exportJsonl", isBoolean) &&
    optional(candidate, "exportExcel", isBoolean) &&
    optional(candidate, "exportFeather", isBoolean) &&
    optional(candidate, "documentInsert", isBoolean) &&
    optional(candidate, "filter", isBoolean) &&
    optional(candidate, "sort", isBoolean) &&
    optional(candidate, "profile", isBoolean) &&
    optional(candidate, "columnValues", isBoolean) &&
    optional(candidate, "find", isBoolean) &&
    optional(candidate, "pairAnalysis", isBoolean) &&
    optional(candidate, "dataHealth", isBoolean) &&
    !hasOwn(candidate, "supportedOperations")
  );
}

function isSavedShape(value: unknown): boolean {
  const candidate = exactRecord(value, ["rows", "columns"]);
  return candidate !== undefined && isNonNegativeInteger(candidate.rows) && isNonNegativeInteger(candidate.columns);
}

function isColumnSchemaArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const identities = new Set<string>();
  return value.every((column, position) => {
    const candidate = exactRecord(column, ["id", "name", "position", "rawType", "type", "nullable"]);
    if (
      candidate === undefined ||
      !isNonEmptyString(candidate.id) ||
      !isString(candidate.name) ||
      candidate.position !== position ||
      !isString(candidate.rawType) ||
      !isSetMember(candidate.type, COLUMN_TYPES) ||
      !isBoolean(candidate.nullable) ||
      identities.has(candidate.id)
    ) {
      return false;
    }
    identities.add(candidate.id);
    return true;
  });
}

function isRowAxis(value: unknown): value is RowAxis {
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

function isSavedFilterModel(value: unknown): boolean {
  const candidate = exactRecord(value, ["filters", "sort"], ["logic"]);
  return (
    candidate !== undefined &&
    optional(candidate, "logic", (logic) => isOneOf(logic, ["and", "or"])) &&
    Array.isArray(candidate.filters) &&
    candidate.filters.length === 0 &&
    Array.isArray(candidate.sort) &&
    candidate.sort.length === 0
  );
}

function isDatasetStats(value: unknown): boolean {
  const candidate = exactRecord(value, ["missingCells", "missingRows", "duplicateRows", "missingValuesByColumn"]);
  return (
    candidate !== undefined &&
    isNonNegativeInteger(candidate.missingCells) &&
    isNonNegativeInteger(candidate.missingRows) &&
    (candidate.duplicateRows === null || isNonNegativeInteger(candidate.duplicateRows)) &&
    Array.isArray(candidate.missingValuesByColumn) &&
    candidate.missingValuesByColumn.every((entry) => {
      const missing = exactRecord(entry, ["column", "count"]);
      return missing !== undefined && isString(missing.column) && isNonNegativeInteger(missing.count);
    })
  );
}

function isSavedDataRow(
  value: unknown,
  expectedWidth: number,
  rowAxis: RowAxis | undefined,
  expectedRowNumber: number
): boolean {
  const candidate = exactRecord(value, ["id", "rowNumber", "values"], ["rowLabel"]);
  if (
    candidate === undefined ||
    !isString(candidate.id) ||
    !isNonNegativeInteger(candidate.rowNumber) ||
    candidate.rowNumber !== expectedRowNumber ||
    !Array.isArray(candidate.values) ||
    candidate.values.length !== expectedWidth ||
    !candidate.values.every(isSavedCellValue)
  ) {
    return false;
  }
  const rowLabelPresent = hasOwn(candidate, "rowLabel");
  if (
    rowLabelPresent &&
    (!isString(candidate.rowLabel) || !hasAtMostCodePoints(candidate.rowLabel, MAX_ROW_LABEL_CODE_POINTS))
  ) {
    return false;
  }
  if (rowAxis === undefined) return true;
  return rowAxis.kind === "positional" ? !rowLabelPresent : rowLabelPresent;
}

function isSavedCellValue(value: unknown): boolean {
  const candidate = exactRecord(value, ["kind", "display", "isNull", "isNaN"], ["raw", "sign"]);
  return (
    candidate !== undefined &&
    isSetMember(candidate.kind, CELL_KINDS) &&
    isString(candidate.display) &&
    isBoolean(candidate.isNull) &&
    isBoolean(candidate.isNaN) &&
    optional(candidate, "sign", (sign) => sign === -1 || sign === 1)
  );
}
