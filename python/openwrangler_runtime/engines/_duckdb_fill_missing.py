from __future__ import annotations

from collections.abc import Mapping, Sequence
from decimal import Decimal
from math import isnan
from typing import TYPE_CHECKING, Any

from ._duckdb_sql_primitives import (
    _case_sensitive_group_value,
    _duckdb_datetime_is_aware,
    _duckdb_decimal_literal,
    _duckdb_decimal_spec,
    _duckdb_interpolation_coordinate_projection,
    _duckdb_runtime_errors,
    _finite_predicate,
    _identifier_list,
    _is_float_type,
    _quote_ident,
    _semantic_type,
    _sql_literal,
    _unique_internal,
    _valid_predicate,
)
from .base import (
    EngineError,
    bound_column_name,
    decimal_at_scale,
    decode_fill_replacement,
    exact_decimal_median,
    exact_integer_median,
    require_datetime_fill_awareness,
)


class _DuckDBFillMissingMixin:
    """Fill-missing transform implementations mixed into DuckDBEngine."""

    if TYPE_CHECKING:

        def _columns(self, frame: Any) -> list[str]: ...
        def _relation(self, frame: Any, query: str) -> Any: ...
        def _assign(self, frame: Any, target: str, expression: str) -> Any: ...
        def _terminal_rows(self, frame: Any, query: str) -> list[tuple[Any, ...]]: ...
        def _terminal_scalar(self, frame: Any, query: str) -> Any: ...
        def _stored_window_step(
            self,
            frame: Any,
            fallback: str,
            inputs: Sequence[str],
            original_name: str,
            stages: str,
            result: str,
            outputs: Sequence[tuple[str, str]],
            keep: str | None = None,
        ) -> Any: ...

    def _fill_missing(self, frame: Any, column: str, replacement: Mapping[str, Any]) -> Any:
        if replacement.get("kind") == "fallbackColumns":
            return self._fill_missing_from_columns(
                frame,
                column,
                [bound_column_name(fallback, "fillMissingValues") for fallback in replacement["columns"]],
            )
        if replacement.get("kind") == "directional":
            order_rules = [
                {
                    **rule,
                    "column": bound_column_name(rule["column"], "fillMissingValues"),
                }
                for rule in replacement["orderBy"]
            ]
            return self._fill_missing_directional(
                frame,
                column,
                order_rules,
                replacement["direction"],
                replacement.get("maxGap"),
            )
        if replacement.get("kind") == "groupedStatistic":
            return self._fill_missing_grouped_statistic(
                frame,
                column,
                [bound_column_name(key, "fillMissingValues") for key in replacement["keys"]],
                replacement["statistic"],
            )
        if replacement.get("kind") == "linearInterpolation":
            return self._fill_missing_linear_interpolation(
                frame,
                column,
                bound_column_name(replacement["coordinate"], "fillMissingValues"),
                replacement.get("maxGap"),
            )
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        raw_type = types[column]
        semantic_type = _semantic_type(raw_type)
        identifier = _quote_ident(column)
        valid = _valid_predicate(identifier, raw_type)
        missing = f"NOT ({valid})"

        if replacement.get("kind") == "mean":
            if semantic_type != "float":
                raise EngineError("Mean fill requires a floating-point column.")
            missing_count = int(self._terminal_scalar(frame, f"SELECT count(*) FILTER (WHERE {missing}) FROM ow"))
            if missing_count == 0:
                return frame
            positive_infinity = "CAST('Infinity' AS DOUBLE)"
            negative_infinity = "CAST('-Infinity' AS DOUBLE)"
            stats = self._terminal_rows(
                frame,
                (
                    f"SELECT count(*) FILTER (WHERE {valid} AND {identifier} = {positive_infinity}), "
                    f"count(*) FILTER (WHERE {valid} AND {identifier} = {negative_infinity}), "
                    f"max(abs({identifier})) FILTER (WHERE {valid} AND isfinite({identifier})) FROM ow"
                ),
            )[0]
            has_positive_infinity = int(stats[0]) > 0
            has_negative_infinity = int(stats[1]) > 0
            if has_positive_infinity and has_negative_infinity:
                raise EngineError("Cannot fill with the mean because positive and negative infinity make it undefined.")
            if has_positive_infinity:
                mean = float("inf")
            elif has_negative_infinity:
                mean = float("-inf")
            else:
                scale = stats[2]
                if scale is None:
                    raise EngineError(
                        "Cannot fill with the mean because the selected column has no present numeric values."
                    )
                scale = float(scale)
                if scale == 0:
                    mean = 0.0
                else:
                    scaled_mean = float(
                        self._terminal_scalar(
                            frame,
                            (
                                f"SELECT avg({identifier} / {_sql_literal(scale)}) "
                                f"FILTER (WHERE {valid} AND isfinite({identifier})) FROM ow"
                            ),
                        )
                    )
                    mean = max(-1.0, min(1.0, scaled_mean)) * scale
            replacement_sql = f"CAST({_sql_literal(mean)} AS {raw_type})"
            expression = f"CASE WHEN {missing} THEN {replacement_sql} ELSE {identifier} END"
            return self._assign(frame, column, expression)

        if replacement.get("kind") == "mostFrequent":
            missing_count = int(self._terminal_scalar(frame, f"SELECT count(*) FILTER (WHERE {missing}) FROM ow"))
            if missing_count == 0:
                return frame
            value_name = _unique_internal(self._columns(frame), "__ow_fill_value")
            count_name = _unique_internal([*self._columns(frame), value_name], "__ow_fill_count")
            winner_name = _unique_internal([*self._columns(frame), value_name, count_name], "__ow_fill_winner")
            ties_name = _unique_internal([*self._columns(frame), value_name, count_name, winner_name], "__ow_fill_ties")
            result = self._terminal_rows(
                frame,
                (
                    f"WITH counts AS (SELECT {identifier} AS {_quote_ident(value_name)}, "
                    f"count(*) AS {_quote_ident(count_name)} FROM ow WHERE {valid} GROUP BY {identifier}), "
                    f"winners AS (SELECT {_quote_ident(value_name)} FROM counts WHERE {_quote_ident(count_name)} = "
                    f"(SELECT max({_quote_ident(count_name)}) FROM counts)) "
                    f"SELECT any_value({_quote_ident(value_name)}) AS {_quote_ident(winner_name)}, "
                    f"count(*) AS {_quote_ident(ties_name)} FROM winners"
                ),
            )
            fill_value, tie_count = result[0]
            tie_count = int(tie_count)
            if tie_count == 0:
                raise EngineError("This column has no non-missing values. Choose a specific value.")
            if tie_count != 1:
                raise EngineError(
                    f"This column has no single most common value: {tie_count} values are tied. "
                    "Choose a specific value."
                )
            literal = _sql_literal(fill_value)
            expression = f"CASE WHEN {missing} THEN CAST({literal} AS {raw_type}) ELSE {identifier} END"
            return self._assign(frame, column, expression)

        if replacement.get("kind") == "median":
            if semantic_type == "float":
                median = self._terminal_scalar(
                    frame,
                    f"SELECT median({identifier}) FILTER (WHERE {valid}) FROM ow",
                )
                if median is None or (isinstance(median, float) and isnan(median)):
                    raise EngineError(
                        "Cannot fill with the median because the selected column has no present numeric values."
                    )
            else:
                count = int(self._terminal_scalar(frame, f"SELECT count(*) FROM ow WHERE {valid}"))
                if count == 0:
                    raise EngineError(
                        "Cannot fill with the median because the selected column has no present numeric values."
                    )
                offset = (count - 1) // 2
                limit = 2 if count % 2 == 0 else 1
                middle = self._terminal_rows(
                    frame,
                    f"SELECT {identifier} FROM ow WHERE {valid} ORDER BY {identifier} LIMIT {limit} OFFSET {offset}",
                )
                if len(middle) != limit:
                    raise EngineError("DuckDB could not retrieve the exact middle values for the median fill.")
                lower, upper = middle[0][0], middle[-1][0]
                if semantic_type == "integer":
                    median = exact_integer_median(lower, upper)
                elif semantic_type == "decimal":
                    precision, scale = _duckdb_decimal_spec(raw_type)
                    median = exact_decimal_median(lower, upper, precision, scale)
                else:
                    raise EngineError(f"Cannot calculate a numeric median for DuckDB type {raw_type}.")
            median_literal = _duckdb_decimal_literal(median) if semantic_type == "decimal" else _sql_literal(median)
            replacement_sql = f"CAST({median_literal} AS {raw_type})"
            expression = f"CASE WHEN {missing} THEN {replacement_sql} ELSE {identifier} END"
            return self._assign(frame, column, expression)

        fill_value = decode_fill_replacement(replacement)
        if semantic_type == "decimal":
            precision, scale = _duckdb_decimal_spec(raw_type)
            fill_value = decimal_at_scale(Decimal(fill_value), precision, scale)
        elif semantic_type == "datetime":
            fill_value = require_datetime_fill_awareness(fill_value, _duckdb_datetime_is_aware(raw_type))
        if semantic_type == "string" and replacement.get("kind") == "string":
            missing_count = int(self._terminal_scalar(frame, f"SELECT count(*) FILTER (WHERE {missing}) FROM ow"))
            if missing_count == 0:
                return frame
        literal = _duckdb_decimal_literal(fill_value) if isinstance(fill_value, Decimal) else _sql_literal(fill_value)
        if semantic_type == "unknown":
            expression = f"CASE WHEN {identifier} IS NULL THEN {literal} ELSE {identifier} END"
        elif semantic_type == "string" and replacement.get("kind") == "string":
            expression = f"CASE WHEN {missing} THEN CAST({literal} AS VARCHAR) ELSE CAST({identifier} AS VARCHAR) END"
        else:
            expression = f"CASE WHEN {missing} THEN CAST({literal} AS {raw_type}) ELSE {identifier} END"
        try:
            return self._assign(frame, column, expression)
        except EngineError as error:
            raise EngineError(
                f"The replacement value is incompatible with the selected DuckDB column: {error}"
            ) from error

    def _fill_missing_from_columns(self, frame: Any, target: str, fallbacks: list[str]) -> Any:
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        target_type = types[target]
        target_semantic = _semantic_type(target_type)
        output_type = target_type

        fallback_types = [types[column] for column in fallbacks]
        if target_semantic == "string" and any(raw_type != target_type for raw_type in fallback_types):
            # Probe only values that can win the ordered chain. Compatible
            # public strings can stay in a closed ENUM/UUID domain, while an
            # unused later fallback must not widen an exact no-op.
            probe_target = _quote_ident(target)
            probe_remaining = f"NOT ({_valid_predicate(probe_target, target_type)})"
            widening_predicates = []
            for fallback, raw_type in zip(fallbacks, fallback_types, strict=True):
                identifier = _quote_ident(fallback)
                valid = _valid_predicate(identifier, raw_type)
                if raw_type != target_type:
                    widening_predicates.append(
                        f"(({probe_remaining}) AND ({valid}) AND try_cast({identifier} AS {target_type}) IS NULL)"
                    )
                probe_remaining = f"({probe_remaining}) AND NOT ({valid})"
            widening = " OR ".join(widening_predicates)
            if widening and bool(self._terminal_scalar(frame, f"SELECT coalesce(bool_or({widening}), FALSE) FROM ow")):
                # VARCHAR is the explicit, lossless DuckDB text widening and
                # is visible in the draft schema before apply.
                output_type = "VARCHAR"
        if target_type.lower() in {"float", "real"} and any(
            raw_type.lower() == "double" for raw_type in fallback_types
        ):
            raise EngineError(
                "A DOUBLE fallback cannot be represented exactly in a FLOAT target. "
                "Convert the target column to DOUBLE first."
            )
        if target_semantic in {"decimal", "datetime"} and any(raw_type != target_type for raw_type in fallback_types):
            raise EngineError(
                f"DuckDB {target_semantic} fallback columns must use the exact target type {target_type}. "
                "Convert the columns to one exact type before filling."
            )

        target_identifier = _quote_ident(target)
        target_missing = f"NOT ({_valid_predicate(target_identifier, target_type)})"
        remaining = target_missing
        fallback_expressions = []
        for fallback, raw_type in zip(fallbacks, fallback_types, strict=True):
            identifier = _quote_ident(fallback)
            valid = _valid_predicate(identifier, raw_type)
            fallback_expressions.append(
                f"CASE WHEN ({remaining}) AND ({valid}) THEN CAST({identifier} AS {output_type}) "
                f"ELSE NULL::{output_type} END"
            )
            remaining = f"({remaining}) AND NOT ({valid})"
        fallback_value = f"coalesce({', '.join(fallback_expressions)})"
        expression = (
            f"CASE WHEN {target_missing} AND ({fallback_value}) IS NOT NULL THEN {fallback_value} "
            f"ELSE CAST({target_identifier} AS {output_type}) END"
        )
        try:
            return self._assign(frame, target, expression)
        except EngineError as error:
            raise EngineError(
                f"A fallback column is incompatible with the selected DuckDB target column: {error}"
            ) from error

    def _fill_missing_directional(
        self,
        frame: Any,
        target: str,
        order_rules: Sequence[Mapping[str, Any]],
        direction: str,
        max_gap: int | None,
    ) -> Any:
        columns = self._columns(frame)
        types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
        target_identifier = _quote_ident(target)
        valid = _valid_predicate(target_identifier, types[target])

        reserved = list(columns)
        original_name = _unique_internal(reserved, "__ow_directional_original")
        reserved.append(original_name)
        calculation_name = _unique_internal(reserved, "__ow_directional_calculation")
        reserved.append(calculation_name)
        previous_name = _unique_internal(reserved, "__ow_directional_previous")
        reserved.append(previous_name)
        next_name = _unique_internal(reserved, "__ow_directional_next")
        reserved.append(next_name)
        total_name = _unique_internal(reserved, "__ow_directional_total")
        reserved.append(total_name)
        candidate_name = _unique_internal(reserved, "__ow_directional_candidate")

        original = _quote_ident(original_name)
        calculation = _quote_ident(calculation_name)
        previous = _quote_ident(previous_name)
        following = _quote_ident(next_name)
        total = _quote_ident(total_name)
        candidate = _quote_ident(candidate_name)
        order_expressions = []
        for rule in order_rules:
            identifier = _quote_ident(rule["column"])
            expression = (
                f"CASE WHEN {_valid_predicate(identifier, types[rule['column']])} THEN {identifier} ELSE NULL END"
                if _is_float_type(types[rule["column"]])
                else identifier
            )
            order_expressions.append(
                f"{expression} {str(rule['direction']).upper()} NULLS {str(rule['nulls']).upper()}"
            )
        order = ", ".join(order_expressions)
        calculation_order = f"{order}, {original}"
        present_value = f"CASE WHEN {valid} THEN {target_identifier} ELSE NULL END"
        if direction == "forward":
            candidate_expression = (
                f"last_value({present_value} IGNORE NULLS) OVER (ORDER BY {calculation} "
                "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)"
            )
        else:
            candidate_expression = (
                f"first_value({present_value} IGNORE NULLS) OVER (ORDER BY {calculation} "
                "ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)"
            )
        gap_size = f"coalesce({following}, {total} + 1) - coalesce({previous}, 0) - 1"
        eligible = f"NOT ({valid}) AND {candidate} IS NOT NULL"
        gap_windows = ""
        if max_gap is not None:
            eligible += f" AND ({gap_size}) <= {int(max_gap)}"
            # A descending running minimum is the following anchor; DuckDB evaluates a frame that
            # reaches the end of a large window far more slowly, and a window over every row just to
            # count them about as slowly as all the others together.
            gap_windows = (
                f"max(CASE WHEN {valid} THEN {calculation} END) OVER (ORDER BY "
                f"{calculation} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {previous}, "
                f"min(CASE WHEN {valid} THEN {calculation} END) OVER (ORDER BY {calculation} DESC "
                f"ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {following}, "
                f"(SELECT count(*) FROM ow) AS {total}, "
            )
        replacement = f"CASE WHEN {eligible} THEN {candidate} ELSE {target_identifier} END"
        temporary_names = [calculation_name, candidate_name]
        if max_gap is not None:
            temporary_names += [previous_name, next_name, total_name]
        stages = (
            f"ordered AS (SELECT *, row_number() OVER (ORDER BY {calculation_order}) AS {calculation} "
            "FROM numbered), "
            f"filled AS (SELECT *, {gap_windows}{candidate_expression} AS {candidate} FROM ordered)"
        )
        return self._restored_order_fill(
            frame,
            target,
            [rule["column"] for rule in order_rules],
            original_name,
            stages,
            replacement,
            temporary_names,
        )

    def _restored_order_fill(
        self,
        frame: Any,
        target: str,
        inputs: Sequence[str],
        original_name: str,
        stages: str,
        replacement: str,
        temporary_names: Sequence[str],
    ) -> Any:
        """Fill ``target`` with window ``stages`` whose last CTE is ``filled``, keeping the input row order."""

        original = _quote_ident(original_name)
        fallback = (
            f"WITH numbered AS (SELECT *, row_number() OVER () AS {original} FROM ow), {stages} "
            f"SELECT * EXCLUDE ({_identifier_list([original_name, *temporary_names])}) REPLACE ("
            f"{replacement} AS {_quote_ident(target)}) FROM filled ORDER BY {original}"
        )
        return self._stored_window_step(
            frame, fallback, [target, *inputs], original_name, stages, "filled", [(target, replacement)]
        )

    def _fill_missing_linear_interpolation(
        self,
        frame: Any,
        target: str,
        coordinate: str,
        max_gap: int | None,
    ) -> Any:
        columns = self._columns(frame)
        types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
        target_type = types[target]
        coordinate_type = types[coordinate]
        if _semantic_type(target_type) != "float":
            raise EngineError("Linear interpolation requires a floating-point target column.")
        if "hugeint" in coordinate_type.lower():
            raise EngineError(
                "Linear interpolation does not support HUGEINT coordinates; "
                "convert the coordinate to a narrower exact type first."
            )
        if _semantic_type(coordinate_type) not in {"integer", "float", "decimal", "date", "datetime"}:
            raise EngineError("Linear interpolation coordinates must be numeric, dates, or datetimes.")
        coordinate_identifier = _quote_ident(coordinate)
        minimum_coordinate = f"min({coordinate_identifier}) OVER ()"
        numeric_coordinate, coordinate_roundtrip = _duckdb_interpolation_coordinate_projection(
            coordinate_identifier,
            coordinate_type,
            minimum_coordinate,
        )
        coordinate_finite = _finite_predicate(coordinate_identifier, coordinate_type)
        validation_name = _unique_internal(columns, "__ow_interpolation_validation_coordinate")
        validation_exact_name = _unique_internal([*columns, validation_name], "__ow_interpolation_validation_exact")
        validation_identifier = _quote_ident(validation_name)
        validation_exact = _quote_ident(validation_exact_name)
        try:
            validation = self._terminal_rows(
                frame,
                (
                    f"WITH projected AS (SELECT *, {numeric_coordinate} AS {validation_identifier}, "
                    f"{coordinate_roundtrip} AS {validation_exact} FROM ow) "
                    "SELECT count(*), "
                    f"count(*) FILTER (WHERE NOT ({coordinate_finite})), "
                    f"count(DISTINCT {coordinate_identifier}), "
                    f"count(DISTINCT {validation_identifier}), "
                    f"coalesce(bool_and(system.main.isfinite({validation_identifier})), TRUE), "
                    f"coalesce(bool_and({validation_exact}), TRUE) FROM projected"
                ),
            )[0]
        except _duckdb_runtime_errors() as error:
            raise EngineError(
                "Linear interpolation cannot represent the selected coordinate distances exactly."
            ) from error
        count = int(validation[0])
        if int(validation[1]):
            raise EngineError("Linear interpolation requires every coordinate value to be present and finite.")
        if int(validation[2]) != count:
            raise EngineError("Linear interpolation requires unique coordinate values.")
        if int(validation[3]) != count or not bool(validation[4]) or not bool(validation[5]):
            raise EngineError(
                "Linear interpolation cannot preserve the selected coordinate distances exactly enough; "
                "choose a lower-precision coordinate column."
            )

        target_identifier = _quote_ident(target)
        target_present = _valid_predicate(target_identifier, target_type)
        target_missing = f"NOT ({target_present})"
        present_target = f"CASE WHEN {target_present} THEN {target_identifier} ELSE NULL END"

        reserved = list(columns)
        temporary_names = []
        for base in (
            "__ow_interpolation_original",
            "__ow_interpolation_calculation",
            "__ow_interpolation_coordinate",
            "__ow_interpolation_previous",
            "__ow_interpolation_next",
            "__ow_interpolation_left_value",
            "__ow_interpolation_right_value",
            "__ow_interpolation_left_coordinate",
            "__ow_interpolation_right_coordinate",
            "__ow_interpolation_weight",
        ):
            name = _unique_internal(reserved, base)
            reserved.append(name)
            temporary_names.append(name)
        (
            original_name,
            calculation_name,
            numeric_name,
            previous_name,
            next_name,
            left_value_name,
            right_value_name,
            left_coordinate_name,
            right_coordinate_name,
            weight_name,
        ) = temporary_names
        original = _quote_ident(original_name)
        calculation = _quote_ident(calculation_name)
        numeric = _quote_ident(numeric_name)
        previous = _quote_ident(previous_name)
        following = _quote_ident(next_name)
        left_value = _quote_ident(left_value_name)
        right_value = _quote_ident(right_value_name)
        left_coordinate = _quote_ident(left_coordinate_name)
        right_coordinate = _quote_ident(right_coordinate_name)
        weight = _quote_ident(weight_name)
        calculation_order = f"{coordinate_identifier} ASC, {original}"
        numeric_coordinate, _coordinate_roundtrip = _duckdb_interpolation_coordinate_projection(
            coordinate_identifier,
            coordinate_type,
            f"min({coordinate_identifier}) OVER ()",
        )
        left_value_expression = (
            f"last_value({present_target} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)"
        )
        right_value_expression = (
            f"first_value({present_target} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)"
        )
        present_coordinate = f"CASE WHEN {target_present} THEN {numeric} ELSE NULL END"
        left_coordinate_expression = (
            f"last_value({present_coordinate} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)"
        )
        right_coordinate_expression = (
            f"first_value({present_coordinate} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)"
        )
        span = f"({right_coordinate} - {left_coordinate})"
        direct_weight = f"(({numeric} - {left_coordinate}) / {span})"
        scaled_weight = (
            f"(({numeric} / 2.0 - {left_coordinate} / 2.0) / ({right_coordinate} / 2.0 - {left_coordinate} / 2.0))"
        )
        weight_expression = f"CASE WHEN system.main.isfinite({span}) THEN {direct_weight} ELSE {scaled_weight} END"
        gap_size = f"{following} - {previous} - 1"
        eligible = (
            f"{target_missing} AND system.main.isfinite({left_value}) AND system.main.isfinite({right_value}) "
            f"AND system.main.isfinite({weight}) AND {weight} BETWEEN 0.0 AND 1.0"
        )
        if max_gap is not None:
            eligible += f" AND {gap_size} <= {int(max_gap)}"
        interpolated = (
            f"CASE WHEN {left_value} = {right_value} AND {left_value} <> 0.0 THEN {left_value} "
            f"WHEN {weight} = 0.5 AND abs({left_value}) < 2.2250738585072014e-308 "
            f"AND abs({right_value}) < 2.2250738585072014e-308 THEN ({left_value} + {right_value}) / 2.0 "
            f"ELSE (1.0 - {weight}) * {left_value} + {weight} * {right_value} END"
        )
        replacement = f"CASE WHEN {eligible} THEN CAST({interpolated} AS {target_type}) ELSE {target_identifier} END"
        temporary_names.remove(original_name)
        stages = (
            f"ordered AS (SELECT *, row_number() OVER (ORDER BY {calculation_order}) AS {calculation}, "
            f"{numeric_coordinate} AS {numeric} FROM numbered), "
            f"context AS (SELECT *, max(CASE WHEN {target_present} THEN {calculation} END) OVER "
            f"(ORDER BY {calculation} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {previous}, "
            f"min(CASE WHEN {target_present} THEN {calculation} END) OVER "
            f"(ORDER BY {calculation} DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {following}, "
            f"{left_value_expression} AS {left_value}, {right_value_expression} AS {right_value}, "
            f"{left_coordinate_expression} AS {left_coordinate}, "
            f"{right_coordinate_expression} AS {right_coordinate} FROM ordered), "
            f"filled AS (SELECT *, {weight_expression} AS {weight} FROM context)"
        )
        return self._restored_order_fill(
            frame, target, [coordinate], original_name, stages, replacement, temporary_names
        )

    def _fill_missing_grouped_statistic(
        self,
        frame: Any,
        target: str,
        keys: list[str],
        statistic: str,
    ) -> Any:
        columns = self._columns(frame)
        types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
        target_type = types[target]
        target_identifier = _quote_ident(target)
        target_valid = _valid_predicate(target_identifier, target_type)
        target_missing = f"NOT ({target_valid})"

        reserved = list(columns)
        original_name = _unique_internal(reserved, "__ow_grouped_original")
        reserved.append(original_name)
        key_names = []
        for index, _key in enumerate(keys):
            name = _unique_internal(reserved, f"__ow_grouped_key_{index}")
            reserved.append(name)
            key_names.append(name)
        fill_name = _unique_internal(reserved, "__ow_grouped_fill")
        reserved.append(fill_name)
        count_name = _unique_internal(reserved, "__ow_grouped_count")
        reserved.append(count_name)
        maximum_name = _unique_internal(reserved, "__ow_grouped_maximum")
        reserved.append(maximum_name)

        original = _quote_ident(original_name)
        normalized_key_expressions = []
        for key, name in zip(keys, key_names, strict=True):
            identifier = _quote_ident(key)
            key_value = _case_sensitive_group_value(identifier, types[key])
            normalized_key_expressions.append(
                f"CASE WHEN {_valid_predicate(identifier, types[key])} THEN {key_value} ELSE NULL END "
                f"AS {_quote_ident(name)}"
            )
        normalized_keys = _identifier_list(key_names)
        partition = normalized_keys
        normalized = (
            f"normalized AS (SELECT *, row_number() OVER () AS {original}, "
            f"{', '.join(normalized_key_expressions)} FROM ow)"
        )

        if statistic == "mostFrequent":
            value_name = _unique_internal(reserved, "__ow_grouped_value")
            reserved.append(value_name)
            token_name = _unique_internal(reserved, "__ow_grouped_token")
            reserved.append(token_name)
            ties_name = _unique_internal(reserved, "__ow_grouped_ties")
            value = _quote_ident(value_name)
            token = _quote_ident(token_name)
            count = _quote_ident(count_name)
            maximum = _quote_ident(maximum_name)
            ties = _quote_ident(ties_name)
            fill = _quote_ident(fill_name)
            grouped_target = _case_sensitive_group_value(target_identifier, target_type)
            summary_ctes = (
                f"counts AS (SELECT {normalized_keys}, {grouped_target} AS {token}, "
                f"any_value({target_identifier}) AS {value}, count(*) AS {count} FROM normalized "
                f"WHERE {target_valid} GROUP BY {normalized_keys}, {grouped_target}), "
                f"ranked AS (SELECT *, max({count}) OVER (PARTITION BY {partition}) AS {maximum} FROM counts), "
                f"summary AS (SELECT {normalized_keys}, count(*) FILTER (WHERE {count} = {maximum}) AS {ties}, "
                f"CASE WHEN {ties} = 1 THEN any_value({value}) FILTER (WHERE {count} = {maximum}) "
                f"ELSE NULL END AS {fill} FROM ranked GROUP BY {normalized_keys})"
            )
        elif statistic == "mean":
            positive_name = _unique_internal(reserved, "__ow_grouped_positive")
            reserved.append(positive_name)
            negative_name = _unique_internal(reserved, "__ow_grouped_negative")
            reserved.append(negative_name)
            scale_name = _unique_internal(reserved, "__ow_grouped_scale")
            reserved.append(scale_name)
            scaled_name = _unique_internal(reserved, "__ow_grouped_scaled")
            positive = _quote_ident(positive_name)
            negative = _quote_ident(negative_name)
            scale = _quote_ident(scale_name)
            scaled = _quote_ident(scaled_name)
            fill = _quote_ident(fill_name)
            summary_ctes = (
                f"annotated AS (SELECT *, count(*) FILTER (WHERE {target_valid} AND {target_identifier} = "
                f"CAST('Infinity' AS DOUBLE)) OVER (PARTITION BY {partition}) AS {positive}, "
                f"count(*) FILTER (WHERE {target_valid} AND {target_identifier} = CAST('-Infinity' AS DOUBLE)) "
                f"OVER (PARTITION BY {partition}) AS {negative}, max(abs({target_identifier})) FILTER "
                f"(WHERE {target_valid} AND isfinite({target_identifier})) OVER (PARTITION BY {partition}) "
                f"AS {scale} FROM normalized), "
                f"scaled_rows AS (SELECT *, avg({target_identifier} / nullif({scale}, 0)) FILTER "
                f"(WHERE {target_valid} AND isfinite({target_identifier})) OVER (PARTITION BY {partition}) "
                f"AS {scaled} FROM annotated), "
                f"summary AS (SELECT DISTINCT {normalized_keys}, CASE WHEN {positive} > 0 AND {negative} > 0 "
                f"THEN NULL WHEN {positive} > 0 THEN CAST('Infinity' AS DOUBLE) WHEN {negative} > 0 THEN "
                f"CAST('-Infinity' AS DOUBLE) WHEN {scale} IS NULL THEN NULL WHEN {scale} = 0 THEN 0.0 "
                f"ELSE greatest(-1.0, least(1.0, {scaled})) * {scale} END AS {fill} FROM scaled_rows)"
            )
        else:
            lower_name = _unique_internal(reserved, "__ow_grouped_lower")
            reserved.append(lower_name)
            upper_name = _unique_internal(reserved, "__ow_grouped_upper")
            reserved.append(upper_name)
            missing_name = _unique_internal(reserved, "__ow_grouped_missing")
            lower = _quote_ident(lower_name)
            upper = _quote_ident(upper_name)
            missing_count = _quote_ident(missing_name)
            fill = _quote_ident(fill_name)
            semantic_type = _semantic_type(target_type)
            lower_aggregate = (
                f"quantile_disc({target_identifier}, 0.5 ORDER BY {target_identifier}) FILTER (WHERE {target_valid})"
            )
            upper_aggregate = (
                f"quantile_disc({target_identifier}, 0.5 ORDER BY {target_identifier} DESC) "
                f"FILTER (WHERE {target_valid})"
            )
            if semantic_type == "integer":
                fill_expression = (
                    f"CAST(({lower} // 2) + ({upper} // 2) + ((({lower} % 2) + ({upper} % 2)) // 2) AS {target_type})"
                )
                invalid = f"{missing_count} > 0 AND ((({lower} % 2) + ({upper} % 2)) % 2) <> 0"
            elif semantic_type == "decimal":
                fill_expression = f"median({target_identifier}) FILTER (WHERE {target_valid})"
                invalid = f"{missing_count} > 0 AND {fill} IS NOT NULL AND ({fill} - {lower}) <> ({upper} - {fill})"
            else:
                raw_median = f"median({target_identifier}) FILTER (WHERE {target_valid})"
                fill_expression = f"CASE WHEN isnan({raw_median}) THEN NULL ELSE {raw_median} END"
                invalid = "FALSE"
            summary_select = (
                f"SELECT {normalized_keys}, count(*) FILTER (WHERE {target_missing}) AS {missing_count}, "
                f"{lower_aggregate} AS {lower}, {upper_aggregate} AS {upper}, {fill_expression} AS {fill} "
                f"FROM normalized GROUP BY {normalized_keys}"
            )
            if invalid == "FALSE":
                summary_ctes = f"summary AS ({summary_select})"
            else:
                label = "integer" if semantic_type == "integer" else "decimal"
                message = (
                    f"A grouped {label} median cannot be represented exactly in the selected column. "
                    "Cast the column to a wider type before filling missing values."
                )
                checked_fill = f"CASE WHEN {invalid} THEN error({_sql_literal(message)}) ELSE {fill} END"
                summary_ctes = (
                    f"raw_summary AS ({summary_select}), summary AS (SELECT {normalized_keys}, "
                    f"{checked_fill} AS {fill} FROM raw_summary)"
                )

        normalized_join = " AND ".join(
            f"n.{_quote_ident(name)} IS NOT DISTINCT FROM s.{_quote_ident(name)}" for name in key_names
        )
        fill = f"s.{_quote_ident(fill_name)}"
        qualified_target = f"n.{target_identifier}"
        qualified_missing = target_missing.replace(target_identifier, qualified_target)
        replacement = (
            f"CASE WHEN {qualified_missing} AND {fill} IS NOT NULL THEN CAST({fill} AS {target_type}) "
            f"ELSE {qualified_target} END"
        )
        query = (
            f"WITH {normalized}, {summary_ctes} SELECT n.* EXCLUDE ({_identifier_list([original_name, *key_names])}) "
            f"REPLACE ({replacement} AS {target_identifier}) FROM normalized n LEFT JOIN summary s ON "
            f"{normalized_join} ORDER BY n.{original}"
        )
        return self._relation(frame, query)
