"""Window function contracts across Python engines."""

from __future__ import annotations

from datetime import date, datetime
from math import isnan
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
from openwrangler_runtime.engines.duckdb_engine import DuckDBSqlPlan
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import OperationError, validate_step

PART = {"id": "c:source:0", "name": "part"}
ORD = {"id": "c:source:1", "name": "ord"}
VALUE = {"id": "c:source:2", "name": "value"}
LABEL = {"id": "c:source:3", "name": "label"}


def _public(params: dict[str, Any]) -> dict[str, Any]:
    return validate_step({"id": "window", "kind": "windowFunction", "params": params})


def _refs(frame: Any, engine: Any) -> dict[str, dict[str, str]]:
    schema = engine.schema(frame)
    return {
        str(column["name"]): {"id": str(column["id"]), "name": str(column["name"])} for column in source_lineage(schema)
    }


def _binding_error(engine: Any, frame: Any, params: dict[str, Any]) -> str:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    public = validate_step({"id": "window", "kind": "windowFunction", "params": params})
    with pytest.raises(ColumnBindingError) as error:
        bind_step(public, schema, lineage)
    return str(error.value)


def _snapshot(engine_name: str, engine: Any, frame: Any) -> dict[str, list[Any]]:
    if engine_name == "pandas":
        result: dict[str, list[Any]] = {}
        for column in frame.columns:
            values: list[Any] = []
            for item in frame[column]:
                if pd.isna(item):
                    values.append(None)
                elif hasattr(item, "item"):
                    values.append(item.item())
                else:
                    values.append(item)
            result[str(column)] = values
        return result
    if engine_name == "polars":
        collected = frame.collect() if isinstance(frame, pl.LazyFrame) else frame
        return {
            str(column): [
                None if item is None or (isinstance(item, float) and isnan(item)) else item
                for item in collected[column].to_list()
            ]
            for column in collected.columns
        }
    with engine._tracked_connection() as connection:
        sql = frame.sql if isinstance(frame, DuckDBSqlPlan) else frame.sql_query()
        relation = connection.sql(f"SELECT * FROM ({sql}) AS ow")
        columns = list(relation.columns)
        rows = relation.fetchall()
    return {
        str(column): [
            None if item is None or (isinstance(item, float) and isnan(item)) else item for item in column_values
        ]
        for column, column_values in ((columns[index], [row[index] for row in rows]) for index in range(len(columns)))
    }


def _run_plan(
    engine_name: str,
    frame: Any,
    steps: list[dict[str, Any]],
    tmp_path: Path,
    *,
    lazy: bool = False,
) -> tuple[dict[str, list[Any]], dict[str, list[Any]], list[dict[str, Any]]]:
    engine = engine_for(engine_name)
    try:
        source = frame.lazy() if lazy else frame
        bound, live = bind_plan(engine, source, steps, engine_name)
        code = engine.compile_plan(bound)
        generated = execute_generated(engine, source, code, tmp_path)
        assert_same_result(engine, live, generated)
        assert_readable_python(code, bound)
        return _snapshot(engine_name, engine, live), _snapshot(engine_name, engine, generated), bound
    finally:
        engine.close()


def _assert_column(actual: list[Any], expected: list[Any], label: str) -> None:
    assert len(actual) == len(expected), label
    for index, (got, want) in enumerate(zip(actual, expected, strict=True)):
        if isinstance(want, float):
            assert got == pytest.approx(want), f"{label}[{index}]"
        else:
            assert got == want, f"{label}[{index}]"


