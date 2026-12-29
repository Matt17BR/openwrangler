from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from math import isnan
from typing import Any

import pandas as pd
import polars as pl
import pytest

from openwrangler_runtime._column_binding import bind_step
from openwrangler_runtime.engines import EngineError, PandasEngine, PolarsEngine
from openwrangler_runtime.engines.base import INTERNAL_ROW_ID_PREFIX
from openwrangler_runtime.limits import MAX_VIEW_VALUE_TEXT_CHARACTERS
from openwrangler_runtime.lineage import derive_lineage, source_lineage
from openwrangler_runtime.operations import OperationError, operation_catalog, validate_step
from openwrangler_runtime.protocol_limits_generated import MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES

PRIVATE_COLUMN = f"{INTERNAL_ROW_ID_PREFIX}guessed"


@pytest.fixture(params=["pandas", "polars"])
def engine_and_frame(request, monkeypatch):
    records = {
        "group": ["a", "a", "b", "b"],
        "text": [" alpha-one ", "BETA-two", None, "alpha-one"],
        "tags": ["red|blue", "blue", None, "red"],
        "value": [1.2, 2.8, None, 2.8],
        "other": [2, 3, 4, 3],
        "date": ["2024-01-02", "2024-02-03", "2024-03-04", "2024-02-03"],
    }
    if request.param == "pandas":
        return PandasEngine(), pd.DataFrame(records)

    def fail_to_pandas(*_args, **_kwargs):
        raise AssertionError("Polars transformations must never convert to Pandas")

    monkeypatch.setattr(pl.DataFrame, "to_pandas", fail_to_pandas, raising=False)
    return PolarsEngine(), pl.DataFrame(records)


def step(step_id: str, kind: str, **params):
    return validate_step({"id": step_id, "kind": kind, "params": params})


def public_ref(identifier: str, name: str) -> dict[str, str]:
    return {"id": identifier, "name": name}


def bound_ref(identifier: str, name: str, position: int) -> dict[str, str | int]:
    return {"id": identifier, "name": name, "position": position}


def bound_step(step_id: str, kind: str, **params):
    return {"id": step_id, "kind": kind, "params": params}


def test_operation_registry_is_complete_and_validation_is_strict():
    catalog = operation_catalog()
    assert len(catalog) == 52
    assert {item["kind"] for item in catalog} >= {
        "sortRows",
        "fillMissingValues",
        "oneHotEncode",
        "groupBy",
        "denseRank",
        "markDuplicates",
        "conditionalColumn",
        "extractStructFields",
        "explodeList",
        "byExample",
        "customCode",
        "lookupColumns",
        "sliceRows",
        "combineColumns",
        "appendFile",
        "joinTables",
    }
    with pytest.raises(OperationError, match="Unsupported"):
        validate_step({"id": "bad", "kind": "unknown", "params": {}})
    with pytest.raises(OperationError, match="exactly one"):
        step(
            "bad-formula",
            "formula",
            leftColumn=public_ref("c:source:3", "value"),
            operator="add",
            newColumn="result",
        )
    with pytest.raises(OperationError, match="finite numeric value"):
        step(
            "bool-formula",
            "formula",
            leftColumn=public_ref("c:source:3", "value"),
            operator="add",
            value=True,
            newColumn="result",
        )


def test_explode_list_requires_one_public_column_reference() -> None:
    reference = public_ref("c:source:1", "*")
    assert step("explode", "explodeList", column=reference)["params"] == {"column": reference}
    for params in (
        {},
        {"column": "*"},
        {"column": reference, "recursive": True},
        {"column": public_ref("c:source:1", PRIVATE_COLUMN)},
    ):
        with pytest.raises(OperationError):
            step("invalid", "explodeList", **params)
    with pytest.raises(EngineError, match="compile"):
        PandasEngine().compile_plan([bound_step("explode", "explodeList", column=bound_ref("c:source:0", "items", 0))])


def test_extract_struct_fields_preserves_exact_names_and_bounds_the_ordered_outputs() -> None:
    fields = [
        {"field": "*", "newColumn": "literal star"},
        {"field": "^a.*$", "newColumn": " pattern "},
        {"field": "a.b", "newColumn": "😀" * 256},
        {"field": PRIVATE_COLUMN, "newColumn": "nested private-looking name"},
    ]
    params = {"column": public_ref("c:source:0", "record"), "fields": fields}
    assert step("extract", "extractStructFields", **params)["params"] == params
    maximum = [{"field": str(index), "newColumn": f"out {index}"} for index in range(64)]
    assert step("maximum", "extractStructFields", **{**params, "fields": maximum})["params"]["fields"] == maximum
    for invalid in ([], maximum + [{"field": "65", "newColumn": "out 65"}], {}, None):
        with pytest.raises(OperationError, match="between 1 and 64"):
            step("bad-fields", "extractStructFields", **{**params, "fields": invalid})
    for invalid in ({"field": "a"}, {"field": "a", "newColumn": "b", "path": True}, "a"):
        with pytest.raises(OperationError, match="field and newColumn"):
            step("bad-pair", "extractStructFields", **{**params, "fields": [invalid]})
    for key in ("field", "newColumn"):
        for invalid in ("", None, 1, "a\x00b", "a\rb", "a\nb", "\ud800", "😀" * 256 + "x"):
            with pytest.raises(OperationError, match=key):
                step("bad-name", "extractStructFields", **{**params, "fields": [{**fields[0], key: invalid}]})
        duplicate = [{"field": "a", "newColumn": "one"}, {"field": "b", "newColumn": "two"}]
        duplicate[1][key] = duplicate[0][key]
        with pytest.raises(OperationError, match=f"unique {key}"):
            step("duplicate", "extractStructFields", **{**params, "fields": duplicate})
    for override in (
        {"column": public_ref("c:source:0", PRIVATE_COLUMN)},
        {"fields": [{"field": "a", "newColumn": PRIVATE_COLUMN}]},
    ):
        with pytest.raises(OperationError, match="private row-identity prefix"):
            step("private", "extractStructFields", **{**params, **override})


@pytest.mark.parametrize("result_type,values", [("string", ("", "  ", None)), ("boolean", (False, True, None))])
def test_conditional_column_requires_every_explicit_typed_result(result_type: str, values: tuple[Any, ...]) -> None:
    params = {
        "column": public_ref("c:source:0", "value"),
        "columnType": "integer",
        "predicate": {"kind": "predicate", "operator": "isNull"},
        "newColumn": "label",
        "resultType": result_type,
        **dict(zip(("trueValue", "falseValue", "missingValue"), values, strict=True)),
    }
    assert step("conditional", "conditionalColumn", **params)["params"] == params
    for key in ("trueValue", "falseValue", "missingValue"):
        without_arm = {name: value for name, value in params.items() if name != key}
        with pytest.raises(OperationError, match="missing required parameters"):
            step("missing-arm", "conditionalColumn", **without_arm)
        for invalid in (1, {}, [], True if result_type == "string" else "false"):
            with pytest.raises(OperationError, match=f"{key} must be {result_type} or null"):
                step("invalid-arm", "conditionalColumn", **{**params, key: invalid})
    for key in ("resultType", "columnType"):
        with pytest.raises(OperationError, match=key):
            step("bad-type", "conditionalColumn", **{**params, key: []})
    with pytest.raises(OperationError, match="requires a secondValue"):
        step(
            "incomplete-between",
            "conditionalColumn",
            **{**params, "predicate": {"kind": "predicate", "operator": "between", "value": "1"}},
        )
    with pytest.raises(OperationError, match="unknown parameters"):
        step("extra-field", "conditionalColumn", **params, expression="value > 1")


def test_conditional_column_bounds_even_unused_text_results_in_unicode_code_points() -> None:
    params = {
        "column": public_ref("c:source:0", "value"),
        "columnType": "integer",
        "predicate": {"kind": "predicate", "operator": "isNull"},
        "newColumn": "label",
        "resultType": "string",
        "trueValue": "",
        "falseValue": None,
        "missingValue": "😀" * MAX_VIEW_VALUE_TEXT_CHARACTERS,
    }
    assert step("exact-bound", "conditionalColumn", **params)["params"] == params
    with pytest.raises(OperationError, match="65,536 Unicode code points"):
        step("too-long", "conditionalColumn", **{**params, "missingValue": params["missingValue"] + "x"})


