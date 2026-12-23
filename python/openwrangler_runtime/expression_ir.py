from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from .operation_catalog_generated import FORMULA_OPERATORS, PREDICATE_OPERATORS

EXPRESSION_IR_VERSION = 1
MAX_FORMULA_TERMS = 8
_NULL_PREDICATE_OPERATORS = frozenset({"isNull", "isNotNull", "isNaN", "isNotNaN"})
_TWO_VALUE_PREDICATE_OPERATORS = frozenset({"between"})
_SINGLE_TEXT_TRANSFORMS = frozenset(
    {"findReplace", "stripText", "splitText", "lowerText", "upperText", "capitalizeText"}
)
_DATETIME_OPERATIONS = frozenset(
    {
        "extractDatetimePart",
        "truncateDatetime",
        "dateDiff",
        "dateAdd",
        "convertTimezone",
    }
)
_WINDOW_FUNCTIONS = frozenset(
    {
        "row_number",
        "rank",
        "dense_rank",
        "lag",
        "lead",
        "cumsum",
        "cummean",
        "cummin",
        "cummax",
        "rolling_mean",
        "rolling_sum",
        "pct_change",
        "percent_of_group",
    }
)


class ExpressionIrError(ValueError):
    """Raised when a public step cannot be lowered to the shared expression IR."""


