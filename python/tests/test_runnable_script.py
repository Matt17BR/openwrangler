"""Contract tests for standalone runnable scripts exported from live sessions."""

from __future__ import annotations

import ast
import json
import math
import os
import shutil
import subprocess
import sys
from decimal import Decimal
from pathlib import Path
from typing import Any

import pandas as pd
import polars as pl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from generated_code_test_support import _column_references, _engine_values, load_generated_code_plans, source_frame

from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.export_target import _regular_file_identity
from openwrangler_runtime.runnable_script import validate_runnable_script_source
from openwrangler_runtime.session import SessionManager

PLANS = load_generated_code_plans()
ENGINES = ("pandas", "polars", "duckdb")
SCALAR_FIXTURE_COLUMNS = [
    str(column["name"]) for column in PLANS["source"]["columns"] if column["type"] not in {"list", "struct"}
]
FIXTURE_PLAN_NAMES = [
    *(("multiStep", plan["name"]) for plan in PLANS["multiStep"]),
    *(("oneStep", kind) for kind in ("lookupColumns", "byExample", "customCode")),
]
DEFAULT_CSV_OPTIONS = {"format": "csv", "delimiter": ",", "quoteChar": '"', "encoding": "utf-8", "header": True}
PAGE_SIZE = 100
COLUMN_LIMIT = 256


