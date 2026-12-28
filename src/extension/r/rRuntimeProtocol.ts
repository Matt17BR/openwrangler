import { decodeRDependencyRequirements } from "./rDependencyRequirements";
import { validateExcelSheetNames } from "../files/excelSheetNames";
import { decodeRFramePage, R_FRAME_CONTRACT_LIMITS } from "./rFrameContract";
import { isRLibrary, PROTOCOL_VERSION, type RLibrary } from "../../shared/protocol";
import { isFindQuery } from "../../shared/find";
import {
  isExportOptions,
  isLookupFile,
  isLookupFileColumns,
  isOpenWranglerResponse
} from "../../shared/protocolValidation";
import { isRecord } from "../../shared/runtimeGuards";
import {
  R_KERNEL_EXPORT_CHUNK_BYTES,
  R_KERNEL_MAX_REQUEST_BYTES,
  R_KERNEL_MAX_RESPONSE_BYTES,
  maximumDiagnosticBytes,
  maximumGeneratedCodeBytes,
  maximumStepIdBytes,
  maximumVariableNameBytes,
  rKernelDiagnosticCodes,
  type RKernelDiagnosticCode,
  type RKernelFoundCell,
  type RKernelRequest,
  type RKernelResponse,
  type RKernelResponseDecodeContext
} from "./rRuntimeProtocolTypes";
import {
  boundedBase64,
  boundedInteger,
  boundedText,
  decodeExportFormat,
  decodeExportFormats,
  decodeInspectionPage,
  decodeRetainedByExampleStep,
  decodeViewQuery,
  exactRecord,
  expectedMutationInputSchema,
  expectedMutationOutputSchema,
  fail,
  identifier,
  validateColumnReference,
  validateColumnReferences,
  validateMutationDiff,
  validatePage,
  validateRColumnSummaries,
  validateRDatasetStats,
  validateTransformStep,
  validateViewQuery
} from "./rRuntimeProtocolValidation";
export {
  assertRKernelByExampleTransportStrings,
  assertRKernelCustomCodeTransportCode
} from "./rRuntimeProtocolValidation";

export {
  R_KERNEL_DIAGNOSTIC_CODES,
  R_KERNEL_EXPORT_CHUNK_BYTES,
  R_KERNEL_MAX_CUSTOM_CODE_BYTES,
  R_KERNEL_MAX_REQUEST_BYTES,
  R_KERNEL_MAX_RESPONSE_BYTES,
  type RKernelAggregationOperation,
  type RKernelByExampleStep,
  type RKernelCellsFoundResponse,
  type RKernelClosedResponse,
  type RKernelColumnFilter,
  type RKernelColumnReference,
  type RKernelColumnValuesResponse,
  type RKernelDataExportChunkResponse,
  type RKernelDataExportClosedResponse,
  type RKernelDataExportResult,
  type RKernelDataExportedResponse,
  type RKernelDatasetStatsClosedResponse,
  type RKernelDatasetStatsCompleteResponse,
  type RKernelDatasetStatsPendingResponse,
  type RKernelDatasetStatsResponse,
  type RKernelDatasetStatsResult,
  type RKernelDiagnosticCode,
  type RKernelErrorResponse,
  type RKernelExcelSheetsResponse,
  type RKernelExportFormat,
  type RKernelFillMissingReplacement,
  type RKernelFindOrigin,
  type RKernelFindQuery,
  type RKernelFindResult,
  type RKernelFoundCell,
  type RKernelGroupByStep,
  type RKernelLookupFileDescribedResponse,
  type RKernelLookupFileDescription,
  type RKernelPageResponse,
  type RKernelPageWindow,
  type RKernelPlanUpdatedResponse,
  type RKernelPlanUpdatedResult,
  type RKernelRedoUpdatedResponse,
  type RKernelRequest,
  type RKernelRequestBody,
  type RKernelResponse,
  type RKernelResponseDecodeContext,
  type RKernelRetainedByExampleStep,
  type RKernelRunnableScriptResponse,
  type RKernelRunnableScriptResult,
  type RKernelSortRule,
  type RKernelStepInspectionInfoResponse,
  type RKernelStepInspectionPageResponse,
  type RKernelStepInspectionResult,
  type RKernelStepPreviewResponse,
  type RKernelStepPreviewResult,
  type RKernelSummaryClosedResponse,
  type RKernelSummaryCompleteResponse,
  type RKernelSummaryPendingResponse,
  type RKernelSummaryResponse,
  type RKernelTransformFilterModel,
  type RKernelTransformStep,
  type RKernelType,
  type RKernelViewQuery
} from "./rRuntimeProtocolTypes";

