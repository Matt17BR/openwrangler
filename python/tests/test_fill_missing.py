from __future__ import annotations

import ast
import sys
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from math import isnan
from numbers import Integral
from pathlib import Path
from typing import Any, cast

import duckdb
import pandas as pd
import polars as pl
import pyarrow as pa
import pytest
from polars.testing import assert_frame_equal

from openwrangler_runtime.engines import DuckDBEngine, EngineError, PandasEngine, PolarsEngine
from openwrangler_runtime.engines.duckdb_engine import DuckDBSqlPlan
from openwrangler_runtime.session import SessionManager


def bound_ref(identifier: str, name: str, position: int) -> dict[str, str | int]:
    return {"id": identifier, "name": name, "position": position}


@pytest.mark.parametrize("statistic", ["mean", "median", "mostFrequent"])
@pytest.mark.parametrize("fill_kind", ["zero", "missing", "fractional"])
@pytest.mark.parametrize("two_keys", [False, True])
def test_pandas_grouped_fill_keeps_exact_sparse_integer_partitions(
    statistic: str, fill_kind: str, two_keys: bool
) -> None:
    import warnings

    import numpy as np

    dtype = "string" if statistic == "mostFrequent" else "Float64" if statistic == "mean" else "Int64"
    donors = ["a", "b", "c", "d"] if statistic == "mostFrequent" else [10, 20, 30, 40]
    fill = 1.5 if fill_kind == "fractional" else float("nan") if fill_kind == "missing" else 0
    values = [fill, fill, 1, 1, 2**64 - 1, 2**64 - 1, 2**64 - 2, 2**64 - 2]
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", FutureWarning)
        try:
            key = pd.Series(np.array(values, dtype=object), dtype=pd.SparseDtype("uint64", fill))
        except ValueError as error:
            assert fill_kind == "fractional"
            assert "fill_value must be a valid value" in str(error)
            return
    assert all(
        issubclass(item.category, FutureWarning) and "arbitrary scalar fill_value" in str(item.message)
        for item in caught
    )
    source = pd.DataFrame(
        {
            "value": pd.Series([item for donor in donors for item in (donor, None)], dtype=dtype),
            "key": key,
        }
    )
    keys = [{"id": "c:source:1", "name": "key"}]
    if two_keys:
        source["partition"] = pd.Series([None, None, "a", "a", "a", "a", "a", "a"], dtype="string")
        keys.append({"id": "c:source:2", "name": "partition"})
    source.index = pd.MultiIndex.from_tuples([("source", i % 2) for i in range(len(source))])
    source.attrs["source"] = "preserved"
    expected = pd.Series([donor for donor in donors for _ in range(2)], index=source.index, name="value", dtype=dtype)
    for result in _pandas_fill_public_outputs(
        source, {"kind": "groupedStatistic", "statistic": statistic, "keys": keys}
    ):
        pd.testing.assert_series_equal(result["value"], expected)
        assert result.attrs == source.attrs


def fill_step(
    column: dict[str, str | int],
    replacement: dict[str, Any],
    *,
    step_id: str = "fill",
) -> dict[str, Any]:
    return {
        "id": step_id,
        "kind": "fillMissingValues",
        "params": {"column": column, "replacement": replacement},
    }


@pytest.fixture(params=["pandas", "polars", "duckdb"])
def engine_and_frame(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch):
    if request.param == "pandas":
        engine = PandasEngine()
        frame = pd.DataFrame(
            {
                "value": [1.0, None, float("nan"), 5.0],
                "label": ["a", None, "b", None],
            }
        )
    elif request.param == "polars":
        monkeypatch.setattr(
            pl.DataFrame,
            "to_pandas",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
            raising=False,
        )
        engine = PolarsEngine()
        frame = pl.DataFrame(
            {
                "value": [1.0, None, float("nan"), 5.0],
                "label": ["a", None, "b", None],
            }
        )
    else:
        engine = DuckDBEngine()
        frame = duckdb.sql(
            """
            SELECT * FROM (VALUES
                (1.0::DOUBLE, 'a'::VARCHAR),
                (NULL::DOUBLE, NULL::VARCHAR),
                ('NaN'::DOUBLE, 'b'::VARCHAR),
                (5.0::DOUBLE, NULL::VARCHAR)
            ) AS source("value", "label")
            """
        )

    try:
        yield engine, frame
    finally:
        engine.close()


def rows(frame: Any) -> list[tuple[Any, ...]]:
    if isinstance(frame, pd.DataFrame):
        return list(frame.itertuples(index=False, name=None))
    if isinstance(frame, pl.LazyFrame):
        frame = frame.collect()
    if isinstance(frame, pl.DataFrame):
        return frame.rows()
    if isinstance(frame, DuckDBSqlPlan):
        connection = duckdb.connect(
            config={
                "autoinstall_known_extensions": False,
                "autoload_known_extensions": False,
                "enable_external_file_cache": False,
            }
        )
        try:
            if frame.checkpoint is not None:
                frame.checkpoint.attach(connection)
            return list(connection.execute(frame.sql).fetchall())
        finally:
            connection.close()
    return list(frame.fetchall())


def normalized_rows(frame: Any) -> list[tuple[Any, ...]]:
    def normalize(value: Any) -> Any:
        if value is None or value is pd.NA or value is pd.NaT:
            return None
        return None if isinstance(value, float) and isnan(value) else value

    return [tuple(normalize(value) for value in row) for row in rows(frame)]


def first_column_type(frame: Any) -> str:
    if isinstance(frame, pd.DataFrame):
        return str(frame.dtypes.iloc[0])
    if isinstance(frame, pl.LazyFrame):
        schema = frame.collect_schema()
        return str(schema[schema.names()[0]])
    if isinstance(frame, pl.DataFrame):
        return str(frame.dtypes[0])
    return str(frame.types[0])


def execute_generated(engine: Any, frame: Any, plan: list[dict[str, Any]]) -> Any:
    namespace: dict[str, Any] = {}
    code = engine.compile_plan(plan)
    assert "openwrangler_runtime" not in code
    exec(compile(code, "<generated-fill-plan>", "exec"), namespace, namespace)
    return namespace["clean_data"](frame)


def float_frame(engine: Any, values: list[float | None]) -> Any:
    if isinstance(engine, PandasEngine):
        return pd.DataFrame({"value": pd.Series(values, dtype="float64")})
    if isinstance(engine, PolarsEngine):
        return pl.DataFrame({"value": pl.Series(values, dtype=pl.Float64)})

    def literal(value: float | None) -> str:
        if value is None:
            return "NULL::DOUBLE"
        if isnan(value):
            return "'NaN'::DOUBLE"
        if value == float("inf"):
            return "'Infinity'::DOUBLE"
        if value == float("-inf"):
            return "'-Infinity'::DOUBLE"
        return f"{value!r}::DOUBLE"

    rows_sql = ", ".join(f"({literal(value)})" for value in values)
    return duckdb.sql(f'SELECT * FROM (VALUES {rows_sql}) AS source("value")')


def schema_column(metadata: dict[str, Any], name: str) -> dict[str, Any]:
    return next(column for column in metadata["schema"] if column["name"] == name)


_DIRECTIONAL_SOURCE = [
    (4, 0, 4, 20.0),
    (0, 0, 0, None),
    (8, 1, 3, 30.0),
    (3, 0, 3, float("nan")),
    (6, 1, 1, None),
    (1, 0, 1, 10.0),
    (9, 1, 4, None),
    (2, 0, 2, None),
    (7, 1, 2, float("nan")),
    (5, 1, 0, None),
]


def directional_frame(engine: Any) -> Any:
    columns = ["row", "priority", "sequence", "value"]
    if isinstance(engine, PandasEngine):
        return pd.DataFrame(_DIRECTIONAL_SOURCE, columns=pd.Index(columns))
    if isinstance(engine, PolarsEngine):
        return pl.DataFrame(_DIRECTIONAL_SOURCE, schema=columns, orient="row")

    def value_sql(value: float | None) -> str:
        if value is None:
            return "NULL::DOUBLE"
        if isnan(value):
            return "'NaN'::DOUBLE"
        return f"{value!r}::DOUBLE"

    values = ", ".join(
        f"({row}::INTEGER, {priority}::INTEGER, {sequence}::INTEGER, {value_sql(value)})"
        for row, priority, sequence, value in _DIRECTIONAL_SOURCE
    )
    return duckdb.sql(f'SELECT * FROM (VALUES {values}) AS source("row", "priority", "sequence", "value")')


def directional_step(direction: str, max_gap: int | None = 2) -> dict[str, Any]:
    replacement: dict[str, Any] = {
        "kind": "directional",
        "direction": direction,
        "orderBy": [
            {
                "column": bound_ref("c:source:1", "priority", 1),
                "direction": "asc",
                "nulls": "last",
            },
            {
                "column": bound_ref("c:source:2", "sequence", 2),
                "direction": "asc",
                "nulls": "last",
            },
        ],
    }
    if max_gap is not None:
        replacement["maxGap"] = max_gap
    return fill_step(bound_ref("c:source:3", "value", 3), replacement, step_id=f"{direction}-fill")


def grouped_step(statistic: str, target_position: int, keys: list[tuple[int, str]]) -> dict[str, Any]:
    return fill_step(
        bound_ref(f"c:source:{target_position}", "value", target_position),
        {
            "kind": "groupedStatistic",
            "statistic": statistic,
            "keys": [bound_ref(f"c:source:{position}", name, position) for position, name in keys],
        },
        step_id=f"grouped-{statistic}",
    )


def grouped_float_frame(engine: Any) -> Any:
    values = [
        ("x", 1.0, 1.0),
        ("x", 1.0, None),
        ("x", 1.0, 3.0),
        ("y", None, float("inf")),
        ("y", float("nan"), float("-inf")),
        ("y", None, None),
        ("z", 2.0, None),
        ("w", 3.0, float("inf")),
        ("w", 3.0, None),
    ]
    if isinstance(engine, PandasEngine):
        return pd.DataFrame(values, columns=pd.Index(["group", "bucket", "value"]))
    if isinstance(engine, PolarsEngine):
        return pl.DataFrame(values, schema=["group", "bucket", "value"], orient="row").lazy()
    sql_values = ", ".join(
        "("
        + ", ".join(
            "NULL"
            if value is None
            else "'NaN'::DOUBLE"
            if isinstance(value, float) and isnan(value)
            else "'Infinity'::DOUBLE"
            if value == float("inf")
            else "'-Infinity'::DOUBLE"
            if value == float("-inf")
            else repr(value)
            for value in row
        )
        + ")"
        for row in values
    )
    return duckdb.sql(f'SELECT * FROM (VALUES {sql_values}) AS source("group", "bucket", "value")')


def grouped_string_frame(engine: Any) -> Any:
    values = [
        ("x", "A"),
        ("x", "A"),
        ("x", "a"),
        ("x", None),
        ("y", "C"),
        ("y", "D"),
        ("y", None),
        ("z", None),
    ]
    if isinstance(engine, PandasEngine):
        return pd.DataFrame(values, columns=pd.Index(["group", "value"]))
    if isinstance(engine, PolarsEngine):
        return pl.DataFrame(values, schema=["group", "value"], orient="row").lazy()
    sql_values = ", ".join(f"({group!r}, {('NULL' if value is None else repr(value))})" for group, value in values)
    return duckdb.sql(f'SELECT * FROM (VALUES {sql_values}) AS source("group", "value")')


def grouped_exact_median_frame(engine: Any, kind: str, *, exact: bool) -> Any:
    lower = 1 if kind == "integer" else Decimal("1.25")
    upper = (3 if exact else 2) if kind == "integer" else Decimal("1.27" if exact else "1.26")
    # The y group has an inexact median but no missing cell, so it must not
    # make an otherwise valid preview fail.
    untouched_upper = 2 if kind == "integer" else Decimal("1.26")
    values = [("x", lower), ("x", None), ("x", upper), ("y", lower), ("y", untouched_upper)]
    if isinstance(engine, PandasEngine):
        dtype = "Int64" if kind == "integer" else pd.ArrowDtype(pa.decimal128(38, 2))
        return pd.DataFrame(
            {
                "group": [group for group, _value in values],
                "value": pd.Series([value for _group, value in values], dtype=dtype),
            }
        )
    if isinstance(engine, PolarsEngine):
        dtype = pl.Int64 if kind == "integer" else pl.Decimal(38, 2)
        return pl.DataFrame(
            {
                "group": [group for group, _value in values],
                "value": pl.Series([value for _group, value in values], dtype=dtype),
            }
        ).lazy()
    raw_type = "BIGINT" if kind == "integer" else "DECIMAL(38, 2)"
    sql_values = ", ".join(
        f"({group!r}, {('NULL' if value is None else repr(str(value)) if kind == 'decimal' else value)}::{raw_type})"
        for group, value in values
    )
    return duckdb.sql(f'SELECT * FROM (VALUES {sql_values}) AS source("group", "value")')


