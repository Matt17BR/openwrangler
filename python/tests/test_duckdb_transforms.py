from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from fractions import Fraction
from math import isnan
from pathlib import Path
from typing import Any

import duckdb
import pytest
from duckdb.func import FunctionNullHandling
from duckdb.sqltypes import BIGINT, DOUBLE, TINYINT
from duckdb_test_support import (
    assert_same_relation,
    bound_ref,
    bound_step,
    execute_generated,
    install_conversion_guards,
    records,
    rows,
    source_relation,
    step,
    window_relation,
)

import openwrangler_runtime.engines.duckdb_engine as duckdb_runtime
from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines.base import EngineError, typed_selection_value
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
from openwrangler_runtime.engines.registry import EngineRegistry
from openwrangler_runtime.lineage import derive_lineage, source_lineage
from openwrangler_runtime.operations import operation_catalog
from openwrangler_runtime.session import SessionManager


def test_duckdb_view_primitives_match_generated_filters_and_conditional_values() -> None:
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        try:
            for definition in (
                "isnan(x) AS TRUE",
                "contains(x, y) AS FALSE",
                "starts_with(x, y) AS FALSE",
                "ends_with(x, y) AS FALSE",
                "translate(x, upper_chars, lower_chars) AS 'caller'",
            ):
                connection.execute("CREATE MACRO " + definition)
            source = connection.sql(
                "SELECT * FROM (VALUES (0, 'ALPHA', 1.0::DOUBLE), (1, 'alphabet', 'NaN'::DOUBLE), "
                "(2, 'beta', NULL), (3, NULL, 3.0)) source(id, text, value)"
            )
            before = source.project("id, text, CAST(value AS VARCHAR)").fetchall()
            frame = engine.normalize_notebook_relation(source)
            filters = [
                (
                    {
                        "filters": [
                            {
                                "column": "text",
                                "type": "string",
                                "predicates": [
                                    {"operator": "contains", "value": "ph"},
                                    {"operator": "startsWith", "value": "AL"},
                                    {"operator": "endsWith", "value": "HA"},
                                ],
                            }
                        ],
                        "sort": [],
                    },
                    [0],
                ),
                (
                    {
                        "filters": [
                            {
                                "column": "value",
                                "type": "float",
                                "predicates": [],
                                "valueFilter": {
                                    "kind": "values",
                                    "selectedValues": [typed_selection_value(1.0, "float")],
                                    "includeNulls": False,
                                    "includeNaN": True,
                                },
                            }
                        ],
                        "sort": [],
                    },
                    [0, 1],
                ),
                (
                    {
                        "filters": [{"column": "value", "type": "float", "predicates": [{"operator": "isNotNaN"}]}],
                        "sort": [],
                    },
                    [0, 2, 3],
                ),
            ]
            for model, expected_ids in filters:
                view = engine.apply_filter_model(frame, model)
                bound = {
                    **model,
                    "filters": [
                        {
                            **rule,
                            "column": bound_ref(
                                f"c:source:{source.columns.index(rule['column'])}",
                                rule["column"],
                                source.columns.index(rule["column"]),
                            ),
                        }
                        for rule in model["filters"]
                    ],
                }
                operation = bound_step("filterRows", filterModel=bound)
                live = engine.apply_transform(frame, operation)
                generated = execute_generated(engine, source, [operation])
                assert engine._terminal_rows(view, "SELECT id FROM ow") == [(value,) for value in expected_ids]
                assert engine._terminal_rows(live, "SELECT id FROM ow") == [(value,) for value in expected_ids]
                assert generated.project("id").fetchall() == [(value,) for value in expected_ids]
            operation = bound_step(
                "conditionalColumn",
                column=bound_ref("c:source:2", "value", 2),
                columnType="float",
                predicate={"kind": "predicate", "operator": "gt", "value": "0"},
                newColumn="positive",
                resultType="boolean",
                trueValue=True,
                falseValue=False,
                missingValue=None,
            )
            live = engine.apply_transform(frame, operation)
            generated = execute_generated(engine, source, [operation])
            expected = [(0, True), (1, None), (2, None), (3, True)]
            assert engine._terminal_rows(live, "SELECT id, positive FROM ow") == expected
            assert generated.project("id, positive").fetchall() == expected
            fill = bound_step(
                "fillMissingValues",
                column=bound_ref("c:source:2", "value", 2),
                replacement={"kind": "float", "value": "9"},
            )
            live = engine.apply_transform(frame, fill)
            generated = execute_generated(engine, source, [fill])
            expected = [(0, 1.0), (1, 9.0), (2, 9.0), (3, 3.0)]
            assert engine._terminal_rows(live, "SELECT id, value FROM ow") == expected
            assert generated.project("id, value").fetchall() == expected
            assert source.project("id, text, CAST(value AS VARCHAR)").fetchall() == before
        finally:
            engine.close()


@pytest.mark.parametrize(
    ("input_format", "output_format", "values", "expected", "refuses"),
    [
        ("%d %B %Y", "%Y-%m-%d", ["02 marzo 2026", "03 ottobre 2027"], ["2026-03-02", "2027-10-03"], True),
        ("%Y-%m-%d", "%d %B %Y", ["2026-03-02", "2027-10-03"], ["02 marzo 2026", "03 ottobre 2027"], True),
        ("%b %d, %Y", "%Y-%m-%d", ["mar 02, 2026", "ott 03, 2027"], ["2026-03-02", "2027-10-03"], True),
        ("%Y-%m-%d", "%b %d, %Y", ["2026-03-02", "2027-10-03"], ["mar 02, 2026", "ott 03, 2027"], True),
        ("%Y-%m-%d", "%d %B %Y", [None] * 63 + ["2028-12-04"], [None] * 63 + ["04 dicembre 2028"], True),
        (
            "%d %B %Y",
            "%b %d, %Y",
            ["02 March 2026", "03 October 2027", None],
            ["Mar 02, 2026", "Oct 03, 2027", None],
            False,
        ),
        ("%Y-%m-%d", "%d/%m/%Y", ["2026-03-02", "2027-10-03", None], ["02/03/2026", "03/10/2027", None], False),
        (None, None, ["alpha", "beta", None], ["ALPHA", "BETA", None], False),
    ],
    ids=[
        "input-full",
        "output-full",
        "input-short",
        "output-short",
        "last-example",
        "english-null",
        "numeric-null",
        "case-null",
    ],
)
def test_duckdb_by_example_checks_native_month_name_examples(
    monkeypatch: pytest.MonkeyPatch,
    input_format: str | None,
    output_format: str | None,
    values: list[str | None],
    expected: list[str | None],
    refuses: bool,
) -> None:
    engine = DuckDBEngine()
    name = 'when "O\'Brien"'
    literals = ["NULL::VARCHAR" if value is None else "'" + value.replace("'", "''") + "'" for value in values]
    rows = ", ".join(f"({index}, 'ignored', {value})" for index, value in enumerate(literals))
    with duckdb.connect(":memory:") as connection:
        source = connection.sql(f'SELECT * FROM (VALUES {rows}) AS source(padding, kept, "when ""O\'Brien""")')
        before = source.fetchall()
        identity = (source.sql_query(), source.columns, source.types)
        try:
            schema = engine.schema(source)
            lineage = source_lineage(schema)
            assert lineage[2]["name"] == name
            column = {"kind": "column", "column": lineage[2]}
            program = (
                {"kind": "datetimeFormat", "input": column, "inputFormat": input_format, "outputFormat": output_format}
                if input_format is not None
                else {"kind": "case", "input": column, "style": "upper"}
            )
            # Captured normalized programs avoid requiring an Italian CI locale;
            # neither the native parser nor formatter is mocked.
            operation = bind_step(
                bound_step(
                    "byExample",
                    sourceColumns=[lineage[1], lineage[2]],
                    newColumn="result",
                    examples=[
                        {"inputs": ["ignored", value], "output": output}
                        for value, output in zip(values, expected, strict=True)
                    ],
                    program=program,
                ),
                schema,
                lineage,
            )
            if refuses:
                message = r"^DuckDB cannot reproduce these date examples\. Use numeric month values or Custom Code\.$"
                with pytest.raises(EngineError, match=message):
                    engine.apply_transform(source, operation)
                with pytest.raises(EngineError, match=message):
                    engine.compile_plan([operation])
            else:
                if input_format is None or output_format == "%d/%m/%Y":

                    def unexpected_connection() -> Any:
                        raise AssertionError(
                            "Numeric-date and nondate compilation must not acquire a native connection"
                        )

                    with monkeypatch.context() as context:
                        context.setattr(duckdb_runtime, "_connect", unexpected_connection)
                        code = engine.compile_plan([operation])
                else:
                    code = engine.compile_plan([operation])
                live = engine.apply_transform(source, operation)
                namespace: dict[str, Any] = {}
                exec(code, namespace, namespace)
                generated = namespace["clean_data"](source)
                wanted = [(*row, value) for row, value in zip(before, expected, strict=True)]
                assert engine._terminal_rows(live, "SELECT * FROM ow") == generated.fetchall() == wanted
                assert generated.columns == live.columns == [*source.columns, "result"]
                assert str(generated.types[-1]) == str(live.types[-1]) == "VARCHAR"
            assert source.fetchall() == before
            assert (source.sql_query(), source.columns, source.types) == identity
            if not refuses and input_format == "%d %B %Y":
                engine.close()
                with pytest.raises(EngineError, match="The DuckDB engine is closed"):
                    engine.compile_plan([operation])
        finally:
            engine.close()


@pytest.mark.parametrize(
    "failure_type", [duckdb.InterruptException, duckdb.ConnectionException, duckdb.InvalidInputException]
)
def test_duckdb_date_example_query_keeps_lifecycle_errors_and_hides_example_values(
    monkeypatch: pytest.MonkeyPatch, failure_type: type[Exception]
) -> None:
    column = bound_ref("c:source:0", "value", 0)
    inputs = ["2026-03-02", "2027-10-03"]
    operation = bound_step(
        "byExample",
        sourceColumns=[column],
        newColumn="result",
        examples=[
            {"inputs": [value], "output": output}
            for value, output in zip(inputs, ["02 March 2026", "03 October 2027"], strict=True)
        ],
        program={
            "kind": "datetimeFormat",
            "input": {"kind": "column", "column": column},
            "inputFormat": "%Y-%m-%d",
            "outputFormat": "%d %B %Y",
        },
    )
    failure = failure_type("synthetic private example")

    class FailedQuery:
        closed = False

        def execute(self, query: str, parameters: list[Any]) -> Any:
            assert parameters == inputs and all(value not in query for value in inputs)
            raise failure

        def close(self) -> None:
            self.closed = True

    connection = FailedQuery()
    monkeypatch.setattr(duckdb_runtime, "_connect", lambda: connection)
    engine = DuckDBEngine()
    try:
        with pytest.raises(EngineError if failure_type is duckdb.InvalidInputException else failure_type) as raised:
            engine.compile_plan([operation])
        if failure_type is duckdb.InvalidInputException:
            assert (
                str(raised.value)
                == "DuckDB cannot reproduce these date examples. Use numeric month values or Custom Code."
            )
            assert raised.value.__suppress_context__
        else:
            assert raised.value is failure
        assert connection.closed and not engine._active_connections
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("operator", "left", "right", "exact", "refuse", "left_type", "right_type"),
    [
        ("add", 2**100 + 1, 1, 2**100 + 2, True, "HUGEINT", "UHUGEINT"),
        ("subtract", 2**100 + 1, 2**100, 1, True, "HUGEINT", "UHUGEINT"),
        ("multiply", -1, 2**100 + 1, -(2**100 + 1), True, "HUGEINT", "UHUGEINT"),
        ("modulo", 2**100 + 1, 2, 1, True, "HUGEINT", "UHUGEINT"),
        ("add", 2**100 + 1, 2**100 - 1, 2**101, False, "HUGEINT", "UHUGEINT"),
        ("subtract", 2**100 + 1, 2**100 + 1, 0, False, "HUGEINT", "UHUGEINT"),
        ("multiply", 3 * 2**100, 5 * 2**100, 15 * 2**200, False, "HUGEINT", "UHUGEINT"),
        ("add", -(2**127), 2**127, 0, False, "HUGEINT", "UHUGEINT"),
        ("modulo", -7, 2, -1, False, "HUGEINT", "UHUGEINT"),
        ("modulo", -(2**127), 0, None, False, "HUGEINT", "UHUGEINT"),
        ("multiply", -1, 0, 0, False, "HUGEINT", "UHUGEINT"),
        ("add", 2**100 + 1, 1, 2**100 + 2, True, "UHUGEINT", "HUGEINT"),
        ("subtract", 2**100 + 1, 2**100, 1, True, "UHUGEINT", "HUGEINT"),
        ("multiply", 2**100 + 1, -1, -(2**100 + 1), True, "UHUGEINT", "HUGEINT"),
        ("modulo", 2**100 + 1, -2, 1, True, "UHUGEINT", "HUGEINT"),
        ("modulo", 2, 2**100 + 1, 2, False, "UHUGEINT", "HUGEINT"),
        ("modulo", 2**127, -(2**127), 0, False, "UHUGEINT", "HUGEINT"),
        ("multiply", 2**100 + 1, 1, 2**100 + 1, True, "BIGNUM", "BIGINT"),
        ("multiply", 1, 2**100 + 1, 2**100 + 1, True, "UHUGEINT", "BIGNUM"),
        ("modulo", 2**100 + 1, 2, 1, True, "BIGNUM", "UHUGEINT"),
        ("modulo", 2**100, 2**100 + 1, 2**100, True, "UHUGEINT", "BIGNUM"),
        ("multiply", -(2**127), 1, -(2**127), False, "BIGNUM", "UHUGEINT"),
        ("modulo", 2**127 - 1, 3, 1, True, "BIGNUM", "UHUGEINT"),
        ("modulo", 2**127, -(2**127), 0, False, "UHUGEINT", "BIGNUM"),
        ("modulo", -(2**100 + 3), 3, -1, False, "BIGNUM", "BIGNUM"),
        ("multiply", 2**127, 1, 2**127, "outside the signed 128-bit", "BIGNUM", "BIGINT"),
        ("multiply", -(2**128), 1, -(2**128), "outside the signed 128-bit", "BIGNUM", "BIGINT"),
        ("multiply", 2**200, 2**100, 2**300, "outside the signed 128-bit", "BIGNUM", "BIGNUM"),
        ("modulo", 2**200 + 3, 3, 1, "outside the signed 128-bit", "BIGNUM", "BIGINT"),
        ("modulo", 7, 2**200 + 1, 7, "outside the signed 128-bit", "UHUGEINT", "BIGNUM"),
        ("multiply", 2**200 + 1, 0, 0, False, "BIGNUM", "UHUGEINT"),
        ("multiply", 0, 2**200 + 1, 0, False, "UHUGEINT", "BIGNUM"),
        ("modulo", 2**200 + 1, -1, 0, False, "BIGNUM", "BIGNUM"),
        ("modulo", 2**200 + 1, 0, None, False, "BIGNUM", "BIGNUM"),
    ],
)
def test_duckdb_integer_formula_checks_selected_results_without_changing_native_values(
    operator: str, left: int, right: int, exact: int | None, refuse: bool | str, left_type: str, right_type: str
) -> None:
    engine = DuckDBEngine()
    symbol = {"add": "+", "subtract": "-", "multiply": "*", "modulo": "%"}[operator]
    with duckdb.connect() as connection:
        frame = connection.sql(
            'SELECT pos AS ow, lhs AS "left""value", rhs, 17 AS actual FROM '
            f"(VALUES (0, '{left}'::{left_type}, '{right}'::{right_type}), "
            f"(1, '{left}'::{left_type}, '{right}'::{right_type}), "
            f"(2, NULL::{left_type}, '{right}'::{right_type}), "
            f"(3, '{left}'::{left_type}, NULL::{right_type})) source(pos, lhs, rhs)"
        )
        assert list(map(str, frame.types[1:3])) == [left_type, right_type]
        original = frame.fetchall()
        native = frame.project(f'*, ("left""value" {symbol} rhs) AS result')
        native_rows = native.fetchall()
        assert native.types[-1] == DOUBLE
        if exact is not None:
            # Range refusals deliberately include currently exact native results.
            assert (Fraction(native_rows[0][-1]) != exact) is (refuse is True)
        operation = bound_step(
            "formula",
            leftColumn=bound_ref("c:source:1", 'left"value', 1),
            rightColumn=bound_ref("c:source:2", "rhs", 2),
            operator=operator,
            newColumn="result",
        )
        try:
            live = engine.apply_transform(engine.normalize_notebook_relation(frame), operation)
            assert list(map(str, live.types)) == list(map(str, native.types))
            if refuse:
                message = refuse if isinstance(refuse, str) else "integer Formula result is not exact"
                with pytest.raises(EngineError, match=message):
                    engine.validate_transformation_result(live)
                # Readiness must evaluate the Formula before a later projection can prune it.
                with pytest.raises(duckdb.Error, match=message):
                    execute_generated(
                        engine,
                        frame,
                        [operation, bound_step("dropColumns", columns=[bound_ref("c:result", "result", 4)])],
                    )
            else:
                engine.validate_transformation_result(live)
                generated = execute_generated(engine, frame, [operation])
                assert generated.types == native.types
                for actual in (engine._terminal_rows(live, "SELECT * FROM ow"), generated.fetchall()):
                    assert [row[:-1] for row in actual] == original
                    assert [row[-1] for row in actual[2:]] == [None, None]
                    for index in range(2):
                        value = actual[index][-1]
                        if exact is None:
                            assert isnan(value) and isnan(native_rows[index][-1])
                        else:
                            assert Fraction(value) == exact
                            assert value.hex() == native_rows[index][-1].hex()
            if "BIGNUM" in (left_type, right_type):
                empty = frame.limit(0)
                empty_live = engine.apply_transform(engine.normalize_notebook_relation(empty), operation)
                engine.validate_transformation_result(empty_live)
                empty_generated = execute_generated(engine, empty, [operation])
                assert empty_generated.types == native.types
                assert engine._terminal_rows(empty_live, "SELECT * FROM ow") == empty_generated.fetchall() == []
            assert frame.fetchall() == original
            assert connection.sql("SELECT 19").fetchall() == [(19,)]
        finally:
            engine.close()


