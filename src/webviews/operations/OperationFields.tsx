import { MAX_FIND_QUERY_CODE_POINTS } from "../../shared/find";
import { CONVERT_TYPE_LABELS, CONVERTIBLE_COLUMN_TYPES, convertTypeTargets } from "../../shared/convertType";
import { useId, useRef, useState } from "react";
import type { FilterModel } from "../../shared/filterModel";
import { hasActiveViewQuery, isActiveColumnFilter } from "../../shared/filterModel";
import type {
  AppendFileParams,
  ByExampleParams,
  ColumnSchema,
  ColumnSummary,
  JoinTablesParams,
  OperationKind,
  SessionMetadata,
  TransformStep
} from "../../shared/protocol";
import { operationColumnReferences } from "../../shared/operationColumnParams";
import { BinColumnFields } from "./BinColumnFields";
import { BulkColumnTransformFields } from "./BulkColumnTransformFields";
import { AppendFileFields } from "./AppendFileFields";
import { ByExampleFields } from "./ByExampleFields";
import type { ByExampleSampleRow } from "./byExampleModel";
import { ConditionalColumnFields } from "./ConditionalColumnFields";
import { ExpressionFields } from "./ExpressionFields";
import { FormulaFields } from "./FormulaFields";
import { FillMissingFields } from "./FillMissingFields";
import { JoinTablesFields } from "./JoinTablesFields";
import { LookupColumnsFields } from "./LookupColumnsFields";
import { SqlQueryFields } from "./SqlQueryFields";
import { WindowFunctionFields } from "./WindowFunctionFields";
import {
  aggregationOperations,
  aggregationColumnTypes,
  compatibleColumns,
  isAggregationOperation,
  operationColumnTypes,
  orderedColumnTypes,
  pivotLongerColumnTypes,
  textColumnTypes
} from "./operationFieldCompatibility";
import type { AggregationOperation } from "./operationFieldCompatibility";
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

interface OperationFieldsProps {
  kind: OperationKind;
  metadata: SessionMetadata;
  columns: ColumnSchema[];
  filterModel: FilterModel;
  initialStep?: TransformStep;
  initialParams?: Record<string, unknown>;
  sampleRows?: readonly ByExampleSampleRow[];
  summaries?: readonly ColumnSummary[];
  onValidityChange?: (valid: boolean) => void;
}

