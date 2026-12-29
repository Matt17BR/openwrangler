from __future__ import annotations

import json
import sys
import traceback
from collections.abc import Mapping
from math import isfinite
from pathlib import Path
from typing import Any

from .custom_code_output import redact_diagnostic
from .datasets import DatasetError, resolve_dataset_options
from .limits import MAX_FIND_QUERY_CHARACTERS, MAX_VIEW_VALUE_TEXT_CHARACTERS
from .local_sources import (
    LocalSourceError,
    is_lakehouse_source,
    is_remote_source,
    is_sqlite_table_source,
    lakehouse_format,
    remote_source_options,
    sqlite_table_option,
)
from .lookup import LookupContractError, validate_lookup_file
from .operations import COLUMN_TYPES, FILTER_OPERATORS, OperationError, validate_step
from .response_framing import MAX_RESPONSE_FRAME_BYTES, RECORD_SEPARATOR, encode_response_frame

PROTOCOL_VERSION = 5
MAX_PAGE_LIMIT = 10_000
MAX_COLUMN_LIMIT = 256
MAX_REQUEST_FRAME_BYTES = 16 * 1024 * 1024
MAX_TRANSPORT_ID_BYTES = 256
MAX_DIAGNOSTIC_BYTES = 4 * 1024
MAX_DIAGNOSTIC_DETAIL_BYTES = 16 * 1024
REQUEST_PRIORITIES = {"interactive", "background"}
SOURCE_ALLOWED_FIELDS = {"kind", "label", "path", "uri", "variableName", "importOptions", "duckdbConnection"}
_UTF8_CHUNK_CHARACTERS = 16 * 1024
_ECMASCRIPT_TRIM_CHARACTERS = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003"
    "\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
REQUEST_FIELDS: dict[str, tuple[str, ...]] = {
    "initialize": (),
    "openSession": ("source", "pageSize", "columnOffset", "columnLimit"),
    "getPage": (
        "sessionId",
        "revision",
        "viewRequestId",
        "offset",
        "limit",
        "columnOffset",
        "columnLimit",
        "filterModel",
    ),
    "getSummary": ("sessionId", "revision", "viewRequestId", "filterModel"),
    "getDatasetStats": ("sessionId", "revision", "viewRequestId", "filterModel"),
    "getColumnValues": ("sessionId", "revision", "viewRequestId", "column", "filterModel", "limit"),
    "getColumnPairAnalysis": ("sessionId", "revision", "viewRequestId", "filterModel", "columnIds"),
    "scanDataHealth": ("sessionId", "revision", "viewRequestId", "filterModel"),
    "findCells": (
        "sessionId",
        "revision",
        "viewRequestId",
        "filterModel",
        "query",
        "matchCase",
        "wholeCell",
        "direction",
    ),
    "describeLookupFile": ("sessionId", "revision", "file"),
    "previewStep": ("sessionId", "revision", "step", "offset", "limit", "columnOffset", "columnLimit"),
    "inspectStep": ("sessionId", "revision", "stepId", "offset", "limit", "columnOffset", "columnLimit"),
    "applyDraft": ("sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"),
    "discardDraft": ("sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"),
    "undoStep": ("sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"),
    "redoStep": ("sessionId", "revision", "viewRequestId", "offset", "limit", "columnOffset", "columnLimit"),
    "exportData": ("sessionId", "revision", "path", "options"),
    "generateRunnableScript": ("sessionId", "revision"),
    "closeSession": ("sessionId", "revision"),
    "cancelRequest": ("targetRequestId",),
}
REQUEST_ALLOWED_FIELDS: dict[str, set[str]] = {
    "initialize": {"kind"},
    "openSession": {
        "kind",
        "source",
        "requestedSessionId",
        "cloneFrom",
        "backend",
        "mode",
        "pageSize",
        "columnOffset",
        "columnLimit",
    },
    "getPage": {
        "kind",
        "sessionId",
        "revision",
        "viewRequestId",
        "offset",
        "limit",
        "columnOffset",
        "columnLimit",
        "filterModel",
    },
    "getSummary": {"kind", "sessionId", "revision", "viewRequestId", "filterModel", "columnIds"},
    "getDatasetStats": {"kind", "sessionId", "revision", "viewRequestId", "filterModel"},
    "getColumnValues": {
        "kind",
        "sessionId",
        "revision",
        "viewRequestId",
        "column",
        "filterModel",
        "search",
        "limit",
    },
    "getColumnPairAnalysis": {
        "kind",
        "sessionId",
        "revision",
        "viewRequestId",
        "filterModel",
        "columnIds",
    },
    "scanDataHealth": {
        "kind",
        "sessionId",
        "revision",
        "viewRequestId",
        "filterModel",
        "columnIds",
    },
    "findCells": {
        "kind",
        "sessionId",
        "revision",
        "viewRequestId",
        "filterModel",
        "query",
        "matchCase",
        "wholeCell",
        "direction",
        "columnIds",
        "from",
        "includeFrom",
        "includePosition",
    },
    "describeLookupFile": {"kind", "sessionId", "revision", "file"},
    "previewStep": {
        "kind",
        "sessionId",
        "revision",
        "step",
        "replaceStepId",
        "offset",
        "limit",
        "columnOffset",
        "columnLimit",
    },
    "inspectStep": {
        "kind",
        "sessionId",
        "revision",
        "stepId",
        "offset",
        "limit",
        "columnOffset",
        "columnLimit",
    },
    "applyDraft": {"kind", "sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"},
    "discardDraft": {"kind", "sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"},
    "undoStep": {"kind", "sessionId", "revision", "offset", "limit", "columnOffset", "columnLimit"},
    "redoStep": {"kind", "sessionId", "revision", "viewRequestId", "offset", "limit", "columnOffset", "columnLimit"},
    "exportData": {
        "kind",
        "sessionId",
        "revision",
        "path",
        "options",
        "targetIdentity",
    },
    "generateRunnableScript": {"kind", "sessionId", "revision"},
    "closeSession": {"kind", "sessionId", "revision"},
    "cancelRequest": {"kind", "targetRequestId"},
}


