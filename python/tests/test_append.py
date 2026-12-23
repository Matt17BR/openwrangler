from __future__ import annotations

from pathlib import Path
from typing import Any

import duckdb
import pandas as pd
import polars as pl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from generated_code_test_support import (
    assert_readable_python,
    assert_same_result,
    engine_for,
    execute_generated,
)

from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.append_file import append_columns, append_common_type
from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import validate_step

VARIANTS = [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)]


def _left(engine_name: str, lazy: bool) -> Any:
    if engine_name == "pandas":
        return pd.DataFrame(
            {
                "id": pd.Series([1, 2], dtype="int64"),
                "score": pd.Series([1.5, 2.5], dtype="float64"),
                "label": pd.Series(["left-a", "left-b"], dtype="string"),
                "only_left": pd.Series(["x", None], dtype="string"),
            }
        )
    if engine_name == "polars":
        frame = pl.DataFrame(
            {
                "id": pl.Series([1, 2], dtype=pl.Int64),
                "score": pl.Series([1.5, 2.5], dtype=pl.Float64),
                "label": pl.Series(["left-a", "left-b"], dtype=pl.String),
                "only_left": pl.Series(["x", None], dtype=pl.String),
            }
        )
        return frame.lazy() if lazy else frame
    return duckdb.sql(
        "SELECT * FROM (VALUES "
        "(1, 1.5::DOUBLE, 'left-a', 'x'), (2, 2.5::DOUBLE, 'left-b', NULL)"
        ") AS left_source(id, score, label, only_left)"
    )


def _right(engine_name: str, lazy: bool) -> Any:
    if engine_name == "pandas":
        return pd.DataFrame(
            {
                "label": pd.Series(["right-c"], dtype="string"),
                "id": pd.Series([3], dtype="int64"),
                "score": pd.Series([9.5], dtype="float64"),
                "only_right": pd.Series([True], dtype="bool"),
            }
        )
    if engine_name == "polars":
        frame = pl.DataFrame(
            {
                "label": pl.Series(["right-c"], dtype=pl.String),
                "id": pl.Series([3], dtype=pl.Int64),
                "score": pl.Series([9.5], dtype=pl.Float64),
                "only_right": pl.Series([True], dtype=pl.Boolean),
            }
        )
        return frame.lazy() if lazy else frame
    return duckdb.sql(
        "SELECT * FROM (VALUES ('right-c', 3, 9.5::DOUBLE, TRUE)) AS right_source(label, id, score, only_right)"
    )


def _bound(engine: Any, frame: Any, params: dict[str, Any]) -> dict[str, Any]:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    public = validate_step({"id": "append-1", "kind": "appendFile", "params": params})
    return bind_step(public, schema, lineage)


def _live_and_generated(
    engine_name: str,
    lazy: bool,
    params: dict[str, Any],
    tmp_path: Path,
    *,
    left: Any = None,
    right: Any = None,
    source: dict[str, Any] | None = None,
    generated_namespace: dict[str, Any] | None = None,
) -> tuple[Any, Any]:
    engine = engine_for(engine_name)
    frame = _left(engine_name, lazy) if left is None else left
    try:
        bound = _bound(engine, frame, params)
        with engine.session_source(source):
            live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        assert_readable_python(code, [bound])
        generated = execute_generated(engine, frame, code, tmp_path, live_variables=generated_namespace)
        assert_same_result(engine, live, generated)
        return live, generated
    finally:
        engine.close()


