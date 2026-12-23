import type { ColumnSummary, NumericVisualization } from "../../shared/protocol";

export type BinningMethod = "equalWidth" | "quantile" | "custom";

export interface BinningPreviewInput {
  method: BinningMethod;
  binCount: number;
  quantile: "quartiles" | "deciles";
  thresholds: string;
  summary: ColumnSummary | undefined;
}

/** Parse comma or whitespace separated thresholds while preserving partial input for live preview. */
export function parseThresholdText(text: string): number[] | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const parts = trimmed.split(/[,\s]+/u).filter(Boolean);
  if (parts.length === 0) return undefined;
  const values = parts.map(Number);
  if (values.some((value) => !Number.isFinite(value))) return undefined;
  if (values.some((value, index) => index > 0 && !(values[index - 1]! < value))) return undefined;
  return values;
}

/** Compute cut values for the live histogram overlay from the current form and profile summary. */
export function binningCutLines(input: BinningPreviewInput): number[] {
  if (input.method === "custom") {
    return parseThresholdText(input.thresholds)?.slice(0, 63) ?? [];
  }
  const visualization = numericVisualization(input.summary);
  const range = numericRange(input.summary, visualization);
  if (!range) return [];
  const [minimum, maximum] = range;
  if (input.method === "equalWidth") {
    if (!Number.isInteger(input.binCount) || input.binCount < 2 || input.binCount > 64) return [];
    if (!(minimum < maximum)) return [];
    const lines: number[] = [];
    for (let index = 1; index < input.binCount; index += 1) {
      lines.push(minimum + ((maximum - minimum) * index) / input.binCount);
    }
    return lines;
  }
  const binCount = input.quantile === "deciles" ? 10 : 4;
  return quantileCutLinesFromHistogram(visualization, binCount);
}

function numericVisualization(summary: ColumnSummary | undefined): NumericVisualization | undefined {
  return summary?.visualization?.kind === "numeric" ? summary.visualization : undefined;
}

function numericRange(
  summary: ColumnSummary | undefined,
  visualization: NumericVisualization | undefined
): [number, number] | undefined {
  const minimum = summary?.numeric?.min;
  const maximum = summary?.numeric?.max;
  if (
    typeof minimum === "number" &&
    Number.isFinite(minimum) &&
    typeof maximum === "number" &&
    Number.isFinite(maximum) &&
    minimum <= maximum
  ) {
    return [minimum, maximum];
  }
  const bins = visualization?.bins ?? [];
  const first = bins[0];
  const last = bins.at(-1);
  if (first && last && Number.isFinite(first.min) && Number.isFinite(last.max) && first.min <= last.max) {
    return [first.min, last.max];
  }
  return undefined;
}

function quantileCutLinesFromHistogram(visualization: NumericVisualization | undefined, binCount: number): number[] {
  const bins = visualization?.bins ?? [];
  const total = bins.reduce((sum, bin) => sum + Math.max(0, bin.count), 0);
  if (total <= 0) return [];
  const cuts: number[] = [];
  for (let index = 1; index < binCount; index += 1) {
    const target = (total * index) / binCount;
    let cumulative = 0;
    let cut = bins.at(-1)!.max;
    for (const bin of bins) {
      const count = Math.max(0, bin.count);
      if (count > 0 && cumulative + count >= target) {
        const fraction = (target - cumulative) / count;
        cut = bin.min + (bin.max - bin.min) * Math.max(0, Math.min(1, fraction));
        break;
      }
      cumulative += count;
    }
    cuts.push(cut);
  }
  return cuts;
}
