import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { LookupFile, SessionMetadata, StepInspectionResponse, TransformStep } from "../shared/protocol";
import type { FilterModel } from "../shared/filterModel";
import { canEditLatestStep, canStartOperation, supportsOperation } from "../shared/operations";
import { cleaningUnavailableReason } from "../shared/sessionMode";
import {
  arrangeGridColumns,
  gridColumnOrderDiffersFromSchema,
  normalizePinnedColumnIds,
  reconcileGridColumnOrder
} from "../shared/gridColumns";
import type { GridViewState } from "../shared/viewState";
import type { FilterBarRequestLifecycle } from "./filters/ActiveFilterBar";
import {
  buildPromotedFilterStep,
  buildPromotedSortStep,
  promotedViewHasRule,
  type PromotedViewKind
} from "./filters/viewPromotion";
import type { OperationDialogPayload } from "./operationDialogLifecycle";
import { vscode } from "./vscodeApi";
import {
  withoutDatasetStats,
  type ColumnWindow,
  type ConfirmedViewState,
  type ForegroundError,
  type MutationSnapshot,
  type OperationIntent,
  type OperationPreviewContext,
  type PendingPageRequest,
  type PendingStepInspection,
  type QueuedOperationIntent,
  type QueuedStepSelection
} from "./appState";

let lastPromotedStepSequence = 0;

function nextLocalStepId(kind: string): string {
  lastPromotedStepSequence += 1;
  return `${kind}-${Date.now().toString(36)}-${lastPromotedStepSequence.toString(36)}`;
}

export interface UseAppCleaningActionsOptions {
  readonly pageSize: number;
  readonly metadataRef: MutableRefObject<SessionMetadata | undefined>;
  readonly filterModelRef: MutableRefObject<FilterModel>;
  readonly gridViewStateRef: MutableRefObject<GridViewState>;
  readonly copiedPlanPendingRef: MutableRefObject<boolean>;
  readonly foregroundRequestRef: MutableRefObject<"mutation" | { kind: "page"; viewRequestId: string } | undefined>;
  readonly latestPageRequestRef: MutableRefObject<PendingPageRequest | undefined>;
  readonly mutationSnapshotRef: MutableRefObject<MutationSnapshot | undefined>;
  readonly desiredColumnWindowRef: MutableRefObject<ColumnWindow>;
  readonly planActionReturnFocusRef: MutableRefObject<HTMLButtonElement | null>;
  readonly pendingPromotedViewRef: MutableRefObject<{ stepId: string; kind: PromotedViewKind } | undefined>;
  readonly stepInspection: StepInspectionResponse | undefined;
  readonly stepInspectionRef: MutableRefObject<StepInspectionResponse | undefined>;
  readonly stepInspectionTargetRef: MutableRefObject<{ stepId: string } | undefined>;
  readonly pendingStepInspection: PendingStepInspection | undefined;
  readonly pendingStepInspectionRef: MutableRefObject<PendingStepInspection | undefined>;
  readonly stepInspectionError: string | undefined;
  readonly operationDialog: OperationDialogPayload | undefined;
  readonly loading: boolean;
  readonly mutationPending: boolean;
  readonly projectionLoading: boolean;
  readonly importOptionsPending: boolean;
  readonly queuedOperationIntent: QueuedOperationIntent | undefined;
  readonly queuedStepSelection: QueuedStepSelection | undefined;
  readonly isImportOptionsPending: () => boolean;
  readonly nextViewRequestId: () => string;
  readonly captureConfirmedViewState: () => ConfirmedViewState | undefined;
  readonly clearStepInspection: (notifyHost?: boolean, resumeProfiling?: boolean) => void;
  readonly requestStepInspection: (stepId: string) => void;
  readonly flushGridViewState: () => void;
  readonly publishGridViewState: (state: GridViewState) => void;
  readonly resetViewProfiling: () => void;
  readonly storeMetadata: (next: SessionMetadata | undefined) => void;
  readonly storeFailedPageRequest: (next: PendingPageRequest | undefined) => void;
  readonly setForegroundError: Dispatch<SetStateAction<ForegroundError | undefined>>;
  readonly setPageRequestLifecycle: Dispatch<
    SetStateAction<FilterBarRequestLifecycle & { pendingViewContextId?: string }>
  >;
  readonly setMutationPending: Dispatch<SetStateAction<boolean>>;
  readonly setProjectionLoading: Dispatch<SetStateAction<boolean>>;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
  readonly setQueuedOperationIntent: Dispatch<SetStateAction<QueuedOperationIntent | undefined>>;
  readonly setQueuedStepSelection: Dispatch<SetStateAction<QueuedStepSelection | undefined>>;
  readonly clearOperationError: () => void;
  readonly openOperationDialog: (dialog: OperationDialogPayload) => void;
}

