from __future__ import annotations

import re
from collections.abc import Iterator, Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass
from math import isfinite
from typing import Any

from .convert_type import cast_refusal
from .engines.base import (
    REPLACE_MATCHES_TYPES,
    VIEW_COMPARABLE_TYPES,
    is_internal_row_id_label,
    replace_matches_is_portable,
)
from .lookup import LOOKUP_KEY_TYPES
from .pivot_longer import PIVOT_LONGER_SCALAR_TYPES, portable_pivot_longer_name_key
from .pivot_wider import PIVOT_WIDER_VALUE_TYPES, checked_pivot_wider_column_count

_GROUP_KEY_TYPES = {
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
    "binary",
}
_GROUPED_FILL_KEY_TYPES = _GROUP_KEY_TYPES - {"binary"}
_NUMERIC_AGGREGATION_TYPES = {"integer", "float", "decimal"}
_ORDERED_AGGREGATION_TYPES = {
    "string",
    "integer",
    "float",
    "decimal",
    "boolean",
    "datetime",
    "date",
    "duration",
}
_DISTINCT_AGGREGATION_TYPES = _GROUP_KEY_TYPES
_WINDOW_RANKING_FUNCTIONS = {"row_number", "rank", "dense_rank"}
_WINDOW_NUMERIC_FUNCTIONS = {
    "cumsum",
    "cummean",
    "cummin",
    "cummax",
    "rolling_mean",
    "rolling_sum",
    "pct_change",
    "percent_of_group",
}
# Each adapter formats floats, booleans, datetimes, decimals, durations, and
# binary values differently when coercing them to text. Strings, base-10
# integers, and ISO dates are the deliberately small portable intersection.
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
_BY_EXAMPLE_TEXT_INPUT_TYPES = {"string", "integer", "date", "null"}
# Decimal mixed arithmetic is not portable: Pandas object Decimal values reject
# float operands while Polars and DuckDB may promote them. Keep direct Decimal
# copies valid, but admit only native integer/float arithmetic expressions.
_BY_EXAMPLE_ARITHMETIC_INPUT_TYPES = {"integer", "float"}
_FILL_VALUE_KINDS_BY_COLUMN = {
    "string": {"string"},
    "integer": {"integer"},
    "float": {"integer", "float"},
    "decimal": {"integer", "decimal"},
    "boolean": {"boolean"},
    "date": {"date"},
    "datetime": {"datetime"},
    "unknown": {"string", "integer", "float", "decimal", "boolean", "date", "datetime"},
}
_MAX_FILL_FALLBACK_COLUMNS = 64
_MAX_DIRECTIONAL_FILL_GAP = 1_000_000
_MAX_LINEAR_INTERPOLATION_GAP = 1_000_000
_BY_EXAMPLE_TEXT_KINDS = {
    "slice",
    "split",
    "regexExtract",
    "regexReplace",
    "case",
    "datetimeFormat",
}


class ColumnBindingError(ValueError):
    """Raised when a public column reference cannot bind to one exact input column."""


@dataclass(frozen=True, slots=True)
class _Column:
    identifier: str
    name: str
    position: int
    semantic_type: str
    raw_type: str
    native_raw_type: bool

    def bound_reference(self) -> dict[str, str | int]:
        reference: dict[str, str | int] = {"id": self.identifier, "name": self.name, "position": self.position}
        if self.native_raw_type:
            reference["rawType"] = self.raw_type
            reference["type"] = self.semantic_type
        return reference


