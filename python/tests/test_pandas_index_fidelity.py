from __future__ import annotations

import io
import json
import os
from copy import deepcopy
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

import pandas as pd
import pytest

import openwrangler_runtime.session as session_runtime
from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines import EngineError
from openwrangler_runtime.engines.base import RowAxisExportPolicy
from openwrangler_runtime.engines.pandas_engine import PandasEngine
from openwrangler_runtime.export_target import _regular_file_identity
from openwrangler_runtime.lineage import source_lineage
from openwrangler_runtime.operations import validate_step
from openwrangler_runtime.session import SessionManager


def notebook_source() -> dict[str, str]:
    return {
        "kind": "notebookVariable",
        "label": "indexed_frame",
        "variableName": "indexed_frame",
        "uri": "file:///workspace/index-fidelity.ipynb",
    }


def open_frame(
    manager: SessionManager,
    monkeypatch: pytest.MonkeyPatch,
    frame: pd.DataFrame,
) -> dict[str, Any]:
    monkeypatch.setattr(session_runtime, "resolve_notebook_variable", lambda _source: frame)
    return manager.open_session(notebook_source(), backend="pandas", page_size=20, mode="editing")


def reserve_export_target(path: Path) -> dict[str, str]:
    path.touch(exist_ok=False)
    device, inode = _regular_file_identity(path)
    return {"device": str(device), "inode": str(inode)}


@pytest.mark.parametrize("shape", ["present", "empty", "missing"])
def test_parquet_integer_data_file_session_preserves_values_through_edit_and_export(tmp_path: Path, shape: str) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    signed = [-(2**63), None, 2**53 + 1, 2**63 - 1, 0]
    unsigned = [2**64 - 1, None, 2**53 + 1, 0, 1]
    nested = [[2**53, None], [2**53 + 1, None], None, [], [2**53 + 1, None]]
    records = [{"value": 2**53}, {"value": 2**53 + 1}, None, {"value": None}, {"value": 2**53 + 1}]
    if shape != "present":
        signed = unsigned = [] if shape == "empty" else [None] * 5
        nested = records = [] if shape == "empty" else [None] * 5
    table = pa.table(
        {
            "signed": pa.array(signed, type=pa.int64()),
            "unsigned": pa.array(unsigned, type=pa.uint64()),
            "nested": pa.array(nested, type=pa.list_(pa.int64())),
            "record": pa.array(records, type=pa.struct([("value", pa.int64())])),
        }
    )
    path = tmp_path / "integers.parquet"
    pq.write_table(table, path)
    before = path.read_bytes()
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)}, backend="pandas", mode="editing", page_size=10
    )
    session_id = str(opened["metadata"]["sessionId"])
    revision = 0
    try:
        loaded = manager.sessions[session_id].original[table.column_names]
        loaded_before = loaded.copy(deep=True)
        assert pa.Table.from_pandas(loaded, preserve_index=False).to_pydict() == table.to_pydict()
        assert [column["type"] for column in opened["metadata"]["schema"]] == ["integer", "integer", "list", "struct"]
        assert [row["values"][0]["raw"] for row in opened["page"]["rows"]] == [
            str(value) if value is not None and abs(value) > 2**53 - 1 else value for value in signed
        ]
        profiles = manager.get_summary(session_id, 0, {})["summaries"]
        assert [profile["type"] for profile in profiles] == ["integer", "integer", "list", "struct"]
        for position, (profile, values) in enumerate(zip(profiles, table.to_pydict().values(), strict=True)):
            cells = [row["values"][position] for row in opened["page"]["rows"]]
            expected_counts = {
                cell["display"]: values.count(value)
                for cell, value in zip(cells, values, strict=True)
                if value is not None
            }
            assert profile["nullCount"] == values.count(None) and profile["nanCount"] == 0
            assert profile["distinctCount"] == len(expected_counts)
            assert {item["value"]: item["count"] for item in profile["topValues"]} == expected_counts
        operation = {
            "id": "copy-exact",
            "kind": "cloneColumn",
            "params": {"column": {"id": "c:source:0", "name": "signed"}, "newName": "copy"},
        }
        preview = manager.preview_step(session_id, revision, operation, 0, 10)
        revision = preview["revision"]
        applied = manager.apply_draft(session_id, revision, 0, 10)
        revision = applied["revision"]
        expected = table.append_column("copy", table.column("signed"))
        scope: dict[str, Any] = {}
        exec(applied["code"], scope)
        generated = scope["clean_data"](loaded)
        assert pa.Table.from_pandas(generated, preserve_index=False).to_pydict() == expected.to_pydict()
        output = tmp_path / "export.parquet"
        response = manager.export_data(
            session_id,
            revision,
            str(output),
            {"format": "parquet", "rowAxisPolicy": "omit"},
            reserve_export_target(output),
        )
        assert response["kind"] == "dataExported"
        exported = pq.read_table(output)
        assert exported.to_pydict() == expected.to_pydict()
        assert [field.type for field in exported.schema] == [field.type for field in pq.read_table(path).schema] + [
            pa.int64()
        ]
        undone = manager.undo_step(session_id, revision, 0, 10)
        revision = undone["revision"]
        assert undone["page"] == opened["page"]
        pd.testing.assert_frame_equal(loaded, loaded_before)
    finally:
        manager.close_session(session_id, revision)
    assert path.read_bytes() == before


