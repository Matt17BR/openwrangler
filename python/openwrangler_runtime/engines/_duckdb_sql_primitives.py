from __future__ import annotations

import os
import re
from collections.abc import Iterable, Sequence
from datetime import date, datetime, timedelta
from decimal import Decimal
from functools import cache
from glob import escape as escape_glob
from math import inf, isfinite, isinf, isnan, nextafter
from pathlib import Path
from typing import Any

from ..parquet_durations import (
    ARROW_BINARY,
    ARROW_BOOL,
    ARROW_DATE,
    ARROW_SCHEMA_KEY,
    ARROW_UTF8,
    MAX_ARROW_SCHEMA_BYTES,
    ArrowType,
    arrow_decimal,
    arrow_duration_units,
    arrow_float,
    arrow_integer,
    arrow_list,
    arrow_struct,
    arrow_time,
    arrow_timestamp,
)
from ..pivot_longer import portable_pivot_longer_name_key
from .base import (
    INTERNAL_ROW_ID_PREFIX,
    EngineError,
    ensure_output_columns_available,
    is_internal_row_id_label,
    narrow_float_cell,
    normalize_cell,
    numeric_histogram_bin_count,
    numeric_histogram_edges,
    numeric_visualization_from_bin_counts,
)

_DUCKDB_DECIMAL_TYPE = re.compile(r"^DECIMAL\((\d+),\s*(\d+)\)$", re.IGNORECASE)


def _literal_file_path(path: str) -> str:
    if os.name == "nt":
        if any(character in Path(path).anchor for character in "*?["):
            raise EngineError("DuckDB cannot read a Windows drive or share containing glob characters.")
        return escape_glob(path)
    if "\\" in path and any(character in path for character in "*?["):
        raise EngineError("DuckDB cannot read a Unix path containing both backslashes and glob characters.")
    if path.startswith("/"):
        # DuckDB takes the first absolute component literally and only globs its tail.
        end = path.find("/", len(path) - len(path.lstrip("/")))
        if end < 0:
            return path
        return path[:end] + escape_glob(path[end:])
    return escape_glob(path)


def _duckdb_cast_target(dtype: str) -> str:
    return {
        "string": "VARCHAR",
        "integer": "BIGINT",
        "float": "DOUBLE",
        "boolean": "BOOLEAN",
        "date": "DATE",
        "datetime": "TIMESTAMP",
    }[dtype]


@cache
def _duckdb_runtime_errors() -> tuple[type[Exception], ...]:
    import duckdb

    return (duckdb.Error, OSError, ValueError, RuntimeError)


def _duckdb_slice_key_expression(position_sql: str, seed: int) -> str:
    x = f"((((CAST({position_sql} AS BIGINT) + {seed}) % 94906249) * 48271) % 94906249)"
    return f"(({x} * {x}) % 94906249)"


def _slice_row_quotas(sizes: list[int], firsts: list[int], target: int, size: int) -> list[int]:
    quotas = [0] * len(sizes)
    remainders = [0] * len(sizes)
    assigned = 0
    for group, group_size in enumerate(sizes):
        share = target * group_size
        quotas[group] = share // size
        remainders[group] = share % size
        assigned += quotas[group]
    order = sorted(range(len(sizes)), key=lambda group: (-remainders[group], firsts[group]))
    for group in order[: target - assigned]:
        quotas[group] += 1
    return quotas


