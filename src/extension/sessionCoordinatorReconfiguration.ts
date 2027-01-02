import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import type {
  ErrorResponse,
  OpenWranglerResponse,
  RLibrary,
  SessionMode,
  SessionSource,
  TransformStep
} from "../shared/protocol";
import { engineLabel, isReadOnlySource, isRLibrary } from "../shared/protocol";
import type { FileEngine } from "../shared/operations";
import { decodeRecipePlan, isRecipeBackend, recipeSupportsEngine, type RecipePlan } from "../shared/recipes";
import { sessionModeAction } from "../shared/sessionMode";
import type { GridViewState } from "../shared/viewState";
import type {
  BridgeRequestOptions,
  FileRecipeApplyOptions,
  FileReconfigurationOptions,
  OpenWranglerBridge
} from "./dataBridge";
import { isFileDataBackend } from "./pythonEnvironmentModel";
import { activeSessionSnapshot, sessionModeName, type ActiveSessionSnapshot } from "./sessionCoordinatorState";
import { canReopenLiveSessionInMode, sameFileSourceIdentity, sessionOriginMismatch } from "./sessionOrigin";
import type { SessionPersistenceStore } from "./sessionPersistenceStore";
import { protocolError } from "./sessionResponseCommitter";
import type { SessionRuntimeCleanup } from "./sessionRuntimeCleanup";
import type { RuntimeEstablishedSession } from "./sessionRuntimeEstablisher";
import {
  reconfigurationCancelled,
  type RuntimeReconfigurationHooks,
  type SessionRuntimeReconfigurer
} from "./sessionRuntimeReconfigurer";
import { reconcileViewingState } from "./sessionRuntimeStateRestorer";

export interface SessionReconfigurationHost {
  readonly disposed: boolean;
  readonly activeSessionId: string | undefined;
  readonly sessions: ReadonlyMap<string, RuntimeEstablishedSession>;
  readonly pendingOpens: Map<OpenWranglerBridge, number>;
  readonly persistence: SessionPersistenceStore;
  readonly runtimeCleanup: SessionRuntimeCleanup;
  readonly runtimeReconfigurer: SessionRuntimeReconfigurer;
  isLiveSession(session: RuntimeEstablishedSession): boolean;
  ownerDelegate(session: RuntimeEstablishedSession): OpenWranglerBridge | undefined;
  setOwnerDelegate(session: RuntimeEstablishedSession, delegate: OpenWranglerBridge): void;
  resolveBridgeDelegate(bridge: OpenWranglerBridge): OpenWranglerBridge | undefined;
  runtimeReconfigurationHooks(session: RuntimeEstablishedSession): RuntimeReconfigurationHooks;
  serializeSessionEstablishment<T>(delegate: OpenWranglerBridge, operation: () => Promise<T>): Promise<T>;
  installRuntimeSettlementBarrier(session: RuntimeEstablishedSession, settlement: Promise<void>): void;
  resolvePendingOpenWaitersIfIdle(): void;
  fireActiveSession(snapshot: ActiveSessionSnapshot): void;
}

export function copiedPlanPendingError(sessionId: string, viewRequestId?: string): ErrorResponse {
  return protocolError(
    "copied_plan_pending",
    "Keep the copied plan before changing it. Nothing is saved for this file until you keep it.",
    true,
    sessionId,
    viewRequestId
  );
}

interface ReplaceableSessionMessages {
  readonly stale: (currentRevision: number) => string;
  readonly reconfiguring: (publicId: string) => string;
}

