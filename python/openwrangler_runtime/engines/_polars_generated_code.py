"""Compile bound Polars cleaning plans into readable Python scripts."""

from __future__ import annotations

import inspect
import math
import re
import textwrap
from collections.abc import Iterable, Mapping, Sequence
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any

from ..custom_code_scope import (
    custom_code_definition_lines,
    custom_code_step_lines,
)
from ..expression_ir import expression_node_type
from ..operations import formula_scalar_value, formula_terms
from ..pivot_wider import pivot_wider_key_value
from ..portable_regex import (
    portable_regex_contract,
)
from ._generated_script import (
    GeneratedScript,
    add_custom_code_prelude,
    add_imports_for_fill_expression,
)
from ._polars_codegen_helpers import (
    _add_decimal_at_scale_helper,
    _add_duration_to_text_helper,
    _add_exact_column_helper,
    _add_exact_columns_helper,
    _add_fill_directional_helper,
    _add_fill_from_columns_helper,
    _add_fill_grouped_statistic_helper,
    _add_fill_linear_interpolation_helper,
    _add_format_duration_helper,
    _add_has_missing_helper,
    _add_live_dataframe_helper,
    _add_lookup_helpers,
    _add_middle_values_helper,
    _add_most_frequent_helper,
    _add_multi_label_helper,
    _add_one_hot_helper,
    _add_pivot_longer_helper,
    _add_pivot_wider_helper,
    _add_polars_append_helper,
    _add_polars_expression_helper,
    _add_polars_join_helper,
    _add_polars_read_table_helper,
    _add_polars_slice_helper,
    _add_replace_any_helper,
    _add_replace_family_helper,
    _add_replace_text_helper,
    _add_stable_float_mean_helper,
)
from .base import (
    DEFAULT_STRIP_CHARACTERS,
    INTERNAL_ROW_ID_PREFIX,
    EngineError,
    _open_wrangler_replace_pattern,
    bound_column_name,
    coerce_typed_view_value,
    generated_fill_replacement_expression,
    selected_bound_columns,
    validate_view_predicate_operator,
)

_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_POLARS_EXPLODE_MAX_ROWS = 2_147_483_647
_PORTABLE_INTEGER_MAX = 10**38 - 1
_POLARS_TIME_ZONE_RE = re.compile(r"time_zone=(?:'([^']*)'|\"([^\"]*)\")")
_UNSET_TZ: Any = object()


def compile_polars_plan(
    steps: Iterable[Mapping[str, Any]],
    *,
    function_name: str = "clean_data",
    validate_datetime_examples: Any | None = None,
    explode_max_rows: int = _POLARS_EXPLODE_MAX_ROWS,
) -> str:
    """Compile a bound Polars plan into one readable ``clean_data(df)`` function."""

    plan = list(steps)
    script = GeneratedScript(function_name=function_name)
    custom_code_added = False

    for index, step in enumerate(plan):
        kind = str(step["kind"])
        if kind == "customCode":
            if not custom_code_added:
                add_custom_code_prelude(script)
                custom_code_added = True
            script.add_import("import polars as pl")
            definition = [
                line for line in custom_code_definition_lines(str(step["params"]["code"]), index=index) if line
            ]
            # Keep exact multiline string literal unindented at column 0 inside clean_data: handled via raw block.
            step_lines = custom_code_step_lines(prefix="", engine_name="polars", index=index)
            script.add_step(kind, [*definition, *step_lines])
            continue

        step_lines = _compile_polars_step(
            script,
            step,
            index,
            validate_datetime_examples=validate_datetime_examples,
            explode_max_rows=explode_max_rows,
        )
        script.add_step(kind, step_lines)

    script.prune_unused_imports()
    return script.render("df")


def _polars_time_zone(raw_type: Any) -> str | None:
    if not isinstance(raw_type, str):
        return None
    match = _POLARS_TIME_ZONE_RE.search(raw_type)
    if match is None:
        return None
    return match.group(1) if match.group(1) is not None else match.group(2)


def _polars_time_unit(raw_type: Any) -> str | None:
    if not isinstance(raw_type, str):
        return None
    match = re.search(r"time_unit='(ms|us|ns)'", raw_type)
    return match.group(1) if match is not None else None


def _polars_ref_details(reference: Mapping[str, Any] | None) -> tuple[str | None, Any, str | None]:
    family, timezone = _ref_family(reference)
    raw_type = reference.get("rawType") if isinstance(reference, Mapping) else None
    return family, timezone, _polars_time_unit(raw_type)


def _ref_family(reference: Mapping[str, Any] | None) -> tuple[str | None, Any]:
    if not isinstance(reference, Mapping):
        return None, _UNSET_TZ
    family = reference.get("type")
    if not isinstance(family, str) or family == "unknown":
        return None, _UNSET_TZ
    if "rawType" not in reference:
        return family, _UNSET_TZ
    raw_type = reference.get("rawType")
    return family, _polars_time_zone(raw_type) if family == "datetime" else _UNSET_TZ


def _needs_exact_selector(name: str) -> bool:
    return name == "*" or (name.startswith("^") and name.endswith("$"))


def _is_string_raw(reference: Mapping[str, Any] | None) -> bool:
    return isinstance(reference, Mapping) and reference.get("rawType") in {"String", "Utf8"}


def _string_col_expr(script: GeneratedScript, reference: Mapping[str, Any], op: str) -> str:
    expr = _col_expr(script, bound_column_name(reference, op))
    return expr if _is_string_raw(reference) else f"{expr}.cast(pl.String)"


def _col_expr(script: GeneratedScript, name: str, frame: str = "df") -> str:
    script.add_import("import polars as pl")
    if _needs_exact_selector(name):
        _add_exact_column_helper(script)
        return f"exact_column({frame}, {name!r})"
    return f"pl.col({name!r})"


def _cols_expr(script: GeneratedScript, names: Sequence[str], frame: str = "df") -> str:
    if any(_needs_exact_selector(name) for name in names):
        script.add_import("import polars as pl")
        _add_exact_columns_helper(script)
        return f"exact_columns({frame}, {list(names)!r})"
    return repr(list(names))


def _compile_polars_step(
    script: GeneratedScript,
    step: Mapping[str, Any],
    index: int,
    *,
    validate_datetime_examples: Any | None = None,
    explode_max_rows: int = _POLARS_EXPLODE_MAX_ROWS,
) -> list[str]:
    kind = str(step["kind"])
    params = step["params"]

    if kind == "sortRows":
        rules = params["rules"]
        columns = [bound_column_name(rule["column"], kind) for rule in rules]
        return [
            f"df = df.sort({_cols_expr(script, columns)},",
            f"    descending={[rule.get('direction', 'asc') == 'desc' for rule in rules]!r},",
            f"    nulls_last={[rule.get('nulls', 'last') == 'last' for rule in rules]!r},",
            "    maintain_order=True)",
        ]

    if kind == "sliceRows":
        mode = str(params["mode"])
        if mode == "first":
            return [f"df = df.head({int(params['count'])})"]
        if mode == "last":
            return [f"df = df.tail({int(params['count'])})"]
        stratify = bound_column_name(params["stratifyColumn"], kind) if "stratifyColumn" in params else None
        _add_polars_slice_helper(script, stratified=stratify is not None)
        args = [
            f"count={params.get('count')!r}" if "count" in params else f"percentage={params.get('percentage')!r}",
            f"seed={params.get('seed')!r}",
        ]
        if stratify is not None:
            args.append(f"stratify_column={stratify!r}")
        return [f"df = slice_rows(df, {', '.join(args)})"]

    if kind == "combineColumns":
        script.add_import("import polars as pl")
        target = str(params["newColumn"])
        delimiter = params["delimiter"]
        exprs = [_string_col_expr(script, reference, kind) for reference in params["columns"]]
        if params["nullHandling"] == "skipNulls":
            combined = f"pl.concat_str([{', '.join(exprs)}], separator={delimiter!r}, ignore_nulls=True).fill_null('')"
        elif params["nullHandling"] == "propagateNull":
            combined = f"pl.concat_str([{', '.join(exprs)}], separator={delimiter!r}, ignore_nulls=False)"
        else:
            filled = [f"{expr}.fill_null('')" for expr in exprs]
            combined = f"pl.concat_str([{', '.join(filled)}], separator={delimiter!r}, ignore_nulls=False)"
        return [f"df = df.with_columns({combined}.alias({target!r}))"]

    if kind == "selectColumns":
        columns = [bound_column_name(column, kind) for column in params["columns"]]
        return [f"df = df.select({_cols_expr(script, columns)})"]

    if kind == "dropColumns":
        columns = [bound_column_name(column, kind) for column in params["columns"]]
        return [f"df = df.drop({_cols_expr(script, columns)})"]

    if kind == "renameColumn":
        column = bound_column_name(params["column"], kind)
        target = str(params["newName"])
        if len(target) > 256:
            return [
                f"output_name = {target!r}",
                f"if output_name != {column!r} and output_name in df.collect_schema():",
                "    raise ValueError('Output column collides with an existing column.')",
                f"df = df.rename({{{column!r}: output_name}})",
            ]
        return [f"df = df.rename({{{column!r}: {target!r}}})"]

    if kind == "cloneColumn":
        column = bound_column_name(params["column"], kind)
        target = str(params["newName"])
        if len(target) > 256:
            return [
                f"output_name = {target!r}",
                "if output_name in df.collect_schema():",
                "    raise ValueError('Output column collides with an existing column.')",
                f"df = df.with_columns({_col_expr(script, column)}.alias(output_name))",
            ]
        return [f"df = df.with_columns({_col_expr(script, column)}.alias({target!r}))"]

    if kind == "markDuplicates":
        columns = [bound_column_name(column, kind) for column in params["columns"]]
        script.add_import("import polars as pl")
        return [
            f"df = df.with_columns(pl.struct({_cols_expr(script, columns)}).is_duplicated()"
            f".alias({params['newColumn']!r}))"
        ]

    if kind == "dropDuplicates":
        raw_columns = params.get("columns")
        if raw_columns:
            columns = [bound_column_name(column, kind) for column in raw_columns]
            return [
                f"df = df.unique(subset={_cols_expr(script, columns)}, "
                f"keep={params.get('keep', 'first')!r}, maintain_order=True)"
            ]
        return [
            "duplicate_columns = df.collect_schema().names()",
            "if duplicate_columns:",
            f"    df = df.unique(subset={_exact_dynamic_columns(script, 'df', 'duplicate_columns')}, "
            f"keep={params.get('keep', 'first')!r}, maintain_order=True)",
        ]

    if kind == "dropMissingRows":
        script.add_import("import polars as pl")
        horizontal = "all_horizontal" if params.get("how", "any") == "any" else "any_horizontal"
        raw_columns = params.get("columns")
        if raw_columns:
            checks: list[str] = []
            for ref in raw_columns:
                name = bound_column_name(ref, kind)
                family, _ = _ref_family(ref)
                expr = _col_expr(script, name)
                if family == "float":
                    checks.append(f"({expr}.is_not_null() & ~{expr}.is_nan())")
                elif family is not None:
                    checks.append(f"{expr}.is_not_null()")
                else:
                    checks.append(
                        f"({expr}.is_not_null() & (~{expr}.is_nan() "
                        f"if df.collect_schema()[{name!r}].is_float() else pl.lit(True)))"
                    )
            if len(checks) == 1:
                return [f"df = df.filter({checks[0]})"]
            return [f"df = df.filter(pl.{horizontal}([{', '.join(checks)}]))"]
        _add_exact_column_helper(script)
        return [
            "schema = df.collect_schema()",
            "columns = schema.names()",
            "if columns:",
            "    valid = [",
            (
                "        exact_column(schema, column).is_not_null() & (~exact_column(schema, column).is_nan() if "
                "schema[column].is_float() else pl.lit(True))"
            ),
            "        for column in columns",
            "    ]",
            f"    df = df.filter(pl.{horizontal}(valid))",
        ]

    if kind == "filterRows":
        return _compile_filter_rows(script, params["filterModel"], index)

    if kind == "conditionalColumn":
        return _compile_conditional_column(script, params)

    if kind == "expression":
        return _compile_expression(script, params)

    if kind == "fillMissingValues":
        return _compile_fill_missing(script, params)

    if kind == "binColumn":
        return _compile_bin_column(script, params)

    if kind == "textLength":
        return [
            f"df = df.with_columns({_string_col_expr(script, params['column'], kind)}"
            f".str.len_chars().alias({params['newColumn']!r}))"
        ]

    if kind in {"findReplace", "splitText"}:
        return _compile_text_operation(script, kind, params)

    if kind in {"stripText", "capitalizeText", "lowerText", "upperText"}:
        lines: list[str] = []
        for reference in selected_bound_columns(params, kind):
            single = dict(params)
            single.pop("columns", None)
            single["column"] = reference
            lines.extend(_compile_text_operation(script, kind, single))
        return lines

    if kind == "denseRank":
        column = bound_column_name(params["column"], kind)
        family, _ = _ref_family(params["column"])
        descending = params["direction"] == "desc"
        target = params["newColumn"]
        expr = _col_expr(script, column)
        if family == "float":
            return [
                f"df = df.with_columns({expr}.fill_nan(None)"
                f".rank(method='dense', descending={descending!r}).alias({target!r}))"
            ]
        if family in {"integer", "decimal"}:
            return [f"df = df.with_columns({expr}.rank(method='dense', descending={descending!r}).alias({target!r}))"]
        script.add_import("import polars as pl")
        return [
            f"rank_dtype = df.collect_schema()[{column!r}]",
            "if not rank_dtype.is_numeric():",
            "    raise ValueError('Dense rank requires a numeric column.')",
            f"values = {expr}.fill_nan(None) if rank_dtype.is_float() else {expr}",
            f"df = df.with_columns(values.rank(method='dense', descending={descending!r}).alias({target!r}))",
        ]

    if kind == "formatDatetime":
        column = bound_column_name(params["column"], kind)
        target = params.get("newColumn", column)
        family, _ = _ref_family(params["column"])
        expr = _col_expr(script, column)
        if family in {"date", "datetime"}:
            return [f"df = df.with_columns({expr}.dt.strftime({params['format']!r}).alias({target!r}))"]
        return [
            f"values = {expr}",
            f"if df.collect_schema()[{column!r}].base_type() not in (pl.Datetime, pl.Date):",
            "    values = values.cast(pl.String).str.to_datetime(strict=False)",
            f"df = df.with_columns(values.dt.strftime({params['format']!r}).alias({target!r}))",
        ]

    if kind in {
        "extractDatetimePart",
        "truncateDatetime",
        "dateDiff",
        "dateAdd",
        "convertTimezone",
    }:
        return _compile_datetime_operation(script, kind, params)

    if kind in {"floorNumber", "ceilNumber"}:
        return _compile_floor_or_ceil(script, kind, params)

    if kind == "roundNumber":
        return _compile_round_number(script, params)

    if kind == "minMaxScale":
        return _compile_min_max_scale(script, params)

    if kind == "castColumn":
        return _compile_cast_column(script, params)

    if kind == "formula":
        return _compile_formula(script, params)

    if kind == "groupBy":
        return _compile_group_by(script, params)

    if kind == "replaceMatches":
        return _compile_replace_matches(script, params)

    if kind == "extractStructFields":
        return _compile_extract_struct_fields(script, params)

    if kind == "explodeList":
        return _compile_explode_list(script, params, explode_max_rows=explode_max_rows)

    if kind == "pivotLonger":
        return _compile_pivot_longer(script, params)

    if kind == "pivotWider":
        return _compile_pivot_wider(script, params)

    if kind == "lookupColumns":
        return _compile_lookup_columns(script, params)

    if kind == "joinTables":
        join_type = str(params["joinType"])
        _add_polars_join_helper(script, join_type)
        if "file" in params:
            file_info = params["file"]
            _add_polars_read_table_helper(script, str(file_info["format"]))
            right_line = f"right = read_table({file_info['path']!r})"
        else:
            _add_live_dataframe_helper(script)
            right_line = f"right = live_dataframe({str(params['variable'])!r})"
        keys = [(bound_column_name(key["column"], kind), str(key["rightColumn"])) for key in params["keys"]]
        outputs = [(str(column["rightColumn"]), str(column["newColumn"])) for column in params["columns"]]
        return [
            right_line,
            f"df = join_rows(df, right, {join_type!r}, {keys!r}, {outputs!r})",
        ]

    if kind == "windowFunction":
        return _compile_window_function(script, params)

    if kind == "appendFile":
        _add_polars_append_helper(script)
        if "file" in params:
            file_info = params["file"]
            _add_polars_read_table_helper(script, str(file_info["format"]))
            return [
                f"right = read_table({file_info['path']!r})",
                "df = append_rows(df, right)",
            ]
        _add_live_dataframe_helper(script)
        return [
            f"right = live_dataframe({str(params['variable'])!r})",
            "df = append_rows(df, right)",
        ]

    if kind == "oneHotEncode":
        return _compile_one_hot_encode(script, params)

    if kind == "multiLabelBinarize":
        return _compile_multi_label_binarize(script, params)

    if kind == "splitTextColumns":
        return _compile_split_text_columns(script, params)

    if kind == "extractRegexGroup":
        return _compile_extract_regex_group(script, params)

    if kind == "byExample":
        if validate_datetime_examples is not None:
            validate_datetime_examples(params)
        return _compile_by_example(script, params)

    if kind == "sqlQuery":
        return [f"df = df.sql({str(params['query'])!r}, table_name='df')"]

    raise EngineError(f"Polars cannot compile transformation: {kind}")


