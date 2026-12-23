"""Validation and parity tests for chained formulas."""

from __future__ import annotations

from decimal import Decimal
from math import isnan
from pathlib import Path
from typing import Any

import pandas as pd
import pytest
from generated_code_test_support import (
    assert_same_result,
    bind_plan,
    engine_for,
    execute_generated,
    source_frame,
)

from openwrangler_runtime.engines import PandasEngine, PolarsEngine
from openwrangler_runtime.operations import OperationError, formula_terms, validate_step

LEFT = {"id": "c:source:0", "name": "units"}
RIGHT = {"id": "c:source:1", "name": "order_id"}


def formula_step(terms: Any, **extra: Any) -> dict[str, Any]:
    return {
        "id": "chain",
        "kind": "formula",
        "params": {"leftColumn": LEFT, "newColumn": "result", "terms": terms, **extra},
    }


def test_formula_terms_validation_accepts_chains_and_rejects_invalid_shapes() -> None:
    terms = [
        {"operator": "subtract", "value": 4},
        {"operator": "multiply", "rightColumn": RIGHT},
        {"operator": "add", "value": "9007199254740993"},
    ]
    validated = validate_step(formula_step(terms))
    assert validated["params"] == {
        "leftColumn": LEFT,
        "newColumn": "result",
        "terms": terms,
    }
    assert formula_terms(validated["params"]) == terms
    legacy = validate_step(
        {
            "id": "legacy",
            "kind": "formula",
            "params": {"leftColumn": LEFT, "operator": "add", "value": 2, "newColumn": "result"},
        }
    )
    assert formula_terms(legacy["params"]) == [{"operator": "add", "value": 2}]

    eight_terms = [{"operator": "add", "value": index} for index in range(8)]
    assert len(validate_step(formula_step(eight_terms))["params"]["terms"]) == 8

    for invalid_terms in ([], [{"operator": "add", "value": 1}] * 9, {}):
        with pytest.raises(OperationError, match="between 1 and 8"):
            validate_step(formula_step(invalid_terms))

    mixed_terms = [{"operator": "add", "value": 1}]
    for legacy_field, legacy_value in (
        ("operator", "add"),
        ("rightColumn", RIGHT),
        ("value", 2),
    ):
        with pytest.raises(OperationError, match="cannot be combined"):
            validate_step(formula_step(mixed_terms, **{legacy_field: legacy_value}))

    invalid_term_cases = [
        ([{"value": 1}], "missing required parameters: operator"),
        ([{"operator": "add", "value": 1, "extra": True}], "unknown parameters"),
        ([{"operator": "log", "value": 1}], "operator is not supported"),
        ([{"operator": "add", "value": 1, "rightColumn": RIGHT}], "exactly one"),
        ([{"operator": "add"}], "exactly one"),
        ([{"operator": "add", "value": True}], "finite numeric value"),
        ([{"operator": "add", "value": "01"}], "canonical"),
        ([{"operator": "add", "rightColumn": {"id": "c:source:0"}}], "missing required fields: name"),
    ]
    for invalid_terms, message in invalid_term_cases:
        with pytest.raises(OperationError, match=message):
            validate_step(formula_step(invalid_terms))

    with pytest.raises(OperationError, match="reserved private row-identity prefix"):
        validate_step(
            formula_step(
                [
                    {
                        "operator": "add",
                        "rightColumn": {"id": "c:source:1", "name": "__OPEN_WRANGLER_INTERNAL_ROW_ID_x"},
                    }
                ]
            )
        )


def _formula_values(engine: Any, frame: Any, column: str) -> list[Any]:
    if isinstance(engine, PandasEngine):
        return frame[column].tolist()
    if isinstance(engine, PolarsEngine):
        if hasattr(frame, "collect"):
            frame = frame.collect()
        return frame[column].to_list()
    page = engine.page(frame, 0, 100)
    position = [entry["name"] for entry in engine.schema(frame)].index(column)
    return [
        None if row["values"][position]["kind"] == "null" else row["values"][position]["raw"] for row in page["rows"]
    ]


