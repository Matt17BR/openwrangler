from __future__ import annotations

import subprocess
import sys
from pathlib import Path
from typing import Any

import duckdb
import polars as pl
import pytest

import __main__
from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
from openwrangler_runtime.engines.polars_engine import PolarsEngine
from openwrangler_runtime.operations import OperationError, validate_step
from openwrangler_runtime.session import SessionManager


def _source(path: Path) -> dict[str, str]:
    return {"kind": "file", "label": path.name, "path": str(path)}


def _write_source(tmp_path: Path) -> Path:
    path = tmp_path / "orders.csv"
    path.write_text("id,label,amount\n1,a,10.5\n2,b,20.0\n3,c,\n", encoding="utf-8")
    return path


def _raw_rows(page: dict[str, Any]) -> list[list[Any]]:
    return [[cell["raw"] for cell in row["values"]] for row in page["rows"]]


def _step(query: str, *, step_id: str = "sql-1") -> dict[str, Any]:
    return {"id": step_id, "kind": "sqlQuery", "params": {"query": query}}


def test_sql_query_validation_blocks_writes_and_multiple_statements() -> None:
    normalized = validate_step(_step(" SELECT id FROM df; "))
    assert normalized["params"]["query"] == "SELECT id FROM df"
    for query in [
        "PRAGMA show_tables",
        "COPY df TO 'result.csv'",
        "DELETE FROM df",
        "UPDATE df SET id = 2",
        "INSERT INTO df VALUES (4)",
        "CREATE TABLE other AS SELECT * FROM df",
        "DROP TABLE df",
        "ALTER TABLE df ADD COLUMN x INTEGER",
        "ATTACH 'other.duckdb' AS other",
        "DETACH other",
        "INSTALL httpfs",
        "LOAD httpfs",
        "SET threads = 1",
        "SHOW TABLES",
        "CALL pragma_version()",
        "BEGIN",
        "COMMIT",
        "EXPORT DATABASE 'out'",
        "IMPORT DATABASE 'out'",
        "TRUNCATE df",
        "MERGE INTO df USING other ON df.id = other.id WHEN MATCHED THEN DELETE",
        "VACUUM",
        "SUMMARIZE df",
        "DESCRIBE df",
    ]:
        with pytest.raises(OperationError, match="read-only") as error:
            validate_step(_step(query))
        assert query.split()[0].upper() in str(error.value)
    for query in ["SELECT 1; SELECT 2", "SELECT 1;;", "", "   "]:
        with pytest.raises(OperationError):
            validate_step(_step(query))
    with pytest.raises(OperationError, match="SELECT or WITH"):
        validate_step(_step("VALUES (1)"))
    with pytest.raises(OperationError, match="unterminated"):
        validate_step(_step("SELECT 'unterminated FROM df"))
    with pytest.raises(OperationError, match="unterminated"):
        validate_step(_step("SELECT /* unterminated FROM df"))
    with pytest.raises(OperationError, match="NUL"):
        validate_step(_step("SELECT 1\x00"))
    assert validate_step(_step("SELECT 1-- comment\n"))["params"]["query"] == "SELECT 1-- comment"
    allowed = "-- PRAGMA is only a comment\nSELECT 'COPY df TO x' AS note FROM df"
    assert validate_step(_step(allowed))["params"]["query"] == allowed
    oversized = "SELECT '" + ("x" * 65_530) + "' FROM df"
    with pytest.raises(OperationError, match="65,536"):
        validate_step(_step(oversized))


@pytest.mark.parametrize(
    ("engine", "frame"),
    [
        (DuckDBEngine(), duckdb.sql("SELECT 1 AS id")),
        (PolarsEngine(), pl.DataFrame({"id": [1]})),
    ],
    ids=["duckdb", "polars"],
)
def test_sql_query_engines_reject_write_statements_without_public_validation(engine: Any, frame: Any) -> None:
    for query in ["PRAGMA show_tables", "COPY (SELECT * FROM df) TO 'never.csv'"]:
        with pytest.raises(EngineError, match="read-only"):
            engine.apply_transform(frame, _step(query))
    engine.close()


