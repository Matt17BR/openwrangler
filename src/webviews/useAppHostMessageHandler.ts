import {
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction
} from "react";
import type {
  ColumnSummary,
  DataDiff,
  LiveGridPage,
  SessionMetadata,
  SessionMode,
  SessionOpenedResponse,
  StepInspectionResponse
} from "../shared/protocol";
import { isExactGridPage, supportsViewingCapability } from "../shared/protocol";
import type { FilterModel, ViewFilterRemovalTarget } from "../shared/filterModel";
import { encodeGridViewState, type GridViewState, type SerializedGridViewState } from "../shared/viewState";
import type { SessionOpenProgressStage } from "../shared/sessionOpenProgress";
import type { SessionPresentation } from "../shared/sessionRecovery";
import { canStartOperation } from "../shared/operations";
import type { FilterBarRequestLifecycle } from "./filters/ActiveFilterBar";
import {
  confirmLatestFilterUndo,
  recordConfirmedFilterTransition,
  type ConfirmedFilterHistory
} from "./filters/filterHistory";
import type { PromotedViewKind } from "./filters/viewPromotion";
import type { GridFindRequest, GridFindSettlement } from "./grid/useGridFind";
import type { ProgressiveProfileMessage, ProgressiveProfileSettlement } from "./progressiveProfilingLifecycle";
import type { StepInspectionResultMessage } from "./useStepInspectionLifecycle";
import type { SummaryPanelView } from "./summary/SummaryPanel";
import type { RequestProgressNotice } from "../shared/requestProgress";
import type { EngineAdvisorNotice } from "../shared/engineAdvisor";
import { publishLookupFileState } from "./operations/lookupFileChannel";
import { readWebviewConfig, scheduleWebviewFocusRestoration } from "./appWebviewConfig";
import {
  columnWindowFromPage,
  decodeAppHostMessage,
  withoutDatasetStats,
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
  type PendingPageRequest,
  type PendingStepInspection,
  type QueuedOperationIntent,
  type QueuedStepSelection,
  type RendererSynchronizationMessage,
  type SourceRefreshedNotice,
  type ViewSortActionTarget
} from "./appState";
import { vscode } from "./vscodeApi";
import { reportWebviewFailure } from "./WebviewErrorBoundary";

const webviewConfig = readWebviewConfig();
const pageSize = webviewConfig.fetchBlockSize;

function initialColumnWindow(): ColumnWindow {
  return { offset: 0, limit: webviewConfig.fetchColumnBlockSize };
}

