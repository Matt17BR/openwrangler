import type { CellValue, ColumnSchema, LiveGridPage } from "../../shared/protocol";
import { gridClipboardSelectionBounds, maximumClipboardBytes, type GridClipboardSelection } from "./gridClipboard";

export type GridClipboardFormat = "markdown" | "json" | "csv" | "rTribble" | "pythonDict";

export const gridClipboardFormats: readonly GridClipboardFormat[] = [
  "markdown",
  "json",
  "csv",
  "rTribble",
  "pythonDict"
];

export const maximumFormattedClipboardRows = 500;
export const maximumFormattedClipboardColumns = 50;
export const maximumFormattedClipboardCells = 10_000;

interface GridClipboardFormattedPayload {
  readonly format: GridClipboardFormat;
  readonly text: string;
  readonly rowCount: number;
  readonly columnCount: number;
  readonly totalRowCount: number;
  readonly totalColumnCount: number;
  readonly truncated: boolean;
}

type GridClipboardFormattedResult =
  | { readonly ok: true; readonly payload: GridClipboardFormattedPayload }
  | { readonly ok: false; readonly reason: string };

interface FormattedSelectionPlan {
  readonly columns: readonly ColumnSchema[];
  readonly rows: readonly (readonly CellValue[])[];
  readonly totalRowCount: number;
  readonly totalColumnCount: number;
}

type FormattedSelectionPlanResult =
  { readonly ok: true; readonly plan: FormattedSelectionPlan } | { readonly ok: false; readonly reason: string };

const spreadsheetFormulaPrefix = /^[\s\p{Cc}\uFEFF]*[=+\-@]/u;
const jsonNumberLiteral = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;
const rIdentifier = /^(?:[A-Za-z]|\.(?![0-9]))[A-Za-z0-9._]*$/u;
const rReservedNames = new Set([
  "if",
  "else",
  "repeat",
  "while",
  "function",
  "for",
  "next",
  "break",
  "TRUE",
  "FALSE",
  "NULL",
  "Inf",
  "NaN",
  "NA",
  "NA_integer_",
  "NA_real_",
  "NA_character_",
  "NA_complex_",
  "in",
  "..."
]);

export function gridClipboardFormatLabel(format: GridClipboardFormat): string {
  switch (format) {
    case "markdown":
      return "Markdown table";
    case "json":
      return "JSON";
    case "csv":
      return "CSV";
    case "rTribble":
      return "R tribble()";
    case "pythonDict":
      return "Python dict";
  }
}

export function formattedGridClipboardCopyReason({
  selection,
  contextId,
  schema,
  page
}: {
  selection: GridClipboardSelection;
  contextId: string;
  schema: readonly ColumnSchema[];
  page: LiveGridPage;
}): string | undefined {
  if (selection.contextId !== contextId) {
    return "Select a cell in the current data view before copying.";
  }
  if (schema.length === 0 || page.rows.length === 0) {
    return "There are no loaded cells to copy.";
  }
  const bounds = gridClipboardSelectionBounds(selection);
  if (
    bounds.firstRow < 0 ||
    bounds.lastRow < bounds.firstRow ||
    bounds.firstColumn < 0 ||
    bounds.lastColumn >= schema.length
  ) {
    return "The selection is outside the current data view.";
  }
  const totalRowCount = bounds.lastRow - bounds.firstRow + 1;
  const totalColumnCount = bounds.lastColumn - bounds.firstColumn + 1;
  const columnCount = Math.min(totalColumnCount, maximumFormattedClipboardColumns);
  const rowCount = Math.min(
    totalRowCount,
    maximumFormattedClipboardRows,
    Math.max(1, Math.floor(maximumFormattedClipboardCells / columnCount))
  );
  const pageColumnById = new Map(page.columnIds.map((columnId, index) => [columnId, index]));
  const columnPositions: number[] = [];
  for (let offset = 0; offset < columnCount; offset += 1) {
    const column = schema[bounds.firstColumn + offset];
    const position = column ? pageColumnById.get(column.id) : undefined;
    if (position === undefined) {
      return "Wait for every selected column to load before copying.";
    }
    columnPositions.push(position);
  }
  const rowsByNumber = new Map(page.rows.map((row) => [row.rowNumber, row]));
  for (let offset = 0; offset < rowCount; offset += 1) {
    const row = rowsByNumber.get(bounds.firstRow + offset);
    if (!row) return "Wait for every selected row to load before copying.";
    for (const position of columnPositions) {
      if (!row.values[position]) return "Wait for every selected cell to load before copying.";
    }
  }
  return undefined;
}

