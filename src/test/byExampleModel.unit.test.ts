import { describe, expect, it } from "vitest";
import type { ColumnSchema, ColumnType } from "../shared/protocol";
import {
  byExampleCellErrorKey,
  byExampleInputMode,
  convertByExampleOutputCell,
  createByExampleRowState,
  createEmptyByExampleRowState,
  defaultByExampleExamples,
  inferByExampleOutputType,
  remapByExampleRowInputs,
  validateByExampleRows,
  type ByExampleRowState
} from "../webviews/operations/byExampleModel";

function column(id: string, name: string, type: ColumnType, position = 0): ColumnSchema {
  return { id, name, position, rawType: type, type, nullable: true };
}

const textColumns = [column("c:0", "city", "string"), column("c:1", "sales", "float", 1)];

describe("byExampleModel", () => {
  it.each([
    ["integer", "number"],
    ["float", "number"],
    ["decimal", "number"],
    ["boolean", "boolean"],
    ["string", "text"],
    ["date", "text"],
    ["datetime", "text"],
    ["duration", "text"],
    ["binary", "text"],
    ["list", "text"],
    ["struct", "text"],
    ["unknown", "text"]
  ] as const)("maps %s inputs to %s cells", (type, mode) => {
    expect(byExampleInputMode(type)).toBe(mode);
  });

  it("uses schema-typed default inputs without guessing the output type", () => {
    expect(defaultByExampleExamples([column("c:0", "city", "string")])).toEqual([
      { inputs: ["DACH-DE-00482"], output: "DE" },
      { inputs: ["NORDICS-SE-01940"], output: "SE" }
    ]);
    expect(defaultByExampleExamples([column("c:0", "quantity", "integer")])).toEqual([
      { inputs: [1], output: "" },
      { inputs: [2], output: "" }
    ]);
    expect(defaultByExampleExamples([column("c:0", "active", "boolean")])).toEqual([
      { inputs: [true], output: "" },
      { inputs: [false], output: "" }
    ]);
  });

  it("infers an output selector type only from saved examples", () => {
    expect(inferByExampleOutputType([{ output: 1 }, { output: null }, { output: 2.5 }])).toBe("number");
    expect(inferByExampleOutputType([{ output: true }, { output: null }])).toBe("boolean");
    expect(inferByExampleOutputType([{ output: "1" }, { output: "2" }])).toBe("text");
    expect(inferByExampleOutputType([{ output: "1" }, { output: 2 }])).toBe("text");
    expect(inferByExampleOutputType([{ output: null }, { output: null }])).toBe("text");
  });

  it("validates strict JSON numbers for typed input and output cells", () => {
    const salesColumn = textColumns[1]!;
    const rows = createByExampleRowState("row-1", [salesColumn], [1], 2, "number");
    const second = createByExampleRowState("row-2", [salesColumn], [2], 3, "number");
    const check = (text: string) =>
      validateByExampleRows(
        [{ ...rows, inputs: [{ text, isNull: false }] }, second],
        [salesColumn],
        "number"
      ).cellErrors.get(byExampleCellErrorKey("row-1", salesColumn.id));
    expect(check("1.5")).toBeUndefined();
    expect(check(" 2 ")).toBeUndefined();
    expect(check("")).toBe("Example 1 input sales: Enter a number or mark it null.");
    expect(check("abc")).toBe("Example 1 input sales: Enter a valid JSON number.");
    expect(check("-0")).toBe("Example 1 input sales: Negative zero is not supported.");
    expect(check("1e400")).toBe("Example 1 input sales: Enter a finite number.");
    expect(check("9007199254740992")).toBe("Example 1 input sales: Use an integer within JavaScript's safe range.");

    const integerRows = [
      createByExampleRowState("row-1", [column("c:0", "count", "integer")], [1], 2, "number"),
      createByExampleRowState("row-2", [column("c:0", "count", "integer")], [2], 3, "number")
    ];
    const integer = validateByExampleRows(integerRows, [column("c:0", "count", "integer")], "number");
    expect(integer.errors).toEqual([]);
    const decimal = validateByExampleRows(
      [{ ...integerRows[0]!, inputs: [{ text: "1.5", isNull: false }] }, integerRows[1]!],
      [column("c:0", "count", "integer")],
      "number"
    );
    expect(decimal.cellErrors.get(byExampleCellErrorKey("row-1", "c:0"))).toBe(
      "Example 1 input count: Enter a whole number."
    );
  });

  it("fills boolean cells through select values and rejects malformed boolean text", () => {
    const booleanColumn = column("c:0", "active", "boolean");
    const rows = [
      createByExampleRowState("row-1", [booleanColumn], [true], true, "boolean"),
      createByExampleRowState("row-2", [booleanColumn], [false], false, "boolean")
    ];
    const valid = validateByExampleRows(rows, [booleanColumn], "boolean");
    expect(valid.errors).toEqual([]);
    expect(valid.examples).toEqual([
      { inputs: [true], output: true },
      { inputs: [false], output: false }
    ]);
    const invalid = validateByExampleRows(
      [{ ...rows[0]!, output: { text: "maybe", isNull: false } }, rows[1]!],
      [booleanColumn],
      "boolean"
    );
    expect(invalid.cellErrors.get(byExampleCellErrorKey("row-1", undefined))).toBe(
      "Example 1 output: Choose true or false, or mark it null."
    );
  });

  it("keeps empty text distinct from null and serializes portable scalars", () => {
    const rows = [
      createByExampleRowState("row-1", textColumns, ["", 1.5], "", "text"),
      createByExampleRowState("row-2", textColumns, [null, 2.5], null, "text")
    ];
    const validation = validateByExampleRows(rows, textColumns, "text");
    expect(validation.errors).toEqual([]);
    expect(validation.examples).toEqual([
      { inputs: ["", 1.5], output: "" },
      { inputs: [null, 2.5], output: null }
    ]);
    expect(validation.serialized).toBe('[{"inputs":["",1.5],"output":""},{"inputs":[null,2.5],"output":null}]');
  });

  it("enforces source-column and row-count bounds", () => {
    const oneRow = [createByExampleRowState("row-1", textColumns, ["a", 1], "A", "text")];
    expect(validateByExampleRows(oneRow, textColumns, "text").errors).toContain("Add at least two examples.");
    const twoRows = [...oneRow, createByExampleRowState("row-2", textColumns, ["b", 2], "B", "text")];
    expect(validateByExampleRows(twoRows, [], "text").errors).toContain("Select at least one source column.");
    const manyRows = Array.from({ length: 65 }, (_, index): ByExampleRowState => ({
      id: `row-${index}`,
      inputs: [
        { text: "a", isNull: false },
        { text: "1", isNull: false }
      ],
      output: { text: "A", isNull: false }
    }));
    expect(validateByExampleRows(manyRows, textColumns, "text").errors).toContain("Use at most 64 examples.");
  });

  it("hydrates saved rows losslessly and converts the output cell when the selector changes", () => {
    const row = createByExampleRowState("row-1", textColumns, ["a", 2], 42, "text");
    expect(row.output).toEqual({ text: "42", isNull: false, originalValue: 42 });
    const validation = validateByExampleRows([row, { ...row, id: "row-2" }], textColumns, "text");
    expect(validation.examples[0]).toEqual({ inputs: ["a", 2], output: 42 });

    expect(convertByExampleOutputCell(row.output, "number")).toEqual({ text: "42", isNull: false });
    expect(convertByExampleOutputCell({ text: "42", isNull: false }, "boolean")).toEqual({
      text: "true",
      isNull: false
    });
    expect(convertByExampleOutputCell({ text: "false", isNull: false }, "boolean")).toEqual({
      text: "false",
      isNull: false
    });
    expect(convertByExampleOutputCell({ text: "", isNull: true }, "boolean")).toEqual({
      text: "true",
      isNull: true
    });

    const unsafe = createByExampleRowState(
      "row-1",
      [column("c:0", "count", "integer")],
      [9007199254740992],
      1,
      "number"
    );
    expect(unsafe.inputs[0]).toEqual({ text: "9007199254740992", isNull: false });
    expect(validateByExampleRows([unsafe, unsafe], [column("c:0", "count", "integer")], "number").errors).toEqual([
      "Example 1 input count: Use an integer within JavaScript's safe range.",
      "Example 2 input count: Use an integer within JavaScript's safe range."
    ]);
  });

  it("remaps input cells by column identity and creates typed empty cells", () => {
    const previous = [column("c:0", "city", "string"), column("c:1", "sales", "float", 1)];
    const next = [column("c:2", "flag", "boolean", 2), column("c:0", "city", "string", 0)];
    const row = createByExampleRowState("row-1", previous, ["Milan", 12.5], "M", "text");
    const remapped = remapByExampleRowInputs(row, previous, next);
    expect(remapped.inputs).toEqual([
      { text: "true", isNull: false },
      { text: "Milan", isNull: false }
    ]);
    expect(remapped.output).toEqual(row.output);

    expect(createEmptyByExampleRowState("row-2", next, "number")).toEqual({
      id: "row-2",
      inputs: [
        { text: "true", isNull: false },
        { text: "", isNull: false }
      ],
      output: { text: "", isNull: false }
    });
    expect(createEmptyByExampleRowState("row-3", next, "boolean").output).toEqual({
      text: "true",
      isNull: false
    });
  });

  it("keeps saved scalar values that do not match the selected input parser", () => {
    const row = createByExampleRowState("row-1", [column("c:0", "city", "string")], [123], "A", "text");
    expect(row.inputs[0]).toEqual({ text: "123", isNull: false, originalValue: 123 });
    const validation = validateByExampleRows([row, { ...row, id: "row-2" }], [column("c:0", "city", "string")], "text");
    expect(validation.errors).toEqual([]);
    expect(validation.examples[0]?.inputs).toEqual([123]);
  });
});