class _BindingContext:
    def __init__(
        self,
        schema: Sequence[Mapping[str, Any]],
        lineage: Sequence[Mapping[str, str]],
    ) -> None:
        if len(schema) != len(lineage):
            raise ColumnBindingError("Column binding schema and lineage lengths differ.")

        self.columns: list[_Column] = []
        self.by_id: dict[str, _Column] = {}
        for position, (schema_column, identity) in enumerate(zip(schema, lineage, strict=True)):
            if not isinstance(schema_column, Mapping) or "name" not in schema_column:
                raise ColumnBindingError(f"Column schema at position {position} has no name.")
            if not isinstance(identity, Mapping):
                raise ColumnBindingError(f"Column lineage at position {position} must be an object.")
            schema_name = str(schema_column["name"])
            semantic_type = schema_column.get("type")
            # Runtime schemas always include rawType. Tests and older private
            # callers may provide only the semantic type; treating that as the
            # raw identity keeps unrelated binding behavior compatible while
            # pivotLonger still compares exact runtime raw types when present.
            raw_type = schema_column.get("rawType", semantic_type)
            identifier = identity.get("id")
            identity_name = identity.get("name")
            if not isinstance(semantic_type, str) or not semantic_type:
                raise ColumnBindingError(f"Column schema at position {position} has an invalid semantic type.")
            if not isinstance(raw_type, str) or not raw_type:
                raise ColumnBindingError(f"Column schema at position {position} has an invalid raw type.")
            if not isinstance(identifier, str) or not identifier:
                raise ColumnBindingError(f"Column lineage at position {position} has an invalid identity.")
            if not isinstance(identity_name, str):
                raise ColumnBindingError(f"Column lineage at position {position} has an invalid name.")
            if schema_name != identity_name:
                raise ColumnBindingError(
                    f"Column lineage name mismatch at position {position}: "
                    f"schema has {schema_name!r}, lineage has {identity_name!r}."
                )
            if identifier in self.by_id:
                raise ColumnBindingError(f"Duplicate column identity in the input schema: {identifier}")
            column = _Column(identifier, schema_name, position, semantic_type, raw_type, "rawType" in schema_column)
            self.columns.append(column)
            self.by_id[identifier] = column
        name_counts: dict[str, int] = {}
        for column in self.columns:
            name_counts[column.name] = name_counts.get(column.name, 0) + 1
        self.duplicate_names: set[str] = {name for name, count in name_counts.items() if count > 1}
        self.bound_duplicate_name = False

    def bind(self, reference: Any, label: str) -> dict[str, str | int]:
        if not isinstance(reference, Mapping):
            raise ColumnBindingError(f"{label} must be a column reference.")
        fields = set(reference)
        if fields != {"id", "name"}:
            missing = {"id", "name"} - fields
            if missing:
                raise ColumnBindingError(f"{label} is missing required fields: {', '.join(sorted(missing))}.")
            unexpected = fields - {"id", "name"}
            raise ColumnBindingError(
                f"{label} contains unknown fields: {', '.join(sorted(str(field) for field in unexpected))}."
            )
        identifier = reference.get("id")
        name = reference.get("name")
        if not isinstance(identifier, str) or not identifier:
            raise ColumnBindingError(f"{label}.id must be a non-empty string.")
        if not isinstance(name, str):
            raise ColumnBindingError(f"{label}.name must be a string.")
        column = self.by_id.get(identifier)
        if column is None:
            raise ColumnBindingError(f"Unknown or stale column identity for {label}: {identifier}")
        if name != column.name:
            raise ColumnBindingError(
                f"Column reference name mismatch for {label}: identity {identifier} is {column.name!r}, not {name!r}."
            )
        if column.name in self.duplicate_names:
            self.bound_duplicate_name = True
        return column.bound_reference()

    def bind_many(self, references: Any, label: str) -> list[dict[str, str | int]]:
        if not isinstance(references, list):
            raise ColumnBindingError(f"{label} must be an array of column references.")
        bound: list[dict[str, str | int]] = []
        seen: set[str] = set()
        for index, reference in enumerate(references):
            item = self.bind(reference, f"{label}[{index}]")
            identifier = str(item["id"])
            if identifier in seen:
                raise ColumnBindingError(f"{label} contains duplicate column identity: {identifier}")
            seen.add(identifier)
            bound.append(item)
        return bound

    def require_type(self, reference: Mapping[str, Any], semantic_type: Any, label: str) -> None:
        column = self.by_id.get(str(reference.get("id", "")))
        if column is None:
            raise ColumnBindingError(f"Unknown or stale column identity for {label}.")
        if not isinstance(semantic_type, str) or semantic_type != column.semantic_type:
            raise ColumnBindingError(
                f"Column type mismatch for {label}: identity {column.identifier} is "
                f"{column.semantic_type!r}, not {semantic_type!r}."
            )

    def require_replace_matches_column(
        self, reference: Mapping[str, Any], params: Mapping[str, Any], label: str
    ) -> None:
        column = self._column_for(reference, label)
        if column.semantic_type not in REPLACE_MATCHES_TYPES:
            raise ColumnBindingError(
                f"Replace can't write text back into {column.semantic_type} column {column.name!r}."
            )
        if params["spelling"] == "portable" and not replace_matches_is_portable(
            column.semantic_type, params["find"], params["matchCase"], params["wholeCell"]
        ):
            raise ColumnBindingError(
                f"Python and R show {column.name!r} differently where this Replace matches, so it can't be portable."
            )

    def require_lookup_key(
        self, reference: Mapping[str, Any], label: str, *, operation: str = "Look up columns"
    ) -> None:
        column = self._column_for(reference, label)
        if column.semantic_type not in LOOKUP_KEY_TYPES:
            raise ColumnBindingError(
                f"{operation} can match text, integer, Boolean or date keys, not {column.semantic_type} "
                f"column {column.name!r}."
            )

    def require_group_key(self, reference: Mapping[str, Any], label: str) -> None:
        column = self._column_for(reference, label)
        if column.semantic_type not in _GROUP_KEY_TYPES:
            raise ColumnBindingError(
                f"{label} has unsupported {column.semantic_type!r} type; group keys must be portable scalar columns."
            )

    def require_pivot_longer_columns(self, references: Sequence[Mapping[str, Any]]) -> None:
        columns = [
            self._column_for(reference, f"pivotLonger.columns[{index}]") for index, reference in enumerate(references)
        ]
        first = columns[0]
        if first.semantic_type not in PIVOT_LONGER_SCALAR_TYPES:
            raise ColumnBindingError(
                f"pivotLonger.columns must be portable scalar columns; {first.name!r} is {first.semantic_type!r}."
            )
        for column in columns[1:]:
            if column.semantic_type != first.semantic_type or column.raw_type != first.raw_type:
                raise ColumnBindingError(
                    "pivotLonger.columns must have one exactly compatible scalar type; "
                    f"{column.name!r} is {column.semantic_type!r}/{column.raw_type!r}, not "
                    f"{first.semantic_type!r}/{first.raw_type!r}."
                )

    def require_pivot_wider_columns(
        self,
        names_from: Mapping[str, Any],
        values_from: Mapping[str, Any],
    ) -> None:
        names = self._column_for(names_from, "pivotWider.namesFrom")
        values = self._column_for(values_from, "pivotWider.valuesFrom")
        if names.identifier == values.identifier:
            raise ColumnBindingError("pivotWider namesFrom and valuesFrom must reference distinct columns.")
        if names.semantic_type != "string":
            raise ColumnBindingError("pivotWider.namesFrom must be a portable text or factor scalar column.")
        if values.semantic_type not in PIVOT_WIDER_VALUE_TYPES:
            raise ColumnBindingError(
                f"pivotWider.valuesFrom must be a portable scalar column; {values.name!r} is {values.semantic_type!r}."
            )
        selected_ids = {names.identifier, values.identifier}
        for column in self.columns:
            if column.identifier in selected_ids:
                continue
            if column.semantic_type not in _GROUP_KEY_TYPES:
                raise ColumnBindingError(
                    "pivotWider identifier columns must use the portable group-key scalar family; "
                    f"{column.name!r} is {column.semantic_type!r}."
                )

    def reject_pivot_wider_output_collisions(
        self,
        outputs: Sequence[Mapping[str, Any]],
        removed_ids: set[str],
    ) -> None:
        normalized: dict[str, str] = {}
        existing = {
            portable_pivot_longer_name_key(column.name): column.name
            for column in self.columns
            if column.identifier not in removed_ids
        }
        for index, output in enumerate(outputs):
            output_name = output.get("name")
            label = f"pivotWider.outputs[{index}].name"
            if not isinstance(output_name, str) or not output_name:
                raise ColumnBindingError(f"{label} must be a non-empty string.")
            if is_internal_row_id_label(output_name):
                raise ColumnBindingError(f"{label} uses Open Wrangler's reserved private row-identity prefix.")
            key = portable_pivot_longer_name_key(output_name)
            if key in existing:
                raise ColumnBindingError(
                    f"{label} collides case-insensitively with an existing column: {existing[key]}"
                )
            if key in normalized:
                raise ColumnBindingError(
                    f"{label} collides case-insensitively with another pivot output: {normalized[key]}"
                )
            normalized[key] = output_name

    def reject_casefold_output_collisions(self, outputs: Sequence[tuple[Any, str]]) -> None:
        normalized: dict[str, str] = {}
        existing = {portable_pivot_longer_name_key(column.name): column.name for column in self.columns}
        for output_name, label in outputs:
            if not isinstance(output_name, str) or not output_name:
                raise ColumnBindingError(f"{label} must be a non-empty string.")
            if is_internal_row_id_label(output_name):
                raise ColumnBindingError(f"{label} uses Open Wrangler's reserved private row-identity prefix.")
            key = portable_pivot_longer_name_key(output_name)
            if key in existing:
                raise ColumnBindingError(
                    f"{label} collides case-insensitively with an existing column: {existing[key]}"
                )
            if key in normalized:
                raise ColumnBindingError(
                    f"{label} collides case-insensitively with another pivot output: {normalized[key]}"
                )
            normalized[key] = output_name

    def require_by_example_source(self, reference: Mapping[str, Any], label: str) -> None:
        column = self._column_for(reference, label)
        if column.semantic_type not in _GROUP_KEY_TYPES:
            raise ColumnBindingError(
                f"{label} has unsupported {column.semantic_type!r} type; "
                "by-example sources must be portable scalar columns."
            )

    def require_cast_source(self, reference: Mapping[str, Any], dtype: Any, label: str = "castColumn.column") -> None:
        refusal = cast_refusal(self._column_for(reference, label).semantic_type, str(dtype))
        if refusal is not None:
            raise ColumnBindingError(refusal)

    def require_text_source(self, reference: Mapping[str, Any], label: str) -> None:
        column = self._column_for(reference, label)
        if column.semantic_type != "string":
            raise ColumnBindingError(
                f"{label} has unsupported {column.semantic_type!r} type; regex extraction requires a text column."
            )

    def require_temporal_source(
        self,
        reference: Mapping[str, Any],
        label: str,
        *,
        operation: str,
        allow_date: bool = True,
    ) -> _Column:
        column = self._column_for(reference, label)
        allowed = {"date", "datetime"} if allow_date else {"datetime"}
        if column.semantic_type not in allowed:
            expected = "a date or datetime column" if allow_date else "a datetime column"
            raise ColumnBindingError(
                f"{label} has unsupported {column.semantic_type!r} type; {operation} requires {expected}."
            )
        return column

    def require_compatible_temporal_pair(
        self,
        start: Mapping[str, Any],
        end: Mapping[str, Any],
        label: str,
        operation: str,
    ) -> None:
        start_column = self.require_temporal_source(start, f"{label}.startColumn", operation=operation)
        end_column = self.require_temporal_source(end, f"{label}.endColumn", operation=operation)
        if _datetime_column_is_aware(start_column) != _datetime_column_is_aware(end_column):
            raise ColumnBindingError(
                f"{label} requires columns with matching timezone awareness; date and naive values cannot mix "
                "with timezone-aware datetimes."
            )

    def require_numeric_source(self, reference: Mapping[str, Any], label: str) -> None:
        column = self._column_for(reference, label)
        if column.semantic_type not in _NUMERIC_AGGREGATION_TYPES:
            raise ColumnBindingError(f"{label} requires a numeric column; {column.name!r} is {column.semantic_type!r}.")

    def require_ordered_source(self, reference: Mapping[str, Any], label: str, operation: str) -> None:
        column = self._column_for(reference, label)
        if column.semantic_type not in VIEW_COMPARABLE_TYPES:
            raise ColumnBindingError(
                f"{label} has unsupported {column.semantic_type!r} type; "
                f"{operation} requires an orderable scalar column."
            )

    def by_example_type(self, reference: Mapping[str, Any], label: str) -> str:
        return self._column_for(reference, label).semantic_type

    def require_aggregation(self, reference: Mapping[str, Any], operation: Any, label: str) -> None:
        column = self._column_for(reference, label)
        allowed = (
            _NUMERIC_AGGREGATION_TYPES
            if operation in {"sum", "mean", "median"}
            else _ORDERED_AGGREGATION_TYPES
            if operation in {"min", "max"}
            else _DISTINCT_AGGREGATION_TYPES
            if operation == "nUnique"
            else _GROUP_KEY_TYPES
            if operation in {"count", "first", "last"}
            else set()
        )
        if column.semantic_type not in allowed:
            raise ColumnBindingError(
                f"{label} cannot apply {operation!r} to {column.semantic_type!r}; "
                "choose a compatible column or aggregation."
            )

    def require_fill_replacement(self, reference: Mapping[str, Any], replacement: Any, label: str) -> None:
        column = self._column_for(reference, label)
        if not isinstance(replacement, Mapping):
            raise ColumnBindingError("fillMissingValues.replacement must be an object.")
        kind = replacement.get("kind")
        if kind == "median":
            if column.semantic_type not in _NUMERIC_AGGREGATION_TYPES:
                raise ColumnBindingError(
                    f"{label} cannot use a median fill for {column.semantic_type!r}; choose a numeric column."
                )
            return
        if kind == "mean":
            if column.semantic_type != "float":
                raise ColumnBindingError(
                    f"{label} cannot use a mean fill for {column.semantic_type!r}; choose a floating-point column."
                )
            return
        if kind == "mostFrequent":
            if column.semantic_type not in {"string", "boolean"}:
                raise ColumnBindingError(
                    f"{label} cannot use the most common value for {column.semantic_type!r}; "
                    "choose a text, categorical, or boolean column."
                )
            return
        if kind == "fallbackColumns":
            fallback_columns = replacement.get("columns")
            if not isinstance(fallback_columns, list) or not fallback_columns:
                raise ColumnBindingError("fillMissingValues.replacement.columns must be a non-empty array.")
            if len(fallback_columns) > _MAX_FILL_FALLBACK_COLUMNS:
                raise ColumnBindingError(
                    f"fillMissingValues.replacement.columns may contain at most {_MAX_FILL_FALLBACK_COLUMNS} columns."
                )
            if column.semantic_type not in _FILL_VALUE_KINDS_BY_COLUMN or column.semantic_type == "unknown":
                raise ColumnBindingError(
                    f"{label} cannot use fallback columns for {column.semantic_type!r}; choose a scalar column."
                )
            for index, fallback_reference in enumerate(fallback_columns):
                fallback = self._column_for(
                    fallback_reference,
                    f"fillMissingValues.replacement.columns[{index}]",
                )
                if fallback.identifier == column.identifier:
                    raise ColumnBindingError("A fill target cannot also be one of its fallback columns.")
                if fallback.semantic_type != column.semantic_type:
                    raise ColumnBindingError(
                        "Fallback columns must have the same data type as the fill target; "
                        f"{fallback.name!r} is {fallback.semantic_type!r}, not {column.semantic_type!r}."
                    )
            return
        if kind == "directional":
            if column.semantic_type not in _GROUP_KEY_TYPES:
                raise ColumnBindingError(
                    f"{label} cannot use directional fill for {column.semantic_type!r}; choose a scalar column."
                )
            direction = replacement.get("direction")
            if direction not in {"forward", "backward"}:
                raise ColumnBindingError("A directional fill direction must be forward or backward.")
            if "maxGap" in replacement:
                max_gap = replacement.get("maxGap")
                if type(max_gap) is not int or not 1 <= max_gap <= _MAX_DIRECTIONAL_FILL_GAP:
                    raise ColumnBindingError(
                        f"A directional fill maxGap must be an integer from 1 to {_MAX_DIRECTIONAL_FILL_GAP:,}."
                    )
            order_by = replacement.get("orderBy")
            if not isinstance(order_by, list) or not order_by:
                raise ColumnBindingError("fillMissingValues.replacement.orderBy must be a non-empty array.")
            for index, rule in enumerate(order_by):
                if not isinstance(rule, Mapping):
                    raise ColumnBindingError(f"fillMissingValues.replacement.orderBy[{index}] must be an object.")
                fields = set(rule)
                if fields != {"column", "direction", "nulls"}:
                    raise ColumnBindingError(
                        f"fillMissingValues.replacement.orderBy[{index}] must contain exactly "
                        "column, direction, and nulls."
                    )
                if rule.get("direction") not in {"asc", "desc"} or rule.get("nulls") not in {"first", "last"}:
                    raise ColumnBindingError("Directional fill sort directions and null ordering are invalid.")
                order_column = self._column_for(
                    rule["column"],
                    f"fillMissingValues.replacement.orderBy[{index}].column",
                )
                if order_column.identifier == column.identifier:
                    raise ColumnBindingError("A directional fill target cannot also be one of its ordering columns.")
                if order_column.semantic_type not in VIEW_COMPARABLE_TYPES:
                    raise ColumnBindingError(
                        "Directional fill ordering requires portable comparable columns; "
                        f"{order_column.name!r} is {order_column.semantic_type!r}."
                    )
            return
        if kind == "groupedStatistic":
            statistic = replacement.get("statistic")
            allowed_targets = (
                {"float"}
                if statistic == "mean"
                else _NUMERIC_AGGREGATION_TYPES
                if statistic == "median"
                else {"string", "boolean"}
                if statistic == "mostFrequent"
                else set()
            )
            if column.semantic_type not in allowed_targets:
                raise ColumnBindingError(
                    f"{label} cannot use grouped {statistic!r} fill for {column.semantic_type!r}; "
                    "choose a compatible target column."
                )
            keys = replacement.get("keys")
            if not isinstance(keys, list) or not keys:
                raise ColumnBindingError("fillMissingValues.replacement.keys must be a non-empty array.")
            for index, key_reference in enumerate(keys):
                key = self._column_for(key_reference, f"fillMissingValues.replacement.keys[{index}]")
                if key.identifier == column.identifier:
                    raise ColumnBindingError("A grouped fill target cannot also be one of its group keys.")
                if key.semantic_type not in _GROUPED_FILL_KEY_TYPES:
                    raise ColumnBindingError(
                        f"Grouped fill keys require portable scalar columns; {key.name!r} is {key.semantic_type!r}."
                    )
            return
        if kind == "linearInterpolation":
            if column.semantic_type != "float":
                raise ColumnBindingError(
                    f"{label} cannot use linear interpolation for {column.semantic_type!r}; "
                    "choose a floating-point column."
                )
            coordinate_reference = replacement.get("coordinate")
            if not isinstance(coordinate_reference, Mapping):
                raise ColumnBindingError("fillMissingValues.replacement.coordinate must be a column reference.")
            coordinate = self._column_for(
                coordinate_reference,
                "fillMissingValues.replacement.coordinate",
            )
            if coordinate.identifier == column.identifier:
                raise ColumnBindingError("A linear interpolation target cannot also be its coordinate column.")
            if coordinate.semantic_type not in {"integer", "float", "decimal", "date", "datetime"}:
                raise ColumnBindingError(
                    "Linear interpolation coordinates must be numeric, dates, or datetimes; "
                    f"{coordinate.name!r} is {coordinate.semantic_type!r}."
                )
            if "maxGap" in replacement:
                max_gap = replacement.get("maxGap")
                if type(max_gap) is not int or not 1 <= max_gap <= _MAX_LINEAR_INTERPOLATION_GAP:
                    raise ColumnBindingError(
                        f"A linear interpolation maxGap must be an integer from 1 to {_MAX_LINEAR_INTERPOLATION_GAP:,}."
                    )
            return
        allowed = _FILL_VALUE_KINDS_BY_COLUMN.get(column.semantic_type, set())
        if kind not in allowed:
            raise ColumnBindingError(
                f"{label} cannot use a {kind!r} replacement for {column.semantic_type!r}; choose a compatible value."
            )

    def _column_for(self, reference: Mapping[str, Any], label: str) -> _Column:
        column = self.by_id.get(str(reference.get("id", "")))
        if column is None:
            raise ColumnBindingError(f"Unknown or stale column identity for {label}.")
        return column

    def reject_output_collision(
        self,
        output_name: Any,
        label: str,
        *,
        replacing: Mapping[str, Any] | None = None,
    ) -> None:
        if not isinstance(output_name, str) or not output_name:
            raise ColumnBindingError(f"{label} must be a non-empty string.")
        if is_internal_row_id_label(output_name):
            raise ColumnBindingError(f"{label} uses Open Wrangler's reserved private row-identity prefix.")
        replacing_id = None if replacing is None else str(replacing["id"])
        if any(column.name == output_name and column.identifier != replacing_id for column in self.columns):
            raise ColumnBindingError(f"{label} collides with an existing column: {output_name}")


