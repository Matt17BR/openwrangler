import { memo, useMemo, useState } from "react";
import type { NumericSummary, NumericVisualization } from "../../shared/protocol";
import { numericExtremumDisplay } from "../numericSummary";
import { formatProfilePercent, type ProfileValueMode } from "../profileValueMode";

interface NumericHistogramProps {
  visualization: NumericVisualization;
  summary?: NumericSummary;
  compact?: boolean;
  compactHeight?: number;
  valueMode?: ProfileValueMode;
  percentDenominator?: number;
  selectionDisabledReason?: string;
  cutLines?: readonly number[];
  ariaDescribedBy?: string;
  onSelectBin?(bin: NumericVisualization["bins"][number], index: number): void;
}

interface HistogramView {
  visualization: NumericVisualization;
  compact: boolean;
  valueMode: "count" | "percent";
  percentDenominator: number | undefined;
}

interface ActiveHistogramBin {
  view: HistogramView;
  index: number;
}

function NumericHistogramComponent({
  visualization,
  summary,
  compact = false,
  compactHeight = 36,
  valueMode = "count",
  percentDenominator,
  selectionDisabledReason,
  cutLines = [],
  ariaDescribedBy,
  onSelectBin
}: NumericHistogramProps) {
  const view = useMemo(
    () => ({ visualization, compact, valueMode, percentDenominator }),
    [compact, percentDenominator, valueMode, visualization]
  );
  const [hoveredBin, setHoveredBin] = useState<ActiveHistogramBin>();
  const [focusedBin, setFocusedBin] = useState<ActiveHistogramBin>();
  const [scaleMode, setScaleMode] = useState<"linear" | "log">("linear");
  const effectiveScale = compact ? "linear" : scaleMode;
  const maximumCount = Math.max(1, ...visualization.bins.map((bin) => bin.count));
  const maximumLogCount = Math.max(1, Math.log10(maximumCount + 1));
  const width = compact ? 160 : 320;
  const height = compact ? compactHeight : 96;
  const barWidth = visualization.bins.length > 0 ? width / visualization.bins.length : width;
  const formatEdge = useMemo(() => histogramEdgeFormatter(summary), [summary]);
  const rangeStart = visualization.bins.at(0)?.min;
  const rangeEnd = visualization.bins.at(-1)?.max;
  const rangeLabel =
    rangeStart === undefined || rangeEnd === undefined
      ? "No finite values"
      : `${formatEdge(rangeStart)} to ${formatEdge(rangeEnd)}`;
  const clippedCutLines = useMemo(() => {
    if (compact || rangeStart === undefined || rangeEnd === undefined || rangeEnd <= rangeStart) return [];
    const seen = new Set<number>();
    const markers: Array<{ key: string; value: number; x: number }> = [];
    for (const value of cutLines) {
      if (!Number.isFinite(value) || value < rangeStart || value > rangeEnd || seen.has(value)) continue;
      seen.add(value);
      markers.push({
        key: `cut-${markers.length}`,
        value,
        x: ((value - rangeStart) / (rangeEnd - rangeStart)) * width
      });
    }
    return markers;
  }, [compact, cutLines, rangeEnd, rangeStart, width]);
  const chartLabel = `numeric distribution with ${visualization.bins.length} bins; range ${rangeLabel}.${
    clippedCutLines.length > 0 ? ` ${clippedCutLines.length} cut lines.` : ""
  }`;
  const denominator = Math.max(
    0,
    percentDenominator ?? visualization.bins.reduce((total, bin) => total + bin.count, 0)
  );
  const hoveredBinIndex = hoveredBin?.view === view ? hoveredBin.index : undefined;
  const focusedBinIndex = focusedBin?.view === view ? focusedBin.index : undefined;
  const activeBinIndex = hoveredBinIndex ?? focusedBinIndex;
  const activeBin = activeBinIndex === undefined ? undefined : visualization.bins[activeBinIndex];
  const activeBinLabel = activeBin
    ? histogramBinLabel(activeBin, denominator, valueMode, activeBinIndex === visualization.bins.length - 1, formatEdge)
    : undefined;
  const activeBinStatus = activeBin ? histogramBinStatus(activeBin, denominator, valueMode, formatEdge) : undefined;
  const interactive = onSelectBin !== undefined;
  const currentBinIndex = activeBinIndex ?? 0;
  const currentBin = visualization.bins[currentBinIndex];
  const currentBinLabel = currentBin
    ? histogramBinLabel(
        currentBin,
        denominator,
        valueMode,
        currentBinIndex === visualization.bins.length - 1,
        formatEdge
      )
    : "No finite values";

  const barHeights = useMemo(
    () =>
      visualization.bins.map((bin) => {
        if (effectiveScale === "log") {
          return bin.count <= 0 ? 2 : Math.max(2, (Math.log10(bin.count + 1) / maximumLogCount) * height);
        }
        return Math.max(2, (bin.count / maximumCount) * height);
      }),
    [effectiveScale, height, maximumCount, maximumLogCount, visualization.bins]
  );

  const densityPaths = useMemo(
    () => buildDensityCurvePaths(barHeights, barWidth, height),
    [barHeights, barWidth, height]
  );

  const referenceMarkers = useMemo(() => {
    if (compact || !summary || rangeStart === undefined || rangeEnd === undefined || rangeEnd <= rangeStart) {
      return [];
    }
    const span = rangeEnd - rangeStart;
    const markers: Array<{ key: string; label: string; x: number; tone: "median" | "mean" }> = [];
    if (typeof summary.median === "number" && Number.isFinite(summary.median)) {
      const ratio = (summary.median - rangeStart) / span;
      if (ratio >= 0 && ratio <= 1) {
        markers.push({ key: "median", label: "Med", x: ratio * width, tone: "median" });
      }
    }
    if (typeof summary.mean === "number" && Number.isFinite(summary.mean)) {
      const ratio = (summary.mean - rangeStart) / span;
      if (ratio >= 0 && ratio <= 1) {
        markers.push({ key: "mean", label: "Mean", x: ratio * width, tone: "mean" });
      }
    }
    return markers;
  }, [compact, rangeEnd, rangeStart, summary, width]);

  const binIndexAt = (clientX: number, element: Element): number => {
    const bounds = element.getBoundingClientRect();
    if (visualization.bins.length <= 1 || bounds.width <= 0) return 0;
    const relativeX = Math.min(Math.max(clientX - bounds.left, 0), Math.max(0, bounds.width - Number.EPSILON));
    return Math.min(visualization.bins.length - 1, Math.floor((relativeX / bounds.width) * visualization.bins.length));
  };

  const moveFocusedBin = (direction: "first" | "last" | "previous" | "next") => {
    setFocusedBin((focused) => {
      const currentIndex = hoveredBinIndex ?? (focused?.view === view ? focused.index : 0);
      let nextIndex: number;
      if (direction === "first") nextIndex = 0;
      else if (direction === "last") nextIndex = Math.max(0, visualization.bins.length - 1);
      else if (direction === "previous") nextIndex = Math.max(0, currentIndex - 1);
      else nextIndex = Math.min(Math.max(0, visualization.bins.length - 1), currentIndex + 1);
      return { view, index: nextIndex };
    });
    setHoveredBin(undefined);
  };

  return (
    <span
      className={`numericHistogram${compact ? " compact" : ""}${interactive ? " interactive" : ""}`}
      role={interactive ? "group" : undefined}
      aria-label={interactive ? chartLabel : undefined}
    >
      {!compact && visualization.bins.length > 0 && (
        <span className="numericHistogramToolbar">
          {referenceMarkers.length > 0 && (
            <span className="numericHistogramLegend" aria-hidden="true">
              {referenceMarkers.map((marker) => (
                <span key={marker.key} className={`numericHistogramLegendItem tone-${marker.tone}`}>
                  <i />
                  {marker.label}
                </span>
              ))}
            </span>
          )}
          <span className="segmentedControl numericHistogramScaleToggle" role="group" aria-label="Histogram scale">
            <button type="button" aria-pressed={scaleMode === "linear"} onClick={() => setScaleMode("linear")}>
              Linear
            </button>
            <button type="button" aria-pressed={scaleMode === "log"} onClick={() => setScaleMode("log")}>
              Log
            </button>
          </span>
        </span>
      )}
      <span className="numericHistogramChart">
        <svg
          className="miniChart"
          style={compact ? { height: `${height}px` } : undefined}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role={interactive ? undefined : "img"}
          aria-hidden={interactive ? "true" : undefined}
          aria-label={interactive ? undefined : chartLabel}
          aria-describedby={interactive ? undefined : ariaDescribedBy}
          onPointerMove={
            interactive
              ? undefined
              : (event) => {
                  setHoveredBin({ view, index: binIndexAt(event.clientX, event.currentTarget) });
                }
          }
          onPointerLeave={interactive ? undefined : () => setHoveredBin(undefined)}
          onPointerCancel={interactive ? undefined : () => setHoveredBin(undefined)}
        >
          {densityPaths && <path className="numericHistogramArea" d={densityPaths.area} aria-hidden="true" />}
          {visualization.bins.map((bin, index) => {
            const barHeight = barHeights[index] ?? 2;
            return (
              <g
                className={`numericHistogramBin${activeBinIndex === index ? " active" : ""}`}
                key={`${bin.min}-${bin.max}-${index}`}
                aria-hidden="true"
              >
                <rect
                  className="numericHistogramBar"
                  x={index * barWidth}
                  y={height - barHeight}
                  width={Math.max(1, barWidth - 1)}
                  height={barHeight}
                />
              </g>
            );
          })}
          {densityPaths && <path className="numericHistogramCurve" d={densityPaths.line} aria-hidden="true" />}
          {referenceMarkers.map((marker) => (
            <line
              key={marker.key}
              className={`numericHistogramReferenceLine tone-${marker.tone}`}
              x1={marker.x}
              x2={marker.x}
              y1={0}
              y2={height}
              aria-hidden="true"
            />
          ))}
          {clippedCutLines.map((marker) => (
            <line
              key={marker.key}
              className="numericHistogramCutLine"
              data-cut-value={marker.value}
              x1={marker.x}
              x2={marker.x}
              y1={0}
              y2={height}
              aria-hidden="true"
            />
          ))}
        </svg>
        {interactive && visualization.bins.length > 0 && (
          <button
            type="button"
            className="numericHistogramHitTarget"
            aria-label={currentBinLabel}
            aria-disabled={selectionDisabledReason ? true : undefined}
            aria-description={selectionDisabledReason}
            title={selectionDisabledReason}
            onPointerMove={(event) => {
              setHoveredBin({ view, index: binIndexAt(event.clientX, event.currentTarget) });
            }}
            onPointerLeave={() => setHoveredBin(undefined)}
            onPointerCancel={() => setHoveredBin(undefined)}
            onFocus={() => {
              setFocusedBin((focused) => (focused?.view === view ? focused : { view, index: hoveredBinIndex ?? 0 }));
            }}
            onBlur={() => {
              setFocusedBin(undefined);
              setHoveredBin(undefined);
            }}
            onClick={(event) => {
              if (selectionDisabledReason) return;
              const index = event.detail > 0 ? binIndexAt(event.clientX, event.currentTarget) : currentBinIndex;
              const bin = visualization.bins[index];
              if (bin) onSelectBin(bin, index);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                moveFocusedBin("previous");
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                moveFocusedBin("next");
              } else if (event.key === "Home") {
                event.preventDefault();
                moveFocusedBin("first");
              } else if (event.key === "End") {
                event.preventDefault();
                moveFocusedBin("last");
              } else if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                setFocusedBin({ view, index: currentBinIndex });
                const bin = visualization.bins[currentBinIndex];
                if (bin && !selectionDisabledReason) onSelectBin(bin, currentBinIndex);
              }
            }}
          />
        )}
      </span>
      <span
        className={`miniChartCaption${activeBinLabel ? " active" : ""}`}
        title={activeBinLabel ?? `${rangeLabel} · ${visualization.bins.length} bins`}
      >
        {activeBinStatus ?? `${rangeLabel} · ${visualization.bins.length} bins`}
      </span>
    </span>
  );
}

