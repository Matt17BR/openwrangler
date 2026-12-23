import { isDeepStrictEqual } from "node:util";
import { decodeRDependencyRequirements, type RDependencyRequirement } from "./rDependencyRequirements";
import { validateExcelSheetNames } from "../files/excelSheetNames";
import {
  decodeRFramePage,
  R_FRAME_CONTRACT_VERSION,
  R_FRAME_CONTRACT_LIMITS,
  type RColumnSchema,
  type RColumnType,
  type RFrameCell,
  type RFramePageContract
} from "./rFrameContract";
import { supportsViewPredicate } from "../../shared/filterModel";
import { isRLibrary } from "../../shared/protocol";
import { isFormulaLiteral } from "../../shared/formulaLiteral";
import { MAX_VIEW_VALUE_TEXT_CHARACTERS, hasAtMostViewValueTextCodePoints } from "../../shared/viewValueLimits";
import type {
  ByExampleProgram,
  CellValue,
  ColumnReference,
  ColumnSummary,
  DataDiff,
  DatasetStats,
  ExportOptions,
  FillMissingReplacement,
  GroupByTransformStep,
  LookupFile,
  LookupFileColumn,
  PredicateFilter,
  RLibrary,
  TransformSortRule,
  TransformStep,
  ValueCount
} from "../../shared/protocol";
import { portableRegexContract, validatePortableRegexOutputName } from "../../shared/portableRegex";
import { isFindQuery } from "../../shared/find";
import {
  isExportOptions,
  isLookupFile,
  isLookupFileColumns,
  isOpenWranglerResponse,
  isRetainedTransformStep,
  isTransformStep
} from "../../shared/protocolValidation";
import { MAX_LOOKUP_KEYS, MAX_LOOKUP_OUTPUTS } from "../../shared/lookupColumns";
import { hasUnpairedSurrogate, isRecord } from "../../shared/runtimeGuards";

export const R_KERNEL_TRANSPORT_VERSION = 19 as const;
export const R_KERNEL_MAX_REQUEST_BYTES = 16 * 1_024 * 1_024;
export const R_KERNEL_MAX_RESPONSE_BYTES = 17 * 1_024 * 1_024;
export const R_KERNEL_EXPORT_CHUNK_BYTES = 1 * 1_024 * 1_024;
export const R_KERNEL_MAX_CUSTOM_CODE_BYTES = 64 * 1_024;

const identifierPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const maximumVariableNameBytes = 1_024;
const maximumDiagnosticBytes = 4_096;
const maximumGeneratedCodeBytes = 4 * 1_024 * 1_024;
const maximumStepIdBytes = R_FRAME_CONTRACT_LIMITS.stepIdBytes;
const maximumFillFallbackColumns = 64;
const maximumFillDirectionalGap = 1_000_000;
const maximumViewValueTextBytes = MAX_VIEW_VALUE_TEXT_CHARACTERS * 4;

export const R_KERNEL_DIAGNOSTIC_CODES = Object.freeze([
  "duplicate_session",
  "invalid_request",
  "invalid_source",
  "missing_package",
  "operation-output-too-large",
  "page_too_large",
  "profile_too_large",
  "read_in_progress",
  "runtime_error",
  "redo_unavailable",
  "stale_column",
  "stale_revision",
  "unknown_profile",
  "unknown_session",
  "unknown_variable",
  "unsupported_operation",
  "unsupported_frame"
] as const);

export type RKernelDiagnosticCode = (typeof R_KERNEL_DIAGNOSTIC_CODES)[number];
const rKernelDiagnosticCodes = new Set<string>(R_KERNEL_DIAGNOSTIC_CODES);

export type RKernelSortRule = Readonly<TransformSortRule>;
export type RKernelColumnReference = Readonly<ColumnReference>;

export interface RKernelTransformFilterModel {
  readonly logic?: "and" | "or";
  readonly filters: readonly RKernelColumnFilter[];
  readonly sort: readonly RKernelSortRule[];
}

export interface RKernelColumnFilter {
  readonly column: RKernelColumnReference;
  readonly type: RColumnType;
  readonly logic?: "and" | "or";
  readonly valueFilter?: Readonly<{
    kind: "values";
    selectedValues: readonly unknown[];
    includeNulls: boolean;
    includeNaN: boolean;
    search?: string;
  }>;
  readonly predicates: readonly Readonly<PredicateFilter>[];
}

export interface RKernelViewQuery {
  readonly logic?: "and" | "or";
  readonly filters: readonly RKernelColumnFilter[];
  readonly sorts: readonly RKernelSortRule[];
}

export interface RKernelPageWindow {
  readonly rowOffset: number;
  readonly rowLimit: number;
  readonly columnOffset: number;
  readonly columnLimit: number;
  readonly view: RKernelViewQuery;
}

export interface RKernelDatasetStatsResult {
  readonly totalRows: number;
  readonly stats: DatasetStats;
}

export type RKernelFindOrigin = Readonly<{ row: number; column: RKernelColumnReference }>;
export type RKernelFoundCell = Readonly<{
  row: number;
  column: RKernelColumnReference;
  ordinal: number;
  position?: number;
}>;
export type RKernelFindQuery = Omit<Extract<RKernelRequest, { kind: "findCells" }>["payload"], "sessionId">;
export type RKernelFindResult = Readonly<{ matchCount: number; match?: RKernelFoundCell }>;
export type RKernelLookupFileDescription = Readonly<{
  columns: readonly Readonly<LookupFileColumn>[];
  rowCount: number;
}>;

type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export type RKernelCastDtype = "string" | "integer" | "float" | "boolean" | "date" | "datetime";
export type RKernelFillMissingReplacement = DeepReadonly<FillMissingReplacement>;
export type RKernelAggregationOperation = GroupByTransformStep["params"]["aggregations"][number]["operation"];
export type RKernelGroupByStep = DeepReadonly<GroupByTransformStep>;
export type RKernelByExampleStep = Readonly<{
  id: string;
  kind: "byExample";
  params: Readonly<{
    sourceColumns: readonly RKernelColumnReference[];
    newColumn: string;
    examples: readonly Readonly<{
      inputs: readonly (string | number | boolean | null)[];
      output: string | number | boolean | null;
    }>[];
    program?: ByExampleProgram;
    warnings?: readonly string[];
    candidateCount?: number;
  }>;
}>;

export type RKernelCastColumnStep = Readonly<{
  id: string;
  kind: "castColumn";
  params: Readonly<{
    column: RKernelColumnReference;
    dtype: RKernelCastDtype;
    inputFormat?: "DD/MM/YYYY" | "MM/DD/YYYY" | "YYYY-MM-DD";
  }>;
}>;

export type RKernelFilterRowsStep = Readonly<{
  id: string;
  kind: "filterRows";
  params: Readonly<{ filterModel: RKernelTransformFilterModel }>;
}>;

export type RKernelConditionalColumnStep = Readonly<{
  id: string;
  kind: "conditionalColumn";
  params: Readonly<{
    column: RKernelColumnReference;
    columnType: RColumnType;
    predicate: PredicateFilter;
    newColumn: string;
    resultType: "string" | "boolean";
    trueValue: string | boolean | null;
    falseValue: string | boolean | null;
    missingValue: string | boolean | null;
  }>;
}>;

export type RKernelReplaceMatchesStep = Readonly<{
  id: string;
  kind: "replaceMatches";
  params: Readonly<{
    columns: readonly [RKernelColumnReference, ...RKernelColumnReference[]];
    find: string;
    replacement: string;
    matchCase: boolean;
    wholeCell: boolean;
    spelling: "portable" | "r";
    row?: number;
  }>;
}>;

export type RKernelRetainedByExampleStep = RKernelByExampleStep &
  Readonly<{
    params: RKernelByExampleStep["params"] &
      Readonly<{
        program: ByExampleProgram;
        warnings: readonly string[];
        candidateCount: number;
      }>;
  }>;

/** jsonlite truncates embedded NULs and custom R code has a private transport budget. */
export function assertRKernelCustomCodeTransportCode(code: string): void {
  const validated = boundedText(code, "request.payload.step.params.code", R_KERNEL_MAX_CUSTOM_CODE_BYTES, false);
  const hasExecutableLine = validated.split(/\r\n|[\n\r]/u).some((line) => {
    const trimmed = line.trimStart();
    return trimmed.length > 0 && !trimmed.startsWith("#");
  });
  if (!hasExecutableLine) {
    fail("Native R custom code must contain an executable expression, not only whitespace or comments.");
  }
}

