import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ColumnSchema,
  DataBackend,
  OpenSessionRequest,
  OpenWranglerResponse,
  PageResponse,
  SessionMetadata,
  SessionMode,
  RLibrary,
  SessionOpenedResponse,
  SessionSource,
  TransformStep
} from "../shared/protocol";
import { reconcileViewFilterModel } from "../shared/filterModel";
import type { PersistedViewingState } from "../shared/viewState";
import { isOpenWranglerRequest } from "../shared/protocolValidation";
import { supportsOperation } from "../shared/operations";
import type { RecipePlan } from "../shared/recipes";
import { translatePlanColumns } from "../shared/transformStepReferences";
import type { BridgeRequestOptions, FilePlanColumnMappingChooser, OpenWranglerBridge } from "./dataBridge";
import { FilePlanMappingDeclined, initialFilePlanSteps } from "./sessionFilePlan";
import {
  persistedSessionState,
  type DecodedPersistedSessionState,
  type PersistedCleaningState
} from "./sessionPersistence";
import { sessionOpenedResponseMismatch } from "./sessionResponseValidation";
import {
  persistenceUnavailableError,
  protocolError,
  publicMetadata,
  SessionResponseCommitter,
  type SessionResponseState
} from "./sessionResponseCommitter";
import { SessionRuntimeCleanup, runtimeCleanupOptions, type RuntimeCleanupRole } from "./sessionRuntimeCleanup";
import { recoveryFollowupOptions } from "./sessionRuntimeRequestExecutor";
import { captureSessionSourceFiles } from "./sessionOrigin";
import { isFileDataBackend } from "./pythonEnvironmentModel";
import { confirmSessionSourceProtection } from "./files/safeFileExport";
import {
  gridState,
  initialViewingState,
  RuntimeStateRestoreError,
  SessionRuntimeStateRestorer,
  type RuntimeSessionState
} from "./sessionRuntimeStateRestorer";

class ReconfigurationCancelledError extends Error {}
class ReconfigurationSupersededError extends Error {}

export interface RuntimeReconfigurationSession extends SessionResponseState {
  backendPreference?: DataBackend;
  closing: boolean;
  recoveryRequired: boolean;
  copiedPlanPending?: boolean;
  copiedPlanOverwrite?: boolean;
}

/** The runtime that replaces a session's engine or import options and the work it replays. */
export interface RuntimeReplacementTarget {
  readonly delegate: OpenWranglerBridge;
  /** Set exactly when the target engine is R. */
  readonly rLibrary: RLibrary | undefined;
  /** The current plan, only its first applied steps, or the work saved for the target. */
  readonly plan: "current" | { readonly steps: number } | DecodedPersistedSessionState;
}

/** A saved recipe replayed on the active file session as a read-only preview. */
export interface RuntimeRecipePreviewTarget {
  readonly delegate: OpenWranglerBridge;
  readonly backend: Extract<DataBackend, "pandas" | "polars" | "duckdb" | "r">;
  readonly rLibrary?: RLibrary;
  readonly recipe: RecipePlan;
  readonly chooseColumnMapping: FilePlanColumnMappingChooser;
  readonly matchRawType: boolean;
  readonly backendPreference?: DataBackend;
}

export interface RuntimeReconfigurationHooks {
  isCoordinatorAvailable(): boolean;
  isCurrent(): boolean;
  originMismatch(request: OpenSessionRequest): string | undefined;
  recoverConfirmedRuntime(): Promise<boolean>;
  invalidateStepInspection(): void;
}

export class SessionRuntimeReconfigurer {
  constructor(
    private readonly runtimeCleanup: SessionRuntimeCleanup,
    private readonly runtimeStateRestorer: SessionRuntimeStateRestorer,
    private readonly responseCommitter: SessionResponseCommitter
  ) {}

