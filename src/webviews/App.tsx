import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";
import type { DataDiff, LiveGridPage, LookupFile, SessionMetadata, TransformStep } from "../shared/protocol";
import { dataBackendLabel, supportsAnalyticsCapability, supportsViewingCapability } from "../shared/protocol";
import {
  compactFilterModel,
  emptyFilterModel,
  hasActiveViewQuery,
  prioritizeSortRule,
  replaceViewColumnFilter,
  viewFilterRemovalSignature,
  viewSortModelSignature,
  type FilterModel,
  type ViewFilterRemovalTarget
} from "../shared/filterModel";
import type { SerializedGridViewState } from "../shared/viewState";
import type { SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import { canEditLatestStep, canStartOperation, operationByKind, supportsOperation } from "../shared/operations";
import { cleaningUnavailableReason } from "../shared/sessionMode";
import {
  arrangeGridColumns,
  gridColumnOrderDiffersFromSchema,
  normalizePinnedColumnIds,
  reconcileGridColumnOrder
} from "../shared/gridColumns";
import { ActiveFilterBar, type FilterBarRequestLifecycle } from "./filters/ActiveFilterBar";
import {
  buildPromotedFilterStep,
  buildPromotedSortStep,
  clearPromotedViewRule,
  promotedViewHasRule,
  type PromotedViewKind
} from "./filters/viewPromotion";
import {
  emptyConfirmedFilterHistory,
  latestConfirmedFilterUndo,
  sameConfirmedFilters,
  type ConfirmedFilterHistory
} from "./filters/filterHistory";
import { DataGrid, type VisibleColumnRange } from "./grid/DataGrid";
import { isReplaceShortcut } from "./grid/useGridFind";
import type { SummaryPanelView } from "./summary/SummaryPanel";
import type { ProfileValueMode } from "./profileValueMode";
import { createByExampleSampleRows } from "./operations/byExampleModel";
import { AppToolbar } from "./AppToolbar";
import { AppInsightsDrawer } from "./AppInsightsDrawer";
import { SchemaRail, defaultSchemaRailOpen } from "./SchemaRail";

const OperationBuilder = lazy(() =>
  import("./operations/OperationBuilder").then((module) => ({ default: module.OperationBuilder }))
);
const StepInspectionPanel = lazy(() =>
  import("./StepInspectionPanel").then((module) => ({ default: module.StepInspectionPanel }))
);
import {
  CopiedPlanBanner,
  DraftReviewBanner,
  ForegroundErrorBanner,
  SessionActivityOverlay,
  SessionEmptyState,
  TerminalOpenErrorView
} from "./AppBanners";
import {
  canRestoreFocusTo,
  isEditableKeyboardTarget,
  readWebviewConfig,
  scheduleWebviewFocusRestoration
} from "./appWebviewConfig";
import { useFindAndReplaceLifecycle } from "./useFindAndReplaceLifecycle";
import { useStepInspectionLifecycle } from "./useStepInspectionLifecycle";
import { useRefState } from "./useRefState";
import { vscode } from "./vscodeApi";
import {
  alignedColumnWindow,
  pageCoversColumnWindow,
  sameFilterModel,
  sameFilterRules,
  sameSortRules,
  withoutDatasetStats,
  type ApplyFilterOptions,
  type ColumnRevealRequest,
  type ColumnRevealSynchronization,
  type ColumnWindow,
  type ConfirmedView,
  type ConfirmedViewState,
  type DiffBeforeState,
  type ForegroundError,
  type MutationSnapshot,
  type OperationIntent,
  type OperationPreviewContext,
  type PageRequestOptions,
  type PendingPageRequest,
  type QueuedOperationIntent,
  type QueuedStepSelection,
  type ViewSortActionTarget
} from "./appState";
import { useOperationDialogLifecycle } from "./operationDialogLifecycle";
import { useImportOptionsLifecycle } from "./importOptionsLifecycle";
import { useInsightsPanelLifecycle } from "./insightsPanelLifecycle";
import { useProgressiveProfilingLifecycle } from "./progressiveProfilingLifecycle";
import { useRendererPresentationLifecycle } from "./rendererPresentationLifecycle";
import { useSessionModeChangeLifecycle } from "./sessionModeChangeLifecycle";
import { useAppHostMessageHandler } from "./useAppHostMessageHandler";
import { EngineAdvisorBanner, RequestProgressBanner } from "./AppBanners";
import type { RequestProgressNotice } from "../shared/requestProgress";
import type { EngineAdvisorNotice } from "../shared/engineAdvisor";

const webviewConfig = readWebviewConfig();
const pageSize = webviewConfig.fetchBlockSize;
const viewRequestEpoch = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let lastViewRequestSequence = 0;
let lastPromotedStepSequence = 0;

function nextLocalStepId(kind: string): string {
  lastPromotedStepSequence += 1;
  return `${kind}-${Date.now().toString(36)}-${lastPromotedStepSequence.toString(36)}`;
}

function effectiveViewportWidth(): number {
  if (typeof window === "undefined") return 0;
  const bodyWidth = document.body?.clientWidth ?? 0;
  const rootWidth = document.documentElement?.clientWidth ?? 0;
  const measured = bodyWidth > 0 ? bodyWidth : rootWidth;
  return measured > 0 ? Math.min(window.innerWidth, measured) : window.innerWidth;
}

export function App() {
  const [metadata, storeMetadata, metadataRef] = useRefState<SessionMetadata | undefined>(undefined);
  const [page, storePage, pageRef] = useRefState<LiveGridPage | undefined>(undefined);
  const [profileValueMode, setProfileValueMode] = useState<ProfileValueMode>("count");
  const [compareColumnSelection, setCompareColumnSelection] = useState<{
    sessionId: string;
    columnIds: [string, string];
  }>();
  const [filterModel, storeFilterModel, filterModelRef] = useRefState<FilterModel>(emptyFilterModel);
  const [confirmedFilterHistory, storeConfirmedFilterHistory, confirmedFilterHistoryRef] =
    useRefState<ConfirmedFilterHistory>(emptyConfirmedFilterHistory);
  const [pageRequestLifecycle, setPageRequestLifecycle] = useState<
    FilterBarRequestLifecycle & { pendingViewContextId?: string }
  >({});
  const [foregroundError, setForegroundError] = useState<ForegroundError | undefined>();
  const [failedPageRequest, storeFailedPageRequest, failedPageRequestRef] = useRefState<PendingPageRequest | undefined>(
    undefined
  );
  const [loading, setLoading] = useState(true);
  const [projectionLoading, setProjectionLoading] = useState(false);
  const [mutationPending, setMutationPending] = useState(false);
  const [requestProgress, setRequestProgress] = useState<RequestProgressNotice | undefined>();
  const [engineAdvisor, setEngineAdvisor] = useState<EngineAdvisorNotice | undefined>();
  const [queuedStepSelection, setQueuedStepSelection] = useState<QueuedStepSelection | undefined>();
  const [queuedOperationIntent, setQueuedOperationIntent] = useState<QueuedOperationIntent | undefined>();
  const [runtimeDependencyInstallPending, setRuntimeDependencyInstallPending] = useState(false);
  const [importActivity, setImportActivity] = useState<{ activity: string; pendingEngine: string | undefined }>();
  const [sessionOpenProgress, setSessionOpenProgress] = useState<SessionOpenProgressStage | undefined>();
  const [goToColumnRequest, storeGoToColumnRequest, goToColumnRequestRef] = useRefState<
    ColumnRevealRequest | undefined
  >(undefined);
  const goToColumnRequestSequence = useRef(0);
  const [filterPanelTarget, setFilterPanelTarget] = useState({ column: "", openKey: 0 });
  const [diff, setDiff] = useState<DataDiff | undefined>();
  const [remainingMissingCells, setRemainingMissingCells] = useState<number | undefined>();
  const [draftWarnings, setDraftWarnings] = useState<string[]>([]);
  const [copiedPlanPending, storeCopiedPlanPending, copiedPlanPendingRef] = useRefState(false);
  const [keepingCopiedPlan, setKeepingCopiedPlan] = useState(false);
  const [draftBefore, setDraftBefore] = useState<DiffBeforeState | undefined>();
  const [activeViewContextId, setActiveViewContextId] = useState("");
  const isStepInspectingRef = useRef(false);
  const {
    acceptedSynchronization,
    acceptSynchronization,
    clearSynchronization,
    flushGridViewState,
    gridViewState,
    gridViewStateRef,
    publishGridViewState,
    resetGridViewState,
    restoreHostGridViewState,
    takeGridViewStateForSessionModeChange,
    viewStateRestoreVersion
  } = useRendererPresentationLifecycle(metadata);
  const readCurrentSessionMode = useCallback(() => metadataRef.current?.mode, [metadataRef]);
  const {
    pending: sessionModeChangePending,
    target: sessionModeChangeTarget,
    isModeChangePending,
    requestModeChange: requestSessionModeChange,
    settleModeChange
  } = useSessionModeChangeLifecycle({
    takeGridViewState: takeGridViewStateForSessionModeChange,
    readCurrentMode: readCurrentSessionMode,
    scheduleFocusRestoration: scheduleWebviewFocusRestoration,
    canRestoreFocus: canRestoreFocusTo
  });
  const {
    dialog: operationDialog,
    openDialog: openOperationDialog,
    closeDialog: closeOperationDialogState,
    closeEditingDialog
  } = useOperationDialogLifecycle({
    scheduleFocusRestoration: scheduleWebviewFocusRestoration,
    canRestoreFocus: canRestoreFocusTo
  });
  const clearOperationError = useCallback(() => {
    setForegroundError((current) => (current?.form ? undefined : current));
  }, []);
  const closeOperationDialog = useCallback(() => {
    clearOperationError();
    closeOperationDialogState();
  }, [clearOperationError, closeOperationDialogState]);
  const operationOpen = operationDialog !== undefined;
  const {
    pending: importOptionsPending,
    isPending: isImportOptionsPending,
    beginRequest: beginImportOptionsRequest,
    settlePending: settleImportOptionsPending
  } = useImportOptionsLifecycle({
    scheduleFocusRestoration: scheduleWebviewFocusRestoration
  });
  const {
    open: sidePanelOpen,
    view: summaryPanelView,
    openPanel: openSidePanel,
    selectPanelView: selectSidePanelView,
    closePanel: closeSidePanelState,
    reconcileAvailability: reconcileSidePanelAvailability
  } = useInsightsPanelLifecycle({
    scheduleFocusRestoration: scheduleWebviewFocusRestoration,
    canRestoreFocus: canRestoreFocusTo
  });
  const [schemaRailPreference, setSchemaRailPreference] = useState<boolean | undefined>(undefined);
  const [viewportWidth, setViewportWidth] = useState(() => effectiveViewportWidth());
  useEffect(() => {
    if (typeof window === "undefined") return;
    const update = () => setViewportWidth(effectiveViewportWidth());
    update();
    window.addEventListener("resize", update);
    const observedRoot = document.body ?? document.documentElement;
    const resizeObserver =
      typeof ResizeObserver === "function" && observedRoot ? new ResizeObserver(update) : undefined;
    if (resizeObserver && observedRoot) {
      resizeObserver.observe(observedRoot);
    }
    return () => {
      window.removeEventListener("resize", update);
      resizeObserver?.disconnect();
    };
  }, []);
  const schemaRailOpen = schemaRailPreference ?? defaultSchemaRailOpen(viewportWidth, sidePanelOpen);
  const clearFilterColumnActionRef = useRef<(target: ViewFilterRemovalTarget) => void>(() => undefined);
  const promoteViewQueryRef = useRef<
    (kind: PromotedViewKind, expectedSessionId?: string, expectedRevision?: number) => void
  >(() => undefined);
  const applyPromotedViewClearRef = useRef<((kind: PromotedViewKind, model: FilterModel) => void) | undefined>(
    undefined
  );
  const pendingPromotedViewRef = useRef<{ stepId: string; kind: PromotedViewKind } | undefined>(undefined);
  const [goToRowRequestId, setGoToRowRequestId] = useState(0);
  const requestGoToRowRef = useRef<() => boolean>(() => false);
  const changeViewSortActionRef = useRef<(target: ViewSortActionTarget) => void>(() => undefined);
  const confirmedView = useRef<ConfirmedView | undefined>(undefined);
  const latestPageRequest = useRef<PendingPageRequest | undefined>(undefined);
  const lastIssuedPageRequestId = useRef<string | null>(null);
  const foregroundRequest = useRef<"mutation" | { kind: "page"; viewRequestId: string } | undefined>(undefined);
  const restoreGridFocusForPage = useRef<string | undefined>(undefined);
  const mutationSnapshot = useRef<MutationSnapshot | undefined>(undefined);
  const importOptionsUiBusyRef = useRef(true);
  const confirmedColumnWindow = useRef<ColumnWindow>(initialColumnWindow());
  const desiredColumnWindow = useRef<ColumnWindow>(initialColumnWindow());
  const planActionReturnFocus = useRef<HTMLButtonElement | null>(null);

  const restoreCleaningPlanFocus = useCallback(
    (target: HTMLButtonElement | null) => {
      const owner = metadataRef.current;
      if (
        !owner ||
        !target ||
        !document.hasFocus() ||
        (document.activeElement !== target && document.activeElement !== document.body)
      )
        return;
      scheduleWebviewFocusRestoration(() => {
        const current = metadataRef.current;
        if (
          current?.sessionId !== owner.sessionId ||
          current.revision !== owner.revision ||
          (document.activeElement !== target && document.activeElement !== document.body)
        )
          return;
        document.querySelector<HTMLButtonElement>("[data-cleaning-plan-focus-fallback]:not(:disabled)")?.focus();
      });
    },
    [metadataRef]
  );

  const nextViewRequestId = useCallback(() => {
    lastViewRequestSequence += 1;
    return `view-${viewRequestEpoch}-${lastViewRequestSequence}`;
  }, []);

  const resetConfirmedFilterHistory = useCallback(() => {
    storeConfirmedFilterHistory(emptyConfirmedFilterHistory());
  }, [storeConfirmedFilterHistory]);

  const retireColumnReveal = useCallback(() => {
    if (goToColumnRequestRef.current) storeGoToColumnRequest(undefined);
  }, [goToColumnRequestRef, storeGoToColumnRequest]);

  const requestColumnReveal = useCallback(
    (columnId: string, retainUntilSynchronization?: ColumnRevealSynchronization) => {
      goToColumnRequestSequence.current += 1;
      storeGoToColumnRequest({
        columnId,
        requestId: goToColumnRequestSequence.current,
        ...(retainUntilSynchronization ? { retainUntilSynchronization } : {})
      });
    },
    [storeGoToColumnRequest]
  );

  const handleColumnReveal = useCallback(
    (requestId: number, outcome: "revealed" | "interrupted" = "revealed") => {
      const request = goToColumnRequestRef.current;
      if (!request || request.requestId !== requestId) return;
      if (outcome === "revealed" && request.retainUntilSynchronization) {
        return;
      }
      storeGoToColumnRequest(undefined);
    },
    [goToColumnRequestRef, storeGoToColumnRequest]
  );

  const setImportOptionsRequestPending = useCallback(
    (pending: boolean): boolean => {
      const wasPending = settleImportOptionsPending(pending);
      if (pending) {
        setQueuedOperationIntent(undefined);
        closeOperationDialog();
        setLoading(true);
      } else if (wasPending && foregroundRequest.current === undefined) setLoading(false);
      return wasPending;
    },
    [closeOperationDialog, settleImportOptionsPending]
  );

  const confirmView = useCallback(
    (next: SessionMetadata, viewContextId: string, state?: SerializedGridViewState): ConfirmedView => {
      const confirmed = {
        viewContextId,
        sessionId: next.sessionId,
        revision: next.revision
      };
      confirmedView.current = confirmed;
      setActiveViewContextId(viewContextId);
      vscode.postMessage({ kind: "setViewContext", viewContextId, ...(state ? { state } : {}) });
      return confirmed;
    },
    []
  );

  const canProfileConfirmedView = useCallback(
    (viewContextId: string): boolean => {
      const confirmed = confirmedView.current;
      const pendingPage = latestPageRequest.current;
      return Boolean(
        confirmed &&
        confirmed.viewContextId === viewContextId &&
        !isImportOptionsPending() &&
        !isStepInspectingRef.current &&
        foregroundRequest.current !== "mutation" &&
        (!pendingPage || pendingPage.viewContextId === confirmed.viewContextId)
      );
    },
    [isImportOptionsPending]
  );

  const readConfirmedProfileView = useCallback(() => {
    const currentMetadata = metadataRef.current;
    const currentView = confirmedView.current;
    return currentMetadata && currentView ? { metadata: currentMetadata, view: currentView } : undefined;
  }, [metadataRef]);

  const schemaById = useMemo(() => new Map(metadata?.schema.map((column) => [column.id, column]) ?? []), [metadata]);
  const selectedSummaryColumnId = useMemo(() => {
    const selectedColumnId = gridViewState.selectedColumnId;
    if (selectedColumnId && schemaById.has(selectedColumnId)) return selectedColumnId;
    return metadata?.schema[0]?.id;
  }, [gridViewState.selectedColumnId, metadata?.schema, schemaById]);

  const compareColumnPair = useMemo<[string, string] | undefined>(() => {
    const columns = metadata?.schema ?? [];
    if (columns.length < 2) return undefined;
    const selected =
      compareColumnSelection && compareColumnSelection.sessionId === metadata?.sessionId
        ? compareColumnSelection.columnIds
        : undefined;
    if (
      selected &&
      selected[0] !== selected[1] &&
      columns.some((column) => column.id === selected[0]) &&
      columns.some((column) => column.id === selected[1])
    ) {
      return selected;
    }
    return [columns[0].id, columns[1].id];
  }, [compareColumnSelection, metadata?.schema, metadata?.sessionId]);

  const {
    backgroundDiagnostics,
    datasetStatsPending,
    captureProfileState,
    columnValues,
    pairAnalysis,
    pairAnalysisPending,
    dataHealth,
    dataHealthPending,
    releaseDrawerProfiling,
    requestDataHealth,
    requestPairAnalysis,
    requestStatsForConfirmedView,
    requestValues,
    resetViewProfiling,
    restartProfilingAfterMutation,
    restartProfilingForConfirmedView,
    restoreProfileState,
    settleProfileMessage,
    summaries,
    suspendProfiling,
    updateVisibleSummaryColumns
  } = useProgressiveProfilingLifecycle({
    nextViewRequestId,
    readConfirmedView: readConfirmedProfileView,
    canProfileConfirmedView,
    drawerDemand: {
      open: sidePanelOpen,
      view: summaryPanelView,
      selectedColumnId: selectedSummaryColumnId,
      compareColumnIds: compareColumnPair,
      suspended: importOptionsPending,
      viewContextId: activeViewContextId
    }
  });

  const clearEditStepIntent = useCallback(() => {
    setQueuedOperationIntent((current) => (current?.action === "editStep" ? undefined : current));
  }, []);
  const reportForegroundErrorMessage = useCallback((message: string) => {
    setForegroundError({ message });
  }, []);
  const closeSidePanelWithoutFocusRestore = useCallback(() => {
    closeSidePanelState({ restoreFocus: false });
  }, [closeSidePanelState]);

  const {
    stepInspection,
    stepInspectionRef,
    pendingStepInspection,
    pendingStepInspectionRef,
    stepInspectionTarget,
    stepInspectionTargetRef,
    stepInspectionError,
    inspectionColumnWindowRef,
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
  } = useStepInspectionLifecycle({
    metadata,
    metadataRef,
    page,
    gridViewState,
    pageSize,
    initialColumnWindow: initialColumnWindow(),
    confirmedColumnWindow,
    foregroundRequest,
    latestPageRequest,
    isStepInspectingRef,
    onClearEditStepIntent: clearEditStepIntent,
    onSetProjectionLoading: setProjectionLoading,
    onForegroundError: reportForegroundErrorMessage,
    onSuspendProfiling: suspendProfiling,
    onResumeProfiling: restartProfilingForConfirmedView,
    onCloseSidePanelWithoutFocusRestore: closeSidePanelWithoutFocusRestore
  });

  useEffect(() => {
    importOptionsUiBusyRef.current = loading || mutationPending || projectionLoading;
  }, [loading, mutationPending, projectionLoading]);

  const requestImportOptionsChange = useCallback(
    (actionId?: string, trigger?: HTMLButtonElement) => {
      flushGridViewState();
      suspendProfiling();
      if (
        copiedPlanPendingRef.current ||
        importOptionsUiBusyRef.current ||
        foregroundRequest.current ||
        pendingStepInspectionRef.current?.reason === "projection" ||
        isImportOptionsPending()
      ) {
        return;
      }
      setQueuedOperationIntent(undefined);
      closeOperationDialog();
      setLoading(true);
      beginImportOptionsRequest(actionId, trigger);
    },
    [
      beginImportOptionsRequest,
      closeOperationDialog,
      copiedPlanPendingRef,
      flushGridViewState,
      isImportOptionsPending,
      pendingStepInspectionRef,
      suspendProfiling
    ]
  );

  const updateImportOptionsPending = useCallback(
    (pending: boolean) => {
      if (pending) suspendProfiling();
      const wasPending = setImportOptionsRequestPending(pending);
      if (!pending && wasPending && metadataRef.current) {
        restartProfilingForConfirmedView();
      }
    },
    [metadataRef, restartProfilingForConfirmedView, setImportOptionsRequestPending, suspendProfiling]
  );

  const captureConfirmedViewState = useCallback((): ConfirmedViewState | undefined => {
    const currentMetadata = metadataRef.current;
    const currentPage = pageRef.current;
    const currentView = confirmedView.current;
    if (!currentMetadata || !currentPage || !currentView) return undefined;
    return {
      view: { ...currentView },
      metadata: currentMetadata,
      page: currentPage,
      columnWindow: { ...confirmedColumnWindow.current },
      ...captureProfileState()
    };
  }, [captureProfileState, metadataRef, pageRef]);

  const restoreConfirmedViewState = useCallback(
    (previous: ConfirmedViewState) => {
      storeMetadata(previous.metadata);
      storeFilterModel(previous.metadata.filterModel);
      restoreProfileState(previous);
      confirmedColumnWindow.current = { ...previous.columnWindow };
      desiredColumnWindow.current = { ...previous.columnWindow };
      confirmView(previous.metadata, previous.view.viewContextId);
      restartProfilingForConfirmedView();
    },
    [confirmView, restartProfilingForConfirmedView, restoreProfileState, storeFilterModel, storeMetadata]
  );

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
      const pendingForeground = foregroundRequest.current;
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
        const pendingPage = latestPageRequest.current;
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
      isImportOptionsPending,
      metadataRef,
      openOperationDialog,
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
    [metadataRef, requestOperationIntent]
  );

  const beginMutation = useCallback(
    (form?: OperationPreviewContext, redoViewRequestId?: string): boolean => {
      if (isImportOptionsPending()) {
        setForegroundError({ message: "Wait for the current import-options change to finish." });
        return false;
      }
      if (foregroundRequest.current) {
        if (latestPageRequest.current?.reason === "projection") {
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
      mutationSnapshot.current = {
        view: previous,
        ...(form ? { form } : {}),
        ...(redoViewRequestId ? { redoViewRequestId } : {})
      };
      setQueuedOperationIntent(undefined);
      resetViewProfiling();
      storeMetadata(withoutDatasetStats(previous.metadata));
      foregroundRequest.current = "mutation";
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
      isImportOptionsPending,
      resetViewProfiling,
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
      planActionReturnFocus.current =
        (action === "applyDraft" ||
          action === "discardDraft" ||
          action === "redoStep" ||
          (action === "undoStep" && current?.steps.length === 1 && current.draftStep === undefined)) &&
        returnTarget !== undefined &&
        document.hasFocus() &&
        document.activeElement === returnTarget
          ? returnTarget
          : null;
      const columnWindow = desiredColumnWindow.current;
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
    [beginMutation, copiedPlanPendingRef, metadataRef, nextViewRequestId]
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
      const columnWindow = desiredColumnWindow.current;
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
    [beginMutation, copiedPlanPendingRef, metadataRef]
  );

  const restoreViewAfterPageFailure = useCallback(
    (pendingPage: PendingPageRequest) => {
      const previous = pendingPage.previousConfirmedState;
      if (pendingPage.changesView && previous) {
        restoreConfirmedViewState(previous);
      }
    },
    [restoreConfirmedViewState]
  );

  const previewStep = useCallback(
    (step: TransformStep, replaceStepId?: string): boolean => {
      if (!supportsOperation(metadataRef.current?.capabilities, step.kind)) {
        setForegroundError({ message: "That cleaning operation is not available for the current dataframe." });
        return false;
      }
      if (!beginMutation(operationDialog ? { dialog: operationDialog, kind: step.kind } : undefined)) return false;
      const columnWindow = desiredColumnWindow.current;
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
    [beginMutation, metadataRef, operationDialog]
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
    [metadataRef, previewStep]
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
  }, [copiedPlanPendingRef, gridViewStateRef, metadataRef, operationDialog, previewStep]);

  const { findRequest, requestFindRef, findCells, settleFindMessage, replaceFromFind, replaceAvailability } =
    useFindAndReplaceLifecycle({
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
      readConfirmedView: readConfirmedProfileView,
      previewStep,
      applyDraft: () => sendPlanAction("applyDraft"),
      requestSessionModeChange,
      onError: (message) => setForegroundError({ message })
    });

  useAppHostMessageHandler({
    acceptSynchronization,
    applyPromotedViewClearRef,
    beginMutation,
    captureConfirmedViewState,
    changeViewSortActionRef,
    clearFilterColumnActionRef,
    clearStepInspection,
    clearSynchronization,
    closeEditingDialog,
    closeOperationDialog,
    confirmView,
    confirmedColumnWindow,
    confirmedFilterHistoryRef,
    confirmedView,
    deleteStep,
    desiredColumnWindow,
    failedPageRequestRef,
    foregroundRequest,
    goToColumnRequestRef,
    gridViewStateRef,
    handleStepInspectionCleared,
    handleStepInspectionResult,
    inspectionColumnWindowRef,
    isImportOptionsPending,
    isModeChangePending,
    lastIssuedPageRequestId,
    latestPageRequest,
    metadataRef,
    mutationSnapshot,
    nextViewRequestId,
    openSidePanel,
    pendingPromotedViewRef,
    planActionReturnFocus,
    promoteViewQueryRef,
    reconcileSidePanelAvailability,
    requestColumnReveal,
    requestFindRef,
    requestGoToRowRef,
    requestImportOptionsChange,
    requestOperationIntent,
    requestStatsForConfirmedView,
    requestStepInspection,
    resetConfirmedFilterHistory,
    resetGridViewState,
    resetStepInspection,
    resetViewProfiling,
    restartProfilingAfterMutation,
    restartProfilingForConfirmedView,
    restoreCleaningPlanFocus,
    restoreConfirmedViewState,
    restoreGridFocusForPage,
    restoreHostGridViewState,
    restoreViewAfterPageFailure,
    sendPlanAction,
    setDiff,
    setDraftBefore,
    setDraftWarnings,
    setFilterPanelTarget,
    setForegroundError,
    setImportActivity,
    setImportOptionsRequestPending,
    setKeepingCopiedPlan,
    setLoading,
    setMutationPending,
    setPageRequestLifecycle,
    setProjectionLoading,
    setRequestProgress,
    setEngineAdvisor,
    setQueuedOperationIntent,
    setQueuedStepSelection,
    setRemainingMissingCells,
    setRuntimeDependencyInstallPending,
    setSessionOpenProgress,
    settleFindMessage,
    settleModeChange,
    settleProfileMessage,
    stepInspectionRef,
    stepInspectionTargetRef,
    storeConfirmedFilterHistory,
    storeCopiedPlanPending,
    storeFailedPageRequest,
    storeFilterModel,
    storeGoToColumnRequest,
    storeMetadata,
    storePage,
    updateImportOptionsPending
  });

  useEffect(() => {
    if (
      !queuedOperationIntent ||
      loading ||
      mutationPending ||
      projectionLoading ||
      importOptionsPending ||
      foregroundRequest.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (foregroundRequest.current || isImportOptionsPending()) return;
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
      foregroundRequest.current
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (foregroundRequest.current || isImportOptionsPending()) return;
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
    importOptionsPending,
    isImportOptionsPending,
    loading,
    metadataRef,
    mutationPending,
    projectionLoading,
    queuedStepSelection,
    requestStepInspection
  ]);

  const snapshotMode = metadata?.source.kind === "notebookOutput";
  const filterSupported = metadata ? supportsViewingCapability(metadata.capabilities, "filter") : true;
  const sortSupported = metadata ? supportsViewingCapability(metadata.capabilities, "sort") : true;
  const profileSupported = metadata ? supportsViewingCapability(metadata.capabilities, "profile") : true;
  const pairAnalysisSupported =
    profileSupported && metadata !== undefined
      ? supportsAnalyticsCapability(metadata.capabilities, "pairAnalysis")
      : false;
  const dataHealthSupported =
    profileSupported && metadata !== undefined
      ? supportsAnalyticsCapability(metadata.capabilities, "dataHealth")
      : false;
  const columnValuesSupported = metadata ? supportsViewingCapability(metadata.capabilities, "columnValues") : true;
  const filterPanelSupported = filterSupported || sortSupported;
  const filterPanelLabel = filterSupported ? (sortSupported ? "Filters / Sorts" : "Filters") : "Sorts";
  const sidePanelLabel = profileSupported
    ? filterSupported
      ? "Column profiles and filters"
      : sortSupported
        ? "Column profiles and sorts"
        : "Column profiles"
    : filterPanelLabel;

  useEffect(() => {
    if (summaryPanelView === "compare" && !pairAnalysisSupported) selectSidePanelView("column");
    else if (summaryPanelView === "health" && !dataHealthSupported) selectSidePanelView("column");
  }, [dataHealthSupported, pairAnalysisSupported, selectSidePanelView, summaryPanelView]);

  const healthStagingDisabledReason = !metadata
    ? "Loading dataframe..."
    : metadata.mode !== "editing"
      ? "Switch to editing mode to stage a draft step."
      : copiedPlanPending
        ? "Keep or discard the copied plan before changing steps."
        : loading || mutationPending || projectionLoading || importOptionsPending
          ? "Wait for the current request to finish before staging a draft step."
          : metadata.draftStep !== undefined
            ? "Apply or discard the current draft before staging another step."
            : undefined;

  const requestPage = (
    offset: number,
    model = filterModelRef.current,
    options: PageRequestOptions = {}
  ): string | undefined => {
    if (isImportOptionsPending() || foregroundRequest.current === "mutation" || stepInspectionTargetRef.current) {
      return undefined;
    }
    const currentMetadata = metadataRef.current;
    const viewRequestId = nextViewRequestId();
    const previousContextId = confirmedView.current?.viewContextId;
    const changesView = options.changesView ?? !previousContextId;
    const reason = options.reason ?? (changesView ? "view" : "row");
    const viewContextId = options.viewContextId ?? (changesView ? viewRequestId : (previousContextId ?? viewRequestId));
    const requestedWindow = options.columnWindow ?? desiredColumnWindow.current;
    const columnWindow: ColumnWindow = currentMetadata?.schema.length
      ? {
          offset: Math.max(0, Math.min(Math.floor(requestedWindow.offset), currentMetadata.schema.length - 1)),
          limit: Math.max(1, Math.min(256, Math.floor(requestedWindow.limit)))
        }
      : { offset: 0, limit: Math.max(1, Math.min(256, Math.floor(requestedWindow.limit))) };
    const previousConfirmedState = changesView
      ? (latestPageRequest.current?.previousConfirmedState ?? captureConfirmedViewState())
      : undefined;
    const pendingPage: PendingPageRequest = {
      viewRequestId,
      viewContextId,
      changesView,
      offset,
      model,
      columnWindow,
      reason,
      previousConfirmedState,
      ...(options.filterHistoryUndoTarget ? { filterHistoryUndoTarget: options.filterHistoryUndoTarget } : {})
    };
    latestPageRequest.current = pendingPage;
    lastIssuedPageRequestId.current = viewRequestId;
    foregroundRequest.current = { kind: "page", viewRequestId };
    setPageRequestLifecycle({ pendingRequestId: viewRequestId, pendingViewContextId: viewContextId });
    desiredColumnWindow.current = columnWindow;
    storeFailedPageRequest(undefined);
    setForegroundError(undefined);
    if (changesView) {
      resetViewProfiling({ preserveColumnValuesFor: model });
      if (currentMetadata) storeMetadata(withoutDatasetStats(currentMetadata));
    }
    storeFilterModel(model);
    if (reason === "projection") setProjectionLoading(true);
    else {
      setProjectionLoading(false);
      setLoading(true);
    }
    vscode.postMessage({
      kind: "runtimeRequest",
      viewContextId,
      request: {
        kind: "getPage",
        viewRequestId,
        offset,
        limit: pageSize,
        columnOffset: columnWindow.offset,
        columnLimit: columnWindow.limit,
        filterModel: model
      }
    });
    return viewRequestId;
  };

  const handleVisibleColumnRange = (range: VisibleColumnRange): void => {
    if (isImportOptionsPending()) return;
    if (stepInspectionTargetRef.current) {
      const currentInspection = stepInspectionRef.current;
      const currentMetadata = metadataRef.current;
      if (!currentInspection || !currentMetadata) return;
      const inspectionMetadata: SessionMetadata = {
        ...currentMetadata,
        schema: currentInspection.outputSchema
      };
      const window = alignedColumnWindow(
        range,
        currentInspection.outputSchema.length,
        webviewConfig.fetchColumnBlockSize
      );
      inspectionColumnWindowRef.current = window;
      if (pageCoversColumnWindow(inspectionMetadata, currentInspection.outputPage, window)) return;
      const pending = pendingStepInspectionRef.current;
      if (pending) return;
      requestStepInspection(currentInspection.stepId, currentInspection.outputPage.offset, window, "projection");
      return;
    }

    const currentMetadata = metadataRef.current;
    const currentPage = pageRef.current;
    if (!currentMetadata || !currentPage) return;
    const window = alignedColumnWindow(range, currentMetadata.schema.length, webviewConfig.fetchColumnBlockSize);
    desiredColumnWindow.current = window;
    if (pageCoversColumnWindow(currentMetadata, currentPage, window)) return;
    const pending = latestPageRequest.current;
    if (pending) return;
    requestPage(currentPage.offset, currentMetadata.filterModel, {
      changesView: false,
      viewContextId: confirmedView.current?.viewContextId,
      columnWindow: window,
      reason: "projection"
    });
  };

  const applyFilters = (model: FilterModel, options: ApplyFilterOptions = {}): string | undefined => {
    if (isImportOptionsPending() || foregroundRequest.current === "mutation" || stepInspectionTargetRef.current) {
      return;
    }
    const nextModel = compactFilterModel(model);
    const pendingPage = latestPageRequest.current;
    let filterHistoryUndoTarget = options.filterHistoryUndoTarget;
    if (filterHistoryUndoTarget && !sameConfirmedFilters(nextModel, filterHistoryUndoTarget)) return;
    if (pendingPage?.filterHistoryUndoTarget && sameConfirmedFilters(nextModel, pendingPage.filterHistoryUndoTarget)) {
      filterHistoryUndoTarget ??= pendingPage.filterHistoryUndoTarget;
    }
    const capabilityMetadata = metadataRef.current;
    if (
      capabilityMetadata &&
      ((!supportsViewingCapability(capabilityMetadata.capabilities, "filter") &&
        !sameFilterRules(nextModel, filterModelRef.current)) ||
        (!supportsViewingCapability(capabilityMetadata.capabilities, "sort") &&
          !sameSortRules(nextModel, filterModelRef.current)))
    ) {
      return;
    }
    const sameDesiredModel = sameFilterModel(nextModel, filterModelRef.current);
    if (sameDesiredModel && pendingPage && sameFilterModel(nextModel, pendingPage.model)) {
      return;
    }
    storeFilterModel(nextModel);
    const currentMetadata = metadataRef.current;
    const failed = failedPageRequestRef.current;
    if (sameDesiredModel && failed && sameFilterModel(nextModel, failed.model)) {
      return requestPage(failed.offset, failed.model, {
        changesView: failed.changesView,
        viewContextId: failed.viewContextId,
        columnWindow: failed.columnWindow,
        reason: failed.reason,
        ...(failed.filterHistoryUndoTarget
          ? { filterHistoryUndoTarget: failed.filterHistoryUndoTarget }
          : filterHistoryUndoTarget
            ? { filterHistoryUndoTarget }
            : {})
      });
    }
    if (
      sameDesiredModel &&
      !pendingPage &&
      currentMetadata &&
      sameFilterModel(nextModel, currentMetadata.filterModel)
    ) {
      return;
    }

    return requestPage(0, nextModel, {
      changesView: true,
      ...(filterHistoryUndoTarget ? { filterHistoryUndoTarget } : {})
    });
  };

  const undoLatestFilter = (): string | undefined => {
    if (foregroundRequest.current || isImportOptionsPending() || stepInspectionTargetRef.current) return;
    const undo = latestConfirmedFilterUndo(confirmedFilterHistoryRef.current, filterModelRef.current);
    if (!undo) return;
    return applyFilters(undo.model, { filterHistoryUndoTarget: undo.target });
  };

  useEffect(() => {
    requestGoToRowRef.current = () => {
      if (operationOpen || !metadataRef.current) return false;
      setGoToRowRequestId((current) => current + 1);
      return true;
    };
  }, [metadataRef, operationOpen]);

  useEffect(() => {
    promoteViewQueryRef.current = promoteViewQuery;
    applyPromotedViewClearRef.current = (kind, model) => {
      applyFilters(clearPromotedViewRule(model, kind));
    };
    clearFilterColumnActionRef.current = (target) => {
      if (
        stepInspectionTargetRef.current ||
        !metadataRef.current ||
        metadataRef.current.sessionId !== target.expectedSessionId ||
        viewFilterRemovalSignature(filterModelRef.current.filters, target.column) !== target.expectedFilterSignature ||
        !supportsViewingCapability(metadataRef.current.capabilities, "filter")
      )
        return;
      const current = filterModelRef.current;
      applyFilters({
        ...current,
        filters: current.filters.filter((filter) => filter.column !== target.column)
      });
    };

    changeViewSortActionRef.current = ({
      column,
      action,
      expectedSessionId,
      expectedSortModelSignature,
      expectedSortIndex
    }) => {
      const current = filterModelRef.current;
      if (
        stepInspectionTargetRef.current ||
        !metadataRef.current ||
        !supportsViewingCapability(metadataRef.current.capabilities, "sort") ||
        metadataRef.current?.sessionId !== expectedSessionId ||
        viewSortModelSignature(current) !== expectedSortModelSignature ||
        !Number.isInteger(expectedSortIndex) ||
        current.sort.filter((rule) => rule.column === column).length !== 1 ||
        current.sort[expectedSortIndex]?.column !== column
      ) {
        return;
      }
      const index = expectedSortIndex;
      if (action === "remove") {
        applyFilters({
          ...current,
          sort: current.sort.filter((_, ruleIndex) => ruleIndex !== index)
        });
        return;
      }
      const nextIndex = index + (action === "moveUp" ? -1 : 1);
      if (nextIndex < 0 || nextIndex >= current.sort.length) return;
      const sort = [...current.sort];
      const currentRule = sort[index];
      const adjacentRule = sort[nextIndex];
      if (!currentRule || !adjacentRule) return;
      applyFilters({
        ...current,
        sort: sort.map((rule, ruleIndex) => {
          if (ruleIndex === index) return adjacentRule;
          if (ruleIndex === nextIndex) return currentRule;
          return rule;
        })
      });
    };
  });

  const deleteInspectedStep = () => {
    const target = stepInspectionTargetRef.current;
    if (target) deleteStep(target.stepId);
  };

  const selectSummaryPanelView = (view: SummaryPanelView) => {
    if (view === summaryPanelView) return;
    const currentMetadata = metadataRef.current;
    if (!currentMetadata) return;
    if (
      (view === "filters" &&
        !supportsViewingCapability(currentMetadata.capabilities, "filter") &&
        !supportsViewingCapability(currentMetadata.capabilities, "sort")) ||
      (view !== "filters" && !supportsViewingCapability(currentMetadata.capabilities, "profile")) ||
      (view === "compare" && !supportsAnalyticsCapability(currentMetadata.capabilities, "pairAnalysis")) ||
      (view === "health" && !supportsAnalyticsCapability(currentMetadata.capabilities, "dataHealth"))
    ) {
      return;
    }
    selectSidePanelView(view);
    if (view !== "filters") return;
    const selectedColumn = selectedSummaryColumnId ? schemaById.get(selectedSummaryColumnId) : undefined;
    if (!selectedColumn) return;
    setFilterPanelTarget((current) => ({ column: selectedColumn.name, openKey: current.openKey + 1 }));
    requestValues(selectedColumn.name);
  };

  const closeSidePanel = (): boolean => {
    if (!closeSidePanelState()) return false;
    releaseDrawerProfiling();
    return true;
  };

  const handleKeyboardShortcut = (event: ReactKeyboardEvent<HTMLElement>) => {
    const modifier = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const editableTarget = isEditableKeyboardTarget(event.target);
    const activeElement = document.activeElement;
    const draftReturnTarget =
      activeElement instanceof HTMLButtonElement && activeElement.hasAttribute("data-cleaning-plan-draft-action")
        ? activeElement
        : undefined;
    let handled = false;

    if (event.key === "Escape") {
      if (operationOpen) {
        if (foregroundRequest.current !== "mutation") {
          closeOperationDialog();
          handled = true;
        }
      } else if (stepInspectionTargetRef.current) {
        clearStepInspection();
        handled = true;
      } else if (closeSidePanel()) {
        handled = true;
      } else if (metadata?.draftStep) {
        if (!projectionLoading) {
          sendPlanAction("discardDraft", draftReturnTarget);
          handled = true;
        }
      }
    } else if (
      modifier &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === "Enter" &&
      metadata?.draftStep &&
      !projectionLoading
    ) {
      sendPlanAction("applyDraft", draftReturnTarget);
      handled = true;
    } else if (!editableTarget && modifier && event.altKey && !event.shiftKey && key === "z") {
      if (!projectionLoading && !metadata?.draftStep && metadata?.steps.length) {
        const activeElement = document.activeElement;
        const planReturnTarget =
          activeElement instanceof HTMLButtonElement && activeElement.hasAttribute("data-cleaning-plan-undo")
            ? activeElement
            : undefined;
        sendPlanAction("undoStep", planReturnTarget);
        handled = true;
      }
    } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "g") {
      handled = requestGoToRowRef.current();
    } else if (isReplaceShortcut(event)) {
      // macOS fields use Ctrl+H to delete backward, so only keep it from the workbench there.
      if (editableTarget) event.stopPropagation();
      else handled = requestFindRef.current("replace");
    } else if (modifier && !event.altKey && !event.shiftKey && key === "f") {
      // Keep Ctrl+F inside editable fields away from the workbench as well as from grid Find.
      if (editableTarget) event.stopPropagation();
      else handled = requestFindRef.current("open");
    } else if (!editableTarget && !modifier && !event.altKey && event.key === "F3") {
      handled = requestFindRef.current(event.shiftKey ? "previous" : "next");
    } else if (!editableTarget && modifier && event.shiftKey && !event.altKey && key === "e") {
      if (!projectionLoading && !metadata?.draftStep && metadata?.steps.length) {
        requestOperationIntent({ action: "editLatest" });
        handled = true;
      }
    }

    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const retryFailedPage = () => {
    const failed = failedPageRequestRef.current;
    if (!failed) return;
    restoreGridFocusForPage.current = requestPage(failed.offset, failed.model, {
      changesView: failed.changesView,
      viewContextId: failed.viewContextId,
      columnWindow: failed.columnWindow,
      reason: failed.reason,
      ...(failed.filterHistoryUndoTarget ? { filterHistoryUndoTarget: failed.filterHistoryUndoTarget } : {})
    });
  };

  const backgroundDiagnosticMessages = [...backgroundDiagnostics.entries()]
    .filter(([key]) => key !== "pair" && key !== "health")
    .map(([, diagnostic]) => diagnostic.message);
  const pairAnalysisError = backgroundDiagnostics.get("pair")?.message;
  const dataHealthError = backgroundDiagnostics.get("health")?.message;
  const projectionStatusId = projectionLoading ? "column-projection-status" : undefined;
  const projectionActionTitle = projectionLoading ? "Wait for the visible columns to finish loading." : undefined;
  const importOptionsDisabled =
    loading || mutationPending || projectionLoading || importOptionsPending || copiedPlanPending;
  const copiedPlanTitle = copiedPlanPending ? "Keep the copied plan before changing it." : undefined;
  // A terminal open error has already settled the host request. Generic grid
  // loading state can outlive a replaced Cursor renderer, so it must not leave
  // the only recovery action permanently disabled. The host revalidates the
  // exact missing-dependency response before it offers confirmation.
  const installDependencyDisabled = runtimeDependencyInstallPending || importOptionsPending;
  const installDependencyAction =
    foregroundError?.code === "missing_dependencies" || foregroundError?.code === "dependency_install_failed" ? (
      <button
        type="button"
        className="toolbarButton"
        disabled={installDependencyDisabled}
        aria-busy={runtimeDependencyInstallPending || undefined}
        onClick={(event) => {
          event.currentTarget.blur();
          setRuntimeDependencyInstallPending(true);
          vscode.postMessage({ kind: "installRuntimeDependencies" });
        }}
      >
        <span className="codicon codicon-cloud-download" aria-hidden="true" /> Install required packages
      </button>
    ) : null;

  const draftActive = Boolean(metadata && metadata.mode === "editing" && metadata.draftStep);
  const hasFloatingDraftDock = draftActive && draftWarnings.length === 0;
  const draftReviewBanner =
    metadata && metadata.mode === "editing" && metadata.draftStep ? (
      <DraftReviewBanner
        draftStep={metadata.draftStep}
        diff={diff}
        visibleRowCount={displayPage?.rows.length ?? 0}
        remainingMissingCells={remainingMissingCells}
        draftWarnings={draftWarnings}
        disabled={loading || projectionLoading || importOptionsPending}
        floating={hasFloatingDraftDock}
        projectionStatusId={projectionStatusId}
        projectionActionTitle={projectionActionTitle}
        onDiscard={(target) => sendPlanAction("discardDraft", target)}
        onApply={(target) => sendPlanAction("applyDraft", target)}
      />
    ) : null;
  const schemaRailVisible = Boolean(displayMetadata && schemaRailOpen && !inspectionMode);
  const draftAddedColumnIds = useMemo(() => {
    const addedNames = new Set(diff?.addedColumns ?? []);
    if (addedNames.size === 0 || !displayMetadata) return undefined;
    return new Set(displayMetadata.schema.filter((column) => addedNames.has(column.name)).map((column) => column.id));
  }, [diff, displayMetadata]);
  const byExampleSampleRows = useMemo(() => (page ? createByExampleSampleRows(page) : []), [page]);
  const columnLayoutControlsEnabled =
    metadata !== undefined && !inspectionMode && !importOptionsPending && !copiedPlanPending;
  const canCommitColumnOrder =
    columnLayoutControlsEnabled &&
    metadata !== undefined &&
    canStartOperation(metadata, "selectColumns") &&
    gridColumnOrderDiffersFromSchema(metadata.schema, gridViewState.columnOrder, gridViewState.pinnedColumnIds);

  if (foregroundError && !metadata) {
    return (
      <TerminalOpenErrorView
        message={foregroundError.message}
        installDependencyAction={installDependencyAction}
        canChangeImportOptions={webviewConfig.canChangeImportOptions}
        importOptionsDisabled={importOptionsDisabled}
        importOptionsPending={importOptionsPending}
        runtimeDependencyInstallPending={runtimeDependencyInstallPending}
        onRequestImportOptionsChange={requestImportOptionsChange}
      />
    );
  }

  return (
    <main
      className="app"
      data-session-id={metadata?.sessionId}
      data-session-revision={metadata?.revision}
      data-renderer-sync-id={
        metadata &&
        acceptedSynchronization?.sessionId === metadata.sessionId &&
        acceptedSynchronization.revision === metadata.revision
          ? acceptedSynchronization.syncId
          : undefined
      }
      tabIndex={-1}
      onPointerDownCapture={retireColumnReveal}
      onKeyDownCapture={retireColumnReveal}
      onWheelCapture={retireColumnReveal}
      onClickCapture={retireColumnReveal}
      onKeyDown={handleKeyboardShortcut}
    >
      <div
        className="appWorkspace"
        data-testid="app-workspace"
        inert={operationOpen || sessionModeChangePending || importActivity !== undefined}
        aria-hidden={operationOpen ? true : undefined}
      >
        <AppToolbar
          metadata={metadata}
          displayMetadata={displayMetadata}
          selectedColumnId={gridViewState.selectedColumnId}
          canChangeImportOptions={webviewConfig.canChangeImportOptions}
          loading={loading}
          mutationPending={mutationPending}
          projectionLoading={projectionLoading}
          importOptionsPending={importOptionsPending}
          importOptionsDisabled={importOptionsDisabled}
          copiedPlanPending={copiedPlanPending}
          sessionModeChangePending={sessionModeChangePending}
          importActivity={importActivity}
          inspectionMode={inspectionMode}
          snapshotMode={snapshotMode}
          profileSupported={profileSupported}
          filterPanelSupported={filterPanelSupported}
          filterPanelLabel={filterPanelLabel}
          sidePanelLabel={sidePanelLabel}
          sidePanelOpen={sidePanelOpen}
          schemaRailOpen={schemaRailVisible}
          projectionStatusId={projectionStatusId}
          projectionActionTitle={projectionActionTitle}
          copiedPlanTitle={copiedPlanTitle}
          onToggleSchemaRail={() => setSchemaRailPreference(!schemaRailOpen)}
          onRequestImportOptionsChange={requestImportOptionsChange}
          onRequestOperationIntent={requestOperationIntent}
          onSendPlanAction={sendPlanAction}
          onExportData={() => vscode.postMessage({ kind: "exportData" })}
          onToggleSidePanel={(initialView, trigger) => {
            if (closeSidePanel()) return;
            openSidePanel(initialView, trigger);
          }}
          onRequestColumnReveal={requestColumnReveal}
          onRequestSessionModeChange={requestSessionModeChange}
          onChangeBackend={() => vscode.postMessage({ kind: "changeBackend" })}
        />

        {metadata && copiedPlanPending && (
          <CopiedPlanBanner
            sourceLabel={metadata.source.label}
            keepingCopiedPlan={keepingCopiedPlan}
            loading={loading}
            projectionLoading={projectionLoading}
            onDiscard={() => vscode.postMessage({ kind: "discardCopiedPlan" })}
            onKeep={() => {
              setKeepingCopiedPlan(true);
              flushGridViewState();
              vscode.postMessage({ kind: "keepCopiedPlan" });
            }}
          />
        )}

        {metadata && requestProgress && (
          <RequestProgressBanner
            progress={requestProgress}
            onCancel={() => vscode.postMessage({ kind: "cancelActiveRequest" })}
          />
        )}
        {metadata && engineAdvisor && engineAdvisor.sessionId === metadata.sessionId && (
          <EngineAdvisorBanner
            advisor={engineAdvisor}
            onSwitch={(engine) => {
              setEngineAdvisor(undefined);
              vscode.postMessage({ kind: "applyEngineAdvisor", engine });
            }}
            onDismiss={() => setEngineAdvisor(undefined)}
          />
        )}
        {metadata && inspectionMode && (
          <Suspense fallback={null}>
            <StepInspectionPanel
              key={JSON.stringify([metadata.sessionId, stepInspectionTarget?.stepId])}
              operationTitle={selectedInspectionStep ? operationByKind(selectedInspectionStep.kind).title : undefined}
              pendingOffset={pendingStepInspection?.offset}
              pageSize={pageSize}
              error={stepInspectionError}
              diff={stepInspection?.diff}
              pipeline={stepInspection?.pipeline}
              shifts={stepInspection?.shifts}
              activeStepIndex={stepInspection?.stepIndex}
              canModify={Boolean(
                selectedInspectionStep &&
                stepInspection &&
                metadata.mode === "editing" &&
                !copiedPlanPending &&
                !metadata.draftStep &&
                !loading &&
                !projectionLoading &&
                !importOptionsPending
              )}
              onEdit={() => {
                if (selectedInspectionStep)
                  requestOperationIntent({ action: "editStep", stepId: selectedInspectionStep.id });
              }}
              onDelete={deleteInspectedStep}
              onClear={clearStepInspection}
            />
          </Suspense>
        )}

        <section
          className={`layout${schemaRailVisible ? " schemaRailOpen" : ""}${sidePanelOpen ? " sidePanelOpen" : ""}`}
          aria-busy={importActivity ? true : undefined}
        >
          {schemaRailVisible && displayMetadata && (
            <SchemaRail
              metadata={displayMetadata}
              summaries={inspectionMode ? [] : summaries}
              selectedColumnId={gridViewState.selectedColumnId}
              addedColumnIds={draftAddedColumnIds}
              columnOrder={gridViewState.columnOrder}
              pinnedColumnIds={gridViewState.pinnedColumnIds}
              onColumnOrderChange={columnLayoutControlsEnabled ? updateGridColumnOrder : undefined}
              onPinnedColumnIdsChange={columnLayoutControlsEnabled ? updatePinnedColumnIds : undefined}
              onCommitColumnOrder={
                metadata && !inspectionMode && !copiedPlanPending ? commitGridColumnOrder : undefined
              }
              canCommitColumnOrder={canCommitColumnOrder}
              onSelectColumn={requestColumnReveal}
              onClose={() => setSchemaRailPreference(false)}
            />
          )}
          <section className="gridShell">
            {foregroundError && !foregroundError.form && (
              <ForegroundErrorBanner
                message={foregroundError.message}
                installDependencyAction={installDependencyAction}
                runtimeDependencyInstallPending={runtimeDependencyInstallPending}
                canRetryFailedPage={Boolean(failedPageRequest)}
                onRetryFailedPage={retryFailedPage}
              />
            )}
            {backgroundDiagnosticMessages.length > 0 && (
              <div className="errorBanner" role="status" aria-label="Profiling diagnostics">
                Profile warning: {backgroundDiagnosticMessages.join(" ")}
              </div>
            )}
            {metadata && filterPanelSupported && (
              <ActiveFilterBar
                metadata={metadata}
                model={filterModel}
                filterSupported={filterSupported}
                sortSupported={sortSupported}
                disabled={loading || projectionLoading || mutationPending || importOptionsPending || inspectionMode}
                paused={inspectionMode}
                canUndo={confirmedFilterHistory.entries.length > 0}
                retainVisible={hasActiveViewQuery(metadata.filterModel)}
                canPromoteFilters={canStartOperation(metadata, "filterRows") && !copiedPlanPending}
                canPromoteSort={canStartOperation(metadata, "sortRows") && !copiedPlanPending}
                requestLifecycle={pageRequestLifecycle}
                onApply={applyFilters}
                onUndo={undoLatestFilter}
                onPromoteFilters={() => promoteViewQuery("filterRows")}
                onPromoteSort={() => promoteViewQuery("sortRows")}
              />
            )}
            {loading && !runtimeDependencyInstallPending && displayMetadata && displayPage && (
              <div className="loading" role="status" aria-live="polite">
                Loading...
              </div>
            )}
            {projectionLoading && (
              <div id="column-projection-status" className="loading" role="status" aria-live="polite">
                Loading visible columns… Cleaning actions are temporarily unavailable.
              </div>
            )}
            {displayMetadata && displayPage ? (
              <DataGrid
                key={
                  inspectionMode
                    ? `inspection:${stepInspectionTarget?.stepId ?? "loading"}`
                    : `confirmed:${displayMetadata.sessionId}`
                }
                metadata={displayMetadata}
                page={displayPage}
                summaries={inspectionMode ? [] : summaries}
                profileValueMode={profileValueMode}
                hasFloatingDraftDock={hasFloatingDraftDock}
                floatingOverlay={hasFloatingDraftDock ? draftReviewBanner : undefined}
                suppressColumnChangesBanner={draftActive}
                onProfileValueModeChange={sidePanelOpen ? undefined : setProfileValueMode}
                onPage={(offset) => {
                  const stepId = stepInspectionTarget?.stepId;
                  if (stepId) requestStepInspection(stepId, offset, inspectionColumnWindowRef.current, "row");
                  else
                    requestPage(offset, filterModelRef.current, {
                      columnWindow: desiredColumnWindow.current,
                      reason: "row"
                    });
                }}
                pageSize={pageSize}
                defaultColumnWidth={webviewConfig.defaultColumnWidth}
                insightsOnOpen={inspectionMode ? false : webviewConfig.insightsOnOpen}
                busy={loading || Boolean(pendingStepInspection && pendingStepInspection.reason !== "projection")}
                projecting={projectionLoading || pendingStepInspection?.reason === "projection"}
                viewContextId={
                  inspectionMode ? `inspection:${stepInspectionTarget?.stepId ?? "loading"}` : activeViewContextId
                }
                goToColumnId={goToColumnRequest?.columnId}
                goToColumnRequestId={goToColumnRequest?.requestId}
                goToRowRequestId={goToRowRequestId}
                findRequest={inspectionMode ? undefined : findRequest}
                onFindCells={inspectionMode ? undefined : findCells}
                findUnavailableReason={
                  supportsViewingCapability(displayMetadata.capabilities, "find")
                    ? undefined
                    : `Find is unavailable for ${dataBackendLabel(displayMetadata.backend)} dataframes.`
                }
                {...(replaceAvailability ? { replace: replaceAvailability } : {})}
                onReplace={replaceFromFind}
                onGoToColumnHandled={handleColumnReveal}
                viewState={inspectionMode ? inspectionGridViewState : gridViewState}
                viewStateRestoreVersion={
                  inspectionMode ? (stepInspection?.outputPage.offset ?? 0) : viewStateRestoreVersion
                }
                diff={stepInspection?.diff ?? (metadata?.draftStep ? diff : undefined)}
                beforePage={stepInspection?.inputPage ?? draftBefore?.page}
                beforeSchema={stepInspection?.inputSchema ?? draftBefore?.schema}
                viewControlsDisabled={inspectionMode || importOptionsPending}
                viewControlsDisabledReason={
                  importOptionsPending ? "View controls are unavailable while import options are changing." : undefined
                }
                filterControlsDisabled={mutationPending || !filterSupported}
                filterControlsDisabledReason={
                  mutationPending ? "Wait for the cleaning step to finish before filtering or sorting." : undefined
                }
                sortControlsDisabled={mutationPending || !sortSupported}
                sortControlsDisabledReason={
                  mutationPending ? "Wait for the cleaning step to finish before filtering or sorting." : undefined
                }
                profilesDisabled={!profileSupported}
                sortRules={inspectionMode ? [] : filterModel.sort}
                onSortColumn={(column, direction) =>
                  inspectionMode || !sortSupported
                    ? undefined
                    : applyFilters({
                        ...filterModelRef.current,
                        sort: prioritizeSortRule(filterModelRef.current.sort, {
                          column,
                          direction,
                          nulls: filterModelRef.current.sort.find((rule) => rule.column === column)?.nulls ?? "last"
                        })
                      })
                }
                onClearSortColumn={(column) =>
                  inspectionMode || !sortSupported
                    ? undefined
                    : applyFilters({
                        ...filterModelRef.current,
                        sort: filterModelRef.current.sort.filter((rule) => rule.column !== column)
                      })
                }
                onApplyCellFilter={(filter) => {
                  if (inspectionMode || !filterSupported) return;
                  applyFilters(replaceViewColumnFilter(filterModelRef.current, filter));
                }}
                onRequestOperationIntent={inspectionMode ? undefined : (intent) => requestOperationIntent(intent)}
                onApplyProfileFilter={(filter) => {
                  if (inspectionMode || !filterSupported) return;
                  setFilterPanelTarget((current) => ({ ...current, column: filter.column }));
                  openSidePanel(
                    "column",
                    document.activeElement instanceof HTMLElement ? document.activeElement : undefined
                  );
                  flushGridViewState();
                  applyFilters(replaceViewColumnFilter(filterModelRef.current, filter));
                }}
                onOpenFilter={(column) => {
                  if (inspectionMode || !filterSupported) return;
                  setFilterPanelTarget((current) => ({ column, openKey: current.openKey + 1 }));
                  openSidePanel(
                    "filters",
                    document.activeElement instanceof HTMLElement ? document.activeElement : undefined
                  );
                  requestValues(column);
                }}
                onVisibleSummaryColumnsChange={
                  inspectionMode || !profileSupported ? () => undefined : updateVisibleSummaryColumns
                }
                onVisibleColumnRangeChange={handleVisibleColumnRange}
                onLookupFilesDropped={handleLookupFilesDropped}
                onViewStateChange={inspectionMode || importOptionsPending ? () => undefined : publishGridViewState}
              />
            ) : (
              <SessionEmptyState inspectionMode={inspectionMode} sessionOpenProgress={sessionOpenProgress} />
            )}
            {(!hasFloatingDraftDock || !(displayMetadata && displayPage)) && draftReviewBanner}
          </section>
          {sidePanelOpen && !inspectionMode && (profileSupported || filterPanelSupported) && (
            <AppInsightsDrawer
              metadata={metadata}
              summaries={summaries}
              datasetStatsPending={datasetStatsPending}
              statsError={backgroundDiagnostics.get("stats")?.message}
              statsRequestDisabled={loading || projectionLoading || mutationPending || importOptionsPending}
              schemaById={schemaById}
              selectedSummaryColumnId={selectedSummaryColumnId}
              summaryPanelView={summaryPanelView}
              profileSupported={profileSupported}
              filterPanelSupported={filterPanelSupported}
              filterSupported={filterSupported}
              sortSupported={sortSupported}
              columnValuesSupported={columnValuesSupported}
              filterPanelLabel={filterPanelLabel}
              sidePanelLabel={sidePanelLabel}
              filterModel={filterModel}
              failedSort={failedPageRequest?.changesView ? failedPageRequest.model.sort : undefined}
              columnValues={columnValues}
              canSearchValues={
                activeViewContextId !== "" &&
                (pageRequestLifecycle.pendingViewContextId === undefined ||
                  pageRequestLifecycle.pendingViewContextId === activeViewContextId)
              }
              filterPanelTarget={filterPanelTarget}
              defaultAdvancedFilter={webviewConfig.filterMode === "advanced"}
              filtersDisabled={mutationPending || importOptionsPending}
              profileValueMode={profileValueMode}
              compareColumnIds={compareColumnPair}
              pairAnalysis={pairAnalysis}
              pairAnalysisPending={pairAnalysisPending}
              pairAnalysisError={pairAnalysisError}
              dataHealth={dataHealth}
              dataHealthPending={dataHealthPending}
              dataHealthError={dataHealthError}
              healthStagingDisabledReason={healthStagingDisabledReason}
              onClose={closeSidePanel}
              onRequestStats={() => requestStatsForConfirmedView()}
              onSelectView={selectSummaryPanelView}
              onCompareColumnIdsChange={(columnIds) => {
                if (metadata) setCompareColumnSelection({ sessionId: metadata.sessionId, columnIds });
              }}
              onRequestPairAnalysis={() => {
                if (compareColumnPair) requestPairAnalysis(compareColumnPair, 1);
              }}
              onScanDataHealth={() => requestDataHealth(1)}
              onStageHealthStep={stageHealthStep}
              onProfileValueModeChange={setProfileValueMode}
              onShowMoreValues={
                filterSupported && columnValuesSupported && !mutationPending && !importOptionsPending
                  ? (column) => {
                      setFilterPanelTarget((current) => ({ column, openKey: current.openKey + 1 }));
                      selectSidePanelView("filters");
                      requestValues(column);
                    }
                  : undefined
              }
              onApplyFilterModel={applyFilters}
              onRequestValues={requestValues}
              onQuickTransform={(operationKind) => requestOperationIntent({ action: "open", operationKind })}
            />
          )}
        </section>
      </div>
      <SessionActivityOverlay
        sessionModeChangePending={sessionModeChangePending}
        sessionModeChangeTarget={sessionModeChangeTarget}
        importActivity={importActivity}
        onCancelImportChange={() => vscode.postMessage({ kind: "cancelImportChange" })}
      />
      {metadata && operationDialog && (
        <Suspense fallback={null}>
          <OperationBuilder
            key={`${operationDialog.kind ?? "none"}:${operationDialog.editingStep?.id ?? "new"}:${
              operationDialog.initialParams === undefined ? "" : JSON.stringify(operationDialog.initialParams)
            }`}
            metadata={metadata}
            filterModel={filterModel}
            initialKind={operationDialog.kind}
            initialStep={operationDialog.editingStep}
            initialParams={operationDialog.initialParams}
            allowedKinds={operationDialog.allowedKinds}
            editInputSchema={operationDialog.editingStepInputSchema}
            sampleRows={operationDialog.editingStep === undefined ? byExampleSampleRows : undefined}
            summaries={inspectionMode ? [] : summaries}
            busy={loading || mutationPending || projectionLoading || importOptionsPending}
            previewError={
              foregroundError?.form?.dialog === operationDialog
                ? { kind: foregroundError.form.kind, message: foregroundError.message }
                : undefined
            }
            onOperationChange={clearOperationError}
            onClose={() => {
              if (foregroundRequest.current !== "mutation") closeOperationDialog();
            }}
            onPreview={previewStep}
          />
        </Suspense>
      )}
    </main>
  );
}

function initialColumnWindow(): ColumnWindow {
  return { offset: 0, limit: webviewConfig.fetchColumnBlockSize };
}
