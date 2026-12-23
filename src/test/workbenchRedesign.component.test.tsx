import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ColumnSummary, DataDiff, LiveGridPage, SessionMetadata } from "../shared/protocol";
import { SchemaRail, defaultSchemaRailOpen } from "../webviews/SchemaRail";
import { DraftReviewBanner } from "../webviews/AppBanners";
import { DataGrid } from "../webviews/grid/DataGrid";
import { SummaryPanel } from "../webviews/summary/SummaryPanel";
import { NumericHistogram } from "../webviews/visualizations/NumericHistogram";

afterEach(cleanup);

const baseMetadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "s-redesign",
  revision: 1,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "orders.csv", path: "/tmp/orders.csv" },
  shape: { rows: 100, columns: 3 },
  filteredShape: { rows: 100, columns: 3 },
  schema: [
    { id: "c:0", name: "market", type: "string", rawType: "String", nullable: true, position: 0 },
    { id: "c:1", name: "revenue", type: "float", rawType: "Float64", nullable: true, position: 1 },
    { id: "c:2", name: "projected_revenue", type: "float", rawType: "Float64", nullable: true, position: 2 }
  ],
  steps: [],
  filterModel: { filters: [], sort: [] },
  stats: {
    missingCells: 12,
    missingRows: 12,
    duplicateRows: 2,
    missingValuesByColumn: [
      { column: "market", count: 0 },
      { column: "revenue", count: 12 }
    ]
  },
  capabilities: {
    editable: true,
    lazy: false,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false,
    supportedOperations: ["fillMissingValues", "dropMissingRows", "roundNumber", "formula", "stripText", "findReplace"]
  }
};

const revenueSummary: ColumnSummary = {
  columnId: "c:1",
  column: "revenue",
  type: "float",
  rawType: "Float64",
  totalCount: 100,
  nullCount: 12,
  nanCount: 0,
  distinctCount: 80,
  topValues: [],
  numeric: {
    min: 10,
    max: 100,
    mean: 55,
    median: 48,
    std: 22.5,
    sum: 4840
  },
  visualization: {
    kind: "numeric",
    bins: [
      { min: 10, max: 40, count: 45 },
      { min: 40, max: 70, count: 30 },
      { min: 70, max: 100, count: 13 }
    ]
  }
};

const marketSummary: ColumnSummary = {
  columnId: "c:0",
  column: "market",
  type: "string",
  rawType: "String",
  totalCount: 100,
  nullCount: 0,
  nanCount: 0,
  distinctCount: 6,
  topValues: [
    { value: "Benelux", count: 30 },
    { value: "Nordics", count: 25 },
    { value: "Iberia", count: 20 },
    { value: "DACH", count: 12 },
    { value: "Italy", count: 8 },
    { value: "France", count: 5 }
  ],
  visualization: {
    kind: "categorical",
    categories: [
      { value: "Benelux", count: 30 },
      { value: "Nordics", count: 25 },
      { value: "Iberia", count: 20 },
      { value: "DACH", count: 12 },
      { value: "Italy", count: 8 },
      { value: "France", count: 5 }
    ],
    otherCount: 0
  }
};

