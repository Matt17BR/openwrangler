from __future__ import annotations

from pathlib import Path
from typing import Any

import duckdb
import pandas as pd
import polars as pl
import pytest
from duckdb_test_support import rows as duckdb_rows
from generated_code_test_support import (
    assert_readable_python,
    assert_same_result,
    engine_for,
    execute_generated,
)

from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import validate_step

VARIANTS = [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)]

ROWS = [
    {"id": 1, "a": "a1", "b": "b1", "c": "c1", "region": "west"},
    {"id": 2, "a": "a2", "b": None, "c": "c2", "region": "east"},
    {"id": 3, "a": None, "b": "b3", "c": "", "region": "west"},
    {"id": 4, "a": "", "b": None, "c": None, "region": None},
    {"id": 5, "a": "a5", "b": None, "c": None, "region": "east"},
    {"id": 6, "a": "a6", "b": "b6", "c": None, "region": "west"},
    {"id": 7, "a": None, "b": None, "c": "", "region": "east"},
    {"id": 8, "a": "a8", "b": "b8", "c": "c8", "region": None},
]
STRING_COLUMNS = ("a", "b", "c", "region")


def _pandas_frame() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "id": pd.Series([row["id"] for row in ROWS], dtype="int64"),
            **{name: pd.Series([row[name] for row in ROWS], dtype="string") for name in STRING_COLUMNS},
        }
    )


def _polars_frame() -> pl.DataFrame:
    return pl.DataFrame(
        [
            pl.Series("id", [row["id"] for row in ROWS], dtype=pl.Int64),
            *(pl.Series(name, [row[name] for row in ROWS], dtype=pl.String) for name in STRING_COLUMNS),
        ]
    )


def _duckdb_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    return "'" + str(value).replace("'", "''") + "'"


def _duckdb_frame() -> Any:
    values = ", ".join(
        "(" + ", ".join([str(row["id"]), *(_duckdb_literal(row[name]) for name in STRING_COLUMNS)]) + ")"
        for row in ROWS
    )
    return duckdb.sql(f"SELECT * FROM (VALUES {values}) AS source(id, a, b, c, region)")


def _frame(engine_name: str, lazy: bool) -> Any:
    if engine_name == "pandas":
        return _pandas_frame()
    if engine_name == "polars":
        frame = _polars_frame()
        return frame.lazy() if lazy else frame
    return _duckdb_frame()


def _result_rows(engine_name: str, result: Any) -> list[tuple[Any, ...]]:
    if engine_name == "pandas":
        return [
            tuple(None if pd.isna(value) else value for value in row)
            for row in result.itertuples(index=False, name=None)
        ]
    if engine_name == "polars":
        frame = result.collect() if isinstance(result, pl.LazyFrame) else result
        return [tuple(row) for row in frame.rows()]
    return [tuple(row) for row in duckdb_rows(result)]


def _references(engine: Any, frame: Any) -> dict[str, dict[str, str]]:
    schema = engine.schema(frame)
    return {
        str(column["name"]): {"id": str(column["id"]), "name": str(column["name"])} for column in source_lineage(schema)
    }


def _run(
    variant: tuple[str, bool],
    kind: str,
    params: dict[str, Any],
    tmp_path: Path,
    *,
    frame: Any = None,
) -> list[tuple[Any, ...]]:
    engine_name, lazy = variant
    engine = engine_for(engine_name)
    if frame is None:
        frame = _frame(engine_name, lazy)
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    public = validate_step({"id": f"test-{kind}", "kind": kind, "params": params})
    bound = bind_step(public, schema, lineage)
    before: Any = None
    if engine_name == "duckdb":
        before = duckdb_rows(frame)
    elif engine_name == "polars":
        before = frame.collect() if isinstance(frame, pl.LazyFrame) else frame
        before = before.clone()
    else:
        before = frame.copy(deep=True)
    try:
        live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        assert_readable_python(code, [bound])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        if engine_name == "duckdb":
            assert duckdb_rows(frame) == before
        elif engine_name == "polars":
            current = frame.collect() if isinstance(frame, pl.LazyFrame) else frame
            assert current.equals(before)
        else:
            pd.testing.assert_frame_equal(frame, before)
        return _result_rows(engine_name, live)
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("engine_name", "lazy"), VARIANTS, ids=[f"{name}{'-lazy' if lazy else ''}" for name, lazy in VARIANTS]
)
@pytest.mark.parametrize(
    ("params_fn", "expected_ids"),
    [
        (lambda refs: {"mode": "first", "count": 3}, [1, 2, 3]),
        (lambda refs: {"mode": "first", "count": 0}, []),
        (lambda refs: {"mode": "first", "count": 99}, [1, 2, 3, 4, 5, 6, 7, 8]),
        (lambda refs: {"mode": "last", "count": 3}, [6, 7, 8]),
        (lambda refs: {"mode": "last", "count": 0}, []),
        (lambda refs: {"mode": "last", "count": 99}, [1, 2, 3, 4, 5, 6, 7, 8]),
        (lambda refs: {"mode": "random", "count": 3, "seed": 7}, [3, 7, 8]),
        (lambda refs: {"mode": "random", "count": 4, "seed": 42}, [2, 5, 6, 7]),
        (lambda refs: {"mode": "random", "percentage": 62.5, "seed": 7}, [1, 3, 6, 7, 8]),
        (
            lambda refs: {
                "mode": "random",
                "count": 4,
                "seed": 42,
                "stratifyColumn": refs["region"],
            },
            [1, 6, 7, 8],
        ),
        (
            lambda refs: {
                "mode": "random",
                "percentage": 62.5,
                "seed": 7,
                "stratifyColumn": refs["region"],
            },
            [3, 5, 6, 7, 8],
        ),
    ],
    ids=[
        "first-3",
        "first-0",
        "first-all",
        "last-3",
        "last-0",
        "last-all",
        "random-count",
        "random-count-42",
        "random-percentage",
        "stratified-count",
        "stratified-percentage",
    ],
)
def test_slice_rows_matches_live_generated_and_expected_rows(
    engine_name: str,
    lazy: bool,
    params_fn: Any,
    expected_ids: list[int],
    tmp_path: Path,
) -> None:
    engine = engine_for(engine_name)
    try:
        refs = _references(engine, _frame(engine_name, lazy))
    finally:
        engine.close()
    rows = _run((engine_name, lazy), "sliceRows", params_fn(refs), tmp_path)
    assert [row[0] for row in rows] == expected_ids
    assert [row[1:] for row in rows] == [
        tuple(row[name] for name in STRING_COLUMNS) for row in ROWS if row["id"] in expected_ids
    ]


