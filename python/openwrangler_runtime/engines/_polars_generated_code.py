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
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
    portable_regex_contract,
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
    generated_fill_replacement_expression,
    selected_bound_columns,
    validate_view_predicate_operator,
)

_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_POLARS_EXPLODE_MAX_ROWS = 2_147_483_647
_PORTABLE_INTEGER_MAX = 10**38 - 1
_POLARS_INTEGER_LIMB_BASE = 10**9
_POLARS_INTEGER_LIMB_COUNT = 5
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


def _add_polars_sql_query_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "run_sql_query",
        [
            "def run_sql_query(frame, query):",
            '    """Run one read-only SQL query over frame exposed as the table df."""',
            "    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema",
            "    hidden = next((name for name in schema.names() "
            f"if name.startswith({INTERNAL_ROW_ID_PREFIX!r})), None)",
            "    if hidden is not None:",
            "        frame = frame.drop(hidden)",
            '    return frame.sql(query, table_name="df")',
        ],
    )


def _add_polars_slice_helper(script: GeneratedScript) -> None:
    script.add_import("import math")
    script.add_import("import polars as pl")
    script.add_helper(
        "slice_rows",
        [
            "def slice_rows(frame, mode, count=None, percentage=None, seed=None, stratify_column=None):",
            '    """Keep first or last rows, or a deterministic seeded random sample."""',
            "    if mode == 'first':",
            "        return frame.head(int(count))",
            "    if mode == 'last':",
            "        return frame.tail(int(count))",
            "    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema",
            "    size = int(frame.select(pl.len()).collect(engine='streaming').item()) "
            "if isinstance(frame, pl.LazyFrame) else frame.height",
            "    if count is not None:",
            "        target = min(int(count), size)",
            "    else:",
            "        target = min(size, math.ceil(size * percentage / 100))",
            "    if target <= 0:",
            "        return frame.head(0)",
            "    if target >= size:",
            "        return frame",
            "    used = {name.casefold() for name in schema.names()}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary column name."""',
            "        candidate = base",
            "        while candidate.casefold() in used:",
            "            candidate += '_'",
            "        used.add(candidate.casefold())",
            "        return candidate",
            "    position = unique('__ow_slice_pos')",
            "    key = unique('__ow_slice_key')",
            "    indexed = frame.with_columns(pl.int_range(pl.len()).alias(position))",
            "    x_expression = (((pl.col(position) + 1 + int(seed)) % 94906249) * 48271) % 94906249",
            "    key_expression = (x_expression * x_expression) % 94906249",
            "    if stratify_column is None:",
            "        return indexed.with_columns(key_expression.alias(key)).sort([key, position])"
            ".head(target).sort(position).drop([key, position])",
            "    quota_name = unique('__ow_slice_quota')",
            "    size_name = unique('__ow_slice_size')",
            "    first_name = unique('__ow_slice_first')",
            "    counts = indexed.group_by(stratify_column, maintain_order=True).agg(",
            "        pl.len().alias(size_name), pl.col(position).min().alias(first_name)",
            "    )",
            "    counts = counts.collect(engine='streaming') if isinstance(counts, pl.LazyFrame) else counts",
            "    sizes = [int(value) for value in counts[size_name].to_list()]",
            "    firsts = [int(value) for value in counts[first_name].to_list()]",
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
            "    quota_frame = pl.DataFrame({stratify_column: counts[stratify_column], "
            "quota_name: pl.Series(quotas, dtype=pl.Int64)})",
            "    if isinstance(indexed, pl.LazyFrame):",
            "        quota_frame = quota_frame.lazy()",
            "    joined = indexed.join(quota_frame, on=stratify_column, how='left', nulls_equal=True)",
            "    rank_name = unique('__ow_slice_rank')",
            "    sort_name = unique('__ow_slice_sort')",
            "    joined = joined.with_columns(key_expression.alias(key))",
            "    joined = joined.with_columns((pl.col(key) * (size + 1) + pl.col(position)).alias(sort_name))",
            "    joined = joined.with_columns("
            "pl.col(sort_name).rank(method='ordinal').over(stratify_column).alias(rank_name))",
            "    return joined.filter(pl.col(rank_name) <= pl.col(quota_name)).sort(position)"
            ".drop([key, sort_name, rank_name, quota_name, position])",
        ],
    )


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
        _add_polars_slice_helper(script)
        stratify = bound_column_name(params["stratifyColumn"], kind) if "stratifyColumn" in params else None
        return [
            f"df = slice_rows(df, {mode!r}, {params.get('count')!r}, "
            f"{params.get('percentage')!r}, {params.get('seed')!r}, {stratify!r})"
        ]

    if kind == "combineColumns":
        script.add_import("import polars as pl")
        target = str(params["newColumn"])
        delimiter = params["delimiter"]
        exprs = [
            f"{_col_expr(script, bound_column_name(reference, kind))}.cast(pl.String)"
            for reference in params["columns"]
        ]
        if params["nullHandling"] == "skipNulls":
            combined = f"pl.concat_str([{', '.join(exprs)}], separator={delimiter!r}, ignore_nulls=True).fill_null('')"
        elif params["nullHandling"] == "propagateNull":
            combined = f"pl.concat_str([{', '.join(exprs)}], separator={delimiter!r}, ignore_nulls=False)"
        else:
            filled = [f"{expr}.fill_null('')" for expr in exprs]
            combined = f"pl.concat_str([{', '.join(filled)}], separator={delimiter!r}, ignore_nulls=False)"
        return [
            f"if {target!r} in df.collect_schema():",
            "    raise ValueError('Combine columns output collides with an existing column.')",
            f"df = df.with_columns({combined}.alias({target!r}))",
        ]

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
        column = bound_column_name(params["column"], kind)
        return [
            f"df = df.with_columns({_col_expr(script, column)}.cast(pl.String)"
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
            _add_polars_read_lookup_helper(script, str(file_info["format"]))
            right_line = f"right = read_lookup({file_info['path']!r})"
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
            _add_polars_read_lookup_helper(script, str(file_info["format"]))
            return [
                f"right = read_lookup({file_info['path']!r})",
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
        _add_polars_sql_query_helper(script)
        return [f"df = run_sql_query(df, {str(params['query'])!r})"]

    raise EngineError(f"Polars cannot compile transformation: {kind}")


def _exact_dynamic_columns(script: GeneratedScript, frame: str, names_var: str) -> str:
    script.add_import("import polars as pl")
    _add_exact_columns_helper(script)
    return f"exact_columns({frame}, {names_var})"


def _add_exact_column_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "exact_column",
        [
            "def exact_column(frame, name):",
            '    """Select one literal column name even when it looks like a Polars regex or wildcard."""',
            "    if name != '*' and not (name.startswith('^') and name.endswith('$')):",
            "        return pl.col(name)",
            "    schema = frame if isinstance(frame, pl.Schema) else frame.collect_schema()",
            "    if name not in schema:",
            "        raise pl.exceptions.ColumnNotFoundError(f'Column {name!r} does not exist.')",
            "    escaped = ''.join('\\\\' + ch if ch in '\\\\.^$|?*+()[]{}' else ch for ch in name)",
            "    return pl.col('^' + escaped + '$').alias(name)",
        ],
    )


def _add_exact_columns_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_import("import polars.selectors as cs")
    script.add_helper(
        "exact_columns",
        [
            "def exact_columns(frame, names):",
            '    """Select literal column names even when one looks like a Polars regex or wildcard."""',
            "    if not any(name == '*' or (name.startswith('^') and name.endswith('$')) for name in names):",
            "        return names",
            "    schema = frame if isinstance(frame, pl.Schema) else frame.collect_schema()",
            "    positions = {name: i for i, name in enumerate(schema)}",
            "    for name in names:",
            "        if name not in positions:",
            "            raise pl.exceptions.ColumnNotFoundError(f'Column {name!r} does not exist.')",
            "    return cs.by_index([positions[name] for name in names])",
        ],
    )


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
    if operator == "contains":
        return (
            f"({expr}.cast(pl.String).str.replace_many(dict(zip({_ASCII_UPPER!r}, {_ASCII_LOWER!r})))"
            f".str.contains({str(raw_value).translate(_ASCII_TO_LOWER)!r}, literal=True).fill_null(False))"
        )
    if operator == "startsWith":
        return f"({expr}.cast(pl.String).str.starts_with({str(raw_value)!r}).fill_null(False))"
    if operator == "endsWith":
        return f"({expr}.cast(pl.String).str.ends_with({str(raw_value)!r}).fill_null(False))"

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
                conditions.append(_compile_predicate_expr(script, expr, column, predicate, column_type))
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


def _add_polars_expression_helper(script: GeneratedScript, name: str) -> None:
    script.add_import("import polars as pl")
    if name == "finite_values":
        script.add_helper(
            name,
            [
                "def finite_values(expression):",
                '    """Return finite numeric values, using null for invalid results."""',
                "    return pl.when(expression.is_finite()).then(expression.cast(pl.Float64)).otherwise(",
                "        pl.lit(None, dtype=pl.Float64)",
                "    )",
            ],
        )
    elif name == "numeric_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def numeric_values(expression):",
                '    """Convert an expression column to finite floating-point values with null for missing inputs."""',
                "    return finite_values(expression.cast(pl.Float64))",
            ],
        )
    elif name == "arithmetic_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def arithmetic_values(left, right, operator):",
                '    """Evaluate numeric arithmetic, using null for zero divisors and non-finite results."""',
                '    if operator == "add":',
                "        result = left + right",
                '    elif operator == "subtract":',
                "        result = left - right",
                '    elif operator == "multiply":',
                "        result = left * right",
                '    elif operator == "divide":',
                "        result = left / pl.when(right == 0).then(None).otherwise(right)",
                '    elif operator == "modulo":',
                "        divisor = pl.when(right == 0).then(None).otherwise(right)",
                "        result = left - divisor * (left / divisor).floor()",
                "    else:",
                "        result = left.pow(right)",
                "    return finite_values(result)",
            ],
        )
    elif name == "log_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def log_values(values):",
                '    """Take natural logarithms, using null for non-positive inputs."""',
                "    guarded = pl.when(values > 0).then(values.log()).otherwise(pl.lit(None, dtype=pl.Float64))",
                "    return finite_values(guarded)",
            ],
        )
    elif name == "sqrt_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def sqrt_values(values):",
                '    """Take square roots, using null for negative inputs."""',
                "    guarded = pl.when(values >= 0).then(values.sqrt()).otherwise(pl.lit(None, dtype=pl.Float64))",
                "    return finite_values(guarded)",
            ],
        )
    elif name == "logic_values":
        script.add_helper(
            name,
            [
                "def logic_values(operands, operator):",
                '    """Combine Boolean expressions, treating null conditions as false."""',
                "    values = [operand.fill_null(False).cast(pl.Boolean) for operand in operands]",
                '    if operator == "not":',
                "        return ~values[0]",
                "    result = values[0]",
                "    for value in values[1:]:",
                '        result = result & value if operator == "and" else result | value',
                "    return result",
            ],
        )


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
                lines.append(f"{variable} = ({mask}).fill_null(False).cast(pl.Boolean)")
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
                value = compile_node(branch["then"], expected)
                pairs.append((condition, value))
            otherwise = compile_node(node["otherwise"], expected)
            first_condition, first_value = pairs[0]
            lines.append(
                f"{variable} = pl.when(({first_condition}).fill_null(False).cast(pl.Boolean)).then({first_value})"
            )
            for condition, value in pairs[1:]:
                lines.append(
                    f"{variable} = ({variable}).when(({condition}).fill_null(False).cast(pl.Boolean)).then({value})"
                )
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


def _add_has_missing_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "has_missing",
        [
            "def has_missing(frame, expression):",
            '    """Return whether expression contains any null values."""',
            "    missing = frame.select(expression.is_null().any().alias('has_missing'))",
            "    missing = missing.collect(engine='streaming') if isinstance(missing, pl.LazyFrame) else missing",
            "    return bool(missing.item())",
        ],
    )


def _add_decimal_at_scale_helper(script: GeneratedScript) -> None:
    script.add_import("from decimal import Decimal, InvalidOperation, localcontext")
    script.add_helper(
        "decimal_at_scale",
        [
            "def decimal_at_scale(value, precision, scale):",
            '    """Quantize a Decimal value to match the target column precision and scale."""',
            "    if not value.is_finite():",
            "        raise ValueError('Decimal replacement values must be finite.')",
            "    quantum = Decimal(1).scaleb(-scale)",
            "    with localcontext() as context:",
            "        context.prec = max(80, precision + scale + 4)",
            "        try:",
            "            scaled = value.quantize(quantum)",
            "        except InvalidOperation as error:",
            "            raise ValueError('The replacement value exceeds the Decimal column capacity.') from error",
            "    if scaled != value:",
            (
                "        raise ValueError(f'The replacement value cannot be represented exactly at decimal scale "
                "{scale}.')"
            ),
            "    digits = scaled.as_tuple().digits",
            "    if any(digits) and len(digits) > precision:",
            "        raise ValueError('The replacement value exceeds the Decimal column precision.')",
            "    return scaled",
        ],
    )


def _add_middle_values_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "middle_values",
        [
            "def middle_values(frame, expression):",
            '    """Return the one or two middle sorted non-null values for an exact median."""',
            "    present = frame.select(expression.alias('value')).filter(pl.col('value').is_not_null())",
            "    count_frame = present.select(pl.len().alias('count'))",
            (
                "    count = (count_frame.collect(engine='streaming') if isinstance(count_frame, pl.LazyFrame) "
                "else count_frame).item()"
            ),
            "    if not count:",
            (
                "        raise ValueError('Cannot fill with the median because the selected column has no present "
                "numeric values.')"
            ),
            "    lower_index = (count - 1) // 2",
            "    window = present.sort('value').slice(lower_index, 2 - (count % 2))",
            (
                "    values = (window.collect(engine='streaming') if isinstance(window, pl.LazyFrame) else "
                "window).get_column('value').to_list()"
            ),
            "    return values[0], values[-1]",
        ],
    )


