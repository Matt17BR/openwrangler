import { describe, expect, it } from "vitest";
import {
  MAX_CLIPBOARD_TABLE_CHARACTERS,
  MAX_CLIPBOARD_TABLE_COLUMNS,
  MAX_CLIPBOARD_TABLE_ROWS,
  parseClipboardTable,
  serializeClipboardTableCsv
} from "../shared/clipboardTable";

describe("clipboard table parsing", () => {
  it("parses quoted CSV with a BOM, CRLF line endings, and line breaks inside fields", () => {
    const result = parseClipboardTable('\uFEFFname,note\r\nMilan,"a, b""c"""\r\nParis,"line 1\nline 2"\r\n');

    expect(result).toEqual({
      ok: true,
      table: {
        delimiter: ",",
        rows: [
          ["name", "note"],
          ["Milan", 'a, b"c"'],
          ["Paris", "line 1\nline 2"]
        ]
      }
    });
  });

  it("detects TSV when an unquoted tab separates fields and preserves quoted tabs", () => {
    expect(parseClipboardTable('name\tnote\nMilan\t"a,b"\nParis\tplain\n')).toEqual({
      ok: true,
      table: {
        delimiter: "\t",
        rows: [
          ["name", "note"],
          ["Milan", "a,b"],
          ["Paris", "plain"]
        ]
      }
    });
    expect(parseClipboardTable('name,note\nMilan,"has\ttab"\n')).toEqual({
      ok: true,
      table: {
        delimiter: ",",
        rows: [
          ["name", "note"],
          ["Milan", "has\ttab"]
        ]
      }
    });
  });

  it("keeps empty fields, trailing empty columns, and a quoted empty string distinct", () => {
    expect(parseClipboardTable('a,b,c\n,"",\n')).toEqual({
      ok: true,
      table: {
        delimiter: ",",
        rows: [
          ["a", "b", "c"],
          ["", "", ""]
        ]
      }
    });
  });

  it.each([
    ["non-text input", null, "The clipboard does not contain text."],
    ["empty clipboard", "", "The clipboard is empty. Copy a CSV, TSV, Markdown, or JSON table first."],
    [
      "whitespace-only clipboard",
      " \r\n\t ",
      "The clipboard is empty. Copy a CSV, TSV, Markdown, or JSON table first."
    ],
    [
      "oversized clipboard",
      "x".repeat(MAX_CLIPBOARD_TABLE_CHARACTERS + 1),
      `The clipboard text is too large to open as a table. Copy at most ${MAX_CLIPBOARD_TABLE_CHARACTERS.toLocaleString("en-US")} characters.`
    ],
    ["unterminated quote", 'a,b\n"c,d', "Row 2, column 1 has an unterminated quoted field."],
    ["text after closing quote", 'a,b\n"c"x,d', "Row 2, column 1 has unexpected text after a closing quote."],
    [
      "quote inside an unquoted field",
      'a,b\nc"d,e',
      "Row 2, column 1 has an unexpected quote inside an unquoted field."
    ],
    ["ragged rows", "a,b\nc", "Row 2 has 1 fields; expected 2."],
    [
      "too many columns",
      Array.from({ length: MAX_CLIPBOARD_TABLE_COLUMNS + 1 }, () => "x").join(","),
      `Row 1 has more than ${MAX_CLIPBOARD_TABLE_COLUMNS.toLocaleString("en-US")} columns.`
    ],
    [
      "too many rows",
      "x\n".repeat(MAX_CLIPBOARD_TABLE_ROWS + 1),
      `The clipboard has more than ${MAX_CLIPBOARD_TABLE_ROWS.toLocaleString("en-US")} rows.`
    ]
  ])("rejects %s", (_label, value, reason) => {
    expect(parseClipboardTable(value)).toEqual({ ok: false, reason });
  });

  it("parses GitHub-flavored Markdown pipe tables with alignment markers and escaped pipes", () => {
    const markdown = [
      "| city | note | sales |",
      "| :--- | :---: | ---: |",
      "| Milan | a \\| b | 10.5 |",
      "| Rome | plain | 8.25 |"
    ].join("\n");

    expect(parseClipboardTable(markdown)).toEqual({
      ok: true,
      table: {
        delimiter: "|",
        rows: [
          ["city", "note", "sales"],
          ["Milan", "a | b", "10.5"],
          ["Rome", "plain", "8.25"]
        ]
      }
    });
  });

  it("rejects ragged Markdown pipe tables", () => {
    const ragged = ["| a | b |", "| --- | --- |", "| 1 |"].join("\n");
    expect(parseClipboardTable(ragged)).toEqual({
      ok: false,
      reason: "Row 2 has 1 fields; expected 2."
    });
  });

  it("parses JSON arrays of objects with sparse keys, nulls, and nested values", () => {
    const json = JSON.stringify([
      { city: "Milan", sales: 10.5, tags: ["a", "b"] },
      { city: "Paris", sales: null, active: true }
    ]);

    expect(parseClipboardTable(json)).toEqual({
      ok: true,
      table: {
        delimiter: "json",
        rows: [
          ["city", "sales", "tags", "active"],
          ["Milan", "10.5", '["a","b"]', ""],
          ["Paris", "", "", "true"]
        ]
      }
    });
  });

  it("rejects empty or non-object JSON arrays", () => {
    expect(parseClipboardTable("[]")).toEqual({
      ok: false,
      reason: "The JSON array in the clipboard is empty."
    });
    expect(parseClipboardTable("[1, 2, 3]")).toEqual({
      ok: false,
      reason: "JSON clipboard input must be a non-empty array of objects."
    });
    expect(parseClipboardTable("[{}]")).toEqual({
      ok: false,
      reason: "JSON clipboard objects must contain at least one field."
    });
  });
});

describe("clipboard table CSV serialization", () => {
  it("quotes commas, quotes, carriage returns, and line breaks with a trailing newline", () => {
    expect(
      serializeClipboardTableCsv([
        ["name", "note"],
        ["Milan", 'a, b"c"'],
        ["Paris", "line 1\nline 2"],
        ["Rome", "carriage\rreturn"],
        ["Oslo", "plain"]
      ])
    ).toBe('name,note\nMilan,"a, b""c"""\nParis,"line 1\nline 2"\nRome,"carriage\rreturn"\nOslo,plain\n');
  });
});
