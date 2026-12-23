import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  LOOKUP_KEY_TYPES,
  LOOKUP_OUTPUT_TYPES,
  MAX_LOOKUP_KEYS,
  MAX_LOOKUP_OUTPUTS,
  type LookupFileState
} from "../../shared/lookupColumns";
import { portablePivotLongerNameKey, validatePivotLongerOutputName } from "../../shared/pivotLonger";
import type { ColumnSchema, ColumnType, JoinTablesParams, JoinType, LookupFileColumn } from "../../shared/protocol";
import { compatibleColumns } from "./operationFieldCompatibility";
import { ColumnReferenceSelect, Fieldset, moveItem, RowActions } from "./operationFormControls";
import { requestLookupFile, subscribeLookupFileState } from "./lookupFileChannel";

type DescribedLookupFile = Extract<LookupFileState, { status: "described" }>;
type JoinSource = "file" | "variable";

interface KeyRow {
  rowId: string;
  columnId: string;
  rightColumn: string;
}

interface OutputRow {
  rowId: string;
  rightColumn: string;
  newColumn: string;
  suggested: boolean;
}

const JOIN_TYPES: readonly { value: JoinType; label: string }[] = [
  { value: "inner", label: "Inner join" },
  { value: "left", label: "Left join" },
  { value: "right", label: "Right join" },
  { value: "full", label: "Full join" },
  { value: "semi", label: "Semi join" },
  { value: "anti", label: "Anti join" }
];

function isFilteringJoin(joinType: JoinType): boolean {
  return joinType === "semi" || joinType === "anti";
}

