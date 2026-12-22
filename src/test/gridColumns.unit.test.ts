import { describe, expect, it } from "vitest";
import type { ColumnSchema } from "../shared/protocol";
import {
  adjacentGridColumnMoveAvailability,
  arrangeGridColumns,
  gridColumnDisplayOrder,
  gridColumnOrderDiffersFromSchema,
  moveGridColumn,
  normalizeGridColumnOrder,
  normalizePinnedColumnIds,
  reconcileGridColumnOrder,
  reconcileGridColumnState,
  reorderGridColumn,
  setGridColumnPinned,
  toggleGridColumnPinned
} from "../shared/gridColumns";

const schema: ColumnSchema[] = [
  { id: "c:a", name: "alpha", position: 0, rawType: "String", type: "string", nullable: false },
  { id: "c:b", name: "beta", position: 1, rawType: "String", type: "string", nullable: false },
  { id: "c:c", name: "gamma", position: 2, rawType: "String", type: "string", nullable: false },
  { id: "c:d", name: "delta", position: 3, rawType: "String", type: "string", nullable: false }
];
const schemaIds = schema.map((column) => column.id);

describe("shared grid column layout", () => {
  it("normalizes saved orders while keeping new columns in schema order", () => {
    expect(normalizeGridColumnOrder(schemaIds, ["c:c", "unknown", "c:a", "c:c"])).toEqual(["c:c", "c:a", "c:b", "c:d"]);
    expect(reconcileGridColumnOrder(schemaIds, ["c:a", "c:b", "c:c", "c:d"])).toBeUndefined();
    expect(reconcileGridColumnOrder(schemaIds, ["c:b", "c:a"])).toEqual(["c:b", "c:a", "c:c", "c:d"]);
    expect(reconcileGridColumnState(schemaIds, ["c:b", "c:a"], ["gone", "c:b"])).toEqual({
      columnOrder: ["c:b", "c:a", "c:c", "c:d"],
      pinnedColumnIds: ["c:b"]
    });
  });

  it("arranges pinned columns first in display order and preserves regular order behind them", () => {
    const arranged = arrangeGridColumns(schema, ["c:d", "c:b", "c:a", "c:c"], ["c:c", "c:a"]);
    expect(arranged.map((column) => column.id)).toEqual(["c:a", "c:c", "c:d", "c:b"]);
    expect(gridColumnDisplayOrder(schemaIds, ["c:d", "c:b"], ["c:c"])).toEqual(["c:c", "c:d", "c:b", "c:a"]);
    expect(gridColumnOrderDiffersFromSchema(schema, ["c:d", "c:b"], ["c:c"])).toBe(true);
    expect(gridColumnOrderDiffersFromSchema(schema, undefined, undefined)).toBe(false);
  });

  it("toggles pin membership within the schema and drops empty or unknown pins", () => {
    expect(normalizePinnedColumnIds(schemaIds, ["c:b", "unknown", "c:b"])).toEqual(["c:b"]);
    expect(toggleGridColumnPinned(schemaIds, undefined, "c:b")).toEqual(["c:b"]);
    expect(toggleGridColumnPinned(schemaIds, ["c:b"], "c:b")).toBeUndefined();
    expect(setGridColumnPinned(schemaIds, ["c:b"], "c:a", true)).toEqual(["c:b", "c:a"]);
    expect(setGridColumnPinned(schemaIds, ["c:b"], "unknown", true)).toEqual(["c:b"]);
  });

  it("moves and reorders columns inside their pinned or regular group", () => {
    expect(moveGridColumn(schemaIds, undefined, undefined, "c:b", -1)).toEqual(["c:b", "c:a", "c:c", "c:d"]);
    expect(moveGridColumn(schemaIds, undefined, undefined, "c:a", -1)).toBeUndefined();
    expect(moveGridColumn(schemaIds, undefined, ["c:a"], "c:a", 1)).toBeUndefined();
    expect(moveGridColumn(schemaIds, undefined, ["c:a"], "c:b", -1)).toBeUndefined();
    expect(adjacentGridColumnMoveAvailability(schemaIds, undefined, ["c:a"], "c:b")).toEqual({
      canMoveLeft: false,
      canMoveRight: true
    });
    expect(reorderGridColumn(schemaIds, undefined, undefined, "c:a", "c:c")).toEqual(["c:b", "c:c", "c:a", "c:d"]);
    expect(reorderGridColumn(schemaIds, undefined, ["c:a"], "c:b", "c:a")).toBeUndefined();
    expect(reorderGridColumn(schemaIds, undefined, undefined, "c:a", "c:a")).toBeUndefined();
  });
});
