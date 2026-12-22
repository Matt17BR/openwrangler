import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ByExampleParams, ColumnSchema, JsonScalar } from "../../shared/protocol";
import { columnOptionLabels } from "../columnOptionLabels";
import {
  byExampleCellErrorKey,
  byExampleInputMode,
  convertByExampleOutputCell,
  createByExampleRowState,
  createEmptyByExampleRowState,
  defaultByExampleCell,
  defaultByExampleExamples,
  inferByExampleOutputType,
  remapByExampleRowInputs,
  validateByExampleRows,
  type ByExampleCellMode,
  type ByExampleCellState,
  type ByExampleOutputType,
  type ByExampleRowState
} from "./byExampleModel";
import { ColumnReferencesSelect, Fieldset, moveItem, TextField } from "./operationFormControls";

interface ByExampleFieldsProps {
  columns: ColumnSchema[];
  initial?: ByExampleParams;
  onValidityChange?: (valid: boolean) => void;
}

function normalizedInitialExamples(
  initial: ByExampleParams | undefined
): { inputs: JsonScalar[]; output: JsonScalar }[] | undefined {
  if (!initial || !Array.isArray(initial.examples) || initial.examples.length === 0) return undefined;
  return initial.examples.map((example) => ({
    inputs: [...example.inputs],
    output: example.output
  }));
}

function focusExamplesGroup(button: HTMLButtonElement): void {
  if (document.activeElement === button && document.hasFocus()) {
    button.closest("fieldset")?.focus();
  }
}

