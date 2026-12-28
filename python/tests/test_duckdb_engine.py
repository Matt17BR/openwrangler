from __future__ import annotations

import gc
import glob
import inspect
import json
import os
import subprocess
import sys
import weakref
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from decimal import Decimal
from math import isnan
from pathlib import Path
from threading import Event
from typing import Any

import duckdb
import pytest
from duckdb.sqltypes import BIGINT
from duckdb_test_support import (
    assert_same_relation,
    bound_ref,
    bound_step,
    execute_generated,
    export_generated_native,
    export_options,
    install_conversion_guards,
    notebook_relation_source,
    reserve_export_target,
    rows,
    source_relation,
    step,
)

import __main__
import openwrangler_runtime.engines.duckdb_engine as duckdb_runtime
from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.duckdb_tables import list_duckdb_tables, validated_database_tables
from openwrangler_runtime.engines.base import DataFrameEngine, EngineError, SessionDataShape, typed_selection_value
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine, DuckDBNotebookPlan, DuckDBSqlPlan
from openwrangler_runtime.engines.registry import EngineRegistry
from openwrangler_runtime.export_target import ExportTarget, _regular_file_identity
from openwrangler_runtime.lineage import derive_lineage, source_lineage
from openwrangler_runtime.operations import operation_catalog
from openwrangler_runtime.session import SessionManager


@pytest.fixture
def database_file(tmp_path: Path) -> Path:
    quote = "'" if os.name == "nt" else '"'
    path = tmp_path / f"database {quote} exact.no-standard-suffix"
    with duckdb.connect(str(path)) as connection:
        connection.execute('CREATE SCHEMA "schema "" exact"')
        connection.execute(
            'CREATE TABLE "schema "" exact"."table; exact" '
            '(id INTEGER, "label\'exact" VARCHAR, ordinary INTEGER DEFAULT 42)'
        )
        connection.execute(
            'INSERT INTO "schema "" exact"."table; exact"(id, "label\'exact") '
            "VALUES (7, 'one'), (11, 'three'), (9, NULL)"
        )
        connection.execute("CREATE TABLE generated_values(id INTEGER, sampled DOUBLE GENERATED ALWAYS AS (random()))")
        connection.execute("INSERT INTO generated_values(id) VALUES (1), (2)")
        connection.execute('CREATE VIEW ordinary_view AS SELECT * FROM "schema "" exact"."table; exact"')
        connection.execute("CHECKPOINT")
    return path


