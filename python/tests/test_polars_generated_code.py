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
    "filterRows": 12,
    "dropMissingRows": 12,
    "fillMissingValues": 12,
    "dropDuplicates": 9,
    "markDuplicates": 12,
    "selectColumns": 9,
    "dropColumns": 9,
    "renameColumn": 9,
    "cloneColumn": 12,
    "extractStructFields": 52,
    "explodeList": 60,
    "castColumn": 12,
    "formula": 12,
    "conditionalColumn": 12,
    "expression": 75,
    "textLength": 12,
    "oneHotEncode": 63,
    "multiLabelBinarize": 56,
    "findReplace": 12,
    "replaceMatches": 56,
    "stripText": 12,
    "splitText": 12,
    "splitTextColumns": 18,
    "extractRegexGroup": 16,
    "capitalizeText": 12,
    "lowerText": 12,
    "upperText": 12,
    "denseRank": 12,
    "minMaxScale": 25,
    "roundNumber": 12,
    "floorNumber": 12,
    "ceilNumber": 12,
    "formatDatetime": 12,
    "extractDatetimePart": 12,
    "truncateDatetime": 12,
    "dateDiff": 14,
    "dateAdd": 12,
    "convertTimezone": 12,
    "pivotLonger": 52,
    "pivotWider": 72,
    "lookupColumns": 110,
    "groupBy": 38,
    "byExample": 12,
    "customCode": 44,
    "sliceRows": 70,
    "appendFile": 165,
    "joinTables": 290,
    "combineColumns": 9,
    "windowFunction": 136,
    "binColumn": 111,
    "sqlQuery": 15,
}

MULTI_STEP_LINE_LIMITS: dict[str, int] = {
    "tidy-customer-order": 26,
    "active-region-summary": 49,
    "tag-features": 78,
    "reshape-prices": 64,
    "chained-formula": 126,
    "window-analytics": 157,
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


def test_generated_polars_code_omits_defensive_preamble_and_reuses_across_numeric_types() -> None:
    engine = PolarsEngine()
    try:
        source = pl.DataFrame({"revenue": pl.Series([10.5, 20.0], dtype=pl.Float64)})
        specs = [
            {
                "kind": "formula",
                "params": {
                    "leftColumn": {"$col": "revenue"},
                    "operator": "multiply",
                    "value": 1.15,
                    "newColumn": "projected_revenue",
                },
            }
        ]
        bound, _ = _bind_steps(engine, source, specs)
        code = engine.compile_plan(bound)
        assert "type_error" not in code
        assert "# Stop if" not in code
        assert len(code.splitlines()) <= 8
        clean_data = _compile_fn(code)
        reused = clean_data(pl.DataFrame({"revenue": pl.Series([10, 20], dtype=pl.Int64)}))
        assert reused["projected_revenue"].to_list() == pytest.approx([11.5, 23.0])
    finally:
        engine.close()


def test_polars_generic_round_fallback_guards_decimals_324() -> None:
    from openwrangler_runtime.engines._generated_script import GeneratedScript
    from openwrangler_runtime.engines._polars_generated_code import _compile_polars_step

    script = GeneratedScript(function_name="clean_data", parameters="df")
    step = {
        "id": "round-wide",
        "kind": "roundNumber",
        "params": {
            "column": {"id": "c0", "name": "value", "position": 0},
            "decimals": 324,
        },
    }
    lines = _compile_polars_step(script, step, 0)
    script.add_step("roundNumber", lines)
    code = script.render("df")
    assert ">= 324" in code
    clean_data = _compile_fn(code)
    source = pl.DataFrame({"value": [1.25, 2.5]})
    assert clean_data(source)["value"].to_list() == [1.25, 2.5]
