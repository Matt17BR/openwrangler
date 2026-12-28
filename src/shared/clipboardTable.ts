/** Bounds for turning clipboard text into a temporary data table. */
export const MAX_CLIPBOARD_TABLE_CHARACTERS = 1_000_000;
export const MAX_CLIPBOARD_TABLE_ROWS = 100_000;
export const MAX_CLIPBOARD_TABLE_COLUMNS = 2_000;

export type ClipboardTableDelimiter = "," | "\t" | "|" | "json";

export interface ClipboardTable {
  readonly delimiter: ClipboardTableDelimiter;
  readonly rows: readonly (readonly string[])[];
}

export type ClipboardTableParseResult =
  { readonly ok: true; readonly table: ClipboardTable } | { readonly ok: false; readonly reason: string };

/**
 * Parses clipboard CSV, TSV, GitHub-flavored Markdown pipe tables, or JSON
 * arrays of objects into a rectangular table without silently repairing ragged rows.
 */
export function parseClipboardTable(value: unknown): ClipboardTableParseResult {
  if (typeof value !== "string") {
    return { ok: false, reason: "The clipboard does not contain text." };
  }
  const text = value.startsWith("\uFEFF") ? value.slice(1) : value;
  if (text.trim().length === 0) {
    return { ok: false, reason: "The clipboard is empty. Copy a CSV, TSV, Markdown, or JSON table first." };
  }
  if (text.length > MAX_CLIPBOARD_TABLE_CHARACTERS) {
    return {
      ok: false,
      reason: `The clipboard text is too large to open as a table. Copy at most ${MAX_CLIPBOARD_TABLE_CHARACTERS.toLocaleString("en-US")} characters.`
    };
  }
  const jsonResult = tryParseJsonArrayTable(text);
  if (jsonResult) return jsonResult;

  const markdownResult = tryParseMarkdownPipeTable(text);
  if (markdownResult) return markdownResult;

  const delimiter: "," | "\t" = containsUnquotedTab(text) ? "\t" : ",";
  const parsed = parseDelimitedRows(text, delimiter);
  if (!parsed.ok) return parsed;
  if (parsed.rows.length === 0) {
    return { ok: false, reason: "The clipboard is empty. Copy a CSV, TSV, Markdown, or JSON table first." };
  }
  return { ok: true, table: { delimiter, rows: parsed.rows } };
}

/** Writes a parsed table as RFC 4180 CSV with a trailing newline. */
export function serializeClipboardTableCsv(rows: readonly (readonly string[])[]): string {
  return `${rows.map((row) => row.map(csvField).join(",")).join("\n")}\n`;
}

function containsUnquotedTab(text: string): boolean {
  let inQuotes = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      if (inQuotes && text[index + 1] === '"') index += 1;
      else inQuotes = !inQuotes;
    } else if (character === "\t" && !inQuotes) {
      return true;
    }
  }
  return false;
}

type ParsedRows = { readonly ok: true; readonly rows: string[][] } | { readonly ok: false; readonly reason: string };

function parseDelimitedRows(text: string, delimiter: "," | "\t"): ParsedRows {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let rowNumber = 1;
  let columnNumber = 1;
  let inQuotes = false;
  let closedQuote = false;
  let expectedColumns: number | undefined;

  const finishField = (): void => {
    row.push(field);
    field = "";
    closedQuote = false;
  };
  const finishRow = (): string | undefined => {
    finishField();
    if (row.length > MAX_CLIPBOARD_TABLE_COLUMNS) {
      return `Row ${rowNumber} has more than ${MAX_CLIPBOARD_TABLE_COLUMNS.toLocaleString("en-US")} columns.`;
    }
    if (expectedColumns === undefined) expectedColumns = row.length;
    else if (row.length !== expectedColumns) {
      return `Row ${rowNumber} has ${row.length} fields; expected ${expectedColumns}.`;
    }
    if (rows.length >= MAX_CLIPBOARD_TABLE_ROWS) {
      return `The clipboard has more than ${MAX_CLIPBOARD_TABLE_ROWS.toLocaleString("en-US")} rows.`;
    }
    rows.push(row);
    row = [];
    return undefined;
  };

  let index = 0;
  while (index < text.length) {
    const character = text[index]!;
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
        } else {
          inQuotes = false;
          closedQuote = true;
          index += 1;
        }
      } else {
        field += character;
        index += 1;
      }
      continue;
    }
    if (closedQuote) {
      if (character === delimiter) {
        finishField();
        columnNumber += 1;
        index += 1;
        continue;
      }
      if (character === "\r" || character === "\n") {
        const failure = finishRow();
        if (failure) return { ok: false, reason: failure };
        if (character === "\r" && text[index + 1] === "\n") index += 1;
        rowNumber += 1;
        columnNumber = 1;
        index += 1;
        continue;
      }
      return {
        ok: false,
        reason: `Row ${rowNumber}, column ${columnNumber} has unexpected text after a closing quote.`
      };
    }
    if (character === '"') {
      if (field.length === 0) {
        inQuotes = true;
        index += 1;
        continue;
      }
      return {
        ok: false,
        reason: `Row ${rowNumber}, column ${columnNumber} has an unexpected quote inside an unquoted field.`
      };
    }
    if (character === delimiter) {
      finishField();
      columnNumber += 1;
      index += 1;
      continue;
    }
    if (character === "\r" || character === "\n") {
      const failure = finishRow();
      if (failure) return { ok: false, reason: failure };
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      rowNumber += 1;
      columnNumber = 1;
      index += 1;
      continue;
    }
    field += character;
    index += 1;
  }

  if (inQuotes) {
    return { ok: false, reason: `Row ${rowNumber}, column ${columnNumber} has an unterminated quoted field.` };
  }
  if (closedQuote || field.length > 0 || row.length > 0) {
    const failure = finishRow();
    if (failure) return { ok: false, reason: failure };
  }
  return { ok: true, rows };
}

