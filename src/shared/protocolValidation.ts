import type {
  ConfirmedView,
  ExportOptions,
  LookupFileColumn,
  OpenWranglerRequest,
  OpenWranglerResponse,
  RuntimeRequestEnvelope,
  RuntimeResponseEnvelope,
  SessionMetadata,
  SessionSource
} from "./protocol.generated";
import { openWranglerRequestShapes, openWranglerResponseShapes } from "./protocol.generated";
import { operationCatalog, type OperationCatalogItem } from "./operationCatalog.generated";
import { MAX_GENERATED_PYTHON_CODE_UTF8_BYTES } from "./protocolLimits.generated";
import {
  isDuckDBTableSource,
  isLakehouseSource,
  isReadOnlySource,
  isRemoteSource,
  isRLibrary,
  isSQLiteTableSource,
  PROTOCOL_VERSION
} from "./protocol";
import { datasetGlobExtension, isValidDatasetGlob, isValidDatasetMemoryLimitMb } from "./datasets";
import { isAllowedRemoteUrlForFormat, REMOTE_SOURCE_EXTENSIONS } from "./remoteSources";
import { isFindQuery } from "./find";
import { MAX_LOOKUP_DESCRIBED_COLUMNS } from "./lookupColumns";
import { hasControlCharacter, isRecord } from "./runtimeGuards";
import {
  COLUMN_TYPES,
  exactRecord,
  hasAtMostStrictUtf8Bytes,
  isArrayOf,
  isBoolean,
  isBoundedColumnLimit,
  isBoundedExportEncoding,
  isBoundedPageSize,
  isColumnSchemaArray,
  isCsvSyntaxCharacter,
  isDataShape,
  isEnumMember,
  isExtractStructFieldName,
  isFiniteNumber,
  isNonEmptyString,
  isNonEmptyTrimmedString,
  isNonNegativeInteger,
  isNonNegativeSafeInteger,
  isOneOf,
  isSessionDataShape,
  isSessionRequest,
  isSingleCharacter,
  isString,
  isUniqueNonEmptyStringArray,
  optional,
  type UnknownRecord
} from "./protocolValidationPrimitives";
import {
  isColumnSummaryArray,
  isColumnVisualization,
  isDataDiff,
  isDatasetStats,
  isGridPageForRowAxis,
  isLiveGridPageForMetadata,
  isRowAxis,
  isValueCount
} from "./protocolValidationGrid";
import { isFilterModel, isLookupFile, isRetainedTransformStep, isTransformStep } from "./protocolValidationSteps";

export {
  hasAtMostStrictUtf8Bytes,
  isColumnSchemaArray,
  isDataDiff,
  isExtractStructFieldName,
  isFilterModel,
  isLookupFile,
  isRetainedTransformStep,
  isTransformStep
};

