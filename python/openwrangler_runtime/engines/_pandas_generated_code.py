"""Compile bound Pandas cleaning plans into readable, type-checked Python scripts."""

from __future__ import annotations

import ast
import math
import re
from collections.abc import Iterable, Mapping, Sequence
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

from .._column_binding import step_output_collision_checks
from ..custom_code_scope import (
    custom_code_definition_lines,
    custom_code_prelude_lines,
    custom_code_step_lines,
)
from ..operations import formula_scalar_value
from ..portable_regex import (
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
    portable_regex_contract,
)
from ._generated_checks import CheckedColumn, CheckSegment, NewColumnName, iter_bound_references, plan_check_segments
from ._generated_script import TYPE_ERROR_HELPER, GeneratedScript, expected_columns
from .base import (
    DEFAULT_STRIP_CHARACTERS,
    INTERNAL_ROW_ID_PREFIX,
    NUMPY_FLOAT_PRECISION_MESSAGE,
    EngineError,
    _open_wrangler_replace_pattern,
    bound_column_name,
    bound_column_position,
    coerce_typed_view_value,
    generated_fill_replacement_expression,
    validate_view_predicate_operator,
)

_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_PORTABLE_INTEGER_LIMIT = 10**38
_INT64_MIN = -(2**63)
_INT64_MAX = 2**63 - 1
_UNSET_TZ: Any = object()
_NUMPY_TZ_RE = re.compile(r"^datetime64\[[^,\]]+,\s*(.+)\]$")
_ARROW_TZ_RE = re.compile(r"tz=([^,\]]+)")
_NUMPY_DURATION_SECONDS: dict[str, tuple[int, int]] = {
    "W": (7 * 86_400, 1),
    "D": (86_400, 1),
    "h": (3_600, 1),
    "m": (60, 1),
    "s": (1, 1),
    "ms": (1, 1_000),
    "us": (1, 1_000_000),
    "ns": (1, 1_000_000_000),
    "ps": (1, 10**12),
    "fs": (1, 10**15),
    "as": (1, 10**18),
}
_GROUP_KEY_TYPES = frozenset(
    {"string", "integer", "float", "decimal", "boolean", "date", "datetime", "duration", "binary"}
)
_PANDAS_SUPPORTED_OPERATIONS = frozenset(
    {
        "sortRows",
        "filterRows",
        "conditionalColumn",
        "dropMissingRows",
        "fillMissingValues",
        "dropDuplicates",
        "markDuplicates",
        "selectColumns",
        "dropColumns",
        "renameColumn",
        "cloneColumn",
        "castColumn",
        "formula",
        "textLength",
        "denseRank",
        "oneHotEncode",
        "multiLabelBinarize",
        "splitTextColumns",
        "extractRegexGroup",
        "lookupColumns",
        "replaceMatches",
        "findReplace",
        "stripText",
        "splitText",
        "capitalizeText",
        "lowerText",
        "upperText",
        "minMaxScale",
        "roundNumber",
        "floorNumber",
        "ceilNumber",
        "pivotLonger",
        "pivotWider",
        "formatDatetime",
        "groupBy",
        "byExample",
        "customCode",
    }
)


def compile_pandas_plan(
    steps: Iterable[Mapping[str, Any]],
    *,
    function_name: str = "clean_data",
) -> str:
    """Compile a bound Pandas plan into one readable ``clean_data(df)`` function."""

    plan = list(steps)
    for step in plan:
        kind = str(step["kind"])
        if kind not in _PANDAS_SUPPORTED_OPERATIONS:
            raise EngineError(f"Pandas cannot compile transformation: {kind}")

    positional = _requires_positional_access(plan)
    script = GeneratedScript(function_name=function_name)
    segments_by_start = {segment.start: segment for segment in plan_check_segments(plan)}
    custom_code_added = False

    if not plan:
        return script.render("df.copy()")

    needs_initial_copy = _plan_needs_initial_copy(plan, positional=positional)
    copied = False

    for index, step in enumerate(plan):
        segment = segments_by_start.get(index)
        if segment is not None:
            stop = _segment_stop(plan, segment.start)
            check_lines = _build_segment_checks(script, plan, segment, stop, positional=positional)
            script.add_checks(check_lines, after_custom_code=segment.start > 0)

        if needs_initial_copy and not copied:
            script.blocks.append(["df = df.copy()"])
            copied = True

        kind = str(step["kind"])
        if kind == "customCode":
            if not custom_code_added:
                _add_custom_code_helpers(script)
                custom_code_added = True
            script.add_import("import pandas as pd")
            definition = [
                line for line in custom_code_definition_lines(str(step["params"]["code"]), index=index) if line
            ]
            step_lines = custom_code_step_lines(prefix="", engine_name="pandas", index=index)
            script.add_step(kind, [*definition, *step_lines])
            continue

        step_lines = _compile_pandas_step(script, step, index, positional=positional)
        script.add_step(kind, step_lines)

    _prune_unused_helpers(script)
    _prune_unused_imports(script)
    rendered = script.render("df")
    if custom_code_added:
        rendered = _restore_custom_code_literals(rendered, plan)
    return rendered


def _looks_non_string_label(name: str) -> bool:
    return name.isdigit() or (len(name) >= 4 and name.startswith("(") and name.endswith(")"))


def _requires_positional_access(plan: Sequence[Mapping[str, Any]]) -> bool:
    """Use positional access only when references lack rawType, look non-string, or share duplicate names."""

    seen_name_to_id: dict[str, str] = {}
    for step in plan:
        if step.get("_owDuplicateNames"):
            return True
        if step["kind"] == "customCode":
            seen_name_to_id.clear()
            continue
        for ref in _active_bound_references(step):
            if "rawType" not in ref:
                return True
            name = str(ref["name"])
            if _looks_non_string_label(name):
                return True
            col_id = str(ref["id"])
            prior = seen_name_to_id.get(name)
            if prior is not None and prior != col_id:
                return True
            seen_name_to_id[name] = col_id
        if step["kind"] in {"renameColumn", "groupBy", "pivotLonger", "pivotWider"}:
            seen_name_to_id.clear()
    return False


