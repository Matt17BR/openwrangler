"""Contract tests for readable DuckDB generated cleaning code."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import duckdb
import pytest
from generated_code_test_support import (
    UNSUPPORTED_OPERATIONS,
    assert_readable_python,
    assert_same_result,
    bind_plan,
    engine_for,
    execute_generated,
    load_generated_code_plans,
    source_frame,
)

from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
from openwrangler_runtime.lineage import derive_lineage, source_lineage
from openwrangler_runtime.operations import validate_step

PLANS = load_generated_code_plans()

# Per-operation line limits for fixtures/generated-code-plans.json.
ONE_STEP_LINE_LIMITS: dict[str, int] = {
    "sortRows": 16,
    "filterRows": 9,
    "dropMissingRows": 9,
    "fillMissingValues": 10,
    "dropDuplicates": 78,
    "markDuplicates": 78,
    "selectColumns": 11,
    "dropColumns": 9,
    "renameColumn": 9,
    "cloneColumn": 9,
    "extractStructFields": 43,
    "castColumn": 9,
    "formula": 8,
    "conditionalColumn": 9,
    "expression": 9,
    "textLength": 9,
    "oneHotEncode": 122,
    "multiLabelBinarize": 117,
    "findReplace": 9,
    "replaceMatches": 26,
    "stripText": 9,
    "splitText": 9,
    "splitTextColumns": 12,
    "extractRegexGroup": 15,
    "capitalizeText": 9,
    "lowerText": 9,
    "upperText": 9,
    "denseRank": 26,
    "minMaxScale": 18,
    "roundNumber": 9,
    "floorNumber": 9,
    "ceilNumber": 9,
    "formatDatetime": 11,
    "extractDatetimePart": 9,
    "truncateDatetime": 9,
    "dateDiff": 9,
    "dateAdd": 9,
    "convertTimezone": 9,
    "pivotLonger": 94,
    "pivotWider": 148,
    "lookupColumns": 158,
    "groupBy": 18,
    "byExample": 9,
    "customCode": 84,
    "sliceRows": 100,
    "appendFile": 92,
    "combineColumns": 8,
    "joinTables": 102,
    "windowFunction": 26,
    "binColumn": 32,
    "sqlQuery": 14,
}

MULTI_STEP_LINE_LIMITS: dict[str, int] = {
    "tidy-customer-order": 98,
    "active-region-summary": 34,
    "tag-features": 136,
    "reshape-prices": 126,
    "chained-formula": 30,
    "window-analytics": 228,
}


@pytest.fixture(autouse=True)
def forbid_conversions(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("DuckDB generated code must stay engine-native.")

    for method in ("df", "fetchdf", "fetch_df", "pl", "arrow", "fetch_arrow_table", "to_arrow_table"):
        monkeypatch.setattr(duckdb.DuckDBPyRelation, method, refuse, raising=False)


def _bind_steps(engine: DuckDBEngine, frame: Any, specs: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], Any]:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    bound: list[dict[str, Any]] = []
    current = frame
    for index, spec in enumerate(specs):
        by_name = {str(entry["name"]): {"id": str(entry["id"]), "name": str(entry["name"])} for entry in lineage}
        params = _resolve_names(spec["params"], by_name)
        public = validate_step({"id": f"d{index + 1}", "kind": spec["kind"], "params": params})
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
    exec(compile(code, "<duckdb-generated-test>", "exec"), namespace, namespace)
    assert set(namespace) - {"__builtins__"} == {"clean_data"}
    return namespace["clean_data"]


@pytest.mark.parametrize("kind", [k for k in PLANS["oneStep"] if ("duckdb", k) not in UNSUPPORTED_OPERATIONS])
def test_one_step_duckdb_code_matches_shape_and_line_budget(kind: str, tmp_path: Path) -> None:
    plan = PLANS["oneStep"][kind]
    engine = engine_for("duckdb")
    frame = source_frame("duckdb", plan.get("columns"))
    try:
        bound_steps, live = bind_plan(engine, frame, plan["steps"], "duckdb")
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps, max_lines=ONE_STEP_LINE_LIMITS[kind])
        generated = execute_generated(engine, frame, code, tmp_path)
        if kind == "customCode":
            assert engine.page(live, 0, 10_000)["rows"] == engine.page(generated, 0, 10_000)["rows"]
        else:
            assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("name", [plan["name"] for plan in PLANS["multiStep"]])
def test_multi_step_duckdb_code_matches_shape_and_line_budget(name: str, tmp_path: Path) -> None:
    plan = next(item for item in PLANS["multiStep"] if item["name"] == name)
    engine = engine_for("duckdb")
    frame = source_frame("duckdb", plan.get("columns"))
    try:
        bound_steps, live = bind_plan(engine, frame, plan["steps"], "duckdb")
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps, max_lines=MULTI_STEP_LINE_LIMITS[name])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "sql_type",
    [
        "TINYINT",
        "SMALLINT",
        "INTEGER",
        "BIGINT",
        "HUGEINT",
        "UTINYINT",
        "USMALLINT",
        "UINTEGER",
        "UBIGINT",
        "UHUGEINT",
    ],
)
def test_integer_family_generated_code_matches_live_for_every_width(sql_type: str) -> None:
    engine = DuckDBEngine()
    try:
        template = duckdb.sql("SELECT * FROM (VALUES ('a', 2::BIGINT), ('a', NULL), ('b', 10)) t(grp, qty)")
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
                    "keys": [{"$col": "grp"}],
                    "aggregations": [{"column": {"$col": "qty_plus"}, "operation": "sum", "alias": "total"}],
                },
            },
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = duckdb.sql(
            f"SELECT * FROM (VALUES ('a', 2::{sql_type}), ('a', NULL), ('b', 10::{sql_type})) t(grp, qty)"
        )
        _, live = _bind_steps(engine, member, specs)
        assert_same_result(engine, live, clean_data(member))
    finally:
        engine.close()


@pytest.mark.parametrize("sql_type", ["FLOAT", "DOUBLE"])
def test_float_family_generated_code_matches_live_for_every_width(sql_type: str) -> None:
    engine = DuckDBEngine()
    try:
        template = duckdb.sql("SELECT * FROM (VALUES (1.25::DOUBLE), (NULL), (4.75), (CAST('NaN' AS DOUBLE))) t(price)")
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

        member = duckdb.sql(
            f"SELECT * FROM (VALUES (1.25::{sql_type}), (NULL), (4.75::{sql_type}), "
            f"(CAST('NaN' AS {sql_type}))) t(price)"
        )
        _, live = _bind_steps(engine, member, specs)
        assert_same_result(engine, live, clean_data(member))
    finally:
        engine.close()


@pytest.mark.parametrize("sql_type", ["TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP", "TIMESTAMP_NS"])
def test_naive_datetime_family_generated_code_matches_live_for_every_unit(sql_type: str) -> None:
    engine = DuckDBEngine()
    try:
        template = duckdb.sql(
            "SELECT * FROM (VALUES (TIMESTAMP '2025-01-02 03:04:05'), (NULL), (TIMESTAMP '2025-06-07 08:09:10')) t(ts)"
        )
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
                                "predicates": [
                                    {"kind": "predicate", "operator": "gte", "value": "2025-03-01T00:00:00"}
                                ],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
            {"kind": "formatDatetime", "params": {"column": {"$col": "ts"}, "format": "%Y-%m-%d", "newColumn": "day"}},
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = duckdb.sql(
            f"SELECT CAST(ts AS {sql_type}) AS ts FROM "
            "(VALUES (TIMESTAMP '2025-01-02 03:04:05'), (NULL), (TIMESTAMP '2025-06-07 08:09:10')) t(ts)"
        )
        _, live = _bind_steps(engine, member, specs)
        assert_same_result(engine, live, clean_data(member))
    finally:
        engine.close()


@pytest.mark.parametrize("sql_type", ["DECIMAL(10, 2)", "DECIMAL(18, 4)", "DECIMAL(38, 6)"])
def test_decimal_family_generated_code_matches_live_for_every_scale(sql_type: str) -> None:
    engine = DuckDBEngine()
    try:
        template = duckdb.sql("SELECT * FROM (VALUES (1.25::DECIMAL(12, 2)), (NULL), (9.50)) t(amount)")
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

        member = duckdb.sql(f"SELECT * FROM (VALUES (1.25::{sql_type}), (NULL), (9.50::{sql_type})) t(amount)")
        _, live = _bind_steps(engine, member, specs)
        assert_same_result(engine, live, clean_data(member))
    finally:
        engine.close()


def test_generated_duckdb_code_omits_defensive_preamble_stays_lazy_and_reuses_across_numeric_types(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = DuckDBEngine()
    try:
        source = duckdb.sql("SELECT * FROM (VALUES (10.5::DOUBLE), (20.0)) t(revenue)")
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
        assert "validate_result" not in code
        assert len(code.splitlines()) <= 8
        clean_data = _compile_fn(code)
        reused_source = duckdb.sql("SELECT * FROM (VALUES (10::BIGINT), (20)) t(revenue)")
        original_fetchall = duckdb.DuckDBPyRelation.fetchall
        original_fetchone = getattr(duckdb.DuckDBPyRelation, "fetchone", None)
        fetches = 0

        def guarded_fetchall(self: Any, *args: Any, **kwargs: Any) -> Any:
            nonlocal fetches
            fetches += 1
            return original_fetchall(self, *args, **kwargs)

        monkeypatch.setattr(duckdb.DuckDBPyRelation, "fetchall", guarded_fetchall)
        if original_fetchone is not None:

            def guarded_fetchone(self: Any, *args: Any, **kwargs: Any) -> Any:
                nonlocal fetches
                fetches += 1
                return original_fetchone(self, *args, **kwargs)

            monkeypatch.setattr(duckdb.DuckDBPyRelation, "fetchone", guarded_fetchone)
        reused = clean_data(reused_source)
        assert isinstance(reused, duckdb.DuckDBPyRelation)
        assert fetches == 0
        monkeypatch.undo()
        assert [row[0] for row in reused.project("projected_revenue").fetchall()] == pytest.approx([11.5, 23.0])
    finally:
        engine.close()
