from __future__ import annotations

import json
import sys
import threading
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import CancelledError, Future, ThreadPoolExecutor, wait
from contextlib import suppress
from time import monotonic
from typing import Any

from .custom_code_output import isolate_standalone_protocol_output
from .progress import bind_request_progress
from .protocol import (
    MAX_DIAGNOSTIC_BYTES,
    MAX_REQUEST_FRAME_BYTES,
    ProtocolError,
    RequestFrameError,
    bounded_diagnostic,
    decode_envelope,
    decode_request_payload,
    error_response,
    request_error_types,
    request_id_for_payload,
    response_envelope,
    response_for_error,
    view_request_id_for_payload,
)
from .response_framing import (
    MAX_RESPONSE_FRAME_BYTES,
    RECORD_SEPARATOR_BYTES,
    ResponseEncodingError,
    ResponseFrameTooLargeError,
    encode_response_frame,
)
from .session import (
    ResponsePayloadError,
    SessionManager,
)

SHUTDOWN_GRACE_SECONDS = 1.5
INTERACTIVE_WORKERS = 4
BACKGROUND_WORKERS = 2
MAX_INTERACTIVE_LIVE_REQUESTS = 64
MAX_BACKGROUND_LIVE_REQUESTS = 32


class _TerminalTransportError(Exception):
    """A framing or correlation failure after which stdin cannot be trusted."""


class _ResponsePublisher:
    """Serialize and publish exact bounded stdout frames through one writer."""

    def __init__(
        self,
        stream: Any,
        write_lock: threading.Lock,
        transport_failed: threading.Event,
        on_terminal_failure: Callable[[_TerminalTransportError], None],
    ) -> None:
        self._stream = stream
        self._write_lock = write_lock
        self._transport_failed = transport_failed
        self._on_terminal_failure = on_terminal_failure

    def publish(self, payload: dict[str, Any], *, encoded_frame: bytes | None = None) -> bool:
        failure: _TerminalTransportError | None = None
        with self._write_lock:
            if self._transport_failed.is_set():
                return False
            try:
                if encoded_frame is not None:
                    if len(encoded_frame) > MAX_RESPONSE_FRAME_BYTES:
                        raise ResponseFrameTooLargeError("Response frame exceeds its configured byte limit.")
                    frame = encoded_frame
                else:
                    frame = encode_response_frame(payload, MAX_RESPONSE_FRAME_BYTES)
            except ResponseFrameTooLargeError:
                failure = _TerminalTransportError(
                    f"response frame exceeds the {MAX_RESPONSE_FRAME_BYTES}-byte limit including RS"
                )
            except ResponseEncodingError:
                failure = _TerminalTransportError("response frame is not valid strict JSON")
            except Exception:
                failure = _TerminalTransportError("response frame is not valid strict JSON")
            else:
                try:
                    self._write_exact_frame(frame)
                except Exception:
                    failure = _TerminalTransportError("response frame could not be published")
            if failure is not None:
                self._transport_failed.set()
                self._close_real_stream()
        if failure is not None:
            self._on_terminal_failure(failure)
            return False
        return True

    def fail(self, error: _TerminalTransportError) -> None:
        should_report = False
        with self._write_lock:
            if not self._transport_failed.is_set():
                self._transport_failed.set()
                self._close_real_stream()
                should_report = True
        if should_report:
            self._on_terminal_failure(error)

    def _write_exact_frame(self, frame: bytes) -> None:
        binary_stream = getattr(self._stream, "buffer", None)
        if binary_stream is not None and callable(getattr(binary_stream, "write", None)):
            written = binary_stream.write(frame)
            if written != len(frame):
                raise OSError("short response-frame write")
            binary_stream.flush()
            return
        text = frame.decode("utf-8")
        written = self._stream.write(text)
        if written != len(text):
            raise OSError("short response-frame write")
        self._stream.flush()

    def _close_real_stream(self) -> None:
        try:
            self._stream.fileno()
        except (AttributeError, OSError):
            return
        binary_stream = getattr(self._stream, "buffer", None)
        raw_stream = getattr(binary_stream, "raw", None)
        if raw_stream is not None and callable(getattr(raw_stream, "close", None)):
            with suppress(Exception):
                # Closing the raw dedicated descriptor avoids flushing a
                # buffered partial frame after publication has already failed.
                raw_stream.close()
            return
        try:
            self._stream.close()
        except Exception:
            return


