"""Compile bound DuckDB cleaning plans into readable Python scripts."""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping, Sequence
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any

from ..custom_code_scope import (
    custom_code_definition_lines,
    custom_code_step_lines,
)
from ..expression_ir import expression_node_type
from ..operations import formula_terms
from ..pivot_wider import pivot_wider_key_value
from ..portable_regex import (
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
    portable_regex_contract,
)
from ._duckdb_datetime_helpers import (
    _duckdb_convert_timezone_expression,
    _duckdb_date_add_expression,
    _duckdb_date_diff_expression,
    _duckdb_datetime_part_expression,
    _duckdb_datetime_shape,
    _duckdb_truncate_datetime_expression,
)
from ._generated_script import (
    GeneratedScript,
    add_custom_code_prelude,
    add_imports_for_fill_expression,
)
from .base import (
    DEFAULT_STRIP_CHARACTERS,
    INTERNAL_ROW_ID_PREFIX,
    EngineError,
    _open_wrangler_replace_pattern,
    bound_column_name,
    coerce_typed_view_value,
    decode_fill_replacement,
    generated_fill_replacement_expression,
    selected_bound_columns,
    validate_view_predicate_operator,
)

_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_PORTABLE_INTEGER_MAX = 10**38 - 1
_UNSET_TZ: Any = object()
_DUCKDB_EXPRESSION_TRIM_CHARACTERS = " \t\n\r\v\f"
_DUCKDB_INT_TYPES = (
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
)


def compile_duckdb_plan(
    steps: Iterable[Mapping[str, Any]],
    *,
    function_name: str = "clean_data",
    validate_by_example: Any | None = None,
    by_example_expression: Any,
    regex_extract_expression: Any,
    round_expression: Any,
    formula_scalar: Any,
    lookup_reader: Any,
) -> str:
    """Compile a bound DuckDB plan into one readable ``clean_data`` function."""

    plan = list(steps)
    if validate_by_example is not None:
        validate_by_example(plan)

    has_custom_code = any(step["kind"] == "customCode" for step in plan)
    needs_connection = any(step["kind"] in {"customCode", "sqlQuery"} for step in plan)
    script = GeneratedScript(
        function_name=function_name,
        parameters="df, *, connection" if needs_connection else "df",
    )
    custom_code_added = False

    if has_custom_code:
        _add_custom_code_capture_helpers(script)
        script.blocks.append(
            [
                "captured = False",
                "with_registered_relation(connection, df, lambda _: None)",
            ]
        )

    _structural = {"renameColumn", "dropColumns", "selectColumns"}
    needs_final_validation = False
    for index, step in enumerate(plan):
        kind = str(step["kind"])
        if kind in _structural and needs_final_validation:
            _add_validate_result_helper(script, has_custom_code=has_custom_code)
            script.blocks.append(["validate_result(df)"])
            needs_final_validation = False

        if kind == "customCode":
            if not custom_code_added:
                add_custom_code_prelude(script)
                custom_code_added = True
            definition = [
                line for line in custom_code_definition_lines(str(step["params"]["code"]), index=index) if line
            ]
            step_lines = custom_code_step_lines(prefix="", engine_name="duckdb", index=index)
            script.add_step(
                kind,
                [
                    *definition,
                    *step_lines,
                    "validate_capture(df)",
                    "df = materialize_relation(connection, df, 'SELECT * FROM ow')",
                    "captured = True",
                ],
            )
            needs_final_validation = False
            continue

        helpers_before = set(script.helpers)
        step_lines = _compile_duckdb_step(
            script,
            step,
            index,
            has_custom_code=has_custom_code,
            by_example_expression=by_example_expression,
            regex_extract_expression=regex_extract_expression,
            round_expression=round_expression,
            formula_scalar=formula_scalar,
            lookup_reader=lookup_reader,
        )
        script.add_step(kind, step_lines)
        if kind not in _structural:
            emits_deferred_error = any("error(" in line for line in step_lines) or any(
                any("error(" in line for line in script.helpers[name])
                for name in script.helpers
                if name not in helpers_before
            )
            if emits_deferred_error and not (step_lines and step_lines[-1] == "validate_result(df)"):
                needs_final_validation = True
            elif step_lines and step_lines[-1] == "validate_result(df)":
                needs_final_validation = False

    if needs_final_validation:
        _add_validate_result_helper(script, has_custom_code=has_custom_code)
        script.blocks.append(["validate_result(df)"])

    script.prune_unused_imports()
    return script.render("df")


def _quote_ident(value: Any) -> str:
    return '"' + str(value).replace('"', '""') + '"'


def _identifier_list(values: Sequence[str]) -> str:
    return ", ".join(_quote_ident(value) for value in values)


def _sql_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isnan(value):
            return "CAST('NaN' AS DOUBLE)"
        if math.isinf(value):
            return "CAST('-Infinity' AS DOUBLE)" if value < 0 else "CAST('Infinity' AS DOUBLE)"
        return repr(value)
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime):
        timestamp_type = "TIMESTAMPTZ" if value.tzinfo is not None and value.utcoffset() is not None else "TIMESTAMP"
        return f"{timestamp_type} {_sql_literal(value.isoformat(sep=' '))}"
    if isinstance(value, date):
        return f"DATE {_sql_literal(value.isoformat())}"
    if isinstance(value, timedelta):
        total_microseconds = ((value.days * 86_400) + value.seconds) * 1_000_000 + value.microseconds
        sign = "-" if total_microseconds < 0 else ""
        whole_seconds, microseconds = divmod(abs(total_microseconds), 1_000_000)
        fraction = f".{microseconds:06d}".rstrip("0") if microseconds else ""
        return f"INTERVAL {_sql_literal(f'{sign}{whole_seconds}{fraction} seconds')}"
    if isinstance(value, bytes):
        return f"system.main.from_hex({_sql_literal(value.hex())})"
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(_sql_literal(item) for item in value) + "]"
    text = str(value)
    if "\0" in text:
        return f"system.main.decode(system.main.from_hex('{text.encode('utf-8').hex()}'))"
    return "'" + text.replace("'", "''") + "'"


def _duckdb_is_aware_raw(raw_type: Any) -> bool:
    if not isinstance(raw_type, str):
        return False
    normalized = raw_type.upper().replace("_", " ")
    return "WITH TIME ZONE" in normalized or "TIMESTAMPTZ" in normalized


def _ref_family(reference: Mapping[str, Any] | None) -> tuple[str | None, Any]:
    if not isinstance(reference, Mapping):
        return None, _UNSET_TZ
    family = reference.get("type")
    if not isinstance(family, str) or family == "unknown":
        return None, _UNSET_TZ
    if "rawType" not in reference:
        return family, _UNSET_TZ
    raw_type = reference.get("rawType")
    if family == "datetime":
        return family, ("UTC" if _duckdb_is_aware_raw(raw_type) else None)
    return family, _UNSET_TZ


def _assign_lines(target: str, expression_sql: str, *, in_place: bool, long_target: bool = False) -> list[str]:
    if long_target:
        quote = '"'
        return [
            f"output_name = {target!r}",
            "if output_name.casefold() in {name.casefold() for name in df.columns}:",
            "    raise ValueError('Output column collides with an existing column.')",
            f"quoted_output = '\"' + output_name.replace({quote!r}, {quote * 2!r}) + '\"'",
            f"df = df.set_alias('ow').project({f'*, {expression_sql} AS '!r} + quoted_output)",
        ]
    quoted = _quote_ident(target)
    projection = f"* REPLACE ({expression_sql} AS {quoted})" if in_place else f"*, {expression_sql} AS {quoted}"
    return [f"df = df.set_alias('ow').project({projection!r})"]


def _compile_duckdb_step(
    script: GeneratedScript,
    step: Mapping[str, Any],
    index: int,
    *,
    has_custom_code: bool,
    by_example_expression: Any,
    regex_extract_expression: Any,
    round_expression: Any,
    formula_scalar: Any,
    lookup_reader: Any,
) -> list[str]:
    kind = str(step["kind"])
    params = step["params"]

    if kind == "sortRows":
        rules = params["rules"]
        order = ", ".join(
            f"{_quote_ident(bound_column_name(rule['column'], kind))} "
            f"{str(rule.get('direction', 'asc')).upper()} NULLS {str(rule.get('nulls', 'last')).upper()}"
            for rule in rules
        )
        return [
            "order_col = 'sort_order'",
            "while order_col.casefold() in {name.casefold() for name in df.columns}:",
            "    order_col += '_'",
            "df = (",
            "    df.project(f'*, row_number() OVER () AS \"{order_col}\"')",
            f"    .order({f'{order}, '!r} + '\"' + order_col + '\"')",
            "    .project(f'* EXCLUDE (\"{order_col}\")')",
            ")",
        ]

    if kind == "sliceRows":
        mode = str(params["mode"])
        if mode == "first":
            return [f"df = df.limit({int(params['count'])})"]
        _add_slice_rows_helper(script)
        stratify = None
        if "stratifyColumn" in params:
            _add_sql_literal_helper(script)
            stratify = bound_column_name(params["stratifyColumn"], kind)
        return [
            f"df = slice_rows(df, {mode!r}, count={params.get('count')!r}, "
            f"percentage={params.get('percentage')!r}, seed={params.get('seed')!r}, "
            f"stratify_column={stratify!r})"
        ]

    if kind == "combineColumns":
        columns = [bound_column_name(reference, kind) for reference in params["columns"]]
        expressions = [f"CAST({_quote_ident(column)} AS VARCHAR)" for column in columns]
        delimiter = _sql_literal(params["delimiter"])
        joined = f"concat_ws({delimiter}, {', '.join(expressions)})"
        if params["nullHandling"] == "skipNulls":
            expression = f"coalesce({joined}, '')"
        elif params["nullHandling"] == "propagateNull":
            missing = " OR ".join(f"{expression} IS NULL" for expression in expressions)
            expression = f"CASE WHEN {missing} THEN NULL ELSE {joined} END"
        else:
            filled = ", ".join(f"coalesce({expression}, '')" for expression in expressions)
            expression = f"concat_ws({delimiter}, {filled})"
        target = str(params["newColumn"])
        projection = f"*, {expression} AS {_quote_ident(target)}"
        return [
            f"output_name = {target!r}",
            "if output_name.casefold() in {name.casefold() for name in df.columns}:",
            "    raise ValueError('Combine columns output collides with an existing column.')",
            f"df = df.set_alias('ow').project({projection!r})",
        ]

    if kind == "joinTables":
        join_type = str(params["joinType"])
        _add_join_helpers(script, join_type, has_custom_code=has_custom_code)
        keys = [(bound_column_name(key["column"], kind), str(key["rightColumn"])) for key in params["keys"]]
        outputs = [(str(column["rightColumn"]), str(column["newColumn"])) for column in params["columns"]]
        if "file" in params:
            file_info = params["file"]
            path = str(file_info["path"])
            reader = lookup_reader(path, str(file_info["format"]))
            return [
                f"right_query = {('SELECT * FROM ' + reader)!r}",
                f"df = join_rows(df, right_query, {join_type!r}, {keys!r}, {outputs!r}, run_query)",
            ]
        _add_live_dataframe_helper(script)
        return [
            f"right = live_dataframe({str(params['variable'])!r})",
            (f"df = join_rows(df, right.sql_query(), {join_type!r}, {keys!r}, {outputs!r}, run_query)"),
        ]

    if kind == "appendFile":
        _add_append_helpers(script, has_custom_code=has_custom_code)
        if "file" in params:
            file_info = params["file"]
            path = str(file_info["path"])
            reader = lookup_reader(path, str(file_info["format"]))
            return [
                f"right_query = {('SELECT * FROM ' + reader)!r}",
                "df = append_rows(df, right_query, run_query)",
            ]
        _add_live_dataframe_helper(script)
        return [
            f"right = live_dataframe({str(params['variable'])!r})",
            "df = append_rows(df, right.sql_query(), run_query)",
        ]

    if kind == "filterRows":
        return _compile_filter_rows(params["filterModel"])

    if kind == "conditionalColumn":
        return _compile_conditional_column(params)

    if kind == "expression":
        return _compile_expression(params)

    if kind == "dropMissingRows":
        return _compile_drop_missing_rows(params)

    if kind == "fillMissingValues":
        return _compile_fill_missing(script, params, has_custom_code=has_custom_code)

    if kind == "dropDuplicates":
        columns = [bound_column_name(col, kind) for col in params["columns"]] if params.get("columns") else None
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_drop_duplicates_helper(script)
        return [f"df = drop_duplicates(df, {columns!r}, {params.get('keep', 'first')!r})"]

    if kind == "markDuplicates":
        columns = [bound_column_name(col, kind) for col in params["columns"]]
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_mark_duplicates_helper(script)
        return [f"df = mark_duplicates(df, {columns!r}, {params['newColumn']!r})"]

    if kind == "selectColumns":
        columns = [bound_column_name(col, kind) for col in params["columns"]]
        selected = _identifier_list(columns)
        return [
            f"hidden = next((c for c in df.columns if c.startswith({INTERNAL_ROW_ID_PREFIX!r})), None)",
            f"projection = ('\"' + hidden.replace('\"', '\"\"') + '\", ' if hidden else '') + {selected!r}",
            "df = df.project(projection)",
        ]

    if kind == "dropColumns":
        columns = [bound_column_name(col, kind) for col in params["columns"]]
        return [f"df = df.project({'* EXCLUDE (' + _identifier_list(columns) + ')'!r})"]

    if kind == "renameColumn":
        column = bound_column_name(params["column"], kind)
        new_name = str(params["newName"])
        if len(new_name) > 256:
            quote = '"'
            return [
                f"output_name = {new_name!r}",
                "if output_name.casefold() in {name.casefold() for name in df.columns}:",
                "    raise ValueError('Output column collides with an existing column.')",
                f"quoted_output = '\"' + output_name.replace({quote!r}, {quote * 2!r}) + '\"'",
                f"df = df.project({f'* RENAME ({_quote_ident(column)} AS '!r} + quoted_output + ')')",
            ]
        return [f"df = df.project({f'* RENAME ({_quote_ident(column)} AS {_quote_ident(new_name)})'!r})"]

    if kind == "cloneColumn":
        column = bound_column_name(params["column"], kind)
        new_name = str(params["newName"])
        return _assign_lines(new_name, _quote_ident(column), in_place=False, long_target=len(new_name) > 256)

    if kind == "extractStructFields":
        column = bound_column_name(params["column"], kind)
        _add_extract_struct_fields_helper(script)
        return [f"df = extract_struct_fields(df, {column!r}, {params['fields']!r})"]

    if kind == "castColumn":
        return _compile_cast_column(script, params)

    if kind == "formula":
        return _compile_formula(script, params, formula_scalar=formula_scalar, has_custom_code=has_custom_code)

    if kind == "textLength":
        column = bound_column_name(params["column"], kind)
        target = str(params["newColumn"])
        expr = f"length(CAST({_quote_ident(column)} AS VARCHAR))"
        return _assign_lines(target, expr, in_place=False, long_target=len(target) > 256)

    if kind == "denseRank":
        column = bound_column_name(params["column"], kind)
        return _compile_dense_rank(params, column)

    if kind == "oneHotEncode":
        columns = [bound_column_name(col, kind) for col in params["columns"]]
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_one_hot_helper(script)
        return [
            f"df = one_hot_encode(df, {columns!r}, {params.get('prefixSeparator', '_')!r}, "
            f"{params.get('dropOriginal', True)!r})"
        ]

    if kind == "multiLabelBinarize":
        column = bound_column_name(params["column"], kind)
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_multi_label_helper(script)
        return [
            f"df = multi_label_binarize(df, {column!r}, {params['delimiter']!r}, "
            f"{params.get('prefix', f'{column}_')!r}, {params.get('dropOriginal', False)!r})"
        ]

    if kind == "splitTextColumns":
        return _compile_split_text_columns(params)

    if kind == "extractRegexGroup":
        return _compile_extract_regex_group(params, regex_extract_expression=regex_extract_expression)

    if kind in {"findReplace", "stripText", "splitText", "capitalizeText", "lowerText", "upperText"}:
        return _compile_text_step(kind, params)

    if kind == "minMaxScale":
        return _compile_min_max_scale(script, params)

    if kind in {"floorNumber", "ceilNumber"}:
        return _compile_floor_or_ceil(kind, params)

    if kind == "roundNumber":
        return _compile_round_number(script, params, round_expression=round_expression, has_custom_code=has_custom_code)

    if kind == "formatDatetime":
        return _compile_format_datetime(params)

    if kind in {
        "extractDatetimePart",
        "truncateDatetime",
        "dateDiff",
        "dateAdd",
        "convertTimezone",
    }:
        return _compile_datetime_operation(kind, params)

    if kind == "binColumn":
        return _compile_bin_column(script, params, has_custom_code=has_custom_code)

    if kind == "windowFunction":
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        function = str(params["function"])
        new_column = str(params["newColumn"])
        partition_refs = list(params["partitionBy"])
        order_rules = list(params["orderBy"])
        value_ref = params.get("column")
        partition_by = [bound_column_name(reference, kind) for reference in partition_refs]
        order_by = [
            (
                bound_column_name(rule["column"], kind),
                str(rule["direction"]),
                str(rule["nulls"]),
            )
            for rule in order_rules
        ]
        all_refs = [*partition_refs, *(rule["column"] for rule in order_rules), *([value_ref] if value_ref else [])]
        all_known = all(_ref_family(ref)[0] is not None for ref in all_refs)
        ref_types: dict[str, str] = {}
        for ref in all_refs:
            cname = bound_column_name(ref, kind)
            ref_types[cname] = "DOUBLE" if _ref_family(ref)[0] == "float" else "INTEGER"
        if all_known and "window_position" not in {c.casefold() for c in (*ref_types, new_column)}:
            from ._duckdb_window_helpers import window_function_query

            query = window_function_query(
                list(ref_types.keys()),
                list(ref_types.values()),
                function,
                new_column,
                partition_by,
                order_by,
                column=bound_column_name(value_ref, kind) if value_ref is not None else None,
                offset=int(params["offset"]) if function in {"lag", "lead"} and "offset" in params else 1,
                window=(
                    int(params["window"])
                    if function in {"rolling_mean", "rolling_sum"} and "window" in params
                    else None
                ),
            )
            return [f"df = run_query(df, {query!r})"]
        _add_window_function_helper(script)
        arguments = [
            "list(df.columns)",
            "[str(item) for item in df.types]",
            repr(function),
            repr(new_column),
            repr(partition_by),
            repr(order_by),
        ]
        if value_ref is not None:
            arguments.append(f"column={bound_column_name(value_ref, kind)!r}")
        if function in {"lag", "lead"} and "offset" in params:
            arguments.append(f"offset={int(params['offset'])!r}")
        if function in {"rolling_mean", "rolling_sum"} and "window" in params:
            arguments.append(f"window={int(params['window'])!r}")
        return [
            f"query = window_function_query({', '.join(arguments)})",
            "df = run_query(df, query)",
        ]

    if kind == "pivotLonger":
        columns = [bound_column_name(col, kind) for col in params["columns"]]
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_pivot_longer_helper(script)
        return [f"df = pivot_longer(df, {columns!r}, {params['labelColumn']!r}, {params['valueColumn']!r})"]

    if kind == "pivotWider":
        names_from = bound_column_name(params["namesFrom"], kind)
        values_from = bound_column_name(params["valuesFrom"], kind)
        pairs = [
            (pivot_wider_key_value(item["key"], "pivotWider.outputs.key"), str(item["name"]))
            for item in params["outputs"]
        ]
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_pivot_wider_helper(script)
        return [f"df = pivot_wider(df, {names_from!r}, {values_from!r}, {pairs!r})"]

    if kind == "lookupColumns":
        keys = [(bound_column_name(item["column"], kind), str(item["lookupColumn"])) for item in params["keys"]]
        outputs = [(str(item["lookupColumn"]), str(item["newColumn"])) for item in params["columns"]]
        path = str(params["file"]["path"])
        reader = lookup_reader(path, str(params["file"]["format"]))
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_lookup_columns_helper(script)
        return [f"df = lookup_columns(df, {path!r}, {reader!r}, {keys!r}, {outputs!r})"]

    if kind == "replaceMatches":
        return _compile_replace_matches(script, params, has_custom_code=has_custom_code)

    if kind == "groupBy":
        return _compile_group_by(script, params, has_custom_code=has_custom_code)

    if kind == "sqlQuery":
        _add_sql_query_helper(script)
        return [f"df = run_sql_query(connection, df, {str(params['query'])!r})"]

    if kind == "byExample":
        target = str(params["newColumn"])
        expr = by_example_expression(params["program"])
        lines = _assign_lines(target, expr, in_place=False, long_target=len(target) > 256)
        if _program_needs_validation(params["program"]):
            _add_validate_result_helper(script, has_custom_code=has_custom_code)
            lines.append("validate_result(df)")
        return lines

    del index
    raise EngineError(f"DuckDB cannot compile transformation: {kind}")


def _program_needs_validation(value: Any) -> bool:
    if not isinstance(value, Mapping):
        return False
    if value.get("kind") == "arithmetic" and value.get("_owResultType") == "integer":
        return True
    return any(_program_needs_validation(child) for child in value.values())


# ---------------------------------------------------------------------------
# Filter Rows, Conditional Column, Drop Missing Rows
# ---------------------------------------------------------------------------


def _compile_predicate_sql(identifier: str, predicate: Mapping[str, Any], column_type: str | None) -> str:
    operator = validate_view_predicate_operator(column_type, predicate.get("operator"))
    if operator == "isNull":
        return f"{identifier} IS NULL"
    if operator == "isNotNull":
        return f"{identifier} IS NOT NULL"
    if operator == "isNaN":
        return f"coalesce(system.main.isnan({identifier}), FALSE)" if column_type == "float" else "FALSE"
    if operator == "isNotNaN":
        return f"coalesce(NOT system.main.isnan({identifier}), TRUE)" if column_type == "float" else "TRUE"

    raw_value = predicate.get("value")
    if operator == "contains":
        folded = str(raw_value).translate(_ASCII_TO_LOWER)
        result = (
            f"system.main.contains(system.main.translate(CAST({identifier} AS VARCHAR), "
            f"{_ASCII_UPPER!r}, {_ASCII_LOWER!r}), {_sql_literal(folded)})"
        )
    elif operator == "startsWith":
        result = f"system.main.starts_with(CAST({identifier} AS VARCHAR), {_sql_literal(str(raw_value))})"
    elif operator == "endsWith":
        result = f"system.main.ends_with(CAST({identifier} AS VARCHAR), {_sql_literal(str(raw_value))})"
    else:
        parsed = coerce_typed_view_value(raw_value, column_type)
        if operator == "equals":
            result = f"{identifier} = {_sql_literal(parsed)}"
        elif operator == "notEquals":
            result = f"{identifier} <> {_sql_literal(parsed)}"
        elif operator in {"gt", "gte", "lt", "lte"}:
            symbol = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[operator]
            result = f"{identifier} {symbol} {_sql_literal(parsed)}"
        else:
            parsed_second = coerce_typed_view_value(predicate.get("secondValue"), column_type)
            result = f"({identifier} >= {_sql_literal(parsed)} AND {identifier} <= {_sql_literal(parsed_second)})"

    valid = f"{identifier} IS NOT NULL"
    if column_type == "float":
        valid += f" AND coalesce(NOT system.main.isnan({identifier}), FALSE)"
    return f"(({result}) AND {valid})"