def _add_stable_float_mean_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "stable_float_mean",
        [
            "def stable_float_mean(frame, expression):",
            '    """Compute a float mean safely for large values and infinities."""',
            "    stats_query = frame.select(",
            "        (expression == float('inf')).any().alias('pos_inf'),",
            "        (expression == float('-inf')).any().alias('neg_inf'),",
            "        expression.filter(expression.is_finite()).abs().max().alias('scale'),",
            "    )",
            (
                "    stats = stats_query.collect(engine='streaming') if isinstance(stats_query, pl.LazyFrame) else "
                "stats_query"
            ),
            "    has_pos, has_neg, scale = bool(stats['pos_inf'][0]), bool(stats['neg_inf'][0]), stats['scale'][0]",
            "    if has_pos and has_neg:",
            (
                "        raise ValueError('Cannot fill with the mean because positive and negative infinity make "
                "it undefined.')"
            ),
            "    if has_pos:",
            "        return float('inf')",
            "    if has_neg:",
            "        return float('-inf')",
            "    if scale is None:",
            (
                "        raise ValueError('Cannot fill with the mean because the selected column has no present "
                "numeric values.')"
            ),
            "    scale = float(scale)",
            "    if scale == 0:",
            "        return 0.0",
            "    mean_query = frame.select((expression / pl.lit(scale)).mean().alias('scaled_mean'))",
            (
                "    mean_frame = mean_query.collect(engine='streaming') if isinstance(mean_query, pl.LazyFrame) "
                "else mean_query"
            ),
            "    return max(-1.0, min(1.0, float(mean_frame.item()))) * scale",
        ],
    )


def _add_most_frequent_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    _add_exact_column_helper(script)
    script.add_helper(
        "most_frequent",
        [
            "def most_frequent(frame, column, expression):",
            '    """Return the unique most common non-missing value or stop on ties."""',
            "    reserved = {column}",
            "    def unique(base):",
            '        """Return a temporary column name that does not collide with column."""',
            "        name = base",
            "        while name in reserved:",
            "            name += '_'",
            "        reserved.add(name)",
            "        return name",
            "    cnt_col, max_col, tie_col = unique('fill_count'), unique('fill_max'), unique('fill_ties')",
            (
                "    counts = frame.select(expression.alias(column)).filter(exact_column(frame, "
                "column).is_not_null()).group_by(exact_column(frame, column)).len(name=cnt_col)"
            ),
            (
                "    winners = counts.with_columns(pl.col(cnt_col).max().alias(max_col)).filter(pl.col(cnt_col) == "
                "pl.col(max_col))"
            ),
            "    query = winners.select(exact_column(frame, column).first().alias(column), pl.len().alias(tie_col))",
            "    result = query.collect(engine='streaming') if isinstance(query, pl.LazyFrame) else query",
            "    ties = int(result[tie_col][0])",
            "    if ties == 0:",
            "        raise ValueError('This column has no non-missing values. Choose a specific value.')",
            "    if ties != 1:",
            (
                "        raise ValueError(f'This column has no single most common value: {ties} values are tied. "
                "Choose a specific value.')"
            ),
            "    return result[column][0]",
        ],
    )


def _add_fill_from_columns_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "fill_from_columns",
        [
            "def fill_from_columns(frame, target, fallbacks):",
            '    """Fill missing values in target from compatible fallback columns in order."""',
            "    schema = frame.collect_schema()",
            "    target_dtype = schema[target]",
            "    output_dtype = target_dtype",
            "    if target_dtype.base_type() == pl.Enum and any(schema[fb] != target_dtype for fb in fallbacks):",
            "        probe_remaining = exact_column(schema, target).is_null()",
            "        probe_widening = pl.lit(False)",
            "        for fb in fallbacks:",
            "            cand = exact_column(schema, fb)",
            "            if schema[fb].is_float():",
            "                cand = cand.fill_nan(None)",
            "            avail = cand.is_not_null()",
            "            if schema[fb] != target_dtype:",
            (
                "                probe_widening = probe_widening | (probe_remaining & avail & "
                "cand.cast(target_dtype, strict=False).is_null())"
            ),
            "            probe_remaining = probe_remaining & ~avail",
            "        probe = frame.select(probe_widening.any().alias('widens'))",
            "        if (probe.collect(engine='streaming') if isinstance(probe, pl.LazyFrame) else probe).item():",
            "            output_dtype = pl.String",
            "    target_value = exact_column(schema, target)",
            (
                "    target_missing = target_value.is_null() | target_value.is_nan() if target_dtype.is_float() "
                "else target_value.is_null()"
            ),
            "    remaining = target_missing",
            "    candidates = []",
            "    for fb in fallbacks:",
            "        fb_dtype = schema[fb]",
            "        if target_dtype == pl.Float32 and fb_dtype == pl.Float64:",
            (
                "            raise ValueError(f'Fallback column {fb!r} cannot be represented exactly as Float32. "
                "Convert the target column to Float64 first.')"
            ),
            "        if target_dtype.base_type() in {pl.Decimal, pl.Datetime} and fb_dtype != target_dtype:",
            (
                "            raise ValueError(f'Fallback column {fb!r} has Polars type {fb_dtype}, not "
                "{target_dtype}. Convert the columns to one exact type before filling.')"
            ),
            "        cand = exact_column(schema, fb)",
            "        if fb_dtype.is_float():",
            "            cand = cand.fill_nan(None)",
            "        avail = cand.is_not_null()",
            (
                "        candidates.append(pl.when(remaining & "
                "avail).then(cand).otherwise(None).cast(output_dtype, strict=True))"
            ),
            "        remaining = remaining & ~avail",
            "    fallback_value = pl.coalesce(candidates)",
            (
                "    output_target = target_value.cast(output_dtype, strict=True) if output_dtype != target_dtype "
                "else target_value"
            ),
            (
                "    result = pl.when(target_missing & "
                "fallback_value.is_not_null()).then(fallback_value).otherwise(output_target)"
            ),
            "    return frame.with_columns(result.alias(target))",
        ],
    )


def _add_fill_directional_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "fill_directional",
        [
            "def fill_directional(frame, target, order_rules, direction, max_gap):",
            '    """Fill complete missing runs forward or backward in an explicit row order."""',
            "    schema = frame.collect_schema()",
            "    reserved = set(schema.names())",
            "    def unique(base):",
            '        """Return a temporary column name that does not collide with schema."""',
            "        name = base",
            "        while name in reserved:",
            "            name += '_'",
            "        reserved.add(name)",
            "        return name",
            (
                "    pos_col, miss_col, run_col, gap_col, cand_col = unique('row_pos'), unique('is_miss'), "
                "unique('miss_run'), unique('gap_len'), unique('fill_cand')"
            ),
            "    target_value = exact_column(schema, target)",
            "    is_float = schema[target].is_float()",
            (
                "    target_missing = target_value.is_null() | target_value.is_nan() if is_float else "
                "target_value.is_null()"
            ),
            "    candidate = target_value.fill_nan(None) if is_float else target_value",
            "    order_exprs = [",
            (
                "        exact_column(schema, r['column']).fill_nan(None) if schema[r['column']].is_float() else "
                "exact_column(schema, r['column'])"
            ),
            "        for r in order_rules",
            "    ]",
            "    ordered = frame.with_row_index(pos_col).sort(",
            "        order_exprs,",
            "        descending=[r.get('direction', 'asc') == 'desc' for r in order_rules],",
            "        nulls_last=[r.get('nulls', 'last') == 'last' for r in order_rules],",
            "        maintain_order=True,",
            "    )",
            "    ordered = ordered.with_columns(target_missing.alias(miss_col))",
            (
                "    ordered = ordered.with_columns((pl.col(miss_col) != "
                "pl.col(miss_col).shift(1).fill_null(False)).cum_sum().alias(run_col))"
            ),
            "    ordered = ordered.with_columns(",
            "        pl.when(pl.col(miss_col)).then(pl.len().over(run_col)).otherwise(0).alias(gap_col),",
            (
                "        (candidate.forward_fill() if direction == 'forward' else "
                "candidate.backward_fill()).alias(cand_col),"
            ),
            "    )",
            "    eligible = pl.col(miss_col) & pl.col(cand_col).is_not_null()",
            "    if max_gap is not None:",
            "        eligible = eligible & (pl.col(gap_col) <= max_gap)",
            "    result = pl.when(eligible).then(pl.col(cand_col)).otherwise(target_value)",
            (
                "    return ordered.with_columns(result.alias(target)).sort(pos_col).drop(pos_col, miss_col, "
                "run_col, gap_col, cand_col)"
            ),
        ],
    )


