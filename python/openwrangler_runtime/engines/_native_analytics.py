"""Full-table native pair-analysis and data-health kernels for Polars, DuckDB, and Pandas."""

from __future__ import annotations

import json
import math
from collections import defaultdict
from collections.abc import Mapping, Sequence
from typing import Any

from ..analytics import (
    MAX_HEALTH_EXAMPLES,
    MAX_PAIR_CATEGORIES,
    NUMERIC_COLUMN_TYPES,
    PAIR_GRID_BINS,
    bounded_examples,
    bounded_text,
    date_format_for_text,
    display_text,
    format_number,
    outlier_bounds,
)
from .base import EngineError

_DATE_PREFILTER_REGEX = r"^\s*\d{1,4}[-/. ]"


def _finite_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (OverflowError, TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _clamped_corr(value: Any) -> float | None:
    number = _finite_float(value)
    if number is None:
        return None
    return max(-1.0, min(1.0, number))


def _summarize_date_counts(counts: Sequence[tuple[str, int]]) -> dict[str, Any] | None:
    date_formats: dict[str, list[str]] = defaultdict(list)
    date_value_count = 0
    has_time = False
    for text, count in counts:
        detected = date_format_for_text(text)
        if detected is None:
            continue
        name, time_value = detected
        date_value_count += int(count)
        has_time = has_time or time_value
        if len(date_formats[name]) < 2 and text not in date_formats[name]:
            date_formats[name].append(text)
    if len(date_formats) < 2:
        return None
    examples: list[str] = []
    for values in date_formats.values():
        examples.extend(values)
    return {
        "formats": sorted(date_formats),
        "count": date_value_count,
        "hasTime": has_time,
        "examples": bounded_examples(examples),
    }


def _numeric_axis(meta: Mapping[str, Any], minimum: Any, maximum: Any, valid_count: int) -> dict[str, Any]:
    min_val = _finite_float(minimum)
    max_val = _finite_float(maximum)
    if valid_count <= 0 or min_val is None or max_val is None:
        return {
            "columnId": str(meta["id"]),
            "column": str(meta["name"]),
            "min": None,
            "max": None,
            "validCount": 0,
        }
    return {
        "columnId": str(meta["id"]),
        "column": str(meta["name"]),
        "min": min_val,
        "max": max_val,
        "validCount": int(valid_count),
    }


# ---------------------------------------------------------------------------
# Polars native analytics
# ---------------------------------------------------------------------------


def _polars_collect(frame: Any) -> Any:
    import polars as pl

    return frame.collect(engine="streaming") if isinstance(frame, pl.LazyFrame) else frame


def _polars_finite_float_expr(expr: Any) -> Any:
    import polars as pl

    casted = expr.cast(pl.Float64, strict=False)
    return pl.when(casted.is_finite()).then(casted).otherwise(None)


def _polars_category_expr(expr: Any, dtype: Any) -> Any:
    import polars as pl

    base = dtype.base_type()
    if base == pl.Boolean:
        return pl.when(expr).then(pl.lit("True")).when(~expr).then(pl.lit("False")).otherwise(None)
    if base in {pl.String, pl.Categorical, pl.Enum}:
        return expr.cast(pl.String)
    if dtype.is_float():
        return pl.when(expr.is_nan()).then(None).otherwise(expr.cast(pl.String))
    return expr.cast(pl.String)


def polars_pair_analysis(
    frame: Any,
    visible: Sequence[str],
    left: Mapping[str, Any],
    right: Mapping[str, Any],
) -> dict[str, Any]:
    import polars as pl

    left_pos = int(left["position"])
    right_pos = int(right["position"])
    if not (0 <= left_pos < len(visible) and 0 <= right_pos < len(visible)):
        raise EngineError("The selected column is unavailable for analysis.")
    left_col = visible[left_pos]
    right_col = visible[right_pos]
    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema
    left_numeric = str(left["type"]) in NUMERIC_COLUMN_TYPES
    right_numeric = str(right["type"]) in NUMERIC_COLUMN_TYPES

    if left_numeric and right_numeric:
        return _polars_numeric_numeric(frame, left, right, left_col, right_col)
    if left_numeric != right_numeric:
        if left_numeric:
            return _polars_categorical_numeric(frame, schema, right, right_col, left, left_col)
        return _polars_categorical_numeric(frame, schema, left, left_col, right, right_col)
    return _polars_categorical_categorical(frame, schema, left, left_col, right, right_col)


def _polars_numeric_numeric(
    frame: Any,
    left: Mapping[str, Any],
    right: Mapping[str, Any],
    left_col: str,
    right_col: str,
) -> dict[str, Any]:
    import polars as pl

    projected = frame.select(
        _polars_finite_float_expr(pl.col(left_col)).alias("__x"),
        _polars_finite_float_expr(pl.col(right_col)).alias("__y"),
    )
    both = pl.col("__x").is_not_null() & pl.col("__y").is_not_null()
    stats = _polars_collect(
        projected.select(
            pl.len().alias("total"),
            pl.col("__x").min().alias("x_min"),
            pl.col("__x").max().alias("x_max"),
            pl.col("__x").count().alias("x_count"),
            pl.col("__y").min().alias("y_min"),
            pl.col("__y").max().alias("y_max"),
            pl.col("__y").count().alias("y_count"),
            both.sum().alias("pair_count"),
        )
    ).row(0, named=True)
    total = int(stats["total"])
    pair_count = int(stats["pair_count"])
    left_axis = _numeric_axis(left, stats["x_min"], stats["x_max"], int(stats["x_count"]))
    right_axis = _numeric_axis(right, stats["y_min"], stats["y_max"], int(stats["y_count"]))

    pearson: float | None = None
    spearman: float | None = None
    cells: list[dict[str, Any]] = []
    if pair_count > 0:
        pairs = projected.filter(both)
        x_min, x_max = left_axis["min"], left_axis["max"]
        y_min, y_max = right_axis["min"], right_axis["max"]
        x_span = (x_max - x_min) if x_min is not None and x_max is not None else 0.0
        y_span = (y_max - y_min) if y_min is not None and y_max is not None else 0.0
        x_bin_expr = (
            (((pl.col("__x") - x_min) / x_span) * PAIR_GRID_BINS)
            .floor()
            .clip(0, PAIR_GRID_BINS - 1)
            .cast(pl.Int32)
            .alias("__xb")
            if x_span > 0 and math.isfinite(x_span)
            else pl.lit(0, dtype=pl.Int32).alias("__xb")
        )
        y_bin_expr = (
            (((pl.col("__y") - y_min) / y_span) * PAIR_GRID_BINS)
            .floor()
            .clip(0, PAIR_GRID_BINS - 1)
            .cast(pl.Int32)
            .alias("__yb")
            if y_span > 0 and math.isfinite(y_span)
            else pl.lit(0, dtype=pl.Int32).alias("__yb")
        )
        if pair_count >= 2:
            corr_query = pairs.select(
                pl.corr(pl.col("__x"), pl.col("__y"), method="pearson").alias("pearson"),
                pl.corr(pl.col("__x"), pl.col("__y"), method="spearman").alias("spearman"),
            )
            bin_query = pairs.select(x_bin_expr, y_bin_expr).group_by(["__xb", "__yb"]).agg(pl.len().alias("__c"))
            if isinstance(frame, pl.LazyFrame):
                corr_df, bin_df = pl.collect_all([corr_query, bin_query], engine="streaming")
            else:
                corr_df, bin_df = corr_query, bin_query
            corr_row = corr_df.row(0, named=True)
            pearson = _clamped_corr(corr_row["pearson"])
            spearman = _clamped_corr(corr_row["spearman"])
        else:
            bin_df = _polars_collect(
                pairs.select(x_bin_expr, y_bin_expr).group_by(["__xb", "__yb"]).agg(pl.len().alias("__c"))
            )
        bin_df = bin_df.sort(["__xb", "__yb"])
        cells = [
            {"x": int(xb), "y": int(yb), "count": int(cnt)}
            for xb, yb, cnt in bin_df.iter_rows(named=False)
            if xb is not None and yb is not None
        ]

    return {
        "kind": "numericNumeric",
        "x": left_axis,
        "y": right_axis,
        "gridBins": PAIR_GRID_BINS,
        "cells": cells,
        "pairCount": pair_count,
        "pearson": pearson,
        "spearman": spearman,
        "sampled": False,
        "sampleSize": total,
    }


def _polars_categorical_numeric(
    frame: Any,
    schema: Mapping[str, Any],
    category_meta: Mapping[str, Any],
    category_col: str,
    numeric_meta: Mapping[str, Any],
    numeric_col: str,
) -> dict[str, Any]:
    import polars as pl

    projected = frame.select(
        _polars_category_expr(pl.col(category_col), schema[category_col]).alias("__cat"),
        _polars_finite_float_expr(pl.col(numeric_col)).alias("__num"),
    )
    valid = pl.col("__cat").is_not_null() & pl.col("__num").is_not_null()
    totals_q = projected.select(
        pl.len().alias("total"),
        valid.sum().alias("relevant"),
        pl.col("__num").filter(valid).min().alias("n_min"),
        pl.col("__num").filter(valid).max().alias("n_max"),
    )
    groups_q = (
        projected.filter(valid)
        .group_by("__cat")
        .agg(
            pl.len().alias("count"),
            pl.col("__num").min().alias("min"),
            pl.col("__num").quantile(0.25, interpolation="linear").alias("q1"),
            pl.col("__num").quantile(0.5, interpolation="linear").alias("median"),
            pl.col("__num").quantile(0.75, interpolation="linear").alias("q3"),
            pl.col("__num").max().alias("max"),
            pl.col("__num").mean().alias("mean"),
        )
        .sort(["count", "__cat"], descending=[True, False])
        .head(MAX_PAIR_CATEGORIES)
    )
    if isinstance(frame, pl.LazyFrame):
        totals_df, groups_df = pl.collect_all([totals_q, groups_q], engine="streaming")
    else:
        totals_df, groups_df = totals_q, groups_q

    totals = totals_df.row(0, named=True)
    total = int(totals["total"])
    relevant = int(totals["relevant"])
    missing_count = total - relevant
    top_rows = list(groups_df.iter_rows(named=True))
    top_total = sum(int(row["count"]) for row in top_rows)
    other_count = max(0, relevant - top_total)

    categories = [{"value": bounded_text(str(row["__cat"])), "count": int(row["count"])} for row in top_rows]
    groups = [
        {
            "value": bounded_text(str(row["__cat"])),
            "count": int(row["count"]),
            "min": float(row["min"]),
            "q1": float(row["q1"] if row["q1"] is not None else row["min"]),
            "median": float(row["median"] if row["median"] is not None else row["min"]),
            "q3": float(row["q3"] if row["q3"] is not None else row["min"]),
            "max": float(row["max"]),
            "mean": float(row["mean"]),
        }
        for row in top_rows
    ]
    return {
        "kind": "categoricalNumeric",
        "category": {
            "columnId": str(category_meta["id"]),
            "column": str(category_meta["name"]),
            "categories": categories,
            "otherCount": other_count,
            "missingCount": missing_count,
        },
        "numeric": _numeric_axis(numeric_meta, totals["n_min"], totals["n_max"], relevant),
        "groups": groups,
        "otherCount": other_count,
        "missingCount": missing_count,
        "sampled": False,
        "sampleSize": total,
    }


def _polars_categorical_categorical(
    frame: Any,
    schema: Mapping[str, Any],
    left_meta: Mapping[str, Any],
    left_col: str,
    right_meta: Mapping[str, Any],
    right_col: str,
) -> dict[str, Any]:
    import polars as pl

    projected = frame.select(
        _polars_category_expr(pl.col(left_col), schema[left_col]).alias("__l"),
        _polars_category_expr(pl.col(right_col), schema[right_col]).alias("__r"),
    )
    valid = pl.col("__l").is_not_null() & pl.col("__r").is_not_null()
    valid_frame = projected.filter(valid)
    totals_q = projected.select(pl.len().alias("total"), valid.sum().alias("relevant"))
    left_q = (
        valid_frame.group_by("__l")
        .agg(pl.len().alias("c"))
        .sort(["c", "__l"], descending=[True, False])
        .head(MAX_PAIR_CATEGORIES)
    )
    right_q = (
        valid_frame.group_by("__r")
        .agg(pl.len().alias("c"))
        .sort(["c", "__r"], descending=[True, False])
        .head(MAX_PAIR_CATEGORIES)
    )
    if isinstance(frame, pl.LazyFrame):
        totals_df, left_df, right_df = pl.collect_all([totals_q, left_q, right_q], engine="streaming")
    else:
        totals_df, left_df, right_df = totals_q, left_q, right_q

    totals = totals_df.row(0, named=True)
    total = int(totals["total"])
    relevant = int(totals["relevant"])
    missing_count = total - relevant
    left_top = [(str(val), int(cnt)) for val, cnt in left_df.iter_rows(named=False)]
    right_top = [(str(val), int(cnt)) for val, cnt in right_df.iter_rows(named=False)]
    left_other = max(0, relevant - sum(cnt for _, cnt in left_top))
    right_other = max(0, relevant - sum(cnt for _, cnt in right_top))

    cells: list[dict[str, Any]] = []
    covered = 0
    if left_top and right_top:
        left_index = {val: idx for idx, (val, _) in enumerate(left_top)}
        right_index = {val: idx for idx, (val, _) in enumerate(right_top)}
        pair_df = _polars_collect(
            valid_frame.filter(pl.col("__l").is_in(list(left_index)) & pl.col("__r").is_in(list(right_index)))
            .group_by(["__l", "__r"])
            .agg(pl.len().alias("c"))
        )
        for l_val, r_val, cnt in pair_df.iter_rows(named=False):
            c = int(cnt)
            covered += c
            cells.append({"x": left_index[str(l_val)], "y": right_index[str(r_val)], "count": c})
        cells.sort(key=lambda cell: (cell["x"], cell["y"]))

    return {
        "kind": "categoricalCategorical",
        "x": {
            "columnId": str(left_meta["id"]),
            "column": str(left_meta["name"]),
            "categories": [{"value": bounded_text(v), "count": c} for v, c in left_top],
            "otherCount": left_other,
            "missingCount": missing_count,
        },
        "y": {
            "columnId": str(right_meta["id"]),
            "column": str(right_meta["name"]),
            "categories": [{"value": bounded_text(v), "count": c} for v, c in right_top],
            "otherCount": right_other,
            "missingCount": missing_count,
        },
        "cells": cells,
        "otherCount": max(0, relevant - covered),
        "missingCount": missing_count,
        "sampled": False,
        "sampleSize": total,
    }


def polars_data_health_stats(
    frame: Any,
    visible: Sequence[str],
    schema: Sequence[Mapping[str, Any]],
    summaries: Sequence[Mapping[str, Any]],
    projection: Sequence[tuple[int, str]],
) -> dict[str, dict[str, Any]]:
    import polars as pl

    summary_by_id = {str(s["columnId"]): s for s in summaries}
    schema_by_id = {str(c["id"]): c for c in schema}
    stats: dict[str, dict[str, Any]] = {}

    outlier_exprs: list[Any] = []
    outlier_specs: list[tuple[str, float, float]] = []
    string_columns: list[tuple[str, str]] = []

    for visible_pos, col_id in projection:
        col_meta = schema_by_id.get(col_id)
        summary = summary_by_id.get(col_id)
        if col_meta is None or summary is None:
            continue
        col_name = visible[visible_pos]
        col_type = str(col_meta["type"])
        if col_type in NUMERIC_COLUMN_TYPES:
            bounds = outlier_bounds(summary)
            if bounds is not None:
                lower, upper = bounds
                num = _polars_finite_float_expr(pl.col(col_name))
                is_out = num.is_not_null() & ((num < lower) | (num > upper))
                idx = len(outlier_specs)
                outlier_specs.append((col_id, lower, upper))
                outlier_exprs.append(is_out.sum().alias(f"__oc_{idx}"))
                outlier_exprs.append(
                    num.filter(is_out)
                    .unique(maintain_order=True)
                    .head(MAX_HEALTH_EXAMPLES)
                    .implode()
                    .alias(f"__oe_{idx}")
                )
        elif col_type == "string":
            string_columns.append((col_id, col_name))

    if outlier_exprs:
        row = _polars_collect(frame.select(outlier_exprs)).row(0, named=True)
        for idx, (col_id, lower, upper) in enumerate(outlier_specs):
            count = int(row[f"__oc_{idx}"] or 0)
            examples = [format_number(float(v)) for v in (row[f"__oe_{idx}"] or []) if v is not None]
            stats.setdefault(col_id, {})["outliers"] = {
                "count": count,
                "lower": lower,
                "upper": upper,
                "examples": bounded_examples(examples),
            }

    if string_columns:
        ws_exprs: list[Any] = []
        case_queries: list[tuple[str, Any]] = []
        date_queries: list[tuple[str, Any]] = []
        for idx, (col_id, col_name) in enumerate(string_columns):
            col = pl.col(col_name).cast(pl.String)
            stripped = col.str.strip_chars()
            ws_mask = col.is_not_null() & (col != stripped)
            ws_exprs.append(ws_mask.sum().alias(f"__wc_{idx}"))
            ws_exprs.append(
                col.filter(ws_mask).unique(maintain_order=True).head(MAX_HEALTH_EXAMPLES).implode().alias(f"__we_{idx}")
            )
            non_empty = col.is_not_null() & (col != "")
            case_queries.append(
                (
                    col_id,
                    frame.select(col.alias("__v"))
                    .filter(non_empty.alias("__v") if False else pl.col("__v").is_not_null() & (pl.col("__v") != ""))
                    .group_by("__v")
                    .agg(pl.len().alias("__c"))
                    .with_columns(pl.col("__v").str.to_lowercase().alias("__k"))
                    .filter(pl.len().over("__k") > 1),
                )
            )
            date_queries.append(
                (
                    col_id,
                    frame.select(col.str.strip_chars().alias("__s"))
                    .filter(pl.col("__s").is_not_null() & pl.col("__s").str.contains(_DATE_PREFILTER_REGEX))
                    .group_by("__s")
                    .agg(pl.len().alias("__c")),
                )
            )

        all_queries: list[Any] = [frame.select(ws_exprs)]
        all_queries.extend(q for _, q in case_queries)
        all_queries.extend(q for _, q in date_queries)
        collected = pl.collect_all(all_queries, engine="streaming") if isinstance(frame, pl.LazyFrame) else all_queries

        ws_row = collected[0].row(0, named=True)
        for idx, (col_id, _col_name) in enumerate(string_columns):
            ws_count = int(ws_row[f"__wc_{idx}"] or 0)
            if ws_count > 0:
                ws_examples = [
                    json.dumps(v, ensure_ascii=False) for v in (ws_row[f"__we_{idx}"] or []) if isinstance(v, str)
                ]
                stats.setdefault(col_id, {})["whitespace"] = {
                    "count": ws_count,
                    "examples": bounded_examples(ws_examples),
                }

        offset = 1
        for i, (col_id, _q) in enumerate(case_queries):
            case_df = collected[offset + i]
            if case_df.height > 0:
                grouped: dict[str, list[tuple[str, int]]] = defaultdict(list)
                affected = 0
                for v, c, k in case_df.iter_rows(named=False):
                    ci = int(c)
                    affected += ci
                    grouped[str(k)].append((str(v), ci))
                examples: list[str] = []
                for variants in grouped.values():
                    variants.sort(key=lambda item: (-item[1], item[0]))
                    examples.extend(v for v, _ in variants)
                stats.setdefault(col_id, {})["caseInconsistency"] = {
                    "count": affected,
                    "examples": bounded_examples(examples),
                }

        offset += len(case_queries)
        for i, (col_id, _q) in enumerate(date_queries):
            date_df = collected[offset + i]
            if date_df.height > 0:
                date_summary = _summarize_date_counts([(str(s), int(c)) for s, c in date_df.iter_rows(named=False)])
                if date_summary is not None:
                    stats.setdefault(col_id, {})["mixedDateFormats"] = date_summary

    return stats


# ---------------------------------------------------------------------------
# DuckDB native analytics
# ---------------------------------------------------------------------------


def _duckdb_finite_expr(ident: str) -> str:
    return (
        f"(CASE WHEN {ident} IS NOT NULL AND system.main.isfinite(CAST({ident} AS DOUBLE)) "
        f"THEN CAST({ident} AS DOUBLE) ELSE NULL END)"
    )


def _duckdb_cat_expr(ident: str, raw_type: str) -> str:
    upper = raw_type.upper()
    if upper in {"FLOAT", "DOUBLE", "REAL", "FLOAT4", "FLOAT8"}:
        return f"(CASE WHEN {ident} IS NULL OR system.main.isnan({ident}) THEN NULL ELSE CAST({ident} AS VARCHAR) END)"
    if upper == "BOOLEAN":
        return f"(CASE WHEN {ident} IS NULL THEN NULL WHEN {ident} THEN 'True' ELSE 'False' END)"
    return f"CAST({ident} AS VARCHAR)"


def duckdb_pair_analysis(
    engine: Any,
    frame: Any,
    left: Mapping[str, Any],
    right: Mapping[str, Any],
) -> dict[str, Any]:
    from .duckdb_engine import _execute_rows, _quote_ident, _unordered_rows

    frame = _unordered_rows(engine.normalize(frame))
    visible = engine._visible_columns(frame)
    types = dict(zip(engine._columns(frame), (str(item) for item in frame.types), strict=True))
    left_pos = int(left["position"])
    right_pos = int(right["position"])
    if not (0 <= left_pos < len(visible) and 0 <= right_pos < len(visible)):
        raise EngineError("The selected column is unavailable for analysis.")
    left_col = visible[left_pos]
    right_col = visible[right_pos]
    left_numeric = str(left["type"]) in NUMERIC_COLUMN_TYPES
    right_numeric = str(right["type"]) in NUMERIC_COLUMN_TYPES

    with engine._terminal_connection(frame) as (connection, source_sql):
        if left_numeric and right_numeric:
            lx = _duckdb_finite_expr(_quote_ident(left_col))
            ry = _duckdb_finite_expr(_quote_ident(right_col))
            stats_row = _execute_rows(
                connection,
                source_sql,
                f"SELECT count(*), min(xf), max(xf), count(xf), min(yf), max(yf), count(yf), "
                f"count(*) FILTER (WHERE xf IS NOT NULL AND yf IS NOT NULL), "
                f"corr(xf, yf) FILTER (WHERE xf IS NOT NULL AND yf IS NOT NULL) "
                f"FROM (SELECT {lx} AS xf, {ry} AS yf FROM ow)",
            )[0]
            total = int(stats_row[0])
            left_axis = _numeric_axis(left, stats_row[1], stats_row[2], int(stats_row[3]))
            right_axis = _numeric_axis(right, stats_row[4], stats_row[5], int(stats_row[6]))
            pair_count = int(stats_row[7])
            pearson = _clamped_corr(stats_row[8]) if pair_count >= 2 else None
            spearman: float | None = None
            cells: list[dict[str, Any]] = []
            if pair_count >= 2:
                sp_row = _execute_rows(
                    connection,
                    source_sql,
                    f"WITH pairs AS (SELECT {lx} AS xf, {ry} AS yf FROM ow), "
                    f"valid AS (SELECT xf, yf FROM pairs WHERE xf IS NOT NULL AND yf IS NOT NULL), "
                    f"rx AS (SELECT xf, yf, "
                    f"(rank() OVER (ORDER BY xf) + (rank() OVER (ORDER BY xf) + count(*) OVER (PARTITION BY xf) - 1)) "
                    f"/ 2.0 AS r_x FROM valid), "
                    f"rxy AS (SELECT r_x, "
                    f"(rank() OVER (ORDER BY yf) + (rank() OVER (ORDER BY yf) + count(*) OVER (PARTITION BY yf) - 1)) "
                    f"/ 2.0 AS r_y FROM rx) "
                    f"SELECT corr(r_x, r_y) FROM rxy",
                )[0]
                spearman = _clamped_corr(sp_row[0])
            if pair_count > 0:
                x_min, x_max = left_axis["min"], left_axis["max"]
                y_min, y_max = right_axis["min"], right_axis["max"]
                x_span = (x_max - x_min) if x_min is not None and x_max is not None else 0.0
                y_span = (y_max - y_min) if y_min is not None and y_max is not None else 0.0
                max_bin = PAIR_GRID_BINS - 1
                xb_expr = (
                    f"LEAST({max_bin}, GREATEST(0, "
                    f"CAST(floor((xf - {x_min!r}) / {x_span!r} * {PAIR_GRID_BINS}) AS INTEGER)))"
                    if x_span > 0 and math.isfinite(x_span)
                    else "0"
                )
                yb_expr = (
                    f"LEAST({max_bin}, GREATEST(0, "
                    f"CAST(floor((yf - {y_min!r}) / {y_span!r} * {PAIR_GRID_BINS}) AS INTEGER)))"
                    if y_span > 0 and math.isfinite(y_span)
                    else "0"
                )
                bin_rows = _execute_rows(
                    connection,
                    source_sql,
                    f"WITH pairs AS (SELECT {lx} AS xf, {ry} AS yf FROM ow) "
                    f"SELECT {xb_expr} AS xb, {yb_expr} AS yb, count(*) FROM pairs "
                    f"WHERE xf IS NOT NULL AND yf IS NOT NULL GROUP BY xb, yb ORDER BY xb, yb",
                )
                cells = [{"x": int(xb), "y": int(yb), "count": int(cnt)} for xb, yb, cnt in bin_rows]
            return {
                "kind": "numericNumeric",
                "x": left_axis,
                "y": right_axis,
                "gridBins": PAIR_GRID_BINS,
                "cells": cells,
                "pairCount": pair_count,
                "pearson": pearson,
                "spearman": spearman,
                "sampled": False,
                "sampleSize": total,
            }

        if left_numeric != right_numeric:
            cat_meta, cat_col, num_meta, num_col = (
                (right, right_col, left, left_col) if left_numeric else (left, left_col, right, right_col)
            )
            cat_expr = _duckdb_cat_expr(_quote_ident(cat_col), types[cat_col])
            num_expr = _duckdb_finite_expr(_quote_ident(num_col))
            totals_row = _execute_rows(
                connection,
                source_sql,
                f"WITH p AS (SELECT {cat_expr} AS c, {num_expr} AS n FROM ow) "
                f"SELECT count(*), count(*) FILTER (WHERE c IS NOT NULL AND n IS NOT NULL), "
                f"min(n) FILTER (WHERE c IS NOT NULL AND n IS NOT NULL), "
                f"max(n) FILTER (WHERE c IS NOT NULL AND n IS NOT NULL) FROM p",
            )[0]
            total = int(totals_row[0])
            relevant = int(totals_row[1])
            missing_count = total - relevant
            group_rows = _execute_rows(
                connection,
                source_sql,
                f"WITH p AS (SELECT {cat_expr} AS c, {num_expr} AS n FROM ow) "
                f"SELECT c, count(*) AS cnt, min(n), quantile_cont(n, 0.25), "
                f"median(n), quantile_cont(n, 0.75), max(n), avg(n) "
                f"FROM p WHERE c IS NOT NULL AND n IS NOT NULL "
                f"GROUP BY c ORDER BY cnt DESC, c ASC LIMIT {MAX_PAIR_CATEGORIES}",
            )
            other_count = max(0, relevant - sum(int(r[1]) for r in group_rows))
            categories = [{"value": bounded_text(str(r[0])), "count": int(r[1])} for r in group_rows]
            groups = [
                {
                    "value": bounded_text(str(r[0])),
                    "count": int(r[1]),
                    "min": float(r[2]),
                    "q1": float(r[3] if r[3] is not None else r[2]),
                    "median": float(r[4] if r[4] is not None else r[2]),
                    "q3": float(r[5] if r[5] is not None else r[2]),
                    "max": float(r[6]),
                    "mean": float(r[7]),
                }
                for r in group_rows
            ]
            return {
                "kind": "categoricalNumeric",
                "category": {
                    "columnId": str(cat_meta["id"]),
                    "column": str(cat_meta["name"]),
                    "categories": categories,
                    "otherCount": other_count,
                    "missingCount": missing_count,
                },
                "numeric": _numeric_axis(num_meta, totals_row[2], totals_row[3], relevant),
                "groups": groups,
                "otherCount": other_count,
                "missingCount": missing_count,
                "sampled": False,
                "sampleSize": total,
            }

        # Categorical-Categorical
        l_expr = _duckdb_cat_expr(_quote_ident(left_col), types[left_col])
        r_expr = _duckdb_cat_expr(_quote_ident(right_col), types[right_col])
        totals_row = _execute_rows(
            connection,
            source_sql,
            f"WITH p AS (SELECT {l_expr} AS l, {r_expr} AS r FROM ow) "
            f"SELECT count(*), count(*) FILTER (WHERE l IS NOT NULL AND r IS NOT NULL) FROM p",
        )[0]
        total = int(totals_row[0])
        relevant = int(totals_row[1])
        missing_count = total - relevant
        left_top_rows = _execute_rows(
            connection,
            source_sql,
            f"WITH p AS (SELECT {l_expr} AS l, {r_expr} AS r FROM ow) "
            f"SELECT l, count(*) AS cnt FROM p WHERE l IS NOT NULL AND r IS NOT NULL "
            f"GROUP BY l ORDER BY cnt DESC, l ASC LIMIT {MAX_PAIR_CATEGORIES}",
        )
        right_top_rows = _execute_rows(
            connection,
            source_sql,
            f"WITH p AS (SELECT {l_expr} AS l, {r_expr} AS r FROM ow) "
            f"SELECT r, count(*) AS cnt FROM p WHERE l IS NOT NULL AND r IS NOT NULL "
            f"GROUP BY r ORDER BY cnt DESC, r ASC LIMIT {MAX_PAIR_CATEGORIES}",
        )
        left_top = [(str(v), int(c)) for v, c in left_top_rows]
        right_top = [(str(v), int(c)) for v, c in right_top_rows]
        left_other = max(0, relevant - sum(c for _, c in left_top))
        right_other = max(0, relevant - sum(c for _, c in right_top))
        cells = []
        covered = 0
        if left_top and right_top:
            left_index = {v: i for i, (v, _) in enumerate(left_top)}
            right_index = {v: i for i, (v, _) in enumerate(right_top)}
            l_in = ", ".join("'" + v.replace("'", "''") + "'" for v in left_index)
            r_in = ", ".join("'" + v.replace("'", "''") + "'" for v in right_index)
            pair_rows = _execute_rows(
                connection,
                source_sql,
                f"WITH p AS (SELECT {l_expr} AS l, {r_expr} AS r FROM ow) "
                f"SELECT l, r, count(*) FROM p WHERE l IN ({l_in}) AND r IN ({r_in}) GROUP BY l, r",
            )
            for lv, rv, cnt in pair_rows:
                c = int(cnt)
                covered += c
                cells.append({"x": left_index[str(lv)], "y": right_index[str(rv)], "count": c})
            cells.sort(key=lambda cell: (cell["x"], cell["y"]))
        return {
            "kind": "categoricalCategorical",
            "x": {
                "columnId": str(left["id"]),
                "column": str(left["name"]),
                "categories": [{"value": bounded_text(v), "count": c} for v, c in left_top],
                "otherCount": left_other,
                "missingCount": missing_count,
            },
            "y": {
                "columnId": str(right["id"]),
                "column": str(right["name"]),
                "categories": [{"value": bounded_text(v), "count": c} for v, c in right_top],
                "otherCount": right_other,
                "missingCount": missing_count,
            },
            "cells": cells,
            "otherCount": max(0, relevant - covered),
            "missingCount": missing_count,
            "sampled": False,
            "sampleSize": total,
        }


def duckdb_data_health_stats(
    engine: Any,
    frame: Any,
    schema: Sequence[Mapping[str, Any]],
    summaries: Sequence[Mapping[str, Any]],
    projection: Sequence[tuple[int, str]],
) -> dict[str, dict[str, Any]]:
    from .duckdb_engine import _execute_rows, _quote_ident, _unordered_rows

    frame = _unordered_rows(engine.normalize(frame))
    visible = engine._visible_columns(frame)
    summary_by_id = {str(s["columnId"]): s for s in summaries}
    schema_by_id = {str(c["id"]): c for c in schema}
    stats: dict[str, dict[str, Any]] = {}

    outlier_selects: list[str] = []
    outlier_specs: list[tuple[str, float, float]] = []
    ws_selects: list[str] = []
    string_columns: list[tuple[str, str]] = []

    for visible_pos, col_id in projection:
        col_meta = schema_by_id.get(col_id)
        summary = summary_by_id.get(col_id)
        if col_meta is None or summary is None:
            continue
        col_name = visible[visible_pos]
        col_type = str(col_meta["type"])
        ident = _quote_ident(col_name)
        if col_type in NUMERIC_COLUMN_TYPES:
            bounds = outlier_bounds(summary)
            if bounds is not None:
                lower, upper = bounds
                num = _duckdb_finite_expr(ident)
                cond = f"({num} < {repr(lower)} OR {num} > {repr(upper)})"
                outlier_specs.append((col_id, lower, upper))
                outlier_selects.append(f"count(*) FILTER (WHERE {cond})")
                outlier_selects.append(f"(list(DISTINCT {num}) FILTER (WHERE {cond}))[1:{MAX_HEALTH_EXAMPLES}]")
        elif col_type == "string":
            string_columns.append((col_id, ident))
            ws_cond = f"({ident} IS NOT NULL AND {ident} != trim({ident}, E' \\t\\r\\n\\v\\f'))"
            ws_selects.append(f"count(*) FILTER (WHERE {ws_cond})")
            ws_selects.append(f"(list(DISTINCT {ident}) FILTER (WHERE {ws_cond}))[1:{MAX_HEALTH_EXAMPLES}]")

    with engine._terminal_connection(frame) as (connection, source_sql):
        combined_selects = outlier_selects + ws_selects
        if combined_selects:
            row = _execute_rows(connection, source_sql, f"SELECT {', '.join(combined_selects)} FROM ow")[0]
            pos = 0
            for col_id, lower, upper in outlier_specs:
                count = int(row[pos] or 0)
                raw_examples = row[pos + 1] or []
                pos += 2
                examples = [format_number(float(v)) for v in raw_examples if v is not None]
                stats.setdefault(col_id, {})["outliers"] = {
                    "count": count,
                    "lower": lower,
                    "upper": upper,
                    "examples": bounded_examples(examples),
                }
            for col_id, _ident in string_columns:
                ws_count = int(row[pos] or 0)
                raw_ws = row[pos + 1] or []
                pos += 2
                if ws_count > 0:
                    stats.setdefault(col_id, {})["whitespace"] = {
                        "count": ws_count,
                        "examples": bounded_examples(
                            [json.dumps(v, ensure_ascii=False) for v in raw_ws if isinstance(v, str)]
                        ),
                    }

        for col_id, ident in string_columns:
            case_rows = _execute_rows(
                connection,
                source_sql,
                f"WITH vc AS (SELECT {ident} AS v, count(*) AS c FROM ow "
                f"WHERE {ident} IS NOT NULL AND {ident} != '' GROUP BY {ident}), "
                f"lk AS (SELECT v, c, lower(v) AS k, count(*) OVER (PARTITION BY lower(v)) AS variants FROM vc) "
                f"SELECT v, c, k FROM lk WHERE variants > 1",
            )
            if case_rows:
                grouped: dict[str, list[tuple[str, int]]] = defaultdict(list)
                affected = 0
                for v, c, k in case_rows:
                    ci = int(c)
                    affected += ci
                    grouped[str(k)].append((str(v), ci))
                examples: list[str] = []
                for variants in grouped.values():
                    variants.sort(key=lambda item: (-item[1], item[0]))
                    examples.extend(v for v, _ in variants)
                stats.setdefault(col_id, {})["caseInconsistency"] = {
                    "count": affected,
                    "examples": bounded_examples(examples),
                }

            date_rows = _execute_rows(
                connection,
                source_sql,
                f"SELECT s, count(*) FROM ("
                f"SELECT trim({ident}, E' \\t\\r\\n\\v\\f') AS s FROM ow WHERE {ident} IS NOT NULL"
                f") WHERE regexp_matches(s, '{_DATE_PREFILTER_REGEX}') GROUP BY s",
            )
            if date_rows:
                date_summary = _summarize_date_counts([(str(s), int(c)) for s, c in date_rows])
                if date_summary is not None:
                    stats.setdefault(col_id, {})["mixedDateFormats"] = date_summary

    return stats


# ---------------------------------------------------------------------------
# Pandas / NumPy native analytics
# ---------------------------------------------------------------------------


def _pandas_to_float_array(series: Any) -> Any:
    import numpy as np
    import pandas as pd

    coerced: Any = pd.to_numeric(series, errors="coerce")
    return coerced.to_numpy(dtype="float64", na_value=np.nan)


def _pandas_to_category_series(series: Any) -> Any:
    import pandas as pd

    if pd.api.types.is_string_dtype(series.dtype) and series.dtype != object:
        return series
    if isinstance(series.dtype, pd.CategoricalDtype):
        return series.astype("string")
    if pd.api.types.is_bool_dtype(series.dtype):
        return series.map({True: "True", False: "False"})
    mask = series.isna()
    values = [None if m else display_text(v) for v, m in zip(series.tolist(), mask.tolist(), strict=True)]
    return pd.Series(values, dtype="object")


def _numpy_pearson(xs: Any, ys: Any) -> float | None:
    import numpy as np

    if len(xs) < 2:
        return None
    dx = xs - np.mean(xs)
    dy = ys - np.mean(ys)
    vx = float(np.dot(dx, dx))
    vy = float(np.dot(dy, dy))
    if vx <= 0 or vy <= 0 or not math.isfinite(vx) or not math.isfinite(vy):
        return None
    denom = math.sqrt(vx * vy)
    if denom <= 0 or not math.isfinite(denom):
        return None
    return _clamped_corr(float(np.dot(dx, dy)) / denom)


def pandas_pair_analysis(
    engine: Any,
    frame: Any,
    left: Mapping[str, Any],
    right: Mapping[str, Any],
) -> dict[str, Any]:
    import numpy as np
    import pandas as pd

    from .pandas_engine import _pandas_scalar_values

    _df, _lp, left_s = engine._analytics_series(frame, int(left["position"]))
    _df, _rp, right_s = engine._analytics_series(frame, int(right["position"]))
    left_s = _pandas_scalar_values(left_s)
    right_s = _pandas_scalar_values(right_s)
    total = min(len(left_s), len(right_s))
    left_numeric = str(left["type"]) in NUMERIC_COLUMN_TYPES
    right_numeric = str(right["type"]) in NUMERIC_COLUMN_TYPES

    if left_numeric and right_numeric:
        x = _pandas_to_float_array(left_s)
        y = _pandas_to_float_array(right_s)
        x_ok = np.isfinite(x)
        y_ok = np.isfinite(y)
        both = x_ok & y_ok
        x_valid = x[x_ok]
        y_valid = y[y_ok]
        left_axis = _numeric_axis(
            left,
            float(x_valid.min()) if len(x_valid) else None,
            float(x_valid.max()) if len(x_valid) else None,
            len(x_valid),
        )
        right_axis = _numeric_axis(
            right,
            float(y_valid.min()) if len(y_valid) else None,
            float(y_valid.max()) if len(y_valid) else None,
            len(y_valid),
        )
        px = x[both]
        py = y[both]
        pair_count = len(px)
        pearson = _numpy_pearson(px, py) if pair_count >= 2 else None
        spearman = (
            _numpy_pearson(
                pd.Series(px).rank(method="average").to_numpy(dtype="float64"),
                pd.Series(py).rank(method="average").to_numpy(dtype="float64"),
            )
            if pair_count >= 2
            else None
        )
        cells: list[dict[str, Any]] = []
        if pair_count > 0:
            x_min, x_max = left_axis["min"], left_axis["max"]
            y_min, y_max = right_axis["min"], right_axis["max"]
            x_span = (x_max - x_min) if x_min is not None and x_max is not None else 0.0
            y_span = (y_max - y_min) if y_min is not None and y_max is not None else 0.0
            if x_span > 0 and math.isfinite(x_span):
                xb = np.clip(np.floor(((px - x_min) / x_span) * PAIR_GRID_BINS).astype(np.int64), 0, PAIR_GRID_BINS - 1)
            else:
                xb = np.zeros(pair_count, dtype=np.int64)
            if y_span > 0 and math.isfinite(y_span):
                yb = np.clip(np.floor(((py - y_min) / y_span) * PAIR_GRID_BINS).astype(np.int64), 0, PAIR_GRID_BINS - 1)
            else:
                yb = np.zeros(pair_count, dtype=np.int64)
            flat = np.bincount(xb * PAIR_GRID_BINS + yb, minlength=PAIR_GRID_BINS * PAIR_GRID_BINS)
            nonzero = np.flatnonzero(flat)
            cells = [
                {"x": int(idx // PAIR_GRID_BINS), "y": int(idx % PAIR_GRID_BINS), "count": int(flat[idx])}
                for idx in nonzero
            ]
        return {
            "kind": "numericNumeric",
            "x": left_axis,
            "y": right_axis,
            "gridBins": PAIR_GRID_BINS,
            "cells": cells,
            "pairCount": pair_count,
            "pearson": pearson,
            "spearman": spearman,
            "sampled": False,
            "sampleSize": total,
        }

    if left_numeric != right_numeric:
        cat_meta, cat_s, num_meta, num_s = (
            (right, right_s, left, left_s) if left_numeric else (left, left_s, right, right_s)
        )
        cats = _pandas_to_category_series(cat_s)
        nums = _pandas_to_float_array(num_s)
        valid = (~cats.isna().to_numpy()) & np.isfinite(nums)
        relevant = int(valid.sum())
        missing_count = total - relevant
        valid_cats = cats.iloc[valid].astype(str)
        valid_nums = nums[valid]
        vc = valid_cats.value_counts(sort=False)
        ordered = sorted(((str(k), int(v)) for k, v in vc.items()), key=lambda item: (-item[1], item[0]))
        top = ordered[:MAX_PAIR_CATEGORIES]
        other_count = max(0, relevant - sum(c for _, c in top))
        top_names = [name for name, _ in top]
        groups: list[dict[str, Any]] = []
        if top_names:
            sub = pd.DataFrame({"c": valid_cats.to_numpy(), "n": valid_nums})
            sub = sub[sub["c"].isin(top_names)]
            grouped = sub.groupby("c", sort=False)["n"]
            for name, count in top:
                arr = grouped.get_group(name).to_numpy(dtype="float64")
                q1, med, q3 = np.quantile(arr, [0.25, 0.5, 0.75])
                groups.append(
                    {
                        "value": bounded_text(name),
                        "count": count,
                        "min": float(arr.min()),
                        "q1": float(q1),
                        "median": float(med),
                        "q3": float(q3),
                        "max": float(arr.max()),
                        "mean": float(arr.mean()),
                    }
                )
        return {
            "kind": "categoricalNumeric",
            "category": {
                "columnId": str(cat_meta["id"]),
                "column": str(cat_meta["name"]),
                "categories": [{"value": bounded_text(v), "count": c} for v, c in top],
                "otherCount": other_count,
                "missingCount": missing_count,
            },
            "numeric": _numeric_axis(
                num_meta,
                float(valid_nums.min()) if relevant else None,
                float(valid_nums.max()) if relevant else None,
                relevant,
            ),
            "groups": groups,
            "otherCount": other_count,
            "missingCount": missing_count,
            "sampled": False,
            "sampleSize": total,
        }

    # Categorical-Categorical
    lc = _pandas_to_category_series(left_s)
    rc = _pandas_to_category_series(right_s)
    valid = (~lc.isna().to_numpy()) & (~rc.isna().to_numpy())
    relevant = int(valid.sum())
    missing_count = total - relevant
    vl = lc.iloc[valid].astype(str)
    vr = rc.iloc[valid].astype(str)
    l_top = sorted(
        ((str(k), int(v)) for k, v in vl.value_counts(sort=False).items()), key=lambda item: (-item[1], item[0])
    )[:MAX_PAIR_CATEGORIES]
    r_top = sorted(
        ((str(k), int(v)) for k, v in vr.value_counts(sort=False).items()), key=lambda item: (-item[1], item[0])
    )[:MAX_PAIR_CATEGORIES]
    l_other = max(0, relevant - sum(c for _, c in l_top))
    r_other = max(0, relevant - sum(c for _, c in r_top))
    cells = []
    covered = 0
    if l_top and r_top:
        l_idx = {v: i for i, (v, _) in enumerate(l_top)}
        r_idx = {v: i for i, (v, _) in enumerate(r_top)}
        sub = pd.DataFrame({"l": vl.to_numpy(), "r": vr.to_numpy()})
        sub = sub[sub["l"].isin(l_idx) & sub["r"].isin(r_idx)]
        grouped_sizes: Any = sub.groupby(["l", "r"], sort=False).size()
        for pair_key, cnt in grouped_sizes.items():
            lv, rv = pair_key
            c = int(cnt)
            covered += c
            cells.append({"x": l_idx[str(lv)], "y": r_idx[str(rv)], "count": c})
        cells.sort(key=lambda cell: (cell["x"], cell["y"]))
    return {
        "kind": "categoricalCategorical",
        "x": {
            "columnId": str(left["id"]),
            "column": str(left["name"]),
            "categories": [{"value": bounded_text(v), "count": c} for v, c in l_top],
            "otherCount": l_other,
            "missingCount": missing_count,
        },
        "y": {
            "columnId": str(right["id"]),
            "column": str(right["name"]),
            "categories": [{"value": bounded_text(v), "count": c} for v, c in r_top],
            "otherCount": r_other,
            "missingCount": missing_count,
        },
        "cells": cells,
        "otherCount": max(0, relevant - covered),
        "missingCount": missing_count,
        "sampled": False,
        "sampleSize": total,
    }


def pandas_data_health_stats(
    engine: Any,
    frame: Any,
    schema: Sequence[Mapping[str, Any]],
    summaries: Sequence[Mapping[str, Any]],
    projection: Sequence[tuple[int, str]],
) -> dict[str, dict[str, Any]]:
    import numpy as np

    from .pandas_engine import _pandas_scalar_values

    summary_by_id = {str(s["columnId"]): s for s in summaries}
    schema_by_id = {str(c["id"]): c for c in schema}
    stats: dict[str, dict[str, Any]] = {}

    for visible_pos, col_id in projection:
        col_meta = schema_by_id.get(col_id)
        summary = summary_by_id.get(col_id)
        if col_meta is None or summary is None:
            continue
        col_type = str(col_meta["type"])
        if col_type not in NUMERIC_COLUMN_TYPES and col_type != "string":
            continue
        _df, _pos, series = engine._analytics_series(frame, visible_pos)
        series = _pandas_scalar_values(series)
        if col_type in NUMERIC_COLUMN_TYPES:
            bounds = outlier_bounds(summary)
            if bounds is None:
                continue
            lower, upper = bounds
            arr = _pandas_to_float_array(series)
            mask = np.isfinite(arr) & ((arr < lower) | (arr > upper))
            count = int(mask.sum())
            examples: list[str] = []
            if count > 0:
                for val in arr[mask]:
                    formatted = format_number(float(val))
                    if formatted not in examples:
                        examples.append(formatted)
                        if len(examples) >= MAX_HEALTH_EXAMPLES:
                            break
            stats.setdefault(col_id, {})["outliers"] = {
                "count": count,
                "lower": lower,
                "upper": upper,
                "examples": bounded_examples(examples),
            }
        elif col_type == "string":
            non_null = series.dropna()
            if non_null.empty:
                continue
            str_vals = non_null.astype("string")
            stripped = str_vals.str.strip()
            ws_mask = str_vals != stripped
            ws_count = int(ws_mask.sum())
            if ws_count > 0:
                ws_examples: list[str] = []
                for val in str_vals[ws_mask]:
                    encoded = json.dumps(str(val), ensure_ascii=False)
                    if encoded not in ws_examples:
                        ws_examples.append(encoded)
                        if len(ws_examples) >= MAX_HEALTH_EXAMPLES:
                            break
                stats.setdefault(col_id, {})["whitespace"] = {
                    "count": ws_count,
                    "examples": bounded_examples(ws_examples),
                }
            # Case inconsistency over distinct non-empty values
            vc = str_vals[str_vals != ""].value_counts(sort=False)
            if not vc.empty:
                case_groups: dict[str, list[tuple[str, int]]] = defaultdict(list)
                for val, cnt in vc.items():
                    text = str(val)
                    case_groups[text.casefold()].append((text, int(cnt)))
                conflicting = [variants for variants in case_groups.values() if len(variants) > 1]
                if conflicting:
                    affected = sum(sum(c for _, c in variants) for variants in conflicting)
                    examples = []
                    for variants in conflicting:
                        variants.sort(key=lambda item: (-item[1], item[0]))
                        examples.extend(v for v, _ in variants)
                    stats.setdefault(col_id, {})["caseInconsistency"] = {
                        "count": affected,
                        "examples": bounded_examples(examples),
                    }
            # Mixed date formats over trimmed strings matching broad date prefilter
            date_mask = stripped.str.contains(_DATE_PREFILTER_REGEX, regex=True, na=False)
            if bool(date_mask.any()):
                date_vc = stripped[date_mask].value_counts(sort=False)
                date_summary = _summarize_date_counts([(str(k), int(v)) for k, v in date_vc.items()])
                if date_summary is not None:
                    stats.setdefault(col_id, {})["mixedDateFormats"] = date_summary

    return stats
