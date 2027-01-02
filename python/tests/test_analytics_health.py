from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import pandas as pd
import polars as pl
import pytest

from openwrangler_runtime.analytics import PAIR_ANALYSIS_SAMPLE_LIMIT
from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
from openwrangler_runtime.engines.pandas_engine import PandasEngine
from openwrangler_runtime.engines.polars_engine import PolarsEngine
from openwrangler_runtime.session import SessionManager

EMPTY_FILTER = {"filters": [], "sort": []}


def step(step_id: str, kind: str, **params: Any) -> dict[str, Any]:
    return {"id": step_id, "kind": kind, "params": params}


def column_reference(column: dict[str, Any]) -> dict[str, str]:
    return {"id": str(column["id"]), "name": str(column["name"])}


def sample_frame(rows: int = 20) -> pd.DataFrame:
    dates = ["2024-01-01", "01/02/2024", "2024-01-03", "2024-01-04"]
    return pd.DataFrame(
        {
            "id": list(range(1, rows + 1)),
            "amount": [float(index) for index in range(1, rows)] + [1_000_000.0],
            "category": ["USA", "usa", " Canada", "canada"] * (rows // 4),
            "mixed_dates": (dates * ((rows // 4) + 1))[:rows],
            "constant": ["same"] * rows,
            "almost_empty": [None] * (rows - 1) + ["survivor"],
        }
    )


def write_frame(path: Path, frame: pd.DataFrame, backend: str) -> None:
    if backend == "pandas":
        frame.to_parquet(path, index=False)
        return
    if backend == "polars":
        pl.from_pandas(frame).write_parquet(path)
        return
    import duckdb

    connection = duckdb.connect()
    try:
        source = path.with_suffix(".csv")
        frame.to_csv(source, index=False)
        connection.execute(
            f"COPY (SELECT * FROM read_csv_auto('{source.as_posix()}')) TO '{path.as_posix()}' (FORMAT parquet)"
        )
    finally:
        connection.close()


def pair_samples() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "category": ["A", "B", "A", "C", "B", "A", None, "C", "D", "B"],
            "region": ["east", "west", "east", "west", "east", "west", "east", "west", "east", "west"],
            "amount": [1.0, 2.0, 2.0, 3.0, 4.0, 5.0, 6.0, None, 8.0, 10.0],
            "x": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0],
            "y": [2.0, 4.0, 6.0, 8.0, 10.0, 12.0, 14.0, 16.0, 18.0, 20.0],
            "constant": [5.0] * 10,
        }
    )


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_pair_analysis_is_bounded_and_consistent_across_engines(backend: str, tmp_path: Path) -> None:
    frame = pair_samples()
    if backend == "pandas":
        engine: Any = PandasEngine()
        raw = frame
    elif backend == "polars":
        engine = PolarsEngine()
        raw = pl.from_pandas(frame)
    else:
        engine = DuckDBEngine()
        path = tmp_path / "pair-analysis-values.parquet"
        frame.to_parquet(path, index=False)
        raw = engine.read_file(str(path))

    schema = engine.schema(raw)
    meta = {str(column["name"]): dict(column) for column in schema}
    numeric_numeric = engine.pair_analysis(raw, meta["x"], meta["y"])
    assert numeric_numeric["kind"] == "numericNumeric"
    assert numeric_numeric["pearson"] == pytest.approx(1.0)
    assert numeric_numeric["spearman"] == pytest.approx(1.0)
    assert len(numeric_numeric["cells"]) <= numeric_numeric["gridBins"] ** 2
    assert numeric_numeric["pairCount"] == 10
    assert numeric_numeric["sampled"] is False
    assert numeric_numeric["sampleSize"] == 10

    categorical_numeric = engine.pair_analysis(raw, meta["category"], meta["amount"])
    assert categorical_numeric["kind"] == "categoricalNumeric"
    assert len(categorical_numeric["groups"]) <= 8
    assert [group["value"] for group in categorical_numeric["groups"]] == ["A", "B", "C", "D"]
    assert categorical_numeric["groups"][0]["value"] == "A"
    assert categorical_numeric["groups"][0]["count"] == 3
    assert categorical_numeric["groups"][0]["median"] == pytest.approx(2.0)
    assert categorical_numeric["missingCount"] == 2
    assert categorical_numeric["sampled"] is False
    assert categorical_numeric["sampleSize"] == 10

    categorical_categorical = engine.pair_analysis(raw, meta["category"], meta["region"])
    assert categorical_categorical["kind"] == "categoricalCategorical"
    assert len(categorical_categorical["cells"]) <= 64
    assert categorical_categorical["missingCount"] == 1
    assert categorical_categorical["sampled"] is False
    assert categorical_categorical["sampleSize"] == 10

    constant_pair = engine.pair_analysis(raw, meta["constant"], meta["x"])
    assert constant_pair["kind"] == "numericNumeric"
    assert constant_pair["pearson"] is None
    assert constant_pair["spearman"] is None
    assert constant_pair["pairCount"] == 10
    assert len(constant_pair["cells"]) <= constant_pair["gridBins"] ** 2

    serialized = json.dumps(
        [numeric_numeric, categorical_numeric, categorical_categorical, constant_pair],
        allow_nan=False,
    )
    assert len(serialized.encode("utf-8")) < 16_000


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_pair_analysis_computes_exact_full_frame_fast(backend: str, tmp_path: Path) -> None:
    rows = PAIR_ANALYSIS_SAMPLE_LIMIT + 10_000
    frame = pd.DataFrame(
        {
            "x": pd.Series(range(rows), dtype="float64"),
            "y": pd.Series((index % 977) * 0.5 for index in range(rows)),
        }
    )
    if backend == "pandas":
        engine: Any = PandasEngine()
        raw = frame
    elif backend == "polars":
        engine = PolarsEngine()
        raw = pl.from_pandas(frame)
    else:
        engine = DuckDBEngine()
        path = tmp_path / f"pair-analysis-{backend}-full.parquet"
        frame.to_parquet(path, index=False)
        raw = engine.read_file(str(path))

    meta = {str(column["name"]): dict(column) for column in engine.schema(raw)}
    started = time.perf_counter()
    analysis = engine.pair_analysis(raw, meta["x"], meta["y"])
    elapsed = time.perf_counter() - started
    assert analysis["pairCount"] == rows
    assert analysis["sampleSize"] == rows
    assert analysis["sampled"] is False
    assert elapsed < 1.0


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_data_health_scan_reports_value_patterns_with_valid_suggestions(backend: str, tmp_path: Path) -> None:
    manager = SessionManager()
    path = tmp_path / f"health-{backend}.parquet"
    write_frame(path, sample_frame(), backend)
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend=backend,
        page_size=10,
        mode="editing",
    )
    session_id = opened["metadata"]["sessionId"]
    try:
        capabilities = opened["metadata"]["capabilities"]
        assert capabilities["pairAnalysis"] is True
        assert capabilities["dataHealth"] is True
        response = manager.scan_data_health(session_id, 0, EMPTY_FILTER)
        assert response["kind"] == "dataHealth"
        assert response["revision"] == 0
        assert response["scannedRows"] == 20
        assert response["sampled"] is False
        findings = {finding["kind"]: finding for finding in response["findings"]}
        for kind in [
            "mixedDateFormats",
            "leadingTrailingWhitespace",
            "caseInconsistency",
            "constantColumn",
            "nearAllNull",
            "extremeOutliers",
            "candidatePrimaryKey",
        ]:
            assert kind in findings, (backend, kind, sorted(findings))
        assert findings["constantColumn"]["suggestedStep"]["kind"] == "dropColumns"
        assert findings["nearAllNull"]["suggestedStep"]["kind"] == "dropColumns"
        assert findings["leadingTrailingWhitespace"]["suggestedStep"]["kind"] == "stripText"
        assert findings["caseInconsistency"]["suggestedStep"]["kind"] == "lowerText"
        assert findings["mixedDateFormats"]["suggestedStep"]["kind"] == "castColumn"
        assert findings["extremeOutliers"]["suggestedStep"]["kind"] == "filterRows"
        assert findings["candidatePrimaryKey"]["suggestedStep"]["kind"] == "dropDuplicates"
        assert all(len(finding["examples"]) <= 5 for finding in response["findings"])
        assert len(response["findings"]) <= 256
        serialized = json.dumps(response, allow_nan=False)
        assert len(serialized.encode("utf-8")) < 32_000
        assert "topValues" not in serialized

        # Suggested steps bound cleanly through the real validator and preview path.
        outlier = findings["extremeOutliers"]
        preview = manager.preview_step(session_id, 0, outlier["suggestedStep"], 0, 10)
        assert preview["kind"] == "stepPreview"
        assert preview["diff"]["removedRows"] >= 1
        manager.discard_draft(session_id, preview["revision"], 0, 10)
    finally:
        manager.close_session(session_id, 0)


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_inspect_step_exposes_pipeline_waterfall_and_column_shifts(backend: str, tmp_path: Path) -> None:
    manager = SessionManager()
    path = tmp_path / f"inspect-shifts-{backend}.csv"
    path.write_text("name,amount\na,1\nb,\nc,3\nd,\n", encoding="utf-8")
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend=backend,
        page_size=10,
        mode="editing",
    )
    session_id = opened["metadata"]["sessionId"]
    revision = 0
    try:
        amount = column_reference(opened["metadata"]["schema"][1])
        first = manager.preview_step(
            session_id,
            revision,
            step(
                "filter-rows",
                "filterRows",
                filterModel={
                    "filters": [
                        {
                            "column": column_reference(opened["metadata"]["schema"][0]),
                            "type": "string",
                            "logic": "and",
                            "predicates": [{"kind": "predicate", "operator": "notEquals", "value": "d"}],
                        }
                    ],
                    "sort": [],
                },
            ),
            0,
            10,
        )
        revision = int(first["revision"])
        applied = manager.apply_draft(session_id, revision, 0, 10)
        revision = int(applied["revision"])
        second = manager.preview_step(
            session_id,
            revision,
            step(
                "fill-amount",
                "fillMissingValues",
                column=amount,
                replacement={"kind": "integer", "value": "0"},
            ),
            0,
            10,
        )
        revision = int(second["revision"])
        applied_second = manager.apply_draft(session_id, revision, 0, 10)
        revision = int(applied_second["revision"])
        inspection = manager.inspect_step(session_id, revision, "fill-amount", 0, 10)
        assert inspection["pipeline"] == {
            "sourceRows": 4,
            "steps": [
                {
                    "stepId": "filter-rows",
                    "stepIndex": 0,
                    "kind": "filterRows",
                    "inputRows": 4,
                    "outputRows": 3,
                },
                {
                    "stepId": "fill-amount",
                    "stepIndex": 1,
                    "kind": "fillMissingValues",
                    "inputRows": 3,
                    "outputRows": 3,
                },
            ],
        }
        assert inspection["shifts"]
        amount_shift = next(shift for shift in inspection["shifts"] if shift["column"] == "amount")
        assert amount_shift["inputCount"] == 3
        assert amount_shift["outputCount"] == 3
        assert amount_shift["inputNullRate"] == pytest.approx(1 / 3)
        assert amount_shift["outputNullRate"] == pytest.approx(0.0)
        assert amount_shift["nullRateDelta"] == pytest.approx(-1 / 3)
        assert amount_shift["inputDistribution"]["kind"] == "numeric"
        assert amount_shift["outputDistribution"]["kind"] == "numeric"
        assert len(json.dumps(inspection["shifts"], allow_nan=False)) < 32_000
    finally:
        manager.close_session(session_id, revision)