def _exact_dynamic_columns(script: GeneratedScript, frame: str, names_var: str) -> str:
    script.add_import("import polars as pl")
    _add_exact_columns_helper(script)
    return f"exact_columns({frame}, {names_var})"


# ---------------------------------------------------------------------------
# Filter Rows & Conditional Column
# ---------------------------------------------------------------------------


def _format_typed_literal(script: GeneratedScript, value: Any, column_type: str | None) -> str:
    if isinstance(value, bool):
        return repr(value)
    if isinstance(value, int):
        if -(2**63) <= value <= 2**63 - 1:
            return repr(value)
        if -(2**127) <= value < 2**127:
            script.add_import("import polars as pl")
            return f"pl.lit({value!r}, dtype=pl.Int128)"
        if 0 <= value < 2**128:
            script.add_import("import polars as pl")
            return f"pl.lit({value!r}, dtype=pl.UInt128)"
        return repr(value)
    if isinstance(value, float):
        if math.isnan(value):
            return "float('nan')"
        if math.isinf(value):
            return "float('inf')" if value > 0 else "float('-inf')"
        return repr(value)
    if isinstance(value, str):
        return repr(value)
    if isinstance(value, Decimal):
        script.add_import("from decimal import Decimal")
        return f"Decimal({str(value)!r})"
    if isinstance(value, datetime):
        rendered = repr(value)
        if value.tzinfo is not None:
            if "datetime.timedelta" in rendered:
                script.add_import("from datetime import datetime, timedelta, timezone")
                rendered = rendered.replace("datetime.timedelta", "timedelta")
            else:
                script.add_import("from datetime import datetime, timezone")
            rendered = rendered.replace("datetime.timezone", "timezone")
        else:
            script.add_import("from datetime import datetime")
        return rendered.replace("datetime.datetime", "datetime")
    if isinstance(value, date):
        script.add_import("from datetime import date")
        return repr(value).replace("datetime.date", "date")
    if isinstance(value, timedelta):
        script.add_import("from datetime import timedelta")
        return repr(value).replace("datetime.timedelta", "timedelta")
    return repr(value)


def _integer_out_of_128bit_predicate(operator: str, value: int, expr: str) -> str | None:
    if -(2**127) <= value < 2**128:
        return None
    too_large = value >= 2**128
    if operator == "equals":
        return "pl.lit(False)"
    if operator == "notEquals":
        return f"{expr}.is_not_null()"
    if operator in {"gt", "gte"}:
        return "pl.lit(False)" if too_large else f"{expr}.is_not_null()"
    if operator in {"lt", "lte"}:
        return f"{expr}.is_not_null()" if too_large else "pl.lit(False)"
    return None


def _add_exact_decimal_filter_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_import("from decimal import Decimal")
    script.add_helper(
        "filter_decimal",
        [
            "def filter_decimal(column, dtype, method, values):",
            '    """Compare a Polars Decimal column against exact Decimal filter values."""',
            "    from builtins import len",
            "    precision = dtype.precision or 38",
            "    maximum = 10**precision - 1",
            "    minimum = -maximum",
            "    def bounds(value):",
            '        """Convert a Decimal to scaled integer ticks and a remainder flag."""',
            "        sign, digits, exponent = value.as_tuple()",
            "        if not value:",
            "            return 0, False",
            "        integer_size = len(digits) + exponent + dtype.scale",
            "        if integer_size > precision:",
            "            return (minimum - 1 if sign else maximum + 1), False",
            "        if integer_size <= 0:",
            "            return (-1 if sign else 0), True",
            "        ticks = 0",
            "        for digit in digits[:integer_size]:",
            "            ticks = ticks * 10 + digit",
            "        ticks *= 10 ** max(0, integer_size - len(digits))",
            "        remainder = any(digits[integer_size:])",
            "        return (-ticks - remainder if sign else ticks), remainder",
            "    def scaled(ticks):",
            '        """Build a Decimal at the target column scale from integer ticks."""',
            "        return Decimal((int(ticks < 0), tuple(map(int, str(abs(ticks)))), -dtype.scale))",
            "    if method == 'isin':",
            (
                "        selected = [scaled(ticks) for value in values for ticks, rem in [bounds(value)] if not "
                "rem and minimum <= ticks <= maximum]"
            ),
            (
                "        return column.is_in(pl.Series(selected).cast(dtype, strict=True).implode()) if selected "
                "else pl.lit(False)"
            ),
            "    if method == 'between':",
            (
                "        return filter_decimal(column, dtype, 'gte', values[:1]) & filter_decimal(column, dtype, "
                "'lte', values[1:])"
            ),
            "    floor, remainder = bounds(values[0])",
            "    if method in {'equals', 'notEquals'}:",
            "        if remainder or not minimum <= floor <= maximum:",
            "            return pl.lit(method == 'notEquals')",
            "        lit = pl.lit(scaled(floor)).cast(dtype, strict=True)",
            "        return column == lit if method == 'equals' else column != lit",
            "    if method in {'gt', 'gte'}:",
            "        bound = floor + (1 if method == 'gt' else remainder != 0)",
            "        if bound <= minimum or bound > maximum:",
            "            return pl.lit(bound <= minimum)",
            "        return column >= pl.lit(scaled(bound)).cast(dtype, strict=True)",
            "    bound = floor - (method == 'lt' and not remainder)",
            "    if bound < minimum or bound >= maximum:",
            "        return pl.lit(bound >= maximum)",
            "    return column <= pl.lit(scaled(bound)).cast(dtype, strict=True)",
        ],
    )


def _add_exact_temporal_filter_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_import("from datetime import datetime, timezone")
    script.add_helper(
        "filter_temporal",
        [
            "def filter_temporal(column, dtype, method, values):",
            '    """Compare a Polars Datetime or Duration column against exact filter values."""',
            "    scale = {'ms': 1_000, 'us': 1_000_000, 'ns': 1_000_000_000}[dtype.time_unit]",
            "    minimum, maximum = -(2**63), 2**63 - 1",
            "    def bounds(value):",
            '        """Convert a datetime or timedelta to column ticks and a remainder flag."""',
            (
                "        delta = value - datetime(1970, 1, 1, tzinfo=timezone.utc if value.tzinfo else None) if "
                "isinstance(value, datetime) else value"
            ),
            "        micros = (delta.days * 86_400 + delta.seconds) * 1_000_000 + delta.microseconds",
            "        floor, remainder = divmod(micros * scale, 1_000_000)",
            "        return floor, remainder != 0",
            "    def literal(ticks):",
            '        """Cast integer ticks to the temporal column dtype."""',
            "        return pl.lit(ticks, dtype=pl.Int64).cast(dtype, strict=True)",
            "    if method == 'isin':",
            (
                "        selected = [value for value in values for ticks, rem in [bounds(value)] if not rem and "
                "minimum <= ticks <= maximum]"
            ),
            (
                "        return column.is_in(pl.Series(selected).cast(dtype, strict=True).implode()) if selected "
                "else pl.lit(False)"
            ),
            "    if method == 'between':",
            (
                "        return filter_temporal(column, dtype, 'gte', values[:1]) & filter_temporal(column, dtype, "
                "'lte', values[1:])"
            ),
            "    floor, remainder = bounds(values[0])",
            "    if method in {'equals', 'notEquals'}:",
            "        if remainder or not minimum <= floor <= maximum:",
            "            return pl.lit(method == 'notEquals')",
            "        return column == literal(floor) if method == 'equals' else column != literal(floor)",
            "    if method in {'gt', 'gte'}:",
            "        bound = floor + (1 if method == 'gt' else remainder != 0)",
            "        if bound <= minimum or bound > maximum:",
            "            return pl.lit(bound <= minimum)",
            "        return column >= literal(bound)",
            "    bound = floor - (method == 'lt' and not remainder)",
            "    if bound < minimum or bound >= maximum:",
            "        return pl.lit(bound >= maximum)",
            "    return column <= literal(bound)",
        ],
    )


def _compile_predicate_expr(
    script: GeneratedScript,
    expr: str,
    column_name: str,
    predicate: Mapping[str, Any],
    column_type: str | None,
    *,
    is_string_raw: bool = False,
) -> str:
    script.add_import("import polars as pl")
    operator = validate_view_predicate_operator(column_type, predicate.get("operator"))
    if operator == "isNull":
        return f"{expr}.is_null()"
    if operator == "isNotNull":
        return f"{expr}.is_not_null()"
    if operator == "isNaN":
        return f"{expr}.is_nan().fill_null(False)" if column_type == "float" else "pl.lit(False)"
    if operator == "isNotNaN":
        return f"{expr}.is_not_nan().fill_null(True)" if column_type == "float" else "pl.lit(True)"

    raw_value = predicate.get("value")
    str_expr = expr if is_string_raw else f"{expr}.cast(pl.String)"
    if operator == "contains":
        return (
            f"({str_expr}.str.replace_many(dict(zip({_ASCII_UPPER!r}, {_ASCII_LOWER!r})))"
            f".str.contains({str(raw_value).translate(_ASCII_TO_LOWER)!r}, literal=True).fill_null(False))"
        )
    if operator == "startsWith":
        return f"({str_expr}.str.starts_with({str(raw_value)!r}).fill_null(False))"
    if operator == "endsWith":
        return f"({str_expr}.str.ends_with({str(raw_value)!r}).fill_null(False))"

    parsed = coerce_typed_view_value(raw_value, column_type)
    if column_type == "decimal":
        _add_exact_decimal_filter_helper(script)
        vals = [_format_typed_literal(script, parsed, column_type)]
        if operator == "between":
            vals.append(
                _format_typed_literal(
                    script, coerce_typed_view_value(predicate.get("secondValue"), column_type), column_type
                )
            )
        return (
            f"(filter_decimal({expr}, df.collect_schema()[{column_name!r}], {operator!r}, "
            f"[{', '.join(vals)}]).fill_null(False) & {expr}.is_not_null())"
        )

    if column_type in {"datetime", "duration"}:
        _add_exact_temporal_filter_helper(script)
        vals = [_format_typed_literal(script, parsed, column_type)]
        if operator == "between":
            vals.append(
                _format_typed_literal(
                    script, coerce_typed_view_value(predicate.get("secondValue"), column_type), column_type
                )
            )
        return (
            f"(filter_temporal({expr}, df.collect_schema()[{column_name!r}], {operator!r}, "
            f"[{', '.join(vals)}]).fill_null(False) & {expr}.is_not_null())"
        )

    target = f"{expr}.cast(pl.String)" if column_type == "string" and operator in {"equals", "notEquals"} else expr
    if column_type == "string":

        def string_bound(value: Any) -> str:
            if type(value) is int:
                dtype_ref = f"df.collect_schema()[{column_name!r}]"
                return (
                    f"(pl.lit({dtype_ref}.categories[{value!r}]).cast({dtype_ref}) "
                    f"if isinstance({dtype_ref}, pl.Enum) and 0 <= {value!r} < len({dtype_ref}.categories) "
                    f"else pl.lit(None, dtype={dtype_ref}))"
                )
            if operator in {"equals", "notEquals"}:
                return repr(str(value))
            return f"pl.lit({str(value)!r}).cast(df.collect_schema()[{column_name!r}])"

        if operator in {"equals", "notEquals"}:
            cmp_op = "==" if operator == "equals" else "!="
            if type(parsed) is int:
                fallback = "pl.lit(True)" if operator == "notEquals" else "pl.lit(False)"
                dtype_ref = f"df.collect_schema()[{column_name!r}]"
                core = (
                    f"(({target} {cmp_op} pl.lit({dtype_ref}.categories[{parsed!r}])) "
                    f"if isinstance({dtype_ref}, pl.Enum) and 0 <= {parsed!r} < len({dtype_ref}.categories) "
                    f"else {fallback})"
                )
            else:
                core = f"({target} {cmp_op} {string_bound(parsed)})"
            return f"({core}.fill_null(False) & {expr}.is_not_null())"
        if operator in {"gt", "gte", "lt", "lte"}:
            symbol = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[operator]
            core = f"({expr} {symbol} {string_bound(parsed)})"
            return f"({core}.fill_null(False) & {expr}.is_not_null())"
        parsed_second = coerce_typed_view_value(predicate.get("secondValue"), column_type)
        core = f"(({expr} >= {string_bound(parsed)}) & ({expr} <= {string_bound(parsed_second)}))"
        return f"({core}.fill_null(False) & {expr}.is_not_null())"

    if column_type == "integer" and type(parsed) is int and operator != "between":
        folded = _integer_out_of_128bit_predicate(operator, parsed, expr)
        if folded is not None:
            return folded

    lit = _format_typed_literal(script, parsed, column_type)
    if operator == "equals":
        core = f"({target} == {lit})"
    elif operator == "notEquals":
        core = f"({target} != {lit})"
    elif operator in {"gt", "gte", "lt", "lte"}:
        symbol = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[operator]
        core = f"({target} {symbol} {lit})"
    else:
        parsed_second = coerce_typed_view_value(predicate.get("secondValue"), column_type)
        if column_type == "integer" and type(parsed) is int and type(parsed_second) is int:
            low_part = _integer_out_of_128bit_predicate("gte", parsed, expr) or f"({target} >= {lit})"
            high_part = _integer_out_of_128bit_predicate("lte", parsed_second, expr) or (
                f"({target} <= {_format_typed_literal(script, parsed_second, column_type)})"
            )
            core = f"({low_part} & {high_part})"
        else:
            lit2 = _format_typed_literal(script, parsed_second, column_type)
            core = f"(({target} >= {lit}) & ({target} <= {lit2}))"

    if column_type == "float":
        return f"({core}.fill_null(False) & {expr}.is_not_null() & {expr}.is_not_nan().fill_null(False))"
    return f"({core}.fill_null(False) & {expr}.is_not_null())"


