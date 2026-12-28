"""Compile bound Pandas cleaning plans into readable Python scripts."""

from __future__ import annotations

import ast
import math
import re
import sys
from collections.abc import Iterable, Iterator, Mapping, Sequence
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

from ..custom_code_scope import (
    custom_code_definition_lines,
    custom_code_prelude_lines,
    custom_code_step_lines,
)
from ..expression_ir import expression_node_type
from ..operations import formula_scalar_value, formula_terms
from ..portable_regex import (
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
    portable_regex_contract,
)
from ._generated_script import GeneratedScript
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
    is_bound_column_reference,
    selected_bound_columns,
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
        "expression",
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
        "extractDatetimePart",
        "truncateDatetime",
        "dateDiff",
        "dateAdd",
        "convertTimezone",
        "windowFunction",
        "binColumn",
        "groupBy",
        "byExample",
        "sliceRows",
        "combineColumns",
        "appendFile",
        "joinTables",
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
    custom_code_added = False

    if not plan:
        return script.render("df.copy()")

    needs_initial_copy = _plan_needs_initial_copy(plan, positional=positional)
    copied = False

    for index, step in enumerate(plan):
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

    script.prune_unused_helpers()
    script.prune_unused_imports()
    return script.render("df")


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


def _iter_bound_references(value: Any) -> Iterator[Mapping[str, Any]]:
    if is_bound_column_reference(value):
        yield value
    elif isinstance(value, Mapping):
        for item in value.values():
            yield from _iter_bound_references(item)
    elif isinstance(value, list):
        for item in value:
            yield from _iter_bound_references(item)


