from __future__ import annotations

from collections.abc import Mapping, Sequence
from inspect import signature
from typing import Any, Literal

from ..lookup import check_lookup_columns, lookup_duplicate_message
from ..pivot_longer import portable_pivot_longer_name_key
from ..pivot_wider import pivot_wider_key_value, portable_pivot_wider_name_key
from ._polars_exact_columns import _ow_polars_col, _ow_polars_columns
from .base import (
    INTERNAL_ROW_ID_PREFIX,
    EngineError,
    bound_column_name,
    infer_semantic_type,
)

_POLARS_EXPLODE_MAX_ROWS = 2_147_483_647


def _polars_localize_wall(values: Any, timezone: str, unit: Literal["ms", "us", "ns"]) -> Any:
    import polars as pl

    localized = values.dt.replace_time_zone(timezone, ambiguous="earliest", non_existent="null")
    probe = values.dt.offset_by("-1d").dt.replace_time_zone(timezone, ambiguous="earliest", non_existent="null")
    offset = probe.dt.base_utc_offset() + probe.dt.dst_offset()
    shifted = (values - offset.cast(pl.Duration(unit))).dt.replace_time_zone("UTC").dt.convert_time_zone(timezone)
    return pl.when(values.is_null()).then(None).otherwise(pl.coalesce(localized, shifted))


def _polars_extract_datetime_part(values: Any, dtype: Any, part: str) -> Any:
    import polars as pl

    if part in {"hour", "minute", "second"} and dtype == pl.Date:
        values = values.cast(pl.Datetime("us"))
    return getattr(values.dt, part)()


def _polars_truncate_datetime(values: Any, dtype: Any, part: str) -> Any:
    import polars as pl

    if dtype == pl.Date and part in {"hour", "minute"}:
        return values
    code = {
        "year": "1y",
        "month": "1mo",
        "week": "1w",
        "day": "1d",
        "hour": "1h",
        "minute": "1m",
    }[part]
    return values.dt.truncate(code)


def _polars_date_diff(start: Any, start_dtype: Any, end: Any, end_dtype: Any, unit: str) -> Any:
    import polars as pl

    start_aware = isinstance(start_dtype, pl.Datetime) and start_dtype.time_zone is not None
    end_aware = isinstance(end_dtype, pl.Datetime) and end_dtype.time_zone is not None
    if start_aware != end_aware:
        raise ValueError("Date difference requires matching timezone awareness.")
    if start_aware:
        start = start.dt.convert_time_zone("UTC").cast(pl.Datetime("us", "UTC"))
        end = end.dt.convert_time_zone("UTC").cast(pl.Datetime("us", "UTC"))
    else:
        start = start.cast(pl.Datetime("us"))
        end = end.cast(pl.Datetime("us"))
    divisor = {"day": 86_400_000_000.0, "hour": 3_600_000_000.0, "second": 1_000_000.0}[unit]
    return (end - start).dt.total_microseconds().cast(pl.Float64) / divisor


def _polars_date_add(values: Any, dtype: Any, amount: int, unit: str) -> Any:
    import polars as pl

    clock_seconds = {"hour": 3600, "minute": 60, "second": 1}.get(unit)
    if dtype == pl.Date:
        if clock_seconds is not None:
            return values.cast(pl.Datetime("us")) + pl.duration(seconds=amount * clock_seconds, time_unit="us")
        if amount == 0:
            return values
        if unit == "year":
            return values.dt.offset_by(f"{amount}y")
        if unit == "quarter":
            return values.dt.offset_by(f"{amount}q")
        if unit == "month":
            return values.dt.offset_by(f"{amount}mo")
        days = amount * (7 if unit == "week" else 1)
        return values.dt.offset_by(f"{days}d")
    unit_name = dtype.time_unit
    timezone = dtype.time_zone
    if clock_seconds is not None:
        return values + pl.duration(seconds=amount * clock_seconds, time_unit=unit_name)
    if amount == 0:
        return values
    wall = values.dt.replace_time_zone(None) if timezone is not None else values
    if unit == "year":
        shifted = wall.dt.offset_by(f"{amount}y")
    elif unit == "quarter":
        shifted = wall.dt.offset_by(f"{amount}q")
    elif unit == "month":
        shifted = wall.dt.offset_by(f"{amount}mo")
    else:
        days = amount * (7 if unit == "week" else 1)
        shifted = wall.dt.offset_by(f"{days}d")
    if timezone is not None:
        return _polars_localize_wall(shifted, timezone, unit_name)
    return shifted


