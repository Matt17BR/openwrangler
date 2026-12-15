import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import type { ReplaceMatchesTransformStep, SessionMetadata } from "../shared/protocol";
import { dataBackendLabel } from "../shared/protocol";
import { canStartOperation, supportsOperation } from "../shared/operations";
import { cleaningUnavailableReason, sessionModeAction } from "../shared/sessionMode";
import { findReplaceStep } from "./grid/findReplaceStep";
import type {
  GridFindQuery,
  GridFindRequest,
  GridFindSettlement,
  GridReplaceAvailability,
  GridReplaceRequest
} from "./grid/useGridFind";
import type { ConfirmedView, PendingStepInspection } from "./appState";
import { vscode } from "./vscodeApi";

export interface UseFindAndReplaceLifecycleOptions {
  metadata: SessionMetadata | undefined;
  metadataRef: MutableRefObject<SessionMetadata | undefined>;
  activeViewContextId: string;
  operationOpen: boolean;
  inspectionMode: boolean;
  loading: boolean;
  mutationPending: boolean;
  projectionLoading: boolean;
  importOptionsPending: boolean;
  copiedPlanPending: boolean;
  copiedPlanPendingRef: MutableRefObject<boolean>;
  sessionModeChangePending: boolean;
  stepInspectionTargetRef: MutableRefObject<PendingStepInspection | undefined>;
  foregroundRequest: MutableRefObject<"mutation" | { kind: "page"; viewRequestId: string } | undefined>;
  nextViewRequestId: () => string;
  readConfirmedView: () => { metadata: SessionMetadata; view: ConfirmedView } | undefined;
  previewStep: (step: ReplaceMatchesTransformStep) => void;
  applyDraft: () => void;
  requestSessionModeChange: (target: "viewing" | "editing", trigger: HTMLButtonElement) => void;
  onError: (message: string) => void;
}

