from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from math import isfinite
from typing import Any

from ..expression_ir import expression_node_type
from ..operations import formula_scalar_value
from ..portable_regex import (
    portable_regex_contract,
)
from ._duckdb_sql_primitives import (
    _is_float_type,
    _is_integer_type,
    _quote_ident,
    _semantic_type,
    _sql_literal,
    _unique_internal,
    _valid_predicate,
)
from .base import (
    EngineError,
    bound_column_name,
    coerce_typed_view_value,
    validate_view_predicate_operator,
)

_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"


_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"


_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)


_DUCKDB_EXPRESSION_TRIM_CHARACTERS = " \t\n\r\v\f"


_PORTABLE_INTEGER_MAX = 10**38 - 1


_PORTABLE_INTEGER_MIN = -_PORTABLE_INTEGER_MAX


def _bound_duckdb_filter_model(model: Mapping[str, Any]) -> dict[str, Any]:
    return {
        **model,
        "filters": [
            {**column_filter, "column": bound_column_name(column_filter["column"], "filterRows")}
            for column_filter in model.get("filters", [])
        ],
        "sort": [{**rule, "column": bound_column_name(rule["column"], "filterRows")} for rule in model.get("sort", [])],
    }


def _filter_query(columns: Iterable[str], model: Mapping[str, Any], *, tiebreak: str | None = None) -> str:
    available = set(columns)
    column_conditions: list[str] = []
    for column_filter in model.get("filters", []):
        column = column_filter.get("column")
        if available and column not in available:
            continue
        identifier = _quote_ident(column)
        conditions: list[str] = []
        value_filter = column_filter.get("valueFilter")
        column_type = column_filter.get("type")
        if value_filter and (
            value_filter.get("selectedValues") or value_filter.get("includeNulls") or value_filter.get("includeNaN")
        ):
            alternatives: list[str] = []
            selected = [coerce_typed_view_value(value, column_type) for value in value_filter.get("selectedValues", [])]
            if selected:
                alternatives.append(f"{identifier} IN ({', '.join(_sql_literal(value) for value in selected)})")
            if value_filter.get("includeNulls"):
                alternatives.append(f"{identifier} IS NULL")
            if value_filter.get("includeNaN") and column_filter.get("type") == "float":
                alternatives.append(f"coalesce(system.main.isnan({identifier}), FALSE)")
            if not alternatives:
                alternatives.append("FALSE")
            conditions.append("(" + " OR ".join(alternatives) + ")")
        conditions.extend(
            _predicate_expression(identifier, predicate, column_type)
            for predicate in column_filter.get("predicates", [])
        )
        if conditions:
            operator = " OR " if column_filter.get("logic") == "or" else " AND "
            column_conditions.append("(" + operator.join(conditions) + ")")

    where = ""
    if column_conditions:
        operator = " OR " if model.get("logic") == "or" else " AND "
        where = " WHERE " + operator.join(column_conditions)

    order = _sort_clause(available, model)
    if order is None:
        return f"SELECT * FROM ow{where}"
    if tiebreak is not None:
        return f"SELECT * FROM ow{where} ORDER BY {order}, {_quote_ident(tiebreak)}"
    order_name = _unique_internal(available, "__ow_sort_order")
    return (
        f"SELECT * EXCLUDE ({_quote_ident(order_name)}) FROM "
        f"(SELECT *, row_number() OVER () AS {_quote_ident(order_name)} FROM ow{where}) AS sorted "
        f"ORDER BY {order}, {_quote_ident(order_name)}"
    )


def _sorted_order_query(available: set[str], order: str, row_id: str, row_id_order: bool) -> str:
    """Number rows exactly as ``_filter_query`` sorts them, breaking ties by row ID or by source position."""

    identity = _quote_ident(row_id)
    if row_id_order:
        return (
            f'SELECT system.main."-"(row_number() OVER (ORDER BY {order}, {identity}), 1) AS pos, '
            f"{identity} AS rid FROM ow"
        )
    ordinal = _quote_ident(_unique_internal(available, "__ow_sort_order"))
    return (
        f'SELECT system.main."-"(row_number() OVER (ORDER BY {order}, {ordinal}), 1) AS pos, {identity} AS rid '
        f"FROM (SELECT *, row_number() OVER () AS {ordinal} FROM ow) AS numbered"
    )


