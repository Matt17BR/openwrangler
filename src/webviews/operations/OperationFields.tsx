import { useRef, useState } from "react";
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
import { BinColumnFields } from "./BinColumnFields";
import { BulkColumnTransformFields } from "./BulkColumnTransformFields";
import { AppendFileFields } from "./AppendFileFields";
import { ByExampleFields } from "./ByExampleFields";
import type { ByExampleSampleRow } from "./byExampleModel";
import { CastColumnFields, CheckboxField, SliceRowsFields } from "./CastAndSliceFields";
import { ConditionalColumnFields } from "./ConditionalColumnFields";
import { DatetimeFields } from "./DatetimeFields";
import { ExpressionFields } from "./ExpressionFields";
import { FormulaFields } from "./FormulaFields";
import { FillMissingFields } from "./FillMissingFields";
import { JoinTablesFields } from "./JoinTablesFields";
import { LookupColumnsFields } from "./LookupColumnsFields";
import { GroupByFields, PivotLongerFields, PivotWiderFields } from "./ReshapeAndGroupFields";
import { SqlQueryFields } from "./SqlQueryFields";
import { TextTransformFields } from "./TextTransformFields";
import { WindowFunctionFields } from "./WindowFunctionFields";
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
  const nextSortRowId = useRef(Math.max(1, initialSortRules.length));
  const [sortRowIds, setSortRowIds] = useState(() =>
    Array.from({ length: Math.max(1, initialSortRules.length) }, (_, index) => `sort-${index}`)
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
          Expands each list item into its own row, repeating other columns. Empty or null lists keep one row with a
          missing value.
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
          <p className="panelNote">Enter top-level scalar field names to extract. The parent column stays intact.</p>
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
  if (
    kind === "textLength" ||
    kind === "multiLabelBinarize" ||
    kind === "findReplace" ||
    kind === "replaceMatches" ||
    kind === "splitText" ||
    kind === "splitTextColumns" ||
    kind === "combineColumns" ||
    kind === "extractRegexGroup"
  ) {
    return <TextTransformFields kind={kind} backend={metadata.backend} columns={columns} params={params} />;
  }
  if (kind === "stripText") {
    return <BulkColumnTransformFields key={kind} kind={kind} columns={columns} initial={initialTransform(kind)} />;
  }
  if (kind === "sliceRows") {
    return <SliceRowsFields columns={columns} initial={initialStep?.kind === kind ? initialStep.params : undefined} />;
  }
  if (kind === "pivotLonger") {
    return <PivotLongerFields columns={columns} params={params} />;
  }
  if (kind === "pivotWider") {
    return <PivotWiderFields columns={columns} params={params} />;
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
  if (
    kind === "extractDatetimePart" ||
    kind === "truncateDatetime" ||
    kind === "dateDiff" ||
    kind === "dateAdd" ||
    kind === "convertTimezone" ||
    kind === "formatDatetime"
  ) {
    return <DatetimeFields kind={kind} backend={metadata.backend} columns={columns} params={params} />;
  }
  if (kind === "groupBy") {
    return <GroupByFields columns={columns} params={params} />;
  }
  if (kind === "byExample") {
    const sourceColumns = compatibleColumns(columns, operationColumnTypes(kind));
    return (
      <ByExampleFields
        backend={metadata.backend}
        rLibrary={metadata.rLibrary}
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

function unsupportedOperationKind(kind: never): null {
  void kind;
  return null;
}
