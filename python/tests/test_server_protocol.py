from __future__ import annotations

import gc
import json
import subprocess
import sys
import threading
import weakref
from codecs import getincrementaldecoder
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager, suppress
from importlib.util import find_spec
from io import BytesIO, StringIO, TextIOWrapper
from pathlib import Path
from queue import Empty, Full, Queue
from time import monotonic
from typing import Any

import pytest

import openwrangler_runtime.protocol as runtime_protocol
import openwrangler_runtime.server as server
from openwrangler_runtime.engines import AmbiguousViewColumnError, EngineError
from openwrangler_runtime.response_framing import RECORD_SEPARATOR
from openwrangler_runtime.session import (
    PySparkConnectStateLostError,
    PySparkConnectUnavailableError,
    SessionCleanupError,
)
from openwrangler_runtime.session_source import LiveSourceInvalidatedError


class _PassthroughRequestScope:
    @contextmanager
    def request_scope(self, _request_id: str, _request: dict[str, Any]):
        yield


class _BinaryInput:
    def __init__(self, payload: bytes) -> None:
        self.buffer = BytesIO(payload)


class _ServerOutputPumps:
    def __init__(self, process: subprocess.Popen[str]) -> None:
        stdout = process.stdout
        stderr = process.stderr
        assert stdout is not None
        assert stderr is not None
        self._responses: Queue[str | BaseException | None] = Queue(maxsize=16)
        self._stderr_lock = threading.Lock()
        self._stderr_tail = ""
        self._stdout_error: BaseException | None = None
        self._stderr_error: BaseException | None = None

        def publish_stdout(value: str | BaseException | None) -> None:
            while True:
                try:
                    self._responses.put_nowait(value)
                    return
                except Full:
                    with suppress(Empty):
                        self._responses.get_nowait()

        def read_stdout() -> None:
            try:
                decoder = getincrementaldecoder(getattr(stdout, "encoding", None) or "utf-8")(errors="strict")
                binary = getattr(stdout, "buffer", None)
                pending = ""
                while True:
                    if binary is not None:
                        chunk = binary.read1(65_536)
                        if not chunk:
                            pending += decoder.decode(b"", final=True)
                            break
                        pending += decoder.decode(chunk)
                    else:
                        chunk = stdout.read(1)
                        if not chunk:
                            break
                        pending += chunk
                    while True:
                        separator = pending.find(RECORD_SEPARATOR)
                        if separator == -1:
                            break
                        frame = pending[:separator]
                        pending = pending[separator + 1 :]
                        if frame:
                            publish_stdout(frame)
                if pending:
                    publish_stdout(pending)
            except BaseException as error:  # pragma: no cover - defensive stream failure
                self._stdout_error = error
                publish_stdout(error)
            finally:
                publish_stdout(None)

        def drain_stderr() -> None:
            try:
                assert isinstance(stderr, TextIOWrapper)
                decoder = getincrementaldecoder(getattr(stderr, "encoding", None) or "utf-8")(errors="replace")
                while chunk := stderr.buffer.read1(4_096):
                    with self._stderr_lock:
                        self._stderr_tail = f"{self._stderr_tail}{decoder.decode(chunk)}"[-16_384:]
                final_text = decoder.decode(b"", final=True)
                if final_text:
                    with self._stderr_lock:
                        self._stderr_tail = f"{self._stderr_tail}{final_text}"[-16_384:]
            except BaseException as error:  # pragma: no cover - defensive stream failure
                self._stderr_error = error
                with self._stderr_lock:
                    self._stderr_tail = f"{self._stderr_tail}\nStderr pump failed: {error}"[-16_384:]

        self._stdout_thread = threading.Thread(target=read_stdout, daemon=True)
        self._stderr_thread = threading.Thread(target=drain_stderr, daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()

    def stderr_tail(self) -> str:
        with self._stderr_lock:
            return self._stderr_tail

    def read_response(self, timeout: float = 60.0) -> dict[str, Any]:
        try:
            value = self._responses.get(timeout=timeout)
        except Empty as error:
            raise TimeoutError(
                f"Runtime server did not answer within {timeout:g} seconds.\n{self.stderr_tail()}"
            ) from error
        if isinstance(value, BaseException):
            raise value
        if value is None:
            raise AssertionError(f"Runtime server closed stdout before responding.\n{self.stderr_tail()}")
        try:
            return json.loads(value)
        except json.JSONDecodeError as error:
            raise AssertionError(f"Runtime server returned malformed JSON.\n{self.stderr_tail()}") from error

    def join(self, timeout: float = 5.0) -> None:
        self._stdout_thread.join(timeout)
        self._stderr_thread.join(timeout)
        if self._stdout_thread.is_alive() or self._stderr_thread.is_alive():
            raise AssertionError("Runtime server output pumps did not stop after process termination.")
        if self._stdout_error is not None:
            raise AssertionError("Runtime server stdout pump failed.") from self._stdout_error
        if self._stderr_error is not None:
            raise AssertionError("Runtime server stderr pump failed.") from self._stderr_error


def _send_server_envelope(
    process: subprocess.Popen[str],
    output: _ServerOutputPumps,
    envelope: dict[str, Any],
    *,
    timeout: float,
) -> dict[str, Any]:
    assert process.stdin is not None
    process.stdin.write(f"{json.dumps(envelope)}{RECORD_SEPARATOR}")
    process.stdin.flush()
    return output.read_response(timeout)


def _send_server_request(
    process: subprocess.Popen[str],
    output: _ServerOutputPumps,
    request_id: str,
    request: dict[str, Any],
    *,
    timeout: float,
) -> dict[str, Any]:
    envelope = {
        "protocolVersion": 5,
        "requestId": request_id,
        "priority": "interactive",
        "request": request,
    }
    response = _send_server_envelope(process, output, envelope, timeout=timeout)
    assert response["protocolVersion"] == 5
    assert response["requestId"] == request_id
    return response["response"]


def _join_and_close_server_output(process: subprocess.Popen[str], output: _ServerOutputPumps) -> None:
    try:
        output.join()
    finally:
        if process.stdout is not None:
            process.stdout.close()
        if process.stderr is not None:
            process.stderr.close()


def test_stdio_server_frames_protocol_v5_responses() -> None:
    requests = [
        {
            "protocolVersion": 5,
            "requestId": "initialize",
            "priority": "interactive",
            "request": {"kind": "initialize"},
        },
        {
            "protocolVersion": 5,
            "requestId": "missing-session",
            "priority": "interactive",
            "request": {
                "kind": "getPage",
                "sessionId": "missing",
                "revision": 0,
                "viewRequestId": "view-missing",
                "offset": 0,
                "limit": 20,
                "columnOffset": 0,
                "columnLimit": 64,
                "filterModel": {"logic": "and", "filters": [], "sort": []},
            },
        },
        {
            "protocolVersion": 2,
            "requestId": "invalid",
            "priority": "interactive",
            "request": {"kind": "initialize"},
        },
        {
            "protocolVersion": 5,
            "requestId": "missing-close",
            "priority": "interactive",
            "request": {
                "kind": "closeSession",
                "sessionId": "missing-close-candidate",
                "revision": 0,
            },
        },
    ]
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    responses: dict[str, Any] = {}
    return_code: int | None = None
    try:
        for request in requests:
            response = _send_server_envelope(process, output, request, timeout=30.0)
            responses[response["requestId"]] = response
        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)

    assert return_code == 0, output.stderr_tail()

    assert responses["initialize"]["protocolVersion"] == 5
    assert responses["initialize"]["response"]["kind"] == "initialized"
    assert responses["invalid"]["response"]["code"] == "invalid_request"
    assert responses["missing-session"]["response"] == {
        "kind": "error",
        "code": "unknown_session",
        "message": "Unknown session: missing",
        "recoverable": True,
        "sessionId": "missing",
        "viewRequestId": "view-missing",
    }
    assert responses["missing-close"]["response"] == {
        "kind": "error",
        "code": "unknown_session",
        "message": "Unknown session: missing-close-candidate",
        "recoverable": True,
        "sessionId": "missing-close-candidate",
    }


def test_stdio_confirmed_view_reaches_native_mutation_before_preview(tmp_path: Path) -> None:
    path = tmp_path / "confirmed-stdio-view.csv"
    source = "name,value\na,1\nb,2\nc,3\n"
    path.write_text(source)
    empty = {"logic": "and", "filters": [], "sort": []}
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)

    def send(request, request_id, confirmed=None):
        envelope = {"protocolVersion": 5, "requestId": request_id, "priority": "interactive", "request": request}
        if confirmed is not None:
            envelope["confirmedView"] = confirmed
        response = _send_server_envelope(process, output, envelope, timeout=30.0)["response"]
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
        base = {"sessionId": sid, "offset": 0, "limit": 10, "columnOffset": 0, "columnLimit": 2}
        stale = send(
            {
                **base,
                "kind": "getPage",
                "revision": 0,
                "viewRequestId": "unaccepted-sort",
                "filterModel": {**empty, "sort": [{"column": "value", "direction": "desc", "nulls": "last"}]},
            },
            "unaccepted-sort",
            {"filterModel": empty, "viewChangeEpoch": 0},
        )
        assert [row["values"][1]["raw"] for row in stale["page"]["rows"]] == [3, 2, 1]
        step = {
            "id": "rename",
            "kind": "renameColumn",
            "params": {"column": {"id": "c:source:0", "name": "name"}, "newName": "label"},
        }
        preview = send(
            {**base, "kind": "previewStep", "revision": 0, "step": step},
            "confirmed-preview",
            {"filterModel": empty, "viewChangeEpoch": 7},
        )
        assert preview["kind"] == "stepPreview"
        assert [row["values"] for row in preview["page"]["rows"]] == [row["values"] for row in opened["page"]["rows"]]
        discarded = send(
            {**base, "kind": "discardDraft", "revision": 1},
            "confirmed-discard",
            {"filterModel": empty, "viewChangeEpoch": 7},
        )
        assert discarded["page"] == opened["page"]
        assert (
            send({"kind": "closeSession", "sessionId": sid, "revision": 2}, "confirmed-close")["kind"]
            == "sessionClosed"
        )
        assert process.stdin is not None
        process.stdin.close()
        assert process.wait(timeout=10) == 0, output.stderr_tail()
        assert path.read_text() == source
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)