def test_grouped_mean_uses_exact_multi_keys_and_leaves_undefined_groups_missing(engine_and_frame) -> None:
    engine, _unused = engine_and_frame
    source = grouped_float_frame(engine)
    operation = grouped_step("mean", 2, [(0, "group"), (1, "bucket")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        ("x", 1.0, 1.0),
        ("x", 1.0, 2.0),
        ("x", 1.0, 3.0),
        ("y", None, float("inf")),
        ("y", None, float("-inf")),
        ("y", None, None),
        ("z", 2.0, None),
        ("w", 3.0, float("inf")),
        ("w", 3.0, float("inf")),
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected
    if isinstance(engine, PolarsEngine):
        assert isinstance(live, pl.LazyFrame)
        assert isinstance(generated, pl.LazyFrame)


def test_grouped_mean_treats_target_nan_and_null_as_the_same_missing_value(engine_and_frame) -> None:
    engine, _unused = engine_and_frame
    values = [
        ("fill", 1.0),
        ("fill", float("nan")),
        ("fill", None),
        ("fill", 3.0),
        ("undefined", float("-inf")),
        ("undefined", float("nan")),
        ("undefined", None),
        ("undefined", float("inf")),
    ]
    if isinstance(engine, PandasEngine):
        source = pd.DataFrame(values, columns=pd.Index(["group", "value"]))
    elif isinstance(engine, PolarsEngine):
        source = pl.DataFrame(values, schema=["group", "value"], orient="row").lazy()
    else:
        source = duckdb.sql(
            "SELECT * FROM (VALUES ('fill', 1.0::DOUBLE), ('fill', 'NaN'::DOUBLE), "
            "('fill', NULL::DOUBLE), ('fill', 3.0::DOUBLE), "
            "('undefined', '-Infinity'::DOUBLE), ('undefined', 'NaN'::DOUBLE), "
            "('undefined', NULL::DOUBLE), ('undefined', 'Infinity'::DOUBLE)) "
            'AS source("group", "value")'
        )
    operation = grouped_step("mean", 1, [(0, "group")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        ("fill", 1.0),
        ("fill", 2.0),
        ("fill", 2.0),
        ("fill", 3.0),
        ("undefined", float("-inf")),
        ("undefined", None),
        ("undefined", None),
        ("undefined", float("inf")),
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


def test_grouped_most_frequent_is_case_sensitive_and_does_not_break_ties(engine_and_frame) -> None:
    engine, _unused = engine_and_frame
    source = grouped_string_frame(engine)
    operation = grouped_step("mostFrequent", 1, [(0, "group")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        ("x", "A"),
        ("x", "A"),
        ("x", "a"),
        ("x", "A"),
        ("y", "C"),
        ("y", "D"),
        ("y", None),
        ("z", None),
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


@pytest.mark.parametrize("target_kind", ["categorical", "boolean"])
def test_grouped_most_frequent_preserves_categorical_and_boolean_types(engine_and_frame, target_kind: str) -> None:
    engine, _unused = engine_and_frame
    raw_values: list[Any] = ["a", "a", "b", None] if target_kind == "categorical" else [True, True, False, None]
    expected_fill = "a" if target_kind == "categorical" else True
    sources: list[Any]
    if isinstance(engine, PandasEngine):
        dtype = "category" if target_kind == "categorical" else "boolean"
        sources = [pd.DataFrame({"group": ["x"] * 4, "value": pd.Series(raw_values, dtype=dtype)})]
    elif isinstance(engine, PolarsEngine):
        dtypes = [pl.Categorical, pl.Enum(["a", "b"])] if target_kind == "categorical" else [pl.Boolean]
        sources = [
            pl.DataFrame({"group": ["x"] * 4, "value": pl.Series(raw_values, dtype=dtype)}).lazy() for dtype in dtypes
        ]
    else:
        raw_type = "ENUM('a', 'b')" if target_kind == "categorical" else "BOOLEAN"
        literals = [
            "NULL" if value is None else repr(value) if isinstance(value, str) else str(value).upper()
            for value in raw_values
        ]
        sources = [
            duckdb.sql(
                "SELECT * FROM (VALUES "
                + ", ".join(f"('x', {literal}::{raw_type})" for literal in literals)
                + ') AS source("group", "value")'
            )
        ]

    operation = grouped_step("mostFrequent", 1, [(0, "group")])
    for source in sources:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert normalized_rows(live)[-1] == ("x", expected_fill)
        assert normalized_rows(generated)[-1] == ("x", expected_fill)
        if isinstance(engine, PandasEngine):
            if target_kind == "categorical":
                assert isinstance(live.dtypes.iloc[1], pd.CategoricalDtype)
                assert isinstance(generated.dtypes.iloc[1], pd.CategoricalDtype)
            else:
                assert str(live.dtypes.iloc[1]) == "boolean"
                assert str(generated.dtypes.iloc[1]) == "boolean"
        elif isinstance(engine, PolarsEngine):
            assert live.collect_schema()["value"] == source.collect_schema()["value"]
            assert generated.collect_schema()["value"] == source.collect_schema()["value"]
        else:
            assert str(live.types[1]) == str(source.types[1])
            assert str(generated.types[1]) == str(source.types[1])


def test_grouped_float_median_leaves_an_undefined_infinite_midpoint_missing(engine_and_frame) -> None:
    engine, _unused = engine_and_frame
    values = [("x", float("-inf")), ("x", None), ("x", float("inf"))]
    if isinstance(engine, PandasEngine):
        source = pd.DataFrame(values, columns=pd.Index(["group", "value"]))
    elif isinstance(engine, PolarsEngine):
        source = pl.DataFrame(values, schema=["group", "value"], orient="row").lazy()
    else:
        source = duckdb.sql(
            "SELECT * FROM (VALUES ('x', '-Infinity'::DOUBLE), ('x', NULL::DOUBLE), "
            "('x', 'Infinity'::DOUBLE)) AS source(\"group\", \"value\")"
        )
    operation = grouped_step("median", 1, [(0, "group")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    assert normalized_rows(live) == [("x", float("-inf")), ("x", None), ("x", float("inf"))]
    assert normalized_rows(generated) == [("x", float("-inf")), ("x", None), ("x", float("inf"))]


def test_grouped_float_median_avoids_opposite_sign_overflow(engine_and_frame) -> None:
    engine, _unused = engine_and_frame
    values = [("x", -1e308), ("x", None), ("x", 1e308)]
    if isinstance(engine, PandasEngine):
        source = pd.DataFrame(values, columns=pd.Index(["group", "value"]))
    elif isinstance(engine, PolarsEngine):
        source = pl.DataFrame(values, schema=["group", "value"], orient="row").lazy()
    else:
        source = duckdb.sql(
            "SELECT * FROM (VALUES ('x', -1e308::DOUBLE), ('x', NULL::DOUBLE), "
            '(\'x\', 1e308::DOUBLE)) AS source("group", "value")'
        )
    operation = grouped_step("median", 1, [(0, "group")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    assert normalized_rows(live)[1] == ("x", 0.0)
    assert normalized_rows(generated)[1] == ("x", 0.0)


@pytest.mark.parametrize("kind", ["integer", "decimal"])
def test_grouped_median_preserves_exact_target_type_or_fails_before_filling(engine_and_frame, kind: str) -> None:
    engine, _unused = engine_and_frame
    operation = grouped_step("median", 1, [(0, "group")])
    exact_source = grouped_exact_median_frame(engine, kind, exact=True)
    inexact_source = grouped_exact_median_frame(engine, kind, exact=False)

    live = engine.apply_transform(exact_source, operation)
    generated = execute_generated(engine, exact_source, [operation])
    expected = 2 if kind == "integer" else Decimal("1.26")
    assert normalized_rows(live)[1] == ("x", expected)
    assert normalized_rows(generated)[1] == ("x", expected)

    with pytest.raises((EngineError, ValueError, duckdb.Error), match="fractional|represented exactly|scale"):
        normalized_rows(engine.apply_transform(inexact_source, operation))
    with pytest.raises((EngineError, ValueError, duckdb.Error), match="fractional|represented exactly|scale"):
        normalized_rows(execute_generated(engine, inexact_source, [operation]))


def test_pandas_grouped_mode_distinguishes_boolean_and_integer_object_values() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "group": ["x", "x", "x"],
            "value": pd.Series([1, True, None], dtype=object),
        }
    )
    operation = grouped_step("mostFrequent", 1, [(0, "group")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    assert normalized_rows(live) == [("x", 1), ("x", True), ("x", None)]
    assert normalized_rows(generated) == normalized_rows(live)


def test_pandas_grouped_fill_rejects_unhashable_mixed_object_keys_clearly() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "group": pd.Series(["x", ["x"], "x"], dtype=object),
            "value": [1.0, None, 3.0],
        }
    )
    operation = grouped_step("mean", 1, [(0, "group")])

    with pytest.raises(EngineError, match="scalar Pandas group keys"):
        engine.apply_transform(source, operation)
    with pytest.raises(ValueError, match="scalar Pandas group keys"):
        execute_generated(engine, source, [operation])


def test_pandas_grouped_fill_includes_the_missing_categorical_key_group() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "group": pd.Series(["x", None, None, None], dtype="category"),
            "value": [9.0, 1.0, None, float("nan")],
        }
    )
    operation = grouped_step("mean", 1, [(0, "group")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [("x", 9.0), (None, 1.0), (None, 1.0), (None, 1.0)]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


def test_pandas_grouped_decimal_median_ignores_untouched_high_scale_groups() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "group": ["fill", "fill", "fill", "untouched"],
            "value": pd.Series(
                [Decimal("1.0"), None, Decimal("3.0"), Decimal("1E-100")],
                dtype=object,
            ),
        }
    )
    operation = grouped_step("median", 1, [(0, "group")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        ("fill", Decimal("1.0")),
        ("fill", Decimal("2.0")),
        ("fill", Decimal("3.0")),
        ("untouched", Decimal("1E-100")),
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


@pytest.mark.parametrize("object_role", ["key", "target"])
def test_polars_grouped_fill_rejects_object_columns_before_execution(object_role: str) -> None:
    engine = PolarsEngine()
    source = pl.DataFrame(
        {
            "group": pl.Series(["x", "x"], dtype=pl.Object if object_role == "key" else pl.String),
            "value": pl.Series([1.0, None], dtype=pl.Object if object_role == "target" else pl.Float64),
        }
    ).lazy()
    statistic = "mostFrequent" if object_role == "target" else "mean"
    operation = grouped_step(statistic, 1, [(0, "group")])

    with pytest.raises(EngineError, match="Object columns are not supported"):
        engine.apply_transform(source, operation)
    with pytest.raises(ValueError, match="Object columns are not supported"):
        execute_generated(engine, source, [operation])


def test_polars_grouped_exact_median_builds_a_lazy_plan_without_collecting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = PolarsEngine()
    source = grouped_exact_median_frame(engine, "integer", exact=True)
    operation = grouped_step("median", 1, [(0, "group")])

    def reject_collect(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("grouped fill collected eagerly")

    with monkeypatch.context() as context:
        context.setattr(pl.LazyFrame, "collect", reject_collect)
        context.setattr(pl, "collect_all", reject_collect)
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

    assert isinstance(live, pl.LazyFrame)
    assert isinstance(generated, pl.LazyFrame)
    assert normalized_rows(live)[1] == ("x", 2)
    assert normalized_rows(generated)[1] == ("x", 2)


def test_duckdb_grouped_fill_ignores_nocase_collation_for_public_exact_semantics() -> None:
    engine = DuckDBEngine()
    mode_source = duckdb.sql(
        'SELECT "group", value COLLATE nocase AS value FROM '
        "(VALUES ('x', 'A'), ('x', 'a'), ('x', NULL)) AS source(\"group\", value)"
    )
    key_source = duckdb.sql(
        'SELECT raw_group COLLATE nocase AS "group", value FROM '
        "(VALUES ('A', 1.0), ('A', NULL), ('a', 3.0), ('a', NULL)) AS source(raw_group, value)"
    )
    mode_operation = grouped_step("mostFrequent", 1, [(0, "group")])
    key_operation = grouped_step("median", 1, [(0, "group")])

    try:
        expected_mode = [("x", "A"), ("x", "a"), ("x", None)]
        expected_keys = [("A", Decimal("1.0")), ("A", Decimal("1.0")), ("a", Decimal("3.0")), ("a", Decimal("3.0"))]
        assert normalized_rows(engine.apply_transform(mode_source, mode_operation)) == expected_mode
        assert normalized_rows(execute_generated(engine, mode_source, [mode_operation])) == expected_mode
        assert normalized_rows(engine.apply_transform(key_source, key_operation)) == expected_keys
        assert normalized_rows(execute_generated(engine, key_source, [key_operation])) == expected_keys
    finally:
        engine.close()


def test_duckdb_grouped_exact_median_refuses_when_the_result_is_evaluated() -> None:
    engine = DuckDBEngine()
    source = grouped_exact_median_frame(engine, "integer", exact=False)
    operation = grouped_step("median", 1, [(0, "group")])

    try:
        live = engine.apply_transform(source, operation)
        assert isinstance(live, DuckDBSqlPlan)
        with pytest.raises(duckdb.Error, match="represented exactly"):
            normalized_rows(live)
        with pytest.raises(EngineError, match="represented exactly"):
            engine.validate_transformation_result(live)
        with pytest.raises(duckdb.Error, match="represented exactly"):
            execute_generated(engine, source, [operation])
    finally:
        engine.close()


def test_pandas_grouped_fill_addresses_duplicate_and_non_string_labels_by_position() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        [["x", 1, "ignored"], ["x", None, "ignored"], ["x", 3, "ignored"]],
        columns=pd.Index([0, "value", "value"]),
    )
    source.isetitem(1, pd.Series([1, None, 3], dtype="Int64"))
    operation = grouped_step("median", 1, [(0, "0")])

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    assert list(live.iloc[:, 1]) == [1, 2, 3]
    assert list(generated.iloc[:, 1]) == [1, 2, 3]
    assert list(live.iloc[:, 2]) == ["ignored"] * 3
    assert list(generated.iloc[:, 2]) == ["ignored"] * 3


def test_duckdb_grouped_fill_preserves_case_variant_internal_name_columns() -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(
        "SELECT * FROM (VALUES (10, 'x', 1.0), (20, 'x', NULL), (30, 'x', 3.0)) "
        'AS source("__OW_GROUPED_ORIGINAL", "group", "value")'
    )
    operation = grouped_step("mean", 2, [(1, "group")])

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == [(10, "x", 1.0), (20, "x", 2.0), (30, "x", 3.0)]
        assert normalized_rows(generated) == [(10, "x", 1.0), (20, "x", 2.0), (30, "x", 3.0)]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("direction", "expected_by_row"),
    [
        (
            "forward",
            {0: None, 1: 10.0, 2: 10.0, 3: 10.0, 4: 20.0, 5: None, 6: None, 7: None, 8: 30.0, 9: 30.0},
        ),
        (
            "backward",
            {0: 10.0, 1: 10.0, 2: 20.0, 3: 20.0, 4: 20.0, 5: None, 6: None, 7: None, 8: 30.0, 9: None},
        ),
    ],
)
def test_directional_fill_respects_stable_multi_sort_whole_gap_limit_and_source_order(
    engine_and_frame,
    direction: str,
    expected_by_row: dict[int, float | None],
) -> None:
    engine, _unused = engine_and_frame
    source = directional_frame(engine)
    operation = directional_step(direction, max_gap=2)

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        (row, priority, sequence, expected_by_row[row]) for row, priority, sequence, _value in _DIRECTIONAL_SOURCE
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


def test_directional_fill_without_max_gap_fills_every_anchored_run(engine_and_frame) -> None:
    engine, _unused = engine_and_frame
    source = directional_frame(engine)
    operation = directional_step("forward", max_gap=None)

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected_by_row = {
        0: None,
        1: 10.0,
        2: 10.0,
        3: 10.0,
        4: 20.0,
        5: 20.0,
        6: 20.0,
        7: 20.0,
        8: 30.0,
        9: 30.0,
    }
    expected = [
        (row, priority, sequence, expected_by_row[row]) for row, priority, sequence, _value in _DIRECTIONAL_SOURCE
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


def string_tie_frame(engine: Any) -> Any:
    records = [
        (0, 1, "alpha"),
        (1, 1, None),
        (2, 1, "beta"),
        (3, 2, None),
        (4, 2, "omega"),
    ]
    columns = ["row", "order", "value"]
    if isinstance(engine, PandasEngine):
        return pd.DataFrame(records, columns=pd.Index(columns))
    if isinstance(engine, PolarsEngine):
        return pl.DataFrame(records, schema=columns, orient="row")
    return duckdb.sql(
        """
        SELECT * FROM (VALUES
            (0::INTEGER, 1::INTEGER, 'alpha'::VARCHAR),
            (1::INTEGER, 1::INTEGER, NULL::VARCHAR),
            (2::INTEGER, 1::INTEGER, 'beta'::VARCHAR),
            (3::INTEGER, 2::INTEGER, NULL::VARCHAR),
            (4::INTEGER, 2::INTEGER, 'omega'::VARCHAR)
        ) AS source("row", "order", "value")
        """
    )


def test_directional_fill_breaks_identical_order_keys_by_stable_source_order(engine_and_frame) -> None:
    engine, _unused = engine_and_frame
    source = string_tie_frame(engine)
    operation = fill_step(
        bound_ref("c:source:2", "value", 2),
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": bound_ref("c:source:1", "order", 1),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
        },
        step_id="stable-tie-fill",
    )

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        (0, 1, "alpha"),
        (1, 1, "alpha"),
        (2, 1, "beta"),
        (3, 2, "beta"),
        (4, 2, "omega"),
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


def float_missing_order_frame(engine: Any) -> Any:
    if isinstance(engine, PandasEngine):
        return pd.DataFrame(
            {
                "row": [0, 1, 2],
                "order": [None, float("nan"), 1.0],
                "value": ["missing-anchor", None, "finite-anchor"],
            }
        )
    if isinstance(engine, PolarsEngine):
        return pl.DataFrame(
            {
                "row": pl.Series([0, 1, 2], dtype=pl.Int64),
                "order": pl.Series([None, float("nan"), 1.0], dtype=pl.Float64),
                "value": pl.Series(["missing-anchor", None, "finite-anchor"], dtype=pl.String),
            }
        )
    return duckdb.sql(
        """
        SELECT * FROM (VALUES
            (0::INTEGER, NULL::DOUBLE, 'missing-anchor'::VARCHAR),
            (1::INTEGER, 'NaN'::DOUBLE, NULL::VARCHAR),
            (2::INTEGER, 1.0::DOUBLE, 'finite-anchor'::VARCHAR)
        ) AS source("row", "order", "value")
        """
    )


@pytest.mark.parametrize("nulls", ["first", "last"])
def test_directional_float_order_treats_null_and_nan_as_one_stable_missing_group(
    engine_and_frame,
    nulls: str,
) -> None:
    engine, _unused = engine_and_frame
    source = float_missing_order_frame(engine)
    operation = fill_step(
        bound_ref("c:source:2", "value", 2),
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": bound_ref("c:source:1", "order", 1),
                    "direction": "asc",
                    "nulls": nulls,
                }
            ],
        },
        step_id=f"float-missing-order-{nulls}",
    )

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        (0, None, "missing-anchor"),
        (1, None, "missing-anchor"),
        (2, 1.0, "finite-anchor"),
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


def test_polars_directional_fill_stays_lazy_until_the_result_is_collected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        pl.DataFrame,
        "to_pandas",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
        raising=False,
    )
    engine = PolarsEngine()
    source = pl.DataFrame({"order": [2, 1, 3], "value": [None, "seed", None]}).lazy()
    operation = fill_step(
        bound_ref("c:source:1", "value", 1),
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": bound_ref("c:source:0", "order", 0),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
        },
        step_id="lazy-directional-fill",
    )

    def reject_collect(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("directional fill collected eagerly")

    try:
        with monkeypatch.context() as context:
            context.setattr(pl.LazyFrame, "collect", reject_collect)
            context.setattr(pl, "collect_all", reject_collect)
            live = engine.apply_transform(source, operation)
            generated = execute_generated(engine, source, [operation])

        assert isinstance(live, pl.LazyFrame)
        assert isinstance(generated, pl.LazyFrame)
        assert rows(live) == [(2, "seed"), (1, "seed"), (3, "seed")]
        assert rows(generated) == rows(live)
    finally:
        engine.close()


def test_pandas_directional_fill_uses_exact_duplicate_label_positions_in_live_and_generated_code() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        [
            [9, 2, "decoy-0", None],
            [8, 1, "decoy-1", "seed"],
            [7, 3, "decoy-2", None],
            [6, 4, "decoy-3", "end"],
        ],
        columns=pd.Index(["order", "order", "value", "value"]),
    )
    operation = fill_step(
        bound_ref("c:source:3", "value", 3),
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": bound_ref("c:source:1", "order", 1),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
        },
        step_id="duplicate-position-directional-fill",
    )

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    expected = [
        (9, 2, "decoy-0", "seed"),
        (8, 1, "decoy-1", "seed"),
        (7, 3, "decoy-2", "seed"),
        (6, 4, "decoy-3", "end"),
    ]
    assert list(live.columns) == ["order", "order", "value", "value"]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


@pytest.mark.parametrize(
    "family",
    [
        "integer",
        "unsigned",
        "timestamp",
        "timezone",
        "duration",
        "timestamp-minimum",
        "timezone-minimum",
        "duration-minimum",
        "time",
    ],
)
@pytest.mark.parametrize("direction,expected", [("forward", [11, 11, 22, 22]), ("backward", [22, 11, 22, None])])
def test_pandas_directional_fill_keeps_exact_nullable_arrow_key_order(
    family: str, direction: str, expected: list[int | None]
) -> None:
    dtype, high = {
        "integer": (pa.int64(), 2**63 - 1),
        "unsigned": (pa.uint64(), 2**64 - 1),
        "timestamp": (pa.timestamp("ns"), 2**60 + 2),
        "timezone": (pa.timestamp("ns", tz="UTC"), 2**60 + 2),
        "duration": (pa.duration("ns"), 2**60 + 2),
        "timestamp-minimum": (pa.timestamp("ns"), -(2**63) + 1),
        "timezone-minimum": (pa.timestamp("ns", tz="UTC"), -(2**63) + 1),
        "duration-minimum": (pa.duration("ns"), -(2**63) + 1),
        "time": (pa.time64("ns"), 2**40 + 2),
    }[family]
    source = pd.DataFrame(
        {
            "key": pd.Series(pa.array([high, high - 1, high, None], type=dtype), dtype=pd.ArrowDtype(dtype)),
            "value": pd.Series([None, 11, 22, None], dtype="Int64"),
        }
    )
    source.index = pd.Index([3, 1, 3, 2], name="source")
    before = source.copy(deep=True)
    operation = fill_step(
        bound_ref("c:source:1", "value", 1),
        {
            "kind": "directional",
            "direction": direction,
            "orderBy": [{"column": bound_ref("c:source:0", "key", 0), "direction": "asc", "nulls": "last"}],
        },
    )
    engine = PandasEngine()
    for actual in [engine.apply_transform(source, operation), execute_generated(engine, source, [operation])]:
        pd.testing.assert_series_equal(
            actual["value"], pd.Series(expected, index=source.index, name="value", dtype="Int64")
        )
        pd.testing.assert_series_equal(actual["key"], source["key"])
        assert pa.array(actual["key"]).equals(pa.array(source["key"]))
    pd.testing.assert_frame_equal(source, before, check_exact=True)


def test_duckdb_directional_fill_preserves_case_variant_internal_name_columns() -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(
        """
        SELECT * FROM (VALUES
            (101::INTEGER, 1::INTEGER, 'seed'::VARCHAR),
            (102::INTEGER, 2::INTEGER, NULL::VARCHAR),
            (103::INTEGER, 3::INTEGER, NULL::VARCHAR)
        ) AS source("__OW_DIRECTIONAL_ORIGINAL", "order", "value")
        """
    )
    operation = fill_step(
        bound_ref("c:source:2", "value", 2),
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": bound_ref("c:source:1", "order", 1),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
        },
        step_id="duckdb-casefolded-temporary-fill",
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        expected = [(101, 1, "seed"), (102, 2, "seed"), (103, 3, "seed")]
        assert list(live.columns) == ["__OW_DIRECTIONAL_ORIGINAL", "order", "value"]
        assert normalized_rows(live) == expected
        assert normalized_rows(generated) == expected
    finally:
        engine.close()


@pytest.mark.parametrize("reordered", [False, True])
def test_duckdb_row_id_fills_store_values_that_match_the_fallback(reordered: bool) -> None:
    engine = DuckDBEngine()
    sort = {
        "id": "sort",
        "kind": "sortRows",
        "params": {"rules": [{"column": bound_ref("c:source:0", "row", 0), "direction": "desc", "nulls": "last"}]},
    }
    operations = [
        directional_step("forward"),
        directional_step("backward", max_gap=None),
        fill_step(
            bound_ref("c:source:3", "value", 3),
            {"kind": "linearInterpolation", "coordinate": bound_ref("c:source:0", "row", 0), "maxGap": 1},
        ),
    ]
    stored: list[Path] = []
    try:
        plain = directional_frame(engine)
        source = engine.ensure_row_ids(plain, "fill")
        if reordered:
            plain = engine.apply_transform(plain, sort)
            source = engine.apply_transform(source, sort)
        assert source.row_id_order is not reordered
        source_ids = [row[-1] for row in rows(source)]
        for operation in operations:
            live = engine.apply_transform(source, operation)
            assert live.checkpoint is not None
            assert live.row_id_order is source.row_id_order
            assert live.columns == source.columns
            assert [row[:-1] for row in normalized_rows(live)] == normalized_rows(
                engine.apply_transform(plain, operation)
            )
            assert [row[-1] for row in rows(live)] == source_ids
            stored.append(Path(live.checkpoint.temporary.name))

        chained = engine.apply_transform(engine.apply_transform(source, operations[0]), operations[1])
        expected = engine.apply_transform(engine.apply_transform(plain, operations[0]), operations[1])
        assert [row[:-1] for row in normalized_rows(chained)] == normalized_rows(expected)
        assert chained.checkpoint is not None
        assert chained.checkpoint.parent is not None
        stored.extend(Path(checkpoint.temporary.name) for checkpoint in (chained.checkpoint, chained.checkpoint.parent))
    finally:
        engine.close()
    assert not any(path.exists() for path in stored)


@pytest.mark.parametrize("seed", range(3))
def test_pandas_directional_runs_match_a_run_by_run_reference(seed: int) -> None:
    import numpy as np

    from openwrangler_runtime.engines._pandas_directional_fill_helpers import _open_wrangler_fill_directional_gaps

    generator = np.random.default_rng(seed)
    for _ in range(200):
        size = int(generator.integers(0, 30))
        missing = generator.random(size) < generator.random()
        for direction in ("forward", "backward"):
            for max_gap in (None, 1, 2, 5):
                expected = list(range(size))
                cursor = 0
                while cursor < size:
                    if not missing[cursor]:
                        cursor += 1
                        continue
                    start = cursor
                    while cursor < size and missing[cursor]:
                        cursor += 1
                    anchor = start - 1 if direction == "forward" else cursor
                    if (max_gap is None or cursor - start <= max_gap) and 0 <= anchor < size:
                        expected[start:cursor] = [anchor] * (cursor - start)
                kept = _open_wrangler_fill_directional_gaps(missing, direction, max_gap)
                if expected == list(range(size)):
                    assert kept is None
                else:
                    assert kept is not None and kept.tolist() == expected


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_session_directional_fill_keeps_nullable_metadata(
    backend: str,
    tmp_path: Path,
) -> None:
    path = tmp_path / f"directional-nullability-{backend}.csv"
    path.write_text("order,target\n1,\n2,present\n3,\n", encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend=backend,
        page_size=10,
    )
    session_id = opened["metadata"]["sessionId"]
    operation = {
        "id": "directional-fill",
        "kind": "fillMissingValues",
        "params": {
            "column": {"id": "c:source:1", "name": "target"},
            "replacement": {
                "kind": "directional",
                "direction": "forward",
                "orderBy": [
                    {
                        "column": {"id": "c:source:0", "name": "order"},
                        "direction": "asc",
                        "nulls": "last",
                    }
                ],
            },
        },
    }

    try:
        preview = manager.preview_step(session_id, 0, operation, 0, 10)
        assert preview["remainingMissingCells"] == 1
        assert schema_column(preview["metadata"], "target")["nullable"] is True
        applied = manager.apply_draft(session_id, 1, 0, 10)
        assert schema_column(applied["metadata"], "target")["nullable"] is True
    finally:
        manager.close_session(session_id, 2)


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_session_fill_metadata_stays_consistent_through_preview_apply_and_replay(
    backend: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / f"fill-metadata-{backend}.csv"
    path.write_text("label,position\nalpha,1\n,2\nalpha,3\n", encoding="utf-8")
    if backend == "polars":
        monkeypatch.setattr(
            pl.DataFrame,
            "to_pandas",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
            raising=False,
        )

    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend=backend,
        page_size=10,
    )
    session_id = opened["metadata"]["sessionId"]
    step = {
        "id": "fill-label",
        "kind": "fillMissingValues",
        "params": {
            "column": {"id": "c:source:0", "name": "label"},
            "replacement": {"kind": "mostFrequent"},
        },
    }

    try:
        assert schema_column(opened["metadata"], "label")["nullable"] is True

        preview = manager.preview_step(session_id, 0, step, 0, 10)
        assert preview["remainingMissingCells"] == 0
        assert schema_column(preview["metadata"], "label")["nullable"] is False

        discarded = manager.discard_draft(session_id, 1, 0, 10)
        assert schema_column(discarded["metadata"], "label")["nullable"] is True

        preview = manager.preview_step(session_id, 2, step, 0, 10)
        assert preview["remainingMissingCells"] == 0
        applied = manager.apply_draft(session_id, 3, 0, 10)
        assert schema_column(applied["metadata"], "label")["nullable"] is False

        inspection = manager.inspect_step(session_id, 4, "fill-label", 0, 10)
        assert schema_column({"schema": inspection["inputSchema"]}, "label")["nullable"] is True
        assert schema_column({"schema": inspection["outputSchema"]}, "label")["nullable"] is False

        undone = manager.undo_step(session_id, 4, 0, 10)
        assert schema_column(undone["metadata"], "label")["nullable"] is True
    finally:
        manager.close_session(session_id, 5)


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_session_fallback_fill_keeps_nullable_metadata_when_rows_remain_unresolved(
    backend: str,
    tmp_path: Path,
) -> None:
    path = tmp_path / f"fallback-nullability-{backend}.csv"
    path.write_text("target,fallback\npresent,first\n,second\n,\n", encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend=backend,
        page_size=10,
    )
    session_id = opened["metadata"]["sessionId"]
    operation = {
        "id": "fill-from-fallback",
        "kind": "fillMissingValues",
        "params": {
            "column": {"id": "c:source:0", "name": "target"},
            "replacement": {
                "kind": "fallbackColumns",
                "columns": [{"id": "c:source:1", "name": "fallback"}],
            },
        },
    }

    try:
        preview = manager.preview_step(session_id, 0, operation, 0, 10)
        assert preview["remainingMissingCells"] == 1
        assert schema_column(preview["metadata"], "target")["nullable"] is True
        applied = manager.apply_draft(session_id, 1, 0, 10)
        assert schema_column(applied["metadata"], "target")["nullable"] is True
    finally:
        manager.close_session(session_id, 2)


@pytest.mark.parametrize(
    "order",
    [
        ("constant",),
        ("mean",),
        ("median",),
        ("mode",),
        ("grouped_mean",),
        ("grouped_median",),
        ("grouped_mode",),
        ("constant", "mean"),
        ("mean", "constant"),
        ("constant", "mode"),
        ("mode", "constant"),
        ("constant", "grouped_mode"),
        ("grouped_mode", "constant"),
        ("grouped_median", "constant", "mode", "mean", "median"),
    ],
)
def test_pandas_generated_fill_selects_statistics_for_the_complete_plan(order: tuple[str, ...]) -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "constant": pd.Series([1, None, 3, None], dtype="Float64"),
            "mean": pd.Series([1, None, 3, None], dtype="Float64"),
            "median": pd.Series([1, None, 5, None], dtype="Int64"),
            "mode": pd.Series(["a", None, "a", "b"], dtype="string"),
            "grouped_mean": pd.Series([1, None, 3, None], dtype="Float64"),
            "grouped_median": pd.Series([1, None, 3, None], dtype="Int64"),
            "grouped_mode": pd.Series(["a", None, "b", None], dtype="string"),
            "key": pd.Series(["a", "a", "b", "b"], dtype="string"),
            "_open_wrangler_fill_statistic": [9, 8, 7, 6],
        }
    )
    source.index = pd.Index([7, 7, 3, 3], name="source-row")
    source.attrs = {"origin": "fill-helper-selection"}
    before = source.copy(deep=True)
    replacements: dict[str, dict[str, Any]] = {
        "constant": {"kind": "float", "value": "0"},
        "mean": {"kind": "mean"},
        "median": {"kind": "median"},
        "mode": {"kind": "mostFrequent"},
        **{
            name: {
                "kind": "groupedStatistic",
                "statistic": statistic,
                "keys": [bound_ref("c:source:7", "key", 7)],
            }
            for name, statistic in (
                ("grouped_mean", "mean"),
                ("grouped_median", "median"),
                ("grouped_mode", "mostFrequent"),
            )
        },
    }
    values = {
        "constant": [1, 0, 3, 0],
        "mean": [1, 2, 3, 2],
        "median": [1, 3, 5, 3],
        "mode": ["a", "a", "a", "b"],
        "grouped_mean": [1, 1, 3, 3],
        "grouped_median": [1, 1, 3, 3],
        "grouped_mode": ["a", "a", "b", "b"],
    }
    plan = [
        fill_step(
            bound_ref(f"c:source:{list(source.columns).index(name)}", name, list(source.columns).index(name)),
            replacements[name],
            step_id=name,
        )
        for name in order
    ]
    expected = source.copy(deep=True)
    for name in order:
        expected[name] = pd.Series(values[name], index=source.index, dtype=source[name].dtype)

    try:
        code = engine.compile_plan(plan)
        module = ast.parse(code, feature_version=(3, 10))
        (entry_point,) = [node for node in module.body if isinstance(node, ast.FunctionDef)]
        helpers = [node for node in entry_point.body if isinstance(node, ast.FunctionDef)]
        names = [node.name for node in helpers]
        assert len(names) == len(set(names))
        statistics = {"_open_wrangler_float_midpoint", "_open_wrangler_fill_statistic"}
        assert statistics.intersection(names) == (statistics if set(order) != {"constant"} else set())
        global_statistics = bool(set(order) & {"mean", "median", "mode"})
        for helper in helpers:
            if helper.name == "_open_wrangler_fill_missing":
                calls_statistics = any(
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Name)
                    and node.func.id == "_open_wrangler_fill_statistic"
                    for node in ast.walk(helper)
                )
                assert calls_statistics is global_statistics
        live = source
        for operation in plan:
            live = engine.apply_transform(live, operation)
        generated = execute_generated(engine, source, plan)
        for result in (live, generated):
            pd.testing.assert_frame_equal(result, expected, check_exact=True)
            assert result.attrs == expected.attrs
        pd.testing.assert_frame_equal(source, before, check_exact=True)
        assert source.attrs == before.attrs
    finally:
        engine.close()


