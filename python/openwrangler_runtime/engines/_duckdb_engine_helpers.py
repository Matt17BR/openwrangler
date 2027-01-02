from __future__ import annotations

import os
import re
from collections.abc import Iterator, Sequence
from contextlib import contextmanager, suppress
from math import copysign
from pathlib import Path
from typing import Any, BinaryIO

from ..export_target import ExportWriterPath
from ..lookup import check_lookup_columns, lookup_duplicate_message
from ..parquet_durations import (
    ARROW_SCHEMA_KEY,
    ArrowType,
    arrow_decimal,
    arrow_duration,
    arrow_schema_metadata,
)
from ._duckdb_expressions import _ASCII_LOWER, _ASCII_UPPER
from ._duckdb_sql_primitives import (
    _duckdb_datetime_is_aware,
    _duckdb_float_text,
    _duckdb_interval_text,
    _duckdb_runtime_errors,
    _duckdb_timestamp_text,
    _is_float_type,
    _parquet_arrow_type,
    _parquet_temporal_condition,
    _quote_ident,
    _semantic_type,
    _sql_literal,
    _valid_predicate,
)
from .base import (
    EngineError,
    ExportOptions,
    FindQuery,
    _open_wrangler_replace_pattern,
)


def _compose_sql(source_sql: str, query: str) -> str:
    stripped = query.lstrip()
    if stripped.upper().startswith("WITH "):
        return f"WITH ow AS ({source_sql}\n), {stripped[5:]}"
    return f"WITH ow AS ({source_sql}\n) {query}"


def _json_reader_is_unavailable(error: Exception) -> bool:
    error_type = type(error)
    if error_type.__module__ not in {"_duckdb", "duckdb"}:
        return False

    headline = str(error).splitlines()[0].strip().casefold()
    if error_type.__name__ == "CatalogException":
        return headline.startswith(
            (
                "catalog error: table function with name read_json does not exist",
                "catalog error: table function with name read_json_auto does not exist",
            )
        )

    if error_type.__name__ not in {"HTTPException", "IOException", "InvalidInputException"}:
        return False

    return headline.startswith(
        (
            "extension autoloading error: an error occurred while trying to automatically install "
            "the required extension 'json'",
            "extension autoloading error: an error occurred while trying to automatically install "
            'the required extension "json"',
            "http error: failed to load extension 'json'",
            'http error: failed to load extension "json"',
            "io error: failed to load extension 'json'",
            'io error: failed to load extension "json"',
            "invalid input error: failed to load extension 'json'",
            'invalid input error: failed to load extension "json"',
        )
    )


def _ensure_duckdb_extension(connection: Any, extension: str, label: str) -> None:
    """Explicitly load one user-installed DuckDB extension without network installation."""

    loaded = None
    with suppress(Exception):
        loaded = connection.execute(
            "SELECT loaded FROM system.main.duckdb_extensions() WHERE extension_name = ?", [extension]
        ).fetchone()
    if loaded and loaded[0]:
        return
    try:
        connection.execute(f"LOAD {extension}")
    except _duckdb_runtime_errors() as error:
        raise EngineError(
            f"DuckDB support for {label} requires the installed {extension} extension in the selected "
            "Python environment. Install that DuckDB extension with your preferred DuckDB setup, then "
            "reopen the source. Open Wrangler does not download extensions."
        ) from error


def _sqlite_readonly_uri(absolute: Path) -> str:
    uri = absolute.as_uri()
    # On Windows, Path("//server/share/db.sqlite").as_uri() produces "file://server/share/db.sqlite",
    # which SQLite's URI parser rejects unless prefixed with four slashes ("file:////server/...").
    if uri.startswith("file://") and not uri.startswith("file:///"):
        uri = "file:////" + uri[len("file://") :]
    return f"{uri}?mode=ro"


