from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
from pathlib import Path
from typing import Any

import duckdb
import pandas as pd
import polars as pl
import pyarrow as pa
import pyarrow.feather as feather
import pytest

from openwrangler_runtime.database_explorer import list_database_objects
from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.local_sources import (
    LocalSourceError,
    redact_remote_text,
    redact_remote_url,
    remote_source_options,
    resolve_lakehouse,
    sqlite_table_option,
    validate_remote_url,
    validate_sqlite_table_name,
)
from openwrangler_runtime.protocol import ProtocolError, decode_request
from openwrangler_runtime.runnable_script import validate_runnable_script_source
from openwrangler_runtime.session import SessionManager
from openwrangler_runtime.session_source import SourceChangedError


def open_request(source: dict[str, Any], **overrides: Any) -> dict[str, Any]:
    request: dict[str, Any] = {
        "kind": "openSession",
        "source": source,
        "pageSize": 50,
        "columnOffset": 0,
        "columnLimit": 32,
    }
    request.update(overrides)
    return request


def file_source(path: Path, label: str | None = None, **import_options: Any) -> dict[str, Any]:
    source: dict[str, Any] = {
        "kind": "file",
        "label": label or path.name,
        "path": str(path),
        "uri": path.as_uri(),
    }
    if import_options:
        source["importOptions"] = import_options
    return source


def remote_source(url: str, fmt: str = "parquet", **extra: Any) -> dict[str, Any]:
    source: dict[str, Any] = {
        "kind": "file",
        "label": "Remote Parquet source",
        "path": url,
        "importOptions": {"remoteFormat": fmt, **extra},
    }
    return source


def sqlite_database(path: Path) -> Path:
    connection = sqlite3.connect(path)
    try:
        connection.execute("CREATE TABLE orders(id INTEGER, label TEXT, amount REAL)")
        connection.executemany(
            "INSERT INTO orders VALUES (?, ?, ?)", [(1, "alpha", 1.5), (2, "beta", 2.5), (3, None, 3.5)]
        )
        connection.execute("CREATE VIEW recent_orders AS SELECT id, label FROM orders WHERE id >= 2")
        connection.commit()
    finally:
        connection.close()
    return path


def arrow_file(path: Path) -> Path:
    table = pa.table({"id": [2, 1, 3], "label": ["beta", "alpha", None]})
    feather.write_feather(table, path)
    return path


def test_remote_url_validation_and_redaction_never_expose_host_paths_or_queries() -> None:
    url = "https://private.example.test/vault/team/orders.parquet?sig=top-secret&scope=write"
    assert validate_remote_url(url, "parquet") == url
    configured = remote_source_options(remote_source(url, remoteTimeoutMs=1500))
    assert configured is not None and configured.timeout_ms == 1500
    assert redact_remote_url(url) == "[remote source]"
    for message in [
        redact_remote_text(f"failed to read {url}", url),
        redact_remote_text(f"failed to read {url}"),
        redact_remote_text("request failed for s3://private-bucket/secret/data.csv?token=abc"),
    ]:
        assert "private.example.test" not in message
        assert "private-bucket" not in message
        assert "vault/team" not in message
        assert "secret" not in message
        assert "token=abc" not in message
        assert "sig=top-secret" not in message
    assert redact_remote_text("driver error https://example.test/data.csv?token=abc") == "driver error [remote source]"

    for invalid in [
        "http://example.test/data.parquet",
        "ftp://example.test/data.parquet",
        "https://user:pass@example.test/data.parquet",
        "s3:///data.parquet",
        "https://example.test/",
        "https://example.test/data.csv",
        "https://example.test/data.parquet\n",
        "https://example.test/data.parquet#fragment",
        "https://example.test/data.parquet?x=\\bad",
        "https://example.test/" + "a" * 3000 + ".parquet",
    ]:
        with pytest.raises(LocalSourceError):
            validate_remote_url(invalid, "parquet")
    with pytest.raises(LocalSourceError, match="user names or credentials"):
        validate_remote_url("https://user@example.test/data.parquet", "parquet")
    with pytest.raises(LocalSourceError, match="integer"):
        remote_source_options(remote_source("https://example.test/data.parquet", remoteTimeoutMs=100))
    with pytest.raises(LocalSourceError, match="must not mix|only remoteFormat"):
        remote_source_options(
            {
                "kind": "file",
                "path": "https://example.test/data.parquet",
                "importOptions": {"remoteFormat": "parquet", "delimiter": ","},
            }
        )


