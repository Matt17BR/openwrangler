from __future__ import annotations

import threading
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any


class RequestCancelledError(Exception):
    """Raised when the active runtime request was cancelled cooperatively."""


_progress_state = threading.local()


@contextmanager
def bind_request_progress(reporter: Any | None) -> Iterator[None]:
    previous = getattr(_progress_state, "reporter", None)
    _progress_state.reporter = reporter
    try:
        yield
    finally:
        _progress_state.reporter = previous


@contextmanager
def bind_request_cancellation(cancelled: threading.Event, request_id: str | None = None) -> Iterator[None]:
    previous = getattr(_progress_state, "cancellation", None)
    _progress_state.cancellation = (cancelled, request_id)
    try:
        yield
    finally:
        _progress_state.cancellation = previous


def report_progress(
    stage: str,
    message: str,
    *,
    completed: int | None = None,
    total: int | None = None,
) -> None:
    check_request_cancelled()
    reporter = getattr(_progress_state, "reporter", None)
    if reporter is None:
        return
    payload: dict[str, Any] = {"kind": "progress", "stage": stage, "message": message}
    if completed is not None:
        payload["completed"] = completed
    if total is not None:
        payload["total"] = total
    reporter(payload)


def active_cancellation_event() -> threading.Event | None:
    current = getattr(_progress_state, "cancellation", None)
    if current is None:
        return None
    event = current[0]
    return event if isinstance(event, threading.Event) else None


def active_request_id() -> str | None:
    current = getattr(_progress_state, "cancellation", None)
    if current is None:
        return None
    request_id = current[1]
    return request_id if isinstance(request_id, str) else None


def request_cancelled() -> bool:
    event = active_cancellation_event()
    return bool(event is not None and event.is_set())


def check_request_cancelled() -> None:
    if request_cancelled():
        raise RequestCancelledError("The request was cancelled.")
