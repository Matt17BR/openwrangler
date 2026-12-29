"""Extracted generated-code helper emitters for _polars_generated_code.py."""

from __future__ import annotations

from ._generated_script import GeneratedScript


def _add_polars_slice_helper(script: GeneratedScript, *, stratified: bool) -> None:
    state = script.helper_state.setdefault("slice_rows", {"stratified": False})
    if stratified:
        state["stratified"] = True
    use_stratified = bool(state["stratified"])
    script.add_import("import math")
    script.add_import("import polars as pl")
    lines = [
        "def slice_rows(frame, count=None, percentage=None, seed=None, stratify_column=None):"
        if use_stratified
        else "def slice_rows(frame, count=None, percentage=None, seed=None):",
        '    """Return a deterministic seeded random sample of rows."""',
        "    schema = frame.collect_schema() if isinstance(frame, pl.LazyFrame) else frame.schema",
        "    size = int(frame.select(pl.len()).collect(engine='streaming').item()) "
        "if isinstance(frame, pl.LazyFrame) else frame.height",
        "    if count is not None:",
        "        target = min(int(count), size)",
        "    else:",
        "        target = min(size, math.ceil(size * percentage / 100))",
        "    if target <= 0:",
        "        return frame.head(0)",
        "    if target >= size:",
        "        return frame",
        "    used = {name.casefold() for name in schema.names()}",
        "    def unique(base):",
        '        """Return a case-insensitively unique temporary column name."""',
        "        candidate = base",
        "        while candidate.casefold() in used:",
        "            candidate += '_'",
        "        used.add(candidate.casefold())",
        "        return candidate",
        "    position = unique('_slice_pos')",
        "    key = unique('_slice_key')",
        "    indexed = frame.with_columns(pl.int_range(pl.len()).alias(position))",
        "    x_expression = (((pl.col(position) + 1 + int(seed)) % 94906249) * 48271) % 94906249",
        "    key_expression = (x_expression * x_expression) % 94906249",
    ]
    if not use_stratified:
        lines.append(
            "    return indexed.with_columns(key_expression.alias(key)).sort([key, position])"
            ".head(target).sort(position).drop([key, position])"
        )
    else:
        lines.extend(
            [
                "    if stratify_column is None:",
                "        return indexed.with_columns(key_expression.alias(key)).sort([key, position])"
                ".head(target).sort(position).drop([key, position])",
                "    quota_name = unique('_slice_quota')",
                "    size_name = unique('_slice_size')",
                "    first_name = unique('_slice_first')",
                "    counts = indexed.group_by(stratify_column, maintain_order=True).agg(",
                "        pl.len().alias(size_name), pl.col(position).min().alias(first_name)",
                "    )",
                "    counts = counts.collect(engine='streaming') if isinstance(counts, pl.LazyFrame) else counts",
                "    sizes = [int(value) for value in counts[size_name].to_list()]",
                "    firsts = [int(value) for value in counts[first_name].to_list()]",
                "    quotas = [0] * len(sizes)",
                "    remainders = [0] * len(sizes)",
                "    assigned = 0",
                "    for group, group_size in enumerate(sizes):",
                "        share = target * group_size",
                "        quotas[group] = share // size",
                "        remainders[group] = share % size",
                "        assigned += quotas[group]",
                "    order = sorted(range(len(sizes)), key=lambda group: (-remainders[group], firsts[group]))",
                "    for group in order[: target - assigned]:",
                "        quotas[group] += 1",
                "    quota_frame = pl.DataFrame({stratify_column: counts[stratify_column], "
                "quota_name: pl.Series(quotas, dtype=pl.Int64)})",
                "    if isinstance(indexed, pl.LazyFrame):",
                "        quota_frame = quota_frame.lazy()",
                "    joined = indexed.join(quota_frame, on=stratify_column, how='left', nulls_equal=True)",
                "    rank_name = unique('_slice_rank')",
                "    sort_name = unique('_slice_sort')",
                "    joined = joined.with_columns(key_expression.alias(key))",
                "    joined = joined.with_columns((pl.col(key) * (size + 1) + pl.col(position)).alias(sort_name))",
                "    joined = joined.with_columns("
                "pl.col(sort_name).rank(method='ordinal').over(stratify_column).alias(rank_name))",
                "    return joined.filter(pl.col(rank_name) <= pl.col(quota_name)).sort(position)"
                ".drop([key, sort_name, rank_name, quota_name, position])",
            ]
        )
    script.helpers["slice_rows"] = lines


def _add_exact_column_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "exact_column",
        [
            "def exact_column(frame, name):",
            '    """Select one literal column name even when it looks like a Polars regex or wildcard."""',
            "    if name != '*' and not (name.startswith('^') and name.endswith('$')):",
            "        return pl.col(name)",
            "    schema = frame if isinstance(frame, pl.Schema) else frame.collect_schema()",
            "    if name not in schema:",
            "        raise pl.exceptions.ColumnNotFoundError(f'Column {name!r} does not exist.')",
            "    escaped = ''.join('\\\\' + ch if ch in '\\\\.^$|?*+()[]{}' else ch for ch in name)",
            "    return pl.col('^' + escaped + '$').alias(name)",
        ],
    )


def _add_exact_columns_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_import("import polars.selectors as cs")
    script.add_helper(
        "exact_columns",
        [
            "def exact_columns(frame, names):",
            '    """Select literal column names even when one looks like a Polars regex or wildcard."""',
            "    if not any(name == '*' or (name.startswith('^') and name.endswith('$')) for name in names):",
            "        return names",
            "    schema = frame if isinstance(frame, pl.Schema) else frame.collect_schema()",
            "    positions = {name: i for i, name in enumerate(schema)}",
            "    for name in names:",
            "        if name not in positions:",
            "            raise pl.exceptions.ColumnNotFoundError(f'Column {name!r} does not exist.')",
            "    return cs.by_index([positions[name] for name in names])",
        ],
    )


def _add_polars_expression_helper(script: GeneratedScript, name: str) -> None:
    script.add_import("import polars as pl")
    if name == "finite_values":
        script.add_helper(
            name,
            [
                "def finite_values(expression):",
                '    """Return finite numeric values, using null for invalid results."""',
                "    return pl.when(expression.is_finite()).then(expression.cast(pl.Float64)).otherwise(",
                "        pl.lit(None, dtype=pl.Float64)",
                "    )",
            ],
        )
    elif name == "numeric_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def numeric_values(expression):",
                '    """Convert an expression column to finite floating-point values with null for missing inputs."""',
                "    return finite_values(expression.cast(pl.Float64))",
            ],
        )
    elif name == "arithmetic_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def arithmetic_values(left, right, operator):",
                '    """Evaluate numeric arithmetic, using null for zero divisors and non-finite results."""',
                '    if operator == "add":',
                "        result = left + right",
                '    elif operator == "subtract":',
                "        result = left - right",
                '    elif operator == "multiply":',
                "        result = left * right",
                '    elif operator == "divide":',
                "        result = left / pl.when(right == 0).then(None).otherwise(right)",
                '    elif operator == "modulo":',
                "        divisor = pl.when(right == 0).then(None).otherwise(right)",
                "        result = left - divisor * (left / divisor).floor()",
                "    else:",
                "        result = left.pow(right)",
                "    return finite_values(result)",
            ],
        )
    elif name == "log_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def log_values(values):",
                '    """Take natural logarithms, using null for non-positive inputs."""',
                "    guarded = pl.when(values > 0).then(values.log()).otherwise(pl.lit(None, dtype=pl.Float64))",
                "    return finite_values(guarded)",
            ],
        )
    elif name == "sqrt_values":
        _add_polars_expression_helper(script, "finite_values")
        script.add_helper(
            name,
            [
                "def sqrt_values(values):",
                '    """Take square roots, using null for negative inputs."""',
                "    guarded = pl.when(values >= 0).then(values.sqrt()).otherwise(pl.lit(None, dtype=pl.Float64))",
                "    return finite_values(guarded)",
            ],
        )
    elif name == "logic_values":
        script.add_helper(
            name,
            [
                "def logic_values(operands, operator):",
                '    """Combine Boolean expressions, treating null conditions as false."""',
                "    values = [operand.fill_null(False).cast(pl.Boolean) for operand in operands]",
                '    if operator == "not":',
                "        return ~values[0]",
                "    result = values[0]",
                "    for value in values[1:]:",
                '        result = result & value if operator == "and" else result | value',
                "    return result",
            ],
        )


def _add_has_missing_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "has_missing",
        [
            "def has_missing(frame, expression):",
            '    """Return whether expression contains any null values."""',
            "    missing = frame.select(expression.is_null().any().alias('has_missing'))",
            "    missing = missing.collect(engine='streaming') if isinstance(missing, pl.LazyFrame) else missing",
            "    return bool(missing.item())",
        ],
    )


def _add_decimal_at_scale_helper(script: GeneratedScript) -> None:
    script.add_import("from decimal import Decimal, InvalidOperation, localcontext")
    script.add_helper(
        "decimal_at_scale",
        [
            "def decimal_at_scale(value, precision, scale):",
            '    """Quantize a Decimal value to match the target column precision and scale."""',
            "    if not value.is_finite():",
            "        raise ValueError('Decimal replacement values must be finite.')",
            "    quantum = Decimal(1).scaleb(-scale)",
            "    with localcontext() as context:",
            "        context.prec = max(80, precision + scale + 4)",
            "        try:",
            "            scaled = value.quantize(quantum)",
            "        except InvalidOperation as error:",
            "            raise ValueError('The replacement value exceeds the Decimal column capacity.') from error",
            "    if scaled != value:",
            (
                "        raise ValueError(f'The replacement value cannot be represented exactly at decimal scale "
                "{scale}.')"
            ),
            "    digits = scaled.as_tuple().digits",
            "    if any(digits) and len(digits) > precision:",
            "        raise ValueError('The replacement value exceeds the Decimal column precision.')",
            "    return scaled",
        ],
    )


