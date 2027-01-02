import { describe, expect, it } from "vitest";
import {
  buildNestedTree,
  expandNestedEntry,
  nestedEntryOperationIntent,
  nestedOperationAvailabilityLabel
} from "../webviews/grid/nestedCellTree";

const structColumn = { id: "c:address", name: "address", type: "struct" as const };
const listColumn = { id: "c:items", name: "items", type: "list" as const };

describe("nested cell tree", () => {
  it("builds struct paths lazily and only offers extraction for top-level scalar fields", () => {
    const raw = {
      city: "Paris",
      geo: { lat: 48.85, tags: ["a", "b"] },
      zip: null
    };
    const entries = buildNestedTree(raw, structColumn);
    expect(entries.map((entry) => entry.path)).toEqual(["city", "geo", "zip"]);
    expect(entries[0]).toMatchObject({
      path: "city",
      label: "city",
      display: '"Paris"',
      container: "scalar",
      hasChildren: false
    });
    expect(entries[1]).toMatchObject({ path: "geo", display: "{2 fields}", container: "object", hasChildren: true });
    const geoChildren = expandNestedEntry(entries[1]!);
    expect(geoChildren.map((entry) => entry.path)).toEqual(["geo.lat", "geo.tags"]);
    expect(expandNestedEntry(geoChildren[1]!).map((entry) => entry.path)).toEqual(["geo.tags[0]", "geo.tags[1]"]);
    expect(nestedEntryOperationIntent(structColumn, entries[0]!)).toEqual({
      action: "open",
      operationKind: "extractStructFields",
      initialParams: {
        column: { id: "c:address", name: "address" },
        fields: [{ field: "city", newColumn: "city" }]
      }
    });
    expect(nestedOperationAvailabilityLabel(structColumn, entries[0]!)).toBe("Extract field city");
    expect(nestedEntryOperationIntent(structColumn, entries[1]!)).toBeUndefined();
    expect(nestedEntryOperationIntent(structColumn, geoChildren[0]!)).toBeUndefined();
    expect(nestedEntryOperationIntent(structColumn, entries[2]!)).toEqual({
      action: "open",
      operationKind: "extractStructFields",
      initialParams: {
        column: { id: "c:address", name: "address" },
        fields: [{ field: "zip", newColumn: "zip" }]
      }
    });
  });

  it("keeps __proto__ fields as safe own entries without polluting object prototypes", () => {
    const raw = JSON.parse('{"__proto__": {"polluted": true}, "name": "safe"}') as Record<string, unknown>;
    const entries = buildNestedTree(raw, structColumn);
    expect(entries.map((entry) => entry.path)).toEqual(["__proto__", "name"]);
    expect(expandNestedEntry(entries[0]!)[0]!.path).toBe("__proto__.polluted");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(nestedEntryOperationIntent(structColumn, entries[1]!)).toMatchObject({
      operationKind: "extractStructFields",
      initialParams: { fields: [{ field: "name", newColumn: "name" }] }
    });
  });

  it("builds list entries for JSON arrays and named R lists while offering list expansion", () => {
    const arrayEntries = buildNestedTree([1, { label: "x" }], listColumn);
    expect(arrayEntries.map((entry) => entry.path)).toEqual(["[0]", "[1]"]);
    expect(expandNestedEntry(arrayEntries[1]!)[0]!.path).toBe("[1].label");
    expect(nestedEntryOperationIntent(listColumn, arrayEntries[0]!)).toEqual({
      action: "open",
      operationKind: "explodeList",
      initialParams: { column: { id: "c:items", name: "items" } }
    });
    expect(nestedOperationAvailabilityLabel(listColumn, arrayEntries[0]!)).toBe("Expand list into rows");

    const namedEntries = buildNestedTree({ names: ["alpha", null], values: [10, 20] }, listColumn);
    expect(namedEntries.map((entry) => entry.label)).toEqual(["alpha", "[1]"]);
    expect(namedEntries.map((entry) => entry.path)).toEqual(["[0]", "[1]"]);
    expect(namedEntries.map((entry) => entry.display)).toEqual(["10", "20"]);
  });

  it("expands deeply nested and wide structures lazily without arbitrary truncation caps", () => {
    let deep: unknown = "leaf";
    for (let index = 0; index < 40; index += 1) deep = { next: deep };
    const entries = buildNestedTree(deep, structColumn);
    expect(entries).toHaveLength(1);
    let current = entries[0]!;
    let depth = 1;
    while (current.hasChildren) {
      const children = expandNestedEntry(current);
      expect(children).toHaveLength(1);
      current = children[0]!;
      depth += 1;
    }
    expect(depth).toBe(40);
    expect(current.display).toBe('"leaf"');

    const wide = Array.from({ length: 700 }, (_, index) => index);
    const wideEntries = buildNestedTree(wide, listColumn);
    expect(wideEntries).toHaveLength(700);
    expect(wideEntries[699]).toMatchObject({ path: "[699]", display: "699" });
  });
});