export function validateRKernelRequest(request: RKernelRequest): void {
  validateRequest(request);
}

export function encodeRKernelRequest(request: RKernelRequest): string {
  validateRequest(request);
  const encoded = JSON.stringify(request);
  if (Buffer.byteLength(encoded, "utf8") > R_KERNEL_MAX_REQUEST_BYTES) {
    fail("R kernel request exceeds the byte limit.");
  }
  return encoded;
}

export function decodeRKernelResponseJson(
  payload: string,
  expectedRequestId: string,
  context: RKernelResponseDecodeContext = {}
): RKernelResponse {
  if (typeof payload !== "string") fail("R kernel response must be a string.");
  if (Buffer.byteLength(payload, "utf8") > R_KERNEL_MAX_RESPONSE_BYTES) {
    fail("R kernel response exceeds the byte limit.");
  }
  const expected = identifier(expectedRequestId, "expected request ID");
  let envelope: unknown;
  try {
    envelope = JSON.parse(payload) as unknown;
  } catch {
    fail("R kernel response is not valid JSON.");
  }
  const record = exactRecord(envelope, ["protocolVersion", "requestId", "response"], "R kernel response envelope");
  if (record.protocolVersion !== PROTOCOL_VERSION) fail("R kernel response version is unsupported.");
  if (identifier(record.requestId, "response.requestId") !== expected) {
    fail("R kernel response is stale or mis-correlated.");
  }
  return decodeKernelResponseBody(record.response, expected, context);
}