function validateReplaceableSession(
  host: SessionReconfigurationHost,
  delegate: OpenWranglerBridge,
  sessionId: string,
  revision: number,
  messages: ReplaceableSessionMessages
): { session: RuntimeEstablishedSession } | { error: OpenWranglerResponse } {
  if (host.disposed) {
    return {
      error: protocolError(
        "coordinator_disposed",
        "The Open Wrangler session coordinator has been disposed.",
        false,
        sessionId
      )
    };
  }
  const session = host.sessions.get(sessionId);
  if (!session || host.ownerDelegate(session) !== delegate) {
    return { error: protocolError("unknown_session", `Unknown Open Wrangler session: ${sessionId}`, true) };
  }
  if (revision !== session.publicRevision) {
    return {
      error: protocolError("stale_request", messages.stale(session.publicRevision), true, session.publicId)
    };
  }
  if (session.copiedPlanPending) return { error: copiedPlanPendingError(session.publicId) };
  if (session.closing) {
    return {
      error: protocolError(
        "session_closing",
        `Open Wrangler session ${session.publicId} is already closing.`,
        true,
        session.publicId
      )
    };
  }
  if (session.reconfiguring) {
    return {
      error: protocolError("session_reconfiguring", messages.reconfiguring(session.publicId), true, session.publicId)
    };
  }
  return { session };
}

function defaultReplaceableMessages(revision: number): ReplaceableSessionMessages {
  return {
    stale: (current) => `Ignored stale revision ${revision}; current revision is ${current}.`,
    reconfiguring: (publicId) => `Open Wrangler session ${publicId} is already changing its engine or import options.`
  };
}

interface ReconfigurationTransactionOptions {
  readonly session: RuntimeEstablishedSession;
  readonly delegates: ReadonlySet<OpenWranglerBridge>;
  readonly revision: number;
  readonly closedMessage: (disposed: boolean) => string;
  readonly staleMessage: (currentRevision: number) => string;
  readonly isPublished: (response: OpenWranglerResponse) => boolean;
  readonly onAfterWait?: () => OpenWranglerResponse | undefined;
  readonly onPublished?: (response: OpenWranglerResponse) => void;
  readonly useSettlementBarrier?: boolean;
  readonly run: () => Promise<OpenWranglerResponse>;
}

async function runReconfigurationTransaction(
  host: SessionReconfigurationHost,
  options: ReconfigurationTransactionOptions
): Promise<OpenWranglerResponse> {
  const { session, delegates, revision } = options;
  let resolveSettlement: (() => void) | undefined;
  session.reconfiguring = true;
  session.scheduler.cancelBackground();
  for (const reserved of delegates) host.pendingOpens.set(reserved, (host.pendingOpens.get(reserved) ?? 0) + 1);
  let published = false;
  try {
    await session.scheduler.waitForIdle();
    if (!host.isLiveSession(session) || session.closing) {
      return protocolError(
        host.disposed ? "coordinator_disposed" : "session_closing",
        options.closedMessage(host.disposed),
        false,
        session.publicId
      );
    }
    if (revision !== session.publicRevision) {
      return protocolError("stale_request", options.staleMessage(session.publicRevision), true, session.publicId);
    }
    const guardError = options.onAfterWait?.();
    if (guardError) return guardError;
    if (options.useSettlementBarrier) {
      const settlement = new Promise<void>((resolve) => {
        resolveSettlement = resolve;
      });
      host.installRuntimeSettlementBarrier(session, settlement);
    }
    const response = await options.run();
    published = options.isPublished(response);
    if (published) options.onPublished?.(response);
    return response;
  } finally {
    session.reconfiguring = false;
    if (published && host.isLiveSession(session) && !session.closing && host.activeSessionId === session.publicId) {
      host.fireActiveSession(activeSessionSnapshot(session));
    }
    for (const reserved of delegates) {
      const remaining = (host.pendingOpens.get(reserved) ?? 1) - 1;
      if (remaining > 0) host.pendingOpens.set(reserved, remaining);
      else host.pendingOpens.delete(reserved);
    }
    host.resolvePendingOpenWaitersIfIdle();
    for (const reserved of delegates) host.runtimeCleanup.releaseIfIdle(reserved);
    resolveSettlement?.();
  }
}