def test_duckdb_database_table_session_retains_quoted_source_and_forces_viewing(
    database_file: Path, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    install_conversion_guards(monkeypatch)
    source = {
        "kind": "file",
        "path": str(database_file),
        "label": database_file.name,
        "importOptions": {"duckdbSchema": 'schema " exact', "duckdbTable": "table; exact"},
    }
    before = database_file.read_bytes()
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    monkeypatch.setattr(
        duckdb_runtime, "_connect", lambda: pytest.fail("Database reads must retain their own connection")
    )
    try:
        opened = manager.open_session(source, backend="duckdb", mode="editing", page_size=2)
        session_id = opened["metadata"]["sessionId"]
        session = manager.sessions[session_id]
        native = session.engine
        assert isinstance(native, DuckDBEngine) and isinstance(session.original, DuckDBSqlPlan)
        assert opened["metadata"]["mode"] == "viewing"
        assert opened["metadata"]["capabilities"] == {
            "editable": False,
            "pairAnalysis": True,
            "dataHealth": True,
            "lazy": True,
            "cancel": True,
            "find": True,
            "exportCsv": False,
            "exportParquet": False,
            "exportJsonl": False,
            "exportExcel": False,
            "exportFeather": False,
            "notebookInsert": False,
            "supportedOperations": [],
        }
        assert [column["name"] for column in opened["metadata"]["schema"]] == ["id", "label'exact", "ordinary"]
        assert [[cell["display"] for cell in row["values"]] for row in opened["page"]["rows"]] == [
            ["7", "one", "42"],
            ["11", "three", "42"],
        ]
        model = {"logic": "and", "filters": [], "sort": [{"column": "id", "direction": "desc", "nulls": "last"}]}
        page = manager.get_page(session_id, 0, 0, 10, model)["page"]
        assert [row["values"][0]["display"] for row in page["rows"]] == ["11", "9", "7"]
        assert len({row["id"] for row in page["rows"]}) == 3
        summary = manager.get_summary(session_id, 0, model, ["c:source:0"])["summaries"][0]
        assert summary["numeric"]["min"] == 7 and summary["numeric"]["max"] == 11
        assert summary["numeric"]["sum"] == 27
        assert manager.find_cells(session_id, 0, model, "9") == {
            "kind": "cellsFound",
            "revision": 0,
            "matchCount": 1,
            "match": {"row": 1, "columnId": "c:source:0", "ordinal": 1},
        }
        counted: list[Any] = []
        shape = native.shape

        def count(frame: Any) -> SessionDataShape:
            counted.append(frame)
            return shape(frame)

        with monkeypatch.context() as patch:
            patch.setattr(native, "shape", count)
            filtered_model = {
                "filters": [
                    {
                        "column": "id",
                        "type": "integer",
                        "predicates": [{"kind": "predicate", "operator": "gt", "value": 7}],
                    }
                ],
                "sort": [],
            }
            assert manager.get_page(session_id, 0, 0, 10, filtered_model)["page"]["totalRows"] == 2
            sorted_model = {**filtered_model, "sort": model["sort"]}
            sorted_page = manager.get_page(session_id, 0, 0, 10, sorted_model)["page"]
            assert len(counted) == 2  # Database tables can have volatile computed columns.
            assert [row["values"][0]["display"] for row in sorted_page["rows"]] == ["11", "9"]
        with pytest.raises(EngineError, match="Conversion Error"):
            native._terminal_rows(session.original, "SELECT CAST('invalid' AS INTEGER) FROM ow LIMIT 1")
        assert native.shape(session.original) == {"rows": 3, "columns": 3}
        with native._tracked_connection() as connection:
            assert connection.execute(
                "SELECT current_setting('enable_external_access'), current_setting('autoload_known_extensions'), "
                "current_setting('autoinstall_known_extensions'), current_setting('enable_external_file_cache')"
            ).fetchone() == (False, False, False, False)
            with pytest.raises(duckdb.PermissionException, match="disabled"):
                connection.execute("SELECT * FROM read_csv(?)", [str(tmp_path / "external.csv")]).fetchall()
        with pytest.raises(EngineError, match="viewing-only"):
            manager.preview_step(
                session_id, 0, step("cloneColumn", column={"id": "c:source:0", "name": "id"}, newName="copy"), 0, 10
            )
        with pytest.raises(EngineError, match="viewing-only"):
            manager.apply_draft(session_id, 0, 0, 10)
        with pytest.raises(EngineError, match="viewing-only"):
            manager.export_data(session_id, 0, str(tmp_path / "output.csv"), export_options("csv"))
        with pytest.raises(EngineError, match="viewing-only"):
            native.compile_plan([])
        with pytest.raises(EngineError, match="cannot be cloned"):
            manager.open_session(source, backend="duckdb", clone_from={"sessionId": session_id, "revision": 0})
        assert list(manager.sessions) == [session_id]
        assert native._database_reservation is not None
        temporary = Path(native._database_reservation.temporary.name)
        assert temporary.exists() and temporary.parent != database_file.parent
        manager.close_session(session_id, 0)
        assert not temporary.exists() and not native._active_connections
        assert not (tmp_path / "output.csv").exists()
    finally:
        manager.close_all()
    assert database_file.read_bytes() == before


def test_duckdb_database_view_is_evaluated_once_per_session(
    database_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_conversion_guards(monkeypatch)
    with duckdb.connect(str(database_file)) as writer:
        writer.execute("CREATE VIEW sampled AS SELECT id, random() AS sampled FROM range(1, 6) t(id)")
        writer.execute(
            "CREATE VIEW countdown AS WITH RECURSIVE r(n) AS "
            "(SELECT 3 UNION ALL SELECT n - 1 FROM r WHERE n > 1) SELECT n FROM r"
        )
        writer.execute("CREATE TABLE dropped(x INTEGER)")
        writer.execute("CREATE VIEW broken AS SELECT * FROM dropped")
        writer.execute("DROP TABLE dropped")
        writer.execute("CHECKPOINT")
    before = database_file.read_bytes()
    listed = {(entry["name"], entry["kind"]) for entry in list_duckdb_tables(database_file)}
    assert {("sampled", "view"), ("countdown", "view"), ("broken", "view"), ("generated_values", "table")} <= listed
    source = {
        "kind": "file",
        "path": str(database_file),
        "label": database_file.name,
        "importOptions": {"duckdbSchema": "main", "duckdbTable": "sampled"},
    }

    def displays(page: dict[str, Any]) -> list[list[str]]:
        return [[cell["display"] for cell in row["values"]] for row in page["rows"]]

    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    failed = DuckDBEngine()
    try:
        opened = manager.open_session(source, backend="duckdb", mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        assert opened["metadata"]["mode"] == "viewing" and opened["metadata"]["capabilities"]["editable"] is False
        session = manager.sessions[session_id]
        native = session.engine
        assert isinstance(native, DuckDBEngine)
        model = {"logic": "and", "filters": [], "sort": [{"column": "sampled", "direction": "desc", "nulls": "last"}]}
        sorted_page = manager.get_page(session_id, 0, 0, 10, model)["page"]
        assert displays(sorted_page) == displays(manager.get_page(session_id, 0, 0, 10, model)["page"])
        assert sorted(displays(sorted_page)) == sorted(displays(opened["page"]))
        rows = native._terminal_rows(session.original, "SELECT id, sampled FROM ow ORDER BY id")
        assert rows == native._terminal_rows(session.original, "SELECT id, sampled FROM ow ORDER BY id")
        summary = manager.get_summary(session_id, 0, model, ["c:source:1"])["summaries"][0]
        assert summary["numeric"]["max"] == max(value for _, value in rows)
        with pytest.raises(EngineError, match="viewing-only"):
            manager.apply_draft(session_id, 0, 0, 10)
        assert native._database_reservation is not None
        temporary = Path(native._database_reservation.temporary.name)
        manager.close_session(session_id, 0)
        assert not temporary.exists()
        countdown = manager.open_session(
            {**source, "importOptions": {"duckdbSchema": "main", "duckdbTable": "countdown"}}, backend="duckdb"
        )
        assert displays(countdown["page"]) == [["3"], ["2"], ["1"]]
        with pytest.raises(EngineError, match="could not run the selected view.*dropped"):
            failed.read_file(str(database_file), {"duckdbSchema": "main", "duckdbTable": "broken"})
        assert failed._closed and failed._database_reservation is None
    finally:
        manager.close_all()
        failed.close()
    assert database_file.read_bytes() == before


def test_duckdb_database_tables_number_rows_without_a_window_scan(database_file: Path) -> None:
    with duckdb.connect(str(database_file)) as writer:
        writer.execute("CREATE TABLE gaps AS SELECT range AS id, range % 2 AS parity FROM range(6)")
        writer.execute("DELETE FROM gaps WHERE id = 2")
        writer.execute('CREATE TABLE named ("RowId" INTEGER, parity INTEGER)')
        writer.execute("INSERT INTO named VALUES (10, 1), (11, 0), (12, 1)")
        writer.execute("CHECKPOINT")
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    model = {"logic": "and", "filters": [], "sort": [{"column": "parity", "direction": "desc", "nulls": "last"}]}
    try:
        for table, expected in [
            ("gaps", [["1", "1"], ["3", "1"], ["5", "1"], ["0", "0"], ["4", "0"]]),
            ("named", [["10", "1"], ["12", "1"], ["11", "0"]]),
        ]:
            opened = manager.open_session(
                {
                    "kind": "file",
                    "path": str(database_file),
                    "label": database_file.name,
                    "importOptions": {"duckdbSchema": "main", "duckdbTable": table},
                },
                backend="duckdb",
            )
            session_id = opened["metadata"]["sessionId"]
            original = manager.sessions[session_id].original
            assert isinstance(original, DuckDBSqlPlan)
            # A user column named rowid shadows DuckDB's pseudo-column.
            assert ("row_number() OVER" in original.sql) == (table == "named")
            page = manager.get_page(session_id, 0, 0, 10, model)["page"]
            assert [[cell["display"] for cell in row["values"]] for row in page["rows"]] == expected
            assert len({row["id"] for row in page["rows"]}) == len(expected)
            manager.close_session(session_id, 0)
    finally:
        manager.close_all()


def test_duckdb_database_query_fetch_and_close_are_serialized(database_file: Path) -> None:
    engine = DuckDBEngine()
    frame = engine.read_file(str(database_file), {"duckdbSchema": "main", "duckdbTable": "generated_values"})
    first = engine._terminal_rows(frame, "SELECT * FROM ow ORDER BY id")
    second = engine._terminal_rows(frame, "SELECT * FROM ow ORDER BY id")
    assert [row[0] for row in first] == [1, 2] == [row[0] for row in second]
    assert first != second and all(0 <= row[1] < 1 for row in first + second)
    entered, attempted = Event(), Event()

    def hold_fetch() -> None:
        with engine._tracked_connection() as connection:
            connection.execute("SELECT 1 UNION ALL SELECT 2")
            entered.set()
            assert attempted.wait(5)
            assert not engine._closed
            assert connection.fetchall() == [(1,), (2,)]

    def close_after_fetch() -> None:
        assert entered.wait(5)
        assert not engine._database_query_lock.acquire(blocking=False)
        attempted.set()
        engine.close()

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            read = pool.submit(hold_fetch)
            close = pool.submit(close_after_fetch)
            read.result(timeout=10)
            close.result(timeout=10)
        assert engine._closed and not engine._active_connections
        with pytest.raises(EngineError, match="closed"):
            engine.shape(frame)
    finally:
        engine.close()


def test_duckdb_database_viewers_share_spill_until_last_reader_closes(database_file: Path) -> None:
    before = database_file.read_bytes()
    first, second, later, failed = (DuckDBEngine() for _ in range(4))
    first_options = {"duckdbSchema": "main", "duckdbTable": "generated_values"}
    second_options = {"duckdbSchema": 'schema " exact', "duckdbTable": "table; exact"}
    try:
        frame = first.read_file(str(database_file), first_options)
        second_frame = second.read_file(str(database_file), second_options)
        reservation = first._database_reservation
        assert reservation is not None and second._database_reservation is reservation
        temporary = Path(reservation.temporary.name)
        assert temporary.exists() and temporary.parent != database_file.parent
        assert first._database_connection is not second._database_connection

        def threads(engine: DuckDBEngine) -> int:
            with engine._tracked_connection() as connection:
                return connection.execute("SELECT current_setting('threads')").fetchone()[0]

        default_threads = threads(first)
        assert second.header_stats(second_frame) == {
            "missingCells": 1,
            "missingRows": 1,
            "duplicateRows": 0,
            "missingValuesByColumn": [
                {"column": "id", "count": 0},
                {"column": "label'exact", "count": 1},
                {"column": "ordinary", "count": 0},
            ],
        }
        later_frame = later.read_file(str(database_file), second_options)
        assert later._database_reservation is reservation
        for engine in (first, second, later):
            with engine._tracked_connection() as connection:
                assert connection.execute(
                    "SELECT current_setting('threads'), current_setting('temp_directory'), "
                    "current_setting('enable_external_access'), current_setting('autoload_known_extensions'), "
                    "current_setting('autoinstall_known_extensions'), current_setting('enable_external_file_cache')"
                ).fetchone() == (default_threads, str(temporary), False, False, False, False)
        with pytest.raises(EngineError, match="table or view is no longer available"):
            failed.read_file(str(database_file), {"duckdbSchema": "main", "duckdbTable": "missing"})
        assert failed._closed and failed._database_reservation is None
        assert temporary.exists()
        cli = subprocess.run(
            [sys.executable, "-B", "-m", "openwrangler_runtime.duckdb_tables", "--source", str(database_file)],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert json.loads(cli.stdout) == [
            {"schema": "main", "name": "generated_values", "kind": "table"},
            {"schema": "main", "name": "ordinary_view", "kind": "view"},
            {"schema": 'schema " exact', "name": "table; exact", "kind": "table"},
        ]
        assert cli.stderr == ""
        assert first.shape(frame) == {"rows": 2, "columns": 2}
        first.close()
        first.close()
        assert first._database_reservation is None and temporary.exists()
        assert second.shape(second_frame) == {"rows": 3, "columns": 3}
        second.close()
        assert temporary.exists()
        assert later._terminal_rows(later_frame, "SELECT id, ordinary FROM ow ORDER BY id") == [
            (7, 42),
            (9, 42),
            (11, 42),
        ]
        later.close()
        assert not temporary.exists() and later._database_reservation is None
        with duckdb.connect(str(database_file)) as writer:
            assert writer.execute('SELECT id FROM "schema "" exact"."table; exact" ORDER BY id').fetchall() == [
                (7,),
                (9,),
                (11,),
            ]
    finally:
        for engine in (first, second, later, failed):
            engine.close()
    assert database_file.read_bytes() == before


def test_duckdb_database_pending_connect_retains_spill(database_file: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    before = database_file.read_bytes()
    first, pending = DuckDBEngine(), DuckDBEngine()
    options = {"duckdbSchema": "main", "duckdbTable": "generated_values"}
    first.read_file(str(database_file), options)
    reservation = first._database_reservation
    assert reservation is not None
    temporary = Path(reservation.temporary.name)
    entered, release = Event(), Event()
    connect = duckdb.connect

    def hold_connect(*args: Any, **kwargs: Any) -> Any:
        entered.set()
        assert release.wait(5)
        assert temporary.exists()
        return connect(*args, **kwargs)

    monkeypatch.setattr(duckdb, "connect", hold_connect)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            opening = pool.submit(pending.read_file, str(database_file), options)
            try:
                assert entered.wait(5)
                assert pending._database_reservation is reservation and reservation.users == 2
                first.close()
                assert temporary.exists() and reservation.users == 1
            finally:
                release.set()
            frame = opening.result(timeout=10)
        assert pending.shape(frame) == {"rows": 2, "columns": 2}
        pending.close()
        assert not temporary.exists()
    finally:
        release.set()
        first.close()
        pending.close()
    assert database_file.read_bytes() == before


def test_duckdb_database_last_release_cleans_only_its_old_directory(
    database_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = database_file.read_bytes()
    first, later = DuckDBEngine(), DuckDBEngine()
    options = {"duckdbSchema": "main", "duckdbTable": "generated_values"}
    first.read_file(str(database_file), options)
    reservation = first._database_reservation
    assert reservation is not None
    old_directory = Path(reservation.temporary.name)
    entered, release = Event(), Event()
    cleanup = reservation.temporary.cleanup
    calls: list[str] = []

    def hold_cleanup() -> None:
        calls.append("cleanup")
        entered.set()
        assert release.wait(5)
        cleanup()

    monkeypatch.setattr(reservation.temporary, "cleanup", hold_cleanup)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            closing = pool.submit(first.close)
            try:
                assert entered.wait(5)
                opening = pool.submit(later.read_file, str(database_file), options)
                frame = opening.result(timeout=5)
                assert later._database_reservation is not None and later._database_reservation is not reservation
                new_directory = Path(later._database_reservation.temporary.name)
                assert new_directory != old_directory and new_directory.exists() and old_directory.exists()
            finally:
                release.set()
            closing.result(timeout=10)
        first.close()
        assert calls == ["cleanup"] and not old_directory.exists() and new_directory.exists()
        assert later.shape(frame) == {"rows": 2, "columns": 2}
        later.close()
        assert not new_directory.exists()
    finally:
        release.set()
        first.close()
        later.close()
    assert database_file.read_bytes() == before


def test_duckdb_database_interrupt_targets_only_its_active_connection(
    database_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = database_file.read_bytes()
    first, peer = DuckDBEngine(), DuckDBEngine()
    options = {"duckdbSchema": "main", "duckdbTable": "generated_values"}
    calls: list[Any] = []
    native_interrupt = duckdb.DuckDBPyConnection.interrupt

    def record_interrupt(connection: Any) -> None:
        calls.append(connection)
        native_interrupt(connection)

    monkeypatch.setattr(duckdb.DuckDBPyConnection, "interrupt", record_interrupt)
    try:
        first_frame = first.read_file(str(database_file), options)
        peer_frame = peer.read_file(str(database_file), options)
        with first._tracked_connection() as first_connection, peer._tracked_connection() as peer_connection:
            first_connection.execute("SELECT id FROM generated_values ORDER BY id")
            peer_connection.execute("SELECT id FROM generated_values ORDER BY id")
            first.interrupt()
            assert calls == [first_connection] and first_connection is not peer_connection
            assert peer_connection.fetchall() == [(1,), (2,)]
        first.interrupt()
        assert calls == [first_connection]
        assert first.shape(first_frame) == peer.shape(peer_frame) == {"rows": 2, "columns": 2}
    finally:
        first.close()
        peer.close()
    assert database_file.read_bytes() == before


def test_duckdb_database_replaced_source_refuses_join_before_native_connect(
    database_file: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = database_file.read_bytes()
    replacement = tmp_path / "replacement.duckdb"
    retired = tmp_path / "retired.duckdb"
    with duckdb.connect(str(replacement)) as writer:
        writer.execute("CREATE TABLE generated_values AS SELECT 99 AS id")
        writer.execute("CHECKPOINT")
    replacement_before = replacement.read_bytes()
    source = {
        "kind": "file",
        "path": str(database_file),
        "label": database_file.name,
        "importOptions": {"duckdbSchema": "main", "duckdbTable": "generated_values"},
    }
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    temporary: Path | None = None
    try:
        opened = manager.open_session(source, backend="duckdb")
        session_id = opened["metadata"]["sessionId"]
        first = manager.sessions[session_id].engine
        assert isinstance(first, DuckDBEngine) and first._database_reservation is not None
        reservation = first._database_reservation
        temporary = Path(reservation.temporary.name)
        try:
            database_file.replace(retired)
        except OSError as error:
            if os.name == "nt" and getattr(error, "winerror", None) in {5, 32, 33}:
                pytest.skip(f"Windows refused replacing the open synthetic database: {error}")
            raise
        replacement.replace(database_file)
        with monkeypatch.context() as admission:
            admission.setattr(
                duckdb, "connect", lambda *_args, **_kwargs: pytest.fail("Changed source reached connect")
            )
            with pytest.raises(EngineError, match="Close the existing table viewers"):
                manager.open_session(source, backend="duckdb")
        assert list(manager.sessions) == [session_id] and not first._closed
        assert first._database_reservation is reservation and reservation.users == 1 and temporary.exists()
        manager.close_session(session_id, 0)
        assert not temporary.exists()
        reopened = manager.open_session(source, backend="duckdb")
        assert [[cell["display"] for cell in row["values"]] for row in reopened["page"]["rows"]] == [["99"]]
    finally:
        manager.close_all()
        if temporary is not None:
            assert not temporary.exists()
        if retired.exists():
            assert retired.read_bytes() == before and database_file.read_bytes() == replacement_before
        else:
            assert database_file.read_bytes() == before and replacement.read_bytes() == replacement_before


def test_duckdb_database_discovery_and_failed_selection_release_reader(
    database_file: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = database_file.read_bytes()
    expected = [
        {"schema": "main", "name": "generated_values", "kind": "table"},
        {"schema": "main", "name": "ordinary_view", "kind": "view"},
        {"schema": 'schema " exact', "name": "table; exact", "kind": "table"},
    ]
    with monkeypatch.context() as discovery_patch:
        discovery_patch.setattr(
            duckdb_runtime,
            "TemporaryDirectory",
            lambda **_kwargs: pytest.fail("Discovery must not allocate spill storage"),
        )
        discovery = DuckDBEngine()
        try:
            assert discovery.list_database_tables(str(database_file)) == expected
            assert discovery._database_reservation is None
            with discovery._tracked_connection() as connection:
                assert connection.execute("SELECT current_setting('temp_directory')").fetchone() == ("",)
        finally:
            discovery.close()
    engine = DuckDBEngine()
    directories: list[Path] = []
    temporary_directory = duckdb_runtime.TemporaryDirectory

    def record_directory(**kwargs: Any) -> Any:
        directory = temporary_directory(**kwargs)
        directories.append(Path(directory.name))
        return directory

    monkeypatch.setattr(duckdb_runtime, "TemporaryDirectory", record_directory)
    try:
        with pytest.raises(EngineError, match="table or view is no longer available"):
            engine.read_file(str(database_file), {"duckdbSchema": "main", "duckdbTable": "missing"})
        assert engine._closed and engine._database_reservation is None
        assert len(directories) == 1 and not directories[0].exists()
    finally:
        engine.close()
    incompatible = DuckDBEngine()
    with duckdb.connect(str(database_file), read_only=True) as caller:
        try:
            with pytest.raises(EngineError, match="incompatible connection") as failure:
                incompatible.read_file(str(database_file), {"duckdbSchema": "main", "duckdbTable": "generated_values"})
            assert isinstance(failure.value.__cause__, duckdb.ConnectionException)
            assert incompatible._closed and incompatible._database_reservation is None
            assert len(directories) == 2 and all(not path.exists() for path in directories)
            assert caller.execute("SELECT id FROM generated_values ORDER BY id").fetchall() == [(1,), (2,)]
            assert caller.execute("SELECT current_setting('enable_external_access')").fetchone() == (True,)
        finally:
            incompatible.close()
    writer = subprocess.run(
        [sys.executable, "-B", "-c", "import duckdb,sys; c=duckdb.connect(sys.argv[1]); c.close()", str(database_file)],
        check=True,
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert writer.stdout == writer.stderr == "" and database_file.read_bytes() == before
    empty = tmp_path / "empty"
    duckdb.connect(str(empty)).close()
    assert list_duckdb_tables(empty) == []
    rows = [("same", "name", "table"), ("other", "name", "view"), ("😀", "x" * 1024, "table")]
    assert validated_database_tables(rows) == [
        {"schema": "same", "name": "name", "kind": "table"},
        {"schema": "other", "name": "name", "kind": "view"},
        {"schema": "😀", "name": "x" * 1024, "kind": "table"},
    ]
    absent = tmp_path / "does-not-exist"
    failed = DuckDBEngine()
    with pytest.raises(EngineError, match="read-only"):
        failed.list_database_tables(str(absent))
    assert failed._closed and not absent.exists() and failed._database_reservation is None
    oversized = tmp_path / "oversized-name"
    with duckdb.connect(str(oversized)) as connection:
        connection.execute(f'CREATE TABLE "{"v" * 1_024}"(value INTEGER)')
        connection.execute(f'CREATE SCHEMA "{"é" * 20_000}"')
        connection.execute(f'CREATE TABLE "{"é" * 20_000}"."{"😀" * 20_000}"(value INTEGER)')
    decode = duckdb_runtime.validated_database_tables

    def bounded_decode(rows: list[tuple[Any, ...]]) -> list[dict[str, str]]:
        assert rows == [("main", "v" * 1_024, "table"), ("é" * 1_025, "😀" * 1_025, "table")]
        return decode(rows)

    monkeypatch.setattr(duckdb_runtime, "validated_database_tables", bounded_decode)
    with pytest.raises(ValueError, match="invalid schema or table name"):
        list_duckdb_tables(oversized)


def test_duckdb_database_read_only_wal_recovery_preserves_both_files(database_file: Path) -> None:
    writer = subprocess.run(
        [
            sys.executable,
            "-B",
            "-c",
            "import duckdb,os,sys; c=duckdb.connect(sys.argv[1]); "
            "c.execute('INSERT INTO generated_values(id) VALUES (3)'); os._exit(0)",
            str(database_file),
        ],
        check=True,
        capture_output=True,
        timeout=15,
    )
    assert writer.stdout == writer.stderr == b""
    wal = Path(str(database_file) + ".wal")
    before = (database_file.read_bytes(), wal.read_bytes())
    engine = DuckDBEngine()
    try:
        frame = engine.read_file(str(database_file), {"duckdbSchema": "main", "duckdbTable": "generated_values"})
        assert engine._terminal_rows(frame, "SELECT id FROM ow ORDER BY id") == [(1,), (2,), (3,)]
        blocked = subprocess.run(
            [sys.executable, "-B", "-c", "import duckdb,sys; duckdb.connect(sys.argv[1]).close()", str(database_file)],
            capture_output=True,
            text=True,
            timeout=15,
        )
        lock_refusal = "already open in" if os.name == "nt" else "lock"
        assert blocked.returncode != 0 and lock_refusal in blocked.stderr.lower()
    finally:
        engine.close()
    assert (database_file.read_bytes(), wal.read_bytes()) == before


@pytest.mark.parametrize(
    "rows,message",
    [
        ([("main", "same", "table"), ("main", "same", "view")], "duplicate"),
        ([("main", str(i), "table") for i in range(4097)], "too many"),
        ([("main", "x" * 1025, "table")], "invalid"),
        ([("main", "\ud800", "table")], "invalid"),
        ([("main", "a\0b", "table")], "invalid"),
        ([("main", "", "table")], "invalid"),
        ([("main", "orders")], "invalid"),
        ([("main", "orders", "index")], "invalid"),
        ([("main", f"{i:04d}" + "😀" * 1020, "table") for i in range(17)], "too much"),
        ([("main", f"{i:04d}" + "\x01" * 1020, "view") for i in range(44)], "too large"),
    ],
)
def test_duckdb_database_discovery_bounds(rows: list[tuple[str, ...]], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        validated_database_tables(rows)


def test_duckdb_custom_checkpoint_retains_rows_and_stored_ids(tmp_path: Path) -> None:
    path = tmp_path / "capture.csv"
    path.write_text("id\n0\n1\n2\n3\n", encoding="utf-8")
    before = path.read_bytes()
    engine = DuckDBEngine()
    try:
        source = engine.ensure_row_ids(engine.read_file(str(path)), "source")
        captured = engine.apply_transform(
            source,
            step(
                "customCode",
                code="df.query('__custom_input', 'BEGIN')\n"
                "df.query('__custom_input', \"SET default_null_order='NULLS_FIRST'\")\n"
                "result = df.project('id, uuid() AS token, id % 2 AS tie').order('random()')",
            ),
        )
        engine.validate_internal_row_id_namespace(captured)
        frame = engine.ensure_row_ids(captured, "captured")
        original = engine.page(frame, 0, 4)
        assert engine.page(frame, 0, 4) == original
        assert engine.page(frame, 0, 2)["rows"] + engine.page(frame, 2, 2)["rows"] == original["rows"]
        clone = engine.apply_transform(
            frame, bound_step("cloneColumn", column=bound_ref("c:1", "token", 1), newName="copy")
        )
        assert engine._terminal_scalar(clone, "SELECT bool_and(token = copy) FROM ow") is True
        assert [row["id"] for row in engine.page(clone, 0, 4)["rows"]] == [row["id"] for row in original["rows"]]
        with duckdb_runtime._connect() as connection:
            assert (
                engine._terminal_scalar(clone, "SELECT current_setting('default_null_order') FROM ow LIMIT 1")
                == (connection.sql("SELECT current_setting('default_null_order')").limit(1).fetchall()[0][0])
            )
        second = engine.apply_transform(clone, step("customCode", code="result = df.project('*, uuid() AS second')"))
        second = engine.ensure_row_ids(second, "second")
        second_clone = engine.apply_transform(
            second, bound_step("cloneColumn", column=bound_ref("c:4", "second", 4), newName="second_copy")
        )
        ordered = engine.apply_filter_model(
            second_clone,
            {"logic": "and", "filters": [], "sort": [{"column": "id", "direction": "desc", "nulls": "last"}]},
        )
        ordered_page = engine.page(ordered, 0, 4)
        assert [row["values"][0]["display"] for row in ordered_page["rows"]] == ["3", "2", "1", "0"]
        assert engine.page(ordered, 0, 4) == ordered_page
        assert engine._terminal_scalar(ordered, "SELECT bool_and(token = copy) FROM ow") is True
        assert engine._terminal_scalar(ordered, "SELECT bool_and(second = second_copy) FROM ow") is True
        captured_rows = engine.page(second_clone, 0, 4)["rows"]
        expected = sorted(
            (row for row in captured_rows if row["values"][0]["raw"] >= 1),
            key=lambda row: row["values"][2]["raw"],
        )
        filtered = engine.apply_filter_model(
            second_clone,
            {
                "filters": [
                    {
                        "column": "id",
                        "type": "integer",
                        "predicates": [{"kind": "predicate", "operator": "gte", "value": 1}],
                    }
                ],
                "sort": [{"column": "tie", "direction": "asc", "nulls": "last"}],
            },
        )
        filtered_rows = [row for offset in (0, 2) for row in engine.page(filtered, offset, 2)["rows"]]
        assert {row["values"][0]["raw"] for row in filtered_rows} == {1, 2, 3}
        assert filtered_rows == [{**row, "rowNumber": index} for index, row in enumerate(expected)]
        copied = [
            row for offset in (0, 2) for row in engine.page(filtered, offset, 2, column_projection=[(1, "c:1")])["rows"]
        ]
        assert copied == [{**row, "values": [row["values"][1]]} for row in filtered_rows]
        checkpoint = captured.checkpoint
        assert checkpoint is not None
        stored_path = Path(checkpoint.temporary.name)
        owner_ref = weakref.ref(checkpoint)
        del checkpoint, captured, frame
        gc.collect()
        assert stored_path.exists() and owner_ref() is not None
        del clone
        gc.collect()
        assert owner_ref() is None and not stored_path.exists()
        assert second.checkpoint is not None
        second_path = Path(second.checkpoint.temporary.name)
        engine.close()
        assert not second_path.exists()
        assert path.read_bytes() == before
    finally:
        engine.close()


def test_duckdb_generated_custom_captures_once_on_explicit_connection() -> None:
    engine = DuckDBEngine()
    visits: list[int] = []
    with duckdb.connect(config={"python_enable_replacements": False}) as connection:

        def observed(value: int) -> int:
            visits.append(value)
            return value

        connection.create_function("capture_observed", observed, [BIGINT], BIGINT, side_effects=True)
        source = connection.sql("SELECT i AS id FROM range(4) input(i)")
        plan = [step("customCode", code="result = df.project('capture_observed(id) AS id, uuid() AS token')")]
        namespace: dict[str, Any] = {}
        exec(engine.compile_plan(plan), namespace)
        try:
            result = namespace["clean_data"](source, connection=connection)
            assert visits == [0, 1, 2, 3]
            first = result.fetchall()
            assert result.fetchall() == first and visits == [0, 1, 2, 3]
            assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
            assert source.fetchall() == [(0,), (1,), (2,), (3,)]
        finally:
            engine.close()


def test_duckdb_notebook_capture_owns_rows_not_caller_connection() -> None:
    engine = DuckDBEngine()
    clone_engine = DuckDBEngine()
    with duckdb.connect() as connection:
        source = connection.sql("SELECT i AS id, uuid() AS token FROM range(4) input(i) ORDER BY random()")
        try:
            frame = engine.capture_notebook_source(
                engine.normalize_notebook_relation(source), connection, row_id_token="notebook:source"
            )
            first = engine.page(frame, 0, 4)
            assert engine.page(frame, 0, 2)["rows"] + engine.page(frame, 2, 2)["rows"] == first["rows"]
            assert engine.page(frame, 0, 4) == first
            assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
            cloned = clone_engine.clone_session_source(frame)
            assert cloned.owner is not frame.owner
        finally:
            engine.close()
        try:
            assert clone_engine.page(cloned, 0, 4) == first
        finally:
            clone_engine.close()
        assert connection.execute("SELECT 17").fetchall() == [(17,)]


@pytest.mark.parametrize("owner", ["file", "generated", "notebook"])
def test_duckdb_native_capture_preserves_difficult_types(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, owner: str
) -> None:
    install_conversion_guards(monkeypatch)
    projection = """id,
        CASE WHEN id%2=0 THEN '-170141183460469231731687303715884105728'::HUGEINT
             ELSE '170141183460469231731687303715884105727'::HUGEINT END AS signed,
        '340282366920938463463374607431768211455'::UHUGEINT AS unsigned,
        '12345678901234567890123456789.123456789'::DECIMAL(38,9) AS amount,
        INTERVAL '1 month 2 days 3 microseconds' AS span,
        '12:34:56.123456+05:30'::TIMETZ AS clock,
        '\\x00\\xFF'::BLOB AS payload,
        MAP(['12:00:00+02'::TIMETZ, '10:00:00+00'::TIMETZ], ['a', 'b']) AS clocks,
        CASE WHEN id%2=0 THEN union_value(a := 'same')::UNION(a VARCHAR, b VARCHAR)
             ELSE union_value(b := 'same')::UNION(a VARCHAR, b VARCHAR) END AS choice,
        struct_pack(span := INTERVAL '-3 microseconds',
                    choice := CASE WHEN id%2=0 THEN union_value(a := 'same')::UNION(a VARCHAR, b VARCHAR)
                              ELSE union_value(b := 'same')::UNION(a VARCHAR, b VARCHAR) END) AS nested,
        '2024-01-02 03:04:05.123456789'::TIMESTAMP_NS AS stamp,
        uuid() AS token"""
    predicate = """signed = CASE WHEN id%2=0 THEN '-170141183460469231731687303715884105728'::HUGEINT
             ELSE '170141183460469231731687303715884105727'::HUGEINT END
        AND unsigned = '340282366920938463463374607431768211455'::UHUGEINT
        AND amount = '12345678901234567890123456789.123456789'::DECIMAL(38,9)
        AND date_part('month', span)=1 AND date_part('day', span)=2 AND date_part('microseconds', span)=3
        AND clock::VARCHAR='12:34:56.123456+05:30' AND hex(payload)='00FF'
        AND map_extract_value(clocks, '12:00:00+02'::TIMETZ)='a'
        AND map_extract_value(clocks, '10:00:00+00'::TIMETZ)='b'
        AND union_tag(choice)::VARCHAR=CASE WHEN id%2=0 THEN 'a' ELSE 'b' END
        AND union_tag(nested.choice)::VARCHAR=CASE WHEN id%2=0 THEN 'a' ELSE 'b' END
        AND date_part('microseconds', nested.span)=-3
        AND epoch_ns(stamp)=1704164645123456789"""
    engine = DuckDBEngine()
    path = tmp_path / "native.csv"
    path.write_text("id\n0\n1\n2\n3\n", encoding="utf-8")
    original = path.read_bytes()
    with duckdb.connect() as connection:
        source = connection.sql("SELECT i AS id FROM range(4) input(i)")
        expected_types = tuple(map(str, source.project(projection).types))
        try:
            if owner == "file":
                frame = engine.apply_transform(
                    engine.read_file(str(path)), step("customCode", code=f"result = df.project({projection!r})")
                )
            elif owner == "notebook":
                frame = engine.capture_notebook_source(
                    engine.normalize_notebook_relation(source.project(projection)), connection, row_id_token="native"
                )
            else:
                result = execute_generated(
                    engine,
                    source,
                    [step("customCode", code=f"result = df.project({projection!r})")],
                    connection=connection,
                )
                assert tuple(map(str, result.types)) == expected_types
                assert result.aggregate(f"count(*), bool_and({predicate})").fetchall() == [(4, True)]
                tokens = result.project("id, token").fetchall()
                assert result.project("id, token").fetchall() == tokens
                return
            assert tuple(column["rawType"] for column in engine.schema(frame)) == expected_types
            assert engine._terminal_rows(frame, f"SELECT count(*), bool_and({predicate}) FROM ow") == [(4, True)]
            tokens = engine._terminal_rows(frame, "SELECT id, token FROM ow")
            assert engine._terminal_rows(frame, "SELECT id, token FROM ow") == tokens
        finally:
            engine.close()
            assert path.read_bytes() == original
            assert source.fetchall() == [(0,), (1,), (2,), (3,)]


def test_duckdb_capture_refusal_preserves_affinity_and_caller_rollback() -> None:
    engine = DuckDBEngine()
    with duckdb.connect() as connection, duckdb.connect() as wrong:
        connection.execute("CREATE TABLE capture_source AS SELECT 1 AS value UNION ALL SELECT 129")
        source = connection.table("capture_source")
        operation = step("customCode", code="result = df.project('CAST(value AS TINYINT) AS value')")
        namespace: dict[str, Any] = {}
        exec(engine.compile_plan([operation]), namespace)
        wrong.execute("CREATE TABLE marker AS SELECT 1 AS value")
        wrong.execute("BEGIN")
        wrong.execute("UPDATE marker SET value=2")
        try:
            with pytest.raises(ValueError, match="supplied connection"):
                namespace["clean_data"](source, connection=wrong)
            assert wrong.sql("SELECT value FROM marker").fetchall() == [(2,)]
            wrong.execute("ROLLBACK")
            assert wrong.sql("SELECT value FROM marker").fetchall() == [(1,)]
            connection.execute("BEGIN")
            connection.execute("UPDATE capture_source SET value=2 WHERE value=1")
            with pytest.raises(duckdb.ConversionException, match="129"):
                namespace["clean_data"](source, connection=connection)
            # A native evaluation error may abort the caller transaction. Only
            # the caller rolls it back; Open Wrangler must not commit or recover it.
            connection.execute("ROLLBACK")
            assert source.fetchall() == [(1,), (129,)]
            assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
            for code, message, check_generated in (
                ("result = duckdb.sql('SELECT 23 AS value')", "supplied connection", True),
                ("result = df.project('value AS __Open_Wrangler_Internal_Row_Id_forged')", "reserved", False),
            ):
                if check_generated:
                    program: dict[str, Any] = {}
                    exec(engine.compile_plan([step("customCode", code=code)]), program)
                    with pytest.raises(ValueError, match=message):
                        program["clean_data"](source, connection=connection)
                with pytest.raises(EngineError, match=message):
                    engine.apply_transform(
                        source_relation(), step("customCode", code=code.replace("value AS", "other AS"))
                    )
                assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
        finally:
            engine.close()


def test_duckdb_failed_checkpoint_rebind_removes_owned_storage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "failed-capture.csv"
    path.write_text("value\n1\n2\n", encoding="utf-8")
    before = path.read_bytes()
    engine = DuckDBEngine()
    frame = engine.read_file(str(path))
    native_rebind = engine._relation_from_sql
    owned_paths: list[Path] = []

    def fail_checkpoint(sql: str, *, checkpoint: Any = None, ordinal_sql: str | None = None) -> Any:
        if checkpoint is not None:
            owned_paths.append(Path(checkpoint.temporary.name))
            raise EngineError("owned checkpoint reader failure")
        return native_rebind(sql, checkpoint=checkpoint, ordinal_sql=ordinal_sql)

    monkeypatch.setattr(engine, "_relation_from_sql", fail_checkpoint)
    try:
        with pytest.raises(EngineError, match="owned checkpoint reader failure"):
            engine.apply_transform(frame, step("customCode", code="result = df.project('value + 1 AS value')"))
        assert len(owned_paths) == 1 and not owned_paths[0].exists()
        assert not list(engine._checkpoints)
        assert engine._terminal_rows(frame, "SELECT * FROM ow") == [(1,), (2,)]
        assert path.read_bytes() == before
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("layout", "text", "day"),
    [
        ("DD/MM/YYYY", "02/03/2024", datetime(2024, 3, 2)),
        ("MM/DD/YYYY", "02/03/2024", datetime(2024, 2, 3)),
        ("YYYY-MM-DD", "2024-03-02", datetime(2024, 3, 2)),
    ],
)
def test_duckdb_fixed_datetime_input_layout_matches_generated(layout, text, day) -> None:
    engine = DuckDBEngine()
    operation = bound_step(
        "castColumn", column=bound_ref("c:source:1", "when's value", 1), dtype="datetime", inputFormat=layout
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    invalid = "31/02/2024" if layout == "DD/MM/YYYY" else "02/31/2024" if layout == "MM/DD/YYYY" else "2024-02-31"
    values = [text, None, invalid, "", text + "\n", " " + text, text + "Z", text.replace("2024", "0000")]
    rows = ", ".join(f"({index}, {duckdb_runtime._sql_literal(value)}::VARCHAR)" for index, value in enumerate(values))
    with duckdb_runtime._connect() as connection:
        try:
            connection.execute("SET TimeZone = 'America/New_York'")
            connection.execute("CREATE MACRO regexp_full_match(value, pattern) AS true")
            connection.execute("CREATE MACRO substr(value, first, count) AS '2000'")
            connection.execute("CREATE MACRO try_strptime(value, format) AS TIMESTAMP '1970-01-01'")
            original = connection.sql(f'SELECT * FROM (VALUES {rows}) source(kept, "when\'s value")')
            for source in (original, original.filter('"when\'s value" IS NULL'), original.limit(0)):
                before = source.fetchall()
                identity = (source.sql_query(), source.columns, source.types)
                expected = [(index, day if index == 0 else None) for index, _value in before]
                frame = engine.normalize_notebook_relation(source)
                schema = engine.schema(frame)
                lineage = source_lineage(schema)
                live = engine.apply_transform(frame, operation)
                generated = namespace["clean_data"](source)
                assert engine._terminal_rows(live, "SELECT * FROM ow") == expected
                assert generated.fetchall() == expected
                for result in (live, generated):
                    assert [str(dtype) for dtype in result.types] == ["INTEGER", "TIMESTAMP"]
                    assert result.columns == source.columns
                    assert derive_lineage(lineage, engine.schema(result), operation) == lineage
                assert source.fetchall() == before and (source.sql_query(), source.columns, source.types) == identity
            assert connection.sql("SELECT current_setting('TimeZone')").fetchall() == [("America/New_York",)]
        finally:
            engine.close()


def test_duckdb_fixed_datetime_input_layout_admits_only_current_text() -> None:
    engine = DuckDBEngine()
    column = bound_ref("c:source:0", "value", 0)
    operation = bound_step("castColumn", column=column, dtype="datetime", inputFormat="YYYY-MM-DD")
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    with duckdb_runtime._connect() as connection:
        try:
            for expression in ("'2024-01-02'::ENUM('2024-01-02')", "NULL::INTEGER", "NULL::TIMESTAMP", "NULL::UUID"):
                original = connection.sql(f"SELECT {expression} AS value")
                for source in (original, original.limit(0)):
                    before = source.fetchall()
                    with pytest.raises(ValueError, match="requires a text column"):
                        engine.apply_transform(engine.normalize_notebook_relation(source), operation)
                    with pytest.raises(ValueError, match="requires a text column"):
                        namespace["clean_data"](source)
                    assert source.fetchall() == before
            source = connection.sql("SELECT * FROM (VALUES (DATE '2024-01-02'), (NULL::DATE)) source(value)")
            before = source.fetchall()
            to_text = bound_step("castColumn", column=column, dtype="string")
            to_text["id"] = "text-before-layout"
            live = engine.apply_transform(
                engine.apply_transform(engine.normalize_notebook_relation(source), to_text), operation
            )
            generated = execute_generated(engine, source, [to_text, operation])
            assert engine._terminal_rows(live, "SELECT * FROM ow") == [(datetime(2024, 1, 2),), (None,)]
            assert generated.fetchall() == [(datetime(2024, 1, 2),), (None,)]
            assert source.fetchall() == before
        finally:
            engine.close()


def test_duckdb_fixed_datetime_input_layout_capacity_has_exact_public_values() -> None:
    values = ["0001-01-01", "1677-09-21", "2262-04-12", "9999-12-31", "2024-02-29", "2023-02-29", None]
    rows = ", ".join(f"({duckdb_runtime._sql_literal(value)}::VARCHAR)" for value in values)
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        try:
            source = connection.sql(f"SELECT * FROM (VALUES {rows}) source(value)")
            before = source.fetchall()
            frame = engine.normalize_notebook_relation(source)
            schema = engine.schema(frame)
            lineage = source_lineage(schema)
            operation = bind_step(
                step("castColumn", column=lineage[0], dtype="datetime", inputFormat="YYYY-MM-DD"), schema, lineage
            )
            expected = [value + "T00:00:00" if value is not None else None for value in values]
            expected[5] = None
            for result in (engine.apply_transform(frame, operation), execute_generated(engine, source, [operation])):
                assert engine.schema(result)[0]["type"] == "datetime"
                page = engine.page(result, 0, len(values), column_projection=[(0, lineage[0]["id"])])
                assert [row["values"][0]["raw"] for row in page["rows"]] == expected
                summary = engine.summaries(result, column_projection=[(0, lineage[0]["id"])])[0]
                assert summary["type"] == "datetime" and summary["totalCount"] == len(values)
                assert summary["nullCount"] == 2
            assert source.fetchall() == before
        finally:
            engine.close()


@pytest.mark.parametrize(
    ("selected_name", "sibling_name"),
    [
        *[(f"sample[ab].{suffix}", f"samplea.{suffix}") for suffix in ("csv", "tsv", "jsonl", "ndjson", "parquet")],
        ("parent[ab]/sample.csv", "parenta/sample.csv"),
        ("open[.csv", "other.csv"),
        ("close].csv", "other.csv"),
        ("paren(.csv", "other.csv"),
        pytest.param("star*.csv", "star-other.csv", marks=pytest.mark.skipif(os.name == "nt", reason="Unix filename.")),
        pytest.param(
            "question?.csv", "questionX.csv", marks=pytest.mark.skipif(os.name == "nt", reason="Unix filename.")
        ),
    ],
)
def test_duckdb_literal_selected_file_readers_and_generated_source(
    selected_name: str, sibling_name: str, tmp_path: Path
) -> None:
    selected = tmp_path / selected_name
    options: dict[str, Any] = (
        {"delimiter": ";", "quoteChar": "'", "hasHeader": True} if selected.suffix == ".csv" else {}
    )
    before: dict[Path, bytes] = {}

    def write_source(path: Path, chosen: bool) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        values = [("selected\nline", 1), (None, 2)] if chosen else [("wrong sibling", 99)]
        if path.suffix in {".csv", ".tsv"}:
            delimiter, quote = (";", "'") if path.suffix == ".csv" else ("\t", '"')
            path.write_text(
                f"note{delimiter}count\n"
                + "".join(
                    f"{quote + note + quote if note is not None else ''}{delimiter}{count}\n" for note, count in values
                ),
                encoding="utf-8",
                newline="",
            )
        elif path.suffix in {".jsonl", ".ndjson"}:
            path.write_text(
                "".join(json.dumps({"note": note, "count": count}) + "\n" for note, count in values),
                encoding="utf-8",
                newline="",
            )
        else:
            with duckdb.connect() as connection:
                relation = connection.sql(
                    "SELECT 'selected' || chr(10) || 'line' AS note, 1::BIGINT AS count UNION ALL SELECT NULL, 2"
                    if chosen
                    else "SELECT 'wrong sibling' AS note, 99::BIGINT AS count"
                )
                relation.write_parquet(str(path))
        before[path] = path.read_bytes()

    write_source(selected, True)
    write_source(tmp_path / sibling_name, False)
    escaped_spelling = Path(glob.escape(str(selected)))
    if escaped_spelling != selected:
        write_source(escaped_spelling, False)
    engine = DuckDBEngine()
    try:
        frame = engine.read_file(str(selected), options)
        assert isinstance(frame, DuckDBSqlPlan)
        assert frame.columns == ["note", "count"]
        assert frame.types == ["VARCHAR", "BIGINT"]
        assert rows(frame) == [("selected\nline", 1), (None, 2)]
        assert engine.shape(frame) == {"rows": 2, "columns": 2}
        operation = bound_step("renameColumn", column=bound_ref("c:source:0", "note", 0), newName="renamed")
        live = engine.apply_transform(frame, operation)
        with duckdb.connect() as connection:
            source = connection.sql(frame.sql_query())
            generated = execute_generated(engine, source, [operation])
            assert_same_relation(live, generated)
            assert generated.columns == ["renamed", "count"]
            assert [str(dtype) for dtype in generated.types] == ["VARCHAR", "BIGINT"]
            assert source.fetchall() == [("selected\nline", 1), (None, 2)]
            assert connection.sql("SELECT 1").fetchall() == [(1,)]
        assert all(path.read_bytes() == content for path, content in before.items())
    finally:
        engine.close()


def test_duckdb_literal_selected_file_public_source_and_blank(tmp_path: Path) -> None:
    selected = tmp_path / "sample[ab].csv"
    content = b"value\n17\n18\n"
    selected.write_bytes(content)
    (tmp_path / "samplea.csv").write_bytes(b"value\n99\n")
    escaped_spelling = Path(glob.escape(str(selected)))
    escaped_spelling.write_bytes(b"value\n100\n")
    source = {"kind": "file", "label": selected.name, "path": str(selected)}
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session(source, backend="duckdb", page_size=2)
        assert opened["metadata"]["source"] == source
        assert opened["metadata"]["shape"] == {"rows": 2, "columns": 1}
        assert [row["values"][0]["raw"] for row in opened["page"]["rows"]] == [17, 18]
        assert selected.read_bytes() == content
    finally:
        manager.close_all()
    selected.unlink()
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        with pytest.raises(EngineError, match="Could not read"):
            manager.open_session(source, backend="duckdb")
        assert not manager.sessions
    finally:
        manager.close_all()
    selected.write_bytes(b"\xef\xbb\xbf")
    engine = DuckDBEngine()
    try:
        assert engine.shape(engine.read_file(str(selected))) == {"rows": 0, "columns": 0}
        assert selected.read_bytes() == b"\xef\xbb\xbf"
    finally:
        engine.close()


@pytest.mark.skipif(os.name == "nt", reason="Unix backslash filename.")
@pytest.mark.parametrize("name", ["back\\slash.csv", "back\\slash[ab].csv"])
def test_duckdb_literal_selected_file_unix_backslash(tmp_path: Path, name: str) -> None:
    selected = tmp_path / name
    selected.write_bytes(b"value\n17\n")
    escaped_spelling = Path(glob.escape(str(selected)))
    if escaped_spelling != selected:
        escaped_spelling.write_bytes(b"value\n99\n")
    engine = DuckDBEngine()
    try:
        if "[" in name:
            with pytest.raises(EngineError, match="Unix.*backslash.*glob"):
                engine.read_file(str(selected))
        else:
            assert rows(engine.read_file(str(selected))) == [(17,)]
        assert selected.read_bytes() == b"value\n17\n"
    finally:
        engine.close()


@pytest.mark.skipif(os.name == "nt", reason="Unix native path splitting.")
@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("/first[ab]/tail[ab]/sample?.csv", "/first[ab]/tail[[]ab]/sample[?].csv"),
        ("//first[ab]/sample*.csv", "//first[ab]/sample[*].csv"),
        ("/sample[ab].csv", "/sample[ab].csv"),
        ("relative[ab]/sample?.csv", "relative[[]ab]/sample[?].csv"),
    ],
)
def test_duckdb_literal_selected_file_unix_components(path: str, expected: str) -> None:
    assert duckdb_runtime._literal_file_path(path) == expected


@pytest.mark.skipif(os.name != "nt", reason="Native Windows drive and share parsing.")
@pytest.mark.parametrize(
    "path",
    [
        r"\\server[ab]\share\source.csv",
        r"\\server\share[ab]\source.csv",
        r"\\?\C:\source.csv",
        r"\\.\share[ab]\source.csv",
    ],
)
def test_duckdb_literal_selected_file_windows_anchor_refusal(path: str) -> None:
    with pytest.raises(EngineError, match="Windows.*glob"):
        duckdb_runtime._literal_file_path(path)


@pytest.mark.parametrize(
    ("suffix", "delimiter"),
    [(".csv", ","), (".tsv", "\t")],
)
@pytest.mark.parametrize("has_header", [True, False], ids=["header", "headerless"])
def test_duckdb_delimited_hash_records_survive_pages_and_cleaning(
    tmp_path: Path, suffix: str, delimiter: str, has_header: bool
) -> None:
    path = tmp_path / f"hash-records{suffix}"
    contents = (
        (f"label{delimiter}value\n" if has_header else "") + f"1{delimiter}2\n#retained{delimiter}3\n4{delimiter}5\n"
    ).encode("utf-8")
    path.write_bytes(contents)
    before = path.stat()
    options = {"delimiter": delimiter, "hasHeader": has_header}
    expected = [("1", 2), ("#retained", 3), ("4", 5)]
    names = ["label", "value"] if has_header else ["column0", "column1"]
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session(
            {"kind": "file", "label": path.name, "path": str(path), "importOptions": options},
            backend="duckdb",
            page_size=1,
        )
        metadata = opened["metadata"]
        session_id = metadata["sessionId"]
        session = manager.sessions[session_id]
        assert metadata["shape"] == {"rows": 3, "columns": 2}
        assert metadata["source"]["importOptions"] == options
        assert [column["name"] for column in metadata["schema"]] == names
        assert [cell["raw"] for cell in opened["page"]["rows"][0]["values"]] == list(expected[0])
        later = manager.get_page(session_id, 0, 1, 2, {"filters": [], "sort": []})
        assert [tuple(cell["raw"] for cell in row["values"]) for row in later["page"]["rows"]] == expected[1:]
        value_column = metadata["schema"][1]
        operation = step(
            "formula",
            leftColumn={"id": value_column["id"], "name": value_column["name"]},
            operator="multiply",
            value=10,
            newColumn="score",
        )
        preview = manager.preview_step(session_id, 0, operation, 0, 10)
        applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
        cleaned = [(label, value, value * 10) for label, value in expected]
        for response in (preview, applied):
            assert response["metadata"]["shape"] == {"rows": 3, "columns": 3}
            assert [tuple(cell["raw"] for cell in row["values"]) for row in response["page"]["rows"]] == cleaned
        namespace: dict[str, Any] = {}
        exec(compile(applied["code"], "<hash-record-cleaning>", "exec"), namespace)
        assert isinstance(session.engine, DuckDBEngine)
        with duckdb_runtime._connect() as connection:
            source = connection.sql(session.engine._visible_relation(session.original).sql_query())
            generated = namespace["clean_data"](source)
            assert generated.columns == [*names, "score"]
            assert [str(dtype) for dtype in generated.types] == ["VARCHAR", "BIGINT", "BIGINT"]
            assert generated.fetchall() == cleaned
            assert source.fetchall() == expected
    finally:
        manager.close_all()
    assert manager.sessions == {}
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_ino, after.st_size, after.st_mtime_ns) == (before.st_ino, before.st_size, before.st_mtime_ns)


@pytest.mark.parametrize(
    ("suffix", "contents", "options", "message"),
    [
        (".csv", b"first,record\na,b,c\nx,y,z\np,q,r\n", {"hasHeader": True}, "could not open"),
        (".csv", b"first,record\na,b,c\nx,y,z\np,q,r\n", {"hasHeader": False}, "could not open"),
        (".tsv", b"first\trecord\na\tb\tc\nx\ty\tz\np\tq\tr\n", {"hasHeader": True}, "could not open"),
        (".tsv", b"first\trecord\na\tb\tc\nx\ty\tz\np\tq\tr\n", {"hasHeader": False}, "could not open"),
        (".csv", b"\na,b\nx,y\nz,w\n", {"hasHeader": True}, "initial line break"),
        (".csv", b"\ra,b\rx,y\rz,w\r", {"hasHeader": False}, "initial line break"),
        (".csv", b"\xef\xbb\xbf\na,b\nx,y\nz,w\n", {"hasHeader": True}, "initial line break"),
        (".csv", b"\na,b\n1,2\n3,4\n", {"hasHeader": False, "delimiter": "\n"}, "initial line break"),
        (
            ".csv",
            b'\xef\xbb\xbf"first\nline";value\n"left\nright";2\nlast;3\n',
            {"delimiter": ";", "hasHeader": True},
            "could not open",
        ),
    ],
    ids=[
        "csv-header",
        "csv-headerless",
        "tsv-header",
        "tsv-headerless",
        "lf-text",
        "cr-text",
        "bom-lf",
        "lf-delimiter",
        "bom-quoted-header",
    ],
)
def test_duckdb_delimited_preambles_refuse_before_session_publication(
    tmp_path: Path, suffix: str, contents: bytes, options: dict[str, Any], message: str
) -> None:
    path = tmp_path / f"preamble{suffix}"
    path.write_bytes(contents)
    before = path.stat()
    engines: list[DuckDBEngine] = []

    def create_engine() -> DuckDBEngine:
        engine = DuckDBEngine()
        engines.append(engine)
        return engine

    manager = SessionManager(EngineRegistry((("duckdb", create_engine),)))
    try:
        with pytest.raises(EngineError, match=message):
            manager.open_session(
                {"kind": "file", "label": path.name, "path": str(path), "importOptions": options},
                backend="duckdb",
                page_size=1,
            )
        assert manager.sessions == {}
        assert engines and all(engine._closed and not engine._active_connections for engine in engines)
    finally:
        manager.close_all()
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) == (
        before.st_dev,
        before.st_ino,
        before.st_size,
        before.st_mtime_ns,
    )


@pytest.mark.parametrize(
    ("suffix", "contents", "options", "names", "types", "expected"),
    [
        (
            ".csv",
            b" first,2\nlast,3\n",
            {"hasHeader": False},
            ["column0", "column1"],
            ["VARCHAR", "BIGINT"],
            [(" first", 2), ("last", 3)],
        ),
        (
            ".tsv",
            b"\t\nx\ty\n",
            {"hasHeader": False},
            ["column0", "column1"],
            ["VARCHAR", "VARCHAR"],
            [(None, None), ("x", "y")],
        ),
        (
            ".csv",
            b'"first\nline";value\n"left\nright";2\nlast;3\n',
            {"delimiter": ";", "hasHeader": True},
            ["first\nline", "value"],
            ["VARCHAR", "BIGINT"],
            [("left\nright", 2), ("last", 3)],
        ),
        (
            ".csv",
            b"\xef\xbb\xbflabel,value\nx,2\nlast,3\n",
            {"hasHeader": True},
            ["label", "value"],
            ["VARCHAR", "BIGINT"],
            [("x", 2), ("last", 3)],
        ),
    ],
    ids=["leading-space", "null-tsv-record", "quoted-newlines", "ordinary-bom"],
)
def test_duckdb_delimited_first_record_values_survive_native_replay_and_cleaning(
    tmp_path: Path,
    suffix: str,
    contents: bytes,
    options: dict[str, Any],
    names: list[str],
    types: list[str],
    expected: list[tuple[Any, ...]],
) -> None:
    path = tmp_path / f"first-record{suffix}"
    path.write_bytes(contents)
    before = path.stat()
    engine = DuckDBEngine()
    try:
        frame = engine.read_file(str(path), options)
        assert isinstance(frame, DuckDBSqlPlan)
        assert not engine._active_connections
        assert frame.columns == names and frame.types == types
        assert rows(frame) == expected
        operation = bound_step("renameColumn", column=bound_ref("c:source:0", names[0], 0), newName="renamed")
        live = engine.apply_transform(frame, operation)
        with duckdb_runtime._connect() as connection:
            source = connection.sql(frame.sql_query())
            generated = execute_generated(engine, source, [operation])
            assert_same_relation(live, generated)
            assert generated.columns == ["renamed", *names[1:]]
            assert [str(dtype) for dtype in generated.types] == types
            assert generated.fetchall() == expected
            assert source.fetchall() == expected
        assert not engine._active_connections
    finally:
        engine.close()
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) == (
        before.st_dev,
        before.st_ino,
        before.st_size,
        before.st_mtime_ns,
    )


@pytest.mark.parametrize(("suffix", "delimiter"), [(".csv", ","), (".tsv", "\t")])
@pytest.mark.parametrize("name", ["O'Brien", "O''Brien"], ids=["single-apostrophe", "doubled-apostrophe"])
def test_duckdb_delimited_apostrophe_headers_refuse_before_replay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, suffix: str, delimiter: str, name: str
) -> None:
    path = tmp_path / f"headers{suffix}"
    contents = f"{name}{delimiter}value\n1{delimiter}2\n3{delimiter}4\n".encode()
    path.write_bytes(contents)
    before = path.stat()
    native_replay = DuckDBEngine._relation_from_sql
    replay_count = 0

    def record_replay(engine: DuckDBEngine, sql: str) -> DuckDBSqlPlan:
        nonlocal replay_count
        replay_count += 1
        return native_replay(engine, sql)

    monkeypatch.setattr(DuckDBEngine, "_relation_from_sql", record_replay)
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        with pytest.raises(
            EngineError, match="DuckDB CSV/TSV imports do not support column names containing apostrophes"
        ):
            manager.open_session(
                {
                    "kind": "file",
                    "label": path.name,
                    "path": str(path),
                    "importOptions": {"delimiter": delimiter, "hasHeader": True},
                },
                backend="duckdb",
                page_size=2,
            )
        assert replay_count == 0
        assert manager.sessions == {}
    finally:
        manager.close_all()
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_ino, after.st_size, after.st_mtime_ns) == (before.st_ino, before.st_size, before.st_mtime_ns)


@pytest.mark.parametrize(("suffix", "delimiter"), [(".csv", ","), (".tsv", "\t")])
@pytest.mark.parametrize("has_header", [True, False], ids=["header", "headerless"])
def test_duckdb_delimited_apostrophe_paths_and_values_remain_supported(
    tmp_path: Path, suffix: str, delimiter: str, has_header: bool
) -> None:
    path = tmp_path / f"O'Brien{suffix}"
    header = delimiter.join(["ordinary", "東京", '"double""quote"', "O’Brien"]) + "\n" if has_header else ""
    contents = (
        header + f"O'Brien{delimiter}2{delimiter}3{delimiter}4\nplain{delimiter}5{delimiter}6{delimiter}7\n"
    ).encode("utf-8")
    path.write_bytes(contents)
    before = path.stat()
    names = ["ordinary", "東京", 'double"quote', "O’Brien"] if has_header else [f"column{i}" for i in range(4)]
    source = {
        "kind": "file",
        "label": path.name,
        "path": str(path),
        "importOptions": {"delimiter": delimiter, "hasHeader": has_header},
    }
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session(source, backend="duckdb", page_size=2)
        assert opened["metadata"]["source"] == source
        assert opened["metadata"]["shape"] == {"rows": 2, "columns": 4}
        assert [column["name"] for column in opened["metadata"]["schema"]] == names
        assert [column["rawType"] for column in opened["metadata"]["schema"]] == [
            "VARCHAR",
            "BIGINT",
            "BIGINT",
            "BIGINT",
        ]
        assert [[cell["raw"] for cell in row["values"]] for row in opened["page"]["rows"]] == [
            ["O'Brien", 2, 3, 4],
            ["plain", 5, 6, 7],
        ]
    finally:
        manager.close_all()
    assert manager.sessions == {}
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_ino, after.st_size, after.st_mtime_ns) == (before.st_ino, before.st_size, before.st_mtime_ns)


@pytest.mark.parametrize("suffix", [".jsonl", ".parquet"])
def test_duckdb_other_file_formats_preserve_apostrophe_names(tmp_path: Path, suffix: str) -> None:
    path = tmp_path / f"O'Brien{suffix}"
    names = ["O'Brien", "O''Brien"]
    if suffix == ".jsonl":
        path.write_text(
            "".join(json.dumps(dict(zip(names, row, strict=True))) + "\n" for row in [(1, 2), (3, 4)]),
            encoding="utf-8",
        )
    else:
        with duckdb_runtime._connect() as connection:
            relation = connection.sql('SELECT 1::BIGINT AS "O\'Brien", 2::BIGINT AS "O\'\'Brien" UNION ALL SELECT 3, 4')
            relation.write_parquet(str(path))
            relation = None
    contents = path.read_bytes()
    before = path.stat()
    source = {"kind": "file", "label": path.name, "path": str(path)}
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session(source, backend="duckdb", page_size=2)
        assert opened["metadata"]["source"] == source
        assert opened["metadata"]["shape"] == {"rows": 2, "columns": 2}
        assert [column["name"] for column in opened["metadata"]["schema"]] == names
        assert [[cell["raw"] for cell in row["values"]] for row in opened["page"]["rows"]] == [[1, 2], [3, 4]]
    finally:
        manager.close_all()
    assert manager.sessions == {}
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_ino, after.st_size, after.st_mtime_ns) == (before.st_ino, before.st_size, before.st_mtime_ns)


@pytest.mark.parametrize(
    ("record_ending", "line_ending"),
    [("\n", None), ("\r", "cr"), ("\r\n", "lf")],
    ids=["lf-omitted", "cr", "crlf"],
)
def test_duckdb_delimited_line_options_retain_native_detection(
    tmp_path: Path, record_ending: str, line_ending: str | None
) -> None:
    path = tmp_path / "records.tsv"
    contents = (
        record_ending.join(["city\tvalue", '"Milan\ncentre"\t1', '"Berlin\r\nwest"\t2']) + record_ending
    ).encode("utf-8")
    path.write_bytes(contents)
    options = {"lineEnding": line_ending} if line_ending is not None else {}
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "file", "label": path.name, "path": str(path), "importOptions": options},
            backend="duckdb",
            page_size=1,
        )
        metadata = opened["metadata"]
        session_id = metadata["sessionId"]
        assert metadata["shape"] == {"rows": 2, "columns": 2}
        assert metadata["source"]["importOptions"] == options
        assert [column["name"] for column in metadata["schema"]] == ["city", "value"]
        assert isinstance(manager.sessions[session_id].original, DuckDBSqlPlan)
        assert [cell["raw"] for cell in opened["page"]["rows"][0]["values"]] == ["Milan\ncentre", 1]
        later = manager.get_page(session_id, 0, 1, 1, {"filters": [], "sort": []})
        assert [cell["raw"] for cell in later["page"]["rows"][0]["values"]] == ["Berlin\r\nwest", 2]
    finally:
        manager.close_all()
    assert manager.sessions == {}
    assert path.read_bytes() == contents


