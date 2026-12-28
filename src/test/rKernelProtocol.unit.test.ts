import { afterEach, describe, expect, it, vi } from "vitest";
import { R_KERNEL_MAX_CUSTOM_CODE_BYTES, type RKernelGroupByStep } from "../extension/r/rRuntimeProtocol";
import {
  R_KERNEL_TRANSPORT_VERSION,
  decodeTestRKernelResponseJson as decodeRKernelResponseJson,
  encodeTestRKernelRequest as encodeRKernelRequest,
  legacyParsedRequest,
  type LegacyRKernelRequest as RKernelRequest
} from "./rKernelProtocolTestCompat";
import { R_FRAME_CONTRACT_LIMITS } from "../extension/r/rFrameContract";
import { R_DEPENDENCY_PACKAGE_NAMES } from "../extension/r/rDependencyRequirements";
import { RKernelDiagnosticError } from "../extension/r/rKernelTransport";
import { MAX_VIEW_VALUE_TEXT_CHARACTERS } from "../shared/viewValueLimits";
import { rCsvExportOptions, rParquetExportOptions } from "./rExportTestOptions";
import {
  byExampleStep,
  emptyView,
  exportChunkRequestId,
  exportCloseRequestId,
  exportId,
  exportRequestId,
  inspectOutputRequestId,
  inspectRequestId,
  inspectionWirePage,
  longDerivedColumnId,
  minimalByExampleFramePage,
  minimalCastFloatFramePage,
  minimalCloneFramePage,
  minimalColumnValue,
  minimalDatasetStats,
  minimalFramePage,
  minimalLowerFramePage,
  minimalProjectedLowerFramePage,
  minimalRenameDiff,
  minimalSummary,
  minimalTextLengthFramePage,
  openRequest,
  openRequestId,
  pageRequestId,
  pageWindow,
  previewRequestId,
  renameStep,
  sessionId,
  sortRule,
  statsRequestId,
  summaryRequestId,
  valuesRequestId,
  setOpenNotebookDocuments
} from "./rKernelTransportTestSupport";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setOpenNotebookDocuments();
});

