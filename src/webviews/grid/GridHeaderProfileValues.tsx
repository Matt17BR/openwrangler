import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type {
  ColumnFilter,
  ColumnSchema,
  ColumnSummary,
  ColumnVisualization,
  SessionMetadata
} from "../../shared/protocol";
import {
  numericHistogramFilterUnavailableReason,
  valueCountSelectionValue,
  valueSelectionUnavailableReason,
  viewNumericBinFilter,
  viewValueSelectionFilter
} from "../../shared/filterModel";
import { ProfileValueToggle } from "../ProfileValueToggle";
import { numericExtremumDisplay } from "../numericSummary";
import {
  describeProfileValue,
  formatProfileValue,
  profileDistributionDenominator,
  type ProfileValueMode
} from "../profileValueMode";
import { NumericHistogram } from "../visualizations/NumericHistogram";
import { gridRowHeight } from "./rowScrollModel";

const headerProfileFitTolerance = 1;
const compactHeaderProfilesDescription =
  "Header profile distributions are temporarily hidden until the grid has enough room.";
const restoredHeaderProfilesDescription = "Header profile distributions are visible again.";

interface GridHeaderProfilesOptions {
  backend: SessionMetadata["backend"];
  sessionId: string;
  scrollerRef: RefObject<HTMLDivElement | null>;
  visibleColumns: ColumnSchema[];
  summaries: ColumnSummary[];
  visibleSummaryOwner: string;
  insightsOnOpen: boolean;
  disabled: boolean;
  disabledReason: string;
  valueMode: ProfileValueMode;
  onValueModeChange?(mode: ProfileValueMode): void;
  onApplyFilter?(column: ColumnSchema, filter: ColumnFilter): void;
  onVisibleSummaryColumnsChange(columnIds: string[]): void;
}