@pytest.fixture(scope="module")
def fixture_parquet_source(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("runnable-fixture-root") / "input folder with spaces"
    root.mkdir()
    path = root / "plans input.parquet"
    frame = source_frame("polars", SCALAR_FIXTURE_COLUMNS)
    frame.write_parquet(path)
    return path


def _open_file_session(
    manager: SessionManager,
    path: Path,
    backend: str,
    *,
    import_options: dict[str, Any] | None = None,
    mode: str = "editing",
) -> dict[str, Any]:
    source: dict[str, Any] = {
        "kind": "file",
        "label": path.name,
        "path": str(path),
        "uri": path.as_uri(),
    }
    if import_options is not None:
        source["importOptions"] = import_options
    return manager.open_session(
        source,
        backend=backend,
        mode=mode,
        page_size=PAGE_SIZE,
        column_offset=0,
        column_limit=COLUMN_LIMIT,
    )


def _apply_steps(
    manager: SessionManager,
    session_id: str,
    revision: int,
    schema: list[dict[str, Any]],
    templates: list[dict[str, Any]],
    backend: str,
) -> int:
    for index, template in enumerate(templates):
        resolved = _engine_values(template, backend)
        by_name = {str(column["name"]): {"id": str(column["id"]), "name": str(column["name"])} for column in schema}
        params = _column_references(resolved["params"], by_name)
        step = {"id": f"s{index + 1}", "kind": resolved["kind"], "params": params}
        preview = manager.preview_step(
            session_id,
            revision,
            step,
            0,
            PAGE_SIZE,
            column_offset=0,
            column_limit=COLUMN_LIMIT,
        )
        revision = int(preview["metadata"]["revision"])
        applied = manager.apply_draft(session_id, revision, 0, PAGE_SIZE, 0, COLUMN_LIMIT)
        revision = int(applied["metadata"]["revision"])
        schema = list(applied["metadata"]["schema"])
    return revision


def _export_options(
    manager: SessionManager,
    session_id: str,
    backend: str,
    extension: str,
    csv_options: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if extension in {"parquet", "jsonl", "xlsx", "feather", "ipc"}:
        options: dict[str, Any] = {"format": "feather" if extension == "ipc" else extension}
    else:
        options = dict(csv_options or DEFAULT_CSV_OPTIONS)
    if backend == "pandas":
        session = manager._session(session_id)
        row_axis = session.engine.row_axis(session.committed)
        options["rowAxisPolicy"] = "preserve" if row_axis["kind"] != "positional" else "omit"
    return options


def _live_export(
    manager: SessionManager,
    session_id: str,
    revision: int,
    backend: str,
    destination: Path,
    extension: str,
    csv_options: dict[str, Any] | None = None,
) -> None:
    destination.touch()
    device, inode = _regular_file_identity(destination)
    options = _export_options(manager, session_id, backend, extension, csv_options)
    manager.export_data(session_id, revision, str(destination), options, {"device": str(device), "inode": str(inode)})


def _run_script(script: Path, input_path: Path, output_path: Path) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    # Bound PyArrow C++ CPU/IO pools in short-lived test subprocesses to avoid exit-time SIGABRT races under xdist.
    env.setdefault("OMP_NUM_THREADS", "1")
    env.setdefault("ARROW_IO_THREADS", "1")
    return subprocess.run(
        [sys.executable, str(script), str(input_path), str(output_path)],
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )


def _normalize_value(value: Any) -> Any:
    if isinstance(value, float) and math.isnan(value):
        return ("NaN",)
    if isinstance(value, dict):
        return {key: _normalize_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalize_value(item) for item in value]
    return value


def _assert_parquet_outputs_match(backend: str, live: Path, scripted: Path, label: str) -> None:
    if backend == "polars":
        live_frame = pl.read_parquet(live)
        script_frame = pl.read_parquet(scripted)
        assert live_frame.schema == script_frame.schema, label
        assert [_normalize_value(row) for row in live_frame.to_dicts()] == [
            _normalize_value(row) for row in script_frame.to_dicts()
        ], label
        return
    live_table = pq.read_table(live)
    script_table = pq.read_table(scripted)
    if backend == "pandas":
        live_fields = [(field.name, field.type) for field in live_table.schema if field.name != "__index_level_0__"]
        script_fields = [(field.name, field.type) for field in script_table.schema if field.name != "__index_level_0__"]
        assert live_fields == script_fields, label
        pd.testing.assert_frame_equal(pd.read_parquet(live), pd.read_parquet(scripted), check_index_type=False)
        return
    assert [(field.name, field.type) for field in live_table.schema] == [
        (field.name, field.type) for field in script_table.schema
    ], label
    assert _normalize_value(live_table.to_pydict()) == _normalize_value(script_table.to_pydict()), label


def _assert_readable_runnable_python(code: str, source_path: Path) -> None:
    module = ast.parse(code)
    assert isinstance(module.body[0], ast.Expr)
    assert isinstance(module.body[0].value, ast.Constant) and isinstance(module.body[0].value.value, str)
    functions = {node.name: node for node in module.body if isinstance(node, ast.FunctionDef)}
    assert {"clean_data", "main", "read_input", "run_plan"} <= functions.keys()
    assert 'if __name__ == "__main__":' in code
    for name in ("main", "read_input", "run_plan"):
        assert ast.get_docstring(functions[name]), f"{name} needs a docstring"
    if "write_output" in functions:
        assert ast.get_docstring(functions["write_output"]), "write_output needs a docstring"
    assert "openwrangler_runtime" not in code
    assert str(source_path) not in code
    assert str(source_path.parent) not in code


def _generate_and_compare(
    manager: SessionManager,
    session_id: str,
    revision: int,
    backend: str,
    input_path: Path,
    output_root: Path,
    label: str,
    *,
    csv_options: dict[str, Any] | None = None,
) -> None:
    response = manager.generate_runnable_script(session_id, revision)
    assert response["kind"] == "runnableScript"
    assert response["revision"] == revision
    code = response["code"]
    _assert_readable_runnable_python(code, input_path)
    script = output_root / f"run {backend} {label}.py"
    script.write_text(code, encoding="utf-8")
    source_before = input_path.read_bytes()
    for extension in ("csv", "parquet"):
        live = output_root / f"live {backend} {label}.{extension}"
        scripted = output_root / f"script {backend} {label}.{extension}"
        _live_export(manager, session_id, revision, backend, live, extension, csv_options)
        completed = _run_script(script, input_path, scripted)
        assert completed.returncode == 0, completed.stderr
        if extension == "csv":
            assert scripted.read_bytes() == live.read_bytes(), f"{backend}/{label} CSV export differs"
        else:
            _assert_parquet_outputs_match(backend, live, scripted, f"{backend}/{label} Parquet export differs")
        assert input_path.read_bytes() == source_before


@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize(("plan_group", "plan_name"), FIXTURE_PLAN_NAMES)
def test_fixture_plans_match_live_export(
    engine: str,
    plan_group: str,
    plan_name: str,
    fixture_parquet_source: Path,
    tmp_path: Path,
) -> None:
    spec = (
        next(item for item in PLANS["multiStep"] if item["name"] == plan_name)
        if plan_group == "multiStep"
        else PLANS["oneStep"][plan_name]
    )
    output_root = tmp_path / "output folder with spaces"
    output_root.mkdir()
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, fixture_parquet_source, engine)
        session_id = str(opened["metadata"]["sessionId"])
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            list(spec["steps"]),
            engine,
        )
        _generate_and_compare(
            manager,
            session_id,
            revision,
            engine,
            fixture_parquet_source,
            output_root,
            f"{plan_group} {plan_name}",
        )
    finally:
        manager.close_all()


