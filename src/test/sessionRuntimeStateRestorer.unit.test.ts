import { isOpenWranglerResponse } from "../shared/protocolValidation";
import { describe, expect, it, vi } from "vitest";
import type {
  DataBackend,
  FilterModel,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionMetadata,
  TransformStep
} from "../shared/protocol";
import { decodePersistedSession } from "../extension/sessionPersistence";
import type { BridgeRequestOptions, OpenWranglerBridge } from "../extension/dataBridge";
import {
  RuntimeStateRestoreError,
  SessionRuntimeStateRestorer,
  initialViewingState,
  reconcileViewingState,
  type RuntimeSessionState
} from "../extension/sessionRuntimeStateRestorer";

const emptyFilter: FilterModel = { filters: [], sort: [] };
const schema: SessionMetadata["schema"] = [
  { id: "c:value", name: "value", position: 0, rawType: "Int64", type: "integer", nullable: false }
];

describe("SessionRuntimeStateRestorer", () => {
  it.each(["preview", "apply", "draft"] as const)(
    "reports the correlated cause and replay request when %s fails",
    async (phase) => {
      const steps: TransformStep[] = ["first", "second"].map((id) => ({
        id,
        kind: "roundNumber",
        params: { column: { id: "c:value", name: "value" }, decimals: 1 }
      }));
      const draft: TransformStep = { ...steps[0], id: "replacement" };
      const requests: OpenWranglerRequest[] = [];
      let confirmed: TransformStep[] = [];
      let pending: TransformStep | undefined;
      const cause = "The selected field no longer exists.";
      const delegate = bridge(async (request) => {
        requests.push(request);
        if (request.kind === "previewStep") pending = request.step;
        if (
          (phase === "preview" && request.kind === "previewStep" && pending?.id === "second") ||
          (phase === "apply" && request.kind === "applyDraft" && pending?.id === "second") ||
          (phase === "draft" && request.kind === "previewStep" && pending?.id === "replacement")
        ) {
          return {
            kind: "error",
            code: "engine_error",
            message: cause,
            detail: "PRIVATE_TRACEBACK",
            recoverable: true,
            sessionId: "runtime-session"
          };
        }
        if (request.kind === "previewStep")
          return previewResponse(
            request,
            metadata({ revision: request.revision + 1, steps: confirmed, draftStep: pending })
          );
        if (request.kind === "applyDraft" && pending) {
          confirmed = [...confirmed, pending];
          pending = undefined;
          return planResponse(request, metadata({ revision: request.revision + 1, steps: confirmed }));
        }
        throw new Error(`Unexpected diagnostic replay request: ${request.kind}`);
      });
      const session = runtimeSession(delegate);
      const error = await new SessionRuntimeStateRestorer()
        .restoreCleaningState(
          session,
          { steps, ...(phase === "draft" ? { draftStep: draft, draftReplacesStepId: "first" } : {}) },
          0,
          1
        )
        .catch((failure: unknown) => failure);

      expect(error).toBeInstanceOf(RuntimeStateRestoreError);
      expect((error as Error).message).toContain(cause);
      expect((error as Error).message).toContain(
        phase === "draft"
          ? "restore the draft cleaning step"
          : `${phase === "preview" ? "replay" : "apply replayed"} cleaning step 2`
      );
      expect((error as Error).message).not.toContain("PRIVATE_TRACEBACK");
      expect(session.runtimeRevision).toBe(phase === "preview" ? 2 : phase === "apply" ? 3 : 4);
      expect(session.metadata.steps).toEqual(phase === "draft" ? steps : steps.slice(0, 1));
      expect(requests).toHaveLength(phase === "preview" ? 3 : phase === "apply" ? 4 : 5);
      if (phase === "draft") expect(requests.at(-1)).toMatchObject({ replaceStepId: "first" });
    }
  );

  it("bounds the runtime cause without splitting a Unicode character or including detail", async () => {
    const delegate = bridge(async () => ({
      kind: "error",
      code: "engine_error",
      message: "Cannot bind: " + "😀".repeat(2_000) + "UNRETAINED_TAIL",
      detail: "PRIVATE_TRACEBACK",
      recoverable: true
    }));
    const error = await new SessionRuntimeStateRestorer()
      .restoreCleaningState(
        runtimeSession(delegate),
        {
          steps: [],
          draftStep: { id: "draft", kind: "dropColumns", params: { columns: [{ id: "c:value", name: "value" }] } }
        },
        0,
        1
      )
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(RuntimeStateRestoreError);
    const message = (error as Error).message;
    expect(message).toContain("Cannot bind: 😀");
    expect(message).toContain("[truncated]");
    expect(Buffer.byteLength(message, "utf8")).toBeLessThan(4_096 + 128);
    expect(message).toBe(Buffer.from(message, "utf8").toString("utf8"));
    expect(message).not.toMatch(/PRIVATE_TRACEBACK|UNRETAINED_TAIL/u);
  });

  it("keeps a mismatched draft-view response out of the restore diagnostic", async () => {
    const requests: OpenWranglerRequest[] = [];
    const session = runtimeSession(
      bridge(async (request) => {
        requests.push(request);
        return {
          kind: "error",
          code: "engine_error",
          message: "PRIVATE_OTHER_CAUSE",
          sessionId: "PRIVATE_OTHER_RUNTIME",
          recoverable: true
        };
      })
    );
    const before = session.metadata;
    await expect(
      new SessionRuntimeStateRestorer().restoreCleaningState(
        session,
        {
          steps: [],
          draftStep: { id: "draft", kind: "dropColumns", params: { columns: [{ id: "c:value", name: "value" }] } },
          draftBaseFilterModel: emptyFilter
        },
        0,
        1
      )
    ).rejects.toMatchObject({ message: "Open Wrangler could not validate the saved draft view." });
    expect(requests.map((request) => request.kind)).toEqual(["getPage"]);
    expect(session.metadata).toBe(before);
  });

  it("replays exact committed steps and restores a draft against its nonempty confirmed base view", async () => {
    const groupStep: TransformStep = {
      id: "group",
      kind: "groupBy",
      params: {
        keys: [{ id: "c:value", name: "value" }],
        aggregations: [{ column: { id: "c:value", name: "value" }, operation: "sum", alias: "total" }]
      }
    };
    const exampleStep: TransformStep = {
      id: "example",
      kind: "byExample",
      params: {
        sourceColumns: [{ id: "c:step:group:0", name: "total" }],
        newColumn: "label",
        examples: [
          { inputs: [1], output: "one" },
          { inputs: [2], output: "two" }
        ],
        program: { kind: "column", column: { id: "c:step:group:0", name: "total" } },
        warnings: [],
        candidateCount: 1
      }
    };
    const draftStep: TransformStep = {
      id: "round",
      kind: "roundNumber",
      params: { column: { id: "c:step:group:0", name: "total" }, decimals: 1 }
    };
    const draftBaseFilter: FilterModel = {
      logic: "and",
      filters: [
        {
          column: "total",
          type: "integer",
          predicates: [{ kind: "predicate", operator: "gte", value: 2 }]
        }
      ],
      sort: [{ column: "total", direction: "desc", nulls: "last" }]
    };
    const requests: OpenWranglerRequest[] = [];
    const confirmedViews: BridgeRequestOptions["confirmedView"][] = [];
    let confirmedSteps: TransformStep[] = [];
    let pendingStep: TransformStep | undefined;
    let currentFilter = emptyFilter;
    const delegate = bridge(async (request, options) => {
      if (request.kind === "previewStep" || request.kind === "applyDraft") confirmedViews.push(options?.confirmedView);
      requests.push(request);
      if (request.kind === "previewStep") {
        pendingStep = request.step;
        const next = metadata({
          revision: request.revision + 1,
          steps: confirmedSteps,
          draftStep: request.step,
          draftReplacesStepId: request.replaceStepId,
          filterModel: currentFilter
        });
        return previewResponse(request, next);
      }
      if (request.kind === "applyDraft") {
        if (!pendingStep) throw new Error("Expected a pending step.");
        confirmedSteps = [...confirmedSteps, pendingStep];
        pendingStep = undefined;
        const next = metadata({ revision: request.revision + 1, steps: confirmedSteps, filterModel: currentFilter });
        return planResponse(request, next);
      }
      if (request.kind === "getPage") {
        currentFilter = request.filterModel;
        return pageResponse(
          request,
          metadata({ revision: request.revision, steps: confirmedSteps, filterModel: currentFilter })
        );
      }
      throw new Error(`Unexpected restore request: ${request.kind}`);
    });
    const session = runtimeSession(delegate);
    session.viewChangeEpoch = 9;
    const inheritedView = {
      filterModel: draftBaseFilter,
      schema: [{ ...schema[0]!, name: "retired" }],
      viewChangeEpoch: 7
    };
    session.draftBaseView = inheritedView;
    const restorer = new SessionRuntimeStateRestorer();

    await restorer.restoreCleaningState(
      session,
      {
        steps: [groupStep, exampleStep],
        draftStep,
        draftBaseFilterModel: draftBaseFilter
      },
      0,
      1
    );

    expect(requests.map((request) => request.kind)).toEqual([
      "previewStep",
      "applyDraft",
      "previewStep",
      "applyDraft",
      "getPage",
      "previewStep"
    ]);
    expect(
      requests
        .filter(
          (request): request is Extract<OpenWranglerRequest, { kind: "previewStep" }> => request.kind === "previewStep"
        )
        .map((request) => request.step)
    ).toEqual([groupStep, exampleStep, draftStep]);
    expect(requests.find((request) => request.kind === "getPage")).toMatchObject({
      filterModel: draftBaseFilter
    });
    expect(confirmedViews).toEqual([
      ...Array.from({ length: 4 }, () => ({ filterModel: emptyFilter, viewChangeEpoch: 9 })),
      { filterModel: draftBaseFilter, viewChangeEpoch: 7 }
    ]);
    expect(session).toMatchObject({
      runtimeRevision: 5,
      metadata: { steps: [groupStep, exampleStep], draftStep, filterModel: draftBaseFilter },
      draftBaseView: { filterModel: draftBaseFilter, schema, viewChangeEpoch: 7 },
      viewChangeEpoch: 9,
      draftPresentation: { warnings: [], beforeSchema: schema }
    });
    expect(session.draftBaseView).not.toBe(inheritedView);
    expect(session.draftBaseView?.schema).toBe(schema);
  });

  it("replays persisted Formula strings verbatim while leaving legacy numeric replay unchanged", async () => {
    const formula = (id: string, value: number | string): TransformStep => ({
      id,
      kind: "formula",
      params: { leftColumn: { id: "c:value", name: "value" }, operator: "add", newColumn: id, value }
    });
    const committed = [formula("exact", "9007199254740993"), formula("legacy", 2 ** 60)];
    const draft = formula("draft", "1152921504606846976");
    const persisted: unknown = JSON.parse(
      JSON.stringify({ backend: "pandas", cleaning: { steps: committed, draftStep: draft } })
    );
    const decoded = decodePersistedSession(persisted);
    expect(decoded).toBeDefined();
    if (!decoded) return;
    const wireSteps: unknown[] = [];
    let steps: TransformStep[] = [];
    let pending: TransformStep | undefined;
    const delegate = bridge(async (request) => {
      if (request.kind === "previewStep") {
        wireSteps.push(JSON.parse(JSON.stringify(request.step)));
        pending = request.step;
        return previewResponse(request, metadata({ revision: request.revision + 1, steps, draftStep: pending }));
      }
      if (request.kind === "applyDraft") {
        if (!pending) throw new Error("Expected the pending Formula step.");
        steps = [...steps, pending];
        pending = undefined;
        return planResponse(request, metadata({ revision: request.revision + 1, steps }));
      }
      throw new Error(`Unexpected Formula replay request: ${request.kind}`);
    });
    const session = runtimeSession(delegate);
    await new SessionRuntimeStateRestorer().restoreCleaningState(session, decoded.cleaning, 0, 1);
    expect(wireSteps).toEqual([...committed, draft]);
    expect(session.metadata.steps).toEqual(committed);
    expect(session.metadata.draftStep).toEqual(draft);
    expect(typeof session.metadata.steps[0].params.value).toBe("string");
    expect(typeof session.metadata.steps[1].params.value).toBe("number");
  });

  it("falls back from an invalid saved view to one empty confirmed view", async () => {
    const savedFilter: FilterModel = {
      filters: [],
      sort: [{ column: "removed", direction: "asc", nulls: "last" }]
    };
    const requestedFilters: FilterModel[] = [];
    const delegate = bridge(async (request) => {
      if (request.kind !== "getPage") throw new Error(`Unexpected restore request: ${request.kind}`);
      requestedFilters.push(request.filterModel);
      if (request.filterModel === savedFilter) {
        return {
          kind: "error",
          code: "engine_error",
          message: "The saved view is stale.",
          recoverable: true,
          sessionId: request.sessionId,
          viewRequestId: request.viewRequestId
        };
      }
      return pageResponse(request, metadata({ revision: request.revision, filterModel: request.filterModel }));
    });
    const session = runtimeSession(delegate);

    const page = await new SessionRuntimeStateRestorer().restoreViewingState(
      session,
      {
        filterModel: savedFilter,
        columnWidths: new Map([["removed", 260]]),
        selectedColumnId: "removed",
        viewport: { firstVisibleRow: 40, scrollLeft: 120 }
      },
      100,
      0,
      1
    );

    expect(page.page.offset).toBe(0);
    expect(requestedFilters).toEqual([savedFilter, emptyFilter]);
    expect(session.viewState).toEqual({
      filterModel: emptyFilter,
      columnWidths: new Map(),
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    });
  });

  it.each([0, 8])("restores a later draft view without inventing another live epoch: %s", async (currentEpoch) => {
    const savedFilter: FilterModel = { filters: [], sort: [{ column: "value", direction: "desc", nulls: "last" }] };
    const delegate = bridge(async (request) => {
      if (request.kind !== "getPage") throw new Error("Expected the saved viewing request.");
      return pageResponse(request, metadata({ filterModel: request.filterModel }));
    });
    const session = runtimeSession(delegate);
    session.draftBaseView = { filterModel: emptyFilter, schema, viewChangeEpoch: 0 };
    session.viewChangeEpoch = currentEpoch;
    const restorer = new SessionRuntimeStateRestorer();
    await restorer.restoreOneViewingState(
      session,
      { ...session.viewState, filterModel: savedFilter },
      10,
      0,
      1,
      "saved"
    );
    expect(session.viewChangeEpoch).toBe(currentEpoch || 1);
    expect(session.draftBaseView?.viewChangeEpoch).toBe(0);
    await restorer.restoreOneViewingState(
      session,
      { ...session.viewState, filterModel: savedFilter },
      10,
      0,
      1,
      "saved"
    );
    expect(session.viewChangeEpoch).toBe(currentEpoch || 1);
  });

  it("bounds a shrunken saved viewport to the final page without issuing profile work", async () => {
    const offsets: number[] = [];
    const returnedOffsets: number[] = [];
    const reducedMetadata = metadata({
      shape: { rows: 120, columns: 1 },
      filteredShape: { rows: 120, columns: 1 }
    });
    const delegate = bridge(async (request) => {
      if (request.kind !== "getPage") throw new Error(`Unexpected restore request: ${request.kind}`);
      offsets.push(request.offset);
      const response = pageResponse(request, reducedMetadata, 120);
      expect(isOpenWranglerResponse(response)).toBe(true);
      returnedOffsets.push(response.page.offset);
      return response;
    });
    const session = runtimeSession(delegate, reducedMetadata);

    const page = await new SessionRuntimeStateRestorer().restoreOneViewingState(
      session,
      {
        filterModel: emptyFilter,
        columnWidths: new Map([
          ["c:value", 240],
          ["removed", 300]
        ]),
        selectedColumnId: "c:value",
        viewport: { firstVisibleRow: 450, scrollLeft: 30 }
      },
      100,
      0,
      1,
      "saved"
    );

    expect(offsets).toEqual([400, 100]);
    expect(returnedOffsets).toEqual([120, 100]);
    expect(page.page.offset).toBe(100);
    expect(session.viewState).toEqual({
      filterModel: emptyFilter,
      columnWidths: new Map([["c:value", 240]]),
      selectedColumnId: "c:value",
      viewport: { firstVisibleRow: 119, scrollLeft: 30 }
    });
  });

  it("rebuilds nearby PySpark page anchors progressively", async () => {
    const offsets: number[] = [];
    const sparkMetadata = metadata({
      backend: "pyspark",
      mode: "viewing",
      shape: { rows: null, columns: 1 },
      filteredShape: { rows: null, columns: 1 }
    });
    const delegate = bridge(async (request) => {
      if (request.kind !== "getPage") throw new Error(`Unexpected restore request: ${request.kind}`);
      offsets.push(request.offset);
      return pageResponse(request, sparkMetadata, null);
    });
    const session = runtimeSession(delegate, sparkMetadata);

    await new SessionRuntimeStateRestorer().restoreOneViewingState(
      session,
      {
        filterModel: emptyFilter,
        columnWidths: new Map([["c:value", 200]]),
        viewport: { firstVisibleRow: 250, scrollLeft: 7 }
      },
      100,
      0,
      1,
      "saved"
    );

    expect(offsets).toEqual([0, 100, 200]);
    expect(session.viewState.viewport).toEqual({ firstVisibleRow: 250, scrollLeft: 7 });
  });

  it("bounds distant PySpark viewport replay to one page", async () => {
    const offsets: number[] = [];
    const sparkMetadata = metadata({
      backend: "pyspark",
      mode: "viewing",
      shape: { rows: null, columns: 1 },
      filteredShape: { rows: null, columns: 1 }
    });
    const delegate = bridge(async (request) => {
      if (request.kind !== "getPage") throw new Error(`Unexpected restore request: ${request.kind}`);
      offsets.push(request.offset);
      return pageResponse(request, sparkMetadata, null);
    });
    const session = runtimeSession(delegate, sparkMetadata);

    await new SessionRuntimeStateRestorer().restoreOneViewingState(
      session,
      {
        filterModel: emptyFilter,
        columnWidths: new Map(),
        viewport: { firstVisibleRow: 2_000, scrollLeft: 11 }
      },
      100,
      0,
      1,
      "saved"
    );

    expect(offsets).toEqual([0]);
    expect(session.viewState.viewport).toEqual({ firstVisibleRow: 0, scrollLeft: 11 });
  });

  it("requires an exact view when recovery cannot safely fall back", async () => {
    const delegate = bridge(vi.fn());
    const session = runtimeSession(delegate);

    await expect(
      new SessionRuntimeStateRestorer().restoreRuntimeState(
        session,
        { backend: "polars", cleaning: { steps: [] } },
        100,
        0,
        1,
        undefined,
        true
      )
    ).rejects.toThrow(RuntimeStateRestoreError);
    expect(delegate.request).not.toHaveBeenCalled();
  });

  it("checks candidate freshness after a response before mutating restored state", async () => {
    const nextMetadata = metadata({ revision: 0, filterModel: emptyFilter });
    const delegate = bridge(async (request) => {
      if (request.kind !== "getPage") throw new Error(`Unexpected restore request: ${request.kind}`);
      return pageResponse(request, nextMetadata);
    });
    const session = runtimeSession(delegate);
    const metadataBeforeRestore = session.metadata;
    let checks = 0;

    await expect(
      new SessionRuntimeStateRestorer().restoreOneViewingState(
        session,
        { filterModel: emptyFilter, columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } },
        100,
        0,
        1,
        "saved",
        undefined,
        () => {
          checks += 1;
          if (checks === 2) throw new Error("superseded");
        }
      )
    ).rejects.toThrow("superseded");

    expect(checks).toBe(2);
    expect(session.runtimeRevision).toBe(0);
    expect(session.metadata).toBe(metadataBeforeRestore);
  });

  it("reconciles presentation fields against the confirmed schema and row bound", () => {
    const confirmed = metadata({ filteredShape: { rows: 2, columns: 1 } });
    expect(
      reconcileViewingState(
        {
          filterModel: emptyFilter,
          columnWidths: new Map([
            ["c:value", 200],
            ["removed", 300]
          ]),
          columnOrder: ["removed", "c:value"],
          pinnedColumnIds: ["removed"],
          selectedColumnId: "removed",
          viewport: { firstVisibleRow: 9, scrollLeft: 17 }
        },
        confirmed
      )
    ).toEqual({
      filterModel: confirmed.filterModel,
      columnWidths: new Map([["c:value", 200]]),
      viewport: { firstVisibleRow: 1, scrollLeft: 17 }
    });
  });

  it("preserves valid reordered and pinned columns when reconciling presentation fields", () => {
    const confirmed = metadata({
      shape: { rows: 2, columns: 2 },
      filteredShape: { rows: 2, columns: 2 },
      schema: [
        { id: "c:value", name: "value", position: 0, rawType: "Int64", type: "integer", nullable: false },
        { id: "c:other", name: "other", position: 1, rawType: "String", type: "string", nullable: false }
      ]
    });
    expect(
      reconcileViewingState(
        {
          filterModel: emptyFilter,
          columnWidths: new Map(),
          columnOrder: ["removed", "c:other", "c:value"],
          pinnedColumnIds: ["removed", "c:other"],
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        },
        confirmed
      )
    ).toEqual({
      filterModel: confirmed.filterModel,
      columnWidths: new Map(),
      columnOrder: ["c:other", "c:value"],
      pinnedColumnIds: ["c:other"],
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    });
  });
});

