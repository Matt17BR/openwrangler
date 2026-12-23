from __future__ import annotations

import json
import threading
from concurrent.futures import CancelledError
from copy import deepcopy
from io import StringIO
from typing import Any

import pandas as pd
import pytest

from openwrangler_runtime import kernel_agent, notebook, server
from openwrangler_runtime import protocol as runtime_protocol
from openwrangler_runtime import session as session_runtime
from openwrangler_runtime import session_plan as session_plan_runtime
from openwrangler_runtime.by_example import evaluate_program
from openwrangler_runtime.engines import AmbiguousViewColumnError, EngineError
from openwrangler_runtime.live_page_payload import validate_live_page_payload
from openwrangler_runtime.protocol import response_envelope
from openwrangler_runtime.response_framing import (
    MAX_RESPONSE_FRAME_BYTES,
    ResponseEncodingError,
    ResponseFrameTooLargeError,
    encode_response_frame,
    strict_json_byte_length,
)
from openwrangler_runtime.session import (
    PySparkConnectStateLostError,
    PySparkConnectUnavailableError,
    ResponsePayloadError,
    SessionCleanupError,
    SessionManager,
)
from openwrangler_runtime.session_source import LiveSourceInvalidatedError

EMPTY_FILTER = {"filters": [], "sort": []}


def test_failed_native_view_page_keeps_the_draft_discardable(monkeypatch: pytest.MonkeyPatch) -> None:
    import __main__

    nested: Any = 0
    for _ in range(65):
        nested = [nested]
    frame = pd.DataFrame({"safe": range(1, 27), "value": pd.Series(["visible"] * 25 + [nested], dtype=object)})
    original = frame.copy(deep=True)
    monkeypatch.setattr(__main__, "kernel_page_frame", frame, raising=False)
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)

    def send(request: dict[str, Any], request_id: str) -> dict[str, Any]:
        result = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id=request_id)))
        assert result["requestId"] == request_id
        return result["response"]

    try:
        opened = send(
            {
                "kind": "openSession",
                "source": {"kind": "notebookVariable", "variableName": "kernel_page_frame", "label": "frame"},
                "backend": "pandas",
                "mode": "editing",
                "pageSize": 25,
                "columnOffset": 0,
                "columnLimit": 2,
            },
            "page-open",
        )
        assert opened["kind"] == "sessionOpened"
        session_id = opened["metadata"]["sessionId"]
        window = {"offset": 0, "limit": 25, "columnOffset": 0, "columnLimit": 2}
        preview = send(
            {
                "kind": "previewStep",
                "sessionId": session_id,
                "revision": 0,
                **window,
                "step": {
                    "id": "rename",
                    "kind": "renameColumn",
                    "params": {
                        "column": {"id": "c:source:1", "name": "value"},
                        "newName": "renamed",
                    },
                },
            },
            "page-preview",
        )
        assert preview["kind"] == "stepPreview"
        failed = send(
            {
                "kind": "getPage",
                "sessionId": session_id,
                "revision": 1,
                "viewRequestId": "failed-view",
                **window,
                "filterModel": {
                    "filters": [
                        {
                            "column": "safe",
                            "type": "integer",
                            "predicates": [
                                {"kind": "predicate", "operator": "gte", "value": 26},
                            ],
                        }
                    ],
                    "sort": [],
                },
            },
            "page-failure",
        )
        assert failed["kind"] == "error"
        assert failed["code"] == "page_payload_invalid"
        assert failed["viewRequestId"] == "failed-view"
        discarded = send({"kind": "discardDraft", "sessionId": session_id, "revision": 1, **window}, "page-discard")
        assert discarded["kind"] == "planUpdated"
        assert discarded["revision"] == 2
        assert discarded["page"] == opened["page"]
        pd.testing.assert_frame_equal(frame, original)
    finally:
        manager.close_all()


def test_page_preflight_preserves_frame_margin_and_includes_view_correlation(tmp_path, monkeypatch) -> None:
    path = tmp_path / "page-frame.csv"
    path.write_text("value\n1\n2\n", encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "path": str(path), "label": path.name}, backend="pandas", page_size=1
    )
    session_id = opened["metadata"]["sessionId"]
    session = manager.sessions[session_id]
    model = {
        "filters": [
            {
                "column": "value",
                "type": "integer",
                "predicates": [
                    {"kind": "predicate", "operator": "gte", "value": 2},
                ],
            }
        ],
        "sort": [],
    }
    target = manager.get_page(session_id, 0, 0, 1, model, column_limit=1)
    manager.get_page(session_id, 0, 0, 1, EMPTY_FILTER, column_limit=1)
    request = {**_view_request("getPage", session_id, "é" * 64), "filterModel": model, "limit": 1, "columnLimit": 1}
    request_id = "correlated-page"
    old_model = session.filter_model
    old_cache = session.page_cache
    old_epoch = session.view_change_epoch
    try:
        with monkeypatch.context() as limited:
            limited.setattr(
                server,
                "MAX_RESPONSE_FRAME_BYTES",
                strict_json_byte_length(response_envelope(request_id, target), MAX_RESPONSE_FRAME_BYTES) + 1,
            )
            with pytest.raises(ResponsePayloadError, match="correlated state response exceeds"):
                server.dispatch(manager, request, request_id)
            assert session.filter_model is old_model
            assert session.page_cache is old_cache
            limited.setattr(kernel_agent, "_manager", manager)
            result = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id=request_id)))
            assert result["requestId"] == request_id
            assert result["response"]["code"] == "response_too_large"
            assert result["response"]["viewRequestId"] == request["viewRequestId"]
            assert session.filter_model is old_model
            assert session.view_change_epoch == old_epoch

        page_size = strict_json_byte_length(target["page"], MAX_RESPONSE_FRAME_BYTES)
        monkeypatch.setattr(session_runtime, "MAX_STRICT_RESPONSE_PAYLOAD_BYTES", page_size + 1)
        assert strict_json_byte_length(target, MAX_RESPONSE_FRAME_BYTES) > page_size + 1
        accepted = server.dispatch(manager, request, request_id)
        assert accepted["kind"] == "page"
        assert accepted["viewRequestId"] == request["viewRequestId"]
        assert accepted["page"] == target["page"]
        assert session.view_change_epoch == old_epoch + 1
    finally:
        manager.close_all()


def _envelope(
    request: dict[str, Any],
    *,
    request_id: str = "kernel-request",
    priority: str = "interactive",
    confirmed_view: dict[str, Any] | None = None,
) -> str:
    return json.dumps(
        {
            "protocolVersion": 5,
            "requestId": request_id,
            "priority": priority,
            "request": request,
            **({"confirmedView": confirmed_view} if confirmed_view is not None else {}),
        }
    )


@pytest.mark.parametrize(
    "backend,source_name,kind",
    [
        ("pandas", "input_frame", "formula"),
        ("polars", "input_frame", "formula"),
        ("pandas", "pd", "formula"),
        ("polars", "pl", "formula"),
        ("pandas", "formula_result", "formula"),
        ("pandas", "type", "formula"),
        ("polars", "check_integer_formula", "formula"),
        ("polars", "type", "formula"),
        ("polars", "tuple", "formula"),
        ("pandas", "clean_data", "formula"),
        ("polars", "clean_data", "formula"),
        ("pandas", "annotations", "customCode"),
        ("polars", "annotations", "customCode"),
    ],
)
def test_kernel_generated_code_preserves_source_bindings(
    monkeypatch: pytest.MonkeyPatch, backend: str, source_name: str, kind: str
) -> None:
    import __main__

    library = pd if backend == "pandas" else pytest.importorskip("polars")
    frame = library.DataFrame({"value": [1, 2]})
    expected = library.DataFrame({"value": [1, 2], "result": [2, 3]}) if kind == "formula" else frame
    monkeypatch.setattr(__main__, source_name, frame, raising=False)
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)

    def send(request: dict[str, Any], request_id: str) -> dict[str, Any]:
        result = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id=request_id)))
        assert result["requestId"] == request_id
        assert result["response"]["kind"] != "error", result["response"]
        return result["response"]

    try:
        opened = send(
            {
                "kind": "openSession",
                "source": {"kind": "notebookVariable", "variableName": source_name, "label": "source"},
                "backend": backend,
                "mode": "editing",
                "pageSize": 2,
                "columnOffset": 0,
                "columnLimit": 2,
            },
            "binding-open",
        )
        window = {
            "sessionId": opened["metadata"]["sessionId"],
            "offset": 0,
            "limit": 2,
            "columnOffset": 0,
            "columnLimit": 2,
        }
        params = (
            {
                "leftColumn": {"id": "c:source:0", "name": "value"},
                "operator": "add",
                "value": "1" if source_name == "tuple" else 1,
                "newColumn": "result",
            }
            if kind == "formula"
            else {"code": "result = df"}
        )
        preview = send(
            {"kind": "previewStep", "revision": 0, **window, "step": {"id": "binding", "kind": kind, "params": params}},
            "binding-preview",
        )
        applied = send({"kind": "applyDraft", "revision": preview["revision"], **window}, "binding-apply")
        assert applied["code"] == preview["code"]
        function_name = "clean_data_1" if source_name == "clean_data" else "clean_data"
        namespace: dict[str, Any] = {source_name: frame}
        exec(compile(applied["code"], "<generated>", "exec", dont_inherit=True), namespace)
        assert namespace[source_name] is frame
        assert set(namespace) == {source_name, "__builtins__", function_name}
        generated = namespace[function_name](namespace[source_name])
        assert namespace[source_name] is frame
        if backend == "pandas":
            pd.testing.assert_frame_equal(generated, expected)
            pd.testing.assert_frame_equal(frame, pd.DataFrame({"value": [1, 2]}))
        else:
            assert generated.equals(expected)
            assert frame.equals(library.DataFrame({"value": [1, 2]}))
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["pandas", "polars"])
def test_kernel_opens_a_dataframe_subclass_like_its_base_class(monkeypatch: pytest.MonkeyPatch, backend: str) -> None:
    import __main__

    base: Any = pd.DataFrame if backend == "pandas" else pytest.importorskip("polars").DataFrame

    class SubclassedFrame(base):
        @property
        def _constructor(self) -> Any:
            return SubclassedFrame

    frame = SubclassedFrame({"value": [1, 2]})
    monkeypatch.setattr(__main__, "subclassed", frame, raising=False)
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)

    def send(request: dict[str, Any], request_id: str) -> dict[str, Any]:
        result = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id=request_id)))
        assert result["response"]["kind"] != "error", result["response"]
        return result["response"]

    try:
        opened = send(
            {
                "kind": "openSession",
                "source": {"kind": "notebookVariable", "variableName": "subclassed", "label": "subclassed"},
                "backend": backend,
                "mode": "editing",
                "pageSize": 2,
                "columnOffset": 0,
                "columnLimit": 2,
            },
            "subclass-open",
        )
        window = {
            "sessionId": opened["metadata"]["sessionId"],
            "offset": 0,
            "limit": 2,
            "columnOffset": 0,
            "columnLimit": 2,
        }
        step = {
            "id": "subclass-formula",
            "kind": "formula",
            "params": {
                "leftColumn": {"id": opened["metadata"]["schema"][0]["id"], "name": "value"},
                "operator": "add",
                "value": 1,
                "newColumn": "result",
            },
        }
        preview = send({"kind": "previewStep", "revision": 0, **window, "step": step}, "subclass-preview")
        applied = send({"kind": "applyDraft", "revision": preview["revision"], **window}, "subclass-apply")
        assert [[cell["display"] for cell in row["values"]] for row in applied["page"]["rows"]] == [
            ["1", "2"],
            ["2", "3"],
        ]
        namespace: dict[str, Any] = {"subclassed": frame}
        exec(compile(applied["code"], "<generated>", "exec", dont_inherit=True), namespace)
        generated = namespace["clean_data"](frame)
        expected = base({"value": [1, 2], "result": [2, 3]})
        if backend == "pandas":
            pd.testing.assert_frame_equal(pd.DataFrame(generated), expected)
            pd.testing.assert_frame_equal(pd.DataFrame(frame), pd.DataFrame({"value": [1, 2]}))
        else:
            assert generated.equals(expected)
            assert frame.equals(base({"value": [1, 2]}))
    finally:
        manager.close_all()