class ProtocolError(ValueError):
    """Raised when a transport envelope or request violates the runtime protocol."""


class RequestFrameError(ProtocolError):
    """Raised when a request cannot be decoded inside the shared frame bounds."""


def decode_request_payload(
    value: Any,
    *,
    record_terminated: bool,
    maximum_bytes: int = MAX_REQUEST_FRAME_BYTES,
) -> Any | None:
    """Decode one bounded UTF-8 JSON payload before protocol validation."""
    content_limit = maximum_bytes if record_terminated else maximum_bytes - 1
    if isinstance(value, str):
        text = value
        encoded_length = _bounded_utf8_length(text, content_limit)
        if not record_terminated:
            encoded_length += 1
    elif isinstance(value, (bytes, bytearray)):
        encoded = bytes(value)
        encoded_length = len(encoded)
        if not record_terminated:
            encoded_length += 1
        if encoded_length > maximum_bytes:
            raise RequestFrameError(f"request frame exceeds the {maximum_bytes}-byte limit including RS")
        try:
            text = encoded.decode("utf-8")
        except UnicodeDecodeError as error:
            raise RequestFrameError("request frame is not valid UTF-8") from error
    else:
        raise RequestFrameError("request frame must be UTF-8 text or bytes")
    if encoded_length > maximum_bytes:
        raise RequestFrameError(f"request frame exceeds the {maximum_bytes}-byte limit including RS")
    if record_terminated:
        if not text.endswith(RECORD_SEPARATOR):
            raise RequestFrameError("request frame ended before its RS terminator")
        text = text[:-1]
    if not text.strip():
        return None
    try:
        return json.loads(text)
    except (ValueError, RecursionError) as error:
        raise RequestFrameError("request frame is not valid JSON") from error


def request_id_for_payload(value: Any) -> str | None:
    if not isinstance(value, Mapping):
        return None
    return bounded_transport_id(value.get("requestId"))


def view_request_id_for_payload(value: Any) -> str | None:
    if not isinstance(value, Mapping):
        return None
    request = value.get("request")
    if not isinstance(request, Mapping):
        return None
    return bounded_transport_id(request.get("viewRequestId"))


def _validate_find_request(request: Mapping[str, Any]) -> None:
    query = request["query"]
    if not isinstance(query, str) or not query or len(query) > MAX_FIND_QUERY_CHARACTERS:
        raise ProtocolError(f"query must contain 1 to {MAX_FIND_QUERY_CHARACTERS:,} Unicode code points.")
    try:
        query.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ProtocolError("query must be valid Unicode text.") from error
    for field in ("matchCase", "wholeCell", "includeFrom", "includePosition"):
        if field in request and not isinstance(request[field], bool):
            raise ProtocolError(f"{field} must be a boolean.")
    if not isinstance(request["direction"], str) or request["direction"] not in {"next", "previous"}:
        raise ProtocolError("direction must be next or previous.")
    if "from" in request:
        start = _mapping(request["from"], "from")
        if (
            set(start) != {"row", "columnId"}
            or not _is_non_negative_integer(start["row"])
            or not isinstance(start["columnId"], str)
            or not start["columnId"]
        ):
            raise ProtocolError("from must contain exactly a non-negative row and a non-empty columnId.")


def bounded_transport_id(value: Any) -> str | None:
    if not isinstance(value, str) or not value or len(value) > MAX_TRANSPORT_ID_BYTES:
        return None
    try:
        return value if len(value.encode("utf-8")) <= MAX_TRANSPORT_ID_BYTES else None
    except UnicodeEncodeError:
        return None


def validate_transport_ids(request_id: str, request: Mapping[str, Any]) -> None:
    if bounded_transport_id(request_id) is None:
        raise ProtocolError(f"requestId must not exceed {MAX_TRANSPORT_ID_BYTES} UTF-8 bytes.")
    for field in ("sessionId", "requestedSessionId", "viewRequestId"):
        if field in request and bounded_transport_id(request[field]) is None:
            raise ProtocolError(f"{field} must not exceed {MAX_TRANSPORT_ID_BYTES} UTF-8 bytes.")