def _add_fill_grouped_statistic_helper(script: GeneratedScript, statistic: str, family: str | None) -> None:
    _add_exact_column_helper(script)
    name = f"fill_grouped_{statistic.lower()}"
    common_prelude = [
        f"def {name}(frame, target, keys):",
        f'    """Fill missing values with the per-group {statistic}."""',
        "    schema = frame.collect_schema()",
        "    target_dtype = schema[target]",
        "    object_cols = [col for col in [target, *keys] if schema[col] == pl.Object]",
        "    if object_cols:",
        (
            "        raise ValueError('Grouped fills require native scalar Polars columns; Object columns are not "
            "supported: ' + ', '.join(object_cols))"
        ),
        "    target_value = exact_column(schema, target)",
        "    if target_dtype.is_float():",
        "        target_value = target_value.fill_nan(None)",
        "    reserved = set(schema.names())",
        "    def unique(base):",
        '        """Return a temporary column name that does not collide with schema."""',
        "        cand = base",
        "        while cand in reserved:",
        "            cand += '_'",
        "        reserved.add(cand)",
        "        return cand",
        "    norm_keys, key_exprs = [], []",
        "    for idx, key in enumerate(keys):",
        "        kname = unique(f'group_key_{idx}')",
        "        kexpr = exact_column(schema, key)",
        "        if schema[key].is_float():",
        "            kexpr = kexpr.fill_nan(None)",
        "        norm_keys.append(kname)",
        "        key_exprs.append(kexpr.alias(kname))",
        "    fill_name = unique('group_fill')",
        "    normalized = frame.with_columns(key_exprs)",
    ]
    if statistic == "mean":
        body = [
            (
                "    pos_col, neg_col, scale_col, scaled_col = unique('pos_inf'), unique('neg_inf'), "
                "unique('scale'), unique('scaled')"
            ),
            "    stats = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "        (target_value == float('inf')).any().alias(pos_col),",
            "        (target_value == float('-inf')).any().alias(neg_col),",
            "        target_value.filter(target_value.is_finite()).abs().max().alias(scale_col),",
            "    )",
            "    annotated = normalized.join(stats, on=norm_keys, how='left', nulls_equal=True, maintain_order='left')",
            "    summary = annotated.group_by(norm_keys, maintain_order=True).agg(",
            "        pl.col(pos_col).first(), pl.col(neg_col).first(), pl.col(scale_col).first(),",
            "        (target_value / pl.col(scale_col)).filter(target_value.is_finite()).mean().alias(scaled_col),",
            "    )",
            "    fill = (",
            "        pl.when(pl.col(pos_col) & pl.col(neg_col)).then(None)",
            "        .when(pl.col(pos_col)).then(float('inf'))",
            "        .when(pl.col(neg_col)).then(float('-inf'))",
            "        .when(pl.col(scale_col).is_null()).then(None)",
            "        .when(pl.col(scale_col) == 0).then(0.0)",
            "        .otherwise(pl.col(scaled_col).clip(-1.0, 1.0) * pl.col(scale_col))",
            "        .cast(target_dtype, strict=True).alias(fill_name)",
            "    )",
            "    summary = summary.select(*norm_keys, fill)",
        ]
    elif statistic == "mostFrequent":
        body = [
            "    cnt_col, max_col, tie_col = unique('cnt'), unique('max_cnt'), unique('ties')",
            (
                "    counts = normalized.filter(target_value.is_not_null()).group_by([*[pl.col(k) for k in "
                "norm_keys], exact_column(schema, target)], maintain_order=True).len(name=cnt_col)"
            ),
            (
                "    winners = counts.with_columns(pl.col(cnt_col).max().over(norm_keys).alias(max_col)).filter("
                "pl.col(cnt_col) == pl.col(max_col))"
            ),
            (
                "    summary = winners.group_by(norm_keys, maintain_order=True).agg(exact_column(schema, "
                "target).first().alias(fill_name), pl.len().alias(tie_col))"
            ),
            (
                "    summary = summary.with_columns(pl.when(pl.col(tie_col) == "
                "1).then(pl.col(fill_name)).otherwise(None).cast(target_dtype, "
                "strict=True).alias(fill_name)).drop(tie_col)"
            ),
        ]
    elif family == "float":
        body = [
            "    lo_col, hi_col = unique('low'), unique('high')",
            "    summary = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "        target_value.quantile(0.5, interpolation='lower').alias(lo_col),",
            "        target_value.quantile(0.5, interpolation='higher').alias(hi_col),",
            "    )",
            "    lo, hi = pl.col(lo_col), pl.col(hi_col)",
            "    same_sign = (lo < 0) == (hi < 0)",
            (
                "    midpoint = pl.when(lo == hi).then(lo).when(lo.is_finite() & hi.is_finite() & "
                "same_sign).then(lo + (hi - lo) / 2.0).otherwise((lo / 2.0) + (hi / "
                "2.0)).fill_nan(None).cast(target_dtype, strict=True).alias(fill_name)"
            ),
            "    summary = summary.select(*norm_keys, midpoint)",
        ]
    else:
        if family in {"decimal", None}:
            script.add_import("from decimal import Decimal, localcontext")
            _add_decimal_at_scale_helper(script)
        body = [
            "    lo_col, hi_col = unique('low'), unique('high')",
            "    if target_dtype.is_float():",
            "        summary = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "            target_value.quantile(0.5, interpolation='lower').alias(lo_col),",
            "            target_value.quantile(0.5, interpolation='higher').alias(hi_col),",
            "        )",
            "        lo, hi = pl.col(lo_col), pl.col(hi_col)",
            "        same_sign = (lo < 0) == (hi < 0)",
            (
                "        midpoint = pl.when(lo == hi).then(lo).when(lo.is_finite() & hi.is_finite() & "
                "same_sign).then(lo + (hi - lo) / 2.0).otherwise((lo / 2.0) + (hi / "
                "2.0)).fill_nan(None).cast(target_dtype, strict=True).alias(fill_name)"
            ),
            "        summary = summary.select(*norm_keys, midpoint)",
            "    else:",
            "        miss_col = unique('has_miss')",
            "        present = target_value.drop_nulls()",
            "        summary = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "            present.sort().slice((present.len() - 1) // 2, 1).first().alias(lo_col),",
            "            present.sort().slice(present.len() // 2, 1).first().alias(hi_col),",
            "            target_value.is_null().any().alias(miss_col),",
            "        )",
            "        def calc(item):",
            '            """Compute one group exact median from its middle pair."""',
            "            if not item[miss_col] or item[lo_col] is None or item[hi_col] is None:",
            "                return None",
            "            lo, hi = item[lo_col], item[hi_col]",
            "            if target_dtype.is_integer():",
            "                total = int(lo) + int(hi)",
            "                if total % 2:",
            (
                "                    raise ValueError('The integer median is fractional. Cast the column to float "
                "or decimal before filling missing values.')"
            ),
            "                return total // 2",
            *(
                [
                    "            if isinstance(target_dtype, pl.Decimal):",
                    "                left, right = Decimal(lo), Decimal(hi)",
                    "                with localcontext() as ctx:",
                    (
                        "                    ctx.prec = max(80, target_dtype.precision + target_dtype.scale + 4, "
                        "len(left.as_tuple().digits) + len(right.as_tuple().digits) + target_dtype.scale + 4)"
                    ),
                    "                    val = (left + right) / Decimal(2)",
                    "                return decimal_at_scale(val, target_dtype.precision, target_dtype.scale)",
                ]
                if family in {"decimal", None}
                else []
            ),
            "            raise ValueError('Grouped median requires an integer or decimal Polars column.')",
            (
                "        fill = pl.struct(lo_col, hi_col, miss_col).map_batches(lambda items: "
                "pl.Series([calc(item) for item in items.struct.unnest().iter_rows(named=True)], "
                "dtype=target_dtype), return_dtype=target_dtype, is_elementwise=True).alias(fill_name)"
            ),
            "        summary = summary.select(*norm_keys, fill)",
        ]
    tail = [
        "    mapping = summary.lazy() if isinstance(frame, pl.LazyFrame) else summary",
        "    joined = normalized.join(mapping, on=norm_keys, how='left', nulls_equal=True, maintain_order='left')",
        "    eligible = target_value.is_null() & pl.col(fill_name).is_not_null()",
        "    result = pl.when(eligible).then(pl.col(fill_name)).otherwise(exact_column(schema, target)).alias(target)",
        "    return joined.with_columns(result).drop(*norm_keys, fill_name)",
    ]
    script.add_helper(name, [*common_prelude, *body, *tail])


def _add_fill_linear_interpolation_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "fill_linear_interpolation",
        [
            "def fill_linear_interpolation(frame, target, coordinate, max_gap):",
            '    """Fill missing float values by linear interpolation along a unique finite coordinate."""',
            "    schema = frame.collect_schema()",
            "    target_dtype, coord_dtype = schema[target], schema[coordinate]",
            "    if not target_dtype.is_float():",
            "        raise ValueError('Linear interpolation requires a floating-point target column.')",
            "    if coord_dtype in {pl.Int128, pl.UInt128}:",
            (
                "        raise ValueError('Linear interpolation does not support 128-bit integer coordinates; "
                "convert the coordinate to a narrower exact type first.')"
            ),
            (
                "    kind = 'integer' if coord_dtype.is_integer() else 'float' if coord_dtype.is_float() else "
                "'decimal' if coord_dtype.base_type() == pl.Decimal else 'date' if coord_dtype == pl.Date else "
                "'datetime' if coord_dtype.base_type() == pl.Datetime else None"
            ),
            "    if kind is None:",
            "        raise ValueError('Linear interpolation coordinates must be numeric, dates, or datetimes.')",
            "    def project(expr, minimum):",
            '        """Project coordinate values relative to minimum into Float64."""',
            "        if kind == 'float':",
            "            return expr.cast(pl.Float64)",
            "        min_expr = minimum if isinstance(minimum, pl.Expr) else pl.lit(minimum, dtype=coord_dtype)",
            "        if kind in {'integer', 'datetime'}:",
            "            return (expr.cast(pl.Int128) - min_expr.cast(pl.Int128)).cast(pl.Float64)",
            "        if kind == 'date':",
            (
                "            return (expr.cast(pl.Int32).cast(pl.Int64) - "
                "min_expr.cast(pl.Date).cast(pl.Int32).cast(pl.Int64)).cast(pl.Float64)"
            ),
            "        ex = pl.Decimal(38, coord_dtype.scale)",
            "        return (expr.cast(ex) - min_expr.cast(ex)).cast(pl.Float64)",
            "    def roundtrip(expr, minimum):",
            '        """Check whether projecting to Float64 preserves exact coordinate offsets."""',
            "        if kind == 'float':",
            "            return pl.lit(True)",
            "        min_expr = minimum if isinstance(minimum, pl.Expr) else pl.lit(minimum, dtype=coord_dtype)",
            "        if kind in {'integer', 'datetime'}:",
            "            diff = expr.cast(pl.Int128) - min_expr.cast(pl.Int128)",
            "            return diff.cast(pl.Float64).cast(pl.Int128) == diff",
            "        if kind == 'date':",
            (
                "            diff = expr.cast(pl.Int32).cast(pl.Int64) - "
                "min_expr.cast(pl.Date).cast(pl.Int32).cast(pl.Int64)"
            ),
            "            return diff.cast(pl.Float64).cast(pl.Int64) == diff",
            "        ex = pl.Decimal(38, coord_dtype.scale)",
            "        diff = expr.cast(ex) - min_expr.cast(ex)",
            "        return diff.cast(pl.Float64).cast(ex) == diff",
            "    src_coord = exact_column(schema, coordinate)",
            (
                "    invalid_coord = src_coord.is_null() | ~src_coord.is_finite() if coord_dtype.is_float() else "
                "src_coord.is_null()"
            ),
            "    reserved = set(schema.names())",
            "    def unique(base):",
            '        """Return a temporary column name that does not collide with schema."""',
            "        cand = base",
            "        while cand in reserved:",
            "            cand += '_'",
            "        reserved.add(cand)",
            "        return cand",
            "    vmin, vcoord = unique('interp_min'), unique('interp_coord')",
            "    vframe = frame.with_columns(src_coord.min().alias(vmin))",
            "    vproj = project(src_coord, pl.col(vmin))",
            "    vrt = roundtrip(src_coord, pl.col(vmin))",
            "    squery = vframe.with_columns(vproj.alias(vcoord)).select(",
            (
                "        pl.len().alias('count'), invalid_coord.sum().alias('invalid'), "
                "src_coord.n_unique().alias('unique'),"
            ),
            "        pl.col(vcoord).n_unique().alias('p_unique'), pl.col(vcoord).is_finite().all().alias('p_finite'),",
            "        vrt.all().alias('p_exact'), pl.col(vmin).first().alias('minimum'),",
            "    )",
            "    try:",
            "        summary = squery.collect(engine='streaming') if isinstance(squery, pl.LazyFrame) else squery",
            "    except Exception as error:",
            (
                "        raise ValueError('Linear interpolation cannot represent the selected coordinate distances "
                "exactly.') from error"
            ),
            "    count = int(summary['count'][0])",
            "    if int(summary['invalid'][0] or 0):",
            (
                "        raise ValueError('Linear interpolation requires every coordinate value to be present and "
                "finite.')"
            ),
            "    if int(summary['unique'][0]) != count:",
            "        raise ValueError('Linear interpolation requires unique coordinate values.')",
            (
                "    if count and (not bool(summary['p_finite'][0]) or not bool(summary['p_exact'][0]) or "
                "int(summary['p_unique'][0]) != count):"
            ),
            (
                "        raise ValueError('Linear interpolation cannot preserve the selected coordinate distances "
                "exactly enough; choose a lower-precision coordinate column.')"
            ),
            "    num_coord = project(src_coord, summary['minimum'][0] if count else None)",
            (
                "    pos, miss, run, gap, coord_col = unique('pos'), unique('miss'), unique('run'), unique('gap'), "
                "unique('coord')"
            ),
            "    lv_col, rv_col, lc_col, rc_col = unique('lv'), unique('rv'), unique('lc'), unique('rc')",
            "    tval = exact_column(schema, target)",
            "    missing = tval.is_null() | tval.is_nan()",
            "    ptarget = pl.when(missing).then(None).otherwise(tval)",
            "    pcoord = pl.when(missing).then(None).otherwise(pl.col(coord_col))",
            "    ordered = (",
            "        frame.with_row_index(pos).sort(exact_column(schema, coordinate), maintain_order=True)",
            "        .with_columns(missing.alias(miss), num_coord.alias(coord_col))",
            "        .with_columns(",
            "            (pl.col(miss) != pl.col(miss).shift(1).fill_null(False)).cum_sum().alias(run),",
            (
                "            ptarget.shift(1).forward_fill().alias(lv_col), "
                "ptarget.shift(-1).backward_fill().alias(rv_col),"
            ),
            "            pcoord.shift(1).forward_fill().alias(lc_col), pcoord.shift(-1).backward_fill().alias(rc_col),",
            "        )",
            "        .with_columns(pl.when(pl.col(miss)).then(pl.len().over(run)).otherwise(0).alias(gap))",
            "    )",
            "    lc, rc, cc = pl.col(lc_col), pl.col(rc_col), pl.col(coord_col)",
            "    span = rc - lc",
            (
                "    weight = pl.when(span.is_finite()).then((cc - lc) / span).otherwise(((cc / 2.0) - (lc / 2.0)) "
                "/ ((rc / 2.0) - (lc / 2.0)))"
            ),
            "    lv, rv = pl.col(lv_col), pl.col(rv_col)",
            "    interp = (",
            "        pl.when((lv == rv) & (lv != 0.0)).then(lv)",
            (
                "        .when((weight == 0.5) & (lv.abs() < 2.2250738585072014e-308) & (rv.abs() < "
                "2.2250738585072014e-308)).then((lv + rv) / 2.0)"
            ),
            "        .otherwise((pl.lit(1.0) - weight) * lv + weight * rv).cast(target_dtype)",
            "    )",
            (
                "    eligible = pl.col(miss) & lv.is_finite() & rv.is_finite() & weight.is_finite() & "
                "weight.is_between(0.0, 1.0, closed='both')"
            ),
            "    if max_gap is not None:",
            "        eligible = eligible & (pl.col(gap) <= max_gap)",
            (
                "    return ordered.with_columns(pl.when(eligible).then(interp).otherwise(tval).alias("
                "target)).sort(pos).drop(pos, miss, run, gap, coord_col, lv_col, rv_col, lc_col, rc_col)"
            ),
        ],
    )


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
            right_is_column = False
            lines.append(
                f"formula_left, formula_right = integer_formula_operands("
                f"df, formula_expression, {value!r}, {operator!r})"
            )
            lines.append(f"formula_expression = formula_left {symbol} formula_right")
        else:
            if right_ref is not None:
                right_expr = _col_expr(script, bound_column_name(right_ref, "formula"))
                right_is_column = True
            else:
                right_expr = f"pl.lit({raw_value!r})"
                right_is_column = False
            lines.append("formula_left = formula_expression")
            lines.append(f"formula_right = {right_expr}")
            lines.append(f"formula_expression = formula_left {symbol} formula_right")
        if operator != "divide":
            _add_check_integer_formula_helper(
                script,
                operator=operator,
                right_is_column=right_is_column,
                narrow_int=False,
            )
            lines.append(
                f"check_integer_formula(df, formula_left, formula_right, {operator!r}, "
                f"formula_expression, right_is_column={right_is_column!r})"
            )
    lines.append(f"df = df.with_columns(formula_expression.alias({target!r}))")
    return lines


