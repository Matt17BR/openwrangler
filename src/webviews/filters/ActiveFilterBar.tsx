import { useLayoutEffect, useMemo, useRef } from "react";
import type { SessionMetadata } from "../../shared/protocol";
import {
  isActiveColumnFilter,
  replaceViewFilterEntry,
  type ColumnFilter,
  type FilterModel
} from "../../shared/filterModel";
import {
  activeFilterColumnLabel,
  activeFilterConditionCount,
  activeFilterValueChoiceCount,
  filterValueLabel,
  predicateLabel,
  selectionValueKey
} from "./filterPresentation";

interface ActiveFilterBarProps {
  metadata: SessionMetadata;
  model: FilterModel;
  filterSupported?: boolean;
  sortSupported?: boolean;
  disabled?: boolean;
  paused?: boolean;
  canUndo: boolean;
  retainVisible?: boolean;
  canPromoteFilters?: boolean;
  canPromoteSort?: boolean;
  requestLifecycle?: FilterBarRequestLifecycle;
  onApply(model: FilterModel): string | undefined;
  onUndo(): string | undefined;
  onPromoteFilters?(): void;
  onPromoteSort?(): void;
}

export interface FilterBarRequestLifecycle {
  pendingRequestId?: string;
  settledRequestId?: string;
}

type FilterFocusAction = { kind: "rule"; index: number } | { kind: "clear" } | { kind: "undo" };

interface FilterFocusIntent {
  requestId: string;
  trigger: HTMLButtonElement;
  action: FilterFocusAction;
}

