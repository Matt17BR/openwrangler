"""Read-only validation and DuckDB table composition for SQL query steps."""

from __future__ import annotations

import re
from collections.abc import Iterator

MAX_SQL_QUERY_UTF8_BYTES = 65_536
_FORBIDDEN_KEYWORDS = frozenset(
    {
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
        "VACUUM",
    }
)
_DOLLAR_TAG = re.compile(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$")


class SqlQueryError(ValueError):
    """Raised when a SQL query is not a single bounded read-only statement."""


def _skip_quoted(query: str, start: int, quote: str) -> int:
    index = start + 1
    while index < len(query):
        if query[index] == quote:
            if index + 1 < len(query) and query[index + 1] == quote:
                index += 2
                continue
            return index + 1
        index += 1
    raise SqlQueryError("SQL query contains an unterminated string or quoted identifier.")


def _scan_tokens(query: str) -> Iterator[tuple[str, str, int, int]]:
    """Yield words and semicolons with offsets, skipping comments and quoted text."""

    index = 0
    while index < len(query):
        character = query[index]
        if character.isspace():
            index += 1
            continue
        if character == "-" and index + 1 < len(query) and query[index + 1] == "-":
            newline = query.find("\n", index + 2)
            index = len(query) if newline < 0 else newline + 1
            continue
        if character == "/" and index + 1 < len(query) and query[index + 1] == "*":
            depth = 1
            index += 2
            while depth > 0 and index < len(query):
                if query.startswith("/*", index):
                    depth += 1
                    index += 2
                elif query.startswith("*/", index):
                    depth -= 1
                    index += 2
                else:
                    index += 1
            if depth > 0:
                raise SqlQueryError("SQL query contains an unterminated comment.")
            continue
        if character in {"'", '"', "`"}:
            index = _skip_quoted(query, index, character)
            continue
        if character == "$":
            tag = _DOLLAR_TAG.match(query, index)
            if tag is not None:
                closing = query.find(tag.group(0), tag.end())
                if closing < 0:
                    raise SqlQueryError("SQL query contains an unterminated dollar-quoted string.")
                index = closing + len(tag.group(0))
                continue
        if character.isascii() and (character.isalpha() or character == "_"):
            end = index + 1
            while end < len(query):
                candidate = query[end]
                if candidate.isascii() and (candidate.isalnum() or candidate in {"_", "$"}):
                    end += 1
                else:
                    break
            yield ("word", query[index:end], index, end)
            index = end
            continue
        if character == ";":
            yield ("semicolon", character, index, index + 1)
        index += 1


def validate_read_only_sql_query(query: object) -> str:
    """Accept one SELECT or WITH statement and return it without a trailing semicolon."""

    if not isinstance(query, str) or not query.strip():
        raise SqlQueryError("SQL query must be a non-empty SELECT or WITH statement.")
    if "\x00" in query:
        raise SqlQueryError("SQL query must not contain NUL characters.")
    try:
        size = len(query.encode("utf-8"))
    except UnicodeEncodeError as error:
        raise SqlQueryError("SQL query must contain valid Unicode text.") from error
    if size > MAX_SQL_QUERY_UTF8_BYTES:
        raise SqlQueryError(f"SQL query may contain at most {MAX_SQL_QUERY_UTF8_BYTES:,} UTF-8 bytes.")
    tokens = list(_scan_tokens(query))
    if tokens and tokens[-1][0] == "semicolon":
        semicolon = tokens.pop()
        normalized = f"{query[: semicolon[2]]}{query[semicolon[3] :]}".strip()
    else:
        normalized = query.strip()
    if any(kind == "semicolon" for kind, _value, _start, _end in tokens):
        raise SqlQueryError("SQL query must contain exactly one read-only SELECT or WITH statement.")
    words = [value for kind, value, _start, _end in tokens if kind == "word"]
    if not words:
        raise SqlQueryError("SQL query must be a non-empty SELECT or WITH statement.")
    for word in words:
        upper = word.upper()
        if upper in _FORBIDDEN_KEYWORDS:
            raise SqlQueryError(f"SQL query is read-only; {upper} statements are blocked.")
    if words[0].upper() not in {"SELECT", "WITH"}:
        raise SqlQueryError("SQL query must start with SELECT or WITH.")
    return normalized


def compose_duckdb_query(source_sql: str, query: str) -> str:
    """Expose the current DuckDB relation as the table df for one read-only query."""

    normalized = validate_read_only_sql_query(query)
    tokens = list(_scan_tokens(normalized))
    first_kind, first_value, _first_start, first_end = tokens[0]
    if first_kind == "word" and first_value.upper() == "WITH":
        if len(tokens) > 1 and tokens[1][0] == "word" and tokens[1][1].upper() == "RECURSIVE":
            insert_at = tokens[1][3]
        else:
            insert_at = first_end
        return f"{normalized[:insert_at]} df AS ({source_sql}),{normalized[insert_at:]}"
    return f"WITH df AS ({source_sql}) {normalized}"