def _datetime_column_is_aware(column: _Column) -> bool:
    if column.semantic_type != "datetime" or column.raw_type == "object":
        return False
    raw = column.raw_type
    upper = raw.upper().replace("_", " ")
    if "WITH TIME ZONE" in upper or "TIMESTAMPTZ" in upper:
        return True
    match = re.search(r"time[ _]zone\s*=\s*(['\"])(.+?)\1", raw, re.IGNORECASE)
    if match is not None and match.group(2).strip().lower() not in {"none", ""}:
        return True
    match = re.search(r"\btz=([^,\]]+)", raw, re.IGNORECASE)
    if match is not None and match.group(1).strip().lower() not in {"none", ""}:
        return True
    return raw.startswith("datetime64[") and "," in raw


def step_output_collision_checks(
    step: Mapping[str, Any],
) -> Iterator[tuple[Any, str, Mapping[str, Any] | None]]:
    """Describe the existing static destination rules for binding and compilation."""
    kind = str(step["kind"])
    params = step["params"]
    if kind == "renameColumn":
        yield params.get("newName"), "renameColumn.newName", params["column"]
    elif kind == "cloneColumn":
        yield params.get("newName"), "cloneColumn.newName", None
    elif kind in {
        "formula",
        "conditionalColumn",
        "expression",
        "textLength",
        "denseRank",
        "byExample",
        "extractRegexGroup",
        "markDuplicates",
        "combineColumns",
        "dateDiff",
        "windowFunction",
        "binColumn",
    }:
        yield params.get("newColumn"), f"{kind}.newColumn", None
    elif kind == "splitTextColumns":
        for index, output_name in enumerate(params.get("newColumns", [])):
            yield output_name, f"splitTextColumns.newColumns[{index}]", None
    elif kind == "extractStructFields":
        for index, field in enumerate(params["fields"]):
            yield field["newColumn"], f"extractStructFields.fields[{index}].newColumn", None
    elif kind == "lookupColumns":
        for index, column in enumerate(params["columns"]):
            yield column["newColumn"], f"lookupColumns.columns[{index}].newColumn", None
    elif (
        kind
        in {
            "multiLabelBinarize",
            "findReplace",
            "stripText",
            "splitText",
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
        }
        and "newColumn" in params
    ):
        if kind in _BULK_COLUMN_KINDS and "columns" in params:
            columns = params.get("columns")
            replacing = columns[0] if isinstance(columns, list) and len(columns) == 1 else None
        else:
            replacing = params.get("column")
        yield params["newColumn"], f"{kind}.newColumn", replacing


