import { describe, expect, it } from "vitest";
import type { ColumnSchema, ColumnSummary, FilterModel } from "../shared/protocol";
import {
  decodeTestRKernelResponseJson as decodeRKernelResponseJson,
  encodeTestRKernelRequest as encodeRKernelRequest,
  R_KERNEL_TRANSPORT_VERSION
} from "./rKernelProtocolTestCompat";
import {
  assertRColumnValuesContract,
  assertRDatasetStatsContract,
  assertRSummaryContract,
  reconcileRViewFilterModel,
  requireRTransformColumn,
  resolveNamedRColumn,
  resolveRTransformFilterModel,
  resolveRTransformSortRules,
  resolveRViewQuery
} from "../extension/r/rKernelViewContract";

describe("R kernel view contract", () => {
  it("drops filters when clock timestamp units or meaning change while preserving sorting and compatible renames", () => {
    const column = { ...schema[0]!, type: "datetime" as const, rawType: "clock_naive_time[ns]" };
    const selection = {
      kind: "typedSelection" as const,
      version: 1 as const,
      columnType: "datetime" as const,
      cell: {
        kind: "datetime" as const,
        raw: "1700000000000000001",
        display: "2023-11-14T22:13:20.000000001",
        isNull: false,
        isNaN: false
      }
    };
    const model: FilterModel = {
      filters: [
        {
          column: column.name,
          type: "datetime",
          predicates: [],
          valueFilter: { kind: "values", selectedValues: [selection], includeNulls: false, includeNaN: false }
        }
      ],
      sort: [{ column: column.name, direction: "asc", nulls: "last" }]
    };
    for (const rawType of ["clock_naive_time[us]", "clock_sys_time[ns]", "POSIXct"]) {
      const changed = { ...column, rawType, name: "renamed" };
      expect(reconcileRViewFilterModel(model, [column], [changed])).toEqual({
        filters: [],
        sort: [{ ...model.sort[0]!, column: "renamed" }]
      });
      expect(reconcileRViewFilterModel(model, [{ ...column, rawType }], [column]).filters).toEqual([]);
    }
    const renamed = { ...column, name: "renamed" };
    expect(reconcileRViewFilterModel(model, [column], [renamed]).filters).toEqual([
      { ...model.filters[0]!, column: "renamed" }
    ]);
  });

  it("binds name-addressed views to immutable stable column identities", () => {
    const view = resolveRViewQuery(
      {
        logic: "or",
        filters: [
          {
            column: "value",
            type: "float",
            predicates: [{ kind: "predicate", operator: "gt", value: 1 }]
          }
        ],
        sort: [{ column: "group", direction: "asc", nulls: "last" }]
      },
      schema
    );

    expect(view).toEqual({
      logic: "or",
      filters: [
        {
          column: { id: "r:c:0", name: "value" },
          type: "float",
          predicates: [{ kind: "predicate", operator: "gt", value: 1 }]
        }
      ],
      sorts: [{ column: { id: "r:c:1", name: "group" }, direction: "asc", nulls: "last" }]
    });
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.filters)).toBe(true);
    expect(Object.isFrozen(view.filters[0]?.predicates)).toBe(true);
    expect(Object.isFrozen(view.sorts)).toBe(true);
  });

  it("fails closed on ambiguous names and declared-type drift", () => {
    const duplicateNames = [schema[0]!, { ...schema[1]!, name: "value" }];
    expect(() => resolveNamedRColumn("value", duplicateNames, "sort")).toThrow("ambiguous");

    const mismatched: FilterModel = {
      filters: [
        {
          column: "value",
          type: "string",
          predicates: [{ kind: "predicate", operator: "contains", value: "1" }]
        }
      ],
      sort: []
    };
    expect(() => resolveRViewQuery(mismatched, schema)).toThrow("declares string");
  });

  it("rejects private, duplicate, and type-incompatible transform references", () => {
    const privateColumn: ColumnSchema = {
      ...schema[0]!,
      id: "private",
      name: "__open_wrangler_internal_row_id_1"
    };
    expect(() =>
      requireRTransformColumn({ id: privateColumn.id, name: privateColumn.name }, [privateColumn], "Sort")
    ).toThrow("reserved private row-identity");

    const value = { id: "r:c:0", name: "value" };
    expect(() =>
      resolveRTransformSortRules(
        [
          { column: value, direction: "asc", nulls: "last" },
          { column: value, direction: "desc", nulls: "first" }
        ],
        schema,
        "Sort rows"
      )
    ).toThrow("repeats the same R column identity");

    expect(() =>
      resolveRTransformFilterModel(
        {
          filters: [
            {
              column: value,
              type: "float",
              predicates: [{ kind: "predicate", operator: "contains", value: "1" }]
            }
          ],
          sort: []
        },
        schema
      )
    ).toThrow("contains predicate is not available");
  });

  it("correlates typed value counts to the requested column and row domain", () => {
    const values = {
      column: "value",
      values: [
        {
          value: "2",
          count: 2,
          selectionValue: {
            kind: "typedSelection" as const,
            version: 1 as const,
            columnType: "float" as const,
            cell: { kind: "number" as const, raw: 2, display: "2", isNull: false, isNaN: false }
          }
        }
      ],
      hasMore: false
    };

    expect(() => assertRColumnValuesContract(session, { id: "r:c:0", name: "value" }, values, 2)).not.toThrow();
    const requestId = "77777777-7777-4777-8777-777777777777";
    const decodeValues = (selectionValue: (typeof values.values)[0]["selectionValue"] | null | undefined) =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId,
          kind: "columnValues",
          sessionId: "11111111-1111-4111-8111-111111111111",
          ...values,
          values: [{ ...values.values[0], selectionValue }]
        }),
        requestId
      );
    expect(() => decodeValues(values.values[0].selectionValue)).not.toThrow();
    for (const selectionValue of [null, undefined]) {
      expect(() => decodeValues(selectionValue)).toThrow("typed selection");
      expect(() =>
        assertRColumnValuesContract(
          session,
          { id: "r:c:0", name: "value" },
          {
            ...values,
            values: [{ ...values.values[0], selectionValue }]
          },
          2
        )
      ).toThrow("typed selections");
    }
    expect(() =>
      assertRColumnValuesContract(
        session,
        { id: "r:c:0", name: "value" },
        { ...values, values: [{ ...values.values[0]!, count: 4 }] },
        2
      )
    ).toThrow("row counts");
    expect(() => assertRColumnValuesContract(session, { id: "r:c:1", name: "group" }, values, 2)).toThrow(
      "wrong column"
    );
  });

  it("bounds Find requests and requires a positive in-range ordinal exactly when cells match", () => {
    const requestId = "88888888-8888-4888-8888-888888888888";
    const value = { id: "r:c:0", name: "value" };
    const payload = {
      sessionId: "11111111-1111-4111-8111-111111111111",
      view: { filters: [], sorts: [] },
      query: "2",
      matchCase: false,
      wholeCell: true,
      direction: "next" as const,
      columns: [value],
      from: { row: 0, column: value },
      includeFrom: true,
      includePosition: false
    };
    const encode = (patch: Record<string, unknown>) =>
      encodeRKernelRequest({
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId,
        kind: "findCells",
        payload: { ...payload, ...patch }
      } as Parameters<typeof encodeRKernelRequest>[0]);
    expect(JSON.parse(encode({})).request).toEqual({ kind: "findCells", ...payload });
    expect(() => encode({ columns: null, from: null })).not.toThrow();
    expect(() => encode({ query: "a\u0000b" })).toThrow("request.payload.query");
    expect(() => encode({ query: "x".repeat(1_025) })).toThrow("request.payload.query");
    expect(() => encode({ direction: "down" })).toThrow("request.payload.direction");
    expect(() => encode({ includeFrom: undefined })).toThrow();
    expect(() => encode({ includePosition: 1 })).toThrow();

    const decode = (fields: Record<string, unknown>) =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId,
          kind: "cellsFound",
          sessionId: payload.sessionId,
          ...fields
        }),
        requestId
      );
    expect(decode({ matchCount: 2, match: { row: 1, column: value, ordinal: 2 } })).toMatchObject({
      kind: "cellsFound",
      matchCount: 2,
      match: { row: 1, column: value, ordinal: 2 }
    });
    expect(decode({ matchCount: 0 })).not.toHaveProperty("match");
    expect(() => decode({ matchCount: 1 })).toThrow("omitted its match");
    expect(() => decode({ matchCount: 2, match: { row: 1, column: value, ordinal: 0 } })).toThrow("positive");
    expect(() => decode({ matchCount: 2, match: { row: 1, column: value, ordinal: 3 } })).toThrow("ordinal");
    expect(() => decode({ matchCount: 2, match: { row: -1, column: value, ordinal: 1 } })).toThrow("row");
    expect(() => decode({ matchCount: 2, match: { row: 1, column: value, ordinal: 1, extra: 1 } })).toThrow();
    expect(decode({ matchCount: 2, match: { row: 1, column: value, ordinal: 1, position: 0 } })).toMatchObject({
      match: { row: 1, position: 0 }
    });
    expect(() => decode({ matchCount: 2, match: { row: 1, column: value, ordinal: 1, position: -1 } })).toThrow(
      "position"
    );
  });

  it("checks summary and dataset-statistics results against one active view", () => {
    const view = resolveRViewQuery({ filters: [], sort: [] }, schema);
    const summary: ColumnSummary = {
      columnId: "r:c:0",
      column: "value",
      type: "float",
      rawType: "double",
      totalCount: 3,
      nullCount: 1,
      nanCount: 0,
      distinctCount: 2,
      topValues: [{ value: "2", count: 2 }]
    };
    const stats = {
      totalRows: 3,
      stats: {
        missingCells: 1,
        missingRows: 1,
        duplicateRows: 0,
        missingValuesByColumn: [
          { column: "value", count: 1 },
          { column: "group", count: 0 }
        ]
      }
    };

    expect(() => assertRSummaryContract(session, [{ id: "r:c:0", name: "value" }], [summary], view)).not.toThrow();
    expect(() => assertRDatasetStatsContract(session, stats, view)).not.toThrow();
    expect(() =>
      assertRDatasetStatsContract(session, { ...stats, stats: { ...stats.stats, duplicateRows: null } }, view)
    ).toThrow("outside the active dataframe shape");
    const nestedSession = {
      ...session,
      schema: schema.map((column, index) =>
        index === 1 ? { ...column, type: "list" as const, rawType: "list" } : column
      )
    };
    expect(() =>
      assertRDatasetStatsContract(nestedSession, { ...stats, stats: { ...stats.stats, duplicateRows: null } }, view)
    ).not.toThrow();
    expect(() => assertRDatasetStatsContract(nestedSession, stats, view)).toThrow("outside the active dataframe shape");
    expect(() =>
      assertRSummaryContract(session, [{ id: "r:c:0", name: "value" }], [{ ...summary, totalCount: 2 }], view)
    ).toThrow("inconsistent filtered views");
    expect(() =>
      assertRDatasetStatsContract(session, { ...stats, stats: { ...stats.stats, missingCells: 2 } }, view)
    ).toThrow("inconsistent missing-value totals");
  });
});

const schema = Object.freeze([
  Object.freeze({
    id: "r:c:0",
    name: "value",
    position: 0,
    rawType: "double",
    type: "float" as const,
    nullable: true
  }),
  Object.freeze({
    id: "r:c:1",
    name: "group",
    position: 1,
    rawType: "character",
    type: "string" as const,
    nullable: false
  })
]);

const session = Object.freeze({ schema, rows: 3 });