_PREFLIGHT_FRAME = threading.local()


def dispatch(
    manager: SessionManager,
    request: dict[str, Any],
    request_id: str | None = None,
    confirmed_view: dict[str, Any] | None = None,
) -> dict[str, Any]:
    encoded_frame_slot: list[bytes | None] | None = getattr(_PREFLIGHT_FRAME, "slot", None)
    if request_id is not None and request.get("kind") != "getPage":
        with manager.request_scope(request_id, request):
            return _dispatch(manager, request, request_id, confirmed_view, encoded_frame_slot)
    return _dispatch(manager, request, request_id, confirmed_view, encoded_frame_slot)


def _dispatch_with_frame(
    manager: SessionManager,
    request: dict[str, Any],
    request_id: str | None = None,
    confirmed_view: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], bytes | None]:
    slot: list[bytes | None] = [None]
    previous = getattr(_PREFLIGHT_FRAME, "slot", None)
    _PREFLIGHT_FRAME.slot = slot
    try:
        response = dispatch(manager, request, request_id, confirmed_view)
    finally:
        _PREFLIGHT_FRAME.slot = previous
    return response, slot[0]


def _dispatch(
    manager: SessionManager,
    request: dict[str, Any],
    request_id: str | None,
    confirmed_view: dict[str, Any] | None,
    encoded_frame_slot: list[bytes | None] | None = None,
) -> dict[str, Any]:
    kind = request.get("kind")
    response_preflight = _state_response_preflight(request_id, encoded_frame_slot=encoded_frame_slot)
    if kind == "initialize":
        return manager.initialize()
    if kind == "openSession":
        return manager.open_session(
            request["source"],
            request.get("backend"),
            int(request.get("pageSize", 200)),
            request.get("mode"),
            request.get("requestedSessionId"),
            int(request["columnOffset"]),
            int(request["columnLimit"]),
            request.get("cloneFrom"),
            request_id,
        )
    if kind == "getPage":
        return _with_view_request_id(
            manager.get_page(
                request["sessionId"],
                int(request["revision"]),
                int(request.get("offset", 0)),
                int(request.get("limit", 200)),
                request.get("filterModel", {"filters": [], "sort": []}),
                int(request["columnOffset"]),
                int(request["columnLimit"]),
                response_preflight=_state_response_preflight(
                    request_id, request["viewRequestId"], encoded_frame_slot=encoded_frame_slot
                ),
                request_id=request_id,
                confirmed_view=confirmed_view,
            ),
            request,
        )
    if kind == "getSummary":
        return _with_view_request_id(
            manager.get_summary(
                request["sessionId"],
                int(request["revision"]),
                request.get("filterModel", {"filters": [], "sort": []}),
                request.get("columnIds"),
            ),
            request,
        )
    if kind == "getDatasetStats":
        return _with_view_request_id(
            manager.get_dataset_stats(
                request["sessionId"],
                int(request["revision"]),
                request.get("filterModel", {"filters": [], "sort": []}),
            ),
            request,
        )
    if kind == "getColumnValues":
        return _with_view_request_id(
            manager.get_column_values(
                request["sessionId"],
                int(request["revision"]),
                request["column"],
                request.get("filterModel", {"filters": [], "sort": []}),
                request.get("search"),
                int(request.get("limit", 100)),
            ),
            request,
        )
    if kind == "getColumnPairAnalysis":
        return _with_view_request_id(
            manager.get_column_pair_analysis(
                request["sessionId"],
                int(request["revision"]),
                request.get("filterModel", {"filters": [], "sort": []}),
                request["columnIds"],
            ),
            request,
        )
    if kind == "scanDataHealth":
        return _with_view_request_id(
            manager.scan_data_health(
                request["sessionId"],
                int(request["revision"]),
                request.get("filterModel", {"filters": [], "sort": []}),
                request.get("columnIds"),
            ),
            request,
        )
    if kind == "findCells":
        return _with_view_request_id(
            manager.find_cells(
                request["sessionId"],
                int(request["revision"]),
                request["filterModel"],
                request["query"],
                match_case=request["matchCase"],
                whole_cell=request["wholeCell"],
                backward=request["direction"] == "previous",
                column_ids=request.get("columnIds"),
                start=request.get("from"),
                include_start=request.get("includeFrom", False),
                include_position=request.get("includePosition", False),
            ),
            request,
        )
    if kind == "describeLookupFile":
        return manager.describe_lookup_file(request["sessionId"], int(request["revision"]), request["file"])
    if kind == "previewStep":
        return manager.preview_step(
            request["sessionId"],
            int(request["revision"]),
            request["step"],
            int(request.get("offset", 0)),
            int(request.get("limit", 200)),
            request.get("replaceStepId"),
            int(request["columnOffset"]),
            int(request["columnLimit"]),
            response_preflight=response_preflight,
            confirmed_view=confirmed_view,
        )
    if kind == "inspectStep":
        return manager.inspect_step(
            request["sessionId"],
            int(request["revision"]),
            request["stepId"],
            int(request.get("offset", 0)),
            int(request.get("limit", 200)),
            int(request["columnOffset"]),
            int(request["columnLimit"]),
        )
    if kind == "applyDraft":
        return manager.apply_draft(
            request["sessionId"],
            int(request["revision"]),
            int(request.get("offset", 0)),
            int(request.get("limit", 200)),
            int(request["columnOffset"]),
            int(request["columnLimit"]),
            response_preflight=response_preflight,
            confirmed_view=confirmed_view,
        )
    if kind == "discardDraft":
        return manager.discard_draft(
            request["sessionId"],
            int(request["revision"]),
            int(request.get("offset", 0)),
            int(request.get("limit", 200)),
            int(request["columnOffset"]),
            int(request["columnLimit"]),
            response_preflight=response_preflight,
            confirmed_view=confirmed_view,
        )
    if kind == "undoStep":
        return manager.undo_step(
            request["sessionId"],
            int(request["revision"]),
            int(request.get("offset", 0)),
            int(request.get("limit", 200)),
            int(request["columnOffset"]),
            int(request["columnLimit"]),
            response_preflight=response_preflight,
            confirmed_view=confirmed_view,
        )
    if kind == "redoStep":
        return _with_view_request_id(
            manager.redo_step(
                request["sessionId"],
                int(request["revision"]),
                int(request["offset"]),
                int(request["limit"]),
                int(request["columnOffset"]),
                int(request["columnLimit"]),
                response_preflight=_state_response_preflight(
                    request_id, request["viewRequestId"], encoded_frame_slot=encoded_frame_slot
                ),
                confirmed_view=confirmed_view,
            ),
            request,
        )
    if kind == "exportData":
        return manager.export_data(
            request["sessionId"],
            int(request["revision"]),
            request["path"],
            request["options"],
            request["targetIdentity"],
        )
    if kind == "generateRunnableScript":
        return manager.generate_runnable_script(
            request["sessionId"],
            int(request["revision"]),
        )
    if kind == "closeSession":
        return manager.close_session(request["sessionId"], int(request["revision"]))
    raise ProtocolError(f"Unsupported request kind: {kind}")