def test_window_operation_validation_rejects_invalid_parameter_combinations() -> None:
    base = {"function": "row_number", "partitionBy": [], "orderBy": [], "newColumn": "window_value"}
    refs = [{"id": f"c:source:{index}", "name": f"column_{index}"} for index in range(9)]
    invalid: list[tuple[dict[str, Any], str]] = [
        ({**base, "function": "median"}, "not a supported window function"),
        ({**base, "column": VALUE}, "not used by row_number"),
        ({**base, "function": "lag"}, "required for lag"),
        ({**base, "function": "lag", "column": VALUE, "offset": 0}, "must be an integer"),
        ({**base, "function": "lag", "column": VALUE, "offset": 1_000_001}, "must be an integer"),
        ({**base, "function": "lag", "column": VALUE, "offset": True}, "must be an integer"),
        ({**base, "function": "lag", "column": VALUE, "offset": 1.5}, "must be an integer"),
        ({**base, "function": "cumsum", "column": VALUE, "offset": 1}, "only valid for lag and lead"),
        ({**base, "function": "rolling_mean", "column": VALUE}, "required for rolling_mean"),
        ({**base, "function": "rolling_mean", "column": VALUE, "window": 0}, "must be an integer"),
        ({**base, "function": "rolling_mean", "column": VALUE, "window": 1_000_001}, "must be an integer"),
        ({**base, "function": "rolling_mean", "column": VALUE, "window": True}, "must be an integer"),
        ({**base, "function": "lag", "column": VALUE, "window": 2}, "only valid for rolling_mean"),
        ({**base, "partitionBy": [PART, {**PART, "name": "renamed"}]}, "duplicate column identities"),
        (
            {
                **base,
                "orderBy": [
                    {"column": ORD, "direction": "asc", "nulls": "last"},
                    {"column": {**ORD, "name": "renamed"}, "direction": "desc", "nulls": "first"},
                ],
            },
            "duplicate column identities",
        ),
        ({**base, "partitionBy": refs}, "at most 8"),
        (
            {**base, "orderBy": [{"column": reference, "direction": "asc", "nulls": "last"} for reference in refs]},
            "at most 8",
        ),
        ({**base, "newColumn": ""}, "non-empty string"),
        ({**base, "newColumn": "__open_wrangler_internal_row_id_window"}, "reserved private row-identity prefix"),
    ]
    for params, pattern in invalid:
        with pytest.raises(OperationError, match=pattern):
            _public(params)


def test_window_binding_enforces_orderable_numeric_references_and_output_collisions() -> None:
    engine = engine_for("polars")
    frame = pl.DataFrame(
        {
            "part": ["a", "b"],
            "ord": [1, 2],
            "value": [1.5, 2.5],
            "label": ["x", "y"],
            "flag": [True, False],
            "day": [date(2024, 1, 2), date(2024, 1, 3)],
            "items": [[1], [2]],
        }
    )
    try:
        refs = _refs(frame, engine)
        assert "Window partitioning requires an orderable scalar column" in _binding_error(
            engine,
            frame,
            {"function": "row_number", "partitionBy": [refs["items"]], "orderBy": [], "newColumn": "out"},
        )
        assert "Window ordering requires an orderable scalar column" in _binding_error(
            engine,
            frame,
            {
                "function": "row_number",
                "partitionBy": [],
                "orderBy": [{"column": refs["items"], "direction": "asc", "nulls": "last"}],
                "newColumn": "out",
            },
        )
        assert "Lag and lead requires an orderable scalar column" in _binding_error(
            engine,
            frame,
            {"function": "lag", "partitionBy": [], "orderBy": [], "column": refs["items"], "newColumn": "out"},
        )
        for function in ["cumsum", "rolling_mean", "percent_of_group"]:
            params: dict[str, Any] = {
                "function": function,
                "partitionBy": [refs["part"]],
                "orderBy": [{"column": refs["ord"], "direction": "asc", "nulls": "last"}],
                "column": refs["label"],
                "newColumn": "out",
            }
            if function == "rolling_mean":
                params["window"] = 2
            assert "requires a numeric column" in _binding_error(engine, frame, params)
        assert "requires a numeric column" in _binding_error(
            engine,
            frame,
            {"function": "cummax", "partitionBy": [], "orderBy": [], "column": refs["flag"], "newColumn": "out"},
        )
        assert "collides with an existing column" in _binding_error(
            engine,
            frame,
            {"function": "row_number", "partitionBy": [], "orderBy": [], "newColumn": "label"},
        )
        lag = _public(
            {"function": "lag", "partitionBy": [refs["part"]], "orderBy": [], "column": refs["day"], "newColumn": "out"}
        )
        bound = bind_step(lag, engine.schema(frame), source_lineage(engine.schema(frame)))
        assert bound["params"]["column"]["name"] == "day"
    finally:
        engine.close()


