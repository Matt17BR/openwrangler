import { useId, useState } from "react";
import { CONVERT_TYPE_LABELS, CONVERTIBLE_COLUMN_TYPES, convertTypeTargets } from "../../shared/convertType";
import { operationColumnReferences } from "../../shared/operationColumnParams";
import type { ColumnSchema, TransformStep } from "../../shared/protocol";
import { compatibleColumns, orderedColumnTypes } from "./operationFieldCompatibility";
import { ColumnReferenceSelect, ColumnReferencesSelect, SelectField, TextField } from "./operationFormControls";
import { columnReferenceId } from "./operationParams";

export function SliceRowsFields({
  columns,
  initial
}: {
  columns: ColumnSchema[];
  initial?: Extract<TransformStep, { kind: "sliceRows" }>["params"];
}) {
  const [mode, setMode] = useState<string>(initial?.mode ?? "first");
  const [sampleBy, setSampleBy] = useState<string>(
    initial?.mode === "random" && initial?.percentage !== undefined ? "percentage" : "count"
  );
  const stratifyColumns = compatibleColumns(columns, orderedColumnTypes);
  const initialStratify = columnReferenceId(initial?.stratifyColumn);
  return (
    <>
      <SelectField
        name="mode"
        label="Mode"
        defaultValue={mode}
        value={mode}
        onChange={setMode}
        options={[
          ["first", "Keep first rows"],
          ["last", "Keep last rows"],
          ["random", "Random sample"]
        ]}
      />
      {mode === "random" ? (
        <>
          <SelectField
            name="sampleBy"
            label="Sample size by"
            defaultValue={sampleBy}
            value={sampleBy}
            onChange={setSampleBy}
            options={[
              ["count", "Row count"],
              ["percentage", "Percentage"]
            ]}
          />
          {sampleBy === "percentage" ? (
            <TextField
              name="percentage"
              label="Percentage of rows"
              type="number"
              min={0}
              max={100}
              step="any"
              inputMode="decimal"
              defaultValue={String(initial?.percentage ?? 10)}
              required
              description="Use a value greater than 0 and at most 100. The sample size is rounded up."
            />
          ) : (
            <TextField
              name="count"
              label="Rows to sample"
              type="number"
              min={0}
              max={9007199254740991}
              step={1}
              inputMode="numeric"
              defaultValue={String(initial?.count ?? 10)}
              required
            />
          )}
          <TextField
            name="seed"
            label="Random seed"
            type="number"
            min={0}
            max={2147483647}
            step={1}
            inputMode="numeric"
            defaultValue={String(initial?.seed ?? 42)}
            required
          />
          <ColumnReferenceSelect
            name="stratifyColumn"
            label="Stratify column (optional)"
            columns={stratifyColumns}
            defaultValue={initialStratify}
            allowEmpty
            emptyOptionLabel="Do not stratify"
          />
        </>
      ) : (
        <TextField
          name="count"
          label="Rows to keep"
          type="number"
          min={0}
          max={9007199254740991}
          step={1}
          inputMode="numeric"
          defaultValue={String(initial?.count ?? 10)}
          required
        />
      )}
    </>
  );
}

export function CastColumnFields({
  columns,
  initial
}: {
  columns: ColumnSchema[];
  initial?: Extract<TransformStep, { kind: "castColumn" }>["params"];
}) {
  const convertible = compatibleColumns(columns, CONVERTIBLE_COLUMN_TYPES);
  const initialIds = initial
    ? operationColumnReferences(initial)
        .map((reference) => columnReferenceId(reference))
        .filter((id): id is string => id !== undefined && convertible.some((column) => column.id === id))
    : [];
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    initialIds.length > 0 ? initialIds : convertible[0] ? [convertible[0].id] : []
  );
  const selectedColumns = selectedIds
    .map((id) => convertible.find((column) => column.id === id))
    .filter((column): column is ColumnSchema => column !== undefined);
  const commonTargets =
    selectedColumns.length === 0
      ? []
      : convertTypeTargets(selectedColumns[0]!.type).filter((target) =>
          selectedColumns.every((column) => convertTypeTargets(column.type).includes(target))
        );
  const [requestedDtype, setDtype] = useState<string>(initial?.dtype ?? "string");
  const dtype = commonTargets.find((target) => target === requestedDtype) ?? commonTargets[0] ?? "";
  const [inputFormat, setInputFormat] = useState<string>(initial?.inputFormat ?? "");
  const helpId = useId();
  const changeColumns = (nextIds: string[]) => {
    setSelectedIds(nextIds);
    const nextColumns = nextIds
      .map((id) => convertible.find((column) => column.id === id))
      .filter((column): column is ColumnSchema => column !== undefined);
    const nextTargets =
      nextColumns.length === 0
        ? []
        : convertTypeTargets(nextColumns[0]!.type).filter((target) =>
            nextColumns.every((column) => convertTypeTargets(column.type).includes(target))
          );
    if (!nextTargets.includes(requestedDtype as (typeof nextTargets)[number])) {
      setDtype(nextTargets[0] ?? "");
    }
  };
  return (
    <>
      <ColumnReferencesSelect
        name="columns"
        label="Columns"
        searchLabel="Search columns to convert"
        columns={convertible}
        defaultValue={selectedIds}
        value={selectedIds}
        onChange={changeColumns}
      />
      {convertible.length === 0 && (
        <p className="operationCompatibilityNote">No text, number, Boolean, date or datetime columns are available.</p>
      )}
      {selectedColumns.length > 1 && (
        <p className="panelNote">Each selected column is converted in place to the same target type.</p>
      )}
      <label className="formField">
        <span>Target type</span>
        <select
          name="dtype"
          value={dtype}
          disabled={commonTargets.length === 0}
          onChange={(event) => setDtype(event.target.value)}
        >
          {commonTargets.length === 0 && <option value="">No shared target type</option>}
          {commonTargets.map((target) => (
            <option key={target} value={target}>
              {CONVERT_TYPE_LABELS.get(target)}
            </option>
          ))}
        </select>
      </label>
      {commonTargets.length === 0 && selectedColumns.length > 0 && (
        <p className="operationCompatibilityNote">
          The selected columns do not share one target type. Choose columns with compatible types.
        </p>
      )}
      {dtype === "datetime" &&
        selectedColumns.length > 0 &&
        selectedColumns.every((column) => column.type === "string") && (
          <label className="formField">
            <span>Input date format</span>
            <select
              name="inputFormat"
              aria-label="Input date format"
              value={inputFormat}
              onChange={(event) => setInputFormat(event.target.value)}
              aria-describedby={inputFormat ? helpId : undefined}
            >
              <option value="">Default conversion</option>
              {["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"].map((format) => (
                <option key={format} value={format}>
                  {format}
                </option>
              ))}
            </select>
            {inputFormat && (
              <small id={helpId}>
                Text dates must match this layout exactly. Invalid or out-of-range dates become missing. Valid dates
                become midnight.
              </small>
            )}
          </label>
        )}
    </>
  );
}

export function CheckboxField({
  name,
  label,
  defaultChecked
}: {
  name: string;
  label: string;
  defaultChecked: boolean;
}) {
  return (
    <label className="checkboxField">
      <input name={name} type="checkbox" defaultChecked={defaultChecked} />
      <span>{label}</span>
    </label>
  );
}