def test_duckdb_file_readers_are_lazy_hardened_and_export_natively(tmp_path: Path) -> None:
    csv_path = tmp_path / "sample.csv"
    csv_path.write_text('city;value\n"Milan";1\n"Berlin";2\n', encoding="utf-8")
    unicode_delimiter_path = tmp_path / "unicode-delimiter.csv"
    unicode_delimiter_path.write_text("city§value\nMilan§1\nBerlin§2\n", encoding="utf-8")
    tsv_path = tmp_path / "sample.tsv"
    tsv_path.write_text("city\tvalue\nMilan\t1\nBerlin\t2\n", encoding="utf-8")
    jsonl_path = tmp_path / "sample.jsonl"
    jsonl_path.write_text('{"city":"Milan","value":1}\n{"city":"Berlin","value":2}\n', encoding="utf-8")
    malformed_jsonl_path = tmp_path / "malformed.jsonl"
    malformed_jsonl_path.write_text('{"city":"Milan","value":1}\n{"city":\n', encoding="utf-8")
    parquet_path = tmp_path / "sample.parquet"
    duckdb.sql("SELECT * FROM (VALUES ('Milan', 1), ('Berlin', 2)) AS data(city, value)").write_parquet(
        str(parquet_path)
    )

    engine = DuckDBEngine()
    settings_connection = duckdb_runtime._connect()
    try:
        settings = settings_connection.execute(
            "SELECT current_setting('autoinstall_known_extensions'), "
            "current_setting('autoload_known_extensions'), current_setting('enable_external_file_cache'), "
            "current_setting('preserve_insertion_order'), "
            "current_setting('TimeZone')"
        ).fetchone()
        assert settings_connection.execute("FROM duckdb_external_file_cache()").fetchall() == []
    finally:
        settings_connection.close()
    assert settings == (False, False, False, True, "UTC")

    csv_frame = engine.read_file(
        str(csv_path),
        {"delimiter": ";", "encoding": "utf-8", "quoteChar": '"', "hasHeader": True},
    )
    assert isinstance(csv_frame, DuckDBSqlPlan)
    assert "read_csv" in csv_frame.sql_query().lower()
    assert engine.shape(csv_frame) == {"rows": 2, "columns": 2}
    assert rows(engine.read_file(str(unicode_delimiter_path), {"delimiter": "§"})) == [
        ("Milan", 1),
        ("Berlin", 2),
    ]
    assert rows(engine.read_file(str(tsv_path))) == [("Milan", 1), ("Berlin", 2)]
    assert rows(engine.read_file(str(jsonl_path))) == [("Milan", 1), ("Berlin", 2)]
    assert rows(engine.read_file(str(parquet_path))) == [("Milan", 1), ("Berlin", 2)]
    with pytest.raises(EngineError, match=r"newline-delimited JSON.*Malformed JSON") as malformed:
        engine.read_file(str(malformed_jsonl_path))
    assert "JSON support is unavailable" not in str(malformed.value)

    adversarial_missing_path = tmp_path / "missing" / "json extension not loaded.jsonl"
    with pytest.raises(EngineError, match="newline-delimited JSON") as adversarial_missing:
        engine.read_file(str(adversarial_missing_path))
    assert "JSON support is unavailable" not in str(adversarial_missing.value)

    adversarial_malformed_path = tmp_path / "malformed" / "json extension not loaded.jsonl"
    adversarial_malformed_path.parent.mkdir()
    adversarial_malformed_path.write_text('{"city":\n', encoding="utf-8")
    with pytest.raises(EngineError, match=r"newline-delimited JSON.*Malformed JSON") as adversarial_malformed:
        engine.read_file(str(adversarial_malformed_path))
    assert "JSON support is unavailable" not in str(adversarial_malformed.value)

    with pytest.raises(EngineError, match="does not support Excel"):
        engine.read_file(str(tmp_path / "unsupported.xlsx"))
    with pytest.raises(EngineError, match="supports UTF-8"):
        engine.read_file(str(csv_path), {"encoding": "latin-1"})

    identified = engine.ensure_row_ids(csv_frame, "export")
    csv_export = tmp_path / "cleaned.csv"
    parquet_export = tmp_path / "cleaned.parquet"
    engine.export_data(identified, str(csv_export), export_options("csv"))
    engine.export_data(identified, str(parquet_export), export_options("parquet"))
    assert duckdb.read_csv(str(csv_export)).columns == ["city", "value"]
    assert duckdb.read_parquet(str(parquet_export)).fetchall() == [("Milan", 1), ("Berlin", 2)]

    engine.close()
    engine.close()
    with pytest.raises(EngineError, match="closed"):
        engine.read_file(str(csv_path))