function histogramBinStatus(
  bin: NumericVisualization["bins"][number],
  denominator: number,
  valueMode: ProfileValueMode,
  formatEdge: (value: number) => string
): string {
  const count = `${bin.count.toLocaleString()} ${bin.count === 1 ? "row" : "rows"}`;
  const value = valueMode === "count" ? count : formatProfilePercent(bin.count, denominator);
  return `${formatEdge(bin.min)} to ${formatEdge(bin.max)}: ${value}`;
}

function histogramBinLabel(
  bin: NumericVisualization["bins"][number],
  denominator: number,
  valueMode: ProfileValueMode,
  upperInclusive: boolean,
  formatEdge: (value: number) => string
): string {
  const count = `${bin.count.toLocaleString()} ${bin.count === 1 ? "row" : "rows"}`;
  const percent = formatProfilePercent(bin.count, denominator);
  const value = valueMode === "count" ? `${count} (${percent})` : `${percent} (${count})`;
  const boundary = upperInclusive ? "both bounds included" : "lower bound included, upper bound excluded";
  return `${formatEdge(bin.min)} to ${formatEdge(bin.max)}: ${value}; ${boundary}`;
}

const maximumInteriorEdgeDigits = 10;

export const NumericHistogram = memo(NumericHistogramComponent);