export function buildFormattedGridClipboard(input: {
  format: GridClipboardFormat;
  selection: GridClipboardSelection;
  contextId: string;
  schema: readonly ColumnSchema[];
  page: LiveGridPage;
}): GridClipboardFormattedResult {
  const planned = planFormattedSelection(input);
  if (!planned.ok) return { ok: false, reason: planned.reason };
  const { plan } = planned;
  const limitedByCounts = plan.rows.length < plan.totalRowCount || plan.columns.length < plan.totalColumnCount;
  const fullText = renderFormatted(input.format, plan.columns, plan.rows);
  if (utf8ByteLength(fullText) <= maximumClipboardBytes) {
    return {
      ok: true,
      payload: {
        format: input.format,
        text: fullText,
        rowCount: plan.rows.length,
        columnCount: plan.columns.length,
        totalRowCount: plan.totalRowCount,
        totalColumnCount: plan.totalColumnCount,
        truncated: limitedByCounts
      }
    };
  }
  let low = 1;
  let high = plan.rows.length - 1;
  let bestCount = 0;
  let bestText = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = renderFormatted(input.format, plan.columns, plan.rows.slice(0, middle));
    if (utf8ByteLength(candidate) <= maximumClipboardBytes) {
      bestCount = middle;
      bestText = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (bestCount === 0) {
    return { ok: false, reason: "Copy is limited to 4 MiB of formatted text. Select a smaller range." };
  }
  return {
    ok: true,
    payload: {
      format: input.format,
      text: bestText,
      rowCount: bestCount,
      columnCount: plan.columns.length,
      totalRowCount: plan.totalRowCount,
      totalColumnCount: plan.totalColumnCount,
      truncated: true
    }
  };
}

export function formattedClipboardCopyAnnouncement(payload: GridClipboardFormattedPayload): string {
  const label = gridClipboardFormatLabel(payload.format);
  const rows = payload.rowCount.toLocaleString("en-US");
  const columns = payload.columnCount.toLocaleString("en-US");
  if (!payload.truncated) return `Copied ${rows} by ${columns} cells as ${label}.`;
  const parts: string[] = [];
  if (payload.rowCount < payload.totalRowCount) {
    parts.push(`${rows} of ${payload.totalRowCount.toLocaleString("en-US")} rows`);
  }
  if (payload.columnCount < payload.totalColumnCount) {
    parts.push(`${columns} of ${payload.totalColumnCount.toLocaleString("en-US")} columns`);
  }
  return `Copied ${parts.join(" and ")} as ${label}. Output was truncated to fit clipboard copy limits.`;
}

function planFormattedSelection({
  selection,
  contextId,
  schema,
  page
}: {
  selection: GridClipboardSelection;
  contextId: string;
  schema: readonly ColumnSchema[];
  page: LiveGridPage;
}): FormattedSelectionPlanResult {
  if (selection.contextId !== contextId) {
    return { ok: false, reason: "Select a cell in the current data view before copying." };
  }
  if (schema.length === 0 || page.rows.length === 0) {
    return { ok: false, reason: "There are no loaded cells to copy." };
  }
  const bounds = gridClipboardSelectionBounds(selection);
  if (
    bounds.firstRow < 0 ||
    bounds.lastRow < bounds.firstRow ||
    bounds.firstColumn < 0 ||
    bounds.lastColumn >= schema.length
  ) {
    return { ok: false, reason: "The selection is outside the current data view." };
  }
  const totalRowCount = bounds.lastRow - bounds.firstRow + 1;
  const totalColumnCount = bounds.lastColumn - bounds.firstColumn + 1;
  const columnCount = Math.min(totalColumnCount, maximumFormattedClipboardColumns);
  const rowCount = Math.min(
    totalRowCount,
    maximumFormattedClipboardRows,
    Math.max(1, Math.floor(maximumFormattedClipboardCells / columnCount))
  );
  const columns = schema.slice(bounds.firstColumn, bounds.firstColumn + columnCount);
  const pageColumnById = new Map(page.columnIds.map((columnId, index) => [columnId, index]));
  const columnPositions: number[] = [];
  for (const column of columns) {
    const position = pageColumnById.get(column.id);
    if (position === undefined) {
      return { ok: false, reason: "Wait for every selected column to load before copying." };
    }
    columnPositions.push(position);
  }
  const rowsByNumber = new Map(page.rows.map((row) => [row.rowNumber, row]));
  const rows: CellValue[][] = [];
  for (let offset = 0; offset < rowCount; offset += 1) {
    const row = rowsByNumber.get(bounds.firstRow + offset);
    if (!row) return { ok: false, reason: "Wait for every selected row to load before copying." };
    const cells: CellValue[] = [];
    for (const position of columnPositions) {
      const cell = row.values[position];
      if (!cell) return { ok: false, reason: "Wait for every selected cell to load before copying." };
      cells.push(cell);
    }
    rows.push(cells);
  }
  return { ok: true, plan: { columns, rows, totalRowCount, totalColumnCount } };
}

function renderFormatted(
  format: GridClipboardFormat,
  columns: readonly ColumnSchema[],
  rows: readonly (readonly CellValue[])[]
): string {
  switch (format) {
    case "markdown":
      return renderMarkdown(columns, rows);
    case "json":
      return renderJson(columns, rows);
    case "csv":
      return renderCsv(columns, rows);
    case "rTribble":
      return renderRTribble(columns, rows);
    case "pythonDict":
      return renderPythonDict(columns, rows);
  }
}

function renderMarkdown(columns: readonly ColumnSchema[], rows: readonly (readonly CellValue[])[]): string {
  const lines = [
    `| ${columns.map((column) => markdownCell(column.name)).join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`
  ];
  for (const row of rows) {
    lines.push(`| ${row.map((cell) => markdownCell(cell.display)).join(" | ")} |`);
  }
  return lines.join("\n");
}

function markdownCell(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replace(/\r\n|\r|\n/gu, "<br>");
}

function renderJson(columns: readonly ColumnSchema[], rows: readonly (readonly CellValue[])[]): string {
  const keys = uniqueKeys(columns.map((column) => column.name));
  const lines = rows.map((row) => {
    const fields = row.map((cell, index) => `    ${JSON.stringify(keys[index])}: ${jsonValue(cell)}`);
    return `  {\n${fields.join(",\n")}\n  }`;
  });
  return `[\n${lines.join(",\n")}\n]`;
}

function renderCsv(columns: readonly ColumnSchema[], rows: readonly (readonly CellValue[])[]): string {
  const lines = [columns.map((column) => csvField(column.name, true)).join(",")];
  for (const row of rows) {
    lines.push(row.map((cell) => csvField(cell.display, cell.kind === "string" || cell.kind === "unknown")).join(","));
  }
  return lines.join("\n");
}

function csvField(value: string, userDerivedString: boolean): string {
  const neutralized = userDerivedString && spreadsheetFormulaPrefix.test(value) ? `'${value}` : value;
  return /[",\r\n]/u.test(neutralized) ? `"${neutralized.replaceAll('"', '""')}"` : neutralized;
}

function renderRTribble(columns: readonly ColumnSchema[], rows: readonly (readonly CellValue[])[]): string {
  const header = `  ${columns.map((column) => `~${rColumnName(column.name)}`).join(", ")},`;
  const dataLines = rows.map((row, rowIndex) => {
    const values = row.map((cell, index) => rValue(cell, columns[index]!)).join(", ");
    return `  ${values}${rowIndex === rows.length - 1 ? "" : ","}`;
  });
  return `tribble(\n${header}\n${dataLines.join("\n")}\n)`;
}

function renderPythonDict(columns: readonly ColumnSchema[], rows: readonly (readonly CellValue[])[]): string {
  const keys = uniqueKeys(columns.map((column) => column.name));
  const entries = columns.map((_column, index) => {
    const values = rows.map((row) => pythonValue(row[index]!)).join(", ");
    return `    ${JSON.stringify(keys[index])}: [${values}],`;
  });
  return `{\n${entries.join("\n")}\n}`;
}

function uniqueKeys(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    let candidate = name;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${name}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  });
}

