from __future__ import annotations

from copy import deepcopy
from typing import Any

import pytest

from openwrangler_runtime import SessionManager, __version__
from openwrangler_runtime.limits import MAX_FIND_QUERY_CHARACTERS, MAX_VIEW_VALUE_TEXT_CHARACTERS
from openwrangler_runtime.protocol import (
    MAX_PAGE_LIMIT,
    PROTOCOL_VERSION,
    ProtocolError,
    decode_envelope,
    decode_request_payload,
    response_for_error,
)


def test_initialize_advertises_the_canonical_runtime_version() -> None:
    initialized = SessionManager().initialize()
    assert initialized["runtimeVersion"] == __version__
    assert initialized["protocolVersion"] == 5


def test_protocol_v5_decodes_correlated_request() -> None:
    request_id, priority, request, confirmed_view = decode_envelope(
        {
            "protocolVersion": 5,
            "requestId": "request-1",
            "priority": "interactive",
            "request": {"kind": "initialize"},
        }
    )

    assert request_id == "request-1"
    assert priority == "interactive"
    assert request == {"kind": "initialize"}
    assert confirmed_view is None


@pytest.mark.parametrize(
    "target_request_id",
    [[], {}, 7, "", "a" * 257, ("\u00e9" * 128) + "a", "\ud800"],
    ids=["array", "object", "number", "empty", "257-ascii-bytes", "257-multibyte-bytes", "lone-surrogate"],
)
def test_cancel_request_rejects_malformed_target_request_ids(target_request_id: object) -> None:
    with pytest.raises(
        ProtocolError,
        match="targetRequestId must be a non-empty string of at most 256 UTF-8 bytes",
    ):
        decode_envelope(
            {
                "protocolVersion": 5,
                "requestId": "cancel-malformed",
                "priority": "interactive",
                "request": {"kind": "cancelRequest", "targetRequestId": target_request_id},
            }
        )


@pytest.mark.parametrize("target_request_id", ["a" * 256, "\u00e9" * 128], ids=["ascii", "multibyte"])
def test_cancel_request_accepts_exactly_256_utf8_bytes(target_request_id: str) -> None:
    decoded = decode_envelope(
        {
            "protocolVersion": 5,
            "requestId": "cancel-boundary",
            "priority": "interactive",
            "request": {"kind": "cancelRequest", "targetRequestId": target_request_id},
        }
    )

    assert decoded[2]["targetRequestId"] == target_request_id


def test_open_session_accepts_only_a_non_empty_requested_session_identity() -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": "open-1",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": {"kind": "file", "label": "sample.csv", "path": "/tmp/sample.csv"},
            "requestedSessionId": "candidate-session",
            "pageSize": 200,
            "columnOffset": 0,
            "columnLimit": 64,
        },
    }

    assert decode_envelope(envelope)[2]["requestedSessionId"] == "candidate-session"
    envelope["request"]["requestedSessionId"] = ""
    with pytest.raises(ProtocolError, match="requestedSessionId must be a non-empty string"):
        decode_envelope(envelope)


def test_open_session_clone_source_is_exact_and_requires_a_host_session_identity() -> None:
    request = {
        "kind": "openSession",
        "source": {"kind": "file", "label": "sample.csv", "path": "/tmp/sample.csv"},
        "requestedSessionId": "candidate-session",
        "cloneFrom": {"sessionId": "confirmed-session", "revision": 7},
        "pageSize": 200,
        "columnOffset": 0,
        "columnLimit": 64,
    }
    envelope = {
        "protocolVersion": 5,
        "requestId": "open-clone",
        "priority": "interactive",
        "request": request,
    }

    assert decode_envelope(envelope)[2]["cloneFrom"] == {"sessionId": "confirmed-session", "revision": 7}
    del request["requestedSessionId"]
    with pytest.raises(ProtocolError, match="cloneFrom requires requestedSessionId"):
        decode_envelope(envelope)
    request["requestedSessionId"] = "candidate-session"
    request["cloneFrom"] = {"sessionId": "confirmed-session", "revision": 7, "legacy": True}
    with pytest.raises(ProtocolError, match="exactly sessionId and revision"):
        decode_envelope(envelope)


def test_open_session_accepts_supported_backends_and_scopes_pyspark_to_live_notebooks() -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": "open-duckdb",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": {"kind": "file", "label": "sample.parquet", "path": "/tmp/sample.parquet"},
            "backend": "duckdb",
            "pageSize": 200,
            "columnOffset": 0,
            "columnLimit": 64,
        },
    }

    assert decode_envelope(envelope)[2]["backend"] == "duckdb"
    envelope["request"]["backend"] = "pyspark"
    with pytest.raises(ProtocolError, match="only live notebookVariable sources"):
        decode_envelope(envelope)

    envelope["request"]["source"] = {
        "kind": "notebookVariable",
        "label": "spark_frame",
        "variableName": "spark_frame",
    }
    assert decode_envelope(envelope)[2]["backend"] == "pyspark"
    envelope["request"]["mode"] = "editing"
    with pytest.raises(ProtocolError, match="only viewing mode"):
        decode_envelope(envelope)
    envelope["request"]["mode"] = "viewing"
    assert decode_envelope(envelope)[2]["mode"] == "viewing"

    envelope["request"]["backend"] = "sqlite"
    with pytest.raises(ProtocolError, match="pandas, polars, duckdb, or pyspark"):
        decode_envelope(envelope)

    envelope["request"]["backend"] = "r"
    with pytest.raises(ProtocolError, match="pandas, polars, duckdb, or pyspark"):
        decode_envelope(envelope)
    for backend in ["pandas", "polars", "duckdb", "pyspark", "r"]:
        envelope["request"]["backend"] = backend
        for library in ["base", "dplyr", "data.table", "collapse"]:
            envelope["request"]["rLibrary"] = library
            with pytest.raises(ProtocolError, match="rLibrary"):
                decode_envelope(envelope)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("priority", []),
        ("priority", {}),
        ("source.kind", []),
        ("source.kind", {}),
        ("backend", []),
        ("backend", {}),
        ("backend", None),
        ("mode", []),
        ("mode", {}),
        ("mode", None),
        ("pyspark-mode", []),
        ("pyspark-mode", {}),
        ("pyspark-mode", None),
        ("cloneFrom", None),
        ("cloneFrom-with-id", None),
    ],
)
def test_request_session_options_reject_containers_and_explicit_null(field: str, value: object) -> None:
    source: dict[str, Any] = {"kind": "file", "label": "sample.csv", "path": "/tmp/sample.csv"}
    request: dict[str, Any] = {
        "kind": "openSession",
        "source": source,
        "pageSize": 20,
        "columnOffset": 0,
        "columnLimit": 2,
    }
    envelope: dict[str, Any] = {
        "protocolVersion": 5,
        "requestId": "invalid-session-option",
        "priority": "interactive",
        "request": request,
    }
    if field == "priority":
        envelope["priority"] = value
    elif field == "source.kind":
        source["kind"] = value
    elif field == "pyspark-mode":
        request.update(backend="pyspark", mode=value)
        request["source"] = {"kind": "notebookVariable", "label": "frame", "variableName": "frame"}
    elif field == "cloneFrom-with-id":
        request.update(cloneFrom=value, requestedSessionId="candidate-session")
    else:
        request[field] = value
    with pytest.raises(ProtocolError):
        decode_envelope(envelope)


@pytest.mark.parametrize("backend", [None, "pandas", "polars", "duckdb", "pyspark"])
@pytest.mark.parametrize("mode", [None, "viewing", "editing"])
def test_request_session_options_preserve_omission_and_supported_values(backend: str | None, mode: str | None) -> None:
    request: dict[str, Any] = {
        "kind": "openSession",
        "source": {"kind": "notebookVariable", "label": "frame", "variableName": "frame"},
        "pageSize": 20,
        "columnOffset": 0,
        "columnLimit": 2,
    }
    if backend is not None:
        request["backend"] = backend
    if mode is not None:
        request["mode"] = mode
    envelope = {"protocolVersion": 5, "requestId": "valid-options", "priority": "background", "request": request}
    if backend == "pyspark" and mode == "editing":
        with pytest.raises(ProtocolError, match="only viewing mode"):
            decode_envelope(envelope)
    else:
        assert decode_envelope(envelope) == ("valid-options", "background", request, None)


