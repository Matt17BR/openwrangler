/** Bounds for turning clipboard text into a temporary data table. */
export const MAX_CLIPBOARD_TABLE_CHARACTERS = 1_000_000;
export const MAX_CLIPBOARD_TABLE_ROWS = 100_000;
export const MAX_CLIPBOARD_TABLE_COLUMNS = 2_000;

export type ClipboardTableDelimiter = "," | "\t";

export interface ClipboardTable {
  readonly delimiter: ClipboardTableDelimiter;
  readonly rows: readonly (readonly string[])[];
}

export type ClipboardTableParseResult =
  { readonly ok: true; readonly table: ClipboardTable } | { readonly ok: false; readonly reason: string };

/** Parses clipboard CSV or TSV into a rectangular table without repairing malformed quoting or ragged rows. */
export function parseClipboardTable(value: unknown): ClipboardTableParseResult {
  if (typeof value !== "string") {
    return { ok: false, reason: "The clipboard does not contain text." };
  }
  const text = value.startsWith("\uFEFF") ? value.slice(1) : value;
  if (text.trim().length === 0) {
    return { ok: false, reason: "The clipboard is empty. Copy a CSV or TSV table first." };
  }
  if (text.length > MAX_CLIPBOARD_TABLE_CHARACTERS) {
    return {
      ok: false,
      reason: `The clipboard text is too large to open as a table. Copy at most ${MAX_CLIPBOARD_TABLE_CHARACTERS.toLocaleString("en-US")} characters.`
    };
  }
  const delimiter: ClipboardTableDelimiter = containsUnquotedTab(text) ? "\t" : ",";
  const parsed = parseDelimitedRows(text, delimiter);
  if (!parsed.ok) return parsed;
  if (parsed.rows.length === 0) {
    return { ok: false, reason: "The clipboard is empty. Copy a CSV or TSV table first." };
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

function parseDelimitedRows(text: string, delimiter: ClipboardTableDelimiter): ParsedRows {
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