@pytest.mark.parametrize("container", ["list", "large-list", "fixed-list", "struct", "map", "no-null-list"])
def test_parquet_integer_containers_keep_native_children_and_siblings(tmp_path: Path, container: str) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    wide = 2**53 + 1
    dtype = pa.list_(pa.int64())
    values: Any = [[wide, None], [wide - 1, None]]
    empty: Any = []
    if container == "large-list":
        dtype = pa.large_list(pa.int64())
    elif container == "fixed-list":
        dtype = pa.list_(pa.int64(), 2)
        empty = [None, None]
    elif container == "no-null-list":
        values = [[wide, -wide], [wide - 1, -wide]]
    elif container == "struct":
        dtype = pa.struct([("integer", pa.int64()), ("floating", pa.float64()), ("decimal", pa.decimal128(10, 2))])
        values = [
            {"integer": wide, "floating": 1.25, "decimal": Decimal("1.25")},
            {"integer": wide - 1, "floating": 1.25, "decimal": Decimal("1.25")},
        ]
        empty = {"integer": None, "floating": None, "decimal": None}
    elif container == "map":
        dtype = pa.map_(pa.string(), pa.int64())
        values = [[("wide", wide), ("missing", None)], [("wide", wide - 1), ("missing", None)]]
    values.extend([empty, empty, values[0]])
    if container not in {"no-null-list", "fixed-list"}:
        values.append(None)
    table = pa.table(
        {
            "value": pa.array(values, type=dtype),
            "ordinary": pa.array([wide, -wide, 0, 1, 2, 3][: len(values)], type=pa.int64()),
        }
    )
    path = tmp_path / "container.parquet"
    pq.write_table(table, path)
    before = path.read_bytes()
    ordinary = pd.read_parquet(path)
    loaded = PandasEngine().read_file(str(path))
    assert isinstance(loaded["value"].dtype, pd.ArrowDtype)
    assert loaded["value"].array.__arrow_array__().to_pylist() == values
    pd.testing.assert_series_equal(loaded["ordinary"], ordinary["ordinary"])
    engine = PandasEngine()
    summary = engine.summaries(loaded)[0]
    cells = [row["values"][0] for row in engine.page(loaded, 0, len(values))["rows"]]
    expected_counts = {
        cell["display"]: values.count(value) for cell, value in zip(cells, values, strict=True) if value is not None
    }
    assert summary["nullCount"] == values.count(None) and summary["nanCount"] == 0
    assert summary["distinctCount"] == len(expected_counts)
    assert {item["value"]: item["count"] for item in summary["topValues"]} == expected_counts
    choices, truncated = engine.column_values(loaded, "value")
    assert not truncated
    assert {item["value"]: item["count"] for item in choices} == expected_counts
    loaded.index = pd.Index([9, 9, 2, 3, 7, 1][: len(values)], name="rows")
    original = loaded.copy(deep=True)
    assert engine.header_stats(loaded[["value"]])["duplicateRows"] == 2
    schema = engine.schema(loaded)
    lineage = source_lineage(schema)
    for kind in ("dropDuplicates", "markDuplicates"):
        params: dict[str, Any] = {"columns": [lineage[0]]}
        params.update({"keep": "first"} if kind == "dropDuplicates" else {"newColumn": "duplicate"})
        step = bind_step(validate_step({"id": kind, "kind": kind, "params": params}), schema, lineage)
        expected = (
            loaded.iloc[[0, 1, 2, *([5] if len(values) == 6 else [])]]
            if kind == "dropDuplicates"
            else loaded.assign(duplicate=[True, False, True, True, True, False][: len(values)])
        )
        scope: dict[str, Any] = {}
        exec(engine.compile_plan([step]), scope)
        for result in (engine.apply_transform(loaded, step), scope["clean_data"](loaded)):
            pd.testing.assert_frame_equal(result, expected)
        pd.testing.assert_frame_equal(loaded, original)
    output = tmp_path / "container-out.parquet"
    loaded.to_parquet(output, index=False)
    assert pq.read_table(output).to_pydict() == table.to_pydict()
    assert path.read_bytes() == before


@pytest.mark.parametrize("shape", ["present", "empty", "all-null"])
def test_parquet_timestamp_structs_preserve_native_types_through_session_and_export(tmp_path: Path, shape: str) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    dtype = pa.struct(
        [
            ("when", pa.timestamp("ns")),
            ("child", pa.struct([("when", pa.timestamp("ns", tz="UTC"))])),
            ("items", pa.list_(pa.timestamp("ns", tz="America/New_York"))),
            ("text", pa.string()),
        ]
    )
    values = [
        {"when": value, "child": {"when": value}, "items": [value, None], "text": "keep"} for value in [-1, 1, -1, None]
    ] + [None]
    if shape != "present":
        values = [] if shape == "empty" else [None] * 5
    index = pd.Index([7, 2, 7, 4, 1][: len(values)], name="source rows")
    ordinary = pd.DataFrame({"record": [None] * len(values), "ordinary": range(len(values))}, index=index)
    table = pa.Table.from_pandas(ordinary, preserve_index=True).set_column(0, "record", pa.array(values, type=dtype))
    path = tmp_path / "timestamps.parquet"
    pq.write_table(table, path)
    contents = path.read_bytes()
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "file", "path": str(path)}, backend="pandas", mode="editing", page_size=10
        )
        sid = opened["metadata"]["sessionId"]
        engine = manager.sessions[sid].engine
        loaded = engine.read_file(str(path))
        assert isinstance(loaded["record"].dtype, pd.ArrowDtype)
        assert loaded["record"].array.__arrow_array__() == table["record"]
        pd.testing.assert_index_equal(loaded.index, index)
        pd.testing.assert_series_equal(loaded["ordinary"], ordinary["ordinary"])
        summary = engine.summaries(loaded, [(0, "record")])[0]
        assert summary["nullCount"] == (1 if shape == "present" else len(values))
        assert summary["distinctCount"] == (3 if shape == "present" else 0)
        if shape == "present":
            assert opened["page"]["rows"][0]["values"][0]["raw"]["when"] == "1969-12-31T23:59:59.999999999"
        reference = {key: opened["metadata"]["schema"][0][key] for key in ("id", "name")}
        preview = manager.preview_step(
            sid, 0, {"id": "copy", "kind": "cloneColumn", "params": {"column": reference, "newName": "copy"}}, 0, 10
        )
        applied = manager.apply_draft(sid, preview["revision"], 0, 10)
        assert [row["id"] for row in applied["page"]["rows"]] == [row["id"] for row in opened["page"]["rows"]]
        namespace: dict[str, Any] = {}
        exec(applied["code"], namespace)
        generated = namespace["clean_data"](loaded)
        expected = table.append_column("copy", table["record"]).select(["record", "ordinary", "copy", "source rows"])
        assert pa.Table.from_pandas(generated, preserve_index=True).equals(expected, check_metadata=False)
        output = tmp_path / "output.parquet"
        manager.export_data(
            sid,
            applied["revision"],
            str(output),
            {"format": "parquet", "rowAxisPolicy": "preserve"},
            reserve_export_target(output),
        )
        assert pq.read_table(output).equals(expected, check_metadata=False)
        assert loaded["record"].array.__arrow_array__() == table["record"]
    finally:
        manager.close_all()
    assert not manager.sessions and path.read_bytes() == contents


