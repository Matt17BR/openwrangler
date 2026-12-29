import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  ByExampleParams,
  ColumnSchema,
  DataBackend,
  JsonScalar,
  LiveGridPage,
  RLibrary
} from "../../shared/protocol";
import { columnOptionLabels } from "../columnOptionLabels";
import { computeByExampleLivePreview } from "./byExampleLivePreview";
import {
  applyByExampleSampleRow,
  byExampleCellErrorKey,
  byExampleExamplesFromSamples,
  byExampleInputMode,
  convertByExampleOutputCell,
  createByExampleRowState,
  createByExampleSampleRows,
  createEmptyByExampleRowState,
  defaultByExampleCell,
  defaultByExampleExamples,
  inferByExampleOutputType,
  MAX_BY_EXAMPLE_SAMPLE_ROWS,
  parseByExampleRowsJson,
  remapByExampleRowInputs,
  serializeByExampleRows,
  validateByExampleRows,
  type ByExampleCellMode,
  type ByExampleCellState,
  type ByExampleOutputType,
  type ByExampleRowState,
  type ByExampleSampleRow
} from "./byExampleModel";
import { ColumnReferencesSelect, Fieldset, moveItem, TextField } from "./operationFormControls";

interface ByExampleFieldsProps {
  backend?: DataBackend;
  rLibrary?: RLibrary;
  columns: ColumnSchema[];
  initial?: ByExampleParams;
  samplePage?: LiveGridPage;
  sampleRows?: readonly ByExampleSampleRow[];
  onValidityChange?: (valid: boolean) => void;
}

