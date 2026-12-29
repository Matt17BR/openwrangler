"""Extracted generated-code helper emitters for _duckdb_generated_code.py."""

from __future__ import annotations

from ._generated_script import GeneratedScript

_PORTABLE_INTEGER_MAX = 10**38 - 1
_DUCKDB_INT_TYPES = (
    "TINYINT",
    "SMALLINT",
    "INTEGER",
    "BIGINT",
    "HUGEINT",
    "UTINYINT",
    "USMALLINT",
    "UINTEGER",
    "UBIGINT",
    "UHUGEINT",
)


def _add_duckdb_binning_helpers(script: GeneratedScript) -> None:
    if "bin_column_expression" in script.helpers:
        return
    import inspect
    import textwrap

    from . import _binning_helpers, _duckdb_binning_helpers

    script.add_import("import math")
    script.add_import("from decimal import Decimal")
    script.add_import("from fractions import Fraction")
    for module, name in (
        (_binning_helpers, "bin_number"),
        (_binning_helpers, "bin_cut_values"),
        (_duckdb_binning_helpers, "bin_column_expression"),
    ):
        source = inspect.getsource(getattr(module, name))
        script.add_helper(name, textwrap.dedent(source).splitlines())


def _add_custom_code_capture_helpers(script: GeneratedScript) -> None:
    script.add_import("from contextlib import suppress")
    script.add_import("from uuid import uuid4")
    script.add_import("import duckdb")
    script.add_helper(
        "validate_capture",
        [
            "def validate_capture(relation):",
            '    """Validate that Custom Code returned at least one addressable column."""',
            "    names = [str(n) for n in relation.columns]",
            "    if not names: raise ValueError('A transformation must leave at least one visible column.')",
            (
                "    if len({n.casefold() for n in names}) != len(names): raise ValueError('DuckDB cannot safely "
                "address columns whose names differ only by case.')"
            ),
        ],
    )
    script.add_helper(
        "with_registered_relation",
        [
            "def with_registered_relation(conn, relation, action):",
            '    """Temporarily register a DuckDB relation on conn, run action(alias), and unregister."""',
            "    alias = 'ow_capture_' + uuid4().hex",
            "    try: conn.register(alias, relation)",
            "    except duckdb.InvalidInputException as error:",
            "        if 'created by another Connection' in str(error) or 'another database' in str(error):",
            (
                "            raise ValueError('The DuckDB result must use the supplied connection. Return a "
                "relation derived from df.') from error"
            ),
            "        raise",
            "    try: return action(alias)",
            "    finally:",
            "        with suppress(BaseException): conn.unregister(alias)",
        ],
    )
    script.add_helper(
        "materialize_relation",
        [
            "def materialize_relation(conn, relation, query):",
            '    """Evaluate a SQL query over relation on conn and return a materialized relation."""',
            "    def run(alias):",
            '        """Execute query over the registered relation alias."""',
            "        quoted = '\"' + alias.replace('\"', '\"\"') + '\"'",
            "        stripped = query.lstrip()",
            (
                "        sql = (f'WITH ow AS (SELECT * FROM {quoted}), ' + stripped[5:]) if stripped.upper()"
                ".startswith('WITH ') else f'WITH ow AS (SELECT * FROM {quoted}) ' + query"
            ),
            (
                "        return conn.sql(sql).materialize() if hasattr(relation, 'materialize') else "
                "conn.sql('SELECT * FROM (' + sql + ') AS captured WHERE ?::BOOLEAN', params=[True])"
            ),
            "    return with_registered_relation(conn, relation, run)",
        ],
    )


def _add_sql_query_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "run_sql_query",
        [
            "def run_sql_query(conn, frame, query):",
            '    """Run one read-only SQL query over frame exposed as the table df."""',
            "    source = frame.sql_query()",
            '    return conn.sql(f"WITH df AS (\\n{source}\\n) SELECT * FROM (\\n{query}\\n) AS query_result")',
        ],
    )


def _add_validate_result_helper(script: GeneratedScript, *, has_custom_code: bool) -> None:
    if has_custom_code:
        script.add_helper(
            "validate_result",
            [
                "def validate_result(frame):",
                '    """Evaluate frame once so deferred SQL error checks surface immediately."""',
                "    cols = ', '.join('\"' + str(c).replace('\"', '\"\"') + '\"' for c in frame.columns)",
                "    def check(alias):",
                '        """Run a full-relation hash scan over alias."""',
                "        quoted = '\"' + alias.replace('\"', '\"\"') + '\"'",
                (
                    "        connection.sql(f'SELECT system.main.bit_xor(system.main.hash({cols})) FROM "
                    "{quoted}').limit(1).fetchall()"
                ),
                "    with_registered_relation(connection, frame, check)",
            ],
        )
    else:
        script.add_helper(
            "validate_result",
            [
                "def validate_result(frame):",
                '    """Evaluate frame once so deferred SQL error checks surface immediately."""',
                "    cols = ', '.join('\"' + str(c).replace('\"', '\"\"') + '\"' for c in frame.columns)",
                "    frame.aggregate(f'system.main.bit_xor(system.main.hash({cols}))').limit(1).fetchall()",
            ],
        )


def _add_run_query_helper(script: GeneratedScript, *, has_custom_code: bool) -> None:
    script.add_import("from contextlib import suppress")
    script.add_import("from uuid import uuid4")
    prefix = [
        "def run_query(frame, query):",
        '    """Run a SQL query against frame as CTE ow without leaving temporary views behind."""',
        *(
            ["    if captured:", "        return materialize_relation(connection, frame, query)"]
            if has_custom_code
            else []
        ),
        "    stripped = query.lstrip()",
        (
            "    sql = ('WITH ow AS (' + frame.sql_query() + '), ' + stripped[5:]) "
            "if stripped.upper().startswith('WITH ') else ('WITH ow AS (' + frame.sql_query() + ') ' + query)"
        ),
        "    alias = 'ow_' + uuid4().hex",
        "    try:",
        "        return frame.query(alias, sql)",
        "    finally:",
        "        with suppress(BaseException):",
        "            frame.query(alias, 'DROP VIEW IF EXISTS temp.main.\"' + alias + '\"')",
    ]
    script.add_helper("run_query", prefix)


def _add_cast_scalar_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "cast_scalar",
        [
            "def cast_scalar(frame, column, target):",
            '    """Convert a DuckDB column to integer, float, or boolean with portable rules."""',
            "    ident = '\"' + column.replace('\"', '\"\"') + '\"'",
            "    raw = str(frame.types[frame.columns.index(column)]).upper()",
            "    native = {'integer': 'BIGINT', 'float': 'DOUBLE', 'boolean': 'BOOLEAN'}[target]",
            "    if raw in ('VARCHAR', 'UUID') or raw.startswith(('VARCHAR(', 'CHAR', 'ENUM(')):",
            "        ws = \"system.main.concat(' ', system.main.chr(9), system.main.chr(13), system.main.chr(10))\"",
            "        text = f'system.main.trim(CAST({ident} AS VARCHAR), {ws})'",
            "        if target == 'boolean':",
            (
                "            expr = f\"CASE WHEN system.main.regexp_full_match({text}, '[Tt][Rr][Uu][Ee]') THEN "
                "true WHEN system.main.regexp_full_match({text}, '[Ff][Aa][Ll][Ss][Ee]') THEN false END\""
            ),
            "        else:",
            (
                "            pat = '[+-]?[0-9]+' if target == 'integer' else "
                "r'[+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?'"
            ),
            (
                "            parsed = f\"try_cast(CASE WHEN system.main.regexp_full_match({text}, '{pat}') THEN "
                '{text} END AS {native})"'
            ),
            (
                "            expr = parsed if target == 'integer' else f'CASE WHEN system.main.isfinite({parsed}) "
                "THEN {parsed} END'"
            ),
            "    elif raw == 'BOOLEAN':",
            "        expr = f'CAST({ident} AS {native})'",
            (
                f"    elif raw in {_DUCKDB_INT_TYPES!r} or raw in ('FLOAT', 'DOUBLE', 'REAL') "
                "or raw.startswith('DECIMAL'):"
            ),
            "        if target == 'boolean':",
            (
                "            expr = f'CASE WHEN system.main.isnan({ident}) THEN NULL ELSE {ident} <> 0 END' if raw "
                "in ('FLOAT', 'DOUBLE', 'REAL') else f'{ident} <> 0'"
            ),
            f"        elif target == 'integer' and raw not in {_DUCKDB_INT_TYPES!r}:",
            "            expr = f'try_cast(system.main.trunc({ident}) AS BIGINT)'",
            "        else:",
            "            expr = f'try_cast({ident} AS {native})'",
            "    else:",
            "        raise ValueError('Convert type cannot turn values of this column type into the selected type.')",
            "    return frame.set_alias('ow').project(f'* REPLACE ({expr} AS {ident})')",
        ],
    )


def _add_round_exact_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_helper(
        "round_exact",
        [
            "def round_exact(value, raw_type, decimals):",
            '    """Build an exact half-even rounding SQL expression for integer or decimal columns."""',
            (
                "    int_types = [(p + n, b, u) for u, p in ((False, ''), (True, 'U')) for n, b in (('TINYINT', "
                "8), ('SMALLINT', 16), ('INTEGER', 32), ('BIGINT', 64), ('HUGEINT', 128))]"
            ),
            "    upper = raw_type.upper()",
            "    integer = next((item for item in int_types if item[0] == upper), None)",
            "    if integer is not None:",
            "        if decimals >= 0:",
            "            return value",
            "        if decimals <= -40:",
            "            return f'{value} * 0::{upper}'",
            "        _, bits, unsigned = integer",
            "        low = round(0 if unsigned else -(2 ** (bits - 1)), decimals)",
            "        high = round(2**bits - 1 if unsigned else 2 ** (bits - 1) - 1, decimals)",
            "        target = upper",
            "        for name, width, cand_u in int_types:",
            "            if cand_u != unsigned or width < bits:",
            "                continue",
            "            lo = 0 if unsigned else -(2 ** (width - 1))",
            "            hi = 2**width - 1 if unsigned else 2 ** (width - 1) - 1",
            "            if low >= lo and high <= hi:",
            "                target = name",
            "                break",
            "        precision, scale = 39, 0",
            "    else:",
            "        match = re.fullmatch(r'DECIMAL\\((\\d+),\\s*(\\d+)\\)', upper)",
            "        if match is None:",
            "            return None",
            "        precision, scale = map(int, match.groups())",
            "        if decimals >= scale:",
            "            return value",
            "        target = f'DECIMAL(38,{max(decimals, 0)})'",
            "    if decimals < -(precision - scale):",
            "        return f'CASE WHEN {value} IS NULL THEN NULL::{target} ELSE 0::{target} END'",
            "    places = scale - decimals",
            "    digits = f\"replace(ltrim(CAST({value} AS VARCHAR), '-'), '.', '')\"",
            (
                '    quotient = f"CAST(coalesce(nullif(left({digits}, greatest(length({digits}) - {places}, 0)), '
                "''), '0') AS BIGNUM)\""
            ),
            "    remainder = f\"lpad(right({digits}, {places}), {places}, '0')\"",
            "    half = '5' + '0' * (places - 1)",
            "    parity = f'CAST(right(CAST({quotient} AS VARCHAR), 1) AS INTEGER) % 2'",
            "    up = f\"({remainder} > '{half}' OR ({remainder} = '{half}' AND {parity} = 1))\"",
            (
                "    coeff = f\"(CAST(({quotient} + CAST({up} AS INTEGER)) AS VARCHAR) || repeat('0', "
                '{max(-decimals, 0)}))"'
            ),
            "    if decimals > 0:",
            "        padded = f\"lpad({coeff}, CAST(greatest(length({coeff}), {decimals + 1}) AS INTEGER), '0')\"",
            (
                "        coeff = f\"(left({padded}, length({padded}) - {decimals}) || '.' || right({padded}, "
                '{decimals}))"'
            ),
            "    res = f\"CAST((CASE WHEN {value} < 0 THEN '-' ELSE '' END) || {coeff} AS {target})\"",
            "    if target == 'UHUGEINT':",
            (
                '        return f"CASE WHEN {value} IS NULL THEN NULL::{target} WHEN CAST({coeff} AS BIGNUM) > '
                "CAST('{2**128 - 1}' AS BIGNUM) THEN error('Round result exceeds DuckDB UHUGEINT capacity.') ELSE "
                '{res} END"'
            ),
            "    return res",
        ],
    )