def _column_reference(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise ExpressionIrError(f"{label} must be a column reference with id and name.")
    identifier = value.get("id")
    name = value.get("name")
    if not isinstance(identifier, str) or not identifier or not isinstance(name, str):
        raise ExpressionIrError(f"{label} is not a valid column reference.")
    return {str(key): item for key, item in value.items()}


def column_expression(reference: Any, label: str = "column") -> dict[str, Any]:
    return {"kind": "column", "reference": _column_reference(reference, label)}


def literal_expression(value: Any) -> dict[str, Any]:
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise ExpressionIrError("Expression literal must be a finite number or canonical integer text.")
    if isinstance(value, float) and not value == value:
        raise ExpressionIrError("Expression literal must not be NaN.")
    if isinstance(value, float) and value in (float("inf"), float("-inf")):
        raise ExpressionIrError("Expression literal must be finite.")
    return {"kind": "literal", "value": value}


def _binary_step(operator: Any, right_column: Any, value: Any, label: str) -> dict[str, Any]:
    if not isinstance(operator, str) or operator not in FORMULA_OPERATORS:
        raise ExpressionIrError(f"{label}.operator is not a supported formula operator.")
    has_column = right_column is not None
    has_value = value is not None
    if has_column == has_value:
        raise ExpressionIrError(f"{label} requires exactly one right column or value operand.")
    right = column_expression(right_column, f"{label}.rightColumn") if has_column else literal_expression(value)
    return {"kind": "binary", "operator": operator, "right": right}


def formula_expression(params: Mapping[str, Any]) -> dict[str, Any]:
    """Lower a legacy single binary formula or a chained formula to folded left-to-right IR."""
    if not isinstance(params, Mapping):
        raise ExpressionIrError("Formula parameters must be an object.")
    left = column_expression(params.get("leftColumn"), "formula.leftColumn")
    if "terms" in params:
        terms = params.get("terms")
        if not isinstance(terms, Sequence) or isinstance(terms, (str, bytes)):
            raise ExpressionIrError("formula.terms must be an array.")
        if not 1 <= len(terms) <= MAX_FORMULA_TERMS:
            raise ExpressionIrError(f"formula.terms must contain between 1 and {MAX_FORMULA_TERMS} terms.")
        steps = []
        for index, term in enumerate(terms):
            if not isinstance(term, Mapping):
                raise ExpressionIrError(f"formula.terms[{index}] must be an object.")
            steps.append(
                _binary_step(
                    term.get("operator"),
                    term.get("rightColumn") if "rightColumn" in term else None,
                    term.get("value") if "value" in term else None,
                    f"formula.terms[{index}]",
                )
            )
        return {"kind": "formula", "version": EXPRESSION_IR_VERSION, "left": left, "steps": steps}
    steps = [
        _binary_step(
            params.get("operator"),
            params.get("rightColumn") if "rightColumn" in params else None,
            params.get("value") if "value" in params else None,
            "formula",
        )
    ]
    return {"kind": "formula", "version": EXPRESSION_IR_VERSION, "left": left, "steps": steps}


def formula_terms(params: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Compatibility view of folded IR terms used by the four execution/codegen compilers."""
    terms: list[dict[str, Any]] = []
    for step in formula_expression(params)["steps"]:
        right = step["right"]
        if right["kind"] == "column":
            terms.append({"operator": step["operator"], "rightColumn": right["reference"]})
        else:
            terms.append({"operator": step["operator"], "value": right["value"]})
    return terms


def predicate_clause(predicate: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(predicate, Mapping):
        raise ExpressionIrError("Predicate must be an object.")
    operator = predicate.get("operator")
    if not isinstance(operator, str) or operator not in PREDICATE_OPERATORS:
        raise ExpressionIrError("Predicate operator is not supported.")
    clause: dict[str, Any] = {"kind": "predicate", "operator": operator}
    if operator not in _NULL_PREDICATE_OPERATORS:
        if "value" not in predicate:
            raise ExpressionIrError(f"Predicate operator {operator} requires value.")
        clause["value"] = predicate["value"]
    if operator in _TWO_VALUE_PREDICATE_OPERATORS:
        if "secondValue" not in predicate:
            raise ExpressionIrError(f"Predicate operator {operator} requires secondValue.")
        clause["secondValue"] = predicate["secondValue"]
    return clause


def filter_clause(model: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(model, Mapping):
        raise ExpressionIrError("Filter model must be an object.")
    filters = model.get("filters", ())
    if not isinstance(filters, Sequence) or isinstance(filters, (str, bytes)):
        raise ExpressionIrError("Filter model filters must be an array.")
    normalised: list[dict[str, Any]] = []
    for index, column_filter in enumerate(filters):
        if not isinstance(column_filter, Mapping):
            raise ExpressionIrError(f"Filter model filters[{index}] must be an object.")
        column = column_filter.get("column")
        declared_type = column_filter.get("type")
        name = column.get("name") if isinstance(column, Mapping) else column
        if not isinstance(name, str) or not isinstance(declared_type, str):
            raise ExpressionIrError(f"Filter model filters[{index}] requires column and type.")
        predicates: Any = column_filter.get("predicates", ())
        if not isinstance(predicates, Sequence) or isinstance(predicates, (str, bytes)):
            raise ExpressionIrError(f"Filter model filters[{index}].predicates must be an array.")
        clauses = [predicate_clause(predicate) for predicate in predicates]
        normalised.append(
            {
                "kind": "columnFilter",
                "column": name,
                "type": declared_type,
                "logic": column_filter.get("logic", "and"),
                "predicates": clauses,
            }
        )
    return {
        "kind": "filter",
        "version": EXPRESSION_IR_VERSION,
        "logic": model.get("logic", "and"),
        "filters": normalised,
        "sort": [dict(rule) for rule in model.get("sort", ())],
    }


def _output_clause(kind: str, params: Mapping[str, Any]) -> dict[str, Any]:
    clause: dict[str, Any] = {
        "kind": kind,
        "version": EXPRESSION_IR_VERSION,
        "input": column_expression(params.get("column"), f"{kind}.column"),
    }
    new_column = params.get("newColumn")
    if isinstance(new_column, str) and new_column:
        clause["output"] = new_column
    return clause


def text_clause(kind: str, params: Mapping[str, Any]) -> dict[str, Any]:
    if kind not in _SINGLE_TEXT_TRANSFORMS:
        raise ExpressionIrError(f"Text operation {kind!r} is not supported by the shared clause IR.")
    clause = _output_clause(kind, params)
    clause["kind"] = "text"
    clause["operation"] = kind
    if kind == "findReplace":
        clause["find"] = params.get("find")
        clause["replacement"] = params.get("replacement")
        clause["regex"] = bool(params.get("regex", False))
    elif kind == "stripText":
        clause["characters"] = params.get("characters")
    elif kind == "splitText":
        clause["delimiter"] = params.get("delimiter")
        clause["index"] = params.get("index")
    return clause


def datetime_clause(operation: str, params: Mapping[str, Any]) -> dict[str, Any]:
    if operation not in _DATETIME_OPERATIONS:
        raise ExpressionIrError(f"Datetime operation {operation!r} is not supported by the shared clause IR.")
    clause = _output_clause(operation, params)
    clause["kind"] = "datetime"
    clause["operation"] = operation
    for key, value in params.items():
        if key not in {"column", "newColumn"}:
            clause[key] = value
    return clause


def window_clause(params: Mapping[str, Any]) -> dict[str, Any]:
    function = params.get("function")
    if not isinstance(function, str) or function not in _WINDOW_FUNCTIONS:
        raise ExpressionIrError("Window function is not supported by the shared clause IR.")
    partition_by = params.get("partitionBy", ())
    order_by = params.get("orderBy", ())
    if not isinstance(partition_by, Sequence) or isinstance(partition_by, (str, bytes)):
        raise ExpressionIrError("window.partitionBy must be an array.")
    if not isinstance(order_by, Sequence) or isinstance(order_by, (str, bytes)):
        raise ExpressionIrError("window.orderBy must be an array.")
    clause: dict[str, Any] = {
        "kind": "window",
        "version": EXPRESSION_IR_VERSION,
        "function": function,
        "partitionBy": [
            column_expression(reference, f"window.partitionBy[{index}]") for index, reference in enumerate(partition_by)
        ],
        "orderBy": [dict(rule) for rule in order_by],
    }
    if isinstance(params.get("newColumn"), str) and params["newColumn"]:
        clause["output"] = params["newColumn"]
    for key, value in params.items():
        if key not in {"function", "partitionBy", "orderBy", "newColumn"}:
            clause[key] = value
    return clause
