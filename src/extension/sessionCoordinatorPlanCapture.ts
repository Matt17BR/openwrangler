import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import type { ErrorResponse, SessionSource } from "../shared/protocol";
import { isReadOnlySource } from "../shared/protocol";
import { isRecipeBackend, type RecipePlan } from "../shared/recipes";
import type { FilePlanColumnMappingChooser, FilePlanOpenContext, OpenWranglerBridge } from "./dataBridge";
import { assertSeparateSessionSource, captureExportSourceProtection } from "./files/safeFileExport";
import { isFileDataBackend } from "./pythonEnvironmentModel";
import { activeSessionSnapshot, type ActiveSessionSnapshot } from "./sessionCoordinatorState";
import { sessionSourceFileUris } from "./sessionOrigin";
import { persistedSessionState } from "./sessionPersistence";
import type { SessionPersistenceStore } from "./sessionPersistenceStore";
import { protocolError } from "./sessionResponseCommitter";
import type { InitialFilePlan, RuntimeEstablishedSession } from "./sessionRuntimeEstablisher";
import { gridState } from "./sessionRuntimeStateRestorer";

export interface SessionPlanCaptureHost {
  readonly activeSessionId: string | undefined;
  readonly sessions: ReadonlyMap<string, RuntimeEstablishedSession>;
  readonly persistence: SessionPersistenceStore;
  isLiveSession(session: RuntimeEstablishedSession): boolean;
  ownerDelegate(session: RuntimeEstablishedSession): OpenWranglerBridge | undefined;
  createPlanBridge(targetDelegate: OpenWranglerBridge, plan: InitialFilePlan): OpenWranglerBridge;
  fireActiveSession(snapshot: ActiveSessionSnapshot): void;
}

export function sessionReadyForReuse(session: RuntimeEstablishedSession): boolean {
  const state = session.scheduler.snapshot();
  return (
    !session.closing &&
    !session.reconfiguring &&
    !session.recoveryRequired &&
    !session.runtimeSettlementBarrier &&
    !state.activeForegroundOperation &&
    state.interactiveQueueLength === 0 &&
    !state.terminalOperation
  );
}

export function captureActiveFilePlan(
  host: SessionPlanCaptureHost,
  chooseColumnMapping: FilePlanColumnMappingChooser
): FilePlanOpenContext | ErrorResponse {
  const session = host.activeSessionId ? host.sessions.get(host.activeSessionId) : undefined;
  if (
    !session ||
    !host.isLiveSession(session) ||
    session.openRequest.source.kind !== "file" ||
    (!isFileDataBackend(session.metadata.backend) && session.metadata.backend !== "r") ||
    session.metadata.mode !== "editing" ||
    !session.metadata.capabilities.editable ||
    session.metadata.steps.length === 0 ||
    session.metadata.draftStep ||
    session.metadata.steps.some((step) => step.kind === "customCode" || step.kind === "sqlQuery") ||
    !session.sourceSchema
  )
    return protocolError(
      "file_plan_unavailable",
      "Open a file with confirmed built-in cleaning steps and no draft before reusing its plan. Custom Code, SQL queries, and notebook plans are not supported.",
      true
    );
  if (session.copiedPlanPending)
    return protocolError("file_plan_unavailable", "Keep the copied plan before using it on another file.", true);
  if (!vscode.workspace.isTrusted)
    return protocolError("workspace_untrusted", "Trust this workspace before reusing a cleaning plan.", true);
  const names = session.sourceSchema.map((column) => column.name);
  if (names.some((name) => name.length === 0) || new Set(names).size !== names.length)
    return protocolError(
      "file_plan_ambiguous_schema",
      "Plan reuse requires unique, non-empty source column names.",
      true
    );
  const { delegate, runtimeId, runtimeRevision, publicRevision, openRequest, sourceSchema } = session;
  const ready = (): boolean => sessionReadyForReuse(session);
  if (!ready())
    return protocolError("file_plan_busy", "Wait for the current file operation to finish, then reuse its plan.", true);
  const runtimeIsCurrent = delegate.captureFileSessionOwner?.(runtimeId);
  if (!runtimeIsCurrent?.())
    return protocolError(
      "file_plan_runtime_unavailable",
      "The runtime that supplied this plan is no longer available. Reopen the original file before reusing its plan.",
      true
    );
  const backend = session.metadata.backend;
  let target: SessionSource | undefined;
  const plan: InitialFilePlan = {
    backend,
    ...(backend === "r" ? { rLibrary: session.metadata.rLibrary } : {}),
    importOptions: structuredClone(openRequest.source.importOptions),
    sourceSchema: structuredClone(sourceSchema),
    steps: structuredClone(session.metadata.steps),
    chooseColumnMapping,
    isCurrent: () =>
      vscode.workspace.isTrusted &&
      host.isLiveSession(session) &&
      runtimeIsCurrent() &&
      ready() &&
      session.delegate === delegate &&
      session.runtimeId === runtimeId &&
      session.runtimeRevision === runtimeRevision &&
      session.publicRevision === publicRevision &&
      session.openRequest === openRequest &&
      session.sourceSchema === sourceSchema,
    assertTargetAvailable: async (source, protection) => {
      if (target && !isDeepStrictEqual(target, source)) throw new Error("The selected target changed.");
      target ??= structuredClone(source);
      for (const other of host.sessions.values()) {
        if (other.openRequest.source.kind !== "file") continue;
        const otherProtection = await captureExportSourceProtection(
          sessionSourceFileUris(other.openRequest.source),
          other.sourceProtection
        );
        assertSeparateSessionSource(protection, otherProtection);
      }
    }
  };
  return {
    backend,
    ...(backend === "r" ? { rLibrary: plan.rLibrary } : {}),
    importOptions: structuredClone(plan.importOptions),
    isCurrent: plan.isCurrent,
    createBridge: (targetDelegate) => {
      if (!plan.isCurrent()) throw new Error("The session that supplied this plan changed. Capture its plan again.");
      if (backend === "r" ? !targetDelegate || targetDelegate === delegate : targetDelegate !== undefined)
        throw new Error("The copied plan requires its own matching target runtime.");
      return host.createPlanBridge(targetDelegate ?? delegate, plan);
    }
  };
}