@pytest.mark.parametrize("storage", ["timestamp", "map-sibling"])
def test_parquet_timestamp_struct_minimum_stays_stored_but_refuses_lossy_output(tmp_path: Path, storage: str) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    dtype = pa.struct([("when", pa.timestamp("ns", tz="America/New_York"))])
    array = pa.array([{"when": -1}, {"when": None}, {"when": -(2**63)}], type=dtype)
    if storage == "map-sibling":
        array = pa.array(
            [
                {"when": -1, "entries": [("k", -1)]},
                {"when": -1, "entries": None},
                {"when": -1, "entries": [("k", -(2**63))]},
            ],
            type=pa.struct([("when", pa.timestamp("ns")), ("entries", pa.map_(pa.string(), pa.timestamp("ns")))]),
        )
    table = pa.table({"record": array, "ordinary": [1, 2, 3]})
    path = tmp_path / "minimum.parquet"
    pq.write_table(table, path)
    contents = path.read_bytes()
    manager = SessionManager()
    try:
        opened = manager.open_session(
            {"kind": "file", "path": str(path)}, backend="pandas", mode="editing", page_size=2
        )
        sid = opened["metadata"]["sessionId"]
        engine = manager.sessions[sid].engine
        frame = engine.read_file(str(path))
        assert isinstance(frame["record"].dtype, pd.ArrowDtype)
        assert frame["record"].array.__arrow_array__() == table["record"]
        assert len(engine.page(frame, 0, 2)["rows"]) == 2
        assert len(engine.page(frame, 2, 1, column_projection=[(1, "ordinary")])["rows"]) == 1
        assert engine.summaries(frame, [(1, "ordinary")])[0]["distinctCount"] == 3
        for action in (
            lambda: engine.page(frame, 2, 1),
            lambda: engine.summaries(frame, [(0, "record")]),
            lambda: engine.column_values(frame, "record", search="1677"),
            lambda: engine.column_values(frame, "record"),
        ):
            with pytest.raises(ValueError, match="minimum nanosecond timestamp"):
                action()
        reference = {key: opened["metadata"]["schema"][0][key] for key in ("id", "name")}
        preview = manager.preview_step(
            sid, 0, {"id": "copy", "kind": "cloneColumn", "params": {"column": reference, "newName": "copy"}}, 0, 2
        )
        applied = manager.apply_draft(sid, preview["revision"], 0, 2)
        namespace: dict[str, Any] = {}
        exec(applied["code"], namespace)
        expected = table.append_column("copy", table["record"])
        assert pa.Table.from_pandas(namespace["clean_data"](frame), preserve_index=False).equals(
            expected, check_metadata=False
        )
        output = tmp_path / "preserved.parquet"
        manager.export_data(
            sid,
            applied["revision"],
            str(output),
            {"format": "parquet", "rowAxisPolicy": "omit"},
            reserve_export_target(output),
        )
        assert pq.read_table(output).equals(expected, check_metadata=False)
        csv = tmp_path / "refused.csv"
        identity = reserve_export_target(csv)
        csv.write_bytes(b"keep destination")
        with pytest.raises(ValueError, match="minimum nanosecond timestamp"):
            manager.export_data(
                sid,
                applied["revision"],
                str(csv),
                {
                    "format": "csv",
                    "rowAxisPolicy": "omit",
                    "delimiter": ",",
                    "quoteChar": '"',
                    "encoding": "utf-8",
                    "header": True,
                },
                identity,
            )
        assert csv.read_bytes() == b"keep destination"
        assert frame["record"].array.__arrow_array__() == table["record"]
        assert manager.sessions[sid].revision == applied["revision"]
    finally:
        manager.close_all()
    assert not manager.sessions and path.read_bytes() == contents

    # Scalar Arrow timestamps keep their existing exact tick-key path.
    scalar = pd.DataFrame(
        {"when": pd.arrays.ArrowExtensionArray(pa.array([-(2**63), None], type=pa.int64()).cast(pa.timestamp("ns")))}
    )
    assert engine.summaries(scalar)[0]["nullCount"] == 1
    assert engine.page(scalar, 0, 2)["rows"][0]["values"][0]["raw"] == "1677-09-21T00:12:43.145224192"


@pytest.mark.parametrize("list_kind", ["list", "large-list", "fixed-list", "map"])
def test_timestamp_struct_keys_respect_parent_masks_and_keep_native_rows(list_kind: str) -> None:
    import pyarrow as pa

    child_type = pa.timestamp("ns", tz="UTC")
    dtype = (
        pa.list_(child_type)
        if list_kind == "list"
        else pa.large_list(child_type)
        if list_kind == "large-list"
        else pa.list_(child_type, 1)
    )
    children = pa.array([[-(2**63)], [None], [-1], [-1]], type=dtype)
    if list_kind == "map":
        children = pa.array(
            [[("k", value)] for value in (-(2**63), None, -1, -1)], type=pa.map_(pa.string(), child_type)
        )
    array = pa.StructArray.from_arrays(
        [children, pa.array([-1] * 4, type=pa.timestamp("ns"))],
        names=["times", "when"],
        mask=pa.array([True, False, False, False]),
    )
    frame = pd.DataFrame(
        {"record": pd.arrays.ArrowExtensionArray(array), "ordinary": [1, 2, 3, 4]},
        index=pd.Index([7, 7, 2, 2], name="rows"),
    )
    engine = PandasEngine()
    page = engine.page(frame, 0, 4)
    assert page["rows"][0]["values"][0]["raw"] is None
    missing = [["k", None]] if list_kind == "map" else [None]
    text = "1969-12-31T23:59:59.999999999+00:00"
    present = [["k", text]] if list_kind == "map" else [text]
    assert page["rows"][1]["values"][0]["raw"]["times"] == missing
    assert page["rows"][2]["values"][0]["raw"]["times"] == present
    summary = engine.summaries(frame, [(0, "record")])[0]
    assert summary["nullCount"] == 1 and summary["distinctCount"] == 2
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    step = bind_step(
        validate_step({"id": "keep", "kind": "dropDuplicates", "params": {"columns": [lineage[0]], "keep": "first"}}),
        schema,
        lineage,
    )
    namespace: dict[str, Any] = {
        "_pandas_arrow_contains_ns_temporal": None,
        "_pandas_require_nested_timestamp_boxing": None,
    }
    exec(engine.compile_plan([step]), namespace)
    expected = frame.iloc[:3]
    for result in (engine.apply_transform(frame, step), namespace["clean_data"](frame)):
        pd.testing.assert_frame_equal(result, expected)
    assert pa.array(frame["record"]) == array


def test_timestamp_struct_boxing_guard_skips_unrelated_large_list(monkeypatch: pytest.MonkeyPatch) -> None:
    import pyarrow as pa
    import pyarrow.compute as pc

    from openwrangler_runtime.engines.pandas_engine import _pandas_require_nested_timestamp_boxing

    array = pa.StructArray.from_arrays(
        [pa.array([-1], type=pa.timestamp("ns")), pa.array([["unchanged"] * 10_000], type=pa.large_list(pa.string()))],
        names=["when", "payload"],
    )
    series = pd.Series(pd.arrays.ArrowExtensionArray(array))
    native_call = pc.call_function
    functions = []

    def selected_call(function: str, args: Any, *options: Any, **kwargs: Any) -> Any:
        functions.append(function)
        result = native_call(function, args, *options, **kwargs)
        if function == "struct_field":
            assert pa.types.is_timestamp(result.type), "The guard must not extract unrelated payload fields."
        return result

    monkeypatch.setattr(pc, "call_function", selected_call)
    _pandas_require_nested_timestamp_boxing(series)
    assert functions.count("struct_field") == 1 and "list_flatten" not in functions
    assert pa.array(series) == array