def _active_bound_references(step: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    """Return bound column references actually read by the step (skipping unused byExample sourceColumns)."""

    if step["kind"] == "byExample" and step["params"]["program"]["kind"] == "literal":
        return []
    return list(iter_bound_references(step["params"]))


def _plan_needs_initial_copy(plan: Sequence[Mapping[str, Any]], *, positional: bool) -> bool:
    first_replaces = {
        "selectColumns",
        "dropColumns",
        "filterRows",
        "sortRows",
        "dropMissingRows",
        "dropDuplicates",
        "groupBy",
        "pivotLonger",
        "pivotWider",
        "oneHotEncode",
        "multiLabelBinarize",
        "lookupColumns",
    }
    if positional:
        return True
    first_kind = str(plan[0]["kind"])
    return first_kind not in first_replaces


def _segment_stop(plan: Sequence[Mapping[str, Any]], start: int) -> int:
    for index in range(start, len(plan)):
        if plan[index]["kind"] == "customCode":
            return index
    return len(plan)


def _pandas_time_zone(raw_type: Any) -> str | None:
    if not isinstance(raw_type, str):
        return None
    numpy_match = _NUMPY_TZ_RE.match(raw_type)
    if numpy_match is not None:
        return numpy_match.group(1).strip()
    arrow_match = _ARROW_TZ_RE.search(raw_type)
    if arrow_match is not None:
        tz = arrow_match.group(1).strip()
        return None if not tz or tz == "None" else tz
    return None


def _ref_family(reference: Mapping[str, Any] | None) -> tuple[str | None, Any]:
    if not isinstance(reference, Mapping):
        return None, _UNSET_TZ
    family = reference.get("type")
    if not isinstance(family, str) or family == "unknown":
        return None, _UNSET_TZ
    if "rawType" not in reference:
        return family, _UNSET_TZ
    raw_type = str(reference["rawType"])
    if family == "datetime":
        if raw_type == "object":
            return family, _UNSET_TZ
        return family, _pandas_time_zone(raw_type)
    return family, _UNSET_TZ


def _ref_raw_type(reference: Mapping[str, Any] | None) -> str | None:
    if not isinstance(reference, Mapping):
        return None
    raw = reference.get("rawType")
    return str(raw) if isinstance(raw, str) else None


def _is_arrow_dict_raw(raw_type: str | None) -> bool:
    return raw_type is not None and raw_type.startswith("dictionary<")


def _is_exotic_raw(raw_type: str | None) -> bool:
    if raw_type is None:
        return True
    return (
        raw_type in {"object", "category"}
        or raw_type.startswith(("Sparse", "dictionary<", "extension<"))
        or "[pyarrow]" in raw_type
    )


def _series_expr(ref: Mapping[str, Any], kind: str, *, positional: bool) -> str:
    if positional:
        return f"df.iloc[:, {bound_column_position(ref, kind)}]"
    return f"df[{bound_column_name(ref, kind)!r}]"


def _assign_in_place(ref: Mapping[str, Any], kind: str, expr: str, *, positional: bool) -> str:
    if positional:
        return f"df.isetitem({bound_column_position(ref, kind)}, {expr})"
    return f"df[{bound_column_name(ref, kind)!r}] = {expr}"


def _assign_new_column(name: str, expr: str, *, positional: bool, name_expr: str | None = None) -> str:
    label = name_expr or repr(name)
    if positional:
        return f"df = pd.concat([df, ({expr}).rename({label})], axis=1)"
    return f"df[{label}] = {expr}"


# ---------------------------------------------------------------------------
# AST sanitizer for adapting battle-tested live helpers on exotic paths
# ---------------------------------------------------------------------------


class _LiveHelperSanitizer(ast.NodeTransformer):
    """Rewrite a live Pandas helper AST into a standalone plain-named nested function."""

    def __init__(
        self,
        *,
        outer_name: str,
        renames: Mapping[str, str],
        constants: Mapping[str, Any],
    ) -> None:
        self._outer_name = outer_name
        self._renames = dict(renames)
        self._constants = dict(constants)
        self._depth = 0

    def _clean_ident(self, ident: str) -> str:
        if ident in self._renames:
            return self._renames[ident]
        if ident.startswith("_") and ident != "_" and not ident.startswith("__"):
            stripped = ident.lstrip("_")
            return stripped or "item"
        return ident

    def visit_FunctionDef(self, node: ast.FunctionDef) -> ast.AST:
        is_outer = self._depth == 0
        self._depth += 1
        node.name = self._outer_name if is_outer else self._clean_ident(node.name)
        node.returns = None
        for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
            arg.arg = self._clean_ident(arg.arg)
            arg.annotation = None
        if node.args.vararg is not None:
            node.args.vararg.arg = self._clean_ident(node.args.vararg.arg)
            node.args.vararg.annotation = None
        if node.args.kwarg is not None:
            node.args.kwarg.arg = self._clean_ident(node.args.kwarg.arg)
            node.args.kwarg.annotation = None
        new_body: list[ast.stmt] = []
        for stmt in node.body:
            visited = self.visit(stmt)
            if visited is None:
                continue
            if isinstance(visited, list):
                new_body.extend(visited)
            else:
                new_body.append(visited)
        # Ensure every nested def has a single-line docstring.
        if not is_outer:
            if (
                new_body
                and isinstance(new_body[0], ast.Expr)
                and isinstance(new_body[0].value, ast.Constant)
                and isinstance(new_body[0].value.value, str)
            ):
                doc_line = " ".join(new_body[0].value.value.split())
                new_body[0] = ast.Expr(value=ast.Constant(value=doc_line))
            else:
                new_body.insert(0, ast.Expr(value=ast.Constant(value=f"Helper for {self._outer_name}.")))
        node.body = new_body or [ast.Pass()]
        self._depth -= 1
        return node

    def visit_ImportFrom(self, node: ast.ImportFrom) -> ast.AST | None:
        if node.module == "typing":
            return None
        return node

    def visit_AnnAssign(self, node: ast.AnnAssign) -> ast.AST | None:
        if node.value is None:
            return None
        target = self.visit(node.target)
        value = self.visit(node.value)
        return ast.Assign(targets=[target], value=value)

    def visit_Call(self, node: ast.Call) -> ast.AST:
        if isinstance(node.func, ast.Name) and node.func.id == "cast" and len(node.args) == 2:
            return self.visit(node.args[1])
        return self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> ast.AST:
        if isinstance(node.ctx, ast.Load) and node.id in self._constants:
            return ast.parse(repr(self._constants[node.id]), mode="eval").body
        node.id = self._clean_ident(node.id)
        return node


_LIVE_CONSTANTS: dict[str, Any] = {
    "_PORTABLE_INTEGER_LIMIT": _PORTABLE_INTEGER_LIMIT,
    "_INT64_MIN": _INT64_MIN,
    "_INT64_MAX": _INT64_MAX,
    "_NUMPY_DURATION_SECONDS": _NUMPY_DURATION_SECONDS,
    "_GROUP_KEY_TYPES": set(_GROUP_KEY_TYPES),
    "INTERNAL_ROW_ID_PREFIX": INTERNAL_ROW_ID_PREFIX,
    "_INTERNAL_ROW_ID_PREFIX_CASEFOLD": INTERNAL_ROW_ID_PREFIX.casefold(),
    "NUMPY_FLOAT_PRECISION_MESSAGE": NUMPY_FLOAT_PRECISION_MESSAGE,
    "_ASCII_UPPER": _ASCII_UPPER,
    "_ASCII_LOWER": _ASCII_LOWER,
    "_ASCII_TO_LOWER": _ASCII_TO_LOWER,
}

_LIVE_RENAMES: dict[str, str] = {
    "EngineError": "ValueError",
    "_is_null_value": "is_null_value",
    "_is_nan_value": "is_nan_value",
    "_scalar_mask": "scalar_mask",
    "_null_mask": "null_mask",
    "_nan_mask": "nan_mask",
    "_pandas_native_missing_mask": "native_missing_mask",
    "_pandas_is_missing_scalar": "is_missing_scalar",
    "_pandas_is_integer_scalar": "is_integer_scalar",
    "_pandas_integer_values": "extract_integer_values",
    "_pandas_present_values": "present_values",
    "_pandas_dictionary_value_type": "dictionary_value_type",
    "_pandas_dictionary_values": "decode_dictionary",
    "_pandas_scalar_values": "scalar_values",
    "_pandas_string_values": "string_values",
    "_pandas_arrow_contains_integer": "arrow_contains_integer",
    "_pandas_arrow_contains_ns_temporal": "arrow_contains_ns_temporal",
    "_pandas_arrow_has_ns_minimum": "arrow_has_ns_minimum",
    "_pandas_arrow_temporal_array": "arrow_temporal_array",
    "_pandas_require_nested_timestamp_boxing": "require_nested_timestamp_boxing",
    "_pandas_semantic_type": "column_semantic_type",
    "_pandas_object_semantic_type": "object_semantic_type",
    "_open_wrangler_object_semantic_type": "object_semantic_type",
    "_pandas_is_numpy_numeric_key_scalar": "is_numpy_numeric_key_scalar",
    "_pandas_validate_query_values": "validate_query_values",
    "_pandas_numeric_key_value": "numeric_key_value",
    "_pandas_numeric_key": "numeric_key",
    "_pandas_row_key": "row_key",
    "_pandas_sort_order": "sort_order",
    "_pandas_take_rows": "take_rows",
    "_pandas_dense_rank": "dense_rank",
    "_pandas_integer_filter": "compare_integer",
    "_pandas_exact_temporal_members": "exact_temporal_members",
    "_pandas_numeric_filter": "compare_values",
    "_pandas_duration_keys": "duration_keys",
    "_pandas_duration_operand": "duration_operand",
    "_open_wrangler_duration_keys": "duration_keys",
    "_open_wrangler_duration_operand": "duration_operand",
    "_pandas_round": "round_values",
    "_pandas_round_integer": "round_integer",
    "_pandas_round_wide": "round_wide",
    "_pandas_round_decimal": "round_decimal",
    "_pandas_floor_ceil": "floor_or_ceil",
    "_pandas_formula": "formula_op",
    "_pandas_validate_integer_formula": "validate_integer_formula",
    "_pandas_formula_result": "formula_result",
    "_pandas_arrow_formula_repair": "arrow_formula_repair",
    "_open_wrangler_arrow_formula_repair": "arrow_formula_repair",
    "_pandas_modulo": "modulo_values",
    "_pandas_widen_integer": "widen_integer",
    "_pandas_float_integer": "float_integer",
    "_pandas_normalize_integer_series": "normalize_integer_series",
    "_pandas_normalize_integer_result": "normalize_integer",
    "_pandas_preserve_integer_result": "preserve_integer",
    "_pandas_float_nan_mask": "float_nan_mask",
    "_pandas_nullable_string_copy": "nullable_string_copy",
    "_pandas_ordered_aggregate_input": "ordered_aggregate_input",
    "_pandas_group_nulls": "group_nulls",
    "_pandas_group_key": "group_key",
    "_pandas_prepare_float_group_key": "prepare_float_group_key",
    "_pandas_factorize_group_key": "factorize_group_key",
    "_pandas_prepare_group_key": "prepare_group_key",
    "_pandas_restore_group_key": "restore_group_key",
    "_pandas_integer_aggregate_input": "integer_aggregate_input",
    "_pandas_restore_integer_aggregate": "restore_integer_aggregate",
    "_pandas_float_decimal_aggregate": "float_decimal_aggregate",
    "_pandas_exact_decimal_sum": "exact_decimal_sum",
    "_pandas_decimal_zero": "decimal_zero",
    "_pandas_normalize_decimal_sum": "normalize_decimal_sum",
    "_pandas_native_int64_sum_is_safe": "native_int64_sum_is_safe",
    "_open_wrangler_native_int64_sum_is_safe": "native_int64_sum_is_safe",
    "_pandas_fill_missing_from_columns": "fill_from_columns",
    "_pandas_fill_missing_directional": "fill_directional",
    "_open_wrangler_fill_directional_gaps": "fill_directional_gaps",
    "_pandas_fill_missing_linear_interpolation": "fill_linear_interpolation",
    "_pandas_linear_coordinate_values": "linear_coordinate_values",
    "_pandas_native_linear_coordinates": "native_linear_coordinates",
    "_pandas_fill_float64_linear_gaps": "fill_float64_linear_gaps",
    "_pandas_fill_linear_gaps": "fill_linear_gaps",
    "_open_wrangler_fill_linear_gaps": "fill_linear_gaps",
    "_pandas_linear_interpolation_weight": "linear_interpolation_weight",
    "_open_wrangler_linear_interpolation_weight": "linear_interpolation_weight",
    "_open_wrangler_finite_interpolation_anchor": "finite_interpolation_anchor",
    "_pandas_fill_missing_grouped_statistic": "fill_grouped_statistic",
    "_pandas_grouped_identity_required": "grouped_identity_required",
    "_pandas_grouped_scalar_identity": "grouped_scalar_identity",
    "_pandas_fill_statistic": "fill_statistic",
    "_pandas_fill_missing": "fill_missing_value",
    "_pandas_decimal_spec": "column_decimal_spec",
    "_pandas_datetime_awareness": "column_datetime_awareness",
    "_pandas_prepare_dictionary_rows": "prepare_dictionary_rows",
    "decode_fill_replacement": "decode_fill_value",
    "decimal_at_scale": "decimal_at_scale",
    "datetime_is_aware": "datetime_is_aware",
    "require_datetime_fill_awareness": "require_datetime_fill_awareness",
    "safe_float_midpoint": "safe_float_midpoint",
    "exact_integer_median": "exact_integer_median",
    "exact_decimal_median": "exact_decimal_median",
    "_pandas_validate_pivot_wider": "validate_pivot_wider",
    "_pandas_pivot_wider_identifier_frame": "pivot_wider_identifier_frame",
    "_pandas_pivot_wider": "pivot_wider",
    "_pandas_pivot_wider_names_valid": "pivot_wider_names_valid",
    "_pandas_pivot_wider_result": "pivot_wider_result",
    "_open_wrangler_nullable_pivot_series": "nullable_pivot_series",
    "_open_wrangler_pivot_wider_names_valid": "pivot_wider_names_valid",
    "_open_wrangler_pivot_wider_result": "pivot_wider_result",
    "_pandas_lookup_columns": "lookup_columns",
    "_pandas_read_lookup": "read_lookup",
    "_open_wrangler_lookup_columns": "lookup_columns",
    "_open_wrangler_read_lookup": "read_lookup",
    "_pandas_replace_matches": "replace_matches",
    "_open_wrangler_replace_matches": "replace_matches",
    "_open_wrangler_replace_pattern": "replace_pattern",
    "_pandas_cast_values": "cast_values",
    "_open_wrangler_cast_values": "cast_values",
    "_pandas_min_max_scale": "min_max_scale",
    "_open_wrangler_min_max_scale": "min_max_scale",
    "_open_wrangler_datetime_result": "datetime_result",
    "is_internal_row_id_label": "is_reserved_row_id",
    "infer_semantic_type": "infer_semantic_name",
    "portable_pivot_longer_name_key": "pivot_longer_name_key",
    "portable_pivot_wider_name_key": "pivot_name_key",
    "pivot_wider_key_value": "pivot_key_value",
    "validate_numpy_float": "validate_numpy_float",
    "_is_numpy_scalar_wrapper": "is_numpy_scalar_wrapper",
}

_MODULE_FUNCTION_SOURCES: dict[Path, dict[str, str]] = {}
_SANITIZED_HELPER_CACHE: dict[tuple[Path, str, str], list[str]] = {}


def _source_from_module(module: Any, func_name: str) -> str:
    path = Path(module.__file__).resolve()
    table = _MODULE_FUNCTION_SOURCES.get(path)
    if table is None:
        source_text = path.read_text(encoding="utf-8")
        tree = ast.parse(source_text)
        table = {}
        for node in tree.body:
            if isinstance(node, ast.FunctionDef):
                segment = ast.get_source_segment(source_text, node)
                if segment is not None:
                    table[node.name] = segment
        _MODULE_FUNCTION_SOURCES[path] = table
    return table[func_name]


def _add_live_helper(
    script: GeneratedScript,
    module: Any,
    func_name: str,
    name: str,
    docstring: str,
    *,
    extra_renames: Mapping[str, str] | None = None,
    extra_constants: Mapping[str, Any] | None = None,
) -> None:
    """Adapt a live Python helper from ``module`` into a clean standalone nested function."""

    if name in script.helpers:
        return
    path = Path(module.__file__).resolve()
    cache_key = (path, func_name, name)
    if extra_renames is None and extra_constants is None and cache_key in _SANITIZED_HELPER_CACHE:
        script.add_helper(name, list(_SANITIZED_HELPER_CACHE[cache_key]))
        return
    renames = {**_LIVE_RENAMES, **(extra_renames or {})}
    constants = {**_LIVE_CONSTANTS, **(extra_constants or {})}
    tree = ast.parse(_source_from_module(module, func_name))
    func_def = tree.body[0]
    assert isinstance(func_def, ast.FunctionDef)
    sanitizer = _LiveHelperSanitizer(outer_name=name, renames=renames, constants=constants)
    transformed = sanitizer.visit(func_def)
    assert isinstance(transformed, ast.FunctionDef)
    if (
        transformed.body
        and isinstance(transformed.body[0], ast.Expr)
        and isinstance(transformed.body[0].value, ast.Constant)
        and isinstance(transformed.body[0].value.value, str)
    ):
        transformed.body[0] = ast.Expr(value=ast.Constant(value=docstring))
    else:
        transformed.body.insert(0, ast.Expr(value=ast.Constant(value=docstring)))
    ast.fix_missing_locations(transformed)
    lines = ast.unparse(transformed).splitlines()
    if extra_renames is None and extra_constants is None:
        _SANITIZED_HELPER_CACHE[cache_key] = lines
    script.add_helper(name, list(lines))


# ---------------------------------------------------------------------------
# Segment checks & family classifiers
# ---------------------------------------------------------------------------


def _step_family_requirements(step: Mapping[str, Any]) -> dict[str, tuple[str, Any, str | None]]:
    """Return ``{column_id: (family, time_zone, raw_type)}`` for columns whose emitted step code relies on family."""

    kind = str(step["kind"])
    params = step["params"]
    required: dict[str, tuple[str, Any, str | None]] = {}

    def require(ref: Mapping[str, Any] | None, *, fallback_type: str | None = None) -> None:
        if not isinstance(ref, Mapping) or "id" not in ref:
            return
        family, tz = _ref_family(ref)
        raw = _ref_raw_type(ref)
        if family is None and fallback_type is not None:
            family = fallback_type
            tz = _UNSET_TZ
        if family is not None:
            required.setdefault(str(ref["id"]), (family, tz, raw))

    if kind == "filterRows":
        for column_filter in params["filterModel"].get("filters", []):
            require(column_filter.get("column"), fallback_type=column_filter.get("type"))
        for rule in params["filterModel"].get("sort", []):
            require(rule.get("column"))
    elif kind == "conditionalColumn":
        require(params.get("column"), fallback_type=params.get("columnType"))
    elif kind == "sortRows":
        for rule in params["rules"]:
            require(rule.get("column"))
    elif kind == "fillMissingValues":
        replacement = params["replacement"]
        if replacement.get("kind") in {"value", "mean", "median", "mostFrequent"}:
            require(params.get("column"))
    elif kind in {"roundNumber", "floorNumber", "ceilNumber", "minMaxScale", "denseRank", "formatDatetime"}:
        require(params.get("column"))
    elif kind == "castColumn":
        if ("inputFormat" not in params and params["dtype"] in {"date", "datetime"}) or (
            params["dtype"] == "string" and _ref_family(params.get("column"))[0] == "duration"
        ):
            require(params.get("column"))
    elif kind == "formula":
        require(params.get("leftColumn"))
        if params.get("rightColumn"):
            require(params.get("rightColumn"))
    elif kind in {
        "upperText",
        "lowerText",
        "capitalizeText",
        "stripText",
        "findReplace",
        "splitText",
        "splitTextColumns",
        "extractRegexGroup",
        "textLength",
        "multiLabelBinarize",
    }:
        require(params.get("column"))
    elif kind == "replaceMatches":
        for ref in params["columns"]:
            require(ref)
    elif kind == "groupBy":
        for ref in params["keys"]:
            require(ref)
        for agg in params["aggregations"]:
            require(agg.get("column"))
    elif kind in {"dropDuplicates", "markDuplicates"}:
        for ref in params.get("columns") or []:
            require(ref)
    elif kind == "byExample":
        _collect_by_example_requirements(params["program"], require)

    return required


def _collect_by_example_requirements(program: Mapping[str, Any], require: Any) -> None:
    kind = program["kind"]
    if kind == "column":
        require(program.get("column"))
    elif kind == "concat":
        for part in program["parts"]:
            _collect_by_example_requirements(part, require)
    elif kind == "arithmetic":
        _collect_by_example_requirements(program["left"], require)
        _collect_by_example_requirements(program["right"], require)
    elif "input" in program:
        _collect_by_example_requirements(program["input"], require)


def _step_produced_names(step: Mapping[str, Any]) -> list[str]:
    kind = str(step["kind"])
    params = step["params"]
    if kind in {"renameColumn", "cloneColumn"}:
        return [str(params["newName"])]
    if kind in {
        "formula",
        "conditionalColumn",
        "markDuplicates",
        "textLength",
        "denseRank",
        "extractRegexGroup",
        "byExample",
    }:
        return [str(params["newColumn"])]
    if kind in {
        "findReplace",
        "stripText",
        "splitText",
        "capitalizeText",
        "lowerText",
        "upperText",
        "roundNumber",
        "floorNumber",
        "ceilNumber",
        "minMaxScale",
        "formatDatetime",
    }:
        return [str(params["newColumn"])] if params.get("newColumn") else []
    if kind == "splitTextColumns":
        return [str(name) for name in params.get("newColumns", [])]
    if kind == "lookupColumns":
        return [str(col["newColumn"]) for col in params.get("columns", [])]
    if kind == "pivotLonger":
        return [str(params["labelColumn"]), str(params["valueColumn"])]
    if kind == "pivotWider":
        return [str(out["name"]) for out in params.get("outputs", [])]
    if kind == "castColumn":
        return [bound_column_name(params["column"], kind)]
    if kind == "groupBy":
        return [str(agg["alias"]) for agg in params.get("aggregations", [])]
    return []


def _step_removed_names(step: Mapping[str, Any]) -> list[str]:
    kind = str(step["kind"])
    params = step["params"]
    if kind == "dropColumns":
        return [bound_column_name(col, kind) for col in params["columns"]]
    if kind == "renameColumn":
        return [bound_column_name(params["column"], kind)]
    if kind == "pivotLonger":
        return [bound_column_name(col, kind) for col in params["columns"]]
    if kind == "pivotWider":
        return [bound_column_name(params["namesFrom"], kind), bound_column_name(params["valuesFrom"], kind)]
    if kind == "oneHotEncode" and params.get("dropOriginal", True):
        return [bound_column_name(col, kind) for col in params["columns"]]
    if kind == "multiLabelBinarize" and params.get("dropOriginal", False):
        return [bound_column_name(params["column"], kind)]
    return []


def _build_segment_checks(
    script: GeneratedScript,
    plan: Sequence[Mapping[str, Any]],
    segment: CheckSegment,
    stop: int,
    *,
    positional: bool,
) -> list[str]:
    if positional:
        return _build_positional_segment_checks(plan, segment, stop)

    produced_before: dict[int, set[str]] = {}
    removed_before: dict[int, set[str]] = {}
    running_produced: set[str] = set()
    running_removed: set[str] = set()
    for index in range(segment.start, stop):
        produced_before[index] = set(running_produced)
        removed_before[index] = set(running_removed)
        running_produced.update(_step_produced_names(plan[index]))
        running_removed.update(_step_removed_names(plan[index]))

    active_ids: set[str] = set()
    for index in range(segment.start, stop):
        for ref in _active_bound_references(plan[index]):
            active_ids.add(str(ref["id"]))

    required_by_id: dict[str, tuple[str, Any, str | None]] = {}
    reshaped = False
    for index in range(segment.start, stop):
        step = plan[index]
        if not reshaped:
            mutated = produced_before[index]
            for col_id, spec in _step_family_requirements(step).items():
                if col_id in required_by_id:
                    continue
                ref_name = next(
                    (str(c.reference["name"]) for c in segment.columns if str(c.reference["id"]) == col_id),
                    None,
                )
                if ref_name is not None and ref_name in mutated:
                    continue
                required_by_id[col_id] = spec
        if step["kind"] in {"groupBy", "pivotWider", "pivotLonger"}:
            reshaped = True

    input_names: list[str] = []
    checked_columns: list[tuple[CheckedColumn, str, Any, str | None]] = []
    for checked in segment.columns:
        col_id = str(checked.reference["id"])
        if col_id not in active_ids:
            continue
        name = str(checked.reference["name"])
        if name in produced_before.get(checked.step_index, set()):
            continue
        if name not in input_names:
            input_names.append(name)
        spec = required_by_id.get(col_id)
        if spec is not None:
            checked_columns.append((checked, spec[0], spec[1], spec[2]))

    self_checking_kinds = {"pivotLonger", "pivotWider", "splitTextColumns", "extractRegexGroup", "lookupColumns"}
    static_new_names: list[NewColumnName] = []
    seen_new: set[str] = set()
    for item in segment.new_names:
        step = plan[item.step_index]
        if step["kind"] in self_checking_kinds:
            continue
        if len(item.name) > 256:
            # Long output names check collision once inside the step without repeating huge literals.
            continue
        if item.name in removed_before.get(item.step_index, set()):
            continue
        if item.name in seen_new:
            continue
        seen_new.add(item.name)
        static_new_names.append(item)

    if not input_names and not static_new_names:
        return []

    lines: list[str] = []
    if input_names:
        if len(input_names) == 1:
            name = input_names[0]
            lines.extend(
                [
                    f"if {name!r} not in df.columns:",
                    f"    raise KeyError({f'Column {name!r} is missing.'!r})",
                    f"if (df.columns == {name!r}).sum() > 1:",
                    f"    raise ValueError({f'Column {name!r} appears more than once.'!r})",
                ]
            )
        else:
            lines.extend(
                [
                    f"for column in {input_names!r}:",
                    "    if column not in df.columns:",
                    '        raise KeyError(f"Column {column!r} is missing.")',
                    "    if (df.columns == column).sum() > 1:",
                    '        raise ValueError(f"Column {column!r} appears more than once.")',
                ]
            )

    for checked, family, time_zone, raw_type in checked_columns:
        name = str(checked.reference["name"])
        series_expr = f"df[{name!r}]"
        lines.extend(_emit_pandas_family_check(script, series_expr, name, family, time_zone, raw_type))

    if static_new_names:
        names = [item.name for item in static_new_names]
        if len(names) == 1:
            target = names[0]
            msg = f"Output column {target!r} already exists and collides with an existing column."
            lines.extend(
                [
                    f"if any(str(col) == {target!r} for col in df.columns):",
                    f"    raise ValueError({msg!r})",
                ]
            )
        else:
            lines.extend(
                [
                    "existing_names = {str(col) for col in df.columns}",
                    f"existing = [name for name in {names!r} if name in existing_names]",
                    "if existing:",
                    (
                        '    raise ValueError(f"Output columns already exist and collide '
                        "with existing columns: {', '.join(existing)}.\")"
                    ),
                ]
            )

    return lines


def _build_positional_segment_checks(
    plan: Sequence[Mapping[str, Any]],
    segment: CheckSegment,
    stop: int,
) -> list[str]:
    """Check positional column bindings for legacy bound plans without rawType or with non-string/duplicate names."""

    bindings: list[tuple[int, str]] = []
    active_ids: set[str] = set()
    removed_before: dict[int, set[str]] = {}
    running_removed: set[str] = set()
    for index in range(segment.start, stop):
        removed_before[index] = set(running_removed)
        running_removed.update(_step_removed_names(plan[index]))
        for ref in _active_bound_references(plan[index]):
            active_ids.add(str(ref["id"]))
    for checked in segment.columns:
        ref = checked.reference
        if str(ref["id"]) not in active_ids:
            continue
        kind = str(plan[checked.step_index]["kind"])
        binding = (bound_column_position(ref, kind), str(ref["name"]))
        if binding not in bindings:
            bindings.append(binding)

    self_checking_kinds = {"pivotLonger", "pivotWider", "splitTextColumns", "extractRegexGroup", "lookupColumns"}
    output_guards: list[tuple[str, int]] = []
    seen_guards: set[tuple[str, int]] = set()
    for index in range(segment.start, stop):
        step = plan[index]
        if step["kind"] in self_checking_kinds:
            continue
        for name, _, replacing in step_output_collision_checks(step):
            if not isinstance(name, str) or len(name) > 256:
                continue
            if name in removed_before.get(index, set()):
                continue
            allowed = int(replacing is not None and str(replacing["name"]) == name)
            pair = (name, allowed)
            if pair not in seen_guards:
                seen_guards.add(pair)
                output_guards.append(pair)

    lines: list[str] = []
    if bindings:
        lines.extend(
            [
                f"for position, expected_name in {bindings!r}:",
                "    if position >= df.shape[1]:",
                "        raise ValueError('Plan references a column outside its input schema.')",
                "    if str(df.columns[position]) != expected_name:",
                "        raise ValueError('Step column binding no longer matches its input schema.')",
            ]
        )
    if output_guards:
        lines.extend(
            [
                f"for output_name, allowed in {output_guards!r}:",
                "    if sum(str(col) == output_name for col in df.columns) > allowed:",
                (
                    "        raise ValueError(f'Output column {output_name!r} already exists and collides with an "
                    "existing column.')"
                ),
            ]
        )
    return lines


def _emit_pandas_family_check(
    script: GeneratedScript,
    series_expr: str,
    col_name: str,
    family: str,
    time_zone: Any,
    raw_type: str | None,
) -> list[str]:
    script.add_import("import pandas as pd")
    if family == "integer":
        _add_is_integer_column_helper(script)
        return script.type_check(
            f"is_integer_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("integer"),
        )
    if family == "float":
        _add_is_float_column_helper(script)
        return script.type_check(
            f"is_float_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("float"),
        )
    if family == "decimal":
        _add_is_decimal_column_helper(script)
        return script.type_check(
            f"is_decimal_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("decimal"),
        )
    if family == "boolean":
        _add_is_boolean_column_helper(script)
        return script.type_check(
            f"is_boolean_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("boolean"),
        )
    if family == "string":
        if raw_type == "object":
            _add_is_text_or_object_column_helper(script)
            return script.type_check(
                f"is_text_or_object_column({series_expr})",
                repr(col_name),
                f"str({series_expr}.dtype)",
                expected_columns("string"),
            )
        _add_is_text_column_helper(script)
        _add_dtype_label_helper(script)
        return script.type_check(
            f"is_text_column({series_expr})",
            repr(col_name),
            f"dtype_label({series_expr})",
            expected_columns("string"),
        )
    if family == "date":
        _add_is_date_column_helper(script)
        return script.type_check(
            f"is_date_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("date"),
        )
    if family == "datetime":
        _add_is_datetime_column_helper(script)
        if time_zone is _UNSET_TZ:
            return script.type_check(
                f"is_datetime_column({series_expr})",
                repr(col_name),
                f"str({series_expr}.dtype)",
                "datetime columns",
            )
        expected_label = expected_columns("datetime", time_zone)
        if time_zone is None:
            return script.type_check(
                f"is_datetime_column({series_expr}, None)",
                repr(col_name),
                f"str({series_expr}.dtype)",
                expected_label,
            )
        script.add_helper("type_error", list(TYPE_ERROR_HELPER))
        conversion = f"Run this first: df[{col_name!r}] = df[{col_name!r}].dt.tz_convert({time_zone!r})"
        return [
            f"if not is_datetime_column({series_expr}, {time_zone!r}):",
            f"    if is_datetime_column({series_expr}) and getattr({series_expr}.dt, 'tz', None) is not None:",
            f"        raise type_error({col_name!r}, str({series_expr}.dtype), {expected_label!r}, {conversion!r})",
            f"    raise type_error({col_name!r}, str({series_expr}.dtype), {expected_label!r})",
        ]
    if family == "duration":
        _add_is_duration_column_helper(script)
        return script.type_check(
            f"is_duration_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("duration"),
        )
    if family == "binary":
        _add_is_binary_column_helper(script)
        return script.type_check(
            f"is_binary_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("binary"),
        )
    if family == "list":
        _add_is_list_column_helper(script)
        return script.type_check(
            f"is_list_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("list"),
        )
    if family == "struct":
        _add_is_struct_column_helper(script)
        return script.type_check(
            f"is_struct_column({series_expr})",
            repr(col_name),
            f"str({series_expr}.dtype)",
            expected_columns("struct"),
        )
    return []


# ---------------------------------------------------------------------------
# Step compilation
# ---------------------------------------------------------------------------


def _compile_pandas_step(
    script: GeneratedScript,
    step: Mapping[str, Any],
    index: int,
    *,
    positional: bool,
) -> list[str]:
    kind = str(step["kind"])
    params = step["params"]

    if kind == "selectColumns":
        if positional:
            positions = [bound_column_position(col, kind) for col in params["columns"]]
            return [f"df = df.iloc[:, {positions!r}].copy()"]
        names = [bound_column_name(col, kind) for col in params["columns"]]
        return [f"df = df[{names!r}].copy()"]

    if kind == "dropColumns":
        if positional:
            positions = sorted({bound_column_position(col, kind) for col in params["columns"]})
            return [
                (
                    "df = df.iloc[:, [position for position in range(df.shape[1]) "
                    f"if position not in {positions!r}]].copy()"
                )
            ]
        names = [bound_column_name(col, kind) for col in params["columns"]]
        return [f"df = df.drop(columns={names!r})"]

    if kind == "renameColumn":
        target = str(params["newName"])
        if len(target) > 256:
            if positional:
                pos = bound_column_position(params["column"], kind)
                return [
                    f"output_name = {target!r}",
                    f"if any(position != {pos} and str(name) == output_name "
                    "for position, name in enumerate(df.columns)):",
                    "    raise ValueError('Output column collides with an existing column.')",
                    "columns = list(df.columns)",
                    f"columns[{pos}] = output_name",
                    "df.columns = columns",
                ]
            source = bound_column_name(params["column"], kind)
            return [
                f"output_name = {target!r}",
                f"if output_name != {source!r} and output_name in df.columns:",
                "    raise ValueError('Output column collides with an existing column.')",
                f"df = df.rename(columns={{{source!r}: output_name}})",
            ]
        if positional:
            pos = bound_column_position(params["column"], kind)
            return [
                "columns = list(df.columns)",
                f"columns[{pos}] = {target!r}",
                "df.columns = columns",
            ]
        source = bound_column_name(params["column"], kind)
        return [f"df = df.rename(columns={{{source!r}: {target!r}}})"]

    if kind == "cloneColumn":
        target = str(params["newName"])
        prefix_lines, name_expr = _long_output_guard(target, positional=positional)
        if positional:
            script.add_import("import pandas as pd")
            pos = bound_column_position(params["column"], kind)
            return [*prefix_lines, f"df = pd.concat([df, df.iloc[:, {pos}].rename({name_expr})], axis=1)"]
        source = bound_column_name(params["column"], kind)
        return [*prefix_lines, f"df[{name_expr}] = df[{source!r}].copy()"]

    if kind == "dropMissingRows":
        script.add_import("import numpy as np")
        how = params.get("how", "any")
        combiner = " | " if how == "all" else " & "
        cols = params.get("columns")
        if cols:
            exprs = [_series_expr(col, kind, positional=positional) for col in cols]
            needs_dict = any(_is_arrow_dict_raw(_ref_raw_type(col)) for col in cols) or positional
            if needs_dict:
                _add_decode_dictionary_helper(script)
                _add_take_rows_helper(script)
                checks = [f"decode_dictionary({expr}).notna()" for expr in exprs]
                if len(checks) == 1:
                    return [f"df = take_rows(df, np.flatnonzero({checks[0]}.fillna(False).to_numpy(dtype=bool)))"]
                mask_expr = combiner.join(checks)
                return [
                    f"keep = {mask_expr}",
                    "df = take_rows(df, np.flatnonzero(keep.fillna(False).to_numpy(dtype=bool)))",
                ]
            checks = [f"{expr}.notna()" for expr in exprs]
            if len(checks) == 1:
                return [f"df = df.iloc[np.flatnonzero({checks[0]}.fillna(False).to_numpy(dtype=bool))].copy()"]
            mask_expr = combiner.join(checks)
            return [
                f"keep = {mask_expr}",
                "df = df.iloc[np.flatnonzero(keep.fillna(False).to_numpy(dtype=bool))].copy()",
            ]
        _add_decode_dictionary_helper(script)
        _add_take_rows_helper(script)
        return [
            "valid = [decode_dictionary(df.iloc[:, pos]).notna() for pos in range(df.shape[1])]",
            "if valid:",
            "    keep = valid[0]",
            "    for current in valid[1:]:",
            f"        keep = keep {'|' if how == 'all' else '&'} current",
            "    df = take_rows(df, np.flatnonzero(keep.fillna(False).to_numpy(dtype=bool)))",
        ]

    if kind == "sortRows":
        return _compile_sort_rows(script, params["rules"], positional=positional)

    if kind == "filterRows":
        return _compile_filter_rows(script, params["filterModel"], index, positional=positional)

    if kind == "conditionalColumn":
        return _compile_conditional_column(script, params, index, positional=positional)

    if kind == "fillMissingValues":
        return _compile_fill_missing(script, params, index, positional=positional)

    if kind in {"dropDuplicates", "markDuplicates"}:
        return _compile_duplicates(script, kind, params, positional=positional)

    if kind == "castColumn":
        return _compile_cast_column(script, params, positional=positional)

    if kind == "formula":
        return _compile_formula(script, params, positional=positional)

    if kind in {"findReplace", "stripText", "splitText", "capitalizeText", "lowerText", "upperText"}:
        return _compile_text_op(script, kind, params, positional=positional)

    if kind == "textLength":
        return _compile_text_length(script, params, positional=positional)

    if kind == "splitTextColumns":
        return _compile_split_text_columns(script, params, positional=positional)

    if kind == "extractRegexGroup":
        return _compile_extract_regex_group(script, params, positional=positional)

    if kind == "oneHotEncode":
        return _compile_one_hot_encode(script, params, positional=positional)

    if kind == "multiLabelBinarize":
        return _compile_multi_label_binarize(script, params, positional=positional)

    if kind == "denseRank":
        return _compile_dense_rank(script, params, positional=positional)

    if kind == "minMaxScale":
        return _compile_min_max_scale(script, params, positional=positional)

    if kind in {"roundNumber", "floorNumber", "ceilNumber"}:
        return _compile_round_floor_ceil(script, kind, params, positional=positional)

    if kind == "formatDatetime":
        return _compile_format_datetime(script, params, positional=positional)

    if kind == "pivotLonger":
        return _compile_pivot_longer(script, params, positional=positional)

    if kind == "pivotWider":
        return _compile_pivot_wider(script, params, positional=positional)

    if kind == "lookupColumns":
        return _compile_lookup_columns(script, params, positional=positional)

    if kind == "replaceMatches":
        return _compile_replace_matches(script, params, positional=positional)

    if kind == "groupBy":
        return _compile_group_by(script, params, index, positional=positional)

    if kind == "byExample":
        return _compile_by_example(script, params, positional=positional)

    raise EngineError(f"Pandas cannot compile transformation: {kind}")


def _long_output_guard(target: str, *, positional: bool) -> tuple[list[str], str]:
    if len(target) <= 256:
        return [], repr(target)
    return [
        f"output_name = {target!r}",
        "if output_name in set(map(str, df.columns)):",
        "    raise ValueError('Output column collides with an existing column.')",
    ], "output_name"


def _string_series_expr(
    script: GeneratedScript,
    ref: Mapping[str, Any],
    kind: str,
    *,
    positional: bool,
) -> str:
    expr = _series_expr(ref, kind, positional=positional)
    family, _ = _ref_family(ref)
    raw = _ref_raw_type(ref)
    if (
        not positional
        and family == "string"
        and raw is not None
        and not _is_arrow_dict_raw(raw)
        and not raw.startswith("extension<")
    ):
        return f"{expr}.astype('string')"
    if (
        not positional
        and family in {"integer", "float", "boolean", "date", "datetime", "duration"}
        and not _is_exotic_raw(raw)
    ):
        return f"{expr}.astype('string')"
    _add_string_values_helper(script)
    return f"string_values({expr})"


# ---------------------------------------------------------------------------
# Sort Rows
# ---------------------------------------------------------------------------


def _can_use_native_sort(rules: Sequence[Mapping[str, Any]], *, positional: bool) -> bool:
    if positional or not rules:
        return False
    null_positions = {rule.get("nulls", "last") for rule in rules}
    if len(null_positions) != 1:
        return False
    for rule in rules:
        ref = rule["column"]
        family, _ = _ref_family(ref)
        raw = _ref_raw_type(ref)
        if family == "string" and raw == "object":
            continue
        if family not in {"integer", "float", "boolean", "datetime", "duration", "string"}:
            return False
        if _is_exotic_raw(raw):
            return False
        if family == "float" and raw not in {"float32", "float64", "Float32", "Float64"}:
            return False
    return True


def _compile_sort_rows(
    script: GeneratedScript,
    rules: Sequence[Mapping[str, Any]],
    *,
    positional: bool,
) -> list[str]:
    if _can_use_native_sort(rules, positional=positional):
        cols = [bound_column_name(rule["column"], "sortRows") for rule in rules]
        ascending = [rule.get("direction", "asc") == "asc" for rule in rules]
        na_position = rules[0].get("nulls", "last")
        by_arg = repr(cols[0]) if len(cols) == 1 else repr(cols)
        asc_arg = repr(ascending[0]) if len(ascending) == 1 else repr(ascending)
        has_text = any(_ref_family(rule["column"])[0] == "string" for rule in rules)
        if has_text:
            _add_text_sort_key_helper(script)
            return [
                (
                    f"df = df.sort_values(by={by_arg}, ascending={asc_arg}, "
                    f"na_position={na_position!r}, kind='mergesort', key=text_sort_key)"
                )
            ]
        return [f"df = df.sort_values(by={by_arg}, ascending={asc_arg}, na_position={na_position!r}, kind='mergesort')"]

    _add_sort_order_helper(script)
    _add_take_rows_helper(script)
    lines: list[str] = []
    for rule in reversed(rules):
        expr = _series_expr(rule["column"], "sortRows", positional=positional)
        asc = rule.get("direction", "asc") == "asc"
        nulls = rule.get("nulls", "last")
        lines.append(f"df = take_rows(df, sort_order({expr}, {asc!r}, {nulls!r}))")
    return lines


# ---------------------------------------------------------------------------
# Filter Rows & Conditional Column
# ---------------------------------------------------------------------------


def _format_typed_literal(
    script: GeneratedScript,
    value: Any,
    column_type: str,
    time_zone: Any = _UNSET_TZ,
    series_var: str = "series",
) -> str:
    if isinstance(value, tuple) and len(value) == 3 and value[0] == "__exact_or_float__":
        script.add_import("import pandas as pd")
        return f"({value[1]!r} if pd.api.types.is_object_dtype({series_var}.dtype) else {value[2]!r})"
    if isinstance(value, bool):
        return repr(value)
    if isinstance(value, int):
        return repr(value)
    if isinstance(value, float):
        if math.isnan(value):
            return "float('nan')"
        if math.isinf(value):
            return "float('inf')" if value > 0 else "float('-inf')"
        return repr(value)
    if isinstance(value, Decimal):
        script.add_import("from decimal import Decimal")
        return f"Decimal({str(value)!r})"
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            script.add_import("import pandas as pd")
            return f"pd.Timestamp({value.isoformat()!r})"
        if isinstance(time_zone, str):
            script.add_import("import pandas as pd")
            return f"pd.Timestamp({value.isoformat()!r}, tz={time_zone!r})"
        script.add_import("from datetime import datetime")
        return (
            f"datetime({value.year}, {value.month}, {value.day}, "
            f"{value.hour}, {value.minute}, {value.second}, {value.microsecond})"
        )
    if isinstance(value, date):
        script.add_import("from datetime import date")
        return f"date({value.year}, {value.month}, {value.day})"
    if isinstance(value, timedelta):
        script.add_import("from datetime import timedelta")
        return f"timedelta(days={value.days}, seconds={value.seconds}, microseconds={value.microseconds})"
    return repr(value)


def _predicate_spec(predicate: Mapping[str, Any], column_type: str | None) -> dict[str, Any]:
    operator = validate_view_predicate_operator(column_type, predicate.get("operator"))
    missing = operator in {"isNull", "isNotNull", "isNaN", "isNotNaN"}
    values: list[Any] = [] if missing else [predicate.get("value")]
    if operator == "between":
        values.append(predicate.get("secondValue"))
    method = {
        "equals": "eq",
        "notEquals": "ne",
        "startsWith": "startswith",
        "endsWith": "endswith",
        "gte": "ge",
        "lte": "le",
    }.get(operator, operator)
    if missing:
        method = "null" if operator.endswith("Null") else "nan"
    return {
        "method": method,
        "values": values,
        "negated": operator in {"isNotNull", "isNotNaN"},
        "excludes_missing": not missing,
        "coerce": not missing and method not in {"contains", "startswith", "endswith"},
    }


def _filter_specs(column_filter: Mapping[str, Any], column_type: str | None) -> list[dict[str, Any]]:
    specs: list[dict[str, Any]] = []
    value_filter = column_filter.get("valueFilter")
    if value_filter and (
        value_filter.get("selectedValues") or value_filter.get("includeNulls") or value_filter.get("includeNaN")
    ):
        specs.append(
            {
                "method": "isin",
                "values": list(value_filter.get("selectedValues") or []),
                "include_nulls": bool(value_filter.get("includeNulls", False)),
                "include_nan": bool(value_filter.get("includeNaN", False)),
                "negated": False,
                "excludes_missing": False,
                "coerce": True,
            }
        )
    for predicate in column_filter.get("predicates", []):
        specs.append(_predicate_spec(predicate, column_type))
    return specs


def _is_clean_filter_raw(family: str, raw_type: str | None) -> bool:
    if raw_type is None:
        return False
    if family == "string" and raw_type == "object":
        return True
    if _is_exotic_raw(raw_type):
        return False
    return family in {"boolean", "string", "integer", "float"}


def _compile_condition_expr(
    script: GeneratedScript,
    series_var: str,
    spec: Mapping[str, Any],
    column_type: str,
    raw_type: str | None,
    time_zone: Any,
    duration_keys_var: str | None,
) -> str:
    method = spec["method"]
    coerced_values: list[Any] = []
    requires_object_float = False
    if spec.get("coerce"):
        for raw_value in spec["values"]:
            if column_type == "float" and raw_type is None:
                try:
                    coerced_float = coerce_typed_view_value(raw_value, column_type, preserve_float_integers=False)
                except EngineError:
                    try:
                        coerced = coerce_typed_view_value(raw_value, column_type, preserve_float_integers=True)
                        requires_object_float = True
                    except EngineError as error:
                        _add_invalid_filter_value_helper(script)
                        return f"invalid_filter_value({str(error)!r})"
                    coerced_values.append(coerced)
                    continue
                coerced_exact = coerce_typed_view_value(raw_value, column_type, preserve_float_integers=True)
                if (
                    isinstance(coerced_exact, int)
                    and not isinstance(coerced_exact, bool)
                    and coerced_exact != coerced_float
                ):
                    coerced_values.append(("__exact_or_float__", coerced_exact, coerced_float))
                else:
                    coerced_values.append(coerced_float)
            else:
                try:
                    coerced = coerce_typed_view_value(
                        raw_value,
                        column_type,
                        preserve_float_integers=(column_type == "float" and raw_type == "object"),
                    )
                except EngineError as error:
                    _add_invalid_filter_value_helper(script)
                    return f"invalid_filter_value({str(error)!r})"
                coerced_values.append(coerced)
    else:
        coerced_values = list(spec["values"])

    if requires_object_float:
        _add_require_object_float_helper(script)
        series_var = f"require_object_float({series_var})"

    clean_simple = _is_clean_filter_raw(column_type, raw_type)

    def null_expr() -> str:
        if clean_simple and column_type in {"boolean", "string", "integer"}:
            return f"{series_var}.isna()"
        _add_scalar_mask_helpers(script)
        return f"scalar_mask({series_var}, is_null_value)"

    def nan_expr() -> str:
        if clean_simple and column_type in {"boolean", "string", "integer"}:
            script.add_import("import pandas as pd")
            return f"pd.Series(False, index={series_var}.index, dtype=bool)"
        _add_scalar_mask_helpers(script)
        return f"scalar_mask({series_var}, is_nan_value)"

    def missing_expr() -> str:
        if clean_simple:
            return f"{series_var}.isna()"
        _add_scalar_mask_helpers(script)
        return f"(scalar_mask({series_var}, is_null_value) | scalar_mask({series_var}, is_nan_value))"

    if method == "null":
        expr = null_expr()
        return f"~({expr})" if spec["negated"] else expr

    if method == "nan":
        expr = nan_expr()
        return f"~({expr})" if spec["negated"] else expr

    if method == "contains":
        needle = str(coerced_values[0]).translate(_ASCII_TO_LOWER)
        text_expr = (
            f"{series_var}.astype('string')"
            if clean_simple and column_type == "string"
            else f"{series_var}.astype(str)"
        )
        expr = (
            f"{text_expr}.str.translate(str.maketrans({_ASCII_UPPER!r}, {_ASCII_LOWER!r}))"
            f".str.contains({needle!r}, na=False, regex=False)"
        )
        if spec["negated"]:
            expr = f"~({expr})"
        if spec["excludes_missing"]:
            expr = f"({expr}) & ~{missing_expr()}"
        return expr

    if method in {"startswith", "endswith"}:
        needle = str(coerced_values[0])
        text_expr = (
            f"{series_var}.astype('string')"
            if clean_simple and column_type == "string"
            else f"{series_var}.astype(str)"
        )
        expr = f"{text_expr}.str.{method}({needle!r}, na=False)"
        if spec["excludes_missing"]:
            expr = f"({expr}) & ~{missing_expr()}"
        return expr

    if method == "isin":
        parts: list[str] = []
        if coerced_values:
            parts.append(
                _compile_value_comparison(
                    script, series_var, "isin", coerced_values, column_type, raw_type, time_zone, duration_keys_var
                )
            )
        if spec.get("include_nulls"):
            parts.append(null_expr())
        if spec.get("include_nan"):
            parts.append(nan_expr())
        if not parts:
            script.add_import("import pandas as pd")
            expr = f"pd.Series(False, index={series_var}.index, dtype=bool)"
        else:
            expr = "(" + " | ".join(parts) + ")" if len(parts) > 1 else parts[0]
        if spec["negated"]:
            expr = f"~({expr})"
        return expr

    expr = _compile_value_comparison(
        script, series_var, method, coerced_values, column_type, raw_type, time_zone, duration_keys_var
    )
    if spec["negated"]:
        expr = f"~({expr})"
    if spec["excludes_missing"]:
        expr = f"({expr}) & ~{missing_expr()}"
    return expr


def _compile_value_comparison(
    script: GeneratedScript,
    series_var: str,
    method: str,
    values: Sequence[Any],
    column_type: str,
    raw_type: str | None,
    time_zone: Any,
    duration_keys_var: str | None,
) -> str:
    formatted = [_format_typed_literal(script, value, column_type, time_zone, series_var) for value in values]
    clean_simple = _is_clean_filter_raw(column_type, raw_type)

    if clean_simple and column_type == "boolean":
        if method == "isin":
            return f"{series_var}.isin([{', '.join(formatted)}]).fillna(False)"
        return f"{series_var}.{method}({formatted[0]}).fillna(False)"

    if clean_simple and column_type == "string" and all(isinstance(v, str) for v in values):
        if raw_type == "object":
            _add_text_values_helper(script)
            if method == "isin":
                return f"text_values({series_var}).isin([{', '.join(formatted)}]).fillna(False)"
            if method in {"eq", "ne"}:
                return f"text_values({series_var}).{method}({formatted[0]}).fillna(False)"
        text_expr = f"{series_var}.astype('string')"
        if method == "between":
            return f"({text_expr}.ge({formatted[0]}) & {text_expr}.le({formatted[1]})).fillna(False)"
        if method == "isin":
            return f"{text_expr}.isin([{', '.join(formatted)}]).fillna(False)"
        return f"{text_expr}.{method}({formatted[0]}).fillna(False)"

    if column_type == "integer":
        if clean_simple and all(isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 127 for v in values):
            if method == "between":
                return f"({series_var}.ge({formatted[0]}) & {series_var}.le({formatted[1]})).fillna(False)"
            if method == "isin":
                return f"{series_var}.isin([{', '.join(formatted)}]).fillna(False)"
            return f"{series_var}.{method}({formatted[0]}).fillna(False)"
        _add_compare_integer_helper(script)
        return f"compare_integer({series_var}, {method!r}, [{', '.join(formatted)}])"

    if (
        clean_simple
        and column_type == "float"
        and all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)) for v in values)
    ):
        if method == "between":
            return f"({series_var}.ge({formatted[0]}) & {series_var}.le({formatted[1]})).fillna(False)"
        if method == "isin":
            return f"{series_var}.isin([{', '.join(formatted)}]).fillna(False)"
        return f"{series_var}.{method}({formatted[0]}).fillna(False)"

    _add_compare_values_helper(script)
    dur_arg = f", {duration_keys_var}" if duration_keys_var else ""
    return f"compare_values({series_var}, {method!r}, [{', '.join(formatted)}]{dur_arg})"


