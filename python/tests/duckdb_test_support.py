from __future__ import annotations

from math import isnan
from pathlib import Path
from typing import Any

import duckdb
import pytest

import __main__
import openwrangler_runtime.engines.duckdb_engine as duckdb_runtime
from openwrangler_runtime.engines.base import DataFrameEngine
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine, DuckDBNotebookPlan, DuckDBSqlPlan
from openwrangler_runtime.export_target import _regular_file_identity
from openwrangler_runtime.operations import validate_step


def step(kind: str, **params: Any) -> dict[str, Any]:
    return validate_step({"id": f"duckdb-{kind}", "kind": kind, "params": params})


def bound_ref(identifier: str, name: str, position: int) -> dict[str, str | int]:
    return {"id": identifier, "name": name, "position": position}


def bound_step(kind: str, **params: Any) -> dict[str, Any]:
    return {"id": f"duckdb-{kind}", "kind": kind, "params": params}


def export_options(format_name: str) -> dict[str, object]:
    return (
        {"format": "csv", "delimiter": ",", "quoteChar": '"', "encoding": "utf-8", "header": True}
        if format_name == "csv"
        else {"format": "parquet"}
    )


def source_relation() -> Any:
    return duckdb.sql(
        """
        SELECT * FROM (VALUES
            ('a', ' alpha-one ', 'red|blue', CAST(1.2 AS DOUBLE), 2, '2024-01-02'),
            ('a', 'BETA-two', 'blue', CAST(2.8 AS DOUBLE), 3, '2024-02-03'),
            ('b', NULL, NULL, CAST(NULL AS DOUBLE), 4, '2024-03-04'),
            ('b', 'alpha-one', 'red', CAST(2.8 AS DOUBLE), 3, '2024-02-03')
        ) AS source("group", "text", "tags", "value", "other", "date")
        """
    )


def reserve_export_target(path: Path) -> dict[str, str]:
    path.touch(exist_ok=False)
    device, inode = _regular_file_identity(path)
    return {"device": str(device), "inode": str(inode)}


def rows(frame: Any) -> list[tuple[Any, ...]]:
    if not isinstance(frame, DuckDBSqlPlan):
        return list(frame.fetchall())
    engine = DuckDBEngine()
    try:
        return engine._terminal_rows(frame, "SELECT * FROM ow")
    finally:
        engine.close()


def records(frame: Any) -> list[dict[str, Any]]:
    return [dict(zip(frame.columns, row, strict=True)) for row in rows(frame)]


def assert_same_relation(left: Any, right: Any) -> None:
    assert list(left.columns) == list(right.columns)
    left_rows = rows(left)
    right_rows = rows(right)
    assert len(left_rows) == len(right_rows)
    for left_row, right_row in zip(left_rows, right_rows, strict=True):
        assert len(left_row) == len(right_row)
        for left_value, right_value in zip(left_row, right_row, strict=True):
            if isinstance(left_value, float) and isnan(left_value):
                assert isinstance(right_value, float) and isnan(right_value)
            else:
                assert left_value == right_value


def reference_header_stats(engine: DuckDBEngine, frame: Any) -> dict[str, Any]:
    """Compute dataset statistics via two separate queries for comparison against fused results."""

    plan = engine.normalize(frame)
    visible = engine._visible_columns(plan)
    types = dict(zip(engine._columns(plan), (str(item) for item in plan.types), strict=True))
    missing_expressions = [
        f"({duckdb_runtime._quote_ident(column)} IS NULL OR "
        f"{duckdb_runtime._nan_predicate(duckdb_runtime._quote_ident(column), types[column])})"
        for column in visible
    ]
    projections = ", ".join(f"count(*) FILTER (WHERE {expression})" for expression in missing_expressions)
    missing_row_expression = " OR ".join(missing_expressions)
    group_columns = ", ".join(duckdb_runtime._quote_ident(column) for column in visible)
    with engine._terminal_connection(plan) as (connection, source_sql):
        counts = duckdb_runtime._execute_rows(
            connection,
            source_sql,
            f"SELECT {projections}, count(*) FILTER (WHERE {missing_row_expression}) FROM ow",
        )[0]
        duplicate_rows = int(
            duckdb_runtime._execute_scalar(
                connection,
                source_sql,
                "SELECT coalesce(sum(group_count - 1), 0) FROM "
                f"(SELECT count(*) AS group_count FROM ow GROUP BY {group_columns}) AS groups",
            )
            or 0
        )
    per_column = [int(value or 0) for value in counts[:-1]]
    return {
        "missingCells": sum(per_column),
        "missingRows": int(counts[-1] or 0),
        "duplicateRows": duplicate_rows,
        "missingValuesByColumn": [
            {"column": column, "count": count} for column, count in zip(visible, per_column, strict=True)
        ],
    }