def _open_session_envelope_with_import_options(
    import_options: object,
    file_name: str = "sample.csv",
    *,
    source_location: dict[str, str] | None = None,
) -> dict[str, object]:
    source: dict[str, object] = {
        "kind": "file",
        "label": file_name,
        "importOptions": import_options,
    }
    if source_location is None:
        source["path"] = f"/tmp/{file_name}"
    else:
        source.update(source_location)
    return {
        "protocolVersion": 5,
        "requestId": "open-import-options",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": source,
            "pageSize": 200,
            "columnOffset": 0,
            "columnLimit": 64,
        },
    }


@pytest.mark.parametrize(
    ("import_options", "file_name"),
    [
        ({}, "sample.csv"),
        ({"lineEnding": "cr"}, "sample.csv"),
        ({"lineEnding": "lf"}, "sample.tsv"),
        ({"delimiter": "💠", "encoding": " utf-8 ", "quoteChar": "“", "hasHeader": True}, "sample.csv"),
        ({"sheetName": " résumé "}, "sample.xlsx"),
        ({"sheetName": " "}, "sample.xlsx"),
        ({"sheetName": " \n "}, "sample.xlsx"),
        ({"sheetName": "\ufeff"}, "sample.xlsx"),
        ({"sheetIndex": 0}, "sample.xls"),
    ],
)
def test_open_session_accepts_strict_import_options(import_options: object, file_name: str) -> None:
    envelope = _open_session_envelope_with_import_options(import_options, file_name)

    assert decode_envelope(envelope)[2]["source"]["importOptions"] == import_options


def test_open_session_accepts_exact_duckdb_table_names_on_any_file_suffix() -> None:
    options = {"duckdbSchema": 'quoted " schema', "duckdbTable": "💠" * 1024}
    envelope = _open_session_envelope_with_import_options(options, "database")
    request = envelope["request"]
    assert isinstance(request, dict)
    request.update(backend="duckdb", mode="editing")
    assert decode_envelope(envelope)[2]["source"]["importOptions"] == options
    request["source"]["importOptions"] = {"duckdbSchema": " ", "duckdbTable": " "}
    assert decode_envelope(envelope)[2]["source"]["importOptions"] == {"duckdbSchema": " ", "duckdbTable": " "}


@pytest.mark.parametrize(
    "change",
    [
        {"importOptions": {"duckdbSchema": "main"}},
        {"importOptions": {"duckdbTable": "orders"}},
        *[
            {"importOptions": {"duckdbSchema": "main", "duckdbTable": name}}
            for name in ("", "x" * 1025, "\0", "\ud800", None, 1)
        ],
        {"importOptions": {"duckdbSchema": "main", "duckdbTable": "orders", "delimiter": ","}},
        {"importOptions": {"duckdbSchema": "main", "duckdbTable": "orders", "sheetName": "orders"}},
        {"path": ""},
        {"kind": "notebookVariable"},
    ],
)
def test_open_session_rejects_malformed_duckdb_table_sources(change: dict[str, Any]) -> None:
    envelope = _open_session_envelope_with_import_options({"duckdbSchema": "main", "duckdbTable": "orders"}, "database")
    request = envelope["request"]
    assert isinstance(request, dict)
    request["backend"] = "duckdb"
    request["source"].update(change)
    with pytest.raises(ProtocolError):
        decode_envelope(envelope)


@pytest.mark.parametrize("backend", [None, "pandas", "polars", "pyspark"])
def test_open_session_requires_explicit_duckdb_backend_for_database_table(backend: str | None) -> None:
    envelope = _open_session_envelope_with_import_options({"duckdbSchema": "main", "duckdbTable": "orders"}, "database")
    request = envelope["request"]
    assert isinstance(request, dict)
    if backend is not None:
        request["backend"] = backend
    with pytest.raises(ProtocolError):
        decode_envelope(envelope)


def test_open_session_normalizes_integral_json_sheet_indices() -> None:
    envelope = _open_session_envelope_with_import_options({"sheetIndex": 1.0}, "sample.xlsx")

    decoded = decode_envelope(envelope)[2]["source"]["importOptions"]["sheetIndex"]

    assert decoded == 1
    assert isinstance(decoded, int)


@pytest.mark.parametrize("source_kind", ["notebookVariable", "notebookOutput"])
@pytest.mark.parametrize("selection", [{"kind": "default"}, {"kind": "variable", "name": "connection"}])
def test_duckdb_connection_selection_is_exact_and_copied(source_kind: str, selection: dict[str, str]) -> None:
    request = {
        "kind": "openSession",
        "backend": "duckdb",
        "pageSize": 20,
        "columnOffset": 0,
        "columnLimit": 2,
        "source": {"kind": source_kind, "label": "frame", "variableName": "frame", "duckdbConnection": selection},
    }
    decoded = decode_envelope(
        {"protocolVersion": 5, "requestId": "owner", "priority": "interactive", "request": request}
    )[2]
    assert decoded["source"]["duckdbConnection"] == selection
    assert decoded["source"]["duckdbConnection"] is not selection


@pytest.mark.parametrize(
    "selection",
    [
        None,
        {},
        {"kind": "default", "name": "con"},
        {"kind": "variable"},
        {"kind": "unknown"},
        {"kind": "variable", "name": ""},
        {"kind": "variable", "name": True},
        {"kind": "variable", "name": "x" * 129},
        {"kind": "variable", "name": "con", "extra": True},
    ],
)
def test_duckdb_connection_selection_rejects_malformed_descriptors(selection: Any) -> None:
    request = {
        "kind": "openSession",
        "backend": "duckdb",
        "pageSize": 20,
        "columnOffset": 0,
        "columnLimit": 2,
        "source": {
            "kind": "notebookVariable",
            "label": "frame",
            "variableName": "frame",
            "duckdbConnection": selection,
        },
    }
    with pytest.raises(ProtocolError, match="duckdbConnection"):
        decode_envelope({"protocolVersion": 5, "requestId": "owner", "priority": "interactive", "request": request})


@pytest.mark.parametrize(
    ("source_kind", "backend"), [("file", "duckdb"), ("notebookVariable", "pandas"), ("notebookVariable", None)]
)
def test_duckdb_connection_selection_cannot_be_applied_to_another_source(source_kind: str, backend: str | None) -> None:
    request = {
        "kind": "openSession",
        "pageSize": 20,
        "columnOffset": 0,
        "columnLimit": 2,
        "source": {"kind": source_kind, "label": "frame", "duckdbConnection": {"kind": "default"}},
    }
    if backend is not None:
        request["backend"] = backend
    with pytest.raises(ProtocolError, match="live DuckDB notebook source"):
        decode_envelope({"protocolVersion": 5, "requestId": "owner", "priority": "interactive", "request": request})


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("unexpected", True, "source contains unknown fields: unexpected"),
        ("path", 17, "source.path must be a string"),
        ("uri", 17, "source.uri must be a string"),
        ("variableName", 17, "source.variableName must be a string"),
    ],
)
def test_open_session_source_matches_the_exact_schema(field: str, value: object, message: str) -> None:
    envelope = _open_session_envelope_with_import_options({"delimiter": ","})
    request = envelope["request"]
    assert isinstance(request, dict)
    source = request["source"]
    assert isinstance(source, dict)
    source[field] = value

    with pytest.raises(ProtocolError, match=message):
        decode_envelope(envelope)


@pytest.mark.parametrize(
    ("file_name", "source_location", "import_options"),
    [
        (
            "fallback.parquet",
            {"path": "/tmp/data#1.csv", "uri": "file:///tmp/fallback.xlsx?download=1"},
            {"delimiter": ";"},
        ),
        (
            "fallback.csv",
            {"path": "/tmp/data?1.xlsx", "uri": "file:///tmp/fallback.csv?download=1"},
            {"sheetIndex": 0},
        ),
        ("data#1.csv", {}, {"encoding": "utf-8"}),
        ("data?1.xlsx", {}, {"sheetName": "Sheet1"}),
        (
            "fallback.xlsx",
            {"uri": "file:///tmp/data.csv?download=1#section"},
            {"quoteChar": '"'},
        ),
        (
            "fallback.csv",
            {"path": "", "uri": "file:///tmp/data.XLSX#section?download=1"},
            {"sheetName": "Sheet1"},
        ),
    ],
)
def test_open_session_resolves_import_format_without_stripping_raw_path_or_label_markers(
    file_name: str, source_location: dict[str, str], import_options: dict[str, object]
) -> None:
    envelope = _open_session_envelope_with_import_options(
        import_options,
        file_name,
        source_location=source_location,
    )

    assert decode_envelope(envelope)[2]["source"]["importOptions"] == import_options


