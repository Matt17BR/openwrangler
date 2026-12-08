from __future__ import annotations

import json
import sys
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, localcontext
from pathlib import Path
from typing import Any, Literal, cast
from uuid import UUID
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import pytest

from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines import EngineError, PandasEngine
from openwrangler_runtime.engines.base import (
    coerce_typed_view_value,
    duration_display,
    infer_semantic_type,
    is_null_scalar,
    normalize_cell,
    typed_selection_value,
)
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import validate_step
from openwrangler_runtime.session import SessionManager


@pytest.mark.parametrize("floating,power", [(np.float32, 90), (np.float64, 120), (np.longdouble, 126)])
def test_mixed_numeric_keys_preserve_profiles_duplicates_and_original_rows(floating, power):
    first = floating(2**power)
    distinct = 2**power + sys.hash_info.modulus
    values = [distinct, first, 0.5, first, None, floating(np.nan), float("nan")]
    source = pd.DataFrame({"value": pd.Series(values, dtype=object), "_open_wrangler_numeric_key": range(len(values))})
    source.index = pd.MultiIndex.from_tuples([("same", i % 2) for i in range(len(values))], names=["outer", "inner"])
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    engine = PandasEngine()
    summary = engine.summaries(source.iloc[[0, 1, 3, 4, 5, 6]])[0]
    assert summary["distinctCount"] == 2
    assert summary["topValues"][0] == {
        "value": normalize_cell(first)["display"],
        "count": 2,
        "selectionValue": typed_selection_value(first, "float"),
    }
    assert summary["nullCount"] == 1 and summary["nanCount"] == 2
    assert engine.header_stats(source[["value"]])["duplicateRows"] == 1
    view = engine.apply_filter_model(
        source, {"filters": [], "sort": [{"column": "value", "direction": "asc", "nulls": "last"}]}
    )
    pd.testing.assert_frame_equal(view, source.iloc[[2, 1, 3, 0, 4, 5, 6]])
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    steps = [
        bind_step(
            validate_step({"id": "unique", "kind": "dropDuplicates", "params": {"columns": [lineage[0]]}}),
            schema,
            lineage,
        ),
        bind_step(
            validate_step(
                {
                    "id": "sort",
                    "kind": "sortRows",
                    "params": {"rules": [{"column": lineage[0], "direction": "asc", "nulls": "last"}]},
                }
            ),
            schema,
            lineage,
        ),
    ]
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan(steps), namespace)
    live = source
    for step in steps:
        engine.validate_transform_preflight(live, step, engine.shape(live))
        live = engine.apply_transform(live, step)
    positions = [2, 1, 0, 4, 5, 6]
    for actual in (live, namespace["clean_data"](source)):
        pd.testing.assert_frame_equal(actual, source.iloc[positions])
        assert all(actual["value"].iloc[i] is values[p] for i, p in enumerate(positions))
    pd.testing.assert_frame_equal(source, before)


@pytest.mark.parametrize("integer", [np.int64, np.uint64])
def test_mixed_numeric_keys_sort_boxed_adjacent_integers_exactly(integer):
    source = pd.DataFrame({"value": pd.Series([integer(2**53 + 1), np.float64(2**53)], dtype=object), "row": [0, 1]})
    source.index = pd.Index(["same", "same"], name="original")
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    rule = {"column": "value", "direction": "asc", "nulls": "last"}
    step = bind_step(
        validate_step({"id": "sort", "kind": "sortRows", "params": {"rules": [{**rule, "column": lineage[0]}]}}),
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([step]), namespace)
    for actual in (
        engine.apply_filter_model(source, {"filters": [], "sort": [rule]}),
        engine.apply_transform(source, step),
        namespace["clean_data"](source),
    ):
        pd.testing.assert_frame_equal(actual, source.iloc[[1, 0]])


@pytest.mark.parametrize("first", [1, 1.0, True, Decimal("1"), np.bool_(True)])
@pytest.mark.parametrize("reverse", [False, True])
def test_mixed_numeric_counts_retain_first_labels_and_native_containers(first, reverse):
    numpy_one = np.float32(1)
    fraction = np.float32(1.2)
    values = [
        first,
        numpy_one,
        fraction,
        "1",
        [],
        {},
        np.array([9]),
        None,
        pd.NA,
        np.float64(np.nan),
        float("nan"),
        Decimal("NaN"),
    ]
    if reverse:
        values.reverse()
    source = pd.DataFrame({"value": pd.Series(values, dtype=object)})
    source.index = pd.Index(["same"] * len(source), name="source")
    before = source.copy(deep=True)
    engine = PandasEngine()
    counts, truncated = engine.column_values(source, "value")
    representative = numpy_one if reverse else first
    assert not truncated
    assert len(counts) == 6
    assert counts[0]["value"] == str(representative) and counts[0]["count"] == 2
    assert counts[0]["selectionValue"] == typed_selection_value(representative, "string")
    assert any(item["value"] == str(fraction) and item["count"] == 1 for item in counts)
    summary = engine.summaries(source)[0]
    assert summary["distinctCount"] == 6
    assert summary["topValues"][0] == counts[0]
    # Mixed columns are text, which holds no NaN values.
    assert summary["nullCount"] == 5 and summary["nanCount"] == 0
    pd.testing.assert_frame_equal(source, before)
    assert all(actual is original for actual, original in zip(source["value"].array, values, strict=True))

    # Equal counts and displayed labels must retain the first typed resident at
    # a cutoff, even when a later tied item replaces an earlier larger label.
    tied = [first, str(first)]
    if reverse:
        tied.reverse()
    tied_source = pd.DataFrame({"value": pd.Series(["z", *tied], dtype=object)})
    selected, more = engine.column_values(tied_source, "value", limit=1)
    assert more
    assert selected == [{"value": str(first), "count": 1, "selectionValue": typed_selection_value(tied[0], "string")}]


@pytest.mark.parametrize("limit", [1, 100, 10_000])
def test_pandas_picker_limit_boundaries_keep_exact_values_and_has_more(limit: int) -> None:
    engine = PandasEngine()
    for distinct in (limit - 1, limit, limit + 1):
        source = pd.DataFrame({"value": pd.Series(range(distinct - 1, -1, -1), dtype=object)})
        source.attrs["origin"] = "retained"
        before = source.copy(deep=True)
        choices, more = engine.column_values(source, "value", limit=limit)
        expected = sorted(range(distinct), key=str)[:limit]
        assert choices == [
            {"value": str(value), "count": 1, "selectionValue": typed_selection_value(value, "integer")}
            for value in expected
        ]
        assert more is (distinct > limit)
        pd.testing.assert_frame_equal(source, before, check_exact=True)
        assert source.attrs == before.attrs


@pytest.mark.parametrize("limit,duration", [(1, False), (7, False), (7, True)])
def test_pandas_picker_retains_only_bounded_temporary_labels(
    monkeypatch: pytest.MonkeyPatch, limit: int, duration: bool
) -> None:
    import weakref

    from openwrangler_runtime.engines import pandas_engine

    class ObservedLabel(str):
        __slots__ = ("__weakref__",)

    live_labels: weakref.WeakSet[ObservedLabel] = weakref.WeakSet()
    peak_labels = 0
    evaluated_labels = 0
    selection_decodes = 0
    original_format = pandas_engine._pandas_choice_label
    original_selection = pandas_engine.typed_cell_selection_value

    def observe_selection(cell: Any, column_type: str) -> Any:
        nonlocal selection_decodes
        selection_decodes += 1
        return original_selection(cell, column_type)

    def observe_label(value: Any, scalar: Any) -> str:
        nonlocal peak_labels, evaluated_labels
        label = ObservedLabel(original_format(value, scalar))
        live_labels.add(label)
        peak_labels = max(peak_labels, len(live_labels))
        evaluated_labels += 1
        return label

    monkeypatch.setattr(pandas_engine, "_pandas_choice_label", observe_label)
    monkeypatch.setattr(pandas_engine, "typed_cell_selection_value", observe_selection)
    if duration:
        import pyarrow as pa

        source = pd.DataFrame({"value": pd.Series(range(511, -1, -1), dtype=pd.ArrowDtype(pa.duration("us")))})
    else:
        source = pd.DataFrame({"value": range(511, -1, -1)})
    before = source.copy(deep=True)
    choices, more = PandasEngine().column_values(source, "value", limit=limit)
    label = (lambda value: normalize_cell(value)["display"]) if duration else str
    expected = sorted((pd.Timedelta(value, "us") if duration else value for value in range(512)), key=label)[:limit]
    assert choices == [
        {
            "value": label(value),
            "count": 1,
            "selectionValue": typed_selection_value(value, "duration" if duration else "integer"),
        }
        for value in expected
    ]
    assert more and evaluated_labels == len(source)
    # Allow scratch labels as well as selected results without fixing the
    # selection algorithm's internal buffer shape or allocator behavior.
    assert peak_labels <= 4 * (limit + 1)
    assert len(live_labels) <= limit
    del choices
    assert not live_labels
    if duration:
        evaluated_labels = selection_decodes = 0
        summary = PandasEngine().summaries(source)[0]
        assert len(summary["topValues"]) == selection_decodes == 10 and evaluated_labels <= 10
        assert summary["distinctCount"] == len(source)
    pd.testing.assert_frame_equal(source, before, check_exact=True)


@pytest.mark.parametrize("error_type", [RuntimeError, StopIteration])
def test_pandas_picker_late_label_failure_refuses_whole_public_request(
    monkeypatch: pytest.MonkeyPatch, error_type: type[Exception]
) -> None:
    import __main__
    from openwrangler_runtime import kernel_agent
    from openwrangler_runtime.protocol import PROTOCOL_VERSION

    original_error = error_type("Original picker label refusal")

    class RefusingLabel:
        def __str__(self) -> str:
            raise original_error

    source = pd.DataFrame({"value": pd.Series(["early", RefusingLabel()], dtype=object)})
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "picker_failure_source", source, raising=False)
    manager = SessionManager()
    monkeypatch.setattr(kernel_agent, "_manager", manager)
    query: dict[str, Any] = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "picker failure", "variableName": "picker_failure_source"},
            backend="pandas",
            page_size=1,
        )
        session_id = opened["metadata"]["sessionId"]
        with pytest.raises((RuntimeError, StopIteration)) as failure:
            manager.get_column_values(session_id, 0, "value", query, limit=1)
        if error_type is RuntimeError:
            assert failure.value is original_error
        else:
            # A generator may wrap StopIteration while retaining its cause;
            # it must never interpret a failed label as successful exhaustion.
            assert failure.value is original_error or failure.value.__cause__ is original_error
        response = json.loads(
            kernel_agent.dispatch_json(
                json.dumps(
                    {
                        "protocolVersion": PROTOCOL_VERSION,
                        "requestId": "picker-label-failure",
                        "priority": "interactive",
                        "request": {
                            "kind": "getColumnValues",
                            "sessionId": session_id,
                            "revision": 0,
                            "viewRequestId": "picker-view",
                            "column": "value",
                            "filterModel": query,
                            "limit": 1,
                        },
                    }
                )
            )
        )
        assert response["requestId"] == "picker-label-failure"
        error = response["response"]
        assert (error["kind"], error["code"], error["recoverable"], error["viewRequestId"]) == (
            "error",
            "runtime_error",
            True,
            "picker-view",
        )
        assert "values" not in error and "hasMore" not in error
        assert manager.get_page(session_id, 0, 0, 1, query)["page"] == opened["page"]
        manager.close_session(session_id, 0)
        assert manager.sessions == {}
    finally:
        manager.close_all()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs and __main__.picker_failure_source is source


@pytest.mark.parametrize("offset", [0, 10**400], ids=["native", "wide"])
def test_integer_value_counts_keep_native_success_and_wide_first_labels(offset: int) -> None:
    from openwrangler_runtime.engines.pandas_engine import _pandas_value_counts

    values = [offset + key for key in range(48) for _ in range(1 + key % 3)]
    for reverse in (False, True):
        ordered = list(reversed(values)) if reverse else values
        source = pd.Series([*ordered, None, pd.NA, float("nan"), Decimal("NaN"), pd.NaT], dtype=object, name="value")
        before = source.copy(deep=True)
        for sort in (False, True):
            actual = _pandas_value_counts(source, sort=sort)
            try:
                native = source.value_counts(dropna=True, sort=sort)
            except OverflowError:
                expected = [(value, ordered.count(value)) for value in dict.fromkeys(ordered)]
                if sort:
                    expected.sort(key=lambda item: -item[1])
                assert list(actual.items()) == expected
                assert actual.index.dtype == object and actual.dtype == np.dtype("int64")
                assert actual.name == "count" and actual.index.name == "value"
            else:
                if sort:
                    # Equal counts keep first occurrence, which Pandas 2 does not promise.
                    native = source.value_counts(dropna=True, sort=False).sort_values(ascending=False, kind="stable")
                pd.testing.assert_series_equal(actual, native)
            if offset:
                assert all(
                    value is next(original for original in ordered if original == value) for value in actual.index
                )
        pd.testing.assert_series_equal(source, before)


@pytest.mark.parametrize("scalar", [np.datetime64, np.timedelta64], ids=["datetime", "duration"])
@pytest.mark.parametrize("unit", ["2D", "2s", "2ns", "ps", "fs", "as", "1000ps"])
def test_object_temporal_counts_refuse_noncanonical_inferred_keys(scalar, unit):
    from openwrangler_runtime.engines.pandas_engine import _pandas_value_counts

    source = pd.Series([scalar(1, unit), scalar(2, unit), scalar(1, unit), None], dtype=object, name="value")
    before = source.copy(deep=True)
    for sort in (False, True):
        try:
            native = source.value_counts(dropna=True, sort=sort)
        except ValueError as error:
            with pytest.raises(ValueError) as failure:
                _pandas_value_counts(source, sort=sort)
            assert failure.value.args == error.args
            continue
        if native.index.dtype != object and not (scalar is np.timedelta64 and unit == "2ns"):
            # Even datetime64[1000ps], whose first value is exactly 1ns, is
            # excluded by this conservative representation policy.
            with pytest.raises(EngineError, match="NumPy temporal units"):
                _pandas_value_counts(source, sort=sort)
        else:
            pd.testing.assert_series_equal(_pandas_value_counts(source, sort=sort), native)
    pd.testing.assert_series_equal(source, before, check_exact=True)


def test_object_temporal_counts_preserve_ordinary_unhashable_zero_and_nat_values():
    from openwrangler_runtime.engines.pandas_engine import _pandas_value_counts

    class UnhashableDuration(timedelta):
        __hash__: Any = None

    controls = [
        pd.Series([UnhashableDuration(seconds=1), UnhashableDuration(seconds=2)] * 2, dtype=object),
        pd.Series([np.datetime64(1, "s"), np.datetime64(2, "s"), None], dtype=object),
        pd.Series([np.timedelta64(1, "ns"), np.timedelta64(2, "ns"), None], dtype=object),
        pd.Series(pd.to_datetime([1, 2, 1, None], unit="s")),
        pd.Series(pd.to_timedelta([1, 2, 1, None], unit="s")),
        pd.Series([], dtype=object),
    ]
    for kind in ("datetime64", "timedelta64"):
        for unit in ("2s", "2ns", "ps", "1000ps"):
            dtype = np.dtype(f"{kind}[{unit}]")
            zero = np.zeros(1, dtype=dtype)[0]
            missing = np.array("NaT", dtype=dtype)[()]
            controls.append(pd.Series([zero, missing, None], dtype=object))
    for source in controls:
        before = source.copy(deep=True)
        for sort in (False, True):
            try:
                native = source.value_counts(dropna=True, sort=sort)
            except ValueError as error:
                # Some Pandas versions already refuse finer-unit NaT conversion.
                with pytest.raises(ValueError) as failure:
                    _pandas_value_counts(source, sort=sort)
                assert failure.value.args == error.args
            else:
                pd.testing.assert_series_equal(_pandas_value_counts(source, sort=sort), native)
        pd.testing.assert_series_equal(source, before, check_exact=True)

    for neighbor in (np.int64(1), UnhashableDuration(seconds=1)):
        source = pd.Series([np.timedelta64(1, ("s", 2)), np.timedelta64(2, ("s", 2)), neighbor], dtype=object)
        before = source.copy(deep=True)
        native = source.value_counts()
        if native.index.dtype != object:
            # Numeric representative restoration must not conceal a narrowed
            # temporal index, and unhashable neighbors must not bypass refusal.
            with pytest.raises(EngineError, match="NumPy temporal units"):
                _pandas_value_counts(source)
        else:
            pd.testing.assert_series_equal(_pandas_value_counts(source), native)
        pd.testing.assert_series_equal(source, before, check_exact=True)


@pytest.mark.parametrize("scalar", [np.datetime64, np.timedelta64], ids=["datetime", "duration"])
def test_temporal_choice_identity_or_refusal_preserves_public_session(monkeypatch: pytest.MonkeyPatch, scalar):
    import __main__

    values = [scalar(1, "2s"), scalar(2, "2s"), scalar(1, "2s"), scalar(1, "s"), None]
    source = pd.DataFrame({"value": pd.Series(values, dtype=object), "row": range(len(values))})
    source.index = pd.Index(["same"] * len(values), name="original")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "temporal_count_source", source, raising=False)
    manager = SessionManager()
    query: dict[str, Any] = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "temporal counts", "variableName": "temporal_count_source"},
            backend="pandas",
            page_size=10,
        )
        metadata = opened["metadata"]
        session_id, revision = metadata["sessionId"], metadata["revision"]
        value_id = metadata["schema"][0]["id"]
        inferred = source["value"].value_counts().index.dtype != object
        if inferred and scalar is np.datetime64:
            for call in (
                lambda: manager.get_column_values(session_id, revision, "value", query, limit=1),
                lambda: manager.get_summary(session_id, revision, query, [value_id]),
            ):
                with pytest.raises(EngineError, match="NumPy temporal units"):
                    call()
        else:
            choices = manager.get_column_values(session_id, revision, "value", query, limit=1)
            assert choices["hasMore"] and choices["values"][0]["count"] == 2
            choice = choices["values"][0]
            selection = {
                "filters": [
                    {
                        "column": "value",
                        "type": metadata["schema"][0]["type"],
                        "predicates": [],
                        "valueFilter": {
                            "kind": "values",
                            "selectedValues": [choice["selectionValue"]],
                            "includeNulls": False,
                            "includeNaN": False,
                        },
                    }
                ],
                "sort": [],
            }
            selected = manager.get_page(session_id, revision, 0, 10, selection)["page"]
            assert [row["values"][1]["raw"] for row in selected["rows"]] == [0, 2]
            summary = manager.get_summary(session_id, revision, query, [value_id])["summaries"][0]
            assert summary["topValues"][0] == choice
            assert summary["nullCount"] == 1
        # Search and viewing filters narrow the source before native counting.
        narrowed = manager.get_column_values(
            session_id, revision, "value", query, search=normalize_cell(values[3])["display"]
        )
        assert [choice["count"] for choice in narrowed["values"]] == [1]
        safe_view = {
            "filters": [
                {
                    "column": "row",
                    "type": "integer",
                    "predicates": [],
                    "valueFilter": {
                        "kind": "values",
                        "selectedValues": [3],
                        "includeNulls": False,
                        "includeNaN": False,
                    },
                }
            ],
            "sort": [],
        }
        summary = manager.get_summary(session_id, revision, safe_view, [value_id])["summaries"][0]
        assert summary["distinctCount"] == summary["totalCount"] == 1
        restored = manager.get_page(session_id, revision, 0, 10, query)
        assert restored["page"] == opened["page"]
        for key in ("sessionId", "revision", "source"):
            assert restored["metadata"][key] == metadata[key]
    finally:
        manager.close_all()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs and __main__.temporal_count_source is source


@pytest.mark.parametrize(
    "unit,ticks",
    [
        ("Y", 1),
        ("M", 1),
        ("generic", 1000000000),
        ("Y", 0),
        ("M", 0),
        ("generic", 0),
        ("Y", None),
        ("M", None),
        ("generic", None),
    ],
)
def test_calendar_duration_choices_never_publish_fixed_seconds(monkeypatch: pytest.MonkeyPatch, unit, ticks):
    import __main__

    value = np.timedelta64("NaT" if ticks is None else ticks, unit)
    source = pd.DataFrame({"value": pd.Series([value, value, None], dtype=object)})
    source.index = pd.Index(["same"] * 3, name="original")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "calendar_duration_source", source, raising=False)
    assert typed_selection_value(value, "duration") is None
    manager = SessionManager()
    query: dict[str, Any] = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "calendar duration", "variableName": "calendar_duration_source"},
            backend="pandas",
            page_size=3,
        )
        metadata = opened["metadata"]
        session_id, revision = metadata["sessionId"], metadata["revision"]
        value_id = metadata["schema"][0]["id"]
        assert opened["page"]["rows"][0]["values"][0] == normalize_cell(value)
        if ticks is not None and source["value"].value_counts().index.dtype.kind == "m":
            for call in (
                lambda: manager.get_column_values(session_id, revision, "value", query),
                lambda: manager.get_summary(session_id, revision, query, [value_id]),
            ):
                with pytest.raises(EngineError, match="NumPy temporal units"):
                    call()
        else:
            expected = [] if ticks is None else [{"value": str(value), "count": 2, "selectionValue": None}]
            choices = manager.get_column_values(session_id, revision, "value", query)
            assert choices["values"] == expected and not choices["hasMore"]
            summary = manager.get_summary(session_id, revision, query, [value_id])["summaries"][0]
            assert summary["topValues"] == expected and summary["distinctCount"] == len(expected)
        assert manager.get_column_values(session_id, revision, "value", query, search="not-a-duration")["values"] == []
        restored = manager.get_page(session_id, revision, 0, 3, query)
        assert restored["page"] == opened["page"]
        for key in ("sessionId", "revision", "source"):
            assert restored["metadata"][key] == metadata[key]
    finally:
        manager.close_all()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs and __main__.calendar_duration_source is source


