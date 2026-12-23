"""Shared DuckDB window-function SQL construction.

The generated DuckDB compiler embeds these functions directly, so they use only Python builtins and each function has a
one-line docstring.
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
    ranking = function in ("row_number", "rank", "dense_rank")
    if not ranking and column is None:
        raise ValueError(f"Window function {function} requires a value column.")
    if function in ("rolling_mean", "rolling_sum") and window is None:
        raise ValueError(f"Window function {function} requires a window size.")
    output = str(new_column)
    if output.casefold() in {name.casefold() for name in column_names}:
        raise ValueError("Window function output collides with an existing column.")

    def ident(name):
        """Quote one DuckDB identifier."""
        return '"' + str(name).replace('"', '""') + '"'

    def raw_type(name):
        """Return the upper-case DuckDB type recorded for one column."""
        for index, candidate in enumerate(column_names):
            if candidate == str(name):
                return type_names[index]
        raise ValueError(f"Window function references an unavailable column: {name}")

    def is_float(raw):
        """Return whether a DuckDB type stores binary floating-point values."""
        base = str(raw).split("(", 1)[0].strip()
        return base in ("FLOAT", "DOUBLE", "REAL", "FLOAT4", "FLOAT8")

    def ordered_value(name):
        """Return a partition or ordering expression that treats floating NaN as missing."""
        quoted = ident(name)
        if is_float(raw_type(name)):
            return f"CASE WHEN {quoted} IS NOT NULL AND NOT system.main.isnan({quoted}) THEN {quoted} ELSE NULL END"
        return quoted

    def numeric_value(name):
        """Return a floating-point value expression that treats NaN as missing."""
        quoted = ident(name)
        raw = raw_type(name)
        if is_float(raw):
            clean = f"CASE WHEN {quoted} IS NOT NULL AND NOT system.main.isnan({quoted}) THEN {quoted} ELSE NULL END"
            return f"CAST({clean} AS DOUBLE)"
        return f"CAST({quoted} AS DOUBLE)"

    def missing(name):
        """Return the condition marking a numeric value as missing."""
        quoted = ident(name)
        if is_float(raw_type(name)):
            return f"({quoted} IS NULL OR system.main.isnan({quoted}))"
        return f"({quoted} IS NULL)"

    def over(parts, ordering, frame=None):
        """Return one SQL window clause."""
        clauses = []
        if parts:
            clauses.append("PARTITION BY " + ", ".join(parts))
        if ordering:
            clauses.append("ORDER BY " + ", ".join(ordering))
        if frame is not None:
            clauses.append(frame)
        return "OVER (" + " ".join(clauses) + ")"

    partition_exprs = [ordered_value(name) for name in partition_by]
    base_ordering = [
        f"{ordered_value(name)} {str(direction).upper()} NULLS {str(nulls).upper()}"
        for name, direction, nulls in order_by
    ]
    used = {name.casefold() for name in [*column_names, output]}
    position = "window_position"
    while position.casefold() in used:
        position += "_"
    used.add(position.casefold())
    position_ref = ident(position)
    row_ordering = [*base_ordering, f"{position_ref} ASC"]
    standard_over = over(partition_exprs, row_ordering)
    running_frame = "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW"

    if function == "row_number":
        if order_by:
            expression = f"CAST(row_number() {standard_over} AS BIGINT)"
        else:
            expression = f"CAST(row_number() {over(partition_exprs, [f'{position_ref} ASC'])} AS BIGINT)"
    elif function in ("rank", "dense_rank"):
        sql_name = "rank" if function == "rank" else "dense_rank"
        if order_by:
            expression = f"CAST({sql_name}() {over(partition_exprs, base_ordering)} AS BIGINT)"
        else:
            expression = "CAST(1 AS BIGINT)"
    elif function in ("lag", "lead"):
        sql_name = "lag" if function == "lag" else "lead"
        expression = f"{sql_name}({ident(column)}, {int(offset)}) {standard_over}"
    else:
        value = numeric_value(column)
        absent = missing(column)
        if function == "cumsum":
            calculation = f"sum({value}) {over(partition_exprs, row_ordering, running_frame)}"
            expression = f"CAST(CASE WHEN {absent} THEN NULL ELSE {calculation} END AS DOUBLE)"
        elif function == "cummean":
            calculation = f"avg({value}) {over(partition_exprs, row_ordering, running_frame)}"
            expression = f"CAST(CASE WHEN {absent} THEN NULL ELSE {calculation} END AS DOUBLE)"
        elif function == "cummin":
            calculation = f"min({value}) {over(partition_exprs, row_ordering, running_frame)}"
            expression = f"CAST(CASE WHEN {absent} THEN NULL ELSE {calculation} END AS DOUBLE)"
        elif function == "cummax":
            calculation = f"max({value}) {over(partition_exprs, row_ordering, running_frame)}"
            expression = f"CAST(CASE WHEN {absent} THEN NULL ELSE {calculation} END AS DOUBLE)"
        elif function in ("rolling_mean", "rolling_sum"):
            size = int(window or 1)
            frame = (
                "ROWS BETWEEN CURRENT ROW AND CURRENT ROW"
                if size == 1
                else f"ROWS BETWEEN {size - 1} PRECEDING AND CURRENT ROW"
            )
            aggregate = "avg" if function == "rolling_mean" else "sum"
            expression = f"CAST({aggregate}({value}) {over(partition_exprs, row_ordering, frame)} AS DOUBLE)"
        elif function == "pct_change":
            previous = f"lag({value}, 1) {standard_over}"
            expression = (
                f"CAST(CASE WHEN {value} IS NULL OR {previous} IS NULL OR {previous} = 0 "
                f"THEN NULL ELSE ({value} - {previous}) / {previous} END AS DOUBLE)"
            )
        else:
            total = f"sum({value}) {over(partition_exprs, [])}"
            expression = (
                f"CAST(CASE WHEN {value} IS NULL OR {total} IS NULL OR {total} = 0 "
                f"THEN NULL ELSE {value} * 100.0 / {total} END AS DOUBLE)"
            )

    return (
        f"WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS {position_ref} FROM ow) "
        f"SELECT * EXCLUDE ({position_ref}), {expression} AS {ident(output)} "
        f"FROM numbered ORDER BY {position_ref}"
    )