def _matches(actual: Any, expected: float | None) -> bool:
    if expected is None:
        return actual is None or (isinstance(actual, float) and isnan(actual)) or bool(pd.isna(actual))
    return isinstance(actual, (int, float, Decimal)) and float(actual) == pytest.approx(expected)


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "polars-lazy", "duckdb"])
def test_chained_formula_live_and_generated_match_left_to_right_across_engines(
    engine_name: str, tmp_path: Path
) -> None:
    base_engine = "polars" if engine_name == "polars-lazy" else engine_name
    engine = engine_for(base_engine)
    frame = source_frame(base_engine, ["units", "order_id"], lazy=engine_name == "polars-lazy")
    steps = [
        {
            "kind": "formula",
            "params": {
                "leftColumn": {"$column": "units"},
                "newColumn": "adjusted_score",
                "terms": [
                    {"operator": "subtract", "value": 4},
                    {"operator": "multiply", "rightColumn": {"$column": "order_id"}},
                    {"operator": "add", "value": 10},
                    {"operator": "modulo", "value": 17},
                    {"operator": "divide", "value": 2},
                    {"operator": "power", "value": 2},
                ],
            },
        }
    ]
    try:
        bound, live = bind_plan(engine, frame, steps, base_engine)
        generated = execute_generated(engine, frame, engine.compile_plan(bound), tmp_path)
        assert_same_result(engine, live, generated)
        expected = [30.25, 9.0, None, 4.0, 16.0, 42.25, 16.0, 0.25]
        for actual, desired in zip(_formula_values(engine, live, "adjusted_score"), expected, strict=True):
            assert _matches(actual, desired)
    finally:
        engine.close()


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "polars-lazy", "duckdb"])
def test_chained_formula_handles_canonical_integer_text_terms(engine_name: str, tmp_path: Path) -> None:
    base_engine = "polars" if engine_name == "polars-lazy" else engine_name
    engine = engine_for(base_engine)
    frame = source_frame(base_engine, ["units"], lazy=engine_name == "polars-lazy")
    steps = [
        {
            "kind": "formula",
            "params": {
                "leftColumn": {"$column": "units"},
                "newColumn": "text_terms",
                "terms": [
                    {"operator": "add", "value": "2"},
                    {"operator": "subtract", "value": "1"},
                    {"operator": "multiply", "value": "2"},
                ],
            },
        }
    ]
    try:
        bound, live = bind_plan(engine, frame, steps, base_engine)
        generated = execute_generated(engine, frame, engine.compile_plan(bound), tmp_path)
        assert_same_result(engine, live, generated)
        expected = [value * 2 + 2 if value is not None else None for value in [12, 8, None, 15, 20, 5, 12, 9]]
        for actual, desired in zip(_formula_values(engine, live, "text_terms"), expected, strict=True):
            assert _matches(actual, desired)
    finally:
        engine.close()


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "polars-lazy", "duckdb"])
def test_chained_formula_accepts_the_maximum_eight_terms(engine_name: str, tmp_path: Path) -> None:
    base_engine = "polars" if engine_name == "polars-lazy" else engine_name
    engine = engine_for(base_engine)
    frame = source_frame(base_engine, ["units"], lazy=engine_name == "polars-lazy")
    steps = [
        {
            "kind": "formula",
            "params": {
                "leftColumn": {"$column": "units"},
                "newColumn": "totals",
                "terms": [{"operator": "add", "value": index} for index in range(8)],
            },
        }
    ]
    try:
        bound, live = bind_plan(engine, frame, steps, base_engine)
        generated = execute_generated(engine, frame, engine.compile_plan(bound), tmp_path)
        assert_same_result(engine, live, generated)
        expected = [value + 28 if value is not None else None for value in [12, 8, None, 15, 20, 5, 12, 9]]
        for actual, desired in zip(_formula_values(engine, live, "totals"), expected, strict=True):
            assert _matches(actual, desired)
    finally:
        engine.close()