def _compile_formula(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    if "terms" in params:
        return _compile_formula_chain(script, params)
    script.add_import("import polars as pl")
    left_column = bound_column_name(params["leftColumn"], "formula")
    left_family, _ = _ref_family(params["leftColumn"])
    right_ref = params.get("rightColumn")
    right_family, _ = _ref_family(right_ref) if right_ref else (None, None)
    operator = str(params["operator"])
    symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%", "power": "**"}[operator]
    target = params["newColumn"]
    left_expr = _col_expr(script, left_column)

    if not right_ref and isinstance(params.get("value"), str):
        value = formula_scalar_value(params["value"])
        if left_family == "integer":
            _add_formula_integer_operands_helper(script)
            return [
                f"left, right = integer_formula_operands(df, {left_column!r}, {value!r}, {operator!r})",
                f"df = df.with_columns((left {symbol} right).alias({target!r}))",
            ]
        if left_family in {"float", "decimal"}:
            lit = _format_typed_literal(script, value, "integer")
            return [f"df = df.with_columns(({left_expr} {symbol} {lit}).alias({target!r}))"]
        # Unknown or boolean family with integer string literal.
        _add_formula_integer_operands_helper(script)
        lines = [f"left, right = integer_formula_operands(df, {left_column!r}, {value!r}, {operator!r})"]
        if operator in {"add", "subtract", "multiply"}:
            _add_check_integer_formula_helper(script, operator=operator, right_is_column=False, narrow_int=False)
            lines.extend(
                [
                    f"if df.collect_schema()[{left_column!r}] == pl.Boolean:",
                    f"    check_integer_formula(df, left, right, {operator!r}, (left {symbol} right))",
                ]
            )
        lines.append(f"df = df.with_columns((left {symbol} right).alias({target!r}))")
        return lines

    right_expr = (
        _col_expr(script, bound_column_name(right_ref, "formula")) if right_ref else f"pl.lit({params['value']!r})"
    )
    expression = f"({left_expr} {symbol} {right_expr})"
    if operator == "divide":
        return [f"df = df.with_columns({expression}.alias({target!r}))"]

    # Float or decimal operands (or float literal) never need integer overflow checks.
    literal_is_float = not right_ref and isinstance(params.get("value"), float)
    if left_family in {"float", "decimal"} or right_family in {"float", "decimal"} or literal_is_float:
        return [f"df = df.with_columns({expression}.alias({target!r}))"]

    left_raw = str(params["leftColumn"].get("rawType", ""))
    right_raw = str(right_ref.get("rawType", "")) if right_ref else ""
    scalar_val = params.get("value")
    narrow_scalar = (
        not right_ref
        and isinstance(scalar_val, int)
        and not isinstance(scalar_val, bool)
        and -(2**63) <= scalar_val <= 2**63 - 1
    )
    narrow_int = (
        operator in {"add", "subtract", "multiply"}
        and left_raw in _POLARS_NARROW_INT_TYPES
        and ((bool(right_ref) and right_raw in _POLARS_NARROW_INT_TYPES) or narrow_scalar)
    )
    _add_check_integer_formula_helper(
        script,
        operator=operator,
        right_is_column=bool(right_ref),
        narrow_int=narrow_int,
    )
    return [
        (
            f"check_integer_formula(df, {left_expr}, {right_expr}, {operator!r}, {expression}, "
            f"right_is_column={bool(right_ref)!r})"
        ),
        f"df = df.with_columns({expression}.alias({target!r}))",
    ]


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


_POLARS_NARROW_INT_TYPES = frozenset({"Int8", "Int16", "Int32", "Int64", "UInt8", "UInt16", "UInt32"})


def _add_check_integer_formula_helper(
    script: GeneratedScript,
    *,
    operator: str | None = None,
    right_is_column: bool = True,
    narrow_int: bool = False,
) -> None:
    script.add_import("import polars as pl")
    state = script.helper_state.setdefault(
        "check_integer_formula",
        {"ops": set(), "right_is_column": False, "narrow_int": True},
    )
    if operator is None:
        state["ops"].update({"add", "subtract", "multiply", "modulo"})
    else:
        state["ops"].add(operator)
    if right_is_column:
        state["right_is_column"] = True
    if not narrow_int:
        state["narrow_int"] = False
    ops: set[str] = state["ops"]
    if state["narrow_int"] and ops <= {"add", "subtract", "multiply"}:
        exact_map = {"add": "el + er", "subtract": "el - er", "multiply": "el * er"}
        ordered_ops = [op for op in ("add", "subtract", "multiply") if op in ops]
        if len(ordered_ops) == 1:
            op_expr = (
                exact_map[ordered_ops[0]].replace("el", "left.cast(pl.Int128)").replace("er", "right.cast(pl.Int128)")
            )
            exact_lines = [f"    exact = {op_expr}"]
        else:
            entries = ", ".join(f"{op!r}: {exact_map[op]}" for op in ordered_ops)
            exact_lines = [
                "    el, er = left.cast(pl.Int128), right.cast(pl.Int128)",
                f"    exact = {{{entries}}}[operator]",
            ]
        script.helpers["check_integer_formula"] = [
            "def check_integer_formula(frame, left, right, operator, result, *, right_is_column=False):",
            '    """Stop if an integer formula overflows or loses precision."""',
            "    query = frame if isinstance(frame, pl.LazyFrame) else frame.lazy()",
            "    schema = query.select(left.alias('l'), right.alias('r'), result.alias('o')).collect_schema()",
            "    lt, rt, ot = schema['l'], schema['r'], schema['o']",
            (
                "    if not ((lt.is_integer() and rt.is_integer()) or "
                "(ot.is_integer() and all(t.is_integer() or t == pl.Boolean for t in (lt, rt)))):"
            ),
            "        return",
            *exact_lines,
            "    safe = (result.cast(pl.Int128, strict=False) == exact).fill_null(False) | exact.is_null()",
            "    invalid = frame.select((~safe).any().alias('invalid'))",
            "    if (invalid.collect(engine='streaming') if isinstance(invalid, pl.LazyFrame) else invalid).item():",
            "        raise ValueError('Formula exceeds native integer capacity or loses precision.')",
        ]
        return
    include_power = "power" in ops
    needs_col_uint128 = state["right_is_column"] and bool(ops & {"add", "subtract", "multiply"})
    needs_magnitude = bool(ops & {"multiply", "power"})
    needs_min = bool(ops & {"add", "subtract"})
    needs_max = bool(ops & {"add", "subtract", "multiply"})

    power_lines = (
        [
            "        if operator == 'power':",
            "            def root_limit(capacity, exponent):",
            '                """Return the largest integer whose power fits in capacity."""',
            "                if exponent <= 1:",
            "                    return 2**128 - 1 if exponent == 0 else capacity",
            "                low, high = 0, 1 << ((capacity.bit_length() + exponent - 1) // exponent)",
            "                while low < high:",
            "                    mid = (low + high + 1) // 2",
            "                    low, high = (mid, high) if mid**exponent <= capacity else (low, mid - 1)",
            "                return low",
            "            index = right.clip(lower_bound=0, upper_bound=127).cast(pl.UInt32)",
            (
                "            limit = pl.lit([str(root_limit(top, e)) for e in range(128)])"
                ".cast(pl.List(pl.UInt128)).list.get(index)"
            ),
            "            if not unsigned:",
            (
                "                neg_limit = pl.lit([str(root_limit(-bottom, e)) for e in range(128)])"
                ".cast(pl.List(pl.UInt128)).list.get(index)"
            ),
            "                limit = pl.when((left < 0) & (right % 2 == 1)).then(neg_limit).otherwise(limit)",
            "            limit = pl.when(right > 127).then(pl.lit('1').cast(pl.UInt128)).otherwise(limit)",
            "            absolute = left.cast(pl.UInt128) if unsigned else magnitude(left)",
            "            safe = ((right >= 0) & (right < 2**32)).fill_null(True) & (absolute <= limit).fill_null(True)",
            "        else:",
        ]
        if include_power
        else []
    )
    indent = "            " if include_power else "        "

    uint128_lines = (
        [
            "    if dtype == pl.UInt128 and operator in {'add', 'subtract', 'multiply'} and right_is_column:",
            "        parts = pl.__version__.split('.')",
            (
                "        if not (len(parts) == 3 and all(p.isdecimal() for p in parts) "
                "and tuple(int(p) for p in parts[:2]) >= (1, 36)):"
            ),
            (
                "            raise ValueError('Formula producing UInt128 from two columns requires "
                "stable Polars 1.36 or later.')"
            ),
        ]
        if needs_col_uint128
        else []
    )

    bool_guard = (
        "all(t.is_integer() or t == pl.Boolean for t in (left_type, right_type))"
        if ops <= {"add", "subtract", "multiply"}
        else (
            "operator in {'add', 'subtract', 'multiply'} and "
            "all(t.is_integer() or t == pl.Boolean for t in (left_type, right_type))"
        )
    )

    magnitude_lines = (
        [
            "    def magnitude(value):",
            '        """Return the unsigned 128-bit magnitude of a signed integer expression."""',
            "        neg = pl.lit(0, dtype=pl.Int128) - (value.clip(upper_bound=-1).cast(pl.Int128) + 1)",
            (
                "        return pl.when(value < 0).then(neg.cast(pl.UInt128) + pl.lit('1').cast(pl.UInt128))"
                ".otherwise(value.clip(lower_bound=0).cast(pl.UInt128))"
            ),
        ]
        if needs_magnitude
        else []
    )

    bound_lines: list[str] = []
    if needs_min and needs_max:
        bound_lines.append(
            "        minimum, maximum = pl.lit(str(bottom)).cast(dtype, strict=True), "
            "pl.lit(str(top)).cast(dtype, strict=True)"
        )
    elif needs_max:
        bound_lines.append("        maximum = pl.lit(str(top)).cast(dtype, strict=True)")

    non_power_ops = ops - {"power"}
    if non_power_ops == {"multiply"}:
        unsigned_body = [f"{indent}    within = (cr == 0) | (cl <= maximum // cr.clip(lower_bound=1))"]
        signed_body = [
            f"{indent}    la, ra = magnitude(cl), magnitude(cr)",
            (
                f"{indent}    cap = pl.when((cl < 0) != (cr < 0)).then(pl.lit(str(-bottom)).cast(pl.UInt128))"
                ".otherwise(pl.lit(str(top)).cast(pl.UInt128))"
            ),
            f"{indent}    within = (ra == 0) | (la <= cap // ra.clip(lower_bound=1))",
        ]
    elif non_power_ops == {"add"}:
        unsigned_body = [f"{indent}    within = cl <= maximum - cr"]
        signed_body = [
            f"{indent}    pos, neg = cr.clip(lower_bound=0), cr.clip(upper_bound=0)",
            f"{indent}    within = (cl <= maximum - pos) & (cl >= minimum - neg)",
        ]
    elif non_power_ops == {"subtract"}:
        unsigned_body = [f"{indent}    within = cl >= cr"]
        signed_body = [
            f"{indent}    pos, neg = cr.clip(lower_bound=0), cr.clip(upper_bound=0)",
            f"{indent}    within = (cl <= maximum + neg) & (cl >= minimum + pos)",
        ]
    elif non_power_ops == {"modulo"} or not non_power_ops:
        unsigned_body = [f"{indent}    within = pl.lit(True)"]
        signed_body = [f"{indent}    within = pl.lit(True)"]
    else:
        unsigned_body = [
            (
                f"{indent}    within = (cl <= maximum - cr) if operator == 'add' else (cl >= cr) "
                "if operator == 'subtract' else ((cr == 0) | (cl <= maximum // cr.clip(lower_bound=1))) "
                "if operator == 'multiply' else pl.lit(True)"
            )
        ]
        signed_body = [f"{indent}    pos, neg = cr.clip(lower_bound=0), cr.clip(upper_bound=0)"] if needs_min else []
        first_branch = True
        for op_name, branch_lines in (
            ("add", [f"{indent}        within = (cl <= maximum - pos) & (cl >= minimum - neg)"]),
            ("subtract", [f"{indent}        within = (cl <= maximum + neg) & (cl >= minimum + pos)"]),
            (
                "multiply",
                [
                    f"{indent}        la, ra = magnitude(cl), magnitude(cr)",
                    (
                        f"{indent}        cap = pl.when((cl < 0) != (cr < 0))"
                        ".then(pl.lit(str(-bottom)).cast(pl.UInt128))"
                        ".otherwise(pl.lit(str(top)).cast(pl.UInt128))"
                    ),
                    f"{indent}        within = (ra == 0) | (la <= cap // ra.clip(lower_bound=1))",
                ],
            ),
        ):
            if op_name in non_power_ops:
                kw = "if" if first_branch else "elif"
                signed_body.append(f"{indent}    {kw} operator == {op_name!r}:")
                signed_body.extend(branch_lines)
                first_branch = False
        signed_body.extend([f"{indent}    else:", f"{indent}        within = pl.lit(True)"])

    exact_map = {"add": "el + er", "subtract": "el - er", "multiply": "el * er", "modulo": "el % er"}
    float64_ops = [op for op in ("add", "subtract", "multiply", "modulo") if op in non_power_ops]
    if len(float64_ops) == 1:
        op_expr = exact_map[float64_ops[0]].replace("el", "left.cast(pl.Int128)").replace("er", "right.cast(pl.Int128)")
        float64_lines = [
            (
                "    elif dtype == pl.Float64 and all("
                "int(str(t).removeprefix('U').removeprefix('Int')) <= 64 for t in (left_type, right_type)):"
            ),
            f"        exact = {op_expr}",
            "        safe = (result.cast(pl.Int128, strict=False) == exact).fill_null(False) | exact.is_null()",
        ]
    elif float64_ops:
        entries = ", ".join(f"{op!r}: {exact_map[op]}" for op in float64_ops)
        float64_lines = [
            (
                "    elif dtype == pl.Float64 and all("
                "int(str(t).removeprefix('U').removeprefix('Int')) <= 64 for t in (left_type, right_type)):"
            ),
            "        el, er = left.cast(pl.Int128), right.cast(pl.Int128)",
            f"        exact = {{{entries}}}[operator]",
            "        safe = (result.cast(pl.Int128, strict=False) == exact).fill_null(False) | exact.is_null()",
        ]
    else:
        float64_lines = []

    within_lines = (
        [f"{indent}safe = (left.is_null() | right.is_null()) | (cl.is_not_null() & cr.is_not_null())"]
        if non_power_ops == {"modulo"} or not non_power_ops
        else [
            f"{indent}safe = (left.is_null() | right.is_null()) | (cl.is_not_null() & cr.is_not_null())",
            f"{indent}if unsigned:",
            *unsigned_body,
            f"{indent}else:",
            *signed_body,
            f"{indent}safe = safe & within.fill_null(True)",
        ]
    )

    script.helpers["check_integer_formula"] = [
        "def check_integer_formula(frame, left, right, operator, result, *, right_is_column=False):",
        '    """Stop if an integer formula would overflow Polars native integer capacity."""',
        "    query = frame if isinstance(frame, pl.LazyFrame) else frame.lazy()",
        "    schema = query.select(left.alias('left'), right.alias('right'), result.alias('result')).collect_schema()",
        "    left_type, right_type, dtype = schema['left'], schema['right'], schema['result']",
        *uint128_lines,
        f"    if not ((left_type.is_integer() and right_type.is_integer()) or (dtype.is_integer() and {bool_guard})):",
        "        return",
        *magnitude_lines,
        "    if dtype.is_integer():",
        "        bits = int(str(dtype).removeprefix('U').removeprefix('Int'))",
        "        unsigned = str(dtype).startswith('U')",
        "        bottom, top = (0, 2**bits - 1) if unsigned else (-(2 ** (bits - 1)), 2 ** (bits - 1) - 1)",
        *bound_lines,
        *power_lines,
        f"{indent}cl, cr = left.cast(dtype, strict=False), right.cast(dtype, strict=False)",
        *within_lines,
        *float64_lines,
        "    else:",
        "        raise ValueError('Formula operands exceed native integer capacity.')",
        "    invalid = frame.select((~safe).any().alias('invalid'))",
        "    if (invalid.collect(engine='streaming') if isinstance(invalid, pl.LazyFrame) else invalid).item():",
        "        raise ValueError('Formula exceeds native integer capacity or loses precision.')",
    ]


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

        if op == "sum" and family in {"integer", None}:
            _add_checked_integer_sum_helper(script)
            if family == "integer":
                agg_exprs.append(f"checked_integer_sum({val_expr}, df.collect_schema()[{col!r}]).alias({alias!r})")
            else:
                agg_exprs.append(
                    f"(checked_integer_sum({val_expr}, df.collect_schema()[{col!r}]).alias({alias!r}) "
                    f"if df.collect_schema()[{col!r}].is_integer() else {_agg_method_expr(val_expr, op, alias)})"
                )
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


def _add_checked_integer_sum_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "checked_integer_sum",
        [
            "def checked_integer_sum(expression, dtype):",
            '    """Sum integers across groups and stop if any total exceeds 38 digits."""',
            f"    limit = {_PORTABLE_INTEGER_MAX}",
            f"    limb_base = {_POLARS_INTEGER_LIMB_BASE}",
            f"    limb_count = {_POLARS_INTEGER_LIMB_COUNT}",
            "    def combine(parts):",
            '        """Combine base-10^9 integer limbs and check the 38-digit limit."""',
            "        if parts.is_empty():",
            "            return pl.Series([], dtype=pl.Int128)",
            "        row = parts.item()",
            "        total = sum(int(row[f'limb_{i}'] or 0) * (limb_base ** i) for i in range(limb_count))",
            "        if not -limit <= total <= limit:",
            "            raise ValueError('Integer result exceeds the portable 38-digit envelope.')",
            "        return pl.Series([total], dtype=pl.Int128)",
            "    native_type = pl.UInt128 if dtype == pl.UInt128 else pl.Int128",
            "    remaining = expression if dtype == pl.UInt128 else expression.cast(pl.Int128)",
            "    base = pl.lit(limb_base, dtype=native_type)",
            "    limbs = []",
            "    for i in range(limb_count - 1):",
            "        limbs.append((remaining % base).cast(pl.Int128).sum().alias(f'limb_{i}'))",
            "        remaining = remaining // base",
            "    limbs.append(remaining.cast(pl.Int128).sum().alias(f'limb_{limb_count - 1}'))",
            "    return pl.struct(limbs).map_batches(combine, return_dtype=pl.Int128, returns_scalar=True)",
        ],
    )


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


