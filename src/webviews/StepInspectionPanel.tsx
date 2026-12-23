import { useState } from "react";
import type { ColumnShift, ColumnVisualization, DataDiff, PipelineWaterfall } from "../shared/protocol";
import { operationByKind } from "../shared/operations";

interface StepInspectionPanelProps {
  operationTitle?: string;
  pendingOffset?: number;
  pageSize: number;
  error?: string;
  diff?: DataDiff;
  pipeline?: PipelineWaterfall;
  shifts?: readonly ColumnShift[];
  activeStepIndex?: number;
  canModify?: boolean;
  onEdit?: () => void;
  onDelete?: () => void;
  onClear: () => void;
}

function stepTitle(kind: PipelineWaterfall["steps"][number]["kind"]): string {
  try {
    return operationByKind(kind).title;
  } catch {
    return kind;
  }
}

function formatRows(rows: number): string {
  return rows.toLocaleString();
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(rate === 0 || Math.abs(rate) === 1 ? 0 : 1)}%`;
}

function formatDelta(delta: number): string {
  const percentage = delta * 100;
  const sign = percentage > 0 ? "+" : "";
  return `${sign}${percentage.toFixed(Math.abs(percentage) >= 10 || percentage === 0 ? 0 : 1)} pp`;
}

export function StepInspectionPanel({
  operationTitle,
  pendingOffset,
  pageSize,
  error,
  diff,
  pipeline,
  shifts,
  activeStepIndex,
  canModify = false,
  onEdit = () => undefined,
  onDelete = () => undefined,
  onClear
}: StepInspectionPanelProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const numericShifts =
    shifts?.filter(
      (shift) => shift.inputDistribution?.kind === "numeric" && shift.outputDistribution?.kind === "numeric"
    ) ?? [];
  return (
    <section className="inspectionPanel" aria-label="Selected applied-step inspection">
      <header>
        <div>
          <strong>
            {pendingOffset === undefined ? "Inspecting" : "Loading"} {operationTitle ?? "applied step"}
          </strong>
          <span>
            This is that step&apos;s input → output boundary. The confirmed dataframe view and filters are unchanged.
          </span>
        </div>
        <div className="inspectionActions">
          {canModify && (
            <div
              style={{ display: "inline" }}
              role={confirmingDelete ? "group" : undefined}
              aria-label={confirmingDelete ? "Confirm step deletion" : undefined}
            >
              {confirmingDelete ? (
                <span>Delete this step and replay every later step?</span>
              ) : (
                <button type="button" className="secondaryButton" onClick={onEdit}>
                  Edit step
                </button>
              )}
              <button
                type="button"
                className="secondaryButton"
                onClick={() => setConfirmingDelete((current) => !current)}
              >
                {confirmingDelete ? "Cancel" : "Delete step"}
              </button>
              {confirmingDelete && (
                <button type="button" onClick={onDelete}>
                  Delete
                </button>
              )}
            </div>
          )}
          <button type="button" className="secondaryButton" onClick={() => onClear()}>
            Show confirmed data
          </button>
        </div>
      </header>
      {pendingOffset !== undefined && (
        <div role="status" aria-live="polite">
          Loading inspection rows {pendingOffset + 1} to {pendingOffset + pageSize}…
        </div>
      )}
      {error && (
        <div className="errorBanner" role="alert">
          {error}
        </div>
      )}
      {diff && (
        <div className="diffStats" aria-label="Selected step data diff summary">
          <span>+{diff.addedRows} rows</span>
          <span>-{diff.removedRows} rows</span>
          <span>+{diff.addedColumns.length} columns</span>
          <span>-{diff.removedColumns.length} columns</span>
          <span>
            {diff.changedCells} changed cells
            {diff.truncated ? " in this block" : ""}
          </span>
        </div>
      )}
      {pipeline && pipeline.steps.length > 0 && (
        <PipelineWaterfallChart pipeline={pipeline} activeStepIndex={activeStepIndex} />
      )}
      {shifts && shifts.length > 0 && <ColumnShifts shifts={shifts} />}
      {numericShifts.length > 0 && <OverlaidHistograms shifts={numericShifts} />}
    </section>
  );
}

function PipelineWaterfallChart({
  pipeline,
  activeStepIndex
}: {
  pipeline: PipelineWaterfall;
  activeStepIndex?: number;
}) {
  const maxRows = Math.max(
    pipeline.sourceRows,
    ...pipeline.steps.map((step) => Math.max(step.inputRows, step.outputRows)),
    1
  );
  return (
    <section className="inspectionSection pipelineWaterfall" aria-labelledby="inspection-waterfall-heading">
      <h3 id="inspection-waterfall-heading">Pipeline row-count waterfall</h3>
      <ol className="waterfallList">
        <li className="waterfallStep" data-waterfall-step="source">
          <div className="waterfallStepLabel">
            <span>Source</span>
            <strong>{formatRows(pipeline.sourceRows)}</strong>
          </div>
          <div className="waterfallTrack" aria-hidden="true">
            <span className="waterfallBar source" style={{ width: "100%" }} />
          </div>
        </li>
        {pipeline.steps.map((step) => {
          const delta = step.outputRows - step.inputRows;
          const width = Math.max(1, (step.outputRows / maxRows) * 100);
          const active = step.stepIndex === activeStepIndex;
          return (
            <li
              key={step.stepId}
              className={`waterfallStep${active ? " active" : ""}`}
              data-waterfall-step={step.stepId}
              aria-current={active ? "step" : undefined}
            >
              <div className="waterfallStepLabel">
                <span title={stepTitle(step.kind)}>
                  {step.stepIndex + 1}. {stepTitle(step.kind)}
                </span>
                <strong>{formatRows(step.outputRows)}</strong>
                <small className={delta > 0 ? "deltaAdd" : delta < 0 ? "deltaRemove" : "deltaSame"}>
                  {delta === 0 ? "unchanged" : `${delta > 0 ? "+" : ""}${formatRows(delta)}`}
                </small>
              </div>
              <div className="waterfallTrack" aria-hidden="true">
                <span className="waterfallInputMark" style={{ width: `${(step.inputRows / maxRows) * 100}%` }} />
                <span className="waterfallBar" style={{ width: `${width}%` }} />
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function ColumnShifts({ shifts }: { shifts: readonly ColumnShift[] }) {
  return (
    <section className="inspectionSection columnShifts" aria-labelledby="inspection-shifts-heading">
      <h3 id="inspection-shifts-heading">Null-rate changes</h3>
      <div className="shiftList">
        {shifts.map((shift) => {
          const tone = Math.abs(shift.nullRateDelta) < 1e-12 ? "neutral" : shift.nullRateDelta > 0 ? "worse" : "better";
          return (
            <div
              key={shift.columnId}
              className={`shiftRow tone-${tone}`}
              data-null-shift-column={shift.column}
              aria-label={`${shift.column}: null rate ${formatPercent(shift.inputNullRate)} before, ${formatPercent(shift.outputNullRate)} after, ${formatDelta(shift.nullRateDelta)}`}
            >
              <span className="shiftColumnName" title={shift.column}>
                {shift.column}
              </span>
              <div className="shiftBars" aria-hidden="true">
                <span className="shiftBar before" style={{ width: `${Math.min(100, shift.inputNullRate * 100)}%` }} />
                <span className="shiftBar after" style={{ width: `${Math.min(100, shift.outputNullRate * 100)}%` }} />
              </div>
              <span className="shiftRates">
                {formatPercent(shift.inputNullRate)} → {formatPercent(shift.outputNullRate)}
              </span>
              <span className="shiftDelta">{formatDelta(shift.nullRateDelta)}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function distributionRange(distribution: Extract<ColumnVisualization, { kind: "numeric" }>): {
  min: number;
  max: number;
  maxCount: number;
} {
  const bins = distribution.bins;
  if (bins.length === 0) return { min: 0, max: 1, maxCount: 1 };
  return {
    min: Math.min(...bins.map((bin) => bin.min)),
    max: Math.max(...bins.map((bin) => bin.max)),
    maxCount: Math.max(1, ...bins.map((bin) => bin.count))
  };
}

function OverlaidHistogram({ shift }: { shift: ColumnShift }) {
  const input = shift.inputDistribution as Extract<ColumnVisualization, { kind: "numeric" }>;
  const output = shift.outputDistribution as Extract<ColumnVisualization, { kind: "numeric" }>;
  const inputRange = distributionRange(input);
  const outputRange = distributionRange(output);
  const minimum = Math.min(inputRange.min, outputRange.min);
  const maximum = Math.max(inputRange.max, outputRange.max);
  const span = maximum > minimum ? maximum - minimum : 1;
  const maxCount = Math.max(inputRange.maxCount, outputRange.maxCount, 1);
  const width = 220;
  const height = 96;
  const baseline = height - 14;
  const plotTop = 6;
  const plotHeight = baseline - plotTop;
  const xFor = (value: number) => 4 + ((value - minimum) / span) * (width - 8);
  const summary = `Before and after distribution of ${shift.column}. Null rate ${formatPercent(shift.inputNullRate)} before and ${formatPercent(shift.outputNullRate)} after.`;
  return (
    <figure className="overlaidHistogramFigure">
      <svg className="overlaidHistogram" role="img" aria-label={summary} viewBox={`0 0 ${width} ${height}`}>
        <title>{summary}</title>
        <line className="pairChartAxis" x1="4" x2={width - 4} y1={baseline} y2={baseline} />
        {input.bins.map((bin, index) => {
          const x = xFor(bin.min);
          const binWidth = Math.max(1, xFor(bin.max) - x);
          const barHeight = (bin.count / maxCount) * plotHeight;
          return (
            <rect
              key={`before-${index}`}
              className="overlayBar before"
              x={x}
              y={baseline - barHeight}
              width={binWidth}
              height={barHeight}
              rx="1"
            >
              <title>{`Before ${bin.min} to ${bin.max}: ${bin.count} rows`}</title>
            </rect>
          );
        })}
        {output.bins.map((bin, index) => {
          const x = xFor(bin.min);
          const binWidth = Math.max(1, xFor(bin.max) - x);
          const barHeight = (bin.count / maxCount) * plotHeight;
          return (
            <rect
              key={`after-${index}`}
              className="overlayBar after"
              x={x}
              y={baseline - barHeight}
              width={binWidth}
              height={barHeight}
              rx="1"
            >
              <title>{`After ${bin.min} to ${bin.max}: ${bin.count} rows`}</title>
            </rect>
          );
        })}
        <text className="pairAxisLabel" x="4" y={height - 2}>
          {Number.parseFloat(minimum.toPrecision(4))}
        </text>
        <text className="pairAxisLabel" x={width - 4} y={height - 2} textAnchor="end">
          {Number.parseFloat(maximum.toPrecision(4))}
        </text>
      </svg>
      <figcaption>
        <span className="overlaidHistogramColumn" title={shift.column}>
          {shift.column}
        </span>
        <span>
          {formatPercent(shift.inputNullRate)} → {formatPercent(shift.outputNullRate)} null
        </span>
      </figcaption>
    </figure>
  );
}

function OverlaidHistograms({ shifts }: { shifts: readonly ColumnShift[] }) {
  return (
    <section className="inspectionSection distributionShifts" aria-labelledby="inspection-distributions-heading">
      <div className="inspectionSectionHeader">
        <h3 id="inspection-distributions-heading">Before and after distributions</h3>
        <span className="overlayLegend">
          <span>
            <i className="legendSwatch before" aria-hidden="true" /> Before
          </span>
          <span>
            <i className="legendSwatch after" aria-hidden="true" /> After
          </span>
        </span>
      </div>
      <div className="overlaidHistogramList">
        {shifts.map((shift) => (
          <OverlaidHistogram key={shift.columnId} shift={shift} />
        ))}
      </div>
    </section>
  );
}