def execute_generated(engine: DuckDBEngine, frame: Any, plan: list[dict[str, Any]], *, connection: Any = None) -> Any:
    code = engine.compile_plan(plan)
    assert "openwrangler_runtime" not in code
    namespace: dict[str, Any] = {}
    exec(compile(code, "<generated-duckdb-plan>", "exec", dont_inherit=True), namespace, namespace)
    # Most native fixtures above use the explicit module-default source owner.
    # Private-connection fixtures pass their owner through this helper.
    options = (
        {"connection": connection if connection is not None else duckdb.default_connection()}
        if any(operation["kind"] in {"customCode", "sqlQuery"} for operation in plan)
        else {}
    )
    result = namespace["clean_data"](frame, **options)
    assert isinstance(result, duckdb.DuckDBPyRelation)
    return result


def export_generated_native(engine: DataFrameEngine, frame: Any, connection: Any, writer: Any, options: Any) -> None:
    owner = duckdb_runtime._DuckDBNotebookRelationOwner(frame, connection)
    try:
        plan = DuckDBNotebookPlan(
            owner, f'SELECT * FROM "{owner.alias}"', tuple(frame.columns), tuple(map(str, frame.types))
        )
        engine.export_data(plan, writer, options)
    finally:
        owner.close()


def install_conversion_guards(monkeypatch: pytest.MonkeyPatch) -> None:
    def reject_conversion(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("DuckDB operations must never convert to Pandas, Polars, or Arrow")

    for method in ("df", "to_df", "fetchdf", "pl", "arrow", "fetch_arrow_table", "to_arrow_table"):
        if hasattr(duckdb.DuckDBPyRelation, method):
            monkeypatch.setattr(duckdb.DuckDBPyRelation, method, reject_conversion)


def first_page_ids(page: dict[str, Any]) -> list[str]:
    return [row["id"] for row in page["rows"]]


def window_relation() -> Any:
    return duckdb.sql(
        """
        SELECT * FROM (VALUES
            (1, 'a', 1, CAST(2.5 AS DOUBLE), [1, 2]),
            (2, 'b', NULL, CAST('NaN' AS DOUBLE), [3]),
            (3, 'a', 1, CAST(-0.0 AS DOUBLE), [1, 2]),
            (4, NULL, 2, CAST(0.0 AS DOUBLE), NULL),
            (5, 'b', NULL, CAST(NULL AS DOUBLE), [3]),
            (6, NULL, 2, CAST(2.5 AS DOUBLE), NULL),
            (7, 'c', 3, CAST('Infinity' AS DOUBLE), []),
            (8, 'a', 4, CAST(-1.5 AS DOUBLE), [1, 2])
        ) AS source("row", "key", "group", "value", "items")
        """
    )


def notebook_relation_source(monkeypatch: pytest.MonkeyPatch, relation: Any, connection: Any) -> dict[str, Any]:
    monkeypatch.setattr(__main__, "notebook_rel", relation, raising=False)
    monkeypatch.setattr(__main__, "notebook_conn", connection, raising=False)
    return {
        "kind": "notebookVariable",
        "label": "notebook_rel",
        "variableName": "notebook_rel",
        "duckdbConnection": {"kind": "variable", "name": "notebook_conn"},
    }
