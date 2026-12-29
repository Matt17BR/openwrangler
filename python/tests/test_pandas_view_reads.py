from __future__ import annotations

import json
from datetime import date
from typing import Any

import numpy as np
import pandas as pd
import pytest

from openwrangler_runtime.engines import pandas_engine as pandas_engine_module
from openwrangler_runtime.engines.pandas_engine import (
    _PANDAS_LEADING_ROW_LIMIT,
    PandasEngine,
    _pandas_contiguous_text,
    _pandas_distinct_text_condition,
    _pandas_numeric_order,
    _pandas_sort_order,
    _pandas_take_rows,
    _pandas_text_condition,
    _pandas_text_sort_ranks,
    _PandasNumericOrder,
    _PandasRowView,
)

pa = pytest.importorskip("pyarrow")

TEXT = ["b", None, "A", "é", "", "b", "a", None, "B", "ab"]


def _chunked(values: list[Any], dtype: Any) -> pd.Series:
    middle = len(values) // 2
    return pd.concat(
        [pd.Series(values[:middle], dtype=dtype), pd.Series(values[middle:], dtype=dtype)], ignore_index=True
    )


def _frame(index: pd.Index) -> pd.DataFrame:
    frame = pd.DataFrame(
        {
            "text": _chunked(TEXT, "str"),
            "arrow_text": _chunked(TEXT, pd.ArrowDtype(pa.large_string())),
            "number": [3.0, np.nan, 1.5, 3.0, -0.0, 0.0, None, 2.5, 3.0, 1.5],
            "sparse": pd.arrays.SparseArray([0, 0, 1, 0, 2, 0, 0, 1, 0, 0]),
            "when": pd.to_datetime(["2024-01-02"] * 5 + [None] + ["2023-12-31"] * 4),
            "flag": [True, False, True, True, False, False, True, False, True, True],
        }
    )
    frame.index = index
    return frame


def _predicate(column: str, column_type: str, operator: str, value: object) -> dict[str, object]:
    return {
        "column": column,
        "type": column_type,
        "predicates": [{"kind": "predicate", "operator": operator, "value": value}],
    }


INDEXES = {
    "positional": pd.RangeIndex(10),
    "labeled": pd.Index(list("jihgfedcba"), name="key"),
    "multi": pd.MultiIndex.from_arrays([[1, 1, 2, 2, 3, 3, 4, 4, 5, 5], list("xyxyxyxyxy")], names=["group", "side"]),
}
MODELS = {
    "text-filter-and-sort": {
        "filters": [_predicate("text", "string", "contains", "B")],
        "sort": [{"column": "number", "direction": "desc", "nulls": "first"}],
    },
    "or-filter": {
        "logic": "or",
        "filters": [_predicate("number", "float", "gt", 2), _predicate("arrow_text", "string", "endsWith", "b")],
        "sort": [],
    },
    "multi-sort": {
        "filters": [],
        "sort": [
            {"column": "text", "direction": "asc", "nulls": "last"},
            {"column": "when", "direction": "desc", "nulls": "first"},
        ],
    },
    "text-sort-only": {"filters": [], "sort": [{"column": "arrow_text", "direction": "desc", "nulls": "first"}]},
    "number-sort-only": {"filters": [], "sort": [{"column": "number", "direction": "desc", "nulls": "last"}]},
    "filtered-date-sort": {
        "filters": [_predicate("flag", "boolean", "equals", True)],
        "sort": [{"column": "when", "direction": "asc", "nulls": "first"}],
    },
}


@pytest.mark.parametrize("index_name", INDEXES)
@pytest.mark.parametrize("model_name", MODELS)
def test_pandas_row_views_read_exactly_like_their_materialized_rows(index_name: str, model_name: str) -> None:
    engine = PandasEngine()
    frame = _frame(INDEXES[index_name])
    model = MODELS[model_name]
    view = engine.filter_view(frame, model)
    materialized = engine.apply_filter_model(frame, model)
    assert isinstance(view, _PandasRowView)

    def same(read):
        assert json.dumps(read(view), sort_keys=True, default=str) == json.dumps(
            read(materialized), sort_keys=True, default=str
        )

    same(engine.shape)
    same(engine.row_axis)
    for offset, limit in ((0, 3), (2, 20)):
        same(lambda target, offset=offset, limit=limit: engine.page(target, offset, limit))
    same(engine.summaries)
    same(engine.header_stats)
    for position in range(frame.shape[1]):
        same(lambda target, position=position: engine.missing_count(target, position))
    for column in frame.columns:
        same(lambda target, column=column: engine.column_values(target, column, "b"))
        same(lambda target, column=column: engine.column_values(target, column))


