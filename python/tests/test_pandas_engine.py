from __future__ import annotations

import json
from concurrent.futures import CancelledError
from contextlib import nullcontext
from datetime import date, timedelta
from decimal import MAX_EMAX, Decimal, localcontext
from numbers import Integral
from pathlib import Path
from typing import Any, Literal

import numpy as np
import pandas as pd
import pytest

import openwrangler_runtime.engines.base as engine_base
import openwrangler_runtime.engines.pandas_engine as pandas_engine_module
from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines import AmbiguousViewColumnError, EngineError, PandasEngine
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import validate_step
from openwrangler_runtime.session import SessionManager

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("sentinel_name", ["NAType", "NaTType"])
@pytest.mark.parametrize("operation", ["pivotWider", "fillMissingValues"])
def test_pandas_missing_sentinel_names_preserve_public_transform_values(
    monkeypatch: pytest.MonkeyPatch, sentinel_name: str, operation: str
) -> None:
    import __main__

    class PresentValue:
        def __init__(self, label: str) -> None:
            self.label = label

        def __hash__(self) -> int:
            return hash(self.label)

        def __eq__(self, other: object) -> bool:
            return type(other) is type(self) and self.label == getattr(other, "label", None)

        def __str__(self) -> str:
            return self.label

    scalar_type = type(sentinel_name, (PresentValue,), {})
    first, second = scalar_type("first"), scalar_type("second")
    source = pd.DataFrame(
        {"group": pd.Series([first, second, None], dtype=object), "key": ["x", "y", "x"], "value": [10, 20, 30]}
    )
    source.index = pd.Index(["retained"] * 3, name="source")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "sentinel_name_source", source, raising=False)
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "sentinel names", "variableName": "sentinel_name_source"},
            backend="pandas",
            page_size=3,
            mode="editing",
        )
        session_id = opened["metadata"]["sessionId"]
        references = [{"id": c["id"], "name": c["name"]} for c in opened["metadata"]["schema"]]
        if operation == "pivotWider":
            params = {
                "namesFrom": references[1],
                "valuesFrom": references[2],
                "outputs": [
                    {"key": engine_base.typed_selection_value(key, "string"), "name": key + "_value"}
                    for key in ["x", "y"]
                ],
            }
        else:
            params = {"column": references[0], "replacement": {"kind": "string", "value": "filled"}}
        preview = manager.preview_step(
            session_id, 0, {"id": "sentinel-names", "kind": operation, "params": params}, 0, 3
        )
        applied = manager.apply_draft(session_id, preview["revision"], 0, 3)
        session = manager.sessions[session_id]
        assert isinstance(session.engine, PandasEngine)
        live = session.engine._visible_frame(session.committed)
        namespace: dict[str, Any] = {}
        exec(applied["code"], namespace)
        for result in (live, namespace["clean_data"](source)):
            assert len(result) == 3
            assert result["group"].iloc[0] is first
            assert result["group"].iloc[1] is second
            if operation == "pivotWider":
                assert result["group"].iloc[2] is pd.NA
                assert result["x_value"].tolist() == [10, pd.NA, 30]
                assert result["y_value"].tolist() == [pd.NA, 20, pd.NA]
            else:
                assert result["group"].iloc[2] == "filled"
                assert result["value"].tolist() == [10, 20, 30]
        manager.close_session(session_id, applied["revision"])
    finally:
        manager.close_all()
    assert not manager.sessions
    pd.testing.assert_frame_equal(source, before)
    assert source.attrs == before.attrs


def test_pandas_file_session_matches_protocol():
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": "sample.tsv", "path": str(ROOT / "fixtures" / "sample.tsv")},
        backend="pandas",
        page_size=10,
    )

    assert opened["metadata"]["backend"] == "pandas"
    assert opened["metadata"]["shape"] == {"rows": 4, "columns": 4}
    assert opened["metadata"]["schema"][0]["name"] == "city"
    assert "stats" not in opened["metadata"]
    assert opened["summaries"] == []

    summaries = manager.get_summary(
        opened["metadata"]["sessionId"],
        0,
        {"filters": [], "sort": []},
        ["c:source:0"],
    )["summaries"]
    assert summaries[0]["visualization"]["kind"] == "categorical"

    stats = manager.get_dataset_stats(opened["metadata"]["sessionId"], 0, {"filters": [], "sort": []})
    assert stats["stats"]["duplicateRows"] == 0

    filter_model = {
        "filters": [
            {
                "column": "year",
                "type": "integer",
                "valueFilter": {
                    "kind": "values",
                    "selectedValues": ["2024"],
                    "includeNulls": False,
                    "includeNaN": False,
                },
                "predicates": [],
            }
        ],
        "sort": [{"column": "sales", "direction": "asc", "nulls": "last"}],
    }
    page = manager.get_page(opened["metadata"]["sessionId"], 0, 0, 10, filter_model)

    assert page["metadata"]["filteredShape"]["rows"] == 2
    assert [row["values"][0]["display"] for row in page["page"]["rows"]] == ["Rome", "Milan"]


@pytest.mark.parametrize(
    "family,layout",
    [
        (family, layout)
        for family in ["integer", "unsigned", "timestamp", "timezone", "duration", "time", "date"]
        for layout in ["nullable", "present", "composite", "empty", "all-missing"]
    ]
    + [
        (family, layout)
        for family in ["timestamp-minimum", "timezone-minimum", "duration-minimum"]
        for layout in ["nullable", "present", "composite"]
    ],
)
def test_pandas_arrow_duplicate_stats_preserve_exact_keys_and_missing_counts(family: str, layout: str) -> None:
    import pyarrow as pa

    dtype, high, low = {
        "integer": (pa.int64(), 2**63 - 1, 2**63 - 2),
        "unsigned": (pa.uint64(), 2**64 - 1, 2**64 - 2),
        "timestamp": (pa.timestamp("ns"), 2**60 + 2, 2**60 + 1),
        "timezone": (pa.timestamp("ns", tz="UTC"), 2**60 + 2, 2**60 + 1),
        "duration": (pa.duration("ns"), 2**60 + 2, 2**60 + 1),
        "timestamp-minimum": (pa.timestamp("ns"), -(2**63) + 1, -(2**63)),
        "timezone-minimum": (pa.timestamp("ns", tz="UTC"), -(2**63) + 1, -(2**63)),
        "duration-minimum": (pa.duration("ns"), -(2**63) + 1, -(2**63)),
        "time": (pa.time64("ns"), 2**40 + 2, 2**40 + 1),
        "date": (pa.date64(), 172_800_000, 86_400_000),
    }[family]
    values: list[int | None] = [] if layout == "empty" else [None] * 4 if layout == "all-missing" else [high, low, high]
    if layout in {"nullable", "composite"}:
        values.append(None)
    source = pd.DataFrame({"key": pd.Series(pa.array(values, type=dtype), dtype=pd.ArrowDtype(dtype))})
    if layout == "composite":
        source["same"] = 1
    source.index = pd.Index([i % 2 for i in range(len(source))], name="source")
    before = source.copy(deep=True)
    stats = PandasEngine().header_stats(source)
    missing = 4 if layout == "all-missing" else 1 if layout in {"nullable", "composite"} else 0
    assert stats == {
        "duplicateRows": 0 if layout == "empty" else 3 if layout == "all-missing" else 1,
        "missingCells": missing,
        "missingRows": missing,
        "missingValuesByColumn": [{"column": "key", "count": missing}]
        + ([{"column": "same", "count": 0}] if layout == "composite" else []),
    }
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert pa.array(source["key"]).equals(pa.array(before["key"]))


@pytest.mark.parametrize("signed", [True, False])
@pytest.mark.parametrize("layout", ["zero-fill", "value-fill", "missing-fill", "empty", "all-missing"])
def test_pandas_sparse_duplicate_stats_preserve_exact_keys_and_missing_counts(signed: bool, layout: str) -> None:
    dtype = "int64" if signed else "uint64"
    high = 2 ** (63 if signed else 64) - 1
    fill = np.nan if layout in {"missing-fill", "all-missing"} else high if layout == "value-fill" else 0
    values = (
        []
        if layout == "empty"
        else [np.nan] * 4
        if layout == "all-missing"
        else [np.nan, high, high - 1, high, np.nan]
        if layout == "missing-fill"
        else [0, high, high - 1, high]
    )
    array = pd.arrays.SparseArray(np.array(values, dtype=object), dtype=pd.SparseDtype(dtype, fill))
    if layout == "missing-fill":
        assert array.sp_values.tolist() == [high, high - 1, high]
    source = pd.DataFrame({"key": array})
    source.index = pd.Index([i % 2 for i in range(len(source))], name="source")
    source.attrs = {"source": "unchanged"}
    before = source.copy(deep=True)
    stats = PandasEngine().header_stats(source)
    missing = 4 if layout == "all-missing" else 2 if layout == "missing-fill" else 0
    assert stats == {
        "duplicateRows": 0
        if layout == "empty"
        else 3
        if layout == "all-missing"
        else 2
        if layout == "missing-fill"
        else 1,
        "missingCells": missing,
        "missingRows": missing,
        "missingValuesByColumn": [{"column": "key", "count": missing}],
    }
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs


@pytest.mark.parametrize("layout", ["single", "multiple", "mixed", "empty", "all-missing"])
def test_pandas_sparse_missing_cell_total_reuses_exact_column_counts(layout: str) -> None:
    values = [] if layout == "empty" else [np.nan] * 4 if layout == "all-missing" else [np.nan, 1.0, np.nan, 2.0]
    source = pd.DataFrame({"sparse": pd.Series(values, dtype=pd.SparseDtype("float64", np.nan))})
    if layout in {"multiple", "mixed"}:
        source["other"] = pd.Series(
            [0.0, np.nan, 0.0, np.nan], dtype=pd.SparseDtype("float64", np.nan) if layout == "multiple" else "float64"
        )
    before = source.copy(deep=True)
    stats = PandasEngine().header_stats(source)
    first_count = 0 if layout == "empty" else 4 if layout == "all-missing" else 2
    assert stats == {
        "duplicateRows": 0 if layout == "empty" else 3 if layout == "all-missing" else 1,
        "missingCells": first_count + (2 if layout in {"multiple", "mixed"} else 0),
        "missingRows": 0 if layout == "empty" else 4 if layout in {"multiple", "mixed", "all-missing"} else 2,
        "missingValuesByColumn": [{"column": "sparse", "count": first_count}]
        + ([{"column": "other", "count": 2}] if layout in {"multiple", "mixed"} else []),
    }
    pd.testing.assert_frame_equal(source, before, check_exact=True)


@pytest.mark.parametrize("seed", range(4))
def test_pandas_duplicate_rows_match_dataframe_duplicated(seed: int) -> None:
    generator = np.random.default_rng(seed)
    rows = 600

    def frame(cardinality: int, width: int) -> pd.DataFrame:
        def draw() -> np.ndarray:
            return generator.integers(0, cardinality, rows)

        def missing() -> np.ndarray:
            return generator.random(rows) < 0.2

        kinds = [
            lambda: draw(),
            lambda: np.where(missing(), np.nan, draw().astype(float)),
            lambda: pd.Series(draw().astype(str), dtype=object).mask(missing(), None),
            lambda: pd.Series(draw().astype(str), dtype="string").mask(missing()),
            lambda: pd.Categorical(draw()),
            lambda: pd.Series(pd.to_datetime(draw(), unit="s")).mask(missing()),
        ]
        return pd.DataFrame({f"c{index}": kinds[index % len(kinds)]() for index in range(width)})

    few = frame(3, 4)
    # Twelve columns of 500 values overflow one int64 key, so the leading columns are compressed first.
    wide = frame(500, 12)
    repeated = pd.concat([wide, wide.sample(200, random_state=seed)], ignore_index=True)
    leading_unique = frame(3, 4).assign(c0=np.arange(rows))
    engine = PandasEngine()
    for source in (few, wide, repeated, leading_unique, few.iloc[:0], few.iloc[[0, 0]]):
        expected = int(source.duplicated().sum())
        assert pandas_engine_module._pandas_duplicate_row_count(source) == expected
        assert engine.header_stats(source)["duplicateRows"] == expected
    assert pandas_engine_module._pandas_duplicate_row_count(repeated) > 0


@pytest.mark.parametrize("container", ["list", "dict", "numpy.ndarray", "set"])
def test_pandas_container_stats_preserve_missing_counts_when_composite_duplicates_are_unavailable(
    container: str,
) -> None:
    value = {"list": [1, None], "dict": {"n": 1}, "numpy.ndarray": np.array([1, 2]), "set": {1, 2}}[container]
    source = pd.DataFrame({"key": pd.Series([value, value, None], dtype=object), "other": [1.0, np.nan, np.nan]})
    source.index = pd.Index([4, 1, 4], name="source rows")
    before = source.copy(deep=True)
    with pytest.raises(TypeError) as failed:
        source.duplicated()
    assert type(failed.value) is TypeError
    assert failed.value.args == (f"unhashable type: '{container}'",)
    engine = PandasEngine()
    assert engine.header_stats(source) == {
        "duplicateRows": None,
        "missingCells": 3,
        "missingRows": 2,
        "missingValuesByColumn": [{"column": "key", "count": 1}, {"column": "other", "count": 2}],
    }
    single = source[["key"]]
    assert engine.header_stats(single)["duplicateRows"] == int(single.duplicated().sum())
    assert engine.header_stats(source.iloc[:0])["duplicateRows"] == 0
    all_missing = source.iloc[[2, 2]]
    assert engine.header_stats(all_missing) == {
        "duplicateRows": 1,
        "missingCells": 4,
        "missingRows": 2,
        "missingValuesByColumn": [{"column": "key", "count": 2}, {"column": "other", "count": 2}],
    }
    pd.testing.assert_frame_equal(source, before, check_exact=True)


@pytest.mark.parametrize(
    "failure",
    [
        TypeError("unrelated failure"),
        TypeError("unhashable type: 'UnclassifiedKey'"),
        TypeError(),
        TypeError("unhashable type: 'list'", "extra"),
        TypeError(7),
        CancelledError(),
    ],
)
def test_pandas_duplicate_stats_propagate_unclassified_native_failures(
    monkeypatch: pytest.MonkeyPatch, failure: Exception
) -> None:
    def fail_duplicates(*_args: Any, **_kwargs: Any) -> Any:
        raise failure

    monkeypatch.setattr(pd.DataFrame, "duplicated", fail_duplicates)
    monkeypatch.setattr(pd, "factorize", fail_duplicates)
    for source in (pd.DataFrame({"a": [1], "b": [2]}), pd.DataFrame({"a": [1]})):
        with pytest.raises(type(failure)) as caught:
            PandasEngine().header_stats(source)
        assert caught.value is failure