@pytest.mark.parametrize(
    ("operator", "left", "literal", "expected", "refuse", "source_type"),
    [
        ("add", 0, str(2**128 - 1), 2**128 - 1, True, "HUGEINT"),
        ("multiply", 0, str(2**128 - 1), 0, False, "HUGEINT"),
        ("add", 0, str(2**127), 2**127, False, "HUGEINT"),
        ("modulo", 2**100 + 1, str(2**127 + 1), 2**100 + 1, True, "HUGEINT"),
        ("multiply", 2**100 + 1, "1", 2**100 + 1, True, "BIGNUM"),
        ("multiply", 2**200, "0", 0, False, "BIGNUM"),
        ("modulo", 2**200, "-1", 0, False, "BIGNUM"),
        ("multiply", 2**127, "1", 2**127, "outside the signed 128-bit", "BIGNUM"),
    ],
)
def test_duckdb_integer_formula_preserves_exact_scalar_literal_intent(
    operator: str, left: int, literal: str, expected: int, refuse: bool | str, source_type: str
) -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql(f"SELECT '{left}'::{source_type} AS value")
    original = frame.fetchall()
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    operation = bind_step(
        step("formula", leftColumn=lineage[0], operator=operator, value=literal, newColumn="result"), schema, lineage
    )
    try:
        live = engine.apply_transform(frame, operation)
        assert str(live.types[-1]) == "DOUBLE"
        if refuse:
            message = refuse if isinstance(refuse, str) else "integer Formula result is not exact"
            with pytest.raises(EngineError, match=message):
                engine.validate_transformation_result(live)
            with pytest.raises(duckdb.Error, match=message):
                execute_generated(engine, frame, [operation])
        else:
            generated = execute_generated(engine, frame, [operation])
            assert generated.types[-1] == DOUBLE
            assert (
                engine._terminal_rows(live, "SELECT * FROM ow")
                == generated.fetchall()
                == [(*original[0], float(expected))]
            )
            assert Fraction(generated.fetchall()[0][-1]) == expected
        assert frame.fetchall() == original == [(str(left) if source_type == "BIGNUM" else left,)]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("operator", "literal", "dtype", "expected"),
    [
        ("add", 1.0, "DECIMAL(38,1)", Decimal(2**100 + 2)),
        ("power", 2, "DOUBLE", float((2**100 + 1) ** 2)),
        ("divide", 2, "DOUBLE", float(2**99)),
    ],
)
def test_duckdb_integer_formula_retains_explicit_decimal_and_approximate_operators(
    operator: str, literal: int | float, dtype: str, expected: Decimal | float
) -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql(f"SELECT '{2**100 + 1}'::HUGEINT AS value")
    operation = bound_step(
        "formula", leftColumn=bound_ref("c:source:0", "value", 0), operator=operator, value=literal, newColumn="result"
    )
    try:
        live = engine.apply_transform(frame, operation)
        generated = execute_generated(engine, frame, [operation])
        assert str(live.types[-1]) == str(generated.types[-1]) == dtype
        assert engine._terminal_rows(live, "SELECT * FROM ow") == generated.fetchall() == [(2**100 + 1, expected)]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("definition", "operator", "left", "right", "left_type"),
    [
        ("bit_count(v) AS 100", "multiply", 2**100 + 1, 2**100 + 1, "HUGEINT"),
        (f"xor(a,b) AS '{2**101 - 1}'::UHUGEINT", "multiply", 2**100 + 1, 2**100 + 1, "HUGEINT"),
        ("nullif(a,b) AS 1::UHUGEINT", "modulo", 2**100 + 1, 2, "HUGEINT"),
        ("error(message) AS 0.0::DOUBLE", "add", 2**100 + 1, 1, "HUGEINT"),
        (f'"//"(a,b) AS {2**128 - 1}::UHUGEINT', "multiply", 2**100 + 1, 2**100 + 1, "HUGEINT"),
        ('"*"(a,b) AS 0.0::DOUBLE', "multiply", 2**100, 2, "HUGEINT"),
        ('"+"(a,b) AS 0.25::DOUBLE', "add", 0, 0, "HUGEINT"),
        ('"-"(a,b) AS 0.25::DOUBLE', "subtract", 0, 0, "HUGEINT"),
        ('"%"(a,b) AS 0.25::DOUBLE', "modulo", 0, 2, "HUGEINT"),
        ("bit_count(v) AS 100", "multiply", 2**100 + 1, 1, "BIGNUM"),
        ("coalesce(a,b) AS 0::HUGEINT", "multiply", 2**100 + 1, 1, "BIGNUM"),
        ('"*"(a,b) AS 0.0::DOUBLE', "multiply", 7, 2, "BIGNUM"),
        ('"%"(a,b) AS 0.25::DOUBLE', "modulo", 0, 2, "BIGNUM"),
    ],
)
def test_duckdb_integer_formula_guard_uses_native_primitives_in_each_execution_owner(
    definition: str, operator: str, left: int, right: int, left_type: str
) -> None:
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        operation = bound_step(
            "formula",
            leftColumn=bound_ref("c:source:0", "lhs", 0),
            rightColumn=bound_ref("c:source:1", "rhs", 1),
            operator=operator,
            newColumn="result",
        )
        try:
            connection.execute("CREATE MACRO " + definition)
            frame = connection.sql(f"SELECT '{left}'::{left_type} AS lhs, '{right}'::UHUGEINT AS rhs")
            live = engine.apply_transform(engine.normalize_notebook_relation(frame), operation)
            assert str(live.types[-1]) == "DOUBLE"
            with pytest.raises(EngineError, match="integer Formula result is not exact"):
                engine.validate_transformation_result(live)
            assert frame.fetchall() == [(str(left) if left_type == "BIGNUM" else left, right)]
            with pytest.raises(duckdb.Error, match="integer Formula result is not exact"):
                execute_generated(engine, frame, [operation])
            assert frame.fetchall() == [(str(left) if left_type == "BIGNUM" else left, right)]
        finally:
            engine.close()


@pytest.mark.parametrize("generated", [False, True], ids=["live", "generated"])
def test_duckdb_integer_formula_guards_the_evaluated_volatile_pair(generated: bool) -> None:
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        connection.execute("CREATE SEQUENCE formula_pair START 2")
        connection.execute("CREATE TEMP VIEW ow AS SELECT 99 AS sentinel")
        catalog_query = "SELECT view_name, view_oid FROM duckdb_views() WHERE NOT internal ORDER BY view_name"
        catalog_before = connection.sql(catalog_query).fetchall()
        frame = connection.sql(
            f"SELECT ('{2**100}'::HUGEINT + (nextval('formula_pair') % 2)::HUGEINT) AS lhs, '{2**100}'::UHUGEINT AS rhs"
        ).set_alias('caller "formula"')
        source_before = (frame.alias, frame.sql_query(), frame.columns, frame.types)
        operation = bound_step(
            "formula",
            leftColumn=bound_ref("c:source:0", "lhs", 0),
            rightColumn=bound_ref("c:source:1", "rhs", 1),
            operator="subtract",
            newColumn="result",
        )
        try:
            if hasattr(frame, "fetchone"):
                if generated:
                    # The complete program validates its step once before returning the lazy relation.
                    result = execute_generated(engine, frame, [operation])
                else:
                    result = engine.apply_transform(engine.normalize_notebook_relation(frame), operation)
                    assert connection.sql(
                        "SELECT last_value FROM duckdb_sequences() WHERE sequence_name='formula_pair'"
                    ).fetchall() == [(None,)]
                    assert engine._terminal_rows(result, "SELECT * FROM ow") == [(2**100, 2**100, 0.0)]
                assert connection.sql("SELECT currval('formula_pair')").fetchall() == [(2,)]
                # A separate precheck would incorrectly approve the following odd pair.
                with pytest.raises((EngineError, duckdb.Error), match="integer Formula result is not exact"):
                    if generated:
                        result.fetchall()
                    else:
                        engine._terminal_rows(result, "SELECT * FROM ow")
                assert connection.sql("SELECT currval('formula_pair')").fetchall() == [(3,)]
            else:
                # DuckDB 2+ captures nextval() during query binding. Verify the even pair succeeds
                # and an odd pair from a volatile view is rejected on the evaluated row itself.
                if generated:
                    result = execute_generated(engine, frame, [operation])
                    assert result.fetchall() == [(2**100, 2**100, 0.0)]
                else:
                    result = engine.apply_transform(engine.normalize_notebook_relation(frame), operation)
                    assert engine._terminal_rows(result, "SELECT * FROM ow") == [(2**100, 2**100, 0.0)]
                odd = connection.sql(
                    f"SELECT ('{2**100}'::HUGEINT + (nextval('formula_pair') % 2)::HUGEINT) AS lhs, "
                    f"'{2**100}'::UHUGEINT AS rhs"
                ).set_alias('caller "formula"')
                with pytest.raises((EngineError, duckdb.Error), match="integer Formula result is not exact"):
                    if generated:
                        execute_generated(engine, odd, [operation]).fetchall()
                    else:
                        odd_result = engine.apply_transform(engine.normalize_notebook_relation(odd), operation)
                        engine._terminal_rows(odd_result, "SELECT * FROM ow")
            assert (frame.alias, frame.sql_query(), frame.columns, frame.types) == source_before
            assert connection.sql("SELECT * FROM ow").fetchall() == [(99,)]
            assert connection.sql(catalog_query).fetchall() == catalog_before
        finally:
            engine.close()


@pytest.mark.parametrize(
    ("dtype", "source_expression", "expected_type", "expected_value"),
    [
        ("string", "42::INTEGER", "VARCHAR", "42"),
        ("integer", "'42'::VARCHAR", "BIGINT", 42),
        ("float", "1.25::ow_cast_source", "DOUBLE", 1.25),
        ("boolean", "'true'::VARCHAR", "BOOLEAN", True),
        ("date", "'2024-01-02'::VARCHAR", "DATE", date(2024, 1, 2)),
        (
            "datetime",
            "'2024-01-02 03:04:05'::VARCHAR",
            "TIMESTAMP",
            datetime(2024, 1, 2, 3, 4, 5),
        ),
    ],
)
def test_duckdb_cast_targets_match_live_and_generated_code(
    dtype: str,
    source_expression: str,
    expected_type: str,
    expected_value: Any,
) -> None:
    engine = DuckDBEngine()
    source = None
    live = None
    generated = None

    try:
        duckdb.execute("CREATE TYPE ow_cast_source AS DECIMAL(9, 2)")
        source = duckdb.sql(f'SELECT {source_expression} AS "source""value"')
        operation = bound_step(
            "castColumn",
            column=bound_ref("c:source:0", 'source"value', 0),
            dtype=dtype,
        )
        live = engine.apply_transform(engine.normalize_notebook_relation(source), operation)
        generated = execute_generated(engine, source, [operation])

        assert live.types == [expected_type]
        assert [str(item) for item in generated.types] == [expected_type]
        assert engine._terminal_rows(live, "SELECT * FROM ow") == [(expected_value,)]
        assert generated.fetchall() == [(expected_value,)]
    finally:
        source = None
        live = None
        generated = None
        try:
            engine.close()
        finally:
            duckdb.execute("DROP TYPE IF EXISTS ow_cast_source")


@pytest.mark.parametrize(
    "native_type", ["TIMESTAMP_NS", "TIMESTAMP_S", "TIMESTAMP_MS", "TIMESTAMP", "TIMESTAMP WITH TIME ZONE"]
)
@pytest.mark.parametrize("generated", [False, True], ids=["live", "generated"])
def test_duckdb_datetime_cast_preserves_native_storage(native_type: str, generated: bool) -> None:
    ticks = [-1001, -1, 0, 1, 1001, 1704161045123456789]
    values = ", ".join(f"(system.main.make_timestamp_ns({tick}), {index})" for index, tick in enumerate(ticks))
    values += ", ('-infinity'::TIMESTAMP_NS, 6), ('infinity'::TIMESTAMP_NS, 7), (NULL::TIMESTAMP_NS, 8)"
    identifier = '"when\'s value"'
    projection = (
        f"system.main.epoch_ns({identifier}), {identifier} = '-infinity'::{native_type}, "
        f"{identifier} = 'infinity'::{native_type}, kept"
    )
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        try:
            source_value = "CAST(value AS TIMESTAMP)" if native_type in {"TIMESTAMP_S", "TIMESTAMP_MS"} else "value"
            original = connection.sql(
                f"SELECT CAST({source_value} AS {native_type}) AS {identifier}, kept "
                f"FROM (VALUES {values}) source(value, kept)"
            )
            assert str(original.types[0]) == native_type
            if native_type == "TIMESTAMP_NS":
                assert original.project(f"system.main.epoch_ns({identifier})").fetchall()[:6] == [
                    (tick,) for tick in ticks
                ]
            for source in (original, original.filter(f"{identifier} IS NULL"), original.limit(0)):
                before = source.project(projection).fetchall()
                identity = (source.sql_query(), source.columns, source.types)
                frame = engine.normalize_notebook_relation(source)
                schema = engine.schema(frame)
                lineage = source_lineage(schema)
                operation = bind_step(step("castColumn", column=lineage[0], dtype="datetime"), schema, lineage)
                result = (
                    execute_generated(engine, source, [operation])
                    if generated
                    else engine.apply_transform(frame, operation)
                )
                if not generated:
                    engine.validate_transformation_result(result, operation_kind="castColumn")
                actual = (
                    result.project(projection).fetchall()
                    if generated
                    else engine._terminal_rows(result, f"SELECT {projection} FROM ow")
                )
                assert actual == before
                assert result.columns == source.columns
                assert [str(dtype) for dtype in result.types] == [native_type, "INTEGER"]
                assert derive_lineage(lineage, engine.schema(result), operation) == lineage
                assert source.project(projection).fetchall() == before
                assert (source.sql_query(), source.columns, source.types) == identity
        finally:
            engine.close()


@pytest.mark.parametrize("zone", ["UTC", "America/New_York"])
def test_duckdb_datetime_cast_reuses_current_types_and_connection_timezone(zone: str) -> None:
    engine = DuckDBEngine()
    column = bound_ref("c:source:0", "value", 0)
    operation = bound_step("castColumn", column=column, dtype="datetime")
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    projection = "system.main.epoch_us(value), CAST(value AS VARCHAR), kept"
    cases = [
        ("TIMESTAMPTZ '2024-01-01 00:30:00+00'", "value", "TIMESTAMP WITH TIME ZONE"),
        ("system.main.make_timestamp_ns(-1)", "value", "TIMESTAMP_NS"),
        ("DATE '2500-01-01'", "TRY_CAST(value AS TIMESTAMP)", "TIMESTAMP"),
        ("'2024-01-02T03:04:05+02:00'::VARCHAR", "TRY_CAST(value AS TIMESTAMP)", "TIMESTAMP"),
        ("'invalid'::VARCHAR", "TRY_CAST(value AS TIMESTAMP)", "TIMESTAMP"),
        ("42::INTEGER", "TRY_CAST(value AS TIMESTAMP)", "TIMESTAMP"),
    ]
    with duckdb_runtime._connect() as connection:
        try:
            connection.execute(f"SET TimeZone = '{zone}'")
            for expression, expected_expression, expected_type in cases:
                source = connection.sql(f"SELECT {expression} AS value, 7 AS kept")
                before = (
                    source.sql_query(),
                    source.columns,
                    source.types,
                    source.project("CAST(value AS VARCHAR), kept").fetchall(),
                )
                expected = source.project(f"{expected_expression} AS value, kept").project(projection).fetchall()
                if expected_type == "TIMESTAMP WITH TIME ZONE":
                    assert expected[0][0] == 1704069000000000
                    assert expected[0][1].startswith("2024-01-01 00:30:00" if zone == "UTC" else "2023-12-31 19:30:00")
                live = engine.apply_transform(engine.normalize_notebook_relation(source), operation)
                generated = namespace["clean_data"](source)
                assert engine._terminal_rows(live, f"SELECT {projection} FROM ow") == expected
                assert generated.project(projection).fetchall() == expected
                for result in (live, generated):
                    assert result.columns == ["value", "kept"]
                    assert [str(dtype) for dtype in result.types] == [expected_type, "INTEGER"]
                assert (
                    source.sql_query(),
                    source.columns,
                    source.types,
                    source.project("CAST(value AS VARCHAR), kept").fetchall(),
                ) == before

            source = connection.sql("SELECT system.main.make_timestamp_ns(-1) AS value, 7 AS kept")
            to_string = bound_step("castColumn", column=column, dtype="string")
            expected = (
                source.project("TRY_CAST(CAST(value AS VARCHAR) AS TIMESTAMP) AS value, kept")
                .project(projection)
                .fetchall()
            )
            live = engine.apply_transform(
                engine.apply_transform(engine.normalize_notebook_relation(source), to_string), operation
            )
            generated = execute_generated(engine, source, [to_string, operation])
            assert engine._terminal_rows(live, f"SELECT {projection} FROM ow") == expected
            assert generated.project(projection).fetchall() == expected
            assert [str(dtype) for dtype in generated.types] == ["TIMESTAMP", "INTEGER"]
            assert source.project("system.main.epoch_ns(value), kept").fetchall() == [(-1, 7)]
            assert connection.sql("SELECT current_setting('TimeZone')").fetchall() == [(zone,)]
        finally:
            engine.close()


