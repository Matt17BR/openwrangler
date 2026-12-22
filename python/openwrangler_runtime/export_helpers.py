"""Shared writers for cleaned-data export formats."""

from __future__ import annotations

import json
import math
from collections.abc import Iterable, Sequence
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal
from os import PathLike
from typing import Any, BinaryIO

from .engines.base import EngineError


def write_xlsx_rows(
    destination: str | PathLike[str] | BinaryIO,
    columns: Sequence[str],
    rows: Iterable[Sequence[Any]],
) -> None:
    """Write one worksheet from column names and row values using openpyxl."""

    try:
        from openpyxl import Workbook
    except ImportError as error:
        raise EngineError(
            "Excel export requires openpyxl in the selected Python environment. "
            "Install openpyxl, then try the export again."
        ) from error
    try:
        workbook = Workbook(write_only=True)
        sheet = workbook.create_sheet("Data")
        sheet.append([str(column) for column in columns])
        for row in rows:
            sheet.append([excel_cell_value(value) for value in row])
        if isinstance(destination, (str, PathLike)):
            workbook.save(str(destination))
        else:
            workbook.save(destination)
    except EngineError:
        raise
    except Exception as error:
        raise EngineError(f"Excel export failed: {error}") from error


def excel_cell_value(value: Any) -> Any:
    """Convert one scalar portable value to an Excel worksheet cell value."""

    if value is None or type(value).__name__ in {"NAType", "NaTType"}:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, int):
        return int(value)
    if isinstance(value, Decimal):
        return float(value) if value.is_finite() else None
    if isinstance(value, datetime):
        if value.tzinfo is not None and value.utcoffset() is not None:
            value = value.astimezone(timezone.utc).replace(tzinfo=None)
        return value
    if isinstance(value, date):
        return value
    if isinstance(value, time):
        return value.replace(tzinfo=None)
    if isinstance(value, timedelta):
        return value.total_seconds() / 86_400.0
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    if isinstance(value, (dict, list, tuple, set)):
        return json.dumps(value, ensure_ascii=False, default=str)
    if isinstance(value, str):
        return value
    item = getattr(value, "item", None)
    if callable(item):
        try:
            converted = item()
        except (TypeError, ValueError):
            converted = value
        if converted is not value:
            return excel_cell_value(converted)
    return str(value)