@pytest.mark.parametrize("kind", ["textLength", "byExample", "dropDuplicates", "duration-sibling"])
def test_pandas_timestamp_struct_string_and_key_consumers_refuse_minimum_in_generated_code(kind: str) -> None:
    import pyarrow as pa

    array = pa.array([{"when": -(2**63)}, {"when": None}], type=pa.struct([("when", pa.timestamp("ns"))]))
    if kind == "duration-sibling":
        array = pa.array(
            [{"when": -1, "elapsed": -(2**63)}, {"when": 1, "elapsed": None}],
            type=pa.struct([("when", pa.timestamp("ns")), ("elapsed", pa.duration("ns"))]),
        )
        kind = "dropDuplicates"
    frame = pd.DataFrame(
        {"record": pd.arrays.ArrowExtensionArray(array), "ordinary": [1, 2]}, index=pd.Index([7, 7], name="rows")
    )
    engine = PandasEngine()
    admitted = (
        frame.assign(record=pd.Series(["A", "B"], index=frame.index, dtype="string")) if kind == "byExample" else frame
    )
    schema = engine.schema(admitted)
    lineage = source_lineage(schema)
    params: dict[str, Any] = {"column": lineage[0]}
    if kind == "textLength":
        params["newColumn"] = "result"
    elif kind == "byExample":
        params = {
            "sourceColumns": [lineage[0]],
            "newColumn": "result",
            "examples": [
                {"inputs": ["A"], "output": "a"},
                {"inputs": ["B"], "output": "b"},
            ],
        }
    else:
        params = {"columns": [lineage[0]], "keep": "first"}
    step = bind_step(validate_step({"id": "check", "kind": kind, "params": params}), schema, lineage)
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([step]), namespace)
    if kind == "byExample":
        assert engine.apply_transform(admitted, step)["result"].tolist() == ["a", "b"]
        assert namespace["clean_data"](admitted)["result"].tolist() == ["a", "b"]
    executions = [lambda: namespace["clean_data"](frame)]
    if kind != "byExample":
        executions.append(lambda: engine.apply_transform(frame, step))
    for execute in executions:
        if kind == "byExample":
            with pytest.raises(TypeError, match="generated for text columns"):
                execute()
        else:
            with pytest.raises(ValueError, match="minimum nanosecond timestamp"):
                execute()
    assert pa.array(frame["record"]) == array
    assert frame["ordinary"].tolist() == [1, 2]
    pd.testing.assert_index_equal(frame.index, pd.Index([7, 7], name="rows"))


@pytest.mark.parametrize("family", ["bool8", "uuid"])
@pytest.mark.parametrize("shape", ["present", "empty", "all-null"])
@pytest.mark.parametrize("location", ["column", "index", "multi-index"])
@pytest.mark.parametrize("infer_string", [False, True])
def test_parquet_known_scalar_file_sessions_keep_logical_values_and_native_columns(
    tmp_path: Path, family: str, shape: str, location: str, infer_string: bool
) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    dtype = pa.bool8() if family == "bool8" else pa.uuid()
    values = [1, 0, -1, 2, None] if family == "bool8" else [UUID(int=1), UUID(int=2), UUID(int=0), UUID(int=1), None]
    if shape == "empty":
        values = []
    elif shape == "all-null":
        values = [None, None]
    logical_values = [None if value is None else (value != 0 if family == "bool8" else str(value)) for value in values]
    logical_dtype = "bool[pyarrow]" if family == "bool8" else "string[python]"
    wide_values = [2**64 - 1] * max(0, len(values) - 1) + ([None] if values else [])
    wide = pd.Index(pd.array(wide_values, dtype="UInt64"), name="wide")
    ordinary = pd.DataFrame(
        {
            "value": range(len(values)),
            "text": pd.Series(["text"] * max(0, len(values) - 1) + ([None] if values else []), dtype=object),
            "nullable": pd.Series([1] * len(values), dtype="Int64"),
            "category": pd.Categorical(["a"] * len(values), categories=["unused", "a"], ordered=True),
            "when": pd.date_range("2024-01-01", periods=len(values), tz="Europe/Berlin"),
        }
    )
    ordinary.attrs = {"unchanged": {"metadata": True}}
    if location == "multi-index":
        ordinary.index = pd.MultiIndex.from_arrays([wide, range(len(values))], names=["wide", "value"])
    elif location == "index":
        ordinary.index = pd.Index(range(len(values)), name="value")
    else:
        ordinary.index = wide
    table = pa.Table.from_pandas(ordinary, preserve_index=True)
    metadata = deepcopy(table.schema.pandas_metadata)
    field_name = "value" if location == "column" else metadata["index_columns"][-1]
    field_position = table.schema.get_field_index(field_name)
    array = pa.chunked_array([pa.array(values[:2], type=dtype), pa.array(values[2:], type=dtype)])
    table = table.set_column(field_position, pa.field(field_name, dtype), array)
    descriptor = next(column for column in metadata["columns"] if column["field_name"] == field_name)
    descriptor.update(numpy_type=str(pd.ArrowDtype(dtype)), pandas_type="object")
    table = table.replace_schema_metadata({**table.schema.metadata, b"pandas": json.dumps(metadata).encode()})
    path = tmp_path / "scalars.parquet"
    pq.write_table(table, path)
    before = path.read_bytes()
    manager = SessionManager()
    with pd.option_context("future.infer_string", infer_string):
        # The ordinary native read remains the owner of unrelated dtype/attrs behavior.
        buffer = io.BytesIO()
        ordinary.to_parquet(buffer, index=True)
        expected = pd.read_parquet(io.BytesIO(buffer.getvalue()))
        if location == "column":
            expected.isetitem(0, pd.array(logical_values, dtype=logical_dtype))
            if pd.api.types.is_float_dtype(expected.index.dtype):
                expected.index = pd.Index(pd.array(wide_values, dtype="uint64[pyarrow]"), name="wide")
        elif location == "index":
            expected.index = pd.Index(pd.array(logical_values, dtype=logical_dtype), name="value")
        else:
            wide_index = expected.index.get_level_values(0)
            if pd.api.types.is_float_dtype(wide_index.dtype):
                wide_index = pd.Index(pd.array(wide_values, dtype="uint64[pyarrow]"))
            expected.index = pd.MultiIndex.from_arrays(
                [wide_index, pd.array(logical_values, dtype=logical_dtype)],
                names=["wide", "value"],
            )
        opened = manager.open_session(
            {"kind": "file", "label": path.name, "path": str(path)}, backend="pandas", page_size=20
        )
        session_id = str(opened["metadata"]["sessionId"])
        try:
            loaded = manager.sessions[session_id].original
            pd.testing.assert_frame_equal(PandasEngine()._visible_frame(loaded), expected)
            expected_page = PandasEngine().page(expected, 0, 20)
            assert [(row["rowLabel"], row["values"]) for row in opened["page"]["rows"]] == [
                (row["rowLabel"], row["values"]) for row in expected_page["rows"]
            ]
            assert opened["metadata"]["rowAxis"]["levelNames"] == expected.index.names
        finally:
            manager.close_session(session_id, 0)
    assert path.read_bytes() == before


