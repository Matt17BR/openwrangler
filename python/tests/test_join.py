from __future__ import annotations

import datetime as dt
from decimal import Decimal
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from generated_code_test_support import (
    assert_readable_python,
    assert_same_result,
    engine_for,
    execute_generated,
)

from openwrangler_runtime._column_binding import ColumnBindingError, bind_step
from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.join_tables import (
    JOIN_OUTPUT_TYPES,
    MAX_JOIN_OUTPUT_ROWS,
    check_join_output_rows,
    format_join_warning,
    validate_join_tables_params,
)
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import OperationError, validate_step
from openwrangler_runtime.session import SessionManager

VARIANTS = [("pandas", False), ("polars", False), ("polars", True), ("duckdb", False)]
JOIN_TYPES = ["inner", "left", "right", "full", "semi", "anti"]

LEFT_ORDERED = pa.table(
    {
        "id": pa.array([1, 2, 3, 4, 5], pa.int64()),
        "key": pa.array(["a", "b", "b", None, "c"], pa.string()),
        "value": pa.array([10, 20, 30, 40, 50], pa.int64()),
        "note": pa.array(["l1", "l2", "l3", "l4", "l5"], pa.string()),
    }
)
RIGHT_ORDERED = pa.table(
    {
        "key": pa.array(["a", "b", "b", "d", None, "c"], pa.string()),
        "amount": pa.array([7, 8, 9, 11, 12, 13], pa.int64()),
        "tag": pa.array(["ra", "rb1", "rb2", "rd", "r-null", "rc"], pa.string()),
    }
)


def _read(engine: Any, engine_name: str, lazy: bool, path: Path) -> Any:
    frame = engine.read_file(str(path))
    if engine_name == "polars":
        return frame.lazy() if lazy else frame.collect()
    return frame


def _bound(
    engine: Any,
    frame: Any,
    join_type: str,
    keys: list[tuple[str, str]],
    outputs: list[tuple[str, str]],
    *,
    file: dict[str, str] | None = None,
    variable: str | None = None,
) -> dict[str, Any]:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    references = {column["name"]: column for column in lineage}
    assert (file is None) != (variable is None)
    params: dict[str, Any] = {
        "joinType": join_type,
        **({"file": file} if file is not None else {"variable": variable}),
        "keys": [{"column": references[left], "rightColumn": right} for left, right in keys],
        "columns": [{"rightColumn": right, "newColumn": new} for right, new in outputs],
    }
    public = validate_step({"id": "join-1", "kind": "joinTables", "params": params})
    return bind_step(public, schema, lineage)


def _cells(engine: Any, frame: Any, names: list[str]) -> list[list[str | None]]:
    schema = engine.schema(frame)
    positions = [next(column["position"] for column in schema if column["name"] == name) for name in names]
    rows = engine.page(frame, 0, 1_000)["rows"]
    return [
        [
            None if cell["isNull"] else "NaN" if cell.get("isNaN") else cell["display"]
            for cell in (row["values"][position] for position in positions)
        ]
        for row in rows
    ]


def _types(engine: Any, frame: Any, names: list[str]) -> list[str]:
    by_name = {column["name"]: column["type"] for column in engine.schema(frame)}
    return [by_name[name] for name in names]


def _live_and_generated(
    engine_name: str,
    lazy: bool,
    left_path: Path,
    params: dict[str, Any],
    tmp_path: Path,
    *,
    source: dict[str, Any] | None = None,
    live_variables: dict[str, Any] | None = None,
) -> tuple[Any, Any, Any]:
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(engine, frame, **params)
        if source is None:
            live = engine.apply_transform(frame, bound)
        else:
            with engine.session_source(source):
                live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        assert_readable_python(code, [bound])
        generated = execute_generated(engine, frame, code, tmp_path, live_variables=live_variables)
        assert_same_result(engine, live, generated)
        return engine, live, generated
    finally:
        engine.close()