def _compile_filter_rows(model: Mapping[str, Any]) -> list[str]:
    column_conditions: list[str] = []
    for column_filter in model.get("filters", []):
        column = bound_column_name(column_filter["column"], "filterRows")
        identifier = _quote_ident(column)
        column_type = column_filter.get("type")
        conditions: list[str] = []
        value_filter = column_filter.get("valueFilter")
        if value_filter and (
            value_filter.get("selectedValues") or value_filter.get("includeNulls") or value_filter.get("includeNaN")
        ):
            alternatives: list[str] = []
            if value_filter.get("selectedValues"):
                try:
                    selected = [coerce_typed_view_value(value, column_type) for value in value_filter["selectedValues"]]
                except EngineError as error:
                    return [f"raise ValueError({str(error)!r})"]
                alternatives.append(f"{identifier} IN ({', '.join(_sql_literal(v) for v in selected)})")
            if value_filter.get("includeNulls"):
                alternatives.append(f"{identifier} IS NULL")
            if value_filter.get("includeNaN") and column_type == "float":
                alternatives.append(f"coalesce(system.main.isnan({identifier}), FALSE)")
            if not alternatives:
                alternatives.append("FALSE")
            conditions.append("(" + " OR ".join(alternatives) + ")" if len(alternatives) > 1 else alternatives[0])
        for predicate in column_filter.get("predicates", []):
            validate_view_predicate_operator(column_type, predicate.get("operator"))
            try:
                conditions.append(_compile_predicate_sql(identifier, predicate, column_type))
            except EngineError as error:
                return [f"raise ValueError({str(error)!r})"]
        if conditions:
            joiner = " OR " if column_filter.get("logic") == "or" else " AND "
            column_conditions.append("(" + joiner.join(conditions) + ")" if len(conditions) > 1 else conditions[0])

    lines: list[str] = []
    rules = model.get("sort", [])
    if rules:
        sort_columns = [bound_column_name(rule["column"], "filterRows") for rule in rules]
        lines.append(
            "sort_types = {name: str(dtype).upper() for name, dtype in zip(df.columns, df.types, strict=True)}"
        )
        for col in sort_columns:
            lines.extend(
                [
                    f"if {col!r} not in sort_types:",
                    "    raise ValueError('Filter Rows sort references a missing input column.')",
                    f"sort_type = sort_types[{col!r}]",
                    (
                        "if sort_type.endswith(']') or sort_type.startswith(('LIST', 'ARRAY', 'STRUCT', 'MAP', "
                        "'UNION')) or sort_type in ('BLOB', 'BIT', 'SQLNULL', 'NULL'):"
                    ),
                    "    raise ValueError('Filter Rows sorting is unavailable for this input type.')",
                ]
            )
    if column_conditions:
        joiner = " OR " if model.get("logic") == "or" else " AND "
        where_sql = joiner.join(column_conditions)
        lines.append(f"df = df.filter({where_sql!r})")
    if rules:
        order = ", ".join(
            f"{_quote_ident(bound_column_name(rule['column'], 'filterRows'))} "
            f"{str(rule.get('direction', 'asc')).upper()} NULLS {str(rule.get('nulls', 'last')).upper()}"
            for rule in rules
        )
        lines.extend(
            [
                "order_col = 'sort_order'",
                "while order_col.casefold() in {name.casefold() for name in df.columns}:",
                "    order_col += '_'",
                "df = (",
                "    df.project(f'*, row_number() OVER () AS \"{order_col}\"')",
                f"    .order({f'{order}, '!r} + '\"' + order_col + '\"')",
                "    .project(f'* EXCLUDE (\"{order_col}\")')",
                ")",
            ]
        )
    return lines or ["df = df"]


def _compile_conditional_column(params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "conditionalColumn")
    column_type = str(params["columnType"])
    identifier = _quote_ident(column)
    mask = _compile_predicate_sql(identifier, params["predicate"], column_type)
    dtype = "VARCHAR" if params["resultType"] == "string" else "BOOLEAN"
    true_sql = f"CAST({_sql_literal(params['trueValue'])} AS {dtype})"
    false_sql = f"CAST({_sql_literal(params['falseValue'])} AS {dtype})"
    missing_sql = f"CAST({_sql_literal(params['missingValue'])} AS {dtype})"
    expr = f"CASE WHEN {mask} THEN {true_sql} ELSE {false_sql} END"
    if params["predicate"]["operator"] not in {"isNull", "isNotNull", "isNaN", "isNotNaN"}:
        valid = f"{identifier} IS NOT NULL"
        if column_type == "float":
            valid += f" AND coalesce(NOT system.main.isnan({identifier}), FALSE)"
        expr = f"CASE WHEN {valid} THEN {expr} ELSE {missing_sql} END"
    target = str(params["newColumn"])
    return _assign_lines(target, expr, in_place=False, long_target=len(target) > 256)


def _compile_drop_missing_rows(params: Mapping[str, Any]) -> list[str]:
    how = str(params.get("how", "any"))
    joiner = " AND " if how == "any" else " OR "
    refs = params.get("columns")
    if refs:
        checks: list[str] = []
        unknown_cols: list[str] = []
        for ref in refs:
            name = bound_column_name(ref, "dropMissingRows")
            family, _ = _ref_family(ref)
            ident = _quote_ident(name)
            if family == "float":
                checks.append(f"({ident} IS NOT NULL AND NOT system.main.isnan({ident}))")
            elif family is not None:
                checks.append(f"({ident} IS NOT NULL)")
            else:
                unknown_cols.append(name)
        if not unknown_cols:
            return [f"df = df.filter({joiner.join(checks)!r})"]
        cols = [bound_column_name(ref, "dropMissingRows") for ref in refs]
        return [
            "col_types = {name: str(dtype).upper() for name, dtype in zip(df.columns, df.types, strict=True)}",
            f"checks = [f'(\"{{c.replace(chr(34), chr(34) * 2)}}\" IS NOT NULL' + "
            f"(' AND NOT system.main.isnan(\"' + c.replace('\"', '\"\"') + '\")' "
            f"if col_types[c] in ('FLOAT', 'DOUBLE', 'REAL') else '') + ')' for c in {cols!r}]",
            f"df = df.filter({joiner!r}.join(checks))",
        ]
    return [
        f"visible = [c for c in df.columns if not c.startswith({INTERNAL_ROW_ID_PREFIX!r})]",
        "if visible:",
        "    col_types = {name: str(dtype).upper() for name, dtype in zip(df.columns, df.types, strict=True)}",
        "    checks = [f'(\"{c.replace(chr(34), chr(34) * 2)}\" IS NOT NULL' + "
        "(' AND NOT system.main.isnan(\"' + c.replace('\"', '\"\"') + '\")' "
        "if col_types[c] in ('FLOAT', 'DOUBLE', 'REAL') else '') + ')' for c in visible]",
        f"    df = df.filter({joiner!r}.join(checks))",
    ]


# ---------------------------------------------------------------------------
# Expression / CASE WHEN
# ---------------------------------------------------------------------------


_DUCKDB_EXPRESSION_SQL_TYPES = {
    "number": "DOUBLE",
    "float": "DOUBLE",
    "string": "VARCHAR",
    "boolean": "BOOLEAN",
}


def _duckdb_generated_expression_sql(
    node: Mapping[str, Any],
    expected: str | None = None,
) -> str:
    kind = node["kind"]
    if kind == "literal":
        value = node["value"]
        if value is None:
            dtype = expected or "number"
            return f"CAST(NULL AS {_DUCKDB_EXPRESSION_SQL_TYPES[dtype]})"
        if isinstance(value, bool):
            return f"CAST({_sql_literal(value)} AS BOOLEAN)"
        if isinstance(value, str):
            return f"CAST({_sql_literal(value)} AS VARCHAR)"
        return f"CAST({_sql_literal(float(value))} AS DOUBLE)"
    if kind in {"column", "condition"}:
        column = bound_column_name(node["column"], "expression")
        identifier = _quote_ident(column)
        if kind == "condition":
            return _compile_predicate_sql(identifier, node["predicate"], node["columnType"])
        family = str(node["columnType"])
        if family in {"integer", "float", "decimal"}:
            numeric = f"CAST({identifier} AS DOUBLE)"
            return f"CASE WHEN isfinite({numeric}) THEN {numeric} ELSE CAST(NULL AS DOUBLE) END"
        if family == "string":
            return f"CAST({identifier} AS VARCHAR)"
        return f"CAST({identifier} AS BOOLEAN)"
    if kind == "binary":
        left = _duckdb_generated_expression_sql(node["left"], "number")
        right = _duckdb_generated_expression_sql(node["right"], "number")
        operator = str(node["operator"])
        if operator == "add":
            result = f"({left} + {right})"
        elif operator == "subtract":
            result = f"({left} - {right})"
        elif operator == "multiply":
            result = f"({left} * {right})"
        elif operator == "divide":
            result = f"({left} / CASE WHEN {right} = 0 THEN NULL ELSE {right} END)"
        elif operator == "modulo":
            result = f"(CASE WHEN {right} = 0 THEN NULL ELSE {left} - {right} * floor({left} / {right}) END)"
        else:
            result = (
                f"(CASE WHEN ({left} = 0 AND {right} < 0) "
                f"OR ({left} < 0 AND {right} <> floor({right})) THEN NULL "
                f"ELSE power({left}, {right}) END)"
            )
        return f"CASE WHEN isfinite({result}) THEN {result} ELSE CAST(NULL AS DOUBLE) END"
    if kind == "call":
        function = str(node["function"])
        arguments = node["arguments"]
        if function in {"abs", "round", "clip", "log", "sqrt"}:
            value = _duckdb_generated_expression_sql(arguments[0], "number")
            if function == "abs":
                return f"abs({value})"
            if function == "round":
                digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
                return f"round_even({value}, {digits})"
            if function == "clip":
                minimum = f"CAST({_sql_literal(float(arguments[1]['value']))} AS DOUBLE)"
                maximum = f"CAST({_sql_literal(float(arguments[2]['value']))} AS DOUBLE)"
                return (
                    f"CASE WHEN {value} < {minimum} THEN {minimum} "
                    f"WHEN {value} > {maximum} THEN {maximum} ELSE {value} END"
                )
            if function == "log":
                return f"CASE WHEN {value} > 0 THEN ln({value}) ELSE CAST(NULL AS DOUBLE) END"
            return f"CASE WHEN {value} >= 0 THEN sqrt({value}) ELSE CAST(NULL AS DOUBLE) END"
        if function == "coalesce":
            node_type = expression_node_type(node)
            values = [_duckdb_generated_expression_sql(argument, expected or node_type) for argument in arguments]
            return f"coalesce({', '.join(values)})"
        if function in {"lower", "upper", "trim"}:
            value = _duckdb_generated_expression_sql(arguments[0], "string")
            if function == "lower":
                return f"lower({value})"
            if function == "upper":
                return f"upper({value})"
            return f"trim({value}, {_sql_literal(_DUCKDB_EXPRESSION_TRIM_CHARACTERS)})"
        if function == "length":
            value = _duckdb_generated_expression_sql(arguments[0], "string")
            return f"CAST(length({value}) AS DOUBLE)"
        if function == "concat":
            values = [_duckdb_generated_expression_sql(argument, "string") for argument in arguments]
            return "(" + " || ".join(values) + ")"
        raise EngineError(f"Unsupported expression function: {function}")
    if kind == "logic":
        operands = [_duckdb_generated_expression_sql(operand, "boolean") for operand in node["operands"]]
        if node["operator"] == "not":
            return f"(NOT coalesce({operands[0]}, FALSE))"
        joiner = " AND " if node["operator"] == "and" else " OR "
        return "(" + joiner.join(f"coalesce({operand}, FALSE)" for operand in operands) + ")"
    if kind == "case":
        branch_type = expected or "number"
        branches = []
        for branch in node["branches"]:
            condition = _duckdb_generated_expression_sql(branch["when"], "boolean")
            value = _duckdb_generated_expression_sql(branch["then"], branch_type)
            branches.append(f"WHEN coalesce({condition}, FALSE) THEN {value}")
        otherwise = _duckdb_generated_expression_sql(node["otherwise"], branch_type)
        return f"CASE {' '.join(branches)} ELSE {otherwise} END"
    raise EngineError(f"Unsupported expression node: {kind}")


def _compile_expression(params: Mapping[str, Any]) -> list[str]:
    target = str(params["newColumn"])
    result_type = str(params["resultType"])
    expected = "number" if result_type == "float" else result_type
    expression = _duckdb_generated_expression_sql(params["expression"], expected)
    target_type = _DUCKDB_EXPRESSION_SQL_TYPES[result_type]
    return _assign_lines(
        target,
        f"CAST(({expression}) AS {target_type})",
        in_place=False,
        long_target=len(target) > 256,
    )


# ---------------------------------------------------------------------------
# Text, Split, Regex, Cast, Format, Floor/Ceil, Round, MinMax, DenseRank
# ---------------------------------------------------------------------------


def _add_duckdb_binning_helpers(script: GeneratedScript) -> None:
    if "bin_column_expression" in script.helpers:
        return
    import inspect
    import textwrap

    from . import _binning_helpers, _duckdb_binning_helpers

    for module, name in (
        (_binning_helpers, "bin_number"),
        (_binning_helpers, "bin_cut_values"),
        (_duckdb_binning_helpers, "bin_column_expression"),
    ):
        source = inspect.getsource(getattr(module, name))
        script.add_helper(name, textwrap.dedent(source).splitlines())


def _compile_bin_column(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    has_custom_code: bool,
) -> list[str]:
    column = bound_column_name(params["column"], "binColumn")
    target = str(params["newColumn"])
    method = str(params["method"])
    if method == "equalWidth":
        options = {"binCount": int(params["binCount"])}
    elif method == "quantile":
        options = {"quantile": str(params["quantile"])}
    else:
        options = {"thresholds": list(params["thresholds"])}
    raw_type = params["column"].get("rawType") if isinstance(params["column"], Mapping) else None
    base_type = str(raw_type or "").split("(", 1)[0].strip().upper()
    if method == "equalWidth" and len(target) <= 256 and base_type in {"FLOAT", "DOUBLE", "REAL", "FLOAT4", "FLOAT8"}:
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        quoted_input, quoted_output = _quote_ident(column), _quote_ident(target)
        valid = f"({quoted_input} IS NOT NULL AND isfinite({quoted_input}))"
        count = int(params["binCount"])
        fractions = [index / count for index in range(1, count)]
        query = f"SELECT min({quoted_input}), max({quoted_input}) FROM ow WHERE {valid}"
        return [
            f"bounds = run_query(df, {query!r}).fetchall()[0]",
            "low, high = bounds",
            f"fractions = {fractions!r}",
            "cuts = [] if low is None or high is None or low == high else ["
            "low * (1.0 - fraction) + high * fraction for fraction in fractions]",
            f"conditions = [f'({quoted_input} > CAST({{cut!r}} AS DOUBLE))' for cut in cuts]",
            "body = '1 + ' + ' + '.join("
            "f'CAST(({condition}) AS BIGINT)' for condition in conditions"
            ") if conditions else '1'",
            f"expression = f'CAST(CASE WHEN {valid} THEN {{body}} ELSE NULL END AS BIGINT)'",
            f"df = df.set_alias('ow').project('*, ' + expression + ' AS {quoted_output}')",
        ]
    _add_run_query_helper(script, has_custom_code=has_custom_code)
    _add_duckdb_binning_helpers(script)
    lines = [
        "expression = bin_column_expression("
        f"list(df.columns), [str(item) for item in df.types], {column!r}, {method!r}, {options!r}, "
        "lambda query: run_query(df, query).fetchall())"
    ]
    if len(target) <= 256:
        quoted = _quote_ident(target)
        lines.append(f"df = df.set_alias('ow').project('*, ' + expression + ' AS {quoted}')")
        return lines
    lines.extend(
        [
            f"output_name = {target!r}",
            "if output_name.casefold() in {name.casefold() for name in df.columns}:",
            "    raise ValueError('Output column collides with an existing column.')",
            "quoted_output = '\"' + output_name.replace('\"', '\"\"') + '\"'",
            "df = df.set_alias('ow').project('*, ' + expression + ' AS ' + quoted_output)",
        ]
    )
    return lines


def _compile_text_step(kind: str, params: Mapping[str, Any]) -> list[str]:
    if kind not in {"stripText", "capitalizeText", "lowerText", "upperText"}:
        return _compile_text_step_one(kind, params)
    lines: list[str] = []
    for reference in selected_bound_columns(params, kind):
        single = dict(params)
        single.pop("columns", None)
        single["column"] = reference
        lines.extend(_compile_text_step_one(kind, single))
    return lines


def _compile_text_step_one(kind: str, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], kind)
    target = str(params.get("newColumn") or column)
    in_place = target == column
    value = f"CAST({_quote_ident(column)} AS VARCHAR)"
    if kind == "findReplace":
        if not params.get("regex", False) and params["find"] == "":
            rep = _sql_literal(params["replacement"])
            expr = (
                f'CASE WHEN {value} = \'\' THEN {rep} ELSE system.main."||"(system.main."||"({rep}, '
                f"system.main.list_aggr(system.main.string_split({value}, ''), 'string_agg', {rep})), {rep}) END"
            )
        elif params.get("regex", False):
            expr = (
                f"system.main.regexp_replace({value}, {_sql_literal(params['find'])}, "
                f"{_sql_literal(params['replacement'])}, 'g')"
            )
        else:
            expr = (
                f"system.main.replace({value}, {_sql_literal(params['find'])}, {_sql_literal(params['replacement'])})"
            )
    elif kind == "stripText":
        chars = params.get("characters")
        if chars is None:
            chars = DEFAULT_STRIP_CHARACTERS
        expr = f"system.main.trim({value}, {_sql_literal(chars)})"
    elif kind == "splitText":
        expr = (
            f"system.main.list_extract(system.main.string_split({value}, {_sql_literal(params['delimiter'])}), "
            f"{int(params['index']) + 1})"
        )
    elif kind == "capitalizeText":
        expr = (
            f'system.main."||"(system.main.upper(system.main.substr({value}, 1, 1)), '
            f"system.main.lower(system.main.substr({value}, 2)))"
        )
    elif kind == "lowerText":
        expr = f"system.main.lower({value})"
    else:
        expr = f"system.main.upper({value})"
    return _assign_lines(target, expr, in_place=in_place, long_target=(not in_place and len(target) > 256))


def _compile_split_text_columns(params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "splitTextColumns")
    output_names = list(params["newColumns"])
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in output_names):
        return [
            'raise ValueError("Splitting text into columns would create the reserved private row-identity column.")'
        ]
    value = f"CAST({_quote_ident(column)} AS VARCHAR)"
    delimiter = _sql_literal(params["delimiter"])
    projections = ["*"]
    for idx, name in enumerate(output_names, start=1):
        projections.append(
            f"system.main.list_extract(system.main.string_split({value}, {delimiter}), {idx}) AS {_quote_ident(name)}"
        )
    return [
        "existing_folded = {name.casefold() for name in df.columns}",
        f"if len({{name.casefold() for name in {output_names!r}}}) != {len(output_names)} "
        f"or any(name.casefold() in existing_folded for name in {output_names!r}):",
        (
            "    raise ValueError('Splitting text into columns would create duplicate column names in DuckDB "
            "(names differ only by case).')"
        ),
        f"df = df.set_alias('ow').project({', '.join(projections)!r})",
    ]


def _compile_extract_regex_group(params: Mapping[str, Any], *, regex_extract_expression: Any) -> list[str]:
    portable_regex_contract(params["pattern"], params["group"])
    column = bound_column_name(params["column"], "extractRegexGroup")
    output = str(params["newColumn"])
    if (
        not output
        or "\0" in output
        or "\r" in output
        or "\n" in output
        or any(0xD800 <= ord(ch) <= 0xDFFF for ch in output)
        or len(output.encode("utf-8")) > 1024
    ):
        return ["raise ValueError('Regex extraction output name must be bounded single-line Unicode scalar text.')"]
    if output.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()):
        return ['raise ValueError("Regex extraction would create the reserved private row-identity column.")']
    source = f"CAST({_quote_ident(column)} AS VARCHAR)"
    oversize_agg = (
        f"coalesce(bool_or(length({source}) > {MAX_PORTABLE_REGEX_TEXT_CODE_POINTS} OR "
        f"octet_length(encode({source})) > {MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES}), FALSE)"
    )
    expression = regex_extract_expression(column, params["pattern"], params["group"])
    return [
        f"if {output!r} in df.columns:",
        f"    raise ValueError({f'Regex extraction would create duplicate column names: {output}'!r})",
        f"if {output.casefold()!r} in {{name.casefold() for name in df.columns}}:",
        "    raise ValueError('Regex extraction would create a DuckDB column name that differs only by case.')",
        f"if bool(df.aggregate({oversize_agg!r}).limit(1).fetchall()[0][0]):",
        f"    raise ValueError({PORTABLE_REGEX_TEXT_LIMIT_MESSAGE!r})",
        f"df = df.set_alias('ow').project({f'*, {expression} AS {_quote_ident(output)}'!r})",
    ]


