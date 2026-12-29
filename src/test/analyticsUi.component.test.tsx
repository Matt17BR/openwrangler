import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ColumnPairAnalysisResponse,
  ColumnSchema,
  ColumnSummary,
  DataHealthResponse,
  GridPage,
  SessionMetadata,
  StepInspectionResponse,
  TransformStep
} from "../shared/protocol";

const postMessage = vi.hoisted(() => vi.fn());
vi.mock("../webviews/vscodeApi", () => ({
  vscode: { postMessage, getState: () => undefined, setState: () => undefined }
}));

import { isOpenWranglerResponse } from "../shared/protocolValidation";
import { App } from "../webviews/App";
import { DataGrid } from "../webviews/grid/DataGrid";
import { StepInspectionPanel } from "../webviews/StepInspectionPanel";
import { SummaryPanel } from "../webviews/summary/SummaryPanel";
import { ByExampleFields } from "../webviews/operations/ByExampleFields";

const baseCapabilities = {
  editable: true,
  lazy: true,
  cancel: false,
  exportCsv: true,
  exportParquet: true,
  notebookInsert: false,
  pairAnalysis: true,
  dataHealth: true
};

const schema: ColumnSchema[] = [
  { id: "c:0", name: "sales", position: 0, rawType: "Float64", type: "float", nullable: true },
  { id: "c:1", name: "profit", position: 1, rawType: "Float64", type: "float", nullable: true },
  { id: "c:2", name: "city", position: 2, rawType: "String", type: "string", nullable: false },
  { id: "c:3", name: "region", position: 3, rawType: "String", type: "string", nullable: false }
];

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "session",
  revision: 0,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "sample.csv", path: "sample.csv" },
  capabilities: baseCapabilities,
  shape: { rows: 10, columns: 4 },
  filteredShape: { rows: 10, columns: 4 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema
};

const cell = (value: string | number): GridPage["rows"][number]["values"][number] =>
  typeof value === "number"
    ? { kind: "number", raw: value, display: String(value), isNull: false, isNaN: false }
    : { kind: "string", raw: value, display: value, isNull: false, isNaN: false };

const page: GridPage = {
  offset: 0,
  limit: 200,
  totalRows: 10,
  columnIds: schema.map((column) => column.id),
  rows: Array.from({ length: 10 }, (_, index) => ({
    id: `r:${index}`,
    rowNumber: index,
    values: [
      cell(index === 9 ? 1_000 : index + 1),
      cell(index === 8 ? -500 : index + 2),
      cell(index === 0 ? "Milan, IT" : index % 2 === 0 ? "Milan" : "Berlin"),
      cell("EMEA")
    ]
  }))
};

const summaries: ColumnSummary[] = [
  {
    columnId: "c:0",
    column: "sales",
    type: "float",
    rawType: "Float64",
    totalCount: 10,
    nullCount: 0,
    nanCount: 0,
    distinctCount: 10,
    topValues: [],
    numeric: { min: 1, max: 1_000, mean: 109, median: 5.5, q1: 3.25, q3: 7.75, std: 300 }
  },
  {
    columnId: "c:1",
    column: "profit",
    type: "float",
    rawType: "Float64",
    totalCount: 10,
    nullCount: 0,
    nanCount: 0,
    distinctCount: 10,
    topValues: [],
    numeric: { min: -500, max: 10, mean: -40, median: 6, q1: 4, q3: 8, std: 150 }
  },
  {
    columnId: "c:2",
    column: "city",
    type: "string",
    rawType: "String",
    totalCount: 10,
    nullCount: 0,
    nanCount: 0,
    distinctCount: 2,
    topValues: [
      { value: "Milan", count: 6 },
      { value: "Berlin", count: 4 }
    ]
  },
  {
    columnId: "c:3",
    column: "region",
    type: "string",
    rawType: "String",
    totalCount: 10,
    nullCount: 0,
    nanCount: 0,
    distinctCount: 1,
    topValues: [{ value: "EMEA", count: 10 }]
  }
];

