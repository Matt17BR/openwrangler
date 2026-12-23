import { useRef, useState } from "react";
import type { ColumnSchema, TransformSortRule, WindowFunctionParams } from "../../shared/protocol";
import { numericColumnTypes, orderedColumnTypes } from "./operationFieldCompatibility";
import { compatibleColumns } from "./operationFieldCompatibility";
import {
  ColumnReferenceSelect,
  ColumnReferencesSelect,
  Fieldset,
  moveItem,
  RowActions,
  SelectField,
  TextField
} from "./operationFormControls";
import { columnReferenceId } from "./operationParams";

type WindowFunctionName = WindowFunctionParams["function"];

const FUNCTION_OPTIONS: readonly (readonly [WindowFunctionName, string])[] = [
  ["row_number", "Row number"],
  ["rank", "Rank (gaps on ties)"],
  ["dense_rank", "Dense rank"],
  ["lag", "Lag (previous value)"],
  ["lead", "Lead (next value)"],
  ["cumsum", "Cumulative sum"],
  ["cummean", "Cumulative mean"],
  ["cummin", "Cumulative minimum"],
  ["cummax", "Cumulative maximum"],
  ["rolling_mean", "Rolling mean"],
  ["rolling_sum", "Rolling sum"],
  ["pct_change", "Percent change"],
  ["percent_of_group", "Percent of group"]
];

const FUNCTION_NAMES = new Set<string>(FUNCTION_OPTIONS.map(([value]) => value));
const RANKING_FUNCTIONS = new Set<WindowFunctionName>(["row_number", "rank", "dense_rank"]);
const OFFSET_FUNCTIONS = new Set<WindowFunctionName>(["lag", "lead"]);
const ROLLING_FUNCTIONS = new Set<WindowFunctionName>(["rolling_mean", "rolling_sum"]);
const NUMERIC_FUNCTIONS = new Set<WindowFunctionName>([
  "cumsum",
  "cummean",
  "cummin",
  "cummax",
  "rolling_mean",
  "rolling_sum",
  "pct_change",
  "percent_of_group"
]);

interface OrderRow {
  rowId: string;
  columnId: string;
  direction: string;
  nulls: string;
}