def test_polars_generated_median_fill_emits_only_its_dependencies() -> None:
    engine = PolarsEngine()
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"})

    try:
        module = ast.parse(engine.compile_plan([operation]), feature_version=(3, 10))
        (entry_point,) = [node for node in module.body if isinstance(node, ast.FunctionDef)]
        assert entry_point.name == "clean_data"
        assert {node.name for node in entry_point.body if isinstance(node, ast.FunctionDef)} == {
            "_ow_decimal_at_scale",
            "_ow_polars_middle_values",
        }
    finally:
        engine.close()


@pytest.mark.parametrize("lazy", [False, True])
def test_polars_generated_fill_selects_mixed_dependencies_and_preserves_custom_code(lazy: bool) -> None:
    engine = PolarsEngine()
    frame = pl.DataFrame(
        {
            "*": [0, 1, 2, 3],
            "^v.*$": [1.0, None, 3.0, 4.0],
            "money": pl.Series([Decimal("1.00"), None, Decimal("3.00"), None], dtype=pl.Decimal(12, 2)),
            "label": ["seed", None, None, "end"],
            "_ow_polars_fill_missing_from_columns": [9, 8, 7, 6],
        }
    )
    before = frame.clone()
    custom_code = (
        "assert '_ow_polars_fill_missing_directional' not in globals()\n"
        "_ow_decimal_at_scale = 'local'\n"
        "result = df.clone()"
    )
    plan = [
        {"id": "custom-before", "kind": "customCode", "params": {"code": custom_code}},
        fill_step(bound_ref("c:source:2", "money", 2), {"kind": "median"}, step_id="median-money"),
        fill_step(
            bound_ref("c:source:1", "^v.*$", 1),
            {"kind": "linearInterpolation", "coordinate": bound_ref("c:source:0", "*", 0)},
            step_id="interpolate-value",
        ),
        fill_step(
            bound_ref("c:source:3", "label", 3),
            {
                "kind": "directional",
                "direction": "forward",
                "orderBy": [{"column": bound_ref("c:source:0", "*", 0), "direction": "asc", "nulls": "last"}],
                "maxGap": 2,
            },
            step_id="directional-label",
        ),
        {"id": "custom-after", "kind": "customCode", "params": {"code": custom_code}},
    ]
    try:
        code = engine.compile_plan(plan)
        (entry_point,) = [
            node for node in ast.parse(code, feature_version=(3, 10)).body if isinstance(node, ast.FunctionDef)
        ]
        assert entry_point.name == "clean_data"
        functions = [
            node.name for node in entry_point.body if isinstance(node, ast.FunctionDef) and node.name.startswith("_ow_")
        ]
        assert len(functions) == len(set(functions))
        assert set(functions) == {
            "_ow_decimal_at_scale",
            "_ow_polars_middle_values",
            "_ow_polars_fill_missing_directional",
            "_ow_polars_interpolation_coordinate_kind",
            "_ow_polars_interpolation_coordinate_expression",
            "_ow_polars_interpolation_coordinate_roundtrip",
            "_ow_polars_fill_missing_linear_interpolation",
            "_ow_polars_col",
        }
        source = frame.lazy() if lazy else frame
        live = source
        for operation in plan:
            live = engine.apply_transform(live, operation)
        generated = execute_generated(engine, source, plan)
        assert isinstance(live, pl.LazyFrame) is lazy
        assert isinstance(generated, pl.LazyFrame) is lazy
        expected = frame.with_columns(
            pl.Series("^v.*$", [1.0, 2.0, 3.0, 4.0]),
            pl.Series(
                "money",
                [Decimal("1.00"), Decimal("2.00"), Decimal("3.00"), Decimal("2.00")],
                dtype=pl.Decimal(12, 2),
            ),
            pl.Series("label", ["seed", "seed", "seed", "end"]),
        )
        assert_frame_equal(live.collect() if isinstance(live, pl.LazyFrame) else live, expected)
        assert_frame_equal(generated.collect() if lazy else generated, expected)
        assert_frame_equal(frame, before)
    finally:
        engine.close()


