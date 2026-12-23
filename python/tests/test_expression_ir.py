from __future__ import annotations

import pytest

from openwrangler_runtime.expression_ir import (
    EXPRESSION_IR_VERSION,
    ExpressionIrError,
    datetime_clause,
    expression_clause,
    expression_node_type,
    filter_clause,
    formula_expression,
    formula_terms,
    predicate_clause,
    text_clause,
    window_clause,
)
from openwrangler_runtime.limits import MAX_VIEW_VALUE_TEXT_CHARACTERS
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
    assert datetime_clause(
        "dateDiff",
        {"startColumn": REFERENCE, "endColumn": RIGHT_REFERENCE, "unit": "hour", "newColumn": "gap"},
    ) == {
        "kind": "datetime",
        "version": EXPRESSION_IR_VERSION,
        "operation": "dateDiff",
        "input": {"kind": "column", "reference": REFERENCE},
        "endInput": {"kind": "column", "reference": RIGHT_REFERENCE},
        "unit": "hour",
        "output": "gap",
    }
    with pytest.raises(ExpressionIrError, match="endColumn"):
        datetime_clause("dateDiff", {"startColumn": REFERENCE, "unit": "hour"})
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
    assert len(catalog) == len(OPERATION_DEFINITIONS) == 52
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


def _expression_column(identifier: str = "c:source:0", name: str = "amount") -> dict[str, str]:
    return {"id": identifier, "name": name}


def _literal(value: object) -> dict[str, object]:
    return {"kind": "literal", "value": value}


def _column_node(identifier: str = "c:source:0", name: str = "amount", column_type: str = "float") -> dict[str, object]:
    return {
        "kind": "column",
        "column": _expression_column(identifier, name),
        "columnType": column_type,
    }


def _condition_node(
    identifier: str = "c:source:0",
    name: str = "amount",
    column_type: str = "float",
    operator: str = "isNull",
    **values: object,
) -> dict[str, object]:
    return {
        "kind": "condition",
        "column": _expression_column(identifier, name),
        "columnType": column_type,
        "predicate": {"kind": "predicate", "operator": operator, **values},
    }


def _call(function: str, *arguments: object) -> dict[str, object]:
    return {"kind": "call", "function": function, "arguments": list(arguments)}


def _binary(operator: str, left: object, right: object) -> dict[str, object]:
    return {"kind": "binary", "operator": operator, "left": left, "right": right}


def _expression_params(expression: object, result_type: str = "float", new_column: str = "result") -> dict[str, object]:
    return {"newColumn": new_column, "resultType": result_type, "expression": expression}


def test_expression_clause_normalizes_typed_multi_branch_case_and_functions() -> None:
    expression = {
        "kind": "case",
        "branches": [
            {
                "when": _condition_node("c:source:1", "day", "date", "equals", value="2024-01-01"),
                "then": _call("coalesce", _column_node(), _literal(0)),
            },
            {
                "when": _condition_node(operator="isNaN"),
                "then": _literal(None),
            },
        ],
        "otherwise": _call(
            "round",
            _call(
                "clip",
                _call("abs", _column_node()),
                _literal(0),
                _literal(5),
            ),
            _literal(2.0),
        ),
    }
    params = _expression_params(expression)
    clause = expression_clause(params)
    assert clause["kind"] == "expression"
    assert clause["output"] == "result"
    assert clause["resultType"] == "float"
    assert clause["expression"]["branches"][0]["when"]["predicate"] == {
        "kind": "predicate",
        "operator": "equals",
        "value": "2024-01-01",
    }
    assert clause["expression"]["otherwise"]["arguments"][1] == {"kind": "literal", "value": 2}
    assert expression_node_type(clause["expression"]) == "number"

    text_clause_value = expression_clause(
        _expression_params(
            _call(
                "concat",
                _call("upper", _call("trim", _column_node("c:source:2", "label", "string"))),
                _literal("!"),
            ),
            "string",
        )
    )
    assert expression_node_type(text_clause_value["expression"]) == "string"
    assert (
        expression_clause(_expression_params(_call("length", _column_node("c:source:2", "label", "string")), "float"))[
            "resultType"
        ]
        == "float"
    )


def test_expression_clause_rejects_malformed_parameters_and_bounds() -> None:
    valid = _expression_params(_literal(1))

    def rejects(params: dict[str, object], message: str) -> None:
        with pytest.raises(ExpressionIrError, match=message):
            expression_clause(params)

    rejected_parameter_sets = [
        ({key: value for key, value in valid.items() if key != "newColumn"}, "missing required"),
        ({**valid, "newColumn": ""}, "non-empty"),
        ({**valid, "newColumn": "x" * (MAX_VIEW_VALUE_TEXT_CHARACTERS + 1)}, "65,536"),
        ({**valid, "newColumn": "\ud800"}, "Unicode"),
        ({**valid, "resultType": "integer"}, "resultType"),
        ({**valid, "extra": True}, "unknown fields"),
    ]
    for params, message in rejected_parameter_sets:
        rejects(params, message)
    rejects(_expression_params(_literal(1), "boolean"), "does not match resultType")
    rejects(_expression_params({"kind": "literal", "value": -0.0}), "finite portable")
    rejects(_expression_params({"kind": "literal", "value": 9007199254740992}), "exact integer range")
    rejects(_expression_params({"kind": "literal", "value": 1e20}), "exact integer range")
    rejects(_expression_params({"kind": "literal", "value": True, "extra": 1}), "unknown fields")
    rejects(_expression_params({"kind": "unknown"}), "unsupported expression kind")
    rejects(_expression_params(_column_node(column_type="date")), "numeric, text, or Boolean")


