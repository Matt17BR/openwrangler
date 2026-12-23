import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode
} from "react";
import type {
  ColumnFilter,
  ColumnSchema,
  CellValue,
  ColumnSummary,
  DataDiff,
  GridCell,
  GridPage,
  LiveGridPage,
  LookupFile,
  SessionMetadata
} from "../../shared/protocol";
import { cellMatchesFind } from "../../shared/find";
import { liveGridLogicalRowExtent, liveGridPageHasMore, sourceDisplayLabel } from "../../shared/protocol";
import type { SortDirection, SortRule } from "../../shared/filterModel";
import { countViewColumnNames } from "../../shared/filterModel";
import {
  adjacentGridColumnMoveAvailability,
  arrangeGridColumns,
  moveGridColumn,
  normalizePinnedColumnIds,
  reconcileGridColumnOrder,
  toggleGridColumnPinned
} from "../../shared/gridColumns";
import { setGridColumnWidth, type GridViewState } from "../../shared/viewState";
import {
  createRowScrollModel,
  gridRowHeight,
  logicalRowForScrollTop,
  type RowScrollModel,
  scrollTopForLogicalRow
} from "./rowScrollModel";
import { useGridClipboard } from "./GridClipboardControls";
import { FindBar } from "./FindBar";
import { GridDataCell, gridCellControlTarget } from "./GridDataCell";
import { NestedCellDrawer } from "./NestedCellDrawer";
import type { OperationIntent } from "../appState";
import { GridColumnChangesBanner, GridStatusBar } from "./GridStatusBar";
import {
  isFindableColumn,
  useGridFind,
  type GridFindQuery,
  type GridFindRequest,
  type GridFindSettlement,
  type GridReplaceAvailability,
  type GridReplaceRequest
} from "./useGridFind";
import type { GridCellCoordinate } from "./gridClipboard";
import type { ProfileValueMode } from "../profileValueMode";
import { useGridHeaderProfiles } from "./GridHeaderProfileValues";
import { GridColumnHeader } from "./GridColumnHeader";
import { useColumnResizeLifecycle } from "./useColumnResizeLifecycle";
import { useCellActionMenuLifecycle } from "./useCellActionMenuLifecycle";
import { useGridPointerDragLifecycle } from "./useGridPointerDragLifecycle";
import { useGridRowHeaderLayout } from "./useGridRowHeaderLayout";
import {
  centeredColumnScrollLeft,
  useGridColumnRevealLifecycle,
  type GridColumnRevealCommit
} from "./useGridColumnRevealLifecycle";
import {
  createGridVirtualWindow,
  gridColumnWidths,
  terminalPageOverlapsViewport,
  type VisibleColumnRange
} from "./gridVirtualWindow";
import { createGridDiffPresentation } from "./gridDiffPresentation";
import { droppedLookupFiles } from "./gridFileDrop";
import { directCellActions } from "./cellOperations";

export type { VisibleColumnRange } from "./gridVirtualWindow";

interface DataGridProps {
  metadata: SessionMetadata;
  page: LiveGridPage;
  summaries: ColumnSummary[];
  pageSize: number;
  defaultColumnWidth: number;
  insightsOnOpen: boolean;
  busy?: boolean;
  projecting?: boolean;
  viewContextId?: string;
  goToColumnId?: string;
  goToColumnRequestId?: number;
  goToRowRequestId?: number;
  findRequest?: GridFindRequest;
  findUnavailableReason?: string;
  onFindCells?(query: GridFindQuery): Promise<GridFindSettlement>;
  /** Absent hides Replace from the find bar. */
  replace?: GridReplaceAvailability;
  onReplace?(request: GridReplaceRequest): void;
  viewState?: GridViewState;
  viewStateRestoreVersion?: number;
  diff?: DataDiff;
  beforePage?: GridPage;
  beforeSchema?: ColumnSchema[];
  viewControlsDisabled?: boolean;
  viewControlsDisabledReason?: string;
  filterControlsDisabled?: boolean;
  filterControlsDisabledReason?: string;
  sortControlsDisabled?: boolean;
  sortControlsDisabledReason?: string;
  profilesDisabled?: boolean;
  profilesDisabledReason?: string;
  profileValueMode?: ProfileValueMode;
  hasFloatingDraftDock?: boolean;
  floatingOverlay?: ReactNode;
  suppressColumnChangesBanner?: boolean;
  onProfileValueModeChange?(mode: ProfileValueMode): void;
  sortRules?: SortRule[];
  onPage(offset: number): void;
  onSortColumn(column: string, direction: SortDirection): void;
  onClearSortColumn?(column: string): void;
  onApplyCellFilter?(filter: ColumnFilter): void;
  onRequestOperationIntent?(intent: OperationIntent): void;
  onApplyProfileFilter?(filter: ColumnFilter): void;
  onOpenFilter(column: string): void;
  onGoToColumnHandled?(requestId: number, outcome?: "revealed" | "interrupted"): void;
  onVisibleColumnRangeChange?(range: VisibleColumnRange): void;
  onVisibleSummaryColumnsChange(columnIds: string[]): void;
  onViewStateChange?(state: GridViewState): void;
  onLookupFilesDropped?(files: LookupFile[]): void;
}

interface ProgrammaticViewportTarget {
  firstVisibleRow: number;
  scrollTop: number;
  scrollLeft: number;
}

interface ScrollInputs {
  busy: boolean;
  currentOffset: number;
  currentRowCount: number;
  onPage(offset: number): void;
  pageSize: number;
  reportViewState(state: GridViewState): void;
  totalRows: number;
}

const scrollQuantizationTolerance = 1;
const gridSelectionInstructions =
  "Drag across cells or use Shift+click or Shift+Arrow to select a rectangular range. Select a column header or press Ctrl/Cmd+Space on it to prepare the whole filtered and sorted column for copying. Ctrl/Cmd+click starts a new selection; non-contiguous selections are not supported.";
const defaultViewState: GridViewState = { columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } };
// A 150px profile area plus the cell's 16px horizontal padding and 1px collapsed border.
const narrowHeaderStatsColumnWidth = 167;
const ignoreViewStateChange = (): void => undefined;
const ignoreVisibleColumnRangeChange = (): void => undefined;
const findUnavailable = (): Promise<GridFindSettlement> =>
  Promise.resolve({ kind: "cancelled", targetRequestId: "find" });
const replaceUnavailable = (): void => undefined;

function hasFileDragPayload(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types ?? []).some((type) => {
    const lower = type.toLowerCase();
    return lower === "files" || lower === "text/uri-list" || lower === "application/vnd.code.uri-list";
  });
}