def test_custom_code_uses_the_canonical_utf8_byte_limit() -> None:
    exact_ascii = "x" * MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES
    exact_multibyte = "é" * (MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES // 2)

    assert step("custom-ascii", "customCode", code=exact_ascii)["params"]["code"] == exact_ascii
    assert step("custom-multibyte", "customCode", code=exact_multibyte)["params"]["code"] == exact_multibyte
    for code in (exact_ascii + "x", exact_multibyte + "x"):
        with pytest.raises(OperationError, match=r"65,536 UTF-8 bytes"):
            step("custom-too-large", "customCode", code=code)
    for code in ("result = df\ud800", "result = df\udfff"):
        with pytest.raises(OperationError, match=r"valid Unicode text"):
            step("custom-invalid-unicode", "customCode", code=code)


def test_generated_code_imports_counter_only_for_categorical_encoding(engine_and_frame):
    engine, _frame = engine_and_frame
    plain_plan = [
        bound_step(
            "upper",
            "upperText",
            column=bound_ref("c:source:1", "text", 1),
            newColumn="upper_text",
        )
    ]
    encoded_plan = [
        bound_step(
            "one-hot",
            "oneHotEncode",
            columns=[bound_ref("c:source:0", "group", 0)],
            prefixSeparator="_",
            dropOriginal=True,
        )
    ]

    plain_code = engine.compile_plan(plain_plan)
    assert "from collections import Counter" not in plain_code
    assert "from collections import Counter" in engine.compile_plan(encoded_plan)


@pytest.mark.parametrize(
    "operation",
    [
        {
            "id": "sort",
            "kind": "sortRows",
            "params": {"rules": [{"column": "value", "direction": "asc", "nulls": "last"}]},
        },
        {
            "id": "filter",
            "kind": "filterRows",
            "params": {
                "filterModel": {
                    "filters": [
                        {
                            "column": "value",
                            "type": "integer",
                            "predicates": [{"kind": "predicate", "operator": "gt", "value": 1}],
                        }
                    ],
                    "sort": [],
                }
            },
        },
        {"id": "missing", "kind": "dropMissingRows", "params": {"columns": ["value"]}},
        {"id": "duplicates", "kind": "dropDuplicates", "params": {"columns": ["value"]}},
    ],
)
def test_row_order_operations_reject_name_only_transform_columns(operation) -> None:
    with pytest.raises(OperationError, match="column reference"):
        validate_step(operation)


@pytest.mark.parametrize(
    "replacement",
    [
        {"kind": "mean"},
        {"kind": "median"},
        {"kind": "mostFrequent"},
        {"kind": "string", "value": ""},
        {"kind": "integer", "value": "99999999999999999999999999999999999999"},
        {"kind": "float", "value": "-1.25e+3"},
        {"kind": "decimal", "value": "0.00000000000000000000000000000000000001"},
        {"kind": "boolean", "value": True},
        {"kind": "date", "value": "2024-02-29"},
        {"kind": "datetime", "value": "2026-08-05T18:20:00+02:00"},
    ],
)
def test_fill_missing_validation_accepts_exact_typed_replacements(replacement: dict[str, Any]) -> None:
    validated = step(
        "fill",
        "fillMissingValues",
        column=public_ref("c:source:3", "value"),
        replacement=replacement,
    )

    assert validated["params"]["replacement"] == replacement


def test_fill_missing_validation_preserves_ordered_fallback_references() -> None:
    replacement = {
        "kind": "fallbackColumns",
        "columns": [
            public_ref("c:source:4", "secondary"),
            public_ref("c:source:5", "last resort"),
        ],
    }

    validated = step(
        "fill-from-columns",
        "fillMissingValues",
        column=public_ref("c:source:3", "value"),
        replacement=replacement,
    )

    assert validated["params"]["replacement"] == replacement


def test_fill_missing_validation_preserves_directional_order_and_gap_limit() -> None:
    replacement = {
        "kind": "directional",
        "direction": "forward",
        "orderBy": [
            {
                "column": public_ref("c:source:0", "group"),
                "direction": "asc",
                "nulls": "last",
            },
            {
                "column": public_ref("c:source:1", "sequence"),
                "direction": "desc",
                "nulls": "first",
            },
        ],
        "maxGap": 2,
    }

    validated = step(
        "directional-fill",
        "fillMissingValues",
        column=public_ref("c:source:3", "value"),
        replacement=replacement,
    )

    assert validated["params"]["replacement"] == replacement


def test_fill_missing_validation_preserves_grouped_statistic_keys() -> None:
    replacement = {
        "kind": "groupedStatistic",
        "statistic": "median",
        "keys": [
            public_ref("c:source:0", "region"),
            public_ref("c:source:1", "date"),
        ],
    }

    validated = step(
        "grouped-fill",
        "fillMissingValues",
        column=public_ref("c:source:3", "value"),
        replacement=replacement,
    )

    assert validated["params"]["replacement"] == replacement


@pytest.mark.parametrize(
    "replacement",
    [
        {"kind": "groupedStatistic", "statistic": "median", "keys": []},
        {
            "kind": "groupedStatistic",
            "statistic": "future",
            "keys": [public_ref("c:source:0", "region")],
        },
        {
            "kind": "groupedStatistic",
            "statistic": "median",
            "keys": [public_ref("c:source:0", "region"), public_ref("c:source:0", "region")],
        },
        {
            "kind": "groupedStatistic",
            "statistic": "median",
            "keys": [public_ref("c:source:3", "value")],
        },
        {
            "kind": "groupedStatistic",
            "statistic": "median",
            "keys": [public_ref("c:source:0", "region")],
            "extra": True,
        },
    ],
)
def test_fill_missing_validation_rejects_invalid_grouped_statistics(replacement: dict[str, Any]) -> None:
    with pytest.raises(OperationError):
        step(
            "bad-grouped-fill",
            "fillMissingValues",
            column=public_ref("c:source:3", "value"),
            replacement=replacement,
        )


@pytest.mark.parametrize(
    "replacement",
    [
        {"kind": "directional", "direction": "forward", "orderBy": []},
        {
            "kind": "directional",
            "direction": "sideways",
            "orderBy": [
                {
                    "column": public_ref("c:source:0", "group"),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
        },
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": public_ref("c:source:0", "group"),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
            "maxGap": True,
        },
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": public_ref("c:source:0", "group"),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
            "maxGap": 0,
        },
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": public_ref("c:source:0", "group"),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
            "maxGap": 1_000_001,
        },
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": public_ref("c:source:0", "group"),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
            "extra": True,
        },
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": public_ref("c:source:0", "group"),
                    "direction": "asc",
                    "nulls": "last",
                },
                {
                    "column": public_ref("c:source:0", "group"),
                    "direction": "desc",
                    "nulls": "first",
                },
            ],
        },
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [
                {
                    "column": public_ref("c:source:3", "value"),
                    "direction": "asc",
                    "nulls": "last",
                }
            ],
        },
        {
            "kind": "directional",
            "direction": "forward",
            "orderBy": [{"column": "group", "direction": "asc", "nulls": "last"}],
        },
    ],
)
def test_fill_missing_validation_rejects_invalid_directional_replacements(
    replacement: dict[str, Any],
) -> None:
    with pytest.raises(OperationError):
        step(
            "bad-directional-fill",
            "fillMissingValues",
            column=public_ref("c:source:3", "value"),
            replacement=replacement,
        )


@pytest.mark.parametrize(
    "replacement",
    [
        {"kind": "fallbackColumns", "columns": []},
        {
            "kind": "fallbackColumns",
            "columns": [public_ref("c:fallback", "fallback"), public_ref("c:fallback", "fallback")],
        },
        {
            "kind": "fallbackColumns",
            "columns": [public_ref(f"c:fallback:{index}", f"fallback_{index}") for index in range(65)],
        },
        {
            "kind": "fallbackColumns",
            "columns": [public_ref("c:source:3", "value")],
        },
    ],
)
def test_fill_missing_validation_rejects_invalid_fallback_references(replacement: dict[str, Any]) -> None:
    with pytest.raises(OperationError):
        step(
            "bad-fallback-fill",
            "fillMissingValues",
            column=public_ref("c:source:3", "value"),
            replacement=replacement,
        )


@pytest.mark.parametrize(
    "replacement",
    [
        {"kind": "mean", "value": 1},
        {"kind": "median", "value": 1},
        {"kind": "mostFrequent", "value": "x"},
        {"kind": "integer", "value": "01"},
        {"kind": "integer", "value": "100000000000000000000000000000000000000"},
        {"kind": "float", "value": "NaN"},
        {"kind": "decimal", "value": "999999999999999999999999999999999999999"},
        {"kind": "boolean", "value": "true"},
        {"kind": "date", "value": "2023-02-29"},
        {"kind": "datetime", "value": "2026-08-05T25:00"},
        {"kind": "future", "value": "x"},
        {"kind": "string", "value": "x", "extra": True},
    ],
)
def test_fill_missing_validation_rejects_ambiguous_or_out_of_range_values(replacement: dict[str, Any]) -> None:
    with pytest.raises(OperationError):
        step(
            "bad-fill",
            "fillMissingValues",
            column=public_ref("c:source:3", "value"),
            replacement=replacement,
        )


@pytest.mark.parametrize(
    ("kind", "params"),
    [
        ("oneHotEncode", {"columns": ["group"]}),
        ("fillMissingValues", {"column": "value", "replacement": {"kind": "median"}}),
        ("multiLabelBinarize", {"column": "tags", "delimiter": "|"}),
        ("findReplace", {"column": "text", "find": "a", "replacement": "b"}),
        ("stripText", {"column": "text"}),
        ("splitText", {"column": "text", "delimiter": "-", "index": 0, "newColumn": "part"}),
        ("splitTextColumns", {"column": "text", "delimiter": "-", "newColumns": ["first", "second"]}),
        ("capitalizeText", {"column": "text"}),
        ("lowerText", {"column": "text"}),
        ("upperText", {"column": "text"}),
        ("minMaxScale", {"column": "value"}),
        ("denseRank", {"column": "value", "direction": "asc", "newColumn": "ranked"}),
        ("roundNumber", {"column": "value"}),
        ("floorNumber", {"column": "value"}),
        ("ceilNumber", {"column": "value"}),
        ("formatDatetime", {"column": "date", "format": "%Y"}),
        ("extractDatetimePart", {"column": "date", "part": "year"}),
        ("truncateDatetime", {"column": "date", "part": "month"}),
        ("dateAdd", {"column": "date", "amount": 1, "unit": "day"}),
        ("convertTimezone", {"column": "date", "timezone": "UTC"}),
        (
            "dateDiff",
            {"startColumn": "date", "endColumn": "date", "unit": "day", "newColumn": "gap"},
        ),
    ],
)
def test_value_operations_reject_legacy_name_only_columns(kind: str, params: dict[str, Any]) -> None:
    with pytest.raises(OperationError, match="column reference"):
        validate_step({"id": f"legacy-{kind}", "kind": kind, "params": params})


