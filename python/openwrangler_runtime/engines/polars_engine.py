from __future__ import annotations

import os
import re
import time
import weakref
from collections.abc import Iterable, Mapping, Sequence
from contextlib import nullcontext, suppress
from decimal import Decimal
from importlib import import_module
from importlib.util import find_spec
from inspect import signature
from math import copysign, isfinite
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Any, Literal, cast

from ..custom_code_output import append_custom_code_output, capture_custom_code_output, custom_code_error_message
from ..custom_code_scope import (
    execute_custom_code,
)
from ..datasets import DatasetError, resolve_dataset
from ..export_target import ExportWriterPath
from ..expression_ir import expression_node_type as _expression_node_type
from ..live_page_payload import LIVE_PAGE_TEXT_CHARACTER_LIMIT
from ..local_sources import (
    ARROW_IPC_EXTENSIONS,
    LocalSourceError,
    redact_remote_text,
    remote_source_options,
    resolve_lakehouse,
)
from ..lookup import check_lookup_columns, lookup_duplicate_message
from ..operations import formula_scalar_value, formula_terms
from ..pivot_longer import (
    PivotLongerContractError,
    checked_pivot_longer_row_count,
    portable_pivot_longer_name_key,
)
from ..pivot_wider import pivot_wider_key_value, portable_pivot_wider_name_key
from ..portable_regex import (
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
    portable_regex_contract,
)
from ..progress import active_request_id, check_request_cancelled, report_progress
from ..sql_query import SqlQueryError, validate_read_only_sql_query
from ._binning_helpers import bin_column_values as _bin_column_values
from ._polars_append_helpers import append_rows as _polars_append_rows
from ._polars_directional_fill_helpers import _ow_polars_fill_missing_directional
from ._polars_exact_columns import _ow_polars_col, _ow_polars_columns
from ._polars_interpolation_helpers import (
    _ow_polars_fill_missing_linear_interpolation as _polars_fill_missing_linear_interpolation,
)
from ._polars_join_helpers import join_rows as _polars_join_rows
from ._polars_min_max_helpers import _ow_polars_min_max_scale as _polars_min_max_scale
from ._polars_round_helpers import _open_wrangler_round_exact as _polars_round_exact
from ._polars_window_helpers import window_function as _polars_window_function
from .base import (
    DEFAULT_STRIP_CHARACTERS,
    INTERNAL_ROW_ID_PREFIX,
    VIEW_COMPARABLE_TYPES,
    DataFrameEngine,
    EngineCapabilities,
    EngineError,
    ExportOptions,
    FindQuery,
    PageColumnProjection,
    SessionDataShape,
    SummaryColumnProjection,
    _open_wrangler_replace_pattern,
    bound_column_name,
    categorical_visualization,
    coerce_typed_view_value,
    counted_value,
    datetime_visualization,
    decimal_at_scale,
    decode_fill_replacement,
    duration_display,
    duration_seconds_raw,
    ensure_encoded_result_fits,
    ensure_output_columns_available,
    exact_decimal_median,
    exact_integer_median,
    infer_semantic_type,
    narrow_float_cell,
    normalize_cell,
    normalize_page_projection,
    normalize_summary_projection,
    normalized_numeric_sum,
    numeric_histogram_bin_count,
    numeric_histogram_edges,
    numeric_visualization_from_bin_counts,
    require_datetime_fill_awareness,
    resolve_excel_sheet_selector,
    selected_bound_columns,
    typed_cell_selection_value,
    validate_view_predicate_operator,
)

_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_ASCII_LOWER_REPLACEMENTS = dict(zip(_ASCII_UPPER, _ASCII_LOWER, strict=True))
_PORTABLE_INTEGER_MAX = 10**38 - 1
_PORTABLE_INTEGER_MIN = -_PORTABLE_INTEGER_MAX
_POLARS_INTEGER_LIMB_BASE = 10**9
_POLARS_INTEGER_LIMB_COUNT = 5
_POLARS_EXPLODE_MAX_ROWS = 2_147_483_647
# Longer sorted lazy views read later pages by stored row IDs; shorter ones sort again cheaply.
_POLARS_STORED_ORDER_ROWS = 100_000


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


def _polars_explode_list(df: Any, column: str) -> Any:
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
    if rows > _POLARS_EXPLODE_MAX_ROWS:
        raise ValueError(f"Explode List would exceed the {_POLARS_EXPLODE_MAX_ROWS:,}-row output capacity.")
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


def _polars_query_text(expression: Any, dtype: Any) -> Any:
    import polars as pl

    if isinstance(dtype, pl.Duration):
        return _polars_duration_text(expression, dtype.time_unit)
    if isinstance(dtype, pl.Datetime):
        format_text = f"%Y-%m-%dT%H:%M:%S%.{_POLARS_TIME_UNIT_DIGITS[dtype.time_unit]}f" + (
            "%::z" if dtype.time_zone else ""
        )
        text = expression.dt.to_string(format_text)
        if dtype.time_zone:
            text = text.str.replace(r"([+-]\d{2}:\d{2}):00$", "${1}")
        return text
    return expression.cast(pl.String)


def _polars_display_text(expression: Any, dtype: Any) -> Any:
    """Native text spelled exactly like the published cell display."""
    import polars as pl

    text = _polars_query_text(expression, dtype)
    if isinstance(dtype, pl.Datetime):
        # Whole seconds drop the fraction; others keep six digits unless nanoseconds remain.
        digits = _POLARS_TIME_UNIT_DIGITS[dtype.time_unit]
        text = text.str.replace(r"\." + "0" * digits, "")
        if digits == 3:
            text = text.str.replace(r"\.(\d{3})", ".${1}000")
        elif digits == 9:
            text = text.str.replace(r"\.(\d{6})000", ".${1}")
    elif dtype.is_float():
        # Python writes 1e-05 and 1e-06 in exponent form and positions every value below 1e16.
        text = text.str.replace(r"e([+-])(\d)$", "e${1}0${2}")
        for zeros in (4, 5):
            exponent = f"e-0{zeros + 1}"
            text = text.str.replace(rf"^(-?)0\.0{{{zeros}}}([1-9])$", "${1}${2}" + exponent)
            text = text.str.replace(rf"^(-?)0\.0{{{zeros}}}([1-9])(\d+)$", "${1}${2}.${3}" + exponent)
        parts = text.str.extract_groups(r"^(-?)(\d)(?:\.(\d+))?e\+(1[3-5])$")
        digits = parts.struct[1] + parts.struct[2].fill_null("")
        for exponent in (13, 14, 15):
            positional = parts.struct[0] + digits.str.pad_end(exponent + 1, "0") + pl.lit(".0")
            text = pl.when(parts.struct[3] == str(exponent)).then(positional).otherwise(text)
        text = (
            pl.when(expression.is_infinite())
            .then(pl.when(expression > 0).then(pl.lit("Infinity")).otherwise(pl.lit("-Infinity")))
            .otherwise(text)
        )
    return text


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


