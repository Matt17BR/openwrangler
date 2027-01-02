import { useId, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { ColumnSchema, LookupFileColumn } from "../../shared/protocol";
import { exceedsCodePointLimit, utf8ByteLength } from "../../shared/utf8";
import { columnOptionLabels } from "../columnOptionLabels";

export function Fieldset({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="formFieldset" tabIndex={-1}>
      <legend>{legend}</legend>
      {children}
    </fieldset>
  );
}

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return [...items];
  const result = [...items];
  const [item] = result.splice(from, 1);
  result.splice(to, 0, item);
  return result;
}

function focusRowGroup(button: HTMLButtonElement): void {
  if (document.activeElement === button && document.hasFocus()) {
    button.closest("fieldset")?.focus();
  }
}

export function RowActions({
  label,
  canRemove,
  canMoveUp,
  canMoveDown,
  onRemove,
  onMoveUp,
  onMoveDown
}: {
  label: string;
  canRemove: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onRemove(): void;
  onMoveUp(): void;
  onMoveDown(): void;
}) {
  return (
    <div className="operationRowActions" role="group" aria-label={`Actions for ${label}`}>
      <button
        type="button"
        className="iconButton codicon codicon-arrow-up"
        aria-label={`Move ${label} up`}
        title="Move up"
        disabled={!canMoveUp}
        onClick={(event) => {
          focusRowGroup(event.currentTarget);
          onMoveUp();
        }}
      />
      <button
        type="button"
        className="iconButton codicon codicon-arrow-down"
        aria-label={`Move ${label} down`}
        title="Move down"
        disabled={!canMoveDown}
        onClick={(event) => {
          focusRowGroup(event.currentTarget);
          onMoveDown();
        }}
      />
      <button
        type="button"
        className="operationRemoveButton"
        aria-label={`Remove ${label}`}
        disabled={!canRemove}
        title={canRemove ? `Remove ${label}` : "At least one row is required"}
        onClick={(event) => {
          focusRowGroup(event.currentTarget);
          onRemove();
        }}
      >
        <span className="codicon codicon-trash" aria-hidden="true" />
        <span>Remove</span>
      </button>
    </div>
  );
}

export function ColumnReferenceSelect({
  name,
  label,
  columns,
  defaultValue,
  value,
  onChange,
  emptyMessage,
  allowEmpty = false,
  emptyOptionLabel = "None"
}: {
  name: string;
  label: string;
  columns: ColumnSchema[];
  defaultValue?: string;
  value?: string;
  onChange?(value: string): void;
  emptyMessage?: string;
  allowEmpty?: boolean;
  emptyOptionLabel?: string;
}) {
  const defaultAvailable = defaultValue !== undefined && columns.some((column) => column.id === defaultValue);
  const fallbackValue = allowEmpty
    ? defaultValue && defaultAvailable
      ? defaultValue
      : undefined
    : defaultValue && defaultAvailable
      ? defaultValue
      : columns[0]?.id;
  const controlled = value !== undefined;
  const [internalValue, setInternalValue] = useState(fallbackValue);
  if (!controlled && internalValue === undefined && fallbackValue !== undefined) {
    setInternalValue(fallbackValue);
  }
  const selectedValue = value ?? internalValue ?? "";
  const available = selectedValue === "" && allowEmpty ? true : columns.some((column) => column.id === selectedValue);
  const optionLabels = useMemo(() => columnOptionLabels(columns), [columns]);
  return (
    <label className="formField">
      <span>{label}</span>
      <select
        aria-label={label}
        name={name}
        value={available ? selectedValue : ""}
        required={!allowEmpty}
        disabled={columns.length === 0}
        onChange={(event) => {
          if (!controlled) setInternalValue(event.target.value);
          onChange?.(event.target.value);
        }}
      >
        {allowEmpty && selectedValue === "" && <option value="">{emptyOptionLabel}</option>}
        {!available && (
          <option value="">
            {columns.length === 0
              ? "No compatible columns"
              : selectedValue
                ? "Selected column is no longer available"
                : "Choose a column"}
          </option>
        )}
        {allowEmpty && !available && selectedValue !== "" && <option value="">{emptyOptionLabel}</option>}
        {columns.map((column) => (
          <option key={column.id} value={column.id}>
            {optionLabels.get(column.id)}
          </option>
        ))}
      </select>
      {columns.length === 0 && <small className="operationCompatibilityNote">{emptyMessage}</small>}
    </label>
  );
}