def bind_step(
    step: Mapping[str, Any],
    schema: Sequence[Mapping[str, Any]],
    lineage: Sequence[Mapping[str, str]],
) -> dict[str, Any]:
    """Bind public stable references to one exact dataframe schema.

    Only operations whose public contract uses ``ColumnReference`` are bound.
    Other operations are copied unchanged so a session can keep one parallel
    executable plan without leaking private positions into persisted metadata.
    """

    bound = deepcopy(dict(step))
    kind = str(bound.get("kind", ""))
    if kind not in {
        "selectColumns",
        "dropColumns",
        "renameColumn",
        "cloneColumn",
        "castColumn",
        "formula",
        "conditionalColumn",
        "expression",
        "textLength",
        "denseRank",
        "sortRows",
        "filterRows",
        "dropMissingRows",
        "fillMissingValues",
        "dropDuplicates",
        "markDuplicates",
        "oneHotEncode",
        "multiLabelBinarize",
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
        "dateDiff",
        "dateAdd",
        "convertTimezone",
        "windowFunction",
        "binColumn",
        "groupBy",
        "byExample",
        "pivotLonger",
        "pivotWider",
        "replaceMatches",
        "lookupColumns",
        "sliceRows",
        "combineColumns",
        "appendFile",
        "joinTables",
    }:
        return bound

    params = bound.get("params")
    if not isinstance(params, dict):
        raise ColumnBindingError(f"{kind}.params must be an object.")
    context = _BindingContext(schema, lineage)
    result = _bind_step_body(bound, kind, params, context)
    if context.bound_duplicate_name or (
        context.duplicate_names and kind in {"dropMissingRows", "dropDuplicates", "pivotWider", "pivotLonger"}
    ):
        result["_owDuplicateNames"] = True
    return result