def _with_view_request_id(response: dict[str, Any], request: dict[str, Any]) -> dict[str, Any]:
    correlated = dict(response)
    correlated["viewRequestId"] = request["viewRequestId"]
    return correlated


def _state_response_preflight(
    request_id: str | None,
    view_request_id: str | None = None,
    *,
    encoded_frame_slot: list[bytes | None] | None = None,
) -> Callable[[dict[str, Any]], int] | None:
    if request_id is None:
        return None

    def preflight(response: dict[str, Any]) -> int:
        correlated = response if view_request_id is None else {**response, "viewRequestId": view_request_id}
        envelope = response_envelope(request_id, correlated)
        try:
            frame = encode_response_frame(envelope, MAX_RESPONSE_FRAME_BYTES)
        except ResponseFrameTooLargeError:
            raise ResponsePayloadError(
                "The correlated state response exceeds the "
                f"{MAX_RESPONSE_FRAME_BYTES:,}-byte transport frame limit including RS. "
                "Request fewer rows or columns.",
                "response_too_large",
            ) from None
        except (ResponseEncodingError, TypeError, ValueError, OverflowError, RecursionError, UnicodeError) as error:
            raise ResponsePayloadError(
                "The correlated state response could not be encoded as strict JSON. Request fewer rows or columns.",
                "response_encoding_failed",
            ) from error
        if encoded_frame_slot is not None:
            encoded_frame_slot[0] = frame
        empty_envelope_bytes = (
            len(
                json.dumps(
                    response_envelope(request_id, {}),
                    ensure_ascii=False,
                    allow_nan=False,
                    separators=(",", ":"),
                ).encode("utf-8")
            )
            + 1
        )
        view_id_bytes = 0
        if view_request_id is not None and "viewRequestId" not in response:
            encoded_view_id = json.dumps(
                {"viewRequestId": view_request_id},
                ensure_ascii=False,
                allow_nan=False,
                separators=(",", ":"),
            ).encode("utf-8")
            view_id_bytes = len(encoded_view_id) - (1 if response else 2)
        return len(frame) - empty_envelope_bytes + 2 - view_id_bytes

    return preflight


