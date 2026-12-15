"""Decide which input columns a generated script checks before its steps run."""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, TypeVar

from .._column_binding import step_output_collision_checks
from .base import bound_column_name, is_bound_column_reference

_SpecT = TypeVar("_SpecT")

# Only these steps drop columns they don't name, so an unexpected input column can't reach later steps.
_SCHEMA_REPLACING_KINDS = frozenset({"selectColumns", "groupBy"})


@dataclass(frozen=True, slots=True)
class CheckedColumn:
    """The first bound reference through which a check segment reads one input column."""

    reference: Mapping[str, Any]
    step_index: int


@dataclass(frozen=True, slots=True)
class NewColumnName:
    """A column name a step adds, which must not already exist when the segment starts."""

    name: str
    step_index: int
    casefold: bool


@dataclass(frozen=True, slots=True)
class CheckSegment:
    """Checks that run before ``plan[start]``: at the top of the script or right after a Custom Code step."""

    start: int
    columns: tuple[CheckedColumn, ...]
    new_names: tuple[NewColumnName, ...]


def plan_check_segments(plan: Sequence[Mapping[str, Any]]) -> list[CheckSegment]:
    """Group a bound plan into check segments split after every Custom Code step.

    A segment lists each column it reads that no earlier step in the segment created, through the first bound
    reference that reads it, so that reference's ``rawType`` and ``type`` describe the column as the segment receives
    it. Engines check only the columns whose family their emitted code depends on.
    """

    segments: list[CheckSegment] = []
    start = 0
    for index, step in enumerate(plan):
        if step["kind"] == "customCode":
            if index > start:
                segments.append(_segment(plan, start, index))
            start = index + 1
    if start < len(plan):
        segments.append(_segment(plan, start, len(plan)))
    return segments


def iter_bound_references(value: Any) -> Iterator[Mapping[str, Any]]:
    """Yield every bound column reference inside a step's parameters, in document order."""

    if is_bound_column_reference(value):
        yield value
    elif isinstance(value, Mapping):
        for item in value.values():
            yield from iter_bound_references(item)
    elif isinstance(value, list):
        for item in value:
            yield from iter_bound_references(item)


def _segment(plan: Sequence[Mapping[str, Any]], start: int, stop: int) -> CheckSegment:
    columns: list[CheckedColumn] = []
    new_names: list[NewColumnName] = []
    seen_ids: set[str] = set()
    read_names: set[str] = set()
    created_prefixes: list[str] = []
    replaced = False
    for index in range(start, stop):
        step = plan[index]
        for reference in iter_bound_references(step["params"]):
            identifier = str(reference["id"])
            read_names.add(str(reference["name"]))
            if identifier in seen_ids:
                continue
            seen_ids.add(identifier)
            if not identifier.startswith(tuple(created_prefixes)):
                columns.append(CheckedColumn(reference, index))
        if not replaced:
            for name, casefold in _added_names(step):
                known = {read.casefold() for read in read_names} if casefold else read_names
                if (name.casefold() if casefold else name) not in known:
                    new_names.append(NewColumnName(name, index, casefold))
        created_prefixes.append(f"c:step:{step['id']}:")
        replaced = replaced or step["kind"] in _SCHEMA_REPLACING_KINDS
    return CheckSegment(start, tuple(columns), tuple(new_names))


def _added_names(step: Mapping[str, Any]) -> Iterator[tuple[str, bool]]:
    kind = step["kind"]
    params = step["params"]
    if kind == "pivotLonger":
        yield str(params["labelColumn"]), True
        yield str(params["valueColumn"]), True
        return
    if kind == "pivotWider":
        for output in params["outputs"]:
            yield str(output["name"]), True
        return
    for name, _label, replacing in step_output_collision_checks(step):
        if replacing is None or replacing["name"] != name:
            yield str(name), False