function decodeKernelResponseBody(
  value: unknown,
  expected: string,
  context: RKernelResponseDecodeContext
): RKernelResponse {
  if (!isRecord(value) || typeof value.kind !== "string") fail("R kernel response must be an object.");
  const kind = value.kind;
  if (kind === "excelSheets") {
    const record = exactRecord(value, ["kind", "sessionId", "sheets"]);
    return Object.freeze({
      kind: "excelSheets" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      sheets: Object.freeze(validateExcelSheetNames(record.sheets))
    });
  }
  if (kind === "page") {
    const record = exactRecord(
      value,
      context.expectExportFormats
        ? ["kind", "sessionId", "exportFormats", "library", "page"]
        : ["kind", "sessionId", "page"]
    );
    const exportFormats = context.expectExportFormats
      ? decodeExportFormats(record.exportFormats, "response.exportFormats")
      : undefined;
    if (context.expectExportFormats && !isRLibrary(record.library)) fail("R kernel response library is invalid.");
    return Object.freeze({
      kind: "page" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      ...(exportFormats === undefined ? {} : { exportFormats }),
      ...(context.expectExportFormats ? { library: record.library as RLibrary } : {}),
      page: decodeRFramePage(record.page)
    });
  }
  if (kind === "summaryPending" || kind === "summaryClosed") {
    const record = exactRecord(value, [
      "kind",
      "sessionId",
      "summaryId",
      ...(kind === "summaryPending" ? ["revision"] : [])
    ]);
    return Object.freeze({
      sessionId: identifier(record.sessionId, "response.sessionId"),
      summaryId: identifier(record.summaryId, "response.summaryId"),
      ...(kind === "summaryPending"
        ? { kind, revision: boundedInteger(record.revision, "response.revision", 2_147_483_647) }
        : { kind })
    });
  }
  if (kind === "datasetStatsPending" || kind === "datasetStatsClosed") {
    const record = exactRecord(value, [
      "kind",
      "sessionId",
      "statsId",
      ...(kind === "datasetStatsPending" ? ["revision"] : [])
    ]);
    return Object.freeze({
      sessionId: identifier(record.sessionId, "response.sessionId"),
      statsId: identifier(record.statsId, "response.statsId"),
      ...(kind === "datasetStatsPending"
        ? { kind, revision: boundedInteger(record.revision, "response.revision", 2_147_483_647) }
        : { kind })
    });
  }
  if (kind === "summary" || kind === "summaryComplete") {
    const record = exactRecord(value, [
      "kind",
      "sessionId",
      "summaries",
      ...(kind === "summaryComplete" ? ["summaryId", "revision"] : [])
    ]);
    const candidate: unknown = {
      kind: "summary",
      revision: 0,
      viewRequestId: "r-kernel-profile",
      summaries: record.summaries
    };
    if (!isOpenWranglerResponse(candidate) || candidate.kind !== "summary") {
      fail("R kernel summary response is invalid.");
    }
    if (
      candidate.summaries.length === 0 ||
      candidate.summaries.length > R_FRAME_CONTRACT_LIMITS.profileColumns ||
      candidate.summaries.some(
        (summary) =>
          summary.topValues.length > R_FRAME_CONTRACT_LIMITS.topValues ||
          (summary.visualization?.kind === "numeric" &&
            summary.visualization.bins.length > R_FRAME_CONTRACT_LIMITS.histogramBins) ||
          (summary.visualization?.kind === "categorical" &&
            summary.visualization.categories.length > R_FRAME_CONTRACT_LIMITS.topValues)
      )
    ) {
      fail("R kernel summary response exceeds its profile limits.");
    }
    validateRColumnSummaries(candidate.summaries);
    return Object.freeze({
      ...(kind === "summaryComplete"
        ? {
            kind,
            summaryId: identifier(record.summaryId, "response.summaryId"),
            revision: boundedInteger(record.revision, "response.revision", 2_147_483_647)
          }
        : { kind }),
      sessionId: identifier(record.sessionId, "response.sessionId"),
      summaries: Object.freeze(candidate.summaries)
    });
  }
  if (kind === "datasetStats" || kind === "datasetStatsComplete") {
    const record = exactRecord(value, [
      "kind",
      "sessionId",
      "totalRows",
      "stats",
      ...(kind === "datasetStatsComplete" ? ["statsId", "revision"] : [])
    ]);
    const totalRows = boundedInteger(record.totalRows, "response.totalRows", R_FRAME_CONTRACT_LIMITS.rows);
    const candidate: unknown = {
      kind: "datasetStats",
      revision: 0,
      viewRequestId: "r-kernel-profile",
      stats: record.stats
    };
    if (!isOpenWranglerResponse(candidate) || candidate.kind !== "datasetStats") {
      fail("R kernel dataset-statistics response is invalid.");
    }
    if (candidate.stats.missingValuesByColumn.length > R_FRAME_CONTRACT_LIMITS.columns) {
      fail("R kernel dataset-statistics response exceeds the column limit.");
    }
    validateRDatasetStats(candidate.stats, totalRows);
    return Object.freeze({
      ...(kind === "datasetStatsComplete"
        ? {
            kind,
            statsId: identifier(record.statsId, "response.statsId"),
            revision: boundedInteger(record.revision, "response.revision", 2_147_483_647)
          }
        : { kind }),
      sessionId: identifier(record.sessionId, "response.sessionId"),
      totalRows,
      stats: Object.freeze(candidate.stats)
    });
  }
  if (kind === "columnValues") {
    const record = exactRecord(value, ["kind", "sessionId", "column", "values", "hasMore"]);
    const candidate: unknown = {
      kind: "columnValues",
      revision: 0,
      viewRequestId: "r-kernel-values",
      column: record.column,
      values: record.values,
      hasMore: record.hasMore
    };
    if (!isOpenWranglerResponse(candidate) || candidate.kind !== "columnValues") {
      fail("R kernel column-values response is invalid.");
    }
    if (candidate.values.length > 10_000) fail("R kernel column-values response exceeds the value limit.");
    for (const [index, entry] of candidate.values.entries()) {
      boundedText(entry.value, `response.values[${index}].value`, R_FRAME_CONTRACT_LIMITS.textBytes, true);
      if (entry.count <= 0 || entry.selectionValue === undefined || entry.selectionValue === null) {
        fail("R kernel column-values response requires a typed selection for every value.");
      }
    }
    return Object.freeze({
      kind: "columnValues" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      column: boundedText(record.column, "response.column", maximumVariableNameBytes, true),
      values: Object.freeze(candidate.values),
      hasMore: candidate.hasMore
    });
  }
  if (kind === "lookupFileDescribed") {
    const record = exactRecord(value, ["kind", "sessionId", "columns", "rowCount"]);
    if (!isLookupFileColumns(record.columns)) fail("R kernel lookup-file description is invalid.");
    return Object.freeze({
      kind: "lookupFileDescribed" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      columns: Object.freeze(record.columns.map((column) => Object.freeze({ ...column }))),
      rowCount: boundedInteger(record.rowCount, "response.rowCount", R_FRAME_CONTRACT_LIMITS.rows)
    });
  }
  if (kind === "cellsFound") {
    const record = exactRecord(value, ["kind", "sessionId", "matchCount"], ["match"]);
    const matchCount = boundedInteger(
      record.matchCount,
      "response.matchCount",
      R_FRAME_CONTRACT_LIMITS.rows * R_FRAME_CONTRACT_LIMITS.columns
    );
    let match: RKernelFoundCell | undefined;
    if (record.match !== undefined) {
      const found = exactRecord(record.match, ["row", "column", "ordinal"], ["position"], "R kernel found cell");
      const ordinal = boundedInteger(found.ordinal, "response.match.ordinal", matchCount);
      if (ordinal < 1) fail("response.match.ordinal must be positive.");
      match = Object.freeze({
        row: boundedInteger(found.row, "response.match.row", R_FRAME_CONTRACT_LIMITS.rows - 1),
        column: validateColumnReference(found.column, "response.match.column"),
        ordinal,
        ...(found.position === undefined
          ? {}
          : { position: boundedInteger(found.position, "response.match.position", R_FRAME_CONTRACT_LIMITS.rows - 1) })
      });
    } else if (matchCount > 0) {
      fail("R kernel Find response omitted its match.");
    }
    return Object.freeze({
      kind: "cellsFound" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      matchCount,
      ...(match === undefined ? {} : { match })
    });
  }
  if (kind === "stepPreview" || (kind === "planUpdated" && value.action === "redo")) {
    const expectedPreviewStep = context.previewStep;
    const expectsRetainedStep = expectedPreviewStep?.kind === "byExample";
    const expectsEffectiveView = expectedPreviewStep?.kind === "customCode";
    const record = exactRecord(
      value,
      [
        "kind",
        "sessionId",
        "revision",
        "page",
        "diff",
        "code",
        ...(kind === "planUpdated" ? ["action"] : []),
        ...(expectsRetainedStep ? (["retainedStep"] as const) : []),
        ...(expectsEffectiveView ? (["effectiveView"] as const) : [])
      ],
      ["remainingMissingCells", "warnings"]
    );
    const page = decodeRFramePage(record.page);
    const inputSchema = expectedMutationInputSchema(context, "step preview");
    const retainedStep = expectsRetainedStep
      ? decodeRetainedByExampleStep(record.retainedStep, expectedPreviewStep)
      : undefined;
    const effectiveView = expectsEffectiveView ? decodeViewQuery(record.effectiveView) : undefined;
    let warnings: readonly string[] | undefined;
    if (record.warnings !== undefined) {
      if (!Array.isArray(record.warnings) || record.warnings.length > 64) {
        fail("R kernel response warnings must be a bounded array of strings.");
      }
      warnings = Object.freeze(
        record.warnings.map((warning, index) =>
          boundedText(warning, `response.warnings[${index}]`, maximumDiagnosticBytes, true)
        )
      );
    }
    return Object.freeze({
      ...(kind === "stepPreview"
        ? { kind: "stepPreview" as const }
        : { kind: "planUpdated" as const, action: "redo" as const }),
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      page,
      diff: validateMutationDiff(record.diff, page, inputSchema, expectsEffectiveView),
      code: boundedText(record.code, "response.code", maximumGeneratedCodeBytes, false),
      ...(record.remainingMissingCells === undefined
        ? {}
        : {
            remainingMissingCells: boundedInteger(
              record.remainingMissingCells,
              "response.remainingMissingCells",
              page.shape.rows
            )
          }),
      ...(warnings === undefined ? {} : { warnings }),
      ...(retainedStep === undefined ? {} : { retainedStep }),
      ...(effectiveView === undefined ? {} : { effectiveView })
    });
  }
  if (kind === "planUpdated") {
    const record = exactRecord(value, ["kind", "sessionId", "action", "revision", "page", "code"]);
    if (record.action !== "apply" && record.action !== "discard" && record.action !== "undo") {
      fail("R kernel plan response has an invalid action.");
    }
    return Object.freeze({
      kind: "planUpdated" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      action: record.action,
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      page: decodeRFramePage(record.page),
      code: boundedText(record.code, "response.code", maximumGeneratedCodeBytes, true)
    });
  }
  if (kind === "stepInspectionPage") {
    const record = exactRecord(value, ["kind", "sessionId", "revision", "stepId", "stepIndex", "side", "page"]);
    if (record.side !== "input" && record.side !== "output") {
      fail("R kernel inspection response has an invalid side.");
    }
    if (context.inspectionSide !== record.side) {
      fail("R kernel inspection response does not match the requested side.");
    }
    const schema =
      record.side === "input"
        ? expectedMutationInputSchema(context, "step inspection")
        : expectedMutationOutputSchema(context, "step inspection");
    const page = decodeInspectionPage(record.page, schema, "response.page");
    return Object.freeze({
      kind: "stepInspectionPage" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      stepId: boundedText(record.stepId, "response.stepId", maximumStepIdBytes, false),
      stepIndex: boundedInteger(record.stepIndex, "response.stepIndex", R_FRAME_CONTRACT_LIMITS.columns - 1),
      side: record.side,
      page
    });
  }
  if (kind === "stepInspectionInfo") {
    const record = exactRecord(value, ["kind", "sessionId", "revision", "stepId", "stepIndex", "code"]);
    return Object.freeze({
      kind: "stepInspectionInfo" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      stepId: boundedText(record.stepId, "response.stepId", maximumStepIdBytes, false),
      stepIndex: boundedInteger(record.stepIndex, "response.stepIndex", R_FRAME_CONTRACT_LIMITS.columns - 1),
      code: boundedText(record.code, "response.code", maximumGeneratedCodeBytes, false)
    });
  }
  if (kind === "runnableScript") {
    const record = exactRecord(value, ["kind", "sessionId", "revision", "code"]);
    return Object.freeze({
      kind: "runnableScript" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      code: boundedText(record.code, "response.code", maximumGeneratedCodeBytes, false)
    });
  }
  if (kind === "dataExported") {
    const record = exactRecord(value, [
      "kind",
      "sessionId",
      "revision",
      "exportId",
      "format",
      "rows",
      "columns",
      "bytes"
    ]);
    const format = decodeExportFormat(record.format, "response.format");
    return Object.freeze({
      kind: "dataExported" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      exportId: identifier(record.exportId, "response.exportId"),
      format,
      rows: boundedInteger(record.rows, "response.rows", R_FRAME_CONTRACT_LIMITS.rows),
      columns: boundedInteger(record.columns, "response.columns", R_FRAME_CONTRACT_LIMITS.columns),
      bytes: boundedInteger(record.bytes, "response.bytes", Number.MAX_SAFE_INTEGER)
    });
  }
  if (kind === "dataExportChunk") {
    const record = exactRecord(value, ["kind", "sessionId", "revision", "exportId", "offset", "bytes", "data"]);
    const bytes = boundedInteger(record.bytes, "response.bytes", R_KERNEL_EXPORT_CHUNK_BYTES);
    const data = boundedBase64(record.data, "response.data", R_KERNEL_EXPORT_CHUNK_BYTES);
    if (data.byteLength !== bytes) fail("R kernel data-export chunk length is inconsistent.");
    return Object.freeze({
      kind: "dataExportChunk" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      exportId: identifier(record.exportId, "response.exportId"),
      offset: boundedInteger(record.offset, "response.offset", Number.MAX_SAFE_INTEGER),
      bytes,
      data
    });
  }
  if (kind === "dataExportClosed") {
    const record = exactRecord(value, ["kind", "sessionId", "revision", "exportId"]);
    return Object.freeze({
      kind: "dataExportClosed" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      exportId: identifier(record.exportId, "response.exportId")
    });
  }
  if (kind === "closed") {
    const record = exactRecord(value, ["kind", "sessionId"]);
    return Object.freeze({
      kind: "closed" as const,
      sessionId: identifier(record.sessionId, "response.sessionId")
    });
  }
  if (kind === "error") {
    const record = exactRecord(value, ["kind", "code", "message", "recoverable"], ["requirements"]);
    if (typeof record.code !== "string" || !rKernelDiagnosticCodes.has(record.code)) {
      fail("R kernel response has an invalid diagnostic code.");
    }
    if (typeof record.recoverable !== "boolean") fail("R kernel response has an invalid recovery flag.");
    if (Object.hasOwn(record, "requirements") && record.code !== "missing_package") {
      fail("Only an R missing-package diagnostic may carry dependency requirements.");
    }
    return Object.freeze({
      kind: "error" as const,
      code: record.code as RKernelDiagnosticCode,
      message: boundedText(record.message, "response.message", maximumDiagnosticBytes, false),
      recoverable: record.recoverable,
      ...(Object.hasOwn(record, "requirements")
        ? { requirements: decodeRDependencyRequirements(record.requirements) }
        : {})
    });
  }
  fail("R kernel response has an unsupported kind.");
}