def _compile_filter_rows(
    script: GeneratedScript,
    model: Mapping[str, Any],
    index: int,
    *,
    positional: bool,
) -> list[str]:
    lines: list[str] = []
    filters = model.get("filters", [])
    if positional and filters:
        _add_semantic_type_helper(script)
        for column_filter in filters:
            expr = _series_expr(column_filter["column"], "filterRows", positional=True)
            lines.extend(
                [
                    f"if column_semantic_type({expr}) != {column_filter.get('type')!r}:",
                    "    raise ValueError('Filter Rows input type no longer matches its declared type.')",
                ]
            )

    column_masks: list[str] = []
    for col_index, column_filter in enumerate(filters):
        ref = column_filter["column"]
        column_type = str(column_filter.get("type") or _ref_family(ref)[0] or "string")
        _, tz = _ref_family(ref)
        raw_type = _ref_raw_type(ref)
        specs = _filter_specs(column_filter, column_type)
        if not specs:
            continue
        series_var = f"series_{col_index}" if len(filters) > 1 else "series"
        raw_expr = _series_expr(ref, "filterRows", positional=positional)
        if _is_exotic_raw(raw_type) and not (column_type == "string" and raw_type == "object") or positional:
            _add_scalar_values_helper(script)
            lines.append(f"{series_var} = scalar_values({raw_expr})")
        else:
            lines.append(f"{series_var} = {raw_expr}")
        duration_keys_var = None
        if column_type == "duration" and any(s.get("coerce") and s.get("values") for s in specs):
            _add_duration_keys_helper(script)
            duration_keys_var = f"duration_key_{col_index}" if len(filters) > 1 else "duration_key"
            lines.append(f"{duration_keys_var} = duration_keys({series_var}, {_NUMPY_DURATION_SECONDS!r})")
        conds = [
            _compile_condition_expr(script, series_var, spec, column_type, raw_type, tz, duration_keys_var)
            for spec in specs
        ]
        op = " | " if column_filter.get("logic") == "or" else " & "
        mask_expr = op.join(f"({c})" if len(conds) > 1 else c for c in conds)
        if len(filters) == 1:
            lines.append(f"mask = ({mask_expr}).fillna(False)")
            column_masks.append("mask")
        else:
            mask_var = f"mask_{col_index}"
            lines.append(f"{mask_var} = ({mask_expr}).fillna(False)")
            column_masks.append(mask_var)

    if column_masks:
        script.add_import("import numpy as np")
        if len(column_masks) == 1:
            combined = column_masks[0]
        else:
            op = " | " if model.get("logic") == "or" else " & "
            lines.append(f"mask = {op.join(column_masks)}")
            combined = "mask"
        uses_exotic = (
            positional
            or any(
                _is_exotic_raw(_ref_raw_type(f["column"]))
                and not (f.get("type") == "string" and _ref_raw_type(f["column"]) == "object")
                for f in filters
            )
            or any(_is_exotic_raw(_ref_raw_type(r["column"])) for r in model.get("sort", []))
        )
        if uses_exotic:
            _add_take_rows_helper(script)
            lines.append(f"df = take_rows(df, np.flatnonzero({combined}.fillna(False).to_numpy(dtype=bool)))")
        else:
            lines.append(f"df = df.iloc[np.flatnonzero({combined}.fillna(False).to_numpy(dtype=bool))].copy()")

    rules = model.get("sort", [])
    if rules:
        lines.extend(_compile_sort_rows(script, rules, positional=positional))
    return lines