const DATA_BACKENDS = ["polars", "duckdb", "pandas", "r"] as const;
const R_DATAFRAME_FLAVORS = ["r.data.frame", "r.tibble", "r.data.table"] as const;
const CANONICAL_SOURCE_URI = /^[a-z][a-z0-9+.-]*:(?:%[0-9A-Fa-f]{2}|[!#$&'()*+,\-./0-9:;=?@A-Z[\]_a-z~])+$/u;
const OPERATION_DEFINITIONS: ReadonlyMap<string, OperationCatalogItem> = new Map(
  operationCatalog.map((definition) => [definition.kind, definition])
);
const REQUEST_SHAPES_BY_KIND: ReadonlyMap<string, (typeof openWranglerRequestShapes)[number]> = new Map(
  openWranglerRequestShapes.map((definition) => [definition.kind, definition] as const)
);
const RESPONSE_SHAPES_BY_KIND: ReadonlyMap<string, (typeof openWranglerResponseShapes)[number]> = new Map(
  openWranglerResponseShapes.map((definition) => [definition.kind, definition] as const)
);

/** Validates the canonical runtime protocol request envelope at an untrusted transport boundary. */
export function isRuntimeRequestEnvelope(value: unknown): value is RuntimeRequestEnvelope {
  const candidate = exactRecord(value, ["protocolVersion", "requestId", "priority", "request"], ["confirmedView"]);
  const request = candidate?.request;
  return (
    candidate !== undefined &&
    candidate.protocolVersion === PROTOCOL_VERSION &&
    isNonEmptyString(candidate.requestId) &&
    isOneOf(candidate.priority, ["interactive", "background"]) &&
    isOpenWranglerRequest(request) &&
    optional(
      candidate,
      "confirmedView",
      (value) =>
        isOneOf(request.kind, ["getPage", "previewStep", "applyDraft", "discardDraft", "undoStep", "redoStep"]) &&
        isConfirmedView(value)
    )
  );
}

/** Validates host-supplied viewing intent at an adapter or transport boundary. */
export function isConfirmedView(value: unknown): value is ConfirmedView {
  const candidate = exactRecord(value, ["filterModel", "viewChangeEpoch"]);
  return (
    candidate !== undefined &&
    isFilterModel(candidate.filterModel) &&
    isNonNegativeInteger(candidate.viewChangeEpoch) &&
    Number.isSafeInteger(candidate.viewChangeEpoch)
  );
}

/** Validates every canonical runtime protocol request variant and its structural payload. */
export function isOpenWranglerRequest(value: unknown): value is OpenWranglerRequest {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  const definition = REQUEST_SHAPES_BY_KIND.get(value.kind);
  if (definition === undefined) return false;
  const candidate = exactRecord(value, definition.required, definition.optional);
  if (candidate === undefined) return false;

  switch (candidate.kind) {
    case "initialize":
      return true;
    case "openSession":
      return (
        isSessionSource(candidate.source) &&
        (!isDuckDBTableSource(candidate.source) || candidate.backend === "duckdb") &&
        (!isSQLiteTableSource(candidate.source) ||
          candidate.backend === "duckdb" ||
          candidate.backend === "pandas" ||
          candidate.backend === "r") &&
        (!isRemoteSource(candidate.source) ||
          candidate.backend === undefined ||
          candidate.backend === "polars" ||
          candidate.backend === "duckdb") &&
        (!isLakehouseSource(candidate.source) ||
          candidate.backend === undefined ||
          candidate.backend === "polars" ||
          candidate.backend === "duckdb") &&
        (candidate.source.duckdbConnection === undefined || candidate.backend === "duckdb") &&
        optional(candidate, "requestedSessionId", isNonEmptyString) &&
        optional(candidate, "cloneFrom", isSessionCloneSource) &&
        (candidate.cloneFrom === undefined || candidate.requestedSessionId !== undefined) &&
        optional(candidate, "backend", (backend) => isOneOf(backend, DATA_BACKENDS)) &&
        optional(candidate, "rLibrary", (library) => candidate.backend === "r" && isRLibrary(library)) &&
        (candidate.backend !== "r" ||
          (isRecord(candidate.source) &&
            (candidate.source.kind === "file" ||
              candidate.source.kind === "notebookVariable" ||
              candidate.source.kind === "documentVariable" ||
              candidate.source.kind === "rInteractiveVariable"))) &&
        (!isRecord(candidate.source) ||
          candidate.source.kind !== "rInteractiveVariable" ||
          candidate.backend === "r") &&
        optional(candidate, "mode", (mode) => isOneOf(mode, ["viewing", "editing"])) &&
        ((!isRemoteSource(candidate.source) && !isSQLiteTableSource(candidate.source)) ||
          candidate.mode !== "editing") &&
        isBoundedPageSize(candidate.pageSize) &&
        isNonNegativeInteger(candidate.columnOffset) &&
        isBoundedColumnLimit(candidate.columnLimit)
      );
    case "getPage":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.viewRequestId) &&
        isNonNegativeInteger(candidate.offset) &&
        isBoundedPageSize(candidate.limit) &&
        isNonNegativeInteger(candidate.columnOffset) &&
        isBoundedColumnLimit(candidate.columnLimit) &&
        isFilterModel(candidate.filterModel)
      );
    case "getSummary":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.viewRequestId) &&
        isFilterModel(candidate.filterModel) &&
        optional(candidate, "columnIds", (columnIds) => isUniqueNonEmptyStringArray(columnIds) && columnIds.length > 0)
      );
    case "getDatasetStats":
      return (
        isSessionRequest(candidate) && isNonEmptyString(candidate.viewRequestId) && isFilterModel(candidate.filterModel)
      );
    case "getColumnValues":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.viewRequestId) &&
        isNonEmptyString(candidate.column) &&
        isFilterModel(candidate.filterModel) &&
        optional(candidate, "search", isString) &&
        isBoundedPageSize(candidate.limit)
      );
    case "getColumnPairAnalysis":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.viewRequestId) &&
        isFilterModel(candidate.filterModel) &&
        Array.isArray(candidate.columnIds) &&
        candidate.columnIds.length === 2 &&
        isUniqueNonEmptyStringArray(candidate.columnIds)
      );
    case "scanDataHealth":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.viewRequestId) &&
        isFilterModel(candidate.filterModel) &&
        optional(candidate, "columnIds", (columnIds) => isUniqueNonEmptyStringArray(columnIds) && columnIds.length > 0)
      );
    case "findCells":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.viewRequestId) &&
        isFilterModel(candidate.filterModel) &&
        isFindQuery(candidate.query) &&
        isBoolean(candidate.matchCase) &&
        isBoolean(candidate.wholeCell) &&
        isOneOf(candidate.direction, ["next", "previous"]) &&
        optional(
          candidate,
          "columnIds",
          (columnIds) => isUniqueNonEmptyStringArray(columnIds) && columnIds.length > 0
        ) &&
        optional(candidate, "from", isGridCell) &&
        optional(candidate, "includeFrom", isBoolean) &&
        optional(candidate, "includePosition", isBoolean)
      );
    case "describeLookupFile":
      return isSessionRequest(candidate) && isLookupFile(candidate.file);
    case "previewStep":
      return (
        isSessionRequest(candidate) &&
        isTransformStep(candidate.step) &&
        optional(candidate, "replaceStepId", isNonEmptyString) &&
        isNonNegativeInteger(candidate.offset) &&
        isBoundedPageSize(candidate.limit) &&
        isNonNegativeInteger(candidate.columnOffset) &&
        isBoundedColumnLimit(candidate.columnLimit)
      );
    case "inspectStep":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.stepId) &&
        isNonNegativeInteger(candidate.offset) &&
        isBoundedPageSize(candidate.limit) &&
        isNonNegativeInteger(candidate.columnOffset) &&
        isBoundedColumnLimit(candidate.columnLimit)
      );
    case "applyDraft":
    case "discardDraft":
    case "undoStep":
    case "redoStep":
      return (
        (candidate.kind !== "redoStep" || isNonEmptyString(candidate.viewRequestId)) &&
        isSessionRequest(candidate) &&
        isNonNegativeInteger(candidate.offset) &&
        isBoundedPageSize(candidate.limit) &&
        isNonNegativeInteger(candidate.columnOffset) &&
        isBoundedColumnLimit(candidate.columnLimit)
      );
    case "exportData":
      return (
        isSessionRequest(candidate) &&
        isNonEmptyString(candidate.path) &&
        isExportOptions(candidate.options) &&
        (candidate.targetIdentity === undefined || isExportTargetIdentity(candidate.targetIdentity))
      );
    case "generateRunnableScript":
      return isSessionRequest(candidate);
    case "closeSession":
      return isSessionRequest(candidate);
    case "cancelRequest":
      return isNonEmptyString(candidate.targetRequestId);
    default:
      return false;
  }
}

function isSessionCloneSource(value: unknown): boolean {
  const candidate = exactRecord(value, ["sessionId", "revision"]);
  return candidate !== undefined && isNonEmptyString(candidate.sessionId) && isNonNegativeInteger(candidate.revision);
}

export function isExportOptions(value: unknown): value is ExportOptions {
  if (!isRecord(value)) return false;
  if (value.format === "csv") {
    const candidate = exactRecord(value, ["format", "delimiter", "quoteChar", "encoding", "header"], ["rowAxisPolicy"]);
    return (
      candidate !== undefined &&
      isCsvSyntaxCharacter(candidate.delimiter) &&
      isCsvSyntaxCharacter(candidate.quoteChar) &&
      candidate.delimiter !== candidate.quoteChar &&
      isBoundedExportEncoding(candidate.encoding) &&
      isBoolean(candidate.header) &&
      optional(candidate, "rowAxisPolicy", isRowAxisExportPolicy)
    );
  }
  if (value.format === "parquet") {
    const candidate = exactRecord(value, ["format"], ["rowAxisPolicy", "compression"]);
    return (
      candidate !== undefined &&
      optional(candidate, "rowAxisPolicy", isRowAxisExportPolicy) &&
      optional(candidate, "compression", (compression) => isOneOf(compression, ["snappy", "zstd", "gzip"]))
    );
  }
  if (value.format === "jsonl" || value.format === "xlsx" || value.format === "feather") {
    const candidate = exactRecord(value, ["format"], ["rowAxisPolicy"]);
    return candidate !== undefined && optional(candidate, "rowAxisPolicy", isRowAxisExportPolicy);
  }
  if (value.format === "rds") {
    return exactRecord(value, ["format"]) !== undefined;
  }
  return false;
}

