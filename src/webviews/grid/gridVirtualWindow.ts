import type { ColumnSchema, DataRow, LiveGridPage } from "../../shared/protocol";
import type { GridViewState } from "../../shared/viewState";
import { createRowScrollModel, gridRowHeight, renderedRowSegmentSpacers } from "./rowScrollModel";

const overscanRows = 8;
const overscanColumns = 2;

export interface VisibleColumnRange {
  readonly start: number;
  readonly end: number;
}

export interface GridVirtualViewport {
  readonly firstVisibleRow: number;
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly width: number;
  readonly height: number;
}

interface GridVirtualWindowOptions {
  readonly logicalRowExtent: number;
  readonly page: LiveGridPage;
  readonly pinnedColumnCount?: number;
  readonly rowHeaderWidth: number;
  readonly viewport: GridVirtualViewport;
  readonly widths: readonly number[];
}

export interface GridVirtualWindow {
  readonly bottomSpacerHeight: number;
  readonly leftSpacerWidth: number;
  readonly localRowStart: number;
  readonly pageColumnPositionById: ReadonlyMap<string, number>;
  readonly pinnedColumnCount: number;
  readonly profileColumnRange: VisibleColumnRange;
  readonly renderedColumnCount: number;
  readonly rightSpacerWidth: number;
  readonly scrollableColumnRange: VisibleColumnRange;
  readonly topSpacerHeight: number;
  readonly totalColumnWidth: number;
  readonly visibleColumnRange: VisibleColumnRange;
  readonly visibleRows: readonly DataRow[];
}

export function gridColumnWidths(
  schema: readonly ColumnSchema[],
  columnWidths: GridViewState["columnWidths"],
  defaultColumnWidth: number
): readonly number[] {
  return schema.map((column) => columnWidths.get(column.id) ?? defaultColumnWidth);
}

/** Builds the immutable row and column window rendered by one grid viewport. */
export function createGridVirtualWindow({
  logicalRowExtent,
  page,
  pinnedColumnCount = 0,
  rowHeaderWidth,
  viewport,
  widths
}: GridVirtualWindowOptions): GridVirtualWindow {
  const totalColumnWidth = sum(widths);
  const pinnedCount = Math.max(0, Math.min(widths.length, Math.floor(pinnedColumnCount)));
  const exactVisibleColumnRange = visibleUnpinnedColumnRange(
    widths,
    viewport.scrollLeft,
    viewport.width,
    rowHeaderWidth,
    pinnedCount
  );
  const rawVisibleColumnRange = columnRange(widths, viewport.scrollLeft, viewport.width, rowHeaderWidth);
  const scrollableColumnRange: VisibleColumnRange =
    pinnedCount === 0
      ? rawVisibleColumnRange
      : {
          start: Math.max(pinnedCount, exactVisibleColumnRange.start - overscanColumns),
          end: Math.min(widths.length, exactVisibleColumnRange.end + overscanColumns)
        };
  const visibleColumnRange: VisibleColumnRange =
    pinnedCount === 0 ? rawVisibleColumnRange : { start: 0, end: Math.max(scrollableColumnRange.end, pinnedCount) };
  const pageColumnPositionById = new Map(page.columnIds.map((columnId, position) => [columnId, position]));
  const leftSpacerWidth = sum(widths.slice(pinnedCount, scrollableColumnRange.start));
  const rightSpacerWidth = sum(widths.slice(scrollableColumnRange.end));
  const profileColumnRange = exactVisibleColumnRange;
  const renderedColumnCount =
    1 +
    pinnedCount +
    (scrollableColumnRange.end - scrollableColumnRange.start) +
    Number(leftSpacerWidth > 0) +
    Number(rightSpacerWidth > 0);

  const globalFirstRow = viewport.firstVisibleRow;
  const physicallyAvailableOverscanRows = Math.floor(viewport.scrollTop / gridRowHeight);
  const localRowStart = Math.max(
    0,
    globalFirstRow - page.offset - Math.min(overscanRows, physicallyAvailableOverscanRows)
  );
  const visibleRowCount = Math.ceil(viewport.height / gridRowHeight) + overscanRows * 2;
  const localRowEnd = Math.min(page.rows.length, localRowStart + visibleRowCount);
  const pageIsVisible = pageIntersectsViewport(page.offset, page.rows.length, globalFirstRow, viewport.height);
  const visibleRows = pageIsVisible ? page.rows.slice(localRowStart, localRowEnd) : [];
  const rowSegmentSpacers = renderedRowSegmentSpacers(
    createRowScrollModel(logicalRowExtent, viewport.height),
    viewport.scrollTop,
    globalFirstRow,
    page.offset + localRowStart,
    visibleRows.length
  );

  return {
    bottomSpacerHeight: rowSegmentSpacers.bottom,
    leftSpacerWidth,
    localRowStart,
    pageColumnPositionById,
    pinnedColumnCount: pinnedCount,
    profileColumnRange,
    renderedColumnCount,
    rightSpacerWidth,
    scrollableColumnRange,
    topSpacerHeight: rowSegmentSpacers.top,
    totalColumnWidth,
    visibleColumnRange,
    visibleRows
  };
}