def _parquet_temporal_condition(
    expression: str,
    dtype: Any,
    utc_timetz_writer: bool | None,
    depth: int = 0,
    map_key: bool = False,
) -> str | None:
    """Reject lossy leaves without reconstructing the original nested value."""

    from duckdb.sqltypes import DuckDBPyType

    if dtype.id in {"hugeint", "uhugeint"}:
        raise EngineError(
            "DuckDB Parquet export cannot preserve nested 128-bit integers. Convert them explicitly or export CSV."
        )
    if dtype.id == "interval":
        # These parts recover only the stored micros component, without folding in months or days.
        micros = (
            f"(datepart('hour', {expression}) * 3600000000 + "
            f"datepart('minute', {expression}) * 60000000 + datepart('microsecond', {expression}))"
        )
        return f"datepart('microsecond', {expression}) % 1000 != 0 OR {micros} > 4294967295000"
    if dtype.id == "time with time zone":
        if utc_timetz_writer is None:
            raise EngineError("DuckDB Parquet TIMETZ export requires a recognized stable DuckDB version.")
        if map_key and utc_timetz_writer:
            return f"{expression} IS DISTINCT FROM timezone('UTC', {expression})"
        if map_key or not utc_timetz_writer:
            return f"datepart('timezone', {expression}) != 0"
        return None
    if dtype.id not in {"list", "array", "struct", "map", "union"}:
        return None
    children = [(name, child) for name, child in dtype.children if isinstance(child, DuckDBPyType)]
    item = _quote_ident(f"_ow_nested_{depth}")
    if dtype.id in {"list", "array"}:
        condition = _parquet_temporal_condition(item, children[0][1], utc_timetz_writer, depth + 1, map_key)
        return f"list_bool_or(list_transform({expression}, lambda {item}: ({condition})))" if condition else None
    conditions = []
    for name, child in children:
        if dtype.id == "map":
            condition = _parquet_temporal_condition(item, child, utc_timetz_writer, depth + 1, map_key or name == "key")
            if condition:
                values = f"map_{'keys' if name == 'key' else 'values'}({expression})"
                conditions.append(f"list_bool_or(list_transform({values}, lambda {item}: ({condition})))")
        else:
            field = (
                f"{'union_extract' if dtype.id == 'union' else 'struct_extract'}({expression}, {_sql_literal(name)})"
            )
            condition = _parquet_temporal_condition(field, child, utc_timetz_writer, depth + 1, map_key)
            if condition:
                conditions.append(f"({condition})")
    return " OR ".join(conditions) or None


# DuckDB's Parquet writer stores these types as the Arrow type that pyarrow and Polars read back.
_PARQUET_ARROW_TYPES: dict[str, ArrowType] = {
    "boolean": ARROW_BOOL,
    **{
        name: arrow_integer(bits, signed)
        for name, bits, signed in (
            ("tinyint", 8, True),
            ("smallint", 16, True),
            ("integer", 32, True),
            ("bigint", 64, True),
            ("utinyint", 8, False),
            ("usmallint", 16, False),
            ("uinteger", 32, False),
            ("ubigint", 64, False),
        )
    },
    "float": arrow_float(32),
    "double": arrow_float(64),
    "enum": ARROW_UTF8,
    "blob": ARROW_BINARY,
    "date": ARROW_DATE,
    "time": arrow_time("us"),
    "time with time zone": arrow_time("us"),
    "timestamp_s": arrow_timestamp("us"),
    "timestamp": arrow_timestamp("us"),
    "timestamp_ms": arrow_timestamp("ms"),
    "timestamp_ns": arrow_timestamp("ns"),
    "timestamp with time zone": arrow_timestamp("us", "UTC"),
}


def _parquet_arrow_type(dtype: Any) -> ArrowType | None:
    """The Arrow type of DuckDB's Parquet column for ``dtype``, or ``None`` when its Arrow reading isn't known."""

    from duckdb.sqltypes import DuckDBPyType

    if dtype.id == "varchar":
        # JSON shares the VARCHAR id and is stored as a JSON Parquet column.
        return ARROW_UTF8 if str(dtype) == "VARCHAR" else None
    if dtype.id == "decimal":
        parameters = dict(dtype.children)
        return arrow_decimal(int(parameters["precision"]), int(parameters["scale"]))
    if dtype.id in {"list", "array"}:
        child = _parquet_arrow_type(dtype.children[0][1])
        return None if child is None else arrow_list(child)
    if dtype.id == "struct":
        fields = []
        for name, child in dtype.children:
            arrow_type = _parquet_arrow_type(child) if isinstance(child, DuckDBPyType) else None
            if arrow_type is None:
                return None
            fields.append((str(name), arrow_type))
        return arrow_struct(fields)
    return _PARQUET_ARROW_TYPES.get(dtype.id)


