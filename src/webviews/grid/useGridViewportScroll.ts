import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { GridViewState } from "../../shared/viewState";
import type { GridCellCoordinate } from "./gridClipboard";
import { terminalPageOverlapsViewport } from "./gridVirtualWindow";
import {
  createRowScrollModel,
  gridRowHeight,
  logicalRowForScrollTop,
  scrollTopForLogicalRow,
  type RowScrollModel
} from "./rowScrollModel";

export interface GridProgrammaticViewportTarget {
  firstVisibleRow: number;
  scrollTop: number;
  scrollLeft: number;
}

export interface GridViewportMetrics {
  measured: boolean;
  firstVisibleRow: number;
  scrollLeft: number;
  scrollTop: number;
  width: number;
  height: number;
}

export interface GridScrollInputs {
  busy: boolean;
  currentOffset: number;
  currentRowCount: number;
  onPage(offset: number): void;
  pageSize: number;
  reportViewState(state: GridViewState): void;
  totalRows: number;
}

export const SCROLL_QUANTIZATION_TOLERANCE = 1;

export interface UseGridViewportScrollOptions {
  readonly scrollerRef: MutableRefObject<HTMLDivElement | null>;
  readonly scrollInputsRef: MutableRefObject<GridScrollInputs>;
  readonly viewStateRef: MutableRefObject<GridViewState>;
  readonly programmaticViewportTargetRef: MutableRefObject<GridProgrammaticViewportTarget | undefined>;
  readonly programmaticViewportWriteInProgressRef: MutableRefObject<boolean>;
  readonly programmaticViewportRetryAvailableRef: MutableRefObject<boolean>;
  readonly viewportUpdatesSuspendedRef: MutableRefObject<boolean>;
  readonly preserveGridFocusAfterScrollRef: MutableRefObject<boolean>;
  readonly focusRequestedRef: MutableRefObject<boolean | GridCellCoordinate>;
  readonly requestedOffsetRef: MutableRefObject<number | undefined>;
  readonly pointerSelectionFocusRequestRef: MutableRefObject<GridCellCoordinate | undefined>;
  readonly busy: boolean;
  readonly logicalRowExtent: number;
  readonly pageSize: number;
  readonly viewStateRestoreVersion: number;
  readonly columnRevealIsPending: () => boolean;
  readonly interruptColumnReveal: () => void;
  readonly continuePointerDragToRow: (row: number) => GridCellCoordinate | undefined;
  readonly selectGridClipboardCell: (coordinate: GridCellCoordinate, extend: boolean) => void;
  readonly setFocusedCell: Dispatch<SetStateAction<GridCellCoordinate>>;
  readonly setViewport: Dispatch<SetStateAction<GridViewportMetrics>>;
  readonly writeProgrammaticViewport: (scroller: HTMLDivElement, target: GridProgrammaticViewportTarget) => void;
}

