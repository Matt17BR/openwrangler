from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from decimal import MAX_EMAX, MIN_EMIN, Decimal, DecimalException, localcontext
from typing import Any

from .._column_binding import _GROUP_KEY_TYPES
from ..pivot_longer import portable_pivot_longer_name_key
from ..pivot_wider import pivot_wider_key_value, portable_pivot_wider_name_key
from ._pandas_engine_primitives import (
    _pandas_copy_on_write,
    _pandas_native_missing_mask,
    _pandas_numeric_key,
    _pandas_validate_query_values,
)
from ._pandas_group_sum_helpers import _open_wrangler_native_int64_sum_is_safe as _pandas_native_int64_sum_is_safe
from ._pandas_pivot_helpers import _open_wrangler_pivot_wider_names_valid as _pandas_pivot_wider_names_valid
from ._pandas_pivot_helpers import _open_wrangler_pivot_wider_result as _pandas_pivot_wider_result
from ._pandas_values import (
    _pandas_dictionary_values,
    _pandas_integer_values,
    _pandas_is_integer_scalar,
    _pandas_is_missing_scalar,
    _pandas_scalar_values,
    _pandas_semantic_type,
)
from .base import EngineError, is_internal_row_id_label

_INT64_MIN = -(2**63)
_INT64_MAX = (2**63) - 1
_PORTABLE_INTEGER_LIMIT = 10**38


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
    except (DecimalException, ValueError, OverflowError, MemoryError):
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