export function ColumnReferencesSelect({
  name,
  label,
  columns,
  defaultValue,
  required = true,
  preserveSelectionOrder = false,
  searchLabel,
  value,
  onChange
}: {
  name: string;
  label: string;
  columns: ColumnSchema[];
  defaultValue: string[];
  required?: boolean;
  preserveSelectionOrder?: boolean;
  searchLabel?: string;
  value?: string[];
  onChange?(value: string[]): void;
}) {
  const selectId = useId();
  const helpId = `${selectId}-help`;
  const orderId = `${selectId}-order`;
  const selectionId = `${selectId}-selection`;
  const validColumnIds = new Set(columns.map((column) => column.id));
  const optionLabels = useMemo(() => columnOptionLabels(columns), [columns]);
  const [searchQuery, setSearchQuery] = useState("");
  const [internalSelectedIds, setInternalSelectedIds] = useState(defaultValue);
  const selectedIds = value ?? internalSelectedIds;
  const unavailableSelectedIds = selectedIds.filter((id) => !validColumnIds.has(id));
  const updateSelectedIds = (next: string[]) => {
    if (onChange) onChange(next);
    else setInternalSelectedIds(next);
  };
  const selectedLabels = selectedIds.filter((id) => validColumnIds.has(id)).map((id) => optionLabels.get(id) ?? id);
  const selectedSummary =
    selectedLabels.length <= 5
      ? selectedLabels.join(", ")
      : `${selectedLabels.slice(0, 5).join(", ")}, and ${selectedLabels.length - 5} more`;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleColumns =
    normalizedQuery === ""
      ? columns
      : columns.filter((column) =>
          (optionLabels.get(column.id) ?? column.name).toLowerCase().includes(normalizedQuery)
        );
  return (
    <fieldset
      className="columnSelectionField"
      tabIndex={-1}
      aria-describedby={
        selectedLabels.length === 0
          ? helpId
          : preserveSelectionOrder
            ? `${helpId} ${orderId}`
            : searchLabel
              ? `${helpId} ${selectionId}`
              : helpId
      }
    >
      <legend>{label}</legend>
      {selectedIds.map((id) => (
        <input key={id} type="hidden" name={name} value={id} />
      ))}
      {searchLabel && (columns.length > 1 || searchQuery !== "") && (
        <label className="formField columnSelectionSearch">
          <span>{searchLabel}</span>
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            aria-controls={selectId}
            placeholder="Type a column name"
            autoComplete="off"
          />
        </label>
      )}
      <div className="columnChecklist" id={selectId}>
        {visibleColumns.map((column) => (
          <label className="columnChecklistItem" key={column.id}>
            <input
              type="checkbox"
              value={column.id}
              checked={selectedIds.includes(column.id)}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                const next = (() => {
                  const current = selectedIds;
                  if (!checked) return current.filter((id) => id !== column.id);
                  if (current.includes(column.id)) return current;
                  if (preserveSelectionOrder) return [...current, column.id];
                  const selected = new Set([...current, column.id]);
                  return [
                    ...columns.filter((candidate) => selected.has(candidate.id)).map((candidate) => candidate.id),
                    ...unavailableSelectedIds
                  ];
                })();
                updateSelectedIds(next);
              }}
            />
            <span>{optionLabels.get(column.id)}</span>
          </label>
        ))}
        {columns.length === 0 && <span className="mutedText">No compatible columns are available.</span>}
        {columns.length > 0 && visibleColumns.length === 0 && <span className="mutedText">No matching columns.</span>}
      </div>
      {unavailableSelectedIds.length > 0 && (
        <div>
          <p className="operationCompatibilityNote" role="status">
            Some selected columns are no longer available.
            {!required && selectedLabels.length === 0 && " Clearing them will use all columns."}
          </p>
          <button
            type="button"
            onClick={(event) => {
              focusRowGroup(event.currentTarget);
              updateSelectedIds(selectedIds.filter((id) => validColumnIds.has(id)));
            }}
          >
            Clear unavailable selections
          </button>
        </div>
      )}
      <small id={helpId}>
        {required ? "Select at least one column. " : ""}
        {preserveSelectionOrder
          ? "Check columns in the order you want to use them. Uncheck any column to remove it."
          : "Check each column you want to include. No keyboard modifier is required."}
      </small>
      {preserveSelectionOrder && selectedLabels.length > 0 && (
        <small id={orderId} aria-live="polite">
          Selected order: {selectedLabels.join(" → ")}
        </small>
      )}
      {!preserveSelectionOrder && searchLabel && selectedLabels.length > 0 && (
        <small id={selectionId} aria-live="polite">
          Selected ({selectedLabels.length}): {selectedSummary}
        </small>
      )}
    </fieldset>
  );
}