@pytest.mark.parametrize("engine", ENGINES)
def test_typed_parquet_input_matches_live_export(engine: str, tmp_path: Path) -> None:
    input_root = tmp_path / "typed input folder"
    input_root.mkdir()
    input_path = input_root / "typed input parquet.parquet"
    schema = pa.schema(
        [
            pa.field("id", pa.int64()),
            pa.field("label", pa.string()),
            pa.field("amount", pa.decimal128(18, 2)),
            pa.field("when", pa.timestamp("us")),
            pa.field("when_utc", pa.timestamp("us", tz="UTC")),
            pa.field("day", pa.date32()),
            pa.field("elapsed", pa.duration("us")),
            pa.field("flag", pa.bool_()),
            pa.field("big", pa.int64()),
        ]
    )
    table = pa.table(
        {
            "id": [3, 1, 2],
            "label": ["c", "a", "b"],
            "amount": [Decimal("12.30"), Decimal("-4.00"), Decimal("0.50")],
            "when": [1700000000123456, 1700000001000000, None],
            "when_utc": [1700000000123456, None, 1700000001000000],
            "day": [19700, 19701, None],
            "elapsed": [-1_500_000, None, 123_456_789],
            "flag": [True, False, None],
            "big": [2**63 - 1, -(2**63), None],
        },
        schema=schema,
    )
    pq.write_table(table, input_path)
    output_root = tmp_path / "typed output folder"
    output_root.mkdir()
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine)
        session_id = str(opened["metadata"]["sessionId"])
        step = {
            "kind": "sortRows",
            "params": {
                "rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}],
            },
        }
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [step],
            engine,
        )
        _generate_and_compare(manager, session_id, revision, engine, input_path, output_root, "typed")
    finally:
        manager.close_all()


def test_pandas_named_index_policy_matches_live_export(tmp_path: Path) -> None:
    import pandas as pd

    input_root = tmp_path / "pandas input folder"
    input_root.mkdir()
    input_path = input_root / "pandas index input.parquet"
    source = pd.DataFrame(
        {"id": [2, 1], "name": ["b", "a"], "value": [1.5, 2.5]},
        index=pd.Index([10, 20], name="row_key"),
    )
    source.to_parquet(input_path)
    output_root = tmp_path / "pandas output folder"
    output_root.mkdir()
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, "pandas")
        session_id = str(opened["metadata"]["sessionId"])
        step = {
            "kind": "sortRows",
            "params": {"rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}]},
        }
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [step],
            "pandas",
        )
        _generate_and_compare(manager, session_id, revision, "pandas", input_path, output_root, "named-index")
    finally:
        manager.close_all()


