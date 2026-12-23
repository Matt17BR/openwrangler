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
import { persistedSessionState, type PersistedSessionState } from "./sessionPersistence";
import {
  SessionPersistenceStore,
  type SessionPersistenceCommitResult,
  type SessionPersistenceStageResult,
  type SessionPersistenceTransaction
} from "./sessionPersistenceStore";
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
  activate(registerRollback?: (rollback: () => boolean | void) => void): void;
  publishInspection(): void;
}

export class SessionResponseCommitter {
  private readonly stagedMutations = new WeakMap<SessionResponseState, SessionPersistenceTransaction>();

  constructor(private readonly persistence: SessionPersistenceStore) {}

  retainSession(session: SessionResponseState): void {
    this.persistence.retainOwner(
      session.publicId,
      session.openRequest.source,
      session.metadata.backend,
      session.metadata.rLibrary
    );
  }

  releaseSession(sessionId: string): void {
    void this.persistence.releaseOwner(sessionId);
  }

  async persistSession(
    session: SessionResponseState,
    isCurrent: () => boolean
  ): Promise<SessionPersistenceCommitResult> {
    this.retainSession(session);
    const { openRequest, runtimeId, delegate } = session;
    const source = openRequest.source;
    const backend = session.metadata.backend;
    const rLibrary = session.metadata.rLibrary;
    return this.persistence.save(
      source,
      backend,
      () => {
        if (
          !isCurrent() ||
          session.openRequest !== openRequest ||
          session.openRequest.source !== source ||
          session.runtimeId !== runtimeId ||
          session.delegate !== delegate ||
          session.metadata.backend !== backend ||
          session.metadata.rLibrary !== rLibrary
        )
          return undefined;
        return persistedSessionState(
          session.metadata,
          gridState(session.viewState),
          session.draftBaseView?.filterModel
        );
      },
      rLibrary
    );
  }

  async stageMutation(session: SessionResponseState): Promise<SessionPersistenceStageResult> {
    if (this.stagedMutations.has(session)) throw new Error("A session persistence mutation is already staged.");
    this.retainSession(session);
    const state = persistedSessionState(
      session.metadata,
      gridState(session.viewState),
      session.draftBaseView?.filterModel
    );
    const result = await this.persistence.stageCurrent(session.openRequest.source, state);
    if (result.kind === "staged") this.stagedMutations.set(session, result.transaction);
    return result;
  }

  async restoreStagedMutation(session: SessionResponseState): Promise<SessionPersistenceCommitResult | undefined> {
    const transaction = this.stagedMutations.get(session);
    if (!transaction) return undefined;
    this.stagedMutations.delete(session);
    return this.persistence.restoreStagedCurrent(transaction);
  }