def test_bounded_pair_and_health_payloads_on_million_row_file(tmp_path: Path) -> None:
    manager = SessionManager()
    rows = 1_000_000
    path = tmp_path / "one-million-analytics.parquet"
    frame = pd.DataFrame(
        {
            "x": pd.Series(range(rows), dtype="float64"),
            "y": pd.Series((index % 977) * 0.5 for index in range(rows)),
            "label": pd.Categorical.from_codes(
                [index % 4 for index in range(rows)],
                categories=["alpha", "beta", "gamma", "delta"],
            ),
        }
    )
    frame.to_parquet(path, index=False)
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)},
        backend="polars",
        page_size=10,
    )
    session_id = opened["metadata"]["sessionId"]
    try:
        schema = opened["metadata"]["schema"]
        by_name = {column["name"]: column for column in schema}
        started = time.perf_counter()
        pair = manager.get_column_pair_analysis(session_id, 0, EMPTY_FILTER, [by_name["x"]["id"], by_name["y"]["id"]])
        pair_elapsed = time.perf_counter() - started
        assert pair["analysis"]["kind"] == "numericNumeric"
        assert pair["analysis"]["pairCount"] == rows
        assert pair["analysis"]["sampleSize"] == rows
        assert pair["analysis"]["sampled"] is False
        assert pair_elapsed < 1.0
        pair_bytes = len(json.dumps(pair, allow_nan=False).encode("utf-8"))
        assert pair_bytes < 16_000
        assert "rows" not in pair["analysis"]
        assert len(pair["analysis"]["cells"]) <= 144

        health = manager.scan_data_health(session_id, 0, EMPTY_FILTER)
        assert health["scannedRows"] == rows
        assert health["sampled"] is False
        health_bytes = len(json.dumps(health, allow_nan=False).encode("utf-8"))
        assert health_bytes < 64_000
        assert all(len(finding["examples"]) <= 5 for finding in health["findings"])
        assert len(health["findings"]) <= 256
    finally:
        manager.close_session(session_id, 0)


def test_polars_unsorted_view_avoids_sort_for_sorted_filter_views() -> None:
    engine = PolarsEngine()
    lazy = pl.DataFrame({"x": [3, 1, 2], "y": ["c", "a", "b"]}).lazy()
    sorted_view = engine.filter_view(lazy, {"filters": [], "sort": [{"column": "x", "direction": "asc"}]})
    unsorted = engine.unsorted_view(sorted_view)
    assert unsorted is not None
    assert "SORT" not in unsorted.explain()
    assert "SORT" in sorted_view.explain()
