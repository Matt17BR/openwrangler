import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { operationKinds } from "../../shared/operationCatalog.generated";
import { isSQLiteTableSource } from "../../shared/protocol";
import {
  PROTOCOL_VERSION,
  isRLibrary,
  type ColumnSchema,
  type DatasetStatsRequest,
  type ErrorResponse,
  type FilterModel,
  type OpenSessionRequest,
  type OpenWranglerRequest,
  type OperationKind,
  type RetainedTransformStep,
  type RLibrary,
  type SessionMetadata,
  type SessionMode,
  type SessionSource,
  type SourceCapabilities,
  type SummaryRequest
} from "../../shared/protocol";
import type { BridgeRequestOptions } from "../dataBridge";
import { RKernelDiagnosticError, type RKernelRequestOptions } from "./rKernelTransport";
import type { RKernelDataExportResult, RKernelExportFormat, RKernelViewQuery } from "./rRuntimeProtocol";
import type { RColumnSchema, RDataframeFlavor, RFramePageContract } from "./rFrameContract";
import {
  copyRSchema as copySchema,
  sameRSchema as sameSchema,
  schemaFromRContract as schemaFromContract,
  validateRPageWindow as validatePageWindow
} from "./rKernelFrameMapping";
import type { RTransformStep } from "./rKernelTransformBinding";
import { copyRetainedStep, copyRTransformStep } from "./rKernelTransformState";

const R_BASE_CAPABILITIES = Object.freeze({
  editable: true,
  lazy: false,
  cancel: false,
  exportCsv: false,
  exportParquet: false,
  exportJsonl: false,
  exportExcel: false,
  exportFeather: false,
  exportRds: false,
  filter: true,
  sort: true,
  profile: true,
  columnValues: true,
  find: true,
  supportedOperations: operationKinds.filter((kind) => kind !== "sqlQuery") as OperationKind[]
} satisfies Omit<SourceCapabilities, "notebookInsert" | "documentInsert">);

export const R_BRIDGE_CAPABILITIES: SourceCapabilities = Object.freeze({
  ...R_BASE_CAPABILITIES,
  notebookInsert: true,
  documentInsert: true
});

export interface RBridgeSession {
  readonly sessionId: string;
  readonly rLibrary: RLibrary;
  readonly source: SessionSource;
  readonly sourceDataframeFlavor: RDataframeFlavor;
  dataframeFlavor: RDataframeFlavor;
  readonly sourceRows: number;
  readonly sourceSchema: readonly ColumnSchema[];
  readonly sourceRSchema: readonly RColumnSchema[];
  readonly exportCsv: boolean;
  readonly exportParquet: boolean;
  readonly exportJsonl: boolean;
  readonly exportExcel: boolean;
  readonly exportFeather: boolean;
  readonly exportRds: boolean;
  readonly sourceRowNames: RFramePageContract["frameSemantics"]["rowNames"];
  rowNames: RFramePageContract["frameSemantics"]["rowNames"];
  mode: SessionMode;
  revision: number;
  schema: readonly ColumnSchema[];
  rSchema: readonly RColumnSchema[];
  committedSchema: readonly ColumnSchema[];
  committedRSchema: readonly RColumnSchema[];
  committedRows: number;
  committedRowNames: RFramePageContract["frameSemantics"]["rowNames"];
  committedDataframeFlavor: RDataframeFlavor;
  filterModel: FilterModel;
  rows: number;
  steps: readonly RetainedTransformStep[];
  redoSteps: readonly RTransformStep[];
  planInputSchemas: readonly (readonly ColumnSchema[])[];
  planInputRSchemas: readonly (readonly RColumnSchema[])[];
  planInputRows: readonly number[];
  planInputRowNames: readonly RFramePageContract["frameSemantics"]["rowNames"][];
  draftStep?: RTransformStep;
  draftReplacesStepId?: string;
  draftInputSchema?: readonly ColumnSchema[];
  draftInputRSchema?: readonly RColumnSchema[];
  draftInputRows?: number;
  draftInputRowNames?: RFramePageContract["frameSemantics"]["rowNames"];
  draftBaseFilterModel?: FilterModel;
  draftBaseViewChangeEpoch?: number;
  viewChangeEpoch: number;
  lastAppliedViewRestore?: Readonly<{
    stepId: string;
    before: FilterModel;
    after: FilterModel;
    viewChangeEpoch: number;
  }>;
  invalidated: boolean;
}

export function withHostSessionIdentity(request: OpenSessionRequest, createId: () => string): OpenSessionRequest {
  return request.requestedSessionId ? request : { ...request, requestedSessionId: createId() };
}