def _add_slice_rows_helper(script: GeneratedScript, *, stratified: bool) -> None:
    state = script.helper_state.setdefault("slice_rows", {"stratified": False})
    if stratified:
        state["stratified"] = True
    use_stratified = bool(state["stratified"])
    script.add_import("import math")
    lines = [
        "def slice_rows(frame, count=None, percentage=None, seed=None, stratify_column=None):"
        if use_stratified
        else "def slice_rows(frame, count=None, percentage=None, seed=None):",
        '    """Return a deterministic seeded random sample of rows."""',
        "    used = {name.casefold() for name in frame.columns}",
        "    def unique(base):",
        '        """Return a case-insensitively unique temporary column name."""',
        "        candidate = base",
        "        while candidate.casefold() in used:",
        "            candidate += '_'",
        "        used.add(candidate.casefold())",
        "        return candidate",
        "    size = int(frame.aggregate('count(*)').fetchall()[0][0])",
        "    if count is not None:",
        "        target = min(int(count), size)",
        "    else:",
        "        target = min(size, math.ceil(size * percentage / 100))",
        "    if target <= 0:",
        "        return frame.filter('FALSE')",
        "    if target >= size:",
        "        return frame",
        "    pos = unique('_slice_pos')",
        "    qpos = '\"' + pos.replace('\"', '\"\"') + '\"'",
        "    seed = int(seed)",
        "    indexed = frame.project(f'*, row_number() OVER () AS {qpos}')",
        "    x_sql = f'((((CAST({qpos} AS BIGINT) + {seed}) % 94906249) * 48271) % 94906249)'",
        "    key_sql = f'(({x_sql} * {x_sql}) % 94906249)'",
    ]
    if not use_stratified:
        lines.extend(
            [
                "    key = unique('_slice_key')",
                "    qkey = '\"' + key.replace('\"', '\"\"') + '\"'",
                "    keyed = indexed.project(f'*, {key_sql} AS {qkey}')",
                "    return (keyed.order(f'{qkey}, {qpos}').limit(target).order(qpos)"
                ".project(f'* EXCLUDE ({qkey}, {qpos})'))",
            ]
        )
    else:
        lines.extend(
            [
                "    if stratify_column is None:",
                "        key = unique('_slice_key')",
                "        qkey = '\"' + key.replace('\"', '\"\"') + '\"'",
                "        keyed = indexed.project(f'*, {key_sql} AS {qkey}')",
                "        return (keyed.order(f'{qkey}, {qpos}').limit(target).order(qpos)"
                ".project(f'* EXCLUDE ({qkey}, {qpos})'))",
                "    qstrat = '\"' + stratify_column.replace('\"', '\"\"') + '\"'",
                "    groups_sql = f'{qstrat} AS group_value, count(*) AS group_size, min({qpos}) AS first_pos'",
                "    groups = indexed.aggregate(groups_sql, qstrat).fetchall()",
                "    sizes = [int(row[1]) for row in groups]",
                "    firsts = [int(row[2]) for row in groups]",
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
                "    clauses = ' '.join("
                "f'WHEN {qstrat} IS NOT DISTINCT FROM {sql_literal(row[0])} THEN {int(quota)}' "
                "for row, quota in zip(groups, quotas))",
                "    rank = unique('_slice_rank')",
                "    qrank = '\"' + rank.replace('\"', '\"\"') + '\"'",
                "    ranked = indexed.project("
                "f'*, row_number() OVER (PARTITION BY {qstrat} ORDER BY {key_sql}, {qpos}) AS {qrank}')",
                "    return (ranked.filter(f'{qrank} <= CASE {clauses} ELSE 0 END').order(qpos)"
                ".project(f'* EXCLUDE ({qpos}, {qrank})'))",
            ]
        )
    script.helpers["slice_rows"] = lines


def _add_group_by_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "group_and_aggregate",
        [
            "def group_and_aggregate(frame, keys, aggregations):",
            '    """Group rows in first-seen key order and compute checked aggregations."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    types = {str(n): str(t).upper() for n, t in zip(frame.columns, frame.types, strict=True)}",
            "    order_col = 'group_order'",
            "    while order_col.casefold() in {c.casefold() for c in frame.columns}:",
            "        order_col += '_'",
            "    qorder = ident(order_col)",
            "    def clean(name):",
            '        """Normalize float NaN to SQL NULL for grouping and aggregations."""',
            "        q = ident(name)",
            (
                "        return f'CASE WHEN {q} IS NOT NULL AND NOT system.main.isnan({q}) THEN {q} ELSE NULL END' "
                "if types[name] in ('FLOAT', 'DOUBLE', 'REAL') else q"
            ),
            "    key_exprs = [clean(k) for k in keys]",
            "    projs = [f'{e} AS {ident(k)}' for e, k in zip(key_exprs, keys, strict=True)]",
            f"    lim = '{_PORTABLE_INTEGER_MAX}'",
            "    for agg in aggregations:",
            "        col, op, alias = agg['column'], agg['operation'], ident(agg['alias'])",
            "        val, rt = clean(col), types[col]",
            "        if op == 'sum':",
            f"            if rt in {_DUCKDB_INT_TYPES!r}:",
            "                tot = f'coalesce(sum(CAST({val} AS BIGNUM)), 0::BIGNUM)'",
            (
                '                expr = f"CAST(CASE WHEN ({tot}) IS NULL THEN NULL WHEN ({tot}) BETWEEN '
                "'-{lim}'::BIGNUM AND '{lim}'::BIGNUM THEN CAST(({tot}) AS VARCHAR) ELSE error('Integer "
                "result exceeds the portable 38-digit envelope.') END AS HUGEINT)\""
            ),
            "            else:",
            "                expr = f'coalesce(sum({val}), 0)'",
            "        elif op == 'mean':",
            "            expr = f'avg({val})'",
            "        elif op in {'min', 'max'}:",
            "            expr = f'{op}({val})'",
            "        elif op == 'median':",
            "            expr = f'CAST(median({val}) AS DOUBLE)' if rt.startswith('DECIMAL') else f'median({val})'",
            "        elif op == 'count':",
            "            expr = f'count({val})'",
            "        elif op == 'nUnique':",
            "            expr = f'count(DISTINCT {val})'",
            "        else:",
            "            direction = 'ASC' if op == 'first' else 'DESC'",
            "            expr = f'first({val} ORDER BY {qorder} {direction}) FILTER (WHERE {val} IS NOT NULL)'",
            "        projs.append(f'{expr} AS {alias}')",
            "    projs.append(f'min({qorder}) AS {qorder}')",
            (
                "    return frame.project(f'*, row_number() OVER () AS {qorder}').aggregate(', '.join(projs), ', "
                "'.join(key_exprs)).order(qorder).project(f'* EXCLUDE ({qorder})')"
            ),
        ],
    )


def _add_decimal_at_scale_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_import("from decimal import Decimal, InvalidOperation, localcontext")
    script.add_helper(
        "decimal_at_scale",
        [
            "def decimal_at_scale(value, raw_type):",
            '    """Validate and quantize a Decimal replacement to match a DuckDB DECIMAL column."""',
            "    match = re.fullmatch(r'DECIMAL\\((\\d+),\\s*(\\d+)\\)', raw_type.strip(), re.IGNORECASE)",
            "    if match is None:",
            "        raise ValueError('DuckDB decimal type has no portable precision and scale: ' + raw_type)",
            "    precision, scale = int(match.group(1)), int(match.group(2))",
            "    if not value.is_finite() or precision < 1 or scale < 0 or scale > precision:",
            "        raise ValueError(f'The replacement value does not fit DECIMAL({precision}, {scale}).')",
            "    quantum = Decimal((0, (1,), -scale))",
            "    try:",
            "        with localcontext() as ctx:",
            "            ctx.prec = max(80, precision + scale + 4, len(value.as_tuple().digits) + scale + 4)",
            "            norm = value.quantize(quantum)",
            "    except InvalidOperation as error:",
            "        raise ValueError(f'The replacement value does not fit DECIMAL({precision}, {scale}).') from error",
            "    if norm != value:",
            (
                "        raise ValueError(f'The replacement value cannot be represented exactly at decimal scale "
                "{scale}.')"
            ),
            "    if norm != 0 and norm.adjusted() >= precision - scale:",
            "        raise ValueError(f'The replacement value does not fit DECIMAL({precision}, {scale}).')",
            "    return norm",
        ],
    )


def _add_stable_float_mean_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_mean",
        [
            "def fill_mean(frame, column):",
            '    """Fill missing float values with a scaling-safe mean."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    if raw.upper() not in ('FLOAT', 'DOUBLE', 'REAL'):",
            "        raise ValueError('Mean fill requires a floating-point column.')",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))'",
            "    missing = f'NOT ({valid})'",
            "    if int(frame.aggregate(f'count(*) FILTER (WHERE {missing})').limit(1).fetchall()[0][0]) == 0:",
            "        return frame",
            "    stats = frame.aggregate(",
            "        f\"count(*) FILTER (WHERE {valid} AND {q} = CAST('Infinity' AS DOUBLE)), \"",
            "        f\"count(*) FILTER (WHERE {valid} AND {q} = CAST('-Infinity' AS DOUBLE)), \"",
            "        f'max(abs({q})) FILTER (WHERE {valid} AND isfinite({q}))'",
            "    ).limit(1).fetchall()[0]",
            "    has_pos, has_neg = int(stats[0]) > 0, int(stats[1]) > 0",
            "    if has_pos and has_neg:",
            (
                "        raise ValueError('Cannot fill with the mean because positive and negative infinity make "
                "it undefined.')"
            ),
            "    if has_pos:",
            "        lit = \"CAST('Infinity' AS DOUBLE)\"",
            "    elif has_neg:",
            "        lit = \"CAST('-Infinity' AS DOUBLE)\"",
            "    else:",
            "        scale = stats[2]",
            "        if scale is None:",
            (
                "            raise ValueError('Cannot fill with the mean because the selected column has no "
                "present numeric values.')"
            ),
            "        scale = float(scale)",
            "        if scale == 0:",
            "            mean = 0.0",
            "        else:",
            (
                "            scaled = float(frame.aggregate(f'avg({q} / {scale!r}) FILTER (WHERE {valid} AND "
                "isfinite({q}))').limit(1).fetchall()[0][0])"
            ),
            "            mean = max(-1.0, min(1.0, scaled)) * scale",
            "        lit = repr(mean)",
            (
                "    return frame.set_alias('ow').project(f'* REPLACE (CASE WHEN {missing} THEN CAST({lit} AS "
                "{raw}) ELSE {q} END AS {q})')"
            ),
        ],
    )


def _add_most_frequent_helper(script: GeneratedScript) -> None:
    _add_sql_literal_helper(script)
    script.add_helper(
        "fill_most_frequent",
        [
            "def fill_most_frequent(frame, column):",
            '    """Fill missing values with the unique most common non-missing value."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            (
                "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if raw.upper() in ('FLOAT', "
                "'DOUBLE', 'REAL') else f'{q} IS NOT NULL'"
            ),
            "    missing = f'NOT ({valid})'",
            "    if int(frame.aggregate(f'count(*) FILTER (WHERE {missing})').limit(1).fetchall()[0][0]) == 0:",
            "        return frame",
            "    used = {c.casefold() for c in frame.columns}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return '\"' + cand + '\"'",
            (
                "    val_c, cnt_c, win_c, tie_c = unique('fill_val'), unique('fill_cnt'), unique('fill_win'), "
                "unique('fill_ties')"
            ),
            (
                "    res = run_query(frame, f'WITH counts AS (SELECT {q} AS {val_c}, count(*) AS {cnt_c} FROM ow "
                "WHERE {valid} GROUP BY {q}), winners AS (SELECT {val_c} FROM counts WHERE {cnt_c} = (SELECT "
                "max({cnt_c}) FROM counts)) SELECT any_value({val_c}) AS {win_c}, count(*) AS {tie_c} FROM "
                "winners').limit(1).fetchall()[0]"
            ),
            "    winner, ties = res[0], int(res[1])",
            "    if ties == 0:",
            "        raise ValueError('This column has no non-missing values. Choose a specific value.')",
            "    if ties != 1:",
            (
                "        raise ValueError(f'This column has no single most common value: {ties} values are tied. "
                "Choose a specific value.')"
            ),
            "    lit = sql_literal(winner)",
            (
                "    return frame.set_alias('ow').project(f'* REPLACE (CASE WHEN {missing} THEN CAST({lit} AS "
                "{raw}) ELSE {q} END AS {q})')"
            ),
        ],
    )