const numericPair: ColumnPairAnalysisResponse = {
  kind: "columnPairAnalysis",
  revision: 0,
  viewRequestId: "pair-response",
  columnIds: ["c:0", "c:1"],
  analysis: {
    kind: "numericNumeric",
    x: { columnId: "c:0", column: "sales", min: 1, max: 1_000, validCount: 10 },
    y: { columnId: "c:1", column: "profit", min: -500, max: 10, validCount: 10 },
    gridBins: 12,
    cells: [
      { x: 0, y: 11, count: 8 },
      { x: 11, y: 0, count: 1 }
    ],
    pairCount: 10,
    pearson: -0.42,
    spearman: -0.37,
    sampled: false,
    sampleSize: 10
  }
};

const categoricalPair: ColumnPairAnalysisResponse = {
  kind: "columnPairAnalysis",
  revision: 0,
  viewRequestId: "pair-category",
  columnIds: ["c:0", "c:2"],
  analysis: {
    kind: "categoricalNumeric",
    category: {
      columnId: "c:2",
      column: "city",
      categories: [
        { value: "Milan", count: 6 },
        { value: "Berlin", count: 4 }
      ],
      otherCount: 0,
      missingCount: 0
    },
    numeric: { columnId: "c:0", column: "sales", min: 1, max: 1_000, validCount: 10 },
    groups: [
      { value: "Milan", count: 6, min: 1, q1: 2, median: 4, q3: 6, max: 9, mean: 4.4 },
      { value: "Berlin", count: 4, min: 3, q1: 4, median: 6, q3: 8, max: 1_000, mean: 256 }
    ],
    otherCount: 0,
    missingCount: 0,
    sampled: false,
    sampleSize: 10
  }
};

function dispatch(message: unknown, origin = window.location.origin) {
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data: message,
        origin
      })
    )
  );
}

function runtimeRequests(): Array<Record<string, unknown>> {
  return postMessage.mock.calls.flatMap(([message]) => {
    const candidate = message as { kind?: string; request?: Record<string, unknown> };
    return candidate.kind === "runtimeRequest" && candidate.request
      ? [candidate.request as Record<string, unknown>]
      : [];
  });
}

function requestsOfKind(kind: string): Array<Record<string, unknown>> {
  return runtimeRequests().filter((request) => request.kind === kind);
}

