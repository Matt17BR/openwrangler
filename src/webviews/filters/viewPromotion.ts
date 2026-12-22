import type { ColumnSchema, FilterModel, FilterRowsTransformStep, SortRowsTransformStep } from "../../shared/protocol";
import {
  hasActiveFilters,
  hasActiveSort,
  isActiveColumnFilter,
  transformViewFilterModel,
  transformViewSortRules
} from "../../shared/filterModel";

export type PromotedViewKind = "filterRows" | "sortRows";

export const promotedViewHasRule = (model: FilterModel, kind: PromotedViewKind): boolean =>
  kind === "filterRows" ? hasActiveFilters(model) : hasActiveSort(model);

export const buildPromotedFilterStep = (
  id: string,
  model: FilterModel,
  columns: readonly ColumnSchema[]
): FilterRowsTransformStep => {
  const activeFilters = model.filters.filter(isActiveColumnFilter);
  if (activeFilters.length === 0) {
    throw new Error("Add a viewing filter before promoting it to a cleaning step.");
  }
  return {
    id,
    kind: "filterRows",
    params: {
      filterModel: transformViewFilterModel(
        {
          ...(model.logic === undefined ? {} : { logic: model.logic }),
          filters: activeFilters,
          sort: []
        },
        columns
      )
    }
  };
};

export const buildPromotedSortStep = (
  id: string,
  model: FilterModel,
  columns: readonly ColumnSchema[]
): SortRowsTransformStep => {
  const rules = transformViewSortRules(model.sort, columns);
  const [first, ...rest] = rules;
  if (!first) {
    throw new Error("Add a viewing sort before promoting it to a cleaning step.");
  }
  return {
    id,
    kind: "sortRows",
    params: { rules: [first, ...rest] }
  };
};

export const clearPromotedViewRule = (model: FilterModel, kind: PromotedViewKind): FilterModel =>
  kind === "filterRows" ? { ...model, filters: [] } : { ...model, sort: [] };