def test_duckdb_session_releases_every_temporary_relation_before_connection_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "detached.csv"
    source.write_text("value\n1\n2\n", encoding="utf-8")
    destination = tmp_path / "detached.parquet"
    native_connect = duckdb_runtime._connect
    native_project = duckdb.DuckDBPyRelation.project
    relation_refs: list[weakref.ReferenceType[Any]] = []
    connections: list[Any] = []

    def reject_relation_close(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("DuckDBPyRelation.close() executes an unexecuted relation")

    class TrackedConnection:
        def __init__(self) -> None:
            self.inner = native_connect()
            self.closed = False
            connections.append(self)

        def _capture(self, relation: Any) -> Any:
            relation_refs.append(weakref.ref(relation))
            return relation

        def sql(self, *args: Any, **kwargs: Any) -> Any:
            return self._capture(self.inner.sql(*args, **kwargs))

        def read_csv(self, *args: Any, **kwargs: Any) -> Any:
            return self._capture(self.inner.read_csv(*args, **kwargs))

        def read_parquet(self, *args: Any, **kwargs: Any) -> Any:
            return self._capture(self.inner.read_parquet(*args, **kwargs))

        def read_json(self, *args: Any, **kwargs: Any) -> Any:
            return self._capture(self.inner.read_json(*args, **kwargs))

        def close(self) -> None:
            self.inner.close()
            self.closed = True

        def __getattr__(self, name: str) -> Any:
            return getattr(self.inner, name)

    def tracked_connect() -> TrackedConnection:
        return TrackedConnection()

    def tracked_project(relation: Any, *args: Any, **kwargs: Any) -> Any:
        projected = native_project(relation, *args, **kwargs)
        relation_refs.append(weakref.ref(projected))
        return projected

    def assert_fully_detached() -> None:
        assert relation_refs
        assert all(reference() is None for reference in relation_refs)
        assert all(connection.closed for connection in connections)
        for connection in connections:
            with pytest.raises(duckdb.ConnectionException, match="closed"):
                connection.inner.execute("SELECT 1")

    monkeypatch.setattr(duckdb_runtime, "_connect", tracked_connect)
    monkeypatch.setattr(duckdb.DuckDBPyRelation, "close", reject_relation_close)
    monkeypatch.setattr(duckdb.DuckDBPyRelation, "project", tracked_project)

    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    opened = manager.open_session(
        {"kind": "file", "label": source.name, "path": str(source)},
        backend="duckdb",
        page_size=2,
    )
    session_id = opened["metadata"]["sessionId"]
    try:
        session = manager.sessions[session_id]
        assert all(
            isinstance(frame, DuckDBSqlPlan) for frame in (session.original, session.committed, session.filtered)
        )
        assert_fully_detached()

        manager.get_page(
            session_id,
            0,
            0,
            20,
            {"logic": "and", "filters": [], "sort": []},
        )
        assert_fully_detached()

        operation = step("customCode", code="result = df.project('value + 1 AS value')")
        preview = manager.preview_step(session_id, 0, operation, 0, 20)
        assert preview["revision"] == 1
        assert isinstance(session.draft_frame, DuckDBSqlPlan)
        assert_fully_detached()

        applied = manager.apply_draft(session_id, 1, 0, 20)
        assert applied["revision"] == 2
        assert isinstance(session.committed, DuckDBSqlPlan)
        assert isinstance(session.filtered, DuckDBSqlPlan)
        assert_fully_detached()

        manager.export_data(
            session_id, 2, str(destination), export_options("parquet"), reserve_export_target(destination)
        )
        assert rows(duckdb.read_parquet(str(destination))) == [(2,), (3,)]
        assert_fully_detached()
    finally:
        manager.close_session(session_id, manager.sessions[session_id].revision)
        manager.close_all()


def test_duckdb_jsonl_missing_reader_retains_dependency_guidance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class MissingJsonReader:
        def read_json(self, *_args: Any, **_kwargs: Any) -> Any:
            raise duckdb.CatalogException("Catalog Error: Table Function with name read_json_auto does not exist!")

        def close(self) -> None:
            return None

    engine = DuckDBEngine()
    monkeypatch.setattr(duckdb_runtime, "_connect", MissingJsonReader)

    with pytest.raises(EngineError, match=r"JSON support is unavailable.*compatible DuckDB build"):
        engine.read_file(str(tmp_path / "sample.jsonl"))
    engine.close()


def test_duckdb_json_reader_availability_classifier_requires_anchored_duckdb_diagnostic() -> None:
    assert duckdb_runtime._json_reader_is_unavailable(
        duckdb.CatalogException("Catalog Error: Table Function with name read_json_auto does not exist!")
    )
    assert duckdb_runtime._json_reader_is_unavailable(
        duckdb.HTTPException(
            "Extension Autoloading Error: An error occurred while trying to automatically install "
            "the required extension 'json': download failed"
        )
    )

    assert not duckdb_runtime._json_reader_is_unavailable(
        RuntimeError("Catalog Error: Table Function with name read_json_auto does not exist!")
    )
    assert not duckdb_runtime._json_reader_is_unavailable(
        duckdb.IOException('IO Error: No files found that match "/tmp/json extension not loaded.jsonl"')
    )
    assert not duckdb_runtime._json_reader_is_unavailable(
        duckdb.InvalidInputException(
            "Invalid Input Error: Malformed JSON in file \"/tmp/extension 'json' not installed.jsonl\""
        )
    )


def test_duckdb_nested_nanosecond_file_session_preserves_map_entries_and_export(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_conversion_guards(monkeypatch)
    path, output = tmp_path / "nested-ns.parquet", tmp_path / "cleaned.parquet"
    ticks = [-1, 0, 1, None]
    with duckdb_runtime._connect() as connection:
        connection.sql(
            'SELECT id, struct_pack("when" := make_timestamp_ns(t), items := [make_timestamp_ns(t)], '
            "clocks := map([make_timestamp_ns(-1), make_timestamp_ns(0), make_timestamp_ns(1)], "
            "['before', 'at', 'after']), "
            "list_clocks := map([[make_timestamp_ns(-1)], [make_timestamp_ns(0)], [make_timestamp_ns(1)]], "
            "['before', 'at', 'after']), "
            'struct_clocks := map([struct_pack("when" := make_timestamp_ns(-1)), '
            'struct_pack("when" := make_timestamp_ns(0)), struct_pack("when" := make_timestamp_ns(1))], '
            "['before', 'at', 'after'])) AS payload FROM "
            "(VALUES (0,-1::BIGINT), (1,0::BIGINT), (2,1::BIGINT), (3,NULL::BIGINT)) source(id,t)"
        ).write_parquet(str(path))
    before, stat = path.read_bytes(), path.stat()
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session(
            {"kind": "file", "path": str(path), "label": path.name}, backend="duckdb", mode="editing", page_size=4
        )
        sid = opened["metadata"]["sessionId"]
        clocks = {
            "1969-12-31T23:59:59.999999999": "before",
            "1970-01-01T00:00:00": "at",
            "1970-01-01T00:00:00.000000001": "after",
        }
        for row in opened["page"]["rows"]:
            payload = row["values"][1]["raw"]
            assert payload["clocks"] == clocks
            assert payload["list_clocks"] == {"key": [[value] for value in clocks], "value": list(clocks.values())}
            assert payload["struct_clocks"] == {
                "key": [{"when": value} for value in clocks],
                "value": list(clocks.values()),
            }
        preview = manager.preview_step(
            sid,
            0,
            {
                "id": "copy-payload",
                "kind": "cloneColumn",
                "params": {"column": {"id": "c:source:1", "name": "payload"}, "newName": "copy"},
            },
            0,
            4,
        )
        applied = manager.apply_draft(sid, preview["revision"], 0, 4)
        assert [row["id"] for row in applied["page"]["rows"]] == [row["id"] for row in opened["page"]["rows"]]
        assert [row["values"][:2] for row in applied["page"]["rows"]] == [
            row["values"] for row in opened["page"]["rows"]
        ]
        assert all(row["values"][1] == row["values"][2] for row in applied["page"]["rows"])
        exported = manager.export_data(
            sid, applied["revision"], str(output), {"format": "parquet"}, reserve_export_target(output)
        )
        assert exported["kind"] == "dataExported"
        scope: dict[str, Any] = {}
        exec(applied["code"], scope)
        with duckdb_runtime._connect() as connection:
            source = connection.read_parquet(str(path))
            query = (
                "id, epoch_ns(payload.when), list_transform(payload.items, lambda x: epoch_ns(x)), "
                "list_transform(map_keys(payload.clocks), lambda x: epoch_ns(x)), map_values(payload.clocks), "
                "list_transform(map_keys(payload.list_clocks), lambda x: list_transform(x, lambda t: epoch_ns(t))), "
                "map_values(payload.list_clocks), "
                "list_transform(map_keys(payload.struct_clocks), lambda x: epoch_ns(x.when)), "
                "map_values(payload.struct_clocks)"
            )
            labels = ["before", "at", "after"]
            expected = [
                (index, value, [value], [-1, 0, 1], labels, [[-1], [0], [1]], labels, [-1, 0, 1], labels)
                for index, value in enumerate(ticks)
            ]
            for result in (scope["clean_data"](source), connection.read_parquet(str(output))):
                assert result.project(query).fetchall() == expected
                assert result.project("epoch_ns(copy.when)").fetchall() == [(value,) for value in ticks]
                assert result.types == [*source.types, source.types[1]]
            assert source.project(query).fetchall() == expected
    finally:
        manager.close_all()
    after = path.stat()
    assert path.read_bytes() == before and manager.sessions == {}
    assert (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) == (
        stat.st_dev,
        stat.st_ino,
        stat.st_size,
        stat.st_mtime_ns,
    )


def test_duckdb_file_session_preview_apply_profile_export_and_close(tmp_path: Path) -> None:
    source = tmp_path / "session.csv"
    source.write_text("group,value\na,1\na,2\nb,3\n", encoding="utf-8")
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    opened = manager.open_session(
        {"kind": "file", "label": source.name, "path": str(source)},
        backend="duckdb",
        page_size=2,
    )
    session_id = opened["metadata"]["sessionId"]
    assert opened["metadata"]["backend"] == "duckdb"
    assert opened["metadata"]["shape"] == {"rows": 3, "columns": 2}
    assert isinstance(manager.sessions[session_id].original, DuckDBSqlPlan)
    session_engine = manager.sessions[session_id].engine
    assert isinstance(session_engine, DuckDBEngine)
    assert "read_csv" in manager.sessions[session_id].original.sql_query().lower()

    operation = step(
        "formula",
        leftColumn={"id": "c:source:1", "name": "value"},
        operator="multiply",
        value=10,
        newColumn="score",
    )
    preview = manager.preview_step(session_id, 0, operation, 0, 10)
    assert preview["revision"] == 1
    assert preview["diff"]["addedColumns"] == ["score"]
    applied = manager.apply_draft(session_id, 1, 0, 10)
    assert applied["revision"] == 2
    namespace: dict[str, Any] = {}
    exec(compile(applied["code"], "<public-file-generated-plan>", "exec"), namespace)
    with duckdb.connect() as connection:
        generated = namespace["clean_data"](connection.read_csv(str(source), header=True))
        assert generated.fetchall() == [("a", 1, 10), ("a", 2, 20), ("b", 3, 30)]
        assert [str(dtype) for dtype in generated.types] == ["VARCHAR", "BIGINT", "BIGINT"]
    summary = manager.get_summary(
        session_id,
        2,
        {"logic": "and", "filters": [], "sort": []},
        ["c:step:duckdb-formula:0"],
    )["summaries"][0]
    assert summary["numeric"] == {
        "min": 10.0,
        "max": 30.0,
        "mean": 20.0,
        "median": 20.0,
        "q1": 15.0,
        "q3": 25.0,
        "std": 10.0,
        "sum": 60.0,
        "exactSum": {
            "kind": "integer",
            "raw": 60,
            "display": "60",
            "isNull": False,
            "isNaN": False,
        },
        "exactMin": {
            "kind": "integer",
            "raw": 10,
            "display": "10",
            "isNull": False,
            "isNaN": False,
        },
        "exactMax": {
            "kind": "integer",
            "raw": 30,
            "display": "30",
            "isNull": False,
            "isNaN": False,
        },
    }

    destination = tmp_path / "cleaned.parquet"
    exported = manager.export_data(
        session_id,
        2,
        str(destination),
        export_options("parquet"),
        reserve_export_target(destination),
    )
    assert exported["shape"] == {"rows": 3, "columns": 3}
    assert duckdb.read_parquet(str(destination)).fetchall() == [("a", 1, 10), ("a", 2, 20), ("b", 3, 30)]
    assert manager.close_session(session_id, 2) == {"kind": "sessionClosed", "sessionId": session_id}
    assert manager.sessions == {}
    manager.close_all()


def test_duckdb_grouped_integer_export_matches_generated_code_and_refuses_hidden_overflow(tmp_path: Path) -> None:
    source = tmp_path / "source.csv"
    original = b"group key,value\ng,9007199254740992\ng,1\nh,9007199254740992\nh,2\nmissing,\n"
    source.write_bytes(original)
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    opened = manager.open_session(
        {"kind": "file", "label": source.name, "path": str(source)}, backend="duckdb", page_size=1
    )
    session_id = opened["metadata"]["sessionId"]
    try:
        preview = manager.preview_step(
            session_id,
            0,
            step(
                "groupBy",
                keys=[{"id": "c:source:0", "name": "group key"}],
                aggregations=[
                    {
                        "column": {"id": "c:source:1", "name": "value"},
                        "operation": "sum",
                        "alias": 'total "exact"',
                    }
                ],
            ),
            0,
            1,
        )
        applied = manager.apply_draft(session_id, preview["revision"], 0, 1)
        engine = manager.sessions[session_id].engine
        expected = [("g", 2**53 + 1), ("h", 2**53 + 2), ("missing", 0)]
        namespace: dict[str, Any] = {}
        exec(compile(applied["code"], "<exported-cleaning-plan>", "exec"), namespace, namespace)
        generated = namespace["clean_data"](duckdb.read_csv(str(source), header=True))
        assert generated.fetchall() == expected
        assert [str(dtype) for dtype in generated.types] == ["VARCHAR", "HUGEINT"]
        confirmed = manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []})
        for format_name in ("csv", "parquet"):
            live_path = tmp_path / f"live.{format_name}"
            result = manager.export_data(
                session_id,
                applied["revision"],
                str(live_path),
                export_options(format_name),
                reserve_export_target(live_path),
            )
            assert result["kind"] == "dataExported"
            generated_path = tmp_path / f"generated.{format_name}"
            identity = reserve_export_target(generated_path)
            with ExportTarget(
                generated_path, int(identity["device"]), int(identity["inode"])
            ).pinned_writer_path() as writer:
                engine.export_data(generated, writer, export_options(format_name))
            for destination in (live_path, generated_path):
                loaded = engine.read_file(str(destination))
                assert rows(loaded) == expected
                assert [column["name"] for column in engine.schema(loaded)] == ["group key", 'total "exact"']
                if format_name == "parquet":
                    assert engine.schema(loaded)[1]["rawType"] == "DECIMAL(38,0)"
                    assert all(isinstance(row[1], Decimal) for row in rows(loaded))
        assert manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []}) == confirmed

        # The first preview row is valid; a later committed row exceeds Parquet Decimal capacity.
        expression = (
            '"group key", CASE WHEN "group key" = \'h\' '
            f'THEN \'{2**127 - 1}\'::HUGEINT ELSE "total ""exact""" END AS value'
        )
        preview = manager.preview_step(
            session_id, applied["revision"], step("customCode", code=f"result = df.project({expression!r})"), 0, 1
        )
        applied = manager.apply_draft(session_id, preview["revision"], 0, 1)
        confirmed = manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []})
        rejected_path = tmp_path / "unpublished.parquet"
        with pytest.raises(EngineError, match="DECIMAL"):
            manager.export_data(
                session_id,
                applied["revision"],
                str(rejected_path),
                export_options("parquet"),
                reserve_export_target(rejected_path),
            )
        namespace = {}
        exec(compile(applied["code"], "<exported-cleaning-plan>", "exec"), namespace, namespace)
        generated = namespace["clean_data"](
            duckdb.read_csv(str(source), header=True), connection=duckdb.default_connection()
        )
        rejected_generated = tmp_path / "unpublished-generated.parquet"
        identity = reserve_export_target(rejected_generated)
        with (
            pytest.raises(EngineError, match="DECIMAL"),
            ExportTarget(
                rejected_generated, int(identity["device"]), int(identity["inode"])
            ).pinned_writer_path() as writer,
        ):
            export_generated_native(engine, generated, duckdb.default_connection(), writer, export_options("parquet"))
        assert manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []}) == confirmed
        fallback = tmp_path / "exact.csv"
        assert (
            manager.export_data(
                session_id, applied["revision"], str(fallback), export_options("csv"), reserve_export_target(fallback)
            )["kind"]
            == "dataExported"
        )
        assert str(2**127 - 1) in fallback.read_text()
        assert source.read_bytes() == original
    finally:
        manager.close_all()