def _compile_conditional_column(
    script: GeneratedScript,
    params: Mapping[str, Any],
    index: int,
    *,
    positional: bool,
) -> list[str]:
    script.add_import("import pandas as pd")
    ref = params["column"]
    column_type = str(params["columnType"])
    _, tz = _ref_family(ref)
    raw_type = _ref_raw_type(ref)
    raw_expr = _series_expr(ref, "conditionalColumn", positional=positional)
    spec = _predicate_spec(params["predicate"], column_type)

    lines: list[str] = []
    if positional:
        _add_semantic_type_helper(script)
        lines.extend(
            [
                f"if column_semantic_type({raw_expr}) != {column_type!r}:",
                "    raise ValueError('Conditional column input type no longer matches its declared type.')",
            ]
        )
    if _is_exotic_raw(raw_type) or positional:
        _add_scalar_values_helper(script)
        lines.append(f"series = scalar_values({raw_expr})")
    else:
        lines.append(f"series = {raw_expr}")

    duration_keys_var = None
    if column_type == "duration" and spec.get("coerce") and spec.get("values"):
        _add_duration_keys_helper(script)
        duration_keys_var = "duration_key"
        lines.append(f"duration_key = duration_keys(series, {_NUMPY_DURATION_SECONDS!r})")

    cond_expr = _compile_condition_expr(script, "series", spec, column_type, raw_type, tz, duration_keys_var)
    dtype = "string" if params["resultType"] == "string" else "boolean"
    target = str(params["newColumn"])
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)
    lines.extend(prefix_lines)
    lines.extend(
        [
            f"matched = ({cond_expr}).fillna(False).to_numpy(dtype=bool)",
            f"result = pd.Series({params['falseValue']!r}, index=df.index, dtype={dtype!r})",
            f"result.iloc[matched] = {params['trueValue']!r}",
        ]
    )
    if spec["excludes_missing"]:
        if _is_clean_filter_raw(column_type, raw_type):
            lines.append(f"result.iloc[series.isna().fillna(False).to_numpy(dtype=bool)] = {params['missingValue']!r}")
        else:
            _add_scalar_mask_helpers(script)
            lines.append(
                "result.iloc[(scalar_mask(series, is_null_value) | "
                f"scalar_mask(series, is_nan_value)).to_numpy(dtype=bool)] = {params['missingValue']!r}"
            )
    lines.append(f"df[{name_expr}] = result.array")
    return lines


# ---------------------------------------------------------------------------
# Fill Missing Values
# ---------------------------------------------------------------------------