def _expected_rows(join_type: str) -> tuple[list[str], list[list[str | None]]]:
    if join_type == "inner":
        return (
            ["id", "key", "value", "note", "right_amount", "right_tag"],
            [
                ["1", "a", "10", "l1", "7", "ra"],
                ["2", "b", "20", "l2", "8", "rb1"],
                ["2", "b", "20", "l2", "9", "rb2"],
                ["3", "b", "30", "l3", "8", "rb1"],
                ["3", "b", "30", "l3", "9", "rb2"],
                ["5", "c", "50", "l5", "13", "rc"],
            ],
        )
    if join_type == "left":
        return (
            ["id", "key", "value", "note", "right_amount", "right_tag"],
            [
                ["1", "a", "10", "l1", "7", "ra"],
                ["2", "b", "20", "l2", "8", "rb1"],
                ["2", "b", "20", "l2", "9", "rb2"],
                ["3", "b", "30", "l3", "8", "rb1"],
                ["3", "b", "30", "l3", "9", "rb2"],
                ["4", None, "40", "l4", None, None],
                ["5", "c", "50", "l5", "13", "rc"],
            ],
        )
    if join_type == "right":
        return (
            ["id", "key", "value", "note", "right_amount", "right_tag"],
            [
                ["1", "a", "10", "l1", "7", "ra"],
                ["2", "b", "20", "l2", "8", "rb1"],
                ["2", "b", "20", "l2", "9", "rb2"],
                ["3", "b", "30", "l3", "8", "rb1"],
                ["3", "b", "30", "l3", "9", "rb2"],
                ["5", "c", "50", "l5", "13", "rc"],
                [None, "d", None, None, "11", "rd"],
                [None, None, None, None, "12", "r-null"],
            ],
        )
    if join_type == "full":
        return (
            ["id", "key", "value", "note", "right_amount", "right_tag"],
            [
                ["1", "a", "10", "l1", "7", "ra"],
                ["2", "b", "20", "l2", "8", "rb1"],
                ["2", "b", "20", "l2", "9", "rb2"],
                ["3", "b", "30", "l3", "8", "rb1"],
                ["3", "b", "30", "l3", "9", "rb2"],
                ["4", None, "40", "l4", None, None],
                ["5", "c", "50", "l5", "13", "rc"],
                [None, "d", None, None, "11", "rd"],
                [None, None, None, None, "12", "r-null"],
            ],
        )
    if join_type == "semi":
        return (
            ["id", "key", "value", "note"],
            [
                ["1", "a", "10", "l1"],
                ["2", "b", "20", "l2"],
                ["3", "b", "30", "l3"],
                ["5", "c", "50", "l5"],
            ],
        )
    return (
        ["id", "key", "value", "note"],
        [["4", None, "40", "l4"]],
    )


