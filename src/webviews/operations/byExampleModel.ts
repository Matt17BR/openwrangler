import type { CellValue, ColumnSchema, ColumnType, GridPage, JsonScalar } from "../../shared/protocol";

export type ByExampleCellMode = "text" | "number" | "boolean";
export type ByExampleOutputType = ByExampleCellMode;

export const MAX_BY_EXAMPLE_SAMPLE_ROWS = 50;

export interface ByExampleSampleRow {
  id: string;
  rowNumber: number;
  rowLabel?: string;
  values: ReadonlyMap<string, JsonScalar>;
}

export interface ByExampleCellState {
  text: string;
  isNull: boolean;
  originalValue?: JsonScalar;
}

export interface ByExampleRowState {
  id: string;
  inputs: ByExampleCellState[];
  output: ByExampleCellState;
}

export interface ByExampleParsedExample {
  inputs: JsonScalar[];
  output: JsonScalar;
}

export interface ByExampleValidation {
  examples: ByExampleParsedExample[];
  serialized: string;
  errors: string[];
  cellErrors: ReadonlyMap<string, string>;
}

export function byExampleInputMode(type: ColumnType): ByExampleCellMode {
  if (type === "integer" || type === "float" || type === "decimal") return "number";
  if (type === "boolean") return "boolean";
  return "text";
}

export function defaultByExampleExamples(sourceColumns: readonly ColumnSchema[]): ByExampleParsedExample[] {
  const mode = sourceColumns[0] ? byExampleInputMode(sourceColumns[0].type) : "text";
  if (mode === "number") {
    return [
      { inputs: [1], output: "" },
      { inputs: [2], output: "" }
    ];
  }
  if (mode === "boolean") {
    return [
      { inputs: [true], output: "" },
      { inputs: [false], output: "" }
    ];
  }
  return [
    { inputs: ["DACH-DE-00482"], output: "DE" },
    { inputs: ["NORDICS-SE-01940"], output: "SE" }
  ];
}

export function byExampleExamplesFromSamples(
  sourceColumns: readonly ColumnSchema[],
  sampleRows: readonly ByExampleSampleRow[]
): ByExampleParsedExample[] | undefined {
  if (sourceColumns.length === 0 || sampleRows.length === 0) return undefined;
  const selected = [sampleRows[0], sampleRows[1] ?? sampleRows[0]];
  return selected.map((sample) => ({
    inputs: sourceColumns.map((column) => sample.values.get(column.id) ?? null),
    output: ""
  }));
}

export function inferByExampleOutputType(examples: readonly { output: JsonScalar }[]): ByExampleOutputType {
  const values = examples.map((example) => example.output).filter((value) => value !== null);
  if (values.length > 0 && values.every((value) => typeof value === "boolean")) return "boolean";
  if (values.length > 0 && values.every((value) => typeof value === "number")) return "number";
  return "text";
}

export function defaultByExampleCell(mode: ByExampleCellMode): ByExampleCellState {
  return { text: mode === "boolean" ? "true" : "", isNull: false };
}

function parseNumberText(text: string, columnType: ColumnType | undefined): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { error: "Enter a number or mark it null." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { error: "Enter a valid JSON number." };
  }
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return { error: "Enter a finite number." };
  if (Object.is(parsed, -0)) return { error: "Negative zero is not supported." };
  if (Number.isInteger(parsed) && !Number.isSafeInteger(parsed)) {
    return { error: "Use an integer within JavaScript's safe range." };
  }
  if (columnType === "integer" && !Number.isInteger(parsed)) return { error: "Enter a whole number." };
  return { value: parsed };
}

function isPortableScalar(value: unknown): value is JsonScalar {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    !Object.is(value, -0) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  );
}

function parseCell(
  cell: ByExampleCellState,
  mode: ByExampleCellMode,
  columnType?: ColumnType
): { value?: JsonScalar; error?: string } {
  if (cell.isNull) return { value: null };
  if (cell.originalValue !== undefined && isPortableScalar(cell.originalValue)) {
    return { value: cell.originalValue };
  }
  if (mode === "text") return { value: cell.text };
  if (mode === "number") return parseNumberText(cell.text, columnType);
  if (cell.text === "true") return { value: true };
  if (cell.text === "false") return { value: false };
  return { error: "Choose true or false, or mark it null." };
}

