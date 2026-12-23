# pyright: strict

from __future__ import annotations

import json
import math
from typing import cast

MAX_STRICT_RESPONSE_PAYLOAD_BYTES = 16 * 1024 * 1024
MAX_RESPONSE_FRAME_BYTES = 17 * 1024 * 1024
RECORD_SEPARATOR = "\x1e"
RECORD_SEPARATOR_BYTES = b"\x1e"
MAX_STRICT_JSON_NESTING_DEPTH = 128
_LOG10_2_LOWER_NUMERATOR = 3_010_299_956_639_811
_LOG10_2_DENOMINATOR = 10_000_000_000_000_000


class ResponseEncodingError(ValueError):
    """A payload-free strict-JSON response encoding failure."""


class ResponseFrameTooLargeError(ValueError):
    """Raised before writing a response that exceeds the stdout frame cap."""


class _StrictJsonLimitExceeded(Exception):
    """Internal bounded-size sentinel."""


def strict_json_byte_length(value: object, maximum_bytes: int) -> int:
    """Return the compact strict-JSON UTF-8 size or ``maximum_bytes + 1``."""
    try:
        encoded = _encode_strict_json_bytes(value, maximum_bytes)
    except _StrictJsonLimitExceeded:
        return maximum_bytes + 1
    return len(encoded)


def encode_response_frame(payload: object, maximum_bytes: int | None = None) -> bytes:
    """Encode one compact strict-JSON record-separator frame without retaining oversized prefixes."""
    limit = MAX_RESPONSE_FRAME_BYTES if maximum_bytes is None else maximum_bytes
    try:
        encoded = _encode_strict_json_bytes(payload, limit - 1)
    except _StrictJsonLimitExceeded:
        raise ResponseFrameTooLargeError("Response frame exceeds its configured byte limit.") from None
    return encoded + RECORD_SEPARATOR_BYTES


def _int_min_decimal_bytes(value: int) -> int:
    sign_bytes = 1 if value < 0 else 0
    bit_length = value.bit_length()
    if bit_length <= 53:
        return sign_bytes + 1
    digits = ((bit_length - 1) * _LOG10_2_LOWER_NUMERATOR) // _LOG10_2_DENOMINATOR + 1
    return sign_bytes + digits


def _validate_strict_json_and_bound(value: object, maximum_bytes: int) -> None:
    """Verify exact strict-JSON types, nesting depth, acyclicity, and a lower-bound byte cap."""
    if maximum_bytes < 0:
        raise _StrictJsonLimitExceeded

    min_bytes = 0
    active_containers: set[int] = set()
    # Stack entries: (leaving_container, node, depth)
    stack: list[tuple[bool, object, int]] = [(False, value, 0)]

    while stack:
        leaving, current, depth = stack.pop()
        if leaving:
            active_containers.remove(id(current))
            continue

        if type(current) is str:
            min_bytes += len(current) + 2
            if min_bytes > maximum_bytes:
                raise _StrictJsonLimitExceeded
            continue
        if current is None:
            min_bytes += 4
            if min_bytes > maximum_bytes:
                raise _StrictJsonLimitExceeded
            continue
        if type(current) is bool:
            min_bytes += 4 if current else 5
            if min_bytes > maximum_bytes:
                raise _StrictJsonLimitExceeded
            continue
        if type(current) is int:
            min_bytes += _int_min_decimal_bytes(current)
            if min_bytes > maximum_bytes:
                raise _StrictJsonLimitExceeded
            continue
        if type(current) is float:
            if not math.isfinite(current):
                raise ResponseEncodingError("Response contains a non-finite JSON number.")
            min_bytes += 3
            if min_bytes > maximum_bytes:
                raise _StrictJsonLimitExceeded
            continue

        if type(current) is dict:
            mapping = cast(dict[object, object], current)
            next_depth = depth + 1
            if next_depth > MAX_STRICT_JSON_NESTING_DEPTH:
                raise ResponseEncodingError(
                    f"Response exceeds the {MAX_STRICT_JSON_NESTING_DEPTH}-level JSON nesting limit."
                )
            identity = id(mapping)
            if identity in active_containers:
                raise ResponseEncodingError("Response contains a cyclic JSON collection.")
            n_items = len(mapping)
            # "{}" + (n-1) commas + n colons; keys and values counted when popped.
            min_bytes += 2 + (2 * n_items - 1 if n_items else 0)
            if min_bytes > maximum_bytes:
                raise _StrictJsonLimitExceeded
            if n_items:
                active_containers.add(identity)
                stack.append((True, mapping, next_depth))
                # Push in reverse order so validation runs in insertion order and stops
                # before traversing past any node that crosses maximum_bytes.
                items = list(mapping.items())
                for key, nested in reversed(items):
                    if type(key) is not str:
                        raise ResponseEncodingError("Response contains a non-string JSON object key.")
                    stack.append((False, nested, next_depth))
                    stack.append((False, key, next_depth))
            continue

        if type(current) is list:
            seq = cast(list[object], current)
            next_depth = depth + 1
            if next_depth > MAX_STRICT_JSON_NESTING_DEPTH:
                raise ResponseEncodingError(
                    f"Response exceeds the {MAX_STRICT_JSON_NESTING_DEPTH}-level JSON nesting limit."
                )
            identity = id(seq)
            if identity in active_containers:
                raise ResponseEncodingError("Response contains a cyclic JSON collection.")
            n_items = len(seq)
            min_bytes += 2 + (n_items - 1 if n_items else 0)
            if min_bytes > maximum_bytes:
                raise _StrictJsonLimitExceeded
            if n_items:
                active_containers.add(identity)
                stack.append((True, seq, next_depth))
                for nested in reversed(seq):
                    stack.append((False, nested, next_depth))
            continue

        raise ResponseEncodingError("Response contains a value outside the strict JSON data model.")


def _encode_strict_json_bytes(value: object, maximum_bytes: int) -> bytes:
    try:
        _validate_strict_json_and_bound(value, maximum_bytes)
    except (_StrictJsonLimitExceeded, ResponseEncodingError):
        raise
    except (TypeError, ValueError, OverflowError, RecursionError, RuntimeError, UnicodeError) as error:
        raise ResponseEncodingError("Response could not be encoded as strict JSON.") from error

    try:
        serialized = json.dumps(value, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError, OverflowError, RecursionError, RuntimeError) as error:
        raise ResponseEncodingError("Response could not be encoded as strict JSON.") from error

    try:
        encoded = serialized.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ResponseEncodingError("Response contains text that is not valid UTF-8.") from error

    if len(encoded) > maximum_bytes:
        raise _StrictJsonLimitExceeded
    return encoded
