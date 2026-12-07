"""Contract tests for readable, type-checked DuckDB generated cleaning code."""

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
    "sortRows": 28,
    "filterRows": 30,
    "dropMissingRows": 30,
    "fillMissingValues": 32,
    "dropDuplicates": 90,
    "markDuplicates": 90,
    "selectColumns": 16,
    "dropColumns": 14,
    "renameColumn": 18,
    "cloneColumn": 25,
    "extractStructFields": 68,
    "castColumn": 32,
    "formula": 38,
    "conditionalColumn": 35,
    "textLength": 25,
    "oneHotEncode": 135,
    "multiLabelBinarize": 130,
    "findReplace": 25,
    "replaceMatches": 220,
    "stripText": 25,
    "splitText": 25,
    "splitTextColumns": 25,
    "extractRegexGroup": 28,
    "capitalizeText": 25,
    "lowerText": 25,
    "upperText": 25,
    "denseRank": 50,
    "minMaxScale": 45,
    "roundNumber": 35,
    "floorNumber": 35,
    "ceilNumber": 35,
    "formatDatetime": 36,
    "pivotLonger": 105,
    "pivotWider": 165,
    "lookupColumns": 175,
    "groupBy": 45,
    "byExample": 25,
    "customCode": 135,
}

MULTI_STEP_LINE_LIMITS: dict[str, int] = {
    "tidy-customer-order": 130,
    "active-region-summary": 65,
    "tag-features": 155,
    "reshape-prices": 145,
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


def test_generated_checks_stop_on_missing_collision_family_and_timezone_mismatch() -> None:
    engine = DuckDBEngine()
    try:
        source = duckdb.sql(
            "SELECT * FROM (VALUES (1::BIGINT, TIMESTAMPTZ '2025-01-02 00:00:00+00'), (2, NULL)) t(units, ts)"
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
                                    {"kind": "predicate", "operator": "gte", "value": "2025-01-01T00:00:00+00:00"}
                                ],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
        ]
        bound, _ = _bind_steps(engine, source, specs)
        clean_data = _compile_fn(engine.compile_plan(bound))

        with pytest.raises(KeyError, match="units"):
            clean_data(duckdb.sql("SELECT TIMESTAMPTZ '2025-01-02 00:00:00+00' AS ts"))

        with pytest.raises(ValueError, match="next_units"):
            clean_data(source.project("*, 0 AS NEXT_UNITS"))

        with pytest.raises(TypeError, match="Column 'units' is DOUBLE, but this code was generated for integer"):
            clean_data(source.project("CAST(units AS DOUBLE) AS units, ts"))

        with pytest.raises(TypeError, match="timezone-aware datetime columns"):
            clean_data(source.project("units, CAST(ts AS TIMESTAMP) AS ts"))
    finally:
        engine.close()


def test_post_custom_code_check_block_stops_when_custom_code_changes_family() -> None:
    engine = DuckDBEngine()
    try:
        with duckdb.connect() as connection:
            source = connection.sql("SELECT * FROM (VALUES (1::BIGINT), (2)) t(units)")
            specs = [
                {"kind": "customCode", "params": {"code": "result = df.project('units + 1 AS units')"}},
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
            bound, _ = _bind_steps(engine, source, specs)
            code = engine.compile_plan(bound)
            assert_readable_python(code, bound)
            assert "# Stop if the custom code changed columns the next steps use." in code
            clean_data = _compile_fn(code)
            assert clean_data(source, connection=connection).fetchall() == [(2, 7), (3, 8)]

            mutated = code.replace("units + 1 AS units", "CAST(units AS VARCHAR) AS units")
            broken_fn = _compile_fn(mutated)
            with pytest.raises(TypeError, match="Column 'units' is VARCHAR, but this code was generated for integer"):
                broken_fn(source, connection=connection)
            assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
    finally:
        engine.close()
