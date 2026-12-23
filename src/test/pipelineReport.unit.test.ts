import { describe, expect, it } from "vitest";
import type { ColumnSchema, TransformStep } from "../shared/protocol";
import {
  buildIpynbReport,
  buildQmdReport,
  validateIpynbReport,
  validateQmdReport,
  type PipelineReportInput
} from "../shared/pipelineReport";
import { findLiterateCodeChunkAtLine } from "../extension/literateDocumentChunks";
import { prepareRDocumentSource } from "../extension/r/rDocumentSource";

const schema: ColumnSchema[] = [
  { id: "c:date", name: "order_date", position: 0, rawType: "Date", type: "date", nullable: false },
  { id: "c:region", name: "region", position: 1, rawType: "String", type: "string", nullable: true },
  { id: "c:amount", name: "amount", position: 2, rawType: "Float64", type: "float", nullable: true }
];

const steps: TransformStep[] = [
  {
    id: "lower",
    kind: "lowerText",
    params: { column: { id: "c:region", name: "region" } }
  },
  {
    id: "filter",
    kind: "filterRows",
    params: {
      filterModel: {
        filters: [
          {
            column: { id: "c:date", name: "order_date" },
            type: "date",
            predicates: [{ kind: "predicate", operator: "gte", value: "2026-01-01" }]
          }
        ],
        sort: []
      }
    }
  }
];

const input: PipelineReportInput = {
  sourceLabel: "orders|2026.csv",
  backend: "r",
  rLibrary: "dplyr",
  language: "r",
  shape: { rows: 1234, columns: 3 },
  schema,
  stats: {
    missingCells: 4,
    missingRows: 2,
    duplicateRows: 1,
    missingValuesByColumn: [
      { column: "region", count: 3 },
      { column: "amount", count: 1 }
    ]
  },
  steps,
  code: "clean_data <- function(df) {\n  df |> dplyr::mutate(region = tolower(region))\n}\n",
  parameters: [
    { name: "min_date", type: "date", value: "2026-01-01" },
    { name: "region", type: "string", value: "EMEA" },
    { name: "threshold", type: "number", value: 0.5 }
  ]
};