def test_public_validation_rejects_repeated_one_hot_identities() -> None:
    group = public_ref("c:source:0", "group")

    with pytest.raises(OperationError, match="contains duplicate column identities"):
        step("duplicate-hot", "oneHotEncode", columns=[group, group])


def test_public_validation_scopes_nested_row_reference_uniqueness() -> None:
    value = public_ref("c:source:3", "value")
    rule = {"column": value, "direction": "asc", "nulls": "last"}
    column_filter = {
        "column": value,
        "type": "float",
        "predicates": [{"kind": "predicate", "operator": "gt", "value": 1}],
    }

    with pytest.raises(OperationError, match="sortRows.rules contains duplicate column identities"):
        step("duplicate-sort", "sortRows", rules=[rule, rule])
    with pytest.raises(OperationError, match="filterRows.filterModel.filters contains duplicate column identities"):
        step(
            "duplicate-filter",
            "filterRows",
            filterModel={"filters": [column_filter, column_filter], "sort": []},
        )
    with pytest.raises(OperationError, match="filterRows.filterModel.sort contains duplicate column identities"):
        step(
            "duplicate-filter-sort",
            "filterRows",
            filterModel={"filters": [], "sort": [rule, rule]},
        )

    normalized = step(
        "shared-filter-sort",
        "filterRows",
        filterModel={"filters": [column_filter], "sort": [rule]},
    )
    assert normalized["params"]["filterModel"]["filters"][0]["column"] == value
    assert normalized["params"]["filterModel"]["sort"][0]["column"] == value


def test_optional_row_column_lists_have_strict_empty_semantics() -> None:
    missing = validate_step({"id": "missing", "kind": "dropMissingRows", "params": {"columns": [], "how": "any"}})
    omitted = validate_step({"id": "all", "kind": "dropMissingRows", "params": {}})

    assert missing["params"]["columns"] == []
    assert "columns" not in omitted["params"]
    with pytest.raises(OperationError, match="non-empty array"):
        validate_step({"id": "duplicates", "kind": "dropDuplicates", "params": {"columns": []}})


@pytest.mark.parametrize(
    ("kind", "params"),
    [
        (
            "sortRows",
            {
                "rules": [
                    {
                        "column": public_ref("private", PRIVATE_COLUMN),
                        "direction": "asc",
                        "nulls": "last",
                    }
                ]
            },
        ),
        (
            "filterRows",
            {
                "filterModel": {
                    "filters": [
                        {
                            "column": public_ref("private", PRIVATE_COLUMN),
                            "type": "string",
                            "predicates": [{"kind": "predicate", "operator": "equals", "value": "x"}],
                        }
                    ],
                    "sort": [],
                }
            },
        ),
        ("dropMissingRows", {"columns": [public_ref("private", PRIVATE_COLUMN)]}),
        ("dropDuplicates", {"columns": [public_ref("private", PRIVATE_COLUMN)]}),
        ("selectColumns", {"columns": [public_ref("private", PRIVATE_COLUMN)]}),
        ("dropColumns", {"columns": [public_ref("private", PRIVATE_COLUMN)]}),
        (
            "renameColumn",
            {"column": public_ref("c:source:0", "value"), "newName": PRIVATE_COLUMN},
        ),
        (
            "cloneColumn",
            {"column": public_ref("c:source:0", "value"), "newName": PRIVATE_COLUMN},
        ),
        ("castColumn", {"column": public_ref("private", PRIVATE_COLUMN), "dtype": "float"}),
        (
            "fillMissingValues",
            {
                "column": public_ref("c:source:3", "value"),
                "replacement": {
                    "kind": "directional",
                    "direction": "forward",
                    "orderBy": [
                        {
                            "column": public_ref("private", PRIVATE_COLUMN),
                            "direction": "asc",
                            "nulls": "last",
                        }
                    ],
                },
            },
        ),
        (
            "formula",
            {
                "leftColumn": public_ref("private", PRIVATE_COLUMN),
                "operator": "add",
                "value": 1,
                "newColumn": "result",
            },
        ),
        (
            "textLength",
            {"column": public_ref("c:source:0", "value"), "newColumn": PRIVATE_COLUMN},
        ),
        ("oneHotEncode", {"columns": [public_ref("private", PRIVATE_COLUMN)]}),
        (
            "multiLabelBinarize",
            {"column": public_ref("c:source:2", "tags"), "delimiter": "|", "prefix": PRIVATE_COLUMN},
        ),
        ("findReplace", {"column": public_ref("private", PRIVATE_COLUMN), "find": "a", "replacement": "b"}),
        ("stripText", {"column": public_ref("private", PRIVATE_COLUMN)}),
        (
            "splitText",
            {
                "column": public_ref("private", PRIVATE_COLUMN),
                "delimiter": "-",
                "index": 0,
                "newColumn": "part",
            },
        ),
        ("capitalizeText", {"column": public_ref("private", PRIVATE_COLUMN)}),
        ("lowerText", {"column": public_ref("private", PRIVATE_COLUMN)}),
        ("upperText", {"column": public_ref("private", PRIVATE_COLUMN)}),
        ("minMaxScale", {"column": public_ref("private", PRIVATE_COLUMN)}),
        ("denseRank", {"column": public_ref("private", PRIVATE_COLUMN), "direction": "asc", "newColumn": "ranked"}),
        ("denseRank", {"column": public_ref("c:source:3", "value"), "direction": "asc", "newColumn": PRIVATE_COLUMN}),
        (
            "roundNumber",
            {"column": public_ref("c:source:3", "value"), "newColumn": PRIVATE_COLUMN},
        ),
        ("floorNumber", {"column": public_ref("private", PRIVATE_COLUMN)}),
        ("ceilNumber", {"column": public_ref("private", PRIVATE_COLUMN)}),
        ("formatDatetime", {"column": public_ref("private", PRIVATE_COLUMN), "format": "%Y"}),
        (
            "groupBy",
            {
                "keys": [public_ref("c:source:0", "group")],
                "aggregations": [
                    {"column": public_ref("private", PRIVATE_COLUMN), "operation": "first", "alias": "leaked"}
                ],
            },
        ),
        (
            "groupBy",
            {
                "keys": [public_ref("c:source:0", "group")],
                "aggregations": [
                    {"column": public_ref("c:source:3", "value"), "operation": "sum", "alias": PRIVATE_COLUMN}
                ],
            },
        ),
        (
            "byExample",
            {
                "sourceColumns": [public_ref("private", PRIVATE_COLUMN)],
                "newColumn": "result",
                "examples": [
                    {"inputs": ["a"], "output": "x"},
                    {"inputs": ["b"], "output": "x"},
                ],
                "program": {"kind": "literal", "value": "x"},
            },
        ),
    ],
)
def test_every_explicit_operation_column_slot_rejects_the_private_namespace(kind, params) -> None:
    with pytest.raises(OperationError, match="reserved private row-identity prefix"):
        validate_step({"id": f"private-{kind}", "kind": kind, "params": params})


def test_rows_and_order_operations(engine_and_frame):
    engine, frame = engine_and_frame
    sorted_frame = engine.apply_transform(
        frame,
        bound_step(
            "sort",
            "sortRows",
            rules=[
                {
                    "column": bound_ref("c:source:3", "value", 3),
                    "direction": "desc",
                    "nulls": "last",
                }
            ],
        ),
    )
    assert [record["value"] for record in records(sorted_frame)[:2]] == [2.8, 2.8]

    filtered = engine.apply_transform(
        frame,
        bound_step(
            "filter",
            "filterRows",
            filterModel={
                "logic": "and",
                "filters": [
                    {
                        "column": bound_ref("c:source:1", "text", 1),
                        "type": "string",
                        "logic": "and",
                        "predicates": [{"kind": "predicate", "operator": "contains", "value": "alpha"}],
                    }
                ],
                "sort": [],
            },
        ),
    )
    assert len(records(filtered)) == 2

    without_missing = engine.apply_transform(
        frame,
        bound_step(
            "missing",
            "dropMissingRows",
            columns=[bound_ref("c:source:3", "value", 3)],
            how="any",
        ),
    )
    assert len(records(without_missing)) == 3

    duplicates = engine.apply_transform(
        frame,
        bound_step(
            "duplicates",
            "dropDuplicates",
            columns=[
                bound_ref("c:source:3", "value", 3),
                bound_ref("c:source:4", "other", 4),
            ],
            keep="first",
        ),
    )
    assert len(records(duplicates)) == 3


def test_column_and_type_operations_match_generated_code(engine_and_frame):
    engine, frame = engine_and_frame
    plan = [
        bound_step(
            "clone",
            "cloneColumn",
            column=bound_ref("c:source:3", "value", 3),
            newName="value_copy",
        ),
        bound_step(
            "formula",
            "formula",
            leftColumn=bound_ref("c:source:4", "other", 4),
            operator="multiply",
            value=10,
            newColumn="score",
        ),
        bound_step(
            "length",
            "textLength",
            column=bound_ref("c:source:1", "text", 1),
            newColumn="text_length",
        ),
        bound_step(
            "cast",
            "castColumn",
            column=bound_ref("c:source:4", "other", 4),
            dtype="float",
        ),
        bound_step(
            "rename",
            "renameColumn",
            column=bound_ref("c:source:0", "group", 0),
            newName="category",
        ),
        bound_step(
            "drop",
            "dropColumns",
            columns=[
                bound_ref("c:source:2", "tags", 2),
                bound_ref("c:source:5", "date", 5),
            ],
        ),
        bound_step(
            "select",
            "selectColumns",
            columns=[
                bound_ref("c:source:0", "category", 0),
                bound_ref("c:source:1", "text", 1),
                bound_ref("c:source:3", "value", 2),
                bound_ref("c:source:4", "other", 3),
                bound_ref("c:step:clone:0", "value_copy", 4),
                bound_ref("c:step:formula:0", "score", 5),
                bound_ref("c:step:length:0", "text_length", 6),
            ],
        ),
    ]
    transformed = apply_plan(engine, frame, plan)
    result = records(transformed)
    assert list(result[0]) == ["category", "text", "value", "other", "value_copy", "score", "text_length"]
    assert result[0]["category"] == "a"
    assert result[0]["score"] == 20
    assert result[0]["text_length"] == 11
    assert_semantically_equal(transformed, execute_generated(engine, frame, plan))


