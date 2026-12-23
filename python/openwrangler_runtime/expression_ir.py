from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import Any

from .limits import MAX_VIEW_VALUE_TEXT_CHARACTERS
from .operation_catalog_generated import FORMULA_OPERATORS, PREDICATE_OPERATORS

EXPRESSION_IR_VERSION = 1
MAX_FORMULA_TERMS = 8
MAX_EXPRESSION_NODES = 64
MAX_EXPRESSION_DEPTH = 16
MAX_EXPRESSION_CASE_BRANCHES = 16
MAX_EXPRESSION_CALL_ARGUMENTS = 8
MAX_EXPRESSION_ROUND_DIGITS = 12
EXPRESSION_CALL_FUNCTIONS = (
    "abs",
    "round",
    "clip",
    "log",
    "sqrt",
    "coalesce",
    "lower",
    "upper",
    "trim",
    "length",
    "concat",
)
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
_EXPRESSION_COLUMN_TYPES = frozenset(
    {
        "string",
        "integer",
        "float",
        "decimal",
        "boolean",
        "datetime",
        "date",
        "duration",
        "binary",
        "list",
        "struct",
        "unknown",
    }
)
_EXPRESSION_VALUE_COLUMN_TYPES = {
    "integer": "number",
    "float": "number",
    "decimal": "number",
    "string": "string",
    "boolean": "boolean",
}
_EXPRESSION_NULL_PREDICATES = frozenset({"isNull", "isNotNull", "isNaN", "isNotNaN"})
_EXPRESSION_PREDICATES_BY_TYPE = {
    "string": frozenset(
        {
            "contains",
            "startsWith",
            "endsWith",
            "equals",
            "notEquals",
            "gt",
            "gte",
            "lt",
            "lte",
            "between",
            "isNull",
            "isNotNull",
        }
    ),
    "integer": frozenset({"equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"}),
    "float": frozenset(
        {
            "equals",
            "notEquals",
            "gt",
            "gte",
            "lt",
            "lte",
            "between",
            "isNull",
            "isNotNull",
            "isNaN",
            "isNotNaN",
        }
    ),
    "decimal": frozenset({"equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"}),
    "boolean": frozenset({"equals", "notEquals", "isNull", "isNotNull"}),
    "datetime": frozenset({"equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"}),
    "date": frozenset({"equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"}),
    "duration": frozenset({"equals", "notEquals", "gt", "gte", "lt", "lte", "between", "isNull", "isNotNull"}),
    "binary": frozenset({"isNull", "isNotNull"}),
    "list": frozenset({"isNull", "isNotNull"}),
    "struct": frozenset({"isNull", "isNotNull"}),
    "unknown": frozenset({"isNull", "isNotNull"}),
}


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
    if operation == "dateDiff":
        clause: dict[str, Any] = {
            "kind": "datetime",
            "version": EXPRESSION_IR_VERSION,
            "operation": operation,
            "input": column_expression(params.get("startColumn"), f"{operation}.startColumn"),
            "endInput": column_expression(params.get("endColumn"), f"{operation}.endColumn"),
        }
        new_column = params.get("newColumn")
        if isinstance(new_column, str) and new_column:
            clause["output"] = new_column
        for key, value in params.items():
            if key not in {"startColumn", "endColumn", "newColumn"}:
                clause[key] = value
        return clause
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


def _expression_exact(
    value: Any, required: tuple[str, ...], optional: tuple[str, ...] = (), label: str = "expression"
) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        raise ExpressionIrError(f"{label} must be an object.")
    fields = set(value)
    allowed = set(required) | set(optional)
    unexpected = fields - allowed
    if unexpected:
        raise ExpressionIrError(f"{label} contains unknown fields: {', '.join(sorted(map(str, unexpected)))}.")
    missing = set(required) - fields
    if missing:
        raise ExpressionIrError(f"{label} is missing required fields: {', '.join(sorted(missing))}.")
    return value