@pytest.mark.parametrize("engine", ENGINES)
def test_csv_import_options_apply_to_runnable_scripts(engine: str, tmp_path: Path) -> None:
    input_root = tmp_path / "custom input folder"
    input_root.mkdir()
    input_path = input_root / "custom options input.csv"
    input_path.write_text("id;label\n2;'a;b'\n1;'é'\n", encoding="utf-8")
    output_root = tmp_path / "custom output folder"
    output_root.mkdir()
    import_options = {"delimiter": ";", "quoteChar": "'", "encoding": "utf-8"}
    csv_options = {"format": "csv", "delimiter": ";", "quoteChar": "'", "encoding": "utf-8", "header": True}
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine, import_options=import_options)
        session_id = str(opened["metadata"]["sessionId"])
        step = {
            "kind": "sortRows",
            "params": {"rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}]},
        }
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [step],
            engine,
        )
        _generate_and_compare(
            manager,
            session_id,
            revision,
            engine,
            input_path,
            output_root,
            "custom-options",
            csv_options=csv_options,
        )
    finally:
        manager.close_all()


def test_pandas_configured_encoding_matches_live_export(tmp_path: Path) -> None:
    input_root = tmp_path / "encoding input folder"
    input_root.mkdir()
    input_path = input_root / "encoding input.csv"
    input_path.write_bytes("id;label\n2;café\n1;naïve\n".encode("cp1252"))
    output_root = tmp_path / "encoding output folder"
    output_root.mkdir()
    import_options = {"delimiter": ";", "encoding": "windows-1252"}
    csv_options = {"format": "csv", "delimiter": ";", "quoteChar": '"', "encoding": "windows-1252", "header": True}
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, "pandas", import_options=import_options)
        session_id = str(opened["metadata"]["sessionId"])
        step = {
            "kind": "sortRows",
            "params": {"rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}]},
        }
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [step],
            "pandas",
        )
        _generate_and_compare(
            manager,
            session_id,
            revision,
            "pandas",
            input_path,
            output_root,
            "encoding",
            csv_options=csv_options,
        )
    finally:
        manager.close_all()


@pytest.mark.parametrize("engine", ENGINES)
def test_cli_rejects_invalid_arguments_and_paths(engine: str, tmp_path: Path) -> None:
    input_root = tmp_path / "cli input folder"
    input_root.mkdir()
    input_path = input_root / "cli input.csv"
    input_path.write_text("id,value\n2,10\n1,5\n", encoding="utf-8")
    output_root = tmp_path / "cli output folder"
    output_root.mkdir()
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine)
        session_id = str(opened["metadata"]["sessionId"])
        step = {
            "kind": "sortRows",
            "params": {"rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}]},
        }
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [step],
            engine,
        )
        response = manager.generate_runnable_script(session_id, revision)
    finally:
        manager.close_all()
    script = output_root / f"cli {engine}.py"
    script.write_text(response["code"], encoding="utf-8")
    output = output_root / f"script {engine}.csv"
    source_before = input_path.read_bytes()
    for arguments in (
        [str(input_path)],
        [str(input_path), str(output), "extra"],
    ):
        completed = subprocess.run(
            [sys.executable, str(script), *arguments],
            capture_output=True,
            text=True,
            check=False,
        )
        assert completed.returncode != 0
        assert "input_path" in completed.stderr
    bad_extension = _run_script(script, input_path, output_root / f"script {engine}.txt")
    assert bad_extension.returncode != 0
    assert "output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, or .ipc" in bad_extension.stderr
    assert not (output_root / f"script {engine}.txt").exists()
    same_path = _run_script(script, input_path, input_path)
    assert same_path.returncode != 0
    assert "output_path must differ from input_path" in same_path.stderr
    normalized_same_path = _run_script(script, input_path, input_path.parent / "." / input_path.name)
    assert normalized_same_path.returncode != 0
    assert "output_path must differ from input_path" in normalized_same_path.stderr
    unsupported_input = input_root / "unsupported input.txt"
    shutil.copyfile(input_path, unsupported_input)
    unsupported = _run_script(script, unsupported_input, output_root / f"unsupported {engine}.csv")
    assert unsupported.returncode != 0
    assert "Unsupported input file extension: .txt" in unsupported.stderr
    assert input_path.read_bytes() == source_before
    assert unsupported_input.read_bytes() == source_before