export function ActiveFilterBar({
  metadata,
  model,
  filterSupported = true,
  sortSupported = true,
  disabled = false,
  paused = false,
  canUndo,
  retainVisible = false,
  canPromoteFilters = true,
  canPromoteSort = true,
  requestLifecycle,
  onApply,
  onUndo,
  onPromoteFilters,
  onPromoteSort
}: ActiveFilterBarProps) {
  const region = useRef<HTMLElement | null>(null);
  const disclosure = useRef<HTMLDetailsElement | null>(null);
  const focusIntent = useRef<FilterFocusIntent | undefined>(undefined);
  const activeFilters = useMemo(
    () => (filterSupported ? model.filters.filter(isActiveColumnFilter) : []),
    [filterSupported, model.filters]
  );
  const activeSort = useMemo(() => (sortSupported ? model.sort : []), [model.sort, sortSupported]);
  const filteredColumnCount = new Set(activeFilters.map((filter) => filter.column)).size;
  const pendingRequestId = requestLifecycle?.pendingRequestId;
  const settledRequestId = requestLifecycle?.settledRequestId;
  const barLabel = filterSupported ? "Viewing filters" : "Viewing sort";
  const visible = activeFilters.length > 0 || activeSort.length > 0 || canUndo || retainVisible;

  useLayoutEffect(() => {
    const details = disclosure.current;
    const summary = details?.querySelector("summary");
    if (!details || !summary) return;
    if (paused) {
      summary.hidden = false;
      focusIntent.current = undefined;
      if (region.current?.contains(document.activeElement)) summary.focus({ preventScroll: true });
      details.open = false;
    } else {
      details.open = true;
      if (document.activeElement === summary) region.current?.focus({ preventScroll: true });
      summary.hidden = true;
    }
  }, [paused, visible]);

  useLayoutEffect(() => {
    const intent = focusIntent.current;
    if (!intent) return;
    if (pendingRequestId !== undefined && pendingRequestId !== intent.requestId) {
      focusIntent.current = undefined;
      return;
    }
    if (pendingRequestId === intent.requestId) {
      if (!ownsPendingFocus(intent, region.current)) {
        focusIntent.current = undefined;
        return;
      }
      if (disabled) region.current?.focus({ preventScroll: true });
      return;
    }
    if (settledRequestId !== intent.requestId) {
      focusIntent.current = undefined;
      return;
    }
    if (!ownsSettledFocus(region.current)) {
      focusIntent.current = undefined;
      return;
    }
    if (disabled) {
      region.current?.focus({ preventScroll: true });
      return;
    }

    focusIntent.current = undefined;
    restoreFilterActionFocus(intent.action, region.current, activeFilters.length > 0);
  }, [activeFilters, canUndo, disabled, pendingRequestId, settledRequestId]);

  if (!visible) return null;

  const applyRuleRemoval = (filter: ColumnFilter, nextFilter: ColumnFilter, trigger: HTMLButtonElement) => {
    if (disabled) return;
    const buttons = [...(region.current?.querySelectorAll<HTMLButtonElement>("[data-view-filter-rule]") ?? [])];
    const requestId = onApply(replaceViewFilterEntry(model, filter, nextFilter));
    if (requestId) {
      focusIntent.current = {
        requestId,
        trigger,
        action: { kind: "rule", index: Math.max(0, buttons.indexOf(trigger)) }
      };
    }
  };

  const filterBar = (
    <section
      ref={region}
      className="viewFilterBar"
      aria-label={barLabel}
      aria-busy={disabled || undefined}
      tabIndex={-1}
    >
      <header className="viewFilterBarHeader">
        <div className="viewFilterBarTitle">
          <span className="codicon codicon-filter" aria-hidden="true" />
          <strong>{barLabel}</strong>
          {filterSupported && (
            <span className="mutedText" role="status" aria-live="polite" aria-atomic="true">
              {activeFilters.length === 0
                ? "No active filters"
                : `${filteredColumnCount} filtered ${filteredColumnCount === 1 ? "column" : "columns"}; match ${
                    model.logic === "or" ? "any" : "all"
                  }`}
            </span>
          )}
        </div>
        <div className="viewFilterBarActions" role="group" aria-label="Viewing query actions">
          {filterSupported && onPromoteFilters && (
            <button
              type="button"
              className="secondaryButton"
              data-view-filter-promote="filterRows"
              disabled={disabled || !canPromoteFilters || activeFilters.length === 0}
              title="Add a Filter rows cleaning step from the active viewing filters."
              onClick={() => onPromoteFilters()}
            >
              <span className="codicon codicon-add" aria-hidden="true" /> Promote filters
            </button>
          )}
          {sortSupported && onPromoteSort && (
            <button
              type="button"
              className="secondaryButton"
              data-view-filter-promote="sortRows"
              disabled={disabled || !canPromoteSort || activeSort.length === 0}
              title="Add a Sort rows cleaning step from the active viewing sort."
              onClick={() => onPromoteSort()}
            >
              <span className="codicon codicon-add" aria-hidden="true" /> Promote sort
            </button>
          )}
          <button
            type="button"
            className="compactTextButton"
            data-view-filter-clear
            disabled={disabled || !filterSupported || activeFilters.length === 0}
            onClick={(event) => {
              const requestId = onApply({ ...model, filters: [] });
              if (requestId) {
                focusIntent.current = { requestId, trigger: event.currentTarget, action: { kind: "clear" } };
              }
            }}
          >
            Clear filters
          </button>
          <button
            type="button"
            className="secondaryButton"
            data-view-filter-undo
            disabled={disabled || !filterSupported || !canUndo}
            onClick={(event) => {
              const requestId = onUndo();
              if (requestId) {
                focusIntent.current = { requestId, trigger: event.currentTarget, action: { kind: "undo" } };
              }
            }}
          >
            <span className="codicon codicon-discard" aria-hidden="true" /> Undo latest filter
          </button>
        </div>
      </header>
      {activeSort.length > 0 && (
        <div className="viewFilterRow viewFilterSortRow" role="group" aria-label="Active viewing sort">
          <span className="viewFilterColumn">
            <strong>Sort</strong>
          </span>
          <div className="viewFilterRules">
            {activeSort.map((rule, index) => {
              const columnLabel = activeFilterColumnLabel(rule.column, metadata);
              const direction = rule.direction === "asc" ? "ascending" : "descending";
              const nulls = rule.nulls === "first" ? "nulls first" : "nulls last";
              return (
                <span key={`${index}:${rule.column}`} className="rulePill viewSortPill" data-view-sort-rule>
                  {`${index + 1}. ${columnLabel}: ${direction}, ${nulls}`}
                </span>
              );
            })}
          </div>
        </div>
      )}
      {activeFilters.length > 0 && (
        <div className="viewFilterRows" aria-label="Active viewing filter rules">
          {activeFilters.map((filter, filterIndex) => {
            const columnLabel = activeFilterColumnLabel(filter.column, metadata);
            const conditionCount = activeFilterConditionCount(filter);
            const rowLogic = filter.logic === "or" ? "any" : "all";
            const valueChoiceCount = activeFilterValueChoiceCount(filter);
            return (
              <div
                key={`${filterIndex}:${filter.column}`}
                className="viewFilterRow"
                role="group"
                aria-label={`${columnLabel} filters${
                  conditionCount > 1 ? `, match ${rowLogic} conditions within this column` : ""
                }`}
              >
                <span className="viewFilterColumn">
                  <strong>{columnLabel}</strong>
                  <small className="viewFilterType" title={`Semantic type: ${filter.type}`}>
                    {filter.type}
                  </small>
                  {conditionCount > 1 && <small className="viewFilterRowLogic">Match {rowLogic}</small>}
                </span>
                <div className="viewFilterRules">
                  {valueChoiceCount > 0 && (
                    <div
                      className="viewFilterValueGroup"
                      role="group"
                      aria-label={`${columnLabel}: match any selected value`}
                    >
                      {valueChoiceCount > 1 && (
                        <small className="viewFilterValueLogic" title="Match any selected value, null, or NaN">
                          Any value
                        </small>
                      )}
                      {(filter.valueFilter?.selectedValues ?? []).map((value) => {
                        const summary = `equals ${filterValueLabel(value)}`;
                        return (
                          <FilterChip
                            key={`value:${selectionValueKey(value)}`}
                            columnLabel={columnLabel}
                            summary={summary}
                            disabled={disabled}
                            onRemove={(trigger) =>
                              applyRuleRemoval(
                                filter,
                                {
                                  ...filter,
                                  valueFilter: filter.valueFilter
                                    ? {
                                        ...filter.valueFilter,
                                        selectedValues: filter.valueFilter.selectedValues.filter(
                                          (candidate) => selectionValueKey(candidate) !== selectionValueKey(value)
                                        )
                                      }
                                    : undefined
                                },
                                trigger
                              )
                            }
                          />
                        );
                      })}
                      {filter.valueFilter?.includeNulls && (
                        <FilterChip
                          columnLabel={columnLabel}
                          summary="is null"
                          disabled={disabled}
                          onRemove={(trigger) =>
                            applyRuleRemoval(
                              filter,
                              { ...filter, valueFilter: { ...filter.valueFilter!, includeNulls: false } },
                              trigger
                            )
                          }
                        />
                      )}
                      {filter.valueFilter?.includeNaN && (
                        <FilterChip
                          columnLabel={columnLabel}
                          summary="is NaN"
                          disabled={disabled}
                          onRemove={(trigger) =>
                            applyRuleRemoval(
                              filter,
                              { ...filter, valueFilter: { ...filter.valueFilter!, includeNaN: false } },
                              trigger
                            )
                          }
                        />
                      )}
                    </div>
                  )}
                  {filter.predicates.map((predicate, index) => {
                    return (
                      <FilterChip
                        key={`predicate:${predicate.operator}:${index}`}
                        columnLabel={columnLabel}
                        summary={predicateLabel(predicate)}
                        disabled={disabled}
                        onRemove={(trigger) =>
                          applyRuleRemoval(
                            filter,
                            {
                              ...filter,
                              predicates: filter.predicates.filter((_, candidateIndex) => candidateIndex !== index)
                            },
                            trigger
                          )
                        }
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );

  return (
    <details ref={disclosure} className="viewFilterDisclosure">
      <summary hidden>{`${barLabel} paused`}</summary>
      {filterBar}
    </details>
  );
}

function ownsPendingFocus(intent: FilterFocusIntent, region: HTMLElement | null): boolean {
  const activeElement = document.activeElement;
  return activeElement === document.body || activeElement === region || activeElement === intent.trigger;
}

function ownsSettledFocus(region: HTMLElement | null): boolean {
  const activeElement = document.activeElement;
  return activeElement === document.body || activeElement === region;
}

function restoreFilterActionFocus(
  action: FilterFocusAction,
  region: HTMLElement | null,
  hasActiveFilters: boolean
): void {
  const ruleButtons = [...(region?.querySelectorAll<HTMLButtonElement>("[data-view-filter-rule]") ?? [])];
  const undo = region?.querySelector<HTMLButtonElement>("[data-view-filter-undo]");
  const clear = region?.querySelector<HTMLButtonElement>("[data-view-filter-clear]");
  if (action.kind === "rule") {
    const target = ruleButtons[Math.min(action.index, Math.max(0, ruleButtons.length - 1))];
    if (focusEnabled(target) || focusEnabled(undo) || focusEnabled(clear)) return;
  } else if (action.kind === "clear") {
    if ((hasActiveFilters && focusEnabled(clear)) || focusEnabled(undo) || focusEnabled(clear)) return;
  } else if (focusEnabled(undo) || focusEnabled(clear)) {
    return;
  }
  focusGridFallback();
}

function focusEnabled(target: HTMLButtonElement | null | undefined): boolean {
  if (!target || target.disabled) return false;
  target.focus({ preventScroll: true });
  return true;
}

function focusGridFallback(): void {
  document
    .querySelector<HTMLElement>('[data-testid="data-grid-scroller"] [data-grid-row][tabindex="0"], main.app')
    ?.focus({ preventScroll: true });
}

function FilterChip({
  columnLabel,
  summary,
  disabled,
  onRemove
}: {
  columnLabel: string;
  summary: string;
  disabled: boolean;
  onRemove(trigger: HTMLButtonElement): void;
}) {
  return (
    <button
      type="button"
      className="rulePill rulePillButton viewFilterChip"
      data-view-filter-rule
      disabled={disabled}
      aria-label={`Remove ${summary} filter from ${columnLabel}`}
      title={`Remove ${summary} filter from ${columnLabel}`}
      onClick={(event) => onRemove(event.currentTarget)}
    >
      <span>{summary}</span>
      <span className="codicon codicon-close" aria-hidden="true" />
    </button>
  );
}