// Edges equal to the column's minimum or maximum reuse the profile's Min and
// Max text so both read identically; other edges keep enough digits to be exact.
export function histogramEdgeFormatter(summary: NumericSummary | undefined): (value: number) => string {
  const minimum = summary ? numericExtremumDisplay(summary, "min") : undefined;
  const maximum = summary ? numericExtremumDisplay(summary, "max") : undefined;
  return (value) => {
    if (minimum && value === summary?.min) return minimum.display;
    if (maximum && value === summary?.max) return maximum.display;
    if (Number.isInteger(value)) return value.toLocaleString();
    let digits = 1;
    while (digits < maximumInteriorEdgeDigits && Number(value.toPrecision(digits)) !== value) digits += 1;
    return new Intl.NumberFormat(undefined, { maximumSignificantDigits: digits }).format(value);
  };
}

function buildDensityCurvePaths(
  barHeights: readonly number[],
  barWidth: number,
  height: number
): { line: string; area: string } | undefined {
  if (barHeights.length < 2) return undefined;
  // Smooth 3-point weighted moving average of bin heights so the fitted contour
  // follows the underlying distribution cleanly without sharp jagged steps.
  const smoothed = barHeights.map((value, index) => {
    const prev = barHeights[Math.max(0, index - 1)] ?? value;
    const next = barHeights[Math.min(barHeights.length - 1, index + 1)] ?? value;
    return 0.25 * prev + 0.5 * value + 0.25 * next;
  });
  const points = smoothed.map((value, index) => ({
    x: (index + 0.5) * barWidth,
    y: Math.max(1.5, Math.min(height - 1, height - value))
  }));
  const format = (n: number) => Number(n.toFixed(2));
  let line = `M ${format(points[0].x)} ${format(points[0].y)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = Math.max(1, Math.min(height, p1.y + (p2.y - p0.y) / 6));
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = Math.max(1, Math.min(height, p2.y - (p3.y - p1.y) / 6));
    line += ` C ${format(cp1x)} ${format(cp1y)}, ${format(cp2x)} ${format(cp2y)}, ${format(p2.x)} ${format(p2.y)}`;
  }
  const area = `${line} L ${format(points[points.length - 1].x)} ${format(height)} L ${format(points[0].x)} ${format(height)} Z`;
  return { line, area };
}
