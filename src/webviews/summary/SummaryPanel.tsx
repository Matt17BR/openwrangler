import { lazy, Suspense, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type {
  ColumnPairAnalysisResponse,
  ColumnSchema,
  ColumnSummary,
  DataHealthResponse,
  OperationKind,
  SessionMetadata,
  TransformStep,
  ValueCount
} from "../../shared/protocol";
import { formatSessionRowCount, supportsAnalyticsCapability } from "../../shared/protocol";
import { canStartOperation, supportsOperation } from "../../shared/operations";
import { canRequestLiveSessionMode } from "../../shared/sessionMode";
import type { ColumnFilter, FilterModel } from "../../shared/filterModel";
import {
  countViewColumnNames,
  isActiveColumnFilter,
  numericHistogramFilterUnavailableReason,
  removeViewColumnFilter,
  replaceViewColumnFilter,
  supportsTypedViewComparison,
  valueCountSelectionValue,
  valueSelectionUnavailableReason,
  viewColumnNameUnavailableReason,
  viewNumericBinFilter,
  viewValueSelectionFilter
} from "../../shared/filterModel";
import { formatNumericSummaryNumber, numericExtremumDisplay, numericSumDisplay } from "../numericSummary";
import { ProfileValueToggle } from "../ProfileValueToggle";
import { NumericHistogram } from "../visualizations/NumericHistogram";

const CompareView = lazy(() => import("./CompareView").then((module) => ({ default: module.CompareView })));
const HealthView = lazy(() => import("./HealthView").then((module) => ({ default: module.HealthView })));
import {
  describeProfileValue,
  formatProfilePercent,
  formatProfileValue,
  profileDistributionDenominator,
  type ProfileValueMode
} from "../profileValueMode";

export type SummaryPanelView = "column" | "dataset" | "compare" | "health" | "filters";

interface SummaryPanelProps {
  metadata: SessionMetadata | undefined;
  summaries: ColumnSummary[];
  statsPending?: boolean;
  statsError?: string;
  statsRequestDisabled?: boolean;
  onRequestStats?(): void;
  schemaById: Map<string, ColumnSchema>;
  selectedColumnId?: string;
  activeView: SummaryPanelView;
  profileSupported?: boolean;
  filtersSupported?: boolean;
  viewFiltersSupported?: boolean;
  filtersDisabled?: boolean;
  filtersLabel?: string;
  filterModel?: FilterModel;
  profileValueMode?: ProfileValueMode;
  compareColumnIds?: readonly [string, string];
  pairAnalysis?: ColumnPairAnalysisResponse;
  pairAnalysisPending?: boolean;
  pairAnalysisError?: string;
  dataHealth?: DataHealthResponse;
  dataHealthPending?: boolean;
  dataHealthError?: string;
  healthStagingDisabledReason?: string;
  onSelectView(view: SummaryPanelView): void;
  onCompareColumnIdsChange?(columnIds: [string, string]): void;
  onRequestPairAnalysis?(): void;
  onScanDataHealth?(): void;
  onStageHealthStep?(step: TransformStep): void;
  onProfileValueModeChange?(mode: ProfileValueMode): void;
  onShowMoreValues?(column: string): void;
  onApplyFilterModel?(model: FilterModel): void;
  onQuickTransform?(kind: OperationKind): void;
}

const summaryViews: readonly SummaryPanelView[] = ["column", "compare", "health", "dataset", "filters"];
const MAX_VISIBLE_EXACT_NUMERIC_CHARACTERS = 96;

export function SummaryPanel({
  metadata,
  summaries,
  statsPending = false,
  statsError,
  statsRequestDisabled = false,
  onRequestStats,
  schemaById,
  selectedColumnId,
  activeView,
  profileSupported = true,
  filtersSupported = true,
  viewFiltersSupported = true,
  filtersDisabled = false,
  filtersLabel = "Filters",
  filterModel,
  profileValueMode = "count",
  compareColumnIds,
  pairAnalysis,
  pairAnalysisPending = false,
  pairAnalysisError,
  dataHealth,
  dataHealthPending = false,
  dataHealthError,
  healthStagingDisabledReason,
  onSelectView,
  onCompareColumnIdsChange,
  onRequestPairAnalysis,
  onScanDataHealth,
  onStageHealthStep,
  onProfileValueModeChange,
  onShowMoreValues,
  onApplyFilterModel,
  onQuickTransform
}: SummaryPanelProps) {
  const resolvedColumnId =
    selectedColumnId && schemaById.has(selectedColumnId) ? selectedColumnId : metadata?.schema[0]?.id;
  const selectedSchema = resolvedColumnId ? schemaById.get(resolvedColumnId) : undefined;
  const selectedSummary = resolvedColumnId
    ? summaries.find((summary) => summary.columnId === resolvedColumnId)
    : undefined;
  const compareSupported = profileSupported && supportsAnalyticsCapability(metadata?.capabilities, "pairAnalysis");
  const healthSupported = profileSupported && supportsAnalyticsCapability(metadata?.capabilities, "dataHealth");
  const visibleViews = summaryViews.filter((view) =>
    view === "filters"
      ? filtersSupported
      : view === "compare"
        ? compareSupported
        : view === "health"
          ? healthSupported
          : profileSupported
  );

  return (
    <section className="panel summaryPanel" data-active-view={activeView}>
      <div
        className="summaryViewTabs"
        role="tablist"
        aria-label={summaryViewTabsLabel(
          profileSupported,
          filtersSupported,
          filtersLabel,
          compareSupported,
          healthSupported
        )}
        style={{ gridTemplateColumns: `repeat(${Math.max(1, visibleViews.length)}, minmax(0, 1fr))` }}
      >
        {visibleViews.map((view) => (
          <button
            key={view}
            id={summaryTabId(view)}
            type="button"
            role="tab"
            className="summaryViewTab"
            aria-controls={summaryPanelId(view)}
            aria-selected={activeView === view}
            tabIndex={activeView === view ? 0 : -1}
            data-summary-view={view}
            onClick={() => onSelectView(view)}
            onKeyDown={(event) => moveTabSelection(event, view, visibleViews, onSelectView)}
          >
            {viewLabel(view, filtersLabel)}
          </button>
        ))}
      </div>

      {activeView === "column" && (
        <div
          id={summaryPanelId("column")}
          className="summaryViewContent"
          role="tabpanel"
          aria-labelledby={summaryTabId("column")}
        >
          <SelectedColumnSummary
            metadata={metadata}
            schema={selectedSchema}
            summary={selectedSummary}
            filterModel={filterModel ?? metadata?.filterModel ?? { filters: [], sort: [] }}
            filtersSupported={viewFiltersSupported}
            filtersDisabled={filtersDisabled}
            profileValueMode={profileValueMode}
            onProfileValueModeChange={onProfileValueModeChange}
            onShowMoreValues={onShowMoreValues}
            onApplyFilterModel={onApplyFilterModel}
            onQuickTransform={onQuickTransform}
          />
        </div>
      )}

      {activeView === "compare" && compareSupported && (
        <div
          id={summaryPanelId("compare")}
          className="summaryViewContent summaryViewContentFlush"
          role="tabpanel"
          aria-labelledby={summaryTabId("compare")}
        >
          <Suspense fallback={null}>
            <CompareView
              schema={metadata?.schema ?? []}
              columnIds={compareColumnIds}
              analysis={pairAnalysis}
              pending={pairAnalysisPending}
              error={pairAnalysisError}
              onColumnIdsChange={onCompareColumnIdsChange ?? (() => undefined)}
              onRetry={onRequestPairAnalysis}
            />
          </Suspense>
        </div>
      )}

      {activeView === "health" && healthSupported && (
        <div
          id={summaryPanelId("health")}
          className="summaryViewContent summaryViewContentFlush"
          role="tabpanel"
          aria-labelledby={summaryTabId("health")}
        >
          <Suspense fallback={null}>
            <HealthView
              metadata={metadata}
              schema={metadata?.schema ?? []}
              summaries={summaries}
              dataHealth={dataHealth}
              pending={dataHealthPending}
              error={dataHealthError}
              stagingDisabledReason={healthStagingDisabledReason}
              onRescan={onScanDataHealth ?? (() => undefined)}
              onStageStep={onStageHealthStep ?? (() => undefined)}
            />
          </Suspense>
        </div>
      )}

      {activeView === "dataset" && (
        <div
          id={summaryPanelId("dataset")}
          className="summaryViewContent"
          role="tabpanel"
          aria-labelledby={summaryTabId("dataset")}
        >
          <DatasetSummary
            metadata={metadata}
            pending={statsPending}
            error={statsError}
            disabled={statsRequestDisabled}
            onRequest={onRequestStats}
          />
        </div>
      )}
    </section>
  );
}

export function summaryTabId(view: SummaryPanelView): string {
  return `openwrangler-insights-tab-${view}`;
}

export function summaryPanelId(view: SummaryPanelView): string {
  return `openwrangler-insights-view-${view}`;
}

function SelectedColumnSummary({
  metadata,
  schema,
  summary,
  filterModel,
  filtersSupported,
  filtersDisabled,
  profileValueMode,
  onProfileValueModeChange,
  onShowMoreValues,
  onApplyFilterModel,
  onQuickTransform
}: {
  metadata: SessionMetadata | undefined;
  schema: ColumnSchema | undefined;
  summary: ColumnSummary | undefined;
  filterModel: FilterModel;
  filtersSupported: boolean;
  filtersDisabled: boolean;
  profileValueMode: ProfileValueMode;
  onProfileValueModeChange?: (mode: ProfileValueMode) => void;
  onShowMoreValues?: (column: string) => void;
  onApplyFilterModel?: (model: FilterModel) => void;
  onQuickTransform?: (kind: OperationKind) => void;
}) {
  if (!metadata) {
    return (
      <p className="summaryPlaceholder" role="status">
        Preparing column summary...
      </p>
    );
  }
  if (!schema) {
    return <p className="summaryPlaceholder">This dataset has no columns.</p>;
  }

  const displayName = schemaDisplayName(schema, metadata.schema);
  const columnNameUnavailableReason = viewColumnNameUnavailableReason(
    schema.name,
    countViewColumnNames(metadata.schema).get(schema.name) ?? 0
  );
  const activeFilter = filterModel.filters.find(
    (filter) => filter.column === schema.name && isActiveColumnFilter(filter)
  );
  const canFilter =
    filtersSupported &&
    !filtersDisabled &&
    columnNameUnavailableReason === undefined &&
    supportsTypedViewComparison(schema.type) &&
    onApplyFilterModel !== undefined;
  const applyProfileFilter = (filter: ColumnFilter) => {
    if (!canFilter || !onApplyFilterModel) return;
    onApplyFilterModel(replaceViewColumnFilter(filterModel, filter));
  };
  const clearProfileFilter = () => {
    if (!filtersSupported || filtersDisabled || !onApplyFilterModel) return;
    onApplyFilterModel(removeViewColumnFilter(filterModel, schema.name));
  };
  const distributionDenominator = summary ? profileDistributionDenominator(summary) : 0;
  const numericVisualization = summary?.visualization?.kind === "numeric" ? summary.visualization : undefined;
  return (
    <>
      <header className="summaryColumnHeader">
        <div>
          <span className="summaryEyebrow">Selected column</span>
          <h2>{displayName}</h2>
        </div>
        <span className="summaryTypeBadge" title={schema.rawType}>
          {schema.rawType}
        </span>
      </header>

      {columnNameUnavailableReason && (
        <p className="mutedText" role="status">
          {columnNameUnavailableReason}
        </p>
      )}

      {activeFilter && (
        <div className="profileFilterStatus" role="status" aria-live="polite">
          <span className="codicon codicon-filter" aria-hidden="true" />
          <span title={describeProfileFilter(activeFilter)}>{describeProfileFilter(activeFilter)}</span>
          <button
            type="button"
            className="profileFilterClear codicon codicon-close"
            aria-label={`Clear filter for ${displayName}`}
            title={`Clear filter for ${displayName}`}
            disabled={filtersDisabled || !filtersSupported || !onApplyFilterModel}
            onClick={clearProfileFilter}
          />
        </div>
      )}

      <DistributionValueToggle mode={profileValueMode} onChange={onProfileValueModeChange} />

      {!summary ? (
        <p className="summaryPlaceholder" role="status" aria-live="polite">
          Profiling selected column...
        </p>
      ) : (
        <>
          <ColumnCompletenessBar summary={summary} />

          <dl className="summaryStatGrid">
            <dt>Rows</dt>
            <dd>{summary.totalCount.toLocaleString()}</dd>
            <dt>Null</dt>
            <ProfileCountValue
              label="Null"
              value={summary.nullCount}
              denominator={summary.totalCount}
              mode={profileValueMode}
            />
            {(summary.type !== "string" || summary.nanCount > 0) && (
              <>
                <dt>NaN</dt>
                <ProfileCountValue
                  label="NaN"
                  value={summary.nanCount}
                  denominator={summary.totalCount}
                  mode={profileValueMode}
                />
              </>
            )}
            <dt>Distinct</dt>
            {summary.distinctCount === undefined ? (
              <dd>n/a</dd>
            ) : (
              <ProfileCountValue
                label="Distinct"
                value={summary.distinctCount}
                denominator={summary.totalCount}
                mode={profileValueMode}
              />
            )}
            <TypeSpecificStats
              summary={summary}
              mode={profileValueMode}
              onSelectBoolean={
                canFilter ? (value) => applyProfileFilter(viewValueSelectionFilter(schema, value)) : undefined
              }
            />
          </dl>

          {numericVisualization && (
            <section className="summaryDistributionChart" aria-labelledby={`summary-distribution-${summary.columnId}`}>
              <h3 id={`summary-distribution-${summary.columnId}`}>Distribution</h3>
              <NumericHistogram
                visualization={numericVisualization}
                summary={summary.numeric}
                valueMode={profileValueMode}
                percentDenominator={distributionDenominator}
                selectionDisabledReason={
                  canFilter ? numericHistogramFilterUnavailableReason(schema, numericVisualization.bins) : undefined
                }
                onSelectBin={
                  canFilter
                    ? (bin, index) => {
                        const filter = viewNumericBinFilter(
                          schema,
                          bin,
                          index === numericVisualization.bins.length - 1
                        );
                        if (filter) applyProfileFilter(filter);
                      }
                    : undefined
                }
              />
            </section>
          )}

          <TopValues
            summary={summary}
            mode={profileValueMode}
            denominator={distributionDenominator}
            onShowMoreValues={canFilter && onShowMoreValues ? () => onShowMoreValues(schema.name) : undefined}
            onSelectValue={
              canFilter
                ? (item) => {
                    const value = valueCountSelectionValue(item);
                    if (value !== null) applyProfileFilter(viewValueSelectionFilter(schema, value));
                  }
                : undefined
            }
          />

          {onQuickTransform &&
            !filtersDisabled &&
            (canStartOperation(metadata) || canRequestLiveSessionMode(metadata, "editing")) && (
              <QuickTransformActions
                metadata={metadata}
                schema={schema}
                summary={summary}
                onQuickTransform={onQuickTransform}
              />
            )}
        </>
      )}
    </>
  );
}

function ColumnCompletenessBar({ summary }: { summary: ColumnSummary }) {
  if (summary.totalCount <= 0) return null;
  const missingCount = Math.min(summary.totalCount, summary.nullCount + summary.nanCount);
  const validCount = Math.max(0, summary.totalCount - missingCount);
  const validPercent = (validCount / summary.totalCount) * 100;
  const missingPercent = (missingCount / summary.totalCount) * 100;
  return (
    <div className="summaryCompleteness">
      <div className="summaryCompletenessTrack" aria-hidden="true">
        <span className="summaryCompletenessValid" style={{ width: `${validPercent}%` }} />
        {missingCount > 0 && (
          <span className="summaryCompletenessMissing" style={{ width: `${Math.max(1.5, missingPercent)}%` }} />
        )}
      </div>
      <div className="summaryCompletenessMeta">
        <span>
          <strong>{validPercent.toFixed(validPercent === 100 || validPercent === 0 ? 0 : 2)}%</strong> valid (
          {validCount.toLocaleString()})
        </span>
        <span className={missingCount > 0 ? "summaryCompletenessWarning" : undefined}>
          {summary.nullCount.toLocaleString()} null
          {summary.nanCount > 0 ? ` · ${summary.nanCount.toLocaleString()} NaN` : ""}
        </span>
      </div>
    </div>
  );
}

function QuickTransformActions({
  metadata,
  schema,
  summary,
  onQuickTransform
}: {
  metadata: SessionMetadata;
  schema: ColumnSchema;
  summary: ColumnSummary;
  onQuickTransform: (kind: OperationKind) => void;
}) {
  const missingCount = summary.nullCount + summary.nanCount;
  const isNumeric = schema.type === "integer" || schema.type === "float" || schema.type === "decimal";
  const isTemporal = schema.type === "date" || schema.type === "datetime";
  const actions: Array<{
    kind: OperationKind;
    icon: string;
    label: string;
    hint: string;
    primary?: boolean;
  }> = [];

  if (missingCount > 0 && supportsOperation(metadata.capabilities, "fillMissingValues")) {
    const medianHint =
      isNumeric && summary.numeric && typeof summary.numeric.median === "number"
        ? `median ${formatNumber(summary.numeric.median)}`
        : "fill values";
    actions.push({
      kind: "fillMissingValues",
      icon: "codicon-wand",
      label: `Fill ${missingCount.toLocaleString()} ${missingCount === 1 ? "null" : "nulls"}`,
      hint: medianHint,
      primary: true
    });
  }
  if (missingCount > 0 && supportsOperation(metadata.capabilities, "dropMissingRows")) {
    actions.push({
      kind: "dropMissingRows",
      icon: "codicon-trash",
      label: "Drop missing rows",
      hint: `${missingCount.toLocaleString()} ${missingCount === 1 ? "row" : "rows"}`
    });
  }
  if (isNumeric && supportsOperation(metadata.capabilities, "roundNumber")) {
    actions.push({
      kind: "roundNumber",
      icon: "codicon-symbol-numeric",
      label: "Round decimals",
      hint: schema.rawType
    });
  }
  if (schema.type === "string" && supportsOperation(metadata.capabilities, "stripText")) {
    actions.push({
      kind: "stripText",
      icon: "codicon-whitespace",
      label: "Trim whitespace",
      hint: schema.name
    });
  }
  if (schema.type === "string" && supportsOperation(metadata.capabilities, "findReplace")) {
    actions.push({
      kind: "findReplace",
      icon: "codicon-replace",
      label: "Find and replace",
      hint: schema.name
    });
  }
  if (isTemporal && supportsOperation(metadata.capabilities, "formatDatetime")) {
    actions.push({
      kind: "formatDatetime",
      icon: "codicon-calendar",
      label: "Format datetime",
      hint: schema.rawType
    });
  }
  if (supportsOperation(metadata.capabilities, "formula")) {
    actions.push({
      kind: "formula",
      icon: "codicon-add",
      label: "Formula column",
      hint: `from ${schema.name}`
    });
  }

  if (actions.length === 0) return null;

  return (
    <section className="summaryQuickTransforms" aria-labelledby={`summary-quick-transforms-${summary.columnId}`}>
      <div className="summaryQuickTransformsHeader">
        <h3 id={`summary-quick-transforms-${summary.columnId}`}>Quick transforms</h3>
        <span className="summaryQuickTransformsColumn" title={schema.name}>
          {schema.name}
        </span>
      </div>
      <div className="summaryQuickTransformList">
        {actions.slice(0, 4).map((action) => (
          <button
            key={action.kind}
            type="button"
            className={`quickTransformButton${action.primary ? " primary" : ""}`}
            onClick={() => onQuickTransform(action.kind)}
          >
            <span className={`codicon ${action.icon}`} aria-hidden="true" />
            <span className="quickTransformLabel">{action.label}</span>
            <span className="quickTransformHint">{action.hint}</span>
            <span className="codicon codicon-chevron-right quickTransformChevron" aria-hidden="true" />
          </button>
        ))}
      </div>
    </section>
  );
}

function TypeSpecificStats({
  summary,
  mode,
  onSelectBoolean
}: {
  summary: ColumnSummary;
  mode: ProfileValueMode;
  onSelectBoolean?: (value: boolean) => void;
}) {
  const distributionDenominator = profileDistributionDenominator(summary);
  if (summary.text) {
    return (
      <>
        <dt>Empty</dt>
        <ProfileCountValue label="Empty" value={summary.text.emptyCount} denominator={summary.totalCount} mode={mode} />
        <dt>Min length</dt>
        <dd>{formatNumber(summary.text.minLength)}</dd>
        <dt>Max length</dt>
        <dd>{formatNumber(summary.text.maxLength)}</dd>
        <dt>Mean length</dt>
        <dd>{formatNumber(summary.text.meanLength)}</dd>
        {summary.visualization?.kind === "categorical" && summary.visualization.otherCount > 0 && (
          <>
            <dt>Other values</dt>
            <ProfileCountValue
              label="Other values"
              value={summary.visualization.otherCount}
              denominator={distributionDenominator}
              mode={mode}
            />
          </>
        )}
      </>
    );
  }

  if (summary.numeric) {
    const minimum = numericExtremumDisplay(summary.numeric, "min");
    const maximum = numericExtremumDisplay(summary.numeric, "max");
    const sum = numericSumDisplay(summary.numeric);
    return (
      <>
        <dt>Min</dt>
        <ExactNumericValue label="Minimum" value={minimum} />
        <dt>Max</dt>
        <ExactNumericValue label="Maximum" value={maximum} />
        <dt>Sum</dt>
        <ExactNumericValue label="Sum" value={sum} />
        <dt>Mean</dt>
        <dd>{formatNumber(summary.numeric.mean)}</dd>
        <dt>Median</dt>
        <dd>{formatNumber(summary.numeric.median)}</dd>
        <dt>Std. deviation</dt>
        <dd>{formatNumber(summary.numeric.std)}</dd>
      </>
    );
  }

  if (summary.visualization?.kind === "datetime") {
    return (
      <>
        <dt>Min</dt>
        <dd>{summary.visualization.min ?? "n/a"}</dd>
        <dt>Max</dt>
        <dd>{summary.visualization.max ?? "n/a"}</dd>
      </>
    );
  }

  if (summary.visualization?.kind === "boolean") {
    return (
      <>
        <dt>True</dt>
        <ProfileCountValue
          label="True"
          value={summary.visualization.trueCount}
          denominator={distributionDenominator}
          mode={mode}
          onSelect={onSelectBoolean ? () => onSelectBoolean(true) : undefined}
        />
        <dt>False</dt>
        <ProfileCountValue
          label="False"
          value={summary.visualization.falseCount}
          denominator={distributionDenominator}
          mode={mode}
          onSelect={onSelectBoolean ? () => onSelectBoolean(false) : undefined}
        />
      </>
    );
  }

  if (summary.visualization?.kind === "categorical" && summary.visualization.otherCount > 0) {
    return (
      <>
        <dt>Other values</dt>
        <ProfileCountValue
          label="Other values"
          value={summary.visualization.otherCount}
          denominator={distributionDenominator}
          mode={mode}
        />
      </>
    );
  }

  return null;
}

function ProfileCountValue({
  label,
  value,
  denominator,
  mode,
  onSelect
}: {
  label: string;
  value: number;
  denominator: number;
  mode: ProfileValueMode;
  onSelect?: () => void;
}) {
  const description = describeProfileValue(label, value, denominator);
  if (onSelect) {
    return (
      <dd title={description}>
        <button
          type="button"
          className="profileStatFilter"
          aria-label={`Filter to ${label}; ${description}`}
          title={`Filter to ${label} · ${description}`}
          onClick={onSelect}
        >
          {formatProfileValue(value, denominator, mode)}
        </button>
      </dd>
    );
  }
  return (
    <dd title={description} aria-label={description}>
      {formatProfileValue(value, denominator, mode)}
    </dd>
  );
}

function ExactNumericValue({
  label,
  value
}: {
  label: "Minimum" | "Maximum" | "Sum";
  value: ReturnType<typeof numericExtremumDisplay>;
}) {
  if (!value) return <dd>n/a</dd>;
  const visibleValue = value.exact ? boundedExactNumericText(value.display) : value.display;
  return (
    <dd
      className={value.exact ? "exactNumericExtremum" : undefined}
      title={value.exact ? `${label}: ${value.display}` : undefined}
      aria-label={`${label} ${value.display}`}
    >
      {visibleValue}
    </dd>
  );
}

function boundedExactNumericText(value: string): string {
  if (value.length <= MAX_VISIBLE_EXACT_NUMERIC_CHARACTERS) return value;
  const leadingCharacters = Math.ceil((MAX_VISIBLE_EXACT_NUMERIC_CHARACTERS - 1) / 2);
  const trailingCharacters = MAX_VISIBLE_EXACT_NUMERIC_CHARACTERS - leadingCharacters - 1;
  return `${value.slice(0, leadingCharacters)}…${value.slice(-trailingCharacters)}`;
}

function DistributionValueToggle({
  mode,
  onChange
}: {
  mode: ProfileValueMode;
  onChange?: (mode: ProfileValueMode) => void;
}) {
  return (
    <div className="distributionValueControls">
      <ProfileValueToggle mode={mode} onChange={onChange} ariaLabel="Distribution values" />
    </div>
  );
}

function TopValues({
  summary,
  mode,
  denominator,
  onShowMoreValues,
  onSelectValue
}: {
  summary: ColumnSummary;
  mode: ProfileValueMode;
  denominator: number;
  onShowMoreValues?: () => void;
  onSelectValue?: (item: ValueCount) => void;
}) {
  const categorical = summary.visualization?.kind === "categorical" ? summary.visualization : undefined;
  const compactValues = categorical?.categories ?? [];
  const values =
    summary.type === "string" && summary.topValues.length > compactValues.length ? summary.topValues : compactValues;
  const compactDistributionCount =
    compactValues.reduce((total, item) => total + item.count, 0) + (categorical?.otherCount ?? 0);
  const otherCount = Math.max(0, compactDistributionCount - values.reduce((total, item) => total + item.count, 0));
  const valuesTruncated =
    (categorical !== undefined || summary.type === "string") &&
    (otherCount > 0 || (summary.distinctCount ?? values.length) > values.length);
  if (values.length === 0 && otherCount === 0 && !(valuesTruncated && onShowMoreValues)) return null;
  const maximum = Math.max(1, ...values.map((item) => item.count), otherCount);

  return (
    <section className="summaryTopValues" aria-labelledby={`summary-top-values-${summary.columnId}`}>
      <h3 id={`summary-top-values-${summary.columnId}`}>Top values</h3>
      <div className="topValues">
        {values.map((item, index) => (
          <TopValueRow
            key={topValueKey(item, index)}
            item={item}
            maximum={maximum}
            denominator={denominator}
            mode={mode}
            onSelect={onSelectValue ? () => onSelectValue(item) : undefined}
          />
        ))}
        {otherCount > 0 && (
          <TopValueRow
            item={{ value: "Other", count: otherCount }}
            maximum={maximum}
            denominator={denominator}
            mode={mode}
          />
        )}
      </div>
      {valuesTruncated && onShowMoreValues && (
        <button type="button" className="summaryMoreValues" onClick={onShowMoreValues}>
          More values…
        </button>
      )}
    </section>
  );
}

function TopValueRow({
  item,
  maximum,
  denominator,
  mode,
  onSelect
}: {
  item: ValueCount;
  maximum: number;
  denominator: number;
  mode: ProfileValueMode;
  onSelect?: () => void;
}) {
  const label = item.value.length === 0 ? "Empty string" : item.value;
  const count = `${item.count.toLocaleString()} ${item.count === 1 ? "row" : "rows"}`;
  const percent = formatProfilePercent(item.count, denominator);
  const displayedValue = mode === "count" ? item.count.toLocaleString() : percent;
  const unavailable = item.selectionValue === null;
  const contents = (
    <>
      <span title={label}>{label}</span>
      <meter min={0} max={maximum} value={item.count} aria-label={`${label}: ${count}, ${percent}`} />
      <small>{displayedValue}</small>
    </>
  );
  if (!onSelect) {
    return (
      <div className="barRow" title={`${count} · ${percent}`}>
        {contents}
      </div>
    );
  }
  return (
    <button
      type="button"
      className="barRow profileDistributionRow"
      aria-label={`Filter to ${label}; ${count}, ${percent}`}
      aria-description={unavailable ? valueSelectionUnavailableReason : undefined}
      title={unavailable ? valueSelectionUnavailableReason : `Filter to ${label} · ${count} · ${percent}`}
      disabled={unavailable}
      onClick={() => {
        if (!unavailable) onSelect();
      }}
    >
      {contents}
    </button>
  );
}

function DatasetSummary({
  metadata,
  pending,
  error,
  disabled,
  onRequest
}: {
  metadata: SessionMetadata | undefined;
  pending: boolean;
  error?: string;
  disabled: boolean;
  onRequest?: () => void;
}) {
  const stats = metadata?.stats;
  const missingByColumn = stats?.missingValuesByColumn.filter((item) => item.count > 0) ?? [];
  const missingMaximum =
    metadata?.filteredShape.rows ?? missingByColumn.reduce((maximum, item) => Math.max(maximum, item.count), 1);

  return (
    <>
      <header className="summaryDatasetHeader">
        <span className="summaryEyebrow">Current view</span>
        <h2>Dataset</h2>
      </header>
      <dl className="summaryStatGrid dataSummaryStats">
        <dt>Rows</dt>
        <dd>{metadata ? formatSessionRowCount(metadata.filteredShape.rows) : "Loading"}</dd>
        <dt>Columns</dt>
        <dd>{metadata?.filteredShape.columns.toLocaleString() ?? "Loading"}</dd>
        {metadata && metadata.shape.rows !== metadata.filteredShape.rows && (
          <>
            <dt>Rows before filters</dt>
            <dd>{formatSessionRowCount(metadata.shape.rows)}</dd>
          </>
        )}
      </dl>

      {!stats ? (
        <div className="summaryPlaceholder">
          <p role="status" aria-live="polite">
            {pending
              ? "Profiling dataset statistics..."
              : error
                ? `Dataset statistics failed: ${error}`
                : "Dataset statistics have not been calculated."}
          </p>
          {!pending && onRequest && (
            <button type="button" className="secondaryButton" disabled={disabled} onClick={onRequest}>
              {error ? "Retry dataset statistics" : "Calculate dataset statistics"}
            </button>
          )}
        </div>
      ) : (
        <>
          <dl className="summaryStatGrid">
            <dt>Missing cells</dt>
            <dd>{stats.missingCells.toLocaleString()}</dd>
            <dt>Rows with missing values</dt>
            <dd>{stats.missingRows.toLocaleString()}</dd>
            <dt>Duplicate rows</dt>
            <dd>
              {stats.duplicateRows === null
                ? "Unavailable for these column values"
                : stats.duplicateRows.toLocaleString()}
            </dd>
          </dl>

          <details className="summaryGroup" open={missingByColumn.length > 0}>
            <summary>Missing values by column</summary>
            {missingByColumn.length === 0 ? (
              <p className="mutedText">No missing values.</p>
            ) : (
              <div className="missingList">
                {missingByColumn.map((item, index) => (
                  <div key={`${item.column}-${index}`} className="barRow">
                    <span title={item.column}>{item.column}</span>
                    <meter
                      min={0}
                      max={missingMaximum}
                      value={item.count}
                      aria-label={`${item.column}: ${item.count.toLocaleString()} missing`}
                    />
                    <small>{item.count.toLocaleString()}</small>
                  </div>
                ))}
              </div>
            )}
          </details>
        </>
      )}
    </>
  );
}

function moveTabSelection(
  event: ReactKeyboardEvent<HTMLButtonElement>,
  currentView: SummaryPanelView,
  visibleViews: readonly SummaryPanelView[],
  onSelectView: (view: SummaryPanelView) => void
): void {
  const currentIndex = visibleViews.indexOf(currentView);
  if (currentIndex < 0 || visibleViews.length === 0) return;
  let nextIndex: number;
  if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % visibleViews.length;
  else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + visibleViews.length) % visibleViews.length;
  else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = visibleViews.length - 1;
  else return;

  event.preventDefault();
  const nextView = visibleViews[nextIndex];
  event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-summary-view="${nextView}"]`)?.focus();
  onSelectView(nextView);
}

function schemaDisplayName(schema: ColumnSchema, allColumns: readonly ColumnSchema[]): string {
  const duplicateCount = allColumns.filter((column) => column.name === schema.name).length;
  return duplicateCount > 1 ? `${schema.name} (column ${schema.position + 1})` : schema.name;
}

function topValueKey(item: ValueCount, index: number): string {
  return `${item.value}-${item.count}-${index}`;
}

function describeProfileFilter(filter: ColumnFilter): string {
  if (filter.valueFilter?.selectedValues.length === 1 && filter.predicates.length === 0) {
    return `Filter: ${displayFilterValue(filter.valueFilter.selectedValues[0])}`;
  }
  if (filter.predicates.length === 2) {
    const lower = filter.predicates.find((predicate) => predicate.operator === "gte");
    const upper = filter.predicates.find((predicate) => predicate.operator === "lt" || predicate.operator === "lte");
    if (lower?.value !== undefined && upper?.value !== undefined) {
      return `Filter: ${displayFilterValue(lower.value)} to ${displayFilterValue(upper.value)}`;
    }
  }
  return "Filter active";
}

function displayFilterValue(value: unknown): string {
  if (
    value &&
    typeof value === "object" &&
    "kind" in value &&
    value.kind === "typedSelection" &&
    "cell" in value &&
    value.cell &&
    typeof value.cell === "object" &&
    "display" in value.cell &&
    typeof value.cell.display === "string"
  ) {
    return value.cell.display.length === 0 ? "Empty string" : value.cell.display;
  }
  if (typeof value === "string") return value.length === 0 ? "Empty string" : value;
  return String(value);
}

function viewLabel(view: SummaryPanelView, filtersLabel: string): string {
  if (view === "column") return "Column";
  if (view === "dataset") return "Dataset";
  if (view === "compare") return "Compare";
  if (view === "health") return "Health";
  return filtersLabel;
}

function summaryViewTabsLabel(
  profileSupported: boolean,
  filtersSupported: boolean,
  filtersLabel: string,
  compareSupported: boolean,
  healthSupported: boolean
): string {
  if (!profileSupported) return `${filtersLabel} view`;
  const analytics = [compareSupported ? "compare" : "", healthSupported ? "health" : ""].filter(Boolean);
  const profileLabel =
    analytics.length === 0
      ? "Inspector view"
      : `Inspector, ${analytics.join(", ")} view${analytics.length === 1 ? "" : "s"}`;
  if (!filtersSupported) return profileLabel;
  if (filtersLabel === "Sorts") return `${profileLabel.replace(/ view$/u, "")} and sorts view`;
  if (filtersLabel === "Filters / Sorts") return `${profileLabel.replace(/ view$/u, "")}, filters, and sorts view`;
  return `${profileLabel.replace(/ view$/u, "")} and filters view`;
}

const formatNumber = formatNumericSummaryNumber;
