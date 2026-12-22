import { describe, expect, it } from "vitest";
import type { CellValue, ColumnSchema, GridPage } from "../shared/protocol";
import {
  buildFormattedGridClipboard,
  formattedClipboardCopyAnnouncement,
  formattedGridClipboardCopyReason,
  gridClipboardFormatLabel,
  maximumFormattedClipboardCells,
  maximumFormattedClipboardColumns,
  maximumFormattedClipboardRows
} from "../webviews/grid/gridClipboardFormats";

const schema: ColumnSchema[] = [
  { id: "c:0", name: "city", position: 0, rawType: "String", type: "string", nullable: false },
  { id: "c:1", name: "sales", position: 1, rawType: "Float64", type: "float", nullable: true },
  { id: "c:2", name: "active", position: 2, rawType: "Boolean", type: "boolean", nullable: false },
  { id: "c:3", name: "note", position: 3, rawType: "String", type: "string", nullable: true }
];

const page: GridPage = {
  offset: 0,
  limit: 2,
  totalRows: 2,
  columnIds: ["c:0", "c:1", "c:2", "c:3"],
  rows: [
    {
      id: "r:0",
      rowNumber: 0,
      values: [
        textCell("=SUM(A1:A2)"),
        { kind: "number", raw: 10.5, display: "10.5", isNull: false, isNaN: false },
        { kind: "boolean", raw: true, display: "true", isNull: false, isNaN: false },
        textCell("a | b\nnext")
      ]
    },
    {
      id: "r:1",
      rowNumber: 1,
      values: [
        textCell("Paris"),
        { kind: "null", raw: null, display: "", isNull: true, isNaN: false },
        { kind: "boolean", raw: false, display: "false", isNull: false, isNaN: false },
        { kind: "null", raw: null, display: "", isNull: true, isNaN: false }
      ]
    }
  ]
};

const selection = {
  contextId: "view-a",
  anchor: { row: 0, column: 0 },
  focus: { row: 1, column: 3 }
};