def _add_fill_median_helper(script: GeneratedScript, family: str | None) -> None:
    if family in {"decimal", None}:
        script.add_import("from decimal import Decimal, localcontext")
        _add_decimal_at_scale_helper(script)
    script.add_import("import math")
    script.add_helper(
        "fill_median",
        [
            "def fill_median(frame, column):",
            '    """Fill missing numeric values with the exact or floating-point median."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    upper = raw.upper()",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            "    is_float = upper in ('FLOAT', 'DOUBLE', 'REAL')",
            "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if is_float else f'{q} IS NOT NULL'",
            "    missing = f'NOT ({valid})'",
            "    if is_float:",
            "        med = frame.aggregate(f'median({q}) FILTER (WHERE {valid})').limit(1).fetchall()[0][0]",
            "        if med is None or (isinstance(med, float) and math.isnan(med)):",
            (
                "            raise ValueError('Cannot fill with the median because the selected column has no "
                "present numeric values.')"
            ),
            (
                "        lit = \"CAST('Infinity' AS DOUBLE)\" if math.isinf(med) and med > 0 else \"CAST('-Infinity' "
                'AS DOUBLE)" if math.isinf(med) else repr(med)'
            ),
            "    else:",
            "        cnt = int(frame.aggregate(f'count(*) FILTER (WHERE {valid})').limit(1).fetchall()[0][0])",
            "        if cnt == 0:",
            (
                "            raise ValueError('Cannot fill with the median because the selected column has no "
                "present numeric values.')"
            ),
            "        offset, limit = (cnt - 1) // 2, (2 if cnt % 2 == 0 else 1)",
            "        mid = frame.filter(valid).project(q).order(q).limit(limit, offset=offset).fetchall()",
            "        lo, hi = mid[0][0], mid[-1][0]",
            f"        if upper in {_DUCKDB_INT_TYPES!r}:",
            "            total = int(lo) + int(hi)",
            "            if total % 2:",
            (
                "                raise ValueError('The integer median is fractional. Cast the column to float or "
                "decimal before filling missing values.')"
            ),
            "            lit = str(total // 2)",
            *(
                [
                    "        elif upper.startswith('DECIMAL'):",
                    "            with localcontext() as ctx:",
                    "                ctx.prec = max(80, len(lo.as_tuple().digits) + len(hi.as_tuple().digits) + 20)",
                    "                med = decimal_at_scale((lo + hi) / Decimal(2), raw)",
                    (
                        "            lit = f\"CAST('{format(med, 'f')}' AS DECIMAL(38, "
                        '{max(-med.as_tuple().exponent, 0)}))"'
                    ),
                ]
                if family in {"decimal", None}
                else []
            ),
            "        else:",
            "            raise ValueError('Cannot calculate a numeric median for DuckDB type ' + raw + '.')",
            (
                "    return frame.set_alias('ow').project(f'* REPLACE (CASE WHEN {missing} THEN CAST({lit} AS "
                "{raw}) ELSE {q} END AS {q})')"
            ),
        ],
    )


def _add_fill_literal_helper(script: GeneratedScript) -> None:
    script.add_import("from decimal import Decimal")
    _add_decimal_at_scale_helper(script)
    _add_sql_literal_helper(script)
    script.add_helper(
        "fill_literal",
        [
            "def fill_literal(frame, column, kind, value):",
            '    """Fill missing values with a typed literal matching the column dtype."""',
            "    raw = str(frame.types[frame.columns.index(column)])",
            "    lower = raw.lower()",
            "    q = '\"' + column.replace('\"', '\"\"') + '\"'",
            (
                "    valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if lower in ('float', 'double', "
                "'real') else f'{q} IS NOT NULL'"
            ),
            "    missing = f'NOT ({valid})'",
            "    if lower.startswith('decimal'):",
            "        value = decimal_at_scale(Decimal(value), raw)",
            "    elif kind == 'datetime':",
            "        col_aware = 'time zone' in lower or 'timestamptz' in lower",
            "        if (value.tzinfo is not None and value.utcoffset() is not None) != col_aware:",
            (
                "            raise ValueError('The replacement datetime must be ' + ('timezone-aware' if col_aware "
                "else 'timezone-naive') + ' to match the selected column.')"
            ),
            (
                "    if kind == 'string' and int(frame.aggregate(f'count(*) FILTER (WHERE "
                "{missing})').limit(1).fetchall()[0][0]) == 0:"
            ),
            "        return frame",
            (
                "    lit = f\"CAST('{format(value, 'f')}' AS DECIMAL(38, {max(-value.as_tuple().exponent, 0)}))\" if "
                "isinstance(value, Decimal) else sql_literal(value)"
            ),
            "    if lower in ('null', 'sqlnull'):",
            "        expr = f'CASE WHEN {q} IS NULL THEN {lit} ELSE {q} END'",
            "    elif kind == 'string':",
            "        expr = f'CASE WHEN {missing} THEN CAST({lit} AS VARCHAR) ELSE CAST({q} AS VARCHAR) END'",
            "    else:",
            "        expr = f'CASE WHEN {missing} THEN CAST({lit} AS {raw}) ELSE {q} END'",
            "    return frame.set_alias('ow').project(f'* REPLACE ({expr} AS {q})')",
        ],
    )


def _add_sql_literal_helper(script: GeneratedScript) -> None:
    script.add_import("import math")
    script.add_import("from datetime import date, datetime, timedelta")
    script.add_import("from decimal import Decimal")
    script.add_helper(
        "sql_literal",
        [
            "def sql_literal(value):",
            '    """Format a Python scalar as a DuckDB SQL literal."""',
            "    if value is None:",
            "        return 'NULL'",
            "    if isinstance(value, bool):",
            "        return 'TRUE' if value else 'FALSE'",
            "    if isinstance(value, int):",
            "        return str(value)",
            "    if isinstance(value, float):",
            "        if math.isnan(value):",
            "            return \"CAST('NaN' AS DOUBLE)\"",
            "        if math.isinf(value):",
            "            return \"CAST('-Infinity' AS DOUBLE)\" if value < 0 else \"CAST('Infinity' AS DOUBLE)\"",
            "        return repr(value)",
            "    if isinstance(value, Decimal):",
            "        return str(value)",
            "    if isinstance(value, datetime):",
            (
                "        kind = 'TIMESTAMPTZ' if value.tzinfo is not None and value.utcoffset() is not None else "
                "'TIMESTAMP'"
            ),
            "        return kind + ' ' + sql_literal(value.isoformat(sep=' '))",
            "    if isinstance(value, date):",
            "        return 'DATE ' + sql_literal(value.isoformat())",
            "    if isinstance(value, timedelta):",
            "        us = ((value.days * 86400) + value.seconds) * 1000000 + value.microseconds",
            "        sign = '-' if us < 0 else ''",
            "        sec, rem = divmod(abs(us), 1000000)",
            "        frac = ('.' + str(rem).rjust(6, '0').rstrip('0')) if rem else ''",
            "        return 'INTERVAL ' + sql_literal(f'{sign}{sec}{frac} seconds')",
            "    if isinstance(value, bytes):",
            "        return 'system.main.from_hex(' + sql_literal(value.hex()) + ')'",
            "    text = str(value)",
            "    if '\\0' in text:",
            "        return \"system.main.decode(system.main.from_hex('\" + text.encode('utf-8').hex() + \"'))\"",
            '    return "\'" + text.replace("\'", "\'\'") + "\'"',
        ],
    )


def _add_fill_from_columns_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_from_columns",
        [
            "def fill_from_columns(frame, target, fallbacks):",
            '    """Fill missing values in target from compatible fallback columns in order."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def valid(name, rt):",
            '        """Return the non-missing SQL predicate for one column."""',
            "        q = ident(name)",
            (
                "        return f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if rt.lower() in ('float', "
                "'double', 'real') else f'{q} IS NOT NULL'"
            ),
            "    types = {str(n): str(t) for n, t in zip(frame.columns, frame.types, strict=True)}",
            "    target_type = types[target]",
            "    lowered = target_type.lower()",
            "    fb_types = [types[c] for c in fallbacks]",
            "    output_type = target_type",
            (
                "    if any(tok in lowered for tok in ('varchar', 'char', 'enum', 'uuid')) and any(rt != "
                "target_type for rt in fb_types):"
            ),
            "        rem = f'NOT ({valid(target, target_type)})'",
            "        preds = []",
            "        for fb, rt in zip(fallbacks, fb_types, strict=True):",
            "            v = valid(fb, rt)",
            "            if rt != target_type:",
            "                preds.append(f'(({rem}) AND ({v}) AND try_cast({ident(fb)} AS {target_type}) IS NULL)')",
            "            rem = f'({rem}) AND NOT ({v})'",
            (
                "        if preds and bool(run_query(frame, 'SELECT coalesce(bool_or(' + ' OR '.join(preds) + '), "
                "FALSE) FROM ow').limit(1).fetchall()[0][0]):"
            ),
            "            output_type = 'VARCHAR'",
            "    if lowered in ('float', 'real') and any(rt.lower() == 'double' for rt in fb_types):",
            (
                "        raise ValueError('A DOUBLE fallback cannot be represented exactly in a FLOAT target. "
                "Convert the target column to DOUBLE first.')"
            ),
            (
                "    if (lowered.startswith('decimal') or 'timestamp' in lowered) and any(rt != target_type for rt "
                "in fb_types):"
            ),
            "        fam = 'decimal' if lowered.startswith('decimal') else 'datetime'",
            (
                "        raise ValueError(f'DuckDB {fam} fallback columns must use the exact target type "
                "{target_type}. Convert the columns to one exact type before filling.')"
            ),
            "    qt = ident(target)",
            "    tmiss = f'NOT ({valid(target, target_type)})'",
            "    rem, fb_exprs = tmiss, []",
            "    for fb, rt in zip(fallbacks, fb_types, strict=True):",
            "        v = valid(fb, rt)",
            (
                "        fb_exprs.append(f'CASE WHEN ({rem}) AND ({v}) THEN CAST({ident(fb)} AS {output_type}) "
                "ELSE NULL::{output_type} END')"
            ),
            "        rem = f'({rem}) AND NOT ({v})'",
            "    fb_val = 'coalesce(' + ', '.join(fb_exprs) + ')'",
            (
                "    expr = f'CASE WHEN {tmiss} AND ({fb_val}) IS NOT NULL THEN {fb_val} ELSE CAST({qt} AS "
                "{output_type}) END'"
            ),
            "    return frame.set_alias('ow').project(f'* REPLACE ({expr} AS {qt})')",
        ],
    )


def _add_fill_directional_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_directional",
        [
            "def fill_directional(frame, target, order_rules, direction, max_gap):",
            '    """Fill complete missing runs forward or backward in an explicit row order."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    used = {c.casefold() for c in cols}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return cand",
            "    def valid(name):",
            '        """Return the non-missing SQL predicate for one column."""',
            "        q = ident(name)",
            (
                "        return f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if types[name].lower() in "
                "('float', 'double', 'real') else f'{q} IS NOT NULL'"
            ),
            (
                "    orig, calc, prev, nxt, tot, cand = [unique(b) for b in ('dir_orig', 'dir_calc', 'dir_prev', "
                "'dir_next', 'dir_tot', 'dir_cand')]"
            ),
            "    qo, qc, qp, qn, qt, qd = map(ident, (orig, calc, prev, nxt, tot, cand))",
            "    qtarget, tv = ident(target), valid(target)",
            "    order_parts = []",
            "    for r in order_rules:",
            "        col = r['column']",
            (
                "        expr = f'CASE WHEN {valid(col)} THEN {ident(col)} ELSE NULL END' if types[col].lower() in "
                "('float', 'double', 'real') else ident(col)"
            ),
            "        order_parts.append(f\"{expr} {r['direction'].upper()} NULLS {r['nulls'].upper()}\")",
            "    calc_order = ', '.join(order_parts) + f', {qo}'",
            "    present = f'CASE WHEN {tv} THEN {qtarget} ELSE NULL END'",
            (
                "    cand_expr = f'last_value({present} IGNORE NULLS) OVER (ORDER BY {qc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND CURRENT ROW)' if direction == 'forward' else f'first_value({present} IGNORE NULLS) "
                "OVER (ORDER BY {qc} ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)'"
            ),
            "    eligible = f'NOT ({tv}) AND {qd} IS NOT NULL'",
            "    gap_win, temps = '', [orig, calc, cand]",
            "    if max_gap is not None:",
            "        eligible += f' AND (coalesce({qn}, {qt} + 1) - coalesce({qp}, 0) - 1) <= {int(max_gap)}'",
            (
                "        gap_win = f'max(CASE WHEN {tv} THEN {qc} END) OVER (ORDER BY {qc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND CURRENT ROW) AS {qp}, min(CASE WHEN {tv} THEN {qc} END) OVER (ORDER BY {qc} DESC "
                "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {qn}, count(*) OVER () AS {qt}, '"
            ),
            "        temps += [prev, nxt, tot]",
            "    rep = f'CASE WHEN {eligible} THEN {qd} ELSE {qtarget} END'",
            "    excl = ', '.join(ident(t) for t in temps)",
            (
                "    return run_query(frame, f'WITH numbered AS (SELECT *, row_number() OVER () AS {qo} FROM ow), "
                "ordered AS (SELECT *, row_number() OVER (ORDER BY {calc_order}) AS {qc} FROM numbered), context "
                "AS (SELECT *, {gap_win}{cand_expr} AS {qd} FROM ordered) SELECT * EXCLUDE ({excl}) REPLACE ({rep} "
                "AS {qtarget}) FROM context ORDER BY {qo}')"
            ),
        ],
    )