def _compile_cast_column(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    lines: list[str] = []
    for reference in selected_bound_columns(params, "castColumn"):
        single = dict(params)
        single.pop("columns", None)
        single["column"] = reference
        lines.extend(_compile_cast_column_one(script, single))
    return lines


def _compile_cast_column_one(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "castColumn")
    target = str(params["dtype"])
    ident = _quote_ident(column)
    family, _ = _ref_family(params["column"])

    if target == "string":
        if family == "duration":
            total = (
                f"((CAST(system.main.datepart('year', {ident}) AS HUGEINT) * 12 "
                f"+ system.main.datepart('month', {ident})) * 30 + system.main.datepart('day', {ident})) "
                f"* 86400000000 + CAST(system.main.datepart('hour', {ident}) AS HUGEINT) * 3600000000 "
                f"+ system.main.datepart('minute', {ident}) * 60000000 "
                f"+ system.main.datepart('microsecond', {ident})"
            )
            clock = f"((({total}) % 86400000000 + 86400000000) % 86400000000)"
            days = f"((({total}) - {clock}) // 86400000000)"
            secs = f"({clock} // 1000000)"
            frac = f"({clock} % 1000000)"
            expr = (
                f"CASE WHEN {days} = 0 THEN '' WHEN {days} IN (1, -1) THEN CAST({days} AS VARCHAR) || ' day, ' "
                f"ELSE CAST({days} AS VARCHAR) || ' days, ' END "
                f"|| CAST({secs} // 3600 AS VARCHAR) "
                f"|| ':' || system.main.lpad(CAST({secs} // 60 % 60 AS VARCHAR), 2, '0') "
                f"|| ':' || system.main.lpad(CAST({secs} % 60 AS VARCHAR), 2, '0') "
                f"|| CASE WHEN {frac} = 0 THEN '' ELSE '.' || system.main.lpad(CAST({frac} AS VARCHAR), 6, '0') END"
            )
            return _assign_lines(column, expr, in_place=True)
        return _assign_lines(column, f"try_cast({ident} AS VARCHAR)", in_place=True)

    if target == "datetime" and params.get("inputFormat"):
        fmt, pattern, year_start = {
            "DD/MM/YYYY": ("%d/%m/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 7),
            "MM/DD/YYYY": ("%m/%d/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 7),
            "YYYY-MM-DD": ("%Y-%m-%d", r"[0-9]{4}-[0-9]{2}-[0-9]{2}", 1),
        }[params["inputFormat"]]
        expr = (
            f"system.main.try_strptime(CASE WHEN system.main.regexp_full_match({ident}, '{pattern}') "
            f"AND system.main.substr({ident}, {year_start}, 4) <> '0000' THEN {ident} END, '{fmt}')"
        )
        return [
            f"if str(df.types[df.columns.index({column!r})]) != 'VARCHAR':",
            "    raise ValueError('Datetime input format requires a text column. Convert the column to Text first.')",
            *_assign_lines(column, expr, in_place=True),
        ]

    if target == "datetime":
        if family == "datetime":
            return ["df = df"]
        if family is None:
            proj = f"* REPLACE (try_cast({ident} AS TIMESTAMP) AS {ident})"
            return [
                f"if not str(df.types[df.columns.index({column!r})]).upper().startswith('TIMESTAMP'):",
                f"    df = df.set_alias('ow').project({proj!r})",
            ]
        return _assign_lines(column, f"try_cast({ident} AS TIMESTAMP)", in_place=True)

    if target == "date":
        if family in {"datetime", None}:
            ticks = f"system.main.epoch_ns({ident})"
            days = f"({ticks} // 86400000000000) - CASE WHEN {ticks} % 86400000000000 < 0 THEN 1 ELSE 0 END"
            ns_expr = (
                f"CASE WHEN system.main.isfinite({ident}) "
                f"THEN DATE '1970-01-01' + CAST(({days}) AS INTEGER) ELSE try_cast({ident} AS DATE) END"
            )
            return [
                f"raw_type = str(df.types[df.columns.index({column!r})])",
                f"expr = {ns_expr!r} if raw_type == 'TIMESTAMP_NS' else {f'try_cast({ident} AS DATE)'!r}",
                f"df = df.set_alias('ow').project('* REPLACE (' + expr + ' AS ' + {_quote_ident(column)!r} + ')')",
            ]
        return _assign_lines(column, f"try_cast({ident} AS DATE)", in_place=True)

    native = {"integer": "BIGINT", "float": "DOUBLE", "boolean": "BOOLEAN"}[target]
    if family == "string":
        whitespace = "system.main.concat(' ', system.main.chr(9), system.main.chr(13), system.main.chr(10))"
        text = f"system.main.trim(CAST({ident} AS VARCHAR), {whitespace})"
        if target == "boolean":
            expr = (
                f"CASE WHEN system.main.regexp_full_match({text}, '[Tt][Rr][Uu][Ee]') THEN true "
                f"WHEN system.main.regexp_full_match({text}, '[Ff][Aa][Ll][Ss][Ee]') THEN false END"
            )
        else:
            pattern = "[+-]?[0-9]+" if target == "integer" else r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"
            parsed = (
                f"try_cast(CASE WHEN system.main.regexp_full_match({text}, '{pattern}') THEN {text} END AS {native})"
            )
            expr = parsed if target == "integer" else f"CASE WHEN system.main.isfinite({parsed}) THEN {parsed} END"
        return _assign_lines(column, expr, in_place=True)

    if family == "boolean":
        return _assign_lines(column, f"CAST({ident} AS {native})", in_place=True)

    if family in {"integer", "float", "decimal"}:
        if target == "boolean":
            if family == "float":
                expr = f"CASE WHEN system.main.isnan({ident}) THEN NULL ELSE {ident} <> 0 END"
            else:
                expr = f"{ident} <> 0"
        elif target == "integer" and family != "integer":
            expr = f"try_cast(system.main.trunc({ident}) AS BIGINT)"
        else:
            expr = f"try_cast({ident} AS {native})"
        return _assign_lines(column, expr, in_place=True)

    _add_cast_scalar_helper(script)
    return [f"df = cast_scalar(df, {column!r}, {target!r})"]


def _compile_format_datetime(params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "formatDatetime")
    target = str(params.get("newColumn") or column)
    in_place = target == column
    ident = _quote_ident(column)
    fmt = _sql_literal(params["format"])
    family, _ = _ref_family(params["column"])
    ns_expr = (
        f"CASE WHEN system.main.epoch_ns({ident}) % 1000 = 0 "
        f"THEN strftime(try_cast({ident} AS TIMESTAMP), {fmt}) ELSE strftime({ident}, {fmt}) END"
    )
    if family == "date":
        return _assign_lines(target, f"strftime({ident}, {fmt})", in_place=in_place)
    if family == "datetime":
        quoted = _quote_ident(target)
        modifier = f"* REPLACE ({{expr}} AS {quoted})" if in_place else f"*, {{expr}} AS {quoted}"
        return [
            f"raw_type = str(df.types[df.columns.index({column!r})])",
            f"expr = {ns_expr!r} if raw_type == 'TIMESTAMP_NS' else {f'strftime({ident}, {fmt})'!r}",
            f"df = df.set_alias('ow').project({modifier!r}.format(expr=expr))",
        ]
    quoted = _quote_ident(target)
    modifier = f"* REPLACE ({{expr}} AS {quoted})" if in_place else f"*, {{expr}} AS {quoted}"
    return [
        f"raw_type = str(df.types[df.columns.index({column!r})]).upper()",
        (
            f"expr = {ns_expr!r} if raw_type == 'TIMESTAMP_NS' else "
            f"({f'strftime({ident}, {fmt})'!r} if raw_type == 'DATE' or raw_type.startswith('TIMESTAMP') "
            f"else {f'strftime(try_cast({ident} AS TIMESTAMP), {fmt})'!r})"
        ),
        f"df = df.set_alias('ow').project({modifier!r}.format(expr=expr))",
    ]


def _compile_datetime_operation(kind: str, params: Mapping[str, Any]) -> list[str]:
    if kind == "dateDiff":
        start = _quote_ident(bound_column_name(params["startColumn"], kind))
        end = _quote_ident(bound_column_name(params["endColumn"], kind))
        target = str(params["newColumn"])
        expression = _duckdb_date_diff_expression(start, end, str(params["unit"]))
        return _assign_lines(target, expression, in_place=False, long_target=len(target) > 256)

    ref = params["column"]
    column = bound_column_name(ref, kind)
    target = str(params.get("newColumn") or column)
    in_place = target == column
    ident = _quote_ident(column)
    raw_type = ref.get("rawType") if isinstance(ref, Mapping) else None
    shape = _duckdb_datetime_shape(raw_type) if isinstance(raw_type, str) else "unknown"
    if shape != "unknown":
        if kind == "extractDatetimePart":
            expression = _duckdb_datetime_part_expression(ident, raw_type, str(params["part"]))
        elif kind == "truncateDatetime":
            expression = _duckdb_truncate_datetime_expression(ident, raw_type, str(params["part"]))
        elif kind == "dateAdd":
            expression = _duckdb_date_add_expression(ident, raw_type, int(params["amount"]), str(params["unit"]))
        else:
            expression = _duckdb_convert_timezone_expression(ident, raw_type, _sql_literal(str(params["timezone"])))
        return _assign_lines(target, expression, in_place=in_place, long_target=len(target) > 256)

    lines = [f"raw_type = str(df.types[df.columns.index({column!r})]).upper()"]
    if kind == "extractDatetimePart":
        date_expr = _duckdb_datetime_part_expression(ident, "DATE", str(params["part"]))
        aware_expr = _duckdb_datetime_part_expression(ident, "TIMESTAMP WITH TIME ZONE", str(params["part"]))
        naive_expr = _duckdb_datetime_part_expression(ident, "TIMESTAMP", str(params["part"]))
        lines.extend(
            [
                "if raw_type == 'DATE':",
                f"    expr = {date_expr!r}",
                "elif 'WITH TIME ZONE' in raw_type or 'TIMESTAMPTZ' in raw_type:",
                f"    expr = {aware_expr!r}",
                "else:",
                f"    expr = {naive_expr!r}",
            ]
        )
    elif kind == "truncateDatetime":
        date_expr = _duckdb_truncate_datetime_expression(ident, "DATE", str(params["part"]))
        aware_expr = _duckdb_truncate_datetime_expression(ident, "TIMESTAMP WITH TIME ZONE", str(params["part"]))
        naive_expr = _duckdb_truncate_datetime_expression(ident, "TIMESTAMP", str(params["part"]))
        lines.extend(
            [
                "if raw_type == 'DATE':",
                f"    expr = {date_expr!r}",
                "elif 'WITH TIME ZONE' in raw_type or 'TIMESTAMPTZ' in raw_type:",
                f"    expr = {aware_expr!r}",
                "else:",
                f"    expr = {naive_expr!r}",
            ]
        )
    elif kind == "dateAdd":
        date_expr = _duckdb_date_add_expression(ident, "DATE", int(params["amount"]), str(params["unit"]))
        aware_expr = _duckdb_date_add_expression(
            ident, "TIMESTAMP WITH TIME ZONE", int(params["amount"]), str(params["unit"])
        )
        naive_expr = _duckdb_date_add_expression(ident, "TIMESTAMP", int(params["amount"]), str(params["unit"]))
        lines.extend(
            [
                "if raw_type == 'DATE':",
                f"    expr = {date_expr!r}",
                "elif 'WITH TIME ZONE' in raw_type or 'TIMESTAMPTZ' in raw_type:",
                f"    expr = {aware_expr!r}",
                "else:",
                f"    expr = {naive_expr!r}",
            ]
        )
    else:
        aware_expr = _duckdb_convert_timezone_expression(
            ident, "TIMESTAMP WITH TIME ZONE", _sql_literal(str(params["timezone"]))
        )
        naive_expr = _duckdb_convert_timezone_expression(ident, "TIMESTAMP", _sql_literal(str(params["timezone"])))
        lines.extend(
            [
                "if raw_type == 'DATE':",
                "    raise ValueError('Timezone conversion requires a datetime column.')",
                "elif 'WITH TIME ZONE' in raw_type or 'TIMESTAMPTZ' in raw_type:",
                f"    expr = {aware_expr!r}",
                "else:",
                f"    expr = {naive_expr!r}",
            ]
        )
    quoted = _quote_ident(target)
    template = f"* REPLACE ({{expr}} AS {quoted})" if in_place else f"*, {{expr}} AS {quoted}"
    lines.append(f"df = df.set_alias('ow').project({template!r}.format(expr=expr))")
    return lines


def _compile_floor_or_ceil(kind: str, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], kind)
    target = str(params.get("newColumn") or column)
    in_place = target == column
    ident = _quote_ident(column)
    fn = "ceil" if kind == "ceilNumber" else "floor"
    family, _ = _ref_family(params["column"])
    if family == "integer":
        return ["df = df"] if in_place else _assign_lines(target, ident, in_place=False)
    if family == "decimal":
        return _assign_lines(target, f"{fn}({ident})", in_place=in_place)
    if family == "float":
        return _assign_lines(target, f"{fn}(try_cast({ident} AS DOUBLE))", in_place=in_place)
    quoted = _quote_ident(target)
    modifier = f"* REPLACE ({{expr}} AS {quoted})" if in_place else f"*, {{expr}} AS {quoted}"
    return [
        f"raw_type = str(df.types[df.columns.index({column!r})]).upper()",
        (
            f"expr = {ident!r} if raw_type in {_DUCKDB_INT_TYPES!r} else "
            f"({f'{fn}({ident})'!r} if raw_type.startswith('DECIMAL(') and raw_type.endswith(')') "
            f"else {f'{fn}(try_cast({ident} AS DOUBLE))'!r})"
        ),
        f"df = df.set_alias('ow').project({modifier!r}.format(expr=expr))",
    ]


def _compile_round_number(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    round_expression: Any,
    has_custom_code: bool,
) -> list[str]:
    lines: list[str] = []
    for reference in selected_bound_columns(params, "roundNumber"):
        single = dict(params)
        single.pop("columns", None)
        single["column"] = reference
        lines.extend(
            _compile_round_number_one(
                script, single, round_expression=round_expression, has_custom_code=has_custom_code
            )
        )
    return lines


def _compile_round_number_one(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    round_expression: Any,
    has_custom_code: bool,
) -> list[str]:
    column = bound_column_name(params["column"], "roundNumber")
    target = str(params.get("newColumn") or column)
    in_place = target == column
    decimals = int(params.get("decimals", 0))
    ident = _quote_ident(column)
    family, _ = _ref_family(params["column"])
    floating_expr = round_expression(f"try_cast({ident} AS DOUBLE)", decimals)

    if family == "float":
        return _assign_lines(target, floating_expr, in_place=in_place)
    if family == "integer" and decimals >= 0:
        return ["df = df"] if in_place else _assign_lines(target, ident, in_place=False)
    _add_round_exact_helper(script)
    _add_validate_result_helper(script, has_custom_code=has_custom_code)
    quoted = _quote_ident(target)
    modifier = f"* REPLACE ({{expr}} AS {quoted})" if in_place else f"*, {{expr}} AS {quoted}"
    return [
        f"raw_type = str(df.types[df.columns.index({column!r})])",
        f"expr = round_exact({ident!r}, raw_type, {decimals!r}) or {floating_expr!r}",
        f"df = df.set_alias('ow').project({modifier!r}.format(expr=expr))",
        "validate_result(df)",
    ]


def _compile_min_max_scale(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    del script
    column = bound_column_name(params["column"], "minMaxScale")
    target = str(params.get("newColumn") or column)
    in_place = target == column
    ident = _quote_ident(column)
    family, _ = _ref_family(params["column"])
    quoted_target = _quote_ident(target)

    def wrap_window(prepared_expr_code: str, is_exact: bool) -> list[str]:
        if is_exact:
            body_lines = [
                "minimum = f'min(\"{val_col}\") OVER ()'",
                "maximum = f'max(\"{val_col}\") OVER ()'",
                "ratio = f'CAST((\"{val_col}\" - {minimum}) AS DOUBLE) / CAST(({maximum} - {minimum}) AS DOUBLE)'",
                (
                    'expr = f\'CASE WHEN "{val_col}" IS NULL THEN NULL '
                    "WHEN {minimum} = {maximum} THEN 0.0 ELSE {ratio} END'"
                ),
            ]
        else:
            body_lines = [
                'minimum = f\'min("{val_col}") FILTER (WHERE isfinite("{val_col}")) OVER ()\'',
                'maximum = f\'max("{val_col}") FILTER (WHERE isfinite("{val_col}")) OVER ()\'',
                "span = f'({maximum} - {minimum})'",
                (
                    'ratio = f\'CASE WHEN isfinite({span}) THEN ("{val_col}" - {minimum}) / {span} '
                    'ELSE ("{val_col}" / 2 - {minimum} / 2) / ({maximum} / 2 - {minimum} / 2) END\''
                ),
                (
                    'expr = f\'CASE WHEN "{val_col}" IS NULL OR NOT isfinite("{val_col}") THEN NULL '
                    "WHEN {minimum} = {maximum} THEN 0.0 ELSE {ratio} END'"
                ),
            ]
        assign = (
            f"f'* EXCLUDE (\"{{val_col}}\") REPLACE ({{expr}} AS ' + {quoted_target!r} + ')'"
            if in_place
            else f"f'* EXCLUDE (\"{{val_col}}\"), {{expr}} AS ' + {quoted_target!r}"
        )
        return [
            "val_col = 'scale_value'",
            "while val_col.casefold() in {name.casefold() for name in df.columns}:",
            "    val_col += '_'",
            prepared_expr_code,
            *body_lines,
            f"df = df.project(f'*, {{prepared}} AS \"{{val_col}}\"').project({assign})",
        ]

    if family == "float":
        return wrap_window(f"prepared = {f'try_cast({ident} AS DOUBLE)'!r}", False)
    if family == "decimal":
        dec_prep = f"CAST(replace(CAST({ident} AS VARCHAR), '.', '') AS BIGNUM)"
        return wrap_window(f"prepared = {dec_prep!r}", True)
    if family == "integer":
        return wrap_window(
            f"raw_type = str(df.types[df.columns.index({column!r})]).upper()\n"
            f"    prepared = f'CAST({ident} AS ' + ('BIGNUM' if 'HUGEINT' in raw_type else 'HUGEINT') + ')'",
            True,
        )
    # Generic fallback when family wasn't recorded.
    return [
        "val_col = 'scale_value'",
        "while val_col.casefold() in {name.casefold() for name in df.columns}:",
        "    val_col += '_'",
        f"raw_type = str(df.types[df.columns.index({column!r})]).upper()",
        f"if raw_type in {_DUCKDB_INT_TYPES!r} or raw_type.startswith('DECIMAL'):",
        (
            "    unscaled = "
            + repr(f"replace(CAST({ident} AS VARCHAR), '.', '')")
            + f" if raw_type.startswith('DECIMAL') else {ident!r}"
        ),
        "    wide = 'BIGNUM' if 'HUGEINT' in raw_type or raw_type.startswith('DECIMAL') else 'HUGEINT'",
        "    prepared = f'CAST({unscaled} AS {wide})'",
        "    minimum, maximum = f'min(\"{val_col}\") OVER ()', f'max(\"{val_col}\") OVER ()'",
        "    ratio = f'CAST((\"{val_col}\" - {minimum}) AS DOUBLE) / CAST(({maximum} - {minimum}) AS DOUBLE)'",
        "    expr = f'CASE WHEN \"{val_col}\" IS NULL THEN NULL WHEN {minimum} = {maximum} THEN 0.0 ELSE {ratio} END'",
        "else:",
        f"    prepared = {f'try_cast({ident} AS DOUBLE)'!r}",
        '    minimum = f\'min("{val_col}") FILTER (WHERE isfinite("{val_col}")) OVER ()\'',
        '    maximum = f\'max("{val_col}") FILTER (WHERE isfinite("{val_col}")) OVER ()\'',
        "    span = f'({maximum} - {minimum})'",
        (
            '    ratio = f\'CASE WHEN isfinite({span}) THEN ("{val_col}" - {minimum}) / {span} ELSE ("{val_col}" / '
            "2 - {minimum} / 2) / ({maximum} / 2 - {minimum} / 2) END'"
        ),
        (
            '    expr = f\'CASE WHEN "{val_col}" IS NULL OR NOT isfinite("{val_col}") THEN NULL WHEN {minimum} = '
            "{maximum} THEN 0.0 ELSE {ratio} END'"
        ),
        (
            f"modifier = (f'* EXCLUDE (\"{{val_col}}\") REPLACE ({{expr}} AS ' + {quoted_target!r} + ')') "
            f"if {in_place!r} else (f'* EXCLUDE (\"{{val_col}}\"), {{expr}} AS ' + {quoted_target!r})"
        ),
        "df = df.project(f'*, {prepared} AS \"{val_col}\"').project(modifier)",
    ]


def _compile_dense_rank(params: Mapping[str, Any], column: str) -> list[str]:
    target = str(params["newColumn"])
    direction = "ASC" if params["direction"] == "asc" else "DESC"
    ident = _quote_ident(column)
    family, _ = _ref_family(params["column"])
    quoted_target = _quote_ident(target)
    if family == "float":
        prepared = f"CASE WHEN {ident} IS NOT NULL AND NOT system.main.isnan({ident}) THEN {ident} ELSE NULL END"
    elif family in {"integer", "decimal"}:
        prepared = ident
    else:
        prepared = None
    lines = [
        f"if {target!r} in df.columns:",
        f"    raise ValueError({f'Dense rank would create duplicate column names: {target}'!r})",
        f"if {target.casefold()!r} in {{name.casefold() for name in df.columns}}:",
        "    raise ValueError('Dense rank would create DuckDB column names that differ only by case.')",
        "order_col, val_col = 'rank_order', 'rank_value'",
        "used = {name.casefold() for name in [*df.columns, " + repr(target) + "]}",
        "while order_col.casefold() in used:",
        "    order_col += '_'",
        "used.add(order_col.casefold())",
        "while val_col.casefold() in used:",
        "    val_col += '_'",
    ]
    if prepared is None:
        lines.extend(
            [
                f"raw_type = str(df.types[df.columns.index({column!r})]).upper()",
                (
                    f"if not (raw_type in {_DUCKDB_INT_TYPES!r} or raw_type in ('FLOAT', 'DOUBLE', 'REAL') "
                    "or (raw_type.startswith('DECIMAL(') and raw_type.endswith(')'))):"
                ),
                "    raise ValueError('Dense rank requires a numeric column.')",
                (
                    "prepared = "
                    + repr(
                        f"CASE WHEN {ident} IS NOT NULL AND NOT system.main.isnan({ident}) THEN {ident} ELSE NULL END"
                    )
                    + f" if raw_type in ('FLOAT', 'DOUBLE', 'REAL') else {ident!r}"
                ),
            ]
        )
    else:
        lines.append(f"prepared = {prepared!r}")
    lines.extend(
        [
            "df = (",
            '    df.project(f\'*, row_number() OVER () AS "{order_col}", {prepared} AS "{val_col}"\')',
            (
                '    .project(f\'* EXCLUDE ("{val_col}"), CASE WHEN "{val_col}" IS NULL THEN NULL '
                f'ELSE dense_rank() OVER (ORDER BY "{{val_col}}" {direction} NULLS LAST) END AS \' '
                f"+ {quoted_target!r})"
            ),
            "    .order(f'\"{order_col}\"')",
            "    .project(f'* EXCLUDE (\"{order_col}\")')",
            ")",
        ]
    )
    return lines


# ---------------------------------------------------------------------------
# Formula and Group By
# ---------------------------------------------------------------------------


def _compile_formula_chain(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    formula_scalar: Any,
    has_custom_code: bool,
) -> list[str]:
    left = bound_column_name(params["leftColumn"], "formula")
    target = str(params["newColumn"])
    lines = [f"formula_sql = {'ow.' + _quote_ident(left)!r}"]
    needs_validation = False
    for term in formula_terms(params):
        operator = str(term["operator"])
        if "rightColumn" in term:
            right = "ow." + _quote_ident(bound_column_name(term["rightColumn"], "formula"))
        else:
            right = _sql_literal(formula_scalar(term["value"]))
        lines.append(f"formula_right = {right!r}")
        if operator in {"add", "subtract", "multiply", "modulo"}:
            _add_checked_integer_formula_helper(script)
            needs_validation = True
            lines.append(
                f"formula_sql = checked_integer_formula(df, formula_sql, formula_right, "
                f"{operator!r}, False, left_is_column=False)"
            )
        elif operator == "power":
            lines.append("formula_sql = f'power({formula_sql}, {formula_right})'")
        else:
            symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%"}[operator]
            lines.append(f"formula_sql = f'({{formula_sql}} {symbol} {{formula_right}})'")
    if needs_validation:
        _add_validate_result_helper(script, has_custom_code=has_custom_code)
    if len(target) > 256:
        lines.extend(
            [
                f"output_name = {target!r}",
                "if output_name.casefold() in {name.casefold() for name in df.columns}:",
                "    raise ValueError('Output column collides with an existing column.')",
                "quoted_output = '\"' + output_name.replace('\"', '\"\"') + '\"'",
                "df = df.set_alias('ow').project('*, ' + formula_sql + ' AS ' + quoted_output)",
            ]
        )
    else:
        suffix = " AS " + _quote_ident(target)
        lines.append(f"df = df.set_alias('ow').project('*, ' + formula_sql + {suffix!r})")
    if needs_validation:
        lines.append("validate_result(df)")
    return lines


def _compile_formula(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    formula_scalar: Any,
    has_custom_code: bool,
) -> list[str]:
    if "terms" in params:
        return _compile_formula_chain(script, params, formula_scalar=formula_scalar, has_custom_code=has_custom_code)
    left = bound_column_name(params["leftColumn"], "formula")
    left_family, _ = _ref_family(params["leftColumn"])
    right_ref = params.get("rightColumn")
    right_family, _ = _ref_family(right_ref) if right_ref else (None, _UNSET_TZ)
    operator = str(params["operator"])
    target = str(params["newColumn"])
    left_sql = _quote_ident(left)
    if right_ref:
        right_sql = _quote_ident(bound_column_name(right_ref, "formula"))
        literal_is_float = False
    else:
        scalar = formula_scalar(params["value"])
        right_sql = _sql_literal(scalar)
        literal_is_float = isinstance(scalar, float)

    if operator == "power":
        expr = f"power({left_sql}, {right_sql})"
        return _assign_lines(target, expr, in_place=False, long_target=len(target) > 256)

    symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%"}[operator]
    expr = f"({left_sql} {symbol} {right_sql})"
    if (
        operator == "divide"
        or left_family in {"float", "decimal"}
        or right_family in {"float", "decimal"}
        or literal_is_float
    ):
        return _assign_lines(target, expr, in_place=False, long_target=len(target) > 256)

    _add_checked_integer_formula_helper(script)
    _add_validate_result_helper(script, has_custom_code=has_custom_code)
    quoted = _quote_ident(target)
    return [
        (f"expr = checked_integer_formula(df, {left_sql!r}, {right_sql!r}, {operator!r}, {bool(right_ref)!r})"),
        f"df = df.set_alias('ow').project('*, ' + expr + ' AS {quoted}')",
        "validate_result(df)",
    ]


def _compile_group_by(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    has_custom_code: bool,
) -> list[str]:
    keys = [bound_column_name(ref, "groupBy") for ref in params["keys"]]
    key_families = [_ref_family(ref)[0] for ref in params["keys"]]
    aggs = params["aggregations"]
    needs_validation = False

    def clean_val(ident: str, family: str | None) -> str:
        if family == "float":
            return f"CASE WHEN {ident} IS NOT NULL AND NOT system.main.isnan({ident}) THEN {ident} ELSE NULL END"
        return ident

    # If all families are known, emit direct SQL cleanly without runtime type branching.
    all_known = all(fam is not None for fam in key_families) and all(
        _ref_family(agg["column"])[0] is not None for agg in aggs
    )
    if all_known:
        key_exprs = [clean_val(_quote_ident(name), fam) for name, fam in zip(keys, key_families, strict=True)]
        projections = [f"{expr} AS {_quote_ident(name)}" for expr, name in zip(key_exprs, keys, strict=True)]
        for agg in aggs:
            col = bound_column_name(agg["column"], "groupBy")
            fam, _ = _ref_family(agg["column"])
            op = str(agg["operation"])
            alias = _quote_ident(agg["alias"])
            val = clean_val(_quote_ident(col), fam)
            if op == "sum":
                if fam == "integer":
                    needs_validation = True
                    lim = str(_PORTABLE_INTEGER_MAX)
                    total = f"coalesce(sum(CAST({val} AS BIGNUM)), 0::BIGNUM)"
                    expr = (
                        f"CAST(CASE WHEN ({total}) IS NULL THEN NULL "
                        f"WHEN ({total}) BETWEEN '-{lim}'::BIGNUM AND '{lim}'::BIGNUM "
                        f"THEN CAST(({total}) AS VARCHAR) "
                        f"ELSE error('Integer result exceeds the portable 38-digit envelope.') "
                        f"END AS HUGEINT)"
                    )
                else:
                    expr = f"coalesce(sum({val}), 0)"
            elif op == "mean":
                expr = f"avg({val})"
            elif op in {"min", "max"}:
                expr = f"{op}({val})"
            elif op == "median":
                expr = f"CAST(median({val}) AS DOUBLE)" if fam == "decimal" else f"median({val})"
            elif op == "count":
                expr = f"count({val})"
            elif op == "nUnique":
                expr = f"count(DISTINCT {val})"
            else:
                direction = "ASC" if op == "first" else "DESC"
                expr = f'first({val} ORDER BY "{{order_col}}" {direction}) FILTER (WHERE {val} IS NOT NULL)'
            projections.append(f"{expr} AS {alias}")
        group_expr = ", ".join(key_exprs)
        proj_template = ", ".join(projections) + ', min("{order_col}") AS "{order_col}"'
        lines = [
            "order_col = 'group_order'",
            "while order_col.casefold() in {name.casefold() for name in df.columns}:",
            "    order_col += '_'",
            "df = (",
            "    df.project(f'*, row_number() OVER () AS \"{order_col}\"')",
            f"    .aggregate({proj_template!r}.format(order_col=order_col), {group_expr!r})",
            "    .order(f'\"{order_col}\"')",
            "    .project(f'* EXCLUDE (\"{order_col}\")')",
            ")",
        ]
        if needs_validation:
            _add_validate_result_helper(script, has_custom_code=has_custom_code)
            lines.append("validate_result(df)")
        return lines

    # Generic fallback when some column families weren't recorded in hand-built steps.
    _add_group_by_helper(script)
    _add_validate_result_helper(script, has_custom_code=has_custom_code)
    bound_aggs = [
        {"column": bound_column_name(a["column"], "groupBy"), "operation": a["operation"], "alias": a["alias"]}
        for a in aggs
    ]
    return [f"df = group_and_aggregate(df, {keys!r}, {bound_aggs!r})", "validate_result(df)"]


# ---------------------------------------------------------------------------
# Fill Missing Values
# ---------------------------------------------------------------------------


def _compile_fill_missing(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    has_custom_code: bool,
) -> list[str]:
    lines: list[str] = []
    for reference in selected_bound_columns(params, "fillMissingValues"):
        single = dict(params)
        single.pop("columns", None)
        single["column"] = reference
        lines.extend(_compile_fill_missing_one(script, single, has_custom_code=has_custom_code))
    return lines


def _compile_fill_missing_one(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    has_custom_code: bool,
) -> list[str]:
    column = bound_column_name(params["column"], "fillMissingValues")
    replacement = params["replacement"]
    kind = str(replacement.get("kind"))
    ident = _quote_ident(column)
    family, _ = _ref_family(params["column"])

    if kind == "fallbackColumns":
        fallbacks = [bound_column_name(ref, "fillMissingValues") for ref in replacement["columns"]]
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_fill_from_columns_helper(script)
        return [f"df = fill_from_columns(df, {column!r}, {fallbacks!r})"]

    if kind == "directional":
        order_rules = [
            {**rule, "column": bound_column_name(rule["column"], "fillMissingValues")}
            for rule in replacement["orderBy"]
        ]
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_fill_directional_helper(script)
        return [
            f"df = fill_directional(df, {column!r}, {order_rules!r}, "
            f"{replacement['direction']!r}, {replacement.get('maxGap')!r})"
        ]

    if kind == "groupedStatistic":
        keys = [bound_column_name(ref, "fillMissingValues") for ref in replacement["keys"]]
        statistic = str(replacement["statistic"])
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_validate_result_helper(script, has_custom_code=has_custom_code)
        _add_fill_grouped_statistic_helper(script, statistic)
        return [f"df = fill_grouped_{statistic.lower()}(df, {column!r}, {keys!r})", "validate_result(df)"]

    if kind == "linearInterpolation":
        coordinate = bound_column_name(replacement["coordinate"], "fillMissingValues")
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_fill_linear_interpolation_helper(script)
        return [f"df = fill_linear_interpolation(df, {column!r}, {coordinate!r}, {replacement.get('maxGap')!r})"]

    if kind == "mean":
        _add_stable_float_mean_helper(script)
        return [f"df = fill_mean(df, {column!r})"]

    if kind == "mostFrequent":
        _add_run_query_helper(script, has_custom_code=has_custom_code)
        _add_most_frequent_helper(script)
        return [f"df = fill_most_frequent(df, {column!r})"]

    if kind == "median":
        _add_fill_median_helper(script, family)
        return [f"df = fill_median(df, {column!r})"]

    # Literal value fill.
    fill_value_expr = generated_fill_replacement_expression(replacement)
    add_imports_for_fill_expression(script, fill_value_expr)

    if family == "string" or kind == "string":
        return [
            f"if int(df.aggregate({f'count(*) FILTER (WHERE {ident} IS NULL)'!r}).limit(1).fetchall()[0][0]) > 0:",
            f"    fill_sql = {_sql_literal(replacement['value'])!r}",
            (
                f"    df = df.set_alias('ow').project("
                f"{f'* REPLACE (CASE WHEN {ident} IS NULL THEN CAST('!r} + fill_sql "
                f"+ {f' AS VARCHAR) ELSE CAST({ident} AS VARCHAR) END AS {ident})'!r})"
            ),
        ]

    if family == "decimal":
        script.add_import("from decimal import Decimal")
        _add_decimal_at_scale_helper(script)
        return [
            f"raw_type = str(df.types[df.columns.index({column!r})])",
            f"value = decimal_at_scale(Decimal({fill_value_expr}), raw_type)",
            "literal = f\"CAST('{format(value, 'f')}' AS DECIMAL(38, {max(-value.as_tuple().exponent, 0)}))\"",
            (
                f"df = df.set_alias('ow').project("
                f"f'* REPLACE (CASE WHEN {ident} IS NULL THEN CAST({{literal}} AS {{raw_type}}) "
                f"ELSE {ident} END AS {ident})')"
            ),
        ]

    if family == "datetime":
        lit_sql = _sql_literal(decode_fill_replacement(replacement))
        return [
            f"raw_type = str(df.types[df.columns.index({column!r})])",
            f"fill_value = {fill_value_expr}",
            "col_aware = 'TIME ZONE' in raw_type.upper() or 'TIMESTAMPTZ' in raw_type.upper()",
            "if (fill_value.tzinfo is not None and fill_value.utcoffset() is not None) != col_aware:",
            "    expected = 'timezone-aware' if col_aware else 'timezone-naive'",
            "    raise ValueError(f'The replacement datetime must be {expected} to match the selected column.')",
            (
                f"df = df.set_alias('ow').project("
                f"f'* REPLACE (CASE WHEN {ident} IS NULL THEN CAST({lit_sql} AS {{raw_type}}) "
                f"ELSE {ident} END AS {ident})')"
            ),
        ]

    if family == "float":
        lit_sql = _sql_literal(decode_fill_replacement(replacement))
        missing = f"({ident} IS NULL OR system.main.isnan({ident}))"
        return [
            f"raw_type = str(df.types[df.columns.index({column!r})])",
            (
                f"df = df.set_alias('ow').project("
                f"f'* REPLACE (CASE WHEN {missing} THEN CAST({lit_sql} AS {{raw_type}}) "
                f"ELSE {ident} END AS {ident})')"
            ),
        ]

    if family in {"integer", "boolean", "date"}:
        lit_sql = _sql_literal(decode_fill_replacement(replacement))
        return [
            f"raw_type = str(df.types[df.columns.index({column!r})])",
            (
                f"df = df.set_alias('ow').project("
                f"f'* REPLACE (CASE WHEN {ident} IS NULL THEN CAST({lit_sql} AS {{raw_type}}) "
                f"ELSE {ident} END AS {ident})')"
            ),
        ]

    # Generic fallback when family wasn't recorded.
    _add_fill_literal_helper(script)
    return [f"df = fill_literal(df, {column!r}, {kind!r}, {fill_value_expr})"]


# ---------------------------------------------------------------------------
# Replace Matches
# ---------------------------------------------------------------------------


def _compile_replace_matches(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    has_custom_code: bool,
) -> list[str]:
    _add_run_query_helper(script, has_custom_code=has_custom_code)
    find_text = str(params["find"])
    match_case = bool(params["matchCase"])
    replacement = str(params["replacement"])
    whole_cell = bool(params["wholeCell"])
    row = params.get("row")
    columns = list(params["columns"])
    all_varchar = (
        row is None
        and find_text != ""
        and bool(columns)
        and all(_ref_family(ref)[0] == "string" and str(ref.get("rawType", "")).upper() == "VARCHAR" for ref in columns)
    )
    if all_varchar:
        replacements: list[str] = []
        for ref in columns:
            col = bound_column_name(ref, "replaceMatches")
            q = _quote_ident(col)
            if match_case and not whole_cell:
                expr = f"system.main.replace({q}, {_sql_literal(find_text)}, {_sql_literal(replacement)})"
            elif whole_cell and match_case:
                expr = f"CASE WHEN {q} = {_sql_literal(find_text)} THEN {_sql_literal(replacement)} ELSE {q} END"
            else:
                pattern = _open_wrangler_replace_pattern(find_text, match_case, False)
                if whole_cell:
                    expr = (
                        f"CASE WHEN system.main.regexp_full_match({q}, {_sql_literal(pattern)}) "
                        f"THEN {_sql_literal(replacement)} ELSE {q} END"
                    )
                else:
                    rw = _sql_literal(replacement.replace("\\", "\\\\"))
                    expr = (
                        f"CASE WHEN system.main.regexp_matches({q}, {_sql_literal(pattern)}) "
                        f"THEN system.main.regexp_replace({q}, {_sql_literal(pattern)}, {rw}, 'g') ELSE {q} END"
                    )
            replacements.append(f"{expr} AS {q}")
        query = f"SELECT * REPLACE ({', '.join(replacements)}) FROM ow"
        return [f"df = run_query(df, {query!r})"]

    _add_replace_matches_helper(script)
    lines: list[str] = []
    for ref in columns:
        col = bound_column_name(ref, "replaceMatches")
        family, _ = _ref_family(ref)
        pattern = _open_wrangler_replace_pattern(find_text, match_case, family == "datetime")
        lines.append(f"df = replace_matches(df, {col!r}, {pattern!r}, {replacement!r}, {whole_cell!r}, {row!r})")
    return lines


# ---------------------------------------------------------------------------
# Nested Helper Builders (Plain Names + One-Line Docstrings)
# ---------------------------------------------------------------------------


def _add_custom_code_capture_helpers(script: GeneratedScript) -> None:
    script.add_import("from contextlib import suppress")
    script.add_import("from uuid import uuid4")
    script.add_import("import duckdb")
    script.add_helper(
        "visible_relation",
        [
            "def visible_relation(relation):",
            '    """Exclude any private internal row-identity column before running user code."""',
            f"    hidden = next((c for c in relation.columns if c.startswith({INTERNAL_ROW_ID_PREFIX!r})), None)",
            "    if hidden is None: return relation",
            "    return relation.project('* EXCLUDE (\"' + hidden.replace('\"', '\"\"') + '\")')",
        ],
    )
    script.add_helper(
        "validate_capture",
        [
            "def validate_capture(relation):",
            '    """Validate that Custom Code returned at least one addressable non-reserved column."""',
            "    names = [str(n) for n in relation.columns]",
            "    if not names: raise ValueError('A transformation must leave at least one visible column.')",
            (
                f"    if any(n.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for n in names): "
                "raise ValueError('Column names beginning with the private row-identity prefix are reserved.')"
            ),
            (
                "    if len({n.casefold() for n in names}) != len(names): raise ValueError('DuckDB cannot safely "
                "address columns whose names differ only by case.')"
            ),
        ],
    )
    script.add_helper(
        "with_registered_relation",
        [
            "def with_registered_relation(conn, relation, action):",
            '    """Temporarily register a DuckDB relation on conn, run action(alias), and unregister."""',
            "    alias = 'ow_capture_' + uuid4().hex",
            "    try: conn.register(alias, relation)",
            "    except duckdb.InvalidInputException as error:",
            "        if 'created by another Connection' in str(error) or 'another database' in str(error):",
            (
                "            raise ValueError('The DuckDB result must use the supplied connection. Return a "
                "relation derived from df.') from error"
            ),
            "        raise",
            "    try: return action(alias)",
            "    finally:",
            "        with suppress(BaseException): conn.unregister(alias)",
        ],
    )
    script.add_helper(
        "materialize_relation",
        [
            "def materialize_relation(conn, relation, query):",
            '    """Evaluate a SQL query over relation on conn and return a materialized relation."""',
            "    def run(alias):",
            '        """Execute query over the registered relation alias."""',
            "        quoted = '\"' + alias.replace('\"', '\"\"') + '\"'",
            "        stripped = query.lstrip()",
            (
                "        sql = (f'WITH ow AS (SELECT * FROM {quoted}), ' + stripped[5:]) if stripped.upper()"
                ".startswith('WITH ') else f'WITH ow AS (SELECT * FROM {quoted}) ' + query"
            ),
            (
                "        return conn.sql(sql).materialize() if hasattr(relation, 'materialize') else "
                "conn.sql('SELECT * FROM (' + sql + ') AS captured WHERE ?::BOOLEAN', params=[True])"
            ),
            "    return with_registered_relation(conn, relation, run)",
        ],
    )


def _add_sql_query_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "run_sql_query",
        [
            "def run_sql_query(conn, frame, query):",
            '    """Run one read-only SQL query over frame exposed as the table df."""',
            f"    hidden = next((name for name in frame.columns if name.startswith({INTERNAL_ROW_ID_PREFIX!r})), None)",
            "    source = frame.sql_query()",
            "    if hidden is not None:",
            "        quoted = '\"' + hidden.replace('\"', '\"\"') + '\"'",
            '        source = f"SELECT * EXCLUDE ({quoted}) FROM ({source}) AS source"',
            '    return conn.sql(f"WITH df AS (\\n{source}\\n) SELECT * FROM (\\n{query}\\n) AS query_result")',
        ],
    )


def _add_validate_result_helper(script: GeneratedScript, *, has_custom_code: bool) -> None:
    if has_custom_code:
        script.add_helper(
            "validate_result",
            [
                "def validate_result(frame):",
                '    """Evaluate frame once so deferred SQL error checks surface immediately."""',
                "    cols = ', '.join('\"' + str(c).replace('\"', '\"\"') + '\"' for c in frame.columns)",
                "    def check(alias):",
                '        """Run a full-relation hash scan over alias."""',
                "        quoted = '\"' + alias.replace('\"', '\"\"') + '\"'",
                (
                    "        connection.sql(f'SELECT system.main.bit_xor(system.main.hash({cols})) FROM "
                    "{quoted}').limit(1).fetchall()"
                ),
                "    with_registered_relation(connection, frame, check)",
            ],
        )
    else:
        script.add_helper(
            "validate_result",
            [
                "def validate_result(frame):",
                '    """Evaluate frame once so deferred SQL error checks surface immediately."""',
                "    cols = ', '.join('\"' + str(c).replace('\"', '\"\"') + '\"' for c in frame.columns)",
                "    frame.aggregate(f'system.main.bit_xor(system.main.hash({cols}))').limit(1).fetchall()",
            ],
        )


def duckdb_run_query_source() -> str:
    """Return the standalone ``run_query`` helper source for direct DuckDB lifetime tests."""

    script = GeneratedScript()
    _add_run_query_helper(script, has_custom_code=False)
    return "\n".join([*script.imports, "", *script.helpers["run_query"]]) + "\n"


def _add_run_query_helper(script: GeneratedScript, *, has_custom_code: bool) -> None:
    script.add_import("from contextlib import suppress")
    script.add_import("from uuid import uuid4")
    prefix = [
        "def run_query(frame, query):",
        '    """Run a SQL query against frame as CTE ow without leaving temporary views behind."""',
        *(
            ["    if captured:", "        return materialize_relation(connection, frame, query)"]
            if has_custom_code
            else []
        ),
        "    stripped = query.lstrip()",
        (
            "    sql = ('WITH ow AS (' + frame.sql_query() + '), ' + stripped[5:]) "
            "if stripped.upper().startswith('WITH ') else ('WITH ow AS (' + frame.sql_query() + ') ' + query)"
        ),
        "    alias = 'ow_' + uuid4().hex",
        "    try:",
        "        return frame.query(alias, sql)",
        "    finally:",
        "        with suppress(BaseException):",
        "            frame.query(alias, 'DROP VIEW IF EXISTS temp.main.\"' + alias + '\"')",
    ]
    script.add_helper("run_query", prefix)


def _add_extract_struct_fields_helper(script: GeneratedScript) -> None:
    script.add_import("from duckdb import sqltype")
    script.add_helper(
        "extract_struct_fields",
        [
            "def extract_struct_fields(frame, column, fields):",
            '    """Extract direct scalar fields from a DuckDB Struct column."""',
            "    cols = [str(c) for c in frame.columns]",
            "    if column not in cols:",
            "        raise ValueError('Extract Struct Fields requires a current native Struct column.')",
            "    dtype = sqltype(str(frame.types[cols.index(column)]))",
            "    if dtype.id != 'struct':",
            "        raise ValueError('Extract Struct Fields requires a current native Struct column.')",
            "    selected = [item['field'] for item in fields]",
            "    outputs = [item['newColumn'] for item in fields]",
            "    if not 1 <= len(fields) <= 64 or len(set(selected)) != len(selected):",
            "        raise ValueError('Extract Struct Fields requires 1 to 64 distinct direct fields.')",
            "    keys = [name.casefold() for name in outputs]",
            "    if len(set(keys)) != len(keys) or set(keys).intersection(name.casefold() for name in cols):",
            "        raise ValueError('Extract Struct Fields would create duplicate DuckDB column names.')",
            (
                f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) "
                "for name in [column, *outputs]):"
            ),
            "        raise ValueError('Extract Struct Fields cannot address private row-identity columns.')",
            "    children = dict(dtype.children)",
            (
                "    allowed = {'tinyint', 'smallint', 'integer', 'bigint', 'hugeint', 'utinyint', 'usmallint', "
                "'uinteger', 'ubigint', 'uhugeint', 'float', 'double', 'decimal', 'varchar', 'enum', 'uuid', "
                "'boolean', 'date', 'timestamp', 'timestamp_s', 'timestamp_ms', 'timestamp_ns', 'timestamp with "
                "time zone', 'interval', 'blob', 'bit'}"
            ),
            "    for name in selected:",
            "        if name not in children:",
            "            raise ValueError('Extract Struct Fields requires exact current direct field names.')",
            "        if children[name].id not in allowed:",
            "            raise ValueError('Extract Struct Fields supports only native scalar fields.')",
            "    qcol = '\"' + column.replace('\"', '\"\"') + '\"'",
            "    projections = ['*']",
            "    for name, out in zip(selected, outputs, strict=True):",
            '        lit = "\'" + name.replace("\'", "\'\'") + "\'"',
            "        qout = '\"' + out.replace('\"', '\"\"') + '\"'",
            "        projections.append(f'system.main.struct_extract({qcol}, {lit}) AS {qout}')",
            "    return frame.set_alias('ow').project(', '.join(projections))",
        ],
    )


def _add_cast_scalar_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "cast_scalar",
        [
            "def cast_scalar(frame, column, target):",
            '    """Convert a DuckDB column to integer, float, or boolean with portable rules."""',
            "    ident = '\"' + column.replace('\"', '\"\"') + '\"'",
            "    raw = str(frame.types[frame.columns.index(column)]).upper()",
            "    native = {'integer': 'BIGINT', 'float': 'DOUBLE', 'boolean': 'BOOLEAN'}[target]",
            "    if raw in ('VARCHAR', 'UUID') or raw.startswith(('VARCHAR(', 'CHAR', 'ENUM(')):",
            "        ws = \"system.main.concat(' ', system.main.chr(9), system.main.chr(13), system.main.chr(10))\"",
            "        text = f'system.main.trim(CAST({ident} AS VARCHAR), {ws})'",
            "        if target == 'boolean':",
            (
                "            expr = f\"CASE WHEN system.main.regexp_full_match({text}, '[Tt][Rr][Uu][Ee]') THEN "
                "true WHEN system.main.regexp_full_match({text}, '[Ff][Aa][Ll][Ss][Ee]') THEN false END\""
            ),
            "        else:",
            (
                "            pat = '[+-]?[0-9]+' if target == 'integer' else "
                "r'[+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?'"
            ),
            (
                "            parsed = f\"try_cast(CASE WHEN system.main.regexp_full_match({text}, '{pat}') THEN "
                '{text} END AS {native})"'
            ),
            (
                "            expr = parsed if target == 'integer' else f'CASE WHEN system.main.isfinite({parsed}) "
                "THEN {parsed} END'"
            ),
            "    elif raw == 'BOOLEAN':",
            "        expr = f'CAST({ident} AS {native})'",
            (
                f"    elif raw in {_DUCKDB_INT_TYPES!r} or raw in ('FLOAT', 'DOUBLE', 'REAL') "
                "or raw.startswith('DECIMAL'):"
            ),
            "        if target == 'boolean':",
            (
                "            expr = f'CASE WHEN system.main.isnan({ident}) THEN NULL ELSE {ident} <> 0 END' if raw "
                "in ('FLOAT', 'DOUBLE', 'REAL') else f'{ident} <> 0'"
            ),
            f"        elif target == 'integer' and raw not in {_DUCKDB_INT_TYPES!r}:",
            "            expr = f'try_cast(system.main.trunc({ident}) AS BIGINT)'",
            "        else:",
            "            expr = f'try_cast({ident} AS {native})'",
            "    else:",
            "        raise ValueError('Convert type cannot turn values of this column type into the selected type.')",
            "    return frame.set_alias('ow').project(f'* REPLACE ({expr} AS {ident})')",
        ],
    )