@pytest.mark.parametrize(
    ("file_name", "source_location", "import_options"),
    [
        (
            "fallback.csv",
            {"path": "/tmp/data.csv?download=1", "uri": "file:///tmp/fallback.csv"},
            {"delimiter": ","},
        ),
        (
            "fallback.csv",
            {"uri": "file:///tmp/download?name=data.csv"},
            {"delimiter": ","},
        ),
        (
            "fallback.xlsx",
            {"path": "/tmp/data.parquet", "uri": "file:///tmp/data.xlsx"},
            {"sheetIndex": 0},
        ),
        (".csv", {}, {"delimiter": ","}),
    ],
)
def test_open_session_import_format_uses_path_then_uri_then_label(
    file_name: str, source_location: dict[str, str], import_options: dict[str, object]
) -> None:
    envelope = _open_session_envelope_with_import_options(
        import_options,
        file_name,
        source_location=source_location,
    )

    with pytest.raises(ProtocolError, match="not supported for this file format"):
        decode_envelope(envelope)


@pytest.mark.parametrize("kind", ["notebookVariable", "notebookOutput"])
def test_open_session_allows_empty_import_options_only_on_non_file_sources(kind: str) -> None:
    envelope = _open_session_envelope_with_import_options({})
    request = envelope["request"]
    assert isinstance(request, dict)
    request["source"] = {
        "kind": kind,
        "label": "frame.csv",
        "variableName": "frame",
        "importOptions": {},
    }
    assert decode_envelope(envelope)[2]["source"]["importOptions"] == {}

    source = request["source"]
    assert isinstance(source, dict)
    for options in ({"delimiter": ","}, {"lineEnding": "cr"}):
        source["importOptions"] = options
        with pytest.raises(ProtocolError, match="only for file sources"):
            decode_envelope(envelope)


@pytest.mark.parametrize(
    ("import_options", "message"),
    [
        (None, "source.importOptions must be a JSON object"),
        ([], "source.importOptions must be a JSON object"),
        ({"delimiter": ",", "extra": True}, "contains unknown fields: extra"),
        ({"sheet": 0}, "contains unknown fields: sheet"),
        ({"delimiter": 1}, "delimiter must contain exactly one Unicode code point"),
        ({"delimiter": ""}, "delimiter must contain exactly one Unicode code point"),
        ({"delimiter": "||"}, "delimiter must contain exactly one Unicode code point"),
        ({"delimiter": "\ud800"}, "delimiter must contain exactly one Unicode code point"),
        ({"delimiter": "\udfff"}, "delimiter must contain exactly one Unicode code point"),
        ({"quoteChar": 1}, "quoteChar must contain exactly one Unicode code point"),
        ({"quoteChar": ""}, "quoteChar must contain exactly one Unicode code point"),
        ({"quoteChar": '""'}, "quoteChar must contain exactly one Unicode code point"),
        ({"quoteChar": "\ud800"}, "quoteChar must contain exactly one Unicode code point"),
        ({"quoteChar": "\udfff"}, "quoteChar must contain exactly one Unicode code point"),
        ({"encoding": 1}, "encoding must be a non-empty string"),
        ({"encoding": " \t "}, "encoding must be a non-empty string"),
        ({"encoding": "\ufeff"}, "encoding must be a non-empty string"),
        ({"hasHeader": "yes"}, "hasHeader must be a boolean"),
        *[
            ({"lineEnding": value}, "lineEnding must be lf or cr")
            for value in [None, True, 1, {}, [], "", "CR", "crlf", "\r", "lf "]
        ],
        ({"sheetName": 1}, "sheetName must be a non-empty string"),
        ({"sheetName": ""}, "sheetName must be a non-empty string"),
        ({"sheetIndex": -1}, "sheetIndex must be a non-negative safe integer"),
        ({"sheetIndex": 1.5}, "sheetIndex must be a non-negative safe integer"),
        ({"sheetIndex": True}, "sheetIndex must be a non-negative safe integer"),
        (
            {"sheetIndex": 9_007_199_254_740_992},
            "sheetIndex must be a non-negative safe integer",
        ),
        (
            {"sheetName": "Sheet1", "sheetIndex": 0},
            "must contain only one of sheetName or sheetIndex",
        ),
        (
            {"sheetName": "Sheet1", "delimiter": ","},
            "must not mix Excel selectors with delimited-file options",
        ),
        (
            {"sheetIndex": 0, "encoding": "utf-8"},
            "must not mix Excel selectors with delimited-file options",
        ),
        (
            {"sheetName": "Sheet1", "quoteChar": '"'},
            "must not mix Excel selectors with delimited-file options",
        ),
        (
            {"sheetIndex": 0, "lineEnding": "cr"},
            "must not mix Excel selectors with delimited-file options",
        ),
        (
            {"sheetIndex": 0, "hasHeader": True},
            "must not mix Excel selectors with delimited-file options",
        ),
    ],
)
def test_open_session_rejects_malformed_import_options(import_options: object, message: str) -> None:
    with pytest.raises(ProtocolError, match=message):
        decode_envelope(_open_session_envelope_with_import_options(import_options))


@pytest.mark.parametrize(
    ("file_name", "import_options", "message"),
    [
        ("sample.csv", {"sheetName": "Sheet1"}, "Excel values for a delimited-file source"),
        ("sample.xlsx", {"delimiter": ","}, "delimited-file values for an Excel source"),
        ("sample.parquet", {"encoding": "utf-8"}, "not supported for this file format"),
        ("sample.xlsx", {"lineEnding": "cr"}, "delimited-file values for an Excel source"),
        ("sample.xls", {"lineEnding": "lf"}, "delimited-file values for an Excel source"),
        *[
            (f"sample.{extension}", {"lineEnding": "cr"}, "not supported for this file format")
            for extension in ["parquet", "json", "jsonl", "ndjson"]
        ],
    ],
)
def test_open_session_rejects_import_values_for_the_wrong_file_format(
    file_name: str, import_options: object, message: str
) -> None:
    with pytest.raises(ProtocolError, match=message):
        decode_envelope(_open_session_envelope_with_import_options(import_options, file_name))


@pytest.mark.parametrize("kind", ["getPage", "getSummary", "getDatasetStats", "getColumnValues", "findCells"])
def test_view_queries_require_non_empty_view_request_ids(kind: str) -> None:
    request: dict[str, object] = {
        "kind": kind,
        "sessionId": "session-1",
        "revision": 0,
        "viewRequestId": "view-17",
        "filterModel": {"logic": "and", "filters": [], "sort": []},
    }
    if kind == "getPage":
        request.update(offset=0, limit=200, columnOffset=0, columnLimit=64)
    elif kind == "getColumnValues":
        request.update(column="city", limit=100)
    elif kind == "findCells":
        request.update(query="Rome", matchCase=False, wholeCell=False, direction="next")

    envelope = {
        "protocolVersion": 5,
        "requestId": "transport-1",
        "priority": "background" if kind != "getPage" else "interactive",
        "request": request,
    }
    assert decode_envelope(envelope)[2]["viewRequestId"] == "view-17"

    request.pop("viewRequestId")
    with pytest.raises(ProtocolError, match="viewRequestId"):
        decode_envelope(envelope)

    request["viewRequestId"] = ""
    with pytest.raises(ProtocolError, match="non-empty"):
        decode_envelope(envelope)


@pytest.mark.parametrize("kind", ["getPage", "getSummary", "getDatasetStats", "getColumnValues", "findCells"])
def test_view_queries_reject_duplicate_sort_columns(kind: str) -> None:
    request: dict[str, object] = {
        "kind": kind,
        "sessionId": "session-1",
        "revision": 0,
        "viewRequestId": "view-17",
        "filterModel": {
            "filters": [],
            "sort": [
                {"column": "city", "direction": "asc", "nulls": "last"},
                {"column": "city", "direction": "desc", "nulls": "first"},
            ],
        },
    }
    if kind == "getPage":
        request.update(offset=0, limit=200, columnOffset=0, columnLimit=64)
    elif kind == "getColumnValues":
        request.update(column="city", limit=100)
    elif kind == "findCells":
        request.update(query="Rome", matchCase=False, wholeCell=False, direction="next")

    with pytest.raises(ProtocolError, match=r"filterModel\.sort contains duplicate columns"):
        decode_envelope(
            {
                "protocolVersion": 5,
                "requestId": "transport-1",
                "priority": "background" if kind != "getPage" else "interactive",
                "request": request,
            }
        )