@pytest.mark.parametrize("engine", ENGINES)
def test_generate_runnable_script_session_guards(engine: str, tmp_path: Path) -> None:
    input_path = tmp_path / "session guards input.csv"
    input_path.write_text("id,value\n2,10\n1,5\n", encoding="utf-8")
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine)
        session_id = str(opened["metadata"]["sessionId"])
        with pytest.raises(EngineError, match="Add a cleaning step"):
            manager.generate_runnable_script(session_id, int(opened["metadata"]["revision"]))
        step = {
            "id": "s1",
            "kind": "sortRows",
            "params": {"rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}]},
        }
        by_name = {
            str(column["name"]): {"id": str(column["id"]), "name": str(column["name"])}
            for column in opened["metadata"]["schema"]
        }
        resolved_step = {"id": "s1", "kind": "sortRows", "params": _column_references(step["params"], by_name)}
        preview = manager.preview_step(session_id, 0, resolved_step, 0, PAGE_SIZE)
        preview_revision = int(preview["metadata"]["revision"])
        with pytest.raises(EngineError, match="Apply or discard"):
            manager.generate_runnable_script(session_id, preview_revision)
        applied = manager.apply_draft(session_id, preview_revision, 0, PAGE_SIZE, 0, COLUMN_LIMIT)
        applied_revision = int(applied["metadata"]["revision"])
        script = manager.generate_runnable_script(session_id, applied_revision)
        assert script["kind"] == "runnableScript"
        assert script["revision"] == applied_revision
        with pytest.raises(EngineError, match="Stale session revision"):
            manager.generate_runnable_script(session_id, applied_revision + 1)
    finally:
        manager.close_all()
    viewing_manager = SessionManager()
    try:
        viewing = _open_file_session(viewing_manager, input_path, engine, mode="viewing")
        with pytest.raises(EngineError, match="viewing mode"):
            viewing_manager.generate_runnable_script(
                str(viewing["metadata"]["sessionId"]), int(viewing["metadata"]["revision"])
            )
    finally:
        viewing_manager.close_all()


def test_generate_runnable_script_rejects_live_notebook_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import pandas as pd

    frame = pd.DataFrame({"value": [2, 1]})
    monkeypatch.setattr("openwrangler_runtime.session.resolve_notebook_variable", lambda _source: frame)
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "frame", "variableName": "frame"},
            backend="pandas",
            mode="editing",
            page_size=PAGE_SIZE,
        )
        session_id = str(opened["metadata"]["sessionId"])
        with pytest.raises(EngineError, match="file source"):
            manager.generate_runnable_script(session_id, int(opened["metadata"]["revision"]))
        schema = list(opened["metadata"]["schema"])
        by_name = {str(column["name"]): {"id": str(column["id"]), "name": str(column["name"])} for column in schema}
        step = {
            "id": "s1",
            "kind": "sortRows",
            "params": {
                "rules": [
                    {
                        "column": _column_references({"$column": "value"}, by_name),
                        "direction": "asc",
                        "nulls": "last",
                    }
                ]
            },
        }
        preview = manager.preview_step(session_id, 0, step, 0, PAGE_SIZE)
        preview_revision = int(preview["metadata"]["revision"])
        applied = manager.apply_draft(session_id, preview_revision, 0, PAGE_SIZE, 0, COLUMN_LIMIT)
        assert applied["metadata"]["schema"] == schema
        with pytest.raises(EngineError, match="file source"):
            manager.generate_runnable_script(session_id, int(applied["metadata"]["revision"]))
    finally:
        manager.close_all()


