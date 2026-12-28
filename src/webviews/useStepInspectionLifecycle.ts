import { useCallback, useMemo, useRef, useState, type MutableRefObject } from "react";
import type {
  CancelledResponse,
  ErrorResponse,
  LiveGridPage,
  SessionMetadata,
  StepInspectionResponse
} from "../shared/protocol";
import type { GridViewState } from "../shared/viewState";
import {
  columnWindowFromPage,
  type ColumnWindow,
  type PendingPageRequest,
  type PendingStepInspection
} from "./appState";
import { useRefState } from "./useRefState";
import { vscode } from "./vscodeApi";

export interface StepInspectionResultMessage {
  readonly kind: "stepInspectionResult";
  readonly stepId: string;
  readonly offset: number;
  readonly limit: number;
  readonly columnOffset: number;
  readonly columnLimit: number;
  readonly response: StepInspectionResponse | ErrorResponse | CancelledResponse;
}

export interface UseStepInspectionLifecycleOptions {
  metadata: SessionMetadata | undefined;
  metadataRef: MutableRefObject<SessionMetadata | undefined>;
  page: LiveGridPage | undefined;
  gridViewState: GridViewState;
  pageSize: number;
  initialColumnWindow: ColumnWindow;
  confirmedColumnWindow: MutableRefObject<ColumnWindow>;
  foregroundRequest: MutableRefObject<"mutation" | { kind: "page"; viewRequestId: string } | undefined>;
  latestPageRequest: MutableRefObject<PendingPageRequest | undefined>;
  isStepInspectingRef: MutableRefObject<boolean>;
  onClearEditStepIntent: () => void;
  onSetProjectionLoading: (loading: boolean) => void;
  onForegroundError: (message: string) => void;
  onSuspendProfiling: () => void;
  onResumeProfiling: () => void;
  onCloseSidePanelWithoutFocusRestore: () => void;
}