def _add_replace_text_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "replace_matches_text",
        [
            "def replace_matches_text(frame, column, pattern, replacement, whole_cell, row=None):",
            '    """Replace matching text in a text, categorical, or enum column."""',
            "    schema = frame.collect_schema()",
            "    dtype = schema[column]",
            "    value = exact_column(schema, column)",
            "    selected = frame",
            "    if row is not None:",
            (
                "        height = frame.select(pl.len()).collect().item() if isinstance(frame, pl.LazyFrame) else "
                "frame.height"
            ),
            "        if not 0 <= row < height:",
            "            raise ValueError(f'Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.')",
            "        selected = frame.slice(row, 1)",
            "    distinct = selected.select(value.unique().alias('value'))",
            "    distinct = distinct.collect(engine='streaming') if isinstance(distinct, pl.LazyFrame) else distinct",
            "    label = pl.col('value').cast(pl.String) if dtype.base_type() != pl.String else pl.col('value')",
            "    text = pl.col('label')",
            "    if whole_cell:",
            "        new_text = pl.when(text.str.contains(f'^(?:{pattern})$')).then(pl.lit(replacement))",
            "    else:",
            "        grouped = f'(?:{pattern})'",
            (
                "        new_text = pl.when(text.str.contains(grouped)).then(text.str.replace_all(grouped, "
                "replacement.replace('$', '$$')))"
            ),
            (
                "    changes = distinct.with_columns(label.alias('label')).with_columns(new_text.alias("
                "'text')).filter(pl.col('text').is_not_null() & (pl.col('text') != pl.col('label')))"
            ),
            "    if not changes.height:",
            "        return frame",
            (
                "    typed = pl.col('text').cast(dtype, strict=False) if dtype.base_type() == pl.Enum else "
                "pl.col('text').cast(dtype)"
            ),
            "    if dtype.base_type() == pl.Enum:",
            "        refused = changes.filter(typed.is_null())",
            "        if refused.height:",
            (
                "            raise ValueError(f\"Replacing in {column!r} gives {refused.item(0, 'text')!r}, which "
                "isn't one of the column's categories.\")"
            ),
            "    changes = changes.select('value', typed.alias('new'))",
            "    expression = value.replace(changes.get_column('value'), changes.get_column('new'))",
            "    if row is not None:",
            "        expression = pl.when(pl.int_range(pl.len()) == row).then(expression).otherwise(value)",
            "    return frame.with_columns(expression.alias(column))",
        ],
    )


def _add_replace_family_helper(script: GeneratedScript, family: str) -> str:
    _add_exact_column_helper(script)
    name = f"replace_matches_{family}"
    header = [
        f"def {name}(frame, column, pattern, replacement, whole_cell, row=None):",
        f'    """Replace matching display text in a {family} column and parse values back."""',
        "    schema = frame.collect_schema()",
        "    dtype = schema[column]",
        "    value = exact_column(schema, column)",
        "    selected = frame",
        "    if row is not None:",
        "        height = frame.select(pl.len()).collect().item() if isinstance(frame, pl.LazyFrame) else frame.height",
        "        if not 0 <= row < height:",
        "            raise ValueError(f'Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.')",
        "        selected = frame.slice(row, 1)",
        "    distinct = selected.select(value.unique().alias('value'))",
        "    distinct = distinct.collect(engine='streaming') if isinstance(distinct, pl.LazyFrame) else distinct",
        "    original = pl.col('value')",
    ]
    if family == "float":
        label_lines = [
            "    zeros = pl.DataFrame({'value': [0.0, -0.0]}, schema={'value': dtype})",
            "    distinct = pl.concat([distinct.filter(pl.col('value') != 0), zeros])",
            "    label = original.cast(pl.String).str.replace(r'e([+-])(\\d)$', 'e${1}0${2}')",
            "    for z in (4, 5):",
            "        exp = f'e-0{z + 1}'",
            (
                "        label = label.str.replace(rf'^(-?)0\\.0{{{z}}}([1-9])$', '${1}${2}' + "
                "exp).str.replace(rf'^(-?)0\\.0{{{z}}}([1-9])(\\d+)$', '${1}${2}.${3}' + exp)"
            ),
            "    parts = label.str.extract_groups(r'^(-?)(\\d)(?:\\.(\\d+))?e\\+(1[3-5])$')",
            "    digits = parts.struct[1] + parts.struct[2].fill_null('')",
            "    for exp in (13, 14, 15):",
            (
                "        label = pl.when(parts.struct[3] == str(exp)).then(parts.struct[0] + "
                "digits.str.pad_end(exp + 1, '0') + pl.lit('.0')).otherwise(label)"
            ),
            (
                "    label = pl.when(original.is_nan()).then(None).when(original.is_infinite()).then(pl.when("
                "original > 0).then(pl.lit('Infinity')).otherwise(pl.lit('-Infinity'))).otherwise(label)"
            ),
        ]
    elif family == "boolean":
        label_lines = ["    label = pl.when(original).then(pl.lit('True')).when(~original).then(pl.lit('False'))"]
    elif family == "datetime":
        label_lines = [
            "    digits = {'ms': 3, 'us': 6, 'ns': 9}[dtype.time_unit]",
            "    fmt = f'%Y-%m-%dT%H:%M:%S%.{digits}f' + ('%::z' if dtype.time_zone else '')",
            "    label = original.dt.to_string(fmt)",
            "    if dtype.time_zone:",
            "        label = label.str.replace(r'([+-]\\d{2}:\\d{2}):00$', '${1}')",
            "    label = label.str.replace(r'\\.' + '0' * digits, '')",
            "    if digits == 3:",
            "        label = label.str.replace(r'\\.(\\d{3})', '.${1}000')",
            "    elif digits == 9:",
            "        label = label.str.replace(r'\\.(\\d{6})000', '.${1}')",
        ]
    else:
        label_lines = ["    label = original.cast(pl.String)"]

    match_lines = [
        "    text = pl.col('label')",
        "    if whole_cell:",
        "        new_text = pl.when(text.str.contains(f'^(?:{pattern})$')).then(pl.lit(replacement))",
        "    else:",
        "        grouped = f'(?:{pattern})'",
        (
            "        new_text = pl.when(text.str.contains(grouped)).then(text.str.replace_all(grouped, "
            "replacement.replace('$', '$$')))"
        ),
        (
            "    changes = distinct.with_columns(label.alias('label')).with_columns(new_text.alias('text')).filter("
            "pl.col('text').is_not_null() & (pl.col('text') != pl.col('label')))"
        ),
        "    if not changes.height:",
        "        return frame",
        "    text = pl.col('text')",
        "    problems = []",
    ]
    if family == "boolean":
        parse_lines = [
            "    folded = text.str.to_lowercase()",
            "    problems.append((~folded.is_in(['true', 'false']), 'True or False'))",
            "    typed = folded == 'true'",
        ]
    elif family == "integer":
        parse_lines = [
            "    signed = str(dtype).startswith('Int')",
            "    bits = int(str(dtype).lstrip('UInt'))",
            "    low, high = (-(2 ** (bits - 1)), 2 ** (bits - 1) - 1) if signed else (0, 2**bits - 1)",
            "    typed = text.cast(dtype, strict=False)",
            "    problems.append((~text.str.contains(r'^[+-]?[0-9]+$'), 'a whole number'))",
            "    problems.append((typed.is_null(), f'a whole number from {low} to {high}'))",
        ]
    elif family == "float":
        parse_lines = [
            "    typed = text.cast(dtype, strict=False)",
            (
                "    number = r'^(?:[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf("
                "?:inity)?|nan))$'"
            ),
            "    problems.append((~text.str.contains(number), 'a number'))",
            (
                "    problems.append((typed.is_infinite() & ~text.str.to_lowercase().str.contains('inf', "
                "literal=True), 'a number this column can store'))"
            ),
        ]
    elif family == "decimal":
        parse_lines = [
            "    typed = text.cast(dtype, strict=False)",
            (
                "    problems.append((~text.str.contains(r'^[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)$'), 'a decimal "
                "number'))"
            ),
            "    fraction = text.str.extract(r'\\.([0-9]*)$', 1).fill_null('')",
            (
                "    problems.append((fraction.str.slice(dtype.scale).str.contains('[1-9]'), f'a decimal number "
                "with at most {dtype.scale} decimal places'))"
            ),
            "    problems.append((typed.is_null(), f'a decimal number with at most {dtype.precision} digits'))",
        ]
    elif family == "date":
        parse_lines = [
            "    typed = text.str.strptime(pl.Date, '%Y-%m-%d', strict=False)",
            (
                "    problems.append((~text.str.contains(r'^[0-9]{4}-[0-9]{2}-[0-9]{2}$') | typed.is_null(), 'a "
                "date like 2024-01-31'))"
            ),
        ]
    else:  # datetime
        parse_lines = [
            (
                "    parts = text.str.extract_groups(r'^(?P<date>[0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T "
                "](?P<hour>[0-9]{2}):(?P<minute>[0-9]{2})(?::(?P<second>[0-9]{2})(?:\\.(?P<fraction>[0-9]{1,"
                "9}))?)?)?(?P<offset>Z|[+-][0-9]{2}:[0-9]{2})?$')"
            ),
            "    fraction = parts.struct.field('fraction').fill_null('').str.pad_end(9, '0')",
            "    offset = parts.struct.field('offset')",
            (
                "    canonical = pl.concat_str(parts.struct.field('date'), pl.lit('T'), "
                "parts.struct.field('hour').fill_null('00'), pl.lit(':'), "
                "parts.struct.field('minute').fill_null('00'), pl.lit(':'), "
                "parts.struct.field('second').fill_null('00'), pl.lit('.'), fraction)"
            ),
            "    problems.append((parts.struct.field('date').is_null(), 'a date and time like 2024-01-31T09:30:00'))",
            (
                "    problems.append((fraction.str.slice(digits).str.contains('[1-9]'), f'a time with at most "
                "{digits} decimal places'))"
            ),
            "    if dtype.time_zone is None:",
            "        problems.append((offset.is_not_null(), 'a date and time without a UTC offset'))",
            (
                "        typed = canonical.str.strptime(pl.Datetime(dtype.time_unit), '%Y-%m-%dT%H:%M:%S%.9f', "
                "strict=False)"
            ),
            "    else:",
            "        problems.append((offset.is_null(), 'a date and time with a UTC offset such as +00:00'))",
            "        offset = pl.when(offset == 'Z').then(pl.lit('+00:00')).otherwise(offset)",
            (
                "        typed = pl.concat_str(canonical, offset).str.strptime(pl.Datetime(dtype.time_unit, "
                "'UTC'), '%Y-%m-%dT%H:%M:%S%.9f%:z', strict=False).dt.convert_time_zone(dtype.time_zone)"
            ),
            "    problems.append((typed.is_null(), 'a valid date and time'))",
        ]

    apply_lines = [
        "    for problem, expected in problems:",
        "        refused = changes.filter(problem)",
        "        if refused.height:",
        (
            "            raise ValueError(f\"Replacing in {column!r} gives {refused.item(0, 'text')!r}, which isn't "
            '{expected}.")'
        ),
        "    changes = changes.select('value', typed.alias('new'))",
        "    expression = value",
        *(
            [
                "    negative = (pl.lit(1.0, dtype=dtype) / value) < 0",
                "    for zero in changes.filter(pl.col('value') == 0).iter_rows():",
                "        sign = negative if str(zero[0]).startswith('-') else ~negative",
                (
                    "        expression = pl.when((value == 0) & sign).then(pl.lit(zero[1], "
                    "dtype=dtype)).otherwise(expression)"
                ),
                "    changes = changes.filter(pl.col('value') != 0)",
            ]
            if family == "float"
            else []
        ),
        "    if changes.height:",
        "        replaced = value.replace(changes.get_column('value'), changes.get_column('new'))",
        (
            "        expression = replaced if expression is value else pl.when(value == "
            "0).then(expression).otherwise(replaced)"
        ),
        "    if row is not None:",
        "        expression = pl.when(pl.int_range(pl.len()) == row).then(expression).otherwise(value)",
        "    return frame.with_columns(expression.alias(column))",
    ]
    script.add_helper(name, [*header, *label_lines, *match_lines, *parse_lines, *apply_lines])
    return name


def _add_replace_any_helper(script: GeneratedScript) -> None:
    _add_replace_text_helper(script)
    _add_replace_family_helper(script, "integer")
    _add_replace_family_helper(script, "float")
    _add_replace_family_helper(script, "decimal")
    _add_replace_family_helper(script, "boolean")
    _add_replace_family_helper(script, "date")
    _add_replace_family_helper(script, "datetime")
    script.add_helper(
        "replace_matches",
        [
            "def replace_matches(frame, column, pattern, replacement, whole_cell, row=None):",
            '    """Dispatch replace matches to the handler for the column dtype."""',
            "    dtype = frame.collect_schema()[column]",
            "    base = dtype.base_type()",
            "    if base in {pl.String, pl.Categorical, pl.Enum}:",
            "        return replace_text_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if dtype.is_integer():",
            "        return replace_integer_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if dtype.is_float():",
            "        return replace_float_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Decimal:",
            "        return replace_decimal_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Boolean:",
            "        return replace_boolean_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Date:",
            "        return replace_date_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Datetime:",
            "        return replace_datetime_matches(frame, column, pattern, replacement, whole_cell, row)",
            '    raise ValueError(f"Replace can\'t write text back into {dtype} column {column!r}.")',
        ],
    )