def test_pandas_duplicate_stats_preserve_error_subclasses_single_column_and_reduction_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import pyarrow as pa

    class CustomTypeError(TypeError):
        def __str__(self) -> str:
            raise AssertionError("The native diagnostic must not invoke caller string conversion.")

    source = pd.DataFrame({"a": [1], "b": [2]})

    def fail_duplicates(*_args: Any, **_kwargs: Any) -> Any:
        raise failure

    for failure in (CustomTypeError("unhashable type: 'list'"), pa.ArrowNotImplementedError("native failure")):
        with monkeypatch.context() as patch:
            patch.setattr(pd.DataFrame, "duplicated", fail_duplicates)
            patch.setattr(pd, "factorize", fail_duplicates)
            with pytest.raises(type(failure)) as caught:
                PandasEngine().header_stats(source)
            assert caught.value is failure

    failure = TypeError("unhashable type: 'list'")
    with monkeypatch.context() as patch:
        patch.setattr(pd.DataFrame, "duplicated", fail_duplicates)
        with pytest.raises(TypeError) as caught:
            PandasEngine().header_stats(source[["a"]])
        assert caught.value is failure

    def fail_reduction() -> Any:
        raise failure

    mask = pd.Series([False])
    monkeypatch.setattr(mask, "sum", fail_reduction)
    monkeypatch.setattr(pd.DataFrame, "duplicated", lambda _frame: mask)
    with pytest.raises(TypeError) as caught:
        PandasEngine().header_stats(source[["a"]])
    assert caught.value is failure


@pytest.mark.parametrize("family", ["list", "struct"])
def test_pandas_partial_dataset_stats_preserve_public_filters_revision_and_parquet_source(
    tmp_path: Path, family: str
) -> None:
    import pyarrow as pa

    value = [2**63 - 1] if family == "list" else {"n": 2**63 - 1}
    inner_missing = [None] if family == "list" else {"n": None}
    source = pd.DataFrame(
        {
            "key": pd.Series([value, value, None, inner_missing, value], dtype=object),
            "group": ["keep", "keep", "keep", "other", None],
            "value": [1.0, np.nan, np.nan, 3.0, 4.0],
        }
    )
    source.index = pd.Index([7, 2, 7, 4, 1], name="source rows")
    path = tmp_path / "nested.parquet"
    source.to_parquet(path)
    original_bytes = path.read_bytes()
    original_frame = PandasEngine().read_file(str(path), {})
    manager = SessionManager()
    view = {"filters": [], "sort": []}
    try:
        opened = manager.open_session({"kind": "file", "label": path.name, "path": str(path)}, backend="pandas")
        sid = opened["metadata"]["sessionId"]
        expected: dict[str, Any] = {
            "duplicateRows": None,
            "missingCells": 4,
            "missingRows": 3,
            "missingValuesByColumn": [
                {"column": "key", "count": 1},
                {"column": "group", "count": 1},
                {"column": "value", "count": 2},
            ],
        }
        stats = manager.get_dataset_stats(sid, 0, view)
        assert stats == {"kind": "datasetStats", "revision": 0, "stats": expected}
        assert json.loads(json.dumps(stats, allow_nan=False)) == stats
        filtered: dict[str, Any] = {
            "filters": [
                {
                    "column": "group",
                    "type": "string",
                    "valueFilter": {
                        "kind": "values",
                        "selectedValues": ["keep"],
                        "includeNulls": False,
                        "includeNaN": False,
                    },
                    "predicates": [],
                }
            ],
            "sort": [],
        }
        assert manager.get_dataset_stats(sid, 0, filtered)["stats"] == {
            "duplicateRows": None,
            "missingCells": 3,
            "missingRows": 2,
            "missingValuesByColumn": [
                {"column": "key", "count": 1},
                {"column": "group", "count": 0},
                {"column": "value", "count": 2},
            ],
        }
        filtered["filters"][0]["valueFilter"]["selectedValues"] = ["absent"]
        assert manager.get_dataset_stats(sid, 0, filtered)["stats"] == {
            "duplicateRows": 0,
            "missingCells": 0,
            "missingRows": 0,
            "missingValuesByColumn": [{"column": name, "count": 0} for name in source.columns],
        }
        assert manager.get_page(sid, 0, 0, 50, view)["page"]["rows"] == opened["page"]["rows"]
        reference = {key: opened["metadata"]["schema"][2][key] for key in ("id", "name")}
        preview = manager.preview_step(
            sid,
            0,
            {"id": "rename", "kind": "renameColumn", "params": {"column": reference, "newName": "amount"}},
            0,
            50,
        )
        applied = manager.apply_draft(sid, preview["revision"], 0, 50)
        expected["missingValuesByColumn"][2]["column"] = "amount"
        assert manager.get_dataset_stats(sid, applied["revision"], view) == {
            "kind": "datasetStats",
            "revision": applied["revision"],
            "stats": expected,
        }
        assert [row["id"] for row in applied["page"]["rows"]] == [row["id"] for row in opened["page"]["rows"]]
        with pytest.raises(EngineError, match="revision"):
            manager.get_dataset_stats(sid, 0, view)
        assert path.read_bytes() == original_bytes
        pd.testing.assert_frame_equal(PandasEngine().read_file(str(path), {}), original_frame, check_exact=True)
        assert pa.array(original_frame["key"]).equals(pa.array(source["key"]))
        pd.testing.assert_index_equal(original_frame.index, source.index)
    finally:
        manager.close_all()


def test_pandas_excel_file_session(tmp_path):
    path = tmp_path / "sample.xlsx"
    pd.DataFrame({"name": ["alpha", "beta"], "value": [1, 2]}).to_excel(path, index=False)

    manager = SessionManager()
    opened = manager.open_session({"kind": "file", "label": "sample.xlsx", "path": str(path)}, backend="pandas")

    assert opened["metadata"]["shape"] == {"rows": 2, "columns": 2}


@pytest.mark.parametrize("date_bits", [32, 64])
def test_pandas_arrow_date_parquet_profiles_filters_and_generated_sort(tmp_path: Path, date_bits: int) -> None:
    pa = pytest.importorskip("pyarrow")
    dtype = pd.ArrowDtype(pa.date32() if date_bits == 32 else pa.date64())
    source = pd.DataFrame(
        {
            "when": pd.Series(
                [date(9999, 12, 31), date(1960, 2, 29), None, date(2024, 2, 29), date(1960, 2, 29)], dtype=dtype
            ),
            "row": range(5),
        }
    )
    source.index = pd.MultiIndex.from_tuples(
        [("same", 1), ("same", 1), ("missing", 2), ("same", 1), ("same", 1)], names=["group", "id"]
    )
    before = source.copy(deep=True)
    path = tmp_path / f"dates-{date_bits}.parquet"
    source.to_parquet(path)
    original_file = path.read_bytes()
    engine = PandasEngine()
    frame = engine.read_file(str(path))
    pd.testing.assert_frame_equal(frame, source)
    schema = engine.schema(frame)
    assert schema[0]["type"] == "date"
    assert schema[0]["rawType"] == str(dtype)
    assert schema[0]["nullable"] is True
    page = engine.page(frame, 0, 5)
    assert [row["values"][0]["kind"] for row in page["rows"]] == ["date", "date", "null", "date", "date"]
    summary = engine.summaries(frame)[0]
    assert summary["type"] == "date"
    assert summary["nullCount"] == 1
    assert summary["visualization"] == {"kind": "datetime", "min": "1960-02-29", "max": "9999-12-31"}
    values, truncated = engine.column_values(frame, "when")
    assert not truncated
    selected = next(item for item in values if item["value"] == "1960-02-29")
    assert selected["count"] == 2
    assert selected["selectionValue"]["columnType"] == "date"
    assert selected["selectionValue"]["cell"]["raw"] == "1960-02-29"
    filters_and_rows = [
        (
            {
                "column": "when",
                "type": "date",
                "predicates": [],
                "valueFilter": {
                    "kind": "values",
                    "selectedValues": [selected["selectionValue"]],
                    "includeNulls": True,
                    "includeNaN": False,
                },
            },
            [2, 1, 4],
        ),
        (
            {
                "column": "when",
                "type": "date",
                "predicates": [{"kind": "predicate", "operator": "gte", "value": "2024-02-29"}],
            },
            [3, 0],
        ),
    ]
    lineage = source_lineage(schema)
    sort = {"column": "when", "direction": "asc", "nulls": "first"}
    for column_filter, expected_rows in filters_and_rows:
        model = {"filters": [column_filter], "sort": [sort]}
        expected = frame.iloc[expected_rows]
        pd.testing.assert_frame_equal(engine.apply_filter_model(frame, model), expected)
        operation = bind_step(
            validate_step(
                {
                    "id": "date-filter",
                    "kind": "filterRows",
                    "params": {
                        "filterModel": {
                            "filters": [{**column_filter, "column": lineage[0]}],
                            "sort": [{**sort, "column": lineage[0]}],
                        }
                    },
                }
            ),
            schema,
            lineage,
        )
        pd.testing.assert_frame_equal(engine.apply_transform(frame, operation), expected)
        pd.testing.assert_frame_equal(_execute_pandas_generated(engine, frame, operation), expected)

    sort = {"column": "when", "direction": "desc", "nulls": "last"}
    expected = frame.iloc[[0, 3, 1, 4, 2]]
    pd.testing.assert_frame_equal(engine.apply_filter_model(frame, {"filters": [], "sort": [sort]}), expected)
    operation = bind_step(
        validate_step({"id": "date-sort", "kind": "sortRows", "params": {"rules": [{**sort, "column": lineage[0]}]}}),
        schema,
        lineage,
    )
    pd.testing.assert_frame_equal(engine.apply_transform(frame, operation), expected)
    pd.testing.assert_frame_equal(_execute_pandas_generated(engine, frame, operation), expected)
    pd.testing.assert_frame_equal(frame, before)
    pd.testing.assert_frame_equal(source, before)
    assert path.read_bytes() == original_file


@pytest.mark.parametrize("date_bits", [32, 64])
@pytest.mark.parametrize("values", [[], [None, None]], ids=["empty", "all-missing"])
def test_pandas_arrow_date_parquet_keeps_type_without_present_values(
    tmp_path: Path, date_bits: int, values: list[None]
) -> None:
    pa = pytest.importorskip("pyarrow")
    dtype = pd.ArrowDtype(pa.date32() if date_bits == 32 else pa.date64())
    source = pd.DataFrame({"when": pd.Series(values, dtype=dtype)})
    path = tmp_path / "empty-dates.parquet"
    source.to_parquet(path)
    original_file = path.read_bytes()
    engine = PandasEngine()
    frame = engine.read_file(str(path))
    assert engine.schema(frame)[0]["type"] == "date"
    summary = engine.summaries(frame)[0]
    assert summary["type"] == "date"
    assert summary["nullCount"] == len(values)
    assert summary["visualization"] == {"kind": "datetime", "min": None, "max": None}
    assert engine.column_values(frame, "when") == ([], False)
    filtered = engine.apply_filter_model(
        frame,
        {
            "filters": [
                {"column": "when", "type": "date", "predicates": [{"kind": "predicate", "operator": "isNull"}]}
            ],
            "sort": [{"column": "when", "direction": "asc", "nulls": "first"}],
        },
    )
    pd.testing.assert_frame_equal(filtered, source)
    pd.testing.assert_frame_equal(frame, source)
    assert path.read_bytes() == original_file


def test_pandas_excel_reader_matches_the_format_dependency(monkeypatch):
    calls: list[tuple[str, str | int, str]] = []

    def read_excel(path: str, *, sheet_name: str | int, engine: str) -> pd.DataFrame:
        calls.append((path, sheet_name, engine))
        return pd.DataFrame({"value": [1]})

    monkeypatch.setattr(pd, "read_excel", read_excel)
    runtime = PandasEngine()

    runtime.read_file("default.xlsx")
    runtime.read_file("modern.xlsx", {"sheetIndex": 1})
    runtime.read_file("legacy.xls", {"sheetName": " résumé "})

    assert calls == [
        ("default.xlsx", 0, "openpyxl"),
        ("modern.xlsx", 1, "openpyxl"),
        ("legacy.xls", " résumé ", "xlrd"),
    ]


@pytest.mark.parametrize(
    ("record_ending", "line_ending"),
    [("\n", None), ("\r", "cr"), ("\r\n", "lf")],
    ids=["lf-omitted", "cr", "crlf"],
)
def test_pandas_csv_import_options(tmp_path, record_ending, line_ending):
    path = tmp_path / "latin1.csv"
    contents = (record_ending.join(["city;value", "München;7", '"Berlin\nwest";8']) + record_ending).encode("latin-1")
    path.write_bytes(contents)
    options = {"delimiter": ";", "encoding": "latin-1", "hasHeader": True, "quoteChar": '"'}
    if line_ending is not None:
        options["lineEnding"] = line_ending
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "file", "label": "latin1.csv", "path": str(path), "importOptions": options},
            backend="pandas",
        )
        assert opened["metadata"]["schema"][0]["name"] == "city"
        assert opened["metadata"]["shape"] == {"rows": 2, "columns": 2}
        assert opened["metadata"]["source"]["importOptions"] == options
        assert opened["page"]["rows"][0]["values"][0]["display"] == "München"
        assert [cell["raw"] for cell in opened["page"]["rows"][1]["values"]] == ["Berlin\nwest", 8]
    finally:
        manager.close_all()
    assert manager.sessions == {}
    assert path.read_bytes() == contents


@pytest.mark.parametrize(
    ("suffix", "delimiter", "encoding", "bom", "city", "label"),
    [
        (".csv", ";", "utf-16le", b"\xff\xfe", "München", "Café"),
        (".tsv", "\t", "utf-16be", b"\xfe\xff", "東京", "喫茶店"),
    ],
    ids=["utf-16le-csv", "utf-16be-tsv"],
)
def test_pandas_opens_bom_marked_utf16_delimited_files(
    suffix: str,
    delimiter: str,
    encoding: str,
    bom: bytes,
    city: str,
    label: str,
    tmp_path,
) -> None:
    path = tmp_path / f"utf16{suffix}"
    contents = f"city{delimiter}label\n{city}{delimiter}{label}\n"
    path.write_bytes(bom + contents.encode(encoding))

    manager = SessionManager()
    opened = manager.open_session(
        {
            "kind": "file",
            "label": path.name,
            "path": str(path),
            "importOptions": {
                "delimiter": delimiter,
                "encoding": encoding,
                "hasHeader": True,
                "quoteChar": '"',
            },
        },
        backend="pandas",
    )

    assert [column["name"] for column in opened["metadata"]["schema"]] == ["city", "label"]
    assert [cell["display"] for cell in opened["page"]["rows"][0]["values"]] == [city, label]
    manager.close_session(opened["metadata"]["sessionId"], 0)
    assert manager.sessions == {}