@pytest.mark.parametrize(
    ("layout", "text", "day"),
    [
        ("DD/MM/YYYY", "02/03/2024", datetime(2024, 3, 2)),
        ("MM/DD/YYYY", "02/03/2024", datetime(2024, 2, 3)),
        ("YYYY-MM-DD", "2024-03-02", datetime(2024, 3, 2)),
    ],
)
@pytest.mark.parametrize("storage", [object, "string"])
def test_pandas_fixed_datetime_input_layout_matches_generated(layout, text, day, storage) -> None:
    engine = PandasEngine()
    column = bound_ref("c:source:1", "when's value", 1)
    operation = bound_step("layout", "castColumn", column=column, dtype="datetime", inputFormat=layout)
    invalid_day = "31/02/2024" if layout == "DD/MM/YYYY" else "02/31/2024" if layout == "MM/DD/YYYY" else "2024-02-31"
    values = [text, None, "", invalid_day, " " + text, text + "\n", text + "T00:00:00", text.replace("2024", "0000")]
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    for selected in (values, [None, None], []):
        frame = pd.DataFrame({"kept": range(len(selected)), "when's value": pd.Series(selected, dtype=storage)})
        frame.index = pd.Index([i // 2 for i in range(len(frame))], name="source_row")
        before = frame.copy(deep=True)
        for result in (engine.apply_transform(frame, operation), namespace["clean_data"](frame)):
            actual = result.iloc[:, 1]
            assert pd.api.types.is_datetime64_dtype(actual.dtype) and actual.dt.tz is None
            assert actual.isna().tolist() == ([False] + [True] * 7 if selected is values else [True] * len(selected))
            if selected is values:
                assert actual.iloc[0] == day
            pd.testing.assert_series_equal(result["kept"], frame["kept"])
            assert result.index.equals(frame.index) and result.columns.equals(frame.columns)
            assert engine.schema(result)[1]["type"] == "datetime"
        pd.testing.assert_frame_equal(frame, before)


def test_pandas_fixed_datetime_input_layout_admits_only_current_text() -> None:
    import numpy as np

    engine = PandasEngine()
    column = bound_ref("c:source:0", "value", 0)
    operation = bound_step("layout", "castColumn", column=column, dtype="datetime", inputFormat="YYYY-MM-DD")
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    for series in (
        pd.Series(["2024-01-02", None, float("nan"), pd.NA, pd.NaT], dtype=object),
        pd.Series([pd.NaT, None, pd.NA], dtype=object),
    ):
        frame = series.to_frame("value")
        before = frame.copy(deep=True)
        for result in (engine.apply_transform(frame, operation), namespace["clean_data"](frame)):
            assert result["value"].isna().tolist() == series.isna().tolist()
            if not series.isna().all():
                assert result["value"].iloc[0] == datetime(2024, 1, 2)
        pd.testing.assert_frame_equal(frame, before)
    for series in (
        pd.Series(["2024-01-02", 42], dtype=object),
        pd.Series(["2024-01-02", date(2024, 1, 2)], dtype=object),
        pd.Series(["2024-01-02", None], dtype="category"),
        pd.Series([None], dtype="Int64"),
        pd.Series([], dtype="datetime64[ns]"),
        pd.Series(np.array([b"2024-01-02"], dtype="S10")),
    ):
        frame = series.to_frame("value")
        before = frame.copy(deep=True)
        with pytest.raises(ValueError, match="requires a text column"):
            engine.apply_transform(frame, operation)
        with pytest.raises(ValueError, match="requires a text column"):
            namespace["clean_data"](frame)
        pd.testing.assert_frame_equal(frame, before)
    frame = pd.DataFrame({"value": [date(2024, 1, 2), None]})
    to_text = bound_step("text", "castColumn", column=column, dtype="string")
    live = engine.apply_transform(engine.apply_transform(frame, to_text), operation)
    generated = execute_generated(engine, frame, [to_text, operation])
    assert live["value"].iloc[0] == datetime(2024, 1, 2) and pd.isna(live["value"].iloc[1])
    pd.testing.assert_frame_equal(live, generated)


@pytest.mark.parametrize("arrow_type", ["string", "large_string"])
def test_pandas_fixed_datetime_input_layout_accepts_arrow_text(arrow_type: str) -> None:
    pa = pytest.importorskip("pyarrow")
    engine = PandasEngine()
    operation = bound_step(
        "layout", "castColumn", column=bound_ref("c:source:0", "value", 0), dtype="datetime", inputFormat="DD/MM/YYYY"
    )
    namespace: dict[str, Any] = {}
    exec(engine.compile_plan([operation]), namespace)
    for values in (["02/03/2024", None, "31/02/2024"], [None], []):
        source = pd.DataFrame({"value": pd.Series(values, dtype=pd.ArrowDtype(getattr(pa, arrow_type)()))})
        before = source.copy(deep=True)
        for result in (engine.apply_transform(source, operation), namespace["clean_data"](source)):
            assert pd.api.types.is_datetime64_dtype(result["value"].dtype) and result["value"].dt.tz is None
            assert result["value"].isna().tolist() == (
                [False, True, True] if len(values) == 3 else [True] * len(values)
            )
            if len(values) == 3:
                assert result["value"].iloc[0] == datetime(2024, 3, 2)
            assert result.index.equals(source.index) and result.columns.equals(source.columns)
        pd.testing.assert_frame_equal(source, before)


def test_fixed_datetime_input_layout_capacity_has_exact_public_values(engine_and_frame) -> None:
    engine, _frame = engine_and_frame
    values = [
        "0001-01-01",
        "1677-09-21",
        "1677-09-22",
        "2262-04-11",
        "2262-04-12",
        "9999-12-31",
        "2024-02-29",
        "2023-02-29",
        None,
    ]
    frame = (
        pd.DataFrame({"value": pd.Series(values, dtype=object)})
        if isinstance(engine, PandasEngine)
        else pl.DataFrame({"value": pl.Series(values, dtype=pl.String)})
    )
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    operation = bind_step(
        step("layout", "castColumn", column=lineage[0], dtype="datetime", inputFormat="YYYY-MM-DD"), schema, lineage
    )
    for result in (engine.apply_transform(frame, operation), execute_generated(engine, frame, [operation])):
        expected = [value + "T00:00:00" if value is not None else None for value in values]
        expected[7] = None
        if isinstance(result, pd.DataFrame) and str(result["value"].dtype) == "datetime64[ns]":
            for index in (0, 1, 4, 5):
                expected[index] = None
        output_schema = engine.schema(result)
        assert output_schema[0]["type"] == "datetime"
        assert derive_lineage(lineage, output_schema, operation) == lineage
        page = engine.page(result, 0, len(values), column_projection=[(0, lineage[0]["id"])])
        assert [row["values"][0]["raw"] for row in page["rows"]] == expected
        summary = engine.summaries(result, column_projection=[(0, lineage[0]["id"])])[0]
        assert summary["type"] == "datetime" and summary["totalCount"] == len(values)
        assert summary["nullCount"] == sum(value is None for value in expected)
    assert (frame["value"].tolist() if isinstance(frame, pd.DataFrame) else frame["value"].to_list()) == values


@pytest.mark.parametrize("layout", ["DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"])
def test_fixed_datetime_input_layout_validation_preserves_explicit_option(layout) -> None:
    operation = step(
        "layout", "castColumn", column=public_ref("c:source:0", "value"), dtype="datetime", inputFormat=layout
    )
    assert operation["params"]["inputFormat"] == layout


@pytest.mark.parametrize(
    "dtype,layout", [("date", "YYYY-MM-DD"), ("string", "DD/MM/YYYY"), ("datetime", "%d/%m/%Y"), ("datetime", None)]
)
def test_fixed_datetime_input_layout_validation_rejects_invalid_options(dtype, layout) -> None:
    with pytest.raises(OperationError, match="inputFormat"):
        step("layout", "castColumn", column=public_ref("c:source:0", "value"), dtype=dtype, inputFormat=layout)


@pytest.mark.parametrize(
    "public_step",
    [
        {
            "id": "unbound-cast",
            "kind": "castColumn",
            "params": {"column": public_ref("c:source:3", "value"), "dtype": "float"},
        },
        {
            "id": "unbound-hot",
            "kind": "oneHotEncode",
            "params": {"columns": [public_ref("c:source:0", "group")]},
        },
        {
            "id": "unbound-upper",
            "kind": "upperText",
            "params": {"column": public_ref("c:source:1", "text")},
        },
        {
            "id": "unbound-round",
            "kind": "roundNumber",
            "params": {"column": public_ref("c:source:3", "value")},
        },
        {
            "id": "unbound-date",
            "kind": "formatDatetime",
            "params": {"column": public_ref("c:source:5", "date"), "format": "%Y"},
        },
    ],
)
def test_adapters_reject_public_references_before_execution(engine_and_frame, public_step):
    engine, frame = engine_and_frame

    with pytest.raises(EngineError, match="requires a bound column reference"):
        engine.apply_transform(frame, public_step)
    with pytest.raises(EngineError, match="requires a bound column reference"):
        engine.compile_plan([public_step])


def test_pandas_live_rejects_stale_reordered_binding() -> None:
    engine = PandasEngine()
    frame = pd.DataFrame({"first": [1, 2], "second": [10, 20]})
    operation = bound_step(
        "clone-first",
        "cloneColumn",
        column=bound_ref("c:source:0", "first", 0),
        newName="first_copy",
    )
    reordered = frame.iloc[:, [1, 0]]

    with pytest.raises(EngineError, match="column binding no longer matches"):
        engine.apply_transform(reordered, operation)


def test_pandas_bound_structural_operations_target_duplicate_and_non_string_columns():
    engine = PandasEngine()
    frame = pd.DataFrame(
        [
            [1, 10, 100, "ab"],
            [2, 20, 200, "c"],
        ],
        columns=pd.Index(["duplicate", "duplicate", 7, "text"], dtype=object),
    )

    selected = assert_pandas_live_matches_generated(
        engine,
        frame,
        bound_step(
            "select-exact",
            "selectColumns",
            columns=[
                bound_ref("c:source:1", "duplicate", 1),
                bound_ref("c:source:2", "7", 2),
                bound_ref("c:source:0", "duplicate", 0),
            ],
        ),
    )
    assert list(selected.columns) == ["duplicate", 7, "duplicate"]
    assert selected.iloc[:, 0].tolist() == [10, 20]
    assert selected.iloc[:, 1].tolist() == [100, 200]
    assert selected.iloc[:, 2].tolist() == [1, 2]

    dropped = assert_pandas_live_matches_generated(
        engine,
        frame,
        bound_step(
            "drop-exact",
            "dropColumns",
            columns=[bound_ref("c:source:0", "duplicate", 0)],
        ),
    )
    assert list(dropped.columns) == ["duplicate", 7, "text"]
    assert dropped.iloc[:, 0].tolist() == [10, 20]

    renamed = assert_pandas_live_matches_generated(
        engine,
        frame,
        bound_step(
            "rename-exact",
            "renameColumn",
            column=bound_ref("c:source:1", "duplicate", 1),
            newName="renamed_duplicate",
        ),
    )
    assert list(renamed.columns) == ["duplicate", "renamed_duplicate", 7, "text"]
    assert renamed["duplicate"].tolist() == [1, 2]
    assert renamed["renamed_duplicate"].tolist() == [10, 20]

    cloned = assert_pandas_live_matches_generated(
        engine,
        frame,
        bound_step(
            "clone-exact",
            "cloneColumn",
            column=bound_ref("c:source:1", "duplicate", 1),
            newName="duplicate_copy",
        ),
    )
    assert cloned["duplicate_copy"].tolist() == [10, 20]

    cast = assert_pandas_live_matches_generated(
        engine,
        frame,
        bound_step(
            "cast-exact",
            "castColumn",
            column=bound_ref("c:source:2", "7", 2),
            dtype="float",
        ),
    )
    assert cast.iloc[:, 0].tolist() == [1, 2]
    assert cast.iloc[:, 1].tolist() == [10, 20]
    assert cast.iloc[:, 2].tolist() == [100.0, 200.0]
    assert str(cast.iloc[:, 2].dtype) == "Float64"

    formula = assert_pandas_live_matches_generated(
        engine,
        frame,
        bound_step(
            "formula-exact",
            "formula",
            leftColumn=bound_ref("c:source:0", "duplicate", 0),
            operator="add",
            rightColumn=bound_ref("c:source:1", "duplicate", 1),
            newColumn="sum",
        ),
    )
    assert formula["sum"].tolist() == [11, 22]

    lengths = assert_pandas_live_matches_generated(
        engine,
        frame,
        bound_step(
            "length-exact",
            "textLength",
            column=bound_ref("c:source:3", "text", 3),
            newColumn="text_length",
        ),
    )
    assert lengths["text_length"].tolist() == [2, 1]


@pytest.mark.parametrize(
    ("operation", "existing_position", "existing_values", "output_name", "output_values"),
    [
        (
            bound_step(
                "clone-multiindex",
                "cloneColumn",
                column=bound_ref("c:source:0", "('number', 'input')", 0),
                newName="clone_flat",
            ),
            2,
            [101, 102],
            "clone_flat",
            [1, 2],
        ),
        (
            bound_step(
                "formula-multiindex",
                "formula",
                leftColumn=bound_ref("c:source:0", "('number', 'input')", 0),
                operator="add",
                value=10,
                newColumn="formula_flat",
            ),
            3,
            [201, 202],
            "formula_flat",
            [11, 12],
        ),
        (
            bound_step(
                "length-multiindex",
                "textLength",
                column=bound_ref("c:source:1", "('text', 'input')", 1),
                newColumn="length_flat",
            ),
            4,
            [301, 302],
            "length_flat",
            [2, 1],
        ),
    ],
)
def test_pandas_multiindex_derived_columns_append_flat_labels_without_overwriting(
    operation: dict,
    existing_position: int,
    existing_values: list[int],
    output_name: str,
    output_values: list[int],
) -> None:
    engine = PandasEngine()
    frame = pd.DataFrame(
        [
            [1, "ab", 101, 201, 301],
            [2, "c", 102, 202, 302],
        ],
        columns=pd.MultiIndex.from_tuples(
            [
                ("number", "input"),
                ("text", "input"),
                ("clone_flat", "existing"),
                ("formula_flat", "existing"),
                ("length_flat", "existing"),
            ]
        ),
    )

    result = assert_pandas_live_matches_generated(engine, frame, operation)

    assert list(result.columns[:-1]) == list(frame.columns)
    assert len(result.columns) == len(frame.columns) + 1
    assert result.columns[-1] == output_name
    assert result.iloc[:, existing_position].tolist() == existing_values
    assert result.iloc[:, -1].tolist() == output_values


def test_text_operations(engine_and_frame):
    engine, frame = engine_and_frame
    plan = [
        bound_step("strip", "stripText", column=bound_ref("c:source:1", "text", 1), newColumn="clean"),
        bound_step(
            "replace",
            "findReplace",
            column=bound_ref("c:source:1", "text", 1),
            find="-",
            replacement=" ",
            newColumn="replaced",
        ),
        bound_step(
            "split",
            "splitText",
            column=bound_ref("c:source:1", "text", 1),
            delimiter="-",
            index=1,
            newColumn="suffix",
        ),
        bound_step("lower", "lowerText", column=bound_ref("c:source:1", "text", 1), newColumn="lower"),
        bound_step("upper", "upperText", column=bound_ref("c:source:1", "text", 1), newColumn="upper"),
        bound_step(
            "capitalize",
            "capitalizeText",
            column=bound_ref("c:source:1", "text", 1),
            newColumn="capitalized",
        ),
    ]
    transformed = apply_plan(engine, frame, plan)
    result = records(transformed)
    assert result[0]["clean"] == "alpha-one"
    assert result[0]["replaced"] == " alpha one "
    assert result[1]["suffix"] == "two"
    assert result[1]["lower"] == "beta-two"
    assert result[1]["upper"] == "BETA-TWO"
    assert result[1]["capitalized"] == "Beta-two"
    assert_semantically_equal(transformed, execute_generated(engine, frame, plan))


@pytest.mark.parametrize("storage", ["python", "pyarrow"])
@pytest.mark.parametrize(
    ("index", "expected"),
    [(1, ["b", "", "", None, None, None]), (2**64, [None] * 6)],
)
def test_pandas_scalar_split_preserves_selected_fields_and_absent_parts(storage, index, expected):
    with pd.option_context("mode.string_storage", storage):
        frame = pd.DataFrame(
            {
                "text": pd.Series(["a||b||c||discard", "left||||tail", "head||", "plain", "", None], dtype="string"),
                "untouched": range(6),
            }
        )
        frame.index = pd.Index([4, 4, 2, 2, 8, 8], name="source rows")
        frame.attrs = {"source": "scalar split"}
        before = frame.copy(deep=True)
        source_index, source_values = frame.index, frame["text"].array
        operation = bound_step(
            "split",
            "splitText",
            column=bound_ref("c:source:0", "text", 0),
            delimiter="||",
            index=index,
            newColumn="part",
        )
        engine = PandasEngine()
        try:
            result = assert_pandas_live_matches_generated(engine, frame, operation)
            assert result["part"].dtype == object
            assert result["part"].isna().tolist() == [value is None for value in expected]
            assert result["part"].dropna().tolist() == [value for value in expected if value is not None]
            pd.testing.assert_frame_equal(result.iloc[:, :2], before, check_exact=True)
            pd.testing.assert_frame_equal(frame, before, check_exact=True)
            assert frame.attrs == before.attrs
            assert frame.index is source_index and frame["text"].array is source_values
        finally:
            engine.close()


def test_numeric_datetime_grouping_and_custom_code(engine_and_frame):
    engine, frame = engine_and_frame
    numeric_plan = [
        bound_step(
            "scale",
            "minMaxScale",
            column=bound_ref("c:source:3", "value", 3),
            newColumn="scaled",
        ),
        bound_step(
            "round",
            "roundNumber",
            column=bound_ref("c:source:3", "value", 3),
            decimals=0,
            newColumn="rounded",
        ),
        bound_step(
            "floor",
            "floorNumber",
            column=bound_ref("c:source:3", "value", 3),
            newColumn="floored",
        ),
        bound_step(
            "ceil",
            "ceilNumber",
            column=bound_ref("c:source:3", "value", 3),
            newColumn="ceiled",
        ),
        bound_step(
            "date",
            "formatDatetime",
            column=bound_ref("c:source:5", "date", 5),
            format="%Y/%m",
            newColumn="month",
        ),
    ]
    numeric = apply_plan(engine, frame, numeric_plan)
    result = records(numeric)
    assert result[0]["scaled"] == 0.0
    assert result[1]["scaled"] == pytest.approx(1.0)
    assert result[0]["rounded"] == 1.0
    assert result[0]["floored"] == 1.0
    assert result[0]["ceiled"] == 2.0
    assert result[0]["month"] == "2024/01"
    assert_semantically_equal(numeric, execute_generated(engine, frame, numeric_plan))

    grouped = engine.apply_transform(
        frame,
        bound_step(
            "group",
            "groupBy",
            keys=[bound_ref("c:source:0", "group", 0)],
            aggregations=[
                {"column": bound_ref("c:source:3", "value", 3), "operation": "sum", "alias": "total"},
                {"column": bound_ref("c:source:4", "other", 4), "operation": "mean", "alias": "average"},
                {"column": bound_ref("c:source:1", "text", 1), "operation": "count", "alias": "texts"},
                {"column": bound_ref("c:source:2", "tags", 2), "operation": "nUnique", "alias": "tag_sets"},
            ],
        ),
    )
    grouped_result = records(grouped)
    assert grouped_result[0] == {"group": "a", "total": 4.0, "average": 2.5, "texts": 2, "tag_sets": 2}

    code = (
        "result = df[df['other'] > 2]"
        if isinstance(engine, PandasEngine)
        else "result = df.filter(pl.col('other') > 2)"
    )
    custom = engine.apply_transform(frame, step("custom", "customCode", code=code))
    assert len(records(custom)) == 3
    assert_semantically_equal(
        custom, execute_generated(engine, frame, [step("custom-generated", "customCode", code=code)])
    )


def test_pandas_group_semantic_classes_match_generated_code() -> None:
    engine = PandasEngine()
    frame = pd.DataFrame(
        {
            "group": ["a", "a", "b", "b"],
            "integer": pd.Series([2**63 - 1, 1, pd.NA, pd.NA], dtype="Int64"),
            "decimal": pd.Series([Decimal("1.10"), Decimal("2.20"), None, None], dtype=object),
            "value": [float("nan"), 1.5, float("nan"), None],
        }
    )
    operation = bound_step(
        "group-semantics",
        "groupBy",
        keys=[bound_ref("c:source:0", "group", 0)],
        aggregations=[
            {"column": bound_ref("c:source:1", "integer", 1), "operation": "sum", "alias": "total"},
            {"column": bound_ref("c:source:1", "integer", 1), "operation": "first", "alias": "first"},
            {"column": bound_ref("c:source:2", "decimal", 2), "operation": "mean", "alias": "average"},
            {"column": bound_ref("c:source:3", "value", 3), "operation": "nUnique", "alias": "unique"},
        ],
    )

    result = assert_pandas_live_matches_generated(engine, frame, operation)

    assert result["group"].tolist() == ["a", "b"]
    assert result["total"].tolist() == [2**63, 0]
    assert result["first"].iloc[0] == 2**63 - 1
    assert result["first"].iloc[1] is pd.NA
    assert result["average"].iloc[0] == pytest.approx(1.65)
    assert pd.isna(result["average"].iloc[1])
    assert result["unique"].tolist() == [1, 0]


@pytest.mark.parametrize("lazy", [False, True])
def test_polars_group_missing_value_aggregations_match_generated_code(lazy: bool) -> None:
    engine = PolarsEngine()
    eager = pl.DataFrame(
        {
            "group": ["a", "a", "a", "a", "b", "b"],
            "value": [float("nan"), None, 1.5, 2.5, float("nan"), None],
        }
    )
    frame = eager.lazy() if lazy else eager
    operation = bound_step(
        "group-missing-values",
        "groupBy",
        keys=[bound_ref("c:source:0", "group", 0)],
        aggregations=[
            {
                "column": bound_ref("c:source:1", "value", 1),
                "operation": aggregation,
                "alias": aggregation,
            }
            for aggregation in ("count", "nUnique", "first", "last")
        ],
    )

    live = engine.apply_transform(frame, operation)
    generated = execute_generated(engine, frame, [operation])

    assert records(live) == [
        {"group": "a", "count": 2, "nUnique": 2, "first": 1.5, "last": 2.5},
        {"group": "b", "count": 0, "nUnique": 0, "first": None, "last": None},
    ]
    assert_semantically_equal(live, generated)


@pytest.mark.parametrize(
    "value", ["constant", "", None, False, 0, 1.25], ids=["text", "empty-text", "null", "false", "zero", "fraction"]
)
def test_pandas_constant_by_example_omits_unused_helpers_and_preserves_native_results(value: Any) -> None:
    engine = PandasEngine()
    frame = pd.DataFrame(
        {"text": pd.Series(["one", "two", None], dtype=object), "kept": pd.array([1, None, 3], dtype="Int64")}
    )
    frame.columns = ["text", "text"]
    frame.index = pd.Index([5, 5, 9], name="rows")
    frame.attrs = {"source": "unchanged"}
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    operation = bind_step(
        step(
            "constant-example",
            "byExample",
            sourceColumns=[lineage[0]],
            newColumn="label",
            examples=[{"inputs": ["one"], "output": value}, {"inputs": ["two"], "output": value}],
        ),
        schema,
        lineage,
    )
    assert operation["params"]["program"] == {"kind": "literal", "value": value}
    code = engine.compile_plan([operation])
    assert "    def " not in code
    namespace: dict[str, Any] = {}
    exec(code, namespace, namespace)
    for source in (frame, frame.iloc[:0]):
        before = source.copy(deep=True)
        original_index = source.index
        live = engine.apply_transform(source, operation)
        generated = namespace["clean_data"](source)
        pd.testing.assert_frame_equal(live, generated)
        pd.testing.assert_frame_equal(generated.iloc[:, :2], source)
        pd.testing.assert_series_equal(generated["label"], pd.Series(value, index=source.index, name="label"))
        pd.testing.assert_frame_equal(source, before)
        assert source.index is original_index
        assert source.attrs == before.attrs


@pytest.mark.parametrize(
    ("kind", "expects_helper"),
    [
        ("column", False),
        ("arithmetic", False),
        ("datetime", False),
        ("nested-datetime", False),
        ("concat", False),
        ("arrow-dict-concat", True),
    ],
)
def test_pandas_by_example_emits_string_conversion_only_when_used(kind: str, expects_helper: bool) -> None:
    import pyarrow as pa

    engine = PandasEngine()
    values: list[Any] = ["2024-01-02", "2024-02-03"]
    reference = public_ref("c:source:0", "value")
    column = {"kind": "column", "column": reference}
    program: dict[str, Any] = column
    expected: list[Any] = values
    column_data: Any = values
    if kind == "arithmetic":
        values, expected = [1, 3], [2, 4]
        column_data = values
        program = {"kind": "arithmetic", "left": column, "right": {"kind": "literal", "value": 1}, "operator": "add"}
    elif kind in {"datetime", "nested-datetime"}:
        child = column
        if kind == "nested-datetime":
            values = ["prefix|" + value for value in values]
            column_data = values
            child = {"kind": "split", "input": column, "delimiter": "|", "index": 1}
        program = {"kind": "datetimeFormat", "input": child, "inputFormat": "%Y-%m-%d", "outputFormat": "%m"}
        expected = ["01", "02"]
    elif kind == "concat":
        program = {"kind": "concat", "parts": [column, {"kind": "literal", "value": "!"}]}
        expected = [value + "!" for value in values]
    elif kind == "arrow-dict-concat":
        column_data = pd.arrays.ArrowExtensionArray(pa.array(values, type=pa.dictionary(pa.int8(), pa.string())))
        program = {"kind": "concat", "parts": [column, {"kind": "literal", "value": "!"}]}
        expected = [value + "!" for value in values]
    frame = pd.DataFrame({"value": column_data}, index=pd.Index([4, 4], name="rows"))
    before = frame.copy(deep=True)
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    operation = bind_step(
        bound_step(
            "example",
            "byExample",
            sourceColumns=[reference],
            newColumn="result",
            program=program,
            examples=[{"inputs": [value], "output": output} for value, output in zip(values, expected, strict=True)],
        ),
        schema,
        lineage,
    )
    code = engine.compile_plan([operation])
    assert ("def string_values(" in code) is expects_helper
    namespace: dict[str, Any] = {}
    exec(code, namespace, namespace)
    result = engine.apply_transform(frame, operation)
    pd.testing.assert_frame_equal(result, namespace["clean_data"](frame))
    assert result["result"].tolist() == expected
    pd.testing.assert_frame_equal(frame, before)
    pd.testing.assert_index_equal(result.index, before.index)


def test_by_example_is_native_and_generated_code_matches(engine_and_frame):
    engine, frame = engine_and_frame
    public_plan = [
        step(
            "example-constant",
            "byExample",
            sourceColumns=[public_ref("c:source:0", "group")],
            newColumn="constant",
            examples=[{"inputs": ["a"], "output": "fixed"}, {"inputs": ["b"], "output": "fixed"}],
        ),
        step(
            "example-label",
            "byExample",
            sourceColumns=[public_ref("c:source:0", "group"), public_ref("c:source:4", "other")],
            newColumn="label",
            examples=[
                {"inputs": ["a", 2], "output": "a-2"},
                {"inputs": ["b", 4], "output": "b-4"},
            ],
        ),
        step(
            "example-month",
            "byExample",
            sourceColumns=[public_ref("c:source:5", "date")],
            newColumn="month",
            examples=[
                {"inputs": ["2024-01-02"], "output": "01/2024"},
                {"inputs": ["2024-02-03"], "output": "02/2024"},
            ],
        ),
        step(
            "example-score",
            "byExample",
            sourceColumns=[public_ref("c:source:3", "value"), public_ref("c:source:4", "other")],
            newColumn="score",
            examples=[
                {"inputs": [1.2, 2], "output": 3.2},
                {"inputs": [2.8, 3], "output": 5.8},
            ],
        ),
    ]
    assert [operation["params"]["program"]["kind"] for operation in public_plan] == [
        "literal",
        "concat",
        "datetimeFormat",
        "arithmetic",
    ]
    schema = engine.schema(frame)
    lineage = source_lineage(schema)
    plan = [bind_step(operation, schema, lineage) for operation in public_plan]
    transformed = apply_plan(engine, frame, plan)
    assert [row["constant"] for row in records(transformed)] == ["fixed"] * 4
    assert [row["label"] for row in records(transformed)] == ["a-2", "a-3", "b-4", "b-3"]
    assert [row["month"] for row in records(transformed)] == ["01/2024", "02/2024", "03/2024", "02/2024"]
    assert records(transformed)[0]["score"] == pytest.approx(3.2)
    if isinstance(engine, PandasEngine):
        assert "_open_wrangler_" not in engine.compile_plan(plan)
    assert_semantically_equal(transformed, execute_generated(engine, frame, plan))


def apply_plan(engine, frame, plan):
    result = frame
    for operation in plan:
        result = engine.apply_transform(result, operation)
    return result


def execute_generated(engine, frame, plan):
    from generated_code_test_support import execute_generated_plan

    return execute_generated_plan(engine, frame, plan)


def assert_pandas_live_matches_generated(
    engine: PandasEngine,
    frame: pd.DataFrame,
    operation: dict,
) -> pd.DataFrame:
    live = engine.apply_transform(frame, operation)
    generated = execute_generated(engine, frame, [operation])
    pd.testing.assert_frame_equal(live, generated)
    return live


def records(frame):
    if isinstance(frame, pl.LazyFrame):
        frame = frame.collect()
    if isinstance(frame, pl.DataFrame):
        return frame.to_dicts()
    return frame.to_dict(orient="records")


def assert_semantically_equal(left, right):
    left_records = records(left)
    right_records = records(right)
    assert len(left_records) == len(right_records)
    assert [list(item) for item in left_records] == [list(item) for item in right_records]
    for left_row, right_row in zip(left_records, right_records, strict=True):
        for key in left_row:
            left_value = left_row[key]
            right_value = right_row[key]
            if isinstance(left_value, float) and isnan(left_value):
                assert isinstance(right_value, float) and isnan(right_value)
            elif pd.isna(left_value) and pd.isna(right_value):
                continue
            else:
                assert left_value == right_value


@pytest.mark.parametrize(
    "dtype,values,expected",
    [
        ("UInt64", [0, 2**63 - 1, None], [0, 2**63 - 1, pd.NA]),
        ("UInt64", [2**63, 2**64 - 1, 1], [pd.NA, pd.NA, 1]),
        ("Float32", [float(2**63), 1.0], [pd.NA, 1]),
        ("Float64", [float(2**63), float("inf"), float("-inf"), 2.0], [pd.NA, pd.NA, pd.NA, 2]),
        ("uint64[pyarrow]", [0, 2**63 - 1, None], [0, 2**63 - 1, pd.NA]),
        ("float16", [0.0, 1.0], [0, 1]),
        ("Float64", [-float(2**63), float(2**63 - 1024), 1.25, None], [-(2**63), 2**63 - 1024, 1, pd.NA]),
        ("Float32", [-float(2**63), 1.25, None], [-(2**63), 1, pd.NA]),
        ("UInt64", [None, None], [pd.NA, pd.NA]),
        ("Float64", [], []),
    ],
)
def test_pandas_integer_cast_keeps_valid_nullable_values(dtype: str, values: list[Any], expected: list[Any]) -> None:
    engine = PandasEngine()
    source = pd.DataFrame({"value": pd.Series(values, dtype=dtype)})
    source.index = pd.Index(["same"] * len(source), name="source index")
    before = source.copy(deep=True)
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    operation = bind_step(step("cast", "castColumn", column=lineage[0], dtype="integer"), schema, lineage)
    wanted = pd.Series(expected, index=source.index, dtype="Int64", name="value")
    for result in [engine.apply_transform(source, operation), execute_generated(engine, source, [operation])]:
        pd.testing.assert_series_equal(result["value"], wanted)
        assert source_lineage(engine.schema(result)) == lineage
    pd.testing.assert_frame_equal(source, before)


def _dictionary_operation_frames(family: str = "string", shape: str = "chunked") -> tuple[pd.DataFrame, pd.DataFrame]:
    import pyarrow as pa

    values, dtype = {
        "string": (["a.b", None, " É ", "a.b"], pa.large_string()),
        "date": ([date(2024, 1, 2), None, date(2025, 12, 31), date(2024, 1, 2)], pa.date32()),
        "integer": ([2**53 + 1, None, -1, 2**53 + 1], pa.int64()),
        "float": ([1.5, None, -0.0, 1.5], pa.float64()),
        "boolean": ([True, None, False, True], pa.bool_()),
        "unsigned": ([2**64 - 1, None, 1, 2**64 - 1], pa.uint64()),
    }[family]
    indices = [0, 1, 2, 3, None] if shape == "chunked" else ([] if shape == "empty" else [1, None, 1])
    chunks = [
        pa.DictionaryArray.from_arrays(pa.array(indices, type=pa.uint8()), pa.array(dictionary, type=dtype))
        for dictionary in [values, list(reversed(values)) if shape == "chunked" else values]
    ]
    series = pd.Series(pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks)))
    source = pd.DataFrame({"value": series, "untouched": series, "row": range(len(series))})
    source.index = pd.Index(["same"] * len(source), name="source")
    logical = source.copy(deep=False)
    logical["value"] = source["value"].astype(pd.ArrowDtype(dtype))
    return source, logical