def test_fill_missing_median_and_typed_value_match_generated_code(engine_and_frame) -> None:
    engine, source = engine_and_frame
    plan = [
        fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"}, step_id="fill-number"),
        fill_step(
            bound_ref("c:source:1", "label", 1),
            {"kind": "string", "value": "unknown"},
            step_id="fill-text",
        ),
    ]

    live = source
    for operation in plan:
        live = engine.apply_transform(live, operation)
    generated = execute_generated(engine, source, plan)

    expected = [
        (1.0, "a"),
        (3.0, "unknown"),
        (3.0, "b"),
        (5.0, "unknown"),
    ]
    assert normalized_rows(live) == expected
    assert normalized_rows(generated) == expected


def test_float_mean_fill_is_stable_for_huge_values_and_matches_generated_code(engine_and_frame) -> None:
    engine, _source = engine_and_frame
    source = float_frame(engine, [1e308, 1e308, None, float("nan")])
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "mean"})

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    assert [value for (value,) in rows(live)] == pytest.approx([1e308] * 4)
    assert [value for (value,) in rows(generated)] == pytest.approx([1e308] * 4)
    assert first_column_type(live) == first_column_type(source)
    assert first_column_type(generated) == first_column_type(source)


@pytest.mark.parametrize(
    ("values", "message"),
    [
        ([None, float("nan")], "no present numeric values"),
        ([float("inf"), float("-inf"), None], "positive and negative infinity"),
    ],
)
def test_float_mean_fill_rejects_undefined_results_in_live_and_generated_code(
    engine_and_frame,
    values: list[float | None],
    message: str,
) -> None:
    engine, _source = engine_and_frame
    source = float_frame(engine, values)
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "mean"})

    with pytest.raises(EngineError, match=message):
        engine.apply_transform(source, operation)
    with pytest.raises(ValueError, match=message):
        execute_generated(engine, source, [operation])


def test_float_mean_fill_is_an_exact_noop_without_missing_values(engine_and_frame) -> None:
    engine, _source = engine_and_frame
    source = float_frame(engine, [float("inf"), float("-inf")])
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "mean"})

    live = engine.apply_transform(source, operation)
    generated = execute_generated(engine, source, [operation])

    assert rows(live) == rows(source)
    assert rows(generated) == rows(source)
    assert first_column_type(live) == first_column_type(source)
    assert first_column_type(generated) == first_column_type(source)


def test_mean_fill_rejects_non_float_columns_at_execution(engine_and_frame) -> None:
    engine, _source = engine_and_frame
    if isinstance(engine, PandasEngine):
        source = pd.DataFrame({"value": pd.Series([1, None], dtype="Int64")})
    elif isinstance(engine, PolarsEngine):
        source = pl.DataFrame({"value": pl.Series([1, None], dtype=pl.Int64)})
    else:
        source = duckdb.sql('SELECT * FROM (VALUES (1::BIGINT), (NULL::BIGINT)) AS source("value")')
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "mean"})

    with pytest.raises(EngineError, match="floating-point column"):
        engine.apply_transform(source, operation)
    with pytest.raises(ValueError, match="floating-point column"):
        execute_generated(engine, source, [operation])


def test_pandas_mean_fill_rejects_object_values_outside_float_range() -> None:
    engine = PandasEngine()
    source = pd.DataFrame({"value": pd.Series([10**400, 1.0, None], dtype=object)})
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "mean"})

    assert schema_column({"schema": engine.schema(source)}, "value")["type"] == "float"
    with pytest.raises(EngineError, match="cannot be represented as a floating-point number"):
        engine.apply_transform(source, operation)
    with pytest.raises(ValueError, match="cannot be represented as a floating-point number"):
        execute_generated(engine, source, [operation])


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_fallback_columns_are_ordered_and_preserve_unresolved_null_and_nan(
    backend: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame(
            {
                "target": pd.Series([10.0, None, float("nan"), None, float("nan")], dtype=object),
                "first": pd.Series([100.0, 1.0, float("nan"), None, None], dtype=object),
                "second": pd.Series([200.0, 2.0, 3.0, float("nan"), None], dtype=object),
            }
        )
    elif backend == "polars":
        monkeypatch.setattr(
            pl.DataFrame,
            "to_pandas",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
            raising=False,
        )
        engine = PolarsEngine()
        source = pl.DataFrame(
            {
                "target": [10.0, None, float("nan"), None, float("nan")],
                "first": [100.0, 1.0, float("nan"), None, None],
                "second": [200.0, 2.0, 3.0, float("nan"), None],
            }
        )
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            """
            SELECT * FROM (VALUES
                (10.0::DOUBLE, 100.0::DOUBLE, 200.0::DOUBLE),
                (NULL::DOUBLE, 1.0::DOUBLE, 2.0::DOUBLE),
                ('NaN'::DOUBLE, 'NaN'::DOUBLE, 3.0::DOUBLE),
                (NULL::DOUBLE, NULL::DOUBLE, 'NaN'::DOUBLE),
                ('NaN'::DOUBLE, NULL::DOUBLE, NULL::DOUBLE)
            ) AS source(target, first, second)
            """
        )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [
                bound_ref("c:source:1", "first", 1),
                bound_ref("c:source:2", "second", 2),
            ],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == [
            (10.0, 100.0, 200.0),
            (1.0, 1.0, 2.0),
            (3.0, None, 3.0),
            (None, None, None),
            (None, None, None),
        ]
        assert normalized_rows(generated) == normalized_rows(live)
        live_rows = rows(live)
        generated_rows = rows(generated)
        assert live_rows[3][0] is None
        assert generated_rows[3][0] is None
        assert isinstance(live_rows[4][0], float) and isnan(live_rows[4][0])
        assert isinstance(generated_rows[4][0], float) and isnan(generated_rows[4][0])
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_fallback_columns_preserve_a_representable_narrow_integer_target(backend: str) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame(
            {
                "target": pd.Series([1, None], dtype="Int8"),
                "fallback": pd.Series([1000, 2], dtype="Int64"),
            }
        )
        expected_type = "Int8"
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame(
            {
                "target": pl.Series([1, None], dtype=pl.Int8),
                "fallback": pl.Series([1000, 2], dtype=pl.Int64),
            }
        )
        expected_type = "Int8"
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            "SELECT * FROM (VALUES (1::TINYINT, 1000::BIGINT), (NULL::TINYINT, 2::BIGINT)) AS source(target, fallback)"
        )
        expected_type = "TINYINT"
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == [(1, 1000), (2, 2)]
        assert normalized_rows(generated) == normalized_rows(live)
        assert first_column_type(live) == expected_type
        assert first_column_type(generated) == expected_type
    finally:
        engine.close()


def test_polars_fallback_columns_remain_lazy_and_native(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        pl.DataFrame,
        "to_pandas",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
        raising=False,
    )
    engine = PolarsEngine()
    source = pl.LazyFrame(
        {
            "target": pl.Series([None, 2], dtype=pl.Int64),
            "fallback": pl.Series([1, 3], dtype=pl.Int64),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert isinstance(live, pl.LazyFrame)
        assert isinstance(generated, pl.LazyFrame)
        assert live.collect().rows() == [(1, 1), (2, 3)]
        assert generated.collect().rows() == [(1, 1), (2, 3)]
    finally:
        engine.close()


def test_pandas_fallback_columns_are_positional_with_duplicate_indexes_and_labels() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        [[None, 10, 100], [2, 20, 200], [None, 30, 300]],
        index=pd.Index([0, 0, 1]),
        columns=pd.Index(["duplicate", "duplicate", 7], dtype=object),
    ).astype({"duplicate": "Int64", 7: "Int64"})
    operation = fill_step(
        bound_ref("c:source:0", "duplicate", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:2", "7", 2)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert normalized_rows(live) == [(100, 10, 100), (2, 20, 200), (300, 30, 300)]
        assert normalized_rows(generated) == normalized_rows(live)
        assert live.index.tolist() == [0, 0, 1]
        assert generated.index.tolist() == [0, 0, 1]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("target_values", "fallback_values", "expected_values", "expected_type"),
    [
        (["a", None], ["outside", "b"], ["a", "b"], "category"),
        (["a", None], ["outside", "outside"], ["a", "outside"], "string"),
    ],
)
def test_pandas_fallback_columns_widen_a_category_only_for_a_selected_new_label(
    target_values: list[str | None],
    fallback_values: list[str],
    expected_values: list[str],
    expected_type: str,
) -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "target": pd.Categorical(target_values, categories=["a", "b"]),
            "fallback": pd.Series(fallback_values, dtype="string"),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert live.iloc[:, 0].tolist() == expected_values
        assert generated.iloc[:, 0].tolist() == expected_values
        assert str(live.dtypes.iloc[0]) == expected_type
        assert str(generated.dtypes.iloc[0]) == expected_type
    finally:
        engine.close()


def test_pandas_fallback_columns_ignore_unused_labels_from_another_category_domain() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "target": pd.Categorical(["a", None], categories=["a", "b"]),
            "fallback": pd.Categorical(["outside", "b"], categories=["outside", "b"]),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert live.iloc[:, 0].tolist() == ["a", "b"]
        assert generated.iloc[:, 0].tolist() == ["a", "b"]
        assert str(live.dtypes.iloc[0]) == "category"
        assert str(generated.dtypes.iloc[0]) == "category"
    finally:
        engine.close()


def test_pandas_fallback_columns_reject_selected_decimal_scale_loss_in_live_and_generated_code() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "target": pd.Series(
                [Decimal("1.00"), None],
                dtype=pd.ArrowDtype(pa.decimal128(6, 2)),
            ),
            "fallback": pd.Series(
                [Decimal("9.999"), Decimal("2.345")],
                dtype=pd.ArrowDtype(pa.decimal128(7, 3)),
            ),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        with pytest.raises(EngineError, match="decimal scale 2"):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match="decimal scale 2"):
            execute_generated(engine, source, [operation])
    finally:
        engine.close()


def test_pandas_fallback_columns_validate_only_selected_decimal_values() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "target": pd.Series(
                [Decimal("1.00"), None],
                dtype=pd.ArrowDtype(pa.decimal128(6, 2)),
            ),
            "fallback": pd.Series(
                [Decimal("9.999"), Decimal("2.000")],
                dtype=pd.ArrowDtype(pa.decimal128(7, 3)),
            ),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert normalized_rows(live) == [
            (Decimal("1.00"), Decimal("9.999")),
            (Decimal("2.00"), Decimal("2.000")),
        ]
        assert normalized_rows(generated) == normalized_rows(live)
        assert str(live.dtypes.iloc[0]) == "decimal128(6, 2)[pyarrow]"
        assert str(generated.dtypes.iloc[0]) == "decimal128(6, 2)[pyarrow]"
    finally:
        engine.close()


def test_pandas_fallback_columns_reject_selected_datetime_awareness_mismatch() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "target": pd.Series(
                [datetime(2025, 1, 1, tzinfo=timezone.utc), pd.NaT],
                dtype="datetime64[ns, UTC]",
            ),
            "fallback": pd.Series(
                [datetime(2025, 2, 1, tzinfo=timezone.utc), datetime(2025, 2, 2)],
                dtype=object,
            ),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        with pytest.raises(EngineError, match="timezone-aware"):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match="timezone-aware"):
            execute_generated(engine, source, [operation])
    finally:
        engine.close()


def test_pandas_fallback_columns_validate_only_selected_datetime_values() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "target": pd.Series(
                [datetime(2025, 1, 1, tzinfo=timezone.utc), pd.NaT],
                dtype="datetime64[ns, UTC]",
            ),
            "fallback": pd.Series(
                [datetime(2025, 2, 1), datetime(2025, 2, 2, tzinfo=timezone.utc)],
                dtype=object,
            ),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        expected_target = [
            pd.Timestamp("2025-01-01T00:00:00Z"),
            pd.Timestamp("2025-02-02T00:00:00Z"),
        ]
        assert live.iloc[:, 0].tolist() == expected_target
        assert generated.iloc[:, 0].tolist() == expected_target
        assert str(live.dtypes.iloc[0]) == "datetime64[ns, UTC]"
        assert str(generated.dtypes.iloc[0]) == "datetime64[ns, UTC]"
    finally:
        engine.close()


def test_polars_fallback_columns_widen_enum_for_a_public_string_domain(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        pl.DataFrame,
        "to_pandas",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
        raising=False,
    )
    engine = PolarsEngine()
    enum = pl.Enum(["a", "b"])
    source = pl.DataFrame(
        {
            "target": pl.Series(["a", None], dtype=enum),
            "fallback": pl.Series(["ignored", "new"], dtype=pl.String),
        }
    ).lazy()
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert isinstance(live, pl.LazyFrame)
        assert isinstance(generated, pl.LazyFrame)
        assert live.collect_schema()["target"] == pl.String
        assert generated.collect_schema()["target"] == pl.String
        assert live.collect().rows() == [("a", "ignored"), ("new", "new")]
        assert generated.collect().rows() == live.collect().rows()
    finally:
        engine.close()


def test_polars_fallback_columns_preserve_an_exact_enum_domain() -> None:
    engine = PolarsEngine()
    enum = pl.Enum(["a", "b"])
    source = pl.DataFrame(
        {
            "target": pl.Series(["a", None], dtype=enum),
            "fallback": pl.Series(["b", "b"], dtype=enum),
        }
    ).lazy()
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert live.collect_schema()["target"] == enum
        assert generated.collect_schema()["target"] == enum
        assert live.collect().rows() == [("a", "b"), ("b", "b")]
        assert generated.collect().rows() == live.collect().rows()
    finally:
        engine.close()


def test_polars_fallback_columns_preserve_enum_for_selected_compatible_public_strings() -> None:
    engine = PolarsEngine()
    enum = pl.Enum(["a", "b"])
    source = pl.DataFrame(
        {
            "target": pl.Series(["a", None], dtype=enum),
            "fallback": pl.Series(["outside", "b"], dtype=pl.String),
        }
    ).lazy()
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert live.collect_schema()["target"] == enum
        assert generated.collect_schema()["target"] == enum
        assert live.collect().rows() == [("a", "outside"), ("b", "b")]
        assert generated.collect().rows() == live.collect().rows()
    finally:
        engine.close()


def test_polars_fallback_columns_do_not_widen_enum_when_target_has_no_missing_values() -> None:
    engine = PolarsEngine()
    enum = pl.Enum(["a", "b"])
    source = pl.DataFrame(
        {
            "target": pl.Series(["a", "b"], dtype=enum),
            "fallback": pl.Series(["new", "outside"], dtype=pl.String),
        }
    ).lazy()
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert live.collect_schema()["target"] == enum
        assert generated.collect_schema()["target"] == enum
        assert live.collect().rows() == [("a", "new"), ("b", "outside")]
        assert generated.collect().rows() == live.collect().rows()
    finally:
        engine.close()


