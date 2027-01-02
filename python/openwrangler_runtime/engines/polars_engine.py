from __future__ import annotations

import os
import re
import time
import weakref
from collections.abc import Iterable, Mapping, Sequence
from contextlib import nullcontext, suppress
from decimal import Decimal
from fractions import Fraction
from importlib import import_module
from importlib.util import find_spec
from inspect import signature
from math import copysign, floor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import Any, Literal

from ..custom_code_output import append_custom_code_output, capture_custom_code_output, custom_code_error_message
from ..custom_code_scope import (
    execute_custom_code,
)
from ..datasets import DatasetError, resolve_dataset
from ..export_target import ExportWriterPath
from ..live_page_payload import LIVE_PAGE_TEXT_CHARACTER_LIMIT
from ..local_sources import (
    ARROW_IPC_EXTENSIONS,
    LocalSourceError,
    normalized_file_extension,
    redact_remote_text,
    remote_source_options,
    resolve_lakehouse,
    validate_json_array_file,
)
from ..operations import formula_scalar_value
from ..pivot_longer import (
    PivotLongerContractError,
    checked_pivot_longer_row_count,
)
from ..portable_regex import (
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
    portable_regex_contract,
)
from ..progress import active_request_id, check_request_cancelled, report_progress
from ..sql_query import SqlQueryError, validate_read_only_sql_query
from ._binning_helpers import bin_column_values as _bin_column_values
from ._binning_helpers import bin_cut_values as _bin_cut_values
from ._polars_append_helpers import append_rows as _polars_append_rows
from ._polars_directional_fill_helpers import _ow_polars_fill_missing_directional
from ._polars_exact_columns import _ow_polars_col, _ow_polars_columns
from ._polars_expressions import (
    _ASCII_LOWER_REPLACEMENTS,
    _ASCII_TO_LOWER,
    _POLARS_CSV_DIALECT_HELPER,
    _POLARS_DURATION_HELPERS,
    _apply_polars_formula_chain,
    _bound_polars_filter_model,
    _maybe_float,
    _ow_polars_check_formula,
    _polars_aggregation,
    _polars_by_example_expression,
    _polars_csv_dialect_needs_guard,
    _polars_dense_rank,
    _polars_expression_value,
    _polars_fill_missing_from_columns,
    _polars_fill_missing_grouped_statistic,
    _polars_formula,
    _polars_formula_integer_operands,
    _polars_has_missing,
    _polars_middle_values,
    _polars_most_frequent_value,
    _polars_numeric_visualization,
    _polars_profile_sum_expression,
    _polars_program_uses_uint128,
    _polars_stable_float_mean,
    _polars_text_summary,
    _polars_valid_value,
    _polars_validate_datetime_examples,
    _polars_widened_float,
)
from ._polars_interpolation_helpers import (
    _ow_polars_fill_missing_linear_interpolation as _polars_fill_missing_linear_interpolation,
)
from ._polars_join_helpers import join_rows as _polars_join_rows
from ._polars_min_max_helpers import _ow_polars_min_max_scale as _polars_min_max_scale
from ._polars_round_helpers import _open_wrangler_round_exact as _polars_round_exact
from ._polars_transforms import (
    _POLARS_EXPLODE_MAX_ROWS,
    _POLARS_TIME_UNIT_DIGITS,
    _polars_cast_target,
    _polars_convert_timezone,
    _polars_date_add,
    _polars_date_diff,
    _polars_duration_text,
    _polars_exact_filter,
    _polars_explode_list,
    _polars_extract_datetime_part,
    _polars_extract_struct_fields,
    _polars_filter_literal,
    _polars_filter_values,
    _polars_has_temporal,
    _polars_lookup_columns,
    _polars_parquet_options,
    _polars_read_lookup,
    _polars_require_pivot_output_names,
    _polars_scalar_cast_expression,
    _polars_slice_rows,
    _polars_temporal_cast_expression,
    _polars_truncate_datetime,
    _polars_validate_pivot_wider,
)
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

# Longer sorted lazy views read later pages by stored row IDs; shorter ones sort again cheaply.
_POLARS_STORED_ORDER_ROWS = 100_000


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


