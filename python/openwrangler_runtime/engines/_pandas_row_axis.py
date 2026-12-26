from __future__ import annotations

from base64 import b64encode
from collections.abc import Iterable
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from functools import lru_cache
from typing import Any, cast
from zoneinfo import ZoneInfo

from ._pandas_values import (
    _pandas_arrow_temporal_array,
    _pandas_scalar_values,
    _pandas_temporal_output_values,
    _pandas_temporal_text,
)
from .base import (
    EngineError,
    RowAxis,
    normalize_cell,
)

_MAX_ROW_AXIS_TEXT_CHARACTERS = 1_024
_MAX_ROW_AXIS_VALUE_DEPTH = 64
_MAX_ROW_AXIS_VALUE_NODES = 1_024
_MAX_ROW_AXIS_DECIMAL_STORAGE_BYTES = 4 * 1_024
_MAX_ROW_AXIS_DECIMAL_DIGITS = 8 * 1_024
_ROW_AXIS_SEPARATOR = " · "
_JSON_CHARACTER_ESCAPES = {
    "\b": "\\b",
    "\t": "\\t",
    "\n": "\\n",
    "\f": "\\f",
    "\r": "\\r",
    '"': '\\"',
    "\\": "\\\\",
}


@lru_cache(maxsize=1)
def _pandas_row_axis_trusted_scalar_types() -> tuple[tuple[type[Any], ...], type[Any], type[Any]]:
    import numpy as np
    import pandas as pd

    cell_types = (
        date,
        datetime,
        timedelta,
        type(pd.NA),
        type(pd.NaT),
        pd.Timestamp,
        pd.Timedelta,
        np.bool_,
        np.int8,
        np.int16,
        np.int32,
        np.int64,
        np.uint8,
        np.uint16,
        np.uint32,
        np.uint64,
        np.float16,
        np.float32,
        np.float64,
        np.longdouble,
        np.datetime64,
        np.timedelta64,
    )
    return cell_types, np.str_, np.bytes_


@lru_cache(maxsize=1)
def _pandas_row_axis_trusted_timezone_types() -> tuple[type[Any], ...]:
    import pytz
    from dateutil.tz.tz import tzfile
    from dateutil.zoneinfo import tzfile as bundled_tzfile

    return (timezone, ZoneInfo, tzfile, bundled_tzfile, type(pytz.UTC))


def _pandas_row_axis_decimal_text(value: Decimal) -> str:
    return str(value)


def _pandas_row_axis_level_name(value: Any) -> str | None:
    if value is None:
        return None
    return _pandas_row_axis_value(value, "Pandas index level name")


def _pandas_row_axis_value(value: Any, purpose: str) -> str:
    return _PandasRowAxisFormatter(purpose).format(value)