function jsonValue(cell: CellValue): string {
  if (cell.isNull || cell.isNaN || cell.kind === "null" || cell.kind === "nan") return "null";
  if (cell.kind === "infinity") return "null";
  if (cell.kind === "boolean") {
    const boolean = booleanValue(cell);
    return boolean === undefined ? JSON.stringify(cell.display) : boolean ? "true" : "false";
  }
  if (isNumericCell(cell)) {
    return numericLiteral(cell) ?? JSON.stringify(cell.display);
  }
  if (cell.kind === "string") {
    return JSON.stringify(typeof cell.raw === "string" ? cell.raw : cell.display);
  }
  return JSON.stringify(cell.display);
}

function pythonValue(cell: CellValue): string {
  if (cell.isNull || cell.isNaN || cell.kind === "null" || cell.kind === "nan") return "None";
  if (cell.kind === "infinity") {
    const negative = cell.sign === -1 || cell.display.trim().startsWith("-");
    return negative ? 'float("-inf")' : 'float("inf")';
  }
  if (cell.kind === "boolean") {
    const boolean = booleanValue(cell);
    return boolean === undefined ? JSON.stringify(cell.display) : boolean ? "True" : "False";
  }
  if (isNumericCell(cell)) {
    return numericLiteral(cell) ?? JSON.stringify(cell.display);
  }
  if (cell.kind === "string") {
    return JSON.stringify(typeof cell.raw === "string" ? cell.raw : cell.display);
  }
  return JSON.stringify(cell.display);
}