@pytest.mark.parametrize("join_type", JOIN_TYPES)
@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_all_join_types_order_coalesce_and_ignore_null_keys(
    engine_name: str, lazy: bool, join_type: str, tmp_path: Path
) -> None:
    left_path = tmp_path / f"left-{engine_name}-{lazy}.parquet"
    right_path = tmp_path / f"right-{engine_name}-{lazy}.parquet"
    pq.write_table(LEFT_ORDERED, left_path)
    pq.write_table(RIGHT_ORDERED, right_path)
    outputs = [] if join_type in {"semi", "anti"} else [("amount", "right_amount"), ("tag", "right_tag")]
    names, expected = _expected_rows(join_type)
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(
            engine,
            frame,
            join_type,
            [("key", "key")],
            outputs,
            file={"path": str(right_path), "format": "parquet"},
        )
        live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        assert_readable_python(code, [bound])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        for result in (live, generated):
            assert _cells(engine, result, names) == expected
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_join_keys_cover_string_integer_boolean_and_date_with_null_unmatched(
    engine_name: str, lazy: bool, tmp_path: Path
) -> None:
    day = dt.date(2026, 1, 2)
    other_day = dt.date(2026, 1, 3)
    cases = [
        (
            "string",
            pa.table({"key": pa.array(["A", "a", "é", None], pa.string())}),
            pa.table(
                {
                    "key": pa.array(["a", "é"], pa.string()),
                    "hit": pa.array(["lower a", "combining e"], pa.string()),
                }
            ),
            [[None], ["lower a"], ["combining e"], [None]],
        ),
        (
            "integer",
            pa.table({"key": pa.array([1, 7, None, 2], pa.int32())}),
            pa.table({"key": pa.array([7, 2], pa.int64()), "hit": pa.array(["seven", "two"], pa.string())}),
            [[None], ["seven"], [None], ["two"]],
        ),
        (
            "boolean",
            pa.table({"key": pa.array([True, False, None], pa.bool_())}),
            pa.table({"key": pa.array([False], pa.bool_()), "hit": pa.array(["no"], pa.string())}),
            [[None], ["no"], [None]],
        ),
        (
            "date",
            pa.table({"key": pa.array([other_day, day, None], pa.date32())}),
            pa.table({"key": pa.array([day], pa.date32()), "hit": pa.array(["second"], pa.string())}),
            [[None], ["second"], [None]],
        ),
    ]
    for case, left_table, right_table, expected in cases:
        left_path = tmp_path / f"{case}-left-{engine_name}-{lazy}.parquet"
        right_path = tmp_path / f"{case}-right-{engine_name}-{lazy}.parquet"
        pq.write_table(left_table, left_path)
        pq.write_table(right_table, right_path)
        engine = engine_for(engine_name)
        try:
            frame = _read(engine, engine_name, lazy, left_path)
            bound = _bound(
                engine,
                frame,
                "left",
                [("key", "key")],
                [("hit", "hit")],
                file={"path": str(right_path), "format": "parquet"},
            )
            live = engine.apply_transform(frame, bound)
            code = engine.compile_plan([bound])
            generated = execute_generated(engine, frame, code, tmp_path)
            assert_same_result(engine, live, generated)
            for result in (live, generated):
                assert _cells(engine, result, ["hit"]) == expected
        finally:
            engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_composite_join_keys_require_every_part(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    day = dt.date(2026, 1, 2)
    left = pa.table(
        {
            "name": pa.array(["a", "a", "b", None, "a"], pa.string()),
            "flag": pa.array([True, False, True, True, None], pa.bool_()),
            "day": pa.array([day, day, day, day, day], pa.date32()),
        }
    )
    right = pa.table(
        {
            "name": pa.array(["a", "a", "b", None, "a"], pa.string()),
            "flag": pa.array([True, False, False, True, None], pa.bool_()),
            "day": pa.array([day, day, day, day, day], pa.date32()),
            "value": pa.array([1, 2, 3, 4, 5], pa.int64()),
        }
    )
    left_path = tmp_path / f"composite-left-{engine_name}-{lazy}.parquet"
    right_path = tmp_path / f"composite-right-{engine_name}-{lazy}.parquet"
    pq.write_table(left, left_path)
    pq.write_table(right, right_path)
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(
            engine,
            frame,
            "left",
            [("name", "name"), ("flag", "flag"), ("day", "day")],
            [("value", "value")],
            file={"path": str(right_path), "format": "parquet"},
        )
        live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        for result in (live, generated):
            assert _cells(engine, result, ["value"]) == [["1"], ["2"], [None], [None], [None]]
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_every_supported_output_type_matches_live_and_generated(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    left = pa.table({"key": pa.array([2, 1], pa.int64())})
    right = pa.table(
        {
            "key": pa.array([1, 2], pa.int64()),
            "label": pa.array(["one", "two"], pa.string()),
            "count": pa.array([10, 20], pa.int64()),
            "ratio": pa.array([1.5, float("nan")], pa.float64()),
            "amount": pa.array([Decimal("1.23"), None], pa.decimal128(18, 2)),
            "ok": pa.array([True, False], pa.bool_()),
            "day": pa.array([dt.date(2026, 1, 2), None], pa.date32()),
            "at": pa.array([dt.datetime(2026, 1, 2, 3, 4, 5, 123456), None], pa.timestamp("us")),
            "elapsed": pa.array([dt.timedelta(seconds=5), None], pa.duration("us")),
        }
    )
    assert {
        "string",
        "integer",
        "float",
        "decimal",
        "boolean",
        "date",
        "datetime",
        "duration",
    } == JOIN_OUTPUT_TYPES
    left_path = tmp_path / f"types-left-{engine_name}-{lazy}.parquet"
    right_path = tmp_path / f"types-right-{engine_name}-{lazy}.parquet"
    pq.write_table(left, left_path)
    pq.write_table(right, right_path)
    output_names = ["label", "count", "ratio", "amount", "ok", "day", "at", "elapsed"]
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(
            engine,
            frame,
            "inner",
            [("key", "key")],
            [(name, name) for name in output_names],
            file={"path": str(right_path), "format": "parquet"},
        )
        live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        assert_readable_python(code, [bound])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        for result in (live, generated):
            assert _types(engine, result, ["key", *output_names]) == [
                "integer",
                "string",
                "integer",
                "float",
                "decimal",
                "boolean",
                "date",
                "datetime",
                "duration",
            ]
            rows = _cells(engine, result, ["key", "label", "count", "ratio", "amount"])
            assert rows[0][:3] == ["2", "two", "20"]
            assert rows[0][3] == "NaN"
            assert rows[0][4] is None
            assert rows[1][:3] == ["1", "one", "10"]
            assert rows[1][3] == "1.5"
            assert rows[1][4] == "1.23"
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_header_only_csv_join_file_keeps_left_rows_and_typed_nulls(
    engine_name: str, lazy: bool, tmp_path: Path
) -> None:
    left = pa.table({"key": pa.array(["a", "b", None], pa.string()), "value": pa.array([1, 2, 3], pa.int64())})
    left_path = tmp_path / f"header-left-{engine_name}-{lazy}.parquet"
    right_path = tmp_path / "header-only-lookup.csv"
    pq.write_table(left, left_path)
    right_path.write_text("key,amount,tag\n", encoding="utf-8")
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(
            engine,
            frame,
            "left",
            [("key", "key")],
            [("amount", "right_amount"), ("tag", "right_tag")],
            file={"path": str(right_path), "format": "csv"},
        )
        live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
        for result in (live, generated):
            assert _cells(engine, result, ["key", "value", "right_amount", "right_tag"]) == [
                ["a", "1", None, None],
                ["b", "2", None, None],
                [None, "3", None, None],
            ]
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_join_output_guard_refuses_before_materializing(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    left = pa.table({"key": pa.array(["k"] * 2_500, pa.string())})
    right = pa.table({"key": pa.array(["k"] * 2_001, pa.string()), "value": pa.array([1] * 2_001, pa.int64())})
    left_path = tmp_path / f"oom-left-{engine_name}-{lazy}.parquet"
    right_path = tmp_path / f"oom-right-{engine_name}-{lazy}.parquet"
    pq.write_table(left, left_path)
    pq.write_table(right, right_path)
    predicted = 2_500 * 2_001
    assert predicted > MAX_JOIN_OUTPUT_ROWS
    message = (
        f"Join would produce {predicted:,} rows, exceeding the limit of {MAX_JOIN_OUTPUT_ROWS:,}. "
        "Filter the inputs or choose a different join type before trying again."
    )
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(
            engine,
            frame,
            "inner",
            [("key", "key")],
            [("value", "value")],
            file={"path": str(right_path), "format": "parquet"},
        )
        with pytest.raises(EngineError, match="exceeding the limit of 5,000,000"):
            engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        with pytest.raises(ValueError, match="exceeding the limit of 5,000,000"):
            execute_generated(engine, frame, code, tmp_path)
        with pytest.raises(ValueError, match=message.replace("(", r"\(").replace(")", r"\)")):
            check_join_output_rows(predicted)
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_join_refuses_incompatible_keys_outputs_and_collisions(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    left = pa.table(
        {
            "id": pa.array([1, 2], pa.int64()),
            "key": pa.array(["a", "b"], pa.string()),
            "value": pa.array([10, 20], pa.int64()),
            "ratio": pa.array([1.5, 2.5], pa.float64()),
            "straße": pa.array(["x", "y"], pa.string()),
        }
    )
    right = pa.table(
        {
            "key": pa.array(["a", "b"], pa.string()),
            "bad_key": pa.array([1, 2], pa.int64()),
            "value": pa.array([30, 40], pa.int64()),
            "nested": pa.array([{"city": "Paris"}, {"city": "Berlin"}], pa.struct([("city", pa.string())])),
        }
    )
    left_path = tmp_path / f"refuse-left-{engine_name}-{lazy}.parquet"
    right_path = tmp_path / f"refuse-right-{engine_name}-{lazy}.parquet"
    pq.write_table(left, left_path)
    pq.write_table(right, right_path)
    file = {"path": str(right_path), "format": "parquet"}
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(engine, frame, "inner", [("key", "bad_key")], [], file=file)
        with pytest.raises(EngineError, match="Key columns must have the same type"):
            engine.apply_transform(frame, bound)
        bound = _bound(engine, frame, "inner", [("key", "key")], [("nested", "nested_copy")], file=file)
        with pytest.raises(EngineError, match="which can't be added"):
            engine.apply_transform(frame, bound)
        with pytest.raises(ColumnBindingError, match="already has a column named|collides"):
            _bound(engine, frame, "inner", [("key", "key")], [("value", "Strasse")], file=file)
        reference = next(entry for entry in source_lineage(engine.schema(frame)) if entry["name"] == "ratio")
        with pytest.raises(
            ColumnBindingError,
            match="Join tables can match text, integer, Boolean or date keys, not float",
        ):
            bind_step(
                validate_step(
                    {
                        "id": "bad-key",
                        "kind": "joinTables",
                        "params": {
                            "joinType": "inner",
                            "file": file,
                            "keys": [{"column": reference, "rightColumn": "value"}],
                            "columns": [],
                        },
                    }
                ),
                engine.schema(frame),
                source_lineage(engine.schema(frame)),
            )
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_live_variable_join_matches_generated_and_rejects_file_sessions(
    engine_name: str, lazy: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    left_path = tmp_path / f"variable-left-{engine_name}-{lazy}.parquet"
    right_path = tmp_path / f"variable-right-{engine_name}-{lazy}.parquet"
    pq.write_table(LEFT_ORDERED, left_path)
    pq.write_table(RIGHT_ORDERED, right_path)
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        right_frame = _read(engine, engine_name, lazy, right_path)
        monkeypatch.setattr(
            "openwrangler_runtime.session_source.resolve_notebook_variable",
            lambda source: right_frame if source.get("variableName") == "right_df" else None,
        )
        bound = _bound(
            engine,
            frame,
            "left",
            [("key", "key")],
            [("amount", "right_amount")],
            variable="right_df",
        )
        with engine.session_source({"kind": "notebookVariable", "variableName": "left_df"}):
            live = engine.apply_transform(frame, bound)
        code = engine.compile_plan([bound])
        generated = execute_generated(engine, frame, code, tmp_path, live_variables={"right_df": right_frame})
        assert_same_result(engine, live, generated)
        with (
            engine.session_source({"kind": "file", "path": str(left_path), "format": "parquet"}),
            pytest.raises(EngineError, match="session opened from a notebook dataframe"),
        ):
            engine.apply_transform(frame, bound)
    finally:
        engine.close()


@pytest.mark.parametrize(("engine_name", "lazy"), VARIANTS, ids=["pandas", "polars", "polars-lazy", "duckdb"])
def test_runnable_join_script_rejects_live_variable(engine_name: str, lazy: bool, tmp_path: Path) -> None:
    left_path = tmp_path / f"runnable-left-{engine_name}-{lazy}.parquet"
    pq.write_table(LEFT_ORDERED, left_path)
    engine = engine_for(engine_name)
    try:
        frame = _read(engine, engine_name, lazy, left_path)
        bound = _bound(engine, frame, "left", [("key", "key")], [("amount", "right_amount")], variable="right_df")
        with pytest.raises(EngineError, match="Runnable scripts cannot join a live notebook variable"):
            engine.compile_runnable_script(
                [bound],
                source={
                    "kind": "file",
                    "path": str(left_path),
                    "format": "parquet",
                    "header": True,
                    "delimiter": ",",
                    "encoding": "utf-8",
                    "quoteChar": '"',
                },
            )
    finally:
        engine.close()


def test_join_parameters_are_validated_before_any_file_is_read(tmp_path: Path) -> None:
    reference = {"id": "c:source:0", "name": "key"}
    other = {"id": "c:source:1", "name": "other"}
    absolute_csv = str(tmp_path / "right.csv")

    def validate(**overrides: Any) -> None:
        params: dict[str, Any] = {
            "joinType": "inner",
            "file": {"path": absolute_csv, "format": "csv"},
            "keys": [{"column": reference, "rightColumn": "key"}],
            "columns": [{"rightColumn": "value", "newColumn": "value"}],
            **overrides,
        }
        validate_step({"id": "join", "kind": "joinTables", "params": params})

    validate()
    for overrides, message in (
        ({"joinType": "cross"}, "joinType must be inner, left, right, full, semi, or anti"),
        ({"variable": "other_df"}, "exactly one of file or variable"),
        ({"file": None}, "exactly one of file or variable"),
        ({"keys": []}, "between 1 and 8 key pairs"),
        ({"keys": [{"column": reference, "rightColumn": f"k{index}"} for index in range(9)]}, "between 1 and 8"),
        ({"columns": [{"rightColumn": f"c{index}", "newColumn": f"n{index}"} for index in range(65)]}, "at most 64"),
        ({"joinType": "semi"}, "must be empty"),
        (
            {"columns": [{"rightColumn": "a", "newColumn": "Name"}, {"rightColumn": "b", "newColumn": "name"}]},
            "ignoring case",
        ),
        (
            {
                "keys": [
                    {"column": reference, "rightColumn": "k"},
                    {"column": other, "rightColumn": "k"},
                ]
            },
            "rightColumn names must be unique",
        ),
        (
            {"keys": [{"column": reference, "rightColumn": "a"}, {"column": reference, "rightColumn": "b"}]},
            "distinct columns",
        ),
        ({"columns": [{"rightColumn": "a", "newColumn": "line\nbreak"}]}, "newColumn"),
        ({"file": {"path": "right.csv", "format": "csv"}}, "path must be absolute"),
        ({"file": {"path": absolute_csv, "format": "xlsx"}}, "format must be csv, tsv, parquet or jsonl"),
        (
            {"columns": [{"rightColumn": "value", "newColumn": "__open_wrangler_internal_row_id_x"}]},
            "private row-identity",
        ),
    ):
        with pytest.raises(OperationError, match=message):
            validate(**overrides)
    # The public contract rejects ambiguous sources directly as well.
    with pytest.raises(ValueError, match="exactly one of file or variable"):
        validate_join_tables_params({"joinType": "inner", "keys": [], "columns": []})


@pytest.mark.parametrize("engine_name", ["pandas", "polars", "duckdb"])
def test_session_preview_reports_join_diagnostics_in_draft_warnings(engine_name: str, tmp_path: Path) -> None:
    left_path = tmp_path / f"warning-left-{engine_name}.parquet"
    right_path = tmp_path / f"warning-right-{engine_name}.parquet"
    pq.write_table(LEFT_ORDERED, left_path)
    pq.write_table(RIGHT_ORDERED, right_path)
    expected = format_join_warning("left", 5, 6, 4, 1, 2, 6, 2)
    assert expected == (
        "Join preview: match rate 80.0% (4 of 5 left rows matched), unmatched left 1, unmatched right 2, "
        "fan-out 1.50x, duplicate right key rows 33.3%, output 7 rows."
    )
    for join_type in ("left", "right", "full"):
        manager = SessionManager()
        try:
            opened = manager.open_session({"kind": "file", "path": str(left_path)}, backend=engine_name, mode="editing")
            session_id = opened["metadata"]["sessionId"]
            reference = next(
                {"id": column["id"], "name": "key"}
                for column in opened["metadata"]["schema"]
                if column["name"] == "key"
            )
            step = {
                "id": f"join-{join_type}",
                "kind": "joinTables",
                "params": {
                    "joinType": join_type,
                    "file": {"path": str(right_path), "format": "parquet"},
                    "keys": [{"column": reference, "rightColumn": "key"}],
                    "columns": [{"rightColumn": "amount", "newColumn": "right_amount"}],
                },
            }
            preview = manager.preview_step(session_id, 0, step, 0, 10)
            assert preview["warnings"] == [format_join_warning(join_type, 5, 6, 4, 1, 2, 6, 2)]
        finally:
            manager.close_all()