@pytest.mark.parametrize(
    ("path", "replacement", "remove"),
    [
        (("extra",), True, False),
        (("logic",), None, False),
        (("logic",), {}, False),
        (("logic",), "xor", False),
        (("filters", 0, "extra"), True, False),
        (("filters", 0, "column"), "", False),
        (("filters", 0, "type"), [], False),
        (("filters", 0, "type"), "unsupported", False),
        (("filters", 0, "logic"), [], False),
        (("filters", 0, "predicates"), None, True),
        (("filters", 0, "predicates"), {}, False),
        (("filters", 0, "predicates", 0, "kind"), None, True),
        (("filters", 0, "predicates", 0, "kind"), "values", False),
        (("filters", 0, "predicates", 0, "extra"), True, False),
        (("filters", 0, "predicates", 0, "operator"), [], False),
        (("filters", 0, "predicates", 0, "operator"), "unsupported", False),
        (("filters", 0, "predicates", 0, "value"), None, True),
        (("filters", 0, "predicates", 0, "secondValue"), None, True),
        (("filters", 0, "valueFilter"), None, False),
        (("filters", 0, "valueFilter", "kind"), "predicate", False),
        (("filters", 0, "valueFilter", "extra"), True, False),
        (("filters", 0, "valueFilter", "selectedValues"), "1", False),
        (("filters", 0, "valueFilter", "selectedValues"), {}, False),
        (("filters", 0, "valueFilter", "includeNulls"), None, True),
        (("filters", 0, "valueFilter", "includeNulls"), "false", False),
        (("filters", 0, "valueFilter", "includeNaN"), 0, False),
        (("filters", 0, "valueFilter", "search"), None, False),
        (("sort", 0, "direction"), None, True),
        (("sort", 0, "nulls"), None, True),
        (("sort", 0, "extra"), True, False),
        (("sort", 0, "direction"), [], False),
        (("sort", 0, "direction"), "sideways", False),
        (("sort", 0, "nulls"), {}, False),
        (("sort", 0, "nulls"), "middle", False),
    ],
)
def test_view_queries_reject_malformed_structure(path, replacement, remove: bool) -> None:
    model = {
        "filters": [
            {
                "column": "value",
                "type": "float",
                "predicates": [{"kind": "predicate", "operator": "between", "value": 1, "secondValue": 3}],
                "valueFilter": {"kind": "values", "selectedValues": [1], "includeNulls": False, "includeNaN": False},
            }
        ],
        "sort": [{"column": "value", "direction": "asc", "nulls": "last"}],
    }
    target = model
    for key in path[:-1]:
        target = target[key]
    if remove:
        del target[path[-1]]
    else:
        target[path[-1]] = replacement
    with pytest.raises(ProtocolError, match="filterModel"):
        decode_envelope(
            {
                "protocolVersion": 5,
                "requestId": "invalid-view",
                "priority": "interactive",
                "request": {
                    "kind": "getPage",
                    "sessionId": "session",
                    "revision": 0,
                    "viewRequestId": "view",
                    "offset": 0,
                    "limit": 3,
                    "columnOffset": 0,
                    "columnLimit": 1,
                    "filterModel": model,
                },
            }
        )


@pytest.mark.parametrize("kind", ["getPage", "getSummary", "getDatasetStats", "getColumnValues", "findCells"])
def test_view_queries_preserve_valid_structure_and_opaque_values(kind: str) -> None:
    values = [None, False, 0, 0.5, " spaced ", [1, None], {"nested": "x" * (MAX_VIEW_VALUE_TEXT_CHARACTERS + 1)}]
    columns = [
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
        "unknown",
    ]
    model = {
        "logic": "or",
        "filters": [
            {
                "column": " repeated ",
                "type": column_type,
                "logic": "and",
                "predicates": [
                    {"kind": "predicate", "operator": "isNull"},
                    {"kind": "predicate", "operator": "isNotNull", "value": None, "secondValue": values},
                ],
                "valueFilter": {
                    "kind": "values",
                    "selectedValues": values,
                    "includeNulls": False,
                    "includeNaN": True,
                    "search": " ",
                },
            }
            for column_type in columns
        ],
        "sort": [{"column": " repeated ", "direction": "desc", "nulls": "first"}],
    }
    request = {"kind": kind, "sessionId": "session", "revision": 0, "viewRequestId": "view", "filterModel": model}
    if kind == "getPage":
        request.update(offset=0, limit=3, columnOffset=0, columnLimit=1)
    elif kind == "getColumnValues":
        request.update(column=" repeated ", limit=3, search="")
    elif kind == "findCells":
        request.update(query=" ", matchCase=True, wholeCell=True, direction="previous")
    before = deepcopy(request)
    decoded = decode_envelope(
        {"protocolVersion": 5, "requestId": "valid-view", "priority": "interactive", "request": request}
    )[2]
    assert decoded == before
    assert decoded["filterModel"] is model
    assert model["filters"][0]["valueFilter"]["selectedValues"] is values


@pytest.mark.parametrize(("field", "value"), [("column", ""), ("column", 1), ("search", None), ("search", 0)])
def test_column_values_rejects_nontext_query_fields(field: str, value: object) -> None:
    request = {
        "kind": "getColumnValues",
        "sessionId": "session",
        "revision": 0,
        "viewRequestId": "view",
        "column": "value",
        "limit": 3,
        "filterModel": {"filters": [], "sort": []},
        field: value,
    }
    with pytest.raises(ProtocolError, match=field):
        decode_envelope({"protocolVersion": 5, "requestId": "picker", "priority": "interactive", "request": request})


def _find_request(**fields: object) -> dict[str, object]:
    return {
        "kind": "findCells",
        "sessionId": "session",
        "revision": 0,
        "viewRequestId": "view",
        "filterModel": {"logic": "and", "filters": [], "sort": []},
        "query": "Rome",
        "matchCase": False,
        "wholeCell": False,
        "direction": "next",
        **fields,
    }


def test_find_cells_accepts_a_scope_an_origin_and_the_longest_query() -> None:
    request = _find_request(
        query="😀" * MAX_FIND_QUERY_CHARACTERS,
        columnIds=["c:city", "c:country"],
        # Rows past the view clamp at the end, so the origin row has no upper bound.
        **{"from": {"row": 2**70, "columnId": "c:city"}},
        includeFrom=True,
        includePosition=True,
    )
    before = deepcopy(request)
    envelope = {"protocolVersion": 5, "requestId": "find", "priority": "interactive", "request": request}
    assert decode_envelope(envelope)[2] == before


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("query", "", "query"),
        ("query", "x" * (MAX_FIND_QUERY_CHARACTERS + 1), "query"),
        ("query", 1, "query"),
        ("query", "\ud800", "valid Unicode"),
        ("matchCase", 0, "matchCase"),
        ("wholeCell", None, "wholeCell"),
        ("includeFrom", "true", "includeFrom"),
        ("includePosition", 1, "includePosition"),
        ("direction", "up", "direction"),
        ("direction", ["next"], "direction"),
        ("from", [], "from"),
        ("from", {"row": 0}, "from"),
        ("from", {"row": -1, "columnId": "c:city"}, "from"),
        ("from", {"row": True, "columnId": "c:city"}, "from"),
        ("from", {"row": 0, "columnId": ""}, "from"),
        ("from", {"row": 0, "columnId": "c:city", "ordinal": 1}, "from"),
        ("columnIds", [], "columnIds"),
        ("columnIds", ["c:city", "c:city"], "columnIds"),
        ("columnIds", [""], "columnIds"),
    ],
)
def test_find_cells_rejects_malformed_fields(field: str, value: object, message: str) -> None:
    envelope = {"protocolVersion": 5, "requestId": "find", "priority": "interactive", "request": _find_request()}
    envelope["request"][field] = value
    with pytest.raises(ProtocolError, match=message):
        decode_envelope(envelope)


def test_find_cells_requires_every_search_option() -> None:
    request = _find_request()
    del request["wholeCell"]
    with pytest.raises(ProtocolError, match="missing required fields: wholeCell"):
        decode_envelope({"protocolVersion": 5, "requestId": "find", "priority": "interactive", "request": request})