def _assert_dictionary_operation(source: Any, logical: Any, operation: dict[str, Any]) -> None:
    from types import SimpleNamespace
    from typing import cast

    from openwrangler_runtime.engines.base import normalize_cell
    from openwrangler_runtime.session import Session, SessionManager

    engine = PandasEngine()
    before = source.copy(deep=True)
    expected = engine.apply_transform(logical, operation)
    session = cast(Session, SimpleNamespace(engine=engine, session_id="dictionary-operations"))
    through_session = SessionManager._apply_transform_with_row_ids(
        session, source, operation, {"rows": len(source), "columns": source.shape[1]}
    )
    for actual in [
        engine.apply_transform(source, operation),
        execute_generated(engine, source, [operation]),
        engine._visible_frame(through_session),
    ]:
        assert list(actual.columns) == list(expected.columns)
        assert actual.index.equals(expected.index)
        for position, name in enumerate(actual.columns):
            assert [normalize_cell(value) for value in actual.iloc[:, position].array] == [
                normalize_cell(value) for value in expected.iloc[:, position].array
            ]
            direct_copy = operation["kind"] == "byExample" and operation["params"]["program"]["kind"] == "column"
            if (name not in {"value", "untouched"} and not direct_copy) or (
                operation["kind"] == "castColumn" and name == "value"
            ):
                assert actual.iloc[:, position].dtype == expected.iloc[:, position].dtype
            if name == "result" and direct_copy:
                assert actual[name].array.__arrow_array__().equals(before["value"].array.__arrow_array__())
        assert actual["untouched"].array.__arrow_array__().equals(before["untouched"].array.__arrow_array__())
    for column in ["value", "untouched"]:
        assert source[column].array.__arrow_array__().equals(before[column].array.__arrow_array__())
        assert source[column].dtype == before[column].dtype
    pd.testing.assert_series_equal(source["row"], before["row"])
    assert source.index.equals(before.index)