/** Replaces the private runtime behind a session and replays its work, keeping the public session identity. */
async function replaceSessionRuntime(
  host: SessionReconfigurationHost,
  session: RuntimeEstablishedSession,
  targetDelegate: OpenWranglerBridge,
  source: SessionSource,
  options: FileReconfigurationOptions | undefined,
  targetLibrary: RLibrary | undefined
): Promise<OpenWranglerResponse> {
  if (options?.cancellation?.isCancellationRequested) return reconfigurationCancelled(session.publicId);
  return runReconfigurationTransaction(host, {
    session,
    delegates: new Set([session.delegate, targetDelegate]),
    revision: session.publicRevision,
    closedMessage: (disposed) =>
      disposed
        ? "The Open Wrangler session coordinator was disposed while the session was being replaced."
        : `Open Wrangler session ${session.publicId} closed while its engine or import options were changing.`,
    staleMessage: (current) =>
      `The engine and import options were not changed because the session advanced to revision ${current}.`,
    isPublished: (response) => response.kind === "sessionOpened",
    onAfterWait: () =>
      options?.cancellation?.isCancellationRequested ? reconfigurationCancelled(session.publicId) : undefined,
    onPublished: () => {
      if (options?.targetBridge) host.setOwnerDelegate(session, targetDelegate);
    },
    run: () =>
      host.serializeSessionEstablishment(targetDelegate, () => {
        const target = { delegate: targetDelegate, rLibrary: targetLibrary };
        if (options?.plan !== "saved")
          return host.runtimeReconfigurer.replaceRuntime(
            session,
            source,
            options,
            host.runtimeReconfigurationHooks(session),
            { ...target, plan: options?.plan ?? "current" }
          );
        const savedBackend = options?.backendPreference ?? session.metadata.backend;
        const saved = savedBackend === "auto" ? undefined : host.persistence.load(source, savedBackend, targetLibrary);
        if (!saved)
          return Promise.resolve(
            protocolError(
              "saved_work_unavailable",
              "The work saved for this engine is no longer available. The active session was left unchanged.",
              true,
              session.publicId
            )
          );
        return host.runtimeReconfigurer.replaceRuntime(
          session,
          source,
          options,
          host.runtimeReconfigurationHooks(session),
          { ...target, plan: saved }
        );
      })
  });
}

export async function runSwitchLiveRLibrary(
  host: SessionReconfigurationHost,
  delegate: OpenWranglerBridge,
  sessionId: string,
  revision: number,
  rLibrary: RLibrary,
  options?: BridgeRequestOptions & { readonly plan?: "current" | { readonly steps: number } }
): Promise<OpenWranglerResponse> {
  const replaceable = validateReplaceableSession(
    host,
    delegate,
    sessionId,
    revision,
    defaultReplaceableMessages(revision)
  );
  if ("error" in replaceable) return replaceable.error;
  const { session } = replaceable;
  if (session.openRequest.source.kind === "file" || session.metadata.backend !== "r" || !isRLibrary(rLibrary)) {
    return protocolError(
      "unsupported_backend",
      "Only a live R dataframe can change its R library in place.",
      true,
      session.publicId
    );
  }
  if (rLibrary === session.metadata.rLibrary) {
    return protocolError(
      "import_options_unchanged",
      "The selected R library is already active.",
      true,
      session.publicId
    );
  }
  return replaceSessionRuntime(
    host,
    session,
    session.delegate,
    session.openRequest.source,
    { ...options, backendPreference: undefined },
    rLibrary
  );
}

