"""Dataset glob, streaming, progress, cancellation, and runnable-script contracts."""

from __future__ import annotations

import json
import subprocess
import sys
import threading
from collections.abc import Iterator
from io import StringIO
from pathlib import Path
from typing import Any

import polars as pl
import pytest

import openwrangler_runtime.server as server
from openwrangler_runtime.datasets import DatasetError, resolve_dataset, resolve_dataset_options
from openwrangler_runtime.engines import EngineError, PolarsEngine
from openwrangler_runtime.export_target import _regular_file_identity
from openwrangler_runtime.progress import (
    RequestCancelledError,
    bind_request_progress,
    report_progress,
)
from openwrangler_runtime.response_framing import RECORD_SEPARATOR
from openwrangler_runtime.session import SessionManager

PAGE_SIZE = 20
COLUMN_LIMIT = 50


def _write_hive_parquet(root: Path, years: tuple[int, ...] = (2023, 2024)) -> Path:
    dataset = root / "sales_hive"
    dataset.mkdir()
    for year in years:
        for month in (1, 2):
            directory = dataset / f"year={year}" / f"month={month}"
            directory.mkdir(parents=True)
            pl.DataFrame(
                {
                    "id": [float(year * 10 + month), float(year * 10 + month + 1)],
                    "amount": [float(month), float(year - 2000)],
                }
            ).write_parquet(directory / "part.parquet")
    return dataset


def _write_csv_dataset(root: Path, suffix: str = "csv", delimiter: str = ",") -> Path:
    dataset = root / f"parts_{suffix}"
    dataset.mkdir()
    for index in range(2):
        (dataset / f"part-{index}.{suffix}").write_text(
            f"id{delimiter}name\n{index}{delimiter}alpha\n{index + 10}{delimiter}beta\n",
            encoding="utf-8",
        )
    return dataset


def _source(path: Path, **import_options: Any) -> dict[str, Any]:
    return {
        "kind": "file",
        "label": path.name,
        "path": str(path),
        "uri": path.as_uri(),
        "importOptions": {"glob": "**/*.parquet", "hivePartitioning": True, **import_options},
    }


def _open(manager: SessionManager, source: dict[str, Any], backend: str) -> dict[str, Any]:
    return manager.open_session(
        source,
        backend=backend,
        mode="editing",
        page_size=PAGE_SIZE,
        column_offset=0,
        column_limit=COLUMN_LIMIT,
    )


def _assert_dataset_page(opened: dict[str, Any], expected_rows: int) -> None:
    assert opened["kind"] == "sessionOpened"
    assert [column["name"] for column in opened["metadata"]["schema"]] == ["id", "amount", "year", "month"]
    page = opened["page"]
    assert page["totalRows"] == expected_rows
    assert len(page["rows"]) == expected_rows


@pytest.mark.parametrize("backend", ["polars", "duckdb"])
def test_hive_parquet_dataset_opens_as_one_table(tmp_path: Path, backend: str) -> None:
    dataset = _write_hive_parquet(tmp_path)
    manager = SessionManager()
    try:
        opened = _open(manager, _source(dataset), backend)
        _assert_dataset_page(opened, 8)
        rows = [[cell["raw"] for cell in row["values"]] for row in opened["page"]["rows"]]
        assert rows[0][2:] == [2023, 1]
        assert rows[-1][2:] == [2024, 2]
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["polars", "duckdb"])
@pytest.mark.parametrize(("suffix", "delimiter"), [("csv", ","), ("tsv", "\t")])
def test_csv_and_tsv_glob_datasets(tmp_path: Path, backend: str, suffix: str, delimiter: str) -> None:
    dataset = _write_csv_dataset(tmp_path, suffix, delimiter)
    manager = SessionManager()
    try:
        source = _source(dataset, glob=f"**/*.{suffix}", hivePartitioning=False)
        source["importOptions"].pop("hivePartitioning")
        opened = _open(manager, source, backend)
        assert opened["kind"] == "sessionOpened"
        assert [column["name"] for column in opened["metadata"]["schema"]] == ["id", "name"]
        assert opened["page"]["totalRows"] == 4
    finally:
        manager.close_all()