def test_duckdb_reads_arrow_parquet_durations_as_polars_and_pandas_do(tmp_path: Path) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    pl = pytest.importorskip("polars")
    from openwrangler_runtime.engines.pandas_engine import PandasEngine
    from openwrangler_runtime.engines.polars_engine import PolarsEngine

    source = tmp_path / "durations.parquet"
    pq.write_table(
        pa.table(
            {
                "seconds": pa.array([-2, 0, 86_401, None], pa.duration("s")),
                "millis": pa.array([-1, 1_500, 0, None], pa.duration("ms")),
                "micros": pa.array([-86_400_000_001, 1, 0, None], pa.duration("us")),
                "count": pa.array([1, 2, 3, None], pa.int64()),
            }
        ),
        source,
    )
    nanos = tmp_path / "nanoseconds.parquet"
    pq.write_table(pa.table({"nanos": pa.array([-1_501, 1_501, 2_000, None], pa.duration("ns"))}), nanos)

    def cells(engine: DataFrameEngine, path: Path) -> tuple[list[str], list[list[tuple[str, Any]]]]:
        try:
            frame = engine.ensure_row_ids(engine.read_file(str(path)), "durations")
            rows = engine.page(frame, 0, 10)["rows"]
            return [column["type"] for column in engine.schema(frame)], [
                [(value["kind"], value["raw"]) for value in row["values"]] for row in rows
            ]
        finally:
            engine.close()

    polars_written = tmp_path / "polars.parquet"
    pl.read_parquet(source).write_parquet(polars_written)

    duckdb_cells = cells(DuckDBEngine(), source)
    assert duckdb_cells[0] == ["duration", "duration", "duration", "integer"]
    assert duckdb_cells == cells(PolarsEngine(), source) == cells(PandasEngine(), source)
    assert cells(DuckDBEngine(), polars_written) == duckdb_cells
    # DuckDB intervals hold microseconds, so nanoseconds truncate toward zero.
    assert cells(DuckDBEngine(), nanos)[1] == [
        [("duration", "-0.000001")],
        [("duration", "0.000001")],
        [("duration", "0.000002")],
        [("null", None)],
    ]
    lookup = duckdb.connect()
    try:
        reader = duckdb_runtime._duckdb_lookup_reader(str(source), "parquet")
        assert [str(dtype) for dtype in lookup.sql(f"SELECT * FROM {reader}").types] == [
            "INTERVAL",
            "INTERVAL",
            "INTERVAL",
            "BIGINT",
        ]
    finally:
        lookup.close()