export function useGridHeaderProfiles({
  backend,
  sessionId,
  scrollerRef,
  visibleColumns,
  summaries,
  visibleSummaryOwner,
  insightsOnOpen,
  disabled,
  disabledReason,
  valueMode,
  onValueModeChange,
  onApplyFilter,
  onVisibleSummaryColumnsChange
}: GridHeaderProfilesOptions) {
  const headerRef = useRef<HTMLTableSectionElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const fitDescriptionId = useId();
  const startsWithProfilesOff = backend === "pyspark";
  const [showProfiles, setShowProfiles] = useState(startsWithProfilesOff || disabled ? false : insightsOnOpen);
  const [fitState, setFitState] = useState({ compact: false, sessionId });
  const [fitAnnouncement, setFitAnnouncement] = useState({ message: "", sessionId });
  const compact = showProfiles && !disabled && fitState.sessionId === sessionId && fitState.compact;
  const fitStatusText =
    !showProfiles || disabled
      ? ""
      : compact
        ? compactHeaderProfilesDescription
        : fitAnnouncement.sessionId === sessionId
          ? fitAnnouncement.message
          : "";
  const summaryByColumnId = useMemo(
    () => new Map(summaries.map((summary) => [summary.columnId, summary])),
    [summaries]
  );

  useEffect(() => {
    onVisibleSummaryColumnsChange(showProfiles && !disabled ? visibleColumns.map((column) => column.id) : []);
  }, [disabled, onVisibleSummaryColumnsChange, showProfiles, visibleColumns, visibleSummaryOwner]);

  useEffect(
    () => () => {
      onVisibleSummaryColumnsChange([]);
    },
    [onVisibleSummaryColumnsChange]
  );

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const header = headerRef.current;
    if (!scroller || !header) return;

    const updateProfileFit = (): void => {
      const compactHeight = profileHeaderHeight(header, true);
      if (compactHeight <= 0) return;
      const minimum = `${compactHeight + gridRowHeight + headerProfileFitTolerance + scroller.offsetHeight - scroller.clientHeight}px`;
      if (scroller.style.minHeight !== minimum) scroller.style.minHeight = minimum;
      if (!showProfiles || disabled) return;
      const scrollerHeight = scroller.clientHeight;
      if (scrollerHeight <= 0) return;
      const hasDistributions = header.querySelector(".summaryDistribution") !== null;
      if (!hasDistributions) {
        if (fitState.sessionId === sessionId && fitState.compact) {
          setFitState({ compact: false, sessionId });
        }
        if (fitAnnouncement.sessionId === sessionId && fitAnnouncement.message !== "") {
          setFitAnnouncement({ message: "", sessionId });
        }
        return;
      }

      // offsetHeight and clientHeight share the element's layout-pixel
      // coordinate system. getBoundingClientRect() is scaled by CSS zoom,
      // which would make a 200%-zoom editor compact profiles too early.
      const expandedHeight = profileHeaderHeight(header, false);
      if (expandedHeight <= 0) return;
      const currentCompact = fitState.sessionId === sessionId && fitState.compact;
      const nextCompact = currentCompact
        ? scrollerHeight < expandedHeight + gridRowHeight + headerProfileFitTolerance
        : scrollerHeight - expandedHeight < gridRowHeight;
      if (nextCompact === currentCompact) return;

      if (nextCompact) {
        const activeElement = document.activeElement;
        if (
          activeElement instanceof Element &&
          [...header.querySelectorAll(".summaryDistribution")].some((distribution) =>
            distribution.contains(activeElement)
          )
        ) {
          toggleRef.current?.focus({ preventScroll: true });
        }
      }
      setFitAnnouncement({
        message: nextCompact ? compactHeaderProfilesDescription : restoredHeaderProfilesDescription,
        sessionId
      });
      setFitState({ compact: nextCompact, sessionId });
    };

    updateProfileFit();
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => updateProfileFit());
    resizeObserver?.observe(scroller);
    resizeObserver?.observe(header);
    window.addEventListener("resize", updateProfileFit);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updateProfileFit);
    };
  }, [
    disabled,
    fitAnnouncement.message,
    fitAnnouncement.sessionId,
    fitState.compact,
    fitState.sessionId,
    scrollerRef,
    sessionId,
    showProfiles,
    summaries,
    valueMode,
    visibleColumns
  ]);

  const renderColumnProfile = (column: ColumnSchema, filterAvailable: boolean): ReactNode => {
    if (!showProfiles) return null;
    const summary = summaryByColumnId.get(column.id);
    if (!summary) return <span className="columnInsight emptyInsight">Profiling…</span>;
    const distributionDenominator = profileDistributionDenominator(summary);
    const applyFilter =
      filterAvailable && onApplyFilter ? (filter: ColumnFilter): void => onApplyFilter(column, filter) : undefined;
    const missingCount = summary.nullCount + summary.nanCount;
    const totalCount = Math.max(0, summary.totalCount);
    const validPercent =
      totalCount > 0 ? Math.max(0, Math.min(100, ((totalCount - missingCount) / totalCount) * 100)) : 0;
    const missingPercent = totalCount > 0 ? Math.max(0, Math.min(100, (missingCount / totalCount) * 100)) : 0;
    return (
      <div className={`columnInsight${compact ? " compact" : ""}`}>
        {totalCount > 0 && (
          <div className="columnCompletenessBar" aria-hidden="true">
            {validPercent > 0 && <span className="columnCompletenessValid" style={{ width: `${validPercent}%` }} />}
            {missingPercent > 0 && (
              <span className="columnCompletenessMissing" style={{ width: `${missingPercent}%` }} />
            )}
          </div>
        )}
        <div className="exactSummaryStats">
          <HeaderProfileValue label="Missing" value={missingCount} denominator={summary.totalCount} mode={valueMode} />
          <HeaderProfileValue
            label="Distinct"
            value={summary.distinctCount}
            denominator={summary.totalCount}
            mode={valueMode}
          />
          {summary.numeric && <CompactExtremum label="Min" summary={summary.numeric} bound="min" />}
          {summary.numeric && <CompactExtremum label="Max" summary={summary.numeric} bound="max" />}
        </div>
        <div className="summaryDistribution">
          <MiniChart
            visualization={summary.visualization}
            numericSummary={summary.numeric}
            column={column}
            valueMode={valueMode}
            denominator={distributionDenominator}
            onApplyFilter={applyFilter}
          />
        </div>
      </div>
    );
  };

  const controls = (
    <div className="gridProfileControls">
      {!disabled && onValueModeChange && (
        <ProfileValueToggle
          mode={valueMode}
          onChange={onValueModeChange}
          ariaLabel="Header profile values"
          countAriaLabel="Show header profile counts"
          percentAriaLabel="Show header profile percentages"
          compact
        />
      )}
      <button
        ref={toggleRef}
        type="button"
        className="headerProfilesButton"
        aria-pressed={showProfiles}
        aria-describedby={compact ? fitDescriptionId : undefined}
        disabled={disabled}
        title={
          disabled
            ? disabledReason
            : compact
              ? compactHeaderProfilesDescription
              : backend === "pyspark"
                ? "Runs Spark profiling queries for the visible columns."
                : backend === "r"
                  ? "Runs R profiling queries for the visible columns."
                  : undefined
        }
        onClick={() => {
          if (disabled) return;
          if (showProfiles) {
            setFitState({ compact: false, sessionId });
            setFitAnnouncement({ message: "", sessionId });
          }
          setShowProfiles(!showProfiles);
        }}
      >
        {disabled ? "Profiles unavailable" : "Header profiles"}
      </button>
      <span
        id={fitDescriptionId}
        className="headerProfilesFitStatus"
        role="status"
        aria-label="Header profile layout"
        aria-live="polite"
        aria-atomic="true"
      >
        {fitStatusText}
      </span>
    </div>
  );

  return { controls, headerRef, renderColumnProfile };
}