def decode_request(value: Any) -> dict[str, Any]:
    request = _mapping(value, "request")
    kind = request.get("kind")
    if not isinstance(kind, str) or kind not in REQUEST_FIELDS:
        raise ProtocolError(f"Unsupported request kind: {kind!r}")
    missing = [field for field in REQUEST_FIELDS[kind] if field not in request]
    if missing:
        raise ProtocolError(f"{kind} request is missing required fields: {', '.join(missing)}")
    unexpected = set(request) - REQUEST_ALLOWED_FIELDS[kind]
    if unexpected:
        raise ProtocolError(f"{kind} request contains unknown fields: {', '.join(sorted(unexpected))}")

    if "sessionId" in request and not isinstance(request["sessionId"], str):
        raise ProtocolError("sessionId must be a string.")
    if "revision" in request and not _is_non_negative_integer(request["revision"]):
        raise ProtocolError("revision must be a non-negative integer.")
    if "viewRequestId" in request and (not isinstance(request["viewRequestId"], str) or not request["viewRequestId"]):
        raise ProtocolError("viewRequestId must be a non-empty string.")
    if "stepId" in request and (not isinstance(request["stepId"], str) or not request["stepId"]):
        raise ProtocolError("stepId must be a non-empty string.")
    if kind == "cancelRequest":
        request = dict(request)
        request["targetRequestId"] = _validate_target_request_id(request["targetRequestId"])
    for field in ("pageSize", "limit"):
        if field in request and (not _is_non_negative_integer(request[field]) or request[field] < 1):
            raise ProtocolError(f"{field} must be a positive integer.")
        if field in request and request[field] > MAX_PAGE_LIMIT:
            if kind == "inspectStep":
                raise ProtocolError(f"inspectStep limit must not exceed {MAX_PAGE_LIMIT}.")
            raise ProtocolError(f"{field} must not exceed {MAX_PAGE_LIMIT}.")
    if "columnOffset" in request and not _is_non_negative_integer(request["columnOffset"]):
        raise ProtocolError("columnOffset must be a non-negative integer.")
    if "columnLimit" in request and (
        not _is_non_negative_integer(request["columnLimit"])
        or request["columnLimit"] < 1
        or request["columnLimit"] > MAX_COLUMN_LIMIT
    ):
        raise ProtocolError(f"columnLimit must be an integer between 1 and {MAX_COLUMN_LIMIT}.")
    if "offset" in request and not _is_non_negative_integer(request["offset"]):
        raise ProtocolError("offset must be a non-negative integer.")
    if "filterModel" in request:
        _validate_filter_model(request["filterModel"])
    if kind == "getColumnValues":
        if not isinstance(request["column"], str) or not request["column"]:
            raise ProtocolError("column must be a non-empty string.")
        if "search" in request and not isinstance(request["search"], str):
            raise ProtocolError("search must be a string.")
    if kind == "findCells":
        _validate_find_request(request)
    if kind == "describeLookupFile":
        try:
            validate_lookup_file(request["file"], "file")
        except LookupContractError as error:
            raise ProtocolError(str(error)) from error
    if kind in {"getSummary", "findCells", "scanDataHealth"} and "columnIds" in request:
        column_ids = request["columnIds"]
        if (
            not isinstance(column_ids, list)
            or not column_ids
            or any(not isinstance(column_id, str) or not column_id for column_id in column_ids)
            or len(set(column_ids)) != len(column_ids)
        ):
            raise ProtocolError("columnIds must be a non-empty array of unique non-empty strings.")
    if kind == "getColumnPairAnalysis":
        column_ids = request["columnIds"]
        if (
            not isinstance(column_ids, list)
            or len(column_ids) != 2
            or any(not isinstance(column_id, str) or not column_id for column_id in column_ids)
            or len(set(column_ids)) != 2
        ):
            raise ProtocolError("columnIds must contain exactly two unique non-empty strings.")
    if kind == "openSession":
        source = _mapping(request["source"], "source")
        unexpected_source_fields = set(source) - SOURCE_ALLOWED_FIELDS
        if unexpected_source_fields:
            raise ProtocolError(f"source contains unknown fields: {', '.join(sorted(unexpected_source_fields))}")
        if not isinstance(source.get("kind"), str) or source["kind"] not in {
            "file",
            "notebookVariable",
            "notebookOutput",
        }:
            raise ProtocolError("source.kind is not supported.")
        if not isinstance(source.get("label"), str) or not source["label"]:
            raise ProtocolError("source.label must be a non-empty string.")
        for field in ("path", "uri", "variableName"):
            if field in source and not isinstance(source[field], str):
                raise ProtocolError(f"source.{field} must be a string.")
        decoded_source = dict(source)
        if "importOptions" in source:
            decoded_source["importOptions"] = _validate_import_options(source["importOptions"], source)
        request = dict(request)
        request["source"] = decoded_source
        backend = request.get("backend")
        if "duckdbConnection" in source:
            if source["kind"] not in {"notebookVariable", "notebookOutput"} or backend != "duckdb":
                raise ProtocolError("source.duckdbConnection requires a live DuckDB notebook source.")
            decoded_source["duckdbConnection"] = validate_duckdb_connection_source(source["duckdbConnection"])
        if "duckdbSchema" in decoded_source.get("importOptions", {}) and backend != "duckdb":
            raise ProtocolError("DuckDB database tables require the duckdb backend.")
        if is_remote_source(decoded_source):
            if request.get("mode") == "editing":
                raise ProtocolError("Remote sources are read-only and require viewing mode.")
            if backend is not None and backend not in {"polars", "duckdb"}:
                raise ProtocolError("Remote sources require the Polars or DuckDB backend.")
        if is_sqlite_table_source(decoded_source):
            if request.get("mode") == "editing":
                raise ProtocolError("SQLite table sessions are read-only and require viewing mode.")
            if backend is not None and backend not in {"pandas", "duckdb"}:
                raise ProtocolError("SQLite tables require the Pandas or DuckDB backend.")
        if is_lakehouse_source(decoded_source) and backend is not None and backend not in {"polars", "duckdb"}:
            raise ProtocolError("Local Delta Lake and Iceberg sources require the Polars or DuckDB backend.")
        if "backend" in request and (not isinstance(backend, str) or backend not in {"pandas", "polars", "duckdb"}):
            raise ProtocolError("backend must be pandas, polars, or duckdb.")
        if "mode" in request and (
            not isinstance(request["mode"], str) or request["mode"] not in {"viewing", "editing"}
        ):
            raise ProtocolError("mode must be viewing or editing.")
        requested_session_id = request.get("requestedSessionId")
        if requested_session_id is not None and (not isinstance(requested_session_id, str) or not requested_session_id):
            raise ProtocolError("requestedSessionId must be a non-empty string.")
        clone_from = request.get("cloneFrom")
        if "cloneFrom" in request:
            clone = _mapping(clone_from, "cloneFrom")
            if set(clone) != {"sessionId", "revision"}:
                raise ProtocolError("cloneFrom must contain exactly sessionId and revision.")
            if not isinstance(clone.get("sessionId"), str) or not clone["sessionId"]:
                raise ProtocolError("cloneFrom.sessionId must be a non-empty string.")
            revision = clone.get("revision")
            if not isinstance(revision, int) or isinstance(revision, bool) or revision < 0:
                raise ProtocolError("cloneFrom.revision must be a non-negative integer.")
            if requested_session_id is None:
                raise ProtocolError("cloneFrom requires requestedSessionId.")
            request["cloneFrom"] = dict(clone)
    if kind == "previewStep":
        step = _mapping(request["step"], "step")
        try:
            request = dict(request)
            request["step"] = validate_step(step)
        except OperationError as error:
            raise ProtocolError(str(error)) from error
        if "replaceStepId" in request and (
            not isinstance(request["replaceStepId"], str) or not request["replaceStepId"]
        ):
            raise ProtocolError("replaceStepId must be a non-empty string.")
    if kind == "exportData":
        if not isinstance(request["path"], str) or not request["path"]:
            raise ProtocolError("path must be a non-empty string.")
        export_options = _validate_export_options(request["options"])
        target_identity = _mapping(request.get("targetIdentity"), "targetIdentity")
        unexpected_identity = set(target_identity) - {"device", "inode"}
        if unexpected_identity or set(target_identity) != {"device", "inode"}:
            raise ProtocolError("targetIdentity must contain exactly device and inode.")
        request = dict(request)
        request["options"] = export_options
        request["targetIdentity"] = {
            "device": _filesystem_identity_component(target_identity["device"], "targetIdentity.device"),
            "inode": _filesystem_identity_component(target_identity["inode"], "targetIdentity.inode"),
        }
        if request["targetIdentity"] == {"device": "0", "inode": "0"}:
            raise ProtocolError("targetIdentity must be usable.")
    return dict(request)


