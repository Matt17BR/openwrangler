import { describe, expect, it, vi } from "vitest";
import type { OpenWranglerBridge } from "../extension/dataBridge";
import { SessionPersistenceStore } from "../extension/sessionPersistenceStore";
import { SessionRuntimeCleanup } from "../extension/sessionRuntimeCleanup";
import { SessionRuntimeEstablisher } from "../extension/sessionRuntimeEstablisher";
import { SessionRuntimeStateRestorer } from "../extension/sessionRuntimeStateRestorer";
import type {
  ColumnSchema,
  DataDiff,
  FilterModel,
  GridPage,
  OpenSessionRequest,
  OpenWranglerResponse,
  SessionBoundRequest,
  SessionMetadata,
  SessionOpenedResponse
} from "../shared/protocol";
import { isOpenWranglerResponse } from "../shared/protocolValidation";
import { responseMismatch, sessionOpenedResponseMismatch } from "../extension/sessionResponseValidation";
import { copySessionSource } from "../extension/files/safePythonDataExport";

const runtimeSessionId = "runtime-session";
const filterModel: FilterModel = { filters: [], sort: [] };
const schema: ColumnSchema[] = [
  { id: "column:a", name: "sales", position: 0, rawType: "Int64", type: "integer", nullable: false },
  { id: "column:b", name: "region", position: 1, rawType: "string", type: "string", nullable: true }
];
const metadata: SessionMetadata = {
  protocolVersion: 4,
  sessionId: runtimeSessionId,
  revision: 4,
  backend: "polars",
  mode: "editing",
  source: { kind: "file", label: "sales.csv", path: "/workspace/sales.csv" },
  capabilities: {
    editable: true,
    lazy: true,
    cancel: true,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: false
  },
  shape: { rows: 1, columns: 2 },
  filteredShape: { rows: 1, columns: 2 },
  schema,
  filterModel,
  steps: []
};
const page: GridPage = {
  offset: 0,
  limit: 10,
  totalRows: 1,
  columnIds: schema.map((column) => column.id),
  rows: [
    {
      id: "row:0",
      rowNumber: 0,
      values: [
        { kind: "integer", raw: 10, display: "10", isNull: false, isNaN: false },
        { kind: "string", raw: "west", display: "west", isNull: false, isNaN: false }
      ]
    }
  ]
};

