import type { RDependencyRequirement } from "./rDependencyRequirements";
import {
  R_FRAME_CONTRACT_LIMITS,
  type RColumnSchema,
  type RColumnType,
  type RFramePageContract
} from "./rFrameContract";
import { MAX_VIEW_VALUE_TEXT_CHARACTERS } from "../../shared/viewValueLimits";
import type {
  ByExampleProgram,
  ColumnReference,
  ColumnSummary,
  DataDiff,
  DatasetStats,
  FillMissingReplacement,
  GroupByTransformStep,
  LookupFileColumn,
  PredicateFilter,
  RLibrary,
  TransformSortRule,
  TransformStep,
  ValueCount
} from "../../shared/protocol";
import type {
  RRuntimeRequestEnvelope,
  RRuntimeRequest,
  RDiagnosticCode,
  RExportFormat
} from "../../shared/protocol.generated";

export const R_KERNEL_MAX_REQUEST_BYTES = 16 * 1_024 * 1_024;
export const R_KERNEL_MAX_RESPONSE_BYTES = 17 * 1_024 * 1_024;
export const R_KERNEL_EXPORT_CHUNK_BYTES = 1 * 1_024 * 1_024;
export const R_KERNEL_MAX_CUSTOM_CODE_BYTES = 64 * 1_024;

export const identifierPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const maximumVariableNameBytes = 1_024;
export const maximumDiagnosticBytes = 4_096;
export const maximumGeneratedCodeBytes = 4 * 1_024 * 1_024;
export const maximumStepIdBytes = R_FRAME_CONTRACT_LIMITS.stepIdBytes;
export const maximumFillFallbackColumns = 64;
export const maximumFillDirectionalGap = 1_000_000;
export const maximumViewValueTextBytes = MAX_VIEW_VALUE_TEXT_CHARACTERS * 4;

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
] as const satisfies readonly RDiagnosticCode[]);

export type RKernelDiagnosticCode = RDiagnosticCode;
export const rKernelDiagnosticCodes = new Set<string>(R_KERNEL_DIAGNOSTIC_CODES);
type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export type RKernelType =
  "string" | "integer" | "float" | "boolean" | "datetime" | "date" | "duration" | "list" | "struct";
export type RKernelSortRule = Readonly<TransformSortRule>;
export type RKernelColumnReference = Readonly<ColumnReference>;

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
  readonly predicates: readonly DeepReadonly<PredicateFilter>[];
}