def _numeric_keys() -> dict[str, pd.Series]:
    generator = np.random.default_rng(20260926)
    size = 3_000
    small = generator.integers(-3, 4, size)
    floats = generator.choice([-np.inf, -1.5, -0.0, 0.0, 2.25, np.inf, np.nan], size)
    times = pd.Series(pd.to_datetime(generator.integers(0, 5, size), unit="D"))
    times[generator.random(size) < 0.1] = pd.NaT
    return {
        "int8": pd.Series(small.astype(np.int8)),
        "int64": pd.Series(small * 2**61),
        "uint64": pd.Series(small.astype(np.uint64) + np.uint64(2**63)),
        "wide-uint64": pd.Series(generator.choice(np.array([0, 2**63 - 1, 2**63, 2**64 - 1], dtype=np.uint64), size)),
        "float32": pd.Series(floats.astype(np.float32)),
        "float64": pd.Series(floats),
        "all-missing": pd.Series(np.full(size, np.nan)),
        "bool": pd.Series(small > 0),
        "datetime": times,
        "timedelta": times - pd.Timestamp(0),
    }


@pytest.mark.parametrize("chunks", [None, 3, 16])
@pytest.mark.parametrize("name", list(_numeric_keys()))
def test_pandas_numeric_orders_match_the_stable_pandas_sort(
    name: str, chunks: int | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    series = _numeric_keys()[name]
    if chunks is not None:
        monkeypatch.setattr(pandas_engine_module, "_PANDAS_PARALLEL_SORT_ROWS", 0)
        monkeypatch.setattr(pandas_engine_module, "_PANDAS_SORT_CHUNKS", chunks)
        monkeypatch.setattr(pandas_engine_module.os, "cpu_count", lambda: 32)
    for ascending in (True, False):
        for nulls in ("first", "last"):
            numeric = _pandas_numeric_order(series, ascending, nulls)
            assert numeric is not None
            # Small integer ranges and keys with no present values keep Arrow's single sort.
            assert (numeric._sorted_in_chunks() is not None) is (
                chunks is not None and name not in {"int8", "uint64", "bool", "all-missing"}
            )
            expected = _pandas_sort_order(series, ascending, nulls)
            np.testing.assert_array_equal(numeric.complete(), expected)
            missing = int(series.isna().sum())
            for count in sorted({0, 1, 7, 200, missing, missing + 1, len(series) - 1, len(series), len(series) + 5}):
                np.testing.assert_array_equal(numeric.leading(count), expected[:count])


def test_pandas_leading_sorted_pages_select_rows_without_sorting_every_row(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = PandasEngine()
    size = _PANDAS_LEADING_ROW_LIMIT + 1_000
    frame = pd.DataFrame({"value": np.arange(size) % 97 * 0.5, "row": np.arange(size)})
    model = {"filters": [], "sort": [{"column": "value", "direction": "desc", "nulls": "last"}]}
    expected = engine.apply_filter_model(frame, model)
    view = engine.filter_view(frame, model)

    def complete(_order: _PandasNumericOrder) -> Any:
        raise AssertionError("A leading page sorted every row.")

    with monkeypatch.context() as patch:
        patch.setattr(_PandasNumericOrder, "complete", complete)
        assert engine.shape(view) == engine.shape(expected)
        for offset in (0, 200, 5_000, _PANDAS_LEADING_ROW_LIMIT - 200):
            assert engine.page(view, offset, 200) == engine.page(expected, offset, 200)
    assert engine.page(view, size - 200, 200) == engine.page(expected, size - 200, 200)


@pytest.mark.parametrize(
    "dtype",
    [
        pytest.param(
            "str",
            marks=pytest.mark.skipif(pd.Series(dtype="str").dtype == object, reason='Pandas 2 stores "str" as objects'),
        ),
        pd.StringDtype("pyarrow"),
        pd.ArrowDtype(pa.string()),
    ],
)
def test_pandas_arrow_text_fast_paths_match_row_wise_semantics(dtype: Any) -> None:
    series = _chunked(TEXT * 3, dtype)
    for ascending in (True, False):
        for nulls in ("first", "last"):
            ranks = _pandas_text_sort_ranks(series, ascending, nulls)
            assert ranks is not None
            np.testing.assert_array_equal(
                np.argsort(ranks, kind="stable"), _pandas_sort_order(series, ascending, nulls)
            )
    for method, value in (("contains", "B"), ("contains", "É"), ("startswith", "a"), ("endswith", "")):
        pd.testing.assert_series_equal(
            _pandas_distinct_text_condition(series, method, value), _pandas_text_condition(series, method, value)
        )

    frame = pd.DataFrame({"text": series, "number": range(len(series)), "reversed": _chunked(TEXT[::-1] * 3, dtype)})
    contiguous = _pandas_contiguous_text(frame)
    for position in (0, 2):
        assert contiguous.iloc[:, position].array.__arrow_array__().num_chunks == 1
        assert frame.iloc[:, position].array.__arrow_array__().num_chunks == 2
    pd.testing.assert_frame_equal(contiguous, frame)


def test_pandas_object_text_ranks_match_the_stable_pandas_sort() -> None:
    series = pd.Series([*TEXT, np.nan, pd.NA, "b"] * 3, dtype=object)
    for ascending in (True, False):
        for nulls in ("first", "last"):
            ranks = _pandas_text_sort_ranks(series, ascending, nulls)
            assert ranks is not None
            np.testing.assert_array_equal(
                np.argsort(ranks, kind="stable"), _pandas_sort_order(series, ascending, nulls)
            )
    for values in ([*TEXT, 1], [date(2024, 1, 2), None, date(2024, 1, 1)]):
        assert _pandas_text_sort_ranks(pd.Series(values, dtype=object), True, "last") is None


def test_pandas_large_reordering_takes_match_iloc(monkeypatch: pytest.MonkeyPatch) -> None:
    frame = pd.DataFrame(
        {
            "text": pd.Series(["a", "b", None, "c", "b"], dtype=object),
            "mixed": pd.Series([1, "x", 2.5, None, [1]], dtype=object),
            "dates": pd.Series([date(2024, 1, day) for day in range(1, 6)], dtype=object),
            "number": [3.0, np.nan, 1.5, 0.0, -1.0],
            "count": pd.array([1, None, 3, 4, 5], dtype="Int64"),
            "flag": [True, False, True, False, True],
            "category": pd.Categorical(["x", "y", None, "x", "y"]),
            "stamp": pd.date_range("2024-01-01", periods=5, tz="UTC"),
            "arrow": pd.Series(["p", None, "q", "r", "p"], dtype=pd.ArrowDtype(pa.string())),
        }
    )
    frame.index = pd.Index([10, 20, 30, 40, 50], name="key")
    frame.attrs = {"source": "kept"}
    labelled = frame.set_axis(["text", "mixed", "dates", "text", "count", "flag", "category", "stamp", "arrow"], axis=1)
    unique = frame.set_flags(allows_duplicate_labels=False)
    parallel = pandas_engine_module._pandas_take_columns_in_parallel
    calls = []

    def observe(source: Any, positions: Any) -> Any:
        calls.append(len(positions))
        return parallel(source, positions)

    from openwrangler_runtime.engines import _pandas_engine_primitives

    monkeypatch.setattr(_pandas_engine_primitives, "_pandas_take_columns_in_parallel", observe)
    monkeypatch.setattr(_pandas_engine_primitives, "_PANDAS_PARALLEL_TAKE_CELLS", 1)
    for source in (labelled, unique):
        for positions in (np.array([4, 0, 3, 1, 2]), np.array([0, 2, 3])):
            actual = _pandas_take_rows(source, positions)
            expected = source.iloc[positions]
            pd.testing.assert_frame_equal(actual, expected)
            assert actual.dtypes.tolist() == expected.dtypes.tolist()
            assert actual.attrs == expected.attrs
            assert actual.flags == expected.flags
    assert calls == [5, 5]


@pytest.mark.parametrize("values", [[0, 0, 1, 0, 2], [0.0, 1.5, None, 0.0]], ids=["integer", "float"])
def test_pandas_sparse_numeric_profiles_match_dense_values(values: list[object]) -> None:
    engine = PandasEngine()
    dense = pd.Series(values, dtype="float64" if None in values else "int64")
    (sparse_summary,) = engine.summaries(pd.DataFrame({"v": pd.arrays.SparseArray(values)}))
    (dense_summary,) = engine.summaries(pd.DataFrame({"v": dense}))
    for key in ("numeric", "visualization", "topValues", "distinctCount", "nullCount", "nanCount"):
        assert sparse_summary[key] == dense_summary[key]