export async function runReconfigureFileSession(
  host: SessionReconfigurationHost,
  delegate: OpenWranglerBridge,
  sessionId: string,
  revision: number,
  source: SessionSource,
  options?: FileReconfigurationOptions
): Promise<OpenWranglerResponse> {
  const replaceable = validateReplaceableSession(
    host,
    delegate,
    sessionId,
    revision,
    defaultReplaceableMessages(revision)
  );
  if ("error" in replaceable) return replaceable.error;
  const { session } = replaceable;
  if (!sameFileSourceIdentity(session.openRequest.source, source)) {
    return protocolError(
      "invalid_import_source",
      "File options and the dataframe engine can be changed only for the same open file.",
      true,
      session.publicId
    );
  }
  if (isReadOnlySource(session.openRequest.source) || isReadOnlySource(source)) {
    return protocolError(
      "unsupported_import_source",
      "Read-only sources keep their selected source and engine. Close this viewer and open the source again to choose another table or option.",
      true,
      session.publicId
    );
  }
  const nextBackendPreference = options?.backendPreference;
  if (
    nextBackendPreference !== undefined &&
    nextBackendPreference !== "auto" &&
    nextBackendPreference !== "r" &&
    !isFileDataBackend(nextBackendPreference)
  ) {
    return protocolError(
      "unsupported_backend",
      "File sessions can use only Pandas, Polars, DuckDB or R.",
      true,
      session.publicId
    );
  }
  const targetIsR =
    nextBackendPreference === "r" || (nextBackendPreference === undefined && session.metadata.backend === "r");
  if (options?.rLibrary !== undefined && (!targetIsR || !isRLibrary(options.rLibrary))) {
    return protocolError(
      "unsupported_backend",
      "An R library can be chosen only for an R session.",
      true,
      session.publicId
    );
  }
  const targetLibrary = targetIsR ? (options?.rLibrary ?? session.metadata.rLibrary ?? "base") : undefined;
  const targetDelegate = options?.targetBridge ? host.resolveBridgeDelegate(options.targetBridge) : session.delegate;
  if (!targetDelegate) {
    return protocolError(
      "unsupported_backend",
      "Open Wrangler could not find the runtime for the selected engine.",
      true,
      session.publicId
    );
  }
  const backendSelectionChanged =
    targetDelegate !== session.delegate ||
    (session.metadata.backend === "r" && targetIsR && targetLibrary !== (session.metadata.rLibrary ?? "base")) ||
    (nextBackendPreference === "auto"
      ? session.backendPreference !== undefined
      : nextBackendPreference !== undefined &&
        (session.backendPreference !== nextBackendPreference || session.metadata.backend !== nextBackendPreference));
  if (
    !options?.forceReload &&
    isDeepStrictEqual(session.openRequest.source.importOptions, source.importOptions) &&
    !backendSelectionChanged
  ) {
    return protocolError(
      "import_options_unchanged",
      "The selected import options and dataframe engine are already active.",
      true,
      session.publicId
    );
  }
  return replaceSessionRuntime(host, session, targetDelegate, source, options, targetLibrary);
}

