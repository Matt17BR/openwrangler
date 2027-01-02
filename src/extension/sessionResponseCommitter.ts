import { isDeepStrictEqual } from "node:util";
import type {
  ErrorResponse,
  FilterModel,
  OpenSessionRequest,
  OpenWranglerResponse,
  PageResponse,
  SessionBoundRequest,
  SessionMetadata,
  SessionSource,
  StepInspectionResponse
} from "../shared/protocol";
import type { BridgeRequestOptions, SessionPresentation } from "./dataBridge";
import { persistedSessionState } from "./sessionPersistence";
import { SessionPersistenceStore } from "./sessionPersistenceStore";
import { gridState, reconcileViewingState, type RuntimeSessionState } from "./sessionRuntimeStateRestorer";
import { requestViewId } from "./sessionRequestScheduler";

export interface SessionResponseState extends RuntimeSessionState {
  publicRevision: number;
  openRequest: OpenSessionRequest;
  recoveryRequired?: boolean;
  activeViewContextId?: string;
  latestRequestedViewContextId?: string;
  latestRequestedPageRequestId?: string;
  committedPage?: Pick<PageResponse, "viewRequestId" | "page">;
  stepInspection?: StepInspectionResponse;
  latestStepInspectionKey?: string;
  viewChangeEpoch?: number;
}

export interface SessionResponseCallbacks {
  activate(): void;
  publishInspection(): void;
}

export class SessionResponseCommitter {
  constructor(private readonly persistence: SessionPersistenceStore) {}

  persistSession(session: SessionResponseState, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return Promise.resolve();
    return this.persistence.save(
      session.openRequest.source,
      persistedSessionState(session.metadata, gridState(session.viewState), session.draftBaseView?.filterModel)
    );
  }

  commitRuntimeReplacement(
    session: RuntimeSessionState,
    source: SessionSource,
    isCurrent: () => boolean,
    commit: () => void
  ): boolean {
    if (!isCurrent()) return false;
    commit();
    void this.persistence.save(
      source,
      persistedSessionState(session.metadata, gridState(session.viewState), session.draftBaseView?.filterModel)
    );
    return true;
  }

  async commit(
    session: SessionResponseState,
    publicRequest: SessionBoundRequest,
    response: OpenWranglerResponse,
    requestRuntimeRevision: number,
    previousFilterModel: FilterModel,
    options: BridgeRequestOptions | undefined,
    callbacks: SessionResponseCallbacks
  ): Promise<OpenWranglerResponse> {
    if (publicRequest.kind === "inspectStep" && response.kind === "stepInspection") {
      const expectedIndex = session.metadata.steps.findIndex((step) => step.id === publicRequest.stepId);
      if (expectedIndex < 0 || response.stepIndex !== expectedIndex) {
        return protocolError(
          "invalid_runtime_response",
          `Ignored an invalid inspectStep response: runtime reported step index ${response.stepIndex} instead of ${expectedIndex}.`,
          true,
          session.publicId
        );
      }
      if (session.latestStepInspectionKey !== stepInspectionKey(publicRequest)) {
        return protocolError(
          "stale_response",
          "Ignored an applied-step inspection superseded by a newer selection.",
          true,
          session.publicId
        );
      }
      const inspection = { ...response, revision: session.publicRevision };
      session.stepInspection = inspection;
      callbacks.publishInspection();
      return inspection;
    }

    if (response.kind === "page" || response.kind === "stepPreview" || response.kind === "planUpdated") {
      return this.commitGridResponse(
        session,
        publicRequest,
        response,
        requestRuntimeRevision,
        previousFilterModel,
        options,
        callbacks
      );
    }
    if (
      response.kind === "summary" ||
      response.kind === "columnValues" ||
      response.kind === "columnPairAnalysis" ||
      response.kind === "dataHealth" ||
      response.kind === "cellsFound"
    ) {
      if (response.revision < requestRuntimeRevision || !isCurrentLogicalView(session, options)) {
        return protocolError(
          "stale_response",
          "Ignored a stale or superseded view query response.",
          true,
          session.publicId,
          requestViewId(publicRequest)
        );
      }
      return { ...response, revision: session.publicRevision };
    }
    if (response.kind === "lookupFileDescribed") {
      if (response.revision < requestRuntimeRevision) {
        return protocolError("stale_response", "Ignored a stale lookup-file description.", true, session.publicId);
      }
      return { ...response, revision: session.publicRevision };
    }
    if (response.kind === "dataExported") {
      if (response.revision < requestRuntimeRevision) {
        return protocolError(
          "stale_response",
          "Ignored a stale export response.",
          true,
          session.publicId,
          requestViewId(publicRequest)
        );
      }
      return { ...response, revision: session.publicRevision };
    }
    if (response.kind === "runnableScript") {
      if (response.revision < requestRuntimeRevision) {
        return protocolError(
          "stale_response",
          "Ignored a stale runnable-script response.",
          true,
          session.publicId,
          requestViewId(publicRequest)
        );
      }
      return { ...response, revision: session.publicRevision };
    }
    if (response.kind === "datasetStats") {
      if (response.revision < requestRuntimeRevision || !isCurrentLogicalView(session, options)) {
        return protocolError(
          "stale_response",
          "Ignored stale or superseded dataset statistics.",
          true,
          session.publicId,
          requestViewId(publicRequest)
        );
      }
      if (
        publicRequest.kind === "getDatasetStats" &&
        options?.viewContextId !== undefined &&
        options.viewContextId === session.activeViewContextId
      ) {
        session.metadata = { ...session.metadata, stats: response.stats };
        callbacks.activate();
      }
      return { ...response, revision: session.publicRevision };
    }
    if (response.kind === "error" && response.sessionId) {
      if (
        publicRequest.kind === "redoStep" &&
        response.code === "redo_unavailable" &&
        response.sessionId === session.runtimeId &&
        response.viewRequestId === publicRequest.viewRequestId &&
        publicRequest.revision === session.publicRevision
      ) {
        session.metadata = { ...session.metadata, canRedo: false };
      }
      return { ...response, sessionId: session.publicId };
    }
    return response;
  }

