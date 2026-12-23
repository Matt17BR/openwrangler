"""Shared type and column rules for appending rows from a file or live dataframe.

Columns are matched by exact name. Shared columns widen only through the strict portable table in
``append_common_type``; everything else is an actionable error rather than a backend-specific coercion.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import Any

SUPPORTED_APPEND_TYPES = frozenset(
    {
        "string",
        "integer",
        "float",
        "decimal",
        "boolean",
        "datetime",
        "date",
        "duration",
        "binary",
        "list",
        "struct",
    }
)


def append_type_label(column_type: str) -> str:
    return {"string": "text", "boolean": "Boolean"}.get(column_type, column_type)


def append_common_type(left_type: str, right_type: str) -> str | None:
    """Return the portable widened type for two column types, or None when they are incompatible."""
    if left_type not in SUPPORTED_APPEND_TYPES or right_type not in SUPPORTED_APPEND_TYPES:
        return None
    if left_type == right_type:
        return left_type
    if {left_type, right_type} == {"integer", "float"}:
        return "float"
    return None


def append_columns(
    left_columns: Sequence[tuple[str, str]],
    right_columns: Sequence[tuple[str, str]],
    *,
    left_label: str = "current data",
    right_label: str = "appended data",
) -> list[dict[str, Any]]:
    """Return ordered output columns and type decisions for one append operation.

    Each result has ``name``, ``type``, and the original ``leftType``/``rightType`` when present. Output order is every
    left column in order, followed by right-only columns in their original order.
    """
    for label, columns in ((left_label, left_columns), (right_label, right_columns)):
        seen: set[str] = set()
        for name, _column_type in columns:
            if name in seen:
                raise ValueError(f"Can't append rows because the {label} has more than one column named {name!r}.")
            seen.add(name)

    left_by_name = {str(name): str(column_type) for name, column_type in left_columns}
    right_by_name = {str(name): str(column_type) for name, column_type in right_columns}
    ordered = [str(name) for name, _ in left_columns] + [
        str(name) for name, _ in right_columns if str(name) not in left_by_name
    ]
    result: list[dict[str, Any]] = []
    for name in ordered:
        left_type = left_by_name.get(name)
        right_type = right_by_name.get(name)
        if left_type is not None and right_type is not None:
            common = append_common_type(left_type, right_type)
            if common is None:
                raise ValueError(
                    f"Can't append column {name!r}: incompatible types "
                    f"{append_type_label(left_type)} ({left_label}) and "
                    f"{append_type_label(right_type)} ({right_label}). "
                    "Convert one side to a compatible type first."
                )
            column_type = common
        else:
            column_type = left_type if left_type is not None else right_type
            assert column_type is not None
            if column_type not in SUPPORTED_APPEND_TYPES:
                raise ValueError(
                    f"Can't append column {name!r}: unsupported column type {append_type_label(column_type)}."
                )
        result.append(
            {
                "name": name,
                "type": column_type,
                "leftType": left_type,
                "rightType": right_type,
            }
        )
    return result


def validate_append_source_params(params: Mapping[str, Any]) -> dict[str, Any]:
    """Validate that exactly one append source was supplied and preserve only that source."""
    file_value = params.get("file")
    variable = params.get("variable")
    if (file_value is None) == (variable is None):
        raise ValueError("appendFile requires exactly one of file or variable.")
    if file_value is not None:
        from .lookup import LookupContractError, validate_lookup_file

        try:
            normalized_file = validate_lookup_file(file_value, "appendFile.file")
        except LookupContractError as error:
            raise ValueError(str(error)) from error
        return {"file": normalized_file}
    from .pivot_longer import PivotLongerContractError, validate_pivot_longer_output_name

    try:
        name = validate_pivot_longer_output_name(variable, "appendFile.variable")
    except PivotLongerContractError as error:
        raise ValueError(str(error)) from error
    return {"variable": name}


def append_schema_descriptors(schema: Iterable[Mapping[str, Any]]) -> list[tuple[str, str]]:
    """Convert engine schema descriptors to exact ``(name, semantic type)`` pairs."""
    return [(str(column["name"]), str(column["type"])) for column in schema]


def validate_runnable_append_steps(steps: Iterable[Mapping[str, Any]]) -> None:
    """Reject live-variable appends in standalone runnable scripts."""
    from .engines.base import EngineError

    for step in steps:
        params = step.get("params")
        if str(step.get("kind")) == "appendFile" and isinstance(params, Mapping) and "variable" in params:
            raise EngineError("Runnable scripts cannot append a live notebook variable. Append a file instead.")


def resolve_append_variable(source: Mapping[str, Any] | None, name: str) -> Any:
    """Resolve one live dataframe variable only for a session opened from a notebook value."""
    from .engines.base import EngineError
    from .session_source import resolve_notebook_variable

    if not isinstance(source, Mapping) or source.get("kind") not in {"notebookVariable", "notebookOutput"}:
        raise EngineError(
            "Appending another live dataframe requires a session opened from a notebook dataframe. "
            "Append a file instead, or open the live dataframe first."
        )
    try:
        return resolve_notebook_variable({"kind": "notebookVariable", "variableName": name})
    except EngineError as error:
        raise EngineError(str(error)) from error