def _validate_sqlite_table(path: str, table: str) -> None:
    """Check that one exact SQLite table or view exists using a read-only standard-library connection."""

    import sqlite3

    absolute = Path(path).expanduser().absolute()
    if not absolute.is_file():
        raise EngineError(f"SQLite database file is not available: {absolute.name}")
    if table.casefold().startswith("sqlite_"):
        raise EngineError("SQLite internal tables cannot be opened.")
    connection = None
    try:
        # A read-only SQLite URI verifies the exact table or view without
        # creating a journal, schema change, or lock write.
        connection = sqlite3.connect(_sqlite_readonly_uri(absolute), uri=True)
        connection.execute("PRAGMA query_only = ON")
        row = connection.execute(
            "SELECT type FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?", [table]
        ).fetchone()
    except EngineError:
        raise
    except (sqlite3.Error, *_duckdb_runtime_errors()) as error:
        raise EngineError(f"DuckDB could not read the SQLite database {absolute.name}: {error}") from error
    finally:
        if connection is not None:
            connection.close()
    if row is None:
        raise EngineError(f"SQLite table or view {table!r} is not available in {absolute.name}.")


@contextmanager
def _export_sink(path: str | os.PathLike[str]) -> Iterator[BinaryIO]:
    if isinstance(path, ExportWriterPath):
        with path.open_binary_writer() as writer:
            yield writer
        return
    with open(path, "wb") as writer:
        yield writer


def _write_relation_export(
    connection: Any,
    sql: str,
    path: str | os.PathLike[str],
    options: ExportOptions,
) -> None:
    """Write through a temporary relation that dies before connection close."""

    format_name = options["format"]
    path_string = os.fspath(path)
    relation: Any = None
    metadata: str | None = None
    try:
        relation = connection.sql(sql)
        if format_name == "jsonl":
            with _export_sink(path) as output:
                reader = connection.execute(f"SELECT to_json(export_row) AS line FROM ({sql}) AS export_row")
                while True:
                    rows = reader.fetchmany(4096)
                    if not rows:
                        break
                    for (line,) in rows:
                        output.write(str(line).encode("utf-8"))
                        output.write(b"\n")
            return
        if format_name == "xlsx":
            from ..export_helpers import write_xlsx_rows

            def relation_rows() -> Iterator[Sequence[Any]]:
                reader = connection.execute(sql)
                while True:
                    rows = reader.fetchmany(4096)
                    if not rows:
                        return
                    yield from rows

            with _export_sink(path) as output:
                write_xlsx_rows(output, [str(column) for column in relation.columns], relation_rows())
            return
        if format_name == "feather":
            try:
                import pyarrow.feather as feather
            except ImportError as error:
                raise EngineError(
                    "DuckDB Feather export requires PyArrow in the selected Python environment. "
                    "Install pyarrow, then try the export again."
                ) from error
            table = relation.to_arrow_table() if hasattr(relation, "to_arrow_table") else relation.fetch_arrow_table()
            with _export_sink(path) as sink:
                feather.write_feather(table, sink)
            return
        if format_name == "parquet":
            import duckdb

            # The 1.5.4 writer drops TIMETZ offsets; later supported writers normalize to UTC.
            parts = duckdb.__version__.split(".")
            release = (
                tuple(int(part) for part in parts)
                if len(parts) == 3 and all(part.isdecimal() for part in parts)
                else ()
            )
            utc_timetz_writer = False if release == (1, 5, 4) else True if release >= (1, 5, 5) else None
            expressions = []
            arrow_fields: list[tuple[str, ArrowType | None]] = []
            changed = False
            durations = False
            for name, dtype in zip(relation.columns, relation.types, strict=True):
                column = _quote_ident(name)
                arrow_fields.append((name, _parquet_arrow_type(dtype)))
                if dtype.id in {"hugeint", "uhugeint"}:
                    # DuckDB's Parquet writer otherwise stores these integers as doubles.
                    expressions.append(f"CAST({column} AS DECIMAL(38,0)) AS {column}")
                    arrow_fields[-1] = (name, arrow_decimal(38, 0))
                    changed = True
                elif dtype.id == "interval":
                    # Parquet INTERVAL refuses negative values and Pandas and Polars can't read it. Arrow writers store
                    # a duration as INT64 in its unit and mark it in ARROW:schema; a month has no fixed length.
                    months = (
                        f"system.main.datepart('month', {column}) != 0 OR system.main.datepart('year', {column}) != 0"
                    )
                    expressions.append(
                        f"CASE WHEN {months} THEN system.main.error('DuckDB Parquet export cannot preserve this "
                        f"temporal value. Convert it explicitly or export CSV.') "
                        f"ELSE system.main.epoch_us({column}) END AS {column}"
                    )
                    arrow_fields[-1] = (name, arrow_duration("us"))
                    changed = True
                    durations = True
                elif dtype.id == "time with time zone":
                    if utc_timetz_writer is None:
                        raise EngineError("DuckDB Parquet TIMETZ export requires a recognized stable DuckDB version.")
                    if not utc_timetz_writer:
                        # Preserve the legacy writer's already-correct UTC values, including 24:00.
                        expressions.append(
                            f"CASE WHEN datepart('timezone', {column}) != 0 THEN timezone('UTC', {column}) "
                            f"ELSE {column} END AS {column}"
                        )
                        changed = True
                    else:
                        expressions.append(column)
                else:
                    condition = _parquet_temporal_condition(column, dtype, utc_timetz_writer)
                    if condition:
                        expressions.append(
                            f"CASE WHEN ({condition}) THEN error('DuckDB Parquet export cannot preserve this "
                            f"temporal value. Convert it explicitly or export CSV.') ELSE {column} END AS {column}"
                        )
                        changed = True
                    else:
                        expressions.append(column)
            if changed:
                relation = relation.project(", ".join(expressions))
                sql = f"SELECT {', '.join(expressions)} FROM ({sql}) AS ow_export"
            known = [(name, arrow_type) for name, arrow_type in arrow_fields if arrow_type is not None]
            if durations and len(known) == len(arrow_fields):
                metadata = arrow_schema_metadata(known)
                if release >= (2, 0, 0):
                    # DuckDB 2+ marks zero-null top-level columns as Parquet required; keep them optional
                    # so readers like Polars agree with the nullable ARROW:schema metadata.
                    optional_columns = ", ".join(
                        f"CASE WHEN (SELECT FALSE) THEN NULL ELSE {_quote_ident(name)} END AS {_quote_ident(name)}"
                        for name in relation.columns
                    )
                    sql = f"SELECT {optional_columns} FROM ({sql}) AS ow_optional"
        elif any(dtype.id == "interval" for dtype in relation.types):
            relation = relation.project(
                ", ".join(
                    f"{_duckdb_interval_text(column)} AS {column}" if dtype.id == "interval" else column
                    for column, dtype in zip(map(_quote_ident, relation.columns), relation.types, strict=True)
                )
            )
        # The host has already reserved this exact inode. DuckDB's default
        # temporary-file publication would replace it before the host can
        # revalidate and commit the shared export transaction.
        if format_name == "csv":
            relation.write_csv(
                path_string,
                use_tmp_file=False,
                sep=options["delimiter"],
                quotechar=options["quoteChar"],
                escapechar=options["quoteChar"],
                encoding=options["encoding"],
                header=options["header"],
            )
        else:
            _write_parquet(connection, relation, sql, path_string, metadata, options.get("compression"))
    finally:
        relation = None