def _opaque_view_envelope(value: object, placement: str = "value") -> dict:
    predicate: dict[str, object] = {"kind": "predicate", "operator": "isNotNull"}
    column_filter = {"column": "value", "type": "integer", "predicates": [predicate]}
    if placement == "selectedValues":
        column_filter["valueFilter"] = {
            "kind": "values",
            "selectedValues": [value],
            "includeNulls": False,
            "includeNaN": False,
        }
    else:
        predicate[placement] = value
    return {
        "protocolVersion": 5,
        "requestId": "opaque-operand",
        "priority": "interactive",
        "request": {
            "kind": "getPage",
            "sessionId": "session",
            "revision": 0,
            "viewRequestId": "opaque-view",
            "offset": 0,
            "limit": 3,
            "columnOffset": 0,
            "columnLimit": 1,
            "filterModel": {"filters": [column_filter], "sort": []},
        },
    }


@pytest.mark.parametrize("depth", [63, 64, 65])
@pytest.mark.parametrize("leaf", [None, [], {}], ids=["scalar", "empty-array", "empty-object"])
@pytest.mark.parametrize("container", [list, dict], ids=["array", "object"])
def test_opaque_view_depth_counts_leaves_and_empty_containers(depth, leaf, container) -> None:
    value = leaf
    for _ in range(depth):
        value = [value] if container is list else {"child": value}
    envelope = _opaque_view_envelope(value)
    if depth > 64:
        with pytest.raises(ProtocolError, match="depth"):
            decode_envelope(envelope)
    else:
        decoded = decode_envelope(envelope)[2]
        assert decoded["filterModel"] is envelope["request"]["filterModel"]


@pytest.mark.parametrize("placement", ["value", "secondValue", "selectedValues"])
@pytest.mark.parametrize("literal", ["NaN", "Infinity", "-Infinity", "1e400"])
def test_opaque_nonfinite_wire_numbers_are_rejected_after_json_parsing(placement, literal) -> None:
    import json

    wire = json.dumps(_opaque_view_envelope("opaque-wire-value", placement)).replace('"opaque-wire-value"', literal)
    parsed = decode_request_payload(wire, record_terminated=False)
    assert isinstance(parsed, dict)
    assert parsed["requestId"] == "opaque-operand"
    with pytest.raises(ProtocolError, match="finite"):
        decode_envelope(parsed)


@pytest.mark.parametrize("sign", [-1, 1])
@pytest.mark.parametrize("offset", [-1, 0, 1])
def test_opaque_integer_range_matches_finite_transport_without_narrowing(sign: int, offset: int) -> None:
    value = sign * (2**1024 - 2**970 + offset)
    envelope = _opaque_view_envelope(value)
    if offset >= 0:
        with pytest.raises(ProtocolError, match="finite"):
            decode_envelope(envelope)
    else:
        decoded = decode_envelope(envelope)[2]
        actual = decoded["filterModel"]["filters"][0]["predicates"][0]["value"]
        assert type(actual) is int and actual is value


@pytest.mark.parametrize("value", ["\ud800", ["\udfff"], {"\ud800": 0}, ["x" * 65_537 + "\ud800"]])
def test_opaque_text_rejects_lone_surrogates_at_every_position(value) -> None:
    with pytest.raises(ProtocolError, match="UTF-8"):
        decode_envelope(_opaque_view_envelope(value))


def test_opaque_values_preserve_wide_flat_typed_and_unicode_data() -> None:
    import json
    import sys

    shared = {"nested": "x" * (MAX_VIEW_VALUE_TEXT_CHARACTERS + 1)}
    values = [
        None,
        True,
        False,
        -0.0,
        2**53 + 1,
        10**308,
        int(sys.float_info.max) + 1,
        "Infinity",
        "a\0b",
        "\uffff\ufdd0",
        "\U0001f642",
        json.loads('"\\ud83d\\ude42"'),
        [0] * 8192,
        shared,
        shared,
        {"x" * (MAX_VIEW_VALUE_TEXT_CHARACTERS + 1): 0},
        {
            "kind": "typedSelection",
            "version": 1,
            "columnType": "integer",
            "cell": {"kind": "integer", "raw": str(2**100), "display": str(2**100), "isNull": False, "isNaN": False},
        },
    ]
    envelope = _opaque_view_envelope(values)
    before = deepcopy(envelope)
    decoded = decode_envelope(envelope)[2]
    actual = decoded["filterModel"]["filters"][0]["predicates"][0]["value"]
    assert envelope == before and actual is values and actual[13] is actual[14] is shared


def test_opaque_direct_values_refuse_unsupported_kinds_without_custom_hooks() -> None:
    class CustomString(str):
        def __len__(self):
            pytest.fail("Opaque admission invoked a string subclass hook")

    class CustomInteger(int):
        def __float__(self):
            pytest.fail("Opaque admission invoked an integer subclass hook")

    cycle = []
    cycle.append(cycle)
    for value in [CustomString("value"), CustomInteger(1), (1,), {1: "value"}, object(), cycle]:
        with pytest.raises(ProtocolError):
            decode_envelope(_opaque_view_envelope(value))


def test_protocol_bounds_view_and_transform_filter_text_at_the_shared_limit() -> None:
    def filter_model(value: str, second_value: str, selected_value: str, *, transform: bool) -> dict[str, object]:
        column: object = {"id": "column:0", "name": "value"} if transform else "value"
        return {
            "filters": [
                {
                    "column": column,
                    "type": "decimal",
                    "valueFilter": {
                        "kind": "values",
                        "selectedValues": [selected_value],
                        "includeNulls": False,
                        "includeNaN": False,
                    },
                    "predicates": [
                        {
                            "kind": "predicate",
                            "operator": "between",
                            "value": value,
                            "secondValue": second_value,
                        }
                    ],
                }
            ],
            "sort": [],
        }

    def page_envelope(value: str, second_value: str, selected_value: str) -> dict[str, object]:
        return {
            "protocolVersion": 5,
            "requestId": "bounded-page",
            "priority": "interactive",
            "request": {
                "kind": "getPage",
                "sessionId": "session-1",
                "revision": 0,
                "viewRequestId": "view-bounded",
                "offset": 0,
                "limit": 200,
                "columnOffset": 0,
                "columnLimit": 64,
                "filterModel": filter_model(value, second_value, selected_value, transform=False),
            },
        }

    def preview_envelope(value: str, second_value: str, selected_value: str) -> dict[str, object]:
        return {
            "protocolVersion": 5,
            "requestId": "bounded-preview",
            "priority": "interactive",
            "request": {
                "kind": "previewStep",
                "sessionId": "session-1",
                "revision": 0,
                "step": {
                    "id": "filter",
                    "kind": "filterRows",
                    "params": {"filterModel": filter_model(value, second_value, selected_value, transform=True)},
                },
                "offset": 0,
                "limit": 200,
                "columnOffset": 0,
                "columnLimit": 64,
            },
        }

    cases = (
        (
            f"1e{'9' * (MAX_VIEW_VALUE_TEXT_CHARACTERS - 2)}",
            f"1e{'9' * (MAX_VIEW_VALUE_TEXT_CHARACTERS - 1)}",
        ),
        ("😀" * MAX_VIEW_VALUE_TEXT_CHARACTERS, "😀" * (MAX_VIEW_VALUE_TEXT_CHARACTERS + 1)),
    )
    for at_limit, over_limit in cases:
        assert decode_envelope(page_envelope(at_limit, at_limit, at_limit))[2]["kind"] == "getPage"
        for envelope in (
            page_envelope(over_limit, at_limit, at_limit),
            page_envelope(at_limit, over_limit, at_limit),
            page_envelope(at_limit, at_limit, over_limit),
        ):
            with pytest.raises(ProtocolError, match="must not exceed 65,536 Unicode code points"):
                decode_envelope(envelope)

        assert decode_envelope(preview_envelope(at_limit, at_limit, at_limit))[2]["step"]["kind"] == "filterRows"
        for envelope in (
            preview_envelope(over_limit, at_limit, at_limit),
            preview_envelope(at_limit, over_limit, at_limit),
            preview_envelope(at_limit, at_limit, over_limit),
        ):
            with pytest.raises(ProtocolError, match="must not exceed 65,536 Unicode code points"):
                decode_envelope(envelope)


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("columnOffset", -1, "columnOffset must be a non-negative integer"),
        ("columnOffset", True, "columnOffset must be a non-negative integer"),
        ("columnLimit", 0, "columnLimit must be an integer between 1 and 256"),
        ("columnLimit", 257, "columnLimit must be an integer between 1 and 256"),
        ("columnLimit", True, "columnLimit must be an integer between 1 and 256"),
    ],
)
def test_page_column_windows_are_bounded_and_reject_booleans(field: str, value: object, message: str) -> None:
    request: dict[str, object] = {
        "kind": "getPage",
        "sessionId": "session-1",
        "revision": 0,
        "viewRequestId": "view-17",
        "offset": 0,
        "limit": 200,
        "columnOffset": 0,
        "columnLimit": 64,
        "filterModel": {"logic": "and", "filters": [], "sort": []},
    }
    request[field] = value

    with pytest.raises(ProtocolError, match=message):
        decode_envelope(
            {
                "protocolVersion": 5,
                "requestId": "transport-1",
                "priority": "interactive",
                "request": request,
            }
        )