def test_numeric_key_preserves_custom_numeric_and_temporal_native_behavior():
    from openwrangler_runtime.engines.base import normalized_numeric_sum
    from openwrangler_runtime.engines.pandas_engine import _pandas_numeric_key, _pandas_value_counts

    class UnhashableFloat(float):
        __hash__: Any = None

    class UnhashableNumpyFloat(np.float64):
        __hash__: Any = None

    original_error = OverflowError("Custom integer float refusal")

    class FloatRefusingInteger(int):
        def __float__(self) -> float:
            raise original_error

    custom_integer = pd.Series([FloatRefusingInteger(1), None], dtype=object)
    try:
        native_integer_counts = custom_integer.value_counts(sort=False)
    except OverflowError as error:
        with pytest.raises(OverflowError) as failure:
            _pandas_value_counts(custom_integer, sort=False)
        assert failure.value is error is original_error
    else:
        pd.testing.assert_series_equal(_pandas_value_counts(custom_integer, sort=False), native_integer_counts)
    for values in ([FloatRefusingInteger(1), None], [0, FloatRefusingInteger(1), 2]):
        with pytest.raises(OverflowError) as failure:
            PandasEngine().summaries(pd.DataFrame({"value": pd.Series(values, dtype=object)}))
        assert failure.value is original_error
    with pytest.raises(OverflowError) as failure:
        normalized_numeric_sum(FloatRefusingInteger(1), "integer")
    assert failure.value is original_error

    unchanged = [
        1,
        0.5,
        True,
        Decimal("1"),
        np.bool_(True),
        np.timedelta64(1, "ns"),
        np.timedelta64("NaT", "ns"),
        np.datetime64("2000-01-01"),
        UnhashableFloat(1),
        UnhashableNumpyFloat(1),
        None,
        np.float32(np.nan),
    ]
    series = pd.Series(unchanged, dtype=object)
    assert _pandas_numeric_key(series) is series
    for first in (UnhashableFloat(1), UnhashableNumpyFloat(1), np.timedelta64(1, "ns"), "1", b"1"):
        for reverse in (False, True):
            value = np.float32(1)
            values = [value, first] if reverse else [first, value]
            source = pd.Series(values, dtype=object)
            native_values = [float(value) if item is value else item for item in values]
            native = pd.Series(native_values, dtype=object).value_counts(sort=False)
            actual = _pandas_value_counts(source, sort=False)
            assert actual.tolist() == native.tolist()
            assert all(any(item is original for original in values) for item in actual.index)
            assert all(actual is original for actual, original in zip(source.array, values, strict=True))
    empty = pd.Series([], dtype=object)
    assert _pandas_numeric_key(empty) is empty
    assert _pandas_value_counts(empty).empty
    all_missing = pd.Series([None, pd.NA, np.nan, np.float32(np.nan), Decimal("NaN")], dtype=object)
    assert _pandas_value_counts(all_missing).empty


def test_numeric_key_does_not_read_custom_numpy_dtype():
    from openwrangler_runtime.engines.pandas_engine import _pandas_numeric_key

    class CustomDtype(np.float64):
        @property
        def dtype(self):
            raise AssertionError("A comparison key must not read a subclass dtype property")

    value = CustomDtype(1)
    source = pd.DataFrame({"value": pd.Series([value, "text"], dtype=object)})
    before = source.copy(deep=True)
    series = source["value"]
    assert _pandas_numeric_key(series) is series
    engine = PandasEngine()
    counts, truncated = engine.column_values(source, "value")
    assert not truncated
    assert [(item["value"], item["count"]) for item in counts] == [("1.0", 1), ("text", 1)]
    assert engine.summaries(source)[0]["distinctCount"] == 2
    assert engine.header_stats(source)["duplicateRows"] == 0
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    step = bind_step(
        validate_step({"id": "unique", "kind": "dropDuplicates", "params": {"columns": [lineage[0]]}}), schema, lineage
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([step]), namespace)
    for result in (engine.apply_transform(source, step), namespace["clean_data"](source)):
        pd.testing.assert_frame_equal(result, source)
        assert result["value"].iloc[0] is value
    pd.testing.assert_frame_equal(source, before)


@pytest.mark.parametrize(
    ("scalar_name", "module", "text", "attributes"),
    [
        pytest.param("NAType", __name__, "present", {}, id="NAType"),
        pytest.param("NaTType", __name__, "present", {}, id="NaTType"),
        pytest.param("bool", __name__, "present", {}, id="bool"),
        pytest.param("bool_", __name__, "present", {}, id="bool_"),
        pytest.param("datetime64", __name__, "present", {}, id="datetime64-no-item"),
        pytest.param("datetime64", __name__, "present", {"item": lambda self: None}, id="datetime64-item-none"),
        pytest.param("timedelta64", __name__, "NaT", {}, id="timedelta64-NaT"),
        pytest.param("Timedelta", __name__, "present", {"value": 1_000_000_000}, id="Timedelta"),
        pytest.param("generic", "numpy", "present", {"item": lambda self: 7}, id="numpy-generic-metadata"),
    ],
)
@pytest.mark.parametrize("nested", [False, True])
def test_scalar_type_names_preserve_cells_and_nested_json(
    monkeypatch: pytest.MonkeyPatch,
    scalar_name: str,
    module: str,
    text: str,
    attributes: dict[str, Any],
    nested: bool,
) -> None:
    import __main__

    class PresentValue:
        def __str__(self) -> str:
            return text

        def __eq__(self, _other: object) -> bool:
            raise AssertionError("sentinel recognition must not invoke scalar equality")

    value = type(scalar_name, (PresentValue,), {"__module__": module, **attributes})()
    cell_value = {"value": value, "items": [value, pd.NA, pd.NaT]} if nested else value
    expected_raw = {"value": text, "items": [text, None, None]} if nested else text
    cell = normalize_cell(cell_value)
    assert cell["kind"] == ("struct" if nested else "unknown")
    assert cell["raw"] == expected_raw
    assert not cell["isNull"] and not cell["isNaN"]
    source = pd.DataFrame({"value": pd.Series([cell_value], dtype=object)})
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "sentinel_cell_source", source, raising=False)
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "sentinel cell", "variableName": "sentinel_cell_source"},
            backend="pandas",
            page_size=1,
        )
        actual = opened["page"]["rows"][0]["values"][0]
        assert actual == cell
        assert json.loads(json.dumps(actual, allow_nan=False))["raw"] == expected_raw
        manager.close_session(opened["metadata"]["sessionId"], 0)
    finally:
        manager.close_all()
    assert not manager.sessions
    assert source.iloc[0, 0] is cell_value
    pd.testing.assert_frame_equal(source, before)
    assert source.attrs == before.attrs


@pytest.mark.parametrize(
    "missing,present",
    [(np.timedelta64("NaT", "ns"), np.timedelta64(1, "s")), (np.datetime64("NaT", "ns"), np.datetime64("2024-01-01"))],
    ids=["duration", "datetime"],
)
def test_object_numpy_nat_null_filters_match_grid_and_summary(monkeypatch: pytest.MonkeyPatch, missing, present):
    import __main__

    values = [missing, missing, pd.NaT, None, float("nan"), present]
    source = pd.DataFrame({"value": pd.Series(values, dtype=object), "row": range(len(values))})
    source.index = pd.Index(["same"] * len(values), name="original")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "object_nat_source", source, raising=False)
    manager, engine = SessionManager(), PandasEngine()
    query: dict[str, Any] = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "object NaT", "variableName": "object_nat_source"},
            backend="pandas",
            page_size=6,
        )
        metadata = opened["metadata"]
        session_id, revision = metadata["sessionId"], metadata["revision"]
        rows = opened["page"]["rows"]
        # Only float columns hold NaN values, so NaN beside temporal values is missing like NaT.
        assert [row["values"][1]["raw"] for row in rows if row["values"][0]["isNull"]] == [0, 1, 2, 3, 4]
        assert not any(row["values"][0]["isNaN"] for row in rows)
        summary = manager.get_summary(session_id, revision, query, [metadata["schema"][0]["id"]])["summaries"][0]
        assert summary["nullCount"] == 5 and summary["nanCount"] == 0
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        rules = [
            ({"predicates": [{"kind": "predicate", "operator": "isNull"}]}, [0, 1, 2, 3, 4]),
            ({"predicates": [{"kind": "predicate", "operator": "isNotNull"}]}, [5]),
            (
                {
                    "predicates": [],
                    "valueFilter": {"kind": "values", "selectedValues": [], "includeNulls": True, "includeNaN": False},
                },
                [0, 1, 2, 3, 4],
            ),
            (
                {
                    "predicates": [],
                    "valueFilter": {"kind": "values", "selectedValues": [], "includeNulls": False, "includeNaN": True},
                },
                [],
            ),
        ]
        for rule, expected_rows in rules:
            column_filter = {"column": "value", "type": metadata["schema"][0]["type"], **rule}
            model = {"filters": [column_filter], "sort": []}
            page = manager.get_page(session_id, revision, 0, 6, model)["page"]
            assert [row["values"][1]["raw"] for row in page["rows"]] == expected_rows
            bound_model = {**model, "filters": [{**column_filter, "column": lineage[0]}]}
            step = bind_step(
                validate_step({"id": "missing", "kind": "filterRows", "params": {"filterModel": bound_model}}),
                schema,
                lineage,
            )
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([step]), namespace)
            for result in (engine.apply_transform(source, step), namespace["clean_data"](source)):
                pd.testing.assert_frame_equal(result, source.iloc[expected_rows], check_exact=True)
        restored = manager.get_page(session_id, revision, 0, 6, query)
        assert restored["page"] == opened["page"]
        for key in ("sessionId", "revision", "source"):
            assert restored["metadata"][key] == metadata[key]
    finally:
        manager.close_all()
        engine.close()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs and __main__.object_nat_source is source


@pytest.mark.parametrize("pandas_duration", [False, True])
@pytest.mark.parametrize("nested", [False, True])
def test_duration_subclasses_preserve_native_value_in_cells(pandas_duration: bool, nested: bool) -> None:
    if pandas_duration:

        class WrappedDuration(pd.Timedelta):
            pass

        value = WrappedDuration(1, unit="ns")
        expected = "0.000000001"
    else:

        class Timedelta(timedelta):
            value = 7_000_000_000

        value = Timedelta(seconds=2)
        expected = 2.0
    cell_value = {"value": value} if nested else value
    cell = normalize_cell(cell_value)
    assert cell["kind"] == ("struct" if nested else "duration")
    assert cell["raw"] == ({"value": expected} if nested else expected)
    source = pd.DataFrame({"value": pd.Series([cell_value], dtype=object)})
    engine = PandasEngine()
    try:
        schema = engine.schema(source)
        page = engine.page(source, 0, 1, column_projection=[(0, schema[0]["id"])])
        assert page["rows"][0]["values"][0] == cell
        assert source.iloc[0, 0] is cell_value
    finally:
        engine.close()


def test_typed_cells_preserve_values_json_cannot_represent_directly() -> None:
    assert normalize_cell(2**63)["raw"] == str(2**63)
    assert normalize_cell(Decimal("1.2300"))["kind"] == "decimal"
    assert normalize_cell(float("nan"))["kind"] == "nan"
    assert normalize_cell(float("-inf"))["sign"] == -1
    assert normalize_cell(datetime(2026, 7, 15, 12, 30))["raw"] == "2026-07-15T12:30:00"
    assert normalize_cell(date(2026, 7, 15))["raw"] == "2026-07-15"


@pytest.mark.parametrize(
    "value,raw,display,portable",
    [
        (timedelta(seconds=2), 2.0, "0:00:02", True),
        (timedelta(seconds=2, microseconds=123456), 2.123456, "0:00:02.123456", True),
        (timedelta(microseconds=1), "0.000001", "0:00:00.000001", True),
        (timedelta(microseconds=-1), "-0.000001", "-1 day, 23:59:59.999999", True),
        (timedelta(days=100000, microseconds=1), "8640000000.000001", "100000 days, 0:00:00.000001", True),
        (timedelta(days=999999999, microseconds=1), "86399999913600.000001", "999999999 days, 0:00:00.000001", True),
        (pd.Timedelta(9 * 10**18 + 1000, "ns"), "9000000000.000001", "104166 days, 16:00:00.000001", True),
        (pd.Timedelta(10**17 + 1, "ns"), "100000000.000000001", "1157 days, 9:46:40.000000001", False),
        (pd.Timedelta(np.timedelta64(10**12, "s")), 1000000000000.0, "11574074 days, 1:46:40", True),
        (pd.Timedelta(np.timedelta64(10**15 + 1, "ms")), 1000000000000.001, "11574074 days, 1:46:40.001000", True),
        (pd.Timedelta(np.timedelta64(10**18 + 1, "us")), "1000000000000.000001", "11574074 days, 1:46:40.000001", True),
        (
            pd.Timedelta(np.timedelta64(-(10**18 + 1), "us")),
            "-1000000000000.000001",
            "-11574075 days, 22:13:19.999999",
            True,
        ),
        (pd.Timedelta(np.timedelta64(2**63 - 1, "us")), "9223372036854.775807", "106751991 days, 4:00:54.775807", True),
        (
            pd.Timedelta(np.timedelta64(-(2**63 - 1), "us")),
            "-9223372036854.775807",
            "-106751992 days, 19:59:05.224193",
            True,
        ),
        (
            pd.Timedelta(np.timedelta64(2**63 - 1, "ms")),
            "9223372036854775.807",
            "106751991167 days, 7:12:55.807000",
            False,
        ),
        (np.timedelta64(500000000, "D"), 43200000000000.0, "500000000 days, 0:00:00", True),
        (np.array(2**62, dtype="timedelta64[2us]")[()], "9223372036854.775808", "106751991 days, 4:00:54.775808", True),
        (
            np.array(2**62, dtype="timedelta64[1000us]")[()],
            "4611686018427387.904",
            "53375995583 days, 15:36:27.904000",
            False,
        ),
        (np.array(1000, dtype="timedelta64[2ns]")[()], "0.000002", "0:00:00.000002", True),
        (np.array(1, dtype="timedelta64[2ns]")[()], "0.000000002", "0:00:00.000000002", False),
        (np.timedelta64(1, "ps"), "0.000000000001", "0:00:00.000000000001", False),
        (np.timedelta64(-1, "fs"), "-0.000000000000001", "-1 day, 23:59:59.999999999999999", False),
        (np.timedelta64(1, "as"), "0.000000000000000001", "0:00:00.000000000000000001", False),
    ],
)
def test_duration_cells_keep_exact_seconds_and_portable_selection(value, raw, display, portable) -> None:
    with localcontext() as context:
        context.prec = 3
        context.clear_flags()
        cell = normalize_cell(value)
        assert cell == {"kind": "duration", "raw": raw, "display": display, "isNull": False, "isNaN": False}
        assert normalize_cell({"value": [value]})["raw"] == {"value": [raw]}
        assert json.loads(json.dumps(cell, allow_nan=False)) == cell
        token = typed_selection_value(value, "duration")
        if portable:
            assert token is not None and token["cell"] == cell
            numerator, denominator = Decimal(str(raw)).as_integer_ratio()
            expected = timedelta(microseconds=numerator * 1_000_000 // denominator)
            assert coerce_typed_view_value(token, "duration") == expected
        else:
            assert token is None
            grid_token = {"kind": "typedSelection", "version": 1, "columnType": "duration", "cell": cell}
            with pytest.raises(EngineError):
                coerce_typed_view_value(grid_token, "duration")
        assert context.prec == 3 and not any(context.flags.values())


def test_duration_display_spells_python_timedelta_text() -> None:
    import random

    generator = random.Random(1698)
    extremes = [timedelta.max // timedelta(microseconds=1), timedelta.min // timedelta(microseconds=1)]
    for microseconds in [0, 1, -1, 86_400_000_000, -86_400_000_000, *extremes]:
        assert duration_display(microseconds, 1_000_000) == str(timedelta(microseconds=microseconds))
    for _ in range(2_000):
        microseconds = generator.randint(-(10**17), 10**17)
        assert duration_display(microseconds, 1_000_000) == str(timedelta(microseconds=microseconds))
    # Finer ticks add three fraction digits at a time until the fraction is exact.
    assert duration_display(1_000, 10**9) == "0:00:00.000001"
    assert duration_display(1_500, 10**9) == "0:00:00.000001500"
    assert duration_display(-1, 10**9) == "-1 day, 23:59:59.999999999"
    assert duration_display(1, 10**12) == "0:00:00.000000000001"
    assert duration_display(3, 1) == "0:00:03"
    assert duration_display(2 * 86_400_000, 1_000) == "2 days, 0:00:00"


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize(
    "values,seconds",
    [
        ([timedelta(seconds=v) for v in [1, 2, 1]], ["1", "2", "1"]),
        ([timedelta(microseconds=v) for v in [-1, -2, -1]], ["-0.000001", "-0.000002", "-0.000001"]),
        (
            [timedelta.max, timedelta.min, timedelta.max],
            ["86399999999999.999999", "-86399999913600", "86399999999999.999999"],
        ),
        ([np.timedelta64(v, "ns") for v in [1000, 1001, 1000]], ["0.000001", "0.000001001", "0.000001"]),
        (
            [np.array(v, dtype="timedelta64[2ns]")[()] for v in [1000, 1001, 1000]],
            ["0.000002", "0.000002002", "0.000002"],
        ),
        ([np.array(v, dtype="timedelta64[2s]")[()] for v in [1, 2, 1]], ["2", "4", "2"]),
        ([pd.Timedelta(v, "ns") for v in [1000, 1001, 1000]], ["0.000001", "0.000001001", "0.000001"]),
        ([pd.Timedelta(np.timedelta64(86399999913601, "s"))] * 2, ["86399999913601"] * 2),
        ([np.timedelta64(1000, "ns"), timedelta(microseconds=1), pd.Timedelta(1, "us")], ["0.000001"] * 3),
        (
            [
                np.timedelta64(86399999913601, "s"),
                timedelta(days=999999999, seconds=1),
                pd.Timedelta(np.timedelta64(86399999913601, "s")),
            ],
            ["86399999913601"] * 3,
        ),
        ([np.timedelta64(2**63 - 1, "D"), np.timedelta64(1, "s")], [str((2**63 - 1) * 86400), "1"]),
        (
            [np.timedelta64(-1000, "ns"), timedelta(microseconds=-1), np.timedelta64(-1001, "ns")],
            ["-0.000001", "-0.000001", "-0.000001001"],
        ),
    ],
)
def test_pandas_object_duration_choices_select_their_exact_counted_rows(values, seconds, missing) -> None:
    from collections import Counter
    from fractions import Fraction

    original = list(values)
    if missing:
        values = [*values, None, pd.NA, pd.NaT, np.timedelta64("NaT", "ns"), float("nan"), Decimal("NaN")]
    source = pd.DataFrame({"value": pd.Series(values, dtype=object), "row": range(len(values))})
    source.index = pd.Index(["same"] * len(source), name="retained")
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    exact = [Fraction(value) for value in seconds]
    counts = Counter(exact)
    labels = {}
    for value, key in zip(original, exact, strict=True):
        labels.setdefault(key, normalize_cell(value)["display"])
    engine = PandasEngine()
    try:
        choices, has_more = engine.column_values(source, "value")
        assert not has_more
        assert {item["value"]: item["count"] for item in choices} == {
            labels[key]: count for key, count in counts.items()
        }
        summary = engine.summaries(source)[0]
        assert summary["distinctCount"] == len(counts)
        assert {item["value"]: item["count"] for item in summary["topValues"]} == {
            labels[key]: count for key, count in counts.items()
        }
        # Durations hold no NaN values, so every missing marker is null.
        assert (summary["nullCount"], summary["nanCount"]) == (6 if missing else 0, 0)
        if all(type(value) is timedelta for value in original):
            page = engine.page(source, 0, len(original))
            assert [row["values"][0]["display"] for row in page["rows"]] == [str(value) for value in original]
            for choice in choices:
                assert engine.column_values(source, "value", search=choice["value"]) == ([choice], False)
        schema = engine.schema(source)
        assert schema[0]["type"] == "duration"
        lineage = source_lineage(schema)
        for choice in choices:
            key = next(key for key, label in labels.items() if label == choice["value"])
            microseconds = key * 1_000_000
            portable = (
                microseconds.denominator == 1 and -999999999 * 86400000000 <= microseconds < 1000000000 * 86400000000
            )
            assert (choice["selectionValue"] is not None) == portable
            if not portable:
                continue
            assert Fraction(str(choice["selectionValue"]["cell"]["raw"])) == key
            expected = [position for position, value in enumerate(exact) if value == key]
            column_filter = {
                "column": "value",
                "type": "duration",
                "predicates": [],
                "valueFilter": {
                    "kind": "values",
                    "selectedValues": [choice["selectionValue"]],
                    "includeNulls": missing,
                    "includeNaN": False,
                },
            }
            if missing:
                expected += list(range(len(original), len(original) + 6))
            model = {"filters": [column_filter], "sort": []}
            step = bind_step(
                validate_step(
                    {
                        "id": "duration",
                        "kind": "filterRows",
                        "params": {"filterModel": {"filters": [{**column_filter, "column": lineage[0]}], "sort": []}},
                    }
                ),
                schema,
                lineage,
            )
            scope = {}
            exec(engine.compile_plan([step]), scope)
            for result in (
                engine.apply_filter_model(source, model),
                engine.apply_transform(source, step),
                scope["clean_data"](source),
            ):
                pd.testing.assert_frame_equal(result, source.iloc[expected], check_exact=True)
            assert len(expected) == choice["count"] + (6 if missing else 0)
        pd.testing.assert_frame_equal(source, before, check_exact=True)
        assert source.attrs == before.attrs
    finally:
        engine.close()


@pytest.mark.parametrize("family", ["calendar", "unitless", "custom"])
def test_mixed_object_duration_refusal_preserves_source_and_null_filters(family) -> None:
    class CustomDuration(timedelta):
        pass

    resident = (
        np.timedelta64(1, "Y")
        if family == "calendar"
        else np.timedelta64(1)
        if family == "unitless"
        else CustomDuration(seconds=2)
    )
    source = pd.DataFrame(
        {"value": pd.Series([np.timedelta64(1, "s"), resident, None], dtype=object), "row": [0, 1, 2]}
    )
    source.index = pd.Index(["same"] * len(source), name="original")
    before = source.copy(deep=True)
    engine = PandasEngine()
    try:
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        rule = {
            "column": "value",
            "type": "duration",
            "predicates": [{"kind": "predicate", "operator": "equals", "value": "1"}],
        }
        model = {"filters": [rule], "sort": []}
        step = bind_step(
            validate_step(
                {
                    "id": "mixed-duration",
                    "kind": "filterRows",
                    "params": {"filterModel": {"filters": [{**rule, "column": lineage[0]}], "sort": []}},
                }
            ),
            schema,
            lineage,
        )
        scope = {}
        exec(engine.compile_plan([step]), scope)
        for call in (
            lambda: engine.column_values(source, "value"),
            lambda: engine.summaries(source),
            lambda: engine.apply_filter_model(source, model),
            lambda: scope["clean_data"](source),
        ):
            with pytest.raises(ValueError, match="Object duration comparisons"):
                call()
        page = engine.page(source, 0, 3)
        assert len(page["rows"]) == 3
        rule["predicates"] = [{"kind": "predicate", "operator": "isNull"}]
        pd.testing.assert_frame_equal(engine.apply_filter_model(source, model), source.iloc[[2]])
        assert engine.column_values(source, "value", search="0:00:01")[0][0]["count"] == 1
        pd.testing.assert_frame_equal(source, before, check_exact=True)
    finally:
        engine.close()


def test_numpy_duration_units_keep_fixed_seconds_and_refuse_calendar_values() -> None:
    for unit, seconds in [("W", 604800), ("D", 86400), ("h", 3600), ("m", 60), ("s", 1), ("ms", 0.001)]:
        value = np.timedelta64(1, unit)
        assert normalize_cell(value)["raw"] == seconds
    for value in [np.timedelta64(1, "Y"), np.timedelta64(1, "M"), np.timedelta64(1)]:
        assert normalize_cell(value)["raw"] == str(value)
        assert typed_selection_value(value, "duration") is None
    assert normalize_cell(np.array("NaT", dtype="timedelta64[2ns]")[()])["isNull"]


@pytest.mark.parametrize(
    "unit,ticks,adjacent,neighbor,portable,storage",
    [
        ("ns", 2_123_456_000, 2_123_457_000, 2_120_000_000, True, "numpy"),
        ("ns", 9 * 10**18 + 1000, 9 * 10**18 + 2000, 9 * 10**18 + 2000, True, "numpy"),
        ("ns", 10**17 + 1, 10**17 + 1001, 10**17, False, "numpy"),
        ("s", 10**12, 10**12 + 1, 0, True, "numpy"),
        ("ms", 10**15 + 1, 10**15 + 2, 0, True, "numpy"),
        ("us", 10**18 + 1, 10**18 + 2, 0, True, "numpy"),
        ("us", -(10**18 + 1), -(10**18 + 2), 0, True, "numpy"),
        ("ms", 2**63 - 1, 2**63 - 2, 0, False, "numpy"),
        ("s", 1, 2, 0, True, "sparse"),
        ("2s", 1, 2, 0, True, "sparse"),
        ("3ms", 1, 2, 0, True, "sparse"),
        ("3ns", 1, 2, 0, False, "sparse"),
        ("us", -(2**63), -(2**63) + 1, 0, True, "arrow"),
        ("us", 1, 2, 0, True, "arrow"),
        ("us", -(2**63), -(2**63) + 1, 0, True, "dictionary"),
        ("us", 1, 2, 0, True, "dictionary"),
    ],
)
def test_duration_session_choices_and_grid_tokens_keep_source_rows(
    monkeypatch: pytest.MonkeyPatch, unit: str, ticks: int, adjacent: int, neighbor: int, portable: bool, storage: str
) -> None:
    import pyarrow as pa

    import __main__

    if (
        storage == "sparse"
        and unit not in {"s", "ms", "us", "ns"}
        and tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1)
    ):
        pytest.skip("Pandas 3.1 rejects timedelta64 unit multipliers in SparseArray")

    array: pa.Array | None = None
    native: Any = None
    if storage in {"numpy", "sparse"}:
        native = np.array([ticks, adjacent, ticks, neighbor, -(2**63)], dtype=np.int64).view(f"timedelta64[{unit}]")
        source = pd.DataFrame(
            {"value": pd.arrays.SparseArray(native) if storage == "sparse" else native, "row": range(5)}
        )
    else:
        native_array: pa.Array = pa.array([ticks, adjacent, ticks, neighbor, None], type=pa.duration(unit))
        if storage == "dictionary":
            native_array = native_array.dictionary_encode()
        array = native_array
        source = pd.DataFrame(
            {"value": pd.Series(native_array, dtype=pd.ArrowDtype(native_array.type)), "row": range(5)}
        )
    source.index = pd.Index(["same"] * 5, name="original")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "duration_selection_source", source, raising=False)
    manager = SessionManager()
    engine = PandasEngine()
    try:
        with localcontext() as context:
            context.prec = 3
            opened = manager.open_session(
                {
                    "kind": "notebookVariable",
                    "label": "duration selection",
                    "variableName": "duration_selection_source",
                },
                backend="pandas",
                page_size=5,
            )
            metadata = opened["metadata"]
            sid, revision = metadata["sessionId"], metadata["revision"]
            unfiltered = {"filters": [], "sort": []}
            choice = manager.get_column_values(sid, revision, "value", unfiltered)["values"][0]
            cell = opened["page"]["rows"][0]["values"][0]
            assert choice["count"] == 2 and choice["value"] == cell["display"]
            if storage in {"arrow", "dictionary"}:
                # Pandas boxes the minimum tick as NaT, but its cell still shows the duration.
                assert cell["display"] == ("0:00:00.000001" if ticks == 1 else "-106751992 days, 19:59:05.224192")
                assert cell["raw"] == ("0.000001" if ticks == 1 else "-9223372036854.775808") and not cell["isNull"]
            if storage in {"arrow", "dictionary", "sparse"}:
                searched = manager.get_column_values(sid, revision, "value", unfiltered, search=choice["value"])
                assert searched["values"] == [choice] and not searched["hasMore"]
                choice = searched["values"][0]
            tokens = [{"kind": "typedSelection", "version": 1, "columnType": "duration", "cell": cell}]
            if portable:
                tokens.append(choice["selectionValue"])
            else:
                assert choice["selectionValue"] is None
            for token in tokens:
                model = {
                    "filters": [
                        {
                            "column": "value",
                            "type": "duration",
                            "predicates": [],
                            "valueFilter": {
                                "kind": "values",
                                "selectedValues": [token],
                                "includeNulls": False,
                                "includeNaN": False,
                            },
                        }
                    ],
                    "sort": [],
                }
                schema = engine.schema(source)
                lineage = source_lineage(schema)
                step = bind_step(
                    validate_step(
                        {
                            "id": "duration-selection",
                            "kind": "filterRows",
                            "params": {
                                "filterModel": {
                                    "filters": [{**model["filters"][0], "column": lineage[0]}],
                                    "sort": [],
                                }
                            },
                        }
                    ),
                    schema,
                    lineage,
                )
                namespace: dict[str, Any] = {}
                exec(engine.compile_plan([step]), namespace)
                if portable:
                    page = manager.get_page(sid, revision, 0, 5, model)["page"]
                    assert [row["values"][1]["raw"] for row in page["rows"]] == [0, 2]
                    for actual in [engine.apply_transform(source, step), namespace["clean_data"](source)]:
                        if storage in {"numpy", "sparse"}:
                            pd.testing.assert_frame_equal(actual, source.iloc[[0, 2]], check_exact=True)
                        else:
                            assert array is not None
                            pd.testing.assert_series_equal(actual["row"], source["row"].iloc[[0, 2]])
                            assert actual.attrs == source.attrs and actual.columns.equals(source.columns)
                            actual_array = cast(pd.arrays.ArrowExtensionArray, actual["value"].array).__arrow_array__()
                            assert actual_array.type == array.type
                            assert actual_array.cast(pa.duration(unit)).cast(pa.int64()).to_pylist() == [ticks, ticks]
                else:
                    with pytest.raises(EngineError):
                        manager.get_page(sid, revision, 0, 5, model)
                    with pytest.raises((EngineError, ValueError)):
                        engine.apply_transform(source, step)
                    with pytest.raises((ValueError, OverflowError)):
                        namespace["clean_data"](source)
            restored = manager.get_page(sid, revision, 0, 5, unfiltered)
            assert [row["values"][1]["raw"] for row in restored["page"]["rows"]] == list(range(5))
            assert all(restored["metadata"][key] == metadata[key] for key in ("sessionId", "revision", "source"))
    finally:
        manager.close_all()
        engine.close()
    if storage in {"numpy", "sparse"}:
        pd.testing.assert_frame_equal(source, before, check_exact=True)
    else:
        assert array is not None
        assert (
            cast(pd.arrays.ArrowExtensionArray, source["value"].array)
            .__arrow_array__()
            .equals(pa.chunked_array([array]))
        )
        assert source.index.equals(before.index) and source.columns.equals(before.columns)
        pd.testing.assert_series_equal(source["row"], before["row"], check_exact=True)
    assert source.attrs == before.attrs