def _write_parquet(
    connection: Any,
    relation: Any,
    sql: str,
    destination: str,
    metadata: str | None,
    compression: Any,
) -> None:
    if metadata is None:
        if isinstance(compression, str):
            relation.write_parquet(destination, use_tmp_file=False, compression=compression)
        else:
            relation.write_parquet(destination, use_tmp_file=False)
        return
    compression_clause = f", COMPRESSION {compression.upper()}" if isinstance(compression, str) else ""
    connection.execute(
        f"COPY ({sql}) TO {_sql_literal(destination)} (FORMAT parquet, USE_TMP_FILE false{compression_clause}, "
        f"KV_METADATA {{{_sql_literal(ARROW_SCHEMA_KEY.decode('ascii'))}: {_sql_literal(metadata)}}})"
    )


def _duckdb_timestamp_ns_text(identifier: str) -> str:
    # A direct TIMESTAMP_NS text cast fails at some valid lower endpoints.
    # Floor to microseconds before formatting and append the exact remainder;
    # neither Python datetime boxing nor a native narrowing cast can do this.
    ticks = f"system.main.epoch_ns({identifier})"
    micros = (
        f'system.main.make_timestamp(system.main."-"(system.main."//"({ticks}, 1000), '
        f'CASE WHEN system.main."%"({ticks}, 1000) < 0 THEN 1 ELSE 0 END))'
    )
    remainder = f'system.main."%"(system.main."+"(system.main."%"({ticks}, 1000), 1000), 1000)'
    return (
        f"CASE WHEN system.main.isfinite({identifier}) THEN "
        f'CASE WHEN system.main."%"({ticks}, 1000000000) = 0 '
        f"THEN system.main.strftime({micros}, '%Y-%m-%dT%H:%M:%S') "
        'ELSE system.main."||"('
        f"system.main.strftime({micros}, '%Y-%m-%dT%H:%M:%S.%f'), "
        f'CASE WHEN system.main."%"({ticks}, 1000) = 0 '
        f"THEN '' ELSE system.main.lpad(CAST({remainder} AS VARCHAR), 3, '0') END) END "
        f"ELSE CAST({identifier} AS VARCHAR) END"
    )


