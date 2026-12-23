"""Pandas helpers for partitioned and ordered window calculations."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any


def _open_wrangler_window_function(
    index: Any,
    function: str,
    values: Any = None,
    partition_by: Sequence[Any] = (),
    order_by: Sequence[tuple[Any, str, str]] = (),
    offset: int = 1,
    window: int | None = None,
) -> Any:
    from decimal import Decimal
    from functools import cmp_to_key

    import numpy as np
    import pandas as pd

    n = len(index)

    def missing(value: Any) -> bool:
        try:
            result = pd.isna(value)
        except (TypeError, ValueError):
            return False
        return bool(result) if isinstance(result, (bool, np.bool_)) else False

    def scalar(value: Any) -> Any:
        if missing(value):
            return None
        if isinstance(value, np.generic):
            value = value.item()
        if isinstance(value, Decimal) and value.is_nan():
            return None
        if isinstance(value, float) and value == 0:
            return 0.0
        return value

    def column_values(series: Any) -> list[Any]:
        return [scalar(series.iloc[position]) for position in range(n)]

    partition_values = [column_values(series) for series in partition_by]
    order_values = [(column_values(series), direction, nulls) for series, direction, nulls in order_by]

    def compare_rows(left: int, right: int) -> int:
        for values_for_order, direction, nulls in order_values:
            left_value = values_for_order[left]
            right_value = values_for_order[right]
            if left_value is None or right_value is None:
                if left_value is None and right_value is None:
                    continue
                if left_value is None:
                    return -1 if nulls == "first" else 1
                return 1 if nulls == "first" else -1
            if left_value == right_value:
                continue
            less = left_value < right_value
            if direction == "desc":
                less = not less
            return -1 if less else 1
        return 0

    groups: dict[tuple[Any, ...], list[int]] = {}
    for row in range(n):
        key = tuple(column_values_for_partition[row] for column_values_for_partition in partition_values)
        groups.setdefault(key, []).append(row)

    order_key = cmp_to_key(compare_rows)
    ordered_groups: list[list[int]] = []
    for rows in groups.values():
        ordered_groups.append(sorted(rows, key=order_key) if len(rows) > 1 else rows)

    def numeric_values(series: Any) -> list[float | None]:
        converted: list[float | None] = []
        for position in range(n):
            value = series.iloc[position]
            if missing(value) or (isinstance(value, Decimal) and value.is_nan()):
                converted.append(None)
                continue
            try:
                number = float(value)
            except (TypeError, ValueError) as error:
                raise ValueError("Window function requires a numeric column.") from error
            converted.append(0.0 if number == 0 else number)
        return converted

    def take_source(series: Any, positions: list[int]) -> Any:
        dtype = series.dtype
        if any(position < 0 for position in positions):
            if isinstance(dtype, pd.api.extensions.ExtensionDtype):
                return pd.Series(
                    [pd.NA if position < 0 else series.iloc[position] for position in positions],
                    index=index,
                    dtype=dtype,
                )
            if pd.api.types.is_integer_dtype(dtype):
                return pd.Series(
                    pd.array(
                        [pd.NA if position < 0 else int(series.iloc[position]) for position in positions],
                        dtype="Int64",
                    ),
                    index=index,
                )
            if pd.api.types.is_bool_dtype(dtype):
                return pd.Series(
                    pd.array(
                        [pd.NA if position < 0 else bool(series.iloc[position]) for position in positions],
                        dtype="boolean",
                    ),
                    index=index,
                )
            return pd.Series(
                [None if position < 0 else series.iloc[position] for position in positions],
                index=index,
                dtype=dtype,
            )
        if isinstance(dtype, pd.api.extensions.ExtensionDtype):
            return pd.Series([series.iloc[position] for position in positions], index=index, dtype=dtype)
        return pd.Series(series.to_numpy()[positions], index=index, dtype=dtype)

    if function in {"row_number", "rank", "dense_rank"}:
        result: list[int] = [1] * n
        for rows in ordered_groups:
            if function == "row_number":
                for position, row in enumerate(rows):
                    result[row] = position + 1
                continue
            if not order_values:
                for row in rows:
                    result[row] = 1
                continue
            previous_key: tuple[Any, ...] | None = None
            current = 0
            for position, row in enumerate(rows):
                key = tuple(order_column[row] for order_column, _, _ in order_values)
                if position == 0 or key != previous_key:
                    current = position + 1 if function == "rank" else current + 1
                    previous_key = key
                result[row] = current
        return pd.Series(pd.array(result, dtype="Int64"), index=index)

    if function in {"lag", "lead"}:
        source_positions = [-1] * n
        for rows in ordered_groups:
            for position, row in enumerate(rows):
                source_position = position - offset if function == "lag" else position + offset
                if 0 <= source_position < len(rows):
                    source_positions[row] = rows[source_position]
        return take_source(values, source_positions)

    converted = numeric_values(values)
    output: list[float | None] = [None] * n
    if function == "cumsum":
        for rows in ordered_groups:
            total = 0.0
            for row in rows:
                value = converted[row]
                if value is None:
                    continue
                total += value
                output[row] = total
    elif function == "cummean":
        for rows in ordered_groups:
            total = 0.0
            count = 0
            for row in rows:
                value = converted[row]
                if value is None:
                    continue
                total += value
                count += 1
                output[row] = total / count
    elif function in {"cummin", "cummax"}:
        for rows in ordered_groups:
            current: float | None = None
            for row in rows:
                value = converted[row]
                if value is None:
                    continue
                if current is None or (value < current if function == "cummin" else value > current):
                    current = value
                output[row] = current
    elif function in {"rolling_sum", "rolling_mean"}:
        size = int(window or 1)
        for rows in ordered_groups:
            running = 0.0
            count = 0
            for position, row in enumerate(rows):
                value = converted[row]
                if value is not None:
                    running += value
                    count += 1
                expired_position = position - size
                if expired_position >= 0:
                    expired = converted[rows[expired_position]]
                    if expired is not None:
                        running -= expired
                        count -= 1
                if count:
                    output[row] = running if function == "rolling_sum" else running / count
    elif function == "pct_change":
        for rows in ordered_groups:
            previous: float | None = None
            for position, row in enumerate(rows):
                value = converted[row]
                if position > 0 and previous is not None and value is not None and previous != 0:
                    output[row] = (value - previous) / previous
                previous = value
    elif function == "percent_of_group":
        for rows in ordered_groups:
            present = [value for row in rows if (value := converted[row]) is not None]
            total = sum(present)
            if not present or total == 0:
                continue
            for row in rows:
                value = converted[row]
                if value is not None:
                    output[row] = value * 100.0 / total
    else:
        raise ValueError(f"Unsupported window function: {function}")

    return pd.Series(
        [float("nan") if value is None else value for value in output],
        index=index,
        dtype="float64",
    )
