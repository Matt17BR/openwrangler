import { hasAtMostStrictUtf8Bytes } from "./extractStructFields";

export const MAX_SQL_QUERY_UTF8_BYTES = 65_536;

const forbiddenKeywords = new Set([
  "ALTER",
  "ANALYZE",
  "ATTACH",
  "BEGIN",
  "CALL",
  "CHECKPOINT",
  "COMMENT",
  "COMMIT",
  "COPY",
  "CREATE",
  "DEALLOCATE",
  "DELETE",
  "DETACH",
  "DESCRIBE",
  "DROP",
  "EXECUTE",
  "EXPLAIN",
  "EXPORT",
  "GRANT",
  "IMPORT",
  "INSERT",
  "INSTALL",
  "LOAD",
  "MERGE",
  "PRAGMA",
  "PREPARE",
  "REINDEX",
  "RELEASE",
  "RESET",
  "REVOKE",
  "ROLLBACK",
  "SAVEPOINT",
  "SECRET",
  "SET",
  "SHOW",
  "SUMMARIZE",
  "TRANSACTION",
  "TRUNCATE",
  "UPDATE",
  "USE",
  "VACUUM"
]);

const sqlKeywords = [
  "SELECT",
  "DISTINCT",
  "FROM",
  "WHERE",
  "AND",
  "OR",
  "NOT",
  "AS",
  "JOIN",
  "LEFT JOIN",
  "GROUP BY",
  "ORDER BY",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "WITH",
  "UNION ALL",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "COUNT(*)",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
  "CAST",
  "COALESCE",
  "NULL"
] as const;

function reservedIdentifiers(): ReadonlySet<string> {
  return new Set<string>([...forbiddenKeywords, ...sqlKeywords.flatMap((keyword) => keyword.split(" "))]);
}

type SqlToken = { readonly kind: "word" | "semicolon"; readonly value: string };

