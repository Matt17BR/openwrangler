import {
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from "react";
import { createPortal } from "react-dom";
import type { CellValue, ColumnFilter, ColumnSchema } from "../../shared/protocol";
import type { OperationIntent } from "../appState";
import type { DirectCellActions } from "./cellOperations";
import {
  supportsTypedViewComparison,
  viewCellSelectionFilter,
  viewColumnNameUnavailableReason
} from "../../shared/filterModel";
import type { GridCellCoordinate } from "./gridClipboard";
import type { GridClipboardFormat } from "./gridClipboardFormats";
import { gridClipboardFormatOptions } from "./GridCopyAsMenu";
import type { useGridClipboard } from "./GridClipboardControls";
import type { useCellActionMenuLifecycle } from "./useCellActionMenuLifecycle";

export interface GridDataCellProps {
  rowId: string;
  rowNumber: number;
  column: ColumnSchema;
  columnIndex: number;
  cell: CellValue | undefined;
  cellUnavailable: boolean;
  selectedColumn: boolean;
  pinned?: boolean;
  pinnedLeft?: number;
  pinnedLast?: boolean;
  inlineBarRatio?: number;
  heatmapIntensity?: number;
  outlier?: boolean;
  directActions?: DirectCellActions;
  clipboardSelected: boolean;
  clipboardMenuSelection: "column" | "range" | undefined;
  findCurrent: boolean;
  findMatch: boolean;
  changedCell: boolean;
  addedColumn: boolean;
  diffAccessibilityLabel: string | undefined;
  rovingTabIndex: boolean;
  viewColumnNameCount: number;
  viewControlsDisabled: boolean;
  viewControlsDisabledReason: string;
  filterControlsDisabled: boolean;
  filterControlsDisabledReason: string;
  projecting: boolean;
  cellMenuOpen: boolean;
  cellMenuOpensAbove: boolean;
  focusedCell: GridCellCoordinate;
  gridClipboard: ReturnType<typeof useGridClipboard>;
  cellActionMenu: ReturnType<typeof useCellActionMenuLifecycle>;
  onApplyCellFilter?(filter: ColumnFilter): void;
  onRequestOperationIntent?(intent: OperationIntent): void;
  onExploreNestedCell?(column: ColumnSchema, cell: CellValue, rowNumber: number): void;
  onCellFocus(row: number, columnPosition: number, columnId: string): void;
  onCellPointerDown(
    event: ReactPointerEvent<HTMLTableCellElement>,
    row: number,
    columnPosition: number,
    columnId: string,
    clipboardMenuSelection: "column" | "range" | undefined
  ): void;
  onCellKeyDown(event: ReactKeyboardEvent<HTMLTableCellElement>, row: number, columnPosition: number): void;
  onSelectColumnId(columnId: string): void;
  onSetFocusedCell(coordinate: GridCellCoordinate): void;
}

const maximumRenderedCellCharacters = 4_096;
const maximumGridNumberSignificantDigits = 12;

export function GridDataCell({
  rowId,
  rowNumber,
  column,
  columnIndex,
  cell,
  cellUnavailable,
  selectedColumn,
  pinned = false,
  pinnedLeft,
  pinnedLast = false,
  inlineBarRatio,
  heatmapIntensity,
  outlier = false,
  directActions,
  clipboardSelected,
  clipboardMenuSelection,
  findCurrent,
  findMatch,
  changedCell,
  addedColumn,
  diffAccessibilityLabel,
  rovingTabIndex,
  viewColumnNameCount,
  viewControlsDisabled,
  viewControlsDisabledReason,
  filterControlsDisabled,
  filterControlsDisabledReason,
  projecting,
  cellMenuOpen,
  cellMenuOpensAbove,
  focusedCell,
  gridClipboard,
  cellActionMenu,
  onApplyCellFilter,
  onRequestOperationIntent,
  onExploreNestedCell,
  onCellFocus,
  onCellPointerDown,
  onCellKeyDown,
  onSelectColumnId,
  onSetFocusedCell
}: GridDataCellProps) {
  const cellRef = useRef<HTMLTableCellElement>(null);
  const [menuAnchor, setMenuAnchor] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  }>();
  const cellFilterMenuTarget = cellActionMenu.target;
  const displayCell = cachedGridCellPresentation(cell);
  const renderedCell = boundedGridText(displayCell.text);
  const accessibleLabel =
    diffAccessibilityLabel ?? (cellUnavailable ? `Loading ${column.name}, row ${rowNumber + 1}` : undefined);
  const columnNameUnavailableReason = viewColumnNameUnavailableReason(column.name, viewColumnNameCount);
  const cellFilterUnavailableReason = viewControlsDisabled
    ? viewControlsDisabledReason
    : filterControlsDisabled
      ? filterControlsDisabledReason
      : columnNameUnavailableReason
        ? columnNameUnavailableReason
        : projecting || cellUnavailable
          ? "Wait for this cell to finish loading before filtering by value."
          : !cell || !supportsTypedViewComparison(column.type)
            ? `Filtering by individual ${column.rawType} values is unavailable.`
            : onApplyCellFilter === undefined
              ? "Filtering by individual cell values is unavailable for this dataframe."
              : undefined;
  const cellMenuId = `cell-filter-menu-${rowNumber}-${columnIndex}`;
  const closeCellMenu = (restoreFocus = false) => cellActionMenu.close(cellFilterMenuTarget, restoreFocus);
  const openCellMenu = (clipboardSelection?: "column" | "range") => {
    const rect = cellRef.current?.getBoundingClientRect();
    setMenuAnchor(rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : undefined);
    onSelectColumnId(column.id);
    const target = { row: rowNumber, column: columnIndex };
    if (!clipboardSelection) {
      onSetFocusedCell(target);
      gridClipboard.resetSelection(target);
    }
    cellActionMenu.open({
      ...target,
      columnId: column.id,
      clipboardSelection,
      returnFocus: clipboardSelection === "range" ? focusedCell : target,
      selectionGeneration: gridClipboard.getSelectionGeneration()
    });
  };
  const copySelection = async () => {
    const operation = cellActionMenu.beginOperation(cellFilterMenuTarget, gridClipboard.getSelectionGeneration());
    if (!operation || operation.owner.row !== rowNumber || operation.owner.columnId !== column.id) {
      return;
    }
    const completed =
      operation.owner.clipboardSelection === "column"
        ? await gridClipboard.copyColumn(operation.ownsResult)
        : await gridClipboard.copy("range", operation.ownsResult);
    if (completed) cellActionMenu.completeOperation(operation, true);
  };
  const copyFormattedSelection = async (format: GridClipboardFormat) => {
    const operation = cellActionMenu.beginOperation(cellFilterMenuTarget, gridClipboard.getSelectionGeneration());
    if (!operation || operation.owner.row !== rowNumber || operation.owner.columnId !== column.id) {
      return;
    }
    const completed = await gridClipboard.copyFormatted(format, operation.ownsResult);
    if (completed) cellActionMenu.completeOperation(operation, true);
  };
  const filterAction = (action: "include" | "exclude") => {
    if (cellFilterUnavailableReason || !cell || !onApplyCellFilter) return;
    closeCellMenu(true);
    onApplyCellFilter(viewCellSelectionFilter(column, cell, action));
  };

  const isNumericColumn = column.type === "integer" || column.type === "float" || column.type === "decimal";
  const showInlineValueBar =
    inlineBarRatio !== undefined && isNumericColumn && !cellUnavailable && !cell?.isNull && !cell?.isNaN;
  const cellStyle: CSSProperties = {};
  if (pinnedLeft !== undefined) {
    (cellStyle as Record<string, string>)["--ow-pinned-left"] = `${pinnedLeft}px`;
  }
  if (showInlineValueBar) {
    (cellStyle as Record<string, string>)["--ow-inline-bar"] = `${Math.round(inlineBarRatio * 100)}`;
  }
  if (heatmapIntensity !== undefined) {
    (cellStyle as Record<string, string>)["--ow-heat-intensity"] = heatmapIntensity.toFixed(3);
  }
  const baseTitle = accessibleLabel ?? displayCell.title ?? renderedCell;
  const cellTitle = outlier ? `${baseTitle ?? column.name} · Outlier` : baseTitle;

  return (
    <td
      ref={cellRef}
      key={`${rowId}-${column.id}`}
      data-grid-row={rowNumber}
      data-grid-column={columnIndex}
      data-pinned={pinned ? "true" : undefined}
      aria-colindex={columnIndex + 2}
      aria-selected={clipboardSelected}
      aria-label={accessibleLabel ?? displayCell.accessibilityLabel ?? renderedCell ?? ""}
      data-diff-state={changedCell ? "changed" : addedColumn ? "added" : undefined}
      data-heatmap={heatmapIntensity !== undefined ? "true" : undefined}
      data-outlier={outlier ? "true" : undefined}
      data-clipboard-selected={clipboardSelected ? "true" : undefined}
      data-find-match={findCurrent ? "current" : findMatch ? "match" : undefined}
      tabIndex={rovingTabIndex ? 0 : -1}
      style={Object.keys(cellStyle).length === 0 ? undefined : cellStyle}
      className={[
        "gridCell",
        isNumericColumn ? "numericCell" : "",
        cell?.isNull || cell?.isNaN ? "missingCell" : "",
        selectedColumn ? "selectedColumn" : "",
        pinned ? "pinnedColumn" : "",
        pinned && pinnedLast ? "pinnedColumnLast" : "",
        showInlineValueBar ? "hasInlineBar" : "",
        heatmapIntensity !== undefined ? "conditionalHeatmap" : "",
        outlier ? "outlierCell" : "",
        clipboardSelected ? "gridClipboardSelected" : "",
        changedCell ? "diffChangedCell" : "",
        addedColumn ? "diffAddedColumn" : "",
        findCurrent ? "findCurrentMatch" : findMatch ? "findMatch" : "",
        cellMenuOpen ? "cellFilterMenuOpen" : ""
      ]
        .filter(Boolean)
        .join(" ")}
      title={cellTitle}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return;
        onCellFocus(rowNumber, columnIndex, column.id);
      }}
      onPointerDown={(event) => {
        onCellPointerDown(event, rowNumber, columnIndex, column.id, clipboardMenuSelection);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        openCellMenu(clipboardMenuSelection);
      }}
      onKeyDown={(event) => {
        if (
          event.target === event.currentTarget &&
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === "c"
        ) {
          event.preventDefault();
          if (gridClipboard.isColumnSelected(column.id)) void gridClipboard.copyColumn();
          else void gridClipboard.copy("range");
          return;
        }
        if (
          event.target === event.currentTarget &&
          (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
        ) {
          event.preventDefault();
          openCellMenu(clipboardMenuSelection);
          return;
        }
        if (event.target !== event.currentTarget) return;
        onCellKeyDown(event, rowNumber, columnIndex);
      }}
    >
      {showInlineValueBar && <span className="gridCellValueBar" aria-hidden="true" />}
      <span className="gridCellText" title={displayCell.title ?? renderedCell}>
        {renderedCell}
      </span>
      {onExploreNestedCell &&
        cell &&
        !cell.isNull &&
        !cellUnavailable &&
        (column.type === "struct" || column.type === "list") && (
          <button
            type="button"
            className="nestedCellExploreButton"
            tabIndex={-1}
            aria-label={
              column.type === "struct"
                ? `Explore struct fields in ${column.name} at row ${rowNumber + 1}`
                : `Explore list items in ${column.name} at row ${rowNumber + 1}`
            }
            aria-haspopup="dialog"
            title={column.type === "struct" ? "Explore struct fields" : "Explore list items"}
            onClick={(event) => {
              event.stopPropagation();
              onExploreNestedCell(column, cell, rowNumber);
            }}
          >
            <span
              className={`codicon ${column.type === "struct" ? "codicon-symbol-object" : "codicon-symbol-array"}`}
              aria-hidden="true"
            />
          </button>
        )}
      <button
        type="button"
        className="cellFilterButton codicon codicon-filter"
        tabIndex={-1}
        aria-label={`Filter ${column.name} by this cell`}
        aria-haspopup="menu"
        aria-expanded={cellMenuOpen}
        aria-controls={cellMenuOpen ? cellMenuId : undefined}
        title={cellFilterUnavailableReason ?? `Filter ${column.name} by this cell`}
        onClick={(event) => {
          event.stopPropagation();
          if (cellMenuOpen) closeCellMenu(true);
          else openCellMenu();
        }}
      />
      {cellMenuOpen &&
        menuAnchor &&
        createPortal(
          <div className="cellFilterMenuAnchor" style={menuAnchor}>
            <div
              id={cellMenuId}
              className={`cellFilterMenuPopup${cellMenuOpensAbove ? " openAbove" : ""}`}
              role="menu"
              tabIndex={-1}
              aria-label={
                cellFilterMenuTarget?.clipboardSelection === "range"
                  ? `Cell and range actions for ${column.name}`
                  : cellFilterMenuTarget?.clipboardSelection === "column"
                    ? `Cell and column actions for ${column.name}`
                    : `Filter ${column.name} by this cell`
              }
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  closeCellMenu(true);
                  return;
                }
                if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                const actions = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")].filter(
                  (button) => !button.disabled
                );
                if (actions.length === 0) return;
                const current = actions.indexOf(document.activeElement as HTMLButtonElement);
                const next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? actions.length - 1
                      : event.key === "ArrowDown"
                        ? (current + 1) % actions.length
                        : (current - 1 + actions.length) % actions.length;
                event.preventDefault();
                event.stopPropagation();
                actions[next]?.focus({ preventScroll: true });
              }}
            >
              {cellFilterUnavailableReason && (
                <span className="cellFilterMenuNotice">{cellFilterUnavailableReason}</span>
              )}
              <button
                type="button"
                role="menuitem"
                disabled={cellFilterUnavailableReason !== undefined}
                title={cellFilterUnavailableReason}
                onClick={() => filterAction("include")}
              >
                {cellFilterActionLabel(cell, "include")}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={cellFilterUnavailableReason !== undefined}
                title={cellFilterUnavailableReason}
                onClick={() => filterAction("exclude")}
              >
                {cellFilterActionLabel(cell, "exclude")}
              </button>
              {directActions &&
                onRequestOperationIntent &&
                [directActions.replace, directActions.splitColumn, directActions.useInByExample].map((action) => (
                  <button
                    key={action.label}
                    type="button"
                    role="menuitem"
                    disabled={action.disabledReason !== undefined || action.intent === undefined}
                    title={action.disabledReason}
                    onClick={() => {
                      if (action.disabledReason !== undefined || action.intent === undefined) return;
                      closeCellMenu(true);
                      onRequestOperationIntent(action.intent);
                    }}
                  >
                    {action.label}
                  </button>
                ))}
              {cellFilterMenuTarget?.clipboardSelection && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={
                    cellFilterMenuTarget.clipboardSelection === "column"
                      ? gridClipboard.columnCopyAction(column).disabled
                      : !gridClipboard.results.range.ok
                  }
                  title={
                    cellFilterMenuTarget.clipboardSelection === "column"
                      ? gridClipboard.columnCopyAction(column).title
                      : gridClipboard.results.range.ok
                        ? "Copy selected cells"
                        : gridClipboard.results.range.reason
                  }
                  onClick={() => void copySelection()}
                >
                  {cellFilterMenuTarget.clipboardSelection === "column"
                    ? gridClipboard.columnCopyAction(column).menuLabel
                    : "Copy selection"}
                </button>
              )}
              {cellFilterMenuTarget?.clipboardSelection === "range" &&
                gridClipboardFormatOptions.map(({ format, label }) => (
                  <button
                    key={format}
                    type="button"
                    role="menuitem"
                    disabled={gridClipboard.formattedCopyReason !== undefined}
                    title={gridClipboard.formattedCopyReason}
                    onClick={() => void copyFormattedSelection(format)}
                  >
                    {label}
                  </button>
                ))}
            </div>
          </div>,
          document.body
        )}
    </td>
  );
}