function csvField(value: string): string {
  return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function tryParseJsonArrayTable(text: string): ClipboardTableParseResult | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  if (parsed.length === 0) {
    return { ok: false, reason: "The JSON array in the clipboard is empty." };
  }
  if (parsed.length + 1 > MAX_CLIPBOARD_TABLE_ROWS) {
    return {
      ok: false,
      reason: `The clipboard has more than ${MAX_CLIPBOARD_TABLE_ROWS.toLocaleString("en-US")} rows.`
    };
  }

  const columnOrder: string[] = [];
  const seenColumns = new Set<string>();
  const records: Record<string, unknown>[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, reason: "JSON clipboard input must be a non-empty array of objects." };
    }
    const record = item as Record<string, unknown>;
    records.push(record);
    for (const key of Object.keys(record)) {
      if (!seenColumns.has(key)) {
        seenColumns.add(key);
        if (columnOrder.length >= MAX_CLIPBOARD_TABLE_COLUMNS) {
          return {
            ok: false,
            reason: `JSON clipboard input has more than ${MAX_CLIPBOARD_TABLE_COLUMNS.toLocaleString("en-US")} columns.`
          };
        }
        columnOrder.push(key);
      }
    }
  }
  if (columnOrder.length === 0) {
    return { ok: false, reason: "JSON clipboard objects must contain at least one field." };
  }

  const rows: string[][] = [columnOrder];
  for (const record of records) {
    const map = new Map(Object.entries(record));
    rows.push(columnOrder.map((column) => serializeJsonCell(map.get(column))));
  }
  return { ok: true, table: { delimiter: "json", rows } };
}

function serializeJsonCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

const MARKDOWN_SEPARATOR_CELL = /^:?-+:?$/u;

function tryParseMarkdownPipeTable(text: string): ClipboardTableParseResult | undefined {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return undefined;
  if (!lines[0]!.includes("|") || !lines[1]!.includes("|")) return undefined;

  const headerCells = splitMarkdownPipeRow(lines[0]!);
  const separatorCells = splitMarkdownPipeRow(lines[1]!);
  if (
    headerCells.length === 0 ||
    separatorCells.length !== headerCells.length ||
    !separatorCells.every((cell) => MARKDOWN_SEPARATOR_CELL.test(cell))
  ) {
    return undefined;
  }
  if (headerCells.length > MAX_CLIPBOARD_TABLE_COLUMNS) {
    return {
      ok: false,
      reason: `Row 1 has more than ${MAX_CLIPBOARD_TABLE_COLUMNS.toLocaleString("en-US")} columns.`
    };
  }

  const rows: string[][] = [headerCells];
  for (let index = 2; index < lines.length; index += 1) {
    const cells = splitMarkdownPipeRow(lines[index]!);
    const rowNumber = index; // 1-based data row count including header (separator omitted)
    if (cells.length !== headerCells.length) {
      return {
        ok: false,
        reason: `Row ${rowNumber} has ${cells.length} fields; expected ${headerCells.length}.`
      };
    }
    if (rows.length >= MAX_CLIPBOARD_TABLE_ROWS) {
      return {
        ok: false,
        reason: `The clipboard has more than ${MAX_CLIPBOARD_TABLE_ROWS.toLocaleString("en-US")} rows.`
      };
    }
    rows.push(cells);
  }
  return { ok: true, table: { delimiter: "|", rows } };
}

function splitMarkdownPipeRow(line: string): string[] {
  let content = line;
  if (content.startsWith("|")) content = content.slice(1);
  if (content.endsWith("|") && !content.endsWith("\\|")) content = content.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]!;
    if (character === "\\" && content[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (character === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}
