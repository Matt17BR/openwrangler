"""Derive standalone Python helpers for generated DuckDB scripts from runtime sources."""

from __future__ import annotations

import ast
import inspect
from functools import cache
from types import ModuleType

from .. import parquet_durations
from . import _duckdb_sql_primitives

_SCRIPT_SYMBOL_RENAMES = {
    "EngineError": "ValueError",
    "_quote_ident": "quote_identifier",
    "_literal_file_path": "literal_file_path",
    "_sql_literal": "sql_literal",
    "_duckdb_interval_text": "interval_text",
    "_parquet_arrow_type": "parquet_arrow_type",
    "_parquet_temporal_condition": "parquet_temporal_condition",
    "_parquet_duration_replacements": "parquet_duration_replacements",
}


class _StandaloneScriptNormalizer(ast.NodeTransformer):
    """Strip type annotations, docstrings, and runtime-only symbol names for emitted scripts."""

    def _strip_docstring(self, body: list[ast.stmt]) -> list[ast.stmt]:
        if (
            body
            and isinstance(body[0], ast.Expr)
            and isinstance(body[0].value, ast.Constant)
            and isinstance(body[0].value.value, str)
        ):
            return body[1:]
        return body

    def visit_FunctionDef(self, node: ast.FunctionDef) -> ast.AST:
        node.name = _SCRIPT_SYMBOL_RENAMES.get(node.name, node.name)
        node.returns = None
        for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
            arg.annotation = None
        if node.args.vararg is not None:
            node.args.vararg.annotation = None
        if node.args.kwarg is not None:
            node.args.kwarg.annotation = None
        node.body = self._strip_docstring(node.body)
        return self.generic_visit(node)

    def visit_ClassDef(self, node: ast.ClassDef) -> ast.AST:
        node.body = self._strip_docstring(node.body)
        is_dataclass = any(
            (isinstance(d, ast.Name) and d.id == "dataclass")
            or (isinstance(d, ast.Call) and isinstance(d.func, ast.Name) and d.func.id == "dataclass")
            for d in node.decorator_list
        )
        if is_dataclass:
            for index, stmt in enumerate(node.body):
                if isinstance(stmt, ast.AnnAssign):
                    stmt.annotation = ast.Name(id="object", ctx=ast.Load())
                    if stmt.value is not None:
                        stmt.value = self.visit(stmt.value)
                else:
                    visited = self.visit(stmt)
                    if isinstance(visited, ast.stmt):
                        node.body[index] = visited
            return node
        return self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> ast.AST | None:
        if node.value is None:
            return None
        return self.generic_visit(ast.Assign(targets=[node.target], value=node.value))

    def visit_Name(self, node: ast.Name) -> ast.AST:
        node.id = _SCRIPT_SYMBOL_RENAMES.get(node.id, node.id)
        return node


def _statement_name(node: ast.stmt) -> str | None:
    if isinstance(node, (ast.FunctionDef, ast.ClassDef)):
        return node.name
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
        return node.targets[0].id
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
        return node.target.id
    return None


def _extract_module_statements(
    module: ModuleType,
    *,
    include: tuple[str, ...] | None = None,
    exclude: frozenset[str] = frozenset(),
) -> str:
    tree = ast.parse(inspect.getsource(module))
    selected: list[ast.stmt] = []
    if include is not None:
        by_name = {name: stmt for stmt in tree.body if (name := _statement_name(stmt)) is not None}
        for name in include:
            selected.append(by_name[name])
    else:
        for stmt in tree.body:
            if isinstance(stmt, (ast.Import, ast.ImportFrom)):
                continue
            if (
                isinstance(stmt, ast.Expr)
                and isinstance(stmt.value, ast.Constant)
                and isinstance(stmt.value.value, str)
            ):
                continue
            name = _statement_name(stmt)
            if name in exclude:
                continue
            selected.append(stmt)
    normalized_body: list[ast.stmt] = []
    normalizer = _StandaloneScriptNormalizer()
    for stmt in selected:
        updated = normalizer.visit(stmt)
        if isinstance(updated, ast.stmt):
            normalized_body.append(updated)
    output = ast.Module(body=normalized_body, type_ignores=[])
    ast.fix_missing_locations(output)
    return ast.unparse(output)


@cache
def duckdb_interval_helper_source() -> str:
    """Return the standalone ``interval_text`` helper derived from ``_duckdb_sql_primitives``."""
    return _extract_module_statements(_duckdb_sql_primitives, include=("_duckdb_interval_text",))


@cache
def duckdb_parquet_script_helpers_source() -> str:
    """Return standalone Parquet/Arrow metadata and path helpers derived from runtime modules."""
    parquet_source = _extract_module_statements(parquet_durations, exclude=frozenset({"_Slot"}))
    primitives_source = _extract_module_statements(
        _duckdb_sql_primitives,
        include=(
            "_quote_ident",
            "_literal_file_path",
            "_PARQUET_ARROW_TYPES",
            "_parquet_arrow_type",
            "_parquet_temporal_condition",
            "_DURATION_MICROSECONDS",
            "_parquet_duration_replacements",
        ),
    )
    sql_literal_helper = 'def sql_literal(value):\n    return "\'" + str(value).replace("\'", "\'\'") + "\'"'
    return "\n\n\n".join((parquet_source, sql_literal_helper, primitives_source))