def _add_middle_values_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "middle_values",
        [
            "def middle_values(frame, expression):",
            '    """Return the one or two middle sorted non-null values for an exact median."""',
            "    present = frame.select(expression.alias('value')).filter(pl.col('value').is_not_null())",
            "    count_frame = present.select(pl.len().alias('count'))",
            (
                "    count = (count_frame.collect(engine='streaming') if isinstance(count_frame, pl.LazyFrame) "
                "else count_frame).item()"
            ),
            "    if not count:",
            (
                "        raise ValueError('Cannot fill with the median because the selected column has no present "
                "numeric values.')"
            ),
            "    lower_index = (count - 1) // 2",
            "    window = present.sort('value').slice(lower_index, 2 - (count % 2))",
            (
                "    values = (window.collect(engine='streaming') if isinstance(window, pl.LazyFrame) else "
                "window).get_column('value').to_list()"
            ),
            "    return values[0], values[-1]",
        ],
    )


def _add_stable_float_mean_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "stable_float_mean",
        [
            "def stable_float_mean(frame, expression):",
            '    """Compute a float mean safely for large values and infinities."""',
            "    stats_query = frame.select(",
            "        (expression == float('inf')).any().alias('pos_inf'),",
            "        (expression == float('-inf')).any().alias('neg_inf'),",
            "        expression.filter(expression.is_finite()).abs().max().alias('scale'),",
            "    )",
            (
                "    stats = stats_query.collect(engine='streaming') if isinstance(stats_query, pl.LazyFrame) else "
                "stats_query"
            ),
            "    has_pos, has_neg, scale = bool(stats['pos_inf'][0]), bool(stats['neg_inf'][0]), stats['scale'][0]",
            "    if has_pos and has_neg:",
            (
                "        raise ValueError('Cannot fill with the mean because positive and negative infinity make "
                "it undefined.')"
            ),
            "    if has_pos:",
            "        return float('inf')",
            "    if has_neg:",
            "        return float('-inf')",
            "    if scale is None:",
            (
                "        raise ValueError('Cannot fill with the mean because the selected column has no present "
                "numeric values.')"
            ),
            "    scale = float(scale)",
            "    if scale == 0:",
            "        return 0.0",
            "    mean_query = frame.select((expression / pl.lit(scale)).mean().alias('scaled_mean'))",
            (
                "    mean_frame = mean_query.collect(engine='streaming') if isinstance(mean_query, pl.LazyFrame) "
                "else mean_query"
            ),
            "    return max(-1.0, min(1.0, float(mean_frame.item()))) * scale",
        ],
    )


def _add_most_frequent_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    _add_exact_column_helper(script)
    script.add_helper(
        "most_frequent",
        [
            "def most_frequent(frame, column, expression):",
            '    """Return the unique most common non-missing value or stop on ties."""',
            "    reserved = {column}",
            "    def unique(base):",
            '        """Return a temporary column name that does not collide with column."""',
            "        name = base",
            "        while name in reserved:",
            "            name += '_'",
            "        reserved.add(name)",
            "        return name",
            "    cnt_col, max_col, tie_col = unique('fill_count'), unique('fill_max'), unique('fill_ties')",
            (
                "    counts = frame.select(expression.alias(column)).filter(exact_column(frame, "
                "column).is_not_null()).group_by(exact_column(frame, column)).len(name=cnt_col)"
            ),
            (
                "    winners = counts.with_columns(pl.col(cnt_col).max().alias(max_col)).filter(pl.col(cnt_col) == "
                "pl.col(max_col))"
            ),
            "    query = winners.select(exact_column(frame, column).first().alias(column), pl.len().alias(tie_col))",
            "    result = query.collect(engine='streaming') if isinstance(query, pl.LazyFrame) else query",
            "    ties = int(result[tie_col][0])",
            "    if ties == 0:",
            "        raise ValueError('This column has no non-missing values. Choose a specific value.')",
            "    if ties != 1:",
            (
                "        raise ValueError(f'This column has no single most common value: {ties} values are tied. "
                "Choose a specific value.')"
            ),
            "    return result[column][0]",
        ],
    )


def _add_fill_from_columns_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "fill_from_columns",
        [
            "def fill_from_columns(frame, target, fallbacks):",
            '    """Fill missing values in target from compatible fallback columns in order."""',
            "    schema = frame.collect_schema()",
            "    target_dtype = schema[target]",
            "    output_dtype = target_dtype",
            "    if target_dtype.base_type() == pl.Enum and any(schema[fb] != target_dtype for fb in fallbacks):",
            "        probe_remaining = exact_column(schema, target).is_null()",
            "        probe_widening = pl.lit(False)",
            "        for fb in fallbacks:",
            "            cand = exact_column(schema, fb)",
            "            if schema[fb].is_float():",
            "                cand = cand.fill_nan(None)",
            "            avail = cand.is_not_null()",
            "            if schema[fb] != target_dtype:",
            (
                "                probe_widening = probe_widening | (probe_remaining & avail & "
                "cand.cast(target_dtype, strict=False).is_null())"
            ),
            "            probe_remaining = probe_remaining & ~avail",
            "        probe = frame.select(probe_widening.any().alias('widens'))",
            "        if (probe.collect(engine='streaming') if isinstance(probe, pl.LazyFrame) else probe).item():",
            "            output_dtype = pl.String",
            "    target_value = exact_column(schema, target)",
            (
                "    target_missing = target_value.is_null() | target_value.is_nan() if target_dtype.is_float() "
                "else target_value.is_null()"
            ),
            "    remaining = target_missing",
            "    candidates = []",
            "    for fb in fallbacks:",
            "        fb_dtype = schema[fb]",
            "        if target_dtype == pl.Float32 and fb_dtype == pl.Float64:",
            (
                "            raise ValueError(f'Fallback column {fb!r} cannot be represented exactly as Float32. "
                "Convert the target column to Float64 first.')"
            ),
            "        if target_dtype.base_type() in {pl.Decimal, pl.Datetime} and fb_dtype != target_dtype:",
            (
                "            raise ValueError(f'Fallback column {fb!r} has Polars type {fb_dtype}, not "
                "{target_dtype}. Convert the columns to one exact type before filling.')"
            ),
            "        cand = exact_column(schema, fb)",
            "        if fb_dtype.is_float():",
            "            cand = cand.fill_nan(None)",
            "        avail = cand.is_not_null()",
            (
                "        candidates.append(pl.when(remaining & "
                "avail).then(cand).otherwise(None).cast(output_dtype, strict=True))"
            ),
            "        remaining = remaining & ~avail",
            "    fallback_value = pl.coalesce(candidates)",
            (
                "    output_target = target_value.cast(output_dtype, strict=True) if output_dtype != target_dtype "
                "else target_value"
            ),
            (
                "    result = pl.when(target_missing & "
                "fallback_value.is_not_null()).then(fallback_value).otherwise(output_target)"
            ),
            "    return frame.with_columns(result.alias(target))",
        ],
    )


def _add_fill_directional_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "fill_directional",
        [
            "def fill_directional(frame, target, order_rules, direction, max_gap):",
            '    """Fill complete missing runs forward or backward in an explicit row order."""',
            "    schema = frame.collect_schema()",
            "    reserved = set(schema.names())",
            "    def unique(base):",
            '        """Return a temporary column name that does not collide with schema."""',
            "        name = base",
            "        while name in reserved:",
            "            name += '_'",
            "        reserved.add(name)",
            "        return name",
            (
                "    pos_col, miss_col, run_col, gap_col, cand_col = unique('row_pos'), unique('is_miss'), "
                "unique('miss_run'), unique('gap_len'), unique('fill_cand')"
            ),
            "    target_value = exact_column(schema, target)",
            "    is_float = schema[target].is_float()",
            (
                "    target_missing = target_value.is_null() | target_value.is_nan() if is_float else "
                "target_value.is_null()"
            ),
            "    candidate = target_value.fill_nan(None) if is_float else target_value",
            "    order_exprs = [",
            (
                "        exact_column(schema, r['column']).fill_nan(None) if schema[r['column']].is_float() else "
                "exact_column(schema, r['column'])"
            ),
            "        for r in order_rules",
            "    ]",
            "    ordered = frame.with_row_index(pos_col).sort(",
            "        order_exprs,",
            "        descending=[r.get('direction', 'asc') == 'desc' for r in order_rules],",
            "        nulls_last=[r.get('nulls', 'last') == 'last' for r in order_rules],",
            "        maintain_order=True,",
            "    )",
            "    ordered = ordered.with_columns(target_missing.alias(miss_col))",
            (
                "    ordered = ordered.with_columns((pl.col(miss_col) != "
                "pl.col(miss_col).shift(1).fill_null(False)).cum_sum().alias(run_col))"
            ),
            "    ordered = ordered.with_columns(",
            "        pl.when(pl.col(miss_col)).then(pl.len().over(run_col)).otherwise(0).alias(gap_col),",
            (
                "        (candidate.forward_fill() if direction == 'forward' else "
                "candidate.backward_fill()).alias(cand_col),"
            ),
            "    )",
            "    eligible = pl.col(miss_col) & pl.col(cand_col).is_not_null()",
            "    if max_gap is not None:",
            "        eligible = eligible & (pl.col(gap_col) <= max_gap)",
            "    result = pl.when(eligible).then(pl.col(cand_col)).otherwise(target_value)",
            (
                "    return ordered.with_columns(result.alias(target)).sort(pos_col).drop(pos_col, miss_col, "
                "run_col, gap_col, cand_col)"
            ),
        ],
    )