@pytest.mark.parametrize("backend", ["duckdb", "polars"])
def test_sql_query_preview_apply_pagination_and_generated_code(tmp_path: Path, backend: str) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        query = "SELECT id, label, amount * 2 AS doubled FROM df WHERE amount IS NOT NULL ORDER BY id;"
        preview = manager.preview_step(session_id, 0, _step(query), 0, 1)
        assert preview["kind"] == "stepPreview"
        assert preview["metadata"]["draftStep"]["params"]["query"] == query.removesuffix(";")
        assert [(column["name"], column["type"]) for column in preview["metadata"]["schema"]] == [
            ("id", "integer"),
            ("label", "string"),
            ("doubled", "float"),
        ]
        assert preview["page"]["totalRows"] == 2
        assert _raw_rows(preview["page"]) == [[1, "a", 21.0]]
        assert preview["diff"]["addedRows"] == 2
        assert preview["diff"]["removedRows"] == 3
        assert preview["diff"]["addedColumns"] == ["doubled"]
        assert preview["diff"]["removedColumns"] == ["amount"]
        assert preview["diff"]["truncated"] is True
        code = preview["code"]
        assert "result = df" not in code
        if backend == "duckdb":
            assert "def clean_data(df, *, connection):" in code
            assert "def run_sql_query(" in code
            assert "WITH df AS (\\n{source}\\n) SELECT * FROM (\\n{query}\\n) AS query_result" in code
        else:
            assert "def clean_data(df):" in code
            assert "df = df.sql(" in code
            assert "table_name='df'" in code

        applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
        assert applied["metadata"]["steps"] == [preview["metadata"]["draftStep"]]
        assert [column["name"] for column in applied["metadata"]["schema"]] == ["id", "label", "doubled"]
        assert _raw_rows(applied["page"]) == [[1, "a", 21.0], [2, "b", 40.0]]
        second_page = manager.get_page(
            session_id,
            applied["revision"],
            1,
            1,
            {"filters": [], "sort": []},
        )
        assert _raw_rows(second_page["page"]) == [[2, "b", 40.0]]
        inspection = manager.inspect_step(session_id, applied["revision"], "sql-1", 0, 10)
        assert inspection["kind"] == "stepInspection"
        assert _raw_rows(inspection["inputPage"]) == [[1, "a", 10.5], [2, "b", 20.0], [3, "c", None]]
        assert _raw_rows(inspection["outputPage"]) == [[1, "a", 21.0], [2, "b", 40.0]]
        assert "SELECT id, label, amount * 2 AS doubled FROM df" in inspection["code"]

        scope: dict[str, Any] = {}
        exec(code, scope)
        clean_data = scope["clean_data"]
        if backend == "duckdb":
            connection = duckdb.connect()
            try:
                relation = connection.read_csv(str(path))
                generated = clean_data(relation, connection=connection)
                assert [list(row) for row in generated.fetchall()] == [[1, "a", 21.0], [2, "b", 40.0]]
            finally:
                connection.close()
        else:
            generated = clean_data(pl.read_csv(path))
            assert generated.to_dicts() == [
                {"id": 1, "label": "a", "doubled": 21.0},
                {"id": 2, "label": "b", "doubled": 40.0},
            ]
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["duckdb", "polars"])
def test_sql_query_hides_private_row_ids_and_allows_keywords_in_literals(tmp_path: Path, backend: str) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        every_row = manager.preview_step(session_id, 0, _step("SELECT * FROM df ORDER BY id"), 0, 10)
        assert [column["name"] for column in every_row["metadata"]["schema"]] == ["id", "label", "amount"]
        assert not any("__open_wrangler" in column["name"] for column in every_row["metadata"]["schema"])
        assert every_row["page"]["totalRows"] == 3
        assert _raw_rows(every_row["page"]) == [[1, "a", 10.5], [2, "b", 20.0], [3, "c", None]]
        assert "__open_wrangler_internal_row_id_" not in every_row["code"]
        manager.discard_draft(session_id, every_row["revision"], 0, 10)
    finally:
        manager.close_all()

    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        query = "-- PRAGMA show_tables\nSELECT id, 'DROP TABLE df' AS note FROM df WHERE id = 1"
        preview = manager.preview_step(session_id, 0, _step(query), 0, 10)
        assert _raw_rows(preview["page"]) == [[1, "DROP TABLE df"]]
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["duckdb", "polars"])
def test_sql_query_reads_workspace_csv_files(tmp_path: Path, backend: str) -> None:
    path = _write_source(tmp_path)
    extra = tmp_path / "extra.csv"
    extra.write_text("id,extra\n1,one\n2,two\n", encoding="utf-8")
    query = (
        f"SELECT df.id, df.label, extra.extra FROM df JOIN read_csv('{extra}') AS extra "
        "ON df.id = extra.id ORDER BY df.id"
    )
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        preview = manager.preview_step(session_id, 0, _step(query), 0, 10)
        assert [column["name"] for column in preview["metadata"]["schema"]] == ["id", "label", "extra"]
        assert _raw_rows(preview["page"]) == [[1, "a", "one"], [2, "b", "two"]]
        assert "read_csv" in preview["code"]
        scope: dict[str, Any] = {}
        exec(preview["code"], scope)
        if backend == "duckdb":
            connection = duckdb.connect()
            try:
                generated = scope["clean_data"](connection.read_csv(str(path)), connection=connection)
                assert generated.fetchall() == [(1, "a", "one"), (2, "b", "two")]
            finally:
                connection.close()
        else:
            generated = scope["clean_data"](pl.read_csv(path))
            assert generated.to_dicts() == [
                {"id": 1, "label": "a", "extra": "one"},
                {"id": 2, "label": "b", "extra": "two"},
            ]
    finally:
        manager.close_all()