function isRowAxisExportPolicy(value: unknown): boolean {
  return isOneOf(value, ["preserve", "omit"]);
}

function isExportTargetIdentity(value: unknown): boolean {
  const candidate = exactRecord(value, ["device", "inode"]);
  return (
    candidate !== undefined &&
    isCanonicalUnsigned128BitDecimal(candidate.device) &&
    isCanonicalUnsigned128BitDecimal(candidate.inode) &&
    (candidate.device !== "0" || candidate.inode !== "0")
  );
}

function isCanonicalUnsigned128BitDecimal(value: unknown): value is string {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,38})$/u.test(value)) return false;
  return BigInt(value) <= (1n << 128n) - 1n;
}

/** Validates the canonical runtime protocol response envelope at an untrusted transport boundary. */
export function isRuntimeResponseEnvelope(value: unknown): value is RuntimeResponseEnvelope {
  const candidate = exactRecord(value, ["protocolVersion", "requestId", "response"]);
  return (
    candidate !== undefined &&
    candidate.protocolVersion === PROTOCOL_VERSION &&
    isNonEmptyString(candidate.requestId) &&
    isOpenWranglerResponse(candidate.response)
  );
}

/** Validates every canonical runtime protocol response variant and its structural payload. */
export function isOpenWranglerResponse(value: unknown): value is OpenWranglerResponse {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  const definition = RESPONSE_SHAPES_BY_KIND.get(value.kind);
  if (definition === undefined) return false;
  const candidate = exactRecord(value, definition.required, definition.optional);
  if (candidate === undefined) return false;

  switch (candidate.kind) {
    case "initialized":
      return isInitializedResponse(candidate);
    case "sessionOpened":
      return isSessionOpenedResponse(candidate);
    case "page":
      return isPageResponse(candidate);
    case "summary":
      return isSummaryResponse(candidate);
    case "datasetStats":
      return isDatasetStatsResponse(candidate);
    case "columnValues":
      return isValuesResponse(candidate);
    case "columnPairAnalysis":
      return isColumnPairAnalysisResponse(candidate);
    case "dataHealth":
      return isDataHealthResponse(candidate);
    case "cellsFound":
      return isFindResponse(candidate);
    case "lookupFileDescribed":
      return isLookupFileDescribedResponse(candidate);
    case "stepPreview":
      return isStepPreviewResponse(candidate);
    case "stepInspection":
      return isStepInspectionResponse(candidate);
    case "planUpdated":
      return isPlanUpdatedResponse(candidate);
    case "dataExported":
      return isDataExportedResponse(candidate);
    case "runnableScript":
      return isRunnableScriptResponse(candidate);
    case "sessionClosed":
      return isSessionClosedResponse(candidate);
    case "progress":
      return isProgressResponse(candidate);
    case "cancelled":
      return isCancelledResponse(candidate);
    case "error":
      return isErrorResponse(candidate);
    default:
      return false;
  }
}

function isProgressResponse(candidate: UnknownRecord): boolean {
  return (
    isNonEmptyString(candidate.stage) &&
    Array.from(candidate.stage).length <= 64 &&
    isNonEmptyString(candidate.message) &&
    Array.from(candidate.message).length <= 512 &&
    optional(candidate, "completed", isNonNegativeSafeInteger) &&
    optional(candidate, "total", isNonNegativeSafeInteger)
  );
}

function isInitializedResponse(candidate: UnknownRecord): boolean {
  return (
    candidate.protocolVersion === PROTOCOL_VERSION &&
    isString(candidate.runtimeVersion) &&
    isSourceCapabilities(candidate.capabilities)
  );
}

function isSessionOpenedResponse(candidate: UnknownRecord): boolean {
  return (
    isSessionMetadata(candidate.metadata) &&
    isLiveGridPageForMetadata(candidate.page, candidate.metadata) &&
    isColumnSummaryArray(candidate.summaries, candidate.metadata.schema)
  );
}

function isPageResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isNonEmptyString(candidate.viewRequestId) &&
    isSessionMetadata(candidate.metadata) &&
    isLiveGridPageForMetadata(candidate.page, candidate.metadata)
  );
}

function isSummaryResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isNonEmptyString(candidate.viewRequestId) &&
    isColumnSummaryArray(candidate.summaries)
  );
}

function isDatasetStatsResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isNonEmptyString(candidate.viewRequestId) &&
    isDatasetStats(candidate.stats)
  );
}

function isValuesResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isNonEmptyString(candidate.viewRequestId) &&
    isString(candidate.column) &&
    isArrayOf(candidate.values, isValueCount) &&
    isBoolean(candidate.hasMore)
  );
}