export function SelectField({
  name,
  label,
  defaultValue,
  options,
  value,
  onChange
}: {
  name: string;
  label: string;
  defaultValue: string;
  options: (readonly [string, string])[];
  value?: string;
  onChange?(value: string): void;
}) {
  const controlled = value !== undefined;
  const [internalValue, setInternalValue] = useState(defaultValue);
  const selectedValue = value ?? internalValue;
  return (
    <label className="formField">
      <span>{label}</span>
      <select
        aria-label={label}
        name={name}
        value={selectedValue}
        onChange={(event) => {
          if (!controlled) setInternalValue(event.target.value);
          onChange?.(event.target.value);
        }}
      >
        {options.map(([optionValue, title]) => (
          <option key={optionValue} value={optionValue}>
            {title}
          </option>
        ))}
      </select>
    </label>
  );
}

export function TextField({
  name,
  label,
  defaultValue,
  value,
  onChange,
  required = false,
  disabled = false,
  type = "text",
  min,
  max,
  step,
  inputMode,
  maxLength,
  maxCodePoints,
  maxUtf8Bytes,
  description,
  normalizeOnBlur
}: {
  name: string;
  label: string;
  defaultValue: string;
  value?: string;
  onChange?(value: string): void;
  required?: boolean;
  disabled?: boolean;
  type?: string;
  min?: number;
  max?: number;
  step?: number | "any";
  inputMode?: "numeric" | "decimal";
  maxLength?: number;
  maxCodePoints?: number;
  maxUtf8Bytes?: number;
  description?: ReactNode;
  normalizeOnBlur?: (value: string) => string;
}) {
  const helpId = useId();
  const validateTextBounds = (input: HTMLInputElement) => {
    input.setCustomValidity(
      maxCodePoints !== undefined && exceedsCodePointLimit(input.value, maxCodePoints)
        ? `Use at most ${maxCodePoints.toLocaleString()} characters.`
        : maxUtf8Bytes !== undefined && utf8ByteLength(input.value) > maxUtf8Bytes
          ? `Use at most ${maxUtf8Bytes.toLocaleString()} bytes.`
          : ""
    );
  };
  return (
    <label className="formField">
      <span>{label}</span>
      <input
        aria-label={label}
        name={name}
        type={type}
        min={min}
        max={max}
        step={step}
        inputMode={inputMode}
        maxLength={maxLength}
        {...(value === undefined ? { defaultValue } : { value })}
        required={required}
        disabled={disabled}
        aria-describedby={
          maxCodePoints === undefined && maxUtf8Bytes === undefined && description === undefined ? undefined : helpId
        }
        onChange={onChange === undefined ? undefined : (event) => onChange(event.currentTarget.value)}
        onInput={(event) => validateTextBounds(event.currentTarget)}
        onBlur={
          normalizeOnBlur || maxCodePoints !== undefined || maxUtf8Bytes !== undefined
            ? (event) => {
                if (normalizeOnBlur) {
                  const normalized = normalizeOnBlur(event.currentTarget.value);
                  event.currentTarget.value = normalized;
                  if (value !== undefined && normalized !== value) onChange?.(normalized);
                }
                validateTextBounds(event.currentTarget);
              }
            : undefined
        }
      />
      {(description !== undefined || maxCodePoints !== undefined || maxUtf8Bytes !== undefined) && (
        <small id={helpId}>
          {description ??
            (maxCodePoints === undefined
              ? `Use up to ${maxUtf8Bytes?.toLocaleString()} bytes.`
              : `Use at most ${maxCodePoints.toLocaleString()} characters${
                  maxUtf8Bytes === undefined ? "." : ` (${maxUtf8Bytes.toLocaleString()} bytes).`
                }`)}
        </small>
      )}
    </label>
  );
}