function profileHeaderHeight(header: HTMLTableSectionElement, compact: boolean): number {
  const changedInsights = [
    ...header.querySelectorAll<HTMLElement>(compact ? ".columnInsight:not(.compact)" : ".columnInsight.compact")
  ];
  for (const insight of changedInsights) insight.classList.toggle("compact", compact);
  try {
    return header.offsetHeight;
  } finally {
    for (const insight of changedInsights) insight.classList.toggle("compact", !compact);
  }
}

function HeaderProfileValue({
  label,
  value,
  denominator,
  mode
}: {
  label: string;
  value: number | undefined;
  denominator: number;
  mode: ProfileValueMode;
}) {
  if (value === undefined) {
    return (
      <span title={`${label} is unavailable`} aria-label={`${label} is unavailable`}>
        {label} n/a
      </span>
    );
  }
  const description = describeProfileValue(label, value, denominator);
  return (
    <span title={description} aria-label={description}>
      {label} {formatProfileValue(value, denominator, mode)}
    </span>
  );
}

function CompactExtremum({
  label,
  summary,
  bound
}: {
  label: "Min" | "Max";
  summary: NonNullable<ColumnSummary["numeric"]>;
  bound: "min" | "max";
}) {
  const value = numericExtremumDisplay(summary, bound);
  if (!value) return null;
  const accessibleLabel = `${label === "Min" ? "Minimum" : "Maximum"} ${value.display}`;
  return (
    <span
      className={value.exact ? "exactNumericExtremum" : undefined}
      title={accessibleLabel}
      aria-label={accessibleLabel}
    >
      {label} {value.display}
    </span>
  );
}