def _bind_step_body(
    bound: dict[str, Any],
    kind: str,
    params: dict[str, Any],
    context: _BindingContext,
) -> dict[str, Any]:
    if kind == "appendFile":
        if context.duplicate_names:
            duplicate = sorted(context.duplicate_names)[0]
            raise ColumnBindingError(
                f"Can't append rows because the current data has more than one column named {duplicate!r}."
            )
        return bound

    if kind == "joinTables":
        if context.duplicate_names:
            duplicate = sorted(context.duplicate_names)[0]
            raise ColumnBindingError(
                f"Can't join rows because the current data has more than one column named {duplicate!r}."
            )
        keys = params.get("keys")
        if not isinstance(keys, list):
            raise ColumnBindingError("joinTables.keys must be an array.")
        references = context.bind_many(_member_references(keys, "joinTables.keys"), "joinTables.keys")
        for index, reference in enumerate(references):
            context.require_lookup_key(reference, f"joinTables.keys[{index}].column", operation="Join tables")
        params["keys"] = [{**key, "column": reference} for key, reference in zip(keys, references, strict=True)]
        outputs = params.get("columns")
        if not isinstance(outputs, list):
            raise ColumnBindingError("joinTables.columns must be an array.")
        context.reject_casefold_output_collisions(
            [
                (column.get("newColumn"), f"joinTables.columns[{index}].newColumn")
                for index, column in enumerate(outputs)
            ]
        )
        return bound

    if kind == "sortRows":
        rules = params.get("rules")
        if not isinstance(rules, list):
            raise ColumnBindingError("sortRows.rules must be an array.")
        references = context.bind_many(_member_references(rules, "sortRows.rules"), "sortRows.rules")
        params["rules"] = [{**rule, "column": reference} for rule, reference in zip(rules, references, strict=True)]
        return bound

    if kind == "sliceRows":
        if "stratifyColumn" in params:
            reference = context.bind(params.get("stratifyColumn"), "sliceRows.stratifyColumn")
            column = context._column_for(reference, "sliceRows.stratifyColumn")
            if column.semantic_type not in {
                "string",
                "integer",
                "float",
                "decimal",
                "boolean",
                "datetime",
                "date",
                "duration",
            }:
                raise ColumnBindingError(
                    f"Slice rows can stratify only by an orderable scalar column, not {column.semantic_type!r}."
                )
            params["stratifyColumn"] = reference
        return bound

    if kind == "combineColumns":
        params["columns"] = context.bind_many(params.get("columns"), "combineColumns.columns")
        for index, reference in enumerate(params["columns"]):
            column = context._column_for(reference, f"combineColumns.columns[{index}]")
            if column.semantic_type != "string":
                raise ColumnBindingError(
                    f"Combine columns can join only text columns; {column.name!r} is {column.semantic_type!r}."
                )
            if column.raw_type in {"binary", "large_binary"}:
                raise ColumnBindingError(f"Combine columns can join only text columns; {column.name!r} is binary.")
        for output_name, label, replacing in step_output_collision_checks(bound):
            context.reject_output_collision(output_name, label, replacing=replacing)
        return bound

    if kind == "filterRows":
        model = params.get("filterModel")
        if not isinstance(model, dict):
            raise ColumnBindingError("filterRows.filterModel must be an object.")
        filters = model.get("filters")
        sort = model.get("sort")
        if not isinstance(filters, list) or not isinstance(sort, list):
            raise ColumnBindingError("filterRows.filterModel must contain filters and sort arrays.")
        filter_references = context.bind_many(
            _member_references(filters, "filterRows.filterModel.filters"),
            "filterRows.filterModel.filters",
        )
        sort_references = context.bind_many(
            _member_references(sort, "filterRows.filterModel.sort"),
            "filterRows.filterModel.sort",
        )
        for index, (column_filter, reference) in enumerate(zip(filters, filter_references, strict=True)):
            context.require_type(
                reference,
                column_filter.get("type"),
                f"filterRows.filterModel.filters[{index}].type",
            )
        model["filters"] = [
            {**column_filter, "column": reference}
            for column_filter, reference in zip(filters, filter_references, strict=True)
        ]
        model["sort"] = [{**rule, "column": reference} for rule, reference in zip(sort, sort_references, strict=True)]
        return bound

    if kind in {"dropMissingRows", "dropDuplicates"}:
        if "columns" in params:
            params["columns"] = context.bind_many(params["columns"], f"{kind}.columns")
        return bound

    if kind in {"selectColumns", "dropColumns", "oneHotEncode", "markDuplicates"}:
        params["columns"] = context.bind_many(params.get("columns"), f"{kind}.columns")
        if kind == "markDuplicates":
            for output_name, label, replacing in step_output_collision_checks(bound):
                context.reject_output_collision(output_name, label, replacing=replacing)
        if kind == "dropColumns" and len(params["columns"]) == len(context.columns):
            raise ColumnBindingError("dropColumns must leave at least one visible column.")
        return bound

    if kind == "replaceMatches":
        params["columns"] = context.bind_many(params.get("columns"), "replaceMatches.columns")
        for index, reference in enumerate(params["columns"]):
            context.require_replace_matches_column(reference, params, f"replaceMatches.columns[{index}]")
        return bound

    if kind == "lookupColumns":
        keys = params.get("keys")
        if not isinstance(keys, list):
            raise ColumnBindingError("lookupColumns.keys must be an array.")
        references = context.bind_many(_member_references(keys, "lookupColumns.keys"), "lookupColumns.keys")
        for index, reference in enumerate(references):
            context.require_lookup_key(reference, f"lookupColumns.keys[{index}].column")
        params["keys"] = [{**key, "column": reference} for key, reference in zip(keys, references, strict=True)]
        for output_name, label, replacing in step_output_collision_checks(bound):
            context.reject_output_collision(output_name, label, replacing=replacing)
        return bound

    if kind == "pivotLonger":
        params["columns"] = context.bind_many(params.get("columns"), "pivotLonger.columns")
        context.require_pivot_longer_columns(params["columns"])
        context.reject_casefold_output_collisions(
            (
                (params.get("labelColumn"), "pivotLonger.labelColumn"),
                (params.get("valueColumn"), "pivotLonger.valueColumn"),
            )
        )
        return bound

    if kind == "pivotWider":
        params["namesFrom"] = context.bind(params.get("namesFrom"), "pivotWider.namesFrom")
        params["valuesFrom"] = context.bind(params.get("valuesFrom"), "pivotWider.valuesFrom")
        context.require_pivot_wider_columns(params["namesFrom"], params["valuesFrom"])
        outputs = params.get("outputs")
        if not isinstance(outputs, list):
            raise ColumnBindingError("pivotWider.outputs must be an array.")
        context.reject_pivot_wider_output_collisions(
            outputs,
            {str(params["namesFrom"]["id"]), str(params["valuesFrom"]["id"])},
        )
        try:
            checked_pivot_wider_column_count(len(context.columns), len(outputs))
        except ValueError as error:
            raise ColumnBindingError(str(error)) from error
        plain_id_raws = {
            "string",
            "str",
            "int8",
            "int16",
            "int32",
            "int64",
            "uint8",
            "uint16",
            "uint32",
            "uint64",
            "Int8",
            "Int16",
            "Int32",
            "Int64",
            "UInt8",
            "UInt16",
            "UInt32",
            "UInt64",
            "float32",
            "float64",
            "Float32",
            "Float64",
            "bool",
            "boolean",
            "category",
        }
        names_id = str(params["namesFrom"]["id"])
        values_id = str(params["valuesFrom"]["id"])
        names_col = next((c for c in context.columns if c.identifier == names_id), None)
        values_col = next((c for c in context.columns if c.identifier == values_id), None)
        id_cols = [c for c in context.columns if c.identifier not in {names_id, values_id}]
        if (
            not context.duplicate_names
            and names_col is not None
            and values_col is not None
            and all(c.native_raw_type and isinstance(c.name, str) for c in context.columns)
            and names_col.semantic_type == "string"
            and names_col.raw_type in {"string", "str", "object", "category"}
            and all(c.raw_type in plain_id_raws for c in id_cols)
            and values_col.raw_type != "object"
            and not values_col.raw_type.startswith(("Sparse", "extension<"))
            and not values_col.raw_type.endswith("[pyarrow]")
            and "dictionary" not in values_col.raw_type
        ):
            bound["_owCompactPivot"] = True
        return bound

    if kind == "windowFunction":
        params["partitionBy"] = context.bind_many(params.get("partitionBy"), "windowFunction.partitionBy")
        for index, reference in enumerate(params["partitionBy"]):
            context.require_ordered_source(reference, f"windowFunction.partitionBy[{index}]", "Window partitioning")
        order_by = params.get("orderBy")
        if not isinstance(order_by, list):
            raise ColumnBindingError("windowFunction.orderBy must be an array.")
        order_references = context.bind_many(
            _member_references(order_by, "windowFunction.orderBy"),
            "windowFunction.orderBy",
        )
        for index, reference in enumerate(order_references):
            context.require_ordered_source(reference, f"windowFunction.orderBy[{index}].column", "Window ordering")
        params["orderBy"] = [
            {**rule, "column": reference} for rule, reference in zip(order_by, order_references, strict=True)
        ]
        function = params.get("function")
        if "column" in params:
            params["column"] = context.bind(params.get("column"), "windowFunction.column")
            if function in _WINDOW_NUMERIC_FUNCTIONS:
                context.require_numeric_source(params["column"], "windowFunction.column")
            elif function in _WINDOW_RANKING_FUNCTIONS:
                raise ColumnBindingError(f"windowFunction.column is not used by {function}.")
            else:
                context.require_ordered_source(params["column"], "windowFunction.column", "Lag and lead")
        elif function not in _WINDOW_RANKING_FUNCTIONS:
            raise ColumnBindingError(f"windowFunction.column is required for {function}.")
        for output_name, label, replacing in step_output_collision_checks(bound):
            context.reject_output_collision(output_name, label, replacing=replacing)
        return bound

    if kind == "groupBy":
        params["keys"] = context.bind_many(params.get("keys"), "groupBy.keys")
        for index, reference in enumerate(params["keys"]):
            context.require_group_key(reference, f"groupBy.keys[{index}]")
        aggregations = params.get("aggregations")
        if not isinstance(aggregations, list):
            raise ColumnBindingError("groupBy.aggregations must be an array.")
        bound_aggregations: list[dict[str, Any]] = []
        for index, aggregation in enumerate(aggregations):
            if not isinstance(aggregation, Mapping):
                raise ColumnBindingError(f"groupBy.aggregations[{index}] must be an object.")
            reference = context.bind(aggregation.get("column"), f"groupBy.aggregations[{index}].column")
            context.require_aggregation(
                reference,
                aggregation.get("operation"),
                f"groupBy.aggregations[{index}].column",
            )
            bound_aggregations.append({**aggregation, "column": reference})
        params["aggregations"] = bound_aggregations
        return bound

    if kind == "byExample":
        params["sourceColumns"] = context.bind_many(params.get("sourceColumns"), "byExample.sourceColumns")
        for index, reference in enumerate(params["sourceColumns"]):
            context.require_by_example_source(reference, f"byExample.sourceColumns[{index}]")
        source_ids = {str(reference["id"]) for reference in params["sourceColumns"]}
        program = params.get("program")
        if not isinstance(program, Mapping):
            raise ColumnBindingError("byExample.program must be an object after synthesis.")
        params["program"] = _bind_by_example_program(program, context, source_ids)
        for output_name, label, replacing in step_output_collision_checks(bound):
            context.reject_output_collision(output_name, label, replacing=replacing)
        return bound

    if kind in _BULK_COLUMN_KINDS:
        if "columns" in params:
            columns = params.get("columns")
            if not isinstance(columns, list) or not 1 <= len(columns) <= _MAX_BULK_COLUMNS:
                raise ColumnBindingError(
                    f"{kind}.columns must contain between 1 and {_MAX_BULK_COLUMNS} column references."
                )
            params["columns"] = context.bind_many(columns, f"{kind}.columns")
        else:
            params["column"] = context.bind(params.get("column"), f"{kind}.column")
    elif kind in {
        "renameColumn",
        "cloneColumn",
        "conditionalColumn",
        "textLength",
        "denseRank",
        "multiLabelBinarize",
        "findReplace",
        "splitText",
        "splitTextColumns",
        "extractStructFields",
        "explodeList",
        "extractRegexGroup",
        "minMaxScale",
        "floorNumber",
        "ceilNumber",
        "formatDatetime",
        "extractDatetimePart",
        "truncateDatetime",
        "dateAdd",
        "convertTimezone",
        "binColumn",
    }:
        params["column"] = context.bind(params.get("column"), f"{kind}.column")
    if kind == "dateDiff":
        params["startColumn"] = context.bind(params.get("startColumn"), "dateDiff.startColumn")
        params["endColumn"] = context.bind(params.get("endColumn"), "dateDiff.endColumn")
        context.require_compatible_temporal_pair(
            params["startColumn"], params["endColumn"], "dateDiff", "Date difference"
        )
    if kind in {"extractDatetimePart", "truncateDatetime", "dateAdd"}:
        labels = {
            "extractDatetimePart": "Extracting a datetime part",
            "truncateDatetime": "Truncating a datetime",
            "dateAdd": "Adding to a date",
        }
        context.require_temporal_source(params["column"], f"{kind}.column", operation=labels[kind])
    if kind == "convertTimezone":
        context.require_temporal_source(
            params["column"], "convertTimezone.column", operation="Timezone conversion", allow_date=False
        )

    if kind == "castColumn":
        target_references = params["columns"] if "columns" in params else [params["column"]]
        for index, reference in enumerate(target_references):
            label = "castColumn.column" if "column" in params else f"castColumn.columns[{index}]"
            context.require_cast_source(reference, params.get("dtype"), label)

    if kind == "binColumn":
        context.require_numeric_source(params["column"], "binColumn.column")
        for output_name, label, replacing in step_output_collision_checks(bound):
            context.reject_output_collision(output_name, label, replacing=replacing)
        return bound

    if kind == "fillMissingValues":
        target_references = params["columns"] if "columns" in params else [params["column"]]
        target_ids = {str(reference["id"]) for reference in target_references}
        replacement = params.get("replacement")
        if isinstance(replacement, Mapping) and replacement.get("kind") == "fallbackColumns":
            replacement = dict(replacement)
            replacement["columns"] = context.bind_many(
                replacement.get("columns"),
                "fillMissingValues.replacement.columns",
            )
            if any(str(reference["id"]) in target_ids for reference in replacement["columns"]):
                raise ColumnBindingError("A fill target cannot also be one of its fallback columns.")
            params["replacement"] = replacement
        elif isinstance(replacement, Mapping) and replacement.get("kind") == "directional":
            replacement_fields = set(replacement)
            required = {"kind", "direction", "orderBy"}
            if not required.issubset(replacement_fields) or replacement_fields - {*required, "maxGap"}:
                raise ColumnBindingError(
                    "A directional fill replacement must contain kind, direction, orderBy, and optional maxGap."
                )
            order_by = replacement.get("orderBy")
            if not isinstance(order_by, list) or not order_by:
                raise ColumnBindingError("fillMissingValues.replacement.orderBy must be a non-empty array.")
            bound_order_columns = context.bind_many(
                _member_references(order_by, "fillMissingValues.replacement.orderBy"),
                "fillMissingValues.replacement.orderBy",
            )
            if any(str(reference["id"]) in target_ids for reference in bound_order_columns):
                raise ColumnBindingError("A directional fill target cannot also be one of its ordering columns.")
            replacement = dict(replacement)
            replacement["orderBy"] = [
                {**rule, "column": reference} for rule, reference in zip(order_by, bound_order_columns, strict=True)
            ]
            params["replacement"] = replacement
        elif isinstance(replacement, Mapping) and replacement.get("kind") == "groupedStatistic":
            if set(replacement) != {"kind", "statistic", "keys"}:
                raise ColumnBindingError(
                    "A grouped-statistic replacement must contain exactly kind, statistic, and keys."
                )
            replacement = dict(replacement)
            replacement["keys"] = context.bind_many(
                replacement.get("keys"),
                "fillMissingValues.replacement.keys",
            )
            if any(str(reference["id"]) in target_ids for reference in replacement["keys"]):
                raise ColumnBindingError("A grouped fill target cannot also be one of its group keys.")
            params["replacement"] = replacement
        elif isinstance(replacement, Mapping) and replacement.get("kind") == "linearInterpolation":
            fields = set(replacement)
            required = {"kind", "coordinate"}
            if not required.issubset(fields) or fields - {*required, "maxGap"}:
                raise ColumnBindingError(
                    "A linear-interpolation replacement must contain kind, coordinate, and optional maxGap."
                )
            replacement = dict(replacement)
            replacement["coordinate"] = context.bind(
                replacement.get("coordinate"),
                "fillMissingValues.replacement.coordinate",
            )
            if str(replacement["coordinate"]["id"]) in target_ids:
                raise ColumnBindingError("A linear interpolation target cannot also be its coordinate column.")
            params["replacement"] = replacement
        for index, reference in enumerate(target_references):
            label = "fillMissingValues.column" if "column" in params else f"fillMissingValues.columns[{index}]"
            context.require_fill_replacement(
                reference,
                params.get("replacement"),
                label,
            )
        return bound

    if kind == "formula":
        params["leftColumn"] = context.bind(params.get("leftColumn"), "formula.leftColumn")
        if "rightColumn" in params:
            params["rightColumn"] = context.bind(params.get("rightColumn"), "formula.rightColumn")
        if "terms" in params:
            bound_terms = []
            for index, term in enumerate(params["terms"]):
                term = dict(term)
                if "rightColumn" in term:
                    term["rightColumn"] = context.bind(
                        term.get("rightColumn"),
                        f"formula.terms[{index}].rightColumn",
                    )
                bound_terms.append(term)
            params["terms"] = bound_terms
    elif kind == "conditionalColumn":
        context.require_type(params["column"], params.get("columnType"), "conditionalColumn.columnType")
    elif kind == "expression":

        def bind_node(node: dict[str, Any], label: str) -> None:
            node_kind = node.get("kind")
            if node_kind in {"column", "condition"}:
                node["column"] = context.bind(node.get("column"), f"{label}.column")
                context.require_type(node["column"], node.get("columnType"), f"{label}.columnType")
            elif node_kind == "binary":
                bind_node(node["left"], f"{label}.left")
                bind_node(node["right"], f"{label}.right")
            elif node_kind == "call":
                for index, argument in enumerate(node["arguments"]):
                    bind_node(argument, f"{label}.arguments[{index}]")
            elif node_kind == "logic":
                for index, operand in enumerate(node["operands"]):
                    bind_node(operand, f"{label}.operands[{index}]")
            elif node_kind == "case":
                for index, branch in enumerate(node["branches"]):
                    bind_node(branch["when"], f"{label}.branches[{index}].when")
                    bind_node(branch["then"], f"{label}.branches[{index}].then")
                bind_node(node["otherwise"], f"{label}.otherwise")

        bind_node(params["expression"], "expression.expression")
    elif kind == "extractStructFields":
        context.require_type(params["column"], "struct", "extractStructFields.column")
    elif kind == "explodeList":
        context.require_type(params["column"], "list", "explodeList.column")
    elif kind == "denseRank":
        context.require_numeric_source(params["column"], "denseRank.column")
    elif kind == "extractRegexGroup":
        context.require_text_source(params["column"], "extractRegexGroup.column")
    for output_name, label, replacing in step_output_collision_checks(bound):
        context.reject_output_collision(output_name, label, replacing=replacing)

    return bound


