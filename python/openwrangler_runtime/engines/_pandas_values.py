from __future__ import annotations

import math
import sys
from collections.abc import Iterable
from datetime import timedelta
from decimal import Decimal
from numbers import Integral
from typing import Any, cast

from ._pandas_object_type_helpers import _open_wrangler_object_semantic_type as _pandas_object_semantic_type
from .base import (
    _NUMPY_DURATION_SECONDS,
    EngineError,
    datetime_isoformat,
    duration_display,
    duration_seconds_raw,
    infer_semantic_type,
    normalize_cell,
)
from .base import is_null_scalar as _is_null_value


def _pandas_is_missing_scalar(value: Any) -> bool:
    if value is None:
        return True
    if type(value) is float:
        return math.isnan(value)
    if _is_null_value(value):
        return True
    if isinstance(value, Decimal):
        return value.is_nan()
    np_mod = sys.modules.get("numpy")
    if np_mod is not None and isinstance(value, np_mod.floating):
        return math.isnan(float(value))
    return False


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