def _compile_filter_rows(script: GeneratedScript, model: Mapping[str, Any], index: int) -> list[str]:
    del index
    filters = model.get("filters", [])
    rules = model.get("sort", [])
    column_masks: list[str] = []

    for column_filter in filters:
        column = bound_column_name(column_filter["column"], "filterRows")
        expr = _col_expr(script, column)
        column_type = column_filter.get("type")
        conditions: list[str] = []
        value_filter = column_filter.get("valueFilter")
        if value_filter and (
            value_filter.get("selectedValues") or value_filter.get("includeNulls") or value_filter.get("includeNaN")
        ):
            parts: list[str] = []
            if value_filter.get("selectedValues"):
                try:
                    parsed_values = [
                        coerce_typed_view_value(value, column_type) for value in value_filter["selectedValues"]
                    ]
                except EngineError as error:
                    return [f"raise ValueError({str(error)!r})"]
                if column_type == "decimal":
                    _add_exact_decimal_filter_helper(script)
                    items = ", ".join(_format_typed_literal(script, val, column_type) for val in parsed_values)
                    parts.append(f"filter_decimal({expr}, df.collect_schema()[{column!r}], 'isin', [{items}])")
                elif column_type in {"datetime", "duration"}:
                    _add_exact_temporal_filter_helper(script)
                    items = ", ".join(_format_typed_literal(script, val, column_type) for val in parsed_values)
                    parts.append(f"filter_temporal({expr}, df.collect_schema()[{column!r}], 'isin', [{items}])")
                elif column_type == "string":
                    if any(type(val) is int for val in parsed_values):
                        dtype_ref = f"df.collect_schema()[{column!r}]"
                        parts.append(
                            f"{expr}.cast(pl.String).is_in(["
                            f"{dtype_ref}.categories[v] "
                            f"if type(v) is int and isinstance({dtype_ref}, pl.Enum) "
                            f"and 0 <= v < len({dtype_ref}.categories) "
                            f"else str(v) for v in {parsed_values!r} "
                            f"if not (type(v) is int and (not isinstance({dtype_ref}, pl.Enum) "
                            f"or not 0 <= v < len({dtype_ref}.categories)))"
                            f"])"
                        )
                    else:
                        items = [str(val) for val in parsed_values]
                        parts.append(f"{expr}.cast(pl.String).is_in({items!r})")
                elif column_type == "integer":
                    in_range = [val for val in parsed_values if type(val) is int and -(2**127) <= val < 2**128]
                    if not in_range:
                        parts.append("pl.lit(False)")
                    elif all(-(2**63) <= val <= 2**63 - 1 for val in in_range):
                        parts.append(f"{expr}.is_in({in_range!r})")
                    else:
                        sub = [f"({expr} == {_format_typed_literal(script, val, 'integer')})" for val in in_range]
                        parts.append("(" + " | ".join(sub) + ")")
                elif column_type == "float":
                    items = ", ".join(_format_typed_literal(script, val, column_type) for val in parsed_values)
                    parts.append(f"({expr}.is_not_nan() & {expr}.is_in([{items}]))")
                else:
                    items = ", ".join(_format_typed_literal(script, val, column_type) for val in parsed_values)
                    parts.append(f"{expr}.is_in([{items}])")
            if value_filter.get("includeNulls"):
                parts.append(f"{expr}.is_null()")
            if value_filter.get("includeNaN") and column_type == "float":
                parts.append(f"{expr}.is_nan()")
            if not parts:
                parts.append("pl.lit(False)")
            conditions.append("(" + " | ".join(parts) + ")" if len(parts) > 1 else parts[0])
        for predicate in column_filter.get("predicates", []):
            validate_view_predicate_operator(column_type, predicate.get("operator"))
            try:
                conditions.append(
                    _compile_predicate_expr(
                        script,
                        expr,
                        column,
                        predicate,
                        column_type,
                        is_string_raw=_is_string_raw(column_filter["column"]),
                    )
                )
            except EngineError as error:
                return [f"raise ValueError({str(error)!r})"]
        if conditions:
            joiner = " | " if column_filter.get("logic") == "or" else " & "
            column_masks.append("(" + joiner.join(conditions) + ")" if len(conditions) > 1 else conditions[0])

    lines: list[str] = []
    if rules:
        script.add_import("import polars as pl")
        sort_columns = [bound_column_name(rule["column"], "filterRows") for rule in rules]
        lines.append("sort_schema = df.collect_schema()")
        for rule_col in sort_columns:
            lines.extend(
                [
                    f"if {rule_col!r} not in sort_schema:",
                    "    raise ValueError('Filter Rows sort column is missing.')",
                    (
                        f"if not (sort_schema[{rule_col!r}].is_numeric() "
                        f"or sort_schema[{rule_col!r}].base_type() in "
                        "(pl.String, pl.Categorical, pl.Enum, pl.Boolean, pl.Date, pl.Datetime, pl.Duration)):"
                    ),
                    "    raise ValueError('Filter Rows sort column is not comparable.')",
                ]
            )
    if column_masks:
        joiner = " | " if model.get("logic") == "or" else " & "
        lines.append(f"df = df.filter({joiner.join(column_masks)})")
    if rules:
        sort_columns = [bound_column_name(rule["column"], "filterRows") for rule in rules]
        lines.extend(
            [
                f"df = df.sort({_cols_expr(script, sort_columns)},",
                f"    descending={[rule.get('direction', 'asc') == 'desc' for rule in rules]!r},",
                f"    nulls_last={[rule.get('nulls', 'last') == 'last' for rule in rules]!r},",
                "    maintain_order=True)",
            ]
        )
    return lines or ["df = df"]


