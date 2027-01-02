import { supportsOperation } from "../shared/operations";
import type {
  LookupFile,
  OpenWranglerRequest,
  SessionMode,
  SessionOpenedResponse,
  SessionSource
} from "../shared/protocol";
import { isLookupFile, isOpenWranglerRequest } from "../shared/protocolValidation";
import { isRecoveryViewContextId } from "../shared/sessionRecovery";
import { decodeGridViewState, isBoundedViewId, type GridViewState } from "../shared/viewState";
import { isWebviewFailurePhase, type WebviewFailurePhase } from "../shared/webviewFailure";
import { hasExactKeys, isRecord } from "../shared/runtimeGuards";

export interface WebviewMessageDecodeContext {
  sessionId: string | undefined;
  sessionRevision: number;
  snapshot: Pick<SessionOpenedResponse, "metadata"> | undefined;
}

export type WebviewRequest =
  | { kind: "ready" }
  | { kind: "webviewFailure"; phase: WebviewFailurePhase }
  | { kind: "requestSessionSnapshot" }
  | {
      kind: "rendererSynchronized";
      syncId: string;
      sessionId: string | null;
      revision: number | null;
    }
  | {
      kind: "rendererRetiring";
      syncId: string;
      sessionId: string | null;
      revision: number | null;
    }
  | { kind: "setViewContext"; viewContextId: string; state?: GridViewState }
  | { kind: "cancelViewRequests"; viewRequestIds: string[] }
  | { kind: "prioritizeViewRequest"; viewRequestId: string }
  | { kind: "updateViewState"; state: GridViewState }
  | { kind: "clearStepInspection" }
  | { kind: "cancelImportChange" }
  | {
      kind: "rewriteCleaningPlan";
      action: "applyDraft" | "deleteStep";
      stepId: string;
      offset: number;
      limit: number;
      columnOffset: number;
      columnLimit: number;
    }
  | { kind: "changeImportOptions"; actionId?: string }
  | {
      kind: "applyImportOptions";
      importOptions: Pick<
        NonNullable<SessionSource["importOptions"]>,
        | "delimiter"
        | "encoding"
        | "quoteChar"
        | "hasHeader"
        | "lineEnding"
        | "skipRows"
        | "decimalSeparator"
        | "naValues"
        | "commentPrefix"
        | "rowLimit"
      >;
    }
  | { kind: "switchExcelSheet"; sheetName: string }
  | { kind: "reloadSourceFile" }
  | { kind: "dismissSourceFileChanged" }
  | { kind: "reloadNotebookVariable" }
  | { kind: "dismissNotebookVariableStale" }
  | { kind: "setAutoRefreshPaused"; paused: boolean }
  | { kind: "restoreSavedFilePlan" }
  | { kind: "dismissSavedFilePlan" }
  | { kind: "changeBackend" }
  | { kind: "applyEngineAdvisor"; engine: "polars" | "duckdb" }
  | { kind: "cancelActiveRequest" }
  | { kind: "installRuntimeDependencies" }
  | { kind: "changeRuntime" }
  | { kind: "exportData" }
  | { kind: "lookupFile"; requestId: string; file?: LookupFile }
  | { kind: "keepCopiedPlan" }
  | { kind: "discardCopiedPlan" }
  | { kind: "switchSessionMode"; mode: SessionMode; state: GridViewState }
  | {
      kind: "runtimeRequest";
      request: OpenWranglerRequest;
      viewContextId?: string;
      priority?: "interactive" | "background";
      purpose?: "clipboardColumn";
    };

const WEBVIEW_RUNTIME_REQUEST_KINDS = new Set<OpenWranglerRequest["kind"]>([
  "getPage",
  "getSummary",
  "getDatasetStats",
  "getColumnValues",
  "getColumnPairAnalysis",
  "scanDataHealth",
  "findCells",
  "inspectStep",
  "previewStep",
  "applyDraft",
  "discardDraft",
  "undoStep",
  "redoStep"
]);
const MAX_CANCEL_VIEW_REQUEST_IDS = 1_024;
const MAX_CANCEL_VIEW_REQUEST_ID_CODE_UNITS = 64 * 1_024;