def _active_bound_references(step: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    """Return bound column references actually read by the step (skipping unused byExample sourceColumns)."""

    if step["kind"] == "byExample" and step["params"]["program"]["kind"] == "literal":
        return []
    return list(_iter_bound_references(step["params"]))


def _plan_needs_initial_copy(plan: Sequence[Mapping[str, Any]], *, positional: bool) -> bool:
    first_replaces = {
        "selectColumns",
        "dropColumns",
        "filterRows",
        "sliceRows",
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


# AST sanitizer for adapting live runtime helpers on exotic paths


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
    "_pandas_slice_positions": "slice_positions",
    "_pandas_combine_text": "combine_text",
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
    "_open_wrangler_append_rows": "append_rows",
    "_open_wrangler_live_dataframe": "live_dataframe",
    "_pandas_replace_matches": "replace_matches",
    "_open_wrangler_replace_matches": "replace_matches",
    "_open_wrangler_replace_pattern": "replace_pattern",
    "_pandas_cast_values": "cast_values",
    "_open_wrangler_cast_values": "cast_values",
    "_pandas_min_max_scale": "min_max_scale",
    "_open_wrangler_min_max_scale": "min_max_scale",
    "_open_wrangler_datetime_result": "datetime_result",
    "_open_wrangler_zone_info": "zone_info",
    "_open_wrangler_localize_wall": "localize_wall",
    "_open_wrangler_temporal_read": "temporal_read",
    "_open_wrangler_temporal_build": "temporal_build",
    "_open_wrangler_extract_datetime_part": "extract_datetime_part",
    "_open_wrangler_truncate_datetime": "truncate_datetime",
    "_open_wrangler_date_diff": "date_difference",
    "_open_wrangler_date_add": "add_datetime",
    "_open_wrangler_convert_timezone": "convert_timezone",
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


def _module_function_sources(module: Any) -> dict[str, str]:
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
    return table


def _resolve_defining_source(module: Any, func_name: str) -> tuple[Any, str]:
    if func_name in _module_function_sources(module):
        return module, func_name
    target = getattr(module, func_name, None)
    if target is not None:
        defining_name = getattr(target, "__module__", None)
        if defining_name and defining_name in sys.modules:
            defining_module = sys.modules[defining_name]
            if getattr(defining_module, "__file__", None):
                return defining_module, getattr(target, "__name__", func_name)
    return module, func_name


def _source_from_module(module: Any, func_name: str) -> str:
    defining_module, defining_func_name = _resolve_defining_source(module, func_name)
    return _module_function_sources(defining_module)[defining_func_name]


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
    defining_module, defining_func_name = _resolve_defining_source(module, func_name)
    path = Path(defining_module.__file__).resolve()
    cache_key = (path, defining_func_name, name)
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


# Step compilation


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

    if kind == "sliceRows":
        from . import pandas_engine as pe

        mode = str(params["mode"])
        if not positional and mode == "first":
            return [f"df = df.iloc[:{int(params['count'])}].copy()"]
        if not positional and mode == "last":
            count = int(params["count"])
            return [f"df = df.iloc[-{count}:].copy()" if count > 0 else "df = df.iloc[:0].copy()"]
        stratify_raw = _ref_raw_type(params["stratifyColumn"]) if "stratifyColumn" in params else None
        needs_take_rows = positional or _is_arrow_dict_raw(stratify_raw)
        if needs_take_rows:
            _add_take_rows_helper(script)
        _add_live_helper(
            script,
            pe,
            "_pandas_slice_positions",
            "slice_positions",
            "Return source row positions for a first, last, or deterministic random sample.",
        )
        call_args = ["len(df)", repr(mode)]
        if "count" in params:
            call_args.append(f"count={int(params['count'])}")
        if "percentage" in params:
            call_args.append(f"percentage={float(params['percentage'])!r}")
        if "seed" in params:
            call_args.append(f"seed={int(params['seed'])}")
        if "stratifyColumn" in params:
            strata = _series_expr(params["stratifyColumn"], kind, positional=positional)
            call_args.append(f"strata={strata}")
        if needs_take_rows:
            return [f"df = take_rows(df, slice_positions({', '.join(call_args)}))"]
        return [f"df = df.iloc[slice_positions({', '.join(call_args)})].copy()"]

    if kind == "combineColumns":
        from . import pandas_engine as pe

        _add_live_helper(
            script,
            pe,
            "_pandas_combine_text",
            "combine_text",
            "Join text columns with one of the three missing-value rules.",
        )
        target = str(params["newColumn"])
        parts = [_string_series_expr(script, reference, kind, positional=positional) for reference in params["columns"]]
        lines = [
            f"output_name = {target!r}",
            "if output_name in set(map(str, df.columns)):",
            "    raise ValueError('Combine columns output collides with an existing column.')",
        ]
        assigned = _assign_new_column(
            target,
            f"combine_text([{', '.join(parts)}], {params['delimiter']!r}, {params['nullHandling']!r})",
            positional=positional,
            name_expr="output_name",
        )
        lines.append(assigned)
        return lines

    if kind == "filterRows":
        return _compile_filter_rows(script, params["filterModel"], index, positional=positional)

    if kind == "conditionalColumn":
        return _compile_conditional_column(script, params, index, positional=positional)

    if kind == "expression":
        return _compile_expression(script, params, positional=positional)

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

    if kind in {
        "extractDatetimePart",
        "truncateDatetime",
        "dateDiff",
        "dateAdd",
        "convertTimezone",
    }:
        return _compile_datetime_operation(script, kind, params, positional=positional)

    if kind == "windowFunction":
        return _compile_window_function(script, params, positional=positional)

    if kind == "binColumn":
        return _compile_bin_column(script, params, positional=positional)

    if kind == "pivotLonger":
        return _compile_pivot_longer(script, params, positional=positional)

    if kind == "pivotWider":
        return _compile_pivot_wider(script, params, positional=positional, compact=bool(step.get("_owCompactPivot")))

    if kind == "lookupColumns":
        return _compile_lookup_columns(script, params, positional=positional)

    if kind == "joinTables":
        join_type = str(params["joinType"])
        _add_pandas_join_helper(script, join_type)
        if "file" in params:
            file_info = params["file"]
            _add_compact_read_lookup_helper(script, str(file_info["format"]))
            right_line = f"right = read_lookup({file_info['path']!r})"
        else:
            from . import _append_generated_helpers as live_helpers

            _add_live_helper(
                script,
                live_helpers,
                "_open_wrangler_live_dataframe",
                "live_dataframe",
                "Resolve one live notebook dataframe variable by name.",
            )
            right_line = f"right = live_dataframe({str(params['variable'])!r})"
        keys = [(bound_column_name(key["column"], kind), str(key["rightColumn"])) for key in params["keys"]]
        outputs = [(str(column["rightColumn"]), str(column["newColumn"])) for column in params["columns"]]
        return [
            right_line,
            f"df = join_rows(df, right, {join_type!r}, {keys!r}, {outputs!r})",
        ]

    if kind == "appendFile":
        from . import _append_generated_helpers as live_helpers

        _add_pandas_append_helper(script)
        if "file" in params:
            file_info = params["file"]
            _add_compact_read_lookup_helper(script, str(file_info["format"]))
            return [
                f"right = read_lookup({file_info['path']!r})",
                "df = append_rows(df, right)",
            ]
        _add_live_helper(
            script,
            live_helpers,
            "_open_wrangler_live_dataframe",
            "live_dataframe",
            "Resolve one live notebook dataframe variable by name.",
        )
        return [
            f"right = live_dataframe({str(params['variable'])!r})",
            "df = append_rows(df, right)",
        ]

    if kind == "replaceMatches":
        return _compile_replace_matches(script, params, positional=positional)

    if kind == "groupBy":
        return _compile_group_by(script, params, index, positional=positional)

    if kind == "byExample":
        return _compile_by_example(script, params, positional=positional)

    raise EngineError(f"Pandas cannot compile transformation: {kind}")


def _add_pandas_append_helper(script: GeneratedScript) -> None:
    if "append_rows" in script.helpers:
        return
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "append_rows",
        [
            "def append_rows(left, right):",
            '    """Append rows with exact column names and strict type widening."""',
            "    from datetime import date, datetime, timedelta",
            "    from decimal import Decimal",
            "    def kind(s):",
            '        """Classify a Pandas Series into its append semantic family."""',
            "        dt = s.dtype",
            "        pa_t = getattr(dt, 'pyarrow_dtype', None)",
            "        if pa_t is not None:",
            "            import pyarrow as pa",
            (
                "            for check, k in ((pa.types.is_struct, 'struct'), (pa.types.is_boolean, 'boolean'), "
                "(pa.types.is_integer, 'integer'), (pa.types.is_floating, 'float'), (pa.types.is_decimal, "
                "'decimal'), (pa.types.is_date, 'date'), (pa.types.is_timestamp, 'datetime'), "
                "(pa.types.is_duration, 'duration'), (lambda t: pa.types.is_binary(t) or "
                "pa.types.is_large_binary(t), 'binary'), (lambda t: pa.types.is_string(t) or "
                "pa.types.is_large_string(t), 'string'), (lambda t: pa.types.is_list(t) or "
                "pa.types.is_large_list(t), 'list')):"
            ),
            "                if check(pa_t): return k",
            "        if isinstance(dt, pd.CategoricalDtype): return 'string'",
            (
                "        for fn, k in ((pd.api.types.is_bool_dtype, 'boolean'), (pd.api.types.is_integer_dtype, "
                "'integer'), (pd.api.types.is_float_dtype, 'float'), (pd.api.types.is_datetime64_any_dtype, "
                "'datetime'), (pd.api.types.is_timedelta64_dtype, 'duration')):"
            ),
            "            if fn(dt): return k",
            "        if dt == np.dtype(object):",
            "            inf = pd.api.types.infer_dtype(s, skipna=True)",
            (
                "            m = {'string': 'string', 'unicode': 'string', 'boolean': 'boolean', 'integer': "
                "'integer', 'floating': 'float', 'mixed-integer-float': 'float', 'decimal': 'decimal', "
                "'datetime': 'datetime', 'datetime64': 'datetime', 'timedelta': 'duration', 'timedelta64': "
                "'duration', 'bytes': 'binary'}.get(inf)"
            ),
            "            if m: return m",
            "            if not len(s): return 'string'",
            (
                "            vals = [v for v in (s.array.unique() if inf == 'date' else s.array) if v is not "
                "None and v is not pd.NA and v is not pd.NaT and not (isinstance(v, float) and np.isnan(v))]"
            ),
            (
                "            for ts, ex, k in ((bool, (), 'boolean'), ((int, np.integer), (bool,), 'integer'), "
                "((float, np.floating), (), 'float'), (Decimal, (), 'decimal'), (datetime, (), 'datetime'), "
                "(date, (), 'date'), ((timedelta, np.timedelta64), (), 'duration'), ((bytes, bytearray), (), "
                "'binary'), ((list, tuple), (), 'list'), (dict, (), 'struct')):"
            ),
            (
                "                if vals and all(isinstance(v, ts) and not (ex and isinstance(v, ex)) for v in "
                "vals): return k"
            ),
            "            return 'string'",
            "        return 'string' if pd.api.types.is_string_dtype(dt) else 'unknown'",
            "    def nullable(dt):",
            '        """Return a dtype that can hold missing padding rows."""',
            "        if isinstance(dt, pd.api.extensions.ExtensionDtype): return dt",
            (
                "        return pd.Int64Dtype() if isinstance(dt, np.dtype) and dt.kind in 'iu' else "
                "pd.BooleanDtype() if isinstance(dt, np.dtype) and dt.kind == 'b' else dt"
            ),
            "    def pad(n, dt):",
            '        """Build a missing-value Series of length n with dtype dt."""',
            "        if n == 0: return pd.Series([], dtype=dt)",
            "        if dt == np.dtype(object): return pd.Series([None] * n, dtype=object)",
            (
                "        if isinstance(dt, pd.CategoricalDtype): return pd.Series(pd.Categorical([None] * n, "
                "categories=dt.categories, ordered=dt.ordered))"
            ),
            "        return pd.Series(pd.array([None] * n, dtype=dt))",
            "    def cast(s, tgt):",
            '        """Cast a Series to tgt while keeping missing values explicit."""',
            "        if s.dtype == tgt: return s.reset_index(drop=True)",
            (
                "        if tgt == np.dtype(object): return pd.Series([None if v is pd.NA or v is pd.NaT else v "
                "for v in s.astype(object)], dtype=object)"
            ),
            (
                "        if isinstance(tgt, np.dtype) and tgt.kind in 'mM': return (pd.to_datetime(s) if "
                "tgt.kind == 'M' else pd.to_timedelta(s)).astype(tgt).reset_index(drop=True)"
            ),
            "        return s.astype(tgt).reset_index(drop=True)",
            "    pfx = '__open_wrangler_internal_row_id_'",
            "    lpos = [i for i, n in enumerate(left.columns) if not str(n).casefold().startswith(pfx)]",
            "    lnames = [str(left.columns[i]) for i in lpos]",
            "    rnames = [str(n) for n in right.columns]",
            "    lser = {n: left.iloc[:, i] for n, i in zip(lnames, lpos)}",
            "    rser = {n: right.iloc[:, i] for i, n in enumerate(rnames)}",
            "    if len(right) == 0:",
            "        out = {n: lser[n].reset_index(drop=True) for n in lnames}",
            "        for n in rnames:",
            "            if n not in out: out[n] = pad(len(left), nullable(rser[n].dtype))",
            "        return pd.DataFrame(out).reset_index(drop=True)",
            "    lk, rk = {n: kind(s) for n, s in lser.items()}, {n: kind(s) for n, s in rser.items()}",
            (
                "    canon = {'string': np.dtype(object), 'integer': pd.Int64Dtype(), 'float': "
                "np.dtype('float64'), 'boolean': pd.BooleanDtype(), 'date': np.dtype(object), 'decimal': "
                "np.dtype(object), 'list': np.dtype(object), 'struct': np.dtype(object), 'binary': "
                "np.dtype(object)}"
            ),
            "    ordered = [*lnames, *(n for n in rnames if n not in lser)]",
            "    out = {}",
            "    for n in ordered:",
            "        lp, rp = lser.get(n), rser.get(n)",
            "        if lp is not None and rp is not None:",
            "            if lk[n] == rk[n]:",
            (
                "                tgt = lp.dtype if lp.dtype == rp.dtype else canon[lk[n]] if lk[n] in canon else "
                "(np.dtype('datetime64[us]' if lk[n] == 'datetime' else 'timedelta64[us]') if "
                "isinstance(lp.dtype, pd.ArrowDtype) or isinstance(rp.dtype, pd.ArrowDtype) else lp.dtype)"
            ),
            "            elif {lk[n], rk[n]} == {'integer', 'float'}: tgt = np.dtype('float64')",
            (
                "            else: raise ValueError(f'Can\\'t append column {n!r}: incompatible types {lk[n]} "
                "and {rk[n]}.')"
            ),
            "        else:",
            "            s = lp if lp is not None else rp",
            "            tgt = nullable(s.dtype) if (len(right) if lp is not None else len(left)) else s.dtype",
            (
                "        out[n] = pd.concat([cast(lp, tgt) if lp is not None else pad(len(left), tgt), cast(rp, "
                "tgt) if rp is not None else pad(len(right), tgt)], ignore_index=True)"
            ),
            "    return pd.DataFrame(out).reset_index(drop=True)",
        ],
    )


def _add_pandas_join_helper(script: GeneratedScript, join_type: str) -> None:
    used_types: set[str] = getattr(script, "_join_types", set())
    used_types = used_types | {join_type}
    script._join_types = used_types  # type: ignore[attr-defined]
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    has_semi = bool(used_types & {"semi", "anti"})
    has_match = bool(used_types - {"semi", "anti"})
    has_coalesce = bool(used_types & {"right", "full"})
    lines = [
        "def join_rows(left, right, join_type, keys, outputs):",
        '    """Join right onto left by typed keys with deterministic order and a row-explosion guard."""',
        "    from datetime import date, datetime",
        "    def kind(s):",
        '        """Classify a Pandas Series into its join semantic family."""',
        "        dt = s.dtype",
        "        pa_t = getattr(dt, 'pyarrow_dtype', None)",
        "        if pa_t is not None:",
        "            import pyarrow as pa",
        (
            "            for check, k in ((pa.types.is_boolean, 'boolean'), (pa.types.is_integer, 'integer'), "
            "(pa.types.is_floating, 'float'), (pa.types.is_decimal, 'decimal'), (pa.types.is_date, 'date'), "
            "(pa.types.is_timestamp, 'datetime'), (pa.types.is_duration, 'duration'), (lambda t: "
            "pa.types.is_string(t) or pa.types.is_large_string(t), 'string')):"
        ),
        "                if check(pa_t): return k",
        "        if isinstance(dt, pd.CategoricalDtype): return 'string'",
        (
            "        for fn, k in ((pd.api.types.is_bool_dtype, 'boolean'), (pd.api.types.is_integer_dtype, "
            "'integer'), (pd.api.types.is_float_dtype, 'float'), (pd.api.types.is_datetime64_any_dtype, "
            "'datetime'), (pd.api.types.is_timedelta64_dtype, 'duration')):"
        ),
        "            if fn(dt): return k",
        "        if dt == np.dtype(object):",
        "            inf = pd.api.types.infer_dtype(s, skipna=True)",
        (
            "            m = {'string': 'string', 'unicode': 'string', 'boolean': 'boolean', 'integer': "
            "'integer', 'floating': 'float', 'mixed-integer-float': 'float', 'decimal': 'decimal', 'datetime': "
            "'datetime', 'datetime64': 'datetime', 'timedelta': 'duration', 'date': 'date'}.get(inf)"
        ),
        "            if m: return m",
        "            vals = [v for v in s if v is not None and not (isinstance(v, float) and np.isnan(v))]",
        "            if not vals and not len(s): return 'string'",
        (
            "            for ts, ex, k in ((bool, (), 'boolean'), ((int, np.integer), (bool,), 'integer'), "
            "((float, np.floating), (), 'float'), (date, (), 'date')):"
        ),
        "                if vals and all(isinstance(v, ts) and not (ex and isinstance(v, ex)) for v in vals): return k",
        "            return 'unknown'",
        "        return 'string' if pd.api.types.is_string_dtype(dt) else 'unknown'",
        "    def norm_key(s, k):",
        '        """Extract comparable object key values and a null mask."""',
        "        miss = np.asarray(s.isna(), dtype=bool)",
        "        vals = s.astype(object).to_numpy(dtype=object, na_value=None)",
        (
            "        if k == 'date': vals = np.array([None if v is None or miss[i] else (v.date() if "
            "isinstance(v, datetime) else v if isinstance(v, date) else pd.Timestamp(v).date()) for i, v in "
            "enumerate(vals)], dtype=object)"
        ),
        "        return vals, miss",
        "    def take(s, pos):",
        '        """Select rows by position with -1 as a typed missing value."""',
        "        pos = np.asarray(pos, dtype=np.int64)",
        "        if not np.any(pos < 0): return s.iloc[pos].reset_index(drop=True)",
        "        dt = s.dtype",
        "        if dt == np.dtype(object):",
        "            raw = s.to_numpy(dtype=object, na_value=None)",
        "            out = np.full(len(pos), None, dtype=object)",
        "            m = pos >= 0; out[m] = raw[pos[m]]",
        "            return pd.Series(out, dtype=object).reset_index(drop=True)",
        "        if isinstance(dt, np.dtype) and dt.kind in 'iub':",
        (
            "            tgt = (pd.Int64Dtype() if dt.kind == 'i' or dt.itemsize < 8 else pd.UInt64Dtype()) if "
            "dt.kind in 'iu' else pd.BooleanDtype()"
        ),
        "            return pd.Series(pd.array(s, dtype=tgt).take(pos, allow_fill=True)).reset_index(drop=True)",
        "        res = pd.Series(s.array.take(pos, allow_fill=True))",
        (
            "        return (res.astype('category') if isinstance(res.dtype, pd.CategoricalDtype) else res)"
            ".reset_index(drop=True)"
        ),
        "    pfx = '__open_wrangler_internal_row_id_'",
        "    lpos_i = [i for i, n in enumerate(left.columns) if not str(n).casefold().startswith(pfx)]",
        "    lnames = [str(left.columns[i]) for i in lpos_i]",
        "    rnames = [str(n) for n in right.columns]",
        "    lser = {n: left.iloc[:, i] for n, i in zip(lnames, lpos_i)}",
        "    rser = {n: right.iloc[:, i] for i, n in enumerate(rnames)}",
        "    lk, rk = {n: kind(s) for n, s in lser.items()}, {n: kind(s) for n, s in rser.items()}",
        "    for ln, rn in keys:",
        (
            "        if ln not in lk or rn not in rk or lk[ln] != rk[rn]: raise ValueError(f'Key columns {ln!r} "
            "and {rn!r} must exist and have the same type.')"
        ),
        "    lv, rv = np.ones(len(left), dtype=bool), np.ones(len(right), dtype=bool)",
        "    lvals, rvals = [], []",
        "    for ln, rn in keys:",
        "        a, am = norm_key(lser[ln], lk[ln]); b, bm = norm_key(rser[rn], rk[rn])",
        "        lv &= ~am; rv &= ~bm; lvals.append(a); rvals.append(b)",
        "    kcols = [f'__k{i}' for i in range(len(keys))]",
        (
            "    lkf = pd.DataFrame({'__p': np.flatnonzero(lv).astype(np.int64), **{kcols[i]: pd.Series(lvals[i]"
            "[lv], dtype=object) for i in range(len(keys))}})"
        ),
        (
            "    rkf = pd.DataFrame({'__p': np.flatnonzero(rv).astype(np.int64), **{kcols[i]: pd.Series(rvals[i]"
            "[rv], dtype=object) for i in range(len(keys))}})"
        ),
        "    lrows, rrows = len(left), len(right)",
    ]
    if has_semi:
        cond = "if join_type in ('semi', 'anti'):" if has_match else None
        ind = "        " if cond else "    "
        if cond:
            lines.append(f"    {cond}")
        lines.extend(
            [
                f"{ind}hits = lkf.merge(rkf[kcols].drop_duplicates(), on=kcols, how='inner', sort=False)",
                f"{ind}mask = np.zeros(lrows, dtype=bool)",
                f"{ind}if len(hits): mask[hits['__p'].to_numpy(dtype=np.int64)] = True",
                f"{ind}lp_out = np.flatnonzero(mask if join_type == 'semi' else ~mask)",
                f"{ind}return pd.DataFrame({{n: take(lser[n], lp_out) for n in lnames}}).reset_index(drop=True)",
            ]
        )
    if has_match:
        lines.extend(
            [
                "    pairs = mleft = mright = 0",
                "    if len(lkf) and len(rkf):",
                "        lf = lkf.groupby(kcols, dropna=False, sort=False).size().to_frame('__lc').reset_index()",
                "        rf = rkf.groupby(kcols, dropna=False, sort=False).size().to_frame('__rc').reset_index()",
                "        cm = lf.merge(rf, on=kcols, how='inner', sort=False)",
                "        if len(cm):",
                (
                    "            pairs = int((cm['__lc'].to_numpy(dtype=np.int64) * cm['__rc']"
                    ".to_numpy(dtype=np.int64)).sum())"
                ),
                "            mleft, mright = int(cm['__lc'].sum()), int(cm['__rc'].sum())",
                (
                    "    pred = pairs + ((lrows - mleft) if join_type in ('left', 'full') else 0) + ((rrows - "
                    "mright) if join_type in ('right', 'full') else 0)"
                ),
                "    if pred > 5_000_000:",
                (
                    "        raise ValueError(f'Join would produce {pred:,} rows, exceeding the limit of 5,000,"
                    "000. Filter the inputs or choose a different join type before trying again.')"
                ),
                "    matched = lkf.merge(rkf, on=kcols, how='inner', suffixes=('_l', '_r'), sort=False)",
                "    mlp, mrp = np.empty(0, dtype=np.int64), np.empty(0, dtype=np.int64)",
                "    if len(matched):",
                "        a, b = matched['__p_l'].to_numpy(dtype=np.int64), matched['__p_r'].to_numpy(dtype=np.int64)",
                "        ord_m = np.lexsort((b, a)); mlp, mrp = a[ord_m], b[ord_m]",
                "    if join_type == 'inner':",
                "        lp_out, rp_out = mlp, mrp",
                "    else:",
                "        lh, rh = np.zeros(lrows, dtype=bool), np.zeros(rrows, dtype=bool)",
                "        lh[mlp] = True; rh[mrp] = True",
                "        le = np.flatnonzero(~lh) if join_type in ('left', 'full') else np.empty(0, dtype=np.int64)",
                "        re = np.flatnonzero(~rh) if join_type in ('right', 'full') else np.empty(0, dtype=np.int64)",
                "        lp_out = np.concatenate([mlp, le, np.full(len(re), -1, dtype=np.int64)])",
                "        rp_out = np.concatenate([mrp, np.full(len(le), -1, dtype=np.int64), re])",
                "        ord_all = np.lexsort((rp_out, np.where(lp_out >= 0, lp_out, lrows + rp_out)))",
                "        lp_out, rp_out = lp_out[ord_all], rp_out[ord_all]",
            ]
        )
        if has_coalesce:
            lines.extend(
                [
                    "    def coal(ls, lp, rs, rp, k):",
                    '        """Coalesce left and right key values for unmatched right/full rows."""',
                    (
                        "        la, ra = ls.astype(object).to_numpy(dtype=object, na_value=None), "
                        "rs.astype(object).to_numpy(dtype=object, na_value=None)"
                    ),
                    "        if k == 'date':",
                    "            la = np.array([v.date() if isinstance(v, datetime) else v for v in la], dtype=object)",
                    "            ra = np.array([v.date() if isinstance(v, datetime) else v for v in ra], dtype=object)",
                    "        arr = np.where(lp >= 0, la[np.maximum(lp, 0)], ra[np.maximum(rp, 0)])",
                    (
                        "        miss = any(v is None or v is pd.NA or (isinstance(v, float) and np.isnan(v)) "
                        "for v in arr)"
                    ),
                    (
                        "        tgts = ['Int64'] if k == 'integer' else ['boolean'] if k == 'boolean' else "
                        "([ls.dtype] if k in ('date', 'string') and ls.dtype == rs.dtype and isinstance(ls.dtype,"
                        " pd.api.extensions.ExtensionDtype) and (k == 'date' or not miss) else [])"
                    ),
                    "        for dt in (*tgts, object):",
                    "            try: return pd.Series(pd.array(arr, dtype=dt)).reset_index(drop=True)",
                    "            except (TypeError, ValueError, OverflowError): continue",
                    "        return pd.Series(arr, dtype=object).reset_index(drop=True)",
                    "    kmap = dict(keys)",
                    (
                        "    out = {n: coal(lser[n], lp_out, rser[kmap[n]], rp_out, lk[n]) if join_type in "
                        "('right', 'full') and n in kmap and np.any(lp_out < 0) else take(lser[n], lp_out) for n "
                        "in lnames}"
                    ),
                ]
            )
        else:
            lines.append("    out = {n: take(lser[n], lp_out) for n in lnames}")
        lines.extend(
            [
                "    for rn, col in outputs: out[col] = take(rser[rn], rp_out)",
                "    return pd.DataFrame(out).reset_index(drop=True)",
            ]
        )
    script.helpers["join_rows"] = lines


def _add_pandas_bin_helper(script: GeneratedScript, method: str) -> None:
    script.add_import("import math")
    script.add_import("from bisect import bisect_left")
    script.add_import("from decimal import Decimal")
    script.add_import("from fractions import Fraction")
    parse_lines = [
        "    def to_num(v):",
        '        """Return one finite numeric value in exact or float domain, or None."""',
        "        if v is None or isinstance(v, bool): return None",
        "        if exact:",
        "            if isinstance(v, Fraction): return v",
        "            if isinstance(v, Decimal): return Fraction(v) if v.is_finite() else None",
        "            if isinstance(v, float): return Fraction(v) if math.isfinite(v) else None",
        "            if isinstance(v, int): return Fraction(v)",
        "            try: return Fraction(int(v))",
        "            except (TypeError, ValueError, OverflowError): return None",
        "        try: f = float(v)",
        "        except (TypeError, ValueError, OverflowError): return None",
        "        return f if math.isfinite(f) else None",
    ]
    if method == "custom":
        script.add_helper(
            "bin_custom_values",
            [
                "def bin_custom_values(values, thresholds, exact):",
                '    """Assign 1-based bins using ordered custom cut thresholds."""',
                *parse_lines,
                (
                    "    cuts = [Fraction(t) if exact and isinstance(t, int) and not isinstance(t, bool) else "
                    "Fraction(str(float(t))) if exact else float(t) for t in thresholds]"
                ),
                "    return [None if (x := to_num(v)) is None else 1 + bisect_left(cuts, x) for v in values]",
            ],
        )
        return
    if method == "equalWidth":
        script.add_helper(
            "bin_equal_width_values",
            [
                "def bin_equal_width_values(values, count, exact):",
                '    """Assign 1-based equal-width bins across finite values."""',
                *parse_lines,
                "    parsed = [to_num(v) for v in values]",
                "    nums = [x for x in parsed if x is not None]",
                "    if not nums: return [None] * len(values)",
                "    lo, hi = min(nums), max(nums)",
                (
                    "    cuts = [] if lo == hi else [lo + (hi - lo) * Fraction(i, count) if exact else lo * (1.0 "
                    "- i / count) + hi * (i / count) for i in range(1, count)]"
                ),
                "    return [None if x is None else 1 + bisect_left(cuts, x) for x in parsed]",
            ],
        )
        return
    script.add_helper(
        "bin_quantile_values",
        [
            "def bin_quantile_values(values, count, exact):",
            '    """Assign 1-based quantile bins across finite values."""',
            *parse_lines,
            "    parsed = [to_num(v) for v in values]",
            "    ordered = sorted(x for x in parsed if x is not None)",
            "    if not ordered: return [None] * len(values)",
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


def _compile_bin_column(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    ref = params["column"]
    target = str(params["newColumn"])
    method = str(params["method"])
    exact = _ref_family(ref)[0] in {"integer", "decimal"}
    _add_pandas_bin_helper(script, method)
    script.add_import("import pandas as pd")
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)
    series_expr = _series_expr(ref, "binColumn", positional=positional)
    if method == "equalWidth":
        call = f"bin_equal_width_values(values, {int(params['binCount'])!r}, {exact!r})"
    elif method == "quantile":
        count = 4 if str(params["quantile"]) == "quartiles" else 10
        call = f"bin_quantile_values(values, {count!r}, {exact!r})"
    else:
        call = f"bin_custom_values(values, {list(params['thresholds'])!r}, {exact!r})"
    return [
        *prefix_lines,
        f"values = ({series_expr}).tolist()",
        f"df[{name_expr}] = pd.Series({call}, index=df.index, dtype='Int64')",
    ]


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


# Sort Rows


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


# Filter Rows & Conditional Column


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
        if clean_simple and column_type == "float" and raw_type in {"float32", "float64"}:
            return f"{series_var}.isna()"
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


# Fill Missing Values


def _bulk_step_params(params: Mapping[str, Any], reference: Mapping[str, Any]) -> dict[str, Any]:
    single = dict(params)
    single.pop("columns", None)
    single["column"] = reference
    return single


def _compile_fill_missing(
    script: GeneratedScript,
    params: Mapping[str, Any],
    index: int,
    *,
    positional: bool,
) -> list[str]:
    lines: list[str] = []
    for reference in selected_bound_columns(params, "fillMissingValues"):
        single = _bulk_step_params(params, reference)
        lines.extend(_compile_fill_missing_one(script, single, index, positional=positional))
    return lines


def _compile_fill_missing_one(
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

        if not positional and family == "float" and rep_kind in {"float", "integer"} and not _is_exotic_raw(raw):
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


# Drop / Mark Duplicates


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


# Cast Column


def _compile_cast_column(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    lines: list[str] = []
    for reference in selected_bound_columns(params, "castColumn"):
        single = _bulk_step_params(params, reference)
        lines.extend(_compile_cast_column_one(script, single, positional=positional))
    return lines


def _compile_cast_column_one(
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

    raw = _ref_raw_type(ref)
    family, _ = _ref_family(ref)
    if (
        not positional
        and dtype in {"integer", "float", "boolean"}
        and family in {"string", "integer", "float", "boolean"}
        and not _is_exotic_raw(raw)
        and raw not in {"object", "category"}
    ):
        if family == "boolean":
            target_dtype = {"integer": "Int64", "float": "Float64", "boolean": "boolean"}[dtype]
            expr = f"{raw_expr}.astype({target_dtype!r})"
        elif family == "integer" and dtype == "float" or family == "float" and dtype == "float":
            expr = f"{raw_expr}.astype('Float64')"
        elif family == "integer" and dtype == "boolean":
            expr = f"{raw_expr}.ne(0).astype('boolean')"
        elif family == "integer" and dtype == "integer" and raw not in {"uint64", "UInt64"}:
            expr = f"{raw_expr}.astype('Int64')"
        elif family == "integer" and dtype == "integer":
            expr = f"{raw_expr}.where({raw_expr} < 2**63).astype('Int64')"
        elif family == "string" and dtype == "float":
            _add_compact_cast_helper(script, "cast_text_to_float")
            expr = f"cast_text_to_float({raw_expr})"
        elif family == "string" and dtype == "integer":
            _add_compact_cast_helper(script, "cast_text_to_integer")
            expr = f"cast_text_to_integer({raw_expr})"
        elif family == "string" and dtype == "boolean":
            _add_compact_cast_helper(script, "cast_text_to_boolean")
            expr = f"cast_text_to_boolean({raw_expr})"
        elif family == "float" and dtype == "integer":
            _add_compact_cast_helper(script, "cast_float_to_integer")
            expr = f"cast_float_to_integer({raw_expr})"
        else:
            _add_compact_cast_helper(script, "cast_float_to_boolean")
            expr = f"cast_float_to_boolean({raw_expr})"
        return [_assign_in_place(ref, "castColumn", expr, positional=positional)]

    _add_cast_values_helper(script)
    if not positional and not _is_exotic_raw(raw):
        arg = raw_expr
    else:
        _add_scalar_values_helper(script)
        arg = f"scalar_values({raw_expr})"
    return [_assign_in_place(ref, "castColumn", f"cast_values({arg}, {dtype!r})", positional=positional)]


# Formula


def _compile_formula_term_expr(
    script: GeneratedScript,
    term: Mapping[str, Any],
    *,
    positional: bool,
) -> str:
    right_ref = term.get("rightColumn")
    if right_ref is not None:
        right_raw = _ref_raw_type(right_ref)
        right_expr = _series_expr(right_ref, "formula", positional=positional)
        if _is_arrow_dict_raw(right_raw) or positional:
            _add_decode_dictionary_helper(script)
            right_expr = f"decode_dictionary({right_expr})"
        return right_expr
    return repr(formula_scalar_value(term["value"]))


def _compile_formula_chain(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    target = str(params["newColumn"])
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)
    left_ref = params["leftColumn"]
    left_raw = _ref_raw_type(left_ref)
    left_family, _ = _ref_family(left_ref)
    left_expr = _series_expr(left_ref, "formula", positional=positional)
    if _is_arrow_dict_raw(left_raw) or positional:
        _add_decode_dictionary_helper(script)
        left_expr = f"decode_dictionary({left_expr})"
    terms = formula_terms(params)
    needs_arrow = (
        positional
        or _is_exotic_raw(left_raw)
        or any(
            term.get("rightColumn") is not None and _is_exotic_raw(_ref_raw_type(term["rightColumn"])) for term in terms
        )
    )
    symbols = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%", "power": "**"}
    if positional:
        script.add_import("import pandas as pd")
    lines = [*prefix_lines, f"formula_value = {left_expr}"]
    current_is_float = not needs_arrow and left_family == "float"
    for term in terms:
        operator = str(term["operator"])
        right_ref = term.get("rightColumn")
        right_family, _ = _ref_family(right_ref) if right_ref is not None else (None, _UNSET_TZ)
        right_is_float = (right_ref is not None and right_family == "float") or (
            right_ref is None and isinstance(formula_scalar_value(term["value"]), float)
        )
        right_expr = _compile_formula_term_expr(script, term, positional=positional)
        if operator == "modulo":
            if needs_arrow:
                _add_modulo_helper(script)
                lines.append(f"formula_value = modulo_values(formula_value, {right_expr})")
            else:
                lines.append(f"formula_value = formula_value % {right_expr}")
            current_is_float = current_is_float or right_is_float
        elif not needs_arrow and (
            operator == "divide"
            or (operator in {"add", "subtract", "multiply", "power"} and (current_is_float or right_is_float))
        ):
            lines.append(f"formula_value = formula_value {symbols[operator]} {right_expr}")
            current_is_float = True
        else:
            _add_formula_result_helper(script, needs_arrow=needs_arrow)
            lines.append(f"formula_value = formula_result(formula_value, {right_expr}, {operator!r})")
            if right_is_float:
                current_is_float = True
    lines.append(_assign_new_column(target, "formula_value", positional=positional, name_expr=name_expr))
    return lines


def _compile_formula(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    if "terms" in params:
        return _compile_formula_chain(script, params, positional=positional)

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
        if not positional and not _is_exotic_raw(left_raw) and not _is_exotic_raw(right_raw):
            return [*prefix_lines, f"df[{name_expr}] = {left_expr} % {right_expr}"]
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

    _add_formula_result_helper(
        script, needs_arrow=(positional or _is_exotic_raw(left_raw) or _is_exotic_raw(right_raw))
    )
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


def _add_pandas_expression_helper(script: GeneratedScript, name: str) -> None:
    if name == "expression_numeric":
        script.add_import("import numpy as np")
        script.add_import("import pandas as pd")
        script.add_helper(
            name,
            [
                "def expression_numeric(values):",
                '    """Convert a column to finite floating-point values with missing inputs as NaN."""',
                '    result = pd.to_numeric(values, errors="coerce").astype("float64")',
                "    return result.where(np.isfinite(result))",
            ],
        )
    elif name == "expression_arithmetic":
        script.add_import("import numpy as np")
        script.add_helper(
            name,
            [
                "def expression_arithmetic(left, right, operator):",
                '    """Evaluate numeric arithmetic with missing or non-finite results as NaN."""',
                '    with np.errstate(all="ignore"):',
                '        if operator == "add":',
                "            result = left + right",
                '        elif operator == "subtract":',
                "            result = left - right",
                '        elif operator == "multiply":',
                "            result = left * right",
                '        elif operator == "divide":',
                "            result = left / right.replace(0.0, np.nan)",
                '        elif operator == "modulo":',
                "            divisor = right.replace(0.0, np.nan)",
                "            result = left - divisor * np.floor(left / divisor)",
                "        else:",
                "            result = left**right",
                '    result = result.astype("float64")',
                "    return result.where(np.isfinite(result))",
            ],
        )
    elif name == "expression_log":
        script.add_import("import numpy as np")
        script.add_helper(
            name,
            [
                "def expression_log(values):",
                '    """Take natural logarithms, returning NaN for non-positive or invalid inputs."""',
                '    with np.errstate(all="ignore"):',
                "        result = np.log(values.where(values > 0))",
                '    return pd.Series(result, index=values.index, dtype="float64").where(np.isfinite(result))',
            ],
        )
    elif name == "expression_sqrt":
        script.add_import("import numpy as np")
        script.add_helper(
            name,
            [
                "def expression_sqrt(values):",
                '    """Take square roots, returning NaN for negative or invalid inputs."""',
                '    with np.errstate(all="ignore"):',
                "        result = np.sqrt(values.where(values >= 0))",
                '    return pd.Series(result, index=values.index, dtype="float64").where(np.isfinite(result))',
            ],
        )
    elif name == "expression_coalesce":
        script.add_import("import pandas as pd")
        script.add_helper(
            name,
            [
                "def expression_coalesce(values, index, dtype):",
                '    """Choose the first present value from each typed expression result."""',
                "    result = pd.Series(values[0], index=index, dtype=dtype)",
                "    for value in values[1:]:",
                "        result = result.fillna(pd.Series(value, index=index, dtype=dtype))",
                "    return result.astype(dtype)",
            ],
        )
    elif name == "expression_logic":
        script.add_import("import pandas as pd")
        script.add_helper(
            name,
            [
                "def expression_logic(operands, operator, index):",
                '    """Combine Boolean expressions, treating missing conditions as false."""',
                (
                    '    values = [pd.Series(value, index=index, dtype="boolean").fillna(False).astype(bool) '
                    "for value in operands]"
                ),
                '    result = ~values[0] if operator == "not" else values[0]',
                '    if operator != "not":',
                "        for value in values[1:]:",
                '            result = result & value if operator == "and" else result | value',
                '    return pd.Series(result, index=index, dtype="boolean")',
            ],
        )
    elif name == "expression_case":
        script.add_import("import pandas as pd")
        script.add_helper(
            name,
            [
                "def expression_case(branches, otherwise, index, dtype):",
                '    """Evaluate CASE WHEN branches in order, treating missing conditions as false."""',
                "    result = pd.Series(otherwise, index=index, dtype=dtype)",
                "    for condition, value in reversed(branches):",
                ('        condition = pd.Series(condition, index=index, dtype="boolean").fillna(False).astype(bool)'),
                "        result = result.where(~condition, pd.Series(value, index=index, dtype=dtype))",
                "    return result.astype(dtype)",
            ],
        )


def _pandas_expression_dtype(value_type: str) -> str:
    return {"number": "float64", "float": "float64", "string": "string", "boolean": "boolean"}[value_type]


def _compile_expression(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    script.add_import("import pandas as pd")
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
            dtype = _pandas_expression_dtype(expected if node_type == "null" else node_type)
            value = node["value"]
            if value is None:
                literal = 'float("nan")' if dtype == "float64" else "pd.NA"
                lines.append(f"{variable} = pd.Series({literal}, index=df.index, dtype={dtype!r})")
            elif dtype == "float64":
                lines.append(f"{variable} = pd.Series({float(value)!r}, index=df.index, dtype={dtype!r})")
            else:
                lines.append(f"{variable} = pd.Series({value!r}, index=df.index, dtype={dtype!r})")
            return variable
        if kind == "column":
            reference = node["column"]
            raw = _series_expr(reference, "expression", positional=positional)
            column_type = str(node["columnType"])
            if positional:
                _add_semantic_type_helper(script)
                lines.append(f"if column_semantic_type({raw}) != {column_type!r}:")
                lines.append("    raise ValueError('Expression input type no longer matches its declared type.')")
            if node_type == "number":
                _add_pandas_expression_helper(script, "expression_numeric")
                lines.append(f"{variable} = expression_numeric({raw})")
            elif node_type == "string":
                text_expr = _string_series_expr(script, reference, "expression", positional=positional)
                lines.append(f"{variable} = {text_expr}")
            else:
                lines.append(f"{variable} = ({raw}).astype('boolean')")
            return variable
        if kind == "condition":
            reference = node["column"]
            column_type = str(node["columnType"])
            raw_type = _ref_raw_type(reference)
            _, tz = _ref_family(reference)
            raw = _series_expr(reference, "expression", positional=positional)
            if positional:
                _add_semantic_type_helper(script)
                lines.append(f"if column_semantic_type({raw}) != {column_type!r}:")
                lines.append("    raise ValueError('Expression input type no longer matches its declared type.')")
            series_variable = f"expression_series_{counter}"
            if (_is_exotic_raw(raw_type) and not (column_type == "string" and raw_type == "object")) or positional:
                _add_scalar_values_helper(script)
                lines.append(f"{series_variable} = scalar_values({raw})")
            else:
                lines.append(f"{series_variable} = {raw}")
            spec = _predicate_spec(node["predicate"], column_type)
            duration_keys_var = None
            if column_type == "duration" and spec.get("coerce") and spec.get("values"):
                _add_duration_keys_helper(script)
                duration_keys_var = f"duration_key_{counter}"
                lines.append(f"{duration_keys_var} = duration_keys({series_variable}, {_NUMPY_DURATION_SECONDS!r})")
            condition_expression = _compile_condition_expr(
                script,
                series_variable,
                spec,
                column_type,
                raw_type,
                tz,
                duration_keys_var,
            )
            lines.append(
                f"{variable} = pd.Series(({condition_expression}).fillna(False), index=df.index, dtype='boolean')"
            )
            return variable
        if kind == "binary":
            left = compile_node(node["left"], "number")
            right = compile_node(node["right"], "number")
            _add_pandas_expression_helper(script, "expression_arithmetic")
            lines.append(f"{variable} = expression_arithmetic({left}, {right}, {str(node['operator'])!r})")
            return variable
        if kind == "call":
            function = str(node["function"])
            arguments = node["arguments"]
            if function in {"abs", "round", "clip", "log", "sqrt"}:
                value = compile_node(arguments[0], "number")
                if function in {"abs", "round", "clip"}:
                    if function == "abs":
                        lines.append(f"{variable} = ({value}).abs()")
                    elif function == "round":
                        digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
                        lines.append(f"{variable} = ({value}).round({digits})")
                    else:
                        minimum = float(arguments[1]["value"])
                        maximum = float(arguments[2]["value"])
                        lines.append(f"{variable} = ({value}).clip({minimum!r}, {maximum!r})")
                else:
                    helper = "expression_log" if function == "log" else "expression_sqrt"
                    _add_pandas_expression_helper(script, helper)
                    lines.append(f"{variable} = {helper}({value})")
                return variable
            if function == "coalesce":
                values = [compile_node(argument, expected) for argument in arguments]
                _add_pandas_expression_helper(script, "expression_coalesce")
                dtype = _pandas_expression_dtype(node_type)
                lines.append(f"{variable} = expression_coalesce([{', '.join(values)}], df.index, {dtype!r})")
                return variable
            if function in {"lower", "upper", "trim"}:
                value = compile_node(arguments[0], "string")
                if function == "lower":
                    lines.append(f"{variable} = ({value}).str.lower()")
                elif function == "upper":
                    lines.append(f"{variable} = ({value}).str.upper()")
                else:
                    lines.append(f'{variable} = ({value}).str.strip(" \\t\\n\\r\\v\\f")')
                return variable
            if function == "length":
                value = compile_node(arguments[0], "string")
                lines.append(f"{variable} = pd.to_numeric(({value}).str.len(), errors='coerce').astype('float64')")
                return variable
            if function == "concat":
                values = [compile_node(argument, "string") for argument in arguments]
                combined = f"({values[0]}"
                for value in values[1:]:
                    combined += f" + {value}"
                combined += ")"
                lines.append(f"{variable} = {combined}.astype('string')")
                return variable
            raise ValueError(f"Unsupported expression function: {function}")
        if kind == "logic":
            operands = [compile_node(operand, "boolean") for operand in node["operands"]]
            _add_pandas_expression_helper(script, "expression_logic")
            lines.append(f"{variable} = expression_logic([{', '.join(operands)}], {str(node['operator'])!r}, df.index)")
            return variable
        if kind == "case":
            pairs: list[tuple[str, str]] = []
            for branch in node["branches"]:
                condition = compile_node(branch["when"], "boolean")
                value = compile_node(branch["then"], expected)
                pairs.append((condition, value))
            otherwise = compile_node(node["otherwise"], expected)
            _add_pandas_expression_helper(script, "expression_case")
            dtype = _pandas_expression_dtype(expected)
            compiled_pairs = ", ".join(f"({condition}, {value})" for condition, value in pairs)
            lines.append(f"{variable} = expression_case([{compiled_pairs}], {otherwise}, df.index, {dtype!r})")
            return variable
        raise ValueError(f"Unsupported expression node: {kind}")

    result_variable = compile_node(params["expression"], value_type)
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)
    lines.extend(prefix_lines)
    lines.append(_assign_new_column(target, result_variable, positional=positional, name_expr=name_expr))
    return lines


# Text Operations


def _compile_text_op(
    script: GeneratedScript,
    kind: str,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    if kind not in {"stripText", "capitalizeText", "lowerText", "upperText"}:
        return _compile_text_op_one(script, kind, params, positional=positional)
    lines: list[str] = []
    for reference in selected_bound_columns(params, kind):
        single = _bulk_step_params(params, reference)
        lines.extend(_compile_text_op_one(script, kind, single, positional=positional))
    return lines


def _compile_text_op_one(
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
        ('    raise ValueError("Splitting text into columns would create the reserved private row-identity column.")'),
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
        '    raise ValueError("Regex extraction would create the reserved private row-identity column.")',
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


# One-Hot Encode & Multi-Label Binarize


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


# Numeric Ops: Dense Rank, Min-Max Scale, Round, Floor, Ceil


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
    if not positional and raw in {
        "float32",
        "float64",
        "Float32",
        "Float64",
        "int8",
        "int16",
        "int32",
        "uint8",
        "uint16",
        "uint32",
        "Int8",
        "Int16",
        "Int32",
        "UInt8",
        "UInt16",
        "UInt32",
    }:
        _add_compact_min_max_scale_helper(script)
    else:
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
    if kind != "roundNumber":
        return _compile_round_floor_ceil_one(script, kind, params, positional=positional)
    lines: list[str] = []
    for reference in selected_bound_columns(params, kind):
        single = _bulk_step_params(params, reference)
        lines.extend(_compile_round_floor_ceil_one(script, kind, single, positional=positional))
    return lines


def _compile_round_floor_ceil_one(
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


# Format Datetime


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


# Pivot Longer, Pivot Wider, Lookup Columns, Replace Matches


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
    compact: bool = False,
) -> list[str]:
    names_ref = params["namesFrom"]
    values_ref = params["valuesFrom"]
    if not positional and compact:
        from ..pivot_wider import pivot_wider_key_value

        _add_compact_pivot_wider_helper(script)
        names_col = bound_column_name(names_ref, "pivotWider")
        values_col = bound_column_name(values_ref, "pivotWider")
        pairs = [
            (pivot_wider_key_value(output["key"], "pivotWider.outputs.key"), str(output["name"]))
            for output in params["outputs"]
        ]
        return [f"df = pivot_wider(df, {names_col!r}, {values_col!r}, {pairs!r})"]
    _add_pivot_wider_helper(script)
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
    file_info = params["file"]
    outputs = [(str(col["lookupColumn"]), str(col["newColumn"])) for col in params["columns"]]
    if not positional:
        file_format = str(file_info["format"])
        _add_compact_read_lookup_helper(script, file_format)
        _add_compact_lookup_columns_helper(script)
        keys_by_name = [
            (bound_column_name(key["column"], "lookupColumns"), str(key["lookupColumn"])) for key in params["keys"]
        ]
        return [
            f"lookup = read_lookup({file_info['path']!r})",
            f"df = lookup_columns(df, lookup, {keys_by_name!r}, {outputs!r})",
        ]
    _add_lookup_helpers(script)
    keys = [(bound_column_position(key["column"], "lookupColumns"), str(key["lookupColumn"])) for key in params["keys"]]
    return [
        f"lookup = read_lookup({file_info['path']!r}, {file_info['format']!r})",
        f"df = lookup_columns(df, lookup, {keys!r}, {outputs!r}, column_semantic_type)",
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


# Group By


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


# By Example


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


# Family Check Helpers (compact, exact across every member of each family)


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


# Live-Adapted Helpers (emitted only when needed)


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
        "Map a dtype string to its semantic column type.",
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
        "Return the semantic type for a Pandas Series.",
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


def _add_formula_result_helper(script: GeneratedScript, *, needs_arrow: bool = True) -> None:
    from . import _pandas_arrow_formula_helpers as afh
    from . import pandas_engine as pe

    _add_integer_widen_helpers(script)
    _add_float_integer_helper(script)
    script.add_import("from decimal import Decimal")
    script.add_import("from math import isfinite")
    script.add_import("from numbers import Integral, Real")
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
    if needs_arrow:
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
            "_pandas_formula_result",
            "formula_result",
            "Evaluate a binary arithmetic formula while preserving integer precision and Arrow decimals.",
        )
    elif "formula_result" not in script.helpers:
        script.add_helper(
            "formula_result",
            [
                "def formula_result(left, right, operator):",
                '    """Evaluate a binary arithmetic formula while checking integer precision."""',
                "    result = formula_op(left, right, operator)",
                "    validate_integer_formula(left, right, operator, result)",
                "    return result",
            ],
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


def _add_pandas_datetime_helpers(script: GeneratedScript, kind: str) -> None:
    from . import _pandas_datetime_helpers as helpers

    common = [
        (
            "_open_wrangler_temporal_read",
            "temporal_read",
            "Read date and datetime values and their storage metadata from a Series.",
        ),
        (
            "_open_wrangler_temporal_build",
            "temporal_build",
            "Rebuild a date or datetime Series in its original Pandas storage.",
        ),
        (
            "_open_wrangler_zone_info",
            "zone_info",
            "Resolve an IANA timezone name with an optional fallback timezone.",
        ),
        (
            "_open_wrangler_localize_wall",
            "localize_wall",
            "Resolve a wall-clock datetime in a timezone, shifting gaps forward and picking early folds.",
        ),
    ]
    operations = {
        "extractDatetimePart": (
            "_open_wrangler_extract_datetime_part",
            "extract_datetime_part",
            "Extract one calendar or clock component from a date or datetime Series.",
            {"_open_wrangler_temporal_read"},
        ),
        "truncateDatetime": (
            "_open_wrangler_truncate_datetime",
            "truncate_datetime",
            "Floor a date or datetime Series to a calendar or clock boundary.",
            {
                "_open_wrangler_temporal_read",
                "_open_wrangler_temporal_build",
                "_open_wrangler_zone_info",
                "_open_wrangler_localize_wall",
            },
        ),
        "dateDiff": (
            "_open_wrangler_date_diff",
            "date_difference",
            "Return the elapsed difference between two date or datetime Series.",
            {"_open_wrangler_temporal_read"},
        ),
        "dateAdd": (
            "_open_wrangler_date_add",
            "add_datetime",
            "Shift a date or datetime Series by a calendar or clock interval.",
            {
                "_open_wrangler_temporal_read",
                "_open_wrangler_temporal_build",
                "_open_wrangler_zone_info",
                "_open_wrangler_localize_wall",
            },
        ),
        "convertTimezone": (
            "_open_wrangler_convert_timezone",
            "convert_timezone",
            "Convert a datetime Series to a target IANA timezone, reading naive values as UTC.",
            {"_open_wrangler_temporal_read", "_open_wrangler_temporal_build"},
        ),
    }
    func_name, public_name, docstring, dependencies = operations[kind]
    for dependency, name, doc in common:
        if dependency in dependencies:
            _add_live_helper(script, helpers, dependency, name, doc)
    _add_live_helper(script, helpers, func_name, public_name, docstring)


def _pandas_naive_datetime64(reference: Mapping[str, Any]) -> bool:
    raw = _ref_raw_type(reference)
    family, time_zone = _ref_family(reference)
    return (
        family == "datetime"
        and time_zone is None
        and raw in {"datetime64[s]", "datetime64[ms]", "datetime64[us]", "datetime64[ns]"}
    )


def _compile_naive_datetime_operation(
    script: GeneratedScript,
    kind: str,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    if kind == "extractDatetimePart":
        ref = params["column"]
        source = _series_expr(ref, kind, positional=positional)
        part = str(params["part"])
        if part == "week":
            expression = f"({source}.dt.isocalendar().week)"
        elif part == "weekday":
            expression = f"({source}.dt.weekday + 1)"
        else:
            expression = f"{source}.dt.{part}"
        expr = f"({expression}).astype('Int64')"
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    elif kind == "truncateDatetime":
        ref = params["column"]
        source = _series_expr(ref, kind, positional=positional)
        script.add_import("import pandas as pd")
        part = str(params["part"])
        truncations = {
            "year": f"({source}.dt.normalize() - pd.to_timedelta({source}.dt.dayofyear - 1, unit='D'))",
            "month": f"({source}.dt.normalize() - pd.to_timedelta({source}.dt.day - 1, unit='D'))",
            "week": f"({source}.dt.normalize() - pd.to_timedelta({source}.dt.weekday, unit='D'))",
            "day": f"{source}.dt.normalize()",
            "hour": f"{source}.dt.floor('h')",
            "minute": f"{source}.dt.floor('min')",
        }
        expr = f"({truncations[part]}).astype({source}.dtype)"
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    elif kind == "dateAdd":
        ref = params["column"]
        source = _series_expr(ref, kind, positional=positional)
        script.add_import("import pandas as pd")
        amount = int(params["amount"])
        unit = str(params["unit"])
        if unit == "year":
            offset = f"pd.DateOffset(years={amount!r})"
        elif unit == "quarter":
            offset = f"pd.DateOffset(months={amount * 3!r})"
        elif unit == "month":
            offset = f"pd.DateOffset(months={amount!r})"
        elif unit == "week":
            offset = f"pd.Timedelta(days={amount * 7!r})"
        elif unit == "day":
            offset = f"pd.Timedelta(days={amount!r})"
        else:
            seconds = amount * {"hour": 3600, "minute": 60, "second": 1}[unit]
            offset = f"pd.Timedelta(seconds={seconds!r})"
        expr = f"({source} + {offset}).astype({source}.dtype)"
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    elif kind == "convertTimezone":
        ref = params["column"]
        source = _series_expr(ref, kind, positional=positional)
        expr = f"{source}.dt.tz_localize('UTC').dt.tz_convert({str(params['timezone'])!r})"
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    else:
        start = params["startColumn"]
        end = params["endColumn"]
        start_expr = _series_expr(start, kind, positional=positional)
        end_expr = _series_expr(end, kind, positional=positional)
        seconds = {"day": 86_400, "hour": 3_600, "second": 1}[str(params["unit"])]
        expr = f"(({end_expr} - {start_expr}).dt.total_seconds() / {seconds!r}).astype('float64')"
        target = str(params["newColumn"])
        in_place = False

    if in_place:
        return [_assign_in_place(params["column"], kind, expr, positional=positional)]
    prefix_lines, name_expr = _long_output_guard(str(target), positional=positional)
    return [*prefix_lines, _assign_new_column(str(target), expr, positional=positional, name_expr=name_expr)]


def _compile_datetime_operation(
    script: GeneratedScript,
    kind: str,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    references = [params["startColumn"], params["endColumn"]] if kind == "dateDiff" else [params["column"]]
    if all(_pandas_naive_datetime64(reference) for reference in references):
        return _compile_naive_datetime_operation(script, kind, params, positional=positional)
    _add_pandas_datetime_helpers(script, kind)
    if kind == "extractDatetimePart":
        ref = params["column"]
        expr = f"extract_datetime_part({_series_expr(ref, kind, positional=positional)}, {str(params['part'])!r})"
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    elif kind == "truncateDatetime":
        ref = params["column"]
        expr = f"truncate_datetime({_series_expr(ref, kind, positional=positional)}, {str(params['part'])!r})"
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    elif kind == "dateAdd":
        ref = params["column"]
        expr = (
            f"add_datetime({_series_expr(ref, kind, positional=positional)}, "
            f"{int(params['amount'])!r}, {str(params['unit'])!r})"
        )
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    elif kind == "convertTimezone":
        ref = params["column"]
        expr = f"convert_timezone({_series_expr(ref, kind, positional=positional)}, {str(params['timezone'])!r})"
        target = params.get("newColumn")
        in_place = target is None or target == bound_column_name(ref, kind)
    else:
        start = params["startColumn"]
        end = params["endColumn"]
        expr = (
            f"date_difference({_series_expr(start, kind, positional=positional)}, "
            f"{_series_expr(end, kind, positional=positional)}, {str(params['unit'])!r})"
        )
        target = str(params["newColumn"])
        in_place = False

    if in_place:
        return [_assign_in_place(params["column"], kind, expr, positional=positional)]
    prefix_lines, name_expr = _long_output_guard(str(target), positional=positional)
    return [*prefix_lines, _assign_new_column(str(target), expr, positional=positional, name_expr=name_expr)]


def _add_pandas_window_helper(script: GeneratedScript, *, function: str, has_order: bool) -> None:
    state = script.helper_state.setdefault("window_function", {"funcs": set(), "has_order": False})
    state["funcs"].add(function)
    if has_order:
        state["has_order"] = True
    funcs: set[str] = state["funcs"]
    needs_order: bool = state["has_order"]
    needs_take = bool(funcs & {"lag", "lead"})
    needs_numeric = bool(funcs - {"row_number", "rank", "dense_rank", "lag", "lead"})

    lines: list[str] = [
        "def window_function(index, function, values=None, partition_by=(), order_by=(), offset=1, window=None):",
        '    """Calculate a window function within partitions using the requested sort order."""',
        "    from decimal import Decimal",
    ]
    if needs_order:
        lines.append("    from functools import cmp_to_key")
    lines.extend(
        [
            "    import numpy as np",
            "    import pandas as pd",
            "    n = len(index)",
            "    def scalar(value):",
            '        """Normalize one scalar, mapping missing and NaN values to None."""',
            "        try:",
            "            absent = pd.isna(value)",
            "        except (TypeError, ValueError):",
            "            absent = False",
            "        if isinstance(absent, (bool, np.bool_)) and bool(absent):",
            "            return None",
            "        if isinstance(value, np.generic):",
            "            value = value.item()",
            "        if isinstance(value, Decimal) and value.is_nan():",
            "            return None",
            "        return 0.0 if isinstance(value, float) and value == 0 else value",
            "    partition_values = [[scalar(v) for v in series] for series in partition_by]",
            "    groups = {}",
            "    for row in range(n):",
            "        groups.setdefault(tuple(col[row] for col in partition_values), []).append(row)",
        ]
    )
    if needs_order:
        lines.extend(
            [
                "    order_values = [([scalar(v) for v in s], d, nu) for s, d, nu in order_by]",
                "    def compare_rows(left, right):",
                '        """Compare two rows by the requested ordering rules."""',
                "        for vals, direction, nulls in order_values:",
                "            lv, rv = vals[left], vals[right]",
                "            if lv is None or rv is None:",
                "                if lv is None and rv is None:",
                "                    continue",
                "                return -1 if (lv is None) == (nulls == 'first') else 1",
                "            if lv == rv:",
                "                continue",
                "            less = lv < rv",
                "            return -1 if (not less if direction == 'desc' else less) else 1",
                "        return 0",
                "    order_key = cmp_to_key(compare_rows)",
                (
                    "    ordered_groups = [sorted(rows, key=order_key) if len(rows) > 1 else rows "
                    "for rows in groups.values()]"
                ),
            ]
        )
    else:
        lines.append("    ordered_groups = list(groups.values())")

    if needs_numeric:
        lines.extend(
            [
                "    def numeric_values(series):",
                '        """Convert a numeric Series to floats with missing values as None."""',
                "        out = []",
                "        for raw in series:",
                "            val = scalar(raw)",
                "            if val is None:",
                "                out.append(None)",
                "                continue",
                "            try:",
                "                num = float(val)",
                "            except (TypeError, ValueError) as error:",
                "                raise ValueError('Window function requires a numeric column.') from error",
                "            out.append(0.0 if num == 0 else num)",
                "        return out",
            ]
        )
    if needs_take:
        lines.extend(
            [
                "    def take_source(series, positions):",
                '        """Select rows by position with negative positions as typed missing values."""',
                "        dtype = series.dtype",
                "        if any(p < 0 for p in positions):",
                "            if isinstance(dtype, pd.api.extensions.ExtensionDtype):",
                (
                    "                return pd.Series([pd.NA if p < 0 else series.iloc[p] for p in positions], "
                    "index=index, dtype=dtype)"
                ),
                "            if pd.api.types.is_integer_dtype(dtype):",
                (
                    "                return pd.Series(pd.array([pd.NA if p < 0 else int(series.iloc[p]) "
                    "for p in positions], dtype='Int64'), index=index)"
                ),
                "            if pd.api.types.is_bool_dtype(dtype):",
                (
                    "                return pd.Series(pd.array([pd.NA if p < 0 else bool(series.iloc[p]) "
                    "for p in positions], dtype='boolean'), index=index)"
                ),
                (
                    "            return pd.Series([None if p < 0 else series.iloc[p] for p in positions], "
                    "index=index, dtype=dtype)"
                ),
                "        if isinstance(dtype, pd.api.extensions.ExtensionDtype):",
                "            return pd.Series([series.iloc[p] for p in positions], index=index, dtype=dtype)",
                "        return pd.Series(series.to_numpy()[positions], index=index, dtype=dtype)",
            ]
        )

    single_func = len(funcs) == 1
    if funcs & {"row_number", "rank", "dense_rank"}:
        rank_funcs = funcs & {"row_number", "rank", "dense_rank"}
        indent = "    " if single_func else "        "
        if not single_func:
            lines.append(f"    if function in {sorted(rank_funcs)!r}:")
        lines.append(f"{indent}result = [1] * n")
        lines.append(f"{indent}for rows in ordered_groups:")
        if rank_funcs == {"row_number"}:
            lines.append(f"{indent}    for position, row in enumerate(rows):")
            lines.append(f"{indent}        result[row] = position + 1")
        else:
            if "row_number" in rank_funcs:
                lines.append(f"{indent}    if function == 'row_number':")
                lines.append(f"{indent}        for position, row in enumerate(rows):")
                lines.append(f"{indent}            result[row] = position + 1")
                lines.append(f"{indent}        continue")
            if needs_order:
                lines.extend(
                    [
                        f"{indent}    if not order_values:",
                        f"{indent}        continue",
                        f"{indent}    previous_key, current = None, 0",
                        f"{indent}    for position, row in enumerate(rows):",
                        f"{indent}        key = tuple(col[row] for col, _, _ in order_values)",
                        f"{indent}        if position == 0 or key != previous_key:",
                        (
                            f"{indent}            current = position + 1"
                            if rank_funcs == {"rank"}
                            else (
                                f"{indent}            current = current + 1"
                                if rank_funcs == {"dense_rank"}
                                else (
                                    f"{indent}            current = position + 1 if function == 'rank' else current + 1"
                                )
                            )
                        ),
                        f"{indent}            previous_key = key",
                        f"{indent}        result[row] = current",
                    ]
                )
        lines.append(f"{indent}return pd.Series(pd.array(result, dtype='Int64'), index=index)")

    if needs_take:
        take_funcs = funcs & {"lag", "lead"}
        indent = "    " if single_func else "        "
        if not single_func:
            lines.append(f"    if function in {sorted(take_funcs)!r}:")
        src_expr = (
            "position - offset"
            if take_funcs == {"lag"}
            else "position + offset"
            if take_funcs == {"lead"}
            else "position - offset if function == 'lag' else position + offset"
        )
        lines.extend(
            [
                f"{indent}source_positions = [-1] * n",
                f"{indent}for rows in ordered_groups:",
                f"{indent}    for position, row in enumerate(rows):",
                f"{indent}        source = {src_expr}",
                f"{indent}        if 0 <= source < len(rows):",
                f"{indent}            source_positions[row] = rows[source]",
                f"{indent}return take_source(values, source_positions)",
            ]
        )

    if needs_numeric:
        num_funcs = funcs - {"row_number", "rank", "dense_rank", "lag", "lead"}
        lines.extend(["    converted = numeric_values(values)", "    output = [None] * n"])
        single_num = len(num_funcs) == 1
        first_num = True

        def num_branch(cond: str, body: list[str]) -> None:
            nonlocal first_num
            if single_num:
                lines.extend(f"    {line}" for line in body)
            else:
                kw = "if" if first_num else "elif"
                lines.append(f"    {kw} {cond}:")
                lines.extend(f"        {line}" for line in body)
                first_num = False

        if "cumsum" in num_funcs:
            num_branch(
                "function == 'cumsum'",
                [
                    "for rows in ordered_groups:",
                    "    total = 0.0",
                    "    for row in rows:",
                    "        if (value := converted[row]) is not None:",
                    "            total += value",
                    "            output[row] = total",
                ],
            )
        if "cummean" in num_funcs:
            num_branch(
                "function == 'cummean'",
                [
                    "for rows in ordered_groups:",
                    "    total, count = 0.0, 0",
                    "    for row in rows:",
                    "        if (value := converted[row]) is not None:",
                    "            total += value",
                    "            count += 1",
                    "            output[row] = total / count",
                ],
            )
        if num_funcs & {"cummin", "cummax"}:
            cmp_expr = (
                "value < current"
                if (num_funcs & {"cummin", "cummax"}) == {"cummin"}
                else "value > current"
                if (num_funcs & {"cummin", "cummax"}) == {"cummax"}
                else "(value < current if function == 'cummin' else value > current)"
            )
            num_branch(
                f"function in {sorted(num_funcs & {'cummin', 'cummax'})!r}",
                [
                    "for rows in ordered_groups:",
                    "    current = None",
                    "    for row in rows:",
                    "        value = converted[row]",
                    "        if value is not None:",
                    f"            if current is None or {cmp_expr}:",
                    "                current = value",
                    "            output[row] = current",
                ],
            )
        if num_funcs & {"rolling_sum", "rolling_mean"}:
            roll_funcs = num_funcs & {"rolling_sum", "rolling_mean"}
            out_expr = (
                "running"
                if roll_funcs == {"rolling_sum"}
                else "running / count"
                if roll_funcs == {"rolling_mean"}
                else "running if function == 'rolling_sum' else running / count"
            )
            num_branch(
                f"function in {sorted(roll_funcs)!r}",
                [
                    "size = int(window or 1)",
                    "for rows in ordered_groups:",
                    "    running, count = 0.0, 0",
                    "    for position, row in enumerate(rows):",
                    "        value = converted[row]",
                    "        if value is not None:",
                    "            running += value",
                    "            count += 1",
                    (
                        "        if (expired_pos := position - size) >= 0 and "
                        "(expired := converted[rows[expired_pos]]) is not None:"
                    ),
                    "            running -= expired",
                    "            count -= 1",
                    "        if count:",
                    f"            output[row] = {out_expr}",
                ],
            )
        if "pct_change" in num_funcs:
            num_branch(
                "function == 'pct_change'",
                [
                    "for rows in ordered_groups:",
                    "    previous = None",
                    "    for position, row in enumerate(rows):",
                    "        value = converted[row]",
                    "        if position > 0 and previous is not None and value is not None and previous != 0:",
                    "            output[row] = (value - previous) / previous",
                    "        previous = value",
                ],
            )
        if "percent_of_group" in num_funcs:
            num_branch(
                "function == 'percent_of_group'",
                [
                    "for rows in ordered_groups:",
                    "    present = [float(value) for row in rows if (value := converted[row]) is not None]",
                    "    total = sum(present)",
                    "    if present and total != 0:",
                    "        for row in rows:",
                    "            if (value := converted[row]) is not None:",
                    "                output[row] = value * 100.0 / total",
                ],
            )
        lines.append(
            "    return pd.Series([float('nan') if value is None else value for value in output], "
            "index=index, dtype='float64')"
        )

    script.helpers["window_function"] = lines


def _compile_window_function(
    script: GeneratedScript,
    params: Mapping[str, Any],
    *,
    positional: bool,
) -> list[str]:
    function = str(params["function"])
    _add_pandas_window_helper(script, function=function, has_order=bool(params["orderBy"]))
    arguments = ["df.index", repr(function)]
    if "column" in params:
        arguments.append(_series_expr(params["column"], "windowFunction", positional=positional))
    else:
        arguments.append("None")
    partition_arguments = [
        _series_expr(reference, "windowFunction", positional=positional) for reference in params["partitionBy"]
    ]
    arguments.append(f"[{', '.join(partition_arguments)}]")
    order_arguments = []
    for rule in params["orderBy"]:
        series = _series_expr(rule["column"], "windowFunction", positional=positional)
        order_arguments.append(f"({series}, {str(rule['direction'])!r}, {str(rule['nulls'])!r})")
    arguments.append(f"[{', '.join(order_arguments)}]")
    if function in {"lag", "lead"} and "offset" in params:
        arguments.append(f"offset={int(params['offset'])!r}")
    if function in {"rolling_mean", "rolling_sum"} and "window" in params:
        arguments.append(f"window={int(params['window'])!r}")
    call = f"window_function({', '.join(arguments)})"
    target = str(params["newColumn"])
    prefix_lines, name_expr = _long_output_guard(target, positional=positional)
    if positional:
        script.add_import("import pandas as pd")
    return [
        *prefix_lines,
        _assign_new_column(target, call, positional=positional, name_expr=name_expr),
    ]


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
            '    """Return whether a column label uses the private row-identity prefix."""',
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
            "        'ps': (1, 10**12), 'fs': (1, 10**15), 'as': (1, 10**18),",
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
            ('            raise ValueError("One-hot encoding would create the reserved private row-identity column.")'),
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
                '        raise ValueError("Multi-label binarization would create the '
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
            ('        raise ValueError("Pivot longer would create the reserved private row-identity column.")'),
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


def _add_compact_cast_helper(script: GeneratedScript, helper_name: str) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    if helper_name == "cast_text_to_float":
        script.add_helper(
            "cast_text_to_float",
            [
                "def cast_text_to_float(series):",
                '    """Parse numeric strings into nullable Float64, leaving invalid or non-finite values missing."""',
                "    text = series.astype('string').str.strip(' \\t\\r\\n')",
                (
                    "    valid = text.str.fullmatch("
                    "r'[+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?').fillna(False)"
                ),
                "    parsed = text.where(valid).astype('Float64')",
                "    return parsed.where(np.isfinite(parsed.to_numpy(dtype=np.float64, na_value=np.nan)))",
            ],
        )
    elif helper_name == "cast_text_to_integer":
        script.add_helper(
            "cast_text_to_integer",
            [
                "def cast_text_to_integer(series):",
                '    """Parse base-10 integer strings into nullable Int64 within signed 64-bit bounds."""',
                "    text = series.astype('string').str.strip(' \\t\\r\\n')",
                "    valid = text.str.fullmatch(r'[+-]?[0-9]+').fillna(False).to_numpy(dtype=bool)",
                "    digits = text.str.lstrip('+-').str.lstrip('0').str.len().fillna(0).to_numpy(dtype=np.int64)",
                "    data, missing = np.zeros(len(series), dtype=np.int64), np.ones(len(series), dtype=bool)",
                "    short = valid & (digits <= 18)",
                "    data[short] = text[short].str.lstrip('+').astype('Int64').to_numpy(dtype=np.int64)",
                "    missing[short] = False",
                "    for pos in np.flatnonzero(valid & (digits == 19)):",
                "        number = int(text.iloc[pos])",
                "        if -(2**63) <= number < 2**63:",
                "            data[pos], missing[pos] = number, False",
                "    return pd.Series(pd.arrays.IntegerArray(data, missing), index=series.index, name=series.name)",
            ],
        )
    elif helper_name == "cast_text_to_boolean":
        script.add_helper(
            "cast_text_to_boolean",
            [
                "def cast_text_to_boolean(series):",
                '    """Parse true/false text values into nullable boolean."""',
                "    text = series.astype('string').str.strip(' \\t\\r\\n')",
                "    out = pd.Series(pd.NA, index=series.index, name=series.name, dtype='boolean')",
                "    out[text.str.fullmatch(r'[Tt][Rr][Uu][Ee]').fillna(False)] = True",
                "    out[text.str.fullmatch(r'[Ff][Aa][Ll][Ss][Ee]').fillna(False)] = False",
                "    return out",
            ],
        )
    elif helper_name == "cast_float_to_integer":
        script.add_helper(
            "cast_float_to_integer",
            [
                "def cast_float_to_integer(series):",
                '    """Truncate finite floats within signed 64-bit bounds into nullable Int64."""',
                "    numbers = series.to_numpy(dtype=np.float64, na_value=np.nan)",
                "    truncated = np.trunc(numbers)",
                (
                    "    present = (series.notna().to_numpy(dtype=bool) & np.isfinite(numbers)"
                    " & (truncated >= -(2.0**63)) & (truncated < 2.0**63))"
                ),
                "    data = np.zeros(len(series), dtype=np.int64)",
                "    data[present] = truncated[present].astype(np.int64)",
                "    return pd.Series(pd.arrays.IntegerArray(data, ~present), index=series.index, name=series.name)",
            ],
        )
    else:
        script.add_helper(
            "cast_float_to_boolean",
            [
                "def cast_float_to_boolean(series):",
                '    """Convert non-NaN floats into nullable boolean using zero as false."""',
                "    numbers = series.to_numpy(dtype=np.float64, na_value=np.nan)",
                "    present = series.notna().to_numpy(dtype=bool) & ~np.isnan(numbers)",
                "    data = np.zeros(len(series), dtype=bool)",
                "    data[present] = numbers[present] != 0",
                "    return pd.Series(pd.arrays.BooleanArray(data, ~present), index=series.index, name=series.name)",
            ],
        )


def _add_compact_min_max_scale_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "min_max_scale",
        [
            "def min_max_scale(series):",
            '    """Scale finite numeric values linearly into [0, 1]."""',
            "    dtype = 'Float64' if isinstance(series.dtype, pd.api.extensions.ExtensionDtype) else 'float64'",
            "    numeric = series.astype(dtype)",
            "    finite = numeric.where(np.isfinite(numeric))",
            "    if not finite.notna().any():",
            "        return finite",
            "    lo, hi = float(finite.min()), float(finite.max())",
            "    span = hi - lo",
            "    if pd.isna(span) or span == 0:",
            "        return finite.where(finite.isna(), 0.0)",
            "    return (finite - lo) / span if np.isfinite(span) else (finite / 2 - lo / 2) / (hi / 2 - lo / 2)",
        ],
    )


def _add_compact_pivot_wider_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    prefix = INTERNAL_ROW_ID_PREFIX.casefold()
    script.add_helper(
        "pivot_wider",
        [
            "def pivot_wider(df, names_from, values_from, outputs):",
            '    """Pivot unique identifier-and-key rows into declared output columns."""',
            (
                "    id_cols = [col for col in df.columns if col not in (names_from, values_from)"
                f" and not str(col).casefold().startswith({prefix!r})]"
            ),
            "    keys = [key for key, _ in outputs]",
            "    out_names = [name for _, name in outputs]",
            "    def fold(v):",
            '        """Fold ASCII case and German sharp s for collision checks."""',
            "        return ''.join(",
            "            chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c for c in v",
            "        )",
            "    folded_out = [fold(name) for name in out_names]",
            f"    if any(name.casefold().startswith({prefix!r}) for name in out_names):",
            ('        raise ValueError("Pivot wider would create the reserved private row-identity column.")'),
            "    if len(set(folded_out)) != len(folded_out) or (set(folded_out) & {fold(str(c)) for c in id_cols}):",
            "        raise ValueError('Pivot wider output names must not collide case-insensitively.')",
            "    names, values = df[names_from], df[values_from]",
            "    bad_type = names.map(lambda v: not isinstance(v, str), na_action=None).astype(bool)",
            "    if (names.isna() | bad_type | ~names.isin(keys)).any():",
            "        raise ValueError('Every Pivot wider namesFrom value must match a declared typed key.')",
            "    if id_cols:",
            "        codes = df.groupby(id_cols, sort=False, dropna=False, observed=True).ngroup()",
            "        result = df.loc[~codes.duplicated(), id_cols].reset_index(drop=True)",
            "        for id_col in id_cols:",
            "            if str(result[id_col].dtype) == 'str':",
            "                result[id_col] = result[id_col].astype('string')",
            "        group_count = len(result)",
            "    else:",
            "        group_count = 1 if len(df) else 0",
            "        codes = pd.Series([0] * len(df), dtype='int64')",
            "        result = pd.DataFrame(index=range(group_count))",
            "    if pd.DataFrame({'g': codes.to_numpy(), 'k': names.to_numpy()}).duplicated().any():",
            "        raise ValueError('Pivot wider found duplicate identifier-and-key rows.')",
            "    dtype = values.dtype",
            "    for key_val, out_name in outputs:",
            "        if isinstance(dtype, pd.CategoricalDtype):",
            "            cat = pd.Categorical(",
            "                [None] * group_count, categories=dtype.categories, ordered=dtype.ordered",
            "            )",
            "            col = pd.Series(cat, name=out_name)",
            "        elif pd.api.types.is_integer_dtype(dtype):",
            "            unsigned = pd.api.types.is_unsigned_integer_dtype(dtype)",
            "            int_dt = pd.UInt64Dtype() if unsigned else pd.Int64Dtype()",
            "            col = pd.Series(pd.array([pd.NA] * group_count, dtype=int_dt), name=out_name)",
            "        elif pd.api.types.is_bool_dtype(dtype):",
            "            col = pd.Series(pd.array([pd.NA] * group_count, dtype=pd.BooleanDtype()), name=out_name)",
            "        elif isinstance(dtype, np.dtype) and pd.api.types.is_float_dtype(dtype):",
            "            col = pd.Series(np.full(group_count, np.nan, dtype=dtype), name=out_name)",
            "        else:",
            "            col = pd.Series(pd.array([pd.NA] * group_count, dtype=dtype), name=out_name)",
            "        mask = names.eq(key_val)",
            "        target = codes.loc[mask].astype('int64').to_list()",
            "        if target:",
            "            col.iloc[target] = values.loc[mask].array",
            "        result[out_name] = col.array",
            "    result.columns = pd.Index(list(result.columns), dtype='object', tupleize_cols=False)",
            "    return result.reset_index(drop=True)",
        ],
    )


def _add_compact_read_lookup_helper(script: GeneratedScript, file_format: str) -> None:
    script.add_import("import pandas as pd")
    if file_format in {"csv", "tsv"}:
        sep = "\\t" if file_format == "tsv" else ","
        body = [
            "    try:",
            "        try:",
            f"            frame = pd.read_csv(path, sep='{sep}', encoding='utf-8', dtype_backend='numpy_nullable')",
            "        except pd.errors.EmptyDataError:",
            "            frame = pd.DataFrame()",
            "    except (OSError, ValueError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    return frame.reset_index(drop=True)",
        ]
    elif file_format == "parquet":
        body = [
            "    import pyarrow as pa",
            "    import pyarrow.parquet as pq",
            "    nullable = {",
            "        pa.bool_(): pd.BooleanDtype(),",
            "        pa.string(): pd.StringDtype(),",
            "        pa.large_string(): pd.StringDtype(),",
            "    }",
            "    for bits in (8, 16, 32, 64):",
            "        nullable[getattr(pa, f'int{bits}')()] = getattr(pd, f'Int{bits}Dtype')()",
            "        nullable[getattr(pa, f'uint{bits}')()] = getattr(pd, f'UInt{bits}Dtype')()",
            "    def mapper(arrow_type):",
            '        """Keep Parquet floats, decimals, and dates Arrow-backed."""',
            "        if pa.types.is_floating(arrow_type) or pa.types.is_decimal(arrow_type):",
            "            return pd.ArrowDtype(arrow_type)",
            "        if pa.types.is_date(arrow_type):",
            "            return pd.ArrowDtype(arrow_type)",
            "        return nullable.get(arrow_type)",
            "    try:",
            "        frame = pq.read_table(path).to_pandas(types_mapper=mapper)",
            "        if any(name is not None for name in frame.index.names):",
            "            frame = frame.reset_index()",
            "    except (OSError, ValueError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    return frame.reset_index(drop=True)",
        ]
    else:
        body = [
            "    try:",
            "        frame = pd.read_json(path, lines=True, dtype_backend='numpy_nullable')",
            "    except (OSError, ValueError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    return frame.reset_index(drop=True)",
        ]
    script.add_helper(
        "read_lookup",
        [
            "def read_lookup(path):",
            '    """Read a lookup file with nullable Pandas dtypes."""',
            *body,
        ],
    )


def _add_compact_lookup_columns_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "lookup_columns",
        [
            "def lookup_columns(df, lookup, keys, outputs):",
            '    """Append columns matched by exact unique lookup keys while preserving row order."""',
            "    def fold(name):",
            '        """Fold ASCII case and German sharp s for collision checks."""',
            "        return ''.join(",
            "            chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c for c in name",
            "        )",
            "    def col_kind(series):",
            '        """Classify a Pandas Series into its lookup semantic type."""',
            "        dt = series.dtype",
            "        arrow = getattr(dt, 'pyarrow_dtype', None)",
            "        if arrow is not None:",
            "            import pyarrow as pa",
            "            if pa.types.is_struct(arrow): return 'struct'",
            "            if pa.types.is_list(arrow) or pa.types.is_large_list(arrow): return 'list'",
            "            if pa.types.is_date(arrow): return 'date'",
            "            if pa.types.is_timestamp(arrow): return 'datetime'",
            "            if pa.types.is_duration(arrow): return 'duration'",
            "            if pa.types.is_decimal(arrow): return 'decimal'",
            "        if dt == object:",
            "            inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "            if inferred in {'string', 'unicode'}: return 'string'",
            "            if inferred == 'boolean': return 'boolean'",
            "            if inferred == 'integer': return 'integer'",
            "            if inferred in {'floating', 'mixed-integer-float'}: return 'float'",
            "            if inferred == 'date': return 'date'",
            "            sample = series.dropna()",
            "            if len(sample) and isinstance(sample.iloc[0], dict): return 'struct'",
            "            if len(sample) and isinstance(sample.iloc[0], (list, np.ndarray)): return 'list'",
            "            return 'unknown'",
            "        if pd.api.types.is_bool_dtype(dt): return 'boolean'",
            "        if pd.api.types.is_integer_dtype(dt): return 'integer'",
            "        if pd.api.types.is_float_dtype(dt): return 'float'",
            "        if pd.api.types.is_datetime64_any_dtype(dt): return 'datetime'",
            "        if pd.api.types.is_timedelta64_dtype(dt): return 'duration'",
            "        if pd.api.types.is_string_dtype(dt): return 'string'",
            "        return 'unknown'",
            "    def spell(v):",
            '        """Format a duplicate key scalar identically to live lookup errors."""',
            "        if isinstance(v, bool): return 'true' if v else 'false'",
            "        if isinstance(v, str):",
            "            return '\"' + v.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"') + '\"'",
            "        return str(v)",
            "    label = {'string': 'text', 'boolean': 'Boolean'}",
            "    copyable = {'string', 'integer', 'float', 'decimal', 'boolean', 'date', 'datetime', 'duration'}",
            "    lookup_names = [str(name) for name in lookup.columns]",
            "    for needed in [*(rk for _, rk in keys), *(lo for lo, _ in outputs)]:",
            "        if needed not in lookup_names:",
            "            raise ValueError(f'The lookup file has no column named {needed!r}.')",
            "        if lookup_names.count(needed) > 1:",
            "            raise ValueError(f'The lookup file has more than one column named {needed!r}.')",
            "    for lo, _ in outputs:",
            "        kind = col_kind(lookup.iloc[:, lookup_names.index(lo)])",
            "        if kind not in copyable:",
            '            raise ValueError(f"Lookup column {lo!r} holds {kind} values, which can\'t be added.")',
            "    taken = {fold(str(name)): str(name) for name in df.columns}",
            "    for _, new_col in outputs:",
            "        key = fold(new_col)",
            "        if key in taken:",
            "            raise ValueError(",
            "                f'Look up columns would add {new_col!r}, '",
            "                f'but the data already has a column named {taken[key]!r}.'",
            "            )",
            "        taken[key] = new_col",
            "    key_kinds = []",
            "    for left_col, right_col in keys:",
            "        lk, rk = col_kind(df[left_col]), col_kind(lookup.iloc[:, lookup_names.index(right_col)])",
            "        if lk != rk:",
            "            raise ValueError(",
            '                f"Can\'t match {left_col!r} ({label.get(lk, lk)}) "',
            '                f"with lookup column {right_col!r} ({label.get(rk, rk)}). "',
            "                'Key columns must have the same type.'",
            "            )",
            "        key_kinds.append(rk)",
            "    def norm_part(series, kind):",
            '        """Normalize one key column to Python scalars for exact dict matching."""',
            "        vals = series.to_numpy(dtype=object, na_value=None)",
            "        present = ~np.asarray(series.isna(), dtype=bool)",
            "        if kind == 'integer':",
            "            return [int(v) if ok else None for v, ok in zip(vals, present)]",
            "        if kind == 'boolean':",
            "            return [bool(v) if ok else None for v, ok in zip(vals, present)]",
            "        return [v if ok else None for v, ok in zip(vals, present)]",
            "    right_parts = [",
            "        norm_part(lookup.iloc[:, lookup_names.index(rk)], k) for (_, rk), k in zip(keys, key_kinds)",
            "    ]",
            "    index = {}",
            "    for row_idx, row_key in enumerate(zip(*right_parts)):",
            "        if any(v is None for v in row_key):",
            "            continue",
            "        if row_key in index:",
            "            parts = ' and '.join(f'{rk} = {spell(v)}' for (_, rk), v in zip(keys, row_key))",
            "            raise ValueError(",
            "                f'The lookup file has more than one row where {parts}. '",
            "                'Each key must match at most one row.'",
            "            )",
            "        index[row_key] = row_idx",
            "    left_parts = [norm_part(df[lk], k) for (lk, _), k in zip(keys, key_kinds)]",
            "    matched_gen = (",
            "        -1 if any(v is None for v in rk) else index.get(rk, -1) for rk in zip(*left_parts)",
            "    )",
            "    positions = np.fromiter(matched_gen, dtype=np.int64, count=len(df))",
            "    matched = positions >= 0",
            "    added = []",
            "    for lo, new_col in outputs:",
            "        series = lookup.iloc[:, lookup_names.index(lo)]",
            "        dt = series.dtype",
            "        if isinstance(dt, np.dtype) and dt.kind == 'O':",
            "            vals = np.full(len(df), None, dtype=object)",
            "            vals[matched] = series.to_numpy()[positions[matched]]",
            "            added.append(pd.Series(vals, index=df.index, dtype=object, name=new_col))",
            "            continue",
            "        arr = series.array",
            "        if isinstance(dt, np.dtype) and dt.kind in 'biuf':",
            "            data, mask = series.to_numpy(), np.zeros(len(series), dtype=bool)",
            "            if dt.kind == 'b':",
            "                arr = pd.arrays.BooleanArray(data, mask)",
            "            elif dt.kind == 'f':",
            "                arr = pd.arrays.FloatingArray(",
            "                    data.astype(np.float64 if dt.itemsize > 4 else np.float32), mask",
            "                )",
            "            else:",
            "                arr = pd.arrays.IntegerArray(data, mask)",
            "        added.append(pd.Series(arr.take(positions, allow_fill=True), index=df.index, name=new_col))",
            "    return pd.concat([df, *added], axis=1)",
        ],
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