def _add_fill_grouped_statistic_helper(script: GeneratedScript, statistic: str, family: str | None) -> None:
    _add_exact_column_helper(script)
    name = f"fill_grouped_{statistic.lower()}"
    common_prelude = [
        f"def {name}(frame, target, keys):",
        f'    """Fill missing values with the per-group {statistic}."""',
        "    schema = frame.collect_schema()",
        "    target_dtype = schema[target]",
        "    object_cols = [col for col in [target, *keys] if schema[col] == pl.Object]",
        "    if object_cols:",
        (
            "        raise ValueError('Grouped fills require native scalar Polars columns; Object columns are not "
            "supported: ' + ', '.join(object_cols))"
        ),
        "    target_value = exact_column(schema, target)",
        "    if target_dtype.is_float():",
        "        target_value = target_value.fill_nan(None)",
        "    reserved = set(schema.names())",
        "    def unique(base):",
        '        """Return a temporary column name that does not collide with schema."""',
        "        cand = base",
        "        while cand in reserved:",
        "            cand += '_'",
        "        reserved.add(cand)",
        "        return cand",
        "    norm_keys, key_exprs = [], []",
        "    for idx, key in enumerate(keys):",
        "        kname = unique(f'group_key_{idx}')",
        "        kexpr = exact_column(schema, key)",
        "        if schema[key].is_float():",
        "            kexpr = kexpr.fill_nan(None)",
        "        norm_keys.append(kname)",
        "        key_exprs.append(kexpr.alias(kname))",
        "    fill_name = unique('group_fill')",
        "    normalized = frame.with_columns(key_exprs)",
    ]
    if statistic == "mean":
        body = [
            (
                "    pos_col, neg_col, scale_col, scaled_col = unique('pos_inf'), unique('neg_inf'), "
                "unique('scale'), unique('scaled')"
            ),
            "    stats = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "        (target_value == float('inf')).any().alias(pos_col),",
            "        (target_value == float('-inf')).any().alias(neg_col),",
            "        target_value.filter(target_value.is_finite()).abs().max().alias(scale_col),",
            "    )",
            "    annotated = normalized.join(stats, on=norm_keys, how='left', nulls_equal=True, maintain_order='left')",
            "    summary = annotated.group_by(norm_keys, maintain_order=True).agg(",
            "        pl.col(pos_col).first(), pl.col(neg_col).first(), pl.col(scale_col).first(),",
            "        (target_value / pl.col(scale_col)).filter(target_value.is_finite()).mean().alias(scaled_col),",
            "    )",
            "    fill = (",
            "        pl.when(pl.col(pos_col) & pl.col(neg_col)).then(None)",
            "        .when(pl.col(pos_col)).then(float('inf'))",
            "        .when(pl.col(neg_col)).then(float('-inf'))",
            "        .when(pl.col(scale_col).is_null()).then(None)",
            "        .when(pl.col(scale_col) == 0).then(0.0)",
            "        .otherwise(pl.col(scaled_col).clip(-1.0, 1.0) * pl.col(scale_col))",
            "        .cast(target_dtype, strict=True).alias(fill_name)",
            "    )",
            "    summary = summary.select(*norm_keys, fill)",
        ]
    elif statistic == "mostFrequent":
        body = [
            "    cnt_col, max_col, tie_col = unique('cnt'), unique('max_cnt'), unique('ties')",
            (
                "    counts = normalized.filter(target_value.is_not_null()).group_by([*[pl.col(k) for k in "
                "norm_keys], exact_column(schema, target)], maintain_order=True).len(name=cnt_col)"
            ),
            (
                "    winners = counts.with_columns(pl.col(cnt_col).max().over(norm_keys).alias(max_col)).filter("
                "pl.col(cnt_col) == pl.col(max_col))"
            ),
            (
                "    summary = winners.group_by(norm_keys, maintain_order=True).agg(exact_column(schema, "
                "target).first().alias(fill_name), pl.len().alias(tie_col))"
            ),
            (
                "    summary = summary.with_columns(pl.when(pl.col(tie_col) == "
                "1).then(pl.col(fill_name)).otherwise(None).cast(target_dtype, "
                "strict=True).alias(fill_name)).drop(tie_col)"
            ),
        ]
    elif family == "float":
        body = [
            "    lo_col, hi_col = unique('low'), unique('high')",
            "    summary = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "        target_value.quantile(0.5, interpolation='lower').alias(lo_col),",
            "        target_value.quantile(0.5, interpolation='higher').alias(hi_col),",
            "    )",
            "    lo, hi = pl.col(lo_col), pl.col(hi_col)",
            "    same_sign = (lo < 0) == (hi < 0)",
            (
                "    midpoint = pl.when(lo == hi).then(lo).when(lo.is_finite() & hi.is_finite() & "
                "same_sign).then(lo + (hi - lo) / 2.0).otherwise((lo / 2.0) + (hi / "
                "2.0)).fill_nan(None).cast(target_dtype, strict=True).alias(fill_name)"
            ),
            "    summary = summary.select(*norm_keys, midpoint)",
        ]
    else:
        if family in {"decimal", None}:
            script.add_import("from decimal import Decimal, localcontext")
            _add_decimal_at_scale_helper(script)
        body = [
            "    lo_col, hi_col = unique('low'), unique('high')",
            "    if target_dtype.is_float():",
            "        summary = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "            target_value.quantile(0.5, interpolation='lower').alias(lo_col),",
            "            target_value.quantile(0.5, interpolation='higher').alias(hi_col),",
            "        )",
            "        lo, hi = pl.col(lo_col), pl.col(hi_col)",
            "        same_sign = (lo < 0) == (hi < 0)",
            (
                "        midpoint = pl.when(lo == hi).then(lo).when(lo.is_finite() & hi.is_finite() & "
                "same_sign).then(lo + (hi - lo) / 2.0).otherwise((lo / 2.0) + (hi / "
                "2.0)).fill_nan(None).cast(target_dtype, strict=True).alias(fill_name)"
            ),
            "        summary = summary.select(*norm_keys, midpoint)",
            "    else:",
            "        miss_col = unique('has_miss')",
            "        present = target_value.drop_nulls()",
            "        summary = normalized.group_by(norm_keys, maintain_order=True).agg(",
            "            present.sort().slice((present.len() - 1) // 2, 1).first().alias(lo_col),",
            "            present.sort().slice(present.len() // 2, 1).first().alias(hi_col),",
            "            target_value.is_null().any().alias(miss_col),",
            "        )",
            "        def calc(item):",
            '            """Compute one group exact median from its middle pair."""',
            "            if not item[miss_col] or item[lo_col] is None or item[hi_col] is None:",
            "                return None",
            "            lo, hi = item[lo_col], item[hi_col]",
            "            if target_dtype.is_integer():",
            "                total = int(lo) + int(hi)",
            "                if total % 2:",
            (
                "                    raise ValueError('The integer median is fractional. Cast the column to float "
                "or decimal before filling missing values.')"
            ),
            "                return total // 2",
            *(
                [
                    "            if isinstance(target_dtype, pl.Decimal):",
                    "                left, right = Decimal(lo), Decimal(hi)",
                    "                with localcontext() as ctx:",
                    (
                        "                    ctx.prec = max(80, target_dtype.precision + target_dtype.scale + 4, "
                        "len(left.as_tuple().digits) + len(right.as_tuple().digits) + target_dtype.scale + 4)"
                    ),
                    "                    val = (left + right) / Decimal(2)",
                    "                return decimal_at_scale(val, target_dtype.precision, target_dtype.scale)",
                ]
                if family in {"decimal", None}
                else []
            ),
            "            raise ValueError('Grouped median requires an integer or decimal Polars column.')",
            (
                "        fill = pl.struct(lo_col, hi_col, miss_col).map_batches(lambda items: "
                "pl.Series([calc(item) for item in items.struct.unnest().iter_rows(named=True)], "
                "dtype=target_dtype), return_dtype=target_dtype, is_elementwise=True).alias(fill_name)"
            ),
            "        summary = summary.select(*norm_keys, fill)",
        ]
    tail = [
        "    mapping = summary.lazy() if isinstance(frame, pl.LazyFrame) else summary",
        "    joined = normalized.join(mapping, on=norm_keys, how='left', nulls_equal=True, maintain_order='left')",
        "    eligible = target_value.is_null() & pl.col(fill_name).is_not_null()",
        "    result = pl.when(eligible).then(pl.col(fill_name)).otherwise(exact_column(schema, target)).alias(target)",
        "    return joined.with_columns(result).drop(*norm_keys, fill_name)",
    ]
    script.add_helper(name, [*common_prelude, *body, *tail])