def _add_fill_grouped_statistic_helper(script: GeneratedScript, statistic: str) -> None:
    name = f"fill_grouped_{statistic.lower()}"
    prelude = [
        f"def {name}(frame, target, keys):",
        f'    """Fill missing values with the per-group {statistic}."""',
        "    def ident(name):",
        '        """Quote a DuckDB SQL identifier."""',
        "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
        "    cols = [str(c) for c in frame.columns]",
        "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
        "    used = {c.casefold() for c in cols}",
        "    def unique(base):",
        '        """Return a case-insensitively unique temporary name."""',
        "        cand = base",
        "        while cand.casefold() in used:",
        "            cand += '_'",
        "        used.add(cand.casefold())",
        "        return cand",
        "    def valid(col):",
        '        """Return the non-missing SQL predicate for one column."""',
        "        q = ident(col)",
        (
            "        return f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if types[col].lower() in ('float', "
            "'double', 'real') else f'{q} IS NOT NULL'"
        ),
        "    def group_val(col):",
        '        """Encode text values as raw bytes so grouping stays case-sensitive."""',
        "        rt = types[col].strip().lower()",
        "        q = ident(col)",
        "        return f'encode({q})' if rt in ('varchar', 'char') or rt.startswith(('varchar(', 'char(')) else q",
        "    target_type, qtarget, tv = types[target], ident(target), valid(target)",
        "    tmiss = f'NOT ({tv})'",
        "    orig = unique('grp_orig')",
        "    key_names = [unique(f'grp_key_{i}') for i in range(len(keys))]",
        "    fill_name = unique('grp_fill')",
        "    qo, qf = ident(orig), ident(fill_name)",
        (
            "    kexprs = [f'CASE WHEN {valid(k)} THEN {group_val(k)} ELSE NULL END AS {ident(kn)}' for k, kn in "
            "zip(keys, key_names, strict=True)]"
        ),
        "    nkeys = ', '.join(ident(kn) for kn in key_names)",
        "    norm = f'normalized AS (SELECT *, row_number() OVER () AS {qo}, ' + ', '.join(kexprs) + ' FROM ow)'",
    ]
    if statistic == "mostFrequent":
        body = [
            (
                "    vc, tc, cc, mc, tiec = [ident(unique(b)) for b in ('grp_val', 'grp_tok', 'grp_cnt', "
                "'grp_max', 'grp_ties')]"
            ),
            "    gt = group_val(target)",
            (
                "    summary = f'counts AS (SELECT {nkeys}, {gt} AS {tc}, any_value({qtarget}) AS {vc}, count(*) "
                "AS {cc} FROM normalized WHERE {tv} GROUP BY {nkeys}, {gt}), ranked AS (SELECT *, max({cc}) OVER "
                "(PARTITION BY {nkeys}) AS {mc} FROM counts), summary AS (SELECT {nkeys}, count(*) FILTER (WHERE "
                "{cc} = {mc}) AS {tiec}, CASE WHEN {tiec} = 1 THEN any_value({vc}) FILTER (WHERE {cc} = {mc}) ELSE "
                "NULL END AS {qf} FROM ranked GROUP BY {nkeys})'"
            ),
        ]
    elif statistic == "mean":
        body = [
            "    pc, nc, sc, scc = [ident(unique(b)) for b in ('grp_pos', 'grp_neg', 'grp_scale', 'grp_scaled')]",
            (
                '    summary = f"annotated AS (SELECT *, count(*) FILTER (WHERE {tv} AND {qtarget} = '
                "CAST('Infinity' AS DOUBLE)) OVER (PARTITION BY {nkeys}) AS {pc}, count(*) FILTER (WHERE {tv} AND "
                "{qtarget} = CAST('-Infinity' AS DOUBLE)) OVER (PARTITION BY {nkeys}) AS {nc}, max(abs({qtarget})) "
                "FILTER (WHERE {tv} AND isfinite({qtarget})) OVER (PARTITION BY {nkeys}) AS {sc} FROM normalized), "
                "scaled_rows AS (SELECT *, avg({qtarget} / nullif({sc}, 0)) FILTER (WHERE {tv} AND "
                "isfinite({qtarget})) OVER (PARTITION BY {nkeys}) AS {scc} FROM annotated), summary AS (SELECT "
                "DISTINCT {nkeys}, CASE WHEN {pc} > 0 AND {nc} > 0 THEN NULL WHEN {pc} > 0 THEN CAST('Infinity' AS "
                "DOUBLE) WHEN {nc} > 0 THEN CAST('-Infinity' AS DOUBLE) WHEN {sc} IS NULL THEN NULL WHEN {sc} = 0 "
                'THEN 0.0 ELSE greatest(-1.0, least(1.0, {scc})) * {sc} END AS {qf} FROM scaled_rows)"'
            ),
        ]
    else:
        body = [
            "    lc, uc, msc = [ident(unique(b)) for b in ('grp_lo', 'grp_hi', 'grp_miss')]",
            "    lo_agg = f'quantile_disc({qtarget}, 0.5 ORDER BY {qtarget}) FILTER (WHERE {tv})'",
            "    hi_agg = f'quantile_disc({qtarget}, 0.5 ORDER BY {qtarget} DESC) FILTER (WHERE {tv})'",
            f"    if target_type.upper() in {_DUCKDB_INT_TYPES!r}:",
            "        fexpr = f'CAST(({lc} // 2) + ({uc} // 2) + (({lc} % 2 + {uc} % 2) // 2) AS {target_type})'",
            "        invalid = f'{msc} > 0 AND (({lc} % 2 + {uc} % 2) % 2) <> 0'",
            "        label = 'integer'",
            "    elif target_type.lower().startswith('decimal'):",
            "        fexpr = f'median({qtarget}) FILTER (WHERE {tv})'",
            "        invalid = f'{msc} > 0 AND {qf} IS NOT NULL AND ({qf} - {lc}) <> ({uc} - {qf})'",
            "        label = 'decimal'",
            "    else:",
            "        rm = f'median({qtarget}) FILTER (WHERE {tv})'",
            "        fexpr = f'CASE WHEN isnan({rm}) THEN NULL ELSE {rm} END'",
            "        invalid, label = 'FALSE', 'numeric'",
            (
                "    sel = f'SELECT {nkeys}, count(*) FILTER (WHERE {tmiss}) AS {msc}, {lo_agg} AS {lc}, {hi_agg} "
                "AS {uc}, {fexpr} AS {qf} FROM normalized GROUP BY {nkeys}'"
            ),
            "    if invalid == 'FALSE':",
            "        summary = f'summary AS ({sel})'",
            "    else:",
            (
                "        msg = f'A grouped {label} median cannot be represented exactly in the selected column. "
                "Cast the column to a wider type before filling missing values.'"
            ),
            (
                '        summary = f"raw_summary AS ({sel}), summary AS (SELECT {nkeys}, CASE WHEN {invalid} THEN '
                "error('{msg}') ELSE {qf} END AS {qf} FROM raw_summary)\""
            ),
        ]
    tail = [
        "    join_on = ' AND '.join(f'n.{ident(kn)} IS NOT DISTINCT FROM s.{ident(kn)}' for kn in key_names)",
        "    qt_n = 'n.' + qtarget",
        "    qmiss = tmiss.replace(qtarget, qt_n)",
        "    rep = f'CASE WHEN {qmiss} AND s.{qf} IS NOT NULL THEN CAST(s.{qf} AS {target_type}) ELSE {qt_n} END'",
        "    excl = ', '.join(ident(c) for c in [orig, *key_names])",
        (
            "    return run_query(frame, f'WITH {norm}, {summary} SELECT n.* EXCLUDE ({excl}) REPLACE ({rep} AS "
            "{qtarget}) FROM normalized n LEFT JOIN summary s ON {join_on} ORDER BY n.{qo}')"
        ),
    ]
    script.add_helper(name, [*prelude, *body, *tail])


def _add_fill_linear_interpolation_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "fill_linear_interpolation",
        [
            "def fill_linear_interpolation(frame, target, coordinate, max_gap):",
            '    """Fill missing float values by linear interpolation along a unique finite coordinate."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    ttype, ctype = types[target], types[coordinate]",
            "    clower = ctype.lower()",
            "    if 'hugeint' in clower:",
            (
                "        raise ValueError('Linear interpolation does not support HUGEINT coordinates; convert the "
                "coordinate to a narrower exact type first.')"
            ),
            "    if ttype.lower() not in ('float', 'double', 'real'):",
            "        raise ValueError('Linear interpolation requires a floating-point target column.')",
            (
                f"    if not (ctype.upper() in {_DUCKDB_INT_TYPES!r} or clower in ('float', 'double', 'real') "
                "or 'decimal' in clower or clower == 'date' or 'timestamp' in clower):"
            ),
            "        raise ValueError('Linear interpolation coordinates must be numeric, dates, or datetimes.')",
            "    def project_coord(q, minimum):",
            '        """Project coordinate values relative to minimum into DOUBLE and return roundtrip check."""',
            "        if clower in ('float', 'double', 'real'):",
            "            return f'CAST({q} AS DOUBLE)', 'TRUE'",
            f"        if ctype.upper() in {_DUCKDB_INT_TYPES!r}:",
            "            ex = f'(CAST({q} AS HUGEINT) - CAST({minimum} AS HUGEINT))'",
            "            pr = f'CAST({ex} AS DOUBLE)'",
            "            return pr, f'CAST({pr} AS HUGEINT) = {ex}'",
            "        if 'decimal' in clower:",
            "            ex = f'({q} - {minimum})'",
            "            pr = f'CAST({ex} AS DOUBLE)'",
            "            return pr, f'CAST({pr} AS {ctype}) = {ex}'",
            (
                "        ex = f\"date_diff('day', {minimum}, {q})\" if clower == 'date' else f'(epoch_ns({q}) - "
                "epoch_ns({minimum}))' if clower.startswith('timestamp_ns') else f\"date_diff('microsecond', "
                '{minimum}, {q})"'
            ),
            "        pr = f'CAST({ex} AS DOUBLE)'",
            "        return pr, f'CAST({pr} AS BIGINT) = {ex}'",
            "    used = {c.casefold() for c in cols}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return cand",
            "    qc = ident(coordinate)",
            "    num_c, rt_c = project_coord(qc, f'min({qc}) OVER ()')",
            (
                "    cfin = f'({qc} IS NOT NULL AND system.main.isfinite({qc}))' if clower in ('float', 'double', "
                "'real') else f'{qc} IS NOT NULL'"
            ),
            "    vc, ve = ident(unique('interp_vc')), ident(unique('interp_ve'))",
            "    try:",
            (
                "        val = run_query(frame, f'WITH projected AS (SELECT *, {num_c} AS {vc}, {rt_c} AS {ve} "
                "FROM ow) SELECT count(*), count(*) FILTER (WHERE NOT ({cfin})), count(DISTINCT {qc}), "
                "count(DISTINCT {vc}), coalesce(bool_and(system.main.isfinite({vc})), TRUE), "
                "coalesce(bool_and({ve}), TRUE) FROM projected').limit(1).fetchall()[0]"
            ),
            "    except Exception as error:",
            (
                "        raise ValueError('Linear interpolation cannot represent the selected coordinate distances "
                "exactly.') from error"
            ),
            "    cnt = int(val[0])",
            "    if int(val[1]):",
            (
                "        raise ValueError('Linear interpolation requires every coordinate value to be present and "
                "finite.')"
            ),
            "    if int(val[2]) != cnt:",
            "        raise ValueError('Linear interpolation requires unique coordinate values.')",
            "    if int(val[3]) != cnt or not bool(val[4]) or not bool(val[5]):",
            (
                "        raise ValueError('Linear interpolation cannot preserve the selected coordinate distances "
                "exactly enough; choose a lower-precision coordinate column.')"
            ),
            "    qt = ident(target)",
            "    tpres = f'({qt} IS NOT NULL AND NOT system.main.isnan({qt}))'",
            "    tmiss = f'NOT ({tpres})'",
            "    ptarg = f'CASE WHEN {tpres} THEN {qt} ELSE NULL END'",
            (
                "    temps = [unique(b) for b in ('i_orig', 'i_calc', 'i_num', 'i_prev', 'i_next', 'i_lv', 'i_rv', "
                "'i_lc', 'i_rc', 'i_w')]"
            ),
            "    qo, qcalc, qnum, qp, qn, qlv, qrv, qlc, qrc, qw = map(ident, temps)",
            "    pcoord = f'CASE WHEN {tpres} THEN {qnum} ELSE NULL END'",
            (
                "    lv_e = f'last_value({ptarg} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND 1 PRECEDING)'"
            ),
            (
                "    rv_e = f'first_value({ptarg} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN 1 FOLLOWING "
                "AND UNBOUNDED FOLLOWING)'"
            ),
            (
                "    lc_e = f'last_value({pcoord} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN UNBOUNDED "
                "PRECEDING AND 1 PRECEDING)'"
            ),
            (
                "    rc_e = f'first_value({pcoord} IGNORE NULLS) OVER (ORDER BY {qcalc} ROWS BETWEEN 1 FOLLOWING "
                "AND UNBOUNDED FOLLOWING)'"
            ),
            "    span = f'({qrc} - {qlc})'",
            (
                "    w_e = f'CASE WHEN system.main.isfinite({span}) THEN (({qnum} - {qlc}) / {span}) ELSE (({qnum} "
                "/ 2.0 - {qlc} / 2.0) / ({qrc} / 2.0 - {qlc} / 2.0)) END'"
            ),
            (
                "    elig = f'{tmiss} AND system.main.isfinite({qlv}) AND system.main.isfinite({qrv}) AND "
                "system.main.isfinite({qw}) AND {qw} BETWEEN 0.0 AND 1.0'"
            ),
            "    if max_gap is not None:",
            "        elig += f' AND {qn} - {qp} - 1 <= {int(max_gap)}'",
            (
                "    interp = f'CASE WHEN {qlv} = {qrv} AND {qlv} <> 0.0 THEN {qlv} WHEN {qw} = 0.5 AND abs({qlv}) "
                "< 2.2250738585072014e-308 AND abs({qrv}) < 2.2250738585072014e-308 THEN ({qlv} + {qrv}) / 2.0 "
                "ELSE (1.0 - {qw}) * {qlv} + {qw} * {qrv} END'"
            ),
            "    rep = f'CASE WHEN {elig} THEN CAST({interp} AS {ttype}) ELSE {qt} END'",
            "    excl = ', '.join(ident(t) for t in temps)",
            (
                "    return run_query(frame, f'WITH numbered AS (SELECT *, row_number() OVER () AS {qo} FROM ow), "
                "ordered AS (SELECT *, row_number() OVER (ORDER BY {qc} ASC, {qo}) AS {qcalc}, {num_c} AS {qnum} "
                "FROM numbered), context AS (SELECT *, max(CASE WHEN {tpres} THEN {qcalc} END) OVER (ORDER BY "
                "{qcalc} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {qp}, min(CASE WHEN {tpres} THEN "
                "{qcalc} END) OVER (ORDER BY {qcalc} DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS "
                "{qn}, {lv_e} AS {qlv}, {rv_e} AS {qrv}, {lc_e} AS {qlc}, {rc_e} AS {qrc} FROM ordered), weighted "
                "AS (SELECT *, {w_e} AS {qw} FROM context) SELECT * EXCLUDE ({excl}) REPLACE ({rep} AS {qt}) FROM "
                "weighted ORDER BY {qo}')"
            ),
        ],
    )


