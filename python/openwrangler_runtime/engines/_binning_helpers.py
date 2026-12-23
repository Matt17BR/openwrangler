"""Exact and floating-point binning calculations shared by live and generated code.

The generated compilers embed these functions directly, so every function uses only Python builtins and has a one-line
docstring.
"""

from __future__ import annotations


def bin_number(value, exact):
    """Return one finite binning number in the exact or floating-point domain, or None."""

    import math
    from decimal import Decimal
    from fractions import Fraction

    if value is None or isinstance(value, bool):
        return None
    if exact:
        if isinstance(value, Fraction):
            return value
        if isinstance(value, Decimal):
            return Fraction(value) if value.is_finite() else None
        if isinstance(value, float):
            return Fraction(value) if math.isfinite(value) else None
        if isinstance(value, int):
            return Fraction(value)
        try:
            return Fraction(int(value))
        except (TypeError, ValueError, OverflowError):
            return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def bin_cut_values(values, method, params, exact):
    """Compute ordered bin cut thresholds, or None when no finite input values exist."""

    import math
    from fractions import Fraction

    if method == "custom":
        cuts = []
        for threshold in params["thresholds"]:
            if exact:
                if isinstance(threshold, int) and not isinstance(threshold, bool):
                    cuts.append(Fraction(threshold))
                else:
                    cuts.append(Fraction(str(float(threshold))))
            else:
                try:
                    number = float(threshold)
                except (TypeError, ValueError, OverflowError):
                    number = float("nan")
                if not math.isfinite(number):
                    raise ValueError("Custom bin thresholds must be finite numbers.")
                cuts.append(number)
        return cuts

    numbers = []
    for value in values:
        parsed = bin_number(value, exact)
        if parsed is not None:
            numbers.append(parsed)
    if not numbers:
        return None
    if method == "equalWidth":
        count = int(params["binCount"])
        low, high = min(numbers), max(numbers)
        if low == high:
            return []
        cuts = []
        for index in range(1, count):
            if exact:
                fraction = Fraction(index, count)
                cuts.append(low + (high - low) * fraction)
            else:
                fraction = index / count
                cuts.append(low * (1.0 - fraction) + high * fraction)
        return cuts
    if method != "quantile":
        raise ValueError("Unsupported binning method.")
    count = 4 if params["quantile"] == "quartiles" else 10
    ordered = sorted(numbers)
    size = len(ordered)
    cuts = []
    for index in range(1, count):
        position = Fraction((size - 1) * index, count)
        lower = position.numerator // position.denominator
        remainder = position - lower
        first = ordered[lower]
        second = ordered[lower + 1] if remainder else first
        if exact:
            cuts.append(first + (second - first) * remainder)
        else:
            fraction = float(remainder)
            cuts.append(first * (1.0 - fraction) + second * fraction)
    return cuts


def bin_column_values(values, method, params, exact):
    """Return one 1-based integer bin index or None for each input value."""

    from bisect import bisect_left

    cuts = bin_cut_values(values, method, params, exact)
    if cuts is None:
        return [None] * len(values)
    result = []
    for value in values:
        parsed = bin_number(value, exact)
        if parsed is None:
            result.append(None)
        else:
            result.append(1 + bisect_left(cuts, parsed))
    return result
