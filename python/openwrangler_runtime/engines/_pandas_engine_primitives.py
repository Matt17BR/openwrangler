from __future__ import annotations

import os
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal
from math import isfinite, isnan
from numbers import Real
from typing import Any, Literal, cast

from ._pandas_duration_helpers import _open_wrangler_duration_operand as _pandas_duration_operand
from ._pandas_values import (
    _pandas_arrow_contains_integer,
    _pandas_arrow_contains_ns_temporal,
    _pandas_arrow_temporal_array,
    _pandas_dictionary_value_type,
    _pandas_is_missing_scalar,
    _pandas_require_nested_timestamp_boxing,
    _pandas_scalar_values,
)
from .base import (
    NUMPY_FLOAT_PRECISION_MESSAGE,
    EngineError,
    coerce_typed_view_value,
    decimal_at_scale,
    validate_numpy_float,
    validate_view_predicate_operator,
)
from .base import (
    is_null_scalar as _is_null_value,
)

_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_PANDAS_PARALLEL_TAKE_CELLS = 4 * 1_024 * 1_024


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
                item, denominator = cast(Any, item).as_integer_ratio()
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
                numerator, denominator = cast(Any, value).as_integer_ratio()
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


def _pandas_sort_order(series: Any, ascending: bool, nulls: Literal["first", "last"]) -> Any:
    key = _pandas_row_key(series)
    return key.sort_values(ascending=ascending, na_position=nulls, kind="stable").index.to_numpy()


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


def _pandas_string_values(series: Any) -> Any:
    values = _pandas_scalar_values(series)
    _pandas_require_nested_timestamp_boxing(values)
    return values.astype("string")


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


def _null_mask(series: Any) -> Any:
    return _scalar_mask(series, _is_null_value)


def _nan_mask(series: Any) -> Any:
    return _scalar_mask(series, _is_nan_value)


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
