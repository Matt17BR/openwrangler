from __future__ import annotations

from collections.abc import Mapping, Sequence
from math import isfinite
from typing import Any, cast

from ..expression_ir import expression_node_type as _expression_node_type
from ..operations import formula_scalar_value, formula_terms
from ._polars_exact_columns import _ow_polars_col
from .base import (
    EngineError,
    bound_column_name,
    exact_decimal_median,
    exact_integer_median,
    infer_semantic_type,
    numeric_histogram_bin_count,
    numeric_histogram_edges,
    numeric_visualization_from_bin_counts,
)

_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"


_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"


_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)


_ASCII_LOWER_REPLACEMENTS = dict(zip(_ASCII_UPPER, _ASCII_LOWER, strict=True))


_PORTABLE_INTEGER_MAX = 10**38 - 1


_PORTABLE_INTEGER_MIN = -_PORTABLE_INTEGER_MAX


_POLARS_INTEGER_LIMB_BASE = 10**9


_POLARS_INTEGER_LIMB_COUNT = 5


def _polars_validate_datetime_examples(params: Mapping[str, Any]) -> None:
    program = params["program"]
    if program["kind"] != "datetimeFormat" or not any(
        token in program[field] for field in ("inputFormat", "outputFormat") for token in ("%B", "%b")
    ):
        return

    import polars as pl

    reference = program["input"]["column"]
    input_index = next(index for index, column in enumerate(params["sourceColumns"]) if column["id"] == reference["id"])
    examples = params["examples"]
    message = "Polars cannot reproduce these date examples. Use numeric month values or Custom Code."
    try:
        values = pl.Series(
            bound_column_name(reference, "byExample"),
            [example["inputs"][input_index] for example in examples],
            dtype=pl.String,
            strict=False,
        )
        example_frame = pl.DataFrame([values])
        actual = (
            example_frame.select(_polars_by_example_expression(program, schema=example_frame.schema))
            .to_series()
            .to_list()
        )
    except (pl.exceptions.PolarsError, TypeError, ValueError):
        raise EngineError(message) from None
    if actual != [example["output"] for example in examples]:
        raise EngineError(message)


def _polars_by_example_expression(
    program: Mapping[str, Any],
    *,
    schema: Mapping[str, Any],
    scalar_checked_integers: bool = False,
) -> Any:
    import polars as pl

    def child(value: Mapping[str, Any]) -> Any:
        return _polars_by_example_expression(value, schema=schema, scalar_checked_integers=scalar_checked_integers)

    kind = program["kind"]
    if kind == "column":
        return _ow_polars_col(schema, bound_column_name(program["column"], "byExample"))
    if kind == "literal":
        return pl.lit(program.get("value"))
    if kind == "slice":
        start = program["start"]
        stop = program.get("stop")
        length = None if stop is None else stop - start
        return child(program["input"]).cast(pl.String).str.slice(start, length)
    if kind == "split":
        return (
            child(program["input"])
            .cast(pl.String)
            .str.split(program["delimiter"])
            .list.get(program["index"], null_on_oob=True)
        )
    if kind == "concat":
        return pl.concat_str([child(part) for part in program["parts"]], separator="")
    if kind == "regexExtract":
        return child(program["input"]).cast(pl.String).str.extract(program["pattern"], group_index=program["group"])
    if kind == "regexReplace":
        replacement = str(program["replacement"]).replace("$", "$$")
        return child(program["input"]).cast(pl.String).str.replace_all(program["pattern"], replacement)
    if kind == "case":
        value = child(program["input"]).cast(pl.String)
        if program["style"] == "lower":
            return value.str.replace_many(list(_ASCII_UPPER), list(_ASCII_LOWER))
        if program["style"] == "upper":
            return value.str.replace_many(list(_ASCII_LOWER), list(_ASCII_UPPER))
        return value.str.slice(0, 1).str.replace_many(list(_ASCII_LOWER), list(_ASCII_UPPER)) + value.str.slice(
            1
        ).str.replace_many(list(_ASCII_UPPER), list(_ASCII_LOWER))
    if kind == "datetimeFormat":
        return (
            child(program["input"])
            .cast(pl.String)
            .str.strptime(pl.Datetime, format=program["inputFormat"], strict=False)
            .dt.strftime(program["outputFormat"])
        )
    if kind == "arithmetic":
        left = child(program["left"])
        right = child(program["right"])
        widens_integer = program.get("_owResultType") == "integer"
        if widens_integer:
            if scalar_checked_integers:
                return _polars_checked_integer_formula_scalar(left, right, str(program["operator"]))
            return _polars_checked_integer_formula(left, right, str(program["operator"]))
        return _polars_formula(
            left,
            right,
            program["operator"],
        )
    raise EngineError(f"Unsupported Polars by-example expression: {kind}")


def _polars_dense_rank(values: Any, dtype: Any, direction: str) -> Any:
    if not dtype.is_numeric():
        raise EngineError("Dense rank requires a numeric column.")
    if dtype.is_float():
        values = values.fill_nan(None)
    return values.rank(method="dense", descending=direction == "desc")


def _polars_middle_values(frame: Any, expression: Any) -> tuple[Any, Any]:
    import polars as pl

    ordered = expression.drop_nulls().sort()
    count_query = frame.select(ordered.len().alias("__ow_fill_count"))
    count_frame = count_query.collect(engine="streaming") if isinstance(count_query, pl.LazyFrame) else count_query
    count = int(count_frame.item())
    if count == 0:
        raise EngineError("Cannot fill with the median because the selected column has no present numeric values.")
    offset = (count - 1) // 2
    length = 2 if count % 2 == 0 else 1
    middle_query = frame.select(ordered.slice(offset, length).alias("__ow_fill_middle"))
    middle_frame = middle_query.collect(engine="streaming") if isinstance(middle_query, pl.LazyFrame) else middle_query
    values = middle_frame.to_series().to_list()
    if len(values) != length:
        raise EngineError("Polars could not retrieve the exact middle values for the median fill.")
    return values[0], values[-1]