function isColumnPairAnalysisResponse(candidate: UnknownRecord): boolean {
  if (
    !isNonNegativeInteger(candidate.revision) ||
    !isNonEmptyString(candidate.viewRequestId) ||
    !Array.isArray(candidate.columnIds) ||
    candidate.columnIds.length !== 2 ||
    !isUniqueNonEmptyStringArray(candidate.columnIds)
  ) {
    return false;
  }
  const analysis = candidate.analysis;
  if (
    !isRecord(analysis) ||
    !isOneOf(analysis.kind, ["numericNumeric", "categoricalNumeric", "categoricalCategorical"])
  ) {
    return false;
  }
  const columnIds = candidate.columnIds as readonly string[];
  const axisMatches = (axis: unknown, expectedId: string): boolean => {
    const decoded = exactRecord(axis, ["columnId", "column", "min", "max", "validCount"]);
    return (
      decoded !== undefined &&
      decoded.columnId === expectedId &&
      isString(decoded.column) &&
      (decoded.min === null || isFiniteNumber(decoded.min)) &&
      (decoded.max === null || isFiniteNumber(decoded.max)) &&
      isNonNegativeInteger(decoded.validCount) &&
      (decoded.validCount > 0 ||
        (decoded.min === null && decoded.max === null) ||
        (isFiniteNumber(decoded.min) && isFiniteNumber(decoded.max))) &&
      (!isFiniteNumber(decoded.min) || !isFiniteNumber(decoded.max) || decoded.min <= decoded.max)
    );
  };
  const categoryAxis = (axis: unknown, expectedId: string): boolean => {
    const decoded = exactRecord(axis, ["columnId", "column", "categories", "otherCount", "missingCount"]);
    return (
      decoded !== undefined &&
      decoded.columnId === expectedId &&
      isString(decoded.column) &&
      Array.isArray(decoded.categories) &&
      decoded.categories.length <= 8 &&
      decoded.categories.every((entry) => {
        const category = exactRecord(entry, ["value", "count"]);
        return (
          category !== undefined &&
          isString(category.value) &&
          Array.from(category.value).length <= 512 &&
          isNonNegativeInteger(category.count) &&
          category.count >= 1
        );
      }) &&
      isNonNegativeInteger(decoded.otherCount) &&
      isNonNegativeInteger(decoded.missingCount)
    );
  };
  const idSet = new Set(columnIds);
  const axisInPair = (axis: unknown, guard: (axis: unknown, expectedId: string) => boolean): boolean =>
    columnIds.some((id) => guard(axis, id));
  if (analysis.kind === "numericNumeric") {
    const decoded = exactRecord(analysis, [
      "kind",
      "x",
      "y",
      "gridBins",
      "cells",
      "pairCount",
      "pearson",
      "spearman",
      "sampled",
      "sampleSize"
    ]);
    if (
      decoded === undefined ||
      !isNonNegativeInteger(decoded.gridBins) ||
      decoded.gridBins < 1 ||
      decoded.gridBins > 32 ||
      !isNonNegativeInteger(decoded.pairCount) ||
      !isNonNegativeInteger(decoded.sampleSize) ||
      (decoded.pairCount as number) > (decoded.sampleSize as number) ||
      !isBoolean(decoded.sampled) ||
      !(decoded.pearson === null || (isFiniteNumber(decoded.pearson) && Math.abs(decoded.pearson) <= 1)) ||
      !(decoded.spearman === null || (isFiniteNumber(decoded.spearman) && Math.abs(decoded.spearman) <= 1)) ||
      !axisInPair(decoded.x, axisMatches) ||
      !axisInPair(decoded.y, axisMatches) ||
      !Array.isArray(decoded.cells) ||
      decoded.cells.length > 1024
    ) {
      return false;
    }
    const x = decoded.x as UnknownRecord;
    const y = decoded.y as UnknownRecord;
    if (x.columnId === y.columnId) return false;
    const coordinates = new Set<string>();
    return decoded.cells.every((cell) => {
      const entry = exactRecord(cell, ["x", "y", "count"]);
      if (
        entry === undefined ||
        !isNonNegativeInteger(entry.x) ||
        !isNonNegativeInteger(entry.y) ||
        (entry.x as number) >= (decoded.gridBins as number) ||
        (entry.y as number) >= (decoded.gridBins as number) ||
        !isNonNegativeInteger(entry.count) ||
        (entry.count as number) < 1
      ) {
        return false;
      }
      const key = `${entry.x}:${entry.y}`;
      if (coordinates.has(key)) return false;
      coordinates.add(key);
      return true;
    });
  }
  if (analysis.kind === "categoricalNumeric") {
    const decoded = exactRecord(analysis, [
      "kind",
      "category",
      "numeric",
      "groups",
      "otherCount",
      "missingCount",
      "sampled",
      "sampleSize"
    ]);
    if (
      decoded === undefined ||
      !axisInPair(decoded.category, categoryAxis) ||
      !axisInPair(decoded.numeric, axisMatches) ||
      !Array.isArray(decoded.groups) ||
      decoded.groups.length > 8 ||
      !isNonNegativeInteger(decoded.otherCount) ||
      !isNonNegativeInteger(decoded.missingCount) ||
      !isNonNegativeInteger(decoded.sampleSize) ||
      (decoded.missingCount as number) > (decoded.sampleSize as number) ||
      !isBoolean(decoded.sampled)
    ) {
      return false;
    }
    const category = decoded.category as UnknownRecord;
    const numeric = decoded.numeric as UnknownRecord;
    if (category.columnId === numeric.columnId || !idSet.has(String(category.columnId))) return false;
    return decoded.groups.every((group) => {
      const entry = exactRecord(group, ["value", "count", "min", "q1", "median", "q3", "max", "mean"]);
      return (
        entry !== undefined &&
        isString(entry.value) &&
        isNonNegativeInteger(entry.count) &&
        (entry.count as number) >= 1 &&
        isFiniteNumber(entry.min) &&
        isFiniteNumber(entry.q1) &&
        isFiniteNumber(entry.median) &&
        isFiniteNumber(entry.q3) &&
        isFiniteNumber(entry.max) &&
        isFiniteNumber(entry.mean) &&
        entry.min <= entry.q1 &&
        entry.q1 <= entry.median &&
        entry.median <= entry.q3 &&
        entry.q3 <= entry.max
      );
    });
  }
  if (analysis.kind === "categoricalCategorical") {
    const decoded = exactRecord(analysis, [
      "kind",
      "x",
      "y",
      "cells",
      "otherCount",
      "missingCount",
      "sampled",
      "sampleSize"
    ]);
    if (
      decoded === undefined ||
      !axisInPair(decoded.x, categoryAxis) ||
      !axisInPair(decoded.y, categoryAxis) ||
      !Array.isArray(decoded.cells) ||
      decoded.cells.length > 64 ||
      !isNonNegativeInteger(decoded.otherCount) ||
      !isNonNegativeInteger(decoded.missingCount) ||
      !isNonNegativeInteger(decoded.sampleSize) ||
      (decoded.missingCount as number) > (decoded.sampleSize as number) ||
      !isBoolean(decoded.sampled)
    ) {
      return false;
    }
    const x = decoded.x as UnknownRecord;
    const y = decoded.y as UnknownRecord;
    if (x.columnId === y.columnId) return false;
    const xCount = Array.isArray(x.categories) ? x.categories.length : 0;
    const yCount = Array.isArray(y.categories) ? y.categories.length : 0;
    const coordinates = new Set<string>();
    return decoded.cells.every((cell) => {
      const entry = exactRecord(cell, ["x", "y", "count"]);
      if (
        entry === undefined ||
        !isNonNegativeInteger(entry.x) ||
        !isNonNegativeInteger(entry.y) ||
        (entry.x as number) >= xCount ||
        (entry.y as number) >= yCount ||
        !isNonNegativeInteger(entry.count) ||
        (entry.count as number) < 1
      ) {
        return false;
      }
      const key = `${entry.x}:${entry.y}`;
      if (coordinates.has(key)) return false;
      coordinates.add(key);
      return true;
    });
  }
  return false;
}

