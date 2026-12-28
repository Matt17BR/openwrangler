from __future__ import annotations

import ast
import re
from pathlib import Path
from typing import Any

import duckdb
import polars as pl
import pytest
from generated_code_test_support import (
    ENGINE_NAMES,
    UNSUPPORTED_OPERATIONS,
    assert_same_result,
    bind_plan,
    engine_for,
    execute_generated,
    load_generated_code_plans,
    source_frame,
)

from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
from openwrangler_runtime.operations import OPERATION_DEFINITIONS

PLANS = load_generated_code_plans()
VARIANTS = [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)]

ONE_STEP_LINE_LIMITS: dict[str, dict[str, int]] = {
    "sortRows": {"pandas": 11, "polars": 14, "duckdb": 18},
    "filterRows": {"pandas": 15, "polars": 13, "duckdb": 11},
    "dropMissingRows": {"pandas": 13, "polars": 13, "duckdb": 11},
    "fillMissingValues": {"pandas": 13, "polars": 13, "duckdb": 12},
    "dropDuplicates": {"pandas": 20, "polars": 11, "duckdb": 47},
    "markDuplicates": {"pandas": 22, "polars": 13, "duckdb": 47},
    "selectColumns": {"pandas": 11, "polars": 11, "duckdb": 9},
    "dropColumns": {"pandas": 11, "polars": 11, "duckdb": 11},
    "renameColumn": {"pandas": 13, "polars": 11, "duckdb": 11},
    "cloneColumn": {"pandas": 13, "polars": 13, "duckdb": 11},
    "extractStructFields": {"polars": 14, "duckdb": 10},
    "explodeList": {"polars": 10},
    "castColumn": {"pandas": 13, "polars": 13, "duckdb": 11},
    "formula": {"pandas": 10, "polars": 10, "duckdb": 8},
    "conditionalColumn": {"pandas": 20, "polars": 13, "duckdb": 11},
    "expression": {"pandas": 96, "polars": 73, "duckdb": 11},
    "textLength": {"pandas": 13, "polars": 13, "duckdb": 11},
    "oneHotEncode": {"pandas": 47, "polars": 65, "duckdb": 91},
    "multiLabelBinarize": {"pandas": 44, "polars": 57, "duckdb": 86},
    "findReplace": {"pandas": 13, "polars": 13, "duckdb": 11},
    "replaceMatches": {"pandas": 38, "polars": 14, "duckdb": 26},
    "stripText": {"pandas": 13, "polars": 13, "duckdb": 11},
    "splitText": {"pandas": 13, "polars": 13, "duckdb": 11},
    "splitTextColumns": {"pandas": 15, "polars": 14, "duckdb": 10},
    "extractRegexGroup": {"pandas": 12, "polars": 11, "duckdb": 10},
    "capitalizeText": {"pandas": 13, "polars": 13, "duckdb": 11},
    "lowerText": {"pandas": 13, "polars": 13, "duckdb": 11},
    "upperText": {"pandas": 13, "polars": 13, "duckdb": 11},
    "denseRank": {"pandas": 18, "polars": 13, "duckdb": 28},
    "minMaxScale": {"pandas": 29, "polars": 27, "duckdb": 20},
    "roundNumber": {"pandas": 23, "polars": 13, "duckdb": 11},
    "floorNumber": {"pandas": 15, "polars": 13, "duckdb": 11},
    "ceilNumber": {"pandas": 15, "polars": 13, "duckdb": 11},
    "formatDatetime": {"pandas": 15, "polars": 13, "duckdb": 13},
    "pivotLonger": {"pandas": 46, "polars": 54, "duckdb": 62},
    "pivotWider": {"pandas": 71, "polars": 74, "duckdb": 117},
    "lookupColumns": {"pandas": 152, "polars": 112, "duckdb": 125},
    "groupBy": {"pandas": 14, "polars": 14, "duckdb": 18},
    "byExample": {"pandas": 18, "polars": 13, "duckdb": 11},
    "customCode": {"pandas": 53, "polars": 46, "duckdb": 84},
    "sliceRows": {"pandas": 61, "polars": 76, "duckdb": 106},
    "combineColumns": {"pandas": 44, "polars": 15, "duckdb": 14},
    "appendFile": {"pandas": 98, "polars": 78, "duckdb": 92},
    "joinTables": {"pandas": 138, "polars": 86, "duckdb": 102},
    "extractDatetimePart": {"pandas": 13, "polars": 13, "duckdb": 11},
    "truncateDatetime": {"pandas": 15, "polars": 13, "duckdb": 11},
    "dateDiff": {"pandas": 13, "polars": 15, "duckdb": 11},
    "dateAdd": {"pandas": 15, "polars": 13, "duckdb": 11},
    "convertTimezone": {"pandas": 13, "polars": 13, "duckdb": 11},
    "windowFunction": {"pandas": 88, "polars": 18, "duckdb": 26},
    "binColumn": {"pandas": 42, "polars": 28, "duckdb": 32},
    "sqlQuery": {"polars": 10, "duckdb": 18},
}

MULTI_STEP_LINE_LIMITS: dict[str, dict[str, int]] = {
    "tidy-customer-order": {"pandas": 27, "polars": 30, "duckdb": 69},
    "active-region-summary": {"pandas": 26, "polars": 26, "duckdb": 34},
    "tag-features": {"pandas": 68, "polars": 82, "duckdb": 107},
    "reshape-prices": {"pandas": 63, "polars": 68, "duckdb": 97},
    "chained-formula": {"pandas": 36, "polars": 32, "duckdb": 30},
    "window-analytics": {"pandas": 165, "polars": 72, "duckdb": 48},
}