export function validateOpenRequest(
  request: OpenSessionRequest,
  fileSource?: SessionSource
): ErrorResponse | undefined {
  const sessionId = request.requestedSessionId;
  if (fileSource && !isDeepStrictEqual(request.source, fileSource)) {
    return errorResponse(
      "r_file_source_changed",
      "The R file source or import options changed. Open it in a new session.",
      true,
      sessionId
    );
  }
  if (
    !fileSource &&
    ((request.source.kind !== "notebookVariable" &&
      request.source.kind !== "documentVariable" &&
      request.source.kind !== "rInteractiveVariable") ||
      !request.source.variableName)
  ) {
    return errorResponse(
      "unsupported_source",
      "R sessions open named variables from a notebook, an R document, or the active R session.",
      true,
      sessionId
    );
  }
  if (request.backend !== undefined && request.backend !== "r") {
    return errorResponse("unsupported_backend", "An R session requires the R backend.", true, sessionId);
  }
  if (request.rLibrary !== undefined && (request.backend !== "r" || !isRLibrary(request.rLibrary))) {
    return errorResponse("invalid_r_library", "Choose a supported R dataframe library.", true, sessionId);
  }
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return errorResponse(
      "invalid_session_id",
      "The extension host must assign an R session identity before kernel dispatch.",
      false
    );
  }
  try {
    validatePageWindow(0, request.pageSize, request.columnOffset, request.columnLimit);
  } catch (error) {
    return errorResponse("invalid_page", error instanceof Error ? error.message : String(error), true, sessionId);
  }
  return undefined;
}

export function validateProfileRequest(
  request: SummaryRequest | DatasetStatsRequest,
  session: RBridgeSession | undefined
): ErrorResponse | undefined {
  if (!session) return unknownSessionError(request.sessionId, request.viewRequestId);
  if (session.invalidated) return kernelChangedError(request.sessionId, request.viewRequestId);
  return staleRevisionError(session, request.revision, request.viewRequestId);
}

export function sessionFromContract(
  sessionId: string,
  source: SessionSource,
  mode: SessionMode,
  contract: RFramePageContract,
  exportFormats: readonly RKernelExportFormat[],
  rLibrary: RLibrary
): RBridgeSession {
  const schema = schemaFromContract(contract);
  return {
    sessionId,
    rLibrary,
    source: copySource(source),
    sourceDataframeFlavor: contract.dataframeFlavor,
    dataframeFlavor: contract.dataframeFlavor,
    sourceRows: contract.page.totalRows,
    sourceSchema: schema,
    sourceRSchema: contract.schema,
    exportCsv: exportFormats.includes("csv"),
    exportParquet: exportFormats.includes("parquet"),
    exportJsonl: exportFormats.includes("jsonl"),
    exportExcel: exportFormats.includes("xlsx"),
    exportFeather: exportFormats.includes("feather"),
    exportRds: exportFormats.includes("rds"),
    committedSchema: schema,
    committedRSchema: contract.schema,
    committedRows: contract.page.totalRows,
    committedRowNames: contract.frameSemantics.rowNames,
    committedDataframeFlavor: contract.dataframeFlavor,
    schema,
    rSchema: contract.schema,
    rows: contract.page.totalRows,
    sourceRowNames: contract.frameSemantics.rowNames,
    rowNames: contract.frameSemantics.rowNames,
    mode,
    revision: 0,
    filterModel: emptyFilterModel(),
    steps: Object.freeze([]),
    redoSteps: Object.freeze([]),
    planInputSchemas: Object.freeze([]),
    planInputRSchemas: Object.freeze([]),
    planInputRows: Object.freeze([]),
    planInputRowNames: Object.freeze([]),
    viewChangeEpoch: 0,
    invalidated: false
  };
}

export function metadataFor(session: RBridgeSession, filteredRows: number = session.rows): SessionMetadata {
  const replacementIndex = session.draftReplacesStepId
    ? session.steps.findIndex((step) => step.id === session.draftReplacesStepId)
    : -1;
  const inputSchemaIndex = replacementIndex >= 0 ? replacementIndex : session.planInputSchemas.length - 1;
  return {
    protocolVersion: PROTOCOL_VERSION,
    sessionId: session.sessionId,
    revision: session.revision,
    backend: "r",
    rLibrary: session.rLibrary,
    rDataframeFlavor: session.dataframeFlavor,
    mode: session.mode,
    source: copySource(session.source),
    capabilities: rCapabilitiesForSource(
      session.source,
      session.mode === "editing" && session.exportCsv,
      session.mode === "editing" && session.exportParquet,
      session.mode === "editing" && session.exportJsonl,
      session.mode === "editing" && session.exportExcel,
      session.mode === "editing" && session.exportFeather,
      session.mode === "editing" && session.exportRds
    ),
    shape: { rows: session.rows, columns: session.schema.length },
    filteredShape: { rows: filteredRows, columns: session.schema.length },
    schema: copySchema(session.schema),
    filterModel: copyFilterModel(session.filterModel),
    steps: session.steps.map(copyRetainedStep),
    canRedo: session.redoSteps.length > 0,
    ...(inputSchemaIndex >= 0
      ? { latestStepInputSchema: copySchema(session.planInputSchemas[inputSchemaIndex] as readonly ColumnSchema[]) }
      : {}),
    ...(session.draftStep ? { draftStep: copyRTransformStep(session.draftStep) } : {}),
    ...(session.draftReplacesStepId ? { draftReplacesStepId: session.draftReplacesStepId } : {})
  };
}

