import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FilterModel, GridPage, SessionMetadata, TransformStep } from "../shared/protocol";

const webviewPostMessage = vi.hoisted(() => vi.fn());
vi.mock("../webviews/vscodeApi", () => ({
  vscode: {
    postMessage: webviewPostMessage,
    getState: () => undefined,
    setState: () => undefined
  }
}));

let App: (typeof import("../webviews/App"))["App"];

const viewFilter: FilterModel["filters"][number] = {
  column: "city",
  type: "string",
  logic: "and",
  predicates: [{ kind: "predicate", operator: "contains", value: "a" }]
};
const viewSort: FilterModel["sort"][number] = {
  column: "sales",
  direction: "desc",
  nulls: "last"
};
const filterModel: FilterModel = {
  logic: "and",
  filters: [viewFilter],
  sort: [viewSort]
};

const metadata: SessionMetadata = {
  protocolVersion: 4,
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
  shape: { rows: 3, columns: 2 },
  filteredShape: { rows: 2, columns: 2 },
  filterModel,
  steps: [],
  schema: [
    { id: "c:0", name: "city", position: 0, rawType: "String", type: "string", nullable: false },
    { id: "c:1", name: "sales", position: 1, rawType: "Float64", type: "float", nullable: true }
  ]
};

const page: GridPage = {
  offset: 0,
  limit: 200,
  totalRows: 2,
  columnIds: ["c:0", "c:1"],
  rows: [
    {
      id: "r:0",
      rowNumber: 0,
      values: [
        { kind: "string", raw: "Milan", display: "Milan", isNull: false, isNaN: false },
        { kind: "number", raw: 20, display: "20", isNull: false, isNaN: false }
      ]
    },
    {
      id: "r:1",
      rowNumber: 1,
      values: [
        { kind: "string", raw: "Paris", display: "Paris", isNull: false, isNaN: false },
        { kind: "number", raw: 10, display: "10", isNull: false, isNaN: false }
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

describe("App viewing query promotion", () => {
  beforeAll(async () => {
    ({ App } = await import("../webviews/App"));
  });

  beforeEach(() => webviewPostMessage.mockClear());
  afterEach(() => cleanup());

  it("promotes active filters into a draft filterRows step and clears only filters after apply", async () => {
    render(<App />);
    dispatchAppMessage({ kind: "sessionOpened", metadata, page, summaries: [] });
    webviewPostMessage.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Promote filters" }));
    const preview = lastRuntimeRequest("previewStep");
    expect(preview.step).toEqual({
      id: expect.stringMatching(/^filterRows-/u),
      kind: "filterRows",
      params: {
        filterModel: {
          logic: "and",
          filters: [{ ...viewFilter, column: { id: "c:0", name: "city" } }],
          sort: []
        }
      }
    });

    const draftStep = preview.step as TransformStep;
    dispatchAppMessage({
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep },
      page,
      diff: emptyDiff,
      code: "df = df.filter(pl.col('city').str.contains('a'))"
    });
    const draftReview = await screen.findByRole("region", { name: "Draft review" });
    expect(within(draftReview).getByText("Filter rows")).toBeVisible();

    webviewPostMessage.mockClear();
    fireEvent.click(within(draftReview).getByRole("button", { name: "Apply step" }));
    expect(lastRuntimeRequest("applyDraft")).toBeDefined();

    const applied: SessionMetadata = {
      ...metadata,
      revision: 2,
      steps: [draftStep],
      latestStepInputSchema: metadata.schema
    };
    webviewPostMessage.mockClear();
    dispatchAppMessage({
      kind: "planUpdated",
      action: "apply",
      revision: 2,
      metadata: applied,
      page,
      code: "df = df.filter(pl.col('city').str.contains('a'))"
    });

    const clearPage = lastRuntimeRequest("getPage");
    expect(clearPage.filterModel).toEqual({ logic: "and", filters: [], sort: [viewSort] });
    confirmPage(clearPage, applied);

    const bar = screen.getByRole("region", { name: "Viewing filters" });
    await waitFor(() => expect(within(bar).getByText("No active filters")).toBeVisible());
    expect(within(bar).queryByRole("button", { name: /^Remove /u })).not.toBeInTheDocument();
    expect(within(bar).getByRole("group", { name: "Active viewing sort" })).toHaveTextContent(
      "1. sales: descending, nulls last"
    );
    expect(within(bar).getByRole("button", { name: "Promote filters" })).toBeDisabled();
    expect(within(bar).getByRole("button", { name: "Promote sort" })).toBeEnabled();
  });

  it("promotes active sorts into a draft sortRows step and clears only sorts after apply", async () => {
    render(<App />);
    dispatchAppMessage({ kind: "sessionOpened", metadata, page, summaries: [] });
    webviewPostMessage.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Promote sort" }));
    const preview = lastRuntimeRequest("previewStep");
    expect(preview.step).toEqual({
      id: expect.stringMatching(/^sortRows-/u),
      kind: "sortRows",
      params: {
        rules: [{ column: { id: "c:1", name: "sales" }, direction: "desc", nulls: "last" }]
      }
    });

    const draftStep = preview.step as TransformStep;
    dispatchAppMessage({
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep },
      page,
      diff: emptyDiff,
      code: "df = df.sort('sales', descending=True, nulls_last=True)"
    });
    const draftReview = await screen.findByRole("region", { name: "Draft review" });
    expect(within(draftReview).getByText("Sort rows")).toBeVisible();

    webviewPostMessage.mockClear();
    fireEvent.click(within(draftReview).getByRole("button", { name: "Apply step" }));
    expect(lastRuntimeRequest("applyDraft")).toBeDefined();

    const applied: SessionMetadata = {
      ...metadata,
      revision: 2,
      steps: [draftStep],
      latestStepInputSchema: metadata.schema
    };
    webviewPostMessage.mockClear();
    dispatchAppMessage({
      kind: "planUpdated",
      action: "apply",
      revision: 2,
      metadata: applied,
      page,
      code: "df = df.sort('sales', descending=True, nulls_last=True)"
    });

    const clearPage = lastRuntimeRequest("getPage");
    expect(clearPage.filterModel).toEqual({ logic: "and", filters: [viewFilter], sort: [] });
    confirmPage(clearPage, applied);

    const bar = screen.getByRole("region", { name: "Viewing filters" });
    await waitFor(() => expect(within(bar).queryByRole("group", { name: "Active viewing sort" })).toBeNull());
    expect(within(bar).getByRole("button", { name: 'Remove contains "a" filter from city' })).toBeVisible();
    expect(within(bar).getByRole("button", { name: "Promote filters" })).toBeEnabled();
    expect(within(bar).getByRole("button", { name: "Promote sort" })).toBeDisabled();
  });

  it("keeps the viewing sort when a promoted sort draft is discarded", async () => {
    render(<App />);
    dispatchAppMessage({ kind: "sessionOpened", metadata, page, summaries: [] });
    webviewPostMessage.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Promote sort" }));
    const preview = lastRuntimeRequest("previewStep");
    const draftStep = preview.step as TransformStep;
    dispatchAppMessage({
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep },
      page,
      diff: emptyDiff,
      code: "df = df.sort('sales', descending=True, nulls_last=True)"
    });
    const draftReview = await screen.findByRole("region", { name: "Draft review" });

    webviewPostMessage.mockClear();
    fireEvent.click(within(draftReview).getByRole("button", { name: "Discard" }));
    expect(lastRuntimeRequest("discardDraft")).toBeDefined();
    dispatchAppMessage({
      kind: "planUpdated",
      action: "discard",
      revision: 2,
      metadata: { ...metadata, revision: 2 },
      page,
      code: "def clean_data(df):\n    return df"
    });

    expect(runtimeRequests("getPage")).toHaveLength(0);
    const bar = screen.getByRole("region", { name: "Viewing filters" });
    expect(within(bar).getByRole("group", { name: "Active viewing sort" })).toHaveTextContent(
      "1. sales: descending, nulls last"
    );
    expect(within(bar).getByRole("button", { name: "Promote sort" })).toBeEnabled();
  });

  it("accepts command palette filter promotion only for the exact displayed session and revision", () => {
    render(<App />);
    dispatchAppMessage({ kind: "sessionOpened", metadata, page, summaries: [] });
    webviewPostMessage.mockClear();

    dispatchAppMessage({
      kind: "editorAction",
      action: "promoteViewFilters",
      expectedSessionId: metadata.sessionId,
      expectedRevision: metadata.revision + 1
    });
    dispatchAppMessage({
      kind: "editorAction",
      action: "promoteViewFilters",
      expectedSessionId: "other-session",
      expectedRevision: metadata.revision
    });
    expect(runtimeRequests("previewStep")).toHaveLength(0);

    dispatchAppMessage({
      kind: "editorAction",
      action: "promoteViewFilters",
      expectedSessionId: metadata.sessionId,
      expectedRevision: metadata.revision
    });
    expect(lastRuntimeRequest("previewStep").step).toMatchObject({
      kind: "filterRows",
      params: { filterModel: { filters: [{ column: { id: "c:0", name: "city" } }] } }
    });
  });

  it("accepts command palette sort promotion for the exact displayed session and revision", () => {
    render(<App />);
    dispatchAppMessage({ kind: "sessionOpened", metadata, page, summaries: [] });
    webviewPostMessage.mockClear();

    dispatchAppMessage({
      kind: "editorAction",
      action: "promoteViewSort",
      expectedSessionId: metadata.sessionId,
      expectedRevision: metadata.revision
    });
    const request = lastRuntimeRequest("previewStep");
    expect(request.step).toMatchObject({
      kind: "sortRows",
      params: { rules: [{ column: { id: "c:1", name: "sales" }, direction: "desc", nulls: "last" }] }
    });
  });
});

interface PostedRuntimeRequest {
  kind: string;
  step: TransformStep;
  filterModel: FilterModel;
  viewRequestId: string;
}

function runtimeRequests(kind: string): PostedRuntimeRequest[] {
  return webviewPostMessage.mock.calls
    .map(([message]) => message as { kind?: string; request?: PostedRuntimeRequest })
    .filter((message) => message.kind === "runtimeRequest" && message.request?.kind === kind)
    .map((message) => message.request as PostedRuntimeRequest);
}

function lastRuntimeRequest(kind: string): PostedRuntimeRequest {
  const request = runtimeRequests(kind).at(-1);
  if (!request) throw new Error(`Expected a ${kind} runtime request.`);
  return request;
}

function confirmPage(request: PostedRuntimeRequest, sourceMetadata: SessionMetadata = metadata): void {
  dispatchAppMessage({
    kind: "page",
    revision: sourceMetadata.revision,
    viewRequestId: request.viewRequestId,
    metadata: { ...sourceMetadata, filterModel: request.filterModel },
    page
  });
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
