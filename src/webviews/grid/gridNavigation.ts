import { centeredColumnScrollLeft } from "./useGridColumnRevealLifecycle";

export interface GridCoordinate {
  readonly row: number;
  readonly column: number;
}

export function computeNextGridCoordinate(
  key: string,
  ctrlOrMeta: boolean,
  row: number,
  column: number,
  columnCount: number,
  rowCount: number,
  pageRowCount: number
): GridCoordinate | undefined {
  let nextRow = row;
  let nextColumn = column;
  if (ctrlOrMeta && key === "Home") {
    nextRow = 0;
    nextColumn = 0;
  } else if (ctrlOrMeta && key === "End") {
    nextRow = rowCount - 1;
    nextColumn = columnCount - 1;
  } else if (key === "ArrowRight") nextColumn += 1;
  else if (key === "ArrowLeft") nextColumn -= 1;
  else if (key === "ArrowDown") nextRow += 1;
  else if (key === "ArrowUp") nextRow -= 1;
  else if (key === "Home") nextColumn = 0;
  else if (key === "End") nextColumn = columnCount - 1;
  else if (key === "PageDown") nextRow += pageRowCount;
  else if (key === "PageUp") nextRow -= pageRowCount;
  else return undefined;

  return {
    row: Math.max(0, Math.min(nextRow, rowCount - 1)),
    column: Math.max(0, Math.min(nextColumn, columnCount - 1))
  };
}

export function revealGridColumnInAppAncestor(
  scroller: HTMLElement | null,
  columnIndex: number,
  focusedRow: number,
  focusPending: boolean
): void {
  const app = scroller?.closest<HTMLElement>(".app");
  const header = scroller?.querySelector<HTMLElement>(`th[data-grid-column="${columnIndex}"]`);
  const cell = scroller?.querySelector<HTMLElement>(
    `td[data-grid-row="${focusedRow}"][data-grid-column="${columnIndex}"]`
  );
  if (!app || !scroller || !header || (!focusPending && (!cell || document.activeElement !== cell))) return;
  const appBounds = app.getBoundingClientRect();
  const scale = app.offsetHeight > 0 ? appBounds.height / app.offsetHeight : 0;
  if (scale <= 0) return;
  const scrollerBounds = scroller.getBoundingClientRect();
  const headerBounds = header.getBoundingClientRect();
  const innerTop = scrollerBounds.top + scroller.clientTop * scale;
  const innerBottom = innerTop + scroller.clientHeight * scale;
  const top = Math.max(innerTop, headerBounds.top);
  const bottom = Math.min(innerBottom, Math.max(headerBounds.bottom, cell?.getBoundingClientRect().bottom ?? 0));
  const appTop = appBounds.top + app.clientTop * scale;
  const outerTop = Math.max(0, appTop);
  const outerBottom = Math.min(document.documentElement.clientHeight, appTop + app.clientHeight * scale);
  const delta =
    top < outerTop ? top - outerTop : bottom > outerBottom ? Math.min(top - outerTop, bottom - outerBottom) : 0;
  // Keep the grid's row/column placement and reveal only its scrollable app ancestor.
  if (bottom > top && delta !== 0) app.scrollTop += delta / scale;
}

export function computeColumnRevealScrollLeft(
  scroller: HTMLElement,
  column: number,
  widths: readonly number[],
  pinnedColumnCount: number,
  rowHeaderWidth: number,
  defaultColumnWidth: number
): number | undefined {
  if (column < pinnedColumnCount) return undefined;
  let pinnedWidth = 0;
  for (let index = 0; index < pinnedColumnCount; index += 1) {
    pinnedWidth += widths[index] ?? defaultColumnWidth;
  }
  let columnStart = rowHeaderWidth;
  for (let index = 0; index < column; index += 1) columnStart += widths[index] ?? defaultColumnWidth;
  const columnEnd = columnStart + (widths[column] ?? defaultColumnWidth);
  if (
    columnStart >= scroller.scrollLeft + rowHeaderWidth + pinnedWidth &&
    columnEnd <= scroller.scrollLeft + scroller.clientWidth
  ) {
    return undefined;
  }
  return centeredColumnScrollLeft(
    widths,
    column,
    scroller.clientWidth,
    rowHeaderWidth,
    defaultColumnWidth,
    pinnedColumnCount
  );
}