def _add_round_exact_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_helper(
        "round_exact",
        [
            "def round_exact(value, raw_type, decimals):",
            '    """Build an exact half-even rounding SQL expression for integer or decimal columns."""',
            (
                "    int_types = [(p + n, b, u) for u, p in ((False, ''), (True, 'U')) for n, b in (('TINYINT', "
                "8), ('SMALLINT', 16), ('INTEGER', 32), ('BIGINT', 64), ('HUGEINT', 128))]"
            ),
            "    upper = raw_type.upper()",
            "    integer = next((item for item in int_types if item[0] == upper), None)",
            "    if integer is not None:",
            "        if decimals >= 0:",
            "            return value",
            "        if decimals <= -40:",
            "            return f'{value} * 0::{upper}'",
            "        _, bits, unsigned = integer",
            "        low = round(0 if unsigned else -(2 ** (bits - 1)), decimals)",
            "        high = round(2**bits - 1 if unsigned else 2 ** (bits - 1) - 1, decimals)",
            "        target = upper",
            "        for name, width, cand_u in int_types:",
            "            if cand_u != unsigned or width < bits:",
            "                continue",
            "            lo = 0 if unsigned else -(2 ** (width - 1))",
            "            hi = 2**width - 1 if unsigned else 2 ** (width - 1) - 1",
            "            if low >= lo and high <= hi:",
            "                target = name",
            "                break",
            "        precision, scale = 39, 0",
            "    else:",
            "        match = re.fullmatch(r'DECIMAL\\((\\d+),\\s*(\\d+)\\)', upper)",
            "        if match is None:",
            "            return None",
            "        precision, scale = map(int, match.groups())",
            "        if decimals >= scale:",
            "            return value",
            "        target = f'DECIMAL(38,{max(decimals, 0)})'",
            "    if decimals < -(precision - scale):",
            "        return f'CASE WHEN {value} IS NULL THEN NULL::{target} ELSE 0::{target} END'",
            "    places = scale - decimals",
            "    digits = f\"replace(ltrim(CAST({value} AS VARCHAR), '-'), '.', '')\"",
            (
                '    quotient = f"CAST(coalesce(nullif(left({digits}, greatest(length({digits}) - {places}, 0)), '
                "''), '0') AS BIGNUM)\""
            ),
            "    remainder = f\"lpad(right({digits}, {places}), {places}, '0')\"",
            "    half = '5' + '0' * (places - 1)",
            "    parity = f'CAST(right(CAST({quotient} AS VARCHAR), 1) AS INTEGER) % 2'",
            "    up = f\"({remainder} > '{half}' OR ({remainder} = '{half}' AND {parity} = 1))\"",
            (
                "    coeff = f\"(CAST(({quotient} + CAST({up} AS INTEGER)) AS VARCHAR) || repeat('0', "
                '{max(-decimals, 0)}))"'
            ),
            "    if decimals > 0:",
            "        padded = f\"lpad({coeff}, CAST(greatest(length({coeff}), {decimals + 1}) AS INTEGER), '0')\"",
            (
                "        coeff = f\"(left({padded}, length({padded}) - {decimals}) || '.' || right({padded}, "
                '{decimals}))"'
            ),
            "    res = f\"CAST((CASE WHEN {value} < 0 THEN '-' ELSE '' END) || {coeff} AS {target})\"",
            "    if target == 'UHUGEINT':",
            (
                '        return f"CASE WHEN {value} IS NULL THEN NULL::{target} WHEN CAST({coeff} AS BIGNUM) > '
                "CAST('{2**128 - 1}' AS BIGNUM) THEN error('Round result exceeds DuckDB UHUGEINT capacity.') ELSE "
                '{res} END"'
            ),
            "    return res",
        ],
    )


