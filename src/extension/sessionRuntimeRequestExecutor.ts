import * as vscode from "vscode";
import type { ColumnSchema, ErrorResponse, OpenWranglerResponse, SessionBoundRequest } from "../shared/protocol";
import { DetachedBridgeRequestError, type BridgeRequestOptions } from "./dataBridge";
import { confirmedViewOptions } from "./sessionRuntimeStateRestorer";
import { responseMismatch } from "./sessionResponseValidation";
import {
  isCurrentLogicalView,
  isCurrentPageRequest,
  protocolError,
  SessionResponseCommitter,
  stepInspectionKey,
  type SessionResponseCallbacks,
  type SessionResponseState
} from "./sessionResponseCommitter";
import { requestViewId, sessionRequestPriority, type SessionRequestScheduler } from "./sessionRequestScheduler";

export interface RuntimeRequestSession extends SessionResponseState {
  scheduler: SessionRequestScheduler;
  closing: boolean;
  recoveryRequired: boolean;
}

export interface RuntimeRequestHooks {
  isCoordinatorAvailable(): boolean;
  waitForRuntimeSettlement(): Promise<void>;
  installRuntimeSettlement(settlement: Promise<void>): void;
  replay(options: BridgeRequestOptions, isStillCurrent?: () => boolean): Promise<boolean>;
  replayAfterRuntimeLoss(
    failedRuntimeId: string,
    options: BridgeRequestOptions,
    requiredSchema?: readonly ColumnSchema[],
    isStillCurrent?: () => boolean
  ): Promise<boolean>;
  close(options?: BridgeRequestOptions): Promise<OpenWranglerResponse>;
  responseCallbacks: SessionResponseCallbacks;
}

export class SessionRuntimeRequestExecutor {
  constructor(private readonly responseCommitter: SessionResponseCommitter) {}