def _add_drop_duplicates_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "drop_duplicates",
        [
            "def drop_duplicates(frame, columns, keep):",
            '    """Drop duplicate rows while preserving original row order and values."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    selected = list(columns) if columns else list(frame.columns)",
            "    if not selected:",
            "        return frame",
            "    used = {c.casefold() for c in [*frame.columns, *selected]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    qo, qr, qc = unique('dupe_order'), unique('dupe_rank'), unique('dupe_count')",
            "    part = ', '.join(ident(c) for c in selected)",
            "    direction = 'DESC' if keep == 'last' else 'ASC'",
            "    pred = f'{qc} = 1' if keep == 'none' else f'{qr} = 1'",
            (
                "    return run_query(frame, f'WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS "
                "{qo} FROM ow), ranked AS (SELECT {qo}, row_number() OVER (PARTITION BY {part} ORDER BY {qo} "
                "{direction}) AS {qr}, count(*) OVER (PARTITION BY {part}) AS {qc} FROM numbered) SELECT n.* "
                "EXCLUDE ({qo}) FROM numbered AS n SEMI JOIN (SELECT {qo} FROM ranked WHERE {pred}) AS kept USING "
                "({qo}) ORDER BY n.{qo}')"
            ),
        ],
    )


def _add_mark_duplicates_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "mark_duplicates",
        [
            "def mark_duplicates(frame, columns, target):",
            '    """Add a boolean column flagging rows that share duplicate key values."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    if target.casefold() in {c.casefold() for c in cols}:",
            "        raise ValueError('Mark duplicates would create DuckDB column names that differ only by case.')",
            "    used = {c.casefold() for c in [*cols, *columns, target]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    qo, qf = unique('dupe_order'), unique('dupe_flag')",
            "    part = ', '.join(ident(c) for c in columns)",
            (
                "    return run_query(frame, f'WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS "
                "{qo} FROM ow), membership AS (SELECT {qo}, count(*) OVER (PARTITION BY {part}) > 1 AS {qf} FROM "
                "numbered) SELECT n.* EXCLUDE ({qo}), m.{qf} AS {ident(target)} FROM numbered n JOIN membership m "
                "USING ({qo}) ORDER BY n.{qo}')"
            ),
        ],
    )


def _add_one_hot_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    _add_sql_literal_helper(script)
    script.add_helper(
        "one_hot_encode",
        [
            "def one_hot_encode(frame, columns, separator, drop_original):",
            '    """Create 0/1 indicator columns for each distinct non-null value."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    generated = []",
            "    for col in columns:",
            "        q = ident(col)",
            (
                "        valid = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if types[col].lower() in "
                "('float', 'double', 'real') else f'{q} IS NOT NULL'"
            ),
            (
                '        rows = run_query(frame, f"SELECT DISTINCT {q} FROM ow WHERE {valid} AND CAST({q} AS '
                "VARCHAR) <> '' ORDER BY CAST({q} AS VARCHAR)\").fetchall()"
            ),
            "        generated.extend((col, row[0], f'{col}{separator}{row[0]}') for row in rows)",
            "    generated.sort(key=lambda item: item[2])",
            "    base = [c for c in cols if not drop_original or c not in columns]",
            "    names = [name for _, _, name in generated]",
            "    collisions = sorted((set(base) & set(names)) | {n for n, c in Counter(names).items() if c > 1})",
            "    if collisions:",
            (
                "        raise ValueError('One-hot encoding would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if len({n.casefold() for n in [*base, *names]}) != len(base) + len(names):",
            "        raise ValueError('One-hot encoding would create DuckDB column names that differ only by case.')",
            (
                "    projs = [ident(c) for c in base] + [f'CAST(CASE WHEN {ident(c)} IS NOT DISTINCT FROM "
                "{sql_literal(v)} THEN 1 ELSE 0 END AS TINYINT) AS {ident(n)}' for c, v, n in generated]"
            ),
            "    if not projs:",
            "        raise ValueError('DuckDB cannot represent a dataframe with zero columns.')",
            "    return run_query(frame, 'SELECT ' + ', '.join(projs) + ' FROM ow')",
        ],
    )


def _add_multi_label_helper(script: GeneratedScript) -> None:
    script.add_import("from collections import Counter")
    _add_sql_literal_helper(script)
    script.add_helper(
        "multi_label_binarize",
        [
            "def multi_label_binarize(frame, column, delimiter, prefix, drop_original):",
            '    """Split delimited labels and create one 0/1 indicator column per distinct label."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    cols = [str(c) for c in frame.columns]",
            "    q, dlit = 'ow.' + ident(column), sql_literal(delimiter)",
            (
                '    rows = run_query(frame, f"SELECT DISTINCT values.label FROM ow, unnest(string_split(CAST({q} '
                "AS VARCHAR), {dlit})) AS values(label) WHERE values.label IS NOT NULL AND values.label <> '' "
                'ORDER BY values.label").fetchall()'
            ),
            "    labels = [str(r[0]) for r in rows]",
            "    base = [c for c in cols if not drop_original or c != column]",
            "    names = [prefix + label for label in labels]",
            "    collisions = sorted((set(base) & set(names)) | {n for n, c in Counter(names).items() if c > 1})",
            "    if collisions:",
            (
                "        raise ValueError('Multi-label binarization would create duplicate column names: ' + ', "
                "'.join(collisions))"
            ),
            "    if len({n.casefold() for n in [*base, *names]}) != len(base) + len(names):",
            (
                "        raise ValueError('Multi-label binarization would create DuckDB column names that differ "
                "only by case.')"
            ),
            (
                '    projs = [ident(c) for c in base] + [f"CAST(list_contains(string_split(coalesce(CAST({q} AS '
                "VARCHAR), ''), {dlit}), {sql_literal(lbl)}) AS TINYINT) AS {ident(n)}\" for lbl, n in zip(labels, "
                "names, strict=True)]"
            ),
            "    if not projs:",
            "        raise ValueError('DuckDB cannot represent a dataframe with zero columns.')",
            "    return run_query(frame, 'SELECT ' + ', '.join(projs) + ' FROM ow')",
        ],
    )


def _add_pivot_longer_helper(script: GeneratedScript) -> None:
    script.add_helper(
        "pivot_longer",
        [
            "def pivot_longer(frame, selected, label_col, value_col):",
            '    """Unpivot selected same-typed columns into label and value columns."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def fold(val):",
            '        """Fold ASCII letters and eszett for case-insensitive column checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in val)"
            ),
            "    cols = [str(c) for c in frame.columns]",
            "    outputs = [label_col, value_col]",
            (
                "    if len({fold(n) for n in outputs}) != 2 or any(fold(n) in {fold(c) for c in cols} for n in "
                "outputs) or len({n.casefold() for n in outputs}) != 2 or any(n.casefold() in {c.casefold() for c "
                "in cols} for n in outputs):"
            ),
            "        raise ValueError('Pivot longer would create duplicate or case-colliding DuckDB column names.')",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    if any(types[c] != types[selected[0]] for c in selected[1:]):",
            "        raise ValueError('Pivot-longer columns must have one exactly compatible DuckDB type.')",
            "    row_count = int(frame.aggregate('count(*)').limit(1).fetchall()[0][0])",
            "    if row_count and row_count > 2147483647 // len(selected):",
            "        raise ValueError('Pivot longer would exceed the portable 2,147,483,647-row limit.')",
            "    used = {c.casefold() for c in [*cols, *outputs]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    src_ord, piv_ord = unique('pivot_src'), unique('pivot_ord')",
            "    keep = [c for c in cols if c not in set(selected)]",
            "    branches = []",
            "    for idx, col in enumerate(selected):",
            '        lit = "\'" + col.replace("\'", "\'\'") + "\'"',
            (
                "        projs = [ident(c) for c in keep] + [f'{lit} AS {ident(label_col)}', f'{ident(col)} AS "
                "{ident(value_col)}', f'{idx} AS {piv_ord}', src_ord]"
            ),
            "        branches.append('SELECT ' + ', '.join(projs) + ' FROM pivot_source')",
            (
                "    return run_query(frame, f'WITH pivot_source AS (SELECT *, row_number() OVER () - 1 AS "
                "{src_ord} FROM ow), pivot_rows AS (' + ' UNION ALL '.join(branches) + f') SELECT * EXCLUDE "
                "({piv_ord}, {src_ord}) FROM pivot_rows ORDER BY {piv_ord}, {src_ord}')"
            ),
        ],
    )


def _add_pivot_wider_helper(script: GeneratedScript) -> None:
    _add_sql_literal_helper(script)
    script.add_helper(
        "pivot_wider",
        [
            "def pivot_wider(frame, names_from, values_from, output_pairs):",
            '    """Pivot unique key-value rows into explicit typed output columns."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def fold(val):",
            '        """Fold ASCII letters and eszett for case-insensitive column checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in val)"
            ),
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    identifiers = [c for c in cols if c not in {names_from, values_from}]",
            "    out_vals = [v for v, _ in output_pairs]",
            "    out_names = [n for _, n in output_pairs]",
            (
                "    if len({fold(n) for n in out_names}) != len(out_names) or any(fold(n) in {fold(i) for i in "
                "identifiers} for n in out_names) or len({n.casefold() for n in out_names}) != len(out_names) or "
                "any(n.casefold() in {i.casefold() for i in identifiers} for n in out_names):"
            ),
            (
                "        raise ValueError('Pivot wider would create a DuckDB column name that is not uniquely "
                "addressable.')"
            ),
            "    if types[names_from].upper() != 'VARCHAR' and not types[names_from].upper().startswith('ENUM('):",
            "        raise ValueError('Pivot-wider namesFrom must be a DuckDB text or enum column.')",
            "    def id_expr(name):",
            '        """Normalize one identifier column into a case-sensitive scalar group key."""',
            "        rt = types[name].lower()",
            (
                "        if rt.endswith(']') or rt.startswith(('list', 'array', 'struct', 'map', 'union')) or not "
                "any(tok in rt for tok in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', 'utinyint', "
                "'usmallint', 'uinteger', 'ubigint', 'decimal', 'float', 'double', 'real', 'bool', 'timestamp', "
                "'date', 'interval', 'blob', 'bit', 'varchar', 'char', 'enum', 'uuid')):"
            ),
            (
                "            raise ValueError('Pivot wider identifier columns must use the portable group-key "
                "scalar family.')"
            ),
            "        q = ident(name)",
            (
                "        v = f'({q} IS NOT NULL AND NOT system.main.isnan({q}))' if rt in ('float', 'double', "
                "'real') else f'{q} IS NOT NULL'"
            ),
            "        g = f'encode({q})' if rt in ('varchar', 'char') or rt.startswith(('varchar(', 'char(')) else q",
            "        return f'CASE WHEN {v} THEN {g} ELSE NULL END'",
            "    id_exprs = [id_expr(i) for i in identifiers]",
            "    nkey = f'encode(CAST({ident(names_from)} AS VARCHAR))'",
            "    allowed = ', '.join(f'encode({sql_literal(v)})' for v in out_vals)",
            (
                "    if run_query(frame, f'SELECT 1 FROM ow WHERE {ident(names_from)} IS NULL OR {nkey} NOT IN "
                "({allowed}) LIMIT 1').fetchall():"
            ),
            (
                "        raise ValueError('Pivot wider namesFrom values must be present and match one declared "
                "typed key.')"
            ),
            "    used = {c.casefold() for c in [*cols, *out_names, values_from]}",
            "    def unique(base):",
            '        """Return a case-insensitively unique temporary name."""',
            "        cand = base",
            "        while cand.casefold() in used:",
            "            cand += '_'",
            "        used.add(cand.casefold())",
            "        return ident(cand)",
            "    sord, gmark = unique('pw_ord'), unique('pw_grp')",
            "    ikeys = [unique(f'pw_id_{i}') for i in range(len(identifiers))]",
            "    nk = unique('pw_nkey')",
            (
                "    norm_proj = ', '.join([f'{e} AS {k}' for e, k in zip(id_exprs, ikeys, strict=True)] + "
                "[f'{nkey} AS {nk}'])"
            ),
            "    dup_cols = ', '.join([*ikeys, nk])",
            (
                "    if run_query(frame, f'WITH normalized AS (SELECT {norm_proj} FROM ow) SELECT 1 FROM "
                "normalized GROUP BY {dup_cols} HAVING count(*) > 1 LIMIT 1').fetchall():"
            ),
            (
                "        raise ValueError('Pivot wider found duplicate identifier-and-key rows; aggregation is not "
                "supported.')"
            ),
            "    gcols = ', '.join(ikeys) if ikeys else gmark",
            (
                "    src_proj = '*' + (', ' + ', '.join(f'{e} AS {k}' for e, k in zip(id_exprs, ikeys, "
                "strict=True)) if id_exprs else '') + f', {nkey} AS {nk}' + (f', 0 AS {gmark}' if not identifiers "
                "else '') + f', row_number() OVER () - 1 AS {sord}'"
            ),
            (
                "    projs = [f'first(CASE WHEN {ident(n)} IS NOT NULL' + (f' AND NOT "
                "system.main.isnan({ident(n)})' if types[n].lower() in ('float', 'double', 'real') else '') + f' "
                "THEN {ident(n)} ELSE NULL END ORDER BY {sord}) AS {ident(n)}' for n in identifiers]"
            ),
            (
                "    projs += [f'first({ident(values_from)}) FILTER (WHERE {nk} = encode({sql_literal(v)})) AS "
                "{ident(n)}' for v, n in output_pairs]"
            ),
            "    projs.append(f'min({sord}) AS {sord}')",
            (
                "    return run_query(frame, f'WITH pivot_source AS (SELECT {src_proj} FROM ow), pivot_rows AS "
                "(SELECT ' + ', '.join(projs) + f' FROM pivot_source GROUP BY {gcols}) SELECT * EXCLUDE ({sord}) "
                "FROM pivot_rows ORDER BY {sord}')"
            ),
        ],
    )


