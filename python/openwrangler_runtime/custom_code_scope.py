# pyright: strict
from __future__ import annotations

import ast
import builtins
from collections.abc import Iterator, Mapping
from inspect import getsource
from types import CodeType, FunctionType

CUSTOM_CODE_FUNCTION_NAME = "_open_wrangler_custom_code"
_CUSTOM_CODE_FILENAME = "<open-wrangler-custom-code>"
_GENERATED_BUILTINS_NAME = "python_builtins"
_MAX_CUSTOM_CODE_AST_NODES = 262_144
_MAX_CUSTOM_CODE_AST_DEPTH = 512
_COMPLEXITY_ERROR = "Custom Code syntax is too complex."
_ENGINE_MODULE_NAMES = {
    "duckdb": "duckdb",
    "pandas": "pd",
    "polars": "pl",
}


class CustomCodeScopeError(ValueError):
    """Raised when Custom Code cannot use the shared function-body scope."""


def validate_custom_code_scope(code: object) -> None:
    """Validate the syntax and scope shared by live and generated Custom Code."""

    if not isinstance(code, str) or not code.strip():
        raise CustomCodeScopeError("Custom Code must be non-empty Python code assigning a dataframe to result.")
    try:
        tree = ast.parse(code, filename=_CUSTOM_CODE_FILENAME, mode="exec")
    except SyntaxError as error:
        raise CustomCodeScopeError(_syntax_error_message(error)) from error
    except (MemoryError, OverflowError, RecursionError) as error:
        raise CustomCodeScopeError(_COMPLEXITY_ERROR) from error

    try:
        for node, in_outer_scope in _scope_nodes(tree):
            if isinstance(node, ast.ImportFrom) and node.module == "__future__":
                raise CustomCodeScopeError("Custom Code does not allow future imports inside its function scope.")
            if isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names):
                raise CustomCodeScopeError(
                    "Custom Code does not allow wildcard imports; import each required name explicitly."
                )
            if isinstance(node, ast.Global):
                raise CustomCodeScopeError("Custom Code does not allow global declarations.")
            if isinstance(node, ast.Nonlocal):
                raise CustomCodeScopeError("Custom Code does not allow nonlocal declarations.")
            if in_outer_scope and isinstance(node, ast.Return):
                raise CustomCodeScopeError(
                    "Custom Code must assign the dataframe to result instead of returning from its outer scope."
                )
            if in_outer_scope and isinstance(node, ast.Yield | ast.YieldFrom):
                raise CustomCodeScopeError(
                    "Custom Code must assign the dataframe to result instead of yielding from its outer scope."
                )
        compile_custom_code(code)
    except SyntaxError as error:
        raise CustomCodeScopeError(_syntax_error_message(error)) from error
    except (MemoryError, OverflowError, RecursionError) as error:
        raise CustomCodeScopeError(_COMPLEXITY_ERROR) from error


def execute_custom_code(code: str, dataframe: object, namespace: Mapping[str, object]) -> object:
    """Execute Custom Code in the same function scope emitted by generated scripts."""

    validate_custom_code_scope(code)
    runtime_namespace = dict(namespace)
    runtime_namespace["__builtins__"] = builtins.__dict__
    exec(compile_custom_code(code), runtime_namespace, runtime_namespace)
    function = runtime_namespace[CUSTOM_CODE_FUNCTION_NAME]
    if not isinstance(function, FunctionType):
        raise RuntimeError("Compiled Custom Code did not define its wrapper function.")
    return function(dataframe)


def custom_code_prelude_lines() -> list[str]:
    """Render imports local to the generated cleaning function."""

    return [
        f"import builtins as {_GENERATED_BUILTINS_NAME}",
        "",
        *getsource(compile_custom_code).splitlines(),
        "",
    ]


def custom_code_definition_lines(code: str, *, index: int, prefix: str = "") -> list[str]:
    """Retain exact user source without indenting its multiline string contents."""

    validate_custom_code_scope(code)
    source = code.replace("\\", "\\\\").replace('"', '\\"')
    return [
        f"{prefix}{_custom_code_source_name(index)} = (",
        f'"""{source}"""',
        f"{prefix})",
        "",
        "",
    ]


def custom_code_execution_lines(
    *,
    prefix: str,
    module_name: str,
    index: int,
) -> tuple[list[str], str]:
    """Execute a generated wrapper with the same fresh globals used live."""

    source = _custom_code_source_name(index)
    runtime_namespace = f"custom_globals_{index}"
    result = f"custom_result_{index}"
    return (
        [
            (
                f"{prefix}{runtime_namespace} = "
                f"{{{module_name!r}: {module_name}, '__builtins__': {_GENERATED_BUILTINS_NAME}.__dict__}}"
            ),
            (
                f"{prefix}{_GENERATED_BUILTINS_NAME}.exec(compile_custom_code({source}), "
                f"{runtime_namespace}, {runtime_namespace})"
            ),
            f"{prefix}{result} = {runtime_namespace}[{CUSTOM_CODE_FUNCTION_NAME!r}](df)",
        ],
        result,
    )