def _sort_clause(available: set[str], model: Mapping[str, Any]) -> str | None:
    rules = [rule for rule in model.get("sort", []) if not available or rule.get("column") in available]
    if not rules:
        return None
    return ", ".join(
        f"{_quote_ident(rule['column'])} {str(rule.get('direction', 'asc')).upper()} "
        f"NULLS {str(rule.get('nulls', 'last')).upper()}"
        for rule in rules
    )


def _predicate_expression(identifier: str, predicate: Mapping[str, Any], column_type: str | None) -> str:
    operator = validate_view_predicate_operator(column_type, predicate.get("operator"))
    value = (
        coerce_typed_view_value(predicate.get("value"), column_type)
        if operator not in {"contains", "startsWith", "endsWith", "isNull", "isNotNull", "isNaN", "isNotNaN"}
        else predicate.get("value")
    )
    if operator == "isNull":
        return f"{identifier} IS NULL"
    if operator == "isNotNull":
        return f"{identifier} IS NOT NULL"
    if operator == "isNaN":
        return f"coalesce(system.main.isnan({identifier}), FALSE)" if column_type == "float" else "FALSE"
    if operator == "isNotNaN":
        return f"coalesce(NOT system.main.isnan({identifier}), TRUE)" if column_type == "float" else "TRUE"
    if operator == "equals":
        result = f"{identifier} = {_sql_literal(value)}"
    elif operator == "notEquals":
        result = f"{identifier} <> {_sql_literal(value)}"
    elif operator == "contains":
        result = (
            f"system.main.contains(system.main.translate(CAST({identifier} AS VARCHAR), {_sql_literal(_ASCII_UPPER)}, "
            f"{_sql_literal(_ASCII_LOWER)}), {_sql_literal(str(value).translate(_ASCII_TO_LOWER))})"
        )
    elif operator == "startsWith":
        result = f"system.main.starts_with(CAST({identifier} AS VARCHAR), {_sql_literal(str(value))})"
    elif operator == "endsWith":
        result = f"system.main.ends_with(CAST({identifier} AS VARCHAR), {_sql_literal(str(value))})"
    elif operator in {"gt", "gte", "lt", "lte"}:
        symbol = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[operator]
        result = f"{identifier} {symbol} {_sql_literal(value)}"
    else:
        second = _sql_literal(coerce_typed_view_value(predicate.get("secondValue"), column_type))
        result = f"({identifier} >= {_sql_literal(value)} AND {identifier} <= {second})"
    valid = f"{identifier} IS NOT NULL"
    if column_type == "float":
        valid += f" AND coalesce(NOT system.main.isnan({identifier}), FALSE)"
    return f"(({result}) AND {valid})"