def segment_stop(plan: Sequence[Mapping[str, Any]], start: int) -> int:
    """Return the exclusive end index of the check segment beginning at ``start``."""

    for index in range(start, len(plan)):
        if plan[index]["kind"] == "customCode":
            return index
    return len(plan)


def segment_produced_before(plan: Sequence[Mapping[str, Any]], start: int, stop: int) -> dict[int, set[str]]:
    """Return ``{step_index: names_produced_by_earlier_steps_in_segment}``."""

    produced_before: dict[int, set[str]] = {}
    running: set[str] = set()
    for index in range(start, stop):
        produced_before[index] = set(running)
        running.update(step_produced_names(plan[index]))
    return produced_before


def resolve_segment_checked_columns(
    plan: Sequence[Mapping[str, Any]],
    segment: CheckSegment,
    stop: int,
    produced_before: Mapping[int, set[str]],
    step_requirements: Callable[[Mapping[str, Any]], Mapping[str, _SpecT]],
    *,
    active_ids: set[str] | None = None,
    reshape_kinds: frozenset[str] = frozenset(),
) -> tuple[list[str], list[tuple[CheckedColumn, _SpecT]]]:
    """Resolve input column names and required family specs for one check segment."""

    col_names_by_id = {str(c.reference["id"]): str(c.reference["name"]) for c in segment.columns}
    required_by_id: dict[str, _SpecT] = {}
    reshaped = False
    for index in range(segment.start, stop):
        step = plan[index]
        if not reshaped:
            mutated = produced_before[index]
            for col_id, spec in step_requirements(step).items():
                if col_id in required_by_id:
                    continue
                ref_name = col_names_by_id.get(col_id)
                if ref_name is not None and ref_name in mutated:
                    continue
                required_by_id[col_id] = spec
        if reshape_kinds and step["kind"] in reshape_kinds:
            reshaped = True

    input_names: list[str] = []
    checked_columns: list[tuple[CheckedColumn, _SpecT]] = []
    for checked in segment.columns:
        col_id = str(checked.reference["id"])
        if active_ids is not None and col_id not in active_ids:
            continue
        name = str(checked.reference["name"])
        if name in produced_before.get(checked.step_index, set()):
            continue
        if name not in input_names:
            input_names.append(name)
        spec = required_by_id.get(col_id)
        if spec is not None:
            checked_columns.append((checked, spec))
    return input_names, checked_columns


def step_produced_names(step: Mapping[str, Any]) -> list[str]:
    """Return column names produced or replaced in-place by one bound step."""

    kind = str(step["kind"])
    params = step["params"]
    if kind in {"renameColumn", "cloneColumn"}:
        return [str(params["newName"])]
    if kind in {
        "formula",
        "conditionalColumn",
        "markDuplicates",
        "textLength",
        "denseRank",
        "extractRegexGroup",
        "byExample",
    }:
        return [str(params["newColumn"])]
    if kind in {
        "findReplace",
        "stripText",
        "splitText",
        "capitalizeText",
        "lowerText",
        "upperText",
        "roundNumber",
        "floorNumber",
        "ceilNumber",
        "minMaxScale",
        "formatDatetime",
    }:
        return [str(params["newColumn"])] if params.get("newColumn") else []
    if kind == "splitTextColumns":
        return [str(name) for name in params.get("newColumns", [])]
    if kind == "extractStructFields":
        return [str(field["newColumn"]) for field in params.get("fields", [])]
    if kind == "lookupColumns":
        return [str(col["newColumn"]) for col in params.get("columns", [])]
    if kind == "pivotLonger":
        return [str(params["labelColumn"]), str(params["valueColumn"])]
    if kind == "pivotWider":
        return [str(out["name"]) for out in params.get("outputs", [])]
    if kind == "castColumn":
        return [bound_column_name(params["column"], kind)]
    if kind == "groupBy":
        return [str(agg["alias"]) for agg in params.get("aggregations", [])]
    return []