def _iceberg_metadata_target(base_path: Path) -> str:
    """Resolve the current Iceberg metadata JSON file under a local table directory."""

    metadata_dir = base_path / "metadata"
    if metadata_dir.is_dir():
        hint = metadata_dir / "version-hint.text"
        if hint.is_file():
            try:
                version = hint.read_text(encoding="utf-8").strip()
            except OSError:
                version = ""
            if version:
                for candidate_name in (f"v{version}.metadata.json", f"{version}.metadata.json"):
                    candidate = metadata_dir / candidate_name
                    if candidate.is_file():
                        return str(candidate)
        candidates = sorted(
            (item for item in metadata_dir.glob("*.metadata.json") if item.is_file()),
            key=lambda item: (item.stat().st_mtime_ns, item.name),
        )
        if candidates:
            return str(candidates[-1])
    return str(base_path)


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
        # Sorted views from filter_view, their unsorted bases, and stored row-ID order for the last paged view.
        self._sorted_views: list[weakref.ref[Any]] = []
        self._unsorted_views: list[tuple[weakref.ref[Any], Any]] = []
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
        extension, _compression = normalized_file_extension(path)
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
            scan_kwargs: dict[str, Any] = {
                "glob": False,
                "raise_if_empty": False,
                "separator": options.get("delimiter", "\t" if extension == ".tsv" else ","),
                "encoding": encoding,
                "quote_char": options.get("quoteChar", '"'),
                "has_header": options.get("hasHeader", True),
                "eol_char": "\r" if options.get("lineEnding") == "cr" else "\n",
                "skip_rows": int(options.get("skipRows", 0)),
                "decimal_comma": options.get("decimalSeparator") == ",",
            }
            if options.get("commentPrefix") is not None:
                scan_kwargs["comment_prefix"] = options["commentPrefix"]
            if options.get("naValues") is not None:
                scan_kwargs["null_values"] = list(options["naValues"])
            if options.get("rowLimit") is not None:
                scan_kwargs["n_rows"] = int(options["rowLimit"])
            frame = pl.scan_csv(path, **scan_kwargs)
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
        if extension == ".json":
            try:
                state = validate_json_array_file(path)
            except LocalSourceError as error:
                raise EngineError(str(error)) from error
            if state == "empty":
                return pl.DataFrame()
            try:
                return pl.read_json(path)
            except (pl.exceptions.PolarsError, OSError, ValueError, RuntimeError) as error:
                raise EngineError(f"Polars could not open {path} as a JSON array of objects: {error}") from error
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
                frame = pl.scan_iceberg(_iceberg_metadata_target(resolution.base_path))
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
            # Validate schema metadata first without executing the query plan.
            self.validate_internal_row_id_namespace(frame)
            self.validate_column_addressability(frame)
            plan = frame.explain(optimized=False)
            if any(marker in plan for marker in ("OPAQUE_PYTHON", ".python_udf(", "MAP_GROUPS", "PYTHON SCAN")):
                # Materialize LazyFrames containing opaque Python UDFs once on open so
                # non-deterministic callbacks and unvalidated runtime schemas are isolated.
                captured = pl.collect_all([frame], engine="in-memory")[0].lazy()
                self.validate_internal_row_id_namespace(captured)
                self.validate_column_addressability(captured)
                return captured
            # Keep native Polars lazy scans and pure query plans lazy on open.
            return frame.clone()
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

        unsorted = df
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
            with self._sorted_lock:
                self._unsorted_views = [(ref, base) for ref, base in self._unsorted_views if ref() is not None]
                self._unsorted_views.append((weakref.ref(df), unsorted))
        return df

    def unsorted_view(self, view: Any) -> Any | None:
        with self._sorted_lock:
            self._unsorted_views = [(ref, base) for ref, base in self._unsorted_views if ref() is not None]
            for ref, base in self._unsorted_views:
                if ref() is view:
                    return base
        return None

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
                # Base64 uses four characters per three bytes; keep one overflow byte.
                page_expressions.append(
                    _ow_polars_col(sliced, column)
                    .bin.slice(0, 3 * (LIVE_PAGE_TEXT_CHARACTER_LIMIT // 4) + 1)
                    .alias(column)
                )
        if page_expressions:
            sliced = sliced.with_columns(page_expressions)
        sliced_names = sliced.columns
        name_to_idx = {name: idx for idx, name in enumerate(sliced_names)}
        col_specs = [(name_to_idx[column], temporal_schema[column]) for column in columns]
        row_id_idx = name_to_idx.get(row_id) if row_id is not None else None
        rows = []
        for row_number, row_tuple in enumerate(sliced.iter_rows(named=False), start=offset):
            rows.append(
                {
                    "id": f"r:{row_id}:{row_tuple[row_id_idx]}" if row_id_idx is not None else f"r:{row_number}",
                    "rowNumber": row_number,
                    "values": [_polars_query_cell(row_tuple[idx], dtype) for idx, dtype in col_specs],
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
            hist_col_index = len(numeric_histogram_columns)
            for bin_index in range(bin_count):
                if bin_index == 0:
                    interval = numeric_value < pl.lit(edges[1])
                elif bin_index == bin_count - 1:
                    interval = numeric_value >= pl.lit(edges[bin_index])
                else:
                    interval = (numeric_value >= pl.lit(edges[bin_index])) & (
                        numeric_value < pl.lit(edges[bin_index + 1])
                    )
                numeric_histogram_queries.append(
                    (finite & interval.fill_null(False))
                    .sum()
                    .alias(f"__open_wrangler_hist_{hist_col_index}_{bin_index}")
                )
            numeric_histogram_columns.append((column, minimum, maximum, bin_count))

        if numeric_histogram_queries:
            histogram_row = frame.select(numeric_histogram_queries).collect(engine="streaming").row(0)
            offset_idx = 0
            for column, minimum, maximum, bin_count in numeric_histogram_columns:
                numeric_histograms[column] = numeric_visualization_from_bin_counts(
                    minimum,
                    maximum,
                    histogram_row[offset_idx : offset_idx + bin_count],
                )
                offset_idx += bin_count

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

    def pair_analysis(
        self,
        frame: Any,
        left: Mapping[str, Any],
        right: Mapping[str, Any],
    ) -> dict[str, Any]:
        from ._native_analytics import polars_pair_analysis

        if str(left["id"]) == str(right["id"]):
            raise EngineError("Pair analysis requires two distinct columns.")
        return polars_pair_analysis(frame, self._visible_columns(frame), left, right)

    def data_health_column_stats(
        self,
        frame: Any,
        schema: Sequence[Mapping[str, Any]],
        summaries: Sequence[Mapping[str, Any]],
        projection: Sequence[tuple[int, str]],
    ) -> dict[str, dict[str, Any]] | None:
        from ._native_analytics import polars_data_health_stats

        return polars_data_health_stats(frame, self._visible_columns(frame), schema, summaries, projection)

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
            )
            distinct_count = counts.height
            top = counts.top_k(10, by=[count_name, first_name], reverse=[False, True]).drop(first_name)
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
            return top_values, distinct_count, boolean_counts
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

    def find_row_indices(
        self, frame: Any, positions: Sequence[int], query: FindQuery
    ) -> tuple[int, list[Sequence[int] | None]]:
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
        indices: list[Sequence[int] | None] = [None] * len(positions)
        if not expressions:
            return 0, indices
        # One pass matches every column, including a filtered or sorted lazy view.
        result = df.select(list(expressions.values()))
        if isinstance(result, pl.LazyFrame):
            result = result.collect(engine="streaming")
        total_rows = int(result.height)
        for index in expressions:
            matched = result.get_column(f"match_{index}").arg_true().to_list()
            if matched:
                indices[index] = matched
        return total_rows, indices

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
                return _polars_explode_list(
                    public, bound_column_name(params["column"], kind), max_rows=_POLARS_EXPLODE_MAX_ROWS
                )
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
            target = str(params["newColumn"])
            if target in schema.names():
                raise EngineError("Bin values output collides with an existing column.")
            dtype = schema[column]
            method = str(params["method"])
            exact = dtype.is_integer() or dtype.base_type() == pl.Decimal
            if dtype.is_float() or (dtype.is_integer() and dtype != pl.Int128):
                try:
                    expr = _polars_bin_column_expression(df, column, dtype, method, params, exact, target)
                except ValueError as error:
                    raise EngineError(str(error)) from error
                return df.with_columns(expr)
            if isinstance(df, pl.LazyFrame):
                values = df.select(_ow_polars_col(df, column)).collect(engine="streaming").to_series().to_list()
            else:
                values = df.get_column(column).to_list()
            try:
                bins = _bin_column_values(values, method, params, exact)
            except ValueError as error:
                raise EngineError(str(error)) from error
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
                result = visible.sql(query, table_name="df")
                if isinstance(result, pl.LazyFrame):
                    result.collect_schema()
                return result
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
            "json": "JSON",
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
            skip_rows = source_options.get("skipRows")
            if isinstance(skip_rows, int) and not isinstance(skip_rows, bool) and skip_rows > 0:
                read_args.append(f"skip_rows={skip_rows}")
            if source_options.get("decimalSeparator") == ",":
                read_args.append("decimal_comma=True")
            comment_prefix = source_options.get("commentPrefix")
            if isinstance(comment_prefix, str) and len(comment_prefix) == 1:
                read_args.append(f"comment_prefix={python_literal(comment_prefix)}")
            na_values = source_options.get("naValues")
            if isinstance(na_values, list):
                read_args.append(f"null_values={python_literal(na_values)}")
            row_limit = source_options.get("rowLimit")
            if isinstance(row_limit, int) and not isinstance(row_limit, bool) and row_limit > 0:
                read_args.append(f"n_rows={row_limit}")
            allowed_literal = f'("{suffix}", "{suffix}.gz", "{suffix}.zst")'
            top_level.append(
                f'''def read_input(path):
    """Read the {format_labels[format_name]} input with the options used by the Open Wrangler session."""
    if not path.name.lower().endswith({allowed_literal}):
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
    if not path.name.lower().endswith((".jsonl", ".ndjson", ".jsonl.gz", ".ndjson.gz", ".jsonl.zst", ".ndjson.zst")):
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pl.read_ndjson(str(path))'''
            )
        elif dataset_options is None and format_name == "json":
            top_level.append(
                '''def read_input(path):
    """Read the JSON array input with Polars."""
    if path.suffix.lower() != ".json":
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pl.read_json(str(path))'''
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


def _polars_bin_column_expression(
    df: Any,
    column: str,
    dtype: Any,
    method: str,
    params: Mapping[str, Any],
    exact: bool,
    target: str,
) -> Any:
    import polars as pl

    col = _ow_polars_col(df, column)
    is_float = dtype.is_float()
    if method == "custom":
        cuts = _bin_cut_values([], method, params, exact)
    elif method == "equalWidth":
        valid_col = col.cast(pl.Float64) if is_float else col
        filtered = valid_col.filter(valid_col.is_finite()) if is_float else valid_col.drop_nulls()
        bounds = df.select(filtered.min().alias("low"), filtered.max().alias("high"))
        if isinstance(bounds, pl.LazyFrame):
            bounds = bounds.collect(engine="streaming")
        low, high = bounds.item(0, 0), bounds.item(0, 1)
        cuts = None if low is None or high is None else _bin_cut_values([low, high], method, params, exact)
    elif method == "quantile":
        valid_col = col.cast(pl.Float64) if is_float else col
        filtered = valid_col.filter(valid_col.is_finite()) if is_float else valid_col.drop_nulls()
        ordered = df.select(filtered.sort().alias("v"))
        if isinstance(ordered, pl.LazyFrame):
            ordered = ordered.collect(engine="streaming")
        size = ordered.height
        if size == 0:
            cuts = None
        else:
            count = 4 if params["quantile"] == "quartiles" else 10
            cuts = []
            for index in range(1, count):
                position = Fraction((size - 1) * index, count)
                lower = position.numerator // position.denominator
                remainder = position - lower
                first = Fraction(ordered.item(lower, 0)) if exact else float(ordered.item(lower, 0))
                if remainder:
                    second = Fraction(ordered.item(lower + 1, 0)) if exact else float(ordered.item(lower + 1, 0))
                    if exact:
                        cuts.append(first + (second - first) * remainder)
                    else:
                        fraction = float(remainder)
                        cuts.append(first * (1.0 - fraction) + second * fraction)
                else:
                    cuts.append(first)
    else:
        raise ValueError("Unsupported binning method.")

    if cuts is None:
        return pl.lit(None, dtype=pl.Int64).alias(target)

    if is_float:
        col_f64 = col.cast(pl.Float64)
        valid = col_f64.is_not_null() & col_f64.is_finite()
        bin_expr: Any = pl.lit(1, dtype=pl.Int64)
        for cut in cuts:
            bin_expr = bin_expr + (col_f64 > pl.lit(float(cut), dtype=pl.Float64)).cast(pl.Int64)
        return pl.when(valid).then(bin_expr).otherwise(None).cast(pl.Int64).alias(target)

    valid = col.is_not_null()
    bin_expr = pl.lit(1, dtype=pl.Int64)
    is_uint64 = dtype == pl.UInt64
    col_cmp = col if is_uint64 else col.cast(pl.Int64)
    min_bound = 0 if is_uint64 else -(1 << 63)
    max_bound = (1 << 64) - 1 if is_uint64 else (1 << 63) - 1
    lit_dtype = pl.UInt64 if is_uint64 else pl.Int64
    for cut in cuts:
        threshold = floor(cut)
        if threshold < min_bound:
            bin_expr = bin_expr + pl.lit(1, dtype=pl.Int64)
        elif threshold >= max_bound:
            continue
        else:
            bin_expr = bin_expr + (col_cmp > pl.lit(threshold, dtype=lit_dtype)).cast(pl.Int64)
    return pl.when(valid).then(bin_expr).otherwise(None).cast(pl.Int64).alias(target)