describe("v2.8 Workbench Redesign (Schema Rail, Floating Dock, Precision Grid, Actionable Inspector)", () => {
  it("renders SchemaRail with filtering, selection, draft-added section, and dataset health", () => {
    const onSelectColumn = vi.fn();
    const onClose = vi.fn();
    render(
      <SchemaRail
        metadata={baseMetadata}
        summaries={[marketSummary, revenueSummary]}
        selectedColumnId="c:1"
        addedColumnIds={new Set(["c:2"])}
        onSelectColumn={onSelectColumn}
        onClose={onClose}
      />
    );

    const rail = screen.getByRole("complementary", { name: "Schema rail" });
    expect(within(rail).getByText("Draft columns")).toBeVisible();
    expect(within(rail).getByText("+NEW")).toBeVisible();
    expect(within(rail).getByText("Dataset health")).toBeVisible();
    expect(within(rail).getByText("12 nulls")).toBeVisible();

    const search = within(rail).getByRole("searchbox", { name: "Filter schema columns" });
    fireEvent.change(search, { target: { value: "rev" } });
    expect(within(rail).queryByText("market")).not.toBeInTheDocument();
    expect(within(rail).getByText("revenue")).toBeVisible();

    fireEvent.click(within(rail).getByText("revenue"));
    expect(onSelectColumn).toHaveBeenCalledWith("c:1");
  });

  it("renders DraftReviewBanner as a floating dock with inline column diff chips", () => {
    const onApply = vi.fn();
    const onDiscard = vi.fn();
    render(
      <DraftReviewBanner
        draftStep={{
          id: "step-1",
          kind: "formula",
          params: {
            newColumn: "projected_revenue",
            leftColumn: { id: "c:1", name: "revenue" },
            operator: "add",
            value: 500
          }
        }}
        diff={{
          addedRows: 0,
          removedRows: 0,
          addedColumns: ["projected_revenue"],
          removedColumns: [],
          changedCells: 100,
          cells: [],
          truncated: false
        }}
        visibleRowCount={100}
        remainingMissingCells={undefined}
        draftWarnings={[]}
        disabled={false}
        floating
        projectionStatusId={undefined}
        projectionActionTitle={undefined}
        onDiscard={onDiscard}
        onApply={onApply}
      />
    );

    const dock = screen.getByRole("region", { name: "Draft review" });
    expect(dock).toHaveClass("draftReviewFloatingDock");
    expect(within(dock).getByRole("list", { name: "Column changes" })).toHaveTextContent("projected_revenue");
    fireEvent.click(within(dock).getByRole("button", { name: "Apply step" }));
    expect(onApply).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dock).getByRole("button", { name: "Discard" }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it("shows the inferred by-example rule in the floating dock and alongside ambiguity warnings", () => {
    const byExampleStep = {
      id: "step-example",
      kind: "byExample",
      params: {
        sourceColumns: [{ id: "c:0", name: "market" }],
        newColumn: "region",
        examples: [
          { inputs: ["DACH-DE-00482"], output: "DE" },
          { inputs: ["NORDICS-SE-01940"], output: "SE" }
        ],
        program: {
          kind: "split",
          input: { kind: "column", column: { id: "c:0", name: "market" } },
          delimiter: "-",
          index: 1
        },
        candidateCount: 1
      }
    } satisfies NonNullable<SessionMetadata["draftStep"]>;
    const diff: DataDiff = {
      addedRows: 0,
      removedRows: 0,
      addedColumns: ["region"],
      removedColumns: [],
      changedCells: 100,
      cells: [],
      truncated: false
    };
    const props = {
      draftStep: byExampleStep,
      diff,
      visibleRowCount: 100,
      remainingMissingCells: undefined,
      disabled: false,
      projectionStatusId: undefined,
      projectionActionTitle: undefined,
      onDiscard: vi.fn(),
      onApply: vi.fn()
    };
    const { rerender } = render(<DraftReviewBanner {...props} draftWarnings={[]} floating />);
    const dock = screen.getByRole("region", { name: "Draft review" });
    expect(dock).toHaveClass("draftReviewFloatingDock");
    const dockRule = dock.querySelector("[data-by-example-rule]") as HTMLElement;
    expect(dockRule).toHaveTextContent('Inferred rule: split market on "-" and take part 2');
    expect(within(dockRule).getByText("market", { selector: "code" })).toHaveClass("draftReviewRuleColumn");
    expect(dockRule.textContent).not.toContain("`");

    const warning = "Ambiguous examples: 2 equally simple programs match. Preview the selected result carefully.";
    rerender(<DraftReviewBanner {...props} draftWarnings={[warning]} floating />);
    const banner = screen.getByRole("region", { name: "Draft review" });
    expect(banner).not.toHaveClass("draftReviewFloatingDock");
    const bannerRule = banner.querySelector("[data-by-example-rule]") as HTMLElement;
    expect(bannerRule).toHaveTextContent('Inferred rule: split market on "-" and take part 2');
    expect(within(bannerRule).getByText("market", { selector: "code" })).toBeVisible();
    expect(bannerRule.textContent).not.toContain("`");
    expect(within(banner).getByRole("alert")).toHaveTextContent(warning);
  });

  it("fits a density contour curve, Linear/Log toggle, and median/mean markers in NumericHistogram", () => {
    const { container } = render(
      <NumericHistogram
        visualization={revenueSummary.visualization as Extract<ColumnSummary["visualization"], { kind: "numeric" }>}
        summary={revenueSummary.numeric}
      />
    );

    expect(container.querySelector("path.numericHistogramCurve")).not.toBeNull();
    expect(container.querySelector("path.numericHistogramArea")).not.toBeNull();
    expect(container.querySelectorAll("line.numericHistogramReferenceLine")).toHaveLength(2);

    const logButton = screen.getByRole("button", { name: "Log" });
    const linearButton = screen.getByRole("button", { name: "Linear" });
    expect(linearButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(logButton);
    expect(logButton).toHaveAttribute("aria-pressed", "true");
  });

  it("renders inline proportional value bars for the selected numeric column and expands header categories up to 5 rows", () => {
    const page: LiveGridPage = {
      offset: 0,
      limit: 2,
      totalRows: 2,
      columnIds: ["c:0", "c:1"],
      rows: [
        {
          id: "0",
          rowNumber: 0,
          values: [
            { kind: "string", display: "Benelux", raw: "Benelux", isNull: false, isNaN: false },
            { kind: "number", display: "100", raw: 100, isNull: false, isNaN: false }
          ]
        },
        {
          id: "1",
          rowNumber: 1,
          values: [
            { kind: "string", display: "Nordics", raw: "Nordics", isNull: false, isNaN: false },
            { kind: "number", display: "55", raw: 55, isNull: false, isNaN: false }
          ]
        }
      ]
    };

    const { container } = render(
      <DataGrid
        metadata={{ ...baseMetadata, schema: baseMetadata.schema.slice(0, 2) }}
        page={page}
        summaries={[marketSummary, revenueSummary]}
        pageSize={2}
        defaultColumnWidth={200}
        insightsOnOpen={true}
        viewState={{
          columnWidths: new Map(),
          selectedColumnId: "c:1",
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        }}
        onPage={() => undefined}
        onSortColumn={() => undefined}
        onOpenFilter={() => undefined}
        onVisibleSummaryColumnsChange={() => undefined}
      />
    );

    const inlineBars = container.querySelectorAll("td.selectedColumn.numericCell .gridCellValueBar");
    expect(inlineBars).toHaveLength(2);
    expect(inlineBars[0]?.parentElement).toHaveStyle({ "--ow-inline-bar": "100" });
    expect(inlineBars[1]?.parentElement).toHaveStyle({ "--ow-inline-bar": "50" });

    const slider = screen.getByRole("slider", { name: "Resize column header profiles" });
    expect(slider).toHaveAttribute("aria-valuenow", "2");
    const marketHeader = container.querySelector<HTMLElement>('th[data-column="market"]')!;
    expect(within(marketHeader).getByText("Benelux")).toBeVisible();
    expect(within(marketHeader).getByText("Nordics")).toBeVisible();
    expect(within(marketHeader).queryByText("Iberia")).not.toBeInTheDocument();

    fireEvent.keyDown(slider, { key: "End" });
    expect(slider).toHaveAttribute("aria-valuenow", "5");
    expect(within(marketHeader).getByText("Iberia")).toBeVisible();
    expect(within(marketHeader).getByText("DACH")).toBeVisible();
    expect(within(marketHeader).getByText("Italy")).toBeVisible();
    expect(within(marketHeader).queryByText("France")).not.toBeInTheDocument();
  });

  it("renders stacked completeness bar and 1-click contextual Quick Transforms in SummaryPanel", () => {
    const onQuickTransform = vi.fn();
    render(
      <SummaryPanel
        metadata={baseMetadata}
        summaries={[marketSummary, revenueSummary]}
        schemaById={new Map(baseMetadata.schema.map((col) => [col.id, col]))}
        selectedColumnId="c:1"
        activeView="column"
        onSelectView={() => undefined}
        onQuickTransform={onQuickTransform}
      />
    );

    expect(screen.getByText(/88\.00%/u)).toBeVisible();
    const fillButton = screen.getByRole("button", { name: /Fill 12 nulls/u });
    fireEvent.click(fillButton);
    expect(onQuickTransform).toHaveBeenCalledWith("fillMissingValues");

    const roundButton = screen.getByRole("button", { name: /Round decimals/u });
    fireEvent.click(roundButton);
    expect(onQuickTransform).toHaveBeenCalledWith("roundNumber");
  });

  it("auto-collapses SchemaRail at 1280px when the right inspector is open", () => {
    expect(defaultSchemaRailOpen(1119, false)).toBe(false);
    expect(defaultSchemaRailOpen(1120, false)).toBe(true);
    expect(defaultSchemaRailOpen(1280, false)).toBe(true);
    expect(defaultSchemaRailOpen(1280, true)).toBe(false);
    expect(defaultSchemaRailOpen(1339, true)).toBe(false);
    expect(defaultSchemaRailOpen(1340, true)).toBe(true);
  });
});
