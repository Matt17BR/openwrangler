from __future__ import annotations

import re
from collections.abc import Collection, Mapping
from decimal import Decimal
from math import isfinite
from typing import Any, TypeGuard
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .append_file import validate_append_source_params
from .by_example import SynthesisError, normalize_by_example
from .custom_code_scope import CustomCodeScopeError, validate_custom_code_scope
from .engines.base import EngineError, coerce_typed_view_value, is_internal_row_id_label
from .expression_ir import ExpressionIrError, expression_clause
from .expression_ir import formula_terms as formula_terms
from .join_tables import validate_join_tables_params
from .limits import MAX_FIND_QUERY_CHARACTERS, MAX_VIEW_VALUE_TEXT_CHARACTERS
from .lookup import LookupContractError, validate_lookup_params
from .operation_catalog_generated import (
    AGGREGATION_OPERATORS,
    FORMULA_OPERATORS,
    OPERATION_DEFINITIONS,
    PREDICATE_OPERATORS,
)
from .pivot_longer import (
    MAX_PIVOT_LONGER_COLUMNS,
    MIN_PIVOT_LONGER_COLUMNS,
    PivotLongerContractError,
    portable_pivot_longer_name_key,
    validate_pivot_longer_output_name,
)
from .pivot_wider import PivotWiderContractError, validate_pivot_wider_outputs
from .portable_regex import PortableRegexError, portable_regex_contract, validate_portable_regex_output_name
from .protocol_limits_generated import MAX_FORMULA_INTEGER_DIGITS, MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES
from .sql_query import SqlQueryError, validate_read_only_sql_query


class OperationError(ValueError):
    """Raised when a transformation step is unknown or malformed."""


OPERATION_BY_KIND = {definition.kind: definition for definition in OPERATION_DEFINITIONS}
MAX_FORMULA_TERMS = 8
_FORMULA_INTEGER_TEXT = re.compile(r"(?:0|-?[1-9][0-9]*)")
AGGREGATIONS = set(AGGREGATION_OPERATORS)
CAST_DTYPES = {"string", "integer", "float", "boolean", "date", "datetime"}
FILTER_OPERATORS = set(PREDICATE_OPERATORS)
COLUMN_TYPES = {
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary",
    "list",
    "struct",
    "unknown",
}
_FILL_INTEGER_TEXT = re.compile(r"^-?(?:0|[1-9][0-9]*)$")
_FILL_NUMBER_TEXT = re.compile(r"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$")
_FILL_REPLACEMENT_KINDS = {"string", "integer", "float", "decimal", "boolean", "date", "datetime"}
_MAX_FILL_FALLBACK_COLUMNS = 64
_MAX_DIRECTIONAL_FILL_GAP = 1_000_000
_MAX_LINEAR_INTERPOLATION_GAP = 1_000_000
_PORTABLE_FILL_INTEGER_LIMIT = 10**38 - 1
_SLICE_ROW_MODES = {"first", "last", "random"}
_SLICE_ROW_MAX_COUNT = 9_007_199_254_740_991
_SLICE_ROW_MAX_SEED = 2_147_483_647
_COMBINE_NULL_HANDLINGS = {"skipNulls", "propagateNull", "emptyString"}
_EXTRACT_DATETIME_PARTS = {"year", "quarter", "month", "week", "day", "weekday", "hour", "minute", "second"}
_TRUNCATE_DATETIME_PARTS = {"year", "month", "week", "day", "hour", "minute"}
_DATE_DIFF_UNITS = {"day", "hour", "second"}
_DATE_ADD_UNITS = {"year", "quarter", "month", "week", "day", "hour", "minute", "second"}
_MAX_DATE_ADD_AMOUNT = 1_000_000
_WINDOW_FUNCTIONS = {
    "row_number",
    "rank",
    "dense_rank",
    "lag",
    "lead",
    "cumsum",
    "cummean",
    "cummin",
    "cummax",
    "rolling_mean",
    "rolling_sum",
    "pct_change",
    "percent_of_group",
}
_WINDOW_RANKING_FUNCTIONS = {"row_number", "rank", "dense_rank"}
_WINDOW_OFFSET_FUNCTIONS = {"lag", "lead"}
_WINDOW_ROLLING_FUNCTIONS = {"rolling_mean", "rolling_sum"}
_MAX_WINDOW_COLUMNS = 8
_MAX_WINDOW_PARAMETER = 1_000_000
_BULK_COLUMN_KINDS = frozenset(
    {
        "fillMissingValues",
        "castColumn",
        "stripText",
        "capitalizeText",
        "lowerText",
        "upperText",
        "roundNumber",
    }
)
_MAX_BULK_COLUMNS = 64
_BINNING_METHODS = {"equalWidth", "quantile", "custom"}
_TIMEZONE_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_+./-]*$")
_COLUMN_REFERENCE_FIELDS: dict[str, tuple[str, ...]] = {
    definition.kind: definition.reference_fields for definition in OPERATION_DEFINITIONS if definition.reference_fields
}
_COLUMN_REFERENCE_LIST_FIELDS: dict[str, tuple[str, ...]] = {
    definition.kind: definition.reference_list_fields
    for definition in OPERATION_DEFINITIONS
    if definition.reference_list_fields
}


def operation_catalog() -> list[dict[str, Any]]:
    return [
        {
            "kind": definition.kind,
            "title": definition.title,
            "description": definition.description,
            "group": definition.group,
            "icon": definition.icon,
            "required": list(definition.required),
            "optional": list(definition.optional),
            "referenceFields": list(definition.reference_fields),
            "referenceListFields": list(definition.reference_list_fields),
            "columnTypes": list(definition.column_types),
            "parameterSpecs": [
                {
                    "name": spec.name,
                    "required": spec.required,
                    "kind": spec.kind,
                    **({"values": list(spec.values)} if spec.values else {}),
                    **({"minItems": spec.min_items} if spec.min_items is not None else {}),
                    **({"maxItems": spec.max_items} if spec.max_items is not None else {}),
                    **({"uniqueItems": True} if spec.unique_items else {}),
                    **({"minimum": spec.minimum} if spec.minimum is not None else {}),
                    **({"maximum": spec.maximum} if spec.maximum is not None else {}),
                    **({"minLength": spec.min_length} if spec.min_length is not None else {}),
                    **({"maxLength": spec.max_length} if spec.max_length is not None else {}),
                }
                for spec in definition.parameter_specs
            ],
        }
        for definition in OPERATION_DEFINITIONS
    ]


def _normalize_formula_term(term: Any, label: str) -> dict[str, Any]:
    if not isinstance(term, Mapping):
        raise OperationError(f"{label} must be an object.")
    fields = set(term)
    if "operator" not in fields:
        raise OperationError(f"{label} is missing required parameters: operator.")
    unexpected = fields - {"operator", "rightColumn", "value"}
    if unexpected:
        raise OperationError(f"{label} contains unknown parameters: {', '.join(sorted(map(str, unexpected)))}.")
    operator = term["operator"]
    if not _is_string_choice(operator, FORMULA_OPERATORS):
        raise OperationError(f"{label}.operator is not supported.")
    has_column = "rightColumn" in term
    has_value = "value" in term
    if has_column == has_value:
        raise OperationError(f"{label} requires exactly one of rightColumn or numeric value.")
    normalized: dict[str, Any] = {"operator": operator}
    if has_column:
        normalized["rightColumn"] = _normalize_column_reference(term["rightColumn"], f"{label}.rightColumn")
    else:
        normalized["value"] = term["value"]
        formula_scalar_value(normalized["value"])
    return normalized


