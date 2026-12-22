import type { SessionMetadata } from "../shared/protocol";
import { engineLabel, formatSessionRowCount, isDuckDBTableSource, sourceDisplayLabel } from "../shared/protocol";
import type { FilterModel } from "../shared/filterModel";
import { canStartOperation } from "../shared/operations";
import { cleaningUnavailableReason, sessionModeAction } from "../shared/sessionMode";
import type { SummaryPanelView } from "./summary/SummaryPanel";
import { ColumnSearch } from "./ColumnSearch";
import { SessionModeControl } from "./SessionModeControl";
import { isSwitchableFileBackend, type OperationIntent } from "./appState";

export interface AppToolbarProps {
  metadata: SessionMetadata | undefined;
  displayMetadata: SessionMetadata | undefined;
  filterModel: FilterModel;
  selectedColumnId: string | undefined;
  canChangeImportOptions: boolean;
  loading: boolean;
  mutationPending: boolean;
  projectionLoading: boolean;
  importOptionsPending: boolean;
  importOptionsDisabled: boolean;
  copiedPlanPending: boolean;
  sessionModeChangePending: boolean;
  importActivity: { activity: string; pendingEngine: string | undefined } | undefined;
  inspectionMode: boolean;
  snapshotMode: boolean;
  profileSupported: boolean;
  filterPanelSupported: boolean;
  filterPanelLabel: string;
  sidePanelLabel: string;
  sidePanelOpen: boolean;
  schemaRailOpen: boolean;
  projectionStatusId: string | undefined;
  projectionActionTitle: string | undefined;
  copiedPlanTitle: string | undefined;
  onToggleSchemaRail: () => void;
  onRequestImportOptionsChange: (actionId?: string, trigger?: HTMLButtonElement) => void;
  onRequestOperationIntent: (intent: OperationIntent) => void;
  onSendPlanAction: (
    action: "applyDraft" | "discardDraft" | "undoStep" | "redoStep",
    returnTarget?: HTMLButtonElement
  ) => void;
  onExportData: () => void;
  onToggleSidePanel: (initialView: SummaryPanelView, trigger: HTMLButtonElement) => void;
  onRequestColumnReveal: (columnId: string) => void;
  onRequestSessionModeChange: (target: "viewing" | "editing", trigger: HTMLButtonElement) => void;
  onChangeBackend: () => void;
}