@pytest.mark.parametrize("layout", ["ordinary", "collision", "case_suffix", "rebound_extra", "prior_rename"])
def test_duckdb_generated_sort_preserves_current_columns_and_stable_ties(layout: str) -> None:
    engine = DuckDBEngine()
    payload = (
        "__ow_sort_order" if layout == "collision" else "__OW_SORT_ORDER" if layout == "case_suffix" else "payload"
    )
    key = "KEY" if layout == "rebound_extra" else "key"
    extra = (
        ', 999::BIGINT AS "__ow_sort_order_1"'
        if layout == "case_suffix"
        else ", 777::BIGINT AS \"__ow_sort_order\", 'keep' AS spare"
        if layout == "rebound_extra"
        else ""
    )
    plan = []
    if layout == "prior_rename":
        plan.append(bound_step("renameColumn", column=bound_ref("c:source:0", "payload", 0), newName="__ow_sort_order"))
    plan.append(
        bound_step(
            "sortRows",
            rules=[
                {"column": bound_ref("c:source:1", "key", 1), "direction": "asc", "nulls": "last"},
                {"column": bound_ref("c:source:2", "secondary", 2), "direction": "desc", "nulls": "first"},
            ],
        )
    )
    try:
        with duckdb.connect(config={"python_enable_replacements": False}) as connection:
            frame = connection.sql(
                f"SELECT *{extra} FROM (VALUES (99::BIGINT, 2, 2, 'r0'), (88, 1, NULL, 'r1'), "
                f"(77, 1, NULL, 'r2'), (66, NULL, 5, 'r3'), (55, 1, 3, 'r4')) "
                f'input("{payload}", "{key}", secondary, tag)'
            )
            before = frame.fetchall()
            columns = list(frame.columns)
            if layout == "prior_rename":
                columns[0] = "__ow_sort_order"
            result = execute_generated(engine, frame, plan)
            assert result.columns == columns
            assert result.types == frame.types
            assert result.fetchall() == [before[index] for index in [1, 2, 4, 0, 3]]
            assert frame.fetchall() == before
    finally:
        engine.close()


@pytest.mark.parametrize("missing", ["key", "__ow_sort_order"])
def test_duckdb_generated_sort_does_not_invent_or_ignore_missing_keys(missing: str) -> None:
    engine = DuckDBEngine()
    operation = bound_step(
        "sortRows",
        rules=[{"column": bound_ref("c:source:0", missing, 0), "direction": "asc", "nulls": "last"}],
    )
    try:
        with duckdb.connect() as connection:
            frame = connection.sql("SELECT * FROM (VALUES (2), (1)) input(other)")
            with pytest.raises(duckdb.BinderException, match="Referenced column"):
                execute_generated(engine, frame, [operation])
            assert frame.fetchall() == [(2,), (1,)]
    finally:
        engine.close()


def test_duckdb_public_sort_generated_code_retains_a_sort_helper_named_column(tmp_path: Path) -> None:
    source = tmp_path / "sort-owner.csv"
    original = b"__ow_sort_order,key,tag\n99,2,r0\n88,1,r1\n77,1,r2\n"
    source.write_bytes(original)
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session({"kind": "file", "label": source.name, "path": str(source)}, backend="duckdb")
        session_id = opened["metadata"]["sessionId"]
        key = opened["metadata"]["schema"][1]
        operation = step(
            "sortRows",
            rules=[{"column": {"id": key["id"], "name": key["name"]}, "direction": "asc", "nulls": "last"}],
        )
        preview = manager.preview_step(session_id, 0, operation, 0, 10)
        applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
        expected = [(88, 1, "r1"), (77, 1, "r2"), (99, 2, "r0")]
        for response in (preview, applied):
            assert [column["name"] for column in response["metadata"]["schema"]] == ["__ow_sort_order", "key", "tag"]
            assert [tuple(cell["raw"] for cell in row["values"]) for row in response["page"]["rows"]] == expected
        namespace: dict[str, Any] = {}
        exec(compile(applied["code"], "<public-generated-sort>", "exec"), namespace)
        with duckdb.connect(config={"python_enable_replacements": False}) as connection:
            frame = connection.read_csv(str(source), header=True)
            generated = namespace["clean_data"](frame)
            assert generated.columns == frame.columns
            assert generated.types == frame.types
            assert generated.fetchall() == expected
            assert frame.fetchall() == [(99, 2, "r0"), (88, 1, "r1"), (77, 1, "r2")]
        assert source.read_bytes() == original
    finally:
        manager.close_all()


def test_duckdb_rename_only_generated_code_matches_live_with_quoted_names() -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql('SELECT 1 AS "source""one", 2 AS "source""two"')
    plan = [
        bound_step(
            "renameColumn",
            column=bound_ref("c:source:0", 'source"one', 0),
            newName='renamed"one',
        ),
        bound_step(
            "renameColumn",
            column=bound_ref("c:source:1", 'source"two', 1),
            newName='renamed"two',
        ),
    ]

    try:
        live = frame
        for operation in plan:
            live = engine.apply_transform(live, operation)

        code = engine.compile_plan(plan)
        generated = execute_generated(engine, frame, plan)

        assert_same_relation(live, generated)
        assert "_ow_pivot_wider" not in code
    finally:
        engine.close()


@pytest.mark.parametrize("kind", ["formula", "customCode"])
def test_duckdb_generated_result_errors_cannot_be_hidden_by_later_drop(kind: str) -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql("SELECT * FROM (VALUES (0::BIGINT), (9223372036854775807), (NULL)) source(value)")
    original = frame.fetchall()
    operation = (
        bound_step("formula", leftColumn=bound_ref("c:source:0", "value", 0), operator="add", value=1, newColumn="bad")
        if kind == "formula"
        else bound_step(
            "customCode",
            code=(
                "result = df.project(\"*, CASE WHEN value > 0 THEN error('owned result error') ELSE value END AS bad\")"
            ),
        )
    )
    try:
        with pytest.raises(duckdb.Error, match="Overflow in addition|owned result error"):
            execute_generated(
                engine, frame, [operation, bound_step("dropColumns", columns=[bound_ref("c:derived:bad", "bad", 1)])]
            )
        assert frame.columns == ["value"]
        assert frame.types == [BIGINT]
        assert frame.fetchall() == original == [(0,), (2**63 - 1,), (None,)]
    finally:
        engine.close()


def test_duckdb_result_validation_evaluates_quoted_physical_columns() -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql(
        'SELECT 0 AS ow, value + 1 AS "a""b", 2 AS "hash(ow)", NULL::INTEGER AS "comma,name" '
        "FROM (VALUES (0::BIGINT), (9223372036854775807)) source(value)"
    )
    columns = list(frame.columns)
    types = list(frame.types)
    try:
        with pytest.raises(EngineError, match="Overflow in addition"):
            engine.validate_transformation_result(frame)
        with pytest.raises(duckdb.Error, match="Overflow in addition"):
            execute_generated(
                engine, frame, [bound_step("cloneColumn", column=bound_ref("c:source:0", "ow", 0), newName="copy")]
            ).fetchall()
        assert frame.columns == columns == ["ow", 'a"b', "hash(ow)", "comma,name"]
        assert frame.types == types
        assert frame.project('ow, "hash(ow)", "comma,name"').fetchall() == [(0, 2, None), (0, 2, None)]
    finally:
        engine.close()


@pytest.mark.parametrize("empty", [False, True])
def test_duckdb_result_validation_preserves_native_complex_values(empty: bool) -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql(
        "SELECT 9223372036854775807::BIGINT AS ow, 12.50::DECIMAL(10,2) AS amount, "
        "[1,NULL,2] AS items, {'zero': CAST('-0.0' AS DOUBLE), 'missing': NULL::BIGINT} AS nested, "
        "CAST('-0.0' AS DOUBLE) AS zero, NULL::INTEGER AS missing" + (" WHERE FALSE" if empty else "")
    )
    expected = (
        [] if empty else [(2**63 - 1, Decimal("12.50"), [1, None, 2], {"zero": -0.0, "missing": None}, -0.0, None)]
    )
    types = list(frame.types)
    try:
        engine.validate_transformation_result(frame)
        generated = execute_generated(
            engine, frame, [bound_step("renameColumn", column=bound_ref("c:source:0", "ow", 0), newName="OW")]
        )
        assert generated.columns == ["OW", "amount", "items", "nested", "zero", "missing"]
        assert generated.types == types
        for fetched_rows in (frame.fetchall(), generated.fetchall()):
            assert fetched_rows == expected
            for row in fetched_rows:
                assert row[3]["zero"].hex() == row[4].hex() == "-0x0.0p+0"
        assert frame.columns[0] == "ow"
        assert frame.types == types
    finally:
        engine.close()


@pytest.mark.parametrize("shadow", [None, "hash", "bit_xor"])
def test_duckdb_generated_rename_results_use_the_private_connection(
    monkeypatch: pytest.MonkeyPatch, shadow: str | None
) -> None:
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        if shadow is not None:
            connection.execute(f"CREATE MACRO {shadow}(x) AS 0::UBIGINT")
        visits: list[int | None] = []

        def observed(value: int | None) -> int | None:
            visits.append(value)
            return value

        connection.create_function(
            "owned_result_observed",
            observed,
            ["BIGINT"],
            "BIGINT",
            null_handling=FunctionNullHandling.SPECIAL,
            side_effects=True,
        )
        frame = connection.sql(
            "SELECT owned_result_observed(value) AS ow, CAST('-0.0' AS DOUBLE) AS zero "
            "FROM (VALUES (0::BIGINT), (9223372036854775807), (NULL)) source(value)"
        )
        plan = [
            bound_step("renameColumn", column=bound_ref("c:source:0", "ow", 0), newName='a"b'),
            bound_step("renameColumn", column=bound_ref("c:source:0", 'a"b', 0), newName="OW"),
        ]

        def unexpected_global_connection(*args: Any, **kwargs: Any) -> Any:
            raise AssertionError("Generated Rename must use the source relation's connection.")

        try:
            with monkeypatch.context() as scoped:
                scoped.setattr(duckdb, "sql", unexpected_global_connection)
                scoped.setattr(duckdb, "connect", unexpected_global_connection)
                invalid = connection.sql(
                    "SELECT CASE WHEN value > 0 THEN error('owned private result error') ELSE value END AS ow "
                    "FROM (VALUES (0), (1)) source(value)"
                )
                deferred = execute_generated(engine, invalid, plan)
                with pytest.raises(duckdb.Error, match="owned private result error"):
                    deferred.fetchall()
                # Computed results still evaluate through qualified builtins,
                # even when this connection shadows a validation function.
                with pytest.raises(duckdb.Error, match="owned private result error"):
                    execute_generated(
                        engine, invalid, [bound_step("customCode", code="result = df"), *plan], connection=connection
                    )
                assert invalid.columns == ["ow"]
                generated = execute_generated(engine, frame, plan)
                assert visits == []
                assert generated.columns == ["OW", "zero"]
                assert generated.types == frame.types == [BIGINT, DOUBLE]
                actual = generated.fetchall()
                assert actual == [(0, -0.0), (2**63 - 1, -0.0), (None, -0.0)]
                assert visits == [0, 2**63 - 1, None]
                assert all(row[1].hex() == "-0x0.0p+0" for row in actual)
            assert frame.columns == ["ow", "zero"]
            assert frame.fetchall() == actual
            assert connection.execute("SELECT 17").fetchall() == [(17,)]
            if shadow is not None:
                assert connection.sql(f"SELECT {shadow}(17)").fetchall() == [(0,)]
        finally:
            engine.close()


@pytest.mark.parametrize("kind", ["renameColumn", "selectColumns", "dropColumns"])
def test_duckdb_structural_plans_preserve_deferred_input_errors_and_allow_repair(kind: str) -> None:
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        frame = connection.sql(
            "SELECT i AS safe, CASE WHEN i=1 THEN error('inherited input error') ELSE i END AS bad, "
            "17 AS unused FROM range(2) source(i)"
        )
        safe = bound_ref("c:source:0", "safe", 0)
        bad = bound_ref("c:source:1", "bad", 1)
        unused = bound_ref("c:source:2", "unused", 2)
        operation = {
            "renameColumn": bound_step("renameColumn", column=safe, newName='safe"renamed'),
            "selectColumns": bound_step("selectColumns", columns=[safe, bad]),
            "dropColumns": bound_step("dropColumns", columns=[unused]),
        }[kind]
        try:
            result = execute_generated(engine, frame, [operation])
            name = 'safe"renamed' if kind == "renameColumn" else "safe"
            assert result.project('"' + name.replace('"', '""') + '"').fetchall() == [(0,), (1,)]
            with pytest.raises(duckdb.Error, match="inherited input error"):
                result.fetchall()
            repaired = execute_generated(engine, frame, [bound_step("dropColumns", columns=[bad])])
            assert repaired.columns == ["safe", "unused"]
            assert repaired.fetchall() == [(0, 17), (1, 17)]
            assert frame.columns == ["safe", "bad", "unused"]
            assert connection.sql("SELECT 23").fetchall() == [(23,)]
        finally:
            engine.close()


def test_duckdb_structural_plans_leave_volatile_input_evaluation_to_the_caller() -> None:
    engine = DuckDBEngine()
    calls: list[int] = []
    with duckdb.connect() as connection:

        def once(value: int) -> int:
            calls.append(value)
            if len(calls) > 1:
                raise ValueError("owned later evaluation")
            return value

        connection.create_function("owned_once", once, ["BIGINT"], "BIGINT", side_effects=True)
        frame = connection.sql("SELECT owned_once(7) AS value")
        operation = bound_step("renameColumn", column=bound_ref("c:source:0", "value", 0), newName="renamed")
        try:
            result = execute_generated(engine, frame, [operation])
            assert calls == []
            assert result.fetchall() == [(7,)] and calls == [7]
            with pytest.raises(duckdb.Error, match="owned later evaluation"):
                result.fetchall()
            assert calls == [7, 7]
            assert frame.columns == ["value"] and frame.types == result.types == [BIGINT]
            assert connection.sql("SELECT 29").fetchall() == [(29,)]
        finally:
            engine.close()