def _shared_frame(engine_name: str) -> Any:
    parts = ["A", "A", "A", "A", "B", "B", "B"]
    orders = [1.0, 2.0, 2.0, None, 1.0, 3.0, None]
    values = [2.0, float("nan"), 4.0, 6.0, 1.0, None, 3.0]
    labels = ["a1", "a2", "a3", "a4", "b1", "b2", "b3"]
    if engine_name == "pandas":
        return pd.DataFrame({"part": parts, "ord": orders, "value": values, "label": labels})
    if engine_name == "polars":
        return pl.DataFrame(
            {"part": parts, "ord": orders, "value": values, "label": labels},
            strict=False,
        )
    return duckdb.sql(
        "SELECT * FROM (VALUES "
        "('A', 1.0, 2.0, 'a1'), ('A', 2.0, CAST('nan' AS DOUBLE), 'a2'), "
        "('A', 2.0, 4.0, 'a3'), ('A', NULL, 6.0, 'a4'), "
        "('B', 1.0, 1.0, 'b1'), ('B', 3.0, NULL, 'b2'), ('B', NULL, 3.0, 'b3')"
        ") t(part, ord, value, label)"
    )


def _all_function_steps(new_columns: dict[str, str] | None = None) -> list[dict[str, Any]]:
    names = new_columns or {
        "row_number": "row_number",
        "rank": "rank",
        "dense_rank": "dense_rank",
        "lag": "lag1",
        "lead": "lead2",
        "cumsum": "cumsum",
        "cummean": "cummean",
        "cummin": "cummin",
        "cummax": "cummax",
        "rolling_mean": "rolling_mean",
        "rolling_sum": "rolling_sum",
        "pct_change": "pct_change",
        "percent_of_group": "percent_of_group",
    }
    refs = {name: {"$column": name} for name in ("part", "ord", "value", "label")}
    order = [{"column": refs["ord"], "direction": "asc", "nulls": "last"}]
    steps: list[dict[str, Any]] = []
    for function in ("row_number", "rank", "dense_rank"):
        steps.append(
            {
                "kind": "windowFunction",
                "params": {
                    "function": function,
                    "partitionBy": [refs["part"]],
                    "orderBy": order,
                    "newColumn": names[function],
                },
            }
        )
    steps.append(
        {
            "kind": "windowFunction",
            "params": {
                "function": "lag",
                "partitionBy": [refs["part"]],
                "orderBy": order,
                "column": refs["label"],
                "newColumn": names["lag"],
            },
        }
    )
    steps.append(
        {
            "kind": "windowFunction",
            "params": {
                "function": "lead",
                "partitionBy": [refs["part"]],
                "orderBy": order,
                "column": refs["label"],
                "offset": 2,
                "newColumn": names["lead"],
            },
        }
    )
    for function in ("cumsum", "cummean", "cummin", "cummax", "pct_change", "percent_of_group"):
        steps.append(
            {
                "kind": "windowFunction",
                "params": {
                    "function": function,
                    "partitionBy": [refs["part"]],
                    "orderBy": order,
                    "column": refs["value"],
                    "newColumn": names[function],
                },
            }
        )
    for function in ("rolling_mean", "rolling_sum"):
        steps.append(
            {
                "kind": "windowFunction",
                "params": {
                    "function": function,
                    "partitionBy": [refs["part"]],
                    "orderBy": order,
                    "column": refs["value"],
                    "window": 2,
                    "newColumn": names[function],
                },
            }
        )
    return steps


