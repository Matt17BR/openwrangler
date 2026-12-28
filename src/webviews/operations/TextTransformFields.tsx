import { useRef, useState } from "react";
import { MAX_FIND_QUERY_CODE_POINTS } from "../../shared/find";
import type { ColumnSchema, DataBackend } from "../../shared/protocol";
import { CheckboxField } from "./CastAndSliceFields";
import { compatibleColumns, operationColumnTypes } from "./operationFieldCompatibility";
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

export type TextTransformOperationKind =
  | "textLength"
  | "multiLabelBinarize"
  | "findReplace"
  | "replaceMatches"
  | "splitText"
  | "splitTextColumns"
  | "combineColumns"
  | "extractRegexGroup";

export function TextTransformFields({
  kind,
  backend,
  columns,
  params
}: {
  kind: TextTransformOperationKind;
  backend: DataBackend;
  columns: ColumnSchema[];
  params: Record<string, unknown>;
}) {
  const param = (name: string, fallback = "") => String(params[name] ?? fallback);
  const initialRef = (name: string, fallback = columns[0]?.id ?? "") => columnReferenceId(params[name]) ?? fallback;
  const initialRefs = (name: string) => {
    if (Array.isArray(params[name])) {
      return params[name].map(columnReferenceId).filter((id): id is string => id !== undefined);
    }
    if (name === "columns" && params.column !== undefined) {
      const id = columnReferenceId(params.column);
      return id === undefined ? [] : [id];
    }
    return [];
  };

  if (kind === "textLength") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialRef("column", textColumns[0]?.id)}
          emptyMessage="No text columns are available. Cast a column to text first."
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "text_length")} required />
      </>
    );
  }
  if (kind === "multiLabelBinarize") {
    return <MultiLabelBinarizeFields columns={columns} params={params} />;
  }
  if (kind === "findReplace") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialRef("column", textColumns[0]?.id)}
          emptyMessage="No text columns are available. Cast a column to text first."
        />
        <TextField
          name="find"
          label="Find (blank matches empty boundaries)"
          defaultValue={param("find")}
          description="Regex patterns use the selected engine's native syntax."
        />
        <TextField
          name="replacement"
          label="Replace with"
          defaultValue={param("replacement")}
          description={`In regex mode, use ${backend === "polars" ? "$1" : "\\1"} for the first capture group.`}
        />
        <CheckboxField name="regex" label="Use regular expression" defaultChecked={params.regex === true} />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "replaceMatches") {
    const replaceable = compatibleColumns(columns, operationColumnTypes(kind));
    const row = typeof params.row === "number" ? params.row : undefined;
    const [cellColumnId] = initialRefs("columns");
    const cellColumn = columns.find((column) => column.id === cellColumnId);
    return (
      <>
        {row === undefined || cellColumn === undefined ? (
          <ColumnReferencesSelect
            name="columns"
            label="Columns"
            searchLabel="Search columns"
            columns={replaceable}
            defaultValue={initialRefs("columns")}
          />
        ) : (
          <>
            <input type="hidden" name="columns" value={cellColumn.id} />
            <input type="hidden" name="row" value={row} />
            <p className="operationCompatibilityNote">{`Replaces only row ${(row + 1).toLocaleString()} of ${cellColumn.name}.`}</p>
          </>
        )}
        <TextField
          name="find"
          label="Find"
          defaultValue={param("find")}
          maxCodePoints={MAX_FIND_QUERY_CODE_POINTS}
          required
        />
        <TextField
          name="replacement"
          label="Replace with"
          defaultValue={param("replacement")}
          maxCodePoints={MAX_FIND_QUERY_CODE_POINTS}
          description="Each result must still read as the column's type."
        />
        <CheckboxField name="matchCase" label="Match case" defaultChecked={params.matchCase === true} />
        <CheckboxField name="wholeCell" label="Match whole cell" defaultChecked={params.wholeCell === true} />
        <input type="hidden" name="language" value={backend === "r" ? "r" : "python"} />
      </>
    );
  }
  if (kind === "splitText") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialRef("column", textColumns[0]?.id)}
          emptyMessage="No text columns are available. Cast a column to text first."
        />
        <TextField name="delimiter" label="Delimiter" defaultValue={param("delimiter", ",")} required />
        <TextField
          name="index"
          label="Part index"
          type="number"
          min={0}
          step={1}
          defaultValue={param("index", "0")}
          required
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "split_value")} required />
      </>
    );
  }
  if (kind === "splitTextColumns") {
    return <SplitTextColumnsFields columns={columns} params={params} />;
  }
  if (kind === "combineColumns") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferencesSelect
          name="columns"
          label="Text columns to combine (in order)"
          columns={textColumns}
          defaultValue={initialRefs("columns")}
          preserveSelectionOrder
          searchLabel="Search text columns"
        />
        <TextField name="delimiter" label="Delimiter" defaultValue={param("delimiter", ", ")} required />
        <SelectField
          name="nullHandling"
          label="Missing values"
          defaultValue={param("nullHandling", "skipNulls")}
          options={[
            ["skipNulls", "Skip missing values"],
            ["propagateNull", "Return missing when any value is missing"],
            ["emptyString", "Treat missing values as empty text"]
          ]}
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "combined")} required />
        <p className="panelNote">Join 2 to 16 text columns into one column.</p>
      </>
    );
  }
  const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
  return (
    <>
      <ColumnReferenceSelect
        name="column"
        label="Text column"
        columns={textColumns}
        defaultValue={initialRef("column", textColumns[0]?.id)}
        emptyMessage="No text columns are available. Cast a column to text first."
      />
      <TextField
        name="pattern"
        label="Portable regex pattern"
        defaultValue={param("pattern", "([A-Za-z]+)")}
        maxCodePoints={4096}
        maxUtf8Bytes={16384}
        description="Uses the first leftmost match and Open Wrangler's portable regex subset."
        required
      />
      <TextField
        name="group"
        label="Capture group (0 is the full match)"
        type="number"
        min={0}
        max={9}
        step={1}
        defaultValue={param("group", "1")}
        required
      />
      <TextField
        name="newColumn"
        label="New column"
        defaultValue={param("newColumn", "extracted_text")}
        maxLength={1024}
        maxUtf8Bytes={1024}
        description="Use a single-line Unicode scalar name of at most 1,024 UTF-8 bytes."
        required
      />
    </>
  );
}