@pytest.fixture(autouse=True)
def forbid_conversions(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("Generated-code fixture plans must stay engine-native.")

    for frame_type in (pl.DataFrame, pl.LazyFrame):
        monkeypatch.setattr(frame_type, "to_pandas", refuse, raising=False)
    for method in ("df", "fetchdf", "fetch_df", "pl", "arrow", "fetch_arrow_table", "to_arrow_table"):
        monkeypatch.setattr(duckdb.DuckDBPyRelation, method, refuse, raising=False)


def _assert_generated_code_hygiene(code: str, label: str, max_lines: int | None) -> None:
    assert "Open Wrangler" not in code, f"{label} leaked Open Wrangler brand string into generated code"
    assert "__open_wrangler_internal_row_id_" not in code, f"{label} leaked internal row id into generated code"
    assert not re.search(r"(?<![A-Za-z0-9_])\.ow_", code), f"{label} leaked private .ow_ identifier"
    if max_lines is not None:
        actual = len(code.splitlines())
        assert actual <= max_lines, f"{label} exceeded line limit: {actual} > {max_lines}"


def run_plan(
    engine_name: str, plan: dict[str, Any], lazy: bool, tmp_path: Path, *, max_lines: int | None = None, label: str = ""
) -> None:
    engine = engine_for(engine_name)
    frame = source_frame(engine_name, plan.get("columns"), lazy=lazy)
    try:
        bound_steps, live = bind_plan(engine, frame, plan["steps"], engine_name)
        code = engine.compile_plan(bound_steps)
        _assert_generated_code_hygiene(code, label or engine_name, max_lines)
        generated = execute_generated(engine, frame, code, tmp_path)
        if isinstance(engine, DuckDBEngine) and bound_steps[-1]["kind"] == "customCode":
            # A captured Custom Code result is readable only through the engine that captured it.
            assert engine.page(live, 0, 10_000)["rows"] == engine.page(generated, 0, 10_000)["rows"]
        else:
            assert_same_result(engine, live, generated)
    finally:
        engine.close()


def test_the_fixture_has_one_plan_per_operation_in_catalog_order() -> None:
    assert list(PLANS["oneStep"]) == [definition.kind for definition in OPERATION_DEFINITIONS]
    assert all(len(plan["steps"]) == 1 for plan in PLANS["oneStep"].values())
    assert 4 <= len(PLANS["multiStep"]) <= 6
    assert all(4 <= len(plan["steps"]) <= 8 for plan in PLANS["multiStep"])


@pytest.mark.parametrize(("engine_name", "kind"), sorted(UNSUPPORTED_OPERATIONS))
def test_unsupported_operations_are_refused_live(engine_name: str, kind: str) -> None:
    with pytest.raises(EngineError):
        run_plan(engine_name, PLANS["oneStep"][kind], False, Path())


@pytest.mark.parametrize("kind", list(PLANS["oneStep"]))
@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_one_step_plans_generate_code_that_matches_live(
    engine_name: str, lazy: bool, kind: str, tmp_path: Path
) -> None:
    if (engine_name, kind) in UNSUPPORTED_OPERATIONS:
        pytest.skip(f"{engine_name} doesn't run {kind}.")
    limit = ONE_STEP_LINE_LIMITS[kind][engine_name]
    run_plan(engine_name, PLANS["oneStep"][kind], lazy, tmp_path, max_lines=limit, label=f"{engine_name}/{kind}")


@pytest.mark.parametrize("name", [plan["name"] for plan in PLANS["multiStep"]])
@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_multi_step_plans_generate_code_that_matches_live(
    engine_name: str, lazy: bool, name: str, tmp_path: Path
) -> None:
    plan = next(plan for plan in PLANS["multiStep"] if plan["name"] == name)
    limit = MULTI_STEP_LINE_LIMITS[name][engine_name]
    run_plan(engine_name, plan, lazy, tmp_path, max_lines=limit, label=f"{engine_name}/{name}")


def test_generated_code_compilers_do_not_call_eval() -> None:
    engines_dir = Path(__file__).resolve().parents[1] / "openwrangler_runtime" / "engines"
    for path in sorted(engines_dir.glob("_*_generated_code.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        eval_calls = [
            node.lineno
            for node in ast.walk(tree)
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "eval"
        ]
        assert eval_calls == [], f"{path.name} contains eval() calls at lines {eval_calls}"


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "duckdb"])
def test_slice_rows_first_emits_concise_native_code(engine_name: str, tmp_path: Path) -> None:
    plan = {"steps": [{"kind": "sliceRows", "params": {"mode": "first", "count": 3}}]}
    run_plan(engine_name, plan, False, tmp_path, max_lines=10, label=f"{engine_name}/sliceRows-first")


def test_polars_text_op_on_string_column_omits_redundant_cast() -> None:
    engine = engine_for("polars")
    frame = source_frame("polars", ["customer"], lazy=False)
    try:
        bound_steps, _ = bind_plan(engine, frame, PLANS["oneStep"]["upperText"]["steps"], "polars")
        code = engine.compile_plan(bound_steps)
        assert ".cast(pl.String)" not in code
    finally:
        engine.close()


def test_every_engine_is_covered() -> None:
    assert {engine_name for engine_name, _lazy in VARIANTS} == set(ENGINE_NAMES)