class _PandasRowAxisFormatter:
    def __init__(self, purpose: str) -> None:
        self._purpose = purpose
        self._remaining_characters = _MAX_ROW_AXIS_TEXT_CHARACTERS
        self._remaining_nodes = _MAX_ROW_AXIS_VALUE_NODES
        self._chunks: list[str] = []
        self._active_compounds: set[int] = set()

    def format(self, value: Any) -> str:
        self._write_root_value(value)
        return "".join(self._chunks)

    def format_separated(self, values: tuple[Any, ...], separator: str) -> str:
        for index in range(len(values)):
            if index:
                self._add(separator)
            self._write_root_value(values[index])
        return "".join(self._chunks)

    def _write_root_value(self, value: Any) -> None:
        value_type = type(value)
        if value_type is dict or value_type is list or value_type is tuple:
            self._write_json_value(value, 1)
        else:
            self._charge_node(1)
            self._write_top_level_scalar(value)

    def _fail_text_bound(self) -> None:
        raise EngineError(f"{self._purpose} exceeds {_MAX_ROW_AXIS_TEXT_CHARACTERS} characters.")

    def _add(self, text: str) -> None:
        length = len(text)
        if length > self._remaining_characters:
            self._fail_text_bound()
        self._chunks.append(text)
        self._remaining_characters -= length

    def _charge_node(self, depth: int) -> None:
        if depth > _MAX_ROW_AXIS_VALUE_DEPTH:
            raise EngineError(f"{self._purpose} exceeds {_MAX_ROW_AXIS_VALUE_DEPTH} nested values.")
        if self._remaining_nodes == 0:
            raise EngineError(f"{self._purpose} exceeds {_MAX_ROW_AXIS_VALUE_NODES} compound values.")
        self._remaining_nodes -= 1

    def _write_top_level_scalar(self, value: Any) -> None:
        value_type = type(value)
        trusted_cell_types, trusted_string_type, trusted_bytes_type = _pandas_row_axis_trusted_scalar_types()
        if value_type is str or value_type is trusted_string_type:
            self._add(cast(str, value))
            return
        if value_type is bytes or value_type is trusted_bytes_type:
            self._write_bytes(cast(bytes, value), quoted=False)
            return
        if value_type is int:
            self._add(self._bounded_integer_text(value))
            return
        if value_type is Decimal:
            if Decimal.is_nan(value):
                self._add("null")
            else:
                self._add(self._bounded_decimal_text(value))
            return
        cell = self._supported_scalar_cell(value, trusted_cell_types)
        display = "null" if cell["isNull"] else cell["display"]
        if not isinstance(display, str):
            raise EngineError(f"{self._purpose} has an unsupported display value.")
        self._add(display)

    def _write_json_value(self, value: Any, depth: int) -> None:
        self._charge_node(depth)
        value_type = type(value)
        trusted_cell_types, trusted_string_type, trusted_bytes_type = _pandas_row_axis_trusted_scalar_types()
        if value_type is list or value_type is tuple:
            self._write_json_sequence(value, depth)
            return
        if value_type is dict:
            self._write_json_mapping(value, depth)
            return
        if value_type is str or value_type is trusted_string_type:
            self._write_json_string(cast(str, value))
            return
        if value_type is bytes or value_type is trusted_bytes_type:
            self._write_bytes(cast(bytes, value), quoted=True)
            return
        if value_type is int:
            self._add(self._bounded_integer_text(value))
            return
        if value_type is Decimal:
            if Decimal.is_nan(value):
                self._add("null")
            else:
                self._write_json_string(self._bounded_decimal_text(value, reserved_characters=2))
            return
        cell = self._supported_scalar_cell(value, trusted_cell_types)
        kind = cell["kind"]
        if kind == "null":
            self._add("null")
        elif kind == "boolean":
            self._add("true" if cell["raw"] else "false")
        elif kind in {"integer", "number"}:
            self._add(cell["display"])
        elif kind == "duration" and isinstance(cell["raw"], int | float):
            self._add(str(cell["raw"]))
        elif kind in {"decimal", "datetime", "date", "duration", "nan", "infinity"}:
            self._write_json_string(str(cell["display"] if kind != "duration" else cell["raw"]))
        else:
            raise EngineError(f"{self._purpose} has an unsupported compound value.")

    def _write_json_sequence(self, value: list[Any] | tuple[Any, ...], depth: int) -> None:
        identity = id(value)
        if identity in self._active_compounds:
            raise EngineError(f"{self._purpose} contains a cyclic compound value.")
        self._active_compounds.add(identity)
        try:
            self._add("[")
            for index in range(len(value)):
                if index:
                    self._add(",")
                self._write_json_value(value[index], depth + 1)
            self._add("]")
        finally:
            self._active_compounds.remove(identity)

    def _write_json_mapping(self, value: dict[Any, Any], depth: int) -> None:
        identity = id(value)
        if identity in self._active_compounds:
            raise EngineError(f"{self._purpose} contains a cyclic compound value.")
        self._active_compounds.add(identity)
        try:
            normalized_items: dict[str, Any] = {}
            for key, item in dict.items(value):
                self._charge_node(depth + 1)
                normalized_key = self._mapping_key(key)
                if normalized_key in normalized_items:
                    raise EngineError(f"{self._purpose} mapping keys must remain distinct when converted to text.")
                normalized_items[normalized_key] = item
            self._add("{")
            for index, (key, item) in enumerate(normalized_items.items()):
                if index:
                    self._add(",")
                self._write_json_string(key)
                self._add(":")
                self._write_json_value(item, depth + 1)
            self._add("}")
        finally:
            self._active_compounds.remove(identity)

    def _mapping_key(self, value: Any) -> str:
        value_type = type(value)
        trusted_cell_types, trusted_string_type, _trusted_bytes_type = _pandas_row_axis_trusted_scalar_types()
        if value_type is str or value_type is trusted_string_type:
            return cast(str, value)
        if value_type is int:
            return self._bounded_integer_text(value, reserved_characters=2)
        if value_type is Decimal:
            return self._bounded_decimal_text(value, reserved_characters=2)
        if value is None or value_type is bool or value_type is float:
            return str(value)
        if any(value_type is trusted_type for trusted_type in trusted_cell_types):
            self._validate_trusted_scalar_internals(value)
            return str(value)
        raise EngineError(f"{self._purpose} has an unsupported mapping key.")

    def _write_json_string(self, value: str) -> None:
        self._add('"')
        for character in value:
            escaped = _JSON_CHARACTER_ESCAPES.get(character)
            if escaped is not None:
                self._add(escaped)
            elif ord(character) < 0x20:
                self._add(f"\\u{ord(character):04x}")
            else:
                self._add(character)
        self._add('"')

    def _write_bytes(self, value: bytes, *, quoted: bool) -> None:
        encoded_length = ((len(value) + 2) // 3) * 4
        required_characters = encoded_length + (2 if quoted else 0)
        if required_characters > self._remaining_characters:
            self._fail_text_bound()
        if quoted:
            self._add('"')
        self._add(b64encode(value).decode("ascii"))
        if quoted:
            self._add('"')

    def _bounded_integer_text(self, value: int, *, reserved_characters: int = 0) -> str:
        available_digits = self._remaining_characters - reserved_characters - (1 if value < 0 else 0)
        if available_digits < 1:
            self._fail_text_bound()
        limit = 10**available_digits
        if value >= limit or value <= -limit:
            self._fail_text_bound()
        return str(value)

    def _bounded_decimal_text(self, value: Decimal, *, reserved_characters: int = 0) -> str:
        if Decimal.__sizeof__(value) > _MAX_ROW_AXIS_DECIMAL_STORAGE_BYTES:
            self._fail_text_bound()
        decimal_tuple = Decimal.as_tuple(value)
        if len(decimal_tuple.digits) > _MAX_ROW_AXIS_DECIMAL_DIGITS:
            self._fail_text_bound()
        length = self._decimal_text_length(decimal_tuple.sign, len(decimal_tuple.digits), decimal_tuple.exponent)
        if length > self._remaining_characters - reserved_characters:
            self._fail_text_bound()
        text = _pandas_row_axis_decimal_text(value)
        if len(text) != length:
            raise EngineError(f"{self._purpose} has an inconsistent decimal display value.")
        return text

    @staticmethod
    def _decimal_text_length(sign: int, digit_count: int, exponent: int | str) -> int:
        if exponent == "F":
            return sign + len("Infinity")
        if exponent in {"n", "N"}:
            return sign + len("NaN" if exponent == "n" else "sNaN") + digit_count
        if not isinstance(exponent, int):
            raise EngineError("Pandas row-axis decimal metadata is malformed.")
        left_digits = exponent + digit_count
        dot_place = left_digits if exponent <= 0 and left_digits > -6 else 1
        if dot_place <= 0:
            mantissa_length = 2 - dot_place + digit_count
        elif dot_place >= digit_count:
            mantissa_length = dot_place
        else:
            mantissa_length = digit_count + 1
        if left_digits == dot_place:
            exponent_length = 0
        else:
            exponent_value = abs(left_digits - dot_place)
            exponent_digits = 1
            while exponent_value >= 10:
                exponent_value //= 10
                exponent_digits += 1
            exponent_length = 2 + exponent_digits
        return sign + mantissa_length + exponent_length

    def _supported_scalar_cell(
        self,
        value: Any,
        trusted_cell_types: tuple[type[Any], ...],
    ) -> dict[str, Any]:
        value_type = type(value)
        if not (
            value is None
            or value_type is bool
            or value_type is float
            or any(value_type is trusted_type for trusted_type in trusted_cell_types)
        ):
            raise EngineError(f"{self._purpose} has an unsupported display value.")
        self._validate_trusted_scalar_internals(value)
        cell = normalize_cell(value)
        if cell["kind"] == "unknown":
            raise EngineError(f"{self._purpose} has an unsupported display value.")
        return cell

    def _validate_trusted_scalar_internals(self, value: Any) -> None:
        if not isinstance(value, datetime) or value.tzinfo is None:
            return
        timezone_value = value.tzinfo
        timezone_type = type(timezone_value)
        if any(timezone_type is trusted_type for trusted_type in _pandas_row_axis_trusted_timezone_types()):
            return

        timezone_namespace = type.__getattribute__(timezone_type, "__dict__")
        zone = timezone_namespace.get("zone")
        if type(zone) is str and 0 < len(zone) <= 255:
            import pytz

            if zone in pytz.all_timezones_set and type(pytz.timezone(zone)) is timezone_type:
                return
        raise EngineError(f"{self._purpose} has an unsupported display value.")


def _pandas_row_axis_values(index: Any) -> Iterable[Any]:
    import pandas as pd

    if isinstance(index.dtype, pd.SparseDtype) and index.dtype.subtype.kind == "m":
        values = _pandas_scalar_values(pd.Series(index.array, copy=False))
        yield from _pandas_temporal_output_values(values, None)
        return
    multi = isinstance(index, pd.MultiIndex)
    levels = (index.get_level_values(position) for position in range(index.nlevels)) if multi else (index,)
    arrays = [_pandas_arrow_temporal_array(level, categorical=True) for level in levels]
    if all(array is None for array in arrays):
        yield from index
        return

    def present_value(value: Any, array: Any, position: int) -> Any:
        if (value is pd.NaT or value is pd.NA or value is None) and array is not None:
            scalar = array[position]
            if scalar.is_valid:
                return _pandas_temporal_text(pd.NaT, scalar)
        return value

    for position, value in enumerate(index):
        if multi:
            yield tuple(
                present_value(component, array, position) for component, array in zip(value, arrays, strict=True)
            )
        else:
            yield present_value(value, arrays[0], position)


def _pandas_row_axis_label(value: Any, row_axis: RowAxis, *, one_level_multi_index: bool = False) -> str:
    if one_level_multi_index:
        if row_axis["kind"] != "index" or not isinstance(value, tuple) or len(value) != 1:
            raise EngineError("Pandas returned a malformed one-level MultiIndex row label.")
        label = _pandas_row_axis_value(value[0], "Pandas row-index label")
    elif row_axis["kind"] == "multiIndex":
        if not isinstance(value, tuple) or len(value) != len(row_axis["levelNames"]):
            raise EngineError("Pandas returned a malformed MultiIndex row label.")
        label = _PandasRowAxisFormatter("Pandas row-index label").format_separated(value, _ROW_AXIS_SEPARATOR)
    else:
        label = _pandas_row_axis_value(value, "Pandas row-index label")
    if len(label) > _MAX_ROW_AXIS_TEXT_CHARACTERS:
        raise EngineError(f"Pandas row-index label exceeds {_MAX_ROW_AXIS_TEXT_CHARACTERS} characters.")
    return label