def _add_window_function_helper(script: GeneratedScript) -> None:
    if "window_function_query" in script.helpers:
        return
    import inspect
    import textwrap

    from . import _duckdb_window_helpers

    source = inspect.getsource(_duckdb_window_helpers.window_function_query)
    script.add_helper("window_function_query", textwrap.dedent(source).splitlines())


def _add_join_helpers(script: GeneratedScript, join_type: str, *, has_custom_code: bool) -> None:
    used_types: set[str] = getattr(script, "_join_types", set())
    used_types = used_types | {join_type}
    script._join_types = used_types  # type: ignore[attr-defined]
    _add_run_query_helper(script, has_custom_code=has_custom_code)
    has_semi = bool(used_types & {"semi", "anti"})
    has_match = bool(used_types - {"semi", "anti"})
    has_coalesce = bool(used_types & {"right", "full"})
    lines = [
        "def join_rows(frame, right_query, join_type, keys, outputs, run_query):",
        '    """Join a right SQL source onto frame by typed keys with deterministic order."""',
        "    def q(name):",
        '        """Quote one DuckDB SQL identifier."""',
        "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
        "    def fam(raw):",
        '        """Map a DuckDB type name to its join semantic family."""',
        "        lo = str(raw).strip().lower()",
        "        if lo.endswith(']'): return 'list'",
        "        b = lo.split('(', 1)[0].strip()",
        "        if b.startswith(('struct', 'map', 'union')): return 'struct'",
        (
            "        if any(t in b for t in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', 'utinyint', "
            "'usmallint', 'uinteger', 'ubigint', 'uhugeint')): return 'integer'"
        ),
        "        if 'decimal' in b: return 'decimal'",
        "        if any(t in b for t in ('float', 'double', 'real')): return 'float'",
        "        if 'bool' in b: return 'boolean'",
        "        if 'timestamp' in b: return 'datetime'",
        "        if b == 'date': return 'date'",
        "        if 'interval' in b: return 'duration'",
        "        if b in ('blob', 'bit'): return 'binary'",
        "        return 'string' if any(t in b for t in ('varchar', 'char', 'enum', 'uuid')) else 'unknown'",
        "    def int_type(a, b):",
        '        """Choose a DuckDB integer type holding both signed/unsigned ranges."""',
        (
            "        w = {'tinyint': (8, True), 'smallint': (16, True), 'integer': (32, True), 'bigint': (64, "
            "True), 'hugeint': (128, True), 'utinyint': (8, False), 'usmallint': (16, False), 'uinteger': (32, "
            "False), 'ubigint': (64, False), 'uhugeint': (128, False)}"
        ),
        "        la, lb = str(a).strip().lower(), str(b).strip().lower()",
        "        if la == lb: return str(a)",
        "        ab, asg = w.get(la, (64, True))",
        "        bb, bsg = w.get(lb, (64, True))",
        "        sg = asg or bsg",
        (
            "        bits = max(ab, bb, (ab if asg else ab + 1) if sg and not (asg and bsg) else 0, (bb if bsg "
            "else bb + 1) if sg and not (asg and bsg) else 0)"
        ),
        (
            "        ns = ('TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT') if sg else ('UTINYINT', "
            "'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT')"
        ),
        "        return ns[next((i for i, lim in enumerate((8, 16, 32, 64)) if bits <= lim), 4)]",
        "    left = [(str(n), str(t)) for n, t in zip(frame.columns, frame.types)]",
        "    probe = run_query(frame, f'SELECT * FROM ({right_query}) AS ow_jp LIMIT 0')",
        "    lmap, rmap = dict(left), {str(n): str(t) for n, t in zip(probe.columns, probe.types)}",
        "    lnames = [n for n, _ in left]",
        "    kplan = []",
        "    for ln, rn in keys:",
        "        if ln not in lmap or rn not in rmap or fam(lmap[ln]) != fam(rmap[rn]):",
        "            raise ValueError(f'Key columns {ln!r} and {rn!r} must exist and have the same type.')",
        "        fk = fam(lmap[ln])",
        (
            "        cm = 'VARCHAR' if fk == 'string' else int_type(lmap[ln], rmap[rn]) if fk == 'integer' else "
            "'BOOLEAN' if fk == 'boolean' else 'DATE'"
        ),
        "        kplan.append((ln, rn, cm))",
        "    used = {n.casefold() for n in [*lnames, *rmap, *(o for _, o in outputs)]}",
        "    lp = '_join_lpos'",
        "    while lp.casefold() in used: lp += '_'",
        "    rp = '_join_rpos'",
        "    while rp.casefold() in used or rp.casefold() == lp.casefold(): rp += '_'",
        "    lks = [f'_join_lk_{i}' for i in range(len(kplan))]",
        "    rks = [f'_join_rk_{i}' for i in range(len(kplan))]",
        (
            "    lproj = [f'row_number() OVER () AS {q(lp)}', *[f'ow.{q(n)} AS {q(n)}' for n in lnames], "
            "*[f'CAST(ow.{q(ln)} AS {cm}) AS {q(lk)}' for (ln, _, cm), lk in zip(kplan, lks)]]"
        ),
        "    rneed = list(dict.fromkeys([rn for _, rn, _ in kplan] + [rn for rn, _ in outputs]))",
        (
            "    rproj = [f'row_number() OVER () AS {q(rp)}', *[f'right_src.{q(n)} AS {q(n)}' for n in rneed], "
            "*[f'CAST(right_src.{q(rn)} AS {cm}) AS {q(rk)}' for (_, rn, cm), rk in zip(kplan, rks)]]"
        ),
        "    cond = ' AND '.join(f'l.{q(lk)} = r.{q(rk)}' for lk, rk in zip(lks, rks))",
        (
            "    ctes = f\"WITH ls AS (SELECT {', '.join(lproj)} FROM ow), rs AS (SELECT {', '.join(rproj)} FROM "
            '({right_query}) AS right_src)"'
        ),
    ]
    if has_semi:
        cond_line = "if join_type in ('semi', 'anti'):" if has_match else None
        ind = "        " if cond_line else "    "
        if cond_line:
            lines.append(f"    {cond_line}")
        lines.extend(
            [
                f"{ind}ex = 'EXISTS' if join_type == 'semi' else 'NOT EXISTS'",
                f"{ind}proj = ', '.join(f'l.{{q(n)}} AS {{q(n)}}' for n in lnames)",
                (
                    f"{ind}return run_query(frame, f'{{ctes}} SELECT {{proj}} FROM ls AS l WHERE {{ex}} (SELECT "
                    f"1 FROM rs AS r WHERE {{cond}}) ORDER BY l.{{q(lp)}}')"
                ),
            ]
        )
    if has_match:
        lines.extend(
            [
                "    lchk = ' AND '.join(f'l.{q(lk)} IS NOT NULL' for lk in lks)",
                "    rchk = ' AND '.join(f'r.{q(rk)} IS NOT NULL' for rk in rks)",
                "    lgb = ', '.join(f'l.{q(lk)} AS {q(f\"__k{i}\")}' for i, lk in enumerate(lks))",
                "    rgb = ', '.join(f'r.{q(rk)} AS {q(f\"__k{i}\")}' for i, rk in enumerate(rks))",
                "    kn = ', '.join(q(f'__k{i}') for i in range(len(kplan)))",
                "    kc = ' AND '.join(f'lf.{q(f\"__k{i}\")} = rf.{q(f\"__k{i}\")}' for i in range(len(kplan)))",
                (
                    '    sum_sql = f"{ctes}, lf AS (SELECT {lgb}, COUNT(*) AS lc FROM ls AS l WHERE {lchk} '
                    "GROUP BY {kn}), rf AS (SELECT {rgb}, COUNT(*) AS rc FROM rs AS r WHERE {rchk} GROUP BY {kn})"
                    " SELECT (SELECT COUNT(*) FROM ls), (SELECT COUNT(*) FROM rs), COALESCE((SELECT SUM(lf.lc * "
                    "rf.rc) FROM lf INNER JOIN rf ON {kc}), 0), COALESCE((SELECT SUM(lf.lc) FROM lf INNER JOIN "
                    'rf ON {kc}), 0), COALESCE((SELECT SUM(rf.rc) FROM lf INNER JOIN rf ON {kc}), 0)"'
                ),
                (
                    "    lrows, rrows, pairs, mleft, mright = (int(v or 0) for v in run_query(frame, sum_sql)"
                    ".fetchall()[0])"
                ),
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
                    "    kw = {'inner': 'INNER JOIN', 'left': 'LEFT JOIN', 'right': 'RIGHT JOIN', 'full': 'FULL "
                    "OUTER JOIN'}[join_type]"
                ),
            ]
        )
        if has_coalesce:
            lines.extend(
                [
                    "    kmap = {ln: (rn, cm) for ln, rn, cm in kplan}",
                    (
                        "    oexprs = [f'COALESCE(CAST(l.{q(n)} AS {kmap[n][1]}), CAST(r.{q(kmap[n][0])} AS "
                        "{kmap[n][1]})) AS {q(n)}' if join_type in ('right', 'full') and n in kmap else f'l.{q(n)"
                        "} AS {q(n)}' for n in lnames]"
                    ),
                ]
            )
        else:
            lines.append("    oexprs = [f'l.{q(n)} AS {q(n)}' for n in lnames]")
        lines.extend(
            [
                "    oexprs += [f'r.{q(rn)} AS {q(out)}' for rn, out in outputs]",
                (
                    "    oexprs += [f'CASE WHEN l.{q(lp)} IS NOT NULL THEN l.{q(lp)} ELSE {lrows} + r.{q(rp)} "
                    'END AS "_join_sort_l"\', f\'COALESCE(r.{q(rp)}, -1) AS "_join_sort_r"\']'
                ),
                "    outer = ', '.join(q(n) for n in [*lnames, *(out for _, out in outputs)])",
                (
                    "    return run_query(frame, f\"{ctes} SELECT {outer} FROM (SELECT {', '.join(oexprs)} FROM "
                    'ls AS l {kw} rs AS r ON {cond}) AS joined_rows ORDER BY \\"_join_sort_l\\", \\"_join_sort_r\\"")'
                ),
            ]
        )
    script.helpers["join_rows"] = lines