@pytest.mark.parametrize("family", ["bool8", "uuid"])
@pytest.mark.parametrize("invalid_dtype", ["not_a_dtype", "Int999"])
def test_parquet_known_scalar_reader_retains_unrelated_invalid_dtype_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, family: str, invalid_dtype: str
) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    dtype = pa.bool8() if family == "bool8" else pa.uuid()
    values = [1, None] if family == "bool8" else [UUID(int=1), None]
    source = pd.DataFrame({"value": pd.Series(pd.arrays.ArrowExtensionArray(pa.array(values, type=dtype)))})
    table = pa.Table.from_pandas(source)
    metadata = deepcopy(table.schema.pandas_metadata)
    metadata["columns"][0]["numpy_type"] = invalid_dtype
    table = table.replace_schema_metadata({**table.schema.metadata, b"pandas": json.dumps(metadata).encode()})
    path = tmp_path / "invalid.parquet"
    pq.write_table(table, path)
    before = path.read_bytes()
    with pytest.raises(TypeError) as native_error:
        pd.read_parquet(path)
    streams: list[Any] = []
    read_parquet = pd.read_parquet

    def observe_read(stream: Any, **kwargs: Any) -> Any:
        streams.append(stream)
        return read_parquet(stream, **kwargs)

    monkeypatch.setattr(pd, "read_parquet", observe_read)
    with pytest.raises(type(native_error.value)) as actual_error:
        PandasEngine().read_file(str(path))
    assert str(actual_error.value) == str(native_error.value)
    assert streams and all(stream.closed for stream in streams)
    assert path.read_bytes() == before


@pytest.mark.parametrize("dtype", ["Int64", "UInt64", "int64[pyarrow]", "uint64[pyarrow]", "Int8", "uint8[pyarrow]"])
@pytest.mark.parametrize("shape", ["present", "empty", "missing"])
def test_parquet_file_session_preserves_nullable_integer_index_values(tmp_path: Path, dtype: str, shape: str) -> None:
    if "8" in dtype:
        values = [0, None, 254, 255] if "u" in dtype.lower() else [-128, None, 126, 127]
    else:
        values = [2**64 - 1 if "u" in dtype.lower() else -(2**63), None, 2**53 + 1, 2**53]
    if shape == "empty":
        values = []
    elif shape == "missing":
        values = [None] * 4
    index = pd.Index(pd.array(values, dtype=dtype), name="account")
    source = pd.DataFrame({"value": range(len(index))}, index=index)
    path = tmp_path / "indexed.parquet"
    source.to_parquet(path)
    before = path.read_bytes()
    manager = SessionManager()
    opened = manager.open_session(
        {"kind": "file", "label": path.name, "path": str(path)}, backend="pandas", page_size=20
    )
    session_id = str(opened["metadata"]["sessionId"])
    try:
        assert opened["metadata"]["rowAxis"] == {"kind": "index", "levelNames": ["account"]}
        assert [column["name"] for column in opened["metadata"]["schema"]] == ["value"]
        assert [row["rowLabel"] for row in opened["page"]["rows"]] == [
            "null" if value is None else str(value) for value in values
        ]
        loaded = manager.sessions[session_id].original
        assert [None if pd.isna(value) else int(value) for value in loaded.index] == values
        assert pd.api.types.is_integer_dtype(loaded.index.dtype)
        assert loaded["value"].tolist() == source["value"].tolist()
        filtered = manager.get_page(
            session_id,
            0,
            0,
            20,
            {
                "filters": [
                    {
                        "column": "value",
                        "type": "integer",
                        "predicates": [{"kind": "predicate", "operator": "gt", "value": 0}],
                    }
                ],
                "sort": [{"column": "value", "direction": "desc", "nulls": "last"}],
            },
        )
        assert [row["rowLabel"] for row in filtered["page"]["rows"]] == [
            "null" if values[position] is None else str(values[position])
            for position in reversed(range(1, len(values)))
        ]
    finally:
        manager.close_session(session_id, 0)
    assert path.read_bytes() == before
    assert [None if pd.isna(value) else int(value) for value in source.index] == values


@pytest.mark.parametrize(
    "case",
    [
        "missing-before",
        "missing-after",
        "range",
        "ignored-range",
        "negative-range",
        "legacy",
        "duplicate-names",
        "data-collision",
        "dotted",
        "category",
        "timezone",
        "float-sign",
        "integer-data",
    ],
)
def test_parquet_index_repair_preserves_native_metadata_and_other_columns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    wide = pd.Index(pd.array([2**64 - 1, None, 2**53 + 1, 2**53], dtype="UInt64"), name="wide")
    source = pd.DataFrame(
        {"value": pd.array([1.5, 2.5, 3.5, 4.5], dtype="float32"), "text": ["a", None, "c", "d"]}, index=wide
    )
    if case == "duplicate-names":
        source.index = pd.MultiIndex.from_arrays([wide, wide], names=["same", "same"])
    elif case == "data-collision":
        source.index = wide.rename("value")
    elif case == "dotted":
        source["nested"] = [{"child": "unrelated data"}] * 4
        source.index = wide.rename("nested.child")
    elif case == "category":
        category = pd.CategoricalIndex(
            ["a", "b", None, "a"], categories=["unused", "b", "a"], ordered=True, name="category"
        )
        source.index = pd.MultiIndex.from_arrays([wide, category])
    elif case == "timezone":
        source.index = pd.MultiIndex.from_arrays(
            [wide, pd.date_range("2020-01-01", periods=4, tz="Europe/Berlin", name="when")]
        )
    elif case == "float-sign":
        source.index = pd.MultiIndex.from_arrays([wide, pd.Index([-0.0, 1.5, None, -2.5], name="float")])
    elif case == "integer-data":
        source["nested.child"] = pd.Series([2**63 - 1, None, 2**53 + 1, 0], index=wide, dtype=object)
        source["nested"] = [{"child": "unrelated data"}] * 4
    source.attrs = {"purpose": "preserved metadata"}
    table = pa.Table.from_pandas(source)
    metadata = deepcopy(table.schema.pandas_metadata)
    if case.startswith("missing-"):
        absent = deepcopy(metadata["columns"][-1])
        absent.update(name="old_index", field_name="old_index")
        metadata["columns"].append(absent)
        metadata["index_columns"].insert(0 if case == "missing-before" else 1, "old_index")
    elif case in {"range", "ignored-range", "negative-range"}:
        start, stop, step = (7, -1, -2) if case == "negative-range" else (7, 15 if case == "range" else 9, 2)
        metadata["index_columns"].insert(
            0, {"kind": "range", "name": "range", "start": start, "stop": stop, "step": step}
        )
    elif case == "legacy":
        for column in metadata["columns"]:
            column.pop("field_name")
    table = table.replace_schema_metadata({**table.schema.metadata, b"pandas": json.dumps(metadata).encode()})
    path = tmp_path / "metadata.parquet"
    pq.write_table(table, path)
    before = path.read_bytes()
    ordinary = pd.read_parquet(path)
    if case == "integer-data":
        field = table.schema.field("nested.child")
        ordinary["nested.child"] = pd.Series(
            table.column(field.name), dtype=pd.ArrowDtype(field.type), index=ordinary.index
        )
    exact_index = table.to_pandas(
        types_mapper=lambda dtype: pd.ArrowDtype(dtype) if pa.types.is_integer(dtype) else None
    ).index
    projected: list[list[str]] = []
    streams: list[Any] = []
    read_table = pq.read_table

    def observe_read(stream: Any, **kwargs: Any) -> Any:
        result = read_table(stream, **kwargs)
        if kwargs.get("columns") is not None:
            projected.append(result.column_names)
        if hasattr(stream, "closed"):
            streams.append(stream)
        return result

    monkeypatch.setattr(pq, "read_table", observe_read)
    loaded = PandasEngine().read_file(str(path))
    pd.testing.assert_index_equal(loaded.index, exact_index)
    pd.testing.assert_frame_equal(loaded.reset_index(drop=True), ordinary.reset_index(drop=True))
    assert loaded.attrs == ordinary.attrs == source.attrs
    expected_fields = [
        name
        for name in metadata["index_columns"]
        if isinstance(name, str)
        and table.schema.get_field_index(name) >= 0
        and pa.types.is_integer(table.schema.field(name).type)
    ]
    if case == "integer-data":
        expected_fields.append("nested.child")
    assert projected == [expected_fields]
    assert streams and all(stream.closed for stream in streams)
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    "index",
    [
        pd.RangeIndex(7, 15, 2, name="range"),
        pd.Index([1, 2, 3, 4], name="integer"),
        pd.Index([1.5, None, -0.0, 4.5], name="float"),
    ],
)
def test_parquet_reader_keeps_ordinary_index_storage_without_supplemental_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, index: pd.Index
) -> None:
    pq = pytest.importorskip("pyarrow.parquet")
    source = pd.DataFrame({"value": pd.array([1, None, 3, 4], dtype="Int64")}, index=index)
    source.attrs = {"unchanged": True}
    path = tmp_path / "ordinary.parquet"
    source.to_parquet(path)
    expected = pd.read_parquet(path)
    read_table = pq.read_table

    def forbid_supplemental_read(*args: Any, **kwargs: Any) -> Any:
        assert kwargs.get("columns") is None
        return read_table(*args, **kwargs)

    monkeypatch.setattr(pq, "read_table", forbid_supplemental_read)
    pd.testing.assert_frame_equal(PandasEngine().read_file(str(path)), expected)