def formula_scalar_value(value: Any) -> int | float:
    """Decode an execution operand while public plans retain their exact text."""
    if isinstance(value, str):
        if (
            len(value.removeprefix("-")) <= MAX_FORMULA_INTEGER_DIGITS
            and _FORMULA_INTEGER_TEXT.fullmatch(value)
            and isfinite(float(value))
        ):
            return int(value)
        raise OperationError("Formula integer text must be canonical, bounded, and within the finite numeric range.")
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, float) and isfinite(value):
        return value
    raise OperationError("Formula requires a finite numeric value or canonical integer text.")


def validate_step(value: Mapping[str, Any]) -> dict[str, Any]:
    step_id = value.get("id")
    kind = value.get("kind")
    params = value.get("params")
    if not isinstance(step_id, str) or not step_id:
        raise OperationError("Transformation step id must be a non-empty string.")
    if not isinstance(kind, str) or kind not in OPERATION_BY_KIND:
        raise OperationError(f"Unsupported transformation operation: {kind!r}.")
    if not isinstance(params, Mapping):
        raise OperationError("Transformation params must be an object.")

    definition = OPERATION_BY_KIND[kind]
    missing = [name for name in definition.required if name not in params]
    if missing:
        raise OperationError(f"{kind} is missing required parameters: {', '.join(missing)}.")
    unexpected = set(params) - set(definition.required) - set(definition.optional)
    if unexpected:
        raise OperationError(f"{kind} contains unknown parameters: {', '.join(sorted(unexpected))}.")

    normalized = dict(params)
    _validate_common(kind, normalized)
    if kind == "byExample":
        try:
            normalized = normalize_by_example(normalized)
        except SynthesisError as error:
            raise OperationError(str(error)) from error
    _reject_private_column_namespace(kind, normalized)
    return {"id": step_id, "kind": kind, "params": normalized}