def test_typed_cells_normalize_numpy_and_pandas_scalars() -> None:
    for kind in ("datetime64", "timedelta64"):
        for unit in ("D", "ns", "2s", "ps"):
            missing, present = np.array([-(2**63), -(2**63) + 1], dtype=np.int64).view(f"{kind}[{unit}]")
            assert is_null_scalar(missing) is True
            assert is_null_scalar(present) is False
            assert normalize_cell({"value": missing})["raw"] == {"value": None}
    assert normalize_cell(np.int64(7)) == {
        "kind": "integer",
        "raw": 7,
        "display": "7",
        "isNull": False,
        "isNaN": False,
    }
    assert normalize_cell(np.bool_(True))["kind"] == "boolean"
    assert normalize_cell(np.bool_(True))["raw"] is True
    assert normalize_cell(np.float32("nan"))["kind"] == "nan"
    assert normalize_cell(np.float64("inf"))["sign"] == 1
    assert normalize_cell(np.datetime64("2026-07-16")) == {
        "kind": "datetime",
        "raw": "2026-07-16",
        "display": "2026-07-16",
        "isNull": False,
        "isNaN": False,
    }
    assert normalize_cell(np.datetime64("NaT"))["kind"] == "null"
    assert normalize_cell(np.timedelta64(1, "D"))["raw"] == 86_400
    assert normalize_cell(np.timedelta64(1, "ns")) == {
        "kind": "duration",
        "raw": "0.000000001",
        "display": "0:00:00.000000001",
        "isNull": False,
        "isNaN": False,
    }
    assert normalize_cell(np.timedelta64("NaT"))["kind"] == "null"
    assert normalize_cell(np.array([1, 2]))["kind"] == "unknown"
    assert normalize_cell(np.array([1]))["kind"] == "unknown"
    assert normalize_cell(np.longdouble(1))["kind"] in {"number", "unknown"}
    assert normalize_cell(pd.NA)["kind"] == "null"
    assert normalize_cell(pd.NaT)["kind"] == "null"
    assert normalize_cell(pd.Timestamp("2026-07-15T12:30:00+02:00"))["raw"] == "2026-07-15T12:30:00+02:00"
    assert normalize_cell(timedelta(days=1))["raw"] == 86_400
    assert normalize_cell(pd.Timedelta(1, unit="ns"))["raw"] == "0.000000001"


@pytest.mark.parametrize(
    "zone,clock,offset",
    [
        (timezone.utc, "1890-01-01T00:00:00", "+00:00"),
        (timezone(timedelta(seconds=3208)), "1890-01-01T00:53:28", "+00:53:28"),
        (timezone(timedelta(seconds=-3208)), "1889-12-31T23:06:32", "-00:53:28"),
        (timezone(timedelta(minutes=330)), "1890-01-01T05:30:00", "+05:30"),
        (ZoneInfo("Europe/Berlin"), "1890-01-01T00:53:28", "+00:53:28"),
    ],
)
@pytest.mark.parametrize("nanoseconds", [0, 123, 123456789])
def test_timestamp_cells_preserve_fraction_offset_and_instant(zone, clock, offset, nanoseconds) -> None:
    value = cast(
        pd.Timestamp, pd.Timestamp("1890-01-01T00:00:00Z").tz_convert(zone) + pd.Timedelta(nanoseconds, unit="ns")
    )
    expected = clock + (f".{nanoseconds:09d}" if nanoseconds else "") + offset
    cell = normalize_cell(value)
    assert cell == {"kind": "datetime", "raw": expected, "display": expected, "isNull": False, "isNaN": False}
    # Python 3.10 parses microseconds; retain the remaining output digits for the exact instant check.
    clock_text, separator, fraction_and_offset = cell["raw"].partition(".")
    submicrosecond = 0
    microsecond_text = cell["raw"]
    if separator:
        microsecond_text = f"{clock_text}.{fraction_and_offset[:6]}{fraction_and_offset[9:]}"
        submicrosecond = int(fraction_and_offset[6:9])
    parsed = datetime.fromisoformat(microsecond_text)
    assert parsed.utcoffset() == value.utcoffset()
    delta = parsed - datetime(1970, 1, 1, tzinfo=timezone.utc)
    assert (
        delta.days * 86_400 + delta.seconds
    ) * 1_000_000_000 + delta.microseconds * 1_000 + submicrosecond == value.value
    nested = normalize_cell({"when": value, "values": [value, pd.NaT]})
    assert nested["raw"] == {"when": expected, "values": [expected, None]}
    json.dumps(nested, allow_nan=False)
    source = pd.DataFrame({"when": pd.Series([value, pd.NaT], dtype=object)})
    source.index = pd.Index(["same", "same"], name="source row")
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    page = PandasEngine().page(source, 0, 2, column_projection=[(0, "stable:when")])
    assert page["columnIds"] == ["stable:when"]
    assert [row["values"] for row in page["rows"]] == [[cell], [normalize_cell(pd.NaT)]]
    assert [row["rowLabel"] for row in page["rows"]] == ["same", "same"]
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs
    engine = PandasEngine()
    summary = engine.summaries(source)[0]
    assert summary["topValues"] == [
        {"value": expected, "count": 1, "selectionValue": typed_selection_value(value, "datetime")}
    ]
    assert summary["visualization"] == {"kind": "datetime", "min": expected, "max": expected}
    choices, more = engine.column_values(source, "when")
    assert not more and len(choices) == 1
    assert choices[0]["value"] == expected and choices[0]["count"] == 1
    assert choices[0].get("selectionValue") == typed_selection_value(value, "datetime")
    for search in (expected, expected.replace("T", " ")):
        assert engine.column_values(source, "when", search=search) == (choices, False)
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs


@pytest.mark.parametrize("unit,fraction", [("s", ""), ("ms", ".123000"), ("us", ".123456"), ("ns", ".123456789")])
def test_timestamp_cells_retain_native_unit_precision(unit: Literal["s", "ms", "us", "ns"], fraction: str) -> None:
    value = pd.Timestamp("2000-02-29T00:00:00.123456789Z").tz_convert(timezone(timedelta(seconds=-30))).as_unit(unit)
    expected = "2000-02-28T23:59:30" + fraction + "-00:00:30"
    assert normalize_cell(value)["raw"] == expected
    assert normalize_cell([value])["raw"] == [expected]


def test_datetime_subclasses_do_not_acquire_timestamp_metadata() -> None:
    class TaggedDatetime(datetime):
        nanosecond = 123

    class Timestamp(datetime):
        @property
        def nanosecond(self):
            raise AssertionError("An unrelated datetime property must not be read")

    for cls in (
        datetime,
        TaggedDatetime,
        Timestamp,
        type("NoModuleDatetime", (datetime,), {"__module__": None}),
        type("NumericModuleDatetime", (datetime,), {"__module__": 42}),
    ):
        value = cls(2020, 2, 29, 3, 4, 5, 123456, tzinfo=timezone(timedelta(seconds=-30, microseconds=-456789)))
        expected = "2020-02-29T03:04:05.123456-00:00:30.456789"
        assert normalize_cell(value)["raw"] == expected
        assert normalize_cell({"when": value})["raw"] == {"when": expected}
        source = pd.DataFrame({"when": pd.Series([value], dtype=object)})
        assert PandasEngine().page(source, 0, 1)["rows"][0]["values"][0]["raw"] == expected


@pytest.mark.parametrize("zone", ["Europe/Berlin", "UTC"])
def test_timestamp_parquet_session_preserves_exact_page_text(tmp_path: Path, zone: str) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    ticks = pd.Timestamp("1890-01-01T00:00:00Z").value + 123
    values = pa.array([ticks, None], type=pa.timestamp("ns", tz=zone))
    path = tmp_path / "timestamp.parquet"
    pq.write_table(pa.table({"when": values}), path)
    original = path.read_bytes()
    scalar = values[0].as_py()
    # The minimum cohort's named Berlin zone has a minute-aligned historical
    # offset. Preserve that producer's instant too; explicit ZoneInfo is above.
    coarse = datetime(1890, 1, 1, tzinfo=timezone.utc).astimezone(scalar.tzinfo)
    clock = (
        f"{coarse.year:04d}-{coarse.month:02d}-{coarse.day:02d}T"
        f"{coarse.hour:02d}:{coarse.minute:02d}:{coarse.second:02d}"
    )
    offset_seconds = int(cast(timedelta, coarse.utcoffset()).total_seconds())
    hours, remainder = divmod(abs(offset_seconds), 3600)
    minutes, seconds = divmod(remainder, 60)
    suffix = f"{'-' if offset_seconds < 0 else '+'}{hours:02d}:{minutes:02d}" + (f":{seconds:02d}" if seconds else "")
    expected = clock + ".000000123" + suffix
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "file", "path": str(path), "label": path.name}, backend="pandas", page_size=2
        )
        metadata = opened["metadata"]
        cell = opened["page"]["rows"][0]["values"][0]
        assert cell == {"kind": "datetime", "raw": expected, "display": expected, "isNull": False, "isNaN": False}
        assert opened["page"]["rows"][1]["values"][0] == normalize_cell(None)
        repeated = manager.get_page(metadata["sessionId"], metadata["revision"], 0, 2, {"filters": [], "sort": []})
        assert repeated["page"] == opened["page"]
        assert opened["page"]["columnIds"] == [metadata["schema"][0]["id"]]
        query = {"filters": [], "sort": []}
        summary = manager.get_summary(
            metadata["sessionId"], metadata["revision"], query, [metadata["schema"][0]["id"]]
        )["summaries"][0]
        assert summary["topValues"] == [{"value": expected, "count": 1, "selectionValue": None}]
        assert summary["visualization"] == {"kind": "datetime", "min": expected, "max": expected}
        choices = manager.get_column_values(metadata["sessionId"], metadata["revision"], "when", query)
        assert choices["values"] == [{"value": expected, "count": 1, "selectionValue": None}]
        for search in (expected, expected.replace("T", " ")):
            searched = manager.get_column_values(
                metadata["sessionId"], metadata["revision"], "when", query, search=search
            )
            assert searched["values"] == choices["values"]
        json.dumps(opened, allow_nan=False)
    finally:
        manager.close_all()
    assert path.read_bytes() == original
    assert pq.read_table(path)["when"].cast(pa.int64()).to_pylist() == [ticks, None]


@pytest.mark.parametrize("dictionary", [False, True])
@pytest.mark.parametrize("unit,fraction", [("ns", "000000001"), ("us", "000001")])
def test_pandas_arrow_duration_search_matches_only_grid_text(dictionary: bool, unit: str, fraction: str) -> None:
    pa = pytest.importorskip("pyarrow")
    value_type = pa.duration(unit)
    array = (
        pa.chunked_array(
            [
                pa.DictionaryArray.from_arrays(
                    pa.array([0, 1], type=pa.int8()), pa.array([1, 2, 999, None], type=value_type)
                ),
                pa.DictionaryArray.from_arrays(
                    pa.array([1, 2, None], type=pa.int8()), pa.array([2, 1, None, 555], type=value_type)
                ),
            ]
        )
        if dictionary
        else pa.array([1, 2, 1, None], type=value_type)
    )
    source = pd.DataFrame({"value": pd.Series(array, dtype=pd.ArrowDtype(array.type))})
    source.index = pd.Index(["same"] * len(source), name="source row")
    before = source.copy(deep=True)
    engine = PandasEngine()
    first: dict[str, Any] = {"value": f"0:00:00.{fraction}", "count": 2, "selectionValue": None}
    if unit == "us":
        first["selectionValue"] = {
            "kind": "typedSelection",
            "version": 1,
            "columnType": "duration",
            "cell": {
                "kind": "duration",
                "raw": "0.000001",
                "display": first["value"],
                "isNull": False,
                "isNaN": False,
            },
        }
    choices, more = engine.column_values(source, "value", limit=1)
    assert choices == [first] and more
    assert engine.column_values(source, "value", search="1") == ([first], False)
    for search in ("0", "0:00:00.", "00:00"):
        assert engine.column_values(source, "value", search=search, limit=1) == ([first], True)
    assert engine.column_values(source, "value", search=first["value"]) == ([first], False)
    # Pandas' own spellings of these values are not what the grid shows.
    for search in ("days", "1 nanoseconds" if unit == "ns" else "1 microseconds"):
        assert engine.column_values(source, "value", search=search) == ([], False)
    if dictionary:
        pd.testing.assert_index_equal(source.index, before.index, exact=True)
        pd.testing.assert_index_equal(source.columns, before.columns, exact=True)
        assert source.attrs == before.attrs
        actual = cast(pd.arrays.ArrowExtensionArray, source["value"].array).__arrow_array__()
        original = cast(pd.arrays.ArrowExtensionArray, before["value"].array).__arrow_array__()
        assert actual.type == original.type
        for actual_chunk, original_chunk in zip(actual.chunks, original.chunks, strict=True):
            assert actual_chunk.indices.equals(original_chunk.indices)
            assert actual_chunk.dictionary.equals(original_chunk.dictionary)
    else:
        pd.testing.assert_frame_equal(source, before, check_exact=True)