  private async openCandidateSession(params: {
    session: RuntimeReconfigurationSession;
    candidateSessionId: string;
    candidateRequest: OpenSessionRequest;
    delegate: OpenWranglerBridge;
    requestOptions: BridgeRequestOptions | undefined;
    cleanupLabel: RuntimeCleanupRole;
    failureCode: string;
    failureMessage: (detail: string) => string;
    supersededBeforeOpenMessage?: string;
    errorCorrelationMessage?: (returnedSessionId: string) => string;
    invalidKindMessage: (kind: string) => string;
    mismatchMessage: (mismatch: string) => string;
    captureFileProtection?: boolean;
    hooks: RuntimeReconfigurationHooks;
    onTransportFailure?: () => Promise<void>;
  }): Promise<
    | { ok: false; response: OpenWranglerResponse }
    | {
        ok: true;
        candidate: RuntimeSessionState;
        response: SessionOpenedResponse;
        cleanupCandidate: () => Promise<void>;
        markCommitted: () => void;
        unmarkCommitted: () => void;
      }
  > {
    const {
      session,
      candidateSessionId,
      candidateRequest,
      delegate,
      requestOptions,
      cleanupLabel,
      failureCode,
      failureMessage,
      supersededBeforeOpenMessage,
      errorCorrelationMessage,
      invalidKindMessage,
      mismatchMessage,
      captureFileProtection,
      hooks,
      onTransportFailure
    } = params;
    let candidate: RuntimeSessionState | undefined;
    let candidateCleanupAttempted = false;
    const cleanupCandidate = async (): Promise<void> => {
      if (candidateCleanupAttempted) return;
      candidateCleanupAttempted = true;
      await this.runtimeCleanup.close(
        candidate ?? candidateShell(session, candidateSessionId, delegate),
        cleanupLabel,
        runtimeCleanupOptions(),
        true
      );
    };

    let candidateSourceProtection = session.sourceProtection;
    let response: OpenWranglerResponse;
    try {
      if (captureFileProtection && candidateRequest.source.kind === "file") {
        candidateSourceProtection = await captureSessionSourceFiles(candidateRequest.source);
      }
      if (captureFileProtection && !hooks.isCurrent()) throw new ReconfigurationSupersededError();
      response = await delegate.request(candidateRequest, requestOptions);
    } catch (error) {
      await cleanupCandidate();
      if (onTransportFailure) await onTransportFailure();
      if (error instanceof ReconfigurationSupersededError && supersededBeforeOpenMessage) {
        return {
          ok: false,
          response: protocolError(
            hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
            supersededBeforeOpenMessage,
            false,
            session.publicId
          )
        };
      }
      return {
        ok: false,
        response: protocolError(
          failureCode,
          failureMessage(error instanceof Error ? error.message : String(error)),
          true,
          session.publicId
        )
      };
    }

    if (response.kind === "error") {
      await cleanupCandidate();
      if (errorCorrelationMessage && response.sessionId && response.sessionId !== candidateSessionId) {
        return {
          ok: false,
          response: protocolError(
            "invalid_runtime_response",
            errorCorrelationMessage(response.sessionId),
            true,
            session.publicId
          )
        };
      }
      return {
        ok: false,
        response: response.sessionId ? { ...response, sessionId: session.publicId } : response
      };
    }
    if (response.kind === "cancelled") {
      await cleanupCandidate();
      return { ok: false, response };
    }
    if (response.kind !== "sessionOpened") {
      await cleanupCandidate();
      return {
        ok: false,
        response: protocolError("invalid_runtime_response", invalidKindMessage(response.kind), true, session.publicId)
      };
    }

    candidate = runtimeCandidate(session, candidateSessionId, response.metadata, delegate);
    if (captureFileProtection) candidate.sourceProtection = candidateSourceProtection;
    const openedMismatch = sessionOpenedResponseMismatch(candidateRequest, response, true);
    if (openedMismatch) {
      await cleanupCandidate();
      return {
        ok: false,
        response: protocolError("invalid_runtime_response", mismatchMessage(openedMismatch), true, session.publicId)
      };
    }
    const openedCandidate = candidate;
    return {
      ok: true,
      candidate: openedCandidate,
      response,
      cleanupCandidate,
      markCommitted: () => {
        candidateCleanupAttempted = true;
        candidate = undefined;
      },
      unmarkCommitted: () => {
        candidate = openedCandidate;
        candidateCleanupAttempted = false;
      }
    };
  }

  private async commitCandidateReplacement(params: {
    session: RuntimeReconfigurationSession;
    previous: RuntimeReplacementSnapshot;
    candidate: RuntimeSessionState;
    candidateRequest: OpenSessionRequest;
    publicRevision: number;
    options: BridgeRequestOptions | undefined;
    hooks: RuntimeReconfigurationHooks;
    staleMessage: string;
    staleCancelledResponse: () => OpenWranglerResponse;
    applyAfterPublish?: () => void;
    cleanupCandidate: () => Promise<void>;
    markCommitted: () => void;
    unmarkCommitted: () => void;
  }): Promise<OpenWranglerResponse | undefined> {
    const {
      session,
      previous,
      candidate,
      candidateRequest,
      publicRevision,
      options,
      hooks,
      staleMessage,
      staleCancelledResponse,
      applyAfterPublish,
      cleanupCandidate,
      markCommitted,
      unmarkCommitted
    } = params;
    const persistenceResult = await this.responseCommitter.commitRuntimeReplacement(
      candidate,
      candidateRequest.source,
      () =>
        !options?.cancellation?.isCancellationRequested &&
        hooks.isCurrent() &&
        hooks.originMismatch(candidateRequest) === undefined,
      () => {
        publishCandidate(session, candidate, candidateRequest, publicRevision);
        applyAfterPublish?.();
        markCommitted();
        return () => {
          if (!canRollbackReplacement(session, candidate, publicRevision, hooks)) return false;
          restoreReplacement(session, previous);
          unmarkCommitted();
          return true;
        };
      }
    );
    if (persistenceResult.kind === "unavailable") {
      if (persistenceResult.liveState === "committed") this.runtimeCleanup.track(previous.runtime, "retired runtime");
      else await cleanupCandidate();
      return persistenceUnavailableError(session.publicId, undefined, persistenceResult.liveState);
    }
    if (persistenceResult.kind === "stale") {
      const response = options?.cancellation?.isCancellationRequested
        ? staleCancelledResponse()
        : protocolError(
            hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
            staleMessage,
            false,
            session.publicId
          );
      await cleanupCandidate();
      return response;
    }
    hooks.invalidateStepInspection();
    this.runtimeCleanup.track(previous.runtime, "retired runtime");
    return undefined;
  }

  async reopenLiveSessionInMode(
    session: RuntimeReconfigurationSession,
    mode: SessionMode,
    viewState: RuntimeReconfigurationSession["viewState"],
    options: BridgeRequestOptions | undefined,
    hooks: RuntimeReconfigurationHooks
  ): Promise<OpenWranglerResponse> {
    const displayMode = modeName(mode);
    if (!hooks.isCurrent()) {
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        `The live session closed before ${displayMode} mode could open.`,
        false,
        session.publicId
      );
    }
    if (mode === "viewing" && (session.metadata.steps.length > 0 || session.metadata.draftStep)) {
      return protocolError(
        "viewing_mode_unavailable",
        "Discard the draft and undo every applied step before switching to Viewing mode.",
        true,
        session.publicId
      );
    }
    const originMismatch = hooks.originMismatch(session.openRequest);
    if (originMismatch) return protocolError("invalid_source_origin", originMismatch, true, session.publicId);