def _validate_common(kind: str, params: dict[str, Any]) -> None:
    reference_fields = _COLUMN_REFERENCE_FIELDS.get(kind, ())
    for key in reference_fields:
        if key in params:
            params[key] = _normalize_column_reference(params[key], f"{kind}.{key}")
    for key in _COLUMN_REFERENCE_LIST_FIELDS.get(kind, ()):
        if key == "columns" and kind in {"dropMissingRows", "dropDuplicates"}:
            continue
        if kind == "windowFunction" and key == "partitionBy":
            continue
        if kind in _BULK_COLUMN_KINDS:
            continue
        params[key] = _normalize_column_reference_list(params[key], f"{kind}.{key}")

    if kind == "dropMissingRows" and "columns" in params:
        params["columns"] = _normalize_column_reference_list(
            params["columns"], "dropMissingRows.columns", allow_empty=True
        )
    elif kind == "dropDuplicates" and "columns" in params:
        params["columns"] = _normalize_column_reference_list(params["columns"], "dropDuplicates.columns")
    if kind in _BULK_COLUMN_KINDS:
        _normalize_bulk_column_selection(kind, params)

    for key in ("column", "newColumn", "newName", "leftColumn", "rightColumn"):
        if key in reference_fields:
            continue
        if key in params and (not isinstance(params[key], str) or not params[key]):
            raise OperationError(f"{kind}.{key} must be a non-empty string.")
    for key in ("columns", "keys"):
        if key in _COLUMN_REFERENCE_LIST_FIELDS.get(kind, ()):
            continue
        if (key == "columns" and kind in {"dropMissingRows", "dropDuplicates"}) or kind in {
            "lookupColumns",
            "joinTables",
        }:
            continue
        if key in params and not _is_string_list(params[key], allow_empty=kind == "dropMissingRows"):
            raise OperationError(f"{kind}.{key} must be an array of column names.")
    for key in ("dropOriginal", "regex"):
        if key in params and not isinstance(params[key], bool):
            raise OperationError(f"{kind}.{key} must be a boolean.")

    if kind == "sortRows":
        params["rules"] = _normalize_transform_sort_rules(params["rules"], "sortRows.rules", allow_empty=False)
    elif kind == "denseRank":
        if not isinstance(params["direction"], str) or params["direction"] not in {"asc", "desc"}:
            raise OperationError("denseRank.direction must be asc or desc.")
    elif kind == "filterRows":
        params["filterModel"] = _normalize_transform_filter_model(params["filterModel"])
    elif kind == "expression":
        try:
            clause = expression_clause(params)
        except ExpressionIrError as error:
            raise OperationError(str(error)) from error
        params["expression"] = clause["expression"]
    elif kind == "conditionalColumn":
        if not _is_string_choice(params["columnType"], COLUMN_TYPES):
            raise OperationError("conditionalColumn.columnType is not a supported column type.")
        params["predicate"] = _normalize_transform_predicate(params["predicate"], "conditionalColumn.predicate")
        result_type = params["resultType"]
        if not _is_string_choice(result_type, {"string", "boolean"}):
            raise OperationError("conditionalColumn.resultType must be string or boolean.")
        for key in ("trueValue", "falseValue", "missingValue"):
            value = params[key]
            if value is None:
                continue
            if not isinstance(value, str if result_type == "string" else bool):
                raise OperationError(f"conditionalColumn.{key} must be {result_type} or null.")
            if isinstance(value, str) and len(value) > MAX_VIEW_VALUE_TEXT_CHARACTERS:
                raise OperationError(
                    f"conditionalColumn.{key} must not exceed {MAX_VIEW_VALUE_TEXT_CHARACTERS:,} Unicode code points."
                )
    elif kind == "dropMissingRows" and not _is_string_choice(params.get("how", "any"), {"any", "all"}):
        raise OperationError("dropMissingRows.how must be any or all.")
    elif kind == "fillMissingValues":
        params["replacement"] = _normalize_fill_missing_replacement(params["replacement"])
        replacement_kind = params["replacement"].get("kind")
        target_ids = {reference["id"] for reference in _selected_column_references(params)}
        if replacement_kind == "fallbackColumns":
            if any(reference["id"] in target_ids for reference in params["replacement"]["columns"]):
                raise OperationError("A fill target cannot also be one of its fallback columns.")
        elif replacement_kind == "directional" and any(
            rule["column"]["id"] in target_ids for rule in params["replacement"]["orderBy"]
        ):
            raise OperationError("A directional fill target cannot also be one of its ordering columns.")
        elif replacement_kind == "groupedStatistic" and any(
            key["id"] in target_ids for key in params["replacement"]["keys"]
        ):
            raise OperationError("A grouped fill target cannot also be one of its group keys.")
        elif replacement_kind == "linearInterpolation" and params["replacement"]["coordinate"]["id"] in target_ids:
            raise OperationError("A linear interpolation target cannot also be its coordinate column.")
    elif kind == "dropDuplicates" and not _is_string_choice(params.get("keep", "first"), {"first", "last", "none"}):
        raise OperationError("dropDuplicates.keep must be first, last, or none.")
    elif kind == "castColumn":
        if not _is_string_choice(params["dtype"], CAST_DTYPES):
            raise OperationError(f"castColumn.dtype must be one of: {', '.join(sorted(CAST_DTYPES))}.")
        if "inputFormat" in params and (
            params["dtype"] != "datetime"
            or not _is_string_choice(params["inputFormat"], {"DD/MM/YYYY", "MM/DD/YYYY", "YYYY-MM-DD"})
        ):
            raise OperationError("castColumn.inputFormat requires datetime and a supported fixed date layout.")
    elif kind == "formula":
        if "terms" in params:
            if any(field in params for field in ("operator", "rightColumn", "value")):
                raise OperationError("formula.terms cannot be combined with operator, rightColumn, or value.")
            terms = params["terms"]
            if not isinstance(terms, list) or not 1 <= len(terms) <= MAX_FORMULA_TERMS:
                raise OperationError(f"formula.terms must contain between 1 and {MAX_FORMULA_TERMS} terms.")
            params["terms"] = [
                _normalize_formula_term(term, f"formula.terms[{index}]") for index, term in enumerate(terms)
            ]
        else:
            if not _is_string_choice(params.get("operator"), FORMULA_OPERATORS):
                raise OperationError("formula.operator is not supported.")
            has_column = "rightColumn" in params
            has_value = "value" in params
            if has_column == has_value:
                raise OperationError("formula requires exactly one of rightColumn or numeric value.")
            if has_value:
                formula_scalar_value(params["value"])
    elif kind == "oneHotEncode" and not isinstance(params.get("prefixSeparator", "_"), str):
        raise OperationError("oneHotEncode.prefixSeparator must be a string.")
    elif kind == "multiLabelBinarize":
        if not isinstance(params["delimiter"], str) or not params["delimiter"]:
            raise OperationError("multiLabelBinarize.delimiter must be a non-empty string.")
        if not isinstance(params.get("prefix", ""), str):
            raise OperationError("multiLabelBinarize.prefix must be a string.")
    elif kind == "findReplace":
        if not isinstance(params["find"], str) or not isinstance(params["replacement"], str):
            raise OperationError("findReplace.find and replacement must be strings.")
    elif kind == "replaceMatches":
        _validate_replace_matches(params)
    elif (
        kind == "stripText"
        and params.get("characters") is not None
        and (not isinstance(params["characters"], str) or not params["characters"])
    ):
        raise OperationError("stripText.characters must be a non-empty string or null.")
    elif kind == "splitText":
        if not isinstance(params["delimiter"], str) or not params["delimiter"]:
            raise OperationError("splitText.delimiter must be a non-empty string.")
        if isinstance(params["index"], bool) or not isinstance(params["index"], int) or params["index"] < 0:
            raise OperationError("splitText.index must be a non-negative integer.")
    elif kind == "splitTextColumns":
        if not isinstance(params["delimiter"], str) or not params["delimiter"]:
            raise OperationError("splitTextColumns.delimiter must be a non-empty string.")
        new_columns = params.get("newColumns")
        if (
            not isinstance(new_columns, list)
            or not 2 <= len(new_columns) <= 64
            or not all(isinstance(name, str) and name for name in new_columns)
        ):
            raise OperationError("splitTextColumns.newColumns must contain between 2 and 64 non-empty names.")
        if len(new_columns) != len(set(new_columns)):
            raise OperationError("splitTextColumns.newColumns must contain unique names.")
    elif kind == "extractStructFields":
        fields = params.get("fields")
        if not isinstance(fields, list) or not 1 <= len(fields) <= 64:
            raise OperationError("extractStructFields.fields must contain between 1 and 64 field/output pairs.")
        normalized_fields = []
        for index, field in enumerate(fields):
            if not isinstance(field, Mapping) or set(field) != {"field", "newColumn"}:
                raise OperationError("Each extracted field must contain exactly field and newColumn.")
            try:
                normalized_fields.append(
                    {
                        key: validate_pivot_longer_output_name(field[key], f"extractStructFields.fields[{index}].{key}")
                        for key in ("field", "newColumn")
                    }
                )
            except PivotLongerContractError as error:
                raise OperationError(str(error)) from error
        for key in ("field", "newColumn"):
            if len({field[key] for field in normalized_fields}) != len(normalized_fields):
                raise OperationError(f"extractStructFields.fields must contain unique {key} names.")
        params["fields"] = normalized_fields
    elif kind == "extractRegexGroup":
        try:
            portable_regex_contract(params.get("pattern"), params.get("group"))
            validate_portable_regex_output_name(params.get("newColumn"))
        except PortableRegexError as error:
            raise OperationError(str(error)) from error
    elif kind == "pivotLonger":
        columns = params["columns"]
        if not MIN_PIVOT_LONGER_COLUMNS <= len(columns) <= MAX_PIVOT_LONGER_COLUMNS:
            raise OperationError(
                "pivotLonger.columns must contain between "
                f"{MIN_PIVOT_LONGER_COLUMNS} and {MAX_PIVOT_LONGER_COLUMNS} column references."
            )
        try:
            label_column = validate_pivot_longer_output_name(params.get("labelColumn"), "pivotLonger.labelColumn")
            value_column = validate_pivot_longer_output_name(params.get("valueColumn"), "pivotLonger.valueColumn")
        except PivotLongerContractError as error:
            raise OperationError(str(error)) from error
        if portable_pivot_longer_name_key(label_column) == portable_pivot_longer_name_key(value_column):
            raise OperationError("pivotLonger label and value output names must differ case-insensitively.")
    elif kind == "lookupColumns":
        try:
            normalized = validate_lookup_params(params)
        except LookupContractError as error:
            raise OperationError(str(error)) from error
        for index, key in enumerate(normalized["keys"]):
            key["column"] = _normalize_column_reference(key["column"], f"lookupColumns.keys[{index}].column")
        if len({key["column"]["id"] for key in normalized["keys"]}) != len(normalized["keys"]):
            raise OperationError("lookupColumns.keys must reference distinct columns.")
        params.update(normalized)
    elif kind == "pivotWider":
        if params["namesFrom"]["id"] == params["valuesFrom"]["id"]:
            raise OperationError("pivotWider namesFrom and valuesFrom must reference distinct columns.")
        try:
            params["outputs"] = validate_pivot_wider_outputs(params.get("outputs"))
        except PivotWiderContractError as error:
            raise OperationError(str(error)) from error
    elif kind == "roundNumber" and (
        isinstance(params.get("decimals", 0), bool) or not isinstance(params.get("decimals", 0), int)
    ):
        raise OperationError("roundNumber.decimals must be an integer.")
    elif kind == "formatDatetime" and (not isinstance(params["format"], str) or not params["format"]):
        raise OperationError("formatDatetime.format must be a non-empty string.")
    elif kind == "extractDatetimePart" and not _is_string_choice(params.get("part"), _EXTRACT_DATETIME_PARTS):
        raise OperationError("extractDatetimePart.part is not a supported datetime component.")
    elif kind == "truncateDatetime" and not _is_string_choice(params.get("part"), _TRUNCATE_DATETIME_PARTS):
        raise OperationError("truncateDatetime.part is not a supported truncation boundary.")
    elif kind == "dateDiff":
        if not _is_string_choice(params.get("unit"), _DATE_DIFF_UNITS):
            raise OperationError("dateDiff.unit must be day, hour, or second.")
        if params["startColumn"]["id"] == params["endColumn"]["id"]:
            raise OperationError("dateDiff.startColumn and endColumn must reference distinct columns.")
    elif kind == "dateAdd":
        amount = params.get("amount")
        if (
            isinstance(amount, bool)
            or not isinstance(amount, int)
            or not -_MAX_DATE_ADD_AMOUNT <= amount <= _MAX_DATE_ADD_AMOUNT
        ):
            raise OperationError(
                f"dateAdd.amount must be an integer from -{_MAX_DATE_ADD_AMOUNT:,} to {_MAX_DATE_ADD_AMOUNT:,}."
            )
        if not _is_string_choice(params.get("unit"), _DATE_ADD_UNITS):
            raise OperationError("dateAdd.unit is not a supported calendar or clock unit.")
    elif kind == "convertTimezone":
        timezone = params.get("timezone")
        if (
            not isinstance(timezone, str)
            or not timezone
            or len(timezone) > 255
            or _TIMEZONE_NAME.fullmatch(timezone) is None
        ):
            raise OperationError("convertTimezone.timezone must be a bounded IANA timezone name.")
        try:
            ZoneInfo(timezone)
        except (ZoneInfoNotFoundError, ValueError) as error:
            raise OperationError(f"convertTimezone.timezone is not a recognized IANA timezone: {timezone}.") from error
    elif kind == "windowFunction":
        function = params.get("function")
        if not _is_string_choice(function, _WINDOW_FUNCTIONS):
            raise OperationError("windowFunction.function is not a supported window function.")
        params["partitionBy"] = _normalize_column_reference_list(
            params["partitionBy"], "windowFunction.partitionBy", allow_empty=True
        )
        if len(params["partitionBy"]) > _MAX_WINDOW_COLUMNS:
            raise OperationError(f"windowFunction.partitionBy may contain at most {_MAX_WINDOW_COLUMNS} columns.")
        params["orderBy"] = _normalize_transform_sort_rules(
            params["orderBy"], "windowFunction.orderBy", allow_empty=True
        )
        if len(params["orderBy"]) > _MAX_WINDOW_COLUMNS:
            raise OperationError(f"windowFunction.orderBy may contain at most {_MAX_WINDOW_COLUMNS} columns.")
        has_column = "column" in params
        if function in _WINDOW_RANKING_FUNCTIONS:
            if has_column:
                raise OperationError(f"windowFunction.column is not used by {function}.")
        elif not has_column:
            raise OperationError(f"windowFunction.column is required for {function}.")
        if "offset" in params:
            if function not in _WINDOW_OFFSET_FUNCTIONS:
                raise OperationError(f"windowFunction.offset is only valid for lag and lead, not {function}.")
            offset = params["offset"]
            if isinstance(offset, bool) or not isinstance(offset, int) or not 1 <= offset <= _MAX_WINDOW_PARAMETER:
                raise OperationError(f"windowFunction.offset must be an integer from 1 to {_MAX_WINDOW_PARAMETER:,}.")
        if "window" in params:
            if function not in _WINDOW_ROLLING_FUNCTIONS:
                raise OperationError(
                    f"windowFunction.window is only valid for rolling_mean and rolling_sum, not {function}."
                )
            window_size = params["window"]
            if (
                isinstance(window_size, bool)
                or not isinstance(window_size, int)
                or not 1 <= window_size <= _MAX_WINDOW_PARAMETER
            ):
                raise OperationError(f"windowFunction.window must be an integer from 1 to {_MAX_WINDOW_PARAMETER:,}.")
        elif function in _WINDOW_ROLLING_FUNCTIONS:
            raise OperationError(f"windowFunction.window is required for {function}.")
    elif kind == "binColumn":
        method = params.get("method")
        if not _is_string_choice(method, _BINNING_METHODS):
            raise OperationError("binColumn.method must be equalWidth, quantile, or custom.")
        if method == "equalWidth":
            if "binCount" not in params or "quantile" in params or "thresholds" in params:
                raise OperationError("Equal-width binning requires binCount and no quantile or thresholds.")
            bin_count = params["binCount"]
            if isinstance(bin_count, bool) or not isinstance(bin_count, int) or not 2 <= bin_count <= 64:
                raise OperationError("binColumn.binCount must be an integer from 2 to 64.")
        elif method == "quantile":
            if "quantile" not in params or "binCount" in params or "thresholds" in params:
                raise OperationError("Quantile binning requires quantile and no binCount or thresholds.")
            if not _is_string_choice(params["quantile"], {"quartiles", "deciles"}):
                raise OperationError("binColumn.quantile must be quartiles or deciles.")
        else:
            if "thresholds" not in params or "binCount" in params or "quantile" in params:
                raise OperationError("Custom binning requires thresholds and no binCount or quantile.")
            thresholds = params["thresholds"]
            if not isinstance(thresholds, list) or not 1 <= len(thresholds) <= 64:
                raise OperationError("binColumn.thresholds must contain between 1 and 64 values.")
            if any(
                isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not isfinite(threshold)
                for threshold in thresholds
            ):
                raise OperationError("binColumn.thresholds must contain finite numeric values.")
            if any(not (thresholds[index - 1] < thresholds[index]) for index in range(1, len(thresholds))):
                raise OperationError("binColumn.thresholds must be strictly ascending.")
    elif kind == "groupBy":
        aggregations = params["aggregations"]
        if not isinstance(aggregations, list) or not aggregations:
            raise OperationError("groupBy.aggregations must be a non-empty array.")
        normalized_aggregations: list[dict[str, Any]] = []
        for index, aggregation in enumerate(aggregations):
            if not isinstance(aggregation, Mapping):
                raise OperationError("Each aggregation must be an object.")
            fields = set(aggregation)
            missing = {"column", "operation", "alias"} - fields
            if missing:
                raise OperationError("Each aggregation is missing required fields: " + ", ".join(sorted(missing)) + ".")
            unexpected = fields - {"column", "operation", "alias"}
            if unexpected:
                raise OperationError(
                    "Each aggregation contains unknown fields: " + ", ".join(sorted(map(str, unexpected))) + "."
                )
            if not isinstance(aggregation.get("alias"), str) or not aggregation["alias"]:
                raise OperationError("Each aggregation must contain a non-empty alias.")
            if not _is_string_choice(aggregation.get("operation"), AGGREGATIONS):
                raise OperationError(f"Unsupported aggregation: {aggregation.get('operation')!r}.")
            normalized_aggregations.append(
                {
                    "column": _normalize_column_reference(
                        aggregation.get("column"), f"groupBy.aggregations[{index}].column"
                    ),
                    "operation": aggregation["operation"],
                    "alias": aggregation["alias"],
                }
            )
        params["aggregations"] = normalized_aggregations
        aliases = [str(aggregation["alias"]) for aggregation in normalized_aggregations]
        if len(aliases) != len(set(aliases)):
            raise OperationError("groupBy aggregation aliases must be unique.")
        key_names = {reference["name"] for reference in params["keys"]}
        if key_names & set(aliases):
            raise OperationError("groupBy aggregation aliases cannot duplicate a group key.")
    elif kind == "customCode":
        code = params["code"]
        if not isinstance(code, str) or not code.strip():
            raise OperationError("customCode.code must be non-empty Python code assigning a dataframe to result.")
        try:
            code_size = len(code.encode("utf-8"))
        except UnicodeEncodeError as error:
            raise OperationError("customCode.code must contain valid Unicode text.") from error
        if code_size > MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES:
            raise OperationError(
                f"customCode.code may contain at most {MAX_PYTHON_CUSTOM_CODE_UTF8_BYTES:,} UTF-8 bytes."
            )
        try:
            validate_custom_code_scope(code)
        except CustomCodeScopeError as error:
            raise OperationError(str(error)) from error
    elif kind == "sqlQuery":
        try:
            params["query"] = validate_read_only_sql_query(params["query"])
        except SqlQueryError as error:
            raise OperationError(str(error)) from error
    elif kind == "sliceRows":
        _validate_slice_rows_params(params)
    elif kind == "combineColumns":
        columns = params.get("columns")
        if not isinstance(columns, list) or not 2 <= len(columns) <= 16:
            raise OperationError("combineColumns.columns must contain between 2 and 16 column references.")
        if not isinstance(params.get("delimiter"), str) or not params["delimiter"]:
            raise OperationError("combineColumns.delimiter must be a non-empty string.")
        if not _is_string_choice(params.get("nullHandling"), _COMBINE_NULL_HANDLINGS):
            raise OperationError("combineColumns.nullHandling must be skipNulls, propagateNull, or emptyString.")
    elif kind == "appendFile":
        try:
            normalized_source = validate_append_source_params(params)
        except ValueError as error:
            raise OperationError(str(error)) from error
        params.clear()
        params.update(normalized_source)
    elif kind == "joinTables":
        try:
            normalized_join = validate_join_tables_params(params)
        except ValueError as error:
            raise OperationError(str(error)) from error
        normalized_keys = []
        for index, key in enumerate(normalized_join["keys"]):
            normalized_keys.append(
                {
                    "column": _normalize_column_reference(key["column"], f"joinTables.keys[{index}].column"),
                    "rightColumn": key["rightColumn"],
                }
            )
        if len({key["column"]["id"] for key in normalized_keys}) != len(normalized_keys):
            raise OperationError("joinTables.keys must reference distinct columns.")
        normalized_join["keys"] = normalized_keys
        params.clear()
        params.update(normalized_join)


