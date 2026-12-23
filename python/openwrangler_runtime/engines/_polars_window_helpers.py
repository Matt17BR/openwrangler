"""Polars helpers for partitioned and ordered window calculations."""

from __future__ import annotations


def window_function(frame, function, new_column, partition_by=(), order_by=(), column=None, offset=1, window=None):
    """Append one partition-aware window calculation column using Polars expressions."""
    import polars as pl

    allowed = (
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
    )
    ranking = function in ("row_number", "rank", "dense_rank")
    if function not in allowed:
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
        return column_expr(name).fill_nan(None) if schema[name].is_float() else column_expr(name)

    position_name = temporary("window_position")
    partition_names = [temporary(f"window_partition_{index + 1}") for index in range(len(partition_by))]
    partition_exprs = [
        normalized_expr(name).alias(temp) for name, temp in zip(partition_by, partition_names, strict=True)
    ]
    order_names = [temporary(f"window_order_{index + 1}") for index in range(len(order_by))]
    order_exprs = [normalized_expr(rule[0]).alias(temp) for rule, temp in zip(order_by, order_names, strict=True)]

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
        ordered = prepared.sort(
            [*order_names, position_name],
            descending=[*[str(rule[1]) == "desc" for rule in order_by], False],
            nulls_last=[*[str(rule[2]) == "last" for rule in order_by], False],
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
        calculation = partitioned(column_expr(column).shift(offset if function == "lag" else -offset))
    else:
        value = column_expr(column)
        if schema[str(column)].is_float():
            value = value.fill_nan(None)
        numeric = value.cast(pl.Float64)
        if function in ("cumsum", "cummin", "cummax"):
            method = {"cumsum": "cum_sum", "cummin": "cum_min", "cummax": "cum_max"}[function]
            calculation = partitioned(getattr(numeric, method)()).cast(pl.Float64)
        elif function == "cummean":
            total, count = partitioned(numeric.cum_sum()), partitioned(numeric.cum_count()).cast(pl.Float64)
            calculation = pl.when(numeric.is_null()).then(None).otherwise(total / count).cast(pl.Float64)
        elif function in ("rolling_sum", "rolling_mean"):
            rolling = getattr(numeric, "rolling_sum" if function == "rolling_sum" else "rolling_mean")(
                int(window or 1), min_samples=1
            )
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
