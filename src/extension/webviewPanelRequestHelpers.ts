import type {
  ColumnSummary,
  DatasetStats,
  ErrorResponse,
  OpenWranglerRequest,
  SessionOpenedResponse,
  SessionSource
} from "../shared/protocol";
import type { BridgeRequestOptions, OpenWranglerBridge } from "./dataBridge";
import { withoutDatasetStats } from "./webviewPanelHelpers";

const KNOWN_APPLY_ERROR_CODES = new Set([
  "engine_error",
  "runtime_error",
  "stale_request",
  "stale_response",
  "unknown_session",
  "invalid_runtime_response",
  "runtime_recovery_failed",
  "persistence_unavailable",
  "live_source_invalidated",
  "r_kernel_changed"
]);

const PROGRESS_REQUEST_KINDS = new Set<OpenWranglerRequest["kind"]>([
  "getPage",
  "getSummary",
  "getDatasetStats",
  "getColumnValues",
  "getColumnPairAnalysis",
  "scanDataHealth",
  "findCells",
  "inspectStep"
]);

export function untrustedRequestError(
  request: OpenWranglerRequest,
  snapshot: SessionOpenedResponse | undefined,
  workspaceTrusted: boolean
): ErrorResponse | undefined {
  if (workspaceTrusted) return undefined;
  if (request.kind === "previewStep" && (request.step.kind === "customCode" || request.step.kind === "sqlQuery")) {
    return {
      kind: "error",
      code: "workspace_untrusted",
      message:
        request.step.kind === "sqlQuery"
          ? "Trust this workspace before running a SQL query."
          : "Trust this workspace before running custom code.",
      recoverable: true
    };
  }
  const draftKind = snapshot?.metadata.draftStep?.kind;
  if (request.kind === "applyDraft" && (draftKind === "customCode" || draftKind === "sqlQuery")) {
    return {
      kind: "error",
      code: "workspace_untrusted",
      message:
        draftKind === "sqlQuery"
          ? "Trust this workspace before running a SQL query."
          : "Trust this workspace before running custom code.",
      recoverable: true,
      sessionId: request.sessionId
    };
  }
  if (request.kind === "redoStep") {
    return {
      kind: "error",
      code: "workspace_untrusted",
      message: "Trust this workspace before redoing a cleaning step.",
      recoverable: true,
      sessionId: request.sessionId,
      viewRequestId: request.viewRequestId
    };
  }
  return undefined;
}

export function isProgressReportingRequest(
  request: OpenWranglerRequest,
  source: SessionSource,
  requestOptions?: BridgeRequestOptions
): boolean {
  if (requestOptions?.ephemeralPage === true) return false;
  if (request.kind === "openSession") {
    return source.kind === "file" && source.importOptions?.glob !== undefined;
  }
  return PROGRESS_REQUEST_KINDS.has(request.kind);
}

export function reportApplyDraftErrorDiagnostic(
  bridge: OpenWranglerBridge,
  request: Extract<OpenWranglerRequest, { kind: "applyDraft" }>,
  response: ErrorResponse
): void {
  try {
    // Error codes are arbitrary protocol strings. Retain only known
    // categories, before recovery or disposal can suppress publication.
    const code = KNOWN_APPLY_ERROR_CODES.has(response.code) ? response.code : "other";
    bridge.reportDiagnostic?.(
      `Open Wrangler Apply returned an error: ${JSON.stringify({
        code,
        recoverable: response.recoverable,
        requestedRevision: Number.isSafeInteger(request.revision) && request.revision >= 0 ? request.revision : null,
        responseSessionMatches: response.sessionId === undefined ? null : response.sessionId === request.sessionId
      })}`
    );
  } catch {
    // A diagnostic sink must not replace the returned refusal.
  }
}

export function mergePageIntoSnapshot(
  snapshot: SessionOpenedResponse,
  response: Extract<
    {
      kind: "page" | "stepPreview" | "planUpdated";
      metadata: SessionOpenedResponse["metadata"];
      page: SessionOpenedResponse["page"];
    },
    object
  >,
  sameView: boolean
): SessionOpenedResponse {
  const metadata =
    sameView && snapshot.metadata.stats
      ? { ...response.metadata, stats: snapshot.metadata.stats }
      : withoutDatasetStats(response.metadata);
  return {
    ...snapshot,
    metadata,
    page: response.page,
    summaries: sameView ? snapshot.summaries : []
  };
}

export function mergeSummariesIntoSnapshot(
  snapshot: SessionOpenedResponse,
  incoming: readonly ColumnSummary[]
): SessionOpenedResponse {
  const summaries = new Map(snapshot.summaries.map((summary) => [summary.columnId, summary]));
  for (const summary of incoming) summaries.set(summary.columnId, summary);
  const schemaOrder = new Map(snapshot.metadata.schema.map((column, index) => [column.id, index]));
  return {
    ...snapshot,
    summaries: [...summaries.values()].sort(
      (left, right) =>
        (schemaOrder.get(left.columnId) ?? Number.MAX_SAFE_INTEGER) -
        (schemaOrder.get(right.columnId) ?? Number.MAX_SAFE_INTEGER)
    )
  };
}

export function mergeDatasetStatsIntoSnapshot(
  snapshot: SessionOpenedResponse,
  stats: DatasetStats
): SessionOpenedResponse {
  return {
    ...snapshot,
    metadata: { ...snapshot.metadata, stats }
  };
}