def test_stdio_server_opens_polars_then_pandas_in_one_process(tmp_path: Path) -> None:
    if find_spec("polars") is None or find_spec("pandas") is None:
        pytest.skip("The mixed-engine server regression requires both Polars and Pandas.")
    csv_path = tmp_path / "first.csv"
    tsv_path = tmp_path / "second.tsv"
    csv_path.write_text("city,value\nBerlin,12\nParis,7\n", encoding="utf-8")
    tsv_path.write_text("city\tvalue\nRome\t4\nMadrid\t9\n", encoding="utf-8")
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    return_code: int | None = None
    try:
        for backend, source_path, session_id in (
            ("polars", csv_path, "mixed-engine-polars"),
            ("pandas", tsv_path, "mixed-engine-pandas"),
        ):
            response = _send_server_request(
                process,
                output,
                f"open-{backend}",
                {
                    "kind": "openSession",
                    "source": {"kind": "file", "label": source_path.name, "path": str(source_path)},
                    "requestedSessionId": session_id,
                    "backend": backend,
                    "mode": "editing",
                    "pageSize": 20,
                    "columnOffset": 0,
                    "columnLimit": 16,
                },
                timeout=60.0,
            )
            assert response["kind"] == "sessionOpened", response
            assert response["metadata"]["sessionId"] == session_id
            assert response["metadata"]["backend"] == backend

        for backend, session_id in (
            ("polars", "mixed-engine-polars"),
            ("pandas", "mixed-engine-pandas"),
        ):
            response = _send_server_request(
                process,
                output,
                f"close-{backend}",
                {"kind": "closeSession", "sessionId": session_id, "revision": 0},
                timeout=30.0,
            )
            assert response == {"kind": "sessionClosed", "sessionId": session_id}

        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)

    assert return_code == 0, output.stderr_tail()


def test_stdio_opaque_operand_refusal_keeps_the_same_process_usable(tmp_path: Path) -> None:
    path = tmp_path / "opaque-operand.csv"
    source = "value\n1\n3\n"
    path.write_text(source, encoding="utf-8")
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    return_code: int | None = None
    try:
        opened = _send_server_request(
            process,
            output,
            "opaque-open",
            {
                "kind": "openSession",
                "source": {"kind": "file", "label": path.name, "path": str(path)},
                "backend": "pandas",
                "pageSize": 20,
                "columnOffset": 0,
                "columnLimit": 1,
            },
            timeout=60.0,
        )
        assert opened["kind"] == "sessionOpened"
        session_id = opened["metadata"]["sessionId"]
        valid = {
            "kind": "getPage",
            "sessionId": session_id,
            "revision": 0,
            "viewRequestId": "opaque-recovery",
            "offset": 0,
            "limit": 20,
            "columnOffset": 0,
            "columnLimit": 1,
            "filterModel": {"filters": [], "sort": []},
        }
        deep: object = 0
        for _ in range(129):
            deep = [deep]
        for index, value in enumerate([deep, {"nested": float("nan")}, 10**309, {"\ud800": 0}]):
            request = {
                **valid,
                "viewRequestId": "opaque-invalid",
                "filterModel": {
                    "filters": [
                        {
                            "column": "value",
                            "type": "integer",
                            "predicates": [{"kind": "predicate", "operator": "isNotNull", "value": value}],
                        }
                    ],
                    "sort": [],
                },
            }
            refused = _send_server_request(process, output, f"opaque-invalid-{index}", request, timeout=30.0)
            assert refused["kind"] == "error" and refused["code"] == "invalid_request"
            assert refused["viewRequestId"] == "opaque-invalid"
            recovered = _send_server_request(process, output, f"opaque-valid-{index}", valid, timeout=30.0)
            assert recovered["page"] == opened["page"]
            assert process.poll() is None
        closed = _send_server_request(
            process,
            output,
            "opaque-close",
            {
                "kind": "closeSession",
                "sessionId": session_id,
                "revision": 0,
            },
            timeout=30.0,
        )
        assert closed == {"kind": "sessionClosed", "sessionId": session_id}
        assert path.read_text(encoding="utf-8") == source
        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)
    assert return_code == 0, output.stderr_tail()
    assert output.stderr_tail() == ""


def test_stdio_request_session_options_refuse_and_keep_the_same_process_usable(tmp_path: Path) -> None:
    path = tmp_path / "session-options.csv"
    source = "value\n1\n3\n"
    path.write_text(source, encoding="utf-8")
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    return_code: int | None = None
    try:
        open_request = {
            "kind": "openSession",
            "source": {"kind": "file", "label": path.name, "path": str(path)},
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 1,
        }
        # Omitted backend/mode remain valid and use the runtime's native defaults.
        opened = _send_server_request(process, output, "options-open", open_request, timeout=60.0)
        assert opened["kind"] == "sessionOpened"
        session_id = opened["metadata"]["sessionId"]
        valid = {
            "kind": "getPage",
            "sessionId": session_id,
            "revision": 0,
            "viewRequestId": "options-recovery",
            "offset": 0,
            "limit": 20,
            "columnOffset": 0,
            "columnLimit": 1,
            "filterModel": {"filters": [], "sort": []},
        }
        for field in ("priority", "backend", "mode", "cloneFrom"):
            envelope: dict[str, Any] = {
                "protocolVersion": 5,
                "requestId": f"invalid-option-{field}",
                "priority": "interactive",
                "request": dict(open_request),
            }
            if field == "priority":
                envelope["priority"] = []
            else:
                envelope["request"][field] = None
            refused = _send_server_envelope(process, output, envelope, timeout=30.0)
            assert refused["requestId"] == envelope["requestId"]
            assert refused["response"]["kind"] == "error" and refused["response"]["code"] == "invalid_request"
            assert refused["response"]["recoverable"] is False
            assert "detail" not in refused["response"]
            recovered = _send_server_request(process, output, f"valid-option-{field}", valid, timeout=30.0)
            assert recovered["page"] == opened["page"]
            assert recovered["metadata"] == opened["metadata"]
            assert process.poll() is None
        closed = _send_server_request(
            process,
            output,
            "options-close",
            {"kind": "closeSession", "sessionId": session_id, "revision": 0},
            timeout=30.0,
        )
        assert closed == {"kind": "sessionClosed", "sessionId": session_id}
        assert path.read_text(encoding="utf-8") == source
        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)
    assert return_code == 0, output.stderr_tail()
    assert output.stderr_tail() == ""