export function decodeWebviewMessage(
  message: unknown,
  context: WebviewMessageDecodeContext
): WebviewRequest | undefined {
  if (!isRecord(message) || typeof message.kind !== "string") return undefined;
  if (message.kind === "ready") {
    return hasExactKeys(message, ["kind"]) ? { kind: "ready" } : undefined;
  }
  if (message.kind === "webviewFailure") {
    return hasExactKeys(message, ["kind", "phase"]) && isWebviewFailurePhase(message.phase)
      ? { kind: "webviewFailure", phase: message.phase }
      : undefined;
  }
  if (message.kind === "requestSessionSnapshot") {
    return hasExactKeys(message, ["kind"]) ? { kind: "requestSessionSnapshot" } : undefined;
  }
  if (message.kind === "rendererSynchronized") {
    const hasSessionIdentity =
      isNonEmptyString(message.sessionId) && Number.isSafeInteger(message.revision) && Number(message.revision) >= 0;
    const hasNoSessionIdentity = message.sessionId === null && message.revision === null;
    return hasExactKeys(message, ["kind", "syncId", "sessionId", "revision"]) &&
      isRendererControlId(message.syncId) &&
      (hasSessionIdentity || hasNoSessionIdentity)
      ? {
          kind: "rendererSynchronized",
          syncId: message.syncId,
          sessionId: hasSessionIdentity ? String(message.sessionId) : null,
          revision: hasSessionIdentity ? Number(message.revision) : null
        }
      : undefined;
  }
  if (message.kind === "rendererRetiring") {
    const hasSessionIdentity =
      isNonEmptyString(message.sessionId) && Number.isSafeInteger(message.revision) && Number(message.revision) >= 0;
    const hasNoSessionIdentity = message.sessionId === null && message.revision === null;
    return hasExactKeys(message, ["kind", "syncId", "sessionId", "revision"]) &&
      isRendererControlId(message.syncId) &&
      (hasSessionIdentity || hasNoSessionIdentity)
      ? {
          kind: "rendererRetiring",
          syncId: message.syncId,
          sessionId: hasSessionIdentity ? String(message.sessionId) : null,
          revision: hasSessionIdentity ? Number(message.revision) : null
        }
      : undefined;
  }
  if (message.kind === "setViewContext") {
    if (!hasExactKeys(message, ["kind", "viewContextId"], ["state"]) || !isBoundedViewId(message.viewContextId))
      return undefined;
    if (!Object.hasOwn(message, "state")) return { kind: "setViewContext", viewContextId: message.viewContextId };
    if (!isRecoveryViewContextId(message.viewContextId)) return undefined;
    const state = decodeGridViewState(message.state);
    return state ? { kind: "setViewContext", viewContextId: message.viewContextId, state } : undefined;
  }

  if (message.kind === "cancelViewRequests") {
    if (!hasExactKeys(message, ["kind", "viewRequestIds"])) return undefined;
    const viewRequestIds = decodeCancelledViewRequestIds(message.viewRequestIds);
    return viewRequestIds ? { kind: "cancelViewRequests", viewRequestIds } : undefined;
  }
  if (message.kind === "prioritizeViewRequest") {
    return hasExactKeys(message, ["kind", "viewRequestId"]) && isBoundedViewId(message.viewRequestId)
      ? { kind: "prioritizeViewRequest", viewRequestId: message.viewRequestId }
      : undefined;
  }
  if (message.kind === "updateViewState") {
    if (!hasExactKeys(message, ["kind", "state"])) return undefined;
    const state = decodeGridViewState(message.state);
    return state ? { kind: "updateViewState", state } : undefined;
  }
  if (message.kind === "clearStepInspection") {
    return hasExactKeys(message, ["kind"]) ? { kind: "clearStepInspection" } : undefined;
  }
  if (message.kind === "cancelImportChange") {
    return hasExactKeys(message, ["kind"]) ? { kind: "cancelImportChange" } : undefined;
  }
  if (message.kind === "rewriteCleaningPlan") {
    return hasExactKeys(message, ["kind", "action", "stepId", "offset", "limit", "columnOffset", "columnLimit"]) &&
      (message.action === "applyDraft" || message.action === "deleteStep") &&
      isNonEmptyString(message.stepId) &&
      isNonNegativeInteger(message.offset) &&
      isPositiveBoundedInteger(message.limit, 10_000) &&
      isNonNegativeInteger(message.columnOffset) &&
      isPositiveBoundedInteger(message.columnLimit, 256)
      ? {
          kind: "rewriteCleaningPlan",
          action: message.action,
          stepId: message.stepId,
          offset: message.offset,
          limit: message.limit,
          columnOffset: message.columnOffset,
          columnLimit: message.columnLimit
        }
      : undefined;
  }
  if (message.kind === "changeImportOptions") {
    return hasExactKeys(message, ["kind"], ["actionId"]) &&
      (message.actionId === undefined || isRendererControlId(message.actionId))
      ? {
          kind: "changeImportOptions",
          ...(message.actionId === undefined ? {} : { actionId: message.actionId })
        }
      : undefined;
  }
  if (message.kind === "applyImportOptions") {
    if (!hasExactKeys(message, ["kind", "importOptions"])) return undefined;
    const raw = message.importOptions;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
    const record = raw as Record<string, unknown>;
    const allowed = [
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
    ];
    if (!hasExactKeys(record, [], allowed)) return undefined;
    if (
      record.delimiter !== undefined &&
      (typeof record.delimiter !== "string" || [...record.delimiter].length !== 1)
    ) {
      return undefined;
    }
    if (
      record.encoding !== undefined &&
      (typeof record.encoding !== "string" || record.encoding.trim().length === 0 || record.encoding.length > 64)
    ) {
      return undefined;
    }
    if (
      record.quoteChar !== undefined &&
      (typeof record.quoteChar !== "string" || [...record.quoteChar].length !== 1)
    ) {
      return undefined;
    }
    if (record.hasHeader !== undefined && typeof record.hasHeader !== "boolean") return undefined;
    if (record.lineEnding !== undefined && record.lineEnding !== "lf" && record.lineEnding !== "cr") return undefined;
    if (
      record.skipRows !== undefined &&
      (!Number.isSafeInteger(record.skipRows) ||
        (record.skipRows as number) < 0 ||
        (record.skipRows as number) > 1_000_000)
    ) {
      return undefined;
    }
    if (record.decimalSeparator !== undefined && record.decimalSeparator !== "." && record.decimalSeparator !== ",") {
      return undefined;
    }
    if (
      record.decimalSeparator !== undefined &&
      record.delimiter !== undefined &&
      record.decimalSeparator === record.delimiter
    ) {
      return undefined;
    }
    if (
      record.naValues !== undefined &&
      (!Array.isArray(record.naValues) ||
        record.naValues.length > 32 ||
        record.naValues.some((entry) => typeof entry !== "string" || entry.length > 64))
    ) {
      return undefined;
    }
    if (
      record.commentPrefix !== undefined &&
      (typeof record.commentPrefix !== "string" || [...record.commentPrefix].length !== 1)
    ) {
      return undefined;
    }
    if (
      record.rowLimit !== undefined &&
      (!Number.isSafeInteger(record.rowLimit) ||
        (record.rowLimit as number) < 1 ||
        (record.rowLimit as number) > 10_000_000)
    ) {
      return undefined;
    }
    return {
      kind: "applyImportOptions",
      importOptions: {
        ...(record.delimiter !== undefined ? { delimiter: record.delimiter as string } : {}),
        ...(record.encoding !== undefined ? { encoding: record.encoding as string } : {}),
        ...(record.quoteChar !== undefined ? { quoteChar: record.quoteChar as string } : {}),
        ...(record.hasHeader !== undefined ? { hasHeader: record.hasHeader as boolean } : {}),
        ...(record.lineEnding !== undefined ? { lineEnding: record.lineEnding as "lf" | "cr" } : {}),
        ...(record.skipRows !== undefined ? { skipRows: record.skipRows as number } : {}),
        ...(record.decimalSeparator !== undefined ? { decimalSeparator: record.decimalSeparator as "." | "," } : {}),
        ...(record.naValues !== undefined ? { naValues: [...(record.naValues as string[])] } : {}),
        ...(record.commentPrefix !== undefined ? { commentPrefix: record.commentPrefix as string } : {}),
        ...(record.rowLimit !== undefined ? { rowLimit: record.rowLimit as number } : {})
      }
    };
  }
  if (message.kind === "switchExcelSheet") {
    return hasExactKeys(message, ["kind", "sheetName"]) &&
      typeof message.sheetName === "string" &&
      message.sheetName.length > 0 &&
      message.sheetName.length <= 255 &&
      !message.sheetName.includes("\0")
      ? { kind: "switchExcelSheet", sheetName: message.sheetName }
      : undefined;
  }
  if (
    message.kind === "reloadSourceFile" ||
    message.kind === "dismissSourceFileChanged" ||
    message.kind === "reloadNotebookVariable" ||
    message.kind === "dismissNotebookVariableStale" ||
    message.kind === "restoreSavedFilePlan" ||
    message.kind === "dismissSavedFilePlan"
  ) {
    return hasExactKeys(message, ["kind"]) ? { kind: message.kind } : undefined;
  }
  if (message.kind === "setAutoRefreshPaused") {
    return hasExactKeys(message, ["kind", "paused"]) && typeof message.paused === "boolean"
      ? { kind: "setAutoRefreshPaused", paused: message.paused }
      : undefined;
  }
  if (message.kind === "changeBackend") {
    return hasExactKeys(message, ["kind"]) ? { kind: "changeBackend" } : undefined;
  }
  if (message.kind === "applyEngineAdvisor") {
    return hasExactKeys(message, ["kind", "engine"]) && (message.engine === "polars" || message.engine === "duckdb")
      ? { kind: "applyEngineAdvisor", engine: message.engine }
      : undefined;
  }
  if (message.kind === "cancelActiveRequest") {
    return hasExactKeys(message, ["kind"]) ? { kind: "cancelActiveRequest" } : undefined;
  }
  if (message.kind === "installRuntimeDependencies" || message.kind === "changeRuntime") {
    return hasExactKeys(message, ["kind"]) ? { kind: message.kind } : undefined;
  }
  if (message.kind === "exportData") {
    return hasExactKeys(message, ["kind"]) ? { kind: "exportData" } : undefined;
  }
  if (message.kind === "lookupFile") {
    return hasExactKeys(message, ["kind", "requestId"], ["file"]) &&
      isBoundedViewId(message.requestId) &&
      (message.file === undefined || isLookupFile(message.file))
      ? {
          kind: "lookupFile",
          requestId: message.requestId,
          ...(message.file === undefined ? {} : { file: { path: message.file.path, format: message.file.format } })
        }
      : undefined;
  }
  if (message.kind === "keepCopiedPlan" || message.kind === "discardCopiedPlan") {
    return hasExactKeys(message, ["kind"]) ? { kind: message.kind } : undefined;
  }
  if (message.kind === "switchSessionMode") {
    if (!hasExactKeys(message, ["kind", "mode", "state"]) || !isSessionMode(message.mode)) return undefined;
    const state = decodeGridViewState(message.state);
    return state ? { kind: "switchSessionMode", mode: message.mode, state } : undefined;
  }
  if (
    message.kind !== "runtimeRequest" ||
    !hasExactKeys(message, ["kind", "request"], ["viewContextId", "priority", "purpose"]) ||
    !isRecord(message.request) ||
    Object.prototype.hasOwnProperty.call(message.request, "sessionId") ||
    Object.prototype.hasOwnProperty.call(message.request, "revision") ||
    (Object.prototype.hasOwnProperty.call(message.request, "viewRequestId") &&
      !isBoundedViewId(message.request.viewRequestId)) ||
    (message.viewContextId !== undefined && !isBoundedViewId(message.viewContextId)) ||
    (message.priority !== undefined && message.priority !== "interactive" && message.priority !== "background") ||
    (message.purpose !== undefined && message.purpose !== "clipboardColumn")
  ) {
    return undefined;
  }
  const request = {
    ...message.request,
    sessionId: context.sessionId ?? "pending-session",
    revision: context.sessionRevision
  };
  if (!isOpenWranglerRequest(request) || !WEBVIEW_RUNTIME_REQUEST_KINDS.has(request.kind)) return undefined;
  if (
    message.priority !== undefined &&
    request.kind !== "getSummary" &&
    request.kind !== "getDatasetStats" &&
    request.kind !== "getColumnPairAnalysis" &&
    request.kind !== "scanDataHealth"
  ) {
    return undefined;
  }
  if (
    message.purpose !== undefined &&
    (request.kind !== "getPage" || message.viewContextId === undefined || message.priority !== undefined)
  ) {
    return undefined;
  }
  if (
    request.kind === "previewStep" &&
    (!context.snapshot || !supportsOperation(context.snapshot.metadata.capabilities, request.step.kind))
  ) {
    return undefined;
  }
  return {
    kind: "runtimeRequest",
    request,
    ...(message.viewContextId === undefined ? {} : { viewContextId: message.viewContextId }),
    ...(message.priority === undefined ? {} : { priority: message.priority }),
    ...(message.purpose === undefined ? {} : { purpose: message.purpose })
  };
}

function isRendererControlId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{32}$/u.test(value);
}

function decodeCancelledViewRequestIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_CANCEL_VIEW_REQUEST_IDS) return undefined;
  let totalCodeUnits = 0;
  const uniqueIds = new Set<string>();
  for (const viewRequestId of value) {
    if (!isBoundedViewId(viewRequestId) || uniqueIds.has(viewRequestId)) return undefined;
    totalCodeUnits += viewRequestId.length;
    if (totalCodeUnits > MAX_CANCEL_VIEW_REQUEST_ID_CODE_UNITS) return undefined;
    uniqueIds.add(viewRequestId);
  }
  return [...value];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isPositiveBoundedInteger(value: unknown, maximum: number): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= maximum;
}

function isSessionMode(value: unknown): value is SessionMode {
  return value === "viewing" || value === "editing";
}