  private async commitGridResponse(
    session: SessionResponseState,
    publicRequest: SessionBoundRequest,
    response: Extract<OpenWranglerResponse, { kind: "page" | "stepPreview" | "planUpdated" }>,
    requestRuntimeRevision: number,
    previousFilterModel: FilterModel,
    options: BridgeRequestOptions | undefined,
    callbacks: SessionResponseCallbacks
  ): Promise<OpenWranglerResponse> {
    const pageRequest = response.kind === "page" && publicRequest.kind === "getPage" ? publicRequest : undefined;
    if (response.kind === "page" && (!pageRequest || response.viewRequestId !== pageRequest.viewRequestId)) {
      return protocolError(
        "stale_response",
        "Ignored a page response correlated to a different request.",
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    }
    if (pageRequest && options?.ephemeralPage === true) {
      if (!isCurrentLogicalView(session, options) || response.revision !== requestRuntimeRevision) {
        return protocolError(
          "stale_response",
          "Ignored a clipboard page from a stale or superseded logical view.",
          true,
          session.publicId,
          pageRequest.viewRequestId
        );
      }
      return {
        ...response,
        revision: session.publicRevision,
        metadata: publicMetadata(
          response.metadata,
          session.publicId,
          session.publicRevision,
          session.openRequest.source
        )
      };
    }
    if (pageRequest && !isCurrentPageRequest(session, pageRequest, options)) {
      return protocolError(
        "stale_response",
        "Ignored a page from a superseded logical view.",
        true,
        session.publicId,
        pageRequest.viewRequestId
      );
    }
    if (response.revision < requestRuntimeRevision) {
      return protocolError(
        "stale_response",
        "Ignored a stale grid response.",
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    }
    const filterChanged = !sameFilterModel(previousFilterModel, response.metadata.filterModel);
    const revisionChanged = response.revision !== requestRuntimeRevision;
    const planChanged = response.kind === "stepPreview" || response.kind === "planUpdated";
    const shapeChanged =
      !isDeepStrictEqual(session.metadata.shape, response.metadata.shape) ||
      !isDeepStrictEqual(session.metadata.filteredShape, response.metadata.filteredShape);
    const stateChanged = filterChanged || revisionChanged || planChanged || shapeChanged;
    const nextViewState = () =>
      reconcileViewingState(
        {
          ...gridState(session.viewState),
          filterModel: response.metadata.filterModel,
          ...(filterChanged && response.kind === "page"
            ? {
                viewport: {
                  firstVisibleRow: response.page.offset,
                  scrollLeft: session.viewState.viewport.scrollLeft
                }
              }
            : {})
        },
        response.metadata
      );
    const viewContextChanged = Boolean(
      pageRequest && session.activeViewContextId !== undefined && options?.viewContextId !== session.activeViewContextId
    );
    const draftPresentation: SessionPresentation["draft"] | undefined =
      response.kind === "stepPreview"
        ? {
            diff: response.diff,
            ...(response.remainingMissingCells === undefined
              ? {}
              : { remainingMissingCells: response.remainingMissingCells }),
            warnings: [...(response.warnings ?? [])],
            beforeSchema:
              response.metadata.draftReplacesStepId === undefined
                ? session.metadata.schema
                : (response.metadata.latestStepInputSchema ?? session.metadata.schema)
          }
        : undefined;
    const currentViewChangeEpoch = session.viewChangeEpoch ?? 0;
    const nextDraftBaseView =
      response.kind === "stepPreview"
        ? { filterModel: previousFilterModel, schema: session.metadata.schema, viewChangeEpoch: currentViewChangeEpoch }
        : response.kind === "planUpdated"
          ? undefined
          : session.draftBaseView;
    const nextViewChangeEpoch = currentViewChangeEpoch + (pageRequest && filterChanged ? 1 : 0);
    const commitState = (viewState: SessionResponseState["viewState"]): void => {
      if (pageRequest) {
        session.committedPage = { viewRequestId: pageRequest.viewRequestId, page: response.page };
        session.activeViewContextId = options?.viewContextId;
      } else if (planChanged) {
        session.committedPage = undefined;
        session.activeViewContextId = undefined;
        session.latestRequestedViewContextId = undefined;
        session.latestRequestedPageRequestId = undefined;
      }
      session.publicRevision += response.revision - requestRuntimeRevision;
      session.runtimeRevision = response.revision;
      if (stateChanged) {
        session.metadata = response.metadata;
        session.viewState = viewState;
      }
      session.viewChangeEpoch = nextViewChangeEpoch;
      if (viewContextChanged) session.metadata = withoutDatasetStats(session.metadata);
      if (response.kind === "stepPreview" || response.kind === "planUpdated") {
        session.code = response.code;
        session.draftPresentation = draftPresentation;
        session.draftBaseView = nextDraftBaseView;
      }
    };
    const resolvedViewState = nextViewState();
    commitState(resolvedViewState);
    if (stateChanged || viewContextChanged) callbacks.activate();
    if (stateChanged) {
      void this.persistence.save(
        session.openRequest.source,
        persistedSessionState(session.metadata, gridState(resolvedViewState), session.draftBaseView?.filterModel)
      );
    }
    return {
      ...response,
      revision: session.publicRevision,
      metadata: publicMetadata(session.metadata, session.publicId, session.publicRevision, session.openRequest.source)
    };
  }
}

export function isCurrentPageRequest(
  session: SessionResponseState,
  request: Extract<SessionBoundRequest, { kind: "getPage" }>,
  options?: BridgeRequestOptions
): boolean {
  return (
    request.viewRequestId === session.latestRequestedPageRequestId &&
    (options?.viewContextId === undefined || options.viewContextId === session.latestRequestedViewContextId)
  );
}

export function isCurrentLogicalView(session: SessionResponseState, options?: BridgeRequestOptions): boolean {
  return (
    options?.viewContextId === undefined ||
    (options.viewContextId === session.activeViewContextId &&
      options.viewContextId === session.latestRequestedViewContextId)
  );
}

export function publicMetadata(
  metadata: SessionMetadata,
  publicId: string,
  publicRevision: number,
  immutableSource: SessionSource
): SessionMetadata {
  return {
    ...metadata,
    source: immutableSource,
    sessionId: publicId,
    revision: publicRevision
  };
}

export function stepInspectionKey(request: Extract<SessionBoundRequest, { kind: "inspectStep" }>): string {
  return `${request.revision}:${request.stepId}:${request.offset}:${request.limit}:${request.columnOffset}:${request.columnLimit}`;
}

export function protocolError(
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

function sameFilterModel(left: FilterModel, right: FilterModel): boolean {
  return isDeepStrictEqual(normalizeFilterModel(left), normalizeFilterModel(right));
}

function normalizeFilterModel(model: FilterModel): unknown {
  return {
    logic: model.logic ?? "and",
    filters: model.filters.map((filter) => ({ ...filter, logic: filter.logic ?? "and" })),
    sort: model.sort
  };
}

function withoutDatasetStats(metadata: SessionMetadata): SessionMetadata {
  const { stats: _stats, ...withoutStats } = metadata;
  return withoutStats;
}