def _duckdb_expression_sql(
    frame: Any,
    columns: Sequence[str],
    raw_types: Sequence[Any],
    node: Mapping[str, Any],
    expected: str | None = None,
) -> tuple[str, str]:
    kind = node["kind"]
    if kind == "literal":
        value = node["value"]
        if value is None:
            dtype = expected or "number"
            sql_type = {"number": "DOUBLE", "float": "DOUBLE", "string": "VARCHAR", "boolean": "BOOLEAN"}[dtype]
            return f"CAST(NULL AS {sql_type})", "null"
        if isinstance(value, bool):
            return f"CAST({_sql_literal(value)} AS BOOLEAN)", "boolean"
        if isinstance(value, str):
            return f"CAST({_sql_literal(value)} AS VARCHAR)", "string"
        return f"CAST({_sql_literal(float(value))} AS DOUBLE)", "number"
    if kind in {"column", "condition"}:
        column = bound_column_name(node["column"], "expression")
        if column not in columns:
            raise EngineError("Expression references a column outside the active dataframe.")
        raw_type = str(raw_types[columns.index(column)])
        if _semantic_type(raw_type) != node["columnType"]:
            raise EngineError("Expression input type no longer matches its declared type.")
        identifier = _quote_ident(column)
        if kind == "condition":
            return _predicate_expression(identifier, node["predicate"], node["columnType"]), "boolean"
        if node["columnType"] in {"integer", "float", "decimal"}:
            numeric = f"CAST({identifier} AS DOUBLE)"
            return f"CASE WHEN isfinite({numeric}) THEN {numeric} ELSE CAST(NULL AS DOUBLE) END", "number"
        if node["columnType"] == "string":
            return f"CAST({identifier} AS VARCHAR)", "string"
        return f"CAST({identifier} AS BOOLEAN)", "boolean"
    if kind == "binary":
        left, _ = _duckdb_expression_sql(frame, columns, raw_types, node["left"], "number")
        right, _ = _duckdb_expression_sql(frame, columns, raw_types, node["right"], "number")
        operator = node["operator"]
        if operator == "add":
            result = f"({left} + {right})"
        elif operator == "subtract":
            result = f"({left} - {right})"
        elif operator == "multiply":
            result = f"({left} * {right})"
        elif operator == "divide":
            result = f"({left} / {right})"
        elif operator == "modulo":
            result = f"({left} - {right} * floor({left} / {right}))"
        else:
            result = f"power({left}, {right})"
        return (
            f"CASE WHEN isfinite({result}) THEN {result} ELSE CAST(NULL AS DOUBLE) END",
            "number",
        )
    if kind == "call":
        function = node["function"]
        arguments = node["arguments"]
        if function in {"abs", "round", "clip", "log", "sqrt"}:
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, arguments[0], "number")
            if function == "abs":
                return f"abs({value})", "number"
            if function == "round":
                digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
                return f"round_even({value}, {digits})", "number"
            if function == "clip":
                minimum = f"CAST({_sql_literal(float(arguments[1]['value']))} AS DOUBLE)"
                maximum = f"CAST({_sql_literal(float(arguments[2]['value']))} AS DOUBLE)"
                return (
                    f"CASE WHEN {value} < {minimum} THEN {minimum} "
                    f"WHEN {value} > {maximum} THEN {maximum} ELSE {value} END",
                    "number",
                )
            if function == "log":
                return (
                    f"CASE WHEN {value} > 0 THEN ln({value}) ELSE CAST(NULL AS DOUBLE) END",
                    "number",
                )
            return (
                f"CASE WHEN {value} >= 0 THEN sqrt({value}) ELSE CAST(NULL AS DOUBLE) END",
                "number",
            )
        if function == "coalesce":
            values = [
                _duckdb_expression_sql(frame, columns, raw_types, argument, expected)[0] for argument in arguments
            ]
            node_type = expression_node_type(node)
            return f"coalesce({', '.join(values)})", (
                "boolean" if node_type == "boolean" else "string" if node_type == "string" else "number"
            )
        if function in {"lower", "upper", "trim"}:
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, arguments[0], "string")
            if function == "lower":
                return f"lower({value})", "string"
            if function == "upper":
                return f"upper({value})", "string"
            return f"trim({value}, {_sql_literal(_DUCKDB_EXPRESSION_TRIM_CHARACTERS)})", "string"
        if function == "length":
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, arguments[0], "string")
            return f"CAST(length({value}) AS DOUBLE)", "number"
        if function == "concat":
            values = [
                _duckdb_expression_sql(frame, columns, raw_types, argument, "string")[0] for argument in arguments
            ]
            return "(" + " || ".join(values) + ")", "string"
        raise EngineError(f"Unsupported expression function: {function}")
    if kind == "logic":
        operands = [
            _duckdb_expression_sql(frame, columns, raw_types, operand, "boolean")[0] for operand in node["operands"]
        ]
        if node["operator"] == "not":
            return f"(NOT coalesce({operands[0]}, FALSE))", "boolean"
        joiner = " AND " if node["operator"] == "and" else " OR "
        return "(" + joiner.join(f"coalesce({operand}, FALSE)" for operand in operands) + ")", "boolean"
    if kind == "case":
        branches = []
        branch_type = expected or "number"
        for branch in node["branches"]:
            condition, _ = _duckdb_expression_sql(frame, columns, raw_types, branch["when"], "boolean")
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, branch["then"], branch_type)
            branches.append(f"WHEN coalesce({condition}, FALSE) THEN {value}")
        otherwise, _ = _duckdb_expression_sql(frame, columns, raw_types, node["otherwise"], branch_type)
        return f"CASE {' '.join(branches)} ELSE {otherwise} END", (
            "boolean" if branch_type == "boolean" else "string" if branch_type == "string" else "number"
        )
    raise EngineError(f"Unsupported expression node: {kind}")


def _duckdb_formula_scalar(value: Any) -> int | float:
    literal = formula_scalar_value(value)
    if isinstance(value, str) and not -(2**127) <= literal < 2**128:
        raise EngineError("DuckDB Formula integer text exceeds native 128-bit literal capacity.")
    return literal