/** jsonlite truncates embedded NULs, so native-R requests reject them before dispatch. */
export function assertRKernelByExampleTransportStrings(step: RKernelByExampleStep): void {
  const pending: unknown[] = [step];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") {
      if (value.includes("\u0000")) {
        throw new TypeError("Native R Transform by Example strings may not contain U+0000.");
      }
      continue;
    }
    if (value === null || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) pending.push(...value);
    else pending.push(...Object.values(value));
  }
}

export type RKernelTransformStep =
  | DeepReadonly<
      Exclude<
        TransformStep,
        { kind: "castColumn" | "filterRows" | "conditionalColumn" | "replaceMatches" | "byExample" }
      >
    >
  | RKernelCastColumnStep
  | RKernelFilterRowsStep
  | RKernelConditionalColumnStep
  | RKernelReplaceMatchesStep
  | RKernelByExampleStep;

export interface RKernelStepPreviewResult {
  readonly sessionId: string;
  readonly revision: number;
  readonly page: RFramePageContract;
  readonly diff: DataDiff;
  readonly code: string;
  readonly remainingMissingCells?: number;
  readonly retainedStep?: RKernelRetainedByExampleStep;
  readonly effectiveView?: RKernelViewQuery;
}

export interface RKernelPlanUpdatedResult {
  readonly sessionId: string;
  readonly action: "apply" | "discard" | "undo";
  readonly revision: number;
  readonly page: RFramePageContract;
  readonly code: string;
}

export interface RKernelStepInspectionResult {
  readonly sessionId: string;
  readonly revision: number;
  readonly stepId: string;
  readonly stepIndex: number;
  readonly inputPage: RFramePageContract;
  readonly outputPage: RFramePageContract;
  readonly inputSchema: readonly RColumnSchema[];
  readonly outputSchema: readonly RColumnSchema[];
  readonly code: string;
}

export type RKernelExportFormat = "csv" | "parquet" | "jsonl" | "xlsx" | "feather";

export interface RKernelDataExportResult {
  readonly sessionId: string;
  readonly revision: number;
  readonly format: RKernelExportFormat;
  readonly rows: number;
  readonly columns: number;
}

export interface RKernelRunnableScriptResult {
  readonly sessionId: string;
  readonly revision: number;
  readonly code: string;
}