def _expression_text(value: Any, label: str) -> str:
    if not isinstance(value, str):
        raise ExpressionIrError(f"{label} must be text.")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as error:
        raise ExpressionIrError(f"{label} must contain valid Unicode text.") from error
    if len(value) > MAX_VIEW_VALUE_TEXT_CHARACTERS:
        raise ExpressionIrError(f"{label} must not exceed {MAX_VIEW_VALUE_TEXT_CHARACTERS:,} Unicode code points.")
    return value


def _expression_column(value: Any, label: str, *, allow_bound: bool = False) -> dict[str, str]:
    optional = ("position", "rawType", "type") if allow_bound else ()
    record = _expression_exact(value, ("id", "name"), optional, label=label)
    identifier = record["id"]
    name = record["name"]
    if not isinstance(identifier, str) or not identifier:
        raise ExpressionIrError(f"{label}.id must be a non-empty string.")
    name = _expression_text(name, f"{label}.name")
    return {"id": identifier, "name": name}


def _expression_column_type(value: Any, label: str) -> str:
    if not isinstance(value, str) or value not in _EXPRESSION_COLUMN_TYPES:
        raise ExpressionIrError(f"{label} is not a supported column type.")
    return value


def _expression_predicate_value(value: Any, label: str) -> Any:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return _expression_text(value, label)
    if isinstance(value, int):
        if abs(value) > 9007199254740991:
            raise ExpressionIrError(f"{label} exceeds the exact integer range.")
        return value
    if isinstance(value, float):
        if not math.isfinite(value) or (value == 0 and math.copysign(1.0, value) < 0):
            raise ExpressionIrError(f"{label} must be a finite portable number.")
        if value.is_integer() and abs(value) > 9007199254740991:
            raise ExpressionIrError(f"{label} exceeds the exact integer range.")
        return value
    raise ExpressionIrError(f"{label} must be text, a finite number, or a Boolean.")


def _expression_literal_value(value: Any, label: str) -> Any:
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, str):
        return _expression_text(value, label)
    if isinstance(value, int):
        if abs(value) > 9007199254740991:
            raise ExpressionIrError(f"{label} exceeds the exact integer range.")
        return value
    if isinstance(value, float):
        if not math.isfinite(value) or (value == 0 and math.copysign(1.0, value) < 0):
            raise ExpressionIrError(f"{label} must be a finite portable number.")
        if value.is_integer() and abs(value) > 9007199254740991:
            raise ExpressionIrError(f"{label} exceeds the exact integer range.")
        return value
    raise ExpressionIrError(f"{label} must be a finite number, text, Boolean, or null.")


def _expression_predicate(value: Any, column_type: str, label: str) -> dict[str, Any]:
    record = _expression_exact(value, ("kind", "operator"), ("value", "secondValue"), label=label)
    if record["kind"] != "predicate":
        raise ExpressionIrError(f"{label}.kind must be 'predicate'.")
    operator = record["operator"]
    if not isinstance(operator, str) or operator not in PREDICATE_OPERATORS:
        raise ExpressionIrError(f"{label}.operator is not supported.")
    if operator not in _EXPRESSION_PREDICATES_BY_TYPE[column_type]:
        raise ExpressionIrError(f"{label}.operator is not available for {column_type} columns.")
    normalized: dict[str, Any] = {"kind": "predicate", "operator": operator}
    if operator in _EXPRESSION_NULL_PREDICATES:
        if "value" in record or "secondValue" in record:
            raise ExpressionIrError(f"{label} with {operator} must not contain comparison values.")
        return normalized
    if "value" not in record:
        raise ExpressionIrError(f"{label} requires value.")
    normalized["value"] = _expression_predicate_value(record["value"], f"{label}.value")
    if operator == "between":
        if "secondValue" not in record:
            raise ExpressionIrError(f"{label} requires secondValue.")
        normalized["secondValue"] = _expression_predicate_value(record["secondValue"], f"{label}.secondValue")
    elif "secondValue" in record:
        raise ExpressionIrError(f"{label} only uses secondValue with between.")
    return normalized