def _validate_slice_rows_params(params: Mapping[str, Any]) -> None:
    mode = params.get("mode")
    if not _is_string_choice(mode, _SLICE_ROW_MODES):
        raise OperationError("sliceRows.mode must be first, last, or random.")
    if mode in {"first", "last"}:
        if "count" not in params:
            raise OperationError(f"sliceRows.mode {mode} requires count.")
        _validate_slice_count(params["count"])
        for key in ("percentage", "seed", "stratifyColumn"):
            if key in params:
                raise OperationError(f"sliceRows.mode {mode} does not accept {key}.")
        return
    if "seed" not in params:
        raise OperationError("sliceRows.mode random requires seed.")
    _validate_slice_seed(params["seed"])
    has_count = "count" in params
    has_percentage = "percentage" in params
    if has_count == has_percentage:
        raise OperationError("sliceRows.mode random requires exactly one of count or percentage.")
    if has_count:
        _validate_slice_count(params["count"])
    else:
        percentage = params["percentage"]
        if (
            isinstance(percentage, bool)
            or not isinstance(percentage, (int, float))
            or not isfinite(percentage)
            or not 0 < percentage <= 100
        ):
            raise OperationError("sliceRows.percentage must be a finite number greater than 0 and at most 100.")


def _validate_slice_count(value: Any) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= _SLICE_ROW_MAX_COUNT:
        raise OperationError("sliceRows.count must be a non-negative safe integer.")