export type RKernelRequest =
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "beginSummary";
      payload: Readonly<{
        sessionId: string;
        summaryId: string;
        columns: readonly RKernelColumnReference[];
        view: RKernelViewQuery;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "continueSummary";
      payload: Readonly<{ sessionId: string; summaryId: string; revision: number }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "closeSummary";
      payload: Readonly<{ sessionId: string; summaryId: string }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "beginDatasetStats";
      payload: Readonly<{ sessionId: string; statsId: string; view: RKernelViewQuery }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "continueDatasetStats";
      payload: Readonly<{ sessionId: string; statsId: string; revision: number }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "closeDatasetStats";
      payload: Readonly<{ sessionId: string; statsId: string }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "listExcelSheets";
      payload: Readonly<{ sessionId: string }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "openSession";
      payload: Readonly<{
        sessionId: string;
        variableName: string;
        library: RLibrary;
        page: RKernelPageWindow;
        cloneFromSessionId?: string;
        cloneFromRevision?: number;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "getPage";
      payload: Readonly<{ sessionId: string; page: RKernelPageWindow }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "getSummary";
      payload: Readonly<{
        sessionId: string;
        columns: readonly RKernelColumnReference[];
        view: RKernelViewQuery;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "getDatasetStats";
      payload: Readonly<{ sessionId: string; view: RKernelViewQuery }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "getColumnValues";
      payload: Readonly<{
        sessionId: string;
        column: RKernelColumnReference;
        view: RKernelViewQuery;
        search: string | null;
        limit: number;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "describeLookupFile";
      payload: Readonly<{ sessionId: string; file: Readonly<LookupFile> }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "findCells";
      payload: Readonly<{
        sessionId: string;
        view: RKernelViewQuery;
        query: string;
        matchCase: boolean;
        wholeCell: boolean;
        direction: "next" | "previous";
        columns: readonly RKernelColumnReference[] | null;
        from: RKernelFindOrigin | null;
        includeFrom: boolean;
        includePosition: boolean;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "previewStep";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        step: RKernelTransformStep;
        replaceStepId?: string;
        page: RKernelPageWindow;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "redoStep";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        expectedStepId: string;
        page: RKernelPageWindow;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "applyDraft" | "discardDraft" | "undoStep";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        page: RKernelPageWindow;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "inspectStepInfo";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        stepId: string;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "inspectStepPage";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        stepId: string;
        side: "input" | "output";
        page: RKernelPageWindow;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "generateRunnableScript";
      payload: Readonly<{
        sessionId: string;
        revision: number;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "exportData";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        exportId: string;
        options: ExportOptions;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "readDataExport";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        exportId: string;
        offset: number;
        limit: number;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "closeDataExport";
      payload: Readonly<{
        sessionId: string;
        revision: number;
        exportId: string;
      }>;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "closeSession";
      payload: Readonly<{ sessionId: string }>;
    }>;

export type RKernelResponse =
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "summaryPending";
      sessionId: string;
      summaryId: string;
      revision: number;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "summaryComplete";
      sessionId: string;
      summaryId: string;
      revision: number;
      summaries: readonly ColumnSummary[];
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "summaryClosed";
      sessionId: string;
      summaryId: string;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "datasetStatsPending";
      sessionId: string;
      statsId: string;
      revision: number;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "datasetStatsComplete";
      sessionId: string;
      statsId: string;
      revision: number;
      totalRows: number;
      stats: DatasetStats;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "datasetStatsClosed";
      sessionId: string;
      statsId: string;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "excelSheets";
      sessionId: string;
      sheets: readonly string[];
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "page";
      sessionId: string;
      exportFormats?: readonly RKernelExportFormat[];
      library?: RLibrary;
      page: RFramePageContract;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "closed";
      sessionId: string;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "summary";
      sessionId: string;
      summaries: readonly ColumnSummary[];
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "datasetStats";
      sessionId: string;
      totalRows: number;
      stats: DatasetStats;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "columnValues";
      sessionId: string;
      column: string;
      values: readonly ValueCount[];
      hasMore: boolean;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "lookupFileDescribed";
      sessionId: string;
      columns: readonly Readonly<LookupFileColumn>[];
      rowCount: number;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "cellsFound";
      sessionId: string;
      matchCount: number;
      match?: RKernelFoundCell;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "stepPreview";
      sessionId: string;
      revision: number;
      page: RFramePageContract;
      diff: DataDiff;
      code: string;
      remainingMissingCells?: number;
      retainedStep?: RKernelRetainedByExampleStep;
      effectiveView?: RKernelViewQuery;
    }>
  | Readonly<
      RKernelStepPreviewResult & {
        transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
        requestId: string;
        kind: "planUpdated";
        action: "redo";
      }
    >
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "planUpdated";
      sessionId: string;
      action: "apply" | "discard" | "undo";
      revision: number;
      page: RFramePageContract;
      code: string;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "stepInspectionPage";
      sessionId: string;
      revision: number;
      stepId: string;
      stepIndex: number;
      side: "input" | "output";
      page: RFramePageContract;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "stepInspectionInfo";
      sessionId: string;
      revision: number;
      stepId: string;
      stepIndex: number;
      code: string;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "runnableScript";
      sessionId: string;
      revision: number;
      code: string;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "dataExported";
      sessionId: string;
      revision: number;
      exportId: string;
      format: RKernelExportFormat;
      rows: number;
      columns: number;
      bytes: number;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "dataExportChunk";
      sessionId: string;
      revision: number;
      exportId: string;
      offset: number;
      bytes: number;
      data: Uint8Array;
    }>
  | Readonly<{
      transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
      requestId: string;
      kind: "dataExportClosed";
      sessionId: string;
      revision: number;
      exportId: string;
    }>
  | RKernelErrorResponse;

export interface RKernelErrorResponse {
  readonly transportVersion: typeof R_KERNEL_TRANSPORT_VERSION;
  readonly requestId: string;
  readonly kind: "error";
  readonly code: RKernelDiagnosticCode;
  readonly message: string;
  readonly recoverable: boolean;
  readonly requirements?: readonly RDependencyRequirement[];
}

export interface RKernelResponseDecodeContext {
  /** An open-session page must carry capabilities from the exact R runtime. */
  readonly expectExportFormats?: boolean;
  /** Exact host-retained schema for mutation input-cell validation. */
  readonly inputSchema?: readonly RColumnSchema[];
  /** Exact host-retained schema for applied-step output validation. */
  readonly outputSchema?: readonly RColumnSchema[];
  /** Exact side requested for one bounded applied-step page. */
  readonly inspectionSide?: "input" | "output";
  /** Exact preview request used to validate a runtime-normalized retained step. */
  readonly previewStep?: RKernelTransformStep;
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
  let value: unknown;
  try {
    value = JSON.parse(payload) as unknown;
  } catch {
    fail("R kernel response is not valid JSON.");
  }
  if (!isRecord(value)) fail("R kernel response must be an object.");
  const kind = value.kind;
  if (kind === "excelSheets") {
    const record = exactRecord(value, ["transportVersion", "requestId", "kind", "sessionId", "sheets"]);
    validateEnvelope(record, expected);
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "excelSheets" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      sheets: Object.freeze(validateExcelSheetNames(record.sheets))
    });
  }
  if (kind === "page") {
    const record = exactRecord(
      value,
      context.expectExportFormats
        ? ["transportVersion", "requestId", "kind", "sessionId", "exportFormats", "library", "page"]
        : ["transportVersion", "requestId", "kind", "sessionId", "page"]
    );
    validateEnvelope(record, expected);
    const exportFormats = context.expectExportFormats
      ? decodeExportFormats(record.exportFormats, "response.exportFormats")
      : undefined;
    if (context.expectExportFormats && !isRLibrary(record.library)) fail("R kernel response library is invalid.");
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "page" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      ...(exportFormats === undefined ? {} : { exportFormats }),
      ...(context.expectExportFormats ? { library: record.library as RLibrary } : {}),
      page: decodeRFramePage(record.page)
    });
  }
  if (kind === "summaryPending" || kind === "summaryClosed") {
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "summaryId",
      ...(kind === "summaryPending" ? ["revision"] : [])
    ]);
    validateEnvelope(record, expected);
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      summaryId: identifier(record.summaryId, "response.summaryId"),
      ...(kind === "summaryPending"
        ? { kind, revision: boundedInteger(record.revision, "response.revision", 2_147_483_647) }
        : { kind })
    });
  }
  if (kind === "datasetStatsPending" || kind === "datasetStatsClosed") {
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "statsId",
      ...(kind === "datasetStatsPending" ? ["revision"] : [])
    ]);
    validateEnvelope(record, expected);
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      statsId: identifier(record.statsId, "response.statsId"),
      ...(kind === "datasetStatsPending"
        ? { kind, revision: boundedInteger(record.revision, "response.revision", 2_147_483_647) }
        : { kind })
    });
  }
  if (kind === "summary" || kind === "summaryComplete") {
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "summaries",
      ...(kind === "summaryComplete" ? ["summaryId", "revision"] : [])
    ]);
    validateEnvelope(record, expected);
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
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "totalRows",
      "stats",
      ...(kind === "datasetStatsComplete" ? ["statsId", "revision"] : [])
    ]);
    validateEnvelope(record, expected);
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
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "column",
      "values",
      "hasMore"
    ]);
    validateEnvelope(record, expected);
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
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "columnValues" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      column: boundedText(record.column, "response.column", maximumVariableNameBytes, true),
      values: Object.freeze(candidate.values),
      hasMore: candidate.hasMore
    });
  }
  if (kind === "lookupFileDescribed") {
    const record = exactRecord(value, ["transportVersion", "requestId", "kind", "sessionId", "columns", "rowCount"]);
    validateEnvelope(record, expected);
    if (!isLookupFileColumns(record.columns)) fail("R kernel lookup-file description is invalid.");
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "lookupFileDescribed" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      columns: Object.freeze(record.columns.map((column) => Object.freeze({ ...column }))),
      rowCount: boundedInteger(record.rowCount, "response.rowCount", R_FRAME_CONTRACT_LIMITS.rows)
    });
  }
  if (kind === "cellsFound") {
    const record = exactRecord(value, ["transportVersion", "requestId", "kind", "sessionId", "matchCount"], ["match"]);
    validateEnvelope(record, expected);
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
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
        "transportVersion",
        "requestId",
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
      ["remainingMissingCells"]
    );
    validateEnvelope(record, expected);
    const page = decodeRFramePage(record.page);
    const inputSchema = expectedMutationInputSchema(context, "step preview");
    const retainedStep = expectsRetainedStep
      ? decodeRetainedByExampleStep(record.retainedStep, expectedPreviewStep)
      : undefined;
    const effectiveView = expectsEffectiveView ? decodeViewQuery(record.effectiveView) : undefined;
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
      ...(retainedStep === undefined ? {} : { retainedStep }),
      ...(effectiveView === undefined ? {} : { effectiveView })
    });
  }
  if (kind === "planUpdated") {
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "action",
      "revision",
      "page",
      "code"
    ]);
    validateEnvelope(record, expected);
    if (record.action !== "apply" && record.action !== "discard" && record.action !== "undo") {
      fail("R kernel plan response has an invalid action.");
    }
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "planUpdated" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      action: record.action,
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      page: decodeRFramePage(record.page),
      code: boundedText(record.code, "response.code", maximumGeneratedCodeBytes, true)
    });
  }
  if (kind === "stepInspectionPage") {
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "revision",
      "stepId",
      "stepIndex",
      "side",
      "page"
    ]);
    validateEnvelope(record, expected);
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
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "revision",
      "stepId",
      "stepIndex",
      "code"
    ]);
    validateEnvelope(record, expected);
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "stepInspectionInfo" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      stepId: boundedText(record.stepId, "response.stepId", maximumStepIdBytes, false),
      stepIndex: boundedInteger(record.stepIndex, "response.stepIndex", R_FRAME_CONTRACT_LIMITS.columns - 1),
      code: boundedText(record.code, "response.code", maximumGeneratedCodeBytes, false)
    });
  }
  if (kind === "runnableScript") {
    const record = exactRecord(value, ["transportVersion", "requestId", "kind", "sessionId", "revision", "code"]);
    validateEnvelope(record, expected);
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "runnableScript" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      code: boundedText(record.code, "response.code", maximumGeneratedCodeBytes, false)
    });
  }
  if (kind === "dataExported") {
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "revision",
      "exportId",
      "format",
      "rows",
      "columns",
      "bytes"
    ]);
    validateEnvelope(record, expected);
    const format = decodeExportFormat(record.format, "response.format");
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
    const record = exactRecord(value, [
      "transportVersion",
      "requestId",
      "kind",
      "sessionId",
      "revision",
      "exportId",
      "offset",
      "bytes",
      "data"
    ]);
    validateEnvelope(record, expected);
    const bytes = boundedInteger(record.bytes, "response.bytes", R_KERNEL_EXPORT_CHUNK_BYTES);
    const data = boundedBase64(record.data, "response.data", R_KERNEL_EXPORT_CHUNK_BYTES);
    if (data.byteLength !== bytes) fail("R kernel data-export chunk length is inconsistent.");
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
    const record = exactRecord(value, ["transportVersion", "requestId", "kind", "sessionId", "revision", "exportId"]);
    validateEnvelope(record, expected);
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "dataExportClosed" as const,
      sessionId: identifier(record.sessionId, "response.sessionId"),
      revision: boundedInteger(record.revision, "response.revision", 2_147_483_647),
      exportId: identifier(record.exportId, "response.exportId")
    });
  }
  if (kind === "closed") {
    const record = exactRecord(value, ["transportVersion", "requestId", "kind", "sessionId"]);
    validateEnvelope(record, expected);
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
      kind: "closed" as const,
      sessionId: identifier(record.sessionId, "response.sessionId")
    });
  }
  if (kind === "error") {
    const record = exactRecord(
      value,
      ["transportVersion", "requestId", "kind", "code", "message", "recoverable"],
      ["requirements"]
    );
    validateEnvelope(record, expected);
    if (typeof record.code !== "string" || !rKernelDiagnosticCodes.has(record.code)) {
      fail("R kernel response has an invalid diagnostic code.");
    }
    if (typeof record.recoverable !== "boolean") fail("R kernel response has an invalid recovery flag.");
    if (Object.hasOwn(record, "requirements") && record.code !== "missing_package") {
      fail("Only an R missing-package diagnostic may carry dependency requirements.");
    }
    return Object.freeze({
      transportVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: expected,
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
  const record = exactRecord(request, ["transportVersion", "requestId", "kind", "payload"], "R kernel request");
  if (record.transportVersion !== R_KERNEL_TRANSPORT_VERSION) fail("R kernel request version is unsupported.");
  identifier(record.requestId, "request.requestId");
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
    if (!isFindQuery(payload.query) || payload.query.includes("\u0000")) {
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

function assertNoTransportNulOrSurrogate(value: unknown, label: string): void {
  const pending: unknown[] = [value];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.includes("\u0000") || hasUnpairedSurrogate(current)) {
        fail(`${label} contains invalid characters.`);
      }
      continue;
    }
    if (current === null || typeof current !== "object" || visited.has(current)) continue;
    visited.add(current);
    if (Array.isArray(current)) pending.push(...current);
    else pending.push(...Object.values(current));
  }
}

function validateTransformStep(value: unknown): void {
  const step = exactRecord(value, ["id", "kind", "params"], "R kernel transform step");
  boundedText(step.id, "request.payload.step.id", maximumStepIdBytes, false);
  if (step.kind === "customCode") {
    const params = exactRecord(step.params, ["code"], "R kernel custom-code parameters");
    if (typeof params.code !== "string") fail("R kernel custom code must be a string.");
    assertRKernelCustomCodeTransportCode(params.code);
    return;
  }
  if (step.kind === "byExample") {
    if (!isTransformStep(value)) {
      fail("R kernel by-example parameters are malformed or exceed their bounded public contract.");
    }
    assertRKernelByExampleTransportStrings(value as RKernelByExampleStep);
    return;
  }
  if (step.kind === "sortRows") {
    const params = exactRecord(step.params, ["rules"], "R kernel sort-rows parameters");
    validateSorts(params.rules, "request.payload.step.params.rules", false);
    return;
  }
  if (step.kind === "filterRows") {
    const params = exactRecord(step.params, ["filterModel"], "R kernel filter-rows parameters");
    validateTransformFilterModel(params.filterModel);
    return;
  }
  if (!isTransformStep(value)) {
    fail("R kernel transform step has invalid fields.");
  }
  assertNoTransportNulOrSurrogate(value.params, "request.payload.step.params");
  const params = value.params as Record<string, unknown>;
  if ("column" in params && params.column !== undefined) {
    validateColumnReference(params.column, "request.payload.step.params.column");
  }
  if ("newName" in params && params.newName !== undefined) {
    boundedText(params.newName, "request.payload.step.params.newName", maximumVariableNameBytes, false);
  }
  if ("newColumn" in params && params.newColumn !== undefined) {
    boundedText(params.newColumn, "request.payload.step.params.newColumn", maximumVariableNameBytes, false);
  }
  switch (value.kind) {
    case "conditionalColumn":
      if (!isRColumnType(value.params.columnType)) fail("R kernel conditional-column type is invalid.");
      validatePredicate(value.params.predicate, "request.payload.step.params.predicate", value.params.columnType);
      for (const arm of [value.params.trueValue, value.params.falseValue, value.params.missingValue]) {
        if (typeof arm === "string")
          boundedText(arm, "request.payload.step.params.arm", R_FRAME_CONTRACT_LIMITS.textBytes, true);
      }
      return;
    case "dropMissingRows":
      if (value.params.columns !== undefined)
        validateRowReductionColumnReferences(value.params.columns, "drop missing rows", true);
      return;
    case "dropDuplicates":
      if (value.params.columns !== undefined)
        validateRowReductionColumnReferences(value.params.columns, "drop duplicates");
      return;
    case "oneHotEncode":
      validateRowReductionColumnReferences(value.params.columns, "one-hot");
      if (value.params.prefixSeparator !== undefined) {
        boundedText(
          value.params.prefixSeparator,
          "request.payload.step.params.prefixSeparator",
          R_FRAME_CONTRACT_LIMITS.textBytes,
          true
        );
      }
      return;
    case "multiLabelBinarize":
      boundedText(
        value.params.delimiter,
        "request.payload.step.params.delimiter",
        R_FRAME_CONTRACT_LIMITS.textBytes,
        false
      );
      if (value.params.prefix !== undefined) {
        boundedText(value.params.prefix, "request.payload.step.params.prefix", R_FRAME_CONTRACT_LIMITS.textBytes, true);
      }
      return;
    case "markDuplicates":
      validateRowReductionColumnReferences(value.params.columns, "mark duplicates");
      return;
    case "dropColumns":
      validateRowReductionColumnReferences(value.params.columns, "drop");
      return;
    case "selectColumns":
      validateRowReductionColumnReferences(value.params.columns, "select");
      return;
    case "formula":
      validateColumnReference(value.params.leftColumn, "request.payload.step.params.leftColumn");
      if (value.params.terms !== undefined) {
        value.params.terms.forEach((term, index) => {
          if ("rightColumn" in term) {
            validateColumnReference(term.rightColumn, `request.payload.step.params.terms[${index}].rightColumn`);
          } else if (!isFormulaLiteral(term.value)) {
            fail("R kernel formula value must be finite or canonical integer text.");
          }
        });
      } else if (value.params.rightColumn !== undefined) {
        validateColumnReference(value.params.rightColumn, "request.payload.step.params.rightColumn");
      } else if (!isFormulaLiteral(value.params.value)) {
        fail("R kernel formula value must be finite or canonical integer text.");
      }
      return;
    case "fillMissingValues":
      validateFillMissingReplacement(value.params.replacement, value.params.column.id);
      return;
    case "roundNumber":
      if (value.params.decimals !== undefined) {
        boundedSignedInteger(value.params.decimals, "request.payload.step.params.decimals", 2_147_483_647);
      }
      return;
    case "formatDatetime":
      boundedText(value.params.format, "request.payload.step.params.format", R_FRAME_CONTRACT_LIMITS.textBytes, false);
      return;
    case "groupBy": {
      if (value.params.keys.length > R_FRAME_CONTRACT_LIMITS.columns) {
        fail("R kernel group-by keys must be a bounded non-empty array.");
      }
      const keyIds = new Set<string>();
      const keyNames = new Set<string>();
      for (const [index, candidate] of value.params.keys.entries()) {
        const reference = validateColumnReference(candidate, `request.payload.step.params.keys[${index}]`);
        if (keyIds.has(reference.id)) fail("R kernel group-by keys contain a repeated identity.");
        keyIds.add(reference.id);
        keyNames.add(reference.name);
      }
      if (value.params.keys.length + value.params.aggregations.length > R_FRAME_CONTRACT_LIMITS.columns) {
        fail("R kernel group-by aggregations exceed the output-column limit.");
      }
      const aliases = new Set<string>();
      for (const [index, aggregation] of value.params.aggregations.entries()) {
        validateColumnReference(aggregation.column, `request.payload.step.params.aggregations[${index}].column`);
        const alias = boundedText(
          aggregation.alias,
          `request.payload.step.params.aggregations[${index}].alias`,
          maximumVariableNameBytes,
          false
        );
        if (aliases.has(alias) || keyNames.has(alias)) {
          fail("R kernel group-by aliases must be unique and cannot duplicate a key name.");
        }
        aliases.add(alias);
      }
      return;
    }
    case "extractStructFields":
      for (const field of value.params.fields) {
        boundedText(field.field, "extracted field", maximumVariableNameBytes, false);
        boundedText(field.newColumn, "extracted column", maximumVariableNameBytes, false);
      }
      return;
    case "stripText":
      if (value.params.characters !== undefined && value.params.characters !== null) {
        boundedText(
          value.params.characters,
          "request.payload.step.params.characters",
          R_FRAME_CONTRACT_LIMITS.textBytes,
          false
        );
      }
      return;
    case "splitText":
      boundedText(
        value.params.delimiter,
        "request.payload.step.params.delimiter",
        R_FRAME_CONTRACT_LIMITS.textBytes,
        false
      );
      boundedInteger(value.params.index, "request.payload.step.params.index", 2_147_483_647);
      return;
    case "splitTextColumns":
      boundedText(
        value.params.delimiter,
        "request.payload.step.params.delimiter",
        R_FRAME_CONTRACT_LIMITS.textBytes,
        false
      );
      value.params.newColumns.forEach((name, index) =>
        boundedText(name, `request.payload.step.params.newColumns[${index}]`, maximumVariableNameBytes, false)
      );
      return;
    case "pivotLonger":
      value.params.columns.forEach((column, index) =>
        validateColumnReference(column, `request.payload.step.params.columns[${index}]`)
      );
      boundedText(value.params.labelColumn, "request.payload.step.params.labelColumn", maximumVariableNameBytes, false);
      boundedText(value.params.valueColumn, "request.payload.step.params.valueColumn", maximumVariableNameBytes, false);
      return;
    case "pivotWider":
      validateColumnReference(value.params.namesFrom, "request.payload.step.params.namesFrom");
      validateColumnReference(value.params.valuesFrom, "request.payload.step.params.valuesFrom");
      value.params.outputs.forEach((output, index) => {
        validatePivotWiderKey(output.key, `request.payload.step.params.outputs[${index}].key`);
        boundedText(output.name, `request.payload.step.params.outputs[${index}].name`, maximumVariableNameBytes, false);
      });
      return;
    case "lookupColumns":
      if (value.params.keys.length > MAX_LOOKUP_KEYS) {
        fail(`R kernel lookup parameters require 1 to ${MAX_LOOKUP_KEYS} keys.`);
      }
      value.params.keys.forEach((key, index) => {
        validateColumnReference(key.column, `request.payload.step.params.keys[${index}].column`);
        boundedText(
          key.lookupColumn,
          `request.payload.step.params.keys[${index}].lookupColumn`,
          maximumVariableNameBytes,
          false
        );
      });
      if (value.params.columns.length > MAX_LOOKUP_OUTPUTS) {
        fail(`R kernel lookup parameters require 1 to ${MAX_LOOKUP_OUTPUTS} columns.`);
      }
      value.params.columns.forEach((column, index) => {
        boundedText(
          column.lookupColumn,
          `request.payload.step.params.columns[${index}].lookupColumn`,
          maximumVariableNameBytes,
          false
        );
        boundedText(
          column.newColumn,
          `request.payload.step.params.columns[${index}].newColumn`,
          maximumVariableNameBytes,
          false
        );
      });
      return;
    case "extractRegexGroup": {
      const pattern = boundedText(value.params.pattern, "request.payload.step.params.pattern", 16_384, false);
      const group = boundedInteger(value.params.group, "request.payload.step.params.group", 9);
      portableRegexContract(pattern, group);
      validatePortableRegexOutputName(value.params.newColumn);
      return;
    }
    case "findReplace":
      boundedText(value.params.find, "request.payload.step.params.find", R_FRAME_CONTRACT_LIMITS.textBytes, true);
      boundedText(
        value.params.replacement,
        "request.payload.step.params.replacement",
        R_FRAME_CONTRACT_LIMITS.textBytes,
        true
      );
      return;
    case "replaceMatches":
      validateRowReductionColumnReferences(value.params.columns, "Replace");
      boundedText(value.params.find, "request.payload.step.params.find", 4096, false);
      boundedText(value.params.replacement, "request.payload.step.params.replacement", 4096, true);
      if (value.params.spelling !== "portable" && value.params.spelling !== "r") {
        fail("R kernel Replace parameters must match portable or R display text.");
      }
      if (value.params.row !== undefined) {
        boundedInteger(value.params.row, "request.payload.step.params.row", R_FRAME_CONTRACT_LIMITS.rows - 1);
      }
      return;
    case "sliceRows":
      if (value.params.stratifyColumn !== undefined) {
        validateColumnReference(value.params.stratifyColumn, "request.payload.step.params.stratifyColumn");
      }
      return;
    case "combineColumns":
      value.params.columns.forEach((column, index) =>
        validateColumnReference(column, `request.payload.step.params.columns[${index}]`)
      );
      boundedText(
        value.params.delimiter,
        "request.payload.step.params.delimiter",
        R_FRAME_CONTRACT_LIMITS.textBytes,
        false
      );
      return;
    case "castColumn":
      if (
        value.params.dtype !== "string" &&
        value.params.dtype !== "integer" &&
        value.params.dtype !== "float" &&
        value.params.dtype !== "boolean" &&
        value.params.dtype !== "date" &&
        value.params.dtype !== "datetime"
      ) {
        fail("R kernel cast parameters contain an unsupported target type.");
      }
      return;
    default:
      return;
  }
}

function decodeRetainedByExampleStep(value: unknown, requested: RKernelByExampleStep): RKernelRetainedByExampleStep {
  if (!isRetainedTransformStep(value) || value.kind !== "byExample") {
    fail("R kernel by-example preview must return one valid retained by-example step.");
  }
  assertRKernelByExampleTransportStrings(value);
  const params = value.params;
  if (
    !Object.prototype.hasOwnProperty.call(params, "warnings") ||
    !Object.prototype.hasOwnProperty.call(params, "candidateCount")
  ) {
    fail("R kernel retained by-example parameters must include warnings and candidateCount.");
  }
  const requestedIdentity = {
    id: requested.id,
    kind: requested.kind,
    sourceColumns: requested.params.sourceColumns,
    newColumn: requested.params.newColumn,
    examples: requested.params.examples
  };
  const returnedIdentity = {
    id: value.id,
    kind: value.kind,
    sourceColumns: params.sourceColumns,
    newColumn: params.newColumn,
    examples: params.examples
  };
  if (!isDeepStrictEqual(returnedIdentity, requestedIdentity)) {
    fail("R kernel retained by-example step does not match the exact preview request.");
  }
  if (requested.params.program !== undefined && !isDeepStrictEqual(params.program, requested.params.program)) {
    fail("R kernel changed a saved by-example program instead of revalidating it.");
  }
  return value as RKernelRetainedByExampleStep;
}

function validateFillMissingReplacement(replacement: FillMissingReplacement, targetColumnId: string): void {
  if (
    replacement.kind === "mean" ||
    replacement.kind === "median" ||
    replacement.kind === "mostFrequent" ||
    replacement.kind === "boolean"
  ) {
    return;
  }
  if (replacement.kind === "fallbackColumns") {
    if (replacement.columns.length > maximumFillFallbackColumns) {
      fail("R kernel fallback columns must be a bounded non-empty array.");
    }
    const seen = new Set<string>();
    for (const [index, candidate] of replacement.columns.entries()) {
      const reference = validateColumnReference(candidate, `request.payload.step.params.replacement.columns[${index}]`);
      if (reference.id === targetColumnId) fail("The fill target cannot also be a fallback column.");
      if (seen.has(reference.id)) fail("R kernel fallback columns contain a repeated identity.");
      seen.add(reference.id);
    }
    return;
  }
  if (replacement.kind === "directional") {
    validateSorts(replacement.orderBy, "request.payload.step.params.replacement.orderBy", false);
    for (const rule of replacement.orderBy) {
      if (rule.column.id === targetColumnId) fail("The fill target cannot also be a directional ordering column.");
    }
    if (replacement.maxGap !== undefined) {
      if (
        boundedInteger(
          replacement.maxGap,
          "request.payload.step.params.replacement.maxGap",
          maximumFillDirectionalGap
        ) < 1
      ) {
        fail("request.payload.step.params.replacement.maxGap must be positive.");
      }
    }
    return;
  }
  if (replacement.kind === "groupedStatistic") {
    if (replacement.keys.length > R_FRAME_CONTRACT_LIMITS.columns) {
      fail("R kernel grouping columns must be a bounded non-empty array.");
    }
    const seen = new Set<string>();
    for (const [index, candidate] of replacement.keys.entries()) {
      const reference = validateColumnReference(candidate, `request.payload.step.params.replacement.keys[${index}]`);
      if (reference.id === targetColumnId) fail("The fill target cannot also be a grouping column.");
      if (seen.has(reference.id)) fail("R kernel grouping columns contain a repeated identity.");
      seen.add(reference.id);
    }
    return;
  }
  if (replacement.kind === "linearInterpolation") {
    const coordinate = validateColumnReference(
      replacement.coordinate,
      "request.payload.step.params.replacement.coordinate"
    );
    if (coordinate.id === targetColumnId) fail("The fill target cannot also be the interpolation coordinate.");
    if (replacement.maxGap !== undefined) {
      if (
        boundedInteger(
          replacement.maxGap,
          "request.payload.step.params.replacement.maxGap",
          maximumFillDirectionalGap
        ) < 1
      ) {
        fail("request.payload.step.params.replacement.maxGap must be positive.");
      }
    }
    return;
  }
  const maximumBytes =
    replacement.kind === "string"
      ? R_FRAME_CONTRACT_LIMITS.textBytes
      : replacement.kind === "integer"
        ? 40
        : replacement.kind === "float" || replacement.kind === "datetime"
          ? 64
          : replacement.kind === "decimal"
            ? 128
            : 10;
  boundedText(
    replacement.value,
    "request.payload.step.params.replacement.value",
    maximumBytes,
    replacement.kind === "string"
  );
}

function validateRowReductionColumnReferences(value: unknown, operation: string, allowEmpty = false): void {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail(`R kernel ${operation} columns must be a bounded${allowEmpty ? "" : " non-empty"} array.`);
  }
  const seen = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    const reference = validateColumnReference(candidate, `request.payload.step.params.columns[${index}]`);
    if (seen.has(reference.id)) fail(`R kernel ${operation} columns contain a repeated identity.`);
    seen.add(reference.id);
  }
}

