"""Contract tests for readable, type-checked Polars generated cleaning code."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal

import polars as pl
import pytest
from generated_code_test_support import (
    assert_readable_python,
    assert_same_result,
    bind_plan,
    engine_for,
    execute_generated,
    load_generated_code_plans,
    source_frame,
)

from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines.polars_engine import PolarsEngine
from openwrangler_runtime.lineage import derive_lineage, source_lineage
from openwrangler_runtime.operations import validate_step

PLANS = load_generated_code_plans()

# Per-operation line limits for fixtures/generated-code-plans.json.
# Keep these close to current output so accidental generic-helper regressions fail loudly.
ONE_STEP_LINE_LIMITS: dict[str, int] = {
    "sortRows": 12,
    "filterRows": 24,
    "dropMissingRows": 24,
    "fillMissingValues": 12,
    "dropDuplicates": 10,
    "markDuplicates": 16,
    "selectColumns": 10,
    "dropColumns": 10,
    "renameColumn": 14,
    "cloneColumn": 16,
    "extractStructFields": 66,
    "explodeList": 74,
    "castColumn": 24,
    "formula": 28,
    "conditionalColumn": 26,
    "textLength": 16,
    "oneHotEncode": 62,
    "multiLabelBinarize": 58,
    "findReplace": 16,
    "replaceMatches": 74,
    "stripText": 16,
    "splitText": 16,
    "splitTextColumns": 20,
    "extractRegexGroup": 18,
    "capitalizeText": 16,
    "lowerText": 16,
    "upperText": 16,
    "denseRank": 26,
    "minMaxScale": 42,
    "roundNumber": 26,
    "floorNumber": 26,
    "ceilNumber": 26,
    "formatDatetime": 26,
    "pivotLonger": 56,
    "pivotWider": 76,
    "lookupColumns": 115,
    "groupBy": 58,
    "byExample": 16,
    "customCode": 46,
}

MULTI_STEP_LINE_LIMITS: dict[str, int] = {
    "tidy-customer-order": 46,
    "active-region-summary": 68,
    "tag-features": 82,
    "reshape-prices": 72,
}


@pytest.fixture(autouse=True)
def forbid_pandas_conversion(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("Polars generated code must never convert through Pandas.")

    for frame_type in (pl.DataFrame, pl.LazyFrame):
        monkeypatch.setattr(frame_type, "to_pandas", refuse, raising=False)


def _bind_steps(engine: PolarsEngine, frame: Any, specs: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], Any]:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    bound: list[dict[str, Any]] = []
    current = frame
    for index, spec in enumerate(specs):
        by_name = {str(entry["name"]): {"id": str(entry["id"]), "name": str(entry["name"])} for entry in lineage}
        params = _resolve_names(spec["params"], by_name)
        public = validate_step({"id": f"p{index + 1}", "kind": spec["kind"], "params": params})
        step = bind_step(public, schema, lineage)
        bound.append(step)
        current = engine.apply_transform(current, step)
        schema = engine.schema(current)
        lineage = derive_lineage(lineage, schema, step)
    return bound, current


def _resolve_names(value: Any, by_name: dict[str, dict[str, str]]) -> Any:
    if isinstance(value, list):
        return [_resolve_names(item, by_name) for item in value]
    if isinstance(value, dict):
        if set(value) == {"$col"}:
            return dict(by_name[value["$col"]])
        return {key: _resolve_names(item, by_name) for key, item in value.items()}
    return value


def _compile_fn(code: str) -> Any:
    namespace: dict[str, Any] = {}
    exec(compile(code, "<polars-generated-test>", "exec"), namespace, namespace)
    assert set(namespace) - {"__builtins__"} == {"clean_data"}
    return namespace["clean_data"]


@pytest.mark.parametrize("kind", list(PLANS["oneStep"]))
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_one_step_polars_code_matches_shape_and_line_budget(kind: str, lazy: bool, tmp_path: Path) -> None:
    plan = PLANS["oneStep"][kind]
    engine = engine_for("polars")
    frame = source_frame("polars", plan.get("columns"), lazy=lazy)
    try:
        bound_steps, live = bind_plan(engine, frame, plan["steps"], "polars")
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps, max_lines=ONE_STEP_LINE_LIMITS[kind])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert isinstance(generated, pl.LazyFrame) is isinstance(live, pl.LazyFrame)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("name", [plan["name"] for plan in PLANS["multiStep"]])
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_multi_step_polars_code_matches_shape_and_line_budget(name: str, lazy: bool, tmp_path: Path) -> None:
    plan = next(item for item in PLANS["multiStep"] if item["name"] == name)
    engine = engine_for("polars")
    frame = source_frame("polars", plan.get("columns"), lazy=lazy)
    try:
        bound_steps, live = bind_plan(engine, frame, plan["steps"], "polars")
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps, max_lines=MULTI_STEP_LINE_LIMITS[name])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert isinstance(generated, pl.LazyFrame) is isinstance(live, pl.LazyFrame)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "dtype",
    [
        pl.Int8,
        pl.Int16,
        pl.Int32,
        pl.Int64,
        pl.Int128,
        pl.UInt8,
        pl.UInt16,
        pl.UInt32,
        pl.UInt64,
        pl.UInt128,
    ],
)
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_integer_family_generated_code_matches_live_for_every_width(dtype: pl.DataType, lazy: bool) -> None:
    engine = PolarsEngine()
    try:
        template = pl.DataFrame({"group": ["a", "a", "b"], "qty": pl.Series([2, None, 10], dtype=pl.Int64)})
        specs = [
            {
                "kind": "fillMissingValues",
                "params": {"column": {"$col": "qty"}, "replacement": {"kind": "integer", "value": "3"}},
            },
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "qty"},
                                "type": "integer",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "gte", "value": 3}],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
            {
                "kind": "formula",
                "params": {
                    "leftColumn": {"$col": "qty"},
                    "operator": "add",
                    "value": "4",
                    "newColumn": "qty_plus",
                },
            },
            {
                "kind": "groupBy",
                "params": {
                    "keys": [{"$col": "group"}],
                    "aggregations": [{"column": {"$col": "qty_plus"}, "operation": "sum", "alias": "total"}],
                },
            },
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pl.DataFrame({"group": ["a", "a", "b"], "qty": pl.Series([2, None, 10], dtype=dtype)})
        source = member.lazy() if lazy else member
        _, live = _bind_steps(engine, source, specs)
        generated = clean_data(source)
        assert isinstance(generated, pl.LazyFrame) is lazy
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("dtype", [pl.Float32, pl.Float64])
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_float_family_generated_code_matches_live_for_every_width(dtype: pl.DataType, lazy: bool) -> None:
    engine = PolarsEngine()
    try:
        template = pl.DataFrame({"price": pl.Series([1.25, None, 4.75, float("nan")], dtype=pl.Float64)})
        specs = [
            {
                "kind": "fillMissingValues",
                "params": {"column": {"$col": "price"}, "replacement": {"kind": "float", "value": "2.5"}},
            },
            {"kind": "roundNumber", "params": {"column": {"$col": "price"}, "decimals": 1, "newColumn": "rounded"}},
            {"kind": "minMaxScale", "params": {"column": {"$col": "rounded"}, "newColumn": "scaled"}},
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pl.DataFrame({"price": pl.Series([1.25, None, 4.75, float("nan")], dtype=dtype)})
        source = member.lazy() if lazy else member
        _, live = _bind_steps(engine, source, specs)
        generated = clean_data(source)
        assert isinstance(generated, pl.LazyFrame) is lazy
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "dtype",
    [pl.String, pl.Categorical, pl.Enum(["alpha", "beta", "gamma"])],
    ids=["string", "categorical", "enum"],
)
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_text_family_generated_code_matches_live_for_every_storage(dtype: pl.DataType, lazy: bool) -> None:
    engine = PolarsEngine()
    try:
        template = pl.DataFrame({"tag": pl.Series(["alpha", None, "beta"], dtype=pl.String)})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "tag"},
                                "type": "string",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "notEquals", "value": "beta"}],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
            {
                "kind": "replaceMatches",
                "params": {
                    "columns": [{"$col": "tag"}],
                    "find": "alpha",
                    "replacement": "gamma",
                    "matchCase": True,
                    "wholeCell": True,
                    "spelling": "portable",
                },
            },
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pl.DataFrame({"tag": pl.Series(["alpha", None, "beta"], dtype=dtype)})
        source = member.lazy() if lazy else member
        _, live = _bind_steps(engine, source, specs)
        generated = clean_data(source)
        assert isinstance(generated, pl.LazyFrame) is lazy
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("tz", [None, "UTC"], ids=["naive", "utc"])
@pytest.mark.parametrize("unit", ["ms", "us", "ns"])
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_datetime_family_generated_code_matches_live_for_every_unit(
    tz: str | None, unit: Literal["ms", "us", "ns"], lazy: bool
) -> None:
    engine = PolarsEngine()
    try:
        tzinfo = timezone.utc if tz else None
        rows = [datetime(2025, 1, 2, 3, 4, 5, tzinfo=tzinfo), None, datetime(2025, 6, 7, 8, 9, 10, tzinfo=tzinfo)]
        cutoff = "2025-03-01T00:00:00+00:00" if tz else "2025-03-01T00:00:00"
        template = pl.DataFrame({"ts": pl.Series(rows, dtype=pl.Datetime("us", tz))})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "ts"},
                                "type": "datetime",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "gte", "value": cutoff}],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
            {
                "kind": "formatDatetime",
                "params": {"column": {"$col": "ts"}, "format": "%Y-%m-%d", "newColumn": "day"},
            },
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pl.DataFrame({"ts": pl.Series(rows, dtype=pl.Datetime(unit, tz))})
        source = member.lazy() if lazy else member
        _, live = _bind_steps(engine, source, specs)
        generated = clean_data(source)
        assert isinstance(generated, pl.LazyFrame) is lazy
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("dtype", [pl.Decimal(10, 2), pl.Decimal(18, 4), pl.Decimal(38, 6)])
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_decimal_family_generated_code_matches_live_for_every_scale(dtype: pl.DataType, lazy: bool) -> None:
    engine = PolarsEngine()
    try:
        vals = [Decimal("1.25"), None, Decimal("9.50")]
        template = pl.DataFrame({"amount": pl.Series(vals, dtype=pl.Decimal(12, 2))})
        specs = [
            {
                "kind": "fillMissingValues",
                "params": {"column": {"$col": "amount"}, "replacement": {"kind": "decimal", "value": "2.00"}},
            },
            {"kind": "roundNumber", "params": {"column": {"$col": "amount"}, "decimals": 1, "newColumn": "rounded"}},
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pl.DataFrame({"amount": pl.Series(vals, dtype=dtype)})
        source = member.lazy() if lazy else member
        _, live = _bind_steps(engine, source, specs)
        generated = clean_data(source)
        assert isinstance(generated, pl.LazyFrame) is lazy
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("unit", ["ms", "us", "ns"])
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_duration_family_generated_code_matches_live_for_every_unit(
    unit: Literal["ms", "us", "ns"], lazy: bool
) -> None:
    engine = PolarsEngine()
    try:
        vals = [timedelta(seconds=5), None, timedelta(minutes=2)]
        template = pl.DataFrame({"elapsed": pl.Series(vals, dtype=pl.Duration("us"))})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "elapsed"},
                                "type": "duration",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "gt", "value": "00:00:30"}],
                            }
                        ],
                        "sort": [],
                    }
                },
            }
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pl.DataFrame({"elapsed": pl.Series(vals, dtype=pl.Duration(unit))})
        source = member.lazy() if lazy else member
        _, live = _bind_steps(engine, source, specs)
        generated = clean_data(source)
        assert isinstance(generated, pl.LazyFrame) is lazy
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


def test_generated_checks_stop_on_missing_collision_family_and_timezone_mismatch() -> None:
    engine = PolarsEngine()
    try:
        source = pl.DataFrame(
            {
                "units": pl.Series([1, 2], dtype=pl.Int64),
                "ts": pl.Series([datetime(2025, 1, 2, tzinfo=timezone.utc), None], dtype=pl.Datetime("us", "UTC")),
            }
        )
        specs = [
            {
                "kind": "formula",
                "params": {
                    "leftColumn": {"$col": "units"},
                    "operator": "add",
                    "value": "1",
                    "newColumn": "next_units",
                },
            },
            {
                "kind": "formatDatetime",
                "params": {"column": {"$col": "ts"}, "format": "%Y-%m-%d", "newColumn": "day"},
            },
        ]
        bound, _ = _bind_steps(engine, source, specs)
        clean_data = _compile_fn(engine.compile_plan(bound))

        with pytest.raises(KeyError, match="units"):
            clean_data(source.drop("units"))

        with pytest.raises(ValueError, match="next_units"):
            clean_data(source.with_columns(pl.lit(0).alias("next_units")))

        with pytest.raises(TypeError, match="Column 'units' is Float64, but this code was generated for integer"):
            clean_data(source.with_columns(pl.col("units").cast(pl.Float64)))

        with pytest.raises(TypeError, match="datetime columns in UTC"):
            clean_data(source.with_columns(pl.col("ts").dt.replace_time_zone(None)))

        with pytest.raises(TypeError, match="datetime columns in UTC"):
            clean_data(source.with_columns(pl.col("ts").dt.convert_time_zone("America/New_York")))
    finally:
        engine.close()


def test_post_custom_code_check_block_stops_when_custom_code_changes_family() -> None:
    engine = PolarsEngine()
    try:
        source = pl.DataFrame({"units": pl.Series([1, 2], dtype=pl.Int64)})
        specs = [
            {"kind": "customCode", "params": {"code": "result = df.with_columns(pl.col('units') + 1)"}},
            {
                "kind": "formula",
                "params": {
                    "leftColumn": {"$col": "units"},
                    "operator": "add",
                    "value": "5",
                    "newColumn": "total",
                },
            },
        ]
        bound, live = _bind_steps(engine, source, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        assert "# Stop if the custom code changed columns the next steps use." in code
        clean_data = _compile_fn(code)
        assert_same_result(engine, live, clean_data(source))

        mutated = code.replace("pl.col('units') + 1", "pl.col('units').cast(pl.String)")
        broken_fn = _compile_fn(mutated)
        with pytest.raises(TypeError, match="Column 'units' is String, but this code was generated for integer"):
            broken_fn(source)
    finally:
        engine.close()
