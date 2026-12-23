import { describe, expect, it } from "vitest";
import type { ColumnSchema, DataDiff } from "../shared/protocol";
import type { RFramePageContract } from "../extension/r/rFrameContract";
import type { RTransformStep } from "../extension/r/rKernelTransformBinding";
import {
  copyDiff,
  inspectionDiff,
  isRDatetimeTransformInPlace,
  isRFormatDatetimeInPlace,
  isRMinMaxScaleInPlace,
  isRNumericRoundingInPlace,
  isRRowReductionStep
} from "../extension/r/rKernelMutationDiff";

describe("R kernel mutation diff", () => {
  it("builds exact in-place inspection cells and rejects row substitution", () => {
    const step: RTransformStep = {
      id: "cast",
      kind: "castColumn",
      params: { column: reference(1), dtype: "float" }
    };
    const floatSchema = schema.map((column, index) =>
      index === 1 ? { ...column, rawType: "numeric", type: "float" as const } : column
    );
    const input = pageContract([["alpha", "1"]]);
    const output: RFramePageContract = {
      ...pageContract([["alpha", "2"]]),
      page: {
        ...pageContract([["alpha", "2"]]).page,
        rows: [
          {
            ...pageContract([["alpha", "2"]]).page.rows[0]!,
            values: [
              pageContract([["alpha", "2"]]).page.rows[0]!.values[0]!,
              { kind: "number", raw: "2", display: "2", isNull: false, isNaN: false }
            ]
          }
        ]
      }
    };
    const diff = inspectionDiff(step, schema, floatSchema, input, output, 1, 1);
    expect(diff).toEqual({
      addedRows: 0,
      removedRows: 0,
      addedColumns: [],
      removedColumns: [],
      changedCells: 1,
      cells: [
        {
          rowNumber: 0,
          columnId: "b",
          column: "count",
          before: { kind: "integer", raw: "1", display: "1", isNull: false, isNaN: false },
          after: { kind: "number", raw: 2, display: "2", isNull: false, isNaN: false }
        }
      ],
      truncated: false
    });
    expect(() =>
      inspectionDiff(
        step,
        schema,
        floatSchema,
        input,
        { ...output, page: { ...output.page, rows: [{ ...output.page.rows[0]!, id: "replacement" }] } },
        1,
        1
      )
    ).toThrow("different rows");
  });

  it("identifies row-reduction and in-place numeric/datetime operations", () => {
    expect(
      isRRowReductionStep({
        id: "filter",
        kind: "filterRows",
        params: { filterModel: { filters: [], sort: [] } }
      })
    ).toBe(true);
    expect(
      isRNumericRoundingInPlace({ id: "round", kind: "roundNumber", params: { column: reference(1), decimals: 2 } })
    ).toBe(true);
    expect(
      isRMinMaxScaleInPlace({ id: "scale", kind: "minMaxScale", params: { column: reference(1), newColumn: "scaled" } })
    ).toBe(false);
    expect(
      isRFormatDatetimeInPlace({ id: "date", kind: "formatDatetime", params: { column: reference(0), format: "%Y" } })
    ).toBe(true);
    expect(
      isRDatetimeTransformInPlace({
        id: "part",
        kind: "extractDatetimePart",
        params: { column: reference(0), part: "month" }
      })
    ).toBe(true);
    expect(
      isRDatetimeTransformInPlace({
        id: "truncate",
        kind: "truncateDatetime",
        params: { column: reference(0), part: "month", newColumn: "group" }
      })
    ).toBe(true);
    expect(
      isRDatetimeTransformInPlace({
        id: "add",
        kind: "dateAdd",
        params: { column: reference(0), amount: 1, unit: "day", newColumn: "shifted" }
      })
    ).toBe(false);
    expect(
      isRDatetimeTransformInPlace({
        id: "convert",
        kind: "convertTimezone",
        params: { column: reference(0), timezone: "UTC" }
      })
    ).toBe(true);
  });

  it("does not scan appended datetime toolbox outputs for in-place mutation", () => {
    const step: RTransformStep = {
      id: "part",
      kind: "extractDatetimePart",
      params: { column: reference(0), part: "month", newColumn: "month" }
    };
    const outputSchema = [
      ...schema,
      Object.freeze({
        id: "c:step:part:0",
        name: "month",
        position: 2,
        rawType: "integer",
        type: "integer" as const,
        nullable: true
      })
    ];
    const diff = inspectionDiff(
      step,
      schema,
      outputSchema,
      pageContract([["alpha", "1"]]),
      pageContract([["alpha", "1"]]),
      1,
      1
    );
    expect(diff).toEqual({
      addedRows: 0,
      removedRows: 0,
      addedColumns: ["month"],
      removedColumns: [],
      changedCells: 0,
      cells: [],
      truncated: false
    });
  });

  it("deep-copies diff arrays and cells", () => {
    const source: DataDiff = {
      addedRows: 0,
      removedRows: 0,
      addedColumns: ["new"],
      removedColumns: ["old"],
      changedCells: 1,
      cells: [
        {
          rowNumber: 0,
          columnId: "b",
          column: "count",
          before: { kind: "integer", raw: 1, display: "1", isNull: false, isNaN: false },
          after: { kind: "integer", raw: 2, display: "2", isNull: false, isNaN: false }
        }
      ],
      truncated: false
    };
    const copied = copyDiff(source);
    expect(copied).toEqual(source);
    expect(copied).not.toBe(source);
    expect(copied.addedColumns).not.toBe(source.addedColumns);
    expect(copied.removedColumns).not.toBe(source.removedColumns);
    expect(copied.cells).not.toBe(source.cells);
    expect(copied.cells[0]).not.toBe(source.cells[0]);
    expect(copied.cells[0]?.before).not.toBe(source.cells[0]?.before);
    expect(copied.cells[0]?.after).not.toBe(source.cells[0]?.after);
  });
});

function reference(position: number): { id: string; name: string } {
  const column = schema[position] as ColumnSchema;
  return { id: column.id, name: column.name };
}

function pageContract(values: readonly [string, string][]): RFramePageContract {
  return {
    contractVersion: 7,
    dataframeFlavor: "r.data.frame",
    shape: { rows: values.length, columns: 2 },
    frameSemantics: { classes: ["data.frame"], rowNames: "positional", keyColumnIds: [] },
    schema: [
      { ...schema[0]!, semantics: { kind: "character", storageMode: "character", classes: ["character"] } },
      { ...schema[1]!, semantics: { kind: "integer", storageMode: "integer", classes: ["integer"] } }
    ],
    page: {
      offset: 0,
      limit: values.length || 1,
      totalRows: values.length,
      columnOffset: 0,
      columnLimit: 2,
      columnIds: ["a", "b"],
      rows: values.map(([text, count], rowNumber) => ({
        id: `r:r:${rowNumber}`,
        rowNumber,
        values: [
          { kind: "string", raw: text, display: text, isNull: false, isNaN: false },
          { kind: "integer", raw: count, display: count, isNull: false, isNaN: false }
        ]
      }))
    }
  };
}

const schema = Object.freeze([
  Object.freeze({ id: "a", name: "group", position: 0, rawType: "character", type: "string" as const, nullable: true }),
  Object.freeze({ id: "b", name: "count", position: 1, rawType: "integer", type: "integer" as const, nullable: true })
]);