export function useGridViewportScroll({
  scrollerRef,
  scrollInputsRef,
  viewStateRef,
  programmaticViewportTargetRef,
  programmaticViewportWriteInProgressRef,
  programmaticViewportRetryAvailableRef,
  viewportUpdatesSuspendedRef,
  preserveGridFocusAfterScrollRef,
  focusRequestedRef,
  requestedOffsetRef,
  pointerSelectionFocusRequestRef,
  busy,
  logicalRowExtent,
  pageSize,
  viewStateRestoreVersion,
  columnRevealIsPending,
  interruptColumnReveal,
  continuePointerDragToRow,
  selectGridClipboardCell,
  setFocusedCell,
  setViewport,
  writeProgrammaticViewport
}: UseGridViewportScrollOptions): { readonly updateViewportFromScroller: () => void } {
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
    const target = programmaticViewportTargetRef.current;
    if (viewportUpdatesSuspendedRef.current) {
      const firstVisibleRow = Math.max(
        0,
        Math.min(target?.firstVisibleRow ?? viewStateRef.current.viewport.firstVisibleRow, Math.max(0, totalRows - 1))
      );
      const scrollTop = scrollTopForLogicalRow(createRowScrollModel(totalRows, scroller.clientHeight), firstVisibleRow);
      const scrollLeft = target?.scrollLeft ?? viewStateRef.current.viewport.scrollLeft;
      programmaticViewportTargetRef.current = { firstVisibleRow, scrollTop, scrollLeft };
      scroller.scrollTop = scrollTop;
      scroller.scrollLeft = scrollLeft;
      setViewport((current) => {
        const next = {
          measured: Math.abs(scroller.scrollLeft - scrollLeft) <= SCROLL_QUANTIZATION_TOLERANCE,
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
    preserveGridFocusAfterScrollRef.current = !focusRequestedRef.current && gridOwnsFocus;
    const requestBlockForRow = (row: number): void => {
      if (terminalPageOverlapsViewport(currentOffset, currentRowCount, totalRows, row, scroller.clientHeight)) {
        return;
      }
      const offset = Math.floor(row / blockSize) * blockSize;
      if (scrollBusy || offset === requestedOffsetRef.current || offset >= totalRows) return;
      requestedOffsetRef.current = offset;
      preserveGridFocusAfterScrollRef.current = false;
      focusRequestedRef.current = gridOwnsFocus;
      const nextFocus = gridOwnsFocus ? continuePointerDragToRow(row) : undefined;
      if (nextFocus) {
        pointerSelectionFocusRequestRef.current = nextFocus;
        selectGridClipboardCell(nextFocus, true);
        setFocusedCell(nextFocus);
      } else {
        pointerSelectionFocusRequestRef.current = undefined;
        setFocusedCell((current) => ({ row, column: current.column }));
      }
      requestPage(offset);
    };
    let targetStillQuantized =
      target !== undefined &&
      Math.abs(scroller.scrollTop - target.scrollTop) <= SCROLL_QUANTIZATION_TOLERANCE &&
      Math.abs(scroller.scrollLeft - target.scrollLeft) <= SCROLL_QUANTIZATION_TOLERANCE;
    const verticalTargetTemporarilyUnavailable =
      target !== undefined &&
      target.scrollTop > 0 &&
      Math.abs(scroller.scrollTop - target.scrollTop) > SCROLL_QUANTIZATION_TOLERANCE &&
      (!scroller.isConnected || scroller.clientHeight <= 0 || scroller.scrollHeight <= scroller.clientHeight);
    const horizontalTargetTemporarilyUnavailable =
      target !== undefined &&
      target.scrollLeft > 0 &&
      Math.abs(scroller.scrollLeft - target.scrollLeft) > SCROLL_QUANTIZATION_TOLERANCE &&
      (!scroller.isConnected || scroller.clientWidth <= 0 || scroller.scrollWidth <= scroller.clientWidth);
    const targetFitsCurrentGeometry =
      target !== undefined &&
      target.scrollTop <= Math.max(0, scroller.scrollHeight - scroller.clientHeight) + SCROLL_QUANTIZATION_TOLERANCE &&
      target.scrollLeft <= Math.max(0, scroller.scrollWidth - scroller.clientWidth) + SCROLL_QUANTIZATION_TOLERANCE;
    let restorationRetried = false;
    if (
      target &&
      !targetStillQuantized &&
      (target.firstVisibleRow > 0 || target.scrollLeft > 0) &&
      programmaticViewportRetryAvailableRef.current &&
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
      programmaticViewportRetryAvailableRef.current = false;
      writeProgrammaticViewport(scroller, target);
      programmaticViewportRetryAvailableRef.current = false;
      targetStillQuantized =
        Math.abs(scroller.scrollTop - target.scrollTop) <= SCROLL_QUANTIZATION_TOLERANCE &&
        Math.abs(scroller.scrollLeft - target.scrollLeft) <= SCROLL_QUANTIZATION_TOLERANCE;
    }
    if (
      target &&
      !targetStillQuantized &&
      (programmaticViewportWriteInProgressRef.current ||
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
    if (target && !targetStillQuantized) programmaticViewportTargetRef.current = undefined;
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
    focusRequestedRef,
    pointerSelectionFocusRequestRef,
    preserveGridFocusAfterScrollRef,
    programmaticViewportRetryAvailableRef,
    programmaticViewportTargetRef,
    programmaticViewportWriteInProgressRef,
    requestedOffsetRef,
    scrollInputsRef,
    scrollerRef,
    selectGridClipboardCell,
    setFocusedCell,
    setViewport,
    viewStateRef,
    viewportUpdatesSuspendedRef,
    writeProgrammaticViewport
  ]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const update = () => updateViewportFromScroller();
    const suspendViewportUpdates = () => {
      viewportUpdatesSuspendedRef.current = true;
      const firstVisibleRow =
        programmaticViewportTargetRef.current?.firstVisibleRow ?? viewStateRef.current.viewport.firstVisibleRow;
      const scrollTop = scrollTopForLogicalRow(
        createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight),
        firstVisibleRow
      );
      const scrollLeft = programmaticViewportTargetRef.current?.scrollLeft ?? viewStateRef.current.viewport.scrollLeft;
      programmaticViewportTargetRef.current = { firstVisibleRow, scrollTop, scrollLeft };
    };
    const resumeViewportUpdates = () => {
      if (!viewportUpdatesSuspendedRef.current) return;
      const target = programmaticViewportTargetRef.current;
      if (target) {
        const scrollTop = scrollTopForLogicalRow(
          createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight),
          target.firstVisibleRow
        );
        programmaticViewportTargetRef.current = { ...target, scrollTop };
        scroller.scrollTop = scrollTop;
        scroller.scrollLeft = target.scrollLeft;
      }
      viewportUpdatesSuspendedRef.current = false;
      update();
    };
    const rebaseAfterResize = () => {
      const logicalRow =
        programmaticViewportTargetRef.current?.firstVisibleRow ?? viewStateRef.current.viewport.firstVisibleRow;
      const scrollTop = scrollTopForLogicalRow(
        createRowScrollModel(scrollInputsRef.current.totalRows, scroller.clientHeight),
        logicalRow
      );
      programmaticViewportTargetRef.current = {
        firstVisibleRow: logicalRow,
        scrollTop,
        scrollLeft: viewportUpdatesSuspendedRef.current
          ? (programmaticViewportTargetRef.current?.scrollLeft ?? viewStateRef.current.viewport.scrollLeft)
          : scroller.scrollLeft
      };
      scroller.scrollTop = scrollTop;
      update();
    };
    // A compressed canvas scales native scroll distances by its compression
    // ratio, so native wheel and key scrolling would skip rows.
    const moveCompressedViewport = (model: RowScrollModel, rows: number): void => {
      const target = programmaticViewportTargetRef.current;
      const current =
        target && Math.abs(scroller.scrollTop - target.scrollTop) <= SCROLL_QUANTIZATION_TOLERANCE
          ? target.firstVisibleRow
          : logicalRowForScrollTop(model, scroller.scrollTop);
      interruptColumnReveal();
      const firstVisibleRow = Math.max(0, Math.min(current + rows, Math.max(0, model.totalRows - 1)));
      const scrollTop = scrollTopForLogicalRow(model, firstVisibleRow);
      programmaticViewportTargetRef.current = { firstVisibleRow, scrollTop, scrollLeft: scroller.scrollLeft };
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
  }, [
    interruptColumnReveal,
    programmaticViewportTargetRef,
    scrollInputsRef,
    scrollerRef,
    updateViewportFromScroller,
    viewStateRef,
    viewportUpdatesSuspendedRef
  ]);

  useEffect(() => {
    updateViewportFromScroller();
  }, [busy, logicalRowExtent, pageSize, updateViewportFromScroller, viewStateRestoreVersion]);

  return { updateViewportFromScroller };
}