export function gridCellControlTarget(target: EventTarget, cell: HTMLTableCellElement): boolean {
  if (!(target instanceof Element)) return false;
  const control = target.closest("button, [role='menu'], [role='menuitem']");
  return control !== null && control !== cell;
}

function boundedGridText(value: string | undefined): string | undefined {
  if (value === undefined || value.length <= maximumRenderedCellCharacters) return value;
  let end = maximumRenderedCellCharacters;
  const finalCodeUnit = value.charCodeAt(end - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

const gridCellPresentationCache = new WeakMap<object, ReturnType<typeof gridCellPresentation>>();

function cachedGridCellPresentation(cell: CellValue | undefined): ReturnType<typeof gridCellPresentation> {
  if (cell === undefined) return gridCellPresentation(cell);
  const cached = gridCellPresentationCache.get(cell);
  if (cached !== undefined) return cached;
  const presentation = gridCellPresentation(cell);
  gridCellPresentationCache.set(cell, presentation);
  return presentation;
}

function gridCellPresentation(cell: CellValue | undefined): {
  text: string | undefined;
  title?: string;
  accessibilityLabel?: string;
} {
  if (cell?.isNull) return { text: cell.display, accessibilityLabel: "Null value" };
  if (cell?.kind === "string") {
    if (cell.display.length === 0) return { text: cell.display, accessibilityLabel: "Empty string" };
    if (/^\s+$/u.test(cell.display)) return { text: cell.display, accessibilityLabel: "Whitespace string" };
  }
  if (
    cell?.kind !== "number" ||
    typeof cell.raw !== "number" ||
    !Number.isFinite(cell.raw) ||
    cell.display !== String(cell.raw)
  ) {
    return { text: cell?.display };
  }

  const text = Object.is(cell.raw, -0)
    ? "-0"
    : String(Number.parseFloat(cell.raw.toPrecision(maximumGridNumberSignificantDigits)));
  return text === cell.display ? { text } : { text, title: cell.display };
}

function cellFilterActionLabel(cell: CellValue | undefined, action: "include" | "exclude"): string {
  if (cell?.isNull) return action === "include" ? "Filter to null values" : "Exclude null values";
  if (cell?.isNaN) return action === "include" ? "Filter to NaN values" : "Exclude NaN values";
  return action === "include" ? "Filter to value" : "Exclude value";
}