    const previous = replacementSnapshot(session);
    const candidateSessionId = randomUUID();
    const candidateRequest: OpenSessionRequest = {
      ...session.openRequest,
      backend: session.metadata.backend,
      mode,
      requestedSessionId: candidateSessionId
    };
    const opened = await this.openCandidateSession({
      session,
      candidateSessionId,
      candidateRequest,
      delegate: session.delegate,
      requestOptions: { ...options, requiredKernelSessionId: previous.runtime.runtimeId },
      cleanupLabel: `${mode} candidate`,
      failureCode: `${mode}_mode_open_failed`,
      failureMessage: (detail) => `Open Wrangler could not confirm the ${displayMode} session: ${detail}`,
      errorCorrelationMessage: (returnedId) =>
        `Ignored an error for ${displayMode} mode correlated to runtime session ${returnedId} instead of ${candidateSessionId}.`,
      invalidKindMessage: (kind) => `The runtime returned ${kind} while opening ${displayMode} mode.`,
      mismatchMessage: (mismatch) => `Ignored an invalid ${displayMode} openSession response: ${mismatch}`,
      hooks
    });
    if (!opened.ok) return opened.response;
    const { candidate, cleanupCandidate, markCommitted, unmarkCommitted } = opened;

    const assertCandidateCurrent = (): void => {
      if (!hooks.isCurrent() || hooks.originMismatch(candidateRequest)) throw new ReconfigurationSupersededError();
    };
    let page: PageResponse;
    try {
      assertCandidateCurrent();
      page = await this.runtimeStateRestorer.restoreOneViewingState(
        candidate,
        viewState,
        candidateRequest.pageSize,
        candidateRequest.columnOffset,
        candidateRequest.columnLimit,
        "saved",
        recoveryFollowupOptions(options),
        assertCandidateCurrent
      );
      assertCandidateCurrent();
    } catch (error) {
      await cleanupCandidate();
      return protocolError(
        error instanceof ReconfigurationSupersededError ? "invalid_source_origin" : `${mode}_mode_view_restore_failed`,
        error instanceof ReconfigurationSupersededError
          ? `The live dataframe source changed while ${displayMode} mode was opening.`
          : `Open Wrangler could not restore the current view in ${displayMode} mode: ${
              error instanceof Error ? error.message : String(error)
            }`,
        true,
        session.publicId
      );
    }
    const publicRevision = session.publicRevision + 1;
    const commitFailure = await this.commitCandidateReplacement({
      session,
      previous,
      candidate,
      candidateRequest,
      publicRevision,
      options,
      hooks,
      staleMessage: `The session changed before ${displayMode} mode could be persisted and published.`,
      staleCancelledResponse: () => ({ kind: "cancelled", targetRequestId: `${mode}-mode:${session.publicId}` }),
      applyAfterPublish: () => {
        session.draftPresentation = undefined;
        session.draftBaseView = undefined;
      },
      cleanupCandidate,
      markCommitted,
      unmarkCommitted
    });
    if (commitFailure) return commitFailure;
    return publicOpenedResponse(
      { kind: "sessionOpened", metadata: session.metadata, page: page.page, summaries: [] },
      session.publicId,
      publicRevision,
      session.openRequest.source
    );
  }

  async rewriteCleaningPlan(
    session: RuntimeReconfigurationSession,
    steps: readonly TransformStep[],
    view: PersistedViewingState,
    viewSchema: readonly ColumnSchema[],
    pageWindow: { offset: number; limit: number; columnOffset: number; columnLimit: number },
    options: BridgeRequestOptions | undefined,
    hooks: RuntimeReconfigurationHooks
  ): Promise<OpenWranglerResponse> {
    if (!hooks.isCurrent()) {
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its cleaning plan could be changed.",
        false,
        session.publicId
      );
    }
    const originMismatch = hooks.originMismatch(session.openRequest);
    if (originMismatch) return protocolError("invalid_source_origin", originMismatch, true, session.publicId);

    const previous = replacementSnapshot(session);
    const candidateSessionId = randomUUID();
    const candidateRequest: OpenSessionRequest = {
      ...session.openRequest,
      backend: session.metadata.backend,
      mode: session.metadata.mode,
      requestedSessionId: candidateSessionId,
      cloneFrom: { sessionId: previous.runtime.runtimeId, revision: previous.runtime.runtimeRevision }
    };
    const candidateOptions: BridgeRequestOptions = {
      ...options,
      ...(session.openRequest.source.kind === "file" ? {} : { requiredKernelSessionId: previous.runtime.runtimeId })
    };
    const opened = await this.openCandidateSession({
      session,
      candidateSessionId,
      candidateRequest,
      delegate: session.delegate,
      requestOptions: candidateOptions,
      cleanupLabel: "plan rewrite candidate",
      failureCode: "plan_rewrite_open_failed",
      failureMessage: (detail) => `Open Wrangler could not open the private plan candidate: ${detail}`,
      invalidKindMessage: (kind) => `The runtime returned ${kind} while opening the private plan candidate.`,
      mismatchMessage: (mismatch) => `Ignored an invalid plan-candidate openSession response: ${mismatch}`,
      hooks
    });
    if (!opened.ok) return opened.response;
    const { candidate, response, cleanupCandidate, markCommitted, unmarkCommitted } = opened;
    if (candidateRequest.source.kind === "file" && isFileDataBackend(response.metadata.backend)) {
      candidate.sourceSchema = structuredClone(previous.runtime.sourceSchema);
    }
    const openedIdentity = {
      backend: candidate.metadata.backend,
      rLibrary: candidate.metadata.rLibrary,
      mode: candidate.metadata.mode,
      source: candidate.metadata.source
    };

    const assertCandidateCurrent = (): void => {
      if (options?.cancellation?.isCancellationRequested) throw new ReconfigurationCancelledError();
      if (!hooks.isCurrent() || hooks.originMismatch(candidateRequest)) throw new ReconfigurationSupersededError();
    };
    const assertCandidatePlan = (): void => {
      if (
        candidate.metadata.backend !== openedIdentity.backend ||
        candidate.metadata.rLibrary !== openedIdentity.rLibrary ||
        candidate.metadata.mode !== openedIdentity.mode ||
        !isDeepStrictEqual(candidate.metadata.source, openedIdentity.source) ||
        candidate.metadata.draftStep !== undefined ||
        !isDeepStrictEqual(candidate.metadata.steps, steps) ||
        (steps.length > 0 && candidate.code.trim().length === 0)
      ) {
        throw new RuntimeStateRestoreError(
          "Open Wrangler could not validate the rebuilt cleaning plan and generated code."
        );
      }
    };
    let page: PageResponse;
    try {
      await this.runtimeStateRestorer.restoreCleaningState(
        candidate,
        { steps: [...steps] },
        pageWindow.columnOffset,
        pageWindow.columnLimit,
        candidateOptions,
        assertCandidateCurrent
      );
      assertCandidateCurrent();
      assertCandidatePlan();
      page = await this.runtimeStateRestorer.restoreOneViewingState(
        candidate,
        {
          ...view,
          filterModel: reconcileViewFilterModel(
            view.filterModel,
            viewSchema,
            candidate.metadata.schema,
            candidate.metadata.backend === "r" ? "id" : "name"
          )
        },
        pageWindow.limit,
        pageWindow.columnOffset,
        pageWindow.columnLimit,
        "saved",
        candidateOptions,
        assertCandidateCurrent
      );
      assertCandidateCurrent();
      assertCandidatePlan();
    } catch (error) {
      await cleanupCandidate();
      if (error instanceof ReconfigurationCancelledError || options?.cancellation?.isCancellationRequested) {
        return { kind: "cancelled", targetRequestId: `rewrite-plan:${session.publicId}` };
      }
      return protocolError(
        error instanceof ReconfigurationSupersededError ? "invalid_source_origin" : "plan_rewrite_failed",
        error instanceof ReconfigurationSupersededError
          ? "The dataframe source changed while its cleaning plan was being rebuilt."
          : `Open Wrangler could not replay the selected step and every later step: ${
              error instanceof Error ? error.message : String(error)
            }. The confirmed session was left unchanged.`,
        true,
        session.publicId
      );
    }
    if (!hooks.isCurrent()) {
      await cleanupCandidate();
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its rebuilt cleaning plan could be published.",
        false,
        session.publicId
      );
    }
    if (page.page.totalRows === null) {
      await cleanupCandidate();
      return protocolError(
        "invalid_runtime_response",
        "The editing runtime returned a page without an exact row count.",
        true,
        session.publicId
      );
    }
    const publicRevision = session.publicRevision + 1;
    const commitFailure = await this.commitCandidateReplacement({
      session,
      previous,
      candidate,
      candidateRequest,
      publicRevision,
      options,
      hooks,
      staleMessage: "The session changed before its rebuilt cleaning plan could be persisted and published.",
      staleCancelledResponse: () => ({ kind: "cancelled", targetRequestId: `rewrite-plan:${session.publicId}` }),
      applyAfterPublish: () => {
        session.draftPresentation = undefined;
        session.draftBaseView = undefined;
      },
      cleanupCandidate,
      markCommitted,
      unmarkCommitted
    });
    if (commitFailure) return commitFailure;
    return {
      kind: "planUpdated",
      action: "apply",
      revision: publicRevision,
      metadata: publicMetadata(session.metadata, session.publicId, publicRevision, session.openRequest.source),
      page: page.page,
      code: session.code
    };
  }

  async previewRecipePlan(
    session: RuntimeReconfigurationSession,
    source: SessionSource,
    options: BridgeRequestOptions | undefined,
    hooks: RuntimeReconfigurationHooks,
    target: RuntimeRecipePreviewTarget
  ): Promise<OpenWranglerResponse> {
    if (!hooks.isCurrent()) {
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its recipe preview could open.",
        false,
        session.publicId
      );
    }
    const originMismatch = hooks.originMismatch(session.openRequest);
    if (originMismatch) return protocolError("invalid_source_origin", originMismatch, true, session.publicId);

    const previousRuntime = runtimeState(session);
    const candidateSessionId = randomUUID();
    const candidateRequest: OpenSessionRequest = {
      ...replacementOpenRequest(
        session,
        source,
        candidateSessionId,
        target.backend,
        target.backend === "r" ? (target.rLibrary ?? "base") : undefined
      ),
      mode: "editing"
    };
    if (!isOpenWranglerRequest(candidateRequest)) {
      return protocolError(
        "invalid_recipe_target",
        "The selected file cannot preview this recipe.",
        true,
        session.publicId
      );
    }

    const opened = await this.openCandidateSession({
      session,
      candidateSessionId,
      candidateRequest,
      delegate: target.delegate,
      requestOptions: options,
      cleanupLabel: "recipe preview candidate",
      failureCode: "recipe_apply_failed",
      failureMessage: (detail) => `Open Wrangler could not open the recipe preview: ${detail}`,
      supersededBeforeOpenMessage: "The session closed before its recipe preview could open.",
      errorCorrelationMessage: (returnedId) =>
        `Ignored a recipe preview error correlated to runtime session ${returnedId} instead of ${candidateSessionId}.`,
      invalidKindMessage: (kind) => `The runtime returned ${kind} while opening a recipe preview.`,
      mismatchMessage: (mismatch) => `Ignored an invalid recipe preview openSession response: ${mismatch}`,
      captureFileProtection: true,
      hooks
    });
    if (!opened.ok) return opened.response;
    const { candidate: openedCandidate, response, cleanupCandidate, markCommitted } = opened;
    openedCandidate.sourceSchema = structuredClone(response.metadata.schema);
    if (!response.metadata.capabilities.editable) {
      await cleanupCandidate();
      return protocolError(
        "recipe_apply_failed",
        "The selected file cannot preview a recipe in Editing mode.",
        true,
        session.publicId
      );
    }

    const assertCandidateCurrent = (): void => {
      if (options?.cancellation?.isCancellationRequested) throw new ReconfigurationCancelledError();
      if (!hooks.isCurrent() || hooks.originMismatch(candidateRequest)) throw new ReconfigurationSupersededError();
    };
    let steps: TransformStep[];
    try {
      assertCandidateCurrent();
      steps = await initialFilePlanSteps(
        {
          sourceSchema: target.recipe.sourceSchema,
          steps: target.recipe.steps,
          chooseColumnMapping: target.chooseColumnMapping,
          matchRawType: target.matchRawType
        },
        openedCandidate.sourceSchema,
        assertCandidateCurrent,
        options?.cancellation
      );
    } catch (error) {
      await cleanupCandidate();
      if (error instanceof ReconfigurationCancelledError || options?.cancellation?.isCancellationRequested)
        return { kind: "cancelled", targetRequestId: `apply-recipe:${session.publicId}` };
      if (error instanceof ReconfigurationSupersededError) {
        return protocolError(
          hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
          "The session closed before its recipe preview could continue.",
          false,
          session.publicId
        );
      }
      if (error instanceof FilePlanMappingDeclined) {
        return protocolError(
          "file_plan_mapping_declined",
          "The recipe was not applied because no column mapping was chosen.",
          true,
          session.publicId
        );
      }
      return protocolError(
        "recipe_apply_failed",
        error instanceof RuntimeStateRestoreError
          ? error.message
          : "Open Wrangler could not match the recipe columns to this file.",
        true,
        session.publicId
      );
    }
    if (steps.some((step) => !supportsOperation(openedCandidate.metadata.capabilities, step.kind))) {
      await cleanupCandidate();
      return protocolError(
        "recipe_incompatible",
        "The selected file does not support every operation in this recipe.",
        true,
        session.publicId
      );
    }

    const assertRecipePlan = (): void => {
      if (
        openedCandidate.metadata.backend !== response.metadata.backend ||
        openedCandidate.metadata.rLibrary !== response.metadata.rLibrary ||
        openedCandidate.metadata.mode !== "editing" ||
        !isDeepStrictEqual(openedCandidate.metadata.source, response.metadata.source) ||
        openedCandidate.metadata.draftStep !== undefined ||
        !isDeepStrictEqual(openedCandidate.metadata.steps, steps) ||
        (steps.length > 0 && openedCandidate.code.trim().length === 0)
      ) {
        throw new RuntimeStateRestoreError(
          "Open Wrangler could not confirm the complete recipe preview and generated code."
        );
      }
    };
    let page: PageResponse;
    try {
      await this.runtimeStateRestorer.restoreCleaningState(
        openedCandidate,
        { steps },
        candidateRequest.columnOffset,
        candidateRequest.columnLimit,
        options,
        assertCandidateCurrent
      );
      assertCandidateCurrent();
      assertRecipePlan();
      page = await this.runtimeStateRestorer.restoreViewingState(
        openedCandidate,
        undefined,
        candidateRequest.pageSize,
        candidateRequest.columnOffset,
        candidateRequest.columnLimit,
        options,
        assertCandidateCurrent
      );
      assertCandidateCurrent();
      assertRecipePlan();
    } catch (error) {
      await cleanupCandidate();
      if (error instanceof ReconfigurationCancelledError || options?.cancellation?.isCancellationRequested)
        return { kind: "cancelled", targetRequestId: `apply-recipe:${session.publicId}` };
      if (error instanceof ReconfigurationSupersededError) {
        return protocolError(
          hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
          "The session closed while its recipe preview was restoring state.",
          false,
          session.publicId
        );
      }
      return protocolError(
        "recipe_apply_failed",
        error instanceof RuntimeStateRestoreError
          ? `${error.message} The active session was left unchanged.`
          : `Open Wrangler could not apply the recipe to this file: ${
              error instanceof Error ? error.message : String(error)
            }`,
        true,
        session.publicId
      );
    }

    if (options?.cancellation?.isCancellationRequested) {
      await cleanupCandidate();
      return { kind: "cancelled", targetRequestId: `apply-recipe:${session.publicId}` };
    }
    if (!hooks.isCurrent()) {
      await cleanupCandidate();
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its recipe preview could be published.",
        false,
        session.publicId
      );
    }
    if (openedCandidate.sourceProtection)
      openedCandidate.sourceProtection = await confirmSessionSourceProtection(openedCandidate.sourceProtection);
    if (!openedCandidate.sourceProtection?.available) {
      await cleanupCandidate();
      return protocolError(
        "source_changed",
        "The selected file changed. Choose the file again.",
        true,
        session.publicId
      );
    }
    if (!hooks.isCurrent()) {
      await cleanupCandidate();
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its recipe preview could be published.",
        false,
        session.publicId
      );
    }

    const publicRevision = session.publicRevision + 1;
    publishCandidate(session, openedCandidate, candidateRequest, publicRevision);
    if (target.backendPreference !== undefined) session.backendPreference = target.backendPreference;
    session.copiedPlanPending = true;
    session.copiedPlanOverwrite = true;
    session.draftPresentation = undefined;
    session.draftBaseView = undefined;
    hooks.invalidateStepInspection();
    markCommitted();
    this.runtimeCleanup.track(previousRuntime, "retired runtime");
    return publicOpenedResponse(
      { kind: "sessionOpened", metadata: session.metadata, page: page.page, summaries: [] },
      session.publicId,
      publicRevision,
      source
    );
  }

  async replaceRuntime(
    session: RuntimeReconfigurationSession,
    source: SessionSource,
    options: BridgeRequestOptions | undefined,
    hooks: RuntimeReconfigurationHooks,
    target: RuntimeReplacementTarget = {
      delegate: session.delegate,
      rLibrary: session.metadata.rLibrary,
      plan: "current"
    }
  ): Promise<OpenWranglerResponse> {
    if (!hooks.isCurrent()) {
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its replacement runtime could open.",
        false,
        session.publicId
      );
    }

    const current = persistedSessionState(
      session.metadata,
      gridState(session.viewState),
      session.draftBaseView?.filterModel
    );
    const saved = typeof target.plan === "object" && "backend" in target.plan ? target.plan : undefined;
    const kept = typeof target.plan === "object" && "steps" in target.plan ? target.plan.steps : undefined;
    if (kept !== undefined && (!Number.isSafeInteger(kept) || kept < 0 || kept > current.cleaning.steps.length)) {
      return protocolError(
        "invalid_import_options",
        `Choose between 0 and ${current.cleaning.steps.length} applied steps to keep.`,
        true,
        session.publicId
      );
    }
    let cleaning: PersistedCleaningState = saved
      ? saved.cleaning
      : kept === undefined
        ? current.cleaning
        : { steps: current.cleaning.steps.slice(0, kept) };
    let view: PersistedViewingState = saved?.view ?? current.view;
    const sameDelegate = target.delegate === session.delegate;
    const previous = replacementSnapshot(session);
    const candidateSessionId = randomUUID();
    const live = source.kind !== "file";
    const candidateRequest: OpenSessionRequest = {
      ...replacementOpenRequest(session, source, candidateSessionId, options?.backendPreference, target.rLibrary),
      // A live dataframe may have changed since it was captured, so its replacement starts from the captured input.
      ...(live
        ? { cloneFrom: { sessionId: previous.runtime.runtimeId, revision: previous.runtime.runtimeRevision } }
        : {})
    };
    if (!isOpenWranglerRequest(candidateRequest)) {
      return protocolError(
        "invalid_import_options",
        "The selected import options are not valid for an Open Wrangler file session.",
        true,
        session.publicId
      );
    }

    const recoverConfirmedRuntime = async (): Promise<void> => {
      if (!sameDelegate) return;
      const recovered = hooks.isCurrent() && (await hooks.recoverConfirmedRuntime());
      session.recoveryRequired = !recovered;
    };
    const opened = await this.openCandidateSession({
      session,
      candidateSessionId,
      candidateRequest,
      delegate: target.delegate,
      requestOptions: live ? { ...options, requiredKernelSessionId: previous.runtime.runtimeId } : options,
      cleanupLabel: "import candidate",
      failureCode: "import_reconfiguration_transport_failed",
      failureMessage: (detail) => `Open Wrangler could not confirm the new import session: ${detail}`,
      errorCorrelationMessage: (returnedId) =>
        `Ignored a replacement error correlated to runtime session ${returnedId} instead of ${candidateSessionId}.`,
      invalidKindMessage: (kind) => `The runtime returned ${kind} while changing import options.`,
      mismatchMessage: (mismatch) => `Ignored an invalid replacement openSession response: ${mismatch}`,
      captureFileProtection: true,
      hooks,
      onTransportFailure: recoverConfirmedRuntime
    });
    if (!opened.ok) return opened.response;
    const { candidate, response, cleanupCandidate, markCommitted, unmarkCommitted } = opened;
    if (
      candidateRequest.source.kind === "file" &&
      (isFileDataBackend(response.metadata.backend) || response.metadata.backend === "r")
    ) {
      candidate.sourceSchema = structuredClone(response.metadata.schema);
    }
    if (!saved && (session.metadata.backend === "r") !== (response.metadata.backend === "r")) {
      const moved = moveToSourceSchema(cleaning, view, session.sourceSchema, candidate.sourceSchema);
      if (typeof moved === "string") {
        await cleanupCandidate();
        return protocolError(
          "import_state_replay_failed",
          `${moved} The active session was left unchanged.`,
          true,
          session.publicId
        );
      }
      ({ cleaning, view } = moved);
    }
    if (options?.cancellation?.isCancellationRequested) {
      await cleanupCandidate();
      return reconfigurationCancelled(session.publicId);
    }
    if (!hooks.isCurrent()) {
      await cleanupCandidate();
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its replacement runtime could replay any state.",
        false,
        session.publicId
      );
    }

    let page: PageResponse;
    const assertCandidateCurrent = (): void => {
      if (options?.cancellation?.isCancellationRequested) throw new ReconfigurationCancelledError();
      if (!hooks.isCurrent()) throw new ReconfigurationSupersededError();
    };
    try {
      await this.runtimeStateRestorer.restoreCleaningState(
        candidate,
        cleaning,
        candidateRequest.columnOffset,
        candidateRequest.columnLimit,
        options,
        assertCandidateCurrent
      );
      assertCandidateCurrent();
      page = await this.runtimeStateRestorer.restoreOneViewingState(
        candidate,
        view,
        candidateRequest.pageSize,
        candidateRequest.columnOffset,
        candidateRequest.columnLimit,
        "saved",
        options,
        assertCandidateCurrent
      );
      assertCandidateCurrent();
    } catch (error) {
      await cleanupCandidate();
      if (
        !(error instanceof RuntimeStateRestoreError) &&
        !(error instanceof ReconfigurationCancelledError) &&
        !(error instanceof ReconfigurationSupersededError)
      ) {
        await recoverConfirmedRuntime();
      }
      if (error instanceof ReconfigurationSupersededError) {
        return protocolError(
          hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
          "The session closed while its replacement runtime was restoring state.",
          false,
          session.publicId
        );
      }
      if (error instanceof ReconfigurationCancelledError || options?.cancellation?.isCancellationRequested) {
        return reconfigurationCancelled(session.publicId);
      }
      return protocolError(
        "import_state_replay_failed",
        error instanceof RuntimeStateRestoreError
          ? `${error.message} The active session was left unchanged.`
          : `Open Wrangler could not confirm the replacement runtime: ${
              error instanceof Error ? error.message : String(error)
            }`,
        true,
        session.publicId
      );
    }

    if (!hooks.isCurrent()) {
      await cleanupCandidate();
      return protocolError(
        hooks.isCoordinatorAvailable() ? "session_closing" : "coordinator_disposed",
        "The session closed before its replacement runtime could be committed.",
        false,
        session.publicId
      );
    }

    if (candidate.sourceProtection)
      candidate.sourceProtection = await confirmSessionSourceProtection(candidate.sourceProtection);
    const publicRevision = session.publicRevision + 1;
    const commitFailure = await this.commitCandidateReplacement({
      session,
      previous,
      candidate,
      candidateRequest,
      publicRevision,
      options,
      hooks,
      staleMessage: "The session changed before its replacement runtime could be persisted and published.",
      staleCancelledResponse: () => reconfigurationCancelled(session.publicId),
      applyAfterPublish: () => {
        if (options?.backendPreference === "auto") delete session.backendPreference;
        else if (options?.backendPreference !== undefined) session.backendPreference = options.backendPreference;
      },
      cleanupCandidate,
      markCommitted,
      unmarkCommitted
    });
    if (commitFailure) return commitFailure;
    return publicOpenedResponse(
      { kind: "sessionOpened", metadata: session.metadata, page: page.page, summaries: [] },
      session.publicId,
      publicRevision,
      source
    );
  }
}