def main() -> int:
    protocol_output = isolate_standalone_protocol_output() if hasattr(sys.stdin, "buffer") else sys.stdout
    manager = SessionManager()
    write_lock = threading.Lock()
    pending_lock = threading.Lock()
    pending: dict[str, Future[tuple[dict[str, Any], bytes | None]]] = {}
    live_requests: dict[str, dict[str, Any]] = {}
    cancelled_requests: set[str] = set()
    live_priorities: dict[str, str] = {}
    live_counts = {"interactive": 0, "background": 0}
    progress_state: dict[str, tuple[float, Any]] = {}
    progress_lock = threading.Lock()
    transport_failed = threading.Event()
    terminal_error: _TerminalTransportError | None = None
    terminal_error_lock = threading.Lock()

    def record_terminal_failure(error: _TerminalTransportError) -> None:
        nonlocal terminal_error
        with terminal_error_lock:
            if terminal_error is not None:
                return
            terminal_error = error
        _report_terminal_transport_error(error)

    publisher = _ResponsePublisher(
        protocol_output,
        write_lock,
        transport_failed,
        record_terminal_failure,
    )

    def publish_progress(request_id: str, payload: dict[str, Any]) -> None:
        stage = str(payload.get("stage") or "work")[:64] or "work"
        message = bounded_diagnostic(str(payload.get("message") or "Working"), 512)
        completed = payload.get("completed")
        total = payload.get("total")
        if not isinstance(completed, int) or isinstance(completed, bool) or completed < 0:
            completed = None
        if not isinstance(total, int) or isinstance(total, bool) or total < 0:
            total = None
        key = (stage, message, completed, total)
        now = monotonic()
        with progress_lock:
            previous = progress_state.get(request_id)
            if previous is not None:
                if previous[1] == key:
                    return
                if previous[1][0] == stage and now - previous[0] < 0.05 and completed != total:
                    return
            progress_state[request_id] = (now, key)
        update: dict[str, Any] = {"kind": "progress", "stage": stage, "message": message}
        if completed is not None:
            update["completed"] = completed
        if total is not None:
            update["total"] = total
        publisher.publish(response_envelope(request_id, update))

    def run_request(
        request: dict[str, Any],
        request_id: str,
        confirmed_view: dict[str, Any] | None,
    ) -> tuple[dict[str, Any], bytes | None]:
        with bind_request_progress(lambda payload: publish_progress(request_id, payload)):
            return _dispatch_with_frame(manager, request, request_id, confirmed_view)

    def complete(
        request_id: str, view_request_id: str | None, future: Future[tuple[dict[str, Any], bytes | None]]
    ) -> None:
        try:
            with pending_lock:
                was_cancelled = request_id in cancelled_requests
                if was_cancelled:
                    cancelled_requests.discard(request_id)
            encoded_frame: bytes | None = None
            if future.cancelled() or was_cancelled:
                if not future.cancelled():
                    with suppress(BaseException):
                        future.result()
                response: dict[str, Any] = {"kind": "cancelled", "targetRequestId": request_id}
            else:
                try:
                    response, encoded_frame = future.result()
                except CancelledError:
                    response = {"kind": "cancelled", "targetRequestId": request_id}
                except request_error_types() as error:
                    response = response_for_error(error)
            if response.get("kind") in {"error", "cancelled"} and view_request_id:
                response["viewRequestId"] = view_request_id
                encoded_frame = None
            publisher.publish(response_envelope(request_id, response), encoded_frame=encoded_frame)
        finally:
            with progress_lock:
                progress_state.pop(request_id, None)
            _release_live_request(
                pending,
                live_priorities,
                live_counts,
                pending_lock,
                request_id,
                live_requests=live_requests,
            )

    interactive_executor = ThreadPoolExecutor(
        max_workers=INTERACTIVE_WORKERS,
        thread_name_prefix="openwrangler-interactive",
    )
    background_executor = ThreadPoolExecutor(
        max_workers=BACKGROUND_WORKERS,
        thread_name_prefix="openwrangler-background",
    )
    try:
        for payload in _iter_request_payloads(sys.stdin):
            if transport_failed.is_set():
                break
            request_id = request_id_for_payload(payload)
            if request_id is None:
                raise _TerminalTransportError("request frame has no bounded correlation ID")
            view_request_id = view_request_id_for_payload(payload)
            if _is_live_request(live_priorities, pending_lock, request_id):
                raise _TerminalTransportError("request frame reused a live correlation ID")
            admitted = False
            submitted = False
            try:
                request_id, priority, request, confirmed_view = decode_envelope(payload)
                view_request_id = request.get("viewRequestId")
                if request["kind"] == "cancelRequest":
                    target = str(request["targetRequestId"])
                    if _cancel_pending_future(pending, pending_lock, target) or _cancel_running_request(
                        manager,
                        pending,
                        pending_lock,
                        live_requests,
                        cancelled_requests,
                        target,
                    ):
                        response = {"kind": "cancelled", "targetRequestId": target}
                    else:
                        response = error_response(
                            "The target request is already running, complete, or unknown and cannot be cancelled.",
                            code="cancellation_unavailable",
                        )
                    if not publisher.publish(response_envelope(request_id, response)):
                        break
                    continue
                admission = _reserve_live_request(
                    live_priorities,
                    live_counts,
                    pending_lock,
                    request_id,
                    priority,
                )
                if admission == "duplicate":
                    raise _TerminalTransportError("request frame reused a live correlation ID")
                if admission == "capacity":
                    response = error_response(
                        f"The runtime has reached its bounded {priority} work limit; "
                        "retry after an earlier request completes.",
                        code="server_busy",
                    )
                    if view_request_id:
                        response["viewRequestId"] = view_request_id
                    if not publisher.publish(response_envelope(request_id, response)):
                        break
                    continue
                admitted = True
                if request["kind"] == "openSession":
                    # CPython imports and native backend initialization must
                    # run on this process-owned thread. In particular, loading
                    # Pandas after Polars from a Windows worker can deadlock.
                    manager.prepare_backend(request["source"], request.get("backend"))
                executor = background_executor if priority == "background" else interactive_executor
                future = executor.submit(run_request, request, request_id, confirmed_view)
                with pending_lock:
                    pending[request_id] = future
                    live_requests[request_id] = request
                future.add_done_callback(
                    lambda done, current=request_id, view=view_request_id: complete(current, view, done)
                )
                del future
                submitted = True
            except _TerminalTransportError:
                raise
            except request_error_types() as error:
                response = response_for_error(error)
                if view_request_id:
                    response["viewRequestId"] = view_request_id
                if not publisher.publish(response_envelope(request_id, response)):
                    break
            finally:
                if admitted and not submitted:
                    _release_live_request(
                        pending,
                        live_priorities,
                        live_counts,
                        pending_lock,
                        request_id,
                    )
    except _TerminalTransportError as error:
        publisher.fail(error)
    finally:
        _shutdown_runtime(
            manager,
            (interactive_executor, background_executor),
            pending,
            pending_lock,
        )
    return 1 if transport_failed.is_set() or terminal_error is not None else 0


