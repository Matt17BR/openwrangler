import type {
  ColumnReference,
  ColumnSchema,
  ColumnType,
  FillMissingParams,
  FillMissingReplacement,
  TransformSortRule
} from "../../shared/protocol";
import { numericColumnTypes, orderedColumnTypes, portableScalarColumnTypes } from "./operationFieldCompatibility";

export type FillMode =
  | "median"
  | "mean"
  | "mostFrequent"
  | "groupedMedian"
  | "groupedMean"
  | "groupedMostFrequent"
  | "linearInterpolation"
  | "directionalForward"
  | "directionalBackward"
  | "fallbackColumns"
  | "value";

export type FillValueKind = Exclude<
  FillMissingReplacement,
  | { kind: "median" }
  | { kind: "mean" }
  | { kind: "mostFrequent" }
  | { kind: "linearInterpolation" }
  | { kind: "directional" }
  | { kind: "groupedStatistic" }
  | { kind: "fallbackColumns" }
>["kind"];

export const maxFillFallbackColumns = 64;
export const maxFillDirectionalGap = 1_000_000;

const fillValueColumnTypes: ReadonlySet<ColumnType> = new Set([
  "string",
  "integer",
  "float",
  "decimal",
  "boolean",
  "date",
  "datetime",
  "unknown"
]);
const mostFrequentColumnTypes: ReadonlySet<ColumnType> = new Set(["string", "boolean"]);
const interpolationCoordinateColumnTypes: ReadonlySet<ColumnType> = new Set([
  "integer",
  "float",
  "decimal",
  "date",
  "datetime"
]);
export function fillModesForColumn(
  column: ColumnSchema | undefined,
  columns: readonly ColumnSchema[],
  excludedTargetIds: ReadonlySet<string> = new Set(column ? [column.id] : [])
): FillMode[] {
  const fallback =
    fallbackColumnsForTarget(column, columns, excludedTargetIds).length > 0 ? (["fallbackColumns"] as const) : [];
  const grouped = groupedKeyColumnsForTarget(column, columns, excludedTargetIds).length > 0;
  const interpolation =
    interpolationCoordinateColumnsForTarget(column, columns, excludedTargetIds).length > 0
      ? (["linearInterpolation"] as const)
      : [];
  const directional =
    directionalOrderColumnsForTarget(column, columns, excludedTargetIds).length > 0
      ? (["directionalForward", "directionalBackward"] as const)
      : [];
  if (column?.type === "float") {
    return [
      "median",
      "mean",
      ...interpolation,
      ...(grouped ? (["groupedMedian", "groupedMean"] as const) : []),
      ...directional,
      ...fallback,
      "value"
    ];
  }
  if (column && numericColumnTypes.has(column.type)) {
    return ["median", ...(grouped ? (["groupedMedian"] as const) : []), ...directional, ...fallback, "value"];
  }
  if (column && mostFrequentColumnTypes.has(column.type)) {
    return [
      "mostFrequent",
      ...(grouped ? (["groupedMostFrequent"] as const) : []),
      ...directional,
      ...fallback,
      "value"
    ];
  }
  if (column && (column.type === "date" || column.type === "datetime")) return [...directional, ...fallback, "value"];
  if (column && portableScalarColumnTypes.has(column.type)) return [...directional];
  return ["value"];
}

export function fillModesForTargets(targets: readonly ColumnSchema[], columns: readonly ColumnSchema[]): FillMode[] {
  if (targets.length === 0) return [];
  const excludedTargetIds = new Set(targets.map((column) => column.id));
  const lists = targets.map((target) => fillModesForColumn(target, columns, excludedTargetIds));
  let modes = lists[0]!.filter((mode) => lists.every((list) => list.includes(mode)));
  if (modes.includes("fallbackColumns") && targets.some((target) => target.type !== targets[0]!.type)) {
    modes = modes.filter((mode) => mode !== "fallbackColumns");
  }
  if (
    modes.includes("value") &&
    targets.some((target) => fillValueKindForColumn(target.type) !== fillValueKindForColumn(targets[0]!.type))
  ) {
    modes = modes.filter((mode) => mode !== "value");
  }
  return modes;
}

export function isInterpolationCoordinateColumn(column: ColumnSchema): boolean {
  if (!interpolationCoordinateColumnTypes.has(column.type)) return false;
  const rawType = column.rawType.toLowerCase();
  return rawType !== "integer64" && !rawType.includes("int128") && !rawType.includes("hugeint");
}

export function interpolationCoordinateColumnsForTarget(
  target: ColumnSchema | undefined,
  columns: readonly ColumnSchema[],
  excludedTargetIds: ReadonlySet<string> = new Set(target ? [target.id] : [])
): ColumnSchema[] {
  if (target?.type !== "float") return [];
  return columns.filter((column) => !excludedTargetIds.has(column.id) && isInterpolationCoordinateColumn(column));
}

export function defaultFillModeForColumn(column: ColumnSchema | undefined, columns: readonly ColumnSchema[]): FillMode {
  return fillModesForColumn(column, columns)[0]!;
}