export function useStepInspectionLifecycle({
  metadata,
  metadataRef,
  page,
  gridViewState,
  pageSize,
  initialColumnWindow,
  confirmedColumnWindow,
  foregroundRequest,
  latestPageRequest,
  isStepInspectingRef,
  onClearEditStepIntent,
  onSetProjectionLoading,
  onForegroundError,
  onSuspendProfiling,
  onResumeProfiling,
  onCloseSidePanelWithoutFocusRestore
}: UseStepInspectionLifecycleOptions) {
  const [stepInspection, storeStepInspection, stepInspectionRef] = useRefState<StepInspectionResponse | undefined>(
    undefined
  );
  const [pendingStepInspection, storePendingStepInspection, pendingStepInspectionRef] = useRefState<
    PendingStepInspection | undefined
  >(undefined);
  const [stepInspectionTarget, storeStepInspectionTargetState, stepInspectionTargetRef] = useRefState<
    PendingStepInspection | undefined
  >(undefined);
  const storeStepInspectionTarget = useCallback(
    (next: PendingStepInspection | undefined) => {
      isStepInspectingRef.current = next !== undefined;
      storeStepInspectionTargetState(next);
    },
    [isStepInspectingRef, storeStepInspectionTargetState]
  );
  const [stepInspectionError, setStepInspectionError] = useState<string | undefined>();
  const inspectionColumnWindow = useRef<ColumnWindow>(initialColumnWindow);

  const resetStepInspection = useCallback(
    (columnWindow?: ColumnWindow) => {
      storePendingStepInspection(undefined);
      storeStepInspection(undefined);
      storeStepInspectionTarget(undefined);
      setStepInspectionError(undefined);
      if (columnWindow) inspectionColumnWindow.current = columnWindow;
    },
    [storePendingStepInspection, storeStepInspection, storeStepInspectionTarget]
  );

  const clearStepInspection = useCallback(
    (notifyHost = true, resumeProfiling = true) => {
      onClearEditStepIntent();
      storePendingStepInspection(undefined);
      storeStepInspection(undefined);
      storeStepInspectionTarget(undefined);
      inspectionColumnWindow.current = { ...confirmedColumnWindow.current };
      onSetProjectionLoading(false);
      setStepInspectionError(undefined);
      if (notifyHost) vscode.postMessage({ kind: "clearStepInspection" });
      if (resumeProfiling) onResumeProfiling();
    },
    [
      confirmedColumnWindow,
      onClearEditStepIntent,
      onResumeProfiling,
      onSetProjectionLoading,
      storePendingStepInspection,
      storeStepInspection,
      storeStepInspectionTarget
    ]
  );

  const requestStepInspection = useCallback(
    (
      stepId: string,
      offset = 0,
      columnWindow = inspectionColumnWindow.current,
      reason: PendingStepInspection["reason"] = "selection"
    ) => {
      const currentMetadata = metadataRef.current;
      if (foregroundRequest.current) {
        if (latestPageRequest.current?.reason === "projection") {
          onForegroundError("Wait for the visible columns to finish loading before inspecting a cleaning step.");
        }
        return;
      }
      if (!currentMetadata?.steps.some((step) => step.id === stepId)) {
        return;
      }
      const previousTarget = stepInspectionTargetRef.current;
      const requestedWindow =
        previousTarget?.stepId !== stepId && reason === "selection" ? confirmedColumnWindow.current : columnWindow;
      const normalizedWindow = {
        offset: Math.max(0, Math.floor(requestedWindow.offset)),
        limit: Math.max(1, Math.min(256, Math.floor(requestedWindow.limit)))
      };
      inspectionColumnWindow.current = normalizedWindow;
      const pending: PendingStepInspection = { stepId, offset, columnWindow: normalizedWindow, reason };
      storeStepInspectionTarget(pending);
      storePendingStepInspection(pending);
      onSetProjectionLoading(reason === "projection");
      if (stepInspectionRef.current?.stepId !== stepId) storeStepInspection(undefined);
      setStepInspectionError(undefined);
      onSuspendProfiling();
      onCloseSidePanelWithoutFocusRestore();
      vscode.postMessage({
        kind: "runtimeRequest",
        request: {
          kind: "inspectStep",
          stepId,
          offset,
          limit: pageSize,
          columnOffset: normalizedWindow.offset,
          columnLimit: normalizedWindow.limit
        }
      });
    },
    [
      confirmedColumnWindow,
      foregroundRequest,
      latestPageRequest,
      metadataRef,
      onCloseSidePanelWithoutFocusRestore,
      onForegroundError,
      onSetProjectionLoading,
      onSuspendProfiling,
      pageSize,
      stepInspectionRef,
      stepInspectionTargetRef,
      storePendingStepInspection,
      storeStepInspection,
      storeStepInspectionTarget
    ]
  );

  const handleStepInspectionCleared = useCallback(
    (resumeProfiling: boolean) => {
      if (stepInspectionTargetRef.current || pendingStepInspectionRef.current || stepInspectionRef.current) {
        clearStepInspection(false, resumeProfiling);
      }
    },
    [clearStepInspection, pendingStepInspectionRef, stepInspectionRef, stepInspectionTargetRef]
  );

  const handleStepInspectionResult = useCallback(
    (response: StepInspectionResultMessage) => {
      const pending = pendingStepInspectionRef.current;
      if (
        !pending ||
        pending.stepId !== response.stepId ||
        pending.offset !== response.offset ||
        pageSize !== response.limit ||
        pending.columnWindow.offset !== response.columnOffset ||
        pending.columnWindow.limit !== response.columnLimit
      ) {
        return;
      }
      storePendingStepInspection(undefined);
      onSetProjectionLoading(false);
      const result = response.response;
      if (result.kind === "error") {
        setStepInspectionError(result.message);
        return;
      }
      if (result.kind === "cancelled") {
        setStepInspectionError(
          "Loading the step was cancelled. Your confirmed data is unchanged. Choose Show confirmed data, then select the step again."
        );
        return;
      }
      const currentMetadata = metadataRef.current;
      if (
        result.stepId !== response.stepId ||
        result.revision !== currentMetadata?.revision ||
        result.inputPage.offset !== response.offset ||
        result.outputPage.offset !== response.offset
      ) {
        setStepInspectionError(
          "Open Wrangler could not safely show the step. Your confirmed data is unchanged. Choose Show confirmed data, then select the step again."
        );
        return;
      }
      inspectionColumnWindow.current = columnWindowFromPage(
        { ...currentMetadata, schema: result.outputSchema },
        result.outputPage,
        pending.columnWindow
      );
      storeStepInspection(result);
      setStepInspectionError(undefined);
    },
    [
      metadataRef,
      onSetProjectionLoading,
      pageSize,
      pendingStepInspectionRef,
      storePendingStepInspection,
      storeStepInspection
    ]
  );

  const inspectionMode = Boolean(stepInspectionTarget);
  const displayMetadata = useMemo<SessionMetadata | undefined>(() => {
    if (!metadata || !stepInspection) return metadata;
    const shape = { rows: stepInspection.outputPage.totalRows, columns: stepInspection.outputSchema.length };
    return {
      ...metadata,
      shape,
      filteredShape: shape,
      schema: stepInspection.outputSchema,
      ...(metadata.backend === "pandas" ? { rowAxis: stepInspection.outputRowAxis } : {})
    };
  }, [metadata, stepInspection]);

  const displayPage = inspectionMode
    ? pendingStepInspection?.reason === "selection" || pendingStepInspection?.reason === "row"
      ? undefined
      : stepInspection?.outputPage
    : page;

  const selectedInspectionStep = metadata?.steps.find((step) => step.id === stepInspectionTarget?.stepId);

  const inspectionGridViewState = useMemo<GridViewState>(() => {
    const columnIds = new Set(stepInspection?.outputSchema.map((column) => column.id) ?? []);
    const columnOrder = gridViewState.columnOrder?.filter((columnId) => columnIds.has(columnId));
    const pinnedColumnIds = gridViewState.pinnedColumnIds?.filter((columnId) => columnIds.has(columnId));
    return {
      columnWidths: new Map([...gridViewState.columnWidths].filter(([columnId]) => columnIds.has(columnId))),
      ...(columnOrder && columnOrder.length > 0 ? { columnOrder } : {}),
      ...(pinnedColumnIds && pinnedColumnIds.length > 0 ? { pinnedColumnIds } : {}),
      viewport: {
        firstVisibleRow: stepInspection?.outputPage.offset ?? stepInspectionTarget?.offset ?? 0,
        scrollLeft: gridViewState.viewport.scrollLeft
      }
    };
  }, [
    gridViewState.columnOrder,
    gridViewState.columnWidths,
    gridViewState.pinnedColumnIds,
    gridViewState.viewport.scrollLeft,
    stepInspection,
    stepInspectionTarget
  ]);

  return {
    stepInspection,
    stepInspectionRef,
    pendingStepInspection,
    pendingStepInspectionRef,
    stepInspectionTarget,
    stepInspectionTargetRef,
    stepInspectionError,
    inspectionColumnWindowRef: inspectionColumnWindow,
    inspectionMode,
    displayMetadata,
    displayPage,
    selectedInspectionStep,
    inspectionGridViewState,
    resetStepInspection,
    clearStepInspection,
    requestStepInspection,
    handleStepInspectionCleared,
    handleStepInspectionResult
  };
}