def _add_fill_linear_interpolation_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "fill_linear_interpolation",
        [
            "def fill_linear_interpolation(frame, target, coordinate, max_gap):",
            '    """Fill missing float values by linear interpolation along a unique finite coordinate."""',
            "    schema = frame.collect_schema()",
            "    target_dtype, coord_dtype = schema[target], schema[coordinate]",
            "    if not target_dtype.is_float():",
            "        raise ValueError('Linear interpolation requires a floating-point target column.')",
            "    if coord_dtype in {pl.Int128, pl.UInt128}:",
            (
                "        raise ValueError('Linear interpolation does not support 128-bit integer coordinates; "
                "convert the coordinate to a narrower exact type first.')"
            ),
            (
                "    kind = 'integer' if coord_dtype.is_integer() else 'float' if coord_dtype.is_float() else "
                "'decimal' if coord_dtype.base_type() == pl.Decimal else 'date' if coord_dtype == pl.Date else "
                "'datetime' if coord_dtype.base_type() == pl.Datetime else None"
            ),
            "    if kind is None:",
            "        raise ValueError('Linear interpolation coordinates must be numeric, dates, or datetimes.')",
            "    def project(expr, minimum):",
            '        """Project coordinate values relative to minimum into Float64."""',
            "        if kind == 'float':",
            "            return expr.cast(pl.Float64)",
            "        min_expr = minimum if isinstance(minimum, pl.Expr) else pl.lit(minimum, dtype=coord_dtype)",
            "        if kind in {'integer', 'datetime'}:",
            "            return (expr.cast(pl.Int128) - min_expr.cast(pl.Int128)).cast(pl.Float64)",
            "        if kind == 'date':",
            (
                "            return (expr.cast(pl.Int32).cast(pl.Int64) - "
                "min_expr.cast(pl.Date).cast(pl.Int32).cast(pl.Int64)).cast(pl.Float64)"
            ),
            "        ex = pl.Decimal(38, coord_dtype.scale)",
            "        return (expr.cast(ex) - min_expr.cast(ex)).cast(pl.Float64)",
            "    def roundtrip(expr, minimum):",
            '        """Check whether projecting to Float64 preserves exact coordinate offsets."""',
            "        if kind == 'float':",
            "            return pl.lit(True)",
            "        min_expr = minimum if isinstance(minimum, pl.Expr) else pl.lit(minimum, dtype=coord_dtype)",
            "        if kind in {'integer', 'datetime'}:",
            "            diff = expr.cast(pl.Int128) - min_expr.cast(pl.Int128)",
            "            return diff.cast(pl.Float64).cast(pl.Int128) == diff",
            "        if kind == 'date':",
            (
                "            diff = expr.cast(pl.Int32).cast(pl.Int64) - "
                "min_expr.cast(pl.Date).cast(pl.Int32).cast(pl.Int64)"
            ),
            "            return diff.cast(pl.Float64).cast(pl.Int64) == diff",
            "        ex = pl.Decimal(38, coord_dtype.scale)",
            "        diff = expr.cast(ex) - min_expr.cast(ex)",
            "        return diff.cast(pl.Float64).cast(ex) == diff",
            "    src_coord = exact_column(schema, coordinate)",
            (
                "    invalid_coord = src_coord.is_null() | ~src_coord.is_finite() if coord_dtype.is_float() else "
                "src_coord.is_null()"
            ),
            "    reserved = set(schema.names())",
            "    def unique(base):",
            '        """Return a temporary column name that does not collide with schema."""',
            "        cand = base",
            "        while cand in reserved:",
            "            cand += '_'",
            "        reserved.add(cand)",
            "        return cand",
            "    vmin, vcoord = unique('interp_min'), unique('interp_coord')",
            "    vframe = frame.with_columns(src_coord.min().alias(vmin))",
            "    vproj = project(src_coord, pl.col(vmin))",
            "    vrt = roundtrip(src_coord, pl.col(vmin))",
            "    squery = vframe.with_columns(vproj.alias(vcoord)).select(",
            (
                "        pl.len().alias('count'), invalid_coord.sum().alias('invalid'), "
                "src_coord.n_unique().alias('unique'),"
            ),
            "        pl.col(vcoord).n_unique().alias('p_unique'), pl.col(vcoord).is_finite().all().alias('p_finite'),",
            "        vrt.all().alias('p_exact'), pl.col(vmin).first().alias('minimum'),",
            "    )",
            "    try:",
            "        summary = squery.collect(engine='streaming') if isinstance(squery, pl.LazyFrame) else squery",
            "    except Exception as error:",
            (
                "        raise ValueError('Linear interpolation cannot represent the selected coordinate distances "
                "exactly.') from error"
            ),
            "    count = int(summary['count'][0])",
            "    if int(summary['invalid'][0] or 0):",
            (
                "        raise ValueError('Linear interpolation requires every coordinate value to be present and "
                "finite.')"
            ),
            "    if int(summary['unique'][0]) != count:",
            "        raise ValueError('Linear interpolation requires unique coordinate values.')",
            (
                "    if count and (not bool(summary['p_finite'][0]) or not bool(summary['p_exact'][0]) or "
                "int(summary['p_unique'][0]) != count):"
            ),
            (
                "        raise ValueError('Linear interpolation cannot preserve the selected coordinate distances "
                "exactly enough; choose a lower-precision coordinate column.')"
            ),
            "    num_coord = project(src_coord, summary['minimum'][0] if count else None)",
            (
                "    pos, miss, run, gap, coord_col = unique('pos'), unique('miss'), unique('run'), unique('gap'), "
                "unique('coord')"
            ),
            "    lv_col, rv_col, lc_col, rc_col = unique('lv'), unique('rv'), unique('lc'), unique('rc')",
            "    tval = exact_column(schema, target)",
            "    missing = tval.is_null() | tval.is_nan()",
            "    ptarget = pl.when(missing).then(None).otherwise(tval)",
            "    pcoord = pl.when(missing).then(None).otherwise(pl.col(coord_col))",
            "    ordered = (",
            "        frame.with_row_index(pos).sort(exact_column(schema, coordinate), maintain_order=True)",
            "        .with_columns(missing.alias(miss), num_coord.alias(coord_col))",
            "        .with_columns(",
            "            (pl.col(miss) != pl.col(miss).shift(1).fill_null(False)).cum_sum().alias(run),",
            (
                "            ptarget.shift(1).forward_fill().alias(lv_col), "
                "ptarget.shift(-1).backward_fill().alias(rv_col),"
            ),
            "            pcoord.shift(1).forward_fill().alias(lc_col), pcoord.shift(-1).backward_fill().alias(rc_col),",
            "        )",
            "        .with_columns(pl.when(pl.col(miss)).then(pl.len().over(run)).otherwise(0).alias(gap))",
            "    )",
            "    lc, rc, cc = pl.col(lc_col), pl.col(rc_col), pl.col(coord_col)",
            "    span = rc - lc",
            (
                "    weight = pl.when(span.is_finite()).then((cc - lc) / span).otherwise(((cc / 2.0) - (lc / 2.0)) "
                "/ ((rc / 2.0) - (lc / 2.0)))"
            ),
            "    lv, rv = pl.col(lv_col), pl.col(rv_col)",
            "    interp = (",
            "        pl.when((lv == rv) & (lv != 0.0)).then(lv)",
            (
                "        .when((weight == 0.5) & (lv.abs() < 2.2250738585072014e-308) & (rv.abs() < "
                "2.2250738585072014e-308)).then((lv + rv) / 2.0)"
            ),
            "        .otherwise((pl.lit(1.0) - weight) * lv + weight * rv).cast(target_dtype)",
            "    )",
            (
                "    eligible = pl.col(miss) & lv.is_finite() & rv.is_finite() & weight.is_finite() & "
                "weight.is_between(0.0, 1.0, closed='both')"
            ),
            "    if max_gap is not None:",
            "        eligible = eligible & (pl.col(gap) <= max_gap)",
            (
                "    return ordered.with_columns(pl.when(eligible).then(interp).otherwise(tval).alias("
                "target)).sort(pos).drop(pos, miss, run, gap, coord_col, lv_col, rv_col, lc_col, rc_col)"
            ),
        ],
    )


def _add_replace_text_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "replace_matches_text",
        [
            "def replace_matches_text(frame, column, pattern, replacement, whole_cell, row=None):",
            '    """Replace matching text in a text, categorical, or enum column."""',
            "    schema = frame.collect_schema()",
            "    dtype = schema[column]",
            "    value = exact_column(schema, column)",
            "    selected = frame",
            "    if row is not None:",
            (
                "        height = frame.select(pl.len()).collect().item() if isinstance(frame, pl.LazyFrame) else "
                "frame.height"
            ),
            "        if not 0 <= row < height:",
            "            raise ValueError(f'Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.')",
            "        selected = frame.slice(row, 1)",
            "    distinct = selected.select(value.unique().alias('value'))",
            "    distinct = distinct.collect(engine='streaming') if isinstance(distinct, pl.LazyFrame) else distinct",
            "    label = pl.col('value').cast(pl.String) if dtype.base_type() != pl.String else pl.col('value')",
            "    text = pl.col('label')",
            "    if whole_cell:",
            "        new_text = pl.when(text.str.contains(f'^(?:{pattern})$')).then(pl.lit(replacement))",
            "    else:",
            "        grouped = f'(?:{pattern})'",
            (
                "        new_text = pl.when(text.str.contains(grouped)).then(text.str.replace_all(grouped, "
                "replacement.replace('$', '$$')))"
            ),
            (
                "    changes = distinct.with_columns(label.alias('label')).with_columns(new_text.alias("
                "'text')).filter(pl.col('text').is_not_null() & (pl.col('text') != pl.col('label')))"
            ),
            "    if not changes.height:",
            "        return frame",
            (
                "    typed = pl.col('text').cast(dtype, strict=False) if dtype.base_type() == pl.Enum else "
                "pl.col('text').cast(dtype)"
            ),
            "    if dtype.base_type() == pl.Enum:",
            "        refused = changes.filter(typed.is_null())",
            "        if refused.height:",
            (
                "            raise ValueError(f\"Replacing in {column!r} gives {refused.item(0, 'text')!r}, which "
                "isn't one of the column's categories.\")"
            ),
            "    changes = changes.select('value', typed.alias('new'))",
            "    expression = value.replace(changes.get_column('value'), changes.get_column('new'))",
            "    if row is not None:",
            "        expression = pl.when(pl.int_range(pl.len()) == row).then(expression).otherwise(value)",
            "    return frame.with_columns(expression.alias(column))",
        ],
    )