@pytest.mark.parametrize(
    ("source", "message"),
    [
        ({"kind": "notebookVariable", "variableName": "frame"}, "file source"),
        ({"kind": "documentVariable", "variableName": "frame"}, "file source"),
        ({"kind": "file"}, "file source with a path"),
        (
            {
                "kind": "file",
                "path": "/tmp/table.duckdb",
                "importOptions": {"duckdbSchema": "main", "duckdbTable": "table"},
            },
            "DuckDB database tables",
        ),
        ({"kind": "file", "path": "/tmp/notes.txt"}, "do not support .txt"),
    ],
)
def test_validate_runnable_script_source_rejects_unsupported_sources(source: dict[str, Any], message: str) -> None:
    with pytest.raises(EngineError, match=message):
        validate_runnable_script_source(source)


@pytest.mark.parametrize("engine", ENGINES)
def test_one_step_csv_runnable_script_stays_compact(engine: str, tmp_path: Path) -> None:
    input_path = tmp_path / "compact input.csv"
    input_path.write_text("id,label,value,flag\n2,beta,10,true\n1,alpha,5,false\n3,gamma,7,true\n", encoding="utf-8")
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine)
        session_id = str(opened["metadata"]["sessionId"])
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [
                {
                    "kind": "sortRows",
                    "params": {
                        "rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}],
                    },
                }
            ],
            engine,
        )
        code = manager.generate_runnable_script(session_id, revision)["code"]
    finally:
        manager.close_all()
    lines = code.splitlines()
    assert len(lines) < 70, f"{engine} one-step CSV runnable script has {len(lines)} lines"
    _assert_readable_runnable_python(code, input_path)


@pytest.mark.parametrize("engine", ENGINES)
def test_one_step_parquet_runnable_script_stays_compact(engine: str, tmp_path: Path) -> None:
    input_path = tmp_path / "compact input.parquet"
    pl.DataFrame(
        {
            "id": [2, 1, 3],
            "label": ["beta", "alpha", "gamma"],
            "value": [10.5, 5.0, 7.25],
            "flag": [True, False, True],
        }
    ).write_parquet(input_path)
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine)
        session_id = str(opened["metadata"]["sessionId"])
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [
                {
                    "kind": "sortRows",
                    "params": {
                        "rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}],
                    },
                }
            ],
            engine,
        )
        code = manager.generate_runnable_script(session_id, revision)["code"]
    finally:
        manager.close_all()
    lines = code.splitlines()
    assert len(lines) < 75, f"{engine} one-step Parquet runnable script has {len(lines)} lines"
    _assert_readable_runnable_python(code, input_path)


@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("format_name", ["csv", "tsv", "jsonl"])
def test_supported_input_formats_match_live_export(
    engine: str,
    format_name: str,
    tmp_path: Path,
) -> None:
    input_root = tmp_path / f"{format_name} input folder"
    input_root.mkdir()
    if format_name == "csv":
        input_path = input_root / "format input.csv"
        input_path.write_text(
            "id,label,value,flag\n2,beta,10,true\n1,alpha,5,false\n3,gamma,7,true\n", encoding="utf-8"
        )
        import_options = None
        csv_options = None
    elif format_name == "tsv":
        input_path = input_root / "format input.tsv"
        input_path.write_text(
            "id\tlabel\tvalue\tflag\n2\tbeta\t10\ttrue\n1\talpha\t5\tfalse\n3\tgamma\t7\ttrue\n",
            encoding="utf-8",
        )
        import_options = None
        csv_options = {"format": "csv", "delimiter": "\t", "quoteChar": '"', "encoding": "utf-8", "header": True}
    else:
        input_path = input_root / "format input.jsonl"
        input_path.write_text(
            '{"id": 2, "label": "beta", "value": 10, "flag": true}\n'
            '{"id": 1, "label": "alpha", "value": 5, "flag": false}\n'
            '{"id": 3, "label": "gamma", "value": 7, "flag": true}\n',
            encoding="utf-8",
        )
        import_options = None
        csv_options = None
    output_root = tmp_path / f"{format_name} output folder"
    output_root.mkdir()
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine, import_options=import_options)
        session_id = str(opened["metadata"]["sessionId"])
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [
                {
                    "kind": "sortRows",
                    "params": {
                        "rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}],
                    },
                }
            ],
            engine,
        )
        _generate_and_compare(
            manager,
            session_id,
            revision,
            engine,
            input_path,
            output_root,
            format_name,
            csv_options=csv_options,
        )
    finally:
        manager.close_all()


