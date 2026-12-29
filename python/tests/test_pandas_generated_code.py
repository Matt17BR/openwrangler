"""Contract tests for readable, type-checked Pandas generated cleaning code."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa
import pytest
from generated_code_test_support import (
    assert_readable_python,
    assert_same_result,
    bind_plan,
    engine_for,
    execute_generated,
    load_generated_code_plans,
    source_frame,
)

from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines.pandas_engine import PandasEngine
from openwrangler_runtime.lineage import derive_lineage, source_lineage
from openwrangler_runtime.operations import validate_step

PLANS = load_generated_code_plans()
UNSUPPORTED_PANDAS_ONE_STEP = {"extractStructFields", "explodeList", "sqlQuery"}

# Per-operation line limits for fixtures/generated-code-plans.json across Pandas 2 and Pandas 3.
# Keep these close to current output so accidental generic-helper regressions fail loudly.
ONE_STEP_LINE_LIMITS: dict[str, int] = {
    "sortRows": 10,
    "filterRows": 14,
    "dropMissingRows": 12,
    "fillMissingValues": 12,
    "dropDuplicates": 18,
    "markDuplicates": 20,
    "selectColumns": 9,
    "dropColumns": 9,
    "renameColumn": 11,
    "cloneColumn": 11,
    "castColumn": 12,
    "formula": 10,
    "conditionalColumn": 18,
    "expression": 96,
    "textLength": 12,
    "oneHotEncode": 46,
    "multiLabelBinarize": 44,
    "findReplace": 12,
    "replaceMatches": 38,
    "stripText": 12,
    "splitText": 12,
    "splitTextColumns": 21,
    "extractRegexGroup": 21,
    "capitalizeText": 12,
    "lowerText": 12,
    "upperText": 12,
    "denseRank": 16,
    "minMaxScale": 28,
    "roundNumber": 21,
    "floorNumber": 13,
    "ceilNumber": 13,
    "formatDatetime": 13,
    "extractDatetimePart": 12,
    "truncateDatetime": 14,
    "dateDiff": 12,
    "dateAdd": 14,
    "convertTimezone": 12,
    "pivotLonger": 44,
    "pivotWider": 66,
    "lookupColumns": 152,
    "groupBy": 14,
    "byExample": 16,
    "customCode": 52,
    "sliceRows": 128,
    "appendFile": 98,
    "combineColumns": 38,
    "joinTables": 138,
    "windowFunction": 88,
    "binColumn": 42,
}

MULTI_STEP_LINE_LIMITS: dict[str, int] = {
    "tidy-customer-order": 24,
    "active-region-summary": 26,
    "tag-features": 66,
    "reshape-prices": 60,
    "chained-formula": 36,
    "window-analytics": 203,
}


def _resolve_names(value: Any, by_name: dict[str, dict[str, str]]) -> Any:
    if isinstance(value, list):
        return [_resolve_names(item, by_name) for item in value]
    if isinstance(value, dict):
        if set(value) == {"$col"}:
            return dict(by_name[value["$col"]])
        return {key: _resolve_names(item, by_name) for key, item in value.items()}
    return value


def _bind_steps(
    engine: PandasEngine, frame: pd.DataFrame, specs: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], Any]:
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    bound: list[dict[str, Any]] = []
    current = frame
    for index, spec in enumerate(specs):
        by_name = {str(entry["name"]): {"id": str(entry["id"]), "name": str(entry["name"])} for entry in lineage}
        params = _resolve_names(spec["params"], by_name)
        public = validate_step({"id": f"p{index + 1}", "kind": spec["kind"], "params": params})
        step = bind_step(public, schema, lineage)
        bound.append(step)
        current = engine.apply_transform(current, step)
        schema = engine.schema(current)
        lineage = derive_lineage(lineage, schema, step)
    return bound, current


def _compile_fn(code: str) -> Any:
    namespace: dict[str, Any] = {}
    exec(compile(code, "<pandas-generated-test>", "exec"), namespace, namespace)
    assert set(namespace) - {"__builtins__"} == {"clean_data"}
    return namespace["clean_data"]


@pytest.mark.parametrize("kind", [k for k in PLANS["oneStep"] if k not in UNSUPPORTED_PANDAS_ONE_STEP])
def test_one_step_pandas_code_matches_shape_and_line_budget(kind: str, tmp_path: Path) -> None:
    plan = PLANS["oneStep"][kind]
    engine = engine_for("pandas")
    frame = source_frame("pandas", plan.get("columns"))
    try:
        bound_steps, live = bind_plan(engine, frame, plan["steps"], "pandas")
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps, max_lines=ONE_STEP_LINE_LIMITS[kind])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("name", [plan["name"] for plan in PLANS["multiStep"]])
def test_multi_step_pandas_code_matches_shape_and_line_budget(name: str, tmp_path: Path) -> None:
    plan = next(item for item in PLANS["multiStep"] if item["name"] == name)
    engine = engine_for("pandas")
    frame = source_frame("pandas", plan.get("columns"))
    try:
        bound_steps, live = bind_plan(engine, frame, plan["steps"], "pandas")
        code = engine.compile_plan(bound_steps)
        assert_readable_python(code, bound_steps, max_lines=MULTI_STEP_LINE_LIMITS[name])
        generated = execute_generated(engine, frame, code, tmp_path)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("dtype", "nullable"),
    [
        ("int8", False),
        ("int16", False),
        ("int32", False),
        ("int64", False),
        ("uint8", False),
        ("uint16", False),
        ("uint32", False),
        ("uint64", False),
        ("Int8", True),
        ("Int16", True),
        ("Int32", True),
        ("Int64", True),
        ("UInt8", True),
        ("UInt16", True),
        ("UInt32", True),
        ("UInt64", True),
        ("int64[pyarrow]", True),
        ("uint64[pyarrow]", True),
    ],
)
def test_integer_family_generated_code_matches_live_for_every_width(dtype: str, nullable: bool) -> None:
    engine = PandasEngine()
    try:
        template = pd.DataFrame({"group": ["a", "a", "b"], "qty": pd.Series([2, 5, 10], dtype="int64")})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "qty"},
                                "type": "integer",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "gte", "value": 3}],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
            {
                "kind": "formula",
                "params": {
                    "leftColumn": {"$col": "qty"},
                    "operator": "add",
                    "value": "4",
                    "newColumn": "qty_plus",
                },
            },
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        values: list[Any] = [2, None, 10] if nullable else [2, 5, 10]
        member = pd.DataFrame({"group": ["a", "a", "b"], "qty": pd.Series(values, dtype=dtype)})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("dtype", ["float32", "float64", "Float32", "Float64", "float[pyarrow]", "double[pyarrow]"])
def test_float_family_generated_code_matches_live_for_every_width(dtype: str) -> None:
    engine = PandasEngine()
    try:
        template = pd.DataFrame({"price": pd.Series([1.25, float("nan"), 4.75], dtype="float64")})
        specs = [
            {"kind": "roundNumber", "params": {"column": {"$col": "price"}, "decimals": 1, "newColumn": "rounded"}},
            {"kind": "minMaxScale", "params": {"column": {"$col": "rounded"}, "newColumn": "scaled"}},
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pd.DataFrame({"price": pd.Series([1.25, None, 4.75], dtype=dtype)})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "dtype",
    ["object", pd.ArrowDtype(pa.decimal128(10, 2)), pd.ArrowDtype(pa.decimal128(18, 4))],
    ids=["object", "decimal128-10-2", "decimal128-18-4"],
)
def test_decimal_family_generated_code_matches_live_for_every_storage(dtype: Any) -> None:
    engine = PandasEngine()
    try:
        vals = [Decimal("1.25"), None, Decimal("9.50")]
        template = pd.DataFrame({"amount": pd.Series(vals, dtype=object)})
        specs = [
            {
                "kind": "fillMissingValues",
                "params": {"column": {"$col": "amount"}, "replacement": {"kind": "decimal", "value": "2.00"}},
            },
            {"kind": "roundNumber", "params": {"column": {"$col": "amount"}, "decimals": 1, "newColumn": "rounded"}},
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pd.DataFrame({"amount": pd.Series(vals, dtype=dtype)})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    ("dtype", "values"),
    [
        ("bool", [True, False, True]),
        ("boolean", [True, None, False]),
        ("bool[pyarrow]", [True, None, False]),
    ],
    ids=["bool", "boolean", "bool-pyarrow"],
)
def test_boolean_family_generated_code_matches_live_for_every_storage(dtype: str, values: list[Any]) -> None:
    engine = PandasEngine()
    try:
        template = pd.DataFrame({"active": pd.Series([True, False, True], dtype="bool")})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "active"},
                                "type": "boolean",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "equals", "value": True}],
                            }
                        ],
                        "sort": [],
                    }
                },
            }
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pd.DataFrame({"active": pd.Series(values, dtype=dtype)})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "dtype",
    ["object", "string", "string[pyarrow]", "category"],
    ids=["object-text", "string", "string-pyarrow", "category"],
)
def test_text_family_generated_code_matches_live_for_every_storage(dtype: str) -> None:
    engine = PandasEngine()
    try:
        template = pd.DataFrame({"tag": pd.Series(["alpha", None, "beta"], dtype="string")})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "tag"},
                                "type": "string",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "notEquals", "value": "beta"}],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
            {
                "kind": "upperText",
                "params": {"column": {"$col": "tag"}, "newColumn": "upper_tag"},
            },
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pd.DataFrame({"tag": pd.Series(["alpha", None, "beta"], dtype=dtype)})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize(
    "dtype",
    ["object", pd.ArrowDtype(pa.date32())],
    ids=["object-date", "date32-pyarrow"],
)
def test_date_family_generated_code_matches_live_for_every_storage(dtype: Any) -> None:
    engine = PandasEngine()
    try:
        rows = [date(2025, 1, 2), None, date(2025, 6, 7)]
        template = pd.DataFrame({"day": pd.Series(rows, dtype=object)})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "day"},
                                "type": "date",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "gte", "value": "2025-03-01"}],
                            }
                        ],
                        "sort": [],
                    }
                },
            }
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        member = pd.DataFrame({"day": pd.Series(rows, dtype=dtype)})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("tz", [None, "UTC"], ids=["naive", "utc"])
@pytest.mark.parametrize("unit", ["s", "ms", "us", "ns", "arrow-us"])
def test_datetime_family_generated_code_matches_live_for_every_unit(tz: str | None, unit: str) -> None:
    engine = PandasEngine()
    try:
        tzinfo = timezone.utc if tz else None
        rows = [datetime(2025, 1, 2, 3, 4, 5, tzinfo=tzinfo), None, datetime(2025, 6, 7, 8, 9, 10, tzinfo=tzinfo)]
        cutoff = "2025-03-01T00:00:00+00:00" if tz else "2025-03-01T00:00:00"
        template_dtype: Any = f"datetime64[us, {tz}]" if tz else "datetime64[us]"
        template = pd.DataFrame({"ts": pd.Series(rows, dtype=template_dtype)})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "ts"},
                                "type": "datetime",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "gte", "value": cutoff}],
                            }
                        ],
                        "sort": [],
                    }
                },
            },
            {
                "kind": "formatDatetime",
                "params": {"column": {"$col": "ts"}, "format": "%Y-%m-%d", "newColumn": "day"},
            },
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        if unit == "arrow-us":
            member_dtype: Any = pd.ArrowDtype(pa.timestamp("us", tz=tz))
        else:
            member_dtype = f"datetime64[{unit}, {tz}]" if tz else f"datetime64[{unit}]"
        member = pd.DataFrame({"ts": pd.Series(rows, dtype=member_dtype)})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


@pytest.mark.parametrize("unit", ["s", "ms", "us", "ns", "arrow-us"])
def test_duration_family_generated_code_matches_live_for_every_unit(unit: str) -> None:
    engine = PandasEngine()
    try:
        vals = [timedelta(seconds=5), None, timedelta(minutes=2)]
        template = pd.DataFrame({"elapsed": pd.Series(vals, dtype="timedelta64[us]")})
        specs = [
            {
                "kind": "filterRows",
                "params": {
                    "filterModel": {
                        "logic": "and",
                        "filters": [
                            {
                                "column": {"$col": "elapsed"},
                                "type": "duration",
                                "logic": "and",
                                "predicates": [{"kind": "predicate", "operator": "gt", "value": "00:00:30"}],
                            }
                        ],
                        "sort": [],
                    }
                },
            }
        ]
        bound, _ = _bind_steps(engine, template, specs)
        code = engine.compile_plan(bound)
        assert_readable_python(code, bound)
        clean_data = _compile_fn(code)

        if unit == "arrow-us":
            member_dtype: Any = pd.ArrowDtype(pa.duration("us"))
            series = pd.Series(vals, dtype=member_dtype)
        else:
            raw = np.array(
                [timedelta(seconds=5), np.timedelta64("NaT", unit), timedelta(minutes=2)], dtype=f"timedelta64[{unit}]"
            )
            series = pd.Series(raw)
        member = pd.DataFrame({"elapsed": series})
        _, live = _bind_steps(engine, member, specs)
        generated = clean_data(member)
        assert_same_result(engine, live, generated)
    finally:
        engine.close()


def test_generated_pandas_code_omits_defensive_preamble_and_reuses_across_numeric_types() -> None:
    engine = PandasEngine()
    try:
        source = pd.DataFrame({"revenue": pd.Series([10.5, 20.0], dtype="float64")})
        specs = [
            {
                "kind": "formula",
                "params": {
                    "leftColumn": {"$col": "revenue"},
                    "operator": "multiply",
                    "value": 1.15,
                    "newColumn": "projected_revenue",
                },
            }
        ]
        bound, _ = _bind_steps(engine, source, specs)
        code = engine.compile_plan(bound)
        assert "type_error" not in code
        assert "is_float_column" not in code
        assert "# Stop if" not in code
        assert len(code.splitlines()) <= 8
        clean_data = _compile_fn(code)
        reused = clean_data(pd.DataFrame({"revenue": pd.Series([10, 20], dtype="int64")}))
        assert reused["projected_revenue"].to_list() == pytest.approx([11.5, 23.0])
    finally:
        engine.close()


def test_compact_pandas_lookup_rejects_duplicate_and_non_copyable_columns(tmp_path: Path) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    engine = PandasEngine()
    try:
        bin_path = tmp_path / "bin.parquet"
        pq.write_table(
            pa.table([pa.array([1]), pa.array([b"xy"])], names=["id", "raw"]),
            bin_path,
        )
        src = pd.DataFrame({"id": pd.Series([1, 2], dtype="Int64")})
        schema = engine.schema(src)
        lineage = source_lineage(schema)
        step = bind_step(
            validate_step(
                {
                    "id": "l1",
                    "kind": "lookupColumns",
                    "params": {
                        "file": {"path": str(bin_path), "format": "parquet"},
                        "keys": [{"column": lineage[0], "lookupColumn": "id"}],
                        "columns": [{"lookupColumn": "raw", "newColumn": "raw"}],
                    },
                }
            ),
            schema,
            lineage,
        )
        code = engine.compile_plan([step])
        clean_data = _compile_fn(code)
        with pytest.raises(ValueError, match="can't be added"):
            clean_data(src)
        # Verify duplicate lookup column names are rejected even when a reader yields them.
        dup_path = tmp_path / "dup.parquet"
        pq.write_table(
            pa.table([pa.array([1]), pa.array(["a"]), pa.array(["b"])], names=["id", "val", "val"]), dup_path
        )
        dup_step = bind_step(
            validate_step(
                {
                    "id": "l2",
                    "kind": "lookupColumns",
                    "params": {
                        "file": {"path": str(dup_path), "format": "parquet"},
                        "keys": [{"column": lineage[0], "lookupColumn": "id"}],
                        "columns": [{"lookupColumn": "val", "newColumn": "val"}],
                    },
                }
            ),
            schema,
            lineage,
        )
        dup_code = engine.compile_plan([dup_step]).replace(
            "lookup = read_table(",
            "lookup = __dup_df # ",
        )
        ns: dict[str, Any] = {"__dup_df": pd.DataFrame([[1, "a", "b"]], columns=pd.Index(["id", "val", "val"]))}
        exec(dup_code, ns, ns)
        with pytest.raises(ValueError, match="more than one column named 'val'"):
            ns["clean_data"](src)
    finally:
        engine.close()


def test_compact_pandas_pivot_wider_excludes_internal_row_id_column() -> None:
    from openwrangler_runtime.engines.base import INTERNAL_ROW_ID_PREFIX, typed_selection_value

    engine = PandasEngine()
    try:
        src = pd.DataFrame(
            {
                "grp": pd.Series(["a", "a"], dtype="string"),
                "key": pd.Series(["x", "y"], dtype="string"),
                "val": pd.Series([1, 2], dtype="Int64"),
            }
        )
        schema = engine.schema(src)
        lineage = source_lineage(schema)
        step = bind_step(
            validate_step(
                {
                    "id": "p1",
                    "kind": "pivotWider",
                    "params": {
                        "namesFrom": lineage[1],
                        "valuesFrom": lineage[2],
                        "outputs": [
                            {"key": typed_selection_value("x", "string"), "name": "x_out"},
                            {"key": typed_selection_value("y", "string"), "name": "y_out"},
                        ],
                    },
                }
            ),
            schema,
            lineage,
        )
        assert step.get("_owCompactPivot") is True
        code = engine.compile_plan([step])
        assert INTERNAL_ROW_ID_PREFIX not in code
        clean_data = _compile_fn(code)
        result = clean_data(src)
        assert list(result.columns) == ["grp", "x_out", "y_out"]
        assert result["x_out"].to_list() == [1]
        assert result["y_out"].to_list() == [2]
    finally:
        engine.close()


def test_pandas_specialized_combine_replace_and_window_codegen() -> None:
    frame = pd.DataFrame(
        {
            "first": pd.Series(["Ann", pd.NA, "Cy"], dtype="string"),
            "last": pd.Series(["Lee", "Ng", pd.NA], dtype="string"),
            "score": pd.Series([10.0, 20.0, 30.0], dtype="float64"),
        }
    )
    engine = PandasEngine()
    try:
        schema = engine.schema(frame)
        lineage = source_lineage(schema)
        combine_empty = bind_step(
            validate_step(
                {
                    "id": "c1",
                    "kind": "combineColumns",
                    "params": {
                        "columns": [lineage[0], lineage[1]],
                        "delimiter": " ",
                        "nullHandling": "emptyString",
                        "newColumn": "full",
                    },
                }
            ),
            schema,
            lineage,
        )
        code = engine.compile_plan([combine_empty])
        assert "def combine_text" not in code
        assert "def combine_skip_nulls" not in code
        assert _compile_fn(code)(frame)["full"].tolist() == ["Ann Lee", " Ng", "Cy "]

        combine_prop = bind_step(
            validate_step(
                {
                    "id": "c2",
                    "kind": "combineColumns",
                    "params": {
                        "columns": [lineage[0], lineage[1]],
                        "delimiter": "-",
                        "nullHandling": "propagateNull",
                        "newColumn": "pair",
                    },
                }
            ),
            schema,
            lineage,
        )
        prop_code = engine.compile_plan([combine_prop])
        assert "def combine_text" not in prop_code
        prop_result = _compile_fn(prop_code)(frame)["pair"]
        assert prop_result.iloc[0] == "Ann-Lee"
        assert pd.isna(prop_result.iloc[1]) and pd.isna(prop_result.iloc[2])

        replace_step = bind_step(
            validate_step(
                {
                    "id": "r1",
                    "kind": "replaceMatches",
                    "params": {
                        "columns": [lineage[0]],
                        "find": "Ann",
                        "replacement": "Anna",
                        "matchCase": True,
                        "wholeCell": False,
                        "spelling": "portable",
                    },
                }
            ),
            schema,
            lineage,
        )
        replace_code = engine.compile_plan([replace_step])
        assert ".str.replace('Ann', 'Anna', regex=False)" in replace_code
        assert "def replace_text_matches" not in replace_code
        assert _compile_fn(replace_code)(frame)["first"].iloc[0] == "Anna"

        window_step = bind_step(
            validate_step(
                {
                    "id": "w1",
                    "kind": "windowFunction",
                    "params": {
                        "function": "lag",
                        "column": lineage[2],
                        "partitionBy": [],
                        "orderBy": [],
                        "offset": 1,
                        "newColumn": "prev_score",
                    },
                }
            ),
            schema,
            lineage,
        )
        window_code = engine.compile_plan([window_step])
        assert "def window_function" not in window_code
        assert ".shift(1)" in window_code
        win_result = _compile_fn(window_code)(frame)["prev_score"]
        assert pd.isna(win_result.iloc[0]) and win_result.iloc[1] == 10.0
    finally:
        engine.close()


def test_polars_and_duckdb_slice_and_join_codegen_avoid_internal_ow_prefixes() -> None:
    from openwrangler_runtime.engines.duckdb_engine import DuckDBEngine
    from openwrangler_runtime.engines.polars_engine import PolarsEngine

    pl_engine = PolarsEngine()
    try:
        slice_code = pl_engine.compile_plan(
            [{"id": "s1", "kind": "sliceRows", "params": {"mode": "sampleCount", "count": 2, "seed": 7}}]
        )
        assert "__ow_" not in slice_code
        assert "stratify_column" not in slice_code
    finally:
        pl_engine.close()

    db_engine = DuckDBEngine()
    try:
        last_code = db_engine.compile_plan([{"id": "s2", "kind": "sliceRows", "params": {"mode": "last", "count": 2}}])
        assert "def slice_rows" not in last_code
        sample_code = db_engine.compile_plan(
            [{"id": "s3", "kind": "sliceRows", "params": {"mode": "sampleCount", "count": 2, "seed": 7}}]
        )
        assert "__ow_" not in sample_code
        assert "stratify_column" not in sample_code
    finally:
        db_engine.close()