def _guard_duckdb_integer_formula(
    left: str,
    right: str,
    operator: str,
    types: "Sequence[Any]",  # noqa: UP037 - Avoid caller globals in emitted annotations.
    expression: str,
) -> str:
    left_type, right_type, result_type = map(str, types)
    integer_types = {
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
    }
    bignum = operator in {"multiply", "modulo"} and "BIGNUM" in {left_type, right_type}
    if bignum:
        integer_types.add("BIGNUM")
    if left_type not in integer_types or right_type not in integer_types or result_type != "DOUBLE":
        return expression

    def native(function: str, *arguments: str) -> str:
        # All names below are fixed guard primitives, independent of caller macros.
        return f'system.main."{function}"(' + ", ".join(arguments) + ")"

    symbol = {"add": "+", "subtract": "-", "multiply": "*", "modulo": "%"}[operator]
    # Preserve the actual Formula operator lookup. Only the guard's own
    # arithmetic uses explicit builtins, so a wrong actual result is refused.
    query = (
        f"WITH operands AS (SELECT l, r, (l {symbol} r) AS actual FROM (SELECT {left} AS l, {right} AS r) AS selected)"
    )
    relation = "operands"
    bounded = []
    magnitude_inputs = {"l": "l", "r": "r"}
    checked_inputs = {"l": "l", "r": "r"}
    if bignum:
        checks = []
        for value, raw_type in (("l", left_type), ("r", right_type)):
            if raw_type == "BIGNUM":
                # Compare BIGNUM with BIGNUM before formatting; admitted text is at most 40 bytes.
                in_range = (
                    f"{value} >= '-170141183460469231731687303715884105728'::BIGNUM AND "
                    f"{value} <= '170141183460469231731687303715884105727'::BIGNUM"
                )
                checks.append(
                    f"CASE WHEN {in_range} THEN TRY_CAST(CAST({value} AS VARCHAR) AS HUGEINT) END AS {value}_checked"
                )
                checked_inputs[value] = f"{value}_checked"
                bounded.append(f"{value}_checked IS NOT NULL")
                magnitude_inputs[value] = f"coalesce({value}_checked, 0::HUGEINT)"
        query += ", checked_inputs AS (SELECT *, " + ", ".join(checks) + " FROM operands)"
        relation = "checked_inputs"
    if operator in {"add", "subtract"}:
        exact = native(symbol, "CAST(l AS BIGNUM)", "CAST(r AS BIGNUM)")
        valid = f"CAST({exact} AS VARCHAR) = CAST(CAST(actual AS BIGNUM) AS VARCHAR)"
    else:

        def magnitude(value: str, raw_type: str) -> str:
            value = magnitude_inputs[value]
            if raw_type.startswith("U"):
                return f"CAST({value} AS UHUGEINT)"
            # -(MIN + 1) fits the signed type; the unsigned +1 restores abs(MIN).
            positive = native("-", native("+", value, "1"))
            unsigned = native("+", f"CAST({positive} AS UHUGEINT)", "1::UHUGEINT")
            return f"CASE WHEN {value}<0 THEN {unsigned} ELSE CAST({value} AS UHUGEINT) END"

        query += (
            f", magnitudes AS (SELECT *, {magnitude('l', left_type)} AS lm, "
            f"{magnitude('r', right_type)} AS rm FROM {relation})"
        )
        relation = "magnitudes"
        if operator == "modulo":
            remainder = native("%", "lm", native("nullif", "rm", "0::UHUGEINT"))
            negative = native("-", f"CAST({remainder} AS BIGNUM)")
            sign = magnitude_inputs["l"]
            exact = f"CASE WHEN {sign}<0 THEN {negative} ELSE CAST({remainder} AS BIGNUM) END"
            valid = f"CAST(({exact}) AS VARCHAR) = CAST(CAST(actual AS BIGNUM) AS VARCHAR)"
        else:

            def trailing_zeros(value: str) -> str:
                # For a positive 128-bit integer, popcount((v xor (v-1)) >> 1)
                # counts its trailing zero bits. The shifted mask fits HUGEINT.
                mask = native(">>", native("xor", value, native("-", value, "1::UHUGEINT")), "1::UHUGEINT")
                count = native("bit_count", f"CAST({mask} AS HUGEINT)")
                return f"CAST({count} AS UHUGEINT)"

            left_odd = native(">>", "lm", trailing_zeros("lm"))
            right_odd = native(">>", "rm", trailing_zeros("rm"))
            query += (
                f", odd_factors AS (SELECT *, CASE WHEN lm=0 THEN 0::UHUGEINT ELSE {left_odd} END AS lo, "
                f"CASE WHEN rm=0 THEN 0::UHUGEINT ELSE {right_odd} END AS ro FROM magnitudes)"
            )
            relation = "odd_factors"
            # Fixed 128-bit inputs have a finite DOUBLE product. It is exact
            # precisely when zero or its odd product fits 53 significant bits.
            bound = native("//", "9007199254740991::UHUGEINT", "ro")
            capacity = f"CASE WHEN lm=0 OR rm=0 THEN true ELSE lo <= {bound} END"
            # Once representable, builtin DOUBLE multiplication is an exact
            # oracle even beyond 128 bits; do not trust a caller's * macro.
            product = native("*", "CAST(l AS DOUBLE)", "CAST(r AS DOUBLE)")
            valid = f"({capacity}) AND actual = {product}"
    if operator != "multiply":
        # BIGNUM conversion alone discards fractions. Verify the represented
        # DOUBLE is integral before comparing its exact integer value.
        valid = f"(actual = CAST(CAST(actual AS BIGNUM) AS DOUBLE)) AND ({valid})"
    bypass = "l IS NULL OR r IS NULL" + (f" OR {checked_inputs['r']}=0" if operator == "modulo" else "")
    refusal = native("error", "'Open Wrangler integer Formula result is not exact.'")
    if bignum:
        # Nullable checked inputs preserve identities without formatting excluded values.
        identity = (
            f"{checked_inputs['l']}=0 OR {checked_inputs['r']}=0"
            if operator == "multiply"
            else f"{checked_inputs['r']} IN (-1, 1)"
        )
        in_range = " AND ".join(bounded)
        valid = f"CASE WHEN {in_range} THEN ({valid}) ELSE ({identity}) AND actual=0 END"
        unavailable = native(
            "error", "'Open Wrangler BIGNUM Formula exactness is unavailable outside the signed 128-bit operand range.'"
        )
        refusal = f"CASE WHEN {in_range} THEN {refusal} ELSE {unavailable} END"
    return (
        "(" + query + f" SELECT CASE WHEN {bypass} THEN actual WHEN ({valid}) THEN actual "
        "ELSE " + refusal + " END FROM " + relation + ")"
    )