@pytest.mark.parametrize("engine", ENGINES)
@pytest.mark.parametrize("extension", ["jsonl", "xlsx", "feather", "ipc"])
def test_runnable_script_new_output_extensions_match_live_export(
    engine: str,
    extension: str,
    tmp_path: Path,
) -> None:
    input_root = tmp_path / "new-format input folder"
    input_root.mkdir()
    input_path = input_root / "new format input.csv"
    input_path.write_text(
        "id,label,value,flag\n2,beta,2.5,true\n1,alpha,,false\n3,gamma,-1.25,true\n",
        encoding="utf-8",
    )
    output_root = tmp_path / "new-format output folder"
    output_root.mkdir()
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine)
        session_id = str(opened["metadata"]["sessionId"])
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [
                {
                    "kind": "sortRows",
                    "params": {
                        "rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}],
                    },
                }
            ],
            engine,
        )
        code = manager.generate_runnable_script(session_id, revision)["code"]
        script = output_root / f"run {engine}.py"
        script.write_text(code, encoding="utf-8")
        live = output_root / f"live {engine}.{extension}"
        scripted = output_root / f"script {engine}.{extension}"
        _live_export(manager, session_id, revision, engine, live, extension)
        completed = _run_script(script, input_path, scripted)
        assert completed.returncode == 0, completed.stderr
    finally:
        manager.close_all()
    if extension == "jsonl":
        assert [json.loads(line) for line in live.read_text(encoding="utf-8").splitlines()] == [
            json.loads(line) for line in scripted.read_text(encoding="utf-8").splitlines()
        ]
    elif extension == "xlsx":
        from openpyxl import load_workbook

        def worksheet_rows(path: Path) -> list[tuple[object, ...]]:
            workbook = load_workbook(path, read_only=True, data_only=True)
            try:
                return list(workbook.worksheets[0].iter_rows(values_only=True))
            finally:
                workbook.close()

        assert worksheet_rows(scripted) == worksheet_rows(live)
    else:
        import pyarrow.feather as feather

        assert feather.read_table(scripted).to_pylist() == feather.read_table(live).to_pylist()


@pytest.mark.parametrize("engine", ["pandas", "polars"])
def test_excel_input_matches_live_export(engine: str, tmp_path: Path) -> None:
    import pandas as pd

    input_root = tmp_path / "excel input folder"
    input_root.mkdir()
    input_path = input_root / "format input.xlsx"
    with pd.ExcelWriter(input_path, engine="openpyxl") as writer:
        pd.DataFrame(
            {
                "id": [2, 1, 3],
                "label": ["beta", "alpha", "gamma"],
                "value": [10, 5, 7],
                "flag": [True, False, True],
            }
        ).to_excel(writer, sheet_name="data", index=False)
    output_root = tmp_path / "excel output folder"
    output_root.mkdir()
    manager = SessionManager()
    try:
        opened = _open_file_session(manager, input_path, engine)
        session_id = str(opened["metadata"]["sessionId"])
        revision = _apply_steps(
            manager,
            session_id,
            int(opened["metadata"]["revision"]),
            list(opened["metadata"]["schema"]),
            [
                {
                    "kind": "sortRows",
                    "params": {
                        "rules": [{"column": {"$column": "id"}, "direction": "asc", "nulls": "last"}],
                    },
                }
            ],
            engine,
        )
        _generate_and_compare(manager, session_id, revision, engine, input_path, output_root, "excel")
    finally:
        manager.close_all()