def _compile_fill_missing(
    script: GeneratedScript,
    params: Mapping[str, Any],
    index: int,
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    replacement = params["replacement"]
    rep_kind = str(replacement.get("kind"))

    if rep_kind == "fallbackColumns":
        _add_fill_fallback_helper(script)
        target_expr = _series_expr(ref, "fillMissingValues", positional=positional)
        fallbacks = [_series_expr(col, "fillMissingValues", positional=positional) for col in replacement["columns"]]
        return [
            _assign_in_place(
                ref,
                "fillMissingValues",
                f"fill_from_columns({target_expr}, [{', '.join(fallbacks)}])",
                positional=positional,
            )
        ]

    if rep_kind == "directional":
        _add_fill_directional_helper(script)
        if positional:
            pos = bound_column_position(ref, "fillMissingValues")
            order_rules = [
                (bound_column_position(r["column"], "fillMissingValues"), r["direction"] == "asc", r["nulls"])
                for r in replacement["orderBy"]
            ]
            return [
                f"df.isetitem({pos}, fill_directional(df, {pos}, {order_rules!r}, "
                f"{replacement['direction']!r}, {replacement.get('maxGap')!r}))"
            ]
        col_name = bound_column_name(ref, "fillMissingValues")
        order_names = [
            (bound_column_name(r["column"], "fillMissingValues"), r["direction"] == "asc", r["nulls"])
            for r in replacement["orderBy"]
        ]
        return [
            f"order_rules = [(df.columns.get_loc(col), asc, nulls) for col, asc, nulls in {order_names!r}]",
            f"df[{col_name!r}] = fill_directional(df, df.columns.get_loc({col_name!r}), "
            f"order_rules, {replacement['direction']!r}, {replacement.get('maxGap')!r})",
        ]

    if rep_kind == "groupedStatistic":
        _add_fill_grouped_helper(script)
        if positional:
            pos = bound_column_position(ref, "fillMissingValues")
            key_positions = [bound_column_position(key, "fillMissingValues") for key in replacement["keys"]]
            return [
                f"df.isetitem({pos}, fill_grouped_statistic(df, {pos}, "
                f"{key_positions!r}, {replacement['statistic']!r}))"
            ]
        col_name = bound_column_name(ref, "fillMissingValues")
        key_names = [bound_column_name(key, "fillMissingValues") for key in replacement["keys"]]
        return [
            f"key_positions = [df.columns.get_loc(col) for col in {key_names!r}]",
            f"df[{col_name!r}] = fill_grouped_statistic(df, df.columns.get_loc({col_name!r}), "
            f"key_positions, {replacement['statistic']!r})",
        ]

    if rep_kind == "linearInterpolation":
        _add_fill_linear_helper(script)
        if positional:
            pos = bound_column_position(ref, "fillMissingValues")
            coord_pos = bound_column_position(replacement["coordinate"], "fillMissingValues")
            return [
                f"df.isetitem({pos}, fill_linear_interpolation(df, {pos}, {coord_pos}, {replacement.get('maxGap')!r}))"
            ]
        col_name = bound_column_name(ref, "fillMissingValues")
        coord_name = bound_column_name(replacement["coordinate"], "fillMissingValues")
        return [
            f"df[{col_name!r}] = fill_linear_interpolation(df, df.columns.get_loc({col_name!r}), "
            f"df.columns.get_loc({coord_name!r}), {replacement.get('maxGap')!r})"
        ]

    # Value / mean / median / mostFrequent
    family, _ = _ref_family(ref)
    raw = _ref_raw_type(ref)
    target_expr = _series_expr(ref, "fillMissingValues", positional=positional)

    if rep_kind not in {"mean", "median", "mostFrequent"}:
        value_expr = generated_fill_replacement_expression(replacement)
        if "Decimal(" in value_expr:
            script.add_import("from decimal import Decimal")
        if "datetime(" in value_expr:
            script.add_import("from datetime import datetime")
        elif "date(" in value_expr:
            script.add_import("from datetime import date")

        if (
            not positional
            and family == "string"
            and rep_kind == "string"
            and raw is not None
            and not _is_arrow_dict_raw(raw)
            and raw != "category"
            and not raw.startswith("extension<")
        ):
            _add_fill_text_helper(script)
            return [f"df[{bound_column_name(ref, 'fillMissingValues')!r}] = fill_text({target_expr}, {value_expr})"]

        if (
            not positional
            and family == "integer"
            and rep_kind == "integer"
            and not _is_exotic_raw(raw)
            and isinstance(replacement.get("value"), (int, str))
            and not isinstance(replacement.get("value"), bool)
            and 0 <= int(replacement["value"]) <= 127
        ):
            return [f"df[{bound_column_name(ref, 'fillMissingValues')!r}] = {target_expr}.fillna({value_expr})"]

        if not positional and family == "float" and rep_kind in {"number", "integer"} and not _is_exotic_raw(raw):
            return [f"df[{bound_column_name(ref, 'fillMissingValues')!r}] = {target_expr}.fillna({value_expr})"]

        if not positional and family == "boolean" and rep_kind == "boolean" and raw in {"bool", "boolean"}:
            return [f"df[{bound_column_name(ref, 'fillMissingValues')!r}] = {target_expr}.fillna({value_expr})"]

        _add_fill_value_helper(script)
        return [
            _assign_in_place(
                ref,
                "fillMissingValues",
                f"fill_missing_value({target_expr}, {{'kind': {rep_kind!r}, 'value': {value_expr}}})",
                positional=positional,
            )
        ]

    _add_fill_value_helper(script, include_statistics=True)
    return [
        _assign_in_place(
            ref,
            "fillMissingValues",
            f"fill_missing_value({target_expr}, {{'kind': {rep_kind!r}}})",
            positional=positional,
        )
    ]


# ---------------------------------------------------------------------------
# Drop / Mark Duplicates
# ---------------------------------------------------------------------------


def _can_use_native_duplicates(cols: Sequence[Mapping[str, Any]] | None, *, positional: bool) -> bool:
    if positional or not cols:
        return False
    for col in cols:
        family, _ = _ref_family(col)
        raw = _ref_raw_type(col)
        if family == "string" and raw == "object":
            continue
        if family == "float" and raw in {"float32", "float64", "Float32", "Float64"}:
            continue
        if family not in {"integer", "boolean", "string", "datetime", "duration"}:
            return False
        if _is_exotic_raw(raw):
            return False
    return True


def _compile_duplicates(
    script: GeneratedScript,
    kind: str,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    keep_param = params.get("keep", "first")
    keep = False if kind == "markDuplicates" or keep_param == "none" else keep_param
    cols = params.get("columns")

    if _can_use_native_duplicates(cols, positional=positional):
        names = [bound_column_name(col, kind) for col in cols or []]
        has_obj_text = any(_ref_family(col)[0] == "string" and _ref_raw_type(col) == "object" for col in cols or [])
        if has_obj_text:
            _add_text_key_helper(script)
            script.add_import("import pandas as pd")
            key_cols = ", ".join(f"text_key(df[{name!r}])" for name in names)
            dup_expr = f"pd.concat([{key_cols}], axis=1, ignore_index=True).duplicated(keep={keep!r})"
        else:
            dup_expr = f"df.duplicated(subset={names!r}, keep={keep!r})"
        if kind == "markDuplicates":
            target = str(params["newColumn"])
            prefix_lines, name_expr = _long_output_guard(target, positional=positional)
            return [*prefix_lines, f"df[{name_expr}] = {dup_expr}.to_numpy(dtype=bool)"]
        return [f"df = df.loc[~{dup_expr}].copy()"]

    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    _add_row_key_helper(script)
    if cols:
        exprs = [_series_expr(col, kind, positional=positional) for col in cols]
        key_expr = f"[{', '.join(f'row_key({expr})' for expr in exprs)}]"
    else:
        key_expr = "[row_key(df.iloc[:, position]) for position in range(df.shape[1])]"

    lines = [
        f"keys = pd.concat({key_expr}, axis=1, ignore_index=True)",
        f"duplicated = keys.duplicated(keep={keep!r})",
    ]
    if kind == "markDuplicates":
        target = str(params["newColumn"])
        prefix_lines, name_expr = _long_output_guard(target, positional=positional)
        lines = [*prefix_lines, *lines]
        if positional:
            lines.append(
                f"df = pd.concat([df, pd.Series(duplicated.to_numpy(dtype=bool), "
                f"index=df.index, name={name_expr})], axis=1)"
            )
        else:
            lines.append(f"df[{name_expr}] = duplicated.to_numpy(dtype=bool)")
    else:
        _add_take_rows_helper(script)
        lines.append("df = take_rows(df, np.flatnonzero((~duplicated).to_numpy(dtype=bool)))")
    return lines


# ---------------------------------------------------------------------------
# Cast Column
# ---------------------------------------------------------------------------


def _compile_cast_column(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    dtype = str(params["dtype"])
    raw_expr = _series_expr(ref, "castColumn", positional=positional)

    if "inputFormat" in params:
        _add_parse_datetime_format_helper(script)
        expr = f"parse_datetime_format({raw_expr}, {params['inputFormat']!r})"
        return [_assign_in_place(ref, "castColumn", expr, positional=positional)]

    if dtype == "string":
        if _ref_family(ref)[0] == "duration":
            _add_duration_to_text_helper(script)
            return [_assign_in_place(ref, "castColumn", f"duration_to_text({raw_expr})", positional=positional)]
        expr = _string_series_expr(script, ref, "castColumn", positional=positional)
        return [_assign_in_place(ref, "castColumn", expr, positional=positional)]

    if dtype in {"date", "datetime"}:
        _add_datetime_result_helper(script)
        _add_scalar_values_helper(script)
        expr = f"datetime_result(scalar_values({raw_expr}), {dtype!r})"
        return [_assign_in_place(ref, "castColumn", expr, positional=positional)]

    _add_cast_values_helper(script)
    raw = _ref_raw_type(ref)
    if not positional and not _is_exotic_raw(raw):
        arg = raw_expr
    else:
        _add_scalar_values_helper(script)
        arg = f"scalar_values({raw_expr})"
    return [_assign_in_place(ref, "castColumn", f"cast_values({arg}, {dtype!r})", positional=positional)]


# ---------------------------------------------------------------------------
# Formula
# ---------------------------------------------------------------------------


def _compile_formula(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    left_ref = params["leftColumn"]
    right_ref = params.get("rightColumn")
    operator = str(params["operator"])
    target = str(params["newColumn"])
    left_family, _ = _ref_family(left_ref)
    left_raw = _ref_raw_type(left_ref)
    right_family, _ = _ref_family(right_ref) if right_ref else (None, _UNSET_TZ)
    right_raw = _ref_raw_type(right_ref) if right_ref else None

    prefix_lines, name_expr = _long_output_guard(target, positional=positional)

    left_expr = _series_expr(left_ref, "formula", positional=positional)
    if _is_arrow_dict_raw(left_raw) or positional:
        _add_decode_dictionary_helper(script)
        left_expr = f"decode_dictionary({left_expr})"

    if right_ref is not None:
        right_expr = _series_expr(right_ref, "formula", positional=positional)
        if _is_arrow_dict_raw(right_raw) or positional:
            _add_decode_dictionary_helper(script)
            right_expr = f"decode_dictionary({right_expr})"
    else:
        scalar = formula_scalar_value(params["value"])
        right_expr = repr(scalar)

    if operator == "modulo":
        _add_modulo_helper(script)
        if positional:
            script.add_import("import pandas as pd")
        return [
            *prefix_lines,
            _assign_new_column(
                target, f"modulo_values({left_expr}, {right_expr})", positional=positional, name_expr=name_expr
            ),
        ]

    is_plain_float_left = left_family == "float" and not _is_exotic_raw(left_raw)
    is_plain_int_left = left_family == "integer" and not _is_exotic_raw(left_raw)
    is_plain_float_right = (right_ref is not None and right_family == "float" and not _is_exotic_raw(right_raw)) or (
        right_ref is None and isinstance(formula_scalar_value(params["value"]), float)
    )
    is_plain_int_right = (right_ref is not None and right_family == "integer" and not _is_exotic_raw(right_raw)) or (
        right_ref is None
        and isinstance(formula_scalar_value(params["value"]), int)
        and not isinstance(formula_scalar_value(params["value"]), bool)
    )
    if (
        not positional
        and operator in {"add", "subtract", "multiply", "divide"}
        and (
            (is_plain_float_left and (is_plain_float_right or is_plain_int_right))
            or (is_plain_int_left and is_plain_float_right)
        )
    ):
        symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/"}[operator]
        return [*prefix_lines, f"df[{name_expr}] = {left_expr} {symbol} {right_expr}"]

    _add_formula_result_helper(script)
    if positional:
        script.add_import("import pandas as pd")
    return [
        *prefix_lines,
        _assign_new_column(
            target,
            f"formula_result({left_expr}, {right_expr}, {operator!r})",
            positional=positional,
            name_expr=name_expr,
        ),
    ]


# ---------------------------------------------------------------------------
# Text Operations
# ---------------------------------------------------------------------------


def _compile_text_op(
    script: GeneratedScript,
    kind: str,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    column = bound_column_name(ref, kind)
    target = params.get("newColumn")
    in_place = target is None or target == column
    text_expr = _string_series_expr(script, ref, kind, positional=positional)

    if kind == "findReplace":
        expr = (
            f"{text_expr}.str.replace({params['find']!r}, {params['replacement']!r}, "
            f"regex={params.get('regex', False)!r})"
        )
    elif kind == "stripText":
        expr = f"{text_expr}.str.strip({params.get('characters') or DEFAULT_STRIP_CHARACTERS!r})"
    elif kind == "splitText":
        idx = int(params["index"])
        if idx < 2**30:
            expr = f"{text_expr}.str.split({params['delimiter']!r}, n={idx + 1}, regex=False).str.get({idx})"
        else:
            script.add_import("import numpy as np")
            expr = (
                f"{text_expr}.str.split({params['delimiter']!r}, "
                f"n=min({idx!r} + 1, np.iinfo(np.intp).max), regex=False).str.get({idx!r})"
            )
    else:
        method = {"capitalizeText": "capitalize", "lowerText": "lower", "upperText": "upper"}[kind]
        expr = f"{text_expr}.map(str.{method}, na_action='ignore')"

    if in_place:
        return [_assign_in_place(ref, kind, expr, positional=positional)]
    prefix_lines, name_expr = _long_output_guard(str(target), positional=positional)
    if positional:
        script.add_import("import pandas as pd")
    return [*prefix_lines, _assign_new_column(str(target), expr, positional=positional, name_expr=name_expr)]


def _compile_text_length(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    target = str(params["newColumn"])
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)
    text_expr = _string_series_expr(script, ref, "textLength", positional=positional)
    expr = f"{text_expr}.str.len()"
    if positional:
        script.add_import("import pandas as pd")
    return [*prefix_lines, _assign_new_column(target, expr, positional=positional, name_expr=name_expr)]


def _compile_split_text_columns(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    script.add_import("from collections import Counter")
    script.add_import("import pandas as pd")
    ref = params["column"]
    names = list(params["newColumns"])
    text_expr = _string_series_expr(script, ref, "splitTextColumns", positional=positional)
    lines = [
        f"output_names = {names!r}",
        f"if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in output_names):",
        (
            "    raise ValueError(\"Splitting text into columns would create Open Wrangler's "
            'reserved private row-identity column.")'
        ),
        (
            "collisions = sorted((set(map(str, df.columns)) & set(output_names)) | {name for name, count in "
            "Counter(output_names).items() if count > 1})"
        ),
        "if collisions:",
        (
            "    raise ValueError('Splitting text into columns would create duplicate column names: ' + ', "
            "'.join(collisions))"
        ),
        f"parts = {text_expr}.str.split({params['delimiter']!r}, n={len(names)}, regex=False)",
    ]
    if positional:
        lines.append(
            "df = pd.concat([df, pd.concat([parts.str.get(item).rename(name) for item, name in "
            "enumerate(output_names)], axis=1)], axis=1)"
        )
    else:
        lines.extend(
            [
                "for item, name in enumerate(output_names):",
                "    df[name] = parts.str.get(item)",
            ]
        )
    return lines


def _compile_extract_regex_group(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    portable_regex_contract(params["pattern"], params["group"])
    ref = params["column"]
    output = str(params["newColumn"])
    wrapped_pattern = f"({params['pattern']})"
    text_expr = _string_series_expr(script, ref, "extractRegexGroup", positional=positional)
    lines = [
        f"output_name = {output!r}",
        (
            "if (not output_name or '\\0' in output_name or '\\r' in output_name or '\\n' in output_name or "
            "any(0xD800 <= ord(char) <= 0xDFFF for char in output_name) or len(output_name.encode('utf-8')) > 1024):"
        ),
        "    raise ValueError('Regex extraction output name must be bounded single-line Unicode scalar text.')",
        f"if output_name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}):",
        '    raise ValueError("Regex extraction would create Open Wrangler\'s reserved private row-identity column.")',
        "if output_name in set(map(str, df.columns)):",
        "    raise ValueError('Regex extraction would create a duplicate column name: ' + output_name)",
        f"source = {text_expr}",
        (
            f"if ((source.str.len() > {MAX_PORTABLE_REGEX_TEXT_CODE_POINTS}) | "
            f"(source.str.encode('utf-8').str.len() > {MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES}))"
            ".fillna(False).any():"
        ),
        f"    raise ValueError({PORTABLE_REGEX_TEXT_LIMIT_MESSAGE!r})",
    ]
    extract_expr = f"source.str.extract({wrapped_pattern!r}, expand=True).iloc[:, {params['group']}]"
    if positional:
        script.add_import("import pandas as pd")
    lines.append(_assign_new_column(output, extract_expr, positional=positional, name_expr="output_name"))
    return lines


# ---------------------------------------------------------------------------
# One-Hot Encode & Multi-Label Binarize
# ---------------------------------------------------------------------------


def _compile_one_hot_encode(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    script.add_import("from collections import Counter")
    script.add_import("import pandas as pd")
    refs = params["columns"]
    has_duration = any(_ref_family(col)[0] in {None, "duration"} for col in refs)
    needs_scalar = positional or any(
        _is_exotic_raw(_ref_raw_type(col)) and not (_ref_family(col)[0] == "string" and _ref_raw_type(col) == "object")
        for col in refs
    )
    if has_duration:
        _add_one_hot_duration_label_helper(script)
    _add_one_hot_encode_helper(script, use_scalar_values=needs_scalar)
    if positional:
        targets: Any = [
            (bound_column_position(col, "oneHotEncode"), bound_column_name(col, "oneHotEncode")) for col in refs
        ]
    else:
        targets = [bound_column_name(col, "oneHotEncode") for col in refs]
    label_arg = ", label_fn=one_hot_label" if has_duration else ""
    return [
        (
            f"df = one_hot_encode(df, {targets!r}, {params.get('prefixSeparator', '_')!r}, "
            f"{params.get('dropOriginal', True)!r}, positional={positional!r}{label_arg})"
        )
    ]


def _compile_multi_label_binarize(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    script.add_import("from collections import Counter")
    script.add_import("import pandas as pd")
    ref = params["column"]
    needs_string_values = positional or (
        _is_exotic_raw(_ref_raw_type(ref)) and not (_ref_family(ref)[0] == "string" and _ref_raw_type(ref) == "object")
    )
    _add_multi_label_binarize_helper(script, use_string_values=needs_string_values)
    column = bound_column_name(ref, "multiLabelBinarize")
    prefix = params.get("prefix", f"{column}_")
    drop_original = bool(params.get("dropOriginal", False))
    if positional:
        pos = bound_column_position(ref, "multiLabelBinarize")
        return [
            (
                f"df = multi_label_binarize(df, df.iloc[:, {pos}], {params['delimiter']!r}, "
                f"{prefix!r}, {pos if drop_original else None!r})"
            )
        ]
    return [
        (
            f"df = multi_label_binarize(df, df[{column!r}], {params['delimiter']!r}, "
            f"{prefix!r}, {column if drop_original else None!r})"
        )
    ]


# ---------------------------------------------------------------------------
# Numeric Ops: Dense Rank, Min-Max Scale, Round, Floor, Ceil
# ---------------------------------------------------------------------------


def _compile_dense_rank(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    target = str(params["newColumn"])
    direction = str(params["direction"])
    family, _ = _ref_family(ref)
    raw = _ref_raw_type(ref)
    raw_expr = _series_expr(ref, "denseRank", positional=positional)
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)

    if not positional and (
        (family == "integer" and not _is_exotic_raw(raw))
        or (family == "float" and raw in {"float32", "float64", "Float32", "Float64"})
    ):
        script.add_import("import pandas as pd")
        return [
            *prefix_lines,
            "ranks = pd.Series(pd.NA, index=df.index, dtype='Int64')",
            f"present = {raw_expr}.notna().to_numpy(dtype=bool)",
            (
                f"ranks.iloc[present] = {raw_expr}.iloc[present].rank(method='dense', "
                f"ascending={direction == 'asc'!r}).astype('Int64').array"
            ),
            f"df[{name_expr}] = ranks",
        ]

    _add_dense_rank_helper(script)
    if positional:
        script.add_import("import pandas as pd")
    return [
        *prefix_lines,
        _assign_new_column(
            target, f"dense_rank({raw_expr}, {direction!r})", positional=positional, name_expr=name_expr
        ),
    ]


def _compile_min_max_scale(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    column = bound_column_name(ref, "minMaxScale")
    target = params.get("newColumn")
    in_place = target is None or target == column
    raw_expr = _series_expr(ref, "minMaxScale", positional=positional)
    raw = _ref_raw_type(ref)
    if _is_arrow_dict_raw(raw) or positional:
        _add_decode_dictionary_helper(script)
        raw_expr = f"decode_dictionary({raw_expr})"
    _add_min_max_scale_helper(script)
    expr = f"min_max_scale({raw_expr})"
    if in_place:
        return [_assign_in_place(ref, "minMaxScale", expr, positional=positional)]
    prefix_lines, name_expr = _long_output_guard(str(target), positional=positional)
    if positional:
        script.add_import("import pandas as pd")
    return [*prefix_lines, _assign_new_column(str(target), expr, positional=positional, name_expr=name_expr)]


def _compile_round_floor_ceil(
    script: GeneratedScript,
    kind: str,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    column = bound_column_name(ref, kind)
    target = params.get("newColumn")
    in_place = target is None or target == column
    family, _ = _ref_family(ref)
    raw = _ref_raw_type(ref)
    raw_expr = _series_expr(ref, kind, positional=positional)

    if not positional and family == "float" and raw in {"float32", "float64", "Float32", "Float64"}:
        if kind == "roundNumber":
            decimals = int(params.get("decimals", 0))
            if 0 <= decimals <= 10:
                _add_round_float_helper(script)
                expr = f"round_float({raw_expr}, {decimals!r})"
            else:
                _add_round_helper(script)
                expr = f"round_values({raw_expr}, {decimals!r})"
        else:
            script.add_import("import numpy as np")
            func = "np.ceil" if kind == "ceilNumber" else "np.floor"
            expr = f"{func}({raw_expr})"
    else:
        if _is_arrow_dict_raw(raw) or positional:
            _add_decode_dictionary_helper(script)
            raw_expr = f"decode_dictionary({raw_expr})"
        if kind == "roundNumber":
            _add_round_helper(script)
            expr = f"round_values({raw_expr}, {params.get('decimals', 0)!r})"
        else:
            _add_floor_ceil_helper(script)
            expr = f"floor_or_ceil({raw_expr}, {kind == 'ceilNumber'!r})"

    if in_place:
        return [_assign_in_place(ref, kind, expr, positional=positional)]
    prefix_lines, name_expr = _long_output_guard(str(target), positional=positional)
    if positional:
        script.add_import("import pandas as pd")
    return [*prefix_lines, _assign_new_column(str(target), expr, positional=positional, name_expr=name_expr)]


# ---------------------------------------------------------------------------
# Format Datetime
# ---------------------------------------------------------------------------


def _compile_format_datetime(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    column = bound_column_name(ref, "formatDatetime")
    target = params.get("newColumn")
    in_place = target is None or target == column
    raw_expr = _series_expr(ref, "formatDatetime", positional=positional)
    raw = _ref_raw_type(ref)
    fmt = str(params["format"])

    if not positional and raw is not None and raw.startswith("datetime64["):
        script.add_import("import pandas as pd")
        expr = f"pd.to_datetime({raw_expr}).dt.strftime({fmt!r})"
    else:
        if _is_arrow_dict_raw(raw) or positional:
            _add_decode_dictionary_helper(script)
            raw_expr = f"decode_dictionary({raw_expr})"
        _add_datetime_result_helper(script)
        expr = f"datetime_result({raw_expr}, 'format', {fmt!r})"

    if in_place:
        return [_assign_in_place(ref, "formatDatetime", expr, positional=positional)]
    prefix_lines, name_expr = _long_output_guard(str(target), positional=positional)
    if positional:
        script.add_import("import pandas as pd")
    return [*prefix_lines, _assign_new_column(str(target), expr, positional=positional, name_expr=name_expr)]


# ---------------------------------------------------------------------------
# Pivot Longer, Pivot Wider, Lookup Columns, Replace Matches
# ---------------------------------------------------------------------------


def _compile_pivot_longer(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    _add_pivot_longer_helper(script)
    refs = params["columns"]
    if positional:
        positions = [bound_column_position(col, "pivotLonger") for col in refs]
        names = [bound_column_name(col, "pivotLonger") for col in refs]
        return [
            f"df = pivot_longer(df, {positions!r}, {names!r}, {params['labelColumn']!r}, {params['valueColumn']!r})"
        ]
    names = [bound_column_name(col, "pivotLonger") for col in refs]
    return [
        f"positions = [df.columns.get_loc(name) for name in {names!r}]",
        f"df = pivot_longer(df, positions, {names!r}, {params['labelColumn']!r}, {params['valueColumn']!r})",
    ]


def _compile_pivot_wider(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    _add_pivot_wider_helper(script)
    names_ref = params["namesFrom"]
    values_ref = params["valuesFrom"]
    outputs = [{"key": output["key"], "name": output["name"]} for output in params["outputs"]]
    if positional:
        names_pos = bound_column_position(names_ref, "pivotWider")
        values_pos = bound_column_position(values_ref, "pivotWider")
        return [f"df = pivot_wider(df, {names_pos}, {values_pos}, {outputs!r})"]
    names_col = bound_column_name(names_ref, "pivotWider")
    values_col = bound_column_name(values_ref, "pivotWider")
    return [f"df = pivot_wider(df, df.columns.get_loc({names_col!r}), df.columns.get_loc({values_col!r}), {outputs!r})"]


def _compile_lookup_columns(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    _add_lookup_helpers(script)
    file_info = params["file"]
    outputs = [(str(col["lookupColumn"]), str(col["newColumn"])) for col in params["columns"]]
    if positional:
        keys = [
            (bound_column_position(key["column"], "lookupColumns"), str(key["lookupColumn"])) for key in params["keys"]
        ]
        return [
            f"lookup = read_lookup({file_info['path']!r}, {file_info['format']!r})",
            f"df = lookup_columns(df, lookup, {keys!r}, {outputs!r}, column_semantic_type)",
        ]
    keys_by_name = [
        (bound_column_name(key["column"], "lookupColumns"), str(key["lookupColumn"])) for key in params["keys"]
    ]
    return [
        f"lookup = read_lookup({file_info['path']!r}, {file_info['format']!r})",
        f"keys = [(df.columns.get_loc(column), target) for column, target in {keys_by_name!r}]",
        f"df = lookup_columns(df, lookup, keys, {outputs!r}, column_semantic_type)",
    ]


def _compile_replace_matches(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    cols = params["columns"]
    all_plain_text = not positional and all(
        _ref_family(ref)[0] == "string"
        and _ref_raw_type(ref) not in {None, "category"}
        and not _is_arrow_dict_raw(_ref_raw_type(ref))
        and not str(_ref_raw_type(ref)).startswith(("Sparse", "extension<"))
        for ref in cols
    )
    pattern_text = _open_wrangler_replace_pattern(str(params["find"]), bool(params["matchCase"]), False)
    if all_plain_text:
        _add_replace_text_matches_helper(script)
        lines: list[str] = []
        for ref in cols:
            col_name = bound_column_name(ref, "replaceMatches")
            lines.append(
                f"df[{col_name!r}] = replace_text_matches(df[{col_name!r}], {pattern_text!r}, "
                f"{params['replacement']!r}, {params['wholeCell']!r}, {params.get('row')!r})"
            )
        return lines

    _add_replace_matches_helper(script)
    lines = []
    for ref in cols:
        raw_expr = _series_expr(ref, "replaceMatches", positional=positional)
        family, _ = _ref_family(ref)
        if not positional and family is not None:
            pat = _open_wrangler_replace_pattern(str(params["find"]), bool(params["matchCase"]), family == "datetime")
            call = (
                f"replace_matches({raw_expr}, {family!r}, {pat!r}, "
                f"{params['replacement']!r}, {params['wholeCell']!r}, {params.get('row')!r})"
            )
            lines.append(_assign_in_place(ref, "replaceMatches", call, positional=positional))
        else:
            _add_semantic_type_helper(script)
            _add_replace_pattern_helper(script)
            lines.extend(
                [
                    f"column_type = column_semantic_type({raw_expr})",
                    _assign_in_place(
                        ref,
                        "replaceMatches",
                        (
                            f"replace_matches({raw_expr}, column_type, replace_pattern({params['find']!r}, "
                            f"{params['matchCase']!r}, column_type == 'datetime'), "
                            f"{params['replacement']!r}, {params['wholeCell']!r}, {params.get('row')!r})"
                        ),
                        positional=positional,
                    ),
                ]
            )
    return lines


# ---------------------------------------------------------------------------
# Group By
# ---------------------------------------------------------------------------


def _can_use_compact_group_by(
    keys: Sequence[Mapping[str, Any]],
    aggregations: Sequence[Mapping[str, Any]],
    *,
    positional: bool,
) -> bool:
    if positional or not keys or not aggregations:
        return False
    safe_key_int_raws = {"int8", "int16", "int32", "uint8", "uint16", "uint32"}
    safe_agg_int_raws = {
        "int8",
        "int16",
        "int32",
        "int64",
        "Int8",
        "Int16",
        "Int32",
        "Int64",
        "uint8",
        "uint16",
        "uint32",
        "UInt8",
        "UInt16",
        "UInt32",
    }
    safe_agg_float_raws = {"float32", "float64"}
    for ref in keys:
        family, _ = _ref_family(ref)
        raw = _ref_raw_type(ref)
        if family == "string":
            if raw not in {"object", "str", "string"}:
                return False
        elif family == "integer":
            if raw not in safe_key_int_raws:
                return False
        elif family == "boolean":
            if raw not in {"bool", "boolean"}:
                return False
        else:
            return False
    for agg in aggregations:
        op = str(agg["operation"])
        if op not in {"count", "sum", "mean", "median", "min", "max", "first", "last", "std", "nUnique"}:
            return False
        ref = agg["column"]
        family, _ = _ref_family(ref)
        raw = _ref_raw_type(ref)
        if family == "integer":
            if raw not in safe_agg_int_raws:
                return False
        elif family == "float":
            if raw not in safe_agg_float_raws:
                return False
        elif family == "string":
            if raw not in {"object", "str", "string"}:
                return False
        elif family == "boolean":
            if raw not in {"bool", "boolean"}:
                return False
        else:
            return False
    return True


def _compile_group_by(
    script: GeneratedScript,
    params: Mapping[str, Any],
    index: int,
    *,
    positional: bool,
) -> list[str]:
    keys = params["keys"]
    aggregations = params["aggregations"]

    if _can_use_compact_group_by(keys, aggregations, positional=positional):
        include_int_sum = any(
            str(agg["operation"]) == "sum" and _ref_family(agg["column"])[0] == "integer" for agg in aggregations
        )
        _add_compact_group_by_helper(script, include_int_sum=include_int_sum)
        key_names = [bound_column_name(ref, "groupBy") for ref in keys]
        agg_specs = [
            (
                bound_column_name(agg["column"], "groupBy"),
                str(agg["operation"]),
                str(agg["alias"]),
                _ref_family(agg["column"])[0] or "unknown",
            )
            for agg in aggregations
        ]
        return [f"df = group_by_summary(df, {key_names!r}, {agg_specs!r})"]

    _add_group_by_helper(script)
    if positional:
        key_spec = [bound_column_position(ref, "groupBy") for ref in keys]
        agg_spec = [
            (bound_column_position(agg["column"], "groupBy"), str(agg["operation"]), str(agg["alias"]))
            for agg in aggregations
        ]
        return [f"df = group_by(df, {key_spec!r}, {agg_spec!r})"]

    key_names = [bound_column_name(ref, "groupBy") for ref in keys]
    agg_spec_names = [
        (bound_column_name(agg["column"], "groupBy"), str(agg["operation"]), str(agg["alias"])) for agg in aggregations
    ]
    return [
        f"key_positions = [df.columns.get_loc(name) for name in {key_names!r}]",
        f"agg_specs = [(df.columns.get_loc(col), op, alias) for col, op, alias in {agg_spec_names!r}]",
        "df = group_by(df, key_positions, agg_specs)",
    ]


# ---------------------------------------------------------------------------
# By Example
# ---------------------------------------------------------------------------


def _compile_by_example(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    script.add_import("import pandas as pd")
    expr = _compile_by_example_expr(script, params["program"], positional=positional)
    target = str(params["newColumn"])
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)
    lines = [
        *prefix_lines,
        f"result = {expr}",
        "if not isinstance(result, pd.Series):",
        "    result = pd.Series(result, index=df.index)",
    ]
    lines.append(_assign_new_column(target, "result", positional=positional, name_expr=name_expr))
    return lines


def _compile_by_example_expr(script: GeneratedScript, program: Mapping[str, Any], *, positional: bool) -> str:
    kind = program["kind"]
    if kind == "column":
        ref = program["column"]
        raw_expr = _series_expr(ref, "byExample", positional=positional)
        family, _ = _ref_family(ref)
        raw = _ref_raw_type(ref)
        if not positional and family == "string" and not _is_exotic_raw(raw):
            return f"{raw_expr}.astype('string')"
        _add_nullable_string_copy_helper(script)
        return f"nullable_string_copy({raw_expr})"
    if kind == "literal":
        return repr(program.get("value"))
    if kind == "slice":
        value = _compile_by_example_string(script, program["input"], positional=positional)
        return f"{value}.str.slice({program['start']!r}, {program.get('stop')!r})"
    if kind == "split":
        value = _compile_by_example_string(script, program["input"], positional=positional)
        return f"{value}.str.split({program['delimiter']!r}, regex=False).str.get({program['index']!r})"
    if kind == "concat":
        parts = [_compile_by_example_string(script, part, positional=positional) for part in program["parts"]]
        return " + ".join(f"({part})" for part in parts)
    if kind == "regexExtract":
        text_expr = _compile_by_example_string(script, program["input"], positional=positional)
        return f"{text_expr}.str.extract({program['pattern']!r}, expand=False)"
    if kind == "regexReplace":
        return (
            f"{_compile_by_example_string(script, program['input'], positional=positional)}"
            f".str.replace({program['pattern']!r}, lambda match: {program['replacement']!r}, regex=True)"
        )
    if kind == "case":
        value = _compile_by_example_string(script, program["input"], positional=positional)
        if program["style"] == "lower":
            return f"{value}.str.translate(str.maketrans({_ASCII_UPPER!r}, {_ASCII_LOWER!r}))"
        if program["style"] == "upper":
            return f"{value}.str.translate(str.maketrans({_ASCII_LOWER!r}, {_ASCII_UPPER!r}))"
        return (
            f"({value}.str.slice(0, 1).str.translate(str.maketrans({_ASCII_LOWER!r}, {_ASCII_UPPER!r})) + "
            f"{value}.str.slice(1).str.translate(str.maketrans({_ASCII_UPPER!r}, {_ASCII_LOWER!r})))"
        )
    if kind == "datetimeFormat":
        value = _compile_by_example_expr(script, program["input"], positional=positional)
        if program["input"]["kind"] != "literal":
            _add_scalar_values_helper(script)
            value = f"scalar_values({value})"
        return (
            f"pd.to_datetime({value}, format={program['inputFormat']!r}, errors='coerce')"
            f".dt.strftime({program['outputFormat']!r}).astype('string')"
        )
    if kind == "arithmetic":
        symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/"}[program["operator"]]
        left = _compile_by_example_expr(script, program["left"], positional=positional)
        right = _compile_by_example_expr(script, program["right"], positional=positional)
        widens_integer = program.get("_owResultType") == "integer"
        if widens_integer and program.get("_owLeftType") == "integer":
            _add_integer_widen_helpers(script)
            left = f"widen_integer({left})"
        if widens_integer and program.get("_owRightType") == "integer":
            _add_integer_widen_helpers(script)
            right = f"widen_integer({right})"
        if program.get("operator") == "divide" and program.get("_owLeftType") == "integer":
            _add_float_integer_helper(script)
            left = f"float_integer({left})"
        if program.get("operator") == "divide" and program.get("_owRightType") == "integer":
            _add_float_integer_helper(script)
            right = f"float_integer({right})"
        result = f"({left} {symbol} {right})"
        if widens_integer:
            _add_integer_widen_helpers(script)
            return f"normalize_integer({result})"
        return result
    raise EngineError(f"Unsupported Pandas by-example expression: {kind}")


def _compile_by_example_string(script: GeneratedScript, program: Mapping[str, Any], *, positional: bool) -> str:
    if program["kind"] == "literal":
        return f"pd.Series({program.get('value')!r}, index=df.index, dtype='string')"
    if program["kind"] == "column":
        return _string_series_expr(script, program["column"], "byExample", positional=positional)
    expr = _compile_by_example_expr(script, program, positional=positional)
    _add_string_values_helper(script)
    return f"string_values({expr})"


# ---------------------------------------------------------------------------
# Family Check Helpers (compact, exact across every member of each family)
# ---------------------------------------------------------------------------


def _add_is_null_scalar_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_null_value",
        [
            "def is_null_value(value):",
            '    """Return whether a scalar represents a missing (null/NA/NaT) value."""',
            "    return (",
            "        value is None or value is pd.NA or value is pd.NaT",
            "        or isinstance(value, (np.datetime64, np.timedelta64)) and bool(np.isnat(value))",
            "    )",
        ],
    )


def _add_is_nan_scalar_helper(script: GeneratedScript) -> None:
    script.add_import("from decimal import Decimal")
    script.add_import("import numpy as np")
    script.add_helper(
        "is_nan_value",
        [
            "def is_nan_value(value):",
            '    """Return whether a scalar is a float or Decimal NaN value."""',
            "    if isinstance(value, (float, np.floating)):",
            "        return bool(np.isnan(value))",
            "    if isinstance(value, Decimal):",
            "        return value.is_nan()",
            "    return False",
        ],
    )


def _add_is_missing_scalar_helper(script: GeneratedScript) -> None:
    _add_is_null_scalar_helper(script)
    _add_is_nan_scalar_helper(script)
    script.add_helper(
        "is_missing_scalar",
        [
            "def is_missing_scalar(value):",
            '    """Return whether a scalar is null, NaT, or NaN."""',
            "    return is_null_value(value) or is_nan_value(value)",
        ],
    )


def _add_is_integer_scalar_helper(script: GeneratedScript) -> None:
    script.add_import("from numbers import Integral")
    script.add_import("import numpy as np")
    script.add_helper(
        "is_integer_scalar",
        [
            "def is_integer_scalar(value):",
            '    """Return whether a scalar is an integer rather than a boolean."""',
            "    return isinstance(value, (Integral, np.integer)) and not isinstance(value, (bool, np.bool_))",
        ],
    )


def _add_is_integer_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    _add_is_integer_scalar_helper(script)
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_integer_column",
        [
            "def is_integer_column(series):",
            '    """Return whether a Series belongs to the integer column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.SparseDtype):",
            "        dtype = dtype.subtype",
            "    if isinstance(dtype, pd.ArrowDtype) and str(dtype).startswith('dictionary<'):",
            "        dtype = pd.ArrowDtype(dtype.pyarrow_dtype.value_type)",
            "    if pd.api.types.is_integer_dtype(dtype):",
            "        return True",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred == 'integer':",
            "            return True",
            "        if inferred in {'mixed', 'mixed-integer'}:",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            "            return bool(values) and all(is_integer_scalar(v) for v in values)",
            "    return False",
        ],
    )


def _add_is_float_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("from numbers import Real")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_float_column",
        [
            "def is_float_column(series):",
            '    """Return whether a Series belongs to the float column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.SparseDtype):",
            "        dtype = dtype.subtype",
            "    if isinstance(dtype, pd.ArrowDtype) and str(dtype).startswith('dictionary<'):",
            "        dtype = pd.ArrowDtype(dtype.pyarrow_dtype.value_type)",
            "    if pd.api.types.is_float_dtype(dtype):",
            "        return True",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred in {'floating', 'mixed-integer-float'}:",
            "            return True",
            "        if inferred in {'mixed', 'mixed-integer'}:",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            (
                "            return bool(values) and all(isinstance(v, (Real, np.floating)) and not isinstance(v, "
                "(bool, np.bool_, np.timedelta64)) for v in values)"
            ),
            "    return False",
        ],
    )


def _add_is_decimal_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("from decimal import Decimal")
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_decimal_column",
        [
            "def is_decimal_column(series):",
            '    """Return whether a Series belongs to the decimal column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        arrow_type = dtype.pyarrow_dtype",
            "        if str(arrow_type).startswith('dictionary<'):",
            "            arrow_type = arrow_type.value_type",
            "        return str(arrow_type).startswith('decimal')",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred == 'decimal':",
            "            return True",
            "        if inferred in {'mixed', 'mixed-integer'}:",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            "            return bool(values) and all(isinstance(v, Decimal) for v in values)",
            "    return False",
        ],
    )


def _add_is_boolean_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_boolean_column",
        [
            "def is_boolean_column(series):",
            '    """Return whether a Series belongs to the boolean column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.SparseDtype):",
            "        dtype = dtype.subtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        arrow_type = dtype.pyarrow_dtype",
            "        if str(arrow_type).startswith('dictionary<'):",
            "            arrow_type = arrow_type.value_type",
            "        return 'bool' in str(arrow_type).lower()",
            "    if pd.api.types.is_bool_dtype(dtype):",
            "        return True",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred == 'boolean':",
            "            return True",
            "        if inferred in {'mixed', 'mixed-integer'}:",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            "            return bool(values) and all(isinstance(v, bool) for v in values)",
            "    return False",
        ],
    )


def _add_is_text_column_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_text_column",
        [
            "def is_text_column(series):",
            '    """Return whether a Series holds text values rather than mixed objects or other types."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.CategoricalDtype):",
            "        return True",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        arrow_type = dtype.pyarrow_dtype",
            "        if str(arrow_type).startswith('dictionary<'):",
            "            arrow_type = arrow_type.value_type",
            "        text = str(arrow_type).lower()",
            "        return text in {'string', 'large_string', 'string_view'} or 'uuid' in text",
            "    if dtype == object:",
            "        return pd.api.types.infer_dtype(series, skipna=True) in {'string', 'unicode', 'empty'}",
            "    return bool(pd.api.types.is_string_dtype(dtype)) and getattr(dtype, 'kind', '') != 'S'",
        ],
    )


def _add_is_text_or_object_column_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_text_or_object_column",
        [
            "def is_text_or_object_column(series):",
            '    """Return whether a Series belongs to the text or mixed-value object family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.CategoricalDtype):",
            "        return True",
            "    if isinstance(dtype, pd.ArrowDtype):",
            (
                "        text = str(dtype.pyarrow_dtype.value_type if "
                "str(dtype.pyarrow_dtype).startswith('dictionary<') else dtype.pyarrow_dtype).lower()"
            ),
            "        return text in {'string', 'large_string', 'string_view'} or 'uuid' in text",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            (
                "        return inferred not in {'boolean', 'integer', 'floating', 'mixed-integer-float', 'decimal', "
                "'date', 'datetime', 'datetime64', 'timedelta', 'timedelta64', 'bytes'}"
            ),
            "    return bool(pd.api.types.is_string_dtype(dtype)) and getattr(dtype, 'kind', '') != 'S'",
        ],
    )


def _add_text_key_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "text_key",
        [
            "def text_key(series):",
            '    """Normalize UUID scalars in object columns to strings before duplicate checks."""',
            (
                "    if series.dtype == object and pd.api.types.infer_dtype(series, skipna=True) in {'mixed', "
                "'mixed-integer'}:"
            ),
            "        from uuid import UUID",
            "        return series.map(lambda value: str(value) if isinstance(value, UUID) else value)",
            "    return series",
        ],
    )


def _add_dtype_label_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "dtype_label",
        [
            "def dtype_label(series):",
            '    """Return a clear type name for error messages, naming mixed-value object columns explicitly."""',
            "    if series.dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred in {'mixed', 'mixed-integer'}:",
            "            return 'mixed-value object'",
            "    return str(series.dtype)",
        ],
    )


def _add_is_date_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("from datetime import date, datetime")
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_date_column",
        [
            "def is_date_column(series):",
            '    """Return whether a Series belongs to the date column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        arrow_type = dtype.pyarrow_dtype",
            "        if str(arrow_type).startswith('dictionary<'):",
            "            arrow_type = arrow_type.value_type",
            "        return str(arrow_type).startswith('date')",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred in {'date', 'mixed'}:",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            (
                "            return bool(values) and all(isinstance(v, date) and not isinstance(v, datetime) for v "
                "in values)"
            ),
            "    return False",
        ],
    )


def _add_is_datetime_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("from datetime import datetime")
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_datetime_column",
        [
            "def is_datetime_column(series, expected_tz='__any__'):",
            '    """Return whether a Series belongs to the datetime family and matches any recorded time zone."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        arrow_type = dtype.pyarrow_dtype",
            "        if str(arrow_type).startswith('dictionary<'):",
            "            arrow_type = arrow_type.value_type",
            "        if not str(arrow_type).startswith('timestamp['):",
            "            return False",
            "        actual_tz = getattr(arrow_type, 'tz', None)",
            (
                "        return expected_tz == '__any__' or (actual_tz is None if expected_tz is None else "
                "str(actual_tz) == expected_tz)"
            ),
            "    if isinstance(dtype, pd.DatetimeTZDtype):",
            "        return expected_tz == '__any__' or (expected_tz is not None and str(dtype.tz) == expected_tz)",
            "    if pd.api.types.is_datetime64_any_dtype(dtype):",
            "        return expected_tz == '__any__' or expected_tz is None",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred in {'datetime', 'datetime64'}:",
            "            return expected_tz == '__any__'",
            "        if inferred in {'mixed', 'date'}:",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            (
                "            return expected_tz == '__any__' and bool(values) and all(isinstance(v, datetime) for v "
                "in values)"
            ),
            "    return False",
        ],
    )


def _add_is_duration_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("from datetime import timedelta")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_duration_column",
        [
            "def is_duration_column(series):",
            '    """Return whether a Series belongs to the duration column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.SparseDtype):",
            "        dtype = dtype.subtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        arrow_type = dtype.pyarrow_dtype",
            "        if str(arrow_type).startswith('dictionary<'):",
            "            arrow_type = arrow_type.value_type",
            "        return str(arrow_type).startswith('duration[')",
            "    if pd.api.types.is_timedelta64_dtype(dtype):",
            "        return True",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred in {'timedelta', 'timedelta64'}:",
            "            return True",
            "        if inferred in {'mixed', 'mixed-integer'}:",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            "            return bool(values) and all(isinstance(v, (timedelta, np.timedelta64)) for v in values)",
            "    return False",
        ],
    )


def _add_is_binary_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_binary_column",
        [
            "def is_binary_column(series):",
            '    """Return whether a Series belongs to the binary column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        arrow_type = dtype.pyarrow_dtype",
            "        if str(arrow_type).startswith('dictionary<'):",
            "            arrow_type = arrow_type.value_type",
            "        return 'binary' in str(arrow_type)",
            "    if getattr(dtype, 'kind', '') == 'S':",
            "        return True",
            "    if dtype == object:",
            "        inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "        if inferred == 'bytes':",
            "            return True",
            "        if inferred == 'mixed':",
            "            values = [v for v in series.array if not is_missing_scalar(v)]",
            "            return bool(values) and all(isinstance(v, bytes) for v in values)",
            "    return False",
        ],
    )


def _add_is_list_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_list_column",
        [
            "def is_list_column(series):",
            '    """Return whether a Series belongs to the list column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        return str(dtype.pyarrow_dtype).startswith(('list<', 'large_list<', 'fixed_size_list<'))",
            "    if dtype == object:",
            "        values = [v for v in series.array if not is_missing_scalar(v)]",
            "        return bool(values) and all(isinstance(v, (list, tuple)) for v in values)",
            "    return False",
        ],
    )


def _add_is_struct_column_helper(script: GeneratedScript) -> None:
    _add_is_missing_scalar_helper(script)
    script.add_import("from collections.abc import Mapping")
    script.add_import("import pandas as pd")
    script.add_helper(
        "is_struct_column",
        [
            "def is_struct_column(series):",
            '    """Return whether a Series belongs to the struct column family."""',
            "    dtype = series.dtype",
            "    if isinstance(dtype, pd.ArrowDtype):",
            "        return str(dtype.pyarrow_dtype).startswith(('struct<', 'map<'))",
            "    if dtype == object:",
            "        values = [v for v in series.array if not is_missing_scalar(v)]",
            "        return bool(values) and all(isinstance(v, Mapping) for v in values)",
            "    return False",
        ],
    )


# ---------------------------------------------------------------------------
# Battle-tested Live-Adapted Helpers (emitted only when needed)
# ---------------------------------------------------------------------------


def _add_decode_dictionary_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_live_helper(
        script,
        pe,
        "_pandas_dictionary_value_type",
        "dictionary_value_type",
        "Return the decoded PyArrow value type of an Arrow dictionary Series, or None.",
    )
    script.add_import("import pandas as pd")
    script.add_helper(
        "decode_dictionary",
        [
            "def decode_dictionary(series):",
            '    """Decode an Arrow dictionary column to its logical value storage."""',
            "    value_type = dictionary_value_type(series)",
            "    if value_type is None:",
            "        return series",
            "    import pyarrow as pa",
            "    if not (pa.types.is_string(value_type) or pa.types.is_large_string(value_type)):",
            "        raw = series.array.__arrow_array__()",
            "        if isinstance(raw, pa.ChunkedArray):",
            (
                "            decoded = pa.chunked_array([chunk.dictionary_decode() for chunk in raw.chunks], "
                "type=value_type)"
            ),
            "        else:",
            "            decoded = raw.dictionary_decode()",
            "        return pd.Series(pd.arrays.ArrowExtensionArray(decoded), index=series.index, name=series.name)",
            "    chunks = []",
            "    dtype = pd.StringDtype(storage='python')",
            "    for chunk in series.array.__arrow_array__().chunks:",
            "        dictionary = pd.array(chunk.dictionary.to_pylist(), dtype=dtype)",
            "        indices = chunk.indices.cast(pa.int64()).fill_null(-1).to_numpy(zero_copy_only=False)",
            "        chunks.append(pd.Series(dictionary.take(indices, allow_fill=True)))",
            "    result = pd.concat(chunks, ignore_index=True) if chunks else pd.Series([], dtype=dtype)",
            "    result.index = series.index",
            "    result.name = series.name",
            "    return result",
        ],
    )


def _add_scalar_values_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_decode_dictionary_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_temporal_array",
        "arrow_temporal_array",
        "Extract the underlying PyArrow temporal array from an Arrow-backed Series.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_scalar_values",
        "scalar_values",
        "Normalize Arrow dictionary, extension, UUID, and Sparse duration columns to scalar values.",
    )