def test_polars_fallback_columns_do_not_widen_enum_for_an_unused_later_domain() -> None:
    engine = PolarsEngine()
    enum = pl.Enum(["a", "b"])
    source = pl.DataFrame(
        {
            "target": pl.Series(["a", None], dtype=enum),
            "first": pl.Series(["b", "b"], dtype=enum),
            "later": pl.Series(["new", "outside"], dtype=pl.String),
        }
    ).lazy()
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [
                bound_ref("c:source:1", "first", 1),
                bound_ref("c:source:2", "later", 2),
            ],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert live.collect_schema()["target"] == enum
        assert generated.collect_schema()["target"] == enum
        assert live.collect().rows() == [("a", "b", "new"), ("b", "b", "outside")]
        assert generated.collect().rows() == live.collect().rows()
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("source_sql", "fallbacks", "expected_rows", "widens"),
    [
        (
            "SELECT * FROM (VALUES "
            "('a'::ENUM('a', 'b'), 'ignored'::VARCHAR), "
            "(NULL::ENUM('a', 'b'), 'new'::VARCHAR)) AS source(target, fallback)",
            ["fallback"],
            [("a", "ignored"), ("new", "new")],
            True,
        ),
        (
            "SELECT * FROM (VALUES "
            "('a'::ENUM('a', 'b'), 'outside'::VARCHAR), "
            "(NULL::ENUM('a', 'b'), 'b'::VARCHAR)) AS source(target, fallback)",
            ["fallback"],
            [("a", "outside"), ("b", "b")],
            False,
        ),
        (
            "SELECT * FROM (VALUES "
            "('a'::ENUM('a', 'b'), 'new'::VARCHAR), "
            "('b'::ENUM('a', 'b'), 'outside'::VARCHAR)) AS source(target, fallback)",
            ["fallback"],
            [("a", "new"), ("b", "outside")],
            False,
        ),
        (
            "SELECT * FROM (VALUES "
            "('a'::ENUM('a', 'b'), 'b'::ENUM('a', 'b'), 'new'::VARCHAR), "
            "(NULL::ENUM('a', 'b'), 'b'::ENUM('a', 'b'), 'outside'::VARCHAR)) "
            "AS source(target, first, later)",
            ["first", "later"],
            [("a", "b", "new"), ("b", "b", "outside")],
            False,
        ),
    ],
)
def test_duckdb_fallback_columns_widen_only_for_selected_values_outside_the_target_domain(
    source_sql: str,
    fallbacks: list[str],
    expected_rows: list[tuple[str, ...]],
    widens: bool,
) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(source_sql)
    source_type = first_column_type(source)
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [
                bound_ref(f"c:source:{position}", fallback, position)
                for position, fallback in enumerate(fallbacks, start=1)
            ],
        },
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert normalized_rows(live) == expected_rows
        assert normalized_rows(generated) == expected_rows
        expected_type = "VARCHAR" if widens else source_type
        assert first_column_type(live) == expected_type
        assert first_column_type(generated) == expected_type
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_fallback_columns_reject_a_selected_integer_that_does_not_fit_the_target(backend: str) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame(
            {
                "target": pd.Series([None], dtype="Int8"),
                "fallback": pd.Series([1000], dtype="Int64"),
            }
        )
        live_error: type[BaseException] = EngineError
        generated_error: type[BaseException] = ValueError
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame(
            {
                "target": pl.Series([None], dtype=pl.Int8),
                "fallback": pl.Series([1000], dtype=pl.Int64),
            }
        )
        live_error = pl.exceptions.InvalidOperationError
        generated_error = pl.exceptions.InvalidOperationError
    else:
        engine = DuckDBEngine()
        source = duckdb.sql('SELECT NULL::TINYINT AS "target", 1000::BIGINT AS "fallback"')
        live_error = duckdb.ConversionException
        generated_error = duckdb.ConversionException
    operation = fill_step(
        bound_ref("c:source:0", "target", 0),
        {
            "kind": "fallbackColumns",
            "columns": [bound_ref("c:source:1", "fallback", 1)],
        },
    )

    try:
        with pytest.raises(live_error):
            rows(engine.apply_transform(source, operation))
        with pytest.raises(generated_error):
            rows(execute_generated(engine, source, [operation]))
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_median_fill_rejects_a_column_with_no_present_values(backend: str) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"value": [None, float("nan")]}, dtype="Float64")
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"value": pl.Series([None, float("nan")], dtype=pl.Float64)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql("SELECT * FROM (VALUES (NULL::DOUBLE), ('NaN'::DOUBLE)) AS source(value)")
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"})

    try:
        with pytest.raises(EngineError, match="no present numeric values"):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match="no present numeric values"):
            execute_generated(engine, source, [operation])
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_string_fill_accepts_a_new_categorical_value(backend: str, monkeypatch: pytest.MonkeyPatch) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"label": pd.Categorical(["a", None, "b"])})
    elif backend == "polars":
        monkeypatch.setattr(
            pl.DataFrame,
            "to_pandas",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
            raising=False,
        )
        engine = PolarsEngine()
        source = pl.DataFrame({"label": pl.Series(["a", None, "b"], dtype=pl.Categorical)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            "SELECT * FROM (VALUES ('a'::ENUM('a', 'b')), (NULL::ENUM('a', 'b')), "
            "('b'::ENUM('a', 'b'))) AS source(label)"
        )
    operation = fill_step(
        bound_ref("c:source:0", "label", 0),
        {"kind": "string", "value": "unknown"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == [("a",), ("unknown",), ("b",)]
        assert normalized_rows(generated) == normalized_rows(live)
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_most_frequent_fill_preserves_categorical_types(backend: str, monkeypatch: pytest.MonkeyPatch) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"label": pd.Categorical(["a", "a", "b", None])})
    elif backend == "polars":
        monkeypatch.setattr(
            pl.DataFrame,
            "to_pandas",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
            raising=False,
        )
        engine = PolarsEngine()
        source = pl.DataFrame({"label": pl.Series(["a", "a", "b", None], dtype=pl.Categorical)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            "SELECT * FROM (VALUES ('a'::ENUM('a', 'b')), ('a'::ENUM('a', 'b')), "
            "('b'::ENUM('a', 'b')), (NULL::ENUM('a', 'b'))) AS source(label)"
        )
    operation = fill_step(
        bound_ref("c:source:0", "label", 0),
        {"kind": "mostFrequent"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == [("a",), ("a",), ("b",), ("a",)]
        assert normalized_rows(generated) == normalized_rows(live)
        assert first_column_type(live) == first_column_type(source)
        assert first_column_type(generated) == first_column_type(source)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "values",
    [
        [1, 1.0, None],
        [True, 1, None],
    ],
)
def test_pandas_most_frequent_fill_preserves_the_first_equal_object_representative(values: list[Any]) -> None:
    engine = PandasEngine()
    source = pd.DataFrame({"value": pd.Series(values, dtype=object)})
    operation = fill_step(
        bound_ref("c:source:0", "value", 0),
        {"kind": "mostFrequent"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert type(live.iloc[2, 0]) is type(values[0])
        assert type(generated.iloc[2, 0]) is type(values[0])
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_categorical_fill_with_no_missing_values_is_an_exact_type_no_op(
    backend: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"label": pd.Categorical(["a", "b"])})
    elif backend == "polars":
        monkeypatch.setattr(
            pl.DataFrame,
            "to_pandas",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
            raising=False,
        )
        engine = PolarsEngine()
        source = pl.DataFrame({"label": pl.Series(["a", "b"], dtype=pl.Categorical)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql("SELECT * FROM (VALUES ('a'::ENUM('a', 'b')), ('b'::ENUM('a', 'b'))) AS source(label)")
    operation = fill_step(
        bound_ref("c:source:0", "label", 0),
        {"kind": "string", "value": "not-a-category"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == [("a",), ("b",)]
        assert normalized_rows(generated) == normalized_rows(live)
        assert first_column_type(live) == first_column_type(source)
        assert first_column_type(generated) == first_column_type(source)
    finally:
        engine.close()


def test_duckdb_uuid_fill_with_no_missing_values_preserves_uuid_type() -> None:
    engine = DuckDBEngine()
    source = duckdb.sql("SELECT '123e4567-e89b-12d3-a456-426614174000'::UUID AS identifier")
    operation = fill_step(
        bound_ref("c:source:0", "identifier", 0),
        {"kind": "string", "value": "not-a-uuid"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == normalized_rows(source)
        assert normalized_rows(generated) == normalized_rows(source)
        assert first_column_type(live) == "UUID"
        assert first_column_type(generated) == "UUID"
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_most_frequent_fill_preserves_boolean_types(backend: str) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"enabled": pd.Series([True, None, True, False], dtype="boolean")})
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"enabled": pl.Series([True, None, True, False], dtype=pl.Boolean)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            "SELECT * FROM (VALUES (TRUE::BOOLEAN), (NULL::BOOLEAN), (TRUE::BOOLEAN), (FALSE::BOOLEAN)) "
            "AS source(enabled)"
        )
    operation = fill_step(
        bound_ref("c:source:0", "enabled", 0),
        {"kind": "mostFrequent"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert normalized_rows(live) == [(True,), (True,), (True,), (False,)]
        assert normalized_rows(generated) == normalized_rows(live)
        assert first_column_type(live) == first_column_type(source)
        assert first_column_type(generated) == first_column_type(source)
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
@pytest.mark.parametrize(
    ("values", "message"),
    [
        (["a", "b", None], "2 values are tied"),
        ([None, None], "no non-missing values"),
    ],
)
def test_most_frequent_fill_rejects_ties_and_all_missing_values(
    backend: str, values: list[str | None], message: str
) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"label": pd.Series(values, dtype="string")})
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"label": pl.Series(values, dtype=pl.String)})
    else:
        engine = DuckDBEngine()
        rows_sql = ", ".join("(NULL::VARCHAR)" if value is None else f"('{value}'::VARCHAR)" for value in values)
        source = duckdb.sql(f"SELECT * FROM (VALUES {rows_sql}) AS source(label)")
    operation = fill_step(
        bound_ref("c:source:0", "label", 0),
        {"kind": "mostFrequent"},
    )

    try:
        with pytest.raises(EngineError, match=message):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match=message):
            execute_generated(engine, source, [operation])
    finally:
        engine.close()


def test_polars_most_frequent_fill_stays_lazy_and_native(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        pl.DataFrame,
        "to_pandas",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
        raising=False,
    )
    engine = PolarsEngine()
    source = pl.DataFrame({"label": ["a", "a", "b", None]}).lazy()
    operation = fill_step(
        bound_ref("c:source:0", "label", 0),
        {"kind": "mostFrequent"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert isinstance(live, pl.LazyFrame)
        assert isinstance(generated, pl.LazyFrame)
        assert rows(live) == [("a",), ("a",), ("b",), ("a",)]
        assert rows(generated) == rows(live)
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_typed_fill_values_match_generated_code(backend: str, monkeypatch: pytest.MonkeyPatch) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame(
            {
                "count": pd.array([1, None], dtype="Int64"),
                "amount": [Decimal("1.25"), None],
                "enabled": pd.array([True, None], dtype="boolean"),
                "day": [date(2026, 1, 1), None],
                "moment": pd.to_datetime(["2026-01-01T12:00:00", None]),
            }
        )
    elif backend == "polars":
        monkeypatch.setattr(
            pl.DataFrame,
            "to_pandas",
            lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Polars must stay native")),
            raising=False,
        )
        engine = PolarsEngine()
        source = pl.DataFrame(
            {
                "count": pl.Series([1, None], dtype=pl.Int64),
                "amount": pl.Series([Decimal("1.25"), None], dtype=pl.Decimal(38, 2)),
                "enabled": pl.Series([True, None], dtype=pl.Boolean),
                "day": pl.Series([date(2026, 1, 1), None], dtype=pl.Date),
                "moment": pl.Series([datetime(2026, 1, 1, 12), None], dtype=pl.Datetime("us")),
            }
        )
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            """
            SELECT * FROM (VALUES
                (1::BIGINT, 1.25::DECIMAL(38, 2), TRUE, DATE '2026-01-01', TIMESTAMP '2026-01-01 12:00:00'),
                (NULL::BIGINT, NULL::DECIMAL(38, 2), NULL::BOOLEAN, NULL::DATE, NULL::TIMESTAMP)
            ) AS source("count", "amount", "enabled", "day", "moment")
            """
        )

    plan = [
        fill_step(bound_ref("c:source:0", "count", 0), {"kind": "integer", "value": "7"}, step_id="count"),
        fill_step(
            bound_ref("c:source:1", "amount", 1),
            {"kind": "decimal", "value": "2.50"},
            step_id="amount",
        ),
        fill_step(
            bound_ref("c:source:2", "enabled", 2),
            {"kind": "boolean", "value": False},
            step_id="enabled",
        ),
        fill_step(
            bound_ref("c:source:3", "day", 3),
            {"kind": "date", "value": "2026-08-05"},
            step_id="day",
        ),
        fill_step(
            bound_ref("c:source:4", "moment", 4),
            {"kind": "datetime", "value": "2026-08-05T18:20:00"},
            step_id="moment",
        ),
    ]

    try:
        live = source
        for operation in plan:
            live = engine.apply_transform(live, operation)
        generated = execute_generated(engine, source, plan)

        assert normalized_rows(generated) == normalized_rows(live)
        assert normalized_rows(live)[1] == (
            7,
            Decimal("2.50"),
            False,
            date(2026, 8, 5),
            datetime(2026, 8, 5, 18, 20),
        )
    finally:
        engine.close()


def test_pandas_fill_missing_keeps_duplicate_and_non_string_labels_positional() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        [[1.0, None, 10.0], [None, 3.0, None]],
        columns=pd.Index(["duplicate", "duplicate", 7], dtype="object"),
    )
    plan = [
        fill_step(
            bound_ref("c:source:1", "duplicate", 1),
            {"kind": "float", "value": "9"},
            step_id="fill-second-duplicate",
        ),
        fill_step(bound_ref("c:source:2", "7", 2), {"kind": "median"}, step_id="fill-non-string"),
    ]

    live = source
    for operation in plan:
        live = engine.apply_transform(live, operation)
    generated = execute_generated(engine, source, plan)

    assert list(live.columns) == ["duplicate", "duplicate", 7]
    assert normalized_rows(live) == [(1.0, 9.0, 10.0), (None, 3.0, 10.0)]
    assert normalized_rows(generated) == normalized_rows(live)


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_integer_median_preserves_values_above_javascript_safe_integer(backend: str) -> None:
    lower = 9_007_199_254_740_993
    median = 9_007_199_254_740_994
    upper = 9_007_199_254_740_995
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"value": pd.array([lower, None, upper], dtype="Int64")})
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"value": pl.Series([lower, None, upper], dtype=pl.Int64)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            f"SELECT * FROM (VALUES ({lower}::BIGINT), (NULL::BIGINT), ({upper}::BIGINT)) AS source(value)"
        )
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"})

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        live_values = [row[0] for row in rows(live)]
        generated_values = [row[0] for row in rows(generated)]
        assert all(isinstance(value, Integral) and not isinstance(value, bool) for value in live_values)
        assert all(isinstance(value, Integral) and not isinstance(value, bool) for value in generated_values)
        assert [int(value) for value in live_values] == [lower, median, upper]
        assert [int(value) for value in generated_values] == [lower, median, upper]
        assert normalized_rows(source) == [(lower,), (None,), (upper,)]
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_float_median_avoids_overflow(backend: str) -> None:
    value = 1e308
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"value": pd.Series([value, None, value], dtype="Float64")})
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"value": pl.Series([value, None, value], dtype=pl.Float64)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            f"SELECT * FROM (VALUES ({value!r}::DOUBLE), (NULL::DOUBLE), ({value!r}::DOUBLE)) AS source(value)"
        )
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"})

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert rows(live) == [(value,), (value,), (value,)]
        assert rows(generated) == rows(live)
        assert normalized_rows(source) == [(value,), (None,), (value,)]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("replacement", "expected"),
    [
        ({"kind": "median"}, Decimal("2.00")),
        ({"kind": "decimal", "value": "2.50"}, Decimal("2.50")),
    ],
)
def test_pandas_decimal_nan_is_filled_without_changing_present_values(
    replacement: dict[str, Any], expected: Decimal
) -> None:
    engine = PandasEngine()
    source_nan = Decimal("NaN")
    source = pd.DataFrame({"value": pd.Series([Decimal("1.00"), source_nan, None, Decimal("3.00")], dtype=object)})
    operation = fill_step(bound_ref("c:source:0", "value", 0), replacement)

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        expected_rows = [(Decimal("1.00"),), (expected,), (expected,), (Decimal("3.00"),)]
        assert rows(live) == expected_rows
        assert rows(generated) == expected_rows
        source_rows = rows(source)
        assert source_rows[0] == (Decimal("1.00"),)
        assert isinstance(source_rows[1][0], Decimal) and source_rows[1][0].is_nan()
        assert source_rows[2] == (None,)
        assert source_rows[3] == (Decimal("3.00"),)
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_decimal_median_preserves_38_digit_values(backend: str) -> None:
    lower = Decimal("99999999999999999999999999999999999997")
    median = Decimal("99999999999999999999999999999999999998")
    upper = Decimal("99999999999999999999999999999999999999")
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"value": pd.Series([lower, None, upper], dtype=pd.ArrowDtype(pa.decimal128(38, 0)))})
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"value": pl.Series([lower, None, upper], dtype=pl.Decimal(38, 0))})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            "SELECT * FROM (VALUES "
            f"({lower}::DECIMAL(38, 0)), (NULL::DECIMAL(38, 0)), ({upper}::DECIMAL(38, 0))"
            ") AS source(value)"
        )
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"})

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert all(isinstance(row[0], Decimal) for row in rows(live))
        assert all(isinstance(row[0], Decimal) for row in rows(generated))
        assert rows(live) == [(lower,), (median,), (upper,)]
        assert rows(generated) == rows(live)
        assert normalized_rows(source) == [(lower,), (None,), (upper,)]
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_integer_median_rejects_a_fractional_result(backend: str) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"value": pd.array([1, None, 2], dtype="Int64")})
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"value": pl.Series([1, None, 2], dtype=pl.Int64)})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql("SELECT * FROM (VALUES (1::BIGINT), (NULL::BIGINT), (2::BIGINT)) AS source(value)")
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"})

    try:
        with pytest.raises(EngineError, match="integer median is fractional"):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match="integer median is fractional"):
            execute_generated(engine, source, [operation])
        assert normalized_rows(source) == [(1,), (None,), (2,)]
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_decimal_median_rejects_rounding_to_the_column_scale(backend: str) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame(
            {
                "value": pd.Series(
                    [Decimal("1.25"), None, Decimal("1.26")],
                    dtype=pd.ArrowDtype(pa.decimal128(38, 2)),
                )
            }
        )
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"value": pl.Series([Decimal("1.25"), None, Decimal("1.26")], dtype=pl.Decimal(38, 2))})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql(
            "SELECT * FROM (VALUES (1.25::DECIMAL(38, 2)), (NULL::DECIMAL(38, 2)), "
            "(1.26::DECIMAL(38, 2))) AS source(value)"
        )
    operation = fill_step(bound_ref("c:source:0", "value", 0), {"kind": "median"})

    try:
        with pytest.raises(EngineError, match="decimal scale 2"):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match="decimal scale 2"):
            execute_generated(engine, source, [operation])
        assert normalized_rows(source) == [(Decimal("1.25"),), (None,), (Decimal("1.26"),)]
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_decimal_fill_rejects_rounding_to_the_column_scale(backend: str) -> None:
    if backend == "pandas":
        engine = PandasEngine()
        source = pd.DataFrame({"value": pd.Series([Decimal("1.25"), None], dtype=pd.ArrowDtype(pa.decimal128(38, 2)))})
    elif backend == "polars":
        engine = PolarsEngine()
        source = pl.DataFrame({"value": pl.Series([Decimal("1.25"), None], dtype=pl.Decimal(38, 2))})
    else:
        engine = DuckDBEngine()
        source = duckdb.sql("SELECT * FROM (VALUES (1.25::DECIMAL(38, 2)), (NULL::DECIMAL(38, 2))) AS source(value)")
    operation = fill_step(
        bound_ref("c:source:0", "value", 0),
        {"kind": "decimal", "value": "2.509"},
    )

    try:
        with pytest.raises(EngineError, match="decimal scale 2"):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match="decimal scale 2"):
            execute_generated(engine, source, [operation])
        assert normalized_rows(source) == [(Decimal("1.25"),), (None,)]
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
@pytest.mark.parametrize("column_aware", [False, True])
def test_datetime_fill_rejects_naive_and_aware_mismatches(backend: str, column_aware: bool) -> None:
    present = datetime(2026, 1, 1, 12, tzinfo=timezone.utc) if column_aware else datetime(2026, 1, 1, 12)
    replacement = "2026-08-05T18:20:00" if column_aware else "2026-08-05T18:20:00+02:00"
    if backend == "pandas":
        engine = PandasEngine()
        dtype = "datetime64[ns, UTC]" if column_aware else "datetime64[ns]"
        source = pd.DataFrame({"value": pd.Series([present, None], dtype=dtype)})
    elif backend == "polars":
        engine = PolarsEngine()
        dtype = pl.Datetime("us", "UTC") if column_aware else pl.Datetime("us")
        source = pl.DataFrame({"value": pl.Series([present, None], dtype=dtype)})
    else:
        engine = DuckDBEngine()
        raw_type = "TIMESTAMPTZ" if column_aware else "TIMESTAMP"
        source = duckdb.sql(
            f"SELECT * FROM (VALUES ({present.isoformat()!r}::{raw_type}), (NULL::{raw_type})) AS source(value)"
        )
    operation = fill_step(
        bound_ref("c:source:0", "value", 0),
        {"kind": "datetime", "value": replacement},
    )
    expected = "timezone-aware" if column_aware else "timezone-naive"

    try:
        with pytest.raises(EngineError, match=expected):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match=expected):
            execute_generated(engine, source, [operation])
    finally:
        engine.close()


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
@pytest.mark.parametrize(
    "replacement, expected",
    [
        ("2026-08-05T18:20:00", datetime(2026, 8, 5, 18, 20)),
        ("2026-08-05T18:20:00+00:00", datetime(2026, 8, 5, 18, 20, tzinfo=timezone.utc)),
        ("2026-08-05 18:20:00.1", datetime(2026, 8, 5, 18, 20, microsecond=100000)),
        ("2026-08-05T18:20:00.12Z", datetime(2026, 8, 5, 18, 20, microsecond=120000, tzinfo=timezone.utc)),
        ("2026-08-05T18:20:00.123Z", datetime(2026, 8, 5, 18, 20, microsecond=123000, tzinfo=timezone.utc)),
        ("2026-08-05T18:20:00.1234Z", datetime(2026, 8, 5, 18, 20, microsecond=123400, tzinfo=timezone.utc)),
        ("2026-08-05T18:20:00.12345Z", datetime(2026, 8, 5, 18, 20, microsecond=123450, tzinfo=timezone.utc)),
        ("2026-08-05T18:20:00.123456Z", datetime(2026, 8, 5, 18, 20, microsecond=123456, tzinfo=timezone.utc)),
        ("2026-08-05T20:50:00+0230", datetime(2026, 8, 5, 18, 20, tzinfo=timezone.utc)),
        ("2026-08-05T15:50:00-0230", datetime(2026, 8, 5, 18, 20, tzinfo=timezone.utc)),
        ("2026-08-06T18:19:00+23:59", datetime(2026, 8, 5, 18, 20, tzinfo=timezone.utc)),
        ("2026-08-04T18:21:00-2359", datetime(2026, 8, 5, 18, 20, tzinfo=timezone.utc)),
        ("2026-08-05T18:20:00-0000", datetime(2026, 8, 5, 18, 20, tzinfo=timezone.utc)),
    ],
)
def test_datetime_fill_accepts_matching_awareness(backend: str, replacement: str, expected: datetime) -> None:
    column_aware = expected.tzinfo is not None
    present = datetime(2026, 1, 1, 12, tzinfo=timezone.utc) if column_aware else datetime(2026, 1, 1, 12)
    if backend == "pandas":
        engine = PandasEngine()
        dtype = "datetime64[ns, UTC]" if column_aware else "datetime64[ns]"
        source = pd.DataFrame({"value": pd.Series([present, None], dtype=dtype)})
    elif backend == "polars":
        engine = PolarsEngine()
        dtype = pl.Datetime("us", "UTC") if column_aware else pl.Datetime("us")
        source = pl.DataFrame({"value": pl.Series([present, None], dtype=dtype)})
    else:
        engine = DuckDBEngine()
        raw_type = "TIMESTAMPTZ" if column_aware else "TIMESTAMP"
        source = duckdb.sql(
            f"SELECT * FROM (VALUES ({present.isoformat()!r}::{raw_type}), (NULL::{raw_type})) AS source(value)"
        )
    operation = fill_step(
        bound_ref("c:source:0", "value", 0),
        {"kind": "datetime", "value": replacement},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert rows(live)[1][0] == expected
        assert rows(generated)[1][0] == expected
        assert normalized_rows(source)[1] == (None,)
    finally:
        engine.close()


def test_duckdb_uuid_fill_promotes_the_column_to_varchar() -> None:
    engine = DuckDBEngine()
    identifier = "123e4567-e89b-12d3-a456-426614174000"
    source = duckdb.sql(f"SELECT * FROM (VALUES ({identifier!r}::UUID), (NULL::UUID)) AS source(value)")
    operation = fill_step(
        bound_ref("c:source:0", "value", 0),
        {"kind": "string", "value": "unknown"},
    )

    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])

        assert rows(live) == [(identifier,), ("unknown",)]
        assert rows(generated) == rows(live)
    finally:
        engine.close()