def _shutdown_runtime(
    manager: SessionManager,
    executors: tuple[ThreadPoolExecutor, ...],
    pending: dict[str, Future[Any]],
    pending_lock: threading.Lock,
) -> None:
    """Begin cleanup immediately at EOF and wait only for the shutdown grace."""
    with pending_lock:
        futures = list(pending.values())

    # Cancel work that has not acquired a worker before session cleanup can
    # dispose its engine. Running work is handled by SessionManager.close_all,
    # which interrupts only engines that explicitly advertise that ability.
    for future in futures:
        future.cancel()
    for executor in executors:
        executor.shutdown(wait=False, cancel_futures=True)

    cleanup_complete = threading.Event()

    def close_manager() -> None:
        try:
            manager.close_all()
        finally:
            cleanup_complete.set()

    cleanup_thread = threading.Thread(
        target=close_manager,
        name="openwrangler-runtime-cleanup",
        daemon=True,
    )
    cleanup_thread.start()

    deadline = monotonic() + SHUTDOWN_GRACE_SECONDS
    cleanup_complete.wait(max(0.0, deadline - monotonic()))
    # Drained cancellations are done without a worker notifying futures.wait().
    wait([future for future in futures if not future.done()], timeout=max(0.0, deadline - monotonic()))


def _cancel_pending_future(
    pending: dict[str, Future[Any]],
    pending_lock: threading.Lock,
    target_request_id: str,
) -> bool:
    """Cancel only work that has not started; running results remain authoritative."""
    with pending_lock:
        future = pending.get(target_request_id)
    return bool(future is not None and future.cancel())


