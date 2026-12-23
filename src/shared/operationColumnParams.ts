import type { ColumnReference } from "./protocol";

export interface OperationColumnSelection {
  column?: ColumnReference;
  columns?: readonly ColumnReference[];
}

/** Return the selected target columns for an operation that accepts a legacy single column or a column list. */
export function operationColumnReferences(params: OperationColumnSelection): ColumnReference[] {
  if (params.columns !== undefined) return [...params.columns];
  return params.column === undefined ? [] : [params.column];
}

/** True when exactly one of the legacy column or multi-column list fields is present. */
export function hasExclusiveColumnSelection(params: OperationColumnSelection): boolean {
  return (params.column !== undefined) !== (params.columns !== undefined);
}

/** True when an optional output column name is allowed for the selected targets. */
export function hasSingleOutputTarget(params: OperationColumnSelection): boolean {
  return operationColumnReferences(params).length === 1;
}