def _duckdb_timestamp_text(identifier: str, aware: bool) -> str:
    micros = f"system.main.epoch_us({identifier})"
    text = (
        f'CASE WHEN system.main."%"({micros}, 1000000) = 0 '
        f"THEN system.main.strftime({identifier}, '%Y-%m-%dT%H:%M:%S') "
        f"ELSE system.main.strftime({identifier}, '%Y-%m-%dT%H:%M:%S.%f') END"
    )
    if aware:
        # Whole-hour offsets need Python's minutes, as in +00:00.
        offset = f"system.main.regexp_replace(system.main.strftime({identifier}, '%z'), '^([+-][0-9]{{2}})$', '\\1:00')"
        text = f'system.main."||"({text}, {offset})'
    return f"CASE WHEN system.main.isfinite({identifier}) THEN {text} ELSE CAST({identifier} AS VARCHAR) END"


def _duckdb_float_text(identifier: str) -> str:
    """Single-precision text with the shortest digits that read back, spelled like a double."""
    wide = f"CAST({identifier} AS DOUBLE)"
    exponent = f"CAST(system.main.floor(system.main.log10(system.main.abs({wide}))) AS INTEGER)"

    def scale(value: str, power: str, up: bool) -> str:
        # Powers of ten are exact only when positive, so negative scales divide instead.
        grow, shrink = ("*", "/") if up else ("/", "*")
        return (
            f'CASE WHEN {power} >= 0 THEN system.main."{grow}"({value}, system.main.pow(10, {power})) '
            f'ELSE system.main."{shrink}"({value}, system.main.pow(10, system.main."-"({power}))) END'
        )

    def candidates(width: int) -> tuple[str, str]:
        power = f'system.main."-"({exponent}, {width - 1})'
        scaled = scale(wide, power, up=False)
        nearest = f"system.main.round_even({scaled}, 0)"
        # Beside a power of two the nearest digits can miss while the neighbor across the value reads back.
        across = f'system.main."+"({nearest}, system.main.sign(system.main."-"({scaled}, {nearest})))'
        return scale(nearest, power, up=True), scale(across, power, up=True)

    def reads_back(candidate: str) -> str:
        return f"TRY_CAST({candidate} AS FLOAT) = {identifier}"

    def shortest(low: int, high: int) -> str:
        # A width that reads back makes every wider width read back too.
        if low == high:
            nearest, across = candidates(low)
            return f"CASE WHEN {reads_back(nearest)} THEN CAST({nearest} AS VARCHAR) ELSE CAST({across} AS VARCHAR) END"
        middle = (low + high) // 2
        nearest, across = candidates(middle)
        return (
            f"CASE WHEN {reads_back(nearest)} OR {reads_back(across)} "
            f"THEN {shortest(low, middle)} ELSE {shortest(middle + 1, high)} END"
        )

    return f"CASE WHEN {identifier} = 0 THEN CAST({wide} AS VARCHAR) ELSE {shortest(1, 9)} END"


def _duckdb_interval_text(identifier: str) -> str:
    """SQL text spelled like ``duration_display`` for the Python timedelta a DuckDB interval fetches as."""
    # Fetching counts a month as 30 days; HUGEINT holds every interval's microseconds exactly.
    total = (
        f"((CAST(system.main.datepart('year', {identifier}) AS HUGEINT) * 12 "
        f"+ system.main.datepart('month', {identifier})) * 30 + system.main.datepart('day', {identifier})) "
        f"* 86400000000 + CAST(system.main.datepart('hour', {identifier}) AS HUGEINT) * 3600000000 "
        f"+ system.main.datepart('minute', {identifier}) * 60000000 "
        f"+ system.main.datepart('microsecond', {identifier})"
    )
    # DuckDB's % keeps the dividend's sign, so the clock starts from the floored day.
    clock = f"((({total}) % 86400000000 + 86400000000) % 86400000000)"
    days = f"((({total}) - {clock}) // 86400000000)"
    seconds = f"({clock} // 1000000)"
    fraction = f"({clock} % 1000000)"
    return (
        f"CASE WHEN {days} = 0 THEN '' WHEN {days} IN (1, -1) THEN CAST({days} AS VARCHAR) || ' day, ' "
        f"ELSE CAST({days} AS VARCHAR) || ' days, ' END "
        f"|| CAST({seconds} // 3600 AS VARCHAR) "
        f"|| ':' || system.main.lpad(CAST({seconds} // 60 % 60 AS VARCHAR), 2, '0') "
        f"|| ':' || system.main.lpad(CAST({seconds} % 60 AS VARCHAR), 2, '0') "
        f"|| CASE WHEN {fraction} = 0 THEN '' ELSE '.' || system.main.lpad(CAST({fraction} AS VARCHAR), 6, '0') END"
    )


