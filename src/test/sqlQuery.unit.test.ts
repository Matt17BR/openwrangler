import { describe, expect, it } from "vitest";
import { isTransformStep } from "../shared/protocolValidation";
import { MAX_SQL_QUERY_UTF8_BYTES, sqlQueryCompletions, sqlQueryError } from "../shared/sqlQuery";
import { buildParams } from "../webviews/operations/operationParams";

const columns = [
  { name: "order_id", type: "integer" },
  { name: "city", type: "string" },
  { name: "order total", type: "float" },
  { name: "select", type: "string" }
];

const step = (query: unknown) => ({ id: "sql-1", kind: "sqlQuery", params: { query } });

describe("SQL query validation", () => {
  it.each([
    "SELECT * FROM df",
    "WITH totals AS (SELECT city, sum(amount) AS total FROM df GROUP BY city) SELECT * FROM totals",
    "-- PRAGMA and COPY are only comments\nSELECT 'DROP TABLE df' AS note FROM df",
    "SELECT $$DELETE FROM df$$ AS note FROM df",
    "SELECT * FROM df WHERE city = 'it''s' ORDER BY order_id;"
  ])("accepts one read-only statement: %s", (query) => {
    expect(sqlQueryError(query)).toBeUndefined();
    expect(isTransformStep(step(query))).toBe(true);
  });

  it.each([
    ["PRAGMA show_tables", "PRAGMA statements are blocked"],
    ["COPY df TO 'result.csv'", "COPY statements are blocked"],
    ["DELETE FROM df", "DELETE statements are blocked"],
    ["INSERT INTO df VALUES (1)", "INSERT statements are blocked"],
    ["CREATE TABLE other AS SELECT * FROM df", "CREATE statements are blocked"],
    ["DROP TABLE df", "DROP statements are blocked"],
    ["UPDATE df SET city = 'x'", "UPDATE statements are blocked"],
    ["ATTACH 'other.duckdb' AS other", "ATTACH statements are blocked"],
    ["INSTALL httpfs", "INSTALL statements are blocked"],
    ["SELEKT * FROM df", "must start with SELECT or WITH"],
    ["WITH totals AS (SELECT * FROM df) DELETE FROM df", "DELETE statements are blocked"],
    ["SELECT * FROM df; SELECT * FROM df", "exactly one read-only SELECT or WITH statement"],
    ["SELECT * FROM df;;", "exactly one read-only SELECT or WITH statement"]
  ])("blocks %s", (query, message) => {
    expect(sqlQueryError(query)).toContain(message);
    expect(isTransformStep(step(query))).toBe(false);
  });

  it("rejects malformed text, NUL bytes, oversized text, and wrong step parameters", () => {
    expect(sqlQueryError("")).toContain("non-empty");
    expect(sqlQueryError("   ")).toContain("non-empty");
    expect(sqlQueryError("SELECT 1\0 FROM df")).toContain("NUL");
    expect(sqlQueryError("SELECT 'unterminated FROM df")).toContain("unterminated");
    expect(sqlQueryError("SELECT /* unterminated FROM df")).toContain("unterminated");
    expect(sqlQueryError("SELECT $$unterminated FROM df")).toContain("unterminated");
    expect(sqlQueryError("SELECT '" + "x".repeat(MAX_SQL_QUERY_UTF8_BYTES) + "'")).toContain("65,536");
    expect(sqlQueryError("é".repeat(MAX_SQL_QUERY_UTF8_BYTES / 2 + 1))).toContain("65,536");
    expect(isTransformStep(step(""))).toBe(false);
    expect(isTransformStep({ id: "sql-1", kind: "sqlQuery", params: { query: "SELECT 1", extra: true } })).toBe(false);
    expect(isTransformStep({ id: "sql-1", kind: "sqlQuery", params: {} })).toBe(false);
    expect(isTransformStep(step(42))).toBe(false);
  });

  it("validates SQL query form parameters before preview", () => {
    const form = new FormData();
    form.set("query", "SELECT city FROM df");
    expect(buildParams("sqlQuery", form, { filters: [], sort: [] }, [])).toEqual({
      query: "SELECT city FROM df"
    });
    form.set("query", "PRAGMA show_tables");
    expect(() => buildParams("sqlQuery", form, { filters: [], sort: [] }, [])).toThrow("PRAGMA statements are blocked");
  });
});

describe("SQL query column completion", () => {
  it("completes df-qualified columns and replaces the current identifier", () => {
    const query = "SELECT * FROM df.ci";
    const result = sqlQueryCompletions(query, query.length, columns);
    expect(result).toEqual({
      start: "SELECT * FROM ".length,
      end: query.length,
      suggestions: [
        {
          label: "city",
          insertText: "df.city",
          detail: "df column · string",
          kind: "column"
        }
      ]
    });
    if (!result) throw new Error("Expected completion result.");
    const suggestion = result.suggestions[0]!;
    expect(`${query.slice(0, result.start)}${suggestion.insertText}${query.slice(result.end)}`).toBe(
      "SELECT * FROM df.city"
    );
  });

  it("quotes column names that need identifiers and completes all columns after df.", () => {
    const query = "SELECT df. FROM df";
    const cursor = "SELECT df.".length;
    const result = sqlQueryCompletions(query, cursor, columns);
    expect(result?.suggestions.map(({ insertText }) => insertText)).toEqual([
      "df.order_id",
      "df.city",
      'df."order total"',
      'df."select"'
    ]);
  });

  it("suggests columns and SQL keywords for unqualified prefixes", () => {
    const query = "SELECT ci";
    const result = sqlQueryCompletions(query, query.length, columns);
    expect(result?.suggestions.map(({ insertText, kind }) => [insertText, kind])).toEqual([["df.city", "column"]]);
    const keyword = sqlQueryCompletions("SE", 2, columns);
    expect(keyword?.suggestions.map(({ insertText }) => insertText)).toEqual(['df."select"', "SELECT"]);
    expect(sqlQueryCompletions("FR", 2, columns)?.suggestions.map(({ insertText }) => insertText)).toEqual(["FROM"]);
  });

  it("does not complete inside comments, strings, or non-df qualifiers", () => {
    expect(sqlQueryCompletions("SELECT * FROM df -- ci", "SELECT * FROM df -- ci".length, columns)).toBeUndefined();
    expect(sqlQueryCompletions("SELECT 'ci", "SELECT 'ci".length, columns)).toBeUndefined();
    expect(sqlQueryCompletions("/* ci", "/* ci".length, columns)).toBeUndefined();
    expect(sqlQueryCompletions("SELECT extra.ci", "SELECT extra.ci".length, columns)).toBeUndefined();
    expect(sqlQueryCompletions("SELECT * FROM df.zzz", "SELECT * FROM df.zzz".length, columns)).toBeUndefined();
    expect(sqlQueryCompletions("SELECT * FROM df.", 200, columns)).toBeUndefined();
  });
});
