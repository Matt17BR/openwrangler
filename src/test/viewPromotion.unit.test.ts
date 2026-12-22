import { describe, expect, it } from "vitest";
import type { ColumnSchema, FilterModel } from "../shared/protocol";
import {
  buildPromotedFilterStep,
  buildPromotedSortStep,
  clearPromotedViewRule,
  promotedViewHasRule
} from "../webviews/filters/viewPromotion";

const schema: ColumnSchema[] = [
  { id: "c:city", name: "city", position: 0, rawType: "String", type: "string", nullable: false },
  { id: "c:sales", name: "sales", position: 1, rawType: "Float64", type: "float", nullable: true }
];

const model: FilterModel = {
  logic: "or",
  filters: [
    {
      column: "city",
      type: "string",
      valueFilter: { kind: "values", selectedValues: ["Milan"], includeNulls: false, includeNaN: false },
      predicates: []
    },
    { column: "sales", type: "float", predicates: [] }
  ],
  sort: [{ column: "sales", direction: "desc", nulls: "last" }]
};

describe("viewing query promotion", () => {
  it("builds a filterRows step from only active viewing filters", () => {
    expect(buildPromotedFilterStep("promoted-filter", model, schema)).toEqual({
      id: "promoted-filter",
      kind: "filterRows",
      params: {
        filterModel: {
          logic: "or",
          filters: [
            {
              column: { id: "c:city", name: "city" },
              type: "string",
              valueFilter: { kind: "values", selectedValues: ["Milan"], includeNulls: false, includeNaN: false },
              predicates: []
            }
          ],
          sort: []
        }
      }
    });
  });

  it("builds a sortRows step from the active viewing sort order", () => {
    expect(buildPromotedSortStep("promoted-sort", model, schema)).toEqual({
      id: "promoted-sort",
      kind: "sortRows",
      params: {
        rules: [{ column: { id: "c:sales", name: "sales" }, direction: "desc", nulls: "last" }]
      }
    });
  });

  it("rejects promotion when no corresponding active rule exists", () => {
    const empty: FilterModel = { logic: "and", filters: [], sort: [] };
    expect(promotedViewHasRule(empty, "filterRows")).toBe(false);
    expect(promotedViewHasRule(empty, "sortRows")).toBe(false);
    expect(() => buildPromotedFilterStep("filter", empty, schema)).toThrow(
      "Add a viewing filter before promoting it to a cleaning step."
    );
    expect(() => buildPromotedSortStep("sort", empty, schema)).toThrow(
      "Add a viewing sort before promoting it to a cleaning step."
    );
  });

  it("fails closed for missing or ambiguous view column names", () => {
    const missing: FilterModel = {
      filters: [{ column: "missing", type: "string", predicates: [{ kind: "predicate", operator: "isNull" }] }],
      sort: []
    };
    expect(() => buildPromotedFilterStep("filter", missing, schema)).toThrow(
      "Viewing query column “missing” is no longer available in the operation input."
    );
    const duplicates = [schema[0]!, { ...schema[0]!, id: "c:duplicate" }];
    expect(() => buildPromotedFilterStep("filter", model, duplicates)).toThrow(
      "Viewing query column “city” is ambiguous because 2 input columns share that name."
    );
  });

  it("clears only the promoted view rule", () => {
    expect(clearPromotedViewRule(model, "filterRows")).toEqual({
      logic: "or",
      filters: [],
      sort: [{ column: "sales", direction: "desc", nulls: "last" }]
    });
    expect(clearPromotedViewRule(model, "sortRows")).toEqual({
      logic: "or",
      filters: model.filters,
      sort: []
    });
  });
});
