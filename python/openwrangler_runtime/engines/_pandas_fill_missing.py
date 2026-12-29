from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from datetime import date, datetime, timedelta
from decimal import Decimal, Inexact, Rounded, getcontext
from math import isfinite, isnan
from numbers import Integral, Real
from typing import Any, Literal, cast

from ._pandas_directional_fill_helpers import _open_wrangler_fill_directional_gaps
from ._pandas_engine_primitives import (
    _is_nan_value,
    _nan_mask,
    _null_mask,
    _pandas_datetime_awareness,
    _pandas_decimal_spec,
    _pandas_numeric_key,
    _pandas_sort_order,
    _pandas_take_rows,
    _pandas_validate_query_values,
)
from ._pandas_group_and_pivot import (
    _pandas_factorize_group_key,
    _pandas_prepare_float_group_key,
)
from ._pandas_linear_fill_helpers import _open_wrangler_fill_linear_gaps as _pandas_fill_linear_gaps
from ._pandas_linear_fill_helpers import (
    _open_wrangler_linear_interpolation_weight as _pandas_linear_interpolation_weight,
)
from ._pandas_values import (
    _pandas_dictionary_values,
    _pandas_present_values,
    _pandas_scalar_values,
    _pandas_semantic_type,
)
from .base import (
    EngineError,
    decimal_at_scale,
    decode_fill_replacement,
    exact_decimal_median,
    exact_integer_median,
    require_datetime_fill_awareness,
    safe_float_midpoint,
)
from .base import (
    is_null_scalar as _is_null_value,
)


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