function skipQuoted(query: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < query.length) {
    if (query[index] === quote) {
      if (index + 1 < query.length && query[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  throw new Error("SQL query contains an unterminated string or quoted identifier.");
}

function scanSqlTokens(query: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let index = 0;
  while (index < query.length) {
    const character = query[index]!;
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (character === "-" && query[index + 1] === "-") {
      const newline = query.indexOf("\n", index + 2);
      index = newline < 0 ? query.length : newline + 1;
      continue;
    }
    if (character === "/" && query[index + 1] === "*") {
      let depth = 1;
      index += 2;
      while (depth > 0 && index < query.length) {
        if (query.startsWith("/*", index)) {
          depth += 1;
          index += 2;
        } else if (query.startsWith("*/", index)) {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      if (depth > 0) throw new Error("SQL query contains an unterminated comment.");
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      index = skipQuoted(query, index, character);
      continue;
    }
    if (character === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(query.slice(index));
      if (tag) {
        const closing = query.indexOf(tag[0], index + tag[0].length);
        if (closing < 0) throw new Error("SQL query contains an unterminated dollar-quoted string.");
        index = closing + tag[0].length;
        continue;
      }
    }
    if (/[A-Za-z_]/u.test(character)) {
      let end = index + 1;
      while (end < query.length && /[A-Za-z0-9_$]/u.test(query[end]!)) end += 1;
      tokens.push({ kind: "word", value: query.slice(index, end) });
      index = end;
      continue;
    }
    if (character === ";") tokens.push({ kind: "semicolon", value: character });
    index += 1;
  }
  return tokens;
}

export function sqlQueryError(query: unknown): string | undefined {
  if (typeof query !== "string" || query.trim().length === 0) {
    return "SQL query must be a non-empty SELECT or WITH statement.";
  }
  if (query.includes("\0")) return "SQL query must not contain NUL characters.";
  if (!hasAtMostStrictUtf8Bytes(query, MAX_SQL_QUERY_UTF8_BYTES)) {
    return `SQL query may contain at most ${MAX_SQL_QUERY_UTF8_BYTES.toLocaleString("en-US")} UTF-8 bytes.`;
  }
  let tokens: SqlToken[];
  try {
    tokens = scanSqlTokens(query);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (tokens.at(-1)?.kind === "semicolon") tokens.pop();
  if (tokens.some((token) => token.kind === "semicolon")) {
    return "SQL query must contain exactly one read-only SELECT or WITH statement.";
  }
  const words = tokens.filter((token) => token.kind === "word").map((token) => token.value);
  if (words.length === 0) return "SQL query must be a non-empty SELECT or WITH statement.";
  for (const word of words) {
    const upper = word.toUpperCase();
    if (forbiddenKeywords.has(upper)) {
      return `SQL query is read-only; ${upper} statements are blocked.`;
    }
  }
  const first = words[0]!.toUpperCase();
  if (first !== "SELECT" && first !== "WITH") {
    return "SQL query must start with SELECT or WITH.";
  }
  return undefined;
}

export type SqlCompletionKind = "column" | "keyword";

export interface SqlCompletionSuggestion {
  readonly label: string;
  readonly insertText: string;
  readonly detail: string;
  readonly kind: SqlCompletionKind;
}

export interface SqlCompletionResult {
  readonly start: number;
  readonly end: number;
  readonly suggestions: readonly SqlCompletionSuggestion[];
}

function cursorIsInCommentOrString(query: string, cursor: number): boolean {
  let index = 0;
  while (index < cursor) {
    const character = query[index]!;
    if (character === "-" && index + 1 < cursor && query[index + 1] === "-") {
      const newline = query.indexOf("\n", index + 2);
      if (newline < 0 || newline >= cursor) return true;
      index = newline + 1;
      continue;
    }
    if (character === "/" && index + 1 < cursor && query[index + 1] === "*") {
      let depth = 1;
      index += 2;
      while (depth > 0 && index < cursor) {
        if (index + 1 < cursor && query[index] === "/" && query[index + 1] === "*") {
          depth += 1;
          index += 2;
        } else if (index + 1 < cursor && query[index] === "*" && query[index + 1] === "/") {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      if (depth > 0) return true;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      index += 1;
      let closed = false;
      while (index < cursor) {
        if (query[index] === character) {
          if (index + 1 < cursor && query[index + 1] === character) {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) return true;
      continue;
    }
    if (character === "$") {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(query.slice(index, cursor));
      if (tag) {
        const closing = query.indexOf(tag[0], index + tag[0].length);
        if (closing < 0 || closing >= cursor) return true;
        index = closing + tag[0].length;
        continue;
      }
    }
    index += 1;
  }
  return false;
}

function quoteSqlIdentifier(name: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) && !reservedIdentifiers().has(name.toUpperCase())) return name;
  return `"${name.replaceAll('"', '""')}"`;
}

/** Suggest schema-aware column names and read-only SQL keywords at the cursor. */
export function sqlQueryCompletions(
  query: string,
  cursor: number,
  columns: readonly { readonly name: string; readonly type?: string }[]
): SqlCompletionResult | undefined {
  if (cursor < 0 || cursor > query.length || cursorIsInCommentOrString(query, cursor)) return undefined;
  let start = cursor;
  while (start > 0 && /[A-Za-z0-9_$.]/u.test(query[start - 1]!)) start -= 1;
  let end = cursor;
  while (end < query.length && /[A-Za-z0-9_$]/u.test(query[end]!)) end += 1;
  const typed = query.slice(start, cursor);
  const dot = typed.lastIndexOf(".");
  if (dot >= 0) {
    const qualifier = typed.slice(0, dot).replace(/^.*\s/u, "").toLowerCase();
    if (qualifier !== "df" && qualifier !== '"df"') return undefined;
    const prefix = typed.slice(dot + 1).toLowerCase();
    const suggestions = columns
      .filter((column) => column.name.toLowerCase().startsWith(prefix))
      .map((column) => ({
        label: column.name,
        insertText: `df.${quoteSqlIdentifier(column.name)}`,
        detail: `df column${column.type ? ` · ${column.type}` : ""}`,
        kind: "column" as const
      }));
    return suggestions.length > 0 ? { start, end, suggestions } : undefined;
  }
  const prefix = typed.toLowerCase();
  const columnSuggestions = columns
    .filter((column) => column.name.toLowerCase().startsWith(prefix))
    .map((column) => ({
      label: column.name,
      insertText: `df.${quoteSqlIdentifier(column.name)}`,
      detail: `df column${column.type ? ` · ${column.type}` : ""}`,
      kind: "column" as const
    }));
  const keywordSuggestions = sqlKeywords
    .filter((keyword) => prefix.length > 0 && keyword.toLowerCase().startsWith(prefix))
    .map((keyword) => ({
      label: keyword,
      insertText: keyword,
      detail: "SQL keyword",
      kind: "keyword" as const
    }));
  const suggestions = [...columnSuggestions, ...keywordSuggestions];
  return suggestions.length > 0 ? { start, end, suggestions } : undefined;
}