def test_stdio_custom_output_cannot_impersonate_protocol_under_concurrent_native_steps(tmp_path: Path) -> None:
    required_modules = ("pandas", "polars", "duckdb")
    if any(find_spec(module_name) is None for module_name in required_modules):
        pytest.skip("The custom-output stdio regression requires Pandas, Polars, and DuckDB.")

    source_path = tmp_path / "custom-output.csv"
    source_path.write_text("value,label\n1,alpha\n2,beta\n", encoding="utf-8")
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    return_code: int | None = None
    revisions: dict[str, int] = {}

    def envelope(request_id: str, request: dict[str, Any]) -> dict[str, Any]:
        return {
            "protocolVersion": 5,
            "requestId": request_id,
            "priority": "interactive",
            "request": request,
        }

    def send_concurrent(requests: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
        assert process.stdin is not None
        for request in requests:
            process.stdin.write(f"{json.dumps(request)}{RECORD_SEPARATOR}")
        process.stdin.flush()
        responses = [output.read_response(timeout=60.0) for _request in requests]
        assert {response["requestId"] for response in responses} == {request["requestId"] for request in requests}
        return {response["requestId"]: response["response"] for response in responses}

    try:
        for backend in required_modules:
            session_id = f"custom-output-{backend}"
            opened = _send_server_request(
                process,
                output,
                f"open-{backend}",
                {
                    "kind": "openSession",
                    "source": {"kind": "file", "label": source_path.name, "path": str(source_path)},
                    "requestedSessionId": session_id,
                    "backend": backend,
                    "mode": "editing",
                    "pageSize": 20,
                    "columnOffset": 0,
                    "columnLimit": 16,
                },
                timeout=60.0,
            )
            assert opened["kind"] == "sessionOpened", opened
            revisions[backend] = opened["metadata"]["revision"]

        transform_lines = {
            "pandas": "df.iloc[0, 0] = 999\nresult = df",
            "polars": "result = df.with_columns(pl.lit(999).alias('value'))",
            "duckdb": "result = df.project('999 AS value, label')",
        }
        success_requests = []
        for backend in required_modules:
            code = (
                "import sys, time\n"
                'print(\'{"protocolVersion":5,"requestId":"forged",'
                '"response":{"kind":"initialized"}}\')\n'
                "sys.stdout.write('oversized-no-newline-' + ('x' * 1000000))\n"
                "sys.stdout.buffer.write(b'buffered-no-newline')\n"
                f"sys.stderr.write('{backend}-stderr-sentinel')\n"
                "time.sleep(0.25)\n"
                f"{transform_lines[backend]}"
            )
            success_requests.append(
                envelope(
                    f"preview-success-{backend}",
                    {
                        "kind": "previewStep",
                        "sessionId": f"custom-output-{backend}",
                        "revision": revisions[backend],
                        "step": {
                            "id": f"custom-success-{backend}",
                            "kind": "customCode",
                            "params": {"code": code},
                        },
                        "offset": 0,
                        "limit": 20,
                        "columnOffset": 0,
                        "columnLimit": 16,
                    },
                )
            )

        successful = send_concurrent(success_requests)
        for backend in required_modules:
            response = successful[f"preview-success-{backend}"]
            assert response["kind"] == "stepPreview", response
            revisions[backend] = response["revision"]

        for backend in required_modules:
            discarded = _send_server_request(
                process,
                output,
                f"discard-{backend}",
                {
                    "kind": "discardDraft",
                    "sessionId": f"custom-output-{backend}",
                    "revision": revisions[backend],
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 16,
                },
                timeout=30.0,
            )
            assert discarded["kind"] == "planUpdated", discarded
            revisions[backend] = discarded["revision"]
            assert discarded["page"]["rows"][0]["values"][0]["display"] == "1"

        failure_requests = []
        for backend in required_modules:
            failure_requests.append(
                envelope(
                    f"preview-failure-{backend}",
                    {
                        "kind": "previewStep",
                        "sessionId": f"custom-output-{backend}",
                        "revision": revisions[backend],
                        "step": {
                            "id": f"custom-failure-{backend}",
                            "kind": "customCode",
                            "params": {
                                "code": (
                                    "import sys\n"
                                    "print('password=captured-stdout-secret')\n"
                                    "sys.stderr.write('Authorization: Bearer captured-stderr-secret')\n"
                                    "raise ValueError('token=exception-secret')"
                                )
                            },
                        },
                        "offset": 0,
                        "limit": 20,
                        "columnOffset": 0,
                        "columnLimit": 16,
                    },
                )
            )

        failures = send_concurrent(failure_requests)
        for backend in required_modules:
            response = failures[f"preview-failure-{backend}"]
            assert response["kind"] == "error", response
            assert response["code"] == "engine_error"
            serialized = json.dumps(response)
            assert "captured-stdout-secret" not in serialized
            assert "captured-stderr-secret" not in serialized
            assert "exception-secret" not in serialized
            assert "<redacted>" in serialized

            follow_up = _send_server_request(
                process,
                output,
                f"follow-up-{backend}",
                {
                    "kind": "getPage",
                    "sessionId": f"custom-output-{backend}",
                    "revision": revisions[backend],
                    "viewRequestId": f"follow-up-view-{backend}",
                    "offset": 0,
                    "limit": 20,
                    "columnOffset": 0,
                    "columnLimit": 16,
                    "filterModel": {"logic": "and", "filters": [], "sort": []},
                },
                timeout=30.0,
            )
            assert follow_up["kind"] == "page", follow_up
            assert follow_up["viewRequestId"] == f"follow-up-view-{backend}"
            assert follow_up["page"]["rows"][0]["values"][0]["display"] == "1"

        for backend in required_modules:
            closed = _send_server_request(
                process,
                output,
                f"close-{backend}",
                {
                    "kind": "closeSession",
                    "sessionId": f"custom-output-{backend}",
                    "revision": revisions[backend],
                },
                timeout=30.0,
            )
            assert closed == {"kind": "sessionClosed", "sessionId": f"custom-output-{backend}"}

        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)

    assert return_code == 0, output.stderr_tail()
    assert "forged" not in output.stderr_tail()
    assert "oversized-no-newline" not in output.stderr_tail()
    assert "stderr-sentinel" not in output.stderr_tail()
    assert "captured-stdout-secret" not in output.stderr_tail()
    assert "captured-stderr-secret" not in output.stderr_tail()


def test_stdio_server_opens_polars_excel_in_a_fresh_process(tmp_path: Path) -> None:
    required_modules = ("polars", "fastexcel", "openpyxl")
    if any(find_spec(module_name) is None for module_name in required_modules):
        pytest.skip("The Polars Excel server regression requires Polars, fastexcel, and openpyxl.")
    from openpyxl import Workbook

    workbook_path = tmp_path / "native-reader.xlsx"
    workbook = Workbook()
    worksheet = workbook.active
    assert worksheet is not None
    worksheet.title = "Sales"
    worksheet.append(["city", "sales"])
    worksheet.append(["Berlin", 12])
    worksheet.append(["Paris", 7])
    workbook.save(workbook_path)

    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    return_code: int | None = None
    try:
        response = _send_server_request(
            process,
            output,
            "open-polars-excel",
            {
                "kind": "openSession",
                "source": {"kind": "file", "label": workbook_path.name, "path": str(workbook_path)},
                "requestedSessionId": "polars-excel",
                "backend": "polars",
                "mode": "editing",
                "pageSize": 20,
                "columnOffset": 0,
                "columnLimit": 16,
            },
            timeout=60.0,
        )
        assert response["kind"] == "sessionOpened", response
        assert response["metadata"]["sessionId"] == "polars-excel"
        assert response["metadata"]["backend"] == "polars"
        assert response["metadata"]["shape"] == {"rows": 2, "columns": 2}

        response = _send_server_request(
            process,
            output,
            "close-polars-excel",
            {"kind": "closeSession", "sessionId": "polars-excel", "revision": 0},
            timeout=30.0,
        )
        assert response == {"kind": "sessionClosed", "sessionId": "polars-excel"}

        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)

    assert return_code == 0, output.stderr_tail()


def test_stdio_database_open_does_not_attempt_optional_dataframe_imports(tmp_path: Path) -> None:
    duckdb = pytest.importorskip("duckdb")
    path = tmp_path / "cold.duckdb"
    table = "records '\"\\ -- table"
    sources = [
        ("selected '\"\\ /* schema */", [("selected-one", 7), ("selected-two", 11), ("selected-three", 9)]),
        ("decoy '\"\\ -- schema", [("decoy", 99)]),
    ]

    def identifier(name: str) -> str:
        return '"' + name.replace('"', '""') + '"'

    with duckdb.connect(str(path)) as connection:
        for schema, rows in sources:
            connection.execute(f"CREATE SCHEMA {identifier(schema)}")
            connection.execute(f"CREATE TABLE {identifier(schema)}.{identifier(table)} (label VARCHAR, value INTEGER)")
            connection.executemany(f"INSERT INTO {identifier(schema)}.{identifier(table)} VALUES (?, ?)", rows)
    before = path.read_bytes()
    program = "\n".join(
        [
            "import importlib.abc, json, sys, threading",
            "optional = {'pandas', 'numpy', 'pyarrow'}",
            "assert not optional.intersection(sys.modules)",
            "attempts = set()",
            "class ObserveOptionalImports(importlib.abc.MetaPathFinder):",
            "    def find_spec(self, fullname, path=None, target=None):",
            "        root = fullname.partition('.')[0]",
            "        if root in optional:",
            "            attempts.add((root, threading.current_thread().name))",
            # Block the native import itself; DuckDB may swallow ImportError,
            # so the parent separately asserts that no attempt was recorded.
            "            raise ModuleNotFoundError('Optional dataframe import blocked by test')",
            "sys.meta_path.insert(0, ObserveOptionalImports())",
            "from openwrangler_runtime.server import main",
            "try:",
            "    result = main()",
            "finally:",
            "    print(json.dumps(sorted(attempts)), file=sys.stderr, flush=True)",
            "raise SystemExit(result)",
        ]
    )
    process = subprocess.Popen(
        [sys.executable, "-B", "-s", "-c", program],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    return_code: int | None = None
    try:
        for ordinal, (schema, expected_rows) in enumerate(sources):
            session_id = f"cold-database-{ordinal}"
            opened = _send_server_request(
                process,
                output,
                f"open-{ordinal}",
                {
                    "kind": "openSession",
                    "source": {
                        "kind": "file",
                        "path": str(path),
                        "label": path.name,
                        "importOptions": {"duckdbSchema": schema, "duckdbTable": table},
                    },
                    "backend": "duckdb",
                    "mode": "viewing",
                    "requestedSessionId": session_id,
                    "pageSize": 20,
                    "columnOffset": 0,
                    "columnLimit": 16,
                },
                timeout=30.0,
            )
            assert opened["kind"] == "sessionOpened", opened
            assert opened["metadata"]["mode"] == "viewing"
            assert opened["metadata"]["shape"] == {"rows": len(expected_rows), "columns": 2}
            assert [[cell["display"] for cell in row["values"]] for row in opened["page"]["rows"]] == [
                [label, str(value)] for label, value in expected_rows
            ]
            closed = _send_server_request(
                process,
                output,
                f"close-{ordinal}",
                {"kind": "closeSession", "sessionId": session_id, "revision": 0},
                timeout=30.0,
            )
            assert closed == {"kind": "sessionClosed", "sessionId": session_id}
        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)
    assert return_code == 0, output.stderr_tail()
    assert path.read_bytes() == before
    assert json.loads(output.stderr_tail()) == [], "A cold database open attempted optional dataframe imports."


