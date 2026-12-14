import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type {
  CellValue,
  ColumnFilter,
  ColumnSchema,
  ColumnSummary,
  DataDiff,
  GridCell,
  GridPage,
  LiveGridPage,
  SessionMetadata
} from "../../shared/protocol";
import { cellMatchesFind } from "../../shared/find";
import { liveGridLogicalRowExtent, liveGridPageHasMore, sourceDisplayLabel } from "../../shared/protocol";
import type { SortDirection, SortRule } from "../../shared/filterModel";
import {
  countViewColumnNames,
  supportsTypedViewComparison,
  viewCellSelectionFilter,
  viewColumnNameUnavailableReason
} from "../../shared/filterModel";
import { setGridColumnWidth, type GridViewState } from "../../shared/viewState";
import {
  createRowScrollModel,
  gridRowHeight,
  logicalRowForScrollTop,
  type RowScrollModel,
  scrollTopForLogicalRow
} from "./rowScrollModel";
import { GridClipboardControls, useGridClipboard } from "./GridClipboardControls";
import { GoToRow } from "./GoToRow";
import { FindBar } from "./FindBar";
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
  requestedGridPageOffset,
  terminalPageOverlapsViewport,
  type VisibleColumnRange
} from "./gridVirtualWindow";
import { createGridDiffPresentation } from "./gridDiffPresentation";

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
  onProfileValueModeChange?(mode: ProfileValueMode): void;
  sortRules?: SortRule[];
  onPage(offset: number): void;
  onSortColumn(column: string, direction: SortDirection): void;
  onClearSortColumn?(column: string): void;
  onApplyCellFilter?(filter: ColumnFilter): void;
  onApplyProfileFilter?(filter: ColumnFilter): void;
  onOpenFilter(column: string): void;
  onGoToColumnHandled?(requestId: number, outcome?: "revealed" | "interrupted"): void;
  onVisibleColumnRangeChange?(range: VisibleColumnRange): void;
  onVisibleSummaryColumnsChange(columnIds: string[]): void;
  onViewStateChange?(state: GridViewState): void;
}

interface ProgrammaticViewportTarget {
  firstVisibleRow: number;
  scrollTop: number;
  scrollLeft: number;
}

interface ScrollInputs {
  busy: boolean;
  contiguousOnly: boolean;
  currentOffset: number;
  currentRowCount: number;
  onPage(offset: number): void;
  pageSize: number;
  reportViewState(state: GridViewState): void;
  totalRows: number;
}