@pytest.mark.parametrize(
    ("engine_name", "lazy"),
    [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)],
    ids=["pandas", "polars", "polars-lazy", "duckdb"],
)
def test_all_window_functions_match_expected_semantics_and_generated_code(
    engine_name: str, lazy: bool, tmp_path: Path
) -> None:
    expected = {
        "row_number": [1, 2, 3, 4, 1, 2, 3],
        "rank": [1, 2, 2, 4, 1, 2, 3],
        "dense_rank": [1, 2, 2, 3, 1, 2, 3],
        "lag1": [None, "a1", "a2", "a3", None, "b1", "b2"],
        "lead2": ["a3", "a4", None, None, "b3", None, None],
        "cumsum": [2.0, None, 6.0, 12.0, 1.0, None, 4.0],
        "cummean": [2.0, None, 3.0, 4.0, 1.0, None, 2.0],
        "cummin": [2.0, None, 2.0, 2.0, 1.0, None, 1.0],
        "cummax": [2.0, None, 4.0, 6.0, 1.0, None, 3.0],
        "rolling_mean": [2.0, 2.0, 4.0, 5.0, 1.0, 1.0, 3.0],
        "rolling_sum": [2.0, 2.0, 4.0, 10.0, 1.0, 1.0, 3.0],
        "pct_change": [None, None, None, 0.5, None, None, None],
        "percent_of_group": [
            16.666666666666668,
            None,
            33.333333333333336,
            50.0,
            25.0,
            None,
            75.0,
        ],
    }
    live, generated, _bound = _run_plan(
        engine_name, _shared_frame(engine_name), _all_function_steps(), tmp_path, lazy=lazy
    )
    assert list(live) == [
        "part",
        "ord",
        "value",
        "label",
        "row_number",
        "rank",
        "dense_rank",
        "lag1",
        "lead2",
        "cumsum",
        "cummean",
        "cummin",
        "cummax",
        "pct_change",
        "percent_of_group",
        "rolling_mean",
        "rolling_sum",
    ]
    for column, values in expected.items():
        _assert_column(live[column], values, f"{engine_name} {column}")
        assert generated[column] == live[column], f"{engine_name} generated {column}"


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "duckdb"])
def test_window_missing_partition_values_merge_and_empty_order_uses_input_order(
    engine_name: str, tmp_path: Path
) -> None:
    if engine_name == "pandas":
        frame: Any = pd.DataFrame(
            {"part": [1.0, float("nan"), None, 1.0], "ord": [1, 2, 3, 4], "value": [10.0, 20.0, 30.0, 40.0]}
        )
    elif engine_name == "polars":
        frame = pl.DataFrame(
            {"part": [1.0, float("nan"), None, 1.0], "ord": [1, 2, 3, 4], "value": [10.0, 20.0, 30.0, 40.0]},
            strict=False,
        )
    else:
        frame = duckdb.sql(
            "SELECT * FROM (VALUES "
            "(1.0, 1, 10.0), (CAST('nan' AS DOUBLE), 2, 20.0), (NULL, 3, 30.0), (1.0, 4, 40.0)"
            ") t(part, ord, value)"
        )
    refs = {name: {"$column": name} for name in ("part", "ord", "value")}
    order = [{"column": refs["ord"], "direction": "asc", "nulls": "last"}]
    steps: list[dict[str, Any]] = [
        {
            "kind": "windowFunction",
            "params": {"function": "row_number", "partitionBy": [refs["part"]], "orderBy": [], "newColumn": "rn"},
        },
        {
            "kind": "windowFunction",
            "params": {"function": "rank", "partitionBy": [refs["part"]], "orderBy": [], "newColumn": "rk"},
        },
        {
            "kind": "windowFunction",
            "params": {"function": "dense_rank", "partitionBy": [refs["part"]], "orderBy": [], "newColumn": "dr"},
        },
        {
            "kind": "windowFunction",
            "params": {
                "function": "cumsum",
                "partitionBy": [refs["part"]],
                "orderBy": order,
                "column": refs["value"],
                "newColumn": "cs",
            },
        },
    ]
    live, generated, _bound = _run_plan(engine_name, frame, steps, tmp_path)
    for column in ("rn", "rk", "dr", "cs"):
        assert generated[column] == live[column]
    _assert_column(live["rn"], [1, 1, 2, 2], f"{engine_name} row_number")
    _assert_column(live["rk"], [1, 1, 1, 1], f"{engine_name} rank")
    _assert_column(live["dr"], [1, 1, 1, 1], f"{engine_name} dense_rank")
    _assert_column(live["cs"], [10.0, 20.0, 50.0, 50.0], f"{engine_name} cumsum")


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "duckdb"])
def test_window_pct_change_handles_zero_and_desc_nulls_first(engine_name: str, tmp_path: Path) -> None:
    part = ["A", "A", "A", "A", "A", "B", "B"]
    values = [10.0, 5.0, 0.0, 2.0, None, 7.0, 14.0]
    if engine_name == "pandas":
        frame: Any = pd.DataFrame({"part": part, "value": values})
    elif engine_name == "polars":
        frame = pl.DataFrame({"part": part, "value": values}, strict=False)
    else:
        frame = duckdb.sql(
            "SELECT * FROM (VALUES ('A', 10.0), ('A', 5.0), ('A', 0.0), ('A', 2.0), "
            "('A', NULL), ('B', 7.0), ('B', 14.0)) t(part, value)"
        )
    refs = {name: {"$column": name} for name in ("part", "value")}
    steps = [
        {
            "kind": "windowFunction",
            "params": {
                "function": "pct_change",
                "partitionBy": [refs["part"]],
                "orderBy": [],
                "column": refs["value"],
                "newColumn": "pct",
            },
        },
        {
            "kind": "windowFunction",
            "params": {
                "function": "rank",
                "partitionBy": [],
                "orderBy": [{"column": refs["value"], "direction": "desc", "nulls": "first"}],
                "newColumn": "rk",
            },
        },
    ]
    live, generated, _bound = _run_plan(engine_name, frame, steps, tmp_path)
    _assert_column(live["pct"], [None, -0.5, -1.0, None, None, None, 1.0], f"{engine_name} pct_change")
    _assert_column(live["rk"], [3, 5, 7, 6, 1, 4, 2], f"{engine_name} rank")
    for column in ("pct", "rk"):
        assert generated[column] == live[column]


