from __future__ import annotations

import json
import os
from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Event
from typing import Any

import duckdb
import pytest
from duckdb.sqltypes import BIGINT
from duckdb_test_support import (
    assert_same_relation,
    bound_ref,
    bound_step,
    execute_generated,
    export_options,
    first_page_ids,
    install_conversion_guards,
    records,
    reference_header_stats,
    reserve_export_target,
    rows,
    source_relation,
    step,
)

import openwrangler_runtime.engines.duckdb_engine as duckdb_runtime
from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines.base import EngineError, typed_selection_value
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine, DuckDBSqlPlan
from openwrangler_runtime.engines.registry import EngineRegistry
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.session import SessionManager


def test_duckdb_extract_struct_fields_preserves_literal_names_and_current_input(tmp_path: Path) -> None:
    path = tmp_path / "struct.parquet"
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        source = connection.sql(
            "SELECT i AS id, CASE WHEN i = 1 THEN NULL "
            "ELSE {'*': 7, 'a.b': i, 'A': 90, 'a_1': 91} END AS \"parent\" FROM range(3) t(i)"
        )
        source.write_parquet(str(path))
        before = path.read_bytes()
        frame = engine.read_file(str(path))
        operation = bound_step(
            "extractStructFields",
            column=bound_ref("c:source:1", "parent", 1),
            fields=[{"field": "a.b", "newColumn": 'selected"value'}, {"field": "*", "newColumn": "*"}],
        )
        try:
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([operation]), namespace)
            result = engine.apply_transform(frame, operation)
            assert result.columns == ["id", "parent", 'selected"value', "*"]
            assert engine._terminal_rows(result, 'SELECT id, "selected""value", "*" FROM ow') == [
                (0, 0, 7),
                (1, None, None),
                (2, 2, 7),
            ]
            for native in (
                connection.read_parquet(str(path)),
                connection.read_parquet(str(path)).project("parent, id"),
                connection.read_parquet(str(path)).limit(0),
            ):
                generated = namespace["clean_data"](native)
                assert generated.columns == [*native.columns, 'selected"value', "*"]
                count = native.count("*").limit(1).fetchall()[0]
                assert count is not None
                assert (
                    generated.project('id, "selected""value", "*"').fetchall()
                    == [(0, 0, 7), (1, None, None), (2, 2, 7)][: count[0]]
                )
                assert generated.project("id, parent").fetchall() == native.project("id, parent").fetchall()
            assert path.read_bytes() == before
        finally:
            engine.close()


def test_duckdb_extract_struct_fields_retains_native_scalar_storage() -> None:
    values = {
        "text": "'é'::VARCHAR",
        "enum": "'one'::ENUM('one', 'two')",
        "uuid": "'123e4567-e89b-12d3-a456-426614174000'::UUID",
        "signed": "'-170141183460469231731687303715884105728'::HUGEINT",
        "unsigned": "'340282366920938463463374607431768211455'::UHUGEINT",
        "float": "'Infinity'::DOUBLE",
        "decimal": "'12345678901234567890123456.7890'::DECIMAL(30,4)",
        "boolean": "true",
        "date": "DATE '1969-12-31'",
        "zoned": "TIMESTAMPTZ '1969-12-31 23:59:59.999999+00'",
        "duration": "INTERVAL '2 months 3 days 4 microseconds'",
        "binary": "'\\x00\\xFF'::BLOB",
        "bits": "'10101'::BIT",
        **{
            f"timestamp_{unit}": f"CAST('1969-12-31 23:59:59.999999999' AS {unit})"
            for unit in ("TIMESTAMP_NS", "TIMESTAMP", "TIMESTAMP_MS", "TIMESTAMP_S")
        },
    }
    entries = ", ".join(f"{name!r}: {value}" for name, value in values.items())
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        source = connection.sql(
            f"SELECT i AS id, CASE WHEN i = 1 THEN NULL ELSE {{{entries}}} END AS record FROM range(3) t(i)"
        )
        native = source
        source_sql = source.sql_query()
        frame = engine._relation_from_sql(source_sql)
        fields = [{"field": name, "newColumn": f"out_{index}"} for index, name in enumerate(values)]
        operation = bound_step("extractStructFields", column=bound_ref("c:source:1", "record", 1), fields=fields)
        try:
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([operation]), namespace)
            current_types = dict(native.types[1].children)
            expected_sql = ", ".join(
                f"CASE WHEN i = 1 THEN NULL ELSE {values[field['field']]} END AS {field['newColumn']}"
                for field in fields
            )
            for condition in ("true", "false", "id = 1"):
                current = native.filter(condition)
                live = engine.apply_transform(engine._relation(frame, f"SELECT * FROM ow WHERE {condition}"), operation)
                generated = namespace["clean_data"](current)
                expected = f"SELECT i AS id, {expected_sql} FROM range(3) t(i) WHERE {condition.replace('id', 'i')}"
                selection = "id, " + ", ".join(field["newColumn"] for field in fields)
                for actual_sql in (live.sql, generated.sql_query()):
                    comparison = (
                        f"(SELECT {selection} FROM ({actual_sql}) EXCEPT ALL {expected}) "
                        f"UNION ALL ({expected} EXCEPT ALL SELECT {selection} FROM ({actual_sql}))"
                    )
                    assert connection.sql(comparison).fetchall() == []
                    assert (
                        connection.sql(
                            f"(SELECT id, record FROM ({actual_sql}) EXCEPT ALL "
                            f"SELECT * FROM ({current.sql_query()})) UNION ALL "
                            f"(SELECT * FROM ({current.sql_query()}) EXCEPT ALL SELECT id, record FROM ({actual_sql}))"
                        ).fetchall()
                        == []
                    )
                assert live.columns == [*frame.columns, *[field["newColumn"] for field in fields]]
                assert live.types[2:] == [str(current_types[field["field"]]) for field in fields]
                assert generated.types[2:] == [current_types[field["field"]] for field in fields]
            assert source.sql_query() == source_sql
        finally:
            engine.close()


def test_duckdb_extract_struct_fields_revalidates_current_fields_and_outputs() -> None:
    engine = DuckDBEngine()
    operation = bound_step(
        "extractStructFields",
        column=bound_ref("c:source:0", "record", 0),
        fields=[{"field": "value", "newColumn": "selected"}],
    )
    with duckdb.connect() as connection:
        namespace: dict[str, Any] = {}
        try:
            exec(engine.compile_plan([operation]), namespace)
            invalid = [
                "SELECT 1 AS other",
                "SELECT 1 AS record",
                "SELECT {'other': 1} AS record",
                "SELECT {'value': 1} AS record, 2 AS SELECTED",
                *[
                    f"SELECT CAST(NULL AS STRUCT(value {dtype})) AS record"
                    for dtype in (
                        "BIGINT[]",
                        "BIGINT[2]",
                        "STRUCT(child BIGINT)",
                        "MAP(VARCHAR, BIGINT)",
                        "UNION(a BIGINT, b VARCHAR)",
                        "TIME",
                        "TIME WITH TIME ZONE",
                        "BIGNUM",
                    )
                ],
                "SELECT MAP(['value'], [1]) AS record",
                "SELECT union_value(value := 1) AS record",
            ]
            for sql in invalid:
                with pytest.raises(EngineError, match="Extract Struct Fields"):
                    engine.apply_transform(engine._relation_from_sql(sql), operation)
                with pytest.raises(ValueError, match="Extract Struct Fields"):
                    namespace["clean_data"](connection.sql(sql))
            for changed in ("SELECT {'value': 'new'} AS record", "SELECT {'later': 4, 'value': 'new'} AS record"):
                result = namespace["clean_data"](connection.sql(changed))
                assert result.project("selected").fetchall() == [("new",)]
                assert str(result.types[1]) == "VARCHAR"
            for requested in ("a", "VALUE"):
                mismatch = bound_step(
                    "extractStructFields",
                    column=bound_ref("c:source:0", "record", 0),
                    fields=[{"field": requested, "newColumn": "selected"}],
                )
                source = connection.sql("SELECT {'A': 1, 'a_1': 2, 'value': 3} AS record")
                with pytest.raises(EngineError, match="exact current"):
                    engine.apply_transform(engine._relation_from_sql(source.sql_query()), mismatch)
                exec(engine.compile_plan([mismatch]), namespace)
                with pytest.raises(ValueError, match="exact current"):
                    namespace["clean_data"](source)
        finally:
            engine.close()


def test_duckdb_extract_struct_fields_masks_hidden_parquet_children_and_owns_catalog(tmp_path: Path) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    name = "__open_wrangler_internal_row_id_child"
    parent = pa.StructArray.from_arrays(
        [pa.array([-1, 123, None], type=pa.int64()).cast(pa.timestamp("ns"))],
        names=[name],
        mask=pa.array([False, True, False]),
    )
    assert parent.field(0).cast(pa.int64()).to_pylist() == [-1, 123, None]
    assert parent[1].as_py() is None
    path = tmp_path / "hidden.parquet"
    pq.write_table(pa.table({"record": parent}), path)
    before = path.read_bytes()
    operation = bound_step(
        "extractStructFields",
        column=bound_ref("c:source:0", "record", 0),
        fields=[{"field": name, "newColumn": "selected"}],
    )
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        connection.execute("CREATE MACRO struct_extract(value, key) AS 99")
        connection.execute("CREATE TABLE ow(value INTEGER)")
        connection.execute("INSERT INTO ow VALUES (123)")
        source = connection.read_parquet(str(path))
        catalog_sql = (
            "SELECT function_name, function_oid FROM duckdb_functions() "
            "WHERE function_name = 'struct_extract' ORDER BY function_oid"
        )
        catalog = connection.sql(catalog_sql).fetchall()
        try:
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([operation]), namespace)
            generated = namespace["clean_data"](source)
            live = engine.apply_transform(engine.read_file(str(path)), operation)
            assert generated.project("system.main.epoch_ns(selected)").fetchall() == [(-1,), (None,), (None,)]
            assert engine._terminal_rows(live, "SELECT system.main.epoch_ns(selected) FROM ow") == [
                (-1,),
                (None,),
                (None,),
            ]
            assert generated.project("record").fetchall() == source.fetchall()
            assert connection.sql(catalog_sql).fetchall() == catalog
            assert connection.sql("SELECT * FROM ow").fetchall() == [(123,)]
            assert path.read_bytes() == before
        finally:
            engine.close()


def test_duckdb_extract_struct_fields_enforces_output_bounds_before_append() -> None:
    entries = ", ".join(f"'field_{index}': {index}" for index in range(65))
    sql = f"SELECT {{{entries}}} AS record, 123 AS __open_wrangler_internal_row_id_test"
    fields = [{"field": f"field_{index}", "newColumn": f"selected_{index}"} for index in range(65)]
    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        source = connection.sql(sql)
        frame = engine._relation_from_sql(sql)
        try:
            for selected in (
                fields[:64],
                [fields[0], {"field": "field_1", "newColumn": "SELECTED_0"}],
                [{"field": "field_0", "newColumn": "RECORD"}],
            ):
                operation = bound_step(
                    "extractStructFields", column=bound_ref("c:source:0", "record", 0), fields=selected
                )
                namespace: dict[str, Any] = {}
                exec(engine.compile_plan([operation]), namespace)
                if len(selected) == 64:
                    live = engine.apply_transform(frame, operation)
                    generated = namespace["clean_data"](source)
                    assert live.columns == [*frame.columns, *[field["newColumn"] for field in selected]]
                    assert generated.columns == live.columns
                    expected = (123, *range(64))
                    assert generated.project("* EXCLUDE (record)").fetchall() == [expected]
                    assert engine._terminal_rows(live, "SELECT * EXCLUDE (record) FROM ow") == [expected]
                else:
                    with pytest.raises(EngineError, match="Extract Struct Fields"):
                        engine.apply_transform(frame, operation)
                    with pytest.raises(ValueError, match="Extract Struct Fields"):
                        namespace["clean_data"](source)
            assert source.columns == ["record", "__open_wrangler_internal_row_id_test"]
        finally:
            engine.close()