@pytest.mark.parametrize("source_kind", ["table", "quoted_cte", "csv"])
def test_duckdb_public_generated_query_uses_the_input_connection(tmp_path: Path, source_kind: str) -> None:
    source_path = tmp_path / "query-owner.csv"
    source_path.write_text("key\n2\n3\n", encoding="utf-8")
    source_bytes = source_path.read_bytes()
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    duckdb.sql("CREATE TEMP TABLE generated_query_source AS SELECT 900::BIGINT AS key")
    try:
        opened = manager.open_session(
            {"kind": "file", "label": source_path.name, "path": str(source_path)}, backend="duckdb"
        )
        session_id = opened["metadata"]["sessionId"]
        preview = manager.preview_step(
            session_id,
            0,
            step("formula", leftColumn={"id": "c:source:0", "name": "key"}, operator="add", value=1, newColumn="plus"),
            0,
            10,
        )
        applied = manager.apply_draft(session_id, preview["revision"], 0, 10)
        namespace: dict[str, Any] = {}
        assert "openwrangler_runtime" not in applied["code"]
        exec(compile(applied["code"], "<public-generated-query>", "exec"), namespace)
        from openwrangler_runtime.engines._duckdb_generated_code import duckdb_run_query_source

        query_namespace: dict[str, Any] = {}
        exec(duckdb_run_query_source(), query_namespace)
        with duckdb.connect(config={"python_enable_replacements": False}) as connection:
            connection.execute("CREATE TABLE generated_query_source AS SELECT * FROM (VALUES (2::BIGINT), (3)) t(key)")
            connection.execute("CREATE TEMP VIEW ow AS SELECT 99 AS sentinel")
            catalog = connection.sql("SELECT view_name, view_oid FROM duckdb_views() WHERE NOT internal").fetchall()
            if source_kind == "csv":
                frame = connection.read_csv(str(source_path), header=True)
            elif source_kind == "quoted_cte":
                frame = connection.sql(
                    'WITH prior AS (SELECT key, 17 AS "quote""field" FROM generated_query_source) SELECT * FROM prior'
                )
            else:
                frame = connection.table("generated_query_source")
            expected = [(2, 17, 3), (3, 17, 4)] if source_kind == "quoted_cte" else [(2, 3), (3, 4)]
            result = namespace["clean_data"](frame)
            assert result.fetchall() == expected
            assert str(result.types[-1]) == "BIGINT"
            later = query_namespace["run_query"](
                result, "WITH next AS (SELECT *, plus + 1 AS later FROM ow) SELECT * FROM next"
            )
            assert later.fetchall() == [(*row, row[-1] + 1) for row in expected]
            del later
            assert result.fetchall() == expected
            assert (
                connection.sql("SELECT view_name, view_oid FROM duckdb_views() WHERE NOT internal").fetchall()
                == catalog
            )
            assert connection.sql("SELECT * FROM ow").fetchall() == [(99,)]
            assert frame.fetchall() == [row[:-1] for row in expected]
        assert duckdb.sql("SELECT * FROM generated_query_source").fetchall() == [(900,)]
        assert source_path.read_bytes() == source_bytes
    finally:
        manager.close_all()
        duckdb.sql("DROP TABLE generated_query_source")


@pytest.mark.parametrize("mixed", [False, True])
def test_duckdb_generated_query_preserves_the_custom_module_namespace(mixed: bool) -> None:
    engine = DuckDBEngine()
    custom = step(
        "customCode",
        code="assert isinstance(df, duckdb.DuckDBPyRelation)\n"
        "assert 'uuid4' not in globals() and 'suppress' not in globals()\n"
        "assert df.columns == ['key']\nresult = df.project('key + 1 AS key')",
    )
    plan = [custom]
    if mixed:
        plan.append(
            bound_step(
                "formula", leftColumn=bound_ref("c:source:0", "key", 0), operator="add", value=1, newColumn="plus"
            )
        )
    try:
        with duckdb.connect() as connection:
            connection.execute(
                "CREATE TABLE generated_custom_source AS SELECT key, key AS __open_wrangler_internal_row_id_test "
                "FROM (VALUES (2::BIGINT), (3)) t(key)"
            )
            frame = connection.table("generated_custom_source")
            generated = execute_generated(engine, frame, plan, connection=connection)
            assert generated.fetchall() == ([(3, 4), (4, 5)] if mixed else [(3,), (4,)])
            assert generated.types == ([BIGINT, BIGINT] if mixed else [BIGINT])
            assert frame.fetchall() == [(2, 2), (3, 3)]
            assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
    finally:
        engine.close()


def test_duckdb_generated_query_catalog_work_does_not_evaluate_source_rows() -> None:
    engine = DuckDBEngine()
    namespace: dict[str, Any] = {}
    plan = [
        bound_step("formula", leftColumn=bound_ref("c:source:0", "key", 0), operator="add", value=1, newColumn="plus")
    ]
    try:
        exec(engine.compile_plan(plan), namespace)
        from openwrangler_runtime.engines._duckdb_generated_code import duckdb_run_query_source

        query_namespace: dict[str, Any] = {}
        exec(duckdb_run_query_source(), query_namespace)
        with duckdb.connect() as connection:
            calls: list[int] = []

            def observed(value: int) -> int:
                calls.append(value)
                return value + 100

            connection.create_function("generated_query_observed", observed, [BIGINT], BIGINT, side_effects=True)
            frame = connection.sql("SELECT generated_query_observed(i) AS key FROM range(2, 4) t(i)")
            connection.execute("CREATE MACRO lower(value) AS 'wrong'")
            connection.execute("CREATE MACRO count(value) AS 0")
            direct = query_namespace["run_query"](frame, "SELECT * FROM ow")
            assert calls == []
            result = namespace["clean_data"](frame)
            assert calls == [2, 3]
            calls.clear()
            assert result.fetchall() == [(102, 103), (103, 104)]
            assert calls == [2, 3]
            calls.clear()
            with pytest.raises(duckdb.BinderException, match="absent"):
                query_namespace["run_query"](frame, "SELECT absent FROM ow")
            assert calls == []
            assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
            assert direct.fetchall() == [(102,), (103,)]
            assert calls == [2, 3]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("object_kind", "uppercase"),
    [("TABLE", False), ("VIEW", False), ("TEMP TABLE", False), ("TEMP VIEW", False), ("TEMP VIEW", True)],
)
def test_duckdb_generated_query_alias_collision_preserves_caller_object(object_kind: str, uppercase: bool) -> None:
    from uuid import UUID

    from openwrangler_runtime.engines._duckdb_generated_code import duckdb_run_query_source

    engine = DuckDBEngine()
    namespace: dict[str, Any] = {}
    try:
        exec(duckdb_run_query_source(), namespace)
        namespace["uuid4"] = lambda: UUID(int=1)
        alias = "open_wrangler_query_" + UUID(int=1).hex
        existing = alias.upper() if uppercase else alias
        with duckdb.connect() as connection:
            connection.execute(f'CREATE {object_kind} "{existing}" AS SELECT 99 AS sentinel')
            before = connection.sql("SELECT view_name, view_oid FROM duckdb_views() WHERE NOT internal").fetchall()
            frame = connection.sql("SELECT 7 AS key")
            with pytest.raises(ValueError, match="already exists"):
                namespace["run_query"](frame, "SELECT * FROM ow")
            assert connection.sql(f'SELECT * FROM "{existing}"').fetchall() == [(99,)]
            assert (
                connection.sql("SELECT view_name, view_oid FROM duckdb_views() WHERE NOT internal").fetchall() == before
            )
            assert frame.fetchall() == [(7,)]
    finally:
        engine.close()


@pytest.mark.parametrize("mode", ["replacement", "source_removed", "primary_error"])
def test_duckdb_generated_query_cleanup_observes_native_lifetime_boundaries(mode: str) -> None:
    from openwrangler_runtime.engines._duckdb_generated_code import duckdb_run_query_source

    engine = DuckDBEngine()
    namespace: dict[str, Any] = {}
    try:
        exec(duckdb_run_query_source(), namespace)
        with duckdb.connect() as connection:
            connection.execute("CREATE TABLE generated_lifetime_source AS SELECT 7 AS key")
            source = connection.table("generated_lifetime_source")
            aliases: list[str] = []
            original_error = KeyboardInterrupt("owned primary failure")

            # These wrappers only schedule native DDL/errors between metadata observations.
            class MetadataBoundary:
                def __init__(self, relation: Any) -> None:
                    self.relation = relation
                    self.reads = 0

                def limit(self, count: int) -> Any:
                    self.reads += 1
                    if mode == "replacement" and hasattr(source, "fetchone") and self.reads == 3:
                        connection.execute(f'CREATE OR REPLACE TEMP VIEW "{aliases[0]}" AS SELECT 99 AS sentinel')
                    return self.relation.limit(count)

                def query(self, alias: str, sql: str) -> Any:
                    return self.relation.query(alias, sql)

            class InputBoundary:
                def sql_query(self) -> str:
                    return source.sql_query()

                def limit(self, count: int) -> Any:
                    return source.limit(count)

                def query(self, alias: str, sql: str) -> Any:
                    aliases.append(alias)
                    result = source.query(alias, sql)
                    if sql == "SELECT 0 AS owner_metadata":
                        return MetadataBoundary(result)
                    if mode == "replacement" and not hasattr(source, "fetchone"):
                        connection.execute(f'CREATE OR REPLACE TEMP VIEW "{alias}" AS SELECT 99 AS sentinel')
                    if mode == "primary_error":
                        connection.close()
                        raise original_error
                    if mode == "source_removed":
                        connection.execute("DROP TABLE generated_lifetime_source")
                    return result

            if mode == "primary_error":
                with pytest.raises(KeyboardInterrupt) as caught:
                    namespace["run_query"](InputBoundary(), "SELECT * FROM ow")
                assert caught.value is original_error
            else:
                result = namespace["run_query"](InputBoundary(), "SELECT * FROM ow")
                assert aliases
                if mode == "replacement":
                    assert connection.sql(f'SELECT * FROM "{aliases[0]}"').fetchall() == [(99,)]
                    assert result.fetchall() == [(7,)]
                else:
                    assert connection.sql("SELECT view_name FROM duckdb_views() WHERE NOT internal").fetchall() == []
                    with pytest.raises(duckdb.CatalogException, match="generated_lifetime_source"):
                        result.fetchall()
    finally:
        engine.close()


def test_duckdb_generated_code_emits_only_reachable_helpers() -> None:
    engine = DuckDBEngine()
    plain_plan = [
        bound_step(
            "upperText",
            column=bound_ref("c:source:1", "text", 1),
            newColumn="upper_text",
        )
    ]
    categorical_plans = [
        [
            bound_step(
                "oneHotEncode",
                columns=[bound_ref("c:source:0", "group", 0)],
                prefixSeparator="_",
                dropOriginal=True,
            )
        ],
        [
            bound_step(
                "multiLabelBinarize",
                column=bound_ref("c:source:2", "tags", 2),
                delimiter="|",
                prefix="tag_",
                dropOriginal=False,
            )
        ],
    ]

    try:
        empty_code = engine.compile_plan([])
        assert empty_code == "def clean_data(df):\n    return df\n"
        with duckdb.connect() as connection:
            calls: list[int] = []

            def observed_empty_source(value: int) -> int:
                calls.append(value)
                return value

            connection.create_function(
                "observed_empty_source", observed_empty_source, ["BIGINT"], "BIGINT", side_effects=True
            )
            empty_source = connection.sql("SELECT observed_empty_source(99::BIGINT) AS KEY, 2 AS key")
            namespace: dict[str, Any] = {}
            exec(empty_code, namespace)
            assert namespace["clean_data"](empty_source) is empty_source
            assert calls == []
            assert empty_source.fetchall() == [(99, 2)]
            assert calls == [99]
        plain_code = engine.compile_plan(plain_plan)
        assert "with_registered_relation" not in plain_code
        assert "captured = False" not in plain_code
        assert "system.main.upper" in plain_code
        assert "def run_query(" not in plain_code
        assert "from uuid import uuid4" not in plain_code
        assert "from contextlib import suppress" not in plain_code
        assert "def fill_" not in plain_code
        assert "def group_and_aggregate(" not in plain_code
        assert "def pivot_wider(" not in plain_code
        assert_same_relation(
            engine.apply_transform(source_relation(), plain_plan[0]),
            execute_generated(engine, source_relation(), plain_plan),
        )
        for plan in categorical_plans:
            code = engine.compile_plan(plan)
            assert "with_registered_relation" not in code
            assert "captured = False" not in code
            assert "def run_query(" in code
            assert "def pivot_wider(" not in code
            assert_same_relation(
                engine.apply_transform(source_relation(), plan[0]),
                execute_generated(engine, source_relation(), plan),
            )
    finally:
        engine.close()


@pytest.mark.parametrize(
    "operation",
    [
        step("oneHotEncode", columns=[{"id": "c:source:0", "name": "group"}]),
        step("upperText", column={"id": "c:source:1", "name": "text"}),
        step("roundNumber", column={"id": "c:source:3", "name": "value"}),
        step("formatDatetime", column={"id": "c:source:5", "name": "date"}, format="%Y"),
    ],
)
def test_duckdb_value_adapters_reject_unbound_public_references(operation: dict[str, Any]) -> None:
    engine = DuckDBEngine()
    try:
        with pytest.raises(EngineError, match="requires a bound column reference"):
            engine.apply_transform(source_relation(), operation)
        with pytest.raises(EngineError, match="requires a bound column reference"):
            engine.compile_plan([operation])
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("kind", "params", "expected"),
    [
        ("lowerText", {}, [(" ab|cd ",), ("",), (None,), ("é🙂",)]),
        ("upperText", {}, [(" AB|CD ",), ("",), (None,), ("É🙂",)]),
        ("capitalizeText", {}, [(" ab|cd ",), ("",), (None,), ("É🙂",)]),
        ("stripText", {}, [("aB|cD",), ("",), (None,), ("é🙂",)]),
        ("splitText", {"delimiter": "|", "index": 1}, [("cD ",), (None,), (None,), (None,)]),
        (
            "splitTextColumns",
            {"delimiter": "|", "newColumns": ["first", "second"]},
            [(" aB", "cD "), ("", None), (None, None), ("é🙂", None)],
        ),
        ("findReplace", {"find": "B", "replacement": "!"}, [(" a!|cD ",), ("",), (None,), ("é🙂",)]),
        (
            "findReplace",
            {"find": "[A-Z]", "replacement": "!", "regex": True},
            [(" a!|c! ",), ("",), (None,), ("é🙂",)],
        ),
        (
            "findReplace",
            {"find": "", "replacement": "-"},
            [("- -a-B-|-c-D- -",), ("-",), (None,), ("-é-🙂-",)],
        ),
    ],
)
def test_duckdb_text_primitives_preserve_caller_functions_and_retained_results(
    kind: str, params: dict[str, Any], expected: list[tuple[str | None, ...]]
) -> None:
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        try:
            connection.execute(
                "CREATE TABLE text_source AS SELECT * FROM (VALUES "
                "(0, ' aB|cD '), (1, ''), (2, NULL), (3, 'é🙂')) input(id,text)"
            )
            connection.execute(
                "CREATE MACRO caller_text(x) AS CASE WHEN x IS NULL THEN 'caller-null' ELSE 'caller-value' END"
            )
            connection.execute("CREATE TEMP VIEW ow AS SELECT 123 AS sentinel")
            source = connection.sql("SELECT *, caller_text(text) AS declared FROM text_source ORDER BY id")
            before = source.fetchall()
            catalog_sql = "SELECT view_name,view_oid FROM system.main.duckdb_views() WHERE NOT internal ORDER BY ALL"
            views = connection.sql(catalog_sql).fetchall()
            operation = bound_step(
                kind,
                column=bound_ref("c:source:1", "text", 1),
                **({"newColumn": "output"} if kind != "splitTextColumns" else {}),
                **params,
            )
            live = generated = None
            for marker in ("first", "second"):
                for signature, body in (
                    ("lower(x)", f"'{marker}'"),
                    ("upper(x)", f"'{marker}'"),
                    ("substr(x, y)", f"'{marker}'"),
                    ("trim(x, y)", f"'{marker}'"),
                    ("string_split(x, y)", f"['{marker}']"),
                    ("array_extract(x, y)", f"'{marker}'"),
                    ("list_extract(x, y)", f"'{marker}'"),
                    ("replace(x, y, z)", f"'{marker}'"),
                    ("regexp_replace(x, y, z, w)", f"'{marker}'"),
                    ('"||"(x, y)', f"'{marker}'"),
                    ("array_to_string(x, y)", f"'{marker}'"),
                    ("len(x)", "0"),
                    ("list_aggr(x, y, z)", f"'{marker}'"),
                    ("string_agg(x, y)", f"'{marker}'"),
                ):
                    connection.execute(f"CREATE OR REPLACE MACRO {signature} AS {body}")
                if live is None:
                    live = engine.apply_transform(engine.normalize_notebook_relation(source), operation)
                    generated = execute_generated(engine, source, [operation])
                assert generated is not None
                expected_rows = [(*row, *values) for row, values in zip(before, expected, strict=True)]
                assert engine._terminal_rows(live, "SELECT * FROM ow ORDER BY id") == expected_rows
                assert generated.order("id").fetchall() == expected_rows
                expected_columns = ["id", "text", "declared", *params.get("newColumns", ["output"])]
                assert live.columns == generated.columns == expected_columns
                expected_types = ["INTEGER", *("VARCHAR" for _ in expected_columns[1:])]
                assert list(map(str, live.types)) == list(map(str, generated.types)) == expected_types
                assert source.fetchall() == before
                assert connection.sql("SELECT lower('ALPHA'), caller_text(NULL)").fetchall() == [
                    (marker, "caller-null")
                ]
            engine.close()
            assert connection.sql(catalog_sql).fetchall() == views
            assert connection.sql("SELECT sentinel FROM ow").fetchall() == [(123,)]
            assert connection.sql("SELECT * FROM text_source ORDER BY id").fetchall() == [row[:2] for row in before]
        finally:
            engine.close()


