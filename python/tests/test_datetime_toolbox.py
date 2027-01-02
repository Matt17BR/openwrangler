"""Datetime and duration toolbox contracts across Python engines."""

from __future__ import annotations

from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Literal
from zoneinfo import ZoneInfo

import duckdb
import pandas as pd
import polars as pl
import pytest
from generated_code_test_support import execute_generated
from polars.testing import assert_frame_equal as assert_polars_frame_equal

from openwrangler_runtime._column_binding import ColumnBindingError, bind_step
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine, DuckDBSqlPlan
from openwrangler_runtime.engines.pandas_engine import PandasEngine
from openwrangler_runtime.engines.polars_engine import PolarsEngine
from openwrangler_runtime.lineage import derive_lineage, source_lineage
from openwrangler_runtime.operations import OperationError, validate_step

REF = {"id": "c:source:0", "name": "ts"}
REF2 = {"id": "c:source:1", "name": "later"}


def _resolve(value: Any, by_name: dict[str, dict[str, str]]) -> Any:
    if isinstance(value, dict):
        if set(value) == {"$column"}:
            return dict(by_name[value["$column"]])
        return {key: _resolve(item, by_name) for key, item in value.items()}
    if isinstance(value, list):
        return [_resolve(item, by_name) for item in value]
    return value


def _bind(engine: Any, frame: Any, kind: str, params: dict[str, Any]) -> dict[str, Any]:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    by_name = {str(column["name"]): {"id": str(column["id"]), "name": str(column["name"])} for column in lineage}
    resolved = _resolve(params, by_name)
    public = validate_step({"id": f"datetime-{kind}", "kind": kind, "params": resolved})
    return bind_step(public, schema, lineage)


def _run_plan(engine: Any, frame: Any, steps: list[tuple[str, dict[str, Any]]], tmp_path: Path) -> Any:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    current = frame
    bound_steps: list[dict[str, Any]] = []
    for index, (kind, params) in enumerate(steps):
        by_name = {str(column["name"]): {"id": str(column["id"]), "name": str(column["name"])} for column in lineage}
        resolved = _resolve(params, by_name)
        public = validate_step({"id": f"datetime-{index}", "kind": kind, "params": resolved})
        step = bind_step(public, schema, lineage)
        bound_steps.append(step)
        current = engine.apply_transform(current, step)
        schema = engine.schema(current)
        lineage = derive_lineage(lineage, schema, step)
    code = engine.compile_plan(bound_steps)
    generated = execute_generated(engine, frame, code, tmp_path)
    return current, generated, code


def _duckdb_snapshot(engine: DuckDBEngine, frame: Any) -> tuple[list[str], list[str], list[tuple[Any, ...]]]:
    with engine._tracked_connection() as connection:
        sql = frame.sql if isinstance(frame, DuckDBSqlPlan) else frame.sql_query()
        relation = connection.sql(f"SELECT * FROM ({sql}) AS ow")
        return list(relation.columns), [str(item) for item in relation.types], relation.fetchall()


def _assert_parity(engine_name: str, engine: Any, live: Any, generated: Any) -> None:
    if engine_name == "pandas":
        pd.testing.assert_frame_equal(live, generated)
        return
    if engine_name == "polars":
        live = live.collect() if isinstance(live, pl.LazyFrame) else live
        generated = generated.collect() if isinstance(generated, pl.LazyFrame) else generated
        assert_polars_frame_equal(live, generated)
        return
    live_snapshot = _duckdb_snapshot(engine, live)
    generated_snapshot = _duckdb_snapshot(engine, generated)
    assert live_snapshot == generated_snapshot