describe("pipeline report exports", () => {
  it("builds a valid parameterized Jupyter notebook report", () => {
    const ipynb = buildIpynbReport(input);
    expect(validateIpynbReport(ipynb)).toBeUndefined();
    const parsed = JSON.parse(ipynb) as {
      nbformat: number;
      metadata: { kernelspec: { language: string } };
      cells: Array<{ cell_type: string; metadata: Record<string, unknown>; source: string[] }>;
    };
    expect(parsed.nbformat).toBe(4);
    expect(parsed.metadata.kernelspec.language).toBe("R");
    expect(parsed.cells).toHaveLength(4);
    expect(parsed.cells.map((cell) => (cell as { id?: string }).id)).toEqual([
      "report-title",
      "report-quality-summary",
      "report-parameters",
      "report-clean-data"
    ]);
    expect(parsed.cells[0]!.cell_type).toBe("markdown");
    expect(parsed.cells[1]!.source.join("")).toContain("Data quality summary");
    expect(parsed.cells[1]!.source.join("")).toContain("Missing cells: 4");
    expect(parsed.cells[1]!.source.join("")).toContain("1. **Lowercase** (`lowerText`)");
    expect(parsed.cells[2]!.metadata.tags).toEqual(["parameters"]);
    const parameterSource = parsed.cells[2]!.source.join("");
    expect(parameterSource).toContain('min_date <- "2026-01-01"');
    expect(parameterSource).toContain('region <- "EMEA"');
    expect(parameterSource).toContain("threshold <- 0.5");
    expect(parameterSource).toContain('report_source <- "orders|2026.csv"');
    expect(parameterSource).toContain('report_r_library <- "dplyr"');
    expect(parsed.cells[3]!.source.join("")).toContain("dplyr::mutate");
  });

  it("builds Python notebook parameters with Python literals", () => {
    const ipynb = buildIpynbReport({
      ...input,
      backend: "polars",
      rLibrary: undefined,
      language: "python",
      code: "def clean_data(df):\n    return df\n",
      parameters: [
        { name: "enabled", type: "boolean", value: false },
        { name: "limit", type: "integer", value: 25 },
        { name: "label", type: "string", value: 'quote " and backslash \\' }
      ]
    });
    expect(validateIpynbReport(ipynb)).toBeUndefined();
    const parsed = JSON.parse(ipynb) as { cells: Array<{ source: string[] }> };
    const parameters = parsed.cells[2]!.source.join("");
    expect(parameters).toContain("enabled = False");
    expect(parameters).toContain("limit = 25");
    expect(parameters).toContain('label = "quote \\" and backslash \\\\"');
    expect(parameters).toContain('report_backend = "polars"');
  });

  it("builds a valid parameterized Quarto report with a safe executable chunk", () => {
    const qmd = buildQmdReport(input);
    expect(validateQmdReport(qmd)).toBeUndefined();
    expect(qmd.startsWith("---\ntitle: ")).toBe(true);
    expect(qmd).toContain("format: html\n");
    expect(qmd).toContain("params:\n");
    expect(qmd).toContain('  min_date: "2026-01-01"\n');
    expect(qmd).toContain('  region: "EMEA"\n');
    expect(qmd).toContain("  threshold: 0.5\n");
    expect(qmd).toContain('  report_source: "orders|2026.csv"\n');
    expect(qmd).toContain('  report_r_library: "dplyr"\n');
    expect(qmd).toContain("```{r}\nclean_data <- function(df)");
    expect(qmd).toContain("Duplicate rows: 1");
    const codeLine = qmd.split("\n").findIndex((line) => line.startsWith("clean_data <- function(df)"));
    expect(codeLine).toBeGreaterThan(0);
    const chunk = findLiterateCodeChunkAtLine("report.qmd", qmd, codeLine);
    expect(chunk).toMatchObject({
      language: "r",
      executableSyntax: true,
      enabled: true,
      code: expect.stringContaining("dplyr::mutate")
    });
    const prepared = prepareRDocumentSource("report.qmd", qmd);
    expect(prepared.kind).toBe("quarto");
    expect(prepared.rChunkCount).toBe(1);
    expect(prepared.runnableRChunkCount).toBe(1);
    expect(prepared.executableText).toContain("dplyr::mutate");
  });

  it("chooses a longer Quarto fence when generated code contains backticks", () => {
    const qmd = buildQmdReport({
      ...input,
      backend: "polars",
      rLibrary: undefined,
      language: "python",
      code: "def clean_data(df):\n    note = ```not a fence```\n    return df\n"
    });
    expect(validateQmdReport(qmd)).toBeUndefined();
    expect(qmd).toContain("````{python}");
    expect(qmd).toContain("\n````\n");
    const codeLine = qmd.split("\n").findIndex((line) => line.includes("note ="));
    expect(findLiterateCodeChunkAtLine("report.qmd", qmd, codeLine)).toMatchObject({
      language: "python",
      executableSyntax: true,
      enabled: true,
      code: expect.stringContaining("def clean_data")
    });
  });

  it("escapes markdown table cells and handles missing statistics", () => {
    const report = buildQmdReport({
      ...input,
      sourceLabel: "orders`name.csv",
      schema: [{ ...schema[0]!, name: "region\\|east", rawType: "String|Text" }],
      stats: undefined,
      code: "clean_data <- function(df) {\n  df\n}\n"
    });
    expect(validateQmdReport(report)).toBeUndefined();
    expect(report).toContain("Missing cells: Not available");
    expect(report).toContain("Duplicate rows: Not available");
    expect(report).toContain("``orders`name.csv``");
    expect(report).toContain(String.raw`| region\\\|east | date | String\|Text | no | not available |`);
  });

  it("rejects invalid reports and repeated or unsafe report parameters", () => {
    expect(validateIpynbReport("{}")).toContain("missing nbformat 4 cells");
    expect(validateIpynbReport("{")).toContain("JSON");
    expect(validateQmdReport("# no front matter")).toContain("YAML front matter");
    expect(validateQmdReport("---\ntitle: x\nformat: html\nparams:\n---\n```{python}\nprint(1)\n")).toContain(
      "unclosed"
    );
    expect(() => buildQmdReport({ ...input, parameters: [{ name: "bad name", type: "string", value: "x" }] })).toThrow(
      /invalid or repeated/
    );
    expect(() =>
      buildQmdReport({
        ...input,
        parameters: [
          { name: "same", type: "string", value: "a" },
          { name: "same", type: "string", value: "b" }
        ]
      })
    ).toThrow(/invalid or repeated/);
    expect(() =>
      buildQmdReport({ ...input, parameters: [{ name: "report_source", type: "string", value: "other" }] })
    ).toThrow(/invalid or repeated/);
    expect(
      validateIpynbReport(
        '{"nbformat":4,"nbformat_minor":5,"metadata":{"kernelspec":{},"language_info":{"name":"python"}},"cells":[{"cell_type":"markdown","id":"a","metadata":{},"source":["ok"]},{"cell_type":"code","id":"b","metadata":{"tags":["parameters"]},"outputs":[],"execution_count":null,"source":["x=1"]},{"cell_type":"code","id":"c","metadata":{"openWrangler":{"kind":"cleanData","version":1}},"outputs":[],"execution_count":null,"source":["def clean_data(df): return df"]}]}'
      )
    ).toBeUndefined();
    expect(
      validateIpynbReport(
        '{"nbformat":4,"nbformat_minor":5,"metadata":{"kernelspec":{},"language_info":{"name":"python"}},"cells":[{"cell_type":"markdown","id":"a","metadata":{},"source":["ok"]},{"cell_type":"markdown","id":"a","metadata":{},"source":["dup"]}]}'
      )
    ).toContain("invalid id");
    expect(() => buildIpynbReport({ ...input, code: "   " })).toThrow(/requires generated cleaning code/);
  });
});
