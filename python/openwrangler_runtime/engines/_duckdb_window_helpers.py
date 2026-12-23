"""Shared DuckDB window-function SQL construction.

The generated DuckDB compiler embeds this function directly, so it uses only Python builtins and has a one-line
docstring.
"""

from __future__ import annotations


def window_function_query(
    columns,
    types,
    function,
    new_column,
    partition_by=(),
    order_by=(),
    column=None,
    offset=1,
    window=None,
):
    """Build a DuckDB query that appends a partition-aware window calculation column."""
    column_names = [str(name) for name in columns]
    type_names = [str(raw).strip().upper() for raw in types]
    if len(column_names) != len(type_names):
        raise ValueError("Window function column metadata is inconsistent.")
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
    if function not in allowed:
        raise ValueError(f"Unsupported window function: {function}")
    ranking = function in ("row_number", "rank", "dense_rank")
    if not ranking and column is None:
        raise ValueError(f"Window function {function} requires a value column.")
    if function in ("rolling_mean", "rolling_sum") and window is None:
        raise ValueError(f"Window function {function} requires a window size.")
    output = str(new_column)
    if output.casefold() in {name.casefold() for name in column_names}:
        raise ValueError("Window function output collides with an existing column.")
    by_name = dict(zip(column_names, type_names, strict=True))
    if any(name not in by_name for name in partition_by):
        missing = next(name for name in partition_by if name not in by_name)
        raise ValueError(f"Window function references an unavailable column: {missing}")
    if column is not None and column not in by_name:
        raise ValueError(f"Window function references an unavailable column: {column}")
    for rule in order_by:
        if rule[0] not in by_name:
            raise ValueError(f"Window function references an unavailable column: {rule[0]}")

    def ident(name):
        """Quote one DuckDB identifier."""
        return '"' + str(name).replace('"', '""') + '"'

    def is_float(name):
        """Return whether a DuckDB type stores binary floating-point values."""
        return by_name[name].split("(", 1)[0].strip() in ("FLOAT", "DOUBLE", "REAL", "FLOAT4", "FLOAT8")

    def ordered(name):
        """Return an expression that treats floating NaN as missing."""
        quoted = ident(name)
        if is_float(name):
            return f"CASE WHEN {quoted} IS NOT NULL AND NOT system.main.isnan({quoted}) THEN {quoted} ELSE NULL END"
        return quoted

    def numeric(name):
        """Return a floating-point value expression that treats NaN as missing."""
        return f"CAST({ordered(name)} AS DOUBLE)" if is_float(name) else f"CAST({ident(name)} AS DOUBLE)"

    def missing(name):
        """Return the condition marking a numeric value as missing."""
        quoted = ident(name)
        return f"({quoted} IS NULL OR system.main.isnan({quoted}))" if is_float(name) else f"({quoted} IS NULL)"

    partition_exprs = [ordered(name) for name in partition_by]
    base_ordering = [
        f"{ordered(name)} {str(direction).upper()} NULLS {str(nulls).upper()}" for name, direction, nulls in order_by
    ]
    used = {name.casefold() for name in [*column_names, output]}
    position = "window_position"
    while position.casefold() in used:
        position += "_"
    position_ref = ident(position)
    row_ordering = [*base_ordering, f"{position_ref} ASC"]
    running_frame = "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW"

    def over(ordering, frame=None):
        """Return one SQL window clause over the current partition."""
        clauses = []
        if partition_exprs:
            clauses.append("PARTITION BY " + ", ".join(partition_exprs))
        if ordering:
            clauses.append("ORDER BY " + ", ".join(ordering))
        if frame is not None:
            clauses.append(frame)
        return "OVER (" + " ".join(clauses) + ")"

    if function == "row_number":
        ordering = row_ordering if order_by else [f"{position_ref} ASC"]
        expression = f"CAST(row_number() {over(ordering)} AS BIGINT)"
    elif function in ("rank", "dense_rank"):
        sql_name = "rank" if function == "rank" else "dense_rank"
        expression = f"CAST({sql_name}() {over(base_ordering)} AS BIGINT)" if order_by else "CAST(1 AS BIGINT)"
    elif function in ("lag", "lead"):
        sql_name = "lag" if function == "lag" else "lead"
        expression = f"{sql_name}({ident(column)}, {int(offset)}) {over(row_ordering)}"
    else:
        value = numeric(column)
        absent = missing(column)
        if function in ("cumsum", "cummean", "cummin", "cummax"):
            aggregate = {"cumsum": "sum", "cummean": "avg", "cummin": "min", "cummax": "max"}[function]
            calculation = f"{aggregate}({value}) {over(row_ordering, running_frame)}"
            expression = f"CAST(CASE WHEN {absent} THEN NULL ELSE {calculation} END AS DOUBLE)"
        elif function in ("rolling_mean", "rolling_sum"):
            size = int(window or 1)
            frame = (
                "ROWS BETWEEN CURRENT ROW AND CURRENT ROW"
                if size == 1
                else f"ROWS BETWEEN {size - 1} PRECEDING AND CURRENT ROW"
            )
            aggregate = "avg" if function == "rolling_mean" else "sum"
            expression = f"CAST({aggregate}({value}) {over(row_ordering, frame)} AS DOUBLE)"
        elif function == "pct_change":
            previous = f"lag({value}, 1) {over(row_ordering)}"
            expression = (
                f"CAST(CASE WHEN {value} IS NULL OR {previous} IS NULL OR {previous} = 0 "
                f"THEN NULL ELSE ({value} - {previous}) / {previous} END AS DOUBLE)"
            )
        else:
            total = f"sum({value}) {over([])}"
            expression = (
                f"CAST(CASE WHEN {value} IS NULL OR {total} IS NULL OR {total} = 0 "
                f"THEN NULL ELSE {value} * 100.0 / {total} END AS DOUBLE)"
            )

    return (
        f"WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS {position_ref} FROM ow) "
        f"SELECT * EXCLUDE ({position_ref}), {expression} AS {ident(output)} "
        f"FROM numbered ORDER BY {position_ref}"
    )