def _add_replace_family_helper(script: GeneratedScript, family: str) -> str:
    _add_exact_column_helper(script)
    name = f"replace_matches_{family}"
    header = [
        f"def {name}(frame, column, pattern, replacement, whole_cell, row=None):",
        f'    """Replace matching display text in a {family} column and parse values back."""',
        "    schema = frame.collect_schema()",
        "    dtype = schema[column]",
        "    value = exact_column(schema, column)",
        "    selected = frame",
        "    if row is not None:",
        "        height = frame.select(pl.len()).collect().item() if isinstance(frame, pl.LazyFrame) else frame.height",
        "        if not 0 <= row < height:",
        "            raise ValueError(f'Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.')",
        "        selected = frame.slice(row, 1)",
        "    distinct = selected.select(value.unique().alias('value'))",
        "    distinct = distinct.collect(engine='streaming') if isinstance(distinct, pl.LazyFrame) else distinct",
        "    original = pl.col('value')",
    ]
    if family == "float":
        label_lines = [
            "    zeros = pl.DataFrame({'value': [0.0, -0.0]}, schema={'value': dtype})",
            "    distinct = pl.concat([distinct.filter(pl.col('value') != 0), zeros])",
            "    label = original.cast(pl.String).str.replace(r'e([+-])(\\d)$', 'e${1}0${2}')",
            "    for z in (4, 5):",
            "        exp = f'e-0{z + 1}'",
            (
                "        label = label.str.replace(rf'^(-?)0\\.0{{{z}}}([1-9])$', '${1}${2}' + "
                "exp).str.replace(rf'^(-?)0\\.0{{{z}}}([1-9])(\\d+)$', '${1}${2}.${3}' + exp)"
            ),
            "    parts = label.str.extract_groups(r'^(-?)(\\d)(?:\\.(\\d+))?e\\+(1[3-5])$')",
            "    digits = parts.struct[1] + parts.struct[2].fill_null('')",
            "    for exp in (13, 14, 15):",
            (
                "        label = pl.when(parts.struct[3] == str(exp)).then(parts.struct[0] + "
                "digits.str.pad_end(exp + 1, '0') + pl.lit('.0')).otherwise(label)"
            ),
            (
                "    label = pl.when(original.is_nan()).then(None).when(original.is_infinite()).then(pl.when("
                "original > 0).then(pl.lit('Infinity')).otherwise(pl.lit('-Infinity'))).otherwise(label)"
            ),
        ]
    elif family == "boolean":
        label_lines = ["    label = pl.when(original).then(pl.lit('True')).when(~original).then(pl.lit('False'))"]
    elif family == "datetime":
        label_lines = [
            "    digits = {'ms': 3, 'us': 6, 'ns': 9}[dtype.time_unit]",
            "    fmt = f'%Y-%m-%dT%H:%M:%S%.{digits}f' + ('%::z' if dtype.time_zone else '')",
            "    label = original.dt.to_string(fmt)",
            "    if dtype.time_zone:",
            "        label = label.str.replace(r'([+-]\\d{2}:\\d{2}):00$', '${1}')",
            "    label = label.str.replace(r'\\.' + '0' * digits, '')",
            "    if digits == 3:",
            "        label = label.str.replace(r'\\.(\\d{3})', '.${1}000')",
            "    elif digits == 9:",
            "        label = label.str.replace(r'\\.(\\d{6})000', '.${1}')",
        ]
    else:
        label_lines = ["    label = original.cast(pl.String)"]

    match_lines = [
        "    text = pl.col('label')",
        "    if whole_cell:",
        "        new_text = pl.when(text.str.contains(f'^(?:{pattern})$')).then(pl.lit(replacement))",
        "    else:",
        "        grouped = f'(?:{pattern})'",
        (
            "        new_text = pl.when(text.str.contains(grouped)).then(text.str.replace_all(grouped, "
            "replacement.replace('$', '$$')))"
        ),
        (
            "    changes = distinct.with_columns(label.alias('label')).with_columns(new_text.alias('text')).filter("
            "pl.col('text').is_not_null() & (pl.col('text') != pl.col('label')))"
        ),
        "    if not changes.height:",
        "        return frame",
        "    text = pl.col('text')",
        "    problems = []",
    ]
    if family == "boolean":
        parse_lines = [
            "    folded = text.str.to_lowercase()",
            "    problems.append((~folded.is_in(['true', 'false']), 'True or False'))",
            "    typed = folded == 'true'",
        ]
    elif family == "integer":
        parse_lines = [
            "    signed = str(dtype).startswith('Int')",
            "    bits = int(str(dtype).lstrip('UInt'))",
            "    low, high = (-(2 ** (bits - 1)), 2 ** (bits - 1) - 1) if signed else (0, 2**bits - 1)",
            "    typed = text.cast(dtype, strict=False)",
            "    problems.append((~text.str.contains(r'^[+-]?[0-9]+$'), 'a whole number'))",
            "    problems.append((typed.is_null(), f'a whole number from {low} to {high}'))",
        ]
    elif family == "float":
        parse_lines = [
            "    typed = text.cast(dtype, strict=False)",
            (
                "    number = r'^(?:[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf("
                "?:inity)?|nan))$'"
            ),
            "    problems.append((~text.str.contains(number), 'a number'))",
            (
                "    problems.append((typed.is_infinite() & ~text.str.to_lowercase().str.contains('inf', "
                "literal=True), 'a number this column can store'))"
            ),
        ]
    elif family == "decimal":
        parse_lines = [
            "    typed = text.cast(dtype, strict=False)",
            (
                "    problems.append((~text.str.contains(r'^[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)$'), 'a decimal "
                "number'))"
            ),
            "    fraction = text.str.extract(r'\\.([0-9]*)$', 1).fill_null('')",
            (
                "    problems.append((fraction.str.slice(dtype.scale).str.contains('[1-9]'), f'a decimal number "
                "with at most {dtype.scale} decimal places'))"
            ),
            "    problems.append((typed.is_null(), f'a decimal number with at most {dtype.precision} digits'))",
        ]
    elif family == "date":
        parse_lines = [
            "    typed = text.str.strptime(pl.Date, '%Y-%m-%d', strict=False)",
            (
                "    problems.append((~text.str.contains(r'^[0-9]{4}-[0-9]{2}-[0-9]{2}$') | typed.is_null(), 'a "
                "date like 2024-01-31'))"
            ),
        ]
    else:  # datetime
        parse_lines = [
            (
                "    parts = text.str.extract_groups(r'^(?P<date>[0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T "
                "](?P<hour>[0-9]{2}):(?P<minute>[0-9]{2})(?::(?P<second>[0-9]{2})(?:\\.(?P<fraction>[0-9]{1,"
                "9}))?)?)?(?P<offset>Z|[+-][0-9]{2}:[0-9]{2})?$')"
            ),
            "    fraction = parts.struct.field('fraction').fill_null('').str.pad_end(9, '0')",
            "    offset = parts.struct.field('offset')",
            (
                "    canonical = pl.concat_str(parts.struct.field('date'), pl.lit('T'), "
                "parts.struct.field('hour').fill_null('00'), pl.lit(':'), "
                "parts.struct.field('minute').fill_null('00'), pl.lit(':'), "
                "parts.struct.field('second').fill_null('00'), pl.lit('.'), fraction)"
            ),
            "    problems.append((parts.struct.field('date').is_null(), 'a date and time like 2024-01-31T09:30:00'))",
            (
                "    problems.append((fraction.str.slice(digits).str.contains('[1-9]'), f'a time with at most "
                "{digits} decimal places'))"
            ),
            "    if dtype.time_zone is None:",
            "        problems.append((offset.is_not_null(), 'a date and time without a UTC offset'))",
            (
                "        typed = canonical.str.strptime(pl.Datetime(dtype.time_unit), '%Y-%m-%dT%H:%M:%S%.9f', "
                "strict=False)"
            ),
            "    else:",
            "        problems.append((offset.is_null(), 'a date and time with a UTC offset such as +00:00'))",
            "        offset = pl.when(offset == 'Z').then(pl.lit('+00:00')).otherwise(offset)",
            (
                "        typed = pl.concat_str(canonical, offset).str.strptime(pl.Datetime(dtype.time_unit, "
                "'UTC'), '%Y-%m-%dT%H:%M:%S%.9f%:z', strict=False).dt.convert_time_zone(dtype.time_zone)"
            ),
            "    problems.append((typed.is_null(), 'a valid date and time'))",
        ]

    apply_lines = [
        "    for problem, expected in problems:",
        "        refused = changes.filter(problem)",
        "        if refused.height:",
        (
            "            raise ValueError(f\"Replacing in {column!r} gives {refused.item(0, 'text')!r}, which isn't "
            '{expected}.")'
        ),
        "    changes = changes.select('value', typed.alias('new'))",
        "    expression = value",
        *(
            [
                "    negative = (pl.lit(1.0, dtype=dtype) / value) < 0",
                "    for zero in changes.filter(pl.col('value') == 0).iter_rows():",
                "        sign = negative if str(zero[0]).startswith('-') else ~negative",
                (
                    "        expression = pl.when((value == 0) & sign).then(pl.lit(zero[1], "
                    "dtype=dtype)).otherwise(expression)"
                ),
                "    changes = changes.filter(pl.col('value') != 0)",
            ]
            if family == "float"
            else []
        ),
        "    if changes.height:",
        "        replaced = value.replace(changes.get_column('value'), changes.get_column('new'))",
        (
            "        expression = replaced if expression is value else pl.when(value == "
            "0).then(expression).otherwise(replaced)"
        ),
        "    if row is not None:",
        "        expression = pl.when(pl.int_range(pl.len()) == row).then(expression).otherwise(value)",
        "    return frame.with_columns(expression.alias(column))",
    ]
    script.add_helper(name, [*header, *label_lines, *match_lines, *parse_lines, *apply_lines])
    return name


def _add_replace_any_helper(script: GeneratedScript) -> None:
    _add_replace_text_helper(script)
    _add_replace_family_helper(script, "integer")
    _add_replace_family_helper(script, "float")
    _add_replace_family_helper(script, "decimal")
    _add_replace_family_helper(script, "boolean")
    _add_replace_family_helper(script, "date")
    _add_replace_family_helper(script, "datetime")
    script.add_helper(
        "replace_matches",
        [
            "def replace_matches(frame, column, pattern, replacement, whole_cell, row=None):",
            '    """Dispatch replace matches to the handler for the column dtype."""',
            "    dtype = frame.collect_schema()[column]",
            "    base = dtype.base_type()",
            "    if base in {pl.String, pl.Categorical, pl.Enum}:",
            "        return replace_text_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if dtype.is_integer():",
            "        return replace_integer_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if dtype.is_float():",
            "        return replace_float_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Decimal:",
            "        return replace_decimal_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Boolean:",
            "        return replace_boolean_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Date:",
            "        return replace_date_matches(frame, column, pattern, replacement, whole_cell, row)",
            "    if base == pl.Datetime:",
            "        return replace_datetime_matches(frame, column, pattern, replacement, whole_cell, row)",
            '    raise ValueError(f"Replace can\'t write text back into {dtype} column {column!r}.")',
        ],
    )


def _add_pivot_longer_helper(script: GeneratedScript) -> None:
    _add_exact_column_helper(script)
    script.add_helper(
        "pivot_longer",
        [
            "def pivot_longer(frame, selected, label_column, value_column):",
            '    """Unpivot selected same-typed columns into label and value columns."""',
            "    schema = frame.collect_schema()",
            "    def output_key(value):",
            '        """Fold a column name for case-insensitive pivot collision checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c "
                "for c in value)"
            ),
            "    outputs = [label_column, value_column]",
            "    output_keys = [output_key(name) for name in outputs]",
            "    existing = {output_key(name): name for name in schema.names()}",
            "    if len(set(output_keys)) != len(output_keys):",
            "        raise ValueError('Pivot-longer output names must differ case-insensitively.')",
            "    if any(key in existing for key in output_keys):",
            "        raise ValueError('Pivot longer would create a duplicate column name.')",
            "    if any(not schema[name].is_(schema[selected[0]]) for name in selected[1:]):",
            "        raise ValueError('Pivot-longer columns must have one exactly compatible Polars dtype.')",
            (
                "    row_count = frame.select(pl.len()).collect(engine='streaming').item() if isinstance(frame, "
                "pl.LazyFrame) else frame.height"
            ),
            f"    if row_count and row_count > {2_147_483_647} // len(selected):",
            f"        raise ValueError('Pivot longer would exceed the portable {2_147_483_647:,}-row limit.')",
            "    unselected = [name for name in schema.names() if name not in set(selected)]",
            "    fragments = [",
            "        frame.select([",
            "            *[exact_column(schema, name) for name in unselected],",
            "            pl.lit(name, dtype=pl.String).alias(label_column),",
            "            exact_column(schema, name).alias(value_column),",
            "        ])",
            "        for name in selected",
            "    ]",
            "    return pl.concat(fragments, how='vertical')",
        ],
    )