def test_duckdb_extract_struct_fields_refuses_metadata_before_source_evaluation() -> None:
    calls = []

    def observed(value):
        calls.append(value)
        return value

    engine = DuckDBEngine()
    with duckdb.connect() as connection:
        connection.create_function("ow_observed_struct_value", observed, [BIGINT], BIGINT, side_effects=True)
        source = connection.sql("SELECT {'value': ow_observed_struct_value(i)} AS record FROM range(3) t(i)")
        try:
            invalid = bound_step(
                "extractStructFields",
                column=bound_ref("c:source:0", "record", 0),
                fields=[{"field": "absent", "newColumn": "selected"}],
            )
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([invalid]), namespace)
            with pytest.raises(ValueError, match="exact current"):
                namespace["clean_data"](source)
            assert calls == []
            valid = bound_step(
                "extractStructFields",
                column=bound_ref("c:source:0", "record", 0),
                fields=[{"field": "value", "newColumn": "selected"}],
            )
            exec(engine.compile_plan([valid]), namespace)
            result = namespace["clean_data"](source)
            # Existing generated result validation consumes the plan once, before the caller's fetch.
            assert calls == [0, 1, 2]
            assert result.project("selected").fetchall() == [(0,), (1,), (2,)]
            assert calls == [0, 1, 2, 0, 1, 2]
        finally:
            engine.close()


def test_duckdb_view_primitives_ignore_macros_but_preserve_source_functions() -> None:
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        try:
            for definition in (
                '"-"(x, y) AS 97',
                "length(x) AS 17",
                "isnan(x) AS TRUE",
                "isfinite(x) AS FALSE",
                "count_star() AS 97",
                "count(x) AS 97",
                "min(x) AS -99",
                "max(x) AS -99",
                "avg(x) AS -99",
                "median(x) AS -99",
                "stddev_samp(x) AS -99",
                "sum(x) AS -99",
                "contains(x, y) AS FALSE",
                "translate(x, upper_chars, lower_chars) AS 'caller'",
                "nextafter(x, y) AS 0.0",
                "map_values(x) AS [97::UBIGINT]",
                "histogram(x, boundaries) AS MAP([0.0], [97::UBIGINT])",
            ):
                connection.execute("CREATE MACRO " + definition)
            source = connection.sql(
                "SELECT *, length(text) AS from_caller FROM (VALUES "
                "('a', 1.0::DOUBLE, 0.0::DOUBLE, TRUE), ('abc', 3.0, 10.0, FALSE), "
                "('abc', 3.0, 10.0, FALSE), (NULL, NULL, 20.0, NULL), "
                "('', 'NaN'::DOUBLE, 30.0, TRUE), (NULL, 5.0, 40.0, NULL)) source(text, value, finite, flag)"
            )
            receipt_query = "text, CAST(value AS VARCHAR), finite, flag, from_caller"
            before = source.project(receipt_query).fetchall()
            assert [row[-1] for row in before] == [17] * 6
            source_identity = (source.sql_query(), source.columns, source.types)
            catalog_query = (
                "SELECT schema_name, function_name, macro_definition FROM duckdb_functions() "
                "WHERE function_type = 'macro' AND NOT internal ORDER BY schema_name, function_name"
            )
            catalog_before = connection.sql(catalog_query).fetchall()
            settings_before = connection.sql(
                "SELECT current_setting('search_path'), current_setting('threads')"
            ).fetchall()
            frame = engine.normalize_notebook_relation(source)
            assert engine.shape(frame) == {"rows": 6, "columns": 5}
            identified = engine.ensure_row_ids(frame, "view_primitives")
            identified_page = engine.page(identified, 0, 6, total_rows=6, column_projection=[(0, "text")])
            assert [row["id"] for row in identified_page["rows"]] == [
                f"r:{duckdb_runtime.INTERNAL_ROW_ID_PREFIX}view_primitives:{index}" for index in range(6)
            ]
            assert [row["rowNumber"] for row in identified_page["rows"]] == list(range(6))
            page = engine.page(identified, 1, 2, column_projection=[(0, "text")])
            assert page["totalRows"] == 6 and [row["values"][0]["raw"] for row in page["rows"]] == ["abc", "abc"]
            assert [row["id"] for row in page["rows"]] == [
                f"r:{duckdb_runtime.INTERNAL_ROW_ID_PREFIX}view_primitives:{index}" for index in (1, 2)
            ]
            assert [row["rowNumber"] for row in page["rows"]] == [1, 2]
            summaries = {summary["column"]: summary for summary in engine.summaries(frame)}
            text = summaries["text"]
            assert (text["totalCount"], text["nullCount"], text["nanCount"], text["distinctCount"]) == (6, 2, 0, 3)
            assert text["text"] == {"emptyCount": 1, "minLength": 0, "maxLength": 3, "meanLength": 1.75}
            assert text["topValues"] == [
                {"value": "abc", "count": 2},
                {"value": "a", "count": 1},
                {"value": "", "count": 1},
            ]
            numeric = summaries["value"]
            assert (numeric["nullCount"], numeric["nanCount"], numeric["distinctCount"]) == (1, 1, 3)
            assert numeric["numeric"]["min"] == 1 and numeric["numeric"]["max"] == 5
            assert numeric["numeric"]["mean"] == 3 and numeric["numeric"]["median"] == 3
            assert numeric["numeric"]["std"] == pytest.approx((8 / 3) ** 0.5)
            assert [bin["count"] for bin in numeric["visualization"]["bins"]] == [1, 2, 1]
            assert summaries["finite"]["numeric"]["mean"] == pytest.approx(110 / 6)
            assert summaries["finite"]["numeric"]["median"] == 15
            assert summaries["flag"]["visualization"] == {"kind": "boolean", "trueCount": 2, "falseCount": 2}
            assert summaries["from_caller"]["numeric"]["exactSum"]["raw"] == 102
            assert engine.missing_count(frame, 1) == 2
            assert engine.header_stats(frame) == {
                "missingCells": 6,
                "missingRows": 3,
                "duplicateRows": 1,
                "missingValuesByColumn": [
                    {"column": name, "count": count}
                    for name, count in [("text", 2), ("value", 2), ("finite", 0), ("flag", 2), ("from_caller", 0)]
                ],
            }
            choices, more = engine.column_values(frame, "text", search="A", limit=1)
            assert more and [(choice["value"], choice["count"]) for choice in choices] == [("abc", 2)]
            assert source.project(receipt_query).fetchall() == before
            assert (source.sql_query(), source.columns, source.types) == source_identity
            engine.close()
            assert source.project(receipt_query).fetchall() == before
            assert connection.sql(catalog_query).fetchall() == catalog_before
            assert (
                connection.sql("SELECT current_setting('search_path'), current_setting('threads')").fetchall()
                == settings_before
            )
        finally:
            engine.close()


def test_duckdb_view_primitives_keep_live_and_generated_coordinate_refusal() -> None:
    engine = DuckDBEngine()
    operation = bound_step(
        "fillMissingValues",
        column=bound_ref("c:source:1", "value", 1),
        replacement={"kind": "linearInterpolation", "coordinate": bound_ref("c:source:0", "coordinate", 0)},
    )
    with duckdb_runtime._connect() as connection:
        try:
            connection.execute("CREATE MACRO isfinite(x) AS TRUE")
            source = connection.sql(
                "SELECT * FROM (VALUES (0.0::DOUBLE, 0.0::DOUBLE), ('Infinity'::DOUBLE, NULL), "
                "(2.0, 4.0)) source(coordinate, value)"
            )
            before = source.fetchall()
            with pytest.raises(EngineError, match="every coordinate value to be present and finite"):
                engine.apply_transform(engine.normalize_notebook_relation(source), operation)
            with pytest.raises(ValueError, match="every coordinate value to be present and finite"):
                execute_generated(engine, source, [operation])
            assert source.fetchall() == before
            connection.execute("CREATE OR REPLACE MACRO isfinite(x) AS FALSE")
            source = connection.sql(
                "SELECT * FROM (VALUES (0.0::DOUBLE, 0.0::DOUBLE), (1.0, NULL), (2.0, 4.0)) source(coordinate, value)"
            )
            before = source.fetchall()
            live = engine.apply_transform(engine.normalize_notebook_relation(source), operation)
            generated = execute_generated(engine, source, [operation])
            expected = [(0.0, 0.0), (1.0, 2.0), (2.0, 4.0)]
            assert engine._terminal_rows(live, "SELECT * FROM ow") == expected
            assert generated.fetchall() == expected
            assert source.fetchall() == before
        finally:
            engine.close()


@pytest.mark.parametrize("label", ["integer", "decimal", "bool", "array", "struct", "datetime", "plain"])
def test_duckdb_enum_labels_do_not_change_profiles_or_typed_filters(label: str) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(
        f"SELECT value::ENUM('{label}', 'other') AS value FROM (VALUES ('{label}'), ('other'), (NULL)) source(value)"
    )
    before = source.fetchall()
    try:
        assert engine.schema(source)[0]["type"] == "string"
        summary = engine.summaries(source)[0]
        assert summary["type"] == "string"
        assert summary["nullCount"] == 1
        values, truncated = engine.column_values(source, "value")
        selected = next(item["selectionValue"] for item in values if item["value"] == label)
        assert not truncated
        assert selected == typed_selection_value(label, "string")
        column_filter = {
            "column": "value",
            "type": "string",
            "predicates": [],
            "valueFilter": {"kind": "values", "selectedValues": [selected], "includeNulls": False, "includeNaN": False},
        }
        filtered = engine.apply_filter_model(source, {"filters": [column_filter], "sort": []})
        assert engine._terminal_rows(filtered, "SELECT * FROM ow") == [(label,)]
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        operation = bind_step(
            step(
                "filterRows",
                filterModel={
                    "filters": [{**column_filter, "column": lineage[0]}],
                    "sort": [],
                },
            ),
            schema,
            lineage,
        )
        assert execute_generated(engine, source, [operation]).fetchall() == [(label,)]
        assert source.fetchall() == before
    finally:
        engine.close()


