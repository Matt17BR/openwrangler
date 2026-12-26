import type { CellValue, ColumnSchema, ColumnSummary, LiveGridPage } from "../../shared/protocol";

export interface SelectedNumericRange {
  readonly columnId: string;
  readonly min: number;
  readonly max: number;
}

export interface ColumnFormattingStats {
  readonly min: number;
  readonly max: number;
  readonly lower?: number;
  readonly upper?: number;
}

export interface CellNumericFormatting {
  readonly heatmapIntensity: number | undefined;
  readonly outlier: boolean;
  readonly inlineBarRatio: number | undefined;
}

export function computeSelectedNumericRange(
  schema: readonly ColumnSchema[],
  rows: LiveGridPage["rows"],
  pageColumnPositionById: ReadonlyMap<string, number>,
  summaries: readonly ColumnSummary[],
  selectedColumnId: string | undefined
): SelectedNumericRange | undefined {
  if (!selectedColumnId) return undefined;
  const column = schema.find((candidate) => candidate.id === selectedColumnId);
  if (!column || (column.type !== "integer" && column.type !== "float" && column.type !== "decimal")) {
    return undefined;
  }
  const summary = summaries.find((candidate) => candidate.columnId === selectedColumnId);
  if (
    summary?.numeric &&
    typeof summary.numeric.min === "number" &&
    typeof summary.numeric.max === "number" &&
    Number.isFinite(summary.numeric.min) &&
    Number.isFinite(summary.numeric.max) &&
    summary.numeric.max > summary.numeric.min
  ) {
    return { columnId: selectedColumnId, min: summary.numeric.min, max: summary.numeric.max };
  }
  const localPosition = pageColumnPositionById.get(selectedColumnId);
  if (localPosition === undefined) return undefined;
  let min = Infinity;
  let max = -Infinity;
  for (const row of rows) {
    const value = row.values[localPosition];
    if (value?.kind === "number" && typeof value.raw === "number" && Number.isFinite(value.raw)) {
      if (value.raw < min) min = value.raw;
      if (value.raw > max) max = value.raw;
    }
  }
  return Number.isFinite(min) && Number.isFinite(max) && max > min
    ? { columnId: selectedColumnId, min, max }
    : undefined;
}

export function computeConditionalFormattingByColumn(
  schema: readonly ColumnSchema[],
  rows: LiveGridPage["rows"],
  pageColumnPositionById: ReadonlyMap<string, number>,
  summaries: readonly ColumnSummary[],
  heatmapColumnIds: ReadonlySet<string>,
  outlierColumnIds: ReadonlySet<string>
): Map<string, ColumnFormattingStats> {
  const formatting = new Map<string, ColumnFormattingStats>();
  for (const column of schema) {
    if (
      (column.type !== "integer" && column.type !== "float" && column.type !== "decimal") ||
      (!heatmapColumnIds.has(column.id) && !outlierColumnIds.has(column.id))
    ) {
      continue;
    }
    const numeric = summaries.find((candidate) => candidate.columnId === column.id)?.numeric;
    let min = numeric?.min;
    let max = numeric?.max;
    let lower: number | undefined;
    let upper: number | undefined;
    const q1 = numeric?.q1;
    const q3 = numeric?.q3;
    if (typeof q1 === "number" && typeof q3 === "number" && Number.isFinite(q1) && Number.isFinite(q3) && q3 > q1) {
      const iqr = q3 - q1;
      lower = q1 - 1.5 * iqr;
      upper = q3 + 1.5 * iqr;
    } else if (
      typeof numeric?.mean === "number" &&
      typeof numeric?.std === "number" &&
      Number.isFinite(numeric.mean) &&
      Number.isFinite(numeric.std) &&
      numeric.std > 0
    ) {
      lower = numeric.mean - 3 * numeric.std;
      upper = numeric.mean + 3 * numeric.std;
    }
    if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max)) {
      const localPosition = pageColumnPositionById.get(column.id);
      if (localPosition !== undefined) {
        let scannedMin = Infinity;
        let scannedMax = -Infinity;
        const localValues: number[] = [];
        for (const row of rows) {
          const value = row.values[localPosition];
          if (value && !value.isNull && !value.isNaN && typeof value.raw === "number" && Number.isFinite(value.raw)) {
            localValues.push(value.raw);
            if (value.raw < scannedMin) scannedMin = value.raw;
            if (value.raw > scannedMax) scannedMax = value.raw;
          }
        }
        if (Number.isFinite(scannedMin) && Number.isFinite(scannedMax)) {
          min = scannedMin;
          max = scannedMax;
        }
        if (lower === undefined && localValues.length >= 2) {
          const mean = localValues.reduce((total, value) => total + value, 0) / localValues.length;
          const variance =
            localValues.reduce((total, value) => total + (value - mean) ** 2, 0) / (localValues.length - 1);
          const std = Math.sqrt(variance);
          if (std > 0) {
            lower = mean - 3 * std;
            upper = mean + 3 * std;
          }
        }
      }
    }
    if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max)) {
      continue;
    }
    formatting.set(column.id, {
      min,
      max,
      ...(lower === undefined ? {} : { lower }),
      ...(upper === undefined ? {} : { upper })
    });
  }
  return formatting;
}

export function computeCellNumericFormatting(
  columnId: string,
  cell: CellValue | undefined,
  formatting: ColumnFormattingStats | undefined,
  heatmapColumnIds: ReadonlySet<string>,
  outlierColumnIds: ReadonlySet<string>,
  selectedNumericRange: SelectedNumericRange | undefined
): CellNumericFormatting {
  const numericValue =
    cell && !cell.isNull && !cell.isNaN && typeof cell.raw === "number" && Number.isFinite(cell.raw)
      ? cell.raw
      : undefined;
  const heatmapIntensity =
    formatting && numericValue !== undefined && heatmapColumnIds.has(columnId)
      ? formatting.max > formatting.min
        ? Math.max(0, Math.min(1, (numericValue - formatting.min) / (formatting.max - formatting.min)))
        : 0.5
      : undefined;
  const outlier =
    formatting !== undefined &&
    numericValue !== undefined &&
    outlierColumnIds.has(columnId) &&
    ((formatting.lower !== undefined && numericValue < formatting.lower) ||
      (formatting.upper !== undefined && numericValue > formatting.upper));
  const inlineBarRatio =
    selectedNumericRange &&
    selectedNumericRange.columnId === columnId &&
    cell?.kind === "number" &&
    typeof cell.raw === "number" &&
    Number.isFinite(cell.raw)
      ? Math.max(
          0.02,
          Math.min(1, (cell.raw - selectedNumericRange.min) / (selectedNumericRange.max - selectedNumericRange.min))
        )
      : undefined;
  return { heatmapIntensity, outlier, inlineBarRatio };
}