const DATA_HEALTH_FINDING_KINDS = new Set([
  "mixedDateFormats",
  "leadingTrailingWhitespace",
  "caseInconsistency",
  "constantColumn",
  "nearAllNull",
  "extremeOutliers",
  "candidatePrimaryKey"
]);

function isDataHealthFinding(value: unknown): boolean {
  const candidate = exactRecord(
    value,
    ["id", "kind", "severity", "columnId", "column", "message", "count", "examples"],
    ["suggestedStep"]
  );
  return (
    candidate !== undefined &&
    isNonEmptyString(candidate.id) &&
    Array.from(candidate.id).length <= 256 &&
    isEnumMember(candidate.kind, DATA_HEALTH_FINDING_KINDS) &&
    isOneOf(candidate.severity, ["info", "warning"]) &&
    isNonEmptyString(candidate.columnId) &&
    isString(candidate.column) &&
    isNonEmptyString(candidate.message) &&
    Array.from(candidate.message).length <= 2048 &&
    isNonNegativeInteger(candidate.count) &&
    Array.isArray(candidate.examples) &&
    candidate.examples.length <= 5 &&
    candidate.examples.every((example) => isString(example) && Array.from(example).length <= 1024) &&
    optional(candidate, "suggestedStep", isTransformStep)
  );
}

function isDataHealthResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isNonEmptyString(candidate.viewRequestId) &&
    Array.isArray(candidate.findings) &&
    candidate.findings.length <= 256 &&
    candidate.findings.every(isDataHealthFinding) &&
    isNonNegativeInteger(candidate.scannedRows) &&
    isBoolean(candidate.sampled)
  );
}

function isPipelineWaterfall(value: unknown): boolean {
  const candidate = exactRecord(value, ["sourceRows", "steps"]);
  return (
    candidate !== undefined &&
    isNonNegativeInteger(candidate.sourceRows) &&
    Array.isArray(candidate.steps) &&
    candidate.steps.length <= 512 &&
    candidate.steps.every((step) => {
      const entry = exactRecord(step, ["stepId", "stepIndex", "kind", "inputRows", "outputRows"]);
      return (
        entry !== undefined &&
        isNonEmptyString(entry.stepId) &&
        isNonNegativeInteger(entry.stepIndex) &&
        typeof entry.kind === "string" &&
        OPERATION_DEFINITIONS.has(entry.kind) &&
        isNonNegativeInteger(entry.inputRows) &&
        isNonNegativeInteger(entry.outputRows)
      );
    })
  );
}

function isColumnShift(value: unknown): boolean {
  const candidate = exactRecord(
    value,
    ["columnId", "column", "type", "inputCount", "outputCount", "inputNullRate", "outputNullRate", "nullRateDelta"],
    ["inputDistribution", "outputDistribution"]
  );
  return (
    candidate !== undefined &&
    isNonEmptyString(candidate.columnId) &&
    isString(candidate.column) &&
    isEnumMember(candidate.type, COLUMN_TYPES) &&
    isNonNegativeInteger(candidate.inputCount) &&
    isNonNegativeInteger(candidate.outputCount) &&
    isFiniteNumber(candidate.inputNullRate) &&
    candidate.inputNullRate >= 0 &&
    candidate.inputNullRate <= 1 &&
    isFiniteNumber(candidate.outputNullRate) &&
    candidate.outputNullRate >= 0 &&
    candidate.outputNullRate <= 1 &&
    isFiniteNumber(candidate.nullRateDelta) &&
    Math.abs(candidate.nullRateDelta - (candidate.outputNullRate - candidate.inputNullRate)) <= 1e-9 &&
    optional(candidate, "inputDistribution", isColumnVisualization) &&
    optional(candidate, "outputDistribution", isColumnVisualization)
  );
}

function isGridCell(value: unknown): boolean {
  const candidate = exactRecord(value, ["row", "columnId"]);
  return candidate !== undefined && isNonNegativeSafeInteger(candidate.row) && isNonEmptyString(candidate.columnId);
}

function isFindResponse(candidate: UnknownRecord): boolean {
  if (!isNonNegativeInteger(candidate.revision) || !isNonEmptyString(candidate.viewRequestId)) return false;
  if (!isNonNegativeSafeInteger(candidate.matchCount)) return false;
  if (candidate.match === undefined) return candidate.matchCount === 0;
  const match = exactRecord(candidate.match, ["row", "columnId", "ordinal"], ["position"]);
  return (
    match !== undefined &&
    isNonNegativeSafeInteger(match.row) &&
    isNonEmptyString(match.columnId) &&
    isNonNegativeSafeInteger(match.ordinal) &&
    match.ordinal >= 1 &&
    match.ordinal <= candidate.matchCount &&
    optional(match, "position", isNonNegativeSafeInteger)
  );
}

function isLookupFileDescribedResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isLookupFileColumns(candidate.columns) &&
    isNonNegativeSafeInteger(candidate.rowCount)
  );
}

export function isLookupFileColumns(value: unknown): value is LookupFileColumn[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_LOOKUP_DESCRIBED_COLUMNS &&
    value.every((entry) => {
      const column = exactRecord(entry, ["name", "rawType", "type"]);
      return (
        column !== undefined &&
        isString(column.name) &&
        isString(column.rawType) &&
        isEnumMember(column.type, COLUMN_TYPES)
      );
    })
  );
}

function isStepPreviewResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isSessionMetadata(candidate.metadata) &&
    isGridPageForRowAxis(candidate.page, candidate.metadata.schema, candidate.metadata.rowAxis) &&
    isDataDiff(candidate.diff, candidate.metadata.schema) &&
    isString(candidate.code) &&
    optional(candidate, "remainingMissingCells", isNonNegativeInteger) &&
    (candidate.remainingMissingCells === undefined ||
      candidate.metadata.shape.rows === null ||
      (candidate.remainingMissingCells as number) <= candidate.metadata.shape.rows) &&
    (candidate.metadata.draftStep?.kind === "fillMissingValues") === (candidate.remainingMissingCells !== undefined) &&
    optional(candidate, "warnings", (warnings) => isArrayOf(warnings, isString))
  );
}

function isStepInspectionResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isNonEmptyString(candidate.stepId) &&
    isNonNegativeInteger(candidate.stepIndex) &&
    isColumnSchemaArray(candidate.inputSchema) &&
    isColumnSchemaArray(candidate.outputSchema) &&
    isRowAxis(candidate.inputRowAxis) &&
    isRowAxis(candidate.outputRowAxis) &&
    isGridPageForRowAxis(candidate.inputPage, candidate.inputSchema, candidate.inputRowAxis) &&
    isGridPageForRowAxis(candidate.outputPage, candidate.outputSchema, candidate.outputRowAxis) &&
    isDataDiff(candidate.diff, candidate.outputSchema) &&
    isString(candidate.code) &&
    optional(candidate, "pipeline", isPipelineWaterfall) &&
    optional(
      candidate,
      "shifts",
      (shifts) => Array.isArray(shifts) && shifts.length <= 12 && shifts.every(isColumnShift)
    )
  );
}

function isPlanUpdatedResponse(candidate: UnknownRecord): boolean {
  return (
    isOneOf(candidate.action, ["apply", "discard", "undo", "redo"]) &&
    (candidate.action === "redo" ? isNonEmptyString(candidate.viewRequestId) : candidate.viewRequestId === undefined) &&
    isNonNegativeInteger(candidate.revision) &&
    isSessionMetadata(candidate.metadata) &&
    isGridPageForRowAxis(candidate.page, candidate.metadata.schema, candidate.metadata.rowAxis) &&
    isString(candidate.code)
  );
}

function isDataExportedResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isString(candidate.path) &&
    isOneOf(candidate.format, ["csv", "parquet", "jsonl", "xlsx", "feather", "rds"]) &&
    isDataShape(candidate.shape)
  );
}

function isRunnableScriptResponse(candidate: UnknownRecord): boolean {
  return (
    isNonNegativeInteger(candidate.revision) &&
    isString(candidate.code) &&
    hasAtMostStrictUtf8Bytes(candidate.code, MAX_GENERATED_PYTHON_CODE_UTF8_BYTES)
  );
}

function isSessionClosedResponse(candidate: UnknownRecord): boolean {
  return isString(candidate.sessionId);
}

function isCancelledResponse(candidate: UnknownRecord): boolean {
  return isString(candidate.targetRequestId) && optional(candidate, "viewRequestId", isNonEmptyString);
}

function isErrorResponse(candidate: UnknownRecord): boolean {
  return (
    isString(candidate.code) &&
    isString(candidate.message) &&
    isBoolean(candidate.recoverable) &&
    optional(candidate, "detail", isString) &&
    optional(candidate, "sessionId", isString) &&
    optional(candidate, "viewRequestId", isNonEmptyString)
  );
}

function isSessionMetadata(value: unknown): value is SessionMetadata {
  const candidate = exactRecord(
    value,
    [
      "protocolVersion",
      "sessionId",
      "revision",
      "backend",
      "mode",
      "source",
      "capabilities",
      "shape",
      "filteredShape",
      "schema",
      "filterModel",
      "steps"
    ],
    [
      "latestStepInputSchema",
      "draftStep",
      "draftReplacesStepId",
      "stats",
      "rDataframeFlavor",
      "rLibrary",
      "rowAxis",
      "canRedo"
    ]
  );
  return (
    candidate !== undefined &&
    candidate.protocolVersion === PROTOCOL_VERSION &&
    isString(candidate.sessionId) &&
    isNonNegativeInteger(candidate.revision) &&
    isOneOf(candidate.backend, DATA_BACKENDS) &&
    (candidate.backend !== "r" ||
      (isRecord(candidate.source) &&
        (candidate.source.kind === "file" ||
          candidate.source.kind === "notebookVariable" ||
          candidate.source.kind === "documentVariable" ||
          candidate.source.kind === "rInteractiveVariable"))) &&
    (!isRecord(candidate.source) || candidate.source.kind !== "rInteractiveVariable" || candidate.backend === "r") &&
    (candidate.backend === "r"
      ? isOneOf(candidate.rDataframeFlavor, R_DATAFRAME_FLAVORS)
      : !Object.prototype.hasOwnProperty.call(candidate, "rDataframeFlavor")) &&
    (candidate.backend === "r"
      ? isRLibrary(candidate.rLibrary)
      : !Object.prototype.hasOwnProperty.call(candidate, "rLibrary")) &&
    isOneOf(candidate.mode, ["viewing", "editing"]) &&
    isSessionSource(candidate.source) &&
    (candidate.source.duckdbConnection === undefined || candidate.backend === "duckdb") &&
    (!isDuckDBTableSource(candidate.source) || candidate.backend === "duckdb") &&
    (!isSQLiteTableSource(candidate.source) ||
      candidate.backend === "duckdb" ||
      candidate.backend === "pandas" ||
      candidate.backend === "r") &&
    (!isRemoteSource(candidate.source) || candidate.backend === "polars" || candidate.backend === "duckdb") &&
    (!isLakehouseSource(candidate.source) || candidate.backend === "polars" || candidate.backend === "duckdb") &&
    isSourceCapabilities(candidate.capabilities) &&
    hasCompatibleInsertionCapabilities(candidate.source, candidate.capabilities) &&
    (!isReadOnlySource(candidate.source) ||
      (candidate.mode === "viewing" &&
        isRecord(candidate.capabilities) &&
        candidate.capabilities.editable === false &&
        candidate.capabilities.exportCsv === false &&
        candidate.capabilities.exportParquet === false &&
        candidate.capabilities.exportJsonl !== true &&
        candidate.capabilities.exportExcel !== true &&
        candidate.capabilities.exportFeather !== true &&
        candidate.capabilities.exportRds !== true &&
        (candidate.capabilities.supportedOperations === undefined ||
          (Array.isArray(candidate.capabilities.supportedOperations) &&
            candidate.capabilities.supportedOperations.length === 0)) &&
        Array.isArray(candidate.steps) &&
        candidate.steps.length === 0 &&
        candidate.draftStep === undefined &&
        candidate.draftReplacesStepId === undefined &&
        candidate.canRedo !== true)) &&
    isSessionDataShape(candidate.shape) &&
    isSessionDataShape(candidate.filteredShape) &&
    candidate.shape.rows !== null &&
    candidate.filteredShape.rows !== null &&
    isColumnSchemaArray(candidate.schema) &&
    (candidate.backend === "pandas"
      ? isRowAxis(candidate.rowAxis)
      : !Object.prototype.hasOwnProperty.call(candidate, "rowAxis")) &&
    isFilterModel(candidate.filterModel) &&
    Array.isArray(candidate.steps) &&
    candidate.steps.every(isRetainedTransformStep) &&
    (candidate.steps.length === 0 || Object.prototype.hasOwnProperty.call(candidate, "latestStepInputSchema")) &&
    optional(candidate, "canRedo", isBoolean) &&
    optional(candidate, "latestStepInputSchema", isColumnSchemaArray) &&
    optional(candidate, "draftStep", isRetainedTransformStep) &&
    optional(candidate, "draftReplacesStepId", isString) &&
    optional(candidate, "stats", isDatasetStats)
  );
}

