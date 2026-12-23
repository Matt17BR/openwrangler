from __future__ import annotations

import pytest

from openwrangler_runtime.expression_ir import (
    EXPRESSION_IR_VERSION,
    ExpressionIrError,
    datetime_clause,
    filter_clause,
    formula_expression,
    formula_terms,
    predicate_clause,
    text_clause,
    window_clause,
)
from openwrangler_runtime.operation_catalog_generated import (
    AGGREGATION_COLUMN_TYPES,
    OPERATION_COLUMN_TYPES,
    OPERATION_DEFINITIONS,
)
from openwrangler_runtime.operations import operation_catalog

REFERENCE = {"id": "c:source:0", "name": "amount"}
RIGHT_REFERENCE = {"id": "c:source:1", "name": "tax"}


def test_formula_expression_and_compatibility_terms_share_left_to_right_ir() -> None:
    legacy = formula_expression({"leftColumn": REFERENCE, "operator": "add", "value": 2, "newColumn": "total"})
    assert legacy == {
        "kind": "formula",
        "version": EXPRESSION_IR_VERSION,
        "left": {"kind": "column", "reference": REFERENCE},
        "steps": [
            {
                "kind": "binary",
                "operator": "add",
                "right": {"kind": "literal", "value": 2},
            }
        ],
    }
    chained = formula_expression(
        {
            "leftColumn": REFERENCE,
            "newColumn": "total",
            "terms": [
                {"operator": "add", "rightColumn": RIGHT_REFERENCE},
                {"operator": "multiply", "value": 3},
            ],
        }
    )
    assert [step["right"]["kind"] for step in chained["steps"]] == ["column", "literal"]
    assert formula_terms(
        {
            "leftColumn": REFERENCE,
            "newColumn": "total",
            "terms": [
                {"operator": "add", "rightColumn": RIGHT_REFERENCE},
                {"operator": "multiply", "value": 3},
            ],
        }
    ) == [
        {"operator": "add", "rightColumn": RIGHT_REFERENCE},
        {"operator": "multiply", "value": 3},
    ]


def test_predicate_filter_text_datetime_and_window_clauses_are_canonical() -> None:
    assert predicate_clause({"kind": "predicate", "operator": "between", "value": 1, "secondValue": 3}) == {
        "kind": "predicate",
        "operator": "between",
        "value": 1,
        "secondValue": 3,
    }
    assert predicate_clause({"kind": "predicate", "operator": "isNull"}) == {
        "kind": "predicate",
        "operator": "isNull",
    }
    with pytest.raises(ExpressionIrError, match="secondValue"):
        predicate_clause({"kind": "predicate", "operator": "between", "value": 1})
    with pytest.raises(ExpressionIrError, match="operator"):
        predicate_clause({"kind": "predicate", "operator": "matches"})

    model = filter_clause(
        {
            "logic": "or",
            "filters": [
                {
                    "column": "amount",
                    "type": "integer",
                    "logic": "and",
                    "predicates": [{"kind": "predicate", "operator": "gt", "value": "5"}],
                }
            ],
            "sort": [],
        }
    )
    assert model["kind"] == "filter"
    assert model["filters"][0]["predicates"] == [{"kind": "predicate", "operator": "gt", "value": "5"}]

    assert text_clause("lowerText", {"column": REFERENCE, "newColumn": "lower"}) == {
        "kind": "text",
        "version": EXPRESSION_IR_VERSION,
        "operation": "lowerText",
        "input": {"kind": "column", "reference": REFERENCE},
        "output": "lower",
    }
    assert datetime_clause("extractDatetimePart", {"column": REFERENCE, "part": "month"}) == {
        "kind": "datetime",
        "version": EXPRESSION_IR_VERSION,
        "operation": "extractDatetimePart",
        "input": {"kind": "column", "reference": REFERENCE},
        "part": "month",
    }
    assert window_clause(
        {
            "function": "rolling_mean",
            "partitionBy": [REFERENCE],
            "orderBy": [{"column": RIGHT_REFERENCE, "direction": "asc"}],
        }
    ) == {
        "kind": "window",
        "version": EXPRESSION_IR_VERSION,
        "function": "rolling_mean",
        "partitionBy": [{"kind": "column", "reference": REFERENCE}],
        "orderBy": [{"column": RIGHT_REFERENCE, "direction": "asc"}],
    }
    with pytest.raises(ExpressionIrError, match="Window function"):
        window_clause({"function": "unsupported"})


def test_generated_operation_catalog_carries_shared_parameter_and_type_metadata() -> None:
    catalog = operation_catalog()
    assert len(catalog) == len(OPERATION_DEFINITIONS) == 43
    formula = next(item for item in catalog if item["kind"] == "formula")
    assert formula["referenceFields"] == ["leftColumn", "rightColumn"]
    assert formula["columnTypes"] == list(OPERATION_COLUMN_TYPES["formula"])
    assert formula["columnTypes"] == ["integer", "float", "decimal"]
    terms = next(spec for spec in formula["parameterSpecs"] if spec["name"] == "terms")
    assert terms == {
        "name": "terms",
        "required": False,
        "kind": "array",
        "minItems": 1,
        "maxItems": 8,
    }
    select = next(item for item in catalog if item["kind"] == "selectColumns")
    assert select["referenceListFields"] == ["columns"]
    assert set(AGGREGATION_COLUMN_TYPES) == {"sum", "mean", "min", "max", "median", "count", "nUnique", "first", "last"}
    for item in catalog:
        assert item["description"]
        assert item["icon"]