def _polars_convert_timezone(values: Any, dtype: Any, target: str) -> Any:
    import polars as pl

    if not isinstance(dtype, pl.Datetime):
        raise ValueError("Timezone conversion requires a datetime column.")
    if dtype.time_zone is None:
        values = values.dt.replace_time_zone("UTC")
    return values.dt.convert_time_zone(target)


def _polars_slice_rows(
    frame: Any,
    mode: str,
    count: Any = None,
    percentage: Any = None,
    seed: Any = None,
    stratify_column: str | None = None,
) -> Any:
    import math

    import polars as pl

    if mode == "first":
        return frame.head(int(count))
    if mode == "last":
        return frame.tail(int(count))
    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    size = (
        int(frame.select(pl.len()).collect(engine="streaming").item())
        if isinstance(frame, pl.LazyFrame)
        else frame.height
    )
    target = min(int(count), size) if count is not None else min(size, math.ceil(size * percentage / 100))
    if target <= 0:
        return frame.head(0)
    if target >= size:
        return frame
    used = {name.casefold() for name in schema.names()}

    def unique(base: str) -> str:
        candidate = base
        while candidate.casefold() in used:
            candidate += "_"
        used.add(candidate.casefold())
        return candidate

    position = unique("__ow_slice_pos")
    key = unique("__ow_slice_key")
    indexed = frame.with_columns(pl.int_range(pl.len()).alias(position))
    x_expression = (((pl.col(position) + 1 + int(seed)) % 94906249) * 48271) % 94906249
    key_expression = (x_expression * x_expression) % 94906249
    if stratify_column is None:
        return (
            indexed.with_columns(key_expression.alias(key))
            .sort([key, position])
            .head(target)
            .sort(position)
            .drop([key, position])
        )
    quota_name = unique("__ow_slice_quota")
    size_name = unique("__ow_slice_size")
    first_name = unique("__ow_slice_first")
    counts = indexed.group_by(stratify_column, maintain_order=True).agg(
        pl.len().alias(size_name),
        pl.col(position).min().alias(first_name),
    )
    counts = counts.collect(engine="streaming") if isinstance(counts, pl.LazyFrame) else counts
    sizes = [int(value) for value in counts[size_name].to_list()]
    firsts = [int(value) for value in counts[first_name].to_list()]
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
    quota_frame = pl.DataFrame(
        {
            stratify_column: counts[stratify_column],
            quota_name: pl.Series(quotas, dtype=pl.Int64),
        }
    )
    if isinstance(indexed, pl.LazyFrame):
        joined = indexed.join(quota_frame.lazy(), on=stratify_column, how="left", nulls_equal=True)
    else:
        joined = indexed.join(quota_frame, on=stratify_column, how="left", nulls_equal=True)
    rank_name = unique("__ow_slice_rank")
    sort_name = unique("__ow_slice_sort")
    joined = joined.with_columns(key_expression.alias(key))
    joined = joined.with_columns((pl.col(key) * (size + 1) + pl.col(position)).alias(sort_name))
    joined = joined.with_columns(pl.col(sort_name).rank(method="ordinal").over(stratify_column).alias(rank_name))
    return (
        joined.filter(pl.col(rank_name) <= pl.col(quota_name))
        .sort(position)
        .drop([key, sort_name, rank_name, quota_name, position])
    )


def _polars_parquet_options(options: Mapping[str, Any]) -> dict[str, Any]:
    compression = options.get("compression")
    return {"compression": compression} if compression is not None else {}


def _polars_filter_literal(value: Any, dtype: Any, operator: str) -> Any:
    import polars as pl

    if isinstance(dtype, pl.Enum) and type(value) is int and 0 <= value < len(dtype.categories):
        value = dtype.categories[value]
    literal = pl.lit(value)
    if dtype is not None and not (
        isinstance(dtype, pl.Enum) and isinstance(value, str) and operator in {"equals", "notEquals"}
    ):
        literal = literal.cast(dtype)
    return literal