def _duckdb_display_text(identifier: str, raw_type: str) -> str:
    """SQL text spelled like the published cell display."""
    if raw_type == "INTERVAL":
        return _duckdb_interval_text(identifier)
    if raw_type == "TIMESTAMP_NS":
        return _duckdb_timestamp_ns_text(identifier)
    if raw_type in {"TIMESTAMP", "TIMESTAMP_MS", "TIMESTAMP_S"} or _duckdb_datetime_is_aware(raw_type):
        return _duckdb_timestamp_text(identifier, _duckdb_datetime_is_aware(raw_type))
    if raw_type in {"FLOAT", "DOUBLE"}:
        text = f"CAST({identifier} AS VARCHAR)"
        if raw_type == "FLOAT":
            text = _duckdb_float_text(identifier)
        return (
            f"CASE WHEN system.main.isinf({identifier}) THEN "
            f"CASE WHEN {identifier} > 0 THEN 'Infinity' ELSE '-Infinity' END "
            f"ELSE {text} END"
        )
    if raw_type == "BOOLEAN":
        return f"CASE WHEN {identifier} THEN 'True' WHEN NOT {identifier} THEN 'False' END"
    if raw_type == "BLOB":
        return f"system.main.to_base64({identifier})"
    return f"CAST({identifier} AS VARCHAR)"


# Equal values of these types always share one display, so each distinct value can be spelled once.
_DUCKDB_FIND_DISTINCT_TYPES = frozenset(
    {
        "VARCHAR",
        "BOOLEAN",
        "TINYINT",
        "SMALLINT",
        "INTEGER",
        "BIGINT",
        "HUGEINT",
        "UTINYINT",
        "USMALLINT",
        "UINTEGER",
        "UBIGINT",
        "UHUGEINT",
        "FLOAT",
        "DOUBLE",
        "DATE",
        "TIMESTAMP",
        "TIMESTAMP_S",
        "TIMESTAMP_MS",
        "TIMESTAMP_NS",
        "INTERVAL",
    }
)
# Displays of these types are ASCII, where lower() is the same ASCII folding and much cheaper than translate().
_DUCKDB_FIND_ASCII_SEMANTIC_TYPES = frozenset(
    {"integer", "float", "decimal", "boolean", "date", "datetime", "duration"}
)


def _duckdb_find_text_match(identifier: str, raw_type: str, query: FindQuery) -> str:
    text = _duckdb_display_text(identifier, raw_type)
    semantic_type = _semantic_type(raw_type)
    if not query.match_case:
        text = (
            f"system.main.lower({text})"
            if semantic_type in _DUCKDB_FIND_ASCII_SEMANTIC_TYPES
            else f"system.main.translate({text}, {_sql_literal(_ASCII_UPPER)}, {_sql_literal(_ASCII_LOWER)})"
        )
    datetime = semantic_type == "datetime"
    if datetime:
        text = f"system.main.replace({text}, {_sql_literal('T' if query.match_case else 't')}, ' ')"
    needle = _sql_literal(query.needle(datetime=datetime))
    match = f"{text} = {needle}" if query.whole_cell else f"system.main.contains({text}, {needle})"
    return f"({_valid_predicate(identifier, raw_type)} AND {match})"