function modeName(mode: SessionMode): "Editing" | "Viewing" {
  return mode === "editing" ? "Editing" : "Viewing";
}

function runtimeState(session: RuntimeReconfigurationSession): RuntimeSessionState {
  return {
    sourceProtection: session.sourceProtection,
    sourceSchema: session.sourceSchema,
    publicId: session.publicId,
    runtimeId: session.runtimeId,
    runtimeRevision: session.runtimeRevision,
    delegate: session.delegate,
    metadata: session.metadata,
    code: session.code,
    draftPresentation: session.draftPresentation,
    draftBaseView: session.draftBaseView,
    viewChangeEpoch: session.viewChangeEpoch,
    viewState: session.viewState
  };
}

interface RuntimeReplacementSnapshot {
  readonly runtime: RuntimeSessionState;
  readonly publicRevision: number;
  readonly openRequest: OpenSessionRequest;
  readonly recoveryRequired: boolean;
  readonly activeViewContextId: string | undefined;
  readonly latestRequestedViewContextId: string | undefined;
  readonly latestRequestedPageRequestId: string | undefined;
  readonly committedPage: RuntimeReconfigurationSession["committedPage"];
  readonly hadBackendPreference: boolean;
  readonly backendPreference: DataBackend | undefined;
}

function replacementSnapshot(session: RuntimeReconfigurationSession): RuntimeReplacementSnapshot {
  return {
    runtime: runtimeState(session),
    publicRevision: session.publicRevision,
    openRequest: session.openRequest,
    recoveryRequired: session.recoveryRequired,
    activeViewContextId: session.activeViewContextId,
    latestRequestedViewContextId: session.latestRequestedViewContextId,
    latestRequestedPageRequestId: session.latestRequestedPageRequestId,
    committedPage: session.committedPage,
    hadBackendPreference: Object.prototype.hasOwnProperty.call(session, "backendPreference"),
    backendPreference: session.backendPreference
  };
}