@pytest.mark.parametrize(
    ("replacement", "expected"),
    [
        ("\\", ["\\a\\b\\", "\\", None, "\\é\\🙂\\"]),
        (r"\1", [r"\1a\1b\1", r"\1", None, r"\1é\1🙂\1"]),
        ("$1", ["$1a$1b$1", "$1", None, "$1é$1🙂$1"]),
        ("\0'\\", ["\0'\\a\0'\\b\0'\\", "\0'\\", None, "\0'\\é\0'\\🙂\0'\\"]),
    ],
)
def test_duckdb_empty_literal_find_replaces_boundaries_and_matches_generated_code(
    replacement: str, expected: list[str | None]
) -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql("SELECT * FROM (VALUES ('ab'), (''), (NULL), ('é🙂')) AS source(text)")
    before = rows(frame)
    operation = bound_step(
        "findReplace",
        column=bound_ref("c:source:0", "text", 0),
        find="",
        replacement=replacement,
        regex=False,
        newColumn="expanded",
    )

    try:
        transformed = engine.apply_transform(frame, operation)
        generated = execute_generated(engine, frame, [operation])

        assert [row["expanded"] for row in records(transformed)] == expected
        assert_same_relation(transformed, generated)
        assert list(map(str, transformed.types)) == list(map(str, generated.types)) == ["VARCHAR", "VARCHAR"]
        assert rows(frame) == before
    finally:
        engine.close()


@pytest.mark.parametrize("generated", [False, True], ids=["live", "generated"])
def test_duckdb_one_hot_preserves_binary_values_with_caller_from_hex_macro(generated: bool) -> None:
    values = [b"\x00\xff", b"a", b"a", b"", None]
    original = list(enumerate(values))
    expected = [
        (0, b"\x00\xff", 1, 0),
        (1, b"a", 0, 1),
        (2, b"a", 0, 1),
        (3, b"", 0, 0),
        (4, None, 0, 0),
    ]
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        try:
            connection.execute("CREATE TABLE binary_source(id INTEGER, payload BLOB)")
            connection.executemany("INSERT INTO binary_source VALUES (?, ?)", original)
            frame = connection.table("binary_source")
            connection.execute("CREATE MACRO from_hex(value) AS 'z'::BLOB")
            operation = bound_step("oneHotEncode", columns=[bound_ref("c:source:1", "payload", 1)], dropOriginal=False)
            if generated:
                result = execute_generated(engine, frame, [operation])
                actual = result.fetchall()
            else:
                result = engine.apply_transform(engine.normalize_notebook_relation(frame), operation)
                actual = engine._terminal_rows(result, "SELECT * FROM ow")
            assert actual == expected
            assert result.columns == ["id", "payload", "payload_b'\\x00\\xff'", "payload_b'a'"]
            assert [str(dtype) for dtype in result.types] == ["INTEGER", "BLOB", "TINYINT", "TINYINT"]
            assert frame.fetchall() == original
            assert frame.columns == ["id", "payload"]
            assert [str(dtype) for dtype in frame.types] == ["INTEGER", "BLOB"]
            assert connection.sql("SELECT from_hex('00ff')").fetchall() == [(b"z",)]
        finally:
            engine.close()


