from __future__ import annotations

import codecs
import io
import os
import sys
import weakref
from base64 import b64encode
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext, suppress
from copy import deepcopy
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from decimal import MAX_EMAX, MIN_EMIN, Decimal, DecimalException, Inexact, Rounded, getcontext, localcontext
from functools import lru_cache
from math import isfinite, isnan
from numbers import Integral, Real
from pathlib import Path
from typing import Any, Literal, cast
from zoneinfo import ZoneInfo

from .._column_binding import _GROUP_KEY_TYPES
from ..custom_code_output import append_custom_code_output, capture_custom_code_output, custom_code_error_message
from ..custom_code_scope import (
    execute_custom_code,
)
from ..export_target import ExportWriterPath
from ..local_sources import ARROW_IPC_EXTENSIONS, LocalSourceError, validate_sqlite_table_name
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
from ..trusted_pickle_to_parquet import _source_fingerprint
from ._binning_helpers import bin_column_values as _bin_column_values
from ._pandas_append_helpers import _open_wrangler_append_rows as _pandas_append_rows
from ._pandas_arrow_formula_helpers import _open_wrangler_arrow_formula_repair as _pandas_arrow_formula_repair
from ._pandas_cast_helpers import _open_wrangler_cast_values as _pandas_cast_values
from ._pandas_datetime_helpers import _open_wrangler_convert_timezone as _pandas_convert_timezone
from ._pandas_datetime_helpers import _open_wrangler_date_add as _pandas_date_add
from ._pandas_datetime_helpers import _open_wrangler_date_diff as _pandas_date_diff
from ._pandas_datetime_helpers import _open_wrangler_extract_datetime_part as _pandas_extract_datetime_part
from ._pandas_datetime_helpers import _open_wrangler_truncate_datetime as _pandas_truncate_datetime
from ._pandas_directional_fill_helpers import _open_wrangler_fill_directional_gaps
from ._pandas_duration_helpers import _open_wrangler_duration_keys as _pandas_duration_keys
from ._pandas_duration_helpers import _open_wrangler_duration_operand as _pandas_duration_operand
from ._pandas_group_sum_helpers import _open_wrangler_native_int64_sum_is_safe as _pandas_native_int64_sum_is_safe
from ._pandas_join_helpers import _open_wrangler_join_rows as _pandas_join_rows
from ._pandas_linear_fill_helpers import _open_wrangler_fill_linear_gaps as _pandas_fill_linear_gaps
from ._pandas_linear_fill_helpers import (
    _open_wrangler_linear_interpolation_weight as _pandas_linear_interpolation_weight,
)
from ._pandas_lookup_helpers import _open_wrangler_lookup_columns as _pandas_lookup_columns
from ._pandas_lookup_helpers import _open_wrangler_read_lookup as _pandas_read_lookup
from ._pandas_min_max_helpers import _open_wrangler_min_max_scale as _pandas_min_max_scale
from ._pandas_object_type_helpers import _open_wrangler_object_semantic_type as _pandas_object_semantic_type
from ._pandas_pivot_helpers import _open_wrangler_pivot_wider_names_valid as _pandas_pivot_wider_names_valid
from ._pandas_pivot_helpers import _open_wrangler_pivot_wider_result as _pandas_pivot_wider_result
from ._pandas_replace_matches_helpers import _open_wrangler_replace_matches as _pandas_replace_matches
from ._pandas_window_helpers import _open_wrangler_window_function as _pandas_window_function
from .base import (
    _NUMPY_DURATION_SECONDS,
    DEFAULT_STRIP_CHARACTERS,
    INTERNAL_ROW_ID_PREFIX,
    NUMPY_FLOAT_PRECISION_MESSAGE,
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
    coerce_typed_view_value,
    counted_value,
    datetime_isoformat,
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
    is_internal_row_id_label,
    normalize_cell,
    normalize_export_options,
    normalize_page_projection,
    normalize_summary_projection,
    normalized_numeric_sum,
    numeric_histogram_bin_count,
    numeric_histogram_edges,
    numeric_visualization_from_bin_counts,
    require_datetime_fill_awareness,
    resolve_excel_sheet_selector,
    safe_float_midpoint,
    selected_bound_columns,
    typed_cell_selection_value,
    validate_numpy_float,
    validate_view_predicate_operator,
)
from .base import (
    is_null_scalar as _is_null_value,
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


@dataclass(frozen=True, slots=True)
class _PandasFilterCondition:
    method: str
    column_type: str | None
    values: tuple[Any, ...] = ()
    coerce_values: bool = True
    negated: bool = False
    excludes_missing: bool = False
    include_nulls: bool = False
    include_nan: bool = False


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


def _pandas_predicate_condition(predicate: Mapping[str, Any], column_type: str | None) -> _PandasFilterCondition:
    operator = validate_view_predicate_operator(column_type, predicate.get("operator"))
    missing = operator in {"isNull", "isNotNull", "isNaN", "isNotNaN"}
    values: tuple[Any, ...] = () if missing else (predicate.get("value"),)
    if operator == "between":
        values += (predicate.get("secondValue"),)
    method = {
        "equals": "eq",
        "notEquals": "ne",
        "startsWith": "startswith",
        "endsWith": "endswith",
        "gte": "ge",
        "lte": "le",
    }.get(operator, operator)
    if missing:
        method = "null" if operator.endswith("Null") else "nan"
    return _PandasFilterCondition(
        method,
        column_type,
        values,
        coerce_values=not missing and method not in {"contains", "startswith", "endswith"},
        negated=operator in {"isNotNull", "isNotNaN"},
        excludes_missing=not missing,
    )


def _pandas_integer_filter(series: Any, method: str, values: Sequence[Any]) -> Any:
    import numpy as np
    import pandas as pd

    if method == "between":
        return _pandas_integer_filter(series, "ge", values[:1]) & _pandas_integer_filter(series, "le", values[1:])
    if not pd.api.types.is_integer_dtype(series.dtype):
        return _pandas_numeric_filter(series, method, values)
    dtype = getattr(series.dtype, "numpy_dtype", getattr(series.dtype, "subtype", series.dtype))
    bounds = np.iinfo(dtype)
    low, high = int(bounds.min), int(bounds.max)
    sparse = isinstance(series.dtype, pd.SparseDtype)
    if sparse:
        fill = series.dtype.fill_value
        if not (pd.isna(fill) or isinstance(fill, (int, np.integer)) and low <= int(fill) <= high):
            # Older supported Pandas permits logical fills outside the stored integer dtype.
            logical = pd.Series(series.to_numpy(dtype=object), index=series.index, name=series.name)
            return logical.isin(list(values)) if method == "isin" else getattr(logical, method)(values[0])
    if method == "isin":
        candidates = np.asarray([value for value in values if low <= value <= high], dtype=dtype)
        comparable = series.fillna(0).sparse.to_dense() if sparse else series
        result = comparable.isin(candidates)
        return result & series.notna() if sparse else result
    value = values[0]
    if value < low or value > high:
        below = value < low
        result = {"eq": False, "ne": True, "gt": below, "ge": below, "lt": not below, "le": not below}[method]
        return pd.Series(result, index=series.index, name=series.name, dtype=bool)
    return getattr(series, method)(np.dtype(dtype).type(value))


def _pandas_exact_temporal_members(series: Any, values: Any) -> Any:
    from datetime import datetime, timezone

    import pandas as pd

    if not isinstance(series.array, (pd.arrays.DatetimeArray, pd.arrays.TimedeltaArray)):
        return values
    scale = {"s": 1, "ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[series.dt.unit]
    selected = []
    for value in values:
        delta = (
            value - datetime(1970, 1, 1, tzinfo=timezone.utc if value.tzinfo else None)
            if isinstance(value, datetime)
            else value
        )
        micros = (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds
        ticks, remainder = divmod(micros * scale, 1_000_000)
        if not remainder and -(2**63) < ticks < 2**63:
            selected.append(value)
    return selected


def _pandas_numeric_filter(series: Any, method: str, values: Sequence[Any], duration_keys: Any = None) -> Any:
    import operator

    import numpy as np
    import pandas as pd

    if method == "isin":
        values = _pandas_exact_temporal_members(series, values)

    if duration_keys is not None and duration_keys is not series:
        operands = [_pandas_duration_operand(value) for value in values]
        if method == "between":
            return duration_keys.ge(operands[0]) & duration_keys.le(operands[1])
        return duration_keys.isin(operands) if method == "isin" else getattr(duration_keys, method)(operands[0])

    if method == "isin" and isinstance(series.dtype, (pd.CategoricalDtype, pd.SparseDtype)):
        sparse = isinstance(series.dtype, pd.SparseDtype)
        dtype = cast(pd.SparseDtype, series.dtype).subtype if sparse else series.cat.categories.dtype
        if sparse and not values:
            return series.isin([])
        arrow_duration = False
        if isinstance(dtype, pd.ArrowDtype):
            import pyarrow as pa

            arrow_duration = pa.types.is_duration(dtype.pyarrow_dtype)
        if (isinstance(dtype, np.dtype) and dtype.kind == "m" or arrow_duration) and all(
            value.__class__ is timedelta for value in values
        ):
            # Keep native lookup in the source unit rather than narrowing the source to the operand unit.
            unit, multiplier = (
                (dtype.pyarrow_dtype.unit, 1) if isinstance(dtype, pd.ArrowDtype) else np.datetime_data(dtype)
            )
            if multiplier == 0 and values:
                raise ValueError("Cannot select categorical durations with a zero unit multiplier.")
            if sparse and unit not in {"s", "ms", "us", "ns"}:
                if multiplier == 1 and unit in {"W", "D", "h", "m"}:
                    return series.isin(list(values))
                raise ValueError("This Sparse duration unit is unsupported for value membership.")
            scale = {"s": 1, "ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[unit]
            denominator = 1_000_000 * multiplier
            bounds = [
                divmod(((value.days * 86_400 + value.seconds) * 1_000_000 + value.microseconds) * scale, denominator)
                for value in values
            ]
            # Arrow keeps the minimum int64 tick as a value; NumPy reserves it for NaT.
            minimum = -(2**63) if isinstance(dtype, pd.ArrowDtype) else -(2**63) + 1
            ticks = [floor for floor, remainder in bounds if not remainder and minimum <= floor < 2**63]
            if isinstance(dtype, pd.ArrowDtype):
                import pyarrow as pa

                operands = pd.array(pa.array(ticks, type=dtype.pyarrow_dtype), dtype=dtype)
            else:
                operands = np.asarray(ticks, dtype=dtype)
            return series.isin(operands)

    if isinstance(series.dtype, pd.ArrowDtype):
        import pyarrow as pa

        dtype = series.dtype.pyarrow_dtype
        if pa.types.is_duration(dtype):
            # Compare native ticks; converting the source to a finer unit can overflow.
            storage = series.astype(pd.ArrowDtype(pa.int64()))
            scale = {"s": 1, "ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[dtype.unit]
            bounds = [
                divmod(((value.days * 86_400 + value.seconds) * 1_000_000 + value.microseconds) * scale, 1_000_000)
                for value in values
            ]
            if method == "isin":
                return _pandas_integer_filter(storage, "isin", [floor for floor, remainder in bounds if remainder == 0])
            floor, remainder = bounds[0]
            ceiling = floor + (remainder != 0)
            if method == "between":
                return _pandas_integer_filter(storage, "ge", [ceiling]) & _pandas_integer_filter(
                    storage, "le", [bounds[1][0]]
                )
            if method in {"eq", "ne"}:
                if remainder:
                    return pd.Series(method == "ne", index=series.index, name=series.name, dtype=bool)
                return _pandas_integer_filter(storage, method, [floor])
            method, threshold = {
                "ge": ("ge", ceiling),
                "gt": ("ge", floor + 1),
                "le": ("le", floor),
                "lt": ("le", ceiling - 1),
            }[method]
            return _pandas_integer_filter(storage, method, [threshold])

    if method == "between":
        return _pandas_numeric_filter(series, "ge", values[:1]) & _pandas_numeric_filter(series, "le", values[1:])
    integers = {value for value in values if value.__class__ is int}
    if not pd.api.types.is_object_dtype(series.dtype) or not integers:
        return series.isin(list(values)) if method == "isin" else getattr(series, method)(values[0])

    def matches(item: Any) -> bool:
        if _is_null_value(item) or isinstance(item, Decimal) and item.is_nan():
            return False
        denominator = 1
        if isinstance(item, np.floating):
            try:
                item, denominator = item.as_integer_ratio()
            except (OverflowError, ValueError):
                item = float(item)
        if method == "isin":
            return denominator == 1 and item in integers
        return getattr(operator, method)(item, values[0] * denominator)

    # NumPy scalar comparisons (including isin hash collisions) can round a
    # Python integer operand. Compare their exact ratios without changing data.
    if method == "isin":
        native = series.isin(list(integers))
        mask = [
            matches(item) if isinstance(item, np.floating) else keep
            for item, keep in zip(series.array, native.array, strict=True)
        ]
    else:
        mask = [matches(item) for item in series.array]
    result = pd.Series(mask, index=series.index, name=series.name, dtype=bool)
    if method == "isin":
        result = result | series.isin([value for value in values if value.__class__ is not int])
    return result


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


def _pandas_take_rows(frame: Any, positions: Any) -> Any:
    import pandas as pd

    frame = _pandas_prepare_dictionary_rows(frame)
    # These are positions, not a fill-aware reindexing operation.
    sparse = {
        position: frame.iloc[:, position].array
        for position, dtype in enumerate(frame.dtypes)
        if isinstance(dtype, pd.SparseDtype) and (pd.api.types.is_integer_dtype(dtype) or dtype.subtype.kind == "m")
    }
    if not sparse:
        if _pandas_parallel_take(frame, positions):
            return _pandas_take_columns_in_parallel(frame, positions)
        return frame.iloc[positions]
    remaining = [position for position in range(frame.shape[1]) if position not in sparse]
    result = frame.iloc[:, remaining].iloc[positions].copy(deep=False)
    for position, array in sparse.items():
        result.insert(position, frame.columns[position], array.take(positions, allow_fill=False), allow_duplicates=True)
    result.columns = frame.columns
    return result


def _pandas_parallel_take(frame: Any, positions: Any) -> bool:
    import numpy as np
    import pandas as pd

    if (
        type(frame) is not pd.DataFrame
        or frame.shape[1] < 2
        or len(positions) * frame.shape[1] < _PANDAS_PARALLEL_TAKE_CELLS
    ):
        return False
    positions = np.asarray(positions)
    # Rows taken in their existing order read memory in sequence, and one block copy is faster than a thread per column.
    return not bool((positions[1:] >= positions[:-1]).all())


def _pandas_take_columns_in_parallel(frame: Any, positions: Any) -> Any:
    """Take rows in another order one column per thread, matching ``frame.iloc[positions]``.

    Such a gather waits on memory rather than computation, and NumPy, Pandas and Arrow take without holding the GIL
    except for object columns.
    """
    import numpy as np
    import pandas as pd

    arrays = []
    for position in range(frame.shape[1]):
        series = frame.iloc[:, position]
        # Pandas 2 scans an object column for missing values when a Series wraps its NumPy array wrapper.
        arrays.append(series.to_numpy() if isinstance(series.dtype, np.dtype) else series.array)
    with ThreadPoolExecutor(min(len(arrays), os.cpu_count() or 1)) as pool:
        taken = list(pool.map(lambda array: array.take(positions), arrays))
    index = frame.index.take(positions)
    # Each column keeps its dtype explicitly, because the constructor would infer text from object arrays.
    result = pd.DataFrame(
        {
            position: pd.Series(values, index=index, dtype=dtype, copy=False)
            for position, (values, dtype) in enumerate(zip(taken, frame.dtypes, strict=True))
        },
        copy=False,
    )
    result.columns = frame.columns
    return result.__finalize__(frame)


def _pandas_copy_on_write() -> bool:
    import pandas as pd

    if int(pd.__version__.split(".", 1)[0]) >= 3:
        return True
    return pd.get_option("mode.copy_on_write") is True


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
_PANDAS_PARALLEL_TAKE_CELLS = 4 * 1_024 * 1_024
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


def _pandas_row_key(series: Any) -> Any:
    import numpy as np
    import pandas as pd

    series = _pandas_numeric_key(_pandas_scalar_values(series))
    if isinstance(series.dtype, pd.SparseDtype) and pd.api.types.is_integer_dtype(series.dtype):
        fill = series.dtype.fill_value
        bounds = np.iinfo(series.dtype.subtype)
        missing_fill = bool(pd.isna(fill))
        if missing_fill or isinstance(fill, (int, np.integer)) and int(bounds.min) <= int(fill) <= int(bounds.max):
            key = series.fillna(0).sparse.to_dense().reset_index(drop=True)
            if missing_fill:
                key = pd.Series(pd.arrays.IntegerArray(key.to_numpy(), series.isna().to_numpy(dtype=bool)))
        else:
            key = pd.Series(series.to_numpy(dtype=object))
    else:
        key = pd.Series(series.array, dtype=series.dtype, name=series.name, copy=False)
    if isinstance(key.dtype, pd.ArrowDtype):
        import pyarrow as pa

        dtype = key.dtype.pyarrow_dtype
        if (pa.types.is_integer(dtype) or pa.types.is_timestamp(dtype) or pa.types.is_duration(dtype)) and cast(
            "pd.arrays.ArrowExtensionArray", key.array
        ).__arrow_array__().null_count:
            # Nullable Arrow duplicate comparison can round exact keys through float64.
            # Time-of-day values keep their native path: boxing can lose nanoseconds.
            # Temporal boxing can turn a present INT64_MIN payload into missing.
            if pa.types.is_timestamp(dtype) or pa.types.is_duration(dtype):
                key = key.astype(pd.ArrowDtype(pa.int64()))
            key = key.astype(object)
    return key


def _pandas_is_numpy_numeric_key_scalar(value: Any) -> bool:
    import numpy as np

    return (
        isinstance(value, (np.integer, np.floating, np.bool_))
        and not isinstance(value, np.timedelta64)
        and type(value) is np.generic.dtype.__get__(value).type
    )


def _pandas_validate_query_values(series: Any) -> None:
    import numpy as np
    import pandas as pd

    dtype = series.dtype
    if isinstance(dtype, np.dtype) and dtype.kind == "f":
        info = np.finfo(dtype)
        if info.nmant <= 52 and info.maxexp <= 1024:
            return
        values = series.to_numpy(copy=False)
        # This conversion only tests representability; it never supplies query values.
        with np.errstate(over="ignore", under="ignore", invalid="ignore"):
            restored = values.astype(np.float64).astype(dtype)
        if np.any(np.isfinite(values) & (values != restored)):
            raise EngineError(NUMPY_FLOAT_PRECISION_MESSAGE)
    elif isinstance(dtype, pd.SparseDtype):
        _pandas_validate_query_values(pd.Series(series.array.sp_values, copy=False))
        if len(series.array.sp_values) < len(series):
            validate_numpy_float(dtype.fill_value)
    elif pd.api.types.is_object_dtype(dtype):
        for value in series.array:
            validate_numpy_float(value)


def _pandas_numeric_key_value(value: Any) -> Any:
    import numpy as np

    # Boxed NumPy comparisons can round a neighboring Python integer before comparing it.
    if not _pandas_is_numpy_numeric_key_scalar(value):
        return value
    if type(value) is np.longdouble:
        validate_numpy_float(value)
    if isinstance(value, np.integer):
        return int(value)
    if isinstance(value, np.floating):
        if value.dtype.itemsize <= 8:
            native = float(value)
            if isfinite(native):
                return native
        else:
            try:
                numerator, denominator = value.as_integer_ratio()
            except (ValueError, OverflowError):
                pass
            else:
                if denominator == 1:
                    return numerator
    return value


def _pandas_numeric_key(series: Any) -> Any:
    import pandas as pd

    if isinstance(series.dtype, pd.ArrowDtype):
        import pyarrow as pa

        dtype = series.dtype.pyarrow_dtype
        if (not pa.types.is_integer(dtype) and _pandas_arrow_contains_integer(dtype)) or (
            pa.types.is_struct(dtype) and _pandas_arrow_contains_ns_temporal(dtype, for_import=True)
        ):
            # Arrow lacks container count/duplicate kernels. Keep integer and
            # timestamp children exact in temporary comparison keys.
            _pandas_require_nested_timestamp_boxing(series)
            return pd.Series(
                series.array.__arrow_array__().to_pylist(), index=series.index, name=series.name, dtype=object
            )
    if not pd.api.types.is_object_dtype(series.dtype):
        _pandas_validate_query_values(series)
        return series
    values = series.to_numpy(copy=False)
    if type(series) is pd.Series and pd.api.types.infer_dtype(values, skipna=False) == "string":
        return series
    converted = None
    for position, value in enumerate(values):
        replacement = _pandas_numeric_key_value(value)
        if replacement is not value:
            if converted is None:
                converted = values.copy()
            converted[position] = replacement
    if converted is None:
        return series
    # These are comparison keys only; rows and grouped labels keep original scalars.
    return pd.Series(converted, index=series.index, name=series.name, dtype=object, copy=False)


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


def _pandas_sort_order(series: Any, ascending: bool, nulls: Literal["first", "last"]) -> Any:
    key = _pandas_row_key(series)
    return key.sort_values(ascending=ascending, na_position=nulls, kind="stable").index.to_numpy()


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


def _pandas_text_condition(series: Any, method: str, value: str) -> Any:
    import pandas as pd

    text = series.astype(str)
    if method == "contains":
        needle = value.translate(_ASCII_TO_LOWER)
        if isinstance(text.dtype, pd.StringDtype) and text.dtype.storage in {"pyarrow", "pyarrow_numpy"}:
            import pyarrow.compute as pc

            # ASCII lowering leaves every byte of a non-ASCII UTF-8 character unchanged.
            folded = pc.call_function("ascii_lower", [text.array.__arrow_array__()])
            matched = pc.call_function("match_substring", [folded], pc.MatchSubstringOptions(needle))
            matched = pc.fill_null(matched, False)
            return pd.Series(matched.to_numpy(), index=series.index, name=series.name)
        return text.str.translate(_ASCII_TO_LOWER).str.contains(needle, na=False, regex=False)
    return getattr(text.str, method)(value, na=False)


def _pandas_distinct_text_condition(series: Any, method: str, value: str) -> Any:
    import pandas as pd
    import pyarrow as pa
    import pyarrow.compute as pc

    dtype = series.dtype
    if isinstance(dtype, pd.StringDtype):
        arrow_text = dtype.storage in {"pyarrow", "pyarrow_numpy"}
    else:
        arrow_text = isinstance(dtype, pd.ArrowDtype) and (
            pa.types.is_string(dtype.pyarrow_dtype) or pa.types.is_large_string(dtype.pyarrow_dtype)
        )
    if not arrow_text:
        return _pandas_text_condition(series, method, value)
    array = series.array.__arrow_array__()
    encoded = (array.chunk(0) if array.num_chunks == 1 else array.combine_chunks()).dictionary_encode()
    count = len(encoded.dictionary)
    # Evaluate each distinct value once, plus one null so missing rows keep the row-wise result.
    candidates = pd.Series(
        pd.array(pa.concat_arrays([encoded.dictionary, pa.nulls(1, encoded.dictionary.type)]), dtype=dtype)
    )
    matched = _pandas_text_condition(candidates, method, value).to_numpy(dtype=bool)
    return pd.Series(matched[pc.fill_null(encoded.indices, count).to_numpy()], index=series.index)


def _pandas_live_filter_condition(series: Any, condition: _PandasFilterCondition, duration_keys: Any = None) -> Any:
    import pandas as pd

    method = condition.method
    values = (
        tuple(
            coerce_typed_view_value(
                value,
                condition.column_type,
                preserve_float_integers=condition.column_type == "float" and pd.api.types.is_object_dtype(series.dtype),
            )
            for value in condition.values
        )
        if condition.coerce_values
        else condition.values
    )
    if method == "isin":
        result = (
            _pandas_integer_filter(series, method, values)
            if condition.column_type == "integer"
            else _pandas_numeric_filter(series, method, values, duration_keys)
        )
        if condition.include_nulls:
            result = result | _null_mask(series)
        if condition.include_nan:
            result = result | _nan_mask(series)
    elif method == "null":
        result = _null_mask(series)
    elif method == "nan":
        result = _nan_mask(series)
    elif method in {"contains", "startswith", "endswith"}:
        result = _pandas_distinct_text_condition(series, method, str(values[0]))
    elif condition.column_type == "integer":
        result = _pandas_integer_filter(series, method, values)
    else:
        result = _pandas_numeric_filter(series, method, values, duration_keys)
    if condition.negated:
        result = ~result
    if condition.excludes_missing:
        result = result & ~_null_mask(series) & ~_nan_mask(series)
    return result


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


@lru_cache(maxsize=1)
def _pandas_row_axis_trusted_scalar_types() -> tuple[tuple[type[Any], ...], type[Any], type[Any]]:
    import numpy as np
    import pandas as pd

    cell_types = (
        date,
        datetime,
        timedelta,
        type(pd.NA),
        type(pd.NaT),
        pd.Timestamp,
        pd.Timedelta,
        np.bool_,
        np.int8,
        np.int16,
        np.int32,
        np.int64,
        np.uint8,
        np.uint16,
        np.uint32,
        np.uint64,
        np.float16,
        np.float32,
        np.float64,
        np.longdouble,
        np.datetime64,
        np.timedelta64,
    )
    return cell_types, np.str_, np.bytes_


@lru_cache(maxsize=1)
def _pandas_row_axis_trusted_timezone_types() -> tuple[type[Any], ...]:
    import pytz
    from dateutil.tz.tz import tzfile
    from dateutil.zoneinfo import tzfile as bundled_tzfile

    return (timezone, ZoneInfo, tzfile, bundled_tzfile, type(pytz.UTC))


def _pandas_row_axis_decimal_text(value: Decimal) -> str:
    return str(value)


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
        extension = Path(path).suffix.lower()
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
            parser_engine: Literal["python"] | None = (
                "python"
                if any(isinstance(value, str) and len(value.encode("utf-8")) > 1 for value in (delimiter, quote_char))
                else None
            )
            actual_encoding = "utf-8" if lossy_utf8 else requested_encoding
            encoding_errors: Literal["replace", "strict"] = "replace" if lossy_utf8 else "strict"
            try:
                return pd.read_csv(
                    path,
                    sep=delimiter,
                    encoding=actual_encoding,
                    encoding_errors=encoding_errors,
                    quotechar=quote_char,
                    header=0 if options.get("hasHeader", True) else None,
                    engine=parser_engine,
                )
            except pd.errors.EmptyDataError:
                return pd.DataFrame()
        if extension == ".parquet":
            return _pandas_read_parquet(path)
        if extension in {".jsonl", ".ndjson"}:
            return pd.read_json(path, lines=True)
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
                for name in ("mean", "median", "std"):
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
        if runnable_dataset_options(source) is not None:
            raise EngineError("Pandas runnable scripts do not support dataset folders; use Polars or DuckDB.")

        plan = list(steps)
        from ..append_file import validate_runnable_append_steps
        from ..join_tables import validate_runnable_join_steps

        validate_runnable_append_steps(plan)
        validate_runnable_join_steps(plan)
        clean_code = self.compile_plan(plan)
        format_name = runnable_source_format(source)
        source_options = runnable_source_options(source)
        csv_options = default_runnable_csv_options("pandas", source)
        preserve_index = row_axis_policy == "preserve"
        columns = list(result_schema or [])
        has_duration = any(str(column.get("type")) == "duration" for column in columns)
        needs_parquet_writer_helpers = any(
            str(column.get("type")) == "integer" and str(column.get("rawType")) == "object" for column in columns
        )
        format_labels = {
            "csv": "CSV",
            "tsv": "TSV",
            "parquet": "Parquet",
            "jsonl": "JSON Lines",
            "excel": "Excel",
            "arrow": "Arrow IPC",
        }
        imports = [
            "import argparse",
            "from pathlib import Path",
            "import pandas as pd",
        ]
        if has_duration or "np." in clean_code:
            imports.insert(1, "import numpy as np")
        if has_duration:
            imports.insert(1, "from datetime import timedelta")

        top_level: list[str] = []
        if format_name in {"csv", "tsv"}:
            suffix = f".{format_name}"
            delimiter = source_options.get("delimiter")
            if not isinstance(delimiter, str) or not delimiter:
                delimiter = "\t" if format_name == "tsv" else ","
            quote_char = source_options.get("quoteChar")
            if not isinstance(quote_char, str) or not quote_char:
                quote_char = '"'
            read_args: list[str] = []
            if delimiter != ",":
                read_args.append(f"sep={python_literal(delimiter)}")
            requested_encoding = str(source_options.get("encoding") or "utf-8")
            lossy = requested_encoding.lower() == "utf8-lossy"
            if lossy:
                read_args.extend(['encoding="utf-8"', 'encoding_errors="replace"'])
            elif requested_encoding.lower().replace("_", "-") not in {"utf-8", "utf8"}:
                read_args.append(f"encoding={python_literal(requested_encoding)}")
            if quote_char != '"':
                read_args.append(f"quotechar={python_literal(quote_char)}")
            if source_options.get("hasHeader") is False:
                read_args.append("header=None")
            if any(len(value.encode("utf-8")) > 1 for value in (delimiter, quote_char)):
                read_args.append('engine="python"')
            read_call = f"pd.read_csv(path{', ' + ', '.join(read_args) if read_args else ''})"
            top_level.append(
                f'''def read_input(path):
    """Read the {format_labels[format_name]} input with the options used by the Open Wrangler session."""
    if path.suffix.lower() != "{suffix}":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    try:
        return {read_call}
    except pd.errors.EmptyDataError:
        return pd.DataFrame()'''
            )
        elif format_name == "parquet":
            needs_read_helpers = _pandas_parquet_read_needs_helpers(str(validate_runnable_script_source(source)))
            reader = "read_parquet_input(path)" if needs_read_helpers else "pd.read_parquet(path)"
            top_level.append(
                f'''def read_input(path):
    """Read the Parquet input with the options used by the Open Wrangler session."""
    if path.suffix.lower() != ".parquet":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return {reader}'''
            )
            if needs_read_helpers:
                top_level.append(_pandas_parquet_read_helpers_source())
        elif format_name == "jsonl":
            top_level.append(
                '''def read_input(path):
    """Read the JSON Lines input with the options used by the Open Wrangler session."""
    if path.suffix.lower() not in {".jsonl", ".ndjson"}:
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pd.read_json(path, lines=True)'''
            )
        elif format_name == "arrow":
            top_level.append(
                '''def read_input(path):
    """Read the Arrow IPC input with the options used by the Open Wrangler session."""
    if path.suffix.lower() not in {".arrow", ".feather"}:
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pd.read_feather(path)'''
            )
        else:
            suffix = Path(str(source.get("path") or "")).suffix.lower()
            sheet = (
                source_options["sheetName"] if "sheetName" in source_options else source_options.get("sheetIndex", 0)
            )
            engine = "openpyxl" if suffix == ".xlsx" else "xlrd"
            top_level.append(
                f'''def read_input(path):
    """Read the Excel input with the options used by the Open Wrangler session."""
    if path.suffix.lower() != "{suffix}":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return pd.read_excel(path, sheet_name={python_literal(sheet)}, engine="{engine}")'''
            )

        if has_duration:
            top_level.append(_PANDAS_CSV_DURATION_HELPERS)

        write_args: list[str] = []
        if not preserve_index:
            write_args.append("index=False")
        if csv_options["delimiter"] != ",":
            write_args.append(f"sep={python_literal(csv_options['delimiter'])}")
        if csv_options["quoteChar"] != '"':
            write_args.append(f"quotechar={python_literal(csv_options['quoteChar'])}")
        encoding = str(csv_options["encoding"])
        if encoding.lower().replace("_", "-") not in {"utf-8", "utf8"}:
            write_args.append(f"encoding={python_literal(encoding)}")
        if not csv_options["header"]:
            write_args.append("header=False")
        csv_arg_text = ", " + ", ".join(write_args) if write_args else ""
        if has_duration:
            csv_branch = (
                f"        frame = prepare_csv_frame(df, {python_literal(preserve_index)})\n"
                f"        frame.to_csv(path{csv_arg_text})"
            )
        else:
            csv_branch = f"        df.to_csv(path{csv_arg_text})"
        reset_index = "df.reset_index()" if preserve_index else "df.reset_index(drop=True)"
        jsonl_frame = "df.reset_index()" if preserve_index else "df"
        if needs_parquet_writer_helpers:
            parquet_branch = (
                f"        frame = prepare_parquet_frame(df, {python_literal(preserve_index)})\n"
                f"        frame.to_parquet(path" + ("" if preserve_index else ", index=False") + ")"
            )
        else:
            parquet_branch = "        df.to_parquet(path" + ("" if preserve_index else ", index=False") + ")"
        top_level.append(
            f'''def write_output(df, path):
    """Write the cleaned dataframe in the format selected by the output extension."""
    suffix = path.suffix.lower()
    if suffix == ".csv":
{csv_branch}
    elif suffix == ".parquet":
{parquet_branch}
    elif suffix == ".jsonl":
        {jsonl_frame}.to_json(path, orient="records", lines=True, date_format="iso", force_ascii=False)
    elif suffix == ".xlsx":
        df.to_excel(path, index={python_literal(preserve_index)}, engine="openpyxl")
    elif suffix in {{".feather", ".ipc"}}:
        {reset_index}.to_feather(path)
    else:
        raise ValueError("output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, or .ipc")


def run_plan(input_path, output_path):
    """Read the input file, run clean_data, and write the result."""
    result = clean_data(read_input(input_path))
    write_output(result, output_path)'''
        )
        if needs_parquet_writer_helpers:
            top_level.append(_pandas_parquet_write_helpers_source())

        return assemble_python_script(
            description=f"Run this Open Wrangler cleaning plan on a {format_labels[format_name]} file.",
            imports=imports,
            top_level=top_level,
            clean_code=clean_code,
        )


def _pandas_validate_pivot_wider(
    df: Any,
    names_position: int,
    values_position: int,
    outputs: Sequence[Mapping[str, Any]],
) -> tuple[list[int], list[str], list[str], Any, list[Any | None]]:
    import pandas as pd

    output_values = [pivot_wider_key_value(output["key"], "pivotWider.outputs.key") for output in outputs]
    output_names = [str(output["name"]) for output in outputs]
    identifiers = [
        position
        for position, column in enumerate(df.columns)
        if position not in {names_position, values_position} and not is_internal_row_id_label(column)
    ]
    keys = [portable_pivot_wider_name_key(name) for name in output_names]
    existing = {
        portable_pivot_wider_name_key(str(df.columns[position])): str(df.columns[position]) for position in identifiers
    }
    collisions = [existing[key] for key in keys if key in existing]
    if len(set(keys)) != len(keys) or collisions:
        detail = ": " + ", ".join(collisions) if collisions else ""
        raise EngineError("Pivot wider would create duplicate column names" + detail)
    if any(is_internal_row_id_label(name) for name in output_names):
        raise EngineError("Pivot wider would create Open Wrangler's reserved private row-identity column.")

    names = _pandas_scalar_values(df.iloc[:, names_position])
    if not _pandas_pivot_wider_names_valid(names, output_values):
        raise EngineError("Pivot wider namesFrom values must be present and match one declared typed key.")
    identifier_frame, key_states = _pandas_pivot_wider_identifier_frame(df, identifiers)
    duplicate_source = pd.concat([identifier_frame, names.reset_index(drop=True)], axis=1)
    if bool(duplicate_source.duplicated(keep=False).any()):
        raise EngineError("Pivot wider found duplicate identifier-and-key rows; aggregation is not supported.")
    return identifiers, output_values, output_names, identifier_frame, key_states


def _pandas_pivot_wider_identifier_frame(
    df: Any,
    identifiers: Sequence[int],
) -> tuple[Any, list[Any | None]]:
    import pandas as pd

    columns = []
    states: list[Any | None] = []
    for position in identifiers:
        source = _pandas_scalar_values(df.iloc[:, position]).reset_index(drop=True)
        semantic_type = _pandas_semantic_type(source)
        if semantic_type not in _GROUP_KEY_TYPES:
            raise EngineError(
                "Pivot wider identifier columns must use the portable group-key scalar family; "
                f"{str(df.columns[position])!r} is {semantic_type!r}."
            )
        prepared, uniques = _pandas_prepare_group_key(source)
        if uniques is None:
            if isinstance(prepared.dtype, pd.ArrowDtype):
                # Arrow validity preserves temporal payloads that Pandas boxes or masks as NaT.
                if pd.api.types.is_float_dtype(prepared.dtype):
                    prepared = _pandas_group_nulls(prepared, prepared.isna())
            else:
                missing = [_pandas_is_missing_scalar(item) for item in source.array]
                prepared = _pandas_group_nulls(prepared, missing)
        columns.append(prepared)
        states.append(uniques)
    frame = pd.concat(columns, axis=1) if columns else pd.DataFrame(index=range(len(df)))
    frame.columns = list(range(len(identifiers)))
    return frame, states


def _pandas_pivot_wider(
    df: Any,
    names_position: int,
    values_position: int,
    outputs: Sequence[Mapping[str, Any]],
) -> Any:
    prepared = _pandas_validate_pivot_wider(df, names_position, values_position, outputs)
    names = _pandas_scalar_values(df.iloc[:, names_position]).reset_index(drop=True)
    values = _pandas_scalar_values(df.iloc[:, values_position]).reset_index(drop=True)
    return _pandas_pivot_wider_result(
        df,
        prepared,
        names,
        values,
        scalar_values=_pandas_scalar_values,
        restore_group_key=_pandas_restore_group_key,
    )


def _pandas_require_pivot_output_names(df: Any, outputs: Sequence[str]) -> None:
    keys = [portable_pivot_longer_name_key(name) for name in outputs]
    if len(set(keys)) != len(keys):
        raise EngineError("Pivot-longer output names must differ case-insensitively.")
    if any(is_internal_row_id_label(name) for name in outputs):
        raise EngineError("Pivot longer would create Open Wrangler's reserved private row-identity column.")
    existing = {portable_pivot_longer_name_key(str(column)): str(column) for column in df.columns}
    collisions = [existing[key] for key in keys if key in existing]
    if collisions:
        raise EngineError("Pivot longer would create duplicate column names: " + ", ".join(collisions))


def _pandas_group_aggregation_semantics(operation: str) -> tuple[str, bool, bool, bool, bool]:
    return (
        "nunique" if operation == "nUnique" else operation,
        operation in {"min", "max"},
        operation == "sum",
        operation in {"min", "max", "first", "last"},
        operation in {"mean", "median"},
    )


def _pandas_group_by_positions(
    df: Any,
    key_positions: Sequence[int],
    aggregations: Sequence[tuple[int, str, str]],
) -> Any:
    import numpy as np
    import pandas as pd

    key_names = list(range(len(key_positions)))
    value_names = list(range(len(key_positions), len(key_positions) + len(aggregations)))
    aggregation_semantics = [
        _pandas_group_aggregation_semantics(operation) for _position, operation, _alias in aggregations
    ]
    selected_positions = [*key_positions, *(position for position, _operation, _alias in aggregations)]
    selected = {position: _pandas_scalar_values(df.iloc[:, position]) for position in dict.fromkeys(selected_positions)}
    for position, series in selected.items():
        if pd.api.types.is_float_dtype(series.dtype):
            nan_mask = (np.isnan(series) & series.notna()).fillna(False)
            if nan_mask.any():
                selected[position] = series.mask(nan_mask, pd.NA)
    source = pd.concat([selected[position] for position in selected_positions], axis=1)
    del selected
    source.columns = [*key_names, *value_names]
    key_states: list[Any | None] = []
    for key_name in key_names:
        prepared, uniques = _pandas_prepare_group_key(source[key_name])
        source.isetitem(key_name, prepared)
        key_states.append(uniques)
    integer_sum_indexes: list[int] = []
    integer_nullable_indexes: list[int] = []
    decimal_sum_indexes: list[int] = []
    decimal_sum_zeros: dict[int, Decimal] = {}
    decimal_average_indexes: list[int] = []
    for aggregation_index, (_source_position, _operation, _alias) in enumerate(aggregations):
        _, ordered_input, checked_sum, nullable_integer, decimal_average = aggregation_semantics[aggregation_index]
        value_name = value_names[aggregation_index]
        if _operation == "nUnique":
            source.isetitem(
                value_name,
                _pandas_prepare_float_group_key(source[value_name])
                if pd.api.types.is_float_dtype(source[value_name].dtype)
                else _pandas_numeric_key(source[value_name]),
            )
        if ordered_input:
            source.isetitem(value_name, _pandas_ordered_aggregate_input(source[value_name]))
        semantic_type = _pandas_semantic_type(source[value_name])
        if checked_sum and semantic_type == "integer":
            integer_sum_indexes.append(aggregation_index)
            if not _pandas_native_int64_sum_is_safe(source[value_name]):
                source.isetitem(value_name, _pandas_widen_integer(source[value_name]))
        elif checked_sum and semantic_type == "decimal":
            decimal_sum_indexes.append(aggregation_index)
            decimal_sum_zeros[aggregation_index] = _pandas_decimal_zero(source[value_name])
        elif nullable_integer and semantic_type == "integer":
            integer_nullable_indexes.append(aggregation_index)
            source.isetitem(value_name, _pandas_integer_aggregate_input(source[value_name]))
        if decimal_average and semantic_type == "decimal":
            decimal_average_indexes.append(aggregation_index)
    named: dict[str, tuple[int, str | Callable[[Any], Any]]] = {}
    for index, (_position, operation, alias) in enumerate(aggregations):
        value_name = value_names[index]
        native_operation = aggregation_semantics[index][0]
        if operation == "count" and isinstance(source[value_name].dtype, pd.SparseDtype):
            present = pd.Series(source[value_name].notna().to_numpy(dtype=bool), index=source.index)
            source.isetitem(value_name, present)
            native_operation = "sum"
        named[alias] = (value_name, native_operation)
    for aggregation_index in decimal_sum_indexes:
        _position, _operation, alias = aggregations[aggregation_index]
        named[alias] = (value_names[aggregation_index], _pandas_exact_decimal_sum)
    grouped = source.groupby(key_names, dropna=False, sort=False, observed=True)
    result = grouped.agg(**named).reset_index()
    result.columns = [df.columns[position] for position in key_positions] + [
        alias for _position, _operation, alias in aggregations
    ]
    for aggregation_index in integer_sum_indexes:
        output_position = len(key_positions) + aggregation_index
        result.isetitem(output_position, _pandas_normalize_integer_result(result.iloc[:, output_position]))
    for aggregation_index in decimal_sum_indexes:
        output_position = len(key_positions) + aggregation_index
        result.isetitem(
            output_position,
            _pandas_normalize_decimal_sum(result.iloc[:, output_position], decimal_sum_zeros[aggregation_index]),
        )
    for aggregation_index, (_position, operation, _alias) in enumerate(aggregations):
        if operation == "sum" and pd.api.types.is_float_dtype(source[value_names[aggregation_index]].dtype):
            output_position = len(key_positions) + aggregation_index
            result.isetitem(
                output_position, _pandas_group_nulls(result.iloc[:, output_position], [False] * len(result))
            )
    for output_position, uniques in enumerate(key_states):
        result.isetitem(
            output_position,
            _pandas_restore_group_key(result.iloc[:, output_position], uniques),
        )
    for aggregation_index, _aggregation in enumerate(aggregations):
        _, _ordered_input, _checked_sum, nullable_integer, decimal_average = aggregation_semantics[aggregation_index]
        if not nullable_integer and not decimal_average:
            continue
        null_mask = grouped[value_names[aggregation_index]].count().reset_index(drop=True).eq(0)
        output_position = len(key_positions) + aggregation_index
        if aggregation_index in integer_nullable_indexes:
            normalized = _pandas_restore_integer_aggregate(result.iloc[:, output_position], null_mask)
        elif aggregation_index in decimal_average_indexes:
            normalized = _pandas_float_decimal_aggregate(result.iloc[:, output_position], null_mask)
        else:
            normalized = _pandas_group_nulls(result.iloc[:, output_position], null_mask)
        result.isetitem(output_position, normalized)
    return result


def _pandas_floor_ceil(series: Any, ceiling: bool) -> Any:
    from decimal import Decimal

    import numpy as np
    import pandas as pd

    if pd.api.types.is_integer_dtype(series.dtype):
        return series.copy()
    inferred = pd.api.types.infer_dtype(series.dropna()) if pd.api.types.is_object_dtype(series.dtype) else None
    if inferred == "integer":
        return series.copy()
    arrow_type = getattr(series.dtype, "pyarrow_dtype", None)
    arrow_decimal = arrow_type is not None and str(arrow_type).startswith("decimal")
    if inferred == "decimal" or arrow_decimal:
        if arrow_type is not None and arrow_decimal and arrow_type.scale <= 0:
            return series.copy()
        rounding = "ROUND_CEILING" if ceiling else "ROUND_FLOOR"
        values = [
            value.to_integral_value(rounding=rounding) if isinstance(value, Decimal) else value for value in series
        ]
        dtype = series.dtype
        if arrow_type is not None and arrow_decimal:
            import pyarrow as pa

            # An integral result may need the digit occupied by the source's
            # fraction. Zero scale preserves that value within its precision.
            dtype = pd.ArrowDtype(getattr(pa, f"decimal{arrow_type.bit_width}")(arrow_type.precision, 0))
        return pd.Series(values, index=series.index, name=series.name, dtype=dtype)
    numeric: Any = pd.to_numeric(series, errors="coerce")
    result = np.ceil(numeric) if ceiling else np.floor(numeric)
    return result.where(np.isfinite(numeric), numeric)


def _pandas_round_integer(series: Any, decimals: int) -> Any:
    import numpy as np
    import pandas as pd

    if decimals >= 0 or not series.notna().any():
        return series.copy()
    if decimals <= -20:
        return series.where(series.isna(), 0)
    unsigned = pd.api.types.is_unsigned_integer_dtype(series.dtype)
    nullable = isinstance(series.dtype, pd.api.extensions.ExtensionDtype)
    dtype = ("UInt64" if nullable else "uint64") if unsigned else ("Int64" if nullable else "int64")
    wide = series.astype(dtype)
    unit = 10 ** (-decimals)
    bounds = np.iinfo("uint64" if unsigned else "int64")
    result = None
    if unit <= bounds.max:
        quotient = wide // unit
        remainder = wide % unit
        up = ((remainder > unit // 2) | ((remainder == unit // 2) & (quotient % 2 == 1))).astype(dtype)
        quotient = quotient + up
        if int(quotient.min()) * unit >= bounds.min and int(quotient.max()) * unit <= bounds.max:
            result = quotient * unit
    # A valid rounded integer can exceed its source storage. Preserve the exact
    # integer instead of wrapping it or first converting it to a float.
    if result is None:
        result = pd.Series(
            [pd.NA if pd.isna(value) else round(int(value), decimals) for value in series.array],
            index=series.index,
            name=series.name,
            dtype=object,
        )
    original = np.iinfo(series.dtype.numpy_dtype if hasattr(series.dtype, "numpy_dtype") else series.dtype)
    if int(result.min()) >= original.min and int(result.max()) <= original.max:
        return result.astype(series.dtype)
    return result


def _pandas_round_wide(series: Any, decimals: int, info: Any, finite: Any) -> Any:
    import numpy as np

    # The caller has bounded precision by this dtype's useful range. Preserve
    # working native rounding; its scaling factor is limited to Float64.
    if 0 <= decimals <= 308:
        safe = finite & (series.abs() <= (info.max / 2) / float(10**decimals))
        return series.where(safe, 0).round(decimals).where(safe, series)
    if -22 <= decimals < 0:
        safe = finite & (series.abs() < np.longdouble(10 ** (-decimals)) * 2 ** (info.nmant + 2))
        return series.where(safe, 0).round(decimals).where(safe, series)
    unit = np.fromstring(f"1e{-decimals}", dtype=series.dtype, sep=" ")[0]
    small = finite & (series.abs() < unit / 4)
    eligible = finite & ~small
    if unit < info.max / 2 ** (info.nmant + 2):
        eligible &= series.abs() < unit * 2 ** (info.nmant + 2)
    # Extended scalars expose their exact ratio without a Float64 conversion.
    # Integer rounding keeps true decimal midpoint neighbors distinct.
    integer_unit = 10 ** abs(decimals)

    def rounded(value):
        numerator, denominator = value.as_integer_ratio()
        if decimals > 0:
            numerator *= integer_unit
        else:
            denominator *= integer_unit
        quotient, remainder = divmod(abs(numerator), denominator)
        quotient += 2 * remainder > denominator or (2 * remainder == denominator and quotient % 2 == 1)
        text = f"{quotient}e{-decimals}"
        return np.copysign(np.fromstring(text, dtype=series.dtype, sep=" ")[0], value)

    result = series.where(~small, series.where(small, 0) * 0)
    # Series.map would infer Float64 from the returned extended scalars.
    positions = np.flatnonzero(eligible.to_numpy())
    if len(positions):
        result.iloc[positions] = np.array([rounded(value) for value in series.array[positions]], dtype=series.dtype)
    return result


def _pandas_round_decimal(series: Any, decimals: int) -> Any:
    from decimal import MAX_EMAX, MIN_EMIN, ROUND_HALF_EVEN, Context, Decimal

    import pandas as pd

    def rounded(value):
        if not isinstance(value, Decimal) or not value.is_finite():
            return value
        if decimals >= -int(value.as_tuple().exponent):
            return value
        if value == 0 or decimals < -value.adjusted() - 1:
            return Decimal(0).copy_sign(value)
        context = Context(prec=len(value.as_tuple().digits) + 1, rounding=ROUND_HALF_EVEN, Emax=MAX_EMAX, Emin=MIN_EMIN)
        return value.quantize(Decimal((0, (1,), -decimals)), context=context)

    arrow_type = getattr(series.dtype, "pyarrow_dtype", None)
    if arrow_type is None:
        return pd.Series([rounded(value) for value in series], index=series.index, name=series.name, dtype=object)
    if decimals >= arrow_type.scale:
        return series.copy()
    if decimals < -(arrow_type.precision - arrow_type.scale):
        # Narrow validation rejects understated storage. Wider Arrow validation
        # can miss physical signed minima, so inspect their actual extrema.
        values = series.array.__arrow_array__()
        if arrow_type.bit_width < 128:
            values.validate(full=True)
            return series.where(series.isna(), Decimal(0))
        import pyarrow as pa
        import pyarrow.compute as pc

        extrema = pc.call_function("min_max", [values])
        # View only the extrema as coefficients to avoid formatting unsupported
        # source scales through Arrow's Decimal-to-Python binding.
        coefficient_type = getattr(pa, f"decimal{arrow_type.bit_width}")(arrow_type.precision, 0)
        coefficients = pa.array([extrema["min"], extrema["max"]], type=arrow_type).view(coefficient_type)
        scalar_type = pa.decimal256(arrow_type.precision, 0)
        bounds = [pc.cast(value, scalar_type, safe=True).as_py() for value in coefficients]
        if all(value is None or value == 0 or decimals < arrow_type.scale - value.adjusted() - 1 for value in bounds):
            return series.where(series.isna(), Decimal(0))
    import pyarrow as pa

    values = [rounded(value) if isinstance(value, Decimal) else None for value in series]

    def required_precision(scale):
        return max(
            (
                len(value.as_tuple().digits) + int(value.as_tuple().exponent) + scale
                for value in values
                if value is not None and value != 0
            ),
            default=1,
        )

    if required_precision(arrow_type.scale) <= arrow_type.precision:
        target = arrow_type
    else:
        target = None
        for bits, capacity in ((32, 9), (64, 18), (128, 38), (256, 76)):
            if bits < arrow_type.bit_width:
                continue
            scale = min(arrow_type.scale, max(decimals, 0))
            precision = max(arrow_type.precision, required_precision(scale))
            if scale < 0 and precision > capacity:
                scale -= precision - capacity
                precision = capacity
            # Preserve Parquet-compatible scales. Already-negative scales must
            # also remain readable by Arrow's native Decimal-to-Python binding.
            if scale >= max(decimals, -capacity) and precision <= capacity:
                target = getattr(pa, f"decimal{bits}")(precision, scale)
                break
        if target is None:
            raise EngineError("Round result exceeds native Arrow Decimal output capacity.")
    # Construct bounded unscaled coefficients before assigning native scale.
    # Arrow's Decimal scalar constructor rejects otherwise-valid large values
    # at negative scale, even when their stored coefficient fits exactly.
    coefficients = [
        None
        if value is None
        else Decimal(0)
        if value == 0
        else Decimal((value.as_tuple().sign, value.as_tuple().digits, int(value.as_tuple().exponent) + target.scale))
        for value in values
    ]
    storage = getattr(pa, f"decimal{target.bit_width}")(target.precision, 0)
    array = pa.array(coefficients, type=storage).view(target)
    return pd.Series(pd.arrays.ArrowExtensionArray(array), index=series.index, name=series.name)


def _pandas_round(series: Any, decimals: int) -> Any:
    import math

    import numpy as np
    import pandas as pd

    inferred = pd.api.types.infer_dtype(series) if pd.api.types.is_object_dtype(series.dtype) else None
    if inferred == "integer":

        def rounded_integer(value):
            if pd.isna(value):
                return value
            value = int(value)
            if decimals >= 0:
                return value
            return 0 if -decimals > abs(value).bit_length() else round(value, decimals)

        return pd.Series(
            [rounded_integer(value) for value in series], index=series.index, name=series.name, dtype=object
        )
    arrow_type = getattr(series.dtype, "pyarrow_dtype", None)
    if inferred == "decimal" or (arrow_type is not None and str(arrow_type).startswith("decimal")):
        return _pandas_round_decimal(series, decimals)
    series = pd.to_numeric(series, errors="coerce")
    if pd.api.types.is_integer_dtype(series.dtype):
        return _pandas_round_integer(series, decimals)
    if pd.api.types.is_bool_dtype(series.dtype):
        return series.copy()
    dtype = series.dtype.numpy_dtype if hasattr(series.dtype, "numpy_dtype") else series.dtype
    info = np.finfo(dtype)
    positive_limit = math.ceil(-float(np.log10(info.smallest_subnormal)) + math.log10(2))
    negative_limit = math.floor(float(np.log10(info.max)) + math.log10(2)) + 1
    if decimals >= positive_limit:
        return series.copy()
    finite = np.isfinite(series).fillna(False)
    max_exponent = math.floor(float(np.log10(info.max)))
    if decimals <= -negative_limit:
        return (series.where(finite, 0) * 0).where(finite, series)
    if info.nmant > 52 or info.maxexp > 1024:
        return _pandas_round_wide(series, decimals, info, finite)
    # Arrow's decimal scaling table uses Float32 constants even for Double.
    # Keep finer arithmetic in Pandas while retaining the Arrow storage/mask.
    if isinstance(series.dtype, pd.ArrowDtype) and abs(decimals) > 10:
        with np.errstate(over="ignore"):
            result = _pandas_round(series.astype("Float64"), decimals).astype(series.dtype)
        return result.where(finite, series)
    if decimals < 0:
        unit = float(10 ** (-decimals))
        if decimals >= -min(22, max_exponent):
            upper = unit * 2 ** (info.nmant + 2)
            safe = finite & (series.abs() < upper) if upper <= float(info.max) else finite
            with np.errstate(over="ignore"):
                return series.where(safe, 0).round(decimals).where(safe, series)
        # Only coarse precision needs scalar rounding. Binary scaling can invent
        # a tie because its power of ten is itself an inexact float.
        small = finite & (series.abs() < unit / 4)
        eligible = finite & ~small
        upper = unit * 2**54
        if upper <= float(info.max):
            eligible &= series.abs() < upper

        def rounded(value: Any) -> float:
            try:
                return round(float(value), decimals)
            except OverflowError:
                return math.copysign(math.inf, value)

        result = series.where(eligible).map(rounded, na_action="ignore")
        # A correctly rounded result can exceed the source floating dtype's range.
        with np.errstate(over="ignore"):
            result = result.astype(series.dtype)
        return result.where(eligible, series.where(~small, series.where(small, 0) * 0))
    if decimals <= max_exponent:
        safe = finite & (series.abs() <= (float(info.max) / 2) / float(10**decimals))
        return series.where(safe, 0).round(decimals).where(safe, series)
    # Rescale only values fine enough to change; all intermediates then fit
    # Float64 even when the requested quantum is subnormal.
    affected = finite & (series.abs() < 2 ** (info.nmant + 2) * float(f"1e{-decimals}"))
    scale = float(10**max_exponent)
    scaled = series.where(affected, 0).astype("float64") * scale
    result = (scaled.round(decimals - max_exponent) / scale).astype(series.dtype)
    return result.where(affected, series)


def _pandas_is_missing_scalar(value: Any) -> bool:
    import numpy as np

    return (
        _is_null_value(value)
        or (isinstance(value, (float, np.floating)) and np.isnan(value))
        or (isinstance(value, Decimal) and value.is_nan())
    )


def _pandas_is_integer_scalar(value: Any) -> bool:
    return (
        isinstance(value, Integral)
        and not isinstance(value, bool)
        and not isinstance(value, getattr(sys.modules.get("numpy"), "timedelta64", ()))
    )


def _pandas_integer_values(series: Any) -> list[int] | None:
    values = _pandas_present_values(series)
    if not all(_pandas_is_integer_scalar(value) for value in values):
        return None
    return [int(value) for value in values]


def _pandas_present_values(series: Any) -> list[Any]:
    return [value for value in series.array if not _pandas_is_missing_scalar(value)]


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


def _pandas_dictionary_value_type(series: Any) -> Any:
    import pandas as pd

    if not isinstance(series.dtype, pd.ArrowDtype):
        return None
    import pyarrow as pa

    dtype = series.dtype.pyarrow_dtype
    if not pa.types.is_dictionary(dtype):
        return None
    value_type = dtype.value_type
    if (
        pa.types.is_string(value_type)
        or pa.types.is_large_string(value_type)
        or pa.types.is_integer(value_type)
        or pa.types.is_floating(value_type)
        or pa.types.is_decimal(value_type)
        or pa.types.is_boolean(value_type)
        or pa.types.is_date(value_type)
        or pa.types.is_timestamp(value_type)
        or pa.types.is_duration(value_type)
    ):
        return value_type
    return None


def _pandas_has_missing(series: Any) -> bool:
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


def _pandas_dictionary_values(series: Any) -> Any:
    import pandas as pd

    value_type = _pandas_dictionary_value_type(series)
    if value_type is None:
        return series
    import pyarrow as pa

    if not (pa.types.is_string(value_type) or pa.types.is_large_string(value_type)):
        return series.astype(pd.ArrowDtype(value_type))
    # Keep one Python string per dictionary entry, not a copied payload per row.
    chunks = []
    dtype = pd.StringDtype(storage="python")
    for chunk in series.array.__arrow_array__().chunks:
        dictionary = pd.array(chunk.dictionary.to_pylist(), dtype=dtype)
        indices = chunk.indices.cast(pa.int64()).fill_null(-1).to_numpy(zero_copy_only=False)
        chunks.append(pd.Series(dictionary.take(indices, allow_fill=True)))
    result = pd.concat(chunks, ignore_index=True) if chunks else pd.Series([], dtype=dtype)
    result.index = series.index
    result.name = series.name
    return result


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


def _pandas_string_values(series: Any) -> Any:
    values = _pandas_scalar_values(series)
    _pandas_require_nested_timestamp_boxing(values)
    return values.astype("string")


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


def _pandas_scalar_values(series: Any) -> Any:
    import pandas as pd

    series = _pandas_dictionary_values(series)
    dtype = series.dtype
    if isinstance(dtype, pd.SparseDtype) and dtype.subtype.kind == "m":
        from datetime import timedelta

        import numpy as np

        unit, multiplier = np.datetime_data(dtype.subtype)
        if multiplier == 0:
            raise EngineError("Sparse durations with a zero unit multiplier are unsupported.")
        fill = dtype.fill_value
        if series.array.sp_index.ngaps and not pd.isna(fill):
            ratio = _NUMPY_DURATION_SECONDS.get(unit)
            if isinstance(fill, pd.Timedelta):
                fill = fill.asm8
            if type(fill) is np.timedelta64:
                fill_unit, fill_multiplier = np.datetime_data(fill.dtype)
                fill_ratio = _NUMPY_DURATION_SECONDS.get(fill_unit)
                if fill_ratio is None or fill_multiplier == 0:
                    raise EngineError("Sparse duration fills require exact fixed-unit values.")
                numerator = int(fill.view(np.int64)) * fill_multiplier * fill_ratio[0]
                denominator = fill_ratio[1]
            elif isinstance(fill, timedelta):
                from operator import index

                days, seconds, microseconds = index(fill.days), index(fill.seconds), index(fill.microseconds)
                numerator = (days * 86_400 + seconds) * 1_000_000 + microseconds
                denominator = 1_000_000
            else:
                raise EngineError("Sparse duration fills require exact fixed-unit values.")
            if ratio is None:
                raise EngineError("Sparse duration fills require exact fixed-unit values.")
            ticks, remainder = divmod(numerator * ratio[1], denominator * multiplier * ratio[0])
            if remainder or not -(2**63) < ticks < 2**63:
                raise EngineError("The Sparse duration fill cannot be represented exactly in its stored unit.")
            canonical = np.asarray(ticks, dtype=dtype.subtype)[()]
            native = pd.arrays.SparseArray(series.array, dtype=pd.SparseDtype(dtype.subtype, canonical), copy=False)
            return pd.Series(native, index=series.index, name=series.name, copy=False)
    if series.dtype == object:
        if pd.api.types.infer_dtype(series, skipna=True) not in {"mixed", "mixed-integer"}:
            return series
        from uuid import UUID

        values = series.to_numpy(copy=False)
        converted = None
        for position, value in enumerate(values):
            if isinstance(value, UUID):
                if converted is None:
                    converted = values.copy()
                converted[position] = str(value)
        if converted is not None:
            return pd.Series(converted, dtype=object, index=series.index, name=series.name, copy=False)
        return series
    if not isinstance(series.dtype, pd.ArrowDtype):
        return series
    import pyarrow as pa

    dtype = series.dtype.pyarrow_dtype
    if isinstance(dtype, pa.Bool8Type):
        return series.astype(pd.ArrowDtype(pa.bool_()))
    if isinstance(dtype, pa.UuidType):
        values = pd.array(series.array.__arrow_array__().to_pylist(), dtype=pd.StringDtype(storage="python"))
        return pd.Series(values, index=series.index, name=series.name)
    return series


def _pandas_prepare_dictionary_rows(frame: Any) -> Any:
    import pandas as pd

    result = frame
    for position in range(frame.shape[1]):
        series = frame.iloc[:, position]
        if _pandas_dictionary_value_type(series) is None:
            continue
        array = series.array.__arrow_array__()
        if array.num_chunks <= 1:
            continue
        chunks = array.chunks
        dtype = array.type
        cardinality_bound = sum(len(chunk.dictionary) for chunk in chunks)
        has_null_entries = any(chunk.dictionary.null_count for chunk in chunks)
        if not has_null_entries and cardinality_bound <= 2 ** (dtype.index_type.bit_width - 1):
            continue
        import pyarrow as pa
        import pyarrow.compute as pc

        # Arrow cannot unify null codebook entries or an undersized index type.
        normalized = []
        for chunk in chunks:
            if chunk.dictionary.null_count:
                canonical = chunk.dictionary.dictionary_encode()
                indices = pc.take(canonical.indices, chunk.indices)
                dictionary = canonical.dictionary
            else:
                indices, dictionary = chunk.indices, chunk.dictionary
            normalized.append((indices, dictionary))
        cardinality_bound = sum(len(dictionary) for _, dictionary in normalized)
        width = next(
            bits
            for bits in (8, 16, 32, 64)
            if bits >= dtype.index_type.bit_width and cardinality_bound <= 2 ** (bits - 1)
        )
        index_type = getattr(pa, f"int{width}")()
        normalized_array = pa.chunked_array(
            [
                pa.DictionaryArray.from_arrays(indices.cast(index_type), dictionary, ordered=dtype.ordered)
                for indices, dictionary in normalized
            ],
            type=pa.dictionary(index_type, dtype.value_type, ordered=dtype.ordered),
        )
        if result is frame:
            result = frame.copy(deep=False)
        result.isetitem(position, pd.Series(pd.arrays.ArrowExtensionArray(normalized_array), index=frame.index))
    return result


def _pandas_semantic_type(series: Any) -> str:
    import pandas as pd

    value_type = _pandas_dictionary_value_type(series)
    dtype = pd.ArrowDtype(value_type) if value_type is not None else series.dtype
    if isinstance(dtype, pd.ArrowDtype):
        import pyarrow as pa

        if pa.types.is_date(dtype.pyarrow_dtype):
            return "date"
    semantic_type = infer_semantic_type(str(dtype))
    if semantic_type == "string" and series.dtype == object:
        return _pandas_object_semantic_type(series, _pandas_is_missing_scalar, _pandas_is_integer_scalar)
    return semantic_type


def _pandas_normalize_integer_series(value: Any, *, enforce_envelope: bool) -> Any:
    import pandas as pd

    if not isinstance(value, pd.Series):
        return value
    integer_values = _pandas_integer_values(value)
    if integer_values is None:
        raise EngineError("Pandas integer arithmetic produced a non-integer value.")
    if enforce_envelope and any(abs(number) >= _PORTABLE_INTEGER_LIMIT for number in integer_values):
        raise EngineError("Open Wrangler integer result exceeds the portable 38-digit envelope.")
    normalized = [pd.NA if _pandas_is_missing_scalar(item) else int(item) for item in value.array]
    if not integer_values or all(_INT64_MIN <= number <= _INT64_MAX for number in integer_values):
        array = pd.array(normalized, dtype="Int64")
        return pd.Series(array, index=value.index, name=value.name)
    return pd.Series(normalized, index=value.index, name=value.name, dtype=object)


def _pandas_normalize_integer_result(value: Any) -> Any:
    return _pandas_normalize_integer_series(value, enforce_envelope=True)


def _pandas_preserve_integer_result(value: Any) -> Any:
    return _pandas_normalize_integer_series(value, enforce_envelope=False)


def _pandas_csv_duration_text(series: Any) -> Any:
    """Durations spelled as the grid shows them, or ``None`` when the series holds none."""
    import numpy as np
    import pandas as pd
    import pyarrow as pa
    import pyarrow.compute as pc

    dtype = series.dtype
    if isinstance(dtype, pd.CategoricalDtype):
        categories = _pandas_csv_duration_text(pd.Series(series.cat.categories, copy=False))
        if categories is None:
            return None
        codes = series.cat.codes.to_numpy()
        text = categories.array.__arrow_array__().take(pa.array(codes, mask=codes < 0))
        return pd.Series(pd.arrays.ArrowExtensionArray(text), index=series.index, name=series.name)
    if isinstance(dtype, np.dtype) and dtype.kind == "O":
        if pd.api.types.infer_dtype(series, skipna=True) not in {"timedelta", "timedelta64", "mixed"}:
            return None
        values = series.to_numpy()
        converted = None
        for position, value in enumerate(values):
            if isinstance(value, timedelta) or (isinstance(value, np.timedelta64) and not np.isnat(value)):
                if converted is None:
                    converted = values.copy()
                converted[position] = normalize_cell(value)["display"]
        return None if converted is None else pd.Series(converted, dtype=object, index=series.index, name=series.name)
    if isinstance(dtype, pd.SparseDtype):
        if dtype.subtype.kind != "m":
            return None
        series = series.sparse.to_dense()
        dtype = series.dtype
    if isinstance(dtype, np.dtype):
        if dtype.kind != "m":
            return None
        values = series.to_numpy()
        missing = np.isnat(values)
        ticks = values.view(np.int64)
        unit = np.datetime_data(dtype)[0]
    else:
        array = _pandas_arrow_temporal_array(series)
        if array is None or not pa.types.is_duration(array.type):
            return None
        missing = np.asarray(array.is_null())
        ticks = np.asarray(pc.fill_null(array.cast(pa.int64()), 0))
        unit = array.type.unit
    # Pandas and Arrow durations, including densified Sparse ones, use only these units.
    scale = {"s": 1, "ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[unit]
    chunks = [
        _pandas_duration_text_chunk(
            ticks[start : start + _MAX_CSV_TEMPORAL_CHUNK_VALUES],
            missing[start : start + _MAX_CSV_TEMPORAL_CHUNK_VALUES],
            scale,
        )
        for start in range(0, len(ticks), _MAX_CSV_TEMPORAL_CHUNK_VALUES)
    ]
    result = pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks, type=pa.string()))
    return pd.Series(result, index=series.index, name=series.name)


def _pandas_duration_text_chunk(ticks: Any, missing: Any, scale: int) -> Any:
    """``duration_display`` for integer ticks at a scale of at most nanoseconds, in native string kernels."""
    import numpy as np
    import pyarrow as pa
    import pyarrow.compute as pc

    days, remainder = np.divmod(ticks, 86_400 * scale)
    seconds, fraction = np.divmod(remainder, scale)
    nanoseconds = fraction * (1_000_000_000 // scale)

    def text(values: Any) -> Any:
        return pc.cast(pa.array(values), pa.string())

    def digits(values: Any, width: int) -> Any:
        return pc.call_function("utf8_lpad", [text(values)], pc.PadOptions(width, "0"))

    def join(*parts: Any, separator: str = "") -> Any:
        return pc.call_function("binary_join_element_wise", [*parts, pa.scalar(separator)])

    def choose(condition: Any, chosen: Any, otherwise: Any) -> Any:
        return pc.call_function("if_else", [pa.array(condition), chosen, otherwise])

    clock = join(text(seconds // 3_600), digits(seconds // 60 % 60, 2), digits(seconds % 60, 2), separator=":")
    day_word = choose(np.abs(days) == 1, pa.scalar(" day, "), pa.scalar(" days, "))
    day_text = choose(days == 0, pa.scalar(""), join(text(days), day_word))
    fraction_digits = choose(nanoseconds % 1_000 == 0, digits(nanoseconds // 1_000, 6), digits(nanoseconds, 9))
    fraction_text = choose(nanoseconds == 0, pa.scalar(""), join(pa.scalar("."), fraction_digits))
    return choose(missing, pa.scalar(None, pa.string()), join(day_text, clock, fraction_text))


def _pandas_csv_temporal_values(series: Any, *, format_category_values: bool = False) -> Any:
    import pandas as pd

    categorical = isinstance(series.dtype, pd.CategoricalDtype)
    values = pd.Series(series.cat.categories.array, copy=False) if categorical else series
    array = _pandas_arrow_temporal_array(values)
    if array is None:
        return series
    import numpy as np
    import pyarrow as pa
    import pyarrow.compute as pc

    ticks = array.cast(pa.int64())
    bounds = pc.call_function("min_max", [ticks]).as_py()
    if bounds["min"] is None and not categorical and not format_category_values:
        return series
    duration = pa.types.is_duration(array.type)
    coarse_timestamp = not duration and array.type.unit != "ns"
    calendar_bounds: tuple[int, int] | None = None
    coarse_zone = None
    day_ns = 86_400_000_000_000
    if bounds["min"] is None:
        needs_preparation = False
    elif duration:
        needs_preparation = bounds["min"] == _INT64_MIN
    elif coarse_timestamp:
        scale = {"s": 1, "ms": 1000, "us": 1_000_000}[array.type.unit]
        lower, upper = -62_135_596_800 * scale, 253_402_300_800 * scale
        calendar_bounds = lower, upper
        margin = 86_400 * scale if array.type.tz is not None else 0
        needs_preparation = bounds["min"] < lower + margin or bounds["max"] >= upper - margin
    else:
        # Native boxing can wrap local timestamps near either ns endpoint.
        needs_preparation = bounds["min"] <= _INT64_MIN + day_ns or bounds["max"] >= _INT64_MAX - day_ns
        if not needs_preparation and array.type.tz is not None:
            for start in range(0, len(array), _MAX_CSV_TEMPORAL_CHUNK_VALUES):
                part = array.slice(start, _MAX_CSV_TEMPORAL_CHUNK_VALUES)
                try:
                    local = pc.call_function("local_timestamp", [part])
                except pa.ArrowInvalid:
                    # Native Pandas accepts timezone names outside Arrow's namespace.
                    needs_preparation = True
                    break
                local_seconds = pc.call_function("second", [local])
                utc_seconds = pc.call_function("second", [part.cast(pa.timestamp("ns"))])
                # Pandas can insert submicrosecond digits into historical offset seconds.
                historical_fraction = pc.call_function(
                    "and",
                    [
                        pc.call_function("not_equal", [local_seconds, utc_seconds]),
                        pc.call_function("not_equal", [pc.call_function("nanosecond", [part]), 0]),
                    ],
                )
                if pc.call_function("any", [historical_fraction]).as_py():
                    needs_preparation = True
                    break
    if categorical:
        missing_codes = (series.cat.codes < 0).any()
        if not needs_preparation and not missing_codes:
            return series
        retained = series.cat.remove_unused_categories() if needs_preparation else series
        # Native temporal category filling cannot use the CSV writer's empty-string null value.
        logical = _pandas_csv_temporal_values(
            pd.Series(retained.cat.categories.array, copy=False), format_category_values=True
        )
        categorical_result = pd.Categorical.from_codes(
            retained.cat.codes, categories=pd.Index(logical.array), ordered=retained.cat.ordered
        )
        return pd.Series(categorical_result, index=series.index, name=series.name)
    if calendar_bounds is not None and needs_preparation:
        lower, upper = calendar_bounds
        if bounds["min"] < lower or bounds["max"] >= upper:
            raise EngineError("CSV export requires Arrow timestamps within years 1 through 9999.")
        try:
            local = pc.call_function("local_timestamp", [array])
        except pa.ArrowInvalid:
            coarse_zone = pd.Timestamp(0, unit="s", tz=array.type.tz).tzinfo
        else:
            local_bounds = pc.call_function("min_max", [local.cast(pa.int64())]).as_py()
            if local_bounds["min"] < lower or local_bounds["max"] >= upper:
                raise EngineError("CSV export requires local Arrow timestamps within years 1 through 9999.")
        if not format_category_values and coarse_zone is None:
            return series
    if not needs_preparation and not format_category_values:
        return series

    # Retain native string chunks; Python boxing and strings live for only one slice.
    endpoint_zone = None
    if not duration and not coarse_timestamp:
        from pytz import UnknownTimeZoneError

        try:
            _pandas_temporal_text(pd.NaT, pa.scalar(0, type=array.type))
        except UnknownTimeZoneError:
            endpoint_zone = pd.Timestamp(0, unit="s", tz=array.type.tz).tzinfo
    chunks = []
    sentinel_text = (
        _pandas_temporal_text(pd.NaT, pa.scalar(_INT64_MIN, type=array.type))
        if duration and needs_preparation
        else None
    )
    for start in range(0, len(series), _MAX_CSV_TEMPORAL_CHUNK_VALUES):
        part = array.slice(start, _MAX_CSV_TEMPORAL_CHUNK_VALUES)
        valid = part.is_valid().to_numpy()
        forced_mask = None
        if coarse_timestamp:
            forced = np.zeros(len(part), dtype=bool)
        else:
            part_ticks = part.cast(pa.int64())
            mask = (
                pc.call_function("equal", [part_ticks, _INT64_MIN])
                if duration
                else pc.call_function(
                    "or",
                    [
                        pc.call_function("less_equal", [part_ticks, _INT64_MIN + day_ns]),
                        pc.call_function("greater_equal", [part_ticks, _INT64_MAX - day_ns]),
                    ],
                )
            )
            forced_mask = pc.fill_null(mask, False)
            forced = forced_mask.to_numpy()
        if coarse_zone is None:
            if not duration and not coarse_timestamp and forced_mask is not None and forced.any():
                # Mask extreme timestamps before boxing so Pandas 3.1's timezone localizer cannot overflow endpoints.
                safe_part = pc.call_function("if_else", [forced_mask, pa.scalar(None, type=part.type), part])
                boxed = pd.Series(pd.arrays.ArrowExtensionArray(safe_part)).astype(object)
            else:
                boxed = series.iloc[start : start + len(part)].astype(object)
        else:
            boxed = None
        text = []
        values = boxed.array if boxed is not None else part.cast(pa.timestamp(array.type.unit))
        for position, value in enumerate(values):
            if not valid[position]:
                text.append(None)
            elif coarse_zone is not None:
                utc = value.as_py().replace(tzinfo=timezone.utc)
                try:
                    text.append(datetime_isoformat(utc.astimezone(coarse_zone), sep=" "))
                except OverflowError as error:
                    raise EngineError(
                        "CSV export requires local Arrow timestamps within years 1 through 9999."
                    ) from error
            elif forced[position]:
                if endpoint_zone is not None:
                    seconds, nanoseconds = divmod(part[position].value, 1_000_000_000)
                    utc = pa.scalar(seconds, type=pa.timestamp("s")).as_py().replace(tzinfo=timezone.utc)
                    text.append(datetime_isoformat(utc.astimezone(endpoint_zone), sep=" ", nanoseconds=nanoseconds))
                else:
                    text.append(
                        sentinel_text
                        if duration
                        else _pandas_temporal_text(pd.NaT, part[position]).replace("T", " ", 1)
                    )
            else:
                text.append(_pandas_temporal_text(value, None))
        chunks.append(pa.array(text, type=pa.string()))
        del boxed, text, values
    result = pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks, type=pa.string()))
    return pd.Series(result, index=series.index, name=series.name)


def _pandas_xlsx_rows(
    df: Any,
    *,
    preserve_index: bool,
) -> tuple[list[str], Any]:
    if preserve_index:
        try:
            frame = df.reset_index()
        except ValueError as error:
            raise EngineError(f"Pandas Excel export cannot preserve this index: {error}") from error
        columns = list(frame.columns)
        if df.index.nlevels == 1 and df.index.name is None:
            columns[0] = ""
    else:
        frame = df
        columns = list(frame.columns)

    def rows() -> Any:
        for values in frame.itertuples(index=False, name=None):
            yield tuple(None if _pandas_is_missing_scalar(value) else value for value in values)

    return [str(column) for column in columns], rows()


def _pandas_write_jsonl(
    df: Any,
    destination: Any,
    *,
    preserve_index: bool,
) -> None:
    if preserve_index:
        try:
            frame = df.reset_index()
        except ValueError as error:
            raise EngineError(f"Pandas JSON Lines export cannot preserve this index: {error}") from error
    else:
        frame = df
    options: dict[str, Any] = {
        "orient": "records",
        "lines": True,
        "date_format": "iso",
        "force_ascii": False,
    }
    if not isinstance(destination, (str, os.PathLike)):
        text_writer = io.TextIOWrapper(destination, encoding="utf-8", newline="")
        try:
            frame.to_json(text_writer, **options)
            text_writer.flush()
        except (TypeError, ValueError) as error:
            raise EngineError(f"Pandas JSON Lines export failed: {error}") from error
        finally:
            text_writer.detach()
        return
    try:
        frame.to_json(destination, **options)
    except (TypeError, ValueError) as error:
        raise EngineError(f"Pandas JSON Lines export failed: {error}") from error


def _pandas_scalar_export_frame(df: Any, preserve_index: bool, *, for_csv: bool = False) -> Any:
    import numpy as np
    import pandas as pd

    if for_csv and len(df) == 0:
        return df

    def negative_decimal_type(values: Any) -> Any:
        if not isinstance(values.dtype, pd.ArrowDtype):
            return None
        import pyarrow as pa

        native = _pandas_dictionary_value_type(values) or values.dtype.pyarrow_dtype
        return native if pa.types.is_decimal(native) and native.scale < 0 else None

    def export_values(series: Any) -> Any:
        if (
            for_csv
            and len(df)
            and isinstance(series.dtype, pd.SparseDtype)
            and series.dtype.subtype.kind == "m"
            and np.datetime_data(series.dtype.subtype)[1] != 1
        ):
            raise EngineError("CSV export does not support Sparse duration unit multipliers.")
        logical = _pandas_scalar_values(series)
        if for_csv:
            _pandas_require_nested_timestamp_boxing(logical)
            text = _pandas_csv_duration_text(logical)
            if text is not None:
                return text
        dtype = None if for_csv else negative_decimal_type(logical)
        if dtype is not None:
            import pyarrow as pa
            import pyarrow.compute as pc

            if dtype.scale < -76:
                raise EngineError("Parquet export supports Arrow Decimal scales down to -76.")
            precision = dtype.precision - dtype.scale
            values = logical.array.__arrow_array__()
            values.validate(full=True)
            if precision > 76 and dtype.bit_width < 128:
                raise EngineError(
                    "Negative-scale Decimal32/64 Parquet export requires a declared range of at most 76 digits."
                )
            if dtype.bit_width >= 128:
                # Native validation and safe rescaling both miss some signed overflow cases.
                # Widen only the extrema at the same scale to avoid narrow scalar formatting limits.
                extrema = pc.call_function("min_max", [values])
                scalar_type = pa.decimal256(dtype.precision, dtype.scale)
                bounds = [pc.cast(extrema[name], scalar_type, safe=True).as_py() for name in ("min", "max")]
                capacity = Decimal(10 ** min(precision, 76) - 1)
                if any(value is not None and value.copy_abs() > capacity for value in bounds):
                    raise EngineError("Parquet export supports Arrow Decimal values up to 76 digits.")
            precision = min(precision, 76)
            target = pa.decimal128(precision, 0) if precision <= 38 else pa.decimal256(precision, 0)
            converted = pc.cast(values, target, safe=True)
            logical = pd.Series(pd.arrays.ArrowExtensionArray(converted), index=logical.index, name=logical.name)
        return _pandas_csv_temporal_values(logical) if for_csv else logical

    result = df
    for position in range(df.shape[1]):
        series = df.iloc[:, position]
        logical = export_values(series)
        if logical is series:
            continue
        if result is df:
            result = df.copy(deep=False)
        result.isetitem(position, logical)
    if preserve_index:
        index = df.index
        if isinstance(index, pd.MultiIndex) and (
            for_csv or any(negative_decimal_type(level) is not None for level in index.levels)
        ):
            index = index.remove_unused_levels()
        levels = list(index.levels) if isinstance(index, pd.MultiIndex) else [index]
        changed: dict[int, Any] = {}
        for position, level in enumerate(levels):
            if isinstance(level, pd.RangeIndex):
                continue
            series = pd.Series(level.array, copy=False)
            logical = export_values(series)
            if logical is not series:
                changed[position] = logical.array
        if changed:
            if result is df:
                result = df.copy(deep=False)
            if isinstance(index, pd.MultiIndex):
                # Distinct storage entries can have the same logical value.
                # Rebuild native levels/codes from the actual row labels.
                arrays = [
                    changed[position].take(index.codes[position], allow_fill=True)
                    if position in changed
                    else index.get_level_values(position).array
                    for position in range(index.nlevels)
                ]
                result.index = pd.MultiIndex.from_arrays(arrays, names=index.names)
            else:
                result.index = pd.Index(changed[0], name=index.name)
    elif for_csv and not isinstance(result.index, pd.RangeIndex):
        # Pandas 2 formats the index even when CSV output omits it.
        if result is df:
            result = df.copy(deep=False)
        result.index = pd.RangeIndex(len(result))
    return result


def _pandas_arrow_contains_integer(dtype: Any) -> bool:
    import pyarrow as pa

    if pa.types.is_integer(dtype):
        return True
    if pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype):
        return _pandas_arrow_contains_integer(dtype.value_type)
    if pa.types.is_struct(dtype):
        return any(_pandas_arrow_contains_integer(field.type) for field in dtype)
    if pa.types.is_map(dtype):
        return _pandas_arrow_contains_integer(dtype.key_type) or _pandas_arrow_contains_integer(dtype.item_type)
    return False


def _pandas_arrow_contains_ns_temporal(dtype: Any, *, for_import: bool = False) -> bool:
    import builtins

    import pyarrow as pa

    if pa.types.is_timestamp(dtype) or (not for_import and pa.types.is_duration(dtype)):
        return dtype.unit == "ns"
    if pa.types.is_struct(dtype):
        return builtins.any(_pandas_arrow_contains_ns_temporal(field.type, for_import=for_import) for field in dtype)
    if not for_import and pa.types.is_map(dtype):
        return _pandas_arrow_contains_ns_temporal(dtype.field(0).type)
    if pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype):
        return _pandas_arrow_contains_ns_temporal(dtype.value_type, for_import=for_import)
    return False


def _pandas_arrow_has_ns_minimum(array: Any) -> bool:
    import builtins

    import pyarrow as pa
    import pyarrow.compute as pc

    dtype = array.type
    if pa.types.is_timestamp(dtype) or pa.types.is_duration(dtype):
        return dtype.unit == "ns" and pc.call_function("min", [array.cast(pa.int64())]).as_py() == -(2**63)
    if pa.types.is_struct(dtype):
        # Native field/flatten kernels carry parent validity into the children.
        return builtins.any(
            _pandas_arrow_has_ns_minimum(
                pc.call_function("struct_field", [array], options=pc.StructFieldOptions(position))
            )
            for position, field in builtins.enumerate(dtype)
            if _pandas_arrow_contains_ns_temporal(field.type)
        )
    if pa.types.is_map(dtype):
        # Map-to-list preserves the entry buffers and parent validity.
        array = array.cast(pa.list_(dtype.field(0)))
        dtype = array.type
    if (
        pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype)
    ) and _pandas_arrow_contains_ns_temporal(dtype.value_type):
        return _pandas_arrow_has_ns_minimum(pc.call_function("list_flatten", [array]))
    return False


def _pandas_require_nested_timestamp_boxing(values: Any) -> None:
    import builtins

    import pandas as pd

    if not builtins.isinstance(values.dtype, pd.ArrowDtype):
        return
    import pyarrow as pa

    dtype = values.dtype.pyarrow_dtype
    if (
        pa.types.is_struct(dtype)
        and _pandas_arrow_contains_ns_temporal(dtype, for_import=True)
        and _pandas_arrow_has_ns_minimum(builtins.getattr(values, "array", values).__arrow_array__())
    ):
        raise ValueError(
            "A present minimum nanosecond timestamp or duration inside a timestamp-containing Struct "
            "cannot be represented for this output or comparison."
        )


def _pandas_read_sqlite_table(path: str, table: str) -> tuple[list[str], list[tuple[Any, ...]]]:
    import sqlite3

    absolute = Path(path).expanduser().absolute()
    if not absolute.is_file():
        raise EngineError(f"SQLite database file is not available: {absolute.name}")
    if table.casefold().startswith("sqlite_"):
        raise EngineError("SQLite internal tables cannot be opened.")
    connection = None
    try:
        connection = sqlite3.connect(f"{absolute.as_uri()}?mode=ro", uri=True)
        connection.execute("PRAGMA query_only = ON")
        exists = connection.execute(
            "SELECT type FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?", [table]
        ).fetchone()
        if exists is None:
            raise EngineError(f"SQLite table or view {table!r} is not available in {absolute.name}.")
        quoted = '"' + table.replace('"', '""') + '"'
        cursor = connection.execute(f"SELECT * FROM {quoted}")
        columns = [str(description[0]) for description in cursor.description or ()]
        rows = cursor.fetchall()
        return columns, rows
    except EngineError:
        raise
    except Exception as error:
        raise EngineError(f"Pandas could not open SQLite table {table!r}: {error}") from error
    finally:
        if connection is not None:
            connection.close()


def _pandas_read_parquet(path: str) -> Any:
    import json

    import pandas as pd
    import pyarrow as pa
    import pyarrow.parquet as pq

    with open(path, "rb") as source:
        descriptor = source.fileno()
        before = _source_fingerprint(os.fstat(descriptor), descriptor)
        schema = pq.ParquetFile(source).schema_arrow
        scalar_types = (pa.Bool8Type, pa.UuidType)
        has_scalar_fields = any(isinstance(field.type, scalar_types) for field in schema)
        pandas_metadata = schema.pandas_metadata or {}
        if has_scalar_fields:
            metadata = dict(schema.metadata or {})
            if pandas_metadata:
                for column in pandas_metadata["columns"]:
                    name = column.get("field_name", column.get("name"))
                    position = schema.get_field_index(name) if isinstance(name, str) else -1
                    if (
                        position >= 0
                        and isinstance(schema.field(position).type, scalar_types)
                        and column.get("numpy_type") == str(pd.ArrowDtype(schema.field(position).type))
                    ):
                        # Pandas cannot parse these extension dtype names. Its
                        # ordinary decoder preserves exact int8/16-byte storage.
                        column["numpy_type"] = "object"
                metadata[b"pandas"] = json.dumps(pandas_metadata).encode()
            frame = pd.read_parquet(source, schema=schema.with_metadata(metadata))
        else:
            frame = pd.read_parquet(source)
        levels = [frame.index.get_level_values(level) for level in range(frame.index.nlevels)]
        effective_fields: list[Any | None] = []
        index_positions: set[int] = set()
        for item in pandas_metadata.get("index_columns", []):
            if isinstance(item, str):
                position = schema.get_field_index(item)
                if position >= 0:
                    effective_fields.append(schema.field(position))
                    index_positions.add(position)
            elif item["kind"] == "range":
                index = pd.RangeIndex(item["start"], item["stop"], step=item["step"], name=item["name"])
                if len(index) == len(frame):
                    effective_fields.append(None)
        data_fields = [field for position, field in enumerate(schema) if position not in index_positions]
        if len(data_fields) != len(frame.columns):
            raise EngineError("Could not match Parquet column metadata to the loaded frame.")
        selected_data = [
            (position, field)
            for position, field in enumerate(data_fields)
            if (pa.types.is_integer(field.type) and pd.api.types.is_float_dtype(frame.iloc[:, position].dtype))
            or (
                frame.iloc[:, position].dtype == object
                and not pa.types.is_integer(field.type)
                and (
                    _pandas_arrow_contains_integer(field.type)
                    or pa.types.is_struct(field.type)
                    and _pandas_arrow_contains_ns_temporal(field.type, for_import=True)
                )
            )
        ]
        if (
            not has_scalar_fields
            and not selected_data
            and not any(field is not None and pa.types.is_integer(field.type) for field in effective_fields)
        ):
            return frame
        if effective_fields and len(effective_fields) != len(levels):
            raise EngineError("Could not match Parquet index metadata to the loaded frame.")
        selected = [
            (level, field)
            for level, field in enumerate(effective_fields)
            if field is not None
            and pa.types.is_integer(field.type)
            and pd.api.types.is_float_dtype(levels[level].dtype)
        ]
        changed_index = bool(selected)
        # Read affected data and index fields together. Other columns keep
        # Pandas' native metadata, string options and dtype conversion.
        selected_fields = [field for _, field in [*selected, *selected_data]]
        table = (
            pq.read_table(source, columns=[field.name for field in selected_fields], use_pandas_metadata=False)
            if selected_fields
            else None
        )
        if (selected_fields or has_scalar_fields) and _source_fingerprint(os.fstat(descriptor), descriptor) != before:
            raise EngineError("The Parquet source changed while it was being read. Open it again.")
        if table is not None:
            if len(table) != len(frame):
                raise EngineError("Could not match Parquet rows to the loaded frame.")
            if table.column_names != [field.name for field in selected_fields] or any(
                actual.type != expected.type for actual, expected in zip(table.schema, selected_fields, strict=True)
            ):
                raise EngineError("Could not match the selected Parquet fields to the loaded frame.")
            for level, field in selected:
                levels[level] = pd.Index(
                    table.column(field.name), dtype=pd.ArrowDtype(field.type), name=frame.index.names[level]
                )
            for position, field in selected_data:
                frame.isetitem(position, pd.arrays.ArrowExtensionArray(table.column(field.name)))

        if has_scalar_fields:
            for position, field in enumerate(data_fields):
                if isinstance(field.type, scalar_types):
                    array = pa.array(frame.iloc[:, position], type=field.type, from_pandas=True)
                    logical = _pandas_scalar_values(pd.Series(pd.arrays.ArrowExtensionArray(array)))
                    frame.isetitem(position, logical.array)
            for level, field in enumerate(effective_fields):
                if field is not None and isinstance(field.type, scalar_types):
                    array = pa.array(levels[level], type=field.type, from_pandas=True)
                    logical = _pandas_scalar_values(pd.Series(pd.arrays.ArrowExtensionArray(array)))
                    levels[level] = pd.Index(logical.array, name=frame.index.names[level])
                    changed_index = True
        if changed_index:
            frame.index = levels[0] if len(levels) == 1 else pd.MultiIndex.from_arrays(levels, names=frame.index.names)
        return frame


def _pandas_parquet_frame(df: Any, preserve_index: bool) -> Any:
    import pandas as pd

    result = df.copy()
    if not preserve_index:
        result.index = pd.RangeIndex(len(result))
    for position in range(result.shape[1]):
        series = result.iloc[:, position]
        if series.dtype != object or _pandas_semantic_type(series) != "integer":
            continue
        integer_values = _pandas_integer_values(series)
        if not integer_values or all(_INT64_MIN <= number <= _INT64_MAX for number in integer_values):
            continue
        precision = max(len(str(abs(number))) for number in integer_values)
        if precision > 76:
            raise EngineError("Pandas Parquet export supports integer results up to 76 decimal digits.")
        try:
            import pyarrow as pa
        except ImportError as error:
            raise EngineError("Pandas Parquet export requires PyArrow for widened integer columns.") from error
        arrow_type = pa.decimal128(precision, 0) if precision <= 38 else pa.decimal256(precision, 0)
        decimal_values = [None if _pandas_is_missing_scalar(item) else Decimal(int(item)) for item in series.array]
        converted = pd.Series(
            pd.array(decimal_values, dtype=pd.ArrowDtype(arrow_type)),
            index=series.index,
            name=series.name,
        )
        result.isetitem(position, converted)
    return result


def _pandas_row_axis_level_name(value: Any) -> str | None:
    if value is None:
        return None
    return _pandas_row_axis_value(value, "Pandas index level name")


def _pandas_row_axis_value(value: Any, purpose: str) -> str:
    return _PandasRowAxisFormatter(purpose).format(value)


class _PandasRowAxisFormatter:
    def __init__(self, purpose: str) -> None:
        self._purpose = purpose
        self._remaining_characters = _MAX_ROW_AXIS_TEXT_CHARACTERS
        self._remaining_nodes = _MAX_ROW_AXIS_VALUE_NODES
        self._chunks: list[str] = []
        self._active_compounds: set[int] = set()

    def format(self, value: Any) -> str:
        self._write_root_value(value)
        return "".join(self._chunks)

    def format_separated(self, values: tuple[Any, ...], separator: str) -> str:
        for index in range(len(values)):
            if index:
                self._add(separator)
            self._write_root_value(values[index])
        return "".join(self._chunks)

    def _write_root_value(self, value: Any) -> None:
        value_type = type(value)
        if value_type is dict or value_type is list or value_type is tuple:
            self._write_json_value(value, 1)
        else:
            self._charge_node(1)
            self._write_top_level_scalar(value)

    def _fail_text_bound(self) -> None:
        raise EngineError(f"{self._purpose} exceeds {_MAX_ROW_AXIS_TEXT_CHARACTERS} characters.")

    def _add(self, text: str) -> None:
        length = len(text)
        if length > self._remaining_characters:
            self._fail_text_bound()
        self._chunks.append(text)
        self._remaining_characters -= length

    def _charge_node(self, depth: int) -> None:
        if depth > _MAX_ROW_AXIS_VALUE_DEPTH:
            raise EngineError(f"{self._purpose} exceeds {_MAX_ROW_AXIS_VALUE_DEPTH} nested values.")
        if self._remaining_nodes == 0:
            raise EngineError(f"{self._purpose} exceeds {_MAX_ROW_AXIS_VALUE_NODES} compound values.")
        self._remaining_nodes -= 1

    def _write_top_level_scalar(self, value: Any) -> None:
        value_type = type(value)
        trusted_cell_types, trusted_string_type, trusted_bytes_type = _pandas_row_axis_trusted_scalar_types()
        if value_type is str or value_type is trusted_string_type:
            self._add(cast(str, value))
            return
        if value_type is bytes or value_type is trusted_bytes_type:
            self._write_bytes(cast(bytes, value), quoted=False)
            return
        if value_type is int:
            self._add(self._bounded_integer_text(value))
            return
        if value_type is Decimal:
            if Decimal.is_nan(value):
                self._add("null")
            else:
                self._add(self._bounded_decimal_text(value))
            return
        cell = self._supported_scalar_cell(value, trusted_cell_types)
        display = "null" if cell["isNull"] else cell["display"]
        if not isinstance(display, str):
            raise EngineError(f"{self._purpose} has an unsupported display value.")
        self._add(display)

    def _write_json_value(self, value: Any, depth: int) -> None:
        self._charge_node(depth)
        value_type = type(value)
        trusted_cell_types, trusted_string_type, trusted_bytes_type = _pandas_row_axis_trusted_scalar_types()
        if value_type is list or value_type is tuple:
            self._write_json_sequence(value, depth)
            return
        if value_type is dict:
            self._write_json_mapping(value, depth)
            return
        if value_type is str or value_type is trusted_string_type:
            self._write_json_string(cast(str, value))
            return
        if value_type is bytes or value_type is trusted_bytes_type:
            self._write_bytes(cast(bytes, value), quoted=True)
            return
        if value_type is int:
            self._add(self._bounded_integer_text(value))
            return
        if value_type is Decimal:
            if Decimal.is_nan(value):
                self._add("null")
            else:
                self._write_json_string(self._bounded_decimal_text(value, reserved_characters=2))
            return
        cell = self._supported_scalar_cell(value, trusted_cell_types)
        kind = cell["kind"]
        if kind == "null":
            self._add("null")
        elif kind == "boolean":
            self._add("true" if cell["raw"] else "false")
        elif kind in {"integer", "number"}:
            self._add(cell["display"])
        elif kind == "duration" and isinstance(cell["raw"], int | float):
            self._add(str(cell["raw"]))
        elif kind in {"decimal", "datetime", "date", "duration", "nan", "infinity"}:
            self._write_json_string(str(cell["display"] if kind != "duration" else cell["raw"]))
        else:
            raise EngineError(f"{self._purpose} has an unsupported compound value.")

    def _write_json_sequence(self, value: list[Any] | tuple[Any, ...], depth: int) -> None:
        identity = id(value)
        if identity in self._active_compounds:
            raise EngineError(f"{self._purpose} contains a cyclic compound value.")
        self._active_compounds.add(identity)
        try:
            self._add("[")
            for index in range(len(value)):
                if index:
                    self._add(",")
                self._write_json_value(value[index], depth + 1)
            self._add("]")
        finally:
            self._active_compounds.remove(identity)

    def _write_json_mapping(self, value: dict[Any, Any], depth: int) -> None:
        identity = id(value)
        if identity in self._active_compounds:
            raise EngineError(f"{self._purpose} contains a cyclic compound value.")
        self._active_compounds.add(identity)
        try:
            normalized_items: dict[str, Any] = {}
            for key, item in dict.items(value):
                self._charge_node(depth + 1)
                normalized_key = self._mapping_key(key)
                if normalized_key in normalized_items:
                    raise EngineError(f"{self._purpose} mapping keys must remain distinct when converted to text.")
                normalized_items[normalized_key] = item
            self._add("{")
            for index, (key, item) in enumerate(normalized_items.items()):
                if index:
                    self._add(",")
                self._write_json_string(key)
                self._add(":")
                self._write_json_value(item, depth + 1)
            self._add("}")
        finally:
            self._active_compounds.remove(identity)

    def _mapping_key(self, value: Any) -> str:
        value_type = type(value)
        trusted_cell_types, trusted_string_type, _trusted_bytes_type = _pandas_row_axis_trusted_scalar_types()
        if value_type is str or value_type is trusted_string_type:
            return cast(str, value)
        if value_type is int:
            return self._bounded_integer_text(value, reserved_characters=2)
        if value_type is Decimal:
            return self._bounded_decimal_text(value, reserved_characters=2)
        if value is None or value_type is bool or value_type is float:
            return str(value)
        if any(value_type is trusted_type for trusted_type in trusted_cell_types):
            self._validate_trusted_scalar_internals(value)
            return str(value)
        raise EngineError(f"{self._purpose} has an unsupported mapping key.")

    def _write_json_string(self, value: str) -> None:
        self._add('"')
        for character in value:
            escaped = _JSON_CHARACTER_ESCAPES.get(character)
            if escaped is not None:
                self._add(escaped)
            elif ord(character) < 0x20:
                self._add(f"\\u{ord(character):04x}")
            else:
                self._add(character)
        self._add('"')

    def _write_bytes(self, value: bytes, *, quoted: bool) -> None:
        encoded_length = ((len(value) + 2) // 3) * 4
        required_characters = encoded_length + (2 if quoted else 0)
        if required_characters > self._remaining_characters:
            self._fail_text_bound()
        if quoted:
            self._add('"')
        self._add(b64encode(value).decode("ascii"))
        if quoted:
            self._add('"')

    def _bounded_integer_text(self, value: int, *, reserved_characters: int = 0) -> str:
        available_digits = self._remaining_characters - reserved_characters - (1 if value < 0 else 0)
        if available_digits < 1:
            self._fail_text_bound()
        limit = 10**available_digits
        if value >= limit or value <= -limit:
            self._fail_text_bound()
        return str(value)

    def _bounded_decimal_text(self, value: Decimal, *, reserved_characters: int = 0) -> str:
        if Decimal.__sizeof__(value) > _MAX_ROW_AXIS_DECIMAL_STORAGE_BYTES:
            self._fail_text_bound()
        decimal_tuple = Decimal.as_tuple(value)
        if len(decimal_tuple.digits) > _MAX_ROW_AXIS_DECIMAL_DIGITS:
            self._fail_text_bound()
        length = self._decimal_text_length(decimal_tuple.sign, len(decimal_tuple.digits), decimal_tuple.exponent)
        if length > self._remaining_characters - reserved_characters:
            self._fail_text_bound()
        text = _pandas_row_axis_decimal_text(value)
        if len(text) != length:
            raise EngineError(f"{self._purpose} has an inconsistent decimal display value.")
        return text

    @staticmethod
    def _decimal_text_length(sign: int, digit_count: int, exponent: int | str) -> int:
        if exponent == "F":
            return sign + len("Infinity")
        if exponent in {"n", "N"}:
            return sign + len("NaN" if exponent == "n" else "sNaN") + digit_count
        if not isinstance(exponent, int):
            raise EngineError("Pandas row-axis decimal metadata is malformed.")
        left_digits = exponent + digit_count
        dot_place = left_digits if exponent <= 0 and left_digits > -6 else 1
        if dot_place <= 0:
            mantissa_length = 2 - dot_place + digit_count
        elif dot_place >= digit_count:
            mantissa_length = dot_place
        else:
            mantissa_length = digit_count + 1
        if left_digits == dot_place:
            exponent_length = 0
        else:
            exponent_value = abs(left_digits - dot_place)
            exponent_digits = 1
            while exponent_value >= 10:
                exponent_value //= 10
                exponent_digits += 1
            exponent_length = 2 + exponent_digits
        return sign + mantissa_length + exponent_length

    def _supported_scalar_cell(
        self,
        value: Any,
        trusted_cell_types: tuple[type[Any], ...],
    ) -> dict[str, Any]:
        value_type = type(value)
        if not (
            value is None
            or value_type is bool
            or value_type is float
            or any(value_type is trusted_type for trusted_type in trusted_cell_types)
        ):
            raise EngineError(f"{self._purpose} has an unsupported display value.")
        self._validate_trusted_scalar_internals(value)
        cell = normalize_cell(value)
        if cell["kind"] == "unknown":
            raise EngineError(f"{self._purpose} has an unsupported display value.")
        return cell

    def _validate_trusted_scalar_internals(self, value: Any) -> None:
        if not isinstance(value, datetime) or value.tzinfo is None:
            return
        timezone_value = value.tzinfo
        timezone_type = type(timezone_value)
        if any(timezone_type is trusted_type for trusted_type in _pandas_row_axis_trusted_timezone_types()):
            return

        timezone_namespace = type.__getattribute__(timezone_type, "__dict__")
        zone = timezone_namespace.get("zone")
        if type(zone) is str and 0 < len(zone) <= 255:
            import pytz

            if zone in pytz.all_timezones_set and type(pytz.timezone(zone)) is timezone_type:
                return
        raise EngineError(f"{self._purpose} has an unsupported display value.")


def _pandas_row_axis_values(index: Any) -> Iterable[Any]:
    import pandas as pd

    if isinstance(index.dtype, pd.SparseDtype) and index.dtype.subtype.kind == "m":
        values = _pandas_scalar_values(pd.Series(index.array, copy=False))
        yield from _pandas_temporal_output_values(values, None)
        return
    multi = isinstance(index, pd.MultiIndex)
    levels = (index.get_level_values(position) for position in range(index.nlevels)) if multi else (index,)
    arrays = [_pandas_arrow_temporal_array(level, categorical=True) for level in levels]
    if all(array is None for array in arrays):
        yield from index
        return

    def present_value(value: Any, array: Any, position: int) -> Any:
        if (value is pd.NaT or value is pd.NA or value is None) and array is not None:
            scalar = array[position]
            if scalar.is_valid:
                return _pandas_temporal_text(pd.NaT, scalar)
        return value

    for position, value in enumerate(index):
        if multi:
            yield tuple(
                present_value(component, array, position) for component, array in zip(value, arrays, strict=True)
            )
        else:
            yield present_value(value, arrays[0], position)


def _pandas_row_axis_label(value: Any, row_axis: RowAxis, *, one_level_multi_index: bool = False) -> str:
    if one_level_multi_index:
        if row_axis["kind"] != "index" or not isinstance(value, tuple) or len(value) != 1:
            raise EngineError("Pandas returned a malformed one-level MultiIndex row label.")
        label = _pandas_row_axis_value(value[0], "Pandas row-index label")
    elif row_axis["kind"] == "multiIndex":
        if not isinstance(value, tuple) or len(value) != len(row_axis["levelNames"]):
            raise EngineError("Pandas returned a malformed MultiIndex row label.")
        label = _PandasRowAxisFormatter("Pandas row-index label").format_separated(value, _ROW_AXIS_SEPARATOR)
    else:
        label = _pandas_row_axis_value(value, "Pandas row-index label")
    if len(label) > _MAX_ROW_AXIS_TEXT_CHARACTERS:
        raise EngineError(f"Pandas row-index label exceeds {_MAX_ROW_AXIS_TEXT_CHARACTERS} characters.")
    return label


def _pandas_float_nan_mask(series: Any) -> Any:
    import numpy as np
    import pandas as pd

    missing = _pandas_native_missing_mask(series, nan=True)
    if missing is not None:
        return pd.Series(missing, index=series.index, dtype=bool)
    return pd.Series(
        [isinstance(value, (float, np.floating)) and np.isnan(value) for value in series.array],
        index=series.index,
        dtype=bool,
    )


def _pandas_nullable_string_copy(series: Any) -> Any:
    import pandas as pd

    if isinstance(series.dtype, pd.StringDtype):
        return series.astype("string")
    if series.dtype == object or isinstance(series.dtype, pd.CategoricalDtype):
        null_mask = _pandas_float_nan_mask(series)
        if null_mask.any():
            result = series.astype(object)
            result.loc[null_mask] = pd.NA
            return result
    return series


def _pandas_ordered_aggregate_input(series: Any) -> Any:
    import pandas as pd

    if isinstance(series.dtype, (pd.StringDtype, pd.CategoricalDtype)):
        return series.astype("string")
    if pd.api.types.is_object_dtype(series.dtype) and pd.api.types.infer_dtype(series, skipna=True) in {
        "string",
        "unicode",
        "empty",
    }:
        return series.astype("string")
    _pandas_validate_query_values(series)
    return series


def _pandas_group_nulls(series: Any, null_mask: Any) -> Any:
    import numpy as np
    import pandas as pd

    mask = np.asarray(null_mask, dtype=bool)
    if not mask.any() and not (pd.api.types.is_float_dtype(series.dtype) and series.isna().any()):
        return _pandas_nullable_string_copy(series)
    if pd.api.types.is_float_dtype(series.dtype):
        values = series.to_numpy(dtype="float64", na_value=np.nan)
        return pd.Series(pd.arrays.FloatingArray(values, mask), index=series.index, name=series.name)
    result = _pandas_nullable_string_copy(series)
    if pd.api.types.is_object_dtype(result.dtype) or isinstance(result.dtype, pd.CategoricalDtype):
        result = result.astype(object)
    return result.mask(pd.Series(mask, index=result.index), pd.NA)


def _pandas_group_key(series: Any) -> Any:
    nan_mask = _pandas_float_nan_mask(series)
    if not nan_mask.any():
        return _pandas_nullable_string_copy(series)
    return _pandas_group_nulls(series, series.isna() | nan_mask)


def _pandas_prepare_float_group_key(series: Any) -> Any:
    import numpy as np
    import pandas as pd

    _pandas_validate_query_values(series)
    nan_mask = (np.isnan(series) & series.notna()).fillna(False)
    if nan_mask.any():
        series = series.mask(nan_mask, pd.NA)
    if isinstance(series.dtype, pd.ArrowDtype):
        # Arrow hashes zero signs separately; native numeric group equality does not.
        zeros = series.eq(0).fillna(False)
        if zeros.any():
            series = series.mask(zeros, series.iloc[zeros.argmax()])
    return series


def _pandas_factorize_group_key(series: Any, keys: Any = None) -> tuple[Any, Any]:
    import pandas as pd

    keys = _pandas_numeric_key(series) if keys is None else keys
    codes, uniques = pd.factorize(keys.to_numpy(dtype=object), sort=False, use_na_sentinel=False)
    if keys is not series:
        first = ~pd.Series(codes, copy=False).duplicated().to_numpy()
        uniques = series.to_numpy(dtype=object)[first]
    return pd.Series(codes, index=series.index, name=series.name), uniques


def _pandas_prepare_group_key(series: Any) -> tuple[Any, Any | None]:
    import pandas as pd

    if pd.api.types.is_float_dtype(series.dtype):
        return _pandas_prepare_float_group_key(series), None
    keys = _pandas_numeric_key(series)
    if keys is series and _pandas_semantic_type(series) != "integer":
        return series, None
    return _pandas_factorize_group_key(series, keys)


def _pandas_restore_group_key(series: Any, uniques: Any | None) -> Any:
    import pandas as pd

    if uniques is None:
        return _pandas_group_key(series)
    values = uniques[series.to_numpy(dtype="intp")]
    restored = pd.Series(values, index=series.index, name=series.name, dtype=object)
    return (
        _pandas_preserve_integer_result(restored)
        if _pandas_integer_values(restored) is not None
        else _pandas_group_nulls(restored, restored.isna())
    )


def _pandas_integer_aggregate_input(series: Any) -> Any:
    import pandas as pd

    values = [None if _pandas_is_missing_scalar(item) else Decimal(int(item)) for item in series.array]
    return pd.Series(values, index=series.index, name=series.name, dtype=object)


def _pandas_restore_integer_aggregate(series: Any, null_mask: Any) -> Any:
    import numpy as np
    import pandas as pd

    mask = np.asarray(null_mask, dtype=bool)
    values = []
    for index, item in enumerate(series.array):
        if mask[index] or _pandas_is_missing_scalar(item):
            values.append(pd.NA)
        elif (isinstance(item, Decimal) and item == item.to_integral_value()) or _pandas_is_integer_scalar(item):
            values.append(int(item))
        else:
            raise EngineError("Pandas integer aggregation produced a non-integer value.")
    restored = pd.Series(values, index=series.index, name=series.name, dtype=object)
    return _pandas_preserve_integer_result(restored)


def _pandas_float_decimal_aggregate(series: Any, null_mask: Any) -> Any:
    import numpy as np
    import pandas as pd

    mask = np.asarray(null_mask, dtype=bool)
    values = [
        pd.NA if mask[index] or _pandas_is_missing_scalar(item) else float(item)
        for index, item in enumerate(series.array)
    ]
    return pd.Series(pd.array(values, dtype="Float64"), index=series.index, name=series.name)


def _pandas_exact_decimal_sum(series: Any) -> Decimal:
    values = [item for item in series.array if not _pandas_is_missing_scalar(item)]
    if not values:
        return Decimal(0)
    if not all(isinstance(item, Decimal) for item in values):
        raise EngineError("Pandas decimal sum received a non-decimal value.")
    finite = [item for item in values if item.is_finite()]
    integer_digits = max([max(item.adjusted() + 1, 0) for item in finite] or [1])
    fractional_digits = max([max(-int(item.as_tuple().exponent), 0) for item in finite] or [0])
    carry_digits = len(str(max(len(finite), 1))) + 1
    with localcontext() as context:
        context.prec = max(38, integer_digits + fractional_digits + carry_digits)
        context.Emax = MAX_EMAX
        context.Emin = MIN_EMIN
        return sum(values, Decimal(0))


def _pandas_profile_numeric_sum(series: Any, semantic_type: str) -> Any:
    import pandas as pd

    if semantic_type == "integer":
        if type(series) is pd.Series and _pandas_native_int64_sum_is_safe(series):
            return series.sum()
        return _pandas_widen_integer(series).sum()
    if semantic_type != "decimal":
        return series.sum()
    if any(isinstance(item, Decimal) and not item.is_finite() for item in series.array):
        return None
    try:
        return _pandas_exact_decimal_sum(series) + _pandas_decimal_zero(series)
    except (DecimalException, ValueError):
        return None


def _pandas_decimal_zero(series: Any) -> Decimal:
    values = [
        item
        for item in series.array
        if not _pandas_is_missing_scalar(item) and isinstance(item, Decimal) and item.is_finite()
    ]
    declared_scale = getattr(getattr(series.dtype, "pyarrow_dtype", None), "scale", None)
    declared_exponent = -int(declared_scale) if isinstance(declared_scale, int) and declared_scale >= 0 else 0
    exponent = min([int(item.as_tuple().exponent) for item in values] or [declared_exponent])
    return Decimal((0, (0,), exponent))


def _pandas_normalize_decimal_sum(series: Any, zero: Decimal) -> Any:
    import pandas as pd

    values = []
    for item in series.array:
        if _pandas_is_missing_scalar(item):
            values.append(zero)
        elif isinstance(item, Decimal):
            values.append(zero if item == 0 else item)
        elif _pandas_is_integer_scalar(item) and item == 0:
            values.append(zero)
        else:
            raise EngineError("Pandas decimal sum produced a non-decimal value.")
    return pd.Series(values, index=series.index, name=series.name, dtype=object)


def _pandas_widen_integer(value: Any) -> Any:
    import pandas as pd

    if not isinstance(value, pd.Series):
        return int(value) if _pandas_is_integer_scalar(value) else value
    normalized = [
        pd.NA if _pandas_is_missing_scalar(item) else int(item) if _pandas_is_integer_scalar(item) else item
        for item in value.array
    ]
    return pd.Series(normalized, index=value.index, name=value.name, dtype=object)


def _pandas_float_integer(value: Any) -> Any:
    import pandas as pd

    return _pandas_dictionary_values(value).astype("Float64") if isinstance(value, pd.Series) else float(value)


def _pandas_append_result(df: Any, result: Any, name: str) -> Any:
    import pandas as pd

    series = result if isinstance(result, pd.Series) else pd.Series(result, index=df.index)
    return _pandas_concat_columns([df, series.rename(name)])


def _pandas_concat_columns(objects: Any) -> Any:
    import pandas as pd

    # With Copy-on-Write, concat shares unchanged columns lazily and its copy keyword is deprecated.
    if _pandas_copy_on_write():
        return pd.concat(objects, axis=1)
    frame, *added = objects
    if (
        not isinstance(frame, pd.DataFrame)
        or not all(isinstance(part, pd.Series | pd.DataFrame) and part.index.equals(frame.index) for part in added)
        or not all(part.flags.allows_duplicate_labels for part in objects if isinstance(part, pd.DataFrame))
    ):
        return pd.concat(objects, axis=1, copy=False)
    # Without it, concat consolidates its result and so copies every column sharing a dtype with an added one.
    # Inserting leaves the existing columns alone, and concatenating the first row of each part labels the columns and
    # keeps attrs as concat does. Concat ignores parts without rows or columns, so zero-row parts could drop one.
    empty = pd.concat([part.iloc[:1] for part in objects], axis=1)
    result = frame.copy(deep=False)
    for part in added:
        columns = [part.iloc[:, index] for index in range(part.shape[1])] if isinstance(part, pd.DataFrame) else [part]
        for column in columns:
            result.insert(result.shape[1], column.name, column, allow_duplicates=True)
    result.columns = empty.columns
    result.attrs = empty.attrs
    return result


def _pandas_by_example_expression(
    df: Any,
    program: Mapping[str, Any],
    resolve_position: Callable[[Any], int],
) -> Any:
    import pandas as pd

    kind = program["kind"]
    if kind == "column":
        return _pandas_nullable_string_copy(df.iloc[:, resolve_position(program["column"])])
    if kind == "literal":
        return program.get("value")
    if kind == "slice":
        value = _pandas_string_expression(df, program["input"], resolve_position)
        return value.str.slice(program["start"], program.get("stop"))
    if kind == "split":
        value = _pandas_string_expression(df, program["input"], resolve_position)
        return value.str.split(program["delimiter"], regex=False).str.get(program["index"])
    if kind == "concat":
        result: Any = pd.Series("", index=df.index, dtype="string")
        for part in program["parts"]:
            result = result + _pandas_string_expression(df, part, resolve_position)
        return result
    if kind == "regexExtract":
        value = _pandas_string_expression(df, program["input"], resolve_position)
        return value.str.extract(program["pattern"], expand=False)
    if kind == "regexReplace":
        value = _pandas_string_expression(df, program["input"], resolve_position)
        replacement = program["replacement"]
        return value.str.replace(program["pattern"], lambda _match: replacement, regex=True)
    if kind == "case":
        value = _pandas_string_expression(df, program["input"], resolve_position)
        if program["style"] == "lower":
            return value.str.translate(_ASCII_TO_LOWER)
        if program["style"] == "upper":
            return value.str.translate(_ASCII_TO_UPPER)
        return value.str.slice(0, 1).str.translate(_ASCII_TO_UPPER) + value.str.slice(1).str.translate(_ASCII_TO_LOWER)
    if kind == "datetimeFormat":
        value = _pandas_by_example_expression(df, program["input"], resolve_position)
        if isinstance(value, pd.Series):
            value = _pandas_scalar_values(value)
        return (
            pd.to_datetime(value, format=program["inputFormat"], errors="coerce")
            .dt.strftime(program["outputFormat"])
            .astype("string")
        )
    if kind == "arithmetic":
        left = _pandas_by_example_expression(df, program["left"], resolve_position)
        right = _pandas_by_example_expression(df, program["right"], resolve_position)
        widens_integer = program.get("_owResultType") == "integer"
        if widens_integer and program.get("_owLeftType") == "integer":
            left = _pandas_widen_integer(left)
        if widens_integer and program.get("_owRightType") == "integer":
            right = _pandas_widen_integer(right)
        if program.get("operator") == "divide" and program.get("_owLeftType") == "integer":
            left = _pandas_float_integer(left)
        if program.get("operator") == "divide" and program.get("_owRightType") == "integer":
            right = _pandas_float_integer(right)
        result = _pandas_formula(
            left,
            right,
            program["operator"],
        )
        return _pandas_normalize_integer_result(result) if widens_integer else result
    raise EngineError(f"Unsupported Pandas by-example expression: {kind}")


def _pandas_string_expression(
    df: Any,
    program: Mapping[str, Any],
    resolve_position: Callable[[Any], int],
) -> Any:
    import pandas as pd

    value = _pandas_by_example_expression(df, program, resolve_position)
    if isinstance(value, pd.Series):
        return _pandas_string_values(value)
    return value.astype("string") if hasattr(value, "astype") else pd.Series(value, index=df.index, dtype="string")


_PANDAS_EXPRESSION_DTYPES = {
    "float": "float64",
    "string": "string",
    "boolean": "boolean",
}


def _pandas_expression_series(
    engine: Any,
    df: Any,
    node: Mapping[str, Any],
    result_type: str,
) -> Any:
    import numpy as np
    import pandas as pd

    dtype = _PANDAS_EXPRESSION_DTYPES[result_type]
    kind = node["kind"]
    if kind == "literal":
        value = node["value"]
        if value is None:
            return (
                pd.Series(pd.NA, index=df.index, dtype=dtype)
                if dtype != "float64"
                else pd.Series(np.nan, index=df.index, dtype="float64")
            )
        if result_type == "float":
            return pd.Series(float(value), index=df.index, dtype="float64")
        return pd.Series(value, index=df.index, dtype=dtype)
    if kind in {"column", "condition"}:
        reference = node["column"]
        position = engine._bound_frame_position(df, reference, "expression")
        source = df.iloc[:, position]
        if _pandas_semantic_type(source) != node["columnType"]:
            raise EngineError("Expression input type no longer matches its declared type.")
        if kind == "condition":
            values = _pandas_scalar_values(source)
            predicate = node["predicate"]
            condition = _pandas_predicate_condition(predicate, node["columnType"])
            keys = (
                _pandas_duration_keys(values, _NUMPY_DURATION_SECONDS)
                if node["columnType"] == "duration" and condition.values
                else None
            )
            mask = _pandas_live_filter_condition(values, condition, keys).fillna(False).to_numpy(dtype=bool)
            return pd.Series(mask, index=df.index, dtype="boolean")
        if result_type == "float":
            series: Any = pd.to_numeric(_pandas_scalar_values(source), errors="coerce")
            series = series.astype("float64")
            return series.where(np.isfinite(series))
        if result_type == "string":
            return _pandas_string_values(source)
        return _pandas_scalar_values(source).astype("boolean")
    if kind == "binary":
        left = _pandas_expression_series(engine, df, node["left"], "float")
        right = _pandas_expression_series(engine, df, node["right"], "float")
        operator = node["operator"]
        with np.errstate(all="ignore"):
            if operator == "add":
                value = left + right
            elif operator == "subtract":
                value = left - right
            elif operator == "multiply":
                value = left * right
            elif operator == "divide":
                value = left / right.replace(0.0, np.nan)
            elif operator == "modulo":
                divisor = right.replace(0.0, np.nan)
                value = left - divisor * np.floor(left / divisor)
            else:
                value = left**right
        value = value.astype("float64")
        return value.where(np.isfinite(value))
    if kind == "call":
        function = node["function"]
        arguments = node["arguments"]
        if function == "abs":
            return _pandas_expression_series(engine, df, arguments[0], "float").abs()
        if function == "round":
            digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
            return _pandas_expression_series(engine, df, arguments[0], "float").round(digits)
        if function == "clip":
            minimum = float(arguments[1]["value"])
            maximum = float(arguments[2]["value"])
            return _pandas_expression_series(engine, df, arguments[0], "float").clip(minimum, maximum)
        if function in {"log", "sqrt"}:
            argument = _pandas_expression_series(engine, df, arguments[0], "float")
            with np.errstate(all="ignore"):
                value = (
                    np.log(argument.where(argument > 0))
                    if function == "log"
                    else np.sqrt(argument.where(argument >= 0))
                )
            value = pd.Series(value, index=df.index, dtype="float64")
            return value.where(np.isfinite(value))
        if function == "coalesce":
            values = [_pandas_expression_series(engine, df, argument, result_type) for argument in arguments]
            combined = values[0]
            for value in values[1:]:
                combined = combined.fillna(value)
            return combined.astype(dtype)
        if function in {"lower", "upper", "trim"}:
            argument = _pandas_expression_series(engine, df, arguments[0], "string")
            if function == "lower":
                return argument.str.lower()
            if function == "upper":
                return argument.str.upper()
            return argument.str.strip(" \t\n\r\v\f")
        if function == "length":
            argument = _pandas_expression_series(engine, df, arguments[0], "string")
            lengths: Any = pd.to_numeric(argument.str.len(), errors="coerce")
            return lengths.astype("float64")
        if function == "concat":
            values = [_pandas_expression_series(engine, df, argument, "string") for argument in arguments]
            combined = values[0]
            for value in values[1:]:
                combined = combined + value
            return combined.astype("string")
        raise EngineError(f"Unsupported expression function: {function}")
    if kind == "logic":
        operands = [
            _pandas_expression_series(engine, df, operand, "boolean").fillna(False).astype(bool)
            for operand in node["operands"]
        ]
        if node["operator"] == "not":
            return pd.Series(~operands[0], index=df.index, dtype="boolean")
        combined = operands[0]
        for operand in operands[1:]:
            combined = combined & operand if node["operator"] == "and" else combined | operand
        return pd.Series(combined, index=df.index, dtype="boolean")
    if kind == "case":
        otherwise = _pandas_expression_series(engine, df, node["otherwise"], result_type)
        combined = otherwise
        for branch in reversed(node["branches"]):
            condition = _pandas_expression_series(engine, df, branch["when"], "boolean").fillna(False).astype(bool)
            value = _pandas_expression_series(engine, df, branch["then"], result_type)
            combined = combined.where(~condition, value)
        return combined.astype(dtype)
    raise EngineError(f"Unsupported expression node: {kind}")


def _pandas_formula(left: Any, right: Any, operator: str) -> Any:
    if operator == "add":
        return left + right
    if operator == "subtract":
        return left - right
    if operator == "multiply":
        return left * right
    if operator == "divide":
        return left / right
    if operator == "modulo":
        return _pandas_modulo(left, right)
    if operator == "power":
        return left**right
    raise EngineError(f"Unsupported formula operator: {operator}")


def _pandas_validate_integer_formula(left: Any, right: Any, operator: str, result: Any) -> None:
    from itertools import repeat

    import numpy as np
    import pandas as pd

    if operator not in {"add", "subtract", "multiply", "power"}:
        return

    def integer_kind(value: Any) -> str:
        if not isinstance(value, pd.Series):
            return ""
        dtype = value.dtype
        if isinstance(dtype, pd.SparseDtype):
            dtype = dtype.subtype
        elif dtype.__class__ in (
            pd.Int8Dtype,
            pd.Int16Dtype,
            pd.Int32Dtype,
            pd.Int64Dtype,
            pd.UInt8Dtype,
            pd.UInt16Dtype,
            pd.UInt32Dtype,
            pd.UInt64Dtype,
            pd.BooleanDtype,
        ):
            dtype = cast(Any, dtype).numpy_dtype
        return dtype.kind if isinstance(dtype, np.dtype) and dtype.kind in "biu" and dtype.itemsize <= 8 else ""

    left_kind = integer_kind(left)
    right_kind = "i" if right.__class__ is int else integer_kind(right)
    if not left_kind or not right_kind or left_kind == right_kind == "b":
        return

    def values(series: Any) -> Any:
        # Sparse scalar lookup is costly; object conversion of only a selected
        # array preserves integer payloads and fills without floating coercion.
        return series.to_numpy(dtype=object) if isinstance(series.dtype, pd.SparseDtype) else series.array

    right_values = values(right) if isinstance(right, pd.Series) else repeat(right, len(left))
    for left_value, right_value, result_value in zip(values(left), right_values, values(result), strict=True):
        # Missing pairs and noninteger Sparse fills retain native semantics,
        # including 1**NA and NA**0. Inspect actual pairs, never independent extrema.
        if not isinstance(left_value, (Integral, np.bool_)) or not isinstance(right_value, (Integral, np.bool_)):
            continue
        first, second = int(left_value), int(right_value)
        if operator == "power" and second < 0:
            continue
        if isinstance(result_value, (Integral, np.bool_)) or (
            isinstance(result_value, Real) and isfinite(result_value) and result_value == int(cast(Any, result_value))
        ):
            actual = int(cast(Any, result_value))
        else:
            raise EngineError("Pandas Formula cannot preserve the exact integer result in its native dtype.")
        if operator == "add":
            expected = first + second
        elif operator == "subtract":
            expected = first - second
        elif operator == "multiply":
            expected = first * second
        elif first == 0:
            expected = int(second == 0)
        elif first == 1:
            expected = 1
        elif first == -1:
            expected = -1 if second % 2 else 1
        else:
            # |first|**second >= 2**((bit_length(|first|)-1)*second).
            # Reject outside the actual result's capacity before computing pow.
            # Any remaining exact power has fewer than twice that many bits.
            if (abs(first).bit_length() - 1) * second >= abs(actual).bit_length():
                raise EngineError("Pandas Formula cannot preserve the exact integer result in its native dtype.")
            expected = first**second
        if actual != expected:
            raise EngineError("Pandas Formula cannot preserve the exact integer result in its native dtype.")


def _pandas_formula_result(left: Any, right: Any, operator: str) -> Any:
    import pandas as pd

    if operator == "modulo" or not any(
        isinstance(getattr(value, "dtype", None), pd.ArrowDtype) for value in (left, right)
    ):
        result = _pandas_formula(left, right, operator)
        _pandas_validate_integer_formula(left, right, operator, result)
        return result
    import pyarrow as pa

    try:
        return _pandas_formula(left, right, operator)
    except (pa.ArrowInvalid, OverflowError, TypeError) as error:
        return _pandas_arrow_formula_repair(left, right, operator, error, _pandas_formula)


def _pandas_modulo(left: Any, right: Any) -> Any:
    import numpy as np
    import pandas as pd

    if not isinstance(left, pd.Series) or not any(
        isinstance(getattr(value, "dtype", None), pd.ArrowDtype) for value in (left, right)
    ):
        return left % right
    import pyarrow as pa

    def integer_type(value: Any) -> Any:
        if not isinstance(value, pd.Series) or isinstance(value.dtype, pd.SparseDtype):
            return None
        if isinstance(value.dtype, pd.ArrowDtype):
            dtype = value.dtype.pyarrow_dtype
            return dtype if pa.types.is_integer(dtype) else None
        dtype = getattr(value.dtype, "numpy_dtype", value.dtype)
        if isinstance(dtype, np.dtype) and dtype.kind in "iu" and dtype.itemsize <= 8:
            return getattr(pa, f"{'u' if dtype.kind == 'u' else ''}int{dtype.itemsize * 8}")()
        return None

    left_type = integer_type(left)
    if left_type is None:
        return left % right
    right_type = integer_type(right)
    if isinstance(right, int) and not isinstance(right, bool):
        bounds = np.iinfo(left_type.to_pandas_dtype())
        if bounds.min <= right <= bounds.max:
            right_type = left_type
        elif -(2**63) <= right < 2**63:
            right_type = pa.int64()
        elif 0 <= right < 2**64:
            right_type = pa.uint64()
        else:
            raise EngineError("Arrow integer modulo requires an integer divisor within 64-bit capacity.")
        right = pd.Series(right, index=left.index, dtype=pd.ArrowDtype(right_type))
    if right_type is None:
        return left % right

    def magnitude(series: Any) -> tuple[Any, Any, Any]:
        missing = series.isna().to_numpy(dtype=bool)
        negative = series.lt(0).fillna(False).to_numpy(dtype=bool)
        bits = series.to_numpy(dtype=np.uint64, na_value=0)
        return np.where(negative, np.negative(bits), bits), negative, missing

    left_magnitude, left_negative, left_missing = magnitude(left)
    right_magnitude, right_negative, right_missing = magnitude(right)
    missing = left_missing | right_missing
    if np.any((right_magnitude == 0) & ~missing):
        raise EngineError("Arrow integer modulo requires a nonzero divisor where both operands are present.")
    # Unsigned magnitudes hold INT64_MIN exactly. Adjust a nonzero remainder
    # toward the divisor's sign, without a signed division overflow or float.
    remainder = np.remainder(left_magnitude, np.where(right_magnitude == 0, np.uint64(1), right_magnitude))
    remainder = np.where((left_negative != right_negative) & (remainder != 0), right_magnitude - remainder, remainder)
    signed = pa.types.is_signed_integer(right_type)
    width = max(left_type.bit_width, right_type.bit_width)
    result_type = getattr(pa, f"{'int' if signed else 'uint'}{width}")()
    if signed:
        remainder = remainder.astype(np.int64)
        remainder = np.where(right_negative, np.negative(remainder), remainder)
    values = pa.array(remainder, mask=missing, type=result_type)
    return pd.Series(pd.arrays.ArrowExtensionArray(values), index=left.index, name=left.name)


def _pandas_exact_numeric_extrema(minimum: Any, maximum: Any, semantic_type: str) -> dict[str, Any]:
    if semantic_type == "decimal" and (
        not isinstance(minimum, Decimal)
        or not isinstance(maximum, Decimal)
        or not minimum.is_finite()
        or not maximum.is_finite()
    ):
        return {}
    minimum_cell = normalize_cell(minimum)
    maximum_cell = normalize_cell(maximum)
    expected_kind = "integer" if semantic_type == "integer" else "decimal"
    if any(
        cell["kind"] != expected_kind
        or cell["isNull"]
        or cell["isNaN"]
        or not isinstance(cell.get("display"), str)
        or not cell["display"]
        or len(cell["display"]) > _MAX_EXACT_NUMERIC_EXTREMUM_CHARACTERS
        or (isinstance(cell.get("raw"), str) and len(cell["raw"]) > _MAX_EXACT_NUMERIC_EXTREMUM_CHARACTERS)
        for cell in (minimum_cell, maximum_cell)
    ):
        return {}
    try:
        if minimum > maximum:
            return {}
    except (ArithmeticError, TypeError, ValueError):
        return {}
    return {"exactMin": minimum_cell, "exactMax": maximum_cell}


def _pandas_decimal_profile_statistics(series: Any) -> dict[str, Decimal | None]:
    values = [item for item in series.array if not _pandas_is_missing_scalar(item)]
    if not values:
        return {"mean": None, "median": None, "q1": None, "q3": None, "std": None}
    if not all(isinstance(item, Decimal) for item in values):
        raise EngineError("Pandas decimal profiling received a non-decimal value.")

    def aggregate(operation: Callable[[], Decimal | None]) -> Decimal | None:
        try:
            with localcontext() as context:
                context.prec = 38
                context.Emax = MAX_EMAX
                context.Emin = MIN_EMIN
                return operation()
        except (ArithmeticError, TypeError, ValueError):
            return None

    def compensated_sum(items: Iterable[Decimal]) -> Decimal:
        # Retain Decimal residuals across cancellation instead of rounding every
        # input through float64 before the final approximate scalar conversion.
        total = Decimal(0)
        compensation = Decimal(0)
        for item in items:
            next_total = total + item
            compensation += (total - next_total) + item if abs(total) >= abs(item) else (item - next_total) + total
            total = next_total
        return total + compensation

    def mean() -> Decimal:
        return compensated_sum(values) / Decimal(len(values))

    def median() -> Decimal:
        ordered = sorted(values)
        middle = len(ordered) // 2
        if len(ordered) % 2:
            return ordered[middle]
        return (ordered[middle - 1] + ordered[middle]) / Decimal(2)

    def quantile(fraction: Decimal) -> Decimal:
        ordered = sorted(values)
        if len(ordered) == 1:
            return ordered[0]
        position = Decimal(len(ordered) - 1) * fraction
        lower = int(position)
        upper = min(lower + 1, len(ordered) - 1)
        weight = position - Decimal(lower)
        return ordered[lower] + (ordered[upper] - ordered[lower]) * weight

    def standard_deviation() -> Decimal | None:
        if len(values) < 2:
            return None
        average = mean()
        squared_difference_total = compensated_sum((item - average) ** 2 for item in values)
        return (squared_difference_total / Decimal(len(values) - 1)).sqrt()

    return {
        "mean": aggregate(mean),
        "median": aggregate(median),
        "q1": aggregate(lambda: quantile(Decimal("0.25"))),
        "q3": aggregate(lambda: quantile(Decimal("0.75"))),
        "std": aggregate(standard_deviation),
    }


def _maybe_float(value: Any) -> float | None:
    try:
        result = None if value is None else float(value)
        return result if result is None or isfinite(result) else None
    except (TypeError, ValueError):
        return None
    except OverflowError:
        if type(value) is not int:
            raise
        return None


def _pandas_numeric_visualization(series: Any, max_bins: int = 20) -> dict[str, Any]:
    import numpy as np

    values = series.to_numpy(dtype=np.float64, na_value=np.nan, copy=False)
    finite_mask = np.isfinite(values)
    finite_count = int(np.count_nonzero(finite_mask))
    if finite_count == 0:
        return {"kind": "numeric", "bins": []}

    finite_values = values if finite_count == values.size else values[finite_mask]
    minimum = float(np.min(finite_values))
    maximum = float(np.max(finite_values))
    bin_count = numeric_histogram_bin_count(finite_count, int(np.unique(finite_values).size), max_bins)
    edges = numeric_histogram_edges(minimum, maximum, bin_count)
    if not edges:
        return {"kind": "numeric", "bins": []}
    if minimum == maximum:
        return numeric_visualization_from_bin_counts(minimum, maximum, [finite_count])

    counts, _ = np.histogram(finite_values, bins=np.asarray(edges, dtype=np.float64))
    return numeric_visualization_from_bin_counts(minimum, maximum, counts)


def _missing_value_counts(series: Any) -> tuple[int, int]:
    import numpy as np
    import pandas as pd

    dtype = series.dtype
    if (
        type(series) is pd.Series
        and pd.api.types.is_object_dtype(dtype)
        and pd.api.types.infer_dtype(series.to_numpy(copy=False), skipna=False) == "string"
    ):
        return 0, 0
    if type(series) is pd.Series and isinstance(dtype, pd.StringDtype):
        # The str dtype marks missing text with NaN, which is still null.
        return int(series.isna().sum()), 0
    if isinstance(dtype, np.dtype):
        if dtype.kind in {"i", "u", "b"}:
            return 0, 0
        if dtype.kind in {"f", "M", "m"}:
            missing = _pandas_native_missing_mask(series, nan=dtype.kind == "f")
            if missing is not None:
                count = int(np.count_nonzero(missing))
                return (0, count) if dtype.kind == "f" else (count, 0)
        if dtype.kind == "f":
            return 0, int(series.isna().sum())
        if dtype.kind in {"M", "m"}:
            return int(series.isna().sum()), 0
    return int(_null_mask(series).sum()), int(_nan_mask(series).sum())


def _null_mask(series: Any) -> Any:
    return _scalar_mask(series, _is_null_value)


def _nan_mask(series: Any) -> Any:
    return _scalar_mask(series, _is_nan_value)


def _pandas_fill_missing_from_columns(target: Any, fallbacks: Iterable[Any]) -> Any:
    import pandas as pd

    original = target
    target = _pandas_scalar_values(target)
    result = target.copy()
    filled = False
    semantic_type = _pandas_semantic_type(target)
    decimal_spec = _pandas_decimal_spec(target, _pandas_present_values(target)) if semantic_type == "decimal" else None
    datetime_awareness = _pandas_datetime_awareness(target) if semantic_type == "datetime" else None
    for fallback in fallbacks:
        remaining = _null_mask(result) | _nan_mask(result)
        if not bool(remaining.any()):
            break
        available = ~(_null_mask(fallback) | _nan_mask(fallback))
        take = remaining & available
        if not bool(take.any()):
            continue

        fallback = _pandas_scalar_values(fallback)
        candidate = fallback.astype("string") if isinstance(result.dtype, pd.StringDtype) else fallback
        selected = take.to_numpy(dtype=bool)
        try:
            assignment = candidate.where(take)
            if decimal_spec is not None:
                precision, scale = decimal_spec
                selected_values = candidate.iloc[selected].array
                if not all(isinstance(value, Decimal) for value in selected_values):
                    raise TypeError("an ordered fallback contains a non-decimal selected value")
                normalized = [decimal_at_scale(value, precision, scale) for value in selected_values]
                assignment = assignment.copy()
                assignment.iloc[selected] = normalized
                assignment = assignment.astype(result.dtype)
            if datetime_awareness is not None:
                if isinstance(candidate.dtype, pd.ArrowDtype) and str(candidate.dtype.pyarrow_dtype).startswith(
                    "timestamp"
                ):
                    if _pandas_datetime_awareness(candidate) != datetime_awareness:
                        expected = "timezone-aware" if datetime_awareness else "timezone-naive"
                        raise EngineError(f"The replacement datetime must be {expected} to match the selected column.")
                else:
                    selected_values = candidate.iloc[selected].array
                    if not all(isinstance(value, datetime) for value in selected_values):
                        raise TypeError("an ordered fallback contains a non-datetime selected value")
                    for value in selected_values:
                        require_datetime_fill_awareness(value, datetime_awareness)
                assignment = assignment.astype(result.dtype)
            if isinstance(result.dtype, pd.CategoricalDtype):
                if not bool(candidate.iloc[selected].isin(result.cat.categories).all()):
                    raise TypeError("an ordered fallback introduces a new category")
                assignment = assignment.astype(result.dtype)
            updated = result.mask(take, assignment)
        except (TypeError, ValueError, OverflowError) as error:
            if not isinstance(result.dtype, pd.CategoricalDtype):
                raise EngineError(
                    f"A fallback column is incompatible with the selected Pandas target column: {error}"
                ) from error
            # Preserve the category dtype while every actually selected label
            # belongs to its existing levels.  Widen to Pandas StringDtype only
            # when an ordered fallback introduces a new selected label.
            result = result.astype("string")
            candidate = fallback.astype("string")
            try:
                assignment = candidate.where(take)
                updated = result.mask(take, assignment)
            except (TypeError, ValueError, OverflowError) as widened_error:
                raise EngineError(
                    f"A fallback column is incompatible with the selected Pandas text column: {widened_error}"
                ) from widened_error

        # Pandas can silently wrap narrow integers or round narrow floats when
        # ``mask`` assigns a wider same-family series.  Compare only the cells
        # selected by this ordered fallback before accepting the assignment.
        expected = assignment.iloc[selected].reset_index(drop=True)
        actual = updated.iloc[selected].reset_index(drop=True)
        try:
            exact = actual.eq(expected).fillna(False)
        except (TypeError, ValueError) as error:
            raise EngineError(
                f"A fallback column cannot be compared exactly with the selected Pandas target column: {error}"
            ) from error
        if not bool(exact.all()):
            raise EngineError(
                "A fallback column cannot be represented exactly in the selected Pandas target column. "
                "Convert the target column to a wider type first."
            )
        result = updated
        filled = True
    return result if filled else original.copy()


def _pandas_fill_missing_directional(
    frame: Any,
    target_position: int,
    order_rules: Sequence[tuple[int, bool, Literal["first", "last"]]],
    direction: str,
    max_gap: int | None,
) -> Any:
    """Fill complete missing runs in calculation order, then restore source order."""

    import numpy as np

    series = frame.iloc[:, target_position]
    missing = _null_mask(series) | _nan_mask(series)
    if not bool(missing.any()):
        return series.copy()

    order = np.arange(len(frame), dtype=np.int64)
    for position, ascending, nulls in reversed(order_rules):
        relative_order = _pandas_sort_order(
            _pandas_take_rows(frame.iloc[:, [position]], order).iloc[:, 0], ascending, nulls
        )
        order = order[relative_order]

    original = series
    series = _pandas_scalar_values(series)
    ordered_missing = (_null_mask(series) | _nan_mask(series)).to_numpy(dtype=bool)[order]
    kept = _open_wrangler_fill_directional_gaps(ordered_missing, direction, max_gap)
    if kept is None:
        return original.copy()
    inverse = np.empty(len(order), dtype=np.int64)
    inverse[order] = np.arange(len(order), dtype=np.int64)
    # Taking from the column's own storage keeps its dtype and exact values, such as Arrow extrema.
    restored = series.take(order[kept][inverse])
    restored.index = series.index
    return restored


def _pandas_fill_missing_linear_interpolation(
    frame: Any,
    target_position: int,
    coordinate_position: int,
    max_gap: int | None,
) -> Any:
    """Interpolate bracketed missing runs by coordinate distance and restore row order."""

    import numpy as np

    original = frame.iloc[:, target_position]
    series = _pandas_dictionary_values(original)
    if _pandas_semantic_type(series) != "float":
        raise EngineError("Linear interpolation requires a floating-point target column.")
    native = _pandas_native_linear_coordinates(frame.iloc[:, coordinate_position])
    if native is None:
        coordinates = _pandas_linear_coordinate_values(frame.iloc[:, coordinate_position])
        if len(set(coordinates)) != len(coordinates):
            raise EngineError("Linear interpolation requires unique coordinate values.")
        try:
            order = np.asarray(sorted(range(len(coordinates)), key=coordinates.__getitem__), dtype=np.int64)
        except (TypeError, ValueError, OverflowError) as error:
            raise EngineError(f"Linear interpolation coordinates cannot be ordered: {error}") from error
        ordered_coordinates: Any = [coordinates[int(position)] for position in order]
        integral = whole_arrays = False
    else:
        native_coordinates, integral = native
        order = np.argsort(native_coordinates, kind="stable")
        ordered_coordinates = native_coordinates[order]
        if bool((ordered_coordinates[1:] == ordered_coordinates[:-1]).any()):
            raise EngineError("Linear interpolation requires unique coordinate values.")
        # The helper divides integer coordinates in the ambient decimal context, so it honors that context's traps.
        traps = getcontext().traps
        whole_arrays = (
            isinstance(series.dtype, np.dtype)
            and series.dtype == np.float64
            and not (integral and (traps[Inexact] or traps[Rounded]))
        )

    ordered = series.iloc[order].reset_index(drop=True)
    ordered_missing = (_null_mask(ordered) | _nan_mask(ordered)).to_numpy(dtype=bool)
    if whole_arrays:
        result = _pandas_fill_float64_linear_gaps(ordered, ordered_coordinates, integral, ordered_missing, max_gap)
    else:
        if native is not None:
            ordered_coordinates = ordered_coordinates.tolist()
        result = _pandas_fill_linear_gaps(ordered, ordered_coordinates, ordered_missing, max_gap, EngineError)
    if result is None:
        return original.copy()
    try:
        result = result.astype(series.dtype)
    except (TypeError, ValueError, OverflowError) as error:
        raise EngineError(f"Linear interpolation cannot preserve the Pandas target type: {error}") from error
    inverse = np.empty(len(order), dtype=np.int64)
    inverse[order] = np.arange(len(order), dtype=np.int64)
    restored = result.iloc[inverse].copy()
    restored.index = series.index
    restored.name = series.name
    return restored


def _pandas_linear_coordinate_values(series: Any) -> list[Any]:
    import numpy as np
    import pandas as pd

    result = []
    for value in series.array:
        if _is_null_value(value) or _is_nan_value(value):
            raise EngineError("Linear interpolation requires every coordinate value to be present and finite.")
        if isinstance(value, (pd.Timestamp, datetime, np.datetime64)):
            try:
                timestamp = pd.Timestamp(value)
                if cast(bool, pd.isna(timestamp)):
                    raise ValueError("missing datetime")
                result.append(int(timestamp.value))
            except (TypeError, ValueError, OverflowError) as error:
                raise EngineError(f"Linear interpolation has an invalid datetime coordinate: {error}") from error
            continue
        if isinstance(value, date):
            result.append(value.toordinal())
            continue
        if isinstance(value, Decimal):
            if not value.is_finite():
                raise EngineError("Linear interpolation requires every coordinate value to be present and finite.")
            result.append(value)
            continue
        if isinstance(value, Integral) and not isinstance(value, (bool, np.bool_)):
            result.append(int(value))
            continue
        if isinstance(value, Real) and not isinstance(value, (bool, np.bool_)):
            numeric = float(value)
            if not isfinite(numeric):
                raise EngineError("Linear interpolation requires every coordinate value to be present and finite.")
            result.append(numeric)
            continue
        raise EngineError("Linear interpolation coordinates must contain only numeric, date, or datetime values.")
    return result


def _pandas_native_linear_coordinates(series: Any) -> tuple[Any, bool] | None:
    """Return NumPy integer, float or datetime coordinates as ``(values, integral)``.

    The values equal ``_pandas_linear_coordinate_values``: exact integers, float64 values or nanoseconds since the
    epoch. Other storage, and datetimes that may not fit in nanoseconds, return None for the per-value checks.
    """

    import numpy as np
    import pandas as pd

    if isinstance(series.dtype, pd.DatetimeTZDtype):
        series = series.dt.tz_convert(None)
    dtype = series.dtype
    if not isinstance(dtype, np.dtype):
        return None
    values = series.to_numpy()
    if dtype.kind == "i" or (dtype.kind == "u" and (len(values) == 0 or int(values.max()) <= np.iinfo(np.int64).max)):
        return values.astype(np.int64, copy=False), True
    if dtype.kind == "f":
        values = values.astype(np.float64, copy=False)
        if not bool(np.isfinite(values).all()):
            raise EngineError("Linear interpolation requires every coordinate value to be present and finite.")
        return values, False
    if dtype.kind != "M":
        return None
    unit, count = np.datetime_data(dtype)
    scale = {"ns": 1, "us": 1_000, "ms": 1_000_000, "s": 1_000_000_000}.get(unit)
    if scale is None or count != 1:
        return None
    present = ~np.isnat(values)
    ticks = values.view(np.int64)
    if scale != 1 and bool(present.any()) and int(np.abs(ticks[present]).max()) > np.iinfo(np.int64).max // scale:
        return None
    if not bool(present.all()):
        raise EngineError("Linear interpolation requires every coordinate value to be present and finite.")
    return ticks * scale, True


def _pandas_fill_float64_linear_gaps(
    ordered: Any,
    coordinates: Any,
    integral: bool,
    missing: Any,
    max_gap: int | None,
) -> Any:
    """Fill a float64 target like ``_pandas_fill_linear_gaps``, with the same arithmetic over whole arrays.

    ``coordinates`` are the ordered NumPy coordinates, and ``integral`` says they are exact integers.
    """

    import numpy as np
    import pandas as pd

    values = ordered.to_numpy(dtype=np.float64, copy=True)
    edges = np.diff(missing.astype(np.int8), prepend=0, append=0)
    starts = np.flatnonzero(edges == 1)
    ends = np.flatnonzero(edges == -1)
    kept = (starts > 0) & (ends < len(values))
    if max_gap is not None:
        kept &= ends - starts <= max_gap
    starts, ends = starts[kept], ends[kept]
    kept = np.isfinite(values[starts - 1]) & np.isfinite(values[ends])
    starts, ends = starts[kept], ends[kept]
    if len(starts) == 0:
        return None
    lengths = ends - starts
    run = np.repeat(np.arange(len(starts)), lengths)
    positions = np.arange(len(run)) + np.repeat(starts - (np.cumsum(lengths) - lengths), lengths)
    left, right = values[starts - 1][run], values[ends][run]
    current = coordinates[positions]
    left_coordinate, right_coordinate = coordinates[starts - 1][run], coordinates[ends][run]
    with np.errstate(all="ignore"):
        if not integral:
            denominator = right_coordinate - left_coordinate
            weight = np.where(
                np.isfinite(denominator),
                (current - left_coordinate) / denominator,
                (current / 2.0 - left_coordinate / 2.0) / (right_coordinate / 2.0 - left_coordinate / 2.0),
            )
        elif int(coordinates[-1]) - int(coordinates[0]) <= 2**53:
            # Differences up to 2**53 are exact doubles, so one division rounds like the helper's exact quotient.
            weight = (current - left_coordinate).astype(np.float64) / (right_coordinate - left_coordinate).astype(
                np.float64
            )
        else:
            weight = np.fromiter(
                map(
                    _pandas_linear_interpolation_weight,
                    current.tolist(),
                    left_coordinate.tolist(),
                    right_coordinate.tolist(),
                ),
                dtype=np.float64,
                count=len(run),
            )
        if not bool((np.isfinite(weight) & (weight >= 0.0) & (weight <= 1.0)).all()):
            raise EngineError(
                "Linear interpolation failed for the selected coordinates: "
                "coordinate distance produced a non-finite interpolation weight"
            )
        tiny = 2.2250738585072014e-308
        values[positions] = np.where(
            (left == right) & (left != 0),
            left,
            np.where(
                (weight == 0.5) & (np.abs(left) < tiny) & (np.abs(right) < tiny),
                (left + right) / 2.0,
                (1.0 - weight) * left + weight * right,
            ),
        )
    return pd.Series(values, index=ordered.index, name=ordered.name)


def _pandas_fill_missing_grouped_statistic(
    frame: Any,
    target_position: int,
    key_positions: Sequence[int],
    statistic: str,
) -> Any:
    import pandas as pd

    series = frame.iloc[:, target_position]
    missing = (_null_mask(series) | _nan_mask(series)).to_numpy(dtype=bool)
    if not missing.any():
        return series.copy()

    original = series
    series = _pandas_scalar_values(series)
    prepared_keys = []
    for position in key_positions:
        key_series = _pandas_scalar_values(frame.iloc[:, position]).reset_index(drop=True)
        if isinstance(key_series.dtype, pd.CategoricalDtype):
            # Pandas omits the missing group for an observed categorical even
            # with dropna=False.  Group the values as objects so null category
            # rows participate in the same missing-key group as every other
            # nullable key dtype.
            key_series = key_series.astype(object)
        if _pandas_grouped_identity_required(key_series):
            _pandas_validate_query_values(key_series)
            key_series = pd.Series(
                [
                    pd.NA if _is_null_value(value) or _is_nan_value(value) else _pandas_grouped_scalar_identity(value)
                    for value in key_series.array
                ],
                dtype=object,
            )
        if pd.api.types.is_float_dtype(key_series.dtype):
            key_series = _pandas_prepare_float_group_key(key_series)
        else:
            keys = _pandas_numeric_key(key_series)
            if keys is not key_series or _pandas_semantic_type(key_series) == "integer":
                key_series = _pandas_factorize_group_key(key_series, keys)[0]
        prepared_keys.append(key_series)
    key_frame = pd.concat(prepared_keys, axis=1, ignore_index=True)
    groups = key_frame.groupby(list(key_frame.columns), dropna=False, sort=False, observed=True).indices.values()
    semantic_type = _pandas_semantic_type(series)
    exact_identity = statistic == "mostFrequent" and _pandas_grouped_identity_required(series)

    result = series.copy()
    filled = False
    try:
        source = series.reset_index(drop=True)
        for positions in groups:
            missing_positions = positions[missing[positions]]
            if not len(missing_positions):
                continue
            present_positions = positions[~missing[positions]]
            fill_value = _pandas_fill_statistic(
                series,
                list(source.iloc[present_positions].array),
                statistic,
                semantic_type,
                required=False,
                exact_identity=exact_identity,
            )
            if fill_value is None:
                continue
            result.iloc[missing_positions] = fill_value
            filled = True
    except (TypeError, ValueError, OverflowError) as error:
        raise EngineError(f"A grouped fill value is incompatible with the selected Pandas column: {error}") from error
    return result if filled else original.copy()


def _pandas_grouped_identity_required(series: Any) -> bool:
    import pandas as pd

    if not pd.api.types.is_object_dtype(series.dtype):
        return False
    semantic_type = _pandas_semantic_type(series)
    if semantic_type in {"list", "struct"}:
        return True
    return semantic_type == "string" and pd.api.types.infer_dtype(series, skipna=True) not in {
        "string",
        "unicode",
        "empty",
    }


def _pandas_grouped_scalar_identity(value: Any) -> tuple[Any, ...]:
    """Return exact, hashable identity for a public scalar stored in an object column."""

    if isinstance(value, bool):
        return ("boolean", bool(value))
    if isinstance(value, Integral):
        return ("integer", int(value))
    if isinstance(value, Decimal):
        return ("decimal", value)
    if isinstance(value, Real):
        return ("float", float(value))
    if isinstance(value, str):
        return ("string", value)
    if isinstance(value, datetime):
        return ("datetime", value)
    if isinstance(value, date):
        return ("date", value)
    if isinstance(value, timedelta):
        return ("duration", value)
    if isinstance(value, bytes):
        return ("binary", value)
    try:
        hash(value)
    except TypeError as error:
        raise EngineError("Grouped fills require scalar Pandas group keys and most-common values.") from error
    return (type(value).__module__, type(value).__qualname__, value)


def _pandas_fill_statistic(
    series: Any,
    values: list[Any],
    statistic: str,
    semantic_type: str,
    *,
    required: bool,
    exact_identity: bool = False,
) -> Any | None:
    import numpy as np

    if not values:
        if not required:
            return None
        if statistic == "mostFrequent":
            raise EngineError("This column has no non-missing values. Choose a specific value.")
        raise EngineError(
            f"Cannot fill with the {statistic} because the selected column has no present numeric values."
        )

    if statistic == "mostFrequent":
        from collections import Counter

        originals: dict[Any, Any] = {}
        try:
            if exact_identity:
                identities = [_pandas_grouped_scalar_identity(value) for value in values]
                counts = Counter(identities)
                originals = dict(zip(identities, values, strict=True))
            else:
                counts = Counter(values)
                if not required:
                    originals = {value: value for value in values}
        except TypeError as error:
            message = (
                "Most common value is unavailable for values that cannot be compared exactly."
                if required
                else "Grouped most-common fill is unavailable for values that cannot be compared exactly."
            )
            raise EngineError(message) from error
        highest = max(counts.values())
        winners = [value for value, count in counts.items() if count == highest]
        if len(winners) == 1:
            if required and not exact_identity:
                return winners[0]
            return originals[winners[0]]
        if required:
            raise EngineError(
                f"This column has no single most common value: {len(winners)} values are tied. Choose a specific value."
            )
        return None

    if statistic == "median":
        ordered = sorted(values)
        lower = ordered[(len(ordered) - 1) // 2]
        upper = ordered[len(ordered) // 2]
        if semantic_type == "integer":
            return exact_integer_median(lower, upper)
        if semantic_type == "decimal":
            return exact_decimal_median(lower, upper, *_pandas_decimal_spec(series, values))
        try:
            result = safe_float_midpoint(lower, upper)
        except (TypeError, ValueError, OverflowError) as error:
            scope = "" if required else "grouped "
            raise EngineError(f"Cannot calculate a {scope}numeric median: {error}") from error
        if isnan(result):
            if required:
                raise EngineError("Cannot fill with the median because the selected column has no finite median.")
            return None
        return result

    try:
        values_array = np.asarray(values, dtype=np.float64)
    except (OverflowError, TypeError, ValueError) as error:
        if not required:
            raise
        raise EngineError(
            "Cannot fill with the mean because the selected column contains a value that cannot be represented "
            "as a floating-point number."
        ) from error
    has_positive_infinity = bool(np.isposinf(values_array).any())
    has_negative_infinity = bool(np.isneginf(values_array).any())
    if has_positive_infinity and has_negative_infinity:
        if required:
            raise EngineError("Cannot fill with the mean because positive and negative infinity make it undefined.")
        return None
    if has_positive_infinity:
        return float("inf")
    if has_negative_infinity:
        return float("-inf")
    scale = float(np.max(np.abs(values_array)))
    if scale == 0:
        return 0.0
    scaled_mean = float(np.mean(values_array / scale))
    return max(-1.0, min(1.0, scaled_mean)) * scale


def _pandas_fill_missing(series: Any, replacement: Mapping[str, Any]) -> Any:
    import pandas as pd

    original = series
    series = _pandas_scalar_values(series)
    missing = _null_mask(series) | _nan_mask(series)
    replacement_kind = replacement.get("kind")
    semantic_type = _pandas_semantic_type(series)
    if replacement_kind in {"mean", "median", "mostFrequent"}:
        if replacement_kind == "mean" and semantic_type != "float":
            raise EngineError("Mean fill requires a floating-point column.")
        if not bool(missing.any()):
            return original.copy()
        present = [value for value, is_missing in zip(series.array, missing.array, strict=True) if not is_missing]
        fill_value = _pandas_fill_statistic(series, present, str(replacement_kind), semantic_type, required=True)
        try:
            return series.copy().mask(missing, fill_value)
        except (TypeError, ValueError) as error:
            label = "most common value" if replacement_kind == "mostFrequent" else replacement_kind
            raise EngineError(f"The {label} is incompatible with the selected Pandas column: {error}") from error

    fill_value = decode_fill_replacement(replacement)
    if semantic_type == "decimal":
        precision, scale = _pandas_decimal_spec(
            series,
            [value for value, is_missing in zip(series.array, missing.array, strict=True) if not is_missing],
        )
        fill_value = decimal_at_scale(Decimal(fill_value), precision, scale)
    elif semantic_type == "datetime":
        fill_value = require_datetime_fill_awareness(fill_value, _pandas_datetime_awareness(series))
    if not bool(missing.any()):
        return original.copy()
    target = series.astype("string") if isinstance(series.dtype, pd.CategoricalDtype) else series.copy()
    try:
        return target.mask(missing, fill_value)
    except (TypeError, ValueError) as error:
        raise EngineError(f"The replacement value is incompatible with the selected Pandas column: {error}") from error


def _pandas_decimal_spec(series: Any, present: list[Any]) -> tuple[int, int]:
    arrow_type = getattr(series.dtype, "pyarrow_dtype", None)
    if arrow_type is not None and hasattr(arrow_type, "precision") and hasattr(arrow_type, "scale"):
        return int(arrow_type.precision), int(arrow_type.scale)
    decimals = [value for value in present if isinstance(value, Decimal) and value.is_finite()]
    if len(decimals) != len(present) or not decimals:
        raise EngineError("The selected Pandas decimal column has no portable native scale.")
    scale = max(max(-int(value.as_tuple().exponent), 0) for value in decimals)
    for value in decimals:
        decimal_at_scale(value, 38, scale)
    return 38, scale


def _pandas_datetime_awareness(series: Any) -> bool:
    import pandas as pd

    if isinstance(series.dtype, pd.DatetimeTZDtype):
        return True
    if pd.api.types.is_datetime64_dtype(series.dtype):
        return False
    arrow_type = getattr(series.dtype, "pyarrow_dtype", None)
    if arrow_type is not None and str(arrow_type).startswith("timestamp"):
        return getattr(arrow_type, "tz", None) is not None
    present = [value for value in series.array if not _pandas_is_missing_scalar(value)]
    awareness = {value.tzinfo is not None and value.utcoffset() is not None for value in present}
    if len(awareness) != 1:
        raise EngineError("The selected Pandas datetime column mixes timezone-aware and timezone-naive values.")
    return awareness.pop()


def _pandas_arrow_temporal_array(series: Any, *, categorical: bool = False) -> Any:
    import pandas as pd

    # Decode category codes only for output; execution retains native categorical storage.
    if categorical and isinstance(series.dtype, pd.CategoricalDtype):
        values = series if isinstance(series, pd.Categorical) else series.array
        dtype = values.categories.dtype
        if not isinstance(dtype, pd.ArrowDtype):
            return None
        import pyarrow as pa

        if pa.types.is_timestamp(dtype.pyarrow_dtype) or pa.types.is_duration(dtype.pyarrow_dtype):
            return cast(
                "pd.arrays.ArrowExtensionArray", values.categories.array.take(values.codes, allow_fill=True)
            ).__arrow_array__()
        return None
    if not isinstance(series.dtype, pd.ArrowDtype):
        return None
    import pyarrow as pa

    dtype = _pandas_dictionary_value_type(series) or series.dtype.pyarrow_dtype
    if not (pa.types.is_timestamp(dtype) or pa.types.is_duration(dtype)):
        return None
    return _pandas_dictionary_values(series).array.__arrow_array__()


def _pandas_narrow_float_type(dtype: Any) -> Any:
    import numpy as np
    import pandas as pd

    if isinstance(dtype, pd.SparseDtype):
        dtype = dtype.subtype
    if isinstance(dtype, np.dtype):
        return dtype.type if dtype.type in (np.float32, np.float16) else None
    if isinstance(dtype, pd.Float32Dtype):
        return np.float32
    if isinstance(dtype, pd.ArrowDtype):
        return {"float": np.float32, "halffloat": np.float16}.get(str(dtype.pyarrow_dtype))
    return None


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


def _pandas_temporal_output_values(values: Any, array: Any, *, nan_is_missing: bool = False) -> Iterable[Any]:
    import numpy as np
    import pandas as pd

    _pandas_require_nested_timestamp_boxing(values)
    categorical = isinstance(values.dtype, pd.CategoricalDtype)
    # Only float columns hold NaN values; Pandas marks other missing values with NaN.
    nan_is_missing = nan_is_missing or categorical or isinstance(values.dtype, pd.StringDtype)
    if array is None:
        dtype = values.dtype.subtype if isinstance(values.dtype, pd.SparseDtype) else values.dtype
        if isinstance(dtype, np.dtype) and dtype.kind == "m":
            unit, multiplier = np.datetime_data(dtype)
            if multiplier != 1 and unit in {"W", "D", "h", "m", "s", "ms", "us", "ns"}:
                yield from values.to_numpy(copy=False)
                return
        if categorical:
            categories = cast(pd.CategoricalDtype, values.dtype).categories
            dtype = categories.dtype
            if isinstance(dtype, np.dtype) and dtype.kind == "m" and np.datetime_data(dtype)[1] != 1:
                native = categories.to_numpy(copy=False)
                codes = values.codes if isinstance(values, pd.Categorical) else values.array.codes
                yield from (native[code] if code >= 0 else pd.NaT for code in codes)
                return
        narrow = _pandas_narrow_float_type(dtype)
        if not nan_is_missing and narrow is None:
            yield from values
            return
        for value in values:
            if nan_is_missing and isinstance(value, (float, np.floating)) and value != value:
                value = None
            elif narrow is not None and type(value) is float:
                # Iteration widens to Python floats; cells need the narrow type to show 0.1.
                value = narrow(value)
            yield value
        return
    import pyarrow as pa

    if not pa.types.is_duration(array.type):
        if categorical:
            yield from (
                pd.Timestamp(scalar.value, unit=array.type.unit, tz=array.type.tz) if scalar.is_valid else pd.NA
                for scalar in array
            )
        else:
            yield from values
        return

    dictionary = _pandas_dictionary_value_type(values) is not None or categorical
    unit = array.type.unit
    for scalar in array:
        if not scalar.is_valid:
            yield pd.NA
            continue
        if dictionary and unit != "ns":
            microseconds = scalar.value * {"s": 1_000_000, "ms": 1_000, "us": 1}[unit]
            days, remainder = divmod(microseconds, 86_400_000_000)
            if -999_999_999 <= days <= 999_999_999:
                yield timedelta(days=days, microseconds=remainder)
                continue
        yield pd.Timedelta(np.timedelta64(scalar.value, unit))


def _pandas_temporal_cell(value: Any, scalar: Any) -> dict[str, Any]:
    if scalar is None or type(value).__name__ != "NaTType":
        return normalize_cell(value)
    if not scalar.is_valid:
        return normalize_cell(None)
    import pyarrow as pa

    scale = {"s": 1, "ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[scalar.type.unit]
    if pa.types.is_duration(scalar.type):
        return {
            "kind": "duration",
            "raw": duration_seconds_raw(scalar.value, scale),
            "display": duration_display(scalar.value, scale),
            "isNull": False,
            "isNaN": False,
        }
    seconds, remainder = divmod(scalar.value, scale)
    coarse = pa.scalar(seconds, type=pa.timestamp("s", tz=scalar.type.tz)).as_py()
    display = datetime_isoformat(coarse, nanoseconds=remainder * (1_000_000_000 // scale))
    return {"kind": "datetime", "raw": display, "display": display, "isNull": False, "isNaN": False}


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

    strings = getattr(np, "strings", np.char)
    text = labels if query.match_case or folded else strings.lower(labels)
    needle = query.needle()
    return np.asarray(text == needle if query.whole_cell else strings.find(text, needle) >= 0, dtype=bool)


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


def _pandas_temporal_text(value: Any, scalar: Any) -> str:
    if scalar is not None and scalar.is_valid and type(value).__name__ == "NaTType":
        import pyarrow as pa

        if pa.types.is_duration(scalar.type):
            # Pandas can't box the minimum tick, so its native text names the ticks and the unit.
            return f"{scalar.value} {scalar.type.unit}"
        return str(_pandas_temporal_cell(value, scalar)["display"])
    import numpy as np
    import pandas as pd

    if type(value) is pd.Timestamp:
        return datetime_isoformat(value, sep=" ")
    if isinstance(value, (float, np.floating)):
        # Ties rank by the published label, as in 0.1 for single precision and Infinity.
        return str(normalize_cell(value)["display"])
    return str(value)


def _pandas_native_missing_mask(series: Any, *, nan: bool) -> Any:
    from builtins import len, type

    import numpy as np
    import pandas as pd

    if type(series) is not pd.Series:
        return None
    dtype = series.dtype
    array = series.array
    if (
        (type(dtype) is pd.StringDtype and type(array) is pd.StringDtype.construct_array_type(dtype))
        or (type(dtype) is pd.CategoricalDtype and type(array) is pd.Categorical)
        or (
            isinstance(dtype, np.dtype)
            and dtype.kind == "O"
            and pd.api.types.infer_dtype(series, skipna=True) not in {"floating", "mixed-integer-float"}
        )
    ):
        # Only float columns hold NaN values; Pandas marks other missing values with NaN.
        if nan:
            return np.zeros(len(series), dtype=bool)
        try:
            return series.isna().to_numpy()
        except ArithmeticError:
            from decimal import Decimal

            # Pandas compares a signaling Decimal NaN with itself.
            return np.fromiter(
                (
                    value.is_nan() if isinstance(value, Decimal) else pd.api.types.is_scalar(value) and pd.isna(value)
                    for value in array
                ),
                dtype=bool,
                count=len(series),
            )
    if isinstance(dtype, np.dtype):
        kind = dtype.kind
        if kind not in {"i", "u", "b", "f", "M", "m"}:
            return None
        if nan and kind == "f":
            return np.isnan(series.to_numpy(copy=False))
        if not nan and kind in {"M", "m"}:
            return np.isnat(series.to_numpy(copy=False))
        return np.zeros(len(series), dtype=bool)
    if type(array) in (pd.arrays.IntegerArray, pd.arrays.BooleanArray):
        return np.zeros(len(series), dtype=bool) if nan else array.isna()
    return None


def _scalar_mask(series: Any, predicate: Any) -> Any:
    if predicate is _is_null_value or predicate is _is_nan_value:
        import pandas as pd

        missing = _pandas_native_missing_mask(series, nan=predicate is _is_nan_value)
        if missing is not None:
            return pd.Series(missing, index=series.index, dtype=bool)
        if isinstance(series.dtype, pd.CategoricalDtype) and series.cat.categories.dtype.kind in {"M", "m"}:
            return series.isna() if predicate is _is_null_value else pd.Series(False, index=series.index, dtype=bool)
        array = _pandas_arrow_temporal_array(series)
        if array is not None:
            if predicate is _is_nan_value:
                return series.__class__(False, index=series.index, dtype=bool)
            return series.__class__(array.is_null().to_numpy(), index=series.index, dtype=bool)
    return series.__class__([predicate(value) for value in series.array], index=series.index, dtype=bool)


def _is_nan_value(value: Any) -> bool:
    if isinstance(value, Decimal):
        return value.is_nan()
    if not isinstance(value, Real) or isinstance(value, bool):
        return False
    try:
        return isnan(float(str(value)))
    except (TypeError, ValueError, OverflowError):
        return False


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


_PANDAS_CSV_DURATION_HELPERS = '''def format_duration_column(series):
    """Format one duration column as Python timedelta text for CSV export."""
    scales = {
        "W": (604800, 1), "D": (86400, 1), "h": (3600, 1), "m": (60, 1), "s": (1, 1),
        "ms": (1, 1_000), "us": (1, 1_000_000), "ns": (1, 1_000_000_000),
        "ps": (1, 10**12), "fs": (1, 10**15), "as": (1, 10**18),
    }
    out = []
    for value in series.tolist():
        if pd.isna(value):
            out.append(None)
            continue
        if isinstance(value, pd.Timedelta):
            value = value.asm8
        if isinstance(value, timedelta):
            ticks, scale = (value.days * 86400 + value.seconds) * 1_000_000 + value.microseconds, 1_000_000
        elif isinstance(value, np.timedelta64):
            unit, multiplier = np.datetime_data(value.dtype)
            if unit not in scales:
                out.append(str(value))
                continue
            factor, scale = scales[unit]
            ticks = int(value.view(np.int64)) * multiplier * factor
        else:
            out.append(str(value))
            continue
        days, remainder = divmod(ticks, 86_400 * scale)
        seconds, fraction = divmod(remainder, scale)
        minutes, second = divmod(seconds, 60)
        hour, minute = divmod(minutes, 60)
        text = f"{hour}:{minute:02d}:{second:02d}"
        if fraction:
            digits = 6
            while fraction * 10**digits % scale:
                digits += 3
            text += "." + str(fraction * 10**digits // scale).rjust(digits, "0")
        out.append(f"{days} day{'' if abs(days) == 1 else 's'}, {text}" if days else text)
    return pd.Series(out, index=series.index, name=series.name, dtype="string")


def prepare_csv_frame(df, preserve_index):
    """Format duration columns and apply the selected index policy before CSV export."""
    result = df
    for position in range(df.shape[1]):
        series = df.iloc[:, position]
        dtype = series.dtype
        if isinstance(dtype, pd.SparseDtype):
            is_duration = dtype.subtype.kind == "m"
        elif isinstance(dtype, pd.DatetimeTZDtype) or isinstance(dtype, pd.ArrowDtype):
            is_duration = dtype.kind == "m"
        elif isinstance(dtype, np.dtype):
            is_duration = dtype.kind == "m"
        elif pd.api.types.is_object_dtype(dtype):
            values = series.dropna()
            is_duration = len(values) > 0 and all(
                isinstance(value, (pd.Timedelta, timedelta, np.timedelta64)) for value in values
            )
        else:
            is_duration = False
        if not is_duration:
            continue
        if result is df:
            result = df.copy(deep=False)
        result.isetitem(position, format_duration_column(series).array)
    if not preserve_index and not isinstance(result.index, pd.RangeIndex):
        if result is df:
            result = result.copy(deep=False)
        result.index = pd.RangeIndex(len(result))
    return result'''


def _pandas_parquet_read_needs_helpers(path: str) -> bool:
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq

        schema = pq.read_schema(path)
        metadata = pq.read_metadata(path)
    except Exception:
        return True
    scalar_types = (pa.Bool8Type, pa.UuidType)
    pandas_metadata = schema.pandas_metadata or {}
    pandas_types = {
        str(column.get("field_name", column.get("name"))): str(column.get("numpy_type"))
        for column in pandas_metadata.get("columns", [])
        if isinstance(column, dict)
    }
    null_counts: dict[str, int | None] = {}
    for group_index in range(metadata.num_row_groups):
        group = metadata.row_group(group_index)
        for column_index in range(group.num_columns):
            column = group.column(column_index)
            if "." in column.path_in_schema:
                continue
            statistics = column.statistics
            count = int(statistics.null_count) if statistics is not None and statistics.has_null_count else None
            previous = null_counts.get(column.path_in_schema, 0)
            null_counts[column.path_in_schema] = None if count is None or previous is None else previous + count
    nullable_pandas_integers = {"Int8", "Int16", "Int32", "Int64", "UInt8", "UInt16", "UInt32", "UInt64"}
    for field in schema:
        dtype = field.type
        if isinstance(dtype, scalar_types):
            return True
        if pa.types.is_struct(dtype) and _pandas_arrow_contains_ns_temporal(dtype, for_import=True):
            return True
        if pa.types.is_integer(dtype):
            if pandas_types.get(field.name) in nullable_pandas_integers:
                continue
            if null_counts.get(field.name) == 0:
                continue
            return True
        if _pandas_arrow_contains_integer(dtype):
            return True
    return False


_PANDAS_PARQUET_READ_HELPERS = '''def arrow_contains_integer(dtype):
    """Return whether an Arrow type contains an integer field at any depth."""
    import pyarrow as pa

    if pa.types.is_integer(dtype):
        return True
    if pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype):
        return arrow_contains_integer(dtype.value_type)
    if pa.types.is_struct(dtype):
        return any(arrow_contains_integer(field.type) for field in dtype)
    if pa.types.is_map(dtype):
        return arrow_contains_integer(dtype.key_type) or arrow_contains_integer(dtype.item_type)
    return False


def arrow_contains_ns_temporal(dtype, for_import=False):
    """Return whether an Arrow type contains a nanosecond timestamp or duration."""
    import pyarrow as pa

    if pa.types.is_timestamp(dtype) or (not for_import and pa.types.is_duration(dtype)):
        return dtype.unit == "ns"
    if pa.types.is_struct(dtype):
        return any(arrow_contains_ns_temporal(field.type, for_import=for_import) for field in dtype)
    if not for_import and pa.types.is_map(dtype):
        return arrow_contains_ns_temporal(dtype.field(0).type)
    if pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype):
        return arrow_contains_ns_temporal(dtype.value_type, for_import=for_import)
    return False


def arrow_has_ns_minimum(array):
    """Return whether an Arrow array contains the minimum nanosecond tick."""
    import pyarrow as pa
    import pyarrow.compute as pc

    dtype = array.type
    if pa.types.is_timestamp(dtype) or pa.types.is_duration(dtype):
        return dtype.unit == "ns" and pc.call_function("min", [array.cast(pa.int64())]).as_py() == -(2**63)
    if pa.types.is_struct(dtype):
        return any(
            arrow_has_ns_minimum(pc.call_function("struct_field", [array], options=pc.StructFieldOptions(position)))
            for position, field in enumerate(dtype)
            if arrow_contains_ns_temporal(field.type)
        )
    if pa.types.is_map(dtype):
        array = array.cast(pa.list_(dtype.field(0)))
        dtype = array.type
    if (
        pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype)
    ) and arrow_contains_ns_temporal(dtype.value_type):
        return arrow_has_ns_minimum(pc.call_function("list_flatten", [array]))
    return False


def scalar_arrow_values(series, arrow_type):
    """Convert an Arrow scalar field back to the column type Open Wrangler uses."""
    import pandas as pd
    import pyarrow as pa

    if isinstance(arrow_type, pa.Bool8Type):
        return series.astype(pd.ArrowDtype(pa.bool_()))
    values = pd.array(series.array.__arrow_array__().to_pylist(), dtype=pd.StringDtype(storage="python"))
    return pd.Series(values, index=series.index, name=series.name)


def read_parquet_input(path):
    """Read a Parquet file while preserving exact nullable integer and scalar columns."""
    import json

    import pandas as pd
    import pyarrow as pa
    import pyarrow.parquet as pq

    with open(path, "rb") as source:
        schema = pq.ParquetFile(source).schema_arrow
        scalar_types = (pa.Bool8Type, pa.UuidType)
        has_scalar_fields = any(isinstance(field.type, scalar_types) for field in schema)
        pandas_metadata = schema.pandas_metadata or {}
        if has_scalar_fields:
            metadata = dict(schema.metadata or {})
            if pandas_metadata:
                for column in pandas_metadata["columns"]:
                    name = column.get("field_name", column.get("name"))
                    position = schema.get_field_index(name) if isinstance(name, str) else -1
                    if (
                        position >= 0
                        and isinstance(schema.field(position).type, scalar_types)
                        and column.get("numpy_type") == str(pd.ArrowDtype(schema.field(position).type))
                    ):
                        column["numpy_type"] = "object"
                metadata[b"pandas"] = json.dumps(pandas_metadata).encode()
            frame = pd.read_parquet(source, schema=schema.with_metadata(metadata))
        else:
            frame = pd.read_parquet(source)
    levels = [frame.index.get_level_values(level) for level in range(frame.index.nlevels)]
    effective_fields = []
    index_positions = set()
    for item in pandas_metadata.get("index_columns", []):
        if isinstance(item, str):
            position = schema.get_field_index(item)
            if position >= 0:
                effective_fields.append(schema.field(position))
                index_positions.add(position)
        elif item["kind"] == "range":
            index = pd.RangeIndex(item["start"], item["stop"], step=item["step"], name=item["name"])
            if len(index) == len(frame):
                effective_fields.append(None)
    data_fields = [field for position, field in enumerate(schema) if position not in index_positions]
    if len(data_fields) != len(frame.columns):
        raise ValueError("Could not match Parquet column metadata to the loaded frame.")
    selected_data = [
        (position, field)
        for position, field in enumerate(data_fields)
        if (pa.types.is_integer(field.type) and pd.api.types.is_float_dtype(frame.iloc[:, position].dtype))
        or (
            frame.iloc[:, position].dtype == object
            and not pa.types.is_integer(field.type)
            and (
                arrow_contains_integer(field.type)
                or pa.types.is_struct(field.type)
                and arrow_contains_ns_temporal(field.type, for_import=True)
            )
        )
    ]
    if (
        not has_scalar_fields
        and not selected_data
        and not any(field is not None and pa.types.is_integer(field.type) for field in effective_fields)
    ):
        return frame
    if effective_fields and len(effective_fields) != len(levels):
        raise ValueError("Could not match Parquet index metadata to the loaded frame.")
    selected = [
        (level, field)
        for level, field in enumerate(effective_fields)
        if field is not None and pa.types.is_integer(field.type) and pd.api.types.is_float_dtype(levels[level].dtype)
    ]
    changed_index = bool(selected)
    selected_fields = [field for _, field in [*selected, *selected_data]]
    table = (
        pq.read_table(path, columns=[field.name for field in selected_fields], use_pandas_metadata=False)
        if selected_fields
        else None
    )
    if table is not None:
        if len(table) != len(frame):
            raise ValueError("Could not match Parquet rows to the loaded frame.")
        if table.column_names != [field.name for field in selected_fields] or any(
            actual.type != expected.type for actual, expected in zip(table.schema, selected_fields, strict=True)
        ):
            raise ValueError("Could not match the selected Parquet fields to the loaded frame.")
        for level, field in selected:
            levels[level] = pd.Index(
                table.column(field.name), dtype=pd.ArrowDtype(field.type), name=frame.index.names[level]
            )
        for position, field in selected_data:
            frame.isetitem(position, pd.arrays.ArrowExtensionArray(table.column(field.name)))
    if has_scalar_fields:
        for position, field in enumerate(data_fields):
            if isinstance(field.type, scalar_types):
                array = pa.array(frame.iloc[:, position], type=field.type, from_pandas=True)
                logical = scalar_arrow_values(pd.Series(pd.arrays.ArrowExtensionArray(array)), field.type)
                frame.isetitem(position, logical.array)
        for level, field in enumerate(effective_fields):
            if field is not None and isinstance(field.type, scalar_types):
                array = pa.array(levels[level], type=field.type, from_pandas=True)
                logical = scalar_arrow_values(pd.Series(pd.arrays.ArrowExtensionArray(array)), field.type)
                levels[level] = pd.Index(logical.array, name=frame.index.names[level])
                changed_index = True
    if changed_index:
        frame.index = levels[0] if len(levels) == 1 else pd.MultiIndex.from_arrays(levels, names=frame.index.names)
    return frame'''


_PANDAS_PARQUET_WRITE_HELPERS = '''def is_missing_scalar(value):
    """Return whether a scalar is missing for Parquet export."""
    from decimal import Decimal

    import numpy as np
    import pandas as pd

    if value is None or value is pd.NA or value is pd.NaT:
        return True
    if isinstance(value, (float, np.floating)) and np.isnan(value):
        return True
    return isinstance(value, Decimal) and value.is_nan()


def prepare_parquet_frame(df, preserve_index):
    """Write safe scalar values and omit or preserve the index like live export."""
    from decimal import Decimal

    import pandas as pd

    result = df.copy()
    if not preserve_index:
        result.index = pd.RangeIndex(len(result))
    for position in range(result.shape[1]):
        series = result.iloc[:, position]
        if series.dtype != object:
            continue
        values = [value for value in series.array if not is_missing_scalar(value)]
        if not values or not all(isinstance(value, int) and not isinstance(value, bool) for value in values):
            continue
        if all(-(2**63) <= value <= (2**63) - 1 for value in values):
            continue
        precision = max(len(str(abs(value))) for value in values)
        if precision > 76:
            raise ValueError("Pandas Parquet export supports integer results up to 76 decimal digits.")
        import pyarrow as pa

        arrow_type = pa.decimal128(precision, 0) if precision <= 38 else pa.decimal256(precision, 0)
        decimal_values = [None if is_missing_scalar(value) else Decimal(int(value)) for value in series.array]
        converted = pd.Series(
            pd.array(decimal_values, dtype=pd.ArrowDtype(arrow_type)),
            index=series.index,
            name=series.name,
        )
        result.isetitem(position, converted)
    return result'''


def _pandas_parquet_read_helpers_source() -> str:
    return _PANDAS_PARQUET_READ_HELPERS


def _pandas_parquet_write_helpers_source() -> str:
    return _PANDAS_PARQUET_WRITE_HELPERS
