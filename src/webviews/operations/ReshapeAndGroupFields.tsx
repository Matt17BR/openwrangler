import { useRef, useState } from "react";
import type { ColumnSchema } from "../../shared/protocol";
import {
  aggregationColumnTypes,
  aggregationOperations,
  compatibleColumns,
  isAggregationOperation,
  operationColumnTypes,
  pivotLongerColumnTypes,
  textColumnTypes,
  type AggregationOperation
} from "./operationFieldCompatibility";
import {
  ColumnReferenceSelect,
  ColumnReferencesSelect,
  Fieldset,
  moveItem,
  RowActions,
  TextField
} from "./operationFormControls";
import { columnReferenceId } from "./operationParams";

function initialColumnReference(
  params: Record<string, unknown>,
  name: string,
  fallback: string | undefined
): string | undefined {
  return columnReferenceId(params[name]) ?? fallback;
}

function initialColumnReferences(params: Record<string, unknown>, name: string): string[] {
  if (!Array.isArray(params[name])) return [];
  return params[name].map(columnReferenceId).filter((id): id is string => id !== undefined);
}

export function PivotLongerFields({ columns, params }: { columns: ColumnSchema[]; params: Record<string, unknown> }) {
  const pivotColumns = compatibleColumns(columns, operationColumnTypes("pivotLonger"));
  return (
    <>
      <ColumnReferencesSelect
        name="columns"
        label="Columns to pivot (ordered)"
        columns={pivotColumns}
        defaultValue={initialColumnReferences(params, "columns")}
        preserveSelectionOrder
        searchLabel="Find a compatible scalar column"
      />
      <p className="panelNote">Select 2 to 64 columns with the same data type.</p>
      <TextField
        name="labelColumn"
        label="Label column"
        defaultValue={String(params.labelColumn ?? "variable")}
        maxUtf8Bytes={1024}
        description="Stores each selected public column name. Use a unique single-line name."
        required
      />
      <TextField
        name="valueColumn"
        label="Value column"
        defaultValue={String(params.valueColumn ?? "value")}
        maxUtf8Bytes={1024}
        description="Stores the selected values without common-type coercion. Use a unique single-line name."
        required
      />
    </>
  );
}

export function PivotWiderFields({ columns, params }: { columns: ColumnSchema[]; params: Record<string, unknown> }) {
  const initialOutputs = Array.isArray(params.outputs)
    ? (params.outputs as Record<string, unknown>[])
    : [
        { keyValue: "first", name: "first_value" },
        { keyValue: "second", name: "second_value" }
      ];
  const nextRowId = useRef(Math.max(2, initialOutputs.length));
  const [rowIds, setRowIds] = useState(() =>
    Array.from({ length: Math.max(2, initialOutputs.length) }, (_, index) => `pivot-wider-output-${index}`)
  );
  const namesColumns = compatibleColumns(columns, textColumnTypes);
  const valueColumns = compatibleColumns(columns, pivotLongerColumnTypes);
  const outputsById = new Map<string, { keyValue: string; name: string }>(
    initialOutputs.map((output, index) => {
      const key = output.key as Record<string, unknown> | undefined;
      const cell = key?.cell as Record<string, unknown> | undefined;
      return [
        `pivot-wider-output-${index}`,
        {
          keyValue: String(cell?.raw ?? output.keyValue ?? ""),
          name: String(output.name ?? "")
        }
      ];
    })
  );
  return (
    <>
      <ColumnReferenceSelect
        name="namesFrom"
        label="Names from"
        columns={namesColumns}
        defaultValue={initialColumnReference(params, "namesFrom", namesColumns[0]?.id)}
        emptyMessage="No text or factor column is available for output keys."
      />
      <ColumnReferenceSelect
        name="valuesFrom"
        label="Values from"
        columns={valueColumns}
        defaultValue={initialColumnReference(
          params,
          "valuesFrom",
          valueColumns.find((column) => column.id !== namesColumns[0]?.id)?.id
        )}
        emptyMessage="No compatible scalar value column is available."
      />
      <p className="panelNote">List each output key in advance. Missing combinations become null.</p>
      <Fieldset legend="Ordered outputs">
        {rowIds.map((rowId, index) => {
          const initial = outputsById.get(rowId);
          const ordinal = Number(rowId.slice("pivot-wider-output-".length)) + 1;
          return (
            <div className="compoundRow operationInputRow" key={rowId}>
              <TextField
                name="pivotWiderKey"
                label={`Key ${index + 1}`}
                defaultValue={initial?.keyValue ?? `key_${ordinal}`}
                description="Exact text or factor value represented by this output."
                required
              />
              <TextField
                name="pivotWiderName"
                label={`Output column ${index + 1}`}
                defaultValue={initial?.name ?? `value_${ordinal}`}
                maxUtf8Bytes={1024}
                description="Unique single-line output name."
                required
              />
              <RowActions
                label={`pivot output ${index + 1}`}
                canRemove={rowIds.length > 2}
                canMoveUp={index > 0}
                canMoveDown={index < rowIds.length - 1}
                onRemove={() => setRowIds((current) => current.filter((candidate) => candidate !== rowId))}
                onMoveUp={() => setRowIds((current) => moveItem(current, index, index - 1))}
                onMoveDown={() => setRowIds((current) => moveItem(current, index, index + 1))}
              />
            </div>
          );
        })}
        <button
          type="button"
          className="secondaryButton"
          disabled={rowIds.length >= 64}
          onClick={() => setRowIds((current) => [...current, `pivot-wider-output-${nextRowId.current++}`])}
        >
          Add output
        </button>
      </Fieldset>
    </>
  );
}