function cellFromScalar(value: JsonScalar, mode: ByExampleCellMode, columnType?: ColumnType): ByExampleCellState {
  if (value === null) return { text: mode === "boolean" ? "true" : "", isNull: true };
  const text = typeof value === "string" ? value : String(value);
  if (!isPortableScalar(value)) return { text, isNull: false };
  const parsed = parseCell({ text, isNull: false }, mode, columnType);
  if (parsed.error === undefined && typeof parsed.value === typeof value && Object.is(parsed.value, value)) {
    return { text, isNull: false };
  }
  return { text, isNull: false, originalValue: value };
}

function displayScalar(cell: CellValue): JsonScalar {
  const value = cell.raw ?? cell.display;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && isPortableScalar(value)) return value;
  return cell.display;
}

export function byExampleScalarFromCell(cell: CellValue): JsonScalar {
  if (cell.isNull || cell.isNaN || cell.kind === "null" || cell.kind === "nan") return null;
  if (cell.kind === "boolean") {
    if (typeof cell.raw === "boolean") return cell.raw;
    if (cell.display === "true") return true;
    if (cell.display === "false") return false;
    return cell.display;
  }
  if (cell.kind === "integer" || cell.kind === "number") {
    if (typeof cell.raw === "number" && isPortableScalar(cell.raw)) return cell.raw;
    return displayScalar(cell);
  }
  return displayScalar(cell);
}

export function createByExampleSampleRows(
  page: Pick<GridPage, "columnIds" | "rows">,
  limit = MAX_BY_EXAMPLE_SAMPLE_ROWS
): ByExampleSampleRow[] {
  const rowLimit = Math.max(0, Math.min(Math.floor(limit), page.rows.length));
  return page.rows.slice(0, rowLimit).map((row) => {
    const values = new Map<string, JsonScalar>();
    for (const [index, columnId] of page.columnIds.entries()) {
      const cell = row.values[index];
      if (cell !== undefined) values.set(columnId, byExampleScalarFromCell(cell));
    }
    return {
      id: row.id,
      rowNumber: row.rowNumber,
      ...(row.rowLabel === undefined ? {} : { rowLabel: row.rowLabel }),
      values
    };
  });
}

function sampleCellFromScalar(value: JsonScalar, mode: ByExampleCellMode): ByExampleCellState {
  if (value === null) return { text: mode === "boolean" ? "true" : "", isNull: true };
  return { text: typeof value === "string" ? value : String(value), isNull: false };
}

export function applyByExampleSampleRow(
  row: ByExampleRowState,
  sourceColumns: readonly ColumnSchema[],
  values: ReadonlyMap<string, JsonScalar>
): ByExampleRowState {
  return {
    ...row,
    inputs: sourceColumns.map((column) =>
      sampleCellFromScalar(values.get(column.id) ?? null, byExampleInputMode(column.type))
    )
  };
}

export function createByExampleRowState(
  id: string,
  sourceColumns: readonly ColumnSchema[],
  inputValues: readonly JsonScalar[],
  outputValue: JsonScalar,
  outputType: ByExampleOutputType
): ByExampleRowState {
  return {
    id,
    inputs: sourceColumns.map((column, index) =>
      cellFromScalar(inputValues[index] ?? null, byExampleInputMode(column.type), column.type)
    ),
    output: cellFromScalar(outputValue, outputType)
  };
}

export function createEmptyByExampleRowState(
  id: string,
  sourceColumns: readonly ColumnSchema[],
  outputType: ByExampleOutputType
): ByExampleRowState {
  return {
    id,
    inputs: sourceColumns.map((column) => defaultByExampleCell(byExampleInputMode(column.type))),
    output: defaultByExampleCell(outputType)
  };
}

export function remapByExampleRowInputs(
  row: ByExampleRowState,
  previousColumns: readonly ColumnSchema[],
  nextColumns: readonly ColumnSchema[]
): ByExampleRowState {
  return {
    ...row,
    inputs: nextColumns.map((column) => {
      const previousIndex = previousColumns.findIndex((candidate) => candidate.id === column.id);
      return previousIndex >= 0
        ? (row.inputs[previousIndex] ?? defaultByExampleCell(byExampleInputMode(column.type)))
        : defaultByExampleCell(byExampleInputMode(column.type));
    })
  };
}

export function convertByExampleOutputCell(cell: ByExampleCellState, mode: ByExampleOutputType): ByExampleCellState {
  if (cell.isNull) return { text: mode === "boolean" ? "true" : "", isNull: true };
  if (mode === "boolean") {
    return { text: cell.text.trim().toLowerCase() === "false" ? "false" : "true", isNull: false };
  }
  return { text: cell.text, isNull: false };
}