function validateMutationDiff(
  value: unknown,
  outputPage: RFramePageContract,
  inputSchema: readonly RColumnSchema[],
  allowDuplicateAddedColumns = false
): DataDiff {
  const diff = exactRecord(value, [
    "addedRows",
    "removedRows",
    "addedColumns",
    "removedColumns",
    "changedCells",
    "cells",
    "truncated"
  ]);
  const addedRows = boundedInteger(diff.addedRows, "response.diff.addedRows", R_FRAME_CONTRACT_LIMITS.rows);
  const removedRows = boundedInteger(diff.removedRows, "response.diff.removedRows", R_FRAME_CONTRACT_LIMITS.rows);
  const changedCells = boundedInteger(
    diff.changedCells,
    "response.diff.changedCells",
    R_FRAME_CONTRACT_LIMITS.pageCells
  );
  if (!Array.isArray(diff.addedColumns) || diff.addedColumns.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail("R kernel added-column diff is invalid.");
  }
  if (!Array.isArray(diff.removedColumns) || diff.removedColumns.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail("R kernel removed-column diff is invalid.");
  }
  if (!Array.isArray(diff.cells) || diff.cells.length > R_FRAME_CONTRACT_LIMITS.pageCells) {
    fail("R kernel changed-cell diff is invalid.");
  }
  if (typeof diff.truncated !== "boolean") fail("R kernel diff truncation flag is invalid.");
  if (changedCells < diff.cells.length || (!diff.truncated && changedCells !== diff.cells.length)) {
    fail("R kernel changed-cell totals are inconsistent.");
  }
  const addedColumns = diff.addedColumns.map((column, index) =>
    boundedText(column, `response.diff.addedColumns[${index}]`, maximumVariableNameBytes, true)
  );
  const removedColumns = diff.removedColumns.map((column, index) =>
    boundedText(column, `response.diff.removedColumns[${index}]`, maximumVariableNameBytes, true)
  );
  if (!allowDuplicateAddedColumns && new Set(addedColumns).size !== addedColumns.length) {
    fail("R kernel added-column diff names must be unique.");
  }
  const outputById = new Map(outputPage.schema.map((column) => [column.id, column]));
  const inputById = new Map(inputSchema.map((column) => [column.id, column]));
  const projectedPositionById = new Map(outputPage.page.columnIds.map((id, position) => [id, position]));
  const outputRowByNumber = new Map(outputPage.page.rows.map((row) => [row.rowNumber, row]));
  const seenCells = new Set<string>();
  const cells = diff.cells.map((value, index) => {
    const label = `response.diff.cells[${index}]`;
    const cell = exactRecord(value, ["rowNumber", "columnId", "column", "before", "after"], label);
    const rowNumber = boundedInteger(cell.rowNumber, `${label}.rowNumber`, Math.max(0, outputPage.shape.rows - 1));
    const columnId = boundedText(cell.columnId, `${label}.columnId`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false);
    const column = boundedText(cell.column, `${label}.column`, maximumVariableNameBytes, true);
    const schema = outputById.get(columnId);
    if (!schema || schema.name !== column) fail("R kernel diff cell targets the wrong output column.");
    const projectedPosition = projectedPositionById.get(columnId);
    const outputRow = outputRowByNumber.get(rowNumber);
    if (projectedPosition === undefined || !outputRow) {
      fail("R kernel diff cell is outside the returned page projection.");
    }
    const key = `${rowNumber}\u0000${columnId}`;
    if (seenCells.has(key)) fail("R kernel diff contains a repeated changed cell.");
    seenCells.add(key);
    const inputColumn = inputById.get(columnId);
    const beforeCell =
      cell.before === null
        ? null
        : inputColumn
          ? validateDiffCell(cell.before, inputColumn, `${label}.before`)
          : fail(`${label}.before targets a column absent from the input schema.`);
    const afterCell = cell.after === null ? null : validateDiffCell(cell.after, schema, `${label}.after`);
    if (beforeCell === null && afterCell === null) fail("R kernel diff cell cannot omit both values.");
    if (afterCell === null || !isDeepStrictEqual(afterCell, outputRow.values[projectedPosition])) {
      fail("R kernel diff after-value does not match the returned page.");
    }
    const before = beforeCell === null ? null : canonicalDiffCell(beforeCell);
    const after = canonicalDiffCell(afterCell);
    return Object.freeze({ rowNumber, columnId, column, before, after });
  });
  const result: DataDiff = {
    addedRows,
    removedRows,
    addedColumns,
    removedColumns,
    changedCells,
    cells,
    truncated: diff.truncated
  };
  Object.freeze(result.addedColumns);
  Object.freeze(result.removedColumns);
  Object.freeze(result.cells);
  return Object.freeze(result);
}