interface AppHostMessageHandlerDependencies {
  acceptSynchronization: (synchronization: RendererSynchronizationMessage) => void;
  applyPromotedViewClear: (kind: PromotedViewKind, model: FilterModel) => void;
  beginMutation: (form?: OperationPreviewContext, redoViewRequestId?: string) => boolean;
  captureConfirmedViewState: () => ConfirmedViewState | undefined;
  changeViewSortAction: (target: ViewSortActionTarget) => void;
  clearFilterColumnAction: (target: ViewFilterRemovalTarget) => void;
  clearStepInspection: (notifyHost?: boolean, resumeProfiling?: boolean) => void;
  clearSynchronization: () => void;
  closeEditingDialog: () => void;
  closeOperationDialog: () => void;
  confirmView: (next: SessionMetadata, viewContextId: string, state?: SerializedGridViewState) => ConfirmedView;
  confirmedColumnWindow: RefObject<ColumnWindow>;
  confirmedFilterHistoryRef: MutableRefObject<ConfirmedFilterHistory>;
  confirmedView: RefObject<ConfirmedView | undefined>;
  deleteStep: (stepId: string) => void;
  desiredColumnWindow: RefObject<ColumnWindow>;
  failedPageRequestRef: MutableRefObject<PendingPageRequest | undefined>;
  foregroundRequest: RefObject<"mutation" | { kind: "page"; viewRequestId: string } | undefined>;
  goToColumnRequestRef: MutableRefObject<ColumnRevealRequest | undefined>;
  gridViewStateRef: RefObject<GridViewState>;
  handleStepInspectionCleared: (resumeProfiling: boolean) => void;
  handleStepInspectionResult: (response: StepInspectionResultMessage) => void;
  inspectionColumnWindowRef: RefObject<ColumnWindow>;
  isImportOptionsPending: () => boolean;
  isModeChangePending: () => boolean;
  lastIssuedPageRequestId: RefObject<string | null>;
  latestPageRequest: RefObject<PendingPageRequest | undefined>;
  metadataRef: MutableRefObject<SessionMetadata | undefined>;
  mutationSnapshot: RefObject<MutationSnapshot | undefined>;
  nextViewRequestId: () => string;
  openSidePanel: (view: SummaryPanelView, returnTarget?: HTMLElement | null) => void;
  pendingPromotedViewRef: RefObject<{ stepId: string; kind: PromotedViewKind } | undefined>;
  planActionReturnFocus: RefObject<HTMLButtonElement | null>;
  promoteViewQuery: (kind: PromotedViewKind, expectedSessionId?: string, expectedRevision?: number) => void;
  reconcileSidePanelAvailability: (profileSupported: boolean, filterPanelSupported: boolean) => void;
  requestColumnReveal: (columnId: string, retainUntilSynchronization?: ColumnRevealSynchronization) => void;
  requestFindRef: RefObject<(action: GridFindRequest["action"]) => boolean>;
  requestGoToRowRef: RefObject<() => boolean>;
  requestImportOptionsChange: (actionId?: string, trigger?: HTMLButtonElement) => void;
  requestOperationIntent: (intent: OperationIntent, expectedSessionId?: string, expectedRevision?: number) => void;
  requestStatsForConfirmedView: (attempt?: number) => void;
  requestStepInspection: (
    stepId: string,
    offset?: number,
    columnWindow?: ColumnWindow,
    reason?: PendingStepInspection["reason"]
  ) => void;
  resetConfirmedFilterHistory: () => void;
  resetGridViewState: () => void;
  resetStepInspection: (columnWindow?: ColumnWindow) => void;
  resetViewProfiling: (options?: {
    preserveColumnValuesFor?: FilterModel;
    initialSummaries?: ColumnSummary[];
    clearOwners?: boolean;
  }) => void;
  restartProfilingAfterMutation: (metadata: SessionMetadata) => void;
  restartProfilingForConfirmedView: () => void;
  restoreCleaningPlanFocus: (target: HTMLButtonElement | null) => void;
  restoreConfirmedViewState: (previous: ConfirmedViewState) => void;
  restoreGridFocusForPage: RefObject<string | undefined>;
  restoreHostGridViewState: (next: GridViewState) => void;
  restoreViewAfterPageFailure: (pendingPage: PendingPageRequest) => void;
  sendPlanAction: (
    action: "applyDraft" | "discardDraft" | "undoStep" | "redoStep",
    returnTarget?: HTMLButtonElement
  ) => void;
  setDiff: Dispatch<SetStateAction<DataDiff | undefined>>;
  setDraftBefore: Dispatch<SetStateAction<DiffBeforeState | undefined>>;
  setDraftWarnings: Dispatch<SetStateAction<string[]>>;
  setFilterPanelTarget: Dispatch<SetStateAction<{ column: string; openKey: number }>>;
  setForegroundError: Dispatch<SetStateAction<ForegroundError | undefined>>;
  setImportActivity: Dispatch<SetStateAction<{ activity: string; pendingEngine: string | undefined } | undefined>>;
  setImportOptionsRequestPending: (pending: boolean) => boolean;
  setKeepingCopiedPlan: Dispatch<SetStateAction<boolean>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setMutationPending: Dispatch<SetStateAction<boolean>>;
  setPageRequestLifecycle: Dispatch<SetStateAction<FilterBarRequestLifecycle & { pendingViewContextId?: string }>>;
  setProjectionLoading: Dispatch<SetStateAction<boolean>>;
  setRequestProgress: Dispatch<SetStateAction<RequestProgressNotice | undefined>>;
  setEngineAdvisor: Dispatch<SetStateAction<EngineAdvisorNotice | undefined>>;
  setExcelSheets: Dispatch<
    SetStateAction<{ sessionId: string; sheets: readonly string[]; activeSheet?: string } | undefined>
  >;
  setSourceFileChangedSessionId: Dispatch<SetStateAction<string | undefined>>;
  setNotebookVariableStaleSessionId: Dispatch<SetStateAction<string | undefined>>;
  setSourceRefreshedNotice: Dispatch<SetStateAction<SourceRefreshedNotice | undefined>>;
  setAutoRefreshPaused: Dispatch<SetStateAction<boolean>>;
  setSavedFilePlanNotice: Dispatch<SetStateAction<{ sessionId: string; stepCount: number } | undefined>>;
  setQueuedOperationIntent: Dispatch<SetStateAction<QueuedOperationIntent | undefined>>;
  setQueuedStepSelection: Dispatch<SetStateAction<QueuedStepSelection | undefined>>;
  setRemainingMissingCells: Dispatch<SetStateAction<number | undefined>>;
  setRuntimeDependencyInstallPending: Dispatch<SetStateAction<boolean>>;
  setSessionOpenProgress: Dispatch<SetStateAction<SessionOpenProgressStage | undefined>>;
  settleFindMessage: (
    message: { kind: "cellsFound" | "error" | "cancelled"; viewRequestId?: string } & GridFindSettlement
  ) => boolean;
  settleModeChange: (busy: boolean, targetMode: SessionMode) => void;
  settleProfileMessage: (response: ProgressiveProfileMessage) => ProgressiveProfileSettlement;
  stepInspectionRef: MutableRefObject<StepInspectionResponse | undefined>;
  stepInspectionTargetRef: MutableRefObject<PendingStepInspection | undefined>;
  storeConfirmedFilterHistory: (next: ConfirmedFilterHistory) => void;
  storeCopiedPlanPending: (next: boolean) => void;
  storeFailedPageRequest: (next: PendingPageRequest | undefined) => void;
  storeFilterModel: (next: FilterModel) => void;
  storeGoToColumnRequest: (next: ColumnRevealRequest | undefined) => void;
  storeMetadata: (next: SessionMetadata | undefined) => void;
  storePage: (next: LiveGridPage | undefined) => void;
  updateImportOptionsPending: (pending: boolean) => void;
}