def _add_checked_integer_formula_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "checked_integer_formula",
        [
            "def checked_integer_formula(frame, left, right, operator, right_is_column, left_is_column=True):",
            '    """Guard integer arithmetic that DuckDB widens to DOUBLE against silent rounding."""',
            "    symbol = {'add': '+', 'subtract': '-', 'multiply': '*', 'modulo': '%'}[operator]",
            "    expression = f'({left} {symbol} {right})'",
            "    lref = 'ow.' + left if left_is_column else left",
            "    rref = 'ow.' + right if right_is_column else right",
            "    types = frame.set_alias('ow').project(f'{lref} AS l, {rref} AS r, {expression} AS actual').types",
            "    left_type, right_type, result_type = map(str, types)",
            f"    int_types = set({_DUCKDB_INT_TYPES!r})",
            "    bignum = operator in {'multiply', 'modulo'} and 'BIGNUM' in {left_type, right_type}",
            "    if bignum:",
            "        int_types.add('BIGNUM')",
            "    if left_type not in int_types or right_type not in int_types or result_type != 'DOUBLE':",
            "        return expression",
            "    def native(fn, *args):",
            '        """Format a system.main builtin call expression."""',
            "        return f'system.main.\"{fn}\"(' + ', '.join(args) + ')'",
            (
                "    query = f'WITH operands AS (SELECT l, r, (l {symbol} r) AS actual FROM (SELECT {lref} AS l, "
                "{rref} AS r) AS selected)'"
            ),
            "    rel, bounded = 'operands', []",
            "    mag_in, chk_in = {'l': 'l', 'r': 'r'}, {'l': 'l', 'r': 'r'}",
            "    if bignum:",
            "        checks = []",
            "        for k, rt in (('l', left_type), ('r', right_type)):",
            "            if rt == 'BIGNUM':",
            (
                "                rng = f\"{k} >= '-170141183460469231731687303715884105728'::BIGNUM AND {k} <= "
                "'170141183460469231731687303715884105727'::BIGNUM\""
            ),
            (
                "                checks.append(f'CASE WHEN {rng} THEN TRY_CAST(CAST({k} AS VARCHAR) AS HUGEINT) "
                "END AS {k}_checked')"
            ),
            "                chk_in[k] = f'{k}_checked'",
            "                bounded.append(f'{k}_checked IS NOT NULL')",
            "                mag_in[k] = f'coalesce({k}_checked, 0::HUGEINT)'",
            "        query += ', checked_inputs AS (SELECT *, ' + ', '.join(checks) + ' FROM operands)'",
            "        rel = 'checked_inputs'",
            "    if operator in {'add', 'subtract'}:",
            "        exact = native(symbol, 'CAST(l AS BIGNUM)', 'CAST(r AS BIGNUM)')",
            "        valid = f'CAST({exact} AS VARCHAR) = CAST(CAST(actual AS BIGNUM) AS VARCHAR)'",
            "    else:",
            "        def mag(k, rt):",
            '            """Return the unsigned 128-bit magnitude SQL expression for one operand."""',
            "            v = mag_in[k]",
            "            if rt.startswith('U'):",
            "                return f'CAST({v} AS UHUGEINT)'",
            "            pos = native('-', native('+', v, '1'))",
            "            uns = native('+', f'CAST({pos} AS UHUGEINT)', '1::UHUGEINT')",
            "            return f'CASE WHEN {v}<0 THEN {uns} ELSE CAST({v} AS UHUGEINT) END'",
            (
                "        query += f\", magnitudes AS (SELECT *, {mag('l', left_type)} AS lm, {mag('r', right_type)} "
                'AS rm FROM {rel})"'
            ),
            "        rel = 'magnitudes'",
            "        if operator == 'modulo':",
            "            rem = native('%', 'lm', native('nullif', 'rm', '0::UHUGEINT'))",
            "            neg = native('-', f'CAST({rem} AS BIGNUM)')",
            "            exact = f\"CASE WHEN {mag_in['l']}<0 THEN {neg} ELSE CAST({rem} AS BIGNUM) END\"",
            "            valid = f'CAST(({exact}) AS VARCHAR) = CAST(CAST(actual AS BIGNUM) AS VARCHAR)'",
            "        else:",
            "            def tz(v):",
            '                """Count trailing zero bits in a positive UHUGEINT expression."""',
            "                mask = native('>>', native('xor', v, native('-', v, '1::UHUGEINT')), '1::UHUGEINT')",
            "                return f\"CAST({native('bit_count', f'CAST({mask} AS HUGEINT)')} AS UHUGEINT)\"",
            "            lo_odd, ro_odd = native('>>', 'lm', tz('lm')), native('>>', 'rm', tz('rm'))",
            (
                "            query += f', odd_factors AS (SELECT *, CASE WHEN lm=0 THEN 0::UHUGEINT ELSE {lo_odd} "
                "END AS lo, CASE WHEN rm=0 THEN 0::UHUGEINT ELSE {ro_odd} END AS ro FROM magnitudes)'"
            ),
            "            rel = 'odd_factors'",
            "            bound = native('//', '9007199254740991::UHUGEINT', 'ro')",
            "            cap = f'CASE WHEN lm=0 OR rm=0 THEN true ELSE lo <= {bound} END'",
            "            prod = native('*', 'CAST(l AS DOUBLE)', 'CAST(r AS DOUBLE)')",
            "            valid = f'({cap}) AND actual = {prod}'",
            "    if operator != 'multiply':",
            "        valid = f'(actual = CAST(CAST(actual AS BIGNUM) AS DOUBLE)) AND ({valid})'",
            "    bypass = 'l IS NULL OR r IS NULL' + (f\" OR {chk_in['r']}=0\" if operator == 'modulo' else '')",
            "    refusal = native('error', \"'The integer Formula result is not exact.'\")",
            "    if bignum:",
            (
                "        ident_ok = f\"{chk_in['l']}=0 OR {chk_in['r']}=0\" if operator == 'multiply' else "
                "f\"{chk_in['r']} IN (-1, 1)\""
            ),
            "        in_rng = ' AND '.join(bounded)",
            "        valid = f'CASE WHEN {in_rng} THEN ({valid}) ELSE ({ident_ok}) AND actual=0 END'",
            (
                "        unavail = native('error', \"'BIGNUM Formula exactness is unavailable outside "
                "the signed 128-bit operand range.'\")"
            ),
            "        refusal = f'CASE WHEN {in_rng} THEN {refusal} ELSE {unavail} END'",
            (
                "    return f'({query} SELECT CASE WHEN {bypass} THEN actual WHEN ({valid}) THEN actual ELSE "
                "{refusal} END FROM {rel})'"
            ),
        ],
    )


def _add_slice_rows_helper(script: GeneratedScript) -> None:
    script.add_import("import math")
    script.add_helper(
        "slice_rows",
        [
            "def slice_rows(frame, mode, count=None, percentage=None, seed=None, stratify_column=None):",
            '    """Keep the first or last rows, or a deterministic seeded random sample."""',
            "    if mode == 'first':",
            "        return frame.limit(int(count))",
            "    used = {name.casefold() for name in frame.columns}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary column name."""',
            "        candidate = base",
            "        while candidate.casefold() in used:",
            "            candidate += '_'",
            "        used.add(candidate.casefold())",
            "        return candidate",
            "    size = int(frame.aggregate('count(*)').fetchall()[0][0])",
            "    if mode == 'last':",
            "        offset = max(0, size - int(count))",
            "        return frame.limit(size - offset, offset)",
            "    if count is not None:",
            "        target = min(int(count), size)",
            "    else:",
            "        target = min(size, math.ceil(size * percentage / 100))",
            "    if target <= 0:",
            "        return frame.filter('FALSE')",
            "    if target >= size:",
            "        return frame",
            "    pos = unique('__ow_slice_pos')",
            "    qpos = '\"' + pos.replace('\"', '\"\"') + '\"'",
            "    seed = int(seed)",
            "    indexed = frame.project(f'*, row_number() OVER () AS {qpos}')",
            "    x_sql = f'((((CAST({qpos} AS BIGINT) + {seed}) % 94906249) * 48271) % 94906249)'",
            "    key_sql = f'(({x_sql} * {x_sql}) % 94906249)'",
            "    if stratify_column is None:",
            "        key = unique('__ow_slice_key')",
            "        qkey = '\"' + key.replace('\"', '\"\"') + '\"'",
            "        keyed = indexed.project(f'*, {key_sql} AS {qkey}')",
            "        return (keyed.order(f'{qkey}, {qpos}').limit(target).order(qpos)"
            ".project(f'* EXCLUDE ({qkey}, {qpos})'))",
            "    qstrat = '\"' + stratify_column.replace('\"', '\"\"') + '\"'",
            "    groups_sql = f'{qstrat} AS group_value, count(*) AS group_size, min({qpos}) AS first_pos'",
            "    groups = indexed.aggregate(groups_sql, qstrat).fetchall()",
            "    sizes = [int(row[1]) for row in groups]",
            "    firsts = [int(row[2]) for row in groups]",
            "    quotas = [0] * len(sizes)",
            "    remainders = [0] * len(sizes)",
            "    assigned = 0",
            "    for group, group_size in enumerate(sizes):",
            "        share = target * group_size",
            "        quotas[group] = share // size",
            "        remainders[group] = share % size",
            "        assigned += quotas[group]",
            "    order = sorted(range(len(sizes)), key=lambda group: (-remainders[group], firsts[group]))",
            "    for group in order[: target - assigned]:",
            "        quotas[group] += 1",
            "    clauses = ' '.join("
            "f'WHEN {qstrat} IS NOT DISTINCT FROM {sql_literal(row[0])} THEN {int(quota)}' "
            "for row, quota in zip(groups, quotas))",
            "    rank = unique('__ow_slice_rank')",
            "    qrank = '\"' + rank.replace('\"', '\"\"') + '\"'",
            "    ranked = indexed.project("
            "f'*, row_number() OVER (PARTITION BY {qstrat} ORDER BY {key_sql}, {qpos}) AS {qrank}')",
            "    return (ranked.filter(f'{qrank} <= CASE {clauses} ELSE 0 END').order(qpos)"
            ".project(f'* EXCLUDE ({qpos}, {qrank})'))",
        ],
    )


def _add_group_by_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "group_and_aggregate",
        [
            "def group_and_aggregate(frame, keys, aggregations):",
            '    """Group rows in first-seen key order and compute checked aggregations."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    types = {str(n): str(t).upper() for n, t in zip(frame.columns, frame.types, strict=True)}",
            "    order_col = 'group_order'",
            "    while order_col.casefold() in {c.casefold() for c in frame.columns}:",
            "        order_col += '_'",
            "    qorder = ident(order_col)",
            "    def clean(name):",
            '        """Normalize float NaN to SQL NULL for grouping and aggregations."""',
            "        q = ident(name)",
            (
                "        return f'CASE WHEN {q} IS NOT NULL AND NOT system.main.isnan({q}) THEN {q} ELSE NULL END' "
                "if types[name] in ('FLOAT', 'DOUBLE', 'REAL') else q"
            ),
            "    key_exprs = [clean(k) for k in keys]",
            "    projs = [f'{e} AS {ident(k)}' for e, k in zip(key_exprs, keys, strict=True)]",
            f"    lim = '{_PORTABLE_INTEGER_MAX}'",
            "    for agg in aggregations:",
            "        col, op, alias = agg['column'], agg['operation'], ident(agg['alias'])",
            "        val, rt = clean(col), types[col]",
            "        if op == 'sum':",
            f"            if rt in {_DUCKDB_INT_TYPES!r}:",
            "                tot = f'coalesce(sum(CAST({val} AS BIGNUM)), 0::BIGNUM)'",
            (
                '                expr = f"CAST(CASE WHEN ({tot}) IS NULL THEN NULL WHEN ({tot}) BETWEEN '
                "'-{lim}'::BIGNUM AND '{lim}'::BIGNUM THEN CAST(({tot}) AS VARCHAR) ELSE error('Integer "
                "result exceeds the portable 38-digit envelope.') END AS HUGEINT)\""
            ),
            "            else:",
            "                expr = f'coalesce(sum({val}), 0)'",
            "        elif op == 'mean':",
            "            expr = f'avg({val})'",
            "        elif op in {'min', 'max'}:",
            "            expr = f'{op}({val})'",
            "        elif op == 'median':",
            "            expr = f'CAST(median({val}) AS DOUBLE)' if rt.startswith('DECIMAL') else f'median({val})'",
            "        elif op == 'count':",
            "            expr = f'count({val})'",
            "        elif op == 'nUnique':",
            "            expr = f'count(DISTINCT {val})'",
            "        else:",
            "            direction = 'ASC' if op == 'first' else 'DESC'",
            "            expr = f'first({val} ORDER BY {qorder} {direction}) FILTER (WHERE {val} IS NOT NULL)'",
            "        projs.append(f'{expr} AS {alias}')",
            "    projs.append(f'min({qorder}) AS {qorder}')",
            (
                "    return frame.project(f'*, row_number() OVER () AS {qorder}').aggregate(', '.join(projs), ', "
                "'.join(key_exprs)).order(qorder).project(f'* EXCLUDE ({qorder})')"
            ),
        ],
    )


def _add_decimal_at_scale_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_import("from decimal import Decimal, InvalidOperation, localcontext")
    script.add_helper(
        "decimal_at_scale",
        [
            "def decimal_at_scale(value, raw_type):",
            '    """Validate and quantize a Decimal replacement to match a DuckDB DECIMAL column."""',
            "    match = re.fullmatch(r'DECIMAL\\((\\d+),\\s*(\\d+)\\)', raw_type.strip(), re.IGNORECASE)",
            "    if match is None:",
            "        raise ValueError('DuckDB decimal type has no portable precision and scale: ' + raw_type)",
            "    precision, scale = int(match.group(1)), int(match.group(2))",
            "    if not value.is_finite() or precision < 1 or scale < 0 or scale > precision:",
            "        raise ValueError(f'The replacement value does not fit DECIMAL({precision}, {scale}).')",
            "    quantum = Decimal((0, (1,), -scale))",
            "    try:",
            "        with localcontext() as ctx:",
            "            ctx.prec = max(80, precision + scale + 4, len(value.as_tuple().digits) + scale + 4)",
            "            norm = value.quantize(quantum)",
            "    except InvalidOperation as error:",
            "        raise ValueError(f'The replacement value does not fit DECIMAL({precision}, {scale}).') from error",
            "    if norm != value:",
            (
                "        raise ValueError(f'The replacement value cannot be represented exactly at decimal scale "
                "{scale}.')"
            ),
            "    if norm != 0 and norm.adjusted() >= precision - scale:",
            "        raise ValueError(f'The replacement value does not fit DECIMAL({precision}, {scale}).')",
            "    return norm",
        ],
    )


def _add_stable_float_mean_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_mean",
        [
            "def fill_mean(frame, column):",
            '    """Fill missing float values with a scaling-safe mean."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    if raw.upper() not in ('FLOAT', 'DOUBLE', 'REAL'):",
            "        raise ValueError('Mean fill requires a floating-point column.')",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))'",
            "    missing = f'NOT ({valid})'",
            "    if int(frame.aggregate(f'count(*) FILTER (WHERE {missing})').limit(1).fetchall()[0][0]) == 0:",
            "        return frame",
            "    stats = frame.aggregate(",
            "        f\"count(*) FILTER (WHERE {valid} AND {q} = CAST('Infinity' AS DOUBLE)), \"",
            "        f\"count(*) FILTER (WHERE {valid} AND {q} = CAST('-Infinity' AS DOUBLE)), \"",
            "        f'max(abs({q})) FILTER (WHERE {valid} AND isfinite({q}))'",
            "    ).limit(1).fetchall()[0]",
            "    has_pos, has_neg = int(stats[0]) > 0, int(stats[1]) > 0",
            "    if has_pos and has_neg:",
            (
                "        raise ValueError('Cannot fill with the mean because positive and negative infinity make "
                "it undefined.')"
            ),
            "    if has_pos:",
            "        lit = \"CAST('Infinity' AS DOUBLE)\"",
            "    elif has_neg:",
            "        lit = \"CAST('-Infinity' AS DOUBLE)\"",
            "    else:",
            "        scale = stats[2]",
            "        if scale is None:",
            (
                "            raise ValueError('Cannot fill with the mean because the selected column has no "
                "present numeric values.')"
            ),
            "        scale = float(scale)",
            "        if scale == 0:",
            "            mean = 0.0",
            "        else:",
            (
                "            scaled = float(frame.aggregate(f'avg({q} / {scale!r}) FILTER (WHERE {valid} AND "
                "isfinite({q}))').limit(1).fetchall()[0][0])"
            ),
            "            mean = max(-1.0, min(1.0, scaled)) * scale",
            "        lit = repr(mean)",
            (
                "    return frame.set_alias('ow').project(f'* REPLACE (CASE WHEN {missing} THEN CAST({lit} AS "
                "{raw}) ELSE {q} END AS {q})')"
            ),
        ],
    )


def _add_most_frequent_helper(script: GeneratedScript) -> None:
    _add_sql_literal_helper(script)
    script.add_helper(
        "fill_most_frequent",
        [
            "def fill_most_frequent(frame, column):",
            '    """Fill missing values with the unique most common non-missing value."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            (
                "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if raw.upper() in ('FLOAT', "
                "'DOUBLE', 'REAL') else f'{q} IS NOT NULL'"
            ),
            "    missing = f'NOT ({valid})'",
            "    if int(frame.aggregate(f'count(*) FILTER (WHERE {missing})').limit(1).fetchall()[0][0]) == 0:",
            "        return frame",
            "    used = {c.casefold() for c in frame.columns}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return '\"' + cand + '\"'",
            (
                "    val_c, cnt_c, win_c, tie_c = unique('fill_val'), unique('fill_cnt'), unique('fill_win'), "
                "unique('fill_ties')"
            ),
            (
                "    res = run_query(frame, f'WITH counts AS (SELECT {q} AS {val_c}, count(*) AS {cnt_c} FROM ow "
                "WHERE {valid} GROUP BY {q}), winners AS (SELECT {val_c} FROM counts WHERE {cnt_c} = (SELECT "
                "max({cnt_c}) FROM counts)) SELECT any_value({val_c}) AS {win_c}, count(*) AS {tie_c} FROM "
                "winners').limit(1).fetchall()[0]"
            ),
            "    winner, ties = res[0], int(res[1])",
            "    if ties == 0:",
            "        raise ValueError('This column has no non-missing values. Choose a specific value.')",
            "    if ties != 1:",
            (
                "        raise ValueError(f'This column has no single most common value: {ties} values are tied. "
                "Choose a specific value.')"
            ),
            "    lit = sql_literal(winner)",
            (
                "    return frame.set_alias('ow').project(f'* REPLACE (CASE WHEN {missing} THEN CAST({lit} AS "
                "{raw}) ELSE {q} END AS {q})')"
            ),
        ],
    )


def _add_fill_median_helper(script: GeneratedScript, family: str | None) -> None:
    if family in {"decimal", None}:
        script.add_import("from decimal import Decimal, localcontext")
        _add_decimal_at_scale_helper(script)
    script.add_import("import math")
    script.add_helper(
        "fill_median",
        [
            "def fill_median(frame, column):",
            '    """Fill missing numeric values with the exact or floating-point median."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    upper = raw.upper()",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            "    is_float = upper in ('FLOAT', 'DOUBLE', 'REAL')",
            "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if is_float else f'{q} IS NOT NULL'",
            "    missing = f'NOT ({valid})'",
            "    if is_float:",
            "        med = frame.aggregate(f'median({q}) FILTER (WHERE {valid})').limit(1).fetchall()[0][0]",
            "        if med is None or (isinstance(med, float) and math.isnan(med)):",
            (
                "            raise ValueError('Cannot fill with the median because the selected column has no "
                "present numeric values.')"
            ),
            (
                "        lit = \"CAST('Infinity' AS DOUBLE)\" if math.isinf(med) and med > 0 else \"CAST('-Infinity' "
                'AS DOUBLE)" if math.isinf(med) else repr(med)'
            ),
            "    else:",
            "        cnt = int(frame.aggregate(f'count(*) FILTER (WHERE {valid})').limit(1).fetchall()[0][0])",
            "        if cnt == 0:",
            (
                "            raise ValueError('Cannot fill with the median because the selected column has no "
                "present numeric values.')"
            ),
            "        offset, limit = (cnt - 1) // 2, (2 if cnt % 2 == 0 else 1)",
            "        mid = frame.filter(valid).project(q).order(q).limit(limit, offset=offset).fetchall()",
            "        lo, hi = mid[0][0], mid[-1][0]",
            f"        if upper in {_DUCKDB_INT_TYPES!r}:",
            "            total = int(lo) + int(hi)",
            "            if total % 2:",
            (
                "                raise ValueError('The integer median is fractional. Cast the column to float or "
                "decimal before filling missing values.')"
            ),
            "            lit = str(total // 2)",
            *(
                [
                    "        elif upper.startswith('DECIMAL'):",
                    "            with localcontext() as ctx:",
                    "                ctx.prec = max(80, len(lo.as_tuple().digits) + len(hi.as_tuple().digits) + 20)",
                    "                med = decimal_at_scale((lo + hi) / Decimal(2), raw)",
                    (
                        "            lit = f\"CAST('{format(med, 'f')}' AS DECIMAL(38, "
                        '{max(-med.as_tuple().exponent, 0)}))"'
                    ),
                ]
                if family in {"decimal", None}
                else []
            ),
            "        else:",
            "            raise ValueError('Cannot calculate a numeric median for DuckDB type ' + raw + '.')",
            (
                "    return frame.set_alias('ow').project(f'* REPLACE (CASE WHEN {missing} THEN CAST({lit} AS "
                "{raw}) ELSE {q} END AS {q})')"
            ),
        ],
    )


def _add_fill_literal_helper(script: GeneratedScript) -> None:
    script.add_import("from decimal import Decimal")
    _add_decimal_at_scale_helper(script)
    _add_sql_literal_helper(script)
    script.add_helper(
        "fill_literal",
        [
            "def fill_literal(frame, column, kind, value):",
            '    """Fill missing values with a typed literal matching the column dtype."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    lower = raw.lower()",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            (
                "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if lower in ('float', 'double', "
                "'real') else f'{q} IS NOT NULL'"
            ),
            "    missing = f'NOT ({valid})'",
            "    if lower.startswith('decimal'):",
            "        value = decimal_at_scale(Decimal(value), raw)",
            "    elif kind == 'datetime':",
            "        col_aware = 'time zone' in lower or 'timestamptz' in lower",
            "        if (value.tzinfo is not None and value.utcoffset() is not None) != col_aware:",
            (
                "            raise ValueError('The replacement datetime must be ' + ('timezone-aware' if col_aware "
                "else 'timezone-naive') + ' to match the selected column.')"
            ),
            (
                "    if kind == 'string' and int(frame.aggregate(f'count(*) FILTER (WHERE "
                "{missing})').limit(1).fetchall()[0][0]) == 0:"
            ),
            "        return frame",
            (
                "    lit = f\"CAST('{format(value, 'f')}' AS DECIMAL(38, {max(-value.as_tuple().exponent, 0)}))\" if "
                "isinstance(value, Decimal) else sql_literal(value)"
            ),
            "    if lower in ('null', 'sqlnull'):",
            "        expr = f'CASE WHEN {q} IS NULL THEN {lit} ELSE {q} END'",
            "    elif kind == 'string':",
            "        expr = f'CASE WHEN {missing} THEN CAST({lit} AS VARCHAR) ELSE CAST({q} AS VARCHAR) END'",
            "    else:",
            "        expr = f'CASE WHEN {missing} THEN CAST({lit} AS {raw}) ELSE {q} END'",
            "    return frame.set_alias('ow').project(f'* REPLACE ({expr} AS {q})')",
        ],
    )