# ---------------------------------------------------------------------------
# Structural & Encoding Steps
# ---------------------------------------------------------------------------


def _compile_extract_struct_fields(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    column = bound_column_name(params["column"], "extractStructFields")
    _add_extract_struct_helper(script)
    return [f"df = extract_struct_fields(df, {column!r}, {params['fields']!r})"]


def _add_extract_struct_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "extract_struct_fields",
        [
            "def extract_struct_fields(frame, column, fields):",
            '    """Extract scalar fields from a Polars Struct column into new top-level columns."""',
            "    schema = frame.collect_schema()",
            "    parent = schema.get(column)",
            "    if not isinstance(parent, pl.Struct):",
            "        raise ValueError('Extract Struct Fields requires a current native Struct column.')",
            "    outputs = [field['newColumn'] for field in fields]",
            "    selected = [field['field'] for field in fields]",
            "    if not 1 <= len(fields) <= 64 or len(set(selected)) != len(selected):",
            "        raise ValueError('Extract Struct Fields requires 1 to 64 distinct direct fields.')",
            "    if len(set(outputs)) != len(outputs) or any(name in schema for name in outputs):",
            "        raise ValueError('Extract Struct Fields would create duplicate column names.')",
            (
                f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) "
                "for name in [column, *outputs]):"
            ),
            "        raise ValueError('Extract Struct Fields cannot address private row-identity columns.')",
            "    children = {field.name: field.dtype for field in parent.fields}",
            (
                "    allowed = {pl.String, pl.Categorical, pl.Enum, pl.Decimal, pl.Boolean, pl.Date, pl.Datetime, "
                "pl.Duration, pl.Binary}"
            ),
            "    for name in selected:",
            "        if name not in children:",
            "            raise ValueError('Extract Struct Fields requires exact current direct field names.')",
            "        dtype = children[name]",
            "        if not (dtype.is_integer() or dtype.is_float() or dtype.base_type() in allowed):",
            "            raise ValueError('Extract Struct Fields supports only native scalar fields.')",
            "    expression = exact_column(schema, column)",
            "    names = selected",
            "    if any(name == '*' or (name.startswith('^') and name.endswith('$')) for name in selected):",
            "        safe_names = {name: f'field_{i}' for i, name in enumerate(children)}",
            "        expression = expression.struct.rename_fields(list(safe_names.values()))",
            "        names = [safe_names[name] for name in selected]",
            (
                "    return frame.with_columns([expression.struct.field(name).alias(out) for name, out in "
                "zip(names, outputs, strict=True)])"
            ),
        ],
    )


def _compile_explode_list(
    script: GeneratedScript, params: Mapping[str, Any], *, explode_max_rows: int = _POLARS_EXPLODE_MAX_ROWS
) -> list[str]:
    script.add_import("import polars as pl")
    column = bound_column_name(params["column"], "explodeList")
    _add_explode_list_helper(script, explode_max_rows=explode_max_rows)
    return [f"df = explode_list(df, {column!r})"]


def _add_explode_list_helper(script: GeneratedScript, *, explode_max_rows: int = _POLARS_EXPLODE_MAX_ROWS) -> None:
    script.add_import("from inspect import signature")
    _add_exact_columns_helper(script)
    script.add_helper(
        "explode_list",
        [
            "def explode_list(frame, column):",
            '    """Expand each list entry into its own row within the output row limit."""',
            "    def contains_object(dtype):",
            '        """Return whether dtype contains a Polars Object type."""',
            "        if dtype == pl.Object:",
            "            return True",
            "        if isinstance(dtype, (pl.List, pl.Array)):",
            "            return contains_object(dtype.inner)",
            "        return isinstance(dtype, pl.Struct) and any(contains_object(f.dtype) for f in dtype.fields)",
            "    lazy = isinstance(frame, pl.LazyFrame)",
            "    dtype = frame.collect_schema().get(column)",
            "    if not isinstance(dtype, pl.List):",
            (
                "        raise ValueError('Explode List requires a current native List column; fixed Arrays are "
                "unsupported.')"
            ),
            "    if contains_object(dtype):",
            "        raise ValueError('Explode List does not support Object values inside the selected List.')",
            "    retained = frame.collect(engine='streaming') if lazy else frame",
            "    lengths = exact_column(retained, column).list.len().cast(pl.UInt64).fill_null(0)",
            "    rows = retained.select(lengths.clip(lower_bound=1).sum()).item()",
            f"    if rows > {explode_max_rows}:",
            f"        raise ValueError('Explode List would exceed the {explode_max_rows:,}-row output capacity.')",
            "    result = retained.lazy() if lazy else retained",
            "    parameters = signature(type(result).explode).parameters",
            "    options = {key: True for key in ('empty_as_null', 'keep_nulls') if key in parameters}",
            "    return result.explode(exact_columns(result, [column]), **options)",
        ],
    )


def _compile_pivot_longer(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    selected = [bound_column_name(column, "pivotLonger") for column in params["columns"]]
    _add_pivot_longer_helper(script)
    return [f"df = pivot_longer(df, {selected!r}, {params['labelColumn']!r}, {params['valueColumn']!r})"]


def _add_pivot_longer_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "pivot_longer",
        [
            "def pivot_longer(frame, selected, label_column, value_column):",
            '    """Unpivot selected same-typed columns into label and value columns."""',
            "    schema = frame.collect_schema()",
            "    def output_key(value):",
            '        """Fold a column name for case-insensitive pivot collision checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c "
                "for c in value)"
            ),
            "    outputs = [label_column, value_column]",
            "    output_keys = [output_key(name) for name in outputs]",
            "    existing = {output_key(name): name for name in schema.names()}",
            "    if len(set(output_keys)) != len(output_keys):",
            "        raise ValueError('Pivot-longer output names must differ case-insensitively.')",
            f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in outputs):",
            ('        raise ValueError("Pivot longer would create the reserved private row-identity column.")'),
            "    if any(key in existing for key in output_keys):",
            "        raise ValueError('Pivot longer would create a duplicate column name.')",
            "    if any(not schema[name].is_(schema[selected[0]]) for name in selected[1:]):",
            "        raise ValueError('Pivot-longer columns must have one exactly compatible Polars dtype.')",
            (
                "    row_count = frame.select(pl.len()).collect(engine='streaming').item() if isinstance(frame, "
                "pl.LazyFrame) else frame.height"
            ),
            f"    if row_count and row_count > {2_147_483_647} // len(selected):",
            f"        raise ValueError('Pivot longer would exceed the portable {2_147_483_647:,}-row limit.')",
            "    unselected = [name for name in schema.names() if name not in set(selected)]",
            "    fragments = [",
            "        frame.select([",
            "            *[exact_column(schema, name) for name in unselected],",
            "            pl.lit(name, dtype=pl.String).alias(label_column),",
            "            exact_column(schema, name).alias(value_column),",
            "        ])",
            "        for name in selected",
            "    ]",
            "    return pl.concat(fragments, how='vertical')",
        ],
    )


def _compile_pivot_wider(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    names_from = bound_column_name(params["namesFrom"], "pivotWider")
    values_from = bound_column_name(params["valuesFrom"], "pivotWider")
    output_values = [pivot_wider_key_value(output["key"], "pivotWider.outputs.key") for output in params["outputs"]]
    output_names = [output["name"] for output in params["outputs"]]
    _add_pivot_wider_helper(script)
    return [f"df = pivot_wider(df, {names_from!r}, {values_from!r}, {output_values!r}, {output_names!r})"]


def _add_pivot_wider_helper(script: GeneratedScript) -> None:
    _add_exact_columns_helper(script)
    script.add_helper(
        "pivot_wider",
        [
            "def pivot_wider(frame, names_from, values_from, output_values, output_names):",
            '    """Spread values from one column across explicit output columns by key."""',
            "    schema = frame.collect_schema()",
            "    def output_key(value):",
            '        """Fold a column name for case-insensitive pivot collision checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c "
                "for c in value)"
            ),
            (
                "    identifiers = [name for name in schema.names() "
                f"if name not in {{names_from, values_from}} and not name.startswith({INTERNAL_ROW_ID_PREFIX!r})]"
            ),
            "    keys = [output_key(name) for name in output_names]",
            "    existing = {output_key(name): name for name in identifiers}",
            "    if len(set(keys)) != len(keys) or any(key in existing for key in keys):",
            "        raise ValueError('Pivot wider would create duplicate column names.')",
            f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in output_names):",
            ('        raise ValueError("Pivot wider would create the reserved private row-identity column.")'),
            "    if schema[names_from].base_type() not in {pl.String, pl.Categorical, pl.Enum}:",
            "        raise ValueError('Pivot-wider namesFrom must be a text, categorical, or enum column.')",
            (
                "    allowed = {pl.String, pl.Categorical, pl.Enum, pl.Boolean, pl.Date, pl.Datetime, pl.Duration, "
                "pl.Binary, pl.Decimal}"
            ),
            "    for identifier in identifiers:",
            "        dtype = schema[identifier]",
            "        if not (dtype.is_integer() or dtype.is_float() or dtype.base_type() in allowed):",
            (
                "            raise ValueError('Pivot wider identifier columns must use the portable group-key "
                "scalar family.')"
            ),
            (
                "    normalized = frame.with_columns([exact_column(schema, name).fill_nan(None).alias(name) for "
                "name in identifiers if schema[name].is_float()])"
            ),
            "    key_expr = exact_column(schema, names_from).cast(pl.String)",
            "    invalid = normalized.filter(key_expr.is_null() | ~key_expr.is_in(output_values)).limit(1)",
            "    invalid = invalid.collect(engine='streaming') if isinstance(invalid, pl.LazyFrame) else invalid",
            "    if invalid.height:",
            (
                "        raise ValueError('Pivot wider namesFrom values must be present and match one declared "
                "typed key.')"
            ),
            (
                "    duplicates = normalized.select(pl.struct(exact_columns(normalized, [*identifiers, "
                "names_from])).is_duplicated().any())"
            ),
            (
                "    duplicates = duplicates.collect(engine='streaming') if isinstance(duplicates, pl.LazyFrame) "
                "else duplicates"
            ),
            "    if duplicates.item():",
            (
                "        raise ValueError('Pivot wider found duplicate identifier-and-key rows; aggregation is not "
                "supported.')"
            ),
            "    expressions = [",
            (
                "        exact_column(schema, values_from).filter(exact_column(schema, names_from).cast(pl.String) "
                "== key_value).first().alias(output_name)"
            ),
            "        for key_value, output_name in zip(output_values, output_names, strict=True)",
            "    ]",
            "    if identifiers:",
            (
                "        return normalized.group_by(exact_columns(normalized, identifiers), "
                "maintain_order=True).agg(expressions)"
            ),
            f"    group_name = {f'{INTERNAL_ROW_ID_PREFIX}pivot_wider_group'!r}",
            (
                "    return normalized.group_by(exact_column(schema, names_from).is_not_null().alias(group_name), "
                "maintain_order=True).agg(expressions).drop(group_name)"
            ),
        ],
    )


