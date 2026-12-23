"""Shared type, column, and cardinality rules for joining another table or live dataframe.

Columns are matched by exact name across typed key columns. Missing keys never match, duplicate right keys emit one
row per match, and right/full joins coalesce matching key pairs into the left key columns.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from .lookup import LOOKUP_KEY_TYPES, LookupContractError, validate_lookup_file
from .pivot_longer import (
    PivotLongerContractError,
    portable_pivot_longer_name_key,
    validate_pivot_longer_output_name,
)

JOIN_TYPES = frozenset({"inner", "left", "right", "full", "semi", "anti"})
JOIN_KEY_TYPES = LOOKUP_KEY_TYPES
JOIN_OUTPUT_TYPES = frozenset({"string", "integer", "float", "decimal", "boolean", "date", "datetime", "duration"})
MAX_JOIN_KEYS = 8
MAX_JOIN_COLUMNS = 64
MAX_JOIN_OUTPUT_ROWS = 5_000_000
_PRIVATE_ROW_ID_PREFIX = "__open_wrangler_internal_row_id_"


def join_type_label(column_type: str) -> str:
    return {"string": "text", "boolean": "Boolean"}.get(column_type, column_type)


def _validate_name(value: Any, label: str) -> str:
    try:
        return validate_pivot_longer_output_name(value, label)
    except PivotLongerContractError as error:
        raise ValueError(str(error)) from error


def validate_join_tables_params(params: Mapping[str, Any]) -> dict[str, Any]:
    """Validate join type, one source, typed key pairs, and explicit outputs."""
    join_type = params.get("joinType")
    if not isinstance(join_type, str) or join_type not in JOIN_TYPES:
        raise ValueError("joinTables.joinType must be inner, left, right, full, semi, or anti.")
    file_value = params.get("file")
    variable = params.get("variable")
    if (file_value is None) == (variable is None):
        raise ValueError("joinTables requires exactly one of file or variable.")
    source: dict[str, Any]
    if file_value is not None:
        try:
            source = {"file": validate_lookup_file(file_value, "joinTables.file")}
        except LookupContractError as error:
            raise ValueError(str(error)) from error
    else:
        source = {"variable": _validate_name(variable, "joinTables.variable")}

    keys = params.get("keys")
    if not isinstance(keys, list) or not 1 <= len(keys) <= MAX_JOIN_KEYS:
        raise ValueError(f"joinTables.keys must contain between 1 and {MAX_JOIN_KEYS} key pairs.")
    normalized_keys: list[dict[str, Any]] = []
    right_key_names: set[str] = set()
    for index, key in enumerate(keys):
        if not isinstance(key, Mapping) or set(key) != {"column", "rightColumn"}:
            raise ValueError("Each join key must contain exactly column and rightColumn.")
        right_column = _validate_name(key["rightColumn"], f"joinTables.keys[{index}].rightColumn")
        if not isinstance(key["column"], Mapping):
            raise ValueError(f"joinTables.keys[{index}].column must be a column reference object.")
        if right_column in right_key_names:
            raise ValueError("joinTables.keys rightColumn names must be unique.")
        right_key_names.add(right_column)
        normalized_keys.append({"column": key["column"], "rightColumn": right_column})

    columns = params.get("columns")
    if not isinstance(columns, list) or len(columns) > MAX_JOIN_COLUMNS:
        raise ValueError(f"joinTables.columns must contain at most {MAX_JOIN_COLUMNS} columns.")
    if join_type in {"semi", "anti"} and columns:
        raise ValueError("Semi and anti joins return only left columns; joinTables.columns must be empty.")
    normalized_columns: list[dict[str, str]] = []
    seen_right: set[str] = set()
    seen_new: set[str] = set()
    for index, column in enumerate(columns):
        if not isinstance(column, Mapping) or set(column) != {"rightColumn", "newColumn"}:
            raise ValueError("Each join output must contain exactly rightColumn and newColumn.")
        right_column = _validate_name(column["rightColumn"], f"joinTables.columns[{index}].rightColumn")
        new_column = _validate_name(column["newColumn"], f"joinTables.columns[{index}].newColumn")
        if right_column in seen_right:
            raise ValueError("joinTables.columns rightColumn names must be unique.")
        new_key = portable_pivot_longer_name_key(new_column)
        if new_key in seen_new:
            raise ValueError("joinTables.columns newColumn names must be unique, ignoring case.")
        seen_right.add(right_column)
        seen_new.add(new_key)
        normalized_columns.append({"rightColumn": right_column, "newColumn": new_column})

    return {
        "joinType": join_type,
        **source,
        "keys": normalized_keys,
        "columns": normalized_columns,
    }


def check_join_columns(
    left_columns: Sequence[tuple[str, str]],
    right_columns: Sequence[tuple[str, str]],
    keys: Sequence[tuple[str, str]],
    outputs: Sequence[tuple[str, str]],
) -> None:
    """Refuse incompatible join keys, unsupported outputs, duplicate names, and output collisions."""
    for columns, side in ((left_columns, "current data"), (right_columns, "right table")):
        seen: set[str] = set()
        for name, _column_type in columns:
            if name in seen:
                raise ValueError(f"Can't join rows because the {side} has more than one column named {name!r}.")
            seen.add(name)
    for name, _column_type in right_columns:
        if name.casefold().startswith(_PRIVATE_ROW_ID_PREFIX):
            raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    left_types = {name: column_type for name, column_type in left_columns}
    right_types = {name: column_type for name, column_type in right_columns}
    for left_name, right_name in keys:
        left_type = left_types.get(left_name)
        if left_type is None:
            raise ValueError(f"The current data has no column named {left_name!r}.")
        if left_type not in JOIN_KEY_TYPES:
            raise ValueError(
                f"Join tables can match text, integer, Boolean or date keys, not {join_type_label(left_type)} "
                f"column {left_name!r}."
            )
        right_type = right_types.get(right_name)
        if right_type is None:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        if right_type != left_type:
            raise ValueError(
                f"Can't match {left_name!r} ({join_type_label(left_type)}) with right column {right_name!r} "
                f"({join_type_label(right_type)}). Key columns must have the same type."
            )
    for right_name, _new_name in outputs:
        right_type = right_types.get(right_name)
        if right_type is None:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        if right_type not in JOIN_OUTPUT_TYPES:
            raise ValueError(
                f"Join output column {right_name!r} holds {join_type_label(right_type)} values, which can't be added."
            )
    taken = {portable_pivot_longer_name_key(name): name for name, _column_type in left_columns}
    for _right_name, new_name in outputs:
        key = portable_pivot_longer_name_key(new_name)
        if key in taken:
            raise ValueError(
                f"Join tables would add {new_name!r}, but the data already has a column named {taken[key]!r}."
            )
        taken[key] = new_name


def check_join_output_rows(predicted: int) -> None:
    """Refuse a join before materializing when its predicted output exceeds the portable limit."""
    if predicted > MAX_JOIN_OUTPUT_ROWS:
        raise ValueError(
            f"Join would produce {predicted:,} rows, exceeding the limit of {MAX_JOIN_OUTPUT_ROWS:,}. "
            "Filter the inputs or choose a different join type before trying again."
        )


def format_join_warning(
    join_type: str,
    left_rows: int,
    right_rows: int,
    matched_left: int,
    unmatched_left: int,
    unmatched_right: int,
    matched_pairs: int,
    duplicate_right_rows: int,
) -> str:
    """Format bounded live join diagnostics for the draft preview banner."""
    if join_type == "semi":
        output_rows = matched_left
    elif join_type == "anti":
        output_rows = left_rows - matched_left
    else:
        output_rows = matched_pairs
        if join_type in {"left", "full"}:
            output_rows += unmatched_left
        if join_type in {"right", "full"}:
            output_rows += unmatched_right
    match_rate = 100.0 * matched_left / left_rows if left_rows else 0.0
    fanout = matched_pairs / matched_left if matched_left else 0.0
    duplicate_rate = 100.0 * duplicate_right_rows / right_rows if right_rows else 0.0
    return (
        f"Join preview: match rate {match_rate:.1f}% ({matched_left:,} of {left_rows:,} left rows matched), "
        f"unmatched left {unmatched_left:,}, unmatched right {unmatched_right:,}, "
        f"fan-out {fanout:.2f}x, duplicate right key rows {duplicate_rate:.1f}%, output {output_rows:,} rows."
    )


def resolve_join_variable(source: Mapping[str, Any] | None, name: str) -> Any:
    """Resolve one live dataframe variable only for a session opened from a notebook value."""
    from .engines.base import EngineError
    from .session_source import resolve_notebook_variable

    if not isinstance(source, Mapping) or source.get("kind") not in {"notebookVariable", "notebookOutput"}:
        raise EngineError(
            "Joining another live dataframe requires a session opened from a notebook dataframe. "
            "Join a file instead, or open the live dataframe first."
        )
    try:
        return resolve_notebook_variable({"kind": "notebookVariable", "variableName": name})
    except EngineError as error:
        raise EngineError(str(error)) from error


def validate_runnable_join_steps(steps: Sequence[Mapping[str, Any]]) -> None:
    """Reject live-variable joins in standalone runnable scripts."""
    from .engines.base import EngineError

    for step in steps:
        params = step.get("params")
        if str(step.get("kind")) == "joinTables" and isinstance(params, Mapping) and "variable" in params:
            raise EngineError("Runnable scripts cannot join a live notebook variable. Join a file instead.")