@pytest.mark.parametrize(
    "values,search,expected_value,count,column_type",
    [
        ([1, 1.0, True, 1.0], "1.0", 1.0, 2, "string"),
        ([1, True, 1], "True", True, 1, "string"),
        ([Decimal("1.00"), Decimal("1.0"), Decimal("1.00")], "1.00", Decimal("1.00"), 2, "decimal"),
        (
            [
                pd.Timestamp("2020-01-01T00:00:00+00:00"),
                pd.Timestamp("2020-01-01T01:00:00+01:00"),
                pd.Timestamp("2020-01-01T00:00:00+00:00"),
            ],
            "+01:00",
            pd.Timestamp("2020-01-01T01:00:00+01:00"),
            1,
            "datetime",
        ),
    ],
)
def test_pandas_value_search_filters_original_representations_before_counting(
    values, search, expected_value, count, column_type
) -> None:
    source = pd.DataFrame({"value": pd.Series(values, dtype=object)})
    source.index = pd.Index(["same"] * len(values), name="source row")
    before = source.copy(deep=True)
    choices, more = PandasEngine().column_values(source, "value", search=search)
    assert not more
    assert choices == [
        {
            "value": normalize_cell(expected_value)["display"],
            "count": count,
            "selectionValue": typed_selection_value(expected_value, column_type),
        }
    ]
    pd.testing.assert_frame_equal(source, before, check_exact=True)


@pytest.mark.parametrize(
    "unit,ticks,label",
    [
        ("s", 86400, "1 day, 0:00:00"),
        ("s", -86400, "-1 day, 0:00:00"),
        ("ms", 86400000, "1 day, 0:00:00"),
        ("ms", -86400000, "-1 day, 0:00:00"),
        ("us", 86400000000, "1 day, 0:00:00"),
        ("us", -86400000000, "-1 day, 0:00:00"),
        ("ns", 86400000000000, "1 day, 0:00:00"),
        ("ns", -86400000000000, "-1 day, 0:00:00"),
        ("ms", 123, "0:00:00.123000"),
        ("us", 123000, "0:00:00.123000"),
        ("ns", 123000001, "0:00:00.123000001"),
        ("s", 2**63 - 1, "106751991167300 days, 15:30:07"),
        ("s", -(2**63 - 1), "-106751991167301 days, 8:29:53"),
    ],
)
def test_pandas_native_duration_search_matches_exact_counted_labels(unit: str, ticks: int, label: str) -> None:
    native = np.array([ticks, 0, ticks, -(2**63)], dtype=np.int64).view(f"timedelta64[{unit}]")
    source = pd.DataFrame({"value": native})
    source.index = pd.Index(["same"] * 4, name="source row")
    before = source.copy(deep=True)
    engine = PandasEngine()
    try:
        choices, more = engine.column_values(source, "value")
        assert not more and len(choices) == 2
        assert choices[0]["value"] == label and choices[0]["count"] == 2
        assert choices[1]["value"] == "0:00:00" and choices[1]["count"] == 1
        assert engine.column_values(source, "value", search=label) == ([choices[0]], False)
        assert engine.column_values(source, "value", search=":", limit=1) == (choices[:1], True)
        assert engine.column_values(source, "value", search="not-a-match") == ([], False)
        if unit == "s" and abs(ticks) == 2**63 - 1:
            # Counting must not narrow these seconds to nanoseconds, which would wrap them.
            wrong_label = "106751 days, 23:47:16.854775807" if ticks > 0 else "-106752 days, 0:12:43.145224193"
            assert engine.column_values(source, "value", search=wrong_label) == ([], False)
        for empty in [source.iloc[:0], source.iloc[[3]]]:
            assert engine.column_values(empty, "value", search="00:00:00") == ([], False)
        pd.testing.assert_frame_equal(source, before, check_exact=True)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "unit,category_ticks",
    [
        ("s", [172800, 86400, 259200]),
        ("s", [-172800, -86400, -259200]),
        ("us", [172800000000, 1, 259200000000]),
        ("ns", [172800000000000, 1, 259200000000000]),
    ],
)
def test_pandas_native_duration_categories_search_counts_and_skip_unused_labels(
    unit: str, category_ticks: list[int]
) -> None:
    from collections import Counter

    categories = pd.Index(np.array(category_ticks, dtype=np.int64).view(f"timedelta64[{unit}]"))
    source = pd.DataFrame(
        {"value": pd.Categorical.from_codes([0, 1, 0, 1, -1], categories=categories, ordered=True), "row": range(5)}
    )
    source.index = pd.Index(["same"] * 5, name="retained")
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    engine = PandasEngine()

    def display(value: Any) -> str:
        return normalize_cell(value)["display"]

    try:
        choices, more = engine.column_values(source, "value")
        expected = sorted(zip(map(display, categories[:2]), [2, 2], strict=True), key=lambda item: (-item[1], item[0]))
        assert [(choice["value"], choice["count"]) for choice in choices] == expected and not more
        assert engine.column_values(source, "value", search=":", limit=1) == (choices[:1], True)
        for choice in choices:
            category_position = next(
                position for position, value in enumerate(categories) if display(value) == choice["value"]
            )
            assert (choice["selectionValue"] is not None) == (
                unit != "ns" or category_ticks[category_position] % 1000 == 0
            )
            matches = [item for item in choices if choice["value"] in item["value"]]
            assert engine.column_values(source, "value", search=choice["value"]) == (matches, False)
            if choice["selectionValue"] is not None:
                assert choice["selectionValue"]["cell"]["raw"] == normalize_cell(categories[category_position])["raw"]
                selected = engine.apply_filter_model(
                    source,
                    {
                        "filters": [
                            {
                                "column": "value",
                                "type": "string",
                                "predicates": [],
                                "valueFilter": {
                                    "kind": "values",
                                    "selectedValues": [choice["selectionValue"]],
                                    "includeNulls": False,
                                    "includeNaN": False,
                                },
                            }
                        ],
                        "sort": [],
                    },
                )
                positions = [
                    position
                    for position, value in enumerate(source["value"])
                    if not pd.isna(value) and display(value) == choice["value"]
                ]
                pd.testing.assert_frame_equal(selected, source.iloc[positions], check_exact=True)
                assert len(selected) == choice["count"]
        assert engine.column_values(source, "value", search="unmatched") == ([], False)
        present = Counter(display(value) for value in source["value"].dropna())
        for label in present:
            found, _ = engine.column_values(source, "value", search=label)
            assert {item["value"]: item["count"] for item in found} == {
                other: count for other, count in present.items() if label in other
            }
        for empty in [source.iloc[:0], source.iloc[[4]]]:
            assert engine.column_values(empty, "value", search=display(categories[2])) == ([], False)
        pd.testing.assert_frame_equal(source, before, check_exact=True)
        assert source.attrs == before.attrs
    finally:
        engine.close()


@pytest.mark.parametrize("unit", ["s", "ms", "us", "ns"])
def test_pandas_arrow_duration_category_search_matches_grid_labels(monkeypatch, unit) -> None:
    from collections import Counter

    import __main__

    pa = pytest.importorskip("pyarrow")
    scale = {"s": 1, "ms": 1000, "us": 1000000, "ns": 1000000000}[unit]
    ticks = [-(2**63), 2**63 - 1, 86400 * scale, 1, 0, -172800 * scale]
    dtype = pd.ArrowDtype(pa.duration(unit))
    categories = pd.Index(pd.array(pa.array(ticks, type=dtype.pyarrow_dtype), dtype=dtype))
    source = pd.DataFrame(
        {
            "value": pd.Categorical.from_codes([2, 0, 1, 3, 2, -1, 4], categories=categories, ordered=True),
            "row": range(7),
        }
    )
    source.index = pd.Index(["same"] * 7, name="retained")
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "arrow_category_search_source", source, raising=False)
    manager = SessionManager()
    engine = PandasEngine()
    query = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {
                "kind": "notebookVariable",
                "label": "Arrow duration categories",
                "variableName": "arrow_category_search_source",
            },
            backend="pandas",
            page_size=7,
        )
        metadata = opened["metadata"]
        session_id, revision = metadata["sessionId"], metadata["revision"]
        result = manager.get_column_values(session_id, revision, "value", query)
        choices = result["values"]
        assert not result["hasMore"] and sorted(item["count"] for item in choices) == [1, 1, 1, 1, 2]
        day = choices[0]
        assert day["value"] == "1 day, 0:00:00"
        assert day["selectionValue"]["cell"]["raw"] == 86400
        native = source["value"].dropna().astype(str)
        row_labels = [
            str(row["values"][0]["display"]) for row in opened["page"]["rows"] if not row["values"][0]["isNull"]
        ]
        for choice in choices:
            found, more = engine.column_values(source, "value", search=choice["value"])
            assert choice in found and not more
        # Search matches only the grid text. Pandas' own text, which spells Arrow's valid
        # minimum tick as NaT, is not an alias. Missing codes have no choice.
        for text in dict.fromkeys([*row_labels, *(value for value in native if isinstance(value, str)), "NaT", "nan"]):
            expected = Counter(label for label in row_labels if text.lower() in label.lower())
            found, more = engine.column_values(source, "value", search=text)
            assert not more
            assert {item["value"]: item["count"] for item in found} == dict(expected)
        searched = manager.get_column_values(session_id, revision, "value", query, search=day["value"])
        assert searched["values"] == [day] and not searched["hasMore"]
        model = {
            "filters": [
                {
                    "column": "value",
                    "type": "string",
                    "predicates": [],
                    "valueFilter": {
                        "kind": "values",
                        "selectedValues": [searched["values"][0]["selectionValue"]],
                        "includeNulls": False,
                        "includeNaN": False,
                    },
                }
            ],
            "sort": [],
        }
        selected = manager.get_page(session_id, revision, 0, 7, model)
        assert [row["values"][1]["raw"] for row in selected["page"]["rows"]] == [0, 4]
        assert engine.column_values(source, "value", search="[not-a-duration]") == ([], False)
        positive = [item for item in choices if "day" in item["value"]]
        assert engine.column_values(source, "value", search="DaY", limit=1) == (positive[:1], len(positive) > 1)
        unused = normalize_cell(categories[5])["display"]
        displayed_matches = [item for item in choices if unused in item["value"]]
        assert engine.column_values(source, "value", search=unused) == (displayed_matches, False)
        for empty in (source.iloc[:0], source.iloc[[5]]):
            assert engine.column_values(empty, "value", search=unused) == ([], False)
            assert engine.column_values(empty, "value", search="[not-a-duration]") == ([], False)
        restored = manager.get_page(session_id, revision, 0, 7, query)
        assert restored["page"] == opened["page"]
        for key in ("sessionId", "revision", "source"):
            assert restored["metadata"][key] == metadata[key]
    finally:
        manager.close_all()
        engine.close()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs


@pytest.mark.parametrize(
    "unit,tick,fill",
    [
        ("ns", 86_400_000_000_000, None),
        ("2s", 1, None),
        ("2s", 1, np.timedelta64(2, "s")),
        ("3ms", 1, np.timedelta64(0, "s")),
        ("3ns", 1, None),
        ("2us", 2**63 - 1, None),
    ],
)
def test_pandas_sparse_duration_choices_preserve_physical_values_and_membership(unit, tick, fill) -> None:
    from openwrangler_runtime.engines.base import typed_cell_selection_value

    if unit not in {"s", "ms", "us", "ns"} and tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1):
        pytest.skip("Pandas 3.1 rejects timedelta64 unit multipliers in SparseArray")
    native = np.array([tick, 0, tick, -(2**63), 0], dtype=np.int64).view(f"timedelta64[{unit}]")
    source = pd.DataFrame({"value": pd.arrays.SparseArray(native, fill_value=fill), "row": range(5)})
    source.index = pd.Index(["same"] * 5, name="retained")
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    engine = PandasEngine()
    try:
        page = engine.page(source, 0, 5)
        expected = normalize_cell(native[0])
        assert page["rows"][0]["values"][0]["raw"] == expected["raw"]
        assert page["rows"][2]["values"][0] == page["rows"][0]["values"][0]
        assert page["rows"][3]["values"][0]["isNull"]
        choices, more = engine.column_values(source, "value")
        assert not more and sorted(item["count"] for item in choices) == [2, 2]
        selected = next(item for item in choices if item["value"] == page["rows"][0]["values"][0]["display"])
        assert selected["count"] == 2
        summary = engine.summaries(source)[0]
        assert summary["nullCount"] == 1 and summary["distinctCount"] == 2
        assert {item["value"]: item["count"] for item in summary["topValues"]} == {
            item["value"]: item["count"] for item in choices
        }
        for choice in choices:
            found = engine.column_values(source, "value", search=choice["value"])[0]
            assert found == [item for item in choices if choice["value"] in item["value"]]
        assert engine.column_values(source, "value", search="[not-a-duration]") == ([], False)
        assert engine.column_values(source.iloc[:0], "value") == ([], False)
        assert engine.column_values(source.iloc[3:4], "value") == ([], False)
        assert engine.page(source.iloc[:0], 0, 5)["rows"] == []

        token = typed_cell_selection_value(expected, "duration")
        assert (selected["selectionValue"] is not None) == (token is not None)
        selections = [([], True, [3])]
        if token is not None:
            assert selected["selectionValue"]["cell"]["raw"] == expected["raw"]
            selections.extend([([token], False, [0, 2]), ([selected["selectionValue"]], False, [0, 2])])
        if unit == "2s":
            selections.append(
                ([typed_cell_selection_value(normalize_cell(timedelta(seconds=1)), "duration")], False, [])
            )
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        for tokens, include_nulls, positions in selections:
            model = {
                "filters": [
                    {
                        "column": "value",
                        "type": "duration",
                        "predicates": [],
                        "valueFilter": {
                            "kind": "values",
                            "selectedValues": tokens,
                            "includeNulls": include_nulls,
                            "includeNaN": False,
                        },
                    }
                ],
                "sort": [],
            }
            step = bind_step(
                validate_step(
                    {
                        "id": "sparse-selection",
                        "kind": "filterRows",
                        "params": {
                            "filterModel": {"filters": [{**model["filters"][0], "column": lineage[0]}], "sort": []},
                        },
                    }
                ),
                schema,
                lineage,
            )
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([step]), namespace)
            for actual in (
                engine.apply_filter_model(source, model),
                engine.apply_transform(source, step),
                namespace["clean_data"](source),
            ):
                assert actual["row"].tolist() == positions
                pd.testing.assert_index_equal(actual.index, source.index.take(positions))
                if positions:
                    assert actual["value"].dtype == source["value"].dtype
                else:
                    pd.testing.assert_frame_equal(actual, source.iloc[positions], check_exact=True)
                selected_cells = [row["values"][0] for row in engine.page(actual, 0, 5)["rows"]]
                assert [cell["raw"] for cell in selected_cells] == [normalize_cell(native[p])["raw"] for p in positions]
                if positions == [3]:
                    assert selected_cells[0]["isNull"]
                assert actual.attrs == source.attrs
    finally:
        engine.close()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs


@pytest.mark.parametrize("unit", ["s", "2s", "3ms"])
def test_pandas_sparse_duration_index_keeps_physical_row_labels(unit: str, monkeypatch: pytest.MonkeyPatch) -> None:
    if unit not in {"s", "ms", "us", "ns"} and tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1):
        pytest.skip("Pandas 3.1 rejects timedelta64 unit multipliers in SparseArray")
    native = np.array([1, 0, 1, -(2**63)], dtype=np.int64).view(f"timedelta64[{unit}]")
    source = pd.DataFrame(
        {"row": range(4)}, index=pd.Index(pd.arrays.SparseArray(native, fill_value=native[1]), name="duration")
    )
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    lengths = []
    original = pd.arrays.SparseArray.to_numpy

    def bounded(values, *args, **kwargs):
        lengths.append(len(values))
        return original(values, *args, **kwargs)

    monkeypatch.setattr(pd.arrays.SparseArray, "to_numpy", bounded)
    engine = PandasEngine()
    page = engine.page(source, 1, 3)
    assert [row["rowLabel"] for row in page["rows"]] == [
        "0:00:00",
        {"s": "0:00:01", "2s": "0:00:02", "3ms": "0:00:00.003000"}[unit],
        "null",
    ]
    assert max(lengths, default=0) <= 3
    if unit not in {"s", "ms", "us", "ns"}:
        assert lengths
    assert [row["values"][0]["raw"] for row in page["rows"]] == [1, 2, 3]
    assert engine.page(source.iloc[:0], 0, 3)["rows"] == []
    engine.close()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs


@pytest.mark.skipif(
    tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1),
    reason="Pandas 3.1 rejects multiplier units and coerces M/ps in SparseArray",
)
@pytest.mark.parametrize("unit", ["2D", "M", "ps", "1000ps"])
def test_pandas_sparse_duration_lossy_count_units_refuse_without_changing_source(unit: str) -> None:
    native = np.array([1, 0, 1, -(2**63)], dtype=np.int64).view(f"timedelta64[{unit}]")
    source = pd.DataFrame(
        {"value": pd.arrays.SparseArray(native), "row": range(4)}, index=pd.Index([4, 4, 9, 2], name="original")
    )
    before = source.copy(deep=True)
    engine = PandasEngine()
    with pytest.raises(EngineError):
        engine.column_values(source, "value", search="0")
    with pytest.raises((EngineError, ValueError)):
        engine.summaries(source, [(0, "value")])
    assert engine.page(source.iloc[:0], 0, 4)["rows"] == []
    assert engine.page(source.iloc[3:4], 0, 1)["rows"][0]["values"][0]["isNull"]
    if unit == "2D":
        assert engine.page(source, 0, 1)["rows"][0]["values"][0]["raw"] == 172800
    model = {
        "filters": [
            {
                "column": "value",
                "type": "duration",
                "predicates": [],
                "valueFilter": {
                    "kind": "values",
                    "selectedValues": [0],
                    "includeNulls": False,
                    "includeNaN": False,
                },
            }
        ],
        "sort": [],
    }
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    step = bind_step(
        validate_step(
            {
                "id": "sparse-refusal",
                "kind": "filterRows",
                "params": {
                    "filterModel": {"filters": [{**model["filters"][0], "column": lineage[0]}], "sort": []},
                },
            }
        ),
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([step]), namespace)
    for operation in (
        lambda: engine.apply_filter_model(source, model),
        lambda: engine.apply_transform(source, step),
        lambda: namespace["clean_data"](source),
    ):
        with pytest.raises((EngineError, ValueError)):
            operation()
    for include_nulls in (True, False):
        null_source = source if unit == "2D" or not include_nulls else source.iloc[3:4]
        empty_filter = {
            **model["filters"][0],
            "valueFilter": {
                "kind": "values",
                "selectedValues": [],
                "includeNulls": include_nulls,
                "includeNaN": False,
            },
        }
        null_model = {"filters": [empty_filter], "sort": []}
        null_step = bind_step(
            validate_step(
                {
                    "id": "sparse-null",
                    "kind": "filterRows",
                    "params": {
                        "filterModel": {"filters": [{**empty_filter, "column": lineage[0]}], "sort": []},
                    },
                }
            ),
            schema,
            lineage,
        )
        null_namespace: dict[str, Any] = {}
        exec(engine.compile_plan([null_step]), null_namespace)
        expected = source.iloc[3:4] if include_nulls else source
        for actual in (
            engine.apply_filter_model(null_source, null_model),
            engine.apply_transform(null_source, null_step),
            null_namespace["clean_data"](null_source),
        ):
            pd.testing.assert_series_equal(actual["row"], expected["row"], check_exact=True)
            assert actual["value"].dtype == expected["value"].dtype
            actual_array = cast(pd.arrays.SparseArray, actual["value"].array)
            expected_array = cast(pd.arrays.SparseArray, expected["value"].array)
            np.testing.assert_array_equal(
                actual_array.sp_values.view(np.int64), expected_array.sp_values.view(np.int64)
            )
            np.testing.assert_array_equal(actual_array.sp_index.indices, expected_array.sp_index.indices)
            if include_nulls:
                assert actual_array.sp_index.ngaps == 1 and len(actual_array.sp_values) == 0
                assert engine.page(actual, 0, 1)["rows"][0]["values"][0]["isNull"]
            assert actual.attrs == expected.attrs
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    np.testing.assert_array_equal(
        cast(pd.arrays.SparseArray, source["value"].array).sp_values.view(np.int64),
        cast(pd.arrays.SparseArray, before["value"].array).sp_values.view(np.int64),
    )
    engine.close()