def _duckdb_find_match(identifier: str, raw_type: str, query: FindQuery) -> str | None:
    """SQL marking the rows of ``ow`` whose displayed cell text matches ``query``, or None when no row can match."""
    semantic_type = _semantic_type(raw_type)
    if query.whole_cell and (semantic_type == "integer" or raw_type.strip().upper() == "DOUBLE"):
        number = query.whole_cell_number(semantic_type)
        if number is None:
            return None
        # TRY_CAST gives NULL for an integer outside the column's type, which no row equals.
        match = f"{identifier} = TRY_CAST({_sql_literal(repr(number))} AS {raw_type})"
        if isinstance(number, float) and number == 0:
            # Equality merges signed zeros, which the grid spells as 0.0 and -0.0.
            sign = f"system.main.signbit({identifier})"
            match = f"({match} AND {sign if copysign(1.0, number) < 0 else f'NOT {sign}'})"
        return match
    if not (
        raw_type in _DUCKDB_FIND_DISTINCT_TYPES
        or raw_type.startswith("DECIMAL(")
        or _duckdb_datetime_is_aware(raw_type)
    ):
        return _duckdb_find_text_match(identifier, raw_type, query)
    value = _quote_ident("value")
    floating = _is_float_type(raw_type)
    labelled = _duckdb_find_text_match(value, raw_type, query) + (f" AND {value} <> 0" if floating else "")
    # The LIMIT keeps DuckDB from pushing the label filter below DISTINCT, which would spell every row.
    match = (
        f"{identifier} IN (SELECT {value} FROM (SELECT DISTINCT {identifier} AS {value} FROM ow "
        f"LIMIT {2**63 - 1}) AS ow_distinct WHERE {labelled})"
    )
    if floating:
        # DISTINCT merges signed zeros, which the grid spells as 0.0 and -0.0.
        positive, negative = query.label_matches(["0.0", "-0.0"])
        if positive or negative:
            sign = f"system.main.signbit({identifier})"
            zero = "TRUE" if positive and negative else sign if negative else f"NOT {sign}"
            match = f"CASE WHEN {identifier} = 0 THEN {zero} ELSE {match} END"
    return match