def test_dataset_protocol_validation_and_option_bounds() -> None:
    with pytest.raises(DatasetError, match="relative"):
        resolve_dataset_options({"glob": "/absolute/*.parquet"})
    with pytest.raises(DatasetError, match="portable path segments"):
        resolve_dataset_options({"glob": "../*.parquet"})
    with pytest.raises(DatasetError, match="must select"):
        resolve_dataset_options({"glob": "**/*.jsonl"})
    with pytest.raises(DatasetError, match="Parquet"):
        resolve_dataset_options({"glob": "**/*.csv", "hivePartitioning": True})
    with pytest.raises(DatasetError, match="between 64 and 65536"):
        resolve_dataset_options({"glob": "**/*.parquet", "memoryLimitMb": 32})


def test_dataset_rejects_symlink_escape_and_empty_matches(tmp_path: Path) -> None:
    dataset = _write_hive_parquet(tmp_path)
    outside = tmp_path / "outside.parquet"
    pl.DataFrame({"id": [99.0], "amount": [1.0]}).write_parquet(outside)
    (dataset / "escape.parquet").symlink_to(outside)
    with pytest.raises(DatasetError, match="outside"):
        resolve_dataset(dataset, {"glob": "**/*.parquet", "hivePartitioning": True})
    empty = tmp_path / "empty"
    empty.mkdir()
    with pytest.raises(DatasetError, match="No files match"):
        resolve_dataset(empty, {"glob": "**/*.parquet"})


def test_dataset_source_change_and_export_path_safety(tmp_path: Path) -> None:
    dataset = _write_hive_parquet(tmp_path)
    manager = SessionManager()
    try:
        opened = _open(manager, _source(dataset), "duckdb")
        session_id = opened["metadata"]["sessionId"]
        with pytest.raises(EngineError, match="inside the active dataset directory"):
            manager.export_data(
                session_id,
                0,
                str(dataset / "cleaned.parquet"),
                {"format": "parquet"},
            )
        extra = dataset / "year=2025" / "month=1"
        extra.mkdir(parents=True)
        pl.DataFrame({"id": [1.0], "amount": [2.0]}).write_parquet(extra / "part.parquet")
        with pytest.raises(EngineError, match="changed or is no longer available"):
            manager.get_page(session_id, 0, 0, 10, {"filters": [], "sort": []}, 0, COLUMN_LIMIT)
    finally:
        manager.close_all()


def test_dataset_resolution_reports_progress_for_glob_and_parquet(tmp_path: Path) -> None:
    dataset = _write_hive_parquet(tmp_path)
    events: list[dict[str, Any]] = []
    with bind_request_progress(events.append):
        resolution = resolve_dataset(dataset, {"glob": "year=*/month=*/*.parquet", "hivePartitioning": True})
    assert len(resolution.files) == 4
    assert any(
        event["stage"] == "discover" and event.get("completed") == 4 and event.get("total") == 4 for event in events
    )


def test_polars_request_cancellation_interrupts_active_query_state() -> None:
    engine = PolarsEngine()
    cancelled = threading.Event()

    class Query:
        def cancel(self) -> None:
            cancelled.set()

    query = Query()
    _enter = engine.request_scope("request-1")
    with _enter:
        with engine._query_lock:
            engine._active_queries["request-1"] = {query}  # type: ignore[attr-defined]
        assert engine.cancel_request("request-1") is True
        with pytest.raises(RequestCancelledError):
            report_progress("scan", "should stop")
    assert cancelled.is_set()
    engine.close()


def test_server_emits_correlated_progress_frames(monkeypatch: pytest.MonkeyPatch) -> None:
    class ProgressManager:
        def request_scope(self, _request_id: str, _request: dict[str, Any]) -> Any:
            from contextlib import nullcontext

            return nullcontext()

        def get_summary(self, *_args: Any) -> dict[str, Any]:
            report_progress("scan", "Profiling dataset files", completed=1, total=2)
            report_progress("scan", "Profiling dataset files", completed=2, total=2)
            return {"kind": "summary", "revision": 0, "summaries": []}

        def close_all(self) -> None:
            return None

    request = {
        "protocolVersion": 5,
        "requestId": "profile-progress",
        "priority": "interactive",
        "request": {
            "kind": "getSummary",
            "sessionId": "session",
            "revision": 0,
            "viewRequestId": "view-profile",
            "filterModel": {"logic": "and", "filters": [], "sort": []},
            "columnIds": ["c:value"],
        },
    }
    monkeypatch.setattr(server, "SessionManager", ProgressManager)
    monkeypatch.setattr(server.sys, "stdin", StringIO(f"{json.dumps(request)}{RECORD_SEPARATOR}"))
    output = StringIO()
    monkeypatch.setattr(server.sys, "stdout", output)
    assert server.main() == 0
    frames = [json.loads(frame) for frame in output.getvalue().split(RECORD_SEPARATOR) if frame]
    progress = [frame for frame in frames if frame["response"]["kind"] == "progress"]
    assert progress and all(frame["requestId"] == "profile-progress" for frame in progress)
    assert progress[-1]["response"] == {
        "kind": "progress",
        "stage": "scan",
        "message": "Profiling dataset files",
        "completed": 2,
        "total": 2,
    }
    assert frames[-1]["response"]["kind"] == "summary"