def test_kernel_confirmed_view_reaches_all_five_native_mutation_owners(tmp_path, monkeypatch) -> None:
    path = tmp_path / "confirmed-kernel-view.csv"
    source = "name,value\na,1\nb,2\nc,3\n"
    path.write_text(source)
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    forwarded_pages = []
    native_get_page = manager.get_page

    def observed_get_page(*args, **kwargs):
        forwarded_pages.append(kwargs.get("confirmed_view"))
        return native_get_page(*args, **kwargs)

    monkeypatch.setattr(manager, "get_page", observed_get_page)
    empty = {"logic": "and", "filters": [], "sort": []}
    descending = {**empty, "sort": [{"column": "name", "direction": "desc", "nulls": "last"}]}
    filtered = {
        **empty,
        "filters": [
            {"column": "value", "type": "integer", "predicates": [{"kind": "predicate", "operator": "gte", "value": 2}]}
        ],
    }
    window = {"offset": 0, "limit": 10, "columnOffset": 0, "columnLimit": 2}

    def send(request, request_id, confirmed=None):
        result = json.loads(
            kernel_agent.dispatch_json(_envelope(request, request_id=request_id, confirmed_view=confirmed))
        )
        assert result["requestId"] == request_id
        response = result["response"]
        assert response["kind"] not in {"error", "cancelled"}, response
        return response

    try:
        opened = send(
            {
                "kind": "openSession",
                "source": {"kind": "file", "path": str(path), "label": path.name},
                "backend": "pandas",
                "mode": "editing",
                "pageSize": 10,
                "columnOffset": 0,
                "columnLimit": 2,
            },
            "confirmed-open",
        )
        assert opened["kind"] == "sessionOpened", opened
        sid = opened["metadata"]["sessionId"]
        base = {"sessionId": sid, **window}
        send(
            {**base, "kind": "getPage", "revision": 0, "viewRequestId": "stale-sort", "filterModel": descending},
            "stale-sort",
            {"filterModel": empty, "viewChangeEpoch": 0},
        )
        assert forwarded_pages == [{"filterModel": empty, "viewChangeEpoch": 0}]
        rename = {
            "id": "rename",
            "kind": "renameColumn",
            "params": {"column": {"id": "c:source:0", "name": "name"}, "newName": "label"},
        }
        preview = send(
            {**base, "kind": "previewStep", "revision": 0, "step": rename},
            "confirmed-preview",
            {"filterModel": empty, "viewChangeEpoch": 7},
        )
        assert preview["kind"] == "stepPreview"
        assert [row["values"] for row in preview["page"]["rows"]] == [row["values"] for row in opened["page"]["rows"]]
        assert manager.sessions[sid].draft_base_view_change_epoch == 7
        discarded = send(
            {**base, "kind": "discardDraft", "revision": 1},
            "confirmed-discard",
            {"filterModel": empty, "viewChangeEpoch": 7},
        )
        assert discarded["page"] == opened["page"]
        target = send(
            {**base, "kind": "getPage", "revision": 2, "viewRequestId": "filtered-target", "filterModel": filtered},
            "filtered-target",
        )
        assert forwarded_pages[-1] is None
        drop = {"id": "drop", "kind": "dropColumns", "params": {"columns": [{"id": "c:source:1", "name": "value"}]}}
        send(
            {**base, "kind": "previewStep", "revision": 2, "step": drop},
            "drop-preview",
            {"filterModel": filtered, "viewChangeEpoch": 8},
        )
        applied = send(
            {**base, "kind": "applyDraft", "revision": 3}, "drop-apply", {"filterModel": empty, "viewChangeEpoch": 8}
        )
        assert applied["kind"] == "planUpdated"
        send(
            {
                **base,
                "kind": "getPage",
                "revision": 4,
                "viewRequestId": "unaccepted-after-apply",
                "filterModel": descending,
            },
            "unaccepted-after-apply",
        )
        undone = send(
            {**base, "kind": "undoStep", "revision": 4}, "confirmed-undo", {"filterModel": empty, "viewChangeEpoch": 8}
        )
        assert undone["page"] == target["page"]
        assert undone["metadata"]["canRedo"] is True
        redone = send(
            {**base, "kind": "redoStep", "revision": 5, "viewRequestId": "confirmed-redo"},
            "confirmed-redo",
            {"filterModel": filtered, "viewChangeEpoch": 8},
        )
        assert redone["kind"] == "planUpdated" and redone["viewRequestId"] == "confirmed-redo"
        assert redone["metadata"]["filterModel"] == empty
        restore = manager.sessions[sid].last_applied_view_restore
        assert restore is not None and restore.view_change_epoch == 8
        assert path.read_text() == source
    finally:
        manager.close_all()


def _view_request(kind: str, session_id: str, view_request_id: str) -> dict[str, Any]:
    request: dict[str, Any] = {
        "kind": kind,
        "sessionId": session_id,
        "revision": 0,
        "viewRequestId": view_request_id,
        "filterModel": EMPTY_FILTER,
    }
    if kind == "getPage":
        request.update({"offset": 0, "limit": 20, "columnOffset": 0, "columnLimit": 64})
    if kind == "findCells":
        request.update({"query": "3", "matchCase": False, "wholeCell": False, "direction": "next"})
    return request


def _complete_registry_request(registry: kernel_agent._NotebookRequestRegistry, request_id: str) -> None:
    registry.admit(request_id)
    assert registry.start(request_id) is True
    registry.complete(request_id)


def test_standalone_and_kernel_dispatch_share_generated_code_preflight(tmp_path, monkeypatch) -> None:
    path = tmp_path / "shared-preflight.csv"
    path.write_text("value\n1\n", encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend="pandas",
        mode="editing",
        page_size=20,
    )
    session_id = opened["metadata"]["sessionId"]
    request = {
        "kind": "previewStep",
        "sessionId": session_id,
        "revision": 0,
        "step": {
            "id": "shared-code-preflight",
            "kind": "customCode",
            "params": {"code": "result = df"},
        },
        "offset": 0,
        "limit": 20,
        "columnOffset": 0,
        "columnLimit": 64,
    }
    monkeypatch.setattr(session_plan_runtime, "MAX_GENERATED_PYTHON_CODE_UTF8_BYTES", 256)

    with pytest.raises(EngineError, match=r"256 UTF-8 bytes"):
        server.dispatch(manager, request, "standalone-code-preflight")
    assert manager.sessions[session_id].revision == 0
    assert manager.sessions[session_id].draft_step is None

    monkeypatch.setattr(kernel_agent, "_manager", manager)
    kernel_response = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id="kernel-code-preflight")))[
        "response"
    ]
    assert kernel_response == {
        "kind": "error",
        "code": "engine_error",
        "message": "Generated Python code may contain at most 256 UTF-8 bytes.",
        "recoverable": True,
    }
    assert manager.sessions[session_id].revision == 0
    assert manager.sessions[session_id].draft_step is None
    manager.close_session(session_id, 0)


