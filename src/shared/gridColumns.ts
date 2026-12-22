import type { ColumnSchema } from "./protocol";

/** Returns every known schema ID once, preserving the saved order and appending new columns in schema order. */
export function normalizeGridColumnOrder(schemaIds: readonly string[], columnOrder?: readonly string[]): string[] {
  const known = new Set(schemaIds);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of columnOrder ?? []) {
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  for (const id of schemaIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

/** Keeps only pinned columns that exist in the current schema. */
export function normalizePinnedColumnIds(
  schemaIds: readonly string[],
  pinnedColumnIds?: readonly string[]
): string[] | undefined {
  const known = new Set(schemaIds);
  const seen = new Set<string>();
  const pinned: string[] = [];
  for (const id of pinnedColumnIds ?? []) {
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    pinned.push(id);
  }
  return pinned.length > 0 ? pinned : undefined;
}

/** Omits a custom order once it matches the schema order again. */
export function reconcileGridColumnOrder(
  schemaIds: readonly string[],
  columnOrder?: readonly string[]
): string[] | undefined {
  if (columnOrder === undefined) return undefined;
  const normalized = normalizeGridColumnOrder(schemaIds, columnOrder);
  return normalized.length === schemaIds.length && normalized.every((id, index) => id === schemaIds[index])
    ? undefined
    : normalized;
}

export function reconcileGridColumnState(
  schemaIds: readonly string[],
  columnOrder?: readonly string[],
  pinnedColumnIds?: readonly string[]
): { columnOrder?: string[]; pinnedColumnIds?: string[] } {
  const order = reconcileGridColumnOrder(schemaIds, columnOrder);
  const pinned = normalizePinnedColumnIds(schemaIds, pinnedColumnIds);
  return {
    ...(order === undefined ? {} : { columnOrder: order }),
    ...(pinned === undefined ? {} : { pinnedColumnIds: pinned })
  };
}

/** Pinned columns form a sticky leading group, followed by the remaining columns in display order. */
export function arrangeGridColumns<T extends ColumnSchema>(
  schema: readonly T[],
  columnOrder?: readonly string[],
  pinnedColumnIds?: readonly string[]
): T[] {
  if (schema.length === 0) return [];
  const byId = new Map(schema.map((column) => [column.id, column]));
  const order = normalizeGridColumnOrder(
    schema.map((column) => column.id),
    columnOrder
  );
  const pinned = new Set(
    normalizePinnedColumnIds(
      schema.map((column) => column.id),
      pinnedColumnIds
    ) ?? []
  );
  const pinnedColumns: T[] = [];
  const regularColumns: T[] = [];
  for (const id of order) {
    const column = byId.get(id);
    if (!column) continue;
    (pinned.has(id) ? pinnedColumns : regularColumns).push(column);
  }
  return [...pinnedColumns, ...regularColumns];
}

export function gridColumnDisplayOrder(
  schemaIds: readonly string[],
  columnOrder?: readonly string[],
  pinnedColumnIds?: readonly string[]
): string[] {
  const pinned = new Set(normalizePinnedColumnIds(schemaIds, pinnedColumnIds) ?? []);
  const order = normalizeGridColumnOrder(schemaIds, columnOrder);
  return [...order.filter((id) => pinned.has(id)), ...order.filter((id) => !pinned.has(id))];
}

export function gridColumnOrderDiffersFromSchema(
  schema: readonly Pick<ColumnSchema, "id">[],
  columnOrder?: readonly string[],
  pinnedColumnIds?: readonly string[]
): boolean {
  const display = gridColumnDisplayOrder(
    schema.map((column) => column.id),
    columnOrder,
    pinnedColumnIds
  );
  return display.length !== schema.length || display.some((id, index) => id !== schema[index]?.id);
}

export function setGridColumnPinned(
  schemaIds: readonly string[],
  pinnedColumnIds: readonly string[] | undefined,
  columnId: string,
  pinned: boolean
): string[] | undefined {
  if (!schemaIds.includes(columnId)) return normalizePinnedColumnIds(schemaIds, pinnedColumnIds);
  const current = normalizePinnedColumnIds(schemaIds, pinnedColumnIds) ?? [];
  const next = pinned
    ? current.includes(columnId)
      ? current
      : [...current, columnId]
    : current.filter((id) => id !== columnId);
  return normalizePinnedColumnIds(schemaIds, next);
}

export function toggleGridColumnPinned(
  schemaIds: readonly string[],
  pinnedColumnIds: readonly string[] | undefined,
  columnId: string
): string[] | undefined {
  const current = normalizePinnedColumnIds(schemaIds, pinnedColumnIds) ?? [];
  return setGridColumnPinned(schemaIds, current, columnId, !current.includes(columnId));
}

function moveDisplayColumn(
  schemaIds: readonly string[],
  columnOrder: readonly string[] | undefined,
  pinnedColumnIds: readonly string[] | undefined,
  columnId: string,
  target: (display: string[], pinned: Set<string>) => number | undefined
): string[] | undefined {
  const display = gridColumnDisplayOrder(schemaIds, columnOrder, pinnedColumnIds);
  const from = display.indexOf(columnId);
  if (from < 0) return undefined;
  const pinned = new Set(normalizePinnedColumnIds(schemaIds, pinnedColumnIds) ?? []);
  const to = target(display, pinned);
  if (to === undefined || to === from || to < 0 || to >= display.length) return undefined;
  if (pinned.has(display[from]) !== pinned.has(display[to])) return undefined;
  const next = [...display];
  const [moved] = next.splice(from, 1);
  if (moved === undefined) return undefined;
  next.splice(to, 0, moved);
  return next;
}

export function moveGridColumn(
  schemaIds: readonly string[],
  columnOrder: readonly string[] | undefined,
  pinnedColumnIds: readonly string[] | undefined,
  columnId: string,
  delta: -1 | 1
): string[] | undefined {
  return moveDisplayColumn(schemaIds, columnOrder, pinnedColumnIds, columnId, (display, pinned) => {
    const from = display.indexOf(columnId);
    const targetIndex = from + delta;
    if (targetIndex < 0 || targetIndex >= display.length) return undefined;
    const fromId = display[from];
    const targetId = display[targetIndex];
    if (fromId === undefined || targetId === undefined) return undefined;
    if (pinned.has(fromId) !== pinned.has(targetId)) return undefined;
    return targetIndex;
  });
}

export function reorderGridColumn(
  schemaIds: readonly string[],
  columnOrder: readonly string[] | undefined,
  pinnedColumnIds: readonly string[] | undefined,
  columnId: string,
  targetColumnId: string
): string[] | undefined {
  if (columnId === targetColumnId) return undefined;
  return moveDisplayColumn(schemaIds, columnOrder, pinnedColumnIds, columnId, (display, pinned) => {
    const targetIndex = display.indexOf(targetColumnId);
    if (targetIndex < 0) return undefined;
    const fromId = columnId;
    const targetId = display[targetIndex];
    if (fromId === undefined || targetId === undefined) return undefined;
    if (pinned.has(fromId) !== pinned.has(targetId)) return undefined;
    return targetIndex;
  });
}

export function adjacentGridColumnMoveAvailability(
  schemaIds: readonly string[],
  columnOrder: readonly string[] | undefined,
  pinnedColumnIds: readonly string[] | undefined,
  columnId: string
): { canMoveLeft: boolean; canMoveRight: boolean } {
  return {
    canMoveLeft: moveGridColumn(schemaIds, columnOrder, pinnedColumnIds, columnId, -1) !== undefined,
    canMoveRight: moveGridColumn(schemaIds, columnOrder, pinnedColumnIds, columnId, 1) !== undefined
  };
}