@pytest.mark.parametrize(
    "kind",
    [
        "openSession",
        "getPage",
        "getColumnValues",
        "previewStep",
        "inspectStep",
        "applyDraft",
        "discardDraft",
        "undoStep",
        "redoStep",
    ],
)
def test_protocol_result_windows_accept_10000_and_reject_10001(kind: str) -> None:
    if kind == "openSession":
        field = "pageSize"
        request: dict[str, object] = {
            "kind": kind,
            "source": {"kind": "file", "label": "sample.csv", "path": "/tmp/sample.csv"},
            "pageSize": MAX_PAGE_LIMIT,
            "columnOffset": 0,
            "columnLimit": 64,
        }
    elif kind == "getColumnValues":
        field = "limit"
        request = {
            "kind": kind,
            "sessionId": "session-1",
            "revision": 0,
            "viewRequestId": "view-values",
            "column": "city",
            "filterModel": {"logic": "and", "filters": [], "sort": []},
            "limit": MAX_PAGE_LIMIT,
        }
    else:
        field = "limit"
        request = {
            "kind": kind,
            "sessionId": "session-1",
            "revision": 0,
            "offset": 0,
            "limit": MAX_PAGE_LIMIT,
            "columnOffset": 0,
            "columnLimit": 64,
        }
        if kind == "getPage":
            request.update(
                viewRequestId="view-page",
                filterModel={"logic": "and", "filters": [], "sort": []},
            )
        elif kind == "previewStep":
            request["step"] = {
                "id": "rename-1",
                "kind": "renameColumn",
                "params": {"column": {"id": "column:0", "name": "old"}, "newName": "new"},
            }
        elif kind == "redoStep":
            request["viewRequestId"] = "redo-attempt"
        elif kind == "inspectStep":
            request["stepId"] = "rename-1"

    envelope = {
        "protocolVersion": 5,
        "requestId": f"bounded-{kind}",
        "priority": "interactive",
        "request": request,
    }
    assert decode_envelope(envelope)[2][field] == MAX_PAGE_LIMIT

    request[field] = MAX_PAGE_LIMIT + 1
    message = (
        f"inspectStep limit must not exceed {MAX_PAGE_LIMIT}"
        if kind == "inspectStep"
        else f"{field} must not exceed {MAX_PAGE_LIMIT}"
    )
    with pytest.raises(ProtocolError, match=message):
        decode_envelope(envelope)


def test_protocol_v5_validates_transformation_steps() -> None:
    _, _, request, _ = decode_envelope(
        {
            "protocolVersion": 5,
            "requestId": "preview-1",
            "priority": "interactive",
            "request": {
                "kind": "previewStep",
                "sessionId": "session-1",
                "revision": 0,
                "step": {
                    "id": "rename-1",
                    "kind": "renameColumn",
                    "params": {"column": {"id": "column:0", "name": "old"}, "newName": "new"},
                },
                "offset": 0,
                "limit": 200,
                "columnOffset": 0,
                "columnLimit": 64,
            },
        }
    )

    assert request["step"]["kind"] == "renameColumn"


@pytest.mark.parametrize(
    "step",
    [
        {
            "id": "select",
            "kind": "selectColumns",
            "params": {"columns": [{"id": "column:0", "name": "value"}]},
        },
        {
            "id": "drop",
            "kind": "dropColumns",
            "params": {"columns": [{"id": "column:0", "name": "value"}]},
        },
        {
            "id": "rename",
            "kind": "renameColumn",
            "params": {"column": {"id": "column:0", "name": "value"}, "newName": "amount"},
        },
        {
            "id": "clone",
            "kind": "cloneColumn",
            "params": {"column": {"id": "column:0", "name": "value"}, "newName": "copy"},
        },
        {
            "id": "cast",
            "kind": "castColumn",
            "params": {"column": {"id": "column:0", "name": "value"}, "dtype": "float"},
        },
        {
            "id": "formula-value",
            "kind": "formula",
            "params": {
                "leftColumn": {"id": "column:0", "name": "value"},
                "operator": "multiply",
                "value": 2,
                "newColumn": "doubled",
            },
        },
        {
            "id": "formula-column",
            "kind": "formula",
            "params": {
                "leftColumn": {"id": "column:0", "name": "value"},
                "operator": "add",
                "rightColumn": {"id": "column:1", "name": "other"},
                "newColumn": "total",
            },
        },
        {
            "id": "length-empty-name",
            "kind": "textLength",
            "params": {"column": {"id": "column:2", "name": ""}, "newColumn": "length"},
        },
    ],
    ids=lambda step: str(step["id"]),
)
def test_protocol_v5_accepts_canonical_column_references(step: dict) -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": f"preview-{step['id']}",
        "priority": "interactive",
        "request": {
            "kind": "previewStep",
            "sessionId": "session-1",
            "revision": 0,
            "step": step,
            "offset": 0,
            "limit": 200,
            "columnOffset": 0,
            "columnLimit": 64,
        },
    }

    assert decode_envelope(envelope)[2]["step"] == step


@pytest.mark.parametrize(
    ("step", "message"),
    [
        (
            {"id": "select-string", "kind": "selectColumns", "params": {"columns": ["value"]}},
            "column reference object",
        ),
        (
            {"id": "drop-empty", "kind": "dropColumns", "params": {"columns": []}},
            "non-empty array of column references",
        ),
        (
            {
                "id": "rename-string",
                "kind": "renameColumn",
                "params": {"column": "value", "newName": "amount"},
            },
            "column reference object",
        ),
        (
            {
                "id": "clone-name-only",
                "kind": "cloneColumn",
                "params": {"column": {"name": "value"}, "newName": "copy"},
            },
            "missing required fields: id",
        ),
        (
            {
                "id": "cast-id-only",
                "kind": "castColumn",
                "params": {"column": {"id": "column:0"}, "dtype": "float"},
            },
            "missing required fields: name",
        ),
        (
            {
                "id": "formula-string",
                "kind": "formula",
                "params": {
                    "leftColumn": "value",
                    "operator": "add",
                    "rightColumn": "other",
                    "newColumn": "total",
                },
            },
            "column reference object",
        ),
        (
            {
                "id": "length-extra",
                "kind": "textLength",
                "params": {
                    "column": {"id": "column:0", "name": "value", "position": 0},
                    "newColumn": "length",
                },
            },
            "unknown fields: position",
        ),
        (
            {
                "id": "length-empty-id",
                "kind": "textLength",
                "params": {"column": {"id": "", "name": "value"}, "newColumn": "length"},
            },
            "id must be a non-empty string",
        ),
        (
            {
                "id": "length-non-string-name",
                "kind": "textLength",
                "params": {"column": {"id": "column:0", "name": 42}, "newColumn": "length"},
            },
            "name must be a string",
        ),
        (
            {
                "id": "rename-name-field",
                "kind": "renameColumn",
                "params": {"columnName": "value", "newName": "amount"},
            },
            "missing required parameters: column",
        ),
    ],
)
def test_protocol_v5_rejects_legacy_or_malformed_column_references(step: dict, message: str) -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": f"preview-{step['id']}",
        "priority": "interactive",
        "request": {
            "kind": "previewStep",
            "sessionId": "session-1",
            "revision": 0,
            "step": step,
            "offset": 0,
            "limit": 200,
            "columnOffset": 0,
            "columnLimit": 64,
        },
    }

    with pytest.raises(ProtocolError, match=message):
        decode_envelope(envelope)