@pytest.mark.parametrize(
    "descriptor", [{"kind": "unknown"}, {"kind": "range", "name": None, "start": 0, "stop": 2, "step": 0}]
)
def test_parquet_reader_retains_native_invalid_index_metadata_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, descriptor: dict[str, Any]
) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")
    table = pa.Table.from_pandas(
        pd.DataFrame({"value": [1, 2]}, index=pd.Index(pd.array([2**64 - 1, None], dtype="UInt64"), name="wide"))
    )
    metadata = table.schema.pandas_metadata
    metadata["index_columns"].insert(0, descriptor)
    table = table.replace_schema_metadata({**table.schema.metadata, b"pandas": json.dumps(metadata).encode()})
    path = tmp_path / "invalid.parquet"
    pq.write_table(table, path)
    before = path.read_bytes()
    streams: list[Any] = []
    read_parquet = pd.read_parquet

    def observe_read(stream: Any, **kwargs: Any) -> Any:
        streams.append(stream)
        return read_parquet(stream, **kwargs)

    monkeypatch.setattr(pd, "read_parquet", observe_read)
    with pytest.raises(ValueError):
        PandasEngine().read_file(str(path))
    assert streams and all(stream.closed for stream in streams)
    assert path.read_bytes() == before


@pytest.mark.parametrize(
    "source_type,phase",
    [
        ("integer-index", "after-main"),
        ("integer-index", "after-index"),
        ("integer-data", "after-main"),
        ("integer-data", "after-index"),
        ("bool8", "before-main"),
        ("bool8", "after-main"),
        ("uuid", "before-main"),
        ("uuid", "after-main"),
    ],
)
@pytest.mark.parametrize("change", ["rewrite", "replace"])
def test_parquet_reader_refuses_changes_between_reads_and_closes_descriptor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, source_type: str, phase: str, change: str
) -> None:
    pa = pytest.importorskip("pyarrow")
    pq = pytest.importorskip("pyarrow.parquet")

    def payload(offset: int) -> bytes:
        if source_type == "integer-data":
            table = pa.table(
                {
                    "value": pa.array([2**53 + 1 + offset, None, 2**53 + 3 + offset], type=pa.int64()),
                    "padding": ["A" * 65536] * 3,
                }
            )
            output = io.BytesIO()
            pq.write_table(table, output, compression=None, use_dictionary=False, write_statistics=False)
            return output.getvalue()
        if source_type == "integer-index":
            index = pd.Index(pd.array([2**53 + 1 + offset, None, 2**53 + 3 + offset], dtype="UInt64"), name="index")
            frame = pd.DataFrame(
                {"value": [11 + offset, 12 + offset, 13 + offset], "padding": ["A" * 65536] * 3}, index=index
            )
        else:
            dtype = pa.bool8() if source_type == "bool8" else pa.uuid()
            values = (
                [1 + offset, -1 - offset, None]
                if source_type == "bool8"
                else [UUID(int=1 + offset), UUID(int=2 + offset), None]
            )
            frame = pd.DataFrame(
                {
                    "value": pd.Series(pd.arrays.ArrowExtensionArray(pa.array(values, type=dtype))),
                    "padding": ["A" * 65536] * 3,
                }
            )
        output = io.BytesIO()
        frame.to_parquet(output, compression=None, use_dictionary=False, write_statistics=False)
        return output.getvalue()

    first, second = payload(0), payload(4)
    assert len(first) == len(second)
    path = tmp_path / "source.parquet"
    path.write_bytes(first)
    before = path.stat()
    replacement = tmp_path / "replacement.parquet"
    replacement.write_bytes(second)
    streams: list[Any] = []
    mutation_attempted = False
    mutation_denied = False

    def change_source() -> None:
        nonlocal mutation_attempted, mutation_denied
        mutation_attempted = True
        try:
            if change == "replace":
                os.replace(replacement, path)
            else:
                with path.open("r+b", buffering=0) as writer:
                    writer.write(second)
                    writer.truncate()
                    os.fsync(writer.fileno())
                os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        except PermissionError:
            if os.name != "nt":
                raise
            mutation_denied = True

    read_parquet = pd.read_parquet
    read_table = pq.read_table

    def after_main(stream: Any, **kwargs: Any) -> Any:
        if phase == "before-main":
            change_source()
        frame = read_parquet(stream, **kwargs)
        streams.append(stream)
        if phase == "after-main":
            change_source()
        return frame

    def after_index(stream: Any, **kwargs: Any) -> Any:
        table = read_table(stream, **kwargs)
        if phase == "after-index" and kwargs.get("columns") is not None:
            change_source()
        return table

    monkeypatch.setattr(pd, "read_parquet", after_main)
    monkeypatch.setattr(pq, "read_table", after_index)
    manager = SessionManager()
    try:
        result = manager.open_session({"kind": "file", "label": path.name, "path": str(path)}, backend="pandas")
    except EngineError as error:
        assert "Parquet source changed" in str(error)
        assert manager.sessions == {}
    else:
        try:
            assert mutation_denied
            assert path.read_bytes() == first
            rows = result["page"]["rows"]
            if source_type == "integer-index":
                assert [row["rowLabel"] for row in rows] == [str(2**53 + 1), "null", str(2**53 + 3)]
                expected_values = [11, 12, 13]
            elif source_type == "integer-data":
                expected_values = [str(2**53 + 1), None, str(2**53 + 3)]
            else:
                assert result["metadata"]["rowAxis"]["kind"] == "positional"
                assert [row["rowNumber"] for row in rows] == [0, 1, 2]
                assert all("rowLabel" not in row for row in rows)
                expected_values = (
                    [True, True, None] if source_type == "bool8" else [str(UUID(int=1)), str(UUID(int=2)), None]
                )
            assert [row["values"][0]["raw"] for row in rows] == expected_values
        finally:
            manager.close_session(str(result["metadata"]["sessionId"]), 0)
    assert mutation_attempted
    assert streams and all(stream.closed for stream in streams)