@pytest.mark.parametrize(
    ("kind", "params", "pattern"),
    [
        ("extractDatetimePart", {"column": REF, "part": "century"}, "not a supported datetime component"),
        ("truncateDatetime", {"column": REF, "part": "second"}, "not a supported truncation boundary"),
        (
            "dateDiff",
            {"startColumn": REF, "endColumn": REF2, "unit": "minute", "newColumn": "diff"},
            "day, hour, or second",
        ),
        (
            "dateDiff",
            {"startColumn": REF, "endColumn": REF, "unit": "day", "newColumn": "diff"},
            "reference distinct columns",
        ),
        (
            "dateAdd",
            {"column": REF, "amount": 1_000_001, "unit": "day"},
            "must be an integer",
        ),
        ("dateAdd", {"column": REF, "amount": 1.5, "unit": "day"}, "must be an integer"),
        ("dateAdd", {"column": REF, "amount": True, "unit": "day"}, "must be an integer"),
        ("dateAdd", {"column": REF, "amount": 1, "unit": "decade"}, "calendar or clock unit"),
        (
            "convertTimezone",
            {"column": REF, "timezone": "Bad Zone"},
            "bounded IANA timezone name",
        ),
        (
            "convertTimezone",
            {"column": REF, "timezone": "Not/AZone"},
            "not a recognized IANA timezone",
        ),
        (
            "convertTimezone",
            {"column": REF, "timezone": "+02:00"},
            "bounded IANA timezone name",
        ),
        (
            "convertTimezone",
            {"column": REF, "timezone": "A" * 256},
            "bounded IANA timezone name",
        ),
    ],
)
def test_datetime_operation_validation_rejects_unsupported_inputs(
    kind: str, params: dict[str, Any], pattern: str
) -> None:
    with pytest.raises(OperationError, match=pattern):
        validate_step({"id": f"invalid-{kind}", "kind": kind, "params": params})


def test_datetime_binding_enforces_types_collisions_and_timezone_awareness() -> None:
    engine = PandasEngine()
    try:
        frame = pd.DataFrame(
            {
                "ts": pd.Series([datetime(2024, 1, 1), None], dtype="datetime64[us]"),
                "naive": pd.Series([datetime(2024, 1, 2), None], dtype="datetime64[us]"),
                "utc": pd.Series([pd.Timestamp("2024-01-01", tz="UTC"), pd.NaT], dtype="datetime64[us, UTC]"),
                "tokyo": pd.Series(
                    [pd.Timestamp("2024-01-01", tz="Asia/Tokyo"), pd.NaT],
                    dtype="datetime64[us, Asia/Tokyo]",
                ),
                "day": pd.Series([date(2024, 1, 1), None], dtype=object),
                "label": ["a", None],
            }
        )
        for kind, params in [
            ("extractDatetimePart", {"column": {"$column": "label"}, "part": "year"}),
            ("truncateDatetime", {"column": {"$column": "label"}, "part": "year"}),
            ("dateAdd", {"column": {"$column": "label"}, "amount": 1, "unit": "day"}),
        ]:
            with pytest.raises(ColumnBindingError, match="requires a date or datetime column"):
                _bind(engine, frame, kind, params)
        with pytest.raises(ColumnBindingError, match="requires a datetime column"):
            _bind(engine, frame, "convertTimezone", {"column": {"$column": "day"}, "timezone": "UTC"})
        for start, end in [("day", "utc"), ("ts", "utc")]:
            with pytest.raises(ColumnBindingError, match="matching timezone awareness"):
                _bind(
                    engine,
                    frame,
                    "dateDiff",
                    {
                        "startColumn": {"$column": start},
                        "endColumn": {"$column": end},
                        "unit": "day",
                        "newColumn": "gap",
                    },
                )
        _bind(
            engine,
            frame,
            "dateDiff",
            {"startColumn": {"$column": "ts"}, "endColumn": {"$column": "day"}, "unit": "day", "newColumn": "gap"},
        )
        _bind(
            engine,
            frame,
            "dateDiff",
            {"startColumn": {"$column": "utc"}, "endColumn": {"$column": "tokyo"}, "unit": "hour", "newColumn": "gap"},
        )
        with pytest.raises(ColumnBindingError, match="collides with an existing column"):
            _bind(
                engine,
                frame,
                "dateDiff",
                {
                    "startColumn": {"$column": "ts"},
                    "endColumn": {"$column": "naive"},
                    "unit": "day",
                    "newColumn": "label",
                },
            )
        with pytest.raises(ColumnBindingError, match="collides with an existing column"):
            _bind(
                engine,
                frame,
                "extractDatetimePart",
                {"column": {"$column": "ts"}, "part": "year", "newColumn": "label"},
            )
    finally:
        engine.close()