_POLARS_NATIVE_MEDIAN_CASES = [
    pytest.param(pl.Int8, -128, -126, -127, -127, id="int8-minimum"),
    pytest.param(pl.Int64, -(2**63), 2**63 - 2, -1, -(2**63) + 1, id="int64-full-range"),
    pytest.param(pl.UInt64, 2**64 - 3, 2**64 - 1, 2**64 - 2, 2**64 - 2, id="uint64-maximum"),
    pytest.param(pl.UInt64, 1, 3, 2, 2, id="uint64-small"),
    pytest.param(pl.Int128, -(2**127), 2**127 - 2, -1, -(2**127) + 1, id="int128-full-range"),
    pytest.param(pl.Int128, 1, 3, 2, 2, id="int128-small"),
    pytest.param(
        pl.Decimal(38, 2),
        Decimal("100000000000000000000000000000000001.25"),
        Decimal("100000000000000000000000000000000001.27"),
        Decimal("100000000000000000000000000000000001.26"),
        Decimal("100000000000000000000000000000000001.26"),
        id="decimal38",
    ),
]


@pytest.mark.parametrize("dtype,lower,upper,median,fractional_upper", _POLARS_NATIVE_MEDIAN_CASES)
@pytest.mark.parametrize("lazy", [False, True])
@pytest.mark.parametrize("empty", [False, True])
def test_polars_grouped_median_preserves_native_endpoints_and_empty_groups(
    dtype: Any,
    lower: Any,
    upper: Any,
    median: Any,
    fractional_upper: Any,
    lazy: bool,
    empty: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from openwrangler_runtime._column_binding import bind_step
    from openwrangler_runtime.lineage import source_lineage
    from openwrangler_runtime.operations import validate_step

    groups = ["even"] * 3 + [None] * 4 + ["missing"] * 2 + ["complete"] * 2
    values = [lower, None, upper, lower, None, median, upper, None, None, lower, fractional_upper]
    expected_values = [lower, median, upper, lower, median, median, upper, None, None, lower, fractional_upper]
    source = pl.DataFrame(
        {
            "group": pl.Series(groups, dtype=pl.String),
            "second": pl.Series([None] * len(values), dtype=pl.String),
            "value": pl.Series(values, dtype=dtype),
            "__ow_grouped_lower": range(len(values)),
        }
    )
    expected = source.with_columns(pl.Series("value", expected_values, dtype=dtype))
    if empty:
        source, expected = source.head(0), expected.head(0)
    before = source.clone()
    frame = source.lazy() if lazy else source
    engine = PolarsEngine()
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    operation = bind_step(
        validate_step(
            {
                "id": "native-median",
                "kind": "fillMissingValues",
                "params": {
                    "column": lineage[2],
                    "replacement": {"kind": "groupedStatistic", "keys": lineage[:2], "statistic": "median"},
                },
            }
        ),
        schema,
        lineage,
    )
    engine.validate_transform_preflight(frame, operation, engine.shape(frame))

    def reject_collect(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("Grouped median plan construction must not collect its lazy input")

    with monkeypatch.context() as scoped:
        if lazy:
            scoped.setattr(pl.LazyFrame, "collect", reject_collect)
            scoped.setattr(pl, "collect_all", reject_collect)
        live = engine.apply_transform(frame, operation)
        generated = execute_generated(engine, frame, [operation])
    for actual in [live, generated]:
        if lazy:
            assert isinstance(actual, pl.LazyFrame)
            actual = actual.collect(engine="streaming")
        assert_frame_equal(actual, expected)
    assert_frame_equal(source, before)


@pytest.mark.parametrize("dtype,lower,upper,median,fractional_upper", _POLARS_NATIVE_MEDIAN_CASES)
@pytest.mark.parametrize("lazy", [False, True])
def test_polars_grouped_median_rejects_unrepresentable_native_midpoints(
    dtype: Any,
    lower: Any,
    upper: Any,
    median: Any,
    fractional_upper: Any,
    lazy: bool,
) -> None:
    del upper, median
    source = pl.DataFrame({"group": ["x"] * 3, "value": pl.Series([lower, None, fractional_upper], dtype=dtype)})
    before = source.clone()
    frame = source.lazy() if lazy else source
    engine = PolarsEngine()
    operation = grouped_step("median", 1, [(0, "group")])
    with pytest.raises((EngineError, ValueError), match="fractional|represented exactly|scale"):
        normalized_rows(engine.apply_transform(frame, operation))
    with pytest.raises((EngineError, ValueError), match="fractional|represented exactly|scale"):
        normalized_rows(execute_generated(engine, frame, [operation]))
    assert_frame_equal(source, before)


@pytest.mark.parametrize("direction", ["forward", "backward"])
def test_pandas_directional_fill_preserves_exact_sparse_order(direction: str) -> None:
    source = pd.DataFrame(
        {
            "order": pd.Series([0, 2**53 + 4, 2**53 + 3], dtype=object).astype(pd.SparseDtype("uint64", 0)),
            "value": pd.Series([10, None, 20], dtype="Int64"),
        }
    )
    source.index = pd.Index(["same"] * 3, name="source")
    before = source.copy(deep=True)
    operation = fill_step(
        bound_ref("c:source:1", "value", 1),
        {
            "kind": "directional",
            "direction": direction,
            "orderBy": [{"column": bound_ref("c:source:0", "order", 0), "direction": "asc", "nulls": "last"}],
        },
    )
    expected = pd.Series(
        [10, 20 if direction == "forward" else None, 20], index=source.index, name="value", dtype="Int64"
    )
    engine = PandasEngine()
    for result in [engine.apply_transform(source, operation), execute_generated(engine, source, [operation])]:
        pd.testing.assert_series_equal(result["value"], expected)
        pd.testing.assert_series_equal(result["order"], source["order"])
    pd.testing.assert_frame_equal(source, before)


@pytest.mark.parametrize("direction", ["forward", "backward"])
def test_pandas_directional_fill_uses_logical_dictionary_order_through_custom_code(direction: str) -> None:
    from openwrangler_runtime._column_binding import bind_step
    from openwrangler_runtime.lineage import source_lineage
    from openwrangler_runtime.operations import validate_step

    first = pa.DictionaryArray.from_arrays(
        pa.array([0, 1, 2, 3, None], type=pa.int8()), pa.array(["b", None, "a", "b"])
    )
    second = pa.DictionaryArray.from_arrays(
        pa.array([0, 1, 2, 3, None], type=pa.int8()), pa.array(["b", "a", None, "b"])
    )
    source = pd.DataFrame(
        {
            "order": pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array([first, second]))),
            "value": [1.0, None, 3.0, None, 5.0, None, 7.0, None, 9.0, None],
            "tie": [0, 1] * 5,
        }
    )
    source.index = pd.Index(["same"] * 10, name="source")
    before = source.copy(deep=True)
    expected = source.copy()
    expected["order"] = source["order"].astype(pd.ArrowDtype(pa.string()))
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    fill = bind_step(
        validate_step(
            {
                "id": "dictionary-order",
                "kind": "fillMissingValues",
                "params": {
                    "column": lineage[1],
                    "replacement": {
                        "kind": "directional",
                        "direction": direction,
                        "orderBy": [
                            {"column": lineage[0], "direction": "asc", "nulls": "first"},
                            {"column": lineage[2], "direction": "desc", "nulls": "last"},
                        ],
                    },
                },
            }
        ),
        schema,
        lineage,
    )
    custom = {
        "id": "private-names",
        "kind": "customCode",
        "params": {
            "code": (
                "if '_open_wrangler_dictionary_values' in globals():\n"
                "    raise RuntimeError('private helper leaked')\n"
                "_open_wrangler_prepare_dictionary_rows = 99\nresult = df\n"
            )
        },
    }
    operations = [fill, custom, {**fill, "id": "second-fill"}]
    live = source
    for operation in operations:
        live = engine.apply_transform(live, operation)
        expected = engine.apply_transform(expected, operation)
    namespace: dict[str, Any] = {
        "_open_wrangler_dictionary_values": "caller collision",
        "_filter_series_0": "caller collision",
    }
    exec(engine.compile_plan(operations), namespace)
    for actual in [live, namespace["clean_data"](source)]:
        pd.testing.assert_series_equal(actual["value"], expected["value"])
        assert actual.index.equals(source.index)
        assert (
            cast(pd.arrays.ArrowExtensionArray, actual["order"].array)
            .__arrow_array__()
            .equals(cast(pd.arrays.ArrowExtensionArray, source["order"].array).__arrow_array__())
        )
    assert (
        cast(pd.arrays.ArrowExtensionArray, source["order"].array)
        .__arrow_array__()
        .equals(cast(pd.arrays.ArrowExtensionArray, before["order"].array).__arrow_array__())
    )
    pd.testing.assert_series_equal(source["value"], before["value"])