function MiniChart({
  visualization,
  numericSummary,
  column,
  valueMode,
  denominator,
  onApplyFilter
}: {
  visualization: ColumnVisualization | undefined;
  numericSummary: ColumnSummary["numeric"];
  column: ColumnSchema;
  valueMode: ProfileValueMode;
  denominator: number;
  onApplyFilter?: (filter: ColumnFilter) => void;
}) {
  if (!visualization) return <span className="miniChart emptyInsight">No chart</span>;
  if (visualization.kind === "numeric") {
    return (
      <NumericHistogram
        visualization={visualization}
        summary={numericSummary}
        compact
        valueMode={valueMode}
        percentDenominator={denominator}
        selectionDisabledReason={
          onApplyFilter ? numericHistogramFilterUnavailableReason(column, visualization.bins) : undefined
        }
        onSelectBin={
          onApplyFilter
            ? (bin, index) => {
                const filter = viewNumericBinFilter(column, bin, index === visualization.bins.length - 1);
                if (filter) onApplyFilter(filter);
              }
            : undefined
        }
      />
    );
  }
  if (visualization.kind === "boolean") {
    const total = Math.max(1, visualization.trueCount + visualization.falseCount);
    const trueDescription = describeProfileValue("True", visualization.trueCount, denominator);
    const falseDescription = describeProfileValue("False", visualization.falseCount, denominator);
    const values = [
      { label: "True", value: true, count: visualization.trueCount, description: trueDescription },
      { label: "False", value: false, count: visualization.falseCount, description: falseDescription }
    ] as const;
    return (
      <span
        className={`booleanMiniChart${onApplyFilter ? " interactive" : ""}`}
        role={onApplyFilter ? "group" : "img"}
        aria-label={`boolean distribution: ${trueDescription}, ${falseDescription}.`}
      >
        <span className="miniChartLegend">
          {values.map((item) => {
            const contents = (
              <>
                {item.label} {formatProfileValue(item.count, denominator, valueMode)}
              </>
            );
            return onApplyFilter ? (
              <button
                type="button"
                className="booleanMiniValue"
                key={item.label}
                aria-label={`Filter ${column.name} to ${item.label}; ${item.description}`}
                title={`Filter ${column.name} to ${item.label} · ${item.description}`}
                onClick={() => onApplyFilter(viewValueSelectionFilter(column, item.value))}
              >
                {contents}
              </button>
            ) : (
              <span key={item.label} title={item.description}>
                {contents}
              </span>
            );
          })}
        </span>
        <span className="stackedMiniChart" aria-hidden="true">
          <i style={{ width: `${(visualization.trueCount / total) * 100}%` }} />
          <b style={{ width: `${(visualization.falseCount / total) * 100}%` }} />
        </span>
      </span>
    );
  }
  if (visualization.kind === "categorical") {
    const visibleCategories = visualization.categories.slice(0, 3);
    const otherCount = visualization.categories
      .slice(3)
      .reduce((count, category) => count + category.count, visualization.otherCount);
    const max = Math.max(1, ...visibleCategories.map((category) => category.count), otherCount);
    const categoryLabel = [
      ...visibleCategories.map((category) => describeProfileValue(category.value, category.count, denominator)),
      ...(otherCount > 0 ? [describeProfileValue("Other", otherCount, denominator)] : [])
    ].join(", ");
    return (
      <span
        className={`categoryMiniChart${onApplyFilter ? " interactive" : ""}`}
        role={onApplyFilter ? "group" : "img"}
        aria-label={`categorical distribution${categoryLabel ? `: ${categoryLabel}` : " with no values"}.`}
      >
        {visibleCategories.map((category, index) => {
          const selectionValue = valueCountSelectionValue(category);
          const description = describeProfileValue(category.value || "Empty string", category.count, denominator);
          const contents = (
            <>
              <span
                className={`categoryMiniLabel${category.value === "" ? " categoryMiniLabelEmpty" : ""}`}
                title={category.value || "Empty string"}
              >
                {category.value}
              </span>
              <i aria-hidden="true" style={{ width: `${(category.count / max) * 100}%` }} />
              <small title={description}>{formatProfileValue(category.count, denominator, valueMode)}</small>
            </>
          );
          return onApplyFilter ? (
            <button
              type="button"
              className="categoryMiniRow interactive"
              key={`${category.value}-${index}`}
              aria-label={`Filter ${column.name} to ${category.value || "empty string"}; ${description}`}
              aria-description={selectionValue === null ? valueSelectionUnavailableReason : undefined}
              title={selectionValue === null ? valueSelectionUnavailableReason : undefined}
              disabled={selectionValue === null}
              onClick={() => {
                if (selectionValue !== null) onApplyFilter(viewValueSelectionFilter(column, selectionValue));
              }}
            >
              {contents}
            </button>
          ) : (
            <span className="categoryMiniRow" key={`${category.value}-${index}`}>
              {contents}
            </span>
          );
        })}
        {otherCount > 0 && (
          <span className="categoryMiniRow">
            <span className="categoryMiniLabel">Other</span>
            <i aria-hidden="true" style={{ width: `${(otherCount / max) * 100}%` }} />
            <small title={describeProfileValue("Other", otherCount, denominator)}>
              {formatProfileValue(otherCount, denominator, valueMode)}
            </small>
          </span>
        )}
      </span>
    );
  }
  const min = visualization.min ?? "n/a";
  const max = visualization.max ?? "n/a";
  const minDisplay = compactDatetimeBound(min);
  const maxDisplay = compactDatetimeBound(max);
  return (
    <span
      className="datetimeMiniChart"
      role="img"
      aria-label={`datetime distribution: minimum ${min}, maximum ${max}.`}
    >
      <span title={`Minimum ${min}`}>
        <b>Min</b> {minDisplay}
      </span>
      <span title={`Maximum ${max}`}>
        <b>Max</b> {maxDisplay}
      </span>
    </span>
  );
}

function compactDatetimeBound(value: string): string {
  const midnight = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?(?:Z|[+-]00:00)?$/u.exec(value);
  if (midnight) return midnight[1];
  return value.replace(/(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})\.0+(Z|[+-]\d{2}:\d{2})?$/u, "$1 $2$3");
}