const emptySampleRows: readonly ByExampleSampleRow[] = [];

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
  onNullChange,
  controlRef,
  nullControlRef
}: {
  label: string;
  mode: ByExampleCellMode;
  cell: ByExampleCellState;
  error: string | undefined;
  errorId: string;
  onChange: (text: string) => void;
  onNullChange: (isNull: boolean) => void;
  controlRef?: (control: HTMLInputElement | HTMLSelectElement | null) => void;
  nullControlRef?: (control: HTMLInputElement | null) => void;
}) {
  return (
    <div className={`byExampleCell${cell.isNull ? " isNull" : ""}`}>
      {mode === "boolean" ? (
        <select
          ref={controlRef}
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
          ref={controlRef}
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
          ref={nullControlRef}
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

export function ByExampleFields({
  backend,
  rLibrary,
  columns,
  initial,
  samplePage,
  sampleRows: providedSampleRows,
  onValidityChange
}: ByExampleFieldsProps) {
  const sampleRows = useMemo(
    () => providedSampleRows ?? (samplePage ? createByExampleSampleRows(samplePage) : emptySampleRows),
    [providedSampleRows, samplePage]
  );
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
    () =>
      normalizedInitialExamples(initial) ??
      byExampleExamplesFromSamples(initialSourceColumns, sampleRows) ??
      defaultByExampleExamples(initialSourceColumns),
    [initial, initialSourceColumns, sampleRows]
  );
  const initialOutputType = useMemo(() => inferByExampleOutputType(initialExamples), [initialExamples]);

  const [selectedSourceIds, setSelectedSourceIds] = useState(initialSourceIds);
  const [newColumnName, setNewColumnName] = useState(initial?.newColumn ?? "example_result");
  const [outputType, setOutputType] = useState<ByExampleOutputType>(initialOutputType);
  const [pickerRowId, setPickerRowId] = useState<string>();
  const outputControls = useRef(new Map<string, HTMLInputElement | HTMLSelectElement>());
  const outputNullControls = useRef(new Map<string, HTMLInputElement>());
  const useRowButtons = useRef(new Map<string, HTMLButtonElement>());
  const pendingOutputFocusRowId = useRef<string | undefined>(undefined);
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
  const [jsonEditorOpen, setJsonEditorOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonError, setJsonError] = useState<string>();
  const rowsFromJson = useRef(false);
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
  const livePreview = useMemo(
    () =>
      computeByExampleLivePreview({
        rows,
        columns: selectedColumns,
        outputType,
        newColumn: newColumnName,
        sampleRows,
        backend,
        rLibrary
      }),
    [backend, newColumnName, outputType, rLibrary, rows, sampleRows, selectedColumns]
  );
  const missingSampleColumns = useMemo(
    () => selectedColumns.filter((column) => !sampleRows.every((row) => row.values.has(column.id))),
    [sampleRows, selectedColumns]
  );
  const canUseSampleRows = sampleRows.length > 0 && selectedColumns.length > 0 && missingSampleColumns.length === 0;
  const samplePickerNoteId = `${baseId}-sample-picker-note`;
  const pickerRowIndex = pickerRowId === undefined ? -1 : rows.findIndex((row) => row.id === pickerRowId);
  const pickerRow = pickerRowIndex >= 0 ? rows[pickerRowIndex] : undefined;

  useEffect(() => {
    onValidityChange?.(validation.errors.length === 0);
  }, [onValidityChange, validation.errors.length]);

  useEffect(() => {
    if (!jsonEditorOpen) return;
    if (rowsFromJson.current) {
      rowsFromJson.current = false;
      return;
    }
    setJsonDraft(serializeByExampleRows(rows, selectedColumns, outputType));
    setJsonError(undefined);
  }, [jsonEditorOpen, outputType, rows, selectedColumns]);

  useEffect(() => {
    const rowId = pendingOutputFocusRowId.current;
    if (rowId === undefined) return;
    pendingOutputFocusRowId.current = undefined;
    const control = outputControls.current.get(rowId);
    if (control && !control.disabled) control.focus();
    else outputNullControls.current.get(rowId)?.focus();
  }, [rows]);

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
    setPickerRowId(undefined);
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
  const addDistinguishingRow = (sample: ByExampleSampleRow) => {
    if (rows.length >= 64) return;
    const newId = `by-example-row-${nextRowId.current++}`;
    pendingOutputFocusRowId.current = newId;
    setRows((current) => [
      ...current,
      applyByExampleSampleRow(
        createEmptyByExampleRowState(newId, selectedColumns, outputType),
        selectedColumns,
        sample.values
      )
    ]);
  };
  const removeRow = (rowId: string) => {
    if (rows.length <= 2) return;
    setRows((current) => current.filter((row) => row.id !== rowId));
    if (pickerRowId === rowId) setPickerRowId(undefined);
  };
  const clearRow = (rowId: string) => {
    setRows((current) =>
      current.map((row) => (row.id === rowId ? createEmptyByExampleRowState(row.id, selectedColumns, outputType) : row))
    );
    if (pickerRowId === rowId) setPickerRowId(undefined);
  };
  const chooseSampleRow = (sample: ByExampleSampleRow) => {
    const targetId = pickerRowId;
    if (targetId === undefined) return;
    pendingOutputFocusRowId.current = targetId;
    setRows((current) =>
      current.map((row) => (row.id === targetId ? applyByExampleSampleRow(row, selectedColumns, sample.values) : row))
    );
    setPickerRowId(undefined);
  };
  const cancelRowPicker = () => {
    const rowId = pickerRowId;
    setPickerRowId(undefined);
    if (rowId !== undefined) useRowButtons.current.get(rowId)?.focus();
  };
  const moveRow = (rowId: string, direction: -1 | 1) => {
    setRows((current) => {
      const index = current.findIndex((row) => row.id === rowId);
      if (index < 0) return current;
      return moveItem(current, index, index + direction);
    });
  };
  const toggleJsonEditor = () => {
    if (jsonEditorOpen) {
      setJsonEditorOpen(false);
      setJsonError(undefined);
      return;
    }
    setJsonDraft(serializeByExampleRows(rows, selectedColumns, outputType));
    setJsonError(undefined);
    setJsonEditorOpen(true);
  };
  const updateJsonDraft = (text: string) => {
    setJsonDraft(text);
    const parsed = parseByExampleRowsJson(text, selectedColumns);
    if (parsed.error !== undefined || parsed.examples === undefined) {
      setJsonError(parsed.error ?? "Examples JSON must be valid.");
      return;
    }
    setJsonError(undefined);
    const nextRows = parsed.examples.map((example) =>
      createByExampleRowState(
        `by-example-row-${nextRowId.current++}`,
        selectedColumns,
        example.inputs,
        example.output,
        outputType
      )
    );
    rowsFromJson.current = true;
    setRows(nextRows);
    if (pickerRowId !== undefined && !nextRows.some((row) => row.id === pickerRowId)) {
      setPickerRowId(undefined);
    }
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
      <TextField
        name="newColumn"
        label="New column"
        defaultValue={initial?.newColumn ?? "example_result"}
        value={newColumnName}
        onChange={setNewColumnName}
        required
      />
      <Fieldset legend="Examples">
        <div className={`byExampleStatus byExampleStatus-${livePreview.status}`} role="status" aria-live="polite">
          <div className="byExampleStatusHeader">
            <span
              className={`codicon ${
                livePreview.status === "ready"
                  ? "codicon-pass-filled"
                  : livePreview.status === "ambiguous"
                    ? "codicon-warning"
                    : livePreview.status === "no-match"
                      ? "codicon-error"
                      : "codicon-lightbulb"
              }`}
              aria-hidden="true"
            />
            <strong>{livePreview.headline}</strong>
            {livePreview.distinguishingSample && rows.length < 64 && (
              <button
                type="button"
                className="secondaryButton byExampleDisambiguateButton"
                onClick={() => addDistinguishingRow(livePreview.distinguishingSample!)}
              >
                Add row {livePreview.distinguishingSample.rowNumber + 1}
              </button>
            )}
          </div>
          <p className="byExampleStatusDetail">{livePreview.detail}</p>
          {livePreview.ruleTokens && (
            <div className="byExampleStatusRule" data-by-example-live-rule>
              <span className="byExampleStatusRuleLabel">Rule:</span>{" "}
              {livePreview.ruleTokens.map((token, index) =>
                token.kind === "column" ? (
                  <code key={`live-col-${index}`} className="draftReviewRuleColumn">
                    {token.name}
                  </code>
                ) : (
                  <Fragment key={`live-text-${index}`}>{token.text}</Fragment>
                )
              )}
            </div>
          )}
        </div>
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
          <div className="byExampleToolbarMeta">
            <span className="byExampleCount" aria-live="polite">
              {rows.length} {rows.length === 1 ? "example" : "examples"}
            </span>
            <button
              type="button"
              className="secondaryButton byExampleJsonToggle"
              aria-expanded={jsonEditorOpen}
              aria-controls={`${baseId}-examples-json`}
              onClick={toggleJsonEditor}
            >
              <span
                className={`codicon ${jsonEditorOpen ? "codicon-chevron-down" : "codicon-chevron-right"}`}
                aria-hidden="true"
              />
              Edit as JSON
            </button>
          </div>
        </div>
        {jsonEditorOpen && (
          <div className="byExampleJsonEditor" id={`${baseId}-examples-json`}>
            <label className="byExampleJsonLabel" htmlFor={`${baseId}-examples-json-input`}>
              Examples JSON
            </label>
            <textarea
              id={`${baseId}-examples-json-input`}
              className="byExampleJsonInput"
              aria-label="Examples JSON"
              aria-invalid={jsonError ? true : undefined}
              aria-describedby={jsonError ? `${baseId}-examples-json-error` : `${baseId}-examples-json-help`}
              spellCheck={false}
              value={jsonDraft}
              onChange={(event) => updateJsonDraft(event.currentTarget.value)}
            />
            {jsonError ? (
              <p className="byExampleJsonError" id={`${baseId}-examples-json-error`} role="alert">
                {jsonError}
              </p>
            ) : (
              <p className="panelNote" id={`${baseId}-examples-json-help`}>
                Edit the examples array directly as JSON. Changes stay in sync with the table.
              </p>
            )}
          </div>
        )}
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
        {sampleRows.length > 0 && missingSampleColumns.length > 0 && (
          <p className="panelNote operationCompatibilityNote" id={samplePickerNoteId} role="status">
            Current rows do not include{" "}
            {missingSampleColumns
              .map((column) => columnLabels.get(column.id) ?? (column.name || "(empty name)"))
              .join(", ")}
            . Scroll the grid to load {missingSampleColumns.length === 1 ? "that column" : "those columns"} before using
            current rows.
          </p>
        )}
        {pickerRow && (
          <div
            className="byExampleRowPicker"
            id={`${baseId}-row-picker`}
            role="region"
            aria-label={`Current rows for example ${pickerRowIndex + 1}`}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              cancelRowPicker();
            }}
          >
            <div className="byExampleRowPickerHeader">
              <strong>Choose a row for example {pickerRowIndex + 1}</strong>
              <button type="button" className="secondaryButton" onClick={cancelRowPicker}>
                Cancel
              </button>
            </div>
            <p className="panelNote">
              Showing up to {MAX_BY_EXAMPLE_SAMPLE_ROWS} rows from the current page. Choosing a row fills the inputs and
              leaves the output for you to edit.
            </p>
            <div className="byExampleRowPickerScroller" role="region" aria-label="Current page rows" tabIndex={0}>
              <ul className="byExampleRowPickerList">
                {sampleRows.map((sample) => {
                  const rowLabel =
                    sample.rowLabel === undefined
                      ? `Row ${sample.rowNumber + 1}`
                      : `${sample.rowLabel} (row ${sample.rowNumber + 1})`;
                  const preview = selectedColumns
                    .map(
                      (column) =>
                        `${columnLabels.get(column.id) ?? (column.name || "(empty name)")}: ${JSON.stringify(sample.values.get(column.id) ?? null)}`
                    )
                    .join(", ");
                  return (
                    <li key={sample.id}>
                      <button
                        type="button"
                        className="byExampleRowPickerChoice"
                        onClick={() => chooseSampleRow(sample)}
                      >
                        <strong>{rowLabel}</strong> <span>{preview}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        )}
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
                        controlRef={(control) => {
                          if (control) outputControls.current.set(row.id, control);
                          else outputControls.current.delete(row.id);
                        }}
                        nullControlRef={(control) => {
                          if (control) outputNullControls.current.set(row.id, control);
                          else outputNullControls.current.delete(row.id);
                        }}
                      />
                    </td>
                    <td>
                      <div
                        className="operationRowActions byExampleRowActions"
                        role="group"
                        aria-label={`Actions for example ${exampleNumber}`}
                      >
                        {sampleRows.length > 0 && (
                          <button
                            ref={(button) => {
                              if (button) useRowButtons.current.set(row.id, button);
                              else useRowButtons.current.delete(row.id);
                            }}
                            type="button"
                            className="iconButton codicon codicon-list-selection"
                            aria-label={`Use row as example for example ${exampleNumber}`}
                            aria-expanded={pickerRowId === row.id}
                            aria-controls={pickerRowId === row.id ? `${baseId}-row-picker` : undefined}
                            aria-describedby={
                              sampleRows.length > 0 && missingSampleColumns.length > 0 ? samplePickerNoteId : undefined
                            }
                            title={
                              canUseSampleRows
                                ? "Use row as example"
                                : "Current rows do not include all selected source columns"
                            }
                            disabled={!canUseSampleRows}
                            onClick={() => setPickerRowId((current) => (current === row.id ? undefined : row.id))}
                          />
                        )}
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
        <button
          type="button"
          className="secondaryButton byExampleAddButton"
          disabled={rows.length >= 64}
          onClick={addRow}
        >
          Add example
        </button>
        {(livePreview.previewRows.length > 0 || livePreview.generatedCode !== undefined) && (
          <div className="byExampleLivePreview" aria-label="Live column and code preview">
            {livePreview.previewRows.length > 0 && (
              <div className="byExamplePreviewCard">
                <div className="byExamplePreviewCardHeader">
                  <strong>Column preview</strong>
                  <span>
                    {livePreview.previewRows.filter((entry) => !entry.isExample).length > 0
                      ? "Sample rows from your data"
                      : "Example rows"}
                  </span>
                </div>
                <div className="byExamplePreviewTableScroller">
                  <table className="byExamplePreviewTable">
                    <thead>
                      <tr>
                        {selectedColumns.map((column) => (
                          <th key={column.id} scope="col">
                            {columnLabels.get(column.id) ?? column.name}
                          </th>
                        ))}
                        <th scope="col" className="byExamplePreviewNewCol">
                          {newColumnName.trim() || "example_result"}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {livePreview.previewRows.map((entry) => (
                        <tr key={entry.id}>
                          {entry.inputs.map((value, index) => (
                            <td key={`${entry.id}-in-${index}`}>
                              {value === null ? <span className="byExampleNullValue">null</span> : String(value)}
                            </td>
                          ))}
                          <td className="byExamplePreviewNewCol">
                            {entry.output === null ? (
                              <span className="byExampleNullValue">null</span>
                            ) : (
                              String(entry.output)
                            )}
                            {entry.isExample && <span className="byExamplePreviewBadge">example</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            {livePreview.generatedCode !== undefined && (
              <div className="byExamplePreviewCard">
                <div className="byExamplePreviewCardHeader">
                  <strong>Generated code</strong>
                  <span>{livePreview.engineLabel}</span>
                </div>
                <pre className="byExamplePreviewCode" data-by-example-live-code>
                  <code>{livePreview.generatedCode}</code>
                </pre>
              </div>
            )}
          </div>
        )}
      </Fieldset>
    </>
  );
}