function CellEditor({
  label,
  mode,
  cell,
  error,
  errorId,
  onChange,
  onNullChange
}: {
  label: string;
  mode: ByExampleCellMode;
  cell: ByExampleCellState;
  error: string | undefined;
  errorId: string;
  onChange: (text: string) => void;
  onNullChange: (isNull: boolean) => void;
}) {
  return (
    <div className={`byExampleCell${cell.isNull ? " isNull" : ""}`}>
      {mode === "boolean" ? (
        <select
          className="byExampleCellInput"
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          disabled={cell.isNull}
          value={cell.text === "false" ? "false" : "true"}
          onChange={(event) => onChange(event.currentTarget.value)}
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : (
        <input
          className="byExampleCellInput"
          type="text"
          inputMode={mode === "number" ? "decimal" : undefined}
          aria-label={label}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          disabled={cell.isNull}
          autoComplete="off"
          value={cell.text}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      )}
      <label className="byExampleNullToggle">
        <input
          type="checkbox"
          checked={cell.isNull}
          aria-label={`${label} is null`}
          onChange={(event) => onNullChange(event.currentTarget.checked)}
        />
        <span>Null</span>
      </label>
      {error && (
        <small className="byExampleCellError" id={errorId}>
          {error}
        </small>
      )}
    </div>
  );
}

export function ByExampleFields({ columns, initial, onValidityChange }: ByExampleFieldsProps) {
  const columnById = useMemo(() => new Map(columns.map((column) => [column.id, column])), [columns]);
  const columnLabels = useMemo(() => columnOptionLabels(columns), [columns]);
  const initialSourceIds = useMemo(() => {
    const fromInitial =
      initial && Array.isArray(initial.sourceColumns)
        ? initial.sourceColumns.map((column) => column.id).filter((id) => columnById.has(id))
        : [];
    if (fromInitial.length > 0) return fromInitial;
    return columns[0] ? [columns[0].id] : [];
  }, [columnById, columns, initial]);
  const initialSourceColumns = useMemo(
    () =>
      initialSourceIds.map((id) => columnById.get(id)).filter((column): column is ColumnSchema => column !== undefined),
    [columnById, initialSourceIds]
  );
  const initialExamples = useMemo(
    () => normalizedInitialExamples(initial) ?? defaultByExampleExamples(initialSourceColumns),
    [initial, initialSourceColumns]
  );
  const initialOutputType = useMemo(() => inferByExampleOutputType(initialExamples), [initialExamples]);

  const [selectedSourceIds, setSelectedSourceIds] = useState(initialSourceIds);
  const [outputType, setOutputType] = useState<ByExampleOutputType>(initialOutputType);
  const nextRowId = useRef(initialExamples.length + 1);
  const [rows, setRows] = useState<ByExampleRowState[]>(() =>
    initialExamples.map((example, index) =>
      createByExampleRowState(
        `by-example-row-${index + 1}`,
        initialSourceColumns,
        example.inputs,
        example.output,
        initialOutputType
      )
    )
  );
  const baseId = useId();
  const selectedColumns = useMemo(
    () =>
      selectedSourceIds
        .map((id) => columnById.get(id))
        .filter((column): column is ColumnSchema => column !== undefined),
    [columnById, selectedSourceIds]
  );
  const validation = useMemo(
    () => validateByExampleRows(rows, selectedColumns, outputType),
    [outputType, rows, selectedColumns]
  );

  useEffect(() => {
    onValidityChange?.(validation.errors.length === 0);
  }, [onValidityChange, validation.errors.length]);

  const updateInputCell = (rowId: string, inputIndex: number, nextCell: ByExampleCellState) => {
    setRows((current) =>
      current.map((row) =>
        row.id === rowId
          ? { ...row, inputs: row.inputs.map((cell, index) => (index === inputIndex ? nextCell : cell)) }
          : row
      )
    );
  };
  const updateOutputCell = (rowId: string, nextCell: ByExampleCellState) => {
    setRows((current) => current.map((row) => (row.id === rowId ? { ...row, output: nextCell } : row)));
  };
  const editCell = (text: string): ByExampleCellState => ({ text, isNull: false });
  const toggleNull = (cell: ByExampleCellState, isNull: boolean): ByExampleCellState => ({
    text: cell.text,
    isNull
  });
  const handleSourceColumnsChange = (nextIds: string[]) => {
    const nextColumns = nextIds
      .map((id) => columnById.get(id))
      .filter((column): column is ColumnSchema => column !== undefined);
    setSelectedSourceIds(nextIds);
    setRows((current) => current.map((row) => remapByExampleRowInputs(row, selectedColumns, nextColumns)));
  };
  const handleOutputTypeChange = (nextType: ByExampleOutputType) => {
    setOutputType(nextType);
    setRows((current) => current.map((row) => ({ ...row, output: convertByExampleOutputCell(row.output, nextType) })));
  };
  const addRow = () => {
    if (rows.length >= 64) return;
    setRows((current) => [
      ...current,
      createEmptyByExampleRowState(`by-example-row-${nextRowId.current++}`, selectedColumns, outputType)
    ]);
  };
  const removeRow = (rowId: string) => {
    if (rows.length <= 2) return;
    setRows((current) => current.filter((row) => row.id !== rowId));
  };
  const clearRow = (rowId: string) => {
    setRows((current) =>
      current.map((row) => (row.id === rowId ? createEmptyByExampleRowState(row.id, selectedColumns, outputType) : row))
    );
  };
  const moveRow = (rowId: string, direction: -1 | 1) => {
    setRows((current) => {
      const index = current.findIndex((row) => row.id === rowId);
      if (index < 0) return current;
      return moveItem(current, index, index + direction);
    });
  };

  return (
    <>
      <ColumnReferencesSelect
        name="sourceColumns"
        label="Source columns"
        searchLabel="Search source columns"
        columns={columns}
        defaultValue={initialSourceIds}
        preserveSelectionOrder
        value={selectedSourceIds}
        onChange={handleSourceColumnsChange}
      />
      <TextField name="newColumn" label="New column" defaultValue={initial?.newColumn ?? "example_result"} required />
      <Fieldset legend="Examples">
        <p className="panelNote">
          Provide 2 to 64 examples. Input columns follow the displayed source-column order. Use the Null toggle for
          missing values so empty text stays distinct from null. Preview confirms the deterministic program and reports
          ambiguity.
        </p>
        <div className="byExampleToolbar">
          <label className="formField byExampleOutputType">
            <span>Output type</span>
            <select
              aria-label="Output type"
              value={outputType}
              onChange={(event) => handleOutputTypeChange(event.currentTarget.value as ByExampleOutputType)}
            >
              <option value="text">Text</option>
              <option value="number">Number</option>
              <option value="boolean">Boolean</option>
            </select>
          </label>
          <span className="byExampleCount" aria-live="polite">
            {rows.length} {rows.length === 1 ? "example" : "examples"}
          </span>
        </div>
        {validation.errors.length > 0 && (
          <div className="operationFormError" role="alert">
            <span>Fix these examples before previewing:</span>
            <ul className="byExampleErrorList">
              {validation.errors.slice(0, 5).map((error, index) => (
                <li key={`${index}-${error}`}>{error}</li>
              ))}
              {validation.errors.length > 5 && <li>And {validation.errors.length - 5} more.</li>}
            </ul>
          </div>
        )}
        <input type="hidden" name="examples" value={validation.serialized} />
        <div className="byExampleTableScroller" role="region" aria-label="Examples table scroll area" tabIndex={0}>
          <table className="byExampleTable">
            <caption>Examples in source-column order</caption>
            <thead>
              <tr>
                {selectedColumns.map((column) => (
                  <th key={column.id} scope="col">
                    {columnLabels.get(column.id) ?? column.name}
                  </th>
                ))}
                <th scope="col">Output</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => {
                const exampleNumber = rowIndex + 1;
                return (
                  <tr key={row.id}>
                    {selectedColumns.map((column, columnIndex) => {
                      const mode = byExampleInputMode(column.type);
                      const cell = row.inputs[columnIndex] ?? defaultByExampleCell(mode);
                      const columnLabel = columnLabels.get(column.id) ?? column.name;
                      const inputLabel = `Example ${exampleNumber} input ${columnLabel}`;
                      const errorKey = byExampleCellErrorKey(row.id, column.id);
                      const error = validation.cellErrors.get(errorKey);
                      const errorId = `${baseId}-${row.id}-${column.id}-error`;
                      return (
                        <td key={column.id}>
                          <CellEditor
                            label={inputLabel}
                            mode={mode}
                            cell={cell}
                            error={error}
                            errorId={errorId}
                            onChange={(text) => updateInputCell(row.id, columnIndex, editCell(text))}
                            onNullChange={(isNull) => updateInputCell(row.id, columnIndex, toggleNull(cell, isNull))}
                          />
                        </td>
                      );
                    })}
                    <td>
                      <CellEditor
                        label={`Example ${exampleNumber} output`}
                        mode={outputType}
                        cell={row.output}
                        error={validation.cellErrors.get(byExampleCellErrorKey(row.id, undefined))}
                        errorId={`${baseId}-${row.id}-output-error`}
                        onChange={(text) => updateOutputCell(row.id, editCell(text))}
                        onNullChange={(isNull) => updateOutputCell(row.id, toggleNull(row.output, isNull))}
                      />
                    </td>
                    <td>
                      <div
                        className="operationRowActions byExampleRowActions"
                        role="group"
                        aria-label={`Actions for example ${exampleNumber}`}
                      >
                        <button
                          type="button"
                          className="iconButton codicon codicon-clear-all"
                          aria-label={`Clear example ${exampleNumber}`}
                          title="Clear row"
                          onClick={() => clearRow(row.id)}
                        />
                        <button
                          type="button"
                          className="iconButton codicon codicon-arrow-up"
                          aria-label={`Move example ${exampleNumber} up`}
                          title="Move up"
                          disabled={rowIndex === 0}
                          onClick={(event) => {
                            focusExamplesGroup(event.currentTarget);
                            moveRow(row.id, -1);
                          }}
                        />
                        <button
                          type="button"
                          className="iconButton codicon codicon-arrow-down"
                          aria-label={`Move example ${exampleNumber} down`}
                          title="Move down"
                          disabled={rowIndex === rows.length - 1}
                          onClick={(event) => {
                            focusExamplesGroup(event.currentTarget);
                            moveRow(row.id, 1);
                          }}
                        />
                        <button
                          type="button"
                          className="operationRemoveButton byExampleRemoveButton"
                          aria-label={`Remove example ${exampleNumber}`}
                          title={rows.length <= 2 ? "At least two examples are required" : "Remove example"}
                          disabled={rows.length <= 2}
                          onClick={(event) => {
                            focusExamplesGroup(event.currentTarget);
                            removeRow(row.id);
                          }}
                        >
                          <span className="codicon codicon-trash" aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <button type="button" className="secondaryButton" disabled={rows.length >= 64} onClick={addRow}>
          Add example
        </button>
      </Fieldset>
    </>
  );
}