def _compile_conditional_column(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    column = bound_column_name(params["column"], "conditionalColumn")
    expr = _col_expr(script, column)
    column_type = params["columnType"]
    mask = _compile_predicate_expr(script, expr, column, params["predicate"], column_type)
    output_dtype = "pl.String" if params["resultType"] == "string" else "pl.Boolean"
    result = (
        f"pl.when({mask}).then(pl.lit({params['trueValue']!r}, dtype={output_dtype}))"
        f".otherwise(pl.lit({params['falseValue']!r}, dtype={output_dtype}))"
    )
    if params["predicate"]["operator"] not in {"isNull", "isNotNull", "isNaN", "isNotNaN"}:
        missing = f"{expr}.is_null()"
        if column_type == "float":
            missing += f" | {expr}.is_nan().fill_null(False)"
        result = (
            f"pl.when({missing}).then(pl.lit({params['missingValue']!r}, dtype={output_dtype})).otherwise({result})"
        )
    return [f"df = df.with_columns(({result}).alias({params['newColumn']!r}))"]


# ---------------------------------------------------------------------------
# Expression / CASE WHEN
# ---------------------------------------------------------------------------


_POLARS_EXPRESSION_DTYPES = {
    "number": "Float64",
    "float": "Float64",
    "string": "String",
    "boolean": "Boolean",
}


def _compile_expression(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    target = str(params["newColumn"])
    result_type = str(params["resultType"])
    value_type = {"float": "number", "string": "string", "boolean": "boolean"}[result_type]
    lines: list[str] = []
    counter = 0

    def compile_node(node: Mapping[str, Any], expected: str) -> str:
        nonlocal counter
        variable = f"expression_value_{counter}"
        counter += 1
        kind = node["kind"]
        node_type = expression_node_type(node)
        if kind == "literal":
            dtype = expected if node_type == "null" else node_type
            dtype_name = _POLARS_EXPRESSION_DTYPES[dtype]
            value = node["value"]
            if value is None:
                lines.append(f"{variable} = pl.lit(None, dtype=pl.{dtype_name})")
            elif dtype == "number":
                lines.append(f"{variable} = pl.lit({float(value)!r}, dtype=pl.Float64)")
            else:
                lines.append(f"{variable} = pl.lit({value!r}, dtype=pl.{dtype_name})")
            return variable
        if kind in {"column", "condition"}:
            column = bound_column_name(node["column"], "expression")
            expression = _col_expr(script, column)
            if kind == "condition":
                mask = _compile_predicate_expr(script, expression, column, node["predicate"], node["columnType"])
                lines.append(f"{variable} = {mask}")
                return variable
            if node_type == "number":
                _add_polars_expression_helper(script, "numeric_values")
                lines.append(f"{variable} = numeric_values({expression})")
            elif node_type == "string":
                lines.append(f"{variable} = ({expression}).cast(pl.String)")
            else:
                lines.append(f"{variable} = ({expression}).cast(pl.Boolean)")
            return variable
        if kind == "binary":
            left = compile_node(node["left"], "number")
            right = compile_node(node["right"], "number")
            _add_polars_expression_helper(script, "arithmetic_values")
            lines.append(f"{variable} = arithmetic_values({left}, {right}, {str(node['operator'])!r})")
            return variable
        if kind == "call":
            function = str(node["function"])
            arguments = node["arguments"]
            if function in {"abs", "round", "clip", "log", "sqrt"}:
                value = compile_node(arguments[0], "number")
                if function == "abs":
                    lines.append(f"{variable} = ({value}).abs()")
                elif function == "round":
                    digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
                    lines.append(f"{variable} = ({value}).round({digits})")
                elif function == "clip":
                    minimum = float(arguments[1]["value"])
                    maximum = float(arguments[2]["value"])
                    lines.append(f"{variable} = ({value}).clip({minimum!r}, {maximum!r})")
                else:
                    helper = "log_values" if function == "log" else "sqrt_values"
                    _add_polars_expression_helper(script, helper)
                    lines.append(f"{variable} = {helper}({value})")
                return variable
            if function == "coalesce":
                values = [compile_node(argument, expected) for argument in arguments]
                lines.append(f"{variable} = pl.coalesce([{', '.join(values)}])")
                return variable
            if function in {"lower", "upper", "trim"}:
                value = compile_node(arguments[0], "string")
                method = {
                    "lower": "to_lowercase",
                    "upper": "to_uppercase",
                    "trim": "strip_chars",
                }[function]
                if function == "trim":
                    lines.append(f'{variable} = ({value}).str.strip_chars(" \\t\\n\\r\\v\\f")')
                else:
                    lines.append(f"{variable} = ({value}).str.{method}()")
                return variable
            if function == "length":
                value = compile_node(arguments[0], "string")
                lines.append(f"{variable} = ({value}).str.len_chars().cast(pl.Float64)")
                return variable
            if function == "concat":
                values = [compile_node(argument, "string") for argument in arguments]
                lines.append(f"{variable} = pl.concat_str([{', '.join(values)}], separator='', ignore_nulls=False)")
                return variable
            raise ValueError(f"Unsupported expression function: {function}")
        if kind == "logic":
            operands = [compile_node(operand, "boolean") for operand in node["operands"]]
            _add_polars_expression_helper(script, "logic_values")
            lines.append(f"{variable} = logic_values([{', '.join(operands)}], {str(node['operator'])!r})")
            return variable
        if kind == "case":
            pairs = []
            for branch in node["branches"]:
                condition = compile_node(branch["when"], "boolean")
                cond_expr = (
                    condition
                    if branch["when"]["kind"] in {"condition", "logic"}
                    else f"({condition}).fill_null(False).cast(pl.Boolean)"
                )
                value = compile_node(branch["then"], expected)
                pairs.append((cond_expr, value))
            otherwise = compile_node(node["otherwise"], expected)
            first_condition, first_value = pairs[0]
            lines.append(f"{variable} = pl.when({first_condition}).then({first_value})")
            for condition, value in pairs[1:]:
                lines.append(f"{variable} = ({variable}).when({condition}).then({value})")
            lines.append(f"{variable} = ({variable}).otherwise({otherwise})")
            return variable
        raise ValueError(f"Unsupported expression node: {kind}")

    result = compile_node(params["expression"], value_type)
    if result_type == "float":
        cast_expression = f"({result}).cast(pl.Float64).fill_nan(None)"
    elif result_type == "string":
        cast_expression = f"({result}).cast(pl.String)"
    else:
        cast_expression = f"({result}).cast(pl.Boolean)"
    lines.append(f"df = df.with_columns({cast_expression}.alias({target!r}))")
    return lines


# ---------------------------------------------------------------------------
# Fill Missing Values
# ---------------------------------------------------------------------------


def _compile_fill_missing(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    lines: list[str] = []
    for reference in selected_bound_columns(params, "fillMissingValues"):
        single = dict(params)
        single.pop("columns", None)
        single["column"] = reference
        lines.extend(_compile_fill_missing_one(script, single))
    return lines


def _compile_fill_missing_one(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    column = bound_column_name(params["column"], "fillMissingValues")
    replacement = params["replacement"]
    kind = replacement.get("kind")

    if kind == "fallbackColumns":
        fallbacks = [bound_column_name(ref, "fillMissingValues") for ref in replacement["columns"]]
        _add_fill_from_columns_helper(script)
        return [f"df = fill_from_columns(df, {column!r}, {fallbacks!r})"]

    if kind == "directional":
        order_rules = [
            {**rule, "column": bound_column_name(rule["column"], "fillMissingValues")}
            for rule in replacement["orderBy"]
        ]
        _add_fill_directional_helper(script)
        return [
            f"df = fill_directional(df, {column!r}, {order_rules!r}, "
            f"{replacement['direction']!r}, {replacement.get('maxGap')!r})"
        ]

    if kind == "groupedStatistic":
        keys = [bound_column_name(ref, "fillMissingValues") for ref in replacement["keys"]]
        statistic = str(replacement["statistic"])
        family, _ = _ref_family(params["column"])
        _add_fill_grouped_statistic_helper(script, statistic, family)
        return [f"df = fill_grouped_{statistic.lower()}(df, {column!r}, {keys!r})"]

    if kind == "linearInterpolation":
        coordinate = bound_column_name(replacement["coordinate"], "fillMissingValues")
        _add_fill_linear_interpolation_helper(script)
        return [f"df = fill_linear_interpolation(df, {column!r}, {coordinate!r}, {replacement.get('maxGap')!r})"]

    family, _ = _ref_family(params["column"])
    expr = _col_expr(script, column)
    clean_expr = f"{expr}.fill_nan(None)" if family == "float" else expr

    if kind == "mean":
        _add_has_missing_helper(script)
        _add_stable_float_mean_helper(script)
        lines: list[str] = []
        if family != "float":
            lines.extend(
                [
                    f"if not df.collect_schema()[{column!r}].is_float():",
                    "    raise ValueError('Mean fill requires a floating-point column.')",
                ]
            )
        lines.extend(
            [
                f"values = {expr}.fill_nan(None)",
                "if has_missing(df, values):",
                "    mean_value = stable_float_mean(df, values)",
                f"    fill_literal = pl.lit(mean_value).cast(df.collect_schema()[{column!r}], strict=True)",
                f"    df = df.with_columns(values.fill_null(fill_literal).alias({column!r}))",
            ]
        )
        return lines

    if kind == "mostFrequent":
        _add_has_missing_helper(script)
        _add_most_frequent_helper(script)
        value_expr = (
            clean_expr
            if family is not None
            else f"{expr}.fill_nan(None) if df.collect_schema()[{column!r}].is_float() else {expr}"
        )
        return [
            f"values = {value_expr}",
            "if has_missing(df, values):",
            f"    mode_value = most_frequent(df, {column!r}, values)",
            f"    fill_literal = pl.lit(mode_value).cast(df.collect_schema()[{column!r}], strict=True)",
            f"    df = df.with_columns(values.fill_null(fill_literal).alias({column!r}))",
        ]

    if kind == "median":
        if family == "float":
            return [
                f"values = {clean_expr}",
                "median_frame = df.select(values.median().alias('median_value'))",
                (
                    "median_value = (median_frame.collect(engine='streaming') if isinstance(median_frame, "
                    "pl.LazyFrame) else median_frame).item()"
                ),
                "if median_value is None or (isinstance(median_value, float) and median_value != median_value):",
                (
                    "    raise ValueError('Cannot fill with the median because the selected column has no present "
                    "numeric values.')"
                ),
                (
                    f"df = df.with_columns(values.fill_null(pl.lit(median_value)"
                    f".cast(df.collect_schema()[{column!r}], strict=True)).alias({column!r}))"
                ),
            ]
        if family == "integer":
            _add_middle_values_helper(script)
            return [
                f"lower, upper = middle_values(df, {expr})",
                "total = int(lower) + int(upper)",
                "if total % 2:",
                (
                    "    raise ValueError('The integer median is fractional. Cast the column to float or decimal "
                    "before filling missing values.')"
                ),
                (
                    f"df = df.with_columns({expr}.fill_null(pl.lit(total // 2)"
                    f".cast(df.collect_schema()[{column!r}], strict=True)).alias({column!r}))"
                ),
            ]
        if family == "decimal":
            script.add_import("from decimal import Decimal, localcontext")
            _add_middle_values_helper(script)
            _add_decimal_at_scale_helper(script)
            return [
                f"dtype = df.collect_schema()[{column!r}]",
                f"lower, upper = middle_values(df, {expr})",
                "precision, scale = int(dtype.precision or 38), int(dtype.scale or 0)",
                "with localcontext() as context:",
                (
                    "    context.prec = max(80, precision + scale + 4, len(lower.as_tuple().digits) + "
                    "len(upper.as_tuple().digits) + scale + 4)"
                ),
                "    median_value = decimal_at_scale((lower + upper) / Decimal(2), precision, scale)",
                (
                    f"df = df.with_columns({expr}.fill_null("
                    f"pl.lit(median_value).cast(dtype, strict=True)).alias({column!r}))"
                ),
            ]
        # Generic fallback when column family wasn't recorded.
        script.add_import("from decimal import Decimal, localcontext")
        _add_middle_values_helper(script)
        _add_decimal_at_scale_helper(script)
        return [
            f"dtype = df.collect_schema()[{column!r}]",
            f"values = {expr}.fill_nan(None) if dtype.is_float() else {expr}",
            "if dtype.is_float():",
            "    median_frame = df.select(values.median().alias('median_value'))",
            (
                "    median_value = (median_frame.collect(engine='streaming') if isinstance(median_frame, "
                "pl.LazyFrame) else median_frame).item()"
            ),
            "    if median_value is None or (isinstance(median_value, float) and median_value != median_value):",
            (
                "        raise ValueError('Cannot fill with the median because the selected column has no present "
                "numeric values.')"
            ),
            "elif dtype.is_integer():",
            "    lower, upper = middle_values(df, values)",
            "    total = int(lower) + int(upper)",
            "    if total % 2:",
            (
                "        raise ValueError('The integer median is fractional. Cast the column to float or decimal "
                "before filling missing values.')"
            ),
            "    median_value = total // 2",
            "elif dtype.base_type() == pl.Decimal:",
            "    lower, upper = middle_values(df, values)",
            "    precision, scale = int(dtype.precision or 38), int(dtype.scale or 0)",
            "    with localcontext() as context:",
            (
                "        context.prec = max(80, precision + scale + 4, len(lower.as_tuple().digits) + "
                "len(upper.as_tuple().digits) + scale + 4)"
            ),
            "        median_value = decimal_at_scale((lower + upper) / Decimal(2), precision, scale)",
            "else:",
            "    raise ValueError('Cannot calculate a numeric median for Polars type ' + str(dtype) + '.')",
            f"df = df.with_columns(values.fill_null(pl.lit(median_value).cast(dtype, strict=True)).alias({column!r}))",
        ]

    # Literal value fill.
    fill_value_expr = generated_fill_replacement_expression(replacement)
    add_imports_for_fill_expression(script, fill_value_expr)

    if family == "string":
        _add_has_missing_helper(script)
        return [
            f"dtype = df.collect_schema()[{column!r}]",
            "if dtype != pl.String:",
            f"    if has_missing(df, {expr}):",
            (
                f"        df = df.with_columns({expr}.cast(pl.String)"
                f".fill_null(pl.lit({fill_value_expr}).cast(pl.String)).alias({column!r}))"
            ),
            "else:",
            f"    df = df.with_columns({expr}.fill_null(pl.lit({fill_value_expr}).cast(pl.String)).alias({column!r}))",
        ]
    if family == "decimal":
        script.add_import("from decimal import Decimal")
        _add_decimal_at_scale_helper(script)
        return [
            f"dtype = df.collect_schema()[{column!r}]",
            (
                f"fill_value = decimal_at_scale(Decimal({fill_value_expr}), "
                "int(dtype.precision or 38), int(dtype.scale or 0))"
            ),
            f"df = df.with_columns({expr}.fill_null(pl.lit(fill_value).cast(dtype, strict=True)).alias({column!r}))",
        ]
    if family == "datetime":
        return [
            f"dtype = df.collect_schema()[{column!r}]",
            f"fill_value = {fill_value_expr}",
            (
                "if (fill_value.tzinfo is not None and fill_value.utcoffset() is not None) != (dtype.time_zone is "
                "not None):"
            ),
            "    expected = 'timezone-aware' if dtype.time_zone is not None else 'timezone-naive'",
            "    raise ValueError(f'The replacement datetime must be {expected} to match the selected column.')",
            f"df = df.with_columns({expr}.fill_null(pl.lit(fill_value).cast(dtype, strict=True)).alias({column!r}))",
        ]
    if family == "null":
        return [f"df = df.with_columns({expr}.fill_null(pl.lit({fill_value_expr})).alias({column!r}))"]
    if family in {"integer", "float", "boolean", "date"}:
        return [
            f"df = df.with_columns({clean_expr}.fill_null("
            f"pl.lit({fill_value_expr}).cast(df.collect_schema()[{column!r}], strict=True)).alias({column!r}))"
        ]
    # Generic fallback when no family was recorded.
    script.add_import("from decimal import Decimal")
    _add_has_missing_helper(script)
    _add_decimal_at_scale_helper(script)
    return [
        f"dtype = df.collect_schema()[{column!r}]",
        f"values = {expr}.fill_nan(None) if dtype.is_float() else {expr}",
        f"fill_value = {fill_value_expr}",
        "if dtype.base_type() == pl.Decimal:",
        "    fill_value = decimal_at_scale(Decimal(fill_value), int(dtype.precision or 38), int(dtype.scale or 0))",
        "elif dtype.base_type() == pl.Datetime:",
        (
            "    if (fill_value.tzinfo is not None and fill_value.utcoffset() is not None) != (dtype.time_zone is "
            "not None):"
        ),
        "        expected = 'timezone-aware' if dtype.time_zone is not None else 'timezone-naive'",
        "        raise ValueError(f'The replacement datetime must be {expected} to match the selected column.')",
        "if dtype.base_type() in (pl.Categorical, pl.Enum):",
        "    if has_missing(df, values):",
        (
            "        df = df.with_columns(values.cast(pl.String)"
            f".fill_null(pl.lit(fill_value).cast(pl.String)).alias({column!r}))"
        ),
        "else:",
        "    fill_literal = pl.lit(fill_value) if dtype == pl.Null else pl.lit(fill_value).cast(dtype, strict=True)",
        f"    df = df.with_columns(values.fill_null(fill_literal).alias({column!r}))",
    ]


# ---------------------------------------------------------------------------
# Rounding, Floor, Ceil, Min-Max Scale
# ---------------------------------------------------------------------------


def _add_localize_wall_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "localize_wall",
        [
            "def localize_wall(values, timezone, unit):",
            '    """Interpret wall-clock values in a timezone, shifting gaps forward and picking early folds."""',
            "    localized = values.dt.replace_time_zone(timezone, ambiguous='earliest', non_existent='null')",
            "    probe = values.dt.offset_by('-1d').dt.replace_time_zone("
            "timezone, ambiguous='earliest', non_existent='null')",
            "    offset = probe.dt.base_utc_offset() + probe.dt.dst_offset()",
            "    shifted = (",
            "        (values - offset.cast(pl.Duration(unit)))",
            "        .dt.replace_time_zone('UTC')",
            "        .dt.convert_time_zone(timezone)",
            "    )",
            "    return pl.when(values.is_null()).then(None).otherwise(pl.coalesce(localized, shifted))",
        ],
    )


def _polars_offset_code(unit: str, amount: int) -> str:
    if unit == "year":
        return f"{amount}y"
    if unit == "quarter":
        return f"{amount}q"
    if unit == "month":
        return f"{amount}mo"
    days = amount * (7 if unit == "week" else 1)
    return f"{days}d"


def _compile_datetime_operation(
    script: GeneratedScript,
    kind: str,
    params: Mapping[str, Any],
    *,
    positional: bool = False,
) -> list[str]:
    del positional
    if kind == "extractDatetimePart":
        ref = params["column"]
        column = bound_column_name(ref, kind)
        target = str(params.get("newColumn") or column)
        family, _, _ = _polars_ref_details(ref)
        part = str(params["part"])
        expr = _col_expr(script, column)
        if part in {"hour", "minute", "second"}:
            if family == "date":
                script.add_import("import polars as pl")
                expr = f"{expr}.cast(pl.Datetime('us'))"
            elif family != "datetime":
                script.add_import("import polars as pl")
                return [
                    f"values = {expr}",
                    f"if df.collect_schema()[{column!r}].base_type() == pl.Date:",
                    "    values = values.cast(pl.Datetime('us'))",
                    f"df = df.with_columns(values.dt.{part}().alias({target!r}))",
                ]
        return [f"df = df.with_columns({expr}.dt.{part}().alias({target!r}))"]

    if kind == "truncateDatetime":
        ref = params["column"]
        column = bound_column_name(ref, kind)
        target = str(params.get("newColumn") or column)
        family, _, _ = _polars_ref_details(ref)
        part = str(params["part"])
        code = {
            "year": "1y",
            "month": "1mo",
            "week": "1w",
            "day": "1d",
            "hour": "1h",
            "minute": "1m",
        }[part]
        expr = _col_expr(script, column)
        if part in {"hour", "minute"}:
            if family == "date":
                return [f"df = df.with_columns({expr}.alias({target!r}))"]
            if family != "datetime":
                script.add_import("import polars as pl")
                return [
                    f"values = {expr}",
                    f"if df.collect_schema()[{column!r}].base_type() != pl.Date:",
                    f"    values = values.dt.truncate({code!r})",
                    f"df = df.with_columns(values.alias({target!r}))",
                ]
        return [f"df = df.with_columns({expr}.dt.truncate({code!r}).alias({target!r}))"]

    if kind == "dateDiff":
        start_ref = params["startColumn"]
        end_ref = params["endColumn"]
        start_column = bound_column_name(start_ref, kind)
        end_column = bound_column_name(end_ref, kind)
        target = str(params["newColumn"])
        unit = str(params["unit"])
        divisor = {"day": 86_400_000_000.0, "hour": 3_600_000_000.0, "second": 1_000_000.0}[unit]
        start_family, start_tz, _ = _polars_ref_details(start_ref)
        end_family, end_tz, _ = _polars_ref_details(end_ref)
        start_expr = _col_expr(script, start_column)
        end_expr = _col_expr(script, end_column)
        script.add_import("import polars as pl")
        start_known = start_family == "date" or (start_family == "datetime" and start_tz is not _UNSET_TZ)
        end_known = end_family == "date" or (end_family == "datetime" and end_tz is not _UNSET_TZ)
        if start_known and end_known:
            aware = (start_family == "datetime" and start_tz is not None) or (
                end_family == "datetime" and end_tz is not None
            )
            if aware:
                start_cmp = f"{start_expr}.dt.convert_time_zone('UTC').cast(pl.Datetime('us', 'UTC'))"
                end_cmp = f"{end_expr}.dt.convert_time_zone('UTC').cast(pl.Datetime('us', 'UTC'))"
            else:
                start_cmp = f"{start_expr}.cast(pl.Datetime('us'))"
                end_cmp = f"{end_expr}.cast(pl.Datetime('us'))"
            return [
                f"start_values = {start_cmp}",
                f"end_values = {end_cmp}",
                "df = df.with_columns(((end_values - start_values).dt.total_microseconds().cast(pl.Float64) / "
                f"{divisor!r}).alias({target!r}))",
            ]
        return [
            "schema = df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema",
            f"start_dtype = schema[{start_column!r}]",
            f"end_dtype = schema[{end_column!r}]",
            "start_aware = isinstance(start_dtype, pl.Datetime) and start_dtype.time_zone is not None",
            "end_aware = isinstance(end_dtype, pl.Datetime) and end_dtype.time_zone is not None",
            "if start_aware != end_aware:",
            "    raise ValueError('Date difference requires matching timezone awareness.')",
            f"start_values = {start_expr}",
            f"end_values = {end_expr}",
            "if start_aware:",
            "    start_values = start_values.dt.convert_time_zone('UTC').cast(pl.Datetime('us', 'UTC'))",
            "    end_values = end_values.dt.convert_time_zone('UTC').cast(pl.Datetime('us', 'UTC'))",
            "else:",
            "    start_values = start_values.cast(pl.Datetime('us'))",
            "    end_values = end_values.cast(pl.Datetime('us'))",
            "df = df.with_columns(((end_values - start_values).dt.total_microseconds().cast(pl.Float64) / "
            f"{divisor!r}).alias({target!r}))",
        ]

    if kind == "dateAdd":
        ref = params["column"]
        column = bound_column_name(ref, kind)
        target = str(params.get("newColumn") or column)
        family, timezone, unit_name = _polars_ref_details(ref)
        amount = int(params["amount"])
        unit = str(params["unit"])
        clock_seconds = {"hour": 3600, "minute": 60, "second": 1}.get(unit)
        expr = _col_expr(script, column)
        if clock_seconds is None and amount == 0:
            return [f"df = df.with_columns({expr}.alias({target!r}))"]
        if clock_seconds is not None:
            seconds = amount * clock_seconds
            if family == "date":
                script.add_import("import polars as pl")
                shifted = f"({expr}.cast(pl.Datetime('us')) + pl.duration(seconds={seconds}, time_unit='us'))"
                return [f"df = df.with_columns({shifted}.alias({target!r}))"]
            if family == "datetime" and timezone is not _UNSET_TZ and unit_name is not None:
                script.add_import("import polars as pl")
                shifted = f"({expr} + pl.duration(seconds={seconds}, time_unit={unit_name!r}))"
                return [f"df = df.with_columns({shifted}.alias({target!r}))"]
            script.add_import("import polars as pl")
            return [
                f"dtype = (df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema)[{column!r}]",
                f"values = {expr}",
                "time_unit = 'us' if dtype == pl.Date else dtype.time_unit",
                "values = values.cast(pl.Datetime('us')) if dtype == pl.Date else values",
                "df = df.with_columns((values + "
                f"pl.duration(seconds={seconds}, time_unit=time_unit)).alias({target!r}))",
            ]
        offset_code = _polars_offset_code(unit, amount)
        if family == "date":
            return [f"df = df.with_columns({expr}.dt.offset_by({offset_code!r}).alias({target!r}))"]
        if family == "datetime" and timezone is not _UNSET_TZ and unit_name is not None:
            if timezone is None:
                return [f"df = df.with_columns({expr}.dt.offset_by({offset_code!r}).alias({target!r}))"]
            _add_localize_wall_helper(script)
            return [
                f"wall = {expr}.dt.replace_time_zone(None).dt.offset_by({offset_code!r})",
                f"df = df.with_columns(localize_wall(wall, {timezone!r}, {unit_name!r}).alias({target!r}))",
            ]
        script.add_import("import polars as pl")
        _add_localize_wall_helper(script)
        return [
            f"dtype = (df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema)[{column!r}]",
            f"values = {expr}",
            "if dtype == pl.Date:",
            f"    values = values.dt.offset_by({offset_code!r})",
            "else:",
            "    timezone = dtype.time_zone",
            "    wall = values.dt.replace_time_zone(None) if timezone is not None else values",
            f"    shifted = wall.dt.offset_by({offset_code!r})",
            "    values = localize_wall(shifted, timezone, dtype.time_unit) if timezone is not None else shifted",
            f"df = df.with_columns(values.alias({target!r}))",
        ]

    if kind == "convertTimezone":
        ref = params["column"]
        column = bound_column_name(ref, kind)
        target = str(params.get("newColumn") or column)
        family, timezone, _ = _polars_ref_details(ref)
        expr = _col_expr(script, column)
        destination = str(params["timezone"])
        if family == "date":
            return ["raise ValueError('Timezone conversion requires a datetime column.')"]
        if family == "datetime" and timezone is not _UNSET_TZ:
            if timezone is None:
                return [
                    f"df = df.with_columns({expr}.dt.replace_time_zone('UTC')"
                    f".dt.convert_time_zone({destination!r}).alias({target!r}))"
                ]
            return [f"df = df.with_columns({expr}.dt.convert_time_zone({destination!r}).alias({target!r}))"]
        script.add_import("import polars as pl")
        return [
            f"dtype = (df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema)[{column!r}]",
            "if not isinstance(dtype, pl.Datetime):",
            "    raise ValueError('Timezone conversion requires a datetime column.')",
            f"values = {expr}",
            "if dtype.time_zone is None:",
            "    values = values.dt.replace_time_zone('UTC')",
            f"df = df.with_columns(values.dt.convert_time_zone({destination!r}).alias({target!r}))",
        ]
    raise EngineError(f"Polars cannot compile transformation: {kind}")


def _compile_text_operation(script: GeneratedScript, kind: str, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], kind)
    target = params.get("newColumn", column)
    raw_type = params["column"].get("rawType") if isinstance(params["column"], Mapping) else None
    col_expr = _col_expr(script, column)
    base = col_expr if raw_type in {"String", "Utf8"} else f"{col_expr}.cast(pl.String)"
    if kind == "findReplace":
        expr = (
            f"{base}.str.replace_all({params['find']!r}, {params['replacement']!r}, "
            f"literal={not params.get('regex', False)!r})"
        )
    elif kind == "stripText":
        expr = f"{base}.str.strip_chars({params.get('characters') or DEFAULT_STRIP_CHARACTERS!r})"
    elif kind == "splitText":
        expr = f"{base}.str.split({params['delimiter']!r}).list.get({params['index']!r}, null_on_oob=True)"
    elif kind == "capitalizeText":
        expr = f"({base}.str.slice(0, 1).str.to_uppercase() + {base}.str.slice(1).str.to_lowercase())"
    elif kind == "lowerText":
        expr = f"{base}.str.to_lowercase()"
    else:
        expr = f"{base}.str.to_uppercase()"
    return [f"df = df.with_columns({expr}.alias({target!r}))"]


def _add_bin_cuts_expr_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "bin_from_cuts",
        [
            "def bin_from_cuts(col, cuts, is_float):",
            '    """Build a 1-based Int64 Polars bin expression from ordered cut thresholds."""',
            (
                "    expr = pl.when(col.is_null() | ~col.is_finite()).then(None) if is_float else "
                "pl.when(col.is_null()).then(None)"
            ),
            "    for idx, cut in enumerate(cuts, start=1):",
            "        expr = expr.when(col <= cut).then(idx)",
            "    return expr.otherwise(len(cuts) + 1).cast(pl.Int64)",
        ],
    )


def _add_bin_exact_helper(script: GeneratedScript, method: str) -> None:
    script.add_import("import math")
    script.add_import("from bisect import bisect_left")
    script.add_import("from decimal import Decimal")
    script.add_import("from fractions import Fraction")
    if method == "quantile":
        script.add_helper(
            "bin_quantile_values",
            [
                "def bin_quantile_values(values, count, exact):",
                '    """Compute 1-based quantile bins for finite exact or floating-point values."""',
                "    def to_num(v):",
                '        """Parse one finite numeric scalar or return None."""',
                "        if v is None or isinstance(v, bool):",
                "            return None",
                "        if exact:",
                "            if isinstance(v, Decimal):",
                "                return Fraction(v) if v.is_finite() else None",
                (
                    "            return Fraction(v) if isinstance(v, int) or (isinstance(v, float) and "
                    "math.isfinite(v)) else None"
                ),
                "        f = float(v)",
                "        return f if math.isfinite(f) else None",
                "    parsed = [to_num(v) for v in values]",
                "    ordered = sorted(x for x in parsed if x is not None)",
                "    if not ordered:",
                "        return [None] * len(values)",
                "    n = len(ordered)",
                "    cuts = []",
                "    for i in range(1, count):",
                "        pos = Fraction((n - 1) * i, count)",
                "        lo = pos.numerator // pos.denominator",
                "        rem = pos - lo",
                "        a, b = ordered[lo], ordered[lo + 1] if rem else ordered[lo]",
                "        cuts.append(a + (b - a) * rem if exact else a * (1.0 - float(rem)) + b * float(rem))",
                "    return [None if x is None else 1 + bisect_left(cuts, x) for x in parsed]",
            ],
        )
        return
    if method == "equalWidth":
        script.add_helper(
            "bin_equal_width_exact",
            [
                "def bin_equal_width_exact(values, count):",
                '    """Compute 1-based equal-width bins for exact Decimal values."""',
                "    parsed = [Fraction(v) if isinstance(v, Decimal) and v.is_finite() else None for v in values]",
                "    nums = [x for x in parsed if x is not None]",
                "    if not nums:",
                "        return [None] * len(values)",
                "    lo, hi = min(nums), max(nums)",
                "    cuts = [] if lo == hi else [lo + (hi - lo) * Fraction(i, count) for i in range(1, count)]",
                "    return [None if x is None else 1 + bisect_left(cuts, x) for x in parsed]",
            ],
        )
        return
    script.add_helper(
        "bin_custom_exact",
        [
            "def bin_custom_exact(values, thresholds):",
            '    """Compute 1-based custom-threshold bins for exact Decimal values."""',
            (
                "    cuts = [Fraction(t) if isinstance(t, int) and not isinstance(t, bool) else "
                "Fraction(str(float(t))) for t in thresholds]"
            ),
            (
                "    return [None if not (isinstance(v, Decimal) and v.is_finite()) else 1 + bisect_left(cuts, "
                "Fraction(v)) for v in values]"
            ),
        ],
    )


def _compile_bin_column(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "binColumn")
    target = str(params["newColumn"])
    method = str(params["method"])
    family, _ = _ref_family(params["column"])
    script.add_import("import polars as pl")
    column_expr = _col_expr(script, column)

    if method == "custom":
        thresholds = list(params["thresholds"])
        if family == "decimal":
            _add_bin_exact_helper(script, "custom")
            return [
                (
                    f"values = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select({column_expr})"
                    ".collect(engine='streaming').to_series().to_list()"
                ),
                (
                    f"df = df.with_columns(pl.lit(pl.Series({target!r}, bin_custom_exact(values, {thresholds!r}),"
                    f" dtype=pl.Int64)).alias({target!r}))"
                ),
            ]
        if family == "integer":
            cuts = [
                math.floor(float(t)) if not isinstance(t, int) or isinstance(t, bool) else int(t) for t in thresholds
            ]
            _add_bin_cuts_expr_helper(script)
            return [f"df = df.with_columns(bin_from_cuts({column_expr}, {cuts!r}, False).alias({target!r}))"]
        if family == "float":
            cuts = [float(t) for t in thresholds]
            _add_bin_cuts_expr_helper(script)
            return [f"df = df.with_columns(bin_from_cuts({column_expr}, {cuts!r}, True).alias({target!r}))"]
        _add_bin_cuts_expr_helper(script)
        _add_bin_exact_helper(script, "custom")
        float_cuts = [float(t) for t in thresholds]
        int_cuts = [
            math.floor(float(t)) if not isinstance(t, int) or isinstance(t, bool) else int(t) for t in thresholds
        ]
        return [
            f"dtype = (df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema)[{column!r}]",
            "if dtype.base_type() == pl.Decimal:",
            (
                f"    values = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select({column_expr})"
                ".collect(engine='streaming').to_series().to_list()"
            ),
            (
                f"    df = df.with_columns(pl.lit(pl.Series({target!r}, bin_custom_exact(values, {thresholds!r}),"
                f" dtype=pl.Int64)).alias({target!r}))"
            ),
            "else:",
            f"    cuts = {int_cuts!r} if dtype.is_integer() else {float_cuts!r}",
            f"    df = df.with_columns(bin_from_cuts({column_expr}, cuts, dtype.is_float()).alias({target!r}))",
        ]

    if method == "equalWidth":
        count = int(params["binCount"])
        if family == "decimal":
            _add_bin_exact_helper(script, "equalWidth")
            return [
                (
                    f"values = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select({column_expr})"
                    ".collect(engine='streaming').to_series().to_list()"
                ),
                (
                    f"df = df.with_columns(pl.lit(pl.Series({target!r}, bin_equal_width_exact(values, {count!r}),"
                    f" dtype=pl.Int64)).alias({target!r}))"
                ),
            ]
        if family == "float":
            _add_bin_cuts_expr_helper(script)
            return [
                f"col = {column_expr}",
                "finite = col.filter(col.is_finite())",
                (
                    "lo, hi = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select(finite.min().alias('lo')"
                    ", finite.max().alias('hi')).collect(engine='streaming').row(0)"
                ),
                "if lo is None:",
                f"    df = df.with_columns(pl.lit(None, dtype=pl.Int64).alias({target!r}))",
                "else:",
                (
                    f"    cuts = [] if lo == hi else [lo * (1.0 - i / {count}) + hi * (i / {count}) for i in "
                    f"range(1, {count})]"
                ),
                f"    df = df.with_columns(bin_from_cuts(col, cuts, True).alias({target!r}))",
            ]
        if family == "integer":
            _add_bin_cuts_expr_helper(script)
            return [
                f"col = {column_expr}",
                (
                    "lo, hi = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select(col.min().alias('lo'), "
                    "col.max().alias('hi')).collect(engine='streaming').row(0)"
                ),
                "if lo is None:",
                f"    df = df.with_columns(pl.lit(None, dtype=pl.Int64).alias({target!r}))",
                "else:",
                f"    cuts = [] if lo == hi else [lo + ((hi - lo) * i) // {count} for i in range(1, {count})]",
                f"    df = df.with_columns(bin_from_cuts(col, cuts, False).alias({target!r}))",
            ]
        _add_bin_cuts_expr_helper(script)
        _add_bin_exact_helper(script, "equalWidth")
        return [
            f"dtype = (df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema)[{column!r}]",
            "if dtype.base_type() == pl.Decimal:",
            (
                f"    values = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select({column_expr})"
                ".collect(engine='streaming').to_series().to_list()"
            ),
            (
                f"    df = df.with_columns(pl.lit(pl.Series({target!r}, bin_equal_width_exact(values, {count!r}),"
                f" dtype=pl.Int64)).alias({target!r}))"
            ),
            "else:",
            f"    col = {column_expr}",
            "    valid = col.filter(col.is_finite()) if dtype.is_float() else col",
            (
                "    lo, hi = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select(valid.min().alias('lo'),"
                " valid.max().alias('hi')).collect(engine='streaming').row(0)"
            ),
            "    if lo is None:",
            f"        df = df.with_columns(pl.lit(None, dtype=pl.Int64).alias({target!r}))",
            "    else:",
            (
                f"        cuts = [] if lo == hi else ([lo + ((hi - lo) * i) // {count} for i in range(1, {count})"
                f"] if dtype.is_integer() else [lo * (1.0 - i / {count}) + hi * (i / {count}) for i in range(1, "
                f"{count})])"
            ),
            f"        df = df.with_columns(bin_from_cuts(col, cuts, dtype.is_float()).alias({target!r}))",
        ]

    count = 4 if str(params["quantile"]) == "quartiles" else 10
    _add_bin_exact_helper(script, "quantile")
    return [
        f"dtype = (df.collect_schema() if isinstance(df, pl.LazyFrame) else df.schema)[{column!r}]",
        "exact = dtype.is_integer() or dtype.base_type() == pl.Decimal",
        (
            f"values = (df if isinstance(df, pl.LazyFrame) else df.lazy()).select({column_expr})"
            ".collect(engine='streaming').to_series().to_list()"
        ),
        f"bins = bin_quantile_values(values, {count!r}, exact)",
        f"df = df.with_columns(pl.lit(pl.Series({target!r}, bins, dtype=pl.Int64)).alias({target!r}))",
    ]


def _compile_floor_or_ceil(script: GeneratedScript, kind: str, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], kind)
    target = params.get("newColumn", column)
    family, _ = _ref_family(params["column"])
    expr = _col_expr(script, column)
    method = "floor" if kind == "floorNumber" else "ceil"

    if family == "float":
        return [f"df = df.with_columns({expr}.cast(pl.Float64, strict=False).{method}().alias({target!r}))"]
    if family == "integer":
        return [f"df = df.with_columns({expr}.alias({target!r}))"]
    if family == "decimal":
        lines = [
            f"scale = df.collect_schema()[{column!r}].scale",
            f"coefficient = {expr}.to_physical()",
            "divisor = pl.lit(10**scale, dtype=pl.Int128)",
            "rounded = coefficient // divisor",
        ]
        if kind == "ceilNumber":
            lines.append("rounded = rounded + (coefficient % divisor != 0).cast(pl.Int128)")
        lines.append(f"df = df.with_columns(rounded.cast(pl.Decimal(38, 0)).alias({target!r}))")
        return lines
    return [
        f"dtype = df.collect_schema()[{column!r}]",
        f"values = {expr}",
        "if dtype.base_type() == pl.Decimal:",
        "    coefficient = values.to_physical()",
        "    divisor = pl.lit(10**dtype.scale, dtype=pl.Int128)",
        "    values = coefficient // divisor",
        *(["    values = values + (coefficient % divisor != 0).cast(pl.Int128)"] if kind == "ceilNumber" else []),
        "    values = values.cast(pl.Decimal(38, 0))",
        "elif not dtype.is_integer():",
        f"    values = values.cast(pl.Float64, strict=False).{method}()",
        f"df = df.with_columns(values.alias({target!r}))",
    ]