function canRollbackReplacement(
  session: RuntimeReconfigurationSession,
  candidate: RuntimeSessionState,
  publicRevision: number,
  hooks: RuntimeReconfigurationHooks
): boolean {
  return (
    hooks.isCurrent() &&
    session.runtimeId === candidate.runtimeId &&
    session.runtimeRevision === candidate.runtimeRevision &&
    session.publicRevision === publicRevision &&
    session.metadata === candidate.metadata &&
    session.viewState === candidate.viewState
  );
}

function restoreReplacement(session: RuntimeReconfigurationSession, snapshot: RuntimeReplacementSnapshot): void {
  session.delegate = snapshot.runtime.delegate;
  session.runtimeId = snapshot.runtime.runtimeId;
  session.runtimeRevision = snapshot.runtime.runtimeRevision;
  session.publicRevision = snapshot.publicRevision;
  session.openRequest = snapshot.openRequest;
  session.sourceProtection = snapshot.runtime.sourceProtection;
  session.sourceSchema = snapshot.runtime.sourceSchema;
  session.metadata = snapshot.runtime.metadata;
  session.code = snapshot.runtime.code;
  session.draftPresentation = snapshot.runtime.draftPresentation;
  session.draftBaseView = snapshot.runtime.draftBaseView;
  session.viewChangeEpoch = snapshot.runtime.viewChangeEpoch;
  session.viewState = snapshot.runtime.viewState;
  session.recoveryRequired = snapshot.recoveryRequired;
  session.activeViewContextId = snapshot.activeViewContextId;
  session.latestRequestedViewContextId = snapshot.latestRequestedViewContextId;
  session.latestRequestedPageRequestId = snapshot.latestRequestedPageRequestId;
  session.committedPage = snapshot.committedPage;
  if (snapshot.hadBackendPreference) session.backendPreference = snapshot.backendPreference;
  else delete session.backendPreference;
}