def _add_sql_literal_helper(script: GeneratedScript) -> None:
    script.add_import("import math")
    script.add_import("from datetime import date, datetime, timedelta")
    script.add_import("from decimal import Decimal")
    script.add_helper(
        "sql_literal",
        [
            "def sql_literal(value):",
            '    """Format a Python scalar as a DuckDB SQL literal."""',
            "    if value is None:",
            "        return 'NULL'",
            "    if isinstance(value, bool):",
            "        return 'TRUE' if value else 'FALSE'",
            "    if isinstance(value, int):",
            "        return str(value)",
            "    if isinstance(value, float):",
            "        if math.isnan(value):",
            "            return \"CAST('NaN' AS DOUBLE)\"",
            "        if math.isinf(value):",
            "            return \"CAST('-Infinity' AS DOUBLE)\" if value < 0 else \"CAST('Infinity' AS DOUBLE)\"",
            "        return repr(value)",
            "    if isinstance(value, Decimal):",
            "        return str(value)",
            "    if isinstance(value, datetime):",
            (
                "        kind = 'TIMESTAMPTZ' if value.tzinfo is not None and value.utcoffset() is not None else "
                "'TIMESTAMP'"
            ),
            "        return kind + ' ' + sql_literal(value.isoformat(sep=' '))",
            "    if isinstance(value, date):",
            "        return 'DATE ' + sql_literal(value.isoformat())",
            "    if isinstance(value, timedelta):",
            "        us = ((value.days * 86400) + value.seconds) * 1000000 + value.microseconds",
            "        sign = '-' if us < 0 else ''",
            "        sec, rem = divmod(abs(us), 1000000)",
            "        frac = ('.' + str(rem).rjust(6, '0').rstrip('0')) if rem else ''",
            "        return 'INTERVAL ' + sql_literal(f'{sign}{sec}{frac} seconds')",
            "    if isinstance(value, bytes):",
            "        return 'system.main.from_hex(' + sql_literal(value.hex()) + ')'",
            "    text = str(value)",
            "    if '\\0' in text:",
            "        return \"system.main.decode(system.main.from_hex('\" + text.encode('utf-8').hex() + \"'))\"",
            '    return "\'" + text.replace("\'", "\'\'") + "\'"',
        ],
    )


def _add_fill_from_columns_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_from_columns",
        [
            "def fill_from_columns(frame, target, fallbacks):",
            '    """Fill missing values in target from compatible fallback columns in order."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def valid(name, rt):",
            '        """Return the non-missing SQL predicate for one column."""',
            "        q = ident(name)",
            (
                "        return f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if rt.lower() in ('float', "
                "'double', 'real') else f'{q} IS NOT NULL'"
            ),
            "    types = {str(n): str(t) for n, t in zip(frame.columns, frame.types, strict=True)}",
            "    target_type = types[target]",
            "    lowered = target_type.lower()",
            "    fb_types = [types[c] for c in fallbacks]",
            "    output_type = target_type",
            (
                "    if any(tok in lowered for tok in ('varchar', 'char', 'enum', 'uuid')) and any(rt != "
                "target_type for rt in fb_types):"
            ),
            "        rem = f'NOT ({valid(target, target_type)})'",
            "        preds = []",
            "        for fb, rt in zip(fallbacks, fb_types, strict=True):",
            "            v = valid(fb, rt)",
            "            if rt != target_type:",
            "                preds.append(f'(({rem}) AND ({v}) AND try_cast({ident(fb)} AS {target_type}) IS NULL)')",
            "            rem = f'({rem}) AND NOT ({v})'",
            (
                "        if preds and bool(run_query(frame, 'SELECT coalesce(bool_or(' + ' OR '.join(preds) + '), "
                "FALSE) FROM ow').limit(1).fetchall()[0][0]):"
            ),
            "            output_type = 'VARCHAR'",
            "    if lowered in ('float', 'real') and any(rt.lower() == 'double' for rt in fb_types):",
            (
                "        raise ValueError('A DOUBLE fallback cannot be represented exactly in a FLOAT target. "
                "Convert the target column to DOUBLE first.')"
            ),
            (
                "    if (lowered.startswith('decimal') or 'timestamp' in lowered) and any(rt != target_type for rt "
                "in fb_types):"
            ),
            "        fam = 'decimal' if lowered.startswith('decimal') else 'datetime'",
            (
                "        raise ValueError(f'DuckDB {fam} fallback columns must use the exact target type "
                "{target_type}. Convert the columns to one exact type before filling.')"
            ),
            "    qt = ident(target)",
            "    tmiss = f'NOT ({valid(target, target_type)})'",
            "    rem, fb_exprs = tmiss, []",
            "    for fb, rt in zip(fallbacks, fb_types, strict=True):",
            "        v = valid(fb, rt)",
            (
                "        fb_exprs.append(f'CASE WHEN ({rem}) AND ({v}) THEN CAST({ident(fb)} AS {output_type}) "
                "ELSE NULL::{output_type} END')"
            ),
            "        rem = f'({rem}) AND NOT ({v})'",
            "    fb_val = 'coalesce(' + ', '.join(fb_exprs) + ')'",
            (
                "    expr = f'CASE WHEN {tmiss} AND ({fb_val}) IS NOT NULL THEN {fb_val} ELSE CAST({qt} AS "
                "{output_type}) END'"
            ),
            "    return frame.set_alias('ow').project(f'* REPLACE ({expr} AS {qt})')",
        ],
    )


def _add_fill_directional_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_directional",
        [
            "def fill_directional(frame, target, order_rules, direction, max_gap):",
            '    """Fill complete missing runs forward or backward in an explicit row order."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    used = {c.casefold() for c in cols}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return cand",
            "    def valid(name):",
            '        """Return the non-missing SQL predicate for one column."""',
            "        q = ident(name)",
            (
                "        return f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if types[name].lower() in "
                "('float', 'double', 'real') else f'{q} IS NOT NULL'"
            ),
            (
                "    orig, calc, prev, nxt, tot, cand = [unique(b) for b in ('dir_orig', 'dir_calc', 'dir_prev', "
                "'dir_next', 'dir_tot', 'dir_cand')]"
            ),
            "    qo, qc, qp, qn, qt, qd = map(ident, (orig, calc, prev, nxt, tot, cand))",
            "    qtarget, tv = ident(target), valid(target)",
            "    order_parts = []",
            "    for r in order_rules:",
            "        col = r['column']",
            (
                "        expr = f'CASE WHEN {valid(col)} THEN {ident(col)} ELSE NULL END' if types[col].lower() in "
                "('float', 'double', 'real') else ident(col)"
            ),
            "        order_parts.append(f\"{expr} {r['direction'].upper()} NULLS {r['nulls'].upper()}\")",
            "    calc_order = ', '.join(order_parts) + f', {qo}'",
            "    present = f'CASE WHEN {tv} THEN {qtarget} ELSE NULL END'",
            (
                "    cand_expr = f'last_value({present} IGNORE NULLS) OVER (ORDER BY {qc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND CURRENT ROW)' if direction == 'forward' else f'first_value({present} IGNORE NULLS) "
                "OVER (ORDER BY {qc} ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)'"
            ),
            "    eligible = f'NOT ({tv}) AND {qd} IS NOT NULL'",
            "    gap_win, temps = '', [orig, calc, cand]",
            "    if max_gap is not None:",
            "        eligible += f' AND (coalesce({qn}, {qt} + 1) - coalesce({qp}, 0) - 1) <= {int(max_gap)}'",
            (
                "        gap_win = f'max(CASE WHEN {tv} THEN {qc} END) OVER (ORDER BY {qc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND CURRENT ROW) AS {qp}, min(CASE WHEN {tv} THEN {qc} END) OVER (ORDER BY {qc} DESC "
                "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {qn}, count(*) OVER () AS {qt}, '"
            ),
            "        temps += [prev, nxt, tot]",
            "    rep = f'CASE WHEN {eligible} THEN {qd} ELSE {qtarget} END'",
            "    excl = ', '.join(ident(t) for t in temps)",
            (
                "    return run_query(frame, f'WITH numbered AS (SELECT *, row_number() OVER () AS {qo} FROM ow), "
                "ordered AS (SELECT *, row_number() OVER (ORDER BY {calc_order}) AS {qc} FROM numbered), context "
                "AS (SELECT *, {gap_win}{cand_expr} AS {qd} FROM ordered) SELECT * EXCLUDE ({excl}) REPLACE ({rep} "
                "AS {qtarget}) FROM context ORDER BY {qo}')"
            ),
        ],
    )


def _add_fill_grouped_statistic_helper(script: GeneratedScript, statistic: str) -> None:
    name = f"fill_grouped_{statistic.lower()}"
    prelude = [
        f"def {name}(frame, target, keys):",
        f'    """Fill missing values with the per-group {statistic}."""',
        "    def ident(name):",
        '        """Quote a DuckDB SQL identifier."""',
        "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
        "    cols = [str(c) for c in frame.columns]",
        "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
        "    used = {c.casefold() for c in cols}",
        "    def unique(base):",
        '        """Return a case-insensitively unique temporary name."""',
        "        cand = base",
        "        while cand.casefold() in used:",
        "            cand += '_'",
        "        used.add(cand.casefold())",
        "        return cand",
        "    def valid(col):",
        '        """Return the non-missing SQL predicate for one column."""',
        "        q = ident(col)",
        (
            "        return f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if types[col].lower() in ('float', "
            "'double', 'real') else f'{q} IS NOT NULL'"
        ),
        "    def group_val(col):",
        '        """Encode text values as raw bytes so grouping stays case-sensitive."""',
        "        rt = types[col].strip().lower()",
        "        q = ident(col)",
        "        return f'encode({q})' if rt in ('varchar', 'char') or rt.startswith(('varchar(', 'char(')) else q",
        "    target_type, qtarget, tv = types[target], ident(target), valid(target)",
        "    tmiss = f'NOT ({tv})'",
        "    orig = unique('grp_orig')",
        "    key_names = [unique(f'grp_key_{i}') for i in range(len(keys))]",
        "    fill_name = unique('grp_fill')",
        "    qo, qf = ident(orig), ident(fill_name)",
        (
            "    kexprs = [f'CASE WHEN {valid(k)} THEN {group_val(k)} ELSE NULL END AS {ident(kn)}' for k, kn in "
            "zip(keys, key_names, strict=True)]"
        ),
        "    nkeys = ', '.join(ident(kn) for kn in key_names)",
        "    norm = f'normalized AS (SELECT *, row_number() OVER () AS {qo}, ' + ', '.join(kexprs) + ' FROM ow)'",
    ]
    if statistic == "mostFrequent":
        body = [
            (
                "    vc, tc, cc, mc, tiec = [ident(unique(b)) for b in ('grp_val', 'grp_tok', 'grp_cnt', "
                "'grp_max', 'grp_ties')]"
            ),
            "    gt = group_val(target)",
            (
                "    summary = f'counts AS (SELECT {nkeys}, {gt} AS {tc}, any_value({qtarget}) AS {vc}, count(*) "
                "AS {cc} FROM normalized WHERE {tv} GROUP BY {nkeys}, {gt}), ranked AS (SELECT *, max({cc}) OVER "
                "(PARTITION BY {nkeys}) AS {mc} FROM counts), summary AS (SELECT {nkeys}, count(*) FILTER (WHERE "
                "{cc} = {mc}) AS {tiec}, CASE WHEN {tiec} = 1 THEN any_value({vc}) FILTER (WHERE {cc} = {mc}) ELSE "
                "NULL END AS {qf} FROM ranked GROUP BY {nkeys})'"
            ),
        ]
    elif statistic == "mean":
        body = [
            "    pc, nc, sc, scc = [ident(unique(b)) for b in ('grp_pos', 'grp_neg', 'grp_scale', 'grp_scaled')]",
            (
                '    summary = f"annotated AS (SELECT *, count(*) FILTER (WHERE {tv} AND {qtarget} = '
                "CAST('Infinity' AS DOUBLE)) OVER (PARTITION BY {nkeys}) AS {pc}, count(*) FILTER (WHERE {tv} AND "
                "{qtarget} = CAST('-Infinity' AS DOUBLE)) OVER (PARTITION BY {nkeys}) AS {nc}, max(abs({qtarget})) "
                "FILTER (WHERE {tv} AND isfinite({qtarget})) OVER (PARTITION BY {nkeys}) AS {sc} FROM normalized), "
                "scaled_rows AS (SELECT *, avg({qtarget} / nullif({sc}, 0)) FILTER (WHERE {tv} AND "
                "isfinite({qtarget})) OVER (PARTITION BY {nkeys}) AS {scc} FROM annotated), summary AS (SELECT "
                "DISTINCT {nkeys}, CASE WHEN {pc} > 0 AND {nc} > 0 THEN NULL WHEN {pc} > 0 THEN CAST('Infinity' AS "
                "DOUBLE) WHEN {nc} > 0 THEN CAST('-Infinity' AS DOUBLE) WHEN {sc} IS NULL THEN NULL WHEN {sc} = 0 "
                'THEN 0.0 ELSE greatest(-1.0, least(1.0, {scc})) * {sc} END AS {qf} FROM scaled_rows)"'
            ),
        ]
    else:
        body = [
            "    lc, uc, msc = [ident(unique(b)) for b in ('grp_lo', 'grp_hi', 'grp_miss')]",
            "    lo_agg = f'quantile_disc({qtarget}, 0.5 ORDER BY {qtarget}) FILTER (WHERE {tv})'",
            "    hi_agg = f'quantile_disc({qtarget}, 0.5 ORDER BY {qtarget} DESC) FILTER (WHERE {tv})'",
            f"    if target_type.upper() in {_DUCKDB_INT_TYPES!r}:",
            "        fexpr = f'CAST(({lc} // 2) + ({uc} // 2) + (({lc} % 2 + {uc} % 2) // 2) AS {target_type})'",
            "        invalid = f'{msc} > 0 AND (({lc} % 2 + {uc} % 2) % 2) <> 0'",
            "        label = 'integer'",
            "    elif target_type.lower().startswith('decimal'):",
            "        fexpr = f'median({qtarget}) FILTER (WHERE {tv})'",
            "        invalid = f'{msc} > 0 AND {qf} IS NOT NULL AND ({qf} - {lc}) <> ({uc} - {qf})'",
            "        label = 'decimal'",
            "    else:",
            "        rm = f'median({qtarget}) FILTER (WHERE {tv})'",
            "        fexpr = f'CASE WHEN isnan({rm}) THEN NULL ELSE {rm} END'",
            "        invalid, label = 'FALSE', 'numeric'",
            (
                "    sel = f'SELECT {nkeys}, count(*) FILTER (WHERE {tmiss}) AS {msc}, {lo_agg} AS {lc}, {hi_agg} "
                "AS {uc}, {fexpr} AS {qf} FROM normalized GROUP BY {nkeys}'"
            ),
            "    if invalid == 'FALSE':",
            "        summary = f'summary AS ({sel})'",
            "    else:",
            (
                "        msg = f'A grouped {label} median cannot be represented exactly in the selected column. "
                "Cast the column to a wider type before filling missing values.'"
            ),
            (
                '        summary = f"raw_summary AS ({sel}), summary AS (SELECT {nkeys}, CASE WHEN {invalid} THEN '
                "error('{msg}') ELSE {qf} END AS {qf} FROM raw_summary)\""
            ),
        ]
    tail = [
        "    join_on = ' AND '.join(f'n.{ident(kn)} IS NOT DISTINCT FROM s.{ident(kn)}' for kn in key_names)",
        "    qt_n = 'n.' + qtarget",
        "    qmiss = tmiss.replace(qtarget, qt_n)",
        "    rep = f'CASE WHEN {qmiss} AND s.{qf} IS NOT NULL THEN CAST(s.{qf} AS {target_type}) ELSE {qt_n} END'",
        "    excl = ', '.join(ident(c) for c in [orig, *key_names])",
        (
            "    return run_query(frame, f'WITH {norm}, {summary} SELECT n.* EXCLUDE ({excl}) REPLACE ({rep} AS "
            "{qtarget}) FROM normalized n LEFT JOIN summary s ON {join_on} ORDER BY n.{qo}')"
        ),
    ]
    script.add_helper(name, [*prelude, *body, *tail])


def _add_fill_linear_interpolation_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_linear_interpolation",
        [
            "def fill_linear_interpolation(frame, target, coordinate, max_gap):",
            '    """Fill missing float values by linear interpolation along a unique finite coordinate."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    ttype, ctype = types[target], types[coordinate]",
            "    clower = ctype.lower()",
            "    if 'hugeint' in clower:",
            (
                "        raise ValueError('Linear interpolation does not support HUGEINT coordinates; convert the "
                "coordinate to a narrower exact type first.')"
            ),
            "    if ttype.lower() not in ('float', 'double', 'real'):",
            "        raise ValueError('Linear interpolation requires a floating-point target column.')",
            (
                f"    if not (ctype.upper() in {_DUCKDB_INT_TYPES!r} or clower in ('float', 'double', 'real') "
                "or 'decimal' in clower or clower == 'date' or 'timestamp' in clower):"
            ),
            "        raise ValueError('Linear interpolation coordinates must be numeric, dates, or datetimes.')",
            "    def project_coord(q, minimum):",
            '        """Project coordinate values relative to minimum into DOUBLE and return roundtrip check."""',
            "        if clower in ('float', 'double', 'real'):",
            "            return f'CAST({q} AS DOUBLE)', 'TRUE'",
            f"        if ctype.upper() in {_DUCKDB_INT_TYPES!r}:",
            "            ex = f'(CAST({q} AS HUGEINT) - CAST({minimum} AS HUGEINT))'",
            "            pr = f'CAST({ex} AS DOUBLE)'",
            "            return pr, f'CAST({pr} AS HUGEINT) = {ex}'",
            "        if 'decimal' in clower:",
            "            ex = f'({q} - {minimum})'",
            "            pr = f'CAST({ex} AS DOUBLE)'",
            "            return pr, f'CAST({pr} AS {ctype}) = {ex}'",
            (
                "        ex = f\"date_diff('day', {minimum}, {q})\" if clower == 'date' else f'(epoch_ns({q}) - "
                "epoch_ns({minimum}))' if clower.startswith('timestamp_ns') else f\"date_diff('microsecond', "
                '{minimum}, {q})"'
            ),
            "        pr = f'CAST({ex} AS DOUBLE)'",
            "        return pr, f'CAST({pr} AS BIGINT) = {ex}'",
            "    used = {c.casefold() for c in cols}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return cand",
            "    qc = ident(coordinate)",
            "    num_c, rt_c = project_coord(qc, f'min({qc}) OVER ()')",
            (
                "    cfin = f'({qc} IS NOT NULL AND system.main.isfinite({qc}))' if clower in ('float', 'double', "
                "'real') else f'{qc} IS NOT NULL'"
            ),
            "    vc, ve = ident(unique('interp_vc')), ident(unique('interp_ve'))",
            "    try:",
            (
                "        val = run_query(frame, f'WITH projected AS (SELECT *, {num_c} AS {vc}, {rt_c} AS {ve} "
                "FROM ow) SELECT count(*), count(*) FILTER (WHERE NOT ({cfin})), count(DISTINCT {qc}), "
                "count(DISTINCT {vc}), coalesce(bool_and(system.main.isfinite({vc})), TRUE), "
                "coalesce(bool_and({ve}), TRUE) FROM projected').limit(1).fetchall()[0]"
            ),
            "    except Exception as error:",
            (
                "        raise ValueError('Linear interpolation cannot represent the selected coordinate distances "
                "exactly.') from error"
            ),
            "    cnt = int(val[0])",
            "    if int(val[1]):",
            (
                "        raise ValueError('Linear interpolation requires every coordinate value to be present and "
                "finite.')"
            ),
            "    if int(val[2]) != cnt:",
            "        raise ValueError('Linear interpolation requires unique coordinate values.')",
            "    if int(val[3]) != cnt or not bool(val[4]) or not bool(val[5]):",
            (
                "        raise ValueError('Linear interpolation cannot preserve the selected coordinate distances "
                "exactly enough; choose a lower-precision coordinate column.')"
            ),
            "    qt = ident(target)",
            "    tpres = f'({qt} IS NOT NULL AND NOT system.main.isnan({qt}))'",
            "    tmiss = f'NOT ({tpres})'",
            "    ptarg = f'CASE WHEN {tpres} THEN {qt} ELSE NULL END'",
            (
                "    temps = [unique(b) for b in ('i_orig', 'i_calc', 'i_num', 'i_prev', 'i_next', 'i_lv', 'i_rv', "
                "'i_lc', 'i_rc', 'i_w')]"
            ),
            "    qo, qcalc, qnum, qp, qn, qlv, qrv, qlc, qrc, qw = map(ident, temps)",
            "    pcoord = f'CASE WHEN {tpres} THEN {qnum} ELSE NULL END'",
            (
                "    lv_e = f'last_value({ptarg} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND 1 PRECEDING)'"
            ),
            (
                "    rv_e = f'first_value({ptarg} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN 1 FOLLOWING "
                "AND UNBOUNDED FOLLOWING)'"
            ),
            (
                "    lc_e = f'last_value({pcoord} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND 1 PRECEDING)'"
            ),
            (
                "    rc_e = f'first_value({pcoord} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN 1 FOLLOWING "
                "AND UNBOUNDED FOLLOWING)'"
            ),
            "    span = f'({qrc} - {qlc})'",
            (
                "    w_e = f'CASE WHEN system.main.isfinite({span}) THEN (({qnum} - {qlc}) / {span}) ELSE (({qnum} "
                "/ 2.0 - {qlc} / 2.0) / ({qrc} / 2.0 - {qlc} / 2.0)) END'"
            ),
            (
                "    elig = f'{tmiss} AND system.main.isfinite({qlv}) AND system.main.isfinite({qrv}) AND "
                "system.main.isfinite({qw}) AND {qw} BETWEEN 0.0 AND 1.0'"
            ),
            "    if max_gap is not None:",
            "        elig += f' AND {qn} - {qp} - 1 <= {int(max_gap)}'",
            (
                "    interp = f'CASE WHEN {qlv} = {qrv} AND {qlv} <> 0.0 THEN {qlv} WHEN {qw} = 0.5 AND abs({qlv}) "
                "< 2.2250738585072014e-308 AND abs({qrv}) < 2.2250738585072014e-308 THEN ({qlv} + {qrv}) / 2.0 "
                "ELSE (1.0 - {qw}) * {qlv} + {qw} * {qrv} END'"
            ),
            "    rep = f'CASE WHEN {elig} THEN CAST({interp} AS {ttype}) ELSE {qt} END'",
            "    excl = ', '.join(ident(t) for t in temps)",
            (
                "    return run_query(frame, f'WITH numbered AS (SELECT *, row_number() OVER () AS {qo} FROM ow), "
                "ordered AS (SELECT *, row_number() OVER (ORDER BY {qc} ASC, {qo}) AS {qcalc}, {num_c} AS {qnum} "
                "FROM numbered), context AS (SELECT *, max(CASE WHEN {tpres} THEN {qcalc} END) OVER (ORDER BY "
                "{qcalc} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {qp}, min(CASE WHEN {tpres} THEN "
                "{qcalc} END) OVER (ORDER BY {qcalc} DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS "
                "{qn}, {lv_e} AS {qlv}, {rv_e} AS {qrv}, {lc_e} AS {qlc}, {rc_e} AS {qrc} FROM ordered), weighted "
                "AS (SELECT *, {w_e} AS {qw} FROM context) SELECT * EXCLUDE ({excl}) REPLACE ({rep} AS {qt}) FROM "
                "weighted ORDER BY {qo}')"
            ),
        ],
    )


def _add_drop_duplicates_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "drop_duplicates",
        [
            "def drop_duplicates(frame, columns, keep):",
            '    """Drop duplicate rows while preserving original row order and values."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            (
                "    selected = list(columns) if columns else "
                f"[c for c in frame.columns if not c.startswith({INTERNAL_ROW_ID_PREFIX!r})]"
            ),
            "    if not selected:",
            "        return frame",
            "    used = {c.casefold() for c in [*frame.columns, *selected]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    qo, qr, qc = unique('dupe_order'), unique('dupe_rank'), unique('dupe_count')",
            "    part = ', '.join(ident(c) for c in selected)",
            "    direction = 'DESC' if keep == 'last' else 'ASC'",
            "    pred = f'{qc} = 1' if keep == 'none' else f'{qr} = 1'",
            (
                "    return run_query(frame, f'WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS "
                "{qo} FROM ow), ranked AS (SELECT {qo}, row_number() OVER (PARTITION BY {part} ORDER BY {qo} "
                "{direction}) AS {qr}, count(*) OVER (PARTITION BY {part}) AS {qc} FROM numbered) SELECT n.* "
                "EXCLUDE ({qo}) FROM numbered AS n SEMI JOIN (SELECT {qo} FROM ranked WHERE {pred}) AS kept USING "
                "({qo}) ORDER BY n.{qo}')"
            ),
        ],
    )