def _polars_fill_missing_from_columns(frame: Any, target: str, fallbacks: list[str]) -> Any:
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    target_dtype = schema[target]
    output_dtype = target_dtype
    if target_dtype.base_type() == pl.Enum and any(schema[fallback] != target_dtype for fallback in fallbacks):
        # Enum domains are closed.  Check only values that can actually win the
        # ordered fallback chain; an unused later fallback must not widen an
        # otherwise unchanged Enum column.
        probe_target = _ow_polars_col(schema, target)
        probe_remaining = probe_target.is_null()
        probe_widening = pl.lit(False)
        for fallback in fallbacks:
            probe_candidate = _ow_polars_col(schema, fallback)
            if schema[fallback].is_float():
                probe_candidate = probe_candidate.fill_nan(None)
            probe_available = probe_candidate.is_not_null()
            probe_selected = probe_remaining & probe_available
            if schema[fallback] != target_dtype:
                probe_widening = probe_widening | (
                    probe_selected & probe_candidate.cast(target_dtype, strict=False).is_null()
                )
            probe_remaining = probe_remaining & ~probe_available
        probe_query = frame.select(probe_widening.any().alias("__ow_fill_enum_widens"))
        probe_result = probe_query.collect(engine="streaming") if isinstance(probe_query, pl.LazyFrame) else probe_query
        if bool(probe_result.item()):
            output_dtype = pl.String
    target_value = _ow_polars_col(schema, target)
    target_missing = target_value.is_null()
    if target_dtype.is_float():
        target_missing = target_missing | target_value.is_nan()
    remaining = target_missing
    candidates = []
    for fallback in fallbacks:
        fallback_dtype = schema[fallback]
        if target_dtype == pl.Float32 and fallback_dtype == pl.Float64:
            raise EngineError(
                f"Fallback column {fallback!r} cannot be represented exactly as Float32. "
                "Convert the target column to Float64 first."
            )
        if target_dtype.base_type() in {pl.Decimal, pl.Datetime} and fallback_dtype != target_dtype:
            raise EngineError(
                f"Fallback column {fallback!r} has Polars type {fallback_dtype}, not {target_dtype}. "
                "Convert the columns to one exact type before filling."
            )
        candidate = _ow_polars_col(schema, fallback)
        if fallback_dtype.is_float():
            candidate = candidate.fill_nan(None)
        available = candidate.is_not_null()
        # Mask values that cannot win before the strict cast.  A wider value
        # elsewhere in the fallback column must not fail a row whose target or
        # earlier fallback already supplied the result.
        selected = pl.when(remaining & available).then(candidate).otherwise(None)
        candidates.append(selected.cast(output_dtype, strict=True))
        remaining = remaining & ~available

    fallback_value = pl.coalesce(candidates)
    # Keep the original target scalar when no fallback resolves it.  In
    # particular, an unresolved float NaN remains NaN rather than becoming a
    # null merely because NaN participates in missing-value matching.
    output_target = target_value.cast(output_dtype, strict=True) if output_dtype != target_dtype else target_value
    result = pl.when(target_missing & fallback_value.is_not_null()).then(fallback_value).otherwise(output_target)
    return frame.with_columns(result.alias(target))