@pytest.mark.parametrize(
    "kind,params",
    [
        ("textLength", {"newColumn": "result"}),
        ("findReplace", {"find": "a", "replacement": "A", "newColumn": "result"}),
        ("stripText", {"newColumn": "result"}),
        ("splitText", {"delimiter": ".", "index": 0, "newColumn": "result"}),
        ("splitTextColumns", {"delimiter": ".", "newColumns": ["first", "second"]}),
        ("capitalizeText", {"newColumn": "result"}),
        ("lowerText", {"newColumn": "result"}),
        ("upperText", {"newColumn": "result"}),
        ("multiLabelBinarize", {"delimiter": "."}),
        ("extractRegexGroup", {"pattern": "(.)", "group": 1, "newColumn": "result"}),
        ("oneHotEncode", {}),
        ("findReplace", {"find": "a", "replacement": "A"}),
    ],
)
def test_pandas_dictionary_text_operations_use_logical_values(kind: str, params: dict[str, Any]) -> None:
    source, logical = _dictionary_operation_frames()
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    inputs = {"columns": [lineage[0]]} if kind == "oneHotEncode" else {"column": lineage[0]}
    operation = bind_step(step("dictionary-text", kind, **inputs, **params), schema, lineage)
    _assert_dictionary_operation(source, logical, operation)


