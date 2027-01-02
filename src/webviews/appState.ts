import type {
  ColumnSummary,
  ColumnSchema,
  GridPage,
  LiveGridPage,
  OperationKind,
  SessionMetadata,
  ValuesResponse
} from "../shared/protocol";
import { isViewFilterRemovalTarget, type FilterModel } from "../shared/filterModel";
import { operationKinds } from "../shared/operationCatalog.generated";
import { MAX_LOOKUP_FAILURE_MESSAGE_CHARACTERS, type LookupFileState } from "../shared/lookupColumns";
import { isHostProtocolResponse } from "./hostResponseEnvelope";
import { decodeRequestProgressNotice } from "../shared/requestProgress";
import { decodeEngineAdvisorNotice } from "../shared/engineAdvisor";
import { SESSION_OPEN_PROGRESS_STAGES, type SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import { decodeGridViewState, isBoundedViewId } from "../shared/viewState";
import {
  isRecoveryViewContextId,
  RECOVERY_VIEW_CONTEXT_PREFIX,
  SNAPSHOT_VIEW_CONTEXT_PREFIX,
  type SessionPresentation,
  type SessionRecoveryMessage
} from "../shared/sessionRecovery";
import type { ConfirmedFilterState } from "./filters/filterHistory";
import type { OperationDialogPayload } from "./operationDialogLifecycle";
import type { VisibleColumnRange } from "./grid/DataGrid";
import { isRecord } from "../shared/runtimeGuards";

type NonSortEditorAction =
  | "openOperation"
  | "editLatest"
  | "editStep"
  | "deleteStep"
  | "selectStep"
  | "clearFilterColumn"
  | "openFilters"
  | "promoteViewFilters"
  | "promoteViewSort"
  | "applyDraft"
  | "discardDraft"
  | "undoStep"
  | "redoStep"
  | "goToRow"
  | "find"
  | "replace";

type ViewSortEditorActionMessage = {
  kind: "editorAction";
  action: "changeViewSort";
  column: string;
  sortAction: "moveUp" | "moveDown" | "remove";
  expectedSessionId: string;
  expectedSortModelSignature: string;
  expectedSortIndex: number;
};

type StepEditorActionMessage = {
  kind: "editorAction";
  action: "editStep" | "deleteStep";
  stepId: string;
  expectedSessionId: string;
  expectedRevision: number;
};

type OtherEditorActionMessage = {
  kind: "editorAction";
  action: Exclude<NonSortEditorAction, StepEditorActionMessage["action"] | "clearFilterColumn">;
  expectedSessionId?: string;
  expectedRevision?: number;
  operationKind?: OperationKind;
  stepId?: string;
  column?: string;
};

export interface OperationPreviewContext {
  dialog: OperationDialogPayload;
  kind: OperationKind;
}

export interface SourceRefreshedNotice {
  readonly sessionId: string;
  readonly previousRows: number | null;
  readonly nextRows: number | null;
  readonly previousColumns: number;
  readonly nextColumns: number;
  readonly automatic: boolean;
}

export interface ForegroundError {
  message: string;
  code?: string;
  form?: OperationPreviewContext;
}

export interface MutationSnapshot {
  view: ConfirmedViewState;
  form?: OperationPreviewContext;
  redoViewRequestId?: string;
}

export interface ViewSortActionTarget {
  column: string;
  action: "moveUp" | "moveDown" | "remove";
  expectedSessionId: string;
  expectedSortModelSignature: string;
  expectedSortIndex: number;
}

export interface QueuedStepSelection {
  sessionId: string;
  revision: number;
  stepId?: string;
}

export type OperationIntent =
  | {
      action: "open";
      operationKind?: OperationKind;
      allowedKinds?: readonly OperationKind[];
      initialParams?: Record<string, unknown>;
    }
  | { action: "editLatest" }
  | { action: "editStep"; stepId: string };

export type QueuedOperationIntent = OperationIntent & {
  sessionId: string;
  revision: number;
};

export interface RendererSynchronizationMessage {
  kind: "rendererSynchronization";
  syncId: string;
  sessionId: string | null;
  revision: number | null;
  layoutTransitionPending: boolean;
}

type SessionPresentationMessage = {
  kind: "sessionPresentation";
  presentation: Omit<SessionPresentation, "code">;
};

function isSessionPresentation(value: unknown): value is SessionPresentationMessage["presentation"] {
  if (!isRecord(value) || typeof value.sessionId !== "string" || !isNonNegativeInteger(value.revision)) return false;
  const draft = value.draft;
  return (
    (value.copiedPlanPending === undefined || value.copiedPlanPending === true) &&
    (draft === undefined ||
      (isRecord(draft) &&
        isRecord(draft.diff) &&
        (draft.remainingMissingCells === undefined || isNonNegativeInteger(draft.remainingMissingCells)) &&
        isStringArray(draft.warnings) &&
        Array.isArray(draft.beforeSchema)))
  );
}

export function decodeAppHostMessage(value: unknown) {
  if (isRecord(value) && value.kind === "sessionOpened") {
    const { offeredViewContextId, viewState, presentation, ...snapshot } = value;
    const state = decodeGridViewState(viewState);
    const decodedPresentation = isSessionPresentation(presentation) ? presentation : undefined;
    if (
      !isBoundedViewId(offeredViewContextId) ||
      !offeredViewContextId.startsWith(SNAPSHOT_VIEW_CONTEXT_PREFIX) ||
      offeredViewContextId.length === SNAPSHOT_VIEW_CONTEXT_PREFIX.length ||
      /\s/u.test(offeredViewContextId) ||
      !isHostProtocolResponse(snapshot) ||
      snapshot.kind !== "sessionOpened" ||
      ("viewState" in value && !state) ||
      ("presentation" in value &&
        (!decodedPresentation ||
          "code" in decodedPresentation ||
          decodedPresentation.sessionId !== snapshot.metadata.sessionId ||
          decodedPresentation.revision !== snapshot.metadata.revision ||
          (decodedPresentation.draft !== undefined) !== (snapshot.metadata.draftStep !== undefined)))
    )
      return undefined;
    return {
      ...snapshot,
      offeredViewContextId,
      ...(state ? { viewState: state } : {}),
      ...(decodedPresentation ? { presentation: decodedPresentation } : {})
    };
  }
  if (isRecord(value) && (value.kind === "stepPreview" || value.kind === "planUpdated")) {
    const { viewState, ...response } = value;
    const state = decodeGridViewState(viewState);
    if (
      !isHostProtocolResponse(response) ||
      (response.kind !== "stepPreview" && response.kind !== "planUpdated") ||
      ("viewState" in value && !state)
    )
      return undefined;
    return { ...response, ...(state ? { viewState: state } : {}) };
  }
  if (
    isHostProtocolResponse(value) &&
    value.kind !== "sessionOpened" &&
    value.kind !== "stepPreview" &&
    value.kind !== "planUpdated"
  )
    return value;
  if (!isRecord(value)) return undefined;

  switch (value.kind) {
    case "sessionOpenProgress":
      return value.stage === null || isSessionOpenProgressStage(value.stage)
        ? { kind: value.kind, stage: value.stage }
        : undefined;
    case "rendererSynchronization":
      return typeof value.syncId === "string" &&
        ((value.sessionId === null && value.revision === null) ||
          (typeof value.sessionId === "string" && isNonNegativeInteger(value.revision))) &&
        typeof value.layoutTransitionPending === "boolean"
        ? {
            kind: value.kind,
            syncId: value.syncId,
            sessionId: value.sessionId,
            revision: value.revision,
            layoutTransitionPending: value.layoutTransitionPending
          }
        : undefined;
    case "requestProgress": {
      if (!("progress" in value)) return undefined;
      if (value.progress === null) return { kind: value.kind, progress: null };
      const progress = decodeRequestProgressNotice(value.progress);
      return progress ? { kind: value.kind, progress } : undefined;
    }
    case "engineAdvisor": {
      if (!("advisor" in value)) return undefined;
      if (value.advisor === null) return { kind: value.kind, advisor: null };
      const advisor = decodeEngineAdvisorNotice(value.advisor);
      return advisor ? { kind: value.kind, advisor } : undefined;
    }
    case "excelSheets": {
      if (
        typeof value.sessionId !== "string" ||
        !isStringArray(value.sheets) ||
        (value.activeSheet !== undefined && typeof value.activeSheet !== "string")
      ) {
        return undefined;
      }
      return {
        kind: value.kind,
        sessionId: value.sessionId,
        sheets: value.sheets,
        ...(value.activeSheet === undefined ? {} : { activeSheet: value.activeSheet })
      };
    }
    case "sourceFileChanged": {
      return typeof value.sessionId === "string" && typeof value.changed === "boolean"
        ? { kind: value.kind, sessionId: value.sessionId, changed: value.changed }
        : undefined;
    }
    case "notebookVariableStale": {
      return typeof value.sessionId === "string" && typeof value.stale === "boolean"
        ? { kind: value.kind, sessionId: value.sessionId, stale: value.stale }
        : undefined;
    }
    case "sourceRefreshed": {
      const validRow = (v: unknown): v is number | null =>
        v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
      return typeof value.sessionId === "string" &&
        validRow(value.previousRows) &&
        validRow(value.nextRows) &&
        typeof value.previousColumns === "number" &&
        Number.isSafeInteger(value.previousColumns) &&
        value.previousColumns >= 0 &&
        typeof value.nextColumns === "number" &&
        Number.isSafeInteger(value.nextColumns) &&
        value.nextColumns >= 0 &&
        typeof value.automatic === "boolean"
        ? {
            kind: "sourceRefreshed" as const,
            notice: {
              sessionId: value.sessionId,
              previousRows: value.previousRows,
              nextRows: value.nextRows,
              previousColumns: value.previousColumns,
              nextColumns: value.nextColumns,
              automatic: value.automatic
            } satisfies SourceRefreshedNotice
          }
        : undefined;
    }
    case "autoRefreshState": {
      return typeof value.paused === "boolean"
        ? { kind: "autoRefreshState" as const, paused: value.paused }
        : undefined;
    }
    case "savedFilePlanAvailable": {
      return typeof value.sessionId === "string" && isNonNegativeInteger(value.stepCount)
        ? { kind: value.kind, sessionId: value.sessionId, stepCount: value.stepCount }
        : undefined;
    }
    case "requestImportOptionsChange":
      return typeof value.actionId === "string" ? { kind: value.kind, actionId: value.actionId } : undefined;
    case "importOptionsState": {
      const { activity, pendingEngine } = value;
      return typeof value.busy === "boolean" &&
        (activity === undefined || (typeof activity === "string" && activity.length <= 200)) &&
        (pendingEngine === undefined ||
          (activity !== undefined &&
            typeof pendingEngine === "string" &&
            pendingEngine.length > 0 &&
            pendingEngine.length <= 64))
        ? {
            kind: value.kind,
            busy: value.busy,
            ...(activity === undefined ? {} : { activity }),
            ...(pendingEngine === undefined ? {} : { pendingEngine })
          }
        : undefined;
    }
    case "runtimeDependencyInstallState":
      return typeof value.busy === "boolean" ? { kind: value.kind, busy: value.busy } : undefined;
    case "lookupFileState": {
      const state = decodeLookupFileState(value);
      return isBoundedViewId(value.requestId) && state
        ? { kind: value.kind, requestId: value.requestId, state }
        : undefined;
    }
    case "sessionModeChangeState":
      return typeof value.busy === "boolean" && (value.mode === "viewing" || value.mode === "editing")
        ? { kind: value.kind, busy: value.busy, mode: value.mode as "viewing" | "editing" }
        : undefined;
    case "sessionPresentation": {
      return isSessionPresentation(value.presentation) ? (value as SessionPresentationMessage) : undefined;
    }
    case "sessionRecovered": {
      const context = value.context;
      const state = decodeGridViewState(value.viewState);
      if (
        !isRecord(context) ||
        !isNonEmptyString(context.sessionId) ||
        !isNonNegativeInteger(context.revision) ||
        !(context.viewContextId === null || isBoundedViewId(context.viewContextId)) ||
        !(context.lastPageRequestId === null || isBoundedViewId(context.lastPageRequestId)) ||
        !isBoundedViewId(value.offeredViewContextId) ||
        !isRecoveryViewContextId(value.offeredViewContextId) ||
        value.offeredViewContextId.length === RECOVERY_VIEW_CONTEXT_PREFIX.length ||
        /\s/u.test(value.offeredViewContextId) ||
        !isSessionPresentation(value.presentation) ||
        !state
      )
        return undefined;
      const request = context.request;
      if (
        request !== null &&
        (!isRecord(request) || !(request.viewRequestId === undefined || isBoundedViewId(request.viewRequestId)))
      )
        return undefined;
      const result = value.result;
      const snapshot = value.snapshot;
      if (("result" in value && result === undefined) || ("snapshot" in value && snapshot === undefined))
        return undefined;
      if (result !== undefined && !isHostProtocolResponse(result)) return undefined;
      if (snapshot !== undefined && (!isHostProtocolResponse(snapshot) || snapshot.kind !== "sessionOpened"))
        return undefined;
      const pageResult =
        result && (result.kind === "page" || result.kind === "stepPreview" || result.kind === "planUpdated")
          ? result
          : undefined;
      if (
        pageResult
          ? snapshot !== undefined || request === null
          : snapshot === undefined ||
            (result !== undefined && result.kind !== "error" && result.kind !== "cancelled") ||
            (request === null && result !== undefined)
      )
        return undefined;
      if (result && ("viewRequestId" in result ? result.viewRequestId : undefined) !== request?.viewRequestId)
        return undefined;
      if (result?.kind === "error" && result.sessionId !== undefined && result.sessionId !== context.sessionId)
        return undefined;
      if (request) {
        if (!result) return undefined;
        const refused = result.kind === "error" || result.kind === "cancelled";
        if (request.kind === "getPage") {
          if (
            !isNonEmptyString(request.viewRequestId) ||
            context.lastPageRequestId !== request.viewRequestId ||
            (!refused && result.kind !== "page")
          )
            return undefined;
        } else if (request.kind === "previewStep") {
          if (request.viewRequestId !== undefined || (!refused && result.kind !== "stepPreview")) return undefined;
        } else if (
          request.kind === "applyDraft" ||
          request.kind === "discardDraft" ||
          request.kind === "undoStep" ||
          request.kind === "redoStep"
        ) {
          if (
            request.kind === "redoStep" ? !isNonEmptyString(request.viewRequestId) : request.viewRequestId !== undefined
          )
            return undefined;
          const action =
            request.kind === "applyDraft"
              ? "apply"
              : request.kind === "discardDraft"
                ? "discard"
                : request.kind === "undoStep"
                  ? "undo"
                  : "redo";
          if (!refused && (result.kind !== "planUpdated" || result.action !== action)) return undefined;
        } else return undefined;
      }
      const next = pageResult?.metadata ?? snapshot?.metadata;
      if (
        !next ||
        next.sessionId !== context.sessionId ||
        next.revision < context.revision ||
        value.presentation.sessionId !== next.sessionId ||
        value.presentation.revision !== next.revision ||
        (result && "revision" in result && result.revision !== next.revision) ||
        (next.draftStep !== undefined) !== (value.presentation.draft !== undefined)
      )
        return undefined;
      const message = value as SessionRecoveryMessage;
      return { ...message, viewState: state };
    }
    case "viewState": {
      const state = decodeGridViewState(value.state);
      return state ? { kind: value.kind, state } : undefined;
    }
    case "stepInspectionResult": {
      const response = value.response;
      return typeof value.stepId === "string" &&
        isNonNegativeInteger(value.offset) &&
        isNonNegativeInteger(value.limit) &&
        value.limit > 0 &&
        isNonNegativeInteger(value.columnOffset) &&
        isNonNegativeInteger(value.columnLimit) &&
        value.columnLimit > 0 &&
        isHostProtocolResponse(response) &&
        (response.kind === "error" || response.kind === "cancelled" || response.kind === "stepInspection")
        ? {
            kind: value.kind,
            stepId: value.stepId,
            offset: value.offset,
            limit: value.limit,
            columnOffset: value.columnOffset,
            columnLimit: value.columnLimit,
            response
          }
        : undefined;
    }
    case "stepInspectionCleared":
      return typeof value.resumeProfiling === "boolean"
        ? { kind: value.kind, resumeProfiling: value.resumeProfiling }
        : undefined;
    case "editorAction":
      if (
        typeof value.action !== "string" ||
        (value.expectedSessionId !== undefined && typeof value.expectedSessionId !== "string") ||
        (value.expectedRevision !== undefined && !isNonNegativeInteger(value.expectedRevision)) ||
        (value.stepId !== undefined && typeof value.stepId !== "string") ||
        (value.column !== undefined && typeof value.column !== "string")
      )
        return undefined;
      switch (value.action) {
        case "openDatasetSummary":
          return typeof value.expectedSessionId === "string" &&
            value.expectedSessionId.length > 0 &&
            isNonNegativeInteger(value.expectedRevision)
            ? {
                kind: value.kind,
                action: value.action,
                expectedSessionId: value.expectedSessionId,
                expectedRevision: value.expectedRevision
              }
            : undefined;
        case "openOperation":
          return value.operationKind === undefined || operationKinds.some((kind) => kind === value.operationKind)
            ? (value as OtherEditorActionMessage)
            : undefined;
        case "editStep":
        case "deleteStep":
          return typeof value.stepId === "string" &&
            typeof value.expectedSessionId === "string" &&
            isNonNegativeInteger(value.expectedRevision)
            ? (value as StepEditorActionMessage)
            : undefined;
        case "clearFilterColumn": {
          const target = {
            column: value.column,
            expectedSessionId: value.expectedSessionId,
            expectedFilterSignature: value.expectedFilterSignature
          };
          return isViewFilterRemovalTarget(target) ? { kind: value.kind, action: value.action, ...target } : undefined;
        }
        case "editLatest":
        case "selectStep":
        case "openFilters":
        case "promoteViewFilters":
        case "promoteViewSort":
        case "applyDraft":
        case "discardDraft":
        case "undoStep":
        case "redoStep":
        case "goToRow":
        case "find":
        case "replace":
          return value as OtherEditorActionMessage;
        case "changeViewSort":
          return (value.sortAction === "moveUp" || value.sortAction === "moveDown" || value.sortAction === "remove") &&
            typeof value.expectedSessionId === "string" &&
            typeof value.expectedSortModelSignature === "string" &&
            isNonNegativeInteger(value.expectedSortIndex) &&
            typeof value.column === "string"
            ? (value as ViewSortEditorActionMessage)
            : undefined;
        default:
          return undefined;
      }
    default:
      return undefined;
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export interface ConfirmedView {
  viewContextId: string;
  sessionId: string;
  revision: number;
}

export interface ConfirmedViewState {
  view: ConfirmedView;
  metadata: SessionMetadata;
  page: LiveGridPage;
  columnWindow: ColumnWindow;
  summaries: ColumnSummary[];
  columnValues: ReadonlyMap<string, ValuesResponse>;
  backgroundDiagnostics: ReadonlyMap<string, BackgroundDiagnostic>;
}

export interface PendingStepInspection {
  stepId: string;
  offset: number;
  columnWindow: ColumnWindow;
  reason: "selection" | "row" | "projection";
}

export interface DiffBeforeState {
  schema: ColumnSchema[];
  page?: GridPage;
}

export interface PendingPageRequest {
  viewRequestId: string;
  viewContextId: string;
  changesView: boolean;
  offset: number;
  model: FilterModel;
  columnWindow: ColumnWindow;
  reason: PageRequestReason;
  previousConfirmedState?: ConfirmedViewState;
  filterHistoryUndoTarget?: ConfirmedFilterState;
}

export interface ColumnWindow {
  offset: number;
  limit: number;
}

export interface ColumnRevealSynchronization {
  sessionId: string;
  revision: number;
}

export interface ColumnRevealRequest {
  columnId: string;
  requestId: number;
  retainUntilSynchronization?: ColumnRevealSynchronization;
}

type PageRequestReason = "view" | "row" | "projection";

export type SummaryRequestOwner = "grid" | "drawer";

export type PendingBackgroundRequest =
  | {
      kind: "summary";
      viewContextId: string;
      columnId: string;
      attempt: number;
      owners: Set<SummaryRequestOwner>;
    }
  | { kind: "stats"; viewContextId: string; attempt: number }
  | { kind: "pair"; viewContextId: string; columnIds: [string, string]; attempt: number }
  | { kind: "health"; viewContextId: string; attempt: number }
  | { kind: "values"; viewContextId: string; column: string };

export interface BackgroundDiagnostic {
  message: string;
  pending: PendingBackgroundRequest;
}

export interface PageRequestOptions {
  changesView?: boolean;
  viewContextId?: string;
  columnWindow?: ColumnWindow;
  reason?: PageRequestReason;
  filterHistoryUndoTarget?: ConfirmedFilterState;
}

export interface ApplyFilterOptions {
  filterHistoryUndoTarget?: ConfirmedFilterState;
}

export function backgroundDiagnosticKey(pending: PendingBackgroundRequest): string {
  if (pending.kind === "stats") return "stats";
  if (pending.kind === "health") return "health";
  if (pending.kind === "pair") return "pair";
  return `${pending.kind}:${pending.kind === "summary" ? pending.columnId : pending.column}`;
}

export function cloneBackgroundDiagnostics(
  diagnostics: ReadonlyMap<string, BackgroundDiagnostic>
): ReadonlyMap<string, BackgroundDiagnostic> {
  return new Map(
    [...diagnostics].map(([key, diagnostic]) => [
      key,
      {
        ...diagnostic,
        pending:
          diagnostic.pending.kind === "summary"
            ? { ...diagnostic.pending, owners: new Set(diagnostic.pending.owners) }
            : diagnostic.pending.kind === "pair"
              ? { ...diagnostic.pending, columnIds: [...diagnostic.pending.columnIds] as [string, string] }
              : { ...diagnostic.pending }
      }
    ])
  );
}

export function withoutDatasetStats(metadata: SessionMetadata): SessionMetadata {
  const { stats: _stats, ...rest } = metadata;
  return rest;
}

export function sameFilterModel(left: FilterModel, right: FilterModel): boolean {
  return filterModelScope(left) === filterModelScope(right);
}

export function sameFilterRules(left: FilterModel, right: FilterModel): boolean {
  return (
    JSON.stringify({ logic: left.logic ?? "and", filters: left.filters }) ===
    JSON.stringify({ logic: right.logic ?? "and", filters: right.filters })
  );
}

export function sameSortRules(left: FilterModel, right: FilterModel): boolean {
  return JSON.stringify(left.sort) === JSON.stringify(right.sort);
}

export function filterModelForColumnValues(model: FilterModel, column: string): FilterModel {
  return {
    ...model,
    filters: model.filters.filter((filter) => filter.column !== column)
  };
}

export function isSwitchableFileBackend(backend: SessionMetadata["backend"]): boolean {
  return backend === "pandas" || backend === "polars" || backend === "duckdb" || backend === "r";
}

function filterModelScope(model: FilterModel): string {
  return JSON.stringify({ logic: model.logic ?? "and", filters: model.filters, sort: model.sort });
}

export function alignedColumnWindow(range: VisibleColumnRange, totalColumns: number, blockSize: number): ColumnWindow {
  const boundedBlockSize = Math.max(1, Math.min(256, Math.floor(blockSize)));
  if (totalColumns <= 0) return { offset: 0, limit: boundedBlockSize };
  const start = Math.max(0, Math.min(Math.floor(range.start), totalColumns - 1));
  const end = Math.max(start + 1, Math.min(Math.ceil(range.end), totalColumns));
  const offset = Math.floor(start / boundedBlockSize) * boundedBlockSize;
  const alignedEnd = Math.min(totalColumns, Math.ceil(end / boundedBlockSize) * boundedBlockSize);
  if (alignedEnd - offset <= 256) return { offset, limit: Math.max(1, alignedEnd - offset) };

  const shiftedOffset = Math.min(start, Math.max(0, totalColumns - 256));
  return { offset: shiftedOffset, limit: Math.max(1, Math.min(256, totalColumns - shiftedOffset)) };
}

export function columnWindowFromPage(
  metadata: SessionMetadata,
  page: LiveGridPage,
  fallback: ColumnWindow
): ColumnWindow {
  if (!metadata.schema.length) return { offset: 0, limit: Math.max(1, fallback.limit) };
  const firstId = page.columnIds[0];
  const firstPosition = firstId === undefined ? -1 : metadata.schema.findIndex((column) => column.id === firstId);
  if (firstPosition < 0 || page.columnIds.length === 0) {
    return {
      offset: Math.max(0, Math.min(fallback.offset, metadata.schema.length - 1)),
      limit: Math.max(1, Math.min(256, fallback.limit))
    };
  }
  return { offset: firstPosition, limit: Math.max(1, Math.min(256, page.columnIds.length)) };
}

export function sessionOpenProgressHeading(stage: SessionOpenProgressStage): string {
  switch (stage) {
    case "acquiringKernel":
      return "Connecting to the notebook kernel…";
    case "bootstrappingRuntime":
      return "Preparing Open Wrangler in the kernel…";
    case "openingNotebookVariable":
      return "Opening the live notebook variable…";
  }
}

export function isSessionOpenProgressStage(value: unknown): value is SessionOpenProgressStage {
  return typeof value === "string" && (SESSION_OPEN_PROGRESS_STAGES as readonly string[]).includes(value);
}

export function pageCoversColumnWindow(metadata: SessionMetadata, page: LiveGridPage, window: ColumnWindow): boolean {
  if (!metadata.schema.length) return page.columnIds.length === 0;
  const expectedIds = metadata.schema
    .slice(window.offset, Math.min(metadata.schema.length, window.offset + window.limit))
    .map((column) => column.id);
  if (!expectedIds.length) return false;
  const first = page.columnIds.indexOf(expectedIds[0]);
  return (
    first >= 0 &&
    first + expectedIds.length <= page.columnIds.length &&
    expectedIds.every((columnId, index) => page.columnIds[first + index] === columnId)
  );
}

function decodeLookupFileState(value: Record<string, unknown>): LookupFileState | undefined {
  if (value.status === "cancelled") return { status: "cancelled" };
  if (value.status === "failed") {
    return typeof value.message === "string" &&
      value.message.length > 0 &&
      Array.from(value.message).length <= MAX_LOOKUP_FAILURE_MESSAGE_CHARACTERS
      ? { status: "failed", message: value.message }
      : undefined;
  }
  return value.status === "described" &&
    isRecord(value.file) &&
    typeof value.file.path === "string" &&
    value.file.path.length > 0 &&
    typeof value.file.format === "string" &&
    Array.isArray(value.columns) &&
    Number.isSafeInteger(value.rowCount) &&
    Number(value.rowCount) >= 0
    ? {
        status: "described",
        file: value.file as LookupFileState extends { status: "described"; file: infer F } ? F : never,
        columns: value.columns as LookupFileState extends { status: "described"; columns: infer C } ? C : never,
        rowCount: Number(value.rowCount)
      }
    : undefined;
}