@pytest.mark.parametrize("dtype", ["INTEGER[2]", "INTEGER[]"])
def test_duckdb_fixed_and_variable_arrays_retain_container_profiles_and_sort_restriction(dtype: str) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(f"SELECT value::{dtype} AS value FROM (VALUES ([1,2]), (NULL)) source(value)")
    before = source.fetchall()
    try:
        assert engine.schema(source)[0]["type"] == "list"
        summary = engine.summaries(source)[0]
        assert summary["type"] == "list"
        assert summary["nullCount"] == 1
        with pytest.raises(EngineError, match="sorting is unavailable for list columns"):
            engine.apply_filter_model(source, {"filters": [], "sort": [{"column": "value", "direction": "asc"}]})
        assert source.fetchall() == before
    finally:
        engine.close()


def test_duckdb_type_owner_keeps_existing_binary_and_unknown_boundaries() -> None:
    assert duckdb_runtime._semantic_type("BIT") == "binary"
    assert duckdb_runtime._semantic_type("VARINT") == "unknown"
    assert duckdb_runtime._semantic_type("TIME") == "unknown"


@pytest.mark.parametrize(
    "query,expected",
    [
        (
            "SELECT value::ENUM('integer','other') AS value FROM (VALUES ('integer'),('other'),(NULL)) t(value)",
            [None] * 3,
        ),
        ("SELECT value::INTEGER[2] AS value FROM (VALUES ([1,2]),(NULL)) t(value)", [None] * 2),
        ("SELECT value::INTEGER[] AS value FROM (VALUES ([1,2]),(NULL)) t(value)", [None] * 2),
        ("SELECT value::BIGINT AS value FROM (VALUES (1),(3),(NULL)) t(value)", [0.0, 1.0, None]),
    ],
)
def test_duckdb_min_max_generated_scalar_classification_matches_live(query: str, expected: list[float | None]) -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(query)
    before = source.fetchall()
    try:
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        operation = bind_step(step("minMaxScale", column=lineage[0], newColumn="scaled"), schema, lineage)
        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert engine._terminal_rows(live, "SELECT * FROM ow") == [
            (*row, value) for row, value in zip(before, expected, strict=True)
        ]
        assert generated.fetchall() == [(*row, value) for row, value in zip(before, expected, strict=True)]
        assert source.fetchall() == before
    finally:
        engine.close()


def test_duckdb_parquet_sorted_views_keep_source_tie_order_and_unordered_aggregates(tmp_path: Path) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    keys = ["b", "a", None, "a", "b", "a"] * 20
    path = tmp_path / "ties.parquet"
    pq.write_table(pa.table({"key": keys, "value": list(range(len(keys)))}), path, row_group_size=7)
    engine = DuckDBEngine()
    try:
        source = engine.ensure_row_ids(engine.read_file(str(path)), "source")
        assert source.row_id_order
        value_filter = {
            "column": "value",
            "type": "integer",
            "predicates": [{"kind": "predicate", "operator": "gt", "value": 10}],
        }
        model = {"filters": [value_filter], "sort": [{"column": "key", "direction": "desc", "nulls": "first"}]}
        view = engine.filter_view(source, model)
        page = engine.page(view, 0, len(keys))
        rank = {None: 0, "b": 1, "a": 2}
        expected = sorted((value for value in range(len(keys)) if value > 10), key=lambda value: rank[keys[value]])
        assert [row["values"][1]["raw"] for row in page["rows"]] == expected
        assert engine.page(engine.filter_view(replace(source, row_id_order=False), model), 0, len(keys)) == page

        unsorted = engine.filter_view(source, {**model, "sort": []})
        assert engine.shape(view) == engine.shape(unsorted)
        expected_summaries = engine.summaries(unsorted)
        for summary in expected_summaries:
            if "std" in summary.get("numeric", {}):
                # Parallel variance may round its last bit differently under another plan.
                summary["numeric"]["std"] = pytest.approx(summary["numeric"]["std"], rel=1e-12)
        assert engine.summaries(view) == expected_summaries
        assert engine.header_stats(view) == engine.header_stats(unsorted)
        assert engine.missing_count(view, 0) == engine.missing_count(unsorted, 0) == 18
        assert engine.column_values(view, "key") == engine.column_values(unsorted, "key")

        named = tmp_path / "named-ordinal.parquet"
        pq.write_table(pa.table({"file_row_number": [7, 8], "value": [1, 2]}), named)
        frame = engine.ensure_row_ids(engine.read_file(str(named)), "named")
        assert [column["name"] for column in engine.schema(frame)] == ["file_row_number", "value"]
        assert [row["values"][0]["raw"] for row in engine.page(frame, 0, 2)["rows"]] == [7, 8]
    finally:
        engine.close()


@pytest.mark.parametrize("row_id_order", [True, False])
def test_duckdb_deep_sorted_pages_read_one_numbered_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, row_id_order: bool
) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    keys = ["b", "a", None, "a", "b", "a"] * 20
    scores = [None if index % 5 == 0 else float(index % 7) for index in range(len(keys))]
    path = tmp_path / "deep.parquet"
    pq.write_table(pa.table({"key": keys, "score": scores, "value": list(range(len(keys)))}), path, row_group_size=7)
    value_filter = {
        "column": "value",
        "type": "integer",
        "predicates": [{"kind": "predicate", "operator": "gt", "value": 10}],
    }
    model = {
        "filters": [value_filter],
        "sort": [
            {"column": "key", "direction": "desc", "nulls": "first"},
            {"column": "score", "direction": "asc", "nulls": "last"},
        ],
    }
    engine = DuckDBEngine()
    try:
        source = replace(engine.ensure_row_ids(engine.read_file(str(path)), "source"), row_id_order=row_id_order)
        view = engine.filter_view(source, model)
        offsets = range(0, len(keys) + 7, 7)
        monkeypatch.setattr(duckdb_runtime, "_DIRECT_SORTED_PAGE_ROWS", 10**9)
        expected = [engine.page(view, offset, 7) for offset in offsets]
        assert engine._sorted_order is None
        monkeypatch.setattr(duckdb_runtime, "_DIRECT_SORTED_PAGE_ROWS", 0)
        assert [engine.page(view, offset, 7) for offset in reversed(offsets)] == expected[::-1]
        assert engine._sorted_order is not None and engine._sorted_order[0] is view
        numbered = engine._sorted_order[1]
        assert engine.page(view, 21, 7) == expected[3]
        assert engine._sorted_order[1] is numbered

        resorted = engine.filter_view(
            source, {**model, "sort": [{"column": "value", "direction": "desc", "nulls": "last"}]}
        )
        assert [row["values"][2]["raw"] for row in engine.page(resorted, 7, 3)["rows"]] == [112, 111, 110]
        replacement = engine._sorted_order[1]
        assert numbered.closed and not Path(numbered.path).parent.exists()
        assert engine._sorted_order[0] is resorted
    finally:
        engine.close()
    assert engine._sorted_order is None
    assert replacement.closed and not Path(replacement.path).parent.exists()


def test_duckdb_rejects_case_fold_ambiguous_source_columns() -> None:
    engine = DuckDBEngine()
    ambiguous = duckdb.sql('SELECT 1 AS "A", 2 AS "a"')

    with pytest.raises(EngineError, match="differ only by case"):
        engine.validate_column_addressability(ambiguous)