def _iter_request_payloads(stream: Any) -> Iterator[Any]:
    source = getattr(stream, "buffer", stream)
    reader = getattr(source, "read1", None)
    if not callable(reader):
        reader = getattr(source, "read", None)
    if callable(reader):

        def chunks() -> Iterator[Any]:
            while True:
                chunk = reader(65_536)
                if chunk == b"" or chunk == "":
                    return
                yield chunk

        chunk_source: Any = chunks()
    else:
        chunk_source = source

    pending = bytearray()
    for chunk in chunk_source:
        if isinstance(chunk, str):
            try:
                encoded = chunk.encode("utf-8")
            except UnicodeEncodeError as error:
                raise _TerminalTransportError("request frame is not valid UTF-8") from error
        elif isinstance(chunk, (bytes, bytearray)):
            encoded = bytes(chunk)
        else:
            raise _TerminalTransportError("request frame must be UTF-8 text or bytes")
        cursor = 0
        while True:
            separator = encoded.find(RECORD_SEPARATOR_BYTES, cursor)
            if separator == -1:
                remainder = encoded[cursor:]
                if len(pending) + len(remainder) > MAX_REQUEST_FRAME_BYTES:
                    raise _TerminalTransportError(
                        f"request frame exceeds the {MAX_REQUEST_FRAME_BYTES}-byte limit including RS"
                    )
                pending.extend(remainder)
                break
            piece = encoded[cursor : separator + 1]
            if len(pending) + len(piece) > MAX_REQUEST_FRAME_BYTES:
                raise _TerminalTransportError(
                    f"request frame exceeds the {MAX_REQUEST_FRAME_BYTES}-byte limit including RS"
                )
            pending.extend(piece)
            payload = _decode_request_frame(bytes(pending))
            pending.clear()
            cursor = separator + 1
            if payload is not None:
                yield payload
    if pending:
        try:
            decode_request_payload(
                bytes(pending),
                record_terminated=True,
                maximum_bytes=MAX_REQUEST_FRAME_BYTES,
            )
        except RequestFrameError as error:
            raise _TerminalTransportError(str(error)) from error