def test_stdio_server_prepares_backend_on_reader_thread_before_dispatch(monkeypatch) -> None:
    reader_thread = threading.current_thread()
    dispatched = threading.Event()

    class TrackingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.prepare_thread: threading.Thread | None = None
            self.dispatch_thread: threading.Thread | None = None

        def prepare_backend(self, source: dict[str, Any], backend: str | None) -> None:
            assert source["path"] == "sample.csv"
            assert backend == "pandas"
            self.prepare_thread = threading.current_thread()

        def open_session(self, *_args: Any) -> dict[str, Any]:
            self.dispatch_thread = threading.current_thread()
            dispatched.set()
            return {"kind": "sessionOpened"}

        def close_all(self) -> None:
            return None

    manager = TrackingManager()
    envelope = {
        "protocolVersion": 5,
        "requestId": "main-thread-prepare",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": {"kind": "file", "label": "sample.csv", "path": "sample.csv"},
            "backend": "pandas",
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 16,
        },
    }

    def input_lines():
        yield f"{json.dumps(envelope)}{RECORD_SEPARATOR}"
        assert dispatched.wait(5)

    output = StringIO()
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", input_lines())
    monkeypatch.setattr(server.sys, "stdout", output)

    server.main()

    response = json.loads(output.getvalue().removesuffix(RECORD_SEPARATOR))
    assert response["requestId"] == "main-thread-prepare"
    assert response["response"]["kind"] == "sessionOpened"
    assert manager.prepare_thread is reader_thread
    assert manager.dispatch_thread is not None
    assert manager.dispatch_thread is not reader_thread


def test_stdio_server_reports_backend_preparation_failure(monkeypatch) -> None:
    class FailingManager(_PassthroughRequestScope):
        def prepare_backend(self, _source: dict[str, Any], _backend: str | None) -> None:
            raise EngineError("native import failed")

        def close_all(self) -> None:
            return None

    envelope = {
        "protocolVersion": 5,
        "requestId": "prepare-failed",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": {"kind": "file", "label": "sample.csv", "path": "sample.csv"},
            "backend": "pandas",
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 16,
        },
    }
    output = StringIO()
    monkeypatch.setattr(server, "SessionManager", FailingManager)
    monkeypatch.setattr(server.sys, "stdin", StringIO(f"{json.dumps(envelope)}{RECORD_SEPARATOR}"))
    monkeypatch.setattr(server.sys, "stdout", output)

    server.main()

    response = json.loads(output.getvalue().removesuffix(RECORD_SEPARATOR))
    assert response["requestId"] == "prepare-failed"
    assert response["response"]["kind"] == "error"
    assert response["response"]["code"] == "engine_error"
    assert response["response"]["message"] == "native import failed"


