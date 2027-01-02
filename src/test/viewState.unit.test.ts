import { describe, expect, it } from "vitest";
import {
  decodeGridViewState,
  encodeGridViewState,
  MAX_GRID_COLUMN_ID_CODE_UNITS,
  setGridColumnWidth
} from "../shared/viewState";
import { decodeWebviewMessage } from "../extension/webviewMessage";

const viewport = { firstVisibleRow: 3, scrollLeft: 17.5 };

describe("grid view state", () => {
  it("round-trips prototype-name and Unicode column IDs through the bounded tuple wire format", () => {
    const state = {
      columnWidths: new Map([
        ["__proto__", 120],
        ["constructor", 180],
        ["toString", 240],
        ["列😀", 320]
      ]),
      selectedColumnId: "列😀",
      viewport
    };

    const serialized = encodeGridViewState(state);

    expect(serialized).toEqual({
      columnWidths: [
        ["__proto__", 120],
        ["constructor", 180],
        ["toString", 240],
        ["列😀", 320]
      ],
      selectedColumnId: "列😀",
      viewport
    });
    const decoded = decodeGridViewState(serialized);
    expect(decoded?.columnWidths).toBeInstanceOf(Map);
    expect([...decoded!.columnWidths]).toEqual([...state.columnWidths]);
    expect(decoded).toMatchObject({ selectedColumnId: "列😀", viewport });
  });

  it("decodes renderer messages into prototype-safe state without accepting object-key aliases", () => {
    const context = { sessionId: "session", sessionRevision: 1, snapshot: undefined };
    const message = decodeWebviewMessage(
      {
        kind: "updateViewState",
        state: { columnWidths: [["__proto__", 160]], selectedColumnId: "__proto__", viewport }
      },
      context
    );

    expect(message?.kind).toBe("updateViewState");
    if (message?.kind === "updateViewState") {
      expect(message.state.columnWidths.get("__proto__")).toBe(160);
      expect(message.state.columnWidths.size).toBe(1);
    }
    expect(
      decodeWebviewMessage(
        { kind: "updateViewState", state: { columnWidths: JSON.parse('{"__proto__":160}') as unknown, viewport } },
        context
      )
    ).toBeUndefined();
  });

  it("rejects malformed and duplicate serialized widths", () => {
    const decode = (columnWidths: unknown, selectedColumnId?: unknown) =>
      decodeGridViewState({
        columnWidths,
        ...(selectedColumnId === undefined ? {} : { selectedColumnId }),
        viewport
      });

    expect(decode({ value: 120 })).toBeUndefined();
    expect(decode([["value"]])).toBeUndefined();
    expect(decode([["value", 120, "extra"]])).toBeUndefined();
    expect(
      decode([
        ["value", 120],
        ["value", 180]
      ])
    ).toBeUndefined();
    expect(decode([["", 120]])).toBeUndefined();
    expect(decode([["value", 79]])).toBeUndefined();
    expect(decode([["value", 641]])).toBeUndefined();
    expect(decode([["value", Number.NaN]])).toBeUndefined();
    expect(decode([], "")).toBeUndefined();
    expect(decode([], "x".repeat(MAX_GRID_COLUMN_ID_CODE_UNITS + 1))).toBeUndefined();
    expect(
      decodeGridViewState({
        columnWidths: [],
        viewport,
        unexpected: true
      })
    ).toBeUndefined();
  });

  it("round-trips wide-table column order, pinned lists, and widths beyond 2,048 columns", () => {
    const wideOrder = Array.from({ length: 2_500 }, (_, index) => `c:${index}`);
    const wideWidths = new Map(wideOrder.map((id) => [id, 140] as const));
    const state = {
      columnWidths: wideWidths,
      columnOrder: wideOrder,
      pinnedColumnIds: ["c:2499", "c:0"],
      viewport
    };
    const serialized = encodeGridViewState(state);
    expect(serialized?.columnOrder).toHaveLength(2_500);
    expect(serialized?.columnWidths).toHaveLength(2_500);
    expect(decodeGridViewState(serialized)).toEqual(state);
    expect(encodeGridViewState({ columnWidths: new Map(), columnOrder: [], viewport })).toEqual({
      columnWidths: [],
      viewport
    });
  });

  it("rejects malformed and duplicate column order and pinned lists", () => {
    const decode = (overrides: Record<string, unknown>) =>
      decodeGridViewState({ columnWidths: [], viewport, ...overrides });
    expect(decode({ columnOrder: "c:0" })).toBeUndefined();
    expect(decode({ columnOrder: ["c:0", "c:0"] })).toBeUndefined();
    expect(decode({ columnOrder: [""] })).toBeUndefined();
    expect(decode({ pinnedColumnIds: [1] })).toBeUndefined();
    expect(decode({ columnOrder: ["x".repeat(MAX_GRID_COLUMN_ID_CODE_UNITS + 1)] })).toBeUndefined();
    expect(
      encodeGridViewState({
        columnWidths: new Map(),
        columnOrder: ["c:0", "c:0"],
        viewport
      })
    ).toBeUndefined();
  });

  it("keeps width updates immutable and exact for prototype-name IDs", () => {
    const original = new Map<string, number>([["ordinary", 100]]);
    const updated = setGridColumnWidth(original, "__proto__", 220);

    expect(original.has("__proto__")).toBe(false);
    expect(updated.get("__proto__")).toBe(220);
    expect(updated.get("ordinary")).toBe(100);
    expect(setGridColumnWidth(updated, "bad", 700)).toBe(updated);
  });
});