def test_duckdb_page_bounds_fetched_varchar_without_changing_source_queries(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DuckDBEngine()
    exact = "🙂e\u0301\0" * 16_384
    fetched: list[list[tuple[Any, ...]]] = []
    queries: list[str] = []
    native_execute_rows = duckdb_runtime._execute_rows

    def observe_fetch(connection: Any, source_sql: str, query: str) -> list[tuple[Any, ...]]:
        records = native_execute_rows(connection, source_sql, query)
        fetched.append(records)
        queries.append(query)
        return records

    monkeypatch.setattr(duckdb_runtime, "_execute_rows", observe_fetch)
    try:
        source = engine._relation_from_sql(
            'SELECT id, value AS "text "" exact", repeat(\'u\', 262144) AS unselected FROM (VALUES '
            "(0, repeat('x', 262144) || 'TAIL'), "
            "(1, repeat('🙂é' || chr(0), 16384)), (2, NULL::VARCHAR), (3, ''), "
            "(4, repeat('x', 262144) || 'TAIL')) source(id, value)"
        )
        frame = engine.ensure_row_ids(source, "bounded-text")
        page = engine.page(frame, 1, 4, total_rows=5, column_projection=[(1, "stable:text")])

        # Inspect native fetch output before normalize_cell can change it.
        assert [[None if row[1] is None else len(row[1]) for row in batch] for batch in fetched] == [
            [65_536, None, 0, 65_537]
        ]
        assert len(queries) == 1 and "unselected" not in queries[0]
        assert page["columnIds"] == ["stable:text"]
        assert [row["rowNumber"] for row in page["rows"]] == [1, 2, 3, 4]
        cells = [row["values"][0] for row in page["rows"]]
        assert [cell["raw"] for cell in cells] == [exact, None, "", "x" * 65_537]
        assert [cell["display"] for cell in cells] == [exact, "", "", "x" * 65_537]
        assert [cell["kind"] for cell in cells] == ["string", "null", "string", "string"]

        filtered = engine.apply_filter_model(
            frame,
            {
                "filters": [
                    {
                        "column": 'text " exact',
                        "type": "string",
                        "predicates": [{"kind": "predicate", "operator": "endsWith", "value": "TAIL"}],
                    }
                ],
                "sort": [{"column": "id", "direction": "asc", "nulls": "last"}],
            },
        )
        safe = engine.page(filtered, 0, 2, total_rows=2, column_projection=[(0, "stable:id")])
        assert [row["values"][0]["raw"] for row in safe["rows"]] == [0, 4]
        assert len(queries) == 2 and '"text "" exact"' not in queries[-1] and "unselected" not in queries[-1]
        assert engine._terminal_scalar(source, 'SELECT length("text "" exact") FROM ow WHERE id = 4') == 262_148
    finally:
        engine.close()


def test_duckdb_page_bounds_fetched_blobs_without_changing_source_queries(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DuckDBEngine()
    exact = b"\x00\xff" * 24_576
    overflow = exact + b"\x00"
    fetched: list[list[tuple[Any, ...]]] = []
    queries: list[str] = []
    native_execute_rows = duckdb_runtime._execute_rows

    def observe_fetch(connection: Any, source_sql: str, query: str) -> list[tuple[Any, ...]]:
        records = native_execute_rows(connection, source_sql, query)
        fetched.append(records)
        queries.append(query)
        return records

    monkeypatch.setattr(duckdb_runtime, "_execute_rows", observe_fetch)
    install_conversion_guards(monkeypatch)
    try:
        source = engine._relation_from_sql(
            'SELECT id, value AS "blob "" exact", from_hex(repeat(\'aa\', 262144)) AS unselected FROM (VALUES '
            "(0, from_hex(repeat('00ff', 131072))), "
            "(1, from_hex(repeat('00ff', 24576))), (2, NULL::BLOB), (3, ''::BLOB), "
            "(4, from_hex(repeat('00ff', 24576) || '00')), "
            "(5, from_hex(repeat('00ff', 131072)))) source(id, value) ORDER BY id"
        )
        frame = engine.ensure_row_ids(source, "bounded-binary")
        page = engine.page(frame, 1, 5, total_rows=6, column_projection=[(1, "stable:blob")])

        # These are actual native bytes before base64 normalization.
        assert [[None if row[1] is None else len(row[1]) for row in batch] for batch in fetched] == [
            [49_152, None, 0, 49_153, 49_153]
        ]
        assert [row[1] for row in fetched[0]] == [exact, None, b"", overflow, overflow]
        assert len(queries) == 1 and "unselected" not in queries[0]
        assert page["columnIds"] == ["stable:blob"]
        assert [row["rowNumber"] for row in page["rows"]] == [1, 2, 3, 4, 5]
        assert [row["id"].rsplit(":", 1)[-1] for row in page["rows"]] == ["1", "2", "3", "4", "5"]
        cells = [row["values"][0] for row in page["rows"]]
        encoded = [
            b64encode(value).decode("ascii") if value is not None else None
            for value in [exact, None, b"", overflow, overflow]
        ]
        assert [cell["raw"] for cell in cells] == encoded
        assert [cell["display"] for cell in cells] == [value or "" for value in encoded]
        assert [cell["kind"] for cell in cells] == ["binary", "null", "binary", "binary", "binary"]

        filtered = engine.apply_filter_model(
            frame,
            {
                "filters": [
                    {
                        "column": 'blob " exact',
                        "type": "binary",
                        "predicates": [{"kind": "predicate", "operator": "isNotNull"}],
                    }
                ],
                "sort": [{"column": "id", "direction": "desc", "nulls": "last"}],
            },
        )
        safe = engine.page(filtered, 0, 5, total_rows=5, column_projection=[(0, "stable:id")])
        assert [row["values"][0]["raw"] for row in safe["rows"]] == [5, 4, 3, 1, 0]
        assert len(queries) == 2 and '"blob "" exact"' not in queries[-1] and "unselected" not in queries[-1]
        assert engine._terminal_scalar(source, 'SELECT octet_length("blob "" exact") FROM ow WHERE id = 5') == 262_144
    finally:
        engine.close()


@pytest.mark.parametrize("container", ["scalar", "list", "union-map"])
def test_duckdb_page_uses_an_explicit_terminal_projection(monkeypatch: pytest.MonkeyPatch, container: str) -> None:
    engine = DuckDBEngine()
    frame = engine.ensure_row_ids(source_relation(), "projected-page")
    queries: list[str] = []
    terminal_timezones: list[str] = []
    native_execute_rows = duckdb_runtime._execute_rows

    def capture_query(connection: Any, source_sql: str, query: str) -> list[tuple[Any, ...]]:
        queries.append(query)
        terminal_timezones.append(str(connection.execute("SELECT current_setting('TimeZone')").fetchall()[0][0]))
        return native_execute_rows(connection, source_sql, query)

    monkeypatch.setattr(duckdb_runtime, "_execute_rows", capture_query)

    page = engine.page(
        frame,
        0,
        2,
        total_rows=4,
        column_projection=[(1, "stable:text"), (4, "stable:other")],
    )

    assert len(queries) == 1
    assert queries[0].startswith("SELECT ")
    assert "SELECT *" not in queries[0].upper()
    assert '"text"' in queries[0] and '"other"' in queries[0]
    assert '"group"' not in queries[0] and '"value"' not in queries[0]
    assert page["columnIds"] == ["stable:text", "stable:other"]
    assert [cell["display"] for cell in page["rows"][0]["values"]] == [" alpha-one ", "2"]
    assert terminal_timezones == ["UTC"]

    formatted: list[str] = []
    native_connect = duckdb_runtime._connect
    native_text = duckdb_runtime._duckdb_timestamp_ns_text

    def observe_text(value: str) -> str:
        formatted.append(value)
        return value

    def observing_connect() -> Any:
        connection = native_connect()
        connection.create_function("observe_ns_text", observe_text, ["VARCHAR"], "VARCHAR", side_effects=True)
        return connection

    monkeypatch.setattr(duckdb_runtime, "_connect", observing_connect)
    monkeypatch.setattr(
        duckdb_runtime, "_duckdb_timestamp_ns_text", lambda identifier: f"observe_ns_text({native_text(identifier)})"
    )
    try:
        value = "make_timestamp_ns(1704161045123000000 + i * 1001)"
        if container == "list":
            value = f"[{value}]"
        elif container == "union-map":
            value = f"map([union_value(text := 'key')::UNION(text VARCHAR)], [{value}])"
        source = engine._relation_from_sql(
            f"SELECT i, {value} AS __ow_value_count, make_timestamp_ns(-1) AS unselected, "
            "map([union_value(text := 'first')::UNION(text VARCHAR), "
            "union_value(text := 'second')::UNION(text VARCHAR)], [1,2]) AS other_map FROM range(100) source(i)"
        )
        source = engine.ensure_row_ids(source, "bounded-ns")
        bounded = engine.page(source, 20, 7, total_rows=100, column_projection=[(1, "stable:ns")])
        assert len(formatted) == 7
        assert bounded["columnIds"] == ["stable:ns"] and len(bounded["rows"]) == 7
        assert all(len(row["values"]) == 1 for row in bounded["rows"])
        assert "unselected" not in queries[-1]
        formatted.clear()
        identities = engine.page(source, 20, 7, total_rows=100, column_projection=[])
        assert not formatted
        assert [row["id"] for row in identities["rows"]] == [row["id"] for row in bounded["rows"]]
        assert all(row["values"] == [] for row in identities["rows"])
        values, more = engine.column_values(source, "__ow_value_count", limit=3)
        assert len(values) == 3 and more
        assert len(formatted) == 4  # Three choices plus the existing hasMore sentinel.
        formatted.clear()
        summary = engine.summaries(source, [(1, "stable:ns")])[0]
        assert summary["totalCount"] == summary["distinctCount"] == 100
        assert len(summary["topValues"]) == 10
        assert len(formatted) == (12 if container == "scalar" else 10)  # Scalar extrema add two reduced values.
        assert engine._terminal_scalar(source, "SELECT sum(i) FROM ow") == 4950
        if container == "union-map":
            reordered = engine.page(source, 20, 7, total_rows=100, column_projection=[(3, "other"), (1, "map")])
            assert reordered["columnIds"] == ["other", "map"]
            assert [row["id"] for row in reordered["rows"]] == [row["id"] for row in bounded["rows"]]
            for row, original in zip(reordered["rows"], bounded["rows"], strict=True):
                assert row["values"][0]["raw"] == {"first": 1, "second": 2}
                assert row["values"][1] == original["values"][0]
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("source_sql", "expected_counts"),
    [
        pytest.param(
            """
            SELECT * FROM (VALUES
                (1::BIGINT, 1.25::DECIMAL(10, 2), 1.0::DOUBLE),
                (1::BIGINT, 1.25::DECIMAL(10, 2), 1.0::DOUBLE),
                (NULL::BIGINT, NULL::DECIMAL(10, 2), NULL::DOUBLE),
                (2::BIGINT, 2.50::DECIMAL(10, 2), 'NaN'::DOUBLE),
                (2::BIGINT, 2.50::DECIMAL(10, 2), 'NaN'::DOUBLE),
                (3::BIGINT, 3.75::DECIMAL(10, 2), 'Infinity'::DOUBLE),
                (3::BIGINT, 3.75::DECIMAL(10, 2), 'Infinity'::DOUBLE),
                (4::BIGINT, 4.00::DECIMAL(10, 2), '-Infinity'::DOUBLE),
                (4::BIGINT, 4.00::DECIMAL(10, 2), '-Infinity'::DOUBLE),
                (5::BIGINT, 5.00::DECIMAL(10, 2), -0.0::DOUBLE),
                (5::BIGINT, 5.00::DECIMAL(10, 2), 0.0::DOUBLE)
            ) AS source(integer_value, decimal_value, float_value)
            """,
            {"missingCells": 5, "missingRows": 3, "duplicateRows": 5},
            id="numeric-null-nan-infinity-signed-zero-decimal",
        ),
        pytest.param(
            """
            SELECT * FROM (VALUES
                (DATE '2024-03-31', TIMESTAMP '2024-03-31 01:30:00',
                    TIMESTAMPTZ '2024-03-31 01:30:00+01:00'),
                (DATE '2024-03-31', TIMESTAMP '2024-03-31 01:30:00',
                    TIMESTAMPTZ '2024-03-31 00:30:00+00:00'),
                (NULL::DATE, NULL::TIMESTAMP, NULL::TIMESTAMPTZ),
                (NULL::DATE, NULL::TIMESTAMP, NULL::TIMESTAMPTZ)
            ) AS source(date_value, timestamp_value, zoned_value)
            """,
            {"missingCells": 6, "missingRows": 2, "duplicateRows": 2},
            id="date-timestamp-utc-normalization",
        ),
    ],
)
def test_duckdb_header_stats_use_one_source_execution_with_exact_existing_semantics(
    monkeypatch: pytest.MonkeyPatch,
    source_sql: str,
    expected_counts: dict[str, int],
) -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql(source_sql)
    reference = reference_header_stats(engine, frame)
    row_queries: list[str] = []
    scalar_queries: list[str] = []
    native_execute_rows = duckdb_runtime._execute_rows
    native_execute_scalar = duckdb_runtime._execute_scalar

    def capture_rows(connection: Any, plan_sql: str, query: str) -> list[tuple[Any, ...]]:
        row_queries.append(query)
        return native_execute_rows(connection, plan_sql, query)

    def capture_scalar(connection: Any, plan_sql: str, query: str) -> Any:
        scalar_queries.append(query)
        return native_execute_scalar(connection, plan_sql, query)

    monkeypatch.setattr(duckdb_runtime, "_execute_rows", capture_rows)
    monkeypatch.setattr(duckdb_runtime, "_execute_scalar", capture_scalar)
    try:
        actual = engine.header_stats(frame)
    finally:
        engine.close()

    assert actual == reference
    assert {key: actual[key] for key in expected_counts} == expected_counts
    assert json.dumps(actual, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode(
        "utf-8"
    ) == json.dumps(reference, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode(
        "utf-8"
    )
    assert len(row_queries) == 1
    assert scalar_queries == []
    assert "GROUP BY" in row_queries[0]


def test_duckdb_header_stats_close_their_transient_connection(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = DuckDBEngine()
    frame = engine.normalize(
        duckdb.sql("SELECT * FROM (VALUES (1, NULL::DOUBLE), (1, 'NaN'::DOUBLE)) AS source(key, value)")
    )
    native_connect = duckdb_runtime._connect
    connections: list[Any] = []

    class TrackedConnection:
        def __init__(self) -> None:
            self.inner = native_connect()
            self.closed = False
            connections.append(self)

        def close(self) -> None:
            self.inner.close()
            self.closed = True

        def __getattr__(self, name: str) -> Any:
            return getattr(self.inner, name)

    monkeypatch.setattr(duckdb_runtime, "_connect", TrackedConnection)
    stats = engine.header_stats(frame)

    assert stats["missingCells"] == 2
    assert len(connections) == 1
    assert connections[0].closed is True
    with pytest.raises(duckdb.ConnectionException, match="closed"):
        connections[0].inner.execute("SELECT 1")
    with engine._lifecycle_lock:
        assert engine._active_connections == set()
    engine.close()


def test_duckdb_notebook_header_stats_keep_two_queries_without_mutating_user_connection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_connection = duckdb.connect()
    relation = user_connection.sql(
        "SELECT * FROM (VALUES (1, 1.0::DOUBLE), (1, 1.0::DOUBLE), "
        "(NULL::BIGINT, 'NaN'::DOUBLE), (NULL::BIGINT, 'NaN'::DOUBLE)) AS source(key, value)"
    )
    engine = DuckDBEngine()
    frame = engine.normalize_notebook_relation(relation)
    initial_thread_rows = user_connection.execute("SELECT current_setting('threads')").fetchall()
    assert initial_thread_rows
    initial_threads = int(initial_thread_rows[0][0])
    row_queries: list[str] = []
    scalar_queries: list[str] = []
    terminal_statements: list[str] = []
    native_execute_rows = duckdb_runtime._execute_rows
    native_execute_scalar = duckdb_runtime._execute_scalar
    native_terminal_execute = duckdb_runtime._DuckDBNotebookTerminal.execute

    def capture_rows(connection: Any, plan_sql: str, query: str) -> list[tuple[Any, ...]]:
        row_queries.append(query)
        return native_execute_rows(connection, plan_sql, query)

    def capture_scalar(connection: Any, plan_sql: str, query: str) -> Any:
        scalar_queries.append(query)
        return native_execute_scalar(connection, plan_sql, query)

    def capture_terminal_execute(terminal: Any, query: str) -> Any:
        terminal_statements.append(query)
        return native_terminal_execute(terminal, query)

    monkeypatch.setattr(duckdb_runtime, "_execute_rows", capture_rows)
    monkeypatch.setattr(duckdb_runtime, "_execute_scalar", capture_scalar)
    monkeypatch.setattr(duckdb_runtime._DuckDBNotebookTerminal, "execute", capture_terminal_execute)
    try:
        actual = engine.header_stats(frame)
        assert actual == {
            "missingCells": 4,
            "missingRows": 2,
            "duplicateRows": 2,
            "missingValuesByColumn": [
                {"column": "key", "count": 2},
                {"column": "value", "count": 2},
            ],
        }
        assert len(row_queries) == 1
        assert len(scalar_queries) == 1
        assert len(terminal_statements) == 2
        assert all("SET threads" not in statement for statement in terminal_statements)
        current_thread_rows = user_connection.execute("SELECT current_setting('threads')").fetchall()
        assert current_thread_rows
        assert int(current_thread_rows[0][0]) == initial_threads
    finally:
        engine.close()
        relation = None
        assert user_connection.execute("SELECT 1").fetchall() == [(1,)]
        user_connection.close()


def test_duckdb_header_stats_keep_unique_wide_groups_inside_one_native_result(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = DuckDBEngine()
    wide_columns = ", ".join(
        f"CASE WHEN i % {modulus} = 0 THEN NULL ELSE i + {modulus} END AS value_{modulus}" for modulus in range(2, 34)
    )
    frame = duckdb.sql(
        f"SELECT i AS unique_key, {wide_columns} FROM range(2048) AS source(i), range(2) AS duplicate(copy)"
    )
    reference = reference_header_stats(engine, frame)
    row_queries: list[str] = []
    result_sizes: list[int] = []
    native_execute_rows = duckdb_runtime._execute_rows

    def capture_rows(connection: Any, plan_sql: str, query: str) -> list[tuple[Any, ...]]:
        row_queries.append(query)
        result = native_execute_rows(connection, plan_sql, query)
        result_sizes.append(len(result))
        return result

    monkeypatch.setattr(duckdb_runtime, "_execute_rows", capture_rows)
    try:
        actual = engine.header_stats(frame)
    finally:
        engine.close()

    assert actual == reference
    assert actual["duplicateRows"] == 2048
    assert json.dumps(actual, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode(
        "utf-8"
    ) == json.dumps(reference, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode(
        "utf-8"
    )
    assert len(row_queries) == 1
    assert result_sizes == [1]


def test_duckdb_header_stats_zero_visible_columns_use_one_count(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    source = tmp_path / "empty.csv"
    source.write_bytes(b"")
    engine = DuckDBEngine()
    frame = engine.read_file(str(source))
    scalar_queries: list[str] = []
    native_execute_scalar = duckdb_runtime._execute_scalar

    def capture_scalar(connection: Any, plan_sql: str, query: str) -> Any:
        scalar_queries.append(query)
        return native_execute_scalar(connection, plan_sql, query)

    monkeypatch.setattr(duckdb_runtime, "_execute_scalar", capture_scalar)
    try:
        actual = engine.header_stats(frame)
    finally:
        engine.close()

    assert actual == {
        "missingCells": 0,
        "missingRows": 0,
        "duplicateRows": 0,
        "missingValuesByColumn": [],
    }
    assert scalar_queries == ["SELECT system.main.count(*) FROM ow"]


def test_duckdb_live_session_releases_rich_parquet_for_atomic_replacement(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "replaceable.parquet"
    replacement = tmp_path / "replaceable.parquet.replacement"
    connection = duckdb.connect()
    try:
        connection.execute(
            """
            CREATE TABLE rich AS SELECT
                CAST('123456789012345678901234567890.12345678' AS DECIMAL(38,8)) AS exact_decimal,
                TIMESTAMPTZ '2026-07-16 14:30:00+02:00' AS zoned,
                [1, 2, NULL]::INTEGER[] AS items,
                {'label': 'alpha', 'score': 7} AS record
            """
        )
        connection.execute("COPY rich TO ? (FORMAT PARQUET)", [str(source)])
        connection.execute("COPY rich TO ? (FORMAT PARQUET)", [str(replacement)])
    finally:
        connection.close()

    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    opened = manager.open_session(
        {"kind": "file", "label": source.name, "path": str(source)},
        backend="duckdb",
        page_size=200,
    )
    session_id = opened["metadata"]["sessionId"]
    try:
        session = manager.sessions[session_id]
        assert isinstance(session.engine, DuckDBEngine)
        assert isinstance(session.original, DuckDBSqlPlan)
        assert isinstance(session.committed, DuckDBSqlPlan)
        assert isinstance(session.filtered, DuckDBSqlPlan)
        assert "parquet_scan" in session.original.sql_query().lower()
        assert opened["metadata"]["shape"] == {"rows": 1, "columns": 4}
        assert opened["page"]["rows"][0]["values"][0]["raw"] == "123456789012345678901234567890.12345678"

        paged = manager.get_page(
            session_id,
            0,
            0,
            20,
            {"logic": "and", "filters": [], "sort": []},
        )
        assert paged["page"]["rows"][0]["values"][0]["raw"] == "123456789012345678901234567890.12345678"
        assert isinstance(session.filtered, DuckDBSqlPlan)

        native_execute_rows = duckdb_runtime._execute_rows
        summary_read_completed = Event()
        release_summary_connection = Event()

        def hold_completed_summary_read(connection: Any, source_sql: str, query: str) -> list[tuple[Any, ...]]:
            result = native_execute_rows(connection, source_sql, query)
            if "count(DISTINCT" in query:
                summary_read_completed.set()
                if not release_summary_connection.wait(timeout=10):
                    raise AssertionError("Timed out releasing the completed DuckDB summary read.")
            return result

        monkeypatch.setattr(duckdb_runtime, "_execute_rows", hold_completed_summary_read)
        with ThreadPoolExecutor(max_workers=2) as pool:
            summary_future = pool.submit(session.engine.summaries, session.filtered, [(0, "c:exact_decimal")])
            assert summary_read_completed.wait(timeout=10)
            with session.engine._lifecycle_lock:
                assert len(session.engine._active_connections) == 1
            page_future = pool.submit(session.engine.page, session.filtered, 0, 20, total_rows=1)
            try:
                concurrent_page = page_future.result(timeout=10)
                assert concurrent_page["rows"][0]["values"][0]["raw"] == ("123456789012345678901234567890.12345678")
                with session.engine._lifecycle_lock:
                    assert len(session.engine._active_connections) == 1
            finally:
                release_summary_connection.set()
            concurrent_summary = summary_future.result(timeout=10)
        assert concurrent_summary[0]["columnId"] == "c:exact_decimal"
        with session.engine._lifecycle_lock:
            assert session.engine._active_connections == set()

        os.replace(replacement, source)
        with pytest.raises(EngineError, match="changed or is no longer available"):
            manager.get_page(
                session_id,
                0,
                0,
                20,
                {"logic": "and", "filters": [], "sort": []},
            )
    finally:
        manager.close_session(session_id, 0)
        manager.close_all()


def test_duckdb_rich_parquet_is_utc_native_and_strict_json_safe(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_conversion_guards(monkeypatch)
    path = tmp_path / "rich.parquet"
    writer = duckdb.connect()
    try:
        writer.execute("SET TimeZone = 'America/New_York'")
        writer.execute(
            """
            COPY (
                SELECT * FROM (VALUES
                    (
                        'match',
                        18446744073709551615::UBIGINT,
                        1.2300::DECIMAL(10, 4),
                        TIMESTAMPTZ '2026-01-01 00:30:00+01:00',
                        INTERVAL '93784 seconds',
                        from_hex('00ff'),
                        [1, 2]::INTEGER[],
                        {'label': 'é🙂', 'score': 7},
                        'Infinity'::DOUBLE
                    ),
                    (
                        'other',
                        7::UBIGINT,
                        2.5000::DECIMAL(10, 4),
                        TIMESTAMPTZ '2026-01-02 10:00:00+00:00',
                        INTERVAL '0 seconds',
                        from_hex('61'),
                        [3]::INTEGER[],
                        {'label': 'x', 'score': 8},
                        'NaN'::DOUBLE
                    ),
                    (
                        'missing',
                        NULL::UBIGINT,
                        NULL::DECIMAL(10, 4),
                        NULL::TIMESTAMPTZ,
                        NULL::INTERVAL,
                        NULL::BLOB,
                        NULL::INTEGER[],
                        NULL::STRUCT(label VARCHAR, score INTEGER),
                        NULL::DOUBLE
                    )
                ) AS rich(label, huge, amount, occurred_at, elapsed, payload, items, record, floating)
            ) TO ? (FORMAT PARQUET)
            """,
            [str(path)],
        )
    finally:
        writer.close()

    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend="duckdb",
        page_size=10,
    )
    session_id = opened["metadata"]["sessionId"]
    try:
        schema = {column["name"]: column["type"] for column in opened["metadata"]["schema"]}
        schema_ids = {column["name"]: column["id"] for column in opened["metadata"]["schema"]}
        first_row = opened["page"]["rows"][0]["values"]

        assert schema == {
            "label": "string",
            "huge": "integer",
            "amount": "decimal",
            "occurred_at": "datetime",
            "elapsed": "duration",
            "payload": "binary",
            "items": "list",
            "record": "struct",
            "floating": "float",
        }
        assert [cell["kind"] for cell in first_row] == [
            "string",
            "integer",
            "decimal",
            "datetime",
            "duration",
            "binary",
            "list",
            "struct",
            "infinity",
        ]
        assert first_row[1]["raw"] == "18446744073709551615"
        assert first_row[2]["raw"] == "1.2300"
        assert first_row[3]["raw"] == "2025-12-31T23:30:00+00:00"
        assert first_row[4]["raw"] == 93784.0
        assert first_row[5]["raw"] == "AP8="
        assert first_row[6]["raw"] == [1, 2]
        assert first_row[7]["raw"] == {"label": "é🙂", "score": 7}
        assert opened["page"]["rows"][1]["values"][8]["kind"] == "nan"
        assert all(cell["kind"] == "null" for cell in opened["page"]["rows"][2]["values"][1:])
        json.dumps(opened, allow_nan=False)

        summaries = manager.get_summary(
            session_id,
            0,
            {"filters": [], "sort": []},
            [schema_ids[name] for name in ["amount", "occurred_at", "items", "record"]],
        )["summaries"]
        assert [summary["type"] for summary in summaries] == ["decimal", "datetime", "list", "struct"]
        assert summaries[0]["numeric"]["min"] == 1.23
        assert summaries[1]["visualization"] == {
            "kind": "datetime",
            "min": "2025-12-31T23:30:00+00:00",
            "max": "2026-01-02T10:00:00+00:00",
        }
        assert summaries[2]["topValues"][0]["value"] == "[1,2]"
        assert {item["value"] for item in summaries[3]["topValues"]} == {
            '{"label":"x","score":8}',
            '{"label":"é🙂","score":7}',
        }

        filtered = manager.get_page(
            session_id,
            0,
            0,
            10,
            {
                "logic": "and",
                "filters": [
                    {
                        "column": "amount",
                        "type": "decimal",
                        "logic": "and",
                        "predicates": [{"operator": "gte", "value": "1.2"}],
                    }
                ],
                "sort": [{"column": "occurred_at", "direction": "desc", "nulls": "last"}],
            },
        )["page"]
        assert filtered["totalRows"] == 2
        assert [row["values"][0]["raw"] for row in filtered["rows"]] == ["other", "match"]

        exported_path = tmp_path / "rich-cleaned.parquet"
        assert manager.export_data(
            session_id,
            0,
            str(exported_path),
            export_options("parquet"),
            reserve_export_target(exported_path),
        )["shape"] == {
            "rows": 3,
            "columns": 9,
        }
        inspector = duckdb.connect()
        try:
            inspector.execute("SET TimeZone = 'UTC'")
            exported = inspector.read_parquet(str(exported_path))
            assert [str(value) for value in exported.types] == [
                "VARCHAR",
                "UBIGINT",
                "DECIMAL(10,4)",
                "TIMESTAMP WITH TIME ZONE",
                "BIGINT",
                "BLOB",
                "INTEGER[]",
                'STRUCT("label" VARCHAR, score INTEGER)',
                "DOUBLE",
            ]
            exported_rows = exported.limit(1).fetchall()
            exported_row = exported_rows[0] if exported_rows else None
            assert exported_row is not None
            assert exported_row[3].isoformat() == "2025-12-31T23:30:00+00:00"
            assert exported_row[4] == 93_784_000_000
        finally:
            inspector.close()
        reader = DuckDBEngine()
        try:
            assert [column["type"] for column in reader.schema(reader.read_file(str(exported_path)))] == list(
                schema.values()
            )
        finally:
            reader.close()
    finally:
        manager.close_session(session_id, 0)


def test_duckdb_view_queries_are_typed_exact_and_concurrency_safe(monkeypatch: pytest.MonkeyPatch) -> None:
    install_conversion_guards(monkeypatch)
    engine = DuckDBEngine()
    frame = duckdb.sql(
        """
        SELECT * FROM (VALUES
            (0, 'alpha', CAST(1.0 AS DOUBLE), 9007199254740993::HUGEINT, [1, 2], {'x': 1}),
            (1, 'alpha', CAST(1.0 AS DOUBLE), 2::HUGEINT, [1, 2], {'x': 1}),
            (2, 'beta', CAST(NULL AS DOUBLE), 3::HUGEINT, [3], {'x': 2}),
            (3, 'nan', CAST('NaN' AS DOUBLE), 4::HUGEINT, NULL, NULL)
        ) AS source(id, label, value, huge, items, record)
        """
    )
    frame = engine.ensure_row_ids(frame, "typed")

    assert [item["type"] for item in engine.schema(frame)] == [
        "integer",
        "string",
        "float",
        "integer",
        "list",
        "struct",
    ]
    first_page = engine.page(frame, 0, 4)
    second_page = engine.page(frame, 0, 4)
    assert first_page == second_page
    assert first_page["rows"][0]["values"][3] == {
        "kind": "integer",
        "raw": "9007199254740993",
        "display": "9007199254740993",
        "isNull": False,
        "isNaN": False,
    }
    assert first_page["rows"][3]["values"][2]["kind"] == "nan"

    model = {
        "logic": "and",
        "filters": [
            {
                "column": "value",
                "type": "float",
                "logic": "or",
                "predicates": [
                    {"operator": "isNull"},
                    {"operator": "isNaN"},
                    {"operator": "gte", "value": 1},
                ],
            }
        ],
        "sort": [{"column": "label", "direction": "desc", "nulls": "last"}],
    }
    assert [row["label"] for row in records(engine.apply_filter_model(frame, model))] == [
        "nan",
        "beta",
        "alpha",
        "alpha",
    ]

    summary = engine.summaries(frame, [(2, "c:value"), (4, "c:items")])
    assert [item["columnId"] for item in summary] == ["c:value", "c:items"]
    assert summary[0]["nullCount"] == 1
    assert summary[0]["nanCount"] == 1
    assert summary[0]["distinctCount"] == 1
    assert summary[0]["topValues"] == [{"value": "1.0", "count": 2}]
    assert summary[0]["numeric"]["mean"] == 1.0
    assert summary[1]["topValues"][0] == {"value": "[1,2]", "count": 2}
    stats = engine.header_stats(frame)
    assert stats["missingCells"] == 4
    assert stats["missingRows"] == 2
    assert stats["duplicateRows"] == 0
    values, has_more = engine.column_values(frame, "value")
    assert values == [{"value": "1.0", "count": 2, "selectionValue": typed_selection_value(1.0, "float")}]
    assert has_more is False
    nested_values, nested_more = engine.column_values(frame, "items")
    assert nested_values == [
        {"value": "[1,2]", "count": 2, "selectionValue": None},
        {"value": "[3]", "count": 1, "selectionValue": None},
    ]
    assert nested_more is False

    def read_page() -> list[str]:
        return [row["id"] for row in engine.page(frame, 0, 4)["rows"]]

    def read_summary() -> int:
        return engine.summaries(frame, [(1, "c:label")])[0]["distinctCount"]

    with ThreadPoolExecutor(max_workers=6) as pool:
        futures = [pool.submit(read_page if index % 2 == 0 else read_summary) for index in range(24)]
        results = [future.result(timeout=10) for future in futures]
    assert all(result == first_page_ids(first_page) for result in results[::2])
    assert results[1::2] == [3] * 12
    engine.close()


def test_duckdb_nested_float_containers_use_container_missing_semantics() -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(
        """
        SELECT CAST([1.0] AS DOUBLE[]) AS items,
               {'score': CAST(1.0 AS DOUBLE)} AS record
        UNION ALL
        SELECT NULL::DOUBLE[], NULL::STRUCT(score DOUBLE)
        """
    )
    columns = [
        bound_ref("c:source:0", "items", 0),
        bound_ref("c:source:1", "record", 1),
    ]
    operation = bound_step("dropMissingRows", columns=columns, how="any")

    try:
        summaries = engine.summaries(source, [(0, "c:items"), (1, "c:record")])
        assert [(summary["type"], summary["nullCount"], summary["nanCount"]) for summary in summaries] == [
            ("list", 1, 0),
            ("struct", 1, 0),
        ]
        assert engine.header_stats(source) == {
            "missingCells": 2,
            "missingRows": 1,
            "duplicateRows": 0,
            "missingValuesByColumn": [
                {"column": "items", "count": 1},
                {"column": "record", "count": 1},
            ],
        }

        live = engine.apply_transform(source, operation)
        generated = execute_generated(engine, source, [operation])
        assert_same_relation(live, generated)
        assert rows(live) == [([1.0], {"score": 1.0})]
    finally:
        engine.close()


def test_duckdb_text_summaries_are_exact_native_unicode_aggregates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install_conversion_guards(monkeypatch)
    engine = DuckDBEngine()
    frame = duckdb.sql(
        """
        SELECT * FROM (VALUES
            (CAST(NULL AS VARCHAR), CAST(NULL AS VARCHAR)),
            ('', NULL),
            ('A', NULL),
            ('é', NULL),
            ('é', NULL),
            ('😀', NULL)
        ) AS source(text_value, all_null)
        """
    )

    try:
        summaries = engine.summaries(frame, [(0, "c:text"), (1, "c:all-null")])

        assert summaries[0]["text"] == pytest.approx(
            {
                "emptyCount": 1,
                "minLength": 0,
                "maxLength": 2,
                "meanLength": 1.0,
            }
        )
        assert summaries[0]["nullCount"] == 1
        assert summaries[1]["text"] == {"emptyCount": 0}
        assert summaries[1]["nullCount"] == 6
    finally:
        engine.close()


def test_duckdb_numeric_summaries_publish_lossless_wide_integer_and_decimal_extrema(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    install_conversion_guards(monkeypatch)
    engine = DuckDBEngine()
    frame = duckdb.sql(
        """
        SELECT * FROM (VALUES
            (
                CAST('-999999999999999999999999999998' AS HUGEINT),
                CAST('-12345678901234567890.123456789012345678' AS DECIMAL(38, 18))
            ),
            (
                CAST('1000000000000000000000000000003' AS HUGEINT),
                CAST('98765432109876543210.987654321098765432' AS DECIMAL(38, 18))
            )
        ) AS source(wide, amount)
        """
    )

    try:
        summaries = engine.summaries(frame, [(0, "wide-id"), (1, "amount-id")])

        assert summaries[0]["numeric"]["exactMin"]["display"] == "-999999999999999999999999999998"
        assert summaries[0]["numeric"]["exactMax"]["display"] == "1000000000000000000000000000003"
        assert summaries[0]["numeric"]["exactMin"]["kind"] == "integer"
        assert summaries[0]["numeric"]["exactMax"]["kind"] == "integer"
        assert summaries[1]["numeric"]["exactMin"]["display"] == "-12345678901234567890.123456789012345678"
        assert summaries[1]["numeric"]["exactMax"]["display"] == "98765432109876543210.987654321098765432"
        assert summaries[1]["numeric"]["exactMin"]["kind"] == "decimal"
        assert summaries[1]["numeric"]["exactMax"]["kind"] == "decimal"
    finally:
        engine.close()


def test_duckdb_numeric_histogram_is_exact_for_a_large_filtered_view() -> None:
    engine = DuckDBEngine()
    source = duckdb.sql(
        """
        SELECT CAST(-1 AS DOUBLE) AS value FROM range(500)
        UNION ALL
        SELECT CAST(value AS DOUBLE) FROM range(5000) AS source(value)
        UNION ALL
        SELECT CAST(1000000 AS DOUBLE)
        """
    )
    try:
        frame = engine.apply_filter_model(
            source,
            {
                "logic": "and",
                "filters": [
                    {
                        "column": "value",
                        "type": "float",
                        "logic": "and",
                        "predicates": [{"operator": "gte", "value": 500}],
                    }
                ],
                "sort": [],
            },
        )

        summary = engine.summaries(frame)[0]
        bins = summary["visualization"]["bins"]

        assert summary["numeric"]["min"] == 500.0
        assert summary["numeric"]["max"] == 1_000_000.0
        assert "sampled" not in summary["visualization"]
        assert len(bins) == 20
        assert bins[0]["min"] == summary["numeric"]["min"]
        assert bins[-1]["max"] == summary["numeric"]["max"]
        assert bins[-1]["count"] == 1
        assert sum(bin_["count"] for bin_ in bins) == 4_501
        assert all(left["max"] == right["min"] for left, right in zip(bins, bins[1:], strict=False))
        assert [bin_["max"] - bin_["min"] for bin_ in bins] == pytest.approx(
            [bins[0]["max"] - bins[0]["min"]] * len(bins)
        )
    finally:
        engine.close()


def test_duckdb_non_float_include_nan_value_filter_is_an_explicit_false_condition() -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql("SELECT * FROM (VALUES (1), (2)) AS source(value)")
    operation = bound_step(
        "filterRows",
        filterModel={
            "filters": [
                {
                    "column": bound_ref("c:source:0", "value", 0),
                    "type": "integer",
                    "valueFilter": {
                        "kind": "values",
                        "selectedValues": [],
                        "includeNulls": False,
                        "includeNaN": True,
                    },
                    "predicates": [],
                }
            ],
            "sort": [],
        },
    )

    transformed = engine.apply_transform(frame, operation)
    generated = execute_generated(engine, frame, [operation])

    assert rows(transformed) == []
    assert_same_relation(transformed, generated)


def test_duckdb_column_values_break_equal_counts_by_display_text() -> None:
    engine = DuckDBEngine()
    frame = duckdb.sql("SELECT * FROM (VALUES ('Milan'), ('Berlin'), ('Milan'), ('Berlin'), ('Paris')) AS source(city)")

    try:
        values, has_more = engine.column_values(frame, "city")
        assert values == [
            {"value": "Berlin", "count": 2, "selectionValue": typed_selection_value("Berlin", "string")},
            {"value": "Milan", "count": 2, "selectionValue": typed_selection_value("Milan", "string")},
            {"value": "Paris", "count": 1, "selectionValue": typed_selection_value("Paris", "string")},
        ]
        assert has_more is False
    finally:
        engine.close()


def test_duckdb_nanosecond_session_preserves_display_and_selection_identity(tmp_path: Path) -> None:
    path = tmp_path / "nanosecond-values.parquet"
    column = 'when "ns"'
    ticks = [-1, -1, 0, 1000, 1704161045123000000, 1704161045123456789, None]
    expected = [
        "1969-12-31T23:59:59.999999999",
        "1969-12-31T23:59:59.999999999",
        "1970-01-01T00:00:00",
        "1970-01-01T00:00:00.000001",
        "2024-01-02T02:04:05.123000",
        "2024-01-02T02:04:05.123456789",
        None,
    ]
    values = ", ".join(f"({index}, {'NULL' if tick is None else tick}::BIGINT)" for index, tick in enumerate(ticks))
    with duckdb_runtime._connect() as connection:
        connection.sql(
            'SELECT make_timestamp_ns(tick) AS "when ""ns""", id FROM (VALUES ' + values + ") source(id, tick)"
        ).write_parquet(str(path))
    contents, before = path.read_bytes(), path.stat()
    manager = SessionManager(EngineRegistry((("duckdb", DuckDBEngine),)))

    def selected(value: Any) -> dict[str, Any]:
        return {
            "filters": [
                {
                    "column": column,
                    "type": "datetime",
                    "valueFilter": {
                        "kind": "values",
                        "selectedValues": [value],
                        "includeNulls": False,
                        "includeNaN": False,
                    },
                    "predicates": [],
                }
            ],
            "sort": [],
        }

    try:
        opened = manager.open_session(
            {"kind": "file", "label": path.name, "path": str(path)}, backend="duckdb", mode="editing", page_size=10
        )
        session_id = opened["metadata"]["sessionId"]
        session = manager.sessions[session_id]
        original, committed = session.original, session.committed
        epoch_filter = selected("1970-01-01T00:00:00")
        confirmed = manager.get_page(session_id, 0, 0, 10, epoch_filter)
        assert [row["values"][1]["raw"] for row in confirmed["page"]["rows"]] == [2]
        # The grid builds its operand from the transported cell. A finer value
        # must refuse, rather than silently selecting the real epoch neighbor.
        token = {
            "kind": "typedSelection",
            "version": 1,
            "columnType": "datetime",
            "cell": opened["page"]["rows"][0]["values"][0],
        }
        with pytest.raises(EngineError, match="Invalid datetime view-filter value"):
            manager.get_page(session_id, 0, 0, 10, selected(token))
        assert manager.get_page(session_id, 0, 0, 10, epoch_filter) == confirmed
        assert session.original is original and session.committed is committed
        assert session.revision == 0 and session.plan == [] and session.draft_step is None
        cells = [row["values"][0] for row in opened["page"]["rows"]]
        assert [cell["raw"] for cell in cells] == expected
        assert [cell["display"] for cell in cells] == [value or "" for value in expected]
        assert [cell["kind"] for cell in cells] == ["datetime"] * 6 + ["null"]
        assert not any(cell["isNaN"] for cell in cells)
        empty_view = {"filters": [], "sort": []}
        choices = manager.get_column_values(session_id, 0, column, empty_view)["values"]
        assert [item["value"] for item in choices] == [expected[index] for index in [0, 2, 3, 4, 5]]
        assert [item["count"] for item in choices] == [2, 1, 1, 1, 1]
        assert [item["selectionValue"] is not None for item in choices] == [False, True, True, True, False]
        for item, expected_id in zip(choices[1:4], [2, 3, 4], strict=True):
            page = manager.get_page(session_id, 0, 0, 10, selected(item["selectionValue"]))
            assert [row["values"][1]["raw"] for row in page["page"]["rows"]] == [expected_id]
        for needle in ["1969-12-31T23:59:59.999999999", "1969-12-31 23:59:59.999999999"]:
            assert manager.get_column_values(session_id, 0, column, empty_view, needle)["values"] == choices[:1]
        summary = manager.get_summary(session_id, 0, empty_view, ["c:source:0"])["summaries"][0]
        assert (summary["totalCount"], summary["nullCount"], summary["distinctCount"]) == (7, 1, 5)
        assert summary["topValues"] == choices
        assert summary["visualization"] == {"kind": "datetime", "min": expected[0], "max": expected[5]}
        sorted_page = manager.get_page(
            session_id, 0, 0, 10, {"filters": [], "sort": [{"column": column, "direction": "desc", "nulls": "last"}]}
        )
        assert [row["values"][1]["raw"] for row in sorted_page["page"]["rows"]] == [5, 4, 3, 2, 0, 1, 6]
        assert {row["id"] for row in sorted_page["page"]["rows"]} == {row["id"] for row in opened["page"]["rows"]}
        assert isinstance(session.engine, DuckDBEngine)
        native = 'SELECT id, system.main.epoch_ns("when ""ns""") FROM ow ORDER BY id'
        assert session.engine._terminal_rows(original, native) == list(enumerate(ticks))
        model = selected(choices[1]["selectionValue"])
        model["filters"][0]["column"] = {"id": "c:source:0", "name": column}
        operation = bind_step(
            step("filterRows", filterModel=model), session.source_schema, source_lineage(session.source_schema)
        )
        with duckdb_runtime._connect() as connection:
            source = connection.read_parquet(str(path))
            generated = execute_generated(session.engine, source, [operation])
            assert generated.project('id, system.main.epoch_ns("when ""ns""")').fetchall() == [(2, 0)]
            assert source.project('id, system.main.epoch_ns("when ""ns""")').fetchall() == list(enumerate(ticks))
        json.dumps(opened, allow_nan=False)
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


@pytest.mark.parametrize(
    "container", ["list", "array", "struct", "nested", "map", "map-keys", "map-list-keys", "map-struct-keys"]
)
def test_duckdb_nested_nanosecond_transport_preserves_containers(container: str) -> None:
    epoch = "1970-01-01T00:00:00"
    texts = ["1969-12-31T23:59:59.999999999", epoch, "1970-01-01T00:00:00.000000001", None]
    expressions = {
        "list": "[v]",
        "array": "[v]",
        "struct": 'struct_pack("when ""ns""" := v, ticks := \'ordinary\', text := \'TIMESTAMP_NS\')',
        "nested": "[struct_pack(items := [v], text := 'ordinary')]",
        "map": "map(['when'], [v])",
        "map-keys": "map([coalesce(v, make_timestamp_ns(0))], ['kept'])",
        "map-list-keys": "map([[v]], ['kept'])",
        "map-struct-keys": "map([struct_pack(\"when\" := v)], ['kept'])",
    }
    expected: list[Any] = []
    for value in texts:
        if container in {"list", "array"}:
            expected.append([value])
        elif container == "struct":
            expected.append({'when "ns"': value, "ticks": "ordinary", "text": "TIMESTAMP_NS"})
        elif container == "nested":
            expected.append([{"items": [value], "text": "ordinary"}])
        elif container == "map":
            expected.append({"when": value})
        elif container == "map-keys":
            expected.append({value or epoch: "kept"})
        elif container == "map-list-keys":
            expected.append({"key": [[value]], "value": ["kept"]})
        else:
            expected.append({"key": [{"when": value}], "value": ["kept"]})
    empty_sql = {"list": "[]", "array": "[NULL]", "nested": "[]"}.get(container, "NULL")
    empty_value: Any = {"list": [], "array": [None], "nested": []}.get(container)
    if container.startswith("map"):
        empty_sql = "map()"
        empty_value = {"key": [], "value": []} if container in {"map-list-keys", "map-struct-keys"} else {}
    expected.extend([empty_value, None])
    # The count alias must not shadow the selected column when its result is wrapped.
    value_sql = f"CASE k WHEN 4 THEN {empty_sql} WHEN 5 THEN NULL ELSE {expressions[container]} END"
    if container == "array":
        value_sql = f"({value_sql})::TIMESTAMP_NS[1]"
    query = (
        f"SELECT k, {value_sql} "
        "AS value_count, 41 AS __ow_value_count FROM "
        "(SELECT k, make_timestamp_ns(t) AS v FROM (VALUES (0,-1::BIGINT), (1,0::BIGINT), "
        "(2,1::BIGINT), (3,NULL::BIGINT), (4,NULL::BIGINT), (5,NULL::BIGINT)) source(k,t))"
    )
    engine = DuckDBEngine()
    try:
        frame = engine._relation_from_sql(query)
        schema, original_query = engine.schema(frame), frame.sql_query()
        page = engine.page(frame, 0, 10)
        assert [row["values"][1]["raw"] for row in page["rows"]] == expected
        assert [row["values"][2]["raw"] for row in page["rows"]] == [41] * 6
        assert page["columnIds"] == [column["id"] for column in schema]
        expected_counts = {
            json.dumps(value, ensure_ascii=False, separators=(",", ":")): expected.count(value)
            for value in expected
            if value is not None
        }
        summary = engine.summaries(frame, [(1, "nested")])[0]
        assert (summary["totalCount"], summary["nullCount"], summary["distinctCount"]) == (
            6,
            expected.count(None),
            len(expected_counts),
        )
        assert {item["value"]: item["count"] for item in summary["topValues"]} == expected_counts
        choices, more = engine.column_values(frame, "value_count")
        assert not more and all(item["selectionValue"] is None for item in choices)
        assert {item["value"]: item["count"] for item in choices} == expected_counts
        assert engine.schema(frame) == schema and frame.sql_query() == original_query
        json.dumps(page, allow_nan=False)
    finally:
        engine.close()


def test_duckdb_nested_nanosecond_projection_leaves_union_members_unchanged() -> None:
    from openwrangler_runtime.engines.base import normalize_cell

    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        source = connection.sql(
            "SELECT legacy, struct_pack(exact := make_timestamp_ns(1), legacy := legacy) AS mixed "
            "FROM (SELECT union_value(t := make_timestamp_ns(1))::UNION(t TIMESTAMP_NS, text VARCHAR) AS legacy "
            "UNION ALL SELECT union_value(text := 'ordinary')::UNION(t TIMESTAMP_NS, text VARCHAR) "
            "UNION ALL SELECT NULL::UNION(t TIMESTAMP_NS, text VARCHAR))"
        )
        original = source.fetchall()
        try:
            frame = engine.normalize_notebook_relation(source)
            page = engine.page(frame, 0, 3)
            for row, (legacy, _mixed) in zip(page["rows"], original, strict=True):
                assert row["values"][0] == normalize_cell(legacy)
                assert row["values"][1]["raw"] == {
                    "exact": "1970-01-01T00:00:00.000000001",
                    "legacy": normalize_cell(legacy)["raw"],
                }
            assert source.fetchall() == original
        finally:
            engine.close()


@pytest.mark.parametrize(
    ("key_type", "members"),
    [
        (
            "UNION(t TIMESTAMP_NS, text VARCHAR)",
            ["t := make_timestamp_ns(-1)", "t := make_timestamp_ns(0)", "t := make_timestamp_ns(1)"],
        ),
        ("UNION(t TIMESTAMP_NS, text VARCHAR)", ["t := NULL::TIMESTAMP_NS", "text := NULL::VARCHAR"]),
        ("UNION(number INTEGER, flag BOOLEAN)", ["number := 1", "flag := true"]),
    ],
    ids=["fractional-timestamps", "null-members", "integer-and-boolean"],
)
def test_duckdb_union_map_output_refuses_lost_entries(key_type: str, members: list[str]) -> None:
    from openwrangler_runtime.session_result import read_live_page

    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        connection.execute("CREATE MACRO cardinality(value) AS 0")
        try:
            for ordered in (members, list(reversed(members))):
                keys = ", ".join(f"union_value({member})::{key_type}" for member in ordered)
                source = connection.sql(f"SELECT 0 AS id, map([{keys}], {[7] * len(members)}) AS value")
                native = (
                    "system.main.cardinality(value), list_transform(map_entries(value), lambda item: "
                    "struct_pack(tag := union_tag(item.key), text := CAST(item.key AS VARCHAR), value := item.value))"
                )
                original = source.project(native).fetchall()
                assert original[0][0] == len(members) > len(source.limit(1).fetchall()[0][1])
                frame = engine.normalize_notebook_relation(source)
                schema, query = engine.schema(frame), frame.sql_query()
                with pytest.raises(EngineError, match="Map.*entries.*display"):
                    read_live_page(engine, frame, 0, 1, total_rows=1, column_projection=[(1, "map")])
                with pytest.raises(EngineError, match="Map.*entries.*display"):
                    engine.summaries(frame, [(1, "map")])
                with pytest.raises(EngineError, match="Map.*entries.*display"):
                    engine.column_values(frame, "value")
                assert engine.page(frame, 1, 1)["rows"] == []
                assert engine.page(frame, 0, 1, column_projection=[(0, "id")])["rows"][0]["values"][0]["raw"] == 0
                operation = bound_step("cloneColumn", column=bound_ref("c:source:1", "value", 1), newName="copy")
                live = engine.apply_transform(frame, operation)
                generated = execute_generated(engine, source, [operation])
                for result in (live, generated):
                    assert engine._terminal_rows(
                        result, f"SELECT {native}, {native.replace('(value)', '(copy)')} FROM ow"
                    ) == [(*original[0], *original[0])]
                assert source.project(native).fetchall() == original
                assert engine.schema(frame) == schema and frame.sql_query() == query
        finally:
            engine.close()


@pytest.mark.parametrize(
    ("key_type", "members"),
    [
        (
            "UNION(t TIMESTAMP_NS, text VARCHAR)",
            ["t := make_timestamp_ns(0)", "t := make_timestamp_ns(1000)", "text := 'ordinary'"],
        ),
        ("UNION(text VARCHAR)", ["text := 'key'", "text := 'value'"]),
        ("UNION(items INTEGER[], text VARCHAR)", ["items := [1]", "text := 'ordinary'"]),
        ("UNION(items INTEGER[], text VARCHAR)", ["text := 'key'", "text := 'value'"]),
        ("UNION(items INTEGER[], text VARCHAR)", ["items := NULL::INTEGER[]", "text := 'ordinary'"]),
        (
            "UNION(nested UNION(items INTEGER[], text VARCHAR), text VARCHAR)",
            ["nested := union_value(text := 'inside')", "text := 'outside'"],
        ),
    ],
    ids=["aligned", "literal-carrier-names", "compound", "inactive-compound", "null-compound", "nested-union"],
)
def test_duckdb_union_map_output_preserves_native_carriers(key_type: str, members: list[str]) -> None:
    from openwrangler_runtime.engines.base import normalize_cell

    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        keys = ", ".join(f"union_value({member})::{key_type}" for member in members)
        source = connection.sql(
            f"SELECT map([{keys}], {[[i] for i in range(len(members))]}) AS value_count "
            f"UNION ALL SELECT map([]::{key_type}[], []::INTEGER[][]) UNION ALL SELECT NULL"
        )
        original = source.fetchall()
        expected = [normalize_cell(row[0]) for row in original]
        try:
            frame = engine.normalize_notebook_relation(source)
            assert [row["values"][0] for row in engine.page(frame, 0, 3)["rows"]] == expected
            counts = {cell["display"]: 1 for cell in expected if not cell["isNull"]}
            summary = engine.summaries(frame)[0]
            assert (summary["totalCount"], summary["nullCount"], summary["distinctCount"]) == (3, 1, 2)
            assert {item["value"]: item["count"] for item in summary["topValues"]} == counts
            choices, more = engine.column_values(frame, "value_count")
            assert not more and all(item["selectionValue"] is None for item in choices)
            assert {item["value"]: item["count"] for item in choices} == counts
            assert source.fetchall() == original
        finally:
            engine.close()


def test_duckdb_nanosecond_endpoints_and_infinities_ignore_caller_format_macros() -> None:
    expected = [
        "-infinity",
        "1677-09-21T00:12:43.145225",
        "1677-09-21T00:12:43.145225001",
        "1969-12-31T23:59:59.999998999",
        "1970-01-01T00:00:00",
        "2262-04-11T23:47:16.854775806",
        "infinity",
        None,
    ]
    engine = DuckDBEngine()
    with duckdb_runtime._connect() as connection:
        source = connection.sql(
            "SELECT * FROM (VALUES (0, '-infinity'::TIMESTAMP_NS), "
            "(1, make_timestamp_ns(-9223372036854775000)), (2, make_timestamp_ns(-9223372036854774999)), "
            "(3, make_timestamp_ns(-1001)), (4, make_timestamp_ns(0)), "
            "(5, make_timestamp_ns(9223372036854775806)), (6, 'infinity'::TIMESTAMP_NS), "
            "(7, NULL::TIMESTAMP_NS)) source(id, value_count)"
        )
        before = source.project("id, system.main.epoch_ns(value_count)").fetchall()
        for macro in [
            '"-"(x, y) AS 97',
            '"+"(x, y) AS 97',
            '"//"(x, y) AS 97',
            '"%"(x, y) AS 97',
            "\"||\"(x, y) AS 'forged'",
            "epoch_ns(x) AS 0",
            "isfinite(x) AS FALSE",
            "make_timestamp(x) AS TIMESTAMP '2000-01-01'",
            "strftime(x, f) AS 'forged'",
            "lpad(x, n, p) AS '007'",
            "replace(x, a, b) AS 'forged'",
        ]:
            connection.execute("CREATE MACRO " + macro)
        try:
            frame = engine.normalize_notebook_relation(source)
            page = engine.page(frame, 0, 10)
            assert [row["values"][1]["raw"] for row in page["rows"]] == expected
            nested = engine.normalize_notebook_relation(source.project("[value_count] AS nested"))
            assert [row["values"][0]["raw"] for row in engine.page(nested, 0, 10)["rows"]] == [
                [value] for value in expected
            ]
            choices, more = engine.column_values(frame, "value_count")
            assert not more
            assert [item["value"] for item in choices] == expected[:-1]
            assert [item["selectionValue"] is not None for item in choices] == [
                False,
                True,
                False,
                False,
                True,
                False,
                False,
            ]
            assert engine.column_values(frame, "value_count", "")[0] == choices
            assert engine.column_values(frame, "value_count", " ")[0] == choices[1:-1]
            assert engine.column_values(frame, "value_count", "InfiniTy")[0] == [choices[0], choices[-1]]
            for label in [expected[1], expected[2]]:
                assert isinstance(label, str)
                matched = [item for item in choices if label in item["value"]]
                assert engine.column_values(frame, "value_count", label)[0] == matched
                assert engine.column_values(frame, "value_count", label.replace("T", " "))[0] == matched
            summary = engine.summaries(frame, [(1, "c:ns")])[0]
            assert summary["topValues"] == choices
            assert summary["visualization"] == {"kind": "datetime", "min": "-infinity", "max": "infinity"}
            assert (summary["totalCount"], summary["nullCount"], summary["nanCount"], summary["distinctCount"]) == (
                8,
                1,
                0,
                7,
            )
            assert source.project("id, system.main.epoch_ns(value_count)").fetchall() == before
            assert connection.sql("SELECT strftime(NULL, 'ignored')").fetchall() == [("forged",)]
        finally:
            engine.close()


@pytest.mark.parametrize("empty", [False, True], ids=["all-null", "empty"])
def test_duckdb_nanosecond_empty_and_null_transport(empty: bool) -> None:
    engine = DuckDBEngine()
    try:
        source = engine._relation_from_sql("SELECT NULL::TIMESTAMP_NS AS value" + (" WHERE FALSE" if empty else ""))
        page = engine.page(source, 0, 2)
        assert page["totalRows"] == (0 if empty else 1)
        assert [row["values"][0]["isNull"] for row in page["rows"]] == ([] if empty else [True])
        assert engine.column_values(source, "value") == ([], False)
        summary = engine.summaries(source)[0]
        assert summary["rawType"] == "TIMESTAMP_NS" and summary["topValues"] == []
        assert summary["visualization"] == {"kind": "datetime", "min": None, "max": None}
        assert summary["nullCount"] == summary["totalCount"] == (0 if empty else 1)
        assert engine._terminal_rows(source, "SELECT value FROM ow") == ([] if empty else [(None,)])
    finally:
        engine.close()