export function isSessionSource(value: unknown): value is SessionSource {
  const candidate = exactRecord(
    value,
    ["kind", "label"],
    ["path", "uri", "variableName", "importOptions", "duckdbConnection"]
  );
  if (
    candidate === undefined ||
    !isOneOf(candidate.kind, [
      "file",
      "notebookVariable",
      "documentVariable",
      "rInteractiveVariable",
      "notebookOutput"
    ]) ||
    !isNonEmptyString(candidate.label) ||
    !optional(candidate, "path", isString) ||
    !optional(candidate, "uri", isString) ||
    !optional(candidate, "variableName", isString) ||
    !optional(candidate, "importOptions", isImportOptions) ||
    !optional(candidate, "duckdbConnection", isDuckDBConnectionSource) ||
    (candidate.duckdbConnection !== undefined && !isOneOf(candidate.kind, ["notebookVariable", "notebookOutput"]))
  ) {
    return false;
  }
  if (candidate.kind === "documentVariable") {
    return (
      isNonEmptyString(candidate.variableName) &&
      isCanonicalSourceUri(candidate.uri) &&
      !Object.prototype.hasOwnProperty.call(candidate, "path") &&
      !Object.prototype.hasOwnProperty.call(candidate, "importOptions")
    );
  }
  if (candidate.kind === "rInteractiveVariable") {
    return (
      isNonEmptyString(candidate.variableName) &&
      !Object.prototype.hasOwnProperty.call(candidate, "path") &&
      !Object.prototype.hasOwnProperty.call(candidate, "uri") &&
      !Object.prototype.hasOwnProperty.call(candidate, "importOptions")
    );
  }
  return hasCompatibleImportOptions(candidate);
}

function isDuckDBConnectionSource(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.kind === "default") return exactRecord(value, ["kind"]) !== undefined;
  const candidate = exactRecord(value, ["kind", "name"]);
  return (
    candidate !== undefined &&
    candidate.kind === "variable" &&
    isNonEmptyString(candidate.name) &&
    Array.from(candidate.name).length <= 128
  );
}

function isCanonicalSourceUri(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_SOURCE_URI.test(value);
}

function hasCompatibleImportOptions(source: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(source, "importOptions")) return true;
  const options = source.importOptions;
  if (!isRecord(options)) return false;
  const keys = Object.keys(options);
  if (keys.length === 0) return true;
  if (source.kind !== "file") return false;
  if ("remoteFormat" in options || "remoteTimeoutMs" in options) {
    return (
      isNonEmptyString(source.path) &&
      !Object.prototype.hasOwnProperty.call(source, "uri") &&
      typeof options.remoteFormat === "string" &&
      isAllowedRemoteUrlForFormat(source.path, options.remoteFormat)
    );
  }
  if ("lakehouse" in options) return isNonEmptyString(source.path) && !source.path.includes("://");
  if ("sqliteTable" in options) {
    return (
      isNonEmptyString(source.path) &&
      !source.path.includes("://") &&
      /\.(?:sqlite|db)$/iu.test(source.path) &&
      isSQLiteTableName(options.sqliteTable)
    );
  }
  if ("duckdbSchema" in options || "duckdbJoinSchema" in options || "duckdbJoinTable" in options)
    return isNonEmptyString(source.path);
  if ("glob" in options) return isNonEmptyString(source.path);
  const extension = sourceExtension(source);
  const excelFields = new Set(["sheetName", "sheetIndex"]);
  const delimitedFields = new Set([
    "delimiter",
    "encoding",
    "quoteChar",
    "hasHeader",
    "lineEnding",
    "skipRows",
    "decimalSeparator",
    "naValues",
    "commentPrefix",
    "rowLimit"
  ]);
  if (extension === "xlsx" || extension === "xls") return keys.every((key) => excelFields.has(key));
  if (extension === "csv" || extension === "tsv") return keys.every((key) => delimitedFields.has(key));
  return false;
}

function isSQLiteTableName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 2_048 &&
    [...value].length <= 1_024 &&
    !hasControlCharacter(value) &&
    !/[\uD800-\uDFFF]/u.test(value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/gu, ""))
  );
}