def _add_string_values_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_scalar_values_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_contains_ns_temporal",
        "arrow_contains_ns_temporal",
        "Return whether an Arrow type contains a nanosecond timestamp field.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_has_ns_minimum",
        "arrow_has_ns_minimum",
        "Return whether an Arrow array holds the minimum int64 nanosecond timestamp.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_require_nested_timestamp_boxing",
        "require_nested_timestamp_boxing",
        "Reject Arrow nested columns containing unboxable nanosecond timestamp minima.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_string_values",
        "string_values",
        "Convert a Series to Pandas nullable strings after checking nested timestamp bounds.",
    )


def _add_scalar_mask_helpers(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_is_null_scalar_helper(script)
    _add_is_nan_scalar_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_temporal_array",
        "arrow_temporal_array",
        "Extract the underlying PyArrow temporal array from an Arrow-backed Series.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_native_missing_mask",
        "native_missing_mask",
        "Compute a fast missing or NaN mask for native Pandas array storage.",
    )
    _add_live_helper(
        script,
        pe,
        "_scalar_mask",
        "scalar_mask",
        "Compute a boolean Series matching a missing-value predicate across all Pandas dtypes.",
    )
    _add_live_helper(
        script,
        pe,
        "_null_mask",
        "null_mask",
        "Return a boolean Series marking null/NA/NaT entries while excluding float NaN.",
    )
    _add_live_helper(
        script,
        pe,
        "_nan_mask",
        "nan_mask",
        "Return a boolean Series marking float or Decimal NaN entries while excluding nulls.",
    )


def _add_semantic_type_helper(script: GeneratedScript) -> None:
    from . import _pandas_object_type_helpers as oth
    from . import base as base_mod
    from . import pandas_engine as pe

    _add_decode_dictionary_helper(script)
    _add_is_missing_scalar_helper(script)
    _add_is_integer_scalar_helper(script)
    script.add_import("from collections.abc import Mapping")
    script.add_import("from datetime import date, datetime, timedelta")
    script.add_import("from decimal import Decimal")
    script.add_import("from numbers import Real")
    script.add_import("import re")
    _add_live_helper(
        script,
        base_mod,
        "infer_semantic_type",
        "infer_semantic_name",
        "Map a dtype string to Open Wrangler's semantic column type.",
    )
    _add_live_helper(
        script,
        oth,
        "_open_wrangler_object_semantic_type",
        "object_semantic_type",
        "Classify a Pandas object column into its semantic type.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_semantic_type",
        "column_semantic_type",
        "Return Open Wrangler's semantic type for a Pandas Series.",
    )


def _add_numeric_key_helper(script: GeneratedScript) -> None:
    from . import base as base_mod
    from . import pandas_engine as pe

    _add_is_missing_scalar_helper(script)
    _add_decode_dictionary_helper(script)
    script.add_import("from decimal import Decimal")
    script.add_import("from math import isfinite, isnan")
    script.add_import("from numbers import Integral, Real")
    script.add_import("import math")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_import("import sys")
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_temporal_array",
        "arrow_temporal_array",
        "Extract the underlying PyArrow temporal array from an Arrow-backed Series.",
    )
    _add_live_helper(
        script,
        base_mod,
        "_is_numpy_scalar_wrapper",
        "is_numpy_scalar_wrapper",
        "Return whether a value is a genuine NumPy scalar wrapper.",
    )
    _add_live_helper(
        script,
        base_mod,
        "validate_numpy_float",
        "validate_numpy_float",
        "Reject extended-precision NumPy floats that lose precision when converted to float64.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_contains_integer",
        "arrow_contains_integer",
        "Return whether an Arrow type contains an integer field.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_contains_ns_temporal",
        "arrow_contains_ns_temporal",
        "Return whether an Arrow type contains a nanosecond timestamp field.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_has_ns_minimum",
        "arrow_has_ns_minimum",
        "Return whether an Arrow array holds the minimum int64 nanosecond timestamp.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_require_nested_timestamp_boxing",
        "require_nested_timestamp_boxing",
        "Reject Arrow nested columns containing unboxable nanosecond timestamp minima.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_is_numpy_numeric_key_scalar",
        "is_numpy_numeric_key_scalar",
        "Return whether a scalar is a NumPy numeric value.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_validate_query_values",
        "validate_query_values",
        "Validate that Arrow or object values can participate in equality and ordering queries.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_numeric_key_value",
        "numeric_key_value",
        "Convert a numeric or object scalar into an exact comparable key.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_numeric_key",
        "numeric_key",
        "Build exact hashable comparison keys for numeric or mixed-object columns.",
    )


def _add_row_key_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_scalar_values_helper(script)
    _add_numeric_key_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_prepare_float_group_key",
        "prepare_float_group_key",
        "Normalize float NaNs and signed zeros for exact grouping and duplicate checks.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_row_key",
        "row_key",
        "Normalize a Series into exact equality and sort keys.",
    )


def _add_take_rows_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_decode_dictionary_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_prepare_dictionary_rows",
        "prepare_dictionary_rows",
        "Decode multi-chunk Arrow dictionary columns with nulls before positional row selection.",
    )
    script.add_import("import pandas as pd")
    script.add_helper(
        "take_rows",
        [
            "def take_rows(frame, positions):",
            '    """Select rows by integer positions while preserving Sparse and Arrow dictionary storage."""',
            "    frame = prepare_dictionary_rows(frame)",
            "    sparse = {",
            "        position: frame.iloc[:, position].array",
            "        for position, dtype in enumerate(frame.dtypes)",
            (
                "        if isinstance(dtype, pd.SparseDtype) and (pd.api.types.is_integer_dtype(dtype) or "
                "dtype.subtype.kind == 'm')"
            ),
            "    }",
            "    if not sparse:",
            "        result = frame.iloc[positions].copy()",
            "        result.attrs = dict(frame.attrs)",
            "        return result",
            "    remaining = [position for position in range(frame.shape[1]) if position not in sparse]",
            "    result = frame.iloc[:, remaining].iloc[positions].copy(deep=False)",
            "    for position, array in sparse.items():",
            (
                "        result.insert(position, frame.columns[position], array.take(positions, allow_fill=False), "
                "allow_duplicates=True)"
            ),
            "    result.columns = frame.columns",
            "    result.attrs = dict(frame.attrs)",
            "    return result",
        ],
    )


def _add_sort_order_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_row_key_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_sort_order",
        "sort_order",
        "Return stable row positions sorting a Series with exact numeric and null placement.",
    )


def _add_duration_keys_helper(script: GeneratedScript) -> None:
    from . import _pandas_duration_helpers as dh

    _add_live_helper(
        script,
        dh,
        "_open_wrangler_duration_operand",
        "duration_operand",
        "Convert a Python timedelta into exact attoseconds.",
    )
    _add_live_helper(
        script,
        dh,
        "_open_wrangler_duration_keys",
        "duration_keys",
        "Convert object duration values into exact comparable integer keys.",
    )


def _add_compare_integer_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_compare_values_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_integer_filter",
        "compare_integer",
        "Compare an integer Series of any width or nullability against exact Python integers.",
    )


def _add_compare_values_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_decode_dictionary_helper(script)
    _add_duration_keys_helper(script)
    _add_is_null_scalar_helper(script)
    script.add_import("from datetime import timedelta")
    script.add_import("from decimal import Decimal")
    script.add_import("from math import isfinite")
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_temporal_array",
        "arrow_temporal_array",
        "Extract the underlying PyArrow temporal array from an Arrow-backed Series.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_exact_temporal_members",
        "exact_temporal_members",
        "Filter temporal membership targets that are representable in the column unit.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_numeric_filter",
        "compare_values",
        "Compare a Pandas Series against typed values across native, Arrow, Sparse, and object storage.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_integer_filter",
        "compare_integer",
        "Compare an integer Series of any width or nullability against exact Python integers.",
    )