def _duckdb_replace_matches_sql(value, raw_type, column, pattern, replacement, whole_cell, text):
    """SQL for Replace in one column: the new text of ``value`` (NULL when it doesn't change), its value converted
    from the ``text`` column, and the checks naming each text the column's type refuses."""

    def literal(item):
        return "'" + item.replace("'", "''") + "'"

    upper = raw_type.upper()
    bounds = {
        "TINYINT": (-(2**7), 2**7 - 1),
        "SMALLINT": (-(2**15), 2**15 - 1),
        "INTEGER": (-(2**31), 2**31 - 1),
        "BIGINT": (-(2**63), 2**63 - 1),
        "HUGEINT": (-(2**127), 2**127 - 1),
        "UTINYINT": (0, 2**8 - 1),
        "USMALLINT": (0, 2**16 - 1),
        "UINTEGER": (0, 2**32 - 1),
        "UBIGINT": (0, 2**64 - 1),
        "UHUGEINT": (0, 2**128 - 1),
    }
    fraction_digits = {
        "TIMESTAMP_S": 0,
        "TIMESTAMP_MS": 3,
        "TIMESTAMP": 6,
        "TIMESTAMP_NS": 9,
        "TIMESTAMP WITH TIME ZONE": 6,
    }
    decimal = re.fullmatch(r"DECIMAL\((\d+),\s*(\d+)\)", upper)
    if not (
        upper in {"VARCHAR", "UUID", "BOOLEAN", "FLOAT", "DOUBLE", "DATE"}
        or upper in bounds
        or upper in fraction_digits
        or decimal
        or upper.startswith("ENUM(")
    ):
        raise ValueError(f"Replace can't write text back into {raw_type} column {column!r}.")
    label = value if upper == "VARCHAR" else _duckdb_display_text(value, raw_type)
    if upper == "TIMESTAMP WITH TIME ZONE":
        # The grid shows UTC whatever the TimeZone of the connection running the generated code.
        wall = _duckdb_timestamp_text(f"system.main.timezone('UTC', {value})", False)
        label = (
            f"CASE WHEN system.main.isfinite({value}) THEN system.main.concat({wall}, '+00:00') "
            f"ELSE CAST({value} AS VARCHAR) END"
        )
    if upper in {"FLOAT", "DOUBLE"}:
        label = f"CASE WHEN system.main.isnan({value}) THEN NULL ELSE {label} END"
    if whole_cell:
        changed = (
            f"CASE WHEN system.main.regexp_full_match({label}, {literal(pattern)}) THEN {literal(replacement)} END"
        )
    else:
        rewrite = literal(replacement.replace("\\", "\\\\"))
        changed = (
            f"CASE WHEN system.main.regexp_matches({label}, {literal(pattern)}) "
            f"THEN system.main.regexp_replace({label}, {literal(pattern)}, {rewrite}, 'g') END"
        )
    changed = f"CASE WHEN ({changed}) IS DISTINCT FROM ({label}) THEN {changed} END"

    problems = []
    if upper == "BOOLEAN":
        typed = f"CASE system.main.lower({text}) WHEN 'true' THEN TRUE WHEN 'false' THEN FALSE END"
        problems.append((f"{typed} IS NULL", "True or False"))
    elif upper in bounds:
        typed = f"TRY_CAST({text} AS {upper})"
        low, high = bounds[upper]
        problems.append((f"NOT system.main.regexp_full_match({text}, '[+-]?[0-9]+')", "a whole number"))
        problems.append((f"{typed} IS NULL", f"a whole number from {low} to {high}"))
    elif upper in {"FLOAT", "DOUBLE"}:
        typed = f"TRY_CAST({text} AS {upper})"
        number = r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf(?:inity)?|nan)"
        problems.append((f"NOT system.main.regexp_full_match({text}, {literal(number)})", "a number"))
        overflow = f"system.main.isinf({typed}) AND NOT system.main.contains(system.main.lower({text}), 'inf')"
        problems.append((overflow, "a number this column can store"))
    elif decimal:
        precision, scale = int(decimal.group(1)), int(decimal.group(2))
        typed = f"TRY_CAST({text} AS {upper})"
        grammar = r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)"
        problems.append((f"NOT system.main.regexp_full_match({text}, {literal(grammar)})", "a decimal number"))
        places = literal(r"\.[0-9]{" + str(scale) + r"}[0-9]*[1-9]")
        problems.append(
            (f"system.main.regexp_matches({text}, {places})", f"a decimal number with at most {scale} decimal places")
        )
        problems.append((f"{typed} IS NULL", f"a decimal number with at most {precision} digits"))
    elif upper == "DATE":
        shaped = f"system.main.regexp_full_match({text}, '[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}')"
        typed = f"TRY_CAST(CASE WHEN {shaped} THEN {text} END AS DATE)"
        problems.append((f"{typed} IS NULL", "a date like 2024-01-31"))
    elif upper in fraction_digits:
        grammar = (
            r"^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?)?"
            r"(Z|[+-][0-9]{2}:[0-9]{2})?$"
        )
        parts = (
            f"system.main.regexp_extract({text}, {literal(grammar)}, "
            "['date', 'hour', 'minute', 'second', 'fraction', 'offset'])"
        )

        def part(name, default=""):
            field = f"system.main.struct_extract({parts}, '{name}')"
            return f"COALESCE(system.main.nullif({field}, ''), '{default}')" if default else field

        digits = fraction_digits[upper]
        fraction = f"system.main.rpad({part('fraction')}, 9, '0')"
        canonical = (
            f"system.main.concat({part('date')}, ' ', {part('hour', '00')}, ':', {part('minute', '00')}, ':', "
            f"{part('second', '00')}, '.', " + (fraction if digits == 9 else f"system.main.left({fraction}, 6)") + ")"
        )
        offset = part("offset")
        problems.append((f"{part('date')} = ''", "a date and time like 2024-01-31T09:30:00"))
        extra = literal("^[0-9]{" + str(digits) + "}[0-9]*[1-9]")
        problems.append(
            (
                f"system.main.regexp_matches({fraction}, {extra})",
                f"a time with at most {digits} decimal places" if digits else "a time in whole seconds",
            )
        )
        if upper == "TIMESTAMP WITH TIME ZONE":
            problems.append((f"{offset} = ''", "a date and time with a UTC offset such as +00:00"))
            zone = f"CASE WHEN {offset} = 'Z' THEN '+00:00' ELSE {offset} END"
            typed = f"TRY_CAST(system.main.concat({canonical}, {zone}) AS TIMESTAMPTZ)"
        else:
            problems.append((f"{offset} <> ''", "a date and time without a UTC offset"))
            typed = f"TRY_CAST({canonical} AS {'TIMESTAMP_NS' if digits == 9 else 'TIMESTAMP'})"
            if digits < 6:
                typed = f"CAST({typed} AS {upper})"
        problems.append((f"{typed} IS NULL", "a valid date and time"))
    elif upper.startswith("ENUM("):
        typed = f"TRY_CAST({text} AS {raw_type})"
        problems.append((f"{typed} IS NULL", "one of the column's categories"))
    elif upper == "UUID":
        typed = f"TRY_CAST({text} AS UUID)"
        problems.append((f"{typed} IS NULL", "a UUID like 123e4567-e89b-12d3-a456-426614174000"))
    else:
        typed = text
    return changed, typed, problems


