import type { ReactNode } from "react";
import type { LiveGridPage } from "../../shared/protocol";
import { GoToRow } from "./GoToRow";
import { GridClipboardControls, type useGridClipboard } from "./GridClipboardControls";
import type { createGridDiffPresentation } from "./gridDiffPresentation";

export interface GridColumnChangesBannerProps {
  diffPresentation: ReturnType<typeof createGridDiffPresentation>;
}

export function GridColumnChangesBanner({ diffPresentation }: GridColumnChangesBannerProps) {
  if (
    !diffPresentation ||
    (diffPresentation.addedColumns.length === 0 && diffPresentation.removedColumns.length === 0)
  ) {
    return null;
  }
  return (
    <section className="gridColumnChanges" aria-label="Column changes">
      <strong>Column changes</strong>
      <ul>
        {diffPresentation.addedColumns.map((column, index) => (
          <li
            key={`added-${column.name}-${index}`}
            className="gridColumnChange"
            data-diff-state="added"
            aria-label={`Added column ${column.name}${column.rawType ? `, type ${column.rawType}` : ""}`}
          >
            <span className="codicon codicon-add" aria-hidden="true" />
            <span>Added: {column.name}</span>
          </li>
        ))}
        {diffPresentation.removedColumns.map((column, index) => (
          <li
            key={`removed-${column.name}-${index}`}
            className="gridColumnChange"
            data-diff-state="removed"
            aria-label={`Removed column ${column.name}${column.rawType ? `, previous type ${column.rawType}` : ""}`}
          >
            <span className="codicon codicon-remove" aria-hidden="true" />
            <span>Removed: {column.name}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface GridStatusBarProps {
  page: LiveGridPage;
  pageSize: number;
  busy: boolean;
  hasMoreRows: boolean;
  addressableRowCount: number;
  goToRowOpen: boolean;
  onGoToRowOpenChange(open: boolean): void;
  onGoToPage(offset: number): void;
  onGoToRow(row: number): void;
  showFindButton: boolean;
  onOpenFind(): void;
  gridSelectionInstructionsId: string;
  gridSelectionInstructions: string;
  gridClipboard: ReturnType<typeof useGridClipboard>;
  headerProfileControls: ReactNode;
}

export function GridStatusBar({
  page,
  pageSize,
  busy,
  hasMoreRows,
  addressableRowCount,
  goToRowOpen,
  onGoToRowOpenChange,
  onGoToPage,
  onGoToRow,
  showFindButton,
  onOpenFind,
  gridSelectionInstructionsId,
  gridSelectionInstructions,
  gridClipboard,
  headerProfileControls
}: GridStatusBarProps) {
  return (
    <div className="gridStatusBar">
      <button
        type="button"
        className="gridNavigationButton"
        aria-label="Previous block"
        disabled={busy || page.offset === 0}
        onClick={() => onGoToPage(page.offset - pageSize)}
      >
        <span className="codicon codicon-chevron-left" aria-hidden="true" />
      </button>
      <button
        type="button"
        className="gridNavigationButton"
        aria-label="Next block"
        disabled={busy || !hasMoreRows}
        onClick={() => onGoToPage(page.offset + pageSize)}
      >
        <span className="codicon codicon-chevron-right" aria-hidden="true" />
      </button>
      <span className="gridRowLocator">
        <span
          className="visibleRowsStatus"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          aria-label="Loaded rows"
          onClick={() => {
            if (addressableRowCount > 0) onGoToRowOpenChange(true);
          }}
        >
          {page.totalRows === 0
            ? "No rows"
            : page.totalRows === null
              ? `Rows ${(page.offset + 1).toLocaleString()} to ${(
                  page.offset + page.rows.length
                ).toLocaleString()} · total appears after the last page`
              : `Rows ${(page.offset + 1).toLocaleString()} to ${Math.min(
                  page.offset + page.rows.length,
                  page.totalRows
                ).toLocaleString()} of ${page.totalRows.toLocaleString()}`}
        </span>
        <span className="gridRowActions">
          {showFindButton && (
            <button
              type="button"
              className="gridNavigationButton"
              aria-label="Find"
              aria-keyshortcuts="Control+F"
              title="Find (Ctrl+F)"
              onClick={onOpenFind}
            >
              <span className="codicon codicon-search" aria-hidden="true" />
            </button>
          )}
          <GoToRow
            rowCount={addressableRowCount}
            open={goToRowOpen}
            busy={busy}
            onOpenChange={onGoToRowOpenChange}
            onGoToRow={onGoToRow}
          />
        </span>
      </span>
      <span id={gridSelectionInstructionsId} className="gridClipboardAnnouncement">
        {gridSelectionInstructions}
      </span>
      <GridClipboardControls controller={gridClipboard} />
      {headerProfileControls}
    </div>
  );
}
