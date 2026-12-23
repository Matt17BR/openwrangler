import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GridPage, SessionMetadata, TransformStep } from "../shared/protocol";

const webviewPostMessage = vi.hoisted(() => vi.fn());
vi.mock("../webviews/vscodeApi", () => ({
  vscode: {
    postMessage: webviewPostMessage,
    getState: () => undefined,
    setState: () => undefined
  }
}));

let App: (typeof import("../webviews/App"))["App"];

const metadata: SessionMetadata = {
  protocolVersion: 5,
  sessionId: "layout-session",
  revision: 0,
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
  shape: { rows: 2, columns: 3 },
  filteredShape: { rows: 2, columns: 3 },
  filterModel: { filters: [], sort: [] },
  steps: [],
  schema: [
    { id: "c:0", name: "city", position: 0, rawType: "String", type: "string", nullable: false },
    { id: "c:1", name: "sales", position: 1, rawType: "Float64", type: "float", nullable: true },
    { id: "c:2", name: "region", position: 2, rawType: "String", type: "string", nullable: false }
  ]
};

const page: GridPage = {
  offset: 0,
  limit: 200,
  totalRows: 2,
  columnIds: ["c:0", "c:1", "c:2"],
  rows: [
    {
      id: "r:0",
      rowNumber: 0,
      values: [
        { kind: "string", raw: "Milan", display: "Milan", isNull: false, isNaN: false },
        { kind: "number", raw: 20, display: "20", isNull: false, isNaN: false },
        { kind: "string", raw: "EMEA", display: "EMEA", isNull: false, isNaN: false }
      ]
    },
    {
      id: "r:1",
      rowNumber: 1,
      values: [
        { kind: "string", raw: "Paris", display: "Paris", isNull: false, isNaN: false },
        { kind: "number", raw: 10, display: "10", isNull: false, isNaN: false },
        { kind: "string", raw: "EMEA", display: "EMEA", isNull: false, isNaN: false }
      ]
    }
  ]
};

const emptyDiff = {
  addedRows: 0,
  removedRows: 0,
  addedColumns: [],
  removedColumns: [],
  changedCells: 0,
  cells: [],
  truncated: false
};

describe("App column layout", () => {
  beforeAll(async () => {
    ({ App } = await import("../webviews/App"));
  });

  beforeEach(() => webviewPostMessage.mockClear());
  afterEach(cleanup);

  it("pins and reorders columns in the grid and commits the display order as a selectColumns step", async () => {
    render(<App />);
    dispatchAppMessage({ kind: "sessionOpened", metadata, page, summaries: [] });
    const scroller = screen.getByTestId("data-grid-scroller");
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 900 });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    fireEvent(window, new Event("resize"));
    expect(headerOrder()).toEqual(["city", "sales", "region"]);

    fireEvent.click(screen.getByRole("button", { name: "Toggle schema rail" }));
    const rail = screen.getByRole("complementary", { name: "Schema rail" });
    fireEvent.click(within(rail).getByRole("button", { name: "Pin sales left" }));
    expect(headerOrder()).toEqual(["sales", "city", "region"]);
    expect(document.querySelector('th[data-column="sales"]')).toHaveAttribute("data-pinned", "true");
    expect(within(rail).getAllByRole("listitem")[0]).toHaveTextContent("sales");

    const cityItem = within(rail).getByText("city").closest("button")!;
    fireEvent.keyDown(cityItem, { key: "ArrowRight", altKey: true });
    expect(headerOrder()).toEqual(["sales", "region", "city"]);

    const commit = within(rail).getByRole("button", { name: "Commit order as step" });
    expect(commit).toBeEnabled();
    webviewPostMessage.mockClear();
    fireEvent.click(commit);
    const preview = lastRuntimeRequest("previewStep");
    expect(preview.step).toEqual({
      id: expect.stringMatching(/^selectColumns-/u),
      kind: "selectColumns",
      params: {
        columns: [
          { id: "c:1", name: "sales" },
          { id: "c:2", name: "region" },
          { id: "c:0", name: "city" }
        ]
      }
    });

    const draftStep = preview.step as TransformStep;
    dispatchAppMessage({
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep },
      page,
      diff: emptyDiff,
      code: "df = df.select(['sales', 'region', 'city'])"
    });
    const draftReview = await screen.findByRole("region", { name: "Draft review" });
    expect(within(draftReview).getByText("Select columns")).toBeVisible();
    expect(within(rail).getByRole("button", { name: "Commit order as step" })).toBeDisabled();

    webviewPostMessage.mockClear();
    fireEvent.click(within(draftReview).getByRole("button", { name: "Apply step" }));
    expect(lastRuntimeRequest("applyDraft")).toBeDefined();
    const reorderedSchema: SessionMetadata["schema"] = [
      { id: "c:1", name: "sales", position: 0, rawType: "Float64", type: "float", nullable: true },
      { id: "c:2", name: "region", position: 1, rawType: "String", type: "string", nullable: false },
      { id: "c:0", name: "city", position: 2, rawType: "String", type: "string", nullable: false }
    ];
    const reorderedPage: GridPage = {
      ...page,
      columnIds: ["c:1", "c:2", "c:0"],
      rows: page.rows.map((row) => ({
        ...row,
        values: [row.values[1]!, row.values[2]!, row.values[0]!]
      }))
    };
    dispatchAppMessage({
      kind: "planUpdated",
      action: "apply",
      revision: 2,
      metadata: {
        ...metadata,
        revision: 2,
        schema: reorderedSchema,
        steps: [draftStep],
        latestStepInputSchema: metadata.schema
      },
      page: reorderedPage,
      code: "df = df.select(['sales', 'region', 'city'])"
    });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Draft review" })).toBeNull());
    expect(within(rail).getByRole("button", { name: "Commit order as step" })).toBeDisabled();
  });
});

function headerOrder(): (string | undefined)[] {
  return [...document.querySelectorAll<HTMLElement>("th[data-column]")].map((header) => header.dataset.column);
}

interface PostedRuntimeRequest {
  kind: string;
  step: TransformStep;
}

function lastRuntimeRequest(kind: string): PostedRuntimeRequest {
  const requests = webviewPostMessage.mock.calls
    .map(([message]) => message as { kind?: string; request?: PostedRuntimeRequest })
    .filter((message) => message.kind === "runtimeRequest" && message.request?.kind === kind)
    .map((message) => message.request as PostedRuntimeRequest);
  const request = requests.at(-1);
  if (!request) throw new Error(`Expected a ${kind} runtime request.`);
  return request;
}

function dispatchAppMessage(data: unknown): void {
  act(() =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data:
          data && typeof data === "object" && "kind" in data && data.kind === "sessionOpened"
            ? { ...data, offeredViewContextId: `snapshot:${crypto.randomUUID()}` }
            : data,
        origin: window.location.origin
      })
    )
  );
}