def _polars_filter_values(values: list[Any], dtype: Any) -> Any:
    import polars as pl

    selected = pl.Series(values)
    if isinstance(dtype, pl.Enum):
        if selected.dtype == pl.String:
            return selected.cast(dtype, strict=False).drop_nulls()
        if selected.dtype.is_integer() and all(0 <= value < len(dtype.categories) for value in selected):
            selected = dtype.categories.gather(selected)
    return selected.cast(dtype, strict=True)


def _polars_exact_filter(column: Any, dtype: Any, method: str, values: list[Any]) -> Any:
    from datetime import datetime, timezone
    from decimal import Decimal

    import polars as pl

    decimal = isinstance(dtype, pl.Decimal)

    def bounds(value: Any) -> tuple[int, bool, int, int]:
        if decimal:
            precision = dtype.precision or 38
            maximum = 10**precision - 1
            minimum = -maximum
            sign, digits, exponent = value.as_tuple()
            if not value:
                return 0, False, minimum, maximum
            integer_size = len(digits) + exponent + dtype.scale
            # Bound work by source precision, including short inputs with enormous exponents.
            if integer_size > precision:
                return minimum - 1 if sign else maximum + 1, False, minimum, maximum
            if integer_size <= 0:
                return -1 if sign else 0, True, minimum, maximum
            ticks = 0
            for digit in digits[:integer_size]:
                ticks = ticks * 10 + digit
            ticks *= 10 ** max(0, integer_size - len(digits))
            remainder = any(digits[integer_size:])
            return -ticks - remainder if sign else ticks, remainder, minimum, maximum
        delta = (
            value - datetime(1970, 1, 1, tzinfo=timezone.utc if value.tzinfo else None)
            if isinstance(value, datetime)
            else value
        )
        micros = (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds
        scale = {"ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[dtype.time_unit]
        floor, remainder = divmod(micros * scale, 1_000_000)
        return floor, remainder != 0, -(2**63), 2**63 - 1

    def decimal_value(ticks: int) -> Decimal:
        return Decimal((int(ticks < 0), tuple(map(int, str(abs(ticks)))), -dtype.scale))

    def literal(ticks: int) -> Any:
        value = pl.lit(decimal_value(ticks)) if decimal else pl.lit(ticks, dtype=pl.Int64)
        return value.cast(dtype, strict=True)

    if method == "isin":
        selected = []
        for value in values:
            ticks, remainder, minimum, maximum = bounds(value)
            if not remainder and minimum <= ticks <= maximum:
                selected.append(decimal_value(ticks) if decimal else value)
        return column.is_in(pl.Series(selected).cast(dtype, strict=True).implode()) if selected else pl.lit(False)
    if method == "between":
        return _polars_exact_filter(column, dtype, "gte", values[:1]) & _polars_exact_filter(
            column, dtype, "lte", values[1:]
        )
    floor, remainder, minimum, maximum = bounds(values[0])
    if method in {"equals", "notEquals"}:
        if remainder or not minimum <= floor <= maximum:
            return pl.lit(method == "notEquals")
        return column == literal(floor) if method == "equals" else column != literal(floor)
    if method in {"gt", "gte"}:
        bound = floor + (1 if method == "gt" else remainder != 0)
        if bound <= minimum or bound > maximum:
            return pl.lit(bound <= minimum)
        return column >= literal(bound)
    bound = floor - (method == "lt" and remainder == 0)
    if bound < minimum or bound >= maximum:
        return pl.lit(bound >= maximum)
    return column <= literal(bound)


def _polars_cast_target(dtype: str) -> tuple[str, Literal[False]]:
    return {
        "string": "String",
        "integer": "Int64",
        "float": "Float64",
        "boolean": "Boolean",
        "date": "Date",
        "datetime": "Datetime",
    }[dtype], False


def _polars_temporal_cast_expression(
    expression: Any, input_dtype: Any, target_dtype: Any, input_format: str | None = None
) -> Any:
    import polars as pl

    if input_format is not None:
        if input_dtype != pl.String:
            raise ValueError("Datetime input format requires a text column. Convert the column to Text first.")
        format, pattern, year_start = {
            "DD/MM/YYYY": ("%d/%m/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 6),
            "MM/DD/YYYY": ("%m/%d/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 6),
            "YYYY-MM-DD": ("%Y-%m-%d", r"[0-9]{4}-[0-9]{2}-[0-9]{2}", 0),
        }[input_format]
        valid = (
            (expression.str.len_bytes() == 10)
            & expression.str.contains("^" + pattern + "$")
            & (expression.str.slice(year_start, 4) != "0000")
        )
        return (
            pl.when(valid)
            .then(expression)
            .otherwise(None)
            .str.to_datetime(format=format, time_unit="us", strict=False, exact=True, cache=False)
            .alias(expression.meta.output_name())
        )
    if input_dtype.base_type() == pl.Datetime:
        if target_dtype == pl.Datetime:
            return expression
        if target_dtype == pl.Date:
            return expression.dt.date()
    if input_dtype == pl.String and target_dtype == pl.Datetime:

        def parse(format: str, *, aware: bool = False) -> Any:
            return expression.str.to_datetime(
                format=format, time_unit="us", time_zone="UTC" if aware else None, strict=False, exact=True
            )

        naive_formats = (
            "%Y-%m-%dT%H:%M:%S%.f",
            "%Y-%m-%dT%H:%M",
            "%Y-%m-%d %H:%M:%S%.f",
            "%Y-%m-%d %H:%M",
            "%Y-%m-%d",
        )
        aware_formats = (
            "%+",
            "%Y-%m-%dT%H:%M:%S%.f%#z",
            "%Y-%m-%dT%H:%M%#z",
            "%Y-%m-%d %H:%M:%S%.f%#z",
            "%Y-%m-%d %H:%M%#z",
        )
        naive = pl.coalesce([parse(format) for format in naive_formats])
        aware = pl.coalesce([parse(format, aware=True) for format in aware_formats]).is_not_null()
        checked_null = (
            pl.when(aware)
            .then(pl.lit("Timezone-aware text requires an explicit timezone conversion policy."))
            .otherwise(pl.lit(None, dtype=pl.String))
            .str.to_datetime(format="%Y-%m-%d", time_unit="us", strict=True, exact=True)
        )
        return pl.coalesce(checked_null, naive).alias(expression.meta.output_name())
    return expression.cast(target_dtype, strict=False)


def _polars_scalar_cast_expression(expression: Any, input_dtype: Any, target: str) -> Any:
    import polars as pl

    name = expression.meta.output_name()
    native = {"integer": pl.Int64, "float": pl.Float64, "boolean": pl.Boolean}[target]
    base = input_dtype.base_type()
    if base in {pl.String, pl.Categorical, pl.Enum}:
        text = expression.cast(pl.String).str.strip_chars(" \t\r\n")
        if target == "boolean":
            result = (
                pl.when(text.str.contains("^[Tt][Rr][Uu][Ee]$"))
                .then(pl.lit(True))
                .when(text.str.contains("^[Ff][Aa][Ll][Ss][Ee]$"))
                .then(pl.lit(False))
                .otherwise(pl.lit(None, dtype=pl.Boolean))
            )
        elif target == "float":
            number = r"^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$"
            parsed = pl.when(text.str.contains(number)).then(text).cast(pl.Float64, strict=False)
            result = pl.when(parsed.is_finite()).then(parsed)
        else:
            digits = text.str.strip_chars_start("+")
            result = pl.when(text.str.contains("^[+-]?[0-9]+$")).then(digits).cast(pl.Int64, strict=False)
        return result.alias(name)
    if base == pl.Boolean:
        return expression.cast(native)
    if base == pl.Decimal and target == "integer":
        whole = expression.cast(pl.String).str.extract("^(-?[0-9]+)", 1)
        return whole.cast(pl.Int64, strict=False).alias(name)
    if input_dtype.is_numeric():
        if target != "boolean":
            return expression.cast(native, strict=False)
        nonzero = expression != 0
        return (
            pl.when(expression.is_nan()).then(None).otherwise(nonzero) if input_dtype.is_float() else nonzero
        ).alias(name)
    raise ValueError("Convert type cannot turn values of this column type into the selected type.")


def _polars_explode_list(df: Any, column: str, *, max_rows: int = _POLARS_EXPLODE_MAX_ROWS) -> Any:
    import polars as pl

    def contains_object(dtype: Any) -> bool:
        if dtype == pl.Object:
            return True
        if isinstance(dtype, (pl.List, pl.Array)):
            return contains_object(dtype.inner)
        return isinstance(dtype, pl.Struct) and any(contains_object(field.dtype) for field in dtype.fields)

    lazy = isinstance(df, pl.LazyFrame)
    schema = df.collect_schema() if lazy else df.schema
    dtype = schema.get(column)
    if not isinstance(dtype, pl.List):
        raise ValueError("Explode List requires a current native List column; fixed Arrays are unsupported.")
    if contains_object(dtype):
        raise ValueError("Explode List does not support Object values inside the selected List.")
    # Admission and expansion use the same retained input, even for volatile lazy plans.
    retained = df.collect(engine="streaming") if lazy else df
    lengths = _ow_polars_col(retained, column).list.len().cast(pl.UInt64).fill_null(0)
    rows = retained.select(lengths.clip(lower_bound=1).sum()).item()
    if rows > max_rows:
        raise ValueError(f"Explode List would exceed the {max_rows:,}-row output capacity.")
    result = retained.lazy() if lazy else retained
    parameters = signature(type(result).explode).parameters
    options = {key: True for key in ("empty_as_null", "keep_nulls") if key in parameters}
    return result.explode(_ow_polars_columns(result, [column]), **options)


def _polars_extract_struct_fields(df: Any, column: str, fields: list[dict[str, str]]) -> Any:
    import polars as pl

    schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
    parent_dtype = schema.get(column)
    if not isinstance(parent_dtype, pl.Struct):
        raise ValueError("Extract Struct Fields requires a current native Struct column.")
    outputs = [field["newColumn"] for field in fields]
    selected = [field["field"] for field in fields]
    if not 1 <= len(fields) <= 64 or len(set(selected)) != len(selected):
        raise ValueError("Extract Struct Fields requires 1 to 64 distinct direct fields.")
    if len(set(outputs)) != len(outputs) or any(name in schema for name in outputs):
        raise ValueError("Extract Struct Fields would create duplicate column names.")
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in [column, *outputs]):
        raise ValueError("Extract Struct Fields cannot address private row-identity columns.")
    children = {field.name: field.dtype for field in parent_dtype.fields}
    for name in selected:
        if name not in children:
            raise ValueError("Extract Struct Fields requires exact current direct field names.")
        dtype = children[name]
        if not (
            dtype.is_integer()
            or dtype.is_float()
            or dtype.base_type()
            in {
                pl.String,
                pl.Categorical,
                pl.Enum,
                pl.Decimal,
                pl.Boolean,
                pl.Date,
                pl.Datetime,
                pl.Duration,
                pl.Binary,
            }
        ):
            raise ValueError("Extract Struct Fields supports only native scalar fields.")
    expression = _ow_polars_col(schema, column)
    names = selected
    if any(name == "*" or (name.startswith("^") and name.endswith("$")) for name in selected):
        # Native Struct field access expands selectors, including positional access.
        safe_names = {name: f"__ow_field_{index}" for index, name in enumerate(children)}
        expression = expression.struct.rename_fields(list(safe_names.values()))
        names = [safe_names[name] for name in selected]
    return df.with_columns(
        [expression.struct.field(name).alias(output) for name, output in zip(names, outputs, strict=True)]
    )


def _polars_require_pivot_output_names(existing_names: Sequence[str], outputs: Sequence[str]) -> None:
    keys = [portable_pivot_longer_name_key(name) for name in outputs]
    if len(set(keys)) != len(keys):
        raise EngineError("Pivot-longer output names must differ case-insensitively.")
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in outputs):
        raise EngineError("Pivot longer would create Open Wrangler's reserved private row-identity column.")
    existing = {portable_pivot_longer_name_key(name): name for name in existing_names}
    collisions = [existing[key] for key in keys if key in existing]
    if collisions:
        raise EngineError("Pivot longer would create duplicate column names: " + ", ".join(collisions))


def _polars_validate_pivot_wider(frame: Any, params: Mapping[str, Any]) -> tuple[list[str], list[str], list[str], Any]:
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    names_from = bound_column_name(params["namesFrom"], "pivotWider")
    values_from = bound_column_name(params["valuesFrom"], "pivotWider")
    output_values = [pivot_wider_key_value(output["key"], "pivotWider.outputs.key") for output in params["outputs"]]
    output_names = [str(output["name"]) for output in params["outputs"]]
    identifiers = [
        name
        for name in schema.names()
        if name not in {names_from, values_from} and not name.startswith(INTERNAL_ROW_ID_PREFIX)
    ]
    output_keys = [portable_pivot_wider_name_key(name) for name in output_names]
    existing = {portable_pivot_wider_name_key(name): name for name in identifiers}
    if len(set(output_keys)) != len(output_keys) or any(key in existing for key in output_keys):
        raise EngineError("Pivot wider would create duplicate column names.")
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in output_names):
        raise EngineError("Pivot wider would create Open Wrangler's reserved private row-identity column.")
    if schema[names_from].base_type() not in {pl.String, pl.Categorical, pl.Enum}:
        raise EngineError("Pivot-wider namesFrom must be a Polars text, categorical, or enum column.")
    allowed_base_types = {pl.String, pl.Categorical, pl.Enum, pl.Boolean, pl.Date, pl.Datetime, pl.Duration, pl.Binary}
    for identifier in identifiers:
        dtype = schema[identifier]
        if not (dtype.is_integer() or dtype.is_float() or dtype.base_type() in {*allowed_base_types, pl.Decimal}):
            raise EngineError(
                "Pivot wider identifier columns must use the portable group-key scalar family; "
                f"{identifier!r} is {str(dtype)!r}."
            )
    normalized = frame.with_columns(
        [
            _ow_polars_col(schema, identifier).fill_nan(None).alias(identifier)
            for identifier in identifiers
            if schema[identifier].is_float()
        ]
    )
    key_expression = _ow_polars_col(schema, names_from).cast(pl.String)
    invalid = normalized.filter(key_expression.is_null() | ~key_expression.is_in(output_values)).limit(1)
    invalid_eager = invalid.collect(engine="streaming") if isinstance(invalid, pl.LazyFrame) else invalid
    if invalid_eager.height:
        raise EngineError("Pivot wider namesFrom values must be present and match one declared typed key.")
    duplicates = normalized.select(
        pl.struct(_ow_polars_columns(normalized, [*identifiers, names_from])).is_duplicated().any()
    )
    duplicate_eager = duplicates.collect(engine="streaming") if isinstance(duplicates, pl.LazyFrame) else duplicates
    if duplicate_eager.item():
        raise EngineError("Pivot wider found duplicate identifier-and-key rows; aggregation is not supported.")
    return identifiers, output_values, output_names, normalized


_POLARS_TIME_UNIT_DIGITS = {"ms": 3, "us": 6, "ns": 9}


def _polars_duration_text(expression: Any, time_unit: str) -> Any:
    """Native text spelled like ``duration_display``: Python's timedelta text, with nanoseconds when they remain."""
    import polars as pl

    scale = 10 ** _POLARS_TIME_UNIT_DIGITS[time_unit]
    ticks = expression.cast(pl.Int64)
    # Integer // and % floor like Python's divmod, so a negative duration counts whole days down.
    days = ticks // (86_400 * scale)
    remainder = ticks % (86_400 * scale)
    seconds = remainder // scale
    fraction = remainder % scale

    def padded(value: Any, width: int) -> Any:
        return value.cast(pl.String).str.zfill(width)

    if scale == 1_000:
        fraction_text = padded(fraction * 1_000, 6)
    elif scale == 1_000_000:
        fraction_text = padded(fraction, 6)
    else:
        fraction_text = pl.when(fraction % 1_000 == 0).then(padded(fraction // 1_000, 6)).otherwise(padded(fraction, 9))
    return pl.concat_str(
        pl.when(days == 0)
        .then(pl.lit(""))
        .otherwise(pl.format("{} {}, ", days, pl.when(days.abs() == 1).then(pl.lit("day")).otherwise(pl.lit("days")))),
        (seconds // 3_600).cast(pl.String),
        pl.lit(":"),
        padded(seconds // 60 % 60, 2),
        pl.lit(":"),
        padded(seconds % 60, 2),
        pl.when(fraction == 0).then(pl.lit("")).otherwise(pl.lit(".") + fraction_text),
    )


def _polars_read_lookup(path, file_format):
    """Read a lookup file with Polars' own readers."""
    import polars as pl

    try:
        if file_format in ("csv", "tsv"):
            return pl.scan_csv(
                path,
                glob=False,
                raise_if_empty=False,
                separator="\t" if file_format == "tsv" else ",",
                encoding="utf8",
                quote_char='"',
                has_header=True,
            ).collect()
        if file_format == "parquet":
            return pl.scan_parquet(path, glob=False).collect()
        with open(path, "rb") as source:
            return pl.read_ndjson(source)
    except (OSError, pl.exceptions.PolarsError) as error:
        raise ValueError(f"Couldn't read the lookup file {path!r}: {error}") from error


def _polars_lookup_columns(df, lookup, keys, outputs):
    """Append looked-up columns to ``df``, keeping every row and its order.

    ``keys`` lists (column, lookup column) pairs and ``outputs`` (lookup column, new column) pairs. A key with a
    missing part never matches, and a complete key may appear in at most one lookup row.
    """
    import polars as pl

    schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
    needed = {name for _, name in keys} | {name for name, _ in outputs}
    check_lookup_columns(
        [(name, infer_semantic_type(str(dtype))) for name, dtype in lookup.schema.items() if name in needed],
        [(column, infer_semantic_type(str(schema[column])), name) for column, name in keys],
        outputs,
        list(schema.names()),
    )
    taken = set(schema.names())

    def private(stem):
        name = stem
        while name in taken:
            name += "_"
        taken.add(name)
        return name

    def common_type(left, right):
        if infer_semantic_type(str(left)) == "string":
            return pl.String
        if left == right or not (left.is_integer() and right.is_integer()):
            return None
        uint128 = getattr(pl, "UInt128", None)
        types = {left, right}
        if not (left.is_signed_integer() or right.is_signed_integer()):
            return uint128 if uint128 in types else pl.UInt64
        return pl.Int128 if types & {pl.UInt64, pl.Int128, uint128} else pl.Int64

    left_names, right_names, left_keys, right_keys = [], [], [], []
    for index, (column, name) in enumerate(keys):
        target = common_type(schema[column], lookup.schema[name])
        left_value = _ow_polars_col(schema, column)
        right_value = _ow_polars_col(lookup.schema, name)
        left_names.append(private(f"__ow_lookup_key_{index}"))
        right_names.append(private(f"__ow_lookup_match_{index}"))
        left_keys.append((left_value if target is None else left_value.cast(target)).alias(left_names[-1]))
        right_keys.append((right_value if target is None else right_value.cast(target)).alias(right_names[-1]))
    value_names = [private(f"__ow_lookup_value_{index}") for index in range(len(outputs))]
    right = lookup.select(
        right_keys
        + [
            _ow_polars_col(lookup.schema, name).alias(value)
            for (name, _), value in zip(outputs, value_names, strict=True)
        ]
    ).filter(pl.all_horizontal([pl.col(name).is_not_null() for name in right_names]))
    repeated = right.select(pl.struct(right_names).is_duplicated()).to_series()
    if repeated.any():
        row = right.row(repeated.arg_true()[0])
        raise ValueError(lookup_duplicate_message([name for _, name in keys], list(row[: len(keys)])))
    joined = df.with_columns(left_keys).join(
        right.lazy() if isinstance(df, pl.LazyFrame) else right,
        left_on=left_names,
        right_on=right_names,
        how="left",
        maintain_order="left",
        coalesce=True,
    )
    return joined.drop(left_names).rename(
        {value: new_column for value, (_, new_column) in zip(value_names, outputs, strict=True)}
    )


def _polars_has_temporal(dtype: Any) -> bool:
    import polars as pl

    if isinstance(dtype, (pl.Duration, pl.Datetime)):
        return True
    if isinstance(dtype, (pl.List, pl.Array)):
        return _polars_has_temporal(dtype.inner)
    return isinstance(dtype, pl.Struct) and any(_polars_has_temporal(field.dtype) for field in dtype.fields)
