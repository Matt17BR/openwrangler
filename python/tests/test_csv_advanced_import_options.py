"""Tests for advanced delimited import options across Pandas, Polars, and DuckDB."""

from __future__ import annotations

from pathlib import Path

import pytest

from openwrangler_runtime.protocol import ProtocolError, decode_request
from openwrangler_runtime.session import SessionManager


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_csv_advanced_import_options_across_python_engines(tmp_path: Path, backend: str) -> None:
    csv_path = tmp_path / "eu_report.csv"
    csv_path.write_text(
        "Generated report metadata\n"
        "item;price;note\n"
        "alpha;12,50;NA\n"
        "# ignored comment row\n"
        "beta;3,25;ok\n"
        "gamma;7,75;-\n",
        encoding="utf-8",
    )
    manager = SessionManager()
    opened = manager.open_session(
        {
            "kind": "file",
            "path": str(csv_path),
            "label": "eu_report.csv",
            "importOptions": {
                "delimiter": ";",
                "encoding": "utf-8",
                "quoteChar": '"',
                "hasHeader": True,
                "skipRows": 1,
                "decimalSeparator": ",",
                "naValues": ["NA", "-"],
                "commentPrefix": "#",
                "rowLimit": 2,
            },
        },
        backend=backend,
        mode="viewing",
        page_size=10,
    )
    metadata = opened["metadata"]
    assert [col["name"] for col in metadata["schema"]] == ["item", "price", "note"]
    assert metadata["shape"]["rows"] == 2
    rows = [[cell["raw"] for cell in row["values"]] for row in opened["page"]["rows"]]
    assert rows == [["alpha", 12.5, None], ["beta", 3.25, "ok"]]
    manager.close_session(metadata["sessionId"], metadata["revision"])


def test_csv_advanced_import_options_protocol_validation(tmp_path: Path) -> None:
    csv_path = tmp_path / "sample.csv.gz"
    base_open = {
        "kind": "openSession",
        "pageSize": 50,
        "columnOffset": 0,
        "columnLimit": 20,
    }
    decoded = decode_request(
        {
            **base_open,
            "source": {
                "kind": "file",
                "path": str(csv_path),
                "label": "sample.csv.gz",
                "importOptions": {
                    "delimiter": ";",
                    "skipRows": 2,
                    "decimalSeparator": ",",
                    "naValues": ["N/A", "-"],
                    "commentPrefix": "#",
                    "rowLimit": 100,
                },
            },
        }
    )
    opts = decoded["source"]["importOptions"]
    assert opts["skipRows"] == 2
    assert opts["decimalSeparator"] == ","
    assert opts["naValues"] == ["N/A", "-"]
    assert opts["commentPrefix"] == "#"
    assert opts["rowLimit"] == 100

    with pytest.raises(ProtocolError, match="decimalSeparator"):
        decode_request(
            {
                **base_open,
                "source": {
                    "kind": "file",
                    "path": str(csv_path),
                    "label": "sample.csv.gz",
                    "importOptions": {"decimalSeparator": ":"},
                },
            }
        )

    with pytest.raises(ProtocolError, match="rowLimit"):
        decode_request(
            {
                **base_open,
                "source": {
                    "kind": "file",
                    "path": str(csv_path),
                    "label": "sample.csv.gz",
                    "importOptions": {"rowLimit": 0},
                },
            }
        )


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_csv_advanced_import_options_in_runnable_script(tmp_path: Path, backend: str) -> None:
    csv_path = tmp_path / "eu_report.csv"
    csv_path.write_text(
        "Generated report metadata\n"
        "item;price;note\n"
        "alpha;12,50;NA\n"
        "# ignored comment row\n"
        "beta;3,25;ok\n"
        "gamma;7,75;-\n",
        encoding="utf-8",
    )
    manager = SessionManager()
    opened = manager.open_session(
        {
            "kind": "file",
            "path": str(csv_path),
            "label": "eu_report.csv",
            "importOptions": {
                "delimiter": ";",
                "encoding": "utf-8",
                "quoteChar": '"',
                "hasHeader": True,
                "skipRows": 1,
                "decimalSeparator": ",",
                "naValues": ["NA", "-"],
                "commentPrefix": "#",
                "rowLimit": 2,
            },
        },
        backend=backend,
        mode="editing",
        page_size=10,
    )
    metadata = opened["metadata"]
    try:
        previewed = manager.preview_step(
            metadata["sessionId"],
            metadata["revision"],
            {
                "id": "step-1",
                "kind": "dropColumns",
                "params": {"columns": [{"id": metadata["schema"][2]["id"], "name": "note"}]},
            },
            offset=0,
            limit=10,
        )
        applied = manager.apply_draft(
            metadata["sessionId"],
            previewed["metadata"]["revision"],
            offset=0,
            limit=10,
        )
        generated = manager.generate_runnable_script(metadata["sessionId"], applied["metadata"]["revision"])
        script = generated["code"]
        if backend == "pandas":
            assert 'decimal=","' in script or "decimal=','" in script
            assert "skiprows=1" in script
            assert "nrows=2" in script
            assert "na_values=['NA', '-']" in script
        elif backend == "polars":
            assert "decimal_comma=True" in script
            assert "skip_rows=1" in script
            assert "n_rows=2" in script
            assert "null_values=['NA', '-']" in script
        else:
            assert "decimal=','" in script or 'decimal=","' in script
            assert "skiprows=1" in script
            assert ".limit(2)" in script
            assert "na_values=['NA', '-']" in script
    finally:
        manager.close_session(metadata["sessionId"], metadata["revision"])


def test_duckdb_sqlite_validator_wraps_sqlite3_error_and_remote_url_not_glob_escaped(tmp_path: Path) -> None:
    from openwrangler_runtime.engines._duckdb_engine_helpers import _validate_sqlite_table
    from openwrangler_runtime.engines.base import EngineError
    from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
    from openwrangler_runtime.engines.polars_engine import _iceberg_metadata_target

    corrupt_db = tmp_path / "corrupt.sqlite"
    corrupt_db.write_bytes(b"not a valid sqlite database")
    with pytest.raises(EngineError, match="could not read the SQLite database"):
        _validate_sqlite_table(str(corrupt_db), "items")

    # Verify Iceberg metadata target resolves version-hint.text -> v2.metadata.json
    iceberg_dir = tmp_path / "iceberg_tbl"
    meta_dir = iceberg_dir / "metadata"
    meta_dir.mkdir(parents=True)
    (meta_dir / "v1.metadata.json").write_text("{}", encoding="utf-8")
    (meta_dir / "v2.metadata.json").write_text("{}", encoding="utf-8")
    (meta_dir / "version-hint.text").write_text("2\n", encoding="utf-8")
    assert _iceberg_metadata_target(iceberg_dir).endswith("v2.metadata.json")

    # Verify DuckDB _read_remote SQL preserves query strings without glob escaping '?'
    engine = DuckDBEngine()
    captured_sql: list[str] = []

    class FakeConn:
        def __enter__(self) -> FakeConn:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def sql(self, query: str) -> object:
            captured_sql.append(query)
            raise RuntimeError("stop after capture")

    engine._require_extension = lambda ext, label: None  # type: ignore[method-assign]
    engine._tracked_connection = lambda: FakeConn()  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="stop after capture"):
        engine._read_remote(
            "https://example.com/sales.parquet?token=abc&sig=123",
            {"remoteFormat": "parquet", "remoteTimeoutMs": 5000},
        )
    assert captured_sql == ["SELECT * FROM read_parquet('https://example.com/sales.parquet?token=abc&sig=123')"]