export function byExampleCellErrorKey(rowId: string, columnId: string | undefined): string {
  return columnId === undefined ? `${rowId}:output` : `${rowId}:input:${columnId}`;
}

function byExampleCellScalar(cell: ByExampleCellState, mode: ByExampleCellMode, columnType?: ColumnType): JsonScalar {
  if (cell.isNull) return null;
  if (cell.originalValue !== undefined && isPortableScalar(cell.originalValue)) return cell.originalValue;
  const parsed = parseCell(cell, mode, columnType);
  if (parsed.error === undefined && parsed.value !== undefined) return parsed.value;
  return cell.text;
}

export function serializeByExampleRows(
  rows: readonly ByExampleRowState[],
  sourceColumns: readonly ColumnSchema[],
  outputType: ByExampleOutputType
): string {
  const examples = rows.map((row) => ({
    inputs: sourceColumns.map((column, index) =>
      byExampleCellScalar(
        row.inputs[index] ?? defaultByExampleCell(byExampleInputMode(column.type)),
        byExampleInputMode(column.type),
        column.type
      )
    ),
    output: byExampleCellScalar(row.output, outputType)
  }));
  return JSON.stringify(examples, null, 2);
}

export interface ByExampleRowsJsonParseResult {
  examples?: ByExampleParsedExample[];
  error?: string;
}

function isByExampleJsonScalar(value: unknown): value is JsonScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && isPortableScalar(value))
  );
}

export function parseByExampleRowsJson(
  text: string,
  sourceColumns: readonly ColumnSchema[]
): ByExampleRowsJsonParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "Examples JSON must be valid JSON." };
  }
  if (!Array.isArray(parsed)) return { error: "Examples JSON must be an array." };
  if (parsed.length < 2) return { error: "Examples JSON must include at least 2 examples." };
  if (parsed.length > 64) return { error: "Use at most 64 examples." };
  const examples: ByExampleParsedExample[] = [];
  for (const [rowIndex, item] of parsed.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { error: `Example ${rowIndex + 1} must be an object with inputs and output.` };
    }
    const record = item as Record<string, unknown>;
    if (!Array.isArray(record.inputs)) {
      return { error: `Example ${rowIndex + 1} inputs must be an array.` };
    }
    if (record.inputs.length !== sourceColumns.length) {
      return {
        error: `Example ${rowIndex + 1} must include ${sourceColumns.length} input${sourceColumns.length === 1 ? "" : "s"}.`
      };
    }
    if (!record.inputs.every(isByExampleJsonScalar)) {
      return {
        error: `Example ${rowIndex + 1} inputs must contain only JSON strings, numbers, booleans, or null.`
      };
    }
    if (!("output" in record) || !isByExampleJsonScalar(record.output)) {
      return { error: `Example ${rowIndex + 1} output must be a JSON string, number, boolean, or null.` };
    }
    examples.push({ inputs: record.inputs, output: record.output });
  }
  return { examples };
}

export function validateByExampleRows(
  rows: readonly ByExampleRowState[],
  sourceColumns: readonly ColumnSchema[],
  outputType: ByExampleOutputType
): ByExampleValidation {
  const errors: string[] = [];
  const cellErrors = new Map<string, string>();
  if (sourceColumns.length === 0) errors.push("Select at least one source column.");
  if (sourceColumns.length > 16) errors.push("Select at most 16 source columns.");
  if (rows.length < 2) errors.push("Add at least two examples.");
  if (rows.length > 64) errors.push("Use at most 64 examples.");
  const examples: ByExampleParsedExample[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    const inputs: JsonScalar[] = [];
    for (const [columnIndex, column] of sourceColumns.entries()) {
      const mode = byExampleInputMode(column.type);
      const cell = row.inputs[columnIndex] ?? defaultByExampleCell(mode);
      const parsed = parseCell(cell, mode, column.type);
      if (parsed.error !== undefined) {
        const message = `Example ${rowIndex + 1} input ${column.name || "(empty name)"}: ${parsed.error}`;
        errors.push(message);
        cellErrors.set(byExampleCellErrorKey(row.id, column.id), message);
        inputs.push(null);
      } else {
        inputs.push(parsed.value ?? null);
      }
    }
    const output = parseCell(row.output, outputType);
    if (output.error !== undefined) {
      const message = `Example ${rowIndex + 1} output: ${output.error}`;
      errors.push(message);
      cellErrors.set(byExampleCellErrorKey(row.id, undefined), message);
    }
    examples.push({ inputs, output: output.value ?? null });
  }
  return { examples, serialized: JSON.stringify(examples), errors, cellErrors };
}