function validateDiffCell(value: unknown, column: RColumnSchema, label: string): RFrameCell {
  const normalizedColumn = Object.freeze({ ...column, position: 0 });
  try {
    const decoded = decodeRFramePage({
      contractVersion: R_FRAME_CONTRACT_VERSION,
      dataframeFlavor: "r.data.frame",
      shape: { rows: 1, columns: 1 },
      frameSemantics: { classes: ["data.frame"], rowNames: "positional", keyColumnIds: [] },
      schema: [normalizedColumn],
      page: {
        offset: 0,
        limit: 1,
        totalRows: 1,
        columnOffset: 0,
        columnLimit: 1,
        columnIds: [column.id],
        rows: [{ id: "r:r:0", rowNumber: 0, values: [value] }]
      }
    });
    return decoded.page.rows[0]?.values[0] as RFrameCell;
  } catch (error) {
    fail(`${label} is invalid: ${error instanceof Error ? error.message : "unknown R cell error"}`);
  }
}

function expectedMutationInputSchema(
  context: RKernelResponseDecodeContext,
  operation: "step preview" | "step inspection"
): readonly RColumnSchema[] {
  const schema = context.inputSchema;
  if (!schema || schema.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail(`R kernel ${operation} requires the exact host input schema.`);
  }
  return schema;
}