def _pandas_dictionary_fill_series(values: list[Any], arrow_type: Any) -> pd.Series:
    chunks = []
    for part in [values[: len(values) // 2], values[len(values) // 2 :]]:
        dictionary = []
        for value in part:
            if value is not None and value not in dictionary:
                dictionary.append(value)
        dictionary = [*dictionary, None, *(dictionary[:1])]
        if chunks:
            dictionary.reverse()
        codes = [
            (dictionary.index(None) if index % 2 else None) if value is None else dictionary.index(value)
            for index, value in enumerate(part)
        ]
        chunks.append(
            pa.DictionaryArray.from_arrays(pa.array(codes, type=pa.uint8()), pa.array(dictionary, type=arrow_type))
        )
    return pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks)))


def _pandas_dictionary_fill_case(family: str) -> tuple[Any, Any, Any, dict[str, Any]]:
    return {
        "string": (pa.string(), "a", "b", {"kind": "string", "value": "filled"}),
        "large_string": (pa.large_string(), "a", "b", {"kind": "string", "value": "filled"}),
        "integer": (pa.int64(), 2**53 + 1, 7, {"kind": "integer", "value": "11"}),
        "unsigned": (pa.uint64(), 2**64 - 1, 7, {"kind": "integer", "value": "11"}),
        "float": (pa.float64(), 2.5, 0.5, {"kind": "float", "value": "7.25"}),
        "decimal": (
            pa.decimal128(30, 6),
            Decimal("2.000001"),
            Decimal("1.000001"),
            {"kind": "decimal", "value": "7.250000"},
        ),
        "boolean": (pa.bool_(), True, False, {"kind": "boolean", "value": False}),
        "date": (pa.date32(), date(2024, 1, 1), date(2024, 2, 1), {"kind": "date", "value": "2026-09-07"}),
        "timestamp": (
            pa.timestamp("us", "UTC"),
            datetime(2024, 1, 1, tzinfo=timezone.utc),
            datetime(2024, 2, 1, tzinfo=timezone.utc),
            {"kind": "datetime", "value": "2026-09-07T12:00:00Z"},
        ),
        "duration": (pa.duration("us"), timedelta(days=2), timedelta(seconds=1), {}),
    }[family]


def _pandas_fill_public_outputs(source: pd.DataFrame, replacement: dict[str, Any]) -> list[pd.DataFrame]:
    from pickle import dumps
    from types import SimpleNamespace

    from openwrangler_runtime._column_binding import bind_step
    from openwrangler_runtime.lineage import source_lineage
    from openwrangler_runtime.operations import validate_step

    engine = PandasEngine()
    schema = engine.schema(source)
    column: dict[str, str | int] = {"id": "c:source:0", "name": str(source.columns[0])}
    operation = bind_step(
        validate_step(fill_step(column, replacement)),
        schema,
        source_lineage(schema),
    )
    before = source.copy(deep=True)
    session = cast(Any, SimpleNamespace(engine=engine, session_id="dictionary-fill"))
    results = [
        engine.apply_transform(source, operation),
        engine._visible_frame(
            SessionManager._apply_transform_with_row_ids(
                session, source, operation, {"rows": len(source), "columns": source.shape[1]}
            )
        ),
        execute_generated(engine, source, [operation]),
    ]
    for frame in [source, *results]:
        assert frame.index.equals(before.index)
        assert frame.columns.equals(before.columns)
        for position in range(source.shape[1]):
            if frame is not source and position == 0:
                continue
            original = before.iloc[:, position]
            actual = frame.iloc[:, position]
            if isinstance(original.dtype, pd.ArrowDtype):
                assert actual.dtype == original.dtype
                actual_array = cast(Any, actual.array).__arrow_array__()
                original_array = cast(Any, original.array).__arrow_array__()
                # Arrow equality treats valid NaN as unequal, including in unchanged codebooks.
                assert actual_array.equals(original_array) or dumps(actual_array) == dumps(original_array)
            elif isinstance(original.dtype, pd.CategoricalDtype):
                assert actual.dtype == original.dtype
                pd.testing.assert_series_equal(actual.cat.codes, original.cat.codes)
                assert actual.cat.categories.equals(original.cat.categories)
            else:
                pd.testing.assert_series_equal(actual, original)
    return results


@pytest.mark.parametrize(
    "family", ["string", "large_string", "integer", "unsigned", "float", "decimal", "boolean", "date", "timestamp"]
)
@pytest.mark.parametrize("shape", ["missing", "all-null", "empty", "present"])
def test_pandas_dictionary_typed_fill_preserves_logical_values_and_noop_storage(family: str, shape: str) -> None:
    arrow_type, first, second, replacement = _pandas_dictionary_fill_case(family)
    values = {
        "missing": [first, None, second, None],
        "all-null": [None] * 4,
        "empty": [],
        "present": [first, second] * 2,
    }[shape]
    source = pd.DataFrame({"value": _pandas_dictionary_fill_series(values, arrow_type)})
    source["untouched"] = source["value"].array
    source.index = pd.Index(["same"] * len(source), name="source")
    logical_dtype = (
        pd.StringDtype(storage="python") if family in {"string", "large_string"} else pd.ArrowDtype(arrow_type)
    )
    control = pd.Series(values, index=source.index, name="value", dtype=logical_dtype)
    operation = fill_step(bound_ref("c:source:0", "value", 0), replacement)
    expected = PandasEngine().apply_transform(control.to_frame(), operation)["value"]
    for result in _pandas_fill_public_outputs(source, replacement):
        if shape in {"empty", "present"}:
            assert result["value"].dtype == source["value"].dtype
            assert (
                cast(Any, result["value"].array)
                .__arrow_array__()
                .equals(cast(Any, source["value"].array).__arrow_array__())
            )
        else:
            pd.testing.assert_series_equal(result["value"], expected)


@pytest.mark.parametrize(
    "family", ["string", "large_string", "integer", "unsigned", "float", "decimal", "boolean", "date", "timestamp"]
)
@pytest.mark.parametrize("encoded_role", ["target", "donors", "both"])
def test_pandas_dictionary_fallback_fills_only_selected_values_in_priority_order(
    family: str, encoded_role: str
) -> None:
    arrow_type, first, second, _ = _pandas_dictionary_fill_case(family)
    columns = {
        "value": [first, None, None, None] * 2,
        "first": [second, second, None, None] * 2,
        "second": [first, first, first, None] * 2,
    }
    source = pd.DataFrame(
        {
            name: _pandas_dictionary_fill_series(values, arrow_type)
            if (name == "value" and encoded_role != "donors") or (name != "value" and encoded_role != "target")
            else pd.Series(values, dtype=pd.ArrowDtype(arrow_type))
            for name, values in columns.items()
        }
    )
    source.index = pd.MultiIndex.from_tuples([("same", index % 2) for index in range(8)], names=["outer", "inner"])
    replacement = {
        "kind": "fallbackColumns",
        "columns": [{"id": "c:source:1", "name": "first"}, {"id": "c:source:2", "name": "second"}],
    }
    expected_dtype = (
        pd.StringDtype(storage="python")
        if family in {"string", "large_string"} and encoded_role != "donors"
        else pd.ArrowDtype(arrow_type)
    )
    expected = pd.Series([first, second, first, None] * 2, index=source.index, name="value", dtype=expected_dtype)
    for result in _pandas_fill_public_outputs(source, replacement):
        pd.testing.assert_series_equal(result["value"], expected)


@pytest.mark.parametrize(
    "family",
    ["string", "large_string", "integer", "unsigned", "float", "decimal", "boolean", "date", "timestamp", "duration"],
)
def test_pandas_grouped_fill_uses_dictionary_keys_without_changing_them(family: str) -> None:
    arrow_type, first, second, _ = _pandas_dictionary_fill_case(family)
    source = pd.DataFrame(
        {
            "value": pd.Series([1.0, None, 5.0, None, None, 9.0, None, 3.0], dtype="Float64"),
            "key": _pandas_dictionary_fill_series([first, None, None, second, first, second, first, None], arrow_type),
        }
    )
    source.index = pd.Index(["same"] * 8, name="source")
    expected = pd.Series([1.0, 4.0, 5.0, 9.0, 1.0, 9.0, 1.0, 3.0], index=source.index, name="value", dtype="Float64")
    replacement = {"kind": "groupedStatistic", "keys": [{"id": "c:source:1", "name": "key"}], "statistic": "mean"}
    for result in _pandas_fill_public_outputs(source, replacement):
        pd.testing.assert_series_equal(result["value"], expected)


@pytest.mark.parametrize(
    "family,statistic",
    [
        ("string", "mostFrequent"),
        ("boolean", "mostFrequent"),
        ("integer", "median"),
        ("decimal", "median"),
        ("float", "mean"),
    ],
)
@pytest.mark.parametrize("grouped", [False, True])
def test_pandas_dictionary_statistical_fill_uses_logical_target(family: str, statistic: str, grouped: bool) -> None:
    arrow_type, first, _, _ = _pandas_dictionary_fill_case(family)
    source = pd.DataFrame(
        {"value": _pandas_dictionary_fill_series([first, None, first, None], arrow_type), "key": [0] * 4}
    )
    replacement = (
        {"kind": "groupedStatistic", "keys": [{"id": "c:source:1", "name": "key"}], "statistic": statistic}
        if grouped
        else {"kind": statistic}
    )
    expected_dtype = pd.StringDtype(storage="python") if family == "string" else pd.ArrowDtype(arrow_type)
    expected = pd.Series([first] * 4, name="value", dtype=expected_dtype)
    for result in _pandas_fill_public_outputs(source, replacement):
        pd.testing.assert_series_equal(result["value"], expected)


@pytest.mark.parametrize("family", ["string", "integer", "decimal", "date", "timestamp", "duration"])
@pytest.mark.parametrize("fills", [False, True])
def test_pandas_dictionary_directional_fill_retains_unfilled_target(family: str, fills: bool) -> None:
    arrow_type, first, second, _ = _pandas_dictionary_fill_case(family)
    source = pd.DataFrame(
        {"value": _pandas_dictionary_fill_series([first, None, None, second] * 2, arrow_type), "order": range(8)}
    )
    replacement = {
        "kind": "directional",
        "direction": "forward",
        "orderBy": [{"column": {"id": "c:source:1", "name": "order"}, "direction": "asc", "nulls": "last"}],
        "maxGap": 2 if fills else 1,
    }
    expected_dtype = pd.StringDtype(storage="python") if family == "string" else pd.ArrowDtype(arrow_type)
    expected = pd.Series([first, first, first, second] * 2, name="value", dtype=expected_dtype)
    for result in _pandas_fill_public_outputs(source, replacement):
        if fills:
            pd.testing.assert_series_equal(result["value"], expected)
        else:
            assert result["value"].dtype == source["value"].dtype
            assert (
                cast(Any, result["value"].array)
                .__arrow_array__()
                .equals(cast(Any, source["value"].array).__arrow_array__())
            )


@pytest.mark.parametrize(
    "family,unit,ticks",
    [
        ("duration", "ns", -(2**63)),
        ("duration", "us", -(2**63)),
        ("timestamp", "ns", -(2**63)),
        ("numpy", "s", 1),
        ("numpy", "2s", 1),
    ],
)
@pytest.mark.parametrize("direction", ["forward", "backward"])
def test_pandas_directional_fill_preserves_temporal_category_storage(family, unit, ticks, direction) -> None:
    import numpy as np

    if family == "numpy" and unit == "2s" and tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1):
        pytest.skip("Pandas 3.1 rejects timedelta64 unit multipliers in Index")
    if family == "numpy":
        categories = pd.Index(np.array([ticks, 0], dtype=np.int64).view(f"timedelta64[{unit}]"))
    else:
        arrow_type = pa.duration(unit) if family == "duration" else pa.timestamp(unit)
        categories = pd.Index(pd.Series(pa.array([ticks, 0], type=arrow_type), dtype=pd.ArrowDtype(arrow_type)))
    codes = [0, -1, -1, 1] if direction == "forward" else [1, -1, -1, 0]
    expected_codes = [0, 0, 0, 1] if direction == "forward" else [1, 0, 0, 0]
    source = pd.DataFrame(
        {"value": pd.Categorical.from_codes(codes, categories=categories, ordered=True), "order": range(4)}
    )
    source.index = pd.Index(["same"] * 4, name="retained")
    source.attrs["origin"] = "retained"
    expected = source.copy(deep=True)
    expected["value"] = pd.Categorical.from_codes(expected_codes, categories=categories, ordered=True)
    replacement = {
        "kind": "directional",
        "direction": direction,
        "orderBy": [{"column": {"id": "c:source:1", "name": "order"}, "direction": "asc", "nulls": "last"}],
        "maxGap": 2,
    }
    for result in _pandas_fill_public_outputs(source, replacement):
        assert result["value"].dtype == expected["value"].dtype
        assert result["value"].cat.codes.tolist() == expected_codes
        assert result["value"].cat.categories.equals(categories)
        pd.testing.assert_series_equal(result["order"], expected["order"])
        assert result.attrs == source.attrs


@pytest.mark.parametrize("strategy", ["fallback", "grouped", "linear"])
@pytest.mark.parametrize("fills", [False, True])
def test_pandas_dictionary_fill_retains_storage_when_no_donor_can_fill(strategy: str, fills: bool) -> None:
    values = [1.0, None, None, 4.0] * 2 if strategy == "linear" else [None] * 8
    source = pd.DataFrame(
        {
            "value": _pandas_dictionary_fill_series(values, pa.float64()),
            "other": range(8),
            "fallback": pd.Series([2.0 if fills else None] * 8, dtype="Float64"),
        }
    )
    if strategy == "grouped" and fills:
        source.isetitem(0, _pandas_dictionary_fill_series([2.0, None] * 4, pa.float64()))
    replacement = {
        "fallback": {"kind": "fallbackColumns", "columns": [{"id": "c:source:2", "name": "fallback"}]},
        "grouped": {
            "kind": "groupedStatistic",
            "keys": [{"id": "c:source:2", "name": "fallback"}],
            "statistic": "mean",
        },
        "linear": {
            "kind": "linearInterpolation",
            "coordinate": {"id": "c:source:1", "name": "other"},
            "maxGap": 2 if fills else 1,
        },
    }[strategy]
    expected = pd.Series(
        [1.0, 2.0, 3.0, 4.0] * 2 if strategy == "linear" else [2.0] * 8, name="value", dtype=pd.ArrowDtype(pa.float64())
    )
    for result in _pandas_fill_public_outputs(source, replacement):
        if fills:
            pd.testing.assert_series_equal(result["value"], expected)
        else:
            assert result["value"].dtype == source["value"].dtype
            assert (
                cast(Any, result["value"].array)
                .__arrow_array__()
                .equals(cast(Any, source["value"].array).__arrow_array__())
            )


@pytest.mark.parametrize("arrow_type", [pa.date32(), pa.date64()])
@pytest.mark.parametrize("strategy", ["literal", "fallback"])
@pytest.mark.parametrize("values", [[], [None, None], [date(2024, 1, 1), None]])
def test_pandas_arrow_date_fill_matches_native_type_in_generated_code(
    arrow_type: Any, strategy: str, values: list[Any]
) -> None:
    source = pd.DataFrame(
        {
            "value": pd.Series(values, dtype=pd.ArrowDtype(arrow_type)),
            "fallback": pd.Series([date(2026, 9, 7)] * len(values), dtype=pd.ArrowDtype(arrow_type)),
        }
    )
    replacement = (
        {"kind": "date", "value": "2026-09-07"}
        if strategy == "literal"
        else {"kind": "fallbackColumns", "columns": [{"id": "c:source:1", "name": "fallback"}]}
    )
    expected = pd.Series(
        [date(2026, 9, 7) if value is None else value for value in values],
        name="value",
        dtype=pd.ArrowDtype(arrow_type),
    )
    for result in _pandas_fill_public_outputs(source, replacement):
        pd.testing.assert_series_equal(result["value"], expected)


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize("case", ["decimal-scale", "decimal-capacity", "timestamp"])
def test_pandas_dictionary_fill_checks_typed_literals_before_noop(case: str, missing: bool) -> None:
    from types import SimpleNamespace

    arrow_type, value, replacement, diagnostic = {
        "decimal-scale": (
            pa.decimal128(6, 2),
            Decimal("1.00"),
            {"kind": "decimal", "value": "2.345"},
            "decimal scale 2",
        ),
        "decimal-capacity": (
            pa.decimal128(6, 2),
            Decimal("1.00"),
            {"kind": "decimal", "value": "123456.00"},
            r"DECIMAL\(6, 2\)",
        ),
        "timestamp": (
            pa.timestamp("us", "UTC"),
            datetime(2024, 1, 1, tzinfo=timezone.utc),
            {"kind": "datetime", "value": "2026-01-01T00:00:00"},
            "timezone-aware",
        ),
    }[case]
    source = pd.DataFrame(
        {"value": _pandas_dictionary_fill_series([value, None if missing else value] * 2, arrow_type)}
    )
    before = cast(Any, source["value"].array).__arrow_array__()
    engine = PandasEngine()
    operation = fill_step(bound_ref("c:source:0", "value", 0), replacement)
    with pytest.raises(EngineError, match=diagnostic):
        engine.apply_transform(source, operation)
    with pytest.raises(ValueError, match=diagnostic):
        execute_generated(engine, source, [operation])
    session = cast(Any, SimpleNamespace(engine=engine, session_id="dictionary-fill-refusal"))
    with pytest.raises(EngineError, match=diagnostic):
        SessionManager._apply_transform_with_row_ids(session, source, operation, {"rows": 4, "columns": 1})
    assert cast(Any, source["value"].array).__arrow_array__().equals(before)


