import {
  aggregationColumnTypes as generatedAggregationColumnTypes,
  operationColumnTypes as generatedOperationColumnTypes
} from "../../shared/operationCatalog.generated";
import type { Aggregation, ColumnSchema, ColumnType, OperationKind } from "../../shared/protocol";

export const numericColumnTypes: ReadonlySet<ColumnType> = new Set(["integer", "float", "decimal"]);
export const textColumnTypes: ReadonlySet<ColumnType> = new Set(["string"]);
export const datetimeColumnTypes: ReadonlySet<ColumnType> = new Set(["date", "datetime"]);
export const portableScalarColumnTypes: ReadonlySet<ColumnType> = new Set([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration",
  "binary"
]);
export const pivotLongerColumnTypes: ReadonlySet<ColumnType> = new Set([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration"
]);

export const orderedColumnTypes: ReadonlySet<ColumnType> = new Set([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "datetime",
  "date",
  "duration"
]);

export type TypeRestrictedOperationKind = Extract<
  OperationKind,
  | "formula"
  | "extractStructFields"
  | "explodeList"
  | "textLength"
  | "oneHotEncode"
  | "multiLabelBinarize"
  | "findReplace"
  | "replaceMatches"
  | "stripText"
  | "splitText"
  | "splitTextColumns"
  | "pivotLonger"
  | "pivotWider"
  | "extractRegexGroup"
  | "capitalizeText"
  | "lowerText"
  | "upperText"
  | "denseRank"
  | "minMaxScale"
  | "roundNumber"
  | "floorNumber"
  | "ceilNumber"
  | "formatDatetime"
  | "extractDatetimePart"
  | "truncateDatetime"
  | "dateDiff"
  | "dateAdd"
  | "convertTimezone"
  | "windowFunction"
  | "binColumn"
  | "groupBy"
  | "byExample"
  | "sliceRows"
  | "combineColumns"
>;

export type AggregationOperation = Aggregation["operation"];

const aggregationOperationOwnership = {
  sum: "sum",
  mean: "mean",
  min: "min",
  max: "max",
  median: "median",
  count: "count",
  nUnique: "nUnique",
  first: "first",
  last: "last"
} as const satisfies { [Operation in AggregationOperation]: Operation };

export const aggregationOperations: readonly AggregationOperation[] = Object.values(aggregationOperationOwnership);

export function compatibleColumns(
  columns: readonly ColumnSchema[],
  allowedTypes: ReadonlySet<ColumnType>
): ColumnSchema[] {
  return columns.filter((column) => allowedTypes.has(column.type));
}

const operationColumnTypeSets = new Map<OperationKind, ReadonlySet<ColumnType>>();
const aggregationColumnTypeSets = new Map<string, ReadonlySet<ColumnType>>();

function generatedColumnTypes(
  map: Readonly<Partial<Record<OperationKind, readonly ColumnType[]>>>,
  cache: Map<OperationKind, ReadonlySet<ColumnType>>,
  kind: OperationKind
): ReadonlySet<ColumnType> | undefined {
  const cached = cache.get(kind);
  if (cached) return cached;
  const types = map[kind];
  if (!types) return undefined;
  const frozen = new Set(types);
  cache.set(kind, frozen);
  return frozen;
}

export function operationColumnTypes(kind: TypeRestrictedOperationKind): ReadonlySet<ColumnType> {
  const types = generatedColumnTypes(generatedOperationColumnTypes, operationColumnTypeSets, kind);
  return types ?? unsupportedTypeRestrictedOperation(kind);
}

export function isAggregationOperation(value: string): value is AggregationOperation {
  return (aggregationOperations as readonly string[]).includes(value);
}

export function aggregationColumnTypes(operation: AggregationOperation): ReadonlySet<ColumnType> {
  const cached = aggregationColumnTypeSets.get(operation);
  if (cached) return cached;
  const types = generatedAggregationColumnTypes[operation];
  if (!types) return unsupportedAggregationOperation(operation);
  const frozen = new Set(types);
  aggregationColumnTypeSets.set(operation, frozen);
  return frozen;
}

function unsupportedTypeRestrictedOperation(kind: string): never {
  throw new Error(`Unsupported type-restricted operation: ${String(kind)}`);
}

function unsupportedAggregationOperation(operation: string): never {
  throw new Error(`Unsupported aggregation operation: ${String(operation)}`);
}
