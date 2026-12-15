import type { ReactNode } from "react";
import type { DataDiff, SessionMetadata } from "../shared/protocol";
import { operationByKind } from "../shared/operations";
import { draftDiffLabels, fillMissingResultLabel } from "./draftResultPresentation";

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

export function DraftReviewBanner({
  draftStep,
  diff,
  visibleRowCount,
  remainingMissingCells,
  draftWarnings,
  disabled,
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
  projectionStatusId: string | undefined;
  projectionActionTitle: string | undefined;
  onDiscard: (target: HTMLButtonElement) => void;
  onApply: (target: HTMLButtonElement) => void;
}) {
  return (
    <section className="draftReview" aria-label="Draft review">
      <div className="draftReviewHeading">
        <span className="codicon codicon-beaker" aria-hidden="true" />
        <span className="draftReviewLabel">Draft review</span>
        <strong>{operationByKind(draftStep.kind).title}</strong>
      </div>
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
  onRequestImportOptionsChange
}: {
  message: string;
  installDependencyAction: ReactNode;
  canChangeImportOptions: boolean;
  importOptionsDisabled: boolean;
  importOptionsPending: boolean;
  runtimeDependencyInstallPending: boolean;
  onRequestImportOptionsChange: (actionId?: string, trigger?: HTMLButtonElement) => void;
}) {
  return (
    <main className="app app-error">
      <h1>Open Wrangler</h1>
      <p role="alert">{message}</p>
      <div className="errorActions">
        {installDependencyAction}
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