def _add_mark_duplicates_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "mark_duplicates",
        [
            "def mark_duplicates(frame, columns, target):",
            '    """Add a boolean column flagging rows that share duplicate key values."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            f"    if target.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}):",
            ('        raise ValueError("Mark duplicates would create the reserved private row-identity column.")'),
            "    if target.casefold() in {c.casefold() for c in cols}:",
            "        raise ValueError('Mark duplicates would create DuckDB column names that differ only by case.')",
            "    used = {c.casefold() for c in [*cols, *columns, target]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    qo, qf = unique('dupe_order'), unique('dupe_flag')",
            "    part = ', '.join(ident(c) for c in columns)",
            (
                "    return run_query(frame, f'WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS "
                "{qo} FROM ow), membership AS (SELECT {qo}, count(*) OVER (PARTITION BY {part}) > 1 AS {qf} FROM "
                "numbered) SELECT n.* EXCLUDE ({qo}), m.{qf} AS {ident(target)} FROM numbered n JOIN membership m "
                "USING ({qo}) ORDER BY n.{qo}')"
            ),
        ],
    )


def _add_one_hot_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    _add_sql_literal_helper(script)
    script.add_helper(
        "one_hot_encode",
        [
            "def one_hot_encode(frame, columns, separator, drop_original):",
            '    """Create 0/1 indicator columns for each distinct non-null value."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    generated = []",
            "    for col in columns:",
            "        q = ident(col)",
            (
                "        valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if types[col].lower() in "
                "('float', 'double', 'real') else f'{q} IS NOT NULL'"
            ),
            (
                '        rows = run_query(frame, f"SELECT DISTINCT {q} FROM ow WHERE {valid} AND CAST({q} AS '
                "VARCHAR) <> '' ORDER BY CAST({q} AS VARCHAR)\").fetchall()"
            ),
            "        generated.extend((col, row[0], f'{col}{separator}{row[0]}') for row in rows)",
            "    generated.sort(key=lambda item: item[2])",
            "    base = [c for c in cols if not drop_original or c not in columns]",
            "    names = [name for _, _, name in generated]",
            f"    if any(n.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for n in names):",
            ('        raise ValueError("One-hot encoding would create the reserved private row-identity column.")'),
            "    collisions = sorted((set(base) & set(names)) | {n for n, c in Counter(names).items() if c > 1})",
            "    if collisions:",
            (
                "        raise ValueError('One-hot encoding would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if len({n.casefold() for n in [*base, *names]}) != len(base) + len(names):",
            "        raise ValueError('One-hot encoding would create DuckDB column names that differ only by case.')",
            (
                "    projs = [ident(c) for c in base] + [f'CAST(CASE WHEN {ident(c)} IS NOT DISTINCT FROM "
                "{sql_literal(v)} THEN 1 ELSE 0 END AS TINYINT) AS {ident(n)}' for c, v, n in generated]"
            ),
            "    if not projs:",
            "        raise ValueError('DuckDB cannot represent a dataframe with zero columns.')",
            "    return run_query(frame, 'SELECT ' + ', '.join(projs) + ' FROM ow')",
        ],
    )


def _add_multi_label_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    _add_sql_literal_helper(script)
    script.add_helper(
        "multi_label_binarize",
        [
            "def multi_label_binarize(frame, column, delimiter, prefix, drop_original):",
            '    """Split delimited labels and create one 0/1 indicator column per distinct label."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    q, dlit = 'ow.' + ident(column), sql_literal(delimiter)",
            (
                '    rows = run_query(frame, f"SELECT DISTINCT values.label FROM ow, unnest(string_split(CAST({q} '
                "AS VARCHAR), {dlit})) AS values(label) WHERE values.label IS NOT NULL AND values.label <> '' "
                'ORDER BY values.label").fetchall()'
            ),
            "    labels = [str(r[0]) for r in rows]",
            "    base = [c for c in cols if not drop_original or c != column]",
            "    names = [prefix + label for label in labels]",
            f"    if any(n.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for n in names):",
            (
                '        raise ValueError("Multi-label binarization would create the reserved private '
                'row-identity column.")'
            ),
            "    collisions = sorted((set(base) & set(names)) | {n for n, c in Counter(names).items() if c > 1})",
            "    if collisions:",
            (
                "        raise ValueError('Multi-label binarization would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if len({n.casefold() for n in [*base, *names]}) != len(base) + len(names):",
            (
                "        raise ValueError('Multi-label binarization would create DuckDB column names that differ "
                "only by case.')"
            ),
            (
                '    projs = [ident(c) for c in base] + [f"CAST(list_contains(string_split(coalesce(CAST({q} AS '
                "VARCHAR), ''), {dlit}), {sql_literal(lbl)}) AS TINYINT) AS {ident(n)}\" for lbl, n in zip(labels, "
                "names, strict=True)]"
            ),
            "    if not projs:",
            "        raise ValueError('DuckDB cannot represent a dataframe with zero columns.')",
            "    return run_query(frame, 'SELECT ' + ', '.join(projs) + ' FROM ow')",
        ],
    )


def _add_pivot_longer_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "pivot_longer",
        [
            "def pivot_longer(frame, selected, label_col, value_col):",
            '    """Unpivot selected same-typed columns into label and value columns."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def fold(val):",
            '        """Fold ASCII letters and eszett for case-insensitive column checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in val)"
            ),
            "    cols = [str(c) for c in frame.columns]",
            "    outputs = [label_col, value_col]",
            f"    if any(n.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for n in outputs):",
            ('        raise ValueError("Pivot longer would create the reserved private row-identity column.")'),
            (
                "    if len({fold(n) for n in outputs}) != 2 or any(fold(n) in {fold(c) for c in cols} for n in "
                "outputs) or len({n.casefold() for n in outputs}) != 2 or any(n.casefold() in {c.casefold() for c "
                "in cols} for n in outputs):"
            ),
            "        raise ValueError('Pivot longer would create duplicate or case-colliding DuckDB column names.')",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    if any(types[c] != types[selected[0]] for c in selected[1:]):",
            "        raise ValueError('Pivot-longer columns must have one exactly compatible DuckDB type.')",
            "    row_count = int(frame.aggregate('count(*)').limit(1).fetchall()[0][0])",
            "    if row_count and row_count > 2147483647 // len(selected):",
            "        raise ValueError('Pivot longer would exceed the portable 2,147,483,647-row limit.')",
            "    used = {c.casefold() for c in [*cols, *outputs]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    src_ord, piv_ord = unique('pivot_src'), unique('pivot_ord')",
            "    keep = [c for c in cols if c not in set(selected)]",
            "    branches = []",
            "    for idx, col in enumerate(selected):",
            '        lit = "\'" + col.replace("\'", "\'\'") + "\'"',
            (
                "        projs = [ident(c) for c in keep] + [f'{lit} AS {ident(label_col)}', f'{ident(col)} AS "
                "{ident(value_col)}', f'{idx} AS {piv_ord}', src_ord]"
            ),
            "        branches.append('SELECT ' + ', '.join(projs) + ' FROM pivot_source')",
            (
                "    return run_query(frame, f'WITH pivot_source AS (SELECT *, row_number() OVER () - 1 AS "
                "{src_ord} FROM ow), pivot_rows AS (' + ' UNION ALL '.join(branches) + f') SELECT * EXCLUDE "
                "({piv_ord}, {src_ord}) FROM pivot_rows ORDER BY {piv_ord}, {src_ord}')"
            ),
        ],
    )


def _add_pivot_wider_helper(script: GeneratedScript) -> None:
    _add_sql_literal_helper(script)
    script.add_helper(
        "pivot_wider",
        [
            "def pivot_wider(frame, names_from, values_from, output_pairs):",
            '    """Pivot unique key-value rows into explicit typed output columns."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def fold(val):",
            '        """Fold ASCII letters and eszett for case-insensitive column checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in val)"
            ),
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    identifiers = [c for c in cols if c not in {names_from, values_from}]",
            "    out_vals = [v for v, _ in output_pairs]",
            "    out_names = [n for _, n in output_pairs]",
            (
                "    if len({fold(n) for n in out_names}) != len(out_names) or any(fold(n) in {fold(i) for i in "
                "identifiers} for n in out_names) or len({n.casefold() for n in out_names}) != len(out_names) or "
                "any(n.casefold() in {i.casefold() for i in identifiers} for n in out_names):"
            ),
            (
                "        raise ValueError('Pivot wider would create a DuckDB column name that is not uniquely "
                "addressable.')"
            ),
            f"    if any(n.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for n in out_names):",
            ('        raise ValueError("Pivot wider would create the reserved private row-identity column.")'),
            "    if types[names_from].upper() != 'VARCHAR' and not types[names_from].upper().startswith('ENUM('):",
            "        raise ValueError('Pivot-wider namesFrom must be a DuckDB text or enum column.')",
            "    def id_expr(name):",
            '        """Normalize one identifier column into a case-sensitive scalar group key."""',
            "        rt = types[name].lower()",
            (
                "        if rt.endswith(']') or rt.startswith(('list', 'array', 'struct', 'map', 'union')) or not "
                "any(tok in rt for tok in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', 'utinyint', "
                "'usmallint', 'uinteger', 'ubigint', 'decimal', 'float', 'double', 'real', 'bool', 'timestamp', "
                "'date', 'interval', 'blob', 'bit', 'varchar', 'char', 'enum', 'uuid')):"
            ),
            (
                "            raise ValueError('Pivot wider identifier columns must use the portable group-key "
                "scalar family.')"
            ),
            "        q = ident(name)",
            (
                "        v = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if rt in ('float', 'double', "
                "'real') else f'{q} IS NOT NULL'"
            ),
            "        g = f'encode({q})' if rt in ('varchar', 'char') or rt.startswith(('varchar(', 'char(')) else q",
            "        return f'CASE WHEN {v} THEN {g} ELSE NULL END'",
            "    id_exprs = [id_expr(i) for i in identifiers]",
            "    nkey = f'encode(CAST({ident(names_from)} AS VARCHAR))'",
            "    allowed = ', '.join(f'encode({sql_literal(v)})' for v in out_vals)",
            (
                "    if run_query(frame, f'SELECT 1 FROM ow WHERE {ident(names_from)} IS NULL OR {nkey} NOT IN "
                "({allowed}) LIMIT 1').fetchall():"
            ),
            (
                "        raise ValueError('Pivot wider namesFrom values must be present and match one declared "
                "typed key.')"
            ),
            "    used = {c.casefold() for c in [*cols, *out_names, values_from]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    sord, gmark = unique('pw_ord'), unique('pw_grp')",
            "    ikeys = [unique(f'pw_id_{i}') for i in range(len(identifiers))]",
            "    nk = unique('pw_nkey')",
            (
                "    norm_proj = ', '.join([f'{e} AS {k}' for e, k in zip(id_exprs, ikeys, strict=True)] + "
                "[f'{nkey} AS {nk}'])"
            ),
            "    dup_cols = ', '.join([*ikeys, nk])",
            (
                "    if run_query(frame, f'WITH normalized AS (SELECT {norm_proj} FROM ow) SELECT 1 FROM "
                "normalized GROUP BY {dup_cols} HAVING count(*) > 1 LIMIT 1').fetchall():"
            ),
            (
                "        raise ValueError('Pivot wider found duplicate identifier-and-key rows; aggregation is not "
                "supported.')"
            ),
            "    gcols = ', '.join(ikeys) if ikeys else gmark",
            (
                "    src_proj = '*' + (', ' + ', '.join(f'{e} AS {k}' for e, k in zip(id_exprs, ikeys, "
                "strict=True)) if id_exprs else '') + f', {nkey} AS {nk}' + (f', 0 AS {gmark}' if not identifiers "
                "else '') + f', row_number() OVER () - 1 AS {sord}'"
            ),
            (
                "    projs = [f'first(CASE WHEN {ident(n)} IS NOT NULL' + (f' AND NOT "
                "system.main.isnan({ident(n)})' if types[n].lower() in ('float', 'double', 'real') else '') + f' "
                "THEN {ident(n)} ELSE NULL END ORDER BY {sord}) AS {ident(n)}' for n in identifiers]"
            ),
            (
                "    projs += [f'first({ident(values_from)}) FILTER (WHERE {nk} = encode({sql_literal(v)})) AS "
                "{ident(n)}' for v, n in output_pairs]"
            ),
            "    projs.append(f'min({sord}) AS {sord}')",
            (
                "    return run_query(frame, f'WITH pivot_source AS (SELECT {src_proj} FROM ow), pivot_rows AS "
                "(SELECT ' + ', '.join(projs) + f' FROM pivot_source GROUP BY {gcols}) SELECT * EXCLUDE ({sord}) "
                "FROM pivot_rows ORDER BY {sord}')"
            ),
        ],
    )


def _add_window_function_helper(script: GeneratedScript) -> None:
    if "window_function_query" in script.helpers:
        return
    import inspect
    import textwrap

    from . import _duckdb_window_helpers

    source = inspect.getsource(_duckdb_window_helpers.window_function_query)
    script.add_helper("window_function_query", textwrap.dedent(source).splitlines())


def _add_join_helpers(script: GeneratedScript, join_type: str, *, has_custom_code: bool) -> None:
    used_types: set[str] = getattr(script, "_join_types", set())
    used_types = used_types | {join_type}
    script._join_types = used_types  # type: ignore[attr-defined]
    _add_run_query_helper(script, has_custom_code=has_custom_code)
    has_semi = bool(used_types & {"semi", "anti"})
    has_match = bool(used_types - {"semi", "anti"})
    has_coalesce = bool(used_types & {"right", "full"})
    lines = [
        "def join_rows(frame, right_query, join_type, keys, outputs, run_query):",
        '    """Join a right SQL source onto frame by typed keys with deterministic order."""',
        "    def q(name):",
        '        """Quote one DuckDB SQL identifier."""',
        "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
        "    def fam(raw):",
        '        """Map a DuckDB type name to its join semantic family."""',
        "        lo = str(raw).strip().lower()",
        "        if lo.endswith(']'): return 'list'",
        "        b = lo.split('(', 1)[0].strip()",
        "        if b.startswith(('struct', 'map', 'union')): return 'struct'",
        (
            "        if any(t in b for t in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', 'utinyint', "
            "'usmallint', 'uinteger', 'ubigint', 'uhugeint')): return 'integer'"
        ),
        "        if 'decimal' in b: return 'decimal'",
        "        if any(t in b for t in ('float', 'double', 'real')): return 'float'",
        "        if 'bool' in b: return 'boolean'",
        "        if 'timestamp' in b: return 'datetime'",
        "        if b == 'date': return 'date'",
        "        if 'interval' in b: return 'duration'",
        "        if b in ('blob', 'bit'): return 'binary'",
        "        return 'string' if any(t in b for t in ('varchar', 'char', 'enum', 'uuid')) else 'unknown'",
        "    def int_type(a, b):",
        '        """Choose a DuckDB integer type holding both signed/unsigned ranges."""',
        (
            "        w = {'tinyint': (8, True), 'smallint': (16, True), 'integer': (32, True), 'bigint': (64, "
            "True), 'hugeint': (128, True), 'utinyint': (8, False), 'usmallint': (16, False), 'uinteger': (32, "
            "False), 'ubigint': (64, False), 'uhugeint': (128, False)}"
        ),
        "        la, lb = str(a).strip().lower(), str(b).strip().lower()",
        "        if la == lb: return str(a)",
        "        ab, asg = w.get(la, (64, True))",
        "        bb, bsg = w.get(lb, (64, True))",
        "        sg = asg or bsg",
        (
            "        bits = max(ab, bb, (ab if asg else ab + 1) if sg and not (asg and bsg) else 0, (bb if bsg "
            "else bb + 1) if sg and not (asg and bsg) else 0)"
        ),
        (
            "        ns = ('TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT') if sg else ('UTINYINT', "
            "'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT')"
        ),
        "        return ns[next((i for i, lim in enumerate((8, 16, 32, 64)) if bits <= lim), 4)]",
        "    pfx = '__open_wrangler_internal_row_id_'",
        (
            "    left = [(str(n), str(t)) for n, t in zip(frame.columns, frame.types) if not str(n).casefold()"
            ".startswith(pfx)]"
        ),
        "    probe = run_query(frame, f'SELECT * FROM ({right_query}) AS ow_jp LIMIT 0')",
        "    lmap, rmap = dict(left), {str(n): str(t) for n, t in zip(probe.columns, probe.types)}",
        "    lnames = [n for n, _ in left]",
        "    kplan = []",
        "    for ln, rn in keys:",
        "        if ln not in lmap or rn not in rmap or fam(lmap[ln]) != fam(rmap[rn]):",
        "            raise ValueError(f'Key columns {ln!r} and {rn!r} must exist and have the same type.')",
        "        fk = fam(lmap[ln])",
        (
            "        cm = 'VARCHAR' if fk == 'string' else int_type(lmap[ln], rmap[rn]) if fk == 'integer' else "
            "'BOOLEAN' if fk == 'boolean' else 'DATE'"
        ),
        "        kplan.append((ln, rn, cm))",
        "    used = {n.casefold() for n in [*lnames, *rmap, *(o for _, o in outputs)]}",
        "    lp = '__ow_jlpos'",
        "    while lp.casefold() in used: lp += '_'",
        "    rp = '__ow_jrpos'",
        "    while rp.casefold() in used or rp.casefold() == lp.casefold(): rp += '_'",
        "    lks = [f'__ow_jlk_{i}' for i in range(len(kplan))]",
        "    rks = [f'__ow_jrk_{i}' for i in range(len(kplan))]",
        (
            "    lproj = [f'row_number() OVER () AS {q(lp)}', *[f'ow.{q(n)} AS {q(n)}' for n in lnames], "
            "*[f'CAST(ow.{q(ln)} AS {cm}) AS {q(lk)}' for (ln, _, cm), lk in zip(kplan, lks)]]"
        ),
        "    rneed = list(dict.fromkeys([rn for _, rn, _ in kplan] + [rn for rn, _ in outputs]))",
        (
            "    rproj = [f'row_number() OVER () AS {q(rp)}', *[f'ow_jr.{q(n)} AS {q(n)}' for n in rneed], "
            "*[f'CAST(ow_jr.{q(rn)} AS {cm}) AS {q(rk)}' for (_, rn, cm), rk in zip(kplan, rks)]]"
        ),
        "    cond = ' AND '.join(f'l.{q(lk)} = r.{q(rk)}' for lk, rk in zip(lks, rks))",
        (
            "    ctes = f\"WITH ls AS (SELECT {', '.join(lproj)} FROM ow), rs AS (SELECT {', '.join(rproj)} FROM "
            '({right_query}) AS ow_jr)"'
        ),
    ]
    if has_semi:
        cond_line = "if join_type in ('semi', 'anti'):" if has_match else None
        ind = "        " if cond_line else "    "
        if cond_line:
            lines.append(f"    {cond_line}")
        lines.extend(
            [
                f"{ind}ex = 'EXISTS' if join_type == 'semi' else 'NOT EXISTS'",
                f"{ind}proj = ', '.join(f'l.{{q(n)}} AS {{q(n)}}' for n in lnames)",
                (
                    f"{ind}return run_query(frame, f'{{ctes}} SELECT {{proj}} FROM ls AS l WHERE {{ex}} (SELECT "
                    f"1 FROM rs AS r WHERE {{cond}}) ORDER BY l.{{q(lp)}}')"
                ),
            ]
        )
    if has_match:
        lines.extend(
            [
                "    lchk = ' AND '.join(f'l.{q(lk)} IS NOT NULL' for lk in lks)",
                "    rchk = ' AND '.join(f'r.{q(rk)} IS NOT NULL' for rk in rks)",
                "    lgb = ', '.join(f'l.{q(lk)} AS {q(f\"__k{i}\")}' for i, lk in enumerate(lks))",
                "    rgb = ', '.join(f'r.{q(rk)} AS {q(f\"__k{i}\")}' for i, rk in enumerate(rks))",
                "    kn = ', '.join(q(f'__k{i}') for i in range(len(kplan)))",
                "    kc = ' AND '.join(f'lf.{q(f\"__k{i}\")} = rf.{q(f\"__k{i}\")}' for i in range(len(kplan)))",
                (
                    '    sum_sql = f"{ctes}, lf AS (SELECT {lgb}, COUNT(*) AS lc FROM ls AS l WHERE {lchk} '
                    "GROUP BY {kn}), rf AS (SELECT {rgb}, COUNT(*) AS rc FROM rs AS r WHERE {rchk} GROUP BY {kn})"
                    " SELECT (SELECT COUNT(*) FROM ls), (SELECT COUNT(*) FROM rs), COALESCE((SELECT SUM(lf.lc * "
                    "rf.rc) FROM lf INNER JOIN rf ON {kc}), 0), COALESCE((SELECT SUM(lf.lc) FROM lf INNER JOIN "
                    'rf ON {kc}), 0), COALESCE((SELECT SUM(rf.rc) FROM lf INNER JOIN rf ON {kc}), 0)"'
                ),
                (
                    "    lrows, rrows, pairs, mleft, mright = (int(v or 0) for v in run_query(frame, sum_sql)"
                    ".fetchall()[0])"
                ),
                (
                    "    pred = pairs + ((lrows - mleft) if join_type in ('left', 'full') else 0) + ((rrows - "
                    "mright) if join_type in ('right', 'full') else 0)"
                ),
                "    if pred > 5_000_000:",
                (
                    "        raise ValueError(f'Join would produce {pred:,} rows, exceeding the limit of 5,000,"
                    "000. Filter the inputs or choose a different join type before trying again.')"
                ),
                (
                    "    kw = {'inner': 'INNER JOIN', 'left': 'LEFT JOIN', 'right': 'RIGHT JOIN', 'full': 'FULL "
                    "OUTER JOIN'}[join_type]"
                ),
            ]
        )
        if has_coalesce:
            lines.extend(
                [
                    "    kmap = {ln: (rn, cm) for ln, rn, cm in kplan}",
                    (
                        "    oexprs = [f'COALESCE(CAST(l.{q(n)} AS {kmap[n][1]}), CAST(r.{q(kmap[n][0])} AS "
                        "{kmap[n][1]})) AS {q(n)}' if join_type in ('right', 'full') and n in kmap else f'l.{q(n)"
                        "} AS {q(n)}' for n in lnames]"
                    ),
                ]
            )
        else:
            lines.append("    oexprs = [f'l.{q(n)} AS {q(n)}' for n in lnames]")
        lines.extend(
            [
                "    oexprs += [f'r.{q(rn)} AS {q(out)}' for rn, out in outputs]",
                (
                    "    oexprs += [f'CASE WHEN l.{q(lp)} IS NOT NULL THEN l.{q(lp)} ELSE {lrows} + r.{q(rp)} "
                    'END AS "__ow_jsl"\', f\'COALESCE(r.{q(rp)}, -1) AS "__ow_jsr"\']'
                ),
                "    outer = ', '.join(q(n) for n in [*lnames, *(out for _, out in outputs)])",
                (
                    "    return run_query(frame, f\"{ctes} SELECT {outer} FROM (SELECT {', '.join(oexprs)} FROM "
                    'ls AS l {kw} rs AS r ON {cond}) AS ow_jo ORDER BY \\"__ow_jsl\\", \\"__ow_jsr\\"")'
                ),
            ]
        )
    script.helpers["join_rows"] = lines