@pytest.mark.parametrize("mode", ["copy", "case", "concat", "date"])
def test_pandas_dictionary_by_example_consumes_logical_values(mode: str) -> None:
    source, logical = _dictionary_operation_frames("date" if mode == "date" else "string")
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    examples = {
        "copy": [{"inputs": ["a.b"], "output": "a.b"}, {"inputs": ["z"], "output": "z"}],
        "case": [{"inputs": ["alpha"], "output": "ALPHA"}, {"inputs": ["bravo"], "output": "BRAVO"}],
        "concat": [{"inputs": ["a.b", 1], "output": "a.b-1"}, {"inputs": ["z", 2], "output": "z-2"}],
        "date": [
            {"inputs": ["2024-01-02"], "output": "02/01/2024"},
            {"inputs": ["2025-12-31"], "output": "31/12/2025"},
        ],
    }[mode]
    operation = bind_step(
        step(
            "dictionary-example",
            "byExample",
            sourceColumns=[lineage[0], lineage[2]] if mode == "concat" else [lineage[0]],
            newColumn="result",
            examples=examples,
        ),
        schema,
        lineage,
    )
    assert (
        operation["params"]["program"]["kind"]
        == {"copy": "column", "case": "case", "concat": "concat", "date": "datetimeFormat"}[mode]
    )
    _assert_dictionary_operation(source, logical, operation)