@pytest.mark.parametrize(
    ("case", "request_payload"),
    (
        ("success", {"kind": "initialize"}),
        ("identifier", {"kind": "closeSession", "sessionId": "s" * 257, "revision": 0}),
        ("payload", _view_request("getPage", "session", "view-payload")),
        ("diagnostic", _view_request("getPage", "session", "view-diagnostic")),
    ),
    ids=("success", "bounded-identifier", "payload-code", "bounded-diagnostic"),
)
def test_standalone_and_notebook_transports_share_protocol_conformance_corpus(
    monkeypatch: pytest.MonkeyPatch,
    case: str,
    request_payload: dict[str, Any],
) -> None:
    request_id = f"transport-{case}"
    payload = _envelope(request_payload, request_id=request_id)
    dispatches: list[str] = []

    class CorpusManager:
        def close_all(self) -> None:
            return None

    def corpus_dispatch(
        _manager: CorpusManager,
        _request: dict[str, Any],
        correlated_request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        dispatches.append(correlated_request_id)
        if case == "success":
            return {"kind": "initialized", "message": "café"}
        if case == "payload":
            raise ResponsePayloadError("The page payload is invalid.", "page_payload_invalid")
        if case == "diagnostic":
            raise EngineError("password=transport-secret " + ("é" * 5_000))
        raise AssertionError("An invalid identifier reached dispatch.")

    def run_transport(transport: str) -> str:
        manager = CorpusManager()
        with monkeypatch.context() as scoped:
            if transport == "standalone":
                response_written = threading.Event()

                class SignallingOutput(StringIO):
                    def write(self, value: str) -> int:
                        result = super().write(value)
                        if value.endswith("\x1e"):
                            response_written.set()
                        return result

                def input_lines():
                    yield f"{payload}\x1e"
                    assert response_written.wait(5)

                output = SignallingOutput()
                scoped.setattr(server, "SessionManager", lambda: manager)
                scoped.setattr(server, "dispatch", corpus_dispatch)
                scoped.setattr(server.sys, "stdin", input_lines())
                scoped.setattr(server.sys, "stdout", output)
                scoped.setattr(server.sys, "stderr", StringIO())
                assert server.main() == 0
                return output.getvalue()
            scoped.setattr(kernel_agent, "_manager", manager)
            scoped.setattr(kernel_agent, "_request_registry", kernel_agent._NotebookRequestRegistry())
            scoped.setattr(kernel_agent, "dispatch", corpus_dispatch)
            return kernel_agent.dispatch_json(payload)

    standalone = run_transport("standalone")
    notebook = run_transport("notebook")
    assert standalone == f"{notebook}\x1e"
    decoded = json.loads(notebook)
    assert decoded["protocolVersion"] == 5
    assert decoded["requestId"] == request_id
    if case == "success":
        assert decoded["response"] == {"kind": "initialized", "message": "café"}
        assert "café" in notebook and "\\u00e9" not in notebook
    elif case == "identifier":
        assert decoded["response"] == {
            "kind": "error",
            "code": "invalid_request",
            "message": "sessionId must not exceed 256 UTF-8 bytes.",
            "recoverable": False,
        }
    elif case == "payload":
        assert decoded["response"] == {
            "kind": "error",
            "code": "page_payload_invalid",
            "message": "The page payload is invalid.",
            "recoverable": True,
            "viewRequestId": "view-payload",
        }
    else:
        response = decoded["response"]
        assert response["code"] == "engine_error"
        assert response["viewRequestId"] == "view-diagnostic"
        assert "transport-secret" not in response["message"]
        assert "password=<redacted>" in response["message"]
        assert response["message"].endswith("...[truncated]")
        assert len(response["message"].encode("utf-8")) <= runtime_protocol.MAX_DIAGNOSTIC_BYTES
    assert dispatches == ([] if case == "identifier" else [request_id, request_id])


def test_unexpected_error_mapper_redacts_traceback_detail() -> None:
    try:
        raise RuntimeError("password=traceback-secret")
    except RuntimeError as error:
        response = runtime_protocol.response_for_error(error)

    assert response["code"] == "runtime_error"
    assert "traceback-secret" not in response["message"]
    assert "traceback-secret" not in response["detail"]
    assert "password=<redacted>" in response["detail"]
    assert len(response["detail"].encode("utf-8")) <= runtime_protocol.MAX_DIAGNOSTIC_DETAIL_BYTES


@pytest.mark.parametrize(
    ("error", "expected"),
    [
        (RuntimeError(), {"code": "runtime_error", "recoverable": True}),
        (EngineError(), {"code": "engine_error", "recoverable": True}),
        (runtime_protocol.ProtocolError(), {"code": "invalid_request", "recoverable": False}),
        (
            SessionCleanupError("original-session", "unused"),
            {"code": "session_cleanup_failed", "recoverable": False, "sessionId": "original-session"},
        ),
    ],
    ids=["runtime", "engine", "invalid-request", "cleanup"],
)
def test_error_mapper_retains_classification_when_formatting_fails(
    monkeypatch: pytest.MonkeyPatch, error: Exception, expected: dict[str, Any]
) -> None:
    class Unformattable:
        calls = 0

        def __str__(self) -> str:
            self.calls += 1
            raise ValueError("private-formatting-error")

        def __repr__(self) -> str:
            raise AssertionError("Error recovery must not inspect the original value again.")

    def unexpected_traceback() -> str:
        raise AssertionError("Error recovery must not format the traceback again.")

    value = Unformattable()
    error.args = (value,)
    monkeypatch.setattr(runtime_protocol.traceback, "format_exc", unexpected_traceback)
    response = runtime_protocol.response_for_error(error, maximum_message_bytes=32)
    assert response == {
        "kind": "error",
        "message": "The runtime error ...[truncated]",
        **expected,
    }
    assert len(response["message"].encode("utf-8")) == 32
    assert value.calls == 1


@pytest.mark.parametrize("exception_type", [KeyboardInterrupt, SystemExit, GeneratorExit])
def test_error_mapper_preserves_formatter_interrupts(exception_type: type[BaseException]) -> None:
    interruption = exception_type()

    class InterruptedMessage:
        def __str__(self) -> str:
            raise interruption

    with pytest.raises(exception_type) as caught:
        runtime_protocol.response_for_error(RuntimeError(InterruptedMessage()))
    assert caught.value is interruption


def test_kernel_agent_opens_an_opaque_live_result_handle(monkeypatch) -> None:
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    frame = pd.DataFrame({"value": [7]}).head(1)
    handle = notebook._register_live_result(frame)

    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "openSession",
                    "source": {"kind": "notebookVariable", "label": "DataFrame", "variableName": handle},
                    "backend": "pandas",
                    "pageSize": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                },
                request_id="temporary-result-request",
            )
        )
    )

    assert result["requestId"] == "temporary-result-request"
    assert result["response"]["kind"] == "sessionOpened"
    assert result["response"]["metadata"]["source"]["variableName"] == handle
    assert result["response"]["page"]["rows"][0]["values"][0]["display"] == "7"
    manager.close_session(
        result["response"]["metadata"]["sessionId"],
        result["response"]["metadata"]["revision"],
    )


def test_unknown_session_error_is_a_correlated_protocol_response(monkeypatch) -> None:
    monkeypatch.setattr(kernel_agent, "_manager", SessionManager())

    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "getPage",
                    "sessionId": "missing-session",
                    "revision": 0,
                    "viewRequestId": "view-unknown-session",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    "filterModel": EMPTY_FILTER,
                },
                request_id="unknown-session-request",
            )
        )
    )

    assert result["protocolVersion"] == 5
    assert result["requestId"] == "unknown-session-request"
    assert result["response"] == {
        "kind": "error",
        "code": "unknown_session",
        "message": "Unknown session: missing-session",
        "recoverable": True,
        "sessionId": "missing-session",
        "viewRequestId": "view-unknown-session",
    }


def test_unknown_session_close_preserves_the_exact_candidate_identity(monkeypatch) -> None:
    monkeypatch.setattr(kernel_agent, "_manager", SessionManager())

    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "closeSession",
                    "sessionId": "missing-close-candidate",
                    "revision": 0,
                },
                request_id="missing-close-request",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "missing-close-request",
        "response": {
            "kind": "error",
            "code": "unknown_session",
            "message": "Unknown session: missing-close-candidate",
            "recoverable": True,
            "sessionId": "missing-close-candidate",
        },
    }


def test_live_source_invalidation_is_a_correlated_recoverable_response(monkeypatch) -> None:
    def fail(
        _manager: SessionManager,
        _request: dict[str, Any],
        request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        assert request_id == "live-source-request"
        raise LiveSourceInvalidatedError("spark-session", "The live PySpark dataframe was replaced.")

    monkeypatch.setattr(kernel_agent, "dispatch", fail)
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "getPage",
                    "sessionId": "spark-session",
                    "revision": 0,
                    "viewRequestId": "view-live-source",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    "filterModel": EMPTY_FILTER,
                },
                request_id="live-source-request",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "live-source-request",
        "response": {
            "kind": "error",
            "code": "live_source_invalidated",
            "message": "The live PySpark dataframe was replaced.",
            "recoverable": True,
            "sessionId": "spark-session",
            "viewRequestId": "view-live-source",
        },
    }