def _validate_slice_seed(value: Any) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= _SLICE_ROW_MAX_SEED:
        raise OperationError("sliceRows.seed must be an integer from 0 to 2147483647.")


def _normalize_bulk_column_selection(kind: str, params: dict[str, Any]) -> None:
    has_column = "column" in params
    has_columns = "columns" in params
    if has_column == has_columns:
        raise OperationError(f"{kind} requires exactly one of column or columns.")
    if has_column:
        params["column"] = _normalize_column_reference(params["column"], f"{kind}.column")
    if has_columns:
        params["columns"] = _normalize_column_reference_list(params["columns"], f"{kind}.columns")
    references = _selected_column_references(params)
    if len(references) > _MAX_BULK_COLUMNS:
        raise OperationError(f"{kind}.columns may contain at most {_MAX_BULK_COLUMNS} columns.")
    if (
        kind in {"stripText", "capitalizeText", "lowerText", "upperText", "roundNumber"}
        and "newColumn" in params
        and len(references) != 1
    ):
        raise OperationError(f"{kind}.newColumn is only allowed when one column is selected.")


def _selected_column_references(params: Mapping[str, Any]) -> list[dict[str, Any]]:
    columns = params.get("columns")
    if isinstance(columns, list):
        return [reference for reference in columns if isinstance(reference, dict)]
    column = params.get("column")
    return [dict(column)] if isinstance(column, Mapping) else []