def custom_code_step_lines(*, prefix: str, engine_name: str, index: int) -> list[str]:
    """Render one complete generated Custom Code invocation for an editing engine."""

    try:
        module_name = _ENGINE_MODULE_NAMES[engine_name]
    except KeyError as error:
        raise ValueError(f"Unsupported Custom Code engine: {engine_name}.") from error
    custom_lines, result = custom_code_execution_lines(prefix=prefix, module_name=module_name, index=index)
    if engine_name == "pandas":
        return [
            f"{prefix}df = _open_wrangler_isolate_objects(df)",
            *custom_lines,
            f"{prefix}if not isinstance({result}, (pd.DataFrame, pd.Series)):",
            (f"{prefix}    raise ValueError('Custom Pandas code must assign a Pandas DataFrame or Series to result.')"),
            f"{prefix}df = {result}.to_frame() if isinstance({result}, pd.Series) else {result}",
            f"{prefix}if len(df.columns) == 0:",
            f"{prefix}    raise ValueError('A transformation must leave at least one visible column.')",
        ]
    if engine_name == "polars":
        return [
            *custom_lines,
            f"{prefix}if not isinstance({result}, (pl.DataFrame, pl.LazyFrame, pl.Series)):",
            (
                f"{prefix}    raise ValueError("
                "'Custom Polars code must assign a Polars DataFrame, LazyFrame, or Series to result.')"
            ),
            f"{prefix}df = {result}.to_frame() if isinstance({result}, pl.Series) else {result}",
            f"{prefix}if len(df.collect_schema() if isinstance(df, pl.LazyFrame) else df.columns) == 0:",
            f"{prefix}    raise ValueError('A transformation must leave at least one visible column.')",
            f"{prefix}if isinstance(df, pl.LazyFrame):",
            f"{prefix}    df = pl.collect_all([df], engine='in-memory')[0]",
            f"{prefix}    if len(df.columns) == 0:",
            f"{prefix}        raise ValueError('A transformation must leave at least one visible column.')",
            f"{prefix}    df = df.lazy()",
        ]
    return [
        f"{prefix}df = _ow_visible_relation(df)",
        *custom_lines,
        f"{prefix}if not isinstance({result}, duckdb.DuckDBPyRelation):",
        f"{prefix}    raise ValueError('Custom DuckDB code must assign a DuckDBPyRelation to result.')",
        f"{prefix}df = {result}",
    ]


def custom_code_generated_utf8_bytes(
    *,
    code_utf8_bytes: int,
    literal_escape_bytes: int,
    engine_name: str,
    index: int,
    include_prelude: bool,
) -> int:
    """Return the exact Custom Code line contribution without splitting user source."""

    fixed_definition_lines = [
        f"    {_custom_code_source_name(index)} = (",
        '""""""',
        "    )",
        "",
        "",
    ]
    return (
        code_utf8_bytes
        + literal_escape_bytes
        + (
            _joined_line_bytes([f"    {line}" if line else "" for line in custom_code_prelude_lines()])
            if include_prelude
            else 0
        )
        + _joined_line_bytes(fixed_definition_lines)
        + _joined_line_bytes(custom_code_step_lines(prefix="    ", engine_name=engine_name, index=index))
    )


# This function is emitted without module future imports; annotations must not read caller names.
def compile_custom_code(code: "str") -> "CodeType":  # noqa: UP037
    """Compile custom code into a function accepting df and returning result."""
    import __future__

    import ast
    import builtins
    from typing import cast

    filename = "<open-wrangler-custom-code>"
    user = ast.parse(code, filename=filename, mode="exec")
    wrapper = ast.parse("def _open_wrangler_custom_code(df):\n    return result\n")
    function = cast(ast.FunctionDef, wrapper.body[0])
    final_return = function.body[0]
    last_line = user.body[-1].end_lineno if user.body else 0
    final_return.lineno = final_return.end_lineno = (last_line or 0) + 1
    function.body = [*user.body, final_return]
    function.end_lineno = final_return.end_lineno
    return builtins.compile(wrapper, filename, "exec", flags=__future__.annotations.compiler_flag, dont_inherit=True)


def _custom_code_source_name(index: int) -> str:
    return f"custom_code_{index}"


def _scope_nodes(root: ast.AST) -> Iterator[tuple[ast.AST, bool]]:
    pending = [(root, True, 1)]
    visited = 0
    while pending:
        node, in_outer_scope, depth = pending.pop()
        visited += 1
        if visited > _MAX_CUSTOM_CODE_AST_NODES or depth > _MAX_CUSTOM_CODE_AST_DEPTH:
            raise CustomCodeScopeError(_COMPLEXITY_ERROR)
        yield node, in_outer_scope

        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            nested_body = [(child, False, depth + 1) for child in reversed(node.body)]
            evaluated = [
                *node.decorator_list,
                node.args,
                *([node.returns] if node.returns is not None else []),
                *getattr(node, "type_params", ()),
            ]
            pending.extend(nested_body)
            pending.extend((child, in_outer_scope, depth + 1) for child in reversed(evaluated))
            continue
        if isinstance(node, ast.Lambda):
            pending.append((node.body, False, depth + 1))
            pending.append((node.args, in_outer_scope, depth + 1))
            continue
        pending.extend((child, in_outer_scope, depth + 1) for child in reversed(list(ast.iter_child_nodes(node))))


def _joined_line_bytes(lines: list[str]) -> int:
    return sum(len(line.encode("utf-8")) + 1 for line in lines)


def _syntax_error_message(error: SyntaxError) -> str:
    line = error.lineno
    location = f" at line {line}" if line is not None else ""
    return f"Custom Code contains invalid Python syntax{location}: {error.msg}."