def _combine_expected(null_handling: str, delimiter: str) -> list[str | None]:
    values: list[str | None] = []
    for row in ROWS:
        parts = [row[name] for name in ("a", "b", "c")]
        missing = [part is None for part in parts]
        if null_handling == "skipNulls":
            values.append(delimiter.join(part for part in parts if part is not None))
        elif null_handling == "propagateNull":
            values.append(None if any(missing) else delimiter.join(part for part in parts if part is not None))
        else:
            values.append(delimiter.join("" if part is None else part for part in parts))
    return values


@pytest.mark.parametrize(
    ("engine_name", "lazy"), VARIANTS, ids=[f"{name}{'-lazy' if lazy else ''}" for name, lazy in VARIANTS]
)
@pytest.mark.parametrize("null_handling", ["skipNulls", "propagateNull", "emptyString"])
def test_combine_columns_matches_live_generated_and_expected_values(
    engine_name: str,
    lazy: bool,
    null_handling: str,
    tmp_path: Path,
) -> None:
    engine = engine_for(engine_name)
    try:
        refs = _references(engine, _frame(engine_name, lazy))
    finally:
        engine.close()
    params = {
        "columns": [refs["a"], refs["b"], refs["c"]],
        "delimiter": " | ",
        "nullHandling": null_handling,
        "newColumn": "joined",
    }
    rows = _run((engine_name, lazy), "combineColumns", params, tmp_path)
    assert [row[0] for row in rows] == [row["id"] for row in ROWS]
    assert [row[-1] for row in rows] == _combine_expected(null_handling, " | ")


@pytest.mark.parametrize(
    ("engine_name", "lazy"), VARIANTS, ids=[f"{name}{'-lazy' if lazy else ''}" for name, lazy in VARIANTS]
)
def test_combine_columns_quotes_output_names_and_preserves_literal_delimiters(
    engine_name: str, lazy: bool, tmp_path: Path
) -> None:
    engine = engine_for(engine_name)
    try:
        refs = _references(engine, _frame(engine_name, lazy))
    finally:
        engine.close()
    delimiter = "'\t\" | "
    target = 'joined " name 城市'
    params = {
        "columns": [refs["a"], refs["b"]],
        "delimiter": delimiter,
        "nullHandling": "skipNulls",
        "newColumn": target,
    }
    rows = _run((engine_name, lazy), "combineColumns", params, tmp_path)
    expected = [delimiter.join(part for part in (row["a"], row["b"]) if part is not None) for row in ROWS]
    assert [row[-1] for row in rows] == expected


@pytest.mark.parametrize(
    ("engine_name", "lazy"), VARIANTS, ids=[f"{name}{'-lazy' if lazy else ''}" for name, lazy in VARIANTS]
)
def test_combine_sixteen_text_columns_spans_the_supported_limit(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    base = _frame(engine_name, lazy)
    if engine_name == "pandas":
        frame = base
        for index in range(12):
            frame[f"text_{index}"] = pd.Series([f"v{index}"] * len(frame), dtype="string")
    elif engine_name == "polars":
        frame = base.with_columns(*(pl.lit(f"v{index}").alias(f"text_{index}") for index in range(12)))
    else:
        extras = ", ".join(f"'v{index}' AS text_{index}" for index in range(12))
        frame = base.set_alias("base_source").project(f"*, {extras}")
    order = ["a", "b", "c", "region"] + [f"text_{index}" for index in range(12)]
    assert len(order) == 16
    engine = engine_for(engine_name)
    try:
        refs = _references(engine, frame)
        params = {
            "columns": [refs[name] for name in order],
            "delimiter": ",",
            "nullHandling": "emptyString",
            "newColumn": "all_text",
        }
        rows = _run((engine_name, lazy), "combineColumns", params, tmp_path, frame=frame)
    finally:
        engine.close()
    assert len(rows) == len(ROWS)
    assert rows[0][-1] == "a1,b1,c1,west,v0,v1,v2,v3,v4,v5,v6,v7,v8,v9,v10,v11"