def test_protocol_validates_every_new_source_kind_and_read_only_mode() -> None:
    url = "https://example.test/data.parquet"
    decoded = decode_request(open_request(remote_source(url), backend="polars", mode="viewing"))
    assert decoded["source"]["path"] == url
    assert decoded["source"]["importOptions"] == {"remoteFormat": "parquet"}

    for source, overrides, match in [
        (remote_source(url), {"mode": "editing"}, "read-only"),
        (remote_source(url), {"backend": "pandas"}, "Polars or DuckDB"),
        (remote_source(url), {"backend": "r"}, "Polars or DuckDB"),
        ({**remote_source(url), "uri": "file:///tmp/data.parquet"}, {}, "without a local URI"),
        (remote_source("http://example.test/data.parquet"), {}, "https://, s3://, and gs://"),
        (remote_source("https://example.test/data.csv"), {}, "ending in .parquet"),
        (remote_source(url, remoteTimeoutMs=500), {}, "integer"),
        (
            {
                "kind": "file",
                "label": "mixed.parquet",
                "path": url,
                "importOptions": {"remoteFormat": "parquet", "delimiter": ","},
            },
            {},
            "must not mix",
        ),
    ]:
        with pytest.raises(ProtocolError, match=match):
            decode_request(open_request(source, **overrides))

    sqlite_source = {
        "kind": "file",
        "label": "orders.sqlite",
        "path": "/tmp/orders.sqlite",
        "importOptions": {"sqliteTable": "orders"},
    }
    for backend in ("pandas", "duckdb"):
        decode_request(open_request(sqlite_source, backend=backend, mode="viewing"))
    for source, overrides, match in [
        (sqlite_source, {"mode": "editing"}, "read-only"),
        (sqlite_source, {"backend": "polars"}, "Pandas or DuckDB"),
        (
            {
                "kind": "file",
                "label": "orders.sqlite",
                "path": "https://example.test/orders.sqlite",
                "importOptions": {"sqliteTable": "orders"},
            },
            {},
            "local database path",
        ),
        (
            {
                "kind": "file",
                "label": "orders.txt",
                "path": "/tmp/orders.txt",
                "importOptions": {"sqliteTable": "orders"},
            },
            {},
            "requires a .sqlite or .db",
        ),
        (
            {
                "kind": "file",
                "label": "orders.sqlite",
                "path": "/tmp/orders.sqlite",
                "importOptions": {"sqliteTable": "bad\nname"},
            },
            {},
            "control characters",
        ),
        (
            {
                "kind": "file",
                "label": "orders.sqlite",
                "path": "/tmp/orders.sqlite",
                "importOptions": {"sqliteTable": "orders", "delimiter": ","},
            },
            {},
            "accepts only sqliteTable",
        ),
    ]:
        with pytest.raises(ProtocolError, match=match):
            decode_request(open_request(source, **overrides))

    lakehouse_source = {
        "kind": "file",
        "label": "events",
        "path": "/tmp/events",
        "importOptions": {"lakehouse": "delta"},
    }
    decode_request(open_request(lakehouse_source, backend="polars"))
    decode_request(open_request(lakehouse_source, backend="duckdb"))
    for source, overrides, match in [
        (lakehouse_source, {"backend": "pandas"}, "Polars or DuckDB"),
        (lakehouse_source, {"backend": "r"}, "Polars or DuckDB"),
        (
            {
                "kind": "file",
                "label": "events",
                "path": "https://example.test/events",
                "importOptions": {"lakehouse": "delta"},
            },
            {},
            "local directory path",
        ),
        (
            {"kind": "file", "label": "events", "path": "/tmp/events", "importOptions": {"lakehouse": "hudi"}},
            {},
            "delta or iceberg",
        ),
    ]:
        with pytest.raises(ProtocolError, match=match):
            decode_request(open_request(source, **overrides))


