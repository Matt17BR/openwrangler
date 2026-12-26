import { useCallback, useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { LiveGridPage, SessionMetadata, StepInspectionResponse } from "../shared/protocol";
import { supportsViewingCapability } from "../shared/protocol";
import {
  compactFilterModel,
  viewFilterRemovalSignature,
  viewSortModelSignature,
  type FilterModel,
  type ViewFilterRemovalTarget
} from "../shared/filterModel";
import type { FilterBarRequestLifecycle } from "./filters/ActiveFilterBar";
import { clearPromotedViewRule, type PromotedViewKind } from "./filters/viewPromotion";
import { latestConfirmedFilterUndo, sameConfirmedFilters, type ConfirmedFilterHistory } from "./filters/filterHistory";
import type { VisibleColumnRange } from "./grid/DataGrid";
import { vscode } from "./vscodeApi";
import {
  alignedColumnWindow,
  pageCoversColumnWindow,
  sameFilterModel,
  sameFilterRules,
  sameSortRules,
  withoutDatasetStats,
  type ApplyFilterOptions,
  type ColumnWindow,
  type ConfirmedView,
  type ConfirmedViewState,
  type ForegroundError,
  type PageRequestOptions,
  type PendingPageRequest,
  type PendingStepInspection,
  type ViewSortActionTarget
} from "./appState";

export interface UseAppViewQueriesOptions {
  readonly pageSize: number;
  readonly fetchColumnBlockSize: number;
  readonly metadataRef: MutableRefObject<SessionMetadata | undefined>;
  readonly pageRef: MutableRefObject<LiveGridPage | undefined>;
  readonly filterModelRef: MutableRefObject<FilterModel>;
  readonly confirmedFilterHistoryRef: MutableRefObject<ConfirmedFilterHistory>;
  readonly confirmedViewRef: MutableRefObject<ConfirmedView | undefined>;
  readonly latestPageRequestRef: MutableRefObject<PendingPageRequest | undefined>;
  readonly lastIssuedPageRequestIdRef: MutableRefObject<string | null>;
  readonly failedPageRequestRef: MutableRefObject<PendingPageRequest | undefined>;
  readonly foregroundRequestRef: MutableRefObject<"mutation" | { kind: "page"; viewRequestId: string } | undefined>;
  readonly restoreGridFocusForPageRef: MutableRefObject<string | undefined>;
  readonly desiredColumnWindowRef: MutableRefObject<ColumnWindow>;
  readonly stepInspectionRef: MutableRefObject<StepInspectionResponse | undefined>;
  readonly stepInspectionTargetRef: MutableRefObject<{ stepId: string } | undefined>;
  readonly pendingStepInspectionRef: MutableRefObject<PendingStepInspection | undefined>;
  readonly inspectionColumnWindowRef: MutableRefObject<ColumnWindow>;
  readonly promoteViewQueryRef: MutableRefObject<
    (kind: PromotedViewKind, expectedSessionId?: string, expectedRevision?: number) => void
  >;
  readonly applyPromotedViewClearRef: MutableRefObject<
    ((kind: PromotedViewKind, model: FilterModel) => void) | undefined
  >;
  readonly clearFilterColumnActionRef: MutableRefObject<(target: ViewFilterRemovalTarget) => void>;
  readonly changeViewSortActionRef: MutableRefObject<(target: ViewSortActionTarget) => void>;
  readonly isImportOptionsPending: () => boolean;
  readonly nextViewRequestId: () => string;
  readonly captureConfirmedViewState: () => ConfirmedViewState | undefined;
  readonly restoreConfirmedViewState: (previous: ConfirmedViewState) => void;
  readonly resetViewProfiling: (options?: { preserveColumnValuesFor?: FilterModel }) => void;
  readonly storeMetadata: (next: SessionMetadata | undefined) => void;
  readonly storeFilterModel: (next: FilterModel) => void;
  readonly storeFailedPageRequest: (next: PendingPageRequest | undefined) => void;
  readonly setForegroundError: Dispatch<SetStateAction<ForegroundError | undefined>>;
  readonly setPageRequestLifecycle: Dispatch<
    SetStateAction<FilterBarRequestLifecycle & { pendingViewContextId?: string }>
  >;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
  readonly setProjectionLoading: Dispatch<SetStateAction<boolean>>;
  readonly requestStepInspection: (
    stepId: string,
    offset?: number,
    columnWindow?: ColumnWindow,
    reason?: "row" | "projection"
  ) => void;
  readonly promoteViewQuery: (kind: PromotedViewKind, expectedSessionId?: string, expectedRevision?: number) => void;
}

export function useAppViewQueries({
  pageSize,
  fetchColumnBlockSize,
  metadataRef,
  pageRef,
  filterModelRef,
  confirmedFilterHistoryRef,
  confirmedViewRef,
  latestPageRequestRef,
  lastIssuedPageRequestIdRef,
  failedPageRequestRef,
  foregroundRequestRef,
  restoreGridFocusForPageRef,
  desiredColumnWindowRef,
  stepInspectionRef,
  stepInspectionTargetRef,
  pendingStepInspectionRef,
  inspectionColumnWindowRef,
  promoteViewQueryRef,
  applyPromotedViewClearRef,
  clearFilterColumnActionRef,
  changeViewSortActionRef,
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
  requestStepInspection,
  promoteViewQuery
}: UseAppViewQueriesOptions) {
  const restoreViewAfterPageFailure = useCallback(
    (pendingPage: PendingPageRequest) => {
      const previous = pendingPage.previousConfirmedState;
      if (pendingPage.changesView && previous) {
        restoreConfirmedViewState(previous);
      }
    },
    [restoreConfirmedViewState]
  );

  const requestPage = (
    offset: number,
    model = filterModelRef.current,
    options: PageRequestOptions = {}
  ): string | undefined => {
    if (isImportOptionsPending() || foregroundRequestRef.current === "mutation" || stepInspectionTargetRef.current) {
      return undefined;
    }
    const currentMetadata = metadataRef.current;
    const viewRequestId = nextViewRequestId();
    const previousContextId = confirmedViewRef.current?.viewContextId;
    const changesView = options.changesView ?? !previousContextId;
    const reason = options.reason ?? (changesView ? "view" : "row");
    const viewContextId = options.viewContextId ?? (changesView ? viewRequestId : (previousContextId ?? viewRequestId));
    const requestedWindow = options.columnWindow ?? desiredColumnWindowRef.current;
    const columnWindow: ColumnWindow = currentMetadata?.schema.length
      ? {
          offset: Math.max(0, Math.min(Math.floor(requestedWindow.offset), currentMetadata.schema.length - 1)),
          limit: Math.max(1, Math.min(256, Math.floor(requestedWindow.limit)))
        }
      : { offset: 0, limit: Math.max(1, Math.min(256, Math.floor(requestedWindow.limit))) };
    const previousConfirmedState = changesView
      ? (latestPageRequestRef.current?.previousConfirmedState ?? captureConfirmedViewState())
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
    latestPageRequestRef.current = pendingPage;
    lastIssuedPageRequestIdRef.current = viewRequestId;
    foregroundRequestRef.current = { kind: "page", viewRequestId };
    setPageRequestLifecycle({ pendingRequestId: viewRequestId, pendingViewContextId: viewContextId });
    desiredColumnWindowRef.current = columnWindow;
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
      const window = alignedColumnWindow(range, currentInspection.outputSchema.length, fetchColumnBlockSize);
      inspectionColumnWindowRef.current = window;
      if (pageCoversColumnWindow(inspectionMetadata, currentInspection.outputPage, window)) return;
      if (pendingStepInspectionRef.current) return;
      requestStepInspection(currentInspection.stepId, currentInspection.outputPage.offset, window, "projection");
      return;
    }

    const currentMetadata = metadataRef.current;
    const currentPage = pageRef.current;
    if (!currentMetadata || !currentPage) return;
    const window = alignedColumnWindow(range, currentMetadata.schema.length, fetchColumnBlockSize);
    desiredColumnWindowRef.current = window;
    if (pageCoversColumnWindow(currentMetadata, currentPage, window)) return;
    if (latestPageRequestRef.current) return;
    requestPage(currentPage.offset, currentMetadata.filterModel, {
      changesView: false,
      viewContextId: confirmedViewRef.current?.viewContextId,
      columnWindow: window,
      reason: "projection"
    });
  };

  const applyFilters = (model: FilterModel, options: ApplyFilterOptions = {}): string | undefined => {
    if (isImportOptionsPending() || foregroundRequestRef.current === "mutation" || stepInspectionTargetRef.current) {
      return;
    }
    const nextModel = compactFilterModel(model);
    const pendingPage = latestPageRequestRef.current;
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
    if (foregroundRequestRef.current || isImportOptionsPending() || stepInspectionTargetRef.current) return;
    const undo = latestConfirmedFilterUndo(confirmedFilterHistoryRef.current, filterModelRef.current);
    if (!undo) return;
    return applyFilters(undo.model, { filterHistoryUndoTarget: undo.target });
  };

  const retryFailedPage = () => {
    const failed = failedPageRequestRef.current;
    if (!failed) return;
    restoreGridFocusForPageRef.current = requestPage(failed.offset, failed.model, {
      changesView: failed.changesView,
      viewContextId: failed.viewContextId,
      columnWindow: failed.columnWindow,
      reason: failed.reason,
      ...(failed.filterHistoryUndoTarget ? { filterHistoryUndoTarget: failed.filterHistoryUndoTarget } : {})
    });
  };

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

  return {
    applyFilters,
    handleVisibleColumnRange,
    requestPage,
    restoreViewAfterPageFailure,
    retryFailedPage,
    undoLatestFilter
  };
}