function validateRequest(request: RKernelRequest): void {
  const envelope = exactRecord(request, ["protocolVersion", "requestId", "priority", "request"], "R kernel request");
  if (envelope.protocolVersion !== PROTOCOL_VERSION) fail("R kernel request version is unsupported.");
  if (envelope.priority !== "interactive" && envelope.priority !== "background") {
    fail("R kernel request priority is unsupported.");
  }
  identifier(envelope.requestId, "request.requestId");
  if (!isRecord(envelope.request) || typeof envelope.request.kind !== "string") {
    fail("R kernel request must be an object with a kind.");
  }
  const { kind, ...payload } = envelope.request;
  const record = { kind, payload };
  if (record.kind === "listExcelSheets") {
    const payload = exactRecord(record.payload, ["sessionId"], "R kernel Excel-sheet payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    return;
  }
  if (record.kind === "openSession") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "variableName", "library", "page"],
      ["cloneFromSessionId", "cloneFromRevision"],
      "R kernel open payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    if (!isRLibrary(payload.library)) fail("R kernel request library is invalid.");
    const variableName = boundedText(
      payload.variableName,
      "request.payload.variableName",
      maximumVariableNameBytes,
      false
    );
    if (variableName.length === 0) fail("R variable name may not be empty.");
    if ((payload.cloneFromSessionId === undefined) !== (payload.cloneFromRevision === undefined)) {
      fail("R kernel clone source fields must be provided together.");
    }
    if (payload.cloneFromSessionId !== undefined) {
      identifier(payload.cloneFromSessionId, "request.payload.cloneFromSessionId");
      boundedInteger(payload.cloneFromRevision, "request.payload.cloneFromRevision", Number.MAX_SAFE_INTEGER);
    }
    validatePage(payload.page);
    return;
  }
  if (record.kind === "getPage") {
    const payload = exactRecord(record.payload, ["sessionId", "page"], "R kernel page payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    validatePage(payload.page);
    return;
  }
  if (record.kind === "beginSummary" || record.kind === "continueSummary" || record.kind === "closeSummary") {
    const beginning = record.kind === "beginSummary";
    const payload = exactRecord(
      record.payload,
      [
        "sessionId",
        "summaryId",
        ...(beginning ? ["columns", "view"] : record.kind === "continueSummary" ? ["revision"] : [])
      ],
      "R kernel continuation payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    identifier(payload.summaryId, "request.payload.summaryId");
    if (beginning) {
      validateColumnReferences(payload.columns, 1);
      validateViewQuery(payload.view);
    } else if (record.kind === "continueSummary") {
      boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    }
    return;
  }
  if (
    record.kind === "beginDatasetStats" ||
    record.kind === "continueDatasetStats" ||
    record.kind === "closeDatasetStats"
  ) {
    const beginning = record.kind === "beginDatasetStats";
    const payload = exactRecord(
      record.payload,
      ["sessionId", "statsId", ...(beginning ? ["view"] : record.kind === "continueDatasetStats" ? ["revision"] : [])],
      "R kernel continuation payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    identifier(payload.statsId, "request.payload.statsId");
    if (beginning) {
      validateViewQuery(payload.view);
    } else if (record.kind === "continueDatasetStats") {
      boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    }
    return;
  }
  if (record.kind === "getSummary") {
    const payload = exactRecord(record.payload, ["sessionId", "columns", "view"], "R kernel summary payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    validateColumnReferences(payload.columns);
    validateViewQuery(payload.view);
    return;
  }
  if (record.kind === "getDatasetStats") {
    const payload = exactRecord(record.payload, ["sessionId", "view"], "R kernel dataset-statistics payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    validateViewQuery(payload.view);
    return;
  }
  if (record.kind === "getColumnValues") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "column", "view", "search", "limit"],
      "R kernel column-values payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    validateColumnReference(payload.column, "request.payload.column");
    validateViewQuery(payload.view);
    if (payload.search !== null) {
      boundedText(payload.search, "request.payload.search", R_FRAME_CONTRACT_LIMITS.textBytes, true);
    }
    if (boundedInteger(payload.limit, "request.payload.limit", 10_000) < 1) {
      fail("request.payload.limit must be positive.");
    }
    return;
  }
  if (record.kind === "describeLookupFile") {
    const payload = exactRecord(record.payload, ["sessionId", "file"], "R kernel lookup-file payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    if (!isLookupFile(payload.file))
      fail("request.payload.file must be an absolute CSV, TSV, Parquet or JSON Lines path.");
    return;
  }
  if (record.kind === "findCells") {
    const payload = exactRecord(
      record.payload,
      [
        "sessionId",
        "view",
        "query",
        "matchCase",
        "wholeCell",
        "direction",
        "columns",
        "from",
        "includeFrom",
        "includePosition"
      ],
      "R kernel find payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    validateViewQuery(payload.view);
    if (typeof payload.query !== "string" || !isFindQuery(payload.query) || payload.query.includes("\u0000")) {
      fail("request.payload.query must be 1 to 1,024 characters of text.");
    }
    for (const field of ["matchCase", "wholeCell", "includeFrom", "includePosition"] as const) {
      if (typeof payload[field] !== "boolean") fail(`request.payload.${field} must be a boolean.`);
    }
    if (payload.direction !== "next" && payload.direction !== "previous") {
      fail("request.payload.direction must be next or previous.");
    }
    if (payload.columns !== null) validateColumnReferences(payload.columns, R_FRAME_CONTRACT_LIMITS.columns);
    if (payload.from !== null) {
      const origin = exactRecord(payload.from, ["row", "column"], "R kernel find origin");
      boundedInteger(origin.row, "request.payload.from.row", R_FRAME_CONTRACT_LIMITS.rows);
      validateColumnReference(origin.column, "request.payload.from.column");
    }
    return;
  }
  if (record.kind === "previewStep") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "revision", "step", "page"],
      ["replaceStepId"],
      "R kernel preview payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    validateTransformStep(payload.step);
    if (payload.replaceStepId !== undefined) {
      boundedText(payload.replaceStepId, "request.payload.replaceStepId", maximumStepIdBytes, false);
    }
    validatePage(payload.page);
    return;
  }
  if (record.kind === "redoStep") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "revision", "expectedStepId", "page"],
      "R kernel redo payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    boundedText(payload.expectedStepId, "request.payload.expectedStepId", maximumStepIdBytes, false);
    validatePage(payload.page);
    return;
  }
  if (record.kind === "applyDraft" || record.kind === "discardDraft" || record.kind === "undoStep") {
    const payload = exactRecord(record.payload, ["sessionId", "revision", "page"], "R kernel plan payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    validatePage(payload.page);
    return;
  }
  if (record.kind === "inspectStepInfo") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "revision", "stepId"],
      "R kernel inspection-info payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    boundedText(payload.stepId, "request.payload.stepId", maximumStepIdBytes, false);
    return;
  }
  if (record.kind === "inspectStepPage") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "revision", "stepId", "side", "page"],
      "R kernel inspection-page payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    boundedText(payload.stepId, "request.payload.stepId", maximumStepIdBytes, false);
    if (payload.side !== "input" && payload.side !== "output") {
      fail("request.payload.side must be input or output.");
    }
    validatePage(payload.page);
    return;
  }
  if (record.kind === "generateRunnableScript") {
    const payload = exactRecord(record.payload, ["sessionId", "revision"], "R kernel runnable-script payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    return;
  }
  if (record.kind === "exportData") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "revision", "exportId", "options"],
      "R kernel data-export payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    identifier(payload.exportId, "request.payload.exportId");
    if (!isExportOptions(payload.options)) fail("request.payload.options must contain valid export options.");
    return;
  }
  if (record.kind === "readDataExport") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "revision", "exportId", "offset", "limit"],
      "R kernel data-export chunk payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    identifier(payload.exportId, "request.payload.exportId");
    boundedInteger(payload.offset, "request.payload.offset", Number.MAX_SAFE_INTEGER);
    const limit = boundedInteger(payload.limit, "request.payload.limit", R_KERNEL_EXPORT_CHUNK_BYTES);
    if (limit < 1) fail("request.payload.limit must be positive.");
    return;
  }
  if (record.kind === "closeDataExport") {
    const payload = exactRecord(
      record.payload,
      ["sessionId", "revision", "exportId"],
      "R kernel data-export close payload"
    );
    identifier(payload.sessionId, "request.payload.sessionId");
    boundedInteger(payload.revision, "request.payload.revision", 2_147_483_647);
    identifier(payload.exportId, "request.payload.exportId");
    return;
  }
  if (record.kind === "closeSession") {
    const payload = exactRecord(record.payload, ["sessionId"], "R kernel close payload");
    identifier(payload.sessionId, "request.payload.sessionId");
    return;
  }
  fail("R kernel request has an unsupported kind.");
}