def _duckdb_lookup_columns(frame, columns, types, path, lookup_sql, keys, outputs, relation, rows, order=None):
    """Append looked-up columns to ``frame``, keeping every row and its order.

    ``lookup_sql`` is a table expression reading the lookup data, ``keys`` lists (column, lookup column) pairs and
    ``outputs`` (lookup column, new column) pairs. ``relation`` composes SQL over ``ow`` into a new relation and
    ``rows`` fetches a query's rows. ``order`` names a column that already ascends in row order; without it the rows
    are numbered first, which is slower. A key with a missing part never matches, and a complete key may appear in
    at most one lookup row.
    """

    def ident(name):
        return '"' + name.replace('"', '""') + '"'

    try:
        described = relation(frame, "SELECT * FROM " + lookup_sql + " AS ow_lookup LIMIT 0")
    except _duckdb_runtime_errors() as error:
        raise ValueError(f"Couldn't read the lookup file {path!r}: {error}") from error
    lookup_columns = [(str(name), str(kind)) for name, kind in zip(described.columns, described.types, strict=True)]
    needed = {name for _, name in keys} | {name for name, _ in outputs}
    check_lookup_columns(
        [(name, _semantic_type(kind)) for name, kind in lookup_columns if name in needed],
        [(column, _semantic_type(types[columns.index(column)]), name) for column, name in keys],
        outputs,
        columns,
    )
    lookup_types = dict(lookup_columns)
    numbered = order is None
    if numbered:
        folded = {name.casefold() for name in columns}
        order = "__ow_lookup_order"
        while order.casefold() in folded:
            order += "_"
    matches, conditions, present = [], [], []
    for index, (column, name) in enumerate(keys):
        left_type, right_type = types[columns.index(column)], lookup_types[name]
        left, right = "ow_lookup_left." + ident(column), ident(name)
        if _semantic_type(left_type) == "string":
            left, right = "CAST(" + left + " AS VARCHAR)", "CAST(" + right + " AS VARCHAR)"
        elif left_type != right_type and _semantic_type(left_type) == "integer":
            pair = (left_type.upper(), right_type.upper())
            target = "UHUGEINT" if "UHUGEINT" in pair and all(item.startswith("U") for item in pair) else "HUGEINT"
            left, right = "CAST(" + left + " AS " + target + ")", "CAST(" + right + " AS " + target + ")"
        match = ident("__ow_lookup_match_" + str(index))
        matches.append(right + " AS " + match)
        present.append(right + " IS NOT NULL")
        conditions.append(left + " = ow_lookup_right." + match)
    values = [
        ident(name) + " AS " + ident("__ow_lookup_value_" + str(index)) for index, (name, _) in enumerate(outputs)
    ]
    lookup_rows = (
        "SELECT " + ", ".join(matches + values) + " FROM " + lookup_sql + " AS ow_lookup WHERE " + " AND ".join(present)
    )
    match_names = ", ".join(ident("__ow_lookup_match_" + str(index)) for index in range(len(keys)))
    repeated = rows(
        frame,
        "SELECT " + match_names + " FROM (SELECT *, system.main.count(*) OVER (PARTITION BY " + match_names + ") "
        "AS ow_lookup_count FROM (SELECT *, system.main.row_number() OVER () AS ow_lookup_row FROM ("
        + lookup_rows
        + ") AS ow_lookup_rows) AS ow_lookup_numbered) AS ow_lookup_counted WHERE ow_lookup_count > 1 "
        "ORDER BY ow_lookup_row LIMIT 1",
    )
    if repeated:
        raise ValueError(lookup_duplicate_message([name for _, name in keys], list(repeated[0])))
    added = ", ".join(
        "ow_lookup_right." + ident("__ow_lookup_value_" + str(index)) + " AS " + ident(new_column)
        for index, (_, new_column) in enumerate(outputs)
    )
    if numbered:
        left = "ow_lookup_left.* EXCLUDE (" + ident(order) + ")"
        source = "(SELECT *, system.main.row_number() OVER () AS " + ident(order) + " FROM ow)"
    else:
        left, source = "ow_lookup_left.*", "ow"
    return relation(
        frame,
        "SELECT "
        + left
        + ", "
        + added
        + " FROM "
        + source
        + " AS ow_lookup_left LEFT JOIN ("
        + lookup_rows
        + ") AS ow_lookup_right ON "
        + " AND ".join(conditions)
        + " ORDER BY ow_lookup_left."
        + ident(order),
    )