def test_duckdb_parquet_export_writes_durations_that_every_python_engine_reads(tmp_path: Path) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    pl = pytest.importorskip("polars")
    pd = pytest.importorskip("pandas")

    columns = {
        "flag": "true",
        "tiny": "-1::TINYINT",
        "small": "-2::SMALLINT",
        "whole": "-3::INTEGER",
        "big": "-4::BIGINT",
        "unsigned tiny": "1::UTINYINT",
        "unsigned small": "2::USMALLINT",
        "unsigned": "3::UINTEGER",
        "unsigned big": "18446744073709551615::UBIGINT",
        "wide": "-99999999999999999999999999999999999999::HUGEINT",
        "ratio": "1.5::FLOAT",
        "value": "2.25::DOUBLE",
        "short decimal": "1.5::DECIMAL(4,1)",
        "decimal": "12.345::DECIMAL(18,3)",
        "long decimal": "1.0000000001::DECIMAL(38,10)",
        "label": "'é'",
        "choice": "'b'::ENUM('a', 'b')",
        "payload": "'\\x01'::BLOB",
        "day": "DATE '2020-01-02'",
        "clock": "TIME '01:02:03.456789'",
        "zoned clock": "TIMETZ '01:02:03+00'",
        "moment": "TIMESTAMP '2020-01-02 03:04:05.678901'",
        "second moment": "TIMESTAMP_S '2020-01-02 03:04:05'",
        "milli moment": "TIMESTAMP_MS '2020-01-02 03:04:05.678'",
        "nano moment": "TIMESTAMP_NS '2020-01-02 03:04:05.678901234'",
        "instant": "TIMESTAMPTZ '2020-01-02 03:04:05+00'",
        "numbers": "[1, NULL, 3]",
        "pair": "[1, 2]::INTEGER[2]",
        "record": "{'x': 1, 'tags': ['a', NULL]}",
    }
    elapsed = ["to_microseconds(-86400000001)", "INTERVAL 40 DAY + INTERVAL 5 SECOND", "NULL::INTERVAL"]
    select = ", ".join(f"{expression} AS {duckdb_runtime._quote_ident(name)}" for name, expression in columns.items())
    rows = " UNION ALL ".join(
        f"SELECT {index} AS row, {select}, {value} AS elapsed" for index, value in enumerate(elapsed)
    )
    sql = f"SELECT * FROM ({rows}) ORDER BY row"
    expected_micros = [-86_400_000_001, 40 * 86_400_000_000 + 5_000_000, None]
    connection = duckdb.connect()
    try:
        exported = tmp_path / "durations.parquet"
        duckdb_runtime._write_relation_export(connection, sql, str(exported), export_options("parquet"))
        # The same export without durations is the reading every engine already agrees on.
        plain = tmp_path / "plain.parquet"
        duckdb_runtime._write_relation_export(
            connection, f"SELECT * EXCLUDE (elapsed) FROM ({sql})", str(plain), export_options("parquet")
        )
        with pytest.raises(duckdb.InvalidInputException, match="cannot preserve this temporal value"):
            duckdb_runtime._write_relation_export(
                connection,
                "SELECT INTERVAL 1 MONTH AS elapsed",
                str(tmp_path / "months.parquet"),
                export_options("parquet"),
            )
        uuid_export = tmp_path / "uuid.parquet"
        duckdb_runtime._write_relation_export(
            connection,
            "SELECT uuid() AS id, to_microseconds(-1) AS elapsed",
            str(uuid_export),
            export_options("parquet"),
        )
    finally:
        connection.close()

    expected_plain_schema = pa.schema([field.with_nullable(True) for field in pq.read_schema(plain)])
    assert pq.read_schema(exported).remove_metadata() == expected_plain_schema.append(
        pa.field("elapsed", pa.duration("us"))
    )
    arrow_table = pq.read_table(exported)
    assert arrow_table.drop_columns(["elapsed"]).equals(pq.read_table(plain).cast(expected_plain_schema))
    assert arrow_table["elapsed"].cast(pa.int64()).to_pylist() == expected_micros
    for loaded in (pl.read_parquet(exported), pl.scan_parquet(exported).collect()):
        assert loaded.drop("elapsed").equals(pl.read_parquet(plain))
        assert loaded.schema["elapsed"] == pl.Duration("us")
        assert loaded["elapsed"].dt.total_microseconds().to_list() == expected_micros
    pandas_frame = pd.read_parquet(exported)
    assert pandas_frame.drop(columns="elapsed").dtypes.equals(pd.read_parquet(plain).dtypes)
    assert str(pandas_frame["elapsed"].dtype) == "timedelta64[us]"
    assert [None if pd.isna(value) else value // pd.Timedelta(microseconds=1) for value in pandas_frame["elapsed"]] == (
        expected_micros
    )

    engine = DuckDBEngine()
    try:
        frame = engine.read_file(str(exported))
        relation = engine.normalize(frame)
        assert engine.schema(frame)[-1]["type"] == "duration"
        assert duckdb.sql(f"SELECT epoch_us(elapsed) FROM ({relation.sql})").fetchall() == [
            (value,) for value in expected_micros
        ]
    finally:
        engine.close()

    # Without a known Arrow reading for every column, durations stay plain microsecond integers.
    assert b"ARROW:schema" not in (pq.read_metadata(uuid_export).metadata or {})
    assert pq.read_table(uuid_export)["elapsed"].to_pylist() == [-1]