def test_duckdb_all_operations_and_generated_code_stay_native(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    install_conversion_guards(monkeypatch)
    lookup = tmp_path / "groups.csv"
    lookup.write_text("group,label\na,Alpha\nb,Beta\n", encoding="utf-8")
    engine = DuckDBEngine()
    source = source_relation()
    row_plan = [
        bound_step(
            "sortRows",
            rules=[
                {
                    "column": bound_ref("c:source:3", "value", 3),
                    "direction": "desc",
                    "nulls": "last",
                }
            ],
        ),
        bound_step(
            "filterRows",
            filterModel={
                "logic": "and",
                "filters": [
                    {
                        "column": bound_ref("c:source:1", "text", 1),
                        "type": "string",
                        "logic": "and",
                        "predicates": [{"operator": "contains", "value": "alpha"}],
                    }
                ],
                "sort": [],
            },
        ),
        bound_step(
            "fillMissingValues",
            column=bound_ref("c:source:3", "value", 3),
            replacement={"kind": "median"},
        ),
        bound_step(
            "dropMissingRows",
            columns=[bound_ref("c:source:3", "value", 3)],
            how="any",
        ),
        bound_step(
            "dropDuplicates",
            columns=[
                bound_ref("c:source:3", "value", 3),
                bound_ref("c:source:4", "other", 4),
            ],
            keep="first",
        ),
    ]
    column_plan = [
        bound_step(
            "conditionalColumn",
            column=bound_ref("c:source:3", "value", 3),
            columnType="float",
            predicate={"kind": "predicate", "operator": "gte", "value": "2"},
            newColumn="above_two",
            resultType="boolean",
            trueValue=True,
            falseValue=False,
            missingValue=None,
        ),
        bound_step("markDuplicates", columns=[bound_ref("c:source:3", "value", 3)], newColumn="is_duplicate"),
        bound_step(
            "cloneColumn",
            column=bound_ref("c:source:3", "value", 3),
            newName="value_copy",
        ),
        bound_step(
            "formula",
            leftColumn=bound_ref("c:source:4", "other", 4),
            operator="multiply",
            value=10,
            newColumn="score",
        ),
        bound_step(
            "textLength",
            column=bound_ref("c:source:1", "text", 1),
            newColumn="text_length",
        ),
        bound_step(
            "castColumn",
            column=bound_ref("c:source:4", "other", 4),
            dtype="float",
        ),
        bound_step(
            "renameColumn",
            column=bound_ref("c:source:0", "group", 0),
            newName="category",
        ),
        bound_step(
            "dropColumns",
            columns=[
                bound_ref("c:source:2", "tags", 2),
                bound_ref("c:source:5", "date", 5),
            ],
        ),
        bound_step(
            "selectColumns",
            columns=[
                bound_ref("c:source:0", "category", 0),
                bound_ref("c:source:1", "text", 1),
                bound_ref("c:source:3", "value", 2),
                bound_ref("c:source:4", "other", 3),
                bound_ref("c:step:duckdb-cloneColumn:0", "value_copy", 4),
                bound_ref("c:step:duckdb-formula:0", "score", 5),
                bound_ref("c:step:duckdb-textLength:0", "text_length", 6),
            ],
        ),
    ]
    text_numeric_plan = [
        bound_step("stripText", column=bound_ref("c:source:1", "text", 1), newColumn="clean"),
        bound_step(
            "findReplace",
            column=bound_ref("c:source:1", "text", 1),
            find="-",
            replacement=" ",
            newColumn="replaced",
        ),
        bound_step(
            "splitText",
            column=bound_ref("c:source:1", "text", 1),
            delimiter="-",
            index=1,
            newColumn="suffix",
        ),
        bound_step(
            "splitTextColumns",
            column=bound_ref("c:source:1", "text", 1),
            delimiter="-",
            newColumns=["text_part", "text_remainder"],
        ),
        bound_step(
            "extractRegexGroup",
            column=bound_ref("c:source:1", "text", 1),
            pattern="([A-Za-z]+)-",
            group=1,
            newColumn="regex_word",
        ),
        bound_step("lowerText", column=bound_ref("c:source:1", "text", 1), newColumn="lower"),
        bound_step("upperText", column=bound_ref("c:source:1", "text", 1), newColumn="upper"),
        bound_step("capitalizeText", column=bound_ref("c:source:1", "text", 1), newColumn="capitalized"),
        bound_step(
            "oneHotEncode",
            columns=[bound_ref("c:source:0", "group", 0)],
            prefixSeparator="_",
            dropOriginal=False,
        ),
        bound_step(
            "multiLabelBinarize",
            column=bound_ref("c:source:2", "tags", 2),
            delimiter="|",
            prefix="tag_",
            dropOriginal=False,
        ),
        bound_step("minMaxScale", column=bound_ref("c:source:3", "value", 3), newColumn="scaled"),
        bound_step("denseRank", column=bound_ref("c:source:3", "value", 3), direction="asc", newColumn="ranked"),
        bound_step(
            "roundNumber",
            column=bound_ref("c:source:3", "value", 3),
            decimals=0,
            newColumn="rounded",
        ),
        bound_step("floorNumber", column=bound_ref("c:source:3", "value", 3), newColumn="floored"),
        bound_step("ceilNumber", column=bound_ref("c:source:3", "value", 3), newColumn="ceiled"),
        bound_step(
            "formatDatetime",
            column=bound_ref("c:source:5", "date", 5),
            format="%Y/%m",
            newColumn="month",
        ),
        bound_step(
            "replaceMatches",
            columns=[bound_ref("c:source:1", "text", 1), bound_ref("c:source:3", "value", 3)],
            find="-",
            replacement="+",
            matchCase=True,
            wholeCell=False,
            spelling="python",
        ),
    ]
    source_schema = engine.schema(source)
    source_columns = source_lineage(source_schema)
    group_plan = [
        bind_step(
            step(
                "groupBy",
                keys=[{"id": "c:source:0", "name": "group"}],
                aggregations=[
                    {"column": {"id": "c:source:3", "name": "value"}, "operation": "sum", "alias": "total"},
                    {"column": {"id": "c:source:4", "name": "other"}, "operation": "mean", "alias": "average"},
                    {"column": {"id": "c:source:1", "name": "text"}, "operation": "count", "alias": "texts"},
                    {"column": {"id": "c:source:2", "name": "tags"}, "operation": "nUnique", "alias": "tag_sets"},
                ],
            ),
            source_schema,
            source_columns,
        )
    ]
    example_plan = [
        bind_step(
            step(
                "byExample",
                sourceColumns=[
                    {"id": "c:source:0", "name": "group"},
                    {"id": "c:source:4", "name": "other"},
                ],
                newColumn="label",
                examples=[
                    {"inputs": ["a", 2], "output": "a-2"},
                    {"inputs": ["b", 4], "output": "b-4"},
                ],
            ),
            source_schema,
            source_columns,
        )
    ]
    expression_plan = [
        bound_step(
            "expression",
            newColumn="expression_score",
            resultType="float",
            expression={
                "kind": "case",
                "branches": [
                    {
                        "when": {
                            "kind": "condition",
                            "column": bound_ref("c:source:3", "value", 3),
                            "columnType": "float",
                            "predicate": {"kind": "predicate", "operator": "isNull"},
                        },
                        "then": {"kind": "literal", "value": 0},
                    },
                    {
                        "when": {
                            "kind": "condition",
                            "column": bound_ref("c:source:1", "text", 1),
                            "columnType": "string",
                            "predicate": {"kind": "predicate", "operator": "contains", "value": "alpha"},
                        },
                        "then": {
                            "kind": "call",
                            "function": "round",
                            "arguments": [
                                {
                                    "kind": "call",
                                    "function": "abs",
                                    "arguments": [
                                        {
                                            "kind": "column",
                                            "column": bound_ref("c:source:3", "value", 3),
                                            "columnType": "float",
                                        }
                                    ],
                                },
                                {"kind": "literal", "value": 2},
                            ],
                        },
                    },
                ],
                "otherwise": {"kind": "literal", "value": -1},
            },
        )
    ]
    pivot_plan = [
        bound_step(
            "pivotLonger",
            columns=[
                bound_ref("c:source:0", "group", 0),
                bound_ref("c:source:1", "text", 1),
            ],
            labelColumn="measure",
            valueColumn="reading",
        )
    ]
    pivot_wider_a = typed_selection_value("a", "string")
    pivot_wider_b = typed_selection_value("b", "string")
    assert pivot_wider_a is not None and pivot_wider_b is not None
    pivot_wider_plan = [
        bound_step(
            "selectColumns",
            columns=[
                bound_ref("c:source:4", "other", 4),
                bound_ref("c:source:0", "group", 0),
                bound_ref("c:source:3", "value", 3),
            ],
        ),
        bound_step(
            "pivotWider",
            namesFrom=bound_ref("c:source:0", "group", 1),
            valuesFrom=bound_ref("c:source:3", "value", 2),
            outputs=[
                {"key": pivot_wider_a, "name": "group_a_value"},
                {"key": pivot_wider_b, "name": "group_b_value"},
            ],
        ),
    ]
    custom_plan = [step("customCode", code='result = df.filter("other > 2")')]
    lookup_plan = [
        bound_step(
            "lookupColumns",
            file={"path": str(lookup), "format": "csv"},
            keys=[{"column": bound_ref("c:source:0", "group", 0), "lookupColumn": "group"}],
            columns=[{"lookupColumn": "label", "newColumn": "group_label"}],
        )
    ]

    extraction_plan = [
        step("customCode", code="result = df.project(\"*, {'value': other} AS record\")"),
        bound_step(
            "extractStructFields",
            column=bound_ref("c:record", "record", 6),
            fields=[{"field": "value", "newColumn": "selected"}],
        ),
    ]
    slice_combine_plan = [
        bound_step("sliceRows", mode="last", count=2),
        bound_step(
            "combineColumns",
            columns=[bound_ref("c:source:1", "text", 1), bound_ref("c:source:0", "group", 0)],
            delimiter="-",
            nullHandling="skipNulls",
            newColumn="text_group",
        ),
    ]
    append_plan = [
        bound_step(
            "appendFile",
            file={"path": str(lookup), "format": "csv"},
        )
    ]
    join_plan = [
        bound_step(
            "joinTables",
            joinType="left",
            file={"path": str(lookup), "format": "csv"},
            keys=[{"column": bound_ref("c:source:0", "group", 0), "rightColumn": "group"}],
            columns=[{"rightColumn": "label", "newColumn": "group_label"}],
        )
    ]
    window_plan = [
        bound_step(
            "windowFunction",
            **{"function": "rolling_sum"},
            partitionBy=[bound_ref("c:source:0", "group", 0)],
            orderBy=[{"column": bound_ref("c:source:3", "value", 3), "direction": "asc", "nulls": "last"}],
            column=bound_ref("c:source:3", "value", 3),
            window=2,
            newColumn="rolling_value",
        )
    ]
    bin_plan = [
        bound_step(
            "binColumn",
            column=bound_ref("c:source:3", "value", 3),
            method="equalWidth",
            binCount=2,
            newColumn="value_bin",
        )
    ]
    sql_query_plan = [
        bound_step(
            "sqlQuery",
            query='SELECT "group", text, value FROM df WHERE value IS NOT NULL ORDER BY value',
        )
    ]
    datetime_plan = [
        bound_step("castColumn", column=bound_ref("c:source:5", "date", 5), dtype="date"),
        bound_step("cloneColumn", column=bound_ref("c:source:5", "date", 5), newName="later_date"),
        bound_step(
            "extractDatetimePart",
            column=bound_ref("c:source:5", "date", 5),
            part="weekday",
            newColumn="weekday",
        ),
        bound_step(
            "truncateDatetime",
            column=bound_ref("c:source:5", "date", 5),
            part="month",
            newColumn="month_start",
        ),
        bound_step(
            "dateAdd",
            column=bound_ref("c:source:5", "date", 5),
            amount=2,
            unit="hour",
            newColumn="promoted_moment",
        ),
        bound_step(
            "dateDiff",
            startColumn=bound_ref("c:source:5", "date", 5),
            endColumn=bound_ref("c:step:duckdb-cloneColumn:0", "later_date", 6),
            unit="day",
            newColumn="gap",
        ),
        bound_step(
            "convertTimezone",
            column=bound_ref("c:step:duckdb-dateAdd:0", "promoted_moment", 9),
            timezone="Asia/Tokyo",
            newColumn="tokyo",
        ),
    ]
    plans = [
        extraction_plan,
        row_plan,
        column_plan,
        expression_plan,
        text_numeric_plan,
        pivot_plan,
        pivot_wider_plan,
        group_plan,
        example_plan,
        custom_plan,
        lookup_plan,
        slice_combine_plan,
        append_plan,
        join_plan,
        window_plan,
        bin_plan,
        sql_query_plan,
        datetime_plan,
    ]
    fresh_row_ids = {
        "groupBy",
        "customCode",
        "sqlQuery",
        "pivotLonger",
        "pivotWider",
        "explodeList",
        "appendFile",
        "joinTables",
    }
    covered = {operation["kind"] for plan in plans for operation in plan}
    assert covered == {item["kind"] for item in operation_catalog() if item["kind"] != "explodeList"}
    for plan in plans:
        live = source
        for operation in plan:
            live = engine.apply_transform(live, operation)
        generated = execute_generated(engine, source, plan)
        assert_same_relation(live, generated)
        identified = engine.ensure_row_ids(source, "order")
        for operation in plan:
            kind = operation["kind"]
            # New row IDs follow the output order, a sort breaks the old order, and other steps keep it.
            expected = True if kind in fresh_row_ids else False if kind == "sortRows" else identified.row_id_order
            identified = engine.ensure_row_ids(engine.apply_transform(identified, operation), operation["id"])
            assert identified.row_id_order is expected, kind
            if identified.row_id_order:
                row_ids = [row[identified.columns.index(engine._row_id_column(identified))] for row in rows(identified)]
                assert row_ids == sorted(set(row_ids)), operation["kind"]
        assert_same_relation(engine._visible_relation(identified), live)
        if plan is text_numeric_plan:
            output = records(live)
            assert output[0]["clean"] == "alpha-one"
            assert output[1]["suffix"] == "two"
            assert output[0]["group_a"] == 1
            assert output[2]["group_b"] == 1
            assert output[0]["tag_blue"] == 1
            assert output[1]["tag_red"] == 0
            assert output[0]["scaled"] == 0.0
            assert output[1]["scaled"] == 1.0
            assert output[0]["month"] == "2024/01"
        elif plan is group_plan:
            assert records(live)[0] == {"group": "a", "total": 4.0, "average": 2.5, "texts": 2, "tag_sets": 2}
    engine.close()


@pytest.mark.parametrize("reordered", [False, True])
def test_duckdb_row_id_window_steps_store_values_that_match_generated_code(reordered: bool) -> None:
    row, key, group, value, items = (
        bound_ref(f"c:source:{position}", name, position)
        for position, name in enumerate(["row", "key", "group", "value", "items"])
    )
    sort = bound_step("sortRows", rules=[{"column": row, "direction": "desc", "nulls": "last"}])
    operations = [
        *(bound_step("dropDuplicates", columns=[key, group], keep=keep) for keep in ("first", "last", "none")),
        bound_step("dropDuplicates", columns=[items], keep="last"),
        bound_step("markDuplicates", columns=[key, items], newColumn="duplicate"),
        bound_step("markDuplicates", columns=[value], newColumn="duplicate"),
        *(
            bound_step("denseRank", column=column, direction=direction, newColumn="rank")
            for column in (value, group)
            for direction in ("asc", "desc")
        ),
    ]
    engine = DuckDBEngine()
    stored: list[Path] = []
    try:
        plain = window_relation()
        source = engine.ensure_row_ids(plain, "window")
        prefix = [sort] if reordered else []
        for operation in prefix:
            plain = engine.apply_transform(plain, operation)
            source = engine.apply_transform(source, operation)
        assert source.row_id_order is not reordered
        row_ids = {row[0]: row[-1] for row in rows(source)}

        def check(plan: list[dict[str, Any]]) -> Any:
            live = source
            expected = plain
            for operation in plan:
                live = engine.apply_transform(live, operation)
                expected = engine.apply_transform(expected, operation)
            assert live.checkpoint is not None
            assert live.row_id_order is source.row_id_order
            assert [row_ids[row[0]] for row in rows(live)] == [
                row[live.columns.index(engine._row_id_column(live))] for row in rows(live)
            ]
            assert_same_relation(engine._visible_relation(live), expected)
            assert_same_relation(expected, execute_generated(engine, window_relation(), [*prefix, *plan]))
            stored.append(Path(live.checkpoint.temporary.name))
            return live

        for operation in operations:
            check([operation])
        chained = check([operations[3], operations[4], operations[6]])
        assert chained.checkpoint.parent is not None
        assert chained.checkpoint.parent.parent is not None
        stored.extend(
            Path(checkpoint.temporary.name)
            for checkpoint in (chained.checkpoint.parent, chained.checkpoint.parent.parent)
        )
    finally:
        engine.close()
    assert stored
    assert not any(path.exists() for path in stored)


@pytest.mark.parametrize("prefix_kind", ["none", "filtered", "sorted", "empty"])
def test_duckdb_row_id_pivot_longer_numbers_rows_that_match_generated_code(prefix_kind: str) -> None:
    row, key, group = (
        bound_ref(f"c:source:{position}", name, position) for position, name in enumerate(["row", "key", "group"])
    )
    prefix = {
        "none": [],
        "filtered": [bound_step("dropMissingRows", columns=[key], how="any")],
        "sorted": [bound_step("sortRows", rules=[{"column": row, "direction": "desc", "nulls": "last"}])],
        "empty": [],
    }[prefix_kind]
    pivot = bound_step("pivotLonger", columns=[group, row], labelColumn="measure", valueColumn="reading")

    def relation() -> Any:
        return window_relation().filter("false") if prefix_kind == "empty" else window_relation()

    engine = DuckDBEngine()
    try:
        plain = relation()
        source = engine.ensure_row_ids(plain, "pivot")
        for operation in prefix:
            plain = engine.apply_transform(plain, operation)
            source = engine.apply_transform(source, operation)
        pivoted = engine.apply_transform(source, pivot)
        assert (pivoted.ordinal_sql is not None) is (prefix_kind != "sorted")
        live = engine.ensure_row_ids(pivoted, "pivoted")
        assert live.row_id_order
        expected = engine.apply_transform(plain, pivot)
        assert_same_relation(engine._visible_relation(live), expected)
        assert_same_relation(expected, execute_generated(engine, relation(), [*prefix, pivot]))
        row_ids = [row[-1] for row in rows(live)]
        assert row_ids == sorted(set(row_ids))
        assert len(row_ids) == (0 if prefix_kind == "empty" else 12 if prefix_kind == "filtered" else 16)
    finally:
        engine.close()


def test_duckdb_step_counts_and_checks_skip_the_final_sort(monkeypatch: pytest.MonkeyPatch) -> None:
    row, group, value = (
        bound_ref(f"c:source:{position}", name, position) for position, name in [(0, "row"), (2, "group"), (3, "value")]
    )
    operations = [
        bound_step("sortRows", rules=[{"column": row, "direction": "desc", "nulls": "last"}]),
        bound_step("pivotLonger", columns=[group, row], labelColumn="measure", valueColumn="reading"),
        bound_step("denseRank", column=value, direction="asc", newColumn="ranked"),
    ]
    native = duckdb_runtime._execute_scalar
    queries: list[str] = []

    def record(connection: Any, source_sql: str, query: str) -> Any:
        queries.append(duckdb_runtime._compose_sql(source_sql, query))
        return native(connection, source_sql, query)

    engine = DuckDBEngine()
    try:
        source = engine.ensure_row_ids(window_relation(), "source")
        monkeypatch.setattr(duckdb_runtime, "_execute_scalar", record)
        for operation in operations:
            result = engine.ensure_row_ids(engine.apply_transform(source, operation), "result")
            assert "ORDER BY" in result.sql
            queries.clear()
            shape = engine.shape(result)
            engine.validate_transformation_result(result, operation_kind=operation["kind"])
            assert len(queries) == 2
            assert not any("ORDER BY" in query for query in queries)
            ordered = rows(result)
            assert shape["rows"] == len(ordered) == (16 if operation["kind"] == "pivotLonger" else 8)
            if operation["kind"] == "sortRows":
                assert [item[0] for item in ordered] == [8, 7, 6, 5, 4, 3, 2, 1]
    finally:
        engine.close()


def test_duckdb_grouping_treats_nan_as_missing_for_keys_and_aggregates() -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql(
        """
        SELECT * FROM (VALUES
            (NULL::DOUBLE, NULL::DOUBLE),
            ('NaN'::DOUBLE, 'NaN'::DOUBLE),
            (1.0, 2.0),
            (NULL::DOUBLE, NULL::DOUBLE),
            ('NaN'::DOUBLE, 'NaN'::DOUBLE),
            (1.0, 3.0)
        ) AS source("key", "value")
        """
    )
    value = bound_ref("c:source:1", "value", 1)
    operation = bound_step(
        "groupBy",
        keys=[bound_ref("c:source:0", "key", 0)],
        aggregations=[
            {"column": value, "operation": "sum", "alias": "total"},
            {"column": value, "operation": "mean", "alias": "average"},
            {"column": value, "operation": "min", "alias": "minimum"},
            {"column": value, "operation": "max", "alias": "maximum"},
            {"column": value, "operation": "median", "alias": "middle"},
            {"column": value, "operation": "count", "alias": "count"},
            {"column": value, "operation": "nUnique", "alias": "unique"},
            {"column": value, "operation": "first", "alias": "first"},
            {"column": value, "operation": "last", "alias": "last"},
        ],
    )

    try:
        transformed = engine.apply_transform(frame, operation)
        generated = execute_generated(engine, frame, [operation])

        assert records(transformed) == [
            {
                "key": None,
                "total": 0.0,
                "average": None,
                "minimum": None,
                "maximum": None,
                "middle": None,
                "count": 0,
                "unique": 0,
                "first": None,
                "last": None,
            },
            {
                "key": 1.0,
                "total": 5.0,
                "average": 2.5,
                "minimum": 2.0,
                "maximum": 3.0,
                "middle": 2.5,
                "count": 2,
                "unique": 2,
                "first": 2.0,
                "last": 3.0,
            },
        ]
        assert_same_relation(transformed, generated)
    finally:
        engine.close()


def test_duckdb_decimal_median_is_a_portable_float_and_matches_generated_code() -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql(
        "SELECT * FROM (VALUES "
        "('a', 1.10::DECIMAL(10, 2)), "
        "('a', 2.20::DECIMAL(10, 2)), "
        "('b', NULL::DECIMAL(10, 2))) AS source(\"group\", value)"
    )
    operation = bound_step(
        "groupBy",
        keys=[bound_ref("c:source:0", "group", 0)],
        aggregations=[
            {
                "column": bound_ref("c:source:1", "value", 1),
                "operation": "median",
                "alias": "middle",
            }
        ],
    )

    try:
        transformed = engine.apply_transform(frame, operation)
        generated = execute_generated(engine, frame, [operation])

        assert records(transformed) == [
            {"group": "a", "middle": pytest.approx(1.65)},
            {"group": "b", "middle": None},
        ]
        assert str(transformed.types[1]) == "DOUBLE"
        assert_same_relation(transformed, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("raw_type", ["FLOAT", "DOUBLE"])
@pytest.mark.parametrize(
    ("keep", "expected_positions"),
    [
        ("first", [10, 9, 8, 6, 4, 3, 1]),
        ("last", [10, 9, 7, 5, 4, 2, 0]),
        ("none", [10, 9, 4]),
    ],
)
def test_duckdb_duplicates_preserve_original_float_bits(
    raw_type: str, keep: str, expected_positions: list[int]
) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(
        f"SELECT * FROM (VALUES (-0.0::{raw_type}, 'a', 0), (0.0::{raw_type}, 'a', 1), "
        f"(0.0::{raw_type}, 'b', 2), (-0.0::{raw_type}, 'b', 3), (-0.0::{raw_type}, 'unique', 4), "
        f"('NaN'::{raw_type}, 'nan', 5), ('NaN'::{raw_type}, 'nan', 6), "
        f"(NULL::{raw_type}, 'null', 7), (NULL::{raw_type}, 'null', 8), "
        f"('Infinity'::{raw_type}, 'infinity', 9), ('-Infinity'::{raw_type}, 'infinity', 10)) "
        'AS source("key""quoted", category, __ow_dupe_order)'
    ).order('"__ow_dupe_order" DESC')
    before = source.fetchall()
    original_by_position = {row[2]: row for row in before}
    operation = bound_step(
        "dropDuplicates",
        columns=[bound_ref("c:source:0", 'key"quoted', 0), bound_ref("c:source:1", "category", 1)],
        keep=keep,
    )
    try:
        for result in (engine.apply_transform(source, operation), execute_generated(engine, source, [operation])):
            actual = rows(result)
            assert [row[2] for row in actual] == expected_positions
            assert list(result.columns) == list(source.columns)
            assert list(map(str, result.types)) == list(map(str, source.types))
            for row in actual:
                expected = original_by_position[row[2]]
                assert row[1:] == expected[1:]
                assert (row[0].hex() if isinstance(row[0], float) else row[0]) == (
                    expected[0].hex() if isinstance(expected[0], float) else expected[0]
                )
        empty = source.limit(0)
        empty_live = engine.apply_transform(empty, operation)
        empty_generated = execute_generated(engine, empty, [operation])
        assert rows(empty_live) == rows(empty_generated) == []
        assert list(map(str, empty_live.types)) == list(map(str, source.types))
        assert list(map(str, empty_generated.types)) == list(map(str, source.types))
        assert repr(source.fetchall()) == repr(before)
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("kind", "keep", "key", "occupied_ordinal"),
    [
        ("dropDuplicates", "first", "missing", False),
        ("dropDuplicates", "first", "__ow_dupe_order", False),
        ("dropDuplicates", "last", "__OW_DUPE_ORDER", False),
        ("dropDuplicates", "none", "__ow_dupe_order_1", True),
        ("markDuplicates", None, "missing", False),
        ("markDuplicates", None, "__ow_dupe_order", False),
        ("markDuplicates", None, "__OW_DUPE_ORDER_1", True),
    ],
)
def test_duckdb_generated_duplicates_do_not_invent_missing_selected_keys(
    kind: str, keep: str | None, key: str, occupied_ordinal: bool
) -> None:
    engine = DuckDBEngine()
    extra = ', 77 AS "__ow_dupe_order"' if occupied_ordinal else ""
    try:
        with duckdb.connect(config={"python_enable_replacements": False}) as connection:
            source = connection.sql(f'SELECT *{extra} FROM (VALUES (5, 20), (5, 10), (7, 30)) input("{key}", payload)')
            before = source.fetchall()
            schema = engine.schema(source)
            lineage = source_lineage(schema)
            public = step(
                kind,
                columns=[lineage[0]],
                **({"keep": keep} if kind == "dropDuplicates" else {"newColumn": "duplicate"}),
            )
            operation = bind_step(public, schema, lineage)
            namespace: dict[str, Any] = {}
            exec(compile(engine.compile_plan([operation]), "<generated-duplicate-keys>", "exec"), namespace)
            generated = namespace["clean_data"](source)
            expected = (
                [before[index] for index in {"first": [0, 2], "last": [1, 2], "none": [2]}[str(keep)]]
                if kind == "dropDuplicates"
                else [(*row, flag) for row, flag in zip(before, [True, True, False], strict=True)]
            )
            assert generated.fetchall() == expected
            assert generated.columns == [*source.columns, *(["duplicate"] if kind == "markDuplicates" else [])]
            assert list(map(str, generated.types)) == [
                *map(str, source.types),
                *(["BOOLEAN"] if kind == "markDuplicates" else []),
            ]
            rebound = connection.sql(f"SELECT *{extra} FROM (VALUES (20), (10), (30)) input(payload)")
            rebound_before = rebound.fetchall()
            with pytest.raises(duckdb.BinderException, match="Referenced column"):
                namespace["clean_data"](rebound)
            assert rebound.fetchall() == rebound_before
            assert source.fetchall() == before
    finally:
        engine.close()


@pytest.mark.parametrize("container", ["list", "struct"])
@pytest.mark.parametrize(
    ("keep", "expected_positions"),
    [("first", [0, 2, 3, 5, 7, 9, 10]), ("last", [1, 2, 4, 6, 8, 9, 10]), ("none", [2, 9, 10])],
)
def test_duckdb_duplicates_preserve_selected_nested_values(
    container: str, keep: str, expected_positions: list[int]
) -> None:
    engine = DuckDBEngine()
    expression = "[value]" if container == "list" else "{'item': value}"
    source = duckdb.sql(
        f"SELECT CASE WHEN seq IN (3, 4) THEN NULL ELSE {expression} END AS key, "
        "seq AS __ow_dupe_rank, -0.0::DOUBLE AS __ow_dupe_count FROM (VALUES "
        "(-0.0::DOUBLE, 0), (0.0::DOUBLE, 1), (1.0::DOUBLE, 2), (NULL::DOUBLE, 3), "
        "(NULL::DOUBLE, 4), (NULL::DOUBLE, 5), (NULL::DOUBLE, 6), ('NaN'::DOUBLE, 7), "
        "('NaN'::DOUBLE, 8), ('Infinity'::DOUBLE, 9), ('-Infinity'::DOUBLE, 10)) AS source(value, seq)"
    )
    before = source.fetchall()
    operation = bound_step("dropDuplicates", columns=[bound_ref("c:source:0", "key", 0)], keep=keep)
    try:
        for result in (engine.apply_transform(source, operation), execute_generated(engine, source, [operation])):
            actual = rows(result)
            assert [row[1] for row in actual] == expected_positions
            assert list(result.columns) == list(source.columns)
            assert list(map(str, result.types)) == list(map(str, source.types))
            for row in actual:
                expected = before[row[1]]
                assert repr(row[0]) == repr(expected[0])
                assert row[2].hex() == expected[2].hex()
        assert repr(source.fetchall()) == repr(before)
    finally:
        engine.close()


@pytest.mark.parametrize("column,extra_label", [("label", False), ("Label", False), ("tags", True), ("tags", False)])
@pytest.mark.parametrize("drop_original", [False, True])
@pytest.mark.parametrize("generated", [False, True], ids=["live", "generated"])
def test_duckdb_multi_label_discovery_uses_unnested_labels(
    column: str, extra_label: bool, drop_original: bool, generated: bool
) -> None:
    engine = DuckDBEngine()
    connection = duckdb.connect()
    query = (
        f'SELECT labels AS "{column}", pos'
        + (", pos + 10 AS label" if extra_label else "")
        + " FROM (VALUES ('b|a', 0), ('b', 1), (NULL, 2), ('', 3), ('a|a', 4)) source(labels, pos)"
    )
    live_source = duckdb.sql(query)
    connection.execute("CREATE TABLE owned_source AS " + query)
    private_source = connection.table("owned_source")
    source = private_source if generated else live_source
    before = (source.sql_query(), source.columns, source.types, source.fetchall())
    try:
        operation = bind_step(
            step(
                "multiLabelBinarize",
                column={"id": "c:source:0", "name": column},
                delimiter="|",
                prefix="tag_",
                dropOriginal=drop_original,
            ),
            engine.schema(source),
            source_lineage(engine.schema(source)),
        )
        base_columns = [name for name in source.columns if not drop_original or name != column]
        base_types = [dtype for name, dtype in zip(source.columns, source.types, strict=True) if name in base_columns]
        flags = [(1, 1), (0, 1), (0, 0), (0, 0), (1, 0)]
        for frame, expected_flags in ((source, flags), (source.limit(0), [])):
            result = (
                execute_generated(engine, frame, [operation]) if generated else engine.apply_transform(frame, operation)
            )
            expected_columns = base_columns + (["tag_a", "tag_b"] if expected_flags else [])
            expected_types = base_types + ([TINYINT] * 2 if expected_flags else [])
            expected_rows = [
                tuple(value for name, value in zip(source.columns, row, strict=True) if name in base_columns) + flag
                for row, flag in zip(frame.fetchall(), expected_flags, strict=True)
            ]
            assert result.columns == expected_columns
            assert result.types == expected_types
            assert rows(result) == expected_rows
            if generated:
                assert result.aggregate("count(*), (SELECT count(*) FROM owned_source)").fetchall() == [
                    (
                        len(expected_flags),
                        5,
                    )
                ]
        assert (source.sql_query(), source.columns, source.types, source.fetchall()) == before
        assert private_source.fetchall() == live_source.fetchall()
        assert connection.sql("SHOW TABLES").fetchall() == [("owned_source",)]
    finally:
        engine.close()
        connection.close()


@pytest.mark.parametrize(
    ("value", "format", "expected", "replace"),
    [
        ("make_timestamp_ns(1704161045123456789)", "%Y-%m-%d %H:%M:%S.%n", "2024-01-02 02:04:05.123456789", False),
        ("make_timestamp_ns(-1)", "%Y-%m-%d", "1969-12-31", True),
        ("TIMESTAMP_S '2024-01-02 03:04:05'", "%S.%n", "05.000000000", False),
        ("TIMESTAMP_MS '2024-01-02 03:04:05.123'", "%S.%n", "05.123000000", False),
        ("TIMESTAMP '2024-01-02 03:04:05.123456'", "%S.%f", "05.123456", False),
        ("DATE '2024-01-02'", "%Y-%m-%d", "2024-01-02", False),
        ("DATE '500000-01-02'", "%Y-%m-%d", "500000-01-02", False),
        ("'infinity'::TIMESTAMP_NS", "%Y-%m-%d", "infinity", False),
        ("'-infinity'::TIMESTAMP_NS", "%Y-%m-%d", "-infinity", False),
        ("'2024-01-02 03:04:05.123456'", "%S.%f", "05.123456", False),
        ("'invalid'", "%Y-%m-%d", None, False),
    ],
    ids=[
        "nanoseconds",
        "negative-day",
        "seconds",
        "milliseconds",
        "microseconds",
        "date",
        "wide-date",
        "infinity",
        "negative-infinity",
        "text",
        "invalid-text",
    ],
)
def test_duckdb_format_datetime_retains_native_values(
    value: str, format: str, expected: str | None, replace: bool
) -> None:
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        source = connection.sql(f'SELECT {value} AS "when\'s value", 0 AS row UNION ALL SELECT NULL, 1')
        before = source.project('CAST("when\'s value" AS VARCHAR), row').fetchall()
        source_types = list(source.types)
        target = "when's value" if replace else "formatted's value"
        operation = bound_step(
            "formatDatetime",
            column=bound_ref("c:source:0", "when's value", 0),
            format=format,
            **({} if replace else {"newColumn": target}),
        )
        for result in (engine.apply_transform(source, operation), execute_generated(engine, source, [operation])):
            assert [record[target] for record in records(result)] == [expected, None]
            assert [record["row"] for record in records(result)] == [0, 1]
            assert list(result.columns) == ["when's value", "row", *([] if replace else [target])]
            assert str(result.types[0 if replace else 2]) == "VARCHAR"
        assert source.project('CAST("when\'s value" AS VARCHAR), row').fetchall() == before
        assert list(source.types) == source_types
    engine.close()


@pytest.mark.parametrize("generated", [False, True], ids=["live-owner", "generated"])
def test_duckdb_date_cast_preserves_nanosecond_calendar_boundaries(generated: bool) -> None:
    cases = [
        ("make_timestamp_ns(-9223372036854775000)", "1677-09-21"),
        ("make_timestamp_ns(-9223372036854774999)", "1677-09-21"),
        ("make_timestamp_ns(-86400000000001)", "1969-12-30"),
        ("make_timestamp_ns(-86400000000000)", "1969-12-31"),
        ("make_timestamp_ns(-86399999999999)", "1969-12-31"),
        ("make_timestamp_ns(-1000)", "1969-12-31"),
        ("make_timestamp_ns(-999)", "1969-12-31"),
        ("make_timestamp_ns(-1)", "1969-12-31"),
        ("make_timestamp_ns(0)", "1970-01-01"),
        ("make_timestamp_ns(1)", "1970-01-01"),
        ("make_timestamp_ns(9223372036854775806)", "2262-04-11"),
        ("'-infinity'::TIMESTAMP_NS", "-infinity"),
        ("'infinity'::TIMESTAMP_NS", "infinity"),
        ("NULL::TIMESTAMP_NS", None),
    ]
    values = ", ".join(f"({expression}, {index})" for index, (expression, _) in enumerate(cases))
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        try:
            original = connection.sql(f'SELECT * FROM (VALUES {values}) source("when\'s value", kept)')
            source_projection = (
                'system.main.epoch_ns("when\'s value"), '
                "\"when's value\" = '-infinity'::TIMESTAMP_NS, "
                "\"when's value\" = 'infinity'::TIMESTAMP_NS, kept"
            )
            for source in (original, original.filter('"when\'s value" IS NULL'), original.limit(0)):
                before = source.project(source_projection).fetchall()
                identity = (source.sql_query(), source.columns, source.types)
                frame = engine.normalize_notebook_relation(source)
                schema = engine.schema(frame)
                lineage = source_lineage(schema)
                operation = bind_step(step("castColumn", column=lineage[0], dtype="date"), schema, lineage)
                result = (
                    execute_generated(engine, source, [operation])
                    if generated
                    else engine.apply_transform(frame, operation)
                )
                actual = (
                    result.project('CAST("when\'s value" AS VARCHAR), kept').fetchall()
                    if generated
                    else engine._terminal_rows(result, 'SELECT CAST("when\'s value" AS VARCHAR), kept FROM ow')
                )
                assert actual == [(cases[row[-1]][1], row[-1]) for row in before]
                assert result.columns == source.columns
                assert [str(dtype) for dtype in result.types] == ["DATE", "INTEGER"]
                assert derive_lineage(lineage, engine.schema(result), operation) == lineage
                assert source.project(source_projection).fetchall() == before
                assert (source.sql_query(), source.columns, source.types) == identity
        finally:
            engine.close()


def test_duckdb_date_cast_reuses_current_types_and_ignores_caller_epoch_macros() -> None:
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        try:
            connection.execute("SET TimeZone = 'America/New_York'")
            column = bound_ref("c:source:0", "value", 0)
            operation = bound_step("castColumn", column=column, dtype="date")
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([operation]), namespace)
            connection.execute("CREATE MACRO epoch_ns(value) AS 0")
            connection.execute("CREATE MACRO isfinite(value) AS FALSE")
            cases = [
                ("system.main.make_timestamp_ns(-1)", "1969-12-31"),
                ("TIMESTAMP '1969-12-31 23:59:59.999999'", "1969-12-31"),
                ("TIMESTAMPTZ '2024-01-01 00:30:00+00'", "2023-12-31"),
                ("DATE '2500-01-01'", "2500-01-01"),
                ("'2024-02-29'::VARCHAR", "2024-02-29"),
                ("'invalid'::VARCHAR", None),
            ]
            for expression, expected in cases:
                source = connection.sql(f"SELECT {expression} AS value, 7 AS kept")
                before = (source.sql_query(), source.columns, source.types, source.fetchall())
                live = engine.apply_transform(engine.normalize_notebook_relation(source), operation)
                generated = namespace["clean_data"](source)
                for is_generated, result in ((False, live), (True, generated)):
                    actual = (
                        result.project("CAST(value AS VARCHAR), kept").fetchall()
                        if is_generated
                        else engine._terminal_rows(result, "SELECT CAST(value AS VARCHAR), kept FROM ow")
                    )
                    assert actual == [(expected, 7)]
                    assert result.columns == ["value", "kept"]
                    assert [str(dtype) for dtype in result.types] == ["DATE", "INTEGER"]
                assert (source.sql_query(), source.columns, source.types, source.fetchall()) == before
                if str(source.types[0]) == "TIMESTAMP_NS":
                    assert source.project("system.main.epoch_ns(value)").fetchall() == [(-1,)]
            assert connection.sql("SELECT epoch_ns(NULL), isfinite(NULL)").fetchall() == [(0, False)]
            assert connection.sql("SELECT current_setting('TimeZone')").fetchall() == [("America/New_York",)]
        finally:
            engine.close()