def _normalize_fill_missing_replacement(value: Any) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise OperationError("fillMissingValues.replacement must be an object.")
    kind = value.get("kind")
    if _is_string_choice(kind, {"mean", "median", "mostFrequent"}):
        if set(value) != {"kind"}:
            label = {"mean": "mean", "median": "median", "mostFrequent": "most common value"}[kind]
            raise OperationError(f"A {label} fill replacement may contain only kind.")
        return {"kind": kind}
    if kind == "fallbackColumns":
        if set(value) != {"kind", "columns"}:
            raise OperationError("A fallback-column replacement must contain exactly kind and columns.")
        columns = _normalize_column_reference_list(
            value.get("columns"),
            "fillMissingValues.replacement.columns",
        )
        if len(columns) > _MAX_FILL_FALLBACK_COLUMNS:
            raise OperationError(
                f"A fallback-column replacement may contain at most {_MAX_FILL_FALLBACK_COLUMNS} columns."
            )
        return {
            "kind": kind,
            "columns": columns,
        }
    if kind == "directional":
        fields = set(value)
        missing = {"kind", "direction", "orderBy"} - fields
        if missing:
            raise OperationError(
                "A directional fill replacement is missing required fields: " + ", ".join(sorted(missing)) + "."
            )
        unexpected = fields - {"kind", "direction", "orderBy", "maxGap"}
        if unexpected:
            raise OperationError(
                "A directional fill replacement contains unknown fields: "
                + ", ".join(sorted(map(str, unexpected)))
                + "."
            )
        direction = value.get("direction")
        if not _is_string_choice(direction, {"forward", "backward"}):
            raise OperationError("A directional fill direction must be forward or backward.")
        result: dict[str, Any] = {
            "kind": kind,
            "direction": direction,
            "orderBy": _normalize_transform_sort_rules(
                value.get("orderBy"),
                "fillMissingValues.replacement.orderBy",
                allow_empty=False,
            ),
        }
        if "maxGap" in value:
            max_gap = value.get("maxGap")
            if type(max_gap) is not int or not 1 <= max_gap <= _MAX_DIRECTIONAL_FILL_GAP:
                raise OperationError(
                    f"A directional fill maxGap must be an integer from 1 to {_MAX_DIRECTIONAL_FILL_GAP:,}."
                )
            result["maxGap"] = max_gap
        return result
    if kind == "groupedStatistic":
        if set(value) != {"kind", "statistic", "keys"}:
            raise OperationError("A grouped-statistic replacement must contain exactly kind, statistic, and keys.")
        statistic = value.get("statistic")
        if not _is_string_choice(statistic, {"mean", "median", "mostFrequent"}):
            raise OperationError("A grouped-statistic fill must use mean, median, or mostFrequent.")
        return {
            "kind": kind,
            "statistic": statistic,
            "keys": _normalize_column_reference_list(
                value.get("keys"),
                "fillMissingValues.replacement.keys",
            ),
        }
    if kind == "linearInterpolation":
        fields = set(value)
        missing = {"kind", "coordinate"} - fields
        if missing:
            raise OperationError(
                "A linear-interpolation replacement is missing required fields: " + ", ".join(sorted(missing)) + "."
            )
        unexpected = fields - {"kind", "coordinate", "maxGap"}
        if unexpected:
            raise OperationError(
                "A linear-interpolation replacement contains unknown fields: "
                + ", ".join(sorted(map(str, unexpected)))
                + "."
            )
        result = {
            "kind": kind,
            "coordinate": _normalize_column_reference(
                value.get("coordinate"),
                "fillMissingValues.replacement.coordinate",
            ),
        }
        if "maxGap" in value:
            max_gap = value.get("maxGap")
            if type(max_gap) is not int or not 1 <= max_gap <= _MAX_LINEAR_INTERPOLATION_GAP:
                raise OperationError(
                    f"A linear interpolation maxGap must be an integer from 1 to {_MAX_LINEAR_INTERPOLATION_GAP:,}."
                )
            result["maxGap"] = max_gap
        return result
    if not _is_string_choice(kind, _FILL_REPLACEMENT_KINDS):
        raise OperationError(f"Unsupported fill replacement type: {kind!r}.")
    if set(value) != {"kind", "value"}:
        raise OperationError("A typed fill replacement must contain exactly kind and value.")

    raw = value.get("value")
    if kind == "string":
        if not isinstance(raw, str) or len(raw) > MAX_VIEW_VALUE_TEXT_CHARACTERS:
            raise OperationError(
                "A string fill replacement must be text no longer than "
                f"{MAX_VIEW_VALUE_TEXT_CHARACTERS:,} Unicode code points."
            )
    elif kind == "boolean":
        if type(raw) is not bool:
            raise OperationError("A boolean fill replacement must be true or false.")
    else:
        maximum = 40 if kind == "integer" else 64 if kind in {"float", "datetime"} else 128
        if not isinstance(raw, str) or not raw or len(raw) > maximum:
            raise OperationError(f"A {kind} fill replacement has an invalid value.")
        if kind == "integer" and _FILL_INTEGER_TEXT.fullmatch(raw) is None:
            raise OperationError("An integer fill replacement must use canonical decimal digits.")
        if kind in {"float", "decimal"} and _FILL_NUMBER_TEXT.fullmatch(raw) is None:
            raise OperationError(f"A {kind} fill replacement must use a finite decimal number.")

    try:
        decoded = coerce_typed_view_value(raw, str(kind))
    except EngineError as error:
        raise OperationError(f"Invalid {kind} fill replacement: {error}") from error
    if kind == "integer" and not -_PORTABLE_FILL_INTEGER_LIMIT <= decoded <= _PORTABLE_FILL_INTEGER_LIMIT:
        raise OperationError("An integer fill replacement must stay within the portable 38-digit envelope.")
    if kind == "float" and not isfinite(decoded):
        raise OperationError("A float fill replacement must be finite.")
    if kind == "decimal":
        assert isinstance(decoded, Decimal)
        digits = len(decoded.as_tuple().digits)
        if not decoded.is_finite() or digits > 38 or (decoded != 0 and not -38 <= decoded.adjusted() <= 37):
            raise OperationError("A decimal fill replacement must fit a portable 38-digit decimal.")
    return {"kind": kind, "value": raw}


def _normalize_column_reference(value: Any, label: str) -> dict[str, str]:
    if not isinstance(value, Mapping):
        raise OperationError(f"{label} must be a column reference object containing id and name.")
    missing = {"id", "name"} - set(value)
    if missing:
        raise OperationError(f"{label} is missing required fields: {', '.join(sorted(missing))}.")
    unexpected = set(value) - {"id", "name"}
    if unexpected:
        raise OperationError(f"{label} contains unknown fields: {', '.join(sorted(map(str, unexpected)))}.")
    reference_id = value["id"]
    name = value["name"]
    if not isinstance(reference_id, str) or not reference_id:
        raise OperationError(f"{label}.id must be a non-empty string.")
    if not isinstance(name, str):
        raise OperationError(f"{label}.name must be a string.")
    return {"id": reference_id, "name": name}


def _normalize_column_reference_list(
    value: Any,
    label: str,
    *,
    allow_empty: bool = False,
) -> list[dict[str, str]]:
    if not isinstance(value, list) or (not allow_empty and not value):
        qualifier = "an array" if allow_empty else "a non-empty array"
        raise OperationError(f"{label} must be {qualifier} of column references.")
    normalized = [_normalize_column_reference(item, f"{label}[{index}]") for index, item in enumerate(value)]
    identifiers = [reference["id"] for reference in normalized]
    if len(identifiers) != len(set(identifiers)):
        raise OperationError(f"{label} contains duplicate column identities.")
    return normalized


def _normalize_transform_sort_rules(value: Any, label: str, *, allow_empty: bool) -> list[dict[str, Any]]:
    if not isinstance(value, list) or (not allow_empty and not value):
        qualifier = "an array" if allow_empty else "a non-empty array"
        raise OperationError(f"{label} must be {qualifier}.")
    normalized: list[dict[str, Any]] = []
    for index, rule in enumerate(value):
        rule_label = f"{label}[{index}]"
        if not isinstance(rule, Mapping):
            raise OperationError(f"{rule_label} must be an object.")
        fields = set(rule)
        missing = {"column", "direction", "nulls"} - fields
        if missing:
            raise OperationError(f"{rule_label} is missing required fields: {', '.join(sorted(missing))}.")
        unexpected = fields - {"column", "direction", "nulls"}
        if unexpected:
            raise OperationError(f"{rule_label} contains unknown fields: {', '.join(sorted(map(str, unexpected)))}.")
        if not _is_string_choice(rule.get("direction"), {"asc", "desc"}) or not _is_string_choice(
            rule.get("nulls"), {"first", "last"}
        ):
            raise OperationError("Sort directions and null ordering are invalid.")
        normalized.append(
            {
                "column": _normalize_column_reference(rule.get("column"), f"{rule_label}.column"),
                "direction": rule["direction"],
                "nulls": rule["nulls"],
            }
        )
    _reject_duplicate_reference_identities((rule["column"] for rule in normalized), label)
    return normalized


