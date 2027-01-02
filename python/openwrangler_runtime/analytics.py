from __future__ import annotations

import hashlib
import json
import math
import re
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from datetime import date, datetime, time
from decimal import Decimal
from functools import partial
from typing import Any

NUMERIC_COLUMN_TYPES = frozenset({"integer", "float", "decimal"})
PAIR_GRID_BINS = 12
PAIR_ANALYSIS_SAMPLE_LIMIT = 50_000
MAX_PAIR_CATEGORIES = 8
HEALTH_SAMPLE_LIMIT = 10_000
MAX_HEALTH_EXAMPLES = 5
MAX_CATEGORY_TEXT_LENGTH = 512
MAX_FINDINGS = 256

_DATE_PATTERNS: tuple[tuple[str, re.Pattern[str], bool], ...] = (
    ("YYYY-MM-DD", re.compile(r"^\d{4}-\d{2}-\d{2}$"), False),
    ("YYYY/MM/DD", re.compile(r"^\d{4}/\d{1,2}/\d{1,2}$"), False),
    ("D.M.YYYY", re.compile(r"^\d{1,2}\.\d{1,2}\.\d{4}$"), False),
    ("D-M-YYYY", re.compile(r"^\d{1,2}-\d{1,2}-\d{4}$"), False),
    ("D Mon YYYY", re.compile(r"^\d{1,2} [A-Za-z]{3,9} \d{4}$"), False),
    ("ISO datetime", re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}"), True),
)
_SLASH_DATE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})$")


def _is_missing(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, float) and math.isnan(value):
        return True
    return bool(isinstance(value, Decimal) and value.is_nan())


def _numeric(value: Any) -> float | None:
    if _is_missing(value) or isinstance(value, bool):
        return None
    try:
        converted = float(value)
    except (OverflowError, TypeError, ValueError):
        return None
    if not math.isfinite(converted):
        return None
    return converted


def _display_text(value: Any) -> str:
    if isinstance(value, bool):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, time):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, bytes):
        return value.hex()
    return str(value)


def _category(value: Any) -> str | None:
    if _is_missing(value):
        return None
    return _display_text(value)


def _bounded_text(value: str, maximum: int = MAX_CATEGORY_TEXT_LENGTH) -> str:
    if len(value) <= maximum:
        return value
    return f"{value[: maximum - 1]}…"


def _axis_for_values(column_id: str, column: str, values: Sequence[Any]) -> dict[str, Any]:
    finite = [number for value in values if (number := _numeric(value)) is not None]
    if not finite:
        return {"columnId": column_id, "column": column, "min": None, "max": None, "validCount": 0}
    return {
        "columnId": column_id,
        "column": column,
        "min": min(finite),
        "max": max(finite),
        "validCount": len(finite),
    }


def _quantile(ordered: Sequence[float], fraction: float) -> float | None:
    if not ordered:
        return None
    if len(ordered) == 1:
        return float(ordered[0])
    position = (len(ordered) - 1) * fraction
    lower = int(math.floor(position))
    upper = min(lower + 1, len(ordered) - 1)
    weight = position - lower
    return float(ordered[lower] + (ordered[upper] - ordered[lower]) * weight)


def _pearson(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    count = len(xs)
    if count < 2:
        return None
    mean_x = math.fsum(xs) / count
    mean_y = math.fsum(ys) / count
    numerator = math.fsum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=True))
    variance_x = math.fsum((x - mean_x) ** 2 for x in xs)
    variance_y = math.fsum((y - mean_y) ** 2 for y in ys)
    if variance_x <= 0 or variance_y <= 0:
        return None
    denominator = math.sqrt(variance_x * variance_y)
    if denominator <= 0 or not math.isfinite(denominator):
        return None
    result = numerator / denominator
    if not math.isfinite(result):
        return None
    return max(-1.0, min(1.0, result))


