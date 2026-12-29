"""Shared type and column rules for appending rows from a file or live dataframe.

Columns are matched by exact name. Shared columns widen only through the strict portable table in
``append_common_type``; everything else is an actionable error rather than a backend-specific coercion.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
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