def _decode_request_frame(frame: Any) -> Any | None:
    try:
        return decode_request_payload(
            frame,
            record_terminated=True,
            maximum_bytes=MAX_REQUEST_FRAME_BYTES,
        )
    except RequestFrameError as error:
        raise _TerminalTransportError(str(error)) from error


def _is_live_request(
    live_priorities: Mapping[str, str],
    pending_lock: threading.Lock,
    request_id: str,
) -> bool:
    with pending_lock:
        return request_id in live_priorities


def _reserve_live_request(
    live_priorities: dict[str, str],
    live_counts: dict[str, int],
    pending_lock: threading.Lock,
    request_id: str,
    priority: str,
) -> str:
    with pending_lock:
        if request_id in live_priorities:
            return "duplicate"
        limit = MAX_BACKGROUND_LIVE_REQUESTS if priority == "background" else MAX_INTERACTIVE_LIVE_REQUESTS
        if live_counts[priority] >= limit:
            return "capacity"
        live_priorities[request_id] = priority
        live_counts[priority] += 1
    return "admitted"


def _cancel_running_request(
    manager: SessionManager,
    pending: dict[str, Future[Any]],
    pending_lock: threading.Lock,
    live_requests: dict[str, dict[str, Any]],
    cancelled_requests: set[str],
    target_request_id: str,
) -> bool:
    with pending_lock:
        future = pending.get(target_request_id)
        request = live_requests.get(target_request_id)
    if future is None or request is None or future.done():
        return False
    if request.get("kind") not in {
        "openSession",
        "getPage",
        "getSummary",
        "getDatasetStats",
        "getColumnValues",
        "getColumnPairAnalysis",
        "scanDataHealth",
        "findCells",
        "describeLookupFile",
    }:
        return False
    cancel_request = getattr(manager, "cancel_request", None)
    if not callable(cancel_request) or not cancel_request(target_request_id):
        return False
    with pending_lock:
        if target_request_id not in pending:
            return False
        cancelled_requests.add(target_request_id)
    return True


def _release_live_request(
    pending: dict[str, Future[Any]],
    live_priorities: dict[str, str],
    live_counts: dict[str, int],
    pending_lock: threading.Lock,
    request_id: str,
    *,
    live_requests: dict[str, dict[str, Any]] | None = None,
) -> None:
    with pending_lock:
        pending.pop(request_id, None)
        if live_requests is not None:
            live_requests.pop(request_id, None)
        priority = live_priorities.pop(request_id, None)
        if priority is not None:
            live_counts[priority] -= 1


def _report_terminal_transport_error(error: _TerminalTransportError) -> None:
    diagnostic = bounded_diagnostic(str(error), MAX_DIAGNOSTIC_BYTES)
    try:
        sys.stderr.write(f"Open Wrangler runtime transport error: {diagnostic}\n")
        sys.stderr.flush()
    except Exception:
        return


if __name__ == "__main__":
    raise SystemExit(main())