@pytest.mark.parametrize(
    ("error", "code"),
    (
        (
            PySparkConnectUnavailableError("spark-session", "Spark Connect is temporarily unavailable."),
            "pyspark_connect_unavailable",
        ),
        (
            PySparkConnectStateLostError("spark-session", "The Spark Connect dataframe no longer exists."),
            "pyspark_connect_state_lost",
        ),
    ),
    ids=("temporarily-unavailable", "state-lost"),
)
def test_spark_connect_failure_is_a_correlated_recoverable_response(
    monkeypatch: pytest.MonkeyPatch,
    error: Exception,
    code: str,
) -> None:
    def fail(
        _manager: SessionManager,
        _request: dict[str, Any],
        request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        assert request_id == "spark-connect-request"
        raise error

    monkeypatch.setattr(kernel_agent, "dispatch", fail)
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "getPage",
                    "sessionId": "spark-session",
                    "revision": 0,
                    "viewRequestId": "view-spark-connect",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    "filterModel": EMPTY_FILTER,
                },
                request_id="spark-connect-request",
            )
        )
    )

    assert result["response"] == {
        "kind": "error",
        "code": code,
        "message": str(error),
        "recoverable": True,
        "sessionId": "spark-session",
        "viewRequestId": "view-spark-connect",
    }


def test_terminal_cleanup_failure_preserves_the_exact_candidate_identity(monkeypatch) -> None:
    def fail(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        raise SessionCleanupError("cleanup-session", "Could not release the Spark cache.")

    monkeypatch.setattr(kernel_agent, "dispatch", fail)
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {"kind": "closeSession", "sessionId": "cleanup-session", "revision": 0},
                request_id="cleanup-request",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "cleanup-request",
        "response": {
            "kind": "error",
            "code": "session_cleanup_failed",
            "message": "Could not release the Spark cache.",
            "recoverable": False,
            "sessionId": "cleanup-session",
        },
    }


def test_kernel_response_uses_the_bounded_compact_utf8_frame_encoder(monkeypatch: pytest.MonkeyPatch) -> None:
    frame_limit = 256 * 1024
    monkeypatch.setattr(kernel_agent, "MAX_RESPONSE_FRAME_BYTES", frame_limit)
    value = "é" * 30_000
    cell = {"kind": "string", "raw": value, "display": value, "isNull": False, "isNaN": False}
    response = {
        "kind": "stepPreview",
        "revision": 1,
        "page": {
            "offset": 0,
            "limit": 2,
            "totalRows": 2,
            "columnIds": ["c:source:0"],
            "rows": [{"rowId": str(index), "values": [cell]} for index in range(2)],
        },
    }
    envelope = response_envelope("non-ascii-response", response)

    encoded = kernel_agent._encode_response("non-ascii-response", response)

    assert encoded.encode("utf-8") == encode_response_frame(envelope, frame_limit)[:-1]
    assert len(encoded.encode("utf-8")) + 1 <= frame_limit
    assert "é" in encoded
    assert "\\u00e9" not in encoded
    assert len(json.dumps(envelope).encode("utf-8")) > frame_limit


def test_response_transports_preserve_existing_page_and_plan_depth_boundaries() -> None:
    raw: Any = "leaf"
    for _ in range(64):
        raw = [raw]
    page: dict[str, Any] = {
        "offset": 0,
        "limit": 1,
        "totalRows": 1,
        "columnIds": ["c:source:0"],
        "rows": [
            {
                "id": "0",
                "values": [
                    {
                        "kind": "json",
                        "raw": raw,
                        "display": "nested",
                        "isNull": False,
                        "isNaN": False,
                    }
                ],
            }
        ],
    }
    assert validate_live_page_payload(page) > 0

    program: dict[str, Any] = {"kind": "literal", "value": "x"}
    for _ in range(64):
        program = {"kind": "case", "style": "upper", "input": program}
    assert evaluate_program(program, [], []) == "X"

    responses = (
        {"kind": "page", "page": page},
        {
            "kind": "planUpdated",
            "action": {"step": {"kind": "byExample", "params": {"program": program}}},
        },
    )
    for response in responses:
        envelope = response_envelope("depth-boundary", response)
        assert kernel_agent._encode_response("depth-boundary", response) == encode_response_frame(
            envelope, MAX_RESPONSE_FRAME_BYTES
        )[:-1].decode("utf-8")


def test_pandas_regex_extraction_journey_responses_are_strict_json(tmp_path) -> None:
    path = tmp_path / "regex-extraction.csv"
    path.write_bytes(b"value,score\nalpha-12,1\nplain,2\n,3\n")
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {
                "kind": "file",
                "label": path.name,
                "path": str(path),
                "uri": path.as_uri(),
                "importOptions": {
                    "delimiter": ",",
                    "encoding": "utf-8",
                    "quoteChar": '"',
                    "hasHeader": True,
                },
            },
            backend="pandas",
            mode="editing",
            page_size=20,
            column_offset=0,
            column_limit=64,
        )
        metadata = opened["metadata"]
        session_id = metadata["sessionId"]
        source_column = next(column for column in metadata["schema"] if column["name"] == "value")
        responses = [opened]
        responses.append(
            manager.get_page(
                session_id,
                0,
                0,
                3,
                metadata["filterModel"],
                source_column["position"],
                1,
            )
        )
        step = {
            "id": "regex-extraction",
            "kind": "extractRegexGroup",
            "params": {
                "column": {"id": source_column["id"], "name": "value"},
                "pattern": "([A-Za-z]{5})-([0-9]{2})()",
                "group": 3,
                "newColumn": "regex_capture",
            },
        }
        preview = manager.preview_step(session_id, 0, step, 0, 200, None, 0, 64)
        responses.append(preview)
        for name in ("value", "regex_capture"):
            column = next(column for column in preview["metadata"]["schema"] if column["name"] == name)
            responses.append(manager.get_page(session_id, 1, 0, 3, metadata["filterModel"], column["position"], 1))

        for index, response in enumerate(responses):
            frame = encode_response_frame(response_envelope(f"regex-{index}", response))
            assert json.loads(frame[:-1]) == response_envelope(f"regex-{index}", response)
    finally:
        manager.close_all()


def test_kernel_response_encoding_failure_is_correlated_bounded_and_not_coerced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class StringCoercionTrap:
        def __init__(self) -> None:
            self.calls = 0

        def __str__(self) -> str:
            self.calls += 1
            return "private-kernel-response"

    value = StringCoercionTrap()

    def invalid_response(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return {"kind": "page", "private": value}

    monkeypatch.setattr(kernel_agent, "dispatch", invalid_response)
    encoded = kernel_agent.dispatch_json(
        _envelope(
            {
                "kind": "getPage",
                "sessionId": "session",
                "revision": 0,
                "viewRequestId": "view-invalid-response",
                "offset": 0,
                "limit": 20,
                "columnOffset": 0,
                "columnLimit": 64,
                "filterModel": EMPTY_FILTER,
            },
            request_id="invalid-response-request",
        )
    )

    assert json.loads(encoded) == {
        "protocolVersion": 5,
        "requestId": "invalid-response-request",
        "response": {
            "kind": "error",
            "code": "response_encoding_failed",
            "message": "The runtime response could not be encoded as strict JSON.",
            "recoverable": True,
            "viewRequestId": "view-invalid-response",
        },
    }
    assert len(encoded.encode("utf-8")) < 512
    assert "private-kernel-response" not in encoded
    assert value.calls == 0


def test_kernel_does_not_synthesize_an_error_after_a_mutation_encoding_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class StringCoercionTrap:
        def __init__(self) -> None:
            self.calls = 0

        def __str__(self) -> str:
            self.calls += 1
            return "private-mutation-response"

    value = StringCoercionTrap()

    def invalid_response(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return {"kind": "planUpdated", "private": value}

    monkeypatch.setattr(kernel_agent, "dispatch", invalid_response)

    with pytest.raises(ResponseEncodingError):
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "applyDraft",
                    "sessionId": "session",
                    "revision": 0,
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                },
                request_id="invalid-mutation-response",
            )
        )

    assert value.calls == 0


@pytest.mark.parametrize("mutation", (False, True), ids=("read", "mutation"))
def test_kernel_oversized_string_response_preserves_publication_semantics(
    monkeypatch: pytest.MonkeyPatch,
    mutation: bool,
) -> None:
    request = {
        "kind": "applyDraft" if mutation else "getPage",
        "sessionId": "session",
        "revision": 0,
        "offset": 0,
        "limit": 20,
        "columnOffset": 0,
        "columnLimit": 64,
    }
    if not mutation:
        request.update({"viewRequestId": "oversized-view", "filterModel": EMPTY_FILTER})

    def oversized_response(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return {
            "kind": "planUpdated" if mutation else "page",
            "private": "private-oversized-response-" + ("é" * 1_000),
        }

    monkeypatch.setattr(kernel_agent, "MAX_RESPONSE_FRAME_BYTES", 512)
    monkeypatch.setattr(kernel_agent, "dispatch", oversized_response)
    payload = _envelope(request, request_id="oversized-response")

    if mutation:
        with pytest.raises(ResponseFrameTooLargeError):
            kernel_agent.dispatch_json(payload)
        return

    encoded = kernel_agent.dispatch_json(payload)
    result = json.loads(encoded)
    assert result["requestId"] == "oversized-response"
    assert result["response"]["code"] == "response_too_large"
    assert result["response"]["viewRequestId"] == "oversized-view"
    assert "private-oversized-response" not in encoded

    assert len(encoded.encode("utf-8")) < 512


def test_kernel_dispatches_a_non_ascii_mutation_with_the_preflighted_encoding(monkeypatch) -> None:
    frame_limit = 256 * 1024
    monkeypatch.setattr(kernel_agent, "MAX_RESPONSE_FRAME_BYTES", frame_limit)
    monkeypatch.setattr(server, "MAX_RESPONSE_FRAME_BYTES", frame_limit)
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    value = "é" * 15_000
    frame = pd.DataFrame({"city": [value] * 2})
    handle = notebook._register_live_result(frame)
    opened = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "openSession",
                    "source": {"kind": "notebookVariable", "label": "DataFrame", "variableName": handle},
                    "backend": "pandas",
                    "mode": "editing",
                    "pageSize": 2,
                    "columnOffset": 0,
                    "columnLimit": 64,
                },
                request_id="open-non-ascii-session",
            )
        )
    )["response"]
    session_id = opened["metadata"]["sessionId"]

    encoded = kernel_agent.dispatch_json(
        _envelope(
            {
                "kind": "previewStep",
                "sessionId": session_id,
                "revision": 0,
                "step": {
                    "id": "rename-non-ascii",
                    "kind": "renameColumn",
                    "params": {
                        "column": {"id": "c:source:0", "name": "city"},
                        "newName": "place",
                    },
                },
                "offset": 0,
                "limit": 2,
                "columnOffset": 0,
                "columnLimit": 64,
            },
            request_id="preview-non-ascii",
        )
    )
    decoded = json.loads(encoded)

    assert decoded["response"]["kind"] == "stepPreview"
    assert decoded["response"]["revision"] == 1
    assert len(encoded.encode("utf-8")) + 1 <= frame_limit
    assert "é" in encoded
    assert "\\u00e9" not in encoded
    assert len(json.dumps(decoded).encode("utf-8")) > frame_limit
    manager.close_session(session_id, 1)


