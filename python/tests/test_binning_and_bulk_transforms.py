from __future__ import annotations

from decimal import Decimal
from pathlib import Path
from typing import Any

import duckdb
import pandas as pd
import polars as pl
import pytest
from generated_code_test_support import (
    assert_readable_python,
    assert_same_result,
    bind_plan,
    engine_for,
    execute_generated,
)

from openwrangler_runtime._column_binding import ColumnBindingError, bind_step
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import OperationError, validate_step
from openwrangler_runtime.session import SessionManager


def bulk_frame(engine_name: str, *, lazy: bool = False) -> Any:
    rows = [
        (1.0, 10.0, " a ", " X"),
        (2.0, None, "B ", "y "),
        (None, 30.0, None, "Z"),
        (4.0, 40.0, "d", None),
    ]
    if engine_name == "pandas":
        return pd.DataFrame(
            {
                "low": pd.Series([row[0] for row in rows], dtype="float64"),
                "high": pd.Series([row[1] for row in rows], dtype="float64"),
                "text_a": pd.Series([row[2] for row in rows], dtype=object),
                "text_b": pd.Series([row[3] for row in rows], dtype=object),
            }
        )
    if engine_name == "polars":
        frame = pl.DataFrame(
            {
                "low": pl.Series([row[0] for row in rows], dtype=pl.Float64),
                "high": pl.Series([row[1] for row in rows], dtype=pl.Float64),
                "text_a": pl.Series([row[2] for row in rows], dtype=pl.String),
                "text_b": pl.Series([row[3] for row in rows], dtype=pl.String),
            }
        )
        return frame.lazy() if lazy else frame
    assert engine_name == "duckdb"
    return duckdb.sql(
        """
        SELECT * FROM (VALUES
          (1.0::DOUBLE, 10.0::DOUBLE, ' a ', ' X'),
          (2.0::DOUBLE, NULL::DOUBLE, 'B ', 'y '),
          (NULL::DOUBLE, 30.0::DOUBLE, NULL::VARCHAR, 'Z'),
          (4.0::DOUBLE, 40.0::DOUBLE, 'd', NULL::VARCHAR)
        ) AS source(low, high, text_a, text_b)
        """
    )


def edge_frame(engine_name: str) -> Any:
    decimals = [Decimal("1.00"), Decimal("2.50"), Decimal("2.50"), Decimal("-1.50"), None]
    floats = [1.5, float("nan"), float("inf"), None, -2.5]
    integers = [5, 5, None, 5, 5]
    floats_missing = [None, float("nan"), float("inf"), float("-inf"), None]
    if engine_name == "pandas":
        return pd.DataFrame(
            {
                "amount": pd.Series(decimals, dtype=object),
                "reading": pd.Series(floats, dtype="float64"),
                "constant": pd.Series(integers, dtype="Int64"),
                "empty": pd.Series(floats_missing, dtype="float64"),
            }
        )
    if engine_name == "polars":
        return pl.DataFrame(
            {
                "amount": pl.Series(decimals, dtype=pl.Decimal(18, 2)),
                "reading": pl.Series(floats, dtype=pl.Float64),
                "constant": pl.Series(integers, dtype=pl.Int64),
                "empty": pl.Series(floats_missing, dtype=pl.Float64),
            }
        )
    assert engine_name == "duckdb"
    return duckdb.sql(
        """
        SELECT * FROM (VALUES
          (1.00::DECIMAL(18, 2), 1.5::DOUBLE, 5::BIGINT, NULL::DOUBLE),
          (2.50::DECIMAL(18, 2), 'nan'::DOUBLE, 5::BIGINT, 'nan'::DOUBLE),
          (2.50::DECIMAL(18, 2), 'inf'::DOUBLE, NULL::BIGINT, 'inf'::DOUBLE),
          (-1.50::DECIMAL(18, 2), NULL::DOUBLE, 5::BIGINT, '-inf'::DOUBLE),
          (NULL::DECIMAL(18, 2), -2.5::DOUBLE, 5::BIGINT, NULL::DOUBLE)
        ) AS source(amount, reading, constant, empty)
        """
    )


def column_values(engine: Any, result: Any, name: str) -> list[Any]:
    if engine.__class__.__name__ == "PandasEngine":
        values = result[name].tolist()
    elif engine.__class__.__name__ == "PolarsEngine":
        eager = result.collect() if isinstance(result, pl.LazyFrame) else result
        values = eager[name].to_list()
    else:
        rows = (
            result.fetchall()
            if isinstance(result, duckdb.DuckDBPyRelation)
            else engine._terminal_rows(result, "SELECT * FROM ow")
        )
        columns = list(result.columns) if isinstance(result, duckdb.DuckDBPyRelation) else engine._columns(result)
        position = columns.index(name)
        values = [row[position] for row in rows]
    return [
        None if value is None or value is pd.NA or (isinstance(value, float) and pd.isna(value)) else value
        for value in values
    ]