@pytest.mark.parametrize(
    "kind", ["pandas-ns", "pandas-2ns", "python-subclass", "pandas-subclass", "integer-components"]
)
def test_pandas_sparse_duration_fill_keeps_exact_native_storage(kind: str, monkeypatch: pytest.MonkeyPatch) -> None:
    import pandas.core.arrays.sparse.array as sparse_module

    from openwrangler_runtime.engines.pandas_engine import _pandas_scalar_values

    class PythonDuration(timedelta):
        pass

    class PandasDuration(pd.Timedelta):
        pass

    component_reads = []

    class IntegerComponents(timedelta):
        @property
        def microseconds(self) -> Any:
            component_reads.append("microseconds")
            return np.int64(1)

    unit, fill, fill_ticks = {
        "pandas-ns": ("ns", pd.Timedelta(1, "ns"), 1),
        "pandas-2ns": ("2ns", pd.Timedelta(2, "ns"), 1),
        "python-subclass": ("us", PythonDuration(seconds=2), 2_000_000),
        "pandas-subclass": ("ns", PandasDuration(1, "ns"), 1),
        "integer-components": ("us", IntegerComponents(seconds=10**9), 10**15 + 1),
    }[kind]
    if kind == "pandas-2ns" and tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1):
        pytest.skip("Pandas 3.1 rejects timedelta64 unit multipliers in SparseArray")
    native = np.array([0, 4, 0, -(2**63)], dtype=np.int64).view(f"timedelta64[{unit}]")
    base = pd.arrays.SparseArray(native, fill_value=np.timedelta64(0, "ns"))
    source = pd.DataFrame({"value": pd.arrays.SparseArray(base, fill_value=fill), "row": range(4)})
    source.index = pd.Index([3, 3, 5, 2], name="original")
    source.attrs = {"origin": "retained"}
    series = source["value"]
    array = cast(pd.arrays.SparseArray, series.array)
    original_dtype, original_positions, original_fill = array.dtype, array.sp_index, array.fill_value
    fill_was_native = type(original_fill) is np.timedelta64 and original_fill.dtype == native.dtype
    stored = array.sp_values.view(np.int64).copy()
    canonical = np.asarray(fill_ticks, dtype=native.dtype)[()]
    expected = normalize_cell(canonical)
    engine = PandasEngine()
    try:
        page = engine.page(source, 0, 4)
        assert [row["values"][0]["raw"] for row in page["rows"]] == [
            expected["raw"],
            normalize_cell(native[1])["raw"],
            expected["raw"],
            None,
        ]
        choices, more = engine.column_values(source, "value")
        assert not more and sorted(choice["count"] for choice in choices) == [1, 2]
        choice = next(choice for choice in choices if choice["count"] == 2)
        assert choice["value"] == expected["display"]
        assert engine.column_values(source, "value", search=choice["value"])[0] == [choice]
        summary = engine.summaries(source, [(0, "value")])[0]
        assert summary["nullCount"] == 1 and summary["distinctCount"] == 2
        assert {item["value"]: item["count"] for item in summary["topValues"]} == {
            item["value"]: item["count"] for item in choices
        }
        token = typed_selection_value(canonical, "duration")
        assert (choice["selectionValue"] is not None) == (token is not None)
        model = {
            "filters": [
                {
                    "column": "value",
                    "type": "duration",
                    "predicates": [],
                    "valueFilter": {
                        "kind": "values",
                        "selectedValues": [token] if token is not None else [],
                        "includeNulls": token is None,
                        "includeNaN": False,
                    },
                }
            ],
            "sort": [],
        }
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        step = bind_step(
            validate_step(
                {
                    "id": "sparse-fill",
                    "kind": "filterRows",
                    "params": {
                        "filterModel": {
                            "filters": [{**model["filters"][0], "column": lineage[0]}],
                            "sort": [],
                        }
                    },
                }
            ),
            schema,
            lineage,
        )
        namespace: dict[str, Any] = {}
        exec(engine.compile_plan([step]), namespace)
        positions = [0, 2] if token is not None else [3]
        for result in (
            engine.apply_filter_model(source, model),
            engine.apply_transform(source, step),
            namespace["clean_data"](source),
        ):
            assert result["row"].tolist() == positions
            pd.testing.assert_index_equal(result.index, source.index.take(positions))
            assert result["value"].dtype == source["value"].dtype
            if fill_was_native:
                assert result["value"].array.fill_value == original_fill
            else:
                assert result["value"].array.fill_value is fill
            np.testing.assert_array_equal(
                np.asarray(result["value"].array, dtype=native.dtype).view(np.int64),
                [fill_ticks, fill_ticks] if token is not None else [-(2**63)],
            )
            assert result.attrs == source.attrs

        def forbidden(*_args, **_kwargs):
            pytest.fail("Sparse fill preparation expanded or recounted native values")

        with monkeypatch.context() as blocked:
            for method in ("to_numpy", "to_dense", "__array__", "astype", "value_counts"):
                blocked.setattr(pd.arrays.SparseArray, method, forbidden)
            blocked.setattr(sparse_module, "_make_sparse", forbidden)
            component_reads.clear()
            prepared = _pandas_scalar_values(series)
        assert component_reads == (["microseconds"] if kind == "integer-components" else [])
        assert prepared is not series and prepared.array is not array
        assert prepared.array.sp_values is array.sp_values and prepared.array.sp_index is array.sp_index
        assert prepared.index is series.index and prepared.name == series.name
        assert type(prepared.array.fill_value) is np.timedelta64 and prepared.array.fill_value.dtype == native.dtype
        assert int(prepared.array.fill_value.view(np.int64)) == fill_ticks
    finally:
        engine.close()
    assert source["value"].array is array and (
        array.fill_value == original_fill if fill_was_native else array.fill_value is fill
    )
    assert array.dtype is original_dtype and array.sp_index is original_positions
    np.testing.assert_array_equal(array.sp_values.view(np.int64), stored)
    assert source.index.tolist() == [3, 3, 5, 2] and source.index.name == "original"
    assert source.attrs == {"origin": "retained"}


@pytest.mark.skipif(
    tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1),
    reason="Pandas 3.1 rejects timedelta64 unit multipliers in SparseArray and SparseDtype",
)
def test_pandas_sparse_duration_used_fill_refuses_before_native_conversion(monkeypatch: pytest.MonkeyPatch) -> None:
    fill = np.timedelta64(1, "s")
    native = np.array([1, 0, 1], dtype=np.int64).view("timedelta64[2s]")
    base = pd.arrays.SparseArray(native, fill_value=np.timedelta64(0, "s"))
    source = pd.DataFrame({"value": pd.arrays.SparseArray(base, fill_value=fill), "row": range(3)})
    before = source.copy(deep=True)
    engine = PandasEngine()
    with monkeypatch.context() as blocked:
        blocked.setattr(
            pd.arrays.SparseArray, "to_numpy", lambda *_args, **_kwargs: pytest.fail("lossy fill was densified")
        )
        blocked.setattr(
            pd.arrays.SparseArray, "value_counts", lambda *_args, **_kwargs: pytest.fail("lossy fill was counted")
        )
        for operation in (
            lambda: engine.page(source, 0, 3),
            lambda: engine.column_values(source, "value"),
            lambda: engine.summaries(source, [(0, "value")]),
        ):
            with pytest.raises(EngineError):
                operation()
        assert [
            row["values"][0]["raw"] for row in engine.page(source, 0, 3, column_projection=[(1, "row")])["rows"]
        ] == [0, 1, 2]
    unused = source.iloc[[0, 2]]
    assert unused.value.array.sp_index.ngaps == 0
    assert engine.column_values(unused, "value")[0][0]["selectionValue"]["cell"]["raw"] == 2
    model = {
        "filters": [
            {
                "column": "value",
                "type": "duration",
                "predicates": [],
                "valueFilter": {
                    "kind": "values",
                    "selectedValues": [2],
                    "includeNulls": False,
                    "includeNaN": False,
                },
            }
        ],
        "sort": [],
    }
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    step = bind_step(
        validate_step(
            {
                "id": "sparse-fill",
                "kind": "filterRows",
                "params": {
                    "filterModel": {"filters": [{**model["filters"][0], "column": lineage[0]}], "sort": []},
                },
            }
        ),
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([step]), namespace)
    for operation in (
        lambda: engine.apply_filter_model(source, model),
        lambda: engine.apply_transform(source, step),
        lambda: namespace["clean_data"](source),
    ):
        with pytest.raises((EngineError, ValueError)):
            operation()

    from openwrangler_runtime.engines._generated_script import GeneratedScript
    from openwrangler_runtime.engines._pandas_generated_code import _add_scalar_values_helper
    from openwrangler_runtime.engines.pandas_engine import _pandas_scalar_values

    class ZeroUnitMetadata:
        dtype = pd.SparseDtype(np.dtype("timedelta64[0s]"), np.timedelta64("NaT", "s"))

        @property
        def array(self):
            pytest.fail("zero-unit validation accessed native data")

    metadata_helpers: dict[str, Any] = {"pd": pd, "np": np}
    script = GeneratedScript()
    _add_scalar_values_helper(script)
    exec(
        "\n".join([*script.imports, *(line for lines in script.helpers.values() for line in lines)]),
        metadata_helpers,
    )
    for prepare in (_pandas_scalar_values, metadata_helpers["scalar_values"]):
        with pytest.raises((EngineError, ValueError)):
            prepare(ZeroUnitMetadata())
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    engine.close()


@pytest.mark.parametrize(
    "storage,unit,ticks",
    [
        ("duration", "ns", 1000),
        ("duration", "ns", 1),
        ("duration", "ns", -(2**63)),
        ("duration", "us", -(2**63)),
        ("duration", "us", 2**63 - 1),
        ("duration", "s", 86399999913601),
        ("timestamp", "ns", 1704067200000001000),
        ("timestamp", "ns", -(2**63)),
        ("timestamp", "us", 1704067200000001),
        ("timestamp-zone", "ns", 1704067200000001000),
        ("numpy", "s", 1),
        ("numpy", "2s", 1),
        ("numpy", "3ms", 1),
        ("numpy", "2us", 1),
        ("numpy", "3ns", 1),
    ],
)
def test_pandas_temporal_categories_publish_exact_cells_and_selection_values(storage, unit, ticks) -> None:
    from fractions import Fraction

    if (
        storage == "numpy"
        and unit not in {"s", "ms", "us", "ns"}
        and tuple(int(part) for part in pd.__version__.split(".")[:2]) >= (3, 1)
    ):
        pytest.skip("Pandas 3.1 rejects timedelta64 unit multipliers in Index")
    pa = pytest.importorskip("pyarrow")
    native_ticks = [ticks, 0, 2]
    if storage == "numpy":
        dtype = np.dtype(f"timedelta64[{unit}]")
        categories = pd.Index(np.array(native_ticks, dtype=np.int64).view(dtype))
        base_unit, multiplier = np.datetime_data(dtype)
        seconds = Fraction(ticks * multiplier, {"s": 1, "ms": 1000, "us": 1000000, "ns": 1000000000}[base_unit])
        expected_cell = {"kind": "duration", "raw": seconds}
    else:
        arrow_type = (
            pa.duration(unit)
            if storage == "duration"
            else pa.timestamp(unit, tz="Europe/Berlin" if storage == "timestamp-zone" else None)
        )
        categories = pd.Index(pd.Series(pa.array(native_ticks, type=arrow_type), dtype=pd.ArrowDtype(arrow_type)))
        seconds = Fraction(ticks, {"s": 1, "ms": 1000, "us": 1000000, "ns": 1000000000}[unit])
        expected_cell = (
            {"kind": "duration", "raw": seconds}
            if storage == "duration"
            else {
                "kind": "datetime",
                "raw": "1677-09-21T00:12:43.145224192"
                if ticks == -(2**63)
                else "2024-01-01T01:00:00.000001+01:00"
                if storage == "timestamp-zone"
                else "2024-01-01T00:00:00.000001",
            }
        )
    source = pd.DataFrame(
        {"value": pd.Categorical.from_codes([0, 1, 0, -1], categories=categories, ordered=True), "row": range(4)}
    )
    source.index = pd.Index(["same"] * 4, name="retained")
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    engine = PandasEngine()
    try:
        page = engine.page(source, 0, 4)
        cell = page["rows"][0]["values"][0]
        assert cell["kind"] == expected_cell["kind"] and not cell["isNull"] and not cell["isNaN"]
        assert (Fraction(str(cell["raw"])) if storage in {"duration", "numpy"} else cell["raw"]) == expected_cell["raw"]
        assert page["rows"][2]["values"][0] == cell
        assert page["rows"][3]["values"][0]["isNull"]
        choices, more = engine.column_values(source, "value")
        assert not more and [choice["count"] for choice in choices] == [2, 1]
        first = choices[0]
        microseconds = seconds * 1000000
        portable = microseconds.denominator == 1 and -999999999 * 86400000000 <= microseconds < 1000000000 * 86400000000
        assert (first["selectionValue"] is not None) == portable
        summary = engine.summaries(source)[0]
        assert summary["topValues"][0] == first
        selection_cases = []
        if portable:
            assert first["selectionValue"]["cell"] == cell
            model = {
                "filters": [
                    {
                        "column": "value",
                        "type": "string",
                        "predicates": [],
                        "valueFilter": {
                            "kind": "values",
                            "selectedValues": [summary["topValues"][0]["selectionValue"]],
                            "includeNulls": False,
                            "includeNaN": False,
                        },
                    }
                ],
                "sort": [],
            }
            selection_cases.append((model, [0, 2]))
        assert summary["nullCount"] == 1 and summary["nanCount"] == 0 and summary["distinctCount"] == 2
        lengths = [len(str(row["values"][0]["display"])) for row in page["rows"][:3]]
        assert summary["text"] == {
            "emptyCount": 0,
            "minLength": min(lengths),
            "maxLength": max(lengths),
            "meanLength": sum(lengths) / 3,
        }
        null_model = {
            "filters": [
                {"column": "value", "type": "string", "predicates": [{"kind": "predicate", "operator": "isNull"}]}
            ],
            "sort": [],
        }
        pd.testing.assert_frame_equal(engine.apply_filter_model(source, null_model), source.iloc[[3]], check_exact=True)
        missing_selection = {
            "column": "value",
            "type": "string",
            "predicates": [],
            "valueFilter": {"kind": "values", "selectedValues": [], "includeNulls": True, "includeNaN": False},
        }
        selection_cases.append(({"filters": [missing_selection], "sort": []}, [3]))
        schema = engine.schema(source)
        lineage = source_lineage(schema)
        for model, positions in selection_cases:
            step = bind_step(
                validate_step(
                    {
                        "id": "category-selection",
                        "kind": "filterRows",
                        "params": {
                            "filterModel": {
                                "filters": [{**model["filters"][0], "column": lineage[0]}],
                                "sort": [],
                            }
                        },
                    }
                ),
                schema,
                lineage,
            )
            namespace: dict[str, Any] = {}
            exec(engine.compile_plan([step]), namespace)
            for actual in (
                engine.apply_filter_model(source, model),
                engine.apply_transform(source, step),
                namespace["clean_data"](source),
            ):
                expected = source.iloc[positions]
                pd.testing.assert_series_equal(actual["row"], expected["row"])
                pd.testing.assert_series_equal(actual["value"].cat.codes, expected["value"].cat.codes)
                assert actual["value"].dtype == source["value"].dtype
                assert actual["value"].cat.categories.equals(categories)
                assert actual.columns.equals(source.columns) and actual.attrs == source.attrs
        assert source["value"].cat.codes.tolist() == [0, 1, 0, -1]
        assert source["value"].dtype == before["value"].dtype
        actual_categories = source["value"].cat.categories
        actual_ticks = (
            actual_categories.to_numpy(copy=False).view(np.int64).tolist()
            if storage == "numpy"
            else actual_categories.array.__arrow_array__().cast(pa.int64()).to_pylist()
        )
        assert actual_ticks == native_ticks
        pd.testing.assert_series_equal(source["row"], before["row"])
        assert source.attrs == before.attrs
    finally:
        engine.close()


@pytest.mark.parametrize("include_fraction", [False, True])
def test_pandas_datetime_search_matches_displayed_midnight_and_fraction_text(include_fraction: bool) -> None:
    midnight = pd.Timestamp("2020-01-01")
    other = pd.Timestamp("2020-01-01T00:00:00.000000123") if include_fraction else pd.Timestamp("2020-01-02")
    source = pd.DataFrame({"value": [midnight, other]})
    before = source.copy(deep=True)
    engine = PandasEngine()
    if include_fraction:
        # Native text pads midnight to the column's nanoseconds; its label shows no fraction.
        assert engine.column_values(source, "value", search=".000000000") == ([], False)
        assert engine.column_values(source, "value", search=".000000123") == (
            [
                {
                    "value": "2020-01-01T00:00:00.000000123",
                    "count": 1,
                    "selectionValue": typed_selection_value(other, "datetime"),
                }
            ],
            False,
        )
    else:
        choices, more = engine.column_values(source, "value")
        assert not more and len(choices) == 2
        assert engine.column_values(source, "value", search="00:00:00") == (choices, False)
        assert engine.column_values(source, "value", search="00:00:00", limit=1) == (choices[:1], True)
    for choice in engine.column_values(source, "value")[0]:
        matches, more = engine.column_values(source, "value", search=choice["value"])
        assert not more and choice in matches
    pd.testing.assert_frame_equal(source, before, check_exact=True)


@pytest.mark.parametrize("fraction", ["000001", "000000123"])
def test_pandas_object_datetime_search_accepts_displayed_and_original_labels(fraction: str) -> None:
    first = np.datetime64(f"2024-01-01T00:00:00.{fraction}")
    second = np.datetime64(f"2024-01-02T00:00:00.{fraction}")
    source = pd.DataFrame({"value": pd.Series([first, second, first, None], dtype=object)})
    source.index = pd.Index(["same"] * 4, name="source row")
    before = source.copy(deep=True)
    engine = PandasEngine()
    choices, more = engine.column_values(source, "value", limit=1)
    assert more and len(choices) == 1
    choice = choices[0]
    assert choice["count"] == 2
    assert choice.get("selectionValue") == typed_selection_value(first, "datetime")
    for search in (choice["value"], str(first), str(first).replace("T", " ")):
        assert engine.column_values(source, "value", search=search) == ([choice], False)
    assert engine.column_values(source, "value", search="2024-01-01 00:00:01") == ([], False)
    pd.testing.assert_frame_equal(source, before, check_exact=True)


def test_nested_typed_cells_are_strict_json_safe() -> None:
    cell = normalize_cell(
        {
            "values": [np.int64(3), float("nan"), float("-inf"), Decimal("1.20")],
            "when": datetime(2026, 7, 15, 12, 30),
            "missing": pd.NA,
        }
    )

    assert cell["kind"] == "struct"
    assert cell["raw"] == {
        "values": [3, "NaN", "-Infinity", "1.20"],
        "when": "2026-07-15T12:30:00",
        "missing": None,
    }
    json.dumps(cell, allow_nan=False)


@pytest.mark.parametrize(
    "value",
    [
        {1: "first", "1": "second"},
        {"1": "first", 1: "second"},
        {datetime(1970, 1, 1): "first", "1970-01-01 00:00:00": "second"},
        {"1970-01-01 00:00:00": "same", datetime(1970, 1, 1): "same"},
        {"nested": [{1: None, "1": None}]},
        {"nested": {"1970-01-01 00:00:00": None, datetime(1970, 1, 1): None}},
    ],
)
def test_nested_typed_cells_refuse_colliding_mapping_keys(value: Any) -> None:
    from copy import deepcopy

    before = deepcopy(value)
    with pytest.raises(EngineError, match=r"^Nested mapping keys must remain distinct when converted to text\.$"):
        normalize_cell(value)
    assert value == before


def test_nested_typed_cells_preserve_noncolliding_mapping_keys_and_order() -> None:
    from collections import UserDict

    value = UserDict({2: "integer", 1.5: "float", None: "null-key", (1, 2): "tuple", "__proto__": "text"})
    expected = {"2": "integer", "1.5": "float", "None": "null-key", "(1, 2)": "tuple", "__proto__": "text"}
    cell = normalize_cell({"nested": [value]})
    assert cell["raw"] == {"nested": [expected]}
    assert list(cell["raw"]["nested"][0]) == list(expected)
    assert cell["display"] == json.dumps({"nested": [expected]}, ensure_ascii=False, separators=(",", ":"))
    assert list(value.items()) == [
        (2, "integer"),
        (1.5, "float"),
        (None, "null-key"),
        ((1, 2), "tuple"),
        ("__proto__", "text"),
    ]


@pytest.mark.parametrize("backend", ["pandas", "duckdb"])
def test_page_refuses_colliding_mapping_keys_without_mutating_source(backend: str) -> None:
    from contextlib import nullcontext

    from openwrangler_runtime.engines import DuckDBEngine
    from openwrangler_runtime.engines.duckdb_engine import _connect
    from openwrangler_runtime.session_result import read_live_page

    mapping = {datetime(1970, 1, 1): "native", "1970-01-01 00:00:00": "text"}
    with _connect() if backend == "duckdb" else nullcontext() as connection:
        if backend == "duckdb":
            assert connection is not None
            engine = DuckDBEngine()
            source = connection.sql(
                "SELECT 0 AS id, map([union_value(t := make_timestamp_ns(0))::UNION(t TIMESTAMP_NS, s VARCHAR), "
                "union_value(s := '1970-01-01 00:00:00')::UNION(t TIMESTAMP_NS, s VARCHAR)], "
                "['native', 'text']) AS payload"
            )
            before = source.fetchall()
            assert before == [(0, mapping)] and source.project("cardinality(payload)").fetchall() == [(2,)]
            frame = engine.normalize_notebook_relation(source)
        else:
            engine = PandasEngine()
            source = pd.DataFrame({"id": [0], "payload": [mapping]})
            before = source.copy(deep=True)
            frame = source
        try:
            with pytest.raises(
                EngineError, match=r"^Nested mapping keys must remain distinct when converted to text\.$"
            ):
                read_live_page(engine, frame, 0, 1, total_rows=1, column_projection=[(1, "payload")])
            # An omitted problematic column and an empty slice still publish normally.
            page, _size = read_live_page(engine, frame, 0, 1, total_rows=1, column_projection=[(0, "id")])
            assert page["rows"][0]["values"][0]["raw"] == 0
            assert (
                read_live_page(engine, frame, 1, 1, total_rows=1, column_projection=[(1, "payload")])[0]["rows"] == []
            )
            if backend == "duckdb":
                assert source.fetchall() == before
                assert source.project("cardinality(payload)").fetchall() == [(2,)]
            else:
                pd.testing.assert_frame_equal(source, before)
            assert list(mapping.items()) == [(datetime(1970, 1, 1), "native"), ("1970-01-01 00:00:00", "text")]
        finally:
            engine.close()


def test_projected_page_retains_typed_cell_encodings_and_strict_json() -> None:
    engine = PandasEngine()
    frame = engine.ensure_row_ids(
        pd.DataFrame(
            {
                "omitted": ["wide payload"],
                "huge": [2**80],
                "missing": [float("nan")],
            }
        ),
        "typed-projection",
    )

    page = engine.page(
        frame,
        0,
        1,
        total_rows=1,
        column_projection=[(1, "stable:huge"), (2, "stable:missing")],
    )

    assert page["columnIds"] == ["stable:huge", "stable:missing"]
    assert page["rows"][0]["values"][0]["raw"] == str(2**80)
    assert page["rows"][0]["values"][1]["kind"] == "nan"
    json.dumps(page, allow_nan=False)


def test_semantic_type_inference_covers_duckdb_scalar_and_nested_types() -> None:
    assert infer_semantic_type("HUGEINT") == "integer"
    assert infer_semantic_type("DECIMAL(38, 6)") == "decimal"
    assert infer_semantic_type("TIMESTAMP WITH TIME ZONE") == "datetime"
    assert infer_semantic_type("INTERVAL") == "duration"
    assert infer_semantic_type("BLOB") == "binary"
    assert infer_semantic_type("VARCHAR") == "string"
    assert infer_semantic_type("UUID") == "string"
    assert infer_semantic_type("INTEGER[]") == "list"
    assert infer_semantic_type("MAP(VARCHAR, INTEGER)") == "struct"