def _formula_expression(left: str, right: str, operator: str) -> str:
    if operator == "power":
        return f"power({left}, {right})"
    symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%"}.get(operator)
    if symbol is None:
        raise EngineError(f"Unsupported formula operator: {operator}")
    return f"({left} {symbol} {right})"


def _bound_duckdb_group_params(params: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "keys": [bound_column_name(reference, "groupBy") for reference in params["keys"]],
        "aggregations": [
            {
                **aggregation,
                "column": bound_column_name(aggregation["column"], "groupBy"),
            }
            for aggregation in params["aggregations"]
        ],
    }


def _aggregation_expression(frame: Any, aggregation: Mapping[str, Any], order: str) -> str:
    column = _quote_ident(aggregation["column"])
    types = dict(zip((str(item) for item in frame.columns), (str(item) for item in frame.types), strict=True))
    raw_type = types[aggregation["column"]]
    value = (
        f"CASE WHEN {_valid_predicate(column, raw_type)} THEN {column} ELSE NULL END"
        if _is_float_type(raw_type)
        else column
    )
    operation = aggregation["operation"]
    if operation == "sum":
        if _is_integer_type(raw_type):
            # BIGNUM keeps accumulation exact even when intermediate partial
            # sums exceed HUGEINT or the portable result envelope.  The final
            # value is checked and narrowed below, so cancellation remains
            # deterministic and independent of input order.
            total = f"coalesce(sum(CAST({value} AS BIGNUM)), 0::BIGNUM)"
            return _checked_duckdb_integer_result(total)
        return f"coalesce(sum({value}), 0)"
    if operation == "mean":
        return f"avg({value})"
    if operation in {"min", "max"}:
        return f"{operation}({value})"
    if operation == "median":
        expression = f"median({value})"
        return f"CAST({expression} AS DOUBLE)" if "decimal" in raw_type.lower() else expression
    if operation == "count":
        return f"count({value})"
    if operation == "nUnique":
        return f"count(DISTINCT {value})"
    if operation in {"first", "last"}:
        direction = "ASC" if operation == "first" else "DESC"
        return f"first({value} ORDER BY {order} {direction}) FILTER (WHERE {value} IS NOT NULL)"
    raise EngineError(f"Unsupported DuckDB aggregation: {operation}")