export function AppToolbar({
  metadata,
  displayMetadata,
  filterModel,
  selectedColumnId,
  canChangeImportOptions,
  loading,
  mutationPending,
  projectionLoading,
  importOptionsPending,
  importOptionsDisabled,
  copiedPlanPending,
  sessionModeChangePending,
  importActivity,
  inspectionMode,
  snapshotMode,
  profileSupported,
  filterPanelSupported,
  filterPanelLabel,
  sidePanelLabel,
  sidePanelOpen,
  schemaRailOpen,
  projectionStatusId,
  projectionActionTitle,
  copiedPlanTitle,
  onToggleSchemaRail,
  onRequestImportOptionsChange,
  onRequestOperationIntent,
  onSendPlanAction,
  onExportData,
  onToggleSidePanel,
  onRequestColumnReveal,
  onRequestSessionModeChange,
  onChangeBackend
}: AppToolbarProps) {
  const sourceLabel = metadata ? sourceDisplayLabel(metadata.source) : undefined;
  const visibleShape = metadata ? (displayMetadata ?? metadata).filteredShape : undefined;
  const visibleShapeText = visibleShape
    ? visibleShape.rows === null
      ? `${visibleShape.columns.toLocaleString()} columns · rows not counted`
      : `${visibleShape.rows.toLocaleString()} × ${visibleShape.columns.toLocaleString()}`
    : "Preparing session";
  const visibleShapeTitle = visibleShape
    ? `${formatSessionRowCount(visibleShape.rows)} ${visibleShape.rows === 1 ? "row" : "rows"} × ${visibleShape.columns.toLocaleString()} ${visibleShape.columns === 1 ? "column" : "columns"}`
    : undefined;
  const visibleShapeLabel = visibleShape
    ? `${formatSessionRowCount(visibleShape.rows)} ${visibleShape.rows === 1 ? "row" : "rows"} by ${visibleShape.columns.toLocaleString()} ${visibleShape.columns === 1 ? "column" : "columns"}`
    : undefined;

  return (
    <header className={metadata && sessionModeAction(metadata) ? "toolbar toolbarWithSessionModeAction" : "toolbar"}>
      <div className="toolbarIdentity">
        {metadata && (
          <button
            type="button"
            className={`schemaRailToggle codicon ${schemaRailOpen ? "codicon-layout-sidebar-left" : "codicon-layout-sidebar-left-off"}`}
            aria-label="Toggle schema rail"
            aria-expanded={schemaRailOpen}
            aria-controls="openwrangler-schema-rail"
            title={schemaRailOpen ? "Hide schema rail" : "Show schema rail"}
            onClick={onToggleSchemaRail}
          />
        )}
        <div className="toolbarIdentityText">
          <strong title={sourceLabel}>{sourceLabel ?? "Loading dataframe..."}</strong>
          <span aria-label={visibleShapeLabel} title={visibleShapeTitle}>
            {visibleShapeText}
          </span>
        </div>
      </div>
      {metadata && (
        <div className="toolbarActions">
          {metadata.source.kind === "file" && canChangeImportOptions && (
            <button
              type="button"
              className="toolbarButton"
              disabled={importOptionsDisabled}
              aria-busy={importOptionsPending || undefined}
              data-import-options-action
              title="Change file import options"
              onClick={(event) => onRequestImportOptionsChange(undefined, event.currentTarget)}
            >
              <span className="codicon codicon-settings-gear" aria-hidden="true" /> Import options
            </button>
          )}
          {metadata.mode === "editing" && (
            <button
              type="button"
              className="toolbarPrimaryButton"
              data-operation-focus-fallback
              data-cleaning-plan-focus-fallback
              disabled={
                loading ||
                projectionLoading ||
                importOptionsPending ||
                copiedPlanPending ||
                !canStartOperation(metadata)
              }
              aria-describedby={projectionStatusId}
              title={
                projectionActionTitle ??
                copiedPlanTitle ??
                (metadata.draftStep
                  ? "Apply or discard the current draft before adding another step."
                  : !canStartOperation(metadata)
                    ? cleaningUnavailableReason(metadata)
                    : undefined)
              }
              onClick={() => onRequestOperationIntent({ action: "open" })}
            >
              <span className="codicon codicon-add" aria-hidden="true" /> Add step
            </button>
          )}
          {metadata.mode === "editing" &&
            (metadata.steps.length > 0 || metadata.canRedo === true) &&
            !metadata.draftStep && (
              <div className="toolbarPlan" role="group" aria-label="Cleaning plan">
                <span className="toolbarPlanStatus">
                  <span className="codicon codicon-layers" aria-hidden="true" />
                  <span>
                    {metadata.steps.length} applied {metadata.steps.length === 1 ? "step" : "steps"}
                  </span>
                </span>
                {metadata.steps.length > 0 && (
                  <>
                    <button
                      type="button"
                      className="secondaryButton"
                      disabled={loading || projectionLoading || importOptionsPending || copiedPlanPending}
                      aria-describedby={projectionStatusId}
                      aria-keyshortcuts="Control+Shift+E Meta+Shift+E"
                      title={projectionActionTitle ?? copiedPlanTitle ?? "Edit latest step (Ctrl/Cmd+Shift+E)"}
                      onClick={() => onRequestOperationIntent({ action: "editLatest" })}
                    >
                      Edit latest
                    </button>
                    <button
                      type="button"
                      className="secondaryButton"
                      data-cleaning-plan-undo
                      disabled={loading || projectionLoading || importOptionsPending || copiedPlanPending}
                      aria-describedby={projectionStatusId}
                      aria-keyshortcuts="Control+Alt+Z Meta+Alt+Z"
                      title={projectionActionTitle ?? copiedPlanTitle ?? "Undo latest step (Ctrl/Cmd+Alt+Z)"}
                      onClick={(event) => onSendPlanAction("undoStep", event.currentTarget)}
                    >
                      <span className="codicon codicon-discard" aria-hidden="true" /> Undo
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="secondaryButton"
                  disabled={
                    loading ||
                    projectionLoading ||
                    importOptionsPending ||
                    copiedPlanPending ||
                    metadata.canRedo !== true
                  }
                  aria-describedby={projectionStatusId}
                  title={projectionActionTitle ?? copiedPlanTitle ?? "Redo the next undone step"}
                  onClick={(event) => onSendPlanAction("redoStep", event.currentTarget)}
                >
                  <span className="codicon codicon-redo" aria-hidden="true" /> Redo
                </button>
              </div>
            )}
          {(metadata.capabilities.exportCsv ||
            metadata.capabilities.exportParquet ||
            metadata.capabilities.exportJsonl ||
            metadata.capabilities.exportExcel ||
            metadata.capabilities.exportFeather) && (
            <button
              type="button"
              className="toolbarButton"
              disabled={
                loading ||
                mutationPending ||
                projectionLoading ||
                importOptionsPending ||
                metadata.draftStep !== undefined
              }
              title={
                metadata.draftStep
                  ? "Apply or discard the current draft before exporting cleaned data."
                  : "Export cleaned data"
              }
              onClick={onExportData}
            >
              <span className="codicon codicon-export" aria-hidden="true" /> Export
            </button>
          )}
          <button
            type="button"
            className="toolbarButton"
            aria-label={
              inspectionMode
                ? "Filters paused during inspection"
                : profileSupported || filterPanelSupported
                  ? sidePanelLabel
                  : "Profiles and filters unavailable"
            }
            aria-expanded={sidePanelOpen}
            aria-controls="openwrangler-insights-panel"
            disabled={inspectionMode || importOptionsPending || (!profileSupported && !filterPanelSupported)}
            title={
              inspectionMode
                ? "Clear the selected-step inspection to use filters and column profiles."
                : !profileSupported && !filterPanelSupported
                  ? "Column profiles, filters, and sorts are unavailable for this dataframe."
                  : undefined
            }
            onClick={(event) => onToggleSidePanel(profileSupported ? "column" : "filters", event.currentTarget)}
          >
            {inspectionMode
              ? "Filters paused during inspection"
              : profileSupported
                ? "Column profiles"
                : filterPanelSupported
                  ? filterPanelLabel
                  : "Profiles unavailable"}
          </button>
          <ColumnSearch
            columns={(displayMetadata ?? metadata).schema}
            selectedColumnId={selectedColumnId}
            onSelect={onRequestColumnReveal}
          />
          <SessionModeControl
            metadata={metadata}
            busy={sessionModeChangePending}
            onSwitch={onRequestSessionModeChange}
          />
          {metadata.backend === "pyspark" && (
            <details className="orderingHelp">
              <summary
                aria-describedby="pyspark-ordering-help"
                className="sessionBadge modeBadge orderingBadge"
                data-session-badge="ordering"
              >
                {filterModel.sort.length === 0 ? "Source order" : "Sorted"}
                <span className="codicon codicon-info" aria-hidden="true" />
              </summary>
              <span id="pyspark-ordering-help" className="orderingHelpText" role="note">
                {filterModel.sort.length === 0
                  ? "Spark does not guarantee source order. Add a sort with a unique final key when you need repeatable rows."
                  : "Rows tied across every sort key may move when Spark reruns this dataframe. Add a unique final sort key for repeatable rows."}
              </span>
            </details>
          )}
          {metadata.backend === "r" ||
          (metadata.source.kind === "file" &&
            !isDuckDBTableSource(metadata.source) &&
            isSwitchableFileBackend(metadata.backend)) ? (
            <button
              type="button"
              className="sessionBadge backendBadge backendButton"
              data-session-badge="backend"
              disabled={importOptionsDisabled}
              aria-busy={importOptionsPending || undefined}
              aria-label={
                importActivity?.pendingEngine
                  ? `Switching dataframe engine to ${importActivity.pendingEngine}`
                  : `Change dataframe engine. Current engine: ${engineLabel(metadata.backend, metadata.rLibrary)}`
              }
              title="Change dataframe engine"
              onClick={onChangeBackend}
            >
              {importActivity?.pendingEngine ? (
                <>
                  <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
                  <span>{importActivity.pendingEngine}</span>
                </>
              ) : (
                <>
                  <span>{engineLabel(metadata.backend, metadata.rLibrary)}</span>
                  <span className="codicon codicon-chevron-down" aria-hidden="true" />
                </>
              )}
            </button>
          ) : (
            <span className="sessionBadge backendBadge" data-session-badge="backend">
              {engineLabel(metadata.backend, metadata.rLibrary)}
            </span>
          )}
          {snapshotMode && (
            <span className="sessionBadge modeBadge" data-session-badge="snapshot">
              Snapshot
            </span>
          )}
          {inspectionMode && (
            <span className="sessionBadge inspectionBadge" data-session-badge="inspection">
              Step inspection
            </span>
          )}
        </div>
      )}
    </header>
  );
}