def test_pandas_datetime_toolbox_semantics_and_generated_parity(tmp_path: Path) -> None:
    engine = PandasEngine()
    try:
        frame = pd.DataFrame(
            {
                "ts": pd.Series(
                    [
                        datetime(2024, 1, 31, 10, 30, 45, 123456),
                        None,
                        datetime(2024, 3, 31, 5, 30, 0),
                    ],
                    dtype="datetime64[us]",
                ),
                "later": pd.Series(
                    [
                        datetime(2024, 2, 1, 10, 30, 45, 123456),
                        None,
                        datetime(2024, 4, 1, 0, 0, 0),
                    ],
                    dtype="datetime64[us]",
                ),
                "day": pd.Series([date(2024, 1, 15), None, date(2024, 2, 29)], dtype=object),
            }
        )
        steps = [
            ("extractDatetimePart", {"column": {"$column": "ts"}, "part": "week", "newColumn": "week"}),
            ("extractDatetimePart", {"column": {"$column": "ts"}, "part": "weekday", "newColumn": "weekday"}),
            ("extractDatetimePart", {"column": {"$column": "ts"}, "part": "second", "newColumn": "second"}),
            ("truncateDatetime", {"column": {"$column": "ts"}, "part": "month", "newColumn": "month_start"}),
            ("truncateDatetime", {"column": {"$column": "day"}, "part": "week", "newColumn": "day_week"}),
            ("truncateDatetime", {"column": {"$column": "day"}, "part": "hour", "newColumn": "day_hour"}),
            ("dateAdd", {"column": {"$column": "ts"}, "amount": 1, "unit": "month", "newColumn": "next_month"}),
            ("dateAdd", {"column": {"$column": "day"}, "amount": 2, "unit": "hour", "newColumn": "day_hours"}),
            ("convertTimezone", {"column": {"$column": "ts"}, "timezone": "Asia/Tokyo", "newColumn": "tokyo"}),
            (
                "dateDiff",
                {
                    "startColumn": {"$column": "ts"},
                    "endColumn": {"$column": "later"},
                    "unit": "day",
                    "newColumn": "gap",
                },
            ),
        ]
        live, generated, _ = _run_plan(engine, frame, steps, tmp_path)
        _assert_parity("pandas", engine, live, generated)
        assert live["week"].iloc[0] == 5 and pd.isna(live["week"].iloc[1]) and live["week"].iloc[2] == 13
        assert live["weekday"].iloc[0] == 3 and pd.isna(live["weekday"].iloc[1]) and live["weekday"].iloc[2] == 7
        assert live["second"].iloc[0] == 45 and pd.isna(live["second"].iloc[1]) and live["second"].iloc[2] == 0
        expected_months = pd.Series(
            [pd.Timestamp("2024-01-01"), pd.NaT, pd.Timestamp("2024-03-01")], dtype="datetime64[us]"
        )
        assert live["month_start"].equals(expected_months)
        assert [None if item is None else item.isoformat() for item in live["day_week"]] == [
            "2024-01-15",
            None,
            "2024-02-26",
        ]
        assert [None if item is None else item.isoformat() for item in live["day_hour"]] == [
            "2024-01-15",
            None,
            "2024-02-29",
        ]
        expected_next = pd.Series(
            [
                datetime(2024, 2, 29, 10, 30, 45, 123456),
                None,
                datetime(2024, 4, 30, 5, 30, 0),
            ],
            dtype="datetime64[us]",
        )
        assert live["next_month"].equals(expected_next)
        assert list(live["day_hours"])[0] == datetime(2024, 1, 15, 2, 0)
        assert list(live["day_hours"])[1] is None
        expected_tz = pd.Series(
            [
                pd.Timestamp("2024-01-31 10:30:45.123456", tz="UTC").tz_convert("Asia/Tokyo"),
                pd.NaT,
                pd.Timestamp("2024-03-31 05:30:00", tz="UTC").tz_convert("Asia/Tokyo"),
            ],
            dtype="datetime64[us, Asia/Tokyo]",
        )
        assert live["tokyo"].equals(expected_tz)
        assert live["gap"].iloc[0] == pytest.approx(1.0)
        assert pd.isna(live["gap"].iloc[1])
        assert live["gap"].iloc[2] == pytest.approx(
            (datetime(2024, 4, 1) - datetime(2024, 3, 31, 5, 30)).total_seconds() / 86400
        )
    finally:
        engine.close()