export function ExternalColumnSelect({
  name,
  label,
  columns,
  value,
  emptyMessage,
  onChange
}: {
  name: string;
  label: string;
  columns: readonly LookupFileColumn[];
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

const sortDirectionOptions: (readonly [string, string])[] = [
  ["asc", "Ascending"],
  ["desc", "Descending"]
];

const sortNullsOptions: (readonly [string, string])[] = [
  ["last", "Last"],
  ["first", "First"]
];

export function SortRuleRow({
  columns,
  columnName,
  columnLabel,
  defaultColumn,
  columnValue,
  onColumnChange,
  directionName,
  directionLabel,
  directionAriaLabel,
  defaultDirection = "asc",
  directionValue,
  onDirectionChange,
  nullsName,
  nullsLabel,
  nullsAriaLabel,
  defaultNulls = "last",
  nullsValue,
  onNullsChange,
  actionLabel,
  canRemove,
  canMoveUp,
  canMoveDown,
  onRemove,
  onMoveUp,
  onMoveDown
}: {
  columns: ColumnSchema[];
  columnName: string;
  columnLabel: string;
  defaultColumn?: string;
  columnValue?: string;
  onColumnChange?(value: string): void;
  directionName: string;
  directionLabel: string;
  directionAriaLabel?: string;
  defaultDirection?: string;
  directionValue?: string;
  onDirectionChange?(value: string): void;
  nullsName: string;
  nullsLabel: string;
  nullsAriaLabel?: string;
  defaultNulls?: string;
  nullsValue?: string;
  onNullsChange?(value: string): void;
  actionLabel: string;
  canRemove: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onRemove(): void;
  onMoveUp(): void;
  onMoveDown(): void;
}) {
  return (
    <div className="compoundRow operationInputRow">
      <ColumnReferenceSelect
        name={columnName}
        label={columnLabel}
        columns={columns}
        defaultValue={defaultColumn}
        value={columnValue}
        onChange={onColumnChange}
      />
      <label className="formField">
        <span>{directionLabel}</span>
        <select
          name={directionName}
          aria-label={directionAriaLabel ?? directionLabel}
          {...(directionValue !== undefined
            ? {
                value: directionValue,
                onChange: (event) => onDirectionChange?.(event.target.value)
              }
            : { defaultValue: defaultDirection })}
        >
          {sortDirectionOptions.map(([optionValue, optionLabel]) => (
            <option key={optionValue} value={optionValue}>
              {optionLabel}
            </option>
          ))}
        </select>
      </label>
      <label className="formField">
        <span>{nullsLabel}</span>
        <select
          name={nullsName}
          aria-label={nullsAriaLabel ?? nullsLabel}
          {...(nullsValue !== undefined
            ? {
                value: nullsValue,
                onChange: (event) => onNullsChange?.(event.target.value)
              }
            : { defaultValue: defaultNulls })}
        >
          {sortNullsOptions.map(([optionValue, optionLabel]) => (
            <option key={optionValue} value={optionValue}>
              {optionLabel}
            </option>
          ))}
        </select>
      </label>
      <RowActions
        label={actionLabel}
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