export function defaultFillModeForTargets(
  targets: readonly ColumnSchema[],
  columns: readonly ColumnSchema[]
): FillMode | undefined {
  return fillModesForTargets(targets, columns)[0];
}

export function fallbackColumnsForTarget(
  target: ColumnSchema | undefined,
  columns: readonly ColumnSchema[],
  excludedTargetIds: ReadonlySet<string> = new Set(target ? [target.id] : [])
): ColumnSchema[] {
  if (!target || target.type === "unknown") return [];
  return columns.filter((column) => !excludedTargetIds.has(column.id) && column.type === target.type);
}

export function isDirectionalOrderColumn(column: ColumnSchema): boolean {
  return orderedColumnTypes.has(column.type);
}

export function directionalOrderColumnsForTarget(
  target: ColumnSchema | undefined,
  columns: readonly ColumnSchema[],
  excludedTargetIds: ReadonlySet<string> = new Set(target ? [target.id] : [])
): ColumnSchema[] {
  if (!target || !portableScalarColumnTypes.has(target.type)) return [];
  return columns.filter((column) => !excludedTargetIds.has(column.id) && isDirectionalOrderColumn(column));
}

export function isGroupedKeyColumn(column: ColumnSchema): boolean {
  return orderedColumnTypes.has(column.type);
}

export function groupedKeyColumnsForTarget(
  target: ColumnSchema | undefined,
  columns: readonly ColumnSchema[],
  excludedTargetIds: ReadonlySet<string> = new Set(target ? [target.id] : [])
): ColumnSchema[] {
  if (!target) return [];
  return columns.filter((column) => !excludedTargetIds.has(column.id) && isGroupedKeyColumn(column));
}

export function fillTargetColumns(columns: readonly ColumnSchema[]): ColumnSchema[] {
  return columns.filter(
    (column) =>
      fillValueColumnTypes.has(column.type) ||
      (portableScalarColumnTypes.has(column.type) && directionalOrderColumnsForTarget(column, columns).length > 0)
  );
}

export function fillValueKindForColumn(type: ColumnType | undefined): FillValueKind {
  return type === "integer" ||
    type === "float" ||
    type === "decimal" ||
    type === "boolean" ||
    type === "date" ||
    type === "datetime"
    ? type
    : "string";
}

export function fillModeForReplacement(replacement: FillMissingReplacement | undefined): FillMode | undefined {
  if (!replacement) return undefined;
  if (
    replacement.kind === "median" ||
    replacement.kind === "mean" ||
    replacement.kind === "mostFrequent" ||
    replacement.kind === "fallbackColumns"
  ) {
    return replacement.kind;
  }
  if (replacement.kind === "groupedStatistic") {
    return replacement.statistic === "median"
      ? "groupedMedian"
      : replacement.statistic === "mean"
        ? "groupedMean"
        : "groupedMostFrequent";
  }
  if (replacement.kind === "linearInterpolation") return "linearInterpolation";
  if (replacement.kind === "directional") {
    return replacement.direction === "forward" ? "directionalForward" : "directionalBackward";
  }
  return "value";
}

export function explicitFillValueKind(replacement: FillMissingReplacement | undefined): FillValueKind | undefined {
  return replacement &&
    replacement.kind !== "median" &&
    replacement.kind !== "mean" &&
    replacement.kind !== "mostFrequent" &&
    replacement.kind !== "groupedStatistic" &&
    replacement.kind !== "linearInterpolation" &&
    replacement.kind !== "directional" &&
    replacement.kind !== "fallbackColumns"
    ? replacement.kind
    : undefined;
}

export function explicitFillValue(replacement: FillMissingReplacement | undefined): string {
  return explicitFillValueKind(replacement) ? String((replacement as { value: unknown }).value) : "";
}