@pytest.mark.parametrize("engine_name", ["pandas", "polars"])
def test_dst_wall_calendar_uses_earliest_fold_and_shift_forward(engine_name: str, tmp_path: Path) -> None:
    if engine_name == "pandas":
        engine: Any = PandasEngine()
        frame = pd.DataFrame(
            {
                "spring": pd.Series(
                    [pd.Timestamp("2024-03-09 02:30:00", tz="America/New_York"), pd.NaT],
                    dtype="datetime64[us, America/New_York]",
                ),
                "fall": pd.Series(
                    [pd.Timestamp("2024-11-02 01:30:00", tz="America/New_York"), pd.NaT],
                    dtype="datetime64[us, America/New_York]",
                ),
            }
        )
        steps = [
            ("dateAdd", {"column": {"$column": "spring"}, "amount": 1, "unit": "day", "newColumn": "spring_added"}),
            ("dateAdd", {"column": {"$column": "fall"}, "amount": 1, "unit": "day", "newColumn": "fall_added"}),
            ("truncateDatetime", {"column": {"$column": "fall"}, "part": "hour", "newColumn": "fall_hour"}),
            (
                "extractDatetimePart",
                {"column": {"$column": "spring_added"}, "part": "hour", "newColumn": "spring_hour"},
            ),
            (
                "extractDatetimePart",
                {"column": {"$column": "fall_added"}, "part": "hour", "newColumn": "fall_hour_added"},
            ),
        ]
        live, generated, _ = _run_plan(engine, frame, steps, tmp_path)
        _assert_parity(engine_name, engine, live, generated)
        assert live["spring_added"].iloc[0] == pd.Timestamp("2024-03-10 03:30:00", tz="America/New_York")
        assert live["spring_added"].iloc[1] is pd.NaT
        assert live["fall_added"].iloc[0] == pd.Timestamp("2024-11-03 01:30:00-04:00")
        assert live["fall_hour"].iloc[0] == pd.Timestamp("2024-11-02 01:00:00", tz="America/New_York")
        assert live["spring_hour"].iloc[0] == 3
        assert live["fall_hour_added"].iloc[0] == 1
    else:
        engine = PolarsEngine()
        spring_local = pl.Series(
            [datetime(2024, 3, 9, 2, 30, 0), None],
            dtype=pl.Datetime("us"),
        ).dt.replace_time_zone("America/New_York", ambiguous="earliest", non_existent="null")
        fall_local = pl.Series(
            [datetime(2024, 11, 2, 1, 30, 0), None],
            dtype=pl.Datetime("us"),
        ).dt.replace_time_zone("America/New_York", ambiguous="earliest", non_existent="null")
        frame = pl.DataFrame({"spring": spring_local, "fall": fall_local})
        steps = [
            ("dateAdd", {"column": {"$column": "spring"}, "amount": 1, "unit": "day", "newColumn": "spring_added"}),
            ("dateAdd", {"column": {"$column": "fall"}, "amount": 1, "unit": "day", "newColumn": "fall_added"}),
            ("truncateDatetime", {"column": {"$column": "fall"}, "part": "hour", "newColumn": "fall_hour"}),
            (
                "extractDatetimePart",
                {"column": {"$column": "spring_added"}, "part": "hour", "newColumn": "spring_hour"},
            ),
            (
                "extractDatetimePart",
                {"column": {"$column": "fall_added"}, "part": "hour", "newColumn": "fall_hour_added"},
            ),
        ]
        live, generated, _ = _run_plan(engine, frame, steps, tmp_path)
        _assert_parity(engine_name, engine, live, generated)
        spring_added = live["spring_added"].to_list()
        fall_added = live["fall_added"].to_list()
        fall_hour = live["fall_hour"].to_list()
        assert spring_added[0].astimezone(timezone.utc) == datetime(2024, 3, 10, 7, 30, tzinfo=timezone.utc)
        assert spring_added[1] is None
        assert fall_added[0].astimezone(timezone.utc) == datetime(2024, 11, 3, 5, 30, tzinfo=timezone.utc)
        assert fall_added[1] is None
        assert fall_hour[0].astimezone(timezone.utc) == datetime(2024, 11, 2, 5, 0, tzinfo=timezone.utc)
        assert fall_hour[1] is None
        assert live["spring_hour"].to_list() == [3, None]
        assert live["fall_hour_added"].to_list() == [1, None]
    engine.close()