function runtimeSession(delegate: OpenWranglerBridge, confirmed = metadata()): RuntimeSessionState {
  return {
    publicId: "public-session",
    runtimeId: confirmed.sessionId,
    runtimeRevision: confirmed.revision,
    delegate,
    metadata: confirmed,
    code: "",
    viewState: initialViewingState(confirmed)
  };
}

function bridge(request: OpenWranglerBridge["request"]): OpenWranglerBridge {
  return { request };
}

function metadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  const backend: DataBackend = overrides.backend ?? "polars";
  return {
    protocolVersion: 4,
    sessionId: "runtime-session",
    revision: 0,
    backend,
    mode: overrides.mode ?? "editing",
    source: { kind: "file", label: "sample.csv", path: "/workspace/sample.csv" },
    capabilities: {
      editable: backend !== "pyspark",
      lazy: backend !== "pyspark",
      cancel: backend !== "pyspark",
      exportCsv: backend !== "pyspark",
      exportParquet: backend !== "pyspark",
      notebookInsert: false
    },
    shape: { rows: 10, columns: 1 },
    filteredShape: { rows: 10, columns: 1 },
    schema,
    filterModel: emptyFilter,
    steps: [],
    ...overrides
  };
}

function pageResponse(
  request: Extract<OpenWranglerRequest, { kind: "getPage" }>,
  confirmed: SessionMetadata,
  totalRows: number | null = confirmed.filteredShape.rows
): Extract<OpenWranglerResponse, { kind: "page" }> {
  const next = { ...confirmed, revision: request.revision, filterModel: request.filterModel };
  return {
    kind: "page",
    revision: request.revision,
    viewRequestId: request.viewRequestId,
    metadata: next,
    page:
      totalRows === null
        ? {
            offset: request.offset,
            limit: request.limit,
            totalRows: null,
            hasMore: true,
            columnIds: next.schema
              .slice(request.columnOffset, request.columnOffset + request.columnLimit)
              .map((column) => column.id),
            rows: []
          }
        : {
            offset: Math.min(request.offset, totalRows),
            limit: request.limit,
            totalRows,
            columnIds: next.schema
              .slice(request.columnOffset, request.columnOffset + request.columnLimit)
              .map((column) => column.id),
            rows: []
          }
  };
}