def test_expression_clause_rejects_incompatible_calls_predicates_and_logic() -> None:
    def rejects(expression: object, message: str, result_type: str = "float") -> None:
        with pytest.raises(ExpressionIrError, match=message):
            expression_clause(_expression_params(expression, result_type))

    rejects(_call("abs"), "between 1 and 8 arguments")
    rejects(_call("abs", _literal(1), _literal(2)), "requires exactly one argument")
    rejects(_call("abs", _literal("x")), "numeric argument")
    rejects(_call("round", _literal(1), _literal(13)), "whole number from 0 to 12")
    rejects(_call("round", _literal(1), _literal(1.5)), "whole number from 0 to 12")
    rejects(_call("round", _literal(1), _column_node()), "numeric literal")
    rejects(_call("clip", _literal(1), _literal(5), _literal(2)), "minimum must not exceed")
    rejects(_call("coalesce", _literal(1), _literal("x")), "compatible result type")
    rejects(_call("coalesce", _literal(None), _literal(None)), "at least one typed value")
    rejects(_call("lower", _literal(1)), "text argument", "string")
    rejects(_call("concat", _literal("only")), "at least two arguments", "string")
    rejects(_call("unknown", _literal(1)), "not supported")
    rejects(
        _condition_node("c:source:1", "day", "date", "isNaN"),
        "not available for date",
        "boolean",
    )
    rejects(
        {"kind": "condition", **_condition_node(operator="isNull", value=1)},
        "must not contain comparison values",
        "boolean",
    )
    rejects(
        _condition_node(operator="between", value=1),
        "requires secondValue",
        "boolean",
    )
    rejects(
        _condition_node(operator="equals", value=1, secondValue=2),
        "only uses secondValue",
        "boolean",
    )
    rejects(_condition_node(operator="equals", value=9007199254740992), "exact integer range", "boolean")
    rejects(_condition_node(operator="equals", value="x" * (MAX_VIEW_VALUE_TEXT_CHARACTERS + 1)), "65,536", "boolean")
    rejects(
        {"kind": "logic", "operator": "not", "operands": [_literal(True), _literal(False)]},
        "exactly one operand",
        "boolean",
    )
    rejects(
        {"kind": "logic", "operator": "and", "operands": [_literal(True)]},
        "at least two operands",
        "boolean",
    )
    rejects(
        {"kind": "logic", "operator": "and", "operands": [_literal(True), _literal(1)]},
        "must be Boolean",
        "boolean",
    )


def test_expression_clause_enforces_node_depth_call_and_branch_limits() -> None:
    deep: object = _literal(1)
    for _ in range(16):
        deep = _binary("add", deep, _literal(1))
    expression_clause(_expression_params(deep))
    with pytest.raises(ExpressionIrError, match="at most 16 levels deep"):
        expression_clause(_expression_params(_binary("add", deep, _literal(1))))

    wide_case = {
        "kind": "case",
        "branches": [
            {
                "when": _condition_node(operator="isNotNull"),
                "then": _call("coalesce", _literal(1), _literal(2)),
            }
            for _ in range(16)
        ],
        "otherwise": _literal(0),
    }
    with pytest.raises(ExpressionIrError, match="at most 64 nodes"):
        expression_clause(_expression_params(wide_case))
    with pytest.raises(ExpressionIrError, match="between 1 and 16 branches"):
        expression_clause(
            _expression_params(
                {
                    "kind": "case",
                    "branches": [{"when": _literal(True), "then": _literal(1)} for _ in range(17)],
                    "otherwise": _literal(0),
                }
            )
        )
    with pytest.raises(ExpressionIrError, match="between 1 and 8 arguments"):
        expression_clause(_expression_params(_call("coalesce", *[_literal(1) for _ in range(9)])))
    with pytest.raises(ExpressionIrError, match="at least one typed value"):
        expression_clause(
            _expression_params(
                {
                    "kind": "case",
                    "branches": [{"when": _literal(True), "then": _literal(None)}],
                    "otherwise": _literal(None),
                }
            )
        )
    with pytest.raises(ExpressionIrError, match="when must be Boolean"):
        expression_clause(
            _expression_params(
                {
                    "kind": "case",
                    "branches": [{"when": _literal(1), "then": _literal(1)}],
                    "otherwise": _literal(0),
                }
            )
        )