def test_pandas_arrow_and_dictionary_datetime_columns_match_live_and_generated(tmp_path: Path) -> None:
    pyarrow = pytest.importorskip("pyarrow")
    engine = PandasEngine()
    try:
        arrow_frame = pd.DataFrame(
            {
                "ts": pd.Series(
                    pd.array(
                        [
                            datetime(2024, 1, 31, 10, 30, 45, 123456, tzinfo=ZoneInfo("America/New_York")),
                            None,
                            datetime(2024, 3, 10, 3, 30, tzinfo=ZoneInfo("America/New_York")),
                        ],
                        dtype=pd.ArrowDtype(pyarrow.timestamp("us", tz="America/New_York")),
                    )
                ),
                "later": pd.Series(
                    pd.array(
                        [
                            datetime(2024, 2, 1, 10, 30, 45, 123456, tzinfo=ZoneInfo("America/New_York")),
                            None,
                            datetime(2024, 3, 10, 4, 30, tzinfo=ZoneInfo("America/New_York")),
                        ],
                        dtype=pd.ArrowDtype(pyarrow.timestamp("us", tz="America/New_York")),
                    )
                ),
                "day": pd.Series(
                    pd.array([date(2024, 1, 15), None, date(2024, 2, 29)], dtype=pd.ArrowDtype(pyarrow.date32()))
                ),
            }
        )
        arrow_steps = [
            ("extractDatetimePart", {"column": {"$column": "ts"}, "part": "hour", "newColumn": "hour"}),
            ("truncateDatetime", {"column": {"$column": "ts"}, "part": "month", "newColumn": "month_start"}),
            ("dateAdd", {"column": {"$column": "ts"}, "amount": 1, "unit": "month", "newColumn": "next_month"}),
            ("convertTimezone", {"column": {"$column": "ts"}, "timezone": "Asia/Tokyo", "newColumn": "tokyo"}),
            (
                "dateDiff",
                {
                    "startColumn": {"$column": "ts"},
                    "endColumn": {"$column": "later"},
                    "unit": "hour",
                    "newColumn": "gap",
                },
            ),
            ("truncateDatetime", {"column": {"$column": "day"}, "part": "week", "newColumn": "day_week"}),
        ]
        live, generated, _ = _run_plan(engine, arrow_frame, arrow_steps, tmp_path)
        _assert_parity("pandas", engine, live, generated)
        assert live["hour"].iloc[0] == 10 and pd.isna(live["hour"].iloc[1]) and live["hour"].iloc[2] == 3
        assert pd.isna(live["month_start"].iloc[1])
        assert live["next_month"].iloc[0] == pd.Timestamp("2024-02-29 10:30:45.123456", tz="America/New_York")
        assert live["gap"].iloc[0] == pytest.approx(24.0)
        assert live["day_week"].iloc[0] == date(2024, 1, 15)

        dictionary_values = pyarrow.array(
            [date(2024, 1, 31), None, date(2024, 2, 29)], type=pyarrow.date32()
        ).dictionary_encode()
        dictionary_frame = pd.DataFrame({"day": pd.Series(pd.arrays.ArrowExtensionArray(dictionary_values))})
        schema = engine.schema(dictionary_frame)
        assert schema[0]["type"] == "date"
        live_dictionary, generated_dictionary, _ = _run_plan(
            engine,
            dictionary_frame,
            [
                ("extractDatetimePart", {"column": {"$column": "day"}, "part": "month", "newColumn": "month"}),
                ("truncateDatetime", {"column": {"$column": "day"}, "part": "month", "newColumn": "month_start"}),
                ("dateAdd", {"column": {"$column": "day"}, "amount": 1, "unit": "month", "newColumn": "next_month"}),
            ],
            tmp_path,
        )
        _assert_parity("pandas", engine, live_dictionary, generated_dictionary)
        assert live_dictionary["month"].iloc[0] == 1
        assert pd.isna(live_dictionary["month"].iloc[1])
        assert live_dictionary["month"].iloc[2] == 2
        assert live_dictionary["next_month"].iloc[0].isoformat() == "2024-02-29"
        assert pd.isna(live_dictionary["next_month"].iloc[1])
        assert live_dictionary["next_month"].iloc[2].isoformat() == "2024-03-29"
    finally:
        engine.close()