def _compile_round_number(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    lines: list[str] = []
    for reference in selected_bound_columns(params, "roundNumber"):
        single = dict(params)
        single.pop("columns", None)
        single["column"] = reference
        lines.extend(_compile_round_number_one(script, single))
    return lines


def _compile_round_number_one(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "roundNumber")
    target = params.get("newColumn", column)
    decimals = int(params.get("decimals", 0))
    family, _ = _ref_family(params["column"])
    expr = _col_expr(script, column)

    if family == "float":
        if decimals >= 324:
            return [f"df = df.with_columns({expr}.cast(pl.Float64, strict=False).alias({target!r}))"]
        if decimals <= -309:
            return [
                f"values = {expr}.cast(pl.Float64, strict=False)",
                (
                    "df = df.with_columns(pl.when(values.is_finite()).then(values * 0.0)"
                    f".otherwise(values).alias({target!r}))"
                ),
            ]
        if decimals >= 0:
            return [
                f"df = df.with_columns({expr}.cast(pl.Float64, strict=False).round({decimals!r}).alias({target!r}))"
            ]
        _add_round_negative_floats_helper(script)
        return [
            f"df = df.with_columns(round_negative_floats("
            f"{expr}.cast(pl.Float64, strict=False), {decimals!r}).alias({target!r}))"
        ]

    if family == "integer":
        if decimals >= 0:
            return [f"df = df.with_columns({expr}.alias({target!r}))"]
        if decimals <= -40:
            return [
                f"df = df.with_columns(({expr} * pl.lit(0, dtype=df.collect_schema()[{column!r}])).alias({target!r}))"
            ]
        _add_round_integers_helper(script)
        return [
            f"df = df.with_columns(round_integers("
            f"{expr}, df.collect_schema()[{column!r}], {decimals!r}).alias({target!r}))"
        ]

    if family == "decimal":
        _add_round_decimals_helper(script)
        return [
            f"df = df.with_columns(round_decimals("
            f"{expr}, df.collect_schema()[{column!r}], {decimals!r}).alias({target!r}))"
        ]

    _add_round_negative_floats_helper(script)
    _add_round_integers_helper(script)
    _add_round_decimals_helper(script)
    return [
        f"dtype = df.collect_schema()[{column!r}]",
        f"values = {expr}",
        "if dtype.is_integer():",
        f"    rounded = values if {decimals!r} >= 0 else round_integers(values, dtype, {decimals!r})",
        "elif dtype.base_type() == pl.Decimal:",
        f"    rounded = round_decimals(values, dtype, {decimals!r})",
        "else:",
        (
            f"    rounded = values.cast(pl.Float64, strict=False) if {decimals!r} >= 324 "
            f"else values.cast(pl.Float64, strict=False).round({decimals!r}) if {decimals!r} >= 0 "
            f"else round_negative_floats(values.cast(pl.Float64, strict=False), {decimals!r})"
        ),
        f"df = df.with_columns(rounded.alias({target!r}))",
    ]


def _add_round_negative_floats_helper(script: GeneratedScript) -> None:
    script.add_import("import math")
    script.add_import("import polars as pl")
    script.add_helper(
        "round_negative_floats",
        [
            "def round_negative_floats(expression, decimals):",
            '    """Round finite Float64 values to a negative decimal place."""',
            "    if decimals <= -309:",
            "        return pl.when(expression.is_finite()).then(expression * 0.0).otherwise(expression)",
            "    unit = float(10 ** (-decimals))",
            "    small = expression.is_finite() & (expression.abs() < unit / 4)",
            "    eligible = expression.is_finite() & ~small & (expression.abs() < unit * 2**54)",
            "    def round_value(value):",
            '        """Round one float value to decimals, returning signed infinity on overflow."""',
            "        try:",
            "            return round(float(value), decimals)",
            "        except OverflowError:",
            "            return math.copysign(math.inf, value)",
            (
                "    result = pl.when(eligible).then(expression).otherwise(None).map_elements(round_value, "
                "return_dtype=pl.Float64)"
            ),
            "    return pl.when(eligible).then(result).when(small).then(expression * 0.0).otherwise(expression)",
        ],
    )


def _add_round_integers_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "round_integers",
        [
            "def round_integers(expression, dtype, decimals):",
            '    """Round an integer column to a negative decimal place, widening if needed."""',
            "    if decimals <= -40:",
            "        return expression * pl.lit(0, dtype=dtype)",
            "    unsigned = str(dtype).startswith('U')",
            "    bits = int(str(dtype).removeprefix('U').removeprefix('Int'))",
            "    low = 0 if unsigned else -(2 ** (bits - 1))",
            "    high = 2**bits - 1 if unsigned else 2 ** (bits - 1) - 1",
            "    low, high = round(low, decimals), round(high, decimals)",
            "    target = dtype",
            "    for width in (8, 16, 32, 64, 128):",
            "        name = ('UInt' if unsigned else 'Int') + str(width)",
            "        if width < bits or not hasattr(pl, name):",
            "            continue",
            "        minimum = 0 if unsigned else -(2 ** (width - 1))",
            "        maximum = 2**width - 1 if unsigned else 2 ** (width - 1) - 1",
            "        if low >= minimum and high <= maximum:",
            "            target = getattr(pl, name)",
            "            break",
            "    else:",
            "        if unsigned and high < 2**127:",
            "            target = pl.Int128",
            "    if low == high == 0:",
            "        return expression * pl.lit(0, dtype=dtype)",
            "    def round_batch(series):",
            '        """Round one batch of integer values to the target negative decimal place."""',
            (
                "        return pl.Series([None if value is None else round(value, decimals) for value in series], "
                "dtype=target)"
            ),
            "    return expression.map_batches(round_batch, return_dtype=target, is_elementwise=True)",
        ],
    )