export async function runApplyRecipeToFileSession(
  host: SessionReconfigurationHost,
  delegate: OpenWranglerBridge,
  sessionId: string,
  revision: number,
  recipe: RecipePlan,
  options: FileRecipeApplyOptions
): Promise<OpenWranglerResponse> {
  const replaceable = validateReplaceableSession(
    host,
    delegate,
    sessionId,
    revision,
    defaultReplaceableMessages(revision)
  );
  if ("error" in replaceable) return replaceable.error;
  const { session } = replaceable;
  if (!vscode.workspace.isTrusted) {
    return protocolError(
      "workspace_untrusted",
      "Trust this workspace before applying a saved recipe.",
      true,
      session.publicId
    );
  }
  const decoded = decodeRecipePlan(recipe);
  if (!decoded) {
    return protocolError(
      "invalid_recipe",
      "This saved recipe is not valid. Delete it and save the plan again.",
      true,
      session.publicId
    );
  }
  if (!isRecipeBackend(options.backend)) {
    return protocolError(
      "recipe_incompatible",
      "The selected dataframe engine is not supported for saved recipes.",
      true,
      session.publicId
    );
  }
  if (options.backend === "r") {
    if (options.rLibrary !== undefined && !isRLibrary(options.rLibrary)) {
      return protocolError("recipe_incompatible", "Choose a supported R dataframe library.", true, session.publicId);
    }
  } else if (options.rLibrary !== undefined) {
    return protocolError(
      "recipe_incompatible",
      "An R library can be chosen only for an R recipe target.",
      true,
      session.publicId
    );
  }
  const targetEngine: FileEngine =
    options.backend === "r"
      ? { backend: "r", rLibrary: options.rLibrary ?? decoded.rLibrary ?? "base" }
      : { backend: options.backend };
  if (!recipeSupportsEngine(decoded, targetEngine)) {
    return protocolError(
      "recipe_incompatible",
      `This saved recipe uses steps that ${engineLabel(targetEngine.backend, targetEngine.rLibrary)} cannot run.`,
      true,
      session.publicId
    );
  }
  const source = session.openRequest.source;
  if (source.kind !== "file" || isReadOnlySource(source)) {
    return protocolError(
      "invalid_recipe_target",
      "Saved recipes can only be applied to editable data files.",
      true,
      session.publicId
    );
  }
  const targetDelegate = options.targetBridge ? host.resolveBridgeDelegate(options.targetBridge) : session.delegate;
  if (!targetDelegate) {
    return protocolError(
      "unsupported_backend",
      "Open Wrangler could not find the runtime for the selected engine.",
      true,
      session.publicId
    );
  }

  return runReconfigurationTransaction(host, {
    session,
    delegates: new Set([session.delegate, targetDelegate]),
    revision,
    closedMessage: (disposed) =>
      disposed
        ? "The Open Wrangler session coordinator was disposed while the recipe preview was opening."
        : `Open Wrangler session ${session.publicId} closed while its recipe preview was opening.`,
    staleMessage: (current) => `The recipe was not applied because the session advanced to revision ${current}.`,
    isPublished: (response) => response.kind === "sessionOpened",
    onAfterWait: () =>
      options.cancellation?.isCancellationRequested
        ? { kind: "cancelled", targetRequestId: `apply-recipe:${session.publicId}` }
        : undefined,
    onPublished: () => host.setOwnerDelegate(session, targetDelegate),
    run: () =>
      host.serializeSessionEstablishment(targetDelegate, () =>
        host.runtimeReconfigurer.previewRecipePlan(
          session,
          source,
          options,
          host.runtimeReconfigurationHooks(session),
          {
            delegate: targetDelegate,
            backend: targetEngine.backend,
            ...(targetEngine.backend === "r" ? { rLibrary: targetEngine.rLibrary } : {}),
            recipe: decoded,
            chooseColumnMapping: options.chooseColumnMapping,
            matchRawType: targetEngine.backend === decoded.backend,
            backendPreference: targetEngine.backend
          }
        )
      )
  });
}

export async function runRewriteCleaningPlan(
  host: SessionReconfigurationHost,
  delegate: OpenWranglerBridge,
  sessionId: string,
  revision: number,
  stepId: string,
  action: "applyDraft" | "deleteStep",
  page: { offset: number; limit: number; columnOffset: number; columnLimit: number },
  options?: BridgeRequestOptions
): Promise<OpenWranglerResponse> {
  const replaceable = validateReplaceableSession(host, delegate, sessionId, revision, {
    stale: (current) => `The cleaning plan was not changed because the session advanced to revision ${current}.`,
    reconfiguring: (publicId) => `Open Wrangler session ${publicId} is already changing its runtime state.`
  });
  if ("error" in replaceable) return replaceable.error;
  const { session } = replaceable;
  if (session.metadata.mode !== "editing") {
    return protocolError(
      "editing_mode_required",
      "Cleaning-plan steps can be changed only in Editing mode.",
      true,
      session.publicId
    );
  }
  const matches = session.metadata.steps.flatMap((step, index) => (step.id === stepId ? [index] : []));
  if (matches.length !== 1) {
    return protocolError(
      "invalid_step",
      matches.length === 0 ? `Unknown applied step: ${stepId}` : `Applied step ID is not unique: ${stepId}`,
      true,
      session.publicId
    );
  }
  const stepIndex = matches[0];
  let steps: TransformStep[];
  if (action === "applyDraft") {
    const draft = session.metadata.draftStep;
    if (!draft || session.metadata.draftReplacesStepId !== stepId || draft.id !== stepId) {
      return protocolError(
        "invalid_draft",
        "The selected applied step no longer owns the current replacement draft.",
        true,
        session.publicId
      );
    }
    steps = session.metadata.steps.map((step, index) => (index === stepIndex ? draft : step));
  } else {
    if (session.metadata.draftStep) {
      return protocolError(
        "draft_active",
        "Apply or discard the current draft before deleting a step.",
        true,
        session.publicId
      );
    }
    steps = session.metadata.steps.filter((_step, index) => index !== stepIndex);
  }

  const runtimeDelegate = session.delegate;
  return runReconfigurationTransaction(host, {
    session,
    delegates: new Set([runtimeDelegate]),
    revision,
    closedMessage: () => "The session closed before its cleaning plan could be changed.",
    staleMessage: (current) => `The cleaning plan was not changed because the session advanced to revision ${current}.`,
    isPublished: (response) => response.kind === "planUpdated",
    useSettlementBarrier: true,
    run: () => {
      const query =
        action === "applyDraft" &&
        session.draftBaseView &&
        session.draftBaseView.viewChangeEpoch === session.viewChangeEpoch
          ? session.draftBaseView
          : session.metadata;
      const view = {
        ...session.viewState,
        filterModel: query.filterModel
      };
      return host.serializeSessionEstablishment(runtimeDelegate, () =>
        host.runtimeReconfigurer.rewriteCleaningPlan(
          session,
          steps,
          view,
          query.schema,
          page,
          options,
          host.runtimeReconfigurationHooks(session)
        )
      );
    }
  });
}