def _add_integer_widen_helpers(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_decode_dictionary_helper(script)
    _add_scalar_mask_helpers(script)
    _add_is_missing_scalar_helper(script)
    _add_is_integer_scalar_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_present_values",
        "present_values",
        "Return the non-missing values of a Series as a Python list.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_integer_values",
        "extract_integer_values",
        "Extract exact Python integers from a Series, or None if non-integer values appear.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_widen_integer",
        "widen_integer",
        "Widen an integer Series to Python ints so arithmetic never overflows int64.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_normalize_integer_series",
        "normalize_integer_series",
        "Normalize exact integer arithmetic results into Int64 or object storage.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_normalize_integer_result",
        "normalize_integer",
        "Enforce the portable 38-digit integer envelope and store results in Int64 when they fit.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_preserve_integer_result",
        "preserve_integer",
        "Preserve exact integer values in Int64 or object storage without enforcing arithmetic overflow.",
    )


def _add_float_integer_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_decode_dictionary_helper(script)
    _add_is_missing_scalar_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_float_integer",
        "float_integer",
        "Convert an integer Series to Float64 before floating-point division.",
    )


def _add_formula_result_helper(script: GeneratedScript) -> None:
    from . import _pandas_arrow_formula_helpers as afh
    from . import pandas_engine as pe

    _add_integer_widen_helpers(script)
    _add_float_integer_helper(script)
    script.add_import("from decimal import Decimal")
    script.add_import("from math import isfinite")
    script.add_import("from numbers import Integral, Real")
    _add_live_helper(
        script,
        afh,
        "_open_wrangler_arrow_formula_repair",
        "arrow_formula_repair",
        "Evaluate Arrow decimal arithmetic with exact precision and scale.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_formula",
        "formula_op",
        "Apply a binary arithmetic operator to two Pandas operands.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_validate_integer_formula",
        "validate_integer_formula",
        "Check integer formula inputs and results against the portable integer envelope.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_formula_result",
        "formula_result",
        "Evaluate a binary arithmetic formula while preserving integer precision and Arrow decimals.",
    )


def _add_modulo_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_integer_widen_helpers(script)
    script.add_import("from decimal import Decimal")
    script.add_import("from math import isfinite")
    script.add_import("from numbers import Integral, Real")
    _add_live_helper(
        script,
        pe,
        "_pandas_modulo",
        "modulo_values",
        "Compute truncated-division remainder matching live Pandas modulo semantics.",
    )


def _add_round_float_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_helper(
        "round_float",
        [
            "def round_float(series, decimals):",
            '    """Round floating-point values without overflowing extreme magnitudes."""',
            "    dtype = getattr(series.dtype, 'numpy_dtype', series.dtype)",
            "    info = np.finfo(dtype)",
            "    finite = np.isfinite(series).fillna(False)",
            "    safe = finite & (series.abs() <= (float(info.max) / 2) / float(10**decimals))",
            "    return series.where(safe, 0).round(decimals).where(safe, series)",
        ],
    )


def _add_round_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    script.add_import("import math")
    script.add_import("from math import isfinite, isnan")
    script.add_import("from decimal import Decimal")
    _add_live_helper(
        script,
        pe,
        "_pandas_round_integer",
        "round_integer",
        "Round integer values to negative decimal places without overflowing fixed widths.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_round_wide",
        "round_wide",
        "Round wide floating-point values using exact Decimal quantization.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_round_decimal",
        "round_decimal",
        "Round Python or Arrow Decimal values with exact half-even quantization.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_round",
        "round_values",
        "Round numeric columns to the requested decimal places across all Pandas dtypes.",
    )


def _add_floor_ceil_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    script.add_import("from decimal import Decimal")
    _add_live_helper(
        script,
        pe,
        "_pandas_floor_ceil",
        "floor_or_ceil",
        "Compute floor or ceiling for numeric columns while preserving integer and decimal semantics.",
    )


def _add_min_max_scale_helper(script: GeneratedScript) -> None:
    from . import _pandas_min_max_helpers as mmh

    _add_live_helper(
        script,
        mmh,
        "_open_wrangler_min_max_scale",
        "min_max_scale",
        "Scale numeric values linearly into [0, 1], keeping non-finite values missing.",
    )


def _add_dense_rank_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_row_key_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_dense_rank",
        "dense_rank",
        "Assign 1-based dense ranks to non-missing numeric values.",
    )


def _add_parse_datetime_format_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "parse_datetime_format",
        [
            "def parse_datetime_format(series, input_format):",
            '    """Parse a text column using an explicit fixed date layout."""',
            "    if series.dtype == object:",
            "        series = series.where(series.notna(), None)",
            "        text = pd.api.types.infer_dtype(series, skipna=True) in {'string', 'unicode', 'empty'}",
            "    else:",
            "        text = pd.api.types.is_string_dtype(series.dtype) and series.dtype.kind != 'S'",
            "    if not text:",
            (
                "        raise ValueError('Datetime input format requires a text column. Convert the column to Text "
                "first.')"
            ),
            "    fmt, pattern, year_start = {",
            "        'DD/MM/YYYY': ('%d/%m/%Y', r'[0-9]{2}/[0-9]{2}/[0-9]{4}', 6),",
            "        'MM/DD/YYYY': ('%m/%d/%Y', r'[0-9]{2}/[0-9]{2}/[0-9]{4}', 6),",
            "        'YYYY-MM-DD': ('%Y-%m-%d', r'[0-9]{4}-[0-9]{2}-[0-9]{2}', 0),",
            "    }[input_format]",
            (
                "    valid = series.str.fullmatch(pattern, na=False) & series.str.slice(year_start, year_start + "
                "4).ne('0000').fillna(False)"
            ),
            "    return pd.to_datetime(series.where(valid), format=fmt, exact=True, errors='coerce')",
        ],
    )


def _add_datetime_result_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_live_helper(
        script,
        pe,
        "_open_wrangler_datetime_result",
        "datetime_result",
        "Convert or format date and datetime columns across NumPy, Arrow, and object storage.",
    )


def _add_cast_values_helper(script: GeneratedScript) -> None:
    from . import _pandas_cast_helpers as ch

    _add_live_helper(
        script,
        ch,
        "_open_wrangler_cast_values",
        "cast_values",
        "Convert a Series to nullable integer, float, or boolean values.",
    )


def _add_nullable_string_copy_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_scalar_mask_helpers(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_float_nan_mask",
        "float_nan_mask",
        "Return a boolean mask of float NaN entries inside a Series.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_nullable_string_copy",
        "nullable_string_copy",
        "Normalize string and object columns to preserve nullable missing markers.",
    )


def _add_invalid_filter_value_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "invalid_filter_value",
        [
            "def invalid_filter_value(message):",
            '    """Raise ValueError at runtime for an unsupported view-filter value."""',
            "    raise ValueError(message)",
        ],
    )


def _add_require_object_float_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "require_object_float",
        [
            "def require_object_float(series):",
            '    """Ensure exact integer-valued float selection tokens only run on object-numeric columns."""',
            "    if not pd.api.types.is_object_dtype(series.dtype):",
            "        raise ValueError('Float integer selection tokens require an exact object-numeric column.')",
            "    return series",
        ],
    )


def _add_is_reserved_row_id_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "is_reserved_row_id",
        [
            "def is_reserved_row_id(label):",
            '    """Return whether a column label uses Open Wrangler\'s private row-identity prefix."""',
            f"    prefix = {INTERNAL_ROW_ID_PREFIX.casefold()!r}",
            "    if isinstance(label, tuple):",
            "        return bool(label) and isinstance(label[0], str) and label[0].casefold().startswith(prefix)",
            "    return isinstance(label, str) and label.casefold().startswith(prefix)",
        ],
    )


def _add_one_hot_duration_label_helper(script: GeneratedScript) -> None:
    script.add_import("from datetime import timedelta")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "one_hot_label",
        [
            "def one_hot_label(value):",
            '    """Format a one-hot category label, using Python timedelta text for durations."""',
            "    if isinstance(value, pd.Timedelta):",
            "        value = value.asm8",
            "    if isinstance(value, timedelta):",
            "        ticks, scale = (value.days * 86400 + value.seconds) * 1_000_000 + value.microseconds, 1_000_000",
            "    elif isinstance(value, np.timedelta64):",
            "        unit, mult = np.datetime_data(value.dtype)",
            (
                "        scales = {'W': (604800, 1), 'D': (86400, 1), 'h': (3600, 1), 'm': (60, 1), 's': (1, 1), "
                "'ms': (1, 1_000), 'us': (1, 1_000_000), 'ns': (1, 1_000_000_000)}"
            ),
            "        if unit not in scales:",
            "            return str(value)",
            "        factor, scale = scales[unit]",
            "        ticks = int(value.view(np.int64)) * mult * factor",
            "    else:",
            "        return f'{value}'",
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
    script.add_import("from datetime import timedelta")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "duration_to_text",
        [
            "def duration_to_text(series):",
            '    """Format duration values as Python timedelta text, adding nanoseconds when needed."""',
            "    scales = {",
            "        'W': (604800, 1), 'D': (86400, 1), 'h': (3600, 1), 'm': (60, 1), 's': (1, 1),",
            "        'ms': (1, 1_000), 'us': (1, 1_000_000), 'ns': (1, 1_000_000_000),",
            "    }",
            "    out = []",
            "    for value in series.tolist():",
            "        if pd.isna(value):",
            "            out.append(None)",
            "            continue",
            "        if isinstance(value, pd.Timedelta):",
            "            value = value.asm8",
            "        if isinstance(value, timedelta):",
            (
                "            ticks, scale = (value.days * 86400 + value.seconds) * 1_000_000 "
                "+ value.microseconds, 1_000_000"
            ),
            "        elif isinstance(value, np.timedelta64):",
            "            unit, mult = np.datetime_data(value.dtype)",
            "            factor, scale = scales[unit]",
            "            ticks = int(value.view(np.int64)) * mult * factor",
            "        else:",
            "            out.append(str(value))",
            "            continue",
            "        days, rem = divmod(ticks, 86_400 * scale)",
            "        secs, frac = divmod(rem, scale)",
            "        mins, sec = divmod(secs, 60)",
            "        hr, mn = divmod(mins, 60)",
            "        text = f'{hr}:{mn:02d}:{sec:02d}'",
            "        if frac:",
            "            digits = 6",
            "            while frac * 10**digits % scale:",
            "                digits += 3",
            "            text += '.' + str(frac * 10**digits // scale).rjust(digits, '0')",
            "        out.append(f\"{days} day{'' if abs(days) == 1 else 's'}, {text}\" if days else text)",
            "    return pd.Series(out, index=series.index, name=series.name, dtype='string')",
        ],
    )


def _add_one_hot_encode_helper(script: GeneratedScript, *, use_scalar_values: bool = True) -> None:
    if use_scalar_values:
        _add_scalar_values_helper(script)
    _add_is_reserved_row_id_helper(script)
    script.add_import("from collections import Counter")
    script.add_import("import pandas as pd")
    series_line = (
        "        series = scalar_values(df.iloc[:, pos])" if use_scalar_values else "        series = df.iloc[:, pos]"
    )
    script.add_helper(
        "one_hot_encode",
        [
            "def one_hot_encode(df, targets, separator, drop_original, *, positional, label_fn=None):",
            '    """Expand selected columns into sorted int8 indicator columns."""',
            "    pairs = targets if positional else [(df.columns.get_loc(name), name) for name in targets]",
            "    positions = [pos for pos, _ in pairs]",
            (
                "    existing = {str(col) for pos, col in enumerate(df.columns) if not drop_original or pos not in "
                "positions}"
            ),
            "    parts = []",
            "    for pos, col_name in pairs:",
            series_line,
            "        values = sorted(pd.unique(series[series.notna()]), key=label_fn or str)",
            (
                "        outputs = [(value, f'{col_name}{separator}{value if label_fn is None else label_fn(value)}') "
                "for value in values if (str(value) if label_fn is None else label_fn(value))]"
            ),
            "        generated = [name for _, name in outputs]",
            f"        if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in generated):",
            (
                "            raise ValueError(\"One-hot encoding would create Open Wrangler's "
                'reserved private row-identity column.")'
            ),
            (
                "        collisions = sorted(existing.intersection(generated) | {name for name, count in "
                "Counter(generated).items() if count > 1})"
            ),
            "        if collisions:",
            (
                "            raise ValueError('One-hot encoding would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            (
                "        parts.extend(series.eq(value).fillna(False).astype('int8').rename(name) for value, name in "
                "outputs)"
            ),
            "        existing.update(generated)",
            "    encoded = pd.concat(parts, axis=1) if parts else pd.DataFrame(index=df.index)",
            "    order = sorted(range(encoded.shape[1]), key=lambda pos: str(encoded.columns[pos]))",
            "    encoded = encoded.iloc[:, order]",
            (
                "    base = df.iloc[:, [pos for pos in range(df.shape[1]) if pos not in positions]].copy() if "
                "drop_original else df"
            ),
            "    if encoded.shape[1] == 0 and not any(not is_reserved_row_id(col) for col in base.columns):",
            "        raise ValueError('A transformation must leave at least one visible column.')",
            "    return pd.concat([base, encoded], axis=1)",
        ],
    )


def _add_multi_label_binarize_helper(script: GeneratedScript, *, use_string_values: bool = True) -> None:
    if use_string_values:
        _add_string_values_helper(script)
    _add_is_reserved_row_id_helper(script)
    script.add_import("from collections import Counter")
    script.add_import("import pandas as pd")
    text_line = (
        "    text = string_values(source).fillna('')"
        if use_string_values
        else "    text = source.astype('string').fillna('')"
    )
    script.add_helper(
        "multi_label_binarize",
        [
            "def multi_label_binarize(df, source, delimiter, prefix, drop_target):",
            '    """Split delimited labels into sorted int8 indicator columns."""',
            text_line,
            "    split = text.str.split(delimiter, regex=False)",
            "    labels = sorted({label for items in split for label in items if label})",
            "    row_sets = [set(items) for items in split]",
            (
                "    encoded = pd.DataFrame({f'{prefix}{label}': [1 if label in items else 0 for items in row_sets] "
                "for label in labels}, index=source.index, dtype='int8')"
            ),
            "    if drop_target is None:",
            "        base = df",
            "    elif isinstance(drop_target, int):",
            "        base = df.iloc[:, [item for item in range(df.shape[1]) if item != drop_target]].copy()",
            "    else:",
            "        base = df.drop(columns=[drop_target])",
            "    generated = [str(col) for col in encoded.columns]",
            f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in generated):",
            (
                "        raise ValueError(\"Multi-label binarization would create Open Wrangler's "
                'reserved private row-identity column.")'
            ),
            (
                "    collisions = sorted((set(map(str, base.columns)) & set(generated)) | {name for name, count in "
                "Counter(generated).items() if count > 1})"
            ),
            "    if collisions:",
            (
                "        raise ValueError('Multi-label binarization would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if not generated and not any(not is_reserved_row_id(col) for col in base.columns):",
            "        raise ValueError('A transformation must leave at least one visible column.')",
            "    return pd.concat([base, encoded], axis=1)",
        ],
    )


def _add_pivot_longer_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "pivot_longer",
        [
            "def pivot_longer(df, positions, names, label_column, value_column):",
            '    """Unpivot selected columns into label and value columns."""',
            "    outputs = [label_column, value_column]",
            "    def output_key(value):",
            '        """Fold a column name for case-insensitive collision checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c for "
                "c in value)"
            ),
            "    output_keys = [output_key(name) for name in outputs]",
            "    existing = {output_key(str(col)): str(col) for col in df.columns}",
            "    if len(set(output_keys)) != len(output_keys):",
            "        raise ValueError('Pivot-longer output names must differ case-insensitively.')",
            f"    if any(name.casefold().startswith({INTERNAL_ROW_ID_PREFIX.casefold()!r}) for name in outputs):",
            (
                "        raise ValueError(\"Pivot longer would create Open Wrangler's "
                'reserved private row-identity column.")'
            ),
            "    collisions = [existing[key] for key in output_keys if key in existing]",
            "    if collisions:",
            "        raise ValueError('Pivot longer would create duplicate column names: ' + ', '.join(collisions))",
            "    first_dtype = df.dtypes.iloc[positions[0]]",
            "    if any(not pd.api.types.is_dtype_equal(first_dtype, df.dtypes.iloc[pos]) for pos in positions[1:]):",
            "        raise ValueError('Pivot-longer columns must have one exactly compatible Pandas dtype.')",
            "    if len(df) and len(df) > 2_147_483_647 // len(positions):",
            "        raise ValueError('Pivot longer would exceed the portable 2,147,483,647-row limit.')",
            "    selected = set(positions)",
            "    unselected = [pos for pos in range(df.shape[1]) if pos not in selected]",
            "    fragments = []",
            "    for pos, name in zip(positions, names):",
            "        fragment = df.iloc[:, unselected].reset_index(drop=True).copy()",
            "        if any(isinstance(col, tuple) for col in fragment.columns):",
            "            fragment.columns = pd.Index(list(fragment.columns), dtype='object', tupleize_cols=False)",
            "        fragment[label_column] = pd.Series([name] * len(df), dtype='string')",
            "        fragment[value_column] = df.iloc[:, pos].reset_index(drop=True)",
            "        fragments.append(fragment)",
            "    return pd.concat(fragments, axis=0, ignore_index=True)",
        ],
    )


def _add_group_key_helpers(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_row_key_helper(script)
    _add_scalar_mask_helpers(script)
    _add_semantic_type_helper(script)
    _add_integer_widen_helpers(script)
    _add_nullable_string_copy_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_group_nulls",
        "group_nulls",
        "Apply null markers to grouped output Series while preserving storage.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_group_key",
        "group_key",
        "Normalize a group-key Series after grouping.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_factorize_group_key",
        "factorize_group_key",
        "Factorize a group-key column using exact numeric keys.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_prepare_group_key",
        "prepare_group_key",
        "Prepare a Series as a group key, returning codes and uniques when factorized.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_restore_group_key",
        "restore_group_key",
        "Restore original group-key values after grouping.",
    )


def _add_pivot_wider_helper(script: GeneratedScript) -> None:
    from .. import pivot_longer as pl_mod
    from .. import pivot_wider as pw_mod
    from . import _pandas_pivot_helpers as ph
    from . import pandas_engine as pe

    _add_group_key_helpers(script)
    _add_is_reserved_row_id_helper(script)
    _add_live_helper(
        script,
        pl_mod,
        "portable_pivot_longer_name_key",
        "pivot_longer_name_key",
        "Fold a pivot-longer output name for case-insensitive collision checks.",
    )
    _add_live_helper(
        script,
        pw_mod,
        "portable_pivot_wider_name_key",
        "pivot_name_key",
        "Fold a pivot output name for case-insensitive collision checks.",
    )
    _add_live_helper(
        script,
        pw_mod,
        "pivot_wider_key_value",
        "pivot_key_value",
        "Decode a declared pivot-wider key value.",
    )
    _add_live_helper(
        script,
        ph,
        "_open_wrangler_nullable_pivot_series",
        "nullable_pivot_series",
        "Allocate a nullable output Series matching the pivoted values dtype.",
    )
    _add_live_helper(
        script,
        ph,
        "_open_wrangler_pivot_wider_names_valid",
        "pivot_wider_names_valid",
        "Return whether every namesFrom entry matches a declared pivot key.",
    )
    _add_live_helper(
        script,
        ph,
        "_open_wrangler_pivot_wider_result",
        "pivot_wider_result",
        "Assemble the wide pivoted DataFrame from prepared identifier groups.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_pivot_wider_identifier_frame",
        "pivot_wider_identifier_frame",
        "Prepare identifier columns for pivot-wider grouping.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_validate_pivot_wider",
        "validate_pivot_wider",
        "Validate pivot-wider names, identifiers, and duplicate keys.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_pivot_wider",
        "pivot_wider",
        "Pivot unique identifier-and-key rows into declared output columns.",
    )


def _add_lookup_helpers(script: GeneratedScript) -> None:
    from .. import lookup as lookup_mod
    from . import _pandas_lookup_helpers as lh

    _add_semantic_type_helper(script)
    _add_live_helper(
        script,
        lookup_mod,
        "check_lookup_columns",
        "check_lookup_columns",
        "Validate lookup key and output column compatibility and collisions.",
    )
    _add_live_helper(
        script,
        lookup_mod,
        "lookup_duplicate_message",
        "lookup_duplicate_message",
        "Format the error message for a duplicate lookup key row.",
    )
    _add_live_helper(
        script,
        lh,
        "_open_wrangler_read_lookup",
        "read_lookup",
        "Read a CSV, TSV, Parquet, or JSONL lookup file with nullable Pandas dtypes.",
    )
    _add_live_helper(
        script,
        lh,
        "_open_wrangler_lookup_columns",
        "lookup_columns",
        "Append columns matched by exact unique lookup keys while preserving row order.",
    )