def test_server_cancels_running_read_request_through_engine_cancel(monkeypatch: pytest.MonkeyPatch) -> None:
    started = threading.Event()
    release = threading.Event()
    cancelled = threading.Event()

    class CancelManager:
        def request_scope(self, _request_id: str, _request: dict[str, Any]) -> Any:
            from contextlib import nullcontext

            return nullcontext()

        def get_summary(self, *_args: Any) -> dict[str, Any]:
            started.set()
            if not release.wait(2):
                raise TimeoutError("The running summary was not released.")
            return {"kind": "summary", "revision": 0, "summaries": []}

        def cancel_request(self, target: str) -> bool:
            if target != "running-profile":
                return False
            cancelled.set()
            release.set()
            return True

        def close_all(self) -> None:
            release.set()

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

    def input_frames() -> Iterator[str]:
        yield f"{json.dumps(profile)}{RECORD_SEPARATOR}"
        assert started.wait(1)
        yield f"{json.dumps(cancellation)}{RECORD_SEPARATOR}"

    monkeypatch.setattr(server, "SessionManager", CancelManager)
    monkeypatch.setattr(server.sys, "stdin", input_frames())
    output = StringIO()
    monkeypatch.setattr(server.sys, "stdout", output)
    assert server.main() == 0
    assert cancelled.is_set()
    responses = {
        frame["requestId"]: frame["response"]
        for frame in (json.loads(item) for item in output.getvalue().split(RECORD_SEPARATOR) if item)
    }
    assert responses["cancel-running-profile"] == {"kind": "cancelled", "targetRequestId": "running-profile"}
    assert responses["running-profile"] == {
        "kind": "cancelled",
        "targetRequestId": "running-profile",
        "viewRequestId": "running-view",
    }


@pytest.mark.parametrize("backend", ["polars", "duckdb"])
def test_dataset_runnable_script_executes_and_matches_live_export(tmp_path: Path, backend: str) -> None:
    dataset = _write_hive_parquet(tmp_path)
    manager = SessionManager()
    try:
        opened = _open(manager, _source(dataset), backend)
        session_id = opened["metadata"]["sessionId"]
        column = next(item for item in opened["metadata"]["schema"] if item["name"] == "amount")
        step = {
            "id": "rename-amount",
            "kind": "renameColumn",
            "params": {"column": {"id": column["id"], "name": column["name"]}, "newName": "total"},
        }
        preview = manager.preview_step(session_id, 0, step, 0, PAGE_SIZE, column_offset=0, column_limit=COLUMN_LIMIT)
        applied = manager.apply_draft(session_id, preview["metadata"]["revision"], 0, PAGE_SIZE, 0, COLUMN_LIMIT)
        revision = applied["metadata"]["revision"]
        code = manager.generate_runnable_script(session_id, revision)["code"]
        assert len(code.splitlines()) < 160
        script = tmp_path / f"run_{backend}_dataset.py"
        script.write_text(code, encoding="utf-8")
        live = tmp_path / f"live-{backend}.parquet"
        scripted = tmp_path / f"scripted-{backend}.parquet"
        live.touch()
        device, inode = _regular_file_identity(live)
        manager.export_data(
            session_id,
            revision,
            str(live),
            {"format": "parquet"},
            {"device": str(device), "inode": str(inode)},
        )
        completed = subprocess.run(
            [sys.executable, str(script), str(dataset), str(scripted)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert completed.returncode == 0, completed.stderr
        assert pl.read_parquet(live).to_dicts() == pl.read_parquet(scripted).to_dicts()
    finally:
        manager.close_all()