export function DataGrid({
  metadata,
  page,
  summaries,
  pageSize,
  defaultColumnWidth,
  insightsOnOpen,
  busy = false,
  projecting = false,
  viewContextId,
  goToColumnId,
  goToColumnRequestId,
  goToRowRequestId = 0,
  findRequest,
  findUnavailableReason,
  onFindCells,
  replace,
  onReplace,
  viewState = defaultViewState,
  viewStateRestoreVersion = 0,
  diff,
  beforePage,
  beforeSchema,
  viewControlsDisabled = false,
  viewControlsDisabledReason = "View controls are unavailable while inspecting an applied step.",
  filterControlsDisabled = false,
  filterControlsDisabledReason = "Filtering is unavailable for this dataframe.",
  sortControlsDisabled = false,
  sortControlsDisabledReason = "Sorting is unavailable for this dataframe.",
  profilesDisabled = false,
  profilesDisabledReason = "Column profiles are unavailable for this dataframe.",
  profileValueMode = "count",
  hasFloatingDraftDock = false,
  floatingOverlay,
  suppressColumnChangesBanner = false,
  onProfileValueModeChange,
  sortRules = metadata.filterModel.sort,
  onPage,
  onSortColumn,
  onClearSortColumn = () => undefined,
  onApplyCellFilter,
  onRequestOperationIntent,
  onApplyProfileFilter,
  onOpenFilter,
  onGoToColumnHandled = () => undefined,
  onVisibleColumnRangeChange = ignoreVisibleColumnRangeChange,
  onVisibleSummaryColumnsChange,
  onViewStateChange = ignoreViewStateChange,
  onLookupFilesDropped
}: DataGridProps) {
  const [fileDropActive, setFileDropActive] = useState(false);
  const [nestedExplorer, setNestedExplorer] = useState<
    { sessionId: string; column: ColumnSchema; cell: CellValue; rowNumber: number } | undefined
  >();
  const [heatmapColumnIds, setHeatmapColumnIds] = useState<ReadonlySet<string>>(() => new Set());
  const [outlierColumnIds, setOutlierColumnIds] = useState<ReadonlySet<string>>(() => new Set());
  const handleFileDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!onLookupFilesDropped || !hasFileDragPayload(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setFileDropActive(true);
    },
    [onLookupFilesDropped]
  );
  const handleFileDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setFileDropActive(false);
  }, []);
  const handleFileDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!onLookupFilesDropped || !hasFileDragPayload(event.dataTransfer)) return;
      event.preventDefault();
      setFileDropActive(false);
      onLookupFilesDropped(droppedLookupFiles(event.dataTransfer));
    },
    [onLookupFilesDropped]
  );
  const logicalRowExtent = liveGridLogicalRowExtent(page);
  const addressableRowCount = page.totalRows ?? page.offset + page.rows.length;
  const hasMoreRows = liveGridPageHasMore(page);
  const { rowAxisHeader, hasRowLabels, rowHeaderWidth } = useGridRowHeaderLayout(
    metadata.sessionId,
    metadata.rowAxis,
    page.rows,
    addressableRowCount
  );
  const viewColumnNameCounts = useMemo(() => countViewColumnNames(metadata.schema), [metadata.schema]);
  const existingColumnNames = useMemo(() => new Set(metadata.schema.map((column) => column.name)), [metadata.schema]);
  const toggleHeatmapColumn = useCallback((columnId: string) => {
    setHeatmapColumnIds((current) => {
      const next = new Set(current);
      if (next.has(columnId)) next.delete(columnId);
      else next.add(columnId);
      return next;
    });
  }, []);
  const toggleOutlierColumn = useCallback((columnId: string) => {
    setOutlierColumnIds((current) => {
      const next = new Set(current);
      if (next.has(columnId)) next.delete(columnId);
      else next.add(columnId);
      return next;
    });
  }, []);
  const diffPresentation = useMemo(
    () => createGridDiffPresentation(diff, page, metadata.schema, beforePage, beforeSchema),
    [beforePage, beforeSchema, diff, metadata.schema, page]
  );
  const displayColumns = useMemo(
    () => arrangeGridColumns(metadata.schema, viewState.columnOrder, viewState.pinnedColumnIds),
    [metadata.schema, viewState.columnOrder, viewState.pinnedColumnIds]
  );
  const displayColumnIds = useMemo(() => displayColumns.map((column) => column.id), [displayColumns]);
  const schemaColumnIds = useMemo(() => metadata.schema.map((column) => column.id), [metadata.schema]);
  const pinnedColumnIds = useMemo(
    () => new Set(normalizePinnedColumnIds(schemaColumnIds, viewState.pinnedColumnIds) ?? []),
    [schemaColumnIds, viewState.pinnedColumnIds]
  );
  const pinnedColumnCount = displayColumns.reduce(
    (count, column) => count + (pinnedColumnIds.has(column.id) ? 1 : 0),
    0
  );
  const scrollerRef = useRef<HTMLDivElement>(null);
  const {
    begin: beginPointerDrag,
    cancel: cancelPointerDrag,
    continueToRow: continuePointerDragToRow,
    isActive: pointerDragIsActive
  } = useGridPointerDragLifecycle(scrollerRef);
  const { begin: beginColumnResize, cancel: cancelColumnResize } = useColumnResizeLifecycle();
  const gridSelectionInstructionsId = useId();
  const visibleColumnRangeHandler = useRef(onVisibleColumnRangeChange);
  const requestedOffset = useRef(page.offset);
  const logicalViewContext = viewContextId ?? `${metadata.sessionId}:${metadata.revision}`;
  const previousViewContext = useRef(logicalViewContext);
  const appliedViewStateRestoreVersion = useRef<number | undefined>(undefined);
  const focusRequested = useRef<boolean | GridCellCoordinate>(false);
  const pointerSelectionFocusRequest = useRef<{ row: number; column: number } | undefined>(undefined);
  const preserveGridFocusAfterScroll = useRef(false);
  const programmaticViewportTarget = useRef<ProgrammaticViewportTarget | undefined>(undefined);
  const programmaticViewportWriteInProgress = useRef(false);
  const programmaticViewportRetryAvailable = useRef(false);
  const viewportUpdatesSuspended = useRef(false);
  const viewStateRef = useRef(viewState);
  const restorationRef = useRef({ viewState, metadata, page, pageSize });
  const scrollInputsRef = useRef<ScrollInputs>({
    busy,
    currentOffset: page.offset,
    currentRowCount: page.rows.length,
    onPage,
    pageSize,
    reportViewState: ignoreViewStateChange,
    totalRows: logicalRowExtent
  });
  useEffect(() => {
    const supersedePendingFocus = () => {
      focusRequested.current = false;
      preserveGridFocusAfterScroll.current = false;
      pointerSelectionFocusRequest.current = undefined;
    };
    // Bubble after cell onFocus consumes any pointer-selection restoration.
    document.addEventListener("focusin", supersedePendingFocus);
    return () => document.removeEventListener("focusin", supersedePendingFocus);
  }, []);
  useLayoutEffect(() => {
    if (viewControlsDisabled) cancelColumnResize();
  }, [cancelColumnResize, viewControlsDisabled]);
  useLayoutEffect(() => {
    restorationRef.current = { viewState, metadata, page, pageSize };
  }, [metadata, page, pageSize, viewState]);
  const [viewport, setViewport] = useState({
    measured: false,
    firstVisibleRow: viewState.viewport.firstVisibleRow,
    scrollLeft: 0,
    scrollTop: 0,
    width: 1200,
    height: 600
  });
  const [focusedCell, setFocusedCell] = useState({
    row: viewState.viewport.firstVisibleRow,
    column: selectedColumnPosition(displayColumns, viewState.selectedColumnId)
  });
  const [goToRowOpen, setGoToRowOpen] = useState(false);
  const handledGoToRowRequest = useRef(goToRowRequestId);
  useEffect(() => {
    if (goToRowRequestId === handledGoToRowRequest.current) return;
    handledGoToRowRequest.current = goToRowRequestId;
    setGoToRowOpen(true);
  }, [goToRowRequestId]);
  const cellActionMenu = useCellActionMenuLifecycle({
    prepareFocus: (coordinate) => {
      pointerSelectionFocusRequest.current = coordinate;
    },
    scrollerRef,
    viewContextId: logicalViewContext
  });
  const gridClipboard = useGridClipboard({
    contextId: logicalViewContext,
    metadata,
    schema: displayColumns,
    page,
    initialCoordinate: focusedCell,
    onSelectionWillChange: cellActionMenu.dismiss,
    viewContextId
  });
  const resetGridClipboardSelection = gridClipboard.resetSelection;
  const resetGridClipboardSelectionRef = useRef(resetGridClipboardSelection);
  const selectGridClipboardCell = gridClipboard.selectCell;
  const cellFilterMenuTarget = cellActionMenu.target;
  const dismissCellActionMenu = cellActionMenu.dismiss;

  useLayoutEffect(() => {
    viewStateRef.current = viewState;
  }, [viewState]);

  useLayoutEffect(() => {
    resetGridClipboardSelectionRef.current = resetGridClipboardSelection;
  }, [resetGridClipboardSelection]);

  const previousDisplayColumnIds = useRef(displayColumnIds);
  useLayoutEffect(() => {
    const previous = previousDisplayColumnIds.current;
    if (previous === displayColumnIds) return;
    previousDisplayColumnIds.current = displayColumnIds;
    const changed =
      previous.length !== displayColumnIds.length ||
      previous.some((columnId, index) => columnId !== displayColumnIds[index]);
    if (!changed) return;
    const focusedColumnId = previous[focusedCell.column];
    const matched = focusedColumnId === undefined ? -1 : displayColumnIds.indexOf(focusedColumnId);
    const nextColumn = matched >= 0 ? matched : Math.max(0, Math.min(focusedCell.column, displayColumnIds.length - 1));
    if (nextColumn !== focusedCell.column) {
      setFocusedCell((current) =>
        current.row === focusedCell.row && current.column === focusedCell.column
          ? { ...current, column: nextColumn }
          : current
      );
    }
    resetGridClipboardSelectionRef.current({ row: focusedCell.row, column: nextColumn });
  }, [displayColumnIds, focusedCell.column, focusedCell.row]);

  useLayoutEffect(() => {
    visibleColumnRangeHandler.current = onVisibleColumnRangeChange;
  }, [onVisibleColumnRangeChange]);

  const reportViewState = useCallback(
    (next: GridViewState): void => {
      viewStateRef.current = next;
      onViewStateChange(next);
    },
    [onViewStateChange]
  );

  const writeProgrammaticViewport = useCallback(
    (scroller: HTMLDivElement, target: ProgrammaticViewportTarget): void => {
      programmaticViewportTarget.current = target;
      programmaticViewportRetryAvailable.current = true;
      programmaticViewportWriteInProgress.current = true;
      try {
        scroller.scrollTop = target.scrollTop;
        scroller.scrollLeft = target.scrollLeft;
      } finally {
        programmaticViewportWriteInProgress.current = false;
      }
    },
    []
  );

  useLayoutEffect(() => {
    scrollInputsRef.current = {
      busy,
      currentOffset: page.offset,
      currentRowCount: page.rows.length,
      onPage,
      pageSize,
      reportViewState,
      totalRows: logicalRowExtent
    };
  }, [busy, logicalRowExtent, onPage, page.offset, page.rows.length, pageSize, reportViewState]);

  useLayoutEffect(() => {
    if (previousViewContext.current === logicalViewContext) return;
    previousViewContext.current = logicalViewContext;
    cancelPointerDrag(undefined, false);
    cancelColumnResize();
    requestedOffset.current = page.offset;
    pointerSelectionFocusRequest.current = undefined;
    preserveGridFocusAfterScroll.current = false;
    const resetColumns = arrangeGridColumns(
      metadata.schema,
      viewStateRef.current.columnOrder,
      viewStateRef.current.pinnedColumnIds
    );
    const column = selectedColumnPosition(resetColumns, viewStateRef.current.selectedColumnId);
    const selectedColumnId = resetColumns[column]?.id;
    const authoritativeRestorePending = appliedViewStateRestoreVersion.current !== viewStateRestoreVersion;
    const firstVisibleRow = authoritativeRestorePending
      ? Math.max(0, Math.min(viewStateRef.current.viewport.firstVisibleRow, Math.max(0, logicalRowExtent - 1)))
      : page.offset;
    const resetCell = {
      row: authoritativeRestorePending ? firstVisibleRow : (page.rows[0]?.rowNumber ?? page.offset),
      column
    };
    const activeElement = document.activeElement;
    focusRequested.current =
      activeElement instanceof HTMLTableCellElement &&
      activeElement.matches("td[data-grid-row][data-grid-column]") &&
      scrollerRef.current?.contains(activeElement)
        ? resetCell
        : false;
    setFocusedCell(resetCell);
    resetGridClipboardSelection(resetCell);
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const scrollTop = scrollTopForLogicalRow(
      createRowScrollModel(logicalRowExtent, scroller.clientHeight),
      firstVisibleRow
    );
    const scrollLeft = viewStateRef.current.viewport.scrollLeft;
    writeProgrammaticViewport(scroller, { firstVisibleRow, scrollTop, scrollLeft });
    setViewport({
      measured: Math.abs(scroller.scrollLeft - scrollLeft) <= scrollQuantizationTolerance,
      scrollLeft,
      scrollTop,
      firstVisibleRow,
      width: scroller.clientWidth,
      height: scroller.clientHeight
    });
    // A host snapshot can replace the logical view and restore its confirmed
    // viewport in the same React commit. The restore effect below owns that
    // commit; publishing the new page offset here would queue a stale renderer
    // update that can escape as soon as hydration is acknowledged.
    if (authoritativeRestorePending) return;
    reportViewState({
      ...viewStateRef.current,
      ...(selectedColumnId ? { selectedColumnId } : {}),
      viewport: { firstVisibleRow: page.offset, scrollLeft }
    });
  }, [
    cancelColumnResize,
    cancelPointerDrag,
    logicalViewContext,
    resetGridClipboardSelection,
    metadata.schema,
    page.offset,
    page.rows,
    logicalRowExtent,
    reportViewState,
    viewStateRestoreVersion,
    writeProgrammaticViewport
  ]);

  useLayoutEffect(() => {
    const restoration = restorationRef.current;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const restorationRowExtent = liveGridLogicalRowExtent(restoration.page);
    const row = Math.max(
      0,
      Math.min(restoration.viewState.viewport.firstVisibleRow, Math.max(0, restorationRowExtent - 1))
    );
    const restorationColumns = arrangeGridColumns(
      restoration.metadata.schema,
      restoration.viewState.columnOrder,
      restoration.viewState.pinnedColumnIds
    );
    const column = selectedColumnPosition(restorationColumns, restoration.viewState.selectedColumnId);
    requestedOffset.current = restoration.page.offset;
    pointerSelectionFocusRequest.current = undefined;
    preserveGridFocusAfterScroll.current = false;
    dismissCellActionMenu();
    cancelPointerDrag(undefined, false);
    cancelColumnResize();
    const resetCell = { row, column };
    const activeElement = document.activeElement;
    focusRequested.current =
      activeElement instanceof HTMLTableCellElement &&
      activeElement.matches("td[data-grid-row][data-grid-column]") &&
      scroller.contains(activeElement)
        ? resetCell
        : false;
    setFocusedCell(resetCell);
    resetGridClipboardSelectionRef.current(resetCell);
    const scrollTop = scrollTopForLogicalRow(createRowScrollModel(restorationRowExtent, scroller.clientHeight), row);
    const scrollLeft = restoration.viewState.viewport.scrollLeft;
    writeProgrammaticViewport(scroller, { firstVisibleRow: row, scrollTop, scrollLeft });
    setViewport({
      measured: Math.abs(scroller.scrollLeft - scrollLeft) <= scrollQuantizationTolerance,
      scrollLeft,
      scrollTop,
      firstVisibleRow: row,
      width: scroller.clientWidth,
      height: scroller.clientHeight
    });
    appliedViewStateRestoreVersion.current = viewStateRestoreVersion;
  }, [
    cancelColumnResize,
    cancelPointerDrag,
    dismissCellActionMenu,
    viewStateRestoreVersion,
    writeProgrammaticViewport
  ]);

  useEffect(() => {
    requestedOffset.current = page.offset;
  }, [page.offset]);

  const widths = useMemo(
    () => gridColumnWidths(displayColumns, viewState.columnWidths, defaultColumnWidth),
    [defaultColumnWidth, displayColumns, viewState.columnWidths]
  );
  const gridVirtualWindow = useMemo(
    () =>
      createGridVirtualWindow({
        logicalRowExtent,
        page,
        pinnedColumnCount,
        rowHeaderWidth,
        viewport,
        widths
      }),
    [logicalRowExtent, page, pinnedColumnCount, rowHeaderWidth, viewport, widths]
  );
  const {
    bottomSpacerHeight,
    leftSpacerWidth,
    localRowStart: localStart,
    pageColumnPositionById,
    profileColumnRange,
    renderedColumnCount,
    rightSpacerWidth,
    scrollableColumnRange,
    topSpacerHeight,
    totalColumnWidth,
    visibleColumnRange,
    visibleRows
  } = gridVirtualWindow;
  const scrollableColumnStart = scrollableColumnRange.start;
  const scrollableColumnEnd = scrollableColumnRange.end;
  const pinnedEntries = useMemo(
    () => displayColumns.slice(0, pinnedColumnCount).map((column, index) => ({ column, columnIndex: index })),
    [displayColumns, pinnedColumnCount]
  );
  const scrollableEntries = useMemo(
    () =>
      displayColumns
        .slice(scrollableColumnStart, scrollableColumnEnd)
        .map((column, offset) => ({ column, columnIndex: scrollableColumnStart + offset })),
    [displayColumns, scrollableColumnEnd, scrollableColumnStart]
  );
  const renderedEntries = useMemo(() => [...pinnedEntries, ...scrollableEntries], [pinnedEntries, scrollableEntries]);
  const pinnedLeftByIndex = useMemo(() => {
    const leftByIndex = new Map<number, number>();
    let left = rowHeaderWidth;
    for (let index = 0; index < pinnedColumnCount; index += 1) {
      leftByIndex.set(index, left);
      left += widths[index] ?? defaultColumnWidth;
    }
    return leftByIndex;
  }, [defaultColumnWidth, pinnedColumnCount, rowHeaderWidth, widths]);
  const profileColumns = useMemo(() => {
    if (!viewport.measured) return [];
    const pinned = displayColumns.slice(0, pinnedColumnCount);
    const start = Math.max(profileColumnRange.start, pinnedColumnCount);
    return [...pinned, ...displayColumns.slice(start, profileColumnRange.end)];
  }, [displayColumns, pinnedColumnCount, profileColumnRange.end, profileColumnRange.start, viewport.measured]);
  const narrowHeaderStats = renderedEntries.some((entry) => widths[entry.columnIndex] <= narrowHeaderStatsColumnWidth);
  const loadedColumnSignature = page.columnIds.join("\u0000");
  const viewScope = `${metadata.sessionId}:${metadata.revision}:${JSON.stringify({
    logic: metadata.filterModel.logic ?? "and",
    filters: metadata.filterModel.filters,
    sort: metadata.filterModel.sort
  })}`;
  const applyHeaderProfileFilter = useCallback(
    (column: ColumnSchema, filter: ColumnFilter): void => {
      reportViewState({ ...viewStateRef.current, selectedColumnId: column.id });
      onApplyProfileFilter?.(filter);
    },
    [onApplyProfileFilter, reportViewState]
  );
  const {
    beginHeaderProfileResize,
    completenessForColumn,
    controls: headerProfileControls,
    headerRef: headerProfilesRef,
    headerResizeHandle,
    renderColumnProfile
  } = useGridHeaderProfiles({
    backend: metadata.backend,
    sessionId: metadata.sessionId,
    scrollerRef,
    visibleColumns: profileColumns,
    summaries,
    visibleSummaryOwner: viewScope,
    insightsOnOpen,
    disabled: profilesDisabled,
    disabledReason: profilesDisabledReason,
    valueMode: profileValueMode,
    onValueModeChange: onProfileValueModeChange,
    onApplyFilter: onApplyProfileFilter ? applyHeaderProfileFilter : undefined,
    onVisibleSummaryColumnsChange
  });
  const commitColumnReveal = useCallback(
    ({
      columnId,
      columnIndex,
      firstVisibleRow,
      height,
      prepareFocus,
      scrollLeft,
      scrollTop,
      targetIsVisible,
      width
    }: GridColumnRevealCommit): void => {
      if (prepareFocus) {
        preserveGridFocusAfterScroll.current = false;
        focusRequested.current = document.hasFocus();
      }
      programmaticViewportTarget.current = { firstVisibleRow, scrollTop, scrollLeft };
      setViewport((current) => {
        const next = { measured: true, firstVisibleRow, scrollLeft, scrollTop, width, height };
        return current.measured === next.measured &&
          current.firstVisibleRow === next.firstVisibleRow &&
          current.scrollLeft === next.scrollLeft &&
          current.scrollTop === next.scrollTop &&
          current.width === next.width &&
          current.height === next.height
          ? current
          : next;
      });
      if (!targetIsVisible) return;
      setFocusedCell((current) => ({ ...current, column: columnIndex }));
      const currentViewState = viewStateRef.current;
      reportViewState({
        ...currentViewState,
        selectedColumnId: columnId,
        viewport: { ...currentViewState.viewport, scrollLeft }
      });
    },
    [reportViewState]
  );
  const handleColumnReveal = useCallback(
    (requestId: number, outcome: "revealed" | "interrupted"): void => {
      if (outcome === "revealed" && document.hasFocus()) {
        const scroller = scrollerRef.current;
        const app = scroller?.closest<HTMLElement>(".app");
        const column = displayColumns.findIndex((candidate) => candidate.id === goToColumnId);
        const header = scroller?.querySelector<HTMLElement>(`th[data-grid-column="${column}"]`);
        const cell = scroller?.querySelector<HTMLElement>(
          `td[data-grid-row="${focusedCell.row}"][data-grid-column="${column}"]`
        );
        if (app && scroller && header && (focusRequested.current || (cell && document.activeElement === cell))) {
          const appBounds = app.getBoundingClientRect();
          const scale = app.offsetHeight > 0 ? appBounds.height / app.offsetHeight : 0;
          if (scale > 0) {
            const scrollerBounds = scroller.getBoundingClientRect();
            const headerBounds = header.getBoundingClientRect();
            const innerTop = scrollerBounds.top + scroller.clientTop * scale;
            const innerBottom = innerTop + scroller.clientHeight * scale;
            const top = Math.max(innerTop, headerBounds.top);
            const bottom = Math.min(
              innerBottom,
              Math.max(headerBounds.bottom, cell?.getBoundingClientRect().bottom ?? 0)
            );
            const appTop = appBounds.top + app.clientTop * scale;
            const outerTop = Math.max(0, appTop);
            const outerBottom = Math.min(document.documentElement.clientHeight, appTop + app.clientHeight * scale);
            const delta =
              top < outerTop
                ? top - outerTop
                : bottom > outerBottom
                  ? Math.min(top - outerTop, bottom - outerBottom)
                  : 0;
            // Keep the grid's row/column placement and reveal only its scrollable app ancestor.
            if (bottom > top && delta !== 0) app.scrollTop += delta / scale;
          }
        }
      }
      onGoToColumnHandled(requestId, outcome);
    },
    [displayColumns, focusedCell.row, goToColumnId, onGoToColumnHandled]
  );
  const { interrupt: interruptPendingColumnReveal, isPending: columnRevealIsPending } = useGridColumnRevealLifecycle({
    busy,
    columnId: goToColumnId,
    defaultColumnWidth,
    loadedColumnIds: page.columnIds,
    loadedColumnSignature,
    logicalViewContext,
    onCommit: commitColumnReveal,
    onHandled: handleColumnReveal,
    pageOffset: page.offset,
    pinnedColumnCount,
    projecting,
    requestId: goToColumnRequestId,
    restoreVersion: viewStateRestoreVersion,
    rowHeaderWidth,
    schema: displayColumns,
    scrollTolerance: scrollQuantizationTolerance,
    scrollerRef,
    viewStateRef,
    viewportScrollLeft: viewport.scrollLeft,
    viewportWidth: viewport.width,
    visibleColumnRange,
    widths
  });
  const interruptColumnReveal = useCallback(() => {
    viewportUpdatesSuspended.current = false;
    programmaticViewportTarget.current = undefined;
    programmaticViewportRetryAvailable.current = false;
    interruptPendingColumnReveal();
  }, [interruptPendingColumnReveal]);

  const updateViewportFromScroller = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const {
      busy: scrollBusy,
      currentOffset,
      currentRowCount,
      onPage: requestPage,
      pageSize: blockSize,
      reportViewState,
      totalRows
    } = scrollInputsRef.current;
    const target = programmaticViewportTarget.current;
    if (viewportUpdatesSuspended.current) {
      const firstVisibleRow = Math.max(
        0,
        Math.min(target?.firstVisibleRow ?? viewStateRef.current.viewport.firstVisibleRow, Math.max(0, totalRows - 1))
      );
      const scrollTop = scrollTopForLogicalRow(createRowScrollModel(totalRows, scroller.clientHeight), firstVisibleRow);
      const scrollLeft = target?.scrollLeft ?? viewStateRef.current.viewport.scrollLeft;
      programmaticViewportTarget.current = { firstVisibleRow, scrollTop, scrollLeft };
      scroller.scrollTop = scrollTop;
      scroller.scrollLeft = scrollLeft;
      setViewport((current) => {
        const next = {
          measured: Math.abs(scroller.scrollLeft - scrollLeft) <= scrollQuantizationTolerance,
          firstVisibleRow,
          scrollLeft,
          scrollTop,
          width: scroller.clientWidth,
          height: scroller.clientHeight
        };
        return current.measured === next.measured &&
          current.firstVisibleRow === next.firstVisibleRow &&
          current.scrollLeft === next.scrollLeft &&
          current.scrollTop === next.scrollTop &&
          current.width === next.width &&
          current.height === next.height
          ? current
          : next;
      });
      return;
    }
    const gridOwnsFocus =
      document.hasFocus() &&
      scroller.contains(document.activeElement) &&
      document.activeElement?.matches("[data-grid-row][data-grid-column]") === true;
    preserveGridFocusAfterScroll.current = !focusRequested.current && gridOwnsFocus;
    const requestBlockForRow = (row: number): void => {
      if (terminalPageOverlapsViewport(currentOffset, currentRowCount, totalRows, row, scroller.clientHeight)) {
        return;
      }
      const offset = Math.floor(row / blockSize) * blockSize;
      if (scrollBusy || offset === requestedOffset.current || offset >= totalRows) return;
      requestedOffset.current = offset;
      preserveGridFocusAfterScroll.current = false;
      focusRequested.current = gridOwnsFocus;
      const nextFocus = gridOwnsFocus ? continuePointerDragToRow(row) : undefined;
      if (nextFocus) {
        pointerSelectionFocusRequest.current = nextFocus;
        selectGridClipboardCell(nextFocus, true);
        setFocusedCell(nextFocus);
      } else {
        pointerSelectionFocusRequest.current = undefined;
        setFocusedCell((current) => ({ row, column: current.column }));
      }
      requestPage(offset);
    };
    let targetStillQuantized =
      target !== undefined &&
      Math.abs(scroller.scrollTop - target.scrollTop) <= scrollQuantizationTolerance &&
      Math.abs(scroller.scrollLeft - target.scrollLeft) <= scrollQuantizationTolerance;
    const verticalTargetTemporarilyUnavailable =
      target !== undefined &&
      target.scrollTop > 0 &&
      Math.abs(scroller.scrollTop - target.scrollTop) > scrollQuantizationTolerance &&
      (!scroller.isConnected || scroller.clientHeight <= 0 || scroller.scrollHeight <= scroller.clientHeight);
    const horizontalTargetTemporarilyUnavailable =
      target !== undefined &&
      target.scrollLeft > 0 &&
      Math.abs(scroller.scrollLeft - target.scrollLeft) > scrollQuantizationTolerance &&
      (!scroller.isConnected || scroller.clientWidth <= 0 || scroller.scrollWidth <= scroller.clientWidth);
    const targetFitsCurrentGeometry =
      target !== undefined &&
      target.scrollTop <= Math.max(0, scroller.scrollHeight - scroller.clientHeight) + scrollQuantizationTolerance &&
      target.scrollLeft <= Math.max(0, scroller.scrollWidth - scroller.clientWidth) + scrollQuantizationTolerance;
    let restorationRetried = false;
    if (
      target &&
      !targetStillQuantized &&
      (target.firstVisibleRow > 0 || target.scrollLeft > 0) &&
      programmaticViewportRetryAvailable.current &&
      !verticalTargetTemporarilyUnavailable &&
      !horizontalTargetTemporarilyUnavailable &&
      targetFitsCurrentGeometry
    ) {
      // Chromium can publish a delayed scroll-collapse after a renderer or
      // workbench layout transition. Pointer, wheel, and touch input clear the
      // target before this handler runs, so a retained target is still the
      // host-authoritative restoration rather than a user scroll. Reapply it
      // once against the now-available geometry instead of persisting the
      // collapse. A later unexplained divergence is accepted so native or
      // assistive scrolling can never become trapped behind restoration.
      restorationRetried = true;
      programmaticViewportRetryAvailable.current = false;
      writeProgrammaticViewport(scroller, target);
      programmaticViewportRetryAvailable.current = false;
      targetStillQuantized =
        Math.abs(scroller.scrollTop - target.scrollTop) <= scrollQuantizationTolerance &&
        Math.abs(scroller.scrollLeft - target.scrollLeft) <= scrollQuantizationTolerance;
    }
    if (
      target &&
      !targetStillQuantized &&
      (programmaticViewportWriteInProgress.current ||
        restorationRetried ||
        verticalTargetTemporarilyUnavailable ||
        horizontalTargetTemporarilyUnavailable)
    ) {
      if (verticalTargetTemporarilyUnavailable || horizontalTargetTemporarilyUnavailable) {
        requestBlockForRow(target.firstVisibleRow);
      }
      setViewport((current) => {
        const next = {
          measured: false,
          firstVisibleRow: target.firstVisibleRow,
          scrollLeft: target.scrollLeft,
          scrollTop: target.scrollTop,
          width: scroller.clientWidth,
          height: scroller.clientHeight
        };
        return current.measured === next.measured &&
          current.firstVisibleRow === next.firstVisibleRow &&
          current.scrollLeft === next.scrollLeft &&
          current.scrollTop === next.scrollTop &&
          current.width === next.width &&
          current.height === next.height
          ? current
          : next;
      });
      return;
    }
    if (target && !targetStillQuantized) programmaticViewportTarget.current = undefined;
    const confirmedTarget = target && targetStillQuantized ? target : undefined;
    const scrollTop = confirmedTarget?.scrollTop ?? scroller.scrollTop;
    const scrollLeft = confirmedTarget?.scrollLeft ?? scroller.scrollLeft;
    const next = {
      measured: true,
      firstVisibleRow: 0,
      scrollLeft,
      scrollTop,
      width: scroller.clientWidth,
      height: scroller.clientHeight
    };
    const row = confirmedTarget
      ? confirmedTarget.firstVisibleRow
      : logicalRowForScrollTop(createRowScrollModel(totalRows, next.height), next.scrollTop);
    next.firstVisibleRow = row;
    setViewport((current) =>
      current.measured === next.measured &&
      current.firstVisibleRow === next.firstVisibleRow &&
      current.scrollLeft === next.scrollLeft &&
      current.scrollTop === next.scrollTop &&
      current.width === next.width &&
      current.height === next.height
        ? current
        : next
    );
    const currentViewState = viewStateRef.current;
    if (
      !columnRevealIsPending() &&
      (currentViewState.viewport.firstVisibleRow !== row || currentViewState.viewport.scrollLeft !== next.scrollLeft)
    ) {
      reportViewState({
        ...currentViewState,
        viewport: { firstVisibleRow: row, scrollLeft: next.scrollLeft }
      });
    }
    requestBlockForRow(row);
  }, [
    columnRevealIsPending,
    continuePointerDragToRow,
    selectGridClipboardCell,
    setFocusedCell,
    setViewport,
    writeProgrammaticViewport
  ]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const update = () => updateViewportFromScroller();
    const suspendViewportUpdates = () => {
      viewportUpdatesSuspended.current = true;
      const firstVisibleRow =
        programmaticViewportTarget.current?.firstVisibleRow ?? viewStateRef.current.viewport.firstVisibleRow;
      const scrollTop = scrollTopForLogicalRow(
        createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight),
        firstVisibleRow
      );
      const scrollLeft = programmaticViewportTarget.current?.scrollLeft ?? viewStateRef.current.viewport.scrollLeft;
      programmaticViewportTarget.current = { firstVisibleRow, scrollTop, scrollLeft };
    };
    const resumeViewportUpdates = () => {
      if (!viewportUpdatesSuspended.current) return;
      const target = programmaticViewportTarget.current;
      if (target) {
        const scrollTop = scrollTopForLogicalRow(
          createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight),
          target.firstVisibleRow
        );
        programmaticViewportTarget.current = { ...target, scrollTop };
        scroller.scrollTop = scrollTop;
        scroller.scrollLeft = target.scrollLeft;
      }
      viewportUpdatesSuspended.current = false;
      update();
    };
    const rebaseAfterResize = () => {
      const logicalRow =
        programmaticViewportTarget.current?.firstVisibleRow ?? viewStateRef.current.viewport.firstVisibleRow;
      const scrollTop = scrollTopForLogicalRow(
        createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight),
        logicalRow
      );
      programmaticViewportTarget.current = {
        firstVisibleRow: logicalRow,
        scrollTop,
        scrollLeft: viewportUpdatesSuspended.current
          ? (programmaticViewportTarget.current?.scrollLeft ?? viewStateRef.current.viewport.scrollLeft)
          : scroller.scrollLeft
      };
      scroller.scrollTop = scrollTop;
      update();
    };
    // A compressed canvas scales native scroll distances by its compression
    // ratio, so native wheel and key scrolling would skip rows.
    const moveCompressedViewport = (model: RowScrollModel, rows: number): void => {
      const target = programmaticViewportTarget.current;
      const current =
        target && Math.abs(scroller.scrollTop - target.scrollTop) <= scrollQuantizationTolerance
          ? target.firstVisibleRow
          : logicalRowForScrollTop(model, scroller.scrollTop);
      interruptColumnReveal();
      const firstVisibleRow = Math.max(0, Math.min(current + rows, Math.max(0, model.totalRows - 1)));
      const scrollTop = scrollTopForLogicalRow(model, firstVisibleRow);
      programmaticViewportTarget.current = { firstVisibleRow, scrollTop, scrollLeft: scroller.scrollLeft };
      scroller.scrollTop = scrollTop;
      update();
    };
    let pendingWheelRows = 0;
    const scrollWheel = (event: WheelEvent): void => {
      const model = createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight);
      if (!model.compressed || event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
        pendingWheelRows = 0;
        interruptColumnReveal();
        return;
      }
      event.preventDefault();
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? scroller.clientHeight
          : event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? gridRowHeight
            : 1;
      if (event.deltaX !== 0) scroller.scrollLeft += event.deltaX * unit;
      pendingWheelRows += (event.deltaY * unit) / gridRowHeight;
      const rows = Math.trunc(pendingWheelRows);
      pendingWheelRows -= rows;
      if (rows !== 0) moveCompressedViewport(model, rows);
    };
    // Listens on the window so grid cell and header handlers have already
    // claimed the keys they use; only native scrolling remains to replace.
    const scrollKeys = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const element = event.target instanceof Element ? event.target : undefined;
      const scrollsGrid =
        element === document.body ||
        element === document.documentElement ||
        (element !== undefined &&
          scroller.contains(element) &&
          !element.closest(
            "input, textarea, select, [contenteditable='true'], [popover], [role='menu'], [role='listbox']"
          ));
      if (!scrollsGrid) return;
      const model = createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight);
      if (!model.compressed) return;
      const space = event.key === " " && !element?.closest("button, summary");
      const pageRows = Math.max(1, Math.floor(scroller.clientHeight / gridRowHeight) - 1);
      const rows =
        event.key === "PageDown" || (space && !event.shiftKey)
          ? pageRows
          : event.key === "PageUp" || (space && event.shiftKey)
            ? -pageRows
            : event.key === "ArrowDown"
              ? 1
              : event.key === "ArrowUp"
                ? -1
                : 0;
      if (rows === 0) return;
      event.preventDefault();
      moveCompressedViewport(model, rows);
    };
    update();
    const resizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(rebaseAfterResize);
    resizeObserver?.observe(scroller);
    scroller.addEventListener("scroll", update, { passive: true });
    scroller.addEventListener("wheel", scrollWheel, { passive: false });
    window.addEventListener("keydown", scrollKeys);
    scroller.addEventListener("pointerdown", interruptColumnReveal, { passive: true });
    scroller.addEventListener("touchstart", interruptColumnReveal, { passive: true });
    window.addEventListener("blur", suspendViewportUpdates);
    window.addEventListener("focus", resumeViewportUpdates);
    window.addEventListener("resize", rebaseAfterResize);
    return () => {
      resizeObserver?.disconnect();
      scroller.removeEventListener("scroll", update);
      scroller.removeEventListener("wheel", scrollWheel);
      window.removeEventListener("keydown", scrollKeys);
      scroller.removeEventListener("pointerdown", interruptColumnReveal);
      scroller.removeEventListener("touchstart", interruptColumnReveal);
      window.removeEventListener("blur", suspendViewportUpdates);
      window.removeEventListener("focus", resumeViewportUpdates);
      window.removeEventListener("resize", rebaseAfterResize);
    };
  }, [interruptColumnReveal, updateViewportFromScroller]);

  useEffect(() => {
    updateViewportFromScroller();
  }, [busy, logicalRowExtent, pageSize, updateViewportFromScroller, viewStateRestoreVersion]);

  const rovingRow = visibleRows.some((row) => row.rowNumber === focusedCell.row)
    ? focusedCell.row
    : visibleRows[0]?.rowNumber;
  const rovingColumn = renderedEntries.some((entry) => entry.columnIndex === focusedCell.column)
    ? focusedCell.column
    : (pinnedEntries[0]?.columnIndex ?? scrollableEntries[0]?.columnIndex);
  useLayoutEffect(() => {
    if (!preserveGridFocusAfterScroll.current) return;
    preserveGridFocusAfterScroll.current = false;
    if (focusRequested.current) return;
    if (!document.hasFocus()) return;
    if (rovingRow === undefined || rovingColumn === undefined) return;
    const selector = `[data-grid-row="${rovingRow}"][data-grid-column="${rovingColumn}"]`;
    scrollerRef.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }, [rovingColumn, rovingRow]);

  useLayoutEffect(() => {
    if (renderedEntries.length === 0) {
      visibleColumnRangeHandler.current({ start: 0, end: 0 });
      return;
    }
    let start = metadata.schema.length;
    let end = 0;
    for (const entry of renderedEntries) {
      const schemaIndex = metadata.schema.findIndex((column) => column.id === entry.column.id);
      if (schemaIndex < 0) continue;
      start = Math.min(start, schemaIndex);
      end = Math.max(end, schemaIndex + 1);
    }
    visibleColumnRangeHandler.current(start < end ? { start, end } : { start: 0, end: 0 });
  }, [busy, loadedColumnSignature, logicalViewContext, metadata.schema, page.offset, renderedEntries]);

  useEffect(() => {
    const requestedFocus = focusRequested.current;
    if (!requestedFocus) return;
    if (!document.hasFocus()) {
      focusRequested.current = false;
      pointerSelectionFocusRequest.current = undefined;
      return;
    }
    // A reset's focus request belongs to its new selection, not an earlier
    // render whose passive effects run before the reset coordinates render.
    if (
      requestedFocus !== true &&
      (requestedFocus.row !== focusedCell.row || requestedFocus.column !== focusedCell.column)
    )
      return;
    const selector = `[data-grid-row="${focusedCell.row}"][data-grid-column="${focusedCell.column}"]`;
    const target = scrollerRef.current?.querySelector<HTMLElement>(selector);
    if (!target) return;
    focusRequested.current = false;
    target.focus({ preventScroll: true });
    pointerSelectionFocusRequest.current = undefined;
  }, [focusedCell, page.offset, visibleColumnRange.start, localStart]);

  const goToPage = (offset: number, restoreFocus = false) => {
    if (busy) return;
    interruptColumnReveal();
    const bounded = Math.max(0, Math.min(offset, Math.max(0, logicalRowExtent - 1)));
    const block = Math.floor(bounded / pageSize) * pageSize;
    requestedOffset.current = block;
    if (restoreFocus) {
      preserveGridFocusAfterScroll.current = false;
      focusRequested.current = document.hasFocus();
    }
    setFocusedCell((current) => ({ row: bounded, column: current.column }));
    const scroller = scrollerRef.current;
    if (scroller) {
      const scrollTop = scrollTopForLogicalRow(createRowScrollModel(logicalRowExtent, scroller.clientHeight), bounded);
      const scrollLeft = scroller.scrollLeft;
      programmaticViewportTarget.current = { firstVisibleRow: bounded, scrollTop, scrollLeft };
      scroller.scrollTop = scrollTop;
      setViewport({
        measured: true,
        firstVisibleRow: bounded,
        scrollLeft,
        scrollTop,
        width: scroller.clientWidth,
        height: scroller.clientHeight
      });
      const currentViewState = viewStateRef.current;
      reportViewState({
        ...currentViewState,
        viewport: { firstVisibleRow: bounded, scrollLeft }
      });
    }
    if (block !== page.offset || bounded >= page.offset + page.rows.length) onPage(block);
  };

  const goToRow = (row: number) => {
    if (busy) return;
    const column = Math.max(0, Math.min(focusedCell.column, displayColumns.length - 1));
    gridClipboard.selectCell({ row, column }, false);
    setFocusedCell({ row, column });
    goToPage(row, true);
  };

  const pendingFindReveal = useRef<GridCell | undefined>(undefined);
  // Selects a Find match without moving focus from the find bar, scrolling each axis only when the match is hidden.
  const revealFoundCell = (cell: GridCell) => {
    const column = displayColumns.findIndex((candidate) => candidate.id === cell.columnId);
    if (column < 0 || cell.row >= logicalRowExtent) return;
    if (busy) {
      pendingFindReveal.current = cell;
      return;
    }
    pendingFindReveal.current = undefined;
    const scroller = scrollerRef.current;
    const headerHeight = scroller?.querySelector("thead")?.offsetHeight ?? 0;
    const rowsInView = scroller ? Math.max(1, Math.floor((scroller.clientHeight - headerHeight) / gridRowHeight)) : 1;
    const firstVisibleRow = viewStateRef.current.viewport.firstVisibleRow;
    if (
      cell.row < firstVisibleRow ||
      cell.row >= firstVisibleRow + rowsInView ||
      cell.row < page.offset ||
      cell.row >= page.offset + page.rows.length
    ) {
      goToPage(cell.row);
    }
    if (scroller && column >= pinnedColumnCount) {
      let pinnedWidth = 0;
      for (let index = 0; index < pinnedColumnCount; index += 1) {
        pinnedWidth += widths[index] ?? defaultColumnWidth;
      }
      let columnStart = rowHeaderWidth;
      for (let index = 0; index < column; index += 1) columnStart += widths[index] ?? defaultColumnWidth;
      const columnEnd = columnStart + (widths[column] ?? defaultColumnWidth);
      if (
        columnStart < scroller.scrollLeft + rowHeaderWidth + pinnedWidth ||
        columnEnd > scroller.scrollLeft + scroller.clientWidth
      ) {
        scroller.scrollLeft = centeredColumnScrollLeft(
          widths,
          column,
          scroller.clientWidth,
          rowHeaderWidth,
          defaultColumnWidth,
          pinnedColumnCount
        );
        const scrollLeft = scroller.scrollLeft;
        const viewport = viewStateRef.current.viewport;
        programmaticViewportTarget.current = {
          firstVisibleRow: viewport.firstVisibleRow,
          scrollTop: scroller.scrollTop,
          scrollLeft
        };
        setViewport((current) => ({ ...current, measured: true, scrollLeft }));
        reportViewState({ ...viewStateRef.current, viewport: { ...viewport, scrollLeft } });
      }
    }
    setFocusedCell({ row: cell.row, column });
    gridClipboard.selectCell({ row: cell.row, column }, false);
    reportViewState({ ...viewStateRef.current, selectedColumnId: cell.columnId });
  };
  useEffect(() => {
    const cell = pendingFindReveal.current;
    if (!busy && cell) revealFoundCell(cell);
  });

  const findableColumnIds = useMemo(
    () => new Set(metadata.schema.filter(isFindableColumn).map((column) => column.id)),
    [metadata.schema]
  );
  const find = useGridFind({
    viewKey: `${logicalViewContext}:${metadata.revision}`,
    searchableColumnIds: findableColumnIds,
    unavailableReason: onFindCells ? findUnavailableReason : (findUnavailableReason ?? "Find is unavailable here."),
    replaceable: replace?.kind === "ready",
    findCells: onFindCells ?? findUnavailable,
    onReplace: onReplace ?? replaceUnavailable,
    origin: () => {
      const columnId = displayColumns[focusedCell.column]?.id;
      return columnId === undefined || logicalRowExtent === 0 ? undefined : { row: focusedCell.row, columnId };
    },
    defaultScope: () => {
      const column = gridClipboard.focusedColumn;
      return column && gridClipboard.isColumnSelected(column.id) ? column.id : undefined;
    },
    reveal: revealFoundCell,
    returnFocus: () => {
      focusRequested.current = document.hasFocus();
      setFocusedCell((current) => ({ ...current }));
    }
  });
  const handledFindRequest = useRef(findRequest?.requestId);
  useEffect(() => {
    if (!findRequest || findRequest.requestId === handledFindRequest.current) return;
    handledFindRequest.current = findRequest.requestId;
    find.request(findRequest.action);
  }, [find, findRequest]);
  const findHighlight = find.highlight;

  const selectedNumericRange = useMemo(() => {
    const selectedId = viewState.selectedColumnId;
    if (!selectedId) return undefined;
    const column = metadata.schema.find((candidate) => candidate.id === selectedId);
    if (!column || (column.type !== "integer" && column.type !== "float" && column.type !== "decimal")) {
      return undefined;
    }
    const summary = summaries.find((candidate) => candidate.columnId === selectedId);
    if (
      summary?.numeric &&
      typeof summary.numeric.min === "number" &&
      typeof summary.numeric.max === "number" &&
      Number.isFinite(summary.numeric.min) &&
      Number.isFinite(summary.numeric.max) &&
      summary.numeric.max > summary.numeric.min
    ) {
      return { columnId: selectedId, min: summary.numeric.min, max: summary.numeric.max };
    }
    const localPosition = pageColumnPositionById.get(selectedId);
    if (localPosition === undefined) return undefined;
    let min = Infinity;
    let max = -Infinity;
    for (const row of page.rows) {
      const value = row.values[localPosition];
      if (value?.kind === "number" && typeof value.raw === "number" && Number.isFinite(value.raw)) {
        if (value.raw < min) min = value.raw;
        if (value.raw > max) max = value.raw;
      }
    }
    return Number.isFinite(min) && Number.isFinite(max) && max > min ? { columnId: selectedId, min, max } : undefined;
  }, [metadata.schema, page.rows, pageColumnPositionById, summaries, viewState.selectedColumnId]);

  const conditionalFormattingByColumn = useMemo(() => {
    type FormattingStats = { min: number; max: number; lower?: number; upper?: number };
    const formatting = new Map<string, FormattingStats>();
    for (const column of metadata.schema) {
      if (
        (column.type !== "integer" && column.type !== "float" && column.type !== "decimal") ||
        (!heatmapColumnIds.has(column.id) && !outlierColumnIds.has(column.id))
      ) {
        continue;
      }
      const numeric = summaries.find((candidate) => candidate.columnId === column.id)?.numeric;
      let min = numeric?.min;
      let max = numeric?.max;
      let lower: number | undefined;
      let upper: number | undefined;
      const q1 = numeric?.q1;
      const q3 = numeric?.q3;
      if (typeof q1 === "number" && typeof q3 === "number" && Number.isFinite(q1) && Number.isFinite(q3) && q3 > q1) {
        const iqr = q3 - q1;
        lower = q1 - 1.5 * iqr;
        upper = q3 + 1.5 * iqr;
      } else if (
        typeof numeric?.mean === "number" &&
        typeof numeric?.std === "number" &&
        Number.isFinite(numeric.mean) &&
        Number.isFinite(numeric.std) &&
        numeric.std > 0
      ) {
        lower = numeric.mean - 3 * numeric.std;
        upper = numeric.mean + 3 * numeric.std;
      }
      if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max)) {
        const localPosition = pageColumnPositionById.get(column.id);
        if (localPosition !== undefined) {
          let scannedMin = Infinity;
          let scannedMax = -Infinity;
          const localValues: number[] = [];
          for (const row of page.rows) {
            const value = row.values[localPosition];
            if (value && !value.isNull && !value.isNaN && typeof value.raw === "number" && Number.isFinite(value.raw)) {
              localValues.push(value.raw);
              if (value.raw < scannedMin) scannedMin = value.raw;
              if (value.raw > scannedMax) scannedMax = value.raw;
            }
          }
          if (Number.isFinite(scannedMin) && Number.isFinite(scannedMax)) {
            min = scannedMin;
            max = scannedMax;
          }
          if (lower === undefined && localValues.length >= 2) {
            const mean = localValues.reduce((total, value) => total + value, 0) / localValues.length;
            const variance =
              localValues.reduce((total, value) => total + (value - mean) ** 2, 0) / (localValues.length - 1);
            const std = Math.sqrt(variance);
            if (std > 0) {
              lower = mean - 3 * std;
              upper = mean + 3 * std;
            }
          }
        }
      }
      if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max)) {
        continue;
      }
      formatting.set(column.id, {
        min,
        max,
        ...(lower === undefined ? {} : { lower }),
        ...(upper === undefined ? {} : { upper })
      });
    }
    return formatting;
  }, [heatmapColumnIds, metadata.schema, outlierColumnIds, page.rows, pageColumnPositionById, summaries]);

  const reportColumnPresentation = (
    columnOrder: readonly string[] | undefined,
    nextPinnedColumnIds: readonly string[] | undefined
  ): void => {
    const current = viewStateRef.current;
    reportViewState({
      columnWidths: current.columnWidths,
      ...(columnOrder === undefined ? {} : { columnOrder }),
      ...(nextPinnedColumnIds === undefined ? {} : { pinnedColumnIds: nextPinnedColumnIds }),
      ...(current.selectedColumnId === undefined ? {} : { selectedColumnId: current.selectedColumnId }),
      viewport: current.viewport
    });
  };
  const toggleColumnPin = (columnId: string): void => {
    const current = viewStateRef.current;
    reportColumnPresentation(
      current.columnOrder,
      toggleGridColumnPinned(schemaColumnIds, current.pinnedColumnIds, columnId)
    );
  };
  const moveColumn = (columnId: string, delta: -1 | 1): void => {
    const current = viewStateRef.current;
    const moved = moveGridColumn(schemaColumnIds, current.columnOrder, current.pinnedColumnIds, columnId, delta);
    if (!moved) return;
    reportColumnPresentation(reconcileGridColumnOrder(schemaColumnIds, moved), current.pinnedColumnIds);
  };
  const renderColumnHeader = (column: ColumnSchema, columnIndex: number, pinned: boolean) => {
    const activeSortIndex = sortRules.findIndex((rule) => rule.column === column.name);
    const moveAvailability = adjacentGridColumnMoveAvailability(
      schemaColumnIds,
      viewState.columnOrder,
      viewState.pinnedColumnIds,
      column.id
    );
    return (
      <GridColumnHeader
        key={column.id}
        column={column}
        columnIndex={columnIndex}
        ariaColumnIndex={columnIndex + 2}
        width={widths[columnIndex]}
        selected={viewState.selectedColumnId === column.id}
        clipboardSelected={gridClipboard.isColumnSelected(column.id)}
        pinned={pinned}
        pinnedLeft={pinned ? pinnedLeftByIndex.get(columnIndex) : undefined}
        pinnedLast={pinned && columnIndex === pinnedColumnCount - 1}
        clipboardAction={gridClipboard.columnCopyAction(column)}
        logicalViewOwner={logicalViewContext}
        added={diffPresentation?.addedColumnIds.has(column.id) ?? false}
        completeness={completenessForColumn(column.id)}
        headerProfile={(filterAvailable) => renderColumnProfile(column, filterAvailable)}
        onBeginProfileResize={beginHeaderProfileResize}
        viewControlsDisabled={viewControlsDisabled}
        viewControlsDisabledReason={viewControlsDisabledReason}
        filterControlsDisabled={filterControlsDisabled}
        filterControlsDisabledReason={filterControlsDisabledReason}
        sortControlsDisabled={sortControlsDisabled}
        sortControlsDisabledReason={sortControlsDisabledReason}
        viewColumnNameCount={viewColumnNameCounts.get(column.name) ?? 0}
        activeSort={activeSortIndex < 0 ? undefined : sortRules[activeSortIndex]}
        activeSortIndex={activeSortIndex < 0 ? undefined : activeSortIndex}
        sortCount={sortRules.length}
        onOpenFilter={(name) => {
          reportViewState({ ...viewStateRef.current, selectedColumnId: column.id });
          onOpenFilter(name);
        }}
        onSortColumn={onSortColumn}
        onClearSortColumn={onClearSortColumn}
        onTogglePin={() => toggleColumnPin(column.id)}
        conditionalFormatting={
          column.type === "integer" || column.type === "float" || column.type === "decimal"
            ? {
                heatmapEnabled: heatmapColumnIds.has(column.id),
                outliersEnabled: outlierColumnIds.has(column.id),
                onToggleHeatmap: () => toggleHeatmapColumn(column.id),
                onToggleOutliers: () => toggleOutlierColumn(column.id)
              }
            : undefined
        }
        canMoveLeft={moveAvailability.canMoveLeft}
        canMoveRight={moveAvailability.canMoveRight}
        onMoveColumn={(delta) => moveColumn(column.id, delta)}
        onSelect={() => {
          reportViewState({ ...viewStateRef.current, selectedColumnId: column.id });
          gridClipboard.selectColumn(column);
        }}
        onCopy={() => gridClipboard.copyColumn(column)}
        onBeginResize={beginColumnResize}
        onResize={(width) =>
          reportViewState({
            ...viewStateRef.current,
            columnWidths: setGridColumnWidth(viewStateRef.current.columnWidths, column.id, width)
          })
        }
      />
    );
  };
  const renderDataCell = (
    row: LiveGridPage["rows"][number],
    column: ColumnSchema,
    columnIndex: number,
    pinned: boolean
  ) => {
    const localColumnPosition = pageColumnPositionById.get(column.id);
    const cell = localColumnPosition === undefined ? undefined : row.values[localColumnPosition];
    const cellUnavailable = localColumnPosition === undefined;
    const clipboardSelected = gridClipboard.isSelected({
      row: row.rowNumber,
      column: columnIndex
    });
    const clipboardMenuSelection = gridClipboard.isColumnSelected(column.id)
      ? "column"
      : gridClipboard.isRangeSelected({
            row: row.rowNumber,
            column: columnIndex
          })
        ? "range"
        : undefined;
    const findCurrent = findHighlight?.current?.row === row.rowNumber && findHighlight.current.columnId === column.id;
    const findMatch =
      findCurrent ||
      (findHighlight !== undefined &&
        cell !== undefined &&
        (findHighlight.columnId === undefined || findHighlight.columnId === column.id) &&
        cellMatchesFind(cell, column.type, findHighlight));
    const diffCell = diffPresentation?.cell(row.id, column.id);
    const cellMenuOpen = cellFilterMenuTarget?.row === row.rowNumber && cellFilterMenuTarget.columnId === column.id;
    const cellMenuOpensAbove =
      row.rowNumber >= viewport.firstVisibleRow + Math.max(2, Math.floor(viewport.height / gridRowHeight) - 4);
    const formatting = conditionalFormattingByColumn.get(column.id);
    const numericValue =
      cell && !cell.isNull && !cell.isNaN && typeof cell.raw === "number" && Number.isFinite(cell.raw)
        ? cell.raw
        : undefined;
    const heatmapIntensity =
      formatting && numericValue !== undefined && heatmapColumnIds.has(column.id)
        ? formatting.max > formatting.min
          ? Math.max(0, Math.min(1, (numericValue - formatting.min) / (formatting.max - formatting.min)))
          : 0.5
        : undefined;
    const outlier =
      formatting !== undefined &&
      numericValue !== undefined &&
      outlierColumnIds.has(column.id) &&
      ((formatting.lower !== undefined && numericValue < formatting.lower) ||
        (formatting.upper !== undefined && numericValue > formatting.upper));
    const directActions = onRequestOperationIntent
      ? directCellActions(
          metadata,
          column,
          cell,
          existingColumnNames,
          viewControlsDisabled
            ? viewControlsDisabledReason
            : busy
              ? "Wait for the current request to finish before applying a cleaning operation."
              : undefined
        )
      : undefined;
    const inlineBarRatio =
      selectedNumericRange &&
      selectedNumericRange.columnId === column.id &&
      cell?.kind === "number" &&
      typeof cell.raw === "number" &&
      Number.isFinite(cell.raw)
        ? Math.max(
            0.02,
            Math.min(1, (cell.raw - selectedNumericRange.min) / (selectedNumericRange.max - selectedNumericRange.min))
          )
        : undefined;
    return (
      <GridDataCell
        key={`${row.id}-${column.id}`}
        rowId={row.id}
        rowNumber={row.rowNumber}
        column={column}
        columnIndex={columnIndex}
        cell={cell}
        cellUnavailable={cellUnavailable}
        selectedColumn={viewState.selectedColumnId === column.id}
        pinned={pinned}
        pinnedLeft={pinned ? pinnedLeftByIndex.get(columnIndex) : undefined}
        pinnedLast={pinned && columnIndex === pinnedColumnCount - 1}
        inlineBarRatio={inlineBarRatio}
        heatmapIntensity={heatmapIntensity}
        outlier={outlier}
        directActions={directActions}
        clipboardSelected={clipboardSelected}
        clipboardMenuSelection={clipboardMenuSelection}
        findCurrent={findCurrent}
        findMatch={findMatch}
        changedCell={diffCell?.state === "changed"}
        addedColumn={diffPresentation?.addedColumnIds.has(column.id) ?? false}
        diffAccessibilityLabel={diffCell?.accessibilityLabel}
        rovingTabIndex={rovingRow === row.rowNumber && rovingColumn === columnIndex}
        viewColumnNameCount={viewColumnNameCounts.get(column.name) ?? 0}
        viewControlsDisabled={viewControlsDisabled}
        viewControlsDisabledReason={viewControlsDisabledReason}
        filterControlsDisabled={filterControlsDisabled}
        filterControlsDisabledReason={filterControlsDisabledReason}
        projecting={projecting}
        cellMenuOpen={cellMenuOpen}
        cellMenuOpensAbove={cellMenuOpensAbove}
        focusedCell={focusedCell}
        gridClipboard={gridClipboard}
        cellActionMenu={cellActionMenu}
        onApplyCellFilter={onApplyCellFilter}
        onRequestOperationIntent={onRequestOperationIntent}
        onExploreNestedCell={(column, cell, rowNumber) =>
          setNestedExplorer({ sessionId: metadata.sessionId, column, cell, rowNumber })
        }
        onCellFocus={handleCellFocus}
        onCellPointerDown={handleCellPointerDown}
        onCellKeyDown={handleCellKeyDown}
        onSelectColumnId={(columnId) => reportViewState({ ...viewStateRef.current, selectedColumnId: columnId })}
        onSetFocusedCell={setFocusedCell}
      />
    );
  };

  return (
    <div
      className={`dataGrid${hasFloatingDraftDock ? " hasFloatingDraftDock" : ""}${
        fileDropActive ? " fileDropActive" : ""
      }`}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
      onDrop={handleFileDrop}
    >
      {find.open && <FindBar controller={find} schema={metadata.schema} {...(replace ? { replace } : {})} />}
      {page.totalRows === 0 && metadata.schema.length === 0 && (
        <div className="emptyState" role="status">
          <strong>Empty dataset</strong>
          <br />
          <span>This source contains 0 rows × 0 columns.</span>
        </div>
      )}

      {!suppressColumnChangesBanner && <GridColumnChangesBanner diffPresentation={diffPresentation} />}
      {fileDropActive && (
        <div className="fileDropOverlay" role="status" aria-live="polite">
          Drop to append or join rows
        </div>
      )}
      {nestedExplorer && nestedExplorer.sessionId === metadata.sessionId && (
        <NestedCellDrawer
          column={nestedExplorer.column}
          cell={nestedExplorer.cell}
          rowNumber={nestedExplorer.rowNumber}
          onClose={() => setNestedExplorer(undefined)}
          onRequestOperationIntent={
            onRequestOperationIntent === undefined
              ? undefined
              : (intent) => {
                  setNestedExplorer(undefined);
                  onRequestOperationIntent(intent);
                }
          }
        />
      )}

      <div className="dataGridViewport">
        <div className="tableScroller" ref={scrollerRef} data-testid="data-grid-scroller">
          <table
            role="grid"
            className={narrowHeaderStats ? "narrowHeaderStats" : undefined}
            style={{
              width: rowHeaderWidth + totalColumnWidth,
              minWidth: rowHeaderWidth + totalColumnWidth,
              userSelect: "none",
              WebkitUserSelect: "none"
            }}
            aria-busy={busy || projecting}
            aria-label={`Data grid for ${sourceDisplayLabel(metadata.source)}`}
            aria-describedby={gridSelectionInstructionsId}
            aria-multiselectable="true"
            aria-rowcount={page.totalRows === null ? -1 : page.totalRows + 1}
            aria-colcount={metadata.schema.length + 1}
            title={gridSelectionInstructions}
          >
            <colgroup>
              <col style={{ width: rowHeaderWidth }} />
              {pinnedEntries.map(({ column, columnIndex }) => (
                <col key={`pinned:${column.id}`} style={{ width: widths[columnIndex] }} />
              ))}
              {leftSpacerWidth > 0 && <col style={{ width: leftSpacerWidth }} />}
              {scrollableEntries.map(({ column, columnIndex }) => (
                <col key={column.id} style={{ width: widths[columnIndex] }} />
              ))}
              {rightSpacerWidth > 0 && <col style={{ width: rightSpacerWidth }} />}
            </colgroup>
            <thead ref={headerProfilesRef}>
              <tr>
                <th
                  className={`rowHeader${hasRowLabels ? " labeledRowHeader" : ""}`}
                  aria-label={rowAxisHeader ? `${rowAxisHeader} row labels` : hasRowLabels ? "Row label" : "Row number"}
                  style={{ width: rowHeaderWidth, maxWidth: rowHeaderWidth }}
                >
                  {rowAxisHeader ?? (hasRowLabels ? "Row" : "#")}
                  {headerResizeHandle}
                </th>
                {pinnedEntries.map(({ column, columnIndex }) => renderColumnHeader(column, columnIndex, true))}
                {leftSpacerWidth > 0 && <th className="virtualSpacer" aria-hidden="true" />}
                {scrollableEntries.map(({ column, columnIndex }) => renderColumnHeader(column, columnIndex, false))}
                {rightSpacerWidth > 0 && <th className="virtualSpacer" aria-hidden="true" />}
              </tr>
            </thead>
            <tbody>
              {topSpacerHeight > 0 && (
                <tr className="virtualRowSpacer" aria-hidden="true">
                  <td colSpan={renderedColumnCount} style={{ height: topSpacerHeight }} />
                </tr>
              )}
              {visibleRows.map((row) => (
                <tr key={row.id} aria-rowindex={row.rowNumber + 2} style={{ height: gridRowHeight }}>
                  <td
                    className={`rowHeader${hasRowLabels ? " labeledRowHeader" : ""}`}
                    role="rowheader"
                    aria-colindex={1}
                    aria-label={
                      row.rowLabel === undefined
                        ? `Row ${row.rowNumber + 1}`
                        : `Row ${row.rowNumber + 1}, ${rowAxisHeader ?? "label"} ${row.rowLabel}`
                    }
                    title={
                      row.rowLabel === undefined
                        ? `Row ${row.rowNumber + 1}`
                        : `${row.rowLabel} (row ${row.rowNumber + 1})`
                    }
                    style={{ width: rowHeaderWidth, maxWidth: rowHeaderWidth }}
                  >
                    <span className="rowHeaderText">{row.rowLabel ?? row.rowNumber + 1}</span>
                  </td>
                  {pinnedEntries.map(({ column, columnIndex }) => renderDataCell(row, column, columnIndex, true))}
                  {leftSpacerWidth > 0 && <td className="virtualSpacer" aria-hidden="true" />}
                  {scrollableEntries.map(({ column, columnIndex }) => renderDataCell(row, column, columnIndex, false))}
                  {rightSpacerWidth > 0 && <td className="virtualSpacer" aria-hidden="true" />}
                </tr>
              ))}
              {bottomSpacerHeight > 0 && (
                <tr className="virtualRowSpacer" aria-hidden="true">
                  <td colSpan={renderedColumnCount} style={{ height: bottomSpacerHeight }} />
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {floatingOverlay}
      </div>
      <GridStatusBar
        page={page}
        pageSize={pageSize}
        busy={busy}
        hasMoreRows={hasMoreRows}
        addressableRowCount={addressableRowCount}
        goToRowOpen={goToRowOpen}
        onGoToRowOpenChange={setGoToRowOpen}
        onGoToPage={goToPage}
        onGoToRow={goToRow}
        showFindButton={Boolean(onFindCells)}
        onOpenFind={() => find.request("open")}
        gridSelectionInstructionsId={gridSelectionInstructionsId}
        gridSelectionInstructions={gridSelectionInstructions}
        gridClipboard={gridClipboard}
        headerProfileControls={headerProfileControls}
      />
    </div>
  );

  function handleCellFocus(rowNumber: number, columnPosition: number, columnId: string): void {
    const pointerFocusRequest = pointerSelectionFocusRequest.current;
    const preserveClipboardSelection =
      pointerDragIsActive() ||
      (pointerFocusRequest?.row === rowNumber && pointerFocusRequest.column === columnPosition);
    focusRequested.current = false;
    pointerSelectionFocusRequest.current = undefined;
    setFocusedCell({ row: rowNumber, column: columnPosition });
    if (!preserveClipboardSelection) {
      gridClipboard.focusCell({ row: rowNumber, column: columnPosition });
    }
    reportViewState({ ...viewStateRef.current, selectedColumnId: columnId });
  }

  function handleCellPointerDown(
    event: ReactPointerEvent<HTMLTableCellElement>,
    rowNumber: number,
    columnPosition: number,
    columnId: string,
    clipboardMenuSelection: "column" | "range" | undefined
  ): void {
    if (event.button === 2 && clipboardMenuSelection) {
      event.preventDefault();
      return;
    }
    if (event.button !== 0 || gridCellControlTarget(event.target, event.currentTarget)) return;
    dismissCellActionMenu();
    cancelPointerDrag(undefined, false);
    pointerSelectionFocusRequest.current = undefined;
    const start = { row: rowNumber, column: columnPosition };
    const modifierStartsNewSelection = event.ctrlKey || event.metaKey;
    gridClipboard.selectCell(start, event.shiftKey && !modifierStartsNewSelection);
    setFocusedCell(start);
    reportViewState({ ...viewStateRef.current, selectedColumnId: columnId });
    if (event.pointerType === "touch") return;

    beginPointerDrag(event, start, {
      columnCount: displayColumns.length,
      rowCount: logicalRowExtent,
      onMove: (coordinate) => {
        gridClipboard.selectCell(coordinate, true);
        setFocusedCell(coordinate);
        const selectedColumnId = displayColumns[coordinate.column]?.id;
        if (selectedColumnId) {
          reportViewState({ ...viewStateRef.current, selectedColumnId });
        }
      }
    });
  }

  function handleCellKeyDown(
    event: ReactKeyboardEvent<HTMLTableCellElement>,
    rowNumber: number,
    columnPosition: number
  ): void {
    navigateGrid(event, rowNumber, columnPosition, displayColumns.length, logicalRowExtent);
  }

  function navigateGrid(
    event: ReactKeyboardEvent<HTMLTableCellElement>,
    row: number,
    column: number,
    columnCount: number,
    rowCount: number
  ): void {
    let nextRow = row;
    let nextColumn = column;
    const measuredViewportHeight = scrollerRef.current?.clientHeight ?? viewport.height;
    const pageRowCount = Math.max(1, Math.floor(measuredViewportHeight / gridRowHeight));
    if ((event.ctrlKey || event.metaKey) && event.key === "Home") {
      nextRow = 0;
      nextColumn = 0;
    } else if ((event.ctrlKey || event.metaKey) && event.key === "End") {
      nextRow = rowCount - 1;
      nextColumn = columnCount - 1;
    } else if (event.key === "ArrowRight") nextColumn += 1;
    else if (event.key === "ArrowLeft") nextColumn -= 1;
    else if (event.key === "ArrowDown") nextRow += 1;
    else if (event.key === "ArrowUp") nextRow -= 1;
    else if (event.key === "Home") nextColumn = 0;
    else if (event.key === "End") nextColumn = columnCount - 1;
    else if (event.key === "PageDown") nextRow += pageRowCount;
    else if (event.key === "PageUp") nextRow -= pageRowCount;
    else return;
    nextRow = Math.max(0, Math.min(nextRow, rowCount - 1));
    nextColumn = Math.max(0, Math.min(nextColumn, columnCount - 1));
    const block = Math.floor(nextRow / pageSize) * pageSize;
    event.preventDefault();
    if (busy && block !== page.offset) return;
    interruptColumnReveal();
    preserveGridFocusAfterScroll.current = false;
    focusRequested.current = document.hasFocus();
    setFocusedCell({ row: nextRow, column: nextColumn });
    gridClipboard.selectCell({ row: nextRow, column: nextColumn }, event.shiftKey);
    const scroller = scrollerRef.current;
    let firstVisibleRow = viewStateRef.current.viewport.firstVisibleRow;
    if (scroller) {
      firstVisibleRow = Math.max(0, nextRow - Math.floor(pageRowCount / 2));
      const scrollTop = scrollTopForLogicalRow(
        createRowScrollModel(logicalRowExtent, scroller.clientHeight),
        firstVisibleRow
      );
      const scrollLeft =
        nextColumn < pinnedColumnCount
          ? scroller.scrollLeft
          : centeredColumnScrollLeft(
              widths,
              nextColumn,
              scroller.clientWidth,
              rowHeaderWidth,
              defaultColumnWidth,
              pinnedColumnCount
            );
      programmaticViewportTarget.current = {
        firstVisibleRow,
        scrollTop,
        scrollLeft
      };
      scroller.scrollTop = scrollTop;
      scroller.scrollLeft = scrollLeft;
    }
    const currentViewState = viewStateRef.current;
    reportViewState({
      ...currentViewState,
      selectedColumnId: displayColumns[nextColumn]?.id,
      viewport: {
        firstVisibleRow,
        scrollLeft: scroller?.scrollLeft ?? currentViewState.viewport.scrollLeft
      }
    });
    if (block !== page.offset) goToPage(nextRow, true);
  }
}

function selectedColumnPosition(schema: ColumnSchema[], selectedColumnId: string | undefined): number {
  if (!schema.length) return 0;
  const selected = selectedColumnId ? schema.findIndex((column) => column.id === selectedColumnId) : -1;
  return selected >= 0 ? selected : 0;
}