describe("formatted grid clipboard output", () => {
  const base = { selection, contextId: "view-a", schema, page };

  it("formats a selected rectangle as a Markdown table", () => {
    const result = buildFormattedGridClipboard({ ...base, format: "markdown" });
    expect(result).toEqual({
      ok: true,
      payload: {
        format: "markdown",
        text: [
          "| city | sales | active | note |",
          "| --- | --- | --- | --- |",
          "| =SUM(A1:A2) | 10.5 | true | a \\| b<br>next |",
          "| Paris |  | false |  |"
        ].join("\n"),
        rowCount: 2,
        columnCount: 4,
        totalRowCount: 2,
        totalColumnCount: 4,
        truncated: false
      }
    });
  });

  it("formats typed values as a JSON array of objects", () => {
    const result = buildFormattedGridClipboard({ ...base, format: "json" });
    expect(result).toEqual({
      ok: true,
      payload: {
        format: "json",
        text: [
          "[",
          "  {",
          '    "city": "=SUM(A1:A2)",',
          '    "sales": 10.5,',
          '    "active": true,',
          '    "note": "a | b\\nnext"',
          "  },",
          "  {",
          '    "city": "Paris",',
          '    "sales": null,',
          '    "active": false,',
          '    "note": null',
          "  }",
          "]"
        ].join("\n"),
        rowCount: 2,
        columnCount: 4,
        totalRowCount: 2,
        totalColumnCount: 4,
        truncated: false
      }
    });
  });

  it("formats CSV with quoting and spreadsheet formula neutralization", () => {
    expect(buildFormattedGridClipboard({ ...base, format: "csv" })).toMatchObject({
      ok: true,
      payload: {
        format: "csv",
        text: ["city,sales,active,note", '\'=SUM(A1:A2),10.5,true,"a | b\nnext"', "Paris,,false,"].join("\n"),
        rowCount: 2,
        columnCount: 4,
        truncated: false
      }
    });
  });

  it("formats an R tribble with typed missing values and escaped strings", () => {
    expect(buildFormattedGridClipboard({ ...base, format: "rTribble" })).toMatchObject({
      ok: true,
      payload: {
        format: "rTribble",
        text: [
          "tribble(",
          "  ~city, ~sales, ~active, ~note,",
          '  "=SUM(A1:A2)", 10.5, TRUE, "a | b\\nnext",',
          '  "Paris", NA_real_, FALSE, NA_character_',
          ")"
        ].join("\n"),
        rowCount: 2,
        columnCount: 4,
        truncated: false
      }
    });
  });

  it("formats a Python dict of column lists with Python literals", () => {
    expect(buildFormattedGridClipboard({ ...base, format: "pythonDict" })).toMatchObject({
      ok: true,
      payload: {
        format: "pythonDict",
        text: [
          "{",
          '    "city": ["=SUM(A1:A2)", "Paris"],',
          '    "sales": [10.5, None],',
          '    "active": [True, False],',
          '    "note": ["a | b\\nnext", None],',
          "}"
        ].join("\n"),
        rowCount: 2,
        columnCount: 4,
        truncated: false
      }
    });
  });

  it("escapes R column names and distinguishes NaN, infinities, and duplicate keys", () => {
    const specialSchema: ColumnSchema[] = [
      { id: "c:0", name: "my col", position: 0, rawType: "String", type: "string", nullable: true },
      { id: "c:1", name: "if", position: 1, rawType: "Float64", type: "float", nullable: true },
      { id: "c:2", name: "my col", position: 2, rawType: "Float64", type: "float", nullable: true }
    ];
    const specialPage: GridPage = {
      offset: 0,
      limit: 1,
      totalRows: 1,
      columnIds: ["c:0", "c:1", "c:2"],
      rows: [
        {
          id: "r:0",
          rowNumber: 0,
          values: [
            { kind: "string", raw: 'quote " and \\ slash', display: "display", isNull: false, isNaN: false },
            { kind: "infinity", raw: Infinity, display: "Infinity", isNull: false, isNaN: false, sign: 1 },
            { kind: "nan", raw: NaN, display: "NaN", isNull: false, isNaN: true }
          ]
        }
      ]
    };
    const special = {
      selection: { contextId: "view-a", anchor: { row: 0, column: 0 }, focus: { row: 0, column: 2 } },
      contextId: "view-a",
      schema: specialSchema,
      page: specialPage
    };

    expect(buildFormattedGridClipboard({ ...special, format: "json" })).toMatchObject({
      ok: true,
      payload: {
        text: [
          "[",
          "  {",
          '    "my col": "quote \\" and \\\\ slash",',
          '    "if": null,',
          '    "my col_2": null',
          "  }",
          "]"
        ].join("\n")
      }
    });
    expect(buildFormattedGridClipboard({ ...special, format: "rTribble" })).toMatchObject({
      ok: true,
      payload: {
        text: ["tribble(", "  ~`my col`, ~`if`, ~`my col`,", '  "quote \\" and \\\\ slash", Inf, NA_real_', ")"].join(
          "\n"
        )
      }
    });
    expect(buildFormattedGridClipboard({ ...special, format: "pythonDict" })).toMatchObject({
      ok: true,
      payload: {
        text: [
          "{",
          '    "my col": ["quote \\" and \\\\ slash"],',
          '    "if": [float("inf")],',
          '    "my col_2": [None],',
          "}"
        ].join("\n")
      }
    });
  });

  it("truncates rows above the safe row limit and reports the truncation", () => {
    const rowSchema = [schema[0]!];
    const rowCount = maximumFormattedClipboardRows + 1;
    const rowPage: GridPage = {
      offset: 0,
      limit: rowCount,
      totalRows: rowCount,
      columnIds: ["c:0"],
      rows: Array.from({ length: rowCount }, (_, index) => ({
        id: `r:${index}`,
        rowNumber: index,
        values: [textCell(`row-${index}`)]
      }))
    };
    const result = buildFormattedGridClipboard({
      format: "markdown",
      selection: {
        contextId: "view-a",
        anchor: { row: 0, column: 0 },
        focus: { row: rowCount - 1, column: 0 }
      },
      contextId: "view-a",
      schema: rowSchema,
      page: rowPage
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected truncated Markdown output.");
    expect(result.payload).toMatchObject({
      rowCount: maximumFormattedClipboardRows,
      columnCount: 1,
      totalRowCount: rowCount,
      totalColumnCount: 1,
      truncated: true
    });
    expect(result.payload.text.endsWith(`| row-${maximumFormattedClipboardRows - 1} |`)).toBe(true);
    expect(result.payload.text).not.toContain(`row-${maximumFormattedClipboardRows} |`);
    expect(formattedClipboardCopyAnnouncement(result.payload)).toBe(
      `Copied ${maximumFormattedClipboardRows.toLocaleString("en-US")} of ${rowCount.toLocaleString("en-US")} rows as Markdown table. Output was truncated to fit clipboard copy limits.`
    );
  });

  it("truncates columns above the safe column limit", () => {
    const columnCount = maximumFormattedClipboardColumns + 2;
    const wideSchema = Array.from({ length: columnCount }, (_, index): ColumnSchema => ({
      id: `c:${index}`,
      name: `column_${index}`,
      position: index,
      rawType: "String",
      type: "string",
      nullable: false
    }));
    const widePage: GridPage = {
      offset: 0,
      limit: 1,
      totalRows: 1,
      columnIds: wideSchema.map((column) => column.id),
      rows: [
        {
          id: "r:0",
          rowNumber: 0,
          values: wideSchema.map(() => textCell("x"))
        }
      ]
    };
    const result = buildFormattedGridClipboard({
      format: "markdown",
      selection: {
        contextId: "view-a",
        anchor: { row: 0, column: 0 },
        focus: { row: 0, column: columnCount - 1 }
      },
      contextId: "view-a",
      schema: wideSchema,
      page: widePage
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected truncated Markdown output.");
    expect(result.payload).toMatchObject({
      rowCount: 1,
      columnCount: maximumFormattedClipboardColumns,
      totalRowCount: 1,
      totalColumnCount: columnCount,
      truncated: true
    });
    expect(result.payload.text).toContain(`column_${maximumFormattedClipboardColumns - 1}`);
    expect(result.payload.text).not.toContain(`column_${maximumFormattedClipboardColumns} |`);
    expect(formattedClipboardCopyAnnouncement(result.payload)).toBe(
      `Copied ${maximumFormattedClipboardColumns} of ${columnCount} columns as Markdown table. Output was truncated to fit clipboard copy limits.`
    );
  });

  it("caps rows to keep the formatted payload within the safe cell limit", () => {
    const columnCount = maximumFormattedClipboardColumns;
    const rowCount = Math.ceil(maximumFormattedClipboardCells / columnCount) + 1;
    const cellSchema = Array.from({ length: columnCount }, (_, index): ColumnSchema => ({
      id: `c:${index}`,
      name: `column_${index}`,
      position: index,
      rawType: "String",
      type: "string",
      nullable: false
    }));
    const cellPage: GridPage = {
      offset: 0,
      limit: rowCount,
      totalRows: rowCount,
      columnIds: cellSchema.map((column) => column.id),
      rows: Array.from({ length: rowCount }, (_, rowIndex) => ({
        id: `r:${rowIndex}`,
        rowNumber: rowIndex,
        values: cellSchema.map(() => textCell("x"))
      }))
    };
    const result = buildFormattedGridClipboard({
      format: "csv",
      selection: {
        contextId: "view-a",
        anchor: { row: 0, column: 0 },
        focus: { row: rowCount - 1, column: columnCount - 1 }
      },
      contextId: "view-a",
      schema: cellSchema,
      page: cellPage
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected cell-capped CSV output.");
    expect(result.payload).toMatchObject({
      rowCount: maximumFormattedClipboardCells / columnCount,
      columnCount,
      totalRowCount: rowCount,
      totalColumnCount: columnCount,
      truncated: true
    });
  });

  it("fails closed when the formatted text cannot fit the 4 MiB limit", () => {
    const hugePage: GridPage = {
      offset: 0,
      limit: 1,
      totalRows: 1,
      columnIds: ["c:0"],
      rows: [
        {
          id: "r:0",
          rowNumber: 0,
          values: [textCell("x".repeat(4 * 1024 * 1024))]
        }
      ]
    };
    const result = buildFormattedGridClipboard({
      format: "json",
      selection: {
        contextId: "view-a",
        anchor: { row: 0, column: 0 },
        focus: { row: 0, column: 0 }
      },
      contextId: "view-a",
      schema: [schema[0]!],
      page: hugePage
    });

    expect(result).toEqual({
      ok: false,
      reason: "Copy is limited to 4 MiB of formatted text. Select a smaller range."
    });
  });

  it("reports why formatted copy is unavailable before copying", () => {
    const valid = { contextId: "view-a", schema, page, selection };
    expect(formattedGridClipboardCopyReason(valid)).toBeUndefined();
    expect(
      formattedGridClipboardCopyReason({
        ...valid,
        selection: { ...selection, contextId: "view-b" }
      })
    ).toBe("Select a cell in the current data view before copying.");
    expect(
      formattedGridClipboardCopyReason({
        ...valid,
        selection: { contextId: "view-a", anchor: { row: 5, column: 0 }, focus: { row: 5, column: 0 } }
      })
    ).toBe("Wait for every selected row to load before copying.");
    expect(
      formattedGridClipboardCopyReason({
        ...valid,
        page: { ...page, columnIds: ["c:0"] }
      })
    ).toBe("Wait for every selected column to load before copying.");
    expect(
      formattedGridClipboardCopyReason({
        ...valid,
        schema: [],
        page: { ...page, columnIds: [], rows: [] }
      })
    ).toBe("There are no loaded cells to copy.");
  });

  it("names each format and announces counts with or without truncation", () => {
    expect(gridClipboardFormatLabel("markdown")).toBe("Markdown table");
    expect(gridClipboardFormatLabel("json")).toBe("JSON");
    expect(gridClipboardFormatLabel("csv")).toBe("CSV");
    expect(gridClipboardFormatLabel("rTribble")).toBe("R tribble()");
    expect(gridClipboardFormatLabel("pythonDict")).toBe("Python dict");
    expect(
      formattedClipboardCopyAnnouncement({
        format: "json",
        text: "[]",
        rowCount: 2,
        columnCount: 3,
        totalRowCount: 2,
        totalColumnCount: 3,
        truncated: false
      })
    ).toBe("Copied 2 by 3 cells as JSON.");
    expect(
      formattedClipboardCopyAnnouncement({
        format: "json",
        text: "[]",
        rowCount: 2,
        columnCount: 2,
        totalRowCount: 5,
        totalColumnCount: 3,
        truncated: true
      })
    ).toBe("Copied 2 of 5 rows and 2 of 3 columns as JSON. Output was truncated to fit clipboard copy limits.");
  });
});

function textCell(display: string): CellValue {
  return { kind: "string", raw: display, display, isNull: false, isNaN: false };
}