@pytest.mark.parametrize(
    ("record_ending", "line_ending"),
    [("\n", None), ("\r", "cr"), ("\r\n", "lf")],
    ids=["lf-omitted", "cr", "crlf"],
)
def test_pandas_reads_multibyte_delimiter_and_quote_controls(tmp_path, record_ending, line_ending):
    manager = SessionManager()
    cases = [
        (
            "unicode-delimiter.csv",
            ["city§note", 'Milan§"one§two"'],
            {"delimiter": "§"},
            ["Milan", "one§two"],
        ),
        ("unicode-quote.csv", ["city,note", "Milan,“one,two“"], {"quoteChar": "“"}, ["Milan", "one,two"]),
        (
            "unicode-multiline.csv",
            ["city§note", 'Milan§"one\n""two"""'],
            {"delimiter": "§"},
            ["Milan", 'one\n"two"'],
        ),
    ]
    try:
        for file_name, records, controls, expected in cases:
            path = tmp_path / file_name
            contents = (record_ending.join(records) + record_ending).encode("utf-8")
            path.write_bytes(contents)
            options = {**controls, "encoding": "utf-8", "hasHeader": True}
            if line_ending is not None:
                options["lineEnding"] = line_ending
            opened = manager.open_session(
                {"kind": "file", "label": path.name, "path": str(path), "importOptions": options},
                backend="pandas",
            )
            assert opened["metadata"]["source"]["importOptions"] == options
            assert [cell["display"] for cell in opened["page"]["rows"][0]["values"]] == expected
            manager.close_session(opened["metadata"]["sessionId"], 0)
            assert path.read_bytes() == contents
    finally:
        manager.close_all()
    assert manager.sessions == {}


def test_pandas_utf8_lossy_is_a_replacement_policy_not_a_codec(tmp_path):
    path = tmp_path / "damaged.csv"
    path.write_bytes(b"name,value\nsafe,1\nbroken-\xff,2\n")

    manager = SessionManager()
    opened = manager.open_session(
        {
            "kind": "file",
            "label": path.name,
            "path": str(path),
            "importOptions": {"encoding": "utf8-lossy", "hasHeader": True},
        },
        backend="pandas",
    )

    assert [row["values"][0]["display"] for row in opened["page"]["rows"]] == ["safe", "broken-�"]


def test_pandas_viewing_supports_duplicate_and_non_string_column_labels():
    engine = PandasEngine()
    labels = pd.Index(["duplicate", "duplicate", 7], dtype="object")
    frame = pd.DataFrame([[1, None, 3], [1, 2, 4]], columns=labels)
    frame = engine.ensure_row_ids(frame, "labels")

    schema = engine.schema(frame)
    assert [column["name"] for column in schema] == ["duplicate", "duplicate", "7"]
    assert [column["id"] for column in schema] == ["c:0", "c:1", "c:2"]
    summaries = engine.summaries(frame)
    assert [summary["columnId"] for summary in summaries] == ["c:0", "c:1", "c:2"]
    assert [summary["column"] for summary in summaries] == ["duplicate", "duplicate", "7"]
    assert engine.summaries(frame, [(1, "stable-second-duplicate")])[0] == summaries[1] | {
        "columnId": "stable-second-duplicate"
    }
    assert [cell["display"] for cell in engine.page(frame, 0, 1)["rows"][0]["values"]] == ["1", "NaN", "3"]
    stats = engine.header_stats(frame)
    assert stats["missingCells"] == 1
    assert stats["missingValuesByColumn"] == [
        {"column": "duplicate", "count": 0},
        {"column": "duplicate", "count": 1},
        {"column": "7", "count": 0},
    ]


def test_pandas_private_row_ids_are_fixed_width_and_keep_public_identity_bytes() -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "group": ["a"] * 5_000 + ["b"] * 5_000,
            "value": np.arange(10_000, dtype=np.int64),
        }
    )

    identified = engine.ensure_row_ids(source, "fixed-width")
    internal = engine.internal_row_id_column(identified)
    private_values = identified[internal]

    assert private_values.dtype == np.dtype("int64")
    assert private_values.memory_usage(index=False, deep=True) == len(identified) * np.dtype("int64").itemsize
    expected_tail = b'["r:fixed-width:9998","r:fixed-width:9999"]'
    page = engine.page(
        identified,
        9_998,
        2,
        column_projection=[(1, "c:source:1")],
    )
    assert page["columnIds"] == ["c:source:1"]
    assert (
        json.dumps(
            [row["id"] for row in page["rows"]],
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        == expected_tail
    )

    filtered_sorted = engine.apply_filter_model(
        identified,
        {
            "logic": "and",
            "filters": [
                {
                    "column": "value",
                    "type": "integer",
                    "predicates": [{"kind": "predicate", "operator": "gte", "value": 9_998}],
                }
            ],
            "sort": [{"column": "value", "direction": "desc", "nulls": "last"}],
        },
    )
    assert [row["id"] for row in engine.page(filtered_sorted, 0, 2)["rows"]] == [
        "r:fixed-width:9999",
        "r:fixed-width:9998",
    ]

    public_step = validate_step(
        {
            "id": "rename-value",
            "kind": "renameColumn",
            "params": {"column": source_lineage(engine.schema(identified))[1], "newName": "amount"},
        }
    )
    renamed = engine.apply_transform(
        identified,
        bind_step(public_step, engine.schema(identified), source_lineage(engine.schema(identified))),
    )
    assert [row["id"] for row in engine.page(renamed, 9_998, 2)["rows"]] == [
        "r:fixed-width:9998",
        "r:fixed-width:9999",
    ]

    source.iloc[0, 1] = -1
    assert engine.page(identified, 0, 1)["rows"][0]["values"][1]["raw"] == 0

    identified.iloc[0, identified.columns.get_loc(internal)] = -1
    with pytest.raises(EngineError, match="invalid private row identity value"):
        engine.page(identified, 0, 1)


def test_pandas_group_and_custom_code_regenerate_fixed_width_row_identity(tmp_path: Path) -> None:
    source = tmp_path / "pandas-row-generations.csv"
    source.write_text("group,value\na,1\na,2\nb,3\n", encoding="utf-8")
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": source.name, "path": str(source)},
        backend="pandas",
        page_size=10,
    )
    session_id = opened["metadata"]["sessionId"]
    source_ids = [row["id"] for row in opened["page"]["rows"]]

    grouped = manager.preview_step(
        session_id,
        0,
        {
            "id": "group-values",
            "kind": "groupBy",
            "params": {
                "keys": [{"id": "c:source:0", "name": "group"}],
                "aggregations": [
                    {
                        "column": {"id": "c:source:1", "name": "value"},
                        "operation": "sum",
                        "alias": "total",
                    }
                ],
            },
        },
        0,
        10,
    )
    assert [row["id"] for row in grouped["page"]["rows"]] == [
        f"r:{session_id}:group-values:0",
        f"r:{session_id}:group-values:1",
    ]
    assert not set(source_ids).intersection(row["id"] for row in grouped["page"]["rows"])
    draft = manager.sessions[session_id].draft_frame
    assert isinstance(draft, pd.DataFrame)
    internal = manager.sessions[session_id].engine.internal_row_id_column(draft)
    assert internal is not None
    assert draft[internal].dtype == np.dtype("int64")
    assert draft[internal].memory_usage(index=False, deep=True) == 2 * np.dtype("int64").itemsize

    discarded = manager.discard_draft(session_id, 1, 0, 10)
    custom = manager.preview_step(
        session_id,
        discarded["revision"],
        {
            "id": "replace-rows",
            "kind": "customCode",
            "params": {"code": "result = df.iloc[::-1].reset_index(drop=True)"},
        },
        0,
        10,
    )
    assert [row["id"] for row in custom["page"]["rows"]] == [
        f"r:{session_id}:replace-rows:0",
        f"r:{session_id}:replace-rows:1",
        f"r:{session_id}:replace-rows:2",
    ]
    assert not set(source_ids).intersection(row["id"] for row in custom["page"]["rows"])
    draft = manager.sessions[session_id].draft_frame
    assert isinstance(draft, pd.DataFrame)
    internal = manager.sessions[session_id].engine.internal_row_id_column(draft)
    assert internal is not None
    assert draft[internal].dtype == np.dtype("int64")

    manager.close_session(session_id, custom["revision"])
    assert manager.sessions == {}


def test_pandas_numeric_summaries_publish_lossless_wide_integer_and_decimal_extrema() -> None:
    wide_values = [
        -(10**30) + 2,
        10**30 + 3,
        10**30 + 1,
    ]
    decimal_values = [
        Decimal("-12345678901234567890.123456789012345678"),
        Decimal("98765432109876543210.987654321098765432"),
    ]
    frame = pd.DataFrame(
        {
            "wide": pd.Series(wide_values, dtype=object),
            "amount": pd.Series([*decimal_values, None], dtype=object),
        }
    )

    summaries = PandasEngine().summaries(frame)

    assert summaries[0]["numeric"]["exactMin"] == {
        "kind": "integer",
        "raw": str(min(wide_values)),
        "display": str(min(wide_values)),
        "isNull": False,
        "isNaN": False,
    }
    assert summaries[0]["numeric"]["exactMax"] == {
        "kind": "integer",
        "raw": str(max(wide_values)),
        "display": str(max(wide_values)),
        "isNull": False,
        "isNaN": False,
    }
    assert summaries[1]["numeric"]["exactMin"] == {
        "kind": "decimal",
        "raw": str(min(decimal_values)),
        "display": str(min(decimal_values)),
        "isNull": False,
        "isNaN": False,
    }
    assert summaries[1]["numeric"]["exactMax"] == {
        "kind": "decimal",
        "raw": str(max(decimal_values)),
        "display": str(max(decimal_values)),
        "isNull": False,
        "isNaN": False,
    }
    assert isinstance(summaries[0]["numeric"]["min"], float)
    assert isinstance(summaries[1]["numeric"]["max"], float)


@pytest.mark.parametrize(
    "values,approximations,has_chart,dtype",
    [
        pytest.param([10**309, None], {}, False, "object", id="positive-309"),
        pytest.param([10**400, None], {}, False, "object", id="positive-400"),
        pytest.param([-(10**400), None], {}, False, "object", id="negative-400"),
        pytest.param([-(10**400), 10**400, None], {"mean": 0.0, "sum": 0.0}, False, "object", id="opposite-400"),
        pytest.param([1, 10**400, None], {"min": 1.0}, False, "object", id="small-and-400"),
        pytest.param(
            [10**308, 10**308, None],
            {"min": 1e308, "max": 1e308, "q1": 1e308, "q3": 1e308},
            True,
            "object",
            id="finite-308-pair",
        ),
        pytest.param([], {"sum": 0.0}, True, "Int64", id="empty-integer"),
        pytest.param([None, pd.NA], {"sum": 0.0}, True, "Int64", id="missing-integer"),
    ],
)
def test_pandas_wide_profiles_keep_exact_values_when_approximations_overflow(
    monkeypatch: pytest.MonkeyPatch,
    values: list[Any],
    approximations: dict[str, float],
    has_chart: bool,
    dtype: str,
) -> None:
    import __main__

    source = pd.DataFrame({"value": pd.Series(values, dtype=dtype), "safe": range(len(values))})
    source.index = pd.Index(["same"] * len(source), name="original")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    monkeypatch.setattr(__main__, "wide_profile_source", source, raising=False)
    manager = SessionManager()
    query: dict[str, Any] = {"filters": [], "sort": []}
    try:
        opened = manager.open_session(
            {"kind": "notebookVariable", "label": "wide integers", "variableName": "wide_profile_source"},
            backend="pandas",
            page_size=10,
        )
        session_id = opened["metadata"]["sessionId"]
        column, safe = opened["metadata"]["schema"]
        assert (column["type"], column["rawType"]) == ("integer", dtype)
        response = manager.get_summary(session_id, 0, query, [column["id"]])
        summary = response["summaries"][0]
        assert summary["columnId"] == column["id"]
        present = [value for value in values if type(value) is int]
        counts = [(str(value), present.count(value)) for value in dict.fromkeys(present)]
        expected_top = [
            {"value": value, "count": count, "selectionValue": engine_base.typed_selection_value(int(value), "integer")}
            for value, count in sorted(counts, key=lambda item: -item[1])
        ]
        assert (summary["totalCount"], summary["nullCount"], summary["nanCount"]) == (
            len(values),
            len(values) - len(present),
            0,
        )
        assert summary["distinctCount"] == len(counts)
        assert summary["topValues"] == expected_top
        numeric = summary["numeric"]
        assert {key: value for key, value in numeric.items() if not key.startswith("exact")} == approximations
        exact = {"exactSum": sum(present)}
        if present:
            exact.update(exactMin=min(present), exactMax=max(present))
        assert {key for key in numeric if key.startswith("exact")} == set(exact)
        for key, value in exact.items():
            assert numeric[key] == {
                "kind": "integer",
                "raw": value if -(2**53) < value < 2**53 else str(value),
                "display": str(value),
                "isNull": False,
                "isNaN": False,
            }
        assert ("visualization" in summary) is has_chart
        if has_chart:
            assert sum(bin_["count"] for bin_ in summary["visualization"]["bins"]) == len(present)
        picker = manager.get_column_values(session_id, 0, "value", query)
        assert not picker["hasMore"]
        assert [(item["value"], item["count"]) for item in picker["values"]] == sorted(
            counts, key=lambda item: (-item[1], item[0])
        )
        assert all(item["selectionValue"]["cell"]["display"] == item["value"] for item in picker["values"])
        json.dumps([response, picker], allow_nan=False)
        assert manager.get_summary(session_id, 0, query, [safe["id"]])["summaries"][0]["totalCount"] == len(values)
        assert manager.get_page(session_id, 0, 0, 10, query)["page"] == opened["page"]
        manager.close_session(session_id, 0)
        assert manager.sessions == {}
    finally:
        manager.close_all()
    pd.testing.assert_frame_equal(source, before, check_exact=True)
    assert source.attrs == before.attrs
    assert __main__.wide_profile_source is source


def test_pandas_decimal_summaries_keep_native_aggregate_precision_before_approximation() -> None:
    values = [Decimal("1e30"), Decimal("1"), Decimal("-1e30")]

    numeric = PandasEngine().summaries(pd.DataFrame({"value": pd.Series(values, dtype=object)}))[0]["numeric"]

    assert numeric["mean"] == pytest.approx(1 / 3)
    assert numeric["median"] == 1.0
    assert numeric["std"] == pytest.approx(1e30)
    assert numeric["exactMin"]["raw"] == "-1E+30"
    assert numeric["exactMax"]["raw"] == "1E+30"


def test_pandas_decimal_summaries_omit_non_finite_exact_pairs_and_survive_decimal_overflow() -> None:
    frame = pd.DataFrame(
        {
            "positive": pd.Series([Decimal("1"), Decimal("Infinity")], dtype=object),
            "negative": pd.Series([Decimal("-Infinity"), Decimal("1")], dtype=object),
            "mixed": pd.Series([Decimal("-Infinity"), Decimal("1"), Decimal("Infinity")], dtype=object),
            "float_overflow": pd.Series([Decimal("-1e309"), Decimal("1e309")], dtype=object),
            "decimal_overflow": pd.Series(
                [Decimal(f"9e{MAX_EMAX}"), Decimal(f"9e{MAX_EMAX}")],
                dtype=object,
            ),
        }
    )

    summaries = {summary["column"]: summary for summary in PandasEngine().summaries(frame)}

    assert summaries["positive"]["numeric"] == {"min": 1.0}
    assert summaries["negative"]["numeric"] == {"max": 1.0}
    assert summaries["mixed"]["numeric"] == {"median": 1.0}
    for column in ("positive", "negative", "mixed"):
        assert "exactMin" not in summaries[column]["numeric"]
        assert "exactMax" not in summaries[column]["numeric"]
    assert summaries["positive"]["visualization"] == {
        "kind": "numeric",
        "bins": [{"min": 1.0, "max": 1.0, "count": 1}],
    }
    assert summaries["mixed"]["visualization"] == {
        "kind": "numeric",
        "bins": [{"min": 1.0, "max": 1.0, "count": 1}],
    }

    assert summaries["float_overflow"]["numeric"]["mean"] == 0.0
    assert summaries["float_overflow"]["numeric"]["median"] == 0.0
    assert summaries["float_overflow"]["numeric"]["exactMin"]["raw"] == "-1E+309"
    assert summaries["float_overflow"]["numeric"]["exactMax"]["raw"] == "1E+309"
    decimal_overflow = summaries["decimal_overflow"]["numeric"]
    assert set(decimal_overflow) == {"exactMin", "exactMax"}
    assert decimal_overflow["exactMin"]["raw"] == f"9E+{MAX_EMAX}"
    assert decimal_overflow["exactMax"]["raw"] == f"9E+{MAX_EMAX}"