def _normalize_transform_predicate(predicate: Any, label: str) -> dict[str, Any]:
    if not isinstance(predicate, Mapping):
        raise OperationError(f"{label} must be an object.")
    predicate_fields = set(predicate)
    missing = {"kind", "operator"} - predicate_fields
    if missing:
        raise OperationError(f"{label} is missing required fields: {', '.join(sorted(missing))}.")
    unexpected = predicate_fields - {"kind", "operator", "value", "secondValue"}
    if unexpected:
        raise OperationError(f"{label} contains unknown fields: {', '.join(sorted(map(str, unexpected)))}.")
    if predicate.get("kind") != "predicate":
        raise OperationError(f"{label}.kind must be 'predicate'.")
    operator = predicate.get("operator") if isinstance(predicate, Mapping) else None
    if not _is_string_choice(operator, FILTER_OPERATORS):
        raise OperationError(f"Unsupported filter operator: {operator!r}.")
    if operator not in {"isNull", "isNotNull", "isNaN", "isNotNaN"} and "value" not in predicate:
        raise OperationError(f"Filter operator {operator} requires a value.")
    if operator == "between" and "secondValue" not in predicate:
        raise OperationError("Filter operator between requires a secondValue.")
    for key in ("value", "secondValue"):
        if (
            key in predicate
            and isinstance(predicate[key], str)
            and len(predicate[key]) > MAX_VIEW_VALUE_TEXT_CHARACTERS
        ):
            raise OperationError(
                f"{label}.{key} must not exceed {MAX_VIEW_VALUE_TEXT_CHARACTERS:,} Unicode code points."
            )
    return dict(predicate)


def _normalize_transform_filter_model(value: Any) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise OperationError("filterRows.filterModel must be an object.")
    fields = set(value)
    missing = {"filters", "sort"} - fields
    if missing:
        raise OperationError(f"filterRows.filterModel is missing required fields: {', '.join(sorted(missing))}.")
    unexpected = fields - {"logic", "filters", "sort"}
    if unexpected:
        raise OperationError(
            f"filterRows.filterModel contains unknown fields: {', '.join(sorted(map(str, unexpected)))}."
        )
    if not isinstance(value.get("filters"), list):
        raise OperationError("filterRows.filterModel.filters must be an array.")
    if not _is_string_choice(value.get("logic", "and"), {"and", "or"}):
        raise OperationError("filterRows.filterModel.logic must be either 'and' or 'or'.")
    sort = _normalize_transform_sort_rules(value["sort"], "filterRows.filterModel.sort", allow_empty=True)

    filters: list[dict[str, Any]] = []
    for index, column_filter in enumerate(value["filters"]):
        label = f"filterRows.filterModel.filters[{index}]"
        if not isinstance(column_filter, Mapping):
            raise OperationError(f"{label} must be an object.")
        filter_fields = set(column_filter)
        missing = {"column", "type", "predicates"} - filter_fields
        if missing:
            raise OperationError(f"{label} is missing required fields: {', '.join(sorted(missing))}.")
        unexpected = filter_fields - {"column", "type", "logic", "valueFilter", "predicates"}
        if unexpected:
            raise OperationError(f"{label} contains unknown fields: {', '.join(sorted(map(str, unexpected)))}.")
        if not _is_string_choice(column_filter.get("type"), COLUMN_TYPES):
            raise OperationError(f"{label}.type is not a supported column type.")
        if not _is_string_choice(column_filter.get("logic", "and"), {"and", "or"}):
            raise OperationError("Column filter logic must be either 'and' or 'or'.")
        predicates = column_filter["predicates"]
        if not isinstance(predicates, list):
            raise OperationError("Column filter predicates must be an array.")
        normalized_predicates: list[dict[str, Any]] = []
        for predicate_index, predicate in enumerate(predicates):
            predicate_label = f"{label}.predicates[{predicate_index}]"
            normalized_predicates.append(_normalize_transform_predicate(predicate, predicate_label))

        value_filter = column_filter.get("valueFilter")
        if value_filter is not None:
            if not isinstance(value_filter, Mapping):
                raise OperationError("Column valueFilter must be an object.")
            value_fields = set(value_filter)
            missing = {"kind", "selectedValues", "includeNulls", "includeNaN"} - value_fields
            if missing:
                raise OperationError(f"Column valueFilter is missing required fields: {', '.join(sorted(missing))}.")
            unexpected = value_fields - {"kind", "selectedValues", "includeNulls", "includeNaN", "search"}
            if unexpected:
                raise OperationError(
                    f"Column valueFilter contains unknown fields: {', '.join(sorted(map(str, unexpected)))}."
                )
            if value_filter.get("kind") != "values" or not isinstance(value_filter.get("selectedValues"), list):
                raise OperationError("Column valueFilter must contain kind 'values' and a selectedValues array.")
            for value_index, selected_value in enumerate(value_filter["selectedValues"]):
                if isinstance(selected_value, str) and len(selected_value) > MAX_VIEW_VALUE_TEXT_CHARACTERS:
                    raise OperationError(
                        "Column valueFilter.selectedValues"
                        f"[{value_index}] must not exceed "
                        f"{MAX_VIEW_VALUE_TEXT_CHARACTERS:,} Unicode code points."
                    )
            for key in ("includeNulls", "includeNaN"):
                if not isinstance(value_filter[key], bool):
                    raise OperationError(f"Column valueFilter.{key} must be a boolean.")
            if "search" in value_filter and not isinstance(value_filter["search"], str):
                raise OperationError("Column valueFilter.search must be a string.")

        normalized_filter = {
            **dict(column_filter),
            "column": _normalize_column_reference(column_filter.get("column"), f"{label}.column"),
            "predicates": normalized_predicates,
        }
        if value_filter is not None:
            normalized_filter["valueFilter"] = dict(value_filter)
        filters.append(normalized_filter)

    _reject_duplicate_reference_identities(
        (column_filter["column"] for column_filter in filters),
        "filterRows.filterModel.filters",
    )

    normalized: dict[str, Any] = {"filters": filters, "sort": sort}
    if "logic" in value:
        normalized["logic"] = value["logic"]
    return normalized


def _validate_replace_matches(params: Mapping[str, Any]) -> None:
    for key, minimum in (("find", 1), ("replacement", 0)):
        text = params[key]
        if not isinstance(text, str) or not minimum <= len(text) <= MAX_FIND_QUERY_CHARACTERS:
            raise OperationError(
                f"replaceMatches.{key} must contain {minimum} to {MAX_FIND_QUERY_CHARACTERS:,} Unicode code points."
            )
        try:
            text.encode("utf-8")
        except UnicodeEncodeError as error:
            raise OperationError(f"replaceMatches.{key} must be valid Unicode text.") from error
    for key in ("matchCase", "wholeCell"):
        if not isinstance(params[key], bool):
            raise OperationError(f"replaceMatches.{key} must be a boolean.")
    if params["spelling"] == "r":
        raise OperationError("This Replace step matches R display text. Replay it with an R library.")
    if params["spelling"] not in {"portable", "python"}:
        raise OperationError("replaceMatches.spelling must be portable, python, or r.")
    if "row" in params:
        row = params["row"]
        if isinstance(row, bool) or not isinstance(row, int) or row < 0:
            raise OperationError("replaceMatches.row must be a non-negative integer.")
        if len(params["columns"]) != 1:
            raise OperationError("replaceMatches.row requires exactly one column.")


def _reject_duplicate_reference_identities(
    references: Any,
    label: str,
) -> None:
    identifiers = [reference["id"] for reference in references]
    if len(identifiers) != len(set(identifiers)):
        raise OperationError(f"{label} contains duplicate column identities.")