@pytest.mark.parametrize(
    "raw_type,expected",
    [
        ("Enum(categories=['integer', 'array', 'struct'])", "string"),
        ("ENUM('decimal', 'bool', 'timestamp')", "string"),
        ("Struct({'payload': Array(Int64, shape=(2,))})", "struct"),
        ("struct<payload:array<int>>", "struct"),
        ("map<string,array<int>>", "struct"),
        ("Array(Struct({'decimal': String}), shape=(2,))", "list"),
        ("INTEGER[2]", "list"),
        ("ENUM('integer')[2]", "list"),
        ("struct<array: list<item: int64>>[pyarrow]", "struct"),
        ("large_list<item: struct<value: int64>>[pyarrow]", "list"),
        ("Sparse[int64, 0]", "integer"),
        ("Sparse[float64, nan]", "float"),
        ("int64[pyarrow]", "integer"),
        ("decimal128(38, 6)[pyarrow]", "decimal"),
        ("datetime64[ns, America/Indiana/Indianapolis]", "datetime"),
        ("duration[us][pyarrow]", "duration"),
        ("string[pyarrow]", "string"),
        ("category", "string"),
        ("complex128", "unknown"),
        ("void", "unknown"),
        ("extension<example.bool8>[pyarrow]", "unknown"),
        ("extension<arrow.uuid.extra>[pyarrow]", "unknown"),
        ("Enum(categories=['extension<arrow.bool8>[pyarrow]'])", "string"),
        ("struct<extension<arrow.uuid>: int64>[pyarrow]", "struct"),
    ],
)
def test_semantic_type_uses_outer_family_and_preserves_wrappers(raw_type: str, expected: str) -> None:
    assert infer_semantic_type(raw_type) == expected


@pytest.mark.parametrize("dtype", [pd.SparseDtype("int64", 0), pd.SparseDtype("float64", 0.0)])
def test_pandas_sparse_schema_retains_underlying_numeric_family(dtype: pd.SparseDtype) -> None:
    source = pd.DataFrame({"value": pd.Series([0, 1, 0], dtype=dtype)})
    before = source.copy(deep=True)
    expected = "integer" if dtype.subtype.kind == "i" else "float"
    assert PandasEngine().schema(source)[0]["type"] == expected
    pd.testing.assert_frame_equal(source, before)


def test_pandas_arrow_bool8_retains_native_and_generated_equality_filtering() -> None:
    pa = pytest.importorskip("pyarrow")
    nested_name = "extension<arrow.bool8>[pyarrow]"
    source = pd.DataFrame(
        {
            "value": pd.Series(pa.array([1, 0, -1, 2, None], type=pa.bool8()), dtype=pd.ArrowDtype(pa.bool8())),
            "detail": pd.Series(
                [{nested_name: "yes"}, {nested_name: "no"}, {nested_name: "yes"}, {nested_name: "yes"}, None],
                dtype=pd.ArrowDtype(pa.struct([(nested_name, pa.string())])),
            ),
        }
    )
    before = source.copy(deep=True)
    engine = PandasEngine()
    schema = engine.schema(source)
    assert schema[0]["type"] == "boolean"
    assert schema[1]["type"] == "struct"
    column_filter = {
        "column": "value",
        "type": "boolean",
        "predicates": [{"kind": "predicate", "operator": "equals", "value": True}],
    }
    live = engine.apply_filter_model(source, {"filters": [column_filter], "sort": []})
    lineage = source_lineage(schema)
    operation = bind_step(
        validate_step(
            {
                "id": "bool8-filter",
                "kind": "filterRows",
                "params": {"filterModel": {"filters": [{**column_filter, "column": lineage[0]}], "sort": []}},
            }
        ),
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    generated = namespace["clean_data"](source)
    for actual, expected in (
        (live, source.iloc[[0, 2, 3]].reset_index(drop=True)),
        (generated, source.iloc[[0, 2, 3]]),
        (source, before),
    ):
        pd.testing.assert_index_equal(actual.index, expected.index)
        pd.testing.assert_index_equal(actual.columns, expected.columns)
        for position in range(source.shape[1]):
            assert (
                actual.iloc[:, position]
                .array.__arrow_array__()
                .equals(expected.iloc[:, position].array.__arrow_array__())
            )


def test_pandas_arrow_uuid_retains_its_scalar_schema() -> None:
    pa = pytest.importorskip("pyarrow")
    source = pd.DataFrame(
        {
            "value": pd.Series(
                pa.array([UUID("00112233-4455-6677-8899-aabbccddeeff"), None], type=pa.uuid()),
                dtype=pd.ArrowDtype(pa.uuid()),
            )
        }
    )
    before = source.copy(deep=True)
    assert PandasEngine().schema(source)[0]["type"] == "string"
    assert cast(Any, source["value"].array).__arrow_array__().equals(cast(Any, before["value"].array).__arrow_array__())
    pd.testing.assert_index_equal(source.index, before.index)


@pytest.mark.parametrize("extension_name", ["arrow.uuid.extra", "example.bool8"])
def test_unrecognized_arrow_extension_keeps_its_physical_values_and_editing_refusal(extension_name: str) -> None:
    pa = pytest.importorskip("pyarrow")

    class ForeignScalar(pa.ExtensionType):
        def __init__(self) -> None:
            super().__init__(pa.binary(16), extension_name)

        def __arrow_ext_serialize__(self) -> bytes:
            return b""

        @classmethod
        def __arrow_ext_deserialize__(cls, storage_type: Any, serialized: bytes) -> Any:
            return cls()

    storage = pa.array([b"a" * 16, None], type=pa.binary(16))
    array = pa.ExtensionArray.from_storage(ForeignScalar(), storage)
    source = pd.DataFrame({"value": pd.arrays.ArrowExtensionArray(array)})
    engine = PandasEngine()
    schema = engine.schema(source)
    assert schema[0]["type"] == "unknown"
    assert engine.page(source, 0, 20)["rows"][0]["values"][0] == normalize_cell(b"a" * 16)
    with pytest.raises(ValueError, match="unsupported 'unknown' type"):
        bind_step(
            validate_step(
                {
                    "id": "unsupported",
                    "kind": "byExample",
                    "params": {
                        "sourceColumns": source_lineage(schema),
                        "newColumn": "copy",
                        "examples": [{"inputs": ["a"], "output": "a"}, {"inputs": ["b"], "output": "b"}],
                    },
                }
            ),
            schema,
            source_lineage(schema),
        )
    assert cast(Any, source["value"].array).__arrow_array__().equals(pa.chunked_array([array]))


def _known_scalar_frame(family: str, shape: str = "present") -> tuple[pd.DataFrame, pd.DataFrame]:
    pa = pytest.importorskip("pyarrow")
    identifiers = [UUID("00112233-4455-6677-8899-aabbccddeeff"), UUID("ffeeddcc-bbaa-9988-7766-554433221100")]
    dtype = pa.bool8() if family == "bool8" else pa.uuid()
    values = [1, 0, -1, 2, None, 0] if family == "bool8" else [*identifiers, None, identifiers[0], identifiers[0], None]
    if shape == "empty":
        values = []
    elif shape == "missing":
        values = [None, None]
    elif shape == "no-missing":
        values = [value for value in values if value is not None]
    array = pa.array(values, type=dtype)
    chunks = pa.chunked_array([array.slice(0, len(array) // 2), array.slice(len(array) // 2)])
    source = pd.DataFrame(
        {"value": pd.arrays.ArrowExtensionArray(chunks), "_open_wrangler_scalar_values": range(len(array))}
    )
    source.index = pd.Index([index // 2 for index in range(len(source))], name="duplicate")
    source.attrs = {"annotation": "retained"}
    logical = source.copy(deep=False)
    logical["value"] = (
        source["value"].astype(pd.ArrowDtype(pa.bool_()))
        if family == "bool8"
        else pd.Series(pd.array(chunks.to_pylist(), dtype="string"), index=source.index)
    )
    return source, logical


@pytest.mark.parametrize("family", ["bool8", "uuid"])
def test_known_arrow_scalar_page_preparation_is_bounded_and_preserves_coordinates(family: str) -> None:
    source, logical = _known_scalar_frame(family)
    source["object_uuid"] = pd.Series([UUID(int=1)] * len(source), index=source.index, dtype=object)
    engine = PandasEngine()
    frame = engine.ensure_row_ids(source, "known-scalar-page")
    original = cast(Any, frame["value"].array).__arrow_array__()
    page = engine.page(frame, 2, 2, total_rows=123, column_projection=[(0, "stable:known")])
    assert page["columnIds"] == ["stable:known"]
    assert page["offset"] == 2 and page["limit"] == 2 and page["totalRows"] == 123
    assert [row["id"] for row in page["rows"]] == ["r:known-scalar-page:2", "r:known-scalar-page:3"]
    assert [row["rowNumber"] for row in page["rows"]] == [2, 3]
    assert [row["rowLabel"] for row in page["rows"]] == ["1", "1"]
    assert [row["values"] for row in page["rows"]] == [[normalize_cell(value)] for value in logical["value"].iloc[2:4]]
    assert engine.page(frame, 2, 1, column_projection=[(2, "stable:object")])["rows"][0]["values"] == [
        normalize_cell(str(UUID(int=1)))
    ]
    assert cast(Any, frame["value"].array).__arrow_array__().equals(original)
    pd.testing.assert_index_equal(frame.index, source.index)
    assert frame.attrs == source.attrs
    json.dumps(page, allow_nan=False)


def test_projected_known_scalar_page_does_not_decode_unused_dictionary_payloads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from openwrangler_runtime.engines import pandas_engine

    pa = pytest.importorskip("pyarrow")
    codebook = pa.array([f"unused-{index:05d}-" + "x" * 64 for index in range(10_000)])
    dictionary = pa.DictionaryArray.from_arrays(pa.array([0, 9_999, 1], type=pa.int32()), codebook)
    identifiers = pa.array([UUID(int=index) for index in range(3)], type=pa.uuid())
    source = pd.DataFrame(
        {
            "encoded": pd.arrays.ArrowExtensionArray(dictionary),
            "identifier": pd.arrays.ArrowExtensionArray(identifiers),
        },
        index=pd.Index([10, 20, 30], name="source row"),
    )
    source.attrs = {"source": "retained"}
    engine = PandasEngine()
    frame = engine.ensure_row_ids(source, "dictionary-page")
    dictionary_values = pandas_engine._pandas_dictionary_values

    def selected_scalar_values(series: Any) -> Any:
        # An Arrow row slice retains the whole codebook. Its native scalar
        # iterator already resolves the selected entries without decoding it.
        if isinstance(series.dtype, pd.ArrowDtype) and pa.types.is_dictionary(series.dtype.pyarrow_dtype):
            raise AssertionError("A page must not decode an entire dictionary payload.")
        return dictionary_values(series)

    monkeypatch.setattr(pandas_engine, "_pandas_dictionary_values", selected_scalar_values)
    page = engine.page(frame, 1, 1, column_projection=[(1, "stable:uuid"), (0, "stable:dictionary")])
    assert page["columnIds"] == ["stable:uuid", "stable:dictionary"]
    assert page["rows"] == [
        {
            "id": "r:dictionary-page:1",
            "rowNumber": 1,
            "rowLabel": "20",
            "values": [normalize_cell(str(UUID(int=1))), normalize_cell(codebook[9_999].as_py())],
        }
    ]
    assert cast(Any, frame["encoded"].array).__arrow_array__().equals(pa.chunked_array([dictionary]))
    assert cast(Any, frame["identifier"].array).__arrow_array__().equals(pa.chunked_array([identifiers]))
    pd.testing.assert_index_equal(frame.index, source.index)
    assert frame.attrs == source.attrs


@pytest.mark.parametrize("family", ["bool8", "uuid"])
@pytest.mark.parametrize("shape", ["present", "empty", "missing"])
def test_known_arrow_scalar_session_uses_its_own_typed_selections(
    monkeypatch: pytest.MonkeyPatch, family: str, shape: str
) -> None:
    import __main__

    source, logical = _known_scalar_frame(family, shape)
    original = cast(Any, source["value"].array).__arrow_array__()
    monkeypatch.setattr(__main__, "known_scalar_source", source, raising=False)
    manager = SessionManager()
    query: dict[str, Any] = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "known scalar", "variableName": "known_scalar_source"},
            backend="pandas",
            mode="editing",
            page_size=20,
        )
        session_id = opened["metadata"]["sessionId"]
        column = opened["metadata"]["schema"][0]
        expected_kind = "boolean" if family == "bool8" else "string"
        assert all(row["values"][0]["kind"] in {expected_kind, "null"} for row in opened["page"]["rows"])
        summary = manager.get_summary(session_id, 0, query)["summaries"][0]
        assert summary["nullCount"] == int(cast(Any, logical["value"].isna().sum()))
        assert summary["distinctCount"] == logical["value"].nunique()
        values = manager.get_column_values(session_id, 0, "value", query)["values"]
        if values:
            token = values[0]["selectionValue"]
            expected_positions = np.flatnonzero(logical["value"].eq(token["cell"]["raw"]).fillna(False))
        else:
            token = None
            expected_positions = np.flatnonzero(logical["value"].isna())
        column_filter = {
            "column": "value",
            "type": column["type"],
            "predicates": [],
            "valueFilter": {
                "kind": "values",
                "selectedValues": [token] if token else [],
                "includeNulls": token is None,
                "includeNaN": False,
            },
        }
        query["filters"] = [column_filter]
        page = manager.get_page(session_id, 0, 0, 20, query)["page"]
        assert [row["values"][1]["raw"] for row in page["rows"]] == expected_positions.tolist()
        operation = {
            "id": "selected",
            "kind": "filterRows",
            "params": {
                "filterModel": {
                    "filters": [{**column_filter, "column": {"id": column["id"], "name": "value"}}],
                    "sort": [],
                }
            },
        }
        preview = manager.preview_step(session_id, 0, operation, 0, 20)
        applied = manager.apply_draft(session_id, preview["revision"], 0, 20)
        assert len(applied["metadata"]["steps"]) == 1
        session = manager.sessions[session_id]
        namespace: dict[str, Any] = {}
        exec(session.engine.compile_plan(session.bound_plan), namespace)
        for actual in (session.committed, namespace["clean_data"](source)):
            assert actual["value"].array.__arrow_array__().equals(original.take(expected_positions))
            pd.testing.assert_index_equal(actual.index, source.index.take(expected_positions))
        assert cast(Any, source["value"].array).__arrow_array__().equals(original)
        assert source.attrs == {"annotation": "retained"}
    finally:
        manager.close_all()


@pytest.mark.parametrize("family", ["bool8", "uuid"])
@pytest.mark.parametrize("operation_kind", ["castColumn", "oneHotEncode", "groupBy", "pivotWider", "fillMissingValues"])
def test_known_arrow_scalar_operations_match_logical_values(family: str, operation_kind: str) -> None:
    source, logical = _known_scalar_frame(family)
    source["group"] = "g"
    logical["group"] = "g"
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    params: dict[str, Any]
    if operation_kind == "castColumn":
        params = {"column": lineage[0], "dtype": "string"}
    elif operation_kind == "oneHotEncode":
        params = {"columns": [lineage[0]], "dropOriginal": False}
    elif operation_kind == "groupBy":
        params = {
            "keys": [lineage[0]],
            "aggregations": [{"column": lineage[1], "operation": "count", "alias": "count"}],
        }
    elif operation_kind == "pivotWider":
        params = {
            "namesFrom": lineage[2],
            "valuesFrom": lineage[0],
            "outputs": [
                {"key": typed_selection_value("g", "string"), "name": "result"},
                {"key": typed_selection_value("absent", "string"), "name": "absent"},
            ],
        }
    else:
        params = {"column": lineage[0], "replacement": {"kind": "mostFrequent"}}
    operation = bind_step(validate_step({"id": "scalar", "kind": operation_kind, "params": params}), schema, lineage)
    engine.validate_transform_preflight(source, operation, engine.shape(source))
    expected = engine.apply_transform(logical, operation)
    original = cast(Any, source["value"].array).__arrow_array__()
    namespace: dict[str, Any] = {}
    code = engine.compile_plan([operation])
    exec(code, namespace)
    for actual in (engine.apply_transform(source, operation), namespace["clean_data"](source)):
        assert [str(column) for column in actual.columns] == [str(column) for column in expected.columns]
        assert [row["values"] for row in engine.page(actual, 0, len(actual))["rows"]] == [
            row["values"] for row in engine.page(expected, 0, len(expected))["rows"]
        ]
        if operation_kind not in {"castColumn", "groupBy", "pivotWider", "fillMissingValues"}:
            assert actual["value"].array.__arrow_array__().equals(original)
    assert cast(Any, source["value"].array).__arrow_array__().equals(original)
    assert source.attrs == {"annotation": "retained"}


@pytest.mark.parametrize("family", ["bool8", "uuid"])
def test_known_arrow_scalar_noop_fill_and_by_example_copy_keep_storage(family: str) -> None:
    source, _ = _known_scalar_frame(family, "no-missing")
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    samples = [row["values"][0]["raw"] for row in engine.page(source, 0, 2)["rows"]]
    for kind, params in (
        ("fillMissingValues", {"column": lineage[0], "replacement": {"kind": "mostFrequent"}}),
        (
            "byExample",
            {
                "sourceColumns": [lineage[0]],
                "newColumn": "copy",
                "examples": [{"inputs": [value], "output": value} for value in samples],
            },
        ),
    ):
        operation = bind_step(validate_step({"id": "unchanged", "kind": kind, "params": params}), schema, lineage)
        namespace: dict[str, Any] = {}
        code = engine.compile_plan([operation])
        exec(code, namespace)
        for actual in (engine.apply_transform(source, operation), namespace["clean_data"](source)):
            output = actual["copy" if kind == "byExample" else "value"]
            assert output.array.__arrow_array__().equals(cast(Any, source["value"].array).__arrow_array__())
        if kind == "byExample":
            assert "def text_key(" not in code


@pytest.mark.parametrize("kind", ["upperText", "byExample"])
def test_arrow_uuid_text_uses_canonical_strings_and_preserves_source(kind: str) -> None:
    source, logical = _known_scalar_frame("uuid")
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    params: dict[str, Any] = {"column": lineage[0], "newColumn": "result"}
    if kind == "byExample":
        params = {
            "sourceColumns": [lineage[0]],
            "newColumn": "result",
            "examples": [{"inputs": [value], "output": value.upper()} for value in logical["value"].iloc[:2]],
        }
    operation = bind_step(validate_step({"id": "text", "kind": kind, "params": params}), schema, lineage)
    engine.validate_transform_preflight(source, operation, engine.shape(source))
    namespace: dict[str, Any] = {}
    code = engine.compile_plan([operation])
    exec(code, namespace)
    for actual in (engine.apply_transform(source, operation), namespace["clean_data"](source)):
        assert [normalize_cell(value) for value in actual["result"]] == [
            normalize_cell(value) for value in engine.apply_transform(logical, operation)["result"]
        ]
        assert actual["value"].array.__arrow_array__().equals(cast(Any, source["value"].array).__arrow_array__())
        pd.testing.assert_index_equal(actual.index, source.index)
    assert code.count("def scalar_values(") == 1


@pytest.mark.parametrize("family", ["bool8", "uuid"])
def test_known_arrow_scalar_sort_and_duplicates_preserve_selected_native_rows(family: str) -> None:
    source, logical = _known_scalar_frame(family)
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    order = [{"column": "value", "direction": "desc", "nulls": "first"}]
    view = engine.apply_filter_model(source, {"filters": [], "sort": order})
    expected = logical.sort_values("value", ascending=False, na_position="first", kind="stable")
    row_column = "_open_wrangler_scalar_values"
    assert view[row_column].tolist() == expected[row_column].tolist()
    steps = [
        bind_step(
            validate_step({"id": "unique", "kind": "dropDuplicates", "params": {"columns": [lineage[0]]}}),
            schema,
            lineage,
        ),
        bind_step(
            validate_step(
                {"id": "sort", "kind": "sortRows", "params": {"rules": [{**order[0], "column": lineage[0]}]}}
            ),
            schema,
            lineage,
        ),
    ]
    expected = logical.drop_duplicates("value").sort_values(
        "value", ascending=False, na_position="first", kind="stable"
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan(steps), namespace)
    live = source
    for step in steps:
        live = engine.apply_transform(live, step)
    for actual in (live, namespace["clean_data"](source)):
        positions = expected[row_column].tolist()
        assert actual[row_column].tolist() == positions
        assert (
            cast(Any, actual["value"].array)
            .__arrow_array__()
            .equals(cast(Any, source["value"].array).__arrow_array__().take(positions))
        )
        pd.testing.assert_index_equal(actual.index, expected.index)
        assert actual.attrs == source.attrs


@pytest.mark.parametrize("include_nulls", [False, True])
@pytest.mark.parametrize("include_nan", [False, True])
def test_object_uuid_session_selections_use_canonical_values_and_preserve_source(
    monkeypatch: pytest.MonkeyPatch, include_nulls: bool, include_nan: bool
) -> None:
    import __main__

    identifier = UUID("92345678-9abc-4def-a123-0123456789ab")
    values = [str(identifier).upper(), identifier, str(identifier), None, pd.NA, np.nan, pd.NaT, identifier.hex]
    source = pd.DataFrame({"value": pd.Series(values, dtype=object), "row": range(len(values))})
    source.index = pd.MultiIndex.from_arrays([["same"] * len(source), [i // 2 for i in range(len(source))]])
    source.attrs = {"origin": "retained"}
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "object_uuid_source", source, raising=False)
    manager = SessionManager()
    query: dict[str, Any] = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "UUID", "variableName": "object_uuid_source"},
            backend="pandas",
            mode="editing",
            page_size=20,
        )
        session_id = opened["metadata"]["sessionId"]
        column = opened["metadata"]["schema"][0]
        assert column["type"] == "string"
        assert opened["page"]["rows"][1]["values"][0] == normalize_cell(str(identifier))
        picker = manager.get_column_values(session_id, 0, "value", query)["values"]
        selected = [item for item in picker if item["value"] == str(identifier)]
        assert len(picker) == 3 and len(selected) == 1 and selected[0]["count"] == 2
        summary = manager.get_summary(session_id, 0, query)["summaries"][0]
        # Only float columns hold NaN values, so text NaN is missing like None.
        assert (summary["distinctCount"], summary["nullCount"], summary["nanCount"]) == (3, 4, 0)
        column_filter = {
            "column": "value",
            "type": "string",
            "predicates": [],
            "valueFilter": {
                "kind": "values",
                "selectedValues": [selected[0]["selectionValue"]],
                "includeNulls": include_nulls,
                "includeNaN": include_nan,
            },
        }
        query["filters"] = [column_filter]
        positions = [1, 2, 3, 4, 5, 6] if include_nulls else [1, 2]
        page = manager.get_page(session_id, 0, 0, 20, query)["page"]
        assert [row["values"][1]["raw"] for row in page["rows"]] == positions
        step = {
            "id": "selected",
            "kind": "filterRows",
            "params": {
                "filterModel": {
                    "filters": [{**column_filter, "column": {"id": column["id"], "name": "value"}}],
                    "sort": [],
                }
            },
        }
        preview = manager.preview_step(session_id, 0, step, 0, 20)
        applied = manager.apply_draft(session_id, preview["revision"], 0, 20)
        session = manager.sessions[session_id]
        namespace: dict[str, Any] = {}
        exec(session.engine.compile_plan(session.bound_plan), namespace)
        for actual in (session.committed, namespace["clean_data"](source)):
            pd.testing.assert_frame_equal(actual[source.columns], source.iloc[positions])
            assert isinstance(actual["value"].iloc[0], UUID)
        undone = manager.undo_step(session_id, applied["revision"], 0, 20)
        assert undone["metadata"]["steps"] == []
        # Undo retains the separate viewing filter until the user clears it.
        assert len(undone["page"]["rows"]) == len(positions)
        assert len(
            manager.get_page(session_id, undone["revision"], 0, 20, {"filters": [], "sort": []})["page"]["rows"]
        ) == len(values)
        pd.testing.assert_frame_equal(source, before)
        assert source.attrs == before.attrs
        assert all(actual is expected for actual, expected in zip(source["value"].array, values, strict=True))
    finally:
        manager.close_all()


def test_object_uuid_sort_duplicates_and_copy_keep_physical_values() -> None:
    identifier = UUID("fedcba98-7654-4321-9876-abcdef123456")
    values = [str(identifier).upper(), identifier, str(identifier), None, identifier.hex, identifier]
    source = pd.DataFrame({"value": pd.Series(values, dtype=object), "_open_wrangler_scalar_values": range(6)})
    source.index = pd.Index([5, 5, 4, 4, 3, 3], name="duplicate")
    source.attrs = {"origin": "kept"}
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    steps = [
        bind_step(validate_step({"id": str(i), "kind": kind, "params": params}), schema, lineage)
        for i, (kind, params) in enumerate(
            [
                ("sortRows", {"rules": [{"column": lineage[0], "direction": "asc", "nulls": "last"}]}),
                ("dropDuplicates", {"columns": [lineage[0]], "keep": "last"}),
            ]
        )
    ]
    code = engine.compile_plan(steps)
    namespace: dict[str, Any] = {}
    exec(code, namespace)
    live = source
    for step in steps:
        live = engine.apply_transform(live, step)
    for actual in (live, namespace["clean_data"](source)):
        pd.testing.assert_frame_equal(actual, source.iloc[[0, 5, 4, 3]])
        assert actual["value"].iloc[1] is identifier and actual.attrs == source.attrs
    assert code.count("def text_key(") == 1
    copy = bind_step(
        validate_step(
            {
                "id": "copy",
                "kind": "byExample",
                "params": {
                    "sourceColumns": [lineage[0]],
                    "newColumn": "copy",
                    "examples": [{"inputs": ["a"], "output": "a"}, {"inputs": ["b"], "output": "b"}],
                },
            }
        ),
        schema,
        lineage,
    )
    code = engine.compile_plan([copy])
    exec(code, namespace)
    assert "def text_key(" not in code
    for actual in (engine.apply_transform(source, copy), namespace["clean_data"](source)):
        assert all(value is expected for value, expected in zip(actual["copy"].array, values, strict=True))


def test_object_uuid_preparation_preserves_other_objects_and_native_token_types() -> None:
    from openwrangler_runtime.engines.pandas_engine import _pandas_scalar_values

    identifier = UUID(int=1)
    wide = 2**100 + 7
    companions = [wide, str(wide), Decimal("3.125"), b"binary", {"nested": [1]}, np.nan, pd.NA, None]
    series = pd.Series([*companions, identifier], dtype=object, name="mixed")
    logical = _pandas_scalar_values(series)
    assert logical.dtype == object and logical.iloc[-1] == str(identifier)
    assert all(value is expected for value, expected in zip(logical.iloc[:-1].array, companions, strict=True))
    for values in (["a", None, "b"], [wide, None], companions):
        unchanged = pd.Series(values, dtype=object)
        assert _pandas_scalar_values(unchanged) is unchanged
    frame = pd.DataFrame(
        {"value": pd.Series([wide, str(wide), identifier, str(identifier)], dtype=object), "row": range(4)}
    )
    engine = PandasEngine()
    picker = engine.column_values(frame, "value")[0]
    for kind, position in [("integer", 0), ("string", 1)]:
        token = next(
            item["selectionValue"]
            for item in picker
            if item["value"] == str(wide) and item["selectionValue"]["cell"]["kind"] == kind
        )
        result = engine.apply_filter_model(
            frame,
            {
                "filters": [
                    {
                        "column": "value",
                        "type": "string",
                        "predicates": [],
                        "valueFilter": {
                            "kind": "values",
                            "selectedValues": [token],
                            "includeNulls": False,
                            "includeNaN": False,
                        },
                    }
                ],
                "sort": [],
            },
        )
        assert result["row"].tolist() == [position]


def _arrow_dictionary_fixture(family: str, shape: str = "chunked") -> tuple[pd.DataFrame, pd.DataFrame, str]:
    import pyarrow as pa

    value_type, values, semantic = {
        "string": (pa.string(), ["É", None, "a[.", "É"], "string"),
        "large_string": (pa.large_string(), ["É", None, "a[.", "É"], "string"),
        "signed": (pa.int64(), [2**53 + 1, None, -1, 2**53 + 1], "integer"),
        "unsigned": (pa.uint64(), [2**32 + 1, None, 1, 2**32 + 1], "integer"),
        "float": (pa.float64(), [2.5, None, -0.5, 2.5], "float"),
        "decimal": (
            pa.decimal128(30, 6),
            [Decimal("2.000001"), None, Decimal("-1.123456"), Decimal("2.000001")],
            "decimal",
        ),
        "boolean": (pa.bool_(), [True, None, False, True], "boolean"),
        "date": (pa.date32(), [date(2024, 2, 29), None, date(1960, 1, 1), date(2024, 2, 29)], "date"),
        "timestamp": (
            pa.timestamp("us", "UTC"),
            [
                pd.Timestamp("2024-02-29", tz="UTC"),
                None,
                pd.Timestamp("1960-01-01", tz="UTC"),
                pd.Timestamp("2024-02-29", tz="UTC"),
            ],
            "datetime",
        ),
        "duration": (
            pa.duration("us"),
            [timedelta(days=2), None, timedelta(seconds=-1), timedelta(days=2)],
            "duration",
        ),
    }[family]
    indices = [0, 1, 2, 3, None] if shape == "chunked" else ([] if shape == "empty" else [1, None, 1])
    first = pa.DictionaryArray.from_arrays(
        pa.array(indices, type=pa.int8()), pa.array(values, type=value_type), ordered=True
    )
    second_values = list(reversed(values)) if shape == "chunked" else values
    second = pa.DictionaryArray.from_arrays(
        pa.array(indices, type=pa.int8()), pa.array(second_values, type=value_type), ordered=True
    )
    encoded = pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array([first, second])), name="value")
    source = pd.DataFrame({"value": encoded, "row": range(len(encoded))})
    source.index = pd.MultiIndex.from_tuples(
        [("same", index % 2) for index in range(len(source))], names=["group", "label"]
    )
    logical = source.copy()
    logical.isetitem(0, pd.Series(encoded.astype(pd.ArrowDtype(value_type)).array, index=source.index))
    return source, logical, semantic


def _assert_dictionary_source_unchanged(source: pd.DataFrame, before: pd.DataFrame) -> None:
    assert source.index.equals(before.index)
    assert source.columns.equals(before.columns)
    assert source.dtypes.equals(before.dtypes)
    assert source.iloc[:, 0].array.__arrow_array__().equals(before.iloc[:, 0].array.__arrow_array__())
    assert source.iloc[:, 1].tolist() == before.iloc[:, 1].tolist()


def test_pandas_dictionary_filters_preserve_all_sparse_columns_and_stable_order() -> None:
    import pyarrow as pa

    maximum = 2**64 - 1
    large = 2**53
    book = pa.array([maximum, None, large + 1, maximum], type=pa.uint64())
    codes = pa.array([0, 1, 2, 3, None], type=pa.uint8())
    chunks = [pa.DictionaryArray.from_arrays(codes, values) for values in [book, book.take([3, 2, 1, 0])]]
    sparse_values = [0, large + 4, large + 3, maximum, 0, large + 2, maximum, large + 1, large + 2, 0]
    untouched_values = list(reversed(sparse_values))
    source = pd.DataFrame(
        {
            "encoded": pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks))),
            "sparse": pd.Series(sparse_values, dtype=object).astype(pd.SparseDtype("uint64", 0)),
            "untouched": pd.Series(untouched_values, dtype=object).astype(pd.SparseDtype("uint64", 0)),
            "row": range(10),
        }
    )
    source.index = pd.MultiIndex.from_tuples([("same", index % 2) for index in range(10)], names=["outer", "inner"])
    source.attrs = {"source": "retained"}
    before = source.copy(deep=True)
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    choices, _ = engine.column_values(source, "encoded")
    token = next(choice["selectionValue"] for choice in choices if choice["value"] == str(maximum))
    filters = [
        {
            "column": "encoded",
            "type": "integer",
            "predicates": [],
            "valueFilter": {"kind": "values", "selectedValues": [token], "includeNulls": False, "includeNaN": False},
        },
        {
            "column": "sparse",
            "type": "integer",
            "predicates": [{"kind": "predicate", "operator": "gte", "value": str(large)}],
        },
    ]
    rules = [
        {"column": "sparse", "direction": "asc", "nulls": "last"},
        {"column": "row", "direction": "desc", "nulls": "last"},
    ]
    bound_filters = [{**item, "column": lineage[index]} for index, item in enumerate(filters)]
    bound_rules = [{**rule, "column": lineage[index]} for rule, index in zip(rules, [1, 3], strict=True)]
    steps = [
        bind_step(
            validate_step(
                {
                    "id": "select",
                    "kind": "filterRows",
                    "params": {"filterModel": {"filters": bound_filters, "sort": []}},
                }
            ),
            schema,
            lineage,
        ),
        bind_step(
            validate_step({"id": "order", "kind": "sortRows", "params": {"rules": bound_rules}}), schema, lineage
        ),
    ]
    live = source
    for step in steps:
        live = engine.apply_transform(live, step)
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan(steps), namespace)
    expected_rows = [8, 5, 3]
    for result in [
        engine.apply_filter_model(source, {"filters": filters, "sort": rules}),
        live,
        namespace["clean_data"](source),
    ]:
        assert result["row"].tolist() == expected_rows
        assert (
            cast(pd.arrays.ArrowExtensionArray, result["encoded"].array).__arrow_array__().to_pylist() == [maximum] * 3
        )
        for name, values in [("sparse", sparse_values), ("untouched", untouched_values)]:
            assert result[name].dtype == source[name].dtype
            assert [int(value) for value in result[name].array] == [values[index] for index in expected_rows]
        assert result.index.equals(source.index.take(expected_rows))
        assert result.columns.equals(source.columns)
        assert result.attrs == source.attrs
    assert source["encoded"].dtype == before["encoded"].dtype
    assert (
        cast(pd.arrays.ArrowExtensionArray, source["encoded"].array)
        .__arrow_array__()
        .equals(cast(pd.arrays.ArrowExtensionArray, before["encoded"].array).__arrow_array__())
    )
    pd.testing.assert_frame_equal(source.iloc[:, 1:], before.iloc[:, 1:])
    assert source.attrs == before.attrs