  async execute(
    session: RuntimeRequestSession,
    publicRequest: SessionBoundRequest,
    options: BridgeRequestOptions | undefined,
    hooks: RuntimeRequestHooks
  ): Promise<OpenWranglerResponse> {
    // A notebook deadline stops only the host wait. Later work stays behind
    // the exact detached request so it cannot overtake an ambiguous mutation.
    await hooks.waitForRuntimeSettlement();
    const requestWasCancelled = (): boolean =>
      options?.cancellation?.isCancellationRequested === true ||
      session.scheduler.isCancelled(requestViewId(publicRequest));
    const rendererProfileRead = isRecoverableRendererProfileRead(publicRequest) && options?.viewContextId !== undefined;
    const rendererProfileReadIsCurrent = (): boolean =>
      rendererProfileRead && !requestWasCancelled() && isCurrentLogicalView(session, options);
    const liveSourceRecoveryIsCurrent = (): boolean => {
      if (requestWasCancelled()) return false;
      if (publicRequest.kind === "getPage") {
        return options?.ephemeralPage === true
          ? isCurrentLogicalView(session, options)
          : isCurrentPageRequest(session, publicRequest, options);
      }
      return isCurrentLogicalView(session, options);
    };
    const staleReadResponse = (): OpenWranglerResponse =>
      protocolError(
        "stale_response",
        "Ignored a cancelled or superseded read before runtime dispatch or recovery.",
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    const ephemeralPage = publicRequest.kind === "getPage" && options?.ephemeralPage === true;
    const untrustedExecutionMessage = (): string | undefined => {
      if (vscode.workspace.isTrusted) return undefined;
      if (publicRequest.kind === "redoStep") return "Trust this workspace before redoing a cleaning step.";
      if (publicRequest.kind === "previewStep") {
        if (publicRequest.step.kind === "sqlQuery") return "Trust this workspace before running a SQL query.";
        if (publicRequest.step.kind === "customCode") return "Trust this workspace before running custom code.";
      }
      if (publicRequest.kind === "applyDraft") {
        const draftKind = session.metadata.draftStep?.kind;
        if (draftKind === "sqlQuery") return "Trust this workspace before running a SQL query.";
        if (draftKind === "customCode") return "Trust this workspace before running custom code.";
      }
      return undefined;
    };
    const hasExecutionTrust = (): boolean => untrustedExecutionMessage() === undefined;
    const recoveryIsStillCurrent = rendererProfileRead
      ? rendererProfileReadIsCurrent
      : publicRequest.kind === "redoStep"
        ? hasExecutionTrust
        : undefined;
    const untrustedResponse = (): ErrorResponse =>
      protocolError(
        "workspace_untrusted",
        untrustedExecutionMessage() ?? "Trust this workspace before running a cleaning step.",
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    if (publicRequest.kind !== "closeSession" && publicRequest.revision !== session.publicRevision) {
      return protocolError(
        "stale_request",
        `Ignored stale queued request revision ${publicRequest.revision}; current revision is ${session.publicRevision}.`,
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    }
    if (!hasExecutionTrust()) return untrustedResponse();
    if (ephemeralPage && !liveSourceRecoveryIsCurrent()) return staleReadResponse();
    if (publicRequest.kind !== "closeSession" && session.recoveryRequired) {
      if (rendererProfileRead && !rendererProfileReadIsCurrent()) return staleReadResponse();
      const recovered =
        hooks.isCoordinatorAvailable() &&
        !session.closing &&
        (await hooks.replay(runtimeRecoveryOptions(), recoveryIsStillCurrent));
      if (rendererProfileRead && !rendererProfileReadIsCurrent()) return staleReadResponse();
      if (!recovered) {
        if (!hasExecutionTrust()) return untrustedResponse();
        return protocolError(
          "runtime_recovery_failed",
          "The prior runtime mutation had an ambiguous transport result and the confirmed session could not be restored.",
          true,
          session.publicId,
          requestViewId(publicRequest)
        );
      }
      session.recoveryRequired = false;
    }
    let requestRuntimeId = session.runtimeId;
    let requestRuntimeRevision = session.runtimeRevision;
    let previousFilterModel = session.metadata.filterModel;
    const isBackground = sessionRequestPriority(publicRequest, options) === "background";
    const canRecoverUnknownSession = (): boolean =>
      hasExecutionTrust() &&
      hooks.isCoordinatorAvailable() &&
      !session.closing &&
      (rendererProfileRead ? rendererProfileReadIsCurrent() : !isBackground);
    const canRecoverTransport = (): boolean => canRecoverUnknownSession() && isIdempotentReadRequest(publicRequest);
    const stepInspectionIsCurrent = (): boolean =>
      publicRequest.kind !== "inspectStep" || session.latestStepInspectionKey === stepInspectionKey(publicRequest);
    const rKernelChangeResponseIsCurrent = (): boolean =>
      !requestWasCancelled() &&
      stepInspectionIsCurrent() &&
      (isRuntimeStateMutation(publicRequest)
        ? publicRequest.revision === session.publicRevision
        : liveSourceRecoveryIsCurrent());
    const rKernelRecoveryCanPublish = (): boolean =>
      hasExecutionTrust() && hooks.isCoordinatorAvailable() && !session.closing && rKernelChangeResponseIsCurrent();
    const canRecoverRKernelChange = (): boolean =>
      rKernelRecoveryCanPublish() && (isRuntimeStateMutation(publicRequest) || isIdempotentReadRequest(publicRequest));
    const staleProfileResponse = (): OpenWranglerResponse =>
      protocolError(
        "stale_response",
        "Ignored a cancelled or superseded profiling request before runtime recovery.",
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    const runtimeOptions = (): BridgeRequestOptions | undefined => {
      if (rendererProfileRead) {
        const delegate = session.delegate;
        const runtimeId = session.runtimeId;
        const runtimeRevision = session.runtimeRevision;
        return {
          ...options,
          isCurrentRead: () =>
            rendererProfileReadIsCurrent() &&
            hooks.isCoordinatorAvailable() &&
            !session.closing &&
            session.delegate === delegate &&
            session.runtimeId === runtimeId &&
            session.runtimeRevision === runtimeRevision &&
            session.publicRevision === publicRequest.revision
        };
      }
      return isRuntimeStateMutation(publicRequest) ? confirmedViewOptions(session, options) : options;
    };
    const runtimeRequest = (): SessionBoundRequest =>
      ({
        ...publicRequest,
        sessionId: session.runtimeId,
        revision: session.runtimeRevision
      }) as SessionBoundRequest;

    if (publicRequest.kind === "closeSession") return hooks.close(options);
    if (!hasExecutionTrust()) return untrustedResponse();

    if (ephemeralPage && !liveSourceRecoveryIsCurrent()) return staleReadResponse();

    let response: OpenWranglerResponse;
    try {
      response = await session.delegate.request(runtimeRequest(), runtimeOptions());
    } catch (error) {
      if (error instanceof DetachedBridgeRequestError) {
        hooks.installRuntimeSettlement(error.settlement);
        if (error.dispatched && isRuntimeStateMutation(publicRequest)) session.recoveryRequired = true;
        throw error;
      }
      if (isRuntimeStateMutation(publicRequest)) session.recoveryRequired = true;
      if (rendererProfileRead && !requestWasCancelled() && !isCurrentLogicalView(session, options)) {
        return staleProfileResponse();
      }
      if (ephemeralPage && !liveSourceRecoveryIsCurrent()) return staleReadResponse();
      const recovered =
        canRecoverTransport() &&
        (await hooks.replayAfterRuntimeLoss(
          requestRuntimeId,
          automaticRecoveryOptions(options),
          undefined,
          recoveryIsStillCurrent
        ));
      if (!recovered) throw error;
      if (rendererProfileRead && !rendererProfileReadIsCurrent()) {
        if (requestWasCancelled()) throw error;
        return staleProfileResponse();
      }
      if (ephemeralPage && !liveSourceRecoveryIsCurrent()) return staleReadResponse();
      requestRuntimeId = session.runtimeId;
      requestRuntimeRevision = session.runtimeRevision;
      previousFilterModel = session.metadata.filterModel;
      response = await session.delegate.request(runtimeRequest(), runtimeOptions());
    }

    if (isUnknownRuntimeSession(response, requestRuntimeId)) {
      const unknownValidationRequest = runtimeValidationRequest(
        publicRequest,
        requestRuntimeId,
        requestRuntimeRevision
      );
      const unknownMismatch = responseMismatch(
        unknownValidationRequest,
        response,
        requestRuntimeId,
        session.metadata.schema
      );
      if (unknownMismatch) return invalidRuntimeResponse(publicRequest, session.publicId, unknownMismatch);
      const confirmedUnknownResponse = { ...response };
      if (rendererProfileRead && !requestWasCancelled() && !isCurrentLogicalView(session, options)) {
        return staleProfileResponse();
      }
      if (ephemeralPage && !liveSourceRecoveryIsCurrent()) return staleReadResponse();
      const recovered =
        canRecoverUnknownSession() &&
        (await hooks.replayAfterRuntimeLoss(
          requestRuntimeId,
          automaticRecoveryOptions(options),
          undefined,
          recoveryIsStillCurrent
        ));
      if (!recovered && !hasExecutionTrust()) return untrustedResponse();
      if (recovered) {
        if (rendererProfileRead && !rendererProfileReadIsCurrent()) {
          if (requestWasCancelled()) return { ...confirmedUnknownResponse, sessionId: session.publicId };
          return staleProfileResponse();
        }
        if (ephemeralPage && !liveSourceRecoveryIsCurrent()) return staleReadResponse();
        session.recoveryRequired = false;
        requestRuntimeId = session.runtimeId;
        requestRuntimeRevision = session.runtimeRevision;
        previousFilterModel = session.metadata.filterModel;
        if (!hasExecutionTrust()) return untrustedResponse();
        response = await session.delegate.request(runtimeRequest(), runtimeOptions());
      }
    }

    if (session.metadata.backend === "r" && isRKernelChanged(response, requestRuntimeId)) {
      const confirmedKernelChange = { ...response };
      const changedValidationRequest = runtimeValidationRequest(
        publicRequest,
        requestRuntimeId,
        requestRuntimeRevision
      );
      const changedMismatch = responseMismatch(
        changedValidationRequest,
        response,
        requestRuntimeId,
        session.metadata.schema
      );
      if (changedMismatch) return invalidRuntimeResponse(publicRequest, session.publicId, changedMismatch);
      if (!rKernelChangeResponseIsCurrent()) return staleReadResponse();
      const recovered =
        canRecoverRKernelChange() &&
        (await hooks.replayAfterRuntimeLoss(
          requestRuntimeId,
          automaticRecoveryOptions(options),
          session.metadata.schema,
          rKernelRecoveryCanPublish
        ));
      if (!rKernelChangeResponseIsCurrent()) return staleReadResponse();
      if (recovered) {
        session.recoveryRequired = false;
      }
      return { ...confirmedKernelChange, sessionId: session.publicId };
    }

    if (isLiveSourceInvalidated(response, requestRuntimeId)) {
      const invalidatedValidationRequest = runtimeValidationRequest(
        publicRequest,
        requestRuntimeId,
        requestRuntimeRevision
      );
      const invalidatedMismatch = responseMismatch(
        invalidatedValidationRequest,
        response,
        requestRuntimeId,
        session.metadata.schema
      );
      if (invalidatedMismatch) return invalidRuntimeResponse(publicRequest, session.publicId, invalidatedMismatch);
      if (!liveSourceRecoveryIsCurrent()) return staleReadResponse();
      const recovered =
        canRecoverTransport() &&
        liveSourceRecoveryIsCurrent() &&
        (await hooks.replayAfterRuntimeLoss(
          requestRuntimeId,
          automaticRecoveryOptions(options, requestRuntimeId),
          session.metadata.schema,
          liveSourceRecoveryIsCurrent
        ));
      if (recovered) {
        if (!liveSourceRecoveryIsCurrent()) return staleReadResponse();
        session.recoveryRequired = false;
        requestRuntimeId = session.runtimeId;
        requestRuntimeRevision = session.runtimeRevision;
        previousFilterModel = session.metadata.filterModel;
        response = await session.delegate.request(runtimeRequest(), runtimeOptions());
      }
    }

    if (requestRuntimeId !== session.runtimeId) {
      return protocolError(
        "stale_response",
        "Ignored a response from a replaced runtime session.",
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    }

    const validationRequest = runtimeValidationRequest(publicRequest, requestRuntimeId, requestRuntimeRevision);
    const mismatch = responseMismatch(
      validationRequest,
      response,
      requestRuntimeId,
      session.metadata.schema,
      session.metadata
    );
    if (mismatch) {
      if (isRuntimeStateMutation(publicRequest)) session.recoveryRequired = true;
      return invalidRuntimeResponse(publicRequest, session.publicId, mismatch);
    }
    if (options?.ephemeralPage === true && requestWasCancelled()) {
      return protocolError(
        "stale_response",
        "Ignored a cancelled clipboard page after its correlated runtime request settled.",
        true,
        session.publicId,
        requestViewId(publicRequest)
      );
    }
    return this.responseCommitter.commit(
      session,
      publicRequest,
      response,
      requestRuntimeRevision,
      previousFilterModel,
      options,
      hooks.responseCallbacks
    );
  }
}

export function isRuntimeStateMutation(request: SessionBoundRequest): boolean {
  return (
    request.kind === "previewStep" ||
    request.kind === "applyDraft" ||
    request.kind === "discardDraft" ||
    request.kind === "undoStep" ||
    request.kind === "redoStep"
  );
}

export function runtimeRecoveryOptions(): BridgeRequestOptions {
  return { priority: "interactive" };
}

export function automaticRecoveryOptions(
  options?: BridgeRequestOptions,
  requiredKernelSessionId?: string
): BridgeRequestOptions {
  return { ...options, priority: "interactive", ...(requiredKernelSessionId ? { requiredKernelSessionId } : {}) };
}

export function recoveryFollowupOptions(options?: BridgeRequestOptions): BridgeRequestOptions | undefined {
  if (!options?.requiredKernelSessionId) return options;
  const { requiredKernelSessionId: _requiredKernelSessionId, ...followup } = options;
  return followup;
}

function isIdempotentReadRequest(request: SessionBoundRequest): boolean {
  return (
    request.kind === "getPage" ||
    request.kind === "getSummary" ||
    request.kind === "getDatasetStats" ||
    request.kind === "getColumnValues" ||
    request.kind === "getColumnPairAnalysis" ||
    request.kind === "scanDataHealth" ||
    request.kind === "findCells" ||
    request.kind === "describeLookupFile" ||
    request.kind === "generateRunnableScript" ||
    request.kind === "inspectStep"
  );
}

function isRecoverableRendererProfileRead(request: SessionBoundRequest): boolean {
  return (
    request.kind === "getSummary" ||
    request.kind === "getDatasetStats" ||
    request.kind === "getColumnPairAnalysis" ||
    request.kind === "scanDataHealth"
  );
}

function runtimeValidationRequest(
  request: SessionBoundRequest,
  runtimeId: string,
  runtimeRevision: number
): SessionBoundRequest {
  return { ...request, sessionId: runtimeId, revision: runtimeRevision } as SessionBoundRequest;
}

function invalidRuntimeResponse(
  request: SessionBoundRequest,
  publicSessionId: string,
  mismatch: string
): ErrorResponse {
  return protocolError(
    "invalid_runtime_response",
    `Ignored an invalid ${request.kind} response: ${mismatch}`,
    true,
    publicSessionId,
    requestViewId(request)
  );
}

function isUnknownRuntimeSession(
  response: OpenWranglerResponse,
  expectedSessionId: string
): response is ErrorResponse & { code: "unknown_session" | "engine_error" } {
  if (response.kind !== "error") return false;
  if (response.code === "unknown_session") return response.sessionId === expectedSessionId;
  return (
    response.code === "engine_error" &&
    response.message === `Unknown session: ${expectedSessionId}` &&
    (response.sessionId === undefined || response.sessionId === expectedSessionId)
  );
}

function isRKernelChanged(
  response: OpenWranglerResponse,
  expectedSessionId: string
): response is ErrorResponse & { code: "r_kernel_changed" } {
  return (
    response.kind === "error" &&
    response.code === "r_kernel_changed" &&
    response.recoverable &&
    response.sessionId === expectedSessionId
  );
}

function isLiveSourceInvalidated(
  response: OpenWranglerResponse,
  expectedSessionId: string
): response is ErrorResponse & { code: "live_source_invalidated" } {
  return (
    response.kind === "error" &&
    response.code === "live_source_invalidated" &&
    response.recoverable &&
    response.sessionId === expectedSessionId
  );
}
