from __future__ import annotations

import codecs
import os
import weakref
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext, suppress
from copy import deepcopy
from datetime import timedelta
from decimal import Decimal
from numbers import Integral
from pathlib import Path
from typing import Any, Literal, cast

from ..custom_code_output import append_custom_code_output, capture_custom_code_output, custom_code_error_message
from ..custom_code_scope import (
    execute_custom_code,
)
from ..export_target import ExportWriterPath
from ..local_sources import (
    ARROW_IPC_EXTENSIONS,
    LocalSourceError,
    normalized_file_extension,
    validate_json_array_file,
    validate_sqlite_table_name,
)
from ..operations import formula_scalar_value, formula_terms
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
from ._binning_helpers import bin_column_values as _bin_column_values
from ._pandas_append_helpers import _open_wrangler_append_rows as _pandas_append_rows
from ._pandas_cast_helpers import _open_wrangler_cast_values as _pandas_cast_values
from ._pandas_datetime_helpers import _open_wrangler_convert_timezone as _pandas_convert_timezone
from ._pandas_datetime_helpers import _open_wrangler_date_add as _pandas_date_add
from ._pandas_datetime_helpers import _open_wrangler_date_diff as _pandas_date_diff
from ._pandas_datetime_helpers import _open_wrangler_extract_datetime_part as _pandas_extract_datetime_part
from ._pandas_datetime_helpers import _open_wrangler_truncate_datetime as _pandas_truncate_datetime
from ._pandas_duration_helpers import _open_wrangler_duration_keys as _pandas_duration_keys
from ._pandas_engine_primitives import (
    _PANDAS_PARALLEL_TAKE_CELLS as _PANDAS_PARALLEL_TAKE_CELLS,
)
from ._pandas_engine_primitives import (
    _is_nan_value as _is_nan_value,
)
from ._pandas_engine_primitives import (
    _nan_mask as _nan_mask,
)
from ._pandas_engine_primitives import (
    _null_mask as _null_mask,
)
from ._pandas_engine_primitives import (
    _pandas_copy_on_write as _pandas_copy_on_write,
)
from ._pandas_engine_primitives import (
    _pandas_datetime_awareness as _pandas_datetime_awareness,
)
from ._pandas_engine_primitives import (
    _pandas_decimal_spec as _pandas_decimal_spec,
)
from ._pandas_engine_primitives import (
    _pandas_distinct_text_condition as _pandas_distinct_text_condition,
)
from ._pandas_engine_primitives import (
    _pandas_exact_temporal_members as _pandas_exact_temporal_members,
)
from ._pandas_engine_primitives import (
    _pandas_integer_filter as _pandas_integer_filter,
)
from ._pandas_engine_primitives import (
    _pandas_is_numpy_numeric_key_scalar as _pandas_is_numpy_numeric_key_scalar,
)
from ._pandas_engine_primitives import (
    _pandas_live_filter_condition as _pandas_live_filter_condition,
)
from ._pandas_engine_primitives import (
    _pandas_native_missing_mask as _pandas_native_missing_mask,
)
from ._pandas_engine_primitives import (
    _pandas_numeric_filter as _pandas_numeric_filter,
)
from ._pandas_engine_primitives import (
    _pandas_numeric_key as _pandas_numeric_key,
)
from ._pandas_engine_primitives import (
    _pandas_numeric_key_value as _pandas_numeric_key_value,
)
from ._pandas_engine_primitives import (
    _pandas_parallel_take as _pandas_parallel_take,
)
from ._pandas_engine_primitives import (
    _pandas_predicate_condition as _pandas_predicate_condition,
)
from ._pandas_engine_primitives import (
    _pandas_prepare_dictionary_rows as _pandas_prepare_dictionary_rows,
)
from ._pandas_engine_primitives import (
    _pandas_row_key as _pandas_row_key,
)
from ._pandas_engine_primitives import (
    _pandas_sort_order as _pandas_sort_order,
)
from ._pandas_engine_primitives import (
    _pandas_string_values as _pandas_string_values,
)
from ._pandas_engine_primitives import (
    _pandas_take_columns_in_parallel as _pandas_take_columns_in_parallel,
)
from ._pandas_engine_primitives import (
    _pandas_take_rows as _pandas_take_rows,
)
from ._pandas_engine_primitives import (
    _pandas_text_condition as _pandas_text_condition,
)
from ._pandas_engine_primitives import (
    _pandas_validate_query_values as _pandas_validate_query_values,
)
from ._pandas_engine_primitives import (
    _PandasFilterCondition as _PandasFilterCondition,
)
from ._pandas_engine_primitives import (
    _scalar_mask as _scalar_mask,
)
from ._pandas_fill_missing import (
    _pandas_fill_float64_linear_gaps as _pandas_fill_float64_linear_gaps,
)
from ._pandas_fill_missing import (
    _pandas_fill_missing as _pandas_fill_missing,
)
from ._pandas_fill_missing import (
    _pandas_fill_missing_directional as _pandas_fill_missing_directional,
)
from ._pandas_fill_missing import (
    _pandas_fill_missing_from_columns as _pandas_fill_missing_from_columns,
)
from ._pandas_fill_missing import (
    _pandas_fill_missing_grouped_statistic as _pandas_fill_missing_grouped_statistic,
)
from ._pandas_fill_missing import (
    _pandas_fill_missing_linear_interpolation as _pandas_fill_missing_linear_interpolation,
)
from ._pandas_fill_missing import (
    _pandas_fill_statistic as _pandas_fill_statistic,
)
from ._pandas_fill_missing import (
    _pandas_grouped_identity_required as _pandas_grouped_identity_required,
)
from ._pandas_fill_missing import (
    _pandas_grouped_scalar_identity as _pandas_grouped_scalar_identity,
)
from ._pandas_fill_missing import (
    _pandas_linear_coordinate_values as _pandas_linear_coordinate_values,
)
from ._pandas_fill_missing import (
    _pandas_native_linear_coordinates as _pandas_native_linear_coordinates,
)
from ._pandas_formula_helpers import (
    _maybe_float as _maybe_float,
)
from ._pandas_formula_helpers import (
    _missing_value_counts as _missing_value_counts,
)
from ._pandas_formula_helpers import (
    _pandas_by_example_expression as _pandas_by_example_expression,
)
from ._pandas_formula_helpers import (
    _pandas_decimal_profile_statistics as _pandas_decimal_profile_statistics,
)
from ._pandas_formula_helpers import (
    _pandas_exact_numeric_extrema as _pandas_exact_numeric_extrema,
)
from ._pandas_formula_helpers import (
    _pandas_expression_series as _pandas_expression_series,
)
from ._pandas_formula_helpers import (
    _pandas_formula as _pandas_formula,
)
from ._pandas_formula_helpers import (
    _pandas_formula_result as _pandas_formula_result,
)
from ._pandas_formula_helpers import (
    _pandas_modulo as _pandas_modulo,
)
from ._pandas_formula_helpers import (
    _pandas_numeric_visualization as _pandas_numeric_visualization,
)
from ._pandas_formula_helpers import (
    _pandas_string_expression as _pandas_string_expression,
)
from ._pandas_formula_helpers import (
    _pandas_validate_integer_formula as _pandas_validate_integer_formula,
)
from ._pandas_group_and_pivot import (
    _pandas_append_result as _pandas_append_result,
)
from ._pandas_group_and_pivot import (
    _pandas_concat_columns as _pandas_concat_columns,
)
from ._pandas_group_and_pivot import (
    _pandas_decimal_zero as _pandas_decimal_zero,
)
from ._pandas_group_and_pivot import (
    _pandas_exact_decimal_sum as _pandas_exact_decimal_sum,
)
from ._pandas_group_and_pivot import (
    _pandas_factorize_group_key as _pandas_factorize_group_key,
)
from ._pandas_group_and_pivot import (
    _pandas_float_decimal_aggregate as _pandas_float_decimal_aggregate,
)
from ._pandas_group_and_pivot import (
    _pandas_float_integer as _pandas_float_integer,
)
from ._pandas_group_and_pivot import (
    _pandas_float_nan_mask as _pandas_float_nan_mask,
)
from ._pandas_group_and_pivot import (
    _pandas_group_aggregation_semantics as _pandas_group_aggregation_semantics,
)
from ._pandas_group_and_pivot import (
    _pandas_group_by_positions as _pandas_group_by_positions,
)
from ._pandas_group_and_pivot import (
    _pandas_group_key as _pandas_group_key,
)
from ._pandas_group_and_pivot import (
    _pandas_group_nulls as _pandas_group_nulls,
)
from ._pandas_group_and_pivot import (
    _pandas_integer_aggregate_input as _pandas_integer_aggregate_input,
)
from ._pandas_group_and_pivot import (
    _pandas_normalize_decimal_sum as _pandas_normalize_decimal_sum,
)
from ._pandas_group_and_pivot import (
    _pandas_normalize_integer_result as _pandas_normalize_integer_result,
)
from ._pandas_group_and_pivot import (
    _pandas_normalize_integer_series as _pandas_normalize_integer_series,
)
from ._pandas_group_and_pivot import (
    _pandas_nullable_string_copy as _pandas_nullable_string_copy,
)
from ._pandas_group_and_pivot import (
    _pandas_ordered_aggregate_input as _pandas_ordered_aggregate_input,
)
from ._pandas_group_and_pivot import (
    _pandas_pivot_wider as _pandas_pivot_wider,
)
from ._pandas_group_and_pivot import (
    _pandas_pivot_wider_identifier_frame as _pandas_pivot_wider_identifier_frame,
)
from ._pandas_group_and_pivot import (
    _pandas_prepare_float_group_key as _pandas_prepare_float_group_key,
)
from ._pandas_group_and_pivot import (
    _pandas_prepare_group_key as _pandas_prepare_group_key,
)
from ._pandas_group_and_pivot import (
    _pandas_preserve_integer_result as _pandas_preserve_integer_result,
)
from ._pandas_group_and_pivot import (
    _pandas_profile_numeric_sum as _pandas_profile_numeric_sum,
)
from ._pandas_group_and_pivot import (
    _pandas_require_pivot_output_names as _pandas_require_pivot_output_names,
)
from ._pandas_group_and_pivot import (
    _pandas_restore_group_key as _pandas_restore_group_key,
)
from ._pandas_group_and_pivot import (
    _pandas_restore_integer_aggregate as _pandas_restore_integer_aggregate,
)
from ._pandas_group_and_pivot import (
    _pandas_validate_pivot_wider as _pandas_validate_pivot_wider,
)
from ._pandas_group_and_pivot import (
    _pandas_widen_integer as _pandas_widen_integer,
)
from ._pandas_io import (
    _pandas_parquet_frame,
    _pandas_read_parquet,
    _pandas_read_sqlite_table,
    _pandas_scalar_export_frame,
    _pandas_write_jsonl,
    _pandas_xlsx_rows,
)
from ._pandas_join_helpers import _open_wrangler_join_rows as _pandas_join_rows
from ._pandas_lookup_helpers import _open_wrangler_lookup_columns as _pandas_lookup_columns
from ._pandas_lookup_helpers import _open_wrangler_read_lookup as _pandas_read_lookup
from ._pandas_min_max_helpers import _open_wrangler_min_max_scale as _pandas_min_max_scale
from ._pandas_parquet_helpers import (
    _PANDAS_CSV_DURATION_HELPERS as _PANDAS_CSV_DURATION_HELPERS,
)
from ._pandas_parquet_helpers import (
    _PANDAS_PARQUET_READ_HELPERS as _PANDAS_PARQUET_READ_HELPERS,
)
from ._pandas_parquet_helpers import (
    _PANDAS_PARQUET_WRITE_HELPERS as _PANDAS_PARQUET_WRITE_HELPERS,
)
from ._pandas_parquet_helpers import (
    _pandas_parquet_read_helpers_source as _pandas_parquet_read_helpers_source,
)
from ._pandas_parquet_helpers import (
    _pandas_parquet_read_needs_helpers as _pandas_parquet_read_needs_helpers,
)
from ._pandas_parquet_helpers import (
    _pandas_parquet_write_helpers_source as _pandas_parquet_write_helpers_source,
)
from ._pandas_replace_matches_helpers import _open_wrangler_replace_matches as _pandas_replace_matches
from ._pandas_round_helpers import (
    _pandas_floor_ceil as _pandas_floor_ceil,
)
from ._pandas_round_helpers import (
    _pandas_round as _pandas_round,
)
from ._pandas_round_helpers import (
    _pandas_round_decimal as _pandas_round_decimal,
)
from ._pandas_round_helpers import (
    _pandas_round_integer as _pandas_round_integer,
)
from ._pandas_round_helpers import (
    _pandas_round_wide as _pandas_round_wide,
)
from ._pandas_row_axis import (
    _pandas_row_axis_label,
    _pandas_row_axis_level_name,
    _pandas_row_axis_values,
)
from ._pandas_values import (
    _pandas_arrow_contains_integer as _pandas_arrow_contains_integer,
)
from ._pandas_values import (
    _pandas_arrow_contains_ns_temporal as _pandas_arrow_contains_ns_temporal,
)
from ._pandas_values import (
    _pandas_arrow_has_ns_minimum as _pandas_arrow_has_ns_minimum,
)
from ._pandas_values import (
    _pandas_arrow_temporal_array,
    _pandas_dictionary_value_type,
    _pandas_dictionary_values,
    _pandas_is_missing_scalar,
    _pandas_narrow_float_type,
    _pandas_require_nested_timestamp_boxing,
    _pandas_scalar_values,
    _pandas_semantic_type,
    _pandas_temporal_cell,
    _pandas_temporal_output_values,
    _pandas_temporal_text,
)
from ._pandas_values import (
    _pandas_integer_values as _pandas_integer_values,
)
from ._pandas_values import (
    _pandas_present_values as _pandas_present_values,
)
from ._pandas_window_helpers import _open_wrangler_window_function as _pandas_window_function
from .base import (
    _NUMPY_DURATION_SECONDS,
    DEFAULT_STRIP_CHARACTERS,
    INTERNAL_ROW_ID_PREFIX,
    VIEW_COMPARABLE_TYPES,
    AmbiguousViewColumnError,
    DataFrameEngine,
    EngineCapabilities,
    EngineError,
    ExportOptions,
    FindQuery,
    PageColumnProjection,
    RowAxis,
    SessionDataShape,
    SummaryColumnProjection,
    _duration_ticks,
    _open_wrangler_replace_pattern,
    bound_column_name,
    bound_column_position,
    categorical_visualization,
    counted_value,
    datetime_isoformat,
    datetime_visualization,
    duration_display,
    ensure_encoded_result_fits,
    ensure_output_columns_available,
    is_internal_row_id_label,
    normalize_cell,
    normalize_export_options,
    normalize_page_projection,
    normalize_summary_projection,
    normalized_numeric_sum,
    resolve_excel_sheet_selector,
    selected_bound_columns,
    typed_cell_selection_value,
)

_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_ASCII_TO_UPPER = str.maketrans(_ASCII_LOWER, _ASCII_UPPER)
_INT64_MIN = -(2**63)
_INT64_MAX = (2**63) - 1
_MAX_CSV_TEMPORAL_CHUNK_VALUES = 64_000
_PORTABLE_INTEGER_LIMIT = 10**38
_MAX_EXACT_NUMERIC_EXTREMUM_CHARACTERS = 65_536
_MAX_ROW_AXIS_LEVELS = 64
_MAX_ROW_AXIS_TEXT_CHARACTERS = 1_024
_MAX_ROW_AXIS_VALUE_DEPTH = 64
_MAX_ROW_AXIS_VALUE_NODES = 1_024
_MAX_ROW_AXIS_DECIMAL_STORAGE_BYTES = 4 * 1_024
_MAX_ROW_AXIS_DECIMAL_DIGITS = 8 * 1_024
_ROW_AXIS_SEPARATOR = " · "
_BULK_TEXT_KINDS = frozenset({"stripText", "capitalizeText", "lowerText", "upperText"})
_MAX_OBJECT_COLUMN_FACTS = 4_096
_JSON_CHARACTER_ESCAPES = {
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
    '"': '\\"',
    "\\": "\\\\",
}


