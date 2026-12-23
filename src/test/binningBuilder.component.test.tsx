import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ColumnSummary, SessionMetadata } from "../shared/protocol";
import { OperationBuilder } from "../webviews/operations/OperationBuilder";
import { binningCutLines, parseThresholdText } from "../webviews/operations/binningPreview";
import { NumericHistogram } from "../webviews/visualizations/NumericHistogram";

function numericSummary(columnId: string, column: string, min: number, max: number): ColumnSummary {
  const midpoint = (min + max) / 2;
  return {
    columnId,
    column,
    type: "float",
    rawType: "Float64",
    totalCount: 10,
    nullCount: 0,
    nanCount: 0,
    distinctCount: 4,
    topValues: [],
    numeric: { min, max, mean: midpoint, median: midpoint, std: 1, sum: midpoint * 10 },
    visualization: {
      kind: "numeric",
      bins: [
        { min, max: midpoint, count: 5 },
        { min: midpoint, max, count: 5 }
      ]
    }
  };
}

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "session",
  revision: 0,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "sample.csv", path: "sample.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false
  },
  shape: { rows: 10, columns: 3 },
  filteredShape: { rows: 10, columns: 3 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema: [
    { id: "c:0", name: "sales", position: 0, rawType: "Float64", type: "float", nullable: true },
    { id: "c:1", name: "units", position: 1, rawType: "Int64", type: "integer", nullable: true },
    { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: false }
  ]
};

describe("binning preview helpers", () => {
  const summary = numericSummary("c:0", "sales", 0, 100);

  it("computes equal-width cuts from finite min and max and skips constant ranges", () => {
    expect(
      binningCutLines({ method: "equalWidth", binCount: 4, quantile: "quartiles", thresholds: "", summary })
    ).toEqual([25, 50, 75]);
    const constant = numericSummary("c:0", "sales", 10, 10);
    expect(
      binningCutLines({ method: "equalWidth", binCount: 4, quantile: "quartiles", thresholds: "", summary: constant })
    ).toEqual([]);
    expect(
      binningCutLines({ method: "equalWidth", binCount: 1, quantile: "quartiles", thresholds: "", summary })
    ).toEqual([]);
  });

  it("approximates quantile cuts from histogram cumulative counts", () => {
    expect(
      binningCutLines({ method: "quantile", binCount: 4, quantile: "quartiles", thresholds: "", summary })
    ).toEqual([25, 50, 75]);
    expect(
      binningCutLines({ method: "quantile", binCount: 4, quantile: "deciles", thresholds: "", summary })
    ).toHaveLength(9);
  });

  it("parses only strictly ascending finite custom thresholds", () => {
    expect(parseThresholdText("1, 2.5 3")).toEqual([1, 2.5, 3]);
    expect(parseThresholdText("  ")).toBeUndefined();
    expect(parseThresholdText("1, nope")).toBeUndefined();
    expect(parseThresholdText("2, 1")).toBeUndefined();
    expect(parseThresholdText("1, 1")).toBeUndefined();
    for (const invalid of ["2, nope", "2, 1", ""]) {
      expect(
        binningCutLines({ method: "custom", binCount: 4, quantile: "quartiles", thresholds: invalid, summary })
      ).toEqual([]);
    }
  });
});

describe("NumericHistogram cut lines", () => {
  it("clips duplicate and out-of-range cuts and reports them in the chart label", () => {
    const summary = numericSummary("c:0", "sales", 0, 100);
    const { container } = render(
      <NumericHistogram
        visualization={summary.visualization as Extract<ColumnSummary["visualization"], { kind: "numeric" }>}
        summary={summary.numeric}
        cutLines={[25, 50, 75, 120, -5, 50]}
      />
    );
    const lines = [...container.querySelectorAll<SVGLineElement>("line.numericHistogramCutLine")];
    expect(lines.map((line) => line.getAttribute("data-cut-value"))).toEqual(["25", "50", "75"]);
    expect(screen.getByRole("img")).toHaveAccessibleName(
      "numeric distribution with 2 bins; range 0 to 100. 3 cut lines."
    );
  });

  it("ignores cut lines in compact mode", () => {
    const summary = numericSummary("c:0", "sales", 0, 100);
    const { container } = render(
      <NumericHistogram
        visualization={summary.visualization as Extract<ColumnSummary["visualization"], { kind: "numeric" }>}
        summary={summary.numeric}
        cutLines={[25, 50, 75]}
        compact
        onSelectBin={vi.fn()}
      />
    );
    expect(container.querySelectorAll("line.numericHistogramCutLine")).toHaveLength(0);
  });
});