@pytest.mark.parametrize(
    ("labels", "display_name"),
    [
        (["duplicate", "duplicate"], "duplicate"),
        ([7, "7"], "7"),
    ],
)
def test_pandas_name_addressed_view_queries_fail_closed_for_ambiguous_display_names(
    labels: list[object], display_name: str
) -> None:
    engine = PandasEngine()
    frame = engine.ensure_row_ids(
        pd.DataFrame([[1, 100], [2, 200]], columns=pd.Index(labels, dtype="object")),
        "ambiguous",
    )
    message = rf"Pandas view .* column {display_name!r} is ambiguous because 2 dataframe columns share"

    with pytest.raises(AmbiguousViewColumnError, match=message):
        engine.apply_filter_model(
            frame,
            {
                "filters": [
                    {
                        "column": display_name,
                        "type": "integer",
                        "predicates": [{"kind": "predicate", "operator": "gt", "value": 50}],
                    }
                ],
                "sort": [],
            },
        )

    with pytest.raises(AmbiguousViewColumnError, match=message):
        engine.apply_filter_model(
            frame,
            {
                "filters": [],
                "sort": [{"column": display_name, "direction": "asc", "nulls": "last"}],
            },
        )

    with pytest.raises(AmbiguousViewColumnError, match=message):
        engine.column_values(frame, display_name)


def test_pandas_page_projection_addresses_duplicate_columns_by_position() -> None:
    engine = PandasEngine()
    frame = pd.DataFrame([[1, 2, 3]], columns=pd.Index(["duplicate", "duplicate", 7], dtype="object"))
    frame = engine.ensure_row_ids(frame, "projected-duplicates")

    page = engine.page(
        frame,
        0,
        1,
        total_rows=1,
        column_projection=[(1, "stable:second-duplicate"), (2, "stable:integer-label")],
    )

    assert page["columnIds"] == ["stable:second-duplicate", "stable:integer-label"]
    assert [cell["display"] for cell in page["rows"][0]["values"]] == ["2", "3"]


def test_pandas_summaries_separate_nan_from_other_missing_values():
    frame = pd.DataFrame(
        {
            "float": pd.Series([1.0, float("nan")], dtype="float64"),
            "object": pd.Series([None, float("nan")], dtype="object"),
            "nullable": pd.Series([1.0, pd.NA], dtype="Float64"),
            "datetime": pd.Series([pd.Timestamp("2026-01-01"), pd.NaT]),
        }
    )

    summaries = {summary["column"]: summary for summary in PandasEngine().summaries(frame)}

    assert (summaries["float"]["nullCount"], summaries["float"]["nanCount"]) == (0, 1)
    # Without other values Pandas cannot tell NaN from missing, and only float columns hold NaN values.
    assert (summaries["object"]["nullCount"], summaries["object"]["nanCount"]) == (2, 0)
    assert (summaries["nullable"]["nullCount"], summaries["nullable"]["nanCount"]) == (1, 0)
    assert (summaries["datetime"]["nullCount"], summaries["datetime"]["nanCount"]) == (1, 0)