export function requestedGridPageOffset(
  desiredOffset: number,
  currentOffset: number,
  pageSize: number,
  contiguousOnly: boolean
): number {
  if (!contiguousOnly) return desiredOffset;
  return Math.max(0, Math.max(currentOffset - pageSize, Math.min(desiredOffset, currentOffset + pageSize)));
}

export function terminalPageOverlapsViewport(
  pageOffset: number,
  pageRowCount: number,
  totalRows: number,
  firstVisibleRow: number,
  viewportHeight: number
): boolean {
  return (
    pageOffset + pageRowCount === totalRows &&
    firstVisibleRow < pageOffset &&
    pageIntersectsViewport(pageOffset, pageRowCount, firstVisibleRow, viewportHeight)
  );
}

function pageIntersectsViewport(
  pageOffset: number,
  pageRowCount: number,
  firstVisibleRow: number,
  viewportHeight: number
): boolean {
  const visibleRowCount = Math.max(1, Math.ceil(viewportHeight / gridRowHeight));
  return (
    pageRowCount > 0 && pageOffset < firstVisibleRow + visibleRowCount && pageOffset + pageRowCount > firstVisibleRow
  );
}

function visibleUnpinnedColumnRange(
  widths: readonly number[],
  scrollLeft: number,
  viewportWidth: number,
  rowHeaderWidth: number,
  pinnedCount: number
): VisibleColumnRange {
  const pinnedWidth = sum(widths.slice(0, pinnedCount));
  let prefix = pinnedWidth;
  let start = pinnedCount;
  const leftThreshold = scrollLeft + pinnedWidth;
  while (start < widths.length && prefix + widths[start] <= leftThreshold) {
    prefix += widths[start];
    start += 1;
  }
  if (start >= widths.length || viewportWidth <= rowHeaderWidth + pinnedWidth) {
    return { start, end: start };
  }
  const rightThreshold = scrollLeft + viewportWidth - rowHeaderWidth;
  let end = start;
  let endPrefix = prefix;
  while (end < widths.length && endPrefix < rightThreshold) {
    endPrefix += widths[end];
    end += 1;
  }
  return { start, end };
}

function columnRange(
  widths: readonly number[],
  scrollLeft: number,
  viewportWidth: number,
  rowHeaderWidth: number
): VisibleColumnRange {
  let position = 0;
  let start = 0;
  while (start < widths.length && position + widths[start] < Math.max(0, scrollLeft - rowHeaderWidth)) {
    position += widths[start];
    start += 1;
  }
  let end = start;
  let visibleWidth = position;
  while (end < widths.length && visibleWidth < scrollLeft + viewportWidth) {
    visibleWidth += widths[end];
    end += 1;
  }
  return {
    start: Math.max(0, start - overscanColumns),
    end: Math.min(widths.length, end + overscanColumns)
  };
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