function rValue(cell: CellValue, column: ColumnSchema): string {
  if (cell.isNull || cell.isNaN || cell.kind === "null" || cell.kind === "nan") {
    return rMissingLiteral(column);
  }
  if (cell.kind === "infinity") {
    return cell.sign === -1 || cell.display.trim().startsWith("-") ? "-Inf" : "Inf";
  }
  if (cell.kind === "boolean") {
    const boolean = booleanValue(cell);
    return boolean === undefined ? rString(cell.display) : boolean ? "TRUE" : "FALSE";
  }
  if (isNumericCell(cell)) {
    return numericLiteral(cell) ?? rString(cell.display);
  }
  if (cell.kind === "string") {
    return rString(typeof cell.raw === "string" ? cell.raw : cell.display);
  }
  return rString(cell.display);
}

function rMissingLiteral(column: ColumnSchema): string {
  if (column.type === "integer") return "NA_integer_";
  if (column.type === "float" || column.type === "decimal") return "NA_real_";
  if (column.type === "boolean") return "NA";
  return "NA_character_";
}

function rColumnName(name: string): string {
  if (rIdentifier.test(name) && !rReservedNames.has(name)) return name;
  return `\`${name.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;
}

function rString(value: string): string {
  let output = '"';
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (character === "\\") output += "\\\\";
    else if (character === '"') output += '\\"';
    else if (character === "\n") output += "\\n";
    else if (character === "\r") output += "\\r";
    else if (character === "\t") output += "\\t";
    else if (character === "\b") output += "\\b";
    else if (character === "\f") output += "\\f";
    else if (code < 0x20 || code === 0x7f) {
      output += `\\u${code.toString(16).padStart(4, "0")}`;
    } else output += character;
  }
  return `${output}"`;
}

function isNumericCell(cell: CellValue): boolean {
  return cell.kind === "number" || cell.kind === "integer" || cell.kind === "decimal";
}

function booleanValue(cell: CellValue): boolean | undefined {
  if (typeof cell.raw === "boolean") return cell.raw;
  const display = cell.display.trim().toLowerCase();
  if (display === "true") return true;
  if (display === "false") return false;
  return undefined;
}

function numericLiteral(cell: CellValue): string | undefined {
  if (typeof cell.raw === "number" && Number.isFinite(cell.raw)) {
    return Object.is(cell.raw, -0) ? "-0" : String(cell.raw);
  }
  if (typeof cell.raw === "bigint") return cell.raw.toString();
  if (typeof cell.raw === "string" && jsonNumberLiteral.test(cell.raw.trim())) {
    return cell.raw.trim();
  }
  const display = cell.display.trim();
  return jsonNumberLiteral.test(display) ? display : undefined;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) bytes += 1;
    else if (codeUnit <= 0x7ff) bytes += 2;
    else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