@pytest.mark.parametrize("invalid", ["interval", "map_key"])
def test_duckdb_temporal_export_matches_generated_code_and_refuses_hidden_loss(tmp_path: Path, invalid: str) -> None:
    source = tmp_path / "temporal.csv"
    original = b"row,micros,clock\n1,1000,12:00:00+02\n2,1,10:00:00+00\n3,,\n"
    source.write_bytes(original)
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    opened = manager.open_session(
        {"kind": "file", "label": source.name, "path": str(source)}, backend="duckdb", page_size=1
    )
    session_id = opened["metadata"]["sessionId"]
    try:
        expression = (
            'row, to_microseconds(micros * 1000) AS "elapsed ""exact""", '
            'clock::TIMETZ AS clock, 9007199254740993::HUGEINT AS "wide integer"'
        )
        preview = manager.preview_step(
            session_id, 0, step("customCode", code=f"result = df.project({expression!r})"), 0, 1
        )
        applied = manager.apply_draft(session_id, preview["revision"], 0, 1)
        engine = manager.sessions[session_id].engine
        namespace: dict[str, Any] = {}
        exec(compile(applied["code"], "<temporal-cleaning-plan>", "exec"), namespace, namespace)
        generated = namespace["clean_data"](
            duckdb.read_csv(str(source), header=True), connection=duckdb.default_connection()
        )
        text_projection = 'row, "elapsed ""exact"""::VARCHAR, clock::VARCHAR, "wide integer"::VARCHAR'
        before = generated.project(text_projection).fetchall()
        assert before == [
            (1, "00:00:01", "12:00:00+02", "9007199254740993"),
            (2, "00:00:00.001", "10:00:00+00", "9007199254740993"),
            (3, None, None, "9007199254740993"),
        ]
        confirmed = manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []})
        for mode in ("live", "generated"):
            destination = tmp_path / f"{mode}.parquet"
            identity = reserve_export_target(destination)
            if mode == "live":
                assert (
                    manager.export_data(
                        session_id, applied["revision"], str(destination), export_options("parquet"), identity
                    )["kind"]
                    == "dataExported"
                )
            else:
                with ExportTarget(
                    destination, int(identity["device"]), int(identity["inode"])
                ).pinned_writer_path() as writer:
                    export_generated_native(
                        engine, generated, duckdb.default_connection(), writer, export_options("parquet")
                    )
            # Plain DuckDB reads the Arrow duration's stored microseconds; Open Wrangler reads the interval.
            assert duckdb.read_parquet(str(destination)).project('"elapsed ""exact"""').fetchall() == [
                (1_000_000,),
                (1_000,),
                (None,),
            ]
            reader = DuckDBEngine()
            try:
                exported_sql = reader.normalize(reader.read_file(str(destination))).sql
            finally:
                reader.close()
            loaded = duckdb.sql(exported_sql)
            assert loaded.project(text_projection).fetchall() == [
                (1, "00:00:01", "10:00:00+00", "9007199254740993"),
                (2, "00:00:00.001", "10:00:00+00", "9007199254740993"),
                (3, None, None, "9007199254740993"),
            ]
            assert [str(dtype) for dtype in loaded.types] == [
                "BIGINT",
                "INTERVAL",
                "TIME WITH TIME ZONE",
                "DECIMAL(38,0)",
            ]
            assert [column["name"] for column in engine.schema(engine.read_file(str(destination)))] == generated.columns
        assert manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []}) == confirmed
        assert generated.project(text_projection).fetchall() == before

        # Only a later committed row is unsafe; preview and Apply show the valid first row.
        bad_value = (
            "CASE WHEN row = 2 THEN [INTERVAL '1 microsecond'] ELSE [INTERVAL '1 millisecond'] END"
            if invalid == "interval"
            else "CASE WHEN row = 2 THEN MAP(['12:00:00+02'::TIMETZ, '10:00:00+00'::TIMETZ], ['a','b']) "
            "ELSE MAP(['10:00:00+00'::TIMETZ], ['safe']) END"
        )
        expression = f"*, {bad_value} AS nested"
        hidden_step = step("customCode", code=f"result = df.project({expression!r})")
        hidden_step["id"] = "temporal-hidden-loss"
        preview = manager.preview_step(session_id, applied["revision"], hidden_step, 0, 1)
        applied = manager.apply_draft(session_id, preview["revision"], 0, 1)
        confirmed = manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []})
        namespace = {}
        exec(compile(applied["code"], "<temporal-cleaning-plan>", "exec"), namespace, namespace)
        generated = namespace["clean_data"](
            duckdb.read_csv(str(source), header=True), connection=duckdb.default_connection()
        )
        if invalid == "map_key":
            assert generated.filter("row = 2").project(
                "map_extract_value(nested,'12:00:00+02'::TIMETZ), map_extract_value(nested,'10:00:00+00'::TIMETZ)"
            ).fetchall() == [("a", "b")]
        for mode in ("live", "generated"):
            destination = tmp_path / f"unpublished-{mode}.parquet"
            identity = reserve_export_target(destination)
            with pytest.raises(EngineError, match="cannot preserve.*temporal"):
                if mode == "live":
                    manager.export_data(
                        session_id, applied["revision"], str(destination), export_options("parquet"), identity
                    )
                else:
                    with ExportTarget(
                        destination, int(identity["device"]), int(identity["inode"])
                    ).pinned_writer_path() as writer:
                        export_generated_native(
                            engine, generated, duckdb.default_connection(), writer, export_options("parquet")
                        )
            assert not destination.exists() or _regular_file_identity(destination) == (
                int(identity["device"]),
                int(identity["inode"]),
            )
        assert manager.get_page(session_id, applied["revision"], 0, 10, {"filters": [], "sort": []}) == confirmed
        fallback = tmp_path / "exact.csv"
        assert (
            manager.export_data(
                session_id, applied["revision"], str(fallback), export_options("csv"), reserve_export_target(fallback)
            )["kind"]
            == "dataExported"
        )
        assert ("00:00:00.000001" if invalid == "interval" else "12:00:00+02") in fallback.read_text()
        assert source.read_bytes() == original
    finally:
        manager.close_all()


@pytest.mark.parametrize("source_kind", ["notebookVariable", "notebookOutput"])
def test_duckdb_live_notebook_session_owns_the_exact_relation_without_conversion_or_sql_replay(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    source_kind: str,
) -> None:
    install_conversion_guards(monkeypatch)
    connection = duckdb.connect()
    connection.execute(
        "CREATE TABLE private_orders AS "
        "SELECT * FROM (VALUES (7, 'Milan'), (11, 'Berlin'), (9, 'Paris'), (13, 'Berlin')) AS rows(order_id, city)"
    )
    relation = connection.table("private_orders").project("*, uuid() AS token").order("random()")
    monkeypatch.setattr(__main__, "duck_orders", relation, raising=False)
    monkeypatch.setattr(__main__, "orders_connection", connection, raising=False)
    source = {
        "kind": source_kind,
        "label": "duck_orders",
        "variableName": "duck_orders",
        "duckdbConnection": {"kind": "variable", "name": "orders_connection"},
    }

    def reject_unrelated_connection() -> Any:
        raise AssertionError("A live notebook relation must never replay SQL on an unrelated DuckDB connection")

    monkeypatch.setattr(duckdb_runtime, "_connect", reject_unrelated_connection)
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    owner = None
    try:
        opened = manager.open_session(
            source,
            backend="duckdb",
            mode="editing",
            page_size=2,
        )
        session_id = opened["metadata"]["sessionId"]
        assert opened["metadata"]["backend"] == "duckdb"
        assert opened["metadata"]["mode"] == "editing"
        capabilities = opened["metadata"]["capabilities"]
        assert {key: value for key, value in capabilities.items() if key != "supportedOperations"} == {
            "editable": True,
            "pairAnalysis": True,
            "dataHealth": True,
            "lazy": False,
            "cancel": True,
            "find": True,
            "exportCsv": True,
            "exportParquet": True,
            "exportJsonl": True,
            "exportExcel": True,
            "exportFeather": True,
            "notebookInsert": source_kind == "notebookVariable",
        }
        assert set(capabilities["supportedOperations"]) == {
            item["kind"] for item in operation_catalog() if item["kind"] not in {"customCode", "explodeList"}
        }
        assert opened["metadata"]["shape"] == {"rows": 4, "columns": 3}
        view = {"logic": "and", "filters": [], "sort": []}
        full_page = manager.get_page(session_id, 0, 0, 4, view)["page"]
        adjacent = manager.get_page(session_id, 0, 2, 2, view)["page"]
        assert opened["page"]["rows"] + adjacent["rows"] == full_page["rows"]
        assert {row["values"][0]["display"] for row in full_page["rows"]} == {"7", "9", "11", "13"}
        projected = [
            row for offset in (0, 2) for row in manager.get_page(session_id, 0, offset, 2, view, 2, 1)["page"]["rows"]
        ]
        assert projected == [{**row, "values": [row["values"][2]]} for row in full_page["rows"]]
        original = manager.sessions[session_id].original
        assert isinstance(original, DuckDBNotebookPlan)
        owner = original.owner
        filtered_view = {
            "filters": [
                {
                    "column": "order_id",
                    "type": "integer",
                    "predicates": [{"kind": "predicate", "operator": "gte", "value": 9}],
                }
            ],
            "sort": [{"column": "city", "direction": "asc", "nulls": "last"}],
        }
        expected = sorted(
            (row for row in full_page["rows"] if row["values"][0]["raw"] >= 9),
            key=lambda row: row["values"][1]["raw"],
        )
        filtered_rows = [
            row
            for offset in (0, 2)
            for row in manager.get_page(session_id, 0, offset, 2, filtered_view)["page"]["rows"]
        ]
        assert {row["values"][0]["raw"] for row in filtered_rows} == {9, 11, 13}
        assert filtered_rows == [{**row, "rowNumber": index} for index, row in enumerate(expected)]
        copied = [
            row
            for offset in (0, 2)
            for row in manager.get_page(session_id, 0, offset, 2, filtered_view, 2, 1)["page"]["rows"]
        ]
        assert copied == [{**row, "values": [row["values"][2]]} for row in filtered_rows]

        sorted_page = manager.get_page(
            session_id,
            0,
            0,
            10,
            {
                "logic": "and",
                "filters": [],
                "sort": [{"column": "order_id", "direction": "desc", "nulls": "last"}],
            },
        )
        assert [row["values"][0]["display"] for row in sorted_page["page"]["rows"]] == ["13", "11", "9", "7"]
        summary = manager.get_summary(
            session_id,
            0,
            {"logic": "and", "filters": [], "sort": []},
            ["c:source:0"],
        )["summaries"][0]
        assert summary["numeric"]["min"] == 7.0
        assert summary["numeric"]["max"] == 13.0

        sort_by_order = step(
            "sortRows",
            rules=[{"column": {"id": "c:source:0", "name": "order_id"}, "direction": "asc", "nulls": "last"}],
        )
        preview = manager.preview_step(session_id, 0, sort_by_order, 0, 10)
        applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
        revision = applied["revision"]
        captured_tokens = {row["values"][0]["raw"]: row["values"][2]["raw"] for row in full_page["rows"]}
        committed = manager.get_page(session_id, revision, 0, 10, view)["page"]
        assert [(row["values"][0]["raw"], row["values"][2]["raw"]) for row in committed["rows"]] == sorted(
            captured_tokens.items()
        )
        output = tmp_path / "sorted.csv"
        assert (
            manager.export_data(
                session_id, revision, str(output), export_options("csv"), reserve_export_target(output)
            )["kind"]
            == "dataExported"
        )
        assert output.read_text().splitlines() == [
            "order_id,city,token",
            *(
                f"{order},{city},{captured_tokens[order]}"
                for order, city in [(7, "Milan"), (9, "Paris"), (11, "Berlin"), (13, "Berlin")]
            ),
        ]
        # Generated code reads the relation again, so its volatile uuid() column is fresh.
        scope: dict[str, Any] = {}
        exec(applied["code"], scope)
        generated = scope["clean_data"](relation).fetchall()
        assert [row[:2] for row in generated] == [(7, "Milan"), (9, "Paris"), (11, "Berlin"), (13, "Berlin")]
        assert {str(row[2]) for row in generated}.isdisjoint(captured_tokens.values())
        with pytest.raises(EngineError, match="Custom Code is not available for DuckDB notebook relations"):
            manager.preview_step(session_id, revision, step("customCode", code="result = df"), 0, 10)

        cloned = manager.open_session(
            source,
            backend="duckdb",
            mode="editing",
            page_size=4,
            clone_from={"sessionId": session_id, "revision": revision},
        )
        clone_id = cloned["metadata"]["sessionId"]
        assert manager.close_session(session_id, revision) == {"kind": "sessionClosed", "sessionId": session_id}
        assert owner.closed is True
        assert manager.get_page(clone_id, 0, 0, 4, view)["page"]["rows"] == full_page["rows"]
        assert vars(__main__)["duck_orders"] is relation
        assert connection.table("private_orders").fetchall() == [
            (7, "Milan"),
            (11, "Berlin"),
            (9, "Paris"),
            (13, "Berlin"),
        ]
        assert relation.project("order_id").order("order_id").fetchall() == [(7,), (9,), (11,), (13,)]
        monkeypatch.setattr(__main__, "orders_connection", object())
        with pytest.raises(EngineError, match="no longer available"):
            manager.open_session(source, backend="duckdb", page_size=2)
        assert list(manager.sessions) == [clone_id]
        assert connection.execute("SELECT 17").fetchall() == [(17,)]
    finally:
        manager.close_all()
        connection.close()