def test_protocol_v5_validates_applied_step_inspection() -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": "inspect-1",
        "priority": "interactive",
        "request": {
            "kind": "inspectStep",
            "sessionId": "session-1",
            "revision": 2,
            "stepId": "round-value",
            "offset": 20,
            "limit": 10,
            "columnOffset": 4,
            "columnLimit": 6,
        },
    }

    assert decode_envelope(envelope)[2] == envelope["request"]
    envelope["request"]["limit"] = 10_000
    assert decode_envelope(envelope)[2]["limit"] == 10_000

    envelope["request"]["limit"] = 10_001
    with pytest.raises(ProtocolError, match="inspectStep limit must not exceed 10000"):
        decode_envelope(envelope)

    envelope["request"]["limit"] = 10
    envelope["request"]["stepId"] = ""
    with pytest.raises(ProtocolError, match="stepId must be a non-empty string"):
        decode_envelope(envelope)

    envelope["request"]["stepId"] = "round-value"
    envelope["request"]["unexpected"] = True
    with pytest.raises(ProtocolError, match="unknown fields"):
        decode_envelope(envelope)


def test_protocol_v5_rejects_malformed_transformation_steps() -> None:
    with pytest.raises(ProtocolError, match="missing required"):
        decode_envelope(
            {
                "protocolVersion": 5,
                "requestId": "preview-bad",
                "priority": "interactive",
                "request": {
                    "kind": "previewStep",
                    "sessionId": "session-1",
                    "revision": 0,
                    "step": {
                        "id": "rename-1",
                        "kind": "renameColumn",
                        "params": {"column": {"id": "column:0", "name": "old"}},
                    },
                    "offset": 0,
                    "limit": 200,
                    "columnOffset": 0,
                    "columnLimit": 64,
                },
            }
        )


@pytest.mark.parametrize("malformed", [[], {}], ids=["array", "object"])
@pytest.mark.parametrize(
    ("kind", "path"),
    [
        ("dropMissingRows", ("how",)),
        ("dropDuplicates", ("keep",)),
        ("castColumn", ("dtype",)),
        ("formula", ("operator",)),
        ("groupBy", ("aggregations", 0, "operation")),
        ("fillMissingValues", ("replacement", "kind")),
        ("fillMissingValues", ("replacement", "direction")),
        ("fillMissingValues", ("replacement", "statistic")),
        ("sortRows", ("rules", 0, "direction")),
        ("sortRows", ("rules", 0, "nulls")),
        ("filterRows", ("filterModel", "logic")),
        ("filterRows", ("filterModel", "filters", 0, "type")),
        ("filterRows", ("filterModel", "filters", 0, "logic")),
        ("filterRows", ("filterModel", "filters", 0, "predicates", 0, "operator")),
    ],
    ids=lambda value: ".".join(map(str, value)) if isinstance(value, tuple) else value,
)
def test_protocol_v5_classifies_nonstring_transform_enums_as_invalid_requests(
    kind: str, path: tuple[str | int, ...], malformed: object
) -> None:
    column = {"id": "c:source:0", "name": "value"}
    order = {"id": "c:source:1", "name": "order"}
    params: dict[str, Any] = {
        "dropMissingRows": {"how": "any"},
        "dropDuplicates": {"keep": "first"},
        "castColumn": {"column": column, "dtype": "float"},
        "formula": {"leftColumn": column, "operator": "add", "value": 1, "newColumn": "plus"},
        "groupBy": {"keys": [order], "aggregations": [{"column": column, "operation": "sum", "alias": "total"}]},
        "fillMissingValues": {"column": column, "replacement": {"kind": "integer", "value": "1"}},
        "sortRows": {"rules": [{"column": column, "direction": "asc", "nulls": "last"}]},
        "filterRows": {
            "filterModel": {
                "logic": "and",
                "filters": [
                    {
                        "column": column,
                        "type": "integer",
                        "logic": "and",
                        "predicates": [{"kind": "predicate", "operator": "equals", "value": 1}],
                    }
                ],
                "sort": [],
            }
        },
    }[kind]
    if kind == "fillMissingValues" and path[-1] == "direction":
        params["replacement"] = {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [{"column": order, "direction": "asc", "nulls": "last"}],
        }
    elif kind == "fillMissingValues" and path[-1] == "statistic":
        params["replacement"] = {"kind": "groupedStatistic", "statistic": "mean", "keys": [order]}
    step = {"id": "enum-control", "kind": kind, "params": params}
    envelope: dict[str, Any] = {
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": "preview-enum",
        "priority": "interactive",
        "request": {
            "kind": "previewStep",
            "sessionId": "not-opened",
            "revision": 0,
            "step": step,
            "offset": 0,
            "limit": 1,
            "columnOffset": 0,
            "columnLimit": 1,
        },
    }
    before = deepcopy(envelope)
    assert decode_envelope(envelope)[2]["step"] == step

    if path[-1] in {"logic", "how", "keep"}:
        omitted = deepcopy(envelope)
        target = omitted["request"]["step"]["params"]
        for key in path[:-1]:
            target = target[key]
        del target[path[-1]]
        assert decode_envelope(omitted)[2]["step"] == omitted["request"]["step"]
    if kind == "fillMissingValues" and path[-1] == "kind":
        statistic = deepcopy(envelope)
        statistic["request"]["step"]["params"]["replacement"] = {"kind": "median"}
        assert decode_envelope(statistic)[2]["step"] == statistic["request"]["step"]

    invalid = deepcopy(envelope)
    target = invalid["request"]["step"]["params"]
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = malformed
    try:
        decode_envelope(invalid)
    except Exception as error:
        response = response_for_error(error)
        assert response["code"] == "invalid_request"
        assert response["recoverable"] is False
        assert "detail" not in response
        assert isinstance(error, ProtocolError)
    else:
        pytest.fail("A nonstring transformation enum was accepted.")
    assert envelope == before
    assert decode_envelope(envelope)[2]["step"] == step


def test_protocol_v5_validates_generate_runnable_script_request() -> None:
    request = {"kind": "generateRunnableScript", "sessionId": "session-1", "revision": 2}
    envelope = {
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": "runnable-1",
        "priority": "interactive",
        "request": request,
    }
    assert decode_envelope(envelope)[2] == request
    for invalid in [
        {"kind": "generateRunnableScript", "revision": 2},
        {"kind": "generateRunnableScript", "sessionId": "session-1"},
        {"kind": "generateRunnableScript", "sessionId": "", "revision": 2},
        {"kind": "generateRunnableScript", "sessionId": "session-1", "revision": -1},
        {"kind": "generateRunnableScript", "sessionId": "session-1", "revision": True},
        {"kind": "generateRunnableScript", "sessionId": "session-1", "revision": 2, "code": "df"},
    ]:
        with pytest.raises(ProtocolError):
            decode_envelope({**envelope, "request": invalid})


def test_protocol_v5_validates_export_format() -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": "export-1",
        "priority": "interactive",
        "request": {
            "kind": "exportData",
            "sessionId": "session-1",
            "revision": 2,
            "path": "/tmp/cleaned.csv",
            "options": {
                "format": "csv",
                "delimiter": ";",
                "quoteChar": "'",
                "encoding": "latin-1",
                "header": False,
                "rowAxisPolicy": "preserve",
            },
            "targetIdentity": {"device": "7", "inode": "11"},
        },
    }
    assert decode_envelope(envelope)[2]["options"] == {
        "format": "csv",
        "delimiter": ";",
        "quoteChar": "'",
        "encoding": "latin-1",
        "header": False,
        "rowAxisPolicy": "preserve",
    }
    envelope["request"]["options"] = {"format": "jsonl"}
    assert decode_envelope(envelope)[2]["options"] == {"format": "jsonl"}
    for export_format in ("xlsx", "feather"):
        envelope["request"]["options"] = {"format": export_format}
        assert decode_envelope(envelope)[2]["options"] == {"format": export_format}
    envelope["request"]["options"] = {"format": "parquet", "compression": "zstd"}
    assert decode_envelope(envelope)[2]["options"] == {"format": "parquet", "compression": "zstd"}
    envelope["request"]["options"] = {
        "format": "csv",
        "delimiter": ";",
        "quoteChar": "'",
        "encoding": "latin-1",
        "header": False,
        "rowAxisPolicy": "preserve",
    }
    envelope["request"]["options"]["format"] = "csv"
    envelope["request"]["options"]["rowAxisPolicy"] = "automatic"
    with pytest.raises(ProtocolError, match="rowAxisPolicy must be preserve or omit"):
        decode_envelope(envelope)
    envelope["request"]["options"] = {"format": "arrow"}
    with pytest.raises(ProtocolError, match="csv, parquet, jsonl, xlsx, or feather"):
        decode_envelope(envelope)


