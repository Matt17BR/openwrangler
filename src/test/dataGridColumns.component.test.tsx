import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { ColumnSchema, GridPage, SessionMetadata } from "../shared/protocol";
import type { GridViewState } from "../shared/viewState";
import { DataGrid } from "../webviews/grid/DataGrid";

const schema: ColumnSchema[] = [
  { id: "c:a", name: "alpha", position: 0, rawType: "String", type: "string", nullable: false },
  { id: "c:b", name: "beta", position: 1, rawType: "String", type: "string", nullable: false },
  { id: "c:c", name: "gamma", position: 2, rawType: "String", type: "string", nullable: false },
  { id: "c:d", name: "delta", position: 3, rawType: "String", type: "string", nullable: false }
];

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "grid-session",
  revision: 1,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "orders.csv", path: "/workspace/orders.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false
  },
  shape: { rows: 1, columns: 4 },
  filteredShape: { rows: 1, columns: 4 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema
};

const page: GridPage = {
  offset: 0,
  limit: 200,
  totalRows: 1,
  columnIds: schema.map((column) => column.id),
  rows: [
    {
      id: "r:0",
      rowNumber: 0,
      values: ["a", "b", "c", "d"].map((display) => ({
        kind: "string",
        raw: display,
        display,
        isNull: false,
        isNaN: false
      }))
    }
  ]
};

function GridHarness() {
  const [viewState, setViewState] = useState<GridViewState>({
    columnWidths: new Map(),
    viewport: { firstVisibleRow: 0, scrollLeft: 0 }
  });
  return (
    <DataGrid
      metadata={metadata}
      page={page}
      summaries={[]}
      pageSize={200}
      defaultColumnWidth={190}
      insightsOnOpen={false}
      viewState={viewState}
      onViewStateChange={setViewState}
      onPage={() => undefined}
      onSortColumn={() => undefined}
      onOpenFilter={() => undefined}
      onVisibleSummaryColumnsChange={() => undefined}
    />
  );
}

const headerOrder = () =>
  [...document.querySelectorAll<HTMLElement>("th[data-column]")].map((header) => header.dataset.column);

function sizeGrid(width = 900, height = 400) {
  const scroller = screen.getByTestId("data-grid-scroller");
  Object.defineProperty(scroller, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: height });
  fireEvent(window, new Event("resize"));
}

afterEach(cleanup);

describe("DataGrid column organization", () => {
  it("pins and unpins columns from the header menu", () => {
    render(<GridHarness />);
    sizeGrid();
    expect(headerOrder()).toEqual(["alpha", "beta", "gamma", "delta"]);

    const betaMenu = screen.getByLabelText("Column actions for beta").closest("details")!;
    fireEvent.click(within(betaMenu).getByRole("button", { name: "Pin left" }));
    expect(headerOrder()).toEqual(["beta", "alpha", "gamma", "delta"]);
    const pinnedHeader = document.querySelector<HTMLElement>('th[data-column="beta"]')!;
    expect(pinnedHeader).toHaveAttribute("data-pinned", "true");
    expect(pinnedHeader).toHaveAttribute("data-grid-column", "0");
    expect(pinnedHeader.style.left).toBe("58px");
    expect(document.querySelector<HTMLElement>('td[data-pinned="true"]')).toBeVisible();
    expect(document.querySelector<HTMLElement>('td[data-pinned="true"]')).toHaveStyle({ "--ow-pinned-left": "58px" });

    const pinnedMenu = screen.getByLabelText("Column actions for beta").closest("details")!;
    fireEvent.click(within(pinnedMenu).getByRole("button", { name: "Unpin" }));
    expect(headerOrder()).toEqual(["alpha", "beta", "gamma", "delta"]);
    expect(document.querySelector('th[data-column="beta"]')).not.toHaveAttribute("data-pinned");
  });

  it("keeps pinned columns mounted when horizontal scroll virtualizes unpinned columns", () => {
    const view: GridViewState = {
      columnWidths: new Map(),
      pinnedColumnIds: ["c:a"],
      viewport: { firstVisibleRow: 0, scrollLeft: 900 }
    };
    render(
      <DataGrid
        metadata={metadata}
        page={page}
        summaries={[]}
        pageSize={200}
        defaultColumnWidth={190}
        insightsOnOpen={false}
        viewState={view}
        onPage={() => undefined}
        onSortColumn={() => undefined}
        onOpenFilter={() => undefined}
        onVisibleSummaryColumnsChange={() => undefined}
      />
    );
    sizeGrid();
    expect(headerOrder()).toContain("alpha");
    expect(headerOrder()).not.toContain("beta");
    expect(headerOrder()).toContain("delta");
    expect(document.querySelector('th[data-column="alpha"]')).toHaveAttribute("data-pinned", "true");
    expect(document.querySelector('th[data-column="delta"]')).not.toHaveAttribute("data-pinned");
  });

  it("reorders columns from the header menu and Alt+Arrow keys", () => {
    render(<GridHarness />);
    sizeGrid();

    const gammaMenu = screen.getByLabelText("Column actions for gamma").closest("details")!;
    fireEvent.click(within(gammaMenu).getByRole("button", { name: "Move left" }));
    expect(headerOrder()).toEqual(["alpha", "gamma", "beta", "delta"]);
    expect(document.querySelector('th[data-column="gamma"]')).toHaveAttribute("data-grid-column", "1");

    const alphaHeader = document.querySelector<HTMLElement>('th[data-column="alpha"]')!;
    fireEvent.keyDown(alphaHeader, { key: "ArrowLeft", altKey: true });
    expect(headerOrder()).toEqual(["alpha", "gamma", "beta", "delta"]);

    const alphaMenu = screen.getByLabelText("Column actions for alpha").closest("details")!;
    expect(within(alphaMenu).getByRole("button", { name: "Move left" })).toBeDisabled();
    const firstGammaHeader = document.querySelector<HTMLElement>('th[data-column="gamma"]')!;
    fireEvent.keyDown(firstGammaHeader, { key: "ArrowRight", altKey: true });
    expect(headerOrder()).toEqual(["alpha", "beta", "gamma", "delta"]);
    const gammaHeader = document.querySelector<HTMLElement>('th[data-column="gamma"]')!;
    fireEvent.keyDown(gammaHeader, { key: "ArrowLeft", altKey: true });
    expect(headerOrder()).toEqual(["alpha", "gamma", "beta", "delta"]);
    fireEvent.keyDown(gammaHeader, { key: "ArrowLeft", altKey: true });
    expect(headerOrder()).toEqual(["gamma", "alpha", "beta", "delta"]);
  });

  it("keeps pin and move actions disabled while view controls are disabled", () => {
    render(
      <DataGrid
        metadata={metadata}
        page={page}
        summaries={[]}
        pageSize={200}
        defaultColumnWidth={190}
        insightsOnOpen={false}
        viewControlsDisabled={true}
        viewControlsDisabledReason="View controls are unavailable while inspecting an applied step."
        onPage={() => undefined}
        onSortColumn={() => undefined}
        onOpenFilter={() => undefined}
        onVisibleSummaryColumnsChange={() => undefined}
      />
    );
    sizeGrid();
    const betaMenu = screen.getByLabelText("Column actions for beta").closest("details")!;
    expect(within(betaMenu).getByRole("button", { name: "Pin left" })).toBeDisabled();
    expect(within(betaMenu).getByRole("button", { name: "Move left" })).toBeDisabled();
    expect(within(betaMenu).getByRole("button", { name: "Move right" })).toBeDisabled();
  });
});