def _add_append_helpers(script: GeneratedScript, *, has_custom_code: bool) -> None:
    if "append_rows" in script.helpers:
        return
    _add_run_query_helper(script, has_custom_code=has_custom_code)
    script.add_helper(
        "append_rows",
        [
            "def append_rows(frame, right_query, run_query):",
            '    """Append rows from a SQL source after frame with exact names and strict widening."""',
            "    def q(name):",
            '        """Quote one DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def fam(raw):",
            '        """Map a DuckDB type name to its append semantic family."""',
            "        lo = str(raw).strip().lower()",
            "        if lo.endswith(']'): return 'list'",
            "        b = lo.split('(', 1)[0].strip()",
            "        if b.startswith(('struct', 'map', 'union')): return 'struct'",
            (
                "        if any(t in b for t in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', "
                "'utinyint', 'usmallint', 'uinteger', 'ubigint', 'uhugeint')): return 'integer'"
            ),
            "        if 'decimal' in b: return 'decimal'",
            "        if any(t in b for t in ('float', 'double', 'real')): return 'float'",
            "        if 'bool' in b: return 'boolean'",
            "        if 'timestamp' in b: return 'datetime'",
            "        if b == 'date': return 'date'",
            "        if 'interval' in b: return 'duration'",
            "        if b in ('blob', 'bit'): return 'binary'",
            "        return 'string' if any(t in b for t in ('varchar', 'char', 'enum', 'uuid')) else 'unknown'",
            "    def int_type(a, b):",
            '        """Choose a DuckDB integer type holding both signed/unsigned ranges."""',
            (
                "        w = {'tinyint': (8, True), 'smallint': (16, True), 'integer': (32, True), 'bigint': (64,"
                " True), 'hugeint': (128, True), 'utinyint': (8, False), 'usmallint': (16, False), 'uinteger': "
                "(32, False), 'ubigint': (64, False), 'uhugeint': (128, False)}"
            ),
            "        la, lb = str(a).strip().lower(), str(b).strip().lower()",
            "        if la == lb: return str(a)",
            "        ab, asg = w.get(la, (64, True))",
            "        bb, bsg = w.get(lb, (64, True))",
            "        sg = asg or bsg",
            (
                "        bits = max(ab, bb, (ab if asg else ab + 1) if sg and not (asg and bsg) else 0, (bb if "
                "bsg else bb + 1) if sg and not (asg and bsg) else 0)"
            ),
            (
                "        ns = ('TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT') if sg else ('UTINYINT', "
                "'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT')"
            ),
            "        return ns[next((i for i, lim in enumerate((8, 16, 32, 64)) if bits <= lim), 4)]",
            "    probe = run_query(frame, f'SELECT * FROM ({right_query}) AS ow_right LIMIT 1')",
            "    rnames, rtypes = [str(n) for n in probe.columns], [str(t) for t in probe.types]",
            "    pfx = '__open_wrangler_internal_row_id_'",
            (
                "    left = [(str(n), str(t)) for n, t in zip(frame.columns, frame.types) if not str(n)"
                ".casefold().startswith(pfx)]"
            ),
            "    lmap, rmap = dict(left), dict(zip(rnames, rtypes))",
            "    ordered = [*[n for n, _ in left], *(n for n in rnames if n not in lmap)]",
            "    if len({n.casefold() for n in ordered}) != len(ordered):",
            "        raise ValueError('DuckDB cannot safely address columns whose names differ only by case.')",
            "    rempty = not probe.fetchall()",
            (
                "    canon = {'string': 'VARCHAR', 'float': 'DOUBLE', 'boolean': 'BOOLEAN', 'date': 'DATE', "
                "'duration': 'INTERVAL', 'binary': 'BLOB'}"
            ),
            "    plan = []",
            "    for n in ordered:",
            "        lr, rr = lmap.get(n), rmap.get(n)",
            "        if rempty and lr is not None:",
            "            plan.append((n, lr, lr, rr)); continue",
            "        lk, rk = (fam(lr) if lr else None), (fam(rr) if rr else None)",
            "        if lr is None or rr is None:",
            "            tgt = lr or rr",
            "        elif lk == rk and lk != 'unknown':",
            "            tgt = lr if lr == rr else int_type(lr, rr) if lk == 'integer' else canon.get(lk, lr)",
            "        elif {lk, rk} == {'integer', 'float'}:",
            "            tgt = 'DOUBLE'",
            "        else:",
            "            raise ValueError(f'Can\\'t append column {n!r}: incompatible types {lk} and {rk}.')",
            "        plan.append((n, tgt, lr, rr))",
            "    if rempty:",
            (
                "        exprs = [f'CAST(NULL AS {t}) AS {q(n)}' if lr is None else (f'ow.{q(n)} AS {q(n)}' if "
                "lr == t else f'CAST(ow.{q(n)} AS {t}) AS {q(n)}') for n, t, lr, _ in plan]"
            ),
            "        return run_query(frame, 'SELECT ' + ', '.join(exprs) + ' FROM ow')",
            (
                "    lexprs = [f'CAST(NULL AS {t}) AS {q(n)}' if lr is None else (f'ow.{q(n)} AS {q(n)}' if lr "
                "== t else f'CAST(ow.{q(n)} AS {t}) AS {q(n)}') for n, t, lr, _ in plan]"
            ),
            (
                "    rexprs = [f'CAST(NULL AS {t}) AS {q(n)}' if rr is None else (f'ow_r.{q(n)} AS {q(n)}' if rr "
                "== t else f'CAST(ow_r.{q(n)} AS {t}) AS {q(n)}') for n, t, _, rr in plan]"
            ),
            "    outer = ', '.join(q(n) for n, _, _, _ in plan)",
            "    lsel = ', '.join([*lexprs, '0 AS \"__ow_as\"', 'row_number() OVER () AS \"__ow_ap\"'])",
            "    rsel = ', '.join([*rexprs, '1 AS \"__ow_as\"', 'row_number() OVER () AS \"__ow_ap\"'])",
            (
                "    return run_query(frame, f'SELECT {outer} FROM (SELECT {lsel} FROM ow UNION ALL SELECT "
                '{rsel} FROM ({right_query}) AS ow_r) AS ow_a ORDER BY "__ow_as", "__ow_ap"\')'
            ),
        ],
    )


def _add_live_dataframe_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "live_dataframe",
        [
            "def live_dataframe(name):",
            '    """Resolve one live notebook dataframe variable by name."""',
            "    namespace = globals()",
            "    if name in namespace:",
            "        return namespace[name]",
            "    import sys",
            "    main = sys.modules.get('__main__')",
            "    if main is not None and hasattr(main, name):",
            "        return getattr(main, name)",
            (
                "    raise ValueError(f'Live dataframe {name!r} is not available. "
                "Run the cell that defines it, then try again.')"
            ),
        ],
    )


def _add_lookup_columns_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_helper(
        "lookup_columns",
        [
            "def lookup_columns(frame, path, lookup_sql, keys, outputs):",
            '    """Append looked-up columns from a DuckDB-readable file while enforcing unique keys."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def family(raw):",
            '        """Map a DuckDB type name to its semantic lookup family."""',
            "        lo = raw.lower()",
            "        if re.search(r'\\[\\d*\\]$', lo) or lo.startswith(('list', 'array')):",
            "            return 'list'",
            "        base = lo.split('(', 1)[0]",
            "        if base.startswith(('struct', 'map', 'union')):",
            "            return 'struct'",
            (
                "        if any(t in base for t in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', "
                "'utinyint', 'usmallint', 'uinteger', 'ubigint')):"
            ),
            "            return 'integer'",
            "        if 'decimal' in base:",
            "            return 'decimal'",
            "        if any(t in base for t in ('float', 'double', 'real')):",
            "            return 'float'",
            "        if 'bool' in base:",
            "            return 'boolean'",
            "        if 'timestamp' in base:",
            "            return 'datetime'",
            "        if base == 'date':",
            "            return 'date'",
            "        if 'interval' in base:",
            "            return 'duration'",
            "        if base in ('blob', 'bit'):",
            "            return 'binary'",
            "        if any(t in base for t in ('varchar', 'char', 'enum', 'uuid')):",
            "            return 'string'",
            "        return 'unknown'",
            "    def fold(name):",
            '        """Fold ASCII letters and eszett for case-insensitive column checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in name)"
            ),
            "    try:",
            "        desc = run_query(frame, 'SELECT * FROM ' + lookup_sql + ' AS lk LIMIT 0')",
            "    except Exception as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    ltypes = {str(n): str(t) for n, t in zip(desc.columns, desc.types, strict=True)}",
            "    labels = {'string': 'text', 'boolean': 'Boolean'}",
            "    copyable = {'string', 'integer', 'float', 'decimal', 'boolean', 'date', 'datetime', 'duration'}",
            "    for col, _ in keys:",
            "        ct = family(types[col])",
            "        if ct not in ('string', 'integer', 'boolean', 'date'):",
            (
                "            raise ValueError(f'Look up columns can match text, integer, Boolean or date keys, not "
                "{ct} column {col!r}.')"
            ),
            "    for name in [k[1] for k in keys] + [o[0] for o in outputs]:",
            "        if name not in ltypes:",
            "            raise ValueError(f'The lookup file has no column named {name!r}.')",
            "    for col, lcol in keys:",
            "        ct, lt = family(types[col]), family(ltypes[lcol])",
            "        if lt != ct:",
            (
                "            raise ValueError(f\"Can't match {col!r} ({labels.get(ct, ct)}) with lookup column "
                '{lcol!r} ({labels.get(lt, lt)}). Key columns must have the same type.")'
            ),
            "    for name, _ in outputs:",
            "        lt = family(ltypes[name])",
            "        if lt not in copyable:",
            '            raise ValueError(f"Lookup column {name!r} holds {lt} values, which can\'t be added.")',
            "    existing = {fold(c): c for c in cols}",
            "    for _, new_col in outputs:",
            "        if fold(new_col) in existing:",
            (
                "            raise ValueError(f'Look up columns would add {new_col!r}, but the data already has a "
                "column named {existing[fold(new_col)]!r}.')"
            ),
            "        existing[fold(new_col)] = new_col",
            "    order = 'lookup_order'",
            "    while order.casefold() in {c.casefold() for c in cols}:",
            "        order += '_'",
            "    matches, conds, pres = [], [], []",
            "    for idx, (col, name) in enumerate(keys):",
            "        lt, rt = types[col], ltypes[name]",
            "        lv, rv = 'lk_l.' + ident(col), ident(name)",
            "        if family(lt) == 'string':",
            "            lv, rv = f'CAST({lv} AS VARCHAR)', f'CAST({rv} AS VARCHAR)'",
            "        elif lt != rt and family(lt) == 'integer':",
            "            pair = (lt.upper(), rt.upper())",
            (
                "            tgt = 'UHUGEINT' if 'UHUGEINT' in pair and all(x.startswith('U') for x in pair) else "
                "'HUGEINT'"
            ),
            "            lv, rv = f'CAST({lv} AS {tgt})', f'CAST({rv} AS {tgt})'",
            "        m = ident(f'lk_m_{idx}')",
            "        matches.append(f'{rv} AS {m}')",
            "        pres.append(f'{rv} IS NOT NULL')",
            "        conds.append(f'{lv} = lk_r.{m}')",
            "    vals = [f'{ident(name)} AS {ident(f\"lk_v_{idx}\")}' for idx, (name, _) in enumerate(outputs)]",
            (
                "    lrows = 'SELECT ' + ', '.join(matches + vals) + ' FROM ' + lookup_sql + ' AS lk WHERE ' + ' "
                "AND '.join(pres)"
            ),
            "    mnames = ', '.join(ident(f'lk_m_{idx}') for idx in range(len(keys)))",
            (
                "    rep = run_query(frame, f'SELECT {mnames} FROM (SELECT *, system.main.count(*) OVER (PARTITION "
                "BY {mnames}) AS cnt FROM (SELECT *, system.main.row_number() OVER () AS rn FROM ({lrows}) AS r) "
                "AS n) AS c WHERE cnt > 1 ORDER BY rn LIMIT 1').fetchall()"
            ),
            "    if rep:",
            "        def spell(v):",
            '            """Format one duplicate key value for the lookup error message."""',
            "            if isinstance(v, bool):",
            "                return 'true' if v else 'false'",
            "            if isinstance(v, str):",
            "                return '\"' + v.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"') + '\"'",
            "            return str(v)",
            "        where = ' and '.join(f'{k[1]} = {spell(v)}' for k, v in zip(keys, rep[0], strict=True))",
            (
                "        raise ValueError(f'The lookup file has more than one row where {where}. Each key must "
                "match at most one row.')"
            ),
            (
                "    added = ', '.join(f'lk_r.{ident(f\"lk_v_{idx}\")} AS {ident(nc)}' for idx, (_, nc) in "
                "enumerate(outputs))"
            ),
            "    qord = ident(order)",
            (
                "    return run_query(frame, f'SELECT lk_l.* EXCLUDE ({qord}), {added} FROM (SELECT *, "
                "system.main.row_number() OVER () AS {qord} FROM ow) AS lk_l LEFT JOIN ({lrows}) AS lk_r ON ' + ' "
                "AND '.join(conds) + f' ORDER BY lk_l.{qord}')"
            ),
        ],
    )


def _add_replace_matches_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_helper(
        "replace_matches",
        [
            "def replace_matches(frame, column, pattern, replacement, whole_cell, row=None):",
            '    """Replace matching display text in one DuckDB column and parse values back."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def lit(text):",
            '        """Quote a SQL string literal."""',
            '        return "\'" + text.replace("\'", "\'\'") + "\'"',
            "    cols = [str(c) for c in frame.columns]",
            "    raw = str(frame.types[cols.index(column)])",
            "    upper = raw.upper()",
            "    q = ident(column)",
            "    tname = 'replace_text'",
            "    while tname.casefold() in {c.casefold() for c in cols}:",
            "        tname += '_'",
            "    qt = ident(tname)",
            (
                "    bounds = {'TINYINT': (-128, 127), 'SMALLINT': (-32768, 32767), 'INTEGER': (-2147483648, "
                "2147483647), 'BIGINT': (-(2**63), 2**63 - 1), 'HUGEINT': (-(2**127), 2**127 - 1), 'UTINYINT': (0, "
                "255), 'USMALLINT': (0, 65535), 'UINTEGER': (0, 2**32 - 1), 'UBIGINT': (0, 2**64 - 1), 'UHUGEINT': "
                "(0, 2**128 - 1)}"
            ),
            (
                "    fracs = {'TIMESTAMP_S': 0, 'TIMESTAMP_MS': 3, 'TIMESTAMP': 6, 'TIMESTAMP_NS': 9, 'TIMESTAMP "
                "WITH TIME ZONE': 6}"
            ),
            "    dec = re.fullmatch(r'DECIMAL\\((\\d+),\\s*(\\d+)\\)', upper)",
            (
                "    if not (upper in {'VARCHAR', 'UUID', 'BOOLEAN', 'FLOAT', 'DOUBLE', 'DATE'} or upper in bounds "
                "or upper in fracs or dec or upper.startswith('ENUM(')):"
            ),
            '        raise ValueError(f"Replace can\'t write text back into {raw} column {column!r}.")',
            "    def build_sql(val):",
            '        """Build the changed-text, typed-value, and refusal-check SQL for val."""',
            "        if upper == 'VARCHAR':",
            "            label = val",
            "        elif upper == 'BOOLEAN':",
            "            label = f\"CASE WHEN {val} THEN 'True' WHEN NOT {val} THEN 'False' END\"",
            "        elif upper in {'FLOAT', 'DOUBLE'}:",
            "            raw_f = f'CAST({val} AS VARCHAR)'",
            (
                '            fmt_f = f"system.main.regexp_replace(system.main.regexp_replace({raw_f}, '
                "'e([+-])(\\\\d)$', 'e\\\\10\\\\2'), '^(-?\\\\d+)$', '\\\\1.0')\""
            ),
            (
                '            label = f"CASE WHEN system.main.isnan({val}) THEN NULL WHEN {val} = 0 AND '
                "system.main.signbit({val}) THEN '-0.0' WHEN {val} = 0 THEN '0.0' WHEN system.main.isinf({val}) "
                "AND {val} < 0 THEN '-Infinity' WHEN system.main.isinf({val}) THEN 'Infinity' ELSE {fmt_f} END\""
            ),
            "        elif upper == 'TIMESTAMP_NS':",
            "            ns = f'system.main.epoch_ns({val})'",
            "            sub = f'((({ns} % 1000000000) + 1000000000) % 1000000000)'",
            "            sec = f'({ns} - {sub}) // 1000000000'",
            (
                '            base_ts = f"system.main.strftime(system.main.to_timestamp({sec})::TIMESTAMP, '
                "'%Y-%m-%dT%H:%M:%S')\""
            ),
            (
                '            label = f"CASE WHEN system.main.isfinite({val}) THEN CASE WHEN {sub} = 0 THEN '
                "{base_ts} ELSE system.main.concat({base_ts}, '.', system.main.rtrim(system.main.lpad(CAST({sub} "
                "AS VARCHAR), 9, '0'), '0')) END ELSE CAST({val} AS VARCHAR) END\""
            ),
            "        elif upper == 'TIMESTAMP WITH TIME ZONE':",
            "            utc_val = f\"system.main.timezone('UTC', {val})\"",
            "            us = f'system.main.epoch_us({utc_val})'",
            (
                '            wall = f"CASE WHEN system.main.\\"%\\"({us}, 1000000) = 0 THEN '
                "system.main.strftime({utc_val}, '%Y-%m-%dT%H:%M:%S') ELSE system.main.strftime({utc_val}, "
                "'%Y-%m-%dT%H:%M:%S.%f') END\""
            ),
            (
                '            label = f"CASE WHEN system.main.isfinite({val}) THEN system.main.concat({wall}, '
                "'+00:00') ELSE CAST({val} AS VARCHAR) END\""
            ),
            "        elif upper in fracs:",
            "            us = f'system.main.epoch_us({val})'",
            (
                '            ts_txt = f"CASE WHEN system.main.\\"%\\"({us}, 1000000) = 0 THEN '
                "system.main.strftime({val}, '%Y-%m-%dT%H:%M:%S') ELSE system.main.strftime({val}, "
                "'%Y-%m-%dT%H:%M:%S.%f') END\""
            ),
            (
                "            label = f'CASE WHEN system.main.isfinite({val}) THEN {ts_txt} ELSE CAST({val} AS "
                "VARCHAR) END'"
            ),
            "        else:",
            "            label = f'CAST({val} AS VARCHAR)'",
            "        if whole_cell:",
            (
                "            ch = f'CASE WHEN system.main.regexp_full_match({label}, {lit(pattern)}) THEN "
                "{lit(replacement)} END'"
            ),
            "        else:",
            "            rw = lit(replacement.replace('\\\\', '\\\\\\\\'))",
            (
                '            ch = f"CASE WHEN system.main.regexp_matches({label}, {lit(pattern)}) THEN '
                "system.main.regexp_replace({label}, {lit(pattern)}, {rw}, 'g') END\""
            ),
            "        ch = f'CASE WHEN ({ch}) IS DISTINCT FROM ({label}) THEN {ch} END'",
            "        probs = []",
            "        if upper == 'BOOLEAN':",
            "            typed = f\"CASE system.main.lower({qt}) WHEN 'true' THEN TRUE WHEN 'false' THEN FALSE END\"",
            "            probs.append((f'{typed} IS NULL', 'True or False'))",
            "        elif upper in bounds:",
            "            typed = f'TRY_CAST({qt} AS {upper})'",
            "            lo, hi = bounds[upper]",
            "            probs.append((f\"NOT system.main.regexp_full_match({qt}, '[+-]?[0-9]+')\", 'a whole number'))",
            "            probs.append((f'{typed} IS NULL', f'a whole number from {lo} to {hi}'))",
            "        elif upper in {'FLOAT', 'DOUBLE'}:",
            "            typed = f'TRY_CAST({qt} AS {upper})'",
            (
                "            num = r'[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf("
                "?:inity)?|nan)'"
            ),
            "            probs.append((f'NOT system.main.regexp_full_match({qt}, {lit(num)})', 'a number'))",
            (
                '            probs.append((f"system.main.isinf({typed}) AND NOT '
                "system.main.contains(system.main.lower({qt}), 'inf')\", 'a number this column can store'))"
            ),
            "        elif dec:",
            "            prec, scale = int(dec.group(1)), int(dec.group(2))",
            "            typed = f'TRY_CAST({qt} AS {upper})'",
            "            dec_gram = r'[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)'",
            (
                "            probs.append((f'NOT system.main.regexp_full_match({qt}, {lit(dec_gram)})', 'a decimal "
                "number'))"
            ),
            "            places = lit(r'\\.[0-9]{' + str(scale) + r'}[0-9]*[1-9]')",
            (
                "            probs.append((f'system.main.regexp_matches({qt}, {places})', f'a decimal number with "
                "at most {scale} decimal places'))"
            ),
            "            probs.append((f'{typed} IS NULL', f'a decimal number with at most {prec} digits'))",
            "        elif upper == 'DATE':",
            (
                '            typed = f"TRY_CAST(CASE WHEN system.main.regexp_full_match({qt}, '
                "'[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}') THEN {qt} END AS DATE)\""
            ),
            "            probs.append((f'{typed} IS NULL', 'a date like 2024-01-31'))",
            "        elif upper in fracs:",
            (
                "            gram = r'^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T "
                "]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\\.([0-9]{1,9}))?)?)?(Z|[+-][0-9]{2}:[0-9]{2})?$'"
            ),
            (
                "            parts = f\"system.main.regexp_extract({qt}, {lit(gram)}, ['date', 'hour', 'minute', "
                "'second', 'fraction', 'offset'])\""
            ),
            "            def p(name, d=''):",
            '                """Extract one named regex group from the parsed timestamp struct."""',
            "                f = f\"system.main.struct_extract({parts}, '{name}')\"",
            "                return f\"COALESCE(system.main.nullif({f}, ''), '{d}')\" if d else f",
            "            digs = fracs[upper]",
            "            frac = f\"system.main.rpad({p('fraction')}, 9, '0')\"",
            (
                "            canon = f\"system.main.concat({p('date')}, ' ', {p('hour', '00')}, ':', {p('m"
                "inute', '00')}, ':', {p('second', '00')}, '.', \" + (frac if digs == 9 else "
                "f'system.main.left({frac}, 6)') + ')'"
            ),
            "            off = p('offset')",
            "            probs.append((f\"{p('date')} = ''\", 'a date and time like 2024-01-31T09:30:00'))",
            "            extra = lit('^[0-9]{' + str(digs) + '}[0-9]*[1-9]')",
            (
                "            probs.append((f'system.main.regexp_matches({frac}, {extra})', f'a time with at most "
                "{digs} decimal places' if digs else 'a time in whole seconds'))"
            ),
            "            if upper == 'TIMESTAMP WITH TIME ZONE':",
            "                probs.append((f\"{off} = ''\", 'a date and time with a UTC offset such as +00:00'))",
            "                zone = f\"CASE WHEN {off} = 'Z' THEN '+00:00' ELSE {off} END\"",
            "                typed = f'TRY_CAST(system.main.concat({canon}, {zone}) AS TIMESTAMPTZ)'",
            "            else:",
            "                probs.append((f\"{off} <> ''\", 'a date and time without a UTC offset'))",
            "                typed = f\"TRY_CAST({canon} AS {'TIMESTAMP_NS' if digs == 9 else 'TIMESTAMP'})\"",
            "                if digs < 6:",
            "                    typed = f'CAST({typed} AS {upper})'",
            "            probs.append((f'{typed} IS NULL', 'a valid date and time'))",
            "        elif upper.startswith('ENUM('):",
            "            typed = f'TRY_CAST({qt} AS {raw})'",
            "            probs.append((f'{typed} IS NULL', \"one of the column's categories\"))",
            "        elif upper == 'UUID':",
            "            typed = f'TRY_CAST({qt} AS UUID)'",
            "            probs.append((f'{typed} IS NULL', 'a UUID like 123e4567-e89b-12d3-a456-426614174000'))",
            "        else:",
            "            typed = qt",
            "        return ch, typed, probs",
            "    if row is not None:",
            "        height = int(frame.aggregate('system.main.count(*)').limit(1).fetchall()[0][0])",
            "        if not 0 <= row < height:",
            "            raise ValueError(f'Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.')",
            (
                "        distinct = f'SELECT {q} AS value FROM (SELECT {q}, row_number() OVER () AS pos FROM ow) "
                "AS n WHERE pos = {row + 1}'"
            ),
            "    elif upper in {'FLOAT', 'DOUBLE'}:",
            (
                '        distinct = f"SELECT DISTINCT {q} AS value FROM ow WHERE NOT ({q} = 0) UNION ALL SELECT '
                "CASE WHEN neg THEN CAST('-0.0' AS {upper}) ELSE CAST(0 AS {upper}) END FROM (SELECT DISTINCT "
                'system.main.signbit({q}) AS neg FROM ow WHERE {q} = 0) AS z"'
            ),
            "    else:",
            "        distinct = f'SELECT DISTINCT {q} AS value FROM ow'",
            "    ch, typed, probs = build_sql('\"value\"')",
            "    if probs:",
            "        prob = ' '.join(f'WHEN {c} THEN {i}' for i, (c, _) in enumerate(probs))",
            (
                "        refused = run_query(frame, f'SELECT {qt}, problem FROM (SELECT {qt}, CASE {prob} END AS "
                "problem FROM (SELECT {ch} AS {qt} FROM (SELECT * FROM ({distinct}) AS d LIMIT {2**63 - 1}) AS v) "
                "AS c WHERE {qt} IS NOT NULL) AS k WHERE problem IS NOT NULL ORDER BY problem LIMIT 1').fetchall()"
            ),
            "        if refused:",
            (
                "            raise ValueError(f\"Replacing in {column!r} gives {refused[0][0]!r}, which isn't "
                '{probs[refused[0][1]][1]}.")'
            ),
            "    ch, typed, _ = build_sql(q)",
            "    if row is not None:",
            "        ch = f'CASE WHEN row_number() OVER () = {row + 1} THEN {ch} END'",
            "    frame = run_query(frame, f'SELECT *, {ch} AS {qt} FROM ow')",
            (
                "    return run_query(frame, f'SELECT * EXCLUDE ({qt}) REPLACE (CASE WHEN {qt} IS NULL THEN {q} "
                "ELSE {typed} END AS {q}) FROM ow')"
            ),
        ],
    )