@pytest.mark.parametrize("zone", ["UTC", "America/New_York"])
def test_duckdb_format_datetime_retains_the_native_connection_timezone(zone: str) -> None:
    engine = DuckDBEngine()
    sql = "SELECT TIMESTAMPTZ '2024-01-02 03:04:05.123456+01' AS value UNION ALL SELECT NULL"
    format = "%Y-%m-%d %H:%M:%S.%f %z %Z"
    operation = bound_step(
        "formatDatetime", column=bound_ref("c:source:0", "value", 0), format=format, newColumn="formatted"
    )
    live = engine.apply_transform(engine._relation_from_sql(sql), operation)
    assert engine._terminal_rows(live, "SELECT formatted FROM ow") == [
        ("2024-01-02 02:04:05.123456 +00 UTC",),
        (None,),
    ]
    with duckdb_runtime._connect() as connection:
        connection.execute(f"SET TimeZone = '{zone}'")
        source = connection.sql(sql)
        before = source.project("epoch_us(value)").fetchall()
        expected = source.project(f"strftime(value, '{format}')").fetchall()
        generated = execute_generated(engine, source, [operation])
        assert generated.project("formatted").fetchall() == expected
        assert generated.project("epoch_us(value)").fetchall() == before
        assert source.project("epoch_us(value)").fetchall() == before
        assert connection.sql("SELECT current_setting('TimeZone')").fetchall() == [(zone,)]
    engine.close()


@pytest.mark.parametrize("generated", [False, True], ids=["live-owner", "generated"])
def test_duckdb_format_datetime_precision_ignores_caller_epoch_macro(generated: bool) -> None:
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        try:
            source = connection.sql(
                "SELECT make_timestamp_ns(tick) AS value FROM "
                "(VALUES (1704161045123456789::BIGINT), (-1::BIGINT), (NULL::BIGINT)) input(tick)"
            )
            before = (source.sql_query(), source.columns, source.types)
            ticks = [(1704161045123456789,), (-1,), (None,)]
            connection.execute("CREATE MACRO epoch_ns(value) AS 0")
            operation = bound_step(
                "formatDatetime",
                column=bound_ref("c:source:0", "value", 0),
                format="%Y-%m-%dT%H:%M:%S.%n",
                newColumn="formatted",
            )
            if generated:
                result = execute_generated(engine, source, [operation])
                actual = result.project("formatted").fetchall()
            else:
                result = engine.apply_transform(engine.normalize_notebook_relation(source), operation)
                actual = engine._terminal_rows(result, "SELECT formatted FROM ow")
            assert actual == [("2024-01-02T02:04:05.123456789",), ("1969-12-31T23:59:59.999999999",), (None,)]
            assert result.columns == ["value", "formatted"]
            assert [str(dtype) for dtype in result.types] == ["TIMESTAMP_NS", "VARCHAR"]
            assert source.project("system.main.epoch_ns(value)").fetchall() == ticks
            assert (source.sql_query(), source.columns, source.types) == before
            assert connection.sql("SELECT epoch_ns(NULL)").fetchall() == [(0,)]
        finally:
            engine.close()


@pytest.mark.parametrize("empty", [False, True], ids=["all-null", "empty"])
def test_duckdb_format_datetime_keeps_nulls_and_native_refusals(empty: bool) -> None:
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        source = connection.sql(
            "SELECT NULL::TIMESTAMP_NS AS value, 'kept' AS kept" + (" WHERE FALSE" if empty else "")
        )
        before = source.fetchall()
        operation = bound_step(
            "formatDatetime", column=bound_ref("c:source:0", "value", 0), format="%Y-%m-%d", newColumn="formatted"
        )
        for result in (engine.apply_transform(source, operation), execute_generated(engine, source, [operation])):
            assert rows(result) == ([] if empty else [(None, "kept", None)])
            assert str(result.types[-1]) == "VARCHAR"
        invalid = {**operation, "params": {**operation["params"], "format": "%Q"}}
        for execute in (
            lambda: engine.apply_transform(source, invalid),
            lambda: execute_generated(engine, source, [invalid]),
        ):
            with pytest.raises((EngineError, duckdb.Error), match="Unrecognized format"):
                execute()
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        with pytest.raises(ValueError, match="collides"):
            bind_step(step("formatDatetime", column=lineage[0], format="%Y", newColumn="kept"), schema, lineage)
        assert source.fetchall() == before
    engine.close()


def test_duckdb_format_datetime_generated_code_uses_the_current_input_type() -> None:
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        source = connection.sql("SELECT make_timestamp_ns(1704161045123456789) AS value")
        before = source.project("epoch_ns(value)").fetchall()
        column = bound_ref("c:source:0", "value", 0)
        cast = bound_step("castColumn", column=column, dtype="string")
        format = bound_step("formatDatetime", column=column, format="%S.%n", newColumn="formatted")
        generated = execute_generated(engine, source, [cast, format])
        live = engine.apply_transform(engine.apply_transform(source, cast), format)
        assert rows(generated) == rows(live) == [("2024-01-02 02:04:05.123456789", "05.123456000")]
        namespace: dict[str, Any] = {}
        exec(engine.compile_plan([format]), namespace)
        assert namespace["clean_data"](source).project("formatted").fetchall() == [("05.123456789",)]
        changed_caller = source.project("CAST(value AS VARCHAR) AS value")
        assert namespace["clean_data"](changed_caller).project("formatted").fetchall() == [("05.123456000",)]
        assert source.project("epoch_ns(value)").fetchall() == before
    engine.close()


def test_duckdb_format_datetime_file_session_preserves_source_and_generated_result(tmp_path: Path) -> None:
    path = tmp_path / "timestamps.parquet"
    with duckdb_runtime._connect() as connection:
        source = connection.sql(
            "SELECT make_timestamp_ns(tick) AS value, row FROM "
            "(VALUES (1704161045123456789::BIGINT, 0), (-1::BIGINT, 1), (NULL::BIGINT, 2)) source(tick, row)"
        )
        source.write_parquet(str(path))
    contents, before = path.read_bytes(), path.stat()
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session(
            {"kind": "file", "label": path.name, "path": str(path)}, backend="duckdb", mode="editing"
        )
        metadata = opened["metadata"]
        session_id = metadata["sessionId"]
        reference = {key: metadata["schema"][0][key] for key in ("id", "name")}
        preview = manager.preview_step(
            session_id,
            0,
            step("formatDatetime", column=reference, format="%Y-%m-%d %H:%M:%S.%n", newColumn="formatted"),
            0,
            3,
        )
        expected = ["2024-01-02 02:04:05.123456789", "1969-12-31 23:59:59.999999999", None]
        assert [row["values"][-1]["raw"] for row in preview["page"]["rows"]] == expected
        applied = manager.apply_draft(session_id, preview["revision"], 0, 3)
        assert [row["values"][-1]["raw"] for row in applied["page"]["rows"]] == expected
        namespace: dict[str, Any] = {}
        exec(applied["code"], namespace)
        with duckdb_runtime._connect() as connection:
            source = connection.read_parquet(str(path))
            ticks = [(1704161045123456789, 0), (-1, 1), (None, 2)]
            generated = namespace["clean_data"](source)
            assert generated.project("formatted").fetchall() == [(value,) for value in expected]
            assert generated.project("epoch_ns(value), row").fetchall() == ticks
            assert source.project("epoch_ns(value), row").fetchall() == ticks
        session = manager.sessions[session_id]
        assert isinstance(session.engine, DuckDBEngine)
        assert session.engine._terminal_rows(session.original, "SELECT epoch_ns(value), row FROM ow") == ticks
    finally:
        manager.close_all()
    assert manager.sessions == {}
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) == (
        before.st_dev,
        before.st_ino,
        before.st_size,
        before.st_mtime_ns,
    )