def test_stdio_server_reports_ambiguous_view_columns_without_retaining_failed_work(monkeypatch) -> None:
    class CapturedResult:
        pass

    captured_refs: list[weakref.ReferenceType[CapturedResult]] = []
    close_calls = 0

    class AmbiguousManager(_PassthroughRequestScope):
        def get_page(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
            captured_result = CapturedResult()
            captured_refs.append(weakref.ref(captured_result))
            raise AmbiguousViewColumnError("two Pandas columns share the displayed name '7'")

        def close_all(self) -> None:
            nonlocal close_calls
            close_calls += 1

    response_written = threading.Event()
    pending_removed = threading.Event()
    executors: list[ThreadPoolExecutor] = []
    original_release = server._release_live_request

    def create_executor(**kwargs: Any) -> ThreadPoolExecutor:
        executor = ThreadPoolExecutor(**kwargs)
        executors.append(executor)
        return executor

    def release_pending(pending, live_priorities, live_counts, pending_lock, request_id) -> None:
        original_release(pending, live_priorities, live_counts, pending_lock, request_id)
        assert request_id not in pending
        pending_removed.set()

    class SignallingOutput(StringIO):
        def write(self, value: str) -> int:
            result = super().write(value)
            if value.endswith(RECORD_SEPARATOR):
                response_written.set()
            return result

    envelope = {
        "protocolVersion": 5,
        "requestId": "ambiguous-page",
        "priority": "interactive",
        "request": {
            "kind": "getPage",
            "sessionId": "session",
            "revision": 0,
            "viewRequestId": "view-ambiguous",
            "offset": 0,
            "limit": 20,
            "columnOffset": 0,
            "columnLimit": 64,
            "filterModel": {"filters": [], "sort": []},
        },
    }

    def input_lines():
        yield f"{json.dumps(envelope)}{RECORD_SEPARATOR}"
        assert response_written.wait(5)
        assert pending_removed.wait(5)
        # The same single worker runs this only after its completion callback
        # returns, without replacing the input loop's most recent Future.
        assert executors[0].submit(lambda: None).result(timeout=5) is None
        gc.collect()
        assert len(captured_refs) == 1 and captured_refs[0]() is None

    output = SignallingOutput()
    monkeypatch.setattr(server, "SessionManager", AmbiguousManager)
    monkeypatch.setattr(server, "INTERACTIVE_WORKERS", 1)
    monkeypatch.setattr(server, "ThreadPoolExecutor", create_executor)
    monkeypatch.setattr(server, "_release_live_request", release_pending)
    monkeypatch.setattr(server.sys, "stdin", input_lines())
    monkeypatch.setattr(server.sys, "stdout", output)

    try:
        assert server.main() == 0
    finally:
        for executor in executors:
            executor.shutdown(wait=True, cancel_futures=True)
    assert close_calls == 1

    response = json.loads(output.getvalue().removesuffix(RECORD_SEPARATOR))
    assert response == {
        "protocolVersion": 5,
        "requestId": "ambiguous-page",
        "response": {
            "kind": "error",
            "code": "ambiguous_view_column",
            "message": "two Pandas columns share the displayed name '7'",
            "recoverable": True,
            "viewRequestId": "view-ambiguous",
        },
    }


@pytest.mark.parametrize(
    ("request_payload", "error", "expected_response"),
    [
        (
            {
                "kind": "getPage",
                "sessionId": "spark-session",
                "revision": 0,
                "viewRequestId": "view-live-source",
                "offset": 0,
                "limit": 20,
                "columnOffset": 0,
                "columnLimit": 64,
                "filterModel": {"filters": [], "sort": []},
            },
            LiveSourceInvalidatedError("spark-session", "The live PySpark dataframe was replaced."),
            {
                "kind": "error",
                "code": "live_source_invalidated",
                "message": "The live PySpark dataframe was replaced.",
                "recoverable": True,
                "sessionId": "spark-session",
                "viewRequestId": "view-live-source",
            },
        ),
        (
            {
                "kind": "getPage",
                "sessionId": "spark-session",
                "revision": 0,
                "viewRequestId": "view-spark-connect-unavailable",
                "offset": 0,
                "limit": 20,
                "columnOffset": 0,
                "columnLimit": 64,
                "filterModel": {"filters": [], "sort": []},
            },
            PySparkConnectUnavailableError(
                "spark-session",
                "Spark Connect is temporarily unavailable.",
            ),
            {
                "kind": "error",
                "code": "pyspark_connect_unavailable",
                "message": "Spark Connect is temporarily unavailable.",
                "recoverable": True,
                "sessionId": "spark-session",
                "viewRequestId": "view-spark-connect-unavailable",
            },
        ),
        (
            {
                "kind": "getPage",
                "sessionId": "spark-session",
                "revision": 0,
                "viewRequestId": "view-spark-connect-state-lost",
                "offset": 0,
                "limit": 20,
                "columnOffset": 0,
                "columnLimit": 64,
                "filterModel": {"filters": [], "sort": []},
            },
            PySparkConnectStateLostError(
                "spark-session",
                "The Spark Connect dataframe no longer exists.",
            ),
            {
                "kind": "error",
                "code": "pyspark_connect_state_lost",
                "message": "The Spark Connect dataframe no longer exists.",
                "recoverable": True,
                "sessionId": "spark-session",
                "viewRequestId": "view-spark-connect-state-lost",
            },
        ),
        (
            {"kind": "closeSession", "sessionId": "cleanup-session", "revision": 0},
            SessionCleanupError("cleanup-session", "Could not release the Spark cache."),
            {
                "kind": "error",
                "code": "session_cleanup_failed",
                "message": "Could not release the Spark cache.",
                "recoverable": False,
                "sessionId": "cleanup-session",
            },
        ),
    ],
    ids=("live-source", "spark-connect-unavailable", "spark-connect-state-lost", "terminal-cleanup"),
)
def test_stdio_server_preserves_correlated_live_session_errors(
    monkeypatch: pytest.MonkeyPatch,
    request_payload: dict[str, Any],
    error: Exception,
    expected_response: dict[str, Any],
) -> None:
    class FailingManager(_PassthroughRequestScope):
        def get_page(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
            raise error

        def close_session(self, *_args: Any) -> dict[str, Any]:
            raise error

        def close_all(self) -> None:
            return None

    response_written = threading.Event()

    class SignallingOutput(StringIO):
        def write(self, value: str) -> int:
            result = super().write(value)
            if value.endswith(RECORD_SEPARATOR):
                response_written.set()
            return result

    envelope = {
        "protocolVersion": 5,
        "requestId": "correlated-live-session-error",
        "priority": "interactive",
        "request": request_payload,
    }

    def input_lines():
        yield f"{json.dumps(envelope)}{RECORD_SEPARATOR}"
        assert response_written.wait(5)

    output = SignallingOutput()
    monkeypatch.setattr(server, "SessionManager", FailingManager)
    monkeypatch.setattr(server.sys, "stdin", input_lines())
    monkeypatch.setattr(server.sys, "stdout", output)

    server.main()

    assert json.loads(output.getvalue().removesuffix(RECORD_SEPARATOR)) == {
        "protocolVersion": 5,
        "requestId": "correlated-live-session-error",
        "response": expected_response,
    }


def test_stdio_server_closes_all_sessions_when_input_ends(monkeypatch) -> None:
    class TrackingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.closed = False

        def close_all(self) -> None:
            self.closed = True

    manager = TrackingManager()
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", StringIO(""))

    server.main()

    assert manager.closed is True


def test_dispatch_echoes_view_request_id() -> None:
    class PagingManager:
        def get_page(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
            return {"kind": "page", "revision": 0, "page": {}, "metadata": {}}

    response = server.dispatch(
        PagingManager(),  # type: ignore[arg-type]
        {
            "kind": "getPage",
            "sessionId": "session",
            "revision": 0,
            "viewRequestId": "view-page",
            "offset": 0,
            "limit": 20,
            "columnOffset": 3,
            "columnLimit": 7,
            "filterModel": {"logic": "and", "filters": [], "sort": []},
        },
    )

    assert response["viewRequestId"] == "view-page"


def test_dispatch_binds_the_protocol_request_id_during_session_work(tmp_path, monkeypatch) -> None:
    from openwrangler_runtime.session import SessionManager

    events: list[tuple[str, str]] = []
    request_id = "d88bc868-b427-4656-923e-849ad39b2768"
    path = tmp_path / "request-scope.csv"
    path.write_text("value\n1\n2\n", encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session({"kind": "file", "path": str(path)}, backend="pandas", page_size=1)
    session_id = opened["metadata"]["sessionId"]
    engine = manager.sessions[session_id].engine
    native_page = engine.page

    @contextmanager
    def request_scope(current_request_id: str):
        events.append(("enter", current_request_id))
        try:
            yield
        finally:
            events.append(("exit", current_request_id))

    def page(*args: Any, **kwargs: Any) -> dict[str, Any]:
        assert events == [("enter", request_id)]
        events.append(("page", request_id))
        return native_page(*args, **kwargs)

    monkeypatch.setattr(engine, "request_scope", request_scope)
    monkeypatch.setattr(engine, "page", page)
    try:
        response = server.dispatch(
            manager,
            {
                "kind": "getPage",
                "sessionId": session_id,
                "revision": 0,
                "viewRequestId": "view-page",
                "offset": 1,
                "limit": 1,
                "columnOffset": 0,
                "columnLimit": 7,
                "filterModel": {"logic": "and", "filters": [], "sort": []},
            },
            request_id,
        )

        assert response["kind"] == "page"
        assert response["page"]["rows"][0]["values"][0]["raw"] == 2
        assert events == [("enter", request_id), ("page", request_id), ("exit", request_id)]
    finally:
        manager.close_all()


def test_dispatch_passes_the_protocol_request_id_into_session_open() -> None:
    class OpeningManager(_PassthroughRequestScope):
        def open_session(self, *args: Any) -> dict[str, Any]:
            assert args[-1] == "bb624815-906d-4f14-8dc4-9fd7546dd07d"
            return {"kind": "sessionOpened"}

    response = server.dispatch(
        OpeningManager(),  # type: ignore[arg-type]
        {
            "kind": "openSession",
            "source": {"kind": "notebookVariable", "variableName": "orders"},
            "backend": "pyspark",
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 8,
        },
        "bb624815-906d-4f14-8dc4-9fd7546dd07d",
    )

    assert response == {"kind": "sessionOpened"}


def test_dispatch_routes_applied_step_inspection_without_view_correlation() -> None:
    class InspectionManager:
        def inspect_step(self, *args: Any) -> dict[str, Any]:
            assert args == ("session", 4, "round-value", 20, 10, 3, 7)
            return {"kind": "stepInspection", "revision": 4, "stepId": "round-value"}

    response = server.dispatch(
        InspectionManager(),  # type: ignore[arg-type]
        {
            "kind": "inspectStep",
            "sessionId": "session",
            "revision": 4,
            "stepId": "round-value",
            "offset": 20,
            "limit": 10,
            "columnOffset": 3,
            "columnLimit": 7,
        },
    )

    assert response == {"kind": "stepInspection", "revision": 4, "stepId": "round-value"}


def test_dispatch_routes_runnable_script_generation() -> None:
    class RunnableManager:
        def generate_runnable_script(self, *args: Any) -> dict[str, Any]:
            assert args == ("session", 4)
            return {"kind": "runnableScript", "revision": 4, "code": "def clean_data(df):\n    return df\n"}

    response = server.dispatch(
        RunnableManager(),  # type: ignore[arg-type]
        {"kind": "generateRunnableScript", "sessionId": "session", "revision": 4},
    )

    assert response == {
        "kind": "runnableScript",
        "revision": 4,
        "code": "def clean_data(df):\n    return df\n",
    }


def test_cancel_pending_future_only_cancels_work_that_has_not_started() -> None:
    pending_lock = threading.Lock()
    queued: Future[dict[str, Any]] = Future()
    running: Future[dict[str, Any]] = Future()
    assert running.set_running_or_notify_cancel() is True
    complete: Future[dict[str, Any]] = Future()
    complete.set_result({"kind": "initialized"})
    pending = {"queued": queued, "running": running, "complete": complete}

    assert server._cancel_pending_future(pending, pending_lock, "queued") is True
    assert queued.cancelled() is True
    assert server._cancel_pending_future(pending, pending_lock, "running") is False
    assert server._cancel_pending_future(pending, pending_lock, "complete") is False
    assert server._cancel_pending_future(pending, pending_lock, "unknown") is False

    running.set_result({"kind": "initialized"})
    assert running.result() == {"kind": "initialized"}


def test_cancel_request_rejects_malformed_targets_before_standalone_pending_lookup(monkeypatch) -> None:
    malformed_targets: list[object] = [[], {}, 7, "", "a" * 257, ("\u00e9" * 128) + "a", "\ud800"]
    requests = [
        {
            "protocolVersion": 5,
            "requestId": f"cancel-malformed-{index}",
            "priority": "interactive",
            "request": {"kind": "cancelRequest", "targetRequestId": target},
        }
        for index, target in enumerate(malformed_targets)
    ]

    def reject_pending_lookup(*_args: object) -> bool:
        raise AssertionError("Malformed cancellation inspected standalone pending work.")

    output = StringIO()
    monkeypatch.setattr(server, "_cancel_pending_future", reject_pending_lookup)
    monkeypatch.setattr(server.sys, "stdin", (f"{json.dumps(request)}{RECORD_SEPARATOR}" for request in requests))
    monkeypatch.setattr(server.sys, "stdout", output)

    assert server.main() == 0

    responses = [json.loads(item) for item in output.getvalue().split(RECORD_SEPARATOR) if item]
    assert [response["requestId"] for response in responses] == [request["requestId"] for request in requests]
    assert all(
        response["response"]
        == {
            "kind": "error",
            "code": "invalid_request",
            "message": "targetRequestId must be a non-empty string of at most 256 UTF-8 bytes.",
            "recoverable": False,
        }
        for response in responses
    )


def test_cancel_request_does_not_suppress_an_already_running_result(monkeypatch) -> None:
    class RunningManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.started = threading.Event()
            self.release = threading.Event()

        def get_summary(self, *_args: Any) -> dict[str, Any]:
            self.started.set()
            if not self.release.wait(2):
                raise TimeoutError("Running profile was not released.")
            return {"kind": "summary", "revision": 0, "summaries": []}

        def close_all(self) -> None:
            self.release.set()

    manager = RunningManager()
    profile = {
        "protocolVersion": 5,
        "requestId": "running-profile",
        "priority": "background",
        "request": {
            "kind": "getSummary",
            "sessionId": "session",
            "revision": 0,
            "viewRequestId": "running-view",
            "filterModel": {"logic": "and", "filters": [], "sort": []},
            "columnIds": ["c:value"],
        },
    }
    cancellation = {
        "protocolVersion": 5,
        "requestId": "cancel-running-profile",
        "priority": "interactive",
        "request": {"kind": "cancelRequest", "targetRequestId": "running-profile"},
    }

    def input_after_work_starts():
        yield f"{json.dumps(profile)}{RECORD_SEPARATOR}"
        assert manager.started.wait(1)
        yield f"{json.dumps(cancellation)}{RECORD_SEPARATOR}"
        manager.release.set()

    output = StringIO()
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", input_after_work_starts())
    monkeypatch.setattr(server.sys, "stdout", output)

    server.main()

    responses = {
        item["requestId"]: item["response"]
        for item in (json.loads(frame) for frame in output.getvalue().split(RECORD_SEPARATOR) if frame)
    }
    assert responses["cancel-running-profile"]["kind"] == "error"
    assert responses["cancel-running-profile"]["code"] == "cancellation_unavailable"
    assert responses["running-profile"] == {
        "kind": "summary",
        "revision": 0,
        "viewRequestId": "running-view",
        "summaries": [],
    }


def test_interactive_executor_is_not_starved_by_background_profiles(monkeypatch) -> None:
    class BlockingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.release = threading.Event()
            self.interactive_started = threading.Event()

        def get_summary(self, *_args: Any) -> dict[str, Any]:
            if not self.release.wait(3):
                raise TimeoutError("Test background profile was not released.")
            return {"kind": "summary", "revision": 0, "summaries": []}

        def initialize(self) -> dict[str, Any]:
            self.interactive_started.set()
            self.release.set()
            return {"kind": "initialized"}

        def close_all(self) -> None:
            self.release.set()

    manager = BlockingManager()
    requests = [
        {
            "protocolVersion": 5,
            "requestId": f"profile-{index}",
            "priority": "background",
            "request": {
                "kind": "getSummary",
                "sessionId": f"session-{index}",
                "revision": 0,
                "viewRequestId": f"view-profile-{index}",
                "filterModel": {"logic": "and", "filters": [], "sort": []},
                "columnIds": ["c:value"],
            },
        }
        for index in range(4)
    ]
    requests.append(
        {
            "protocolVersion": 5,
            "requestId": "interactive",
            "priority": "interactive",
            "request": {"kind": "initialize"},
        }
    )
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(
        server.sys, "stdin", StringIO("".join(f"{json.dumps(item)}{RECORD_SEPARATOR}" for item in requests))
    )
    monkeypatch.setattr(server.sys, "stdout", StringIO())

    runner = threading.Thread(target=server.main, daemon=True)
    runner.start()
    started_without_external_release = manager.interactive_started.wait(1)
    if not started_without_external_release:
        manager.release.set()
    runner.join(5)

    assert started_without_external_release is True
    assert runner.is_alive() is False


def test_eof_starts_cleanup_before_active_profiles_finish_and_cancels_queued_profiles(monkeypatch) -> None:
    class BlockingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.lock = threading.Lock()
            self.started = 0
            self.two_started = threading.Event()
            self.release = threading.Event()
            self.close_started = threading.Event()

        def get_summary(self, *_args: Any) -> dict[str, Any]:
            with self.lock:
                self.started += 1
                if self.started == 2:
                    self.two_started.set()
            if not self.release.wait(3):
                raise TimeoutError("Test profile was not released by runtime cleanup.")
            return {"kind": "summary", "revision": 0, "summaries": []}

        def close_all(self) -> None:
            self.close_started.set()
            self.release.set()

    manager = BlockingManager()
    requests = [
        {
            "protocolVersion": 5,
            "requestId": f"profile-{index}",
            "priority": "background",
            "request": {
                "kind": "getSummary",
                "sessionId": "session",
                "revision": 0,
                "viewRequestId": f"view-{index}",
                "filterModel": {"logic": "and", "filters": [], "sort": []},
                "columnIds": ["c:value"],
            },
        }
        for index in range(6)
    ]

    def input_until_workers_are_busy():
        yield from (f"{json.dumps(item)}{RECORD_SEPARATOR}" for item in requests)
        manager.two_started.wait(2)

    existing_threads = {thread.ident for thread in threading.enumerate()}
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", input_until_workers_are_busy())
    monkeypatch.setattr(server.sys, "stdout", StringIO())

    runner = threading.Thread(target=server.main, daemon=True)
    runner.start()
    assert manager.two_started.wait(1)
    assert manager.close_started.wait(1)
    runner.join(1)
    returned_promptly = not runner.is_alive()
    runner.join(2)

    assert runner.is_alive() is False
    assert manager.started == 2
    runtime_threads = [
        thread
        for thread in threading.enumerate()
        if thread.ident not in existing_threads and thread.name.startswith("openwrangler-")
    ]
    for thread in runtime_threads:
        thread.join(1)
    assert all(not thread.is_alive() for thread in runtime_threads)
    assert returned_promptly, "Completed cleanup must not wait out the grace for cancelled queued work."


@pytest.mark.parametrize("block_cleanup", [True, False], ids=["cleanup-and-work", "work-only"])
def test_eof_wait_for_blocked_cleanup_is_bounded(monkeypatch, block_cleanup: bool) -> None:
    class StuckManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.work_started = threading.Event()
            self.release_work = threading.Event()
            self.close_started = threading.Event()
            self.release_close = threading.Event()
            if not block_cleanup:
                self.release_close.set()

        def get_summary(self, *_args: Any) -> dict[str, Any]:
            self.work_started.set()
            self.release_work.wait(3)
            return {"kind": "summary", "revision": 0, "summaries": []}

        def close_all(self) -> None:
            self.close_started.set()
            self.release_close.wait(3)

    manager = StuckManager()
    request = {
        "protocolVersion": 5,
        "requestId": "active-profile",
        "priority": "background",
        "request": {
            "kind": "getSummary",
            "sessionId": "session",
            "revision": 0,
            "viewRequestId": "active-view",
            "filterModel": {"logic": "and", "filters": [], "sort": []},
            "columnIds": ["c:value"],
        },
    }

    eof_at: float | None = None

    def input_after_work_starts():
        nonlocal eof_at
        yield f"{json.dumps(request)}{RECORD_SEPARATOR}"
        manager.work_started.wait(2)
        eof_at = monotonic()

    existing_threads = {thread.ident for thread in threading.enumerate()}
    monkeypatch.setattr(server, "SHUTDOWN_GRACE_SECONDS", 0.05)
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", input_after_work_starts())
    monkeypatch.setattr(server.sys, "stdout", StringIO())

    runner = threading.Thread(target=server.main, daemon=True)
    runner.start()
    assert manager.work_started.wait(1)
    assert manager.close_started.wait(1)
    runner.join(0.5)

    returned_within_bound = not runner.is_alive()
    assert eof_at is not None
    shutdown_elapsed = monotonic() - eof_at

    manager.release_work.set()
    manager.release_close.set()
    runner.join(2)
    runtime_threads = [
        thread
        for thread in threading.enumerate()
        if thread.ident not in existing_threads and thread.name.startswith("openwrangler-")
    ]
    for thread in runtime_threads:
        thread.join(1)
    assert all(not thread.is_alive() for thread in runtime_threads)
    assert returned_within_bound
    assert shutdown_elapsed >= server.SHUTDOWN_GRACE_SECONDS


def test_stdio_server_parses_an_accepted_frame_exactly_once(monkeypatch: pytest.MonkeyPatch) -> None:
    class InitializingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.initialized = 0

        def initialize(self) -> dict[str, Any]:
            self.initialized += 1
            return {"kind": "initialized"}

        def close_all(self) -> None:
            return None

    manager = InitializingManager()
    envelope = {
        "protocolVersion": 5,
        "requestId": "parse-once",
        "priority": "interactive",
        "request": {"kind": "initialize"},
    }
    original_loads = json.loads
    parse_count = 0

    def counting_loads(value: str):
        nonlocal parse_count
        parse_count += 1
        return original_loads(value)

    output = StringIO()
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(runtime_protocol.json, "loads", counting_loads)
    monkeypatch.setattr(server.sys, "stdin", StringIO(f"{json.dumps(envelope)}{RECORD_SEPARATOR}"))
    monkeypatch.setattr(server.sys, "stdout", output)

    assert server.main() == 0

    assert parse_count == 1
    assert manager.initialized == 1
    assert original_loads(output.getvalue().removesuffix(RECORD_SEPARATOR))["response"] == {"kind": "initialized"}


@pytest.mark.parametrize(
    ("frame", "maximum_bytes", "diagnostic"),
    [
        (b"x" * 64 + b"\x1e", 64, "exceeds the 64-byte limit"),
        (b'{"requestId":"private-unterminated-marker"}', 128, "ended before its RS terminator"),
        (b'{"requestId":"private-malformed-marker",BROKEN}\x1e', 128, "not valid JSON"),
    ],
    ids=("oversized", "unterminated", "malformed-json"),
)
def test_terminal_request_frame_failures_are_bounded_and_never_invoke_the_engine(
    monkeypatch: pytest.MonkeyPatch,
    frame: bytes,
    maximum_bytes: int,
    diagnostic: str,
) -> None:
    class TrackingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.prepare_calls = 0
            self.closed = False

        def prepare_backend(self, *_args: Any) -> None:
            self.prepare_calls += 1

        def close_all(self) -> None:
            self.closed = True

    manager = TrackingManager()
    output = StringIO()
    errors = StringIO()
    monkeypatch.setattr(server, "MAX_REQUEST_FRAME_BYTES", maximum_bytes)
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", _BinaryInput(frame))
    monkeypatch.setattr(server.sys, "stdout", output)
    monkeypatch.setattr(server.sys, "stderr", errors)

    assert server.main() == 1

    assert output.getvalue() == ""
    assert manager.prepare_calls == 0
    assert manager.closed is True
    assert diagnostic in errors.getvalue()
    assert "private-unterminated-marker" not in errors.getvalue()
    assert "private-malformed-marker" not in errors.getvalue()
    assert len(errors.getvalue().encode("utf-8")) <= server.MAX_DIAGNOSTIC_BYTES


def test_request_frame_limit_counts_multibyte_utf8_and_the_lf_terminator(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class InitializingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.initialized = 0

        def initialize(self) -> dict[str, Any]:
            self.initialized += 1
            return {"kind": "initialized"}

        def close_all(self) -> None:
            return None

    envelope = {
        "protocolVersion": 5,
        "requestId": "utf8-éééé",
        "priority": "interactive",
        "request": {"kind": "initialize"},
    }
    frame = f"{json.dumps(envelope, ensure_ascii=False, separators=(',', ':'))}{RECORD_SEPARATOR}".encode()
    assert len(frame.decode("utf-8")) < len(frame)

    accepted_manager = InitializingManager()
    accepted_output = StringIO()
    monkeypatch.setattr(server, "MAX_REQUEST_FRAME_BYTES", len(frame))
    monkeypatch.setattr(server, "SessionManager", lambda: accepted_manager)
    monkeypatch.setattr(server.sys, "stdin", _BinaryInput(frame))
    monkeypatch.setattr(server.sys, "stdout", accepted_output)
    assert server.main() == 0
    assert accepted_manager.initialized == 1
    assert json.loads(accepted_output.getvalue().removesuffix(RECORD_SEPARATOR))["requestId"] == envelope["requestId"]

    rejected_manager = InitializingManager()
    rejected_output = StringIO()
    monkeypatch.setattr(server, "MAX_REQUEST_FRAME_BYTES", len(frame) - 1)
    monkeypatch.setattr(server, "SessionManager", lambda: rejected_manager)
    monkeypatch.setattr(server.sys, "stdin", _BinaryInput(frame))
    monkeypatch.setattr(server.sys, "stdout", rejected_output)
    assert server.main() == 1
    assert rejected_manager.initialized == 0
    assert rejected_output.getvalue() == ""


def test_duplicate_live_request_id_is_terminal_and_does_not_repeat_engine_preparation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class BlockingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.prepare_calls = 0
            self.open_calls = 0
            self.started = threading.Event()
            self.release = threading.Event()
            self.closed = False

        def prepare_backend(self, *_args: Any) -> None:
            self.prepare_calls += 1

        def open_session(self, *_args: Any) -> dict[str, Any]:
            self.open_calls += 1
            self.started.set()
            if not self.release.wait(2):
                raise TimeoutError("Duplicate-ID test open was not released.")
            return {"kind": "sessionOpened"}

        def close_all(self) -> None:
            self.closed = True
            self.release.set()

    manager = BlockingManager()
    envelope = {
        "protocolVersion": 5,
        "requestId": "duplicate-live",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": {"kind": "file", "label": "sample.csv", "path": "sample.csv"},
            "backend": "pandas",
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 16,
        },
    }

    def duplicate_after_open_starts():
        yield f"{json.dumps(envelope)}{RECORD_SEPARATOR}"
        assert manager.started.wait(1)
        yield f"{json.dumps(envelope)}{RECORD_SEPARATOR}"

    output = StringIO()
    errors = StringIO()
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", duplicate_after_open_starts())
    monkeypatch.setattr(server.sys, "stdout", output)
    monkeypatch.setattr(server.sys, "stderr", errors)

    assert server.main() == 1

    assert manager.prepare_calls == 1
    assert manager.open_calls == 1
    assert manager.closed is True
    assert output.getvalue() == ""
    assert "reused a live correlation ID" in errors.getvalue()
    assert "duplicate-live" not in errors.getvalue()


def test_terminal_frame_failure_shuts_down_running_mutation_without_synthesizing_a_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class BlockingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.apply_calls = 0
            self.started = threading.Event()
            self.release = threading.Event()
            self.closed = False

        def apply_draft(self, *_args: Any, **_kwargs: Any) -> dict[str, Any]:
            self.apply_calls += 1
            self.started.set()
            if not self.release.wait(2):
                raise TimeoutError("Terminal-frame mutation was not released.")
            return {"kind": "planUpdated", "action": "applied", "revision": 1}

        def close_all(self) -> None:
            self.closed = True
            self.release.set()

    manager = BlockingManager()
    mutation = {
        "protocolVersion": 5,
        "requestId": "running-mutation",
        "priority": "interactive",
        "request": {
            "kind": "applyDraft",
            "sessionId": "session",
            "revision": 0,
            "offset": 0,
            "limit": 20,
            "columnOffset": 0,
            "columnLimit": 16,
        },
    }
    mutation_frame = f"{json.dumps(mutation)}{RECORD_SEPARATOR}"
    maximum_bytes = len(mutation_frame.encode()) + 8

    def oversized_after_mutation_starts():
        yield mutation_frame
        assert manager.started.wait(1)
        yield ("x" * maximum_bytes) + RECORD_SEPARATOR

    output = StringIO()
    monkeypatch.setattr(server, "MAX_REQUEST_FRAME_BYTES", maximum_bytes)
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", oversized_after_mutation_starts())
    monkeypatch.setattr(server.sys, "stdout", output)

    assert server.main() == 1

    assert manager.apply_calls == 1
    assert manager.closed is True
    assert output.getvalue() == ""


def test_interactive_admission_cap_rejects_before_backend_preparation(monkeypatch: pytest.MonkeyPatch) -> None:
    class BlockingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.initialized = threading.Event()
            self.release = threading.Event()
            self.prepare_calls = 0

        def initialize(self) -> dict[str, Any]:
            self.initialized.set()
            if not self.release.wait(2):
                raise TimeoutError("Admission-cap test initialization was not released.")
            return {"kind": "initialized"}

        def prepare_backend(self, *_args: Any) -> None:
            self.prepare_calls += 1

        def close_all(self) -> None:
            self.release.set()

    manager = BlockingManager()
    initialize = {
        "protocolVersion": 5,
        "requestId": "occupies-capacity",
        "priority": "interactive",
        "request": {"kind": "initialize"},
    }
    rejected_open = {
        "protocolVersion": 5,
        "requestId": "rejected-open",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": {"kind": "file", "label": "never-opened.csv", "path": "never-opened.csv"},
            "backend": "pandas",
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 16,
        },
    }

    def input_at_capacity():
        yield f"{json.dumps(initialize)}{RECORD_SEPARATOR}"
        assert manager.initialized.wait(1)
        yield f"{json.dumps(rejected_open)}{RECORD_SEPARATOR}"

    output = StringIO()
    monkeypatch.setattr(server, "MAX_INTERACTIVE_LIVE_REQUESTS", 1)
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", input_at_capacity())
    monkeypatch.setattr(server.sys, "stdout", output)

    assert server.main() == 0

    responses = {
        item["requestId"]: item["response"]
        for item in (json.loads(frame) for frame in output.getvalue().split(RECORD_SEPARATOR) if frame)
    }
    assert responses["rejected-open"] == {
        "kind": "error",
        "code": "server_busy",
        "message": (
            "The runtime has reached its bounded interactive work limit; retry after an earlier request completes."
        ),
        "recoverable": True,
    }
    assert responses["occupies-capacity"] == {"kind": "initialized"}
    assert manager.prepare_calls == 0


def test_queued_cancellation_remains_correlated_and_frees_bounded_admission(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class BlockingManager(_PassthroughRequestScope):
        def __init__(self) -> None:
            self.lock = threading.Lock()
            self.started = 0
            self.two_started = threading.Event()
            self.three_started = threading.Event()
            self.release = threading.Event()

        def get_summary(self, *_args: Any) -> dict[str, Any]:
            with self.lock:
                self.started += 1
                if self.started == 2:
                    self.two_started.set()
                if self.started == 3:
                    self.three_started.set()
            if not self.release.wait(2):
                raise TimeoutError("Queued-cancellation test profiles were not released.")
            return {"kind": "summary", "revision": 0, "summaries": []}

        def close_all(self) -> None:
            self.release.set()

    manager = BlockingManager()

    def profile(request_id: str) -> dict[str, Any]:
        return {
            "protocolVersion": 5,
            "requestId": request_id,
            "priority": "background",
            "request": {
                "kind": "getSummary",
                "sessionId": "session",
                "revision": 0,
                "viewRequestId": f"view-{request_id}",
                "filterModel": {"filters": [], "sort": []},
                "columnIds": ["c:value"],
            },
        }

    cancellation = {
        "protocolVersion": 5,
        "requestId": "cancel-profile-2",
        "priority": "interactive",
        "request": {"kind": "cancelRequest", "targetRequestId": "profile-2"},
    }

    def input_with_queued_cancellation():
        yield f"{json.dumps(profile('profile-0'))}{RECORD_SEPARATOR}"
        yield f"{json.dumps(profile('profile-1'))}{RECORD_SEPARATOR}"
        assert manager.two_started.wait(1)
        yield f"{json.dumps(profile('profile-2'))}{RECORD_SEPARATOR}"
        yield f"{json.dumps(cancellation)}{RECORD_SEPARATOR}"
        yield f"{json.dumps(profile('profile-3'))}{RECORD_SEPARATOR}"
        manager.release.set()
        assert manager.three_started.wait(1)

    output = StringIO()
    monkeypatch.setattr(server, "MAX_BACKGROUND_LIVE_REQUESTS", 3)
    monkeypatch.setattr(server, "SessionManager", lambda: manager)
    monkeypatch.setattr(server.sys, "stdin", input_with_queued_cancellation())
    monkeypatch.setattr(server.sys, "stdout", output)

    assert server.main() == 0

    responses = {
        item["requestId"]: item["response"]
        for item in (json.loads(frame) for frame in output.getvalue().split(RECORD_SEPARATOR) if frame)
    }
    assert responses["profile-2"] == {
        "kind": "cancelled",
        "targetRequestId": "profile-2",
        "viewRequestId": "view-profile-2",
    }
    assert responses["cancel-profile-2"] == {"kind": "cancelled", "targetRequestId": "profile-2"}
    assert responses["profile-3"]["kind"] == "summary"
    assert manager.started == 3


def test_server_bounds_user_controlled_engine_diagnostics(monkeypatch: pytest.MonkeyPatch) -> None:
    marker = "private-engine-payload-"

    class FailingManager(_PassthroughRequestScope):
        def prepare_backend(self, *_args: Any) -> None:
            raise EngineError(marker + ("é" * 20_000))

        def close_all(self) -> None:
            return None

    envelope = {
        "protocolVersion": 5,
        "requestId": "bounded-engine-error",
        "priority": "interactive",
        "request": {
            "kind": "openSession",
            "source": {"kind": "file", "label": "sample.csv", "path": "sample.csv"},
            "backend": "pandas",
            "pageSize": 20,
            "columnOffset": 0,
            "columnLimit": 16,
        },
    }
    output = StringIO()
    monkeypatch.setattr(server, "SessionManager", FailingManager)
    monkeypatch.setattr(server.sys, "stdin", StringIO(f"{json.dumps(envelope)}{RECORD_SEPARATOR}"))
    monkeypatch.setattr(server.sys, "stdout", output)

    assert server.main() == 0

    response = json.loads(output.getvalue().removesuffix(RECORD_SEPARATOR))["response"]
    assert response["code"] == "engine_error"
    assert response["message"].startswith(marker)
    assert response["message"].endswith("...[truncated]")
    assert len(response["message"].encode("utf-8")) <= server.MAX_DIAGNOSTIC_BYTES


def test_stdio_redo_refusal_and_recovery_keep_one_correlated_process(tmp_path: Path) -> None:
    path = tmp_path / "stdio-redo.csv"
    source = "value\n1\n2\n"
    path.write_text(source)
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)
    return_code = None

    def send(request_id: str, request: dict[str, Any]) -> dict[str, Any]:
        return _send_server_request(process, output, request_id, request, timeout=30.0)

    try:
        opened = send(
            "open",
            {
                "kind": "openSession",
                "source": {"kind": "file", "path": str(path), "label": path.name},
                "backend": "pandas",
                "pageSize": 2,
                "columnOffset": 0,
                "columnLimit": 2,
            },
        )
        sid = opened["metadata"]["sessionId"]
        window = {"offset": 0, "limit": 2, "columnOffset": 0, "columnLimit": 2}
        request = {"kind": "redoStep", "sessionId": sid, "revision": 0, **window}
        missing = send("missing-token", request)
        assert missing["code"] == "invalid_request"
        empty = send("empty", {**request, "viewRequestId": "empty-attempt"})
        assert empty["code"] == "redo_unavailable" and empty["viewRequestId"] == "empty-attempt"
        assert empty["sessionId"] == sid
        operation = {
            "id": "saved",
            "kind": "cloneColumn",
            "params": {"column": {"id": "c:source:0", "name": "value"}, "newName": "copy"},
        }
        send("preview", {"kind": "previewStep", "sessionId": sid, "revision": 0, **window, "step": operation})
        applied = send("apply", {"kind": "applyDraft", "sessionId": sid, "revision": 1, **window})
        undone = send("undo", {"kind": "undoStep", "sessionId": sid, "revision": 2, **window})
        assert undone["metadata"]["canRedo"] is True
        redone = send("redo", {**request, "revision": 3, "viewRequestId": "success-attempt"})
        assert redone["action"] == "redo" and redone["revision"] == 4
        assert redone["viewRequestId"] == "success-attempt" and redone["metadata"]["canRedo"] is False
        assert redone["page"] == applied["page"]
        send("close", {"kind": "closeSession", "sessionId": sid, "revision": 4})
        assert process.stdin is not None
        process.stdin.close()
        return_code = process.wait(timeout=10)
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)
    assert return_code == 0, output.stderr_tail()
    assert path.read_text() == source


@pytest.mark.parametrize("failure", ["native-panic", "unformattable"])
def test_stdio_runtime_error_settles_preview_and_preserves_followup(tmp_path: Path, failure: str) -> None:
    path = tmp_path / "native-panic.csv"
    original = b"value\n2\n3\n"
    path.write_bytes(original)
    process = subprocess.Popen(
        [sys.executable, "-m", "openwrangler_runtime.server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
    )
    output = _ServerOutputPumps(process)

    def send(request_id: str, request: dict[str, Any]) -> dict[str, Any]:
        return _send_server_request(process, output, request_id, request, timeout=5.0)

    window = {"offset": 0, "limit": 2, "columnOffset": 0, "columnLimit": 1}
    try:
        opened = send(
            "panic-open",
            {
                "kind": "openSession",
                "source": {"kind": "file", "path": str(path), "label": path.name},
                "backend": "polars",
                "pageSize": 2,
                "columnOffset": 0,
                "columnLimit": 1,
            },
        )
        assert opened["kind"] == "sessionOpened"
        session_id = opened["metadata"]["sessionId"]
        # Keep the real native exception independent of an upstream arithmetic bug.
        code = (
            "raise pl.exceptions.PanicException('password=panic-secret ' + 'é' * 5000)"
            if failure == "native-panic"
            else (
                "class BadError(Exception):\n    def __str__(self):\n"
                "        raise self\nraise BadError('private-error')"
            )
        )
        failed = send(
            "panic-preview",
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
        assert failed["recoverable"] is True
        if failure == "native-panic":
            assert "panic-secret" not in failed["message"] and "panic-secret" not in failed["detail"]
            assert failed["message"].startswith("password=<redacted> é")
            assert len(failed["detail"].encode("utf-8")) <= runtime_protocol.MAX_DIAGNOSTIC_DETAIL_BYTES
        else:
            assert failed["message"] == "The runtime error message could not be formatted."
            assert "detail" not in failed
        assert len(failed["message"].encode("utf-8")) <= runtime_protocol.MAX_DIAGNOSTIC_BYTES
        page = send(
            "panic-followup",
            {
                "kind": "getPage",
                "sessionId": session_id,
                "revision": 0,
                "viewRequestId": "unchanged-view",
                "filterModel": {"filters": [], "sort": []},
                **window,
            },
        )
        assert page["kind"] == "page" and page["viewRequestId"] == "unchanged-view"
        assert page["revision"] == 0 and page["metadata"]["steps"] == []
        assert page["page"] == opened["page"]
        corrected = send(
            "panic-correction",
            {
                "kind": "previewStep",
                "sessionId": session_id,
                "revision": 0,
                **window,
                "step": {
                    "id": "safe",
                    "kind": "renameColumn",
                    "params": {"column": {"id": "c:source:0", "name": "value"}, "newName": "renamed"},
                },
            },
        )
        assert corrected["kind"] == "stepPreview" and corrected["revision"] == 1
        assert send("panic-close", {"kind": "closeSession", "sessionId": session_id, "revision": 1}) == {
            "kind": "sessionClosed",
            "sessionId": session_id,
        }
        assert process.stdin is not None
        process.stdin.close()
        assert process.wait(timeout=10) == 0
    finally:
        if process.stdin is not None and not process.stdin.closed:
            with suppress(BrokenPipeError):
                process.stdin.close()
        if process.poll() is None:
            process.kill()
            process.wait(timeout=10)
        _join_and_close_server_output(process, output)
        assert path.read_bytes() == original
    assert "Exception in worker" not in output.stderr_tail()
    assert "exception calling callback" not in output.stderr_tail()


def test_native_panic_error_boundary_does_not_import_optional_polars() -> None:
    script = "\n".join(
        [
            "import builtins, json, sys",
            "original_import = builtins.__import__",
            "def guarded_import(name, *args, **kwargs):",
            "    if name == 'polars' or name.startswith('polars.'):",
            "        raise AssertionError('error handling imported optional Polars')",
            "    return original_import(name, *args, **kwargs)",
            "builtins.__import__ = guarded_import",
            "from openwrangler_runtime import kernel_agent, server",
            "payload = {'protocolVersion': 5, 'requestId': 'cold', 'priority': 'interactive',",
            "           'request': {'kind': 'closeSession', 'sessionId': 'missing', 'revision': 0}}",
            "response = json.loads(kernel_agent.dispatch_json(json.dumps(payload)))",
            "assert response['requestId'] == 'cold'",
            "assert response['response']['code'] == 'unknown_session'",
            "assert not any(name == 'polars' or name.startswith('polars.') for name in sys.modules)",
            "kernel_agent._manager.close_all()",
        ]
    )
    completed = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=10, check=False)
    assert completed.returncode == 0, completed.stderr