def test_named_index_metadata_and_labels_follow_the_exact_filtered_sorted_slice(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    frame = pd.DataFrame(
        [[10, 100, 2], [20, 200, 3], [30, 300, 1]],
        columns=pd.Index(["score", "score", 7], dtype="object"),
        index=pd.Index([101, 101, None], dtype="object", name="account"),
    )
    manager = SessionManager()
    opened = open_frame(manager, monkeypatch, frame)
    session_id = str(opened["metadata"]["sessionId"])

    assert opened["metadata"]["rowAxis"] == {"kind": "index", "levelNames": ["account"]}
    assert [column["name"] for column in opened["metadata"]["schema"]] == ["score", "score", "7"]
    assert [row["rowLabel"] for row in opened["page"]["rows"]] == ["101", "101", "null"]

    filtered = manager.get_page(
        session_id,
        0,
        0,
        20,
        {
            "logic": "and",
            "filters": [
                {
                    "column": "7",
                    "type": "integer",
                    "predicates": [{"kind": "predicate", "operator": "gt", "value": 1}],
                }
            ],
            "sort": [{"column": "7", "direction": "desc", "nulls": "last"}],
        },
    )

    assert filtered["metadata"]["rowAxis"] == {"kind": "index", "levelNames": ["account"]}
    assert [row["rowLabel"] for row in filtered["page"]["rows"]] == ["101", "101"]
    assert [row["rowNumber"] for row in filtered["page"]["rows"]] == [0, 1]
    assert frame.index.tolist() == [101, 101, None]
    manager.close_session(session_id, 0)


@pytest.mark.parametrize("family", ["timestamp", "duration"])
@pytest.mark.parametrize(
    "storage, levels",
    [
        ("arrow", 0),
        ("arrow", 1),
        ("arrow", 2),
        ("categorical", 0),
        ("categorical", 1),
        ("categorical", 2),
        ("dictionary", 0),
    ],
)
def test_page_row_labels_preserve_present_arrow_temporal_extrema(
    monkeypatch: pytest.MonkeyPatch, family: str, storage: str, levels: int
) -> None:
    import pyarrow as pa

    import openwrangler_runtime.engines.pandas_engine as pandas_runtime

    dtype = pa.timestamp("ns", tz="UTC") if family == "timestamp" else pa.duration("ns")
    ticks = [0, -(2**63), -(2**63) + 1, None, -(2**63), 0]
    if storage == "arrow":
        array = pa.chunked_array([pa.array(ticks[:3], type=dtype), pa.array(ticks[3:], type=dtype)])
        index = pd.Index(pd.array(array, dtype=pd.ArrowDtype(dtype)), name="time")
    else:
        categories = pa.array([0, -(2**63), -(2**63) + 1, 1], type=dtype)
        codes = [0, 1, 2, -1, 1, 0]
        if storage == "categorical":
            index = pd.CategoricalIndex(
                pd.Categorical.from_codes(codes, categories=pd.Index(pd.array(categories, dtype=pd.ArrowDtype(dtype)))),
                name="time",
            )
        else:
            dictionary = pa.DictionaryArray.from_arrays(
                pa.array([None if code == -1 else code for code in codes], type=pa.int8()), categories
            )
            index = pd.Index(pd.array(dictionary, dtype=pd.ArrowDtype(dictionary.type)), name="time")
    if levels:
        index = pd.MultiIndex.from_arrays([index] if levels == 1 else [["group"] * len(index), index])
    source = pd.DataFrame({"value": range(len(ticks))}, index=index)
    engine = PandasEngine()
    identified = engine.ensure_row_ids(source, "temporal-index")
    retained_index = identified.index
    before = identified.copy(deep=True)
    row_axis = engine.row_axis(identified)
    expected = [
        pandas_runtime._pandas_row_axis_label(value, row_axis, one_level_multi_index=levels == 1)
        for value in identified.index[1:4]
    ]
    exact = "1677-09-21T00:12:43.145224192+00:00" if family == "timestamp" else "-9223372036854775808 ns"
    expected[0] = "group · " + exact if levels == 2 else exact
    temporal_array = pandas_runtime._pandas_arrow_temporal_array

    def bounded_temporal_array(values: Any, **kwargs: Any) -> Any:
        assert len(values) <= 3
        return temporal_array(values, **kwargs)

    monkeypatch.setattr(pandas_runtime, "_pandas_arrow_temporal_array", bounded_temporal_array)
    page = engine.page(identified, 1, 3)
    assert [row["rowLabel"] for row in page["rows"]] == expected
    assert [row["rowNumber"] for row in page["rows"]] == [1, 2, 3]
    assert [row["id"] for row in page["rows"]] == [f"r:temporal-index:{position}" for position in [1, 2, 3]]
    assert [row["values"][0]["raw"] for row in page["rows"]] == [1, 2, 3]
    assert engine.page(identified, len(ticks), 3)["rows"] == []
    assert identified.index is retained_index
    pd.testing.assert_frame_equal(identified, before)
    pd.testing.assert_index_equal(source.index, index)


def test_positional_index_stays_positional_after_a_filtered_sort(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    frame = pd.DataFrame({"score": [10, 30, 20], "city": ["Oslo", "Rome", "Lima"]})
    manager = SessionManager()
    opened = open_frame(manager, monkeypatch, frame)
    session_id = str(opened["metadata"]["sessionId"])

    filtered = manager.get_page(
        session_id,
        0,
        0,
        20,
        {
            "logic": "and",
            "filters": [
                {
                    "column": "score",
                    "type": "integer",
                    "predicates": [{"kind": "predicate", "operator": "gt", "value": 10}],
                }
            ],
            "sort": [{"column": "score", "direction": "desc", "nulls": "last"}],
        },
    )

    assert filtered["metadata"]["rowAxis"] == {"kind": "positional", "levelNames": []}
    assert [row["values"][0]["display"] for row in filtered["page"]["rows"]] == ["30", "20"]
    assert all("rowLabel" not in row for row in filtered["page"]["rows"])
    assert isinstance(frame.index, pd.RangeIndex)
    assert frame.index.tolist() == [0, 1, 2]
    manager.close_session(session_id, 0)


def test_multiindex_survives_preview_inspection_apply_and_undo_without_becoming_columns(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    index = pd.MultiIndex.from_tuples(
        [("north", 2), ("south", 1)],
        names=["region", 2024],
    )
    frame = pd.DataFrame({"value": [20, 10]}, index=index)
    manager = SessionManager()
    opened = open_frame(manager, monkeypatch, frame)
    session_id = str(opened["metadata"]["sessionId"])

    assert opened["metadata"]["rowAxis"] == {
        "kind": "multiIndex",
        "levelNames": ["region", "2024"],
    }
    assert [row["rowLabel"] for row in opened["page"]["rows"]] == ["north · 2", "south · 1"]
    assert [column["name"] for column in opened["metadata"]["schema"]] == ["value"]

    preview = manager.preview_step(
        session_id,
        0,
        {
            "id": "reset-index",
            "kind": "customCode",
            "params": {"code": "result = df.reset_index(drop=True)"},
        },
        0,
        20,
    )
    assert preview["metadata"]["rowAxis"] == {"kind": "positional", "levelNames": []}
    assert all("rowLabel" not in row for row in preview["page"]["rows"])

    applied = manager.apply_draft(session_id, int(preview["revision"]), 0, 20)
    inspection = manager.inspect_step(session_id, int(applied["revision"]), "reset-index", 0, 20)
    assert inspection["inputRowAxis"] == {"kind": "multiIndex", "levelNames": ["region", "2024"]}
    assert inspection["outputRowAxis"] == {"kind": "positional", "levelNames": []}
    assert [row["rowLabel"] for row in inspection["inputPage"]["rows"]] == ["north · 2", "south · 1"]
    assert all("rowLabel" not in row for row in inspection["outputPage"]["rows"])

    undone = manager.undo_step(session_id, int(applied["revision"]), 0, 20)
    assert undone["metadata"]["rowAxis"] == {"kind": "multiIndex", "levelNames": ["region", "2024"]}
    assert [row["rowLabel"] for row in undone["page"]["rows"]] == ["north · 2", "south · 1"]
    assert frame.index.equals(index)
    manager.close_session(session_id, int(undone["revision"]))


@pytest.mark.parametrize("format_name", ["csv", "parquet"])
@pytest.mark.parametrize("policy", ["preserve", "omit"])
def test_pandas_export_requires_and_applies_the_explicit_index_policy(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    format_name: Literal["csv", "parquet"],
    policy: RowAxisExportPolicy,
) -> None:
    source = pd.DataFrame(
        {"amount": [10, 20]},
        index=pd.Index(["invoice-a", "invoice-b"], name="invoice_id"),
    )
    manager = SessionManager()
    opened = open_frame(manager, monkeypatch, source)
    session_id = str(opened["metadata"]["sessionId"])
    destination = tmp_path / f"indexed-{policy}.{format_name}"

    exported = manager.export_data(
        session_id,
        0,
        str(destination),
        (
            {
                "format": "csv",
                "delimiter": ",",
                "quoteChar": '"',
                "encoding": "utf-8",
                "header": True,
                "rowAxisPolicy": policy,
            }
            if format_name == "csv"
            else {"format": "parquet", "rowAxisPolicy": policy}
        ),
        reserve_export_target(destination),
    )

    assert exported["shape"] == {"rows": 2, "columns": 1}
    if format_name == "csv":
        loaded = pd.read_csv(destination, index_col=0 if policy == "preserve" else None)
    else:
        loaded = pd.read_parquet(destination)
    if policy == "preserve":
        assert loaded.index.tolist() == ["invoice-a", "invoice-b"]
        assert loaded.index.name == "invoice_id"
    else:
        assert isinstance(loaded.index, pd.RangeIndex)
        assert loaded.index.name is None
    assert loaded["amount"].tolist() == [10, 20]
    assert source.index.tolist() == ["invoice-a", "invoice-b"]
    assert source.index.name == "invoice_id"
    manager.close_session(session_id, 0)


def test_export_policy_is_mandatory_for_pandas_and_rejected_by_other_backends(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pandas_manager = SessionManager()
    opened = open_frame(
        pandas_manager,
        monkeypatch,
        pd.DataFrame({"value": [1]}, index=pd.Index(["source-row"], name="source_id")),
    )
    pandas_session_id = str(opened["metadata"]["sessionId"])
    with pytest.raises(EngineError, match="explicit preserve-or-omit"):
        pandas_manager.export_data(
            pandas_session_id,
            0,
            str(tmp_path / "missing.csv"),
            {"format": "csv", "delimiter": ",", "quoteChar": '"', "encoding": "utf-8", "header": True},
        )

    source_path = tmp_path / "polars.csv"
    source_path.write_text("value\n1\n", encoding="utf-8")
    polars_manager = SessionManager()
    polars_opened = polars_manager.open_session(
        {"kind": "file", "label": source_path.name, "path": str(source_path)},
        backend="polars",
    )
    with pytest.raises(EngineError, match="does not accept a Pandas row-axis policy"):
        polars_manager.export_data(
            str(polars_opened["metadata"]["sessionId"]),
            0,
            str(tmp_path / "polars-export.csv"),
            {
                "format": "csv",
                "delimiter": ",",
                "quoteChar": '"',
                "encoding": "utf-8",
                "header": True,
                "rowAxisPolicy": "preserve",
            },
        )
    pandas_manager.close_session(pandas_session_id, 0)
    polars_manager.close_session(str(polars_opened["metadata"]["sessionId"]), 0)


def test_row_axis_rejects_unbounded_levels_and_labels() -> None:
    engine = PandasEngine()
    excessive_levels = pd.MultiIndex.from_tuples([tuple(range(65))], names=[None] * 65)
    with pytest.raises(EngineError, match="at most 64 levels"):
        engine.row_axis(pd.DataFrame({"value": [1]}, index=excessive_levels))

    oversized = pd.DataFrame({"value": [1]}, index=pd.Index(["x" * 1_025], name="source"))
    identified = engine.ensure_row_ids(oversized, "oversized-index")
    with pytest.raises(EngineError, match="exceeds 1024 characters"):
        engine.page(identified, 0, 1)