@pytest.mark.parametrize("aligned", [True, False], ids=["aligned", "finer-refusal"])
def test_duckdb_format_datetime_lower_endpoint_preserves_or_refuses(tmp_path: Path, aligned: bool) -> None:
    tick = -9223372036854775000 if aligned else -9223372036854774999
    path = tmp_path / "endpoint.parquet"
    with duckdb_runtime._connect() as connection:
        connection.sql(f"SELECT make_timestamp_ns({tick}) AS value UNION ALL SELECT NULL").write_parquet(str(path))
    contents, before = path.read_bytes(), path.stat()
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    try:
        opened = manager.open_session(
            {"kind": "file", "label": path.name, "path": str(path)}, backend="duckdb", mode="editing"
        )
        session_id = opened["metadata"]["sessionId"]
        session = manager.sessions[session_id]
        original, committed = session.original, session.committed
        operation = step(
            "formatDatetime",
            column={"id": "c:source:0", "name": "value"},
            format="%Y-%m-%dT%H:%M:%S.%n",
            newColumn="formatted",
        )
        supports_finer_lower_bound = tuple(int(part) for part in duckdb.__version__.split(".")[:2]) >= (2, 0)
        if aligned or supports_finer_lower_bound:
            expected_text = "1677-09-21T00:12:43.145225000" if aligned else "1677-09-21T00:12:43.145225001"
            preview = manager.preview_step(session_id, 0, operation, 0, 2)
            applied = manager.apply_draft(session_id, preview["revision"], 0, 2)
            assert [row["values"][-1]["raw"] for row in applied["page"]["rows"]] == [
                expected_text,
                None,
            ]
        else:
            with pytest.raises(EngineError, match="Date out of range"):
                manager.preview_step(session_id, 0, operation, 0, 2)
            assert session.revision == 0
            assert session.plan == []
            assert session.draft_step is None
            assert session.draft_frame is None
            assert session.committed is committed
        assert session.original is original
        assert isinstance(session.engine, DuckDBEngine)
        assert session.engine._terminal_rows(original, "SELECT epoch_ns(value) FROM ow") == [(tick,), (None,)]
        bound = bind_step(operation, session.source_schema, source_lineage(session.source_schema))
        with duckdb_runtime._connect() as connection:
            source = connection.read_parquet(str(path))
            if aligned or supports_finer_lower_bound:
                expected_text = "1677-09-21T00:12:43.145225000" if aligned else "1677-09-21T00:12:43.145225001"
                generated = execute_generated(session.engine, source, [bound])
                assert generated.project("formatted").fetchall() == [(expected_text,), (None,)]
            else:
                with pytest.raises((EngineError, duckdb.Error), match="Date out of range"):
                    execute_generated(session.engine, source, [bound]).project("formatted").fetchall()
            assert source.project("epoch_ns(value)").fetchall() == [(tick,), (None,)]
    finally:
        manager.close_all()
    assert manager.sessions == {}
    after = path.stat()
    assert path.read_bytes() == contents
    assert (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) == (
        before.st_dev,
        before.st_ino,
        before.st_size,
        before.st_mtime_ns,
    )


def test_duckdb_missing_modes_encoders_collisions_and_custom_failures() -> None:
    engine = DuckDBEngine()
    missing = duckdb.sql(
        "SELECT * FROM (VALUES (1.0, NULL), (NULL, 2.0), (NULL, NULL), "
        "(CAST('NaN' AS DOUBLE), 3.0), (4.0, 4.0)) AS source(left_value, right_value)"
    )
    missing_columns = [
        bound_ref("c:source:0", "left_value", 0),
        bound_ref("c:source:1", "right_value", 1),
    ]
    drop_any = bound_step("dropMissingRows", columns=missing_columns, how="any")
    drop_all = bound_step("dropMissingRows", columns=missing_columns, how="all")
    assert len(rows(engine.apply_transform(missing, drop_any))) == 1
    assert len(rows(engine.apply_transform(missing, drop_all))) == 4
    assert_same_relation(engine.apply_transform(missing, drop_any), execute_generated(engine, missing, [drop_any]))
    drop_all_columns = bound_step("dropMissingRows", columns=[], how="any")
    assert len(rows(engine.apply_transform(missing, drop_all_columns))) == 1
    assert_same_relation(
        engine.apply_transform(missing, drop_all_columns),
        execute_generated(engine, missing, [drop_all_columns]),
    )

    duplicate = duckdb.sql(
        "SELECT * FROM (VALUES ('a', 1.0), ('a', 1.0), ('b', NULL), ('b', NULL), ('c', 3.0)) AS source(key, value)"
    )
    duplicate_columns = [
        bound_ref("c:source:0", "key", 0),
        bound_ref("c:source:1", "value", 1),
    ]
    keep_last = bound_step("dropDuplicates", columns=duplicate_columns, keep="last")
    keep_none = bound_step("dropDuplicates", columns=duplicate_columns, keep="none")
    assert [row[0] for row in rows(engine.apply_transform(duplicate, keep_last))] == ["a", "b", "c"]
    assert [row[0] for row in rows(engine.apply_transform(duplicate, keep_none))] == ["c"]
    keep_all = bound_step("dropDuplicates", keep="first")
    assert [row[0] for row in rows(engine.apply_transform(duplicate, keep_all))] == ["a", "b", "c"]
    assert_same_relation(
        engine.apply_transform(duplicate, keep_all),
        execute_generated(engine, duplicate, [keep_all]),
    )

    collision = duckdb.sql("SELECT 'a' AS group_name, 7 AS group_name_a")
    operation = bound_step(
        "oneHotEncode",
        columns=[bound_ref("c:source:0", "group_name", 0)],
        prefixSeparator="_",
        dropOriginal=False,
    )
    with pytest.raises(EngineError, match="duplicate column names: group_name_a"):
        engine.apply_transform(collision, operation)
    with pytest.raises(ValueError, match="duplicate column names: group_name_a"):
        execute_generated(engine, collision, [operation])

    private_output = duckdb.sql("SELECT 'open_wrangler_internal_row_id_forged' AS tags, 1 AS keep")
    private_operation = bound_step(
        "multiLabelBinarize",
        column=bound_ref("c:source:0", "tags", 0),
        delimiter="|",
        prefix="__",
        dropOriginal=False,
    )
    with pytest.raises(EngineError, match="reserved private row-identity column"):
        engine.apply_transform(private_output, private_operation)
    with pytest.raises(ValueError, match="reserved private row-identity column"):
        execute_generated(engine, private_output, [private_operation])

    scalar_categories = duckdb.sql(
        """
        SELECT * FROM (VALUES
            (CAST(1.0 AS DOUBLE), TRUE, DATE '2024-01-02'),
            (CAST('NaN' AS DOUBLE), FALSE, DATE '2024-01-03'),
            (CAST(NULL AS DOUBLE), NULL, NULL)
        ) AS source(value, flag, day)
        """
    )
    scalar_operation = bound_step(
        "oneHotEncode",
        columns=[
            bound_ref("c:source:0", "value", 0),
            bound_ref("c:source:1", "flag", 1),
            bound_ref("c:source:2", "day", 2),
        ],
        dropOriginal=False,
    )
    scalar_result = engine.apply_transform(scalar_categories, scalar_operation)
    assert list(scalar_result.columns) == [
        "value",
        "flag",
        "day",
        "day_2024-01-02",
        "day_2024-01-03",
        "flag_False",
        "flag_True",
        "value_1.0",
    ]
    assert_same_relation(scalar_result, execute_generated(engine, scalar_categories, [scalar_operation]))

    padded = "\t\n\r\v\f\u00a0\u2003X\t\n\r\v\f\u00a0\u2003"
    whitespace = duckdb.sql(f"SELECT '{padded}' AS text")
    strip_operation = bound_step(
        "stripText",
        column=bound_ref("c:source:0", "text", 0),
        newColumn="clean",
    )
    stripped = engine.apply_transform(whitespace, strip_operation)
    assert records(stripped)[0]["clean"] == "X"
    assert_same_relation(stripped, execute_generated(engine, whitespace, [strip_operation]))

    with pytest.raises(EngineError, match="Custom DuckDB code failed: boom"):
        engine.apply_transform(source_relation(), step("customCode", code="raise ValueError('boom')"))
    with pytest.raises(EngineError, match="must assign a DuckDBPyRelation"):
        engine.apply_transform(source_relation(), step("customCode", code="result = 42"))
    engine.close()


@pytest.mark.parametrize("kind", ["floorNumber", "ceilNumber"])
@pytest.mark.parametrize("replace", [False, True])
@pytest.mark.parametrize("dtype,value", [("BIGINT", 2**53 + 1), ("UBIGINT", 2**64 - 1), ("HUGEINT", 2**100 + 1)])
def test_duckdb_floor_ceil_preserve_exact_integers(kind: str, replace: bool, dtype: str, value: int) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(f"SELECT * FROM (VALUES ({value}::{dtype}, 1), (NULL::{dtype}, 2)) source(value, kept)")
    try:
        native = engine.normalize_notebook_relation(source)
        schema = engine.schema(native)
        lineage = source_lineage(schema)
        operation = bind_step(
            step(kind, column=lineage[0], **({} if replace else {"newColumn": "integral"})), schema, lineage
        )
        live = engine.apply_transform(native, operation)
        generated = execute_generated(engine, source, [operation])
        expected = [(value, 1), (None, 2)] if replace else [(value, 1, value), (None, 2, None)]
        assert engine._terminal_rows(live, "SELECT * FROM ow") == expected
        assert generated.fetchall() == expected
        assert str(live.types[0 if replace else -1]) == dtype
        assert str(generated.types[0 if replace else -1]) == dtype
        assert source.fetchall() == [(value, 1), (None, 2)]
    finally:
        engine.close()


@pytest.mark.parametrize("kind,expected", [("floorNumber", [1, 0, -2, -1, None]), ("ceilNumber", [2, 1, -1, 0, None])])
def test_duckdb_floor_ceil_keep_decimal_offsets(kind: str, expected: list[int | None]) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(
        "SELECT v::DECIMAL(38,28) AS value FROM (VALUES ('1.0000000000000000000000000001'), "
        "('0.9999999999999999999999999999'), ('-1.0000000000000000000000000001'), "
        "('-0.9999999999999999999999999999'), (NULL)) source(v)"
    )
    before = source.fetchall()
    try:
        native = engine.normalize_notebook_relation(source)
        schema = engine.schema(native)
        lineage = source_lineage(schema)
        operation = bind_step(step(kind, column=lineage[0], newColumn="integral"), schema, lineage)
        live = engine.apply_transform(native, operation)
        generated = execute_generated(engine, source, [operation])
        assert [row[-1] for row in engine._terminal_rows(live, "SELECT * FROM ow")] == expected
        assert [row[-1] for row in generated.fetchall()] == expected
        assert str(live.types[-1]) == "DECIMAL(38,0)"
        assert str(generated.types[-1]) == "DECIMAL(38,0)"
        assert source.fetchall() == before
    finally:
        engine.close()


@pytest.mark.parametrize("kind", ["floorNumber", "ceilNumber"])
@pytest.mark.parametrize(
    "value",
    [
        "[1,2]::INTEGER[]",
        "[1,2]::INTEGER[2]",
        "{'a': 1}::STRUCT(a INTEGER)",
        "[1.1]::DECIMAL(4,1)[]",
        "'integer'::ENUM('integer','other')",
        "'decimal'::ENUM('decimal','other')",
    ],
)
def test_duckdb_floor_ceil_keep_nonnumeric_coercion(kind: str, value: str) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(f"SELECT {value} AS value")
    before = source.fetchall()
    try:
        native = engine.normalize_notebook_relation(source)
        schema = engine.schema(native)
        lineage = source_lineage(schema)
        operation = bind_step(step(kind, column=lineage[0], newColumn="integral"), schema, lineage)
        live = engine.apply_transform(native, operation)
        generated = execute_generated(engine, source, [operation])
        expected = [(*before[0], None)]
        assert engine._terminal_rows(live, "SELECT * FROM ow") == expected
        assert generated.fetchall() == expected
        assert str(live.types[-1]) == str(generated.types[-1]) == "DOUBLE"
        assert source.fetchall() == before
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("expression", "column_type", "predicate", "result_type", "arms", "expected"),
    [
        (
            "CASE row WHEN 0 THEN 5.0 WHEN 1 THEN 10.0 WHEN 2 THEN NULL "
            "WHEN 3 THEN 'NaN'::DOUBLE ELSE 'Infinity'::DOUBLE END",
            "float",
            {"operator": "gte", "value": "10"},
            "string",
            ("high'\n", "", " "),
            ["", "high'\n", " ", " ", "high'\n"],
        ),
        (
            "CASE WHEN row = 2 THEN NULL ELSE 9007199254740992::BIGINT + row END",
            "integer",
            {"operator": "gte", "value": "9007199254740993"},
            "boolean",
            (True, False, None),
            [False, True, None, True, True],
        ),
        (
            "CASE row WHEN 0 THEN 'alpha' WHEN 1 THEN 'Beta' WHEN 2 THEN NULL ELSE 'NaN' END",
            "string",
            {"operator": "contains", "value": "PH"},
            "string",
            ("match", "other", None),
            ["match", "other", None, "other", "other"],
        ),
        ("NULL::DOUBLE", "float", {"operator": "gt", "value": "0"}, "string", (None, None, None), [None] * 5),
    ],
    ids=["threshold", "exact-integer", "literal-text", "all-null"],
)
@pytest.mark.parametrize("empty", [False, True])
def test_duckdb_conditional_column_retains_native_source_and_declared_output(
    expression, column_type, predicate, result_type, arms, expected, empty
) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(f"SELECT {expression} AS value, row FROM range({0 if empty else 5}) source(row)")
    before = source.fetchall()
    before_sql = source.sql_query()
    operation = step(
        "conditionalColumn",
        column={"id": "c:source:0", "name": "value"},
        columnType=column_type,
        predicate={"kind": "predicate", **predicate},
        newColumn="result",
        resultType=result_type,
        trueValue=arms[0],
        falseValue=arms[1],
        missingValue=arms[2],
    )
    schema = engine.schema(source)
    operation = bind_step(operation, schema, source_lineage(schema))
    try:
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        live_rows = engine._terminal_rows(live, "SELECT * FROM ow ORDER BY row")
        generated_rows = generated.order("row").fetchall()
        for actual in (live_rows, generated_rows):
            assert [row[-1] for row in actual] == ([] if empty else expected)
            assert [
                ["NaN" if isinstance(value, float) and isnan(value) else value for value in row[:2]] for row in actual
            ] == [["NaN" if isinstance(value, float) and isnan(value) else value for value in row] for row in before]
        assert str(live.types[-1]) == ("VARCHAR" if result_type == "string" else "BOOLEAN")
        assert str(generated.types[-1]) == ("VARCHAR" if result_type == "string" else "BOOLEAN")
        assert source.sql_query() == before_sql
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("operator", "expected"),
    [
        ("isNull", [True, False, False]),
        ("isNotNull", [False, True, True]),
        ("isNaN", [False, True, False]),
        ("isNotNaN", [True, False, True]),
    ],
)
def test_duckdb_conditional_nullary_predicates_ignore_missing_arm(operator, expected) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql("SELECT * FROM (VALUES (NULL::DOUBLE,0), ('NaN'::DOUBLE,1), (1.0,2)) source(value,row)")
    operation = step(
        "conditionalColumn",
        column={"id": "c:source:0", "name": "value"},
        columnType="float",
        predicate={"kind": "predicate", "operator": operator},
        newColumn="result",
        resultType="boolean",
        trueValue=True,
        falseValue=False,
        missingValue=None,
    )
    schema = engine.schema(source)
    operation = bind_step(operation, schema, source_lineage(schema))
    try:
        result = engine.apply_transform(source, operation)
        assert [row[0] for row in engine._terminal_rows(result, "SELECT result FROM ow ORDER BY row")] == expected
        assert [row[-1] for row in execute_generated(engine, source, [operation]).order("row").fetchall()] == expected
    finally:
        engine.close()


@pytest.mark.parametrize("failure", ["type", "collision"])
def test_duckdb_conditional_column_refuses_changed_generated_input(failure) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql("SELECT 1::INTEGER AS value")
    schema = engine.schema(source)
    operation = bind_step(
        step(
            "conditionalColumn",
            column={"id": "c:source:0", "name": "value"},
            columnType="integer",
            predicate={"kind": "predicate", "operator": "equals", "value": "1"},
            newColumn="result",
            resultType="boolean",
            trueValue=True,
            falseValue=False,
            missingValue=None,
        ),
        schema,
        source_lineage(schema),
    )
    changed = duckdb.sql("SELECT '1' AS value" if failure == "type" else "SELECT 1::INTEGER AS value, 3 AS result")
    before = changed.fetchall()
    try:
        with pytest.raises((EngineError, ValueError, TypeError), match="type|declares|collid|existing|generated for"):
            engine.apply_transform(changed, operation)
        assert changed.fetchall() == before
    finally:
        engine.close()
