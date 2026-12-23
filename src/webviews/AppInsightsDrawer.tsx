import type {
  ColumnPairAnalysisResponse,
  ColumnSchema,
  ColumnSummary,
  DataHealthResponse,
  OperationKind,
  SessionMetadata,
  TransformStep,
  ValuesResponse
} from "../shared/protocol";
import type { FilterModel, SortRule } from "../shared/filterModel";
import { FilterPanel } from "./filters/FilterPanel";
import { SummaryPanel, summaryPanelId, summaryTabId, type SummaryPanelView } from "./summary/SummaryPanel";
import type { ProfileValueMode } from "./profileValueMode";

export interface AppInsightsDrawerProps {
  metadata: SessionMetadata | undefined;
  summaries: ColumnSummary[];
  datasetStatsPending: boolean;
  statsError: string | undefined;
  statsRequestDisabled: boolean;
  schemaById: Map<string, ColumnSchema>;
  selectedSummaryColumnId: string | undefined;
  summaryPanelView: SummaryPanelView;
  profileSupported: boolean;
  filterPanelSupported: boolean;
  filterSupported: boolean;
  sortSupported: boolean;
  columnValuesSupported: boolean;
  filterPanelLabel: string;
  sidePanelLabel: string;
  filterModel: FilterModel;
  failedSort: SortRule[] | undefined;
  columnValues: ReadonlyMap<string, ValuesResponse>;
  canSearchValues: boolean;
  filterPanelTarget: { column: string; openKey: number };
  defaultAdvancedFilter: boolean;
  filtersDisabled: boolean;
  profileValueMode: ProfileValueMode;
  compareColumnIds?: readonly [string, string];
  pairAnalysis?: ColumnPairAnalysisResponse;
  pairAnalysisPending?: boolean;
  pairAnalysisError?: string;
  dataHealth?: DataHealthResponse;
  dataHealthPending?: boolean;
  dataHealthError?: string;
  healthStagingDisabledReason?: string;
  onClose: () => void;
  onRequestStats: () => void;
  onSelectView: (view: SummaryPanelView) => void;
  onCompareColumnIdsChange?: (columnIds: [string, string]) => void;
  onRequestPairAnalysis?: () => void;
  onScanDataHealth?: () => void;
  onStageHealthStep?: (step: TransformStep) => void;
  onProfileValueModeChange: (mode: ProfileValueMode) => void;
  onShowMoreValues: ((column: string) => void) | undefined;
  onApplyFilterModel: (model: FilterModel) => void;
  onRequestValues: (column: string, query?: string) => void;
  onQuickTransform?: (kind: OperationKind) => void;
}

export function AppInsightsDrawer({
  metadata,
  summaries,
  datasetStatsPending,
  statsError,
  statsRequestDisabled,
  schemaById,
  selectedSummaryColumnId,
  summaryPanelView,
  profileSupported,
  filterPanelSupported,
  filterSupported,
  sortSupported,
  columnValuesSupported,
  filterPanelLabel,
  sidePanelLabel,
  filterModel,
  failedSort,
  columnValues,
  canSearchValues,
  filterPanelTarget,
  defaultAdvancedFilter,
  filtersDisabled,
  profileValueMode,
  compareColumnIds,
  pairAnalysis,
  pairAnalysisPending,
  pairAnalysisError,
  dataHealth,
  dataHealthPending,
  dataHealthError,
  healthStagingDisabledReason,
  onClose,
  onRequestStats,
  onSelectView,
  onCompareColumnIdsChange,
  onRequestPairAnalysis,
  onScanDataHealth,
  onStageHealthStep,
  onProfileValueModeChange,
  onShowMoreValues,
  onApplyFilterModel,
  onRequestValues,
  onQuickTransform
}: AppInsightsDrawerProps) {
  return (
    <aside id="openwrangler-insights-panel" className="sidebar" aria-label={sidePanelLabel}>
      <div className="drawerHeader">
        <strong>{profileSupported ? "Column profiles" : filterPanelLabel}</strong>
        <button type="button" className="iconButton codicon codicon-close" aria-label="Close panel" onClick={onClose} />
      </div>
      <SummaryPanel
        metadata={metadata}
        summaries={summaries}
        statsPending={datasetStatsPending}
        statsError={statsError}
        onRequestStats={onRequestStats}
        statsRequestDisabled={statsRequestDisabled}
        schemaById={schemaById}
        selectedColumnId={selectedSummaryColumnId}
        activeView={summaryPanelView}
        profileSupported={profileSupported}
        filtersSupported={filterPanelSupported}
        viewFiltersSupported={filterSupported}
        filtersDisabled={filtersDisabled}
        filtersLabel={filterPanelLabel}
        filterModel={filterModel}
        profileValueMode={profileValueMode}
        compareColumnIds={compareColumnIds}
        pairAnalysis={pairAnalysis}
        pairAnalysisPending={pairAnalysisPending}
        pairAnalysisError={pairAnalysisError}
        dataHealth={dataHealth}
        dataHealthPending={dataHealthPending}
        dataHealthError={dataHealthError}
        healthStagingDisabledReason={healthStagingDisabledReason}
        onSelectView={onSelectView}
        onCompareColumnIdsChange={onCompareColumnIdsChange}
        onRequestPairAnalysis={onRequestPairAnalysis}
        onScanDataHealth={onScanDataHealth}
        onStageHealthStep={onStageHealthStep}
        onProfileValueModeChange={onProfileValueModeChange}
        onShowMoreValues={onShowMoreValues}
        onApplyFilterModel={onApplyFilterModel}
        onQuickTransform={onQuickTransform}
      />
      {summaryPanelView === "filters" && (
        <div
          id={summaryPanelId("filters")}
          className="filtersViewContent"
          role="tabpanel"
          aria-labelledby={summaryTabId("filters")}
        >
          <FilterPanel
            key={JSON.stringify([metadata?.sessionId, filterPanelTarget.openKey])}
            metadata={metadata}
            model={filterModel}
            failedSort={failedSort}
            values={columnValues}
            canSearchValues={canSearchValues}
            columnRequest={filterPanelTarget}
            defaultAdvanced={defaultAdvancedFilter}
            disabled={filtersDisabled}
            filterSupported={filterSupported}
            sortSupported={sortSupported}
            columnValuesSupported={columnValuesSupported}
            onApply={onApplyFilterModel}
            onRequestValues={onRequestValues}
          />
        </div>
      )}
    </aside>
  );
}