const scrollQuantizationTolerance = 1;
const maximumRenderedCellCharacters = 4_096;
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
  onProfileValueModeChange,
  sortRules = metadata.filterModel.sort,
  onPage,
  onSortColumn,
  onClearSortColumn = () => undefined,
  onApplyCellFilter,
  onApplyProfileFilter,
  onOpenFilter,
  onGoToColumnHandled = () => undefined,
  onVisibleColumnRangeChange = ignoreVisibleColumnRangeChange,
  onVisibleSummaryColumnsChange,
  onViewStateChange = ignoreViewStateChange
}: DataGridProps) {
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
  const diffPresentation = useMemo(
    () => createGridDiffPresentation(diff, page, metadata.schema, beforePage, beforeSchema),
    [beforePage, beforeSchema, diff, metadata.schema, page]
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
    contiguousOnly: metadata.backend === "pyspark",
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
    column: selectedColumnPosition(metadata.schema, viewState.selectedColumnId)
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
    schema: metadata.schema,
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
      contiguousOnly: metadata.backend === "pyspark",
      currentOffset: page.offset,
      currentRowCount: page.rows.length,
      onPage,
      pageSize,
      reportViewState,
      totalRows: logicalRowExtent
    };
  }, [busy, logicalRowExtent, metadata.backend, onPage, page.offset, page.rows.length, pageSize, reportViewState]);

  useLayoutEffect(() => {
    if (previousViewContext.current === logicalViewContext) return;
    previousViewContext.current = logicalViewContext;
    cancelPointerDrag(undefined, false);
    cancelColumnResize();
    requestedOffset.current = page.offset;
    pointerSelectionFocusRequest.current = undefined;
    preserveGridFocusAfterScroll.current = false;
    const column = selectedColumnPosition(metadata.schema, viewStateRef.current.selectedColumnId);
    const selectedColumnId = metadata.schema[column]?.id;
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
    const column = selectedColumnPosition(restoration.metadata.schema, restoration.viewState.selectedColumnId);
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
    () => gridColumnWidths(metadata.schema, viewState.columnWidths, defaultColumnWidth),
    [defaultColumnWidth, metadata.schema, viewState.columnWidths]
  );
  const gridVirtualWindow = useMemo(
    () =>
      createGridVirtualWindow({
        logicalRowExtent,
        page,
        rowHeaderWidth,
        viewport,
        widths
      }),
    [logicalRowExtent, page, rowHeaderWidth, viewport, widths]
  );
  const {
    bottomSpacerHeight,
    leftSpacerWidth,
    localRowStart: localStart,
    pageColumnPositionById,
    profileColumnRange,
    renderedColumnCount,
    rightSpacerWidth,
    topSpacerHeight,
    totalColumnWidth,
    visibleColumnRange,
    visibleRows
  } = gridVirtualWindow;
  const visibleColumns = useMemo(
    () => metadata.schema.slice(visibleColumnRange.start, visibleColumnRange.end),
    [metadata.schema, visibleColumnRange.end, visibleColumnRange.start]
  );
  const profileColumns = useMemo(
    () => (viewport.measured ? metadata.schema.slice(profileColumnRange.start, profileColumnRange.end) : []),
    [metadata.schema, profileColumnRange.end, profileColumnRange.start, viewport.measured]
  );
  const narrowHeaderStats = visibleColumns.some((column) => widths[column.position] <= narrowHeaderStatsColumnWidth);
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
    controls: headerProfileControls,
    headerRef: headerProfilesRef,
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
        const column = metadata.schema.findIndex((candidate) => candidate.id === goToColumnId);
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
    [focusedCell.row, goToColumnId, metadata.schema, onGoToColumnHandled]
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
    projecting,
    requestId: goToColumnRequestId,
    restoreVersion: viewStateRestoreVersion,
    rowHeaderWidth,
    schema: metadata.schema,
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
      contiguousOnly,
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
      const desiredOffset = Math.floor(row / blockSize) * blockSize;
      const offset = requestedGridPageOffset(desiredOffset, currentOffset, blockSize, contiguousOnly);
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
  const rovingColumn = visibleColumns.some((column) => column.position === focusedCell.column)
    ? focusedCell.column
    : visibleColumns[0]?.position;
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
    visibleColumnRangeHandler.current({ start: visibleColumnRange.start, end: visibleColumnRange.end });
  }, [busy, loadedColumnSignature, logicalViewContext, page.offset, visibleColumnRange.end, visibleColumnRange.start]);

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
    const desiredBlock = Math.floor(bounded / pageSize) * pageSize;
    const block = requestedGridPageOffset(desiredBlock, page.offset, pageSize, metadata.backend === "pyspark");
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
    const column = Math.max(0, Math.min(focusedCell.column, metadata.schema.length - 1));
    gridClipboard.selectCell({ row, column }, false);
    setFocusedCell({ row, column });
    goToPage(row, true);
  };

  const pendingFindReveal = useRef<GridCell | undefined>(undefined);
  // Selects a Find match without moving focus from the find bar, scrolling each axis only when the match is hidden.
  const revealFoundCell = (cell: GridCell) => {
    const column = metadata.schema.findIndex((candidate) => candidate.id === cell.columnId);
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
    if (scroller) {
      let columnStart = rowHeaderWidth;
      for (let index = 0; index < column; index += 1) columnStart += widths[index] ?? defaultColumnWidth;
      const columnEnd = columnStart + (widths[column] ?? defaultColumnWidth);
      if (
        columnStart < scroller.scrollLeft + rowHeaderWidth ||
        columnEnd > scroller.scrollLeft + scroller.clientWidth
      ) {
        scroller.scrollLeft = centeredColumnScrollLeft(
          widths,
          column,
          scroller.clientWidth,
          rowHeaderWidth,
          defaultColumnWidth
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
      const columnId = metadata.schema[focusedCell.column]?.id;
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

  return (
    <div className="dataGrid">
      {find.open && <FindBar controller={find} schema={metadata.schema} {...(replace ? { replace } : {})} />}
      {page.totalRows === 0 && metadata.schema.length === 0 && (
        <div className="emptyState" role="status">
          <strong>Empty dataset</strong>
          <br />
          <span>This source contains 0 rows × 0 columns.</span>
        </div>
      )}

      {diffPresentation && (diffPresentation.addedColumns.length > 0 || diffPresentation.removedColumns.length > 0) && (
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
      )}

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
            {leftSpacerWidth > 0 && <col style={{ width: leftSpacerWidth }} />}
            {visibleColumns.map((column) => (
              <col key={column.id} style={{ width: widths[column.position] }} />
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
              </th>
              {leftSpacerWidth > 0 && <th className="virtualSpacer" aria-hidden="true" />}
              {visibleColumns.map((column) => {
                const activeSortIndex = sortRules.findIndex((rule) => rule.column === column.name);
                return (
                  <GridColumnHeader
                    key={column.id}
                    column={column}
                    ariaColumnIndex={column.position + 2}
                    width={widths[column.position]}
                    selected={viewState.selectedColumnId === column.id}
                    clipboardSelected={gridClipboard.isColumnSelected(column.id)}
                    clipboardAction={gridClipboard.columnCopyAction(column)}
                    logicalViewOwner={logicalViewContext}
                    added={diffPresentation?.addedColumnIds.has(column.id) ?? false}
                    headerProfile={(filterAvailable) => renderColumnProfile(column, filterAvailable)}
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
              })}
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
                {leftSpacerWidth > 0 && <td className="virtualSpacer" aria-hidden="true" />}
                {visibleColumns.map((column) => {
                  const localColumnPosition = pageColumnPositionById.get(column.id);
                  const cell = localColumnPosition === undefined ? undefined : row.values[localColumnPosition];
                  const cellUnavailable = localColumnPosition === undefined;
                  const clipboardSelected = gridClipboard.isSelected({
                    row: row.rowNumber,
                    column: column.position
                  });
                  const clipboardMenuSelection = gridClipboard.isColumnSelected(column.id)
                    ? "column"
                    : gridClipboard.isRangeSelected({
                          row: row.rowNumber,
                          column: column.position
                        })
                      ? "range"
                      : undefined;
                  const findCurrent =
                    findHighlight?.current?.row === row.rowNumber && findHighlight.current.columnId === column.id;
                  const findMatch =
                    findCurrent ||
                    (findHighlight !== undefined &&
                      cell !== undefined &&
                      (findHighlight.columnId === undefined || findHighlight.columnId === column.id) &&
                      cellMatchesFind(cell, column.type, findHighlight));
                  const diffCell = diffPresentation?.cell(row.id, column.id);
                  const changedCell = diffCell?.state === "changed";
                  const addedColumn = diffPresentation?.addedColumnIds.has(column.id) ?? false;
                  const displayCell = gridCellPresentation(cell);
                  const renderedCell = boundedGridText(displayCell.text);
                  const accessibleLabel =
                    diffCell?.accessibilityLabel ??
                    (cellUnavailable ? `Loading ${column.name}, row ${row.rowNumber + 1}` : undefined);
                  const columnNameUnavailableReason = viewColumnNameUnavailableReason(
                    column.name,
                    viewColumnNameCounts.get(column.name) ?? 0
                  );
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
                  const cellMenuOpen =
                    cellFilterMenuTarget?.row === row.rowNumber && cellFilterMenuTarget.columnId === column.id;
                  const cellMenuOpensAbove =
                    row.rowNumber >=
                    viewport.firstVisibleRow + Math.max(2, Math.floor(viewport.height / gridRowHeight) - 4);
                  const cellMenuId = `cell-filter-menu-${row.rowNumber}-${column.position}`;
                  const closeCellMenu = (restoreFocus = false) =>
                    cellActionMenu.close(cellFilterMenuTarget, restoreFocus);
                  const openCellMenu = (clipboardSelection?: "column" | "range") => {
                    reportViewState({ ...viewStateRef.current, selectedColumnId: column.id });
                    const target = { row: row.rowNumber, column: column.position };
                    if (!clipboardSelection) {
                      setFocusedCell(target);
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
                    const operation = cellActionMenu.beginOperation(
                      cellFilterMenuTarget,
                      gridClipboard.getSelectionGeneration()
                    );
                    if (!operation || operation.owner.row !== row.rowNumber || operation.owner.columnId !== column.id) {
                      return;
                    }
                    const completed =
                      operation.owner.clipboardSelection === "column"
                        ? await gridClipboard.copyColumn(operation.ownsResult)
                        : await gridClipboard.copy("range", operation.ownsResult);
                    if (completed) cellActionMenu.completeOperation(operation, true);
                  };
                  const filterAction = (action: "include" | "exclude") => {
                    if (cellFilterUnavailableReason || !cell || !onApplyCellFilter) return;
                    closeCellMenu(true);
                    onApplyCellFilter(viewCellSelectionFilter(column, cell, action));
                  };
                  return (
                    <td
                      key={`${row.id}-${column.id}`}
                      data-grid-row={row.rowNumber}
                      data-grid-column={column.position}
                      aria-colindex={column.position + 2}
                      aria-selected={clipboardSelected}
                      aria-label={accessibleLabel ?? displayCell.accessibilityLabel ?? renderedCell ?? ""}
                      data-diff-state={changedCell ? "changed" : addedColumn ? "added" : undefined}
                      data-clipboard-selected={clipboardSelected ? "true" : undefined}
                      data-find-match={findCurrent ? "current" : findMatch ? "match" : undefined}
                      tabIndex={rovingRow === row.rowNumber && rovingColumn === column.position ? 0 : -1}
                      className={[
                        "gridCell",
                        column.type === "integer" || column.type === "float" || column.type === "decimal"
                          ? "numericCell"
                          : "",
                        cell?.isNull || cell?.isNaN ? "missingCell" : "",
                        viewState.selectedColumnId === column.id ? "selectedColumn" : "",
                        clipboardSelected ? "gridClipboardSelected" : "",
                        changedCell ? "diffChangedCell" : "",
                        addedColumn ? "diffAddedColumn" : "",
                        findCurrent ? "findCurrentMatch" : findMatch ? "findMatch" : "",
                        cellMenuOpen ? "cellFilterMenuOpen" : ""
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      title={accessibleLabel ?? displayCell.title ?? renderedCell}
                      onFocus={(event) => {
                        if (event.target !== event.currentTarget) return;
                        const pointerFocusRequest = pointerSelectionFocusRequest.current;
                        const preserveClipboardSelection =
                          pointerDragIsActive() ||
                          (pointerFocusRequest?.row === row.rowNumber &&
                            pointerFocusRequest.column === column.position);
                        focusRequested.current = false;
                        pointerSelectionFocusRequest.current = undefined;
                        setFocusedCell({ row: row.rowNumber, column: column.position });
                        if (!preserveClipboardSelection) {
                          gridClipboard.focusCell({ row: row.rowNumber, column: column.position });
                        }
                        reportViewState({ ...viewStateRef.current, selectedColumnId: column.id });
                      }}
                      onPointerDown={(event) => {
                        if (event.button === 2 && clipboardMenuSelection) {
                          event.preventDefault();
                          return;
                        }
                        if (event.button !== 0 || gridCellControlTarget(event.target, event.currentTarget)) return;
                        dismissCellActionMenu();
                        cancelPointerDrag(undefined, false);
                        pointerSelectionFocusRequest.current = undefined;
                        const start = { row: row.rowNumber, column: column.position };
                        const modifierStartsNewSelection = event.ctrlKey || event.metaKey;
                        gridClipboard.selectCell(start, event.shiftKey && !modifierStartsNewSelection);
                        setFocusedCell(start);
                        reportViewState({ ...viewStateRef.current, selectedColumnId: column.id });
                        if (event.pointerType === "touch") return;

                        beginPointerDrag(event, start, {
                          columnCount: metadata.schema.length,
                          rowCount: logicalRowExtent,
                          onMove: (coordinate) => {
                            gridClipboard.selectCell(coordinate, true);
                            setFocusedCell(coordinate);
                            const selectedColumnId = metadata.schema[coordinate.column]?.id;
                            if (selectedColumnId) {
                              reportViewState({ ...viewStateRef.current, selectedColumnId });
                            }
                          }
                        });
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
                        navigateGrid(event, row.rowNumber, column.position, metadata.schema.length, logicalRowExtent);
                      }}
                    >
                      <span className="gridCellText" title={displayCell.title ?? renderedCell}>
                        {renderedCell}
                      </span>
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
                      {cellMenuOpen && (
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
                            const actions = [
                              ...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")
                            ].filter((button) => !button.disabled);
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
                        </div>
                      )}
                    </td>
                  );
                })}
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
      <div className="gridStatusBar">
        <button
          type="button"
          className="gridNavigationButton"
          aria-label="Previous block"
          disabled={busy || page.offset === 0}
          onClick={() => goToPage(page.offset - pageSize)}
        >
          <span className="codicon codicon-chevron-left" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="gridNavigationButton"
          aria-label="Next block"
          disabled={busy || !hasMoreRows}
          onClick={() => goToPage(page.offset + pageSize)}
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
              if (addressableRowCount > 0) setGoToRowOpen(true);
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
            {onFindCells && (
              <button
                type="button"
                className="gridNavigationButton"
                aria-label="Find"
                aria-keyshortcuts="Control+F"
                title="Find (Ctrl+F)"
                onClick={() => find.request("open")}
              >
                <span className="codicon codicon-search" aria-hidden="true" />
              </button>
            )}
            <GoToRow
              rowCount={addressableRowCount}
              open={goToRowOpen}
              busy={busy}
              onOpenChange={setGoToRowOpen}
              onGoToRow={goToRow}
            />
          </span>
        </span>
        <span id={gridSelectionInstructionsId} className="gridClipboardAnnouncement">
          {gridSelectionInstructions}
        </span>
        <GridClipboardControls controller={gridClipboard} />
        {headerProfileControls}
      </div>
    </div>
  );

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
      const scrollLeft = centeredColumnScrollLeft(
        widths,
        nextColumn,
        scroller.clientWidth,
        rowHeaderWidth,
        defaultColumnWidth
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
      selectedColumnId: metadata.schema[nextColumn]?.id,
      viewport: {
        firstVisibleRow,
        scrollLeft: scroller?.scrollLeft ?? currentViewState.viewport.scrollLeft
      }
    });
    if (block !== page.offset) goToPage(nextRow, true);
  }
}

function boundedGridText(value: string | undefined): string | undefined {
  if (value === undefined || value.length <= maximumRenderedCellCharacters) return value;
  let end = maximumRenderedCellCharacters;
  const finalCodeUnit = value.charCodeAt(end - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

const maximumGridNumberSignificantDigits = 12;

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
  if (cell?.isNull) return action === "include" ? "Keep only null values" : "Exclude null values";
  if (cell?.isNaN) return action === "include" ? "Keep only NaN values" : "Exclude NaN values";
  return action === "include" ? "Keep only this value" : "Exclude this value";
}

function gridCellControlTarget(target: EventTarget, cell: HTMLTableCellElement): boolean {
  if (!(target instanceof Element)) return false;
  const control = target.closest("button, [role='menu'], [role='menuitem']");
  return control !== null && control !== cell;
}

function selectedColumnPosition(schema: ColumnSchema[], selectedColumnId: string | undefined): number {
  if (!schema.length) return 0;
  const selected = selectedColumnId ? schema.findIndex((column) => column.id === selectedColumnId) : -1;
  return selected >= 0 ? selected : 0;
}