_ARROW_DICTIONARY_FAMILIES = [
    "string",
    "large_string",
    "signed",
    "unsigned",
    "float",
    "decimal",
    "boolean",
    "date",
    "timestamp",
    "duration",
]


@pytest.mark.parametrize("family", _ARROW_DICTIONARY_FAMILIES)
@pytest.mark.parametrize("shape", ["chunked", "empty", "all-null"])
def test_pandas_arrow_dictionary_profiles_use_logical_values(family: str, shape: str) -> None:
    source, logical, semantic = _arrow_dictionary_fixture(family, shape)
    before = source.copy(deep=True)
    engine = PandasEngine()
    schema = engine.schema(source)[0]
    assert schema["type"] == semantic
    assert schema["rawType"] == str(source.iloc[:, 0].dtype)
    assert schema["nullable"] == bool(logical.iloc[:, 0].isna().any())
    expected_summary = engine.summaries(logical, [(0, "c:0")])[0]
    expected_summary["rawType"] = str(source.iloc[:, 0].dtype)
    assert engine.summaries(source, [(0, "c:0")])[0] == expected_summary
    assert engine.column_values(source, "value") == engine.column_values(logical, "value")
    assert engine.column_values(source, "value", limit=1) == engine.column_values(logical, "value", limit=1)
    assert engine.header_stats(source[["value"]]) == engine.header_stats(logical[["value"]])
    assert engine.missing_count(source, 0) == engine.missing_count(logical, 0)
    if semantic == "string":
        for search in ["A[.", "é", "É", "missing"]:
            assert engine.column_values(source, "value", search, 1) == engine.column_values(logical, "value", search, 1)
    _assert_dictionary_source_unchanged(source, before)


@pytest.mark.parametrize("family", _ARROW_DICTIONARY_FAMILIES)
@pytest.mark.parametrize("direction,nulls", [("asc", "first"), ("asc", "last"), ("desc", "first"), ("desc", "last")])
def test_pandas_arrow_dictionary_sort_filter_and_generated_code(family: str, direction: str, nulls: str) -> None:
    import pyarrow as pa

    source, logical, semantic = _arrow_dictionary_fixture(family)
    before = source.copy(deep=True)
    engine = PandasEngine()
    model = {"filters": [], "sort": [{"column": "value", "direction": direction, "nulls": nulls}]}
    expected = engine.apply_filter_model(logical, model)
    actual = engine.apply_filter_model(source, model)
    assert actual["row"].tolist() == expected["row"].tolist()
    assert actual.index.equals(expected.index)
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    for kind, params in [
        ("sortRows", {"rules": [{**model["sort"][0], "column": lineage[0]}]}),
        (
            "filterRows",
            {
                "filterModel": {
                    "filters": [
                        {
                            "column": lineage[0],
                            "type": semantic,
                            "predicates": [{"kind": "predicate", "operator": "isNotNull"}],
                        }
                    ],
                    "sort": [{**model["sort"][0], "column": lineage[0]}],
                }
            },
        ),
    ]:
        operation = bind_step(validate_step({"id": "dictionary-rows", "kind": kind, "params": params}), schema, lineage)
        expected_rows = (
            expected["row"].tolist() if kind == "sortRows" else expected.loc[expected["value"].notna(), "row"].tolist()
        )
        namespace: dict[str, Any] = {}
        exec(engine.compile_plan([operation]), namespace)
        for result in [engine.apply_transform(source, operation), namespace["clean_data"](source)]:
            assert result["row"].tolist() == expected_rows
            expected_result = logical.iloc[expected_rows]
            assert result.index.equals(expected_result.index)
            source_cells = [normalize_cell(value) for value in source["value"].array]
            assert [normalize_cell(value) for value in result["value"].array] == [
                source_cells[row] for row in expected_rows
            ]
            native_type = result["value"].dtype.pyarrow_dtype
            assert pa.types.is_dictionary(native_type)
            source_dtype = source["value"].dtype
            assert isinstance(source_dtype, pd.ArrowDtype)
            assert native_type.value_type == source_dtype.pyarrow_dtype.value_type
            assert native_type.ordered is True
    _assert_dictionary_source_unchanged(source, before)


@pytest.mark.parametrize(("index_type", "entries"), [("int8", 126), ("uint8", 200)])
def test_pandas_arrow_dictionary_widens_only_result_codes_for_cross_chunk_sort(index_type: str, entries: int) -> None:
    import pyarrow as pa

    chunks = [
        pa.DictionaryArray.from_arrays(
            pa.array(range(entries), type=getattr(pa, index_type)()),
            pa.array([str(offset + value) for value in range(entries)]),
        )
        for offset in [0, entries]
    ]
    source = pd.DataFrame(
        {"value": pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks))), "row": range(2 * entries)}
    )
    before = source.copy(deep=True)
    engine = PandasEngine()
    schema = engine.schema(source)
    operation = bind_step(
        validate_step(
            {
                "id": "dictionary-capacity",
                "kind": "sortRows",
                "params": {"rules": [{"column": source_lineage(schema)[0], "direction": "desc", "nulls": "last"}]},
            }
        ),
        schema,
        source_lineage(schema),
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    for actual in [engine.apply_transform(source, operation), namespace["clean_data"](source)]:
        assert actual["value"].tolist() == sorted(source["value"].tolist(), reverse=True)
        assert actual["value"].dtype.pyarrow_dtype.index_type == pa.int16()
    _assert_dictionary_source_unchanged(source, before)


def test_pandas_arrow_dictionary_float_profiles_preserve_valid_nan_and_signed_zero() -> None:
    import pyarrow as pa

    values = pa.array(
        [float("nan"), None, -0.0, 0.0, float("inf"), -float("inf")], type=pa.float64(), from_pandas=False
    )
    first = pa.DictionaryArray.from_arrays(pa.array([0, 1, 2, 3, 4, 5, None]), values)
    source = pd.DataFrame({"value": pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array([first, first])))})
    logical = source.copy()
    logical["value"] = source["value"].astype(pd.ArrowDtype(pa.float64()))
    engine = PandasEngine()
    expected = engine.summaries(logical)[0]
    expected["rawType"] = str(source["value"].dtype)
    assert engine.summaries(source)[0] == expected
    for direction in ["asc", "desc"]:
        actual = engine.apply_filter_model(
            source, {"sort": [{"column": "value", "direction": direction, "nulls": "first"}]}
        )
        expected_order = engine.apply_filter_model(
            logical, {"sort": [{"column": "value", "direction": direction, "nulls": "first"}]}
        )
        assert [normalize_cell(value) for value in actual["value"].array] == [
            normalize_cell(value) for value in expected_order["value"].array
        ]
        assert [
            bool(np.signbit(value)) for value in actual["value"].array if isinstance(value, float) and value == 0
        ] == [
            bool(np.signbit(value))
            for value in expected_order["value"].array
            if isinstance(value, float) and value == 0
        ]


@pytest.mark.parametrize(
    ("books", "indices", "expected"),
    [
        ([["present"]], [[0]], False),
        ([["present", None]], [[0]], False),
        ([["present", None]], [[1]], True),
        ([["present"]], [[None]], True),
        ([[None]], [[]], False),
        ([[]], [[None]], True),
        ([["present", None], [None, "present"]], [[0], [1]], False),
        ([["present"], [None, "present"]], [[0], [0]], True),
    ],
)
@pytest.mark.parametrize("index_type", ["int8", "uint64"])
def test_dictionary_schema_nullability_does_not_decode_payloads(
    books: list[list[str | None]],
    indices: list[list[int | None]],
    expected: bool,
    index_type: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import pyarrow as pa

    from openwrangler_runtime.engines import pandas_engine

    chunks = [
        pa.DictionaryArray.from_arrays(
            pa.array(codes, type=getattr(pa, index_type)()), pa.array(book, type=pa.string())
        )
        for book, codes in zip(books, indices, strict=True)
    ]
    array = pa.chunked_array(chunks)
    frame = pd.DataFrame({"value": pd.Series(pd.arrays.ArrowExtensionArray(array))})

    def reject_payload_decode(_series: Any) -> Any:
        raise AssertionError("Schema nullability must inspect validity without decoding string payloads.")

    monkeypatch.setattr(pandas_engine, "_pandas_dictionary_values", reject_payload_decode)
    schema = PandasEngine().schema(frame)
    assert schema[0]["nullable"] is expected
    assert schema[0]["type"] == "string"
    assert schema[0]["rawType"] == str(frame["value"].dtype)
    assert cast(Any, frame["value"].array).__arrow_array__().equals(array)


@pytest.mark.parametrize("value_type", ["string", "int64"])
def test_pandas_arrow_dictionary_empty_codebooks_and_null_indices(value_type: str) -> None:
    import pyarrow as pa

    dtype = getattr(pa, value_type)()
    chunk = pa.DictionaryArray.from_arrays(pa.array([None, None], type=pa.int8()), pa.array([], type=dtype))
    source = pd.DataFrame(
        {"value": pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array([chunk, chunk]))), "row": range(4)}
    )
    before = source.copy(deep=True)
    engine = PandasEngine()
    assert engine.schema(source)[0]["nullable"] is True
    assert engine.summaries(source)[0]["nullCount"] == 4
    assert engine.summaries(source)[0]["distinctCount"] == 0
    assert engine.column_values(source, "value") == ([], False)
    assert engine.apply_filter_model(source, {"sort": [{"column": "value", "direction": "asc", "nulls": "first"}]})[
        "row"
    ].tolist() == [0, 1, 2, 3]
    _assert_dictionary_source_unchanged(source, before)


@pytest.mark.parametrize("family", ["binary", "list", "extension"])
def test_pandas_arrow_dictionary_does_not_advertise_unaccepted_value_families(family: str) -> None:
    import pyarrow as pa

    values = {
        "binary": pa.array([b"one", None], type=pa.binary()),
        "list": pa.array([[1], None], type=pa.list_(pa.int64())),
        "extension": pa.array([1, None], type=pa.bool8()),
    }[family]
    source = pd.DataFrame(
        {"value": pd.Series(pd.arrays.ArrowExtensionArray(pa.DictionaryArray.from_arrays(pa.array([0, 1]), values)))}
    )
    assert PandasEngine().schema(source)[0]["type"] == "struct"


