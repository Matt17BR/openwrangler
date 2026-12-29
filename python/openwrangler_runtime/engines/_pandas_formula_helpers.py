from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from decimal import MAX_EMAX, MIN_EMIN, Decimal, localcontext
from math import isfinite
from numbers import Integral, Real
from typing import Any, cast

from ._pandas_arrow_formula_helpers import _open_wrangler_arrow_formula_repair as _pandas_arrow_formula_repair
from ._pandas_duration_helpers import _open_wrangler_duration_keys as _pandas_duration_keys
from ._pandas_engine_primitives import (
    _nan_mask,
    _null_mask,
    _pandas_live_filter_condition,
    _pandas_native_missing_mask,
    _pandas_predicate_condition,
    _pandas_string_values,
)
from ._pandas_group_and_pivot import (
    _pandas_float_integer,
    _pandas_normalize_integer_result,
    _pandas_nullable_string_copy,
    _pandas_widen_integer,
)
from ._pandas_values import (
    _pandas_is_missing_scalar,
    _pandas_scalar_values,
    _pandas_semantic_type,
)
from .base import (
    _NUMPY_DURATION_SECONDS,
    EngineError,
    normalize_cell,
    numeric_histogram_bin_count,
    numeric_histogram_edges,
    numeric_visualization_from_bin_counts,
)

_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_ASCII_TO_UPPER = str.maketrans(_ASCII_LOWER, _ASCII_UPPER)
_MAX_EXACT_NUMERIC_EXTREMUM_CHARACTERS = 65_536
_PANDAS_EXPRESSION_DTYPES = {
    "float": "float64",
    "string": "string",
    "boolean": "boolean",
}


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