export function JoinTablesFields({
  columns,
  initial,
  onValidityChange
}: {
  columns: ColumnSchema[];
  initial?: JoinTablesParams;
  onValidityChange?: (valid: boolean) => void;
}) {
  const keyColumns = compatibleColumns(columns, LOOKUP_KEY_TYPES);
  const [source, setSource] = useState<JoinSource>(initial?.variable !== undefined ? "variable" : "file");
  const [joinType, setJoinType] = useState<JoinType>(initial?.joinType ?? "inner");
  const [described, setDescribed] = useState<DescribedLookupFile>();
  const [pending, setPending] = useState<"choosing" | "reading" | undefined>(
    initial?.file !== undefined ? "reading" : undefined
  );
  const [error, setError] = useState<string>();
  const [variable, setVariable] = useState(initial?.variable ?? "");
  const [keys, setKeys] = useState<KeyRow[]>(() => {
    const savedKeys = initial?.keys;
    if (savedKeys && savedKeys.length > 0) {
      return savedKeys.map((key, index) => ({
        rowId: `join-key-${index}`,
        columnId: key.column.id,
        rightColumn: key.rightColumn
      }));
    }
    if (initial?.variable !== undefined) {
      return [{ rowId: "join-key-0", columnId: keyColumns[0]?.id ?? "", rightColumn: "" }];
    }
    return [];
  });
  const [outputs, setOutputs] = useState<OutputRow[]>(() =>
    (initial?.columns ?? []).map((column, index) => ({
      rowId: `join-output-${index}`,
      rightColumn: column.rightColumn,
      newColumn: column.newColumn,
      suggested: false
    }))
  );
  const requestId = useRef<string | undefined>(undefined);
  const restoreInitial = useRef(initial);
  const initialFile = useRef(initial?.file);
  const nextRowId = useRef(Math.max(initial?.keys?.length ?? 0, initial?.columns?.length ?? 0) + 1);
  const rowId = (prefix: string) => `${prefix}-${nextRowId.current++}`;

  const settle = useEffectEvent((id: string, state: LookupFileState) => {
    if (id !== requestId.current) return;
    requestId.current = undefined;
    setPending(undefined);
    if (state.status === "cancelled") return;
    if (state.status === "failed") {
      setError(state.message);
      return;
    }
    setError(undefined);
    setDescribed(state);
    const saved = restoreInitial.current;
    restoreInitial.current = undefined;
    if (
      saved?.file &&
      saved.file.path === state.file.path &&
      saved.file.format === state.file.format &&
      Array.isArray(saved.keys) &&
      saved.keys.length > 0 &&
      Array.isArray(saved.columns)
    ) {
      setKeys(
        saved.keys.map((key) => ({
          rowId: rowId("join-key"),
          columnId: key.column.id,
          rightColumn: key.rightColumn
        }))
      );
      setOutputs(
        saved.columns.map((column) => ({
          rowId: rowId("join-output"),
          rightColumn: column.rightColumn,
          newColumn: column.newColumn,
          suggested: false
        }))
      );
      return;
    }
    const key = defaultJoinKey(keyColumns, state.columns);
    const nextKeys = key.columnId ? [{ rowId: rowId("join-key"), ...key }] : [];
    setKeys(nextKeys);
    setOutputs(
      defaultJoinOutputs(
        state.columns,
        nextKeys.map((row) => row.rightColumn),
        columns
      ).map((output) => ({
        rowId: rowId("join-output"),
        ...output
      }))
    );
  });

  useEffect(() => {
    const unsubscribe = subscribeLookupFileState(settle);
    const saved = initialFile.current;
    if (saved) requestId.current = requestLookupFile(saved);
    return unsubscribe;
  }, []);

  useEffect(() => {
    let valid =
      joinType === "inner" ||
      joinType === "left" ||
      joinType === "right" ||
      joinType === "full" ||
      isFilteringJoin(joinType);
    valid =
      valid &&
      keys.length >= 1 &&
      keys.every((key) => key.columnId !== "" && key.rightColumn !== "") &&
      new Set(keys.map((key) => key.columnId)).size === keys.length &&
      new Set(keys.map((key) => key.rightColumn)).size === keys.length;
    if (valid && source === "file") {
      const currentDescription = described;
      valid = currentDescription !== undefined && pending === undefined && error === undefined;
      if (valid && currentDescription !== undefined) {
        const rightByName = new Map(currentDescription.columns.map((column) => [column.name, column]));
        valid = keys.every((key) => {
          const left = columns.find((column) => column.id === key.columnId);
          const right = rightByName.get(key.rightColumn);
          return left !== undefined && right !== undefined && right.type === left.type;
        });
      }
    }
    if (valid && !isFilteringJoin(joinType)) {
      valid = outputs.every(
        (output) =>
          output.rightColumn !== "" &&
          output.newColumn !== "" &&
          validJoinOutputName(output.newColumn) &&
          !columns.some(
            (column) => portablePivotLongerNameKey(column.name) === portablePivotLongerNameKey(output.newColumn)
          )
      );
      const names = outputs.map((output) => portablePivotLongerNameKey(output.newColumn));
      const rightNames = outputs.map((output) => output.rightColumn);
      valid = valid && new Set(names).size === names.length && new Set(rightNames).size === rightNames.length;
      if (valid && source === "file" && described !== undefined) {
        const available = new Set(
          described.columns.filter((column) => LOOKUP_OUTPUT_TYPES.has(column.type)).map((column) => column.name)
        );
        valid = rightNames.every((name) => available.has(name));
      }
    }
    if (valid && source === "variable") {
      try {
        validatePivotLongerOutputName(variable, "Live dataframe variable");
      } catch {
        valid = false;
      }
    }
    onValidityChange?.(valid);
  }, [columns, described, error, joinType, keys, onValidityChange, outputs, pending, source, variable]);

  const choose = () => {
    setSource("file");
    setError(undefined);
    setPending("choosing");
    requestId.current = requestLookupFile();
  };

  const rightColumns = described?.columns ?? [];
  const outputColumns = rightColumns.filter((column) => LOOKUP_OUTPUT_TYPES.has(column.type));
  const existingNames = new Set(columns.map((column) => portablePivotLongerNameKey(column.name)));
  const status =
    pending === "choosing"
      ? "Choose a file in the dialog."
      : pending === "reading"
        ? "Reading the join file's columns…"
        : source === "file" && described
          ? `${described.rowCount.toLocaleString()} ${described.rowCount === 1 ? "row" : "rows"} in ${described.file.path}`
          : undefined;

  return (
    <>
      <input type="hidden" name="joinFilePath" value={described?.file.path ?? ""} />
      <input type="hidden" name="joinFileFormat" value={described?.file.format ?? ""} />
      <fieldset className="formFieldset appendSourceChoice">
        <legend>Join with</legend>
        <label className="inlineChoice">
          <input
            type="radio"
            name="joinSource"
            value="file"
            checked={source === "file"}
            onChange={() => setSource("file")}
          />
          <span>File</span>
        </label>
        <label className="inlineChoice">
          <input
            type="radio"
            name="joinSource"
            value="variable"
            checked={source === "variable"}
            onChange={() => {
              setSource("variable");
              setKeys((current) =>
                current.length > 0
                  ? current
                  : [{ rowId: rowId("join-key"), columnId: keyColumns[0]?.id ?? "", rightColumn: "" }]
              );
            }}
          />
          <span>Live dataframe</span>
        </label>
      </fieldset>
      <label className="formField">
        <span>Join type</span>
        <select
          aria-label="Join type"
          name="joinType"
          value={joinType}
          onChange={(event) => setJoinType(event.target.value as JoinType)}
        >
          {JOIN_TYPES.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <small>
          Right and full joins fill each matching key pair into the left key column. Semi and anti joins keep only left
          columns.
        </small>
      </label>
      {source === "file" ? (
        <>
          <div className="formField">
            <span>File to join</span>
            <div className="compoundRow">
              <strong className="lookupFileName" title={described?.file.path}>
                {described ? fileName(described.file.path) : "No file chosen"}
              </strong>
              <button type="button" className="secondaryButton" disabled={pending !== undefined} onClick={choose}>
                {described ? "Choose another file" : "Choose file"}
              </button>
            </div>
            <small role="status" aria-live="polite">
              {status ?? "CSV, TSV, Parquet or JSON Lines. CSV and TSV files need a header row."}
            </small>
          </div>
          {error && (
            <p className="operationFormError" role="alert">
              {error}
            </p>
          )}
        </>
      ) : (
        <label className="formField">
          <span>Live dataframe variable</span>
          <input
            aria-label="Live dataframe variable"
            name="joinVariable"
            value={variable}
            maxLength={1024}
            required
            spellCheck={false}
            placeholder="other_df"
            onChange={(event) => setVariable(event.target.value)}
          />
          <small>
            Name another dataframe in this notebook, R session, or DuckDB session. Generated code still reads the
            variable from the notebook and fails in standalone runnable scripts.
          </small>
        </label>
      )}
      {(source === "variable" || described) && (
        <>
          {source === "variable" && (
            <p className="panelNote">
              Enter the actual column names from the other live dataframe. Null keys never match, and duplicate right
              keys emit one row per match.
            </p>
          )}
          <Fieldset legend="Match keys">
            {keys.map((key, index) => {
              const columnType = keyColumns.find((column) => column.id === key.columnId)?.type;
              const candidates = rightColumns.filter((column) => column.type === columnType);
              return (
                <div className="compoundRow operationInputRow" key={key.rowId}>
                  <ColumnReferenceSelect
                    name="joinKeyColumn"
                    label={`Key ${index + 1}`}
                    columns={keyColumns}
                    value={key.columnId}
                    onChange={(columnId) => {
                      const nextType = keyColumns.find((column) => column.id === columnId)?.type;
                      setKeys((current) =>
                        current.map((row) =>
                          row.rowId === key.rowId
                            ? {
                                ...row,
                                columnId,
                                rightColumn:
                                  source === "file"
                                    ? matchingRightKey(columnId, nextType, row, keyColumns, rightColumns)
                                    : row.rightColumn
                              }
                            : row
                        )
                      );
                    }}
                    emptyMessage="No text, integer, Boolean or date column is available to match on."
                  />
                  {source === "file" ? (
                    <JoinColumnSelect
                      name="joinKeyRightColumn"
                      label={`Right key ${index + 1}`}
                      columns={candidates}
                      value={key.rightColumn}
                      emptyMessage={
                        columnType
                          ? `The join file has no ${typeLabel(columnType)} column.`
                          : "Choose a key column first."
                      }
                      onChange={(rightColumn) =>
                        setKeys((current) =>
                          current.map((row) => (row.rowId === key.rowId ? { ...row, rightColumn } : row))
                        )
                      }
                    />
                  ) : (
                    <label className="formField">
                      <span>Right key {index + 1}</span>
                      <input
                        aria-label={`Right key ${index + 1}`}
                        name="joinKeyRightColumn"
                        value={key.rightColumn}
                        maxLength={1024}
                        required
                        spellCheck={false}
                        onChange={(event) => {
                          const rightColumn = event.target.value;
                          setKeys((current) =>
                            current.map((row) => (row.rowId === key.rowId ? { ...row, rightColumn } : row))
                          );
                        }}
                      />
                    </label>
                  )}
                  <RowActions
                    label={`key ${index + 1}`}
                    canRemove={keys.length > 1}
                    canMoveUp={index > 0}
                    canMoveDown={index < keys.length - 1}
                    onRemove={() => setKeys((current) => current.filter((row) => row.rowId !== key.rowId))}
                    onMoveUp={() => setKeys((current) => moveItem(current, index, index - 1))}
                    onMoveDown={() => setKeys((current) => moveItem(current, index, index + 1))}
                  />
                </div>
              );
            })}
            <button
              type="button"
              className="secondaryButton"
              disabled={keys.length >= MAX_LOOKUP_KEYS || keyColumns.length === 0}
              onClick={() => {
                const used = new Set(keys.map((key) => key.columnId));
                const column = keyColumns.find((candidate) => !used.has(candidate.id)) ?? keyColumns[0];
                setKeys((current) => [
                  ...current,
                  {
                    rowId: rowId("join-key"),
                    columnId: column?.id ?? "",
                    rightColumn:
                      column && source === "file"
                        ? matchingRightKey(column.id, column.type, undefined, keyColumns, rightColumns)
                        : ""
                  }
                ]);
              }}
            >
              Add key
            </button>
          </Fieldset>
          {!isFilteringJoin(joinType) && (
            <Fieldset legend="Columns to add">
              {outputs.map((output, index) => (
                <div className="compoundRow operationInputRow" key={output.rowId}>
                  {source === "file" ? (
                    <JoinColumnSelect
                      name="joinOutputColumn"
                      label={`Right column ${index + 1}`}
                      columns={outputColumns}
                      value={output.rightColumn}
                      emptyMessage="The join file has no column that can be added."
                      onChange={(rightColumn) =>
                        setOutputs((current) =>
                          current.map((row) =>
                            row.rowId === output.rowId
                              ? {
                                  ...row,
                                  rightColumn,
                                  ...(row.suggested
                                    ? { newColumn: suggestedName(rightColumn, existingNames, current, row.rowId) }
                                    : {})
                                }
                              : row
                          )
                        )
                      }
                    />
                  ) : (
                    <label className="formField">
                      <span>Right column {index + 1}</span>
                      <input
                        aria-label={`Right column ${index + 1}`}
                        name="joinOutputColumn"
                        value={output.rightColumn}
                        maxLength={1024}
                        required
                        spellCheck={false}
                        onChange={(event) => {
                          const rightColumn = event.target.value;
                          setOutputs((current) =>
                            current.map((row) =>
                              row.rowId === output.rowId
                                ? {
                                    ...row,
                                    rightColumn,
                                    ...(row.suggested
                                      ? { newColumn: suggestedName(rightColumn, existingNames, current, row.rowId) }
                                      : {})
                                  }
                                : row
                            )
                          );
                        }}
                      />
                    </label>
                  )}
                  <label className="formField">
                    <span>New column {index + 1}</span>
                    <input
                      aria-label={`New column ${index + 1}`}
                      name="joinOutputName"
                      value={output.newColumn}
                      maxLength={1024}
                      required
                      onChange={(event) => {
                        const newColumn = event.target.value;
                        setOutputs((current) =>
                          current.map((row) =>
                            row.rowId === output.rowId ? { ...row, newColumn, suggested: false } : row
                          )
                        );
                      }}
                    />
                  </label>
                  <RowActions
                    label={`added column ${index + 1}`}
                    canRemove={outputs.length > 0}
                    canMoveUp={index > 0}
                    canMoveDown={index < outputs.length - 1}
                    onRemove={() => setOutputs((current) => current.filter((row) => row.rowId !== output.rowId))}
                    onMoveUp={() => setOutputs((current) => moveItem(current, index, index - 1))}
                    onMoveDown={() => setOutputs((current) => moveItem(current, index, index + 1))}
                  />
                </div>
              ))}
              <button
                type="button"
                className="secondaryButton"
                disabled={outputs.length >= MAX_LOOKUP_OUTPUTS || (source === "file" && outputColumns.length === 0)}
                onClick={() => {
                  const used = new Set(outputs.map((output) => output.rightColumn));
                  const column =
                    source === "file"
                      ? (outputColumns.find((candidate) => !used.has(candidate.name)) ?? outputColumns[0])
                      : undefined;
                  setOutputs((current) => [
                    ...current,
                    {
                      rowId: rowId("join-output"),
                      rightColumn: column?.name ?? "",
                      newColumn: column ? suggestedName(column.name, existingNames, current, undefined) : "",
                      suggested: true
                    }
                  ]);
                }}
              >
                Add column
              </button>
            </Fieldset>
          )}
        </>
      )}
    </>
  );
}

function JoinColumnSelect({
  name,
  label,
  columns,
  value,
  emptyMessage,
  onChange
}: {
  name: string;
  label: string;
  columns: LookupFileColumn[];
  value: string;
  emptyMessage: string;
  onChange(value: string): void;
}) {
  const available = columns.some((column) => column.name === value);
  return (
    <label className="formField">
      <span>{label}</span>
      <select
        aria-label={label}
        name={name}
        value={available ? value : ""}
        required
        disabled={columns.length === 0}
        onChange={(event) => onChange(event.target.value)}
      >
        {!available && (
          <option value="">
            {columns.length === 0
              ? "No compatible columns"
              : value
                ? "Saved column is not in this file"
                : "Choose a column"}
          </option>
        )}
        {columns.map((column) => (
          <option key={column.name} value={column.name}>
            {column.name} ({column.rawType})
          </option>
        ))}
      </select>
      {columns.length === 0 && <small className="operationCompatibilityNote">{emptyMessage}</small>}
    </label>
  );
}

function defaultJoinKey(keyColumns: ColumnSchema[], rightColumns: LookupFileColumn[]): Omit<KeyRow, "rowId"> {
  for (const column of keyColumns) {
    const folded = portablePivotLongerNameKey(column.name);
    const match = rightColumns.find(
      (candidate) => candidate.type === column.type && portablePivotLongerNameKey(candidate.name) === folded
    );
    if (match) return { columnId: column.id, rightColumn: match.name };
  }
  for (const column of keyColumns) {
    const match = rightColumns.find((candidate) => candidate.type === column.type);
    if (match) return { columnId: column.id, rightColumn: match.name };
  }
  return { columnId: keyColumns[0]?.id ?? "", rightColumn: rightColumns[0]?.name ?? "" };
}

function defaultJoinOutputs(
  rightColumns: LookupFileColumn[],
  rightKeys: readonly string[],
  columns: ColumnSchema[]
): Omit<OutputRow, "rowId">[] {
  const existing = new Set(columns.map((column) => portablePivotLongerNameKey(column.name)));
  const copyable = rightColumns.filter((column) => LOOKUP_OUTPUT_TYPES.has(column.type));
  const keySet = new Set(rightKeys);
  const values = copyable.filter((column) => !keySet.has(column.name));
  return (values.length > 0 ? values : copyable).slice(0, MAX_LOOKUP_OUTPUTS).map((column) => {
    const newColumn = suggestedName(column.name, existing, [], undefined);
    existing.add(portablePivotLongerNameKey(newColumn));
    return { rightColumn: column.name, newColumn, suggested: true };
  });
}

function matchingRightKey(
  columnId: string,
  columnType: ColumnType | undefined,
  row: KeyRow | undefined,
  keyColumns: ColumnSchema[],
  rightColumns: LookupFileColumn[]
): string {
  const candidates = rightColumns.filter((column) => column.type === columnType);
  if (row && candidates.some((column) => column.name === row.rightColumn)) return row.rightColumn;
  const name = keyColumns.find((column) => column.id === columnId)?.name;
  const folded = name === undefined ? undefined : portablePivotLongerNameKey(name);
  return (
    candidates.find((column) => portablePivotLongerNameKey(column.name) === folded)?.name ?? candidates[0]?.name ?? ""
  );
}

function suggestedName(
  rightColumn: string,
  existing: ReadonlySet<string>,
  outputs: readonly OutputRow[],
  skipRowId: string | undefined
): string {
  const taken = new Set(existing);
  for (const output of outputs) {
    if (output.rowId !== skipRowId && output.newColumn) taken.add(portablePivotLongerNameKey(output.newColumn));
  }
  const base = rightColumn || "right_value";
  if (!taken.has(portablePivotLongerNameKey(base))) return base;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = suffix === 1 ? `${base}_lookup` : `${base}_lookup_${suffix}`;
    if (!taken.has(portablePivotLongerNameKey(candidate))) return candidate;
  }
}

function validJoinOutputName(name: string): boolean {
  try {
    validatePivotLongerOutputName(name, "Join output name");
    return !name.toLowerCase().startsWith("__open_wrangler_internal_row_id_");
  } catch {
    return false;
  }
}

function typeLabel(type: ColumnType): string {
  return type === "string" ? "text" : type === "boolean" ? "Boolean" : type;
}

function fileName(path: string): string {
  return path.split(/[\\/]/u).pop() || path;
}
