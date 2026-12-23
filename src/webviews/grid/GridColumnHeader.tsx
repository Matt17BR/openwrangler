import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEventHandler, ReactNode } from "react";
import type { SortDirection, SortRule } from "../../shared/filterModel";
import { supportsTypedViewComparison, viewColumnNameUnavailableReason } from "../../shared/filterModel";
import type { ColumnSchema } from "../../shared/protocol";
import { columnTypePresentation } from "../columnTypes";
import { trackColumnMenuPosition } from "./columnMenuPosition";
import type { BeginColumnResize } from "./useColumnResizeLifecycle";

function GridColumnHeaderComponent({
  column,
  columnIndex,
  ariaColumnIndex,
  width,
  selected,
  clipboardSelected,
  pinned,
  pinnedLeft,
  pinnedLast,
  clipboardAction,
  logicalViewOwner,
  added,
  completeness,
  headerProfile,
  onBeginProfileResize,
  viewControlsDisabled,
  viewControlsDisabledReason,
  filterControlsDisabled,
  filterControlsDisabledReason,
  sortControlsDisabled,
  sortControlsDisabledReason,
  viewColumnNameCount,
  activeSort,
  activeSortIndex,
  sortCount,
  onOpenFilter,
  onSortColumn,
  onClearSortColumn,
  onTogglePin,
  conditionalFormatting,
  canMoveLeft,
  canMoveRight,
  onMoveColumn,
  onSelect,
  onCopy,
  onBeginResize,
  onResize
}: {
  column: ColumnSchema;
  columnIndex: number;
  ariaColumnIndex: number;
  width: number;
  selected: boolean;
  clipboardSelected: boolean;
  pinned: boolean;
  pinnedLeft?: number;
  pinnedLast: boolean;
  clipboardAction: {
    ariaLabel: string;
    disabled: boolean;
    menuLabel: string;
    title: string;
  };
  logicalViewOwner: string;
  added: boolean;
  completeness?: { validRatio: number; missingRatio: number };
  headerProfile(filterAvailable: boolean): ReactNode;
  onBeginProfileResize?: PointerEventHandler<HTMLElement>;
  viewControlsDisabled: boolean;
  viewControlsDisabledReason: string;
  filterControlsDisabled: boolean;
  filterControlsDisabledReason: string;
  sortControlsDisabled: boolean;
  sortControlsDisabledReason: string;
  viewColumnNameCount: number;
  activeSort: SortRule | undefined;
  activeSortIndex: number | undefined;
  sortCount: number;
  onOpenFilter(column: string): void;
  onSortColumn(column: string, direction: SortDirection): void;
  onClearSortColumn(column: string): void;
  onTogglePin(): void;
  conditionalFormatting?: {
    heatmapEnabled: boolean;
    outliersEnabled: boolean;
    onToggleHeatmap(): void;
    onToggleOutliers(): void;
  };
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onMoveColumn(delta: -1 | 1): void;
  onSelect(): void;
  onCopy(): Promise<boolean>;
  onBeginResize: BeginColumnResize;
  onResize(width: number): void;
}) {
  const menuRef = useRef<HTMLDetailsElement>(null);
  const menuContentRef = useRef<HTMLDivElement>(null);
  const logicalViewOwnerRef = useRef(logicalViewOwner);
  useLayoutEffect(() => {
    logicalViewOwnerRef.current = logicalViewOwner;
  }, [logicalViewOwner]);
  const menuGenerationRef = useRef(0);
  const menuOperationGenerationRef = useRef(0);
  const clipboardOperationGenerationRef = useRef(0);
  const pendingClipboardOperationCountRef = useRef(0);
  const mountedRef = useRef(true);
  const stopMenuTrackingRef = useRef<(() => void) | undefined>(undefined);
  const [clipboardOperationState, setClipboardOperationState] = useState({ generation: 0, pending: 0 });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopMenuTrackingRef.current?.();
      stopMenuTrackingRef.current = undefined;
    };
  }, []);
  const disabledDescriptionId = `column-view-controls-disabled-${column.position}`;
  const filterDisabledDescriptionId = `column-filter-disabled-${column.position}`;
  const sharedFilterSortReason =
    filterControlsDisabled && sortControlsDisabled && filterControlsDisabledReason === sortControlsDisabledReason;
  const sortDisabledDescriptionId = sharedFilterSortReason
    ? filterDisabledDescriptionId
    : `column-sort-disabled-${column.position}`;
  const nameDisabledDescriptionId = `column-name-disabled-${column.position}`;
  const comparisonUnavailable = !supportsTypedViewComparison(column.type);
  const columnNameUnavailableReason = viewColumnNameUnavailableReason(column.name, viewColumnNameCount);
  const filterUnavailable = viewControlsDisabled || filterControlsDisabled || columnNameUnavailableReason !== undefined;
  const filterUnavailableReason = viewControlsDisabled
    ? viewControlsDisabledReason
    : filterControlsDisabled
      ? filterControlsDisabledReason
      : columnNameUnavailableReason;
  const sortUnavailable = viewControlsDisabled || sortControlsDisabled || columnNameUnavailableReason !== undefined;
  const sortUnavailableReason = viewControlsDisabled
    ? viewControlsDisabledReason
    : sortControlsDisabled
      ? sortControlsDisabledReason
      : columnNameUnavailableReason;
  const beginResize: PointerEventHandler<HTMLButtonElement> = (event) => {
    if (viewControlsDisabled) return;
    onBeginResize(event, width, onResize);
  };

  const resizeWithKeyboard = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (viewControlsDisabled) return;
    if (event.key === "ArrowLeft") onResize(Math.max(80, width - 10));
    else if (event.key === "ArrowRight") onResize(Math.min(640, width + 10));
    else if (event.key === "Home") onResize(80);
    else if (event.key === "End") onResize(640);
    else return;
    event.preventDefault();
  };
  const setMenuOpen = (open: boolean) => {
    const menu = menuRef.current;
    if (!menu) return;
    if (menu.open !== open) menuGenerationRef.current += 1;
    menu.open = open;
    stopMenuTrackingRef.current?.();
    stopMenuTrackingRef.current = undefined;
    const content = menuContentRef.current;
    if (!content) return;
    if (open) {
      const summary = menu.querySelector("summary")!;
      content.showPopover({ source: summary });
      stopMenuTrackingRef.current = trackColumnMenuPosition(content, summary);
    } else content.hidePopover();
  };
  const closeMenu = () => setMenuOpen(false);
  const runMenuAction = (action: () => void) => {
    closeMenu();
    action();
  };
  const runClipboardAction = async (): Promise<boolean> => {
    clipboardOperationGenerationRef.current += 1;
    pendingClipboardOperationCountRef.current += 1;
    setClipboardOperationState({
      generation: clipboardOperationGenerationRef.current,
      pending: pendingClipboardOperationCountRef.current
    });
    try {
      return await onCopy();
    } finally {
      pendingClipboardOperationCountRef.current -= 1;
      if (mountedRef.current) {
        setClipboardOperationState({
          generation: clipboardOperationGenerationRef.current,
          pending: pendingClipboardOperationCountRef.current
        });
      }
    }
  };
  const runClipboardMenuAction = async () => {
    const menu = menuRef.current;
    const menuGeneration = menuGenerationRef.current;
    const operationViewOwner = logicalViewOwner;
    const operationGeneration = ++menuOperationGenerationRef.current;
    if (
      (await runClipboardAction()) &&
      menuRef.current === menu &&
      menu?.open === true &&
      logicalViewOwnerRef.current === operationViewOwner &&
      menuGenerationRef.current === menuGeneration &&
      menuOperationGenerationRef.current === operationGeneration
    ) {
      closeMenu();
    }
  };
  const activeSortLabel =
    activeSort &&
    `${activeSort.direction === "asc" ? "ascending" : "descending"}${
      sortCount > 1 && activeSortIndex !== undefined ? `, priority ${activeSortIndex + 1} of ${sortCount}` : ""
    }`;

  return (
    <th
      data-column={column.name}
      data-grid-column={columnIndex}
      data-pinned={pinned ? "true" : undefined}
      aria-colindex={ariaColumnIndex}
      aria-selected={selected || clipboardSelected}
      aria-sort={
        activeSortIndex === 0
          ? activeSort?.direction === "asc"
            ? "ascending"
            : activeSort?.direction === "desc"
              ? "descending"
              : undefined
          : undefined
      }
      aria-label={[
        column.name,
        pinned ? "pinned left" : "",
        clipboardSelected ? "whole filtered and sorted column selected" : "",
        added ? "added column" : "",
        activeSortLabel ? `sorted ${activeSortLabel}` : ""
      ]
        .filter(Boolean)
        .join(", ")}
      data-diff-state={added ? "added" : undefined}
      aria-keyshortcuts={viewControlsDisabled ? undefined : "Alt+ArrowLeft Alt+ArrowRight"}
      data-clipboard-selected={clipboardSelected ? "true" : undefined}
      data-clipboard-operation-generation={clipboardOperationState.generation}
      data-clipboard-operation-pending={clipboardOperationState.pending > 0 ? "true" : "false"}
      style={pinnedLeft === undefined ? undefined : { left: pinnedLeft }}
      className={[
        selected ? "selectedColumn" : "",
        clipboardSelected ? "gridClipboardSelected" : "",
        added ? "diffAddedColumn" : "",
        pinned ? "pinnedColumn" : "",
        pinned && pinnedLast ? "pinnedColumnLast" : ""
      ]
        .filter(Boolean)
        .join(" ")}
      title={`${column.rawType}${column.nullable ? " nullable" : ""}${added ? ", added column" : ""}`}
      tabIndex={0}
      onClick={(event) => {
        if (columnHeaderControlTarget(event.target, event.currentTarget)) return;
        onSelect();
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
          event.preventDefault();
          void runClipboardAction();
          return;
        }
        if (
          event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          (event.key === "ArrowLeft" || event.key === "ArrowRight")
        ) {
          const delta = event.key === "ArrowLeft" ? -1 : 1;
          if (viewControlsDisabled || (delta === -1 ? !canMoveLeft : !canMoveRight)) return;
          event.preventDefault();
          onMoveColumn(delta);
          return;
        }
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onSelect();
      }}
    >
      {completeness && (
        <span className="columnHealthBar" aria-hidden="true">
          <span className="columnHealthValid" style={{ width: `${Math.round(completeness.validRatio * 100)}%` }} />
          {completeness.missingRatio > 0 && (
            <span
              className="columnHealthMissing"
              style={{ width: `${Math.max(2, Math.round(completeness.missingRatio * 100))}%` }}
            />
          )}
        </span>
      )}
      <div className="columnHeader">
        <span className="columnTitle" title={column.name}>
          {column.name}
        </span>
        <div className="columnMetaRow">
          <span className="columnType" title={column.rawType}>
            <span className={`typeIcon codicon ${columnTypePresentation(column).icon}`} aria-hidden="true" />
            <small>{column.rawType}</small>
          </span>
          <div className="columnHeaderActions">
            {activeSort && (
              <button
                type="button"
                className={`columnSortIndicator codicon ${
                  activeSort.direction === "asc" ? "codicon-arrow-up" : "codicon-arrow-down"
                }`}
                aria-label={`Clear sort for ${column.name}; currently ${activeSortLabel}`}
                disabled={sortUnavailable}
                title={sortUnavailable ? sortUnavailableReason : `Sorted ${activeSortLabel}. Clear sort`}
                onClick={() => onClearSortColumn(column.name)}
              >
                {sortCount > 1 && activeSortIndex !== undefined && (
                  <span className="sortPriority" aria-hidden="true">
                    {activeSortIndex + 1}
                  </span>
                )}
              </button>
            )}
            <details
              ref={menuRef}
              className="columnMenu"
              onKeyDown={(event) => {
                if (event.key !== "Escape" || !event.currentTarget.open) return;
                event.preventDefault();
                event.stopPropagation();
                closeMenu();
                event.currentTarget.querySelector("summary")?.focus();
              }}
            >
              <summary
                aria-label={`Column actions for ${column.name}`}
                className="codicon codicon-ellipsis"
                onClick={(event) => {
                  // The native toggle event is queued; expose actions before a following Tab.
                  event.preventDefault();
                  setMenuOpen(!menuRef.current?.open);
                }}
              />
              <div ref={menuContentRef} className="columnMenuContent" popover="manual">
                {columnNameUnavailableReason && (
                  <span id={nameDisabledDescriptionId} className="columnMenuNotice">
                    {columnNameUnavailableReason}
                  </span>
                )}
                {viewControlsDisabled && (
                  <span id={disabledDescriptionId} className="columnMenuNotice">
                    {viewControlsDisabledReason}
                  </span>
                )}
                {!viewControlsDisabled && filterControlsDisabled && (
                  <span id={filterDisabledDescriptionId} className="columnMenuNotice">
                    {filterControlsDisabledReason}
                  </span>
                )}
                {!viewControlsDisabled && sortControlsDisabled && !sharedFilterSortReason && (
                  <span id={sortDisabledDescriptionId} className="columnMenuNotice">
                    {sortControlsDisabledReason}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={clipboardAction.ariaLabel}
                  disabled={clipboardAction.disabled}
                  title={clipboardAction.title}
                  onClick={() => void runClipboardMenuAction()}
                >
                  {clipboardAction.menuLabel}
                </button>
                {conditionalFormatting && (
                  <>
                    <button
                      type="button"
                      aria-pressed={conditionalFormatting.heatmapEnabled}
                      disabled={viewControlsDisabled}
                      aria-describedby={viewControlsDisabled ? disabledDescriptionId : undefined}
                      title={
                        viewControlsDisabled
                          ? viewControlsDisabledReason
                          : conditionalFormatting.heatmapEnabled
                            ? "Hide the numeric heatmap for this column."
                            : "Color cells by this column's numeric value."
                      }
                      onClick={() => runMenuAction(conditionalFormatting.onToggleHeatmap)}
                    >
                      Numeric heatmap
                    </button>
                    <button
                      type="button"
                      aria-pressed={conditionalFormatting.outliersEnabled}
                      disabled={viewControlsDisabled}
                      aria-describedby={viewControlsDisabled ? disabledDescriptionId : undefined}
                      title={
                        viewControlsDisabled
                          ? viewControlsDisabledReason
                          : conditionalFormatting.outliersEnabled
                            ? "Stop highlighting outliers in this column."
                            : "Highlight values outside 1.5 x IQR or 3 standard deviations."
                      }
                      onClick={() => runMenuAction(conditionalFormatting.onToggleOutliers)}
                    >
                      Highlight outliers
                    </button>
                  </>
                )}
                <button
                  type="button"
                  aria-pressed={pinned}
                  disabled={viewControlsDisabled}
                  aria-describedby={viewControlsDisabled ? disabledDescriptionId : undefined}
                  title={
                    viewControlsDisabled
                      ? viewControlsDisabledReason
                      : pinned
                        ? "Unpin this column so it scrolls with the rest of the grid."
                        : "Keep this column visible while scrolling horizontally."
                  }
                  onClick={() => runMenuAction(onTogglePin)}
                >
                  {pinned ? "Unpin" : "Pin left"}
                </button>
                <button
                  type="button"
                  disabled={viewControlsDisabled || !canMoveLeft}
                  aria-describedby={viewControlsDisabled ? disabledDescriptionId : undefined}
                  title={
                    viewControlsDisabled
                      ? viewControlsDisabledReason
                      : canMoveLeft
                        ? "Move this column left."
                        : "This column cannot move further left."
                  }
                  onClick={() => runMenuAction(() => onMoveColumn(-1))}
                >
                  Move left
                </button>
                <button
                  type="button"
                  disabled={viewControlsDisabled || !canMoveRight}
                  aria-describedby={viewControlsDisabled ? disabledDescriptionId : undefined}
                  title={
                    viewControlsDisabled
                      ? viewControlsDisabledReason
                      : canMoveRight
                        ? "Move this column right."
                        : "This column cannot move further right."
                  }
                  onClick={() => runMenuAction(() => onMoveColumn(1))}
                >
                  Move right
                </button>
                <button
                  type="button"
                  disabled={filterUnavailable}
                  aria-describedby={
                    filterUnavailable
                      ? viewControlsDisabled
                        ? disabledDescriptionId
                        : filterControlsDisabled
                          ? filterDisabledDescriptionId
                          : nameDisabledDescriptionId
                      : undefined
                  }
                  title={filterUnavailableReason}
                  onClick={() => runMenuAction(() => onOpenFilter(column.name))}
                >
                  Filter…
                </button>
                <button
                  type="button"
                  disabled={sortUnavailable || comparisonUnavailable}
                  aria-describedby={
                    sortUnavailable
                      ? viewControlsDisabled
                        ? disabledDescriptionId
                        : sortControlsDisabled
                          ? sortDisabledDescriptionId
                          : nameDisabledDescriptionId
                      : undefined
                  }
                  title={
                    sortUnavailable
                      ? sortUnavailableReason
                      : comparisonUnavailable
                        ? `Sorting is unavailable for ${column.type} columns`
                        : undefined
                  }
                  onClick={() => runMenuAction(() => onSortColumn(column.name, "asc"))}
                >
                  Sort ascending
                </button>
                <button
                  type="button"
                  disabled={sortUnavailable || comparisonUnavailable}
                  aria-describedby={
                    sortUnavailable
                      ? viewControlsDisabled
                        ? disabledDescriptionId
                        : sortControlsDisabled
                          ? sortDisabledDescriptionId
                          : nameDisabledDescriptionId
                      : undefined
                  }
                  title={
                    sortUnavailable
                      ? sortUnavailableReason
                      : comparisonUnavailable
                        ? `Sorting is unavailable for ${column.type} columns`
                        : undefined
                  }
                  onClick={() => runMenuAction(() => onSortColumn(column.name, "desc"))}
                >
                  Sort descending
                </button>
                {activeSort && (
                  <button
                    type="button"
                    disabled={sortUnavailable}
                    title={sortUnavailableReason}
                    onClick={() => runMenuAction(() => onClearSortColumn(column.name))}
                  >
                    Clear sort
                  </button>
                )}
              </div>
            </details>
          </div>
        </div>
        <button
          type="button"
          className="columnResizeHandle codicon codicon-gripper"
          aria-label={`Resize ${column.name} column`}
          disabled={viewControlsDisabled}
          aria-describedby={viewControlsDisabled ? disabledDescriptionId : undefined}
          title={viewControlsDisabled ? viewControlsDisabledReason : undefined}
          onPointerDown={beginResize}
          onKeyDown={resizeWithKeyboard}
        />
      </div>
      {headerProfile(!filterUnavailable && !comparisonUnavailable)}
      {onBeginProfileResize && (
        <span
          className="headerProfileDragEdge"
          aria-hidden="true"
          title="Drag vertically to resize header profiles"
          onPointerDown={onBeginProfileResize}
        />
      )}
    </th>
  );
}

export const GridColumnHeader = memo(GridColumnHeaderComponent);

function columnHeaderControlTarget(target: EventTarget, header: HTMLTableCellElement): boolean {
  if (!(target instanceof Element)) return false;
  const control = target.closest("button, details, summary, a, input, select, textarea, [role='button']");
  return control !== null && control !== header;
}