def _expression_literal_number(node: Any, label: str) -> int | float:
    if not isinstance(node, Mapping) or node.get("kind") != "literal":
        raise ExpressionIrError(f"{label} must be a numeric literal.")
    record = _expression_exact(node, ("kind", "value"), label=label)
    value = record["value"]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ExpressionIrError(f"{label} must be a finite numeric literal.")
    if isinstance(value, float):
        if not math.isfinite(value) or (value == 0 and math.copysign(1.0, value) < 0):
            raise ExpressionIrError(f"{label} must be a finite numeric literal.")
        if value.is_integer() and abs(value) > 9007199254740991:
            raise ExpressionIrError(f"{label} exceeds the exact integer range.")
    if isinstance(value, int) and abs(value) > 9007199254740991:
        raise ExpressionIrError(f"{label} exceeds the exact integer range.")
    return value


def _expression_compatible_type(types: Sequence[str], label: str) -> str:
    concrete = [kind for kind in types if kind != "null"]
    if not concrete:
        raise ExpressionIrError(f"{label} requires at least one typed value.")
    if any(kind != concrete[0] for kind in concrete[1:]):
        raise ExpressionIrError(f"{label} must use one compatible result type.")
    return concrete[0]


def _expression_node(
    value: Any,
    label: str,
    state: dict[str, int],
    depth: int,
    *,
    allow_bound: bool = False,
) -> tuple[dict[str, Any], str]:
    state["nodes"] += 1
    if state["nodes"] > MAX_EXPRESSION_NODES:
        raise ExpressionIrError(f"Expression may contain at most {MAX_EXPRESSION_NODES} nodes.")
    if depth > MAX_EXPRESSION_DEPTH:
        raise ExpressionIrError(f"Expression may be at most {MAX_EXPRESSION_DEPTH} levels deep.")
    if not isinstance(value, Mapping):
        raise ExpressionIrError(f"{label} must be an expression object with a kind.")
    kind = value.get("kind")
    if not isinstance(kind, str):
        raise ExpressionIrError(f"{label} must be an expression object with a kind.")
    if kind == "column":
        record = _expression_exact(value, ("kind", "column", "columnType"), label=label)
        column = _expression_column(record["column"], f"{label}.column", allow_bound=allow_bound)
        column_type = _expression_column_type(record["columnType"], f"{label}.columnType")
        mapped = _EXPRESSION_VALUE_COLUMN_TYPES.get(column_type)
        if mapped is None:
            raise ExpressionIrError(
                f"{label} column values must be numeric, text, or Boolean; "
                "use date, datetime, and duration columns in conditions."
            )
        return {"kind": "column", "column": column, "columnType": column_type}, mapped
    if kind == "literal":
        record = _expression_exact(value, ("kind", "value"), label=label)
        literal = _expression_literal_value(record["value"], f"{label}.value")
        mapped = (
            "null"
            if literal is None
            else "boolean"
            if isinstance(literal, bool)
            else "number"
            if isinstance(literal, (int, float))
            else "string"
        )
        return {"kind": "literal", "value": literal}, mapped
    if kind == "binary":
        record = _expression_exact(value, ("kind", "operator", "left", "right"), label=label)
        operator = record["operator"]
        if not isinstance(operator, str) or operator not in FORMULA_OPERATORS:
            raise ExpressionIrError(f"{label}.operator is not supported.")
        normalized_sides: dict[str, dict[str, Any]] = {}
        for side in ("left", "right"):
            node, side_type = _expression_node(
                record[side], f"{label}.{side}", state, depth + 1, allow_bound=allow_bound
            )
            if side_type not in {"number", "null"}:
                raise ExpressionIrError(f"{label}.{side} must be numeric.")
            normalized_sides[side] = node
        return {
            "kind": "binary",
            "operator": operator,
            "left": normalized_sides["left"],
            "right": normalized_sides["right"],
        }, "number"
    if kind == "call":
        record = _expression_exact(value, ("kind", "function", "arguments"), label=label)
        function = record["function"]
        if not isinstance(function, str) or function not in EXPRESSION_CALL_FUNCTIONS:
            raise ExpressionIrError(f"{label}.function is not supported.")
        arguments = record["arguments"]
        if (
            not isinstance(arguments, Sequence)
            or isinstance(arguments, (str, bytes))
            or not 1 <= len(arguments) <= MAX_EXPRESSION_CALL_ARGUMENTS
        ):
            raise ExpressionIrError(
                f"{label}.arguments must contain between 1 and {MAX_EXPRESSION_CALL_ARGUMENTS} arguments."
            )
        normalized_args: list[dict[str, Any]] = []
        argument_types: list[str] = []
        for index, argument in enumerate(arguments):
            node, node_type = _expression_node(
                argument, f"{label}.arguments[{index}]", state, depth + 1, allow_bound=allow_bound
            )
            normalized_args.append(node)
            argument_types.append(node_type)

        def require_type(index: int, allowed: frozenset[str], description: str) -> None:
            if argument_types[index] not in allowed:
                raise ExpressionIrError(f"{label}.{function} {description}")

        if function in {"abs", "log", "sqrt"}:
            if len(normalized_args) != 1:
                raise ExpressionIrError(f"{label}.{function} requires exactly one argument.")
            require_type(0, frozenset({"number", "null"}), "requires a numeric argument.")
            result_type = "number"
        elif function == "round":
            if not 1 <= len(normalized_args) <= 2:
                raise ExpressionIrError(f"{label}.round requires one or two arguments.")
            require_type(0, frozenset({"number", "null"}), "requires a numeric argument.")
            if len(normalized_args) == 2:
                digits = _expression_literal_number(normalized_args[1], f"{label}.arguments[1]")
                if (
                    isinstance(digits, bool)
                    or not isinstance(digits, (int, float))
                    or digits != math.floor(digits)
                    or not 0 <= digits <= MAX_EXPRESSION_ROUND_DIGITS
                ):
                    raise ExpressionIrError(
                        f"{label}.round digits must be a whole number from 0 to {MAX_EXPRESSION_ROUND_DIGITS}."
                    )
                normalized_args[1]["value"] = int(digits)
            result_type = "number"
        elif function == "clip":
            if len(normalized_args) != 3:
                raise ExpressionIrError(f"{label}.clip requires a value, a minimum, and a maximum.")
            require_type(0, frozenset({"number", "null"}), "requires a numeric value.")
            minimum = _expression_literal_number(normalized_args[1], f"{label}.arguments[1]")
            maximum = _expression_literal_number(normalized_args[2], f"{label}.arguments[2]")
            if minimum > maximum:
                raise ExpressionIrError(f"{label}.clip minimum must not exceed its maximum.")
            result_type = "number"
        elif function == "coalesce":
            if len(normalized_args) < 2:
                raise ExpressionIrError(f"{label}.coalesce requires at least two arguments.")
            result_type = _expression_compatible_type(argument_types, f"{label}.coalesce")
        elif function in {"lower", "upper", "trim"}:
            if len(normalized_args) != 1:
                raise ExpressionIrError(f"{label}.{function} requires exactly one argument.")
            require_type(0, frozenset({"string", "null"}), "requires a text argument.")
            result_type = "string"
        elif function == "length":
            if len(normalized_args) != 1:
                raise ExpressionIrError(f"{label}.length requires exactly one argument.")
            require_type(0, frozenset({"string", "null"}), "requires a text argument.")
            result_type = "number"
        elif function == "concat":
            if len(normalized_args) < 2:
                raise ExpressionIrError(f"{label}.concat requires at least two arguments.")
            for index in range(len(normalized_args)):
                require_type(index, frozenset({"string", "null"}), "requires text arguments.")
            result_type = "string"
        else:
            raise ExpressionIrError(f"{label}.function is not supported.")
        return {"kind": "call", "function": function, "arguments": normalized_args}, result_type
    if kind == "condition":
        record = _expression_exact(value, ("kind", "column", "columnType", "predicate"), label=label)
        column = _expression_column(record["column"], f"{label}.column", allow_bound=allow_bound)
        column_type = _expression_column_type(record["columnType"], f"{label}.columnType")
        predicate = _expression_predicate(record["predicate"], column_type, f"{label}.predicate")
        return {
            "kind": "condition",
            "column": column,
            "columnType": column_type,
            "predicate": predicate,
        }, "boolean"
    if kind == "logic":
        record = _expression_exact(value, ("kind", "operator", "operands"), label=label)
        operator = record["operator"]
        if operator not in {"and", "or", "not"}:
            raise ExpressionIrError(f"{label}.operator must be and, or, or not.")
        operands = record["operands"]
        if (
            not isinstance(operands, Sequence)
            or isinstance(operands, (str, bytes))
            or not 1 <= len(operands) <= MAX_EXPRESSION_CALL_ARGUMENTS
        ):
            raise ExpressionIrError(
                f"{label}.operands must contain between 1 and {MAX_EXPRESSION_CALL_ARGUMENTS} operands."
            )
        if operator == "not" and len(operands) != 1:
            raise ExpressionIrError(f"{label}.not requires exactly one operand.")
        if operator != "not" and len(operands) < 2:
            raise ExpressionIrError(f"{label}.{operator} requires at least two operands.")
        normalized_operands: list[dict[str, Any]] = []
        for index, operand in enumerate(operands):
            node, node_type = _expression_node(
                operand, f"{label}.operands[{index}]", state, depth + 1, allow_bound=allow_bound
            )
            if node_type not in {"boolean", "null"}:
                raise ExpressionIrError(f"{label}.operands[{index}] must be Boolean.")
            normalized_operands.append(node)
        return {"kind": "logic", "operator": operator, "operands": normalized_operands}, "boolean"
    if kind == "case":
        record = _expression_exact(value, ("kind", "branches", "otherwise"), label=label)
        branches = record["branches"]
        if (
            not isinstance(branches, Sequence)
            or isinstance(branches, (str, bytes))
            or not 1 <= len(branches) <= MAX_EXPRESSION_CASE_BRANCHES
        ):
            raise ExpressionIrError(
                f"{label}.branches must contain between 1 and {MAX_EXPRESSION_CASE_BRANCHES} branches."
            )
        normalized_branches: list[dict[str, Any]] = []
        branch_types: list[str] = []
        for index, branch in enumerate(branches):
            branch_label = f"{label}.branches[{index}]"
            branch_record = _expression_exact(branch, ("when", "then"), label=branch_label)
            when_node, when_type = _expression_node(
                branch_record["when"], f"{branch_label}.when", state, depth + 1, allow_bound=allow_bound
            )
            if when_type not in {"boolean", "null"}:
                raise ExpressionIrError(f"{branch_label}.when must be Boolean.")
            then_node, then_type = _expression_node(
                branch_record["then"], f"{branch_label}.then", state, depth + 1, allow_bound=allow_bound
            )
            normalized_branches.append({"when": when_node, "then": then_node})
            branch_types.append(then_type)
        otherwise_node, otherwise_type = _expression_node(
            record["otherwise"], f"{label}.otherwise", state, depth + 1, allow_bound=allow_bound
        )
        branch_types.append(otherwise_type)
        return (
            {"kind": "case", "branches": normalized_branches, "otherwise": otherwise_node},
            _expression_compatible_type(branch_types, f"{label}.case"),
        )
    raise ExpressionIrError(f"{label} uses unsupported expression kind: {kind}.")


def expression_clause(params: Mapping[str, Any]) -> dict[str, Any]:
    record = _expression_exact(
        params,
        ("newColumn", "resultType", "expression"),
        label="expression.params",
    )
    new_column = record["newColumn"]
    if not isinstance(new_column, str) or not new_column:
        raise ExpressionIrError("expression.newColumn must be a non-empty Unicode name.")
    _expression_text(new_column, "expression.newColumn")
    result_type = record["resultType"]
    if result_type not in {"float", "string", "boolean"}:
        raise ExpressionIrError("expression.resultType must be float, string, or boolean.")
    node, expression_type = _expression_node(record["expression"], "expression.expression", {"nodes": 0}, 0)
    expected = "number" if result_type == "float" else result_type
    if expression_type != expected:
        raise ExpressionIrError(
            f"expression expression type {expression_type} does not match resultType {result_type}."
        )
    return {
        "kind": "expression",
        "version": EXPRESSION_IR_VERSION,
        "output": new_column,
        "resultType": result_type,
        "expression": node,
    }


def expression_node_type(node: Mapping[str, Any]) -> str:
    return _expression_node(node, "expression.expression", {"nodes": 0}, 0, allow_bound=True)[1]