def _filesystem_identity_component(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 39:
        raise ProtocolError(f"{label} must be a canonical unsigned 128-bit decimal string.")
    if value != "0" and (value[0] == "0" or not value.isascii() or not value.isdecimal()):
        raise ProtocolError(f"{label} must be a canonical unsigned 128-bit decimal string.")
    if value == "0":
        return value
    if int(value, 10) > (1 << 128) - 1:
        raise ProtocolError(f"{label} must be a canonical unsigned 128-bit decimal string.")
    return value


def _validate_filter_model(value: Any) -> None:
    model = _mapping(value, "filterModel")
    if not isinstance(model.get("filters"), list) or not isinstance(model.get("sort"), list):
        raise ProtocolError("filterModel must contain filters and sort arrays.")
    _validate_view_filter_model(model)
    sort_columns: set[str] = set()
    for index, value in enumerate(model["sort"]):
        rule = _mapping(value, f"filterModel.sort[{index}]")
        if set(rule) != {"column", "direction", "nulls"}:
            raise ProtocolError(f"filterModel.sort[{index}] must contain exactly column, direction and nulls.")
        column = rule.get("column")
        if not isinstance(column, str) or not column:
            raise ProtocolError(f"filterModel.sort[{index}].column must be a non-empty string.")
        if not isinstance(rule["direction"], str) or rule["direction"] not in {"asc", "desc"}:
            raise ProtocolError(f"filterModel.sort[{index}].direction must be asc or desc.")
        if not isinstance(rule["nulls"], str) or rule["nulls"] not in {"first", "last"}:
            raise ProtocolError(f"filterModel.sort[{index}].nulls must be first or last.")
        if column in sort_columns:
            raise ProtocolError("filterModel.sort contains duplicate columns.")
        sort_columns.add(column)


def decode_envelope(value: Any) -> tuple[str, str, dict[str, Any], dict[str, Any] | None]:
    envelope = _mapping(value, "envelope")
    unexpected = set(envelope) - {"protocolVersion", "requestId", "priority", "request", "confirmedView"}
    if unexpected:
        raise ProtocolError(f"Envelope contains unknown fields: {', '.join(sorted(unexpected))}")
    if envelope.get("protocolVersion") != PROTOCOL_VERSION:
        raise ProtocolError(
            f"Unsupported protocol version {envelope.get('protocolVersion')!r}; expected {PROTOCOL_VERSION}."
        )
    request_id = envelope.get("requestId")
    if not isinstance(request_id, str) or not request_id:
        raise ProtocolError("requestId must be a non-empty string.")
    priority = envelope.get("priority")
    if not isinstance(priority, str) or priority not in REQUEST_PRIORITIES:
        raise ProtocolError("priority must be interactive or background.")
    request = decode_request(envelope.get("request"))
    validate_transport_ids(request_id, request)
    confirmed_view = None
    if "confirmedView" in envelope:
        if request["kind"] not in {"getPage", "previewStep", "applyDraft", "discardDraft", "undoStep", "redoStep"}:
            raise ProtocolError("confirmedView is supported only for page and edit requests.")
        confirmed_view = dict(_mapping(envelope["confirmedView"], "confirmedView"))
        if set(confirmed_view) != {"filterModel", "viewChangeEpoch"}:
            raise ProtocolError("confirmedView must contain exactly filterModel and viewChangeEpoch.")
        _validate_filter_model(confirmed_view["filterModel"])
        epoch = confirmed_view["viewChangeEpoch"]
        if not _is_non_negative_integer(epoch) or epoch > 9007199254740991:
            raise ProtocolError("confirmedView.viewChangeEpoch must be a non-negative safe integer.")
    return request_id, str(priority), request, confirmed_view


def response_envelope(request_id: str, response: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": request_id,
        "response": dict(response),
    }


def encode_response_envelope(
    request_id: str,
    response: Mapping[str, Any],
    maximum_bytes: int = MAX_RESPONSE_FRAME_BYTES,
) -> bytes:
    return encode_response_frame(response_envelope(request_id, response), maximum_bytes)


def error_response(
    message: str,
    *,
    code: str = "runtime_error",
    detail: str | None = None,
    recoverable: bool = True,
    session_id: str | None = None,
) -> dict[str, Any]:
    response: dict[str, Any] = {
        "kind": "error",
        "code": code,
        "message": message,
        "recoverable": recoverable,
    }
    if detail:
        response["detail"] = detail
    if session_id:
        response["sessionId"] = session_id
    return response


def request_error_types() -> tuple[type[BaseException], ...]:
    """Recognize loaded native panics without importing an optional engine."""
    polars_exceptions = sys.modules.get("polars.exceptions")
    panic_error = getattr(polars_exceptions, "PanicException", None)
    native_error = getattr(sys.modules.get("polars._plr"), "PanicException", None)
    if panic_error is native_error and isinstance(panic_error, type) and issubclass(panic_error, BaseException):
        return (Exception, panic_error)
    return (Exception,)


def response_for_error(
    error: BaseException,
    *,
    maximum_message_bytes: int = MAX_DIAGNOSTIC_BYTES,
    maximum_detail_bytes: int = MAX_DIAGNOSTIC_DETAIL_BYTES,
) -> dict[str, Any]:
    # Imported lazily because session.py consumes protocol constants while it
    # defines these operation-specific error types.
    from .engines import AmbiguousViewColumnError, EngineError
    from .session import (
        RedoUnavailableError,
        ResponsePayloadError,
        SessionCleanupError,
        UnknownSessionError,
    )

    message_formatted = True
    try:
        message = bounded_diagnostic(str(error), maximum_message_bytes)
    except request_error_types():
        message_formatted = False
        message = bounded_diagnostic("The runtime error message could not be formatted.", maximum_message_bytes)
    if isinstance(error, ProtocolError):
        return error_response(message, code="invalid_request", recoverable=False)
    if isinstance(error, UnknownSessionError):
        return error_response(message, code="unknown_session", session_id=error.session_id)
    if isinstance(error, RedoUnavailableError):
        return error_response(message, code="redo_unavailable", session_id=error.session_id)
    if isinstance(error, SessionCleanupError):
        return error_response(
            message,
            code="session_cleanup_failed",
            recoverable=False,
            session_id=error.session_id,
        )
    if isinstance(error, ResponsePayloadError):
        return error_response(message, code=error.code)
    if isinstance(error, AmbiguousViewColumnError):
        return error_response(message, code="ambiguous_view_column")
    if isinstance(error, EngineError):
        return error_response(message, code="engine_error")
    return error_response(
        message,
        detail=bounded_diagnostic(traceback.format_exc(), maximum_detail_bytes) if message_formatted else None,
    )


def bounded_diagnostic(value: str, maximum_bytes: int) -> str:
    suffix = b"...[truncated]"
    value = redact_diagnostic(value)
    candidate = value[:maximum_bytes]
    encoded = candidate.encode("utf-8", errors="replace")
    if len(value) <= maximum_bytes and len(encoded) <= maximum_bytes:
        return encoded.decode("utf-8")
    if maximum_bytes <= len(suffix):
        return suffix[:maximum_bytes].decode("ascii")
    prefix = encoded[: maximum_bytes - len(suffix)].decode("utf-8", errors="ignore")
    return f"{prefix}{suffix.decode('ascii')}"


def _bounded_utf8_length(value: str, maximum_bytes: int) -> int:
    if len(value) > maximum_bytes:
        return maximum_bytes + 1
    total = 0
    for offset in range(0, len(value), _UTF8_CHUNK_CHARACTERS):
        try:
            total += len(value[offset : offset + _UTF8_CHUNK_CHARACTERS].encode("utf-8"))
        except UnicodeEncodeError as error:
            raise RequestFrameError("request frame is not valid UTF-8") from error
        if total > maximum_bytes:
            return maximum_bytes + 1
    return total


def _mapping(value: Any, label: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        raise ProtocolError(f"{label} must be a JSON object.")
    return value


def _validate_target_request_id(value: Any) -> str:
    message = f"targetRequestId must be a non-empty string of at most {MAX_TRANSPORT_ID_BYTES} UTF-8 bytes."
    if not isinstance(value, str) or not value or len(value) > MAX_TRANSPORT_ID_BYTES:
        raise ProtocolError(message)
    try:
        encoded = value.encode("utf-8")
    except UnicodeEncodeError:
        raise ProtocolError(message) from None
    if len(encoded) > MAX_TRANSPORT_ID_BYTES:
        raise ProtocolError(message)
    return value


def _validate_view_filter_model(model: Mapping[str, Any]) -> None:
    if set(model) - {"filters", "sort", "logic"}:
        raise ProtocolError("filterModel contains unknown fields.")
    if "logic" in model and (not isinstance(model["logic"], str) or model["logic"] not in {"and", "or"}):
        raise ProtocolError("filterModel.logic must be either 'and' or 'or'.")
    for filter_index, filter_value in enumerate(model["filters"]):
        label = f"filterModel.filters[{filter_index}]"
        column_filter = _mapping(filter_value, label)
        fields = set(column_filter)
        if not {"column", "type", "predicates"} <= fields or fields - {
            "column",
            "type",
            "predicates",
            "logic",
            "valueFilter",
        }:
            raise ProtocolError(f"{label} has invalid fields.")
        if not isinstance(column_filter["column"], str) or not column_filter["column"]:
            raise ProtocolError(f"{label}.column must be a non-empty string.")
        if not isinstance(column_filter["type"], str) or column_filter["type"] not in COLUMN_TYPES:
            raise ProtocolError(f"{label}.type is unsupported.")
        if "logic" in column_filter and (
            not isinstance(column_filter["logic"], str) or column_filter["logic"] not in {"and", "or"}
        ):
            raise ProtocolError(f"{label}.logic must be either 'and' or 'or'.")
        predicates = column_filter["predicates"]
        if not isinstance(predicates, list):
            raise ProtocolError(f"{label}.predicates must be an array.")
        for predicate_index, predicate_value in enumerate(predicates):
            predicate_label = f"{label}.predicates[{predicate_index}]"
            predicate = _mapping(predicate_value, predicate_label)
            fields = set(predicate)
            if not {"kind", "operator"} <= fields or fields - {"kind", "operator", "value", "secondValue"}:
                raise ProtocolError(f"{predicate_label} has invalid fields.")
            if predicate["kind"] != "predicate":
                raise ProtocolError(f"{predicate_label}.kind must be predicate.")
            operator = predicate["operator"]
            if not isinstance(operator, str) or operator not in FILTER_OPERATORS:
                raise ProtocolError(f"{predicate_label}.operator is unsupported.")
            if operator not in {"isNull", "isNotNull", "isNaN", "isNotNaN"} and "value" not in predicate:
                raise ProtocolError(f"{predicate_label}.value is required.")
            if operator == "between" and "secondValue" not in predicate:
                raise ProtocolError(f"{predicate_label}.secondValue is required.")
            for key in ("value", "secondValue"):
                if key in predicate:
                    _validate_view_value(predicate[key], f"{predicate_label}.{key}")
        if "valueFilter" not in column_filter:
            continue
        value_filter = _mapping(column_filter["valueFilter"], f"{label}.valueFilter")
        fields = set(value_filter)
        if not {"kind", "selectedValues", "includeNulls", "includeNaN"} <= fields or fields - {
            "kind",
            "selectedValues",
            "includeNulls",
            "includeNaN",
            "search",
        }:
            raise ProtocolError(f"{label}.valueFilter has invalid fields.")
        if value_filter["kind"] != "values":
            raise ProtocolError(f"{label}.valueFilter.kind must be values.")
        selected_values = value_filter["selectedValues"]
        if not isinstance(selected_values, list):
            raise ProtocolError(f"{label}.valueFilter.selectedValues must be an array.")
        if not isinstance(value_filter["includeNulls"], bool) or not isinstance(value_filter["includeNaN"], bool):
            raise ProtocolError(f"{label}.valueFilter missing-value switches must be booleans.")
        if "search" in value_filter and not isinstance(value_filter["search"], str):
            raise ProtocolError(f"{label}.valueFilter.search must be a string.")
        for value_index, selected_value in enumerate(selected_values):
            _validate_view_value(selected_value, f"{label}.valueFilter.selectedValues[{value_index}]")


def _validate_view_value(value: Any, label: str, depth: int = 0) -> None:
    if depth > 64:
        raise ProtocolError(f"{label} exceeds the JSON depth limit of 64.")
    value_type = type(value)
    if value is None or value_type is bool:
        return
    if value_type is str:
        if depth == 0 and len(value) > MAX_VIEW_VALUE_TEXT_CHARACTERS:
            raise ProtocolError(f"{label} must not exceed {MAX_VIEW_VALUE_TEXT_CHARACTERS:,} Unicode code points.")
        try:
            _bounded_utf8_length(value, 4 * len(value))
        except RequestFrameError:
            raise ProtocolError(f"{label} must contain valid UTF-8 text.") from None
        return
    if value_type is int or value_type is float:
        try:
            finite = isfinite(value)
        except OverflowError:
            finite = False
        if not finite:
            raise ProtocolError(f"{label} must contain only finite transport numbers.")
        return
    if value_type is list:
        for child in value:
            _validate_view_value(child, label, depth + 1)
        return
    if value_type is dict:
        for key, child in value.items():
            if type(key) is not str:
                raise ProtocolError(f"{label} must contain only string object keys.")
            try:
                _bounded_utf8_length(key, 4 * len(key))
            except RequestFrameError:
                raise ProtocolError(f"{label} must contain valid UTF-8 object keys.") from None
            _validate_view_value(child, label, depth + 1)
        return
    raise ProtocolError(f"{label} must contain only JSON values.")


def _is_non_negative_integer(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def validate_duckdb_connection_source(value: Any) -> dict[str, Any]:
    connection = _mapping(value, "source.duckdbConnection")
    if connection.get("kind") == "default":
        valid = set(connection) == {"kind"}
    else:
        valid = (
            set(connection) == {"kind", "name"}
            and connection.get("kind") == "variable"
            and isinstance(connection.get("name"), str)
            and 1 <= len(connection["name"]) <= 128
        )
    if not valid:
        raise ProtocolError("source.duckdbConnection must select the default connection or one named variable.")
    return dict(connection)


def _validate_import_options(value: Any, source: Mapping[str, Any]) -> dict[str, Any]:
    options = _mapping(value, "source.importOptions")
    allowed = {
        "delimiter",
        "encoding",
        "quoteChar",
        "hasHeader",
        "lineEnding",
        "skipRows",
        "decimalSeparator",
        "naValues",
        "commentPrefix",
        "rowLimit",
        "sheetName",
        "sheetIndex",
        "duckdbSchema",
        "duckdbTable",
        "duckdbJoinSchema",
        "duckdbJoinTable",
        "glob",
        "hivePartitioning",
        "streaming",
        "memoryLimitMb",
        "remoteFormat",
        "remoteTimeoutMs",
        "lakehouse",
        "sqliteTable",
    }
    unexpected = set(options) - allowed
    if unexpected:
        raise ProtocolError(f"source.importOptions contains unknown fields: {', '.join(sorted(unexpected))}")

    remote_fields = {"remoteFormat", "remoteTimeoutMs"} & options.keys()
    if remote_fields:
        if set(options) - remote_fields:
            raise ProtocolError("source.importOptions must not mix remote options with other import options.")
        if source.get("kind") != "file" or not isinstance(source.get("path"), str) or not source["path"]:
            raise ProtocolError("Remote import options require a file source with a URL path.")
        if "uri" in source:
            raise ProtocolError("Remote sources must be identified by their URL path without a local URI.")
        try:
            remote_source_options({**source, "importOptions": dict(options)})
        except LocalSourceError as error:
            raise ProtocolError(str(error)) from error
        if "remoteTimeoutMs" in options:
            options = dict(options)
            options["remoteTimeoutMs"] = int(options["remoteTimeoutMs"])
        return dict(options)

    if "lakehouse" in options:
        if source.get("kind") != "file" or not isinstance(source.get("path"), str) or not source["path"]:
            raise ProtocolError("Lakehouse import options require a file source with a directory path.")
        if "://" in source["path"]:
            raise ProtocolError("Lakehouse import options require a local directory path, not a URL.")
        try:
            lakehouse_format(options)
        except LocalSourceError as error:
            raise ProtocolError(str(error)) from error
        return dict(options)

    if "sqliteTable" in options:
        if source.get("kind") != "file" or not isinstance(source.get("path"), str) or not source["path"]:
            raise ProtocolError("SQLite table selection requires a file source with a database path.")
        if "://" in source["path"]:
            raise ProtocolError("SQLite table selection requires a local database path, not a URL.")
        if Path(source["path"]).suffix.lower() not in {".sqlite", ".db"}:
            raise ProtocolError("SQLite table selection requires a .sqlite or .db database path.")
        if set(options) != {"sqliteTable"}:
            raise ProtocolError("SQLite table selection accepts only sqliteTable.")
        try:
            sqlite_table_option(options)
        except LocalSourceError as error:
            raise ProtocolError(str(error)) from error
        return dict(options)

    dataset_fields = {"glob", "hivePartitioning", "streaming", "memoryLimitMb"} & options.keys()
    if dataset_fields:
        if set(options) - dataset_fields:
            raise ProtocolError("source.importOptions must not mix dataset options with other import options.")
        if "glob" not in options:
            raise ProtocolError("source.importOptions dataset options require glob.")
        try:
            resolve_dataset_options(options)
        except DatasetError as error:
            raise ProtocolError(str(error)) from error
        if source.get("kind") != "file" or not isinstance(source.get("path"), str) or not source["path"]:
            raise ProtocolError("Dataset import options require a file source with a non-empty directory path.")
        normalized = dict(options)
        if "memoryLimitMb" in normalized:
            normalized["memoryLimitMb"] = int(normalized["memoryLimitMb"])
        return normalized

    if {"duckdbSchema", "duckdbTable", "duckdbJoinSchema", "duckdbJoinTable"} & options.keys():
        has_join_schema = "duckdbJoinSchema" in options
        has_join_table = "duckdbJoinTable" in options
        expected = (
            {"duckdbSchema", "duckdbTable", "duckdbJoinSchema", "duckdbJoinTable"}
            if has_join_schema or has_join_table
            else {"duckdbSchema", "duckdbTable"}
        )
        if (
            set(options) != expected
            or has_join_schema != has_join_table
            or any(
                not isinstance(name, str)
                or not 1 <= len(name) <= 1024
                or any(character == "\0" or 0xD800 <= ord(character) <= 0xDFFF for character in name)
                for name in options.values()
            )
        ):
            raise ProtocolError(
                "DuckDB import options require duckdbSchema and duckdbTable, with optional "
                "duckdbJoinSchema and duckdbJoinTable together, each 1 to 1024 Unicode scalar values without NUL."
            )
        if source.get("kind") != "file" or not isinstance(source.get("path"), str) or not source["path"]:
            raise ProtocolError("DuckDB database tables require a file source with a non-empty path.")
        return dict(options)

    for field in ("delimiter", "quoteChar", "commentPrefix"):
        if field in options and (
            not isinstance(options[field], str) or len(options[field]) != 1 or 0xD800 <= ord(options[field]) <= 0xDFFF
        ):
            raise ProtocolError(f"source.importOptions.{field} must contain exactly one Unicode code point.")
    if "encoding" in options and not _is_non_empty_trimmed_string(options["encoding"]):
        raise ProtocolError("source.importOptions.encoding must be a non-empty string.")
    if "hasHeader" in options and not isinstance(options["hasHeader"], bool):
        raise ProtocolError("source.importOptions.hasHeader must be a boolean.")
    if "lineEnding" in options and (
        not isinstance(options["lineEnding"], str) or options["lineEnding"] not in {"lf", "cr"}
    ):
        raise ProtocolError("source.importOptions.lineEnding must be lf or cr.")
    if "skipRows" in options and (
        not _is_safe_non_negative_integer(options["skipRows"]) or int(options["skipRows"]) > 1_000_000
    ):
        raise ProtocolError("source.importOptions.skipRows must be an integer between 0 and 1,000,000.")
    if "decimalSeparator" in options and (
        not isinstance(options["decimalSeparator"], str) or options["decimalSeparator"] not in {".", ","}
    ):
        raise ProtocolError("source.importOptions.decimalSeparator must be '.' or ','.")
    if "naValues" in options:
        na_values = options["naValues"]
        if (
            not isinstance(na_values, list)
            or len(na_values) > 32
            or any(not isinstance(item, str) or len(item) > 64 for item in na_values)
        ):
            raise ProtocolError("source.importOptions.naValues must be a list of up to 32 strings (<=64 chars each).")
    if "rowLimit" in options and (
        not _is_safe_non_negative_integer(options["rowLimit"])
        or int(options["rowLimit"]) < 1
        or int(options["rowLimit"]) > 10_000_000
    ):
        raise ProtocolError("source.importOptions.rowLimit must be an integer between 1 and 10,000,000.")
    if "sheetName" in options and (not isinstance(options["sheetName"], str) or not options["sheetName"]):
        raise ProtocolError("source.importOptions.sheetName must be a non-empty string.")
    if "sheetIndex" in options and not _is_safe_non_negative_integer(options["sheetIndex"]):
        raise ProtocolError("source.importOptions.sheetIndex must be a non-negative safe integer.")
    if "sheetName" in options and "sheetIndex" in options:
        raise ProtocolError("source.importOptions must contain only one of sheetName or sheetIndex.")
    excel_fields = {"sheetName", "sheetIndex"} & options.keys()
    delimited_fields = {
        "delimiter",
        "encoding",
        "quoteChar",
        "hasHeader",
        "lineEnding",
        "skipRows",
        "decimalSeparator",
        "naValues",
        "commentPrefix",
        "rowLimit",
    } & options.keys()
    if excel_fields and delimited_fields:
        raise ProtocolError("source.importOptions must not mix Excel selectors with delimited-file options.")
    if not options:
        return {}
    if source.get("kind") != "file":
        raise ProtocolError("source.importOptions may contain values only for file sources.")
    extension = _source_extension(source)
    if extension in {"xlsx", "xls"} and delimited_fields:
        raise ProtocolError("source.importOptions contains delimited-file values for an Excel source.")
    if extension in {"csv", "tsv"} and excel_fields:
        raise ProtocolError("source.importOptions contains Excel values for a delimited-file source.")
    if extension not in {"xlsx", "xls", "csv", "tsv"}:
        raise ProtocolError("source.importOptions is not supported for this file format.")
    normalized = dict(options)
    if "sheetIndex" in normalized:
        normalized["sheetIndex"] = int(normalized["sheetIndex"])
    if "skipRows" in normalized:
        normalized["skipRows"] = int(normalized["skipRows"])
    if "rowLimit" in normalized:
        normalized["rowLimit"] = int(normalized["rowLimit"])
    if "naValues" in normalized:
        normalized["naValues"] = list(normalized["naValues"])
    return normalized


def _validate_export_options(value: Any) -> dict[str, Any]:
    options = _mapping(value, "options")
    format_name = options.get("format")
    if format_name == "csv":
        required = {"format", "delimiter", "quoteChar", "encoding", "header"}
        allowed = required | {"rowAxisPolicy"}
    elif format_name == "parquet":
        required = {"format"}
        allowed = required | {"rowAxisPolicy", "compression"}
    elif format_name in {"jsonl", "xlsx", "feather"}:
        required = {"format"}
        allowed = required | {"rowAxisPolicy"}
    else:
        raise ProtocolError("options.format must be csv, parquet, jsonl, xlsx, or feather.")
    missing = required - options.keys()
    if missing:
        raise ProtocolError(f"options is missing required fields: {', '.join(sorted(missing))}")
    unexpected = set(options) - allowed
    if unexpected:
        raise ProtocolError(
            f"options contains fields that are invalid for {format_name}: {', '.join(sorted(unexpected))}"
        )
    if format_name == "csv":
        for field in ("delimiter", "quoteChar"):
            field_value = options[field]
            if (
                not isinstance(field_value, str)
                or len(field_value) != 1
                or field_value in {"\0", "\r", "\n"}
                or 0xD800 <= ord(field_value) <= 0xDFFF
            ):
                raise ProtocolError(
                    f"options.{field} must contain exactly one non-NUL, non-line-break Unicode code point."
                )
        if options["delimiter"] == options["quoteChar"]:
            raise ProtocolError("options.delimiter and options.quoteChar must differ.")
        if not _is_non_empty_trimmed_string(options["encoding"]) or len(options["encoding"]) > 64:
            raise ProtocolError("options.encoding must be a non-empty string of at most 64 Unicode code points.")
        if not isinstance(options["header"], bool):
            raise ProtocolError("options.header must be a boolean.")
    if format_name == "parquet" and "compression" in options:
        compression = options["compression"]
        if not isinstance(compression, str) or compression not in {"snappy", "zstd", "gzip"}:
            raise ProtocolError("options.compression must be snappy, zstd, or gzip.")
    if "rowAxisPolicy" in options:
        row_axis_policy = options["rowAxisPolicy"]
        if not isinstance(row_axis_policy, str) or row_axis_policy not in {"preserve", "omit"}:
            raise ProtocolError("options.rowAxisPolicy must be preserve or omit.")
    return dict(options)


def _is_non_empty_trimmed_string(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip(_ECMASCRIPT_TRIM_CHARACTERS))


def _is_safe_non_negative_integer(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return 0 <= value <= 9_007_199_254_740_991
    if isinstance(value, float):
        return value.is_integer() and 0 <= value <= 9_007_199_254_740_991
    return False


def _source_extension(source: Mapping[str, Any]) -> str:
    path = source.get("path")
    uri = source.get("uri")
    label = source.get("label")
    if isinstance(path, str) and path:
        location = path
        is_uri = False
    elif isinstance(uri, str) and uri:
        location = uri
        is_uri = True
    elif isinstance(label, str) and label:
        location = label
        is_uri = False
    else:
        return ""
    pathname = (location.split("?", 1)[0].split("#", 1)[0] if is_uri else location).replace("\\", "/")
    filename = pathname.rsplit("/", 1)[-1]
    lowered_name = filename.lower()
    if lowered_name.endswith((".gz", ".zst")):
        filename = filename.rsplit(".", 1)[0]
    separator = filename.rfind(".")
    return filename[separator + 1 :].lower() if separator > 0 else ""