def test_kernel_mutation_preflight_failure_rolls_back_real_dispatch(monkeypatch) -> None:
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    frame = pd.DataFrame({"name": ["a", "b"], "value": [1, 2]})
    handle = notebook._register_live_result(frame)
    opened = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "openSession",
                    "source": {"kind": "notebookVariable", "label": "DataFrame", "variableName": handle},
                    "backend": "pandas",
                    "mode": "editing",
                    "pageSize": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                },
                request_id="open-rollback-session",
            )
        )
    )["response"]
    session_id = opened["metadata"]["sessionId"]
    original_page = opened["page"]
    original_frame_limit = server.MAX_RESPONSE_FRAME_BYTES
    monkeypatch.setattr(server, "MAX_RESPONSE_FRAME_BYTES", 256)

    failed = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "previewStep",
                    "sessionId": session_id,
                    "revision": 0,
                    "step": {
                        "id": "notebook-preflight-rollback",
                        "kind": "formula",
                        "params": {
                            "leftColumn": {"id": "c:source:1", "name": "value"},
                            "operator": "multiply",
                            "value": 2,
                            "newColumn": "doubled",
                        },
                    },
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                },
                request_id="notebook-preflight-rollback",
            )
        )
    )

    assert failed["response"]["kind"] == "error"
    assert failed["response"]["code"] == "response_too_large", failed
    session = manager.sessions[session_id]
    assert session.revision == 0
    assert session.plan == []
    assert session.bound_plan == []
    assert session.draft_step is None
    assert session.draft_frame is None

    monkeypatch.setattr(server, "MAX_RESPONSE_FRAME_BYTES", original_frame_limit)
    observed = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "getPage",
                    "sessionId": session_id,
                    "revision": 0,
                    "viewRequestId": "view-after-rollback",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    "filterModel": EMPTY_FILTER,
                },
                request_id="get-after-rollback",
            )
        )
    )["response"]
    assert observed["kind"] == "page"
    assert observed["metadata"]["revision"] == 0
    assert observed["page"] == original_page
    manager.close_session(session_id, 0)


def test_decoder_error_preserves_available_request_and_view_correlation() -> None:
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "getPage",
                    "sessionId": "session",
                    "revision": 0,
                    "viewRequestId": "view-malformed",
                    "offset": 0,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    "filterModel": EMPTY_FILTER,
                },
                request_id="malformed-request",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "malformed-request",
        "response": {
            "kind": "error",
            "code": "invalid_request",
            "message": "getPage request is missing required fields: limit",
            "recoverable": False,
            "viewRequestId": "view-malformed",
        },
    }


@pytest.mark.parametrize("kind", ["getPage", "getSummary", "getDatasetStats", "getColumnValues", "findCells"])
def test_malformed_view_is_rejected_before_native_work_and_preserves_session(kind, tmp_path, monkeypatch) -> None:
    path = tmp_path / "view-admission.csv"
    source = "value\n1\n3\n"
    path.write_text(source, encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)}, backend="pandas", page_size=20
    )
    session_id = opened["metadata"]["sessionId"]
    session = manager.sessions[session_id]
    original, committed, query = session.original, session.committed, session.filter_model
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    request = _view_request(kind, session_id, "invalid-view")
    request["filterModel"] = {
        "filters": [
            {"column": "value", "type": "integer", "predicates": [{"kind": "wrong", "operator": "equals", "value": 1}]}
        ],
        "sort": [],
    }
    if kind == "getColumnValues":
        request.update(column="value", limit=3)
    with monkeypatch.context() as guarded:

        def forbidden(*args, **kwargs):
            pytest.fail("Malformed viewing input reached the native engine")

        guarded.setattr(session.engine, "apply_filter_model", forbidden)
        guarded.setattr(session.engine, "column_values", forbidden)
        guarded.setattr(session.engine, "find_masks", forbidden)
        result = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id="invalid-view-transport")))
    assert result["requestId"] == "invalid-view-transport"
    assert result["response"]["code"] == "invalid_request"
    assert result["response"]["viewRequestId"] == "invalid-view"
    assert session.filter_model is query
    assert session.original is original and session.committed is committed
    assert session.revision == 0 and session.plan == [] and session.draft_step is None
    assert path.read_text(encoding="utf-8") == source
    recovery = json.loads(kernel_agent.dispatch_json(_envelope(_view_request("getPage", session_id, "valid-view"))))
    assert recovery["response"]["page"] == opened["page"]
    if kind == "findCells":
        found = json.loads(kernel_agent.dispatch_json(_envelope(_view_request(kind, session_id, "valid-find"))))
        assert found["response"] == {
            "kind": "cellsFound",
            "revision": 0,
            "viewRequestId": "valid-find",
            "matchCount": 1,
            "match": {"row": 1, "columnId": opened["metadata"]["schema"][0]["id"], "ordinal": 1},
        }
    manager.close_session(session_id, 0)


@pytest.mark.parametrize("kind", ["getPage", "getSummary", "getDatasetStats", "getColumnValues"])
def test_opaque_operand_refusal_preserves_populated_session_and_pending_draft(kind, tmp_path, monkeypatch) -> None:
    path = tmp_path / "opaque-admission.csv"
    source = "value\n1\n3\n"
    path.write_text(source, encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)}, backend="pandas", mode="editing", page_size=20
    )
    session_id = opened["metadata"]["sessionId"]
    column_id = opened["metadata"]["schema"][0]["id"]
    for old, new, revision in [("value", "base", 0), ("base", "pending", 2)]:
        manager.preview_step(
            session_id,
            revision,
            {"id": new, "kind": "renameColumn", "params": {"column": {"id": column_id, "name": old}, "newName": new}},
            0,
            20,
        )
        if revision == 0:
            manager.apply_draft(session_id, 1, 0, 20)
    query = {"filters": [], "sort": [{"column": "pending", "direction": "desc", "nulls": "last"}]}
    page_before = manager.get_page(session_id, 3, 0, 20, query)["page"]
    session = manager.sessions[session_id]
    frames = (session.original, session.committed, session.draft_frame)
    state = deepcopy(
        (session.plan, session.draft_step, session.revision, session.filter_model, session.view_change_epoch)
    )
    deep: object = 0
    for _ in range(129):
        deep = [deep]
    invalid_values = {
        "getPage": deep,
        "getSummary": {"nested": float("inf")},
        "getDatasetStats": {"\ud800": 0},
        "getColumnValues": 10**309,
    }
    request = _view_request(kind, session_id, "opaque-invalid-view")
    request.update(
        revision=3,
        filterModel={
            "filters": [
                {
                    "column": "pending",
                    "type": "integer",
                    "predicates": [{"kind": "predicate", "operator": "isNotNull", "value": invalid_values[kind]}],
                }
            ],
            "sort": [],
        },
    )
    if kind == "getColumnValues":
        request.update(column="pending", limit=3)
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    with monkeypatch.context() as guarded:

        def forbidden(*args, **kwargs):
            pytest.fail("Invalid opaque operand reached the native engine")

        guarded.setattr(session.engine, "apply_filter_model", forbidden)
        guarded.setattr(session.engine, "column_values", forbidden)
        response = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id="opaque-refusal")))
    assert response["requestId"] == "opaque-refusal"
    assert response["response"]["code"] == "invalid_request"
    assert response["response"]["viewRequestId"] == "opaque-invalid-view"
    assert all(
        actual is expected
        for actual, expected in zip((session.original, session.committed, session.draft_frame), frames, strict=True)
    )
    assert (
        session.plan,
        session.draft_step,
        session.revision,
        session.filter_model,
        session.view_change_epoch,
    ) == state
    recovery = _view_request("getPage", session_id, "opaque-valid-view")
    recovery.update(revision=3, filterModel=query)
    assert json.loads(kernel_agent.dispatch_json(_envelope(recovery)))["response"]["page"] == page_before
    applied = manager.apply_draft(session_id, 3, 0, 20)
    assert applied["page"] == page_before
    assert path.read_text(encoding="utf-8") == source
    manager.close_session(session_id, 4)