function previewResponse(
  request: Extract<OpenWranglerRequest, { kind: "previewStep" }>,
  confirmed: SessionMetadata
): Extract<OpenWranglerResponse, { kind: "stepPreview" }> {
  return {
    kind: "stepPreview",
    revision: confirmed.revision,
    metadata: confirmed,
    page: projectedPage(request, confirmed),
    diff: {
      addedRows: 0,
      removedRows: 0,
      addedColumns: [],
      removedColumns: [],
      changedCells: 0,
      cells: [],
      truncated: false
    },
    code: `# preview ${request.step.id}`
  };
}

function planResponse(
  request: Extract<OpenWranglerRequest, { kind: "applyDraft" }>,
  confirmed: SessionMetadata
): Extract<OpenWranglerResponse, { kind: "planUpdated" }> {
  return {
    kind: "planUpdated",
    action: "apply",
    revision: confirmed.revision,
    metadata: confirmed,
    page: projectedPage(request, confirmed),
    code: "# applied"
  };
}

function projectedPage(
  request: { offset: number; limit: number; columnOffset: number; columnLimit: number },
  confirmed: SessionMetadata
) {
  const totalRows = confirmed.filteredShape.rows;
  if (totalRows === null) throw new Error("This projected-page fixture requires an exact row count.");
  return {
    offset: request.offset,
    limit: request.limit,
    totalRows,
    columnIds: confirmed.schema
      .slice(request.columnOffset, request.columnOffset + request.columnLimit)
      .map((column) => column.id),
    rows: []
  };
}