def _polars_replace_matches(frame, column, pattern, replacement, whole_cell, row=None):
    """Replace the text Find matches in one column's cells, then convert each new text back to the column's type.

    Each distinct value is spelled and converted once; missing values and NaN never match.
    """
    import polars as pl

    schema = frame.collect_schema()
    dtype = schema[column]
    base = dtype.base_type()
    value = _ow_polars_col(schema, column)
    if not (
        base in {pl.String, pl.Categorical, pl.Enum, pl.Boolean, pl.Date, pl.Datetime, pl.Decimal}
        or dtype.is_integer()
        or dtype.is_float()
    ):
        raise ValueError(f"Replace can't write text back into {dtype} column {column!r}.")
    selected = frame
    if row is not None:
        height = frame.select(pl.len()).collect().item() if isinstance(frame, pl.LazyFrame) else frame.height
        if not 0 <= row < height:
            raise ValueError(f"Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.")
        selected = frame.slice(row, 1)
    distinct = selected.select(value.unique().alias("value"))
    if isinstance(distinct, pl.LazyFrame):
        distinct = distinct.collect(engine="streaming")
    if dtype.is_float():
        # Distinct values merge signed zeros, which the grid spells as 0.0 and -0.0.
        zeros = pl.DataFrame({"value": [0.0, -0.0]}, schema={"value": dtype})
        distinct = pl.concat([distinct.filter(pl.col("value") != 0), zeros])
    original = pl.col("value")
    if base in {pl.Categorical, pl.Enum, pl.Date, pl.Decimal} or dtype.is_integer():
        label = original.cast(pl.String)
    elif base == pl.Boolean:
        label = pl.when(original).then(pl.lit("True")).when(~original).then(pl.lit("False"))
    elif base == pl.String:
        label = original
    else:
        label = _polars_display_text(original, dtype)
    if dtype.is_float():
        label = pl.when(original.is_nan()).then(None).otherwise(label)
    text = pl.col("label")
    if whole_cell:
        new_text = pl.when(text.str.contains(f"^(?:{pattern})$")).then(pl.lit(replacement))
    else:
        # A group keeps Polars off its literal fast path, which would skip the $$ escape.
        grouped = f"(?:{pattern})"
        new_text = pl.when(text.str.contains(grouped)).then(
            text.str.replace_all(grouped, replacement.replace("$", "$$"))
        )
    changes = (
        distinct.with_columns(label.alias("label"))
        .with_columns(new_text.alias("text"))
        .filter(pl.col("text").is_not_null() & (pl.col("text") != pl.col("label")))
    )
    if not changes.height:
        return frame

    text = pl.col("text")
    problems = []
    if base == pl.Boolean:
        folded = text.str.to_lowercase()
        problems.append((~folded.is_in(["true", "false"]), "True or False"))
        typed = folded == "true"
    elif dtype.is_integer():
        signed = str(dtype).startswith("Int")
        bits = int(str(dtype).lstrip("UInt"))
        low, high = (-(2 ** (bits - 1)), 2 ** (bits - 1) - 1) if signed else (0, 2**bits - 1)
        typed = text.cast(dtype, strict=False)
        problems.append((~text.str.contains(r"^[+-]?[0-9]+$"), "a whole number"))
        problems.append((typed.is_null(), f"a whole number from {low} to {high}"))
    elif dtype.is_float():
        typed = text.cast(dtype, strict=False)
        number = r"^(?:[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf(?:inity)?|nan))$"
        problems.append((~text.str.contains(number), "a number"))
        overflow = typed.is_infinite() & ~text.str.to_lowercase().str.contains("inf", literal=True)
        problems.append((overflow, "a number this column can store"))
    elif base == pl.Decimal:
        typed = text.cast(dtype, strict=False)
        problems.append((~text.str.contains(r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$"), "a decimal number"))
        fraction = text.str.extract(r"\.([0-9]*)$", 1).fill_null("")
        places = f"a decimal number with at most {dtype.scale} decimal places"
        problems.append((fraction.str.slice(dtype.scale).str.contains("[1-9]"), places))
        problems.append((typed.is_null(), f"a decimal number with at most {dtype.precision} digits"))
    elif base == pl.Date:
        typed = text.str.strptime(pl.Date, "%Y-%m-%d", strict=False)
        problems.append(
            (~text.str.contains(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$") | typed.is_null(), "a date like 2024-01-31")
        )
    elif base == pl.Datetime:
        parts = text.str.extract_groups(
            r"^(?P<date>[0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T ](?P<hour>[0-9]{2}):(?P<minute>[0-9]{2})"
            r"(?::(?P<second>[0-9]{2})(?:\.(?P<fraction>[0-9]{1,9}))?)?)?(?P<offset>Z|[+-][0-9]{2}:[0-9]{2})?$"
        )
        digits = {"ms": 3, "us": 6, "ns": 9}[dtype.time_unit]
        fraction = parts.struct.field("fraction").fill_null("").str.pad_end(9, "0")
        offset = parts.struct.field("offset")
        canonical = pl.concat_str(
            parts.struct.field("date"),
            pl.lit("T"),
            parts.struct.field("hour").fill_null("00"),
            pl.lit(":"),
            parts.struct.field("minute").fill_null("00"),
            pl.lit(":"),
            parts.struct.field("second").fill_null("00"),
            pl.lit("."),
            fraction,
        )
        problems.append((parts.struct.field("date").is_null(), "a date and time like 2024-01-31T09:30:00"))
        problems.append(
            (fraction.str.slice(digits).str.contains("[1-9]"), f"a time with at most {digits} decimal places")
        )
        if dtype.time_zone is None:
            problems.append((offset.is_not_null(), "a date and time without a UTC offset"))
            typed = canonical.str.strptime(pl.Datetime(dtype.time_unit), "%Y-%m-%dT%H:%M:%S%.9f", strict=False)
        else:
            problems.append((offset.is_null(), "a date and time with a UTC offset such as +00:00"))
            offset = pl.when(offset == "Z").then(pl.lit("+00:00")).otherwise(offset)
            typed = (
                pl.concat_str(canonical, offset)
                .str.strptime(pl.Datetime(dtype.time_unit, "UTC"), "%Y-%m-%dT%H:%M:%S%.9f%:z", strict=False)
                .dt.convert_time_zone(dtype.time_zone)
            )
        problems.append((typed.is_null(), "a valid date and time"))
    elif base == pl.Enum:
        typed = text.cast(dtype, strict=False)
        problems.append((typed.is_null(), "one of the column's categories"))
    else:
        typed = text.cast(dtype)
    for problem, expected in problems:
        refused = changes.filter(problem)
        if refused.height:
            raise ValueError(f"Replacing in {column!r} gives {refused.item(0, 'text')!r}, which isn't {expected}.")
    changes = changes.select("value", typed.alias("new"))

    expression = value
    if dtype.is_float():
        negative = (pl.lit(1.0, dtype=dtype) / value) < 0
        for zero in changes.filter(pl.col("value") == 0).iter_rows():
            sign = negative if str(zero[0]).startswith("-") else ~negative
            expression = pl.when((value == 0) & sign).then(pl.lit(zero[1], dtype=dtype)).otherwise(expression)
        changes = changes.filter(pl.col("value") != 0)
    if changes.height:
        replaced = value.replace(changes.get_column("value"), changes.get_column("new"))
        expression = replaced if expression is value else pl.when(value == 0).then(expression).otherwise(replaced)
    if row is not None:
        expression = pl.when(pl.int_range(pl.len()) == row).then(expression).otherwise(value)
    return frame.with_columns(expression.alias(column))


def _polars_with_display_label(frame: Any, column: str, dtype: Any, name: str) -> Any:
    """Adds each row's cell display text, rewriting only the float text that Python spells differently."""
    import polars as pl

    value = _ow_polars_col(frame, column)
    if not dtype.is_float():
        return frame.with_columns(_polars_display_text(value, dtype).alias(name))
    frame = frame.with_columns(_polars_query_text(value, dtype).alias(name))
    native = pl.col(name)
    differs = native.str.contains("e", literal=True) | native.str.starts_with("0.0000")
    differs = differs | native.str.starts_with("-0.0000") | value.is_infinite()
    rewritten = frame.filter(differs).with_columns(_polars_display_text(value, dtype).alias(name))
    return pl.concat([frame.filter(~differs), rewritten])


def _polars_find_match(frame: Any, column: str, dtype: Any, query: FindQuery) -> Any | None:
    """A row-aligned Boolean expression marking cells whose displayed text matches ``query``, or None if none can."""
    import polars as pl

    value = _ow_polars_col(frame, column)
    if query.whole_cell and (dtype.is_integer() or dtype == pl.Float64):
        number = query.whole_cell_number("integer" if dtype.is_integer() else "float")
        if number is None:
            return None
        if dtype.is_integer():
            lowest, highest = pl.select(dtype.min().alias("lowest"), dtype.max().alias("highest")).row(0)
            return (value == pl.lit(number, dtype=dtype)).fill_null(False) if lowest <= number <= highest else None
        match = value == number
        if number == 0:
            # Equality merges signed zeros, which the grid spells as 0.0 and -0.0.
            negative_zero = (pl.lit(1.0) / value) < 0
            match = match & (negative_zero if copysign(1.0, number) < 0 else ~negative_zero)
        return match.fill_null(False)
    # Spelling each distinct value once is much cheaper than spelling every row, especially for floats.
    distinct = frame.select(value.alias("value")).unique()
    if isinstance(distinct, pl.LazyFrame):
        distinct = distinct.collect(engine="streaming")
    labelled = pl.col("value")
    floating = dtype.is_float()
    datetime = isinstance(dtype, pl.Datetime)
    if dtype == pl.String or dtype == pl.Float64 or dtype.is_integer() or datetime:
        text = labelled if dtype == pl.String else _polars_display_text(labelled, dtype)
        if not query.match_case:
            text = text.str.replace_many(_ASCII_LOWER_REPLACEMENTS)
        if datetime:
            text = text.str.replace_all("T" if query.match_case else "t", " ", literal=True)
        needle = query.needle(datetime=datetime)
        matches = text == needle if query.whole_cell else text.str.contains(needle, literal=True)
        if floating:
            matches = matches & labelled.is_not_nan()
        matched = distinct.filter(matches.fill_null(False))
    else:
        # Other types are spelled by the page's own cell encoder.
        prepared = _polars_prepare_temporal_cells(distinct, {"value": dtype})
        cells = [_polars_query_cell(item, dtype) for item in prepared.get_column("value").to_list()]
        labels = [None if cell["isNull"] or cell.get("isNaN") else cell["display"] for cell in cells]
        matched = distinct.filter(pl.Series(query.label_matches(labels), dtype=pl.Boolean))
    if floating:
        matched = matched.filter(pl.col("value") != 0)
    match = value.is_in(matched.get_column("value").implode()) if matched.height else None
    if floating:
        # Distinct values merge signed zeros, which the grid spells as 0.0 and -0.0.
        # Plain Boolean operators: Polars 1.44 drops a lazy sort before a select of literal when/then branches.
        positive, negative = query.label_matches(["0.0", "-0.0"])
        if positive or negative:
            zero = value == 0
            if not (positive and negative):
                negative_zero = (pl.lit(1.0) / value) < 0
                zero = zero & (negative_zero if negative else ~negative_zero)
            match = zero if match is None else zero | match
    return None if match is None else match.fill_null(False)


def _polars_has_temporal(dtype: Any) -> bool:
    import polars as pl

    if isinstance(dtype, (pl.Duration, pl.Datetime)):
        return True
    if isinstance(dtype, (pl.List, pl.Array)):
        return _polars_has_temporal(dtype.inner)
    return isinstance(dtype, pl.Struct) and any(_polars_has_temporal(field.dtype) for field in dtype.fields)


def _polars_temporal_expression(expression: Any, dtype: Any) -> Any | None:
    import polars as pl

    if isinstance(dtype, (pl.Duration, pl.Datetime)):
        return pl.struct(
            expression.cast(pl.Int64).alias("ticks"),
            _polars_query_text(expression, dtype).alias("text"),
        )
    if isinstance(dtype, (pl.List, pl.Array)):
        inner = _polars_temporal_expression(pl.element(), dtype.inner)
        if inner is not None:
            # Minimum Polars can panic when Array.eval changes the child type.
            values = expression.arr.to_list() if isinstance(dtype, pl.Array) else expression
            return values.list.eval(inner)
    if isinstance(dtype, pl.Struct):
        original_names = None
        if any(
            (field.name == "*" or (field.name.startswith("^") and field.name.endswith("$")))
            and _polars_has_temporal(field.dtype)
            for field in dtype.fields
        ):
            # Rename every sibling so native field access cannot expand literal names.
            original_names = [field.name for field in dtype.fields]
            names = [f"__ow_field_{index}" for index in range(len(dtype.fields))]
            expression = expression.struct.rename_fields(names)
            dtype = pl.Struct([pl.Field(name, field.dtype) for name, field in zip(names, dtype.fields, strict=True)])
        fields = [
            projected.alias(field.name)
            for field in dtype.fields
            if (projected := _polars_temporal_expression(expression.struct.field(field.name), field.dtype)) is not None
        ]
        # Updating fields preserves the parent validity, including null structs.
        if not fields:
            return None
        result = expression.struct.with_fields(fields)
        return result.struct.rename_fields(original_names) if original_names is not None else result
    return None


def _polars_prepare_temporal_cells(frame: Any, schema: Mapping[str, Any]) -> Any:
    # Call only after limiting the result: Python row boxing discards nanoseconds.
    import polars as pl

    expressions = []
    rechunked = []
    for column, dtype in schema.items():
        projected = _polars_temporal_expression(_ow_polars_col(frame, column), dtype)
        if projected is not None:
            if isinstance(dtype, (pl.List, pl.Array, pl.Struct)):
                # Minimum Polars evaluates fragmented sliced lists one row at a time.
                rechunked.append(frame.get_column(column).rechunk())
            expressions.append(projected.alias(column))
    if rechunked:
        frame = frame.with_columns(rechunked)
    return frame.with_columns(expressions) if expressions else frame


def _polars_nested_temporal_value(value: Any, dtype: Any) -> Any:
    import polars as pl

    if value is None:
        return None
    if isinstance(dtype, (pl.Duration, pl.Datetime)):
        return _polars_query_cell(value, dtype)["raw"]
    if isinstance(dtype, (pl.List, pl.Array)) and _polars_has_temporal(dtype.inner):
        return [_polars_nested_temporal_value(item, dtype.inner) for item in value]
    if isinstance(dtype, pl.Struct):
        value = value.copy()
        for field in dtype.fields:
            if _polars_has_temporal(field.dtype):
                value[field.name] = _polars_nested_temporal_value(value[field.name], field.dtype)
    return value


def _polars_query_cell(value: Any, dtype: Any) -> dict[str, Any]:
    import polars as pl

    if not isinstance(dtype, (pl.Duration, pl.Datetime)):
        if dtype == pl.Float32:
            return narrow_float_cell(value)
        if isinstance(dtype, (pl.List, pl.Array, pl.Struct)) and _polars_has_temporal(dtype):
            value = _polars_nested_temporal_value(value, dtype)
        return normalize_cell(value)
    if value["ticks"] is None:
        return normalize_cell(None)
    is_duration = isinstance(dtype, pl.Duration)
    digits = _POLARS_TIME_UNIT_DIGITS[dtype.time_unit]
    if is_duration:
        raw = duration_seconds_raw(value["ticks"], 10**digits)
    else:
        # Every engine shows Python ISO text: no zero fraction, otherwise six or nine digits.
        prefix, remainder = value["text"].split(".", 1)
        fraction, offset = remainder[:digits], remainder[digits:]
        if int(fraction) == 0:
            fraction = ""
        elif digits == 3:
            fraction += "000"
        elif digits == 9 and value["ticks"] % 1000 == 0:
            fraction = fraction[:6]
        raw = prefix + ("." + fraction if fraction else "") + offset
    return {
        "kind": "duration" if is_duration else "datetime",
        "raw": raw,
        "display": value["text"] if is_duration else raw,
        "isNull": False,
        "isNaN": False,
    }


class PolarsEngine(DataFrameEngine):
    name = "polars"
    runtime_modules = ("polars",)
    capabilities = EngineCapabilities(
        source_kinds=frozenset({"file", "notebookVariable", "notebookOutput"}),
        supports_editing=True,
        lazy_file_extensions=frozenset({".csv", ".tsv", ".parquet", ".jsonl", ".ndjson", ".arrow", ".feather"}),
        export_formats=frozenset({"csv", "parquet", "jsonl", "xlsx", "feather"}),
        supports_shutdown_interrupt=False,
        supports_request_cancellation=True,
        supports_find=True,
    )

    def __init__(self) -> None:
        # Sorted lazy views from filter_view, and the stored row-ID order of the one whose later pages read it last.
        self._sorted_views: list[weakref.ref[Any]] = []
        self._sorted_order: tuple[weakref.ref[Any], TemporaryDirectory[str]] | None = None
        self._sorted_lock = Lock()
        self._active_queries: dict[str, set[Any]] = {}
        self._query_lock = Lock()

    def cancel_request(self, request_id: str) -> bool:
        accepted = super().cancel_request(request_id)
        with self._query_lock:
            queries = list(self._active_queries.get(request_id, ()))
        for query in queries:
            accepted = True
            try:
                query.cancel()
            except Exception:
                continue
        return accepted

    def _collect_streaming(self, frame: Any, *, engine: Any = "streaming") -> Any:
        import polars as pl

        check_request_cancelled()
        request_id = active_request_id()
        if request_id is None or not isinstance(frame, pl.LazyFrame):
            result = frame.collect(engine=engine) if isinstance(frame, pl.LazyFrame) else frame
            check_request_cancelled()
            return result
        query = frame.collect(engine=engine, background=True)
        with self._query_lock:
            self._active_queries.setdefault(request_id, set()).add(query)
        try:
            while True:
                check_request_cancelled()
                result = query.fetch()
                if result is not None:
                    check_request_cancelled()
                    return result
                time.sleep(0.002)
        except BaseException:
            with suppress(Exception):
                query.cancel()
            raise
        finally:
            with self._query_lock:
                queries = self._active_queries.get(request_id)
                if queries is not None:
                    queries.discard(query)
                    if not queries:
                        self._active_queries.pop(request_id, None)

    def close(self) -> None:
        try:
            with self._sorted_lock:
                self._sorted_views.clear()
                self._replace_sorted_order(None)
        finally:
            super().close()

    def _replace_sorted_order(self, order: tuple[weakref.ref[Any], TemporaryDirectory[str]] | None) -> None:
        """Keep ``order`` and delete the previous one; the caller holds the sorted lock."""
        previous, self._sorted_order = self._sorted_order, order
        if previous is not None:
            previous[1].cleanup()

    def prepare(self, source: Mapping[str, Any] | None = None) -> None:
        super().prepare(source)
        if source is None or source.get("kind") != "file":
            return
        path = source.get("path")
        if not isinstance(path, str) or Path(path).suffix.lower() not in {".xlsx", ".xls"}:
            return
        # Supported fastexcel releases either import PyArrow directly or use it
        # for eager Calamine output when installed. Initialize that optional
        # native bridge on the owner thread before Excel enters an executor.
        if find_spec("pyarrow") is not None:
            import_module("pyarrow")

    def detect(self, value: Any) -> bool:
        try:
            import polars as pl
        except ImportError:
            return False
        return isinstance(value, (pl.DataFrame, pl.LazyFrame, pl.Series))

    def _lookup_frame(self, path: str, file_format: str) -> Any:
        try:
            return self._lookup_file_cache().get(
                path, (path, file_format), lambda: _polars_read_lookup(path, file_format)
            )
        except ValueError as error:
            raise EngineError(str(error)) from error

    def describe_lookup_file(self, path: str, file_format: str) -> tuple[list[dict[str, Any]], int]:
        frame = self._lookup_frame(path, file_format)
        return [
            {"name": name, "rawType": str(dtype), "type": infer_semantic_type(str(dtype))}
            for name, dtype in frame.schema.items()
        ], frame.height

    def read_file(self, path: str, options: Mapping[str, Any] | None = None) -> Any:
        import polars as pl

        options = options or {}
        if "glob" in options:
            return self._read_dataset(path, options)
        if "remoteFormat" in options or "remoteTimeoutMs" in options:
            return self._read_remote(path, options)
        if "lakehouse" in options:
            return self._read_lakehouse(path, options)
        if "sqliteTable" in options:
            raise EngineError(
                "Polars cannot read SQLite databases natively. Choose the DuckDB or Pandas backend, "
                "or open the table with native R."
            )
        extension = Path(path).suffix.lower()
        if extension in ARROW_IPC_EXTENSIONS:
            try:
                frame = pl.scan_ipc(path, glob=False)
                frame.collect_schema()
                return frame
            except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError) as error:
                raise EngineError(f"Polars could not open the Arrow IPC file {path}: {error}") from error
        if extension in {".sqlite", ".db"}:
            raise EngineError(
                "SQLite databases require an exact table selection. Use Open Wrangler: Open SQLite Table, "
                "or choose a DuckDB, Pandas, or R backend with a selected SQLite table."
            )
        if extension in {".csv", ".tsv"}:
            requested_encoding = str(options.get("encoding", "utf8")).lower()
            if requested_encoding not in {"utf-8", "utf8", "utf8-lossy"}:
                raise EngineError(
                    f"Polars supports UTF-8 CSV input, not {requested_encoding}. "
                    "Use the Pandas backend for this encoding."
                )
            encoding: Literal["utf8", "utf8-lossy"] = "utf8-lossy" if requested_encoding == "utf8-lossy" else "utf8"
            frame = pl.scan_csv(
                path,
                glob=False,
                raise_if_empty=False,
                separator=options.get("delimiter", "\t" if extension == ".tsv" else ","),
                encoding=encoding,
                quote_char=options.get("quoteChar", '"'),
                has_header=options.get("hasHeader", True),
                eol_char="\r" if options.get("lineEnding") == "cr" else "\n",
            )
            # Polars counts a body that is one unterminated quoted field as no rows, then slices it without parsing.
            # A fixed plan numbers rows above the scan instead, where the first page parses the text and fails.
            frame.collect_schema()
            return frame
        if extension == ".parquet":
            return pl.scan_parquet(path, glob=False)
        if extension in {".jsonl", ".ndjson"}:
            path = str(Path(path).expanduser().absolute())
            if os.name == "nt":
                checked_path = path
                if (
                    path.startswith("\\\\?\\")
                    and len(path) >= 7
                    and path[4] in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
                    and path[5:7] == ":\\"
                ):
                    checked_path = path[7:]
                if any(symbol in checked_path for symbol in "*?["):
                    raise EngineError(
                        "Polars cannot safely open this NDJSON path on Windows "
                        "because it contains glob characters (*, ?, [). "
                        "To use Pandas instead, set openWrangler.defaultBackend to pandas in VS Code Settings, "
                        "then run Open Wrangler: Open File Path and select this file again."
                    )
                return pl.scan_ndjson(path)

            fallback_attempted = False

            def block_python_read(*_args: Any) -> bytes:
                nonlocal fallback_attempted
                fallback_attempted = True
                return b""

            message = "Polars could not acquire a native file handle; the NDJSON source was not read."
            with open(path, "rb") as source:
                # Polars duplicates this builtin stream's descriptor on Unix. If duplication fails,
                # its Python fallback reads the entire source; raising in that callback panics.
                # Return no bytes and refuse the temporary buffer-backed plan before it escapes.
                source.read = block_python_read
                try:
                    frame = pl.scan_ndjson(source)
                except Exception as error:
                    if fallback_attempted:
                        raise EngineError(message) from error
                    raise
                if fallback_attempted:
                    raise EngineError(message)
                return frame
        if extension in {".xlsx", ".xls"}:
            sheet_selector = resolve_excel_sheet_selector(options)

            def block_python_excel_read(*_args: Any) -> bytes:
                raise EngineError(
                    "Polars could not read this Excel file without buffering the whole workbook. "
                    "Reopen the file and retry."
                )

            with open(path, "rb") as source:
                # A stream bypasses missing-path glob expansion. Calamine reopens its literal name;
                # refuse the Python buffering fallback if that name disappears before parsing.
                source.read = block_python_excel_read
                if sheet_selector[0] == "sheetIndex":
                    # The public import option is zero-based, while fastexcel's
                    # sheet_id follows spreadsheet conventions and is one-based.
                    return pl.read_excel(source, sheet_id=sheet_selector[1] + 1, engine="calamine")
                return pl.read_excel(source, sheet_name=sheet_selector[1], engine="calamine")
        raise EngineError(f"Unsupported file extension for Polars backend: {extension}")

    def _read_remote(self, path: str, options: Mapping[str, Any]) -> Any:
        import polars as pl

        try:
            remote = remote_source_options({"kind": "file", "path": path, "importOptions": options})
        except LocalSourceError as error:
            raise EngineError(str(error)) from error
        if remote is None:
            raise EngineError("Remote sources require remoteFormat import options.")
        report_progress(
            "scan",
            f"Connecting to remote {remote.format.upper()} source {remote.display_url} with Polars",
        )
        timeout = max(1, (remote.timeout_ms + 999) // 1000)
        storage_options = {
            "timeout": f"{timeout}s",
            "connect_timeout": f"{timeout}s",
            "max_retries": 0,
        }
        try:
            if remote.format == "parquet":
                frame = pl.scan_parquet(
                    remote.url,
                    glob=False,
                    storage_options=storage_options,
                    credential_provider="auto",
                    low_memory=True,
                )
            else:
                frame = pl.scan_csv(
                    remote.url,
                    glob=False,
                    separator="	" if remote.format == "tsv" else ",",
                    encoding="utf8",
                    quote_char='"',
                    has_header=True,
                    eol_char="\n",
                    low_memory=True,
                    storage_options=storage_options,
                    credential_provider="auto",
                )
            frame.collect_schema()
        except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError) as error:
            raise EngineError(
                redact_remote_text(
                    f"Polars could not open the remote {remote.format.upper()} source: {error}", remote.url
                )
            ) from None
        report_progress(
            "scan",
            f"Opened remote {remote.format.upper()} source {remote.display_url} with Polars",
        )
        return frame

    def _read_lakehouse(self, path: str, options: Mapping[str, Any]) -> Any:
        import polars as pl

        try:
            resolution = resolve_lakehouse(path, options)
        except LocalSourceError as error:
            raise EngineError(str(error)) from error
        report_progress("scan", f"Opening local {resolution.format} table {resolution.base_path.name} with Polars")
        try:
            if resolution.format == "delta":
                frame = pl.scan_delta(str(resolution.base_path))
            else:
                frame = pl.scan_iceberg(str(resolution.base_path))
            frame.collect_schema()
        except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError, ImportError) as error:
            raise EngineError(
                f"Polars could not open the local {resolution.format} table {resolution.base_path.name}: {error}"
            ) from error
        report_progress("scan", f"Opened local {resolution.format} table {resolution.base_path.name} with Polars")
        return frame

    def _read_dataset(self, path: str, options: Mapping[str, Any]) -> Any:
        import polars as pl

        try:
            resolution = resolve_dataset(path, options)
        except DatasetError as error:
            raise EngineError(str(error)) from error
        files = list(resolution.files)
        format_name = resolution.format
        report_progress(
            "scan",
            f"Opening {len(files)} {format_name.upper()} dataset files with Polars streaming",
            completed=0,
            total=len(files),
        )
        try:
            if format_name == "parquet":
                frame = pl.scan_parquet(
                    files,
                    hive_partitioning=resolution.hive_partitioning,
                    glob=False,
                    low_memory=True,
                )
            else:
                frame = pl.scan_csv(
                    files,
                    glob=False,
                    raise_if_empty=False,
                    separator="\t" if format_name == "tsv" else ",",
                    encoding="utf8",
                    quote_char='"',
                    has_header=True,
                    eol_char="\n",
                    low_memory=True,
                )
            frame.collect_schema()
        except EngineError:
            raise
        except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError) as error:
            raise EngineError(f"Polars could not open the dataset {path}: {error}") from error
        report_progress(
            "scan",
            f"Opened {len(files)} {format_name.upper()} dataset files with Polars streaming",
            completed=len(files),
            total=len(files),
        )
        return frame

    def normalize(self, value: Any) -> Any:
        import polars as pl

        if isinstance(value, pl.Series):
            return value.to_frame()
        return value

    def capture_notebook_source(self, frame: Any) -> Any:
        import polars as pl

        if isinstance(frame, pl.LazyFrame):
            captured = pl.collect_all([frame], engine="in-memory")[0]
            self.validate_internal_row_id_namespace(captured)
            self.validate_column_addressability(captured)
            return captured.lazy()
        return frame

    def is_lazy(self, frame: Any, source: Mapping[str, Any]) -> bool:
        import polars as pl

        del source
        return isinstance(frame, pl.LazyFrame)

    def export_data(
        self,
        frame: Any,
        path: str | os.PathLike[str],
        options: ExportOptions,
    ) -> None:
        import polars as pl

        normalized = self.validate_export_options(options)
        format_name = normalized["format"]
        row_id = self._row_id_column(frame)
        if row_id is not None:
            frame = frame.drop(row_id)
        if format_name == "csv":
            schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
            for dtype in schema.values():
                # Native primitive formatters do not escape custom CSV syntax. Keep their
                # formatting and avoid executing a lazy plan just to inspect its values.
                if dtype.is_signed_integer():
                    characters = "-0123456789"
                elif dtype.is_unsigned_integer():
                    characters = "0123456789"
                elif dtype.is_float():
                    characters = "-+.0123456789einfNaN"
                elif dtype.base_type() == pl.Decimal:
                    characters = "-.0123456789"
                elif dtype == pl.Boolean:
                    characters = "truefalse"
                elif dtype == pl.Date:
                    characters = "-+0123456789"
                elif dtype == pl.Time:
                    characters = ":.0123456789"
                elif dtype.base_type() == pl.Datetime:
                    characters = "-+T:.0123456789"
                else:
                    continue
                for field in ("delimiter", "quoteChar"):
                    if normalized[field] in characters:
                        label = "quote character" if field == "quoteChar" else "delimiter"
                        raise EngineError(
                            f"Polars CSV export does not support this {label} for {dtype} columns, "
                            "regardless of their values or row count. Choose comma, tab, semicolon or pipe "
                            "with a double-quote character."
                        )
            durations = [
                _polars_duration_text(pl.nth(position), dtype.time_unit).alias(name)
                for position, (name, dtype) in enumerate(schema.items())
                if isinstance(dtype, pl.Duration)
            ]
            if durations:
                frame = frame.with_columns(durations)
        with (
            path.open_binary_writer()
            if isinstance(path, ExportWriterPath)
            else nullcontext(os.fspath(path)) as destination
        ):
            if format_name == "xlsx":
                from ..export_helpers import write_xlsx_rows

                data = frame.collect(engine="in-memory") if isinstance(frame, pl.LazyFrame) else frame
                write_xlsx_rows(destination, data.columns, data.iter_rows())
                return
            if isinstance(frame, pl.LazyFrame):
                if format_name == "csv":
                    frame.sink_csv(
                        destination,
                        separator=normalized["delimiter"],
                        quote_char=normalized["quoteChar"],
                        include_header=normalized["header"],
                    )
                    return
                if format_name == "parquet":
                    frame.sink_parquet(destination, **_polars_parquet_options(normalized))
                    return
                if format_name == "jsonl":
                    frame.sink_ndjson(destination, check_extension=False)
                    return
                if format_name == "feather":
                    frame.sink_ipc(destination)
                    return
            else:
                df = self.normalize(frame)
                if format_name == "csv":
                    df.write_csv(
                        destination,
                        separator=normalized["delimiter"],
                        quote_char=normalized["quoteChar"],
                        include_header=normalized["header"],
                    )
                    return
                if format_name == "parquet":
                    df.write_parquet(destination, **_polars_parquet_options(normalized))
                    return
                if format_name == "jsonl":
                    df.write_ndjson(destination, check_extension=False)
                    return
                if format_name == "feather":
                    df.write_ipc(destination)
                    return
        raise EngineError(f"Unsupported Polars export format: {format_name}")

    def validate_export_options(self, options: ExportOptions) -> dict[str, Any]:
        normalized = super().validate_export_options(options)
        if normalized["format"] == "csv":
            encoding = normalized["encoding"].lower().replace("_", "-")
            if encoding not in {"utf-8", "utf8"}:
                raise EngineError("Polars CSV export supports UTF-8 encoding only.")
            for field in ("delimiter", "quoteChar"):
                if len(normalized[field].encode("utf-8")) != 1:
                    raise EngineError(f"Polars CSV export {field} must encode as exactly one UTF-8 byte.")
        return normalized

    def shape(self, frame: Any) -> SessionDataShape:
        import polars as pl

        if isinstance(frame, pl.LazyFrame):
            return {
                "rows": int(self._collect_streaming(frame.select(pl.len())).item()),
                "columns": len(self._visible_columns(frame)),
            }
        df = self.normalize(frame)
        rows, _ = df.shape
        return {"rows": int(rows), "columns": len(self._visible_columns(df))}

    def ensure_row_ids(self, frame: Any, token: str, *, owned: bool = False) -> Any:
        if any(label.startswith(INTERNAL_ROW_ID_PREFIX) for label in self._raw_column_labels(frame)):
            return frame
        return frame.with_row_index(f"{INTERNAL_ROW_ID_PREFIX}{token}")

    @staticmethod
    def _raw_column_labels(frame: Any) -> list[Any]:
        import polars as pl

        if isinstance(frame, pl.LazyFrame):
            # Reading a lazy plan's schema fixes it, and Polars then numbers rows above a file scan instead of
            # inside it, where no filter or slice reaches the scan. A copy keeps the plan open for its row index.
            return list(frame.clone().collect_schema().names())
        return DataFrameEngine._raw_column_labels(frame)

    def schema(self, frame: Any) -> list[dict[str, Any]]:
        import polars as pl

        if isinstance(frame, pl.LazyFrame):
            schema = frame.collect_schema()
            visible = self._visible_columns(frame)
            return [
                {
                    "id": f"c:{position}",
                    "name": name,
                    "position": position,
                    "rawType": str(dtype),
                    "type": infer_semantic_type(str(dtype)),
                    # A LazyFrame schema has no nullability metadata. Keep
                    # discovery metadata-only and report the conservative
                    # capability instead of profiling every column on open.
                    "nullable": True,
                }
                for position, name in enumerate(visible)
                for dtype in [schema[name]]
            ]
        df = self.normalize(frame)
        visible = self._visible_columns(df)
        if not visible:
            return []
        null_counts = (
            df.select(_ow_polars_columns(df, visible)).null_count().to_dicts()[0]
            if df.height
            else {column: 0 for column in visible}
        )
        return [
            {
                "id": f"c:{position}",
                "name": name,
                "position": position,
                "rawType": str(dtype),
                "type": infer_semantic_type(str(dtype)),
                "nullable": bool(null_counts.get(name, 0) > 0),
            }
            for position, name in enumerate(visible)
            for dtype in [df.schema[name]]
        ]

    def apply_filter_model(self, frame: Any, model: Mapping[str, Any]) -> Any:
        import polars as pl

        df = frame
        schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
        columns = schema.names() if isinstance(df, pl.LazyFrame) else df.columns
        column_expressions = []
        for column_filter in model.get("filters", []):
            column = column_filter.get("column")
            if column not in columns:
                continue

            raw_type = str(schema[column])
            column_type = infer_semantic_type(raw_type)
            declared_type = column_filter.get("type")
            if declared_type != column_type:
                raise EngineError(
                    f"Polars view filter for {column!r} declares {declared_type!r}, "
                    f"but the dataframe column is {column_type!r}."
                )

            conditions = []
            value_filter = column_filter.get("valueFilter")
            if value_filter and (
                value_filter.get("selectedValues") or value_filter.get("includeNulls") or value_filter.get("includeNaN")
            ):
                selected = [
                    coerce_typed_view_value(value, column_type) for value in value_filter.get("selectedValues", [])
                ]
                if column_type in {"decimal", "datetime", "duration"}:
                    current = _polars_exact_filter(_ow_polars_col(schema, column), schema[column], "isin", selected)
                else:
                    selected_series = _polars_filter_values(selected, schema[column]) if selected else None
                    current = (
                        _ow_polars_col(schema, column).is_in(selected_series.implode())
                        if selected_series is not None
                        else pl.lit(False)
                    )
                if value_filter.get("includeNulls"):
                    current = current | _ow_polars_col(schema, column).is_null()
                if value_filter.get("includeNaN") and column_type == "float":
                    current = current | _ow_polars_col(schema, column).is_nan()
                conditions.append(current)

            for predicate in column_filter.get("predicates", []):
                conditions.append(self._predicate_expr(df, column, predicate, column_type, schema[column]))

            if conditions:
                column_expression = conditions[0]
                for condition in conditions[1:]:
                    column_expression = (
                        column_expression | condition
                        if column_filter.get("logic") == "or"
                        else column_expression & condition
                    )
                column_expressions.append(column_expression)

        if column_expressions:
            combined = column_expressions[0]
            for expression in column_expressions[1:]:
                combined = combined | expression if model.get("logic") == "or" else combined & expression
            df = df.filter(combined)

        sort_rules = [rule for rule in model.get("sort", []) if rule.get("column") in columns]
        if sort_rules:
            for rule in sort_rules:
                column_type = infer_semantic_type(str(schema[rule["column"]]))
                if column_type not in VIEW_COMPARABLE_TYPES:
                    raise EngineError(f"Polars view sorting is unavailable for {column_type} columns.")
            df = df.sort(
                _ow_polars_columns(df, [rule["column"] for rule in sort_rules]),
                descending=[rule.get("direction", "asc") == "desc" for rule in sort_rules],
                nulls_last=[rule.get("nulls", "last") == "last" for rule in sort_rules],
                maintain_order=True,
            )
        return df

    def filter_view(self, frame: Any, model: Mapping[str, Any]) -> Any:
        import polars as pl

        view = self.apply_filter_model(frame, model)
        if isinstance(view, pl.LazyFrame) and self._row_id_column(view) is not None:
            columns = set(view.collect_schema().names())
            if any(rule.get("column") in columns for rule in model.get("sort", [])):
                with self._sorted_lock:
                    self._sorted_views = [reference for reference in self._sorted_views if reference() is not None]
                    self._sorted_views.append(weakref.ref(view))
                    if self._sorted_order is not None and self._sorted_order[0]() is None:
                        self._replace_sorted_order(None)
        return view

    def _sorted_page(self, view: Any, offset: int, limit: int, row_id: str, columns: list[str]) -> Any | None:
        """Read a sorted lazy view's page by its rows' private IDs, or None to slice the view instead.

        Polars sorts every row again for a page after the first. The first such page streams the view's IDs, in view
        order, to a private temporary Parquet file. Each page reads its own IDs from that file and filters the view by
        them, which Polars applies before the sort.
        """
        import polars as pl

        with self._sorted_lock:
            if not any(reference() is view for reference in self._sorted_views):
                return None
            order = self._sorted_order
            if order is None or order[0]() is not view:
                directory = TemporaryDirectory(prefix="open-wrangler-polars-order-")
                try:
                    view.select(_ow_polars_col(view, row_id)).sink_parquet(Path(directory.name) / "order.parquet")
                except (OSError, pl.exceptions.PolarsError):
                    # The direct slice reports the view's own failure, or pages without the stored order.
                    directory.cleanup()
                    self._sorted_views = [reference for reference in self._sorted_views if reference() is not view]
                    return None
                except BaseException:
                    directory.cleanup()
                    raise
                order = (weakref.ref(view), directory)
                self._replace_sorted_order(order)
            wanted = (
                pl.scan_parquet(Path(order[1].name) / "order.parquet", glob=False)
                .slice(offset, limit)
                .collect()
                .to_series()
            )
        page = (
            view.filter(_ow_polars_col(view, row_id).is_in(wanted.implode()))
            .select(_ow_polars_columns(view, columns))
            .collect(engine="streaming")
        )
        # Unique IDs select exactly the page's rows, still in view order.
        return page if page.height == wanted.len() else None

    def page(
        self,
        frame: Any,
        offset: int,
        limit: int,
        *,
        total_rows: int | None = None,
        column_projection: PageColumnProjection | None = None,
    ) -> dict[str, Any]:
        import polars as pl

        visible = self._visible_columns(frame)
        projection = normalize_page_projection(len(visible), column_projection)
        columns = [visible[position] for position, _identifier in projection]
        column_ids = [identifier for _position, identifier in projection]
        row_id = self._row_id_column(frame)
        selected = [*([row_id] if row_id is not None else []), *columns]
        # A direct engine call may request an empty projection before a private
        # row identity has been attached. Keep one bounded placeholder column
        # in that terminal plan rather than collecting every visible column.
        terminal_columns = selected or visible[:1]
        if isinstance(frame, pl.LazyFrame):
            if total_rows is None:
                total_rows = int(self._collect_streaming(frame.select(pl.len())).item())
            sliced = (
                self._sorted_page(frame, offset, limit, row_id, terminal_columns)
                if offset > 0 and row_id is not None and total_rows > _POLARS_STORED_ORDER_ROWS
                else None
            )
            if sliced is None:
                # Projection must enter the lazy plan before its terminal slice and
                # collect so scan adapters can prune every unneeded output column.
                sliced = self._collect_streaming(
                    frame.select(_ow_polars_columns(frame, terminal_columns)).slice(offset, limit)
                    if terminal_columns
                    else frame.slice(offset, limit)
                )
        else:
            df = self.normalize(frame)
            sliced = (
                df.select(_ow_polars_columns(df, terminal_columns)).slice(offset, limit)
                if terminal_columns
                else df.slice(offset, limit)
            )
            if total_rows is None:
                total_rows = int(df.height)
        temporal_schema = sliced.schema
        sliced = _polars_prepare_temporal_cells(sliced, {column: temporal_schema[column] for column in columns})
        page_expressions = []
        for column in columns:
            if temporal_schema[column] == pl.String:
                page_expressions.append(
                    _ow_polars_col(sliced, column).str.slice(0, LIVE_PAGE_TEXT_CHARACTER_LIMIT + 1).alias(column)
                )
            elif temporal_schema[column] == pl.Binary:
                binary_slice = getattr(_ow_polars_col(sliced, column).bin, "slice", None)
                if callable(binary_slice):
                    # Base64 uses four characters per three bytes; keep one overflow byte.
                    page_expressions.append(
                        cast(pl.Expr, binary_slice(0, 3 * (LIVE_PAGE_TEXT_CHARACTER_LIMIT // 4) + 1)).alias(column)
                    )
        if page_expressions:
            sliced = sliced.with_columns(page_expressions)
        rows = []
        for row_number, row in enumerate(sliced.iter_rows(named=True), start=offset):
            rows.append(
                {
                    "id": f"r:{row_id}:{row.get(row_id)}" if row_id is not None else f"r:{row_number}",
                    "rowNumber": row_number,
                    "values": [_polars_query_cell(row.get(column), temporal_schema[column]) for column in columns],
                }
            )
        return {
            "offset": offset,
            "limit": limit,
            "totalRows": int(total_rows),
            "columnIds": column_ids,
            "rows": rows,
        }

    def summaries(
        self,
        frame: Any,
        column_projection: SummaryColumnProjection | None = None,
    ) -> list[dict[str, Any]]:
        import polars as pl

        visible_columns = self._visible_columns(frame)
        projection = normalize_summary_projection(len(visible_columns), column_projection)
        selected = [(visible_columns[position], column_id) for position, column_id in projection]
        if isinstance(frame, pl.LazyFrame):
            return self._lazy_summaries(frame, selected)

        df = self.normalize(frame)
        if not selected:
            return []
        null_counts = df.select(
            [
                _ow_polars_col(df, column).null_count().alias(f"__open_wrangler_null_{index}")
                for index, (column, _) in enumerate(selected)
            ]
        ).to_dicts()[0]
        summaries = []
        for index, (column, column_id) in enumerate(selected):
            series = df[column]
            if column == "*" or (column.startswith("^") and column.endswith("$")):
                # Series expression dispatch also interprets its name as a selector.
                series = series.rename("__ow_profile_value")
            raw_type = str(series.dtype)
            semantic_type = infer_semantic_type(raw_type)
            top_values, distinct_count, boolean_counts = self._summary_counts(series, column, semantic_type)
            summary: dict[str, Any] = {
                "columnId": column_id,
                "column": column,
                "type": semantic_type,
                "rawType": raw_type,
                "totalCount": int(df.height),
                "nullCount": int(null_counts.get(f"__open_wrangler_null_{index}", 0)),
                "nanCount": self._nan_count(series),
                "distinctCount": distinct_count,
                "topValues": top_values,
            }
            if semantic_type in {"integer", "float", "decimal"}:
                numeric_series = series.drop_nulls()
                if semantic_type == "float":
                    numeric_series = numeric_series.drop_nans()
                minimum = numeric_series.min()
                maximum = numeric_series.max()
                numeric_sum = (
                    numeric_series.to_frame()
                    .select(
                        _polars_profile_sum_expression(pl.col(series.name), numeric_series.dtype, semantic_type).alias(
                            "__open_wrangler_sum"
                        )
                    )
                    .item()
                )
                statistics_series = _polars_widened_float(numeric_series, numeric_series.dtype)
                numeric_summary: dict[str, Any] = {
                    "min": _maybe_float(minimum),
                    "max": _maybe_float(maximum),
                    "mean": _maybe_float(statistics_series.mean()),
                    "median": _maybe_float(statistics_series.median()),
                    "q1": _maybe_float(statistics_series.quantile(0.25, interpolation="linear")),
                    "q3": _maybe_float(statistics_series.quantile(0.75, interpolation="linear")),
                    "std": _maybe_float(statistics_series.std()),
                }
                numeric_summary.update(normalized_numeric_sum(numeric_sum, semantic_type))
                if semantic_type in {"integer", "decimal"} and numeric_series.len() > 0:
                    numeric_summary["exactMin"] = normalize_cell(minimum)
                    numeric_summary["exactMax"] = normalize_cell(maximum)
                summary["numeric"] = {key: value for key, value in numeric_summary.items() if value is not None}
                summary["visualization"] = _polars_numeric_visualization(numeric_series)
            elif semantic_type == "boolean":
                if boolean_counts is None:  # pragma: no cover - guarded by the semantic type
                    raise EngineError(f"The boolean profile distribution for {column} is missing.")
                summary["visualization"] = boolean_counts
            elif semantic_type in {"datetime", "date"}:
                if semantic_type == "datetime":
                    minimum, maximum = (
                        series.to_frame()
                        .select(
                            _polars_display_text(pl.col(series.name).min(), series.dtype).alias("min"),
                            _polars_display_text(pl.col(series.name).max(), series.dtype).alias("max"),
                        )
                        .row(0)
                    )
                else:
                    minimum, maximum = series.min(), series.max()
                summary["visualization"] = datetime_visualization(minimum, maximum)
            else:
                if semantic_type == "string":
                    summary["text"] = _polars_text_summary(series)
                summary["visualization"] = categorical_visualization(
                    summary["topValues"],
                    int(df.height) - int(null_counts.get(f"__open_wrangler_null_{index}", 0)) - summary["nanCount"],
                )
            summaries.append(summary)
        return summaries

    def _lazy_summaries(self, frame: Any, selected: list[tuple[str, str]]) -> list[dict[str, Any]]:
        import polars as pl

        if not selected:
            return []

        schema = frame.collect_schema()
        definitions = []
        metric_expressions = [pl.len().alias("__open_wrangler_total")]
        top_queries = []
        for index, (column, column_id) in enumerate(selected):
            raw_type = str(schema[column])
            semantic_type = infer_semantic_type(raw_type)
            prefix = f"__open_wrangler_{index}_"
            expression = _ow_polars_col(schema, column)
            valid_expression = expression.drop_nulls()
            if semantic_type == "float":
                valid_expression = valid_expression.drop_nans()
            metric_expressions.extend(
                [
                    expression.null_count().alias(f"{prefix}null"),
                    (expression.is_nan().fill_null(False).sum() if semantic_type == "float" else pl.lit(0)).alias(
                        f"{prefix}nan"
                    ),
                ]
            )
            if semantic_type in {"integer", "float", "decimal"}:
                finite_expression = (
                    expression.filter(expression.is_finite()) if semantic_type == "float" else expression.drop_nulls()
                )
                statistics_expression = _polars_widened_float(valid_expression, schema[column])
                metric_expressions.extend(
                    [
                        valid_expression.min().alias(f"{prefix}min"),
                        valid_expression.max().alias(f"{prefix}max"),
                        statistics_expression.mean().alias(f"{prefix}mean"),
                        statistics_expression.median().alias(f"{prefix}median"),
                        statistics_expression.quantile(0.25, interpolation="linear").alias(f"{prefix}q1"),
                        statistics_expression.quantile(0.75, interpolation="linear").alias(f"{prefix}q3"),
                        statistics_expression.std().alias(f"{prefix}std"),
                        _polars_profile_sum_expression(valid_expression, schema[column], semantic_type).alias(
                            f"{prefix}sum"
                        ),
                        finite_expression.min().alias(f"{prefix}hist_min"),
                        finite_expression.max().alias(f"{prefix}hist_max"),
                        finite_expression.len().alias(f"{prefix}hist_count"),
                        finite_expression.cast(pl.Float64).n_unique().alias(f"{prefix}hist_distinct"),
                    ]
                )
            elif semantic_type == "boolean":
                metric_expressions.extend(
                    [
                        (expression == pl.lit(True)).fill_null(False).sum().alias(f"{prefix}true"),
                        (expression == pl.lit(False)).fill_null(False).sum().alias(f"{prefix}false"),
                    ]
                )
            elif semantic_type in {"datetime", "date"}:
                minimum, maximum = expression.min(), expression.max()
                if semantic_type == "datetime":
                    minimum = _polars_display_text(minimum, schema[column])
                    maximum = _polars_display_text(maximum, schema[column])
                metric_expressions.extend(
                    [
                        minimum.alias(f"{prefix}min"),
                        maximum.alias(f"{prefix}max"),
                    ]
                )
            elif semantic_type == "string":
                text_lengths = expression.cast(pl.String, strict=False).str.len_chars()
                metric_expressions.extend(
                    [
                        (text_lengths == 0).fill_null(False).sum().alias(f"{prefix}text_empty"),
                        text_lengths.min().alias(f"{prefix}text_min"),
                        text_lengths.max().alias(f"{prefix}text_max"),
                        text_lengths.mean().alias(f"{prefix}text_mean"),
                    ]
                )

            count_name = f"__open_wrangler_count_{index}"
            if count_name == column:
                count_name += "_"
            # Equal counts keep first-occurrence order; value_counts leaves ties unordered.
            counted = (
                frame.select(valid_expression.alias("__ow_top_value"))
                .with_row_index("__ow_first")
                .group_by("__ow_top_value")
                .agg(pl.len().alias(count_name), pl.col("__ow_first").min())
            )
            top_queries.append(
                counted.select(
                    pl.len().alias("distinct"),
                    pl.struct("__ow_top_value", count_name)
                    .sort_by([count_name, "__ow_first"], descending=[True, False])
                    .head(10)
                    .implode()
                    .alias("top"),
                )
            )
            definitions.append((column, column_id, raw_type, semantic_type, prefix, count_name))

        metrics = frame.select(metric_expressions).collect(engine="streaming").row(0, named=True)
        top_results = self._collect_lazy_top_results(definitions, top_queries, schema)
        total_count = int(metrics["__open_wrangler_total"])

        numeric_histogram_queries = []
        numeric_histogram_columns = []
        numeric_histograms: dict[str, dict[str, Any]] = {}
        for column, _, _, semantic_type, prefix, _ in definitions:
            if semantic_type not in {"integer", "float", "decimal"}:
                continue
            finite_count = int(metrics[f"{prefix}hist_count"])
            bin_count = numeric_histogram_bin_count(
                finite_count,
                int(metrics[f"{prefix}hist_distinct"]),
            )
            minimum = _maybe_float(metrics[f"{prefix}hist_min"])
            maximum = _maybe_float(metrics[f"{prefix}hist_max"])
            edges = numeric_histogram_edges(minimum, maximum, bin_count)
            if not edges:
                numeric_histograms[column] = {"kind": "numeric", "bins": []}
                continue
            if minimum == maximum:
                numeric_histograms[column] = numeric_visualization_from_bin_counts(
                    minimum,
                    maximum,
                    [finite_count],
                )
                continue

            numeric_value = _ow_polars_col(schema, column).cast(pl.Float64, strict=False)
            finite = (
                _ow_polars_col(schema, column).is_finite().fill_null(False)
                if semantic_type == "float"
                else _ow_polars_col(schema, column).is_not_null()
            )
            count_expressions = []
            for bin_index in range(bin_count):
                if bin_index == 0:
                    interval = numeric_value < pl.lit(edges[1])
                elif bin_index == bin_count - 1:
                    interval = numeric_value >= pl.lit(edges[bin_index])
                else:
                    interval = (numeric_value >= pl.lit(edges[bin_index])) & (
                        numeric_value < pl.lit(edges[bin_index + 1])
                    )
                count_expressions.append(
                    (finite & interval.fill_null(False)).sum().alias(f"__open_wrangler_hist_{bin_index}")
                )
            numeric_histogram_queries.append(frame.select(count_expressions))
            numeric_histogram_columns.append((column, minimum, maximum))

        numeric_histogram_results = (
            pl.collect_all(numeric_histogram_queries, engine="streaming") if numeric_histogram_queries else []
        )
        for (column, minimum, maximum), histogram in zip(
            numeric_histogram_columns,
            numeric_histogram_results,
            strict=True,
        ):
            numeric_histograms[column] = numeric_visualization_from_bin_counts(
                minimum,
                maximum,
                histogram.row(0),
            )

        summaries = []
        for index, (column, column_id, raw_type, semantic_type, prefix, _) in enumerate(definitions):
            top_values, distinct_count = top_results[index]
            null_count = int(metrics[f"{prefix}null"])
            nan_count = int(metrics[f"{prefix}nan"])
            summary: dict[str, Any] = {
                "columnId": column_id,
                "column": column,
                "type": semantic_type,
                "rawType": raw_type,
                "totalCount": total_count,
                "nullCount": null_count,
                "nanCount": nan_count,
                "distinctCount": distinct_count,
                "topValues": top_values,
            }
            if semantic_type in {"integer", "float", "decimal"}:
                numeric_summary: dict[str, Any] = {
                    "min": _maybe_float(metrics[f"{prefix}min"]),
                    "max": _maybe_float(metrics[f"{prefix}max"]),
                    "mean": _maybe_float(metrics[f"{prefix}mean"]),
                    "median": _maybe_float(metrics[f"{prefix}median"]),
                    "q1": _maybe_float(metrics[f"{prefix}q1"]),
                    "q3": _maybe_float(metrics[f"{prefix}q3"]),
                    "std": _maybe_float(metrics[f"{prefix}std"]),
                }
                numeric_summary.update(normalized_numeric_sum(metrics[f"{prefix}sum"], semantic_type))
                if semantic_type in {"integer", "decimal"} and metrics[f"{prefix}min"] is not None:
                    numeric_summary["exactMin"] = normalize_cell(metrics[f"{prefix}min"])
                    numeric_summary["exactMax"] = normalize_cell(metrics[f"{prefix}max"])
                summary["numeric"] = {key: value for key, value in numeric_summary.items() if value is not None}
                visualization = numeric_histograms.get(column)
                if visualization is None:  # pragma: no cover - guarded by numeric histogram construction
                    raise EngineError(f"The numeric profile distribution for {column} is missing.")
                summary["visualization"] = visualization
            elif semantic_type == "boolean":
                summary["visualization"] = {
                    "kind": "boolean",
                    "trueCount": int(metrics[f"{prefix}true"]),
                    "falseCount": int(metrics[f"{prefix}false"]),
                }
            elif semantic_type in {"datetime", "date"}:
                summary["visualization"] = datetime_visualization(metrics[f"{prefix}min"], metrics[f"{prefix}max"])
            else:
                if semantic_type == "string":
                    text_summary: dict[str, int | float] = {
                        "emptyCount": int(metrics[f"{prefix}text_empty"]),
                    }
                    minimum = metrics[f"{prefix}text_min"]
                    maximum = metrics[f"{prefix}text_max"]
                    mean = metrics[f"{prefix}text_mean"]
                    if minimum is not None and maximum is not None and mean is not None:
                        text_summary.update(
                            {
                                "minLength": int(minimum),
                                "maxLength": int(maximum),
                                "meanLength": float(mean),
                            }
                        )
                    summary["text"] = text_summary
                summary["visualization"] = categorical_visualization(top_values, total_count - null_count - nan_count)
            summaries.append(summary)
        return summaries

    def analytics_values(
        self,
        frame: Any,
        projection: Sequence[tuple[int, str]],
        limit: int,
    ) -> dict[str, list[Any]]:
        import polars as pl

        visible = self._visible_columns(frame)
        bounded_limit = max(0, int(limit))
        if isinstance(frame, pl.LazyFrame):
            schema = frame.collect_schema()
            expressions = []
            aliases: list[tuple[str, str]] = []
            for index, (visible_position, column_id) in enumerate(projection):
                if (
                    not isinstance(visible_position, int)
                    or isinstance(visible_position, bool)
                    or visible_position < 0
                    or visible_position >= len(visible)
                ):
                    raise EngineError("The selected column is unavailable for analysis.")
                alias = f"__ow_analytics_{index}"
                expressions.append(_ow_polars_col(schema, visible[visible_position]).alias(alias))
                aliases.append((column_id, alias))
            collected = frame.select(expressions).head(bounded_limit).collect(engine="streaming")
            return {column_id: collected.get_column(alias).to_list() for column_id, alias in aliases}
        df = self.normalize(frame)
        values: dict[str, list[Any]] = {}
        for visible_position, column_id in projection:
            if (
                not isinstance(visible_position, int)
                or isinstance(visible_position, bool)
                or visible_position < 0
                or visible_position >= len(visible)
            ):
                raise EngineError("The selected column is unavailable for analysis.")
            values[column_id] = df[visible[visible_position]].head(bounded_limit).to_list()
        return values

    def health_samples(
        self,
        frame: Any,
        projection: Sequence[tuple[int, str]],
        limit: int,
    ) -> dict[str, list[Any]]:
        import polars as pl

        visible = self._visible_columns(frame)
        bounded_limit = max(0, int(limit))
        samples: dict[str, list[Any]] = {}
        if isinstance(frame, pl.LazyFrame):
            schema = frame.collect_schema()
            for visible_position, column_id in projection:
                if (
                    not isinstance(visible_position, int)
                    or isinstance(visible_position, bool)
                    or visible_position < 0
                    or visible_position >= len(visible)
                ):
                    raise EngineError("The selected column is unavailable for analysis.")
                alias = "__ow_health_sample"
                collected = (
                    frame.select(_ow_polars_col(schema, visible[visible_position]).alias(alias))
                    .filter(pl.col(alias).is_not_null())
                    .head(bounded_limit)
                    .collect(engine="streaming")
                )
                samples[column_id] = collected.get_column(alias).to_list()
            return samples
        df = self.normalize(frame)
        for visible_position, column_id in projection:
            if (
                not isinstance(visible_position, int)
                or isinstance(visible_position, bool)
                or visible_position < 0
                or visible_position >= len(visible)
            ):
                raise EngineError("The selected column is unavailable for analysis.")
            samples[column_id] = df[visible[visible_position]].drop_nulls().head(bounded_limit).to_list()
        return samples

    def _collect_lazy_top_results(
        self,
        definitions: list[tuple[str, str, str, str, str, str]],
        queries: list[Any],
        schema: Mapping[str, Any],
    ) -> list[tuple[list[dict[str, Any]], int]]:
        import polars as pl

        try:
            results = pl.collect_all(queries, engine="streaming")
        except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError):
            results = []
            for definition, query in zip(definitions, queries, strict=True):
                try:
                    results.append(query.collect(engine="streaming"))
                except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError) as error:
                    raise EngineError(
                        f"Polars could not compute exact summary counts for {definition[0]}: {error}"
                    ) from error

        collected = []
        for definition, result in zip(definitions, results, strict=True):
            column, _, _, semantic_type, _, count_name = definition
            dtype = schema[column]
            projected = _polars_temporal_expression(pl.element().struct.field("__ow_top_value"), dtype)
            if projected is not None:
                result = result.with_columns(
                    pl.col("top").list.eval(pl.element().struct.with_fields(projected.alias("__ow_top_value")))
                )
            row = result.row(0, named=True)
            top_values = []
            for item in row["top"]:
                if item["__ow_top_value"] is None:
                    continue
                cell = _polars_query_cell(counted_value(item["__ow_top_value"]), dtype)
                top_values.append(
                    {
                        "value": cell["display"],
                        "count": int(item[count_name]),
                        "selectionValue": typed_cell_selection_value(cell, semantic_type),
                    }
                )
            collected.append((top_values, int(row["distinct"])))
        return collected

    def _summary_counts(
        self,
        series: Any,
        column: str,
        semantic_type: str,
    ) -> tuple[list[dict[str, Any]], int, dict[str, Any] | None]:
        import polars as pl

        value_name = series.name
        valid = series.drop_nulls()
        if semantic_type == "float":
            valid = valid.drop_nans()

        try:
            count_name = "count_" if value_name == "count" else "count"
            first_name = "__ow_first_" if value_name == "__ow_first" else "__ow_first"
            # Equal counts keep first-occurrence order; value_counts leaves ties unordered.
            counts = (
                valid.to_frame()
                .with_row_index(first_name)
                .group_by(value_name)
                .agg(pl.len().alias(count_name), pl.col(first_name).min())
                .sort([count_name, first_name], descending=[True, False])
                .drop(first_name)
            )
            top = counts.head(10)
            top = _polars_prepare_temporal_cells(top, {value_name: series.dtype})
            rows = list(top.iter_rows(named=True))
            top_values = []
            for row in rows:
                if row[value_name] is None:
                    continue
                cell = _polars_query_cell(counted_value(row[value_name]), series.dtype)
                top_values.append(
                    {
                        "value": cell["display"],
                        "count": int(row[count_name]),
                        "selectionValue": typed_cell_selection_value(cell, semantic_type),
                    }
                )
            boolean_counts = None
            if semantic_type == "boolean":
                boolean_counts = {
                    "kind": "boolean",
                    "trueCount": sum(int(row[count_name]) for row in rows if row[value_name] is True),
                    "falseCount": sum(int(row[count_name]) for row in rows if row[value_name] is False),
                }
            return top_values, counts.height, boolean_counts
        except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError) as error:
            raise EngineError(f"Polars could not compute exact summary counts for {column}: {error}") from error

    def missing_count(self, frame: Any, column_position: int) -> int:
        import polars as pl

        columns = self._visible_columns(frame)
        if (
            not isinstance(column_position, int)
            or isinstance(column_position, bool)
            or column_position < 0
            or column_position >= len(columns)
        ):
            raise EngineError("The selected column is unavailable for missing-value counting.")
        column = columns[column_position]
        schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
        missing = _ow_polars_col(frame, column).is_null()
        if infer_semantic_type(str(schema[column])) == "float":
            missing = missing | _ow_polars_col(frame, column).is_nan()
        query = frame.select(missing.sum().alias("__open_wrangler_missing_count"))
        result = query.collect(engine="streaming") if isinstance(query, pl.LazyFrame) else query
        return int(result.item(0, 0) or 0)

    def header_stats(self, frame: Any) -> dict[str, Any]:
        import polars as pl

        if isinstance(frame, pl.LazyFrame):
            return self._lazy_header_stats(frame)

        df = self.normalize(frame)
        row_id = self._row_id_column(df)
        if row_id is not None:
            df = df.drop(row_id)
        if df.width == 0:
            return {"missingCells": 0, "missingRows": 0, "duplicateRows": 0, "missingValuesByColumn": []}

        missing_by_column = []
        missing_row_expression = None
        missing_cells = 0
        for column in df.columns:
            series = df[column]
            if column == "*" or (column.startswith("^") and column.endswith("$")):
                # Series expression dispatch also interprets its name as a selector.
                series = series.rename("__ow_profile_value")
            null_count = int(series.null_count())
            nan_count = self._nan_count(series)
            count = null_count + nan_count
            missing_cells += count
            missing_by_column.append({"column": column, "count": count})
            current = _ow_polars_col(df, column).is_null()
            if infer_semantic_type(str(series.dtype)) == "float":
                current = current | _ow_polars_col(df, column).is_nan()
            missing_row_expression = current if missing_row_expression is None else missing_row_expression | current

        missing_rows = (
            int(df.select(missing_row_expression.sum().alias("missingRows")).item())
            if missing_row_expression is not None and df.height
            else 0
        )
        return {
            "missingCells": missing_cells,
            "missingRows": missing_rows,
            "duplicateRows": int(df.height - df.unique(maintain_order=False).height) if df.height else 0,
            "missingValuesByColumn": missing_by_column,
        }

    def _lazy_header_stats(self, frame: Any) -> dict[str, Any]:
        import polars as pl

        visible = self._visible_columns(frame)
        if not visible:
            return {"missingCells": 0, "missingRows": 0, "duplicateRows": 0, "missingValuesByColumn": []}

        schema = frame.collect_schema()
        missing_expressions = []
        missing_row_expressions = []
        aliases: list[tuple[str, str]] = []
        for index, column in enumerate(visible):
            alias = f"__open_wrangler_missing_{index}"
            expression = _ow_polars_col(schema, column).is_null()
            count = _ow_polars_col(schema, column).null_count()
            if infer_semantic_type(str(schema[column])) == "float":
                expression = expression | _ow_polars_col(schema, column).is_nan().fill_null(False)
                count = count + _ow_polars_col(schema, column).is_nan().fill_null(False).sum()
            missing_expressions.append(count.alias(alias))
            missing_row_expressions.append(expression.fill_null(False))
            aliases.append((column, alias))

        metrics_query = frame.select(
            [
                pl.len().alias("__open_wrangler_rows"),
                pl.any_horizontal(missing_row_expressions).sum().alias("__open_wrangler_missing_rows"),
                *missing_expressions,
            ]
        )
        has_object = any(schema[column] == pl.Object for column in visible)
        queries = [metrics_query]
        if not has_object:
            queries.append(
                frame.select(_ow_polars_columns(frame, visible))
                .unique(maintain_order=False)
                .select(pl.len().alias("__open_wrangler_unique_rows"))
            )
        results = pl.collect_all(queries, engine="streaming")
        metrics = results[0].row(0, named=True)
        total_rows = int(metrics["__open_wrangler_rows"])
        duplicate_rows = None if total_rows else 0
        if not has_object:
            duplicate_rows = total_rows - int(results[1].item())
        missing_by_column = [{"column": column, "count": int(metrics[alias])} for column, alias in aliases]
        return {
            "missingCells": sum(item["count"] for item in missing_by_column),
            "missingRows": int(metrics["__open_wrangler_missing_rows"]),
            "duplicateRows": duplicate_rows,
            "missingValuesByColumn": missing_by_column,
        }

    def column_values(
        self, frame: Any, column: str, search: str | None = None, limit: int = 100
    ) -> tuple[list[dict[str, Any]], bool]:
        import polars as pl

        df = frame if isinstance(frame, pl.LazyFrame) else self.normalize(frame)
        schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
        if column not in schema:
            raise EngineError(f"Unknown Polars column: {column}")
        dtype = schema[column]
        column_type = infer_semantic_type(str(dtype))
        expression = _ow_polars_col(df, column).drop_nulls()
        if column_type == "float":
            expression = expression.drop_nans()
        series_df = df.select(expression)
        count_name = "count_" if column == "count" else "count"
        label_name = "label_" if column == "label" else "label"
        counts = series_df.group_by(_ow_polars_columns(series_df, [column])).len(name=count_name)
        if search and isinstance(counts, pl.LazyFrame):
            # Grouping first keeps the optimizer from spelling every row before the filter.
            counts = counts.collect(engine="streaming")
        elif not search:
            # Only values tied with or above the last listed count need a label for the tie-break.
            counts = counts.filter(pl.col(count_name) >= pl.col(count_name).top_k(limit + 1).min())
        counts = _polars_with_display_label(counts, column, dtype, label_name)
        label = pl.col(label_name)
        if column_type == "float":
            # Counting merges signed zeros under the label 0.0.
            zero = _ow_polars_col(counts, column) == 0
            counts = counts.with_columns(pl.when(zero).then(pl.lit("0.0")).otherwise(label).alias(label_name))
        if search:
            needle = str(search).translate(_ASCII_TO_LOWER)
            searched = label
            if isinstance(dtype, pl.Datetime):
                # Labels separate the time with ISO T; either separator finds them.
                needle = re.sub(r"(?<![a-z])t(?![a-z])", " ", needle)
                searched = searched.str.replace("T", " ", literal=True)
            counts = counts.filter(
                searched.str.replace_many(_ASCII_LOWER_REPLACEMENTS).str.contains(needle, literal=True)
            )
        ranking = [pl.col(count_name), label]
        counts = counts.top_k(limit + 1, by=ranking, reverse=[False, True]).sort(ranking, descending=[True, False])
        if isinstance(counts, pl.LazyFrame):
            counts = counts.collect(engine="streaming")
        counts = _polars_prepare_temporal_cells(counts, {column: dtype})
        values = []
        for row in counts.head(limit).iter_rows(named=True):
            cell = _polars_query_cell(counted_value(row[column]), dtype)
            item: dict[str, Any] = {
                "value": cell["display"],
                "count": int(row[count_name]),
            }
            selection = typed_cell_selection_value(cell, column_type)
            item["selectionValue"] = selection
            values.append(item)
        return values, counts.height > limit

    def view_row_position(self, frame: Any, model: Mapping[str, Any], view: Any, row: int) -> int:
        import polars as pl

        if not model.get("filters") and not model.get("sort"):
            return row
        df = frame if isinstance(frame, pl.LazyFrame) else self.normalize(frame)
        name = INTERNAL_ROW_ID_PREFIX + "find_position"
        while name in df.collect_schema().names():
            name += "_"
        positioned = self.apply_filter_model(df.with_row_index(name), model).slice(row, 1).select(name)
        if isinstance(positioned, pl.LazyFrame):
            positioned = positioned.collect(engine="streaming")
        return int(positioned.item())

    def find_masks(self, frame: Any, positions: Sequence[int], query: FindQuery) -> list[Any | None]:
        import polars as pl

        df = frame if isinstance(frame, pl.LazyFrame) else self.normalize(frame)
        schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
        visible = self._visible_columns(df)
        expressions = {}
        for index, position in enumerate(positions):
            column = visible[position]
            if not query.could_match(infer_semantic_type(str(schema[column]))):
                continue
            match = _polars_find_match(df, column, schema[column], query)
            if match is not None:
                expressions[index] = match.alias(f"match_{index}")
        masks: list[Any | None] = [None] * len(positions)
        if not expressions:
            return masks
        # One pass matches every column, including a filtered or sorted lazy view.
        result = df.select(list(expressions.values()))
        if isinstance(result, pl.LazyFrame):
            result = result.collect(engine="streaming")
        # Joined only after collection: a lazy plan may drop its sort before this aggregation.
        joined = result.select(
            pl.when(pl.col(name)).then(pl.lit("1")).otherwise(pl.lit("0")).str.join("").alias(name)
            for name in result.columns
        )
        for index in expressions:
            bits = joined.get_column(f"match_{index}").item()
            if "1" in bits:
                masks[index] = bits.encode("ascii")
        return masks

    def _predicate_expr(
        self,
        frame: Any,
        column: str,
        predicate: Mapping[str, Any],
        column_type: str | None = None,
        raw_type: Any | None = None,
    ) -> Any:
        import polars as pl

        operator = validate_view_predicate_operator(column_type, predicate.get("operator"))
        value = (
            coerce_typed_view_value(predicate.get("value"), column_type)
            if operator not in {"contains", "startsWith", "endsWith", "isNull", "isNotNull", "isNaN", "isNotNaN"}
            else predicate.get("value")
        )
        expr = _ow_polars_col(frame, column)
        if operator == "isNull":
            return expr.is_null()
        if operator == "isNotNull":
            return expr.is_not_null()
        if operator == "isNaN":
            return expr.is_nan().fill_null(False) if column_type == "float" else pl.lit(False)
        if operator == "isNotNaN":
            return expr.is_not_nan().fill_null(True) if column_type == "float" else pl.lit(True)
        if column_type in {"decimal", "datetime", "duration"} and raw_type is not None:
            values = [value]
            if operator == "between":
                values.append(coerce_typed_view_value(predicate.get("secondValue"), column_type))
            result = _polars_exact_filter(expr, raw_type, operator, values)
        else:
            typed_value = _polars_filter_literal(value, raw_type, operator)
            if operator == "equals":
                result = expr == typed_value
            elif operator == "notEquals":
                result = expr != typed_value
            elif operator == "contains":
                result = (
                    expr.cast(pl.Utf8)
                    .str.replace_many(_ASCII_LOWER_REPLACEMENTS)
                    .str.contains(str(value).translate(_ASCII_TO_LOWER), literal=True)
                )
            elif operator == "startsWith":
                result = expr.cast(pl.Utf8).str.starts_with(str(value))
            elif operator == "endsWith":
                result = expr.cast(pl.Utf8).str.ends_with(str(value))
            elif operator == "gt":
                result = expr > typed_value
            elif operator == "gte":
                result = expr >= typed_value
            elif operator == "lt":
                result = expr < typed_value
            elif operator == "lte":
                result = expr <= typed_value
            else:
                second_value = coerce_typed_view_value(predicate.get("secondValue"), column_type)
                typed_second = _polars_filter_literal(second_value, raw_type, operator)
                result = (expr >= typed_value) & (expr <= typed_second)
        valid = expr.is_not_null()
        if column_type == "float":
            valid = valid & expr.is_not_nan().fill_null(False)
        return result.fill_null(False) & valid

    def _nan_count(self, series: Any) -> int:
        if not series.dtype.is_float():
            return 0
        return int(series.is_nan().sum())

    def apply_transform(self, frame: Any, step: Mapping[str, Any]) -> Any:
        import polars as pl

        df = frame
        kind = str(step["kind"])
        params = step["params"]
        if kind == "sortRows":
            rules = [{**rule, "column": bound_column_name(rule["column"], kind)} for rule in params["rules"]]
            return self.apply_filter_model(df, {"filters": [], "sort": rules})
        if kind == "sliceRows":
            stratify = bound_column_name(params["stratifyColumn"], kind) if "stratifyColumn" in params else None
            return _polars_slice_rows(
                df,
                params["mode"],
                params.get("count"),
                params.get("percentage"),
                params.get("seed"),
                stratify,
            )
        if kind == "combineColumns":
            import polars as pl

            target = params["newColumn"]
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            if target in schema:
                raise EngineError("Combine columns output collides with an existing column.")
            expressions = [
                _ow_polars_col(df, bound_column_name(reference, kind)).cast(pl.String)
                for reference in params["columns"]
            ]
            delimiter = params["delimiter"]
            if params["nullHandling"] == "skipNulls":
                expression = pl.concat_str(expressions, separator=delimiter, ignore_nulls=True).fill_null("")
            elif params["nullHandling"] == "propagateNull":
                expression = pl.concat_str(expressions, separator=delimiter, ignore_nulls=False)
            else:
                expression = pl.concat_str(
                    [expression.fill_null("") for expression in expressions],
                    separator=delimiter,
                    ignore_nulls=False,
                )
            return df.with_columns(expression.alias(target))
        if kind == "joinTables":
            from ..join_tables import format_join_warning, resolve_join_variable

            if "file" in params:
                right = self._lookup_frame(params["file"]["path"], params["file"]["format"])
            else:
                resolved = resolve_join_variable(self.active_session_source, str(params["variable"]))
                right = self.normalize(resolved)
                if not isinstance(right, (pl.DataFrame, pl.LazyFrame)):
                    raise EngineError(
                        "Joining another live dataframe to a Polars session requires a Polars DataFrame or "
                        "LazyFrame variable."
                    )
            keys = [(bound_column_name(key["column"], kind), str(key["rightColumn"])) for key in params["keys"]]
            outputs = [(str(column["rightColumn"]), str(column["newColumn"])) for column in params["columns"]]
            summary: dict[str, int] = {}
            try:
                result = _polars_join_rows(df, right, params["joinType"], keys, outputs, summary)
            except ValueError as error:
                raise EngineError(str(error)) from error
            if summary:
                self._last_transform_warnings = [
                    format_join_warning(
                        params["joinType"],
                        summary["left_rows"],
                        summary["right_rows"],
                        summary["matched_left"],
                        summary["unmatched_left"],
                        summary["unmatched_right"],
                        summary["matched_pairs"],
                        summary["duplicate_right_rows"],
                    )
                ]
            return result
        if kind == "windowFunction":
            try:
                return _polars_window_function(
                    df,
                    str(params["function"]),
                    str(params["newColumn"]),
                    [bound_column_name(reference, kind) for reference in params["partitionBy"]],
                    [
                        (
                            bound_column_name(rule["column"], kind),
                            str(rule["direction"]),
                            str(rule["nulls"]),
                        )
                        for rule in params["orderBy"]
                    ],
                    column=bound_column_name(params["column"], kind) if "column" in params else None,
                    offset=int(params.get("offset", 1)),
                    window=int(params["window"]) if "window" in params else None,
                )
            except ValueError as error:
                raise EngineError(str(error)) from error
        if kind == "appendFile":
            from ..append_file import resolve_append_variable

            if "file" in params:
                right = self._lookup_frame(params["file"]["path"], params["file"]["format"])
            else:
                resolved = resolve_append_variable(self.active_session_source, str(params["variable"]))
                right = self.normalize(resolved)
                if not isinstance(right, (pl.DataFrame, pl.LazyFrame)):
                    raise EngineError(
                        "Appending another live dataframe to a Polars session requires a Polars DataFrame or "
                        "LazyFrame variable."
                    )
            try:
                return _polars_append_rows(df, right)
            except ValueError as error:
                raise EngineError(str(error)) from error
        if kind == "filterRows":
            return self.apply_filter_model(df, _bound_polars_filter_model(params["filterModel"]))
        if kind == "expression":
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            if params["newColumn"] in schema:
                raise EngineError("Expression output collides with an existing column.")
            expression = _polars_expression_value(self, df, params["expression"], params["resultType"], schema)
            dtype = {"float": pl.Float64, "string": pl.String, "boolean": pl.Boolean}[params["resultType"]]
            return df.with_columns(expression.cast(dtype).alias(params["newColumn"]))
        if kind == "conditionalColumn":
            column = bound_column_name(params["column"], kind)
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            if infer_semantic_type(str(schema[column])) != params["columnType"]:
                raise EngineError("Conditional column input type no longer matches its declared type.")
            if params["newColumn"] in schema:
                raise EngineError("Conditional column output collides with an existing column.")
            mask = self._predicate_expr(df, column, params["predicate"], params["columnType"], schema[column])
            dtype = pl.String if params["resultType"] == "string" else pl.Boolean
            result = (
                pl.when(mask)
                .then(pl.lit(params["trueValue"], dtype=dtype))
                .otherwise(pl.lit(params["falseValue"], dtype=dtype))
            )
            if params["predicate"]["operator"] not in {"isNull", "isNotNull", "isNaN", "isNotNaN"}:
                missing = _ow_polars_col(df, column).is_null()
                if params["columnType"] == "float":
                    missing = missing | _ow_polars_col(df, column).is_nan().fill_null(False)
                result = pl.when(missing).then(pl.lit(params["missingValue"], dtype=dtype)).otherwise(result)
            return df.with_columns(result.alias(params["newColumn"]))
        if kind == "dropMissingRows":
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            columns = (
                [bound_column_name(column, kind) for column in params["columns"]]
                if params.get("columns")
                else self._visible_columns(df)
            )
            if not columns:
                return df
            valid = [_polars_valid_value(_ow_polars_col(df, column), schema[column]) for column in columns]
            expression = pl.any_horizontal(valid) if params.get("how", "any") == "all" else pl.all_horizontal(valid)
            return df.filter(expression)
        if kind == "fillMissingValues":
            replacement = params["replacement"]
            for reference in selected_bound_columns(params, kind):
                column = bound_column_name(reference, kind)
                if replacement.get("kind") == "fallbackColumns":
                    df = _polars_fill_missing_from_columns(
                        df,
                        column,
                        [bound_column_name(fallback, kind) for fallback in replacement["columns"]],
                    )
                    continue
                if replacement.get("kind") == "directional":
                    order_rules = [
                        {
                            **rule,
                            "column": bound_column_name(rule["column"], kind),
                        }
                        for rule in replacement["orderBy"]
                    ]
                    df = _ow_polars_fill_missing_directional(
                        df,
                        column,
                        order_rules,
                        replacement["direction"],
                        replacement.get("maxGap"),
                    )
                    continue
                if replacement.get("kind") == "groupedStatistic":
                    df = _polars_fill_missing_grouped_statistic(
                        df,
                        column,
                        [bound_column_name(key, kind) for key in replacement["keys"]],
                        replacement["statistic"],
                    )
                    continue
                if replacement.get("kind") == "linearInterpolation":
                    df = _polars_fill_missing_linear_interpolation(
                        df,
                        column,
                        bound_column_name(replacement["coordinate"], kind),
                        replacement.get("maxGap"),
                        error_type=EngineError,
                    )
                    continue
                schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
                dtype = schema[column]
                expression = _ow_polars_col(df, column)
                if dtype.is_float():
                    expression = expression.fill_nan(None)
                if replacement.get("kind") == "mean":
                    if not dtype.is_float():
                        raise EngineError("Mean fill requires a floating-point column.")
                    if not _polars_has_missing(df, expression):
                        continue
                    fill_value = _polars_stable_float_mean(df, expression)
                    literal = pl.lit(fill_value).cast(dtype, strict=True)
                    df = df.with_columns(expression.fill_null(literal).alias(column))
                    continue
                if replacement.get("kind") == "mostFrequent":
                    if not _polars_has_missing(df, expression):
                        continue
                    fill_value = _polars_most_frequent_value(df, column, expression)
                    literal = pl.lit(fill_value).cast(dtype, strict=True)
                    df = df.with_columns(expression.fill_null(literal).alias(column))
                    continue
                if replacement.get("kind") == "median":
                    semantic_type = infer_semantic_type(str(dtype))
                    if semantic_type == "float":
                        aggregate = df.select(expression.median().alias("__ow_fill_median"))
                        median_frame = (
                            aggregate.collect(engine="streaming") if isinstance(aggregate, pl.LazyFrame) else aggregate
                        )
                        median = median_frame.item()
                        if median is None or (isinstance(median, float) and median != median):
                            raise EngineError(
                                "Cannot fill with the median because the selected column has no present numeric values."
                            )
                    else:
                        lower, upper = _polars_middle_values(df, expression)
                        if semantic_type == "integer":
                            median = exact_integer_median(lower, upper)
                        elif semantic_type == "decimal":
                            precision = int(getattr(dtype, "precision", None) or 38)
                            scale = int(getattr(dtype, "scale", None) or 0)
                            median = exact_decimal_median(lower, upper, precision, scale)
                        else:
                            raise EngineError(f"Cannot calculate a numeric median for Polars type {dtype}.")
                    literal = pl.lit(median).cast(dtype, strict=True)
                    df = df.with_columns(expression.fill_null(literal).alias(column))
                    continue
                fill_value = decode_fill_replacement(replacement)
                if dtype.base_type() == pl.Decimal:
                    fill_value = decimal_at_scale(
                        Decimal(fill_value),
                        int(getattr(dtype, "precision", None) or 38),
                        int(getattr(dtype, "scale", None) or 0),
                    )
                elif dtype.base_type() == pl.Datetime:
                    fill_value = require_datetime_fill_awareness(
                        fill_value, getattr(dtype, "time_zone", None) is not None
                    )
                promotes_string = infer_semantic_type(str(dtype)) == "string" and str(dtype).lower() not in {
                    "string",
                    "utf8",
                }
                if promotes_string:
                    if not _polars_has_missing(df, expression):
                        continue
                    expression = expression.cast(pl.String)
                    literal = pl.lit(fill_value).cast(pl.String)
                else:
                    literal = pl.lit(fill_value) if dtype == pl.Null else pl.lit(fill_value).cast(dtype, strict=True)
                df = df.with_columns(expression.fill_null(literal).alias(column))
            return df
        if kind == "markDuplicates":
            columns = [bound_column_name(column, kind) for column in params["columns"]]
            return df.with_columns(
                pl.struct(_ow_polars_columns(df, columns)).is_duplicated().alias(params["newColumn"])
            )
        if kind == "dropDuplicates":
            columns = (
                [bound_column_name(column, kind) for column in params["columns"]]
                if params.get("columns")
                else self._visible_columns(df)
            )
            if not columns:
                return df
            return df.unique(
                subset=_ow_polars_columns(df, columns),
                keep=params.get("keep", "first"),
                maintain_order=True,
            )
        if kind == "selectColumns":
            row_id = self._row_id_column(df)
            columns = [bound_column_name(column, kind) for column in params["columns"]]
            return df.select(_ow_polars_columns(df, [*([row_id] if row_id else []), *columns]))
        if kind == "dropColumns":
            return df.drop(_ow_polars_columns(df, [bound_column_name(column, kind) for column in params["columns"]]))
        if kind == "renameColumn":
            return df.rename({bound_column_name(params["column"], kind): params["newName"]})
        if kind == "cloneColumn":
            return df.with_columns(
                _ow_polars_col(df, bound_column_name(params["column"], kind)).alias(params["newName"])
            )
        if kind == "explodeList":
            row_id = self._row_id_column(df)
            public = df.drop(_ow_polars_columns(df, [row_id])) if row_id is not None else df
            try:
                return _polars_explode_list(public, bound_column_name(params["column"], kind))
            except ValueError as error:
                raise EngineError(str(error)) from error
        if kind == "extractStructFields":
            try:
                return _polars_extract_struct_fields(df, bound_column_name(params["column"], kind), params["fields"])
            except ValueError as error:
                raise EngineError(str(error)) from error
        if kind == "castColumn":
            dtype_attribute, strict = _polars_cast_target(params["dtype"])
            for reference in selected_bound_columns(params, kind):
                column = bound_column_name(reference, kind)
                expression = _ow_polars_col(df, column)
                if params["dtype"] in {"date", "datetime"}:
                    schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
                    expression = _polars_temporal_cast_expression(
                        expression, schema[column], getattr(pl, dtype_attribute), params.get("inputFormat")
                    )
                elif params["dtype"] == "string":
                    schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
                    col_dtype = schema[column]
                    if isinstance(col_dtype, pl.Duration):
                        expression = _polars_duration_text(expression, col_dtype.time_unit).alias(column)
                    else:
                        expression = expression.cast(pl.String, strict=strict)
                else:
                    schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
                    try:
                        expression = _polars_scalar_cast_expression(expression, schema[column], params["dtype"])
                    except ValueError as error:
                        raise EngineError(str(error)) from error
                df = df.with_columns(expression)
            return df
        if kind == "formula":
            if "terms" in params:
                return _apply_polars_formula_chain(df, params)
            left_column = bound_column_name(params["leftColumn"], kind)
            left = _ow_polars_col(df, left_column)
            if not params.get("rightColumn") and isinstance(params.get("value"), str):
                value = formula_scalar_value(params["value"])
                left, right = _polars_formula_integer_operands(
                    df, left_column, value, params["operator"], error_type=EngineError
                )
            else:
                right = (
                    _ow_polars_col(df, bound_column_name(params["rightColumn"], kind))
                    if params.get("rightColumn")
                    else pl.lit(params["value"])
                )
            expression = _polars_formula(left, right, params["operator"])
            if params["operator"] != "divide" and (
                params.get("rightColumn")
                or not isinstance(params.get("value"), str)
                or (
                    params["operator"] in {"add", "subtract", "multiply"}
                    and (df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema)[left_column] == pl.Boolean
                )
            ):
                _ow_polars_check_formula(
                    df,
                    left,
                    right,
                    params["operator"],
                    expression,
                    right_is_column=bool(params.get("rightColumn")),
                    error_type=EngineError,
                )
            return df.with_columns(expression.alias(params["newColumn"]))
        if kind == "textLength":
            column = bound_column_name(params["column"], kind)
            return df.with_columns(
                _ow_polars_col(df, column).cast(pl.String).str.len_chars().alias(params["newColumn"])
            )
        if kind == "denseRank":
            column = bound_column_name(params["column"], kind)
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            return df.with_columns(
                _polars_dense_rank(_ow_polars_col(df, column), schema[column], params["direction"]).alias(
                    params["newColumn"]
                )
            )
        if kind == "oneHotEncode":
            # The generated output columns depend on every observed category.
            # Previewing this operation is therefore an explicit user-requested
            # materialization boundary for an otherwise lazy session.
            eager = df.collect(engine="streaming") if isinstance(df, pl.LazyFrame) else df
            columns = [bound_column_name(column, kind) for column in params["columns"]]
            separator = params.get("prefixSeparator", "_")
            generated: list[tuple[str, Any, str, bool]] = []
            for column in columns:
                series = eager.get_column(column).rename("__ow_encoding_value").drop_nulls().unique()
                if isinstance(series.dtype, pl.Duration):
                    scale = 10 ** _POLARS_TIME_UNIT_DIGITS[series.dtype.time_unit]
                    for ticks in series.cast(pl.Int64).to_list():
                        label = duration_display(int(ticks), scale)
                        generated.append((column, int(ticks), f"{column}{separator}{label}", True))
                else:
                    for value in sorted(series.to_list(), key=str):
                        if str(value) and not (isinstance(value, float) and value != value):
                            generated.append((column, value, f"{column}{separator}{value}", False))
            generated.sort(key=lambda item: item[2])
            base = eager.drop(_ow_polars_columns(eager, columns)) if params.get("dropOriginal", True) else eager
            ensure_encoded_result_fits(len(self._visible_columns(base)) + len(generated), "One-hot encoding")
            ensure_output_columns_available(base.columns, [name for _, _, name, _ in generated], "One-hot encoding")
            if not generated:
                return base
            encoded = eager.select(
                [
                    (
                        (
                            _ow_polars_col(df, column).cast(pl.Int64) == pl.lit(value, dtype=pl.Int64)
                            if is_duration
                            else _ow_polars_col(df, column) == pl.lit(value)
                        )
                        .fill_null(False)
                        .cast(pl.Int8)
                        .alias(name)
                    )
                    for column, value, name, is_duration in generated
                ]
            )
            return base.hstack(encoded) if base.width else encoded
        if kind == "multiLabelBinarize":
            # The generated output columns depend on every observed label.
            # Previewing this operation is therefore an explicit user-requested
            # materialization boundary for an otherwise lazy session.
            eager = df.collect(engine="streaming") if isinstance(df, pl.LazyFrame) else df
            column = bound_column_name(params["column"], kind)
            delimiter = params["delimiter"]
            explode_options = (
                {"empty_as_null": True} if "empty_as_null" in signature(pl.Series.explode).parameters else {}
            )
            text = eager.select(_ow_polars_col(df, column).cast(pl.String)).to_series()
            # Each distinct value is split once, and one join spreads its labels over the rows.
            distinct = text.unique().drop_nulls()
            parts = distinct.str.split(delimiter)
            labels = sorted(
                label for label in parts.explode(**explode_options).drop_nulls().unique().to_list() if label
            )
            generated_names = [f"{params.get('prefix', f'{column}_')}{label}" for label in labels]
            base = eager.drop(_ow_polars_columns(eager, [column])) if params.get("dropOriginal", False) else eager
            ensure_encoded_result_fits(len(self._visible_columns(base)) + len(labels), "Multi-label binarization")
            ensure_output_columns_available(base.columns, generated_names, "Multi-label binarization")
            if not labels:
                return base
            key = "value"
            while key in generated_names:
                key = f"_{key}"
            flags = pl.DataFrame(
                [
                    distinct.alias(key),
                    *[
                        parts.list.contains(label).cast(pl.Int8).alias(name)
                        for label, name in zip(labels, generated_names, strict=True)
                    ],
                ]
            )
            encoded = (
                text.alias(key)
                .to_frame()
                .join(flags, on=key, how="left", maintain_order="left")
                .drop(key)
                .fill_null(pl.lit(0, pl.Int8))
            )
            return base.hstack(encoded) if base.width else encoded
        if kind == "splitTextColumns":
            column = bound_column_name(params["column"], kind)
            output_names = list(params["newColumns"])
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            ensure_output_columns_available(schema.names(), output_names, "Splitting text into columns")
            parts = _ow_polars_col(df, column).cast(pl.String).str.split(params["delimiter"])
            return df.with_columns(
                [parts.list.get(index, null_on_oob=True).alias(name) for index, name in enumerate(output_names)]
            )
        if kind == "pivotLonger":
            selected = [bound_column_name(column, kind) for column in params["columns"]]
            outputs = [params["labelColumn"], params["valueColumn"]]
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            _polars_require_pivot_output_names(schema.names(), outputs)
            first_dtype = schema[selected[0]]
            if any(not schema[name].is_(first_dtype) for name in selected[1:]):
                raise EngineError("Pivot-longer columns must have one exactly compatible Polars dtype.")
            row_count = self.shape(df)["rows"]
            if row_count is None:
                raise EngineError("Pivot longer requires an exact input row count before execution.")
            try:
                checked_pivot_longer_row_count(row_count, len(selected))
            except PivotLongerContractError as error:
                raise EngineError(str(error)) from error
            row_id = self._row_id_column(df)
            removed = {*selected, *([row_id] if row_id is not None else [])}
            unselected = [name for name in schema.names() if name not in removed]
            fragments = [
                df.select(
                    [
                        *[_ow_polars_col(df, name) for name in unselected],
                        pl.lit(public_name, dtype=pl.String).alias(params["labelColumn"]),
                        _ow_polars_col(df, selected_name).alias(params["valueColumn"]),
                    ]
                )
                for selected_name, public_name in zip(selected, selected, strict=True)
            ]
            return pl.concat(fragments, how="vertical")
        if kind == "pivotWider":
            identifiers, output_values, output_names, normalized = _polars_validate_pivot_wider(df, params)
            names_from = bound_column_name(params["namesFrom"], kind)
            values_from = bound_column_name(params["valuesFrom"], kind)
            expressions = [
                _ow_polars_col(normalized, values_from)
                .filter(_ow_polars_col(normalized, names_from).cast(pl.String) == key_value)
                .first()
                .alias(output_name)
                for key_value, output_name in zip(output_values, output_names, strict=True)
            ]
            if identifiers:
                return normalized.group_by(_ow_polars_columns(normalized, identifiers), maintain_order=True).agg(
                    expressions
                )
            group_name = f"{INTERNAL_ROW_ID_PREFIX}pivot_wider_group"
            # Validation guarantees present names; a column key keeps empty input empty.
            return (
                normalized.group_by(
                    _ow_polars_col(normalized, names_from).is_not_null().alias(group_name), maintain_order=True
                )
                .agg(expressions)
                .drop(group_name)
            )
        if kind == "extractRegexGroup":
            portable_regex_contract(params["pattern"], params["group"])
            column = bound_column_name(params["column"], kind)
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            ensure_output_columns_available(schema.names(), [params["newColumn"]], "Regex extraction")
            source = _ow_polars_col(df, column).cast(pl.String)
            oversize_query = df.select(
                (
                    (source.str.len_chars() > MAX_PORTABLE_REGEX_TEXT_CODE_POINTS)
                    | (source.str.len_bytes() > MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES)
                )
                .fill_null(False)
                .any()
                .alias("oversized")
            )
            oversized = (
                oversize_query.collect().item() if isinstance(oversize_query, pl.LazyFrame) else oversize_query.item()
            )
            if bool(oversized):
                raise EngineError(PORTABLE_REGEX_TEXT_LIMIT_MESSAGE)
            return df.with_columns(source.str.extract(params["pattern"], params["group"]).alias(params["newColumn"]))
        if kind == "lookupColumns":
            lookup = self._lookup_frame(params["file"]["path"], params["file"]["format"])
            keys = [(bound_column_name(key["column"], kind), key["lookupColumn"]) for key in params["keys"]]
            outputs = [(column["lookupColumn"], column["newColumn"]) for column in params["columns"]]
            try:
                return _polars_lookup_columns(df, lookup, keys, outputs)
            except ValueError as error:
                raise EngineError(str(error)) from error
        if kind == "replaceMatches":
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            for reference in params["columns"]:
                column = bound_column_name(reference, kind)
                temporal = isinstance(schema[column], pl.Datetime)
                pattern = _open_wrangler_replace_pattern(params["find"], params["matchCase"], temporal)
                try:
                    df = _polars_replace_matches(
                        df, column, pattern, params["replacement"], params["wholeCell"], params.get("row")
                    )
                except ValueError as error:
                    raise EngineError(str(error)) from error
            return df
        if kind in {"findReplace", "stripText", "splitText", "capitalizeText", "lowerText", "upperText"}:
            references = (
                selected_bound_columns(params, kind)
                if kind in {"stripText", "capitalizeText", "lowerText", "upperText"}
                else [params["column"]]
            )
            for reference in references:
                column = bound_column_name(reference, kind)
                target = params.get("newColumn", column)
                expression = _ow_polars_col(df, column).cast(pl.String)
                if kind == "findReplace":
                    expression = expression.str.replace_all(
                        params["find"], params["replacement"], literal=not params.get("regex", False)
                    )
                elif kind == "stripText":
                    expression = expression.str.strip_chars(params.get("characters") or DEFAULT_STRIP_CHARACTERS)
                elif kind == "splitText":
                    expression = expression.str.split(params["delimiter"]).list.get(params["index"], null_on_oob=True)
                elif kind == "capitalizeText":
                    expression = (
                        expression.str.slice(0, 1).str.to_uppercase() + expression.str.slice(1).str.to_lowercase()
                    )
                elif kind == "lowerText":
                    expression = expression.str.to_lowercase()
                else:
                    expression = expression.str.to_uppercase()
                df = df.with_columns(expression.alias(target))
            return df
        if kind == "minMaxScale":
            column = bound_column_name(params["column"], kind)
            dtype = df.collect_schema()[column] if isinstance(df, pl.LazyFrame) else df.schema[column]
            scaled = _polars_min_max_scale(_ow_polars_col(df, column), dtype)
            return df.with_columns(scaled.alias(params.get("newColumn", column)))
        if kind in {"roundNumber", "floorNumber", "ceilNumber"}:
            references = selected_bound_columns(params, kind) if kind == "roundNumber" else [params["column"]]
            for reference in references:
                column = bound_column_name(reference, kind)
                expression = _ow_polars_col(df, column)
                if kind == "roundNumber":
                    dtype = df.collect_schema()[column] if isinstance(df, pl.LazyFrame) else df.schema[column]
                    expression = _polars_round_exact(expression, dtype, int(params.get("decimals", 0)))
                else:
                    dtype = df.collect_schema()[column] if isinstance(df, pl.LazyFrame) else df.schema[column]
                    if dtype.base_type() == pl.Decimal:
                        assert isinstance(dtype, pl.Decimal)
                        coefficient = expression.to_physical()
                        divisor = pl.lit(10**dtype.scale, dtype=pl.Int128)
                        integral = coefficient // divisor
                        if kind == "ceilNumber":
                            integral = integral + (coefficient % divisor != 0).cast(pl.Int128)
                        expression = integral.cast(pl.Decimal(38, 0))
                    elif not dtype.is_integer():
                        expression = expression.cast(pl.Float64, strict=False)
                        expression = expression.floor() if kind == "floorNumber" else expression.ceil()
                df = df.with_columns(expression.alias(params.get("newColumn", column)))
            return df
        if kind == "binColumn":
            column = bound_column_name(params["column"], kind)
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            dtype = schema[column]
            exact = dtype.is_integer() or dtype.base_type() == pl.Decimal
            if isinstance(df, pl.LazyFrame):
                values = df.select(_ow_polars_col(df, column)).collect(engine="streaming").to_series().to_list()
            else:
                values = df.get_column(column).to_list()
            try:
                bins = _bin_column_values(values, str(params["method"]), params, exact)
            except ValueError as error:
                raise EngineError(str(error)) from error
            target = str(params["newColumn"])
            if target in schema.names():
                raise EngineError("Bin values output collides with an existing column.")
            result = pl.lit(pl.Series(target, bins, dtype=pl.Int64)).alias(target)
            return df.with_columns(result)
        if kind == "formatDatetime":
            column = bound_column_name(params["column"], kind)
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            expression = _ow_polars_col(df, column)
            if schema[column].base_type() not in {pl.Datetime, pl.Date}:
                expression = expression.cast(pl.String).str.to_datetime(strict=False)
            return df.with_columns(expression.dt.strftime(params["format"]).alias(params.get("newColumn", column)))
        if kind in {
            "extractDatetimePart",
            "truncateDatetime",
            "dateDiff",
            "dateAdd",
            "convertTimezone",
        }:
            try:
                schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
                if kind == "dateDiff":
                    start_column = bound_column_name(params["startColumn"], kind)
                    end_column = bound_column_name(params["endColumn"], kind)
                    expression = _polars_date_diff(
                        _ow_polars_col(df, start_column),
                        schema[start_column],
                        _ow_polars_col(df, end_column),
                        schema[end_column],
                        params["unit"],
                    )
                    return df.with_columns(expression.alias(params["newColumn"]))
                column = bound_column_name(params["column"], kind)
                dtype = schema[column]
                values = _ow_polars_col(df, column)
                if kind == "extractDatetimePart":
                    expression = _polars_extract_datetime_part(values, dtype, params["part"])
                elif kind == "truncateDatetime":
                    expression = _polars_truncate_datetime(values, dtype, params["part"])
                elif kind == "dateAdd":
                    expression = _polars_date_add(values, dtype, int(params["amount"]), params["unit"])
                else:
                    expression = _polars_convert_timezone(values, dtype, params["timezone"])
            except ValueError as error:
                raise EngineError(str(error)) from error
            return df.with_columns(expression.alias(params.get("newColumn", column)))
        if kind == "groupBy":
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            keys = [bound_column_name(reference, kind) for reference in params["keys"]]
            normalized = df.with_columns(
                [
                    _ow_polars_col(schema, key).fill_nan(None).alias(key)
                    if schema[key].is_float()
                    else _ow_polars_col(schema, key)
                    for key in keys
                ]
            )
            expressions = [
                _polars_aggregation(aggregation, schema[bound_column_name(aggregation["column"], kind)], schema)
                for aggregation in params["aggregations"]
            ]
            return normalized.group_by(_ow_polars_columns(normalized, keys), maintain_order=True).agg(expressions)
        if kind == "byExample":
            _polars_validate_datetime_examples(params)
            schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema
            scalar_checked_integers = _polars_program_uses_uint128(params["program"], schema)
            return df.with_columns(
                _polars_by_example_expression(
                    params["program"],
                    schema=schema,
                    scalar_checked_integers=scalar_checked_integers,
                ).alias(params["newColumn"])
            )
        if kind == "sqlQuery":
            try:
                query = validate_read_only_sql_query(params["query"])
            except SqlQueryError as error:
                raise EngineError(str(error)) from error
            row_id = self._row_id_column(df)
            visible = df.drop(row_id) if row_id is not None else df
            try:
                return visible.sql(query, table_name="df")
            except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError) as error:
                raise EngineError(f"Polars SQL query failed: {error}") from error
        if kind == "customCode":
            row_id = self._row_id_column(df)
            custom_frame = df.drop(row_id) if row_id is not None else df
            with capture_custom_code_output() as output:
                try:
                    result = execute_custom_code(str(params["code"]), custom_frame, {"pl": pl})
                except Exception as error:
                    raise EngineError(custom_code_error_message("Polars", error, output)) from error
                if not self.detect(result):
                    raise EngineError(
                        append_custom_code_output(
                            "Custom Polars code must assign a Polars DataFrame, LazyFrame, or Series to result.", output
                        )
                    )
                result = result.to_frame() if isinstance(result, pl.Series) else result
            if isinstance(result, pl.LazyFrame):
                result = pl.collect_all([result], engine="in-memory")[0].lazy()
            return result
        raise EngineError(f"Polars does not implement transformation: {kind}")

    def validate_transform_preflight(
        self,
        frame: Any,
        step: Mapping[str, Any],
        input_shape: SessionDataShape,
    ) -> None:
        if step.get("kind") == "pivotWider":
            _polars_validate_pivot_wider(frame, step["params"])
            return
        if step.get("kind") != "pivotLonger":
            return
        import polars as pl

        params = step["params"]
        selected = [bound_column_name(column, "pivotLonger") for column in params["columns"]]
        schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
        _polars_require_pivot_output_names(schema.names(), [params["labelColumn"], params["valueColumn"]])
        first_dtype = schema[selected[0]]
        if any(not schema[name].is_(first_dtype) for name in selected[1:]):
            raise EngineError("Pivot-longer columns must have one exactly compatible Polars dtype.")

    def _row_id_column(self, frame: Any) -> str | None:
        import polars as pl

        columns = frame.collect_schema().names() if isinstance(frame, pl.LazyFrame) else frame.columns
        return next((name for name in columns if name.startswith(INTERNAL_ROW_ID_PREFIX)), None)

    def _visible_columns(self, frame: Any) -> list[str]:
        import polars as pl

        columns = frame.collect_schema().names() if isinstance(frame, pl.LazyFrame) else frame.columns
        return [name for name in columns if not name.startswith(INTERNAL_ROW_ID_PREFIX)]

    def transform_warnings(self, step: Mapping[str, Any]) -> list[str]:
        if str(step.get("kind")) != "joinTables":
            return []
        return list(vars(self).get("_last_transform_warnings", []))

    def compile_plan(self, steps: Iterable[Mapping[str, Any]], *, function_name: str = "clean_data") -> str:
        from ._polars_generated_code import compile_polars_plan

        return compile_polars_plan(
            steps,
            function_name=function_name,
            validate_datetime_examples=_polars_validate_datetime_examples,
            explode_max_rows=_POLARS_EXPLODE_MAX_ROWS,
        )

    def compile_runnable_script(
        self,
        steps: Iterable[Mapping[str, Any]],
        *,
        source: Mapping[str, Any],
        row_axis_policy: str | None = None,
        result_schema: Sequence[Mapping[str, Any]] | None = None,
    ) -> str:
        from ..runnable_script import (
            assemble_python_script,
            default_runnable_csv_options,
            python_literal,
            runnable_dataset_options,
            runnable_source_format,
            runnable_source_options,
            validate_runnable_script_source,
        )

        validate_runnable_script_source(source)
        dataset_options = runnable_dataset_options(source)
        del row_axis_policy
        plan = list(steps)
        from ..append_file import validate_runnable_append_steps
        from ..join_tables import validate_runnable_join_steps

        validate_runnable_append_steps(plan)
        validate_runnable_join_steps(plan)
        clean_code = self.compile_plan(plan)
        format_name = runnable_source_format(source)
        source_options = runnable_source_options(source)
        csv_options = default_runnable_csv_options("polars", source)
        columns = list(result_schema or [])
        has_duration = any(
            str(column.get("type")) == "duration" or str(column.get("rawType", "")).startswith("Duration")
            for column in columns
        )
        needs_dialect_guard = _polars_csv_dialect_needs_guard(
            columns,
            str(csv_options["delimiter"]),
            str(csv_options["quoteChar"]),
        )
        format_labels = {
            "csv": "CSV",
            "tsv": "TSV",
            "parquet": "Parquet",
            "jsonl": "JSON Lines",
            "excel": "Excel",
            "arrow": "Arrow IPC",
        }

        top_level: list[str] = []
        if dataset_options is not None:
            dataset_glob = str(dataset_options["glob"])
            hive = bool(dataset_options["hivePartitioning"])
            if format_name == "parquet":
                dataset_literal = (
                    f"pl.scan_parquet(files, hive_partitioning={python_literal(hive)}, glob=False, low_memory=True)"
                )
                format_label_text = "Parquet dataset"
            else:
                delimiter = source_options.get("delimiter")
                if not isinstance(delimiter, str) or not delimiter:
                    delimiter = "\t" if format_name == "tsv" else ","
                quote_char = source_options.get("quoteChar")
                if not isinstance(quote_char, str) or not quote_char:
                    quote_char = '"'
                encoding = (
                    "utf8-lossy" if str(source_options.get("encoding", "utf8")).lower() == "utf8-lossy" else "utf8"
                )
                scan_args = ["glob=False", "raise_if_empty=False", "low_memory=True"]
                if delimiter != ",":
                    scan_args.append(f"separator={python_literal(delimiter)}")
                if quote_char != '"':
                    scan_args.append(f"quote_char={python_literal(quote_char)}")
                if encoding != "utf8":
                    scan_args.append(f"encoding={python_literal(encoding)}")
                if source_options.get("hasHeader") is False:
                    scan_args.append("has_header=False")
                if source_options.get("lineEnding") == "cr":
                    scan_args.append('eol_char="\\r"')
                dataset_literal = f"pl.scan_csv(files, {', '.join(scan_args)})"
                format_label_text = "CSV dataset" if format_name == "csv" else "TSV dataset"
            top_level.append(
                f'''def read_input(path):
    """Scan the {format_label_text} directory with Polars streaming."""
    if not path.is_dir():
        raise ValueError(f"Expected a dataset directory: {{path}}")
    base = path.resolve()
    files = sorted(
        str(item)
        for item in base.glob({python_literal(dataset_glob)})
        if item.is_file() and item.resolve().is_relative_to(base)
    )
    if not files:
        raise ValueError("No files match the dataset glob.")
    return {dataset_literal}'''
            )
        if dataset_options is None and format_name in {"csv", "tsv"}:
            suffix = f".{format_name}"
            delimiter = source_options.get("delimiter")
            if not isinstance(delimiter, str) or not delimiter:
                delimiter = "\t" if format_name == "tsv" else ","
            quote_char = source_options.get("quoteChar")
            if not isinstance(quote_char, str) or not quote_char:
                quote_char = '"'
            requested_encoding = str(source_options.get("encoding", "utf8")).lower()
            encoding = "utf8-lossy" if requested_encoding == "utf8-lossy" else "utf8"
            read_args = ["glob=False", "raise_if_empty=False"]
            if delimiter != ",":
                read_args.append(f"separator={python_literal(delimiter)}")
            if quote_char != '"':
                read_args.append(f"quote_char={python_literal(quote_char)}")
            if encoding != "utf8":
                read_args.append(f"encoding={python_literal(encoding)}")
            if source_options.get("hasHeader") is False:
                read_args.append("has_header=False")
            if source_options.get("lineEnding") == "cr":
                read_args.append('eol_char="\\r"')
            top_level.append(
                f'''def read_input(path):
    """Read the {format_labels[format_name]} input with the options used by the Open Wrangler session."""
    if path.suffix.lower() != "{suffix}":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return pl.read_csv(str(path), {", ".join(read_args)})'''
            )
        elif dataset_options is None and format_name == "parquet":
            top_level.append(
                '''def read_input(path):
    """Read the Parquet input with Polars."""
    if path.suffix.lower() != ".parquet":
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pl.read_parquet(str(path), glob=False)'''
            )
        elif dataset_options is None and format_name == "jsonl":
            top_level.append(
                '''def read_input(path):
    """Read the JSON Lines input with Polars."""
    if path.suffix.lower() not in {".jsonl", ".ndjson"}:
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pl.read_ndjson(str(path))'''
            )
        elif dataset_options is None and format_name == "arrow":
            top_level.append(
                '''def read_input(path):
    """Read the Arrow IPC input with Polars."""
    if path.suffix.lower() not in {".arrow", ".feather"}:
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pl.read_ipc(str(path))'''
            )
        elif dataset_options is None:
            suffix = Path(str(source.get("path") or "")).suffix.lower()
            if "sheetName" in source_options:
                sheet_arg = f"sheet_name={python_literal(source_options['sheetName'])}"
            else:
                sheet_arg = f"sheet_id={int(source_options.get('sheetIndex', 0)) + 1}"
            top_level.append(
                f'''def read_input(path):
    """Read the Excel input with the selected sheet."""
    if path.suffix.lower() != "{suffix}":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return pl.read_excel(str(path), {sheet_arg}, engine="calamine")'''
            )

        if has_duration:
            top_level.append(_POLARS_DURATION_HELPERS)
        if needs_dialect_guard:
            top_level.append(_POLARS_CSV_DIALECT_HELPER)

        csv_args: list[str] = []
        if csv_options["delimiter"] != ",":
            csv_args.append(f"separator={python_literal(csv_options['delimiter'])}")
        if csv_options["quoteChar"] != '"':
            csv_args.append(f"quote_char={python_literal(csv_options['quoteChar'])}")
        if not csv_options["header"]:
            csv_args.append("include_header=False")
        csv_arg_text = ", " + ", ".join(csv_args) if csv_args else ""
        csv_branch_lines = []
        if needs_dialect_guard:
            csv_branch_lines.append(
                f"        validate_csv_dialect(frame, {python_literal(csv_options['delimiter'])}, "
                f"{python_literal(csv_options['quoteChar'])})"
            )
        if has_duration:
            csv_branch_lines.append("        frame = format_csv_durations(frame)")
        csv_branch_lines.append(
            f"        (frame.sink_csv if isinstance(frame, pl.LazyFrame) else frame.write_csv)(str(path){csv_arg_text})"
        )
        top_level.append(
            f'''def write_output(frame, path):
    """Write the cleaned dataframe in the format selected by the output extension."""
    suffix = path.suffix.lower()
    if suffix == ".csv":
{chr(10).join(csv_branch_lines)}
    elif suffix == ".parquet":
        (frame.sink_parquet if isinstance(frame, pl.LazyFrame) else frame.write_parquet)(str(path))
    elif suffix == ".jsonl":
        (frame.sink_ndjson if isinstance(frame, pl.LazyFrame) else frame.write_ndjson)(str(path), check_extension=False)
    elif suffix == ".xlsx":
        from openpyxl import Workbook
        import json
        data = frame.collect() if isinstance(frame, pl.LazyFrame) else frame
        workbook = Workbook(write_only=True)
        sheet = workbook.create_sheet("Data")
        sheet.append(data.columns)
        for row in data.iter_rows():
            sheet.append([json.dumps(v, default=str) if isinstance(v, (list, dict, tuple)) else v for v in row])
        workbook.save(str(path))
    elif suffix in {{".feather", ".ipc"}}:
        (frame.sink_ipc if isinstance(frame, pl.LazyFrame) else frame.write_ipc)(str(path))
    else:
        raise ValueError("output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, or .ipc")


def run_plan(input_path, output_path):
    """Read the input file, run clean_data, and write the result."""
    result = clean_data(read_input(input_path))
    write_output(result, output_path)'''
        )

        return assemble_python_script(
            description=f"Run this Open Wrangler cleaning plan on a {format_labels[format_name]} file.",
            imports=[
                "import argparse",
                "from pathlib import Path",
                "import polars as pl",
            ],
            top_level=top_level,
            clean_code=clean_code,
        )


def _polars_validate_datetime_examples(params: Mapping[str, Any]) -> None:
    program = params["program"]
    if program["kind"] != "datetimeFormat" or not any(
        token in program[field] for field in ("inputFormat", "outputFormat") for token in ("%B", "%b")
    ):
        return

    import polars as pl

    reference = program["input"]["column"]
    input_index = next(index for index, column in enumerate(params["sourceColumns"]) if column["id"] == reference["id"])
    examples = params["examples"]
    message = "Polars cannot reproduce these date examples. Use numeric month values or Custom Code."
    try:
        values = pl.Series(
            bound_column_name(reference, "byExample"),
            [example["inputs"][input_index] for example in examples],
            dtype=pl.String,
            strict=False,
        )
        example_frame = pl.DataFrame([values])
        actual = (
            example_frame.select(_polars_by_example_expression(program, schema=example_frame.schema))
            .to_series()
            .to_list()
        )
    except (pl.exceptions.PolarsError, TypeError, ValueError):
        raise EngineError(message) from None
    if actual != [example["output"] for example in examples]:
        raise EngineError(message)


def _polars_by_example_expression(
    program: Mapping[str, Any],
    *,
    schema: Mapping[str, Any],
    scalar_checked_integers: bool = False,
) -> Any:
    import polars as pl

    def child(value: Mapping[str, Any]) -> Any:
        return _polars_by_example_expression(value, schema=schema, scalar_checked_integers=scalar_checked_integers)

    kind = program["kind"]
    if kind == "column":
        return _ow_polars_col(schema, bound_column_name(program["column"], "byExample"))
    if kind == "literal":
        return pl.lit(program.get("value"))
    if kind == "slice":
        start = program["start"]
        stop = program.get("stop")
        length = None if stop is None else stop - start
        return child(program["input"]).cast(pl.String).str.slice(start, length)
    if kind == "split":
        return (
            child(program["input"])
            .cast(pl.String)
            .str.split(program["delimiter"])
            .list.get(program["index"], null_on_oob=True)
        )
    if kind == "concat":
        return pl.concat_str([child(part) for part in program["parts"]], separator="")
    if kind == "regexExtract":
        return child(program["input"]).cast(pl.String).str.extract(program["pattern"], group_index=program["group"])
    if kind == "regexReplace":
        replacement = str(program["replacement"]).replace("$", "$$")
        return child(program["input"]).cast(pl.String).str.replace_all(program["pattern"], replacement)
    if kind == "case":
        value = child(program["input"]).cast(pl.String)
        if program["style"] == "lower":
            return value.str.replace_many(list(_ASCII_UPPER), list(_ASCII_LOWER))
        if program["style"] == "upper":
            return value.str.replace_many(list(_ASCII_LOWER), list(_ASCII_UPPER))
        return value.str.slice(0, 1).str.replace_many(list(_ASCII_LOWER), list(_ASCII_UPPER)) + value.str.slice(
            1
        ).str.replace_many(list(_ASCII_UPPER), list(_ASCII_LOWER))
    if kind == "datetimeFormat":
        return (
            child(program["input"])
            .cast(pl.String)
            .str.strptime(pl.Datetime, format=program["inputFormat"], strict=False)
            .dt.strftime(program["outputFormat"])
        )
    if kind == "arithmetic":
        left = child(program["left"])
        right = child(program["right"])
        widens_integer = program.get("_owResultType") == "integer"
        if widens_integer:
            if scalar_checked_integers:
                return _polars_checked_integer_formula_scalar(left, right, str(program["operator"]))
            return _polars_checked_integer_formula(left, right, str(program["operator"]))
        return _polars_formula(
            left,
            right,
            program["operator"],
        )
    raise EngineError(f"Unsupported Polars by-example expression: {kind}")


def _polars_dense_rank(values: Any, dtype: Any, direction: str) -> Any:
    if not dtype.is_numeric():
        raise EngineError("Dense rank requires a numeric column.")
    if dtype.is_float():
        values = values.fill_nan(None)
    return values.rank(method="dense", descending=direction == "desc")


def _polars_middle_values(frame: Any, expression: Any) -> tuple[Any, Any]:
    import polars as pl

    ordered = expression.drop_nulls().sort()
    count_query = frame.select(ordered.len().alias("__ow_fill_count"))
    count_frame = count_query.collect(engine="streaming") if isinstance(count_query, pl.LazyFrame) else count_query
    count = int(count_frame.item())
    if count == 0:
        raise EngineError("Cannot fill with the median because the selected column has no present numeric values.")
    offset = (count - 1) // 2
    length = 2 if count % 2 == 0 else 1
    middle_query = frame.select(ordered.slice(offset, length).alias("__ow_fill_middle"))
    middle_frame = middle_query.collect(engine="streaming") if isinstance(middle_query, pl.LazyFrame) else middle_query
    values = middle_frame.to_series().to_list()
    if len(values) != length:
        raise EngineError("Polars could not retrieve the exact middle values for the median fill.")
    return values[0], values[-1]


def _polars_fill_missing_from_columns(frame: Any, target: str, fallbacks: list[str]) -> Any:
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    target_dtype = schema[target]
    output_dtype = target_dtype
    if target_dtype.base_type() == pl.Enum and any(schema[fallback] != target_dtype for fallback in fallbacks):
        # Enum domains are closed.  Check only values that can actually win the
        # ordered fallback chain; an unused later fallback must not widen an
        # otherwise unchanged Enum column.
        probe_target = _ow_polars_col(schema, target)
        probe_remaining = probe_target.is_null()
        probe_widening = pl.lit(False)
        for fallback in fallbacks:
            probe_candidate = _ow_polars_col(schema, fallback)
            if schema[fallback].is_float():
                probe_candidate = probe_candidate.fill_nan(None)
            probe_available = probe_candidate.is_not_null()
            probe_selected = probe_remaining & probe_available
            if schema[fallback] != target_dtype:
                probe_widening = probe_widening | (
                    probe_selected & probe_candidate.cast(target_dtype, strict=False).is_null()
                )
            probe_remaining = probe_remaining & ~probe_available
        probe_query = frame.select(probe_widening.any().alias("__ow_fill_enum_widens"))
        probe_result = probe_query.collect(engine="streaming") if isinstance(probe_query, pl.LazyFrame) else probe_query
        if bool(probe_result.item()):
            output_dtype = pl.String
    target_value = _ow_polars_col(schema, target)
    target_missing = target_value.is_null()
    if target_dtype.is_float():
        target_missing = target_missing | target_value.is_nan()
    remaining = target_missing
    candidates = []
    for fallback in fallbacks:
        fallback_dtype = schema[fallback]
        if target_dtype == pl.Float32 and fallback_dtype == pl.Float64:
            raise EngineError(
                f"Fallback column {fallback!r} cannot be represented exactly as Float32. "
                "Convert the target column to Float64 first."
            )
        if target_dtype.base_type() in {pl.Decimal, pl.Datetime} and fallback_dtype != target_dtype:
            raise EngineError(
                f"Fallback column {fallback!r} has Polars type {fallback_dtype}, not {target_dtype}. "
                "Convert the columns to one exact type before filling."
            )
        candidate = _ow_polars_col(schema, fallback)
        if fallback_dtype.is_float():
            candidate = candidate.fill_nan(None)
        available = candidate.is_not_null()
        # Mask values that cannot win before the strict cast.  A wider value
        # elsewhere in the fallback column must not fail a row whose target or
        # earlier fallback already supplied the result.
        selected = pl.when(remaining & available).then(candidate).otherwise(None)
        candidates.append(selected.cast(output_dtype, strict=True))
        remaining = remaining & ~available

    fallback_value = pl.coalesce(candidates)
    # Keep the original target scalar when no fallback resolves it.  In
    # particular, an unresolved float NaN remains NaN rather than becoming a
    # null merely because NaN participates in missing-value matching.
    output_target = target_value.cast(output_dtype, strict=True) if output_dtype != target_dtype else target_value
    result = pl.when(target_missing & fallback_value.is_not_null()).then(fallback_value).otherwise(output_target)
    return frame.with_columns(result.alias(target))


def _polars_fill_missing_grouped_statistic(
    frame: Any,
    target: str,
    keys: list[str],
    statistic: str,
) -> Any:
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    target_dtype = schema[target]
    object_columns = [column for column in [target, *keys] if schema[column] == pl.Object]
    if object_columns:
        raise EngineError(
            "Grouped fills require native scalar Polars columns; Object columns are not supported: "
            + ", ".join(object_columns)
        )
    target_value = _ow_polars_col(schema, target)
    if target_dtype.is_float():
        target_value = target_value.fill_nan(None)

    reserved = set(schema.names())

    def unique(base: str) -> str:
        candidate = base
        while candidate in reserved:
            candidate += "_"
        reserved.add(candidate)
        return candidate

    normalized_keys: list[str] = []
    key_expressions = []
    for index, key in enumerate(keys):
        name = unique(f"__ow_grouped_key_{index}")
        expression = _ow_polars_col(schema, key)
        if schema[key].is_float():
            expression = expression.fill_nan(None)
        normalized_keys.append(name)
        key_expressions.append(expression.alias(name))
    fill_name = unique("__ow_grouped_fill")

    normalized = frame.with_columns(key_expressions)
    if statistic == "mean":
        positive_name = unique("__ow_grouped_positive")
        negative_name = unique("__ow_grouped_negative")
        scale_name = unique("__ow_grouped_scale")
        scaled_name = unique("__ow_grouped_scaled")
        stats = normalized.group_by(normalized_keys, maintain_order=True).agg(
            (target_value == float("inf")).any().alias(positive_name),
            (target_value == float("-inf")).any().alias(negative_name),
            target_value.filter(target_value.is_finite()).abs().max().alias(scale_name),
        )
        annotated = normalized.join(
            stats,
            on=normalized_keys,
            how="left",
            nulls_equal=True,
            maintain_order="left",
        )
        summary = annotated.group_by(normalized_keys, maintain_order=True).agg(
            pl.col(positive_name).first(),
            pl.col(negative_name).first(),
            pl.col(scale_name).first(),
            (target_value / pl.col(scale_name)).filter(target_value.is_finite()).mean().alias(scaled_name),
        )
        fill = (
            pl.when(pl.col(positive_name) & pl.col(negative_name))
            .then(None)
            .when(pl.col(positive_name))
            .then(float("inf"))
            .when(pl.col(negative_name))
            .then(float("-inf"))
            .when(pl.col(scale_name).is_null())
            .then(None)
            .when(pl.col(scale_name) == 0)
            .then(0.0)
            .otherwise(pl.col(scaled_name).clip(-1.0, 1.0) * pl.col(scale_name))
            .cast(target_dtype, strict=True)
            .alias(fill_name)
        )
        summary = summary.select(*normalized_keys, fill)
    elif statistic == "mostFrequent":
        count_name = unique("__ow_grouped_count")
        maximum_name = unique("__ow_grouped_maximum")
        ties_name = unique("__ow_grouped_ties")
        counts = (
            normalized.filter(target_value.is_not_null())
            .group_by(
                [*[pl.col(name) for name in normalized_keys], _ow_polars_col(schema, target)], maintain_order=True
            )
            .len(name=count_name)
        )
        winners = counts.with_columns(pl.col(count_name).max().over(normalized_keys).alias(maximum_name)).filter(
            pl.col(count_name) == pl.col(maximum_name)
        )
        summary = winners.group_by(normalized_keys, maintain_order=True).agg(
            _ow_polars_col(schema, target).first().alias(fill_name),
            pl.len().alias(ties_name),
        )
        summary = summary.with_columns(
            pl.when(pl.col(ties_name) == 1)
            .then(pl.col(fill_name))
            .otherwise(None)
            .cast(target_dtype, strict=True)
            .alias(fill_name)
        ).drop(ties_name)
    elif target_dtype.is_float():
        lower_name = unique("__ow_grouped_lower")
        upper_name = unique("__ow_grouped_upper")
        summary = normalized.group_by(normalized_keys, maintain_order=True).agg(
            target_value.quantile(0.5, interpolation="lower").alias(lower_name),
            target_value.quantile(0.5, interpolation="higher").alias(upper_name),
        )
        lower = pl.col(lower_name)
        upper = pl.col(upper_name)
        finite = lower.is_finite() & upper.is_finite()
        same_sign = (lower < 0) == (upper < 0)
        midpoint = (
            pl.when(lower == upper)
            .then(lower)
            .when(finite & same_sign)
            .then(lower + ((upper - lower) / 2.0))
            .otherwise((lower / 2.0) + (upper / 2.0))
            .fill_nan(None)
            .cast(target_dtype, strict=True)
            .alias(fill_name)
        )
        summary = summary.select(*normalized_keys, midpoint)
    else:
        lower_name = unique("__ow_grouped_lower")
        upper_name = unique("__ow_grouped_upper")
        missing_name = unique("__ow_grouped_missing")
        present = target_value.drop_nulls()
        summary = normalized.group_by(normalized_keys, maintain_order=True).agg(
            present.sort().slice((present.len() - 1) // 2, 1).first().alias(lower_name),
            present.sort().slice(present.len() // 2, 1).first().alias(upper_name),
            target_value.is_null().any().alias(missing_name),
        )

        def calculate(item: dict[str, Any]) -> Any:
            if not item[missing_name] or item[lower_name] is None or item[upper_name] is None:
                return None
            lower = item[lower_name]
            upper = item[upper_name]
            if target_dtype.is_integer():
                return exact_integer_median(lower, upper)
            if isinstance(target_dtype, pl.Decimal):
                return exact_decimal_median(lower, upper, cast(int, target_dtype.precision), target_dtype.scale)
            raise EngineError("Grouped median requires an integer or decimal Polars column.")

        fill = (
            pl.struct(lower_name, upper_name, missing_name)
            .map_batches(
                lambda items: pl.Series(
                    [calculate(item) for item in items.struct.unnest().iter_rows(named=True)], dtype=target_dtype
                ),
                return_dtype=target_dtype,
                is_elementwise=True,
            )
            .alias(fill_name)
        )
        summary = summary.select(*normalized_keys, fill)

    if isinstance(frame, pl.LazyFrame):
        assert isinstance(normalized, pl.LazyFrame)
        mapping = summary if isinstance(summary, pl.LazyFrame) else summary.lazy()
        joined = normalized.join(
            mapping,
            on=normalized_keys,
            how="left",
            nulls_equal=True,
            maintain_order="left",
        )
    else:
        assert isinstance(normalized, pl.DataFrame)
        mapping = summary.collect(engine="streaming") if isinstance(summary, pl.LazyFrame) else summary
        joined = normalized.join(
            mapping,
            on=normalized_keys,
            how="left",
            nulls_equal=True,
            maintain_order="left",
        )
    eligible = target_value.is_null() & pl.col(fill_name).is_not_null()
    result = pl.when(eligible).then(pl.col(fill_name)).otherwise(_ow_polars_col(schema, target)).alias(target)
    return joined.with_columns(result).drop(*normalized_keys, fill_name)


def _polars_has_missing(frame: Any, expression: Any) -> bool:
    import polars as pl

    query = frame.select(expression.is_null().any().alias("__ow_fill_has_missing"))
    result = query.collect(engine="streaming") if isinstance(query, pl.LazyFrame) else query
    return bool(result.item())


def _polars_stable_float_mean(frame: Any, expression: Any) -> float:
    import polars as pl

    stats_query = frame.select(
        (expression == float("inf")).any().alias("__ow_fill_positive_infinity"),
        (expression == float("-inf")).any().alias("__ow_fill_negative_infinity"),
        expression.filter(expression.is_finite()).abs().max().alias("__ow_fill_scale"),
    )
    stats = stats_query.collect(engine="streaming") if isinstance(stats_query, pl.LazyFrame) else stats_query
    has_positive_infinity = bool(stats["__ow_fill_positive_infinity"][0])
    has_negative_infinity = bool(stats["__ow_fill_negative_infinity"][0])
    if has_positive_infinity and has_negative_infinity:
        raise EngineError("Cannot fill with the mean because positive and negative infinity make it undefined.")
    if has_positive_infinity:
        return float("inf")
    if has_negative_infinity:
        return float("-inf")
    scale = stats["__ow_fill_scale"][0]
    if scale is None:
        raise EngineError("Cannot fill with the mean because the selected column has no present numeric values.")
    scale = float(scale)
    if scale == 0:
        return 0.0
    mean_query = frame.select((expression / pl.lit(scale)).mean().alias("__ow_fill_scaled_mean"))
    mean_frame = mean_query.collect(engine="streaming") if isinstance(mean_query, pl.LazyFrame) else mean_query
    scaled_mean = float(mean_frame.item())
    return max(-1.0, min(1.0, scaled_mean)) * scale


def _polars_most_frequent_value(frame: Any, column: str, expression: Any) -> Any:
    import polars as pl

    reserved = {column}
    count_name = "__ow_fill_count"
    while count_name in reserved:
        count_name += "_"
    reserved.add(count_name)
    maximum_name = "__ow_fill_maximum"
    while maximum_name in reserved:
        maximum_name += "_"
    reserved.add(maximum_name)
    ties_name = "__ow_fill_ties"
    while ties_name in reserved:
        ties_name += "_"

    counts = (
        frame.select(expression.alias(column))
        .filter(_ow_polars_col(frame, column).is_not_null())
        .group_by(_ow_polars_col(frame, column))
        .len(name=count_name)
    )
    winners = counts.with_columns(pl.col(count_name).max().alias(maximum_name)).filter(
        pl.col(count_name) == pl.col(maximum_name)
    )
    query = winners.select(_ow_polars_col(frame, column).first().alias(column), pl.len().alias(ties_name))
    result = query.collect(engine="streaming") if isinstance(query, pl.LazyFrame) else query
    tie_count = int(result[ties_name][0])
    if tie_count == 0:
        raise EngineError("This column has no non-missing values. Choose a specific value.")
    if tie_count != 1:
        raise EngineError(
            f"This column has no single most common value: {tie_count} values are tied. Choose a specific value."
        )
    return result[column][0]


def _polars_valid_value(expression: Any, dtype: Any) -> Any:

    valid = expression.is_not_null()
    return valid & ~expression.is_nan() if dtype.is_float() else valid


def _polars_formula_integer_operands(
    frame: Any,
    column: str,
    value: Any,
    operator: str,
    *,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> "tuple[Any, Any]":  # noqa: UP037 - Avoid caller globals in emitted annotations.
    import polars as pl

    if not -(2**127) <= value < 2**128:
        raise error_type("Formula literal exceeds Polars native integer capacity.")
    dtype = (frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema)[column]
    left = _ow_polars_col(frame, column)
    return _polars_formula_integer_operands_expression(frame, left, dtype, value, operator, error_type=error_type)


def _polars_formula_integer_operands_expression(
    frame: Any,
    left: Any,
    dtype: Any,
    value: Any,
    operator: str,
    *,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> "tuple[Any, Any]":  # noqa: UP037 - Avoid caller globals in emitted annotations.
    import polars as pl

    if not -(2**127) <= value < 2**128:
        raise error_type("Formula literal exceeds Polars native integer capacity.")
    if not dtype.is_integer():
        literal_type = pl.Int64 if -(2**63) <= value < 2**63 else pl.Int128 if value < 2**127 else pl.UInt128
        return left, pl.lit(str(value)).cast(literal_type, strict=True)
    if operator == "power" and not 0 <= value < 2**32:
        raise error_type("Formula exponent exceeds Polars native integer exponent capacity.")
    # Only the selected two-value aggregate crosses into Python; arithmetic stays native.
    query = frame.select(left.min().alias("minimum"), left.max().alias("maximum"))
    bounds = (query.collect(engine="streaming") if isinstance(query, pl.LazyFrame) else query).row(0)
    low, high = bounds
    required = [value]
    if low is not None:
        required.extend((low, high))
        if operator == "add":
            required.extend((low + value, high + value))
        elif operator == "subtract":
            required.extend((low - value, high - value))
        elif operator == "multiply":
            required.extend((low * value, high * value))
        elif operator == "power":
            # A larger power of any integer outside -1/0/1 exceeds 128-bit capacity.
            if value > 127 and max(abs(low), abs(high)) > 1:
                raise error_type("Formula result exceeds Polars native integer capacity.")
            required.extend((low**value, high**value))
    width = int(str(dtype).removeprefix("U").removeprefix("Int"))
    minimum, maximum = min(required), max(required)
    unsigned = str(dtype).startswith("U") and minimum >= 0
    for bits in (8, 16, 32, 64, 128):
        if bits < width:
            continue
        for is_unsigned in (unsigned, not unsigned):
            target = getattr(pl, ("UInt" if is_unsigned else "Int") + str(bits), None)
            if target is None:
                continue
            bottom = 0 if is_unsigned else -(2 ** (bits - 1))
            top = 2**bits - 1 if is_unsigned else 2 ** (bits - 1) - 1
            if bottom <= minimum and maximum <= top:
                return left.cast(target, strict=True), pl.lit(str(value)).cast(target, strict=True)
    raise error_type("Formula operands or results exceed Polars native integer capacity.")


def _ow_polars_check_formula(
    frame: Any,
    left: Any,
    right: Any,
    operator: str,
    result: Any,
    *,
    right_is_column: bool = False,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> None:
    import polars as pl

    if operator == "divide":
        return
    query = frame if isinstance(frame, pl.LazyFrame) else frame.lazy()
    schema = query.select(left.alias("left"), right.alias("right"), result.alias("result")).collect_schema()
    left_type, right_type, dtype = schema["left"], schema["right"], schema["result"]
    if dtype == pl.UInt128 and operator in {"add", "subtract", "multiply"} and right_is_column:
        # Earlier owned column kernels can panic even when a one-row preview succeeds.
        version_parts = pl.__version__.split(".")
        supported_release = (
            len(version_parts) == 3
            and all(part.isdecimal() for part in version_parts)
            and tuple(int(part) for part in version_parts[:2]) >= (1, 36)
        )
        if not supported_release:
            raise error_type("Formula producing UInt128 from two columns requires stable Polars 1.36 or later.")
    if not (
        (left_type.is_integer() and right_type.is_integer())
        or (
            dtype.is_integer()
            and operator in {"add", "subtract", "multiply"}
            and all(value_type.is_integer() or value_type == pl.Boolean for value_type in (left_type, right_type))
        )
    ):
        return

    def unsigned_literal(value: int) -> Any:
        return pl.lit(str(value)).cast(pl.UInt128, strict=True)

    def magnitude(value: Any) -> Any:
        # Avoid negating signed MIN, and keep both native when branches representable.
        negative = pl.lit(0, dtype=pl.Int128) - (value.clip(upper_bound=-1).cast(pl.Int128) + 1)
        return (
            pl.when(value < 0)
            .then(negative.cast(pl.UInt128) + unsigned_literal(1))
            .otherwise(value.clip(lower_bound=0).cast(pl.UInt128))
        )

    if dtype.is_integer():
        bits = int(str(dtype).removeprefix("U").removeprefix("Int"))
        unsigned = str(dtype).startswith("U")
        bottom = 0 if unsigned else -(2 ** (bits - 1))
        top = 2**bits - 1 if unsigned else 2 ** (bits - 1) - 1
        minimum = pl.lit(str(bottom)).cast(dtype, strict=True)
        maximum = pl.lit(str(top)).cast(dtype, strict=True)
        if operator == "power":

            def root_limit(capacity: int, exponent: int) -> int:
                if exponent == 0:
                    return 2**128 - 1
                if exponent == 1:
                    return capacity
                low, high = 0, 1 << ((capacity.bit_length() + exponent - 1) // exponent)
                while low < high:
                    middle = (low + high + 1) // 2
                    if middle**exponent <= capacity:
                        low = middle
                    else:
                        high = middle - 1
                return low

            # At most two bounded native lists; row arithmetic and lookup stay in Polars.
            index = right.clip(lower_bound=0, upper_bound=127).cast(pl.UInt32)
            limit = (
                pl.lit([str(root_limit(top, exponent)) for exponent in range(128)])
                .cast(pl.List(pl.UInt128))
                .list.get(index)
            )
            if not unsigned:
                negative_limit = (
                    pl.lit([str(root_limit(-bottom, exponent)) for exponent in range(128)])
                    .cast(pl.List(pl.UInt128))
                    .list.get(index)
                )
                limit = pl.when((left < 0) & (right % 2 == 1)).then(negative_limit).otherwise(limit)
            limit = pl.when(right > 127).then(unsigned_literal(1)).otherwise(limit)
            absolute = left.cast(pl.UInt128) if unsigned else magnitude(left)
            # Native pow validates its UInt32 exponent even beside a missing base.
            safe = ((right >= 0) & (right < 2**32)).fill_null(True) & (absolute <= limit).fill_null(True)
        else:
            converted_left = left.cast(dtype, strict=False)
            converted_right = right.cast(dtype, strict=False)
            # A native promotion can silently introduce nulls. Only present pairs need conversion.
            safe = (left.is_null() | right.is_null()) | (converted_left.is_not_null() & converted_right.is_not_null())
            if unsigned:
                if operator == "add":
                    within_capacity = converted_left <= maximum - converted_right
                elif operator == "subtract":
                    within_capacity = converted_left >= converted_right
                elif operator == "multiply":
                    within_capacity = (converted_right == 0) | (
                        converted_left <= maximum // converted_right.clip(lower_bound=1)
                    )
                else:
                    within_capacity = pl.lit(True)
            else:
                positive = converted_right.clip(lower_bound=0)
                negative = converted_right.clip(upper_bound=0)
                if operator == "add":
                    within_capacity = (converted_left <= maximum - positive) & (converted_left >= minimum - negative)
                elif operator == "subtract":
                    within_capacity = (converted_left <= maximum + negative) & (converted_left >= minimum + positive)
                elif operator == "multiply":
                    left_absolute, right_absolute = magnitude(converted_left), magnitude(converted_right)
                    capacity = (
                        pl.when((converted_left < 0) != (converted_right < 0))
                        .then(unsigned_literal(-bottom))
                        .otherwise(unsigned_literal(top))
                    )
                    within_capacity = (right_absolute == 0) | (
                        left_absolute <= capacity // right_absolute.clip(lower_bound=1)
                    )
                else:
                    within_capacity = pl.lit(True)
            safe = safe & within_capacity.fill_null(True)
    elif dtype == pl.Float64 and all(
        int(str(value_type).removeprefix("U").removeprefix("Int")) <= 64 for value_type in (left_type, right_type)
    ):
        # Mixed UInt64/signed<=64 promotes to Float64; its exact reference fits Int128.
        exact_left, exact_right = left.cast(pl.Int128), right.cast(pl.Int128)
        if operator == "add":
            exact = exact_left + exact_right
        elif operator == "subtract":
            exact = exact_left - exact_right
        elif operator == "multiply":
            exact = exact_left * exact_right
        else:
            exact = exact_left % exact_right
        # Modulo zero retains native Float64 NaN, rather than replacing it with integer null.
        safe = (result.cast(pl.Int128, strict=False) == exact).fill_null(False) | exact.is_null()
    else:
        raise error_type("Formula operands exceed native integer capacity.")
    invalid = frame.select((~safe).any().alias("invalid"))
    if isinstance(invalid, pl.LazyFrame):
        invalid = invalid.collect(engine="streaming")
    if invalid.item():
        raise error_type("Formula exceeds native integer capacity or loses precision.")


def _polars_formula_dtype(frame: Any, expression: Any) -> Any:
    import polars as pl

    query = frame if isinstance(frame, pl.LazyFrame) else frame.lazy()
    return query.select(expression.alias("value")).collect_schema()["value"]


def _polars_formula_chain_step(
    frame: Any,
    left: Any,
    left_dtype: Any,
    term: Mapping[str, Any],
    *,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> "tuple[Any, Any]":  # noqa: UP037 - Avoid caller globals in emitted annotations.
    import polars as pl

    operator = str(term["operator"])
    right_ref = term.get("rightColumn")
    raw_value = term.get("value")
    if right_ref is not None:
        right = _ow_polars_col(frame, bound_column_name(right_ref, "formula"))
        right_is_column = True
    elif isinstance(raw_value, str):
        value = formula_scalar_value(raw_value)
        left, right = _polars_formula_integer_operands_expression(
            frame, left, left_dtype, value, operator, error_type=error_type
        )
        right_is_column = False
    else:
        right = pl.lit(formula_scalar_value(raw_value))
        right_is_column = False
    expression = _polars_formula(left, right, operator)
    if operator != "divide":
        _ow_polars_check_formula(
            frame,
            left,
            right,
            operator,
            expression,
            right_is_column=right_is_column,
            error_type=error_type,
        )
    return expression, _polars_formula_dtype(frame, expression)


def _apply_polars_formula_chain(frame: Any, params: Mapping[str, Any]) -> Any:
    import polars as pl

    left_column = bound_column_name(params["leftColumn"], "formula")
    left = _ow_polars_col(frame, left_column)
    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    left_dtype = schema[left_column]
    for term in formula_terms(params):
        left, left_dtype = _polars_formula_chain_step(frame, left, left_dtype, term, error_type=EngineError)
    return frame.with_columns(left.alias(params["newColumn"]))


_POLARS_EXPRESSION_DTYPES = {
    "float": "Float64",
    "number": "Float64",
    "string": "String",
    "boolean": "Boolean",
}


def _polars_expression_literal(value: Any, dtype: str) -> Any:
    import polars as pl

    return pl.lit(value, dtype=getattr(pl, _POLARS_EXPRESSION_DTYPES[dtype]))


def _polars_expression_finite(expression: Any) -> Any:
    import polars as pl

    return pl.when(expression.is_finite()).then(expression.cast(pl.Float64)).otherwise(pl.lit(None, dtype=pl.Float64))


def _polars_expression_arithmetic(left: Any, right: Any, operator: str) -> Any:
    import polars as pl

    if operator == "add":
        result = left + right
    elif operator == "subtract":
        result = left - right
    elif operator == "multiply":
        result = left * right
    elif operator == "divide":
        result = left / pl.when(right == 0).then(pl.lit(None, dtype=pl.Float64)).otherwise(right)
    elif operator == "modulo":
        divisor = pl.when(right == 0).then(pl.lit(None, dtype=pl.Float64)).otherwise(right)
        result = left - divisor * (left / divisor).floor()
    else:
        result = left.pow(right)
    return _polars_expression_finite(result)


def _polars_expression_logic(operands: list[Any], operator: str) -> Any:
    import polars as pl

    values = [operand.fill_null(False).cast(pl.Boolean) for operand in operands]
    if operator == "not":
        return ~values[0]
    result = values[0]
    for value in values[1:]:
        result = result & value if operator == "and" else result | value
    return result


def _polars_expression_value(
    engine: Any,
    frame: Any,
    node: Mapping[str, Any],
    result_type: str,
    schema: Mapping[str, Any],
) -> Any:
    import polars as pl

    kind = node["kind"]
    node_type = _expression_node_type(node)
    if kind == "literal":
        dtype = result_type if node_type == "null" else node_type
        return _polars_expression_literal(node["value"], dtype)
    if kind in {"column", "condition"}:
        reference = node["column"]
        column = bound_column_name(reference, "expression")
        if column not in schema:
            raise EngineError("Expression references a column outside the active dataframe.")
        if infer_semantic_type(str(schema[column])) != node["columnType"]:
            raise EngineError("Expression input type no longer matches its declared type.")
        expression = _ow_polars_col(frame, column)
        if kind == "condition":
            mask = engine._predicate_expr(frame, column, node["predicate"], node["columnType"], schema[column])
            return mask.fill_null(False).cast(pl.Boolean)
        if node_type == "number":
            return _polars_expression_finite(expression.cast(pl.Float64))
        if node_type == "string":
            return expression.cast(pl.String)
        return expression.cast(pl.Boolean)
    if kind == "binary":
        left = _polars_expression_value(engine, frame, node["left"], "number", schema)
        right = _polars_expression_value(engine, frame, node["right"], "number", schema)
        return _polars_expression_arithmetic(left, right, node["operator"])
    if kind == "call":
        function = node["function"]
        arguments = node["arguments"]
        if function in {"abs", "round", "clip", "log", "sqrt"}:
            value = _polars_expression_value(engine, frame, arguments[0], "number", schema)
            if function == "abs":
                return value.abs()
            if function == "round":
                digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
                return value.round(digits)
            if function == "clip":
                return value.clip(float(arguments[1]["value"]), float(arguments[2]["value"]))
            if function == "log":
                guarded = pl.when(value > 0).then(value.log()).otherwise(pl.lit(None, dtype=pl.Float64))
                return _polars_expression_finite(guarded)
            guarded = pl.when(value >= 0).then(value.sqrt()).otherwise(pl.lit(None, dtype=pl.Float64))
            return _polars_expression_finite(guarded)
        if function == "coalesce":
            values = [_polars_expression_value(engine, frame, argument, node_type, schema) for argument in arguments]
            return pl.coalesce(values)
        if function in {"lower", "upper", "trim"}:
            value = _polars_expression_value(engine, frame, arguments[0], "string", schema)
            if function == "lower":
                return value.str.to_lowercase()
            if function == "upper":
                return value.str.to_uppercase()
            return value.str.strip_chars(" \t\n\r\v\f")
        if function == "length":
            value = _polars_expression_value(engine, frame, arguments[0], "string", schema)
            return value.str.len_chars().cast(pl.Float64)
        if function == "concat":
            values = [_polars_expression_value(engine, frame, argument, "string", schema) for argument in arguments]
            return pl.concat_str(values, separator="", ignore_nulls=False)
        raise EngineError(f"Unsupported expression function: {function}")
    if kind == "logic":
        operands = [_polars_expression_value(engine, frame, operand, "boolean", schema) for operand in node["operands"]]
        return _polars_expression_logic(operands, node["operator"])
    if kind == "case":
        branches = [
            (
                _polars_expression_value(engine, frame, branch["when"], "boolean", schema),
                _polars_expression_value(engine, frame, branch["then"], result_type, schema),
            )
            for branch in node["branches"]
        ]
        otherwise = _polars_expression_value(engine, frame, node["otherwise"], result_type, schema)
        expression = None
        for condition, value in reversed(branches):
            condition = condition.fill_null(False).cast(pl.Boolean)
            expression = (
                pl.when(condition).then(value).otherwise(otherwise)
                if expression is None
                else pl.when(condition).then(value).otherwise(expression)
            )
        return expression if expression is not None else otherwise
    raise EngineError(f"Unsupported expression node: {kind}")


def _polars_formula(left: Any, right: Any, operator: str) -> Any:
    if operator == "add":
        return left + right
    if operator == "subtract":
        return left - right
    if operator == "multiply":
        return left * right
    if operator == "divide":
        return left / right
    if operator == "modulo":
        return left % right
    if operator == "power":
        return left**right
    raise EngineError(f"Unsupported formula operator: {operator}")


def _polars_program_column_names(value: Any) -> list[str]:
    names: list[str] = []

    def visit(node: Any) -> None:
        if isinstance(node, Mapping):
            if node.get("kind") == "column" and isinstance(node.get("column"), Mapping):
                name = node["column"].get("name")
                if isinstance(name, str) and name not in names:
                    names.append(name)
                return
            for item in node.values():
                visit(item)
        elif isinstance(node, list):
            for item in node:
                visit(item)

    visit(value)
    return names


def _polars_program_uses_uint128(program: Any, schema: Mapping[str, Any]) -> bool:
    import polars as pl

    return any(schema.get(name) == pl.UInt128 for name in _polars_program_column_names(program))


def _polars_program_needs_checked_integer_helpers(value: Any) -> bool:
    if isinstance(value, Mapping):
        if value.get("kind") == "arithmetic" and value.get("_owResultType") == "integer":
            return True
        return any(_polars_program_needs_checked_integer_helpers(item) for item in value.values())
    if isinstance(value, list):
        return any(_polars_program_needs_checked_integer_helpers(item) for item in value)
    return False


def _polars_checked_integer_sum_parts(parts: Mapping[str, Any]) -> int:
    total = sum(
        int(parts[f"_ow_limb_{index}"] or 0) * (_POLARS_INTEGER_LIMB_BASE**index)
        for index in range(_POLARS_INTEGER_LIMB_COUNT)
    )
    if not _PORTABLE_INTEGER_MIN <= total <= _PORTABLE_INTEGER_MAX:
        raise ValueError("Open Wrangler integer result exceeds the portable 38-digit envelope.")
    return total


def _polars_checked_integer_sum_result(parts: Any) -> Any:
    import polars as pl

    if parts.is_empty():
        return pl.Series([], dtype=pl.Int128)
    # Older supported Polars infers a small Python result as Int64.
    # Return a native Series so the physical callback type remains Int128.
    return pl.Series([_polars_checked_integer_sum_parts(parts.item())], dtype=pl.Int128)


def _polars_checked_integer_sum(expression: Any, dtype: Any) -> Any:
    """Build an exact, bounded-memory Polars integer sum expression.

    Polars' native Int128 accumulator wraps modulo 2**128, while Decimal(38,
    0) rejects native-wide values before opposite signs can cancel. Splitting
    each value into five base-1e9 limbs lets Polars aggregate a fixed amount of
    native state per group. A single Python finalizer combines those five
    scalars exactly; it never receives or materializes the group's rows.
    """

    import polars as pl

    native_type = pl.UInt128 if dtype == pl.UInt128 else pl.Int128
    remaining = expression if dtype == pl.UInt128 else expression.cast(pl.Int128)
    base = pl.lit(_POLARS_INTEGER_LIMB_BASE, dtype=native_type)
    limbs: list[Any] = []
    for index in range(_POLARS_INTEGER_LIMB_COUNT - 1):
        limbs.append((remaining % base).cast(pl.Int128).sum().alias(f"_ow_limb_{index}"))
        remaining = remaining // base
    limbs.append(remaining.cast(pl.Int128).sum().alias(f"_ow_limb_{_POLARS_INTEGER_LIMB_COUNT - 1}"))
    return pl.struct(limbs).map_batches(
        _polars_checked_integer_sum_result,
        return_dtype=pl.Int128,
        returns_scalar=True,
    )


def _polars_profile_sum_expression(expression: Any, dtype: Any, semantic_type: str) -> Any:
    if semantic_type == "integer":
        return _polars_checked_integer_sum(expression, dtype)
    return _polars_widened_float(expression, dtype).sum()


def _polars_widened_float(values: Any, dtype: Any) -> Any:
    import polars as pl

    # Narrow floats are profiled in Float64, as DuckDB and R do, so statistics cannot overflow.
    return values.cast(pl.Float64) if dtype.is_float() and dtype != pl.Float64 else values


def _polars_checked_integer_value(left: Any, right: Any, operator: str) -> int | None:
    if left is None or right is None:
        return None
    if operator == "add":
        result = int(left) + int(right)
    elif operator == "subtract":
        result = int(left) - int(right)
    elif operator == "multiply":
        result = int(left) * int(right)
    else:
        raise EngineError(f"Unsupported checked Polars integer operator: {operator}")
    if not _PORTABLE_INTEGER_MIN <= result <= _PORTABLE_INTEGER_MAX:
        raise ValueError("Open Wrangler integer result exceeds the portable 38-digit envelope.")
    return result


def _polars_checked_integer_formula_scalar(left: Any, right: Any, operator: str) -> Any:
    """Use Python integers only when a UInt128 operand cannot narrow to Int128."""

    import polars as pl

    def calculate(operands: Any) -> Any:
        return pl.Series(
            [
                _polars_checked_integer_value(left_value, right_value, operator)
                for left_value, right_value in operands.struct.unnest().iter_rows()
            ],
            dtype=pl.Int128,
        )

    return pl.struct(
        left.alias("_ow_left_operand"),
        right.alias("_ow_right_operand"),
    ).map_batches(calculate, return_dtype=pl.Int128, is_elementwise=True)


def _polars_checked_integer_formula(left: Any, right: Any, operator: str) -> Any:
    import polars as pl

    integer_type = pl.Int128
    decimal_type = pl.Decimal(38, 0)
    left = left.cast(integer_type)
    right = right.cast(integer_type)
    zero = pl.lit(0, dtype=integer_type)
    maximum = pl.lit(_PORTABLE_INTEGER_MAX, dtype=integer_type)
    minimum = pl.lit(_PORTABLE_INTEGER_MIN, dtype=integer_type)
    if operator == "add":
        positive = pl.when(right > 0).then(right).otherwise(zero)
        negative = pl.when(right < 0).then(right).otherwise(zero)
        safe = ((right <= 0) | (left <= maximum - positive)) & ((right >= 0) | (left >= minimum - negative))
    elif operator == "subtract":
        positive = pl.when(right > 0).then(right).otherwise(zero)
        negative = pl.when(right < 0).then(right).otherwise(zero)
        safe = ((right >= 0) | (left <= maximum + negative)) & ((right <= 0) | (left >= minimum + positive))
    elif operator == "multiply":
        left_in_range = left.is_between(minimum, maximum)
        right_in_range = right.is_between(minimum, maximum)
        left_magnitude = left.clip(_PORTABLE_INTEGER_MIN, _PORTABLE_INTEGER_MAX).abs()
        right_magnitude = right.clip(_PORTABLE_INTEGER_MIN, _PORTABLE_INTEGER_MAX).abs()
        nonzero = right_magnitude != 0
        divisor = pl.when(nonzero).then(right_magnitude).otherwise(pl.lit(1, dtype=integer_type))
        safe = (left == 0) | (right == 0) | (left_in_range & right_in_range & (left_magnitude <= maximum // divisor))
    else:
        raise EngineError(f"Unsupported checked Polars integer operator: {operator}")
    safe = safe.fill_null(True)
    checked_left = pl.when(safe).then(left).otherwise(zero)
    checked_right = pl.when(safe).then(right).otherwise(zero)
    result = {
        "add": checked_left + checked_right,
        "subtract": checked_left - checked_right,
        "multiply": checked_left * checked_right,
    }[operator]
    return (
        pl.when(safe)
        .then(result.cast(pl.String))
        .otherwise(pl.lit("Open Wrangler integer result exceeds the portable 38-digit envelope."))
        .cast(decimal_type, strict=True)
        .cast(pl.Int128)
    )


def _polars_aggregation(aggregation: Mapping[str, Any], dtype: Any, schema: Mapping[str, Any]) -> Any:
    expression = _ow_polars_col(schema, bound_column_name(aggregation["column"], "groupBy"))
    if dtype.is_float():
        expression = expression.fill_nan(None)
    operation = aggregation["operation"]
    method, drop_nulls, checked_integer_sum = _polars_group_aggregation_semantics(operation)
    if checked_integer_sum and dtype.is_integer():
        return _polars_checked_integer_sum(expression, dtype).alias(aggregation["alias"])
    if drop_nulls:
        expression = expression.drop_nulls()
    return getattr(expression, method)().alias(aggregation["alias"])


def _polars_group_aggregation_semantics(operation: str) -> tuple[str, bool, bool]:
    return (
        "n_unique" if operation == "nUnique" else operation,
        operation in {"nUnique", "first", "last"},
        operation == "sum",
    )


def _bound_polars_filter_model(model: Mapping[str, Any]) -> dict[str, Any]:
    return {
        **model,
        "filters": [
            {**column_filter, "column": bound_column_name(column_filter["column"], "filterRows")}
            for column_filter in model.get("filters", [])
        ],
        "sort": [{**rule, "column": bound_column_name(rule["column"], "filterRows")} for rule in model.get("sort", [])],
    }


def _polars_text_summary(series: Any) -> dict[str, int | float]:
    import polars as pl

    lengths = series.cast(pl.String, strict=False).str.len_chars().drop_nulls()
    if lengths.is_empty():
        return {"emptyCount": 0}
    return {
        "emptyCount": int((lengths == 0).sum()),
        "minLength": int(lengths.min()),
        "maxLength": int(lengths.max()),
        "meanLength": float(lengths.mean()),
    }


def _polars_numeric_visualization(series: Any, max_bins: int = 20) -> dict[str, Any]:
    from math import nextafter

    import polars as pl

    numeric_values = series.cast(pl.Float64, strict=False)
    finite_mask = numeric_values.is_finite().fill_null(False)
    finite_count = int(finite_mask.sum())
    if finite_count == 0:
        return {"kind": "numeric", "bins": []}
    finite_values = numeric_values if finite_count == len(numeric_values) else numeric_values.filter(finite_mask)
    bin_count = numeric_histogram_bin_count(finite_count, int(finite_values.n_unique()), max_bins)
    minimum = _maybe_float(finite_values.min())
    maximum = _maybe_float(finite_values.max())
    edges = numeric_histogram_edges(minimum, maximum, bin_count)
    if not edges:
        return {"kind": "numeric", "bins": []}
    if minimum == maximum:
        return numeric_visualization_from_bin_counts(minimum, maximum, [finite_count])

    histogram_edges = [edges[0], *[nextafter(edge, float("-inf")) for edge in edges[1:-1]], edges[-1]]
    if all(left < right for left, right in zip(histogram_edges, histogram_edges[1:], strict=False)):
        histogram = finite_values.hist(
            bins=histogram_edges,
            include_breakpoint=False,
            include_category=False,
        )
        counts = (row[0] for row in histogram.iter_rows())
    else:
        value_name = "__open_wrangler_numeric_value"
        numeric_value = pl.col(value_name)
        bucket = pl.when(numeric_value < pl.lit(edges[1])).then(pl.lit(0, dtype=pl.UInt8))
        for bin_index in range(1, bin_count - 1):
            bucket = bucket.when(numeric_value < pl.lit(edges[bin_index + 1])).then(pl.lit(bin_index, dtype=pl.UInt8))
        bucket = bucket.otherwise(pl.lit(bin_count - 1, dtype=pl.UInt8)).alias("bucket")
        grouped_counts = (
            finite_values.to_frame(value_name)
            .lazy()
            .group_by(bucket)
            .agg(pl.len().alias("count"))
            .collect(engine="streaming")
        )
        normalized_counts = [0] * bin_count
        for bin_index, count in grouped_counts.iter_rows():
            normalized_counts[int(bin_index)] = int(count)
        counts = normalized_counts
    return numeric_visualization_from_bin_counts(minimum, maximum, counts)


def _maybe_float(value: Any) -> float | None:
    try:
        result = None if value is None else float(value)
        return result if result is None or isfinite(result) else None
    except (TypeError, ValueError):
        return None


_POLARS_DURATION_HELPERS = '''def duration_text(expression, time_unit):
    """Format a Polars Duration expression as Python timedelta text."""
    import polars as pl

    scale = {"ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[time_unit]
    ticks = expression.cast(pl.Int64)
    days = ticks // (86_400 * scale)
    remainder = ticks % (86_400 * scale)
    seconds = remainder // scale
    fraction = remainder % scale

    def padded(value, width):
        return value.cast(pl.String).str.zfill(width)

    if scale == 1_000:
        fraction_text = padded(fraction * 1_000, 6)
    elif scale == 1_000_000:
        fraction_text = padded(fraction, 6)
    else:
        fraction_text = (
            pl.when(fraction % 1_000 == 0)
            .then(padded(fraction // 1_000, 6))
            .otherwise(padded(fraction, 9))
        )
    day_text = (
        pl.when(days == 0)
        .then(pl.lit(""))
        .otherwise(pl.format("{} {}, ", days, pl.when(days.abs() == 1).then(pl.lit("day")).otherwise(pl.lit("days"))))
    )
    return pl.concat_str(
        day_text,
        (seconds // 3_600).cast(pl.String),
        pl.lit(":"),
        padded(seconds // 60 % 60, 2),
        pl.lit(":"),
        padded(seconds % 60, 2),
        pl.when(fraction == 0).then(pl.lit("")).otherwise(pl.lit(".") + fraction_text),
    )


def format_csv_durations(frame):
    """Format duration columns as Python timedelta text before CSV export."""
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    expressions = [
        duration_text(pl.nth(position), dtype.time_unit).alias(name)
        for position, (name, dtype) in enumerate(schema.items())
        if isinstance(dtype, pl.Duration)
    ]
    return frame.with_columns(expressions) if expressions else frame'''

_POLARS_CSV_DIALECT_HELPER = '''def validate_csv_dialect(frame, delimiter, quote_char):
    """Reject CSV syntax that native Polars formatters cannot escape."""
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    for dtype in schema.values():
        if dtype.is_signed_integer():
            characters = "-0123456789"
        elif dtype.is_unsigned_integer():
            characters = "0123456789"
        elif dtype.is_float():
            characters = "-+.0123456789einfNaN"
        elif dtype.base_type() == pl.Decimal:
            characters = "-.0123456789"
        elif dtype == pl.Boolean:
            characters = "truefalse"
        elif dtype == pl.Date:
            characters = "-+0123456789"
        elif dtype == pl.Time:
            characters = ":.0123456789"
        elif dtype.base_type() == pl.Datetime:
            characters = "-+T:.0123456789"
        else:
            continue
        if delimiter in characters:
            raise ValueError(
                f"Polars CSV export does not support this delimiter for {dtype} columns, "
                "regardless of their values or row count. Choose comma, tab, semicolon or pipe "
                "with a double-quote character."
            )
        if quote_char in characters:
            raise ValueError(
                f"Polars CSV export does not support this quote character for {dtype} columns, "
                "regardless of their values or row count. Choose comma, tab, semicolon or pipe "
                "with a double-quote character."
            )'''


def _polars_csv_dialect_needs_guard(
    columns: Sequence[Mapping[str, Any]],
    delimiter: str,
    quote_char: str,
) -> bool:
    for column in columns:
        raw = str(column.get("rawType", ""))
        if raw in {"Int8", "Int16", "Int32", "Int64", "UInt8", "UInt16", "UInt32", "UInt64"}:
            characters = "-0123456789" if not raw.startswith("UInt") else "0123456789"
        elif raw in {"Float32", "Float64"}:
            characters = "-+.0123456789einfNaN"
        elif raw.startswith("Decimal("):
            characters = "-.0123456789"
        elif raw == "Boolean":
            characters = "truefalse"
        elif raw == "Date":
            characters = "-+0123456789"
        elif raw == "Time":
            characters = ":.0123456789"
        elif raw.startswith("Datetime("):
            characters = "-+T:.0123456789"
        else:
            continue
        if delimiter in characters or quote_char in characters:
            return True
    return False