function candidateShell(
  session: RuntimeReconfigurationSession,
  runtimeId: string,
  delegate = session.delegate
): RuntimeSessionState {
  return {
    publicId: session.publicId,
    runtimeId,
    runtimeRevision: 0,
    delegate,
    metadata: session.metadata,
    code: "",
    viewState: session.viewState
  };
}

function runtimeCandidate(
  session: RuntimeReconfigurationSession,
  runtimeId: string,
  metadata: SessionMetadata,
  delegate = session.delegate
): RuntimeSessionState {
  return {
    sourceProtection: session.sourceProtection,
    publicId: session.publicId,
    runtimeId,
    runtimeRevision: metadata.revision,
    delegate,
    metadata,
    code: "",
    viewChangeEpoch: session.viewChangeEpoch ?? 0,
    draftBaseView: session.draftBaseView,
    viewState: initialViewingState(metadata)
  };
}

function publishCandidate(
  session: RuntimeReconfigurationSession,
  candidate: RuntimeSessionState,
  request: OpenSessionRequest,
  publicRevision: number
): void {
  session.delegate = candidate.delegate;
  session.runtimeId = candidate.runtimeId;
  session.runtimeRevision = candidate.runtimeRevision;
  session.publicRevision = publicRevision;
  session.openRequest = confirmedReplayOpenRequest(request, candidate.metadata);
  session.sourceProtection = candidate.sourceProtection;
  session.sourceSchema = candidate.sourceSchema;
  session.metadata = candidate.metadata;
  session.code = candidate.code;
  session.draftPresentation = candidate.draftPresentation;
  session.draftBaseView = candidate.draftBaseView;
  session.viewChangeEpoch = candidate.viewChangeEpoch;
  session.viewState = candidate.viewState;
  session.recoveryRequired = false;
  session.activeViewContextId = undefined;
  session.latestRequestedViewContextId = undefined;
  session.latestRequestedPageRequestId = undefined;
  session.committedPage = undefined;
}