def test_pandas_arrow_dictionary_generated_filters_keep_literal_and_column_logic() -> None:
    source, logical, _ = _arrow_dictionary_fixture("large_string")
    source.columns = logical.columns = ["_filter_series_0", "row"]
    before = source.copy(deep=True)
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    filters = [
        {
            "column": "_filter_series_0",
            "type": "string",
            "logic": "and",
            "predicates": [
                {"kind": "predicate", "operator": "contains", "value": "A[."},
                {"kind": "predicate", "operator": "endsWith", "value": "."},
            ],
        },
        {
            "column": "row",
            "type": "integer",
            "predicates": [{"kind": "predicate", "operator": "equals", "value": 0}],
        },
    ]
    model = {"logic": "or", "filters": filters, "sort": []}
    expected = engine.apply_filter_model(logical, model)
    actual = engine.apply_filter_model(source, model)
    operation = bind_step(
        validate_step(
            {
                "id": "dictionary-literals",
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        **model,
                        "filters": [{**column, "column": lineage[index]} for index, column in enumerate(filters)],
                    }
                },
            }
        ),
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    for result in [actual, engine.apply_transform(source, operation), namespace["clean_data"](source)]:
        assert result["row"].tolist() == expected["row"].tolist() == [0, 2, 6]
        assert result.index.equals(expected.index)
    _assert_dictionary_source_unchanged(source, before)


@pytest.mark.parametrize("family", _ARROW_DICTIONARY_FAMILIES)
def test_pandas_arrow_dictionary_selected_values_match_bound_generated_filters(family: str) -> None:
    source, logical, semantic = _arrow_dictionary_fixture(family)
    before = source.copy(deep=True)
    engine = PandasEngine()
    values, _ = engine.column_values(source, "value")
    chosen = values[0]["selectionValue"]
    model = {
        "filters": [
            {
                "column": "value",
                "type": semantic,
                "predicates": [],
                "valueFilter": {
                    "kind": "values",
                    "selectedValues": [chosen],
                    "includeNulls": True,
                    "includeNaN": False,
                },
            }
        ],
        "sort": [],
    }
    assert (
        engine.apply_filter_model(source, model)["row"].tolist()
        == engine.apply_filter_model(logical, model)["row"].tolist()
    )
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    operation = bind_step(
        validate_step(
            {
                "id": "dictionary-selected",
                "kind": "filterRows",
                "params": {"filterModel": {**model, "filters": [{**model["filters"][0], "column": lineage[0]}]}},
            }
        ),
        schema,
        lineage,
    )
    expected = engine.apply_filter_model(logical, model)
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    for result in [engine.apply_transform(source, operation), namespace["clean_data"](source)]:
        assert result["row"].tolist() == expected["row"].tolist()
        assert result.index.equals(expected.index)
        expected_dtype = before["value"].dtype
        assert isinstance(expected_dtype, pd.ArrowDtype)
        assert result["value"].dtype.pyarrow_dtype.value_type == expected_dtype.pyarrow_dtype.value_type
    _assert_dictionary_source_unchanged(source, before)


@pytest.mark.parametrize("index_type", ["uint8", "uint16", "uint32", "uint64"])
@pytest.mark.parametrize("value_type", ["string", "large_string"])
@pytest.mark.parametrize("chunk_count", [1, 2])
def test_pandas_arrow_dictionary_unsigned_codes_preserve_logical_values(
    index_type: str, value_type: str, chunk_count: int
) -> None:
    import pyarrow as pa

    chunk = pa.DictionaryArray.from_arrays(
        pa.array([0, 1, 2, None, 3], type=getattr(pa, index_type)()),
        pa.array(["z", None, "a", "z"], type=getattr(pa, value_type)()),
        ordered=True,
    )
    source = pd.DataFrame(
        {
            "value": pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array([chunk] * chunk_count))),
            "row": range(5 * chunk_count),
        }
    )
    before = source.copy(deep=True)
    logical = source.copy(deep=False)
    logical["value"] = source["value"].astype(pd.ArrowDtype(chunk.dictionary.type))
    engine = PandasEngine()
    assert engine.schema(source)[0]["nullable"] is True
    assert engine.summaries(source)[0]["nullCount"] == 2 * chunk_count
    assert engine.column_values(source, "value") == engine.column_values(logical, "value")
    model = {"sort": [{"column": "value", "direction": "asc", "nulls": "last"}]}
    expected = engine.apply_filter_model(logical, model)
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    operation = bind_step(
        validate_step(
            {
                "id": "unsigned-dictionary-sort",
                "kind": "sortRows",
                "params": {"rules": [{"column": lineage[0], "direction": "asc", "nulls": "last"}]},
            }
        ),
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    for result in [
        engine.apply_filter_model(source, model),
        engine.apply_transform(source, operation),
        namespace["clean_data"](source),
    ]:
        assert result["row"].tolist() == expected["row"].tolist()
        actual_type = result["value"].dtype.pyarrow_dtype
        assert actual_type.value_type == chunk.dictionary.type
        assert actual_type.ordered is True
        assert [normalize_cell(value) for value in result["value"].array] == [
            normalize_cell(source["value"].iloc[position]) for position in expected["row"]
        ]
    _assert_dictionary_source_unchanged(source, before)


@pytest.mark.parametrize("case", ["neighbor", "underflow", "overflow"])
@pytest.mark.parametrize("nested", [False, True])
def test_native_extended_float_transport_refuses_loss(case: str, nested: bool) -> None:
    if np.finfo(np.longdouble).nmant <= 52:
        pytest.skip("Native longdouble has no additional binary64 precision on this platform")
    value = (
        np.nextafter(np.longdouble(1), np.longdouble(2))
        if case == "neighbor"
        else np.longdouble("1e-400" if case == "underflow" else "1e400")
    )
    with pytest.raises(EngineError, match="precision or range"):
        normalize_cell({"nested": [value]} if nested else value)


def test_native_extended_float_representable_and_custom_boundaries() -> None:
    for value in [
        np.longdouble(1.25),
        np.longdouble(np.finfo(np.float64).smallest_subnormal),
        np.longdouble(np.finfo(np.float64).max),
        np.longdouble(-0.0),
        np.longdouble(0),
        np.longdouble("nan"),
        np.longdouble("inf"),
        np.longdouble("-inf"),
        np.float16(0.5),
        np.float32(0.5),
        np.float64(0.5),
    ]:
        assert normalize_cell(value) == normalize_cell(float(value))
        assert normalize_cell([value]) == normalize_cell([float(value)])

    class CustomFloat(float):
        def as_integer_ratio(self):
            raise AssertionError("Custom ratio must not be called")

    class Wrapped(np.longdouble):
        def as_integer_ratio(self):
            raise AssertionError("Custom NumPy ratio must not be called")

    assert normalize_cell(CustomFloat(1.25))["raw"] == 1.25
    assert normalize_cell(Wrapped(1.25))["raw"] == 1.25
    if np.finfo(np.longdouble).nmant > 52:
        value = Wrapped(np.nextafter(np.longdouble(1), np.longdouble(2)))
        with pytest.raises(EngineError, match="precision or range"):
            normalize_cell(value)
        with pytest.raises(EngineError, match="precision or range"):
            normalize_cell([value])


@pytest.mark.parametrize("storage", ["dense", "object", "sparse"])
@pytest.mark.parametrize("query", ["picker", "profile", "header"])
def test_extended_float_query_rejects_original_values_before_count_narrowing(storage: str, query: str) -> None:
    if np.finfo(np.longdouble).nmant <= 52:
        pytest.skip("Native longdouble aliases binary64")
    values = np.array([1, np.nextafter(np.longdouble(1), np.longdouble(2)), 2], dtype=np.longdouble)
    dtype = (
        object if storage == "object" else pd.SparseDtype(np.longdouble, 0) if storage == "sparse" else np.longdouble
    )
    frame = pd.DataFrame({"value": pd.Series(values).astype(dtype), "safe": [10, 20, 30]})
    frame.index = pd.Index(["same"] * 3, name="row")
    before = frame.copy(deep=True)
    engine = PandasEngine()
    calls = {
        "picker": lambda: engine.column_values(frame, "value"),
        "profile": lambda: engine.summaries(frame),
        "header": lambda: engine.header_stats(frame[["value"]]),
    }
    with pytest.raises(EngineError, match="precision or range"):
        calls[query]()
    assert engine.missing_count(frame, 0) == 0
    assert engine.summaries(frame, [(1, "safe")])[0]["distinctCount"] == 3
    assert engine.column_values(frame, "value", search="2")[0][0]["count"] == 1
    pd.testing.assert_frame_equal(frame, before)


def test_extended_float_profile_keeps_approximate_computed_statistics() -> None:
    source = pd.DataFrame({"value": pd.Series([np.longdouble(1), np.longdouble(2) ** -53], dtype=np.longdouble)})
    summary = PandasEngine().summaries(source)[0]
    assert summary["numeric"]["sum"] == 1.0
    assert summary["numeric"]["mean"] == 0.5
    assert summary["distinctCount"] == 2


def test_extended_float_selected_guard_keeps_fast_paths_and_sparse_storage(monkeypatch: pytest.MonkeyPatch) -> None:
    from openwrangler_runtime.engines.pandas_engine import _pandas_validate_query_values

    def unexpected_dense(*_args, **_kwargs):
        raise AssertionError("Validation must not densify Sparse storage")

    monkeypatch.setattr(pd.arrays.SparseArray, "to_dense", unexpected_dense)
    monkeypatch.setattr(pd.arrays.SparseArray, "to_numpy", unexpected_dense)
    if np.finfo(np.longdouble).nmant > 52:
        neighbor = np.nextafter(np.longdouble(1), np.longdouble(2))
        for values, fill, refuses in [
            ([1, 2], neighbor, False),
            ([neighbor, 2], neighbor, True),
            ([neighbor, 2], 0, True),
        ]:
            series = pd.Series(pd.arrays.SparseArray(np.array(values, dtype=np.longdouble), fill_value=fill))
            if refuses:
                with pytest.raises(EngineError, match="precision or range"):
                    _pandas_validate_query_values(series)
            else:
                _pandas_validate_query_values(series)

    class Custom(np.longdouble):
        def __float__(self):
            raise AssertionError("Custom floating conversion must not be called")

        def as_integer_ratio(self):
            raise AssertionError("Custom ratio must not be called")

    _pandas_validate_query_values(pd.Series([Custom(1.25), "other", None], dtype=object))
    for dtype in (np.longdouble, object):
        safe = pd.Series(np.array([1.25, -0.0, 0.0, np.nan, np.inf, -np.inf], dtype=np.longdouble), dtype=dtype)
        before = safe.copy(deep=True)
        _pandas_validate_query_values(safe)
        _pandas_validate_query_values(safe.iloc[:0])
        pd.testing.assert_series_equal(safe, before)
    narrow = [pd.Series([1.0, -0.0, np.nan], dtype=dtype) for dtype in (np.float16, np.float32, np.float64)]
    monkeypatch.setattr(
        pd.Series,
        "to_numpy",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("Narrow floats require no value scan")),
    )
    for series in narrow:
        _pandas_validate_query_values(series)


def test_non_numpy_transport_does_not_require_numpy(monkeypatch: pytest.MonkeyPatch) -> None:
    import builtins

    values = [None, True, 2**70, 1.25, Decimal("1.25"), {"nested": [1.25, None]}]
    expected = [normalize_cell(value) for value in values]
    original_import = builtins.__import__

    def without_numpy(name, *args, **kwargs):
        if name == "numpy" or name.startswith("numpy."):
            raise AssertionError("Non-NumPy transport must not import NumPy")
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_numpy)
    assert [normalize_cell(value) for value in values] == expected


@pytest.mark.parametrize("dictionary", [False, True])
@pytest.mark.parametrize(
    "family,expected_text",
    [
        ("timestamp", "1677-09-21T00:12:43.145224192"),
        ("utc", "1677-09-21T00:12:43.145224192+00:00"),
        ("berlin", "1677-09-21T01:06:11.145224192+00:53:28"),
        ("duration", "-106752 days, 0:12:43.145224192"),
    ],
)
def test_pandas_arrow_temporal_validity_keeps_bounded_cells_profiles_and_filters(
    dictionary: bool, family: str, expected_text: str
) -> None:
    import pyarrow as pa

    minimum = -(2**63)
    arrow_type = (
        pa.duration("ns")
        if family == "duration"
        else pa.timestamp("ns", tz={"timestamp": None, "utc": "UTC", "berlin": "Europe/Berlin"}[family])
    )
    if dictionary:
        encoded = pa.DictionaryArray.from_arrays(
            pa.array([0, 1, None, 0, 2], type=pa.int8()), pa.array([minimum, None, 0], type=arrow_type)
        )
        array = pa.chunked_array([encoded.slice(0, 2), encoded.slice(2)])
    else:
        array = pa.chunked_array(
            [pa.array([minimum, None], type=arrow_type), pa.array([None, minimum, 0], type=arrow_type)]
        )
    source = pd.DataFrame({"value": pd.Series(array, dtype=pd.ArrowDtype(array.type)), "row": range(5)})
    source.index = pd.Index(["same", "same", "null", "same", "last"], name="original")
    source.attrs["origin"] = "unchanged"
    before = source.copy(deep=True)
    engine = PandasEngine()
    schema = engine.schema(source)
    page = engine.page(source, 1, 3, column_projection=[(1, schema[1]["id"]), (0, schema[0]["id"])])
    assert page["columnIds"] == [schema[1]["id"], schema[0]["id"]]
    assert [row["rowNumber"] for row in page["rows"]] == [1, 2, 3]
    assert [row["values"][0]["raw"] for row in page["rows"]] == [1, 2, 3]
    cells = [row["values"][1] for row in page["rows"]]
    assert [cell["isNull"] for cell in cells] == [True, True, False]
    assert cells[-1] == {
        "kind": "duration" if family == "duration" else "datetime",
        "raw": "-9223372036.854775808" if family == "duration" else expected_text,
        "display": expected_text,
        "isNull": False,
        "isNaN": False,
    }
    summary = engine.summaries(source, [(0, schema[0]["id"])])[0]
    assert (summary["nullCount"], summary["nanCount"], summary["distinctCount"]) == (2, 0, 2)
    assert summary["topValues"][0] == {"value": expected_text, "count": 2, "selectionValue": None}
    if family != "duration":
        assert summary["visualization"]["min"] == expected_text
    choices, more = engine.column_values(source, "value", limit=1)
    # The existing datetime selection decoder does not carry nanosecond precision.
    assert choices == [{"value": expected_text, "count": 2, "selectionValue": None}] and more
    assert engine.column_values(source, "value", search=expected_text) == (choices, False)
    for empty in [source.iloc[:0], source.iloc[[1, 2]]]:
        assert engine.column_values(empty, "value") == ([], False)
        assert engine.summaries(empty, [(0, schema[0]["id"])])[0]["nullCount"] == len(empty)
    lineage = source_lineage(schema)
    for operator, positions in [("isNull", [1, 2]), ("isNotNull", [0, 3, 4])]:
        operation = bind_step(
            validate_step(
                {
                    "id": "temporal-filter",
                    "kind": "filterRows",
                    "params": {
                        "filterModel": {
                            "filters": [
                                {
                                    "column": lineage[0],
                                    "type": schema[0]["type"],
                                    "predicates": [{"kind": "predicate", "operator": operator}],
                                }
                            ],
                            "sort": [],
                        }
                    },
                }
            ),
            schema,
            lineage,
        )
        namespace: dict[str, Any] = {}
        exec(engine.compile_plan([operation]), namespace)
        for actual in [engine.apply_transform(source, operation), namespace["clean_data"](source)]:
            assert actual.index.equals(source.iloc[positions].index)
            assert actual.columns.equals(source.columns) and actual.attrs == source.attrs
            pd.testing.assert_series_equal(actual["row"], source["row"].iloc[positions])
            native = cast(pd.arrays.ArrowExtensionArray, actual["value"].array).__arrow_array__()
            assert native.type == array.type
            # Existing row queries canonicalize dictionary entries referring to null.
            expected_array = array.cast(arrow_type).take(pa.array(positions))
            assert native.cast(arrow_type).equals(expected_array)
    pd.testing.assert_frame_equal(source, before)
    assert cast(pd.arrays.ArrowExtensionArray, source["value"].array).__arrow_array__().equals(array)


@pytest.mark.parametrize("dictionary", [False, True])
@pytest.mark.parametrize(
    "unit,scale,positive,negative,minimum_label",
    [
        ("s", 1, "0:02:03", "-1 day, 23:57:57", "-106751991167301 days, 8:29:52"),
        ("ms", 1000, "0:00:00.123000", "-1 day, 23:59:59.877000", "-106751991168 days, 16:47:04.192000"),
        ("us", 1000000, "0:00:00.000123", "-1 day, 23:59:59.999877", "-106751992 days, 19:59:05.224192"),
        ("ns", 1000000000, "0:00:00.000000123", "-1 day, 23:59:59.999999877", "-106752 days, 0:12:43.145224192"),
    ],
)
def test_pandas_arrow_duration_outputs_preserve_units_labels_and_projection(
    monkeypatch: pytest.MonkeyPatch,
    dictionary: bool,
    unit: str,
    scale: int,
    positive: str,
    negative: str,
    minimum_label: str,
) -> None:
    from collections import Counter

    import pyarrow as pa

    from openwrangler_runtime.engines import pandas_engine

    minimum, maximum = -(2**63), 2**63 - 1
    ticks = [minimum, maximum, minimum, 0, 123, -123, None, None]
    dtype = pa.duration(unit)
    if dictionary:
        chunks = [
            pa.DictionaryArray.from_arrays(
                pa.array([0, 1, 0, 2], type=pa.int8()), pa.array([minimum, maximum, 0], type=dtype)
            ),
            pa.DictionaryArray.from_arrays(
                pa.array([2, 1, 0, None], type=pa.int8()), pa.array([None, -123, 123], type=dtype)
            ),
        ]
    else:
        chunks = [pa.array(ticks[:4], type=dtype), pa.array(ticks[4:], type=dtype)]
    array = pa.chunked_array(chunks)
    source = pd.DataFrame({"value": pd.Series(array, dtype=pd.ArrowDtype(array.type)), "row": range(len(ticks))})
    source.index = pd.Index(["same"] * len(ticks), name="original")
    source.attrs["origin"] = "preserved"
    before = source.copy(deep=True)
    engine = PandasEngine()
    page = engine.page(source, 0, len(ticks))
    cells = [row["values"][0] for row in page["rows"]]
    for cell, stored in zip(cells, ticks, strict=True):
        if stored is None:
            assert cell == normalize_cell(None)
            continue
        assert cell["kind"] == "duration" and not cell["isNull"] and not cell["isNaN"]
        numerator, denominator = Decimal(str(cell["raw"])).as_integer_ratio()
        assert numerator * scale == stored * denominator
        microseconds, remainder = divmod(stored * 1_000_000, scale)
        token = {"kind": "typedSelection", "version": 1, "columnType": "duration", "cell": cell}
        if remainder == 0 and -999999999 * 86400000000 <= microseconds <= 999999999 * 86400000000 + 86399999999:
            assert coerce_typed_view_value(token, "duration") == timedelta(microseconds=microseconds)
        else:
            with pytest.raises(EngineError):
                coerce_typed_view_value(token, "duration")
    assert [cell["display"] for cell in cells[4:6]] == [positive, negative]
    assert cells[0]["display"] == minimum_label
    summary = engine.summaries(source, [(0, "value")])[0]
    assert (summary["nullCount"], summary["nanCount"], summary["distinctCount"]) == (2, 0, 5)
    choices, more = engine.column_values(source, "value", limit=1)
    assert summary["topValues"][0] == choices[0]
    assert more and len(choices) == 1 and choices[0]["count"] == 2 and choices[0]["value"] == minimum_label
    if unit == "us":
        assert coerce_typed_view_value(choices[0]["selectionValue"], "duration") == timedelta(microseconds=minimum)
    else:
        assert choices[0]["selectionValue"] is None
    all_choices, all_more = engine.column_values(source, "value")
    assert not all_more
    displayed = [str(cell["display"]) for cell in cells if not cell["isNull"]]
    # Search matches only the grid text, never Pandas' own text such as NaT for the minimum tick.
    for search in dict.fromkeys([*displayed, "NaT", "0 days", "[not-a-duration]"]):
        expected = Counter(label for label in displayed if search in label)
        matches = [item for item in all_choices if item["value"] in expected]
        assert all(item["count"] == expected[item["value"]] for item in matches)
        assert engine.column_values(source, "value", search=search) == (matches, False)
    for empty in (source.iloc[:0], source.iloc[-2:]):
        assert engine.column_values(empty, "value") == ([], False)
        assert engine.column_values(empty, "value", search=positive) == ([], False)
        assert engine.summaries(empty, [(0, "value")])[0]["nullCount"] == len(empty)

    temporal_array = pandas_engine._pandas_arrow_temporal_array
    observed_lengths = []

    def observe_temporal_values(values: Any, *, categorical: bool = False) -> Any:
        result = temporal_array(values, categorical=categorical)
        if result is not None and pa.types.is_duration(result.type):
            observed_lengths.append(len(result))
        return result

    monkeypatch.setattr(pandas_engine, "_pandas_arrow_temporal_array", observe_temporal_values)
    projected = engine.page(source, 1, 3, column_projection=[(1, "row"), (0, "value")])
    assert observed_lengths and max(observed_lengths) <= 3
    assert [row["rowNumber"] for row in projected["rows"]] == [1, 2, 3]
    assert [row["values"] for row in projected["rows"]] == [
        [normalize_cell(position), cells[position]] for position in (1, 2, 3)
    ]
    observed_lengths.clear()
    engine.page(source, 0, 1, column_projection=[(1, "row")])
    assert observed_lengths == []
    assert cast(pd.arrays.ArrowExtensionArray, source["value"].array).__arrow_array__().equals(array)
    assert source.index.equals(before.index) and source.columns.equals(before.columns) and source.attrs == before.attrs
    pd.testing.assert_series_equal(source["row"], before["row"], check_exact=True)
    json.dumps([page, choices, summary], allow_nan=False)
    engine.close()