def test_append_type_rules_are_strict_and_portable() -> None:
    assert append_common_type("integer", "float") == "float"
    assert append_common_type("float", "integer") == "float"
    assert append_common_type("integer", "integer") == "integer"
    assert append_common_type("decimal", "float") is None
    assert append_common_type("string", "integer") is None
    assert append_common_type("date", "datetime") is None
    columns = append_columns(
        [("id", "integer"), ("value", "integer")],
        [("extra", "string"), ("value", "float"), ("id", "integer")],
    )
    assert [column["name"] for column in columns] == ["id", "value", "extra"]
    assert [column["type"] for column in columns] == ["integer", "float", "string"]
    with pytest.raises(ValueError, match="more than one column named 'id'"):
        append_columns([("id", "integer"), ("id", "integer")], [])
    with pytest.raises(ValueError, match="incompatible types"):
        append_columns([("value", "string")], [("value", "integer")])


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_file_matches_live_and_generated(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    right = tmp_path / "append right.csv"
    right.write_text("label,id,score,only_right\nright-c,3,9.5,true\n", encoding="utf-8")
    live, _generated = _live_and_generated(
        engine_name,
        lazy,
        {"file": {"path": str(right), "format": "csv"}},
        tmp_path,
    )
    assert live is not None


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_file_empty_second_file_succeeds(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    path = tmp_path / "empty second.parquet"
    schema = pa.schema(
        [
            ("only_right", pa.int64()),
            ("label", pa.string()),
            ("score", pa.float64()),
            ("id", pa.float64()),
        ]
    )
    pq.write_table(pa.Table.from_arrays([pa.array([], type=field.type) for field in schema], schema=schema), path)
    _live_and_generated(engine_name, lazy, {"file": {"path": str(path), "format": "parquet"}}, tmp_path)


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_header_only_csv_succeeds(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    right = tmp_path / "header-only.csv"
    right.write_text("label,id,score,only_right\n", encoding="utf-8")
    _live_and_generated(engine_name, lazy, {"file": {"path": str(right), "format": "csv"}}, tmp_path)


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_file_widens_integer_to_float(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    right = tmp_path / "widened.csv"
    right.write_text("id,score\n3,10\n", encoding="utf-8")
    _live_and_generated(engine_name, lazy, {"file": {"path": str(right), "format": "csv"}}, tmp_path)


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_file_reports_incompatible_types(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    right = tmp_path / "incompatible.csv"
    right.write_text("id\nnot-an-integer\n", encoding="utf-8")
    engine = engine_for(engine_name)
    try:
        frame = _left(engine_name, lazy)
        bound = _bound(engine, frame, {"file": {"path": str(right), "format": "csv"}})
        with pytest.raises(EngineError, match="incompatible types"):
            engine.apply_transform(frame, bound)
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_live_variable_matches_live_and_generated(
    engine_name: str, lazy: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    right_frame = _right(engine_name, lazy)
    monkeypatch.setattr(
        "openwrangler_runtime.session_source.resolve_notebook_variable",
        lambda source: right_frame if source.get("variableName") == "right_df" else None,
    )
    live, generated = _live_and_generated(
        engine_name,
        lazy,
        {"variable": "right_df"},
        tmp_path,
        source={"kind": "notebookVariable", "variableName": "left_df"},
        generated_namespace={"right_df": right_frame},
    )
    assert live is not None
    assert generated is not None


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_live_variable_rejects_file_sessions(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    engine = engine_for(engine_name)
    try:
        frame = _left(engine_name, lazy)
        bound = _bound(engine, frame, {"variable": "right_df"})
        with (
            engine.session_source({"kind": "file", "path": str(tmp_path / "left.csv"), "format": "csv"}),
            pytest.raises(EngineError, match="session opened from a notebook dataframe"),
        ):
            engine.apply_transform(frame, bound)
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_append_runnable_script_rejects_live_variable(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    engine = engine_for(engine_name)
    try:
        frame = _left(engine_name, lazy)
        bound = _bound(engine, frame, {"variable": "right_df"})
        source = tmp_path / "source.csv"
        source.write_text("id,score,label,only_left\n1,1.5,left-a,x\n", encoding="utf-8")
        with pytest.raises(EngineError, match="Runnable scripts cannot append a live notebook variable"):
            engine.compile_runnable_script(
                [bound],
                source={
                    "kind": "file",
                    "path": str(source),
                    "format": "csv",
                    "header": True,
                    "delimiter": ",",
                    "encoding": "utf-8",
                    "quoteChar": '"',
                },
            )
    finally:
        engine.close()


def test_validate_append_file_rejects_ambiguous_sources(tmp_path: Path) -> None:
    path = tmp_path / "right.csv"
    path.write_text("id\n1\n", encoding="utf-8")
    file_source = {"path": str(path), "format": "csv"}
    for params in ({}, {"file": file_source, "variable": "other"}):
        with pytest.raises(Exception, match="exactly one of file or variable"):
            validate_step({"id": "append", "kind": "appendFile", "params": params})
