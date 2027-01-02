import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  RefObject
} from "react";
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
const MIN_HEADER_CATEGORY_ROWS = 2;
const MAX_HEADER_CATEGORY_ROWS = 5;
const HEADER_PROFILE_STEP_PX = 22;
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
  const [showProfiles, setShowProfiles] = useState(disabled ? false : insightsOnOpen);
  const [headerCategoryLimit, setHeaderCategoryLimit] = useState(MIN_HEADER_CATEGORY_ROWS);
  const [fitState, setFitState] = useState({ compact: false, sessionId });
  const [fitAnnouncement, setFitAnnouncement] = useState({ message: "", sessionId });
  const compact = showProfiles && !disabled && fitState.sessionId === sessionId && fitState.compact;
  const compactHistogramHeight = 36 + (headerCategoryLimit - MIN_HEADER_CATEGORY_ROWS) * 12;
  const beginHeaderProfileResize = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (disabled || !showProfiles || compact) return;
      event.preventDefault();
      const startY = event.clientY;
      const startLimit = headerCategoryLimit;
      const onPointerMove = (moveEvent: PointerEvent) => {
        const deltaSteps = Math.round((moveEvent.clientY - startY) / HEADER_PROFILE_STEP_PX);
        const nextLimit = Math.max(
          MIN_HEADER_CATEGORY_ROWS,
          Math.min(MAX_HEADER_CATEGORY_ROWS, startLimit + deltaSteps)
        );
        setHeaderCategoryLimit(nextLimit);
      };
      const stop = () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
      };
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
    },
    [compact, disabled, headerCategoryLimit, showProfiles]
  );
  const resizeHeaderProfileWithKeyboard = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (disabled || !showProfiles || compact) return;
      if (event.key === "ArrowDown") {
        setHeaderCategoryLimit((current) => Math.min(MAX_HEADER_CATEGORY_ROWS, current + 1));
      } else if (event.key === "ArrowUp") {
        setHeaderCategoryLimit((current) => Math.max(MIN_HEADER_CATEGORY_ROWS, current - 1));
      } else if (event.key === "Home") {
        setHeaderCategoryLimit(MIN_HEADER_CATEGORY_ROWS);
      } else if (event.key === "End") {
        setHeaderCategoryLimit(MAX_HEADER_CATEGORY_ROWS);
      } else {
        return;
      }
      event.preventDefault();
    },
    [compact, disabled, showProfiles]
  );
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

  const hasVisibleSummaryDistribution = useMemo(
    () =>
      showProfiles &&
      !disabled &&
      visibleColumns.some((column) => {
        const summary = summaryByColumnId.get(column.id);
        return summary?.visualization !== undefined;
      }),
    [disabled, showProfiles, summaryByColumnId, visibleColumns]
  );
  const fitStateRef = useRef(fitState);
  const fitAnnouncementRef = useRef(fitAnnouncement);
  useLayoutEffect(() => {
    fitStateRef.current = fitState;
    fitAnnouncementRef.current = fitAnnouncement;
  }, [fitAnnouncement, fitState]);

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
      const currentFitState = fitStateRef.current;
      const currentAnnouncement = fitAnnouncementRef.current;
      const hasDistributions = header.querySelector(".summaryDistribution") !== null;
      if (!hasDistributions) {
        if (currentFitState.sessionId === sessionId && currentFitState.compact) {
          setFitState({ compact: false, sessionId });
        }
        if (currentAnnouncement.sessionId === sessionId && currentAnnouncement.message !== "") {
          setFitAnnouncement({ message: "", sessionId });
        }
        return;
      }

      // offsetHeight and clientHeight share the element's layout-pixel
      // coordinate system. getBoundingClientRect() is scaled by CSS zoom,
      // which would make a 200%-zoom editor compact profiles too early.
      const expandedHeight = profileHeaderHeight(header, false);
      if (expandedHeight <= 0) return;
      const currentCompact = currentFitState.sessionId === sessionId && currentFitState.compact;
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
  }, [disabled, hasVisibleSummaryDistribution, headerCategoryLimit, scrollerRef, sessionId, showProfiles, valueMode]);

  const completenessForColumn = useCallback(
    (columnId: string): { validRatio: number; missingRatio: number } | undefined => {
      const summary = summaryByColumnId.get(columnId);
      if (!summary || summary.totalCount <= 0) return undefined;
      const missingCount = Math.min(summary.totalCount, summary.nullCount + summary.nanCount);
      const missingRatio = missingCount / summary.totalCount;
      return { validRatio: Math.max(0, 1 - missingRatio), missingRatio };
    },
    [summaryByColumnId]
  );

  const renderColumnProfile = (column: ColumnSchema, filterAvailable: boolean): ReactNode => {
    if (!showProfiles) return null;
    const summary = summaryByColumnId.get(column.id);
    if (!summary) return <span className="columnInsight emptyInsight">Profiling…</span>;
    const distributionDenominator = profileDistributionDenominator(summary);
    const applyFilter =
      filterAvailable && onApplyFilter ? (filter: ColumnFilter): void => onApplyFilter(column, filter) : undefined;
    return (
      <div className={`columnInsight${compact ? " compact" : ""}`} data-profile-rows={headerCategoryLimit}>
        <div className="exactSummaryStats">
          <HeaderProfileValue
            label="Missing"
            value={summary.nullCount + summary.nanCount}
            denominator={summary.totalCount}
            mode={valueMode}
          />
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
            categoryLimit={headerCategoryLimit}
            compactHistogramHeight={compactHistogramHeight}
            onApplyFilter={applyFilter}
          />
        </div>
      </div>
    );
  };

  const headerResizeHandle =
    showProfiles && !disabled && !compact ? (
      <button
        type="button"
        className="headerProfileResizeHandle"
        role="slider"
        aria-label="Resize column header profiles"
        aria-orientation="vertical"
        aria-valuemin={MIN_HEADER_CATEGORY_ROWS}
        aria-valuemax={MAX_HEADER_CATEGORY_ROWS}
        aria-valuenow={headerCategoryLimit}
        aria-valuetext={`Showing up to ${headerCategoryLimit} top category rows`}
        title={`Drag vertically to expand header profiles (${headerCategoryLimit} of ${MAX_HEADER_CATEGORY_ROWS} top categories)`}
        onPointerDown={beginHeaderProfileResize}
        onKeyDown={resizeHeaderProfileWithKeyboard}
      />
    ) : null;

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

  return {
    beginHeaderProfileResize: showProfiles && !disabled && !compact ? beginHeaderProfileResize : undefined,
    completenessForColumn,
    controls,
    headerRef,
    headerResizeHandle,
    renderColumnProfile
  };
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
  categoryLimit,
  compactHistogramHeight,
  onApplyFilter
}: {
  visualization: ColumnVisualization | undefined;
  numericSummary: ColumnSummary["numeric"];
  column: ColumnSchema;
  valueMode: ProfileValueMode;
  denominator: number;
  categoryLimit: number;
  compactHistogramHeight: number;
  onApplyFilter?: (filter: ColumnFilter) => void;
}) {
  if (!visualization) return <span className="miniChart emptyInsight">No chart</span>;
  if (visualization.kind === "numeric") {
    return (
      <NumericHistogram
        visualization={visualization}
        summary={numericSummary}
        compact
        compactHeight={compactHistogramHeight}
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
    const visibleCategories = visualization.categories.slice(0, categoryLimit);
    const otherCount = visualization.categories
      .slice(categoryLimit)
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
              <span className="categoryMiniLabel" title={category.value}>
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
  return (
    <span
      className="datetimeMiniChart"
      role="img"
      aria-label={`datetime distribution: minimum ${min}, maximum ${max}.`}
    >
      <span title={`Minimum ${min}`}>
        <b>Min</b> {min}
      </span>
      <span title={`Maximum ${max}`}>
        <b>Max</b> {max}
      </span>
    </span>
  );
}