export function rCapabilitiesForSource(
  source: SessionSource,
  exportCsv: boolean,
  exportParquet: boolean,
  exportJsonl = false,
  exportExcel = false,
  exportFeather = false,
  exportRds = false
): SourceCapabilities {
  const readOnly = isSQLiteTableSource(source);
  return {
    ...R_BASE_CAPABILITIES,
    editable: !readOnly,
    ...(readOnly ? { supportedOperations: [] as OperationKind[] } : {}),
    exportCsv: !readOnly && exportCsv,
    exportParquet: !readOnly && exportParquet,
    exportJsonl: !readOnly && exportJsonl,
    exportExcel: !readOnly && exportExcel,
    exportFeather: !readOnly && exportFeather,
    exportRds: !readOnly && exportRds,
    notebookInsert: source.kind === "notebookVariable",
    ...(source.kind === "documentVariable" ? { documentInsert: true } : {})
  };
}

export function rExportProtectedSourceUris(source: SessionSource): readonly vscode.Uri[] {
  if (source.kind === "rInteractiveVariable") return [];
  if (
    (source.kind !== "file" && source.kind !== "documentVariable" && source.kind !== "notebookVariable") ||
    !source.uri
  ) {
    throw new TypeError("R data export requires an originating local source URI.");
  }
  const uri = vscode.Uri.parse(source.uri, true);
  if (uri.scheme === "file" && uri.fsPath) return [uri];
  if (source.kind === "notebookVariable" && uri.scheme === "untitled") return [];
  throw new TypeError("R data export requires a local source.");
}

export function isExportableRSource(source: SessionSource): boolean {
  if (source.kind === "rInteractiveVariable") return true;
  if (
    (source.kind !== "file" && source.kind !== "documentVariable" && source.kind !== "notebookVariable") ||
    !source.uri
  )
    return false;
  try {
    const uri = vscode.Uri.parse(source.uri, true);
    return (
      (uri.scheme === "file" && Boolean(uri.fsPath)) ||
      (source.kind === "notebookVariable" && uri.scheme === "untitled")
    );
  } catch {
    return false;
  }
}

export function assertRExportResult(
  result: RKernelDataExportResult,
  sessionId: string,
  revision: number,
  format: RKernelExportFormat,
  rows: number,
  columns: number
): void {
  if (
    result.sessionId !== sessionId ||
    result.revision !== revision ||
    result.format !== format ||
    !Number.isSafeInteger(result.rows) ||
    result.rows < 0 ||
    result.rows !== rows ||
    !Number.isSafeInteger(result.columns) ||
    result.columns < 0 ||
    result.columns !== columns
  ) {
    throw new Error("The R runtime returned a mismatched cleaned-data export result.");
  }
}

type PageWindowCoordinates = Readonly<{
  offset: number;
  limit: number;
  columnOffset: number;
  columnLimit: number;
}>;

export function assertPageWindowContract(
  contract: RFramePageContract,
  request: PageWindowCoordinates,
  expectedRows: number,
  view: RKernelViewQuery,
  expectedSchema?: readonly ColumnSchema[]
): void {
  const columns = expectedSchema ?? contract.schema;
  const resolvedColumnOffset = Math.min(request.columnOffset, columns.length);
  const expectedColumnIds = columns
    .slice(resolvedColumnOffset, resolvedColumnOffset + request.columnLimit)
    .map((column) => column.id);
  const mismatches = [
    contract.shape.columns === columns.length ? undefined : "column count",
    contract.page.offset === request.offset ? undefined : "row offset",
    contract.page.limit === request.limit ? undefined : "row limit",
    contract.page.totalRows <= expectedRows ? undefined : "filtered row count",
    view.filters.length > 0 || contract.page.totalRows === expectedRows ? undefined : "active row count",
    contract.page.columnOffset === resolvedColumnOffset ? undefined : "column offset",
    contract.page.columnLimit === request.columnLimit ? undefined : "column limit",
    expectedSchema === undefined || sameSchema(expectedSchema, contract.schema) ? undefined : "schema",
    isDeepStrictEqual(contract.page.columnIds, expectedColumnIds) ? undefined : "column projection"
  ].filter((value): value is string => value !== undefined);
  if (mismatches.length > 0) {
    throw new Error(`The R dataframe contract did not match the requested session state: ${mismatches.join(", ")}.`);
  }
}