def _typed_frame(engine_name: str) -> Any:
    parts = ["a", "a", "a", "b", "b"]
    orders = [1, 2, 3, 1, 2]
    counts = [5, None, 2, 4, 7]
    labels = ["x", None, "y", "z", None]
    flags = [True, None, False, True, False]
    days = [date(2024, 1, 2), None, date(2024, 1, 4), date(2024, 2, 3), date(2024, 2, 4)]
    moments = [
        datetime(2024, 1, 2, 3, 4, 5),
        None,
        datetime(2024, 1, 4, 5, 6, 7),
        datetime(2024, 2, 3, 7, 8, 9),
        datetime(2024, 2, 4, 9, 10, 11),
    ]
    if engine_name == "pandas":
        return pd.DataFrame(
            {
                "part": parts,
                "ord": pd.Series(orders, dtype="int64"),
                "count": pd.Series(counts, dtype="Int64"),
                "label": labels,
                "flag": pd.Series(flags, dtype="boolean"),
                "day": pd.Series(days, dtype=object),
                "moment": pd.Series(moments, dtype="datetime64[us]"),
            }
        )
    if engine_name == "polars":
        return pl.DataFrame(
            {
                "part": parts,
                "ord": orders,
                "count": pl.Series(counts, dtype=pl.Int64),
                "label": labels,
                "flag": pl.Series(flags, dtype=pl.Boolean),
                "day": pl.Series(days, dtype=pl.Date),
                "moment": pl.Series(moments, dtype=pl.Datetime("us")),
            },
            strict=False,
        )
    return duckdb.sql(
        "SELECT * FROM (VALUES "
        "('a', 1, 5, 'x', TRUE, DATE '2024-01-02', TIMESTAMP '2024-01-02 03:04:05'), "
        "('a', 2, NULL, NULL, NULL, NULL, NULL), "
        "('a', 3, 2, 'y', FALSE, DATE '2024-01-04', TIMESTAMP '2024-01-04 05:06:07'), "
        "('b', 1, 4, 'z', TRUE, DATE '2024-02-03', TIMESTAMP '2024-02-03 07:08:09'), "
        "('b', 2, 7, NULL, FALSE, DATE '2024-02-04', TIMESTAMP '2024-02-04 09:10:11')"
        ") t(part, ord, count, label, flag, day, moment)"
    )