describe("analytics inspector and data health UI", () => {
  beforeEach(() => {
    postMessage.mockClear();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "data-grid-scroller" ? 1_200 : 0;
    });
  });

  it("computes pair analysis on demand and renders numeric and categorical charts", async () => {
    render(<App />);
    dispatch({ kind: "sessionOpened", offeredViewContextId: "snapshot:one", metadata, page, summaries });
    await screen.findByText("Milan, IT");
    postMessage.mockClear();

    const drawerToggle = screen.getByRole("button", { name: /Inspector/i });
    if (drawerToggle.getAttribute("aria-expanded") !== "true") fireEvent.click(drawerToggle);
    fireEvent.click(await screen.findByRole("tab", { name: "Compare" }));

    await waitFor(() => expect(requestsOfKind("getColumnPairAnalysis")).toHaveLength(1));
    const firstRequest = requestsOfKind("getColumnPairAnalysis")[0];
    expect(firstRequest).toMatchObject({ columnIds: ["c:0", "c:1"] });
    dispatch({
      ...numericPair,
      viewRequestId: firstRequest.viewRequestId,
      analysis: { ...numericPair.analysis, sampled: true, sampleSize: 50_000 }
    });
    expect((await screen.findAllByText("-0.420", { exact: false })).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Spearman/).length).toBeGreaterThan(0);
    expect(screen.getByRole("img", { name: /Binned scatter/ })).toBeInTheDocument();
    expect(screen.getByText(/bounded sample of 50,000 rows/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Second comparison column"), { target: { value: "c:2" } });
    await waitFor(() => expect(requestsOfKind("getColumnPairAnalysis")).toHaveLength(2));
    const secondRequest = requestsOfKind("getColumnPairAnalysis")[1];
    expect(secondRequest).toMatchObject({ columnIds: ["c:0", "c:2"] });
    dispatch({ ...categoricalPair, viewRequestId: secondRequest.viewRequestId });
    expect(await screen.findByRole("img", { name: /Grouped boxplot/ })).toBeInTheDocument();
    expect(screen.getByRole("table", { name: /Grouped numeric summary/ })).toBeInTheDocument();
    expect(screen.getAllByText("Berlin").length).toBeGreaterThan(0);
  });

  it("shows summary-derived health findings immediately and stages scanned suggestions", async () => {
    render(<App />);
    dispatch({ kind: "sessionOpened", offeredViewContextId: "snapshot:one", metadata, page, summaries });
    await screen.findByText("Milan, IT");
    postMessage.mockClear();

    const drawerToggle = screen.getByRole("button", { name: /Inspector/i });
    if (drawerToggle.getAttribute("aria-expanded") !== "true") fireEvent.click(drawerToggle);
    fireEvent.click(await screen.findByRole("tab", { name: "Health" }));

    expect(await screen.findByText(/All 10 non-missing values in "region" are identical\./)).toBeInTheDocument();
    await waitFor(() => expect(requestsOfKind("scanDataHealth")).toHaveLength(1));
    const request = requestsOfKind("scanDataHealth")[0];
    const healthResponse: DataHealthResponse = {
      kind: "dataHealth",
      revision: 0,
      viewRequestId: String(request.viewRequestId),
      findings: [
        {
          id: "health-case-city",
          kind: "caseInconsistency",
          severity: "warning",
          columnId: "c:2",
          column: "city",
          message: '"city" contains values that differ only by letter case.',
          count: 2,
          examples: ["Milan", "milan"],
          suggestedStep: {
            id: "health-case-city",
            kind: "lowerText",
            params: { columns: [{ id: "c:2", name: "city" }] }
          }
        }
      ],
      scannedRows: 10,
      sampled: false
    };
    dispatch(healthResponse);
    expect(await screen.findByText('"city" contains values that differ only by letter case.')).toBeInTheDocument();
    expect(screen.queryByText(/All 10 non-missing values in "region" are identical\./)).toBeNull();

    postMessage.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Stage draft step" }));
    await waitFor(() => expect(requestsOfKind("previewStep")).toHaveLength(1));
    expect(requestsOfKind("previewStep")[0]).toMatchObject({
      step: {
        id: "health-case-city",
        kind: "lowerText",
        params: { columns: [{ id: "c:2", name: "city" }] }
      }
    });
  });

  it("hides Compare and Health tabs without explicit analytics capabilities", () => {
    const restrictedMetadata: SessionMetadata = {
      ...metadata,
      capabilities: { ...metadata.capabilities, pairAnalysis: undefined, dataHealth: undefined }
    };
    const { unmount } = render(
      <SummaryPanel
        metadata={restrictedMetadata}
        summaries={summaries}
        schemaById={new Map(schema.map((column) => [column.id, column]))}
        activeView="column"
        onSelectView={() => undefined}
      />
    );
    expect(screen.queryByRole("tab", { name: "Compare" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Health" })).toBeNull();
    unmount();
    render(
      <SummaryPanel
        metadata={metadata}
        summaries={summaries}
        schemaById={new Map(schema.map((column) => [column.id, column]))}
        activeView="column"
        onSelectView={() => undefined}
      />
    );
    expect(screen.getByRole("tab", { name: "Compare" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Health" })).toBeInTheDocument();
  });
});

describe("grid conditional formatting and direct cell actions", () => {
  const renderGrid = (onRequestOperationIntent = vi.fn()) =>
    render(
      <DataGrid
        metadata={metadata}
        page={page}
        summaries={summaries}
        pageSize={200}
        defaultColumnWidth={190}
        insightsOnOpen={false}
        onPage={() => undefined}
        onSortColumn={() => undefined}
        onOpenFilter={() => undefined}
        onApplyCellFilter={() => undefined}
        onVisibleSummaryColumnsChange={() => undefined}
        onRequestOperationIntent={onRequestOperationIntent}
      />
    );

  it("toggles per-column numeric heatmaps and outlier highlights", () => {
    renderGrid();
    const summaryButton = screen.getByLabelText("Column actions for sales");
    const details = summaryButton.closest("details")!;
    fireEvent.click(summaryButton);
    const heatmap = within(details).getByRole("button", { name: "Numeric heatmap" });
    expect(heatmap).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(heatmap);
    const heated = document.querySelectorAll('[data-grid-column="0"][data-heatmap="true"]');
    expect(heated.length).toBeGreaterThan(0);
    expect((heated[0] as HTMLElement).style.getPropertyValue("--ow-heat-intensity")).not.toBe("");
    expect(document.querySelector('[data-grid-row="9"][data-grid-column="0"]')?.getAttribute("data-heatmap")).toBe(
      "true"
    );

    fireEvent.click(summaryButton);
    const outliers = within(details).getByRole("button", { name: "Highlight outliers" });
    fireEvent.click(outliers);
    expect(document.querySelector('[data-grid-row="9"][data-grid-column="0"]')?.getAttribute("data-outlier")).toBe(
      "true"
    );
    expect(
      document.querySelector('[data-grid-row="0"][data-grid-column="0"]')?.getAttribute("data-outlier")
    ).toBeNull();
  });

  it("exposes filter, exclude, replace, split, and by-example cell shortcuts", () => {
    const onRequestOperationIntent = vi.fn();
    renderGrid(onRequestOperationIntent);
    const cityCell = screen.getByRole("cell", { name: "Milan, IT" });
    fireEvent.contextMenu(cityCell);
    const menu = screen.getByRole("menu", { name: "Filter city by this cell" });
    expect(within(menu).getByRole("menuitem", { name: "Filter to value" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Exclude value" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Replace all occurrences" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Split column on delimiter" })).toBeEnabled();
    expect(within(menu).getByRole("menuitem", { name: "Use value in Transform by Example" })).toBeEnabled();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Replace all occurrences" }));
    expect(onRequestOperationIntent).toHaveBeenLastCalledWith({
      action: "open",
      operationKind: "findReplace",
      initialParams: {
        column: { id: "c:2", name: "city" },
        find: "Milan, IT",
        replacement: "",
        regex: false
      }
    });

    fireEvent.contextMenu(cityCell);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "Filter city by this cell" })).getByRole("menuitem", {
        name: "Split column on delimiter"
      })
    );
    expect(onRequestOperationIntent).toHaveBeenLastCalledWith({
      action: "open",
      operationKind: "splitTextColumns",
      initialParams: {
        column: { id: "c:2", name: "city" },
        delimiter: ",",
        newColumns: ["city_part_1", "city_part_2"]
      }
    });

    fireEvent.contextMenu(cityCell);
    fireEvent.click(
      within(screen.getByRole("menu", { name: "Filter city by this cell" })).getByRole("menuitem", {
        name: "Use value in Transform by Example"
      })
    );
    expect(onRequestOperationIntent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: "open",
        operationKind: "byExample",
        initialParams: expect.objectContaining({
          sourceColumns: [{ id: "c:2", name: "city" }],
          examples: [
            { inputs: ["Milan, IT"], output: "" },
            { inputs: [""], output: "" }
          ]
        })
      })
    );
  });

  it("prefills Transform by Example fields from initial parameters", () => {
    render(
      <ByExampleFields
        columns={[schema[2]]}
        initial={{
          sourceColumns: [{ id: "c:2", name: "city" }],
          newColumn: "city_example",
          examples: [
            { inputs: ["Milan"], output: "" },
            { inputs: ["Berlin"], output: "" }
          ]
        }}
      />
    );
    expect(screen.getByLabelText("Example 1 input city", { exact: true })).toHaveValue("Milan");
    expect(screen.getByLabelText("Example 2 input city", { exact: true })).toHaveValue("Berlin");
    expect(screen.getByLabelText("New column")).toHaveValue("city_example");
  });
});

describe("pipeline waterfall and shift debugger", () => {
  it("renders row-count waterfall, null-rate deltas, and overlaid histograms", () => {
    const pipeline = {
      sourceRows: 100,
      steps: [
        { stepId: "filter", stepIndex: 0, kind: "filterRows" as const, inputRows: 100, outputRows: 80 },
        { stepId: "fill", stepIndex: 1, kind: "fillMissingValues" as const, inputRows: 80, outputRows: 80 }
      ]
    };
    const shifts = [
      {
        columnId: "c:0",
        column: "sales",
        type: "float" as const,
        inputCount: 80,
        outputCount: 80,
        inputNullRate: 0.25,
        outputNullRate: 0,
        nullRateDelta: -0.25,
        inputDistribution: {
          kind: "numeric" as const,
          bins: [
            { min: 0, max: 5, count: 30 },
            { min: 5, max: 10, count: 30 }
          ]
        },
        outputDistribution: {
          kind: "numeric" as const,
          bins: [
            { min: 0, max: 5, count: 40 },
            { min: 5, max: 10, count: 40 }
          ]
        }
      }
    ];
    render(
      <StepInspectionPanel
        operationTitle="Fill missing values"
        pageSize={200}
        pipeline={pipeline}
        shifts={shifts}
        activeStepIndex={1}
        onClear={() => undefined}
      />
    );
    expect(screen.getByRole("heading", { name: "Pipeline row-count waterfall" })).toBeInTheDocument();
    expect(screen.getByText("100")).toBeInTheDocument();
    expect(screen.getByText("-20")).toBeInTheDocument();
    expect(screen.getByText("25.0% → 0%")).toBeInTheDocument();
    expect(screen.getByText("-25 pp")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /Before and after distribution of sales/ })).toBeInTheDocument();
    const current = document.querySelector('[data-waterfall-step="fill"]');
    expect(current).toHaveAttribute("aria-current", "step");
  });

  it("validates step-inspection pipeline and shift payloads", () => {
    const inputPage: GridPage = {
      ...page,
      rows: page.rows.slice(0, 1)
    };
    const response: StepInspectionResponse = {
      kind: "stepInspection",
      revision: 0,
      stepId: "filter",
      stepIndex: 0,
      inputPage,
      outputPage: inputPage,
      inputSchema: schema,
      outputSchema: schema,
      inputRowAxis: { kind: "positional", levelNames: [] },
      outputRowAxis: { kind: "positional", levelNames: [] },
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 0,
        cells: [],
        truncated: false
      },
      code: "# code",
      pipeline: {
        sourceRows: 10,
        steps: [{ stepId: "filter", stepIndex: 0, kind: "filterRows", inputRows: 10, outputRows: 9 }]
      },
      shifts: [
        {
          columnId: "c:0",
          column: "sales",
          type: "float",
          inputCount: 10,
          outputCount: 9,
          inputNullRate: 0.1,
          outputNullRate: 0,
          nullRateDelta: -0.1,
          inputDistribution: { kind: "numeric", bins: [{ min: 0, max: 1, count: 10 }] },
          outputDistribution: { kind: "numeric", bins: [{ min: 0, max: 1, count: 9 }] }
        }
      ]
    };
    expect(isOpenWranglerResponse(response)).toBe(true);
    expect(
      isOpenWranglerResponse({
        ...response,
        shifts: [{ ...response.shifts![0], nullRateDelta: 0.2 }]
      })
    ).toBe(false);
    expect(
      isOpenWranglerResponse({
        ...response,
        pipeline: { ...response.pipeline, steps: [{ ...response.pipeline!.steps[0], outputRows: -1 }] }
      })
    ).toBe(false);
  });
});

describe("health view accessibility contract", () => {
  it("renders summary findings without requiring a server scan response", async () => {
    const onStageStep = vi.fn<(step: TransformStep) => void>();
    render(
      <SummaryPanel
        metadata={metadata}
        summaries={summaries}
        schemaById={new Map(schema.map((column) => [column.id, column]))}
        activeView="health"
        dataHealth={undefined}
        dataHealthPending={false}
        onSelectView={() => undefined}
        onScanDataHealth={() => undefined}
        onStageHealthStep={onStageStep}
      />
    );
    expect(await screen.findByRole("heading", { name: "Data health" })).toBeInTheDocument();
    const regionCard = screen.getByText(/All 10 non-missing values in "region" are identical\./).closest("article")!;
    const stageButton = within(regionCard).getByRole("button", { name: "Stage draft step" });
    expect(stageButton).toBeEnabled();
    fireEvent.click(stageButton);
    expect(onStageStep).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "dropColumns",
        params: { columns: [{ id: "c:3", name: "region" }] }
      })
    );
  });
});
