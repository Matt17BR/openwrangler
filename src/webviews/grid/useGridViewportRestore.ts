import { useLayoutEffect, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import { arrangeGridColumns } from "../../shared/gridColumns";
import {
  liveGridLogicalRowExtent,
  type ColumnSchema,
  type LiveGridPage,
  type SessionMetadata
} from "../../shared/protocol";
import type { GridViewState } from "../../shared/viewState";
import type { GridCellCoordinate } from "./gridClipboard";
import { createRowScrollModel, scrollTopForLogicalRow } from "./rowScrollModel";
import type { GridProgrammaticViewportTarget } from "./useGridViewportScroll";

export interface GridViewportMetrics {
  measured: boolean;
  firstVisibleRow: number;
  scrollLeft: number;
  scrollTop: number;
  width: number;
  height: number;
}

export interface GridViewportRestoreOptions {
  readonly logicalViewContext: string;
  readonly viewStateRestoreVersion: number;
  readonly metadata: SessionMetadata;
  readonly page: LiveGridPage;
  readonly logicalRowExtent: number;
  readonly scrollQuantizationTolerance: number;
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly viewStateRef: MutableRefObject<GridViewState>;
  readonly restorationRef: MutableRefObject<{
    viewState: GridViewState;
    metadata: SessionMetadata;
    page: LiveGridPage;
    pageSize: number;
  }>;
  readonly previousViewContextRef: MutableRefObject<string>;
  readonly appliedViewStateRestoreVersionRef: MutableRefObject<number | undefined>;
  readonly requestedOffsetRef: MutableRefObject<number>;
  readonly focusRequestedRef: MutableRefObject<boolean | GridCellCoordinate>;
  readonly pointerSelectionFocusRequestRef: MutableRefObject<{ row: number; column: number } | undefined>;
  readonly preserveGridFocusAfterScrollRef: MutableRefObject<boolean>;
  readonly resetGridClipboardSelection: (coordinate: GridCellCoordinate) => void;
  readonly resetGridClipboardSelectionRef: MutableRefObject<(coordinate: GridCellCoordinate) => void>;
  readonly setFocusedCell: Dispatch<SetStateAction<GridCellCoordinate>>;
  readonly setViewport: Dispatch<SetStateAction<GridViewportMetrics>>;
  readonly writeProgrammaticViewport: (scroller: HTMLDivElement, target: GridProgrammaticViewportTarget) => void;
  readonly reportViewState: (next: GridViewState) => void;
  readonly cancelPointerDrag: (pointerId?: number, commit?: boolean) => void;
  readonly cancelColumnResize: () => void;
  readonly dismissCellActionMenu: () => void;
  readonly selectedColumnPosition: (schema: ColumnSchema[], selectedColumnId: string | undefined) => number;
}

function focusedCellAfterReset(
  scroller: HTMLDivElement | null,
  resetCell: GridCellCoordinate
): GridCellCoordinate | false {
  const activeElement = document.activeElement;
  return activeElement instanceof HTMLTableCellElement &&
    activeElement.matches("td[data-grid-row][data-grid-column]") &&
    scroller?.contains(activeElement)
    ? resetCell
    : false;
}

export function useGridViewportRestore(options: GridViewportRestoreOptions): void {
  const {
    logicalViewContext,
    viewStateRestoreVersion,
    metadata,
    page,
    logicalRowExtent,
    scrollQuantizationTolerance,
    scrollerRef,
    viewStateRef,
    restorationRef,
    previousViewContextRef,
    appliedViewStateRestoreVersionRef,
    requestedOffsetRef,
    focusRequestedRef,
    pointerSelectionFocusRequestRef,
    preserveGridFocusAfterScrollRef,
    resetGridClipboardSelection,
    resetGridClipboardSelectionRef,
    setFocusedCell,
    setViewport,
    writeProgrammaticViewport,
    reportViewState,
    cancelPointerDrag,
    cancelColumnResize,
    dismissCellActionMenu,
    selectedColumnPosition
  } = options;

  useLayoutEffect(() => {
    if (previousViewContextRef.current === logicalViewContext) return;
    previousViewContextRef.current = logicalViewContext;
    cancelPointerDrag(undefined, false);
    cancelColumnResize();
    requestedOffsetRef.current = page.offset;
    pointerSelectionFocusRequestRef.current = undefined;
    preserveGridFocusAfterScrollRef.current = false;
    const resetColumns = arrangeGridColumns(
      metadata.schema,
      viewStateRef.current.columnOrder,
      viewStateRef.current.pinnedColumnIds
    );
    const column = selectedColumnPosition(resetColumns, viewStateRef.current.selectedColumnId);
    const selectedColumnId = resetColumns[column]?.id;
    const authoritativeRestorePending = appliedViewStateRestoreVersionRef.current !== viewStateRestoreVersion;
    const firstVisibleRow = authoritativeRestorePending
      ? Math.max(0, Math.min(viewStateRef.current.viewport.firstVisibleRow, Math.max(0, logicalRowExtent - 1)))
      : page.offset;
    const resetCell = {
      row: authoritativeRestorePending ? firstVisibleRow : (page.rows[0]?.rowNumber ?? page.offset),
      column
    };
    const scroller = scrollerRef.current;
    focusRequestedRef.current = focusedCellAfterReset(scroller, resetCell);
    setFocusedCell(resetCell);
    resetGridClipboardSelection(resetCell);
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
    appliedViewStateRestoreVersionRef,
    cancelColumnResize,
    cancelPointerDrag,
    focusRequestedRef,
    logicalRowExtent,
    logicalViewContext,
    metadata.schema,
    page.offset,
    page.rows,
    pointerSelectionFocusRequestRef,
    preserveGridFocusAfterScrollRef,
    previousViewContextRef,
    reportViewState,
    requestedOffsetRef,
    resetGridClipboardSelection,
    scrollQuantizationTolerance,
    scrollerRef,
    selectedColumnPosition,
    setFocusedCell,
    setViewport,
    viewStateRef,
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
    requestedOffsetRef.current = restoration.page.offset;
    pointerSelectionFocusRequestRef.current = undefined;
    preserveGridFocusAfterScrollRef.current = false;
    dismissCellActionMenu();
    cancelPointerDrag(undefined, false);
    cancelColumnResize();
    const resetCell = { row, column };
    focusRequestedRef.current = focusedCellAfterReset(scroller, resetCell);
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
    appliedViewStateRestoreVersionRef.current = viewStateRestoreVersion;
  }, [
    appliedViewStateRestoreVersionRef,
    cancelColumnResize,
    cancelPointerDrag,
    dismissCellActionMenu,
    focusRequestedRef,
    pointerSelectionFocusRequestRef,
    preserveGridFocusAfterScrollRef,
    requestedOffsetRef,
    resetGridClipboardSelectionRef,
    restorationRef,
    scrollQuantizationTolerance,
    scrollerRef,
    selectedColumnPosition,
    setFocusedCell,
    setViewport,
    viewStateRestoreVersion,
    writeProgrammaticViewport
  ]);
}