def test_request_session_options_preserve_pending_draft_and_fail_before_dispatch(tmp_path, monkeypatch) -> None:
    path = tmp_path / "session-options.csv"
    source = "value\n1\n3\n"
    path.write_text(source, encoding="utf-8")
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    try:
        opened = manager.open_session(
            {"kind": "file", "label": path.name, "path": str(path)}, backend="pandas", mode="editing", page_size=20
        )
        session_id = opened["metadata"]["sessionId"]
        column_id = opened["metadata"]["schema"][0]["id"]
        manager.preview_step(
            session_id,
            0,
            {
                "id": "pending",
                "kind": "renameColumn",
                "params": {"column": {"id": column_id, "name": "value"}, "newName": "pending"},
            },
            0,
            20,
        )
        valid = _view_request("getPage", session_id, "session-options-view")
        valid["revision"] = 1
        before = json.loads(kernel_agent.dispatch_json(_envelope(valid)))["response"]
        session = manager.sessions[session_id]
        frames = (session.original, session.committed, session.draft_frame, session.filtered)
        state = deepcopy((session.plan, session.draft_step, session.revision, session.filter_model, session.page_cache))
        open_request = {
            "kind": "openSession",
            "source": {"kind": "file", "label": path.name, "path": str(path)},
            "backend": "pandas",
            "mode": "editing",
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 1,
        }
        for field in ("priority", "source.kind", "backend", "mode", "cloneFrom"):
            wire = json.loads(_envelope(open_request, request_id=f"invalid-option-{field}"))
            if field == "priority":
                wire["priority"] = []
            elif field == "source.kind":
                wire["request"]["source"]["kind"] = {}
            else:
                wire["request"][field] = None
            with monkeypatch.context() as guarded:

                def forbidden(*args, **kwargs):
                    pytest.fail("Malformed session option reached native session creation")

                guarded.setattr(manager, "open_session", forbidden)
                response = json.loads(kernel_agent.dispatch_json(json.dumps(wire)))
            assert response["requestId"] == wire["requestId"]
            assert response["response"]["code"] == "invalid_request"
            assert response["response"]["recoverable"] is False
            assert "detail" not in response["response"]
            assert set(manager.sessions) == {session_id}
            assert all(
                actual is expected
                for actual, expected in zip(
                    (session.original, session.committed, session.draft_frame, session.filtered), frames, strict=True
                )
            )
            assert (
                session.plan,
                session.draft_step,
                session.revision,
                session.filter_model,
                session.page_cache,
            ) == state
            assert json.loads(kernel_agent.dispatch_json(_envelope(valid)))["response"] == before
        stale = {
            "kind": "applyDraft",
            "sessionId": session_id,
            "revision": 0,
            "offset": 0,
            "limit": 20,
            "columnOffset": 0,
            "columnLimit": 64,
        }
        assert json.loads(kernel_agent.dispatch_json(_envelope(stale)))["response"]["code"] == "engine_error"
        stale["revision"] = 1
        applied = json.loads(kernel_agent.dispatch_json(_envelope(stale)))["response"]
        assert applied["kind"] == "planUpdated" and applied["page"] == before["page"]
        assert path.read_text(encoding="utf-8") == source
    finally:
        manager.close_all()


def test_malformed_json_still_returns_a_canonical_envelope() -> None:
    result = json.loads(kernel_agent.dispatch_json("not-json"))

    assert result["protocolVersion"] == 5
    assert result["requestId"] == "unknown"
    assert result["response"]["kind"] == "error"
    assert result["response"]["code"] == "invalid_request"


def test_oversized_notebook_input_is_rejected_before_json_decoding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_loads = json.loads

    def reject_decode(_value: object) -> object:
        raise AssertionError("Oversized notebook input reached JSON decoding.")

    def reject_dispatch(*_args: object) -> dict[str, Any]:
        raise AssertionError("Oversized notebook input reached runtime dispatch.")

    monkeypatch.setattr(kernel_agent, "MAX_REQUEST_FRAME_BYTES", 128)
    monkeypatch.setattr(runtime_protocol.json, "loads", reject_decode)
    monkeypatch.setattr(kernel_agent, "dispatch", reject_dispatch)

    encoded = kernel_agent.dispatch_json("private-oversized-notebook-input-" + ("é" * 128))
    result = original_loads(encoded)

    assert result == {
        "protocolVersion": 5,
        "requestId": "unknown",
        "response": {
            "kind": "error",
            "code": "invalid_request",
            "message": "request frame exceeds the 128-byte limit including RS",
            "recoverable": False,
        },
    }
    assert "private-oversized-notebook-input" not in encoded
    assert len(encoded.encode("utf-8")) < 512


def test_malformed_envelope_preserves_its_available_request_id() -> None:
    result = json.loads(
        kernel_agent.dispatch_json(
            json.dumps(
                {
                    "protocolVersion": 5,
                    "requestId": "malformed-envelope",
                    "request": {"kind": "initialize"},
                }
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "malformed-envelope",
        "response": {
            "kind": "error",
            "code": "invalid_request",
            "message": "priority must be interactive or background.",
            "recoverable": False,
        },
    }


@pytest.mark.parametrize(
    "request_id",
    (
        {"private": "secret-request-id"},
        "x" * 257,
        "",
        "\ud800",
    ),
    ids=("object", "oversized", "empty", "invalid-unicode"),
)
def test_malformed_or_unbounded_request_id_uses_fixed_unknown_correlation(request_id: object) -> None:
    encoded = kernel_agent.dispatch_json(
        json.dumps(
            {
                "protocolVersion": 5,
                "requestId": request_id,
                "priority": "interactive",
                "request": {"kind": "initialize"},
            }
        )
    )
    result = json.loads(encoded)

    assert result["protocolVersion"] == 5
    assert result["requestId"] == "unknown"
    assert result["response"]["kind"] == "error"
    assert result["response"]["code"] == "invalid_request"
    assert "secret-request-id" not in encoded
    assert len(encoded.encode("utf-8")) < 512


@pytest.mark.parametrize("kind", ["getPage", "redoStep"])
def test_cancelled_dispatch_is_returned_as_a_correlated_response(monkeypatch, kind: str) -> None:
    def cancel(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        raise CancelledError

    monkeypatch.setattr(kernel_agent, "dispatch", cancel)
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": kind,
                    "sessionId": "session",
                    "revision": 0,
                    "viewRequestId": "view-cancelled",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    **({"filterModel": EMPTY_FILTER} if kind == "getPage" else {}),
                },
                request_id="cancelled-request",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "cancelled-request",
        "response": {
            "kind": "cancelled",
            "targetRequestId": "cancelled-request",
            "viewRequestId": "view-cancelled",
        },
    }


def test_unexpected_dispatch_error_is_returned_as_a_correlated_response(monkeypatch) -> None:
    def fail(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        raise RuntimeError("unexpected failure")

    monkeypatch.setattr(kernel_agent, "dispatch", fail)
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "getPage",
                    "sessionId": "session",
                    "revision": 0,
                    "viewRequestId": "view-error",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    "filterModel": EMPTY_FILTER,
                },
                request_id="error-request",
            )
        )
    )

    assert result["protocolVersion"] == 5
    assert result["requestId"] == "error-request"
    assert result["response"]["kind"] == "error"
    assert result["response"]["code"] == "runtime_error"
    assert result["response"]["message"] == "unexpected failure"
    assert result["response"]["viewRequestId"] == "view-error"


def test_ambiguous_view_column_is_returned_as_a_correlated_structured_diagnostic(monkeypatch) -> None:
    def fail(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        raise AmbiguousViewColumnError("two Pandas columns share the displayed name '7'")

    monkeypatch.setattr(kernel_agent, "dispatch", fail)
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {
                    "kind": "getPage",
                    "sessionId": "session",
                    "revision": 0,
                    "viewRequestId": "view-ambiguous",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 64,
                    "filterModel": EMPTY_FILTER,
                },
                request_id="ambiguous-request",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "ambiguous-request",
        "response": {
            "kind": "error",
            "code": "ambiguous_view_column",
            "message": "two Pandas columns share the displayed name '7'",
            "recoverable": True,
            "viewRequestId": "view-ambiguous",
        },
    }


def test_cancel_request_rejects_an_unknown_target() -> None:
    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {"kind": "cancelRequest", "targetRequestId": "target-request"},
                request_id="cancel-command",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "cancel-command",
        "response": {
            "kind": "error",
            "code": "cancellation_unavailable",
            "message": "The target request is unknown and cannot be cancelled.",
            "recoverable": True,
        },
    }


@pytest.mark.parametrize(
    "target_request_id",
    [[], {}, 7, "", "a" * 257, ("\u00e9" * 128) + "a", "\ud800"],
    ids=["array", "object", "number", "empty", "257-ascii-bytes", "257-multibyte-bytes", "lone-surrogate"],
)
def test_cancel_request_rejects_malformed_targets_without_registry_access(
    monkeypatch: pytest.MonkeyPatch,
    target_request_id: object,
) -> None:
    registry = kernel_agent._NotebookRequestRegistry()
    registry.admit("preserved-queued-request")

    def reject_registry_access(_request_id: str) -> str:
        raise AssertionError("Malformed cancellation inspected the request registry.")

    monkeypatch.setattr(registry, "cancel", reject_registry_access)
    monkeypatch.setattr(kernel_agent, "_request_registry", registry)

    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {"kind": "cancelRequest", "targetRequestId": target_request_id},
                request_id="cancel-malformed",
            )
        )
    )

    assert result == {
        "protocolVersion": 5,
        "requestId": "cancel-malformed",
        "response": {
            "kind": "error",
            "code": "invalid_request",
            "message": "targetRequestId must be a non-empty string of at most 256 UTF-8 bytes.",
            "recoverable": False,
        },
    }
    assert registry.state("preserved-queued-request") == "queued"