describe("BinColumnFields", () => {
  it("previews live cut lines for each method and submits custom thresholds", () => {
    const onPreview = vi.fn();
    const summaries = [
      numericSummary("c:0", "sales", 0, 100),
      {
        ...numericSummary("c:1", "units", 1, 10),
        type: "integer",
        rawType: "Int64"
      } satisfies ColumnSummary
    ];
    render(
      <OperationBuilder
        metadata={metadata}
        filterModel={{ filters: [], sort: [] }}
        initialKind="binColumn"
        summaries={summaries}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    const numericColumn = screen.getByLabelText("Numeric column") as HTMLSelectElement;
    expect(Array.from(numericColumn.options, (option) => option.value)).toEqual(["c:0", "c:1"]);
    expect(numericColumn).toHaveValue("c:0");
    expect(screen.getByLabelText("Binning method")).toHaveValue("equalWidth");
    expect(screen.getByLabelText("Number of bins")).toHaveValue(4);
    const countCutLines = () => document.querySelectorAll("line.numericHistogramCutLine").length;
    expect(countCutLines()).toBe(3);
    expect(screen.getByText("Cut lines: 25, 50, 75")).toBeVisible();

    fireEvent.change(screen.getByLabelText("Binning method"), { target: { value: "quantile" } });
    expect(screen.getByLabelText("Quantile groups")).toHaveValue("quartiles");
    expect(countCutLines()).toBe(3);
    fireEvent.change(screen.getByLabelText("Quantile groups"), { target: { value: "deciles" } });
    expect(countCutLines()).toBe(9);

    fireEvent.change(screen.getByLabelText("Binning method"), { target: { value: "custom" } });
    const thresholds = screen.getByLabelText("Thresholds (ascending)");
    expect(countCutLines()).toBe(0);
    expect(screen.getByText(/Enter valid cuts/u)).toBeVisible();
    fireEvent.change(thresholds, { target: { value: "10, 50" } });
    expect(countCutLines()).toBe(2);
    expect(screen.getByText("Cut lines: 10, 50")).toBeVisible();
    fireEvent.change(thresholds, { target: { value: "20, 10" } });
    expect(countCutLines()).toBe(0);
    fireEvent.change(thresholds, { target: { value: "10, 50" } });
    fireEvent.change(screen.getByLabelText("New column"), { target: { value: "sales_bin" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(
      {
        id: expect.any(String),
        kind: "binColumn",
        params: {
          column: { id: "c:0", name: "sales" },
          method: "custom",
          thresholds: [10, 50],
          newColumn: "sales_bin"
        }
      },
      undefined
    );

    fireEvent.change(numericColumn, { target: { value: "c:1" } });
    expect(screen.getByText(/Live cut lines on integer column/u)).toBeInTheDocument();
    expect(document.querySelector(".binHistogramPreview")).not.toBeNull();
  });

  it("restores saved equal-width and quantile settings and rejects invalid output names", () => {
    const onPreview = vi.fn();
    const savedStep = {
      id: "saved-bin",
      kind: "binColumn" as const,
      params: {
        column: { id: "c:0", name: "sales" },
        method: "equalWidth" as const,
        binCount: 6,
        newColumn: "sales_bin"
      }
    };
    render(
      <OperationBuilder
        metadata={{ ...metadata, steps: [savedStep], latestStepInputSchema: metadata.schema }}
        filterModel={{ filters: [], sort: [] }}
        initialStep={savedStep}
        summaries={[numericSummary("c:0", "sales", 0, 100)]}
        onClose={() => undefined}
        onPreview={onPreview}
      />
    );
    expect(screen.getByLabelText("Number of bins")).toHaveValue(6);
    expect(document.querySelectorAll("line.numericHistogramCutLine")).toHaveLength(5);
    fireEvent.change(screen.getByLabelText("New column"), { target: { value: "Sales" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview changes" }));
    expect(onPreview).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/collides with an existing column|already has/u);
  });
});