export function clearDraft(session: RBridgeSession): void {
  session.draftStep = undefined;
  session.draftReplacesStepId = undefined;
  session.draftInputSchema = undefined;
  session.draftInputRSchema = undefined;
  session.draftInputRows = undefined;
  session.draftInputRowNames = undefined;
  session.draftBaseFilterModel = undefined;
  session.draftBaseViewChangeEpoch = undefined;
}

export function validateMutationRequest(
  session: RBridgeSession | undefined,
  revision: number,
  request: PageWindowCoordinates & Readonly<{ sessionId: string }>
): ErrorResponse | undefined {
  if (!session) return unknownSessionError(request.sessionId);
  if (session.invalidated) return kernelChangedError(request.sessionId);
  if (session.mode !== "editing") {
    return errorResponse(
      "unsupported_mode",
      "Change this R session to Editing mode before adding cleaning steps.",
      true,
      request.sessionId
    );
  }
  const stale = staleRevisionError(session, revision);
  if (stale) return stale;
  try {
    validatePageWindow(request.offset, request.limit, request.columnOffset, request.columnLimit);
  } catch (error) {
    return errorResponse(
      "invalid_request",
      error instanceof Error ? error.message : String(error),
      true,
      request.sessionId
    );
  }
  return undefined;
}

export function staleRevisionError(
  session: RBridgeSession,
  revision: number,
  viewRequestId?: string
): ErrorResponse | undefined {
  return revision === session.revision
    ? undefined
    : errorResponse(
        "stale_revision",
        `This R session is at revision ${session.revision}, not ${revision}.`,
        true,
        session.sessionId,
        viewRequestId
      );
}

export function staleResponseError(sessionId: string, viewRequestId?: string): ErrorResponse {
  return errorResponse(
    "stale_response",
    "Ignored an R kernel response for an older session state.",
    true,
    sessionId,
    viewRequestId
  );
}

export function transportOptions(
  options: BridgeRequestOptions,
  requestedSessionId?: string,
  cloneFrom?: Readonly<{ sessionId: string; revision: number }>,
  library?: RLibrary
): RKernelRequestOptions {
  return {
    cancellation: options.cancellation,
    ...(options.isCurrentRead === undefined ? {} : { isCurrentRead: options.isCurrentRead }),
    timeoutMs: options.timeoutMs,
    ...(requestedSessionId ? { requestedSessionId } : {}),
    ...(cloneFrom ? { cloneFrom } : {}),
    ...(library === undefined ? {} : { library })
  };
}

export function copySource(source: SessionSource): SessionSource {
  return {
    ...source,
    ...(source.importOptions ? { importOptions: { ...source.importOptions } } : {})
  };
}

export function emptyFilterModel(): FilterModel {
  return { filters: [], sort: [] };
}

export function copyFilterModel(model: FilterModel): FilterModel {
  return structuredClone(model);
}

export function unsupportedRequest(request: OpenWranglerRequest): ErrorResponse {
  const sessionId = "sessionId" in request ? request.sessionId : undefined;
  const viewRequestId = "viewRequestId" in request ? request.viewRequestId : undefined;
  return errorResponse(
    "unsupported_operation",
    "This operation is not available for R sessions yet.",
    true,
    sessionId,
    viewRequestId
  );
}

export function unknownSessionError(sessionId: string, viewRequestId?: string): ErrorResponse {
  return errorResponse(
    "unknown_session",
    `Open Wrangler has no live R session named ${sessionId}.`,
    true,
    sessionId,
    viewRequestId
  );
}

export function kernelChangedError(sessionId: string, viewRequestId?: string): ErrorResponse {
  return errorResponse(
    "r_kernel_changed",
    "The originating R runtime changed. Reopen the variable from its source.",
    true,
    sessionId,
    viewRequestId
  );
}

export function diagnosticResponse(
  error: RKernelDiagnosticError,
  sessionId?: string,
  viewRequestId?: string
): ErrorResponse {
  return errorResponse(
    error.diagnostic.code,
    error.diagnostic.message,
    error.diagnostic.recoverable,
    sessionId,
    viewRequestId
  );
}

export function errorResponse(
  code: string,
  message: string,
  recoverable: boolean,
  sessionId?: string,
  viewRequestId?: string
): ErrorResponse {
  return {
    kind: "error",
    code,
    message,
    recoverable,
    ...(sessionId ? { sessionId } : {}),
    ...(viewRequestId ? { viewRequestId } : {})
  };
}