def _add_pivot_wider_helper(script: GeneratedScript) -> None:
    _add_exact_columns_helper(script)
    script.add_helper(
        "pivot_wider",
        [
            "def pivot_wider(frame, names_from, values_from, output_values, output_names):",
            '    """Spread values from one column across explicit output columns by key."""',
            "    schema = frame.collect_schema()",
            "    def output_key(value):",
            '        """Fold a column name for case-insensitive pivot collision checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c "
                "for c in value)"
            ),
            "    identifiers = [name for name in schema.names() if name not in {names_from, values_from}]",
            "    keys = [output_key(name) for name in output_names]",
            "    existing = {output_key(name): name for name in identifiers}",
            "    if len(set(keys)) != len(keys) or any(key in existing for key in keys):",
            "        raise ValueError('Pivot wider would create duplicate column names.')",
            "    if schema[names_from].base_type() not in {pl.String, pl.Categorical, pl.Enum}:",
            "        raise ValueError('Pivot-wider namesFrom must be a text, categorical, or enum column.')",
            (
                "    allowed = {pl.String, pl.Categorical, pl.Enum, pl.Boolean, pl.Date, pl.Datetime, pl.Duration, "
                "pl.Binary, pl.Decimal}"
            ),
            "    for identifier in identifiers:",
            "        dtype = schema[identifier]",
            "        if not (dtype.is_integer() or dtype.is_float() or dtype.base_type() in allowed):",
            (
                "            raise ValueError('Pivot wider identifier columns must use the portable group-key "
                "scalar family.')"
            ),
            (
                "    normalized = frame.with_columns([exact_column(schema, name).fill_nan(None).alias(name) for "
                "name in identifiers if schema[name].is_float()])"
            ),
            "    key_expr = exact_column(schema, names_from).cast(pl.String)",
            "    invalid = normalized.filter(key_expr.is_null() | ~key_expr.is_in(output_values)).limit(1)",
            "    invalid = invalid.collect(engine='streaming') if isinstance(invalid, pl.LazyFrame) else invalid",
            "    if invalid.height:",
            (
                "        raise ValueError('Pivot wider namesFrom values must be present and match one declared "
                "typed key.')"
            ),
            (
                "    duplicates = normalized.select(pl.struct(exact_columns(normalized, [*identifiers, "
                "names_from])).is_duplicated().any())"
            ),
            (
                "    duplicates = duplicates.collect(engine='streaming') if isinstance(duplicates, pl.LazyFrame) "
                "else duplicates"
            ),
            "    if duplicates.item():",
            (
                "        raise ValueError('Pivot wider found duplicate identifier-and-key rows; aggregation is not "
                "supported.')"
            ),
            "    expressions = [",
            (
                "        exact_column(schema, values_from).filter(exact_column(schema, names_from).cast(pl.String) "
                "== key_value).first().alias(output_name)"
            ),
            "        for key_value, output_name in zip(output_values, output_names, strict=True)",
            "    ]",
            "    if identifiers:",
            (
                "        return normalized.group_by(exact_columns(normalized, identifiers), "
                "maintain_order=True).agg(expressions)"
            ),
            "    group_name = '_pivot_group'",
            "    while group_name in schema:",
            "        group_name += '_'",
            (
                "    return normalized.group_by(exact_column(schema, names_from).is_not_null().alias(group_name), "
                "maintain_order=True).agg(expressions).drop(group_name)"
            ),
        ],
    )


def _add_polars_join_helper(script: GeneratedScript, join_type: str) -> None:
    used_types: set[str] = getattr(script, "_join_types", set())
    used_types = used_types | {join_type}
    script._join_types = used_types  # type: ignore[attr-defined]
    script.add_import("import polars as pl")
    has_semi = bool(used_types & {"semi", "anti"})
    has_match = bool(used_types - {"semi", "anti"})
    has_coalesce = bool(used_types & {"right", "full"})
    lines = [
        "def join_rows(frame, right, join_type, keys, outputs):",
        '    """Join right onto frame by typed keys with deterministic order and a row-explosion guard."""',
        "    def family(dt):",
        '        """Map a Polars dtype to its join semantic family."""',
        "        if dt.is_integer(): return 'integer'",
        "        if dt.is_float(): return 'float'",
        "        b = dt.base_type()",
        "        if b in (pl.String, pl.Categorical, pl.Enum): return 'string'",
        (
            "        return {pl.Boolean: 'boolean', pl.Date: 'date', pl.Datetime: 'datetime', pl.Decimal: "
            "'decimal', pl.Duration: 'duration', pl.Binary: 'binary', pl.Struct: 'struct', pl.List: 'list', "
            "pl.Array: 'list'}.get(b, 'unknown')"
        ),
        "    def int_type(a, b):",
        '        """Choose one integer dtype that holds both ranges."""',
        "        if a == b: return a",
        (
            "        w = {'Int8': 8, 'Int16': 16, 'Int32': 32, 'Int64': 64, 'Int128': 128, 'UInt8': 8, 'UInt16': "
            "16, 'UInt32': 32, 'UInt64': 64, 'UInt128': 128}"
        ),
        "        ns = (str(a), str(b))",
        "        signed = any(n.startswith('Int') for n in ns)",
        "        bits = max(w.get(n, 64) for n in ns)",
        "        if signed:",
        "            ub = max((w.get(n, 0) for n in ns if n.startswith('UInt')), default=0)",
        "            bits = max(bits, ub + 1 if ub else 0)",
        "            return getattr(pl, 'Int128' if bits > 64 else f'Int{bits}', pl.Int64)",
        "        return getattr(pl, 'UInt128' if bits > 64 else f'UInt{bits}', pl.UInt64)",
        "    left_lazy = isinstance(frame, pl.LazyFrame)",
        "    lf = frame if left_lazy else frame.lazy()",
        "    rf = right if isinstance(right, pl.LazyFrame) else right.lazy()",
        "    ls, rs = lf.collect_schema(), rf.collect_schema()",
        "    lnames = list(ls.names())",
        "    rnames = list(rs.names())",
        "    ltypes, rtypes = {n: family(ls[n]) for n in lnames}, {n: family(rs[n]) for n in rnames}",
        "    kdtypes = []",
        "    for ln, rn in keys:",
        "        if ln not in ltypes or rn not in rtypes or ltypes[ln] != rtypes[rn]:",
        "            raise ValueError(f'Key columns {ln!r} and {rn!r} must exist and have the same type.')",
        "        k = ltypes[ln]",
        (
            "        kdtypes.append(pl.String if k == 'string' else int_type(ls[ln], rs[rn]) if k == 'integer' "
            "else pl.Boolean if k == 'boolean' else pl.Date)"
        ),
        "    rneed = list(dict.fromkeys([rn for _, rn in keys] + [rn for rn, _ in outputs]))",
        "    lpos, rpos = '_join_lpos', '_join_rpos'",
        "    while lpos in ls.names() or lpos in rnames: lpos += '_'",
        "    while rpos in ls.names() or rpos in rnames or rpos == lpos: rpos += '_'",
        "    ltmp = {n: f'_join_l_{i}' for i, n in enumerate(lnames)}",
        "    rtmp = {n: f'_join_r_{i}' for i, n in enumerate(rneed)}",
        "    lks = [f'_join_lk_{i}' for i in range(len(keys))]",
        "    rks = [f'_join_rk_{i}' for i in range(len(keys))]",
        (
            "    lp = lf.with_row_index(lpos).select([pl.col(lpos).cast(pl.Int64), *[pl.col(n).alias(ltmp[n]) "
            "for n in lnames]]).with_columns([pl.col(ltmp[ln]).cast(dt).alias(lk) for (ln, _), dt, lk in "
            "zip(keys, kdtypes, lks)])"
        ),
        (
            "    rp = rf.with_row_index(rpos).select([pl.col(rpos).cast(pl.Int64), *[pl.col(n).alias(rtmp[n]) "
            "for n in rneed]]).with_columns([pl.col(rtmp[rn]).cast(dt).alias(rk) for (_, rn), dt, rk in zip(keys,"
            " kdtypes, rks)])"
        ),
    ]
    if has_semi:
        cond = "if join_type in ('semi', 'anti'):" if has_match else None
        ind = "        " if cond else "    "
        if cond:
            lines.append(f"    {cond}")
        lines.extend(
            [
                (
                    f"{ind}rdist = rp.select([pl.col(rk).alias(lk) for rk, lk in zip(rks, lks)]).unique()"
                    ".filter(pl.all_horizontal([pl.col(lk).is_not_null() for lk in lks]))"
                ),
                *(
                    [f"{ind}res = lp.join(rdist, on=lks, how='semi').sort(lpos)"]
                    if used_types & {"semi", "anti"} == {"semi"}
                    else [
                        f"{ind}present = pl.all_horizontal([pl.col(lk).is_not_null() for lk in lks])",
                        (
                            f"{ind}res = pl.concat([lp.filter(present).join(rdist, on=lks, how='anti'), "
                            "lp.filter(~present)], how='diagonal_relaxed').sort(lpos)"
                        ),
                    ]
                    if used_types & {"semi", "anti"} == {"anti"}
                    else [
                        f"{ind}if join_type == 'semi':",
                        f"{ind}    res = lp.join(rdist, on=lks, how='semi').sort(lpos)",
                        f"{ind}else:",
                        f"{ind}    present = pl.all_horizontal([pl.col(lk).is_not_null() for lk in lks])",
                        (
                            f"{ind}    res = pl.concat([lp.filter(present).join(rdist, on=lks, how='anti'), "
                            "lp.filter(~present)], how='diagonal_relaxed').sort(lpos)"
                        ),
                    ]
                ),
                f"{ind}res = res.select([pl.col(ltmp[n]).alias(n) for n in lnames])",
                f"{ind}return res if left_lazy else res.collect()",
            ]
        )
    if has_match:
        lines.extend(
            [
                "    lrows = int(lf.select(pl.len()).collect().item())",
                "    rrows = int(rf.select(pl.len()).collect().item())",
                (
                    "    lfreq = lp.select(lks).filter(pl.all_horizontal([pl.col(k).is_not_null() for k in lks]))"
                    ".group_by(lks).len().rename({'len': '__lc'})"
                ),
                (
                    "    rfreq = rp.select([pl.col(rk).alias(lk) for rk, lk in zip(rks, lks)])"
                    ".filter(pl.all_horizontal([pl.col(k).is_not_null() for k in lks])).group_by(lks).len()"
                    ".rename({'len': '__rc'})"
                ),
                (
                    "    cm = lfreq.join(rfreq, on=lks, how='inner', nulls_equal=False).select([(pl.col('__lc') "
                    "* pl.col('__rc')).sum().alias('p'), pl.col('__lc').sum().alias('l'), pl.col('__rc').sum()"
                    ".alias('r')]).collect().row(0)"
                ),
                "    pairs, mleft, mright = int(cm[0] or 0), int(cm[1] or 0), int(cm[2] or 0)",
                (
                    "    pred = pairs + ((lrows - mleft) if join_type in ('left', 'full') else 0) + ((rrows - "
                    "mright) if join_type in ('right', 'full') else 0)"
                ),
                "    if pred > 5_000_000:",
                (
                    "        raise ValueError(f'Join would produce {pred:,} rows, exceeding the limit of 5,000,"
                    "000. Filter the inputs or choose a different join type before trying again.')"
                ),
                (
                    "    joined = lp.join(rp, left_on=lks, right_on=rks, how=join_type, nulls_equal=False, "
                    "suffix='_join_suf')"
                ),
                (
                    "    ordered = joined.with_columns(pl.when(pl.col(lpos).is_not_null()).then(pl.col(lpos))"
                    ".otherwise(lrows + pl.col(rpos)).alias('_join_sort_l'), pl.col(rpos).fill_null(-1)"
                    ".alias('_join_sort_r')).sort(['_join_sort_l', '_join_sort_r'])"
                ),
            ]
        )
        if has_coalesce:
            lines.extend(
                [
                    "    kmap = {ln: (rn, dt) for (ln, rn), dt in zip(keys, kdtypes)}",
                    (
                        "    exprs = [pl.coalesce([pl.col(ltmp[n]).cast(kmap[n][1]), pl.col(rtmp[kmap[n][0]])"
                        ".cast(kmap[n][1])]).alias(n) if join_type in ('right', 'full') and n in kmap else "
                        "pl.col(ltmp[n]).alias(n) for n in lnames]"
                    ),
                ]
            )
        else:
            lines.append("    exprs = [pl.col(ltmp[n]).alias(n) for n in lnames]")
        lines.extend(
            [
                "    exprs += [pl.col(rtmp[rn]).alias(out) for rn, out in outputs]",
                "    res = ordered.select(exprs)",
                "    return res if left_lazy else res.collect()",
            ]
        )
    script.helpers["join_rows"] = lines