@pytest.mark.parametrize(
    "options, message",
    [
        ({"format": "csv", "delimiter": ",", "quoteChar": '"', "encoding": "utf-8"}, "header"),
        (
            {"format": "csv", "delimiter": "::", "quoteChar": '"', "encoding": "utf-8", "header": True},
            "delimiter",
        ),
        (
            {"format": "csv", "delimiter": ",", "quoteChar": ",", "encoding": "utf-8", "header": True},
            "must differ",
        ),
        (
            {"format": "csv", "delimiter": "\n", "quoteChar": '"', "encoding": "utf-8", "header": True},
            "non-NUL, non-line-break",
        ),
        (
            {"format": "csv", "delimiter": ",", "quoteChar": '"', "encoding": " ", "header": True},
            "encoding",
        ),
        (
            {"format": "csv", "delimiter": ",", "quoteChar": '"', "encoding": "x" * 65, "header": True},
            "at most 64",
        ),
        (
            {"format": "parquet", "delimiter": ","},
            "invalid for parquet",
        ),
        (
            {"format": "parquet", "rowAxisPolicy": []},
            "rowAxisPolicy",
        ),
        (
            {"format": "parquet", "compression": "lz4"},
            "compression",
        ),
        (
            {"format": "jsonl", "compression": "gzip"},
            "invalid for jsonl",
        ),
        (
            {"format": "xlsx", "delimiter": ","},
            "invalid for xlsx",
        ),
        (
            {"format": "feather", "rowAxisPolicy": "automatic"},
            "rowAxisPolicy",
        ),
    ],
)
def test_protocol_v5_rejects_incomplete_or_cross_format_export_options(options, message) -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": "export-options-invalid",
        "priority": "interactive",
        "request": {
            "kind": "exportData",
            "sessionId": "session-1",
            "revision": 2,
            "path": "/tmp/.openwrangler-target.tmp",
            "options": options,
            "targetIdentity": {"device": "7", "inode": "11"},
        },
    }
    with pytest.raises(ProtocolError, match=message):
        decode_envelope(envelope)


@pytest.mark.parametrize(
    "identity",
    [
        None,
        {},
        {"device": "7"},
        {"device": "7", "inode": "11", "extra": "1"},
        {"device": "", "inode": "11"},
        {"device": "01", "inode": "11"},
        {"device": "0", "inode": "0"},
        {"device": str(1 << 128), "inode": "11"},
    ],
)
def test_protocol_v5_requires_the_host_owned_export_target_identity(identity) -> None:
    envelope = {
        "protocolVersion": 5,
        "requestId": "export-target-1",
        "priority": "interactive",
        "request": {
            "kind": "exportData",
            "sessionId": "session-1",
            "revision": 2,
            "path": "/tmp/.openwrangler-target.tmp",
            "options": {
                "format": "csv",
                "delimiter": ",",
                "quoteChar": '"',
                "encoding": "utf-8",
                "header": True,
            },
            "targetIdentity": identity,
        },
    }
    with pytest.raises(ProtocolError, match="targetIdentity|unsigned 128-bit|usable"):
        decode_envelope(envelope)


@pytest.mark.parametrize(
    "envelope",
    [
        {"protocolVersion": 2, "requestId": "x", "priority": "interactive", "request": {"kind": "initialize"}},
        {"protocolVersion": 3, "requestId": "x", "priority": "interactive", "request": {"kind": "initialize"}},
        {"protocolVersion": 5, "requestId": "", "priority": "interactive", "request": {"kind": "initialize"}},
        {"protocolVersion": 5, "requestId": "x", "priority": "fast", "request": {"kind": "initialize"}},
        {"protocolVersion": 5, "requestId": "x", "priority": "interactive", "request": {"kind": "getPage"}},
    ],
)
def test_protocol_v5_rejects_malformed_envelopes(envelope: object) -> None:
    with pytest.raises(ProtocolError):
        decode_envelope(envelope)


@pytest.mark.parametrize("token", [None, False, "", "é" * 129, "\ud800"])
def test_redo_requires_a_bounded_attempt_identity(token: object) -> None:
    request = {
        "kind": "redoStep",
        "sessionId": "session",
        "revision": 0,
        "viewRequestId": token,
        "offset": 0,
        "limit": 2,
        "columnOffset": 0,
        "columnLimit": 2,
    }
    envelope = {"protocolVersion": 5, "requestId": "redo", "priority": "interactive", "request": request}
    with pytest.raises(ProtocolError, match="viewRequestId"):
        decode_envelope(envelope)
    del request["viewRequestId"]
    with pytest.raises(ProtocolError, match="missing required fields: viewRequestId"):
        decode_envelope(envelope)
    request["viewRequestId"] = "é" * 128
    assert decode_envelope(envelope)[2] == request


@pytest.mark.parametrize("kind", ["getPage", "previewStep", "applyDraft", "discardDraft", "undoStep", "redoStep"])
def test_confirmed_view_is_an_optional_page_or_edit_envelope_field(kind: str) -> None:
    request: dict[str, Any] = {
        "kind": kind,
        "sessionId": "session-1",
        "revision": 0,
        "offset": 0,
        "limit": 1,
        "columnOffset": 0,
        "columnLimit": 1,
    }
    if kind == "previewStep":
        request["step"] = {
            "id": "drop",
            "kind": "dropColumns",
            "params": {"columns": [{"id": "column:0", "name": "value"}]},
        }
    if kind == "redoStep":
        request["viewRequestId"] = "redo-current"
    if kind == "getPage":
        request["viewRequestId"] = "page-current"
        request["filterModel"] = {"filters": [], "sort": []}
    envelope = {"protocolVersion": PROTOCOL_VERSION, "requestId": "edit", "priority": "interactive", "request": request}
    for epoch in [0, 9007199254740991]:
        confirmed_view = {
            "filterModel": {"filters": [], "sort": [{"column": "value", "direction": "desc", "nulls": "last"}]},
            "viewChangeEpoch": epoch,
        }
        assert decode_envelope({**envelope, "confirmedView": confirmed_view})[3] == confirmed_view
    assert decode_envelope(envelope)[3] is None
    with pytest.raises(ProtocolError, match="unknown fields"):
        decode_envelope({**envelope, "request": {**request, "confirmedView": confirmed_view}})


@pytest.mark.parametrize(
    "confirmed_view",
    [
        None,
        {},
        {"filterModel": {"filters": [], "sort": []}},
        *[
            {"filterModel": {"filters": [], "sort": []}, "viewChangeEpoch": value}
            for value in [None, True, -1, 0.5, 9007199254740992, "1"]
        ],
        {"filterModel": {"filters": [], "sort": []}, "viewChangeEpoch": 0, "extra": True},
        {
            "filterModel": {"filters": [], "sort": [{"column": "value", "direction": "sideways", "nulls": "last"}]},
            "viewChangeEpoch": 0,
        },
    ],
)
def test_confirmed_view_rejects_malformed_or_incomplete_intent(confirmed_view: object) -> None:
    with pytest.raises(ProtocolError):
        decode_envelope(
            {
                "protocolVersion": PROTOCOL_VERSION,
                "requestId": "invalid-view",
                "priority": "interactive",
                "request": {
                    "kind": "undoStep",
                    "sessionId": "session-1",
                    "revision": 0,
                    "offset": 0,
                    "limit": 1,
                    "columnOffset": 0,
                    "columnLimit": 1,
                },
                "confirmedView": confirmed_view,
            }
        )


def test_confirmed_view_is_refused_on_an_unrelated_request() -> None:
    with pytest.raises(ProtocolError):
        decode_envelope(
            {
                "protocolVersion": PROTOCOL_VERSION,
                "requestId": "not-edit",
                "priority": "interactive",
                "request": {"kind": "initialize"},
                "confirmedView": {"filterModel": {"filters": [], "sort": []}, "viewChangeEpoch": 0},
            }
        )