export function useAppCleaningActions({
  pageSize,
  metadataRef,
  filterModelRef,
  gridViewStateRef,
  copiedPlanPendingRef,
  foregroundRequestRef,
  latestPageRequestRef,
  mutationSnapshotRef,
  desiredColumnWindowRef,
  planActionReturnFocusRef,
  pendingPromotedViewRef,
  stepInspection,
  stepInspectionRef,
  stepInspectionTargetRef,
  pendingStepInspection,
  pendingStepInspectionRef,
  stepInspectionError,
  operationDialog,
  loading,
  mutationPending,
  projectionLoading,
  importOptionsPending,
  queuedOperationIntent,
  queuedStepSelection,
  isImportOptionsPending,
  nextViewRequestId,
  captureConfirmedViewState,
  clearStepInspection,
  requestStepInspection,
  flushGridViewState,
  publishGridViewState,
  resetViewProfiling,
  storeMetadata,
  storeFailedPageRequest,
  setForegroundError,
  setPageRequestLifecycle,
  setMutationPending,
  setProjectionLoading,
  setLoading,
  setQueuedOperationIntent,
  setQueuedStepSelection,
  clearOperationError,
  openOperationDialog
}: UseAppCleaningActionsOptions) {
  const requestOperationIntent = useCallback(
    (intent: OperationIntent, expectedSessionId?: string, expectedRevision?: number) => {
      const currentMetadata = metadataRef.current;
      const selectedStep =
        intent.action === "editStep"
          ? currentMetadata?.steps.find((step) => step.id === intent.stepId)
          : intent.action === "editLatest"
            ? currentMetadata?.steps.at(-1)
            : undefined;
      const canOpen =
        intent.action === "open"
          ? canStartOperation(currentMetadata, intent.operationKind)
          : intent.action === "editLatest"
            ? canEditLatestStep(currentMetadata)
            : selectedStep !== undefined && canStartOperation(currentMetadata, selectedStep.kind);
      if (
        !currentMetadata ||
        copiedPlanPendingRef.current ||
        (expectedSessionId !== undefined && expectedSessionId !== currentMetadata.sessionId) ||
        (expectedRevision !== undefined && expectedRevision !== currentMetadata.revision) ||
        !canOpen
      ) {
        return;
      }
      if (isImportOptionsPending()) {
        setForegroundError({ message: "Wait for the current import-options change to finish." });
        return;
      }
      const pendingForeground = foregroundRequestRef.current;
      if (pendingForeground === "mutation") {
        setForegroundError({
          message:
            intent.action === "open"
              ? "Wait for the current cleaning operation to finish before adding another step."
              : "Wait for the current cleaning operation to finish before editing a step."
        });
        return;
      }
      if (pendingForeground) {
        const pendingPage = latestPageRequestRef.current;
        if (!pendingPage || pendingPage.viewRequestId !== pendingForeground.viewRequestId) return;
        setQueuedStepSelection(undefined);
        setQueuedOperationIntent({
          ...intent,
          sessionId: currentMetadata.sessionId,
          revision: currentMetadata.revision
        });
        return;
      }
      setQueuedStepSelection(undefined);
      setQueuedOperationIntent(undefined);
      const selectedInputSchema =
        intent.action === "editStep" && stepInspectionRef.current?.stepId === intent.stepId
          ? stepInspectionRef.current.inputSchema
          : undefined;
      if (intent.action === "editStep" && !selectedInputSchema) return;
      if (stepInspectionTargetRef.current) clearStepInspection();
      if (intent.action !== "open" && !selectedStep) return;
      const kind = intent.action === "open" ? intent.operationKind : selectedStep?.kind;
      clearOperationError();
      openOperationDialog({
        ...(kind === undefined ? {} : { kind }),
        ...(selectedStep === undefined ? {} : { editingStep: selectedStep }),
        ...(selectedInputSchema === undefined ? {} : { editingStepInputSchema: selectedInputSchema }),
        ...(intent.action === "open" && intent.initialParams !== undefined
          ? { initialParams: intent.initialParams }
          : {}),
        ...(intent.action === "open" && intent.allowedKinds !== undefined ? { allowedKinds: intent.allowedKinds } : {})
      });
    },
    [
      clearOperationError,
      clearStepInspection,
      copiedPlanPendingRef,
      foregroundRequestRef,
      isImportOptionsPending,
      latestPageRequestRef,
      metadataRef,
      openOperationDialog,
      setForegroundError,
      setQueuedOperationIntent,
      setQueuedStepSelection,
      stepInspectionRef,
      stepInspectionTargetRef
    ]
  );

  const handleLookupFilesDropped = useCallback(
    (files: LookupFile[]) => {
      const currentMetadata = metadataRef.current;
      if (!currentMetadata) return;
      if (files.length !== 1) {
        setForegroundError({
          message:
            files.length === 0
              ? "Drop a CSV, TSV, Parquet, or JSON Lines file onto the grid to append or join rows."
              : "Drop one file at a time to append or join rows."
        });
        return;
      }
      if (currentMetadata.mode !== "editing") {
        setForegroundError({ message: "Switch to Editing before dropping a file to append or join rows." });
        return;
      }
      const availableKinds = (["appendFile", "joinTables"] as const).filter((kind) =>
        supportsOperation(currentMetadata.capabilities, kind)
      );
      if (availableKinds.length === 0) {
        setForegroundError({ message: "This data source cannot append or join rows." });
        return;
      }
      requestOperationIntent({
        action: "open",
        ...(availableKinds.length === 1 ? { operationKind: availableKinds[0] } : { allowedKinds: availableKinds }),
        initialParams: { file: files[0] }
      });
    },
    [metadataRef, requestOperationIntent, setForegroundError]
  );

  const beginMutation = useCallback(
    (form?: OperationPreviewContext, redoViewRequestId?: string): boolean => {
      if (isImportOptionsPending()) {
        setForegroundError({ message: "Wait for the current import-options change to finish." });
        return false;
      }
      if (foregroundRequestRef.current) {
        if (latestPageRequestRef.current?.reason === "projection") {
          setForegroundError({
            message: "Wait for the visible columns to finish loading before changing the cleaning plan."
          });
        } else {
          setForegroundError({
            message: "Wait for the current data request to finish before changing the cleaning plan."
          });
        }
        return false;
      }
      const previous = captureConfirmedViewState();
      if (!previous) {
        setForegroundError({
          message: "Wait for the dataframe view to finish initializing before changing the cleaning plan."
        });
        return false;
      }
      clearStepInspection(false, false);
      flushGridViewState();
      mutationSnapshotRef.current = {
        view: previous,
        ...(form ? { form } : {}),
        ...(redoViewRequestId ? { redoViewRequestId } : {})
      };
      setQueuedOperationIntent(undefined);
      resetViewProfiling();
      storeMetadata(withoutDatasetStats(previous.metadata));
      foregroundRequestRef.current = "mutation";
      setPageRequestLifecycle({});
      setMutationPending(true);
      storeFailedPageRequest(undefined);
      setForegroundError(undefined);
      setProjectionLoading(false);
      setLoading(true);
      return true;
    },
    [
      captureConfirmedViewState,
      clearStepInspection,
      flushGridViewState,
      foregroundRequestRef,
      isImportOptionsPending,
      latestPageRequestRef,
      mutationSnapshotRef,
      resetViewProfiling,
      setForegroundError,
      setLoading,
      setMutationPending,
      setPageRequestLifecycle,
      setProjectionLoading,
      setQueuedOperationIntent,
      storeFailedPageRequest,
      storeMetadata
    ]
  );

  const sendPlanAction = useCallback(
    (action: "applyDraft" | "discardDraft" | "undoStep" | "redoStep", returnTarget?: HTMLButtonElement) => {
      const current = metadataRef.current;
      if (copiedPlanPendingRef.current) return;
      if (action === "redoStep" && (current?.mode !== "editing" || current.draftStep || current.canRedo !== true))
        return;
      const redoViewRequestId = action === "redoStep" ? nextViewRequestId() : undefined;
      if (!beginMutation(undefined, redoViewRequestId)) return;
      planActionReturnFocusRef.current =
        (action === "applyDraft" ||
          action === "discardDraft" ||
          action === "redoStep" ||
          (action === "undoStep" && current?.steps.length === 1 && current.draftStep === undefined)) &&
        returnTarget !== undefined &&
        document.hasFocus() &&
        document.activeElement === returnTarget
          ? returnTarget
          : null;
      const columnWindow = desiredColumnWindowRef.current;
      const draftTarget = metadataRef.current?.draftReplacesStepId;
      const latestStepId = metadataRef.current?.steps.at(-1)?.id;
      if (action === "applyDraft" && draftTarget !== undefined && draftTarget !== latestStepId) {
        vscode.postMessage({
          kind: "rewriteCleaningPlan",
          action,
          stepId: draftTarget,
          offset: 0,
          limit: pageSize,
          columnOffset: columnWindow.offset,
          columnLimit: columnWindow.limit
        });
        return;
      }
      vscode.postMessage({
        kind: "runtimeRequest",
        request: {
          kind: action,
          ...(redoViewRequestId ? { viewRequestId: redoViewRequestId } : {}),
          offset: 0,
          limit: pageSize,
          columnOffset: columnWindow.offset,
          columnLimit: columnWindow.limit
        }
      });
    },
    [
      beginMutation,
      copiedPlanPendingRef,
      desiredColumnWindowRef,
      metadataRef,
      nextViewRequestId,
      pageSize,
      planActionReturnFocusRef
    ]
  );

  const deleteStep = useCallback(
    (stepId: string) => {
      const currentMetadata = metadataRef.current;
      if (
        copiedPlanPendingRef.current ||
        !currentMetadata?.steps.some((step) => step.id === stepId) ||
        !beginMutation()
      )
        return;
      const columnWindow = desiredColumnWindowRef.current;
      vscode.postMessage({
        kind: "rewriteCleaningPlan",
        action: "deleteStep",
        stepId,
        offset: 0,
        limit: pageSize,
        columnOffset: columnWindow.offset,
        columnLimit: columnWindow.limit
      });
    },
    [beginMutation, copiedPlanPendingRef, desiredColumnWindowRef, metadataRef, pageSize]
  );

  const previewStep = useCallback(
    (step: TransformStep, replaceStepId?: string): boolean => {
      if (!supportsOperation(metadataRef.current?.capabilities, step.kind)) {
        setForegroundError({ message: "That cleaning operation is not available for the current dataframe." });
        return false;
      }
      if (!beginMutation(operationDialog ? { dialog: operationDialog, kind: step.kind } : undefined)) return false;
      const columnWindow = desiredColumnWindowRef.current;
      vscode.postMessage({
        kind: "runtimeRequest",
        request: {
          kind: "previewStep",
          step,
          ...(replaceStepId === undefined ? {} : { replaceStepId }),
          offset: 0,
          limit: pageSize,
          columnOffset: columnWindow.offset,
          columnLimit: columnWindow.limit
        }
      });
      return true;
    },
    [beginMutation, desiredColumnWindowRef, metadataRef, operationDialog, pageSize, setForegroundError]
  );

  const stageHealthStep = useCallback(
    (step: TransformStep): void => {
      const current = metadataRef.current;
      if (!current) return;
      if (!canStartOperation(current, step.kind)) {
        setForegroundError({
          message:
            current.draftStep !== undefined
              ? "Apply or discard the current draft before staging another step."
              : current.mode !== "editing"
                ? "Switch to editing mode to stage a draft step."
                : "That cleaning operation is not available for this dataframe."
        });
        return;
      }
      previewStep(step);
    },
    [metadataRef, previewStep, setForegroundError]
  );

  const promoteViewQuery = (kind: PromotedViewKind, expectedSessionId?: string, expectedRevision?: number): void => {
    const currentMetadata = metadataRef.current;
    if (!currentMetadata || copiedPlanPendingRef.current) return;
    if (expectedSessionId !== undefined && expectedSessionId !== currentMetadata.sessionId) return;
    if (expectedRevision !== undefined && expectedRevision !== currentMetadata.revision) return;
    if (operationDialog) {
      setForegroundError({ message: "Close the operation editor before promoting the viewing query." });
      return;
    }
    if (!supportsOperation(currentMetadata.capabilities, kind)) {
      setForegroundError({ message: "That cleaning operation is not available for the current dataframe." });
      return;
    }
    if (!canStartOperation(currentMetadata, kind)) {
      setForegroundError({ message: cleaningUnavailableReason(currentMetadata) });
      return;
    }
    const currentModel = filterModelRef.current;
    if (!promotedViewHasRule(currentModel, kind)) {
      setForegroundError({
        message:
          kind === "filterRows"
            ? "Add a viewing filter before promoting it to a cleaning step."
            : "Add a viewing sort before promoting it to a cleaning step."
      });
      return;
    }
    let step: TransformStep;
    try {
      const stepId = nextLocalStepId(kind);
      step =
        kind === "filterRows"
          ? buildPromotedFilterStep(stepId, currentModel, currentMetadata.schema)
          : buildPromotedSortStep(stepId, currentModel, currentMetadata.schema);
    } catch (error) {
      setForegroundError({ message: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (!previewStep(step)) return;
    pendingPromotedViewRef.current = { stepId: step.id, kind };
  };

  const updateGridColumnOrder = useCallback(
    (columnOrder: readonly string[] | undefined): void => {
      const current = gridViewStateRef.current;
      const currentMetadata = metadataRef.current;
      const reconciled =
        currentMetadata === undefined
          ? columnOrder
          : reconcileGridColumnOrder(
              currentMetadata.schema.map((column) => column.id),
              columnOrder
            );
      publishGridViewState({
        columnWidths: current.columnWidths,
        ...(reconciled === undefined ? {} : { columnOrder: reconciled }),
        ...(current.pinnedColumnIds === undefined ? {} : { pinnedColumnIds: current.pinnedColumnIds }),
        ...(current.selectedColumnId === undefined ? {} : { selectedColumnId: current.selectedColumnId }),
        viewport: current.viewport
      });
    },
    [gridViewStateRef, metadataRef, publishGridViewState]
  );

  const updatePinnedColumnIds = useCallback(
    (pinnedColumnIds: readonly string[] | undefined): void => {
      const current = gridViewStateRef.current;
      const currentMetadata = metadataRef.current;
      const reconciled =
        currentMetadata === undefined
          ? pinnedColumnIds
          : normalizePinnedColumnIds(
              currentMetadata.schema.map((column) => column.id),
              pinnedColumnIds
            );
      publishGridViewState({
        columnWidths: current.columnWidths,
        ...(current.columnOrder === undefined ? {} : { columnOrder: current.columnOrder }),
        ...(reconciled === undefined ? {} : { pinnedColumnIds: reconciled }),
        ...(current.selectedColumnId === undefined ? {} : { selectedColumnId: current.selectedColumnId }),
        viewport: current.viewport
      });
    },
    [gridViewStateRef, metadataRef, publishGridViewState]
  );

  const commitGridColumnOrder = useCallback((): void => {
    const currentMetadata = metadataRef.current;
    if (!currentMetadata || copiedPlanPendingRef.current) return;
    if (operationDialog) {
      setForegroundError({ message: "Close the operation editor before committing the column order." });
      return;
    }
    if (!supportsOperation(currentMetadata.capabilities, "selectColumns")) {
      setForegroundError({ message: "That cleaning operation is not available for the current dataframe." });
      return;
    }
    if (!canStartOperation(currentMetadata, "selectColumns")) {
      setForegroundError({ message: cleaningUnavailableReason(currentMetadata) });
      return;
    }
    const currentViewState = gridViewStateRef.current;
    if (
      !gridColumnOrderDiffersFromSchema(
        currentMetadata.schema,
        currentViewState.columnOrder,
        currentViewState.pinnedColumnIds
      )
    )
      return;
    const orderedColumns = arrangeGridColumns(
      currentMetadata.schema,
      currentViewState.columnOrder,
      currentViewState.pinnedColumnIds
    );
    const columns = orderedColumns.map((column) => ({ id: column.id, name: column.name }));
    const [firstColumn, ...remainingColumns] = columns;
    if (!firstColumn) return;
    const step: TransformStep = {
      id: nextLocalStepId("selectColumns"),
      kind: "selectColumns",
      params: { columns: [firstColumn, ...remainingColumns] }
    };
    previewStep(step);
  }, [copiedPlanPendingRef, gridViewStateRef, metadataRef, operationDialog, previewStep, setForegroundError]);

  useEffect(() => {
    if (
      !queuedOperationIntent ||
      loading ||
      mutationPending ||
      projectionLoading ||
      importOptionsPending ||
      foregroundRequestRef.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (foregroundRequestRef.current || isImportOptionsPending()) return;
      if (queuedOperationIntent.action === "editStep") {
        const currentMetadata = metadataRef.current;
        const selectedStep = currentMetadata?.steps.find((step) => step.id === queuedOperationIntent.stepId);
        if (
          !currentMetadata ||
          currentMetadata.sessionId !== queuedOperationIntent.sessionId ||
          currentMetadata.revision !== queuedOperationIntent.revision ||
          !selectedStep ||
          !canStartOperation(currentMetadata, selectedStep.kind) ||
          (stepInspectionTargetRef.current?.stepId === queuedOperationIntent.stepId && stepInspectionError)
        ) {
          setQueuedOperationIntent(undefined);
          return;
        }
        if (pendingStepInspectionRef.current) return;
        if (stepInspectionRef.current?.stepId !== queuedOperationIntent.stepId) {
          requestStepInspection(queuedOperationIntent.stepId);
          return;
        }
      }
      setQueuedOperationIntent(undefined);
      requestOperationIntent(queuedOperationIntent, queuedOperationIntent.sessionId, queuedOperationIntent.revision);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    foregroundRequestRef,
    importOptionsPending,
    isImportOptionsPending,
    loading,
    metadataRef,
    mutationPending,
    pendingStepInspection,
    pendingStepInspectionRef,
    projectionLoading,
    queuedOperationIntent,
    requestOperationIntent,
    requestStepInspection,
    setQueuedOperationIntent,
    stepInspection,
    stepInspectionError,
    stepInspectionRef,
    stepInspectionTargetRef
  ]);

  useEffect(() => {
    if (
      !queuedStepSelection ||
      loading ||
      mutationPending ||
      projectionLoading ||
      importOptionsPending ||
      foregroundRequestRef.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (foregroundRequestRef.current || isImportOptionsPending()) return;
      setQueuedStepSelection(undefined);
      const currentMetadata = metadataRef.current;
      if (
        !currentMetadata ||
        currentMetadata.sessionId !== queuedStepSelection.sessionId ||
        currentMetadata.revision !== queuedStepSelection.revision
      ) {
        return;
      }
      if (queuedStepSelection.stepId) {
        if (currentMetadata.steps.some((step) => step.id === queuedStepSelection.stepId)) {
          requestStepInspection(queuedStepSelection.stepId);
        }
        return;
      }
      clearStepInspection();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [
    clearStepInspection,
    foregroundRequestRef,
    importOptionsPending,
    isImportOptionsPending,
    loading,
    metadataRef,
    mutationPending,
    projectionLoading,
    queuedStepSelection,
    requestStepInspection,
    setQueuedStepSelection
  ]);

  return {
    beginMutation,
    commitGridColumnOrder,
    deleteStep,
    handleLookupFilesDropped,
    previewStep,
    promoteViewQuery,
    requestOperationIntent,
    sendPlanAction,
    stageHealthStep,
    updateGridColumnOrder,
    updatePinnedColumnIds
  };
}
