import { Fragment, useState, type ReactNode } from "react";
import type { DataDiff, SessionMetadata } from "../shared/protocol";
import type { SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import { operationTitle } from "../shared/operations";
import { byExampleStepSummaryTokens } from "../shared/byExampleSummary";
import { sessionOpenProgressHeading, type SourceRefreshedNotice } from "./appState";
import { draftDiffLabels, fillMissingResultLabel } from "./draftResultPresentation";
import { requestProgressDetail, type RequestProgressNotice } from "../shared/requestProgress";
import type { EngineAdvisorNotice, EngineAdvisorTarget } from "../shared/engineAdvisor";

export function CopiedPlanBanner({
  sourceLabel,
  keepingCopiedPlan,
  loading,
  projectionLoading,
  onDiscard,
  onKeep
}: {
  sourceLabel: string;
  keepingCopiedPlan: boolean;
  loading: boolean;
  projectionLoading: boolean;
  onDiscard: () => void;
  onKeep: () => void;
}) {
  return (
    <section className="draftReview" aria-label="Copied plan preview">
      <div className="draftReviewHeading">
        <span className="codicon codicon-eye" aria-hidden="true" />
        <span className="draftReviewLabel">Copied plan preview</span>
      </div>
      <span>Nothing is saved for {sourceLabel} until you keep this plan. Keep it to change its steps.</span>
      <div className="cleaningActions">
        <button type="button" className="secondaryButton" disabled={keepingCopiedPlan} onClick={onDiscard}>
          Discard
        </button>
        <button
          type="button"
          disabled={keepingCopiedPlan || loading || projectionLoading}
          aria-busy={keepingCopiedPlan || undefined}
          onClick={onKeep}
        >
          Keep plan
        </button>
      </div>
    </section>
  );
}

const MAX_VISIBLE_DRAFT_COLUMN_CHIPS = 6;

export function DraftReviewBanner({
  draftStep,
  diff,
  visibleRowCount,
  remainingMissingCells,
  draftWarnings,
  disabled,
  floating = false,
  projectionStatusId,
  projectionActionTitle,
  onDiscard,
  onApply
}: {
  draftStep: NonNullable<SessionMetadata["draftStep"]>;
  diff: DataDiff | undefined;
  visibleRowCount: number;
  remainingMissingCells: number | undefined;
  draftWarnings: string[];
  disabled: boolean;
  floating?: boolean;
  projectionStatusId: string | undefined;
  projectionActionTitle: string | undefined;
  onDiscard: (target: HTMLButtonElement) => void;
  onApply: (target: HTMLButtonElement) => void;
}) {
  const addedColumns = diff?.addedColumns ?? [];
  const removedColumns = diff?.removedColumns ?? [];
  const useFloatingDock = floating && draftWarnings.length === 0;
  const byExampleSummaryTokens = draftStep.kind === "byExample" ? byExampleStepSummaryTokens(draftStep) : undefined;
  const [expandedDraftId, setExpandedDraftId] = useState<string | undefined>(undefined);
  const columnChanges = [
    ...addedColumns.map((columnName, index) => ({
      key: `added-${columnName}-${index}`,
      state: "added" as const,
      columnName
    })),
    ...removedColumns.map((columnName, index) => ({
      key: `removed-${columnName}-${index}`,
      state: "removed" as const,
      columnName
    }))
  ];
  const expanded = expandedDraftId === draftStep.id;
  const visibleColumnChanges = expanded ? columnChanges : columnChanges.slice(0, MAX_VISIBLE_DRAFT_COLUMN_CHIPS);
  const hiddenColumnChangeCount = Math.max(0, columnChanges.length - visibleColumnChanges.length);
  const hiddenColumnNames = columnChanges
    .slice(MAX_VISIBLE_DRAFT_COLUMN_CHIPS)
    .map((entry) => `${entry.state === "added" ? "+" : "-"}${entry.columnName}`);

  return (
    <section className={`draftReview${useFloatingDock ? " draftReviewFloatingDock" : ""}`} aria-label="Draft review">
      <div className="draftReviewHeading">
        <span className="codicon codicon-beaker" aria-hidden="true" />
        <span className="draftReviewLabel">Draft review</span>
        <strong>{operationTitle(draftStep.kind)}</strong>
      </div>
      {byExampleSummaryTokens && (
        <span className="draftReviewRule" data-by-example-rule>
          <span className="draftReviewRuleLabel">Inferred rule:</span>{" "}
          {byExampleSummaryTokens.map((token, index) =>
            token.kind === "column" ? (
              <code key={`column-${index}`} className="draftReviewRuleColumn">
                {token.name}
              </code>
            ) : (
              <Fragment key={`text-${index}`}>{token.text}</Fragment>
            )
          )}
        </span>
      )}
      {columnChanges.length > 0 && (
        <ul className="draftColumnChips" aria-label="Column changes">
          {visibleColumnChanges.map((entry) => (
            <li
              key={entry.key}
              className="gridColumnChange"
              data-diff-state={entry.state}
              aria-label={`${entry.state === "added" ? "Added" : "Removed"} column ${entry.columnName}`}
            >
              <span
                className={`codicon ${entry.state === "added" ? "codicon-add" : "codicon-remove"}`}
                aria-hidden="true"
              />
              <span>{entry.columnName}</span>
            </li>
          ))}
          {hiddenColumnChangeCount > 0 && (
            <li>
              <button
                type="button"
                className="gridColumnChange gridColumnChangeMore"
                title={hiddenColumnNames.join(", ")}
                onClick={() => setExpandedDraftId(draftStep.id)}
              >
                +{hiddenColumnChangeCount} more
              </button>
            </li>
          )}
          {expanded && columnChanges.length > MAX_VISIBLE_DRAFT_COLUMN_CHIPS && (
            <li>
              <button
                type="button"
                className="gridColumnChange gridColumnChangeMore"
                onClick={() => setExpandedDraftId(undefined)}
              >
                Show fewer
              </button>
            </li>
          )}
        </ul>
      )}
      {diff && (
        <div className="diffStats draftReviewDiff" aria-label="Data diff summary">
          {draftDiffLabels(diff, visibleRowCount).map((label) => (
            <span key={label}>{label}</span>
          ))}
          {remainingMissingCells !== undefined && (
            <span role="status" aria-live="polite" aria-atomic="true">
              {fillMissingResultLabel(remainingMissingCells, draftStep)}
            </span>
          )}
        </div>
      )}
      {draftWarnings.length > 0 && (
        <div className="draftReviewWarnings" role="alert">
          {draftWarnings.map((warning) => (
            <span key={warning}>
              <span className="codicon codicon-warning" aria-hidden="true" /> {warning}
            </span>
          ))}
        </div>
      )}
      <div className="cleaningActions">
        <button
          type="button"
          className="secondaryButton"
          data-cleaning-plan-draft-action
          disabled={disabled}
          aria-describedby={projectionStatusId}
          aria-keyshortcuts="Escape"
          title={projectionActionTitle ?? "Discard draft (Escape)"}
          onClick={(event) => onDiscard(event.currentTarget)}
        >
          Discard
        </button>
        <button
          type="button"
          data-operation-focus-fallback
          data-cleaning-plan-draft-action
          disabled={disabled}
          aria-describedby={projectionStatusId}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          title={projectionActionTitle ?? "Apply draft (Ctrl/Cmd+Enter)"}
          onClick={(event) => onApply(event.currentTarget)}
        >
          Apply step
        </button>
      </div>
    </section>
  );
}

export function TerminalOpenErrorView({
  message,
  installDependencyAction,
  canChangeImportOptions,
  importOptionsDisabled,
  importOptionsPending,
  runtimeDependencyInstallPending,
  onRequestImportOptionsChange,
  onChangeRuntime
}: {
  message: string;
  installDependencyAction: ReactNode;
  canChangeImportOptions: boolean;
  importOptionsDisabled: boolean;
  importOptionsPending: boolean;
  runtimeDependencyInstallPending: boolean;
  onRequestImportOptionsChange: (actionId?: string, trigger?: HTMLButtonElement) => void;
  onChangeRuntime?: () => void;
}) {
  return (
    <main className="app app-error">
      <h1>Open Wrangler</h1>
      <p role="alert">{message}</p>
      <div className="errorActions">
        {installDependencyAction}
        {onChangeRuntime && (
          <button
            type="button"
            className="toolbarButton"
            disabled={runtimeDependencyInstallPending || importOptionsPending}
            title="Select a different Python 3.10 or newer interpreter"
            onClick={onChangeRuntime}
          >
            <span className="codicon codicon-tools" aria-hidden="true" /> Change Python runtime
          </button>
        )}
        {canChangeImportOptions && (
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
      </div>
      {importOptionsPending && (
        <span className="importOptionsStatus" role="status" aria-live="polite">
          Updating import options…
        </span>
      )}
      {runtimeDependencyInstallPending && (
        <span className="importOptionsStatus" role="status" aria-live="polite">
          Package setup in progress. Confirm installation in the editor if prompted.
        </span>
      )}
    </main>
  );
}

export function ForegroundErrorBanner({
  message,
  installDependencyAction,
  runtimeDependencyInstallPending,
  canRetryFailedPage,
  onRetryFailedPage
}: {
  message: string;
  installDependencyAction: ReactNode;
  runtimeDependencyInstallPending: boolean;
  canRetryFailedPage: boolean;
  onRetryFailedPage: () => void;
}) {
  return (
    <div className="errorBanner" role="alert">
      <span>{message}</span>
      {installDependencyAction}
      {runtimeDependencyInstallPending && (
        <span role="status" aria-live="polite">
          Package setup in progress. Confirm installation in the editor if prompted.
        </span>
      )}
      {canRetryFailedPage && (
        <button type="button" className="secondaryButton" onClick={onRetryFailedPage}>
          Retry page
        </button>
      )}
    </div>
  );
}

export function SessionEmptyState({
  inspectionMode,
  sessionOpenProgress
}: {
  inspectionMode: boolean;
  sessionOpenProgress: SessionOpenProgressStage | undefined;
}) {
  return (
    <div
      className={`emptyState${sessionOpenProgress ? " sessionOpenStatus" : ""}`}
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      {inspectionMode ? (
        "Loading selected-step inspection…"
      ) : sessionOpenProgress ? (
        <strong>{sessionOpenProgressHeading(sessionOpenProgress)}</strong>
      ) : (
        "Opening session…"
      )}
    </div>
  );
}

export function SessionActivityOverlay({
  sessionModeChangePending,
  sessionModeChangeTarget,
  importActivity,
  onCancelImportChange
}: {
  sessionModeChangePending: boolean;
  sessionModeChangeTarget: "viewing" | "editing" | undefined;
  importActivity: { activity: string; pendingEngine: string | undefined } | undefined;
  onCancelImportChange: () => void;
}) {
  if (sessionModeChangePending) {
    return (
      <span className="sessionModeChangeStatus" role="status" aria-live="polite" aria-atomic="true">
        Opening {sessionModeChangeTarget === "viewing" ? "Viewing" : "Editing"} mode…
      </span>
    );
  }
  if (!importActivity) return null;
  return (
    <div className="sessionModeChangeStatus importActivityStatus">
      <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
      <span role="status" aria-live="polite" aria-atomic="true">
        {importActivity.activity}
      </span>
      <button type="button" className="toolbarButton" onClick={onCancelImportChange}>
        Cancel
      </button>
    </div>
  );
}

export function RequestProgressBanner({
  progress,
  onCancel
}: {
  progress: RequestProgressNotice;
  onCancel: () => void;
}) {
  const detail = requestProgressDetail(progress);
  return (
    <div className="requestProgressBanner" role="status" aria-live="polite" aria-atomic="true">
      <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
      <span>{progress.message}</span>
      {detail && <span className="requestProgressDetail">{detail}</span>}
      <button type="button" className="secondaryButton" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

const ADVISOR_ENGINE_LABELS: Record<EngineAdvisorTarget, string> = { polars: "Polars", duckdb: "DuckDB" };

export function EngineAdvisorBanner({
  advisor,
  onSwitch,
  onDismiss
}: {
  advisor: EngineAdvisorNotice;
  onSwitch: (engine: EngineAdvisorTarget) => void;
  onDismiss: () => void;
}) {
  return (
    <section className="engineAdvisorBanner" aria-label="Engine recommendation">
      <span className="codicon codicon-lightbulb" aria-hidden="true" />
      <span>{advisor.reason}</span>
      {advisor.engines.map((engine) => (
        <button key={engine} type="button" className="secondaryButton" onClick={() => onSwitch(engine)}>
          Switch to {ADVISOR_ENGINE_LABELS[engine]}
        </button>
      ))}
      <button type="button" className="secondaryButton" aria-label="Dismiss engine recommendation" onClick={onDismiss}>
        Dismiss
      </button>
    </section>
  );
}

export function SourceFileChangedBanner({
  sourceLabel,
  hasSteps,
  disabled,
  onReload,
  onDismiss
}: {
  sourceLabel: string;
  hasSteps: boolean;
  disabled: boolean;
  onReload: () => void;
  onDismiss: () => void;
}) {
  return (
    <section className="engineAdvisorBanner" aria-label="Source file changed on disk">
      <span className="codicon codicon-refresh" aria-hidden="true" />
      <span>{sourceLabel} changed on disk.</span>
      <button type="button" className="secondaryButton" disabled={disabled} onClick={onReload}>
        {hasSteps ? "Reload & replay plan" : "Reload file"}
      </button>
      <button type="button" className="secondaryButton" aria-label="Dismiss file change notice" onClick={onDismiss}>
        Dismiss
      </button>
    </section>
  );
}

export function NotebookVariableStaleBanner({
  sourceLabel,
  disabled,
  onRefresh,
  onDismiss
}: {
  sourceLabel: string;
  disabled: boolean;
  onRefresh: () => void;
  onDismiss: () => void;
}) {
  return (
    <section className="engineAdvisorBanner" aria-label="Notebook variable may have changed">
      <span className="codicon codicon-refresh" aria-hidden="true" />
      <span>A notebook cell ran. {sourceLabel} may have changed.</span>
      <button type="button" className="secondaryButton" disabled={disabled} onClick={onRefresh}>
        Refresh variable
      </button>
      <button
        type="button"
        className="secondaryButton"
        aria-label="Dismiss notebook variable change notice"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </section>
  );
}

export function SavedFilePlanBanner({
  stepCount,
  disabled,
  onRestore,
  onDismiss
}: {
  stepCount: number;
  disabled: boolean;
  onRestore: () => void;
  onDismiss: () => void;
}) {
  return (
    <section className="engineAdvisorBanner" aria-label="Previous cleaning plan available">
      <span className="codicon codicon-history" aria-hidden="true" />
      <span>
        Previous cleaning plan found ({stepCount} {stepCount === 1 ? "step" : "steps"}).
      </span>
      <button type="button" className="secondaryButton" disabled={disabled} onClick={onRestore}>
        Restore plan
      </button>
      <button type="button" className="secondaryButton" aria-label="Dismiss saved plan notice" onClick={onDismiss}>
        Dismiss
      </button>
    </section>
  );
}

export function formatSourceRefreshDelta(notice: SourceRefreshedNotice): string {
  const parts: string[] = [];
  if (notice.previousRows !== null && notice.nextRows !== null) {
    const rowDelta = notice.nextRows - notice.previousRows;
    if (rowDelta !== 0) {
      const sign = rowDelta > 0 ? "+" : "";
      parts.push(`${sign}${rowDelta.toLocaleString()} ${Math.abs(rowDelta) === 1 ? "row" : "rows"}`);
    }
  }
  const colDelta = notice.nextColumns - notice.previousColumns;
  if (colDelta !== 0) {
    const sign = colDelta > 0 ? "+" : "";
    parts.push(`${sign}${colDelta.toLocaleString()} ${Math.abs(colDelta) === 1 ? "col" : "cols"}`);
  }
  return parts.length > 0 ? `Updated · ${parts.join(" · ")}` : "Updated just now";
}

export function SourceRefreshedPill({
  notice,
  autoRefreshPaused,
  onToggleAutoRefresh,
  onDismiss
}: {
  notice?: SourceRefreshedNotice;
  autoRefreshPaused: boolean;
  onToggleAutoRefresh: (paused: boolean) => void;
  onDismiss: () => void;
}) {
  if (!notice && !autoRefreshPaused) return null;
  const label = notice ? formatSourceRefreshDelta(notice) : "Auto-refresh paused (snapshot pinned)";
  return (
    <section className="engineAdvisorBanner" role="status" aria-live="polite" aria-label="Live refresh status">
      <span className={`codicon ${autoRefreshPaused ? "codicon-pin" : "codicon-refresh"}`} aria-hidden="true" />
      <span>{label}</span>
      <button type="button" className="secondaryButton" onClick={() => onToggleAutoRefresh(!autoRefreshPaused)}>
        {autoRefreshPaused ? "Resume auto-refresh" : "Freeze snapshot"}
      </button>
      {notice && (
        <button type="button" className="secondaryButton" aria-label="Dismiss refresh notice" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </section>
  );
}
