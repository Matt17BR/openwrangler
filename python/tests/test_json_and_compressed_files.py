from __future__ import annotations

import gzip
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import duckdb
import pytest

from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
from openwrangler_runtime.engines.pandas_engine import PandasEngine
from openwrangler_runtime.engines.polars_engine import PolarsEngine
from openwrangler_runtime.local_sources import normalized_file_extension
from openwrangler_runtime.session import SessionManager


def _write_zstd_fixtures(tmp_path: Path) -> tuple[Path, Path]:
    csv_zst = tmp_path / "orders.csv.zst"
    jsonl_zst = tmp_path / "orders.jsonl.zst"
    con = duckdb.connect()
    try:
        con.execute(
            "COPY (SELECT 1 AS id, 'North' AS region UNION ALL SELECT 2, 'South') "
            f"TO '{csv_zst.as_posix()}' (FORMAT CSV, HEADER true, COMPRESSION ZSTD)"
        )
        con.execute(
            "COPY (SELECT 1 AS id, 'North' AS region UNION ALL SELECT 2, 'South') "
            f"TO '{jsonl_zst.as_posix()}' (FORMAT JSON, COMPRESSION ZSTD)"
        )
    finally:
        con.close()
    return csv_zst, jsonl_zst


def test_normalized_file_extension_handles_compound_compressed_and_plain_json() -> None:
    assert normalized_file_extension("sales.csv.gz") == (".csv", ".gz")
    assert normalized_file_extension("SALES.TSV.ZST") == (".tsv", ".zst")
    assert normalized_file_extension("events.jsonl.gz") == (".jsonl", ".gz")
    assert normalized_file_extension("events.ndjson.zst") == (".ndjson", ".zst")
    assert normalized_file_extension("records.json") == (".json", None)
    assert normalized_file_extension("archive.gz") == (".gz", None)


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_plain_json_array_and_compressed_gzip_files_open_and_export_runnable_scripts(
    tmp_path: Path, backend: str
) -> None:
    json_path = tmp_path / "records.json"
    json_path.write_text(json.dumps([{"id": 1, "region": "North"}, {"id": 2, "region": "South"}]), encoding="utf-8")

    csv_gz = tmp_path / "records.csv.gz"
    with gzip.open(csv_gz, "wt", encoding="utf-8") as handle:
        handle.write("id,region\n1,North\n2,South\n")

    tsv_gz = tmp_path / "records.tsv.gz"
    with gzip.open(tsv_gz, "wt", encoding="utf-8") as handle:
        handle.write("id\tregion\n1\tNorth\n2\tSouth\n")

    jsonl_gz = tmp_path / "records.jsonl.gz"
    with gzip.open(jsonl_gz, "wt", encoding="utf-8") as handle:
        handle.write('{"id": 1, "region": "North"}\n{"id": 2, "region": "South"}\n')

    manager = SessionManager()
    try:
        for index, (file_path, import_options) in enumerate(
            [
                (json_path, None),
                (csv_gz, {"delimiter": ",", "encoding": "utf-8", "quoteChar": '"', "hasHeader": True}),
                (tsv_gz, {"delimiter": "\t", "encoding": "utf-8", "quoteChar": '"', "hasHeader": True}),
                (jsonl_gz, None),
            ]
        ):
            source: dict[str, Any] = {"kind": "file", "label": file_path.name, "path": str(file_path)}
            if import_options is not None:
                source["importOptions"] = import_options
            opened = manager.open_session(
                source,
                backend=backend,
                mode="editing",
                page_size=20,
                column_offset=0,
                column_limit=20,
            )
            assert opened["kind"] == "sessionOpened"
            session_id = str(opened["metadata"]["sessionId"])
            revision = int(opened["metadata"]["revision"])
            assert opened["metadata"]["backend"] == backend
            assert opened["page"]["totalRows"] == 2
            assert [col["name"] for col in opened["metadata"]["schema"]] == ["id", "region"]

            region_col = opened["metadata"]["schema"][1]
            previewed = manager.preview_step(
                session_id,
                revision,
                {
                    "id": "upper-region",
                    "kind": "upperText",
                    "params": {"column": {"id": region_col["id"], "name": "region"}, "newColumn": "region_upper"},
                },
                0,
                20,
                column_offset=0,
                column_limit=20,
            )
            assert previewed["kind"] == "stepPreview"
            applied = manager.apply_draft(session_id, int(previewed["metadata"]["revision"]), 0, 20, 0, 20)
            assert applied["kind"] == "planUpdated"

            generated = manager.generate_runnable_script(session_id, int(applied["metadata"]["revision"]))
            assert generated["kind"] == "runnableScript"
            script_path = tmp_path / f"run_{backend}_{index}.py"
            output_path = tmp_path / f"out_{backend}_{index}.csv"
            script_path.write_text(generated["code"], encoding="utf-8")
            completed = subprocess.run(
                [sys.executable, str(script_path), str(file_path), str(output_path)],
                capture_output=True,
                text=True,
                check=False,
            )
            assert completed.returncode == 0, completed.stderr
            assert "NORTH" in output_path.read_text(encoding="utf-8")
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_plain_json_empty_array_and_non_array_rejection(tmp_path: Path, backend: str) -> None:
    empty_json = tmp_path / "empty.json"
    empty_json.write_text("[]", encoding="utf-8")
    obj_json = tmp_path / "package.json"
    obj_json.write_text('{"name": "openwrangler"}', encoding="utf-8")
    scalars_json = tmp_path / "scalars.json"
    scalars_json.write_text("[1, 2, 3]", encoding="utf-8")

    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "file", "label": "empty.json", "path": str(empty_json)},
            backend=backend,
            mode="editing",
            page_size=20,
            column_offset=0,
            column_limit=20,
        )
        assert opened["kind"] == "sessionOpened"
        assert opened["page"]["totalRows"] == 0
        assert opened["metadata"]["schema"] == []
    finally:
        manager.close_all()

    engine = {"pandas": PandasEngine, "polars": PolarsEngine, "duckdb": DuckDBEngine}[backend]()
    for bad_path in (obj_json, scalars_json):
        with pytest.raises(EngineError, match="JSON array of objects"):
            engine.read_file(str(bad_path))


@pytest.mark.parametrize("backend", ["polars", "duckdb"])
def test_zstd_compressed_csv_and_jsonl_open_natively(tmp_path: Path, backend: str) -> None:
    csv_zst, jsonl_zst = _write_zstd_fixtures(tmp_path)
    manager = SessionManager()
    try:
        for file_path, import_options in (
            (csv_zst, {"delimiter": ",", "encoding": "utf-8", "quoteChar": '"', "hasHeader": True}),
            (jsonl_zst, None),
        ):
            source: dict[str, Any] = {"kind": "file", "label": file_path.name, "path": str(file_path)}
            if import_options is not None:
                source["importOptions"] = import_options
            opened = manager.open_session(
                source,
                backend=backend,
                mode="editing",
                page_size=20,
                column_offset=0,
                column_limit=20,
            )
            assert opened["kind"] == "sessionOpened"
            assert opened["page"]["totalRows"] == 2
            assert [col["name"] for col in opened["metadata"]["schema"]] == ["id", "region"]
    finally:
        manager.close_all()