def test_lakehouse_discovery_signatures_markers_and_symlink_escapes(tmp_path: Path) -> None:
    def build(folder: Path, marker: str) -> Path:
        (folder / marker).mkdir(parents=True)
        (folder / marker / "state.json").write_text("{}", encoding="utf-8")
        data = folder / "part-000.parquet"
        data.write_bytes(b"not read by discovery")
        return data

    delta = tmp_path / "delta-table"
    data = build(delta, "_delta_log")
    resolved = resolve_lakehouse(str(delta), {"lakehouse": "delta"})
    assert resolved.format == "delta"
    assert resolved.files == (str(data.resolve()),)
    assert resolved.signature[0][0] == "part-000.parquet"
    assert len(resolved.signature[0]) == 7
    data.write_bytes(b"not read by discovery, changed size")
    assert resolve_lakehouse(str(delta), {"lakehouse": "delta"}).signature != resolved.signature

    iceberg = tmp_path / "iceberg-table"
    build(iceberg, "metadata")
    assert resolve_lakehouse(str(iceberg), {"lakehouse": "iceberg"}).format == "iceberg"

    with pytest.raises(LocalSourceError, match="require a lakehouse format"):
        resolve_lakehouse(str(delta), {})
    with pytest.raises(LocalSourceError, match="Expected a delta table"):
        resolve_lakehouse(str(tmp_path), {"lakehouse": "delta"})
    empty = tmp_path / "empty-delta"
    (empty / "_delta_log").mkdir(parents=True)
    with pytest.raises(LocalSourceError, match="No Parquet data files"):
        resolve_lakehouse(str(empty), {"lakehouse": "delta"})

    outside = tmp_path / "outside.parquet"
    outside.write_bytes(b"outside")
    escaped = delta / "escaped.parquet"
    try:
        escaped.symlink_to(outside)
    except (OSError, NotImplementedError):
        pass
    else:
        with pytest.raises(LocalSourceError, match="resolves outside"):
            resolve_lakehouse(str(delta), {"lakehouse": "delta"})
        escaped.unlink()

    marker_link = tmp_path / "linked-marker"
    marker_link.mkdir()
    (tmp_path / "external-log").mkdir()
    try:
        (marker_link / "_delta_log").symlink_to(tmp_path / "external-log", target_is_directory=True)
    except (OSError, NotImplementedError):
        pass
    else:
        with pytest.raises(LocalSourceError, match="regular directory"):
            resolve_lakehouse(str(marker_link), {"lakehouse": "delta"})


def test_sqlite_table_validation_and_discovery_row_counts(tmp_path: Path) -> None:
    database = sqlite_database(tmp_path / "orders.sqlite")
    assert sqlite_table_option({"sqliteTable": "orders"}) == "orders"
    assert validate_sqlite_table_name("order view") == "order view"
    for invalid in ["", "bad\nname", "x" * 1025, None]:
        with pytest.raises(LocalSourceError):
            validate_sqlite_table_name(invalid)
    with pytest.raises(LocalSourceError, match="only the sqliteTable import option"):
        sqlite_table_option({"sqliteTable": "orders", "delimiter": ","})

    objects = list_database_objects(database, "sqlite", include_row_counts=True)
    assert objects == [
        {"schema": "main", "name": "orders", "kind": "table", "rowCount": 3},
        {"schema": "main", "name": "recent_orders", "kind": "view", "rowCount": None},
    ]
    without_counts = list_database_objects(database, "sqlite", include_row_counts=False)
    assert {item["name"]: item["rowCount"] for item in without_counts} == {
        "orders": None,
        "recent_orders": None,
    }

    duckdb_path = tmp_path / "warehouse.duckdb"
    with duckdb.connect(str(duckdb_path)) as connection:
        connection.execute("CREATE SCHEMA analytics")
        connection.execute("CREATE TABLE analytics.events(id INTEGER, label VARCHAR)")
        connection.execute("INSERT INTO analytics.events VALUES (1, 'a'), (2, 'b')")
        connection.execute("CREATE VIEW analytics.recent_events AS SELECT * FROM analytics.events")
    duckdb_objects = list_database_objects(duckdb_path, "duckdb", include_row_counts=True)
    assert duckdb_objects == [
        {"schema": "analytics", "name": "events", "kind": "table", "rowCount": 2},
        {"schema": "analytics", "name": "recent_events", "kind": "view", "rowCount": None},
    ]