export function WindowFunctionFields({
  columns,
  initial
}: {
  columns: ColumnSchema[];
  initial?: WindowFunctionParams;
}) {
  const initialFunction = initial && FUNCTION_NAMES.has(initial.function) ? initial.function : "row_number";
  const [functionName, setFunctionName] = useState<WindowFunctionName>(initialFunction);
  const orderedColumns = compatibleColumns(columns, orderedColumnTypes);
  const initialPartitionIds = (initial?.partitionBy ?? [])
    .map((reference) => reference.id)
    .filter((id) => orderedColumns.some((column) => column.id === id));
  const [partitionIds, setPartitionIds] = useState<string[]>(initialPartitionIds);
  const initialOrders: OrderRow[] = (initial?.orderBy ?? []).map((rule: TransformSortRule, index) => ({
    rowId: `window-order-${index}`,
    columnId: rule.column.id,
    direction: rule.direction,
    nulls: rule.nulls
  }));
  const [orderRows, setOrderRows] = useState<OrderRow[]>(initialOrders);
  const nextOrderRowId = useRef(initialOrders.length);

  const valueColumns = numericValue(functionName)
    ? compatibleColumns(columns, numericColumnTypes)
    : compatibleColumns(columns, orderedColumnTypes);
  const initialValueId = columnReferenceId(initial?.column);
  const [valueColumnId, setValueColumnId] = useState(() => {
    if (initialValueId && valueColumns.some((column) => column.id === initialValueId)) return initialValueId;
    return valueColumns[0]?.id ?? "";
  });
  const availableValueColumns = valueColumns;
  const selectedValueId = availableValueColumns.some((column) => column.id === valueColumnId)
    ? valueColumnId
    : (availableValueColumns[0]?.id ?? "");

  const updateOrder = (rowId: string, update: Partial<OrderRow>) => {
    setOrderRows((current) => current.map((row) => (row.rowId === rowId ? { ...row, ...update } : row)));
  };
  const addOrder = () => {
    if (orderRows.length >= 8) return;
    const rowId = `window-order-${nextOrderRowId.current++}`;
    setOrderRows((current) => [
      ...current,
      { rowId, columnId: orderedColumns[0]?.id ?? "", direction: "asc", nulls: "last" }
    ]);
  };
  const changeFunction = (next: WindowFunctionName) => {
    setFunctionName(next);
    if (!RANKING_FUNCTIONS.has(next)) {
      const nextColumns = numericValue(next)
        ? compatibleColumns(columns, numericColumnTypes)
        : compatibleColumns(columns, orderedColumnTypes);
      const current = availableValueColumns.find((column) => column.id === selectedValueId);
      const retained = current && nextColumns.some((column) => column.id === current.id);
      setValueColumnId(retained ? selectedValueId : (nextColumns[0]?.id ?? ""));
    }
  };

  return (
    <>
      <SelectField
        name="function"
        label="Window function"
        defaultValue={functionName}
        value={functionName}
        onChange={(value) => changeFunction(value as WindowFunctionName)}
        options={FUNCTION_OPTIONS.map(([value, label]) => [value, label] as const)}
      />
      {!RANKING_FUNCTIONS.has(functionName) && (
        <ColumnReferenceSelect
          name="column"
          label="Value column"
          columns={availableValueColumns}
          value={selectedValueId}
          onChange={setValueColumnId}
          emptyMessage={
            numericValue(functionName)
              ? "No numeric columns are available for this window function."
              : "No orderable scalar columns are available."
          }
        />
      )}
      {OFFSET_FUNCTIONS.has(functionName) && (
        <TextField
          name="offset"
          label="Row offset"
          type="number"
          min={1}
          max={1_000_000}
          step={1}
          inputMode="numeric"
          defaultValue={String(initial?.offset ?? 1)}
          required
        />
      )}
      {ROLLING_FUNCTIONS.has(functionName) && (
        <TextField
          name="window"
          label="Rolling window rows"
          type="number"
          min={1}
          max={1_000_000}
          step={1}
          inputMode="numeric"
          defaultValue={String(initial?.window ?? 3)}
          required
        />
      )}
      <ColumnReferencesSelect
        name="partitionBy"
        label="Partition by (optional)"
        searchLabel="Search partition columns"
        columns={orderedColumns}
        defaultValue={partitionIds}
        value={partitionIds}
        onChange={setPartitionIds}
        required={false}
        preserveSelectionOrder
      />
      <Fieldset legend="Order within each partition">
        <p className="panelNote">
          Rows with tied order keys use their original row order as the final tie-breaker. Rank functions share ranks
          for tied order keys, and empty ordering uses original row order.
        </p>
        {orderRows.map((row, index) => {
          const position = index + 1;
          const label = `order column ${position}`;
          const columnValue = orderedColumns.some((column) => column.id === row.columnId)
            ? row.columnId
            : (orderedColumns[0]?.id ?? "");
          return (
            <div className="compoundRow operationInputRow" key={row.rowId}>
              <label className="formField">
                <span>{`Order column ${position}`}</span>
                <select
                  aria-label={`Order column ${position}`}
                  name="windowOrderColumn"
                  value={columnValue}
                  disabled={orderedColumns.length === 0}
                  required
                  onChange={(event) => updateOrder(row.rowId, { columnId: event.target.value })}
                >
                  {orderedColumns.map((column) => (
                    <option key={column.id} value={column.id}>
                      {column.name}
                    </option>
                  ))}
                </select>
              </label>
              <SelectField
                name="windowOrderDirection"
                label={`Direction ${position}`}
                defaultValue={row.direction}
                value={row.direction}
                onChange={(value) => updateOrder(row.rowId, { direction: value })}
                options={[
                  ["asc", "Ascending"],
                  ["desc", "Descending"]
                ]}
              />
              <SelectField
                name="windowOrderNulls"
                label={`Missing ${position}`}
                defaultValue={row.nulls}
                value={row.nulls}
                onChange={(value) => updateOrder(row.rowId, { nulls: value })}
                options={[
                  ["last", "Last"],
                  ["first", "First"]
                ]}
              />
              <RowActions
                label={label}
                canRemove
                canMoveUp={index > 0}
                canMoveDown={index < orderRows.length - 1}
                onRemove={() => setOrderRows((current) => current.filter((candidate) => candidate.rowId !== row.rowId))}
                onMoveUp={() => setOrderRows((current) => moveItem(current, index, index - 1))}
                onMoveDown={() => setOrderRows((current) => moveItem(current, index, index + 1))}
              />
            </div>
          );
        })}
        <button
          type="button"
          className="secondaryButton"
          disabled={orderRows.length >= 8 || orderedColumns.length === 0}
          onClick={addOrder}
        >
          Add order column
        </button>
      </Fieldset>
      <TextField name="newColumn" label="New column" defaultValue={initial?.newColumn ?? "window_value"} required />
    </>
  );
}

function numericValue(functionName: WindowFunctionName): boolean {
  return NUMERIC_FUNCTIONS.has(functionName);
}