_DURATION_MICROSECONDS = {
    "s": "system.main.to_microseconds({} * 1000000)",
    "ms": "system.main.to_microseconds({} * 1000)",
    "us": "system.main.to_microseconds({})",
    "ns": "system.main.to_microseconds({} // 1000)",
}


def _parquet_duration_replacements(connection: Any, path: str) -> str:
    """The ``* REPLACE`` list reading a Parquet file's Arrow Duration columns as INTERVAL, or ``""`` for none.

    Arrow writers store durations as plain INT64 values. Nanoseconds truncate toward zero to microseconds, as DuckDB
    casts TIMESTAMP_NS to TIMESTAMP.
    """
    literal = _sql_literal(_literal_file_path(path))
    metadata_rows = connection.execute(
        f"SELECT value FROM system.main.parquet_kv_metadata({literal}) WHERE key = ? "
        f"AND system.main.octet_length(value) <= {MAX_ARROW_SCHEMA_BYTES}",
        [ARROW_SCHEMA_KEY],
    ).fetchall()
    metadata = metadata_rows[0] if metadata_rows else None
    if metadata is None:
        return ""
    described = connection.sql(f"SELECT * FROM system.main.read_parquet({literal}) LIMIT 0")
    names = [str(name) for name in described.columns]
    units = arrow_duration_units(bytes(metadata[0]), names)
    return ", ".join(
        f"{_DURATION_MICROSECONDS[units[name]].format(_quote_ident(name))} AS {_quote_ident(name)}"
        for name, kind in zip(names, described.types, strict=True)
        if name in units and str(kind) == "BIGINT"
    )


def _duckdb_query_cell(value: Any, raw_type: str, map_cardinality: int | None = None) -> dict[str, Any]:
    if map_cardinality is not None and len(value) != map_cardinality:
        raise EngineError("DuckDB Map entries cannot remain distinct when converted for display.")
    if raw_type == "FLOAT":
        return narrow_float_cell(value)
    if raw_type != "TIMESTAMP_NS" or value is None:
        return normalize_cell(value)
    return {"kind": "datetime", "raw": value, "display": value, "isNull": False, "isNaN": False}


def _duckdb_struct_field_projection(columns: list[str], types: Any, column: str, fields: list[dict[str, str]]) -> str:
    from typing import cast

    from duckdb import sqltype
    from duckdb.sqltypes import DuckDBPyType

    if column not in columns:
        raise ValueError("Extract Struct Fields requires a current native Struct column.")
    dtype = sqltype(str(types[columns.index(column)]))
    if dtype.id != "struct":
        raise ValueError("Extract Struct Fields requires a current native Struct column.")
    selected = [field["field"] for field in fields]
    outputs = [field["newColumn"] for field in fields]
    if not 1 <= len(fields) <= 64 or len(set(selected)) != len(selected):
        raise ValueError("Extract Struct Fields requires 1 to 64 distinct direct fields.")
    keys = [name.casefold() for name in outputs]
    if len(set(keys)) != len(keys) or set(keys).intersection(name.casefold() for name in columns):
        raise ValueError("Extract Struct Fields would create duplicate DuckDB column names.")
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in [column, *outputs]):
        raise ValueError("Extract Struct Fields cannot address private row-identity columns.")
    children = cast(dict[str, DuckDBPyType], dict(dtype.children))
    for name in selected:
        if name not in children:
            raise ValueError("Extract Struct Fields requires exact current direct field names.")
        if children[name].id not in {
            "tinyint",
            "smallint",
            "integer",
            "bigint",
            "hugeint",
            "utinyint",
            "usmallint",
            "uinteger",
            "ubigint",
            "uhugeint",
            "float",
            "double",
            "decimal",
            "varchar",
            "enum",
            "uuid",
            "boolean",
            "date",
            "timestamp",
            "timestamp_s",
            "timestamp_ms",
            "timestamp_ns",
            "timestamp with time zone",
            "interval",
            "blob",
            "bit",
        }:
            raise ValueError("Extract Struct Fields supports only native scalar fields.")
    projections = ["*"]
    for name, output in zip(selected, outputs, strict=True):
        literal = "'" + name.replace("'", "''") + "'"
        projections.append(f"system.main.struct_extract({_quote_ident(column)}, {literal}) AS {_quote_ident(output)}")
    return ", ".join(projections)