def test_pandas_sqlite_table_sessions_are_read_only_and_source_guarded(tmp_path: Path) -> None:
    database = sqlite_database(tmp_path / "orders.sqlite")
    before = database.read_bytes()
    manager = SessionManager()
    try:
        source = file_source(database, sqliteTable="orders")
        opened = manager.open_session(source, backend="pandas", mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        assert opened["metadata"]["mode"] == "viewing"
        assert opened["metadata"]["capabilities"] == {
            "editable": False,
            "pairAnalysis": True,
            "dataHealth": True,
            "lazy": False,
            "cancel": False,
            "find": True,
            "exportCsv": False,
            "exportParquet": False,
            "exportJsonl": False,
            "exportExcel": False,
            "exportFeather": False,
            "notebookInsert": False,
            "supportedOperations": [],
        }
        assert [row["values"][1]["display"] for row in opened["page"]["rows"]] == ["alpha", "beta", ""]

        with pytest.raises(EngineError, match="read-only"):
            manager.preview_step(
                session_id,
                0,
                {"id": "step", "kind": "sortRows", "params": {"rules": []}},
                0,
                10,
            )
        with pytest.raises(EngineError, match="read-only"):
            manager.generate_runnable_script(session_id, 0)
        with pytest.raises(EngineError, match="read-only"):
            manager.export_data(session_id, 0, str(tmp_path / "out.csv"), {"format": "csv"})
        with pytest.raises(EngineError, match="cannot be cloned"):
            manager.open_session(
                source,
                backend="pandas",
                mode="viewing",
                clone_from={"sessionId": session_id, "revision": 0},
                requested_session_id="clone-target",
            )
        with pytest.raises(EngineError, match="internal tables"):
            manager.open_session(file_source(database, sqliteTable="sqlite_master"), backend="pandas")
        view = manager.open_session(file_source(database, sqliteTable="recent_orders"), backend="pandas")
        assert view["metadata"]["shape"] == {"rows": 2, "columns": 2}

        with pytest.raises(EngineError, match="Pandas or DuckDB backend"):
            manager.open_session(source, backend="polars")
        assert database.read_bytes() == before
        database.write_bytes(database.read_bytes() + b"")
        os.utime(database, ns=(1_000_000_000, 1_000_000_000))
        with pytest.raises(SourceChangedError):
            manager.get_page(session_id, 0, 0, 10, {"logic": "and", "filters": [], "sort": []})
    finally:
        manager.close_all()


def _duckdb_extension_installed(name: str) -> bool:
    with duckdb.connect() as connection:
        row = connection.execute(
            "SELECT installed FROM duckdb_extensions() WHERE extension_name = ?", [name]
        ).fetchone()
    return bool(row and row[0])


def test_duckdb_sqlite_table_reading_uses_explicit_extension_requirement(tmp_path: Path) -> None:
    database = sqlite_database(tmp_path / "orders.sqlite")
    manager = SessionManager()
    try:
        source = file_source(database, sqliteTable="orders")
        if not _duckdb_extension_installed("sqlite_scanner"):
            with pytest.raises(EngineError, match="sqlite_scanner") as missing_extension:
                manager.open_session(source, backend="duckdb", mode="viewing")
            assert "Open Wrangler does not download extensions" in str(missing_extension.value)
        else:
            opened = manager.open_session(source, backend="duckdb", mode="viewing")
            assert opened["metadata"]["mode"] == "viewing"
            assert [row["values"][0]["display"] for row in opened["page"]["rows"]] == ["1", "2", "3"]
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["pandas", "polars"])
def test_arrow_ipc_and_feather_sessions_and_runnable_script(backend: str, tmp_path: Path) -> None:
    for suffix in (".arrow", ".feather"):
        path = arrow_file(tmp_path / f"frames{suffix}")
        manager = SessionManager()
        try:
            opened = manager.open_session(file_source(path), backend=backend, page_size=10)
            session_id = opened["metadata"]["sessionId"]
            assert [row["values"][0]["display"] for row in opened["page"]["rows"]] == ["2", "1", "3"]
            assert opened["metadata"]["capabilities"]["editable"] is True
            assert validate_runnable_script_source(file_source(path)) == str(path)
            revision = 0
            step = {
                "id": "s1",
                "kind": "sortRows",
                "params": {
                    "rules": [
                        {
                            "column": {"$column": "id"},
                            "direction": "asc",
                            "nulls": "last",
                        }
                    ]
                },
            }
            schema = {
                column["name"]: {"id": column["id"], "name": column["name"]} for column in opened["metadata"]["schema"]
            }
            step["params"]["rules"][0]["column"] = schema["id"]
            preview = manager.preview_step(session_id, revision, step, 0, 10)
            applied = manager.apply_draft(session_id, int(preview["metadata"]["revision"]), 0, 10)
            script = manager.generate_runnable_script(session_id, int(applied["metadata"]["revision"]))["code"]
        finally:
            manager.close_all()
        script_path = tmp_path / f"arrow-{backend}-{suffix[1:]}.py"
        output_path = tmp_path / f"arrow-{backend}-{suffix[1:]}.csv"
        script_path.write_text(script, encoding="utf-8")
        completed = subprocess.run(
            [sys.executable, str(script_path), str(path), str(output_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert completed.returncode == 0, completed.stderr
        exported = pd.read_csv(output_path)
        assert exported["id"].tolist() == [1, 2, 3]
        assert exported["label"].isna().tolist() == [False, False, True]
        assert "pd.read_feather" in script or "pl.read_ipc" in script


def test_arrow_rejects_duckdb_and_sqlite_sources_reject_unselected_formats(tmp_path: Path) -> None:
    arrow = arrow_file(tmp_path / "frames.arrow")
    manager = SessionManager()
    try:
        with pytest.raises(EngineError, match="does not read Arrow IPC"):
            manager.open_session(file_source(arrow), backend="duckdb")
        for path in (tmp_path / "frames.arrow", tmp_path / "frames.feather"):
            assert str(path) == validate_runnable_script_source(file_source(path))
        for source in [
            file_source(tmp_path / "data.sqlite", sqliteTable="t"),
            remote_source("https://example.test/data.parquet"),
            {**file_source(tmp_path / "delta"), "importOptions": {"lakehouse": "delta"}},
        ]:
            with pytest.raises(EngineError):
                validate_runnable_script_source(source)
    finally:
        manager.close_all()


def test_lakehouse_sessions_resolve_only_local_markers_and_validate_source_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    table_dir = tmp_path / "delta-table"
    (table_dir / "_delta_log").mkdir(parents=True)
    (table_dir / "_delta_log" / "state.json").write_text("{}", encoding="utf-8")
    data = table_dir / "part-000.parquet"
    pl.DataFrame({"id": [3, 1, 2], "label": ["c", "a", "b"]}).write_parquet(data)

    calls: list[tuple[str, str]] = []

    def fake_scan_delta(path: str, **kwargs: Any) -> pl.LazyFrame:
        calls.append(("delta", path))
        return pl.LazyFrame({"id": [3, 1, 2], "label": ["c", "a", "b"]})

    monkeypatch.setattr(pl, "scan_delta", fake_scan_delta)
    manager = SessionManager()
    try:
        source = file_source(table_dir, lakehouse="delta")
        opened = manager.open_session(source, backend="polars", page_size=10, mode="viewing")
        assert calls == [("delta", str(table_dir.resolve()))]
        assert [row["values"][0]["display"] for row in opened["page"]["rows"]] == ["3", "1", "2"]
        assert opened["metadata"]["mode"] == "viewing"
        session_id = opened["metadata"]["sessionId"]
        revision = opened["metadata"]["revision"]
        data.write_bytes(data.read_bytes() + b"changed")
        with pytest.raises(SourceChangedError):
            manager.get_page(session_id, revision, 0, 10, {"logic": "and", "filters": [], "sort": []})
    finally:
        manager.close_all()
    with pytest.raises(EngineError, match="require the Polars or DuckDB backend"):
        SessionManager().open_session(file_source(table_dir, lakehouse="delta"), backend="pandas")


@pytest.mark.parametrize("fmt", ["parquet", "csv"])
def test_remote_polars_sessions_are_read_only_bounded_and_redacted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fmt: str
) -> None:
    url = f"https://private.example.test/vault/orders.{fmt}?signature=super-secret"
    calls: list[dict[str, Any]] = []

    def fake_scan(*args: Any, **kwargs: Any) -> pl.LazyFrame:
        calls.append({"args": args, "kwargs": kwargs})
        return pl.LazyFrame({"id": [2, 1], "label": ["b", "a"]})

    monkeypatch.setattr(pl, "scan_parquet", fake_scan)
    monkeypatch.setattr(pl, "scan_csv", fake_scan)
    manager = SessionManager()
    try:
        source = remote_source(url, fmt, remoteTimeoutMs=1500)
        opened = manager.open_session(source, backend="polars", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        assert opened["metadata"]["mode"] == "viewing"
        assert opened["metadata"]["capabilities"]["editable"] is False
        assert opened["metadata"]["capabilities"]["supportedOperations"] == []
        assert opened["metadata"]["capabilities"]["exportCsv"] is False
        assert [row["values"][0]["display"] for row in opened["page"]["rows"]] == ["2", "1"]
        assert len(calls) == 1
        kwargs = calls[0]["kwargs"]
        assert kwargs["glob"] is False
        assert kwargs["credential_provider"] == "auto"
        assert kwargs["storage_options"]["timeout"] == "2s"
        assert kwargs["storage_options"]["max_retries"] == 0
        if fmt == "csv":
            assert kwargs["separator"] == ","

        with pytest.raises(EngineError, match="read-only"):
            manager.preview_step(session_id, 0, {"id": "s1", "kind": "sortRows", "params": {"rules": []}}, 0, 10)
        with pytest.raises(EngineError, match="read-only"):
            manager.generate_runnable_script(session_id, 0)
        with pytest.raises(EngineError, match="read-only"):
            manager.export_data(session_id, 0, str(tmp_path / "out.csv"), {"format": "csv"})
        with pytest.raises(EngineError, match="cannot be cloned"):
            manager.open_session(
                source,
                backend="polars",
                mode="viewing",
                clone_from={"sessionId": session_id, "revision": 0},
                requested_session_id="remote-clone",
            )
        with pytest.raises(EngineError, match="require viewing mode"):
            manager.open_session(remote_source(url, fmt), backend="polars", mode="editing")
    finally:
        manager.close_all()

    failing_url = f"https://private.example.test/vault/orders.{fmt}?signature=super-secret"

    def failing_scan(*args: Any, **kwargs: Any) -> pl.LazyFrame:
        raise RuntimeError(f"driver failed fetching {failing_url} with query ?signature=super-secret")

    monkeypatch.setattr(pl, "scan_parquet", failing_scan)
    monkeypatch.setattr(pl, "scan_csv", failing_scan)
    manager = SessionManager()
    try:
        with pytest.raises(EngineError) as caught:
            manager.open_session(remote_source(failing_url, fmt), backend="polars")
        text = str(caught.value)
        assert "private.example.test" not in text
        assert "vault/orders" not in text
        assert "super-secret" not in text
        assert "signature=" not in text
        assert "[remote source]" in text
        assert manager.sessions == {}
    finally:
        manager.close_all()


def test_duckdb_remote_sources_require_httpfs_without_leaking_urls(monkeypatch: pytest.MonkeyPatch) -> None:
    url = "https://private.example.test/vault/orders.parquet?signature=super-secret"
    manager = SessionManager()
    try:
        if not _duckdb_extension_installed("httpfs"):
            with pytest.raises(EngineError, match="httpfs") as caught:
                manager.open_session(remote_source(url), backend="duckdb")
            text = str(caught.value)
            assert "private.example.test" not in text
            assert "vault/orders" not in text
            assert "super-secret" not in text
            assert "does not download extensions" in text
        else:
            pytest.skip("httpfs is installed; the missing-extension branch is covered in environments without it")
    finally:
        manager.close_all()


def test_remote_validation_rejects_bad_schemes_at_protocol_and_runtime_boundaries() -> None:
    for url in [
        "http://example.test/data.parquet",
        "s3://user:pass@bucket/data.parquet",
        "gs://bucket/data.csv?signature=ok",
    ]:
        if "user:pass" in url or url.startswith("http:"):
            with pytest.raises(ProtocolError):
                decode_request(open_request(remote_source(url), backend="polars"))
        else:
            decoded = decode_request(open_request(remote_source(url, "csv"), backend="polars"))
            assert "signature=ok" in decoded["source"]["path"]


def test_duckdb_database_join_is_read_only_and_uses_matching_columns(tmp_path: Path) -> None:
    database = tmp_path / "analytics.duckdb"
    with duckdb.connect(str(database)) as connection:
        connection.execute("CREATE TABLE orders(id INTEGER, amount INTEGER)")
        connection.execute("INSERT INTO orders VALUES (1, 10), (2, 20), (3, 30)")
        connection.execute("CREATE TABLE customers(id INTEGER, name VARCHAR)")
        connection.execute("INSERT INTO customers VALUES (1, 'Ada'), (3, 'Grace')")
    before = database.read_bytes()
    source = {
        "kind": "file",
        "label": "analytics.duckdb",
        "path": str(database),
        "uri": database.as_uri(),
        "importOptions": {
            "duckdbSchema": "main",
            "duckdbTable": "orders",
            "duckdbJoinSchema": "main",
            "duckdbJoinTable": "customers",
        },
    }
    decoded = decode_request(open_request(source, backend="duckdb"))
    assert decoded["source"]["importOptions"] == source["importOptions"]
    for invalid_options in [
        {"duckdbSchema": "main", "duckdbTable": "orders", "duckdbJoinTable": "customers"},
        {"duckdbSchema": "main", "duckdbTable": "orders", "duckdbJoinSchema": "main"},
        {
            "duckdbSchema": "main",
            "duckdbTable": "orders",
            "duckdbJoinSchema": "main",
            "duckdbJoinTable": "customers",
            "delimiter": ",",
        },
    ]:
        with pytest.raises(ProtocolError):
            decode_request(
                open_request(
                    {
                        "kind": "file",
                        "label": "analytics.duckdb",
                        "path": str(database),
                        "importOptions": invalid_options,
                    },
                    backend="duckdb",
                )
            )
    manager = SessionManager()
    try:
        opened = manager.open_session(source, backend="duckdb", mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        assert opened["metadata"]["mode"] == "viewing"
        assert "NATURAL JOIN" in source_display_name(opened["metadata"]["source"])
        assert [column["name"] for column in opened["metadata"]["schema"]] == ["id", "amount", "name"]
        assert [[cell["display"] for cell in row["values"]] for row in opened["page"]["rows"]] == [
            ["1", "10", "Ada"],
            ["3", "30", "Grace"],
        ]
        with pytest.raises(EngineError, match="viewing-only"):
            manager.preview_step(
                session_id,
                0,
                {"id": "step", "kind": "sortRows", "params": {"rules": []}},
                0,
                10,
            )
        with pytest.raises(EngineError, match="viewing-only"):
            manager.export_data(session_id, 0, str(tmp_path / "out.csv"), {"format": "csv"})
        assert database.read_bytes() == before
    finally:
        manager.close_all()


def source_display_name(source: dict[str, Any]) -> str:
    options = source["importOptions"]
    return (
        f"{options['duckdbSchema']}.{options['duckdbTable']} "
        f"NATURAL JOIN {options['duckdbJoinSchema']}.{options['duckdbJoinTable']}"
    )