def bulk_steps() -> list[dict[str, Any]]:
    return [
        {
            "kind": "binColumn",
            "params": {
                "column": {"$column": "low"},
                "method": "equalWidth",
                "binCount": 2,
                "newColumn": "low_equal",
            },
        },
        {
            "kind": "binColumn",
            "params": {
                "column": {"$column": "high"},
                "method": "quantile",
                "quantile": "quartiles",
                "newColumn": "high_quartile",
            },
        },
        {
            "kind": "binColumn",
            "params": {
                "column": {"$column": "low"},
                "method": "custom",
                "thresholds": [1.5, 3],
                "newColumn": "low_custom",
            },
        },
        {
            "kind": "stripText",
            "params": {"columns": [{"$column": "text_a"}, {"$column": "text_b"}]},
        },
        {
            "kind": "capitalizeText",
            "params": {"columns": [{"$column": "text_a"}, {"$column": "text_b"}]},
        },
        {
            "kind": "upperText",
            "params": {"columns": [{"$column": "text_a"}], "newColumn": "text_a_upper"},
        },
        {
            "kind": "fillMissingValues",
            "params": {
                "columns": [{"$column": "low"}, {"$column": "high"}],
                "replacement": {"kind": "float", "value": "0"},
            },
        },
        {
            "kind": "roundNumber",
            "params": {"columns": [{"$column": "low"}, {"$column": "high"}], "decimals": 0},
        },
        {
            "kind": "castColumn",
            "params": {"columns": [{"$column": "low"}, {"$column": "high"}], "dtype": "integer"},
        },
    ]


@pytest.mark.parametrize(
    ("engine_name", "lazy"),
    [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)],
    ids=["pandas", "polars-eager", "polars-lazy", "duckdb"],
)
def test_bulk_transforms_and_binning_match_live_and_generated_code(
    engine_name: str, lazy: bool, tmp_path: Path
) -> None:
    engine = engine_for(engine_name)
    frame = bulk_frame(engine_name, lazy=lazy)
    try:
        steps = bulk_steps()
        bound_steps, live = bind_plan(engine, frame, steps, engine_name)
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps)
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        assert column_values(engine, live, "low_equal") == [1, 1, None, 2]
        assert column_values(engine, live, "high_quartile") == [1, None, 2, 4]
        assert column_values(engine, live, "low_custom") == [1, 2, None, 3]
        assert column_values(engine, live, "text_a") == ["A", "B", None, "D"]
        assert column_values(engine, live, "text_b") == ["X", "Y", "Z", None]
        assert column_values(engine, live, "text_a_upper") == ["A", "B", None, "D"]
        assert column_values(engine, live, "low") == [1, 2, 0, 4]
        assert column_values(engine, live, "high") == [10, 0, 30, 40]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("engine_name", "lazy"),
    [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)],
    ids=["pandas", "polars-eager", "polars-lazy", "duckdb"],
)
def test_binning_handles_missing_constant_nonfinite_and_exact_decimal_values(
    engine_name: str, lazy: bool, tmp_path: Path
) -> None:
    engine = engine_for(engine_name)
    frame = edge_frame(engine_name)
    if engine_name == "polars" and lazy:
        frame = frame.lazy()
    steps = [
        {
            "kind": "binColumn",
            "params": {
                "column": {"$column": "amount"},
                "method": "custom",
                "thresholds": [2.5],
                "newColumn": "amount_bin",
            },
        },
        {
            "kind": "binColumn",
            "params": {
                "column": {"$column": "reading"},
                "method": "equalWidth",
                "binCount": 3,
                "newColumn": "reading_bin",
            },
        },
        {
            "kind": "binColumn",
            "params": {
                "column": {"$column": "constant"},
                "method": "equalWidth",
                "binCount": 4,
                "newColumn": "constant_bin",
            },
        },
        {
            "kind": "binColumn",
            "params": {
                "column": {"$column": "empty"},
                "method": "quantile",
                "quantile": "quartiles",
                "newColumn": "empty_bin",
            },
        },
    ]
    try:
        bound_steps, live = bind_plan(engine, frame, steps, engine_name)
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps)
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        assert column_values(engine, live, "amount_bin") == [1, 1, 1, 1, None]
        # reading range is -2.5 to 1.5: cuts -1.166..., 0.166...; NaN and infinity are missing.
        reading_bins = column_values(engine, live, "reading_bin")
        assert reading_bins == [3, None, None, None, 1]
        assert column_values(engine, live, "constant_bin") == [1, 1, None, 1, 1]
        assert column_values(engine, live, "empty_bin") == [None, None, None, None, None]
    finally:
        engine.close()