@pytest.mark.parametrize("unit", ["ms", "us", "ns"])
@pytest.mark.parametrize("lazy", [False, True], ids=["eager", "lazy"])
def test_polars_datetime_toolbox_preserves_units_and_lazy_execution(
    unit: Literal["ms", "us", "ns"], lazy: bool, tmp_path: Path
) -> None:
    engine = PolarsEngine()
    try:
        frame = pl.DataFrame(
            {
                "ts": pl.Series(
                    [datetime(2024, 1, 31, 10, 30, 45, 123000), None, datetime(2024, 3, 31, 5, 30)],
                    dtype=pl.Datetime(unit),
                ),
                "later": pl.Series(
                    [datetime(2024, 2, 1, 10, 30, 45, 123000), None, datetime(2024, 4, 1)],
                    dtype=pl.Datetime(unit),
                ),
                "day": pl.Series([date(2024, 1, 15), None, date(2024, 2, 29)], dtype=pl.Date),
            }
        )
        source = frame.lazy() if lazy else frame
        steps = [
            ("extractDatetimePart", {"column": {"$column": "ts"}, "part": "week", "newColumn": "week"}),
            ("truncateDatetime", {"column": {"$column": "ts"}, "part": "minute", "newColumn": "minute_start"}),
            ("dateAdd", {"column": {"$column": "ts"}, "amount": 1, "unit": "month", "newColumn": "next_month"}),
            ("dateAdd", {"column": {"$column": "ts"}, "amount": 2, "unit": "second", "newColumn": "next_seconds"}),
            ("convertTimezone", {"column": {"$column": "ts"}, "timezone": "Asia/Tokyo", "newColumn": "tokyo"}),
            (
                "dateDiff",
                {
                    "startColumn": {"$column": "ts"},
                    "endColumn": {"$column": "later"},
                    "unit": "day",
                    "newColumn": "gap",
                },
            ),
            ("dateAdd", {"column": {"$column": "day"}, "amount": 2, "unit": "hour", "newColumn": "day_hours"}),
            ("truncateDatetime", {"column": {"$column": "day"}, "part": "hour", "newColumn": "day_hour"}),
        ]
        live, generated, _ = _run_plan(engine, source, steps, tmp_path)
        assert isinstance(generated, pl.LazyFrame) is lazy
        _assert_parity("polars", engine, live, generated)
        live_frame = live.collect() if isinstance(live, pl.LazyFrame) else live
        next_month_dtype = live_frame.schema["next_month"]
        next_seconds_dtype = live_frame.schema["next_seconds"]
        assert isinstance(next_month_dtype, pl.Datetime)
        assert isinstance(next_seconds_dtype, pl.Datetime)
        assert next_month_dtype.time_unit == unit
        assert next_seconds_dtype.time_unit == unit
        assert live_frame["week"].to_list() == [5, None, 13]
        assert live_frame["next_month"].to_list()[0].replace(tzinfo=None) == datetime(2024, 2, 29, 10, 30, 45, 123000)
        assert live_frame.schema["day_hours"] == pl.Datetime("us")
    finally:
        engine.close()


@pytest.mark.parametrize(
    "sql,expected_hour,expected_tokyo",
    [
        (
            "SELECT TIMESTAMP '2024-01-31 10:30:45.123456' AS ts, TIMESTAMP '2024-02-01 10:30:45.123456' AS later",
            10,
            datetime(2024, 1, 31, 19, 30, 45, 123456),
        ),
        (
            "SELECT CAST(TIMESTAMP '2024-01-31 10:30:45.123456' AS TIMESTAMP_NS) AS ts, "
            "CAST(TIMESTAMP '2024-02-01 10:30:45.123456' AS TIMESTAMP_NS) AS later",
            10,
            datetime(2024, 1, 31, 19, 30, 45, 123456),
        ),
        (
            "SELECT TIMESTAMPTZ '2024-01-31 10:30:45.123456+00' AS ts, "
            "TIMESTAMPTZ '2024-02-01 10:30:45.123456+00' AS later",
            10,
            datetime(2024, 1, 31, 19, 30, 45, 123456),
        ),
    ],
)
def test_duckdb_datetime_toolbox_generated_sql_matches_live(
    sql: str, expected_hour: int, expected_tokyo: datetime, tmp_path: Path
) -> None:
    engine = DuckDBEngine()
    try:
        frame = engine._relation_from_sql(sql)
        steps = [
            ("extractDatetimePart", {"column": {"$column": "ts"}, "part": "hour", "newColumn": "hour"}),
            ("truncateDatetime", {"column": {"$column": "ts"}, "part": "month", "newColumn": "month_start"}),
            ("dateAdd", {"column": {"$column": "ts"}, "amount": 1, "unit": "month", "newColumn": "next_month"}),
            ("convertTimezone", {"column": {"$column": "ts"}, "timezone": "Asia/Tokyo", "newColumn": "tokyo"}),
            (
                "dateDiff",
                {
                    "startColumn": {"$column": "ts"},
                    "endColumn": {"$column": "later"},
                    "unit": "day",
                    "newColumn": "gap",
                },
            ),
        ]
        live, generated, _ = _run_plan(engine, frame, steps, tmp_path)
        _assert_parity("duckdb", engine, live, generated)
        _, live_types, live_rows = _duckdb_snapshot(engine, live)
        assert live_types[-2] in {"TIMESTAMP", "TIMESTAMP_NS"}
        assert live_rows[0][-2] == expected_tokyo
        assert live_rows[0][-5] == expected_hour
        next_month = live_rows[0][-3]
        if getattr(next_month, "tzinfo", None) is not None:
            next_month = next_month.replace(tzinfo=None)
        assert next_month == datetime(2024, 2, 29, 10, 30, 45, 123456)
        assert live_rows[0][-1] == pytest.approx(1.0)
        assert live_types[-5] == "BIGINT"
        assert live_types[-1] == "DOUBLE"
    finally:
        engine.close()