describe("session response validation", () => {
  it("binds a Redo success to its exact attempt and one next revision", () => {
    const request: SessionBoundRequest = {
      kind: "redoStep",
      sessionId: runtimeSessionId,
      revision: 4,
      viewRequestId: "redo-current",
      offset: 0,
      limit: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const response: OpenWranglerResponse = {
      kind: "planUpdated",
      action: "redo",
      viewRequestId: "redo-current",
      revision: 5,
      metadata: { ...metadata, revision: 5, canRedo: false },
      page,
      code: "cleaned"
    };
    expect(responseMismatch(request, response, runtimeSessionId, schema)).toBeUndefined();
    expect(responseMismatch(request, { ...response, viewRequestId: "redo-old" }, runtimeSessionId, schema)).toBe(
      "runtime reported a different Redo request identity"
    );
    expect(responseMismatch(request, { ...response, action: "undo" }, runtimeSessionId, schema)).toBe(
      "runtime reported undo instead of redo"
    );
    expect(responseMismatch(request, { ...response, revision: 6 }, runtimeSessionId, schema)).toBe(
      "plan revision 6 did not follow 4"
    );
  });

  it("accepts one exact page and rejects every independent projection/correlation boundary", () => {
    const request = pageRequest();
    const response = pageResponse();
    expect(responseMismatch(request, response, runtimeSessionId, schema)).toBeUndefined();

    const cases: Array<[string, OpenWranglerResponse]> = [
      ["runtime returned summary", summaryResponse("page-request")],
      ["page correlation did not match", { ...response, viewRequestId: "other" }],
      ["page revision 5 did not match 4", { ...response, revision: 5 }],
      [
        "metadata named runtime session other instead of runtime-session",
        { ...response, metadata: { ...metadata, sessionId: "other" } }
      ],
      [
        "metadata revision 3 did not match response revision 4",
        { ...response, metadata: { ...metadata, revision: 3 } }
      ],
      [
        "page metadata schema changed without a revision",
        { ...response, metadata: { ...metadata, schema: schema.slice(0, 1) } }
      ],
      ["page offset 1 did not match 0", { ...response, page: { ...page, offset: 1 } }],
      ["page limit 11 did not match 10", { ...response, page: { ...page, limit: 11 } }],
      [
        "page column identities did not match the requested projection",
        { ...response, page: { ...page, columnIds: [schema[1]!.id, schema[0]!.id] } }
      ],
      [
        "page row width did not match its projected column identities",
        { ...response, page: { ...page, rows: [{ ...page.rows[0]!, values: page.rows[0]!.values.slice(0, 1) }] } }
      ]
    ];
    for (const [expected, candidate] of cases) {
      expect(responseMismatch(request, candidate, runtimeSessionId, schema)).toBe(expected);
    }
  });

  it("accepts only the exact known-total clamp while keeping unknown continuations exact", () => {
    const request = { ...pageRequest(), offset: 25 };
    const response = { ...pageResponse(), page: { ...page, offset: 1, rows: [] } };
    expect(responseMismatch(request, response, runtimeSessionId, schema)).toBeUndefined();
    for (const offset of [0, 2, 25]) {
      expect(
        responseMismatch(request, { ...response, page: { ...response.page, offset } }, runtimeSessionId, schema)
      ).toBe(`page offset ${offset} did not match 1`);
    }
    const empty = {
      ...response,
      metadata: { ...metadata, shape: { rows: 0, columns: 2 }, filteredShape: { rows: 0, columns: 2 } },
      page: { ...response.page, offset: 0, totalRows: 0 }
    };
    expect(responseMismatch(request, empty, runtimeSessionId, schema)).toBeUndefined();
    expect(responseMismatch({ ...request, offset: 1 }, response, runtimeSessionId, schema)).toBeUndefined();
    const continuationRequest = { ...request, limit: 1 };
    const continuation = {
      ...response,
      metadata: {
        ...metadata,
        backend: "pyspark" as const,
        mode: "viewing" as const,
        source: { kind: "notebookVariable" as const, variableName: "frame", label: "frame" },
        capabilities: {
          editable: false,
          lazy: false,
          cancel: false,
          exportCsv: false,
          exportParquet: false,
          notebookInsert: false
        },
        shape: { rows: null, columns: 2 },
        filteredShape: { rows: null, columns: 2 }
      },
      page: {
        ...page,
        offset: 25,
        limit: 1,
        totalRows: null,
        hasMore: true as const,
        rows: page.rows.map((row) => ({ ...row, id: "row:25", rowNumber: 25 }))
      }
    };
    expect(isOpenWranglerResponse(response)).toBe(true);
    expect(isOpenWranglerResponse(empty)).toBe(true);
    expect(isOpenWranglerResponse(continuation)).toBe(true);
    expect(responseMismatch(continuationRequest, continuation, runtimeSessionId, schema)).toBeUndefined();
    expect(
      responseMismatch(
        continuationRequest,
        {
          ...continuation,
          page: {
            ...continuation.page,
            offset: 1,
            rows: continuation.page.rows.map((row) => ({ ...row, id: "row:1", rowNumber: 1 }))
          }
        },
        runtimeSessionId,
        schema
      )
    ).toBe("page offset 1 did not match 25");
  });

  it("clamps differently sized inspection boundaries independently", () => {
    const request: SessionBoundRequest = {
      kind: "inspectStep",
      sessionId: runtimeSessionId,
      revision: 4,
      stepId: "drop",
      offset: 25,
      limit: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const response: OpenWranglerResponse = {
      kind: "stepInspection",
      revision: 4,
      stepId: "drop",
      stepIndex: 0,
      inputSchema: schema,
      outputSchema: schema,
      inputRowAxis: { kind: "positional", levelNames: [] },
      outputRowAxis: { kind: "positional", levelNames: [] },
      inputPage: { ...page, offset: 3, totalRows: 3, rows: [] },
      outputPage: { ...page, offset: 1, totalRows: 1, rows: [] },
      code: "cleaned",
      diff: {
        addedRows: 0,
        removedRows: 2,
        addedColumns: [],
        removedColumns: [],
        changedCells: 0,
        cells: [],
        truncated: true
      }
    };
    expect(isOpenWranglerResponse(response)).toBe(true);
    expect(responseMismatch(request, response, runtimeSessionId)).toBeUndefined();
    expect(
      responseMismatch(request, { ...response, outputPage: { ...response.outputPage, offset: 3 } }, runtimeSessionId)
    ).toBe("inspection output page offset 3 did not match 1");
  });

  it("binds summaries to the requested stable-column projection and confirmed schema", () => {
    const request: SessionBoundRequest = {
      kind: "getSummary",
      sessionId: runtimeSessionId,
      revision: 4,
      viewRequestId: "summary-request",
      filterModel,
      columnIds: [schema[1]!.id]
    };
    const summary = {
      columnId: schema[1]!.id,
      column: schema[1]!.name,
      type: schema[1]!.type,
      rawType: schema[1]!.rawType,
      totalCount: 1,
      nullCount: 0,
      nanCount: 0,
      topValues: []
    };
    const response: OpenWranglerResponse = {
      kind: "summary",
      revision: 4,
      viewRequestId: "summary-request",
      summaries: [summary]
    };

    expect(responseMismatch(request, response, runtimeSessionId, schema)).toBeUndefined();
    expect(responseMismatch(request, { ...response, summaries: [summary, summary] }, runtimeSessionId, schema)).toBe(
      "summary column identities did not match the requested projection"
    );
    expect(
      responseMismatch(request, { ...response, summaries: [{ ...summary, column: "wrong" }] }, runtimeSessionId, schema)
    ).toBe(`summary for ${schema[1]!.id} did not match the confirmed schema`);
  });

  it("binds Find matches to the correlated revision, confirmed schema, and requested scope", () => {
    const request: SessionBoundRequest = {
      kind: "findCells",
      sessionId: runtimeSessionId,
      revision: 4,
      viewRequestId: "find-request",
      filterModel,
      query: "west",
      matchCase: false,
      wholeCell: false,
      direction: "next",
      columnIds: [schema[1]!.id]
    };
    const response: OpenWranglerResponse = {
      kind: "cellsFound",
      revision: 4,
      viewRequestId: "find-request",
      matchCount: 1,
      match: { row: 0, columnId: schema[1]!.id, ordinal: 1 }
    };

    expect(responseMismatch(request, response, runtimeSessionId, schema)).toBeUndefined();
    expect(
      responseMismatch(
        request,
        { kind: "cellsFound", revision: 4, viewRequestId: "find-request", matchCount: 0 },
        runtimeSessionId
      )
    ).toBeUndefined();
    expect(responseMismatch(request, { ...response, viewRequestId: "other" }, runtimeSessionId, schema)).toBe(
      "find correlation did not match"
    );
    expect(responseMismatch(request, { ...response, revision: 5 }, runtimeSessionId, schema)).toBe(
      "find revision 5 did not match 4"
    );
    expect(responseMismatch(request, response, runtimeSessionId)).toBe(
      "find validation is missing the confirmed schema"
    );
    expect(
      responseMismatch(
        request,
        { ...response, match: { row: 0, columnId: "column:gone", ordinal: 1 } },
        runtimeSessionId,
        schema
      )
    ).toBe("find matched a column outside the schema");
    expect(
      responseMismatch(
        request,
        { ...response, match: { row: 0, columnId: schema[0]!.id, ordinal: 1 } },
        runtimeSessionId,
        schema
      )
    ).toBe("find matched a column outside the requested scope");
  });

  it("validates mutation action, revision, metadata, projection, and diff identities", () => {
    const request: SessionBoundRequest = {
      kind: "applyDraft",
      sessionId: runtimeSessionId,
      revision: 3,
      offset: 0,
      limit: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const response: OpenWranglerResponse = {
      kind: "planUpdated",
      action: "apply",
      revision: 4,
      metadata,
      page,
      code: "# applied"
    };
    expect(responseMismatch(request, response, runtimeSessionId)).toBeUndefined();
    expect(responseMismatch(request, { ...response, action: "undo" }, runtimeSessionId)).toBe(
      "runtime reported undo instead of apply"
    );
    expect(responseMismatch(request, { ...response, revision: 3 }, runtimeSessionId)).toBe(
      "plan revision 3 did not follow 3"
    );

    const previewRequest: SessionBoundRequest = {
      kind: "previewStep",
      sessionId: runtimeSessionId,
      revision: 3,
      step: { id: "drop", kind: "dropColumns", params: { columns: [{ id: "column:a", name: "sales" }] } },
      offset: 0,
      limit: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const diff: DataDiff = {
      addedRows: 0,
      removedRows: 0,
      addedColumns: [],
      removedColumns: [],
      changedCells: 1,
      cells: [{ rowNumber: 0, columnId: "missing", column: "missing", before: null, after: null }],
      truncated: false
    };
    const preview: OpenWranglerResponse = {
      kind: "stepPreview",
      revision: 4,
      metadata,
      page,
      diff,
      code: "# preview"
    };
    expect(responseMismatch(previewRequest, preview, runtimeSessionId)).toBe(
      "diff cell named unknown output column identity missing"
    );
  });

  it("retains view correlation on errors/cancellation and exact export/close facts", () => {
    const request = pageRequest();
    expect(
      responseMismatch(
        request,
        { kind: "error", code: "failed", message: "failed", recoverable: true, viewRequestId: "other" },
        runtimeSessionId,
        schema
      )
    ).toBe("error did not retain view request page-request");
    expect(
      responseMismatch(
        request,
        { kind: "cancelled", targetRequestId: "page", viewRequestId: "other" },
        runtimeSessionId
      )
    ).toBe("cancellation did not retain view request page-request");

    const exportRequest: SessionBoundRequest = {
      kind: "exportData",
      sessionId: runtimeSessionId,
      revision: 4,
      path: "/tmp/export.csv",
      options: { format: "csv", delimiter: ",", quoteChar: '"', encoding: "utf-8", header: true }
    };
    expect(
      responseMismatch(
        exportRequest,
        { kind: "dataExported", revision: 4, path: "/tmp/other.csv", format: "csv", shape: { rows: 1, columns: 2 } },
        runtimeSessionId
      )
    ).toBe("runtime reported a different export path");
    expect(
      responseMismatch(
        { kind: "closeSession", sessionId: runtimeSessionId, revision: 4 },
        { kind: "sessionClosed", sessionId: "other" },
        runtimeSessionId
      )
    ).toBe("runtime acknowledged session other instead of runtime-session");
  });

  it("binds runnable-script success to the exact request revision", () => {
    const request: SessionBoundRequest = {
      kind: "generateRunnableScript",
      sessionId: runtimeSessionId,
      revision: 4
    };
    const response = { kind: "runnableScript" as const, revision: 4, code: "clean_data <- function(df) df\n" };
    expect(responseMismatch(request, response, runtimeSessionId, schema)).toBeUndefined();
    expect(responseMismatch(request, { ...response, revision: 5 }, runtimeSessionId, schema)).toBe(
      "runnable-script revision 5 did not match 4"
    );
    expect(
      responseMismatch(
        request,
        { kind: "dataExported", revision: 4, path: "/tmp/out.csv", format: "csv", shape: { rows: 1, columns: 2 } },
        runtimeSessionId,
        schema
      )
    ).toBe("runtime returned dataExported");
  });

  it("validates the initial page plus strict requested session, backend, mode, and source", () => {
    const request: OpenSessionRequest = {
      kind: "openSession",
      source: metadata.source,
      requestedSessionId: runtimeSessionId,
      backend: "polars",
      mode: "editing",
      pageSize: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const response: SessionOpenedResponse = { kind: "sessionOpened", metadata, page, summaries: [] };
    expect(sessionOpenedResponseMismatch(request, response, true)).toBeUndefined();
    expect(
      sessionOpenedResponseMismatch(request, {
        ...response,
        metadata: { ...metadata, source: { ...metadata.source, label: "other" } }
      })
    ).toBe("metadata reported a different immutable source");

    const cases: Array<[string, SessionOpenedResponse]> = [
      [
        "metadata named runtime session other instead of requested session runtime-session",
        { ...response, metadata: { ...metadata, sessionId: "other" } }
      ],
      [
        "metadata reported backend pandas instead of requested backend polars",
        { ...response, metadata: { ...metadata, backend: "pandas" } }
      ],
      [
        "metadata reported mode viewing instead of requested mode editing",
        { ...response, metadata: { ...metadata, mode: "viewing" } }
      ],
      [
        "metadata reported a different immutable source",
        { ...response, metadata: { ...metadata, source: { ...metadata.source, label: "other" } } }
      ],
      ["metadata reported invalid revision -1", { ...response, metadata: { ...metadata, revision: -1 } }],
      ["page offset 1 did not match 0", { ...response, page: { ...page, offset: 1 } }]
    ];
    for (const [expected, candidate] of cases) {
      expect(sessionOpenedResponseMismatch(request, candidate, true)).toBe(expected);
    }
    const rResponse: SessionOpenedResponse = {
      ...response,
      metadata: { ...metadata, backend: "r", rLibrary: "collapse", rDataframeFlavor: "r.data.frame" }
    };
    expect(
      sessionOpenedResponseMismatch({ ...request, backend: "r", rLibrary: "collapse" }, rResponse, true)
    ).toBeUndefined();
    expect(sessionOpenedResponseMismatch({ ...request, backend: "r", rLibrary: "dplyr" }, rResponse, true)).toContain(
      "instead of requested library dplyr"
    );
    expect(sessionOpenedResponseMismatch({ ...request, backend: "r" }, rResponse)).toContain(
      "instead of requested library base"
    );
    const pageRequest: SessionBoundRequest = {
      kind: "getPage",
      sessionId: runtimeSessionId,
      revision: metadata.revision,
      viewRequestId: "r-library",
      filterModel: metadata.filterModel,
      offset: 0,
      limit: page.limit,
      columnOffset: 0,
      columnLimit: 2
    };
    const rPage: OpenWranglerResponse = {
      kind: "page",
      metadata: rResponse.metadata,
      page,
      revision: metadata.revision,
      viewRequestId: "r-library"
    };
    expect(responseMismatch(pageRequest, rPage, runtimeSessionId, schema, rResponse.metadata)).toBeUndefined();
    expect(responseMismatch(pageRequest, rPage, runtimeSessionId, schema, { backend: "r", rLibrary: "base" })).toBe(
      "metadata changed the confirmed R library"
    );
  });

  it("pins the selected DuckDB connection through source copies and runtime opening", () => {
    const selection = { kind: "variable" as const, name: "connection" };
    const source = copySessionSource({
      kind: "notebookVariable",
      label: "frame",
      variableName: "frame",
      duckdbConnection: selection
    });
    selection.name = "replacement";
    const request: OpenSessionRequest = {
      kind: "openSession",
      source,
      backend: "duckdb",
      mode: "viewing",
      pageSize: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const response: SessionOpenedResponse = {
      kind: "sessionOpened",
      metadata: { ...metadata, backend: "duckdb", mode: "viewing", source: copySessionSource(source) },
      page,
      summaries: []
    };
    expect(source.duckdbConnection).toEqual({ kind: "variable", name: "connection" });
    expect(sessionOpenedResponseMismatch(request, response)).toBeUndefined();
    for (const duckdbConnection of [undefined, selection, { kind: "default" as const }]) {
      expect(
        sessionOpenedResponseMismatch(request, {
          ...response,
          metadata: { ...response.metadata, source: { ...source, duckdbConnection } }
        })
      ).toBe("metadata reported a different immutable source");
    }
  });

  it("publishes a JSON-roundtripped Parquet open when undefined optional source fields are omitted", async () => {
    const request: OpenSessionRequest = {
      kind: "openSession",
      source: {
        kind: "file",
        label: "sales.parquet",
        path: "/workspace/sales.parquet",
        uri: "file:///workspace/sales.parquet",
        variableName: undefined,
        duckdbConnection: undefined,
        importOptions: undefined
      },
      backend: "polars",
      mode: "editing",
      pageSize: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const runtimeResponse = JSON.parse(
      JSON.stringify({
        kind: "sessionOpened",
        metadata: { ...metadata, revision: 0, source: request.source },
        page: { ...page, limit: 10 },
        summaries: []
      })
    ) as SessionOpenedResponse;
    const delegate: OpenWranglerBridge = { request: vi.fn(async () => runtimeResponse) };
    const result = await new SessionRuntimeEstablisher(
      new SessionRuntimeCleanup(() => true),
      new SessionRuntimeStateRestorer(),
      new SessionPersistenceStore()
    ).establish(delegate, request, undefined, undefined, {
      isCoordinatorAvailable: () => true,
      executeSessionRequest: vi.fn(async () => {
        throw new Error("The established session should not dispatch another request.");
      })
    });

    expect(result).toMatchObject({
      established: true,
      response: { kind: "sessionOpened", metadata: { source: request.source } },
      session: { openRequest: { source: request.source } }
    });
    expect(delegate.request).toHaveBeenCalledOnce();
  });

  it("canonicalizes undefined duckdbSchema and duckdbTable import options", () => {
    const request: OpenSessionRequest = {
      kind: "openSession",
      source: {
        kind: "file",
        label: "warehouse.duckdb",
        path: "/workspace/warehouse.duckdb",
        importOptions: { duckdbSchema: undefined, duckdbTable: undefined }
      },
      backend: "duckdb",
      mode: "viewing",
      pageSize: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const response: SessionOpenedResponse = {
      kind: "sessionOpened",
      metadata: {
        ...metadata,
        backend: "duckdb",
        mode: "viewing",
        source: {
          kind: "file",
          label: "warehouse.duckdb",
          path: "/workspace/warehouse.duckdb",
          importOptions: {}
        }
      },
      page: { ...page, limit: 10 },
      summaries: []
    };
    expect(sessionOpenedResponseMismatch(request, response)).toBeUndefined();
  });

  it("normalizes undefined nested import options without weakening present source values", () => {
    const request: OpenSessionRequest = {
      kind: "openSession",
      source: {
        kind: "file",
        label: "sales.csv",
        path: "/workspace/sales.csv",
        importOptions: {
          delimiter: ",",
          encoding: "utf-8",
          quoteChar: undefined,
          hasHeader: undefined,
          lineEnding: undefined
        }
      },
      backend: "polars",
      mode: "editing",
      pageSize: 10,
      columnOffset: 0,
      columnLimit: 2
    };
    const response: SessionOpenedResponse = {
      kind: "sessionOpened",
      metadata: {
        ...metadata,
        source: JSON.parse(JSON.stringify(request.source)) as SessionMetadata["source"]
      },
      page,
      summaries: []
    };

    expect(sessionOpenedResponseMismatch(request, response, true)).toBeUndefined();
    for (const lineEnding of ["lf", "cr"] as const) {
      const explicitRequest = {
        ...request,
        source: { ...request.source, importOptions: { ...request.source.importOptions, lineEnding } }
      };
      const explicitResponse = {
        ...response,
        metadata: {
          ...response.metadata,
          source: JSON.parse(JSON.stringify(explicitRequest.source)) as SessionMetadata["source"]
        }
      };
      expect(sessionOpenedResponseMismatch(explicitRequest, explicitResponse, true)).toBeUndefined();
      expect(sessionOpenedResponseMismatch(explicitRequest, response, true)).toBe(
        "metadata reported a different immutable source"
      );
      expect(
        sessionOpenedResponseMismatch(
          explicitRequest,
          {
            ...explicitResponse,
            metadata: {
              ...explicitResponse.metadata,
              source: {
                ...explicitResponse.metadata.source,
                importOptions: {
                  ...explicitResponse.metadata.source.importOptions,
                  lineEnding: lineEnding === "cr" ? "lf" : "cr"
                }
              }
            }
          },
          true
        )
      ).toBe("metadata reported a different immutable source");
    }

    expect(
      sessionOpenedResponseMismatch(request, {
        ...response,
        metadata: {
          ...response.metadata,
          source: { ...response.metadata.source, importOptions: { delimiter: ";", encoding: "utf-8" } }
        }
      })
    ).toBe("metadata reported a different immutable source");
  });
});

function pageRequest(): Extract<SessionBoundRequest, { kind: "getPage" }> {
  return {
    kind: "getPage",
    sessionId: runtimeSessionId,
    revision: 4,
    viewRequestId: "page-request",
    offset: 0,
    limit: 10,
    columnOffset: 0,
    columnLimit: 2,
    filterModel
  };
}

function pageResponse(): Extract<OpenWranglerResponse, { kind: "page" }> {
  return { kind: "page", revision: 4, viewRequestId: "page-request", metadata, page };
}

function summaryResponse(viewRequestId: string): Extract<OpenWranglerResponse, { kind: "summary" }> {
  return { kind: "summary", revision: 4, viewRequestId, summaries: [] };
}