def _add_append_helpers(script: GeneratedScript, *, has_custom_code: bool) -> None:
    if "append_rows" in script.helpers:
        return
    _add_run_query_helper(script, has_custom_code=has_custom_code)
    script.add_helper(
        "append_rows",
        [
            "def append_rows(frame, right_query, run_query):",
            '    """Append rows from a SQL source after frame with exact names and strict widening."""',
            "    def q(name):",
            '        """Quote one DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def fam(raw):",
            '        """Map a DuckDB type name to its append semantic family."""',
            "        lo = str(raw).strip().lower()",
            "        if lo.endswith(']'): return 'list'",
            "        b = lo.split('(', 1)[0].strip()",
            "        if b.startswith(('struct', 'map', 'union')): return 'struct'",
            (
                "        if any(t in b for t in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', "
                "'utinyint', 'usmallint', 'uinteger', 'ubigint', 'uhugeint')): return 'integer'"
            ),
            "        if 'decimal' in b: return 'decimal'",
            "        if any(t in b for t in ('float', 'double', 'real')): return 'float'",
            "        if 'bool' in b: return 'boolean'",
            "        if 'timestamp' in b: return 'datetime'",
            "        if b == 'date': return 'date'",
            "        if 'interval' in b: return 'duration'",
            "        if b in ('blob', 'bit'): return 'binary'",
            "        return 'string' if any(t in b for t in ('varchar', 'char', 'enum', 'uuid')) else 'unknown'",
            "    def int_type(a, b):",
            '        """Choose a DuckDB integer type holding both signed/unsigned ranges."""',
            (
                "        w = {'tinyint': (8, True), 'smallint': (16, True), 'integer': (32, True), 'bigint': (64,"
                " True), 'hugeint': (128, True), 'utinyint': (8, False), 'usmallint': (16, False), 'uinteger': "
                "(32, False), 'ubigint': (64, False), 'uhugeint': (128, False)}"
            ),
            "        la, lb = str(a).strip().lower(), str(b).strip().lower()",
            "        if la == lb: return str(a)",
            "        ab, asg = w.get(la, (64, True))",
            "        bb, bsg = w.get(lb, (64, True))",
            "        sg = asg or bsg",
            (
                "        bits = max(ab, bb, (ab if asg else ab + 1) if sg and not (asg and bsg) else 0, (bb if "
                "bsg else bb + 1) if sg and not (asg and bsg) else 0)"
            ),
            (
                "        ns = ('TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT') if sg else ('UTINYINT', "
                "'USMALLINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT')"
            ),
            "        return ns[next((i for i, lim in enumerate((8, 16, 32, 64)) if bits <= lim), 4)]",
            "    probe = run_query(frame, f'SELECT * FROM ({right_query}) AS append_probe LIMIT 1')",
            "    rnames, rtypes = [str(n) for n in probe.columns], [str(t) for t in probe.types]",
            "    left = [(str(n), str(t)) for n, t in zip(frame.columns, frame.types)]",
            "    lmap, rmap = dict(left), dict(zip(rnames, rtypes))",
            "    ordered = [*[n for n, _ in left], *(n for n in rnames if n not in lmap)]",
            "    if len({n.casefold() for n in ordered}) != len(ordered):",
            "        raise ValueError('DuckDB cannot safely address columns whose names differ only by case.')",
            "    rempty = not probe.fetchall()",
            (
                "    canon = {'string': 'VARCHAR', 'float': 'DOUBLE', 'boolean': 'BOOLEAN', 'date': 'DATE', "
                "'duration': 'INTERVAL', 'binary': 'BLOB'}"
            ),
            "    plan = []",
            "    for n in ordered:",
            "        lr, rr = lmap.get(n), rmap.get(n)",
            "        if rempty and lr is not None:",
            "            plan.append((n, lr, lr, rr)); continue",
            "        lk, rk = (fam(lr) if lr else None), (fam(rr) if rr else None)",
            "        if lr is None or rr is None:",
            "            tgt = lr or rr",
            "        elif lk == rk and lk != 'unknown':",
            "            tgt = lr if lr == rr else int_type(lr, rr) if lk == 'integer' else canon.get(lk, lr)",
            "        elif {lk, rk} == {'integer', 'float'}:",
            "            tgt = 'DOUBLE'",
            "        else:",
            "            raise ValueError(f'Can\\'t append column {n!r}: incompatible types {lk} and {rk}.')",
            "        plan.append((n, tgt, lr, rr))",
            "    if rempty:",
            (
                "        exprs = [f'CAST(NULL AS {t}) AS {q(n)}' if lr is None else (f'ow.{q(n)} AS {q(n)}' if "
                "lr == t else f'CAST(ow.{q(n)} AS {t}) AS {q(n)}') for n, t, lr, _ in plan]"
            ),
            "        return run_query(frame, 'SELECT ' + ', '.join(exprs) + ' FROM ow')",
            (
                "    lexprs = [f'CAST(NULL AS {t}) AS {q(n)}' if lr is None else (f'ow.{q(n)} AS {q(n)}' if lr "
                "== t else f'CAST(ow.{q(n)} AS {t}) AS {q(n)}') for n, t, lr, _ in plan]"
            ),
            (
                "    rexprs = [f'CAST(NULL AS {t}) AS {q(n)}' if rr is None else (f'append_right.{q(n)} AS {q(n)}' "
                "if rr == t else f'CAST(append_right.{q(n)} AS {t}) AS {q(n)}') for n, t, _, rr in plan]"
            ),
            "    outer = ', '.join(q(n) for n, _, _, _ in plan)",
            "    lsel = ', '.join([*lexprs, '0 AS \"_append_src\"', 'row_number() OVER () AS \"_append_pos\"'])",
            "    rsel = ', '.join([*rexprs, '1 AS \"_append_src\"', 'row_number() OVER () AS \"_append_pos\"'])",
            (
                "    return run_query(frame, f'SELECT {outer} FROM (SELECT {lsel} FROM ow UNION ALL SELECT "
                '{rsel} FROM ({right_query}) AS append_right) AS appended ORDER BY "_append_src", "_append_pos"\')'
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
            (
                "    raise ValueError(f'Live dataframe {name!r} is not available. "
                "Run the cell that defines it, then try again.')"
            ),
        ],
    )


def _add_lookup_columns_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_helper(
        "lookup_columns",
        [
            "def lookup_columns(frame, path, lookup_sql, keys, outputs):",
            '    """Append looked-up columns from a DuckDB-readable file while enforcing unique keys."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def family(raw):",
            '        """Map a DuckDB type name to its semantic lookup family."""',
            "        lo = raw.lower()",
            "        if re.search(r'\\[\\d*\\]$', lo) or lo.startswith(('list', 'array')):",
            "            return 'list'",
            "        base = lo.split('(', 1)[0]",
            "        if base.startswith(('struct', 'map', 'union')):",
            "            return 'struct'",
            (
                "        if any(t in base for t in ('tinyint', 'smallint', 'integer', 'bigint', 'hugeint', "
                "'utinyint', 'usmallint', 'uinteger', 'ubigint')):"
            ),
            "            return 'integer'",
            "        if 'decimal' in base:",
            "            return 'decimal'",
            "        if any(t in base for t in ('float', 'double', 'real')):",
            "            return 'float'",
            "        if 'bool' in base:",
            "            return 'boolean'",
            "        if 'timestamp' in base:",
            "            return 'datetime'",
            "        if base == 'date':",
            "            return 'date'",
            "        if 'interval' in base:",
            "            return 'duration'",
            "        if base in ('blob', 'bit'):",
            "            return 'binary'",
            "        if any(t in base for t in ('varchar', 'char', 'enum', 'uuid')):",
            "            return 'string'",
            "        return 'unknown'",
            "    def fold(name):",
            '        """Fold ASCII letters and eszett for case-insensitive column checks."""',
            (
                "        return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in ('\\u00df', '\\u1e9e') "
                "else c for c in name)"
            ),
            "    try:",
            "        desc = run_query(frame, 'SELECT * FROM ' + lookup_sql + ' AS lk LIMIT 0')",
            "    except Exception as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    cols = [str(c) for c in frame.columns]",
            "    types = {c: str(t) for c, t in zip(cols, frame.types, strict=True)}",
            "    ltypes = {str(n): str(t) for n, t in zip(desc.columns, desc.types, strict=True)}",
            "    labels = {'string': 'text', 'boolean': 'Boolean'}",
            "    copyable = {'string', 'integer', 'float', 'decimal', 'boolean', 'date', 'datetime', 'duration'}",
            "    for col, _ in keys:",
            "        ct = family(types[col])",
            "        if ct not in ('string', 'integer', 'boolean', 'date'):",
            (
                "            raise ValueError(f'Look up columns can match text, integer, Boolean or date keys, not "
                "{ct} column {col!r}.')"
            ),
            "    for name in [k[1] for k in keys] + [o[0] for o in outputs]:",
            "        if name not in ltypes:",
            "            raise ValueError(f'The lookup file has no column named {name!r}.')",
            "    for col, lcol in keys:",
            "        ct, lt = family(types[col]), family(ltypes[lcol])",
            "        if lt != ct:",
            (
                "            raise ValueError(f\"Can't match {col!r} ({labels.get(ct, ct)}) with lookup column "
                '{lcol!r} ({labels.get(lt, lt)}). Key columns must have the same type.")'
            ),
            "    for name, _ in outputs:",
            "        lt = family(ltypes[name])",
            "        if lt not in copyable:",
            '            raise ValueError(f"Lookup column {name!r} holds {lt} values, which can\'t be added.")',
            "    existing = {fold(c): c for c in cols}",
            "    for _, new_col in outputs:",
            "        if fold(new_col) in existing:",
            (
                "            raise ValueError(f'Look up columns would add {new_col!r}, but the data already has a "
                "column named {existing[fold(new_col)]!r}.')"
            ),
            "        existing[fold(new_col)] = new_col",
            "    order = 'lookup_order'",
            "    while order.casefold() in {c.casefold() for c in cols}:",
            "        order += '_'",
            "    matches, conds, pres = [], [], []",
            "    for idx, (col, name) in enumerate(keys):",
            "        lt, rt = types[col], ltypes[name]",
            "        lv, rv = 'lk_l.' + ident(col), ident(name)",
            "        if family(lt) == 'string':",
            "            lv, rv = f'CAST({lv} AS VARCHAR)', f'CAST({rv} AS VARCHAR)'",
            "        elif lt != rt and family(lt) == 'integer':",
            "            pair = (lt.upper(), rt.upper())",
            (
                "            tgt = 'UHUGEINT' if 'UHUGEINT' in pair and all(x.startswith('U') for x in pair) else "
                "'HUGEINT'"
            ),
            "            lv, rv = f'CAST({lv} AS {tgt})', f'CAST({rv} AS {tgt})'",
            "        m = ident(f'lk_m_{idx}')",
            "        matches.append(f'{rv} AS {m}')",
            "        pres.append(f'{rv} IS NOT NULL')",
            "        conds.append(f'{lv} = lk_r.{m}')",
            "    vals = [f'{ident(name)} AS {ident(f\"lk_v_{idx}\")}' for idx, (name, _) in enumerate(outputs)]",
            (
                "    lrows = 'SELECT ' + ', '.join(matches + vals) + ' FROM ' + lookup_sql + ' AS lk WHERE ' + ' "
                "AND '.join(pres)"
            ),
            "    mnames = ', '.join(ident(f'lk_m_{idx}') for idx in range(len(keys)))",
            (
                "    rep = run_query(frame, f'SELECT {mnames} FROM (SELECT *, system.main.count(*) OVER (PARTITION "
                "BY {mnames}) AS cnt FROM (SELECT *, system.main.row_number() OVER () AS rn FROM ({lrows}) AS r) "
                "AS n) AS c WHERE cnt > 1 ORDER BY rn LIMIT 1').fetchall()"
            ),
            "    if rep:",
            "        def spell(v):",
            '            """Format one duplicate key value for the lookup error message."""',
            "            if isinstance(v, bool):",
            "                return 'true' if v else 'false'",
            "            if isinstance(v, str):",
            "                return '\"' + v.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"') + '\"'",
            "            return str(v)",
            "        where = ' and '.join(f'{k[1]} = {spell(v)}' for k, v in zip(keys, rep[0], strict=True))",
            (
                "        raise ValueError(f'The lookup file has more than one row where {where}. Each key must "
                "match at most one row.')"
            ),
            (
                "    added = ', '.join(f'lk_r.{ident(f\"lk_v_{idx}\")} AS {ident(nc)}' for idx, (_, nc) in "
                "enumerate(outputs))"
            ),
            "    qord = ident(order)",
            (
                "    return run_query(frame, f'SELECT lk_l.* EXCLUDE ({qord}), {added} FROM (SELECT *, "
                "system.main.row_number() OVER () AS {qord} FROM ow) AS lk_l LEFT JOIN ({lrows}) AS lk_r ON ' + ' "
                "AND '.join(conds) + f' ORDER BY lk_l.{qord}')"
            ),
        ],
    )


def _add_replace_matches_helper(script: GeneratedScript) -> None:
    script.add_import("import re")
    script.add_helper(
        "replace_matches",
        [
            "def replace_matches(frame, column, pattern, replacement, whole_cell, row=None):",
            '    """Replace matching display text in one DuckDB column and parse values back."""',
            "    def ident(name):",
            '        """Quote a DuckDB SQL identifier."""',
            "        return '\"' + str(name).replace('\"', '\"\"') + '\"'",
            "    def lit(text):",
            '        """Quote a SQL string literal."""',
            '        return "\'" + text.replace("\'", "\'\'") + "\'"',
            "    cols = [str(c) for c in frame.columns]",
            "    raw = str(frame.types[cols.index(column)])",
            "    upper = raw.upper()",
            "    q = ident(column)",
            "    tname = 'replace_text'",
            "    while tname.casefold() in {c.casefold() for c in cols}:",
            "        tname += '_'",
            "    qt = ident(tname)",
            (
                "    bounds = {'TINYINT': (-128, 127), 'SMALLINT': (-32768, 32767), 'INTEGER': (-2147483648, "
                "2147483647), 'BIGINT': (-(2**63), 2**63 - 1), 'HUGEINT': (-(2**127), 2**127 - 1), 'UTINYINT': (0, "
                "255), 'USMALLINT': (0, 65535), 'UINTEGER': (0, 2**32 - 1), 'UBIGINT': (0, 2**64 - 1), 'UHUGEINT': "
                "(0, 2**128 - 1)}"
            ),
            (
                "    fracs = {'TIMESTAMP_S': 0, 'TIMESTAMP_MS': 3, 'TIMESTAMP': 6, 'TIMESTAMP_NS': 9, 'TIMESTAMP "
                "WITH TIME ZONE': 6}"
            ),
            "    dec = re.fullmatch(r'DECIMAL\\((\\d+),\\s*(\\d+)\\)', upper)",
            (
                "    if not (upper in {'VARCHAR', 'UUID', 'BOOLEAN', 'FLOAT', 'DOUBLE', 'DATE'} or upper in bounds "
                "or upper in fracs or dec or upper.startswith('ENUM(')):"
            ),
            '        raise ValueError(f"Replace can\'t write text back into {raw} column {column!r}.")',
            "    def build_sql(val):",
            '        """Build the changed-text, typed-value, and refusal-check SQL for val."""',
            "        if upper == 'VARCHAR':",
            "            label = val",
            "        elif upper == 'BOOLEAN':",
            "            label = f\"CASE WHEN {val} THEN 'True' WHEN NOT {val} THEN 'False' END\"",
            "        elif upper in {'FLOAT', 'DOUBLE'}:",
            "            raw_f = f'CAST({val} AS VARCHAR)'",
            (
                '            fmt_f = f"system.main.regexp_replace(system.main.regexp_replace({raw_f}, '
                "'e([+-])(\\\\d)$', 'e\\\\10\\\\2'), '^(-?\\\\d+)$', '\\\\1.0')\""
            ),
            (
                '            label = f"CASE WHEN system.main.isnan({val}) THEN NULL WHEN {val} = 0 AND '
                "system.main.signbit({val}) THEN '-0.0' WHEN {val} = 0 THEN '0.0' WHEN system.main.isinf({val}) "
                "AND {val} < 0 THEN '-Infinity' WHEN system.main.isinf({val}) THEN 'Infinity' ELSE {fmt_f} END\""
            ),
            "        elif upper == 'TIMESTAMP_NS':",
            "            ns = f'system.main.epoch_ns({val})'",
            "            sub = f'((({ns} % 1000000000) + 1000000000) % 1000000000)'",
            "            sec = f'({ns} - {sub}) // 1000000000'",
            (
                '            base_ts = f"system.main.strftime(system.main.to_timestamp({sec})::TIMESTAMP, '
                "'%Y-%m-%dT%H:%M:%S')\""
            ),
            (
                '            label = f"CASE WHEN system.main.isfinite({val}) THEN CASE WHEN {sub} = 0 THEN '
                "{base_ts} ELSE system.main.concat({base_ts}, '.', system.main.rtrim(system.main.lpad(CAST({sub} "
                "AS VARCHAR), 9, '0'), '0')) END ELSE CAST({val} AS VARCHAR) END\""
            ),
            "        elif upper == 'TIMESTAMP WITH TIME ZONE':",
            "            utc_val = f\"system.main.timezone('UTC', {val})\"",
            "            us = f'system.main.epoch_us({utc_val})'",
            (
                '            wall = f"CASE WHEN system.main.\\"%\\"({us}, 1000000) = 0 THEN '
                "system.main.strftime({utc_val}, '%Y-%m-%dT%H:%M:%S') ELSE system.main.strftime({utc_val}, "
                "'%Y-%m-%dT%H:%M:%S.%f') END\""
            ),
            (
                '            label = f"CASE WHEN system.main.isfinite({val}) THEN system.main.concat({wall}, '
                "'+00:00') ELSE CAST({val} AS VARCHAR) END\""
            ),
            "        elif upper in fracs:",
            "            us = f'system.main.epoch_us({val})'",
            (
                '            ts_txt = f"CASE WHEN system.main.\\"%\\"({us}, 1000000) = 0 THEN '
                "system.main.strftime({val}, '%Y-%m-%dT%H:%M:%S') ELSE system.main.strftime({val}, "
                "'%Y-%m-%dT%H:%M:%S.%f') END\""
            ),
            (
                "            label = f'CASE WHEN system.main.isfinite({val}) THEN {ts_txt} ELSE CAST({val} AS "
                "VARCHAR) END'"
            ),
            "        else:",
            "            label = f'CAST({val} AS VARCHAR)'",
            "        if whole_cell:",
            (
                "            ch = f'CASE WHEN system.main.regexp_full_match({label}, {lit(pattern)}) THEN "
                "{lit(replacement)} END'"
            ),
            "        else:",
            "            rw = lit(replacement.replace('\\\\', '\\\\\\\\'))",
            (
                '            ch = f"CASE WHEN system.main.regexp_matches({label}, {lit(pattern)}) THEN '
                "system.main.regexp_replace({label}, {lit(pattern)}, {rw}, 'g') END\""
            ),
            "        ch = f'CASE WHEN ({ch}) IS DISTINCT FROM ({label}) THEN {ch} END'",
            "        probs = []",
            "        if upper == 'BOOLEAN':",
            "            typed = f\"CASE system.main.lower({qt}) WHEN 'true' THEN TRUE WHEN 'false' THEN FALSE END\"",
            "            probs.append((f'{typed} IS NULL', 'True or False'))",
            "        elif upper in bounds:",
            "            typed = f'TRY_CAST({qt} AS {upper})'",
            "            lo, hi = bounds[upper]",
            "            probs.append((f\"NOT system.main.regexp_full_match({qt}, '[+-]?[0-9]+')\", 'a whole number'))",
            "            probs.append((f'{typed} IS NULL', f'a whole number from {lo} to {hi}'))",
            "        elif upper in {'FLOAT', 'DOUBLE'}:",
            "            typed = f'TRY_CAST({qt} AS {upper})'",
            (
                "            num = r'[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf("
                "?:inity)?|nan)'"
            ),
            "            probs.append((f'NOT system.main.regexp_full_match({qt}, {lit(num)})', 'a number'))",
            (
                '            probs.append((f"system.main.isinf({typed}) AND NOT '
                "system.main.contains(system.main.lower({qt}), 'inf')\", 'a number this column can store'))"
            ),
            "        elif dec:",
            "            prec, scale = int(dec.group(1)), int(dec.group(2))",
            "            typed = f'TRY_CAST({qt} AS {upper})'",
            "            dec_gram = r'[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)'",
            (
                "            probs.append((f'NOT system.main.regexp_full_match({qt}, {lit(dec_gram)})', 'a decimal "
                "number'))"
            ),
            "            places = lit(r'\\.[0-9]{' + str(scale) + r'}[0-9]*[1-9]')",
            (
                "            probs.append((f'system.main.regexp_matches({qt}, {places})', f'a decimal number with "
                "at most {scale} decimal places'))"
            ),
            "            probs.append((f'{typed} IS NULL', f'a decimal number with at most {prec} digits'))",
            "        elif upper == 'DATE':",
            (
                '            typed = f"TRY_CAST(CASE WHEN system.main.regexp_full_match({qt}, '
                "'[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}') THEN {qt} END AS DATE)\""
            ),
            "            probs.append((f'{typed} IS NULL', 'a date like 2024-01-31'))",
            "        elif upper in fracs:",
            (
                "            gram = r'^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T "
                "]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\\.([0-9]{1,9}))?)?)?(Z|[+-][0-9]{2}:[0-9]{2})?$'"
            ),
            (
                "            parts = f\"system.main.regexp_extract({qt}, {lit(gram)}, ['date', 'hour', 'minute', "
                "'second', 'fraction', 'offset'])\""
            ),
            "            def p(name, d=''):",
            '                """Extract one named regex group from the parsed timestamp struct."""',
            "                f = f\"system.main.struct_extract({parts}, '{name}')\"",
            "                return f\"COALESCE(system.main.nullif({f}, ''), '{d}')\" if d else f",
            "            digs = fracs[upper]",
            "            frac = f\"system.main.rpad({p('fraction')}, 9, '0')\"",
            (
                "            canon = f\"system.main.concat({p('date')}, ' ', {p('hour', '00')}, ':', {p('m"
                "inute', '00')}, ':', {p('second', '00')}, '.', \" + (frac if digs == 9 else "
                "f'system.main.left({frac}, 6)') + ')'"
            ),
            "            off = p('offset')",
            "            probs.append((f\"{p('date')} = ''\", 'a date and time like 2024-01-31T09:30:00'))",
            "            extra = lit('^[0-9]{' + str(digs) + '}[0-9]*[1-9]')",
            (
                "            probs.append((f'system.main.regexp_matches({frac}, {extra})', f'a time with at most "
                "{digs} decimal places' if digs else 'a time in whole seconds'))"
            ),
            "            if upper == 'TIMESTAMP WITH TIME ZONE':",
            "                probs.append((f\"{off} = ''\", 'a date and time with a UTC offset such as +00:00'))",
            "                zone = f\"CASE WHEN {off} = 'Z' THEN '+00:00' ELSE {off} END\"",
            "                typed = f'TRY_CAST(system.main.concat({canon}, {zone}) AS TIMESTAMPTZ)'",
            "            else:",
            "                probs.append((f\"{off} <> ''\", 'a date and time without a UTC offset'))",
            "                typed = f\"TRY_CAST({canon} AS {'TIMESTAMP_NS' if digs == 9 else 'TIMESTAMP'})\"",
            "                if digs < 6:",
            "                    typed = f'CAST({typed} AS {upper})'",
            "            probs.append((f'{typed} IS NULL', 'a valid date and time'))",
            "        elif upper.startswith('ENUM('):",
            "            typed = f'TRY_CAST({qt} AS {raw})'",
            "            probs.append((f'{typed} IS NULL', \"one of the column's categories\"))",
            "        elif upper == 'UUID':",
            "            typed = f'TRY_CAST({qt} AS UUID)'",
            "            probs.append((f'{typed} IS NULL', 'a UUID like 123e4567-e89b-12d3-a456-426614174000'))",
            "        else:",
            "            typed = qt",
            "        return ch, typed, probs",
            "    if row is not None:",
            "        height = int(frame.aggregate('system.main.count(*)').limit(1).fetchall()[0][0])",
            "        if not 0 <= row < height:",
            "            raise ValueError(f'Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.')",
            (
                "        distinct = f'SELECT {q} AS value FROM (SELECT {q}, row_number() OVER () AS pos FROM ow) "
                "AS n WHERE pos = {row + 1}'"
            ),
            "    elif upper in {'FLOAT', 'DOUBLE'}:",
            (
                '        distinct = f"SELECT DISTINCT {q} AS value FROM ow WHERE NOT ({q} = 0) UNION ALL SELECT '
                "CASE WHEN neg THEN CAST('-0.0' AS {upper}) ELSE CAST(0 AS {upper}) END FROM (SELECT DISTINCT "
                'system.main.signbit({q}) AS neg FROM ow WHERE {q} = 0) AS z"'
            ),
            "    else:",
            "        distinct = f'SELECT DISTINCT {q} AS value FROM ow'",
            "    ch, typed, probs = build_sql('\"value\"')",
            "    if probs:",
            "        prob = ' '.join(f'WHEN {c} THEN {i}' for i, (c, _) in enumerate(probs))",
            (
                "        refused = run_query(frame, f'SELECT {qt}, problem FROM (SELECT {qt}, CASE {prob} END AS "
                "problem FROM (SELECT {ch} AS {qt} FROM (SELECT * FROM ({distinct}) AS d LIMIT {2**63 - 1}) AS v) "
                "AS c WHERE {qt} IS NOT NULL) AS k WHERE problem IS NOT NULL ORDER BY problem LIMIT 1').fetchall()"
            ),
            "        if refused:",
            (
                "            raise ValueError(f\"Replacing in {column!r} gives {refused[0][0]!r}, which isn't "
                '{probs[refused[0][1]][1]}.")'
            ),
            "    ch, typed, _ = build_sql(q)",
            "    if row is not None:",
            "        ch = f'CASE WHEN row_number() OVER () = {row + 1} THEN {ch} END'",
            "    frame = run_query(frame, f'SELECT *, {ch} AS {qt} FROM ow')",
            (
                "    return run_query(frame, f'SELECT * EXCLUDE ({qt}) REPLACE (CASE WHEN {qt} IS NULL THEN {q} "
                "ELSE {typed} END AS {q}) FROM ow')"
            ),
        ],
    )