function expectedMutationOutputSchema(
  context: RKernelResponseDecodeContext,
  operation: "step inspection"
): readonly RColumnSchema[] {
  const schema = context.outputSchema;
  if (!schema || schema.length > R_FRAME_CONTRACT_LIMITS.columns) {
    fail(`R kernel ${operation} requires the exact host output schema.`);
  }
  return schema;
}

function decodeInspectionPage(
  value: unknown,
  schema: readonly RColumnSchema[],
  label: "response.page"
): RFramePageContract {
  const record = exactRecord(value, ["contractVersion", "dataframeFlavor", "shape", "frameSemantics", "page"], label);
  return decodeRFramePage({ ...record, schema });
}

function canonicalDiffCell(cell: RFrameCell): CellValue {
  if (cell.kind === "number") {
    const raw = Number(cell.raw);
    if (!Number.isFinite(raw)) fail("R kernel diff contains a non-finite value as a finite double.");
    return Object.freeze({ ...cell, raw });
  }
  return Object.freeze({ ...cell });
}

function validateColumnReferences(
  value: unknown,
  maximumColumns: number = R_FRAME_CONTRACT_LIMITS.profileColumns
): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > maximumColumns) {
    fail("R kernel summary columns exceed the supported limit.");
  }
  const seen = new Set<string>();
  for (const [index, candidate] of value.entries()) {
    const reference = validateColumnReference(candidate, `request.payload.columns[${index}]`);
    const id = reference.id;
    if (seen.has(id)) fail("R kernel summary columns contain a repeated identity.");
    seen.add(id);
  }
}

function validateColumnReference(value: unknown, label: string): Readonly<{ id: string; name: string }> {
  const reference = exactRecord(value, ["id", "name"], label);
  return Object.freeze({
    id: boundedText(reference.id, `${label}.id`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false),
    name: boundedText(reference.name, `${label}.name`, maximumVariableNameBytes, true)
  });
}

function decodeExportFormat(value: unknown, label: string): RKernelExportFormat {
  if (value !== "csv" && value !== "parquet" && value !== "jsonl" && value !== "xlsx" && value !== "feather") {
    fail(`${label} must be csv, parquet, jsonl, xlsx, or feather.`);
  }
  return value;
}

function decodeExportFormats(value: unknown, label: string): readonly RKernelExportFormat[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5) {
    fail(`${label} must be a non-empty export-format array.`);
  }
  const formats = value.map((format, index) => decodeExportFormat(format, `${label}[${index}]`));
  if (formats[0] !== "csv" || new Set(formats).size !== formats.length) {
    fail(`${label} must contain csv first without duplicates.`);
  }
  return Object.freeze(formats);
}

function validateViewQuery(value: unknown): void {
  const view = exactRecord(value, ["filters", "sorts"], ["logic"], "R kernel view query");
  if (view.logic !== undefined && view.logic !== "and" && view.logic !== "or") {
    fail("R kernel view logic is invalid.");
  }
  validateFilters(view.filters, "request.view.filters", false);
  validateSorts(view.sorts, "request.view.sorts");
}