def _add_replace_text_matches_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_import("import pandas as pd")
    script.add_helper(
        "replace_text_matches",
        [
            "def replace_text_matches(series, pattern, replacement, whole_cell, row=None):",
            '    """Replace matching text in a text column while preserving its dtype."""',
            "    if row is not None and not 0 <= row < len(series):",
            "        raise ValueError(f'Replace targets row {row + 1:,}, but the dataframe has {len(series):,} rows.')",
            "    matcher = re.compile(pattern)",
            "    def update(value):",
            '        """Replace matches in a single non-missing string value."""',
            "        if value is None or value is pd.NA:",
            "            return value",
            "        text = value if isinstance(value, str) else str(value)",
            "        if whole_cell:",
            "            return replacement if matcher.fullmatch(text) else value",
            "        replaced, count = matcher.subn(lambda _: replacement, text)",
            "        return replaced if count else value",
            "    if row is None:",
            "        updated = series.map(update, na_action='ignore')",
            "        return updated.astype(series.dtype) if updated.dtype != series.dtype else updated",
            "    result = series.copy()",
            "    result.iloc[row] = update(result.iloc[row])",
            "    return result",
        ],
    )


def _add_replace_pattern_helper(script: GeneratedScript) -> None:
    from . import base as base_mod

    _add_live_helper(
        script,
        base_mod,
        "_open_wrangler_replace_pattern",
        "replace_pattern",
        "Build the ASCII case-folding regex pattern used by Replace Matches.",
    )


def _add_replace_matches_helper(script: GeneratedScript) -> None:
    from . import _pandas_replace_matches_helpers as rmh

    _add_live_helper(
        script,
        rmh,
        "_open_wrangler_replace_matches",
        "replace_matches",
        "Replace Find matches in one column's cells and parse each updated cell back.",
    )


def _add_fill_text_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "fill_text",
        [
            "def fill_text(series, value):",
            '    """Fill missing values in a text or categorical text column."""',
            "    if isinstance(series.dtype, pd.CategoricalDtype):",
            "        if value not in series.dtype.categories:",
            "            series = series.cat.add_categories([value])",
            "        return series.fillna(value)",
            "    return series.fillna(value)",
        ],
    )


def _add_fill_base_helpers(script: GeneratedScript) -> None:
    from . import base as base_mod
    from . import pandas_engine as pe

    _add_scalar_values_helper(script)
    _add_scalar_mask_helpers(script)
    _add_numeric_key_helper(script)
    _add_semantic_type_helper(script)
    script.add_import("from collections import Counter")
    script.add_import("from datetime import date, datetime")
    script.add_import("from decimal import Decimal, Inexact, InvalidOperation, localcontext")
    script.add_import("from math import isfinite, isnan")
    script.add_import("from numbers import Integral, Real")
    script.add_import("import math")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "decode_fill_value",
        [
            "def decode_fill_value(replacement):",
            '    """Return the pre-decoded literal replacement value from a fill specification."""',
            "    return replacement['value']",
        ],
    )
    _add_live_helper(
        script,
        base_mod,
        "decimal_at_scale",
        "decimal_at_scale",
        "Quantize a Decimal fill value to the column precision and scale without rounding.",
    )
    _add_live_helper(
        script,
        base_mod,
        "datetime_is_aware",
        "datetime_is_aware",
        "Return whether a datetime scalar carries a UTC offset.",
    )
    _add_live_helper(
        script,
        base_mod,
        "require_datetime_fill_awareness",
        "require_datetime_fill_awareness",
        "Require datetime fill values to match the target column timezone awareness.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_temporal_array",
        "arrow_temporal_array",
        "Extract the underlying PyArrow temporal array from an Arrow-backed Series.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_present_values",
        "present_values",
        "Return the non-missing values of a Series as a Python list.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_decimal_spec",
        "column_decimal_spec",
        "Return precision and scale for a Decimal Series.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_datetime_awareness",
        "column_datetime_awareness",
        "Return whether an object datetime Series holds timezone-aware values.",
    )


def _add_fill_statistic_helpers(script: GeneratedScript) -> None:
    from . import base as base_mod
    from . import pandas_engine as pe

    _add_fill_base_helpers(script)
    _add_live_helper(
        script,
        base_mod,
        "safe_float_midpoint",
        "safe_float_midpoint",
        "Compute the overflow-safe midpoint of two finite floating-point numbers.",
    )
    _add_live_helper(
        script,
        base_mod,
        "exact_integer_median",
        "exact_integer_median",
        "Compute the exact median of a non-empty list of Python integers.",
    )
    _add_live_helper(
        script,
        base_mod,
        "exact_decimal_median",
        "exact_decimal_median",
        "Compute the exact median of a non-empty list of Decimal values.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_fill_statistic",
        "fill_statistic",
        "Compute mean, median, or most frequent fill value for a Series.",
    )


def _add_fill_value_helper(script: GeneratedScript, *, include_statistics: bool = False) -> None:
    from . import pandas_engine as pe

    _add_fill_base_helpers(script)
    if include_statistics:
        _add_fill_statistic_helpers(script)
        script.helpers.pop("fill_missing_value", None)
        _add_live_helper(
            script,
            pe,
            "_pandas_fill_missing",
            "fill_missing_value",
            "Fill missing values in a Series with a literal or summary statistic.",
        )
    elif "fill_missing_value" not in script.helpers:
        script.add_import("from decimal import Decimal")
        script.add_import("import pandas as pd")
        script.add_helper(
            "fill_missing_value",
            [
                "def fill_missing_value(series, replacement):",
                '    """Fill missing values in a Series with a typed replacement value."""',
                "    original = series",
                "    series = scalar_values(series)",
                "    missing = null_mask(series) | nan_mask(series)",
                "    semantic_type = column_semantic_type(series)",
                "    fill_value = decode_fill_value(replacement)",
                "    if semantic_type == 'decimal':",
                (
                    "        precision, scale = column_decimal_spec(series, [v for v, m in zip(series.array, "
                    "missing.array, strict=True) if not m])"
                ),
                "        fill_value = decimal_at_scale(Decimal(fill_value), precision, scale)",
                "    elif semantic_type == 'datetime':",
                "        fill_value = require_datetime_fill_awareness(fill_value, column_datetime_awareness(series))",
                "    if not bool(missing.any()):",
                "        return original.copy()",
                (
                    "    target = series.astype('string') if isinstance(series.dtype, pd.CategoricalDtype) else "
                    "series.copy()"
                ),
                "    try:",
                "        return target.mask(missing, fill_value)",
                "    except (TypeError, ValueError) as error:",
                (
                    "        raise ValueError(f'The replacement value is incompatible with the selected Pandas "
                    "column: {error}') from error"
                ),
            ],
        )


def _add_fill_fallback_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_fill_value_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_fill_missing_from_columns",
        "fill_from_columns",
        "Fill missing values in a column from the first non-missing fallback column.",
    )


def _add_fill_directional_helper(script: GeneratedScript) -> None:
    from . import _pandas_directional_fill_helpers as dfh
    from . import pandas_engine as pe

    _add_sort_order_helper(script)
    _add_take_rows_helper(script)
    _add_scalar_mask_helpers(script)
    _add_live_helper(
        script,
        dfh,
        "_open_wrangler_fill_directional_gaps",
        "fill_directional_gaps",
        "Map each ordered row to its directional fill anchor within max_gap.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_fill_missing_directional",
        "fill_directional",
        "Forward- or backward-fill missing runs in the requested row order.",
    )


def _add_fill_grouped_helper(script: GeneratedScript) -> None:
    from . import pandas_engine as pe

    _add_fill_statistic_helpers(script)
    _add_group_key_helpers(script)
    _add_take_rows_helper(script)
    _add_live_helper(
        script,
        pe,
        "_pandas_grouped_identity_required",
        "grouped_identity_required",
        "Return whether grouped fill keys require exact object scalar identity.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_grouped_scalar_identity",
        "grouped_scalar_identity",
        "Return exact hashable identity for a scalar stored in an object key column.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_fill_missing_grouped_statistic",
        "fill_grouped_statistic",
        "Fill missing values using per-group mean, median, or most frequent value.",
    )


def _add_fill_linear_helper(script: GeneratedScript) -> None:
    from . import _pandas_linear_fill_helpers as lfh
    from . import pandas_engine as pe

    _add_sort_order_helper(script)
    _add_take_rows_helper(script)
    _add_scalar_mask_helpers(script)
    _add_semantic_type_helper(script)
    script.add_import("from decimal import Decimal, Inexact, Rounded, getcontext, localcontext")
    script.add_import("from math import isfinite")
    script.add_import("from numbers import Integral")
    _add_live_helper(
        script,
        pe,
        "_pandas_arrow_temporal_array",
        "arrow_temporal_array",
        "Extract the underlying PyArrow temporal array from an Arrow-backed Series.",
    )
    _add_live_helper(
        script,
        lfh,
        "_open_wrangler_finite_interpolation_anchor",
        "finite_interpolation_anchor",
        "Return whether an anchor value is finite and usable for linear interpolation.",
    )
    _add_live_helper(
        script,
        lfh,
        "_open_wrangler_linear_interpolation_weight",
        "linear_interpolation_weight",
        "Compute the normalized interpolation weight between left and right coordinates.",
    )
    _add_live_helper(
        script,
        lfh,
        "_open_wrangler_fill_linear_gaps",
        "fill_linear_gaps",
        "Fill bracketed numeric gaps in ordered data via linear interpolation.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_linear_coordinate_values",
        "linear_coordinate_values",
        "Validate and extract ordered numeric or temporal interpolation coordinates.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_native_linear_coordinates",
        "native_linear_coordinates",
        "Extract native NumPy coordinate arrays when fast linear interpolation applies.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_fill_float64_linear_gaps",
        "fill_float64_linear_gaps",
        "Vectorized linear interpolation for native float64 series and coordinates.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_fill_missing_linear_interpolation",
        "fill_linear_interpolation",
        "Linearly interpolate bracketed numeric gaps ordered by a coordinate column.",
    )


def _add_group_by_helper(script: GeneratedScript) -> None:
    from . import _pandas_group_sum_helpers as gsh
    from . import pandas_engine as pe

    _add_group_key_helpers(script)
    script.add_import("from decimal import MAX_EMAX, MIN_EMIN, Decimal, localcontext")
    _add_live_helper(
        script,
        pe,
        "_pandas_present_values",
        "present_values",
        "Return the non-missing values of a Series as a Python list.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_group_aggregation_semantics",
        "group_aggregation_semantics",
        "Return Pandas aggregation method and type-preservation flags for an operation.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_ordered_aggregate_input",
        "ordered_aggregate_input",
        "Prepare a Series for ordered min/max aggregation.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_integer_aggregate_input",
        "integer_aggregate_input",
        "Convert integer values to Decimal for exact nullable min/max/first/last aggregation.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_restore_integer_aggregate",
        "restore_integer_aggregate",
        "Restore nullable integer aggregation results from Decimal intermediates.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_float_decimal_aggregate",
        "float_decimal_aggregate",
        "Convert Decimal average/median/std results to nullable floats.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_exact_decimal_sum",
        "exact_decimal_sum",
        "Sum Decimal values in a group using exact 38-digit precision.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_decimal_zero",
        "decimal_zero",
        "Return a zero Decimal matching the input column's scale.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_normalize_decimal_sum",
        "normalize_decimal_sum",
        "Fill empty-group Decimal sums with the input column's scaled zero.",
    )
    _add_live_helper(
        script,
        gsh,
        "_open_wrangler_native_int64_sum_is_safe",
        "native_int64_sum_is_safe",
        "Return whether summing an integer Series cannot overflow int64.",
    )
    _add_live_helper(
        script,
        pe,
        "_pandas_group_by_positions",
        "group_by",
        "Group rows by key columns and compute exact per-group aggregations.",
        extra_renames={"_pandas_group_aggregation_semantics": "group_aggregation_semantics"},
    )


def _add_custom_code_helpers(script: GeneratedScript) -> None:
    script.add_import("import builtins as python_builtins")
    script.add_import("from copy import deepcopy")
    script.add_import("import pandas as pd")
    prelude = [line for line in custom_code_prelude_lines() if line and not line.startswith("import builtins")]
    compile_lines = _ensure_single_line_docstring(prelude, "Compile Custom Code into its isolated wrapper function.")
    script.add_helper("compile_custom_code", compile_lines)
    script.add_helper(
        "isolate_objects",
        [
            "def isolate_objects(frame):",
            '    """Deep-copy object columns before Custom Code so user mutations cannot alias caller data."""',
            "    result = frame.copy(deep=True)",
            "    for position in range(result.shape[1]):",
            "        if pd.api.types.is_object_dtype(result.dtypes.iloc[position]):",
            (
                "            result.isetitem(position, pd.Series([deepcopy(v) for v in result.iloc[:, "
                "position].array], index=result.index, name=result.columns[position], dtype=object))"
            ),
            "    return result",
        ],
    )


def _ensure_single_line_docstring(lines: list[str], fallback: str) -> list[str]:
    try:
        node = ast.parse("\n".join(lines)).body[0]
        if isinstance(node, ast.FunctionDef):
            doc = ast.get_docstring(node, clean=False)
            if doc and "\n" not in doc.strip():
                return lines
    except SyntaxError:
        pass
    return [lines[0], f'    """{fallback}"""', *lines[1:]]


def _add_text_values_helper(script: GeneratedScript) -> None:
    script.add_import("from uuid import UUID")
    script.add_helper(
        "text_values",
        [
            "def text_values(series):",
            '    """Normalize UUID values in object text columns without coercing other scalar types."""',
            "    if series.dtype == object and any(isinstance(v, UUID) for v in series.array):",
            "        return series.map(lambda v: str(v) if isinstance(v, UUID) else v)",
            "    return series",
        ],
    )


def _add_text_sort_key_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "text_sort_key",
        [
            "def text_sort_key(series):",
            '    """Convert categorical or mixed object text columns to comparable strings for sorting."""',
            "    if isinstance(series.dtype, pd.CategoricalDtype):",
            "        return series.astype('string')",
            (
                "    if series.dtype == object and any(v is not None and not isinstance(v, str) and not pd.isna(v) "
                "for v in series.array):"
            ),
            "        return series.map(lambda v: None if v is None or pd.isna(v) else str(v))",
            "    return series",
        ],
    )


def _add_compact_group_by_helper(script: GeneratedScript, *, include_int_sum: bool = False) -> None:
    from . import _pandas_group_sum_helpers as gsh

    script.add_import("import pandas as pd")
    if include_int_sum:
        _add_live_helper(
            script,
            gsh,
            "_open_wrangler_native_int64_sum_is_safe",
            "native_int64_sum_is_safe",
            "Return whether summing an int64 Series cannot overflow signed 64-bit integers.",
        )
    widen_lines = (
        [
            "    widened = set()",
            "    for i, (_, op, _, family) in enumerate(agg_specs):",
            "        idx = key_count + i",
            "        if op == 'sum' and family == 'integer' and not native_int64_sum_is_safe(work.iloc[:, idx]):",
            "            widened.add(i)",
            (
                "            work.isetitem(idx, pd.Series([None if pd.isna(v) else int(v) for v in work.iloc[:, "
                "idx].array], index=work.index, dtype=object))"
            ),
        ]
        if include_int_sum
        else []
    )
    sum_normalize_lines = (
        [
            "        if op == 'sum' and family == 'integer':",
            "            if i in widened:",
            "                vals = [None if pd.isna(v) else int(v) for v in col.array]",
            "                if any(v is not None and abs(v) >= 10**38 for v in vals):",
            "                    raise ValueError('Integer sum exceeded the portable 38-digit integer envelope.')",
            "                if all(v is None or -(2**63) <= v < 2**63 for v in vals):",
            "                    result.isetitem(pos, pd.Series(vals, index=result.index, dtype='Int64'))",
            "                else:",
            "                    result.isetitem(pos, pd.Series(vals, index=result.index, dtype=object))",
            "            else:",
            "                result.isetitem(pos, col.astype('Int64'))",
        ]
        if include_int_sum
        else []
    )
    script.add_helper(
        "group_by_summary",
        [
            "def group_by_summary(df, keys, agg_specs):",
            '    """Group rows by key columns and aggregate native scalar columns cleanly."""',
            "    import builtins",
            (
                "    op_map = {'count': 'count', 'sum': 'sum', 'mean': 'mean', 'median': 'median', 'min': 'min', "
                "'max': 'max', 'first': 'first', 'last': 'last', 'std': 'std', 'nUnique': 'nunique'}"
            ),
            "    key_count = builtins.len(keys)",
            "    selected = [df[key] for key in keys] + [df[col] for col, _, _, _ in agg_specs]",
            "    work = pd.concat(selected, axis=1)",
            "    work.columns = list(range(builtins.len(selected)))",
            *widen_lines,
            "    named = {alias: (key_count + i, op_map[op]) for i, (_, op, alias, _) in enumerate(agg_specs)}",
            "    grouped = work.groupby(list(range(key_count)), dropna=False, sort=False, observed=True)",
            "    result = grouped.agg(**named).reset_index()",
            "    result.columns = [*keys, *(alias for _, _, alias, _ in agg_specs)]",
            "    for pos, key in enumerate(keys):",
            "        col = result.iloc[:, pos]",
            "        if isinstance(col.dtype, pd.StringDtype):",
            "            result.isetitem(pos, col.astype('string'))",
            "        elif pd.api.types.is_integer_dtype(col.dtype):",
            "            result.isetitem(pos, col.astype('Int64'))",
            "    for i, (_, op, _, family) in enumerate(agg_specs):",
            "        pos = key_count + i",
            "        col = result.iloc[:, pos]",
            *sum_normalize_lines,
            f"        {'elif' if include_int_sum else 'if'} op == 'sum' and family == 'float':",
            "            result.isetitem(pos, col.astype('Float64'))",
            "        elif op in {'mean', 'median', 'std'}:",
            "            empty = grouped[key_count + i].count().reset_index(drop=True).eq(0)",
            "            result.isetitem(pos, col.astype('Float64').mask(empty, pd.NA))",
            "        elif op in {'min', 'max', 'first', 'last'} and family == 'integer':",
            "            result.isetitem(pos, col.astype('Int64'))",
            "        elif op in {'min', 'max', 'first', 'last'} and family == 'float':",
            "            result.isetitem(pos, col.astype('Float64'))",
            "    return result",
        ],
    )


def _prune_unused_helpers(script: GeneratedScript) -> None:
    """Drop any nested helper that is unreachable from the script body."""

    if not script.helpers:
        return

    # Compute identifiers referenced by each helper and by the script blocks.
    def refs_in(lines: Sequence[str]) -> set[str]:
        tree = ast.parse("\n".join(lines))
        return {node.id for node in ast.walk(tree) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)}

    block_refs: set[str] = set()
    for block in script.blocks:
        block_refs.update(refs_in(block))

    helper_refs = {name: refs_in(lines) for name, lines in script.helpers.items()}
    reachable: set[str] = set()
    queue = [name for name in script.helpers if name in block_refs]
    while queue:
        current = queue.pop()
        if current in reachable:
            continue
        reachable.add(current)
        for dep in helper_refs.get(current, ()):
            if dep in script.helpers and dep not in reachable:
                queue.append(dep)
    script.helpers = {name: lines for name, lines in script.helpers.items() if name in reachable}


def _prune_unused_imports(script: GeneratedScript) -> None:
    """Drop any import line whose bound names are not referenced in the rendered function body."""

    code = script.render("df")
    tree = ast.parse(code)
    entry = tree.body[0]
    assert isinstance(entry, ast.FunctionDef)
    loaded = {node.id for node in ast.walk(entry) if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)}
    kept: list[str] = []
    for line in script.imports:
        stmt = ast.parse(line).body[0]
        if isinstance(stmt, ast.Import):
            if any((alias.asname or alias.name.split(".")[0]) in loaded for alias in stmt.names):
                kept.append(line)
        elif isinstance(stmt, ast.ImportFrom):
            used = [alias for alias in stmt.names if (alias.asname or alias.name) in loaded]
            if used:
                names = ", ".join(f"{alias.name} as {alias.asname}" if alias.asname else alias.name for alias in used)
                kept.append(f"from {stmt.module} import {names}")
        else:
            kept.append(line)
    script.imports = kept


def _restore_custom_code_literals(rendered: str, plan: Sequence[Mapping[str, Any]]) -> str:
    """Keep Custom Code triple-quoted literals unindented so multiline strings preserve exact indentation."""

    for _index, step in enumerate(plan):
        if step["kind"] != "customCode":
            continue
        source = str(step["params"]["code"]).replace("\\", "\\\\").replace('"', '\\"')
        indented_block = "\n".join(f"    {line}" if line else "" for line in f'"""{source}"""'.splitlines())
        raw_block = f'"""{source}"""'
        rendered = rendered.replace(indented_block, raw_block, 1)
    return rendered