def _compile_lookup_columns(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    keys = [(bound_column_name(key["column"], "lookupColumns"), key["lookupColumn"]) for key in params["keys"]]
    outputs = [(column["lookupColumn"], column["newColumn"]) for column in params["columns"]]
    file_info = params["file"]
    _add_lookup_helpers(script, file_info["format"])
    return [f"df = lookup_columns(df, read_lookup({file_info['path']!r}), {keys!r}, {outputs!r})"]


def _add_polars_join_helper(script: GeneratedScript, join_type: str) -> None:
    used_types: set[str] = getattr(script, "_join_types", set())
    used_types = used_types | {join_type}
    script._join_types = used_types  # type: ignore[attr-defined]
    script.add_import("import polars as pl")
    has_semi = bool(used_types & {"semi", "anti"})
    has_match = bool(used_types - {"semi", "anti"})
    has_coalesce = bool(used_types & {"right", "full"})
    lines = [
        "def join_rows(frame, right, join_type, keys, outputs):",
        '    """Join right onto frame by typed keys with deterministic order and a row-explosion guard."""',
        "    def family(dt):",
        '        """Map a Polars dtype to its join semantic family."""',
        "        if dt.is_integer(): return 'integer'",
        "        if dt.is_float(): return 'float'",
        "        b = dt.base_type()",
        "        if b in (pl.String, pl.Categorical, pl.Enum): return 'string'",
        (
            "        return {pl.Boolean: 'boolean', pl.Date: 'date', pl.Datetime: 'datetime', pl.Decimal: "
            "'decimal', pl.Duration: 'duration', pl.Binary: 'binary', pl.Struct: 'struct', pl.List: 'list', "
            "pl.Array: 'list'}.get(b, 'unknown')"
        ),
        "    def int_type(a, b):",
        '        """Choose one integer dtype that holds both ranges."""',
        "        if a == b: return a",
        (
            "        w = {'Int8': 8, 'Int16': 16, 'Int32': 32, 'Int64': 64, 'Int128': 128, 'UInt8': 8, 'UInt16': "
            "16, 'UInt32': 32, 'UInt64': 64, 'UInt128': 128}"
        ),
        "        ns = (str(a), str(b))",
        "        signed = any(n.startswith('Int') for n in ns)",
        "        bits = max(w.get(n, 64) for n in ns)",
        "        if signed:",
        "            ub = max((w.get(n, 0) for n in ns if n.startswith('UInt')), default=0)",
        "            bits = max(bits, ub + 1 if ub else 0)",
        "            return getattr(pl, 'Int128' if bits > 64 else f'Int{bits}', pl.Int64)",
        "        return getattr(pl, 'UInt128' if bits > 64 else f'UInt{bits}', pl.UInt64)",
        "    left_lazy = isinstance(frame, pl.LazyFrame)",
        "    lf = frame if left_lazy else frame.lazy()",
        "    rf = right if isinstance(right, pl.LazyFrame) else right.lazy()",
        "    ls, rs = lf.collect_schema(), rf.collect_schema()",
        "    pfx = '__open_wrangler_internal_row_id_'",
        "    lnames = [n for n in ls.names() if not n.casefold().startswith(pfx)]",
        "    rnames = list(rs.names())",
        "    if any(n.casefold().startswith(pfx) for n in rnames):",
        "        raise ValueError('Column names beginning with the private row-identity prefix are reserved.')",
        "    ltypes, rtypes = {n: family(ls[n]) for n in lnames}, {n: family(rs[n]) for n in rnames}",
        "    kdtypes = []",
        "    for ln, rn in keys:",
        "        if ln not in ltypes or rn not in rtypes or ltypes[ln] != rtypes[rn]:",
        "            raise ValueError(f'Key columns {ln!r} and {rn!r} must exist and have the same type.')",
        "        k = ltypes[ln]",
        (
            "        kdtypes.append(pl.String if k == 'string' else int_type(ls[ln], rs[rn]) if k == 'integer' "
            "else pl.Boolean if k == 'boolean' else pl.Date)"
        ),
        "    rneed = list(dict.fromkeys([rn for _, rn in keys] + [rn for rn, _ in outputs]))",
        "    lpos, rpos = '__ow_jlpos', '__ow_jrpos'",
        "    while lpos in ls.names() or lpos in rnames: lpos += '_'",
        "    while rpos in ls.names() or rpos in rnames or rpos == lpos: rpos += '_'",
        "    ltmp = {n: f'__ow_jl_{i}' for i, n in enumerate(lnames)}",
        "    rtmp = {n: f'__ow_jr_{i}' for i, n in enumerate(rneed)}",
        "    lks = [f'__ow_jlk_{i}' for i in range(len(keys))]",
        "    rks = [f'__ow_jrk_{i}' for i in range(len(keys))]",
        (
            "    lp = lf.with_row_index(lpos).select([pl.col(lpos).cast(pl.Int64), *[pl.col(n).alias(ltmp[n]) "
            "for n in lnames]]).with_columns([pl.col(ltmp[ln]).cast(dt).alias(lk) for (ln, _), dt, lk in "
            "zip(keys, kdtypes, lks)])"
        ),
        (
            "    rp = rf.with_row_index(rpos).select([pl.col(rpos).cast(pl.Int64), *[pl.col(n).alias(rtmp[n]) "
            "for n in rneed]]).with_columns([pl.col(rtmp[rn]).cast(dt).alias(rk) for (_, rn), dt, rk in zip(keys,"
            " kdtypes, rks)])"
        ),
    ]
    if has_semi:
        cond = "if join_type in ('semi', 'anti'):" if has_match else None
        ind = "        " if cond else "    "
        if cond:
            lines.append(f"    {cond}")
        lines.extend(
            [
                (
                    f"{ind}rdist = rp.select([pl.col(rk).alias(lk) for rk, lk in zip(rks, lks)]).unique()"
                    ".filter(pl.all_horizontal([pl.col(lk).is_not_null() for lk in lks]))"
                ),
                *(
                    [f"{ind}res = lp.join(rdist, on=lks, how='semi').sort(lpos)"]
                    if used_types & {"semi", "anti"} == {"semi"}
                    else [
                        f"{ind}present = pl.all_horizontal([pl.col(lk).is_not_null() for lk in lks])",
                        (
                            f"{ind}res = pl.concat([lp.filter(present).join(rdist, on=lks, how='anti'), "
                            "lp.filter(~present)], how='diagonal_relaxed').sort(lpos)"
                        ),
                    ]
                    if used_types & {"semi", "anti"} == {"anti"}
                    else [
                        f"{ind}if join_type == 'semi':",
                        f"{ind}    res = lp.join(rdist, on=lks, how='semi').sort(lpos)",
                        f"{ind}else:",
                        f"{ind}    present = pl.all_horizontal([pl.col(lk).is_not_null() for lk in lks])",
                        (
                            f"{ind}    res = pl.concat([lp.filter(present).join(rdist, on=lks, how='anti'), "
                            "lp.filter(~present)], how='diagonal_relaxed').sort(lpos)"
                        ),
                    ]
                ),
                f"{ind}res = res.select([pl.col(ltmp[n]).alias(n) for n in lnames])",
                f"{ind}return res if left_lazy else res.collect()",
            ]
        )
    if has_match:
        lines.extend(
            [
                "    lrows = int(lf.select(pl.len()).collect().item())",
                "    rrows = int(rf.select(pl.len()).collect().item())",
                (
                    "    lfreq = lp.select(lks).filter(pl.all_horizontal([pl.col(k).is_not_null() for k in lks]))"
                    ".group_by(lks).len().rename({'len': '__lc'})"
                ),
                (
                    "    rfreq = rp.select([pl.col(rk).alias(lk) for rk, lk in zip(rks, lks)])"
                    ".filter(pl.all_horizontal([pl.col(k).is_not_null() for k in lks])).group_by(lks).len()"
                    ".rename({'len': '__rc'})"
                ),
                (
                    "    cm = lfreq.join(rfreq, on=lks, how='inner', nulls_equal=False).select([(pl.col('__lc') "
                    "* pl.col('__rc')).sum().alias('p'), pl.col('__lc').sum().alias('l'), pl.col('__rc').sum()"
                    ".alias('r')]).collect().row(0)"
                ),
                "    pairs, mleft, mright = int(cm[0] or 0), int(cm[1] or 0), int(cm[2] or 0)",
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
                    "    joined = lp.join(rp, left_on=lks, right_on=rks, how=join_type, nulls_equal=False, "
                    "suffix='__ow_jsuf')"
                ),
                (
                    "    ordered = joined.with_columns(pl.when(pl.col(lpos).is_not_null()).then(pl.col(lpos))"
                    ".otherwise(lrows + pl.col(rpos)).alias('__ow_jsl'), pl.col(rpos).fill_null(-1)"
                    ".alias('__ow_jsr')).sort(['__ow_jsl', '__ow_jsr'])"
                ),
            ]
        )
        if has_coalesce:
            lines.extend(
                [
                    "    kmap = {ln: (rn, dt) for (ln, rn), dt in zip(keys, kdtypes)}",
                    (
                        "    exprs = [pl.coalesce([pl.col(ltmp[n]).cast(kmap[n][1]), pl.col(rtmp[kmap[n][0]])"
                        ".cast(kmap[n][1])]).alias(n) if join_type in ('right', 'full') and n in kmap else "
                        "pl.col(ltmp[n]).alias(n) for n in lnames]"
                    ),
                ]
            )
        else:
            lines.append("    exprs = [pl.col(ltmp[n]).alias(n) for n in lnames]")
        lines.extend(
            [
                "    exprs += [pl.col(rtmp[rn]).alias(out) for rn, out in outputs]",
                "    res = ordered.select(exprs)",
                "    return res if left_lazy else res.collect()",
            ]
        )
    script.helpers["join_rows"] = lines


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


def _add_polars_append_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "append_rows",
        [
            "def append_rows(left, right):",
            '    """Append rows from right after left with exact names and strict type widening."""',
            "    def family(dt):",
            '        """Map a Polars dtype to its append semantic family."""',
            "        if dt.is_integer(): return 'integer'",
            "        if dt.is_float(): return 'float'",
            "        b = dt.base_type()",
            "        if b in (pl.String, pl.Categorical, pl.Enum): return 'string'",
            (
                "        return {pl.Boolean: 'boolean', pl.Date: 'date', pl.Datetime: 'datetime', pl.Decimal: "
                "'decimal', pl.Duration: 'duration', pl.Binary: 'binary', pl.Struct: 'struct', pl.List: 'list', "
                "pl.Array: 'list'}.get(b, 'unknown')"
            ),
            "    def target_dtype(k, a, b):",
            '        """Choose a common Polars dtype for two compatible columns."""',
            "        if a == b: return a",
            "        if k == 'string': return pl.String",
            "        if k == 'float': return pl.Float64",
            "        if k == 'boolean': return pl.Boolean",
            "        if k == 'date': return pl.Date",
            "        if k != 'integer': return a",
            (
                "        w = {'Int8': 8, 'Int16': 16, 'Int32': 32, 'Int64': 64, 'Int128': 128, 'UInt8': 8, "
                "'UInt16': 16, 'UInt32': 32, 'UInt64': 64, 'UInt128': 128}"
            ),
            "        ns = (str(a), str(b))",
            "        signed = any(n.startswith('Int') for n in ns)",
            "        bits = max(w.get(n, 64) for n in ns)",
            "        if signed:",
            "            ub = max((w.get(n, 0) for n in ns if n.startswith('UInt')), default=0)",
            "            bits = max(bits, ub + 1 if ub else 0)",
            "            return getattr(pl, 'Int128' if bits > 64 else f'Int{bits}', pl.Int64)",
            "        return getattr(pl, 'UInt128' if bits > 64 else f'UInt{bits}', pl.UInt64)",
            "    pfx = '__open_wrangler_internal_row_id_'",
            "    ls = left.collect_schema() if isinstance(left, pl.LazyFrame) else left.schema",
            "    rs = right.collect_schema() if isinstance(right, pl.LazyFrame) else right.schema",
            "    litems = [(n, dt) for n, dt in ls.items() if not n.casefold().startswith(pfx)]",
            "    ritems = list(rs.items())",
            "    if any(n.casefold().startswith(pfx) for n, _ in ritems):",
            "        raise ValueError('Column names beginning with the private row-identity prefix are reserved.')",
            "    lmap = {n: (dt, family(dt)) for n, dt in litems}",
            "    rmap = {n: (dt, family(dt)) for n, dt in ritems}",
            "    lnames = [n for n, _ in litems]",
            "    ordered = [*lnames, *(n for n, _ in ritems if n not in lmap)]",
            "    if (right.height == 0 if isinstance(right, pl.DataFrame) else right.limit(1).collect().height == 0):",
            (
                "        return left.select([*[pl.col(n) for n in lnames], *[pl.lit(None, dtype=rmap[n][0])"
                ".alias(n) for n, _ in ritems if n not in lmap]])"
            ),
            "    lexprs, rexprs = [], []",
            "    for n in ordered:",
            "        le, re = lmap.get(n), rmap.get(n)",
            "        if le and re:",
            "            if le[1] == re[1] and le[1] != 'unknown':",
            "                tgt = target_dtype(le[1], le[0], re[0])",
            "            elif {le[1], re[1]} == {'integer', 'float'}:",
            "                tgt = pl.Float64",
            "            else:",
            "                raise ValueError(f'Can\\'t append column {n!r}: incompatible types {le[1]} and {re[1]}.')",
            "        else:",
            "            tgt = (le or re)[0]",
            (
                "        lexprs.append(pl.lit(None, dtype=tgt).alias(n) if le is None else (pl.col(n) if le[0] "
                "== tgt else pl.col(n).cast(tgt)))"
            ),
            (
                "        rexprs.append(pl.lit(None, dtype=tgt).alias(n) if re is None else (pl.col(n) if re[0] "
                "== tgt else pl.col(n).cast(tgt)))"
            ),
            "    if isinstance(left, pl.LazyFrame):",
            (
                "        return pl.concat([left.select(lexprs), (right if isinstance(right, pl.LazyFrame) else "
                "right.lazy()).select(rexprs)], how='vertical')"
            ),
            (
                "    return pl.concat([left.select(lexprs), (right.collect() if isinstance(right, pl.LazyFrame) "
                "else right).select(rexprs)], how='vertical')"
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
            "    raise ValueError(f'Live dataframe {name!r} is not available. "
            "Run the cell that defines it, then try again.')",
        ],
    )


def _add_polars_read_lookup_helper(script: GeneratedScript, file_format: str) -> None:
    if "read_lookup" in script.helpers:
        return
    script.add_import("import polars as pl")
    if file_format in ("csv", "tsv"):
        sep = "\t" if file_format == "tsv" else ","
        read_body = [
            (
                f"        return pl.scan_csv(path, glob=False, raise_if_empty=False, separator={sep!r}, "
                "encoding='utf8', quote_char='\"', has_header=True).collect()"
            ),
        ]
    elif file_format == "parquet":
        read_body = ["        return pl.scan_parquet(path, glob=False).collect()"]
    else:
        read_body = ["        with open(path, 'rb') as source:", "            return pl.read_ndjson(source)"]
    script.add_helper(
        "read_lookup",
        [
            "def read_lookup(path):",
            '    """Read the lookup table with Polars."""',
            "    try:",
            *read_body,
            "    except (OSError, pl.exceptions.PolarsError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
        ],
    )