export function useFindAndReplaceLifecycle({
  metadata,
  metadataRef,
  activeViewContextId,
  operationOpen,
  inspectionMode,
  loading,
  mutationPending,
  projectionLoading,
  importOptionsPending,
  copiedPlanPending,
  copiedPlanPendingRef,
  sessionModeChangePending,
  stepInspectionTargetRef,
  foregroundRequest,
  nextViewRequestId,
  readConfirmedView,
  previewStep,
  applyDraft,
  requestSessionModeChange,
  onError
}: UseFindAndReplaceLifecycleOptions) {
  const [findRequest, setFindRequest] = useState<GridFindRequest | undefined>();
  const requestFindRef = useRef<(action: GridFindRequest["action"]) => boolean>(() => false);
  const findRequestIds = useRef(new Set<string>());
  // The draft the find bar previewed, which its next Replace applies before previewing another.
  const [findReplaceDraftId, setFindReplaceDraftId] = useState<string | undefined>();
  const queuedFindReplaceRef = useRef<
    { step: ReplaceMatchesTransformStep; sessionId: string; appliedStepId: string } | undefined
  >(undefined);
  const findReplaceAdvance = useRef<string | undefined>(undefined);
  const findReplaceSequence = useRef(0);
  const previewFindReplaceRef = useRef<(step: ReplaceMatchesTransformStep) => void>(() => undefined);
  const pendingFind = useRef<{ viewRequestId: string; settle(settlement: GridFindSettlement): void }>(undefined);

  useEffect(() => {
    requestFindRef.current = (action) => {
      if (operationOpen || !metadataRef.current || stepInspectionTargetRef.current) return false;
      setFindRequest((current) => ({ action, requestId: (current?.requestId ?? 0) + 1 }));
      return true;
    };
  }, [metadataRef, operationOpen, stepInspectionTargetRef]);

  const settleFindMessage = useCallback(
    (message: { kind: "cellsFound" | "error" | "cancelled"; viewRequestId?: string } & GridFindSettlement): boolean => {
      if (message.viewRequestId === undefined || !findRequestIds.current.delete(message.viewRequestId)) {
        return false;
      }
      const pending = pendingFind.current;
      if (pending?.viewRequestId === message.viewRequestId) {
        pendingFind.current = undefined;
        pending.settle(message);
      }
      return true;
    },
    []
  );

  const findCells = useCallback(
    (query: GridFindQuery): Promise<GridFindSettlement> => {
      const current = readConfirmedView();
      if (!current) return Promise.resolve({ kind: "cancelled", targetRequestId: "find" });
      const viewRequestId = nextViewRequestId();
      return new Promise((resolve) => {
        const superseded = pendingFind.current;
        superseded?.settle({ kind: "cancelled", targetRequestId: "find", viewRequestId: superseded.viewRequestId });
        findRequestIds.current.add(viewRequestId);
        pendingFind.current = { viewRequestId, settle: resolve };
        vscode.postMessage({
          kind: "runtimeRequest",
          viewContextId: current.view.viewContextId,
          request: { kind: "findCells", viewRequestId, filterModel: current.metadata.filterModel, ...query }
        });
      });
    },
    [nextViewRequestId, readConfirmedView]
  );

  useEffect(() => {
    const requestIds = findRequestIds.current;
    return () => {
      const pending = pendingFind.current;
      pendingFind.current = undefined;
      requestIds.clear();
      pending?.settle({ kind: "cancelled", targetRequestId: "find", viewRequestId: pending.viewRequestId });
    };
  }, [activeViewContextId]);

  const previewFindReplace = (step: ReplaceMatchesTransformStep) => {
    setFindReplaceDraftId(step.id);
    findReplaceAdvance.current = step.id;
    previewStep(step);
  };
  useEffect(() => {
    previewFindReplaceRef.current = previewFindReplace;
  });

  const replaceFromFind = (request: GridReplaceRequest) => {
    const current = metadataRef.current;
    if (!current || copiedPlanPendingRef.current || stepInspectionTargetRef.current || queuedFindReplaceRef.current)
      return;
    const pending = current.draftStep;
    if (pending ? pending.id !== findReplaceDraftId : !canStartOperation(current, "replaceMatches")) return;
    findReplaceSequence.current += 1;
    const built = findReplaceStep({
      id: `replaceMatches-${Date.now().toString(36)}-${findReplaceSequence.current.toString(36)}`,
      schema: current.schema,
      backend: current.backend,
      options: request.criteria,
      replacement: request.replacement,
      scope: request.criteria.scope,
      ...(request.cell ? { cell: request.cell } : {})
    });
    if ("error" in built) {
      onError(built.error);
      return;
    }
    if (!pending) {
      previewFindReplace(built.step);
      return;
    }
    queuedFindReplaceRef.current = { step: built.step, sessionId: current.sessionId, appliedStepId: pending.id };
    applyDraft();
  };

  useEffect(() => {
    const queued = queuedFindReplaceRef.current;
    if (!queued || loading || mutationPending || projectionLoading || importOptionsPending) return;
    if (foregroundRequest.current) return;
    queuedFindReplaceRef.current = undefined;
    const current = metadataRef.current;
    // A failed apply leaves its draft in place, so the queued Replace is dropped with the error.
    if (
      current?.sessionId !== queued.sessionId ||
      current.draftStep !== undefined ||
      current.steps.at(-1)?.id !== queued.appliedStepId
    )
      return;
    previewFindReplaceRef.current(queued.step);
  }, [foregroundRequest, importOptionsPending, loading, metadata, metadataRef, mutationPending, projectionLoading]);

  useEffect(() => {
    const awaited = findReplaceAdvance.current;
    if (awaited === undefined || loading || metadata?.draftStep?.id !== awaited) return;
    findReplaceAdvance.current = undefined;
    setFindRequest((current) => ({ action: "advance", requestId: (current?.requestId ?? 0) + 1 }));
  }, [loading, metadata]);

  const replaceAvailability = ((): GridReplaceAvailability | undefined => {
    if (!metadata || inspectionMode) return undefined;
    if (metadata.mode !== "editing") {
      return sessionModeAction(metadata)?.target === "editing"
        ? {
            kind: "switch",
            busy: sessionModeChangePending,
            switchToEditing: (trigger) => requestSessionModeChange("editing", trigger)
          }
        : { kind: "unavailable", reason: cleaningUnavailableReason(metadata) };
    }
    if (!supportsOperation(metadata.capabilities, "replaceMatches")) {
      return {
        kind: "unavailable",
        reason: `Replace is unavailable for ${dataBackendLabel(metadata.backend)} dataframes.`
      };
    }
    if (metadata.draftStep && metadata.draftStep.id !== findReplaceDraftId) {
      return { kind: "unavailable", reason: "Apply or discard the current draft to replace." };
    }
    return {
      kind: "ready",
      busy: loading || mutationPending || projectionLoading || importOptionsPending || copiedPlanPending
    };
  })();

  return {
    findRequest,
    requestFindRef,
    findCells,
    settleFindMessage,
    replaceFromFind,
    replaceAvailability
  };
}