def test_bulk_validation_keeps_legacy_and_multi_column_shapes_exclusive() -> None:
    reference = {"id": "c:source:0", "name": "value"}
    validate_step({"id": "s1", "kind": "stripText", "params": {"column": reference}})
    validate_step({"id": "s2", "kind": "stripText", "params": {"columns": [reference]}})
    errors = [
        ({"column": reference, "columns": [reference]}, "exactly one of column or columns"),
        ({}, "exactly one of column or columns"),
        ({"columns": []}, "non-empty array of column references"),
        ({"columns": [reference, reference]}, "duplicate column identities"),
    ]
    for params, message in errors:
        with pytest.raises(OperationError, match=message):
            validate_step({"id": "invalid", "kind": "stripText", "params": params})
    with pytest.raises(OperationError, match="newColumn is only allowed when one column is selected"):
        validate_step(
            {
                "id": "invalid",
                "kind": "roundNumber",
                "params": {"columns": [reference, {"id": "c:source:1", "name": "other"}], "newColumn": "x"},
            }
        )
    with pytest.raises(OperationError, match="requires exactly one of column or columns"):
        validate_step(
            {
                "id": "invalid",
                "kind": "fillMissingValues",
                "params": {"columns": [reference], "column": reference, "replacement": {"kind": "median"}},
            }
        )


@pytest.mark.parametrize(
    ("params", "message"),
    [
        ({"column": {"id": "c:0", "name": "a"}, "method": "bogus", "newColumn": "x"}, "method must be"),
        ({"column": {"id": "c:0", "name": "a"}, "method": "equalWidth", "newColumn": "x"}, "requires binCount"),
        (
            {"column": {"id": "c:0", "name": "a"}, "method": "equalWidth", "binCount": 1, "newColumn": "x"},
            "integer from 2 to 64",
        ),
        (
            {
                "column": {"id": "c:0", "name": "a"},
                "method": "equalWidth",
                "binCount": 2,
                "quantile": "quartiles",
                "newColumn": "x",
            },
            "no quantile or thresholds",
        ),
        (
            {"column": {"id": "c:0", "name": "a"}, "method": "quantile", "quantile": "quintiles", "newColumn": "x"},
            "quartiles or deciles",
        ),
        (
            {"column": {"id": "c:0", "name": "a"}, "method": "custom", "thresholds": [], "newColumn": "x"},
            "between 1 and 64",
        ),
        (
            {"column": {"id": "c:0", "name": "a"}, "method": "custom", "thresholds": [2, 2], "newColumn": "x"},
            "strictly ascending",
        ),
        (
            {"column": {"id": "c:0", "name": "a"}, "method": "custom", "thresholds": [float("inf")], "newColumn": "x"},
            "finite numeric",
        ),
    ],
)
def test_bin_column_validation_rejects_invalid_method_parameters(params: dict[str, Any], message: str) -> None:
    with pytest.raises(OperationError, match=message):
        validate_step({"id": "bin", "kind": "binColumn", "params": params})


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "duckdb"])
def test_binning_rejects_non_numeric_columns(engine_name: str) -> None:
    engine = engine_for(engine_name)
    frame = pl.DataFrame({"text": ["a", "b"]}) if engine_name == "polars" else pd.DataFrame({"text": ["a", "b"]})
    if engine_name == "duckdb":
        frame = duckdb.sql("SELECT 'a' AS text UNION ALL SELECT 'b'")
    try:
        schema = engine.schema(frame)
        lineage = source_lineage(schema)
        step = validate_step(
            {
                "id": "bin",
                "kind": "binColumn",
                "params": {
                    "column": lineage[0],
                    "method": "equalWidth",
                    "binCount": 2,
                    "newColumn": "text_bin",
                },
            }
        )
        with pytest.raises(ColumnBindingError, match="numeric"):
            bind_step(step, schema, lineage)
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_session_preview_reports_bounded_remaining_missing_for_multi_target_fill(tmp_path, backend) -> None:
    path = tmp_path / f"bulk-fill-{backend}.csv"
    path.write_text(
        "x,a,b\n1.0,,10.0\n2.0,2.0,20.0\n3.0,,\n4.0,4.0,40.0\n",
        encoding="utf-8",
    )
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend=backend,
        page_size=10,
    )
    session_id = opened["metadata"]["sessionId"]
    preview = manager.preview_step(
        session_id,
        0,
        {
            "id": "bulk-interpolate",
            "kind": "fillMissingValues",
            "params": {
                "columns": [
                    {"id": "c:source:1", "name": "a"},
                    {"id": "c:source:2", "name": "b"},
                ],
                "replacement": {
                    "kind": "linearInterpolation",
                    "coordinate": {"id": "c:source:0", "name": "x"},
                },
            },
        },
        0,
        10,
    )
    assert preview["metadata"]["draftStep"]["kind"] == "fillMissingValues"
    assert preview["remainingMissingCells"] == 1
    assert preview["remainingMissingCells"] <= preview["metadata"]["shape"]["rows"]
    discarded = manager.discard_draft(session_id, 1, 0, 10)
    assert discarded["metadata"]["steps"] == []

    explicit = manager.preview_step(
        session_id,
        discarded["revision"],
        {
            "id": "bulk-fill-explicit",
            "kind": "fillMissingValues",
            "params": {
                "columns": [
                    {"id": "c:source:1", "name": "a"},
                    {"id": "c:source:2", "name": "b"},
                ],
                "replacement": {"kind": "float", "value": "0"},
            },
        },
        0,
        10,
    )
    assert explicit["remainingMissingCells"] == 0