def _add_round_decimals_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "round_decimals",
        [
            "def round_decimals(expression, dtype, decimals):",
            '    """Round a Polars Decimal column to the requested number of decimal places."""',
            "    if decimals >= dtype.scale:",
            "        return expression",
            "    target = pl.Decimal(38, max(decimals, 0))",
            "    if decimals < -(dtype.precision - dtype.scale):",
            "        return (expression * 0).cast(target)",
            "    if decimals >= 0:",
            "        if dtype.precision < 38:",
            "            return expression.cast(pl.Decimal(38, dtype.scale)).round(decimals).cast(target)",
            "        coefficient = expression.to_physical()",
            (
                "        limit = 10**38 - 5 * 10 ** (dtype.scale - decimals - 1) + int(dtype.scale == 38 and "
                "decimals == 0)"
            ),
            "        threshold = pl.lit(limit, dtype=pl.Int128)",
            "        negative_threshold = pl.lit(-limit, dtype=pl.Int128)",
            "        endpoint = pl.lit(10 ** (38 - dtype.scale), dtype=target)",
            "        negative_endpoint = pl.lit(-(10 ** (38 - dtype.scale)), dtype=target)",
            (
                "        safe = pl.when((coefficient < threshold) & (coefficient > "
                "negative_threshold)).then(expression).otherwise(None)"
            ),
            "        rounded = safe.round(decimals).cast(target)",
            (
                "        return pl.when(coefficient >= threshold).then(endpoint).when(coefficient <= "
                "negative_threshold).then(negative_endpoint).otherwise(rounded)"
            ),
            "    from decimal import ROUND_HALF_EVEN, Context, Decimal",
            "    context = Context(prec=dtype.precision + 1, rounding=ROUND_HALF_EVEN)",
            "    quantum = Decimal((0, (1,), -decimals))",
            "    def round_batch(series):",
            '        """Round one batch of Decimal values using half-even quantization."""',
            (
                "        return pl.Series([None if value is None else value.quantize(quantum, context=context) for "
                "value in series], dtype=target)"
            ),
            "    return expression.map_batches(round_batch, return_dtype=target, is_elementwise=True)",
        ],
    )


def _compile_min_max_scale(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    column = bound_column_name(params["column"], "minMaxScale")
    target = params.get("newColumn", column)
    family, _ = _ref_family(params["column"])
    expr = _col_expr(script, column)

    if family == "float":
        _add_scale_floats_helper(script)
        return [f"df = df.with_columns(scale_floats({expr}).alias({target!r}))"]
    if family in {"integer", "decimal"}:
        _add_scale_exact_helper(script)
        return [f"df = df.with_columns(scale_exact({expr}, df.collect_schema()[{column!r}]).alias({target!r}))"]
    _add_scale_floats_helper(script)
    _add_scale_exact_helper(script)
    return [
        f"dtype = df.collect_schema()[{column!r}]",
        (
            f"scaled = scale_exact({expr}, dtype) if (dtype.is_integer() or dtype.base_type() == pl.Decimal) "
            f"else scale_floats({expr})"
        ),
        f"df = df.with_columns(scaled.alias({target!r}))",
    ]


def _add_scale_floats_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "scale_floats",
        [
            "def scale_floats(expression):",
            '    """Scale finite floating-point values into the range 0 to 1."""',
            "    numeric = expression.cast(pl.Float64, strict=False)",
            "    finite = pl.when(numeric.is_finite()).then(numeric).otherwise(None)",
            "    minimum = finite.min()",
            "    maximum = finite.max()",
            "    span = maximum - minimum",
            "    scaled = (",
            "        pl.when(span < 2.0**-1022).then(((finite - minimum) * 2.0**1022) / (span * 2.0**1022))",
            "        .when(span.is_finite()).then((finite - minimum) / span)",
            "        .otherwise((finite / 2 - minimum / 2) / (maximum / 2 - minimum / 2))",
            "    )",
            (
                "    return pl.when(finite.is_null()).then(None).when(finite == minimum).then(0.0).when(finite == "
                "maximum).then(1.0).otherwise(scaled)"
            ),
        ],
    )


def _add_scale_exact_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "scale_exact",
        [
            "def scale_exact(expression, dtype):",
            '    """Scale integer or Decimal values into 0 to 1 without intermediate overflow."""',
            "    physical = expression.to_physical() if dtype.base_type() == pl.Decimal else expression",
            "    integer_type = pl.UInt128 if dtype == pl.UInt128 else pl.Int128",
            "    physical = physical.cast(integer_type)",
            "    minimum = physical.min()",
            "    maximum = physical.max()",
            "    if dtype in {pl.Int128, pl.UInt128} or dtype.base_type() == pl.Decimal:",
            "        base = pl.lit(2**64, dtype=integer_type)",
            "        def difference(value):",
            '            """Subtract minimum using base-2^64 limbs without signed overflow."""',
            "            quotients = (value // base).cast(pl.Int128) - (minimum // base).cast(pl.Int128)",
            "            remainders = (value % base).cast(pl.Int128) - (minimum % base).cast(pl.Int128)",
            "            borrow = (remainders < 0).cast(pl.Int128)",
            (
                "            return (quotients - borrow).cast(pl.Float64) * float(2**64) + (remainders + borrow * "
                "pl.lit(2**64, dtype=pl.Int128)).cast(pl.Float64)"
            ),
            "        delta, span = difference(physical), difference(maximum)",
            "    else:",
            "        delta, span = (physical - minimum).cast(pl.Float64), (maximum - minimum).cast(pl.Float64)",
            (
                "    return pl.when(physical.is_null()).then(None).when(physical == "
                "minimum).then(0.0).when(physical == maximum).then(1.0).otherwise(delta / span)"
            ),
        ],
    )


# ---------------------------------------------------------------------------
# Cast Column
# ---------------------------------------------------------------------------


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
    family, _ = _ref_family(params["column"])
    expr = _col_expr(script, column)

    if target == "string":
        if family == "duration":
            _add_duration_to_text_helper(script)
            return [
                f"df = df.with_columns(duration_to_text({expr}, df.collect_schema()[{column!r}].time_unit)"
                f".alias({column!r}))"
            ]
        return [f"df = df.with_columns({expr}.cast(pl.String, strict=False))"]

    if target == "datetime" and "inputFormat" in params:
        fmt, pattern, year_start = {
            "DD/MM/YYYY": ("%d/%m/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 6),
            "MM/DD/YYYY": ("%m/%d/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 6),
            "YYYY-MM-DD": ("%Y-%m-%d", r"[0-9]{4}-[0-9]{2}-[0-9]{2}", 0),
        }[params["inputFormat"]]
        return [
            f"if df.collect_schema()[{column!r}] != pl.String:",
            "    raise ValueError('Datetime input format requires a text column. Convert the column to Text first.')",
            f"values = {expr}",
            (
                f"valid = (values.str.len_bytes() == 10) & values.str.contains('^{pattern}$') "
                f"& (values.str.slice({year_start}, 4) != '0000')"
            ),
            (
                "df = df.with_columns(pl.when(valid).then(values).otherwise(None)"
                f".str.to_datetime(format={fmt!r}, time_unit='us', strict=False, exact=True, cache=False)"
                f".alias({column!r}))"
            ),
        ]

    if target == "date":
        if family == "datetime":
            return [f"df = df.with_columns({expr}.dt.date())"]
        return [f"df = df.with_columns({expr}.cast(pl.Date, strict=False))"]

    if target == "datetime":
        if family == "datetime":
            return [f"df = df.with_columns({expr})"]
        if family == "string":
            _add_parse_datetime_helper(script)
            return [f"df = df.with_columns(parse_datetime({expr}).alias({column!r}))"]
        return [f"df = df.with_columns({expr}.cast(pl.Datetime, strict=False))"]

    native = {"integer": "pl.Int64", "float": "pl.Float64", "boolean": "pl.Boolean"}[target]
    if family == "string":
        lines = [f"text = {expr}.cast(pl.String).str.strip_chars(' \\t\\r\\n')"]
        if target == "boolean":
            lines.append(
                f"df = df.with_columns(pl.when(text.str.contains('^[Tt][Rr][Uu][Ee]$')).then(pl.lit(True))"
                f".when(text.str.contains('^[Ff][Aa][Ll][Ss][Ee]$')).then(pl.lit(False))"
                f".otherwise(pl.lit(None, dtype=pl.Boolean)).alias({column!r}))"
            )
        elif target == "float":
            number = r"^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$"
            lines.extend(
                [
                    f"parsed = pl.when(text.str.contains({number!r})).then(text).cast(pl.Float64, strict=False)",
                    f"df = df.with_columns(pl.when(parsed.is_finite()).then(parsed).alias({column!r}))",
                ]
            )
        else:
            lines.extend(
                [
                    "digits = text.str.strip_chars_start('+')",
                    (
                        "df = df.with_columns(pl.when(text.str.contains('^[+-]?[0-9]+$')).then(digits)"
                        f".cast(pl.Int64, strict=False).alias({column!r}))"
                    ),
                ]
            )
        return lines

    if family == "boolean":
        return [f"df = df.with_columns({expr}.cast({native}))"]

    if family == "decimal" and target == "integer":
        return [
            f"df = df.with_columns({expr}.cast(pl.String).str.extract('^([+-]?[0-9]+)', 1)"
            f".cast(pl.Int64, strict=False).alias({column!r}))"
        ]

    if family in {"integer", "float", "decimal"}:
        if target != "boolean":
            return [f"df = df.with_columns({expr}.cast({native}, strict=False))"]
        if family == "float":
            return [
                f"df = df.with_columns(pl.when({expr}.is_nan()).then(None).otherwise({expr} != 0).alias({column!r}))"
            ]
        return [f"df = df.with_columns(({expr} != 0).alias({column!r}))"]

    # Generic fallback when column family wasn't recorded.
    _add_cast_scalar_helper(script)
    return [f"df = df.with_columns(cast_scalar({expr}, df.collect_schema()[{column!r}], {target!r}))"]


def _add_parse_datetime_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "parse_datetime",
        [
            "def parse_datetime(expression):",
            '    """Parse naive ISO datetime text and reject timezone-aware strings."""',
            "    def parse(fmt, *, aware=False):",
            '        """Parse text using one Polars datetime format."""',
            (
                "        return expression.str.to_datetime(format=fmt, time_unit='us', time_zone='UTC' if aware "
                "else None, strict=False, exact=True)"
            ),
            (
                "    naive_formats = ('%Y-%m-%dT%H:%M:%S%.f', '%Y-%m-%dT%H:%M', '%Y-%m-%d %H:%M:%S%.f', '%Y-%m-%d "
                "%H:%M', '%Y-%m-%d')"
            ),
            (
                "    aware_formats = ('%+', '%Y-%m-%dT%H:%M:%S%.f%#z', '%Y-%m-%dT%H:%M%#z', '%Y-%m-%d "
                "%H:%M:%S%.f%#z', '%Y-%m-%d %H:%M%#z')"
            ),
            "    naive = pl.coalesce([parse(fmt) for fmt in naive_formats])",
            "    aware = pl.coalesce([parse(fmt, aware=True) for fmt in aware_formats]).is_not_null()",
            "    checked_null = (",
            (
                "        pl.when(aware).then(pl.lit('Timezone-aware text requires an explicit timezone conversion "
                "policy.'))"
            ),
            "        .otherwise(pl.lit(None, dtype=pl.String))",
            "        .str.to_datetime(format='%Y-%m-%d', time_unit='us', strict=True, exact=True)",
            "    )",
            "    return pl.coalesce(checked_null, naive)",
        ],
    )


def _add_cast_scalar_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "cast_scalar",
        [
            "def cast_scalar(expression, input_dtype, target):",
            '    """Cast a Polars column to integer, float, or boolean with portable parsing rules."""',
            "    name = expression.meta.output_name()",
            "    native = {'integer': pl.Int64, 'float': pl.Float64, 'boolean': pl.Boolean}[target]",
            "    base = input_dtype.base_type()",
            "    if base in {pl.String, pl.Categorical, pl.Enum}:",
            "        text = expression.cast(pl.String).str.strip_chars(' \\t\\r\\n')",
            "        if target == 'boolean':",
            (
                "            result = "
                "pl.when(text.str.contains('^[Tt][Rr][Uu][Ee]$')).then(pl.lit(True)).when(text.str.contains("
                "'^[Ff][Aa][Ll][Ss][Ee]$')).then(pl.lit(False)).otherwise(pl.lit(None, dtype=pl.Boolean))"
            ),
            "        elif target == 'float':",
            (
                "            parsed = "
                "pl.when(text.str.contains(r'^[+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?$')).then("
                "text).cast(pl.Float64, strict=False)"
            ),
            "            result = pl.when(parsed.is_finite()).then(parsed)",
            "        else:",
            (
                "            result = "
                "pl.when(text.str.contains('^[+-]?[0-9]+$')).then(text.str.strip_chars_start('+')).cast(pl.Int64, "
                "strict=False)"
            ),
            "        return result.alias(name)",
            "    if base == pl.Boolean:",
            "        return expression.cast(native)",
            "    if base == pl.Decimal and target == 'integer':",
            (
                "        return expression.cast(pl.String).str.extract('^([+-]?[0-9]+)', 1).cast(pl.Int64, "
                "strict=False).alias(name)"
            ),
            "    if input_dtype.is_numeric():",
            "        if target != 'boolean':",
            "            return expression.cast(native, strict=False)",
            "        nonzero = expression != 0",
            (
                "        return (pl.when(expression.is_nan()).then(None).otherwise(nonzero) if "
                "input_dtype.is_float() else nonzero).alias(name)"
            ),
            "    raise ValueError('Convert type cannot turn values of this column type into the selected type.')",
        ],
    )