def _by_example_expression(program: Mapping[str, Any]) -> str:
    kind = program["kind"]
    if kind == "column":
        return _quote_ident(bound_column_name(program["column"], "byExample"))
    if kind == "literal":
        return _sql_literal(program.get("value"))
    if kind == "slice":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        start = int(program["start"])
        stop = program.get("stop")
        return f"substr({value}, {start + 1})" if stop is None else f"substr({value}, {start + 1}, {int(stop) - start})"
    if kind == "split":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        return f"string_split({value}, {_sql_literal(program['delimiter'])})[{int(program['index']) + 1}]"
    if kind == "concat":
        return " || ".join(f"CAST({_by_example_expression(part)} AS VARCHAR)" for part in program["parts"])
    if kind == "regexExtract":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        pattern = _sql_literal(program["pattern"])
        group = int(program["group"])
        return (
            f"CASE WHEN regexp_matches({value}, {pattern}) "
            f"THEN regexp_extract({value}, {pattern}, {group}) ELSE NULL END"
        )
    if kind == "regexReplace":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        replacement = str(program["replacement"]).replace("\\", "\\\\")
        return f"regexp_replace({value}, {_sql_literal(program['pattern'])}, {_sql_literal(replacement)}, 'g')"
    if kind == "case":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        if program["style"] == "lower":
            return f"translate({value}, {_sql_literal(_ASCII_UPPER)}, {_sql_literal(_ASCII_LOWER)})"
        if program["style"] == "upper":
            return f"translate({value}, {_sql_literal(_ASCII_LOWER)}, {_sql_literal(_ASCII_UPPER)})"
        return (
            f"translate(substr({value}, 1, 1), {_sql_literal(_ASCII_LOWER)}, {_sql_literal(_ASCII_UPPER)}) || "
            f"translate(substr({value}, 2), {_sql_literal(_ASCII_UPPER)}, {_sql_literal(_ASCII_LOWER)})"
        )
    if kind == "datetimeFormat":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        return (
            f"strftime(try_strptime({value}, {_sql_literal(program['inputFormat'])}), "
            f"{_sql_literal(program['outputFormat'])})"
        )
    if kind == "arithmetic":
        left = _by_example_expression(program["left"])
        right = _by_example_expression(program["right"])
        widens_integer = program.get("_owResultType") == "integer"
        if widens_integer:
            return _checked_duckdb_integer_formula(left, right, str(program["operator"]))
        return _formula_expression(
            left,
            right,
            program["operator"],
        )
    raise EngineError(f"Unsupported DuckDB by-example expression: {kind}")


def _checked_duckdb_integer_result(expression: str) -> str:
    minimum = f"'{_PORTABLE_INTEGER_MIN}'::BIGNUM"
    maximum = f"'{_PORTABLE_INTEGER_MAX}'::BIGNUM"
    # DuckDB 1.5 cannot cast BIGNUM directly to HUGEINT, even for small
    # values.  Its lossless VARCHAR bridge does support the full HUGEINT
    # domain, and the explicit range check runs before that narrowing cast.
    return (
        f"CAST(CASE WHEN ({expression}) IS NULL THEN NULL "
        f"WHEN ({expression}) BETWEEN {minimum} AND {maximum} "
        f"THEN CAST(({expression}) AS VARCHAR) "
        "ELSE error('Open Wrangler integer result exceeds the portable 38-digit envelope.') END AS HUGEINT)"
    )


