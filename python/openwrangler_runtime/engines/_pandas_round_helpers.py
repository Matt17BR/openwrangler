from __future__ import annotations

from typing import Any

from .base import EngineError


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