@pytest.mark.parametrize(
    ("engine_name", "lazy"),
    [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)],
    ids=["pandas", "polars", "polars-lazy", "duckdb"],
)
def test_window_lag_and_lead_preserve_source_types(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    refs = {name: {"$column": name} for name in ("part", "ord", "count", "label", "flag", "day", "moment")}
    order = [{"column": refs["ord"], "direction": "asc", "nulls": "last"}]
    steps = [
        {
            "kind": "windowFunction",
            "params": {
                "function": "lag",
                "partitionBy": [refs["part"]],
                "orderBy": order,
                "column": refs[column],
                "newColumn": f"{column}_lag",
            },
        }
        for column in ("count", "label", "flag", "day", "moment")
    ]
    steps.append(
        {
            "kind": "windowFunction",
            "params": {
                "function": "lead",
                "partitionBy": [refs["part"]],
                "orderBy": order,
                "column": refs["count"],
                "newColumn": "count_lead",
            },
        }
    )
    engine = engine_for(engine_name)
    try:
        frame = _typed_frame(engine_name)
        source = frame.lazy() if lazy else frame
        schema = engine.schema(source)
        source_types = {str(column["name"]): str(column["type"]) for column in schema}
        bound, live = bind_plan(engine, source, steps, engine_name)
        generated = execute_generated(engine, source, engine.compile_plan(bound), tmp_path)
        assert_same_result(engine, live, generated)
        output_schema = engine.schema(live)
        output_types = {str(column["name"]): str(column["type"]) for column in output_schema}
        for column in ("count", "label", "flag", "day", "moment"):
            assert output_types[f"{column}_lag"] == source_types[column]
        assert output_types["count_lead"] == source_types["count"]
        snapshot = _snapshot(engine_name, engine, live)
        _assert_column(snapshot["count_lag"], [None, 5, None, None, 4], f"{engine_name} count_lag")
        _assert_column(snapshot["count_lead"], [None, 2, None, 7, None], f"{engine_name} count_lead")
        _assert_column(snapshot["label_lag"], [None, "x", None, None, "z"], f"{engine_name} label_lag")
        _assert_column(snapshot["flag_lag"], [None, True, None, None, True], f"{engine_name} flag_lag")
        assert snapshot["day_lag"][0] is None and snapshot["day_lag"][1] == date(2024, 1, 2)
        assert snapshot["day_lag"][2] is None and snapshot["day_lag"][3] is None
        assert snapshot["day_lag"][4] == date(2024, 2, 3)
        assert snapshot["moment_lag"][0] is None and snapshot["moment_lag"][1] == datetime(2024, 1, 2, 3, 4, 5)
        assert snapshot["moment_lag"][4] == datetime(2024, 2, 3, 7, 8, 9)
    finally:
        engine.close()