def test_duckdb_notebook_session_operations_match_generated_code(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    install_conversion_guards(monkeypatch)
    lookup = tmp_path / "groups.csv"
    lookup.write_text("group,label\na,Alpha\nb,Beta\n", encoding="utf-8")
    group, text, tags, value, other, day = (
        {"id": f"c:source:{index}", "name": name}
        for index, name in enumerate(["group", "text", "tags", "value", "other", "date"])
    )
    record = {"id": "c:source:6", "name": "record"}
    label_a = typed_selection_value("a", "string")
    label_b = typed_selection_value("b", "string")
    plans = [
        [
            step("sortRows", rules=[{"column": value, "direction": "desc", "nulls": "last"}]),
            step(
                "filterRows",
                filterModel={
                    "logic": "and",
                    "filters": [
                        {
                            "column": text,
                            "type": "string",
                            "logic": "and",
                            "predicates": [{"kind": "predicate", "operator": "contains", "value": "alpha"}],
                        }
                    ],
                    "sort": [],
                },
            ),
            step("fillMissingValues", column=value, replacement={"kind": "median"}),
            step("dropMissingRows", columns=[value], how="any"),
            step("dropDuplicates", columns=[value, other], keep="first"),
        ],
        [
            step(
                "conditionalColumn",
                column=value,
                columnType="float",
                predicate={"kind": "predicate", "operator": "gte", "value": "2"},
                newColumn="above_two",
                resultType="boolean",
                trueValue=True,
                falseValue=False,
                missingValue=None,
            ),
            step("markDuplicates", columns=[value], newColumn="is_duplicate"),
            step("cloneColumn", column=value, newName="value_copy"),
            step("formula", leftColumn=other, operator="multiply", value=10, newColumn="score"),
            step("textLength", column=text, newColumn="text_length"),
            step("castColumn", column=other, dtype="float"),
            step("renameColumn", column=group, newName="category"),
            step("extractStructFields", column=record, fields=[{"field": "size", "newColumn": "size"}]),
            step("dropColumns", columns=[tags, day, record]),
            step(
                "selectColumns",
                columns=[
                    {"id": "c:source:0", "name": "category"},
                    text,
                    value,
                    other,
                    {"id": "c:step:duckdb-cloneColumn:0", "name": "value_copy"},
                    {"id": "c:step:duckdb-textLength:0", "name": "text_length"},
                    {"id": "c:step:duckdb-extractStructFields:0", "name": "size"},
                ],
            ),
        ],
        [
            step("stripText", column=text, newColumn="clean"),
            step("findReplace", column=text, find="-", replacement=" ", newColumn="replaced"),
            step("splitText", column=text, delimiter="-", index=1, newColumn="suffix"),
            step("splitTextColumns", column=text, delimiter="-", newColumns=["text_part", "text_remainder"]),
            step("extractRegexGroup", column=text, pattern="([A-Za-z]+)-", group=1, newColumn="regex_word"),
            step("lowerText", column=text, newColumn="lower"),
            step("upperText", column=text, newColumn="upper"),
            step("capitalizeText", column=text, newColumn="capitalized"),
            step("oneHotEncode", columns=[group], prefixSeparator="_", dropOriginal=False),
            step("multiLabelBinarize", column=tags, delimiter="|", prefix="tag_", dropOriginal=False),
            step("minMaxScale", column=value, newColumn="scaled"),
            step("denseRank", column=value, direction="asc", newColumn="ranked"),
            step("roundNumber", column=value, decimals=0, newColumn="rounded"),
            step("floorNumber", column=value, newColumn="floored"),
            step("ceilNumber", column=value, newColumn="ceiled"),
            step("formatDatetime", column=day, format="%Y/%m", newColumn="month"),
            step(
                "replaceMatches",
                columns=[text, value],
                find="-",
                replacement="+",
                matchCase=True,
                wholeCell=False,
                spelling="python",
            ),
        ],
        [step("pivotLonger", columns=[group, text], labelColumn="measure", valueColumn="reading")],
        [
            step("selectColumns", columns=[other, group, value]),
            step(
                "pivotWider",
                namesFrom=group,
                valuesFrom=value,
                outputs=[{"key": label_a, "name": "group_a_value"}, {"key": label_b, "name": "group_b_value"}],
            ),
        ],
        [
            step(
                "groupBy",
                keys=[group],
                aggregations=[
                    {"column": value, "operation": "sum", "alias": "total"},
                    {"column": other, "operation": "mean", "alias": "average"},
                    {"column": text, "operation": "count", "alias": "texts"},
                    {"column": tags, "operation": "nUnique", "alias": "tag_sets"},
                ],
            )
        ],
        [
            step(
                "byExample",
                sourceColumns=[group, other],
                newColumn="label",
                examples=[{"inputs": ["a", 2], "output": "a-2"}, {"inputs": ["b", 4], "output": "b-4"}],
            )
        ],
        [
            step(
                "lookupColumns",
                file={"path": str(lookup), "format": "csv"},
                keys=[{"column": group, "lookupColumn": "group"}],
                columns=[{"lookupColumn": "label", "newColumn": "group_label"}],
            )
        ],
        [
            step(
                "expression",
                newColumn="expression_score",
                resultType="float",
                expression={
                    "kind": "case",
                    "branches": [
                        {
                            "when": {
                                "kind": "condition",
                                "column": value,
                                "columnType": "float",
                                "predicate": {"kind": "predicate", "operator": "isNull"},
                            },
                            "then": {"kind": "literal", "value": 0},
                        },
                        {
                            "when": {
                                "kind": "condition",
                                "column": text,
                                "columnType": "string",
                                "predicate": {"kind": "predicate", "operator": "contains", "value": "alpha"},
                            },
                            "then": {
                                "kind": "call",
                                "function": "round",
                                "arguments": [
                                    {
                                        "kind": "call",
                                        "function": "abs",
                                        "arguments": [{"kind": "column", "column": value, "columnType": "float"}],
                                    },
                                    {"kind": "literal", "value": 2},
                                ],
                            },
                        },
                    ],
                    "otherwise": {"kind": "literal", "value": -1},
                },
            )
        ],
        [
            step("sliceRows", mode="last", count=2),
            step(
                "combineColumns", columns=[text, group], delimiter="-", nullHandling="skipNulls", newColumn="text_group"
            ),
        ],
        [step("appendFile", file={"path": str(lookup), "format": "csv"})],
        [
            step(
                "joinTables",
                joinType="left",
                file={"path": str(lookup), "format": "csv"},
                keys=[{"column": group, "rightColumn": "group"}],
                columns=[{"rightColumn": "label", "newColumn": "group_label"}],
            )
        ],
        [
            step(
                "windowFunction",
                **{"function": "rolling_sum"},
                partitionBy=[group],
                orderBy=[{"column": value, "direction": "asc", "nulls": "last"}],
                column=value,
                window=2,
                newColumn="rolling_value",
            )
        ],
        [step("binColumn", column=value, method="equalWidth", binCount=2, newColumn="value_bin")],
        [step("sqlQuery", query='SELECT "group", text, value FROM df WHERE value IS NOT NULL ORDER BY value')],
        [
            step("castColumn", column=day, dtype="date"),
            step("cloneColumn", column=day, newName="later_date"),
            step("extractDatetimePart", column=day, part="weekday", newColumn="weekday"),
            step("truncateDatetime", column=day, part="month", newColumn="month_start"),
            step("dateAdd", column=day, amount=2, unit="hour", newColumn="promoted_moment"),
            step(
                "dateDiff",
                startColumn=day,
                endColumn={"id": "c:step:duckdb-cloneColumn:0", "name": "later_date"},
                unit="day",
                newColumn="gap",
            ),
            step(
                "convertTimezone",
                column={"id": "c:step:duckdb-dateAdd:0", "name": "promoted_moment"},
                timezone="Asia/Tokyo",
                newColumn="tokyo",
            ),
        ],
    ]
    covered = {operation["kind"] for plan in plans for operation in plan}
    assert covered == {item["kind"] for item in operation_catalog()} - {"customCode", "explodeList"}
    with duckdb.connect() as connection:
        connection.execute(
            "CREATE TABLE private_source AS SELECT *, {'size': other * 2} AS record FROM ("
            + source_relation().sql_query()
            + ")"
        )
        relation = connection.table("private_source")
        source = notebook_relation_source(monkeypatch, relation, connection)
        manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
        try:
            for plan in plans:
                opened = manager.open_session(source, backend="duckdb", mode="editing", page_size=10)
                session_id = opened["metadata"]["sessionId"]
                revision = 0
                code = ""
                for operation in plan:
                    preview = manager.preview_step(session_id, revision, operation, 0, 10)
                    applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
                    revision, code = applied["revision"], applied["code"]
                session = manager.sessions[session_id]
                engine = session.engine
                assert isinstance(engine, DuckDBEngine)
                row_id = duckdb_runtime._quote_ident(engine._row_id_column(session.committed))
                live = engine._terminal_rows(session.committed, f"SELECT * EXCLUDE ({row_id}) FROM ow")
                scope: dict[str, Any] = {}
                exec(code, scope)
                clean_data = scope["clean_data"]
                if "connection" in inspect.signature(clean_data).parameters:
                    generated = clean_data(relation, connection=connection).fetchall()
                else:
                    generated = clean_data(relation).fetchall()
                assert len(live) == len(generated)
                for live_row, generated_row in zip(live, generated, strict=True):
                    assert [None if isinstance(item, float) and isnan(item) else item for item in live_row] == [
                        None if isinstance(item, float) and isnan(item) else item for item in generated_row
                    ]
                manager.close_session(session_id, revision)
        finally:
            manager.close_all()
        assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
        assert connection.table("private_source").count("*").fetchall() == [(4,)]


@pytest.mark.parametrize("state", ["open", "aborted"])
def test_duckdb_notebook_editing_waits_for_the_caller_transaction(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, state: str
) -> None:
    with duckdb.connect() as connection:
        connection.execute(
            "CREATE TABLE orders AS SELECT CAST(170141183460469231731687303715884105727 AS HUGEINT) AS big"
        )
        connection.execute("CREATE TABLE journal(note VARCHAR)")
        source = notebook_relation_source(monkeypatch, connection.table("orders"), connection)
        manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
        try:
            opened = manager.open_session(source, backend="duckdb", mode="editing", page_size=10)
            session_id = opened["metadata"]["sessionId"]
            clone = step("cloneColumn", column={"id": "c:source:0", "name": "big"}, newName="copy")
            connection.execute("BEGIN TRANSACTION")
            connection.execute("INSERT INTO journal VALUES ('caller work')")
            if state == "aborted":
                with pytest.raises(duckdb.ConversionException):
                    connection.execute("SELECT CAST('x' AS INTEGER)")
            output = tmp_path / "orders.parquet"
            for attempt in (
                lambda: manager.preview_step(session_id, 0, clone, 0, 10),
                lambda: manager.export_data(
                    session_id, 0, str(output), export_options("parquet"), reserve_export_target(output)
                ),
            ):
                with pytest.raises(EngineError, match="Commit or roll back the open transaction"):
                    attempt()
            if state == "open":
                assert connection.sql("SELECT * FROM journal").fetchall() == [("caller work",)]
                connection.execute("COMMIT")
                assert connection.sql("SELECT * FROM journal").fetchall() == [("caller work",)]
            else:
                connection.execute("ROLLBACK")
            assert manager.preview_step(session_id, 0, clone, 0, 10)["kind"] == "stepPreview"
        finally:
            manager.close_all()


@pytest.mark.parametrize("mode", ["rows", "metadata", "multiple", "binding_error", "execution_error", "source_removed"])
def test_duckdb_notebook_terminal_releases_only_its_query_view(mode: str) -> None:
    calls: list[int] = []
    with duckdb.connect() as connection:

        def observed(value: int) -> int:
            calls.append(value)
            if mode == "execution_error":
                raise ValueError("owned source execution failed")
            return value

        connection.create_function("owned_observed", observed, [BIGINT], BIGINT, side_effects=True)
        connection.execute("CREATE TABLE owned_source AS SELECT * FROM (VALUES (7::BIGINT), (11)) source(value)")
        connection.execute("CREATE TEMP VIEW unrelated_view AS SELECT 29 AS sentinel")
        relation = connection.sql("SELECT owned_observed(value) AS value FROM owned_source")
        owner = duckdb_runtime._DuckDBNotebookRelationOwner(relation)
        sql = f'SELECT * FROM "{owner.alias}"'
        try:
            with owner.terminal() as terminal:
                if mode == "binding_error":
                    with pytest.raises(duckdb.BinderException, match="absent"):
                        terminal.execute(f'SELECT absent FROM "{owner.alias}"')
                elif mode == "execution_error":
                    with pytest.raises(duckdb.InvalidInputException, match="owned source execution failed"):
                        terminal.execute(sql).fetchall()
                elif mode == "metadata":
                    result = terminal.sql(sql)
                    assert result.columns == ["value"]
                    assert [str(dtype) for dtype in result.types] == ["BIGINT"]
                    result = None
                else:
                    assert terminal.execute(sql).fetchall() == [(7,), (11,)]
                    if mode == "multiple":
                        assert terminal.execute(f'SELECT sum(value) FROM "{owner.alias}"').fetchall() == [(18,)]
                    if mode == "source_removed":
                        connection.execute("DROP TABLE owned_source")
            expected_calls = [] if mode in {"metadata", "binding_error"} else [7]
            if mode not in {"metadata", "binding_error", "execution_error"}:
                expected_calls = [7, 11] * (2 if mode == "multiple" else 1)
            assert calls == expected_calls
            assert (
                connection.execute(
                    "SELECT view_name FROM duckdb_views() "
                    "WHERE starts_with(view_name, '__open_wrangler_notebook_source_')"
                ).fetchall()
                == []
            )
            assert connection.execute("SELECT * FROM unrelated_view").fetchall() == [(29,)]
        finally:
            owner.close()
            owner.close()
        assert owner.closed is True
        assert calls == expected_calls
        assert connection.execute("SELECT 1").fetchone() == (1,)


@pytest.mark.parametrize(
    ("object_kind", "uppercase"),
    [("TABLE", False), ("VIEW", False), ("TEMP TABLE", False), ("TEMP VIEW", False), ("TEMP VIEW", True)],
)
def test_duckdb_notebook_query_alias_collision_preserves_caller_object(
    monkeypatch: pytest.MonkeyPatch, object_kind: str, uppercase: bool
) -> None:
    from uuid import UUID

    monkeypatch.setattr(duckdb_runtime, "uuid4", lambda: UUID(int=1))
    alias = "__open_wrangler_notebook_source_" + UUID(int=1).hex
    existing_name = alias.upper() if uppercase else alias
    with duckdb.connect() as connection:
        connection.execute(f'CREATE {object_kind} "{existing_name}" AS SELECT 99 AS sentinel')
        relation = connection.sql("SELECT 7 AS value")
        engine = DuckDBEngine()
        try:
            with pytest.raises(EngineError, match="already exists"):
                engine.normalize_notebook_relation(relation)
            assert connection.execute(f'SELECT * FROM "{existing_name}"').fetchall() == [(99,)]
            assert relation.fetchall() == [(7,)]
        finally:
            engine.close()
            engine.close()
        assert connection.execute(f'SELECT * FROM "{existing_name}"').fetchall() == [(99,)]


@pytest.mark.parametrize("read_again", [False, True])
def test_duckdb_notebook_query_view_replacement_is_not_overwritten_or_removed(read_again: bool) -> None:
    with duckdb.connect() as connection:
        relation = connection.sql("SELECT 7 AS value")
        owner = duckdb_runtime._DuckDBNotebookRelationOwner(relation)
        try:
            with owner.terminal() as terminal:
                assert terminal.execute(f'SELECT * FROM "{owner.alias}"').fetchall() == [(7,)]
                original_oid = connection.execute(
                    "SELECT view_oid FROM duckdb_views() WHERE view_name = ?", [owner.alias]
                ).fetchall()
                connection.execute(f'CREATE OR REPLACE TEMP VIEW "{owner.alias}" AS SELECT 99 AS sentinel')
                replacement_oid = connection.execute(
                    "SELECT view_oid FROM duckdb_views() WHERE view_name = ?", [owner.alias]
                ).fetchall()
                assert replacement_oid != original_oid
                if read_again:
                    with pytest.raises(EngineError, match="no longer owned"):
                        terminal.execute(f'SELECT * FROM "{owner.alias}"')
            assert connection.execute(f'SELECT * FROM "{owner.alias}"').fetchall() == [(99,)]
            assert (
                connection.execute("SELECT view_oid FROM duckdb_views() WHERE view_name = ?", [owner.alias]).fetchall()
                == replacement_oid
            )
        finally:
            owner.close()
        assert relation.fetchall() == [(7,)]


def test_duckdb_notebook_terminal_cleanup_does_not_replace_the_primary_error() -> None:
    connection = duckdb.connect()
    owner = duckdb_runtime._DuckDBNotebookRelationOwner(connection.sql("SELECT 7 AS value"))
    try:
        with pytest.raises(duckdb.BinderException, match="absent"), owner.terminal() as terminal:
            try:
                terminal.execute(f'SELECT absent FROM "{owner.alias}"')
            except duckdb.BinderException:
                connection.close()
                raise
    finally:
        owner.close()
        connection.close()
    assert owner.closed is True


def test_duckdb_notebook_session_close_does_not_leave_query_views(monkeypatch: pytest.MonkeyPatch) -> None:
    with duckdb.connect() as connection:
        connection.execute("CREATE TABLE private_values AS SELECT 7 AS value UNION ALL SELECT 11")
        relation = connection.table("private_values")
        monkeypatch.setattr(__main__, "owned_values", relation, raising=False)
        monkeypatch.setattr(__main__, "values_connection", connection, raising=False)
        manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
        try:
            for _ in range(2):
                opened = manager.open_session(
                    {
                        "kind": "notebookVariable",
                        "label": "owned_values",
                        "variableName": "owned_values",
                        "duckdbConnection": {"kind": "variable", "name": "values_connection"},
                    },
                    backend="duckdb",
                    page_size=2,
                )
                session_id = opened["metadata"]["sessionId"]
                assert [row["values"][0]["display"] for row in opened["page"]["rows"]] == ["7", "11"]
                original = manager.sessions[session_id].original
                assert isinstance(original, DuckDBNotebookPlan)
                manager.close_session(session_id, opened["metadata"]["revision"])
                assert original.owner.closed is True
                assert (
                    connection.execute(
                        "SELECT view_name FROM duckdb_views() "
                        "WHERE starts_with(view_name, '__open_wrangler_notebook_source_')"
                    ).fetchall()
                    == []
                )
                assert relation.fetchall() == [(7,), (11,)]
        finally:
            manager.close_all()
            manager.close_all()