def test_duckdb_datetime_generated_code_is_session_timezone_independent() -> None:
    engine = DuckDBEngine()
    try:
        frame = engine._relation_from_sql(
            "SELECT TIMESTAMPTZ '2024-01-31 22:30:45+00' AS ts, TIMESTAMPTZ '2024-02-01 22:30:45+00' AS later"
        )
        steps = [
            _bind(
                engine, frame, "extractDatetimePart", {"column": {"$column": "ts"}, "part": "day", "newColumn": "day"}
            ),
            _bind(
                engine, frame, "truncateDatetime", {"column": {"$column": "ts"}, "part": "month", "newColumn": "month"}
            ),
            _bind(
                engine,
                frame,
                "dateAdd",
                {"column": {"$column": "ts"}, "amount": 1, "unit": "month", "newColumn": "month_add"},
            ),
            _bind(
                engine,
                frame,
                "convertTimezone",
                {"column": {"$column": "ts"}, "timezone": "Asia/Tokyo", "newColumn": "tokyo"},
            ),
            _bind(
                engine,
                frame,
                "dateDiff",
                {
                    "startColumn": {"$column": "ts"},
                    "endColumn": {"$column": "later"},
                    "unit": "hour",
                    "newColumn": "gap",
                },
            ),
        ]
        code = engine.compile_plan(steps)
        namespace: dict[str, Any] = {}
        exec(code, namespace, namespace)
        clean_data = namespace["clean_data"]
        for zone in ("UTC", "Europe/Berlin", "Asia/Tokyo"):
            connection = duckdb.connect()
            try:
                connection.execute(f"SET TimeZone = '{zone}'")
                source = connection.sql(frame.sql)
                result = clean_data(source)
                rows = result.fetchall()
                assert rows[0][-5] == 31
                assert rows[0][-3].astimezone(timezone.utc).replace(tzinfo=None) == datetime(2024, 2, 29, 22, 30, 45)
                assert rows[0][-2] == datetime(2024, 2, 1, 7, 30, 45)
                assert rows[0][-1] == pytest.approx(24.0)
            finally:
                connection.close()
    finally:
        engine.close()


def test_pandas_datetime_timezone_convert_rejects_dates_and_mixed_awareness(tmp_path: Path) -> None:
    engine = PandasEngine()
    try:
        frame = pd.DataFrame(
            {
                "day": pd.Series([date(2024, 1, 1), None], dtype=object),
                "naive": pd.Series([datetime(2024, 1, 1), None], dtype="datetime64[us]"),
                "aware": pd.Series([pd.Timestamp("2024-01-01", tz="UTC"), pd.NaT], dtype="datetime64[us, UTC]"),
            }
        )
        with pytest.raises(ColumnBindingError, match="requires a datetime column"):
            _run_plan(
                engine,
                frame,
                [("convertTimezone", {"column": {"$column": "day"}, "timezone": "UTC", "newColumn": "converted"})],
                tmp_path,
            )
        with pytest.raises(ColumnBindingError, match="matching timezone awareness"):
            _run_plan(
                engine,
                frame,
                [
                    (
                        "dateDiff",
                        {
                            "startColumn": {"$column": "naive"},
                            "endColumn": {"$column": "aware"},
                            "unit": "hour",
                            "newColumn": "gap",
                        },
                    )
                ],
                tmp_path,
            )
    finally:
        engine.close()