export function retainDistinctAvailableIds(
  ids: readonly string[],
  availableColumns: readonly ColumnSchema[],
  limit = Number.POSITIVE_INFINITY
): string[] {
  const availableIds = new Set(availableColumns.map((column) => column.id));
  const seen = new Set<string>();
  return ids
    .filter((id) => {
      if (!availableIds.has(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .slice(0, limit);
}

export function normalizeFillNumericValue(kind: FillValueKind, value: string): string {
  const trimmed = value.trim();
  if (kind === "integer") {
    if (!/^[+-]?[0-9]+$/u.test(trimmed)) return trimmed;
    try {
      return BigInt(trimmed).toString();
    } catch {
      return trimmed;
    }
  }
  if (kind !== "float" && kind !== "decimal") return value;
  const match = trimmed.match(/^([+-]?)(?:(\d+)(\.\d*)?|(\.\d+))([eE][+-]?\d+)?$/u);
  if (!match) return trimmed;
  const [, sign, wholeText = "", fractionAfterWhole, fractionOnly, exponent = ""] = match;
  const whole = (wholeText || "0").replace(/^0+(?=\d)/u, "");
  const fraction = fractionOnly !== undefined ? fractionOnly.slice(1) : fractionAfterWhole?.slice(1);
  const coefficient = fraction === undefined ? whole : `${whole}.${fraction || "0"}`;
  return `${sign === "-" ? "-" : ""}${coefficient}${exponent}`;
}

export function buildFillMissingParams(form: FormData, availableColumns: readonly ColumnSchema[]): FillMissingParams {
  const value = (name: string) => String(form.get(name) ?? "");
  const columnReference = (name: string) => referenceForId(value(name), availableColumns);
  const requiredColumnReferences = (name: string, label: string): [ColumnReference, ...ColumnReference[]] => {
    const references = form
      .getAll(name)
      .map(String)
      .map((id) => referenceForId(id, availableColumns));
    if (references.length === 0) throw new Error(`${label} requires at least one compatible column.`);
    if (references.length > 64) throw new Error(`${label} supports at most 64 columns.`);
    if (new Set(references.map((reference) => reference.id)).size !== references.length) {
      throw new Error(`${label} requires distinct columns.`);
    }
    return references as [ColumnReference, ...ColumnReference[]];
  };

  const columns = requiredColumnReferences("columns", "Fill missing values");
  const targetIds = new Set(columns.map((column) => column.id));
  const fillMode = value("fillMode");
  if (fillMode === "median" || fillMode === "mean" || fillMode === "mostFrequent") {
    return { columns, replacement: { kind: fillMode } };
  }
  if (fillMode === "linearInterpolation") {
    const coordinate = columnReference("fillInterpolationCoordinate");
    if (targetIds.has(coordinate.id)) {
      throw new Error("The fill target and interpolation coordinate must be different columns.");
    }
    const maxGap = value("fillInterpolationMaxGap").trim();
    validateGap(maxGap, "Maximum missing cells in a run");
    return {
      columns,
      replacement: {
        kind: "linearInterpolation",
        coordinate,
        ...(maxGap === "" ? {} : { maxGap: Number(maxGap) })
      }
    };
  }
  if (fillMode === "directionalForward" || fillMode === "directionalBackward") {
    const orderColumns = requiredColumnReferences("fillOrderColumn", "Directional fill order");
    if (orderColumns.some((orderColumn) => targetIds.has(orderColumn.id))) {
      throw new Error("A fill target cannot also be one of its calculation-order columns.");
    }
    const directions = form.getAll("fillOrderDirection").map(String);
    const nulls = form.getAll("fillOrderNulls").map(String);
    const maxGap = value("fillMaxGap").trim();
    validateGap(maxGap, "Maximum gap length");
    const orderBy = orderColumns.map((orderColumn, index) => ({
      column: orderColumn,
      direction: directions[index] as TransformSortRule["direction"],
      nulls: nulls[index] as TransformSortRule["nulls"]
    })) as [TransformSortRule, ...TransformSortRule[]];
    return {
      columns,
      replacement: {
        kind: "directional",
        direction: fillMode === "directionalForward" ? "forward" : "backward",
        orderBy,
        ...(maxGap === "" ? {} : { maxGap: Number(maxGap) })
      }
    };
  }
  if (fillMode === "groupedMedian" || fillMode === "groupedMean" || fillMode === "groupedMostFrequent") {
    const keys = requiredColumnReferences("fillGroupKeys", "Grouped fill");
    if (keys.some((key) => targetIds.has(key.id))) {
      throw new Error("A fill target cannot also be one of its group keys.");
    }
    return {
      columns,
      replacement: {
        kind: "groupedStatistic",
        statistic: fillMode === "groupedMedian" ? "median" : fillMode === "groupedMean" ? "mean" : "mostFrequent",
        keys
      }
    };
  }
  if (fillMode === "fallbackColumns") {
    const fallbackColumns = requiredColumnReferences("fallbackColumns", "Fallback-column fill");
    if (fallbackColumns.some((fallback) => targetIds.has(fallback.id))) {
      throw new Error("A fill target cannot also be one of its fallback columns.");
    }
    return { columns, replacement: { kind: "fallbackColumns", columns: fallbackColumns } };
  }

  const replacementKind = value("fillValueKind") as FillValueKind | "";
  if (replacementKind === "") {
    throw new Error("Choose a supported replacement type.");
  }
  const rawValue = value("fillValue");
  return {
    columns,
    replacement: {
      kind: replacementKind,
      value: replacementKind === "boolean" ? rawValue === "true" : normalizeFillNumericValue(replacementKind, rawValue)
    } as FillMissingReplacement
  };
}

function validateGap(value: string, label: string): void {
  if (value !== "" && (!/^[1-9][0-9]*$/u.test(value) || Number(value) > maxFillDirectionalGap)) {
    throw new Error(`${label} must be a whole number from 1 to ${maxFillDirectionalGap.toLocaleString()}.`);
  }
}

function referenceForId(id: string, columns: readonly ColumnSchema[]): ColumnReference {
  const column = columns.find((candidate) => candidate.id === id);
  if (!column) throw new Error("The selected column is no longer available.");
  return { id: column.id, name: column.name };
}