def _open_wrangler_datetime_result(
    series: Any, target: str, datetime_format: str | None = None, *, input_format: str | None = None
) -> Any:
    import numpy as np
    import pandas as pd

    if input_format is not None:
        if series.dtype == object:
            series = series.where(series.notna(), None)
            text = pd.api.types.infer_dtype(series, skipna=True) in {"string", "unicode", "empty"}
        else:
            text = pd.api.types.is_string_dtype(series.dtype) and series.dtype.kind != "S"
        if not text:
            raise ValueError("Datetime input format requires a text column. Convert the column to Text first.")
        format, pattern, year_start = {
            "DD/MM/YYYY": ("%d/%m/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 6),
            "MM/DD/YYYY": ("%m/%d/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 6),
            "YYYY-MM-DD": ("%Y-%m-%d", r"[0-9]{4}-[0-9]{2}-[0-9]{2}", 0),
        }[input_format]
        valid = series.str.fullmatch(pattern, na=False) & series.str.slice(year_start, year_start + 4).ne(
            "0000"
        ).fillna(False)
        return pd.to_datetime(series.where(valid), format=format, exact=True, errors="coerce")

    arrow_type = getattr(series.dtype, "pyarrow_dtype", None)
    if arrow_type is not None:
        import pyarrow as pa

        if pa.types.is_date(arrow_type):
            if target == "date":
                return series
            arrow_type = pa.timestamp("s" if pa.types.is_date32(arrow_type) else "ms")
            series = series.astype(pd.ArrowDtype(arrow_type))
        if pa.types.is_timestamp(arrow_type):
            if target == "datetime":
                return series
            unit = arrow_type.unit
            nulls = series.isna().to_numpy()
            ticks = series.astype(pd.ArrowDtype(pa.int64())).to_numpy(dtype=np.int64, na_value=0)
            if target == "date":
                import pyarrow.compute as pc

                # Floor before timezone conversion so fractional endpoints cannot wrap local timestamps.
                scale = {"s": 1, "ms": 1000, "us": 10**6, "ns": 10**9}[unit]
                seconds = ticks if scale == 1 else np.floor_divide(ticks, scale)
                local = pa.array(seconds, mask=nulls, type=pa.timestamp("s", arrow_type.tz))
                if arrow_type.tz is not None:
                    local = pc.call_function("local_timestamp", [local])
                bounds = pc.call_function("min_max", [pc.cast(local, pa.int64())]).as_py()
                if bounds["min"] is not None and (bounds["min"] < -(2**31) * 86400 or bounds["max"] >= 2**31 * 86400):
                    raise ValueError("The selected datetime is outside the supported date range.")
                return pd.Series(
                    pd.arrays.ArrowExtensionArray(pc.cast(local, pa.date32())), index=series.index, name=series.name
                )
            # Python strftime exposes microseconds; floor preserves dates before the epoch and Arrow's ns minimum.
            if unit == "ns":
                ticks = np.floor_divide(ticks, 1000)
                unit = "us"
            if np.any(ticks == np.iinfo(np.int64).min):
                raise ValueError("The selected datetime cannot be represented for formatting.")
            result = pd.Series(ticks.view(f"datetime64[{unit}]"), index=series.index, name=series.name)
            if arrow_type.tz is not None:
                from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

                try:
                    zone = ZoneInfo(arrow_type.tz)
                except ZoneInfoNotFoundError:
                    zone = arrow_type.tz
                result = result.dt.tz_localize("UTC").dt.tz_convert(zone)
            return result.mask(nulls).dt.strftime(datetime_format)
    result = pd.to_datetime(series, errors="coerce")
    if target == "date":
        return result.dt.date
    return result.dt.strftime(datetime_format) if target == "format" else result


def _pandas_cast_strategy(dtype: str) -> tuple[str, str]:
    if dtype in {"date", "datetime"}:
        return "to_datetime", dtype
    return "astype", {"string": "string", "integer": "Int64", "float": "Float64", "boolean": "boolean"}[dtype]


def _pandas_fill_strategy(
    replacement: Mapping[str, Any],
) -> Literal[
    "value",
    "fallback",
    "directional",
    "grouped",
    "linear",
]:
    kind = replacement.get("kind")
    if kind == "fallbackColumns":
        return "fallback"
    if kind == "directional":
        return "directional"
    if kind == "groupedStatistic":
        return "grouped"
    if kind == "linearInterpolation":
        return "linear"
    return "value"


def _pandas_filter_conditions(
    column_filter: Mapping[str, Any], column_type: str | None
) -> tuple[_PandasFilterCondition, ...]:
    conditions: list[_PandasFilterCondition] = []
    value_filter = column_filter.get("valueFilter")
    if value_filter and (
        value_filter.get("selectedValues") or value_filter.get("includeNulls") or value_filter.get("includeNaN")
    ):
        conditions.append(
            _PandasFilterCondition(
                "isin",
                column_type,
                tuple(value_filter.get("selectedValues", [])),
                include_nulls=bool(value_filter.get("includeNulls")),
                include_nan=bool(value_filter.get("includeNaN")),
            )
        )
    conditions.extend(
        _pandas_predicate_condition(predicate, column_type) for predicate in column_filter.get("predicates", [])
    )
    return tuple(conditions)


def _pandas_object_values_key(series: Any) -> tuple[Any, tuple[int, ...]]:
    """The array that owns an object column's values, and a key for the values it holds."""
    import numpy as np

    values = series.to_numpy()
    owner = values
    while isinstance(owner.base, np.ndarray):
        owner = owner.base
    return owner, (id(owner), values.__array_interface__["data"][0], len(values), values.strides[0])


def _pandas_slice_positions(
    size: int,
    mode: str,
    count: Any = None,
    percentage: Any = None,
    seed: Any = None,
    strata: Any = None,
) -> Any:
    import math

    import numpy as np

    if mode == "first":
        return np.arange(min(int(count), size), dtype=np.intp)
    if mode == "last":
        return np.arange(max(0, size - int(count)), size, dtype=np.intp)
    target = min(size, int(count)) if count is not None else min(size, math.ceil(size * percentage / 100))
    if size == 0 or target <= 0:
        return np.empty(0, dtype=np.intp)
    if target >= size:
        return np.arange(size, dtype=np.intp)
    positions = np.arange(size, dtype=np.int64)
    x = (((positions + 1 + int(seed)) % 94906249) * 48271) % 94906249
    keys = (x * x) % 94906249
    if strata is None:
        order = np.lexsort((positions, keys))
        return np.sort(order[:target]).astype(np.intp)
    import pandas as pd

    codes, uniques = pd.factorize(strata, sort=False)
    codes = np.asarray(codes, dtype=np.int64)
    group_count = len(uniques)
    if np.any(codes < 0):
        codes = np.where(codes < 0, group_count, codes)
        group_count += 1
    sizes = np.bincount(codes, minlength=group_count).astype(np.int64)
    first = np.full(group_count, size, dtype=np.int64)
    np.minimum.at(first, codes, positions)
    quotas = [0] * group_count
    remainders = [0] * group_count
    assigned = 0
    for group in range(group_count):
        share = target * int(sizes[group])
        quotas[group] = share // size
        remainders[group] = share % size
        assigned += quotas[group]
    order = sorted(range(group_count), key=lambda group: (-remainders[group], int(first[group])))
    for group in order[: target - assigned]:
        quotas[group] += 1
    quota_array = np.asarray(quotas, dtype=np.int64)
    ordered = np.lexsort((positions, keys, codes))
    sorted_groups = codes[ordered]
    offsets = np.zeros(group_count, dtype=np.int64)
    if group_count > 1:
        offsets[1:] = np.cumsum(sizes[:-1])
    rank = np.arange(size, dtype=np.int64) - offsets[sorted_groups]
    selected = ordered[rank < quota_array[sorted_groups]]
    return np.sort(selected).astype(np.intp)


def _pandas_combine_text(parts, delimiter, null_handling):
    import pandas as pd

    normalized = [part.astype("string") for part in parts]
    index = normalized[0].index
    if null_handling == "emptyString":
        result = normalized[0].fillna("")
        for part in normalized[1:]:
            result = result + delimiter + part.fillna("")
        return result.astype("string")
    if null_handling == "propagateNull":
        missing = normalized[0].isna()
        result = normalized[0].fillna("")
        for part in normalized[1:]:
            missing = missing | part.isna()
            result = result + delimiter + part.fillna("")
        return result.mask(missing, pd.NA).astype("string")
    result = pd.Series("", index=index, dtype="string")
    has_value = pd.Series(False, index=index, dtype=bool)
    for part in normalized:
        present = part.notna()
        values = part.fillna("")
        combined = result + delimiter + values
        result = result.where(~present, values)
        result = result.where(~(present & has_value), combined)
        has_value = has_value | present
    return result.astype("string")


def _pandas_contiguous_text(frame: Any) -> Any:
    import pandas as pd

    chunked: list[tuple[int, Any, Any]] = []
    for position in range(frame.shape[1]):
        dtype = frame.dtypes.iloc[position]
        if isinstance(dtype, pd.StringDtype):
            if dtype.storage not in {"pyarrow", "pyarrow_numpy"}:
                continue
        elif isinstance(dtype, pd.ArrowDtype):
            import pyarrow as pa

            if not (pa.types.is_string(dtype.pyarrow_dtype) or pa.types.is_large_string(dtype.pyarrow_dtype)):
                continue
        else:
            continue
        array = frame.iloc[:, position].array.__arrow_array__()
        if array.num_chunks > 1:
            chunked.append((position, dtype, array))
    if not chunked:
        return frame
    import pyarrow as pa

    # Arrow concatenates every chunk of a text column before each row take. It copies without holding the GIL.
    with ThreadPoolExecutor(min(len(chunked), os.cpu_count() or 1)) as pool:
        combined = list(pool.map(lambda item: item[2].combine_chunks(), chunked))
    result = frame.copy(deep=False)
    for (position, dtype, array), values in zip(chunked, combined, strict=True):
        result.isetitem(position, pd.array(pa.chunked_array([values], type=array.type), dtype=dtype))
    return result


_PANDAS_LEADING_ROW_LIMIT = 16_384
_PANDAS_PARALLEL_SORT_ROWS = 1_024 * 1_024
_PANDAS_SORT_CHUNKS = 16
# Arrow sorts integers whose largest and smallest values differ by at most this by counting them, faster than chunks.
_ARROW_COUNTING_SORT_RANGE = 4_096


class _PandasNumericOrder:
    """Stable order of one native numeric key, whose leading rows are found without sorting every row."""

    __slots__ = ("values", "missing", "ascending", "nulls")

    def __init__(self, values: Any, missing: Any, ascending: bool, nulls: Literal["first", "last"]) -> None:
        self.values = values
        self.missing = missing
        self.ascending = ascending
        self.nulls = nulls

    def complete(self) -> Any:
        import numpy as np
        import pyarrow as pa
        import pyarrow.compute as pc

        order = self._sorted_in_chunks()
        if order is not None:
            return order
        order = pc.call_function(
            "array_sort_indices",
            [pa.array(self.values, mask=self.missing)],
            pc.ArraySortOptions(
                order="ascending" if self.ascending else "descending",
                null_placement="at_start" if self.nulls == "first" else "at_end",
            ),
        )
        return order.to_numpy().astype(np.intp, copy=False)

    def _sorted_in_chunks(self) -> Any | None:
        """Sort many rows in chunks on several threads, then merge the sorted chunks, or return None to sort at once.

        NumPy sorts without holding the GIL, and its stable sort finds the sorted chunks as runs and only merges them.
        """
        import numpy as np

        chunks = min(_PANDAS_SORT_CHUNKS, os.cpu_count() or 1)
        if chunks < 2 or len(self.values) < _PANDAS_PARALLEL_SORT_ROWS:
            return None
        missing = self.missing
        present = None if missing is None else np.flatnonzero(~missing)
        keys = self.values if present is None else self.values[present]
        if len(keys) == 0 or keys.dtype.kind != "f" and int(keys.max()) - int(keys.min()) <= _ARROW_COUNTING_SORT_RANGE:
            return None
        if not self.ascending:
            # Both reverse the order exactly, so equal keys keep their row order as in an ascending sort.
            keys = -keys if keys.dtype.kind == "f" else ~keys
        bounds = np.linspace(0, len(keys), chunks + 1, dtype=np.intp)
        with ThreadPoolExecutor(chunks) as pool:
            runs = np.concatenate(
                list(
                    pool.map(
                        lambda start, stop: np.argsort(keys[start:stop], kind="stable") + start, bounds[:-1], bounds[1:]
                    )
                )
            )
        order = runs[np.argsort(keys[runs], kind="stable")]
        if missing is None or present is None:
            return order
        gaps = np.flatnonzero(missing)
        return np.concatenate((gaps, present[order]) if self.nulls == "first" else (present[order], gaps))

    def leading(self, count: int) -> Any:
        import numpy as np

        if self.missing is None:
            values = self.values
            present = None
            missing = np.empty(0, dtype=np.intp)
        else:
            present = np.flatnonzero(~self.missing)
            values = self.values[present]
            missing = np.flatnonzero(self.missing)
        head = missing[:count] if self.nulls == "first" else missing[:0]
        wanted = min(count - len(head), len(values))
        if wanted == len(values):
            chosen = np.arange(len(values))
        elif wanted == 0:
            chosen = np.empty(0, dtype=np.intp)
        elif self.ascending:
            chosen = np.flatnonzero(values <= np.partition(values, wanted - 1)[wanted - 1])
        else:
            chosen = np.flatnonzero(values >= np.partition(values, len(values) - wanted)[len(values) - wanted])
        # Every row tied with the boundary value stays a candidate, so ties keep their source order.
        candidates = values[chosen]
        order = np.lexsort((chosen, candidates)) if self.ascending else np.lexsort((-chosen, candidates))[::-1]
        leading = chosen[order[:wanted]]
        if present is not None:
            leading = present[leading]
        tail = missing[: count - len(head) - wanted] if self.nulls == "last" else missing[:0]
        return np.concatenate((head, leading, tail))


def _pandas_key_order(
    frame: Any, position: int, ascending: bool, nulls: Literal["first", "last"], rows: Any, *, lazy: bool = False
) -> Any:
    """The stable order of ``rows``, or of every row when it is None, by one column.

    With ``lazy``, a native numeric key returns its unfinished order, so a view can find leading rows without sorting.
    """
    import numpy as np

    ranks = _pandas_text_sort_ranks(frame.iloc[:, position], ascending, nulls)
    if ranks is not None:
        return np.argsort(ranks if rows is None else ranks[rows], kind="stable")
    series = frame.iloc[:, position] if rows is None else _pandas_take_rows(frame.iloc[:, [position]], rows).iloc[:, 0]
    numeric = _pandas_numeric_order(series, ascending, nulls)
    if numeric is None:
        return _pandas_sort_order(series, ascending, nulls)
    return numeric if lazy else numeric.complete()


def _pandas_numeric_order(series: Any, ascending: bool, nulls: Literal["first", "last"]) -> _PandasNumericOrder | None:
    """A stable order for NumPy numeric, Boolean and temporal keys; other storage uses the general sort."""
    import numpy as np

    dtype = series.dtype
    if not isinstance(dtype, np.dtype) or dtype.kind not in "biufmM":
        return None
    key = _pandas_row_key(series)
    dtype = key.dtype
    if (
        not isinstance(dtype, np.dtype)
        or dtype.kind not in "biufmM"
        or dtype.kind == "f"
        and dtype.itemsize not in (4, 8)
    ):
        return None
    values = key.to_numpy(copy=False)
    if dtype.kind in "mM":
        missing = np.isnat(values)
        values = values.view(np.int64)
    elif dtype.kind == "f":
        missing = np.isnan(values)
    else:
        missing = None
        if dtype.kind == "b":
            values = values.view(np.uint8)
    return _PandasNumericOrder(values, missing if missing is not None and missing.any() else None, ascending, nulls)


class _PandasRowView:
    """Selected rows of a source frame; reads take only the rows and columns they need.

    A view sorted by one native numeric key keeps that order lazy: leading pages select only their rows, and
    reads that need every position sort once.
    """

    __slots__ = (
        "source",
        "positional",
        "_positions",
        "_selected",
        "_order",
        "_leading",
        "_frame",
        "_index",
        "_window_source",
    )

    def __init__(
        self,
        source: Any,
        positions: Any,
        positional: bool,
        *,
        selected: Any = None,
        order: _PandasNumericOrder | None = None,
    ) -> None:
        self.source = _pandas_prepare_dictionary_rows(source)
        self.positional = positional
        self._positions = positions
        self._selected = selected
        self._order = order
        self._leading = None
        self._frame = None
        self._index = None
        self._window_source = None

    @property
    def positions(self) -> Any:
        if self._positions is None:
            assert self._order is not None
            order = self._order.complete()
            self._positions = order if self._selected is None else self._selected[order]
        return self._positions

    def row_count(self) -> int:
        if self._positions is not None:
            return len(self._positions)
        return len(self.source) if self._selected is None else len(self._selected)

    def frame(self) -> Any:
        if self._frame is None:
            frame = _pandas_take_rows(self.source, self.positions)
            self._frame = frame.reset_index(drop=True) if self.positional else frame
        return self._frame

    def index(self) -> Any:
        import pandas as pd

        if self._frame is not None:
            return self._frame.index
        if self._index is None:
            self._index = pd.RangeIndex(self.row_count()) if self.positional else self.source.index.take(self.positions)
        return self._index

    def rows(self, start: int, stop: int, columns: list[int]) -> Any:
        # Pandas 2 copies every row of the selected columns when columns are selected first.
        if self._frame is not None:
            return self._frame.iloc[start:stop].iloc[:, columns]
        if self._window_source is None:
            self._window_source = _pandas_contiguous_text(self.source)
        return _pandas_take_rows(self._window_source, self._leading_positions(stop)[start:stop]).iloc[:, columns]

    def position(self, row: int) -> int:
        """The source position of one row; a leading row of a lazily sorted view needs only a partial sort."""
        return int(self._leading_positions(row + 1)[row])

    def _leading_positions(self, stop: int) -> Any:
        if self._positions is not None or stop > _PANDAS_LEADING_ROW_LIMIT:
            return self.positions
        assert self._order is not None
        if self._leading is None or len(self._leading) < min(stop, self.row_count()):
            # Grow geometrically so scrolling through the first pages selects rows only a few times.
            previous = 0 if self._leading is None else len(self._leading)
            order = self._order.leading(min(_PANDAS_LEADING_ROW_LIMIT, max(stop, 1_024, 2 * previous)))
            self._leading = order if self._selected is None else self._selected[order]
        return self._leading

    def unordered(self) -> Any:
        """Selected rows in source order, for aggregates that ignore row order and labels."""
        if self._frame is not None:
            return self._frame
        if self.row_count() == len(self.source):
            return self.source
        return _pandas_take_rows(self.source, self.unsorted().positions)

    def unsorted(self) -> _PandasRowView:
        """The same rows in source order."""
        import numpy as np

        if self._positions is None:
            selected = np.arange(len(self.source)) if self._selected is None else self._selected
            return _PandasRowView(self.source, selected, self.positional)
        selected = np.zeros(len(self.source), dtype=bool)
        selected[self.positions] = True
        return _PandasRowView(self.source, np.flatnonzero(selected), self.positional)

    def column(self, position: int) -> Any:
        if self._frame is not None:
            return self._frame.iloc[:, position]
        series = _pandas_take_rows(self.source.iloc[:, [position]], self.positions).iloc[:, 0]
        return series.reset_index(drop=True) if self.positional else series


def _pandas_dense_rank(series: Any, direction: str) -> Any:
    import numpy as np
    import pandas as pd

    logical = _pandas_dictionary_values(series)
    if pd.api.types.is_bool_dtype(logical.dtype) or not (
        pd.api.types.is_numeric_dtype(logical.dtype) or pd.api.types.is_object_dtype(logical.dtype)
    ):
        raise EngineError("Dense rank requires a numeric column.")
    if isinstance(logical.dtype, pd.SparseDtype) and pd.api.types.is_integer_dtype(logical.dtype):
        logical = _pandas_row_key(logical)
    native = (isinstance(logical.dtype, np.dtype) and logical.dtype.kind in "iuf") or type(logical.array) in (
        pd.arrays.IntegerArray,
        pd.arrays.FloatingArray,
        pd.arrays.ArrowExtensionArray,
    )
    if native:
        keys = _pandas_numeric_key(logical)
        if isinstance(keys.dtype, pd.ArrowDtype):
            import pyarrow as pa

            if pa.types.is_float16(keys.dtype.pyarrow_dtype):
                keys = keys.astype(pd.ArrowDtype(pa.float32()))
        if pd.api.types.is_float_dtype(keys.dtype):
            keys = _pandas_prepare_float_group_key(keys)
    else:
        missing = logical.isna().to_numpy(dtype=bool)
        values = logical.to_numpy(dtype=object, copy=True)
        # Logical missing sentinels must not reach precision checks or custom
        # comparison methods. Validate and normalize present keys in one pass.
        for position, value in enumerate(values):
            if missing[position]:
                values[position] = None
                continue
            if not (
                type(value) in (int, float, Decimal)
                or _pandas_is_numpy_numeric_key_scalar(value)
                and not isinstance(value, np.bool_)
            ):
                raise EngineError("Dense rank requires ordinary numeric scalar values.")
            values[position] = None if type(value) is Decimal and value.is_nan() else _pandas_numeric_key_value(value)
        keys = pd.Series(values, dtype=object, copy=False)
    codes, distinct = pd.factorize(keys, sort=True, use_na_sentinel=True)
    ranks = pd.arrays.IntegerArray(codes.astype(np.int64, copy=False), codes < 0)
    values = ranks + 1 if direction == "asc" else len(distinct) - ranks
    return pd.Series(values, index=series.index, dtype="Int64")


def _pandas_datetime_labels(values: Any) -> Any:
    """Datetime cell text with a space separator; native array text shares one precision across rows."""
    import numpy as np
    import pandas as pd

    if isinstance(values.dtype, pd.CategoricalDtype):
        categories = _pandas_datetime_labels(pd.Series(values.cat.categories))
        return pd.Series(categories.to_numpy()[values.cat.codes.to_numpy()], index=values.index)
    aware = isinstance(values.dtype, pd.DatetimeTZDtype)
    wall = values.dt.tz_localize(None) if aware else values
    if (wall.dt.year < 1000).any():
        return pd.Series([datetime_isoformat(value, sep=" ") for value in values], index=values.index, dtype=object)
    # This exact pattern takes Pandas' native formatter; tz-aware values would box each row.
    text = wall.dt.strftime("%Y-%m-%d %H:%M:%S.%f")
    nanoseconds = wall.dt.nanosecond.to_numpy()
    text = text.where((wall.dt.microsecond.to_numpy() != 0) | (nanoseconds != 0), text.str.slice(0, -7))
    if nanoseconds.any():
        text = text.where(nanoseconds == 0, text + pd.Series(nanoseconds, index=text.index).astype(str).str.zfill(3))
    if aware:
        offset = ((wall - values.dt.tz_convert("UTC").dt.tz_localize(None)) // pd.Timedelta(seconds=1)).to_numpy()
        minutes, seconds = np.divmod(np.abs(offset), 60)
        hours, minutes = np.divmod(minutes, 60)

        def digits(part: Any) -> Any:
            return pd.Series(part, index=text.index).astype(str).str.zfill(2)

        text = text + np.where(offset < 0, "-", "+") + digits(hours) + ":" + digits(minutes)
        text = text.where(seconds == 0, text + ":" + digits(seconds))
    return text


def _pandas_counts_index_values(dtype: Any) -> bool:
    """Whether value counts index the column's own values rather than comparison keys."""
    import numpy as np
    import pandas as pd

    if isinstance(dtype, np.dtype):
        # Counting rejects extended floats, so a search must drop them first.
        return dtype.kind in "biuM" or (dtype.kind == "f" and dtype.itemsize <= 8)
    if isinstance(dtype, pd.ArrowDtype):
        import pyarrow as pa

        return not pa.types.is_nested(dtype.pyarrow_dtype) and dtype.kind != "m"
    if isinstance(dtype, (pd.DatetimeTZDtype, pd.StringDtype, pd.CategoricalDtype)):
        return True
    masked = (pd.arrays.IntegerArray, pd.arrays.FloatingArray, pd.arrays.BooleanArray)
    return isinstance(dtype, pd.api.extensions.ExtensionDtype) and dtype.construct_array_type() in masked


def _pandas_value_counts(series: Any, *, sort: bool = True, duration: bool = False) -> Any:
    import numpy as np
    import pandas as pd

    if isinstance(series.dtype, pd.SparseDtype) and series.dtype.subtype.kind == "m":
        unit, multiplier = np.datetime_data(series.dtype.subtype)
        if unit not in {"s", "ms", "us", "ns"} and not (multiplier == 1 and unit in {"W", "D", "h", "m"}):
            raise EngineError("This Sparse duration unit is unsupported in profiles and value choices.")
    keys = _pandas_duration_keys(series, _NUMPY_DURATION_SECONDS) if duration else _pandas_numeric_key(series)
    try:
        counts = keys.value_counts(dropna=True, sort=False)
        if sort:
            if isinstance(keys.dtype, pd.CategoricalDtype) and len(counts) == len(keys.cat.categories):
                # Categorical counts follow category order; ties follow first occurrence instead.
                present = np.asarray(keys.cat.codes, dtype=np.int64)
                present = present[present >= 0]
                seen = present[np.sort(np.unique(present, return_index=True)[1])]
                unseen = np.setdiff1d(np.arange(len(counts)), seen, assume_unique=True)
                counts = counts.iloc[np.concatenate([seen, unseen])]
            counts = counts.sort_values(ascending=False, kind="stable")
    except OverflowError:
        if keys.dtype != object or not all(
            type(value) is int or _pandas_is_missing_scalar(value) for value in keys.array
        ):
            raise
        counts = None
    if counts is None:
        import numpy as np

        # Avoid native Index inference narrowing exact object-integer labels.
        # Allocate after leaving the failed native call's exception scope.
        codes, unique = pd.factorize(keys.to_numpy(copy=False), sort=False, use_na_sentinel=True)
        counts = pd.Series(
            np.bincount(codes[codes >= 0], minlength=len(unique)),
            index=pd.Index(unique, dtype=object, name=series.name),
            name="count",
            copy=False,
        )
        if sort:
            counts = counts.sort_values(ascending=False, kind="stable")
    if series.dtype == object and counts.index.dtype.kind in {"M", "m"}:
        import numpy as np

        # Legacy count-index inference can change temporal units or lose precision.
        # Keep native counts, but refuse these representations before
        # their labels or selection tokens can describe a different source value.
        canonical_python_duration = duration and counts.index.dtype.kind == "m"
        for value in series.array:
            if canonical_python_duration and type(value) is not timedelta and not _pandas_is_missing_scalar(value):
                canonical_python_duration = False
            if isinstance(value, (np.datetime64, np.timedelta64)):
                dtype = value.dtype
                unit, multiplier = np.datetime_data(dtype)
                non_fixed_duration = dtype.kind == "m" and unit in {"Y", "M", "generic"}
                if non_fixed_duration or multiplier != 1 or unit in {"ps", "fs", "as"}:
                    if dtype.kind == "m" and unit == "ns":
                        continue
                    if np.isnat(value) or (not non_fixed_duration and int(value.view(np.int64)) == 0):
                        continue
                    raise EngineError(
                        "These NumPy temporal units are unsupported in profiles and value choices "
                        "with this Pandas version."
                    )
        if canonical_python_duration:
            counts.index = pd.Index(cast(Any, counts.index).to_pytimedelta(), dtype=object, name=counts.index.name)
    if keys is series or isinstance(series.dtype, pd.ArrowDtype):
        return counts
    first: dict[Any, Any] = {}
    if duration:
        for original, key in zip(series.array, keys.array, strict=True):
            if key is not None:
                first.setdefault(key, original)
        representatives = [first.get(value, value) for value in counts.index]
    else:
        for original, key in zip(series.array, keys.array, strict=True):
            if (
                type(key) in (int, float, bool, Decimal) or _pandas_is_numpy_numeric_key_scalar(key)
            ) and not _pandas_is_missing_scalar(key):
                first.setdefault(key, original)
        # Native counts and duplicated can disagree for unhashable object residents.
        # Restore numeric labels directly, without pairing those different partitions.
        representatives = [
            first.get(value, value)
            if type(value) in (int, float, bool, Decimal) or _pandas_is_numpy_numeric_key_scalar(value)
            else value
            for value in counts.index
        ]
    return pd.Series(
        counts.to_numpy(), index=pd.Index(representatives, dtype=object, name=series.name), name=counts.name
    )


def _pandas_text_sort_ranks(series: Any, ascending: bool, nulls: Literal["first", "last"]) -> Any | None:
    """Rank text rows so a stable integer argsort matches the Pandas or Arrow string sort."""
    import numpy as np
    import pandas as pd
    import pyarrow as pa
    import pyarrow.compute as pc

    key = _pandas_row_key(series)
    dtype = key.dtype
    if isinstance(dtype, np.dtype) and dtype.kind == "O":
        # Strings compare equal exactly when they share a code, so other objects keep the general sort.
        if pd.api.types.infer_dtype(key, skipna=True) != "string":
            return None
        codes, uniques = pd.factorize(key.to_numpy(), use_na_sentinel=True)
        count = len(uniques)
        order = np.argsort(uniques, kind="stable")
        if not ascending:
            order = order[::-1]
        rank_type = np.min_scalar_type(count)
        ranks = np.empty(count + 1, dtype=rank_type)
        shift = 1 if nulls == "first" else 0
        ranks[order] = np.arange(shift, count + shift, dtype=rank_type)
        ranks[count] = 0 if nulls == "first" else count
        return ranks[np.where(codes < 0, count, codes)]
    if isinstance(dtype, pd.StringDtype):
        if dtype.storage not in {"pyarrow", "pyarrow_numpy"}:
            return None
    elif not (
        isinstance(dtype, pd.ArrowDtype)
        and (pa.types.is_string(dtype.pyarrow_dtype) or pa.types.is_large_string(dtype.pyarrow_dtype))
    ):
        return None
    array = key.array.__arrow_array__()
    encoded = (array.chunk(0) if array.num_chunks == 1 else array.combine_chunks()).dictionary_encode()
    count = len(encoded.dictionary)
    order = pc.call_function(
        "array_sort_indices",
        [encoded.dictionary],
        pc.ArraySortOptions(order="ascending" if ascending else "descending"),
    )
    # NumPy's stable argsort is a radix sort for keys of at most 16 bits.
    rank_type = np.min_scalar_type(count)
    ranks = np.empty(count + 1, dtype=rank_type)
    shift = 1 if nulls == "first" else 0
    ranks[order.to_numpy()] = np.arange(shift, count + shift, dtype=rank_type)
    ranks[count] = 0 if nulls == "first" else count
    return ranks[pc.fill_null(encoded.indices, count).to_numpy()]


def _pandas_live_column_filter_mask(series: Any, column_filter: Mapping[str, Any], column_type: str) -> Any | None:
    series = _pandas_scalar_values(series)
    specs = _pandas_filter_conditions(column_filter, column_type)
    duration_keys = (
        _pandas_duration_keys(series, _NUMPY_DURATION_SECONDS)
        if column_type == "duration" and any(condition.coerce_values and condition.values for condition in specs)
        else None
    )
    conditions = [_pandas_live_filter_condition(series, condition, duration_keys) for condition in specs]
    if not conditions:
        return None
    mask = conditions[0]
    for condition in conditions[1:]:
        mask = mask | condition if column_filter.get("logic") == "or" else mask & condition
    return mask


class PandasEngine(DataFrameEngine):
    name = "pandas"
    runtime_modules = ("pandas",)
    capabilities = EngineCapabilities(
        source_kinds=frozenset({"file", "notebookVariable", "notebookOutput"}),
        supports_editing=True,
        lazy_file_extensions=frozenset(),
        export_formats=frozenset({"csv", "parquet", "jsonl", "xlsx", "feather"}),
        supports_shutdown_interrupt=False,
        supports_request_cancellation=False,
        supports_find=True,
    )

    def detect(self, value: Any) -> bool:
        try:
            import pandas as pd
        except ImportError:
            return False
        return isinstance(value, (pd.DataFrame, pd.Series))

    def read_file(self, path: str, options: Mapping[str, Any] | None = None) -> Any:
        return _pandas_contiguous_text(self._read_file_frame(path, options))

    def _lookup_frame(self, path: str, file_format: str) -> Any:
        try:
            return self._lookup_file_cache().get(
                path, (path, file_format), lambda: _pandas_read_lookup(path, file_format)
            )
        except ValueError as error:
            raise EngineError(str(error)) from error

    def describe_lookup_file(self, path: str, file_format: str) -> tuple[list[dict[str, Any]], int]:
        frame = self._lookup_frame(path, file_format)
        return [
            {
                "name": str(name),
                "rawType": str(frame.dtypes.iloc[position]),
                "type": _pandas_semantic_type(frame.iloc[:, position]),
            }
            for position, name in enumerate(frame.columns)
        ], len(frame)

    def _read_file_frame(self, path: str, options: Mapping[str, Any] | None) -> Any:
        import pandas as pd

        options = options or {}
        if "sqliteTable" in options:
            return self._read_sqlite_table(path, options)
        if "remoteFormat" in options or "remoteTimeoutMs" in options:
            raise EngineError(
                "Pandas does not support remote URL sources natively. Choose the Polars or DuckDB backend."
            )
        if "lakehouse" in options:
            raise EngineError(
                "Pandas does not support local Delta Lake or Apache Iceberg tables. "
                "Choose the Polars or DuckDB backend."
            )
        extension, compression = normalized_file_extension(path)
        if extension in ARROW_IPC_EXTENSIONS:
            try:
                return pd.read_feather(path)
            except ImportError as error:
                raise EngineError(
                    "Pandas Arrow IPC and Feather input requires PyArrow in the selected Python environment. "
                    "Install pyarrow, then reopen the file."
                ) from error
            except Exception as error:
                raise EngineError(f"Pandas could not open the Arrow IPC file {path}: {error}") from error
        if extension in {".sqlite", ".db"}:
            raise EngineError(
                "SQLite databases require an exact table selection. Use Open Wrangler: Open SQLite Table."
            )
        if extension in {".csv", ".tsv"}:
            requested_encoding = str(options.get("encoding") or "utf-8").lower()
            lossy_utf8 = requested_encoding == "utf8-lossy"
            delimiter = options.get("delimiter", "\t" if extension == ".tsv" else ",")
            quote_char = options.get("quoteChar", '"')
            decimal_separator = options.get("decimalSeparator", ".")
            skip_rows = int(options.get("skipRows", 0))
            comment_prefix = options.get("commentPrefix")
            row_limit = options.get("rowLimit")
            na_values = options.get("naValues")
            parser_engine: Literal["python"] | None = (
                "python"
                if any(
                    isinstance(value, str) and len(value.encode("utf-8")) > 1
                    for value in (delimiter, quote_char, comment_prefix)
                )
                else None
            )
            actual_encoding = "utf-8" if lossy_utf8 else requested_encoding
            encoding_errors: Literal["replace", "strict"] = "replace" if lossy_utf8 else "strict"
            csv_kwargs: dict[str, Any] = {
                "sep": delimiter,
                "encoding": actual_encoding,
                "encoding_errors": encoding_errors,
                "quotechar": quote_char,
                "header": 0 if options.get("hasHeader", True) else None,
                "engine": parser_engine,
                "decimal": decimal_separator,
            }
            if skip_rows > 0:
                csv_kwargs["skiprows"] = skip_rows
            if comment_prefix is not None:
                csv_kwargs["comment"] = comment_prefix
            if row_limit is not None:
                csv_kwargs["nrows"] = int(row_limit)
            if na_values is not None:
                csv_kwargs["na_values"] = list(na_values)
                csv_kwargs["keep_default_na"] = False
            try:
                return pd.read_csv(path, **csv_kwargs)
            except pd.errors.EmptyDataError:
                return pd.DataFrame()
            except ImportError as error:
                if compression == ".zst":
                    raise EngineError(
                        "Pandas requires the zstandard package to read .zst files. "
                        "Install zstandard or switch to the Polars or DuckDB backend."
                    ) from error
                raise
        if extension == ".parquet":
            return _pandas_read_parquet(path)
        if extension in {".jsonl", ".ndjson"}:
            try:
                return pd.read_json(path, lines=True)
            except ImportError as error:
                if compression == ".zst":
                    raise EngineError(
                        "Pandas requires the zstandard package to read .zst files. "
                        "Install zstandard or switch to the Polars or DuckDB backend."
                    ) from error
                raise
        if extension == ".json":
            try:
                state = validate_json_array_file(path)
            except LocalSourceError as error:
                raise EngineError(str(error)) from error
            if state == "empty":
                return pd.DataFrame()
            try:
                return pd.read_json(path, orient="records")
            except (ValueError, OSError) as error:
                raise EngineError(f"Pandas could not open {path} as a JSON array of objects: {error}") from error
        if extension in {".xlsx", ".xls"}:
            _, sheet = resolve_excel_sheet_selector(options)
            return pd.read_excel(path, sheet_name=sheet, engine="openpyxl" if extension == ".xlsx" else "xlrd")
        raise EngineError(f"Unsupported file extension for Pandas backend: {extension}")

    def _read_sqlite_table(self, path: str, options: Mapping[str, Any]) -> Any:
        import pandas as pd

        if set(options) != {"sqliteTable"}:
            raise EngineError("SQLite table input requires only sqliteTable.")
        if Path(path).suffix.lower() not in {".sqlite", ".db"}:
            raise EngineError("SQLite tables require a .sqlite or .db database file.")
        try:
            table = validate_sqlite_table_name(options["sqliteTable"])
        except LocalSourceError as error:
            raise EngineError(str(error)) from error
        columns, rows = _pandas_read_sqlite_table(path, table)
        frame = pd.DataFrame(rows)
        frame.columns = pd.Index(columns)
        return frame

    def normalize(self, value: Any) -> Any:
        import pandas as pd

        if isinstance(value, _PandasRowView):
            return value.frame()
        if isinstance(value, pd.Series):
            return value.to_frame()
        return value

    def clone_session_source(self, frame: Any) -> Any:
        return _isolated_object_frame(self.normalize(frame))

    def export_data(
        self,
        frame: Any,
        path: str | os.PathLike[str],
        options: ExportOptions,
    ) -> None:
        normalized = self.validate_export_options(options)
        format_name = normalized["format"]
        df = self._visible_frame(self.normalize(frame))
        preserve_index = normalized["rowAxisPolicy"] == "preserve"
        df = _pandas_scalar_export_frame(df, preserve_index, for_csv=format_name == "csv")
        with path.open_binary_writer() if isinstance(path, ExportWriterPath) else nullcontext(path) as destination:
            if format_name == "csv":
                df.to_csv(
                    destination,
                    index=preserve_index,
                    sep=normalized["delimiter"],
                    quotechar=normalized["quoteChar"],
                    encoding=normalized["encoding"],
                    header=normalized["header"],
                )
                return
            if format_name == "parquet":
                kwargs: dict[str, Any] = {}
                if normalized.get("compression") is not None:
                    kwargs["compression"] = normalized["compression"]
                _pandas_parquet_frame(df, preserve_index).to_parquet(
                    destination,
                    index=preserve_index,
                    **kwargs,
                )
                return
            if format_name == "jsonl":
                _pandas_write_jsonl(df, destination, preserve_index=preserve_index)
                return
            if format_name == "xlsx":
                from ..export_helpers import write_xlsx_rows

                columns, rows = _pandas_xlsx_rows(df, preserve_index=preserve_index)
                write_xlsx_rows(destination, columns, rows)
                return
            if format_name == "feather":
                try:
                    frame_to_write = df.reset_index() if preserve_index else df.reset_index(drop=True)
                    frame_to_write.to_feather(destination)
                except ImportError as error:
                    raise EngineError(
                        "Feather export requires PyArrow in the selected Python environment. "
                        "Install pyarrow, then try the export again."
                    ) from error
                return
        raise EngineError(f"Unsupported Pandas export format: {format_name}")

    def validate_export_options(self, options: ExportOptions) -> dict[str, Any]:
        normalized = normalize_export_options(options)
        format_name = normalized["format"]
        if format_name not in self.capabilities.export_formats:
            raise EngineError(f"The Pandas backend cannot export {format_name} data.")
        if normalized.get("rowAxisPolicy") not in {"preserve", "omit"}:
            raise EngineError("Pandas export requires an explicit preserve-or-omit index choice.")
        if format_name == "csv":
            try:
                codecs.lookup(normalized["encoding"])
                "".encode(normalized["encoding"])
            except LookupError as error:
                raise EngineError(f"Pandas does not support CSV text encoding {normalized['encoding']!r}.") from error
        return normalized

    def row_axis(self, frame: Any) -> RowAxis:
        import pandas as pd

        index = frame.index() if isinstance(frame, _PandasRowView) else self.normalize(frame).index
        if index.nlevels > _MAX_ROW_AXIS_LEVELS:
            raise EngineError(f"Pandas row indexes may contain at most {_MAX_ROW_AXIS_LEVELS} levels.")
        if (
            isinstance(index, pd.RangeIndex)
            and index.name is None
            and index.start == 0
            and index.stop == len(index)
            and index.step == 1
        ):
            return {"kind": "positional", "levelNames": []}
        return {
            "kind": "multiIndex" if isinstance(index, pd.MultiIndex) and index.nlevels >= 2 else "index",
            "levelNames": [_pandas_row_axis_level_name(name) for name in index.names],
        }

    def shape(self, frame: Any) -> SessionDataShape:
        if isinstance(frame, _PandasRowView):
            return {"rows": frame.row_count(), "columns": len(self._visible_positions(frame.source))}
        df = self.normalize(frame)
        return {"rows": int(df.shape[0]), "columns": len(self._visible_positions(df))}

    def ensure_row_ids(self, frame: Any, token: str, *, owned: bool = False) -> Any:
        import numpy as np

        df = self.normalize(frame)
        if self._row_id_column(df) is not None:
            return df
        # Copy-on-Write already isolates a shallow copy from the caller's frame.
        result = df.copy(deep=not owned and not _pandas_copy_on_write())
        result[f"{INTERNAL_ROW_ID_PREFIX}{token}"] = np.arange(len(result), dtype=np.int64)
        return result

    def schema(self, frame: Any) -> list[dict[str, Any]]:
        df = self.normalize(frame)
        schema = []
        for position, frame_position in enumerate(self._visible_positions(df)):
            series = df.iloc[:, frame_position]
            semantic_type, nullable = (
                self._object_column_facts(series)
                if series.dtype == object
                else (_pandas_semantic_type(series), _pandas_has_missing(series))
            )
            schema.append(
                {
                    "id": f"c:{position}",
                    "name": str(df.columns[frame_position]),
                    "position": position,
                    "rawType": str(df.dtypes.iloc[frame_position]),
                    "type": semantic_type,
                    "nullable": nullable,
                }
            )
        return schema

    def _object_column_facts(self, series: Any) -> tuple[str, bool]:
        """Return an object column's semantic type and whether it has missing values.

        Finding them visits every value, so they are kept for the array that owns the column's values. Session arrays
        are never written in place, so the facts hold for as long as that array lives.
        """
        owner, key = _pandas_object_values_key(series)
        known = vars(self).setdefault("_object_facts", {})
        cached = known.get(key)
        if cached is not None and cached[0]() is owner:
            return cached[1]
        facts = (_pandas_semantic_type(series), _pandas_has_missing(series))
        self._remember_object_column_facts(owner, key, facts)
        return facts

    def _carry_object_column_facts(self, source: Any, target: Any) -> None:
        """Give ``target`` the known facts of ``source``, whose values it holds, possibly reordered or repeated."""
        owner, key = _pandas_object_values_key(source)
        cached = vars(self).get("_object_facts", {}).get(key)
        if cached is not None and cached[0]() is owner:
            self._remember_object_column_facts(*_pandas_object_values_key(target), cached[1])

    def _remember_object_column_facts(self, owner: Any, key: tuple[int, ...], facts: tuple[str, bool]) -> None:
        known = vars(self).setdefault("_object_facts", {})
        if len(known) >= _MAX_OBJECT_COLUMN_FACTS:
            for stale in [item for item, (reference, _) in list(known.items()) if reference() is None]:
                known.pop(stale, None)
        if len(known) < _MAX_OBJECT_COLUMN_FACTS:
            known[key] = (weakref.ref(owner), facts)

    def apply_filter_model(self, frame: Any, model: Mapping[str, Any]) -> Any:
        return self.normalize(self.filter_view(frame, model))

    def unsorted_view(self, view: Any) -> Any | None:
        return view.unsorted() if isinstance(view, _PandasRowView) else None

    def filter_view(self, frame: Any, model: Mapping[str, Any]) -> Any:
        import numpy as np

        df = self.normalize(frame)
        positional_row_axis = self.row_axis(df)["kind"] == "positional"
        column_masks = []
        for column_filter in model.get("filters", []):
            position = self._resolve_visible_position(df, column_filter.get("column"), "filter")
            if position is None:
                continue
            series = df.iloc[:, position]
            column_type = _pandas_semantic_type(series)
            declared_type = column_filter.get("type")
            if declared_type != column_type:
                raise EngineError(
                    f"Pandas view filter for {column_filter.get('column')!r} declares {declared_type!r}, "
                    f"but the dataframe column is {column_type!r}."
                )
            mask = _pandas_live_column_filter_mask(series, column_filter, column_type)
            if mask is not None:
                column_masks.append(mask)

        positions = None
        if column_masks:
            mask = column_masks[0]
            for column_mask in column_masks[1:]:
                mask = mask | column_mask if model.get("logic") == "or" else mask & column_mask
            positions = np.flatnonzero(mask.fillna(False).to_numpy(dtype=bool))

        sort_rules = model.get("sort", [])
        if sort_rules:
            resolved_rules = []
            for rule in sort_rules:
                position = self._resolve_visible_position(df, rule["column"], "sort")
                if position is not None:
                    resolved_rules.append((position, rule))
            if resolved_rules:
                for position, rule in reversed(resolved_rules):
                    column_type = _pandas_semantic_type(df.iloc[:, position])
                    if column_type not in VIEW_COMPARABLE_TYPES:
                        raise EngineError(f"Pandas view sorting is unavailable for {column_type} columns.")
                    order = _pandas_key_order(
                        df,
                        position,
                        rule.get("direction", "asc") == "asc",
                        rule.get("nulls", "last"),
                        positions,
                        lazy=len(resolved_rules) == 1,
                    )
                    if isinstance(order, _PandasNumericOrder):
                        return _PandasRowView(df, None, positional_row_axis, selected=positions, order=order)
                    positions = order if positions is None else positions[order]
        return df if positions is None else _PandasRowView(df, positions, positional_row_axis)

    def page(
        self,
        frame: Any,
        offset: int,
        limit: int,
        *,
        total_rows: int | None = None,
        column_projection: PageColumnProjection | None = None,
    ) -> dict[str, Any]:
        import pandas as pd

        view = frame if isinstance(frame, _PandasRowView) else None
        df = view.source if view is not None else self.normalize(frame)
        visible_positions = self._visible_positions(df)
        projection = normalize_page_projection(len(visible_positions), column_projection)
        positions = [visible_positions[position] for position, _identifier in projection]
        column_ids = [identifier for _position, identifier in projection]
        row_id_position = self._row_id_position(df)
        selected_positions = [*([row_id_position] if row_id_position is not None else []), *positions]
        sliced = (
            df.iloc[offset : offset + limit].iloc[:, selected_positions]
            if view is None
            else view.rows(offset, offset + limit, selected_positions)
        )
        value_offset = 1 if row_id_position is not None else 0
        prepared = sliced
        for position in range(value_offset, sliced.shape[1]):
            series = sliced.iloc[:, position]
            if _pandas_dictionary_value_type(series) is not None:
                continue
            values = _pandas_scalar_values(series)
            if values is not series:
                if prepared is sliced:
                    prepared = sliced.copy(deep=False)
                prepared.isetitem(position, values)
        sliced = prepared
        temporal_columns = [
            _pandas_arrow_temporal_array(sliced.iloc[:, value_offset + index], categorical=True)
            for index in range(len(positions))
        ]
        row_id_token = self._row_id_token(df.columns[row_id_position]) if row_id_position is not None else None
        rows = []
        records = zip(
            *(
                _pandas_temporal_output_values(
                    sliced.iloc[:, position],
                    temporal_columns[position - value_offset] if position >= value_offset else None,
                    nan_is_missing=position >= value_offset
                    and _pandas_page_nan_is_missing(sliced.iloc[:, position], df.iloc[:, selected_positions[position]]),
                )
                for position in range(sliced.shape[1])
            ),
            strict=True,
        )
        row_axis = self.row_axis(frame if view is not None else df)
        one_level_multi_index = isinstance(df.index, pd.MultiIndex) and df.index.nlevels == 1
        row_labels = _pandas_row_axis_values(sliced.index)
        for row_number, (row_label, row) in enumerate(
            zip(row_labels, records, strict=True),
            start=offset,
        ):
            identity = self._page_row_identity(row[0]) if row_id_position is not None else row_number
            rows.append(
                {
                    "id": f"r:{row_id_token}:{identity}" if row_id_token is not None else f"r:{row_number}",
                    "rowNumber": row_number,
                    **(
                        {
                            "rowLabel": _pandas_row_axis_label(
                                row_label,
                                row_axis,
                                one_level_multi_index=one_level_multi_index,
                            )
                        }
                        if row_axis["kind"] != "positional"
                        else {}
                    ),
                    "values": [
                        _pandas_temporal_cell(
                            row[value_offset + index],
                            temporal_columns[index][row_number - offset]
                            if temporal_columns[index] is not None
                            else None,
                        )
                        for index in range(len(positions))
                    ],
                }
            )
        return {
            "offset": offset,
            "limit": limit,
            "totalRows": (int(df.shape[0]) if view is None else view.row_count())
            if total_rows is None
            else int(total_rows),
            "columnIds": column_ids,
            "rows": rows,
        }

    def summaries(
        self,
        frame: Any,
        column_projection: SummaryColumnProjection | None = None,
    ) -> list[dict[str, Any]]:
        import pandas as pd

        view = frame if isinstance(frame, _PandasRowView) else None
        df = view.source if view is not None else self.normalize(frame)
        visible_positions = self._visible_positions(df)
        projection = normalize_summary_projection(len(visible_positions), column_projection)
        summaries = []
        for visible_position, column_id in projection:
            frame_position = visible_positions[visible_position]
            column = df.columns[frame_position]
            series = df.iloc[:, frame_position] if view is None else view.column(frame_position)
            raw_type = str(series.dtype)
            semantic_type = _pandas_semantic_type(series)
            series = _pandas_scalar_values(series)
            null_count, nan_count = _missing_value_counts(series)
            value_counts = _pandas_value_counts(series, duration=semantic_type == "duration")
            top_counts = value_counts.head(10)
            # Unused categories are counted as zero.
            top_counts = top_counts[top_counts.to_numpy() > 0]
            temporal_counts = _pandas_arrow_temporal_array(top_counts.index, categorical=True)
            top_cells = [
                (
                    _pandas_temporal_cell(
                        counted_value(index), temporal_counts[position] if temporal_counts is not None else None
                    ),
                    value,
                )
                for position, (index, value) in enumerate(
                    zip(
                        _pandas_temporal_output_values(top_counts.index, temporal_counts), top_counts.array, strict=True
                    )
                )
            ]
            top_values = [
                {
                    "value": cell["display"],
                    "count": int(value),
                    "selectionValue": typed_cell_selection_value(cell, semantic_type),
                }
                for cell, value in top_cells
            ]
            summary: dict[str, Any] = {
                "columnId": column_id,
                "column": str(column),
                "type": semantic_type,
                "rawType": raw_type,
                "totalCount": int(len(series)),
                "nullCount": null_count,
                "nanCount": nan_count,
                "distinctCount": int(value_counts.gt(0).sum()),
                "topValues": top_values,
            }
            if semantic_type in {"integer", "float", "decimal"}:
                numeric = series.dropna()
                if isinstance(numeric.dtype, pd.SparseDtype):
                    numeric = numeric.sparse.to_dense()
                storage = getattr(numeric.dtype, "numpy_dtype", numeric.dtype)
                if semantic_type == "float" and getattr(storage, "kind", "") == "f" and storage.itemsize < 8:
                    # Narrow floats are profiled in float64, as DuckDB and R do, so statistics cannot overflow.
                    numeric = numeric.astype("float64")
                minimum = numeric.min()
                maximum = numeric.max()
                statistics = _pandas_decimal_profile_statistics(numeric) if semantic_type == "decimal" else None
                numeric_sum = _pandas_profile_numeric_sum(numeric, semantic_type)
                numeric_summary: dict[str, Any] = {
                    "min": _maybe_float(minimum),
                    "max": _maybe_float(maximum),
                }
                exact_integer_domain: bool | None = None
                precomputed_quantiles: tuple[float, float, float] | None = None
                if statistics is None and not numeric.empty and numeric.dtype != object:
                    import numpy as np

                    arr = numeric.to_numpy(dtype="float64", copy=False)
                    if np.all(np.isfinite(arr)):
                        q25, q50, q75 = np.quantile(arr, [0.25, 0.5, 0.75])
                        precomputed_quantiles = (float(q25), float(q50), float(q75))
                for name in ("mean", "median", "std"):
                    if name == "median" and precomputed_quantiles is not None:
                        numeric_summary["median"] = _maybe_float(precomputed_quantiles[1])
                        continue
                    try:
                        numeric_summary[name] = _maybe_float(
                            statistics[name] if statistics is not None else getattr(numeric, name)()
                        )
                    except OverflowError:
                        if exact_integer_domain is None:
                            exact_integer_domain = numeric.dtype == object and all(
                                type(value) is int or _pandas_is_missing_scalar(value) for value in numeric.array
                            )
                        if not exact_integer_domain:
                            raise
                        if name == "mean" and type(numeric_sum) is int and len(numeric):
                            with suppress(OverflowError):
                                numeric_summary[name] = _maybe_float(float(numeric_sum) / len(numeric))
                if precomputed_quantiles is not None:
                    numeric_summary["q1"] = _maybe_float(precomputed_quantiles[0])
                    numeric_summary["q3"] = _maybe_float(precomputed_quantiles[2])
                else:
                    for name, fraction in (("q1", 0.25), ("q3", 0.75)):
                        try:
                            numeric_summary[name] = _maybe_float(
                                statistics[name] if statistics is not None else numeric.quantile(fraction)
                            )
                        except (OverflowError, TypeError):
                            continue
                numeric_summary.update(normalized_numeric_sum(numeric_sum, semantic_type))
                if semantic_type in {"integer", "decimal"} and not numeric.empty:
                    numeric_summary.update(_pandas_exact_numeric_extrema(minimum, maximum, semantic_type))
                summary["numeric"] = {key: value for key, value in numeric_summary.items() if value is not None}
                try:
                    summary["visualization"] = _pandas_numeric_visualization(numeric)
                except OverflowError:
                    if exact_integer_domain is None:
                        exact_integer_domain = numeric.dtype == object and all(
                            type(value) is int or _pandas_is_missing_scalar(value) for value in numeric.array
                        )
                    if not exact_integer_domain:
                        raise
            elif semantic_type == "boolean":
                summary["visualization"] = {
                    "kind": "boolean",
                    "trueCount": int(value_counts.get(True, 0)),
                    "falseCount": int(value_counts.get(False, 0)),
                }
            elif semantic_type in {"datetime", "date"}:
                values = series.dropna()
                temporal_values = _pandas_arrow_temporal_array(values)
                if temporal_values is not None and not values.empty:
                    import pyarrow.compute as pc

                    extrema = pc.call_function("min_max", [temporal_values])
                    minimum, maximum = extrema["min"], extrema["max"]
                    summary["visualization"] = datetime_visualization(
                        _pandas_temporal_cell(minimum.as_py(), minimum)["display"],
                        _pandas_temporal_cell(maximum.as_py(), maximum)["display"],
                    )
                else:
                    summary["visualization"] = datetime_visualization(
                        _pandas_temporal_cell(values.min(), None)["display"] if not values.empty else None,
                        _pandas_temporal_cell(values.max(), None)["display"] if not values.empty else None,
                    )
            else:
                present = None
                if semantic_type == "string":
                    summary["text"], present = _pandas_text_summary(series, value_counts)
                summary["visualization"] = categorical_visualization(
                    top_values, int(series.notna().sum()) if present is None else present
                )
            summaries.append(summary)
        return summaries

    def _analytics_series(
        self,
        frame: Any,
        visible_position: int,
        limit: int | None = None,
    ) -> tuple[Any, Any, Any]:
        view = frame if isinstance(frame, _PandasRowView) else None
        df = view.source if view is not None else self.normalize(frame)
        visible_positions = self._visible_positions(df)
        if (
            not isinstance(visible_position, int)
            or isinstance(visible_position, bool)
            or visible_position < 0
            or visible_position >= len(visible_positions)
        ):
            raise EngineError("The selected column is unavailable for analysis.")
        frame_position = visible_positions[visible_position]
        if limit is None:
            series = df.iloc[:, frame_position] if view is None else view.column(frame_position)
        elif limit <= 0:
            series = df.iloc[:0, frame_position]
        elif view is None:
            series = df.iloc[:limit, frame_position]
        else:
            available = min(limit, view.row_count())
            series = view.rows(0, available, [frame_position]).iloc[:, 0]
        return df, frame_position, series

    def analytics_values(
        self,
        frame: Any,
        projection: Sequence[tuple[int, str]],
        limit: int,
    ) -> dict[str, list[Any]]:
        bounded_limit = max(0, int(limit))
        values_by_column: dict[str, list[Any]] = {}
        for visible_position, column_id in projection:
            _df, _position, series = self._analytics_series(frame, visible_position, bounded_limit)
            series = _pandas_scalar_values(series)
            missing = series.isna().tolist()
            raw_values = series.tolist()
            values_by_column[column_id] = [
                None if is_missing else value for value, is_missing in zip(raw_values, missing, strict=True)
            ]
        return values_by_column

    def pair_analysis(
        self,
        frame: Any,
        left: Mapping[str, Any],
        right: Mapping[str, Any],
    ) -> dict[str, Any]:
        from ._native_analytics import pandas_pair_analysis

        if str(left["id"]) == str(right["id"]):
            raise EngineError("Pair analysis requires two distinct columns.")
        return pandas_pair_analysis(self, frame, left, right)

    def data_health_column_stats(
        self,
        frame: Any,
        schema: Sequence[Mapping[str, Any]],
        summaries: Sequence[Mapping[str, Any]],
        projection: Sequence[tuple[int, str]],
    ) -> dict[str, dict[str, Any]] | None:
        from ._native_analytics import pandas_data_health_stats

        return pandas_data_health_stats(self, frame, schema, summaries, projection)

    def health_samples(
        self,
        frame: Any,
        projection: Sequence[tuple[int, str]],
        limit: int,
    ) -> dict[str, list[Any]]:
        samples: dict[str, list[Any]] = {}
        for visible_position, column_id in projection:
            _df, _position, series = self._analytics_series(frame, visible_position)
            series = _pandas_scalar_values(series)
            samples[column_id] = series.dropna().head(max(0, limit)).tolist()
        return samples

    def missing_count(self, frame: Any, column_position: int) -> int:
        view = frame if isinstance(frame, _PandasRowView) else None
        df = view.source if view is not None else self.normalize(frame)
        visible_positions = self._visible_positions(df)
        if (
            not isinstance(column_position, int)
            or isinstance(column_position, bool)
            or column_position < 0
            or column_position >= len(visible_positions)
        ):
            raise EngineError("The selected column is unavailable for missing-value counting.")
        position = visible_positions[column_position]
        series = df.iloc[:, position] if view is None else view.column(position)
        null_count, nan_count = _missing_value_counts(series)
        return null_count + nan_count

    def header_stats(self, frame: Any) -> dict[str, Any]:
        import numpy as np
        import pandas as pd

        df = self._visible_frame(frame.unordered() if isinstance(frame, _PandasRowView) else self.normalize(frame))
        native_frame = type(df) is pd.DataFrame
        logical = df
        for position in range(df.shape[1]):
            series = df.iloc[:, position]
            values = _pandas_numeric_key(_pandas_scalar_values(series))
            if values is not series:
                if logical is df:
                    logical = df.copy(deep=False)
                logical.isetitem(position, values)
        df = logical
        missing_by_column = []
        missing_row_mask = np.zeros(len(df), dtype=bool) if native_frame else None
        for position, column in enumerate(df.columns):
            series = df.iloc[:, position]
            if missing_row_mask is None:
                count = int(series.isna().sum())
            else:
                missing = (
                    _pandas_native_missing_mask(series, nan=series.dtype.kind == "f")
                    if isinstance(series.dtype, np.dtype)
                    else None
                )
                if missing is None:
                    missing = series.isna().to_numpy(dtype=bool)
                count = int(np.count_nonzero(missing))
                np.logical_or(missing_row_mask, missing, out=missing_row_mask)
                del missing
            missing_by_column.append({"column": str(column), "count": count})
        single_dtype = df.dtypes.iloc[0] if df.shape[1] == 1 else None
        duplicate_keys = (
            _pandas_row_key(df.iloc[:, 0])
            if isinstance(single_dtype, pd.ArrowDtype)
            or isinstance(single_dtype, pd.SparseDtype)
            and pd.api.types.is_integer_dtype(single_dtype)
            else df
        )
        missing_rows = (
            int(df.isna().any(axis=1).sum()) if missing_row_mask is None else int(np.count_nonzero(missing_row_mask))
        )
        del missing_row_mask
        try:
            duplicate_rows = (
                _pandas_duplicate_row_count(df)
                if native_frame and duplicate_keys is df and df.shape[1] > 1
                else int(duplicate_keys.duplicated().sum())
            )
        except TypeError as error:
            if (
                df.shape[1] <= 1
                or type(error) is not TypeError
                or len(error.args) != 1
                or type(error.args[0]) is not str
                or error.args[0]
                not in (
                    "unhashable type: 'list'",
                    "unhashable type: 'dict'",
                    "unhashable type: 'numpy.ndarray'",
                    "unhashable type: 'set'",
                )
            ):
                raise
            duplicate_rows = None
        return {
            "missingCells": sum(item["count"] for item in missing_by_column),
            "missingRows": missing_rows,
            "duplicateRows": duplicate_rows,
            "missingValuesByColumn": missing_by_column,
        }

    def column_values(
        self, frame: Any, column: str, search: str | None = None, limit: int = 100
    ) -> tuple[list[dict[str, Any]], bool]:
        from heapq import nsmallest

        import numpy as np
        import pandas as pd

        view = frame if isinstance(frame, _PandasRowView) else None
        df = view.source if view is not None else self.normalize(frame)
        position = self._resolve_visible_position(df, column, "values")
        if position is None:
            raise EngineError(f"Unknown Pandas column: {column}")
        series = df.iloc[:, position] if view is None else view.column(position)
        column_type = _pandas_semantic_type(series)
        sparse_duration = isinstance(series.dtype, pd.SparseDtype) and series.dtype.subtype.kind == "m"
        arrow_duration_categories = (
            isinstance(series.dtype, pd.CategoricalDtype)
            and isinstance(series.cat.categories.dtype, pd.ArrowDtype)
            and series.cat.categories.dtype.kind == "m"
        )
        search_counted_labels = (
            arrow_duration_categories
            or sparse_duration
            or (_pandas_dictionary_value_type(series) is not None and column_type == "string")
            or (isinstance(series.dtype, np.dtype) and series.dtype.kind == "m")
            or (
                isinstance(series.dtype, pd.CategoricalDtype)
                and isinstance(series.cat.categories.dtype, np.dtype)
                and series.cat.categories.dtype.kind == "m"
            )
        )
        series = _pandas_scalar_values(series)
        if not sparse_duration:
            series = series.dropna()
        arrow_duration_values = isinstance(series.dtype, pd.ArrowDtype) and series.dtype.kind == "m"
        search_counted_labels = search_counted_labels or arrow_duration_values
        duration = column_type == "duration"
        value_counts = None
        if search and not search_counted_labels:
            _pandas_require_nested_timestamp_boxing(series)
            labelled = series
            if _pandas_counts_index_values(series.dtype) or (
                pd.api.types.is_object_dtype(series.dtype) and pd.api.types.infer_dtype(series, skipna=True) == "string"
            ):
                # Each distinct value is spelled once rather than once per row; equal text objects spell alike.
                value_counts = _pandas_value_counts(series, sort=False, duration=duration)
                labelled = pd.Series(value_counts.index, copy=False)
            temporal_values = _pandas_arrow_temporal_array(labelled)
            spelled = (
                labelled.cat.categories.dtype if isinstance(labelled.dtype, pd.CategoricalDtype) else labelled.dtype
            )
            native_datetime = isinstance(spelled, pd.DatetimeTZDtype) or (
                isinstance(spelled, np.dtype) and spelled.kind == "M"
            )
            if native_datetime:
                labels = _pandas_datetime_labels(labelled)
            elif duration:
                labels = pd.Series(_pandas_cell_displays(labelled), index=labelled.index, dtype=object)
            else:
                labels = labelled.astype(str)
            if not (native_datetime or duration) and (
                temporal_values is not None
                or pd.api.types.is_object_dtype(labelled.dtype)
                or isinstance(labelled.dtype, pd.CategoricalDtype)
            ):
                for position, value in enumerate(_pandas_temporal_output_values(labelled.array, temporal_values)):
                    scalar = temporal_values[position] if temporal_values is not None else None
                    if (type(value) is pd.Timestamp and value.nanosecond) or (
                        scalar is not None and scalar.is_valid and type(value).__name__ == "NaTType"
                    ):
                        label = _pandas_temporal_text(value, scalar)
                        if label != str(value):
                            labels.iloc[position] = label
            search_text = str(search)
            if column_type == "float":
                if _pandas_narrow_float_type(labelled.dtype) is not None:
                    # Narrow text keeps its shortest digits; float64 spells them like the cell.
                    labels = labels.astype("float64").astype(str)
                numbers = labelled.to_numpy(dtype=float, na_value=np.nan)
                infinite = np.isinf(numbers)
                if infinite.any():
                    labels = labels.where(~infinite, np.where(numbers > 0, "Infinity", "-Infinity"))
                # Counting merges signed zeros under the label 0.0.
                labels = labels.where(numbers != 0, "0.0")
            elif column_type == "datetime":
                from re import sub

                # Choices display ISO text, while native row text separates the time with a space.
                search_text = sub(r"(?<![A-Za-z])[Tt](?![A-Za-z])", " ", search_text)
            needle = search_text.translate(_ASCII_TO_LOWER)
            # Counted labels are already distinct.
            condition = _pandas_text_condition if value_counts is not None else _pandas_distinct_text_condition
            matches = condition(labels, "contains", search_text)
            # These aliases can add only a space-containing match or part of the midnight clock.
            if column_type == "datetime" and (" " in needle or needle in "00:00:00"):
                from re import fullmatch

                matches = matches.to_numpy(dtype=bool, copy=True)
                candidates = labels.str.contains("T", regex=False).to_numpy(dtype=bool) | (
                    labels.str.len().to_numpy() == 10
                )
                for position, label in enumerate(labels):
                    if matches[position] or not candidates[position]:
                        continue
                    alias = label.replace("T", " ")
                    if len(alias) == 10 and fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", alias):
                        alias += " 00:00:00"
                    if alias != label:
                        matches[position] = needle in alias.translate(_ASCII_TO_LOWER)
            matches = np.asarray(matches, dtype=bool)
            if value_counts is None:
                series = series[matches]
            else:
                value_counts = value_counts.iloc[matches]
        if value_counts is None:
            value_counts = _pandas_value_counts(series, sort=False, duration=duration)
        counted = value_counts.to_numpy()
        # Unused categories never occur in the rows.
        present = counted > 0
        if not (search and search_counted_labels) and np.count_nonzero(present) > limit + 1:
            # Only values tied with or above the last listed count need a label for the tie-break.
            observed = counted[present]
            present &= counted >= np.partition(observed, observed.size - limit - 1)[-limit - 1]
        if not present.all():
            value_counts = value_counts.iloc[present]
        temporal_counts = _pandas_arrow_temporal_array(value_counts.index, categorical=True)
        counts = (
            (
                index,
                count,
                _pandas_choice_label(
                    counted_value(index), temporal_counts[position] if temporal_counts is not None else None
                ),
                position,
            )
            for position, (index, count) in enumerate(
                zip(
                    _pandas_temporal_output_values(value_counts.index, temporal_counts), value_counts.array, strict=True
                )
            )
        )
        if search and search_counted_labels:
            needle = str(search).translate(_ASCII_TO_LOWER)
            counts = (item for item in counts if needle in item[2].translate(_ASCII_TO_LOWER))
        counts = nsmallest(limit + 1, counts, key=lambda item: (-int(item[1]), item[2]))
        values = []
        for index, count, _, position in counts[:limit]:
            # Native labels rank ties; published labels match the grid cell.
            cell = _pandas_temporal_cell(
                counted_value(index), temporal_counts[position] if temporal_counts is not None else None
            )
            values.append(
                {
                    "value": cell["display"],
                    "count": int(count),
                    "selectionValue": typed_cell_selection_value(cell, column_type),
                }
            )
        return values, len(counts) > limit

    def view_row_position(self, frame: Any, model: Mapping[str, Any], view: Any, row: int) -> int:
        return view.position(row) if isinstance(view, _PandasRowView) else row

    def find_masks(self, frame: Any, positions: Sequence[int], query: FindQuery) -> list[Any | None]:
        import numpy as np

        view = frame if isinstance(frame, _PandasRowView) else None
        df = view.source if view is not None else self.normalize(frame)
        visible = self._visible_positions(df)
        # A view with most source rows is cheaper to match in source order and then reorder.
        by_source = view is not None and 2 * view.row_count() >= len(df)
        masks: list[Any | None] = []
        for position in positions:
            frame_position = visible[position]
            if view is None or by_source:
                mask = _pandas_find_mask(df.iloc[:, frame_position], query)
                if mask is not None and view is not None:
                    mask = mask[view.positions]
            else:
                mask = _pandas_find_mask(view.column(frame_position), query)
            masks.append((mask.view(np.uint8) + ord("0")).tobytes() if mask is not None and mask.any() else None)
        return masks

    def find_row_indices(
        self, frame: Any, positions: Sequence[int], query: FindQuery
    ) -> tuple[int, list[Sequence[int] | None]]:
        import numpy as np

        view = frame if isinstance(frame, _PandasRowView) else None
        df = view.source if view is not None else self.normalize(frame)
        total_rows = view.row_count() if view is not None else len(df)
        visible = self._visible_positions(df)
        by_source = view is not None and 2 * total_rows >= len(df)
        indices: list[Sequence[int] | None] = []
        for position in positions:
            frame_position = visible[position]
            if view is None or by_source:
                mask = _pandas_find_mask(df.iloc[:, frame_position], query)
                if mask is not None and view is not None:
                    mask = mask[view.positions]
            else:
                mask = _pandas_find_mask(view.column(frame_position), query)
            if mask is None:
                indices.append(None)
                continue
            matched = np.flatnonzero(mask)
            indices.append(matched.tolist() if len(matched) else None)
        return total_rows, indices

    def apply_transform(self, frame: Any, step: Mapping[str, Any]) -> Any:
        import numpy as np
        import pandas as pd

        # Transforms replace or add whole columns and never write into input arrays, so a shallow
        # copy isolates the input even without Copy-on-Write.
        df = self.normalize(frame).copy(deep=False)
        kind = str(step["kind"])
        params = step["params"]
        if kind == "sortRows":
            return self._apply_bound_sort_rules(df, params["rules"], kind)
        if kind == "sliceRows":
            strata = None
            if "stratifyColumn" in params:
                strata_position = self._bound_frame_position(df, params["stratifyColumn"], kind)
                strata = df.iloc[:, strata_position]
            positions = _pandas_slice_positions(
                len(df),
                params["mode"],
                params.get("count"),
                params.get("percentage"),
                params.get("seed"),
                strata,
            )
            return _pandas_take_rows(df, positions)
        if kind == "combineColumns":
            if params["newColumn"] in {str(name) for name in df.columns}:
                raise EngineError("Combine columns output collides with an existing column.")
            parts = [
                _pandas_string_values(df.iloc[:, self._bound_frame_position(df, reference, kind)])
                for reference in params["columns"]
            ]
            df[params["newColumn"]] = _pandas_combine_text(parts, params["delimiter"], params["nullHandling"])
            return df
        if kind == "joinTables":
            import pandas as pd

            from ..join_tables import format_join_warning, resolve_join_variable

            if "file" in params:
                right = self._lookup_frame(params["file"]["path"], params["file"]["format"])
            else:
                resolved = resolve_join_variable(self.active_session_source, str(params["variable"]))
                right = self.normalize(resolved)
                if not isinstance(right, pd.DataFrame):
                    raise EngineError(
                        "Joining another live dataframe to a Pandas session requires a Pandas DataFrame variable."
                    )
            keys = [(bound_column_name(key["column"], kind), str(key["rightColumn"])) for key in params["keys"]]
            outputs = [(str(column["rightColumn"]), str(column["newColumn"])) for column in params["columns"]]
            summary: dict[str, int] = {}
            try:
                result = _pandas_join_rows(df, right, params["joinType"], keys, outputs, summary)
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
                position = self._bound_frame_position(df, params["column"], kind) if "column" in params else None
                result = _pandas_window_function(
                    df.index,
                    str(params["function"]),
                    df.iloc[:, position] if position is not None else None,
                    [
                        df.iloc[:, self._bound_frame_position(df, reference, kind)]
                        for reference in params["partitionBy"]
                    ],
                    [
                        (
                            df.iloc[:, self._bound_frame_position(df, rule["column"], kind)],
                            str(rule["direction"]),
                            str(rule["nulls"]),
                        )
                        for rule in params["orderBy"]
                    ],
                    offset=int(params.get("offset", 1)),
                    window=int(params["window"]) if "window" in params else None,
                )
            except ValueError as error:
                raise EngineError(str(error)) from error
            target = str(params["newColumn"])
            return _pandas_concat_columns([df, result.rename(target)])
        if kind == "appendFile":
            import pandas as pd

            from ..append_file import resolve_append_variable

            if "file" in params:
                right = self._lookup_frame(params["file"]["path"], params["file"]["format"])
            else:
                resolved = resolve_append_variable(self.active_session_source, str(params["variable"]))
                right = self.normalize(resolved)
                if not isinstance(right, pd.DataFrame):
                    raise EngineError(
                        "Appending another live dataframe to a Pandas session requires a Pandas DataFrame variable."
                    )
            try:
                return _pandas_append_rows(df, right)
            except ValueError as error:
                raise EngineError(str(error)) from error
        if kind == "filterRows":
            return self._apply_bound_filter_model(df, params["filterModel"])
        if kind == "expression":
            if params["newColumn"] in {str(name) for name in df.columns}:
                raise EngineError("Expression output collides with an existing column.")
            result = _pandas_expression_series(self, df, params["expression"], params["resultType"])
            df[params["newColumn"]] = result
            return df
        if kind == "conditionalColumn":
            position = self._bound_frame_position(df, params["column"], kind)
            source = df.iloc[:, position]
            if _pandas_semantic_type(source) != params["columnType"]:
                raise EngineError("Conditional column input type no longer matches its declared type.")
            if params["newColumn"] in {str(name) for name in df.columns}:
                raise EngineError("Conditional column output collides with an existing column.")
            source = _pandas_scalar_values(source)
            condition = _pandas_predicate_condition(params["predicate"], params["columnType"])
            keys = (
                _pandas_duration_keys(source, _NUMPY_DURATION_SECONDS)
                if params["columnType"] == "duration" and condition.values
                else None
            )
            mask = _pandas_live_filter_condition(source, condition, keys).fillna(False).to_numpy(dtype=bool)
            result = pd.Series(
                params["falseValue"], index=df.index, dtype="string" if params["resultType"] == "string" else "boolean"
            )
            result.iloc[mask] = params["trueValue"]
            if condition.excludes_missing:
                missing = (_null_mask(source) | _nan_mask(source)).to_numpy(dtype=bool)
                result.iloc[missing] = params["missingValue"]
            df[params["newColumn"]] = result.array
            return df
        if kind == "dropMissingRows":
            positions = self._bound_or_all_visible_positions(df, params.get("columns"), kind)
            if not positions:
                return df
            valid = [_pandas_dictionary_values(df.iloc[:, position]).notna() for position in positions]
            keep = valid[0]
            for current in valid[1:]:
                keep = keep | current if params.get("how", "any") == "all" else keep & current
            return _pandas_take_rows(df, np.flatnonzero(keep.fillna(False).to_numpy(dtype=bool)))
        if kind == "fillMissingValues":
            replacement = params["replacement"]
            strategy = _pandas_fill_strategy(replacement)
            fallback_positions = (
                [self._bound_frame_position(df, column, kind) for column in replacement["columns"]]
                if strategy == "fallback"
                else []
            )
            order_rules = (
                [
                    (
                        self._bound_frame_position(df, rule["column"], kind),
                        rule["direction"] == "asc",
                        rule["nulls"],
                    )
                    for rule in replacement["orderBy"]
                ]
                if strategy == "directional"
                else []
            )
            key_positions = (
                [self._bound_frame_position(df, key, kind) for key in replacement["keys"]]
                if strategy == "grouped"
                else []
            )
            coordinate_position = (
                self._bound_frame_position(df, replacement["coordinate"], kind) if strategy == "linear" else -1
            )
            for reference in selected_bound_columns(params, kind):
                position = self._bound_frame_position(df, reference, kind)
                if strategy == "fallback":
                    df.isetitem(
                        position,
                        _pandas_fill_missing_from_columns(
                            df.iloc[:, position],
                            [df.iloc[:, fallback_position] for fallback_position in fallback_positions],
                        ),
                    )
                elif strategy == "directional":
                    df.isetitem(
                        position,
                        _pandas_fill_missing_directional(
                            df,
                            position,
                            order_rules,
                            replacement["direction"],
                            replacement.get("maxGap"),
                        ),
                    )
                elif strategy == "grouped":
                    df.isetitem(
                        position,
                        _pandas_fill_missing_grouped_statistic(
                            df,
                            position,
                            key_positions,
                            replacement["statistic"],
                        ),
                    )
                elif strategy == "linear":
                    df.isetitem(
                        position,
                        _pandas_fill_missing_linear_interpolation(
                            df,
                            position,
                            coordinate_position,
                            replacement.get("maxGap"),
                        ),
                    )
                else:
                    df.isetitem(position, _pandas_fill_missing(df.iloc[:, position], replacement))
            return df
        if kind in {"dropDuplicates", "markDuplicates"}:
            keep = "none" if kind == "markDuplicates" else params.get("keep", "first")
            positions = self._bound_or_all_visible_positions(df, params.get("columns"), kind)
            if not positions:
                return df
            keys = pd.concat(
                [_pandas_row_key(df.iloc[:, position]) for position in positions], axis=1, ignore_index=True
            )
            duplicated = keys.duplicated(keep=False if keep == "none" else keep)
            if kind == "markDuplicates":
                return _pandas_append_result(df, duplicated.to_numpy(dtype=bool), params["newColumn"])
            return _pandas_take_rows(df, np.flatnonzero((~duplicated).to_numpy(dtype=bool)))
        if kind == "selectColumns":
            selected = [self._bound_frame_position(df, column, kind) for column in params["columns"]]
            row_id_position = self._row_id_position(df)
            positions = [*([row_id_position] if row_id_position is not None else []), *selected]
            return df.iloc[:, positions].copy(deep=False)
        if kind == "dropColumns":
            removed = {self._bound_frame_position(df, column, kind) for column in params["columns"]}
            return df.iloc[:, [position for position in range(df.shape[1]) if position not in removed]].copy(deep=False)
        if kind == "renameColumn":
            position = self._bound_frame_position(df, params["column"], kind)
            columns = list(df.columns)
            columns[position] = params["newName"]
            df.columns = columns
            return df
        if kind == "cloneColumn":
            position = self._bound_frame_position(df, params["column"], kind)
            return _pandas_concat_columns([df, df.iloc[:, position].rename(params["newName"])])
        if kind == "castColumn":
            conversion, target = _pandas_cast_strategy(params["dtype"])
            for reference in selected_bound_columns(params, kind):
                position = self._bound_frame_position(df, reference, kind)
                if "inputFormat" in params:
                    df.isetitem(
                        position,
                        _pandas_each_distinct(
                            df.iloc[:, position],
                            lambda values: _open_wrangler_datetime_result(
                                values, target, input_format=params["inputFormat"]
                            ),
                        ),
                    )
                    continue
                if target == "string":
                    source_series = df.iloc[:, position]
                    if _pandas_is_duration_series(source_series):
                        df.isetitem(position, _pandas_duration_to_string(source_series))
                    else:
                        df.isetitem(position, _pandas_string_values(source_series))
                    continue
                series = _pandas_scalar_values(df.iloc[:, position])
                if conversion == "to_datetime":
                    result = _pandas_each_distinct(
                        series, lambda values: _open_wrangler_datetime_result(values, target)
                    )
                else:
                    try:
                        result = _pandas_cast_values(series, params["dtype"])
                    except ValueError as error:
                        raise EngineError(str(error)) from error
                df.isetitem(position, result)
            return df
        if kind == "formula":
            result = _pandas_dictionary_values(df.iloc[:, self._bound_frame_position(df, params["leftColumn"], kind)])
            for term in formula_terms(params):
                right = (
                    _pandas_dictionary_values(df.iloc[:, self._bound_frame_position(df, term["rightColumn"], kind)])
                    if "rightColumn" in term
                    else formula_scalar_value(term["value"])
                )
                result = _pandas_formula_result(result, right, term["operator"])
            return _pandas_concat_columns([df, result.rename(params["newColumn"])])
        if kind == "textLength":
            position = self._bound_frame_position(df, params["column"], kind)
            result = _pandas_string_values(df.iloc[:, position]).str.len()
            return _pandas_concat_columns([df, result.rename(params["newColumn"])])
        if kind == "denseRank":
            position = self._bound_frame_position(df, params["column"], kind)
            result = _pandas_dense_rank(df.iloc[:, position], params["direction"])
            return _pandas_concat_columns([df, result.rename(params["newColumn"])])
        if kind == "oneHotEncode":
            visible_positions = self._visible_positions(df)
            positions = [
                self._bound_frame_position(df, column, kind, visible_positions=visible_positions)
                for column in params["columns"]
            ]
            names = [bound_column_name(column, kind) for column in params["columns"]]
            separator = params.get("prefixSeparator", "_")
            existing_names = {
                str(name)
                for position, name in enumerate(df.columns)
                if not params.get("dropOriginal", True) or position not in positions
            }
            result_columns = len(visible_positions) - (len(set(positions)) if params.get("dropOriginal", True) else 0)

            def _one_hot_label(value: Any) -> str:
                if isinstance(value, (timedelta, np.timedelta64, pd.Timedelta)):
                    ticks = _duration_ticks(value)
                    if ticks is not None:
                        return duration_display(*ticks)
                return f"{value}"

            encoded_parts = []
            for position, name in zip(positions, names, strict=True):
                series = _pandas_scalar_values(df.iloc[:, position])
                codes = None
                if _pandas_factorizes_exactly(series):
                    # Rows share a code exactly when they hold the same value. Labels come from `pd.unique` of a
                    # Series, as below, because factorized datetimes are Timestamps, whose text differs.
                    codes, uniques = series.array.factorize()
                    distinct = list(pd.unique(pd.Series(uniques, copy=False)))
                    formatted = [_one_hot_label(item) for item in distinct]
                    labels = sorted(range(len(distinct)), key=lambda code: formatted[code])
                    outputs = [(code, f"{name}{separator}{formatted[code]}") for code in labels if formatted[code]]
                else:
                    raw_values = list(pd.unique(series[series.notna()]))
                    paired = sorted(
                        ((value, _one_hot_label(value)) for value in raw_values),
                        key=lambda item: item[1],
                    )
                    outputs = [(value, f"{name}{separator}{text}") for value, text in paired if text]
                result_columns += len(outputs)
                ensure_encoded_result_fits(result_columns, "One-hot encoding")
                # Only overlapping existing names can collide; avoid rescanning prior outputs.
                ensure_output_columns_available(
                    existing_names.intersection(name for _, name in outputs),
                    (name for _, name in outputs),
                    "One-hot encoding",
                )
                if codes is None:
                    encoded_parts.extend(
                        series.eq(value).fillna(False).astype("int8").rename(name) for value, name in outputs
                    )
                else:
                    for code, output in outputs:
                        # Like the comparison, each part keeps the column's attrs and flags, but not its name.
                        part = pd.Series((codes == code).astype(np.int8), index=series.index).__finalize__(series)
                        part.name = output
                        encoded_parts.append(part)
                existing_names.update(name for _, name in outputs)
            encoded = _pandas_concat_columns(encoded_parts) if encoded_parts else pd.DataFrame(index=df.index)
            encoded = encoded.iloc[
                :, sorted(range(encoded.shape[1]), key=lambda position: str(encoded.columns[position]))
            ]
            base = (
                df.iloc[:, [position for position in range(df.shape[1]) if position not in set(positions)]].copy(
                    deep=False
                )
                if params.get("dropOriginal", True)
                else df
            )
            return _pandas_concat_columns([base, encoded])
        if kind == "multiLabelBinarize":
            position = self._bound_frame_position(df, params["column"], kind)
            column = bound_column_name(params["column"], kind)
            retained = len(self._visible_positions(df)) - (1 if params.get("dropOriginal", False) else 0)

            def binarize(values: Any) -> Any:
                text = _pandas_string_values(values).fillna("")
                split = text.str.split(params["delimiter"], regex=False)
                labels = sorted({label for items in split for label in items if label})
                ensure_encoded_result_fits(retained + len(labels), "Multi-label binarization")
                if not labels:
                    return pd.DataFrame(index=values.index)
                row_sets = [set(items) for items in split]
                return pd.DataFrame(
                    {label: [1 if label in items else 0 for items in row_sets] for label in labels},
                    index=values.index,
                    dtype="int8",
                )

            encoded = _pandas_each_distinct(_pandas_scalar_values(df.iloc[:, position]), binarize)
            encoded = encoded.loc[:, [str(name) != "" for name in encoded.columns]]
            encoded = encoded.iloc[:, sorted(range(encoded.shape[1]), key=lambda item: str(encoded.columns[item]))]
            encoded = encoded.add_prefix(params.get("prefix", f"{column}_")).astype("int8")
            base = (
                df.iloc[:, [item for item in range(df.shape[1]) if item != position]].copy(deep=False)
                if params.get("dropOriginal", False)
                else df
            )
            ensure_output_columns_available(base.columns, encoded.columns, "Multi-label binarization")
            return _pandas_concat_columns([base, encoded])
        if kind == "splitTextColumns":
            position = self._bound_frame_position(df, params["column"], kind)
            output_names = list(params["newColumns"])
            ensure_output_columns_available(df.columns, output_names, "Splitting text into columns")

            def split_columns(values: Any) -> Any:
                parts = _pandas_string_values(values).str.split(params["delimiter"], n=len(output_names), regex=False)
                return _pandas_concat_columns(
                    [parts.str.get(index).rename(name) for index, name in enumerate(output_names)]
                )

            generated = _pandas_each_distinct(_pandas_scalar_values(df.iloc[:, position]), split_columns)
            return _pandas_concat_columns([df, generated])
        if kind == "pivotLonger":
            positions = [self._bound_frame_position(df, column, kind) for column in params["columns"]]
            names = [bound_column_name(column, kind) for column in params["columns"]]
            outputs = [params["labelColumn"], params["valueColumn"]]
            _pandas_require_pivot_output_names(df, outputs)
            first_dtype = df.dtypes.iloc[positions[0]]
            if any(
                not pd.api.types.is_dtype_equal(first_dtype, df.dtypes.iloc[position]) for position in positions[1:]
            ):
                raise EngineError("Pivot-longer columns must have one exactly compatible Pandas dtype.")
            try:
                checked_pivot_longer_row_count(len(df), len(positions))
            except PivotLongerContractError as error:
                raise EngineError(str(error)) from error
            selected = set(positions)
            unselected = [
                position
                for position in range(df.shape[1])
                if position not in selected and not is_internal_row_id_label(df.columns[position])
            ]
            repeats = len(positions)
            columns = [
                *(pd.concat([df.iloc[:, position]] * repeats, ignore_index=True) for position in unselected),
                pd.Series(pd.array(names, dtype="string").take(np.repeat(np.arange(repeats), len(df)))),
                pd.concat([df.iloc[:, position] for position in positions], ignore_index=True),
            ]
            result = pd.DataFrame(dict(enumerate(columns)), copy=False)
            # Retained MultiIndex labels stay whole tuples beside the two public output names.
            pivot_labels = [*(df.columns[position] for position in unselected), *outputs]
            result.columns = (
                pd.Index(pivot_labels, dtype="object", tupleize_cols=False)
                if any(isinstance(label, tuple) for label in pivot_labels)
                else pd.Index(pivot_labels, tupleize_cols=False)
            )
            # Each kept object column repeats its values, so it keeps their type and whether any is missing.
            source_dtypes, result_dtypes = df.dtypes, result.dtypes
            for index, position in enumerate(unselected):
                if source_dtypes.iloc[position] == result_dtypes.iloc[index] == np.dtype(object):
                    self._carry_object_column_facts(df.iloc[:, position], result.iloc[:, index])
            return result
        if kind == "pivotWider":
            names_position = self._bound_frame_position(df, params["namesFrom"], kind)
            values_position = self._bound_frame_position(df, params["valuesFrom"], kind)
            return _pandas_pivot_wider(df, names_position, values_position, params["outputs"])
        if kind == "extractRegexGroup":
            portable_regex_contract(params["pattern"], params["group"])
            position = self._bound_frame_position(df, params["column"], kind)
            ensure_output_columns_available(df.columns, [params["newColumn"]], "Regex extraction")

            def extract(values: Any) -> Any:
                source = _pandas_string_values(values)
                oversized = (
                    source.str.len().gt(MAX_PORTABLE_REGEX_TEXT_CODE_POINTS)
                    | source.str.encode("utf-8").str.len().gt(MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES)
                ).fillna(False)
                if bool(oversized.any()):
                    raise EngineError(PORTABLE_REGEX_TEXT_LIMIT_MESSAGE)
                return source.str.extract(f"({params['pattern']})", expand=True).iloc[:, params["group"]]

            extracted = _pandas_each_distinct(_pandas_scalar_values(df.iloc[:, position]), extract)
            return _pandas_concat_columns([df, extracted.rename(params["newColumn"])])
        if kind == "lookupColumns":
            lookup = self._lookup_frame(params["file"]["path"], params["file"]["format"])
            keys = [
                (self._bound_frame_position(df, key["column"], kind), key["lookupColumn"]) for key in params["keys"]
            ]
            outputs = [(column["lookupColumn"], column["newColumn"]) for column in params["columns"]]
            try:
                result = _pandas_lookup_columns(df, lookup, keys, outputs, _pandas_semantic_type)
            except ValueError as error:
                raise EngineError(str(error)) from error
            # The lookup keeps every row in order, so each existing object column holds the same values.
            source_dtypes, result_dtypes = df.dtypes, result.dtypes
            for position in range(df.shape[1]):
                if source_dtypes.iloc[position] == result_dtypes.iloc[position] == np.dtype(object):
                    self._carry_object_column_facts(df.iloc[:, position], result.iloc[:, position])
            return result
        if kind == "replaceMatches":
            for reference in params["columns"]:
                position = self._bound_frame_position(df, reference, kind)
                series = df.iloc[:, position]
                semantic_type = _pandas_semantic_type(series)
                pattern = _open_wrangler_replace_pattern(
                    params["find"], params["matchCase"], semantic_type == "datetime"
                )
                try:
                    result = _pandas_replace_matches(
                        series, semantic_type, pattern, params["replacement"], params["wholeCell"], params.get("row")
                    )
                except ValueError as error:
                    raise EngineError(str(error)) from error
                if result is not series:
                    df.isetitem(position, result)
            return df
        if kind in {"findReplace", "stripText", "splitText", "capitalizeText", "lowerText", "upperText"}:
            target = params.get("newColumn")

            def edit_text(values: Any) -> Any:
                series = _pandas_string_values(values)
                if kind == "findReplace":
                    return series.str.replace(params["find"], params["replacement"], regex=params.get("regex", False))
                if kind == "stripText":
                    return series.str.strip(params.get("characters") or DEFAULT_STRIP_CHARACTERS)
                if kind == "splitText":
                    return series.str.split(
                        params["delimiter"], n=min(params["index"] + 1, np.iinfo(np.intp).max), regex=False
                    ).str.get(params["index"])
                if kind == "capitalizeText":
                    return series.map(str.capitalize, na_action="ignore")
                if kind == "lowerText":
                    return series.map(str.lower, na_action="ignore")
                return series.map(str.upper, na_action="ignore")

            references = selected_bound_columns(params, kind) if kind in _BULK_TEXT_KINDS else [params["column"]]
            for reference in references:
                position = self._bound_frame_position(df, reference, kind)
                column = bound_column_name(reference, kind)
                values = _pandas_scalar_values(df.iloc[:, position])
                # Native strip is already vectorized, so a distinct pass would only add work.
                result = edit_text(values) if kind == "stripText" else _pandas_each_distinct(values, edit_text)
                if target is None or target == column:
                    df.isetitem(position, result)
                else:
                    return _pandas_concat_columns([df, result.rename(target)])
            return df
        if kind == "minMaxScale":
            position = self._bound_frame_position(df, params["column"], kind)
            column = bound_column_name(params["column"], kind)
            target = params.get("newColumn")
            result = _pandas_min_max_scale(_pandas_dictionary_values(df.iloc[:, position]))
            if target is None or target == column:
                df.isetitem(position, result)
                return df
            return _pandas_concat_columns([df, result.rename(target)])
        if kind in {"roundNumber", "floorNumber", "ceilNumber"}:
            target = params.get("newColumn")
            references = selected_bound_columns(params, kind) if kind == "roundNumber" else [params["column"]]
            for reference in references:
                position = self._bound_frame_position(df, reference, kind)
                column = bound_column_name(reference, kind)
                series = _pandas_dictionary_values(df.iloc[:, position])
                if kind == "roundNumber":
                    result = _pandas_round(series, int(params.get("decimals", 0)))
                else:
                    result = _pandas_floor_ceil(series, kind == "ceilNumber")
                if target is None or target == column:
                    df.isetitem(position, result)
                else:
                    return _pandas_concat_columns([df, result.rename(target)])
            return df
        if kind == "binColumn":
            position = self._bound_frame_position(df, params["column"], kind)
            values = _pandas_dictionary_values(df.iloc[:, position]).tolist()
            exact = _pandas_semantic_type(df.iloc[:, position]) in {"integer", "decimal"}
            try:
                bins = _bin_column_values(values, str(params["method"]), params, exact)
            except ValueError as error:
                raise EngineError(str(error)) from error
            target = str(params["newColumn"])
            if target in {str(name) for name in df.columns}:
                raise EngineError("Bin values output collides with an existing column.")
            result = pd.Series(bins, index=df.index, name=target, dtype="Int64")
            return _pandas_concat_columns([df, result])
        if kind == "formatDatetime":
            position = self._bound_frame_position(df, params["column"], kind)
            column = bound_column_name(params["column"], kind)
            target = params.get("newColumn")
            result = _pandas_each_distinct(
                _pandas_dictionary_values(df.iloc[:, position]),
                lambda values: _open_wrangler_datetime_result(values, "format", params["format"]),
            )
            if target is None or target == column:
                df.isetitem(position, result)
                return df
            return _pandas_concat_columns([df, result.rename(target)])
        if kind in {
            "extractDatetimePart",
            "truncateDatetime",
            "dateDiff",
            "dateAdd",
            "convertTimezone",
        }:
            try:
                if kind == "dateDiff":
                    start_position = self._bound_frame_position(df, params["startColumn"], kind)
                    end_position = self._bound_frame_position(df, params["endColumn"], kind)
                    result = _pandas_date_diff(df.iloc[:, start_position], df.iloc[:, end_position], params["unit"])
                    target = str(params["newColumn"])
                    return _pandas_concat_columns([df, result.rename(target)])
                position = self._bound_frame_position(df, params["column"], kind)
                column = bound_column_name(params["column"], kind)
                series = df.iloc[:, position]
                if kind == "extractDatetimePart":
                    result = _pandas_extract_datetime_part(series, params["part"])
                elif kind == "truncateDatetime":
                    result = _pandas_truncate_datetime(series, params["part"])
                elif kind == "dateAdd":
                    result = _pandas_date_add(series, int(params["amount"]), params["unit"])
                else:
                    result = _pandas_convert_timezone(series, params["timezone"])
            except ValueError as error:
                raise EngineError(str(error)) from error
            target = params.get("newColumn")
            if target is None or target == column:
                df.isetitem(position, result)
                return df
            return _pandas_concat_columns([df, result.rename(target)])
        if kind == "groupBy":
            key_positions = [self._bound_frame_position(df, reference, kind) for reference in params["keys"]]
            aggregations = [
                (
                    self._bound_frame_position(df, aggregation["column"], kind),
                    aggregation["operation"],
                    aggregation["alias"],
                )
                for aggregation in params["aggregations"]
            ]
            return _pandas_group_by_positions(df, key_positions, aggregations)
        if kind == "byExample":
            result = _pandas_by_example_expression(
                df,
                params["program"],
                lambda reference: self._bound_frame_position(df, reference, kind),
            )
            return _pandas_append_result(df, result, params["newColumn"])
        if kind == "customCode":
            # Pandas' documented deep copy still shares Python objects stored in
            # object-dtype cells. Give arbitrary custom code a recursively
            # isolated visible frame so in-place list/dict mutations cannot alter
            # the immutable source, committed plan, or rollback snapshot.
            custom_frame = _isolated_object_frame(self._visible_frame(self.normalize(frame)))
            with capture_custom_code_output() as output:
                try:
                    result = execute_custom_code(str(params["code"]), custom_frame, {"pd": pd})
                except Exception as error:
                    raise EngineError(custom_code_error_message("Pandas", error, output)) from error
                if not self.detect(result):
                    raise EngineError(
                        append_custom_code_output(
                            "Custom Pandas code must assign a Pandas DataFrame or Series to result.", output
                        )
                    )
                return self.normalize(result)
        raise EngineError(f"Pandas does not implement transformation: {kind}")

    def validate_transform_preflight(
        self,
        frame: Any,
        step: Mapping[str, Any],
        input_shape: SessionDataShape,
    ) -> None:
        if step.get("kind") == "pivotWider":
            df = self.normalize(frame)
            params = step["params"]
            names_position = self._bound_frame_position(df, params["namesFrom"], "pivotWider")
            values_position = self._bound_frame_position(df, params["valuesFrom"], "pivotWider")
            _pandas_validate_pivot_wider(df, names_position, values_position, params["outputs"])
            if _pandas_semantic_type(df.iloc[:, names_position]) != "string":
                raise EngineError("Pivot-wider namesFrom must be a Pandas text or categorical column.")
            return
        if step.get("kind") != "pivotLonger":
            return
        import pandas as pd

        df = self.normalize(frame)
        params = step["params"]
        positions = [self._bound_frame_position(df, column, "pivotLonger") for column in params["columns"]]
        _pandas_require_pivot_output_names(df, [params["labelColumn"], params["valueColumn"]])
        first_dtype = df.dtypes.iloc[positions[0]]
        if any(not pd.api.types.is_dtype_equal(first_dtype, df.dtypes.iloc[position]) for position in positions[1:]):
            raise EngineError("Pivot-longer columns must have one exactly compatible Pandas dtype.")

    def _row_id_column(self, frame: Any) -> Any | None:
        return next((column for column in frame.columns if is_internal_row_id_label(column)), None)

    def _row_id_position(self, frame: Any) -> int | None:
        return next(
            (position for position, column in enumerate(frame.columns) if is_internal_row_id_label(column)),
            None,
        )

    @staticmethod
    def _row_id_token(column: Any) -> str:
        label = column[0] if isinstance(column, tuple) and column else column
        if not isinstance(label, str) or not label.startswith(INTERNAL_ROW_ID_PREFIX):
            raise EngineError("The Pandas frame has an invalid private row identity column.")
        token = label[len(INTERNAL_ROW_ID_PREFIX) :]
        if not token:
            raise EngineError("The Pandas frame has an invalid private row identity column.")
        return token

    @staticmethod
    def _page_row_identity(value: Any) -> int:
        if not isinstance(value, Integral) or isinstance(value, bool) or int(value) < 0 or int(value) > _INT64_MAX:
            raise EngineError("The Pandas frame has an invalid private row identity value.")
        return int(value)

    def _visible_positions(self, frame: Any) -> list[int]:
        return [position for position, column in enumerate(frame.columns) if not is_internal_row_id_label(column)]

    def _visible_columns(self, frame: Any) -> list[Any]:
        return [frame.columns[position] for position in self._visible_positions(frame)]

    def _visible_frame(self, frame: Any) -> Any:
        row_id = self._row_id_column(frame)
        return frame.drop(columns=[row_id]) if row_id is not None else frame

    def _bound_frame_position(
        self, frame: Any, reference: Any, operation: str, *, visible_positions: list[int] | None = None
    ) -> int:
        visible_position = bound_column_position(reference, operation)
        visible_positions = self._visible_positions(frame) if visible_positions is None else visible_positions
        if visible_position >= len(visible_positions):
            raise EngineError(f"{operation} references a column outside its input schema.")
        frame_position = visible_positions[visible_position]
        expected_name = bound_column_name(reference, operation)
        if str(frame.columns[frame_position]) != expected_name:
            raise EngineError(f"{operation} column binding no longer matches its input schema.")
        return frame_position

    def _bound_or_all_visible_positions(
        self,
        frame: Any,
        references: Any,
        operation: str,
    ) -> list[int]:
        if not references:
            return self._visible_positions(frame)
        if not isinstance(references, list):
            raise EngineError(f"{operation} requires an array of bound column references.")
        visible_positions = self._visible_positions(frame)
        return [
            self._bound_frame_position(frame, reference, operation, visible_positions=visible_positions)
            for reference in references
        ]

    def _apply_bound_sort_rules(self, frame: Any, rules: Any, operation: str) -> Any:
        import numpy as np

        if not isinstance(rules, list) or not rules:
            raise EngineError(f"{operation} requires bound sort rules.")
        order = None
        for rule in reversed(rules):
            if not isinstance(rule, Mapping):
                raise EngineError(f"{operation} requires bound sort rules.")
            position = self._bound_frame_position(frame, rule.get("column"), operation)
            # Each stable sort reorders the rows the later rules already ordered, so only the keys move until the end.
            step = _pandas_key_order(
                frame, position, rule.get("direction", "asc") == "asc", rule.get("nulls", "last"), order
            )
            order = step if order is None else order[step]
        result = _pandas_take_rows(frame, order)
        # Sorting only moves values, so each object column keeps its type and whether it has missing values.
        for position, (before, after) in enumerate(zip(frame.dtypes, result.dtypes, strict=True)):
            if before == after == np.dtype(object):
                self._carry_object_column_facts(frame.iloc[:, position], result.iloc[:, position])
        return result

    def _apply_bound_filter_model(self, frame: Any, model: Any) -> Any:
        import numpy as np

        if not isinstance(model, Mapping):
            raise EngineError("filterRows requires a bound filter model.")
        column_masks = []
        for column_filter in model.get("filters", []):
            if not isinstance(column_filter, Mapping):
                raise EngineError("filterRows requires bound column filters.")
            position = self._bound_frame_position(frame, column_filter.get("column"), "filterRows")
            series = frame.iloc[:, position]
            column_type = _pandas_semantic_type(series)
            if column_filter.get("type") != column_type:
                raise EngineError(
                    f"Pandas filterRows declares {column_filter.get('type')!r}, "
                    f"but the bound column is {column_type!r}."
                )
            mask = _pandas_live_column_filter_mask(series, column_filter, column_type)
            if mask is not None:
                column_masks.append(mask)

        filtered = frame
        if column_masks:
            mask = column_masks[0]
            for column_mask in column_masks[1:]:
                mask = mask | column_mask if model.get("logic") == "or" else mask & column_mask
            filtered = _pandas_take_rows(frame, np.flatnonzero(mask.fillna(False).to_numpy(dtype=bool)))
        sort = model.get("sort", [])
        return self._apply_bound_sort_rules(filtered, sort, "filterRows") if sort else filtered

    def _resolve_visible_position(self, frame: Any, requested: Any, purpose: str = "view") -> int | None:
        requested_name = str(requested)
        matches = [
            position for position in self._visible_positions(frame) if str(frame.columns[position]) == requested_name
        ]
        if len(matches) > 1:
            raise AmbiguousViewColumnError(
                f"Pandas view {purpose} column {requested_name!r} is ambiguous because "
                f"{len(matches)} dataframe columns share that displayed name. "
                "Rename one column before filtering, sorting, or loading values."
            )
        return matches[0] if matches else None

    def transform_warnings(self, step: Mapping[str, Any]) -> list[str]:
        if str(step.get("kind")) != "joinTables":
            return []
        return list(vars(self).get("_last_transform_warnings", []))

    def compile_plan(self, steps: Iterable[Mapping[str, Any]], *, function_name: str = "clean_data") -> str:
        from ._pandas_generated_code import compile_pandas_plan

        return compile_pandas_plan(steps, function_name=function_name)

    def compile_runnable_script(
        self,
        steps: Iterable[Mapping[str, Any]],
        *,
        source: Mapping[str, Any],
        row_axis_policy: str | None = None,
        result_schema: Sequence[Mapping[str, Any]] | None = None,
    ) -> str:
        from ..append_file import validate_runnable_append_steps
        from ..join_tables import validate_runnable_join_steps
        from ..runnable_script import validate_runnable_script_source
        from ._pandas_runnable_script import compile_pandas_runnable_script

        validate_runnable_script_source(source)
        plan = list(steps)
        validate_runnable_append_steps(plan)
        validate_runnable_join_steps(plan)
        clean_code = self.compile_plan(plan)
        return compile_pandas_runnable_script(
            clean_code,
            source=source,
            row_axis_policy=row_axis_policy,
            result_schema=result_schema,
        )


def _pandas_text_summary(series: Any, value_counts: Any) -> tuple[dict[str, int | float], int | None]:
    """Return exact display-text metrics and, for text columns, how many values are present."""

    import numpy as np
    import pandas as pd

    inferred = pd.api.types.infer_dtype(series, skipna=True) if pd.api.types.is_object_dtype(series.dtype) else None
    categorical_strings = (
        isinstance(series.dtype, pd.CategoricalDtype)
        and series.cat.categories.dtype.kind not in {"M", "m"}
        and all(isinstance(value, str) for value in series.cat.categories)
    )
    if isinstance(series.dtype, pd.StringDtype) or categorical_strings or inferred in {"string", "unicode", "empty"}:
        # Equal strings have equal lengths, so each distinct value is measured once and weighted by its count.
        counts = value_counts.to_numpy(dtype=np.int64)
        counted = counts > 0
        counts = counts[counted]
        if not counts.size:
            return {"emptyCount": 0}, 0
        lengths = np.asarray(value_counts.index[counted].str.len(), dtype=np.int64)
        present = int(counts.sum())
        return {
            "emptyCount": int(counts[lengths == 0].sum()),
            "minLength": int(lengths.min()),
            "maxLength": int(lengths.max()),
            "meanLength": int(lengths @ counts) / present,
        }, present

    # Mixed object and non-string categorical columns are exposed as strings by
    # the public schema. Use the same normalized display representation as grid
    # cells so numbers, bytes, containers, booleans, and other Python scalars
    # are measured exactly as users see them.
    empty_count = 0
    minimum_length: int | None = None
    maximum_length: int | None = None
    total_length = 0
    value_count = 0
    if isinstance(series.dtype, pd.CategoricalDtype):
        category_counts = series.cat.codes.value_counts(sort=False)
        if series.cat.categories.dtype.kind in {"M", "m"}:
            category_counts = category_counts[category_counts.index >= 0]
            values = pd.Categorical.from_codes(category_counts.index, dtype=series.dtype)
            temporal = _pandas_arrow_temporal_array(values, categorical=True)
            cells_and_counts = (
                (_pandas_temporal_cell(value, temporal[position] if temporal is not None else None), int(count))
                for position, (value, count) in enumerate(
                    zip(_pandas_temporal_output_values(values, temporal), category_counts.array, strict=True)
                )
            )
        else:
            cells_and_counts = (
                (normalize_cell(series.cat.categories[int(code)]), int(count))
                for code, count in category_counts.items()
                if int(code) >= 0
            )
    else:
        cells_and_counts = (
            (normalize_cell(value), 1) for value in series.array if not _pandas_is_missing_scalar(value)
        )
    for cell, count in cells_and_counts:
        length = len(str(cell["display"]))
        empty_count += count if length == 0 else 0
        minimum_length = length if minimum_length is None or length < minimum_length else minimum_length
        maximum_length = length if maximum_length is None or length > maximum_length else maximum_length
        total_length += length * count
        value_count += count
    if value_count == 0 or minimum_length is None or maximum_length is None:
        return {"emptyCount": 0}, None
    return {
        "emptyCount": empty_count,
        "minLength": minimum_length,
        "maxLength": maximum_length,
        "meanLength": float(total_length / value_count),
    }, None


def _pandas_has_missing(series: Any) -> bool:
    import numpy as np

    dtype = series.dtype
    if isinstance(dtype, np.dtype) and dtype.kind in {"i", "u", "b"}:
        return False
    if _pandas_dictionary_value_type(series) is None:
        return bool(series.isna().any())
    import pyarrow.compute as pc

    for chunk in series.array.__arrow_array__().chunks:
        if chunk.null_count > 0:
            return True
        # Unused null dictionary entries do not make any row missing.
        if (
            len(chunk) > 0
            and chunk.dictionary.null_count > 0
            and bool(pc.call_function("any", [pc.take(chunk.dictionary.is_null(), chunk.indices)]).as_py())
        ):
            return True
    return False


def _pandas_is_duration_series(series: Any) -> bool:
    import numpy as np
    import pandas as pd

    dtype = series.dtype
    if isinstance(dtype, pd.ArrowDtype):
        import pyarrow as pa

        return bool(pa.types.is_duration(dtype.pyarrow_dtype))
    if pd.api.types.is_timedelta64_dtype(dtype):
        return True
    if isinstance(dtype, np.dtype) and dtype.kind == "O":
        inferred = pd.api.types.infer_dtype(series, skipna=True)
        if inferred in {"timedelta", "timedelta64"}:
            return True
        non_null = [value for value in series.tolist() if not pd.isna(value)]
        return bool(non_null) and all(isinstance(value, (timedelta, np.timedelta64)) for value in non_null)
    return False


def _pandas_duration_to_string(series: Any) -> Any:
    import pandas as pd

    def convert(values: Any) -> Any:
        formatted: list[str | None] = []
        for item in values.tolist():
            if pd.isna(item):
                formatted.append(None)
                continue
            ticks = _duration_ticks(item)
            formatted.append(duration_display(*ticks) if ticks is not None else str(item))
        return pd.Series(formatted, index=values.index, name=values.name, dtype="string")

    return _pandas_each_distinct(_pandas_scalar_values(series), convert)


def _pandas_factorizes_exactly(values: Any) -> bool:
    """Whether equal ``values`` are identical, so factorizing them groups rows exactly.

    Text, integer and timestamp dtypes, and object columns holding only text, qualify. Floats, where ``-0.0`` equals
    ``0.0``, and other objects, where ``1`` equals ``True``, don't.
    """
    import numpy as np
    import pandas as pd

    dtype = values.dtype
    if isinstance(dtype, pd.ArrowDtype):
        import pyarrow as pa

        arrow_type = dtype.pyarrow_dtype
        return any(
            check(arrow_type)
            for check in (pa.types.is_string, pa.types.is_large_string, pa.types.is_integer, pa.types.is_timestamp)
        )
    return (
        isinstance(dtype, pd.StringDtype | pd.DatetimeTZDtype)
        or pd.api.types.is_integer_dtype(dtype)
        or (
            isinstance(dtype, np.dtype)
            and (dtype.kind == "M" or (dtype.kind == "O" and pd.api.types.infer_dtype(values, skipna=True) == "string"))
        )
    )


def _pandas_each_distinct(values: Any, transform: Callable[[Any], Any]) -> Any:
    """Apply an elementwise ``transform`` once per distinct value when ``values`` factorize exactly.

    Factorizing keeps each kind of missing value, so every row takes its own value's result. Other dtypes and mostly
    distinct columns transform every row.
    """
    import pandas as pd

    if _pandas_factorizes_exactly(values):
        codes, uniques = values.array.factorize(use_na_sentinel=False)
        if 2 * len(uniques) <= len(values):
            result = transform(pd.Series(uniques, name=values.name)).take(codes)
            result.index = values.index
            return result
    return transform(values)


def _pandas_page_nan_is_missing(values: Any, column: Any) -> bool:
    """Object NaN is a value only in columns Pandas infers as floating; a page with other values decides alone."""
    import numpy as np
    import pandas as pd

    if not (isinstance(values.dtype, np.dtype) and values.dtype.kind == "O"):
        return False
    try:
        if not values.isna().any():
            return False
    except ArithmeticError:
        # Pandas compares a signaling Decimal NaN with itself; Decimal NaN is never a float value.
        return True
    numeric = {"floating", "mixed-integer-float"}
    if pd.api.types.infer_dtype(values, skipna=True) not in {*numeric, "integer", "empty"}:
        return True
    return pd.api.types.infer_dtype(column, skipna=True) not in numeric


def _pandas_find_mask(series: Any, query: FindQuery) -> Any:
    """Mark the rows whose grid cell text matches ``query``, spelling each distinct value once."""
    import numpy as np
    import pandas as pd

    column_type = _pandas_semantic_type(series)
    if not query.could_match(column_type):
        return None
    values = _pandas_scalar_values(series)
    dtype = values.dtype
    # Object columns can mix Python types, so only native storage and text objects have uniform spelling.
    objects = isinstance(dtype, np.dtype) and dtype.kind == "O"
    text = objects and pd.api.types.infer_dtype(values, skipna=True) == "string"
    native = (not objects and not isinstance(dtype, pd.CategoricalDtype)) or text
    if (
        query.whole_cell
        and native
        and (column_type == "integer" or (column_type == "float" and _pandas_narrow_float_type(dtype) is None))
    ):
        return _pandas_whole_number_mask(values, query.whole_cell_number(column_type))
    try:
        if objects and not text:
            # Equal objects of different types, such as 1, 1.0 and True, are spelled differently.
            keys = pd.Series([(type(value), value) for value in values.array], dtype=object)
            codes = pd.factorize(keys)[0]
            uniques = values.array.take(np.unique(codes, return_index=True)[1])
        else:
            codes, uniques = pd.factorize(values, use_na_sentinel=True)
    except (TypeError, ValueError, ArithmeticError):
        # Unhashable or incomparable objects are spelled row by row.
        codes, uniques = np.arange(len(values)), values.array
    if native and column_type == "float" and _pandas_narrow_float_type(dtype) is None:
        numbers = np.asarray(uniques, dtype=float)
        # NumPy spells binary64 with the same shortest, lowercase digits as the cell's Python repr.
        labels = numbers.astype(str)
        infinity = "Infinity" if query.match_case else "infinity"
        labels[np.isposinf(numbers)] = infinity
        labels[np.isneginf(numbers)] = "-" + infinity
        matched = _pandas_ascii_label_matches(labels, query, folded=True) & ~np.isnan(numbers)
    elif native and column_type in {"integer", "boolean"}:
        labels = np.asarray(uniques).astype(str)
        matched = _pandas_ascii_label_matches(labels, query, folded=column_type == "integer")
    else:
        labels = (
            list(uniques)
            if native and column_type == "string"
            else _pandas_cell_displays(pd.Series(uniques, copy=False))
        )
        matched = np.asarray(query.label_matches(labels, datetime=column_type == "datetime"), dtype=bool)
    # A missing value's code, -1, selects the appended False.
    mask = np.append(matched, False)[codes]
    if native and column_type == "float" and (np.asarray(uniques, dtype=float) == 0).any():
        # Factorizing merges signed zeros, which the grid spells as 0.0 and -0.0.
        row_numbers = np.asarray(values.to_numpy(dtype=float, na_value=np.nan))
        zeros = row_numbers == 0
        positive, negative = query.label_matches(["0.0", "-0.0"])
        mask[zeros] = np.where(np.signbit(row_numbers[zeros]), negative, positive)
    return mask


def _pandas_whole_number_mask(values: Any, number: int | float | None) -> Any:
    """Mark the rows of a native integer or binary64 column equal to ``number``, keeping -0.0 apart from 0.0."""
    import numpy as np

    dtype = values.dtype
    storage = np.dtype(getattr(dtype, "numpy_dtype", getattr(dtype, "subtype", dtype)))
    if number is None or (storage.kind in "iu" and not np.iinfo(storage).min <= number <= np.iinfo(storage).max):
        return None
    # Arrow compares Python integers as int64, so the number takes the column's own storage type.
    mask = (values == storage.type(number)).to_numpy(dtype=bool, na_value=False)
    if storage.kind == "f" and number == 0:
        mask = mask & (np.signbit(values.to_numpy(dtype=float, na_value=np.nan)) == np.signbit(number))
    return mask


def _pandas_ascii_label_matches(labels: Any, query: FindQuery, *, folded: bool = False) -> Any:
    """Vectorized matching of ASCII labels, where NumPy's lowercase is the same ASCII folding.

    ``folded`` labels already contain no uppercase letters when the query ignores case.
    """
    import numpy as np

    text = labels if query.match_case or folded else np.strings.lower(labels)
    needle = query.needle()
    return np.asarray(text == needle if query.whole_cell else np.strings.find(text, needle) >= 0, dtype=bool)


def _pandas_duplicate_row_count(frame: Any) -> int:
    """Count the rows ``DataFrame.duplicated`` marks, stopping once the leading columns tell every row apart."""
    import numpy as np
    import pandas as pd

    rows = len(frame)
    if rows > 2**31:
        # Combined keys of two such columns could overflow int64.
        return int(frame.duplicated().sum())
    key = np.zeros(rows, dtype=np.int64)
    size = 1
    for position in range(frame.shape[1]):
        codes, uniques = pd.factorize(frame.iloc[:, position].values, size_hint=rows)
        codes = codes.astype(np.int64, copy=False)
        width = len(uniques)
        if (codes < 0).any():
            # Missing values form their own group, as they do in ``duplicated``.
            codes += 1
            width += 1
        if width == rows:
            return 0
        if size > np.iinfo(np.int64).max // width:
            compressed, uniques = pd.factorize(key, size_hint=rows)
            size = len(uniques)
            if size == rows:
                return 0
            key = compressed.astype(np.int64, copy=False)
        key *= width
        key += codes
        size *= width
    return rows - len(pd.unique(key))


def _pandas_cell_displays(values: Any) -> list[str | None]:
    """Grid cell text for each value, or None for a missing value, spelled as a page spells it."""
    temporal = _pandas_arrow_temporal_array(values, categorical=True)
    displays: list[str | None] = []
    for position, value in enumerate(_pandas_temporal_output_values(values, temporal, nan_is_missing=True)):
        cell = _pandas_temporal_cell(value, temporal[position] if temporal is not None else None)
        displays.append(None if cell["isNull"] or cell["isNaN"] else cell["display"])
    return displays


def _pandas_choice_label(value: Any, scalar: Any) -> str:
    """The text that ranks and searches a value choice: a duration's grid text, which every engine spells alike."""
    import numpy as np

    if isinstance(value, (timedelta, np.timedelta64)) or (
        scalar is not None and scalar.is_valid and type(value).__name__ == "NaTType"
    ):
        return str(_pandas_temporal_cell(value, scalar)["display"])
    return _pandas_temporal_text(value, scalar)


def _isolated_object_frame(frame: Any) -> Any:
    isolated = frame.copy(deep=True)
    memo: dict[int, Any] = {}
    for position, dtype in enumerate(isolated.dtypes):
        if str(dtype) != "object":
            continue
        try:
            values = [deepcopy(value, memo) for value in isolated.iloc[:, position].array]
        except Exception as error:
            column = isolated.columns[position]
            raise EngineError(f"Could not isolate Python objects in Pandas column {column!r}: {error}") from error
        isolated.isetitem(position, values)
    return isolated