function decodeViewQuery(value: unknown): RKernelViewQuery {
  validateViewQuery(value);
  const view = value as RKernelViewQuery;
  return Object.freeze({
    ...(view.logic === undefined ? {} : { logic: view.logic }),
    filters: Object.freeze(
      view.filters.map((filter) =>
        Object.freeze({
          column: Object.freeze({ ...filter.column }),
          type: filter.type,
          ...(filter.logic === undefined ? {} : { logic: filter.logic }),
          ...(filter.valueFilter === undefined
            ? {}
            : {
                valueFilter: Object.freeze({
                  ...filter.valueFilter,
                  selectedValues: Object.freeze([...filter.valueFilter.selectedValues])
                })
              }),
          predicates: Object.freeze(filter.predicates.map((predicate) => Object.freeze({ ...predicate })))
        })
      )
    ),
    sorts: Object.freeze(
      view.sorts.map((rule) => Object.freeze({ ...rule, column: Object.freeze({ ...rule.column }) }))
    )
  });
}

function validateTransformFilterModel(value: unknown): void {
  const model = exactRecord(value, ["filters", "sort"], ["logic"], "R kernel transform filter model");
  if (model.logic !== undefined && model.logic !== "and" && model.logic !== "or") {
    fail("R kernel transform filter logic is invalid.");
  }
  validateFilters(model.filters, "request.payload.step.params.filterModel.filters", true);
  validateSorts(model.sort, "request.payload.step.params.filterModel.sort");
}

function validateFilters(values: unknown, label: string, requireUniqueColumns: boolean): void {
  if (!Array.isArray(values) || values.length > R_FRAME_CONTRACT_LIMITS.filters) {
    fail("R kernel view filters exceed the supported limit.");
  }
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    const filter = exactRecord(value, ["column", "type", "predicates"], ["logic", "valueFilter"], `${label}[${index}]`);
    const column = validateColumnReference(filter.column, `${label}[${index}].column`);
    if (requireUniqueColumns && seen.has(column.id)) fail("R kernel filters contain a repeated column identity.");
    seen.add(column.id);
    if (!isRColumnType(filter.type)) fail("R kernel view filter type is invalid.");
    if (filter.logic !== undefined && filter.logic !== "and" && filter.logic !== "or") {
      fail("R kernel column-filter logic is invalid.");
    }
    if (!Array.isArray(filter.predicates) || filter.predicates.length > R_FRAME_CONTRACT_LIMITS.predicatesPerFilter) {
      fail("R kernel view predicates exceed the supported limit.");
    }
    for (const [predicateIndex, predicate] of filter.predicates.entries()) {
      validatePredicate(predicate, `${label}[${index}].predicates[${predicateIndex}]`, filter.type);
    }
    if (filter.valueFilter !== undefined) {
      validateValueFilter(filter.valueFilter, `${label}[${index}].valueFilter`, filter.type);
    }
  }
}

function validatePredicate(value: unknown, label: string, columnType: RColumnType): void {
  const predicate = exactRecord(value, ["kind", "operator"], ["value", "secondValue"], label);
  if (
    predicate.kind !== "predicate" ||
    !isPredicateOperator(predicate.operator) ||
    !supportsViewPredicate(columnType, predicate.operator)
  ) {
    fail(`${label} is invalid.`);
  }
  const nullary = new Set(["isNull", "isNotNull", "isNaN", "isNotNaN"]);
  if (!nullary.has(predicate.operator) && !("value" in predicate)) fail(`${label}.value is required.`);
  if (predicate.operator === "between" && !("secondValue" in predicate)) fail(`${label}.secondValue is required.`);
  if ("value" in predicate) validateViewValue(predicate.value, `${label}.value`, columnType);
  if ("secondValue" in predicate) validateViewValue(predicate.secondValue, `${label}.secondValue`, columnType);
}

function validateValueFilter(value: unknown, label: string, columnType: RColumnType): void {
  const filter = exactRecord(value, ["kind", "selectedValues", "includeNulls", "includeNaN"], ["search"], label);
  if (
    filter.kind !== "values" ||
    typeof filter.includeNulls !== "boolean" ||
    typeof filter.includeNaN !== "boolean" ||
    !Array.isArray(filter.selectedValues) ||
    filter.selectedValues.length > R_FRAME_CONTRACT_LIMITS.selectedValuesPerFilter
  ) {
    fail(`${label} is invalid.`);
  }
  for (const [index, selected] of filter.selectedValues.entries()) {
    validateViewValue(selected, `${label}.selectedValues[${index}]`, columnType);
  }
  if (filter.search !== undefined)
    boundedText(filter.search, `${label}.search`, R_FRAME_CONTRACT_LIMITS.textBytes, true);
}

function validateViewValue(value: unknown, label: string, columnType: RColumnType): void {
  if (typeof value === "string") {
    boundedText(value, label, 65_536, true);
    return;
  }
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return;
  if (!isRecord(value)) fail(`${label} is not a supported view value.`);
  const token = exactRecord(value, ["kind", "version", "columnType", "cell"], label);
  if (token.kind !== "typedSelection" || token.version !== 1 || token.columnType !== columnType) {
    fail(`${label} is not a valid typed selection.`);
  }
  const candidate: unknown = {
    kind: "columnValues",
    revision: 0,
    viewRequestId: "r-kernel-request-validation",
    column: "value",
    values: [{ value: "value", count: 1, selectionValue: value }],
    hasMore: false
  };
  if (!isOpenWranglerResponse(candidate)) fail(`${label} is not a valid typed selection.`);
}

function validatePivotWiderKey(value: unknown, label: string): void {
  const token = exactRecord(value, ["kind", "version", "columnType", "cell"], label);
  if (token.kind !== "typedSelection" || token.version !== 1 || token.columnType !== "string") {
    fail(`${label} must be a canonical present string typed selection token.`);
  }
  const cell = exactRecord(token.cell, ["kind", "raw", "display", "isNull", "isNaN"], `${label}.cell`);
  if (
    cell.kind !== "string" ||
    cell.isNull !== false ||
    cell.isNaN !== false ||
    typeof cell.raw !== "string" ||
    typeof cell.display !== "string"
  ) {
    fail(`${label} must be a canonical present string typed selection token.`);
  }
  const raw = boundedText(cell.raw, `${label}.cell.raw`, maximumViewValueTextBytes, true);
  const display = boundedText(cell.display, `${label}.cell.display`, maximumViewValueTextBytes, true);
  if (!hasAtMostViewValueTextCodePoints(raw) || !hasAtMostViewValueTextCodePoints(display) || display !== raw) {
    fail(`${label} must be a canonical present string typed selection token.`);
  }
}

function isRColumnType(value: unknown): value is RColumnType {
  return new Set<RColumnType>([
    "string",
    "integer",
    "float",
    "boolean",
    "datetime",
    "date",
    "duration",
    "list",
    "struct"
  ]).has(value as RColumnType);
}

function isPredicateOperator(value: unknown): value is PredicateFilter["operator"] {
  return new Set<PredicateFilter["operator"]>([
    "equals",
    "notEquals",
    "contains",
    "startsWith",
    "endsWith",
    "gt",
    "gte",
    "lt",
    "lte",
    "between",
    "isNull",
    "isNotNull",
    "isNaN",
    "isNotNaN"
  ]).has(value as PredicateFilter["operator"]);
}

