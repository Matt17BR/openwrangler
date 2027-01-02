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
import type { ColumnSummary, DataDiff, LiveGridPage, SessionMetadata } from "../shared/protocol";
import { dataBackendLabel, supportsAnalyticsCapability, supportsViewingCapability } from "../shared/protocol";
import {
  emptyFilterModel,
  hasActiveViewQuery,
  prioritizeSortRule,
  replaceViewColumnFilter,
  type FilterModel
} from "../shared/filterModel";
import type { SerializedGridViewState } from "../shared/viewState";
import type { SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import { canStartOperation, operationTitle, supportsOperation } from "../shared/operations";
import { canRequestLiveSessionMode, cleaningUnavailableReason } from "../shared/sessionMode";
import { gridColumnOrderDiffersFromSchema } from "../shared/gridColumns";
import { ActiveFilterBar, type FilterBarRequestLifecycle } from "./filters/ActiveFilterBar";
import type { PromotedViewKind } from "./filters/viewPromotion";
import { emptyConfirmedFilterHistory, type ConfirmedFilterHistory } from "./filters/filterHistory";
import { DataGrid } from "./grid/DataGrid";
import { ExcelSheetBar } from "./grid/ExcelSheetBar";
import { CsvImportBar, isDelimitedFileSource, type DelimitedImportOptions } from "./components/CsvImportBar";
import type { SummaryPanelView } from "./summary/SummaryPanel";
import type { ProfileValueMode } from "./profileValueMode";
import { AppToolbar } from "./AppToolbar";
import { SchemaRail, defaultSchemaRailOpen } from "./SchemaRail";

const EMPTY_SUMMARIES: ColumnSummary[] = [];

const AppInsightsDrawer = lazy(() =>
  import("./AppInsightsDrawer").then((module) => ({ default: module.AppInsightsDrawer }))
);
const OperationBuilder = lazy(() =>
  import("./operations/OperationBuilder").then((module) => ({ default: module.OperationBuilder }))
);
const StepInspectionPanel = lazy(() =>
  import("./StepInspectionPanel").then((module) => ({ default: module.StepInspectionPanel }))
);
import {
  CopiedPlanBanner,
  DraftReviewBanner,
  EngineAdvisorBanner,
  ForegroundErrorBanner,
  NotebookVariableStaleBanner,
  RequestProgressBanner,
  SavedFilePlanBanner,
  SessionActivityOverlay,
  SessionEmptyState,
  SourceFileChangedBanner,
  SourceRefreshedPill,
  TerminalOpenErrorView
} from "./AppBanners";
import { canRestoreFocusTo, readWebviewConfig, scheduleWebviewFocusRestoration } from "./appWebviewConfig";
import { handleAppKeyboardShortcut } from "./appKeyboardShortcuts";
import { useFindAndReplaceLifecycle } from "./useFindAndReplaceLifecycle";
import { useStepInspectionLifecycle } from "./useStepInspectionLifecycle";
import { useRefState } from "./useRefState";
import { vscode } from "./vscodeApi";
import type {
  ColumnRevealRequest,
  ColumnRevealSynchronization,
  ColumnWindow,
  ConfirmedView,
  ConfirmedViewState,
  DiffBeforeState,
  ForegroundError,
  MutationSnapshot,
  OperationIntent,
  PendingPageRequest,
  QueuedOperationIntent,
  QueuedStepSelection,
  SourceRefreshedNotice
} from "./appState";
import { useOperationDialogLifecycle } from "./operationDialogLifecycle";
import { useImportOptionsLifecycle } from "./importOptionsLifecycle";
import { useInsightsPanelLifecycle } from "./insightsPanelLifecycle";
import { useProgressiveProfilingLifecycle } from "./progressiveProfilingLifecycle";
import { useRendererPresentationLifecycle } from "./rendererPresentationLifecycle";
import { useSessionModeChangeLifecycle } from "./sessionModeChangeLifecycle";
import { useAppCleaningActions } from "./useAppCleaningActions";
import { useAppHostMessageHandler } from "./useAppHostMessageHandler";
import { useAppViewQueries } from "./useAppViewQueries";
import type { RequestProgressNotice } from "../shared/requestProgress";
import type { EngineAdvisorNotice } from "../shared/engineAdvisor";

const webviewConfig = readWebviewConfig();
const pageSize = webviewConfig.fetchBlockSize;
const viewRequestEpoch = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
let lastViewRequestSequence = 0;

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
  const [excelSheets, setExcelSheets] = useState<
    { sessionId: string; sheets: readonly string[]; activeSheet?: string } | undefined
  >();
  const [sourceFileChangedSessionId, setSourceFileChangedSessionId] = useState<string | undefined>();
  const [notebookVariableStaleSessionId, setNotebookVariableStaleSessionId] = useState<string | undefined>();
  const [sourceRefreshedNotice, setSourceRefreshedNotice] = useState<SourceRefreshedNotice | undefined>();
  const [autoRefreshPaused, setAutoRefreshPaused] = useState(false);
  const [savedFilePlanNotice, setSavedFilePlanNotice] = useState<
    { sessionId: string; stepCount: number } | undefined
  >();
  const pendingPromoteActionRef = useRef<
    | { kind: "operation"; intent: OperationIntent }
    | { kind: "promoteView"; viewKind: PromotedViewKind }
    | { kind: "stageHealthStep"; step: Parameters<typeof stageHealthStep>[0] }
    | undefined
  >(undefined);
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
  const closeSchemaRail = useCallback(() => setSchemaRailPreference(false), []);
  const pendingPromotedViewRef = useRef<{ stepId: string; kind: PromotedViewKind } | undefined>(undefined);
  const [goToRowRequestId, setGoToRowRequestId] = useState(0);
  const [csvImportBarOpen, setCsvImportBarOpen] = useState(false);
  const requestGoToRowRef = useRef<() => boolean>(() => false);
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

  const {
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
  } = useAppCleaningActions({
    pageSize,
    metadataRef,
    filterModelRef,
    gridViewStateRef,
    copiedPlanPendingRef,
    foregroundRequestRef: foregroundRequest,
    latestPageRequestRef: latestPageRequest,
    mutationSnapshotRef: mutationSnapshot,
    desiredColumnWindowRef: desiredColumnWindow,
    planActionReturnFocusRef: planActionReturnFocus,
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
  });

  const {
    applyFilters,
    applyPromotedViewClear,
    changeViewSortAction,
    clearFilterColumnAction,
    handleVisibleColumnRange,
    requestPage,
    restoreViewAfterPageFailure,
    retryFailedPage,
    undoLatestFilter
  } = useAppViewQueries({
    pageSize,
    fetchColumnBlockSize: webviewConfig.fetchColumnBlockSize,
    metadataRef,
    pageRef,
    filterModelRef,
    confirmedFilterHistoryRef,
    confirmedViewRef: confirmedView,
    latestPageRequestRef: latestPageRequest,
    lastIssuedPageRequestIdRef: lastIssuedPageRequestId,
    failedPageRequestRef,
    foregroundRequestRef: foregroundRequest,
    restoreGridFocusForPageRef: restoreGridFocusForPage,
    desiredColumnWindowRef: desiredColumnWindow,
    stepInspectionRef,
    stepInspectionTargetRef,
    pendingStepInspectionRef,
    inspectionColumnWindowRef,
    isImportOptionsPending,
    nextViewRequestId,
    captureConfirmedViewState,
    restoreConfirmedViewState,
    resetViewProfiling,
    storeMetadata,
    storeFilterModel,
    storeFailedPageRequest,
    setForegroundError,
    setPageRequestLifecycle,
    setLoading,
    setProjectionLoading,
    requestStepInspection
  });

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
    applyPromotedViewClear,
    beginMutation,
    captureConfirmedViewState,
    changeViewSortAction,
    clearFilterColumnAction,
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
    promoteViewQuery,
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
    setExcelSheets,
    setSourceFileChangedSessionId,
    setNotebookVariableStaleSessionId,
    setSourceRefreshedNotice,
    setAutoRefreshPaused,
    setSavedFilePlanNotice,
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
      ? "Inspector and filters"
      : sortSupported
        ? "Inspector and sorts"
        : "Inspector"
    : filterPanelLabel;

  useEffect(() => {
    if (summaryPanelView === "compare" && !pairAnalysisSupported) selectSidePanelView("column");
    else if (summaryPanelView === "health" && !dataHealthSupported) selectSidePanelView("column");
  }, [dataHealthSupported, pairAnalysisSupported, selectSidePanelView, summaryPanelView]);

  const canPromoteFromViewing =
    metadata !== undefined &&
    metadata.mode === "viewing" &&
    canRequestLiveSessionMode(metadata, "editing") &&
    !copiedPlanPending &&
    !sessionModeChangePending;

  const requestOperationOrPromote = useCallback(
    (intent: OperationIntent) => {
      const current = metadataRef.current;
      if (current && current.mode === "viewing" && canRequestLiveSessionMode(current, "editing")) {
        pendingPromoteActionRef.current = { kind: "operation", intent };
        requestSessionModeChange(
          "editing",
          document.activeElement instanceof HTMLElement ? document.activeElement : null
        );
        return;
      }
      requestOperationIntent(intent);
    },
    [metadataRef, requestOperationIntent, requestSessionModeChange]
  );

  const promoteViewQueryOrSwitch = useCallback(
    (kind: PromotedViewKind) => {
      const current = metadataRef.current;
      if (current && current.mode === "viewing" && canRequestLiveSessionMode(current, "editing")) {
        pendingPromoteActionRef.current = { kind: "promoteView", viewKind: kind };
        requestSessionModeChange(
          "editing",
          document.activeElement instanceof HTMLElement ? document.activeElement : null
        );
        return;
      }
      promoteViewQuery(kind);
    },
    [metadataRef, promoteViewQuery, requestSessionModeChange]
  );

  const stageHealthStepOrPromote = useCallback(
    (step: Parameters<typeof stageHealthStep>[0]) => {
      const current = metadataRef.current;
      if (current && current.mode === "viewing" && canRequestLiveSessionMode(current, "editing")) {
        pendingPromoteActionRef.current = { kind: "stageHealthStep", step };
        requestSessionModeChange(
          "editing",
          document.activeElement instanceof HTMLElement ? document.activeElement : null
        );
        return;
      }
      stageHealthStep(step);
    },
    [metadataRef, requestSessionModeChange, stageHealthStep]
  );

  useEffect(() => {
    const pending = pendingPromoteActionRef.current;
    if (!pending) return;
    if (metadata?.mode === "editing") {
      pendingPromoteActionRef.current = undefined;
      if (pending.kind === "operation") requestOperationIntent(pending.intent);
      else if (pending.kind === "promoteView") promoteViewQuery(pending.viewKind);
      else stageHealthStep(pending.step);
      return;
    }
    if (!sessionModeChangePending) {
      pendingPromoteActionRef.current = undefined;
    }
  }, [
    metadata?.mode,
    metadata?.revision,
    metadata?.sessionId,
    promoteViewQuery,
    requestOperationIntent,
    sessionModeChangePending,
    stageHealthStep
  ]);

  useEffect(() => {
    if (!sourceRefreshedNotice || autoRefreshPaused) return;
    const timer = window.setTimeout(() => setSourceRefreshedNotice(undefined), 8_000);
    return () => window.clearTimeout(timer);
  }, [autoRefreshPaused, sourceRefreshedNotice]);

  const healthStagingDisabledReason = !metadata
    ? "Loading dataframe..."
    : metadata.mode !== "editing" && !canPromoteFromViewing
      ? cleaningUnavailableReason(metadata)
      : copiedPlanPending
        ? "Keep or discard the copied plan before changing steps."
        : loading || mutationPending || projectionLoading || importOptionsPending || sessionModeChangePending
          ? "Wait for the current request to finish before staging a draft step."
          : metadata.draftStep !== undefined
            ? "Apply or discard the current draft before staging another step."
            : undefined;

  useEffect(() => {
    requestGoToRowRef.current = () => {
      if (operationOpen || !metadataRef.current) return false;
      setGoToRowRequestId((current) => current + 1);
      return true;
    };
  }, [metadataRef, operationOpen]);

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
    handleAppKeyboardShortcut(event, {
      metadata,
      operationOpen,
      projectionLoading,
      foregroundRequest,
      stepInspectionTargetRef,
      requestGoToRowRef,
      requestFindRef,
      closeOperationDialog,
      clearStepInspection,
      closeSidePanel,
      sendPlanAction,
      requestOperationIntent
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
  const columnLayoutControlsEnabled =
    metadata !== undefined && !inspectionMode && !importOptionsPending && !copiedPlanPending;
  const canCommitColumnOrder =
    columnLayoutControlsEnabled &&
    metadata !== undefined &&
    canStartOperation(metadata, "selectColumns") &&
    gridColumnOrderDiffersFromSchema(metadata.schema, gridViewState.columnOrder, gridViewState.pinnedColumnIds);

  if (foregroundError && !metadata) {
    const showPythonRuntimeAction =
      /\bpython\b|missing_dependencies|dependency|runtime/iu.test(foregroundError.message) ||
      foregroundError.code === "missing_dependencies" ||
      foregroundError.code === "dependency_guard_failed";
    return (
      <TerminalOpenErrorView
        message={foregroundError.message}
        installDependencyAction={installDependencyAction}
        canChangeImportOptions={webviewConfig.canChangeImportOptions}
        importOptionsDisabled={importOptionsDisabled}
        importOptionsPending={importOptionsPending}
        runtimeDependencyInstallPending={runtimeDependencyInstallPending}
        onRequestImportOptionsChange={requestImportOptionsChange}
        onChangeRuntime={showPythonRuntimeAction ? () => vscode.postMessage({ kind: "changeRuntime" }) : undefined}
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
          canOpenCsvImportBar={isDelimitedFileSource(metadata?.source)}
          csvImportBarOpen={csvImportBarOpen}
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
          onToggleCsvImportBar={() => setCsvImportBarOpen((open) => !open)}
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

        {metadata &&
          webviewConfig.canChangeImportOptions &&
          isDelimitedFileSource(metadata.source) &&
          csvImportBarOpen && (
            <div id="openwrangler-csv-import-bar">
              <CsvImportBar
                key={JSON.stringify(metadata.source.importOptions ?? null)}
                source={metadata.source}
                busy={importOptionsDisabled}
                onApply={(importOptions: DelimitedImportOptions) => {
                  flushGridViewState();
                  vscode.postMessage({ kind: "applyImportOptions", importOptions });
                }}
                onClose={() => setCsvImportBarOpen(false)}
              />
            </div>
          )}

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
        {metadata && sourceFileChangedSessionId === metadata.sessionId && (
          <SourceFileChangedBanner
            sourceLabel={metadata.source.label}
            hasSteps={metadata.steps.length > 0 || metadata.draftStep !== undefined}
            disabled={loading || mutationPending || importOptionsPending}
            onReload={() => {
              setSourceFileChangedSessionId(undefined);
              vscode.postMessage({ kind: "reloadSourceFile" });
            }}
            onDismiss={() => {
              setSourceFileChangedSessionId(undefined);
              vscode.postMessage({ kind: "dismissSourceFileChanged" });
            }}
          />
        )}
        {metadata && notebookVariableStaleSessionId === metadata.sessionId && (
          <NotebookVariableStaleBanner
            sourceLabel={metadata.source.label}
            disabled={loading || mutationPending || importOptionsPending}
            onRefresh={() => {
              flushGridViewState();
              setNotebookVariableStaleSessionId(undefined);
              vscode.postMessage({ kind: "reloadNotebookVariable" });
            }}
            onDismiss={() => {
              setNotebookVariableStaleSessionId(undefined);
              vscode.postMessage({ kind: "dismissNotebookVariableStale" });
            }}
          />
        )}
        {metadata &&
          (sourceRefreshedNotice?.sessionId === metadata.sessionId ||
            (autoRefreshPaused &&
              (metadata.source.kind === "file" || metadata.source.kind === "notebookVariable"))) && (
            <SourceRefreshedPill
              notice={sourceRefreshedNotice?.sessionId === metadata.sessionId ? sourceRefreshedNotice : undefined}
              autoRefreshPaused={autoRefreshPaused}
              onToggleAutoRefresh={(paused) => {
                setAutoRefreshPaused(paused);
                vscode.postMessage({ kind: "setAutoRefreshPaused", paused });
              }}
              onDismiss={() => setSourceRefreshedNotice(undefined)}
            />
          )}
        {metadata && savedFilePlanNotice && savedFilePlanNotice.sessionId === metadata.sessionId && (
          <SavedFilePlanBanner
            stepCount={savedFilePlanNotice.stepCount}
            disabled={loading || mutationPending || importOptionsPending}
            onRestore={() => {
              setSavedFilePlanNotice(undefined);
              vscode.postMessage({ kind: "restoreSavedFilePlan" });
            }}
            onDismiss={() => {
              setSavedFilePlanNotice(undefined);
              vscode.postMessage({ kind: "dismissSavedFilePlan" });
            }}
          />
        )}
        {metadata && inspectionMode && (
          <Suspense fallback={null}>
            <StepInspectionPanel
              key={JSON.stringify([metadata.sessionId, stepInspectionTarget?.stepId])}
              operationTitle={selectedInspectionStep ? operationTitle(selectedInspectionStep.kind) : undefined}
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
              summaries={inspectionMode ? EMPTY_SUMMARIES : summaries}
              selectedColumnId={gridViewState.selectedColumnId}
              addedColumnIds={draftAddedColumnIds}
              columnOrder={gridViewState.columnOrder}
              pinnedColumnIds={gridViewState.pinnedColumnIds}
              onColumnOrderChange={columnLayoutControlsEnabled ? updateGridColumnOrder : undefined}
              onPinnedColumnIdsChange={columnLayoutControlsEnabled ? updatePinnedColumnIds : undefined}
              onCommitColumnOrder={
                metadata && metadata.mode === "editing" && !inspectionMode && !copiedPlanPending
                  ? commitGridColumnOrder
                  : undefined
              }
              canCommitColumnOrder={canCommitColumnOrder}
              onSelectColumn={requestColumnReveal}
              onClose={closeSchemaRail}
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
                canPromoteFilters={
                  (canStartOperation(metadata, "filterRows") ||
                    (canPromoteFromViewing && supportsOperation(metadata.capabilities, "filterRows"))) &&
                  !copiedPlanPending
                }
                canPromoteSort={
                  (canStartOperation(metadata, "sortRows") ||
                    (canPromoteFromViewing && supportsOperation(metadata.capabilities, "sortRows"))) &&
                  !copiedPlanPending
                }
                promoteFiltersTitle={
                  canPromoteFromViewing
                    ? "Switch to Editing and add a Filter rows cleaning step from the active viewing filters."
                    : metadata.mode !== "editing"
                      ? cleaningUnavailableReason(metadata)
                      : undefined
                }
                promoteSortTitle={
                  canPromoteFromViewing
                    ? "Switch to Editing and add a Sort rows cleaning step from the active viewing sort."
                    : metadata.mode !== "editing"
                      ? cleaningUnavailableReason(metadata)
                      : undefined
                }
                requestLifecycle={pageRequestLifecycle}
                onApply={applyFilters}
                onUndo={undoLatestFilter}
                onPromoteFilters={() => promoteViewQueryOrSwitch("filterRows")}
                onPromoteSort={() => promoteViewQueryOrSwitch("sortRows")}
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
                onRequestOperationIntent={
                  inspectionMode || (metadata && metadata.mode !== "editing" && !canPromoteFromViewing)
                    ? undefined
                    : requestOperationOrPromote
                }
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
            {!inspectionMode &&
              metadata &&
              excelSheets &&
              excelSheets.sessionId === metadata.sessionId &&
              excelSheets.sheets.length > 1 && (
                <ExcelSheetBar
                  sheets={excelSheets.sheets}
                  activeSheet={excelSheets.activeSheet}
                  disabled={loading || mutationPending || importOptionsPending}
                  onSelectSheet={(sheetName) => vscode.postMessage({ kind: "switchExcelSheet", sheetName })}
                />
              )}
            {(!hasFloatingDraftDock || !(displayMetadata && displayPage)) && draftReviewBanner}
          </section>
          {sidePanelOpen && !inspectionMode && (profileSupported || filterPanelSupported) && (
            <Suspense fallback={null}>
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
                onStageHealthStep={stageHealthStepOrPromote}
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
                onQuickTransform={(operationKind) => requestOperationOrPromote({ action: "open", operationKind })}
              />
            </Suspense>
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
            samplePage={operationDialog.editingStep === undefined ? page : undefined}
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