function replacementOpenRequest(
  session: RuntimeReconfigurationSession,
  source: SessionSource,
  requestedSessionId: string,
  backendPreference: BridgeRequestOptions["backendPreference"] = session.backendPreference,
  rLibrary?: RLibrary
): OpenSessionRequest {
  const {
    source: _previousSource,
    backend: _confirmedBackend,
    rLibrary: _previousLibrary,
    requestedSessionId: _previousRequestedSessionId,
    ...stableRequest
  } = session.openRequest;
  return {
    ...stableRequest,
    kind: "openSession",
    source,
    requestedSessionId,
    ...(rLibrary !== undefined
      ? { backend: "r", rLibrary }
      : backendPreference && backendPreference !== "auto"
        ? { backend: backendPreference }
        : {})
  };
}

/**
 * Python engines and R name the same file's source columns differently, so moving between them rebinds every
 * source-column reference by position. The engines must read the same column names in the same order.
 */
function moveToSourceSchema(
  cleaning: PersistedCleaningState,
  view: PersistedViewingState,
  from: readonly ColumnSchema[] | undefined,
  to: readonly ColumnSchema[] | undefined
): { cleaning: PersistedCleaningState; view: PersistedViewingState } | string {
  const { draftStep } = cleaning;
  const steps = draftStep ? [...cleaning.steps, draftStep] : cleaning.steps;
  const aligned =
    from !== undefined &&
    to !== undefined &&
    from.length === to.length &&
    from.every((column, index) => column.name === to[index].name);
  if (!aligned) {
    if (steps.length > 0 || !from || !to)
      return "The selected engine reads this file's columns differently, so the cleaning steps cannot move to it.";
    return { cleaning, view };
  }
  const targets = new Map(from.map((column, index) => [column.id, to[index]]));
  const translated = translatePlanColumns(steps, from, targets);
  if (typeof translated === "string") return translated;
  const ids = new Map(from.map((column, index) => [column.id, to[index].id]));
  const moved = (id: string): string => ids.get(id) ?? id;
  return {
    cleaning: {
      ...cleaning,
      steps: draftStep ? translated.slice(0, -1) : translated,
      ...(draftStep ? { draftStep: translated.at(-1) } : {})
    },
    view: {
      ...view,
      columnWidths: new Map([...view.columnWidths].map(([id, width]) => [moved(id), width])),
      ...(view.selectedColumnId === undefined ? {} : { selectedColumnId: moved(view.selectedColumnId) })
    }
  };
}

export function confirmedReplayOpenRequest(
  request: OpenSessionRequest,
  metadata: Pick<SessionMetadata, "backend" | "mode" | "rLibrary">
): OpenSessionRequest {
  const {
    requestedSessionId: _requestedSessionId,
    cloneFrom: _cloneFrom,
    rLibrary: _rLibrary,
    ...stableRequest
  } = request;
  return {
    ...stableRequest,
    backend: metadata.backend,
    ...(metadata.backend === "r" ? { rLibrary: metadata.rLibrary } : {}),
    mode: metadata.mode
  };
}

export function reconfigurationCancelled(sessionId: string): OpenWranglerResponse {
  return { kind: "cancelled", targetRequestId: `reconfigure-import:${sessionId}` };
}

export function publicOpenedResponse(
  response: SessionOpenedResponse,
  publicId: string,
  publicRevision: number,
  immutableSource: SessionSource
): SessionOpenedResponse {
  return {
    ...response,
    metadata: publicMetadata(response.metadata, publicId, publicRevision, immutableSource)
  };
}