def test_pandas_dictionary_datetime_format_uses_logical_values() -> None:
    source, logical = _dictionary_operation_frames("date")
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    operation = bind_step(
        step("dictionary-date", "formatDatetime", column=lineage[0], format="%Y/%m", newColumn="result"),
        schema,
        lineage,
    )
    _assert_dictionary_operation(source, logical, operation)


@pytest.mark.parametrize(
    "family,target",
    [
        ("string", "string"),
        ("integer", "integer"),
        ("float", "float"),
        ("boolean", "boolean"),
        ("date", "date"),
        ("date", "datetime"),
    ],
)
@pytest.mark.parametrize("shape", ["chunked", "empty", "all-null"])
def test_pandas_dictionary_casts_use_logical_values_and_native_output_types(
    family: str, target: str, shape: str
) -> None:
    source, logical = _dictionary_operation_frames(family, shape)
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    operation = bind_step(step("dictionary-cast", "castColumn", column=lineage[0], dtype=target), schema, lineage)
    _assert_dictionary_operation(source, logical, operation)


def test_pandas_dictionary_unsigned_cast_turns_values_beyond_int64_into_missing() -> None:
    source, logical = _dictionary_operation_frames("unsigned")
    engine = PandasEngine()
    schema = engine.schema(source)
    lineage = source_lineage(schema)
    operation = bind_step(
        step("dictionary-cast-range", "castColumn", column=lineage[0], dtype="integer"), schema, lineage
    )
    _assert_dictionary_operation(source, logical, operation)
    assert engine.apply_transform(source, operation)["value"].tolist()[:4] == [pd.NA, pd.NA, 1, pd.NA]


@pytest.mark.parametrize("direction", [None, True, [], {}, "ASC", "sideways"])
def test_dense_rank_rejects_invalid_required_direction(direction: Any) -> None:
    with pytest.raises(OperationError, match="direction"):
        step("rank", "denseRank", column=public_ref("c:source:3", "value"), direction=direction, newColumn="ranked")


@pytest.mark.parametrize("missing", ["column", "direction", "newColumn"])
def test_dense_rank_requires_complete_explicit_command(missing: str) -> None:
    params: dict[str, Any] = {"column": public_ref("c:source:3", "value"), "direction": "asc", "newColumn": "ranked"}
    del params[missing]
    with pytest.raises(OperationError, match="missing required"):
        step("rank", "denseRank", **params)


def test_slice_rows_validates_mode_arguments_and_bounds() -> None:
    stratify = public_ref("c:source:0", "region")
    assert step("slice-first", "sliceRows", mode="first", count=0)["params"] == {"mode": "first", "count": 0}
    assert step("slice-last", "sliceRows", mode="last", count=9007199254740991)["params"] == {
        "mode": "last",
        "count": 9007199254740991,
    }
    assert step(
        "slice-random-count", "sliceRows", mode="random", count=9007199254740991, seed=0, stratifyColumn=stratify
    )["params"] == {
        "mode": "random",
        "count": 9007199254740991,
        "seed": 0,
        "stratifyColumn": stratify,
    }
    assert step("slice-random-percent", "sliceRows", mode="random", percentage=100, seed=2147483647)["params"] == {
        "mode": "random",
        "percentage": 100,
        "seed": 2147483647,
    }
    assert step("slice-tiny-percent", "sliceRows", mode="random", percentage=0.0001, seed=1)["params"] == {
        "mode": "random",
        "percentage": 0.0001,
        "seed": 1,
    }

    with pytest.raises(OperationError, match="mode must be first, last, or random"):
        step("slice-bad-mode", "sliceRows", mode="middle", count=1)
    with pytest.raises(OperationError, match="mode first requires count"):
        step("slice-missing-count", "sliceRows", mode="first")
    for key, value in (("percentage", 50), ("seed", 1), ("stratifyColumn", stratify)):
        with pytest.raises(OperationError, match=f"does not accept {key}"):
            step("slice-first-extra", "sliceRows", mode="first", count=1, **{key: value})
    with pytest.raises(OperationError, match="does not accept percentage"):
        step("slice-last-extra", "sliceRows", mode="last", count=1, percentage=50)
    with pytest.raises(OperationError, match="random requires seed"):
        step("slice-no-seed", "sliceRows", mode="random", count=1)
    for params in (
        {"mode": "random", "seed": 1},
        {"mode": "random", "count": 1, "percentage": 50, "seed": 1},
    ):
        with pytest.raises(OperationError, match="exactly one of count or percentage"):
            step("slice-ambiguous", "sliceRows", **params)
    for invalid in (-1, True, 1.5, "1", 9007199254740992):
        with pytest.raises(OperationError, match="non-negative safe integer"):
            step("slice-bad-count", "sliceRows", mode="first", count=invalid)
    for invalid in (0, -1, 100.0001, float("nan"), float("inf"), True, "50"):
        with pytest.raises(OperationError, match="greater than 0 and at most 100"):
            step("slice-bad-percent", "sliceRows", mode="random", percentage=invalid, seed=1)
    for invalid in (-1, 1.5, True, 2147483648, "1"):
        with pytest.raises(OperationError, match="integer from 0 to 2147483647"):
            step("slice-bad-seed", "sliceRows", mode="random", count=1, seed=invalid)
    with pytest.raises(OperationError, match="reserved private row-identity prefix"):
        step(
            "slice-private",
            "sliceRows",
            mode="random",
            count=1,
            seed=1,
            stratifyColumn=public_ref("c:0", PRIVATE_COLUMN),
        )
    with pytest.raises(OperationError, match="unknown parameters"):
        step("slice-extra", "sliceRows", mode="first", count=1, direction="asc")


def test_combine_columns_validates_column_bounds_delimiter_and_names() -> None:
    references = [public_ref(f"c:source:{index}", f"column_{index}") for index in range(16)]
    assert step(
        "combine-min",
        "combineColumns",
        columns=references[:2],
        delimiter=" | ",
        nullHandling="skipNulls",
        newColumn="joined",
    )["params"] == {
        "columns": references[:2],
        "delimiter": " | ",
        "nullHandling": "skipNulls",
        "newColumn": "joined",
    }
    assert (
        step(
            "combine-max",
            "combineColumns",
            columns=references,
            delimiter="\t",
            nullHandling="propagateNull",
            newColumn="joined",
        )["params"]["columns"]
        == references
    )

    for columns in (references[:1], references + [public_ref("c:source:16", "column_16")]):
        with pytest.raises(OperationError, match="between 2 and 16"):
            step(
                "combine-count",
                "combineColumns",
                columns=columns,
                delimiter=",",
                nullHandling="skipNulls",
                newColumn="joined",
            )
    with pytest.raises(OperationError, match="duplicate column identities"):
        step(
            "combine-duplicate",
            "combineColumns",
            columns=[references[0], references[0]],
            delimiter=",",
            nullHandling="skipNulls",
            newColumn="joined",
        )
    for delimiter in ("", None, 1):
        with pytest.raises(OperationError, match="non-empty string"):
            step(
                "combine-delimiter",
                "combineColumns",
                columns=references[:2],
                delimiter=delimiter,
                nullHandling="skipNulls",
                newColumn="joined",
            )
    for null_handling in ("skip", None, "SKIPNULLS"):
        with pytest.raises(OperationError, match="skipNulls, propagateNull, or emptyString"):
            step(
                "combine-null",
                "combineColumns",
                columns=references[:2],
                delimiter=",",
                nullHandling=null_handling,
                newColumn="joined",
            )
    with pytest.raises(OperationError, match="newColumn must be a non-empty string"):
        step(
            "combine-empty-name",
            "combineColumns",
            columns=references[:2],
            delimiter=",",
            nullHandling="skipNulls",
            newColumn="",
        )
    with pytest.raises(OperationError, match="reserved private row-identity prefix"):
        step(
            "combine-private",
            "combineColumns",
            columns=[references[0], public_ref("c:private", PRIVATE_COLUMN)],
            delimiter=",",
            nullHandling="skipNulls",
            newColumn="joined",
        )
    with pytest.raises(OperationError, match="reserved private row-identity prefix"):
        step(
            "combine-private-output",
            "combineColumns",
            columns=references[:2],
            delimiter=",",
            nullHandling="skipNulls",
            newColumn=PRIVATE_COLUMN,
        )
    with pytest.raises(OperationError, match="unknown parameters"):
        step(
            "combine-extra",
            "combineColumns",
            columns=references[:2],
            delimiter=",",
            nullHandling="skipNulls",
            newColumn="joined",
            prefix="x",
        )