def _checked_duckdb_integer_formula(left: str, right: str, operator: str) -> str:
    if operator not in {"add", "subtract", "multiply"}:
        raise EngineError(f"Unsupported checked DuckDB integer operator: {operator}")
    left_bignum = f"CAST({left} AS BIGNUM)"
    right_bignum = f"CAST({right} AS BIGNUM)"
    if operator == "multiply":
        # DuckDB 1.5's BIGNUM multiplication currently rounds large products
        # through scientific notation.  BIGNUM still preserves each operand
        # losslessly, though, and unlike HUGEINT it can hold the full UHUGEINT
        # domain for the exact string conversion below.
        # Normalize only in-envelope operands to DECIMAL(38, 0), then perform
        # the guarded multiplication there.  This also preserves the valid
        # UHUGEINT.max * 0 and UHUGEINT.max * NULL cases without narrowing the
        # wide operand before the zero/null guard can run.
        maximum_integer = f"{_PORTABLE_INTEGER_MAX}::HUGEINT"
        zero = "CAST(0 AS DECIMAL(38, 0))"
        # DuckDB 1.4/1.5 mis-binds some BIGNUM comparisons against column
        # expressions, while abs(BIGNUM) narrows to DOUBLE.  A lossless VARCHAR
        # bridge followed by TRY_CAST is an exact in-envelope test for integer
        # operands and safely rejects the rest of the UHUGEINT/BIGNUM domain.
        left_decimal = f"TRY_CAST(CAST({left_bignum} AS VARCHAR) AS DECIMAL(38, 0))"
        right_decimal = f"TRY_CAST(CAST({right_bignum} AS VARCHAR) AS DECIMAL(38, 0))"
        left_in_range = f"({left_decimal} IS NOT NULL)"
        right_in_range = f"({right_decimal} IS NOT NULL)"
        normalized_left = (
            f"CASE WHEN {left_bignum} IS NULL THEN NULL::DECIMAL(38, 0) ELSE coalesce({left_decimal}, {zero}) END"
        )
        normalized_right = (
            f"CASE WHEN {right_bignum} IS NULL THEN NULL::DECIMAL(38, 0) ELSE coalesce({right_decimal}, {zero}) END"
        )
        left_magnitude = f"abs(CAST({normalized_left} AS HUGEINT))"
        right_magnitude = f"abs(CAST({normalized_right} AS HUGEINT))"
        divisor = f"CASE WHEN {right_magnitude} <> 0 THEN {right_magnitude} ELSE 1::HUGEINT END"
        safe = (
            f"({left_bignum} IS NULL OR {right_bignum} IS NULL OR {left_bignum} = 0 OR {right_bignum} = 0 OR "
            f"({left_in_range} AND {right_in_range} AND "
            f"{left_magnitude} <= {maximum_integer} // ({divisor})))"
        )
        checked_left = f"CASE WHEN {safe} THEN {normalized_left} ELSE {zero} END"
        checked_right = f"CASE WHEN {safe} THEN {normalized_right} ELSE {zero} END"
        result = _formula_expression(checked_left, checked_right, operator)
        return (
            f"CAST(CASE WHEN {safe} THEN {result} "
            "ELSE error('Open Wrangler integer result exceeds the portable 38-digit envelope.') END AS HUGEINT)"
        )
    return _checked_duckdb_integer_result(_formula_expression(left_bignum, right_bignum, operator))


def _regex_extract_expression(column: str, pattern: str, group: int) -> str:
    contract = portable_regex_contract(pattern, group)
    source = f"CAST({_quote_ident(column)} AS VARCHAR)"
    extracted = f"regexp_extract({source}, {_sql_literal(pattern)}, {group})"
    if contract.participation_pattern != pattern:
        extracted = (
            f"CASE WHEN regexp_full_match(regexp_extract({source}, {_sql_literal(pattern)}, 0), "
            f"{_sql_literal(contract.participation_pattern)}) THEN {extracted} ELSE NULL END"
        )
    return (
        f"CASE WHEN {source} IS NULL THEN NULL "
        f"WHEN regexp_matches({source}, {_sql_literal(pattern)}) THEN {extracted} ELSE NULL END"
    )