# ---------------------------------------------------------------------------
# Formula
# ---------------------------------------------------------------------------


def _compile_formula_chain(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    left_column = bound_column_name(params["leftColumn"], "formula")
    target = params["newColumn"]
    lines = [f"formula_expression = {_col_expr(script, left_column)}"]
    for term in formula_terms(params):
        operator = str(term["operator"])
        symbol = {
            "add": "+",
            "subtract": "-",
            "multiply": "*",
            "divide": "/",
            "modulo": "%",
            "power": "**",
        }[operator]
        right_ref = term.get("rightColumn")
        raw_value = term.get("value")
        if right_ref is None and isinstance(raw_value, str):
            _add_formula_integer_operands_helper(script)
            value = formula_scalar_value(raw_value)
            lines.append(
                f"formula_left, formula_right = integer_formula_operands("
                f"df, formula_expression, {value!r}, {operator!r})"
            )
            lines.append(f"formula_expression = formula_left {symbol} formula_right")
        else:
            right_expr = (
                _col_expr(script, bound_column_name(right_ref, "formula")) if right_ref is not None else repr(raw_value)
            )
            lines.append(f"formula_expression = (formula_expression {symbol} {right_expr})")
    lines.append(f"df = df.with_columns(formula_expression.alias({target!r}))")
    return lines


def _compile_formula(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    if "terms" in params:
        return _compile_formula_chain(script, params)
    script.add_import("import polars as pl")
    left_column = bound_column_name(params["leftColumn"], "formula")
    left_family, _ = _ref_family(params["leftColumn"])
    right_ref = params.get("rightColumn")
    operator = str(params["operator"])
    symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%", "power": "**"}[operator]
    target = params["newColumn"]
    left_expr = _col_expr(script, left_column)

    if not right_ref and isinstance(params.get("value"), str):
        value = formula_scalar_value(params["value"])
        if left_family in {"float", "decimal"}:
            lit = _format_typed_literal(script, value, "integer")
            return [f"df = df.with_columns(({left_expr} {symbol} {lit}).alias({target!r}))"]
        _add_formula_integer_operands_helper(script)
        return [
            f"left, right = integer_formula_operands(df, {left_column!r}, {value!r}, {operator!r})",
            f"df = df.with_columns((left {symbol} right).alias({target!r}))",
        ]

    right_expr = _col_expr(script, bound_column_name(right_ref, "formula")) if right_ref else repr(params["value"])
    return [f"df = df.with_columns(({left_expr} {symbol} {right_expr}).alias({target!r}))"]


def _add_formula_integer_operands_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "integer_formula_operands",
        [
            "def integer_formula_operands(frame, left, value, operator):",
            '    """Widen integer operands to the smallest Polars integer width that holds the result."""',
            "    if not -(2**127) <= value < 2**128:",
            "        raise ValueError('Formula literal exceeds Polars native integer capacity.')",
            "    if isinstance(left, str):",
            "        dtype = frame.collect_schema()[left]",
            "        left = exact_column(frame, left)",
            "    else:",
            "        query = frame if isinstance(frame, pl.LazyFrame) else frame.lazy()",
            "        dtype = query.select(left.alias('value')).collect_schema()['value']",
            "    if not dtype.is_integer():",
            (
                "        literal_type = pl.Int64 if -(2**63) <= value < 2**63 else pl.Int128 if value < 2**127 "
                "else pl.UInt128"
            ),
            "        return left, pl.lit(str(value)).cast(literal_type, strict=True)",
            "    if operator == 'power' and not 0 <= value < 2**32:",
            "        raise ValueError('Formula exponent exceeds Polars native integer exponent capacity.')",
            "    query = frame.select(left.min().alias('minimum'), left.max().alias('maximum'))",
            "    low, high = (query.collect(engine='streaming') if isinstance(query, pl.LazyFrame) else query).row(0)",
            "    required = [value]",
            "    if low is not None:",
            "        required.extend((low, high))",
            "        if operator == 'add':",
            "            required.extend((low + value, high + value))",
            "        elif operator == 'subtract':",
            "            required.extend((low - value, high - value))",
            "        elif operator == 'multiply':",
            "            required.extend((low * value, high * value))",
            "        elif operator == 'power':",
            "            if value > 127 and max(abs(low), abs(high)) > 1:",
            "                raise ValueError('Formula result exceeds Polars native integer capacity.')",
            "            required.extend((low**value, high**value))",
            "    width = int(str(dtype).removeprefix('U').removeprefix('Int'))",
            "    minimum, maximum = min(required), max(required)",
            "    unsigned = str(dtype).startswith('U') and minimum >= 0",
            "    for bits in (8, 16, 32, 64, 128):",
            "        if bits < width:",
            "            continue",
            "        for is_unsigned in (unsigned, not unsigned):",
            "            target = getattr(pl, ('UInt' if is_unsigned else 'Int') + str(bits), None)",
            "            if target is None:",
            "                continue",
            "            bottom = 0 if is_unsigned else -(2 ** (bits - 1))",
            "            top = 2**bits - 1 if is_unsigned else 2 ** (bits - 1) - 1",
            "            if bottom <= minimum and maximum <= top:",
            "                return left.cast(target, strict=True), pl.lit(str(value)).cast(target, strict=True)",
            "    raise ValueError('Formula operands or results exceed Polars native integer capacity.')",
        ],
    )


# ---------------------------------------------------------------------------
# Group By
# ---------------------------------------------------------------------------


def _compile_group_by(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    keys = [bound_column_name(ref, "groupBy") for ref in params["keys"]]
    lines: list[str] = []

    float_keys = [bound_column_name(ref, "groupBy") for ref in params["keys"] if _ref_family(ref)[0] in {"float", None}]
    if float_keys:
        norm_exprs = []
        for ref in params["keys"]:
            name = bound_column_name(ref, "groupBy")
            family, _ = _ref_family(ref)
            expr = _col_expr(script, name)
            if family == "float":
                norm_exprs.append(f"{expr}.fill_nan(None).alias({name!r})")
            elif family is None:
                norm_exprs.append(
                    f"{expr}.fill_nan(None).alias({name!r}) if df.collect_schema()[{name!r}].is_float() else {expr}"
                )
        if norm_exprs:
            lines.append(f"df = df.with_columns([{', '.join(norm_exprs)}])")

    agg_exprs: list[str] = []
    for agg in params["aggregations"]:
        col = bound_column_name(agg["column"], "groupBy")
        family, _ = _ref_family(agg["column"])
        op = str(agg["operation"])
        alias = agg["alias"]
        expr = _col_expr(script, col)
        val_expr = f"{expr}.fill_nan(None)" if family == "float" else expr
        if family is None:
            val_expr = f"({expr}.fill_nan(None) if df.collect_schema()[{col!r}].is_float() else {expr})"

        if op == "sum" and family == "integer":
            agg_exprs.append(f"{val_expr}.cast(pl.Int128).sum().alias({alias!r})")
        else:
            agg_exprs.append(_agg_method_expr(val_expr, op, alias))

    lines.append(f"df = df.group_by({_cols_expr(script, keys)}, maintain_order=True).agg([")
    for item in agg_exprs:
        lines.append(f"    {item},")
    lines.append("])")
    return lines


def _agg_method_expr(value: str, op: str, alias: str) -> str:
    if op == "count":
        return f"{value}.count().alias({alias!r})"
    if op == "sum":
        return f"{value}.sum().alias({alias!r})"
    if op == "mean":
        return f"{value}.cast(pl.Float64).mean().alias({alias!r})"
    if op == "median":
        return f"{value}.cast(pl.Float64).median().alias({alias!r})"
    if op == "min":
        return f"{value}.min().alias({alias!r})"
    if op == "max":
        return f"{value}.max().alias({alias!r})"
    if op == "std":
        return f"{value}.cast(pl.Float64).std().alias({alias!r})"
    if op in {"nunique", "nUnique"}:
        return f"{value}.drop_nulls().n_unique().alias({alias!r})"
    if op == "first":
        return f"{value}.drop_nulls().first().alias({alias!r})"
    if op == "last":
        return f"{value}.drop_nulls().last().alias({alias!r})"
    raise EngineError(f"Unsupported Polars group aggregation: {op}")


# ---------------------------------------------------------------------------
# Replace Matches
# ---------------------------------------------------------------------------


def _compile_replace_matches(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    find_text = str(params["find"])
    match_case = bool(params["matchCase"])
    replacement = str(params["replacement"])
    whole_cell = bool(params["wholeCell"])
    row = params.get("row")
    lines: list[str] = []
    inline_exprs: list[str] = []

    def flush_inline() -> None:
        if not inline_exprs:
            return
        if len(inline_exprs) == 1:
            lines.append(f"df = df.with_columns({inline_exprs[0]})")
        else:
            joined = ", ".join(inline_exprs)
            lines.append(f"df = df.with_columns([{joined}])")
        inline_exprs.clear()

    for ref in params["columns"]:
        column = bound_column_name(ref, "replaceMatches")
        family, _ = _ref_family(ref)
        raw_type = str(ref.get("rawType", ""))
        pattern = _open_wrangler_replace_pattern(find_text, match_case, family == "datetime")

        if family == "string" and row is None and find_text != "" and raw_type in {"String", "Utf8"}:
            col = _col_expr(script, column)
            if whole_cell:
                if match_case:
                    expr = f"pl.when({col} == {find_text!r}).then(pl.lit({replacement!r})).otherwise({col})"
                else:
                    full_pat = f"^(?:{pattern})$"
                    expr = f"pl.when({col}.str.contains({full_pat!r})).then(pl.lit({replacement!r})).otherwise({col})"
            elif match_case:
                expr = f"{col}.str.replace_all({find_text!r}, {replacement!r}, literal=True)"
            else:
                grouped = f"(?:{pattern})"
                escaped = replacement.replace("$", "$$")
                expr = f"{col}.str.replace_all({grouped!r}, {escaped!r})"
            inline_exprs.append(f"{expr}.alias({column!r})")
            continue

        flush_inline()
        if family == "string":
            _add_replace_text_helper(script)
            lines.append(
                f"df = replace_matches_text(df, {column!r}, {pattern!r}, {replacement!r}, {whole_cell!r}, {row!r})"
            )
        elif family in {"integer", "float", "decimal", "boolean", "date", "datetime"}:
            helper_name = _add_replace_family_helper(script, family)
            lines.append(f"df = {helper_name}(df, {column!r}, {pattern!r}, {replacement!r}, {whole_cell!r}, {row!r})")
        else:
            _add_replace_any_helper(script)
            lines.append(f"df = replace_matches(df, {column!r}, {pattern!r}, {replacement!r}, {whole_cell!r}, {row!r})")
    flush_inline()
    return lines


# ---------------------------------------------------------------------------
# Structural & Encoding Steps
# ---------------------------------------------------------------------------


def _compile_extract_struct_fields(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    column = bound_column_name(params["column"], "extractStructFields")
    fields = params["fields"]
    selected = [str(item["field"]) for item in fields]
    outputs = [str(item["newColumn"]) for item in fields]
    parent_expr = _col_expr(script, column)
    if any(_needs_exact_selector(name) for name in selected):
        return [
            f"parent = {parent_expr}",
            "schema = df.collect_schema()",
            f"safe_names = {{f.name: f'field_{{i}}' for i, f in enumerate(schema[{column!r}].fields)}}",
            "parent = parent.struct.rename_fields(list(safe_names.values()))",
            "df = df.with_columns([",
            *[
                f"    parent.struct.field(safe_names[{src!r}]).alias({dst!r}),"
                for src, dst in zip(selected, outputs, strict=True)
            ],
            "])",
        ]
    if len(fields) == 1:
        return [f"df = df.with_columns({parent_expr}.struct.field({selected[0]!r}).alias({outputs[0]!r}))"]
    return [
        "df = df.with_columns([",
        *[
            f"    {parent_expr}.struct.field({src!r}).alias({dst!r}),"
            for src, dst in zip(selected, outputs, strict=True)
        ],
        "])",
    ]


def _compile_explode_list(
    script: GeneratedScript, params: Mapping[str, Any], *, explode_max_rows: int = _POLARS_EXPLODE_MAX_ROWS
) -> list[str]:
    del explode_max_rows
    column = bound_column_name(params["column"], "explodeList")
    target = _cols_expr(script, [column]) if _needs_exact_selector(column) else repr(column)
    return [f"df = df.explode({target}, empty_as_null=True, keep_nulls=True)"]


def _compile_pivot_longer(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    selected = [bound_column_name(column, "pivotLonger") for column in params["columns"]]
    _add_pivot_longer_helper(script)
    return [f"df = pivot_longer(df, {selected!r}, {params['labelColumn']!r}, {params['valueColumn']!r})"]


def _compile_pivot_wider(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    names_from = bound_column_name(params["namesFrom"], "pivotWider")
    values_from = bound_column_name(params["valuesFrom"], "pivotWider")
    output_values = [pivot_wider_key_value(output["key"], "pivotWider.outputs.key") for output in params["outputs"]]
    output_names = [output["name"] for output in params["outputs"]]
    _add_pivot_wider_helper(script)
    return [f"df = pivot_wider(df, {names_from!r}, {values_from!r}, {output_values!r}, {output_names!r})"]


def _compile_lookup_columns(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    keys = [(bound_column_name(key["column"], "lookupColumns"), key["lookupColumn"]) for key in params["keys"]]
    outputs = [(column["lookupColumn"], column["newColumn"]) for column in params["columns"]]
    file_info = params["file"]
    _add_lookup_helpers(script, file_info["format"])
    return [f"df = lookup_columns(df, read_table({file_info['path']!r}), {keys!r}, {outputs!r})"]


def _compile_window_function(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    function = str(params["function"])
    new_column = str(params["newColumn"])
    partition_refs = list(params["partitionBy"])
    order_rules = list(params["orderBy"])
    value_ref = params.get("column")
    partition_by = [bound_column_name(reference, "windowFunction") for reference in partition_refs]
    order_by = [
        (
            bound_column_name(rule["column"], "windowFunction"),
            str(rule["direction"]),
            str(rule["nulls"]),
        )
        for rule in order_rules
    ]
    all_refs = [*partition_refs, *(rule["column"] for rule in order_rules), *([value_ref] if value_ref else [])]
    all_known = all(_ref_family(ref)[0] is not None for ref in all_refs)
    used_names = {
        *(name.casefold() for name in partition_by),
        *(rule[0].casefold() for rule in order_by),
        *([] if value_ref is None else [bound_column_name(value_ref, "windowFunction").casefold()]),
        new_column.casefold(),
    }
    if all_known and "window_position" not in used_names:
        script.add_import("import polars as pl")
        pos_col = "window_position"
        temp_cols: list[str] = []
        prep_exprs: list[str] = []

        def norm_col(ref: Mapping[str, Any], name: str) -> str:
            expr = _col_expr(script, name)
            return f"{expr}.fill_nan(None)" if _ref_family(ref)[0] == "float" else expr

        needs_pos = bool(order_by) or function in {"row_number", "rank", "dense_rank"}
        if needs_pos:
            temp_cols.append(pos_col)
            prep_exprs.append(f"pl.int_range(0, pl.len(), dtype=pl.Int64).alias({pos_col!r})")

        part_names: list[str] = []
        for idx, (ref, name) in enumerate(zip(partition_refs, partition_by, strict=True), start=1):
            if _ref_family(ref)[0] == "float":
                tname = f"window_partition_{idx}"
                while tname.casefold() in used_names:
                    tname += "_"
                used_names.add(tname.casefold())
                temp_cols.append(tname)
                prep_exprs.append(f"{norm_col(ref, name)}.alias({tname!r})")
                part_names.append(tname)
            else:
                part_names.append(name)

        order_names: list[str] = []
        for idx, (rule, (name, _dir, _nulls)) in enumerate(zip(order_rules, order_by, strict=True), start=1):
            ref = rule["column"]
            if _ref_family(ref)[0] == "float":
                tname = f"window_order_{idx}"
                while tname.casefold() in used_names:
                    tname += "_"
                used_names.add(tname.casefold())
                temp_cols.append(tname)
                prep_exprs.append(f"{norm_col(ref, name)}.alias({tname!r})")
                order_names.append(tname)
            else:
                order_names.append(name)

        def over(expr: str) -> str:
            if not part_names:
                return expr
            if len(part_names) == 1 and not _needs_exact_selector(part_names[0]):
                return f"{expr}.over({part_names[0]!r})"
            part_args = ", ".join(_col_expr(script, n) for n in part_names)
            return f"{expr}.over([{part_args}])"

        lines: list[str] = []
        if prep_exprs:
            joined_prep = ", ".join(prep_exprs)
            lines.append(f"df = df.with_columns([{joined_prep}])")
        if order_by:
            sort_cols = [*order_names, pos_col]
            desc = [*[rule[1] == "desc" for rule in order_by], False]
            nulls = [*[rule[2] == "last" for rule in order_by], False]
            lines.append(f"df = df.sort({sort_cols!r}, descending={desc!r}, nulls_last={nulls!r}, maintain_order=True)")

        if function == "row_number":
            calc = f"{over(f'pl.col({pos_col!r}).cum_count()')}.cast(pl.Int64)"
        elif function in {"rank", "dense_rank"}:
            if not order_by:
                calc = "pl.lit(1, dtype=pl.Int64)"
            else:
                lines.append(f"win_row = {over(f'pl.col({pos_col!r}).cum_count()')}")
                change_parts = ["(win_row == 1)"]
                for oname in order_names:
                    oexpr = _col_expr(script, oname)
                    change_parts.append(f"{oexpr}.ne_missing({over(f'{oexpr}.shift(1)')})")
                lines.append(f"win_changed = {' | '.join(change_parts)}")
                if function == "dense_rank":
                    calc = over("win_changed.cast(pl.Int64).cum_sum()")
                else:
                    calc = f"{over('pl.when(win_changed).then(win_row).otherwise(None).forward_fill()')}.cast(pl.Int64)"
        elif function in {"lag", "lead"}:
            assert value_ref is not None
            val_name = bound_column_name(value_ref, "windowFunction")
            shift_n = int(params.get("offset", 1))
            shift_arg = shift_n if function == "lag" else -shift_n
            calc = over(f"{_col_expr(script, val_name)}.shift({shift_arg})")
        else:
            assert value_ref is not None
            val_name = bound_column_name(value_ref, "windowFunction")
            val_expr = norm_col(value_ref, val_name)
            num_expr = f"{val_expr}.cast(pl.Float64)"
            if function in {"cumsum", "cummin", "cummax"}:
                method = {"cumsum": "cum_sum", "cummin": "cum_min", "cummax": "cum_max"}[function]
                calc = f"{over(f'{num_expr}.{method}()')}.cast(pl.Float64)"
            elif function == "cummean":
                lines.append(f"win_val = {num_expr}")
                total = over("win_val.cum_sum()")
                count = f"{over('win_val.cum_count()')}.cast(pl.Float64)"
                calc = f"pl.when(win_val.is_null()).then(None).otherwise({total} / {count}).cast(pl.Float64)"
            elif function in {"rolling_sum", "rolling_mean"}:
                win_size = int(params.get("window", 1))
                calc = f"{over(f'{num_expr}.{function}({win_size}, min_samples=1)')}.cast(pl.Float64)"
            elif function == "pct_change":
                lines.append(f"win_val = {num_expr}")
                lines.append(f"win_prev = {over('win_val.shift(1)')}")
                calc = (
                    "pl.when(win_val.is_null() | win_prev.is_null() | (win_prev == 0).fill_null(False))"
                    ".then(None).otherwise((win_val - win_prev) / win_prev).cast(pl.Float64)"
                )
            else:
                lines.append(f"win_val = {num_expr}")
                lines.append(f"win_total = {over('win_val.sum()')}")
                calc = (
                    "pl.when(win_val.is_null() | win_total.is_null() | (win_total == 0).fill_null(False))"
                    ".then(None).otherwise(win_val * 100.0 / win_total).cast(pl.Float64)"
                )

        lines.append(f"df = df.with_columns({calc}.alias({new_column!r}))")
        if order_by:
            lines.append(f"df = df.sort({pos_col!r}, maintain_order=True)")
        if temp_cols:
            lines.append(f"df = df.drop({temp_cols!r})")
        return lines

    _add_polars_window_helper(script)
    arguments = [
        "df",
        repr(function),
        repr(new_column),
        repr(partition_by),
        repr(order_by),
    ]
    if "column" in params:
        arguments.append(f"column={bound_column_name(params['column'], 'windowFunction')!r}")
    if function in {"lag", "lead"} and "offset" in params:
        arguments.append(f"offset={int(params['offset'])!r}")
    if function in {"rolling_mean", "rolling_sum"} and "window" in params:
        arguments.append(f"window={int(params['window'])!r}")
    return [f"df = window_function({', '.join(arguments)})"]


def _add_polars_window_helper(script: GeneratedScript) -> None:
    if "window_function" in script.helpers:
        return
    from . import _polars_window_helpers

    source = inspect.getsource(_polars_window_helpers.window_function)
    script.add_helper("window_function", textwrap.dedent(source).splitlines())


def _compile_one_hot_encode(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    refs = params["columns"]
    columns = [bound_column_name(column, "oneHotEncode") for column in refs]
    has_duration = any(_ref_family(column)[0] in {None, "duration"} for column in refs)
    if has_duration:
        _add_format_duration_helper(script)
    _add_one_hot_helper(script)
    dur_arg = ", duration_format=format_duration" if has_duration else ""
    return [
        f"df = one_hot_encode(df, {columns!r}, {params.get('prefixSeparator', '_')!r}, "
        f"{params.get('dropOriginal', True)!r}{dur_arg})"
    ]


def _compile_multi_label_binarize(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    column = bound_column_name(params["column"], "multiLabelBinarize")
    _add_multi_label_helper(script)
    return [
        f"df = multi_label_binarize(df, {column!r}, {params['delimiter']!r}, "
        f"{params.get('prefix', f'{column}_')!r}, {params.get('dropOriginal', False)!r})"
    ]


def _compile_split_text_columns(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    delimiter = params["delimiter"]
    output_names = list(params["newColumns"])
    str_expr = _string_col_expr(script, params["column"], "splitTextColumns")
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in output_names):
        return [
            'raise ValueError("Splitting text into columns would create the reserved private row-identity column.")'
        ]
    return [
        "df = df.with_columns([",
        f"    {str_expr}.str.split({delimiter!r}).list.get(i, null_on_oob=True).alias(name)",
        f"    for i, name in enumerate({output_names!r})",
        "])",
    ]


def _compile_extract_regex_group(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    portable_regex_contract(params["pattern"], params["group"])
    output = str(params["newColumn"])
    str_expr = _string_col_expr(script, params["column"], "extractRegexGroup")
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
    return [f"df = df.with_columns({str_expr}.str.extract({params['pattern']!r}, {params['group']}).alias({output!r}))"]


# ---------------------------------------------------------------------------
# By Example
# ---------------------------------------------------------------------------


def _program_needs_checked_integer(value: Any) -> bool:
    if not isinstance(value, Mapping):
        return False
    if value.get("kind") == "arithmetic" and value.get("_owResultType") == "integer":
        return True
    return any(_program_needs_checked_integer(child) for child in value.values())


def _program_column_names(value: Any) -> list[str]:
    names: list[str] = []
    if isinstance(value, Mapping):
        if value.get("kind") == "column":
            names.append(bound_column_name(value["column"], "byExample"))
        for child in value.values():
            names.extend(_program_column_names(child))
    elif isinstance(value, list):
        for item in value:
            names.extend(_program_column_names(item))
    return list(dict.fromkeys(names))


def _compile_by_example(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    program = params["program"]
    target = params["newColumn"]
    if not _program_needs_checked_integer(program):
        expression = _by_example_expr(script, program)
        return [f"df = df.with_columns({expression}.alias({target!r}))"]
    _add_checked_integer_formula_helpers(script)
    column_names = _program_column_names(program)
    native_expr = _by_example_expr(script, program)
    scalar_expr = _by_example_expr(script, program, scalar_checked=True)
    return [
        f"uses_uint128 = any(df.collect_schema()[name] == pl.UInt128 for name in {column_names!r})",
        f"expression = {scalar_expr} if uses_uint128 else {native_expr}",
        f"df = df.with_columns(expression.alias({target!r}))",
    ]


def _by_example_is_string(program: Mapping[str, Any]) -> bool:
    kind = program["kind"]
    if kind == "column":
        return _is_string_raw(program.get("column"))
    if kind == "literal":
        return isinstance(program.get("value"), str)
    return kind in {"slice", "split", "concat", "regexExtract", "regexReplace", "case", "datetimeFormat"}


def _by_example_expr(script: GeneratedScript, program: Mapping[str, Any], *, scalar_checked: bool = False) -> str:
    def child(value: Mapping[str, Any]) -> str:
        return _by_example_expr(script, value, scalar_checked=scalar_checked)

    def str_child(value: Mapping[str, Any]) -> str:
        rendered = child(value)
        return rendered if _by_example_is_string(value) else f"{rendered}.cast(pl.String)"

    kind = program["kind"]
    if kind == "column":
        return _col_expr(script, bound_column_name(program["column"], "byExample"))
    if kind == "literal":
        return f"pl.lit({program.get('value')!r})"
    if kind == "slice":
        start = program["start"]
        stop = program.get("stop")
        length = None if stop is None else stop - start
        return f"{str_child(program['input'])}.str.slice({start!r}, {length!r})"
    if kind == "split":
        return (
            f"{str_child(program['input'])}.str.split({program['delimiter']!r})"
            f".list.get({program['index']!r}, null_on_oob=True)"
        )
    if kind == "concat":
        parts = ", ".join(child(part) for part in program["parts"])
        return f"pl.concat_str([{parts}], separator='')"
    if kind == "regexExtract":
        return f"{str_child(program['input'])}.str.extract({program['pattern']!r}, group_index={program['group']!r})"
    if kind == "regexReplace":
        replacement = str(program["replacement"]).replace("$", "$$")
        return f"{str_child(program['input'])}.str.replace_all({program['pattern']!r}, {replacement!r})"
    if kind == "case":
        value = str_child(program["input"])
        if program["style"] == "lower":
            return f"{value}.str.replace_many(list({_ASCII_UPPER!r}), list({_ASCII_LOWER!r}))"
        if program["style"] == "upper":
            return f"{value}.str.replace_many(list({_ASCII_LOWER!r}), list({_ASCII_UPPER!r}))"
        return (
            f"({value}.str.slice(0, 1).str.replace_many(list({_ASCII_LOWER!r}), list({_ASCII_UPPER!r})) + "
            f"{value}.str.slice(1).str.replace_many(list({_ASCII_UPPER!r}), list({_ASCII_LOWER!r})))"
        )
    if kind == "datetimeFormat":
        return (
            f"{str_child(program['input'])}"
            f".str.strptime(pl.Datetime, format={program['inputFormat']!r}, strict=False)"
            f".dt.strftime({program['outputFormat']!r})"
        )
    if kind == "arithmetic":
        symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/"}[program["operator"]]
        left, right = child(program["left"]), child(program["right"])
        if program.get("_owResultType") == "integer":
            helper = "checked_integer_formula_scalar" if scalar_checked else "checked_integer_formula"
            return f"{helper}({left}, {right}, {program['operator']!r})"
        return f"({left} {symbol} {right})"
    raise EngineError(f"Unsupported Polars by-example expression: {kind}")


def _add_checked_integer_formula_helpers(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "checked_integer_formula_scalar",
        [
            "def checked_integer_formula_scalar(left, right, operator):",
            '    """Compute checked 38-digit integer arithmetic per row for UInt128 inputs."""',
            f"    limit = {_PORTABLE_INTEGER_MAX}",
            "    def calculate(operands):",
            '        """Compute checked 38-digit arithmetic over a batch of UInt128 operand pairs."""',
            "        values = []",
            "        for lv, rv in operands.struct.unnest().iter_rows():",
            "            if lv is None or rv is None:",
            "                values.append(None)",
            "                continue",
            (
                "            res = int(lv) + int(rv) if operator == 'add' else int(lv) - int(rv) if operator == "
                "'subtract' else int(lv) * int(rv)"
            ),
            "            if not -limit <= res <= limit:",
            "                raise ValueError('Integer result exceeds the portable 38-digit envelope.')",
            "            values.append(res)",
            "        return pl.Series(values, dtype=pl.Int128)",
            (
                "    return pl.struct(left.alias('left_operand'), "
                "right.alias('right_operand')).map_batches(calculate, return_dtype=pl.Int128, is_elementwise=True)"
            ),
        ],
    )
    script.add_helper(
        "checked_integer_formula",
        [
            "def checked_integer_formula(left, right, operator):",
            '    """Compute integer arithmetic and stop if any result exceeds 38 digits."""',
            f"    limit = {_PORTABLE_INTEGER_MAX}",
            "    left, right = left.cast(pl.Int128), right.cast(pl.Int128)",
            "    zero = pl.lit(0, dtype=pl.Int128)",
            "    maximum, minimum = pl.lit(limit, dtype=pl.Int128), pl.lit(-limit, dtype=pl.Int128)",
            "    if operator == 'add':",
            "        pos = pl.when(right > 0).then(right).otherwise(zero)",
            "        neg = pl.when(right < 0).then(right).otherwise(zero)",
            "        safe = ((right <= 0) | (left <= maximum - pos)) & ((right >= 0) | (left >= minimum - neg))",
            "    elif operator == 'subtract':",
            "        pos = pl.when(right > 0).then(right).otherwise(zero)",
            "        neg = pl.when(right < 0).then(right).otherwise(zero)",
            "        safe = ((right >= 0) | (left <= maximum + neg)) & ((right <= 0) | (left >= minimum + pos))",
            "    else:",
            "        left_mag = left.clip(-limit, limit).abs()",
            "        right_mag = right.clip(-limit, limit).abs()",
            "        divisor = pl.when(right_mag != 0).then(right_mag).otherwise(pl.lit(1, dtype=pl.Int128))",
            (
                "        safe = (left == 0) | (right == 0) | (left.is_between(minimum, maximum) & "
                "right.is_between(minimum, maximum) & (left_mag <= maximum // divisor))"
            ),
            "    safe = safe.fill_null(True)",
            "    cl, cr = pl.when(safe).then(left).otherwise(zero), pl.when(safe).then(right).otherwise(zero)",
            "    result = {'add': cl + cr, 'subtract': cl - cr, 'multiply': cl * cr}[operator]",
            (
                "    return pl.when(safe).then(result.cast(pl.String)).otherwise(pl.lit('Integer "
                "result exceeds the portable 38-digit envelope.')).cast(pl.Decimal(38, 0), strict=True).cast(pl.Int128)"
            ),
        ],
    )
