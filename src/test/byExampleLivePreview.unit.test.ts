import { describe, expect, it } from "vitest";
import type { ColumnSchema } from "../shared/protocol";
import { computeByExampleLivePreview, emitByExampleCodeSnippet } from "../webviews/operations/byExampleLivePreview";
import { createByExampleRowState, type ByExampleSampleRow } from "../webviews/operations/byExampleModel";

const codeColumn: ColumnSchema = {
  id: "col-code",
  name: "account_code",
  type: "string",
  rawType: "Utf8",
  nullable: false,
  position: 0
};

const unitsColumn: ColumnSchema = {
  id: "col-units",
  name: "units",
  type: "integer",
  rawType: "Int64",
  nullable: false,
  position: 1
};

const sampleRows: ByExampleSampleRow[] = [
  { id: "r0", rowNumber: 0, values: new Map([["col-code", "DACH-ENT-00482"]]) },
  { id: "r1", rowNumber: 1, values: new Map([["col-code", "NORDICS-MID-01940"]]) },
  { id: "r2", rowNumber: 2, values: new Map([["col-code", "IBERIA-SMB-00912"]]) },
  { id: "r3", rowNumber: 3, values: new Map([["col-code", "FRANCE-SELF-01120"]]) }
];

describe("computeByExampleLivePreview", () => {
  it("guides the user when no outputs have been filled yet", () => {
    const rows = [
      createByExampleRowState("row-1", [codeColumn], ["DACH-ENT-00482"], "", "text"),
      createByExampleRowState("row-2", [codeColumn], ["NORDICS-MID-01940"], "", "text")
    ];
    const preview = computeByExampleLivePreview({
      rows,
      columns: [codeColumn],
      outputType: "text",
      newColumn: "segment_code",
      sampleRows,
      backend: "polars"
    });
    expect(preview.status).toBe("empty");
    expect(preview.filledCount).toBe(0);
    expect(preview.headline).toContain("2 examples");
    expect(preview.previewRows).toEqual([]);
    expect(preview.generatedCode).toBeUndefined();
  });

  it("shows an early preview after 1 example and prompts for example 2", () => {
    const rows = [
      createByExampleRowState("row-1", [codeColumn], ["DACH-ENT-00482"], "ENT", "text"),
      createByExampleRowState("row-2", [codeColumn], ["NORDICS-MID-01940"], "", "text")
    ];
    const preview = computeByExampleLivePreview({
      rows,
      columns: [codeColumn],
      outputType: "text",
      newColumn: "segment_code",
      sampleRows,
      backend: "polars"
    });
    expect(preview.status).toBe("needs-more");
    expect(preview.filledCount).toBe(1);
    expect(preview.program).toBeDefined();
    expect(preview.previewRows.length).toBeGreaterThan(0);
    expect(preview.generatedCode).toContain("segment_code");
  });

  it("marks a unique simplest rule ready after 2 examples and previews unseen rows and Polars code", () => {
    const rows = [
      createByExampleRowState("row-1", [codeColumn], ["DACH-ENT-00482"], "ENT", "text"),
      createByExampleRowState("row-2", [codeColumn], ["NORDICS-MID-01940"], "MID", "text")
    ];
    const preview = computeByExampleLivePreview({
      rows,
      columns: [codeColumn],
      outputType: "text",
      newColumn: "segment_code",
      sampleRows,
      backend: "polars"
    });
    expect(preview.status).toBe("ready");
    expect(preview.filledCount).toBe(2);
    expect(preview.equallySimpleCount).toBe(1);
    expect(preview.program).toEqual({
      kind: "split",
      input: { kind: "column", column: { id: "col-code", name: "account_code" } },
      delimiter: "-",
      index: 1
    });
    expect(preview.previewRows.slice(0, 2).map((row) => [row.inputs[0], row.output, row.isExample])).toEqual([
      ["IBERIA-SMB-00912", "SMB", false],
      ["FRANCE-SELF-01120", "SELF", false]
    ]);
    expect(preview.generatedCode).toBe(
      "df = df.with_columns(pl.col('account_code').str.split('-').list.get(1, null_on_oob=True).alias('segment_code'))"
    );
  });

  it("omits redundant casts on string columns and emits valid R open-stop slice and Polars capitalize", () => {
    const stringIds = new Set(["col-code"]);
    expect(
      emitByExampleCodeSnippet(
        { kind: "slice", input: { kind: "column", column: { id: "col-code", name: "account_code" } }, start: 2 },
        "suffix",
        "r",
        "dplyr",
        stringIds
      )
    ).toBe("df <- dplyr::mutate(df, suffix = substring(account_code, 3L))");
    expect(
      emitByExampleCodeSnippet(
        {
          kind: "case",
          input: { kind: "column", column: { id: "col-code", name: "account_code" } },
          style: "capitalize"
        },
        "title",
        "polars",
        undefined,
        stringIds
      )
    ).toBe(
      "df = df.with_columns((pl.col('account_code').str.slice(0, 1).str.to_uppercase() + pl.col('account_code').str.slice(1).str.to_lowercase()).alias('title'))"
    );
    expect(
      emitByExampleCodeSnippet(
        { kind: "slice", input: { kind: "column", column: { id: "col-units", name: "units" } }, start: 0, stop: 1 },
        "first_digit",
        "polars",
        undefined,
        stringIds
      )
    ).toBe("df = df.with_columns(pl.col('units').cast(pl.String).str.slice(0, 1).alias('first_digit'))");
  });

  it("detects ambiguous ties and suggests a distinguishing sample row", () => {
    const ambiguousSamples: ByExampleSampleRow[] = [
      { id: "r0", rowNumber: 0, values: new Map([["col-code", "DE-01"]]) },
      { id: "r1", rowNumber: 1, values: new Map([["col-code", "SE-02"]]) },
      { id: "r2", rowNumber: 2, values: new Map([["col-code", "USA-03"]]) }
    ];
    const rows = [
      createByExampleRowState("row-1", [codeColumn], ["DE-01"], "DE", "text"),
      createByExampleRowState("row-2", [codeColumn], ["SE-02"], "SE", "text")
    ];
    const preview = computeByExampleLivePreview({
      rows,
      columns: [codeColumn],
      outputType: "text",
      newColumn: "country",
      sampleRows: ambiguousSamples,
      backend: "pandas"
    });
    expect(preview.status).toBe("ambiguous");
    expect(preview.equallySimpleCount).toBeGreaterThan(1);
    expect(preview.distinguishingSample?.rowNumber).toBe(2);
    expect(preview.generatedCode).toContain("df['country'] =");
  });

  it("emits engine-appropriate snippets for DuckDB and R libraries", () => {
    const rows = [
      createByExampleRowState("row-1", [unitsColumn], [3], 6, "number"),
      createByExampleRowState("row-2", [unitsColumn], [10], 20, "number")
    ];
    const duckdbPreview = computeByExampleLivePreview({
      rows,
      columns: [unitsColumn],
      outputType: "number",
      newColumn: "double_units",
      sampleRows: [],
      backend: "duckdb"
    });
    expect(duckdbPreview.status).toBe("ready");
    expect(duckdbPreview.generatedCode).toContain('("units" * 2) AS "double_units"');

    const dplyrPreview = computeByExampleLivePreview({
      rows,
      columns: [unitsColumn],
      outputType: "number",
      newColumn: "double_units",
      sampleRows: [],
      backend: "r",
      rLibrary: "dplyr"
    });
    expect(dplyrPreview.engineLabel).toBe("R · dplyr");
    expect(dplyrPreview.generatedCode).toBe("df <- dplyr::mutate(df, double_units = units * 2)");
  });

  it("reports no-match clearly when outputs conflict", () => {
    const rows = [
      createByExampleRowState("row-1", [codeColumn], ["alpha"], "XYZ", "text"),
      createByExampleRowState("row-2", [codeColumn], ["beta"], "123", "text")
    ];
    const preview = computeByExampleLivePreview({
      rows,
      columns: [codeColumn],
      outputType: "text",
      newColumn: "broken",
      sampleRows: [],
      backend: "polars"
    });
    expect(preview.status).toBe("no-match");
    expect(preview.program).toBeUndefined();
    expect(preview.generatedCode).toBeUndefined();
  });
});