def _average_ranks(values: Sequence[float]) -> list[float]:
    count = len(values)
    order = sorted(range(count), key=values.__getitem__)
    ranks = [0.0] * count
    start = 0
    while start < count:
        end = start + 1
        value = values[order[start]]
        while end < count and values[order[end]] == value:
            end += 1
        rank = (start + 1 + end) / 2.0
        for position in range(start, end):
            ranks[order[position]] = rank
        start = end
    return ranks


def _spearman(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    if len(xs) < 2:
        return None
    return _pearson(_average_ranks(xs), _average_ranks(ys))


def _bin_index(value: float, minimum: float, maximum: float, bins: int) -> int:
    if maximum <= minimum:
        return 0
    span = maximum - minimum
    if not math.isfinite(span) or span <= 0:
        return 0
    try:
        ratio = (value - minimum) / span
    except OverflowError:
        return 0
    if not math.isfinite(ratio):
        return 0 if ratio <= 0 else bins - 1
    return max(0, min(bins - 1, int(math.floor(ratio * bins))))


def _numeric_numeric_analysis(
    left_meta: Mapping[str, Any],
    left_values: Sequence[Any],
    right_meta: Mapping[str, Any],
    right_values: Sequence[Any],
) -> dict[str, Any]:
    left_axis = _axis_for_values(str(left_meta["id"]), str(left_meta["name"]), left_values)
    right_axis = _axis_for_values(str(right_meta["id"]), str(right_meta["name"]), right_values)
    pair_x: list[float] = []
    pair_y: list[float] = []
    for left_value, right_value in zip(left_values, right_values, strict=True):
        x = _numeric(left_value)
        if x is None:
            continue
        y = _numeric(right_value)
        if y is None:
            continue
        pair_x.append(x)
        pair_y.append(y)
    cells: list[dict[str, Any]] = []
    x_min, x_max = left_axis["min"], left_axis["max"]
    y_min, y_max = right_axis["min"], right_axis["max"]
    if pair_x and x_min is not None and x_max is not None and y_min is not None and y_max is not None:
        counts: Counter[tuple[int, int]] = Counter()
        for x, y in zip(pair_x, pair_y, strict=True):
            counts[
                (
                    _bin_index(x, float(x_min), float(x_max), PAIR_GRID_BINS),
                    _bin_index(y, float(y_min), float(y_max), PAIR_GRID_BINS),
                )
            ] += 1
        cells = [
            {"x": x_bin, "y": y_bin, "count": count}
            for (x_bin, y_bin), count in sorted(counts.items(), key=lambda item: (item[0][0], item[0][1]))
        ]
    return {
        "kind": "numericNumeric",
        "x": left_axis,
        "y": right_axis,
        "gridBins": PAIR_GRID_BINS,
        "cells": cells,
        "pairCount": len(pair_x),
        "pearson": _pearson(pair_x, pair_y),
        "spearman": _spearman(pair_x, pair_y),
    }


def _top_categories(counter: Counter[str]) -> tuple[list[tuple[str, int]], int]:
    ordered = sorted(counter.items(), key=lambda item: (-item[1], item[0]))
    top = ordered[:MAX_PAIR_CATEGORIES]
    other_count = sum(counter.values()) - sum(count for _, count in top)
    return top, other_count


def _categorical_numeric_analysis(
    category_meta: Mapping[str, Any],
    category_values: Sequence[Any],
    numeric_meta: Mapping[str, Any],
    numeric_values: Sequence[Any],
) -> dict[str, Any]:
    total = min(len(category_values), len(numeric_values))
    category_counter: Counter[str] = Counter()
    numeric_groups: dict[str, list[float]] = defaultdict(list)
    all_numeric: list[float] = []
    relevant = 0
    for category_value, numeric_value in zip(category_values, numeric_values, strict=True):
        category = _category(category_value)
        number = _numeric(numeric_value)
        if category is None or number is None:
            continue
        relevant += 1
        category_counter[category] += 1
        numeric_groups[category].append(number)
        all_numeric.append(number)
    top, other_count = _top_categories(category_counter)
    missing_count = total - relevant
    category_axis = {
        "columnId": str(category_meta["id"]),
        "column": str(category_meta["name"]),
        "categories": [{"value": _bounded_text(value), "count": count} for value, count in top],
        "otherCount": other_count,
        "missingCount": missing_count,
    }
    if all_numeric:
        numeric_axis = {
            "columnId": str(numeric_meta["id"]),
            "column": str(numeric_meta["name"]),
            "min": min(all_numeric),
            "max": max(all_numeric),
            "validCount": len(all_numeric),
        }
    else:
        numeric_axis = {
            "columnId": str(numeric_meta["id"]),
            "column": str(numeric_meta["name"]),
            "min": None,
            "max": None,
            "validCount": 0,
        }
    groups: list[dict[str, Any]] = []
    for value, count in top:
        values = sorted(numeric_groups.get(value, []))
        if not values:
            continue
        groups.append(
            {
                "value": _bounded_text(value),
                "count": count,
                "min": float(values[0]),
                "q1": float(_quantile(values, 0.25) or values[0]),
                "median": float(_quantile(values, 0.5) or values[0]),
                "q3": float(_quantile(values, 0.75) or values[0]),
                "max": float(values[-1]),
                "mean": float(math.fsum(values) / len(values)),
            }
        )
    return {
        "kind": "categoricalNumeric",
        "category": category_axis,
        "numeric": numeric_axis,
        "groups": groups,
        "otherCount": other_count,
        "missingCount": missing_count,
    }


def _categorical_categorical_analysis(
    left_meta: Mapping[str, Any],
    left_values: Sequence[Any],
    right_meta: Mapping[str, Any],
    right_values: Sequence[Any],
) -> dict[str, Any]:
    total = min(len(left_values), len(right_values))
    left_counter: Counter[str] = Counter()
    right_counter: Counter[str] = Counter()
    pair_counter: Counter[tuple[str, str]] = Counter()
    relevant = 0
    for left_value, right_value in zip(left_values, right_values, strict=True):
        left = _category(left_value)
        right = _category(right_value)
        if left is None or right is None:
            continue
        relevant += 1
        left_counter[left] += 1
        right_counter[right] += 1
        pair_counter[(left, right)] += 1
    left_top, left_other = _top_categories(left_counter)
    right_top, right_other = _top_categories(right_counter)
    missing_count = total - relevant
    left_index = {value: index for index, (value, _count) in enumerate(left_top)}
    right_index = {value: index for index, (value, _count) in enumerate(right_top)}
    cells: list[dict[str, Any]] = []
    covered = 0
    for (left, right), count in sorted(
        pair_counter.items(), key=lambda item: (left_index.get(item[0][0], 99), right_index.get(item[0][1], 99))
    ):
        if left not in left_index or right not in right_index:
            continue
        covered += count
        cells.append({"x": left_index[left], "y": right_index[right], "count": count})
    cells.sort(key=lambda cell: (cell["x"], cell["y"]))
    return {
        "kind": "categoricalCategorical",
        "x": {
            "columnId": str(left_meta["id"]),
            "column": str(left_meta["name"]),
            "categories": [{"value": _bounded_text(value), "count": count} for value, count in left_top],
            "otherCount": left_other,
            "missingCount": missing_count,
        },
        "y": {
            "columnId": str(right_meta["id"]),
            "column": str(right_meta["name"]),
            "categories": [{"value": _bounded_text(value), "count": count} for value, count in right_top],
            "otherCount": right_other,
            "missingCount": missing_count,
        },
        "cells": cells,
        "otherCount": max(0, relevant - covered),
        "missingCount": missing_count,
    }


def analyze_column_pair(
    left_meta: Mapping[str, Any],
    left_values: Sequence[Any],
    right_meta: Mapping[str, Any],
    right_values: Sequence[Any],
    *,
    sampled: bool = False,
) -> dict[str, Any]:
    """Compute one bounded pair analysis from two aligned column value sequences."""
    left_numeric = str(left_meta["type"]) in NUMERIC_COLUMN_TYPES
    right_numeric = str(right_meta["type"]) in NUMERIC_COLUMN_TYPES
    if left_numeric and right_numeric:
        analysis = _numeric_numeric_analysis(left_meta, left_values, right_meta, right_values)
    elif left_numeric != right_numeric:
        if left_numeric:
            analysis = _categorical_numeric_analysis(right_meta, right_values, left_meta, left_values)
        else:
            analysis = _categorical_numeric_analysis(left_meta, left_values, right_meta, right_values)
    else:
        analysis = _categorical_categorical_analysis(left_meta, left_values, right_meta, right_values)
    analysis["sampled"] = sampled
    analysis["sampleSize"] = min(len(left_values), len(right_values))
    return analysis


def _column_reference(column: Mapping[str, Any]) -> dict[str, str]:
    return {"id": str(column["id"]), "name": str(column["name"])}


def _finding_id(kind: str, column_id: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9_.:-]", "_", column_id)[:120] or "column"
    digest = hashlib.sha256(f"{kind}:{column_id}".encode()).hexdigest()[:8]
    return f"health-{kind}-{safe}-{digest}"[:256]


def _bounded_examples(values: Sequence[str]) -> list[str]:
    examples: list[str] = []
    for value in values:
        bounded = _bounded_text(value, 1024)
        if bounded not in examples:
            examples.append(bounded)
        if len(examples) >= MAX_HEALTH_EXAMPLES:
            break
    return examples


def _date_format(value: str) -> tuple[str, bool] | None:
    for name, pattern, has_time in _DATE_PATTERNS:
        if pattern.match(value):
            return name, has_time
    slash = _SLASH_DATE.match(value)
    if slash is not None:
        first = int(slash.group(1))
        second = int(slash.group(2))
        if first > 12 and second <= 12:
            return "DD/MM/YYYY", False
        if second > 12 and first <= 12:
            return "MM/DD/YYYY", False
        return "D/M/YYYY", False
    return None


def _format_number(value: float) -> str:
    if value == int(value) and abs(value) < 1e15:
        return str(int(value))
    return format(value, ".15g")


def display_text(value: Any) -> str:
    return _display_text(value)


def bounded_text(value: str, maximum: int = MAX_CATEGORY_TEXT_LENGTH) -> str:
    return _bounded_text(value, maximum)


def bounded_examples(values: Sequence[str]) -> list[str]:
    return _bounded_examples(values)


def date_format_for_text(value: str) -> tuple[str, bool] | None:
    return _date_format(value)


def format_number(value: float) -> str:
    return _format_number(value)


def outlier_bounds(summary: Mapping[str, Any]) -> tuple[float, float] | None:
    numeric = summary.get("numeric")
    if not isinstance(numeric, Mapping):
        return None
    q1 = numeric.get("q1")
    q3 = numeric.get("q3")
    mean = numeric.get("mean")
    std = numeric.get("std")
    lower: float | None = None
    upper: float | None = None
    if isinstance(q1, (int, float)) and isinstance(q3, (int, float)) and math.isfinite(float(q1)):
        iqr = float(q3) - float(q1)
        if iqr > 0:
            lower = float(q1) - 3 * iqr
            upper = float(q3) + 3 * iqr
    if lower is None and (
        isinstance(mean, (int, float))
        and isinstance(std, (int, float))
        and math.isfinite(float(mean))
        and math.isfinite(float(std))
        and float(std) > 0
    ):
        lower = float(mean) - 3 * float(std)
        upper = float(mean) + 3 * float(std)
    if lower is None or upper is None or not math.isfinite(lower) or not math.isfinite(upper):
        return None
    return lower, upper


def _outlier_counts(
    summary: Mapping[str, Any], sample: Sequence[Any]
) -> tuple[int, float | None, float | None, list[str]]:
    bounds = outlier_bounds(summary)
    if bounds is None:
        return 0, None, None, []
    lower, upper = bounds
    numeric = summary.get("numeric")
    if not isinstance(numeric, Mapping):
        return 0, None, None, []
    outliers: list[str] = []
    count = 0
    for value in sample:
        number = _numeric(value)
        if number is None:
            continue
        if number < lower or number > upper:
            count += 1
            if len(outliers) < MAX_HEALTH_EXAMPLES:
                outliers.append(_format_number(number))
    if count == 0:
        minimum = numeric.get("min")
        maximum = numeric.get("max")
        for candidate in (minimum, maximum):
            if (
                isinstance(candidate, (int, float))
                and math.isfinite(float(candidate))
                and (float(candidate) < lower or float(candidate) > upper)
            ):
                count = 1
                outliers = [_format_number(float(candidate))]
                break
    return count, lower, upper, _bounded_examples(outliers)


def _append_health_finding(
    findings: list[dict[str, Any]],
    column_id: str,
    column_name: str,
    kind: str,
    severity: str,
    message: str,
    count: int,
    examples: Sequence[str],
    suggested_step: Mapping[str, Any] | None = None,
) -> None:
    if len(findings) >= MAX_FINDINGS:
        return
    finding: dict[str, Any] = {
        "id": _finding_id(kind, column_id),
        "kind": kind,
        "severity": severity,
        "columnId": column_id,
        "column": column_name,
        "message": message,
        "count": max(0, int(count)),
        "examples": _bounded_examples(examples),
    }
    if suggested_step is not None:
        finding["suggestedStep"] = {
            "id": finding["id"],
            "kind": suggested_step["kind"],
            "params": suggested_step["params"],
        }
    findings.append(finding)


def build_data_health_findings(
    schema: Sequence[Mapping[str, Any]],
    summaries: Sequence[Mapping[str, Any]],
    samples: Mapping[str, Sequence[Any]],
) -> list[dict[str, Any]]:
    """Turn exact column summaries and bounded value samples into validated draft suggestions."""
    summary_by_id = {str(summary["columnId"]): summary for summary in summaries}
    findings: list[dict[str, Any]] = []
    for column in schema:
        column_id = str(column["id"])
        summary = summary_by_id.get(column_id)
        if summary is None:
            continue
        column_name = str(column["name"])
        column_type = str(column["type"])
        reference = _column_reference(column)
        total = int(summary["totalCount"])
        missing = int(summary["nullCount"]) + int(summary["nanCount"])
        valid = max(0, total - missing)
        distinct = summary.get("distinctCount")
        column_samples = samples.get(column_id, ())
        sampled = total > HEALTH_SAMPLE_LIMIT
        add_finding = partial(_append_health_finding, findings, column_id, column_name)

        if valid > 0 and distinct == 1:
            add_finding(
                "constantColumn",
                "warning",
                f'All {valid:,} non-missing values in "{column_name}" are identical.',
                valid,
                [value["value"] for value in summary.get("topValues", [])[:1]],
                {"kind": "dropColumns", "params": {"columns": [reference]}},
            )

        if total > 0 and missing > 0 and missing / total >= 0.95:
            percent = (missing / total) * 100
            add_finding(
                "nearAllNull",
                "warning",
                f'{missing:,} of {total:,} values ({percent:.1f}%) in "{column_name}" are missing.',
                missing,
                [],
                {"kind": "dropColumns", "params": {"columns": [reference]}},
            )

        if column_type == "string":
            whitespace_values = [value for value in column_samples if isinstance(value, str) and value != value.strip()]
            if whitespace_values:
                samples_note = "sampled " if sampled else ""
                add_finding(
                    "leadingTrailingWhitespace",
                    "warning",
                    f"{len(whitespace_values):,} {samples_note}values in {json.dumps(column_name)} "
                    "have leading or trailing whitespace.",
                    len(whitespace_values),
                    [json.dumps(value, ensure_ascii=False) for value in whitespace_values],
                    {"kind": "stripText", "params": {"columns": [reference]}},
                )

            case_groups: dict[str, Counter[str]] = defaultdict(Counter)
            for value in column_samples:
                if isinstance(value, str) and value:
                    case_groups[value.casefold()][value] += 1
            conflicting = [variants for variants in case_groups.values() if len(variants) > 1]
            if conflicting:
                affected = sum(sum(variants.values()) for variants in conflicting)
                examples: list[str] = []
                for variants in conflicting:
                    examples.extend(
                        value for value, _count in sorted(variants.items(), key=lambda item: (-item[1], item[0]))
                    )
                add_finding(
                    "caseInconsistency",
                    "warning",
                    f'"{column_name}" contains values that differ only by letter case.',
                    affected,
                    examples,
                    {"kind": "lowerText", "params": {"columns": [reference]}},
                )

            date_formats: dict[str, list[str]] = defaultdict(list)
            date_value_count = 0
            has_time = False
            for value in column_samples:
                if not isinstance(value, str):
                    continue
                stripped = value.strip()
                detected = _date_format(stripped)
                if detected is None:
                    continue
                name, time_value = detected
                date_value_count += 1
                has_time = has_time or time_value
                if len(date_formats[name]) < 2:
                    date_formats[name].append(stripped)
            if len(date_formats) >= 2:
                examples = []
                for values in date_formats.values():
                    examples.extend(values)
                format_names = ", ".join(sorted(date_formats))
                add_finding(
                    "mixedDateFormats",
                    "warning",
                    f'"{column_name}" mixes {len(date_formats)} date formats ({format_names}).',
                    date_value_count,
                    examples,
                    {
                        "kind": "castColumn",
                        "params": {
                            "columns": [reference],
                            "dtype": "datetime" if has_time else "date",
                        },
                    },
                )

        if column_type in NUMERIC_COLUMN_TYPES:
            count, lower, upper, examples = _outlier_counts(summary, column_samples)
            if count > 0 and lower is not None and upper is not None:
                lower_value = float(lower)
                upper_value = float(upper)
                if column_type == "integer":
                    lower_value = float(math.ceil(lower_value))
                    upper_value = float(math.floor(upper_value))
                if lower_value <= upper_value:
                    samples_note = "sampled " if sampled else ""
                    add_finding(
                        "extremeOutliers",
                        "warning",
                        f"{json.dumps(column_name)} has {count:,} {samples_note}extreme outliers "
                        f"outside {_format_number(lower)} to {_format_number(upper)}.",
                        count,
                        examples,
                        {
                            "kind": "filterRows",
                            "params": {
                                "filterModel": {
                                    "filters": [
                                        {
                                            "column": reference,
                                            "type": column_type,
                                            "logic": "and",
                                            "predicates": [
                                                {
                                                    "kind": "predicate",
                                                    "operator": "between",
                                                    "value": _format_number(lower_value),
                                                    "secondValue": _format_number(upper_value),
                                                }
                                            ],
                                        }
                                    ],
                                    "sort": [],
                                }
                            },
                        },
                    )

        if (
            total > 0
            and missing == 0
            and distinct == total
            and column_type in {"string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"}
        ):
            top_values = summary.get("topValues", [])
            add_finding(
                "candidatePrimaryKey",
                "info",
                f'"{column_name}" has no missing values and all {total:,} values are distinct; it can identify rows.',
                total,
                [value["value"] for value in top_values[:3]],
                {"kind": "dropDuplicates", "params": {"columns": [reference], "keep": "first"}},
            )

    return findings


def build_data_health_findings_from_stats(
    schema: Sequence[Mapping[str, Any]],
    summaries: Sequence[Mapping[str, Any]],
    column_stats: Mapping[str, Mapping[str, Any]],
) -> list[dict[str, Any]]:
    """Build exact full-table data health findings from native engine column statistics."""
    summary_by_id = {str(summary["columnId"]): summary for summary in summaries}
    findings: list[dict[str, Any]] = []
    for column in schema:
        column_id = str(column["id"])
        summary = summary_by_id.get(column_id)
        if summary is None:
            continue
        column_name = str(column["name"])
        column_type = str(column["type"])
        reference = _column_reference(column)
        total = int(summary["totalCount"])
        missing = int(summary["nullCount"]) + int(summary["nanCount"])
        valid = max(0, total - missing)
        distinct = summary.get("distinctCount")
        col_stats = column_stats.get(column_id, {})
        add_finding = partial(_append_health_finding, findings, column_id, column_name)

        if valid > 0 and distinct == 1:
            add_finding(
                "constantColumn",
                "warning",
                f'All {valid:,} non-missing values in "{column_name}" are identical.',
                valid,
                [value["value"] for value in summary.get("topValues", [])[:1]],
                {"kind": "dropColumns", "params": {"columns": [reference]}},
            )

        if total > 0 and missing > 0 and missing / total >= 0.95:
            percent = (missing / total) * 100
            add_finding(
                "nearAllNull",
                "warning",
                f'{missing:,} of {total:,} values ({percent:.1f}%) in "{column_name}" are missing.',
                missing,
                [],
                {"kind": "dropColumns", "params": {"columns": [reference]}},
            )

        if column_type == "string":
            ws = col_stats.get("whitespace")
            if ws and ws["count"] > 0:
                add_finding(
                    "leadingTrailingWhitespace",
                    "warning",
                    f"{int(ws['count']):,} values in {json.dumps(column_name)} have leading or trailing whitespace.",
                    int(ws["count"]),
                    ws["examples"],
                    {"kind": "stripText", "params": {"columns": [reference]}},
                )

            case_info = col_stats.get("caseInconsistency")
            if case_info and case_info["count"] > 0:
                add_finding(
                    "caseInconsistency",
                    "warning",
                    f'"{column_name}" contains values that differ only by letter case.',
                    int(case_info["count"]),
                    case_info["examples"],
                    {"kind": "lowerText", "params": {"columns": [reference]}},
                )

            date_info = col_stats.get("mixedDateFormats")
            if date_info and len(date_info["formats"]) >= 2:
                format_names = ", ".join(date_info["formats"])
                add_finding(
                    "mixedDateFormats",
                    "warning",
                    f'"{column_name}" mixes {len(date_info["formats"])} date formats ({format_names}).',
                    int(date_info["count"]),
                    date_info["examples"],
                    {
                        "kind": "castColumn",
                        "params": {
                            "columns": [reference],
                            "dtype": "datetime" if date_info["hasTime"] else "date",
                        },
                    },
                )

        if column_type in NUMERIC_COLUMN_TYPES:
            out = col_stats.get("outliers")
            if out and out["count"] > 0:
                lower = float(out["lower"])
                upper = float(out["upper"])
                lower_value = float(math.ceil(lower)) if column_type == "integer" else lower
                upper_value = float(math.floor(upper)) if column_type == "integer" else upper
                if lower_value <= upper_value:
                    add_finding(
                        "extremeOutliers",
                        "warning",
                        f"{json.dumps(column_name)} has {int(out['count']):,} extreme outliers "
                        f"outside {_format_number(lower)} to {_format_number(upper)}.",
                        int(out["count"]),
                        out["examples"],
                        {
                            "kind": "filterRows",
                            "params": {
                                "filterModel": {
                                    "filters": [
                                        {
                                            "column": reference,
                                            "type": column_type,
                                            "logic": "and",
                                            "predicates": [
                                                {
                                                    "kind": "predicate",
                                                    "operator": "between",
                                                    "value": _format_number(lower_value),
                                                    "secondValue": _format_number(upper_value),
                                                }
                                            ],
                                        }
                                    ],
                                    "sort": [],
                                }
                            },
                        },
                    )

        if (
            total > 0
            and missing == 0
            and distinct == total
            and column_type in {"string", "integer", "float", "decimal", "boolean", "datetime", "date", "duration"}
        ):
            top_values = summary.get("topValues", [])
            add_finding(
                "candidatePrimaryKey",
                "info",
                f'"{column_name}" has no missing values and all {total:,} values are distinct; it can identify rows.',
                total,
                [value["value"] for value in top_values[:3]],
                {"kind": "dropDuplicates", "params": {"columns": [reference], "keep": "first"}},
            )

    return findings