def test_duckdb_sql_query_allows_read_parquet_table_function(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    extra = tmp_path / "extra.parquet"
    pl.DataFrame({"id": [1, 2], "extra": ["one", "two"]}).write_parquet(extra)
    query = (
        f"SELECT df.id, extra.extra FROM df JOIN read_parquet('{extra}') AS extra ON df.id = extra.id ORDER BY df.id"
    )
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend="duckdb", mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        preview = manager.preview_step(session_id, 0, _step(query), 0, 10)
        assert [column["name"] for column in preview["metadata"]["schema"]] == ["id", "extra"]
        assert _raw_rows(preview["page"]) == [[1, "one"], [2, "two"]]
    finally:
        manager.close_all()


def test_duckdb_sql_query_supports_recursive_ctes(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend="duckdb", mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        query = (
            "/* leading comment */ WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3) "
            "SELECT n, (SELECT count(*) FROM df) AS source_rows FROM r ORDER BY n"
        )
        preview = manager.preview_step(session_id, 0, _step(query), 0, 10)
        assert [column["name"] for column in preview["metadata"]["schema"]] == ["n", "source_rows"]
        assert _raw_rows(preview["page"]) == [[1, 3], [2, 3], [3, 3]]
        applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
        assert _raw_rows(applied["page"]) == [[1, 3], [2, 3], [3, 3]]
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["duckdb", "polars"])
def test_sql_query_reports_engine_diagnostics(tmp_path: Path, backend: str) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        with pytest.raises(EngineError, match="SQL query failed") as missing:
            manager.preview_step(session_id, 0, _step("SELECT missing_column FROM df"), 0, 10)
        assert "missing_column" in str(missing.value)
        with pytest.raises(EngineError, match="SQL query failed"):
            manager.preview_step(session_id, 0, _step("SELECT * FROM"), 0, 10)
        target = tmp_path / "must-not-exist.csv"
        for query, keyword in [
            ("PRAGMA show_tables", "PRAGMA"),
            (f"COPY (SELECT * FROM df) TO '{target}'", "COPY"),
            ("DELETE FROM df", "DELETE"),
        ]:
            with pytest.raises(EngineError, match=f"{keyword} statements are blocked"):
                manager.preview_step(session_id, 0, _step(query), 0, 10)
        assert not target.exists()
    finally:
        manager.close_all()


@pytest.mark.parametrize("backend", ["duckdb", "polars"])
def test_sql_query_generated_code_strips_private_row_ids(tmp_path: Path, backend: str) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        preview = manager.preview_step(
            opened["metadata"]["sessionId"],
            0,
            _step("SELECT * FROM df ORDER BY id"),
            0,
            10,
        )
        code = preview["code"]
    finally:
        manager.close_all()

    assert "__open_wrangler_internal_row_id_" not in code
    scope: dict[str, Any] = {}
    exec(code, scope)
    if backend == "duckdb":
        connection = duckdb.connect()
        try:
            literal_path = str(path).replace("'", "''")
            source = connection.sql(f"SELECT * FROM read_csv('{literal_path}')")
            result = scope["clean_data"](source, connection=connection)
            assert result.columns == ["id", "label", "amount"]
            assert result.fetchall() == [(1, "a", 10.5), (2, "b", 20.0), (3, "c", None)]
        finally:
            connection.close()
    else:
        source = pl.read_csv(path)
        result = scope["clean_data"](source)
        assert result.columns == ["id", "label", "amount"]
        assert result.to_dicts() == [
            {"id": 1, "label": "a", "amount": 10.5},
            {"id": 2, "label": "b", "amount": 20.0},
            {"id": 3, "label": "c", "amount": None},
        ]
        lazy = source.lazy()
        lazy_result = scope["clean_data"](lazy)
        assert lazy_result.collect().to_dicts() == result.to_dicts()


@pytest.mark.parametrize("backend", ["duckdb", "polars"])
def test_sql_query_generated_code_handles_comments_and_ctes(tmp_path: Path, backend: str) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        query = (
            "-- leading PRAGMA note\n"
            "WITH labeled AS (SELECT id, label FROM df)\n"
            "SELECT * FROM labeled ORDER BY id -- trailing comment"
        )
        preview = manager.preview_step(opened["metadata"]["sessionId"], 0, _step(query), 0, 10)
        assert _raw_rows(preview["page"]) == [[1, "a"], [2, "b"], [3, "c"]]
        code = preview["code"]
    finally:
        manager.close_all()

    scope: dict[str, Any] = {}
    exec(code, scope)
    if backend == "duckdb":
        connection = duckdb.connect()
        try:
            generated = scope["clean_data"](connection.read_csv(str(path)), connection=connection)
            assert [list(row) for row in generated.fetchall()] == [[1, "a"], [2, "b"], [3, "c"]]
        finally:
            connection.close()
    else:
        generated = scope["clean_data"](pl.read_csv(path))
        assert generated.select("id", "label").to_dicts() == [
            {"id": 1, "label": "a"},
            {"id": 2, "label": "b"},
            {"id": 3, "label": "c"},
        ]


@pytest.mark.parametrize("backend", ["duckdb", "polars"])
def test_sql_query_runnable_script_runs_the_native_query(tmp_path: Path, backend: str) -> None:
    path = _write_source(tmp_path)
    before = path.read_bytes()
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
        session_id = opened["metadata"]["sessionId"]
        preview = manager.preview_step(
            session_id,
            0,
            _step("SELECT id, label FROM df WHERE amount IS NOT NULL ORDER BY id"),
            0,
            10,
        )
        applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
        script_text = manager.generate_runnable_script(session_id, applied["revision"])["code"]
    finally:
        manager.close_all()

    if backend == "duckdb":
        assert "def run_sql_query(" in script_text
    else:
        assert "df = df.sql(" in script_text
    assert "SELECT id, label FROM df WHERE amount IS NOT NULL ORDER BY id" in script_text
    if backend == "duckdb":
        assert "result = clean_data(frame, connection=connection)" in script_text
    else:
        assert "result = clean_data(read_input(input_path))" in script_text
    script = tmp_path / "sql_query_runnable.py"
    script.write_text(script_text, encoding="utf-8")
    output = tmp_path / "sql_query_output.csv"
    completed = subprocess.run(
        [sys.executable, str(script), str(path), str(output)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    assert pl.read_csv(output).to_dicts() == [{"id": 1, "label": "a"}, {"id": 2, "label": "b"}]
    assert path.read_bytes() == before


def test_sql_query_rejects_private_row_id_columns_in_output(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        opened = manager.open_session(_source(path), backend="duckdb", mode="editing", page_size=10)
        with pytest.raises(EngineError, match="private row-identity prefix"):
            manager.preview_step(
                opened["metadata"]["sessionId"],
                0,
                _step('SELECT 1 AS "__open_wrangler_internal_row_id_spoof"'),
                0,
                10,
            )
    finally:
        manager.close_all()


def test_sql_query_runs_on_live_notebook_variables(monkeypatch: pytest.MonkeyPatch) -> None:
    connection = duckdb.connect()
    relation = connection.sql("SELECT 1 AS id, 'a' AS label UNION ALL SELECT 2, 'b'")
    lazy = pl.DataFrame({"id": [1, 2], "label": ["a", "b"]}).lazy()
    monkeypatch.setattr(__main__, "_ow_sql_relation", relation, raising=False)
    monkeypatch.setattr(__main__, "_ow_sql_connection", connection, raising=False)
    monkeypatch.setattr(__main__, "_ow_sql_polars", lazy, raising=False)
    manager = SessionManager()
    try:
        duckdb_opened = manager.open_session(
            {
                "kind": "notebookVariable",
                "label": "relation",
                "variableName": "_ow_sql_relation",
                "duckdbConnection": {"kind": "variable", "name": "_ow_sql_connection"},
            },
            backend="duckdb",
            mode="editing",
            page_size=10,
        )
        assert "sqlQuery" in duckdb_opened["metadata"]["capabilities"]["supportedOperations"]
        duckdb_preview = manager.preview_step(
            duckdb_opened["metadata"]["sessionId"],
            0,
            _step("SELECT id, upper(label) AS label FROM df WHERE id > 1 ORDER BY id"),
            0,
            10,
        )
        assert _raw_rows(duckdb_preview["page"]) == [[2, "B"]]
        duckdb_applied = manager.apply_draft(
            duckdb_opened["metadata"]["sessionId"],
            duckdb_preview["revision"],
            0,
            10,
        )
        assert _raw_rows(duckdb_applied["page"]) == [[2, "B"]]

        polars_opened = manager.open_session(
            {"kind": "notebookVariable", "label": "lazy", "variableName": "_ow_sql_polars"},
            backend="polars",
            mode="editing",
            page_size=10,
        )
        assert "sqlQuery" in polars_opened["metadata"]["capabilities"]["supportedOperations"]
        polars_preview = manager.preview_step(
            polars_opened["metadata"]["sessionId"],
            0,
            _step("SELECT id, upper(label) AS label FROM df WHERE id > 1 ORDER BY id"),
            0,
            10,
        )
        assert _raw_rows(polars_preview["page"]) == [[2, "B"]]
        polars_applied = manager.apply_draft(
            polars_opened["metadata"]["sessionId"],
            polars_preview["revision"],
            0,
            10,
        )
        assert _raw_rows(polars_applied["page"]) == [[2, "B"]]
    finally:
        manager.close_all()
        connection.close()


def test_sql_query_capability_is_available_only_for_duckdb_and_polars(tmp_path: Path) -> None:
    path = _write_source(tmp_path)
    manager = SessionManager()
    try:
        sessions = {
            backend: manager.open_session(_source(path), backend=backend, mode="editing", page_size=10)
            for backend in ("pandas", "polars", "duckdb")
        }
        assert "sqlQuery" not in sessions["pandas"]["metadata"]["capabilities"]["supportedOperations"]
        assert "sqlQuery" in sessions["polars"]["metadata"]["capabilities"]["supportedOperations"]
        assert "sqlQuery" in sessions["duckdb"]["metadata"]["capabilities"]["supportedOperations"]
        with pytest.raises(EngineError, match="Pandas cannot compile transformation: sqlQuery"):
            manager.preview_step(
                sessions["pandas"]["metadata"]["sessionId"],
                0,
                _step("SELECT * FROM df"),
                0,
                10,
            )
    finally:
        manager.close_all()
