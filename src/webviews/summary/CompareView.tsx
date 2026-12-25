import type { CSSProperties } from "react";
import type { ColumnPairAnalysis, ColumnPairAnalysisResponse, ColumnSchema, PairBoxGroup } from "../../shared/protocol";

interface CompareViewProps {
  schema: readonly ColumnSchema[];
  columnIds?: readonly [string, string];
  analysis?: ColumnPairAnalysisResponse;
  pending: boolean;
  error?: string;
  onColumnIdsChange(columnIds: [string, string]): void;
  onRetry?: () => void;
}

function formatPairNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  return value.toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
}

function formatAxisNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n/a";
  if (Math.abs(value) >= 1e6 || (Math.abs(value) > 0 && Math.abs(value) < 0.001)) return value.toExponential(3);
  return Number.parseFloat(value.toPrecision(4)).toString();
}

function truncateLabel(label: string, maximum = 14): string {
  if (label.length <= maximum) return label;
  return `${label.slice(0, maximum - 1)}…`;
}

export function CompareView({
  schema,
  columnIds,
  analysis,
  pending,
  error,
  onColumnIdsChange,
  onRetry
}: CompareViewProps) {
  if (schema.length < 2) {
    return (
      <div className="summaryViewContent compareView">
        <header className="summaryDatasetHeader">
          <span className="summaryEyebrow">Multi-column analysis</span>
          <h2>Compare</h2>
        </header>
        <p className="summaryPlaceholder">Compare requires at least two columns in the current view.</p>
      </div>
    );
  }

  const leftId = columnIds?.[0] ?? schema[0].id;
  const rightId = columnIds?.[1] ?? schema[1].id;
  const left = schema.find((column) => column.id === leftId) ?? schema[0];
  const right = schema.find((column) => column.id === rightId) ?? schema.find((column) => column.id !== left.id)!;
  const updateLeft = (nextId: string) => {
    onColumnIdsChange([nextId, nextId === right.id ? left.id : right.id]);
  };
  const updateRight = (nextId: string) => {
    onColumnIdsChange([nextId === left.id ? right.id : left.id, nextId]);
  };
  const matchingAnalysis =
    analysis &&
    analysis.columnIds[0] === left.id &&
    analysis.columnIds[1] === right.id &&
    (analysis.analysis.kind === "categoricalNumeric"
      ? (analysis.analysis.category.columnId === left.id && analysis.analysis.numeric.columnId === right.id) ||
        (analysis.analysis.category.columnId === right.id && analysis.analysis.numeric.columnId === left.id)
      : true)
      ? analysis
      : undefined;

  return (
    <div className="summaryViewContent compareView">
      <header className="summaryDatasetHeader">
        <span className="summaryEyebrow">Multi-column analysis</span>
        <h2>Compare</h2>
      </header>
      <div className="compareSelectors">
        <label className="formField">
          <span>Column 1</span>
          <select
            aria-label="First comparison column"
            value={left.id}
            disabled={pending && matchingAnalysis === undefined}
            onChange={(event) => updateLeft(event.currentTarget.value)}
          >
            {schema.map((column) => (
              <option key={column.id} value={column.id}>
                {column.name}
              </option>
            ))}
          </select>
        </label>
        <label className="formField">
          <span>Column 2</span>
          <select
            aria-label="Second comparison column"
            value={right.id}
            disabled={pending && matchingAnalysis === undefined}
            onChange={(event) => updateRight(event.currentTarget.value)}
          >
            {schema.map((column) => (
              <option key={column.id} value={column.id}>
                {column.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      {pending && (
        <p className="summaryPlaceholder" role="status" aria-live="polite">
          Computing bounded pair analysis...
        </p>
      )}
      {error && !pending && (
        <div className="compareError" role="alert">
          <span>{error}</span>
          {onRetry && (
            <button type="button" className="secondaryButton" onClick={onRetry}>
              Retry analysis
            </button>
          )}
        </div>
      )}
      {!pending && !matchingAnalysis && !error && (
        <p className="summaryPlaceholder">Choose two columns to compute pair statistics.</p>
      )}
      {matchingAnalysis && (
        <PairAnalysisDetails analysis={matchingAnalysis.analysis} leftName={left.name} rightName={right.name} />
      )}
    </div>
  );
}

function PairAnalysisDetails({
  analysis,
  leftName,
  rightName
}: {
  analysis: ColumnPairAnalysis;
  leftName: string;
  rightName: string;
}) {
  return (
    <>
      {analysis.sampled && (
        <p className="mutedText compareSampleNote" role="note">
          Pair statistics use a bounded sample of {analysis.sampleSize.toLocaleString()} rows from the current view.
        </p>
      )}
      {analysis.kind === "numericNumeric" && <NumericNumericChart analysis={analysis} />}
      {analysis.kind === "categoricalNumeric" && <CategoricalNumericChart analysis={analysis} />}
      {analysis.kind === "categoricalCategorical" && (
        <CategoricalCategoricalChart analysis={analysis} xName={leftName} yName={rightName} />
      )}
    </>
  );
}

function NumericNumericChart({ analysis }: { analysis: Extract<ColumnPairAnalysis, { kind: "numericNumeric" }> }) {
  const maxCount = Math.max(1, ...analysis.cells.map((cell) => cell.count));
  const bins = Math.max(1, analysis.gridBins);
  const gridSize = 192;
  const cellSize = gridSize / bins;
  const hasRange =
    analysis.x.min !== null && analysis.x.max !== null && analysis.y.min !== null && analysis.y.max !== null;
  const summary = `Binned scatter for ${analysis.x.column} and ${analysis.y.column}: ${analysis.pairCount.toLocaleString()} pairs, Pearson ${formatPairNumber(analysis.pearson)}, Spearman ${formatPairNumber(analysis.spearman)}.`;
  return (
    <section className="pairAnalysisSection" aria-labelledby="compare-numeric-numeric-heading">
      <h3 id="compare-numeric-numeric-heading">
        {analysis.x.column} vs {analysis.y.column}
      </h3>
      <dl className="summaryStatGrid pairStatGrid">
        <dt>Pairs</dt>
        <dd>{analysis.pairCount.toLocaleString()}</dd>
        <dt>Pearson r</dt>
        <dd>{formatPairNumber(analysis.pearson)}</dd>
        <dt>Spearman rho</dt>
        <dd>{formatPairNumber(analysis.spearman)}</dd>
      </dl>
      <figure className="pairChartFigure">
        <svg
          className="pairScatterChart"
          role="img"
          aria-label={summary}
          viewBox={`0 0 ${gridSize + 44} ${gridSize + 40}`}
        >
          <title>{summary}</title>
          <rect className="pairChartBackground" x="32" y="4" width={gridSize} height={gridSize} rx="3" />
          {hasRange &&
            analysis.cells.map((cell) => (
              <rect
                key={`${cell.x}:${cell.y}`}
                className="pairScatterCell"
                data-pair-cell={`${cell.x},${cell.y}`}
                x={32 + (cell.x * gridSize) / bins + 0.5}
                y={4 + ((bins - 1 - cell.y) * gridSize) / bins + 0.5}
                width={Math.max(1, cellSize - 1)}
                height={Math.max(1, cellSize - 1)}
                rx="1"
                style={{ opacity: 0.18 + 0.82 * (cell.count / maxCount) }}
              >
                <title>
                  {`${analysis.x.column} ${formatAxisNumber(analysis.x.min! + ((analysis.x.max! - analysis.x.min!) * cell.x) / bins)} to ${formatAxisNumber(analysis.x.min! + ((analysis.x.max! - analysis.x.min!) * (cell.x + 1)) / bins)}, ${analysis.y.column} ${formatAxisNumber(analysis.y.min! + ((analysis.y.max! - analysis.y.min!) * cell.y) / bins)} to ${formatAxisNumber(analysis.y.min! + ((analysis.y.max! - analysis.y.min!) * (cell.y + 1)) / bins)}: ${cell.count} pairs`}
                </title>
              </rect>
            ))}
          <text className="pairAxisLabel" x="32" y={gridSize + 24}>
            {truncateLabel(analysis.x.column, 18)} · {formatAxisNumber(analysis.x.min)} to{" "}
            {formatAxisNumber(analysis.x.max)}
          </text>
          <text
            className="pairAxisLabel"
            x="8"
            y={gridSize / 2 + 4}
            textAnchor="middle"
            transform={`rotate(-90 8 ${gridSize / 2 + 4})`}
          >
            {truncateLabel(analysis.y.column, 18)} · {formatAxisNumber(analysis.y.min)} to{" "}
            {formatAxisNumber(analysis.y.max)}
          </text>
        </svg>
        <figcaption className="pairHeatmapCaption">
          <span>
            {analysis.gridBins} x {analysis.gridBins} binned scatter. Higher-intensity cells hold more pairs.
          </span>
          <span className="pairHeatmapLegend" aria-hidden="true">
            <span>Low</span>
            <span className="pairHeatmapSwatch" style={{ opacity: 0.25 }} />
            <span className="pairHeatmapSwatch" style={{ opacity: 0.5 }} />
            <span className="pairHeatmapSwatch" style={{ opacity: 0.75 }} />
            <span className="pairHeatmapSwatch" style={{ opacity: 1 }} />
            <span>High</span>
          </span>
        </figcaption>
      </figure>
    </section>
  );
}

function CategoricalNumericChart({
  analysis
}: {
  analysis: Extract<ColumnPairAnalysis, { kind: "categoricalNumeric" }>;
}) {
  const groups = analysis.groups;
  const numericMin = analysis.numeric.min ?? 0;
  const numericMax = analysis.numeric.max ?? 1;
  const span = numericMax > numericMin ? numericMax - numericMin : 1;
  const chartWidth = Math.max(240, groups.length * 42 + 40);
  const chartHeight = 180;
  const plotTop = 10;
  const plotBottom = chartHeight - 30;
  const plotHeight = plotBottom - plotTop;
  const yFor = (value: number) => plotTop + ((numericMax - value) / span) * plotHeight;
  const summary = `Grouped boxplot of ${analysis.numeric.column} by ${analysis.category.column}: ${groups.length} categories, ${analysis.otherCount.toLocaleString()} other and ${analysis.missingCount.toLocaleString()} missing rows.`;
  return (
    <section className="pairAnalysisSection" aria-labelledby="compare-categorical-numeric-heading">
      <h3 id="compare-categorical-numeric-heading">
        {analysis.numeric.column} by {analysis.category.column}
      </h3>
      {groups.length === 0 ? (
        <p className="summaryPlaceholder">No category and numeric pairs are available for this column pair.</p>
      ) : (
        <>
          <figure className="pairChartFigure">
            <svg
              className="pairBoxplotChart"
              role="img"
              aria-label={summary}
              viewBox={`0 0 ${chartWidth} ${chartHeight}`}
            >
              <title>{summary}</title>
              <line className="pairChartAxis" x1="32" x2={chartWidth - 6} y1={plotBottom} y2={plotBottom} />
              {groups.map((group, index) => {
                const center = 32 + index * ((chartWidth - 40) / Math.max(1, groups.length)) + 20;
                const q1 = yFor(group.q1);
                const q3 = yFor(group.q3);
                const median = yFor(group.median);
                const min = yFor(group.min);
                const max = yFor(group.max);
                const mean = yFor(group.mean);
                return (
                  <g key={`${group.value}-${index}`} data-boxplot-group={group.value}>
                    <title>{`${group.value}: n ${group.count}, min ${formatAxisNumber(group.min)}, q1 ${formatAxisNumber(group.q1)}, median ${formatAxisNumber(group.median)}, q3 ${formatAxisNumber(group.q3)}, max ${formatAxisNumber(group.max)}, mean ${formatAxisNumber(group.mean)}`}</title>
                    <line className="pairBoxWhisker" x1={center} x2={center} y1={min} y2={max} />
                    <line className="pairBoxWhisker" x1={center - 8} x2={center + 8} y1={min} y2={min} />
                    <line className="pairBoxWhisker" x1={center - 8} x2={center + 8} y1={max} y2={max} />
                    <rect
                      className="pairBoxBody"
                      x={center - 11}
                      y={Math.min(q1, q3)}
                      width="22"
                      height={Math.max(1, Math.abs(q3 - q1))}
                      rx="2"
                    />
                    <line className="pairBoxMedian" x1={center - 11} x2={center + 11} y1={median} y2={median} />
                    <circle className="pairBoxMean" cx={center} cy={mean} r="2.5" />
                    <text className="pairAxisLabel" x={center} y={chartHeight - 12} textAnchor="middle">
                      {truncateLabel(group.value, 8)}
                    </text>
                  </g>
                );
              })}
              <text className="pairAxisLabel" x="4" y={plotTop + 8}>
                {formatAxisNumber(numericMax)}
              </text>
              <text className="pairAxisLabel" x="4" y={plotBottom}>
                {formatAxisNumber(numericMin)}
              </text>
            </svg>
            <figcaption>
              Box limits mark quartiles, the center line marks the median, the dot marks the mean, and whiskers span min
              to max.
            </figcaption>
          </figure>
          <BoxplotGroupTable groups={groups} />
        </>
      )}
      {(analysis.otherCount > 0 || analysis.missingCount > 0) && (
        <p className="mutedText">
          {analysis.otherCount > 0 ? `${analysis.otherCount.toLocaleString()} rows in other categories. ` : ""}
          {analysis.missingCount > 0
            ? `${analysis.missingCount.toLocaleString()} rows with missing category or value.`
            : ""}
        </p>
      )}
    </section>
  );
}

function BoxplotGroupTable({ groups }: { groups: readonly PairBoxGroup[] }) {
  return (
    <table className="pairDataTable">
      <caption>Grouped numeric summary</caption>
      <thead>
        <tr>
          <th scope="col">Category</th>
          <th scope="col">n</th>
          <th scope="col">Min</th>
          <th scope="col">Q1</th>
          <th scope="col">Median</th>
          <th scope="col">Q3</th>
          <th scope="col">Max</th>
          <th scope="col">Mean</th>
        </tr>
      </thead>
      <tbody>
        {groups.map((group, index) => (
          <tr key={`${group.value}-${index}`}>
            <th scope="row" title={group.value}>
              {truncateLabel(group.value, 16)}
            </th>
            <td>{group.count.toLocaleString()}</td>
            <td>{formatAxisNumber(group.min)}</td>
            <td>{formatAxisNumber(group.q1)}</td>
            <td>{formatAxisNumber(group.median)}</td>
            <td>{formatAxisNumber(group.q3)}</td>
            <td>{formatAxisNumber(group.max)}</td>
            <td>{formatAxisNumber(group.mean)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CategoricalCategoricalChart({
  analysis,
  xName,
  yName
}: {
  analysis: Extract<ColumnPairAnalysis, { kind: "categoricalCategorical" }>;
  xName: string;
  yName: string;
}) {
  const counts = new Map(analysis.cells.map((cell) => [`${cell.x}:${cell.y}`, cell.count]));
  const maxCount = Math.max(1, ...analysis.cells.map((cell) => cell.count));
  const summary = `Contingency heatmap for ${xName} and ${yName}: ${analysis.x.categories.length} by ${analysis.y.categories.length} top categories, ${analysis.otherCount.toLocaleString()} other and ${analysis.missingCount.toLocaleString()} missing rows.`;
  if (analysis.x.categories.length === 0 || analysis.y.categories.length === 0 || analysis.cells.length === 0) {
    return (
      <section className="pairAnalysisSection" aria-labelledby="compare-categorical-categorical-heading">
        <h3 id="compare-categorical-categorical-heading">
          {xName} vs {yName}
        </h3>
        <p className="summaryPlaceholder">No paired categories are available for this column pair.</p>
      </section>
    );
  }
  return (
    <section className="pairAnalysisSection" aria-labelledby="compare-categorical-categorical-heading">
      <h3 id="compare-categorical-categorical-heading">
        {xName} vs {yName}
      </h3>
      <div className="pairHeatmapScroll">
        <table className="contingencyHeatmap" aria-label={summary}>
          <caption>Row counts for the top categories</caption>
          <thead>
            <tr>
              <th scope="col">{yName}</th>
              {analysis.x.categories.map((category) => (
                <th key={category.value} scope="col" title={category.value}>
                  {truncateLabel(category.value, 10)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {analysis.y.categories.map((rowCategory, rowIndex) => (
              <tr key={rowCategory.value}>
                <th scope="row" title={rowCategory.value}>
                  {truncateLabel(rowCategory.value, 12)}
                </th>
                {analysis.x.categories.map((columnCategory, columnIndex) => {
                  const count = counts.get(`${columnIndex}:${rowIndex}`) ?? 0;
                  return (
                    <td
                      key={`${columnCategory.value}:${rowCategory.value}`}
                      data-contingency-cell={`${columnIndex},${rowIndex}`}
                      style={{ "--ow-heat-intensity": (count / maxCount).toFixed(3) } as CSSProperties}
                      title={`${columnCategory.value} and ${rowCategory.value}: ${count.toLocaleString()} rows`}
                    >
                      {count === 0 ? "" : count.toLocaleString()}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mutedText">
        {analysis.otherCount > 0 ? `${analysis.otherCount.toLocaleString()} rows outside the top categories. ` : ""}
        {analysis.missingCount > 0 ? `${analysis.missingCount.toLocaleString()} rows with a missing category.` : ""}
      </p>
    </section>
  );
}
