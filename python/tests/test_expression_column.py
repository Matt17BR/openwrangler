"""Live and generated parity tests for the structured Expression column operation."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pytest
from generated_code_test_support import (
    _duckdb_snapshot,
    assert_readable_python,
    assert_same_result,
    bind_plan,
    engine_for,
    execute_generated,
    load_generated_code_plans,
    source_frame,
)

from openwrangler_runtime.engines.pandas_engine import PandasEngine
from openwrangler_runtime.engines.polars_engine import PolarsEngine

PLANS = load_generated_code_plans()


def _column(name: str) -> dict[str, str]:
    return {"$column": name}


def _column_node(name: str, column_type: str) -> dict[str, Any]:
    return {"kind": "column", "column": _column(name), "columnType": column_type}


def _literal(value: Any) -> dict[str, Any]:
    return {"kind": "literal", "value": value}


def _condition(
    name: str,
    column_type: str,
    operator: str,
    **values: Any,
) -> dict[str, Any]:
    return {
        "kind": "condition",
        "column": _column(name),
        "columnType": column_type,
        "predicate": {"kind": "predicate", "operator": operator, **values},
    }


def _call(function: str, *arguments: Any) -> dict[str, Any]:
    return {"kind": "call", "function": function, "arguments": list(arguments)}


def _binary(operator: str, left: Any, right: Any) -> dict[str, Any]:
    return {"kind": "binary", "operator": operator, "left": left, "right": right}


def _expression(new_column: str, result_type: str, expression: Any) -> dict[str, Any]:
    return {
        "kind": "expression",
        "params": {
            "newColumn": new_column,
            "resultType": result_type,
            "expression": expression,
        },
    }


PRICE = _column_node("price", "float")
UNITS = _column_node("units", "integer")
DISCOUNT = _column_node("discount", "float")
CUSTOMER = _column_node("customer", "string")

STEPS = [
    _expression(
        "expr_arithmetic",
        "float",
        _call(
            "round",
            _binary("multiply", _binary("subtract", PRICE, UNITS), DISCOUNT),
            _literal(2),
        ),
    ),
    _expression("expr_power", "float", _call("round", _binary("power", PRICE, _literal(2)), _literal(1))),
    _expression(
        "expr_modulo",
        "float",
        _call(
            "round",
            _binary("modulo", _binary("subtract", DISCOUNT, _literal(1)), _literal(0.3)),
            _literal(2),
        ),
    ),
    _expression(
        "expr_divide",
        "float",
        _call("round", _call("coalesce", _binary("divide", PRICE, DISCOUNT), _literal(-1)), _literal(3)),
    ),
    _expression(
        "expr_zero_divide",
        "float",
        _call("round", _call("coalesce", _binary("divide", _literal(1), DISCOUNT), _literal(-99)), _literal(3)),
    ),
    _expression(
        "expr_log",
        "float",
        _call("round", _call("log", _binary("subtract", PRICE, _literal(10))), _literal(4)),
    ),
    _expression(
        "expr_sqrt",
        "float",
        _call("round", _call("sqrt", _binary("subtract", PRICE, _literal(24.5))), _literal(4)),
    ),
    _expression(
        "expr_abs_clip",
        "float",
        _call(
            "round",
            _call(
                "clip",
                _call("abs", _binary("subtract", PRICE, _literal(20))),
                _literal(0),
                _literal(10),
            ),
            _literal(2),
        ),
    ),
    _expression("expr_coalesce", "float", _call("coalesce", PRICE, UNITS, _literal(99))),
    _expression(
        "expr_string",
        "string",
        _call(
            "concat",
            _call("lower", _call("trim", CUSTOMER)),
            _literal("|"),
            _call(
                "upper",
                _call("coalesce", _column_node("region", "string"), _literal("none")),
            ),
        ),
    ),
    _expression("expr_length", "float", _call("length", _call("trim", CUSTOMER))),
    _expression(
        "expr_case",
        "float",
        {
            "kind": "case",
            "branches": [
                {
                    "when": _condition("price", "float", "isNaN"),
                    "then": _literal(None),
                },
                {
                    "when": _condition("price", "float", "isNull"),
                    "then": _call("coalesce", PRICE, _literal(-1)),
                },
                {
                    "when": {
                        "kind": "logic",
                        "operator": "and",
                        "operands": [
                            _condition("region", "string", "equals", value="North"),
                            _condition("active", "boolean", "equals", value=True),
                        ],
                    },
                    "then": _call(
                        "clip",
                        _call(
                            "round",
                            _call(
                                "sqrt",
                                _call("abs", _binary("multiply", PRICE, UNITS)),
                            ),
                            _literal(2),
                        ),
                        _literal(0),
                        _literal(100),
                    ),
                },
                {
                    "when": {
                        "kind": "logic",
                        "operator": "not",
                        "operands": [
                            _condition("delivered_on", "date", "gte", value="2024-07-01"),
                        ],
                    },
                    "then": _call(
                        "clip",
                        _binary("divide", PRICE, _literal(2)),
                        _literal(0),
                        _literal(15),
                    ),
                },
            ],
            "otherwise": _literal(7.5),
        },
    ),
    _expression(
        "expr_boolean",
        "boolean",
        {
            "kind": "case",
            "branches": [
                {"when": _condition("price", "float", "isNull"), "then": _literal(None)},
                {"when": _condition("region", "string", "contains", value="th"), "then": _literal(True)},
                {"when": _condition("price", "float", "isNaN"), "then": _literal(False)},
            ],
            "otherwise": {
                "kind": "logic",
                "operator": "and",
                "operands": [
                    _condition("active", "boolean", "equals", value=True),
                    _condition("delivered_on", "date", "gte", value="2024-07-01"),
                ],
            },
        },
    ),
]

EXPECTED: dict[str, list[Any]] = {
    "expr_arithmetic": [0.4, 1.65, None, None, -1.5, 0.7, 0.4, 0.3],
    "expr_power": [399.6, 600.2, None, None, 100.0, 72.2, 399.6, 144.0],
    "expr_modulo": [0.25, 0.0, 0.2, None, 0.05, 0.1, 0.25, 0.0],
    "expr_divide": [399.8, 245.0, -1.0, -1.0, 66.667, 42.5, 399.8, 120.0],
    "expr_zero_divide": [20.0, 10.0, -99.0, -99.0, 6.667, 5.0, 20.0, 10.0],
    "expr_log": [2.3016, 2.6741, None, None, None, None, 2.3016, 0.6931],
    "expr_sqrt": [None, 0.0, None, None, None, None, None, None],
    "expr_abs_clip": [0.01, 4.5, None, None, 10.0, 10.0, 0.01, 8.0],
    "expr_coalesce": [19.99, 24.5, 99.0, 15.0, 10.0, 8.5, 19.99, 12.0],
    "expr_string": [
        "acme corp|NORTH",
        "beta llc|SOUTH",
        "beta llc|NORTH",
        None,
        "élodie|EAST",
        "straße gmbh|WEST",
        "acme corp|NORTH",
        "gamma inc|SOUTH",
    ],
    "expr_length": [9.0, 8.0, 8.0, None, 6.0, 11.0, 9.0, 9.0],
    "expr_case": [15.49, 12.25, -1.0, None, 5.0, 7.5, 7.5, 7.5],
    "expr_boolean": [True, True, None, False, False, True, True, True],
}


def _source_frame(engine_name: str) -> Any:
    frame = source_frame(engine_name)
    if engine_name != "pandas":
        return frame
    # The shared fixture format distinguishes null from NaN. Plain float64 cannot,
    # so use Pandas' nullable Float64 storage for this parity matrix.
    price_values = next(spec for spec in PLANS["source"]["columns"] if spec["name"] == "price")["values"]
    missing = [value is None for value in price_values]
    floats = [
        0.0 if is_missing else float("nan") if isinstance(value, dict) else float(value)
        for value, is_missing in zip(price_values, missing, strict=True)
    ]
    result = frame.copy()
    result["price"] = pd.Series(
        pd.arrays.FloatingArray(np.array(floats), np.array(missing, dtype=bool)),
        index=frame.index,
        name="price",
    )
    return result


def _canonical(value: Any) -> Any:
    if value is None or value is pd.NA or value is pd.NaT:
        return None
    if isinstance(value, (float, np.floating)) and math.isnan(float(value)):
        return None
    if isinstance(value, (float, np.floating)) and value == 0:
        return 0.0
    if isinstance(value, (bool, np.bool_)):
        return bool(value)
    return value


def _output_columns(engine: Any, frame: Any, names: list[str]) -> dict[str, list[Any]]:
    if isinstance(engine, PandasEngine):
        return {name: [_canonical(value) for value in frame[name].tolist()] for name in names}
    if isinstance(engine, PolarsEngine):
        collected = frame.collect() if hasattr(frame, "collect") else frame
        return {name: [_canonical(value) for value in collected[name].to_list()] for name in names}
    columns, rows = _duckdb_snapshot(engine, frame)
    positions = {name: columns.index(name) for name in names}
    return {name: [_canonical(row[positions[name]]) for row in rows] for name in names}


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "duckdb"])
def test_expression_runtime_matches_generated_code_and_expected_semantics(engine_name: str, tmp_path: Path) -> None:
    engine = engine_for(engine_name)
    frame = _source_frame(engine_name)
    try:
        bound_steps, live = bind_plan(engine, frame, STEPS, engine_name)
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps)
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        names = [step["params"]["newColumn"] for step in STEPS]
        for label, output in (("live", live), ("generated", generated)):
            observed = _output_columns(engine, output, names)
            assert observed == EXPECTED, f"{engine_name} {label} expression output changed"
    finally:
        engine.close()