def _duckdb_round_exact_expression(value: str, raw_type: str, decimals: int) -> str | None:
    integer_types = [
        (prefix + name, bits, unsigned)
        for unsigned, prefix in ((False, ""), (True, "U"))
        for name, bits in (("TINYINT", 8), ("SMALLINT", 16), ("INTEGER", 32), ("BIGINT", 64), ("HUGEINT", 128))
    ]
    raw_type = raw_type.upper()
    integer = next((item for item in integer_types if item[0] == raw_type), None)
    if integer is not None:
        if decimals >= 0:
            return value
        if decimals <= -40:
            return f"{value} * 0::{raw_type}"
        _, bits, unsigned = integer
        minimum = 0 if unsigned else -(2 ** (bits - 1))
        maximum = 2**bits - 1 if unsigned else 2 ** (bits - 1) - 1
        low, high = round(minimum, decimals), round(maximum, decimals)
        target = raw_type
        for name, width, candidate_unsigned in integer_types:
            if candidate_unsigned != unsigned or width < bits:
                continue
            minimum = 0 if unsigned else -(2 ** (width - 1))
            maximum = 2**width - 1 if unsigned else 2 ** (width - 1) - 1
            if low >= minimum and high <= maximum:
                target = name
                break
        precision, scale = 39, 0
    else:
        match = re.fullmatch(r"DECIMAL\((\d+),\s*(\d+)\)", raw_type)
        if match is None:
            return None
        precision, scale = map(int, match.groups())
        if decimals >= scale:
            return value
        target = f"DECIMAL(38,{max(decimals, 0)})"
    if decimals < -(precision - scale):
        return f"CASE WHEN {value} IS NULL THEN NULL::{target} ELSE 0::{target} END"
    # Decimal digits preserve exact coefficients and half-even ties. DuckDB's
    # native integer rounding can wrap, and native Decimal round is half-away.
    places = scale - decimals
    digits = f"replace(ltrim(CAST({value} AS VARCHAR), '-'), '.', '')"
    quotient = f"CAST(coalesce(nullif(left({digits}, greatest(length({digits}) - {places}, 0)), ''), '0') AS BIGNUM)"
    remainder = f"lpad(right({digits}, {places}), {places}, '0')"
    half = "5" + "0" * (places - 1)
    parity = f"CAST(right(CAST({quotient} AS VARCHAR), 1) AS INTEGER) % 2"
    up = f"({remainder} > '{half}' OR ({remainder} = '{half}' AND {parity} = 1))"
    coefficient = f"(CAST(({quotient} + CAST({up} AS INTEGER)) AS VARCHAR) || repeat('0', {max(-decimals, 0)}))"
    if decimals > 0:
        padded = f"lpad({coefficient}, CAST(greatest(length({coefficient}), {decimals + 1}) AS INTEGER), '0')"
        coefficient = f"(left({padded}, length({padded}) - {decimals}) || '.' || right({padded}, {decimals}))"
    result = f"CAST((CASE WHEN {value} < 0 THEN '-' ELSE '' END) || {coefficient} AS {target})"
    if target == "UHUGEINT":
        # Windows DuckDB can wrap an overflowing VARCHAR-to-UHUGEINT cast.
        return (
            f"CASE WHEN {value} IS NULL THEN NULL::{target} "
            f"WHEN CAST({coefficient} AS BIGNUM) > CAST('{2**128 - 1}' AS BIGNUM) "
            f"THEN error('Round result exceeds DuckDB UHUGEINT capacity.') ELSE {result} END"
        )
    return result


def _duckdb_round_expression(value: str, decimals: int) -> str:
    if decimals >= 324:
        return value
    if decimals <= -309:
        return f"CASE WHEN isfinite({value}) THEN {value} * 0.0 ELSE {value} END"
    if decimals >= 309:
        limit = 2**54 * float(f"1e{-decimals}")
        return (
            f"CASE WHEN isfinite({value}) AND abs({value}) < {limit!r} "
            f"THEN round_even({value} * 1e308, {decimals - 308}) / 1e308 ELSE {value} END"
        )
    if decimals >= 0:
        return f"round_even({value}, {decimals})"
    places = -decimals
    unit = float(10**places)
    upper = unit * 2**54
    upper_sql = repr(upper) if isfinite(upper) else "'inf'::DOUBLE"
    if places <= 22:
        # These decimal units are exactly representable. Native remainder keeps
        # finite inputs and half-even ties away from round_even's scaling macro.
        remainder = f"(abs({value}) % {unit!r})"
        down = (
            f"({remainder} < {unit / 2!r} OR ({remainder} = {unit / 2!r} AND abs({value}) % {unit * 2!r} < {unit!r}))"
        )
        rounded = f"(abs({value}) + CASE WHEN {down} THEN -{remainder} ELSE {unit!r} - {remainder} END)"
    else:
        # Every eligible coarse input is an integral Float64. BIGNUM captures
        # its exact integer before decimal digit rounding; a binary unit would
        # move the midpoint. Only the final rounded result converts to DOUBLE.
        digits = f"CAST(CAST(abs({value}) AS BIGNUM) AS VARCHAR)"
        quotient = (
            f"CAST(coalesce(nullif(left({digits}, greatest(length({digits}) - {places}, 0)), ''), '0') AS BIGINT)"
        )
        remainder = f"lpad(right({digits}, {places}), {places}, '0')"
        half = "5" + "0" * (places - 1)
        up = f"({remainder} > '{half}' OR ({remainder} = '{half}' AND {quotient} % 2 = 1))"
        rounded = f"CAST(CAST(({quotient} + CAST({up} AS INTEGER)) AS VARCHAR) || repeat('0', {places}) AS DOUBLE)"
    return (
        f"CASE WHEN NOT isfinite({value}) OR abs({value}) >= {upper_sql} THEN {value} "
        f"WHEN abs({value}) < {unit / 4!r} THEN {value} * 0.0 "
        f"ELSE {rounded} * CASE WHEN {value} < 0 THEN -1.0 ELSE 1.0 END END"
    )