export function OperationFields({
  kind,
  metadata,
  columns,
  filterModel,
  initialStep,
  initialParams,
  sampleRows,
  summaries,
  onValidityChange
}: OperationFieldsProps) {
  const params = initialStep?.params ?? initialParams ?? {};
  const initialSortRules = Array.isArray(params.rules) ? (params.rules as Record<string, unknown>[]) : [];
  const initialStructFields = Array.isArray(params.fields) ? (params.fields as Record<string, unknown>[]) : [];
  const nextStructFieldRowId = useRef(Math.max(1, initialStructFields.length));
  const [structFieldRowIds, setStructFieldRowIds] = useState(() =>
    Array.from({ length: Math.max(1, initialStructFields.length) }, (_, index) => `struct-field-${index}`)
  );
  const initialAggregations = Array.isArray(params.aggregations)
    ? (params.aggregations as Record<string, unknown>[])
    : [];
  const initialSplitOutputNames = Array.isArray(params.newColumns)
    ? params.newColumns.map(String)
    : ["split_part_1", "split_part_2"];
  const initialPivotWiderOutputs = Array.isArray(params.outputs)
    ? (params.outputs as Record<string, unknown>[])
    : [
        { keyValue: "first", name: "first_value" },
        { keyValue: "second", name: "second_value" }
      ];
  const nextSortRowId = useRef(Math.max(1, initialSortRules.length));
  const nextAggregationRowId = useRef(Math.max(1, initialAggregations.length));
  const nextSplitOutputRowId = useRef(Math.max(2, initialSplitOutputNames.length));
  const nextPivotWiderOutputRowId = useRef(Math.max(2, initialPivotWiderOutputs.length));
  const [sortRowIds, setSortRowIds] = useState(() =>
    Array.from({ length: Math.max(1, initialSortRules.length) }, (_, index) => `sort-${index}`)
  );
  const [aggregationRowIds, setAggregationRowIds] = useState(() =>
    Array.from({ length: Math.max(1, initialAggregations.length) }, (_, index) => `aggregation-${index}`)
  );
  const [splitOutputRowIds, setSplitOutputRowIds] = useState(() =>
    Array.from({ length: Math.max(2, initialSplitOutputNames.length) }, (_, index) => `split-output-${index}`)
  );
  const [pivotWiderOutputRowIds, setPivotWiderOutputRowIds] = useState(() =>
    Array.from({ length: Math.max(2, initialPivotWiderOutputs.length) }, (_, index) => `pivot-wider-output-${index}`)
  );
  const [multiLabelPrefixMode, setMultiLabelPrefixMode] = useState(
    Object.prototype.hasOwnProperty.call(params, "prefix") ? "custom" : "default"
  );
  const param = (name: string, fallback = "") => String(params[name] ?? fallback);
  const initialColumnReference = (name: string, fallback = columns[0]?.id ?? "") =>
    columnReferenceId(params[name]) ?? fallback;
  const initialColumnReferences = (name: string) => {
    if (Array.isArray(params[name])) return params[name].map(columnReferenceId).filter(isDefined);
    if (name === "columns" && params.column !== undefined) {
      const id = columnReferenceId(params.column);
      return id === undefined ? [] : [id];
    }
    return [];
  };
  const initialTransform = (targetKind: OperationKind): TransformStep | undefined =>
    initialStep?.kind === targetKind
      ? initialStep
      : initialParams !== undefined
        ? ({ id: "", kind: targetKind, params: initialParams } as unknown as TransformStep)
        : undefined;

  if (kind === "expression") {
    return <ExpressionFields columns={columns} initial={initialStep?.kind === kind ? initialStep.params : undefined} />;
  }
  if (kind === "windowFunction") {
    return (
      <WindowFunctionFields columns={columns} initial={initialStep?.kind === kind ? initialStep.params : undefined} />
    );
  }
  if (kind === "binColumn") {
    return <BinColumnFields columns={columns} summaries={summaries} initial={initialTransform("binColumn")} />;
  }
  if (kind === "conditionalColumn") {
    return (
      <ConditionalColumnFields
        columns={columns}
        initial={initialStep?.kind === kind ? initialStep.params : undefined}
      />
    );
  }
  if (kind === "explodeList") {
    const listColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="List column"
          columns={listColumns}
          defaultValue={initialColumnReference("column", listColumns[0]?.id)}
          emptyMessage="No List columns are available."
        />
        <p className="panelNote">
          Each list item becomes a row, repeating the other columns. Empty or null lists keep one row with a missing
          value. Fixed-size Array columns are unsupported. For lazy dataframes, preview first reads the entire input
          into memory. The output row limit is not a memory limit.
        </p>
      </>
    );
  }
  if (kind === "extractStructFields") {
    const fieldsById = new Map(initialStructFields.map((field, index) => [`struct-field-${index}`, field]));
    const structColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Struct column"
          columns={structColumns}
          defaultValue={initialColumnReference("column", structColumns[0]?.id)}
        />
        <Fieldset legend="Fields to extract">
          <p className="panelNote">
            Enter exact field names directly inside the Struct. Only scalar fields can be extracted. The parent column
            and rows are retained.
          </p>
          {structFieldRowIds.map((rowId, index) => {
            const field = fieldsById.get(rowId);
            return (
              <div className="compoundRow structFieldsRow" key={rowId}>
                <TextField
                  name="structField"
                  label={`Field ${index + 1}`}
                  defaultValue={String(field?.field ?? "")}
                  required
                  maxUtf8Bytes={1024}
                />
                <TextField
                  name="structOutput"
                  label={`New column ${index + 1}`}
                  defaultValue={String(field?.newColumn ?? "")}
                  required
                  maxUtf8Bytes={1024}
                />
                <RowActions
                  label={`field ${index + 1}`}
                  canRemove={structFieldRowIds.length > 1}
                  canMoveUp={index > 0}
                  canMoveDown={index < structFieldRowIds.length - 1}
                  onRemove={() => setStructFieldRowIds((current) => current.filter((candidate) => candidate !== rowId))}
                  onMoveUp={() => setStructFieldRowIds((current) => moveItem(current, index, index - 1))}
                  onMoveDown={() => setStructFieldRowIds((current) => moveItem(current, index, index + 1))}
                />
              </div>
            );
          })}
          <button
            type="button"
            className="secondaryButton"
            disabled={structFieldRowIds.length >= 64}
            onClick={() =>
              setStructFieldRowIds((current) => [...current, `struct-field-${nextStructFieldRowId.current++}`])
            }
          >
            Add field
          </button>
        </Fieldset>
      </>
    );
  }
  if (kind === "sortRows") {
    const rulesById = new Map<string, Record<string, unknown>>(
      initialSortRules.map((rule, index) => [`sort-${index}`, rule])
    );
    return (
      <Fieldset legend="Sort rules">
        {sortRowIds.map((rowId, index) => {
          const rule = rulesById.get(rowId);
          return (
            <div className="compoundRow operationInputRow" key={rowId}>
              <ColumnReferenceSelect
                name="sortColumn"
                label={`Column ${index + 1}`}
                columns={columns}
                defaultValue={columnReferenceId(rule?.column) ?? columns[0]?.id}
              />
              <SelectField
                name="sortDirection"
                label="Direction"
                defaultValue={String(rule?.direction ?? "asc")}
                options={[
                  ["asc", "Ascending"],
                  ["desc", "Descending"]
                ]}
              />
              <SelectField
                name="sortNulls"
                label="Missing"
                defaultValue={String(rule?.nulls ?? "last")}
                options={[
                  ["last", "Last"],
                  ["first", "First"]
                ]}
              />
              <RowActions
                label={`sort rule ${index + 1}`}
                canRemove={sortRowIds.length > 1}
                canMoveUp={index > 0}
                canMoveDown={index < sortRowIds.length - 1}
                onRemove={() => setSortRowIds((current) => current.filter((candidate) => candidate !== rowId))}
                onMoveUp={() => setSortRowIds((current) => moveItem(current, index, index - 1))}
                onMoveDown={() => setSortRowIds((current) => moveItem(current, index, index + 1))}
              />
            </div>
          );
        })}
        <button
          type="button"
          className="secondaryButton"
          onClick={() => setSortRowIds((current) => [...current, `sort-${nextSortRowId.current++}`])}
        >
          Add sort column
        </button>
      </Fieldset>
    );
  }
  if (kind === "filterRows") {
    const savedFilterModel = initialStep?.kind === "filterRows" ? initialStep.params.filterModel : undefined;
    const displayedFilterModel = savedFilterModel ?? filterModel;
    const currentQueryIsEmpty = !hasActiveViewQuery(filterModel);
    const displayedFilterCount = displayedFilterModel.filters.filter(isActiveColumnFilter).length;
    const currentFilterCount = filterModel.filters.filter(isActiveColumnFilter).length;
    return (
      <Fieldset legend={savedFilterModel ? "Saved cleaning query" : "Current viewing query"}>
        <p className="panelNote">
          {savedFilterModel
            ? "This edit previews the stable filters and sorts already stored in the cleaning step. Current viewing changes remain independent."
            : "This explicit action copies the current viewing filters and sorts into the cleaning plan. Later viewing changes remain independent."}
        </p>
        <div className="querySummary">
          <strong>{displayedFilterCount} filters</strong>
          <strong>{displayedFilterModel.sort.length} sorts</strong>
        </div>
        {savedFilterModel && (
          <div className="formField" role="radiogroup" aria-label="Filter step source">
            <label className="checkboxField">
              <input name="filterSource" type="radio" value="saved" defaultChecked />
              <span>Keep the saved cleaning query</span>
            </label>
            <label className="checkboxField">
              <input name="filterSource" type="radio" value="current" disabled={currentQueryIsEmpty} />
              <span>
                Replace it with the current viewing query ({currentFilterCount} filters, {filterModel.sort.length}{" "}
                sorts)
              </span>
            </label>
            {currentQueryIsEmpty && <small>Add a viewing filter or sort before replacing the saved query.</small>}
          </div>
        )}
      </Fieldset>
    );
  }
  if (kind === "dropMissingRows") {
    return (
      <>
        <ColumnReferencesSelect
          name="columns"
          label="Columns (none means all)"
          searchLabel="Search columns"
          columns={columns}
          defaultValue={initialColumnReferences("columns")}
          required={false}
        />
        <SelectField
          name="how"
          label="Drop when"
          defaultValue={param("how", "any")}
          options={[
            ["any", "Any selected value is missing"],
            ["all", "All selected values are missing"]
          ]}
        />
      </>
    );
  }
  if (kind === "fillMissingValues") {
    return <FillMissingFields backend={metadata.backend} columns={columns} initialStep={initialStep} />;
  }
  if (kind === "dropDuplicates") {
    return (
      <>
        <ColumnReferencesSelect
          name="columns"
          label="Compare columns (none means all)"
          searchLabel="Search compared columns"
          columns={columns}
          defaultValue={initialColumnReferences("columns")}
          required={false}
        />
        <SelectField
          name="keep"
          label="Keep"
          defaultValue={param("keep", "first")}
          options={[
            ["first", "First row"],
            ["last", "Last row"],
            ["none", "No duplicates"]
          ]}
        />
      </>
    );
  }
  if (kind === "markDuplicates") {
    return (
      <>
        <ColumnReferencesSelect
          name="columns"
          label="Compare columns"
          searchLabel="Search compared columns"
          columns={columns}
          defaultValue={initialColumnReferences("columns")}
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "is_duplicate")} required />
      </>
    );
  }
  if (kind === "selectColumns" || kind === "dropColumns") {
    return (
      <ColumnReferencesSelect
        name="columns"
        label={kind === "selectColumns" ? "Columns to keep" : "Columns to drop"}
        searchLabel={kind === "selectColumns" ? "Search columns to keep" : "Search columns to drop"}
        columns={columns}
        defaultValue={initialColumnReferences("columns")}
        preserveSelectionOrder={kind === "selectColumns"}
      />
    );
  }
  if (kind === "oneHotEncode") {
    const categoricalColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferencesSelect
          name="columns"
          label="Categorical columns"
          searchLabel="Search categorical columns"
          columns={categoricalColumns}
          defaultValue={initialColumnReferences("columns")}
        />
        <TextField name="prefixSeparator" label="Prefix separator" defaultValue={param("prefixSeparator", "_")} />
        <CheckboxField
          name="dropOriginal"
          label="Drop original columns"
          defaultChecked={params.dropOriginal !== false}
        />
      </>
    );
  }
  if (kind === "renameColumn" || kind === "cloneColumn") {
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Column"
          columns={columns}
          defaultValue={initialColumnReference("column")}
        />
        <TextField name="newName" label="New name" defaultValue={param("newName")} required />
      </>
    );
  }
  if (kind === "castColumn") {
    const castInitial = initialTransform("castColumn");
    return (
      <CastColumnFields
        columns={columns}
        initial={castInitial?.kind === "castColumn" ? castInitial.params : undefined}
      />
    );
  }
  if (kind === "formula") {
    const numericColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <FormulaFields
        columns={numericColumns}
        initial={initialStep?.kind === "formula" ? initialStep.params : undefined}
      />
    );
  }
  if (kind === "textLength") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialColumnReference("column", textColumns[0]?.id)}
          emptyMessage="No text columns are available. Cast a column to text first."
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "text_length")} required />
      </>
    );
  }
  if (kind === "multiLabelBinarize") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Labels column"
          columns={textColumns}
          defaultValue={initialColumnReference("column", textColumns[0]?.id)}
          emptyMessage="No text columns are available. Cast a column to text first."
        />
        <TextField name="delimiter" label="Delimiter" defaultValue={param("delimiter", ",")} required />
        <label className="formField">
          <span>Output prefix mode</span>
          <select
            name="prefixMode"
            value={multiLabelPrefixMode}
            onChange={(event) => setMultiLabelPrefixMode(event.target.value)}
          >
            <option value="default">Default (column name + _)</option>
            <option value="custom">Custom (blank means none)</option>
          </select>
        </label>
        {multiLabelPrefixMode === "custom" && (
          <TextField name="prefix" label="Custom output prefix" defaultValue={param("prefix")} />
        )}
        <CheckboxField name="dropOriginal" label="Drop original column" defaultChecked={params.dropOriginal === true} />
      </>
    );
  }
  if (kind === "findReplace") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialColumnReference("column", textColumns[0]?.id)}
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
          description={`In regex mode, use ${metadata.backend === "polars" ? "$1" : "\\1"} for the first capture group.`}
        />
        <CheckboxField name="regex" label="Use regular expression" defaultChecked={params.regex === true} />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "replaceMatches") {
    const replaceable = compatibleColumns(columns, operationColumnTypes(kind));
    const row = typeof params.row === "number" ? params.row : undefined;
    const [cellColumnId] = initialColumnReferences("columns");
    const cellColumn = columns.find((column) => column.id === cellColumnId);
    return (
      <>
        {row === undefined || cellColumn === undefined ? (
          <ColumnReferencesSelect
            name="columns"
            label="Columns"
            searchLabel="Search columns"
            columns={replaceable}
            defaultValue={initialColumnReferences("columns")}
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
        <input type="hidden" name="language" value={metadata.backend === "r" ? "r" : "python"} />
      </>
    );
  }
  if (kind === "stripText") {
    return <BulkColumnTransformFields key={kind} kind={kind} columns={columns} initial={initialTransform(kind)} />;
  }
  if (kind === "splitText") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialColumnReference("column", textColumns[0]?.id)}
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
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    const outputNamesById = new Map<string, string>(
      initialSplitOutputNames.map((name, index) => [`split-output-${index}`, name])
    );
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialColumnReference("column", textColumns[0]?.id)}
          emptyMessage="No text columns are available. Cast a column to text first."
        />
        <TextField name="delimiter" label="Literal delimiter" defaultValue={param("delimiter", ",")} required />
        <Fieldset legend="Output columns">
          {splitOutputRowIds.map((rowId, index) => (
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
                canRemove={splitOutputRowIds.length > 2}
                canMoveUp={index > 0}
                canMoveDown={index < splitOutputRowIds.length - 1}
                onRemove={() => setSplitOutputRowIds((current) => current.filter((candidate) => candidate !== rowId))}
                onMoveUp={() => setSplitOutputRowIds((current) => moveItem(current, index, index - 1))}
                onMoveDown={() => setSplitOutputRowIds((current) => moveItem(current, index, index + 1))}
              />
            </div>
          ))}
          <button
            type="button"
            className="secondaryButton"
            disabled={splitOutputRowIds.length >= 64}
            onClick={() =>
              setSplitOutputRowIds((current) => [...current, `split-output-${nextSplitOutputRowId.current++}`])
            }
          >
            Add output column
          </button>
        </Fieldset>
      </>
    );
  }
  if (kind === "sliceRows") {
    return <SliceRowsFields columns={columns} initial={initialStep?.kind === kind ? initialStep.params : undefined} />;
  }
  if (kind === "combineColumns") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferencesSelect
          name="columns"
          label="Text columns to combine (in order)"
          columns={textColumns}
          defaultValue={initialColumnReferences("columns")}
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
        <p className="panelNote">
          Join 2 to 16 text columns into a new text column. The delimiter is inserted only between values that are
          included.
        </p>
      </>
    );
  }
  if (kind === "pivotLonger") {
    const pivotColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferencesSelect
          name="columns"
          label="Columns to pivot (ordered)"
          columns={pivotColumns}
          defaultValue={initialColumnReferences("columns")}
          preserveSelectionOrder
          searchLabel="Find a compatible scalar column"
        />
        <p className="panelNote">
          Select 2 to 64 columns with the same exact data type. Rows are emitted once per selected column in the order
          shown.
        </p>
        <TextField
          name="labelColumn"
          label="Label column"
          defaultValue={param("labelColumn", "variable")}
          maxUtf8Bytes={1024}
          description="Stores each selected public column name. Use a unique single-line name."
          required
        />
        <TextField
          name="valueColumn"
          label="Value column"
          defaultValue={param("valueColumn", "value")}
          maxUtf8Bytes={1024}
          description="Stores the selected values without common-type coercion. Use a unique single-line name."
          required
        />
      </>
    );
  }
  if (kind === "pivotWider") {
    const namesColumns = compatibleColumns(columns, textColumnTypes);
    const valueColumns = compatibleColumns(columns, pivotLongerColumnTypes);
    const outputsById = new Map<string, { keyValue: string; name: string }>(
      initialPivotWiderOutputs.map((output, index) => {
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
          defaultValue={initialColumnReference("namesFrom", namesColumns[0]?.id)}
          emptyMessage="No text or factor column is available for output keys."
        />
        <ColumnReferenceSelect
          name="valuesFrom"
          label="Values from"
          columns={valueColumns}
          defaultValue={initialColumnReference(
            "valuesFrom",
            valueColumns.find((column) => column.id !== namesColumns[0]?.id)?.id
          )}
          emptyMessage="No compatible scalar value column is available."
        />
        <p className="panelNote">
          Declare every non-missing key in advance. Duplicate identifier-and-key rows are rejected; missing declared
          combinations become missing values.
        </p>
        <Fieldset legend="Ordered outputs">
          {pivotWiderOutputRowIds.map((rowId, index) => {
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
                  canRemove={pivotWiderOutputRowIds.length > 2}
                  canMoveUp={index > 0}
                  canMoveDown={index < pivotWiderOutputRowIds.length - 1}
                  onRemove={() =>
                    setPivotWiderOutputRowIds((current) => current.filter((candidate) => candidate !== rowId))
                  }
                  onMoveUp={() => setPivotWiderOutputRowIds((current) => moveItem(current, index, index - 1))}
                  onMoveDown={() => setPivotWiderOutputRowIds((current) => moveItem(current, index, index + 1))}
                />
              </div>
            );
          })}
          <button
            type="button"
            className="secondaryButton"
            disabled={pivotWiderOutputRowIds.length >= 64}
            onClick={() =>
              setPivotWiderOutputRowIds((current) => [
                ...current,
                `pivot-wider-output-${nextPivotWiderOutputRowId.current++}`
              ])
            }
          >
            Add output
          </button>
        </Fieldset>
      </>
    );
  }
  if (kind === "extractRegexGroup") {
    const textColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Text column"
          columns={textColumns}
          defaultValue={initialColumnReference("column", textColumns[0]?.id)}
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
  if (kind === "capitalizeText" || kind === "lowerText" || kind === "upperText") {
    return <BulkColumnTransformFields key={kind} kind={kind} columns={columns} initial={initialTransform(kind)} />;
  }
  if (kind === "denseRank") {
    const numericColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Numeric column"
          columns={numericColumns}
          defaultValue={initialColumnReference("column", numericColumns[0]?.id)}
          emptyMessage="No numeric columns are available. Cast a column to a numeric type first."
        />
        <SelectField
          name="direction"
          label="Direction"
          defaultValue={param("direction", "asc")}
          options={[
            ["asc", "Ascending"],
            ["desc", "Descending"]
          ]}
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "rank")} required />
      </>
    );
  }
  if (kind === "minMaxScale" || kind === "floorNumber" || kind === "ceilNumber") {
    const numericColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Numeric column"
          columns={numericColumns}
          defaultValue={initialColumnReference("column", numericColumns[0]?.id)}
          emptyMessage="No numeric columns are available. Cast a column to a numeric type first."
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "roundNumber") {
    return <BulkColumnTransformFields key={kind} kind={kind} columns={columns} initial={initialTransform(kind)} />;
  }
  if (kind === "extractDatetimePart") {
    const datetimeColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Date or datetime column"
          columns={datetimeColumns}
          defaultValue={initialColumnReference("column", datetimeColumns[0]?.id)}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <SelectField
          name="part"
          label="Datetime part"
          defaultValue={param("part", "year")}
          options={[
            ["year", "Year"],
            ["quarter", "Quarter"],
            ["month", "Month"],
            ["week", "ISO week"],
            ["day", "Day of month"],
            ["weekday", "ISO weekday (Monday is 1)"],
            ["hour", "Hour"],
            ["minute", "Minute"],
            ["second", "Second"]
          ]}
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "truncateDatetime") {
    const datetimeColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Date or datetime column"
          columns={datetimeColumns}
          defaultValue={initialColumnReference("column", datetimeColumns[0]?.id)}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <SelectField
          name="part"
          label="Truncate to"
          defaultValue={param("part", "day")}
          options={[
            ["year", "Year"],
            ["month", "Month"],
            ["week", "ISO week (Monday)"],
            ["day", "Day"],
            ["hour", "Hour"],
            ["minute", "Minute"]
          ]}
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "dateDiff") {
    const datetimeColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="startColumn"
          label="Start column"
          columns={datetimeColumns}
          defaultValue={initialColumnReference("startColumn", datetimeColumns[0]?.id)}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <ColumnReferenceSelect
          name="endColumn"
          label="End column"
          columns={datetimeColumns}
          defaultValue={initialColumnReference("endColumn", datetimeColumns[0]?.id)}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <SelectField
          name="unit"
          label="Difference unit"
          defaultValue={param("unit", "day")}
          options={[
            ["day", "Days"],
            ["hour", "Hours"],
            ["second", "Seconds"]
          ]}
        />
        <TextField name="newColumn" label="New column" defaultValue={param("newColumn", "date_difference")} required />
      </>
    );
  }
  if (kind === "dateAdd") {
    const datetimeColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Date or datetime column"
          columns={datetimeColumns}
          defaultValue={initialColumnReference("column", datetimeColumns[0]?.id)}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <TextField
          name="amount"
          label="Amount"
          type="number"
          step={1}
          min={-1_000_000}
          max={1_000_000}
          defaultValue={param("amount", "1")}
          required
        />
        <SelectField
          name="unit"
          label="Unit"
          defaultValue={param("unit", "day")}
          options={[
            ["year", "Years"],
            ["quarter", "Quarters"],
            ["month", "Months"],
            ["week", "Weeks"],
            ["day", "Days"],
            ["hour", "Hours"],
            ["minute", "Minutes"],
            ["second", "Seconds"]
          ]}
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "convertTimezone") {
    const datetimeColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Datetime column"
          columns={datetimeColumns}
          defaultValue={initialColumnReference("column", datetimeColumns[0]?.id)}
          emptyMessage="No datetime columns are available. Cast a column to Datetime first."
        />
        <TextField
          name="timezone"
          label="Timezone"
          defaultValue={param("timezone", "UTC")}
          required
          maxLength={255}
          description="Enter an IANA timezone such as UTC, Europe/Paris, or America/New_York."
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "formatDatetime") {
    const datetimeColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <>
        <ColumnReferenceSelect
          name="column"
          label="Date or datetime column"
          columns={datetimeColumns}
          defaultValue={initialColumnReference("column", datetimeColumns[0]?.id)}
          emptyMessage="No date or datetime columns are available. Cast a column first."
        />
        <TextField
          name="format"
          label="strftime format"
          defaultValue={param("format", "%Y-%m-%d")}
          required
          maxUtf8Bytes={metadata.backend === "r" ? 8_192 : undefined}
          description={
            metadata.backend === "r" ? "Native R datetime formats can use up to 8,192 UTF-8 bytes." : undefined
          }
        />
        <TextField name="newColumn" label="Output column (blank replaces in place)" defaultValue={param("newColumn")} />
      </>
    );
  }
  if (kind === "groupBy") {
    const groupColumns = compatibleColumns(columns, operationColumnTypes(kind));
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
          defaultValue={initialColumnReferences("keys")}
          preserveSelectionOrder
        />
        <Fieldset legend="Aggregations">
          {aggregationRowIds.map((rowId, index) => (
            <AggregationRow
              key={rowId}
              index={index}
              columns={columns}
              initialAggregation={aggregationsById.get(rowId)}
              canRemove={aggregationRowIds.length > 1}
              canMoveUp={index > 0}
              canMoveDown={index < aggregationRowIds.length - 1}
              onRemove={() => setAggregationRowIds((current) => current.filter((candidate) => candidate !== rowId))}
              onMoveUp={() => setAggregationRowIds((current) => moveItem(current, index, index - 1))}
              onMoveDown={() => setAggregationRowIds((current) => moveItem(current, index, index + 1))}
            />
          ))}
          <button
            type="button"
            className="secondaryButton"
            onClick={() =>
              setAggregationRowIds((current) => [...current, `aggregation-${nextAggregationRowId.current++}`])
            }
          >
            Add aggregation
          </button>
        </Fieldset>
      </>
    );
  }
  if (kind === "byExample") {
    const sourceColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <ByExampleFields
        columns={sourceColumns}
        initial={initialStep?.kind === kind ? initialStep.params : (initialParams as ByExampleParams | undefined)}
        sampleRows={sampleRows}
        onValidityChange={onValidityChange}
      />
    );
  }
  if (kind === "sqlQuery") {
    return (
      <SqlQueryFields
        backend={metadata.backend}
        columns={columns}
        initial={initialStep?.kind === kind ? initialStep.params : undefined}
      />
    );
  }
  if (kind === "customCode") {
    const isNativeR = metadata.backend === "r";
    const languageLabel = isNativeR ? "Engine-native R" : "Engine-native Python";
    return (
      <label className="formField codeField">
        <span>{languageLabel}</span>
        <textarea
          aria-label={languageLabel}
          name="code"
          rows={12}
          required
          defaultValue={param(
            "code",
            isNativeR ? "result <- df" : metadata.backend === "pandas" ? "result = df.copy()" : "result = df"
          )}
          spellCheck={false}
        />
        <small>
          {isNativeR ? "Assign an R data frame" : "Assign an engine-native dataframe or relation"} to{" "}
          <code>result</code>. Custom code runs only in a trusted workspace.
        </small>
      </label>
    );
  }
  if (kind === "lookupColumns") {
    return (
      <LookupColumnsFields columns={columns} initial={initialStep?.kind === kind ? initialStep.params : undefined} />
    );
  }
  if (kind === "appendFile") {
    return (
      <AppendFileFields
        initial={(initialStep?.kind === kind ? initialStep.params : initialParams) as AppendFileParams | undefined}
        onValidityChange={onValidityChange}
      />
    );
  }
  if (kind === "joinTables") {
    return (
      <JoinTablesFields
        columns={columns}
        initial={(initialStep?.kind === kind ? initialStep.params : initialParams) as JoinTablesParams | undefined}
        onValidityChange={onValidityChange}
      />
    );
  }
  return unsupportedOperationKind(kind);
}

function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined;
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

function SliceRowsFields({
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

function CastColumnFields({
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

function unsupportedOperationKind(kind: never): null {
  void kind;
  return null;
}

function CheckboxField({ name, label, defaultChecked }: { name: string; label: string; defaultChecked: boolean }) {
  return (
    <label className="checkboxField">
      <input name={name} type="checkbox" defaultChecked={defaultChecked} />
      <span>{label}</span>
    </label>
  );
}