describe("native R kernel protocol", () => {
  it("retains bounded native dependency facts and rejects untrusted requirement metadata", () => {
    const requirement = {
      packageName: "arrow",
      minimumVersion: "23.0.1.1",
      observedVersion: "22.0.0",
      namespaceAvailable: true,
      missingExports: ["read_parquet"]
    };
    const error = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: openRequestId,
      kind: "error",
      code: "missing_package",
      message: "Install arrow in the selected R runtime.",
      recoverable: true,
      requirements: [requirement, { packageName: "clock", namespaceAvailable: false }]
    };
    const decoded = decodeRKernelResponseJson(JSON.stringify(error), openRequestId);
    expect(decoded).toEqual(error);
    if (decoded.kind !== "error") throw new Error("Expected a dependency diagnostic.");
    expect(new RKernelDiagnosticError(decoded).diagnostic.requirements).toEqual(error.requirements);
    expect(Object.isFrozen(decoded.requirements)).toBe(true);
    expect(Object.isFrozen(decoded.requirements?.[0]?.missingExports)).toBe(true);
    expect(() => decodeRKernelResponseJson(JSON.stringify({ ...error, code: "runtime_error" }), openRequestId)).toThrow(
      "Only an R missing-package diagnostic"
    );
    const malformed = [
      null,
      [],
      requirement,
      Array.from({ length: R_DEPENDENCY_PACKAGE_NAMES.length + 1 }, () => requirement),
      [requirement, requirement],
      [{ ...requirement, packageName: "unreviewed" }],
      [{ ...requirement, packageName: "tibble" }],
      [{ ...requirement, namespaceAvailable: "true" }],
      [{ ...requirement, minimumVersion: null }],
      [{ ...requirement, observedVersion: "" }],
      [{ ...requirement, observedVersion: "1".repeat(65) }],
      [{ ...requirement, observedVersion: "1.0;system('command')" }],
      [{ ...requirement, missingExports: [] }],
      [{ ...requirement, missingExports: ["read_parquet", "read_parquet"] }],
      [{ ...requirement, missingExports: Array.from({ length: 33 }, (_, index) => `export${index}`) }],
      [{ ...requirement, missingExports: ["x".repeat(129)] }],
      [{ ...requirement, missingExports: ["read_parquet\n"] }],
      [{ ...requirement, path: "/untrusted/library" }]
    ];
    for (const requirements of malformed) {
      expect(() => decodeRKernelResponseJson(JSON.stringify({ ...error, requirements }), openRequestId)).toThrow(
        "malformed R dependency requirements"
      );
    }
    expect(
      decodeRKernelResponseJson(
        JSON.stringify({
          ...error,
          requirements: R_DEPENDENCY_PACKAGE_NAMES.map((packageName) => ({
            packageName,
            namespaceAvailable: true,
            minimumVersion: "1".repeat(64),
            missingExports: Array.from({ length: 32 }, (_, index) => `x${index}`.padEnd(128, "x"))
          }))
        }),
        openRequestId
      )
    ).toMatchObject({ kind: "error" });
  });

  it("requires a known library on open and refuses library changes on ordinary pages", () => {
    const request = openRequest();
    const opened = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: openRequestId,
      kind: "page",
      sessionId,
      exportFormats: ["csv"],
      page: minimalFramePage()
    };
    for (const library of ["base", "dplyr", "data.table", "collapse"] as const) {
      expect(legacyParsedRequest({ ...request, payload: { ...request.payload, library } })).toMatchObject({
        payload: { library }
      });
      expect(
        decodeRKernelResponseJson(JSON.stringify({ ...opened, library }), openRequestId, { expectExportFormats: true })
      ).toMatchObject({ library });
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify({ ...opened, exportFormats: undefined, library }), openRequestId)
      ).toThrow("invalid fields");
    }
    for (const library of [undefined, null, "pandas", "", {}]) {
      expect(() =>
        encodeRKernelRequest({ ...request, payload: { ...request.payload, library } } as RKernelRequest)
      ).toThrow();
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify({ ...opened, library }), openRequestId, { expectExportFormats: true })
      ).toThrow();
    }
  });

  it("requires exact distinct counts and top values in R summaries", () => {
    const topValues = Array.from({ length: 10 }, (_, index) => ({ value: String(index), count: 134 }));
    const summary = {
      ...minimalSummary(),
      type: "float",
      rawType: "double",
      totalCount: 120_002,
      nullCount: 1,
      nanCount: 1,
      distinctCount: 900,
      numeric: { min: 0, max: 899, mean: 449.5 },
      topValues,
      visualization: { kind: "numeric", bins: [{ min: 0, max: 899, count: 120_000 }] }
    };
    const decode = (value: unknown) =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: summaryRequestId,
          kind: "summary",
          sessionId,
          summaries: [value]
        }),
        summaryRequestId
      );
    for (const type of ["integer", "float"]) {
      expect(
        decode({ ...summary, type, nullCount: type === "float" ? 1 : 2, nanCount: type === "float" ? 1 : 0 })
      ).toMatchObject({ summaries: [{ distinctCount: 900, topValues }] });
    }
    // Durations profile by their text, as the Python engines do.
    expect(() => decode({ ...summary, type: "duration", nullCount: 2, nanCount: 0 })).toThrow(
      "numeric visualization for the wrong column type"
    );
    expect(decode({ ...summary, distinctCount: 120_000 })).toMatchObject({ summaries: [{ distinctCount: 120_000 }] });
    // A numeric population can have no finite values to put in a histogram.
    expect(
      decode({ ...summary, distinctCount: 2, topValues: topValues.slice(0, 2), numeric: {}, visualization: undefined })
    ).toMatchObject({ summaries: [{ distinctCount: 2 }] });
    for (const numeric of [undefined, null, []]) {
      expect(() => decode({ ...summary, numeric })).toThrow("summary response is invalid");
    }
    expect(() => decode({ ...summary, visualization: { ...summary.visualization, sampled: true } })).toThrow(
      "summary response is invalid"
    );
    for (const [label, value] of [
      ["missing distinct count", { ...summary, distinctCount: undefined }],
      ["partial top values", { ...summary, topValues: topValues.slice(0, 9) }],
      ["distinct beyond population", { ...summary, distinctCount: 120_001 }],
      [
        "distinct population",
        {
          ...minimalSummary(),
          distinctCount: 2,
          topValues: [
            { value: "1", count: 1 },
            { value: "2", count: 1 }
          ]
        }
      ]
    ] as const) {
      expect(() => decode(value), label).toThrow("inconsistent value counts");
    }
    expect(() =>
      decode({
        ...summary,
        visualization: {
          ...summary.visualization,
          bins: [{ min: 0, max: 899, count: 120_001 }]
        }
      })
    ).toThrow("histogram counts outside the column");
  });

  it("decodes a correlated typed page and rejects a stale request ID", () => {
    const encoded = JSON.stringify({
      library: "base" as const,
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: openRequestId,
      kind: "page",
      sessionId,
      exportFormats: ["csv", "parquet"],
      page: minimalFramePage()
    });

    expect(decodeRKernelResponseJson(encoded, openRequestId, { expectExportFormats: true })).toMatchObject({
      library: "base" as const,
      kind: "page",
      sessionId,
      exportFormats: ["csv", "parquet"],
      page: { dataframeFlavor: "r.data.frame", shape: { rows: 1, columns: 1 } }
    });
    expect(() => decodeRKernelResponseJson(encoded, pageRequestId, { expectExportFormats: true })).toThrow(
      "stale or mis-correlated"
    );
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          library: "base" as const,
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: openRequestId,
          kind: "page",
          sessionId,
          exportFormats: ["parquet", "csv"],
          page: minimalFramePage()
        }),
        openRequestId,
        { expectExportFormats: true }
      )
    ).toThrow("must contain csv first");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: openRequestId,
          kind: "page",
          sessionId,
          page: minimalFramePage()
        }),
        openRequestId,
        { expectExportFormats: true }
      )
    ).toThrow("invalid fields");
  });

  it("strictly decodes bounded column profiles and dataset statistics", () => {
    const unavailableDuplicates = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: statsRequestId,
      kind: "datasetStats",
      sessionId,
      totalRows: 1,
      stats: { ...minimalDatasetStats(), duplicateRows: null }
    };
    expect(decodeRKernelResponseJson(JSON.stringify(unavailableDuplicates), statsRequestId)).toMatchObject({
      stats: { duplicateRows: null }
    });
    const summary = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: summaryRequestId,
      kind: "summary",
      sessionId,
      summaries: [minimalSummary()]
    });
    expect(decodeRKernelResponseJson(summary, summaryRequestId)).toMatchObject({
      kind: "summary",
      sessionId,
      summaries: [{ columnId: "r:c:0", numeric: { exactMin: { raw: 1 } } }]
    });
    const derivedColumnSummary = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: summaryRequestId,
      kind: "summary",
      sessionId,
      summaries: [{ ...minimalSummary(), columnId: longDerivedColumnId() }]
    });
    expect(decodeRKernelResponseJson(derivedColumnSummary, summaryRequestId)).toMatchObject({
      kind: "summary",
      summaries: [{ columnId: longDerivedColumnId() }]
    });
    const exactHistogram = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: summaryRequestId,
      kind: "summary",
      sessionId,
      summaries: [
        {
          ...minimalSummary(),
          totalCount: 1_500_001,
          visualization: { kind: "numeric", bins: [{ min: 1, max: 1_500_001, count: 1_500_001 }] }
        }
      ]
    };
    expect(decodeRKernelResponseJson(JSON.stringify(exactHistogram), summaryRequestId)).toMatchObject({
      kind: "summary",
      summaries: [{ totalCount: 1_500_001, visualization: { bins: [{ count: 1_500_001 }] } }]
    });
    exactHistogram.summaries[0]!.visualization.bins[0]!.count++;
    expect(() => decodeRKernelResponseJson(JSON.stringify(exactHistogram), summaryRequestId)).toThrow(
      "histogram counts outside the column"
    );

    const stats = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: statsRequestId,
      kind: "datasetStats",
      sessionId,
      totalRows: 1,
      stats: minimalDatasetStats()
    });
    expect(decodeRKernelResponseJson(stats, statsRequestId)).toMatchObject({
      kind: "datasetStats",
      sessionId,
      totalRows: 1,
      stats: { missingCells: 0, missingValuesByColumn: [{ column: "value", count: 0 }] }
    });
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: summaryRequestId,
          kind: "summary",
          sessionId,
          summaries: [{ ...minimalSummary(), extra: true }]
        }),
        summaryRequestId
      )
    ).toThrow("summary response is invalid");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: statsRequestId,
          kind: "datasetStats",
          sessionId,
          totalRows: 1,
          stats: { ...minimalDatasetStats(), missingRows: -1 }
        }),
        statsRequestId
      )
    ).toThrow("dataset-statistics response is invalid");

    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: summaryRequestId,
          kind: "summary",
          sessionId,
          summaries: [
            {
              ...minimalSummary(),
              visualization: { kind: "numeric", bins: [{ min: 1, max: 1, count: 2 }] }
            }
          ]
        }),
        summaryRequestId
      )
    ).toThrow("histogram counts outside");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: summaryRequestId,
          kind: "summary",
          sessionId,
          summaries: [
            {
              columnId: "r:c:0",
              column: "value",
              type: "string",
              rawType: "character",
              totalCount: 1,
              nullCount: 0,
              nanCount: 0,
              distinctCount: 1,
              text: { emptyCount: 0, minLength: 1, maxLength: 1, meanLength: 1 },
              visualization: {
                kind: "categorical",
                categories: [{ value: "a", count: 1 }],
                otherCount: 1
              },
              topValues: [{ value: "a", count: 1 }]
            }
          ]
        }),
        summaryRequestId
      )
    ).toThrow("inconsistent categorical counts");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: statsRequestId,
          kind: "datasetStats",
          sessionId,
          totalRows: 1,
          stats: { ...minimalDatasetStats(), missingCells: 1 }
        }),
        statsRequestId
      )
    ).toThrow("inconsistent missing-value totals");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: statsRequestId,
          kind: "datasetStats",
          sessionId,
          totalRows: 0,
          stats: {
            missingCells: 1,
            missingRows: 1,
            duplicateRows: 0,
            missingValuesByColumn: [{ column: "value", count: 1 }]
          }
        }),
        statsRequestId
      )
    ).toThrow("filtered row count");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: statsRequestId,
          kind: "datasetStats",
          sessionId,
          totalRows: 10,
          stats: { ...minimalDatasetStats(), duplicateRows: 10 }
        }),
        statsRequestId
      )
    ).toThrow("filtered row count");
  });

  it("strictly decodes typed column values", () => {
    const encoded = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: valuesRequestId,
      kind: "columnValues",
      sessionId,
      column: "value",
      values: [minimalColumnValue()],
      hasMore: false
    });

    expect(decodeRKernelResponseJson(encoded, valuesRequestId)).toMatchObject({
      kind: "columnValues",
      column: "value",
      values: [{ value: "1", count: 1 }],
      hasMore: false
    });
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify({ ...JSON.parse(encoded), sampleSize: 1 }), valuesRequestId)
    ).toThrow("invalid fields");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: valuesRequestId,
          kind: "columnValues",
          sessionId,
          column: "value",
          values: [{ value: "1", count: 1 }],
          hasMore: false
        }),
        valuesRequestId
      )
    ).toThrow("typed selection");
  });

  it("validates private runnable-script requests and responses", () => {
    const request: RKernelRequest & { readonly kind: "generateRunnableScript" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportRequestId,
      kind: "generateRunnableScript",
      payload: { sessionId, revision: 4 }
    };
    expect(legacyParsedRequest(request)).toEqual(request);
    for (const payload of [
      { sessionId: "not-a-uuid", revision: 4 },
      { sessionId, revision: -1 },
      { sessionId, revision: 1.5 },
      { sessionId, revision: 4, extra: true }
    ]) {
      expect(() => encodeRKernelRequest({ ...request, payload } as unknown as RKernelRequest)).toThrow();
    }

    const encoded = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportRequestId,
      kind: "runnableScript",
      sessionId,
      revision: 4,
      code: "clean_data <- function(df) df\n"
    });
    expect(decodeRKernelResponseJson(encoded, exportRequestId)).toEqual({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportRequestId,
      kind: "runnableScript",
      sessionId,
      revision: 4,
      code: "clean_data <- function(df) df\n"
    });
    for (const candidate of [
      { ...JSON.parse(encoded), revision: -1 },
      { ...JSON.parse(encoded), sessionId: "not-a-uuid" },
      { ...JSON.parse(encoded), code: "" },
      { ...JSON.parse(encoded), extra: true }
    ]) {
      expect(() => decodeRKernelResponseJson(JSON.stringify(candidate), exportRequestId)).toThrow(/response/u);
    }
  });

  it("validates private streamed CSV and Parquet exports", () => {
    const request: RKernelRequest & { readonly kind: "exportData" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportRequestId,
      kind: "exportData",
      payload: { sessionId, revision: 4, exportId, options: rCsvExportOptions }
    };
    expect(legacyParsedRequest(request)).toEqual(request);
    expect(
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: exportRequestId,
          kind: "dataExported",
          sessionId,
          revision: 4,
          exportId,
          format: "csv",
          rows: 3,
          columns: 2,
          bytes: 42
        }),
        exportRequestId
      )
    ).toEqual({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportRequestId,
      kind: "dataExported",
      sessionId,
      revision: 4,
      exportId,
      format: "csv",
      rows: 3,
      columns: 2,
      bytes: 42
    });

    const parquetRequest = {
      ...request,
      payload: { ...request.payload, options: rParquetExportOptions }
    };
    expect(legacyParsedRequest(parquetRequest)).toEqual(parquetRequest);
    expect(
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: exportRequestId,
          kind: "dataExported",
          sessionId,
          revision: 4,
          exportId,
          format: "parquet",
          rows: 3,
          columns: 2,
          bytes: 84
        }),
        exportRequestId
      )
    ).toMatchObject({ kind: "dataExported", format: "parquet", bytes: 84 });

    expect(() =>
      encodeRKernelRequest({
        ...request,
        payload: { ...request.payload, exportId: "../escape" }
      } as RKernelRequest)
    ).toThrow("canonical UUID");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: exportRequestId,
          kind: "dataExported",
          sessionId,
          revision: 4,
          exportId,
          format: "csv",
          rows: 3,
          columns: 2,
          bytes: -1
        }),
        exportRequestId
      )
    ).toThrow("supported range");

    const chunkRequest: RKernelRequest & { readonly kind: "readDataExport" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportChunkRequestId,
      kind: "readDataExport",
      payload: { sessionId, revision: 4, exportId, offset: 7, limit: 8 }
    };
    expect(legacyParsedRequest(chunkRequest)).toEqual(chunkRequest);
    expect(
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: exportChunkRequestId,
          kind: "dataExportChunk",
          sessionId,
          revision: 4,
          exportId,
          offset: 7,
          bytes: 3,
          data: Buffer.from("abc").toString("base64")
        }),
        exportChunkRequestId
      )
    ).toEqual({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportChunkRequestId,
      kind: "dataExportChunk",
      sessionId,
      revision: 4,
      exportId,
      offset: 7,
      bytes: 3,
      data: Uint8Array.from(Buffer.from("abc"))
    });
    for (const [data, bytes] of [
      ["not base64", 3],
      [Buffer.from("abc").toString("base64"), 2]
    ] as const) {
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({
            transportVersion: R_KERNEL_TRANSPORT_VERSION,
            requestId: exportChunkRequestId,
            kind: "dataExportChunk",
            sessionId,
            revision: 4,
            exportId,
            offset: 7,
            bytes,
            data
          }),
          exportChunkRequestId
        )
      ).toThrow();
    }

    const closeRequest: RKernelRequest & { readonly kind: "closeDataExport" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: exportCloseRequestId,
      kind: "closeDataExport",
      payload: { sessionId, revision: 4, exportId }
    };
    expect(legacyParsedRequest(closeRequest)).toEqual(closeRequest);
    expect(
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: exportCloseRequestId,
          kind: "dataExportClosed",
          sessionId,
          revision: 4,
          exportId
        }),
        exportCloseRequestId
      )
    ).toMatchObject({ kind: "dataExportClosed", sessionId, revision: 4, exportId });
  });

  it("validates page windows and repeated stable sort identities before dispatch", () => {
    const valid = openRequest();
    expect(legacyParsedRequest(valid)).toEqual(valid);
    const cloneRequest: RKernelRequest = {
      ...valid,
      payload: {
        ...valid.payload,
        cloneFromSessionId: "99999999-9999-4999-8999-999999999999",
        cloneFromRevision: 7
      }
    };
    expect(legacyParsedRequest(cloneRequest)).toEqual(cloneRequest);
    expect(() =>
      encodeRKernelRequest({
        ...cloneRequest,
        payload: { ...cloneRequest.payload, cloneFromRevision: undefined }
      } as unknown as RKernelRequest)
    ).toThrow("provided together");
    const derivedSortRequest: RKernelRequest = {
      ...valid,
      payload: {
        ...valid.payload,
        page: {
          ...valid.payload.page,
          view: {
            ...valid.payload.page.view,
            sorts: [
              {
                column: { id: longDerivedColumnId(), name: "value copy" },
                direction: "asc",
                nulls: "last"
              }
            ]
          }
        }
      }
    };
    expect(legacyParsedRequest(derivedSortRequest)).toEqual(derivedSortRequest);
    const repeated: RKernelRequest = {
      ...valid,
      payload: {
        ...valid.payload,
        page: {
          ...valid.payload.page,
          view: { ...valid.payload.page.view, sorts: [sortRule(), sortRule()] }
        }
      }
    };
    expect(() => encodeRKernelRequest(repeated)).toThrow("repeated column identity");
    expect(() =>
      encodeRKernelRequest({
        ...valid,
        payload: { ...valid.payload, variableName: String.fromCharCode(0xd800) }
      })
    ).toThrow("bounded string");
  });

  it("validates committed R sort/filter requests and bounded row-changing diffs", () => {
    const sortRequest: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "sort-step",
          kind: "sortRows",
          params: {
            rules: [
              {
                column: { id: "r:c:0", name: "non syntactic" },
                direction: "desc",
                nulls: "first"
              },
              {
                column: { id: "r:c:1", name: "duplicate" },
                direction: "asc",
                nulls: "last"
              }
            ]
          }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(sortRequest)).toEqual(sortRequest);

    const filterRequest: RKernelRequest & { readonly kind: "previewStep" } = {
      ...sortRequest,
      payload: {
        ...sortRequest.payload,
        step: {
          id: "filter-step",
          kind: "filterRows",
          params: {
            filterModel: {
              logic: "or",
              filters: [
                {
                  column: { id: "r:c:0", name: "non syntactic" },
                  type: "string",
                  predicates: [],
                  valueFilter: {
                    kind: "values",
                    selectedValues: ["alpha"],
                    includeNulls: false,
                    includeNaN: false
                  }
                },
                {
                  column: { id: "r:c:1", name: "duplicate" },
                  type: "float",
                  predicates: [{ kind: "predicate", operator: "isNaN" }]
                }
              ],
              sort: [
                {
                  column: { id: "r:c:1", name: "duplicate" },
                  direction: "desc",
                  nulls: "last"
                }
              ]
            }
          }
        }
      }
    };
    expect(legacyParsedRequest(filterRequest)).toEqual(filterRequest);

    const emptySort = structuredClone(sortRequest) as unknown as {
      payload: { step: { params: { rules: unknown[] } } };
    };
    emptySort.payload.step.params.rules = [];
    expect(() => encodeRKernelRequest(emptySort as unknown as RKernelRequest)).toThrow("sorts exceed");

    const repeatedSort = structuredClone(sortRequest) as unknown as {
      payload: { step: { params: { rules: Array<{ column: { id: string; name: string } }> } } };
    };
    repeatedSort.payload.step.params.rules[1]!.column = { id: "r:c:0", name: "non syntactic" };
    expect(() => encodeRKernelRequest(repeatedSort as unknown as RKernelRequest)).toThrow("repeated column identity");

    const malformedFilter = structuredClone(filterRequest) as unknown as {
      payload: { step: { params: { filterModel: Record<string, unknown> } } };
    };
    malformedFilter.payload.step.params.filterModel.sorts = [];
    expect(() => encodeRKernelRequest(malformedFilter as unknown as RKernelRequest)).toThrow("invalid fields");

    const filteredPreview = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: { ...minimalRenameDiff(), removedRows: 1, truncated: true },
      code: "open_wrangler_result <- frame\n"
    };
    expect(
      decodeRKernelResponseJson(JSON.stringify(filteredPreview), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toMatchObject({
      kind: "stepPreview",
      diff: { addedRows: 0, removedRows: 1, changedCells: 0, truncated: true }
    });

    for (const removedRows of [-1, R_FRAME_CONTRACT_LIMITS.rows + 1, 1.5]) {
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({ ...filteredPreview, diff: { ...filteredPreview.diff, removedRows } }),
          previewRequestId,
          { inputSchema: minimalFramePage().schema }
        )
      ).toThrow("response.diff.removedRows");
    }
  });

  it("bounds exact R redo identities and requires fresh redo-only result fields", () => {
    const step = { id: "saved-custom", kind: "customCode", params: { code: "result <- df\n" } } as const;
    const request: RKernelRequest & { readonly kind: "redoStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "redoStep",
      payload: { sessionId, revision: 3, expectedStepId: step.id, page: pageWindow() }
    };
    expect(legacyParsedRequest(request)).toEqual(request);
    for (const expectedStepId of ["", "x".repeat(R_FRAME_CONTRACT_LIMITS.stepIdBytes + 1), "wrong\u0000id"]) {
      expect(() => encodeRKernelRequest({ ...request, payload: { ...request.payload, expectedStepId } })).toThrow();
    }
    expect(() => encodeRKernelRequest({ ...request, payload: { ...request.payload, step } } as RKernelRequest)).toThrow(
      "invalid fields"
    );
    const response = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "planUpdated",
      action: "redo",
      sessionId,
      revision: 4,
      page: minimalFramePage(),
      diff: { ...minimalRenameDiff(), addedRows: 1, removedRows: 1 },
      effectiveView: { filters: [], sorts: [] },
      code: "open_wrangler_result <- frame\n"
    };
    const context = { inputSchema: minimalFramePage().schema, previewStep: step };
    expect(decodeRKernelResponseJson(JSON.stringify(response), previewRequestId, context)).toMatchObject(response);
    expect(() => decodeRKernelResponseJson(JSON.stringify(response), previewRequestId)).toThrow();
    for (const field of ["diff", "effectiveView"]) {
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify({ ...response, [field]: undefined }), previewRequestId, context)
      ).toThrow("invalid fields");
    }
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify({ ...response, action: "undo" }), previewRequestId, context)
    ).toThrow("invalid fields");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({ ...response, diff: { ...response.diff, addedRows: -1 } }),
        previewRequestId,
        context
      )
    ).toThrow();
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify({ ...response, revision: 4.5 }), previewRequestId, context)
    ).toThrow();
  });

  it.each(["stepPreview", "redo"] as const)(
    "requires an exact runtime-normalized retained step for native R by-example %s",
    (kind) => {
      const step = byExampleStep();
      const request: RKernelRequest & { readonly kind: "previewStep" } = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step, page: pageWindow() }
      };
      expect(legacyParsedRequest(request)).toEqual(request);
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: {
            ...request.payload,
            step: { ...step, params: { ...step.params, newColumn: "derived\u0000truncated" } }
          }
        })
      ).toThrow("U+0000");
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: {
            ...request.payload,
            step: {
              ...step,
              params: {
                ...step.params,
                examples: [{ inputs: [-0], output: 0 }, step.params.examples[1]]
              }
            }
          }
        })
      ).toThrow("malformed or exceed");
      const unsafeInteger = Number.MAX_SAFE_INTEGER + 1;

      const retainedStep = {
        ...step,
        params: {
          ...step.params,
          program: { kind: "column", column: { id: "r:c:0", name: "value" } },
          warnings: [],
          candidateCount: 1
        }
      } as const;
      const response = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        ...(kind === "redo" ? { kind: "planUpdated", action: "redo" } : { kind: "stepPreview" }),
        sessionId,
        revision: 1,
        page: minimalByExampleFramePage(),
        diff: {
          ...minimalRenameDiff(),
          addedColumns: ["derived value"]
        },
        code: "frame[['derived value']] <- frame[['value']]\n",
        retainedStep
      } as const;
      const context = { inputSchema: minimalFramePage().schema, previewStep: step } as const;
      expect(decodeRKernelResponseJson(JSON.stringify(response), previewRequestId, context)).toMatchObject({
        kind: kind === "redo" ? "planUpdated" : "stepPreview",
        retainedStep: {
          id: "by-example-step",
          params: { program: { kind: "column" }, warnings: [], candidateCount: 1 }
        }
      });

      const { retainedStep: _retainedStep, ...missingRetainedStep } = response;
      expect(() => decodeRKernelResponseJson(JSON.stringify(missingRetainedStep), previewRequestId, context)).toThrow(
        "invalid fields"
      );
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({
            ...response,
            retainedStep: { ...retainedStep, params: { ...retainedStep.params, warnings: undefined } }
          }),
          previewRequestId,
          context
        )
      ).toThrow();
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({
            ...response,
            retainedStep: { ...retainedStep, params: { ...retainedStep.params, warnings: ["bad\u0000warning"] } }
          }),
          previewRequestId,
          context
        )
      ).toThrow("U+0000");
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({
            ...response,
            retainedStep: {
              ...retainedStep,
              params: { ...retainedStep.params, candidateCount: unsafeInteger }
            }
          }),
          previewRequestId,
          context
        )
      ).toThrow("valid retained by-example step");
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({
            ...response,
            retainedStep: {
              ...retainedStep,
              params: { ...retainedStep.params, examples: [{ inputs: [9], output: 9 }, step.params.examples[1]] }
            }
          }),
          previewRequestId,
          context
        )
      ).toThrow("does not match the exact preview request");

      const saved = { ...step, params: { ...step.params, program: retainedStep.params.program } } as const;
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({
            ...response,
            retainedStep: {
              ...retainedStep,
              params: { ...retainedStep.params, program: { kind: "literal", value: 1 } }
            }
          }),
          previewRequestId,
          { inputSchema: minimalFramePage().schema, previewStep: saved }
        )
      ).toThrow("changed a saved by-example program");
    }
  );

  it("bounds custom R source and requires an exact custom-only effective view", () => {
    const step = { id: "custom-step", kind: "customCode", params: { code: "result <- df\n" } } as const;
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: { sessionId, revision: 0, step, page: pageWindow() }
    };
    expect(legacyParsedRequest(request)).toEqual(request);
    for (const code of ["result <- df\u0000", "   \r\n\t", "# only\r  # comments\n"]) {
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: { ...request.payload, step: { ...step, params: { code } } }
        })
      ).toThrow();
    }
    expect(() =>
      encodeRKernelRequest({
        ...request,
        payload: {
          ...request.payload,
          step: { ...step, params: { code: `# comment\r${"x".repeat(R_KERNEL_MAX_CUSTOM_CODE_BYTES)}` } }
        }
      })
    ).toThrow("UTF-8 byte limit");

    const response = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: {
        addedRows: 1,
        removedRows: 1,
        addedColumns: ["duplicate", "duplicate"],
        removedColumns: ["duplicate", "duplicate"],
        changedCells: 0,
        cells: [],
        truncated: false
      },
      code: "open_wrangler_result <- frame\n",
      effectiveView: emptyView()
    } as const;
    const context = { inputSchema: minimalFramePage().schema, previewStep: step } as const;
    expect(decodeRKernelResponseJson(JSON.stringify(response), previewRequestId, context)).toMatchObject({
      kind: "stepPreview",
      effectiveView: { filters: [], sorts: [] },
      diff: { addedColumns: ["duplicate", "duplicate"], removedColumns: ["duplicate", "duplicate"] }
    });

    const { effectiveView: _effectiveView, ...missingEffectiveView } = response;
    expect(() => decodeRKernelResponseJson(JSON.stringify(missingEffectiveView), previewRequestId, context)).toThrow(
      "invalid fields"
    );
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({ ...response, effectiveView: { logic: null, filters: [], sorts: [] } }),
        previewRequestId,
        context
      )
    ).toThrow("view logic");
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(response), previewRequestId, {
        inputSchema: minimalFramePage().schema,
        previewStep: renameStep()
      })
    ).toThrow("invalid fields");

    const page = minimalFramePage();
    for (const malformedPage of [
      {
        ...page,
        schema: page.schema.map((column) => ({ ...column, id: "not-a-stable-id" })),
        page: { ...page.page, columnIds: ["not-a-stable-id"] }
      },
      { ...page, frameSemantics: { ...page.frameSemantics, rowNames: "explicit" } },
      { ...page, frameSemantics: { ...page.frameSemantics, keyColumnIds: ["r:c:0"] } },
      {
        ...page,
        schema: page.schema.map((column) => ({ ...column, name: "__OPEN_WRANGLER_INTERNAL_ROW_ID_hidden" }))
      }
    ]) {
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify({ ...response, page: malformedPage }), previewRequestId, context)
      ).toThrow();
    }
  });

  it("strictly validates native R missing-row and duplicate-row requests", () => {
    const base: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: { id: "drop-missing", kind: "dropMissingRows", params: { columns: [], how: "all" } },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(base)).toEqual(base);

    const selectedMissing: RKernelRequest & { readonly kind: "previewStep" } = {
      ...base,
      payload: {
        ...base.payload,
        step: {
          id: "drop-missing-selected",
          kind: "dropMissingRows",
          params: {
            columns: [
              { id: "r:c:0", name: "non syntactic" },
              { id: "r:c:1", name: "duplicate" }
            ],
            how: "any"
          }
        }
      }
    };
    expect(legacyParsedRequest(selectedMissing)).toEqual(selectedMissing);

    const allColumnsDuplicates: RKernelRequest & { readonly kind: "previewStep" } = {
      ...base,
      payload: {
        ...base.payload,
        step: { id: "drop-duplicates-all", kind: "dropDuplicates", params: {} }
      }
    };
    expect(legacyParsedRequest(allColumnsDuplicates)).toEqual(allColumnsDuplicates);

    const selectedDuplicates: RKernelRequest & { readonly kind: "previewStep" } = {
      ...base,
      payload: {
        ...base.payload,
        step: {
          id: "drop-duplicates-selected",
          kind: "dropDuplicates",
          params: {
            columns: [{ id: "r:c:0", name: "non syntactic" }],
            keep: "none"
          }
        }
      }
    };
    expect(legacyParsedRequest(selectedDuplicates)).toEqual(selectedDuplicates);

    const emptyDuplicates = structuredClone(selectedDuplicates) as unknown as {
      payload: { step: { params: { columns: unknown[] } } };
    };
    emptyDuplicates.payload.step.params.columns = [];
    expect(() => encodeRKernelRequest(emptyDuplicates as unknown as RKernelRequest)).toThrow();

    const repeatedMissing = structuredClone(selectedMissing) as unknown as {
      payload: { step: { params: { columns: Array<{ id: string; name: string }> } } };
    };
    repeatedMissing.payload.step.params.columns[1] = { id: "r:c:0", name: "non syntactic" };
    expect(() => encodeRKernelRequest(repeatedMissing as unknown as RKernelRequest)).toThrow();

    for (const [request, value] of [
      [selectedMissing, "some"],
      [selectedDuplicates, "middle"]
    ] as const) {
      const malformed = structuredClone(request) as unknown as {
        payload: { step: { params: { how?: string; keep?: string } } };
      };
      if (request.payload.step.kind === "dropMissingRows") malformed.payload.step.params.how = value;
      else malformed.payload.step.params.keep = value;
      expect(() => encodeRKernelRequest(malformed as unknown as RKernelRequest)).toThrow("invalid");
    }
  });

  it("validates projected profile identities before dispatch", () => {
    const request: RKernelRequest = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: summaryRequestId,
      kind: "getSummary",
      payload: { sessionId, columns: [{ id: "r:c:0", name: "value" }], view: emptyView() }
    };
    expect(legacyParsedRequest(request)).toEqual(request);
    expect(() =>
      encodeRKernelRequest({
        ...request,
        payload: { ...request.payload, columns: [...request.payload.columns, ...request.payload.columns] }
      })
    ).toThrow("repeated identity");
  });

  it("distinguishes known empty mutation schemas from missing context", () => {
    const ordinary = minimalFramePage();
    const empty = {
      ...ordinary,
      shape: { rows: 1, columns: 0 },
      schema: [],
      page: {
        ...ordinary.page,
        columnIds: [],
        rows: ordinary.page.rows.map((row) => ({ ...row, values: [] }))
      }
    };
    const preview = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: empty,
      diff: minimalRenameDiff(),
      code: "open_wrangler_result <- frame\n"
    };
    expect(decodeRKernelResponseJson(JSON.stringify(preview), previewRequestId, { inputSchema: [] })).toMatchObject({
      kind: "stepPreview",
      page: empty,
      diff: minimalRenameDiff()
    });
    expect(() => decodeRKernelResponseJson(JSON.stringify(preview), previewRequestId)).toThrow(
      "requires the exact host input schema"
    );
    const oversized = Array.from({ length: R_FRAME_CONTRACT_LIMITS.columns + 1 }, () => ordinary.schema[0]);
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(preview), previewRequestId, { inputSchema: oversized })
    ).toThrow("requires the exact host input schema");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({ ...preview, page: { ...empty, shape: { rows: 1, columns: 1 } } }),
        previewRequestId,
        { inputSchema: [] }
      )
    ).toThrow("width");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          ...preview,
          page: ordinary,
          diff: {
            ...minimalRenameDiff(),
            addedColumns: ["value"],
            changedCells: 1,
            cells: [
              {
                rowNumber: 0,
                columnId: "r:c:0",
                column: "value",
                before: ordinary.page.rows[0].values[0],
                after: ordinary.page.rows[0].values[0]
              }
            ]
          }
        }),
        previewRequestId,
        { inputSchema: [] }
      )
    ).toThrow("before targets a column absent from the input schema");

    for (const side of ["input", "output"] as const) {
      const inspection = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: inspectRequestId,
        kind: "stepInspectionPage",
        sessionId,
        revision: 2,
        stepId: "empty-schema-step",
        stepIndex: 0,
        side,
        page: inspectionWirePage(empty)
      };
      const context = { inputSchema: [], outputSchema: [], inspectionSide: side };
      expect(decodeRKernelResponseJson(JSON.stringify(inspection), inspectRequestId, context)).toMatchObject({
        kind: "stepInspectionPage",
        side,
        page: empty
      });
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify(inspection), inspectRequestId, { inspectionSide: side })
      ).toThrow(`requires the exact host ${side} schema`);
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify(inspection), inspectRequestId, {
          ...context,
          [side === "input" ? "inputSchema" : "outputSchema"]: oversized
        })
      ).toThrow(`requires the exact host ${side} schema`);
      expect(() =>
        decodeRKernelResponseJson(
          JSON.stringify({ ...inspection, page: inspectionWirePage(ordinary) }),
          inspectRequestId,
          context
        )
      ).toThrow("width");
    }
  });

  it("strictly validates native R rename lifecycle requests and responses", () => {
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: renameStep(),
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const preview = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: minimalRenameDiff(),
      code: "open_wrangler_result <- frame\n"
    });
    expect(
      decodeRKernelResponseJson(preview, previewRequestId, { inputSchema: minimalFramePage().schema })
    ).toMatchObject({
      kind: "stepPreview",
      sessionId,
      revision: 1,
      diff: { changedCells: 0, truncated: false },
      code: "open_wrangler_result <- frame\n"
    });

    const inspectionRequest: RKernelRequest & { readonly kind: "inspectStepPage" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: inspectRequestId,
      kind: "inspectStepPage",
      payload: { sessionId, revision: 2, stepId: "rename-step", side: "input", page: pageWindow() }
    };
    expect(legacyParsedRequest(inspectionRequest)).toEqual(inspectionRequest);
    const inspection = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: inspectRequestId,
      kind: "stepInspectionPage",
      sessionId,
      revision: 2,
      stepId: "rename-step",
      stepIndex: 0,
      side: "input",
      page: inspectionWirePage(minimalFramePage())
    });
    expect(
      decodeRKernelResponseJson(inspection, inspectRequestId, {
        inputSchema: minimalFramePage().schema,
        inspectionSide: "input"
      })
    ).toMatchObject({
      kind: "stepInspectionPage",
      side: "input",
      stepId: "rename-step",
      stepIndex: 0,
      revision: 2
    });
    expect(() => decodeRKernelResponseJson(inspection, inspectRequestId)).toThrow("does not match the requested side");
    expect(() =>
      decodeRKernelResponseJson(inspection, inspectRequestId, {
        inputSchema: minimalFramePage().schema,
        inspectionSide: "output"
      })
    ).toThrow("does not match the requested side");
    const inspectionInfo = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: inspectOutputRequestId,
      kind: "stepInspectionInfo",
      sessionId,
      revision: 2,
      stepId: "rename-step",
      stepIndex: 0,
      code: "open_wrangler_result <- frame\n"
    });
    expect(decodeRKernelResponseJson(inspectionInfo, inspectOutputRequestId)).toMatchObject({
      kind: "stepInspectionInfo",
      stepId: "rename-step",
      code: "open_wrangler_result <- frame\n"
    });

    const invalidStep = structuredClone(request) as unknown as {
      payload: { step: { kind: string; params: Record<string, unknown> } };
    };
    invalidStep.payload.step.kind = "formula";
    expect(() => encodeRKernelRequest(invalidStep as unknown as RKernelRequest)).toThrow("invalid fields");
    invalidStep.payload.step.kind = "renameColumn";
    invalidStep.payload.step.params.extra = true;
    expect(() => encodeRKernelRequest(invalidStep as unknown as RKernelRequest)).toThrow("invalid fields");

    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          ...JSON.parse(preview),
          diff: { ...minimalRenameDiff(), changedCells: 1 }
        }),
        previewRequestId,
        { inputSchema: minimalFramePage().schema }
      )
    ).toThrow("changed-cell totals are inconsistent");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: previewRequestId,
          kind: "planUpdated",
          sessionId,
          action: "replace",
          revision: 2,
          page: minimalFramePage(),
          code: "open_wrangler_result <- frame\n"
        }),
        previewRequestId
      )
    ).toThrow("invalid action");
  });

  it("strictly validates native R Clone Column requests, derived identities, and structural diffs", () => {
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "clone-step",
          kind: "cloneColumn",
          params: { column: { id: "r:c:0", name: "value" }, newName: "value copy" }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const response = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalCloneFramePage(),
      diff: { ...minimalRenameDiff(), addedColumns: ["value copy"] },
      code: "open_wrangler_result <- frame\n"
    });
    const decoded = decodeRKernelResponseJson(response, previewRequestId, { inputSchema: minimalFramePage().schema });
    expect(decoded).toMatchObject({
      kind: "stepPreview",
      diff: { addedColumns: ["value copy"], removedColumns: [] }
    });
    if (decoded.kind !== "stepPreview") throw new Error("Expected a native R clone preview.");
    expect(decoded.page.schema.map(({ id }) => id)).toEqual(["r:c:0", "c:step:clone-step:0"]);

    const malformed = structuredClone(request) as unknown as {
      payload: { step: { params: Record<string, unknown> } };
    };
    malformed.payload.step.params.extra = true;
    expect(() => encodeRKernelRequest(malformed as unknown as RKernelRequest)).toThrow("invalid fields");

    const oversizedReference = structuredClone(request) as unknown as {
      payload: { step: { params: { column: { id: string } } } };
    };
    oversizedReference.payload.step.params.column.id = "x".repeat(R_FRAME_CONTRACT_LIMITS.columnIdBytes + 1);
    expect(() => encodeRKernelRequest(oversizedReference as unknown as RKernelRequest)).toThrow(
      "request.payload.step.params.column.id"
    );

    const malformedDiff = JSON.parse(response) as { diff: { addedColumns: unknown[] } };
    malformedDiff.diff.addedColumns = [17];
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(malformedDiff), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toThrow("response.diff.addedColumns[0]");
  });

  it("strictly validates native R Text Length requests and derived integer responses", () => {
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "text-length-step",
          kind: "textLength",
          params: { column: { id: "r:c:0", name: "value" }, newColumn: "value length" }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const response = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalTextLengthFramePage(),
      diff: { ...minimalRenameDiff(), addedColumns: ["value length"] },
      code: "open_wrangler_result <- frame\n"
    });
    const decoded = decodeRKernelResponseJson(response, previewRequestId, { inputSchema: minimalFramePage().schema });
    expect(decoded).toMatchObject({
      kind: "stepPreview",
      page: {
        schema: [
          expect.objectContaining({ id: "r:c:0" }),
          expect.objectContaining({
            id: "c:step:text-length-step:0",
            name: "value length",
            rawType: "integer",
            type: "integer"
          })
        ]
      },
      diff: { addedColumns: ["value length"], removedColumns: [] }
    });

    const malformed = structuredClone(request) as unknown as {
      payload: { step: { params: Record<string, unknown> } };
    };
    malformed.payload.step.params.newName = malformed.payload.step.params.newColumn;
    delete malformed.payload.step.params.newColumn;
    expect(() => encodeRKernelRequest(malformed as unknown as RKernelRequest)).toThrow("invalid fields");

    const oversizedOutput = structuredClone(request) as unknown as {
      payload: { step: { params: { newColumn: string } } };
    };
    oversizedOutput.payload.step.params.newColumn = "é".repeat(513);
    expect(() => encodeRKernelRequest(oversizedOutput as unknown as RKernelRequest)).toThrow(
      "request.payload.step.params.newColumn"
    );

    const malformedDiff = JSON.parse(response) as { diff: { addedColumns: unknown[] } };
    malformedDiff.diff.addedColumns = [null];
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(malformedDiff), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toThrow("response.diff.addedColumns[0]");
  });

  it("strictly validates canonical bounded Pivot Wider string-key tokens", () => {
    const selection = (value: string) => ({
      kind: "typedSelection" as const,
      version: 1 as const,
      columnType: "string" as const,
      cell: { kind: "string" as const, raw: value, display: value, isNull: false, isNaN: false }
    });
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "pivot-wider-token-step",
          kind: "pivotWider",
          params: {
            namesFrom: { id: "r:c:0", name: "key" },
            valuesFrom: { id: "r:c:1", name: "value" },
            outputs: [
              { key: selection("a"), name: "alpha" },
              { key: selection("b"), name: "beta" }
            ]
          }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    for (const invalidVersion of [true, "1"]) {
      const invalid = structuredClone(request) as unknown as {
        payload: { step: { params: { outputs: Array<{ key: { version: unknown } }> } } };
      };
      invalid.payload.step.params.outputs[0]!.key.version = invalidVersion;
      expect(() => encodeRKernelRequest(invalid as unknown as RKernelRequest)).toThrow();
    }

    const exactLimit = structuredClone(request) as unknown as {
      payload: {
        step: {
          params: { outputs: Array<{ key: { cell: { raw: string; display: string } } }> };
        };
      };
    };
    const exactLimitValue = "a".repeat(MAX_VIEW_VALUE_TEXT_CHARACTERS);
    exactLimit.payload.step.params.outputs[0]!.key.cell.raw = exactLimitValue;
    exactLimit.payload.step.params.outputs[0]!.key.cell.display = exactLimitValue;
    expect(legacyParsedRequest(exactLimit as unknown as RKernelRequest)).toEqual(exactLimit);

    const oversized = structuredClone(exactLimit);
    oversized.payload.step.params.outputs[0]!.key.cell.raw += "a";
    oversized.payload.step.params.outputs[0]!.key.cell.display += "a";
    expect(() => encodeRKernelRequest(oversized as unknown as RKernelRequest)).toThrow();

    const mismatchedDisplay = structuredClone(request) as unknown as {
      payload: { step: { params: { outputs: Array<{ key: { cell: { display: string } } }> } } };
    };
    mismatchedDisplay.payload.step.params.outputs[0]!.key.cell.display = "A";
    expect(() => encodeRKernelRequest(mismatchedDisplay as unknown as RKernelRequest)).toThrow();
  });

  it("strictly validates native R lowercase requests and bounded in-place cell diffs", () => {
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "lower-step",
          kind: "lowerText",
          params: { column: { id: "r:c:0", name: "value" } }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const response = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalLowerFramePage(),
      diff: {
        ...minimalRenameDiff(),
        changedCells: 1,
        cells: [
          {
            rowNumber: 0,
            columnId: "r:c:0",
            column: "value",
            before: { kind: "string", raw: "MiXeD", display: "MiXeD", isNull: false, isNaN: false },
            after: { kind: "string", raw: "mixed", display: "mixed", isNull: false, isNaN: false }
          }
        ]
      },
      code: "open_wrangler_result <- frame\n"
    });
    expect(
      decodeRKernelResponseJson(response, previewRequestId, { inputSchema: minimalLowerFramePage().schema })
    ).toMatchObject({
      kind: "stepPreview",
      page: { schema: [expect.objectContaining({ id: "r:c:0", rawType: "character", type: "string" })] },
      diff: {
        changedCells: 1,
        cells: [expect.objectContaining({ rowNumber: 0, columnId: "r:c:0", column: "value" })]
      }
    });

    const derived = structuredClone(request) as unknown as {
      payload: { step: { params: { newColumn?: string } } };
    };
    derived.payload.step.params.newColumn = "value lower";
    expect(legacyParsedRequest(derived as unknown as RKernelRequest)).toEqual(derived);

    const extra = structuredClone(request) as unknown as { payload: { step: { params: Record<string, unknown> } } };
    extra.payload.step.params.extra = true;
    expect(() => encodeRKernelRequest(extra as unknown as RKernelRequest)).toThrow("invalid fields");

    const malformedDiff = JSON.parse(response) as { diff: { changedCells: number; cells: unknown[] } };
    malformedDiff.diff.changedCells = 0;
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(malformedDiff), previewRequestId, {
        inputSchema: minimalLowerFramePage().schema
      })
    ).toThrow("changed-cell totals");

    const wrongAfter = JSON.parse(response) as { diff: { cells: Array<{ after: { raw: string; display: string } }> } };
    wrongAfter.diff.cells[0]!.after.raw = "different";
    wrongAfter.diff.cells[0]!.after.display = "different";
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(wrongAfter), previewRequestId, {
        inputSchema: minimalLowerFramePage().schema
      })
    ).toThrow("after-value does not match");

    const wrongProjection = JSON.parse(response) as {
      page: ReturnType<typeof minimalLowerFramePage> & {
        shape: { rows: number; columns: number };
        schema: Array<Record<string, unknown>>;
        page: { columnLimit: number };
      };
      diff: { cells: Array<{ columnId: string; column: string }> };
    };
    wrongProjection.page = minimalProjectedLowerFramePage() as typeof wrongProjection.page;
    wrongProjection.diff.cells[0]!.columnId = "r:c:1";
    wrongProjection.diff.cells[0]!.column = "other";
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(wrongProjection), previewRequestId, {
        inputSchema: minimalLowerFramePage().schema
      })
    ).toThrow("outside the returned page projection");
  });

  it("strictly validates native R uppercase and find-and-replace parameters", () => {
    const uppercase: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "upper-step",
          kind: "upperText",
          params: { column: { id: "r:c:0", name: "value" }, newColumn: "VALUE" }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(uppercase)).toEqual(uppercase);

    const findReplaceSteps = [
      {
        id: "replace-literal",
        kind: "findReplace",
        params: {
          column: { id: "r:c:0", name: "value" },
          find: ".",
          replacement: "!",
          regex: false,
          newColumn: "literal result"
        }
      },
      {
        id: "replace-regex",
        kind: "findReplace",
        params: { column: { id: "r:c:0", name: "value" }, find: "[[:digit:]]+", replacement: "#", regex: true }
      },
      {
        id: "replace-blank",
        kind: "findReplace",
        params: { column: { id: "r:c:0", name: "value" }, find: "", replacement: "_" }
      }
    ] as const;
    for (const step of findReplaceSteps) {
      const request: RKernelRequest & { readonly kind: "previewStep" } = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step, page: pageWindow() }
      };
      expect(legacyParsedRequest(request)).toEqual(request);
    }

    const malformedRegex = structuredClone(findReplaceSteps[0]) as unknown as {
      params: { regex: unknown };
    };
    malformedRegex.params.regex = "false";
    expect(() =>
      encodeRKernelRequest({
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step: malformedRegex, page: pageWindow() }
      } as unknown as RKernelRequest)
    ).toThrow();

    const extra = structuredClone(findReplaceSteps[0]) as unknown as { params: Record<string, unknown> };
    extra.params.extra = true;
    expect(() =>
      encodeRKernelRequest({
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step: extra, page: pageWindow() }
      } as unknown as RKernelRequest)
    ).toThrow("invalid fields");

    const oversized = structuredClone(findReplaceSteps[0]) as unknown as { params: { find: string } };
    oversized.params.find = "é".repeat(4_097);
    expect(() =>
      encodeRKernelRequest({
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step: oversized, page: pageWindow() }
      } as unknown as RKernelRequest)
    ).toThrow("request.payload.step.params.find");
  });

  it("strictly validates native R capitalize, strip, and split parameters", () => {
    const steps = [
      {
        id: "capitalize-step",
        kind: "capitalizeText",
        params: { column: { id: "r:c:0", name: "value" }, newColumn: "capitalized" }
      },
      {
        id: "strip-default-step",
        kind: "stripText",
        params: { column: { id: "r:c:0", name: "value" }, characters: null }
      },
      {
        id: "strip-custom-step",
        kind: "stripText",
        params: { column: { id: "r:c:0", name: "value" }, characters: " .", newColumn: "trimmed" }
      },
      {
        id: "split-step",
        kind: "splitText",
        params: { column: { id: "r:c:0", name: "value" }, delimiter: "::", index: 1, newColumn: "part" }
      }
    ] as const;
    for (const step of steps) {
      const request: RKernelRequest & { readonly kind: "previewStep" } = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step, page: pageWindow() }
      };
      expect(legacyParsedRequest(request)).toEqual(request);
    }

    const expectRejected = (step: unknown, _message?: string) => {
      expect(() =>
        encodeRKernelRequest({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: previewRequestId,
          kind: "previewStep",
          payload: { sessionId, revision: 0, step, page: pageWindow() }
        } as RKernelRequest)
      ).toThrow();
    };
    expectRejected(
      { ...steps[1], params: { ...steps[1].params, characters: "" } },
      "request.payload.step.params.characters"
    );
    expectRejected(
      { ...steps[2], params: { ...steps[2].params, characters: "x\u0000y" } },
      "request.payload.step.params.characters"
    );
    expectRejected(
      { ...steps[3], params: { ...steps[3].params, delimiter: "" } },
      "request.payload.step.params.delimiter"
    );
    expectRejected({ ...steps[3], params: { ...steps[3].params, index: -1 } }, "request.payload.step.params.index");
    expectRejected({ ...steps[3], params: { ...steps[3].params, index: 1.5 } }, "request.payload.step.params.index");
    const missingOutput = structuredClone(steps[3]) as unknown as { params: Record<string, unknown> };
    delete missingOutput.params.newColumn;
    expectRejected(missingOutput, "invalid fields");
    expectRejected({ ...steps[0], params: { ...steps[0].params, unexpected: true } }, "invalid fields");

    const emptyCodeResponse = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalLowerFramePage(),
      diff: minimalRenameDiff(),
      code: ""
    };
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(emptyCodeResponse), previewRequestId, {
        inputSchema: minimalLowerFramePage().schema
      })
    ).toThrow("response.code");
  });

  it("validates R join table requests and decodes bounded preview warnings", () => {
    const request = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "join-step",
          kind: "joinTables",
          params: {
            joinType: "full",
            file: { path: "/data/regions.parquet", format: "parquet" },
            keys: [{ column: { id: "r:c:0", name: "value" }, rightColumn: "region" }],
            columns: [{ rightColumn: "label", newColumn: "region_label" }]
          }
        },
        page: pageWindow()
      }
    } as const;
    expect(legacyParsedRequest(request)).toEqual(request);
    expect(() =>
      encodeRKernelRequest({
        ...request,
        payload: {
          ...request.payload,
          step: {
            ...request.payload.step,
            params: { ...request.payload.step.params, joinType: "cross" }
          }
        }
      } as unknown as RKernelRequest)
    ).toThrow();
    expect(() =>
      encodeRKernelRequest({
        ...request,
        payload: {
          ...request.payload,
          step: {
            ...request.payload.step,
            params: {
              ...request.payload.step.params,
              joinType: "semi",
              columns: [{ rightColumn: "label", newColumn: "region_label" }]
            }
          }
        }
      } as unknown as RKernelRequest)
    ).toThrow();

    const previewResponse = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: minimalRenameDiff(),
      code: "open_wrangler_result <- frame\n",
      warnings: [
        "Join preview: match rate 80.0% (4 of 5 left rows matched), unmatched left 1, unmatched right 2, fan-out 1.50x, duplicate right key rows 33.3%, output 7 rows."
      ]
    };
    expect(
      decodeRKernelResponseJson(JSON.stringify(previewResponse), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toMatchObject({
      kind: "stepPreview",
      warnings: [expect.stringContaining("Join preview: match rate 80.0%")]
    });
    for (const warnings of ["not an array", ["bad\u0000warning"], Array.from({ length: 65 }, () => "warning")]) {
      expect(() =>
        decodeRKernelResponseJson(JSON.stringify({ ...previewResponse, warnings }), previewRequestId, {
          inputSchema: minimalFramePage().schema
        })
      ).toThrow();
    }
  });

  it("strictly validates every native R Fill Missing Values replacement", () => {
    const replacements = [
      { kind: "mean" },
      { kind: "median" },
      { kind: "mostFrequent" },
      {
        kind: "directional",
        direction: "forward",
        orderBy: [
          {
            column: { id: "r:c:1", name: "sequence" },
            direction: "asc",
            nulls: "last"
          }
        ],
        maxGap: 25
      },
      {
        kind: "groupedStatistic",
        statistic: "mean",
        keys: [{ id: "r:c:1", name: "group" }]
      },
      {
        kind: "linearInterpolation",
        coordinate: { id: "r:c:1", name: "coordinate" },
        maxGap: 25
      },
      { kind: "string", value: "unknown" },
      { kind: "integer", value: "-42" },
      { kind: "float", value: "1.25e+3" },
      { kind: "decimal", value: "0.125" },
      { kind: "boolean", value: false },
      { kind: "date", value: "2026-08-06" },
      { kind: "datetime", value: "2026-08-06T12:30:00Z" }
    ] as const;

    for (const replacement of replacements) {
      const request: RKernelRequest & { readonly kind: "previewStep" } = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: {
          sessionId,
          revision: 0,
          step: {
            id: `fill-${replacement.kind}`,
            kind: "fillMissingValues",
            params: { column: { id: "r:c:0", name: "value" }, replacement }
          },
          page: pageWindow()
        }
      };
      expect(legacyParsedRequest(request)).toEqual(request);
    }

    const previewResponse = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: minimalRenameDiff(),
      code: "open_wrangler_result <- frame\n",
      remainingMissingCells: 1
    };
    expect(
      decodeRKernelResponseJson(JSON.stringify(previewResponse), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toMatchObject({ kind: "stepPreview", remainingMissingCells: 1 });
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          ...previewResponse,
          remainingMissingCells: minimalFramePage().shape.rows + 1
        }),
        previewRequestId,
        { inputSchema: minimalFramePage().schema }
      )
    ).toThrow("response.remainingMissingCells");

    const fallbackRequest = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "fill-fallback-columns",
          kind: "fillMissingValues",
          params: {
            column: { id: "r:c:0", name: "value" },
            replacement: {
              kind: "fallbackColumns",
              columns: [
                { id: "r:c:2", name: "first" },
                { id: "r:c:1", name: "second" }
              ]
            }
          }
        },
        page: pageWindow()
      }
    } as RKernelRequest;
    expect(legacyParsedRequest(fallbackRequest)).toEqual(fallbackRequest);

    const invalidReplacements: ReadonlyArray<readonly [unknown, string]> = [
      [{ kind: "mean", value: "1" }, "may not contain a value"],
      [{ kind: "median", value: "1" }, "may not contain a value"],
      [{ kind: "mostFrequent", value: "ready" }, "may not contain a value"],
      [{ kind: "fallbackColumns", columns: [] }, "bounded non-empty array"],
      [{ kind: "fallbackColumns", columns: [{ id: "r:c:0", name: "value" }] }, "cannot also be a fallback"],
      [
        {
          kind: "fallbackColumns",
          columns: [
            { id: "r:c:1", name: "first" },
            { id: "r:c:1", name: "first" }
          ]
        },
        "repeated identity"
      ],
      [
        {
          kind: "fallbackColumns",
          columns: Array.from({ length: 65 }, (_, index) => ({ id: `r:c:${index + 1}`, name: `c${index}` }))
        },
        "bounded non-empty array"
      ],
      [
        { kind: "fallbackColumns", columns: [{ id: "r:c:1", name: "first" }], value: "wrong" },
        "may not contain a value"
      ],
      [{ kind: "directional", direction: "forward", orderBy: [] }, "sorts exceed the supported limit"],
      [
        {
          kind: "directional",
          direction: "forward",
          orderBy: [{ column: { id: "r:c:0", name: "value" }, direction: "asc", nulls: "last" }]
        },
        "cannot also be a directional ordering column"
      ],
      [
        {
          kind: "directional",
          direction: "forward",
          orderBy: [
            { column: { id: "r:c:1", name: "sequence" }, direction: "asc", nulls: "last" },
            { column: { id: "r:c:1", name: "sequence" }, direction: "desc", nulls: "first" }
          ]
        },
        "repeated column identity"
      ],
      [
        {
          kind: "directional",
          direction: "sideways",
          orderBy: [{ column: { id: "r:c:1", name: "sequence" }, direction: "asc", nulls: "last" }]
        },
        "forward or backward"
      ],
      [
        {
          kind: "directional",
          direction: "backward",
          orderBy: [{ column: { id: "r:c:1", name: "sequence" }, direction: "asc", nulls: "last" }],
          maxGap: 0
        },
        "must be positive"
      ],
      [
        {
          kind: "directional",
          direction: "backward",
          orderBy: [{ column: { id: "r:c:1", name: "sequence" }, direction: "asc", nulls: "last" }],
          maxGap: 1_000_001
        },
        "outside its supported range"
      ],
      [
        {
          kind: "directional",
          direction: "forward",
          sortRules: [{ column: { id: "r:c:1", name: "sequence" }, direction: "asc", nulls: "last" }]
        },
        "invalid fields"
      ],
      [{ kind: "groupedStatistic", statistic: "mean", keys: [] }, "bounded non-empty array"],
      [
        {
          kind: "groupedStatistic",
          statistic: "mean",
          keys: [{ id: "r:c:0", name: "value" }]
        },
        "cannot also be a grouping column"
      ],
      [
        {
          kind: "groupedStatistic",
          statistic: "mean",
          keys: [
            { id: "r:c:1", name: "group" },
            { id: "r:c:1", name: "group" }
          ]
        },
        "repeated identity"
      ],
      [
        {
          kind: "groupedStatistic",
          statistic: "sum",
          keys: [{ id: "r:c:1", name: "group" }]
        },
        "unsupported statistic"
      ],
      [
        {
          kind: "groupedStatistic",
          statistic: "median",
          keys: [{ id: "r:c:1", name: "group" }],
          maxGap: 1
        },
        "may contain only"
      ],
      [
        {
          kind: "linearInterpolation",
          coordinate: { id: "r:c:0", name: "value" }
        },
        "cannot also be the interpolation coordinate"
      ],
      [{ kind: "linearInterpolation" }, "request.payload.step.params.replacement.coordinate"],
      [
        {
          kind: "linearInterpolation",
          coordinate: { id: "r:c:1", name: "coordinate" },
          maxGap: 0
        },
        "must be positive"
      ],
      [
        {
          kind: "linearInterpolation",
          coordinate: { id: "r:c:1", name: "coordinate" },
          maxGap: 1_000_001
        },
        "outside its supported range"
      ],
      [
        {
          kind: "linearInterpolation",
          coordinate: { id: "r:c:1", name: "coordinate" },
          keys: [{ id: "r:c:2", name: "extra" }]
        },
        "may contain only"
      ],
      [{ kind: "string" }, "requires a value"],
      [{ kind: "integer", value: "01" }, "canonical decimal text"],
      [{ kind: "float", value: "NaN" }, "canonical decimal text"],
      [{ kind: "boolean", value: "true" }, "true or false"],
      [{ kind: "string", value: "🙂".repeat(3_000) }, "UTF-8 byte limit"],
      [{ kind: "date", value: "06-08-2026" }, "YYYY-MM-DD"],
      [{ kind: "datetime", value: "2026-08-06" }, "too short"],
      [{ kind: "duration", value: "1" }, "unsupported kind"]
    ];
    for (const [replacement] of invalidReplacements) {
      const request = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: {
          sessionId,
          revision: 0,
          step: {
            id: "fill-invalid",
            kind: "fillMissingValues",
            params: { column: { id: "r:c:0", name: "value" }, replacement }
          },
          page: pageWindow()
        }
      };
      expect(() => encodeRKernelRequest(request as RKernelRequest)).toThrow();
    }

    const extraParameter = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "fill-extra",
          kind: "fillMissingValues",
          params: {
            column: { id: "r:c:0", name: "value" },
            replacement: { kind: "string", value: "unknown" },
            extra: true
          }
        },
        page: pageWindow()
      }
    };
    expect(() => encodeRKernelRequest(extraParameter as RKernelRequest)).toThrow("invalid fields");
  });

  it("strictly validates native R Group By payloads", () => {
    const aggregation = (
      operation: RKernelGroupByStep["params"]["aggregations"][number]["operation"],
      index: number
    ) => ({
      column: { id: "r:c:0", name: "value" },
      operation,
      alias: `${operation}_${index}`
    });
    const step: RKernelGroupByStep = {
      id: "group-step",
      kind: "groupBy",
      params: {
        keys: [{ id: "r:c:1", name: "group" }],
        aggregations: [
          aggregation("sum", 0),
          aggregation("mean", 1),
          aggregation("median", 2),
          aggregation("min", 3),
          aggregation("max", 4),
          aggregation("count", 5),
          aggregation("nUnique", 6),
          aggregation("first", 7),
          aggregation("last", 8)
        ]
      }
    };
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: { sessionId, revision: 0, step, page: pageWindow() }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const expectRejected = (candidate: unknown, _message?: string) => {
      expect(() =>
        encodeRKernelRequest({
          ...request,
          payload: { ...request.payload, step: candidate }
        } as RKernelRequest)
      ).toThrow();
    };
    expectRejected({ ...step, params: { ...step.params, keys: [] } }, "bounded non-empty array");
    expectRejected(
      { ...step, params: { ...step.params, keys: [step.params.keys[0], step.params.keys[0]] } },
      "repeated identity"
    );
    expectRejected({ ...step, params: { ...step.params, aggregations: [] } }, "output-column limit");
    expectRejected(
      {
        ...step,
        params: {
          ...step.params,
          aggregations: [{ ...step.params.aggregations[0], operation: "variance" }]
        }
      },
      "unsupported operation"
    );
    expectRejected(
      {
        ...step,
        params: {
          ...step.params,
          aggregations: [
            step.params.aggregations[0],
            { ...step.params.aggregations[1], alias: step.params.aggregations[0]!.alias }
          ]
        }
      },
      "aliases must be unique"
    );
    expectRejected(
      {
        ...step,
        params: {
          ...step.params,
          aggregations: [{ ...step.params.aggregations[0], alias: "group" }]
        }
      },
      "cannot duplicate a key name"
    );
    expectRejected({ ...step, params: { ...step.params, extra: true } }, "invalid fields");
  });

  it("strictly validates native R Min-max scale, Round, Floor, and Ceiling payloads", () => {
    const steps = [
      {
        id: "scale-in-place",
        kind: "minMaxScale",
        params: { column: { id: "r:c:0", name: "value" } }
      },
      {
        id: "scale-derived",
        kind: "minMaxScale",
        params: { column: { id: "r:c:0", name: "value" }, newColumn: "scaled" }
      },
      {
        id: "round-negative-digits",
        kind: "roundNumber",
        params: { column: { id: "r:c:0", name: "value" }, decimals: -3 }
      },
      {
        id: "round-positive-digits",
        kind: "roundNumber",
        params: { column: { id: "r:c:0", name: "value" }, decimals: 4, newColumn: "rounded" }
      },
      {
        id: "floor-step",
        kind: "floorNumber",
        params: { column: { id: "r:c:0", name: "value" } }
      },
      {
        id: "ceiling-step",
        kind: "ceilNumber",
        params: { column: { id: "r:c:0", name: "value" }, newColumn: "ceiling_value" }
      }
    ] as const;
    for (const step of steps) {
      const request: RKernelRequest & { readonly kind: "previewStep" } = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step, page: pageWindow() }
      };
      expect(legacyParsedRequest(request)).toEqual(request);
    }

    const expectRejected = (step: unknown, _message?: string) => {
      expect(() =>
        encodeRKernelRequest({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: previewRequestId,
          kind: "previewStep",
          payload: { sessionId, revision: 0, step, page: pageWindow() }
        } as RKernelRequest)
      ).toThrow();
    };
    expectRejected({ ...steps[0], params: { ...steps[0].params, decimals: 0 } }, "invalid fields");
    expectRejected(
      { ...steps[2], params: { ...steps[2].params, decimals: 1.5 } },
      "request.payload.step.params.decimals"
    );
    expectRejected(
      { ...steps[2], params: { ...steps[2].params, decimals: 2_147_483_648 } },
      "request.payload.step.params.decimals"
    );
    expectRejected(
      { ...steps[2], params: { ...steps[2].params, decimals: -2_147_483_648 } },
      "request.payload.step.params.decimals"
    );
    expectRejected({ ...steps[4], params: { ...steps[4].params, decimals: 0 } }, "invalid fields");
    expectRejected(
      { ...steps[5], params: { ...steps[5].params, newColumn: "" } },
      "request.payload.step.params.newColumn"
    );
    expectRejected({ ...steps[3], params: { ...steps[3].params, unexpected: true } }, "invalid fields");
    const missingColumn = structuredClone(steps[1]) as unknown as { params: Record<string, unknown> };
    delete missingColumn.params.column;
    expectRejected(missingColumn, "invalid fields");
  });

  it("strictly validates native R Formula and Format Datetime payloads", () => {
    const formulaWithScalar = {
      id: "formula-scalar",
      kind: "formula",
      params: {
        leftColumn: { id: "r:c:0", name: "value" },
        operator: "multiply",
        value: 2.5,
        newColumn: "scaled value"
      }
    } as const;
    const formulaWithColumn = {
      id: "formula-column",
      kind: "formula",
      params: {
        leftColumn: { id: "r:c:0", name: "value" },
        operator: "subtract",
        rightColumn: { id: "r:c:1", name: "baseline" },
        newColumn: "difference"
      }
    } as const;
    const formulaWithChain = {
      id: "formula-chain",
      kind: "formula",
      params: {
        leftColumn: { id: "r:c:0", name: "value" },
        newColumn: "chained",
        terms: [
          { operator: "subtract", value: 4 },
          { operator: "multiply", rightColumn: { id: "r:c:1", name: "baseline" } },
          { operator: "add", value: "9007199254740993" }
        ]
      }
    } as const;
    const formatInPlace = {
      id: "format-in-place",
      kind: "formatDatetime",
      params: { column: { id: "r:c:2", name: "recorded at" }, format: "%Y-%m-%d" }
    } as const;
    const formatAppended = {
      id: "format-appended",
      kind: "formatDatetime",
      params: {
        column: { id: "r:c:2", name: "recorded at" },
        format: "%Y-%m-%d %H:%M:%S",
        newColumn: "recorded label"
      }
    } as const;

    const formulaIntegerLiterals = [
      "0",
      "-2",
      "9007199254740993",
      "1152921504606846976",
      "1267650600228229401496703205376"
    ].map((value) => ({ ...formulaWithScalar, params: { ...formulaWithScalar.params, value } }));
    for (const step of [
      formulaWithScalar,
      ...formulaIntegerLiterals,
      formulaWithColumn,
      formulaWithChain,
      formatInPlace,
      formatAppended
    ]) {
      const request: RKernelRequest & { readonly kind: "previewStep" } = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step, page: pageWindow() }
      };
      expect(legacyParsedRequest(request)).toEqual(request);
    }

    const expectRejected = (step: unknown, _message?: string) => {
      expect(() =>
        encodeRKernelRequest({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: previewRequestId,
          kind: "previewStep",
          payload: { sessionId, revision: 0, step, page: pageWindow() }
        } as RKernelRequest)
      ).toThrow();
    };

    expectRejected({ ...formulaWithScalar, params: { ...formulaWithScalar.params, extra: true } }, "invalid fields");
    expectRejected(
      { ...formulaWithScalar, params: { ...formulaWithScalar.params, operator: "quotient" } },
      "unsupported operator"
    );
    expectRejected(
      {
        ...formulaWithScalar,
        params: {
          ...formulaWithScalar.params,
          rightColumn: formulaWithColumn.params.rightColumn
        }
      },
      "exactly one right column or numeric value"
    );
    const formulaWithoutOperand = structuredClone(formulaWithScalar) as unknown as {
      params: Record<string, unknown>;
    };
    delete formulaWithoutOperand.params.value;
    expectRejected(formulaWithoutOperand, "exactly one right column or numeric value");
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "2.5",
      "+2",
      "02",
      "-0",
      "2\n",
      "1e2",
      "9".repeat(310)
    ]) {
      expectRejected({ ...formulaWithScalar, params: { ...formulaWithScalar.params, value } }, "formula value must be");
    }
    expectRejected(
      { ...formulaWithScalar, params: { ...formulaWithScalar.params, newColumn: "" } },
      "request.payload.step.params.newColumn"
    );
    for (const terms of [
      [],
      Array.from({ length: 9 }, () => ({ operator: "add", value: 1 })),
      [{ value: 1 }],
      [{ operator: "log", value: 1 }],
      [{ operator: "add" }],
      [{ operator: "add", value: 1, rightColumn: formulaWithColumn.params.rightColumn }],
      [{ operator: "add", value: 1, extra: true }],
      [{ operator: "add", value: "2.5" }],
      [{ operator: "add", rightColumn: { id: "r:c:1", name: "baseline" }, value: 2 }]
    ]) {
      expectRejected({
        ...formulaWithChain,
        params: { leftColumn: formulaWithChain.params.leftColumn, newColumn: "chained", terms }
      });
    }
    for (const legacy of [{ operator: "add" }, { rightColumn: formulaWithColumn.params.rightColumn }, { value: 2 }]) {
      expectRejected({
        ...formulaWithChain,
        params: { ...formulaWithChain.params, ...legacy }
      });
    }
    expectRejected({ ...formatInPlace, params: { ...formatInPlace.params, extra: true } }, "invalid fields");
    const formatWithoutPattern = structuredClone(formatInPlace) as unknown as {
      params: Record<string, unknown>;
    };
    delete formatWithoutPattern.params.format;
    expectRejected(formatWithoutPattern, "invalid fields");
    expectRejected(
      { ...formatInPlace, params: { ...formatInPlace.params, format: "" } },
      "request.payload.step.params.format"
    );
    expectRejected(
      { ...formatAppended, params: { ...formatAppended.params, newColumn: "" } },
      "request.payload.step.params.newColumn"
    );
  });

  it("strictly validates native R categorical payloads and permits duplicate removed labels", () => {
    const oneHot = {
      id: "one-hot",
      kind: "oneHotEncode",
      params: {
        columns: [
          { id: "r:c:0", name: "duplicate" },
          { id: "r:c:1", name: "duplicate" }
        ],
        prefixSeparator: "",
        dropOriginal: true
      }
    } as const;
    const multiLabel = {
      id: "multi-label",
      kind: "multiLabelBinarize",
      params: {
        column: { id: "r:c:2", name: "labels" },
        delimiter: "::",
        prefix: "",
        dropOriginal: false
      }
    } as const;
    for (const step of [oneHot, multiLabel]) {
      const request: RKernelRequest & { readonly kind: "previewStep" } = {
        transportVersion: R_KERNEL_TRANSPORT_VERSION,
        requestId: previewRequestId,
        kind: "previewStep",
        payload: { sessionId, revision: 0, step, page: pageWindow() }
      };
      expect(legacyParsedRequest(request)).toEqual(request);
    }

    const expectRejected = (step: unknown, _message?: string) => {
      expect(() =>
        encodeRKernelRequest({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: previewRequestId,
          kind: "previewStep",
          payload: { sessionId, revision: 0, step, page: pageWindow() }
        } as RKernelRequest)
      ).toThrow();
    };
    expectRejected({ ...oneHot, params: { ...oneHot.params, columns: [] } }, "bounded non-empty array");
    expectRejected(
      { ...oneHot, params: { ...oneHot.params, columns: [oneHot.params.columns[0], oneHot.params.columns[0]] } },
      "repeated identity"
    );
    expectRejected({ ...oneHot, params: { ...oneHot.params, columns: ["duplicate"] } }, "must be an object");
    expectRejected({ ...oneHot, params: { ...oneHot.params, dropOriginal: "yes" } }, "drop-original flag");
    expectRejected(
      { ...oneHot, params: { ...oneHot.params, prefixSeparator: "x".repeat(R_FRAME_CONTRACT_LIMITS.textBytes + 1) } },
      "prefixSeparator"
    );
    expectRejected({ ...multiLabel, params: { ...multiLabel.params, delimiter: "" } }, "delimiter");
    expectRejected({ ...multiLabel, params: { ...multiLabel.params, prefix: 1 } }, "prefix");
    expectRejected({ ...multiLabel, params: { ...multiLabel.params, dropOriginal: 1 } }, "drop-original flag");
    expectRejected({ ...multiLabel, params: { ...multiLabel.params, extra: true } }, "invalid fields");

    const duplicateInputSchema = [
      { ...minimalFramePage().schema[0]!, id: "r:c:0", name: "duplicate", position: 0 },
      { ...minimalFramePage().schema[0]!, id: "r:c:1", name: "duplicate", position: 1 }
    ];
    const response = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: { ...minimalRenameDiff(), removedColumns: ["duplicate", "duplicate"] },
      code: "open_wrangler_result <- frame\n"
    };
    expect(
      decodeRKernelResponseJson(JSON.stringify(response), previewRequestId, { inputSchema: duplicateInputSchema })
    ).toMatchObject({ kind: "stepPreview", diff: { removedColumns: ["duplicate", "duplicate"] } });
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({ ...response, diff: { ...response.diff, addedColumns: ["encoded", "encoded"] } }),
        previewRequestId,
        { inputSchema: duplicateInputSchema }
      )
    ).toThrow("added-column diff names must be unique");
  });

  it("strictly validates native R Cast requests and type-changing cell diffs", () => {
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "cast-step",
          kind: "castColumn",
          params: { column: { id: "r:c:0", name: "value" }, dtype: "float" }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const withFormat = (inputFormat: unknown, dtype = "datetime") =>
      ({
        ...request,
        payload: {
          ...request.payload,
          step: {
            id: "cast-date",
            kind: "castColumn",
            params: { column: { id: "r:c:0", name: "value" }, dtype, inputFormat }
          }
        }
      }) as RKernelRequest;
    for (const inputFormat of ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"]) {
      const formatted = withFormat(inputFormat);
      expect(legacyParsedRequest(formatted)).toEqual(formatted);
      expect(() => encodeRKernelRequest(withFormat(inputFormat, "date"))).toThrow();
    }
    for (const inputFormat of [undefined, null, "", "%d/%m/%Y", 1, {}, []]) {
      expect(() => encodeRKernelRequest(withFormat(inputFormat))).toThrow();
    }

    const response = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalCastFloatFramePage(),
      diff: {
        ...minimalRenameDiff(),
        changedCells: 1,
        cells: [
          {
            rowNumber: 0,
            columnId: "r:c:0",
            column: "value",
            before: { kind: "integer", raw: "1", display: "1", isNull: false, isNaN: false },
            after: { kind: "number", raw: "1", display: "1", isNull: false, isNaN: false }
          }
        ]
      },
      code: "open_wrangler_result <- frame\n"
    });
    expect(
      decodeRKernelResponseJson(response, previewRequestId, { inputSchema: minimalFramePage().schema })
    ).toMatchObject({
      kind: "stepPreview",
      page: { schema: [expect.objectContaining({ id: "r:c:0", rawType: "double", type: "float" })] },
      diff: {
        changedCells: 1,
        cells: [
          expect.objectContaining({
            before: expect.objectContaining({ kind: "integer", raw: "1" }),
            after: expect.objectContaining({ kind: "number", raw: 1 })
          })
        ]
      }
    });

    const inspection = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: inspectRequestId,
      kind: "stepInspectionPage",
      sessionId,
      revision: 2,
      stepId: "cast-step",
      stepIndex: 0,
      side: "output",
      page: inspectionWirePage(minimalCastFloatFramePage())
    });
    expect(
      decodeRKernelResponseJson(inspection, inspectRequestId, {
        outputSchema: minimalCastFloatFramePage().schema,
        inspectionSide: "output"
      })
    ).toMatchObject({
      kind: "stepInspectionPage",
      side: "output",
      stepId: "cast-step",
      page: { schema: [expect.objectContaining({ type: "float" })] }
    });

    const unsupported = structuredClone(request) as unknown as {
      payload: { step: { params: { dtype: string } } };
    };
    unsupported.payload.step.params.dtype = "decimal";
    expect(() => encodeRKernelRequest(unsupported as unknown as RKernelRequest)).toThrow();

    const derived = structuredClone(request) as unknown as {
      payload: { step: { params: Record<string, unknown> } };
    };
    derived.payload.step.params.newColumn = "value cast";
    expect(() => encodeRKernelRequest(derived as unknown as RKernelRequest)).toThrow("invalid fields");

    const malformedBefore = JSON.parse(response) as {
      diff: { cells: Array<{ before: Record<string, unknown> }> };
    };
    malformedBefore.diff.cells[0]!.before = {
      kind: "number",
      raw: "not-a-number",
      display: "not-a-number",
      isNull: false,
      isNaN: false
    };
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(malformedBefore), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toThrow("response.diff.cells[0].before is invalid");

    const outOfRangeBaseInteger = JSON.parse(response) as {
      diff: { cells: Array<{ before: Record<string, unknown> }> };
    };
    outOfRangeBaseInteger.diff.cells[0]!.before = {
      kind: "integer",
      raw: "9223372036854775807",
      display: "9223372036854775807",
      isNull: false,
      isNaN: false
    };
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(outOfRangeBaseInteger), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toThrow("response.diff.cells[0].before is invalid");

    const factorOutsideLevels = JSON.parse(response) as {
      diff: { cells: Array<{ before: Record<string, unknown> }> };
    };
    factorOutsideLevels.diff.cells[0]!.before = {
      kind: "string",
      raw: "BETA",
      display: "BETA",
      isNull: false,
      isNaN: false
    };
    const factorInputSchema = minimalFramePage().schema.map((column) => ({
      ...column,
      rawType: "factor",
      type: "string" as const,
      semantics: {
        kind: "factor" as const,
        storageMode: "integer" as const,
        classes: ["factor"],
        levels: ["ALPHA"],
        ordered: false
      }
    }));
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(factorOutsideLevels), previewRequestId, {
        inputSchema: factorInputSchema
      })
    ).toThrow("response.diff.cells[0].before is invalid");

    const oversizedBefore = JSON.parse(response) as {
      diff: { cells: Array<{ before: Record<string, unknown> }> };
    };
    oversizedBefore.diff.cells[0]!.before = {
      kind: "string",
      raw: "x".repeat(R_FRAME_CONTRACT_LIMITS.textBytes + 1),
      display: "x",
      isNull: false,
      isNaN: false
    };
    expect(() =>
      decodeRKernelResponseJson(JSON.stringify(oversizedBefore), previewRequestId, {
        inputSchema: minimalFramePage().schema
      })
    ).toThrow("response.diff.cells[0].before is invalid");
  });

  it("strictly validates native R Drop Columns requests and structural diffs", () => {
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "drop-step",
          kind: "dropColumns",
          params: { columns: [{ id: "r:c:0", name: "value" }] }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const duplicate = structuredClone(request) as unknown as {
      payload: { step: { params: { columns: Array<{ id: string; name: string }> } } };
    };
    duplicate.payload.step.params.columns.push({
      id: "r:c:0",
      name: "value"
    });
    expect(() => encodeRKernelRequest(duplicate as unknown as RKernelRequest)).toThrow();

    const empty = structuredClone(request) as unknown as {
      payload: { step: { params: { columns: Array<{ id: string; name: string }> } } };
    };
    empty.payload.step.params.columns.length = 0;
    expect(() => encodeRKernelRequest(empty as unknown as RKernelRequest)).toThrow();

    const response = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: { ...minimalRenameDiff(), removedColumns: ["value"] },
      code: "open_wrangler_result <- frame\n"
    });
    expect(
      decodeRKernelResponseJson(response, previewRequestId, { inputSchema: minimalFramePage().schema })
    ).toMatchObject({
      kind: "stepPreview",
      diff: { removedColumns: ["value"] }
    });
  });

  it("strictly validates ordered native R Select Columns requests and structural diffs", () => {
    const request: RKernelRequest & { readonly kind: "previewStep" } = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "previewStep",
      payload: {
        sessionId,
        revision: 0,
        step: {
          id: "select-step",
          kind: "selectColumns",
          params: {
            columns: [
              { id: "r:c:2", name: "date" },
              { id: "r:c:0", name: "value" }
            ]
          }
        },
        page: pageWindow()
      }
    };
    expect(legacyParsedRequest(request)).toEqual(request);

    const duplicate = structuredClone(request) as unknown as {
      payload: { step: { params: { columns: Array<{ id: string; name: string }> } } };
    };
    duplicate.payload.step.params.columns.push({ id: "r:c:2", name: "date" });
    expect(() => encodeRKernelRequest(duplicate as unknown as RKernelRequest)).toThrow();

    const empty = structuredClone(request) as unknown as {
      payload: { step: { params: { columns: Array<{ id: string; name: string }> } } };
    };
    empty.payload.step.params.columns.length = 0;
    expect(() => encodeRKernelRequest(empty as unknown as RKernelRequest)).toThrow();

    const oversized = structuredClone(request) as unknown as {
      payload: { step: { params: { columns: Array<{ id: string; name: string }> } } };
    };
    oversized.payload.step.params.columns = Array.from({ length: R_FRAME_CONTRACT_LIMITS.columns + 1 }, (_, index) => ({
      id: `r:c:${index}`,
      name: `column-${index}`
    }));
    expect(() => encodeRKernelRequest(oversized as unknown as RKernelRequest)).toThrow("bounded non-empty array");

    const response = JSON.stringify({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: previewRequestId,
      kind: "stepPreview",
      sessionId,
      revision: 1,
      page: minimalFramePage(),
      diff: { ...minimalRenameDiff(), removedColumns: ["count"] },
      code: "open_wrangler_result <- frame\n"
    });
    expect(
      decodeRKernelResponseJson(response, previewRequestId, { inputSchema: minimalFramePage().schema })
    ).toMatchObject({
      kind: "stepPreview",
      diff: { removedColumns: ["count"] }
    });
  });

  it("validates R filter operators, typed selections, and value limits before dispatch", () => {
    const valid: RKernelRequest = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: pageRequestId,
      kind: "getPage",
      payload: {
        sessionId,
        page: {
          ...pageWindow(),
          view: {
            filters: [
              {
                column: { id: "r:c:0", name: "value" },
                type: "float",
                predicates: [{ kind: "predicate", operator: "isNaN" }],
                valueFilter: {
                  kind: "values",
                  selectedValues: [
                    {
                      kind: "typedSelection",
                      version: 1,
                      columnType: "float",
                      cell: {
                        kind: "infinity",
                        raw: null,
                        display: "Inf",
                        isNull: false,
                        isNaN: false,
                        sign: 1
                      }
                    }
                  ],
                  includeNulls: false,
                  includeNaN: false
                }
              }
            ],
            sorts: []
          }
        }
      }
    };
    expect(legacyParsedRequest(valid)).toEqual(valid);

    const invalidOperator = structuredClone(valid) as RKernelRequest & { readonly kind: "getPage" };
    const operatorFilter = invalidOperator.payload.page.view.filters[0] as unknown as { type: string };
    operatorFilter.type = "string";
    expect(() => encodeRKernelRequest(invalidOperator)).toThrow("is invalid");

    const invalidSelection = structuredClone(valid) as RKernelRequest & { readonly kind: "getPage" };
    const selection = invalidSelection.payload.page.view.filters[0]?.valueFilter?.selectedValues[0] as {
      columnType: string;
    };
    selection.columnType = "integer";
    expect(() => encodeRKernelRequest(invalidSelection)).toThrow("typed selection");

    const valuesRequest: RKernelRequest = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: valuesRequestId,
      kind: "getColumnValues",
      payload: {
        sessionId,
        column: { id: "r:c:0", name: "value" },
        view: emptyView(),
        search: null,
        limit: 0
      }
    };
    expect(() => encodeRKernelRequest(valuesRequest)).toThrow("must be positive");
  });

  it("rejects extra or malformed request fields before kernel dispatch", () => {
    const valid = openRequest();
    const invalidRequests = [
      { ...valid, extra: true },
      { ...valid, payload: { ...valid.payload, extra: true } },
      { ...valid, payload: { ...valid.payload, page: { ...valid.payload.page, extra: true } } },
      {
        ...valid,
        payload: {
          ...valid.payload,
          page: {
            ...valid.payload.page,
            view: { ...valid.payload.page.view, sorts: [{ ...sortRule(), extra: true }] }
          }
        }
      },
      {
        ...valid,
        payload: {
          ...valid.payload,
          page: {
            ...valid.payload.page,
            view: {
              ...valid.payload.page.view,
              sorts: [{ ...sortRule(), column: { ...sortRule().column, extra: true } }]
            }
          }
        }
      }
    ];

    for (const request of invalidRequests) {
      expect(() => encodeRKernelRequest(request as unknown as RKernelRequest)).toThrow("invalid fields");
    }
    expect(() => encodeRKernelRequest(null as unknown as RKernelRequest)).toThrow("must be an object");
  });

  it.each([
    ["invalid_source", "Excel sheet discovery requires the retained Excel file source", false],
    ["operation-output-too-large", "Pivot wider would exceed the portable 2,048-column limit", true],
    ["read_in_progress", "This R session already has two pending profiles", true],
    ["unknown_profile", "The requested R profile is no longer available", true]
  ])("preserves the native %s diagnostic", (code, message, recoverable) => {
    const response = {
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: summaryRequestId,
      kind: "error",
      code,
      message,
      recoverable
    };
    const decoded = decodeRKernelResponseJson(JSON.stringify(response), summaryRequestId);
    expect(decoded).toEqual(response);
    if (decoded.kind !== "error") throw new Error("Expected a native R diagnostic.");
    expect(new RKernelDiagnosticError(decoded).diagnostic).toEqual(response);
  });

  it("rejects malformed response fields and oversized diagnostics", () => {
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: openRequestId,
          kind: "closed",
          sessionId,
          extra: true
        }),
        openRequestId
      )
    ).toThrow("invalid fields");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: openRequestId,
          kind: "error",
          code: "runtime_error",
          message: "x".repeat(4_097),
          recoverable: false
        }),
        openRequestId
      )
    ).toThrow("UTF-8 byte limit");
    expect(() =>
      decodeRKernelResponseJson(
        JSON.stringify({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: openRequestId,
          kind: "error",
          code: "unsupported-row-names",
          message: "legacy frame error",
          recoverable: false
        }),
        openRequestId
      )
    ).toThrow("invalid diagnostic code");
  });
});