function sourceExtension(source: Record<string, unknown>): string | undefined {
  const path = isNonEmptyString(source.path) ? source.path : undefined;
  const uri = path === undefined && isNonEmptyString(source.uri) ? source.uri : undefined;
  const label = path === undefined && uri === undefined && isNonEmptyString(source.label) ? source.label : undefined;
  const location = path ?? uri ?? label;
  if (location === undefined) return undefined;
  const pathname = (uri === undefined ? location : (uri.split(/[?#]/u, 1)[0] ?? "")).replaceAll("\\", "/");
  const fileName = pathname?.slice((pathname.lastIndexOf("/") ?? -1) + 1);
  const stripped = fileName?.replace(/\.(?:gz|zst)$/iu, "");
  const separator = stripped?.lastIndexOf(".") ?? -1;
  return separator > 0 && stripped ? stripped.slice(separator + 1).toLowerCase() : undefined;
}

function isBoundedDatabaseName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 2048 &&
    [...value].length <= 1024 &&
    !value.includes("\0") &&
    !/[\uD800-\uDFFF]/u.test(value)
  );
}

function isImportOptions(value: unknown): boolean {
  const candidate = exactRecord(
    value,
    [],
    [
      "delimiter",
      "encoding",
      "quoteChar",
      "hasHeader",
      "lineEnding",
      "skipRows",
      "decimalSeparator",
      "naValues",
      "commentPrefix",
      "rowLimit",
      "sheetName",
      "sheetIndex",
      "duckdbSchema",
      "duckdbTable",
      "duckdbJoinSchema",
      "duckdbJoinTable",
      "glob",
      "hivePartitioning",
      "streaming",
      "memoryLimitMb",
      "remoteFormat",
      "remoteTimeoutMs",
      "lakehouse",
      "sqliteTable"
    ]
  );
  if (candidate === undefined) return false;
  const hasRemoteFormat = Object.prototype.hasOwnProperty.call(candidate, "remoteFormat");
  const hasRemoteTimeout = Object.prototype.hasOwnProperty.call(candidate, "remoteTimeoutMs");
  if (hasRemoteFormat || hasRemoteTimeout) {
    return (
      hasRemoteFormat &&
      Object.keys(candidate).every((key) => key === "remoteFormat" || key === "remoteTimeoutMs") &&
      typeof candidate.remoteFormat === "string" &&
      Object.prototype.hasOwnProperty.call(REMOTE_SOURCE_EXTENSIONS, candidate.remoteFormat) &&
      optional(
        candidate,
        "remoteTimeoutMs",
        (timeout) => Number.isSafeInteger(timeout) && (timeout as number) >= 1_000 && (timeout as number) <= 300_000
      ) !== false
    );
  }
  if (Object.prototype.hasOwnProperty.call(candidate, "lakehouse")) {
    return (
      Object.keys(candidate).length === 1 && (candidate.lakehouse === "delta" || candidate.lakehouse === "iceberg")
    );
  }
  if (Object.prototype.hasOwnProperty.call(candidate, "sqliteTable")) {
    return Object.keys(candidate).length === 1 && isSQLiteTableName(candidate.sqliteTable);
  }
  if (
    "duckdbSchema" in candidate ||
    "duckdbTable" in candidate ||
    "duckdbJoinSchema" in candidate ||
    "duckdbJoinTable" in candidate
  ) {
    const names = ["duckdbSchema", "duckdbTable"] as const;
    const hasJoinSchema = Object.prototype.hasOwnProperty.call(candidate, "duckdbJoinSchema");
    const hasJoinTable = Object.prototype.hasOwnProperty.call(candidate, "duckdbJoinTable");
    if (hasJoinSchema !== hasJoinTable) return false;
    const allNames = hasJoinSchema ? [...names, "duckdbJoinSchema", "duckdbJoinTable"] : [...names];
    return (
      Object.keys(candidate).length === allNames.length &&
      allNames.every((key) => isBoundedDatabaseName(candidate[key]))
    );
  }
  const hasSheetName = Object.prototype.hasOwnProperty.call(candidate, "sheetName");
  const hasSheetIndex = Object.prototype.hasOwnProperty.call(candidate, "sheetIndex");
  const hasExcelSelector = hasSheetName || hasSheetIndex;
  const hasDelimitedOption = [
    "delimiter",
    "encoding",
    "quoteChar",
    "hasHeader",
    "lineEnding",
    "skipRows",
    "decimalSeparator",
    "naValues",
    "commentPrefix",
    "rowLimit"
  ].some((key) => Object.prototype.hasOwnProperty.call(candidate, key));
  const datasetFields = ["glob", "hivePartitioning", "streaming", "memoryLimitMb"];
  const hasDatasetOption = datasetFields.some((key) => Object.prototype.hasOwnProperty.call(candidate, key));
  if (hasDatasetOption) {
    const hasOnlyDatasetFields = Object.keys(candidate).every((key) => datasetFields.includes(key));
    if (
      !hasOnlyDatasetFields ||
      !Object.prototype.hasOwnProperty.call(candidate, "glob") ||
      !isValidDatasetGlob(candidate.glob) ||
      optional(candidate, "hivePartitioning", isBoolean) === false ||
      optional(candidate, "streaming", isBoolean) === false ||
      optional(candidate, "memoryLimitMb", isValidDatasetMemoryLimitMb) === false
    ) {
      return false;
    }
    return !(candidate.hivePartitioning === true && datasetGlobExtension(candidate.glob) !== "parquet");
  }
  return (
    optional(candidate, "delimiter", isSingleCharacter) &&
    optional(candidate, "encoding", isNonEmptyTrimmedString) &&
    optional(candidate, "quoteChar", isSingleCharacter) &&
    optional(candidate, "hasHeader", isBoolean) &&
    optional(candidate, "lineEnding", (value) => isOneOf(value, ["lf", "cr"])) &&
    optional(
      candidate,
      "skipRows",
      (value) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000
    ) &&
    optional(candidate, "decimalSeparator", (value) => isOneOf(value, [".", ","])) &&
    optional(
      candidate,
      "naValues",
      (value) =>
        Array.isArray(value) &&
        value.length <= 32 &&
        value.every((entry) => typeof entry === "string" && entry.length <= 64)
    ) &&
    optional(candidate, "commentPrefix", isSingleCharacter) &&
    optional(
      candidate,
      "rowLimit",
      (value) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 10_000_000
    ) &&
    optional(candidate, "sheetName", isNonEmptyString) &&
    optional(candidate, "sheetIndex", isNonNegativeSafeInteger) &&
    !(hasSheetName && hasSheetIndex) &&
    !(hasExcelSelector && hasDelimitedOption)
  );
}

function isSourceCapabilities(value: unknown): boolean {
  const candidate = exactRecord(
    value,
    ["editable", "lazy", "cancel", "exportCsv", "exportParquet", "notebookInsert"],
    [
      "exportJsonl",
      "exportExcel",
      "exportFeather",
      "exportRds",
      "documentInsert",
      "filter",
      "sort",
      "profile",
      "columnValues",
      "find",
      "pairAnalysis",
      "dataHealth",
      "supportedOperations"
    ]
  );
  return (
    candidate !== undefined &&
    isBoolean(candidate.editable) &&
    isBoolean(candidate.lazy) &&
    isBoolean(candidate.cancel) &&
    isBoolean(candidate.exportCsv) &&
    isBoolean(candidate.exportParquet) &&
    optional(candidate, "exportJsonl", isBoolean) &&
    optional(candidate, "exportExcel", isBoolean) &&
    optional(candidate, "exportFeather", isBoolean) &&
    optional(candidate, "exportRds", isBoolean) &&
    isBoolean(candidate.notebookInsert) &&
    optional(candidate, "documentInsert", isBoolean) &&
    optional(candidate, "filter", isBoolean) &&
    optional(candidate, "sort", isBoolean) &&
    optional(candidate, "profile", isBoolean) &&
    optional(candidate, "columnValues", isBoolean) &&
    optional(candidate, "find", isBoolean) &&
    optional(candidate, "pairAnalysis", isBoolean) &&
    optional(candidate, "dataHealth", isBoolean) &&
    optional(candidate, "supportedOperations", isUniqueOperationKindArray)
  );
}

function hasCompatibleInsertionCapabilities(source: unknown, capabilities: unknown): boolean {
  if (!isRecord(source) || !isRecord(capabilities)) return false;
  return (
    (capabilities.notebookInsert !== true || source.kind === "notebookVariable") &&
    (capabilities.documentInsert !== true || source.kind === "documentVariable")
  );
}

function isUniqueOperationKindArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (!value.every((kind) => isString(kind) && OPERATION_DEFINITIONS.has(kind))) return false;
  return new Set(value).size === value.length;
}