export async function runReconfigureLiveSessionMode(
  host: SessionReconfigurationHost,
  delegate: OpenWranglerBridge,
  sessionId: string,
  revision: number,
  mode: SessionMode,
  viewState: GridViewState,
  options?: BridgeRequestOptions
): Promise<OpenWranglerResponse> {
  const replaceable = validateReplaceableSession(host, delegate, sessionId, revision, {
    stale: (current) =>
      `${sessionModeName(mode)} mode was not opened because the session advanced to revision ${current}.`,
    reconfiguring: (publicId) => `Open Wrangler session ${publicId} is already changing its runtime configuration.`
  });
  if ("error" in replaceable) return replaceable.error;
  const { session } = replaceable;
  if (!canReopenLiveSessionInMode(session, mode)) {
    const action = sessionModeAction(session.metadata);
    return protocolError(
      `${mode}_mode_unavailable`,
      action?.target === mode && action.disabledReason
        ? action.disabledReason
        : `This session cannot be reopened in ${sessionModeName(mode)} mode.`,
      true,
      session.publicId
    );
  }
  const staleOrigin = sessionOriginMismatch(session.openRequest, session.origin);
  if (staleOrigin) return protocolError("invalid_source_origin", staleOrigin, true, session.publicId);

  const runtimeDelegate = session.delegate;
  return runReconfigurationTransaction(host, {
    session,
    delegates: new Set([runtimeDelegate]),
    revision,
    closedMessage: (disposed) =>
      disposed
        ? `The Open Wrangler session coordinator was disposed while ${sessionModeName(mode)} mode was opening.`
        : `Open Wrangler session ${session.publicId} closed while ${sessionModeName(mode)} mode was opening.`,
    staleMessage: (current) =>
      `${sessionModeName(mode)} mode was not opened because the session advanced to revision ${current}.`,
    isPublished: (response) => response.kind === "sessionOpened",
    onAfterWait: () => {
      const originMismatch = sessionOriginMismatch(session.openRequest, session.origin);
      return originMismatch
        ? protocolError("invalid_source_origin", originMismatch, true, session.publicId)
        : undefined;
    },
    run: () => {
      const nextViewState = reconcileViewingState(
        { ...viewState, filterModel: session.metadata.filterModel },
        session.metadata
      );
      return host.serializeSessionEstablishment(runtimeDelegate, () =>
        host.runtimeReconfigurer.reopenLiveSessionInMode(
          session,
          mode,
          nextViewState,
          options,
          host.runtimeReconfigurationHooks(session)
        )
      );
    }
  });
}