@pytest.mark.parametrize("storage", ["python", "pyarrow"])
@pytest.mark.parametrize("missing_kind", ["null", "nan"])
def test_pandas_string_profiles_count_native_missing_sentinels_without_boxing(
    monkeypatch: pytest.MonkeyPatch, storage: str, missing_kind: str
) -> None:
    missing_value = pd.NA if missing_kind == "null" else np.nan
    try:
        dtype = pd.StringDtype(storage=storage, na_value=missing_value)
    except TypeError:
        if missing_kind == "nan":
            pytest.skip("This Pandas version does not support a NaN StringDtype sentinel")
        dtype = pd.StringDtype(storage=storage)
    source = pd.DataFrame({"value": pd.Series(["", "nan", "None", "abc", None, pd.NA, np.nan], dtype=dtype)})
    before = source.copy(deep=True)
    engine = PandasEngine()
    expected = engine.summaries(source)
    # The str dtype marks missing text with NaN, which is still missing text.
    assert (expected[0]["nullCount"], expected[0]["nanCount"]) == (3, 0)

    def reject_scalar_mask(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("StringDtype profile counts must use their native missing mask")

    from openwrangler_runtime.engines import _pandas_engine_primitives

    monkeypatch.setattr(_pandas_engine_primitives, "_scalar_mask", reject_scalar_mask)
    assert engine.summaries(source) == expected
    assert engine.missing_count(source, 0) == 3
    empty = engine.summaries(source.iloc[:0])[0]
    assert (empty["nullCount"], empty["nanCount"]) == (0, 0)
    pd.testing.assert_frame_equal(source, before)


@pytest.mark.parametrize("scalar_owner", ["_scalar_mask", "_pandas_numeric_key_value"])
def test_pandas_object_string_profiles_avoid_scalar_fallbacks(
    monkeypatch: pytest.MonkeyPatch, scalar_owner: str
) -> None:
    source = pd.DataFrame({"value": pd.Series(["abc", "abc", "", "nan", "é", "😀"], dtype=object)})
    source.index = pd.Index([4, 4, 2, 1, 1, 0], name="retained")
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    engine = PandasEngine()
    expected = engine.summaries(source)
    summary = expected[0]
    assert (summary["totalCount"], summary["nullCount"], summary["nanCount"], summary["distinctCount"]) == (6, 0, 0, 5)
    assert summary["text"] == {"emptyCount": 1, "minLength": 0, "maxLength": 3, "meanLength": 11 / 6}
    assert summary["topValues"] == [
        {"value": value, "count": count, "selectionValue": engine_base.typed_selection_value(value, "string")}
        for value, count in [("abc", 2), ("", 1), ("nan", 1), ("é", 1), ("😀", 1)]
    ]

    def reject_scalar_fallback(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("Nonmissing object strings must not enter per-value missing or numeric-key helpers")

    from openwrangler_runtime.engines import _pandas_engine_primitives

    monkeypatch.setattr(_pandas_engine_primitives, scalar_owner, reject_scalar_fallback)
    assert engine.summaries(source) == expected
    assert engine.missing_count(source, 0) == 0
    from openwrangler_runtime.engines._generated_script import GeneratedScript
    from openwrangler_runtime.engines._pandas_generated_code import _add_numeric_key_helper

    helpers: dict[str, Any] = {"np": np, "pd": pd}
    script = GeneratedScript()
    _add_numeric_key_helper(script)
    exec("\n".join([*script.imports, *(line for lines in script.helpers.values() for line in lines)]), helpers)
    helpers["numeric_key_value"] = reject_scalar_fallback
    series = source["value"]
    assert helpers["numeric_key"](series) is series
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    operation = bind_step(
        {"id": "mark", "kind": "markDuplicates", "params": {"columns": lineage, "newColumn": "duplicate"}},
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    marked = source.assign(duplicate=[True, True, False, False, False, False])
    for actual in [engine.apply_transform(source, operation), namespace["clean_data"](source)]:
        pd.testing.assert_frame_equal(actual, marked)
    pd.testing.assert_frame_equal(source, before)
    assert source.attrs == before.attrs


@pytest.mark.parametrize(
    ("outlier", "expected_missing"),
    [
        (None, (1, 0)),
        (pd.NA, (1, 0)),
        (pd.NaT, (1, 0)),
        (np.datetime64("NaT", "ns"), (1, 0)),
        # Only float columns hold NaN values, so NaN beside text is missing.
        (np.nan, (1, 0)),
        (Decimal("NaN"), (1, 0)),
        (Decimal("sNaN"), (1, 0)),
        (np.uint64(2**63 + 1), (0, 0)),
        (np.float32(0.5), (0, 0)),
    ],
)
def test_pandas_object_string_fast_path_does_not_skip_late_outliers(
    outlier: Any, expected_missing: tuple[int, int]
) -> None:
    series = pd.Series(["ordinary"] * 4096 + [outlier], dtype=object)
    before = series.copy(deep=True)
    assert pandas_engine_module._missing_value_counts(series) == expected_missing
    expected = pandas_engine_module._pandas_numeric_key_value(outlier)
    from openwrangler_runtime.engines._generated_script import GeneratedScript
    from openwrangler_runtime.engines._pandas_generated_code import _add_numeric_key_helper

    namespace: dict[str, Any] = {"np": np, "pd": pd}
    script = GeneratedScript()
    _add_numeric_key_helper(script)
    exec("\n".join([*script.imports, *(line for lines in script.helpers.values() for line in lines)]), namespace)
    for keys in [pandas_engine_module._pandas_numeric_key(series), namespace["numeric_key"](series)]:
        assert keys.iloc[:-1].eq("ordinary").all()
        actual = keys.iloc[-1]
        if expected is outlier:
            assert actual is outlier
        else:
            assert type(actual) is type(expected) and actual == expected
    assert series.dtype == before.dtype
    pd.testing.assert_index_equal(series.index, before.index)
    assert all(actual is original for actual, original in zip(series.array, before.array, strict=True))


@pytest.mark.parametrize("use_inf_as_na", [False, True])
@pytest.mark.filterwarnings("ignore:use_inf_as_na option is deprecated:FutureWarning")
def test_pandas_native_missing_counts_agree_with_filter_and_fill(use_inf_as_na: bool) -> None:
    try:
        pd.get_option("mode.use_inf_as_na")
    except pd.errors.OptionError:
        if use_inf_as_na:
            pytest.skip("This Pandas version has removed the infinity-as-missing option")
        options = nullcontext()
    else:
        options = pd.option_context("mode.use_inf_as_na", use_inf_as_na)
    source = pd.DataFrame(
        {
            "value": [0.0, np.nan, np.inf, -np.inf],
            "overlap": [np.nan, np.nan, 1.0, 2.0],
            "datetime": pd.Series(
                [pd.NaT, pd.Timestamp("2026-01-01"), pd.Timestamp("2026-01-02"), pd.Timestamp("2026-01-03")]
            ),
            "nullable": pd.Series([1, None, 2, 3], dtype="Int64"),
        }
    )
    source.index = pd.Index([4, 4, 2, 1], name="source")
    index = source.index
    source.attrs["origin"] = "retained"
    before = source.copy(deep=True)
    engine = PandasEngine()
    with options:
        summaries = engine.summaries(source)
        assert [(item["nullCount"], item["nanCount"]) for item in summaries] == [(0, 1), (0, 2), (1, 0), (1, 0)]
        assert [engine.missing_count(source, position) for position in range(4)] == [1, 2, 1, 1]
        expected_stats: dict[str, Any] = {
            "missingCells": 5,
            "missingRows": 2,
            "duplicateRows": 0,
            "missingValuesByColumn": [
                {"column": name, "count": count} for name, count in zip(source.columns, [1, 2, 1, 1], strict=True)
            ],
        }
        assert engine.header_stats(source) == expected_stats
        duplicate_names = source.copy()
        duplicate_names.columns = ["value", "value", "datetime", "nullable"]
        expected_stats["missingValuesByColumn"][1]["column"] = "value"
        assert engine.header_stats(duplicate_names) == expected_stats
        for empty in (source.iloc[:0], source.iloc[:, :0]):
            assert engine.header_stats(empty) == {
                "missingCells": 0,
                "missingRows": 0,
                "duplicateRows": 0,
                "missingValuesByColumn": [{"column": name, "count": 0} for name in empty.columns],
            }
        model = {
            "filters": [
                {"column": "value", "type": "float", "predicates": [{"kind": "predicate", "operator": "isNaN"}]}
            ],
            "sort": [],
        }
        pd.testing.assert_frame_equal(engine.apply_filter_model(source, model), source.iloc[[1]])
        fill = {
            "id": "fill",
            "kind": "fillMissingValues",
            "params": {
                "column": {"id": "c:source:0", "name": "value", "position": 0},
                "replacement": {"kind": "float", "value": "7"},
            },
        }
        namespace: dict[str, Any] = {}
        exec(engine.compile_plan([fill]), namespace)
        expected = source.copy()
        expected.iloc[1, 0] = 7.0
        for result in (engine.apply_transform(source, fill), namespace["clean_data"](source)):
            pd.testing.assert_frame_equal(result, expected)
            assert engine.missing_count(result, 0) == 0
    pd.testing.assert_frame_equal(source, before)
    assert source.index is index
    assert source.attrs == before.attrs


def test_pandas_primitive_missing_counts_do_not_box_values(monkeypatch: pytest.MonkeyPatch):
    def fail_scalar_fallback(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("primitive dtypes must not use the scalar missing-value fallback")

    frame = pd.DataFrame(
        {
            "integer": pd.Series([1, 2], dtype="int64"),
            "unsigned": pd.Series([1, 2], dtype="uint64"),
            "boolean": pd.Series([True, False], dtype="bool"),
            "float": pd.Series([1.0, float("nan")], dtype="float64"),
            "datetime": pd.Series([pd.Timestamp("2026-01-01"), pd.NaT]),
            "duration": pd.Series([pd.Timedelta(days=1), pd.NaT]),
        }
    )

    summaries = {summary["column"]: summary for summary in PandasEngine().summaries(frame)}

    assert (summaries["integer"]["nullCount"], summaries["integer"]["nanCount"]) == (0, 0)
    assert (summaries["unsigned"]["nullCount"], summaries["unsigned"]["nanCount"]) == (0, 0)
    assert (summaries["boolean"]["nullCount"], summaries["boolean"]["nanCount"]) == (0, 0)
    assert (summaries["float"]["nullCount"], summaries["float"]["nanCount"]) == (0, 1)
    assert (summaries["datetime"]["nullCount"], summaries["datetime"]["nanCount"]) == (1, 0)
    assert (summaries["duration"]["nullCount"], summaries["duration"]["nanCount"]) == (1, 0)

    from openwrangler_runtime.engines import _pandas_engine_primitives

    monkeypatch.setattr(_pandas_engine_primitives, "_is_null_value", lambda _value: fail_scalar_fallback())
    monkeypatch.setattr(_pandas_engine_primitives, "_is_nan_value", lambda _value: fail_scalar_fallback())
    for position, column in enumerate(frame.columns):
        series = frame.iloc[:, position]
        expected_null = [False, column in {"datetime", "duration"}]
        expected_nan = [False, column == "float"]
        assert pandas_engine_module._missing_value_counts(series) == (sum(expected_null), sum(expected_nan))
        assert pandas_engine_module._null_mask(series).tolist() == expected_null
        assert pandas_engine_module._nan_mask(series).tolist() == expected_nan
    dtypes = ["i1", "i2", "i4", "u1", "u2", "u4", ">i4", "f2", "f4", ">f8", "longdouble", "m8[ns]"]
    if tuple(int(part) for part in pd.__version__.split(".")[:2]) < (3, 1):
        dtypes.append("m8[2ns]")
    for dtype in dtypes:
        kind = np.dtype(dtype).kind
        values = np.array([0, 1, np.nan, np.inf, -np.inf] if kind == "f" else [0, 1, 2, 3, 4], dtype=dtype)
        if kind == "m":
            values = np.array([0, 1, "NaT", 3, 4], dtype=dtype)
        series = pd.Series(values, index=pd.Index([4, 4, 2, 1, 1], name="source"), name="value")
        before = series.copy(deep=True)
        for candidate in [series, series.iloc[:0]]:
            nulls = pandas_engine_module._null_mask(candidate)
            nans = pandas_engine_module._nan_mask(candidate)
            assert nulls.tolist() == ([False, False, kind == "m", False, False] if len(candidate) else [])
            assert nans.tolist() == ([False, False, kind == "f", False, False] if len(candidate) else [])
            assert nulls.index is candidate.index
            assert nans.index is candidate.index
            assert pandas_engine_module._missing_value_counts(candidate) == (int(nulls.sum()), int(nans.sum()))
        pd.testing.assert_series_equal(series, before)


@pytest.mark.parametrize(
    "dtype",
    [
        "Int8",
        "Int16",
        "Int32",
        "Int64",
        "UInt8",
        "UInt16",
        "UInt32",
        "UInt64",
        "boolean",
        *[
            pd.StringDtype(storage=storage, na_value=missing)
            for storage in ("python", "pyarrow")
            for missing in (pd.NA, np.nan)
        ],
    ],
)
def test_pandas_nullable_missing_masks_do_not_box_values(monkeypatch: pytest.MonkeyPatch, dtype: Any) -> None:
    strings = isinstance(dtype, pd.StringDtype)
    values = ["alpha", None, "", None] if strings else [0, None, 1, None]
    source = pd.Series(values, dtype=dtype, name="value")
    source.index = pd.MultiIndex.from_tuples(
        [("same", 1), ("same", 1), ("other", 2), ("other", 2)], names=["group", "row"]
    )
    before = source.copy(deep=True)

    def reject_boxing(_array: Any) -> Any:
        raise AssertionError("Nullable missing masks must not iterate over Python values")

    for candidate, missing in [
        (source, [False, True, False, True]),
        (source.iloc[:0], []),
        (source.iloc[[1, 3]], [True, True]),
    ]:
        # The str dtype marks missing text with NaN, which is still missing text.
        expected_null = pd.Series(missing, index=candidate.index, dtype=bool)
        expected_nan = pd.Series(False, index=candidate.index, dtype=bool)
        with monkeypatch.context() as context:
            context.setattr(type(candidate.array), "__iter__", reject_boxing)
            nulls = pandas_engine_module._null_mask(candidate)
            nans = pandas_engine_module._nan_mask(candidate)
            float_nans = pandas_engine_module._pandas_float_nan_mask(candidate)
            counts = pandas_engine_module._missing_value_counts(candidate)
        pd.testing.assert_series_equal(nulls, expected_null)
        pd.testing.assert_series_equal(nans, expected_nan)
        pd.testing.assert_series_equal(float_nans, expected_nan)
        assert nulls.index is nans.index is candidate.index
        assert counts == (int(expected_null.sum()), int(expected_nan.sum()))
    stats = PandasEngine().header_stats(source.to_frame())
    assert (stats["missingCells"], stats["missingRows"]) == (2, 2)
    assert stats["missingValuesByColumn"] == [{"column": "value", "count": 2}]
    pd.testing.assert_series_equal(source, before)


def test_pandas_nullable_missing_masks_preserve_custom_arrays_and_present_nan() -> None:
    pa = pytest.importorskip("pyarrow")

    class CustomIntegerArray(pd.arrays.IntegerArray):
        def isna(self) -> Any:
            raise AssertionError("Custom extension missing semantics must retain scalar classification")

    class CustomStringArray(pd.arrays.StringArray):
        def isna(self) -> Any:
            raise AssertionError("Custom extension missing semantics must retain scalar classification")

    cases = [
        (CustomIntegerArray(np.array([1, 2]), np.array([False, True])), [False, False]),
        (CustomStringArray(np.array(["present", pd.NA], dtype=object)), [False, False]),
        (pd.arrays.FloatingArray(np.array([np.nan, 1.0]), np.array([False, True])), [True, False]),
        (pd.arrays.ArrowExtensionArray(pa.array([float("nan"), None])), [True, False]),
    ]
    for array, expected_nan in cases:
        source = pd.Series(array, index=pd.Index(["same", "same"], name="source"), name="value")
        assert type(source.array) is type(array)
        pd.testing.assert_series_equal(
            pandas_engine_module._null_mask(source), pd.Series([False, True], index=source.index)
        )
        pd.testing.assert_series_equal(
            pandas_engine_module._nan_mask(source), pd.Series(expected_nan, index=source.index)
        )


def test_pandas_missing_classification_preserves_subclass_overrides() -> None:
    class CustomSeries(pd.Series):
        @property
        def _constructor(self) -> Any:
            return CustomSeries

        def isna(self) -> Any:
            return pd.Series(True, index=self.index)

    series = CustomSeries([0.0, np.nan, np.inf], index=pd.Index([4, 4, 2], name="source"))
    assert pandas_engine_module._missing_value_counts(series) == (0, 3)
    assert pandas_engine_module._null_mask(series).tolist() == [False, False, False]
    assert pandas_engine_module._nan_mask(series).tolist() == [False, True, False]
    for dtype in [
        "Int64",
        "boolean",
        pd.StringDtype(storage="python"),
        pd.StringDtype(storage="pyarrow", na_value=np.nan),
    ]:
        nullable = CustomSeries(pd.Series([1, None, 0], dtype=dtype))
        missing_is_nan = isinstance(dtype, pd.StringDtype) and dtype.na_value is np.nan
        assert pandas_engine_module._null_mask(nullable).tolist() == [False, not missing_is_nan, False]
        assert pandas_engine_module._nan_mask(nullable).tolist() == [False, missing_is_nan, False]

    class CustomObjectSeries(pd.Series):
        @property
        def array(self) -> Any:
            return pd.array([None] * len(self), dtype=object)

    objects = CustomObjectSeries(["ordinary", "text"], dtype=object)
    assert pandas_engine_module._missing_value_counts(objects) == (2, 0)

    class CustomFrame(pd.DataFrame):
        _constructor_sliced: Any = CustomSeries

        @property
        def _constructor(self) -> Any:
            return CustomFrame

        def isna(self) -> Any:
            return pd.DataFrame(False, index=self.index, columns=self.columns)

    source = CustomFrame({"value": [1.0, 2.0]})
    before = source.copy(deep=True)
    engine = PandasEngine()
    for frame in (source, engine.ensure_row_ids(source, "subclass")):
        assert engine.header_stats(frame) == {
            "missingCells": 2,
            "missingRows": 0,
            "duplicateRows": 0,
            "missingValuesByColumn": [{"column": "value", "count": 2}],
        }
    pd.testing.assert_frame_equal(source, before)


def test_pandas_object_text_value_choices_match_string_columns() -> None:
    texts = ["v1", np.str_("V1"), None, "v10", np.nan, "v1", "\u0130", pd.NA, "i", "v2", "v2", ""]
    objects = pd.DataFrame({"text": pd.Series(texts, dtype=object)})
    strings = objects.astype("string")
    engine = PandasEngine()
    for search in (None, "v1", "V", "i", "2"):
        assert engine.column_values(objects, "text", search, 3) == engine.column_values(strings, "text", search, 3)


@pytest.mark.parametrize("dtype", [None, "object", "string[python]", "string[pyarrow]", "category"])
def test_pandas_text_summaries_count_repeated_and_missing_values(dtype: str | None) -> None:
    values = ["abc", None, "", "abc", "é", "abc", "😀x", float("nan"), "", *(f"v{index}" for index in range(8))]
    series = pd.Series(values, dtype=dtype)
    if dtype == "category":
        series = series.cat.add_categories(["unused"])

    summary = PandasEngine().summaries(pd.DataFrame({"text": series}))[0]

    present = [value for value in values if isinstance(value, str)]
    assert summary["text"] == {
        "emptyCount": 2,
        "minLength": 0,
        "maxLength": 3,
        "meanLength": sum(map(len, present)) / len(present),
    }
    shown = summary["visualization"]["categories"]
    assert summary["visualization"]["otherCount"] == len(present) - sum(category["count"] for category in shown)


def test_pandas_text_summaries_are_exact_for_unicode_empty_all_null_and_mixed_display_values():
    frame = pd.DataFrame(
        {
            "text": pd.Series([None, "", "A", "é", "e\u0301", "😀"], dtype="string"),
            "all_null": pd.Series([None, None, None, None, None, None], dtype="string"),
            "mixed_display": pd.Series([b"\x00", "x", None, None, None, None], dtype="object"),
            "numeric_category": pd.Series(pd.Categorical([1, 200, None, None, None, None])),
            "all_null_category": pd.Series(pd.Categorical([None] * 6, categories=[1, 200])),
            "bytes_category": pd.Series(pd.Categorical([b"\xff", b"\x00", None, None, None, None])),
        }
    )

    summaries = {summary["column"]: summary for summary in PandasEngine().summaries(frame)}

    assert summaries["text"]["text"] == {
        "emptyCount": 1,
        "minLength": 0,
        "maxLength": 2,
        "meanLength": 1.0,
    }
    assert summaries["all_null"]["text"] == {"emptyCount": 0}
    assert summaries["mixed_display"]["type"] == "string"
    assert summaries["mixed_display"]["text"] == {
        "emptyCount": 0,
        "minLength": 1,
        "maxLength": 4,
        "meanLength": 2.5,
    }
    assert summaries["numeric_category"]["type"] == "string"
    assert summaries["numeric_category"]["text"] == {
        "emptyCount": 0,
        "minLength": 1,
        "maxLength": 3,
        "meanLength": 2.0,
    }
    assert summaries["all_null_category"]["text"] == {"emptyCount": 0}
    assert summaries["bytes_category"]["type"] == "string"
    assert summaries["bytes_category"]["text"] == {
        "emptyCount": 0,
        "minLength": 4,
        "maxLength": 4,
        "meanLength": 4.0,
    }


def test_pandas_mixed_display_text_summary_streams_without_changing_profile_bytes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def reject_python_reduction(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("Mixed-display text profiles must reduce lengths while values stream.")

    monkeypatch.setattr(pd.Series, "tolist", reject_python_reduction)
    monkeypatch.setattr(pd.Series, "to_list", reject_python_reduction)
    monkeypatch.setattr(pandas_engine_module, "sum", reject_python_reduction, raising=False)
    monkeypatch.setattr(pandas_engine_module, "min", reject_python_reduction, raising=False)
    monkeypatch.setattr(pandas_engine_module, "max", reject_python_reduction, raising=False)
    frame = pd.DataFrame(
        {
            "category": pd.Series(pd.Categorical([None, 1, 200, 1, 200, 1], categories=[1, 200])),
            "object": pd.Series([b"\x00", "x", None, float("nan"), b"\x00", b"\x00"], dtype="object"),
        }
    )

    summaries = PandasEngine().summaries(frame, [(0, "c:category"), (1, "c:object")])
    encoded = json.dumps(summaries, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()

    expected = json.loads(
        b'[{"columnId":"c:category","column":"category","type":"string","rawType":"category",'
        b'"totalCount":6,"nullCount":1,"nanCount":0,"distinctCount":2,"topValues":'
        b'[{"value":"1","count":3},{"value":"200","count":2}],"text":'
        b'{"emptyCount":0,"minLength":1,"maxLength":3,"meanLength":1.8},"visualization":'
        b'{"kind":"categorical","categories":[{"value":"1","count":3},{"value":"200","count":2}],'
        b'"otherCount":0}},{"columnId":"c:object","column":"object","type":"string",'
        b'"rawType":"object","totalCount":6,"nullCount":2,"nanCount":0,"distinctCount":2,"topValues":'
        b'[{"value":"AA==","count":3},{"value":"x","count":1}],"text":'
        b'{"emptyCount":0,"minLength":1,"maxLength":4,"meanLength":3.25},"visualization":'
        b'{"kind":"categorical","categories":[{"value":"AA==","count":3},'
        b'{"value":"x","count":1}],"otherCount":0}}]'
    )

    for summary, scalars in zip(expected, ([1, 200], [b"\x00", "x"]), strict=True):
        for item, scalar in zip(summary["topValues"], scalars, strict=True):
            item["selectionValue"] = engine_base.typed_selection_value(scalar, "string")
        for item, scalar in zip(summary["visualization"]["categories"], scalars, strict=True):
            item["selectionValue"] = engine_base.typed_selection_value(scalar, "string")
    assert encoded == json.dumps(expected, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def test_pandas_summary_omits_non_finite_statistics_but_keeps_finite_histogram_values():
    summary = PandasEngine().summaries(pd.DataFrame({"value": [1.0, float("inf")]}))[0]

    assert summary["numeric"] == {"min": 1.0}
    assert summary["visualization"] == {"kind": "numeric", "bins": [{"min": 1.0, "max": 1.0, "count": 1}]}


def test_pandas_numeric_histogram_is_exact_for_a_large_filtered_view():
    engine = PandasEngine()
    source = pd.DataFrame({"value": [-1.0] * 500 + [float(value) for value in range(5_000)] + [1_000_000.0]})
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
    assert [bin_["max"] - bin_["min"] for bin_ in bins] == pytest.approx([bins[0]["max"] - bins[0]["min"]] * len(bins))


def test_pandas_eager_numeric_histogram_preserves_boundary_and_rounded_edge_assignment() -> None:
    adjacent_extremes = [1e308]
    for _index in range(24):
        adjacent_extremes.append(float(np.nextafter(adjacent_extremes[-1], float("inf"))))

    for values in ([float(value) for value in range(21)], adjacent_extremes):
        summary = PandasEngine().summaries(pd.DataFrame({"value": values}))[0]

        assert summary["visualization"] == engine_base.numeric_visualization(values)


def test_pandas_eager_numeric_summaries_never_materialize_python_value_lists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def reject_list_materialization(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("Eager Pandas numeric summaries must remain in native arrays.")

    monkeypatch.setattr(pd.Series, "tolist", reject_list_materialization)
    monkeypatch.setattr(engine_base, "numeric_visualization", reject_list_materialization)
    monkeypatch.setattr(pandas_engine_module, "numeric_visualization", reject_list_materialization, raising=False)
    integer_values = pd.Series([None, *[value % 101 for value in range(4_096)]], dtype="Int64")
    floating_values = pd.Series(
        [None, float("nan"), float("-inf"), float("inf"), *[float(value % 101) for value in range(4_093)]],
        dtype=object,
    )

    summaries = {
        summary["column"]: summary
        for summary in PandasEngine().summaries(pd.DataFrame({"integer": integer_values, "floating": floating_values}))
    }

    integer = summaries["integer"]
    assert (integer["totalCount"], integer["nullCount"], integer["nanCount"]) == (4_097, 1, 0)
    assert integer["distinctCount"] == 101
    assert integer["topValues"][0] == {
        "value": "0",
        "count": 41,
        "selectionValue": engine_base.typed_selection_value(0, "integer"),
    }
    assert integer["numeric"]["exactMin"]["display"] == "0"
    assert integer["numeric"]["exactMax"]["display"] == "100"
    assert len(integer["visualization"]["bins"]) == 20
    assert sum(bin_["count"] for bin_ in integer["visualization"]["bins"]) == 4_096
    floating = summaries["floating"]
    assert (floating["totalCount"], floating["nullCount"], floating["nanCount"]) == (4_097, 1, 1)
    assert floating["topValues"][0] == {
        "value": "0.0",
        "count": 41,
        "selectionValue": engine_base.typed_selection_value(0.0, "float"),
    }
    assert sum(bin_["count"] for bin_ in floating["visualization"]["bins"]) == 4_093


def test_pandas_eager_boolean_summaries_reuse_native_counts_without_materializing_lists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def reject_list_materialization(*_args: Any, **_kwargs: Any) -> None:
        raise AssertionError("Eager Pandas boolean summaries must reuse native value counts.")

    monkeypatch.setattr(pd.Series, "tolist", reject_list_materialization)
    monkeypatch.setattr(pd.Series, "to_list", reject_list_materialization)
    monkeypatch.setattr(engine_base, "boolean_visualization", reject_list_materialization)
    monkeypatch.setattr(pandas_engine_module, "boolean_visualization", reject_list_materialization, raising=False)
    frame = pd.DataFrame(
        {
            "native": pd.Series([True, False, True, True, False, True], dtype="bool"),
            "nullable": pd.Series([True, False, True, pd.NA, True, pd.NA], dtype="boolean"),
            "object": pd.Series([True, False, None, float("nan"), True, pd.NA], dtype="object"),
            "all_null": pd.Series([pd.NA] * 6, dtype="boolean"),
        }
    )

    summaries = {summary["column"]: summary for summary in PandasEngine().summaries(frame)}

    expected = {
        "native": (0, 0, 2, {"kind": "boolean", "trueCount": 4, "falseCount": 2}),
        "nullable": (2, 0, 2, {"kind": "boolean", "trueCount": 3, "falseCount": 1}),
        "object": (3, 0, 2, {"kind": "boolean", "trueCount": 2, "falseCount": 1}),
        "all_null": (6, 0, 0, {"kind": "boolean", "trueCount": 0, "falseCount": 0}),
    }
    for column, (null_count, nan_count, distinct_count, visualization) in expected.items():
        summary = summaries[column]
        assert summary["type"] == "boolean"
        assert summary["totalCount"] == 6
        assert summary["nullCount"] == null_count
        assert summary["nanCount"] == nan_count
        assert summary["distinctCount"] == distinct_count
        assert {item["value"]: item["count"] for item in summary["topValues"]} == {
            str(value): count
            for value, count in ((True, visualization["trueCount"]), (False, visualization["falseCount"]))
            if count
        }
        assert summary["visualization"] == visualization


def test_pandas_custom_code_cannot_mutate_nested_source_objects():
    source = pd.DataFrame({"nested": [[1], [2]], "value": [1, 2]})
    engine = PandasEngine()
    frame = engine.ensure_row_ids(source, "nested-source")
    step = {
        "id": "custom",
        "kind": "customCode",
        "params": {"code": "df.iloc[0, 0].append(99)\nresult = df"},
    }

    transformed = engine.apply_transform(frame, step)
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([step]), namespace, namespace)
    generated = namespace["clean_data"](frame)

    assert source["nested"].tolist() == [[1], [2]]
    assert frame["nested"].tolist() == [[1], [2]]
    assert transformed["nested"].tolist() == [[1, 99], [2]]
    assert generated["nested"].tolist() == [[1, 99], [2]]


def test_pandas_object_schema_inference_is_fast_and_exhaustive() -> None:
    values: list[Any] = [1] * 1_000
    values[1] = "mixed"
    mixed = pd.Series(values, dtype=object)
    assert PandasEngine().schema(mixed.to_frame(name="mixed"))[0]["type"] == "string"
    assert pandas_engine_module._pandas_semantic_type(mixed) == "string"
    prepared, uniques = pandas_engine_module._pandas_prepare_group_key(mixed)
    assert prepared is mixed
    assert uniques is None

    sparse_wide = pd.Series([None, 10**40, *([None] * 998)], dtype=object)
    assert PandasEngine().schema(sparse_wide.to_frame(name="wide"))[0]["type"] == "integer"
    assert pandas_engine_module._pandas_semantic_type(sparse_wide) == "integer"

    nat_cases = [
        ([10**40, pd.NaT], "integer"),
        ([True, pd.NaT], "boolean"),
        ([1.5, pd.NaT], "float"),
        ([Decimal("1.25"), pd.NaT], "decimal"),
        ([pd.Timestamp("2026-07-16").to_pydatetime(), pd.NA], "datetime"),
        ([timedelta(days=1), pd.NA], "duration"),
        ([b"value", pd.NaT], "binary"),
    ]
    for values, expected in nat_cases:
        frame = pd.Series(values, dtype=object).to_frame(name="value")
        assert PandasEngine().schema(frame)[0]["type"] == expected


def test_pandas_standard_object_schema_types_do_not_use_the_python_materialization_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def reject_python_scan(_value: Any) -> bool:
        raise AssertionError("standard object inference must stay on Pandas' native classifier")

    monkeypatch.setattr(pandas_engine_module, "_pandas_is_missing_scalar", reject_python_scan)
    frame = pd.DataFrame(
        {
            "text": pd.Series(["x"] * 10_000, dtype=object),
            "wide": pd.Series([10**40] * 10_000, dtype=object),
        }
    )
    assert [column["type"] for column in PandasEngine().schema(frame)] == ["string", "integer"]


def test_pandas_object_date_inference_checks_each_distinct_value_once(monkeypatch: pytest.MonkeyPatch) -> None:
    native = pandas_engine_module._pandas_is_missing_scalar
    checked: list[Any] = []

    def counting(value: Any) -> bool:
        checked.append(value)
        return native(value)

    monkeypatch.setattr(pandas_engine_module, "_pandas_is_missing_scalar", counting)
    cases = [
        ([date(2026, 7, 16), None, date(2026, 7, 17)], "date"),
        ([date(2026, 7, 16), pd.Timestamp("2026-07-16 05:00").to_pydatetime(), pd.NaT], "date"),
        ([pd.Timestamp("2026-07-16 05:00").to_pydatetime(), pd.NA, pd.Timestamp("2026-07-16 05:00")], "datetime"),
    ]
    for values, expected in cases:
        checked.clear()
        frame = pd.Series(values * 1_000, dtype=object).to_frame(name="value")
        assert PandasEngine().schema(frame)[0]["type"] == expected
        assert len(checked) <= len(values)


@pytest.mark.parametrize("text_dtype", ["str", "string", "arrow", "object"])
def test_pandas_repeated_values_transform_once_with_every_row_results(
    monkeypatch: pytest.MonkeyPatch, text_dtype: str
) -> None:
    import pyarrow as pa

    dtype: Any = pd.ArrowDtype(pa.string()) if text_dtype == "arrow" else text_dtype
    stamps = pd.to_datetime(
        ["2020-01-01 05:06:07", None, "1969-12-31 23:59:59.5", "2020-01-01 05:06:07"] * 5, format="ISO8601"
    )
    frame = pd.DataFrame(
        {
            "text": pd.Series(
                ["a-1 x", None, "B-2", "a-1 x", "Ä-ß", float("nan"), "B-2", "a-1 x", "", pd.NA] * 2, dtype=dtype
            ),
            "stamp": stamps,
            "zoned": stamps.tz_localize("Europe/Rome"),
            "dates": pd.Series(["2020-01-02", None, "not a date", "2020-01-02", "2020-02-30"] * 4, dtype=dtype),
        }
    )
    engine = PandasEngine()
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    text, stamp, zoned, dates = lineage
    steps = [
        ("extractRegexGroup", {"column": text, "pattern": "([a-z]+)-([0-9])", "group": 1, "newColumn": "digit"}),
        ("findReplace", {"column": text, "find": "[0-9]", "replacement": "#", "regex": True, "newColumn": "out"}),
        ("findReplace", {"column": text, "find": "-", "replacement": "+", "regex": False}),
        ("splitText", {"column": text, "delimiter": "-", "index": 1, "newColumn": "part"}),
        ("splitTextColumns", {"column": text, "delimiter": "-", "newColumns": ["left", "right"]}),
        ("capitalizeText", {"column": text}),
        ("lowerText", {"column": text, "newColumn": "lower"}),
        ("upperText", {"column": text}),
        ("multiLabelBinarize", {"column": text, "delimiter": "-", "prefix": "part_", "dropOriginal": False}),
        ("formatDatetime", {"column": stamp, "format": "%Y-%m-%d %H:%M:%S.%f", "newColumn": "formatted"}),
        ("formatDatetime", {"column": zoned, "format": "%d/%m %H:%M %Z"}),
        ("castColumn", {"column": stamp, "dtype": "date"}),
        ("castColumn", {"column": dates, "dtype": "datetime"}),
        ("castColumn", {"column": dates, "dtype": "datetime", "inputFormat": "YYYY-MM-DD"}),
    ]
    native = pandas_engine_module._pandas_each_distinct
    sizes: list[int] = []

    def recording(values: Any, transform: Any) -> Any:
        def recorded(chunk: Any) -> Any:
            sizes.append(len(chunk))
            return transform(chunk)

        return native(values, recorded)

    for index, (kind, params) in enumerate(steps):
        operation = bind_step(validate_step({"id": f"step-{index}", "kind": kind, "params": params}), schema, lineage)
        sizes.clear()
        monkeypatch.setattr(pandas_engine_module, "_pandas_each_distinct", recording)
        distinct = engine.apply_transform(frame, operation)
        assert sizes and max(sizes) < len(frame), kind
        monkeypatch.setattr(pandas_engine_module, "_pandas_each_distinct", lambda values, transform: transform(values))
        pd.testing.assert_frame_equal(distinct, engine.apply_transform(frame, operation))
        if params.get("dtype") == "date":
            assert engine.schema(distinct)[1]["type"] == "date"


def one_hot_values(kind: str) -> Any:
    import pyarrow as pa

    dates = pd.to_datetime(["2026-01-02", None, "2026-01-01", "2026-01-02"])
    return {
        "object text": pd.Series(["b", None, "a", "", "b", np.nan, "a"], dtype=object),
        "string": pd.Series(["b", None, "a", "", "b"], dtype="string"),
        "pyarrow string": pd.Series(["b", None, "a", "", "b"], dtype="string[pyarrow]"),
        "arrow large string": pd.Series(["b", None, "a", "b"], dtype=pd.ArrowDtype(pa.large_string())),
        "int64": pd.Series([3, 1, 3, -2], dtype=np.int64),
        "nullable int": pd.Series([3, None, 1, 3], dtype="Int64"),
        "arrow uint8": pd.Series([3, None, 1, 3], dtype="uint8[pyarrow]"),
        "datetime": pd.Series(dates),
        "datetime seconds": pd.Series(dates.as_unit("s")),
        "zoned": pd.Series(dates.tz_localize("Asia/Kolkata")),
        "arrow timestamp": pd.Series(dates.tz_localize("UTC")).astype(pd.ArrowDtype(pa.timestamp("us", tz="UTC"))),
        "categorical text": pd.Series(["b", None, "a", "b"], dtype="category"),
        "float": pd.Series([2.0, -0.0, 0.0, None], dtype=np.float64),
        "mixed object": pd.Series([1, True, 1.0, "a", None], dtype=object),
    }[kind]


@pytest.mark.parametrize(
    "kind",
    [
        "object text",
        "string",
        "pyarrow string",
        "arrow large string",
        "int64",
        "nullable int",
        "arrow uint8",
        "datetime",
        "datetime seconds",
        "zoned",
        "arrow timestamp",
        "categorical text",
        "float",
        "mixed object",
    ],
)
def test_pandas_one_hot_factorized_labels_match_comparing_each_value(
    kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = PandasEngine()
    frame = pd.DataFrame({"value": one_hot_values(kind)})
    frame["row"] = range(len(frame))
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    operation = bind_step(
        validate_step(
            {"id": "one-hot", "kind": "oneHotEncode", "params": {"columns": [lineage[0]], "dropOriginal": False}}
        ),
        schema,
        lineage,
    )

    factorized = engine.apply_transform(frame, operation)
    monkeypatch.setattr(pandas_engine_module, "_pandas_factorizes_exactly", lambda _values: False)
    pd.testing.assert_frame_equal(factorized, engine.apply_transform(frame, operation))
    assert factorized.shape[1] > 2


@pytest.mark.parametrize(
    "missing,scalar_kind",
    [
        (None, "registered"),
        (pd.NaT, "registered"),
        (None, "integer_subclass"),
        (pd.NaT, "integer_subclass"),
        (None, "duration_name"),
        (pd.NaT, "duration_name"),
        pytest.param(np.datetime64("NaT", "ns"), "integer_subclass", id="numpy-datetime-nat"),
        pytest.param(np.timedelta64("NaT", "ns"), "integer_subclass", id="numpy-duration-nat"),
    ],
)
def test_pandas_group_by_integral_object_keys_keep_exact_nullable_storage_in_generated_code(
    missing: Any, scalar_kind: str
) -> None:
    class RegisteredInteger:
        def __init__(self, value: int) -> None:
            self.value = value

        def __int__(self) -> int:
            return self.value

        def __hash__(self) -> int:
            return hash(self.value)

        def __eq__(self, other: object) -> bool:
            return isinstance(other, RegisteredInteger) and self.value == other.value

        def __repr__(self) -> str:
            return str(self.value)

    Integral.register(RegisteredInteger)
    scalar_type = (
        RegisteredInteger
        if scalar_kind == "registered"
        else type("timedelta64" if scalar_kind == "duration_name" else "StableInteger", (int,), {})
    )
    first, second = 2**53 + 1, 2**53 + 2
    frame = pd.DataFrame(
        {
            "group": pd.Series([scalar_type(first), missing, scalar_type(second), scalar_type(first)], dtype=object),
            "value": pd.Series([10, 20, 30, 40], dtype="Int64"),
        }
    )
    frame.index = pd.Index(["source"] * 4, name="retained")
    frame.attrs["annotation"] = "retained"
    before = frame.copy(deep=True)
    engine, operation = _bound_pandas_group(frame, ("sum",))
    expected = pd.DataFrame(
        {"group": pd.Series([first, None, second], dtype="Int64"), "sum": pd.Series([50, 20, 30], dtype="Int64")}
    )
    for actual in (engine.apply_transform(frame, operation), _execute_pandas_generated(engine, frame, operation)):
        pd.testing.assert_frame_equal(actual, expected)
        pd.testing.assert_frame_equal(frame, before)
        assert frame.attrs == before.attrs


@pytest.mark.parametrize("dtype", ["float32", "float64"])
def test_pandas_float_nan_mask_uses_native_arrays_without_scalar_classification(
    monkeypatch: pytest.MonkeyPatch, dtype: str
) -> None:
    source = pd.Series([float("nan"), float("inf"), -0.0, 2.0], dtype=dtype)
    source.index = pd.Index(["same"] * len(source), name="source")
    before = source.copy(deep=True)
    expected = pd.Series([True, False, False, False], index=source.index)
    native_isnan = np.isnan

    def array_isnan(values: Any) -> Any:
        assert isinstance(values, np.ndarray), "Group-key NaN classification must not box native floats."
        return native_isnan(values)

    with monkeypatch.context() as context:
        context.setattr(np, "isnan", array_isnan)
        actual = pandas_engine_module._pandas_float_nan_mask(source)
        empty = pandas_engine_module._pandas_float_nan_mask(source.iloc[:0])
    pd.testing.assert_series_equal(actual, expected)
    pd.testing.assert_series_equal(empty, expected.iloc[:0])
    assert actual.index is source.index
    pd.testing.assert_series_equal(source, before)


def test_pandas_float_nan_mask_preserves_float_only_fallback_semantics(monkeypatch: pytest.MonkeyPatch) -> None:
    pa = pytest.importorskip("pyarrow")

    class CustomSeries(pd.Series):
        @property
        def _constructor(self):
            return CustomSeries

    def forbid_native_array(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Custom Series must retain scalar classification.")

    monkeypatch.setattr(CustomSeries, "to_numpy", forbid_native_array)

    cases = [
        # Only float columns hold NaN values, so NaN beside decimals is missing.
        (pd.Series([Decimal("NaN"), float("nan"), None], dtype=object), [False, False, False]),
        (pd.Series([1.5, float("nan"), None], dtype=object), [False, True, False]),
        (
            pd.Series(pd.arrays.FloatingArray(np.array([np.nan, 1.0]), np.array([False, True]))),
            [True, False],
        ),
        (pd.Series(pd.arrays.ArrowExtensionArray(pa.array([float("nan"), None]))), [True, False]),
        (pd.Series(pd.arrays.SparseArray([0.0, float("nan")])), [False, True]),
        (pd.Series(pd.Categorical([1.0, None])), [False, False]),
        (CustomSeries([0.0, float("nan"), float("inf")]), [False, True, False]),
        (pd.Series([0, 1], dtype="int64"), [False, False]),
        (pd.Series([True, False]), [False, False]),
        (pd.Series([pd.Timestamp("2026-01-01"), pd.NaT]), [False, False]),
    ]
    for source, values in cases:
        source.index = pd.Index(["same"] * len(source), name="source")
        before = source.copy(deep=True)
        actual = pandas_engine_module._pandas_float_nan_mask(source)
        pd.testing.assert_series_equal(actual, pd.Series(values, index=source.index))
        assert actual.index is source.index
        pd.testing.assert_series_equal(source, before)


def _bound_pandas_group(frame: pd.DataFrame, operations: tuple[str, ...]) -> tuple[PandasEngine, dict[str, Any]]:
    engine = PandasEngine()
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    public = validate_step(
        {
            "id": "pandas-group-regression",
            "kind": "groupBy",
            "params": {
                "keys": [lineage[0]],
                "aggregations": [
                    {"column": lineage[1], "operation": operation, "alias": operation} for operation in operations
                ],
            },
        }
    )
    return engine, bind_step(public, schema, lineage)


def _execute_pandas_generated(engine: PandasEngine, frame: pd.DataFrame, operation: dict[str, Any]) -> pd.DataFrame:
    namespace: dict[str, Any] = {}
    exec(compile(engine.compile_plan([operation]), "<pandas-group-regression>", "exec"), namespace, namespace)
    return namespace["clean_data"](frame)


def test_pandas_group_keys_and_extrema_preserve_integers_beyond_the_arithmetic_envelope() -> None:
    huge = 10**40
    frame = pd.DataFrame(
        {
            "group": pd.Series([huge, huge, None, None], dtype=object),
            "value": pd.Series([huge + 1, huge + 2, None, None], dtype=object),
        }
    )
    engine, operation = _bound_pandas_group(frame, ("min", "max", "first", "last"))

    for result in (
        engine.apply_transform(frame, operation),
        _execute_pandas_generated(engine, frame, operation),
    ):
        assert result.iloc[0].tolist() == [huge, huge + 1, huge + 2, huge + 1, huge + 2]
        assert result.iloc[1, 0] is pd.NA
        assert all(result.iloc[1, position] is pd.NA for position in range(1, 5))
        schema = engine.schema(result)
        assert [column["type"] for column in schema] == ["integer"] * 5
        page = engine.page(
            result,
            0,
            10,
            column_projection=[(column["position"], column["id"]) for column in schema],
        )
        assert [cell["kind"] for cell in page["rows"][0]["values"]] == ["integer"] * 5
        assert [cell["kind"] for cell in page["rows"][1]["values"]] == ["null"] * 5

    sum_frame = pd.DataFrame({"group": ["a"], "value": pd.Series([10**38], dtype=object)})
    sum_engine, sum_operation = _bound_pandas_group(sum_frame, ("sum",))
    with pytest.raises(Exception, match="portable 38-digit envelope"):
        sum_engine.apply_transform(sum_frame, sum_operation)
    with pytest.raises(Exception, match="portable 38-digit envelope"):
        _execute_pandas_generated(sum_engine, sum_frame, sum_operation)


def test_pandas_decimal_group_sum_normalizes_zero_and_typed_schema_live_and_generated() -> None:
    frame = pd.DataFrame(
        {
            "group": ["a", "a", "b", "b"],
            "value": pd.Series([Decimal("1.10"), Decimal("2.20"), None, None], dtype=object),
        }
    )
    engine, operation = _bound_pandas_group(frame, ("sum",))

    live = engine.apply_transform(frame, operation)
    generated = _execute_pandas_generated(engine, frame, operation)
    for result in (live, generated):
        assert result["sum"].tolist() == [Decimal("3.30"), Decimal("0.00")]
        schema = engine.schema(result)
        assert schema[1] == {
            "id": "c:1",
            "name": "sum",
            "position": 1,
            "rawType": "object",
            "type": "decimal",
            "nullable": False,
        }
        page = engine.page(result, 0, 10, column_projection=[(1, schema[1]["id"])])
        assert [row["values"][0]["kind"] for row in page["rows"]] == ["decimal", "decimal"]
        assert [row["values"][0]["raw"] for row in page["rows"]] == ["3.30", "0.00"]

    assert engine.schema(live) == engine.schema(generated)


def test_pandas_decimal_group_sum_is_context_independent_and_skips_decimal_nan() -> None:
    frame = pd.DataFrame(
        {
            "group": ["a", "a", "b", "b"],
            "value": pd.Series(
                [
                    Decimal("9999999999999999999999999999.9"),
                    Decimal("0.2"),
                    Decimal("NaN"),
                    None,
                ],
                dtype=object,
            ),
        }
    )
    engine, operation = _bound_pandas_group(frame, ("sum",))

    with localcontext() as context:
        context.prec = 2
        context.Emax = 5
        context.Emin = -5
        for result in (engine.apply_transform(frame, operation), _execute_pandas_generated(engine, frame, operation)):
            assert result["sum"].tolist() == [
                Decimal("10000000000000000000000000000.1"),
                Decimal("0.0"),
            ]


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        ([np.int64(2**63 - 1), np.int64(1)], 2**63),
        ([np.uint64(2**64 - 1), np.uint64(1)], 2**64),
    ],
)
def test_pandas_object_numpy_integer_group_sum_boxes_to_exact_python_ints(values: list[Any], expected: int) -> None:
    frame = pd.DataFrame({"group": ["a", "a"], "value": pd.Series(values, dtype=object)})
    engine, operation = _bound_pandas_group(frame, ("sum",))

    for result in (engine.apply_transform(frame, operation), _execute_pandas_generated(engine, frame, operation)):
        assert result["sum"].tolist() == [expected]


def test_pandas_integer_group_sum_treats_decimal_nan_as_missing_live_and_generated() -> None:
    valid = pd.DataFrame({"group": ["a", "a"], "value": pd.Series([1, Decimal("NaN")], dtype=object)})
    engine, operation = _bound_pandas_group(valid, ("sum",))
    for result in (engine.apply_transform(valid, operation), _execute_pandas_generated(engine, valid, operation)):
        assert result["sum"].tolist() == [1]
        assert str(result["sum"].dtype) == "Int64"

    overflow = pd.DataFrame({"group": ["a", "a"], "value": pd.Series([10**38, Decimal("NaN")], dtype=object)})
    overflow_engine, overflow_operation = _bound_pandas_group(overflow, ("sum",))
    with pytest.raises(Exception, match="portable 38-digit envelope"):
        overflow_engine.apply_transform(overflow, overflow_operation)
    with pytest.raises(Exception, match="portable 38-digit envelope"):
        _execute_pandas_generated(overflow_engine, overflow, overflow_operation)


@pytest.mark.parametrize(
    ("unit", "expected"),
    [
        ("D", [172_800.0, 86_400.0, 172_800.0, 172_800.0, 86_400.0]),
        ("ns", ["0.000000002", "0.000000001", "0.000000002", "0.000000002", "0.000000001"]),
    ],
)
def test_pandas_numpy_duration_group_keys_and_extrema_remain_durations_live_and_generated(
    unit: Literal["D", "ns"],
    expected: list[float | str],
) -> None:
    frame = pd.DataFrame(
        {
            "group": pd.Series([np.timedelta64(2, unit), np.timedelta64(2, unit)], dtype=object),
            "value": pd.Series([np.timedelta64(2, unit), np.timedelta64(1, unit)], dtype=object),
        }
    )
    engine, operation = _bound_pandas_group(frame, ("min", "max", "first", "last"))

    for result in (engine.apply_transform(frame, operation), _execute_pandas_generated(engine, frame, operation)):
        schema = engine.schema(result)
        assert [column["type"] for column in schema] == ["duration"] * 5
        page = engine.page(
            result,
            0,
            10,
            column_projection=[(column["position"], column["id"]) for column in schema],
        )
        cells = page["rows"][0]["values"]
        assert [cell["kind"] for cell in cells] == ["duration"] * 5
        assert [cell["raw"] for cell in cells] == expected


@pytest.mark.parametrize("source_value", [np.int64(2**63 - 1), np.uint64(2**64 - 1)])
def test_pandas_object_numpy_integer_by_example_boxes_before_checked_arithmetic(source_value: Any) -> None:
    frame = pd.DataFrame({"value": pd.Series([source_value], dtype=object)})
    engine = PandasEngine()
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    operation = bind_step(
        validate_step(
            {
                "id": "numpy-integer-by-example",
                "kind": "byExample",
                "params": {
                    "sourceColumns": lineage,
                    "newColumn": "result",
                    "examples": [
                        {"inputs": [1], "output": 2},
                        {"inputs": [2], "output": 3},
                    ],
                },
            }
        ),
        schema,
        lineage,
    )

    for result in (engine.apply_transform(frame, operation), _execute_pandas_generated(engine, frame, operation)):
        assert result["result"].tolist() == [int(source_value) + 1]


def test_pandas_arrow_temporal_parquet_preserves_validity_through_public_history(tmp_path: Path) -> None:
    import subprocess
    import sys

    import pyarrow as pa

    minimum = -(2**63)
    dtype = pd.ArrowDtype(pa.timestamp("ns", tz="UTC"))
    source = pd.DataFrame(
        {
            "value": pd.Series(pa.array([minimum, None], type=dtype.pyarrow_dtype), dtype=dtype),
            "donor": pd.Series(pa.array([1_000_000_000, 2_000_000_000], type=dtype.pyarrow_dtype), dtype=dtype),
        }
    )
    source_path = tmp_path / "temporal.parquet"
    source.to_parquet(source_path)
    source_bytes = source_path.read_bytes()
    expected_text = "1677-09-21T00:12:43.145224192+00:00"
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "file", "path": str(source_path), "label": source_path.name}, backend="pandas", page_size=2
        )
        session_id = opened["metadata"]["sessionId"]
        schema = opened["metadata"]["schema"]
        assert schema[0]["type"] == "datetime" and schema[0]["rawType"] == str(dtype)
        assert opened["page"]["rows"][0]["values"][0]["raw"] == expected_text
        viewing = {
            "filters": [
                {"column": "value", "type": "datetime", "predicates": [{"kind": "predicate", "operator": "isNull"}]}
            ],
            "sort": [],
        }
        nulls = manager.get_page(session_id, 0, 0, 2, viewing)
        assert nulls["page"]["totalRows"] == 1 and nulls["page"]["rows"][0]["id"] == opened["page"]["rows"][1]["id"]
        manager.get_page(session_id, 0, 0, 2, {"filters": [], "sort": []})
        operation = {
            "id": "fill",
            "kind": "fillMissingValues",
            "params": {
                "column": {"id": schema[0]["id"], "name": "value"},
                "replacement": {"kind": "fallbackColumns", "columns": [{"id": schema[1]["id"], "name": "donor"}]},
            },
        }
        preview = manager.preview_step(session_id, 0, operation, 0, 2)
        applied = manager.apply_draft(session_id, preview["revision"], 0, 2)
        assert [row["values"][0]["raw"] for row in applied["page"]["rows"]] == [
            expected_text,
            "1970-01-01T00:00:02+00:00",
        ]
        assert [row["id"] for row in applied["page"]["rows"]] == [row["id"] for row in opened["page"]["rows"]]
        undone = manager.undo_step(session_id, applied["revision"], 0, 2)
        assert undone["page"]["rows"] == opened["page"]["rows"]
        redone = manager.redo_step(session_id, undone["revision"], 0, 2)
        assert redone["page"]["rows"] == applied["page"]["rows"] and redone["code"] == applied["code"]
        with pytest.raises(EngineError, match="column"):
            manager.preview_step(
                session_id,
                redone["revision"],
                {
                    **operation,
                    "id": "stale",
                    "params": {**operation["params"], "column": {"id": schema[0]["id"], "name": "stale"}},
                },
                0,
                2,
            )
        confirmed = manager.get_page(session_id, redone["revision"], 0, 2, {"filters": [], "sort": []})
        assert confirmed["page"]["rows"] == redone["page"]["rows"]
        generated_path = tmp_path / "clean.py"
        generated_path.write_text(redone["code"], encoding="utf-8")
        result_path = tmp_path / "generated.parquet"
        subprocess.run(
            [
                sys.executable,
                "-I",
                "-c",
                (
                    "import sys\nfrom pathlib import Path\nimport pandas as pd\n"
                    "scope = {}\nexec(Path(sys.argv[1]).read_text(encoding='utf-8'), scope)\n"
                    "scope['clean_data'](pd.read_parquet(sys.argv[2])).to_parquet(sys.argv[3])\n"
                    "assert not any(name.startswith('openwrangler_runtime') for name in sys.modules)\n"
                ),
                str(generated_path),
                str(source_path),
                str(result_path),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        generated = PandasEngine().read_file(str(result_path))
        assert pa.array(generated["value"]).cast(pa.int64()).to_pylist() == [minimum, 2_000_000_000]
        assert pa.array(generated["value"]).is_null().to_pylist() == [False, False]
        assert generated["value"].dtype == dtype
        pd.testing.assert_series_equal(generated["donor"], source["donor"])
        json.dumps([opened, nulls, preview, applied, undone, redone, confirmed], allow_nan=False)
    finally:
        manager.close_all()
    assert source_path.read_bytes() == source_bytes


def test_pandas_transforms_never_write_into_their_input() -> None:
    engine = PandasEngine()
    source = engine.ensure_row_ids(
        pd.DataFrame(
            {
                "group": pd.Series(["a", "b", None, "a", "c"], dtype=object),
                "text": pd.Series([" alpha-1 ", "Beta-2", None, "alpha-1", "gamma-33"], dtype="string"),
                "tags": pd.Series(["red|blue", "blue", None, "red", ""], dtype=object),
                "value": [1.5, np.nan, 2.5, 1.5, -3.0],
                "other": [0.5, 4.0, np.nan, 2.0, 1.0],
                "count": pd.array([1, None, 3, 1, 5], dtype="Int64"),
                "whole": np.array([3, 1, 2, 4, 6], dtype=np.int64),
                "flag": [True, False, True, True, False],
                "stamp": pd.to_datetime(
                    ["2024-01-02 03:04", None, "2024-03-04 00:00", "2024-01-02 03:04", "2024-05-06 00:00"]
                ),
                "category": pd.Categorical(["x", "y", None, "x", "y"]),
                "items": pd.Series([[1, 2], [3], None, [], [4]], dtype=object),
                "label": pd.Series(["p", "q", "p", "q", "p"], dtype=object),
            }
        ),
        "source",
    )
    before = source.copy(deep=True)
    nested = [list(value) if isinstance(value, list) else value for value in source["items"]]
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    ref = {reference["name"]: reference for reference in lineage}
    rule = {"column": ref["value"], "direction": "desc", "nulls": "last"}
    group_filter = {
        "column": ref["group"],
        "type": "string",
        "predicates": [{"kind": "predicate", "operator": "equals", "value": "a"}],
    }
    steps: list[tuple[str, dict[str, Any]]] = [
        ("sortRows", {"rules": [rule, {"column": ref["group"], "direction": "asc", "nulls": "first"}]}),
        ("filterRows", {"filterModel": {"filters": [group_filter], "sort": [rule]}}),
        (
            "conditionalColumn",
            {
                "column": ref["value"],
                "columnType": "float",
                "predicate": {"kind": "predicate", "operator": "gte", "value": 1},
                "newColumn": "high",
                "resultType": "string",
                "trueValue": "yes",
                "falseValue": "no",
                "missingValue": None,
            },
        ),
        ("dropMissingRows", {"columns": [ref["value"], ref["group"]], "how": "any"}),
        ("fillMissingValues", {"column": ref["value"], "replacement": {"kind": "float", "value": "0"}}),
        ("fillMissingValues", {"column": ref["count"], "replacement": {"kind": "median"}}),
        ("fillMissingValues", {"column": ref["group"], "replacement": {"kind": "mostFrequent"}}),
        (
            "fillMissingValues",
            {"column": ref["value"], "replacement": {"kind": "fallbackColumns", "columns": [ref["other"]]}},
        ),
        (
            "fillMissingValues",
            {
                "column": ref["value"],
                "replacement": {
                    "kind": "directional",
                    "direction": "forward",
                    "orderBy": [{"column": ref["whole"], "direction": "asc", "nulls": "last"}],
                },
            },
        ),
        (
            "fillMissingValues",
            {
                "column": ref["value"],
                "replacement": {"kind": "groupedStatistic", "statistic": "mean", "keys": [ref["group"]]},
            },
        ),
        (
            "fillMissingValues",
            {"column": ref["other"], "replacement": {"kind": "linearInterpolation", "coordinate": ref["whole"]}},
        ),
        ("dropDuplicates", {"columns": [ref["group"]], "keep": "first"}),
        ("markDuplicates", {"columns": [ref["group"], ref["value"]], "newColumn": "duplicate"}),
        ("selectColumns", {"columns": [ref["value"], ref["group"]]}),
        ("dropColumns", {"columns": [ref["tags"]]}),
        ("renameColumn", {"column": ref["group"], "newName": "team"}),
        ("cloneColumn", {"column": ref["value"], "newName": "value copy"}),
        ("castColumn", {"column": ref["count"], "dtype": "float"}),
        ("castColumn", {"column": ref["value"], "dtype": "integer"}),
        ("castColumn", {"column": ref["whole"], "dtype": "string"}),
        ("castColumn", {"column": ref["stamp"], "dtype": "date"}),
        ("formula", {"leftColumn": ref["value"], "operator": "add", "value": 2, "newColumn": "plus"}),
        (
            "formula",
            {"leftColumn": ref["value"], "operator": "multiply", "rightColumn": ref["whole"], "newColumn": "product"},
        ),
        ("textLength", {"column": ref["text"], "newColumn": "length"}),
        ("denseRank", {"column": ref["value"], "direction": "asc", "newColumn": "rank"}),
        ("oneHotEncode", {"columns": [ref["group"]]}),
        ("multiLabelBinarize", {"column": ref["tags"], "delimiter": "|", "dropOriginal": True}),
        ("splitTextColumns", {"column": ref["text"], "delimiter": "-", "newColumns": ["left", "right"]}),
        ("pivotLonger", {"columns": [ref["value"], ref["other"]], "labelColumn": "measure", "valueColumn": "amount"}),
        (
            "pivotWider",
            {
                "namesFrom": ref["label"],
                "valuesFrom": ref["whole"],
                "outputs": [
                    {"key": engine_base.typed_selection_value(key, "string"), "name": f"{key}_whole"}
                    for key in ["p", "q"]
                ],
            },
        ),
        ("extractRegexGroup", {"column": ref["text"], "pattern": "([0-9]+)", "group": 1, "newColumn": "digits"}),
        (
            "replaceMatches",
            {
                "columns": [ref["text"]],
                "find": "a",
                "replacement": "b",
                "matchCase": False,
                "wholeCell": False,
                "spelling": "python",
            },
        ),
        ("findReplace", {"column": ref["text"], "find": "-", "replacement": "+", "regex": False}),
        ("stripText", {"column": ref["text"]}),
        ("splitText", {"column": ref["text"], "delimiter": "-", "index": 0, "newColumn": "part"}),
        ("capitalizeText", {"column": ref["text"]}),
        ("lowerText", {"column": ref["group"]}),
        ("upperText", {"column": ref["text"]}),
        ("minMaxScale", {"column": ref["value"]}),
        ("roundNumber", {"column": ref["value"], "decimals": 0}),
        ("floorNumber", {"column": ref["other"]}),
        ("ceilNumber", {"column": ref["value"]}),
        ("formatDatetime", {"column": ref["stamp"], "format": "%Y"}),
        (
            "groupBy",
            {
                "keys": [ref["group"]],
                "aggregations": [
                    {"column": ref["value"], "operation": "sum", "alias": "total"},
                    {"column": ref["text"], "operation": "first", "alias": "first text"},
                ],
            },
        ),
        (
            "byExample",
            {
                "sourceColumns": [ref["whole"]],
                "newColumn": "half",
                "examples": [{"inputs": [2], "output": 1}, {"inputs": [6], "output": 3}],
            },
        ),
        (
            "customCode",
            {"code": "df.iloc[0, 0] = 'changed'\ndf['items'].iloc[0].append(99)\nresult = df"},
        ),
    ]
    # Pivot wider keeps every other column as an identifier, which cannot be a list.
    flat = source.drop(columns="items")
    flat_before = flat.copy(deep=True)
    flat_schema = engine.schema(flat)
    flat_lineage = [reference for reference in lineage if reference["name"] != "items"]
    for index, (kind, params) in enumerate(steps):
        frame, expected, frame_schema, frame_lineage = (
            (flat, flat_before, flat_schema, flat_lineage)
            if kind == "pivotWider"
            else (source, before, schema, lineage)
        )
        public = validate_step({"id": f"step-{index}", "kind": kind, "params": params})
        operation = bind_step(public, frame_schema, frame_lineage)
        engine.validate_transform_preflight(frame, operation, engine.shape(frame))
        engine.apply_transform(frame, operation)
        pd.testing.assert_frame_equal(frame, expected, obj=f"{kind} input")
        assert [list(value) if isinstance(value, list) else value for value in source["items"]] == nested, kind


def test_pandas_schema_reuses_object_column_facts_only_for_the_same_values(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = PandasEngine()
    frame = pd.DataFrame(
        {"text": pd.Series([None, "a", "b"], dtype=object), "count": pd.Series([1, 2, 3], dtype=object)}
    )
    scanned: list[str] = []
    native = pandas_engine_module._pandas_has_missing

    def counted(series: Any) -> bool:
        scanned.append(str(series.name))
        return native(series)

    monkeypatch.setattr(pandas_engine_module, "_pandas_has_missing", counted)

    def facts(value: Any) -> list[tuple[str, bool]]:
        return [(column["type"], column["nullable"]) for column in engine.schema(value)]

    assert facts(frame) == [("string", True), ("integer", False)]
    renamed = frame.copy(deep=False)
    renamed.columns = ["label", "number"]
    assert facts(renamed) == [("string", True), ("integer", False)]
    assert scanned == ["text", "count"]
    assert facts(frame.iloc[1:]) == [("string", False), ("integer", False)]
    replaced = frame.copy(deep=False)
    replaced.isetitem(1, pd.Series(["x", None, "z"], dtype=object))
    assert facts(replaced) == [("string", True), ("string", True)]
    assert scanned == ["text", "count", "text", "count", "count"]


@pytest.mark.parametrize("parallel", [False, True])
def test_pandas_sorted_rows_keep_object_column_facts(parallel: bool, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "text": pd.Series(["b", None, "a"], dtype=object),
            "mixed": pd.Series([2, "x", 1.5], dtype=object),
            "count": pd.Series([3, 1, 2], dtype=object),
            "key": [3, 1, 2],
        }
    )
    frame = engine.ensure_row_ids(source, "sorted")
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    rule = {"column": lineage[3], "direction": "asc", "nulls": "last"}
    operation = bind_step(
        validate_step({"id": "sort", "kind": "sortRows", "params": {"rules": [rule]}}), schema, lineage
    )
    if parallel:
        monkeypatch.setattr(pandas_engine_module, "_PANDAS_PARALLEL_TAKE_CELLS", 0)
    scanned: list[str] = []
    native = pandas_engine_module._pandas_has_missing

    def counted(series: Any) -> bool:
        scanned.append(str(series.name))
        return native(series)

    monkeypatch.setattr(pandas_engine_module, "_pandas_has_missing", counted)
    result = engine.apply_transform(frame, operation)

    assert result["text"].tolist() == [None, "a", "b"]
    assert engine.schema(result) == schema
    assert "text" not in scanned and "mixed" not in scanned and "count" not in scanned
    assert PandasEngine().schema(result) == schema


def test_pandas_pivot_longer_keeps_object_column_facts(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = PandasEngine()
    source = pd.DataFrame(
        {
            "text": pd.Series(["b", None, "a"], dtype=object),
            "mixed": pd.Series([2, "x", 1.5], dtype=object),
            "first": [1.0, 2.0, 3.0],
            "second": [4.0, None, 6.0],
        }
    )
    frame = engine.ensure_row_ids(source, "pivot")
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    params = {"columns": [lineage[2], lineage[3]], "labelColumn": "measure", "valueColumn": "value"}
    operation = bind_step(validate_step({"id": "pivot", "kind": "pivotLonger", "params": params}), schema, lineage)
    scanned: list[str] = []
    native = pandas_engine_module._pandas_has_missing

    def counted(series: Any) -> bool:
        scanned.append(str(series.name))
        return native(series)

    monkeypatch.setattr(pandas_engine_module, "_pandas_has_missing", counted)
    result = engine.apply_transform(frame, operation)

    assert result["text"].tolist() == ["b", None, "a", "b", None, "a"]
    pivoted = engine.schema(result)
    assert scanned == ["measure", "value"]
    assert pivoted[:2] == schema[:2]
    assert pivoted == PandasEngine().schema(result)


@pytest.mark.parametrize(
    "case",
    [
        "plain",
        "duplicate",
        "multiindex",
        "integer-labels",
        "unnamed",
        "repeated-index",
        "no-columns",
        "no-rows",
        "frame",
        "multiindex-frame",
        "column-less-frame",
        "shared-attrs",
        "unique-labels",
    ],
)
def test_pandas_column_appends_match_concat_and_share_existing_columns(case: str) -> None:
    index = pd.Index(["r", "r", "s"]) if case == "repeated-index" else pd.RangeIndex(3)
    frame = pd.DataFrame(
        {
            "text": pd.Series(["a", None, "c"], dtype=object, index=index),
            "number": pd.Series([1.5, 2.5, None], index=index),
        }
    )
    added: list[Any] = [
        pd.Series(["x", "y", None], dtype=object, index=index, name="copy"),
        pd.Series(pd.Categorical(["p", None, "p"]), index=index, name="kind"),
        pd.Series(pd.array([1, None, 3], dtype="Int64"), index=index, name="count"),
    ]
    frame.attrs = {"source": "kept"}
    if case == "duplicate":
        added.append(added[0].rename("text"))
    elif case == "multiindex":
        frame.columns = pd.MultiIndex.from_tuples([("text", "a"), ("number", "b")])
    elif case == "integer-labels":
        frame.columns = [0, 1]
        added = [part.rename(position) for position, part in enumerate(added, start=1)]
    elif case == "unnamed":
        added[0] = added[0].rename(None)
    elif case == "no-columns":
        frame = frame.iloc[:, []]
    elif case == "no-rows":
        frame, added = frame.iloc[:0], [part.iloc[:0] for part in added]
    elif case == "frame":
        added = [pd.concat(added[:2], axis=1)]
    elif case == "multiindex-frame":
        frame.columns = pd.MultiIndex.from_tuples([("text", "a"), ("number", "b")])
        added = [pd.concat(added[:2], axis=1)]
    elif case == "column-less-frame":
        added = [pd.DataFrame(index=index)]
    elif case == "shared-attrs":
        for part in added:
            part.attrs = {"source": "kept"}
    elif case == "unique-labels":
        frame = frame.set_flags(allows_duplicate_labels=False)
    before = [part.copy(deep=True) for part in [frame, *added]]
    actual = pandas_engine_module._pandas_concat_columns([frame, *added])
    expected = pd.concat([frame, *added], axis=1)
    pd.testing.assert_frame_equal(actual, expected)
    assert type(actual.columns) is type(expected.columns)
    assert actual.attrs == expected.attrs
    assert actual.flags == expected.flags
    for part, original in zip([frame, *added], before, strict=True):
        if isinstance(part, pd.DataFrame):
            pd.testing.assert_frame_equal(part, original)
        else:
            pd.testing.assert_series_equal(part, original)
    # Frames that refuse duplicate labels go through concat, which may consolidate columns.
    if frame.size and case != "unique-labels":
        assert np.shares_memory(actual.iloc[:, 0].to_numpy(), frame.iloc[:, 0].to_numpy())
