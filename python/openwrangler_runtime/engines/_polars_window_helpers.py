"""Polars helpers for partitioned and ordered window calculations."""

from __future__ import annotations


def window_function(
    frame,
    function,
    new_column,
    partition_by=(),
    order_by=(),
    column=None,
    offset=1,
    window=None,
):
    """Append one partition-aware window calculation column using Polars expressions."""
    import polars as pl

    ranking = function in ("row_number", "rank", "dense_rank")
    if function not in (
        "row_number",
        "rank",
        "dense_rank",
        "lag",
        "lead",
        "cumsum",
        "cummean",
        "cummin",
        "cummax",
        "rolling_mean",
        "rolling_sum",
        "pct_change",
        "percent_of_group",
    ):
        raise ValueError(f"Unsupported window function: {function}")
    if not ranking and column is None:
        raise ValueError(f"Window function {function} requires a value column.")
    if function in ("rolling_mean", "rolling_sum") and window is None:
        raise ValueError(f"Window function {function} requires a window size.")

    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    names = list(schema.names())
    if new_column in names:
        raise ValueError("Window function output collides with an existing column.")
    used = {name.casefold() for name in names}

    def temporary(base):
        """Return a column name that does not collide with the input schema."""
        candidate = base
        while candidate.casefold() in used:
            candidate += "_"
        used.add(candidate.casefold())
        return candidate

    def column_expr(name):
        """Return a Polars expression selecting one exact column name."""
        if name != "*" and not (name.startswith("^") and name.endswith("$")):
            return pl.col(name)
        escaped = "".join("\\" + ch if ch in "\\.^$|?*+()[]{}" else ch for ch in name)
        return pl.col("^" + escaped + "$").alias(name)

    def normalized_expr(name):
        """Return a column value expression that treats floating NaN as missing."""
        expr = column_expr(name)
        return expr.fill_nan(None) if schema[name].is_float() else expr

    position_name = temporary("window_position")
    partition_names = []
    partition_exprs = []
    for index, name in enumerate(partition_by):
        temp = temporary(f"window_partition_{index + 1}")
        partition_names.append(temp)
        partition_exprs.append(normalized_expr(name).alias(temp))

    order_names = []
    order_exprs = []
    for index, rule in enumerate(order_by):
        name = rule[0]
        temp = temporary(f"window_order_{index + 1}")
        order_names.append(temp)
        order_exprs.append(normalized_expr(name).alias(temp))

    def partitioned(expr):
        """Apply one expression within each partition, or globally when unpartitioned."""
        return expr.over(partition_names) if partition_names else expr

    prepared = frame.with_columns(
        [
            pl.int_range(0, pl.len(), dtype=pl.Int64).alias(position_name),
            *partition_exprs,
            *order_exprs,
        ]
    )
    if order_by:
        descending = [str(rule[1]) == "desc" for rule in order_by]
        nulls_last = [str(rule[2]) == "last" for rule in order_by]
        ordered = prepared.sort(
            [*order_names, position_name],
            descending=[*descending, False],
            nulls_last=[*nulls_last, False],
            maintain_order=True,
        )
    else:
        ordered = prepared

    if function == "row_number":
        calculation = partitioned(pl.col(position_name).cum_count()).cast(pl.Int64)
    elif function in ("rank", "dense_rank"):
        if not order_by:
            calculation = pl.lit(1, dtype=pl.Int64)
        else:
            row_number = partitioned(pl.col(position_name).cum_count())
            changes = row_number == 1
            for name in order_names:
                changes = changes | pl.col(name).ne_missing(partitioned(pl.col(name).shift(1)))
            if function == "dense_rank":
                calculation = partitioned(changes.cast(pl.Int64).cum_sum())
            else:
                calculation = partitioned(pl.when(changes).then(row_number).otherwise(None).forward_fill()).cast(
                    pl.Int64
                )
    elif function in ("lag", "lead"):
        direction = offset if function == "lag" else -offset
        calculation = partitioned(column_expr(column).shift(direction))
    else:
        value = column_expr(column)
        if schema[str(column)].is_float():
            value = value.fill_nan(None)
        numeric = value.cast(pl.Float64)
        if function == "cumsum":
            calculation = partitioned(numeric.cum_sum()).cast(pl.Float64)
        elif function == "cummean":
            total = partitioned(numeric.cum_sum())
            count = partitioned(numeric.cum_count()).cast(pl.Float64)
            calculation = pl.when(numeric.is_null()).then(None).otherwise(total / count).cast(pl.Float64)
        elif function == "cummin":
            calculation = partitioned(numeric.cum_min()).cast(pl.Float64)
        elif function == "cummax":
            calculation = partitioned(numeric.cum_max()).cast(pl.Float64)
        elif function in ("rolling_sum", "rolling_mean"):
            method = "rolling_sum" if function == "rolling_sum" else "rolling_mean"
            rolling = getattr(numeric, method)(int(window or 1), min_samples=1)
            calculation = partitioned(rolling).cast(pl.Float64)
        elif function == "pct_change":
            previous = partitioned(numeric.shift(1))
            missing = numeric.is_null() | previous.is_null() | (previous == 0).fill_null(False)
            calculation = pl.when(missing).then(None).otherwise((numeric - previous) / previous).cast(pl.Float64)
        else:
            total = partitioned(numeric.sum())
            missing = numeric.is_null() | total.is_null() | (total == 0).fill_null(False)
            calculation = pl.when(missing).then(None).otherwise(numeric * 100.0 / total).cast(pl.Float64)

    result = ordered.with_columns(calculation.alias(new_column))
    if order_by:
        result = result.sort(position_name, maintain_order=True)
    return result.drop([position_name, *partition_names, *order_names])