export function GroupByFields({ columns, params }: { columns: ColumnSchema[]; params: Record<string, unknown> }) {
  const initialAggregations = Array.isArray(params.aggregations)
    ? (params.aggregations as Record<string, unknown>[])
    : [];
  const nextRowId = useRef(Math.max(1, initialAggregations.length));
  const [rowIds, setRowIds] = useState(() =>
    Array.from({ length: Math.max(1, initialAggregations.length) }, (_, index) => `aggregation-${index}`)
  );
  const groupColumns = compatibleColumns(columns, operationColumnTypes("groupBy"));
  const aggregationsById = new Map<string, Record<string, unknown>>(
    initialAggregations.map((aggregation, index) => [`aggregation-${index}`, aggregation])
  );
  return (
    <>
      <ColumnReferencesSelect
        name="keys"
        label="Group keys"
        searchLabel="Search group keys"
        columns={groupColumns}
        defaultValue={initialColumnReferences(params, "keys")}
        preserveSelectionOrder
      />
      <Fieldset legend="Aggregations">
        {rowIds.map((rowId, index) => (
          <AggregationRow
            key={rowId}
            index={index}
            columns={columns}
            initialAggregation={aggregationsById.get(rowId)}
            canRemove={rowIds.length > 1}
            canMoveUp={index > 0}
            canMoveDown={index < rowIds.length - 1}
            onRemove={() => setRowIds((current) => current.filter((candidate) => candidate !== rowId))}
            onMoveUp={() => setRowIds((current) => moveItem(current, index, index - 1))}
            onMoveDown={() => setRowIds((current) => moveItem(current, index, index + 1))}
          />
        ))}
        <button
          type="button"
          className="secondaryButton"
          onClick={() => setRowIds((current) => [...current, `aggregation-${nextRowId.current++}`])}
        >
          Add aggregation
        </button>
      </Fieldset>
    </>
  );
}

function AggregationRow({
  index,
  columns,
  initialAggregation,
  canRemove,
  canMoveUp,
  canMoveDown,
  onRemove,
  onMoveUp,
  onMoveDown
}: {
  index: number;
  columns: ColumnSchema[];
  initialAggregation?: Record<string, unknown>;
  canRemove: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onRemove(): void;
  onMoveUp(): void;
  onMoveDown(): void;
}) {
  const initialOperationValue = String(initialAggregation?.operation ?? "sum");
  const initialOperation = isAggregationOperation(initialOperationValue) ? initialOperationValue : "sum";
  const [operation, setOperation] = useState<AggregationOperation>(initialOperation);
  const availableColumns = compatibleColumns(columns, aggregationColumnTypes(operation));
  const initialColumnId = columnReferenceId(initialAggregation?.column);
  const [selectedColumnId, setSelectedColumnId] = useState(() =>
    initialColumnId && availableColumns.some((column) => column.id === initialColumnId)
      ? initialColumnId
      : (availableColumns[0]?.id ?? "")
  );

  const changeOperation = (nextOperation: AggregationOperation) => {
    const nextColumns = compatibleColumns(columns, aggregationColumnTypes(nextOperation));
    setOperation(nextOperation);
    setSelectedColumnId((current) =>
      nextColumns.some((column) => column.id === current) ? current : (nextColumns[0]?.id ?? "")
    );
  };

  return (
    <div className="compoundRow aggregationRow operationInputRow">
      <ColumnReferenceSelect
        name="aggregationColumn"
        label={`Value ${index + 1}`}
        columns={availableColumns}
        value={selectedColumnId}
        onChange={setSelectedColumnId}
        emptyMessage={`No columns support the ${operation} calculation.`}
      />
      <label className="formField">
        <span>Calculation</span>
        <select
          name="aggregationOperation"
          aria-label={`Calculation ${index + 1}`}
          value={operation}
          onChange={(event) => {
            if (isAggregationOperation(event.target.value)) changeOperation(event.target.value);
          }}
        >
          {aggregationOperations.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      <TextField
        name="aggregationAlias"
        label="Output name"
        defaultValue={String(initialAggregation?.alias ?? `value_${index + 1}`)}
        required
      />
      <RowActions
        label={`aggregation ${index + 1}`}
        canRemove={canRemove}
        canMoveUp={canMoveUp}
        canMoveDown={canMoveDown}
        onRemove={onRemove}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
      />
    </div>
  );
}