@pytest.mark.parametrize("target_request_id", ["a" * 256, "\u00e9" * 128], ids=["ascii", "multibyte"])
def test_cancel_request_accepts_exactly_256_utf8_bytes(
    monkeypatch: pytest.MonkeyPatch,
    target_request_id: str,
) -> None:
    observed: list[str] = []
    registry = kernel_agent._NotebookRequestRegistry()

    def observe_registry_access(request_id: str) -> str:
        observed.append(request_id)
        return "unknown"

    monkeypatch.setattr(registry, "cancel", observe_registry_access)
    monkeypatch.setattr(kernel_agent, "_request_registry", registry)

    result = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {"kind": "cancelRequest", "targetRequestId": target_request_id},
                request_id="cancel-boundary",
            )
        )
    )

    assert result["response"]["code"] == "cancellation_unavailable"
    assert observed == [target_request_id]


def test_notebook_registry_retains_exactly_its_completed_history_limit() -> None:
    registry = kernel_agent._NotebookRequestRegistry()

    for index in range(kernel_agent._COMPLETED_REQUEST_HISTORY_LIMIT):
        _complete_registry_request(registry, f"completed-{index}")

    assert all(
        registry.state(f"completed-{index}") == "completed"
        for index in range(kernel_agent._COMPLETED_REQUEST_HISTORY_LIMIT)
    )


def test_notebook_registry_evicts_only_the_oldest_entry_at_limit_plus_one() -> None:
    registry = kernel_agent._NotebookRequestRegistry()

    for index in range(kernel_agent._COMPLETED_REQUEST_HISTORY_LIMIT + 1):
        _complete_registry_request(registry, f"completed-{index}")

    assert registry.state("completed-0") == "unknown"
    assert all(
        registry.state(f"completed-{index}") == "completed"
        for index in range(1, kernel_agent._COMPLETED_REQUEST_HISTORY_LIMIT + 1)
    )


def test_notebook_registry_preserves_a_recently_observed_completed_entry_during_eviction() -> None:
    registry = kernel_agent._NotebookRequestRegistry()

    for index in range(kernel_agent._COMPLETED_REQUEST_HISTORY_LIMIT):
        _complete_registry_request(registry, f"completed-{index}")
    assert registry.cancel("completed-0") == "completed"

    _complete_registry_request(registry, f"completed-{kernel_agent._COMPLETED_REQUEST_HISTORY_LIMIT}")

    assert registry.state("completed-0") == "completed"
    assert registry.state("completed-1") == "unknown"
    assert registry.state(f"completed-{kernel_agent._COMPLETED_REQUEST_HISTORY_LIMIT}") == "completed"


@pytest.mark.parametrize(
    "duplicate_request",
    [
        pytest.param({"kind": "initialize"}, id="ordinary-envelope"),
        pytest.param(
            {"kind": "cancelRequest", "targetRequestId": "active-id"},
            id="cancellation-envelope",
        ),
    ],
)
def test_active_request_id_reuse_cannot_publish_or_suppress_the_original_response(
    monkeypatch: pytest.MonkeyPatch,
    duplicate_request: dict[str, Any],
) -> None:
    registry = kernel_agent._NotebookRequestRegistry()
    started = threading.Event()
    release = threading.Event()
    original_result: dict[str, Any] = {}
    cancellation_targets: list[str] = []
    original_cancel = registry.cancel

    def running_dispatch(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        started.set()
        assert release.wait(2)
        return {"kind": "initialized", "runtimeVersion": "authoritative-original"}

    def observe_cancellation(request_id: str) -> str:
        cancellation_targets.append(request_id)
        return original_cancel(request_id)

    monkeypatch.setattr(kernel_agent, "_request_registry", registry)
    monkeypatch.setattr(kernel_agent, "dispatch", running_dispatch)
    monkeypatch.setattr(registry, "cancel", observe_cancellation)

    def run_original() -> None:
        original_result.update(
            json.loads(kernel_agent.dispatch_json(_envelope({"kind": "initialize"}, request_id="active-id")))
        )

    thread = threading.Thread(target=run_original)
    thread.start()
    assert started.wait(1)
    try:
        with pytest.raises(
            kernel_agent._DuplicateActiveRequestIdError,
            match="requestId is already active in the notebook runtime",
        ):
            kernel_agent.dispatch_json(_envelope(duplicate_request, request_id="active-id"))
        assert registry.state("active-id") == "running"
        assert cancellation_targets == []
        assert original_result == {}
    finally:
        release.set()
        thread.join(2)

    assert thread.is_alive() is False
    assert original_result == {
        "protocolVersion": 5,
        "requestId": "active-id",
        "response": {"kind": "initialized", "runtimeVersion": "authoritative-original"},
    }
    assert registry.state("active-id") == "completed"


def test_cancel_request_prevents_queued_work_and_original_response_confirms_cancellation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = kernel_agent._NotebookRequestRegistry()
    start_attempted = threading.Event()
    release_start = threading.Event()
    queued_dispatched = threading.Event()
    results: dict[str, dict[str, Any]] = {}
    original_start = registry.start

    def controlled_start(request_id: str) -> bool:
        if request_id == "queued-request":
            start_attempted.set()
            assert release_start.wait(2)
        return original_start(request_id)

    def controlled_dispatch(
        _manager: SessionManager,
        _request: dict[str, Any],
        request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if request_id == "queued-request":
            queued_dispatched.set()
        return {"kind": "initialized", "runtimeVersion": "test"}

    monkeypatch.setattr(kernel_agent, "_request_registry", registry)
    monkeypatch.setattr(registry, "start", controlled_start)
    monkeypatch.setattr(kernel_agent, "dispatch", controlled_dispatch)

    def run(request_id: str) -> None:
        results[request_id] = json.loads(
            kernel_agent.dispatch_json(_envelope({"kind": "initialize"}, request_id=request_id))
        )

    queued_thread = threading.Thread(target=run, args=("queued-request",))
    queued_thread.start()
    assert start_attempted.wait(1)
    assert registry.state("queued-request") == "queued"

    try:
        for cancellation_id in ("cancel-queued", "cancel-queued-again"):
            cancellation = json.loads(
                kernel_agent.dispatch_json(
                    _envelope(
                        {"kind": "cancelRequest", "targetRequestId": "queued-request"},
                        request_id=cancellation_id,
                    )
                )
            )
            assert cancellation["response"] == {"kind": "cancelled", "targetRequestId": "queued-request"}
            assert registry.state(cancellation_id) == "completed"
        assert queued_dispatched.is_set() is False
    finally:
        release_start.set()

    queued_thread.join(2)
    assert queued_thread.is_alive() is False
    assert results["queued-request"]["response"] == {
        "kind": "cancelled",
        "targetRequestId": "queued-request",
    }
    assert queued_dispatched.is_set() is False

    after_completion = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {"kind": "cancelRequest", "targetRequestId": "queued-request"},
                request_id="cancel-completed-queued",
            )
        )
    )
    assert after_completion["response"] == {
        "kind": "error",
        "code": "cancellation_unavailable",
        "message": "The target request has already completed; its original correlated response remains authoritative.",
        "recoverable": True,
    }