def _member_references(items: Sequence[Any], label: str) -> list[Any]:
    references: list[Any] = []
    for index, item in enumerate(items):
        if not isinstance(item, Mapping):
            raise ColumnBindingError(f"{label}[{index}] must be an object.")
        references.append(item.get("column"))
    return references


def _bind_by_example_program(
    program: Mapping[str, Any],
    context: _BindingContext,
    source_ids: set[str],
) -> dict[str, Any]:
    result, _semantic_type = _bind_by_example_expression(program, context, source_ids, "byExample.program")
    return result


def _bind_by_example_expression(
    program: Mapping[str, Any],
    context: _BindingContext,
    source_ids: set[str],
    label: str,
) -> tuple[dict[str, Any], str]:
    result = deepcopy(dict(program))
    kind = result.get("kind")
    if kind == "column":
        reference = context.bind(result.get("column"), f"{label}.column")
        if str(reference["id"]) not in source_ids:
            raise ColumnBindingError("byExample.program references a column outside sourceColumns.")
        result["column"] = reference
        return result, context.by_example_type(reference, f"{label}.column")

    if kind == "literal":
        return result, _by_example_literal_type(result.get("value"), f"{label}.value")

    if kind in _BY_EXAMPLE_TEXT_KINDS:
        child, child_type = _bind_by_example_child(result, "input", context, source_ids, label)
        _require_by_example_type(child_type, _BY_EXAMPLE_TEXT_INPUT_TYPES, f"{label}.input", str(kind))
        result["input"] = child
        return result, "string"

    if kind == "concat":
        parts = result.get("parts")
        if not isinstance(parts, list) or not parts:
            raise ColumnBindingError(f"{label}.parts must be a non-empty array.")
        if not all(isinstance(part, Mapping) for part in parts):
            raise ColumnBindingError(f"{label}.parts must contain objects.")
        bound_parts: list[dict[str, Any]] = []
        for index, part in enumerate(parts):
            bound_part, part_type = _bind_by_example_expression(
                part,
                context,
                source_ids,
                f"{label}.parts[{index}]",
            )
            _require_by_example_type(
                part_type,
                _BY_EXAMPLE_TEXT_INPUT_TYPES - {"null"},
                f"{label}.parts[{index}]",
                "concat",
            )
            bound_parts.append(bound_part)
        result["parts"] = bound_parts
        return result, "string"

    if kind == "arithmetic":
        left, left_type = _bind_by_example_child(result, "left", context, source_ids, label)
        right, right_type = _bind_by_example_child(result, "right", context, source_ids, label)
        _require_by_example_type(
            left_type,
            _BY_EXAMPLE_ARITHMETIC_INPUT_TYPES,
            f"{label}.left",
            "arithmetic",
        )
        _require_by_example_type(
            right_type,
            _BY_EXAMPLE_ARITHMETIC_INPUT_TYPES,
            f"{label}.right",
            "arithmetic",
        )
        result["left"] = left
        result["right"] = right
        result_type = "float" if "float" in {left_type, right_type} or result.get("operator") == "divide" else "integer"
        # Execution-only metadata lets each native adapter widen integer
        # arithmetic without putting engine details or private positions in the
        # persisted public step. Public programs cannot inject these fields:
        # normalization requires an exact operation-specific shape first.
        result["_owLeftType"] = left_type
        result["_owRightType"] = right_type
        result["_owResultType"] = result_type
        return result, result_type

    raise ColumnBindingError(f"Unsupported byExample program kind at {label}: {kind!r}.")


def _bind_by_example_child(
    program: Mapping[str, Any],
    key: str,
    context: _BindingContext,
    source_ids: set[str],
    label: str,
) -> tuple[dict[str, Any], str]:
    child = program.get(key)
    if not isinstance(child, Mapping):
        raise ColumnBindingError(f"{label}.{key} must be an object.")
    return _bind_by_example_expression(child, context, source_ids, f"{label}.{key}")


def _by_example_literal_type(value: Any, label: str) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int):
        return "integer"
    if isinstance(value, float) and isfinite(value):
        return "float"
    if isinstance(value, str):
        return "string"
    raise ColumnBindingError(f"{label} must be a finite JSON scalar value.")


def _require_by_example_type(actual: str, allowed: set[str], label: str, operation: str) -> None:
    if actual not in allowed:
        expected = ", ".join(sorted(allowed))
        raise ColumnBindingError(
            f"{label} cannot apply {operation!r} to {actual!r}; portable input types are: {expected}."
        )