export function captureRecipePlan(
  host: SessionPlanCaptureHost,
  allowNonFile: boolean,
  allowCopiedPlan: boolean
): RecipePlan | ErrorResponse {
  const session = host.activeSessionId ? host.sessions.get(host.activeSessionId) : undefined;
  if (!session || !host.isLiveSession(session))
    return protocolError(
      "recipe_unavailable",
      "Open a file with confirmed built-in cleaning steps and no draft before saving a recipe. Custom Code, SQL queries, and notebook plans are not supported.",
      true
    );
  const backend = session.metadata.backend;
  const sourceSchema = session.sourceSchema;
  const source = session.openRequest.source;
  if (
    (!allowNonFile && source.kind !== "file") ||
    (source.kind === "file" && isReadOnlySource(source)) ||
    !isRecipeBackend(backend) ||
    session.metadata.mode !== "editing" ||
    !session.metadata.capabilities.editable ||
    session.metadata.steps.length === 0 ||
    session.metadata.draftStep ||
    session.metadata.steps.some((step) => step.kind === "customCode" || step.kind === "sqlQuery") ||
    !sourceSchema
  )
    return protocolError(
      "recipe_unavailable",
      "Open a file with confirmed built-in cleaning steps and no draft before saving a recipe. Custom Code, SQL queries, and notebook plans are not supported.",
      true
    );
  if (session.copiedPlanPending && !allowCopiedPlan)
    return protocolError("recipe_unavailable", "Keep the copied plan before saving it as a recipe.", true);
  if (!vscode.workspace.isTrusted)
    return protocolError(
      "workspace_untrusted",
      "Trust this workspace before saving a cleaning plan as a recipe.",
      true
    );
  const names = sourceSchema.map((column) => column.name);
  if (names.some((name) => name.length === 0) || new Set(names).size !== names.length)
    return protocolError(
      "recipe_ambiguous_schema",
      "A saved recipe requires unique, non-empty source column names.",
      true
    );
  if (!sessionReadyForReuse(session))
    return protocolError(
      "file_plan_busy",
      "Wait for the current file operation to finish, then save its plan as a recipe.",
      true
    );
  return {
    backend,
    ...(backend === "r" ? { rLibrary: session.metadata.rLibrary ?? "base" } : {}),
    sourceSchema: structuredClone(sourceSchema),
    steps: structuredClone([...session.metadata.steps])
  };
}

export async function keepCopiedPlan(
  host: SessionPlanCaptureHost,
  delegate: OpenWranglerBridge,
  sessionId: string
): Promise<ErrorResponse | undefined> {
  const session = host.sessions.get(sessionId);
  if (!session || host.ownerDelegate(session) !== delegate)
    return protocolError("unknown_session", `Unknown Open Wrangler session: ${sessionId}`, true);
  if (!session.copiedPlanPending) return undefined;
  if (!vscode.workspace.isTrusted)
    return protocolError("workspace_untrusted", "Trust this workspace before keeping a copied plan.", true, sessionId);
  const { runtimeId, publicRevision, openRequest } = session;
  const overwrite = session.copiedPlanOverwrite === true;
  const isCurrent = (): boolean =>
    host.isLiveSession(session) &&
    !session.closing &&
    !session.reconfiguring &&
    !session.recoveryRequired &&
    session.copiedPlanPending === true &&
    session.copiedPlanOverwrite === (overwrite || undefined) &&
    session.runtimeId === runtimeId &&
    session.publicRevision === publicRevision &&
    session.openRequest === openRequest;
  if (!isCurrent())
    return protocolError(
      "copied_plan_busy",
      "Wait for the copied plan to finish updating, then keep it.",
      true,
      sessionId
    );
  const saved = await host.persistence.commitRuntimeReplacement(
    openRequest.source,
    persistedSessionState(session.metadata, gridState(session.viewState)),
    isCurrent,
    () => {
      session.copiedPlanPending = false;
      delete session.copiedPlanOverwrite;
      return () => {
        if (!host.isLiveSession(session) || session.runtimeId !== runtimeId) return false;
        session.copiedPlanPending = true;
        if (overwrite) session.copiedPlanOverwrite = true;
        return true;
      };
    },
    { requireAbsent: !overwrite }
  );
  if (saved.kind === "committed") {
    if (host.activeSessionId === session.publicId) host.fireActiveSession(activeSessionSnapshot(session));
    return undefined;
  }
  if (saved.kind === "unavailable")
    return protocolError(
      "persistence_unavailable",
      "Open Wrangler could not save the copied plan. Retry after workspace storage is available.",
      true,
      sessionId
    );
  return isCurrent()
    ? protocolError(
        "file_plan_target_changed",
        `${openRequest.source.label} now has other saved Open Wrangler work, so the copied plan was not saved. Discard this copy to keep that work.`,
        true,
        sessionId
      )
    : protocolError("copied_plan_busy", "Wait for the copied plan to finish updating, then keep it.", true, sessionId);
}