def _add_polars_append_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "append_rows",
        [
            "def append_rows(left, right):",
            '    """Append rows from right after left with exact names and strict type widening."""',
            "    def family(dt):",
            '        """Map a Polars dtype to its append semantic family."""',
            "        if dt.is_integer(): return 'integer'",
            "        if dt.is_float(): return 'float'",
            "        b = dt.base_type()",
            "        if b in (pl.String, pl.Categorical, pl.Enum): return 'string'",
            (
                "        return {pl.Boolean: 'boolean', pl.Date: 'date', pl.Datetime: 'datetime', pl.Decimal: "
                "'decimal', pl.Duration: 'duration', pl.Binary: 'binary', pl.Struct: 'struct', pl.List: 'list', "
                "pl.Array: 'list'}.get(b, 'unknown')"
            ),
            "    def target_dtype(k, a, b):",
            '        """Choose a common Polars dtype for two compatible columns."""',
            "        if a == b: return a",
            "        if k == 'string': return pl.String",
            "        if k == 'float': return pl.Float64",
            "        if k == 'boolean': return pl.Boolean",
            "        if k == 'date': return pl.Date",
            "        if k != 'integer': return a",
            (
                "        w = {'Int8': 8, 'Int16': 16, 'Int32': 32, 'Int64': 64, 'Int128': 128, 'UInt8': 8, "
                "'UInt16': 16, 'UInt32': 32, 'UInt64': 64, 'UInt128': 128}"
            ),
            "        ns = (str(a), str(b))",
            "        signed = any(n.startswith('Int') for n in ns)",
            "        bits = max(w.get(n, 64) for n in ns)",
            "        if signed:",
            "            ub = max((w.get(n, 0) for n in ns if n.startswith('UInt')), default=0)",
            "            bits = max(bits, ub + 1 if ub else 0)",
            "            return getattr(pl, 'Int128' if bits > 64 else f'Int{bits}', pl.Int64)",
            "        return getattr(pl, 'UInt128' if bits > 64 else f'UInt{bits}', pl.UInt64)",
            "    ls = left.collect_schema() if isinstance(left, pl.LazyFrame) else left.schema",
            "    rs = right.collect_schema() if isinstance(right, pl.LazyFrame) else right.schema",
            "    litems = list(ls.items())",
            "    ritems = list(rs.items())",
            "    lmap = {n: (dt, family(dt)) for n, dt in litems}",
            "    rmap = {n: (dt, family(dt)) for n, dt in ritems}",
            "    lnames = [n for n, _ in litems]",
            "    ordered = [*lnames, *(n for n, _ in ritems if n not in lmap)]",
            "    if (right.height == 0 if isinstance(right, pl.DataFrame) else right.limit(1).collect().height == 0):",
            (
                "        return left.select([*[pl.col(n) for n in lnames], *[pl.lit(None, dtype=rmap[n][0])"
                ".alias(n) for n, _ in ritems if n not in lmap]])"
            ),
            "    lexprs, rexprs = [], []",
            "    for n in ordered:",
            "        le, re = lmap.get(n), rmap.get(n)",
            "        if le and re:",
            "            if le[1] == re[1] and le[1] != 'unknown':",
            "                tgt = target_dtype(le[1], le[0], re[0])",
            "            elif {le[1], re[1]} == {'integer', 'float'}:",
            "                tgt = pl.Float64",
            "            else:",
            "                raise ValueError(f'Can\\'t append column {n!r}: incompatible types {le[1]} and {re[1]}.')",
            "        else:",
            "            tgt = (le or re)[0]",
            (
                "        lexprs.append(pl.lit(None, dtype=tgt).alias(n) if le is None else (pl.col(n) if le[0] "
                "== tgt else pl.col(n).cast(tgt)))"
            ),
            (
                "        rexprs.append(pl.lit(None, dtype=tgt).alias(n) if re is None else (pl.col(n) if re[0] "
                "== tgt else pl.col(n).cast(tgt)))"
            ),
            "    if isinstance(left, pl.LazyFrame):",
            (
                "        return pl.concat([left.select(lexprs), (right if isinstance(right, pl.LazyFrame) else "
                "right.lazy()).select(rexprs)], how='vertical')"
            ),
            (
                "    return pl.concat([left.select(lexprs), (right.collect() if isinstance(right, pl.LazyFrame) "
                "else right).select(rexprs)], how='vertical')"
            ),
        ],
    )


def _add_live_dataframe_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "live_dataframe",
        [
            "def live_dataframe(name):",
            '    """Resolve one live notebook dataframe variable by name."""',
            "    namespace = globals()",
            "    if name in namespace:",
            "        return namespace[name]",
            "    import sys",
            "    main = sys.modules.get('__main__')",
            "    if main is not None and hasattr(main, name):",
            "        return getattr(main, name)",
            "    raise ValueError(f'Live dataframe {name!r} is not available. "
            "Run the cell that defines it, then try again.')",
        ],
    )


def _add_polars_read_table_helper(script: GeneratedScript, file_format: str) -> None:
    if "read_table" in script.helpers:
        return
    script.add_import("import polars as pl")
    if file_format in ("csv", "tsv"):
        sep = "\t" if file_format == "tsv" else ","
        read_body = [
            (
                f"        return pl.scan_csv(path, glob=False, raise_if_empty=False, separator={sep!r}, "
                "encoding='utf8', quote_char='\"', has_header=True).collect()"
            ),
        ]
    elif file_format == "parquet":
        read_body = ["        return pl.scan_parquet(path, glob=False).collect()"]
    else:
        read_body = ["        with open(path, 'rb') as source:", "            return pl.read_ndjson(source)"]
    script.add_helper(
        "read_table",
        [
            "def read_table(path):",
            '    """Read an external table file with Polars."""',
            "    try:",
            *read_body,
            "    except (OSError, pl.exceptions.PolarsError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
        ],
    )