function MultiLabelBinarizeFields({ columns, params }: { columns: ColumnSchema[]; params: Record<string, unknown> }) {
  const [prefixMode, setPrefixMode] = useState(
    Object.prototype.hasOwnProperty.call(params, "prefix") ? "custom" : "default"
  );
  const textColumns = compatibleColumns(columns, operationColumnTypes("multiLabelBinarize"));
  return (
    <>
      <ColumnReferenceSelect
        name="column"
        label="Labels column"
        columns={textColumns}
        defaultValue={columnReferenceId(params.column) ?? textColumns[0]?.id}
        emptyMessage="No text columns are available. Cast a column to text first."
      />
      <TextField name="delimiter" label="Delimiter" defaultValue={String(params.delimiter ?? ",")} required />
      <label className="formField">
        <span>Output prefix mode</span>
        <select name="prefixMode" value={prefixMode} onChange={(event) => setPrefixMode(event.target.value)}>
          <option value="default">Default (column name + _)</option>
          <option value="custom">Custom (blank means none)</option>
        </select>
      </label>
      {prefixMode === "custom" && (
        <TextField name="prefix" label="Custom output prefix" defaultValue={String(params.prefix ?? "")} />
      )}
      <CheckboxField name="dropOriginal" label="Drop original column" defaultChecked={params.dropOriginal === true} />
    </>
  );
}

function SplitTextColumnsFields({ columns, params }: { columns: ColumnSchema[]; params: Record<string, unknown> }) {
  const initialOutputNames = Array.isArray(params.newColumns)
    ? params.newColumns.map(String)
    : ["split_part_1", "split_part_2"];
  const nextRowId = useRef(Math.max(2, initialOutputNames.length));
  const [rowIds, setRowIds] = useState(() =>
    Array.from({ length: Math.max(2, initialOutputNames.length) }, (_, index) => `split-output-${index}`)
  );
  const textColumns = compatibleColumns(columns, operationColumnTypes("splitTextColumns"));
  const outputNamesById = new Map<string, string>(
    initialOutputNames.map((name, index) => [`split-output-${index}`, name])
  );
  return (
    <>
      <ColumnReferenceSelect
        name="column"
        label="Text column"
        columns={textColumns}
        defaultValue={columnReferenceId(params.column) ?? textColumns[0]?.id}
        emptyMessage="No text columns are available. Cast a column to text first."
      />
      <TextField name="delimiter" label="Literal delimiter" defaultValue={String(params.delimiter ?? ",")} required />
      <Fieldset legend="Output columns">
        {rowIds.map((rowId, index) => (
          <div className="compoundRow operationInputRow" key={rowId}>
            <TextField
              name="newColumns"
              label={`Output column ${index + 1}`}
              defaultValue={
                outputNamesById.get(rowId) ?? `split_part_${Number(rowId.slice("split-output-".length)) + 1}`
              }
              required
            />
            <RowActions
              label={`output column ${index + 1}`}
              canRemove={rowIds.length > 2}
              canMoveUp={index > 0}
              canMoveDown={index < rowIds.length - 1}
              onRemove={() => setRowIds((current) => current.filter((candidate) => candidate !== rowId))}
              onMoveUp={() => setRowIds((current) => moveItem(current, index, index - 1))}
              onMoveDown={() => setRowIds((current) => moveItem(current, index, index + 1))}
            />
          </div>
        ))}
        <button
          type="button"
          className="secondaryButton"
          disabled={rowIds.length >= 64}
          onClick={() => setRowIds((current) => [...current, `split-output-${nextRowId.current++}`])}
        >
          Add output column
        </button>
      </Fieldset>
    </>
  );
}