def _reject_private_column_namespace(kind: str, params: Mapping[str, Any]) -> None:
    """Keep every public operation away from the session's hidden row token."""

    references: list[tuple[str, Any]] = []
    if kind == "sortRows":
        references.extend(("rules.column.name", rule["column"].get("name")) for rule in params["rules"])
    elif kind == "filterRows":
        model = params["filterModel"]
        references.extend(("filterModel.filters.column.name", item["column"].get("name")) for item in model["filters"])
        references.extend(
            ("filterModel.sort.column.name", item["column"].get("name")) for item in model.get("sort", [])
        )
    elif kind in {"dropMissingRows", "dropDuplicates"}:
        references.extend(("columns.name", item.get("name")) for item in params.get("columns", []))
    elif kind in {
        "selectColumns",
        "dropColumns",
        "oneHotEncode",
        "markDuplicates",
        "pivotLonger",
        "replaceMatches",
        "combineColumns",
    }:
        references.extend(("columns.name", item.get("name")) for item in params["columns"])
    elif kind == "sliceRows" and "stratifyColumn" in params:
        references.append(("stratifyColumn.name", params["stratifyColumn"].get("name")))
    elif kind in {
        "renameColumn",
        "cloneColumn",
        "castColumn",
        "conditionalColumn",
        "textLength",
        "denseRank",
        "multiLabelBinarize",
        "fillMissingValues",
        "findReplace",
        "stripText",
        "splitText",
        "splitTextColumns",
        "extractStructFields",
        "explodeList",
        "extractRegexGroup",
        "capitalizeText",
        "lowerText",
        "upperText",
        "minMaxScale",
        "roundNumber",
        "floorNumber",
        "ceilNumber",
        "formatDatetime",
        "extractDatetimePart",
        "truncateDatetime",
        "dateAdd",
        "convertTimezone",
        "binColumn",
        "pivotWider",
    }:
        if kind == "pivotWider":
            references.extend(
                (
                    ("namesFrom.name", params["namesFrom"].get("name")),
                    ("valuesFrom.name", params["valuesFrom"].get("name")),
                )
            )
        elif kind in _BULK_COLUMN_KINDS:
            references.extend(
                ("column.name", reference.get("name")) for reference in _selected_column_references(params)
            )
        else:
            references.append(("column.name", params["column"].get("name")))
        if kind == "fillMissingValues" and params["replacement"].get("kind") == "fallbackColumns":
            references.extend(
                ("replacement.columns.name", item.get("name")) for item in params["replacement"]["columns"]
            )
        elif kind == "fillMissingValues" and params["replacement"].get("kind") == "directional":
            references.extend(
                ("replacement.orderBy.column.name", rule["column"].get("name"))
                for rule in params["replacement"]["orderBy"]
            )
        elif kind == "fillMissingValues" and params["replacement"].get("kind") == "groupedStatistic":
            references.extend(("replacement.keys.name", key.get("name")) for key in params["replacement"]["keys"])
        elif kind == "fillMissingValues" and params["replacement"].get("kind") == "linearInterpolation":
            references.append(("replacement.coordinate.name", params["replacement"]["coordinate"].get("name")))
    elif kind == "expression":

        def collect_node(node: Mapping[str, Any], label: str) -> None:
            node_kind = node.get("kind")
            if node_kind in {"column", "condition"}:
                references.append((f"{label}.column.name", node["column"].get("name")))
            elif node_kind == "binary":
                collect_node(node["left"], f"{label}.left")
                collect_node(node["right"], f"{label}.right")
            elif node_kind == "call":
                for index, argument in enumerate(node["arguments"]):
                    collect_node(argument, f"{label}.arguments[{index}]")
            elif node_kind == "logic":
                for index, operand in enumerate(node["operands"]):
                    collect_node(operand, f"{label}.operands[{index}]")
            elif node_kind == "case":
                for index, branch in enumerate(node["branches"]):
                    collect_node(branch["when"], f"{label}.branches[{index}].when")
                    collect_node(branch["then"], f"{label}.branches[{index}].then")
                collect_node(node["otherwise"], f"{label}.otherwise")

        collect_node(params["expression"], "expression")
    elif kind == "dateDiff":
        references.extend(
            (
                ("startColumn.name", params["startColumn"].get("name")),
                ("endColumn.name", params["endColumn"].get("name")),
            )
        )
    elif kind == "formula":
        references.append(("leftColumn.name", params["leftColumn"].get("name")))
        if "rightColumn" in params:
            references.append(("rightColumn.name", params["rightColumn"].get("name")))
        if "terms" in params:
            for index, term in enumerate(params["terms"]):
                if "rightColumn" in term:
                    references.append((f"terms[{index}].rightColumn.name", term["rightColumn"].get("name")))
    elif kind == "windowFunction":
        references.extend(("partitionBy.name", reference.get("name")) for reference in params["partitionBy"])
        references.extend(("orderBy.column.name", rule["column"].get("name")) for rule in params["orderBy"])
        if "column" in params:
            references.append(("column.name", params["column"].get("name")))
    elif kind == "groupBy":
        references.extend(("keys.name", reference.get("name")) for reference in params["keys"])
        for aggregation in params["aggregations"]:
            references.extend(
                (
                    ("aggregations.column.name", aggregation["column"].get("name")),
                    ("aggregations.alias", aggregation["alias"]),
                )
            )
    elif kind == "byExample":
        references.extend(("sourceColumns.name", reference.get("name")) for reference in params["sourceColumns"])
    elif kind == "lookupColumns":
        for key in params["keys"]:
            references.extend(
                (("keys.column.name", key["column"].get("name")), ("keys.lookupColumn", key["lookupColumn"]))
            )
        for column in params["columns"]:
            references.extend(
                (("columns.lookupColumn", column["lookupColumn"]), ("columns.newColumn", column["newColumn"]))
            )
    elif kind == "joinTables":
        for key in params["keys"]:
            references.extend(
                (("keys.column.name", key["column"].get("name")), ("keys.rightColumn", key["rightColumn"]))
            )
        for column in params["columns"]:
            references.extend(
                (("columns.rightColumn", column["rightColumn"]), ("columns.newColumn", column["newColumn"]))
            )

    for output_field in ("newName", "newColumn"):
        if output_field in params:
            references.append((output_field, params[output_field]))
    if kind == "splitTextColumns":
        references.extend(("newColumns", name) for name in params["newColumns"])
    if kind == "extractStructFields":
        references.extend(("fields.newColumn", field["newColumn"]) for field in params["fields"])
    if kind == "pivotLonger":
        references.extend(
            (
                ("labelColumn", params["labelColumn"]),
                ("valueColumn", params["valueColumn"]),
            )
        )
    if kind == "pivotWider":
        references.extend(("outputs.name", output["name"]) for output in params["outputs"])
    if kind == "multiLabelBinarize" and "prefix" in params:
        references.append(("prefix", params["prefix"]))
    if kind in {"appendFile", "joinTables"} and "variable" in params:
        references.append(("variable", params["variable"]))

    for label, name in references:
        if is_internal_row_id_label(name):
            raise OperationError(f"{kind}.{label} uses Open Wrangler's reserved private row-identity prefix.")


def _is_string_choice(value: Any, choices: Collection[str]) -> TypeGuard[str]:
    return isinstance(value, str) and value in choices


def _is_string_list(value: Any, *, allow_empty: bool = False) -> bool:
    return (
        isinstance(value, list)
        and (allow_empty or bool(value))
        and all(isinstance(item, str) and item for item in value)
    )
