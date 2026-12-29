"""Compile bound DuckDB cleaning plans into readable Python scripts."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from ..custom_code_scope import (
    custom_code_definition_lines,
    custom_code_step_lines,
)
from ..expression_ir import expression_node_type
from ..operations import formula_terms
from ..pivot_wider import pivot_wider_key_value
from ..portable_regex import (
    portable_regex_contract,
)
from ._duckdb_codegen_helpers import (
    _DUCKDB_INT_TYPES,
    _add_append_helpers,
    _add_cast_scalar_helper,
    _add_custom_code_capture_helpers,
    _add_decimal_at_scale_helper,
    _add_drop_duplicates_helper,
    _add_duckdb_binning_helpers,
    _add_fill_directional_helper,
    _add_fill_from_columns_helper,
    _add_fill_grouped_statistic_helper,
    _add_fill_linear_interpolation_helper,
    _add_fill_literal_helper,
    _add_fill_median_helper,
    _add_group_by_helper,
    _add_join_helpers,
    _add_live_dataframe_helper,
    _add_lookup_columns_helper,
    _add_mark_duplicates_helper,
    _add_most_frequent_helper,
    _add_multi_label_helper,
    _add_one_hot_helper,
    _add_pivot_longer_helper,
    _add_pivot_wider_helper,
    _add_replace_matches_helper,
    _add_round_exact_helper,
    _add_run_query_helper,
    _add_slice_rows_helper,
    _add_sql_literal_helper,
    _add_sql_query_helper,
    _add_stable_float_mean_helper,
    _add_validate_result_helper,
    _add_window_function_helper,
)
from ._duckdb_datetime_helpers import (
    _duckdb_convert_timezone_expression,
    _duckdb_date_add_expression,
    _duckdb_date_diff_expression,
    _duckdb_datetime_part_expression,
    _duckdb_datetime_shape,
    _duckdb_truncate_datetime_expression,
)
from ._duckdb_sql_primitives import (
    _duckdb_datetime_format_expression,
    _duckdb_datetime_is_aware,
    _duckdb_interval_text,
    _duckdb_scalar_cast_expression,
    _duckdb_temporal_cast_expression,
    _identifier_list,
    _quote_ident,
    _sql_literal,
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
_UNSET_TZ: Any = object()
_DUCKDB_EXPRESSION_TRIM_CHARACTERS = " \t\n\r\v\f"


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


def _duckdb_is_aware_raw(raw_type: Any) -> bool:
    return isinstance(raw_type, str) and _duckdb_datetime_is_aware(raw_type)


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
        if mode == "last":
            count = int(params["count"])
            if count <= 0:
                return ["df = df.filter('FALSE')"]
            return [
                "row_count = int(df.aggregate('count(*)').fetchall()[0][0])",
                f"offset = max(0, row_count - {count})",
                "df = df.limit(row_count - offset, offset)",
            ]
        stratify = None
        if "stratifyColumn" in params:
            _add_sql_literal_helper(script)
            stratify = bound_column_name(params["stratifyColumn"], kind)
        _add_slice_rows_helper(script, stratified=stratify is not None)
        args = [
            f"count={params.get('count')!r}" if "count" in params else f"percentage={params.get('percentage')!r}",
            f"seed={params.get('seed')!r}",
        ]
        if stratify is not None:
            args.append(f"stratify_column={stratify!r}")
        return [f"df = slice_rows(df, {', '.join(args)})"]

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
        return [f"df = df.set_alias('ow').project({projection!r})"]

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
        return [f"df = df.project({_identifier_list(columns)!r})"]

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
        qcol = _quote_ident(column)
        projections = ["*"]
        for item in params["fields"]:
            field_lit = _sql_literal(str(item["field"]))
            qout = _quote_ident(str(item["newColumn"]))
            projections.append(f"system.main.struct_extract({qcol}, {field_lit}) AS {qout}")
        return [f"df = df.set_alias('ow').project({', '.join(projections)!r})"]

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
        "visible = list(df.columns)",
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
    return [f"df = df.set_alias('ow').project({', '.join(projections)!r})"]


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
    expression = regex_extract_expression(column, params["pattern"], params["group"])
    return [f"df = df.set_alias('ow').project({f'*, {expression} AS {_quote_ident(output)}'!r})"]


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
            return _assign_lines(column, _duckdb_interval_text(ident), in_place=True)
        return _assign_lines(column, f"try_cast({ident} AS VARCHAR)", in_place=True)

    if target == "datetime" and params.get("inputFormat"):
        expr = _duckdb_temporal_cast_expression(ident, "VARCHAR", "TIMESTAMP", str(params["inputFormat"]))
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
            ns_expr = _duckdb_temporal_cast_expression(ident, "TIMESTAMP_NS", "DATE")
            return [
                f"raw_type = str(df.types[df.columns.index({column!r})])",
                f"expr = {ns_expr!r} if raw_type == 'TIMESTAMP_NS' else {f'try_cast({ident} AS DATE)'!r}",
                f"df = df.set_alias('ow').project('* REPLACE (' + expr + ' AS ' + {_quote_ident(column)!r} + ')')",
            ]
        return _assign_lines(column, f"try_cast({ident} AS DATE)", in_place=True)

    family_raw_type = {
        "string": "VARCHAR",
        "boolean": "BOOLEAN",
        "integer": "BIGINT",
        "float": "DOUBLE",
        "decimal": "DECIMAL(18, 3)",
    }.get(family or "")
    if family_raw_type is not None:
        return _assign_lines(column, _duckdb_scalar_cast_expression(ident, family_raw_type, target), in_place=True)

    _add_cast_scalar_helper(script)
    return [f"df = cast_scalar(df, {column!r}, {target!r})"]


def _compile_format_datetime(params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "formatDatetime")
    target = str(params.get("newColumn") or column)
    in_place = target == column
    ident = _quote_ident(column)
    fmt = _sql_literal(params["format"])
    family, _ = _ref_family(params["column"])
    ns_expr = _duckdb_datetime_format_expression(ident, "TIMESTAMP_NS", fmt)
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
    del script, has_custom_code
    left = bound_column_name(params["leftColumn"], "formula")
    target = str(params["newColumn"])
    formula_sql = _quote_ident(left)
    symbols = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%"}
    for term in formula_terms(params):
        operator = str(term["operator"])
        if "rightColumn" in term:
            right = _quote_ident(bound_column_name(term["rightColumn"], "formula"))
        else:
            right = _sql_literal(formula_scalar(term["value"]))
        if operator == "power":
            formula_sql = f"power({formula_sql}, {right})"
        else:
            formula_sql = f"({formula_sql} {symbols[operator]} {right})"
    return _assign_lines(target, formula_sql, in_place=False, long_target=len(target) > 256)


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
    right_ref = params.get("rightColumn")
    operator = str(params["operator"])
    target = str(params["newColumn"])
    left_sql = _quote_ident(left)
    if right_ref:
        right_sql = _quote_ident(bound_column_name(right_ref, "formula"))
    else:
        right_sql = _sql_literal(formula_scalar(params["value"]))

    if operator == "power":
        expr = f"power({left_sql}, {right_sql})"
    else:
        symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%"}[operator]
        expr = f"({left_sql} {symbol} {right_sql})"
    return _assign_lines(target, expr, in_place=False, long_target=len(target) > 256)


def _compile_group_by(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    has_custom_code: bool,
) -> list[str]:
    keys = [bound_column_name(ref, "groupBy") for ref in params["keys"]]
    key_families = [_ref_family(ref)[0] for ref in params["keys"]]
    aggs = params["aggregations"]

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
                expr = f"CAST(coalesce(sum({val}), 0) AS HUGEINT)" if fam == "integer" else f"coalesce(sum({val}), 0)"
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


def duckdb_run_query_source() -> str:
    """Return the standalone ``run_query`` helper source for direct DuckDB lifetime tests."""

    script = GeneratedScript()
    _add_run_query_helper(script, has_custom_code=False)
    return "\n".join([*script.imports, "", *script.helpers["run_query"]]) + "\n"