export function useAppHostMessageHandler(deps: AppHostMessageHandlerDependencies): void {
  const depsRef = useRef(deps);
  useLayoutEffect(() => {
    depsRef.current = deps;
  });

  useEffect(() => {
    const handleMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin) return;
      const {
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
      } = depsRef.current;
      const installPresentation = (presentation: Omit<SessionPresentation, "code">) => {
        storeCopiedPlanPending(presentation.copiedPlanPending === true);
        setKeepingCopiedPlan(false);
        setDiff(presentation.draft?.diff);
        setRemainingMissingCells(presentation.draft?.remainingMissingCells);
        setDraftBefore(presentation.draft ? { schema: presentation.draft.beforeSchema } : undefined);
        setDraftWarnings(presentation.draft?.warnings ?? []);
      };
      const installSessionSnapshot = (
        response: SessionOpenedResponse,
        viewContextId: string,
        clearProfileOwners: boolean
      ) => {
        resetGridViewState();
        pendingPromotedViewRef.current = undefined;
        storeCopiedPlanPending(false);
        setKeepingCopiedPlan(false);
        resetStepInspection();
        setDraftBefore(undefined);
        setDiff(undefined);
        setRemainingMissingCells(undefined);
        setDraftWarnings([]);
        resetConfirmedFilterHistory();
        resetViewProfiling({
          initialSummaries: supportsViewingCapability(response.metadata.capabilities, "profile")
            ? response.summaries
            : [],
          clearOwners: clearProfileOwners
        });
        reconcileSidePanelAvailability(
          supportsViewingCapability(response.metadata.capabilities, "profile"),
          supportsViewingCapability(response.metadata.capabilities, "filter") ||
            supportsViewingCapability(response.metadata.capabilities, "sort")
        );
        confirmView(response.metadata, viewContextId);
        storeMetadata(response.metadata);
        storeFilterModel(response.metadata.filterModel);
        storePage(response.page);
        const openedWindow = columnWindowFromPage(response.metadata, response.page, initialColumnWindow());
        confirmedColumnWindow.current = openedWindow;
        desiredColumnWindow.current = openedWindow;
        inspectionColumnWindowRef.current = openedWindow;
      };
      const decoded = decodeAppHostMessage(event.data);
      if (!decoded) return;
      if (decoded.kind === "requestProgress") {
        setRequestProgress(decoded.progress ?? undefined);
        return;
      }
      if (decoded.kind === "engineAdvisor") {
        setEngineAdvisor(decoded.advisor ?? undefined);
        return;
      }
      if (decoded.kind === "excelSheets") {
        setExcelSheets(
          decoded.sheets.length > 1
            ? { sessionId: decoded.sessionId, sheets: decoded.sheets, activeSheet: decoded.activeSheet }
            : undefined
        );
        return;
      }
      if (decoded.kind === "sourceFileChanged") {
        setSourceFileChangedSessionId(decoded.changed ? decoded.sessionId : undefined);
        return;
      }
      if (decoded.kind === "notebookVariableStale") {
        setNotebookVariableStaleSessionId(decoded.stale ? decoded.sessionId : undefined);
        return;
      }
      if (decoded.kind === "sourceRefreshed") {
        setSourceRefreshedNotice(decoded.notice);
        return;
      }
      if (decoded.kind === "autoRefreshState") {
        setAutoRefreshPaused(decoded.paused);
        return;
      }
      if (decoded.kind === "savedFilePlanAvailable") {
        setSavedFilePlanNotice(
          decoded.stepCount > 0 ? { sessionId: decoded.sessionId, stepCount: decoded.stepCount } : undefined
        );
        return;
      }
      if (
        (decoded.kind === "cellsFound" || decoded.kind === "error" || decoded.kind === "cancelled") &&
        settleFindMessage(decoded)
      ) {
        return;
      }
      const recovery = decoded.kind === "sessionRecovered" ? decoded : undefined;
      const response = decoded.kind === "sessionRecovered" ? decoded.result : decoded;
      if (recovery) {
        const { context } = recovery;
        const current = metadataRef.current;
        const pending = latestPageRequest.current;
        const request = context.request;
        const bootstrap =
          !current &&
          recovery.snapshot &&
          request === null &&
          context.viewContextId === null &&
          context.lastPageRequestId === null;
        if (
          (!bootstrap &&
            (!current ||
              current.sessionId !== context.sessionId ||
              current.revision !== context.revision ||
              (confirmedView.current?.viewContextId ?? null) !== context.viewContextId ||
              lastIssuedPageRequestId.current !== context.lastPageRequestId)) ||
          isImportOptionsPending() ||
          isModeChangePending()
        )
          return;
        if (request?.kind === "getPage") {
          if (
            !pending ||
            pending.viewRequestId !== request.viewRequestId ||
            typeof foregroundRequest.current !== "object" ||
            foregroundRequest.current.viewRequestId !== request.viewRequestId
          )
            return;
        } else if (request) {
          if (
            foregroundRequest.current !== "mutation" ||
            mutationSnapshot.current?.redoViewRequestId !== request.viewRequestId
          )
            return;
        } else if (foregroundRequest.current !== undefined) return;

        if (recovery.snapshot) {
          if (bootstrap) {
            lastIssuedPageRequestId.current = null;
            setImportOptionsRequestPending(false);
            setLoading(false);
          }
          installSessionSnapshot(recovery.snapshot, recovery.offeredViewContextId, false);
          installPresentation(recovery.presentation);
          restoreHostGridViewState(recovery.viewState);
          const fresh = captureConfirmedViewState();
          if (!fresh) return;
          // Rollback and Retry must refer to the replacement, never its retired profiles or page.
          if (pending) {
            latestPageRequest.current = {
              ...pending,
              viewContextId: recovery.offeredViewContextId,
              previousConfirmedState: fresh,
              filterHistoryUndoTarget: undefined
            };
            setPageRequestLifecycle({
              pendingRequestId: pending.viewRequestId,
              pendingViewContextId: recovery.offeredViewContextId
            });
          }
          const failed = failedPageRequestRef.current;
          if (failed)
            storeFailedPageRequest({
              ...failed,
              viewContextId: recovery.offeredViewContextId,
              previousConfirmedState: fresh,
              filterHistoryUndoTarget: undefined
            });
          if (mutationSnapshot.current) mutationSnapshot.current = { ...mutationSnapshot.current, view: fresh };
          if (!response) restartProfilingForConfirmedView();
        } else {
          resetViewProfiling();
          resetConfirmedFilterHistory();
          clearStepInspection(false, false);
        }
      }
      if (!response) return;
      if (response.kind === "error" || response.kind === "cancelled") {
        const pendingPromotion = pendingPromotedViewRef.current;
        if (pendingPromotion && metadataRef.current?.draftStep?.id !== pendingPromotion.stepId) {
          pendingPromotedViewRef.current = undefined;
        }
      }
      if (response.kind === "sessionOpenProgress") {
        setSessionOpenProgress(response.stage ?? undefined);
        return;
      }
      if (response.kind === "rendererSynchronization") {
        const current = metadataRef.current;
        const matchesSession =
          response.sessionId === null && response.revision === null
            ? current === undefined
            : current?.sessionId === response.sessionId && current.revision === response.revision;
        if (matchesSession) {
          const reveal = goToColumnRequestRef.current;
          if (reveal) {
            const retainUntilSynchronization = reveal.retainUntilSynchronization;
            const retainedRevealMatches =
              retainUntilSynchronization?.sessionId === response.sessionId &&
              retainUntilSynchronization.revision === response.revision;
            // Cursor can report the target as visible before revealing Code
            // Preview narrows the editor. Keep the logical reveal alive while
            // the host says that layout transition is pending, then give the
            // settled layout a fresh request that DataGrid may complete.
            requestColumnReveal(
              reveal.columnId,
              retainedRevealMatches && response.layoutTransitionPending ? retainUntilSynchronization : undefined
            );
          }
          // This marker is the host's publication barrier. Commit every
          // authoritative message that preceded it before allowing recovery
          // pulls or a native view reveal to invalidate the marker.
          acceptSynchronization(response);
        }
        return;
      }
      if (response.kind === "requestImportOptionsChange") {
        requestImportOptionsChange(response.actionId);
        return;
      }
      if (response.kind === "importOptionsState") {
        updateImportOptionsPending(response.busy);
        setImportActivity(
          response.busy && response.activity !== undefined
            ? { activity: response.activity, pendingEngine: response.pendingEngine }
            : undefined
        );
        return;
      }
      if (response.kind === "runtimeDependencyInstallState") {
        setRuntimeDependencyInstallPending(response.busy);
        return;
      }
      if (response.kind === "lookupFileState") {
        publishLookupFileState(response.requestId, response.state);
        return;
      }
      if (response.kind === "sessionModeChangeState") {
        settleModeChange(response.busy, response.mode);
        return;
      }
      if (response.kind === "sessionPresentation") {
        const current = metadataRef.current;
        if (
          !current ||
          response.presentation.sessionId !== current.sessionId ||
          response.presentation.revision !== current.revision
        ) {
          return;
        }
        installPresentation(response.presentation);
        return;
      }
      if (response.kind === "stepInspectionCleared") {
        handleStepInspectionCleared(response.resumeProfiling);
        return;
      }
      if (response.kind === "stepInspectionResult") {
        handleStepInspectionResult(response);
        return;
      }
      if (response.kind === "viewState") {
        restoreHostGridViewState(response.state);
        return;
      }
      if (response.kind === "editorAction") {
        if (response.action === "selectStep") {
          const currentMetadata = metadataRef.current;
          const expectedSessionId = response.expectedSessionId ?? currentMetadata?.sessionId;
          if (
            !currentMetadata ||
            expectedSessionId !== currentMetadata.sessionId ||
            (response.expectedRevision !== undefined && response.expectedRevision !== currentMetadata.revision)
          ) {
            return;
          }
          const selection: QueuedStepSelection = {
            sessionId: currentMetadata.sessionId,
            revision: currentMetadata.revision,
            ...(response.stepId ? { stepId: response.stepId } : {})
          };
          setQueuedOperationIntent(undefined);
          if (isImportOptionsPending() || foregroundRequest.current) {
            setQueuedStepSelection(selection);
            return;
          }
          setQueuedStepSelection(undefined);
          if (response.stepId) requestStepInspection(response.stepId);
          else clearStepInspection();
          return;
        }
        if (response.action === "openDatasetSummary") {
          const current = metadataRef.current;
          if (
            !current ||
            response.expectedSessionId !== current.sessionId ||
            response.expectedRevision !== current.revision ||
            !supportsViewingCapability(current.capabilities, "profile") ||
            foregroundRequest.current ||
            isImportOptionsPending() ||
            isModeChangePending()
          )
            return;
          if (stepInspectionTargetRef.current) clearStepInspection();
          openSidePanel("dataset");
          requestStatsForConfirmedView();
          return;
        }
        if (isImportOptionsPending()) {
          setForegroundError({ message: "Wait for the current import-options change to finish." });
          return;
        }
        if (response.action === "openOperation") {
          requestOperationIntent(
            {
              action: "open",
              ...(response.operationKind === undefined ? {} : { operationKind: response.operationKind })
            },
            response.expectedSessionId,
            response.expectedRevision
          );
        } else if (response.action === "editLatest") {
          requestOperationIntent({ action: "editLatest" }, response.expectedSessionId, response.expectedRevision);
        } else if (response.action === "editStep") {
          const currentMetadata = metadataRef.current;
          const stepId = response.stepId;
          const selectedStep = currentMetadata?.steps.find((step) => step.id === stepId);
          if (
            !currentMetadata ||
            response.expectedSessionId !== currentMetadata.sessionId ||
            response.expectedRevision !== currentMetadata.revision ||
            !selectedStep ||
            !canStartOperation(currentMetadata, selectedStep.kind)
          ) {
            return;
          }
          setQueuedStepSelection(undefined);
          if (stepInspectionRef.current?.stepId === stepId || foregroundRequest.current === "mutation") {
            requestOperationIntent(
              { action: "editStep", stepId },
              response.expectedSessionId,
              response.expectedRevision
            );
          } else {
            setQueuedOperationIntent({
              action: "editStep",
              stepId,
              sessionId: currentMetadata.sessionId,
              revision: currentMetadata.revision
            });
            requestStepInspection(stepId);
          }
        } else if (response.action === "deleteStep") {
          const currentMetadata = metadataRef.current;
          const stepId = response.stepId;
          if (
            !currentMetadata ||
            response.expectedSessionId !== currentMetadata.sessionId ||
            response.expectedRevision !== currentMetadata.revision
          ) {
            return;
          }
          deleteStep(stepId);
        } else if (response.action === "clearFilterColumn") {
          clearFilterColumnAction(response);
        } else if (response.action === "goToRow") {
          requestGoToRowRef.current();
        } else if (response.action === "find") {
          requestFindRef.current("open");
        } else if (response.action === "replace") {
          requestFindRef.current("replace");
        } else if (response.action === "promoteViewFilters") {
          promoteViewQuery("filterRows", response.expectedSessionId, response.expectedRevision);
        } else if (response.action === "promoteViewSort") {
          promoteViewQuery("sortRows", response.expectedSessionId, response.expectedRevision);
        } else if (response.action === "openFilters") {
          if (stepInspectionTargetRef.current) return;
          const currentMetadata = metadataRef.current;
          if (
            !currentMetadata ||
            (!supportsViewingCapability(currentMetadata.capabilities, "filter") &&
              !supportsViewingCapability(currentMetadata.capabilities, "sort"))
          ) {
            return;
          }
          if (
            typeof response.column === "string" &&
            currentMetadata?.schema.filter((column) => column.name === response.column).length === 1
          ) {
            const column = response.column;
            setFilterPanelTarget((current) => ({ ...current, column }));
          }
          openSidePanel("filters");
        } else if (response.action === "changeViewSort") {
          if (!metadataRef.current || !supportsViewingCapability(metadataRef.current.capabilities, "sort")) {
            return;
          }
          changeViewSortAction({
            column: response.column,
            action: response.sortAction,
            expectedSessionId: response.expectedSessionId,
            expectedSortModelSignature: response.expectedSortModelSignature,
            expectedSortIndex: response.expectedSortIndex
          });
        } else if (response.action === "redoStep") {
          const current = metadataRef.current;
          if (
            !current ||
            (response.expectedSessionId !== undefined && response.expectedSessionId !== current.sessionId) ||
            (response.expectedRevision !== undefined && response.expectedRevision !== current.revision)
          )
            return;
          sendPlanAction("redoStep");
        } else {
          if (!beginMutation()) return;
          const columnWindow = desiredColumnWindow.current;
          vscode.postMessage({
            kind: "runtimeRequest",
            request: {
              kind: response.action,
              offset: 0,
              limit: pageSize,
              columnOffset: columnWindow.offset,
              columnLimit: columnWindow.limit
            }
          });
        }
        return;
      }

      const redoSnapshot =
        foregroundRequest.current === "mutation" && mutationSnapshot.current?.redoViewRequestId
          ? mutationSnapshot.current
          : undefined;
      const currentMetadata = metadataRef.current;
      const matchesRedoResponse = Boolean(
        redoSnapshot &&
        "viewRequestId" in response &&
        response.viewRequestId === redoSnapshot.redoViewRequestId &&
        currentMetadata?.sessionId === redoSnapshot.view.metadata.sessionId &&
        currentMetadata.revision === redoSnapshot.view.metadata.revision &&
        ((response.kind === "error" &&
          (response.sessionId === undefined || response.sessionId === currentMetadata.sessionId)) ||
          response.kind === "cancelled" ||
          (response.kind === "planUpdated" &&
            response.action === "redo" &&
            response.metadata.sessionId === currentMetadata.sessionId &&
            response.metadata.revision === response.revision &&
            response.revision === currentMetadata.revision + 1))
      );
      if (
        ((response.kind === "planUpdated" && response.action === "redo") ||
          (response.kind === "error" && response.code === "redo_unavailable")) &&
        !matchesRedoResponse
      )
        return;

      if (response.kind === "error") {
        if (redoSnapshot && !response.viewRequestId) return;
        if (response.viewRequestId && !matchesRedoResponse) {
          const pendingPage = latestPageRequest.current;
          if (pendingPage?.viewRequestId === response.viewRequestId) {
            latestPageRequest.current = undefined;
            setPageRequestLifecycle({ settledRequestId: response.viewRequestId });
            if (
              typeof foregroundRequest.current === "object" &&
              foregroundRequest.current.viewRequestId === response.viewRequestId
            ) {
              foregroundRequest.current = undefined;
              if (pendingPage.reason === "projection") setProjectionLoading(false);
              else setLoading(isImportOptionsPending());
            }
            restoreViewAfterPageFailure(pendingPage);
            if (recovery && !pendingPage.changesView) restartProfilingForConfirmedView();
            storeFailedPageRequest(pendingPage);
            setForegroundError({ message: response.message, code: response.code });
            return;
          }

          const settlement = settleProfileMessage(response);
          if (settlement.foregroundError)
            setForegroundError({ message: settlement.foregroundError, code: response.code });
          return;
        }
        const shouldRestoreMutation = foregroundRequest.current === "mutation";
        const previous = shouldRestoreMutation ? mutationSnapshot.current : undefined;
        if (shouldRestoreMutation) {
          const returnTarget = planActionReturnFocus.current;
          planActionReturnFocus.current = null;
          foregroundRequest.current = undefined;
          mutationSnapshot.current = undefined;
          setMutationPending(false);
          setLoading(isImportOptionsPending());
          setProjectionLoading(false);
          if (previous) {
            const restored =
              matchesRedoResponse && response.code === "redo_unavailable"
                ? { ...previous.view, metadata: { ...previous.view.metadata, canRedo: false } }
                : previous.view;
            restoreConfirmedViewState(restored);
            if (matchesRedoResponse && response.code === "redo_unavailable") restoreCleaningPlanFocus(returnTarget);
          }
        } else if (isImportOptionsPending()) {
          setForegroundError({ message: response.message, code: response.code });
          return;
        } else if (!metadataRef.current) {
          clearSynchronization();
          setLoading(false);
          setProjectionLoading(false);
          setRuntimeDependencyInstallPending(false);
        }
        setForegroundError({
          message: response.message,
          code: response.code,
          ...(previous?.form ? { form: previous.form } : {})
        });
        return;
      }

      if (response.kind === "cancelled") {
        if (redoSnapshot && !response.viewRequestId) return;
        if (!response.viewRequestId || matchesRedoResponse) {
          if (
            isImportOptionsPending() &&
            (response.targetRequestId === "change-import-options" ||
              response.targetRequestId.startsWith("reconfigure-import:"))
          ) {
            return;
          }
          const shouldRestoreMutation = foregroundRequest.current === "mutation";
          if (shouldRestoreMutation) {
            planActionReturnFocus.current = null;
            const previous = mutationSnapshot.current;
            foregroundRequest.current = undefined;
            mutationSnapshot.current = undefined;
            setMutationPending(false);
            setLoading(isImportOptionsPending());
            setProjectionLoading(false);
            if (previous) restoreConfirmedViewState(previous.view);
            setForegroundError({
              message: "The cleaning operation was cancelled.",
              ...(previous?.form ? { form: previous.form } : {})
            });
          } else if (isImportOptionsPending()) {
            return;
          } else if (!metadataRef.current) {
            clearSynchronization();
            setLoading(false);
            setProjectionLoading(false);
            setRuntimeDependencyInstallPending(false);
            setForegroundError({ message: "Opening the dataframe was cancelled." });
          }
          return;
        }
        const pendingPage = latestPageRequest.current;
        if (pendingPage?.viewRequestId === response.viewRequestId) {
          latestPageRequest.current = undefined;
          setPageRequestLifecycle({ settledRequestId: response.viewRequestId });
          if (
            typeof foregroundRequest.current === "object" &&
            foregroundRequest.current.viewRequestId === response.viewRequestId
          ) {
            foregroundRequest.current = undefined;
            if (pendingPage.reason === "projection") setProjectionLoading(false);
            else setLoading(isImportOptionsPending());
          }
          restoreViewAfterPageFailure(pendingPage);
          if (recovery && !pendingPage.changesView) restartProfilingForConfirmedView();
          storeFailedPageRequest(pendingPage);
          setForegroundError({ message: "Page request was cancelled." });
          return;
        }
        settleProfileMessage(response);
        return;
      }

      if (response.kind === "sessionOpened") {
        const current = metadataRef.current;
        if (current?.sessionId === response.metadata.sessionId && response.metadata.revision < current.revision) {
          return;
        }
        const preservesOpenOperation =
          current?.sessionId === response.metadata.sessionId && current.revision === response.metadata.revision;
        planActionReturnFocus.current = null;
        clearSynchronization();
        setImportOptionsRequestPending(false);
        if (!preservesOpenOperation) {
          setQueuedOperationIntent(undefined);
          setQueuedStepSelection(undefined);
          closeOperationDialog();
        }
        latestPageRequest.current = undefined;
        lastIssuedPageRequestId.current = null;
        setPageRequestLifecycle({});
        foregroundRequest.current = undefined;
        mutationSnapshot.current = undefined;
        setMutationPending(false);
        setLoading(false);
        setProjectionLoading(false);
        setRuntimeDependencyInstallPending(false);
        setForegroundError(undefined);
        storeFailedPageRequest(undefined);
        installSessionSnapshot(response, response.offeredViewContextId, true);
        if (response.presentation) installPresentation(response.presentation);
        if (response.viewState) restoreHostGridViewState(response.viewState);
        return;
      }

      if (response.kind === "page") {
        const pendingPage = latestPageRequest.current;
        if (!pendingPage || pendingPage.viewRequestId !== response.viewRequestId) return;
        latestPageRequest.current = undefined;
        setPageRequestLifecycle({ settledRequestId: response.viewRequestId });
        if (
          typeof foregroundRequest.current === "object" &&
          foregroundRequest.current.viewRequestId === response.viewRequestId
        ) {
          foregroundRequest.current = undefined;
          if (pendingPage.reason === "projection") setProjectionLoading(false);
          else setLoading(isImportOptionsPending());
        }
        setForegroundError(undefined);
        storeFailedPageRequest(undefined);

        const previousView = confirmedView.current;
        const sameView = Boolean(
          !recovery &&
          previousView &&
          previousView.viewContextId === pendingPage.viewContextId &&
          previousView.sessionId === response.metadata.sessionId
        );
        if (!sameView && !recovery) {
          resetViewProfiling({ preserveColumnValuesFor: response.metadata.filterModel });
        }
        const previousStats = sameView ? metadataRef.current?.stats : undefined;
        const nextMetadata = previousStats
          ? { ...response.metadata, stats: previousStats }
          : withoutDatasetStats(response.metadata);
        if (pendingPage.changesView && !recovery) {
          if (pendingPage.filterHistoryUndoTarget) {
            storeConfirmedFilterHistory(
              confirmLatestFilterUndo(
                confirmedFilterHistoryRef.current,
                pendingPage.filterHistoryUndoTarget,
                nextMetadata.filterModel
              )
            );
          } else {
            const previousFilterModel = pendingPage.previousConfirmedState?.metadata.filterModel;
            if (previousFilterModel) {
              storeConfirmedFilterHistory(
                recordConfirmedFilterTransition(
                  confirmedFilterHistoryRef.current,
                  previousFilterModel,
                  nextMetadata.filterModel
                )
              );
            }
          }
        }
        const recoveredViewState = recovery
          ? {
              ...recovery.viewState,
              viewport: {
                firstVisibleRow: pendingPage.changesView
                  ? response.page.offset
                  : gridViewStateRef.current.viewport.firstVisibleRow,
                scrollLeft: gridViewStateRef.current.viewport.scrollLeft
              }
            }
          : undefined;
        confirmView(
          nextMetadata,
          recovery?.offeredViewContextId ?? pendingPage.viewContextId,
          recoveredViewState ? encodeGridViewState(recoveredViewState) : undefined
        );
        storeMetadata(nextMetadata);
        storeFilterModel(nextMetadata.filterModel);
        storePage(response.page);
        confirmedColumnWindow.current = columnWindowFromPage(nextMetadata, response.page, pendingPage.columnWindow);
        if (recovery) {
          desiredColumnWindow.current = confirmedColumnWindow.current;
          inspectionColumnWindowRef.current = confirmedColumnWindow.current;
          installPresentation(recovery.presentation);
          if (recoveredViewState) restoreHostGridViewState(recoveredViewState);
        }
        restartProfilingForConfirmedView();
        if (restoreGridFocusForPage.current === response.viewRequestId) {
          restoreGridFocusForPage.current = undefined;
          scheduleWebviewFocusRestoration(() => {
            document
              .querySelector<HTMLElement>('[data-testid="data-grid-scroller"] [data-grid-row][tabindex="0"]')
              ?.focus();
          });
        }
        return;
      }

      if (response.kind === "stepPreview" || response.kind === "planUpdated") {
        if (redoSnapshot && !matchesRedoResponse) return;
        const planReturnTarget = planActionReturnFocus.current;
        planActionReturnFocus.current = null;
        if (!recovery) clearSynchronization();
        const previous = mutationSnapshot.current?.view;
        latestPageRequest.current = undefined;
        lastIssuedPageRequestId.current = null;
        setPageRequestLifecycle({});
        foregroundRequest.current = undefined;
        mutationSnapshot.current = undefined;
        setMutationPending(false);
        setLoading(isImportOptionsPending());
        setProjectionLoading(false);
        setForegroundError(undefined);
        storeFailedPageRequest(undefined);
        resetConfirmedFilterHistory();
        resetViewProfiling();
        const nextMetadata = withoutDatasetStats(response.metadata);
        const pendingPromotion = pendingPromotedViewRef.current;
        const appliedPromotion =
          response.kind === "planUpdated" &&
          response.action === "apply" &&
          pendingPromotion !== undefined &&
          nextMetadata.steps.at(-1)?.id === pendingPromotion.stepId
            ? pendingPromotion
            : undefined;
        if (response.kind === "stepPreview") {
          if (pendingPromotion && response.metadata.draftStep?.id !== pendingPromotion.stepId) {
            pendingPromotedViewRef.current = undefined;
          }
        } else if (response.action === "apply" || response.action === "discard") {
          pendingPromotedViewRef.current = undefined;
        }
        const shouldRestorePlanFocus =
          response.kind === "planUpdated" &&
          (response.action === "apply" ||
            response.action === "discard" ||
            (response.action === "undo" && nextMetadata.steps.length === 0) ||
            (response.action === "redo" && nextMetadata.canRedo !== true)) &&
          nextMetadata.draftStep === undefined;
        confirmView(nextMetadata, recovery?.offeredViewContextId ?? nextViewRequestId());
        storeMetadata(nextMetadata);
        storeFilterModel(nextMetadata.filterModel);
        storePage(response.page);
        const mutationWindow = columnWindowFromPage(nextMetadata, response.page, desiredColumnWindow.current);
        confirmedColumnWindow.current = mutationWindow;
        desiredColumnWindow.current = mutationWindow;
        inspectionColumnWindowRef.current = mutationWindow;
        if (response.kind === "stepPreview") {
          const addedColumnName = response.diff.addedColumns[0];
          const addedColumn = nextMetadata.schema.find((column) => column.name === addedColumnName);
          if (addedColumn) {
            requestColumnReveal(addedColumn.id, {
              sessionId: nextMetadata.sessionId,
              revision: response.revision
            });
          } else {
            storeGoToColumnRequest(undefined);
          }
        } else {
          storeGoToColumnRequest(undefined);
        }
        setDiff(response.kind === "stepPreview" ? response.diff : undefined);
        setRemainingMissingCells(response.kind === "stepPreview" ? response.remainingMissingCells : undefined);
        setDraftBefore(
          response.kind === "stepPreview" && previous
            ? {
                schema:
                  response.metadata.draftReplacesStepId === undefined
                    ? previous.metadata.schema
                    : (response.metadata.latestStepInputSchema ?? previous.metadata.schema),
                ...(response.metadata.draftReplacesStepId === undefined &&
                previous.page.offset === response.page.offset &&
                isExactGridPage(previous.page)
                  ? { page: previous.page }
                  : {})
              }
            : undefined
        );
        setDraftWarnings(response.kind === "stepPreview" ? (response.warnings ?? []) : []);
        if (recovery) {
          installPresentation(recovery.presentation);
          restoreHostGridViewState(recovery.viewState);
        } else if ((decoded.kind === "stepPreview" || decoded.kind === "planUpdated") && decoded.viewState) {
          restoreHostGridViewState(decoded.viewState);
        }
        if (response.kind === "stepPreview") closeOperationDialog();
        else {
          closeEditingDialog();
          clearStepInspection(false, false);
        }
        if (appliedPromotion) {
          applyPromotedViewClear(appliedPromotion.kind, nextMetadata.filterModel);
        } else {
          restartProfilingAfterMutation(nextMetadata);
        }
        if (shouldRestorePlanFocus) {
          restoreCleaningPlanFocus(planReturnTarget);
        }
        return;
      }

      if (
        response.kind === "summary" ||
        response.kind === "columnValues" ||
        response.kind === "datasetStats" ||
        response.kind === "columnPairAnalysis" ||
        response.kind === "dataHealth"
      ) {
        const settlement = settleProfileMessage(response);
        const current = metadataRef.current;
        if (settlement.stats && current) storeMetadata({ ...current, stats: settlement.stats });
        return;
      }
    };
    const listener = (event: MessageEvent<unknown>) => {
      try {
        handleMessage(event);
      } catch {
        reportWebviewFailure("message");
      }
    };
    window.addEventListener("message", listener);
    vscode.postMessage({ kind: "ready" });
    return () => {
      window.removeEventListener("message", listener);
    };
  }, []);
}