def _add_lookup_helpers(script: GeneratedScript, file_format: str) -> None:
    _add_polars_read_table_helper(script, file_format)
    _add_exact_column_helper(script)
    script.add_helper(
        "lookup_columns",
        [
            "def lookup_columns(frame, lookup, keys, outputs):",
            '    """Append looked-up columns to frame while verifying unique matching keys."""',
            "    schema = frame.collect_schema()",
            "    def family(dtype):",
            '        """Map a Polars dtype to its semantic lookup key family."""',
            "        if dtype.is_integer():",
            "            return 'integer'",
            "        if dtype.is_float():",
            "            return 'float'",
            "        base = dtype.base_type()",
            "        if base in (pl.String, pl.Categorical, pl.Enum):",
            "            return 'string'",
            (
                "        return {pl.Boolean: 'boolean', pl.Date: 'date', pl.Datetime: 'datetime', pl.Decimal: "
                "'decimal', pl.Duration: 'duration', pl.Binary: 'binary', pl.Struct: 'struct', pl.List: 'list', "
                "pl.Array: 'list'}.get(base, 'unknown')"
            ),
            "    def fold(name):",
            '        """Fold ASCII letters and eszett for case-insensitive column collision checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in name)"
            ),
            "    labels = {'string': 'text', 'boolean': 'Boolean'}",
            "    copyable = {'string', 'integer', 'float', 'decimal', 'boolean', 'date', 'datetime', 'duration'}",
            "    for col, _ in keys:",
            "        col_type = family(schema[col])",
            "        if col_type not in ('string', 'integer', 'boolean', 'date'):",
            (
                "            raise ValueError(f'Look up columns can match text, integer, Boolean or date keys, not "
                "{col_type} column {col!r}.')"
            ),
            "    lookup_types = {name: family(dtype) for name, dtype in lookup.schema.items()}",
            "    for name in [k[1] for k in keys] + [o[0] for o in outputs]:",
            "        if name not in lookup_types:",
            "            raise ValueError(f'The lookup file has no column named {name!r}.')",
            "    for col, lookup_col in keys:",
            "        col_type, l_type = family(schema[col]), lookup_types[lookup_col]",
            "        if l_type != col_type:",
            (
                "            raise ValueError(f\"Can't match {col!r} ({labels.get(col_type, col_type)}) with lookup "
                'column {lookup_col!r} ({labels.get(l_type, l_type)}). Key columns must have the same type.")'
            ),
            "    for name, _ in outputs:",
            "        if lookup_types[name] not in copyable:",
            (
                '            raise ValueError(f"Lookup column {name!r} holds {lookup_types[name]} values, which '
                "can't be added.\")"
            ),
            "    folded_existing = {fold(str(n)): str(n) for n in schema.names()}",
            "    for _, new_col in outputs:",
            "        if fold(new_col) in folded_existing:",
            (
                "            raise ValueError(f'Look up columns would add {new_col!r}, but the data already has a "
                "column named {folded_existing[fold(new_col)]!r}.')"
            ),
            "        folded_existing[fold(new_col)] = new_col",
            "    taken = set(schema.names())",
            "    def temp_name(stem):",
            '        """Return a temporary column name that does not collide with schema."""',
            "        name = stem",
            "        while name in taken:",
            "            name += '_'",
            "        taken.add(name)",
            "        return name",
            "    def common_type(left, right):",
            '        """Return the common Polars dtype needed to join two compatible key columns."""',
            "        if family(left) == 'string':",
            "            return pl.String",
            "        if left == right or not (left.is_integer() and right.is_integer()):",
            "            return None",
            "        uint128 = getattr(pl, 'UInt128', None)",
            "        types = {left, right}",
            "        if not (left.is_signed_integer() or right.is_signed_integer()):",
            "            return uint128 if uint128 in types else pl.UInt64",
            "        return pl.Int128 if types & {pl.UInt64, pl.Int128, uint128} else pl.Int64",
            "    left_names, right_names, left_keys, right_keys = [], [], [], []",
            "    for idx, (col, name) in enumerate(keys):",
            "        target = common_type(schema[col], lookup.schema[name])",
            "        lv, rv = exact_column(schema, col), exact_column(lookup.schema, name)",
            "        left_names.append(temp_name(f'lookup_key_{idx}'))",
            "        right_names.append(temp_name(f'lookup_match_{idx}'))",
            "        left_keys.append((lv if target is None else lv.cast(target)).alias(left_names[-1]))",
            "        right_keys.append((rv if target is None else rv.cast(target)).alias(right_names[-1]))",
            "    value_names = [temp_name(f'lookup_value_{idx}') for idx in range(len(outputs))]",
            (
                "    right = lookup.select(right_keys + [exact_column(lookup.schema, name).alias(v) for (name, _), "
                "v in zip(outputs, value_names, strict=True)]).filter(pl.all_horizontal([pl.col(n).is_not_null() "
                "for n in right_names]))"
            ),
            "    repeated = right.select(pl.struct(right_names).is_duplicated()).to_series()",
            "    if repeated.any():",
            "        row = right.row(repeated.arg_true()[0])",
            "        def spell(val):",
            '            """Format one duplicate key value for the lookup error message."""',
            "            if isinstance(val, bool):",
            "                return 'true' if val else 'false'",
            "            if isinstance(val, str):",
            "                return '\"' + val.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"') + '\"'",
            "            return str(val)",
            "        where = ' and '.join(f'{k[1]} = {spell(v)}' for k, v in zip(keys, row[:len(keys)], strict=True))",
            (
                "        raise ValueError(f'The lookup file has more than one row where {where}. Each key must "
                "match at most one row.')"
            ),
            (
                "    joined = frame.with_columns(left_keys).join(right.lazy() if isinstance(frame, pl.LazyFrame) "
                "else right, left_on=left_names, right_on=right_names, how='left', maintain_order='left', "
                "coalesce=True)"
            ),
            (
                "    return joined.drop(left_names).rename({v: new_col for v, (_, new_col) in zip(value_names, "
                "outputs, strict=True)})"
            ),
        ],
    )


def _add_format_duration_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "format_duration",
        [
            "def format_duration(ticks, scale):",
            '    """Format duration ticks as Python timedelta text, adding nanoseconds when needed."""',
            "    days, rem = divmod(ticks, 86_400 * scale)",
            "    secs, frac = divmod(rem, scale)",
            "    mins, sec = divmod(secs, 60)",
            "    hr, mn = divmod(mins, 60)",
            "    text = f'{hr}:{mn:02d}:{sec:02d}'",
            "    if frac:",
            "        digits = 6",
            "        while frac * 10**digits % scale:",
            "            digits += 3",
            "        text += '.' + str(frac * 10**digits // scale).rjust(digits, '0')",
            "    return f\"{days} day{'' if abs(days) == 1 else 's'}, {text}\" if days else text",
        ],
    )


def _add_duration_to_text_helper(script: GeneratedScript) -> None:
    script.add_import("import polars as pl")
    script.add_helper(
        "duration_to_text",
        [
            "def duration_to_text(expr, time_unit):",
            '    """Format a Polars Duration expression as Python timedelta text."""',
            "    scale = {'ms': 1_000, 'us': 1_000_000, 'ns': 1_000_000_000}[time_unit]",
            "    ticks = expr.cast(pl.Int64)",
            "    days = ticks // (86_400 * scale)",
            "    rem = ticks % (86_400 * scale)",
            "    secs = rem // scale",
            "    frac = rem % scale",
            "    pad = lambda value, width: value.cast(pl.String).str.zfill(width)",
            "    if scale == 1_000:",
            "        frac_text = pad(frac * 1_000, 6)",
            "    elif scale == 1_000_000:",
            "        frac_text = pad(frac, 6)",
            "    else:",
            "        frac_text = pl.when(frac % 1_000 == 0).then(pad(frac // 1_000, 6)).otherwise(pad(frac, 9))",
            "    day_text = (",
            "        pl.when(days == 0)",
            "        .then(pl.lit(''))",
            (
                "        .otherwise(pl.format('{} {}, ', days, "
                "pl.when(days.abs() == 1).then(pl.lit('day')).otherwise(pl.lit('days'))))"
            ),
            "    )",
            "    return pl.concat_str(",
            "        day_text,",
            "        (secs // 3_600).cast(pl.String),",
            "        pl.lit(':'),",
            "        pad(secs // 60 % 60, 2),",
            "        pl.lit(':'),",
            "        pad(secs % 60, 2),",
            "        pl.when(frac == 0).then(pl.lit('')).otherwise(pl.lit('.') + frac_text),",
            "    )",
        ],
    )


def _add_one_hot_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    _add_exact_columns_helper(script)
    script.add_helper(
        "one_hot_encode",
        [
            "def one_hot_encode(frame, columns, separator, drop_original, duration_format=None):",
            '    """Create 0/1 indicator columns for each distinct non-null value."""',
            "    eager = frame.collect(engine='streaming') if isinstance(frame, pl.LazyFrame) else frame",
            "    generated = []",
            "    for column in columns:",
            "        series = eager.get_column(column).rename('encoding_value').drop_nulls().unique()",
            "        if duration_format is not None and isinstance(series.dtype, pl.Duration):",
            "            scale = {'ms': 1_000, 'us': 1_000_000, 'ns': 1_000_000_000}[series.dtype.time_unit]",
            "            for ticks in series.cast(pl.Int64).to_list():",
            (
                "                generated.append("
                "(column, int(ticks), f'{column}{separator}{duration_format(int(ticks), scale)}', True))"
            ),
            "        else:",
            "            for value in sorted(series.to_list(), key=str):",
            "                if str(value) and not (isinstance(value, float) and value != value):",
            "                    generated.append((column, value, f'{column}{separator}{value}', False))",
            "    generated.sort(key=lambda item: item[2])",
            "    base = eager.drop(exact_columns(eager, columns)) if drop_original else eager",
            "    names = [name for _, _, name, _ in generated]",
            (
                "    collisions = sorted((set(base.columns) & set(names)) | {name for name, count in "
                "Counter(names).items() if count > 1})"
            ),
            "    if collisions:",
            (
                "        raise ValueError('One-hot encoding would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if not generated:",
            "        if not base.columns:",
            "            raise ValueError('A transformation must leave at least one visible column.')",
            "        return base",
            (
                "    encoded = eager.select([((exact_column(eager, column).cast(pl.Int64) == "
                "pl.lit(value, dtype=pl.Int64)) if is_dur else (exact_column(eager, column) == "
                "pl.lit(value))).fill_null(False).cast(pl.Int8).alias(name) "
                "for column, value, name, is_dur in generated])"
            ),
            "    return base.hstack(encoded) if base.width else encoded",
        ],
    )


def _add_multi_label_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    script.add_import("from inspect import signature")
    _add_exact_columns_helper(script)
    script.add_helper(
        "multi_label_binarize",
        [
            "def multi_label_binarize(frame, column, delimiter, prefix, drop_original):",
            '    """Split delimited labels and create one 0/1 indicator column per distinct label."""',
            "    eager = frame.collect(engine='streaming') if isinstance(frame, pl.LazyFrame) else frame",
            (
                "    explode_options = {'empty_as_null': True} if 'empty_as_null' in "
                "signature(pl.Expr.explode).parameters else {}"
            ),
            (
                "    labels = eager.select(exact_column(eager, "
                "column).cast(pl.String).str.split(delimiter).explode(**explode_options).drop_nulls().unique("
                ")).get_column(column).to_list()"
            ),
            "    labels = sorted(str(label) for label in labels if str(label))",
            "    base = eager.drop(exact_columns(eager, [column])) if drop_original else eager",
            "    names = [prefix + label for label in labels]",
            (
                "    collisions = sorted((set(base.columns) & set(names)) | {name for name, count in "
                "Counter(names).items() if count > 1})"
            ),
            "    if collisions:",
            (
                "        raise ValueError('Multi-label binarization would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if not labels:",
            "        if not base.columns:",
            "            raise ValueError('A transformation must leave at least one visible column.')",
            "        return base",
            (
                "    encoded = eager.select([exact_column(eager, "
                "column).fill_null('').cast(pl.String).str.split(delimiter).list.contains(label).cast("
                "pl.Int8).alias(prefix + label) for label in labels])"
            ),
            "    return base.hstack(encoded) if base.width else encoded",
        ],
    )