def _quote_ident(value: Any) -> str:
    return '"' + str(value).replace('"', '""') + '"'


def _identifier_list(values: Iterable[Any]) -> str:
    return ", ".join(_quote_ident(value) for value in values)


def _sql_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if isnan(value):
            return "CAST('NaN' AS DOUBLE)"
        if isinf(value):
            return "CAST('-Infinity' AS DOUBLE)" if value < 0 else "CAST('Infinity' AS DOUBLE)"
        return repr(value)
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime):
        timestamp_type = "TIMESTAMPTZ" if value.tzinfo is not None and value.utcoffset() is not None else "TIMESTAMP"
        return f"{timestamp_type} {_sql_literal(value.isoformat(sep=' '))}"
    if isinstance(value, date):
        return f"DATE {_sql_literal(value.isoformat())}"
    if isinstance(value, timedelta):
        return f"INTERVAL {_sql_literal(_timedelta_seconds_text(value) + ' seconds')}"
    if isinstance(value, bytes):
        return f"system.main.from_hex({_sql_literal(value.hex())})"
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(_sql_literal(item) for item in value) + "]"
    text = str(value)
    if "\0" in text:
        return f"system.main.decode(system.main.from_hex('{text.encode('utf-8').hex()}'))"
    text = text.replace("'", "''")
    return f"'{text}'"


def _duckdb_decimal_literal(value: Any) -> str:
    decimal_value = value if isinstance(value, Decimal) else Decimal(value)
    fixed = format(decimal_value, "f")
    exponent = decimal_value.as_tuple().exponent
    if not isinstance(exponent, int):
        raise ValueError("Decimal replacement must be finite")
    scale = max(-exponent, 0)
    return f"CAST({_sql_literal(fixed)} AS DECIMAL(38, {scale}))"


def _duckdb_decimal_spec(raw_type: str) -> tuple[int, int]:
    match = _DUCKDB_DECIMAL_TYPE.fullmatch(raw_type.strip())
    if match is None:
        raise EngineError(f"DuckDB decimal type has no portable precision and scale: {raw_type}")
    return int(match.group(1)), int(match.group(2))


def _duckdb_datetime_is_aware(raw_type: str) -> bool:
    normalized = raw_type.upper().replace("_", " ")
    return "WITH TIME ZONE" in normalized or "TIMESTAMPTZ" in normalized