def _polars_fill_missing_grouped_statistic(
    frame: Any,
    target: str,
    keys: list[str],
    statistic: str,
) -> Any:
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    target_dtype = schema[target]
    object_columns = [column for column in [target, *keys] if schema[column] == pl.Object]
    if object_columns:
        raise EngineError(
            "Grouped fills require native scalar Polars columns; Object columns are not supported: "
            + ", ".join(object_columns)
        )
    target_value = _ow_polars_col(schema, target)
    if target_dtype.is_float():
        target_value = target_value.fill_nan(None)

    reserved = set(schema.names())

    def unique(base: str) -> str:
        candidate = base
        while candidate in reserved:
            candidate += "_"
        reserved.add(candidate)
        return candidate

    normalized_keys: list[str] = []
    key_expressions = []
    for index, key in enumerate(keys):
        name = unique(f"__ow_grouped_key_{index}")
        expression = _ow_polars_col(schema, key)
        if schema[key].is_float():
            expression = expression.fill_nan(None)
        normalized_keys.append(name)
        key_expressions.append(expression.alias(name))
    fill_name = unique("__ow_grouped_fill")

    normalized = frame.with_columns(key_expressions)
    if statistic == "mean":
        positive_name = unique("__ow_grouped_positive")
        negative_name = unique("__ow_grouped_negative")
        scale_name = unique("__ow_grouped_scale")
        scaled_name = unique("__ow_grouped_scaled")
        stats = normalized.group_by(normalized_keys, maintain_order=True).agg(
            (target_value == float("inf")).any().alias(positive_name),
            (target_value == float("-inf")).any().alias(negative_name),
            target_value.filter(target_value.is_finite()).abs().max().alias(scale_name),
        )
        annotated = normalized.join(
            stats,
            on=normalized_keys,
            how="left",
            nulls_equal=True,
            maintain_order="left",
        )
        summary = annotated.group_by(normalized_keys, maintain_order=True).agg(
            pl.col(positive_name).first(),
            pl.col(negative_name).first(),
            pl.col(scale_name).first(),
            (target_value / pl.col(scale_name)).filter(target_value.is_finite()).mean().alias(scaled_name),
        )
        fill = (
            pl.when(pl.col(positive_name) & pl.col(negative_name))
            .then(None)
            .when(pl.col(positive_name))
            .then(float("inf"))
            .when(pl.col(negative_name))
            .then(float("-inf"))
            .when(pl.col(scale_name).is_null())
            .then(None)
            .when(pl.col(scale_name) == 0)
            .then(0.0)
            .otherwise(pl.col(scaled_name).clip(-1.0, 1.0) * pl.col(scale_name))
            .cast(target_dtype, strict=True)
            .alias(fill_name)
        )
        summary = summary.select(*normalized_keys, fill)
    elif statistic == "mostFrequent":
        count_name = unique("__ow_grouped_count")
        maximum_name = unique("__ow_grouped_maximum")
        ties_name = unique("__ow_grouped_ties")
        counts = (
            normalized.filter(target_value.is_not_null())
            .group_by(
                [*[pl.col(name) for name in normalized_keys], _ow_polars_col(schema, target)], maintain_order=True
            )
            .len(name=count_name)
        )
        winners = counts.with_columns(pl.col(count_name).max().over(normalized_keys).alias(maximum_name)).filter(
            pl.col(count_name) == pl.col(maximum_name)
        )
        summary = winners.group_by(normalized_keys, maintain_order=True).agg(
            _ow_polars_col(schema, target).first().alias(fill_name),
            pl.len().alias(ties_name),
        )
        summary = summary.with_columns(
            pl.when(pl.col(ties_name) == 1)
            .then(pl.col(fill_name))
            .otherwise(None)
            .cast(target_dtype, strict=True)
            .alias(fill_name)
        ).drop(ties_name)
    elif target_dtype.is_float():
        lower_name = unique("__ow_grouped_lower")
        upper_name = unique("__ow_grouped_upper")
        summary = normalized.group_by(normalized_keys, maintain_order=True).agg(
            target_value.quantile(0.5, interpolation="lower").alias(lower_name),
            target_value.quantile(0.5, interpolation="higher").alias(upper_name),
        )
        lower = pl.col(lower_name)
        upper = pl.col(upper_name)
        finite = lower.is_finite() & upper.is_finite()
        same_sign = (lower < 0) == (upper < 0)
        midpoint = (
            pl.when(lower == upper)
            .then(lower)
            .when(finite & same_sign)
            .then(lower + ((upper - lower) / 2.0))
            .otherwise((lower / 2.0) + (upper / 2.0))
            .fill_nan(None)
            .cast(target_dtype, strict=True)
            .alias(fill_name)
        )
        summary = summary.select(*normalized_keys, midpoint)
    else:
        lower_name = unique("__ow_grouped_lower")
        upper_name = unique("__ow_grouped_upper")
        missing_name = unique("__ow_grouped_missing")
        present = target_value.drop_nulls()
        summary = normalized.group_by(normalized_keys, maintain_order=True).agg(
            present.sort().slice((present.len() - 1) // 2, 1).first().alias(lower_name),
            present.sort().slice(present.len() // 2, 1).first().alias(upper_name),
            target_value.is_null().any().alias(missing_name),
        )

        def calculate(item: dict[str, Any]) -> Any:
            if not item[missing_name] or item[lower_name] is None or item[upper_name] is None:
                return None
            lower = item[lower_name]
            upper = item[upper_name]
            if target_dtype.is_integer():
                return exact_integer_median(lower, upper)
            if isinstance(target_dtype, pl.Decimal):
                return exact_decimal_median(lower, upper, cast(int, target_dtype.precision), target_dtype.scale)
            raise EngineError("Grouped median requires an integer or decimal Polars column.")

        fill = (
            pl.struct(lower_name, upper_name, missing_name)
            .map_batches(
                lambda items: pl.Series(
                    [calculate(item) for item in items.struct.unnest().iter_rows(named=True)], dtype=target_dtype
                ),
                return_dtype=target_dtype,
                is_elementwise=True,
            )
            .alias(fill_name)
        )
        summary = summary.select(*normalized_keys, fill)

    if isinstance(frame, pl.LazyFrame):
        assert isinstance(normalized, pl.LazyFrame)
        mapping = summary if isinstance(summary, pl.LazyFrame) else summary.lazy()
        joined = normalized.join(
            mapping,
            on=normalized_keys,
            how="left",
            nulls_equal=True,
            maintain_order="left",
        )
    else:
        assert isinstance(normalized, pl.DataFrame)
        mapping = summary.collect(engine="streaming") if isinstance(summary, pl.LazyFrame) else summary
        joined = normalized.join(
            mapping,
            on=normalized_keys,
            how="left",
            nulls_equal=True,
            maintain_order="left",
        )
    eligible = target_value.is_null() & pl.col(fill_name).is_not_null()
    result = pl.when(eligible).then(pl.col(fill_name)).otherwise(_ow_polars_col(schema, target)).alias(target)
    return joined.with_columns(result).drop(*normalized_keys, fill_name)


def _polars_has_missing(frame: Any, expression: Any) -> bool:
    import polars as pl

    query = frame.select(expression.is_null().any().alias("__ow_fill_has_missing"))
    result = query.collect(engine="streaming") if isinstance(query, pl.LazyFrame) else query
    return bool(result.item())


def _polars_stable_float_mean(frame: Any, expression: Any) -> float:
    import polars as pl

    stats_query = frame.select(
        (expression == float("inf")).any().alias("__ow_fill_positive_infinity"),
        (expression == float("-inf")).any().alias("__ow_fill_negative_infinity"),
        expression.filter(expression.is_finite()).abs().max().alias("__ow_fill_scale"),
    )
    stats = stats_query.collect(engine="streaming") if isinstance(stats_query, pl.LazyFrame) else stats_query
    has_positive_infinity = bool(stats["__ow_fill_positive_infinity"][0])
    has_negative_infinity = bool(stats["__ow_fill_negative_infinity"][0])
    if has_positive_infinity and has_negative_infinity:
        raise EngineError("Cannot fill with the mean because positive and negative infinity make it undefined.")
    if has_positive_infinity:
        return float("inf")
    if has_negative_infinity:
        return float("-inf")
    scale = stats["__ow_fill_scale"][0]
    if scale is None:
        raise EngineError("Cannot fill with the mean because the selected column has no present numeric values.")
    scale = float(scale)
    if scale == 0:
        return 0.0
    mean_query = frame.select((expression / pl.lit(scale)).mean().alias("__ow_fill_scaled_mean"))
    mean_frame = mean_query.collect(engine="streaming") if isinstance(mean_query, pl.LazyFrame) else mean_query
    scaled_mean = float(mean_frame.item())
    return max(-1.0, min(1.0, scaled_mean)) * scale


def _polars_most_frequent_value(frame: Any, column: str, expression: Any) -> Any:
    import polars as pl

    reserved = {column}
    count_name = "__ow_fill_count"
    while count_name in reserved:
        count_name += "_"
    reserved.add(count_name)
    maximum_name = "__ow_fill_maximum"
    while maximum_name in reserved:
        maximum_name += "_"
    reserved.add(maximum_name)
    ties_name = "__ow_fill_ties"
    while ties_name in reserved:
        ties_name += "_"

    counts = (
        frame.select(expression.alias(column))
        .filter(_ow_polars_col(frame, column).is_not_null())
        .group_by(_ow_polars_col(frame, column))
        .len(name=count_name)
    )
    winners = counts.with_columns(pl.col(count_name).max().alias(maximum_name)).filter(
        pl.col(count_name) == pl.col(maximum_name)
    )
    query = winners.select(_ow_polars_col(frame, column).first().alias(column), pl.len().alias(ties_name))
    result = query.collect(engine="streaming") if isinstance(query, pl.LazyFrame) else query
    tie_count = int(result[ties_name][0])
    if tie_count == 0:
        raise EngineError("This column has no non-missing values. Choose a specific value.")
    if tie_count != 1:
        raise EngineError(
            f"This column has no single most common value: {tie_count} values are tied. Choose a specific value."
        )
    return result[column][0]


def _polars_valid_value(expression: Any, dtype: Any) -> Any:

    valid = expression.is_not_null()
    return valid & ~expression.is_nan() if dtype.is_float() else valid


def _polars_formula_integer_operands(
    frame: Any,
    column: str,
    value: Any,
    operator: str,
    *,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> "tuple[Any, Any]":  # noqa: UP037 - Avoid caller globals in emitted annotations.
    import polars as pl

    if not -(2**127) <= value < 2**128:
        raise error_type("Formula literal exceeds Polars native integer capacity.")
    dtype = (frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema)[column]
    left = _ow_polars_col(frame, column)
    return _polars_formula_integer_operands_expression(frame, left, dtype, value, operator, error_type=error_type)


def _polars_formula_integer_operands_expression(
    frame: Any,
    left: Any,
    dtype: Any,
    value: Any,
    operator: str,
    *,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> "tuple[Any, Any]":  # noqa: UP037 - Avoid caller globals in emitted annotations.
    import polars as pl

    if not -(2**127) <= value < 2**128:
        raise error_type("Formula literal exceeds Polars native integer capacity.")
    if not dtype.is_integer():
        literal_type = pl.Int64 if -(2**63) <= value < 2**63 else pl.Int128 if value < 2**127 else pl.UInt128
        return left, pl.lit(str(value)).cast(literal_type, strict=True)
    if operator == "power" and not 0 <= value < 2**32:
        raise error_type("Formula exponent exceeds Polars native integer exponent capacity.")
    # Only the selected two-value aggregate crosses into Python; arithmetic stays native.
    query = frame.select(left.min().alias("minimum"), left.max().alias("maximum"))
    bounds = (query.collect(engine="streaming") if isinstance(query, pl.LazyFrame) else query).row(0)
    low, high = bounds
    required = [value]
    if low is not None:
        required.extend((low, high))
        if operator == "add":
            required.extend((low + value, high + value))
        elif operator == "subtract":
            required.extend((low - value, high - value))
        elif operator == "multiply":
            required.extend((low * value, high * value))
        elif operator == "power":
            # A larger power of any integer outside -1/0/1 exceeds 128-bit capacity.
            if value > 127 and max(abs(low), abs(high)) > 1:
                raise error_type("Formula result exceeds Polars native integer capacity.")
            required.extend((low**value, high**value))
    width = int(str(dtype).removeprefix("U").removeprefix("Int"))
    minimum, maximum = min(required), max(required)
    unsigned = str(dtype).startswith("U") and minimum >= 0
    for bits in (8, 16, 32, 64, 128):
        if bits < width:
            continue
        for is_unsigned in (unsigned, not unsigned):
            target = getattr(pl, ("UInt" if is_unsigned else "Int") + str(bits), None)
            if target is None:
                continue
            bottom = 0 if is_unsigned else -(2 ** (bits - 1))
            top = 2**bits - 1 if is_unsigned else 2 ** (bits - 1) - 1
            if bottom <= minimum and maximum <= top:
                return left.cast(target, strict=True), pl.lit(str(value)).cast(target, strict=True)
    raise error_type("Formula operands or results exceed Polars native integer capacity.")


def _ow_polars_check_formula(
    frame: Any,
    left: Any,
    right: Any,
    operator: str,
    result: Any,
    *,
    right_is_column: bool = False,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> None:
    import polars as pl

    if operator == "divide":
        return
    query = frame if isinstance(frame, pl.LazyFrame) else frame.lazy()
    schema = query.select(left.alias("left"), right.alias("right"), result.alias("result")).collect_schema()
    left_type, right_type, dtype = schema["left"], schema["right"], schema["result"]
    if dtype == pl.UInt128 and operator in {"add", "subtract", "multiply"} and right_is_column:
        # Earlier owned column kernels can panic even when a one-row preview succeeds.
        version_parts = pl.__version__.split(".")
        supported_release = (
            len(version_parts) == 3
            and all(part.isdecimal() for part in version_parts)
            and tuple(int(part) for part in version_parts[:2]) >= (1, 36)
        )
        if not supported_release:
            raise error_type("Formula producing UInt128 from two columns requires stable Polars 1.36 or later.")
    if not (
        (left_type.is_integer() and right_type.is_integer())
        or (
            dtype.is_integer()
            and operator in {"add", "subtract", "multiply"}
            and all(value_type.is_integer() or value_type == pl.Boolean for value_type in (left_type, right_type))
        )
    ):
        return

    def unsigned_literal(value: int) -> Any:
        return pl.lit(str(value)).cast(pl.UInt128, strict=True)

    def magnitude(value: Any) -> Any:
        # Avoid negating signed MIN, and keep both native when branches representable.
        negative = pl.lit(0, dtype=pl.Int128) - (value.clip(upper_bound=-1).cast(pl.Int128) + 1)
        return (
            pl.when(value < 0)
            .then(negative.cast(pl.UInt128) + unsigned_literal(1))
            .otherwise(value.clip(lower_bound=0).cast(pl.UInt128))
        )

    if dtype.is_integer():
        bits = int(str(dtype).removeprefix("U").removeprefix("Int"))
        unsigned = str(dtype).startswith("U")
        bottom = 0 if unsigned else -(2 ** (bits - 1))
        top = 2**bits - 1 if unsigned else 2 ** (bits - 1) - 1
        minimum = pl.lit(str(bottom)).cast(dtype, strict=True)
        maximum = pl.lit(str(top)).cast(dtype, strict=True)
        if operator == "power":

            def root_limit(capacity: int, exponent: int) -> int:
                if exponent == 0:
                    return 2**128 - 1
                if exponent == 1:
                    return capacity
                low, high = 0, 1 << ((capacity.bit_length() + exponent - 1) // exponent)
                while low < high:
                    middle = (low + high + 1) // 2
                    if middle**exponent <= capacity:
                        low = middle
                    else:
                        high = middle - 1
                return low

            # At most two bounded native lists; row arithmetic and lookup stay in Polars.
            index = right.clip(lower_bound=0, upper_bound=127).cast(pl.UInt32)
            limit = (
                pl.lit([str(root_limit(top, exponent)) for exponent in range(128)])
                .cast(pl.List(pl.UInt128))
                .list.get(index)
            )
            if not unsigned:
                negative_limit = (
                    pl.lit([str(root_limit(-bottom, exponent)) for exponent in range(128)])
                    .cast(pl.List(pl.UInt128))
                    .list.get(index)
                )
                limit = pl.when((left < 0) & (right % 2 == 1)).then(negative_limit).otherwise(limit)
            limit = pl.when(right > 127).then(unsigned_literal(1)).otherwise(limit)
            absolute = left.cast(pl.UInt128) if unsigned else magnitude(left)
            # Native pow validates its UInt32 exponent even beside a missing base.
            safe = ((right >= 0) & (right < 2**32)).fill_null(True) & (absolute <= limit).fill_null(True)
        else:
            converted_left = left.cast(dtype, strict=False)
            converted_right = right.cast(dtype, strict=False)
            # A native promotion can silently introduce nulls. Only present pairs need conversion.
            safe = (left.is_null() | right.is_null()) | (converted_left.is_not_null() & converted_right.is_not_null())
            if unsigned:
                if operator == "add":
                    within_capacity = converted_left <= maximum - converted_right
                elif operator == "subtract":
                    within_capacity = converted_left >= converted_right
                elif operator == "multiply":
                    within_capacity = (converted_right == 0) | (
                        converted_left <= maximum // converted_right.clip(lower_bound=1)
                    )
                else:
                    within_capacity = pl.lit(True)
            else:
                positive = converted_right.clip(lower_bound=0)
                negative = converted_right.clip(upper_bound=0)
                if operator == "add":
                    within_capacity = (converted_left <= maximum - positive) & (converted_left >= minimum - negative)
                elif operator == "subtract":
                    within_capacity = (converted_left <= maximum + negative) & (converted_left >= minimum + positive)
                elif operator == "multiply":
                    left_absolute, right_absolute = magnitude(converted_left), magnitude(converted_right)
                    capacity = (
                        pl.when((converted_left < 0) != (converted_right < 0))
                        .then(unsigned_literal(-bottom))
                        .otherwise(unsigned_literal(top))
                    )
                    within_capacity = (right_absolute == 0) | (
                        left_absolute <= capacity // right_absolute.clip(lower_bound=1)
                    )
                else:
                    within_capacity = pl.lit(True)
            safe = safe & within_capacity.fill_null(True)
    elif dtype == pl.Float64 and all(
        int(str(value_type).removeprefix("U").removeprefix("Int")) <= 64 for value_type in (left_type, right_type)
    ):
        # Mixed UInt64/signed<=64 promotes to Float64; its exact reference fits Int128.
        exact_left, exact_right = left.cast(pl.Int128), right.cast(pl.Int128)
        if operator == "add":
            exact = exact_left + exact_right
        elif operator == "subtract":
            exact = exact_left - exact_right
        elif operator == "multiply":
            exact = exact_left * exact_right
        else:
            exact = exact_left % exact_right
        # Modulo zero retains native Float64 NaN, rather than replacing it with integer null.
        safe = (result.cast(pl.Int128, strict=False) == exact).fill_null(False) | exact.is_null()
    else:
        raise error_type("Formula operands exceed native integer capacity.")
    invalid = frame.select((~safe).any().alias("invalid"))
    if isinstance(invalid, pl.LazyFrame):
        invalid = invalid.collect(engine="streaming")
    if invalid.item():
        raise error_type("Formula exceeds native integer capacity or loses precision.")


def _polars_formula_dtype(frame: Any, expression: Any) -> Any:
    import polars as pl

    query = frame if isinstance(frame, pl.LazyFrame) else frame.lazy()
    return query.select(expression.alias("value")).collect_schema()["value"]


def _polars_formula_chain_step(
    frame: Any,
    left: Any,
    left_dtype: Any,
    term: Mapping[str, Any],
    *,
    error_type: "type[Exception]" = ValueError,  # noqa: UP037 - Avoid caller globals in emitted annotations.
) -> "tuple[Any, Any]":  # noqa: UP037 - Avoid caller globals in emitted annotations.
    import polars as pl

    operator = str(term["operator"])
    right_ref = term.get("rightColumn")
    raw_value = term.get("value")
    if right_ref is not None:
        right = _ow_polars_col(frame, bound_column_name(right_ref, "formula"))
        right_is_column = True
    elif isinstance(raw_value, str):
        value = formula_scalar_value(raw_value)
        left, right = _polars_formula_integer_operands_expression(
            frame, left, left_dtype, value, operator, error_type=error_type
        )
        right_is_column = False
    else:
        right = pl.lit(formula_scalar_value(raw_value))
        right_is_column = False
    expression = _polars_formula(left, right, operator)
    if operator != "divide":
        _ow_polars_check_formula(
            frame,
            left,
            right,
            operator,
            expression,
            right_is_column=right_is_column,
            error_type=error_type,
        )
    return expression, _polars_formula_dtype(frame, expression)


def _apply_polars_formula_chain(frame: Any, params: Mapping[str, Any]) -> Any:
    import polars as pl

    left_column = bound_column_name(params["leftColumn"], "formula")
    left = _ow_polars_col(frame, left_column)
    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    left_dtype = schema[left_column]
    for term in formula_terms(params):
        left, left_dtype = _polars_formula_chain_step(frame, left, left_dtype, term, error_type=EngineError)
    return frame.with_columns(left.alias(params["newColumn"]))


_POLARS_EXPRESSION_DTYPES = {
    "float": "Float64",
    "number": "Float64",
    "string": "String",
    "boolean": "Boolean",
}


def _polars_expression_literal(value: Any, dtype: str) -> Any:
    import polars as pl

    return pl.lit(value, dtype=getattr(pl, _POLARS_EXPRESSION_DTYPES[dtype]))


def _polars_expression_finite(expression: Any) -> Any:
    import polars as pl

    return pl.when(expression.is_finite()).then(expression.cast(pl.Float64)).otherwise(pl.lit(None, dtype=pl.Float64))


def _polars_expression_arithmetic(left: Any, right: Any, operator: str) -> Any:
    import polars as pl

    if operator == "add":
        result = left + right
    elif operator == "subtract":
        result = left - right
    elif operator == "multiply":
        result = left * right
    elif operator == "divide":
        result = left / pl.when(right == 0).then(pl.lit(None, dtype=pl.Float64)).otherwise(right)
    elif operator == "modulo":
        divisor = pl.when(right == 0).then(pl.lit(None, dtype=pl.Float64)).otherwise(right)
        result = left - divisor * (left / divisor).floor()
    else:
        result = left.pow(right)
    return _polars_expression_finite(result)


def _polars_expression_logic(operands: list[Any], operator: str) -> Any:
    import polars as pl

    values = [operand.fill_null(False).cast(pl.Boolean) for operand in operands]
    if operator == "not":
        return ~values[0]
    result = values[0]
    for value in values[1:]:
        result = result & value if operator == "and" else result | value
    return result


def _polars_expression_value(
    engine: Any,
    frame: Any,
    node: Mapping[str, Any],
    result_type: str,
    schema: Mapping[str, Any],
) -> Any:
    import polars as pl

    kind = node["kind"]
    node_type = _expression_node_type(node)
    if kind == "literal":
        dtype = result_type if node_type == "null" else node_type
        return _polars_expression_literal(node["value"], dtype)
    if kind in {"column", "condition"}:
        reference = node["column"]
        column = bound_column_name(reference, "expression")
        if column not in schema:
            raise EngineError("Expression references a column outside the active dataframe.")
        if infer_semantic_type(str(schema[column])) != node["columnType"]:
            raise EngineError("Expression input type no longer matches its declared type.")
        expression = _ow_polars_col(frame, column)
        if kind == "condition":
            mask = engine._predicate_expr(frame, column, node["predicate"], node["columnType"], schema[column])
            return mask.fill_null(False).cast(pl.Boolean)
        if node_type == "number":
            return _polars_expression_finite(expression.cast(pl.Float64))
        if node_type == "string":
            return expression.cast(pl.String)
        return expression.cast(pl.Boolean)
    if kind == "binary":
        left = _polars_expression_value(engine, frame, node["left"], "number", schema)
        right = _polars_expression_value(engine, frame, node["right"], "number", schema)
        return _polars_expression_arithmetic(left, right, node["operator"])
    if kind == "call":
        function = node["function"]
        arguments = node["arguments"]
        if function in {"abs", "round", "clip", "log", "sqrt"}:
            value = _polars_expression_value(engine, frame, arguments[0], "number", schema)
            if function == "abs":
                return value.abs()
            if function == "round":
                digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
                return value.round(digits)
            if function == "clip":
                return value.clip(float(arguments[1]["value"]), float(arguments[2]["value"]))
            if function == "log":
                guarded = pl.when(value > 0).then(value.log()).otherwise(pl.lit(None, dtype=pl.Float64))
                return _polars_expression_finite(guarded)
            guarded = pl.when(value >= 0).then(value.sqrt()).otherwise(pl.lit(None, dtype=pl.Float64))
            return _polars_expression_finite(guarded)
        if function == "coalesce":
            values = [_polars_expression_value(engine, frame, argument, node_type, schema) for argument in arguments]
            return pl.coalesce(values)
        if function in {"lower", "upper", "trim"}:
            value = _polars_expression_value(engine, frame, arguments[0], "string", schema)
            if function == "lower":
                return value.str.to_lowercase()
            if function == "upper":
                return value.str.to_uppercase()
            return value.str.strip_chars(" \t\n\r\v\f")
        if function == "length":
            value = _polars_expression_value(engine, frame, arguments[0], "string", schema)
            return value.str.len_chars().cast(pl.Float64)
        if function == "concat":
            values = [_polars_expression_value(engine, frame, argument, "string", schema) for argument in arguments]
            return pl.concat_str(values, separator="", ignore_nulls=False)
        raise EngineError(f"Unsupported expression function: {function}")
    if kind == "logic":
        operands = [_polars_expression_value(engine, frame, operand, "boolean", schema) for operand in node["operands"]]
        return _polars_expression_logic(operands, node["operator"])
    if kind == "case":
        branches = [
            (
                _polars_expression_value(engine, frame, branch["when"], "boolean", schema),
                _polars_expression_value(engine, frame, branch["then"], result_type, schema),
            )
            for branch in node["branches"]
        ]
        otherwise = _polars_expression_value(engine, frame, node["otherwise"], result_type, schema)
        expression = None
        for condition, value in reversed(branches):
            condition = condition.fill_null(False).cast(pl.Boolean)
            expression = (
                pl.when(condition).then(value).otherwise(otherwise)
                if expression is None
                else pl.when(condition).then(value).otherwise(expression)
            )
        return expression if expression is not None else otherwise
    raise EngineError(f"Unsupported expression node: {kind}")


def _polars_formula(left: Any, right: Any, operator: str) -> Any:
    if operator == "add":
        return left + right
    if operator == "subtract":
        return left - right
    if operator == "multiply":
        return left * right
    if operator == "divide":
        return left / right
    if operator == "modulo":
        return left % right
    if operator == "power":
        return left**right
    raise EngineError(f"Unsupported formula operator: {operator}")


def _polars_program_column_names(value: Any) -> list[str]:
    names: list[str] = []

    def visit(node: Any) -> None:
        if isinstance(node, Mapping):
            if node.get("kind") == "column" and isinstance(node.get("column"), Mapping):
                name = node["column"].get("name")
                if isinstance(name, str) and name not in names:
                    names.append(name)
                return
            for item in node.values():
                visit(item)
        elif isinstance(node, list):
            for item in node:
                visit(item)

    visit(value)
    return names


def _polars_program_uses_uint128(program: Any, schema: Mapping[str, Any]) -> bool:
    import polars as pl

    return any(schema.get(name) == pl.UInt128 for name in _polars_program_column_names(program))


def _polars_program_needs_checked_integer_helpers(value: Any) -> bool:
    if isinstance(value, Mapping):
        if value.get("kind") == "arithmetic" and value.get("_owResultType") == "integer":
            return True
        return any(_polars_program_needs_checked_integer_helpers(item) for item in value.values())
    if isinstance(value, list):
        return any(_polars_program_needs_checked_integer_helpers(item) for item in value)
    return False


def _polars_checked_integer_sum_parts(parts: Mapping[str, Any]) -> int:
    total = sum(
        int(parts[f"_ow_limb_{index}"] or 0) * (_POLARS_INTEGER_LIMB_BASE**index)
        for index in range(_POLARS_INTEGER_LIMB_COUNT)
    )
    if not _PORTABLE_INTEGER_MIN <= total <= _PORTABLE_INTEGER_MAX:
        raise ValueError("Open Wrangler integer result exceeds the portable 38-digit envelope.")
    return total


def _polars_checked_integer_sum_result(parts: Any) -> Any:
    import polars as pl

    if parts.is_empty():
        return pl.Series([], dtype=pl.Int128)
    # Older supported Polars infers a small Python result as Int64.
    # Return a native Series so the physical callback type remains Int128.
    return pl.Series([_polars_checked_integer_sum_parts(parts.item())], dtype=pl.Int128)


def _polars_checked_integer_sum(expression: Any, dtype: Any) -> Any:
    """Build an exact, bounded-memory Polars integer sum expression.

    Polars' native Int128 accumulator wraps modulo 2**128, while Decimal(38,
    0) rejects native-wide values before opposite signs can cancel. Splitting
    each value into five base-1e9 limbs lets Polars aggregate a fixed amount of
    native state per group. A single Python finalizer combines those five
    scalars exactly; it never receives or materializes the group's rows.
    """

    import polars as pl

    native_type = pl.UInt128 if dtype == pl.UInt128 else pl.Int128
    remaining = expression if dtype == pl.UInt128 else expression.cast(pl.Int128)
    base = pl.lit(_POLARS_INTEGER_LIMB_BASE, dtype=native_type)
    limbs: list[Any] = []
    for index in range(_POLARS_INTEGER_LIMB_COUNT - 1):
        limbs.append((remaining % base).cast(pl.Int128).sum().alias(f"_ow_limb_{index}"))
        remaining = remaining // base
    limbs.append(remaining.cast(pl.Int128).sum().alias(f"_ow_limb_{_POLARS_INTEGER_LIMB_COUNT - 1}"))
    return pl.struct(limbs).map_batches(
        _polars_checked_integer_sum_result,
        return_dtype=pl.Int128,
        returns_scalar=True,
    )


def _polars_profile_sum_expression(expression: Any, dtype: Any, semantic_type: str) -> Any:
    if semantic_type == "integer":
        return _polars_checked_integer_sum(expression, dtype)
    return _polars_widened_float(expression, dtype).sum()


def _polars_widened_float(values: Any, dtype: Any) -> Any:
    import polars as pl

    # Narrow floats are profiled in Float64, as DuckDB and R do, so statistics cannot overflow.
    return values.cast(pl.Float64) if dtype.is_float() and dtype != pl.Float64 else values


def _polars_checked_integer_value(left: Any, right: Any, operator: str) -> int | None:
    if left is None or right is None:
        return None
    if operator == "add":
        result = int(left) + int(right)
    elif operator == "subtract":
        result = int(left) - int(right)
    elif operator == "multiply":
        result = int(left) * int(right)
    else:
        raise EngineError(f"Unsupported checked Polars integer operator: {operator}")
    if not _PORTABLE_INTEGER_MIN <= result <= _PORTABLE_INTEGER_MAX:
        raise ValueError("Open Wrangler integer result exceeds the portable 38-digit envelope.")
    return result


def _polars_checked_integer_formula_scalar(left: Any, right: Any, operator: str) -> Any:
    """Use Python integers only when a UInt128 operand cannot narrow to Int128."""

    import polars as pl

    def calculate(operands: Any) -> Any:
        return pl.Series(
            [
                _polars_checked_integer_value(left_value, right_value, operator)
                for left_value, right_value in operands.struct.unnest().iter_rows()
            ],
            dtype=pl.Int128,
        )

    return pl.struct(
        left.alias("_ow_left_operand"),
        right.alias("_ow_right_operand"),
    ).map_batches(calculate, return_dtype=pl.Int128, is_elementwise=True)


def _polars_checked_integer_formula(left: Any, right: Any, operator: str) -> Any:
    import polars as pl

    integer_type = pl.Int128
    decimal_type = pl.Decimal(38, 0)
    left = left.cast(integer_type)
    right = right.cast(integer_type)
    zero = pl.lit(0, dtype=integer_type)
    maximum = pl.lit(_PORTABLE_INTEGER_MAX, dtype=integer_type)
    minimum = pl.lit(_PORTABLE_INTEGER_MIN, dtype=integer_type)
    if operator == "add":
        positive = pl.when(right > 0).then(right).otherwise(zero)
        negative = pl.when(right < 0).then(right).otherwise(zero)
        safe = ((right <= 0) | (left <= maximum - positive)) & ((right >= 0) | (left >= minimum - negative))
    elif operator == "subtract":
        positive = pl.when(right > 0).then(right).otherwise(zero)
        negative = pl.when(right < 0).then(right).otherwise(zero)
        safe = ((right >= 0) | (left <= maximum + negative)) & ((right <= 0) | (left >= minimum + positive))
    elif operator == "multiply":
        left_in_range = left.is_between(minimum, maximum)
        right_in_range = right.is_between(minimum, maximum)
        left_magnitude = left.clip(_PORTABLE_INTEGER_MIN, _PORTABLE_INTEGER_MAX).abs()
        right_magnitude = right.clip(_PORTABLE_INTEGER_MIN, _PORTABLE_INTEGER_MAX).abs()
        nonzero = right_magnitude != 0
        divisor = pl.when(nonzero).then(right_magnitude).otherwise(pl.lit(1, dtype=integer_type))
        safe = (left == 0) | (right == 0) | (left_in_range & right_in_range & (left_magnitude <= maximum // divisor))
    else:
        raise EngineError(f"Unsupported checked Polars integer operator: {operator}")
    safe = safe.fill_null(True)
    checked_left = pl.when(safe).then(left).otherwise(zero)
    checked_right = pl.when(safe).then(right).otherwise(zero)
    result = {
        "add": checked_left + checked_right,
        "subtract": checked_left - checked_right,
        "multiply": checked_left * checked_right,
    }[operator]
    return (
        pl.when(safe)
        .then(result.cast(pl.String))
        .otherwise(pl.lit("Open Wrangler integer result exceeds the portable 38-digit envelope."))
        .cast(decimal_type, strict=True)
        .cast(pl.Int128)
    )


def _polars_aggregation(aggregation: Mapping[str, Any], dtype: Any, schema: Mapping[str, Any]) -> Any:
    expression = _ow_polars_col(schema, bound_column_name(aggregation["column"], "groupBy"))
    if dtype.is_float():
        expression = expression.fill_nan(None)
    operation = aggregation["operation"]
    method, drop_nulls, checked_integer_sum = _polars_group_aggregation_semantics(operation)
    if checked_integer_sum and dtype.is_integer():
        return _polars_checked_integer_sum(expression, dtype).alias(aggregation["alias"])
    if drop_nulls:
        expression = expression.drop_nulls()
    return getattr(expression, method)().alias(aggregation["alias"])


def _polars_group_aggregation_semantics(operation: str) -> tuple[str, bool, bool]:
    return (
        "n_unique" if operation == "nUnique" else operation,
        operation in {"nUnique", "first", "last"},
        operation == "sum",
    )


def _bound_polars_filter_model(model: Mapping[str, Any]) -> dict[str, Any]:
    return {
        **model,
        "filters": [
            {**column_filter, "column": bound_column_name(column_filter["column"], "filterRows")}
            for column_filter in model.get("filters", [])
        ],
        "sort": [{**rule, "column": bound_column_name(rule["column"], "filterRows")} for rule in model.get("sort", [])],
    }


def _polars_text_summary(series: Any) -> dict[str, int | float]:
    import polars as pl

    lengths = series.cast(pl.String, strict=False).str.len_chars().drop_nulls()
    if lengths.is_empty():
        return {"emptyCount": 0}
    return {
        "emptyCount": int((lengths == 0).sum()),
        "minLength": int(lengths.min()),
        "maxLength": int(lengths.max()),
        "meanLength": float(lengths.mean()),
    }


def _polars_numeric_visualization(series: Any, max_bins: int = 20) -> dict[str, Any]:
    from math import nextafter

    import polars as pl

    numeric_values = series.cast(pl.Float64, strict=False)
    finite_mask = numeric_values.is_finite().fill_null(False)
    finite_count = int(finite_mask.sum())
    if finite_count == 0:
        return {"kind": "numeric", "bins": []}
    finite_values = numeric_values if finite_count == len(numeric_values) else numeric_values.filter(finite_mask)
    bin_count = numeric_histogram_bin_count(finite_count, int(finite_values.n_unique()), max_bins)
    minimum = _maybe_float(finite_values.min())
    maximum = _maybe_float(finite_values.max())
    edges = numeric_histogram_edges(minimum, maximum, bin_count)
    if not edges:
        return {"kind": "numeric", "bins": []}
    if minimum == maximum:
        return numeric_visualization_from_bin_counts(minimum, maximum, [finite_count])

    histogram_edges = [edges[0], *[nextafter(edge, float("-inf")) for edge in edges[1:-1]], edges[-1]]
    if all(left < right for left, right in zip(histogram_edges, histogram_edges[1:], strict=False)):
        histogram = finite_values.hist(
            bins=histogram_edges,
            include_breakpoint=False,
            include_category=False,
        )
        counts = (row[0] for row in histogram.iter_rows())
    else:
        value_name = "__open_wrangler_numeric_value"
        numeric_value = pl.col(value_name)
        bucket = pl.when(numeric_value < pl.lit(edges[1])).then(pl.lit(0, dtype=pl.UInt8))
        for bin_index in range(1, bin_count - 1):
            bucket = bucket.when(numeric_value < pl.lit(edges[bin_index + 1])).then(pl.lit(bin_index, dtype=pl.UInt8))
        bucket = bucket.otherwise(pl.lit(bin_count - 1, dtype=pl.UInt8)).alias("bucket")
        grouped_counts = (
            finite_values.to_frame(value_name)
            .lazy()
            .group_by(bucket)
            .agg(pl.len().alias("count"))
            .collect(engine="streaming")
        )
        normalized_counts = [0] * bin_count
        for bin_index, count in grouped_counts.iter_rows():
            normalized_counts[int(bin_index)] = int(count)
        counts = normalized_counts
    return numeric_visualization_from_bin_counts(minimum, maximum, counts)


def _maybe_float(value: Any) -> float | None:
    try:
        result = None if value is None else float(value)
        return result if result is None or isfinite(result) else None
    except (TypeError, ValueError):
        return None


_POLARS_DURATION_HELPERS = '''def duration_text(expression, time_unit):
    """Format a Polars Duration expression as Python timedelta text."""
    import polars as pl

    scale = {"ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[time_unit]
    ticks = expression.cast(pl.Int64)
    days = ticks // (86_400 * scale)
    remainder = ticks % (86_400 * scale)
    seconds = remainder // scale
    fraction = remainder % scale

    def padded(value, width):
        return value.cast(pl.String).str.zfill(width)

    if scale == 1_000:
        fraction_text = padded(fraction * 1_000, 6)
    elif scale == 1_000_000:
        fraction_text = padded(fraction, 6)
    else:
        fraction_text = (
            pl.when(fraction % 1_000 == 0)
            .then(padded(fraction // 1_000, 6))
            .otherwise(padded(fraction, 9))
        )
    day_text = (
        pl.when(days == 0)
        .then(pl.lit(""))
        .otherwise(pl.format("{} {}, ", days, pl.when(days.abs() == 1).then(pl.lit("day")).otherwise(pl.lit("days"))))
    )
    return pl.concat_str(
        day_text,
        (seconds // 3_600).cast(pl.String),
        pl.lit(":"),
        padded(seconds // 60 % 60, 2),
        pl.lit(":"),
        padded(seconds % 60, 2),
        pl.when(fraction == 0).then(pl.lit("")).otherwise(pl.lit(".") + fraction_text),
    )


def format_csv_durations(frame):
    """Format duration columns as Python timedelta text before CSV export."""
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    expressions = [
        duration_text(pl.nth(position), dtype.time_unit).alias(name)
        for position, (name, dtype) in enumerate(schema.items())
        if isinstance(dtype, pl.Duration)
    ]
    return frame.with_columns(expressions) if expressions else frame'''


_POLARS_CSV_DIALECT_HELPER = '''def validate_csv_dialect(frame, delimiter, quote_char):
    """Reject CSV syntax that native Polars formatters cannot escape."""
    import polars as pl

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    for dtype in schema.values():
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
        if delimiter in characters:
            raise ValueError(
                f"Polars CSV export does not support this delimiter for {dtype} columns, "
                "regardless of their values or row count. Choose comma, tab, semicolon or pipe "
                "with a double-quote character."
            )
        if quote_char in characters:
            raise ValueError(
                f"Polars CSV export does not support this quote character for {dtype} columns, "
                "regardless of their values or row count. Choose comma, tab, semicolon or pipe "
                "with a double-quote character."
            )'''


def _polars_csv_dialect_needs_guard(
    columns: Sequence[Mapping[str, Any]],
    delimiter: str,
    quote_char: str,
) -> bool:
    for column in columns:
        raw = str(column.get("rawType", ""))
        if raw in {"Int8", "Int16", "Int32", "Int64", "UInt8", "UInt16", "UInt32", "UInt64"}:
            characters = "-0123456789" if not raw.startswith("UInt") else "0123456789"
        elif raw in {"Float32", "Float64"}:
            characters = "-+.0123456789einfNaN"
        elif raw.startswith("Decimal("):
            characters = "-.0123456789"
        elif raw == "Boolean":
            characters = "truefalse"
        elif raw == "Date":
            characters = "-+0123456789"
        elif raw == "Time":
            characters = ":.0123456789"
        elif raw.startswith("Datetime("):
            characters = "-+T:.0123456789"
        else:
            continue
        if delimiter in characters or quote_char in characters:
            return True
    return False