def _add_lookup_helpers(script: GeneratedScript, file_format: str) -> None:
    _add_polars_read_lookup_helper(script, file_format)
    _add_exact_column_helper(script)
    script.add_helper(
        "lookup_columns",
        [
            "def lookup_columns(frame, lookup, keys, outputs):",
            '    """Append looked-up columns to frame while verifying unique matching keys."""',
            "    schema = frame.collect_schema()",
            "    def family(dtype):",
            '        """Map a Polars dtype to its semantic lookup key family."""',
            "        if dtype.is_integer():",
            "            return 'integer'",
            "        if dtype.is_float():",
            "            return 'float'",
            "        base = dtype.base_type()",
            "        if base in (pl.String, pl.Categorical, pl.Enum):",
            "            return 'string'",
            (
                "        return {pl.Boolean: 'boolean', pl.Date: 'date', pl.Datetime: 'datetime', pl.Decimal: "
                "'decimal', pl.Duration: 'duration', pl.Binary: 'binary', pl.Struct: 'struct', pl.List: 'list', "
                "pl.Array: 'list'}.get(base, 'unknown')"
            ),
            "    def fold(name):",
            '        """Fold ASCII letters and eszett for case-insensitive column collision checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in name)"
            ),
            "    labels = {'string': 'text', 'boolean': 'Boolean'}",
            "    copyable = {'string', 'integer', 'float', 'decimal', 'boolean', 'date', 'datetime', 'duration'}",
            "    for col, _ in keys:",
            "        col_type = family(schema[col])",
            "        if col_type not in ('string', 'integer', 'boolean', 'date'):",
            (
                "            raise ValueError(f'Look up columns can match text, integer, Boolean or date keys, not "
                "{col_type} column {col!r}.')"
            ),
            "    lookup_types = {name: family(dtype) for name, dtype in lookup.schema.items()}",
            "    for name in [k[1] for k in keys] + [o[0] for o in outputs]:",
            "        if name not in lookup_types:",
            "            raise ValueError(f'The lookup file has no column named {name!r}.')",
            "    for col, lookup_col in keys:",
            "        col_type, l_type = family(schema[col]), lookup_types[lookup_col]",
            "        if l_type != col_type:",
            (
                "            raise ValueError(f\"Can't match {col!r} ({labels.get(col_type, col_type)}) with lookup "
                'column {lookup_col!r} ({labels.get(l_type, l_type)}). Key columns must have the same type.")'
            ),
            "    for name, _ in outputs:",
            "        if lookup_types[name] not in copyable:",
            (
                '            raise ValueError(f"Lookup column {name!r} holds {lookup_types[name]} values, which '
                "can't be added.\")"
            ),
            "    folded_existing = {fold(str(n)): str(n) for n in schema.names()}",
            "    for _, new_col in outputs:",
            "        if fold(new_col) in folded_existing:",
            (
                "            raise ValueError(f'Look up columns would add {new_col!r}, but the data already has a "
                "column named {folded_existing[fold(new_col)]!r}.')"
            ),
            "        folded_existing[fold(new_col)] = new_col",
            "    taken = set(schema.names())",
            "    def temp_name(stem):",
            '        """Return a temporary column name that does not collide with schema."""',
            "        name = stem",
            "        while name in taken:",
            "            name += '_'",
            "        taken.add(name)",
            "        return name",
            "    def common_type(left, right):",
            '        """Return the common Polars dtype needed to join two compatible key columns."""',
            "        if family(left) == 'string':",
            "            return pl.String",
            "        if left == right or not (left.is_integer() and right.is_integer()):",
            "            return None",
            "        uint128 = getattr(pl, 'UInt128', None)",
            "        types = {left, right}",
            "        if not (left.is_signed_integer() or right.is_signed_integer()):",
            "            return uint128 if uint128 in types else pl.UInt64",
            "        return pl.Int128 if types & {pl.UInt64, pl.Int128, uint128} else pl.Int64",
            "    left_names, right_names, left_keys, right_keys = [], [], [], []",
            "    for idx, (col, name) in enumerate(keys):",
            "        target = common_type(schema[col], lookup.schema[name])",
            "        lv, rv = exact_column(schema, col), exact_column(lookup.schema, name)",
            "        left_names.append(temp_name(f'lookup_key_{idx}'))",
            "        right_names.append(temp_name(f'lookup_match_{idx}'))",
            "        left_keys.append((lv if target is None else lv.cast(target)).alias(left_names[-1]))",
            "        right_keys.append((rv if target is None else rv.cast(target)).alias(right_names[-1]))",
            "    value_names = [temp_name(f'lookup_value_{idx}') for idx in range(len(outputs))]",
            (
                "    right = lookup.select(right_keys + [exact_column(lookup.schema, name).alias(v) for (name, _), "
                "v in zip(outputs, value_names, strict=True)]).filter(pl.all_horizontal([pl.col(n).is_not_null() "
                "for n in right_names]))"
            ),
            "    repeated = right.select(pl.struct(right_names).is_duplicated()).to_series()",
            "    if repeated.any():",
            "        row = right.row(repeated.arg_true()[0])",
            "        def spell(val):",
            '            """Format one duplicate key value for the lookup error message."""',
            "            if isinstance(val, bool):",
            "                return 'true' if val else 'false'",
            "            if isinstance(val, str):",
            "                return '\"' + val.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"') + '\"'",
            "            return str(val)",
            "        where = ' and '.join(f'{k[1]} = {spell(v)}' for k, v in zip(keys, row[:len(keys)], strict=True))",
            (
                "        raise ValueError(f'The lookup file has more than one row where {where}. Each key must "
                "match at most one row.')"
            ),
            (
                "    joined = frame.with_columns(left_keys).join(right.lazy() if isinstance(frame, pl.LazyFrame) "
                "else right, left_on=left_names, right_on=right_names, how='left', maintain_order='left', "
                "coalesce=True)"
            ),
            (
                "    return joined.drop(left_names).rename({v: new_col for v, (_, new_col) in zip(value_names, "
                "outputs, strict=True)})"
            ),
        ],
    )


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


def _add_format_duration_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "format_duration",
        [
            "def format_duration(ticks, scale):",
            '    """Format duration ticks as Python timedelta text, adding nanoseconds when needed."""',
            "    days, rem = divmod(ticks, 86_400 * scale)",
            "    secs, frac = divmod(rem, scale)",
            "    mins, sec = divmod(secs, 60)",
            "    hr, mn = divmod(mins, 60)",
            "    text = f'{hr}:{mn:02d}:{sec:02d}'",
            "    if frac:",
            "        digits = 6",
            "        while frac * 10**digits % scale:",
            "            digits += 3",
            "        text += '.' + str(frac * 10**digits // scale).rjust(digits, '0')",
            "    return f\"{days} day{'' if abs(days) == 1 else 's'}, {text}\" if days else text",
        ],
    )


def _add_duration_to_text_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "duration_to_text",
        [
            "def duration_to_text(expr, time_unit):",
            '    """Format a Polars Duration expression as Python timedelta text."""',
            "    scale = {'ms': 1_000, 'us': 1_000_000, 'ns': 1_000_000_000}[time_unit]",
            "    ticks = expr.cast(pl.Int64)",
            "    days = ticks // (86_400 * scale)",
            "    rem = ticks % (86_400 * scale)",
            "    secs = rem // scale",
            "    frac = rem % scale",
            "    pad = lambda value, width: value.cast(pl.String).str.zfill(width)",
            "    if scale == 1_000:",
            "        frac_text = pad(frac * 1_000, 6)",
            "    elif scale == 1_000_000:",
            "        frac_text = pad(frac, 6)",
            "    else:",
            "        frac_text = pl.when(frac % 1_000 == 0).then(pad(frac // 1_000, 6)).otherwise(pad(frac, 9))",
            "    day_text = (",
            "        pl.when(days == 0)",
            "        .then(pl.lit(''))",
            (
                "        .otherwise(pl.format('{} {}, ', days, "
                "pl.when(days.abs() == 1).then(pl.lit('day')).otherwise(pl.lit('days'))))"
            ),
            "    )",
            "    return pl.concat_str(",
            "        day_text,",
            "        (secs // 3_600).cast(pl.String),",
            "        pl.lit(':'),",
            "        pad(secs // 60 % 60, 2),",
            "        pl.lit(':'),",
            "        pad(secs % 60, 2),",
            "        pl.when(frac == 0).then(pl.lit('')).otherwise(pl.lit('.') + frac_text),",
            "    )",
        ],
    )


def _add_one_hot_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    _add_exact_columns_helper(script)
    script.add_helper(
        "one_hot_encode",
        [
            "def one_hot_encode(frame, columns, separator, drop_original, duration_format=None):",
            '    """Create 0/1 indicator columns for each distinct non-null value."""',
            "    eager = frame.collect(engine='streaming') if isinstance(frame, pl.LazyFrame) else frame",
            "    generated = []",
            "    for column in columns:",
            "        series = eager.get_column(column).rename('encoding_value').drop_nulls().unique()",
            "        if duration_format is not None and isinstance(series.dtype, pl.Duration):",
            "            scale = {'ms': 1_000, 'us': 1_000_000, 'ns': 1_000_000_000}[series.dtype.time_unit]",
            "            for ticks in series.cast(pl.Int64).to_list():",
            (
                "                generated.append("
                "(column, int(ticks), f'{column}{separator}{duration_format(int(ticks), scale)}', True))"
            ),
            "        else:",
            "            for value in sorted(series.to_list(), key=str):",
            "                if str(value) and not (isinstance(value, float) and value != value):",
            "                    generated.append((column, value, f'{column}{separator}{value}', False))",
            "    generated.sort(key=lambda item: item[2])",
            "    base = eager.drop(exact_columns(eager, columns)) if drop_original else eager",
            "    names = [name for _, _, name, _ in generated]",
            f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in names):",
            ('        raise ValueError("One-hot encoding would create the reserved private row-identity column.")'),
            (
                "    collisions = sorted((set(base.columns) & set(names)) | {name for name, count in "
                "Counter(names).items() if count > 1})"
            ),
            "    if collisions:",
            (
                "        raise ValueError('One-hot encoding would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if not generated:",
            (
                f"        if not any(not c.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) "
                "for c in base.columns):"
            ),
            "            raise ValueError('A transformation must leave at least one visible column.')",
            "        return base",
            (
                "    encoded = eager.select([((exact_column(eager, column).cast(pl.Int64) == "
                "pl.lit(value, dtype=pl.Int64)) if is_dur else (exact_column(eager, column) == "
                "pl.lit(value))).fill_null(False).cast(pl.Int8).alias(name) "
                "for column, value, name, is_dur in generated])"
            ),
            "    return base.hstack(encoded) if base.width else encoded",
        ],
    )


def _compile_multi_label_binarize(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    column = bound_column_name(params["column"], "multiLabelBinarize")
    _add_multi_label_helper(script)
    return [
        f"df = multi_label_binarize(df, {column!r}, {params['delimiter']!r}, "
        f"{params.get('prefix', f'{column}_')!r}, {params.get('dropOriginal', False)!r})"
    ]


def _add_multi_label_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    script.add_import("from inspect import signature")
    _add_exact_columns_helper(script)
    script.add_helper(
        "multi_label_binarize",
        [
            "def multi_label_binarize(frame, column, delimiter, prefix, drop_original):",
            '    """Split delimited labels and create one 0/1 indicator column per distinct label."""',
            "    eager = frame.collect(engine='streaming') if isinstance(frame, pl.LazyFrame) else frame",
            (
                "    explode_options = {'empty_as_null': True} if 'empty_as_null' in "
                "signature(pl.Expr.explode).parameters else {}"
            ),
            (
                "    labels = eager.select(exact_column(eager, "
                "column).cast(pl.String).str.split(delimiter).explode(**explode_options).drop_nulls().unique("
                ")).get_column(column).to_list()"
            ),
            "    labels = sorted(str(label) for label in labels if str(label))",
            "    base = eager.drop(exact_columns(eager, [column])) if drop_original else eager",
            "    names = [prefix + label for label in labels]",
            f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in names):",
            (
                '        raise ValueError("Multi-label binarization would create the reserved private '
                'row-identity column.")'
            ),
            (
                "    collisions = sorted((set(base.columns) & set(names)) | {name for name, count in "
                "Counter(names).items() if count > 1})"
            ),
            "    if collisions:",
            (
                "        raise ValueError('Multi-label binarization would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if not labels:",
            (
                f"        if not any(not c.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) "
                "for c in base.columns):"
            ),
            "            raise ValueError('A transformation must leave at least one visible column.')",
            "        return base",
            (
                "    encoded = eager.select([exact_column(eager, "
                "column).fill_null('').cast(pl.String).str.split(delimiter).list.contains(label).cast("
                "pl.Int8).alias(prefix + label) for label in labels])"
            ),
            "    return base.hstack(encoded) if base.width else encoded",
        ],
    )


def _compile_split_text_columns(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    script.add_import("from collections import Counter")
    column = bound_column_name(params["column"], "splitTextColumns")
    delimiter = params["delimiter"]
    output_names = list(params["newColumns"])
    expr = _col_expr(script, column)
    lines: list[str] = []
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in output_names):
        lines.append(
            'raise ValueError("Splitting text into columns would create the reserved private row-identity column.")'
        )
        return lines
    lines.extend(
        [
            (
                f"collisions = sorted((set(df.collect_schema().names()) & set({output_names!r})) "
                f"| {{name for name, count in Counter({output_names!r}).items() if count > 1}})"
            ),
            "if collisions:",
            (
                "    raise ValueError('Splitting text into columns would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "df = df.with_columns([",
            f"    {expr}.cast(pl.String).str.split({delimiter!r}).list.get(i, null_on_oob=True).alias(name)",
            f"    for i, name in enumerate({output_names!r})",
            "])",
        ]
    )
    return lines


def _compile_extract_regex_group(script: GeneratedScript, params: Mapping[str, Any]) -> list[str]:
    script.add_import("import polars as pl")
    portable_regex_contract(params["pattern"], params["group"])
    column = bound_column_name(params["column"], "extractRegexGroup")
    output = str(params["newColumn"])
    expr = _col_expr(script, column)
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
    return [
        f"if {output!r} in df.collect_schema():",
        f"    raise ValueError({f'Regex extraction would create a duplicate column name: {output}'!r})",
        (
            f"oversized = df.select((({expr}.cast(pl.String).str.len_chars() > "
            f"{MAX_PORTABLE_REGEX_TEXT_CODE_POINTS}) | ({expr}.cast(pl.String).str.len_bytes() > "
            f"{MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES})).fill_null(False).any().alias('oversized'))"
        ),
        "if bool((oversized.collect() if isinstance(oversized, pl.LazyFrame) else oversized).item()):",
        f"    raise ValueError({PORTABLE_REGEX_TEXT_LIMIT_MESSAGE!r})",
        (
            f"df = df.with_columns({expr}.cast(pl.String)"
            f".str.extract({params['pattern']!r}, {params['group']}).alias({output!r}))"
        ),
    ]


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


def _by_example_expr(script: GeneratedScript, program: Mapping[str, Any], *, scalar_checked: bool = False) -> str:
    def child(value: Mapping[str, Any]) -> str:
        return _by_example_expr(script, value, scalar_checked=scalar_checked)

    kind = program["kind"]
    if kind == "column":
        return _col_expr(script, bound_column_name(program["column"], "byExample"))
    if kind == "literal":
        return f"pl.lit({program.get('value')!r})"
    if kind == "slice":
        start = program["start"]
        stop = program.get("stop")
        length = None if stop is None else stop - start
        return f"{child(program['input'])}.cast(pl.String).str.slice({start!r}, {length!r})"
    if kind == "split":
        return (
            f"{child(program['input'])}.cast(pl.String).str.split({program['delimiter']!r})"
            f".list.get({program['index']!r}, null_on_oob=True)"
        )
    if kind == "concat":
        parts = ", ".join(child(part) for part in program["parts"])
        return f"pl.concat_str([{parts}], separator='')"
    if kind == "regexExtract":
        return (
            f"{child(program['input'])}.cast(pl.String)"
            f".str.extract({program['pattern']!r}, group_index={program['group']!r})"
        )
    if kind == "regexReplace":
        replacement = str(program["replacement"]).replace("$", "$$")
        return f"{child(program['input'])}.cast(pl.String).str.replace_all({program['pattern']!r}, {replacement!r})"
    if kind == "case":
        value = f"{child(program['input'])}.cast(pl.String)"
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
            f"{child(program['input'])}.cast(pl.String)"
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