export interface RKernelTransformFilterModel {
  readonly logic?: "and" | "or";
  readonly filters: readonly RKernelColumnFilter[];
  readonly sort: readonly RKernelSortRule[];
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
export interface RKernelFindQuery {
  readonly view: RKernelViewQuery;
  readonly query: string;
  readonly matchCase: boolean;
  readonly wholeCell: boolean;
  readonly direction: "next" | "previous";
  readonly columns: readonly RKernelColumnReference[] | null;
  readonly from: RKernelFindOrigin | null;
  readonly includeFrom: boolean;
  readonly includePosition: boolean;
}
export type RKernelFindResult = Readonly<{ matchCount: number; match?: RKernelFoundCell }>;
export type RKernelLookupFileDescription = Readonly<{
  columns: readonly Readonly<LookupFileColumn>[];
  rowCount: number;
}>;
export type RKernelExportFormat = RExportFormat;
export type RKernelFillMissingReplacement = DeepReadonly<FillMissingReplacement>;
export type RKernelAggregationOperation = GroupByTransformStep["params"]["aggregations"][number]["operation"];
export type RKernelGroupByStep = DeepReadonly<GroupByTransformStep>;
export type RKernelByExampleStep = DeepReadonly<Extract<TransformStep, { kind: "byExample" }>>;
export type RKernelRetainedByExampleStep = RKernelByExampleStep &
  Readonly<{
    params: Readonly<{
      program: ByExampleProgram;
      warnings: readonly string[];
      candidateCount: number;
    }>;
  }>;
export type RKernelTransformStep = DeepReadonly<TransformStep>;

export interface RKernelStepPreviewResult {
  readonly sessionId: string;
  readonly revision: number;
  readonly page: RFramePageContract;
  readonly diff: DataDiff;
  readonly code: string;
  readonly remainingMissingCells?: number;
  readonly warnings?: readonly string[];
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

export type RKernelRequestBody = RRuntimeRequest;
export type RKernelRequest = RRuntimeRequestEnvelope;

export interface RKernelPageResponse {
  readonly kind: "page";
  readonly sessionId: string;
  readonly exportFormats?: readonly RKernelExportFormat[];
  readonly library?: RLibrary;
  readonly page: RFramePageContract;
}

export interface RKernelClosedResponse {
  readonly kind: "closed";
  readonly sessionId: string;
}

export type RKernelStepPreviewResponse = RKernelStepPreviewResult & { readonly kind: "stepPreview" };
export type RKernelRedoUpdatedResponse = RKernelStepPreviewResult & {
  readonly kind: "planUpdated";
  readonly action: "redo";
};
export type RKernelPlanUpdatedResponse = RKernelPlanUpdatedResult & { readonly kind: "planUpdated" };
export interface RKernelStepInspectionPageResponse {
  readonly kind: "stepInspectionPage";
  readonly sessionId: string;
  readonly revision: number;
  readonly stepId: string;
  readonly stepIndex: number;
  readonly side: "input" | "output";
  readonly page: RFramePageContract;
}
export interface RKernelDataExportChunkResponse {
  readonly kind: "dataExportChunk";
  readonly sessionId: string;
  readonly revision: number;
  readonly exportId: string;
  readonly offset: number;
  readonly bytes: number;
  readonly data: Uint8Array;
}
export interface RKernelSummaryPendingResponse {
  readonly kind: "summaryPending";
  readonly sessionId: string;
  readonly summaryId: string;
  readonly revision: number;
}
export interface RKernelSummaryCompleteResponse {
  readonly kind: "summaryComplete";
  readonly sessionId: string;
  readonly summaryId: string;
  readonly revision: number;
  readonly summaries: readonly ColumnSummary[];
}
export interface RKernelSummaryClosedResponse {
  readonly kind: "summaryClosed";
  readonly sessionId: string;
  readonly summaryId: string;
}
export interface RKernelDatasetStatsPendingResponse {
  readonly kind: "datasetStatsPending";
  readonly sessionId: string;
  readonly statsId: string;
  readonly revision: number;
}
export interface RKernelDatasetStatsCompleteResponse {
  readonly kind: "datasetStatsComplete";
  readonly sessionId: string;
  readonly statsId: string;
  readonly revision: number;
  readonly totalRows: number;
  readonly stats: DatasetStats;
}
export interface RKernelDatasetStatsClosedResponse {
  readonly kind: "datasetStatsClosed";
  readonly sessionId: string;
  readonly statsId: string;
}
export interface RKernelExcelSheetsResponse {
  readonly kind: "excelSheets";
  readonly sessionId: string;
  readonly sheets: readonly string[];
}
export interface RKernelSummaryResponse {
  readonly kind: "summary";
  readonly sessionId: string;
  readonly summaries: readonly ColumnSummary[];
}
export interface RKernelDatasetStatsResponse {
  readonly kind: "datasetStats";
  readonly sessionId: string;
  readonly totalRows: number;
  readonly stats: DatasetStats;
}
export interface RKernelColumnValuesResponse {
  readonly kind: "columnValues";
  readonly sessionId: string;
  readonly column: string;
  readonly values: readonly ValueCount[];
  readonly hasMore: boolean;
}
export interface RKernelLookupFileDescribedResponse {
  readonly kind: "lookupFileDescribed";
  readonly sessionId: string;
  readonly columns: readonly Readonly<LookupFileColumn>[];
  readonly rowCount: number;
}
export interface RKernelCellsFoundResponse {
  readonly kind: "cellsFound";
  readonly sessionId: string;
  readonly matchCount: number;
  readonly match?: RKernelFoundCell;
}
export interface RKernelStepInspectionInfoResponse {
  readonly kind: "stepInspectionInfo";
  readonly sessionId: string;
  readonly revision: number;
  readonly stepId: string;
  readonly stepIndex: number;
  readonly code: string;
}
export interface RKernelRunnableScriptResponse {
  readonly kind: "runnableScript";
  readonly sessionId: string;
  readonly revision: number;
  readonly code: string;
}
export interface RKernelDataExportedResponse {
  readonly kind: "dataExported";
  readonly sessionId: string;
  readonly revision: number;
  readonly exportId: string;
  readonly format: RKernelExportFormat;
  readonly rows: number;
  readonly columns: number;
  readonly bytes: number;
}
export interface RKernelDataExportClosedResponse {
  readonly kind: "dataExportClosed";
  readonly sessionId: string;
  readonly revision: number;
  readonly exportId: string;
}

export type RKernelResponse =
  | RKernelSummaryPendingResponse
  | RKernelSummaryCompleteResponse
  | RKernelSummaryClosedResponse
  | RKernelDatasetStatsPendingResponse
  | RKernelDatasetStatsCompleteResponse
  | RKernelDatasetStatsClosedResponse
  | RKernelExcelSheetsResponse
  | RKernelPageResponse
  | RKernelClosedResponse
  | RKernelSummaryResponse
  | RKernelDatasetStatsResponse
  | RKernelColumnValuesResponse
  | RKernelLookupFileDescribedResponse
  | RKernelCellsFoundResponse
  | RKernelStepPreviewResponse
  | RKernelRedoUpdatedResponse
  | RKernelPlanUpdatedResponse
  | RKernelStepInspectionPageResponse
  | RKernelStepInspectionInfoResponse
  | RKernelRunnableScriptResponse
  | RKernelDataExportedResponse
  | RKernelDataExportChunkResponse
  | RKernelDataExportClosedResponse
  | RKernelErrorResponse;

export interface RKernelErrorResponse {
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