def test_cancel_request_does_not_claim_to_interrupt_running_work_or_hide_late_completion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    registry = kernel_agent._NotebookRequestRegistry()
    started = threading.Event()
    release = threading.Event()
    result: dict[str, Any] = {}

    def running_dispatch(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        started.set()
        assert release.wait(2)
        return {"kind": "initialized", "runtimeVersion": "late-result"}

    monkeypatch.setattr(kernel_agent, "_request_registry", registry)
    monkeypatch.setattr(kernel_agent, "dispatch", running_dispatch)

    def run() -> None:
        result.update(
            json.loads(kernel_agent.dispatch_json(_envelope({"kind": "initialize"}, request_id="running-target")))
        )

    thread = threading.Thread(target=run)
    thread.start()
    assert started.wait(1)

    for cancellation_id in ("cancel-running", "cancel-running-again"):
        cancellation = json.loads(
            kernel_agent.dispatch_json(
                _envelope(
                    {"kind": "cancelRequest", "targetRequestId": "running-target"},
                    request_id=cancellation_id,
                )
            )
        )
        assert cancellation["response"] == {
            "kind": "error",
            "code": "cancellation_unavailable",
            "message": (
                "The target request is already running and cannot be interrupted; "
                "its original correlated response remains authoritative."
            ),
            "recoverable": True,
        }
        assert registry.state(cancellation_id) == "completed"

    release.set()
    thread.join(2)
    assert thread.is_alive() is False
    assert result["requestId"] == "running-target"
    assert result["response"] == {"kind": "initialized", "runtimeVersion": "late-result"}

    completed = json.loads(
        kernel_agent.dispatch_json(
            _envelope(
                {"kind": "cancelRequest", "targetRequestId": "running-target"},
                request_id="cancel-after-completion",
            )
        )
    )
    assert completed["response"]["kind"] == "error"
    assert completed["response"]["code"] == "cancellation_unavailable"
    assert "already completed" in completed["response"]["message"]


@pytest.mark.parametrize(
    ("first_request", "first_priority", "second_request", "second_priority"),
    [
        pytest.param(
            _view_request("getPage", "session-a", "first-view"),
            "interactive",
            _view_request("getPage", "session-b", "second-view"),
            "interactive",
            id="unrelated-sessions",
        ),
        pytest.param(
            _view_request("getSummary", "session", "profile-view"),
            "background",
            _view_request("getPage", "session", "page-view"),
            "interactive",
            id="interactive-read-reaches-priority-scheduler",
        ),
        pytest.param(
            _view_request("getSummary", "session", "summary-view"),
            "background",
            _view_request("getDatasetStats", "session", "stats-view"),
            "background",
            id="read-overlap-reaches-session-admission",
        ),
        pytest.param(
            _view_request("getSummary", "session", "close-wait-view"),
            "background",
            {"kind": "closeSession", "sessionId": "session", "revision": 0},
            "interactive",
            id="terminal-close-reaches-lifecycle-admission",
        ),
    ],
)
def test_notebook_registry_does_not_serialize_existing_dispatch_admission(
    monkeypatch: pytest.MonkeyPatch,
    first_request: dict[str, Any],
    first_priority: str,
    second_request: dict[str, Any],
    second_priority: str,
) -> None:
    registry = kernel_agent._NotebookRequestRegistry()
    first_started = threading.Event()
    release_first = threading.Event()
    second_started = threading.Event()
    results: dict[str, dict[str, Any]] = {}

    def concurrent_dispatch(
        _manager: SessionManager,
        _request: dict[str, Any],
        request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if request_id == "first-request":
            first_started.set()
            assert release_first.wait(2)
        else:
            second_started.set()
        return {"kind": "initialized", "runtimeVersion": request_id}

    monkeypatch.setattr(kernel_agent, "_request_registry", registry)
    monkeypatch.setattr(kernel_agent, "dispatch", concurrent_dispatch)

    def run(request_id: str, request: dict[str, Any], priority: str) -> None:
        results[request_id] = json.loads(
            kernel_agent.dispatch_json(_envelope(request, request_id=request_id, priority=priority))
        )

    first_thread = threading.Thread(
        target=run,
        args=("first-request", first_request, first_priority),
    )
    second_thread = threading.Thread(
        target=run,
        args=("second-request", second_request, second_priority),
    )
    first_thread.start()
    assert first_started.wait(1)
    second_thread.start()
    try:
        assert second_started.wait(1)
        second_thread.join(1)
        assert second_thread.is_alive() is False
        assert results["second-request"]["response"] == {
            "kind": "initialized",
            "runtimeVersion": "second-request",
        }
    finally:
        release_first.set()
        first_thread.join(2)
        second_thread.join(2)
    assert first_thread.is_alive() is False
    assert second_thread.is_alive() is False
    assert results["first-request"]["response"] == {
        "kind": "initialized",
        "runtimeVersion": "first-request",
    }


def test_kernel_redo_correlates_empty_stale_and_successful_attempts(tmp_path, monkeypatch) -> None:
    path = tmp_path / "kernel-redo.csv"
    source = "value\n1\n2\n"
    path.write_text(source)
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)

    def send(request: dict[str, Any], request_id: str) -> dict[str, Any]:
        result = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id=request_id)))
        assert result["requestId"] == request_id
        return result["response"]

    try:
        opened = send(
            {
                "kind": "openSession",
                "source": {"kind": "file", "path": str(path), "label": path.name},
                "backend": "pandas",
                "pageSize": 2,
                "columnOffset": 0,
                "columnLimit": 2,
            },
            "redo-open",
        )
        sid = opened["metadata"]["sessionId"]
        window = {"offset": 0, "limit": 2, "columnOffset": 0, "columnLimit": 2}
        request = {"kind": "redoStep", "sessionId": sid, "revision": 0, **window, "viewRequestId": "empty-attempt"}
        empty = send(request, "redo-empty")
        assert empty["code"] == "redo_unavailable" and empty["viewRequestId"] == "empty-attempt"
        assert empty["sessionId"] == sid
        step = {
            "id": "saved",
            "kind": "cloneColumn",
            "params": {"column": {"id": "c:source:0", "name": "value"}, "newName": "copy"},
        }
        send({"kind": "previewStep", "sessionId": sid, "revision": 0, **window, "step": step}, "redo-preview")
        applied = send({"kind": "applyDraft", "sessionId": sid, "revision": 1, **window}, "redo-apply")
        undone = send({"kind": "undoStep", "sessionId": sid, "revision": 2, **window}, "redo-undo")
        assert undone["metadata"]["canRedo"] is True
        stale = send({**request, "viewRequestId": "stale-attempt"}, "redo-stale")
        assert stale["code"] == "engine_error" and stale["viewRequestId"] == "stale-attempt"
        assert manager.sessions[sid].revision == 3 and manager.sessions[sid].undone_steps == [step]
        redone = send({**request, "revision": 3, "viewRequestId": "success-attempt"}, "redo-success")
        assert redone["action"] == "redo" and redone["viewRequestId"] == "success-attempt"
        assert redone["revision"] == 4 and redone["metadata"]["canRedo"] is False
        assert redone["page"] == applied["page"] and redone["code"] == applied["code"]
        assert path.read_text() == source
    finally:
        manager.close_all()


@pytest.mark.parametrize("failure", ["native-panic", "unformattable"])
def test_kernel_runtime_error_settles_preview_and_preserves_caller(
    monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    import polars as pl
    from polars.testing import assert_frame_equal

    import __main__

    frame = pl.DataFrame({"value": [2, 3]}).lazy()
    monkeypatch.setattr(__main__, "native_panic_frame", frame, raising=False)
    manager = SessionManager()
    registry = kernel_agent._NotebookRequestRegistry()
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    monkeypatch.setattr(kernel_agent, "_request_registry", registry)

    def send(request_id: str, request: dict[str, Any]) -> dict[str, Any]:
        result = json.loads(kernel_agent.dispatch_json(_envelope(request, request_id=request_id)))
        assert result["requestId"] == request_id
        return result["response"]

    window = {"offset": 0, "limit": 2, "columnOffset": 0, "columnLimit": 1}
    try:
        opened = send(
            "native-open",
            {
                "kind": "openSession",
                "source": {"kind": "notebookVariable", "variableName": "native_panic_frame", "label": "frame"},
                "backend": "polars",
                "mode": "editing",
                "pageSize": 2,
                "columnOffset": 0,
                "columnLimit": 1,
            },
        )
        assert opened["kind"] == "sessionOpened"
        session_id = opened["metadata"]["sessionId"]
        session = manager.sessions[session_id]
        committed = session.committed
        code = (
            "raise pl.exceptions.PanicException('native operation failed')"
            if failure == "native-panic"
            else (
                "class BadError(Exception):\n    def __str__(self):\n"
                "        raise self\nraise BadError('private-error')"
            )
        )
        failed = send(
            "native-preview",
            {
                "kind": "previewStep",
                "sessionId": session_id,
                "revision": 0,
                **window,
                "step": {
                    "id": "native-panic",
                    "kind": "customCode",
                    "params": {"code": code},
                },
            },
        )
        assert failed["kind"] == "error" and failed["code"] == "runtime_error"
        if failure == "native-panic":
            assert failed["message"] == "native operation failed"
        else:
            assert failed["message"] == "The runtime error message could not be formatted."
            assert "detail" not in failed
        assert registry.state("native-preview") == "completed"
        assert session.revision == 0 and session.plan == []
        assert session.committed is committed and session.draft_frame is None and session.draft_step is None
        page = send(
            "native-followup",
            {
                "kind": "getPage",
                "sessionId": session_id,
                "revision": 0,
                "viewRequestId": "native-view",
                "filterModel": EMPTY_FILTER,
                **window,
            },
        )
        assert page["kind"] == "page" and page["viewRequestId"] == "native-view"
        assert page["page"] == opened["page"] and page["metadata"]["steps"] == []
        assert __main__.native_panic_frame is frame
        assert_frame_equal(frame.collect(), pl.DataFrame({"value": [2, 3]}), check_exact=True)
        assert send("native-close", {"kind": "closeSession", "sessionId": session_id, "revision": 0}) == {
            "kind": "sessionClosed",
            "sessionId": session_id,
        }
        assert registry.state("native-close") == "completed" and manager.sessions == {}
    finally:
        manager.close_all()


@pytest.mark.parametrize(
    ("error_name", "public_binding"),
    [
        ("system-exit", "unchanged"),
        ("keyboard", "unchanged"),
        ("generator", "unchanged"),
        ("base", "unchanged"),
        ("lookalike", "unchanged"),
        ("keyboard", "base"),
        ("keyboard", "keyboard"),
        ("lookalike", "lookalike"),
        ("native", "absent"),
        ("native", "native-missing"),
        ("native", "lookalike"),
    ],
)
def test_kernel_native_panic_identity_preserves_lifecycle_exceptions(
    monkeypatch: pytest.MonkeyPatch, error_name: str, public_binding: str
) -> None:
    import sys

    import polars as pl

    lookalike = type("PanicException", (BaseException,), {"__module__": "pyo3_runtime"})
    classes = {
        "system-exit": SystemExit,
        "keyboard": KeyboardInterrupt,
        "generator": GeneratorExit,
        "base": BaseException,
        "lookalike": lookalike,
        "native": pl.exceptions.PanicException,
    }
    error = classes[error_name]("preserve this exact exception")
    if public_binding == "absent":
        monkeypatch.delattr(pl.exceptions, "PanicException")
    elif public_binding == "native-missing":
        monkeypatch.delitem(sys.modules, "polars._plr")
    elif public_binding != "unchanged":
        monkeypatch.setattr(pl.exceptions, "PanicException", classes[public_binding])

    def fail(
        _manager: SessionManager,
        _request: dict[str, Any],
        _request_id: str,
        _confirmed_view: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        raise error

    registry = kernel_agent._NotebookRequestRegistry()
    monkeypatch.setattr(kernel_agent, "_request_registry", registry)
    monkeypatch.setattr(kernel_agent, "dispatch", fail)
    with pytest.raises(type(error)) as caught:
        kernel_agent.dispatch_json(
            _envelope(_view_request("getPage", "unused", "lifecycle-view"), request_id="lifecycle")
        )
    assert caught.value is error
    assert registry.state("lifecycle") == "completed"