function validateRColumnSummaries(summaries: readonly ColumnSummary[]): void {
  for (const [index, summary] of summaries.entries()) {
    const label = `R kernel summary ${index}`;
    boundedText(summary.columnId, `${label}.columnId`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false);
    boundedText(summary.column, `${label}.column`, maximumVariableNameBytes, true);
    boundedText(summary.rawType, `${label}.rawType`, maximumVariableNameBytes, false);
    const nested = summary.type === "list" || summary.type === "struct";
    if (
      nested &&
      (summary.nanCount !== 0 ||
        summary.distinctCount !== undefined ||
        summary.topValues.length !== 0 ||
        summary.visualization !== undefined ||
        summary.numeric !== undefined ||
        summary.text !== undefined)
    )
      fail(`${label} has unsupported nested profile statistics.`);
    const present = summary.totalCount - summary.nullCount - summary.nanCount;
    const visualization = summary.visualization;
    if (
      present < 0 ||
      (!nested && summary.distinctCount === undefined) ||
      (summary.distinctCount !== undefined &&
        (summary.distinctCount > present ||
          summary.topValues.length !== Math.min(R_FRAME_CONTRACT_LIMITS.topValues, summary.distinctCount)))
    ) {
      fail(`${label} has inconsistent value counts.`);
    }
    let topValueCount = 0;
    for (const [valueIndex, entry] of summary.topValues.entries()) {
      boundedText(entry.value, `${label}.topValues[${valueIndex}].value`, R_FRAME_CONTRACT_LIMITS.textBytes, true);
      if (entry.count <= 0 || entry.selectionValue !== undefined) {
        fail(`${label} has an invalid native R top value.`);
      }
      topValueCount += entry.count;
    }
    if (topValueCount > present) fail(`${label} has top-value counts outside the column.`);
    if ((summary.type === "string") !== (summary.text !== undefined)) {
      fail(`${label} has text statistics for the wrong column type.`);
    }

    if (!visualization) {
      if (
        summary.type === "boolean" ||
        summary.type === "string" ||
        summary.type === "duration" ||
        summary.type === "date" ||
        summary.type === "datetime"
      ) {
        fail(`${label} is missing its native R visualization.`);
      }
      continue;
    }
    if (visualization.kind === "numeric") {
      if (summary.type !== "integer" && summary.type !== "float") {
        fail(`${label} has a numeric visualization for the wrong column type.`);
      }
      let binCount = 0;
      let previousMaximum: number | undefined;
      for (const bin of visualization.bins) {
        if (bin.min > bin.max || (previousMaximum !== undefined && bin.min !== previousMaximum)) {
          fail(`${label} has unordered numeric histogram bins.`);
        }
        previousMaximum = bin.max;
        binCount += bin.count;
      }
      if (binCount > present) {
        fail(`${label} has histogram counts outside the column.`);
      }
    } else if (visualization.kind === "boolean") {
      if (summary.type !== "boolean" || visualization.trueCount + visualization.falseCount !== present) {
        fail(`${label} has inconsistent boolean counts.`);
      }
    } else if (visualization.kind === "categorical") {
      const categoryValues = new Set(visualization.categories.map((entry) => entry.value));
      const categoryCount =
        visualization.categories.reduce((count, entry) => count + entry.count, 0) + visualization.otherCount;
      if (
        (summary.type !== "string" && summary.type !== "duration") ||
        categoryValues.size !== visualization.categories.length ||
        visualization.categories.length !==
          Math.min(R_FRAME_CONTRACT_LIMITS.chartCategories, summary.topValues.length) ||
        visualization.categories.some(
          (entry, categoryIndex) =>
            entry.value !== summary.topValues[categoryIndex]?.value ||
            entry.count !== summary.topValues[categoryIndex]?.count ||
            entry.selectionValue !== undefined
        ) ||
        categoryCount !== present
      ) {
        fail(`${label} has inconsistent categorical counts.`);
      }
    } else {
      if (summary.type !== "date" && summary.type !== "datetime") {
        fail(`${label} has a datetime visualization for the wrong column type.`);
      }
      const hasMinimum = visualization.min !== undefined;
      const hasMaximum = visualization.max !== undefined;
      if ((present === 0 && (hasMinimum || hasMaximum)) || (present > 0 && (!hasMinimum || !hasMaximum))) {
        fail(`${label} has inconsistent datetime bounds.`);
      }
      if (visualization.min !== undefined && visualization.max !== undefined) {
        boundedText(visualization.min, `${label}.visualization.min`, R_FRAME_CONTRACT_LIMITS.textBytes, false);
        boundedText(visualization.max, `${label}.visualization.max`, R_FRAME_CONTRACT_LIMITS.textBytes, false);
      }
    }
  }
}

function validateRDatasetStats(stats: DatasetStats, totalRows: number): void {
  if (
    stats.missingRows > totalRows ||
    (stats.duplicateRows !== null && stats.duplicateRows > Math.max(0, totalRows - 1)) ||
    stats.missingCells > totalRows * stats.missingValuesByColumn.length
  ) {
    fail("R kernel dataset statistics exceed the filtered row count.");
  }
  let missingCells = 0;
  for (const [index, entry] of stats.missingValuesByColumn.entries()) {
    boundedText(entry.column, `R kernel dataset stats column ${index}`, maximumVariableNameBytes, true);
    if (entry.count > totalRows) fail("R kernel dataset statistics exceed the filtered row count.");
    missingCells += entry.count;
  }
  if (missingCells !== stats.missingCells) {
    fail("R kernel dataset statistics have inconsistent missing-value totals.");
  }
}

function validatePage(value: unknown): void {
  const page = exactRecord(value, ["rowOffset", "rowLimit", "columnOffset", "columnLimit", "view"], "R kernel page");
  boundedInteger(page.rowOffset, "page.rowOffset", R_FRAME_CONTRACT_LIMITS.rows);
  boundedInteger(page.rowLimit, "page.rowLimit", R_FRAME_CONTRACT_LIMITS.pageRows);
  boundedInteger(page.columnOffset, "page.columnOffset", R_FRAME_CONTRACT_LIMITS.columns);
  boundedInteger(page.columnLimit, "page.columnLimit", R_FRAME_CONTRACT_LIMITS.pageColumns);
  validateViewQuery(page.view);
}

function validateSorts(values: unknown, label: string, allowEmpty = true): void {
  if (
    !Array.isArray(values) ||
    (!allowEmpty && values.length === 0) ||
    values.length > R_FRAME_CONTRACT_LIMITS.sortRules
  ) {
    fail("R page sorts exceed the supported limit.");
  }
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    const rule = exactRecord(value, ["column", "direction", "nulls"], `R kernel page sort ${index}`);
    const column = exactRecord(rule.column, ["id", "name"], `R kernel page sort ${index} column`);
    const id = boundedText(column.id, `${label}[${index}].column.id`, R_FRAME_CONTRACT_LIMITS.columnIdBytes, false);
    boundedText(column.name, `${label}[${index}].column.name`, maximumVariableNameBytes, true);
    if (seen.has(id)) fail("R page sorts contain a repeated column identity.");
    seen.add(id);
    if (rule.direction !== "asc" && rule.direction !== "desc") fail("R page sort direction is invalid.");
    if (rule.nulls !== "first" && rule.nulls !== "last") fail("R page null placement is invalid.");
  }
}

function validateEnvelope(record: Record<string, unknown>, expectedRequestId: string): void {
  if (record.transportVersion !== R_KERNEL_TRANSPORT_VERSION) fail("R kernel response version is unsupported.");
  if (identifier(record.requestId, "response.requestId") !== expectedRequestId) {
    fail("R kernel response is stale or mis-correlated.");
  }
}

function exactRecord(
  value: unknown,
  fields: readonly string[],
  optionalFieldsOrLabel: readonly string[] | string = [],
  suppliedLabel?: string
): Record<string, unknown> {
  const optionalFields = typeof optionalFieldsOrLabel === "string" ? [] : optionalFieldsOrLabel;
  const label =
    typeof optionalFieldsOrLabel === "string" ? optionalFieldsOrLabel : (suppliedLabel ?? "R kernel response");
  if (!isRecord(value)) fail(`${label} must be an object.`);
  const keys = Object.keys(value);
  if (
    fields.some((field) => !Object.prototype.hasOwnProperty.call(value, field)) ||
    keys.some((key) => !fields.includes(key) && !optionalFields.includes(key))
  ) {
    fail(`${label} has invalid fields.`);
  }
  return value;
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !identifierPattern.test(value)) fail(`${label} must be a canonical UUID.`);
  return value;
}

function boundedText(value: unknown, label: string, maximumBytes: number, allowEmpty: boolean): string {
  if (
    typeof value !== "string" ||
    (!allowEmpty && value.length === 0) ||
    value.includes("\u0000") ||
    hasUnpairedSurrogate(value)
  ) {
    fail(`${label} must be a bounded string.`);
  }
  if (Buffer.byteLength(value, "utf8") > maximumBytes) fail(`${label} exceeds its UTF-8 byte limit.`);
  return value;
}

function boundedBase64(value: unknown, label: string, maximumBytes: number): Uint8Array {
  const text = boundedText(value, label, Math.ceil(maximumBytes / 3) * 4, true);
  if (text.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(text)) {
    fail(`${label} must be canonical base64.`);
  }
  const decoded = Buffer.from(text, "base64");
  if (decoded.byteLength > maximumBytes || decoded.toString("base64") !== text) {
    fail(`${label} exceeds its decoded byte limit or is not canonical base64.`);
  }
  return Uint8Array.from(decoded);
}

function boundedInteger(value: unknown, label: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) {
    fail(`${label} is outside its supported range.`);
  }
  return value;
}

function boundedSignedInteger(value: unknown, label: string, maximumAbsolute: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || Math.abs(value) > maximumAbsolute) {
    fail(`${label} is outside its supported range.`);
  }
  return value;
}

function fail(message: string): never {
  throw new TypeError(message);
}