def _duckdb_temporal_cast_expression(
    column: str, raw_type: str, target_type: str, input_format: str | None = None
) -> str:
    if input_format is not None:
        if raw_type != "VARCHAR":
            raise ValueError("Datetime input format requires a text column. Convert the column to Text first.")
        format, pattern, year_start = {
            "DD/MM/YYYY": ("%d/%m/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 7),
            "MM/DD/YYYY": ("%m/%d/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 7),
            "YYYY-MM-DD": ("%Y-%m-%d", r"[0-9]{4}-[0-9]{2}-[0-9]{2}", 1),
        }[input_format]
        return (
            f"system.main.try_strptime(CASE WHEN system.main.regexp_full_match({column}, '{pattern}') "
            f"AND system.main.substr({column}, {year_start}, 4) <> '0000' THEN {column} END, '{format}')"
        )
    if target_type == "TIMESTAMP" and _semantic_type(raw_type) == "datetime":
        return column
    native_cast = f"try_cast({column} AS {target_type})"
    if target_type != "DATE" or raw_type != "TIMESTAMP_NS":
        return native_cast
    ticks = f"system.main.epoch_ns({column})"
    days = f"({ticks} // 86400000000000) - CASE WHEN {ticks} % 86400000000000 < 0 THEN 1 ELSE 0 END"
    return (
        f"CASE WHEN system.main.isfinite({column}) "
        f"THEN DATE '1970-01-01' + CAST(({days}) AS INTEGER) ELSE {native_cast} END"
    )


def _duckdb_scalar_cast_expression(column: str, raw_type: str, target: str) -> str:
    semantic_type = _semantic_type(raw_type)
    native = {"integer": "BIGINT", "float": "DOUBLE", "boolean": "BOOLEAN"}[target]
    if semantic_type == "string":
        whitespace = "system.main.concat(' ', system.main.chr(9), system.main.chr(13), system.main.chr(10))"
        text = f"system.main.trim(CAST({column} AS VARCHAR), {whitespace})"
        if target == "boolean":
            return (
                f"CASE WHEN system.main.regexp_full_match({text}, '[Tt][Rr][Uu][Ee]') THEN true "
                f"WHEN system.main.regexp_full_match({text}, '[Ff][Aa][Ll][Ss][Ee]') THEN false END"
            )
        pattern = "[+-]?[0-9]+" if target == "integer" else r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"
        parsed = f"try_cast(CASE WHEN system.main.regexp_full_match({text}, '{pattern}') THEN {text} END AS {native})"
        return parsed if target == "integer" else f"CASE WHEN system.main.isfinite({parsed}) THEN {parsed} END"
    if semantic_type == "boolean":
        return f"CAST({column} AS {native})"
    if semantic_type not in {"integer", "float", "decimal"}:
        raise ValueError("Convert type cannot turn values of this column type into the selected type.")
    if target == "boolean":
        if semantic_type == "float":
            return f"CASE WHEN system.main.isnan({column}) THEN NULL ELSE {column} <> 0 END"
        return f"{column} <> 0"
    if target == "integer" and semantic_type != "integer":
        return f"try_cast(system.main.trunc({column}) AS BIGINT)"
    return f"try_cast({column} AS {native})"


def _duckdb_datetime_format_expression(column: str, raw_type: str, format_literal: str) -> str:
    if raw_type == "TIMESTAMP_NS":
        # The native nanosecond formatter rejects some lower endpoints that
        # remain exactly representable by the existing microsecond formatter.
        return (
            f"CASE WHEN system.main.epoch_ns({column}) % 1000 = 0 "
            f"THEN strftime(try_cast({column} AS TIMESTAMP), {format_literal}) "
            f"ELSE strftime({column}, {format_literal}) END"
        )
    value = column if _semantic_type(raw_type) in {"date", "datetime"} else f"try_cast({column} AS TIMESTAMP)"
    return f"strftime({value}, {format_literal})"


def _timedelta_seconds_text(value: timedelta) -> str:
    total_microseconds = ((value.days * 86_400) + value.seconds) * 1_000_000 + value.microseconds
    sign = "-" if total_microseconds < 0 else ""
    whole_seconds, microseconds = divmod(abs(total_microseconds), 1_000_000)
    if microseconds == 0:
        return f"{sign}{whole_seconds}"
    fraction = f"{microseconds:06d}".rstrip("0")
    return f"{sign}{whole_seconds}.{fraction}"


def _semantic_type(raw_type: str) -> str:
    lowered = raw_type.lower()
    if re.search(r"\[\d*\]$", lowered):
        return "list"
    lowered = lowered.split("(", 1)[0]
    if lowered.startswith(("list", "array")):
        return "list"
    if lowered.startswith(("struct", "map", "union")):
        return "struct"
    integer_tokens = (
        "tinyint",
        "smallint",
        "integer",
        "bigint",
        "hugeint",
        "utinyint",
        "usmallint",
        "uinteger",
        "ubigint",
    )
    if any(token in lowered for token in integer_tokens):
        return "integer"
    if "decimal" in lowered:
        return "decimal"
    if any(token in lowered for token in ("float", "double", "real")):
        return "float"
    if "bool" in lowered:
        return "boolean"
    if "timestamp" in lowered:
        return "datetime"
    if lowered == "date":
        return "date"
    if "interval" in lowered:
        return "duration"
    if lowered in {"blob", "bit"}:
        return "binary"
    if any(token in lowered for token in ("varchar", "char", "enum", "uuid")):
        return "string"
    return "unknown"


def _duckdb_pivot_wider_identifier_expression(name: str, raw_type: str) -> str:
    semantic_type = _semantic_type(raw_type)
    if semantic_type not in {
        "string",
        "integer",
        "float",
        "decimal",
        "boolean",
        "datetime",
        "date",
        "duration",
        "binary",
    }:
        raise EngineError(
            "Pivot wider identifier columns must use the portable group-key scalar family; "
            f"{name!r} is {semantic_type!r}."
        )
    identifier = _quote_ident(name)
    grouped = _case_sensitive_group_value(identifier, raw_type)
    return f"CASE WHEN {_valid_predicate(identifier, raw_type)} THEN {grouped} ELSE NULL END"


def _is_float_type(raw_type: str) -> bool:
    return raw_type.strip().lower() in {"float", "double", "real"}


def _is_integer_type(raw_type: str) -> bool:
    return _semantic_type(raw_type) == "integer"


def _case_sensitive_group_value(identifier: str, raw_type: str) -> str:
    """Return a collation-free value for public exact grouping semantics."""
    lowered = raw_type.strip().lower()
    if lowered in {"varchar", "char"} or lowered.startswith(("varchar(", "char(")):
        return f"encode({identifier})"
    return identifier


def _nan_predicate(identifier: str, raw_type: str) -> str:
    return f"({identifier} IS NOT NULL AND system.main.isnan({identifier}))" if _is_float_type(raw_type) else "FALSE"


def _valid_predicate(identifier: str, raw_type: str) -> str:
    if _is_float_type(raw_type):
        return f"({identifier} IS NOT NULL AND NOT system.main.isnan({identifier}))"
    return f"{identifier} IS NOT NULL"


def _finite_predicate(identifier: str, raw_type: str) -> str:
    if _is_float_type(raw_type):
        return f"({identifier} IS NOT NULL AND system.main.isfinite({identifier}))"
    return f"{identifier} IS NOT NULL"


def _duckdb_interpolation_coordinate_projection(
    identifier: str,
    raw_type: str,
    minimum: str,
) -> tuple[str, str]:
    semantic_type = _semantic_type(raw_type)
    if semantic_type == "float":
        return f"CAST({identifier} AS DOUBLE)", "TRUE"
    if semantic_type == "integer":
        exact = f"(CAST({identifier} AS HUGEINT) - CAST({minimum} AS HUGEINT))"
        projected = f"CAST({exact} AS DOUBLE)"
        return projected, f"CAST({projected} AS HUGEINT) = {exact}"
    if semantic_type == "decimal":
        exact = f"({identifier} - {minimum})"
        projected = f"CAST({exact} AS DOUBLE)"
        return projected, f"CAST({projected} AS {raw_type}) = {exact}"
    if semantic_type == "date":
        exact = f"date_diff('day', {minimum}, {identifier})"
    elif raw_type.strip().lower().startswith("timestamp_ns"):
        exact = f"(epoch_ns({identifier}) - epoch_ns({minimum}))"
    else:
        exact = f"date_diff('microsecond', {minimum}, {identifier})"
    projected = f"CAST({exact} AS DOUBLE)"
    return projected, f"CAST({projected} AS BIGINT) = {exact}"


def _numeric_histogram_plan(
    identifier: str,
    raw_type: str,
    *,
    minimum: Any,
    maximum: Any,
    finite_count: int,
    distinct_count: int,
) -> tuple[dict[str, Any] | None, float, float, list[str], int | None]:
    finite = _finite_predicate(identifier, raw_type)
    bin_count = numeric_histogram_bin_count(finite_count, distinct_count)
    minimum_float = _finite_float(minimum)
    maximum_float = _finite_float(maximum)
    edges = numeric_histogram_edges(minimum_float, maximum_float, bin_count)
    if minimum_float is None or maximum_float is None or not edges:
        return {"kind": "numeric", "bins": []}, 0.0, 0.0, [], None
    if minimum_float == maximum_float:
        return (
            numeric_visualization_from_bin_counts(
                minimum_float,
                maximum_float,
                [finite_count],
            ),
            minimum_float,
            maximum_float,
            [],
            None,
        )

    numeric_value = f"CAST({identifier} AS DOUBLE)"
    # DuckDB's native histogram uses right-closed upper bounds. Move each
    # internal edge down by one DuckDB DOUBLE so it matches the existing
    # left-closed/right-open bins, then read the bounded counts in map order.
    # Adjacent extreme floats can collapse those boundaries; keep the exact
    # predicate fallback for that case.
    boundaries = tuple([nextafter(edge, -inf) for edge in edges[1:-1]] + [maximum_float])
    if all(left < right for left, right in zip(boundaries, boundaries[1:], strict=False)):
        boundary_sql = ", ".join(
            [
                f"system.main.nextafter(CAST({_sql_literal(edge)} AS DOUBLE), CAST('-Infinity' AS DOUBLE))"
                for edge in edges[1:-1]
            ]
            + [f"CAST({_sql_literal(maximum_float)} AS DOUBLE)"]
        )
        return (
            None,
            minimum_float,
            maximum_float,
            [
                f"system.main.map_values(system.main.histogram({numeric_value}, [{boundary_sql}]) "
                f"FILTER (WHERE {finite}))"
            ],
            len(boundaries),
        )

    count_expressions = []
    for bin_index in range(bin_count):
        if bin_index == 0:
            interval = f"{numeric_value} < {_sql_literal(edges[1])}"
        elif bin_index == bin_count - 1:
            interval = f"{numeric_value} >= {_sql_literal(edges[bin_index])}"
        else:
            interval = (
                f"{numeric_value} >= {_sql_literal(edges[bin_index])} "
                f"AND {numeric_value} < {_sql_literal(edges[bin_index + 1])}"
            )
        count_expressions.append(f"system.main.count(*) FILTER (WHERE {finite} AND ({interval}))")
    return None, minimum_float, maximum_float, count_expressions, None


def _numeric_histogram_counts(values: Sequence[Any], native_bin_count: int | None) -> list[Any]:
    if native_bin_count is None:
        return list(values)
    if len(values) != 1 or not isinstance(values[0], list) or len(values[0]) < native_bin_count:
        raise EngineError("DuckDB returned an invalid numeric histogram.")
    counts = [int(count or 0) for count in values[0][:native_bin_count]]
    counts[-1] += sum(int(count or 0) for count in values[0][native_bin_count:])
    return counts


def _finite_float(value: Any) -> float | None:
    try:
        result = None if value is None else float(value)
        return result if result is None or isfinite(result) else None
    except (TypeError, ValueError, OverflowError):
        return None


def _duckdb_numeric_zero(semantic_type: str, raw_type: str) -> int | float | Decimal:
    if semantic_type == "integer":
        return 0
    if semantic_type == "decimal":
        match = _DUCKDB_DECIMAL_TYPE.fullmatch(raw_type)
        scale = int(match.group(2)) if match is not None else 0
        return Decimal((0, (0,), -scale))
    return 0.0


def _unique_internal(existing: Iterable[str], base: str) -> str:
    names = {str(name).casefold() for name in existing}
    candidate = base
    index = 0
    while candidate.casefold() in names:
        index += 1
        candidate = f"{base}_{index}"
    return candidate


def _ensure_duckdb_output_columns_available(existing: Iterable[Any], generated: Iterable[Any], operation: str) -> None:
    existing_names = [str(name) for name in existing]
    generated_names = [str(name) for name in generated]
    ensure_output_columns_available(existing_names, generated_names, operation)
    existing_folded = {name.casefold() for name in existing_names}
    generated_by_fold: dict[str, str] = {}
    collisions: set[str] = set()
    for name in generated_names:
        folded = name.casefold()
        if folded in existing_folded:
            collisions.add(name)
        previous = generated_by_fold.get(folded)
        if previous is not None:
            collisions.update((previous, name))
        else:
            generated_by_fold[folded] = name
    if collisions:
        raise EngineError(
            f"{operation} would create DuckDB column names that differ only by case: "
            f"{', '.join(sorted(collisions))}. Choose distinct output names."
        )


def _ensure_duckdb_pivot_output_columns_available(existing: Iterable[Any], generated: Iterable[Any]) -> None:
    existing_names = [str(name) for name in existing]
    generated_names = [str(name) for name in generated]
    if any(is_internal_row_id_label(name) for name in generated_names):
        raise EngineError("Pivot longer would create Open Wrangler's reserved private row-identity column.")
    existing_by_key = {portable_pivot_longer_name_key(name): name for name in existing_names}
    generated_by_key: dict[str, str] = {}
    collisions: set[str] = set()
    for name in generated_names:
        key = portable_pivot_longer_name_key(name)
        if key in existing_by_key:
            collisions.update((existing_by_key[key], name))
        previous = generated_by_key.get(key)
        if previous is not None:
            collisions.update((previous, name))
        generated_by_key[key] = name
    if collisions:
        raise EngineError("Pivot longer would create duplicate column names: " + ", ".join(sorted(collisions)))
    _ensure_duckdb_output_columns_available(existing_names, generated_names, "Pivot longer")