@pytest.mark.parametrize("selected", [False, True])
def test_pandas_dictionary_fallback_validates_only_selected_decimal_values(selected: bool) -> None:
    source = pd.DataFrame(
        {
            "value": _pandas_dictionary_fill_series(
                [Decimal("1.00"), None if selected else Decimal("1.00")] * 2, pa.decimal128(6, 2)
            ),
            "fallback": _pandas_dictionary_fill_series([Decimal("2.345")] * 4, pa.decimal128(7, 3)),
        }
    )
    operation = fill_step(
        bound_ref("c:source:0", "value", 0),
        {"kind": "fallbackColumns", "columns": [bound_ref("c:source:1", "fallback", 1)]},
    )
    engine = PandasEngine()
    if selected:
        with pytest.raises(EngineError, match="decimal scale 2"):
            engine.apply_transform(source, operation)
        with pytest.raises(ValueError, match="decimal scale 2"):
            execute_generated(engine, source, [operation])
    else:
        for result in [engine.apply_transform(source, operation), execute_generated(engine, source, [operation])]:
            assert result["value"].dtype == source["value"].dtype
            assert (
                cast(Any, result["value"].array)
                .__arrow_array__()
                .equals(cast(Any, source["value"].array).__arrow_array__())
            )


def test_pandas_dictionary_linear_fill_validates_coordinates_before_noop() -> None:
    source = pd.DataFrame(
        {"value": _pandas_dictionary_fill_series([1.0, 2.0] * 2, pa.float64()), "coordinate": [0] * 4}
    )
    operation = fill_step(
        bound_ref("c:source:0", "value", 0),
        {"kind": "linearInterpolation", "coordinate": bound_ref("c:source:1", "coordinate", 1)},
    )
    with pytest.raises(EngineError, match="unique coordinate"):
        PandasEngine().apply_transform(source, operation)
    with pytest.raises(ValueError, match="unique coordinate"):
        execute_generated(PandasEngine(), source, [operation])


def test_pandas_dictionary_fill_mixed_plan_preserves_private_helpers_and_source() -> None:
    source = pd.DataFrame(
        {
            "value": _pandas_dictionary_fill_series([1.0, None, None, 4.0] * 2, pa.float64()),
            "fallback": _pandas_dictionary_fill_series([None, 2.0, None, None] * 2, pa.float64()),
            "order": range(8),
        }
    )
    source.index = pd.Index(["same"] * 8, name="source")
    before = source.copy(deep=True)
    operations = [
        fill_step(
            bound_ref("c:source:0", "value", 0),
            {"kind": "fallbackColumns", "columns": [bound_ref("c:source:1", "fallback", 1)]},
        ),
        {
            "id": "isolated",
            "kind": "customCode",
            "params": {
                "code": (
                    "if '_open_wrangler_dictionary_values' in globals():\n"
                    "    raise RuntimeError('private helper leaked')\n"
                    "_open_wrangler_fill_missing_directional = 99\nresult = df\n"
                )
            },
        },
        fill_step(
            bound_ref("c:source:0", "value", 0),
            {
                "kind": "directional",
                "direction": "forward",
                "orderBy": [{"column": bound_ref("c:source:2", "order", 2), "direction": "asc", "nulls": "last"}],
            },
            step_id="directional",
        ),
    ]
    engine = PandasEngine()
    live = source
    for operation in operations:
        live = engine.apply_transform(live, operation)
    namespace: dict[str, Any] = {"_open_wrangler_dictionary_values": "caller collision"}
    code = engine.compile_plan(operations)
    assert "openwrangler_runtime" not in code
    exec(code, namespace)
    expected = pd.Series([1.0, 2.0, 2.0, 4.0] * 2, index=source.index, name="value", dtype=pd.ArrowDtype(pa.float64()))
    for actual in [live, namespace["clean_data"](source)]:
        pd.testing.assert_series_equal(actual["value"], expected)
        pd.testing.assert_series_equal(actual["order"], source["order"])
        assert actual["fallback"].dtype == source["fallback"].dtype
        assert (
            cast(Any, actual["fallback"].array)
            .__arrow_array__()
            .equals(cast(Any, before["fallback"].array).__arrow_array__())
        )
    for name in ["value", "fallback"]:
        assert cast(Any, source[name].array).__arrow_array__().equals(cast(Any, before[name].array).__arrow_array__())


@pytest.mark.parametrize("family", ["decimal", "timestamp"])
@pytest.mark.parametrize("empty", [False, True])
def test_pandas_dictionary_fallback_uses_declared_type_without_present_target_values(family: str, empty: bool) -> None:
    arrow_type, value, _, _ = _pandas_dictionary_fill_case(family)
    size = 0 if empty else 4
    source = pd.DataFrame(
        {
            "value": _pandas_dictionary_fill_series([None] * size, arrow_type),
            "fallback": _pandas_dictionary_fill_series([value] * size, arrow_type),
        }
    )
    replacement = {"kind": "fallbackColumns", "columns": [{"id": "c:source:1", "name": "fallback"}]}
    expected = pd.Series([value] * size, name="value", dtype=pd.ArrowDtype(arrow_type))
    for actual in _pandas_fill_public_outputs(source, replacement):
        if empty:
            assert actual["value"].dtype == source["value"].dtype
            assert (
                cast(Any, actual["value"].array)
                .__arrow_array__()
                .equals(cast(Any, source["value"].array).__arrow_array__())
            )
        else:
            pd.testing.assert_series_equal(actual["value"], expected)


@pytest.mark.parametrize("strategy", ["constant", "fallback", "directional", "mostFrequent", "grouped"])
def test_pandas_numpy_nat_fill_matches_generated_code(strategy: str) -> None:
    import numpy as np

    source = pd.DataFrame(
        {
            "value": pd.Series(
                ["kept", np.datetime64("NaT", "ns"), np.timedelta64("NaT", "ns"), None, "kept"], dtype=object
            ),
            "order": range(5),
            "donor": pd.Series(["unused", "filled", "filled", "filled", "unused"], dtype=object),
            "group": ["same"] * 5,
        }
    )
    source.index = pd.Index(["same"] * 5, name="original")
    source.attrs["origin"] = "preserved"
    replacement: dict[str, Any] = {
        "constant": {"kind": "string", "value": "filled"},
        "fallback": {"kind": "fallbackColumns", "columns": [{"id": "c:source:2", "name": "donor"}]},
        "directional": {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [{"column": {"id": "c:source:1", "name": "order"}, "direction": "asc", "nulls": "last"}],
        },
        "mostFrequent": {"kind": "mostFrequent"},
        "grouped": {
            "kind": "groupedStatistic",
            "statistic": "mostFrequent",
            "keys": [{"id": "c:source:3", "name": "group"}],
        },
    }[strategy]
    filled = "filled" if strategy in {"constant", "fallback"} else "kept"
    expected = pd.Series(["kept", filled, filled, filled, "kept"], index=source.index, name="value", dtype=object)
    for actual in _pandas_fill_public_outputs(source, replacement):
        pd.testing.assert_series_equal(actual["value"], expected)
        assert actual.attrs == source.attrs


def test_pandas_dictionary_fill_treats_valid_nan_and_null_entries_as_missing() -> None:
    from pickle import dumps

    array = pa.DictionaryArray.from_arrays(
        pa.array([0, 1, 2, None], type=pa.uint8()),
        pa.array([float("nan"), None, -0.0], type=pa.float64(), from_pandas=False),
    )
    source = pd.DataFrame({"value": pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array([array, array])))})
    source["untouched"] = source["value"].array
    before = dumps(cast(Any, source["value"].array).__arrow_array__())
    expected = pd.Series([7.0, 7.0, -0.0, 7.0] * 2, name="value", dtype=pd.ArrowDtype(pa.float64()))
    for actual in _pandas_fill_public_outputs(source, {"kind": "float", "value": "7"}):
        pd.testing.assert_series_equal(actual["value"], expected)
        assert cast(Any, actual["value"].array).__arrow_array__().null_count == 0
    assert dumps(cast(Any, source["value"].array).__arrow_array__()) == before


@pytest.mark.parametrize("storage", ["arrow", "dictionary", "nullable"])
@pytest.mark.parametrize("bits", [32, 64])
@pytest.mark.parametrize("statistic", ["median", "mostFrequent"])
def test_pandas_grouped_fill_uses_floating_key_equality_without_changing_stored_keys(
    storage: str, bits: int, statistic: str
) -> None:
    import numpy as np

    values = [-0.0, 0.0, 0.0, -0.0, float("nan"), None, 1.0, 2.0, float("inf"), -float("inf")]
    dtype = pa.float32() if bits == 32 else pa.float64()
    if storage == "nullable":
        key = pd.Series(
            pd.arrays.FloatingArray(
                np.array([np.nan if value is None else value for value in values], dtype=f"float{bits}"),
                np.array([value is None for value in values]),
            )
        )
    else:
        chunks = [pa.array(part, type=dtype, from_pandas=False) for part in (values[:3], values[3:])]
        if storage == "dictionary":
            chunks = [chunk.dictionary_encode() for chunk in chunks]
        key = pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks)))
    source = pd.DataFrame(
        {
            "value": pd.Series([3.0, None, 7.0, None, 11.0, None, 13.0, None, 17.0, None], dtype="Float64"),
            "partition": ["a", "a", "b", "b", "missing", "missing", "distinct", "distinct", "infinite", "infinite"],
            "key": key,
        }
    )
    if statistic == "mostFrequent":
        source["value"] = source["value"].astype("string")
    source.index = pd.MultiIndex.from_tuples([("source", i % 2) for i in range(len(source))])
    source.attrs["annotation"] = "source"
    expected = pd.Series(
        [3.0, 3.0, 7.0, 7.0, 11.0, 11.0, 13.0, None, 17.0, None],
        index=source.index,
        name="value",
        dtype="Float64",
    )
    if statistic == "mostFrequent":
        expected = expected.astype("string")
    replacement = {
        "kind": "groupedStatistic",
        "statistic": statistic,
        "keys": [{"id": "c:source:1", "name": "partition"}, {"id": "c:source:2", "name": "key"}],
    }
    for result in _pandas_fill_public_outputs(source, replacement):
        pd.testing.assert_series_equal(result["value"], expected)
        assert np.signbit(result["key"].iloc[:4].to_numpy(dtype=float)).tolist() == [True, False, False, True]
        assert result.attrs == source.attrs


@pytest.mark.parametrize("family", ["float32", "float64", "longdouble"])
@pytest.mark.parametrize("statistic", ["mean", "median", "mostFrequent"])
def test_pandas_mixed_numeric_grouped_fill_keeps_exact_key_partitions(family, statistic):
    import numpy as np

    power = {"float32": 90, "float64": 120, "longdouble": 126}[family]
    first = getattr(np, family)(2**power)
    exact = 2**power + sys.hash_info.modulus
    keys = [first, first, exact, exact, None, getattr(np, family)(np.nan)]
    mode = statistic == "mostFrequent"
    source = pd.DataFrame(
        {
            "value": pd.Series(
                ["ten", None, "twenty", None, "thirty", None] if mode else [10, None, 20, None, 30, None],
                dtype="string" if mode else "Float64",
            ),
            "key": pd.Series(keys, dtype=object),
        }
    )
    source.index = pd.Index(["same"] * len(source), name="source")
    before = source.copy(deep=True)
    replacement = {"kind": "groupedStatistic", "keys": [{"id": "c:source:1", "name": "key"}], "statistic": statistic}
    expected = pd.Series(
        ["ten", "ten", "twenty", "twenty", "thirty", "thirty"] if mode else [10, 10, 20, 20, 30, 30],
        dtype="string" if mode else "Float64",
        index=source.index,
        name="value",
    )
    for result in _pandas_fill_public_outputs(source, replacement):
        pd.testing.assert_series_equal(result["value"], expected)
        assert all(actual is original for actual, original in zip(result["key"].array, keys, strict=True))
        pd.testing.assert_frame_equal(source, before)


def test_pandas_mixed_numeric_grouped_fill_preserves_keys_through_custom_code():
    import numpy as np

    first = np.float64(2**120)
    exact = 2**120 + sys.hash_info.modulus
    source = pd.DataFrame(
        {
            "value": pd.Series([10, None, 20, None], dtype="Float64"),
            "key": pd.Series([first, first, exact, exact], dtype=object),
        }
    )
    source.index = pd.Index(["same"] * 4, name="source")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    operations = [
        fill_step(
            bound_ref("c:source:0", "value", 0),
            {"kind": "groupedStatistic", "statistic": "mean", "keys": [bound_ref("c:source:1", "key", 1)]},
        ),
        {
            "id": "isolated",
            "kind": "customCode",
            "params": {
                "code": (
                    "import pandas as pd\n"
                    "if '_open_wrangler_numeric_key' in globals():\n"
                    "    raise RuntimeError('private helper leaked')\n"
                    "_open_wrangler_numeric_key = 99\nresult = df.copy()\n"
                    "result.iloc[1::2, 0] = pd.NA\n"
                )
            },
        },
        fill_step(
            bound_ref("c:source:0", "value", 0),
            {"kind": "groupedStatistic", "statistic": "median", "keys": [bound_ref("c:source:1", "key", 1)]},
            step_id="median",
        ),
    ]
    engine = PandasEngine()
    live = source
    for operation in operations:
        live = engine.apply_transform(live, operation)
    code = engine.compile_plan(operations)
    assert "openwrangler_runtime" not in code
    namespace: dict[str, Any] = {"_open_wrangler_numeric_key": "caller collision"}
    exec(code, namespace)
    expected = pd.Series([10, 10, 20, 20], dtype="Float64", name="value", index=source.index)
    for result in (live, namespace["clean_data"](source)):
        pd.testing.assert_series_equal(result["value"], expected)
        pd.testing.assert_series_equal(result["key"], source["key"])
        assert result.attrs == source.attrs
    pd.testing.assert_frame_equal(source, before)


@pytest.mark.parametrize(
    "dictionary,timezone,strategy",
    [(False, None, "fallback"), (True, "UTC", "fallback"), (False, "UTC", "forward"), (True, None, "backward")],
)
def test_pandas_arrow_temporal_fill_preserves_present_minimum_donors_and_anchors(
    dictionary: bool, timezone: str | None, strategy: str
) -> None:
    minimum = -(2**63)
    arrow_type = pa.timestamp("ns", tz=timezone)

    def temporal(values: list[int | None]) -> pd.Series:
        if dictionary:
            return _pandas_dictionary_fill_series(values, arrow_type)
        return pd.Series(pa.array(values, type=arrow_type), dtype=pd.ArrowDtype(arrow_type))

    ticks = (
        [minimum, None, 0]
        if strategy == "fallback"
        else [minimum, None, None]
        if strategy == "forward"
        else [None, None, minimum]
    )
    source = pd.DataFrame({"value": temporal(ticks), "order": [0, 1, 2], "donor": temporal([0, minimum, 1])})
    source.index = pd.Index(["same", "same", "last"], name="original")
    source.attrs["origin"] = "preserved"
    replacement: dict[str, Any] = (
        {"kind": "fallbackColumns", "columns": [{"id": "c:source:2", "name": "donor"}]}
        if strategy == "fallback"
        else {
            "kind": "directional",
            "direction": strategy,
            "orderBy": [{"column": {"id": "c:source:1", "name": "order"}, "direction": "asc", "nulls": "last"}],
        }
    )
    expected = [minimum, minimum, 0] if strategy == "fallback" else [minimum] * 3
    for actual in _pandas_fill_public_outputs(source, replacement):
        native = cast(pd.arrays.ArrowExtensionArray, actual["value"].array).__arrow_array__()
        assert native.cast(pa.int64()).to_pylist() == expected
        assert native.is_null().to_pylist() == [False] * 3
        assert native.type == arrow_type
        assert actual.attrs == source.attrs