  async commitRuntimeReplacement(
    session: RuntimeSessionState,
    source: SessionSource,
    isCurrent: () => boolean,
    commit: () => () => void
  ): Promise<SessionPersistenceCommitResult> {
    const state = persistedSessionState(
      session.metadata,
      gridState(session.viewState),
      session.draftBaseView?.filterModel
    );
    const result = await this.persistence.commitRuntimeReplacement(source, state, isCurrent, commit);
    if (result.kind === "committed")
      this.persistence.retainOwner(session.publicId, source, state.backend, state.rLibrary);
    return result;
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
    if (stateChanged) {
      const state = () =>
        persistedSessionState(response.metadata, gridState(nextViewState()), nextDraftBaseView?.filterModel);
      let published: SessionPublication | undefined;
      const commitPublication = (prepared: PersistedSessionState): (() => boolean) => {
        const previous = sessionPublication(session);
        let rollbackActivation: (() => boolean | void) | undefined;
        try {
          commitState(prepared.view);
          callbacks.activate((rollback) => {
            rollbackActivation = rollback;
          });
          published = sessionPublication(session);
        } catch (error) {
          restoreSessionPublication(session, previous);
          if (rollbackActivation) {
            try {
              rollbackActivation();
            } catch (rollbackError) {
              throw new AggregateError(
                [error, rollbackError],
                "Grid publication and its coordinator rollback both failed."
              );
            }
          }
          throw error;
        }
        return () => {
          if (!published || !sameSessionPublication(session, published)) return false;
          restoreSessionPublication(session, previous);
          if (rollbackActivation) return rollbackActivation() !== false;
          return true;
        };
      };
      const isCurrent = pageRequest
        ? () => isCurrentPageRequest(session, pageRequest, options)
        : () =>
            published ? sameSessionPublication(session, published) : publicRequest.revision === session.publicRevision;
      const staged = planChanged ? this.stagedMutations.get(session) : undefined;
      let persistenceResult: SessionPersistenceCommitResult;
      try {
        if (staged) {
          try {
            persistenceResult = await this.persistence.commitStagedCurrent(staged, state, isCurrent, commitPublication);
          } finally {
            this.stagedMutations.delete(session);
          }
        } else {
          persistenceResult = await this.persistence.commitCurrent(
            session.openRequest.source,
            state,
            isCurrent,
            commitPublication
          );
        }
      } catch (error) {
        if (planChanged) session.recoveryRequired = true;
        throw error;
      }
      if (persistenceResult.kind === "unavailable") {
        if (planChanged && persistenceResult.liveState === "unchanged") session.recoveryRequired = true;
        return persistenceUnavailableError(session.publicId, pageRequest?.viewRequestId, persistenceResult.liveState);
      }
      if (persistenceResult.kind === "stale") {
        if (planChanged) session.recoveryRequired = true;
        return protocolError(
          "stale_response",
          pageRequest
            ? "Ignored a page superseded while its viewing state was being saved."
            : "Ignored a mutation superseded while its session state was being saved.",
          true,
          session.publicId,
          pageRequest?.viewRequestId
        );
      }
    } else {
      commitState(nextViewState());
      if (stateChanged || viewContextChanged) callbacks.activate();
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

export function persistenceUnavailableError(
  sessionId: string,
  viewRequestId?: string,
  liveState: "committed" | "unchanged" = "unchanged"
): ErrorResponse {
  const message =
    liveState === "committed"
      ? "The page is active, but Open Wrangler could not save its workspace recovery state. Retry after workspace storage is available."
      : "Open Wrangler could not save workspace recovery state, so the active session was left unchanged. Retry after workspace storage is available.";
  return protocolError("persistence_unavailable", message, true, sessionId, viewRequestId);
}

export function persistenceReadUnavailableError(): ErrorResponse {
  return protocolError(
    "persistence_unavailable",
    "Open Wrangler could not read workspace recovery state, so the dataframe was not opened. Retry after workspace storage is available.",
    true
  );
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

interface SessionPublication {
  readonly publicRevision: number;
  readonly runtimeRevision: number;
  readonly activeViewContextId: string | undefined;
  readonly latestRequestedViewContextId: string | undefined;
  readonly latestRequestedPageRequestId: string | undefined;
  readonly committedPage: SessionResponseState["committedPage"];
  readonly metadata: SessionResponseState["metadata"];
  readonly viewState: SessionResponseState["viewState"];
  readonly viewChangeEpoch: number | undefined;
  readonly code: string;
  readonly draftPresentation: SessionResponseState["draftPresentation"];
  readonly draftBaseView: SessionResponseState["draftBaseView"];
  readonly recoveryRequired: boolean | undefined;
}

function sessionPublication(session: SessionResponseState): SessionPublication {
  return {
    publicRevision: session.publicRevision,
    runtimeRevision: session.runtimeRevision,
    activeViewContextId: session.activeViewContextId,
    latestRequestedViewContextId: session.latestRequestedViewContextId,
    latestRequestedPageRequestId: session.latestRequestedPageRequestId,
    committedPage: session.committedPage,
    metadata: session.metadata,
    viewState: session.viewState,
    viewChangeEpoch: session.viewChangeEpoch,
    code: session.code,
    draftPresentation: session.draftPresentation,
    draftBaseView: session.draftBaseView,
    recoveryRequired: session.recoveryRequired
  };
}

function sameSessionPublication(session: SessionResponseState, publication: SessionPublication): boolean {
  return (
    session.publicRevision === publication.publicRevision &&
    session.runtimeRevision === publication.runtimeRevision &&
    session.activeViewContextId === publication.activeViewContextId &&
    session.latestRequestedViewContextId === publication.latestRequestedViewContextId &&
    session.latestRequestedPageRequestId === publication.latestRequestedPageRequestId &&
    session.committedPage === publication.committedPage &&
    session.metadata === publication.metadata &&
    session.viewState === publication.viewState &&
    session.viewChangeEpoch === publication.viewChangeEpoch &&
    session.code === publication.code &&
    session.draftPresentation === publication.draftPresentation &&
    session.draftBaseView === publication.draftBaseView &&
    session.recoveryRequired === publication.recoveryRequired
  );
}

function restoreSessionPublication(session: SessionResponseState, publication: SessionPublication): void {
  session.publicRevision = publication.publicRevision;
  session.runtimeRevision = publication.runtimeRevision;
  session.activeViewContextId = publication.activeViewContextId;
  session.latestRequestedViewContextId = publication.latestRequestedViewContextId;
  session.latestRequestedPageRequestId = publication.latestRequestedPageRequestId;
  session.committedPage = publication.committedPage;
  session.metadata = publication.metadata;
  session.viewState = publication.viewState;
  session.viewChangeEpoch = publication.viewChangeEpoch;
  session.code = publication.code;
  session.draftPresentation = publication.draftPresentation;
  session.draftBaseView = publication.draftBaseView;
  session.recoveryRequired = publication.recoveryRequired;
}