def _duckdb_replace_matches(
    frame, columns, types, column, find, match_case, replacement, whole_cell, row, relation, rows
):
    """Replace the text Find matches in one column's cells, then convert each new text back to the column's type.

    ``relation`` composes SQL over ``ow`` into a new relation and ``rows`` fetches a query's rows. Distinct values
    are checked before any row changes, so a refused text names itself instead of failing during a later read.
    """

    def ident(name):
        return '"' + name.replace('"', '""') + '"'

    raw_type = types[columns.index(column)]
    upper = raw_type.upper()
    pattern = _open_wrangler_replace_pattern(find, match_case, upper.startswith("TIMESTAMP"))
    value = ident(column)
    folded = {name.casefold() for name in columns}
    text_name = "__ow_replace_text"
    while text_name.casefold() in folded:
        text_name += "_"
    text = ident(text_name)
    if row is not None:
        height = rows(frame, "SELECT system.main.count(*) FROM ow")[0][0]
        if not 0 <= row < height:
            raise ValueError(f"Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.")
        distinct = (
            f"SELECT {value} AS value FROM (SELECT {value}, row_number() OVER () AS __ow_position FROM ow) "
            f"AS ow_numbered WHERE __ow_position = {row + 1}"
        )
    elif upper in {"FLOAT", "DOUBLE"}:
        # DISTINCT merges signed zeros, which the grid spells as 0.0 and -0.0.
        distinct = (
            f"SELECT DISTINCT {value} AS value FROM ow WHERE NOT ({value} = 0) UNION ALL "
            f"SELECT CASE WHEN negative THEN CAST('-0.0' AS {upper}) ELSE CAST(0 AS {upper}) END FROM "
            f"(SELECT DISTINCT system.main.signbit({value}) AS negative FROM ow WHERE {value} = 0) AS ow_zeros"
        )
    else:
        distinct = f"SELECT DISTINCT {value} AS value FROM ow"
    changed, typed, problems = _duckdb_replace_matches_sql(
        '"value"', raw_type, column, pattern, replacement, whole_cell, text
    )
    if problems:
        problem = " ".join(f"WHEN {condition} THEN {index}" for index, (condition, _) in enumerate(problems))
        # The LIMIT keeps DuckDB from pushing the check below DISTINCT, which would spell every row.
        refused = rows(
            frame,
            f"SELECT {text}, problem FROM (SELECT {text}, CASE {problem} END AS problem FROM "
            f"(SELECT {changed} AS {text} FROM (SELECT * FROM ({distinct}) AS ow_distinct LIMIT {2**63 - 1}) "
            f"AS ow_values) AS ow_changes WHERE {text} IS NOT NULL) AS ow_checked "
            "WHERE problem IS NOT NULL ORDER BY problem LIMIT 1",
        )
        if refused:
            raise ValueError(
                f"Replacing in {column!r} gives {refused[0][0]!r}, which isn't {problems[refused[0][1]][1]}."
            )
    changed, typed, _ = _duckdb_replace_matches_sql(value, raw_type, column, pattern, replacement, whole_cell, text)
    if row is not None:
        changed = f"CASE WHEN row_number() OVER () = {row + 1} THEN {changed} END"
    frame = relation(frame, f"SELECT *, {changed} AS {text} FROM ow")
    return relation(
        frame,
        f"SELECT * EXCLUDE ({text}) REPLACE (CASE WHEN {text} IS NULL THEN {value} ELSE {typed} END AS {value}) "
        "FROM ow",
    )


def _relation_first_row(relation: Any) -> tuple[Any, ...] | None:
    rows = relation.limit(1).fetchall()
    return rows[0] if rows else None
