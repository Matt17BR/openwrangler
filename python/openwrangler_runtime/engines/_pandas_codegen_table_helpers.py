"""Extracted generated-code helper emitters for _pandas_generated_code.py."""

from __future__ import annotations

from ._generated_script import GeneratedScript


def _add_pandas_append_helper(script: GeneratedScript) -> None:
    if "append_rows" in script.helpers:
        return
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "append_rows",
        [
            "def append_rows(left, right):",
            '    """Append rows with exact column names and strict type widening."""',
            "    from datetime import date, datetime, timedelta",
            "    from decimal import Decimal",
            "    def kind(s):",
            '        """Classify a Pandas Series into its append semantic family."""',
            "        dt = s.dtype",
            "        pa_t = getattr(dt, 'pyarrow_dtype', None)",
            "        if pa_t is not None:",
            "            import pyarrow as pa",
            (
                "            for check, k in ((pa.types.is_struct, 'struct'), (pa.types.is_boolean, 'boolean'), "
                "(pa.types.is_integer, 'integer'), (pa.types.is_floating, 'float'), (pa.types.is_decimal, "
                "'decimal'), (pa.types.is_date, 'date'), (pa.types.is_timestamp, 'datetime'), "
                "(pa.types.is_duration, 'duration'), (lambda t: pa.types.is_binary(t) or "
                "pa.types.is_large_binary(t), 'binary'), (lambda t: pa.types.is_string(t) or "
                "pa.types.is_large_string(t), 'string'), (lambda t: pa.types.is_list(t) or "
                "pa.types.is_large_list(t), 'list')):"
            ),
            "                if check(pa_t): return k",
            "        if isinstance(dt, pd.CategoricalDtype): return 'string'",
            (
                "        for fn, k in ((pd.api.types.is_bool_dtype, 'boolean'), (pd.api.types.is_integer_dtype, "
                "'integer'), (pd.api.types.is_float_dtype, 'float'), (pd.api.types.is_datetime64_any_dtype, "
                "'datetime'), (pd.api.types.is_timedelta64_dtype, 'duration')):"
            ),
            "            if fn(dt): return k",
            "        if dt == np.dtype(object):",
            "            inf = pd.api.types.infer_dtype(s, skipna=True)",
            (
                "            m = {'string': 'string', 'unicode': 'string', 'boolean': 'boolean', 'integer': "
                "'integer', 'floating': 'float', 'mixed-integer-float': 'float', 'decimal': 'decimal', "
                "'datetime': 'datetime', 'datetime64': 'datetime', 'timedelta': 'duration', 'timedelta64': "
                "'duration', 'bytes': 'binary'}.get(inf)"
            ),
            "            if m: return m",
            "            if not len(s): return 'string'",
            (
                "            vals = [v for v in (s.array.unique() if inf == 'date' else s.array) if v is not "
                "None and v is not pd.NA and v is not pd.NaT and not (isinstance(v, float) and np.isnan(v))]"
            ),
            (
                "            for ts, ex, k in ((bool, (), 'boolean'), ((int, np.integer), (bool,), 'integer'), "
                "((float, np.floating), (), 'float'), (Decimal, (), 'decimal'), (datetime, (), 'datetime'), "
                "(date, (), 'date'), ((timedelta, np.timedelta64), (), 'duration'), ((bytes, bytearray), (), "
                "'binary'), ((list, tuple), (), 'list'), (dict, (), 'struct')):"
            ),
            (
                "                if vals and all(isinstance(v, ts) and not (ex and isinstance(v, ex)) for v in "
                "vals): return k"
            ),
            "            return 'string'",
            "        return 'string' if pd.api.types.is_string_dtype(dt) else 'unknown'",
            "    def nullable(dt):",
            '        """Return a dtype that can hold missing padding rows."""',
            "        if isinstance(dt, pd.api.extensions.ExtensionDtype): return dt",
            (
                "        return pd.Int64Dtype() if isinstance(dt, np.dtype) and dt.kind in 'iu' else "
                "pd.BooleanDtype() if isinstance(dt, np.dtype) and dt.kind == 'b' else dt"
            ),
            "    def pad(n, dt):",
            '        """Build a missing-value Series of length n with dtype dt."""',
            "        if n == 0: return pd.Series([], dtype=dt)",
            "        if dt == np.dtype(object): return pd.Series([None] * n, dtype=object)",
            (
                "        if isinstance(dt, pd.CategoricalDtype): return pd.Series(pd.Categorical([None] * n, "
                "categories=dt.categories, ordered=dt.ordered))"
            ),
            "        return pd.Series(pd.array([None] * n, dtype=dt))",
            "    def cast(s, tgt):",
            '        """Cast a Series to tgt while keeping missing values explicit."""',
            "        if s.dtype == tgt: return s.reset_index(drop=True)",
            (
                "        if tgt == np.dtype(object): return pd.Series([None if v is pd.NA or v is pd.NaT else v "
                "for v in s.astype(object)], dtype=object)"
            ),
            (
                "        if isinstance(tgt, np.dtype) and tgt.kind in 'mM': return (pd.to_datetime(s) if "
                "tgt.kind == 'M' else pd.to_timedelta(s)).astype(tgt).reset_index(drop=True)"
            ),
            "        return s.astype(tgt).reset_index(drop=True)",
            "    lnames = [str(n) for n in left.columns]",
            "    rnames = [str(n) for n in right.columns]",
            "    lser = {n: left.iloc[:, i] for i, n in enumerate(lnames)}",
            "    rser = {n: right.iloc[:, i] for i, n in enumerate(rnames)}",
            "    if len(right) == 0:",
            "        out = {n: lser[n].reset_index(drop=True) for n in lnames}",
            "        for n in rnames:",
            "            if n not in out: out[n] = pad(len(left), nullable(rser[n].dtype))",
            "        return pd.DataFrame(out).reset_index(drop=True)",
            "    lk, rk = {n: kind(s) for n, s in lser.items()}, {n: kind(s) for n, s in rser.items()}",
            (
                "    canon = {'string': np.dtype(object), 'integer': pd.Int64Dtype(), 'float': "
                "np.dtype('float64'), 'boolean': pd.BooleanDtype(), 'date': np.dtype(object), 'decimal': "
                "np.dtype(object), 'list': np.dtype(object), 'struct': np.dtype(object), 'binary': "
                "np.dtype(object)}"
            ),
            "    ordered = [*lnames, *(n for n in rnames if n not in lser)]",
            "    out = {}",
            "    for n in ordered:",
            "        lp, rp = lser.get(n), rser.get(n)",
            "        if lp is not None and rp is not None:",
            "            if lk[n] == rk[n]:",
            (
                "                tgt = lp.dtype if lp.dtype == rp.dtype else canon[lk[n]] if lk[n] in canon else "
                "(np.dtype('datetime64[us]' if lk[n] == 'datetime' else 'timedelta64[us]') if "
                "isinstance(lp.dtype, pd.ArrowDtype) or isinstance(rp.dtype, pd.ArrowDtype) else lp.dtype)"
            ),
            "            elif {lk[n], rk[n]} == {'integer', 'float'}: tgt = np.dtype('float64')",
            (
                "            else: raise ValueError(f'Can\\'t append column {n!r}: incompatible types {lk[n]} "
                "and {rk[n]}.')"
            ),
            "        else:",
            "            s = lp if lp is not None else rp",
            "            tgt = nullable(s.dtype) if (len(right) if lp is not None else len(left)) else s.dtype",
            (
                "        out[n] = pd.concat([cast(lp, tgt) if lp is not None else pad(len(left), tgt), cast(rp, "
                "tgt) if rp is not None else pad(len(right), tgt)], ignore_index=True)"
            ),
            "    return pd.DataFrame(out).reset_index(drop=True)",
        ],
    )


def _add_pandas_join_helper(script: GeneratedScript, join_type: str) -> None:
    used_types: set[str] = getattr(script, "_join_types", set())
    used_types = used_types | {join_type}
    script._join_types = used_types  # type: ignore[attr-defined]
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    has_semi = bool(used_types & {"semi", "anti"})
    has_match = bool(used_types - {"semi", "anti"})
    has_coalesce = bool(used_types & {"right", "full"})
    lines = [
        "def join_rows(left, right, join_type, keys, outputs):",
        '    """Join right onto left by typed keys with deterministic order and a row-explosion guard."""',
        "    from datetime import date, datetime",
        "    def kind(s):",
        '        """Classify a Pandas Series into its join semantic family."""',
        "        dt = s.dtype",
        "        pa_t = getattr(dt, 'pyarrow_dtype', None)",
        "        if pa_t is not None:",
        "            import pyarrow as pa",
        (
            "            for check, k in ((pa.types.is_boolean, 'boolean'), (pa.types.is_integer, 'integer'), "
            "(pa.types.is_floating, 'float'), (pa.types.is_decimal, 'decimal'), (pa.types.is_date, 'date'), "
            "(pa.types.is_timestamp, 'datetime'), (pa.types.is_duration, 'duration'), (lambda t: "
            "pa.types.is_string(t) or pa.types.is_large_string(t), 'string')):"
        ),
        "                if check(pa_t): return k",
        "        if isinstance(dt, pd.CategoricalDtype): return 'string'",
        (
            "        for fn, k in ((pd.api.types.is_bool_dtype, 'boolean'), (pd.api.types.is_integer_dtype, "
            "'integer'), (pd.api.types.is_float_dtype, 'float'), (pd.api.types.is_datetime64_any_dtype, "
            "'datetime'), (pd.api.types.is_timedelta64_dtype, 'duration')):"
        ),
        "            if fn(dt): return k",
        "        if dt == np.dtype(object):",
        "            inf = pd.api.types.infer_dtype(s, skipna=True)",
        (
            "            m = {'string': 'string', 'unicode': 'string', 'boolean': 'boolean', 'integer': "
            "'integer', 'floating': 'float', 'mixed-integer-float': 'float', 'decimal': 'decimal', 'datetime': "
            "'datetime', 'datetime64': 'datetime', 'timedelta': 'duration', 'date': 'date'}.get(inf)"
        ),
        "            if m: return m",
        "            vals = [v for v in s if v is not None and not (isinstance(v, float) and np.isnan(v))]",
        "            if not vals and not len(s): return 'string'",
        (
            "            for ts, ex, k in ((bool, (), 'boolean'), ((int, np.integer), (bool,), 'integer'), "
            "((float, np.floating), (), 'float'), (date, (), 'date')):"
        ),
        "                if vals and all(isinstance(v, ts) and not (ex and isinstance(v, ex)) for v in vals): return k",
        "            return 'unknown'",
        "        return 'string' if pd.api.types.is_string_dtype(dt) else 'unknown'",
        "    def norm_key(s, k):",
        '        """Extract comparable object key values and a null mask."""',
        "        miss = np.asarray(s.isna(), dtype=bool)",
        "        vals = s.astype(object).to_numpy(dtype=object, na_value=None)",
        (
            "        if k == 'date': vals = np.array([None if v is None or miss[i] else (v.date() if "
            "isinstance(v, datetime) else v if isinstance(v, date) else pd.Timestamp(v).date()) for i, v in "
            "enumerate(vals)], dtype=object)"
        ),
        "        return vals, miss",
        "    def take(s, pos):",
        '        """Select rows by position with -1 as a typed missing value."""',
        "        pos = np.asarray(pos, dtype=np.int64)",
        "        if not np.any(pos < 0): return s.iloc[pos].reset_index(drop=True)",
        "        dt = s.dtype",
        "        if dt == np.dtype(object):",
        "            raw = s.to_numpy(dtype=object, na_value=None)",
        "            out = np.full(len(pos), None, dtype=object)",
        "            m = pos >= 0; out[m] = raw[pos[m]]",
        "            return pd.Series(out, dtype=object).reset_index(drop=True)",
        "        if isinstance(dt, np.dtype) and dt.kind in 'iub':",
        (
            "            tgt = (pd.Int64Dtype() if dt.kind == 'i' or dt.itemsize < 8 else pd.UInt64Dtype()) if "
            "dt.kind in 'iu' else pd.BooleanDtype()"
        ),
        "            return pd.Series(pd.array(s, dtype=tgt).take(pos, allow_fill=True)).reset_index(drop=True)",
        "        res = pd.Series(s.array.take(pos, allow_fill=True))",
        (
            "        return (res.astype('category') if isinstance(res.dtype, pd.CategoricalDtype) else res)"
            ".reset_index(drop=True)"
        ),
        "    lnames = [str(n) for n in left.columns]",
        "    rnames = [str(n) for n in right.columns]",
        "    lser = {n: left.iloc[:, i] for i, n in enumerate(lnames)}",
        "    rser = {n: right.iloc[:, i] for i, n in enumerate(rnames)}",
        "    lk, rk = {n: kind(s) for n, s in lser.items()}, {n: kind(s) for n, s in rser.items()}",
        "    for ln, rn in keys:",
        (
            "        if ln not in lk or rn not in rk or lk[ln] != rk[rn]: raise ValueError(f'Key columns {ln!r} "
            "and {rn!r} must exist and have the same type.')"
        ),
        "    lv, rv = np.ones(len(left), dtype=bool), np.ones(len(right), dtype=bool)",
        "    lvals, rvals = [], []",
        "    for ln, rn in keys:",
        "        a, am = norm_key(lser[ln], lk[ln]); b, bm = norm_key(rser[rn], rk[rn])",
        "        lv &= ~am; rv &= ~bm; lvals.append(a); rvals.append(b)",
        "    kcols = [f'__k{i}' for i in range(len(keys))]",
        (
            "    lkf = pd.DataFrame({'__p': np.flatnonzero(lv).astype(np.int64), **{kcols[i]: pd.Series(lvals[i]"
            "[lv], dtype=object) for i in range(len(keys))}})"
        ),
        (
            "    rkf = pd.DataFrame({'__p': np.flatnonzero(rv).astype(np.int64), **{kcols[i]: pd.Series(rvals[i]"
            "[rv], dtype=object) for i in range(len(keys))}})"
        ),
        "    lrows, rrows = len(left), len(right)",
    ]
    if has_semi:
        cond = "if join_type in ('semi', 'anti'):" if has_match else None
        ind = "        " if cond else "    "
        if cond:
            lines.append(f"    {cond}")
        lines.extend(
            [
                f"{ind}hits = lkf.merge(rkf[kcols].drop_duplicates(), on=kcols, how='inner', sort=False)",
                f"{ind}mask = np.zeros(lrows, dtype=bool)",
                f"{ind}if len(hits): mask[hits['__p'].to_numpy(dtype=np.int64)] = True",
                f"{ind}lp_out = np.flatnonzero(mask if join_type == 'semi' else ~mask)",
                f"{ind}return pd.DataFrame({{n: take(lser[n], lp_out) for n in lnames}}).reset_index(drop=True)",
            ]
        )
    if has_match:
        lines.extend(
            [
                "    pairs = mleft = mright = 0",
                "    if len(lkf) and len(rkf):",
                "        lf = lkf.groupby(kcols, dropna=False, sort=False).size().to_frame('__lc').reset_index()",
                "        rf = rkf.groupby(kcols, dropna=False, sort=False).size().to_frame('__rc').reset_index()",
                "        cm = lf.merge(rf, on=kcols, how='inner', sort=False)",
                "        if len(cm):",
                (
                    "            pairs = int((cm['__lc'].to_numpy(dtype=np.int64) * cm['__rc']"
                    ".to_numpy(dtype=np.int64)).sum())"
                ),
                "            mleft, mright = int(cm['__lc'].sum()), int(cm['__rc'].sum())",
                (
                    "    pred = pairs + ((lrows - mleft) if join_type in ('left', 'full') else 0) + ((rrows - "
                    "mright) if join_type in ('right', 'full') else 0)"
                ),
                "    if pred > 5_000_000:",
                (
                    "        raise ValueError(f'Join would produce {pred:,} rows, exceeding the limit of 5,000,"
                    "000. Filter the inputs or choose a different join type before trying again.')"
                ),
                "    matched = lkf.merge(rkf, on=kcols, how='inner', suffixes=('_l', '_r'), sort=False)",
                "    mlp, mrp = np.empty(0, dtype=np.int64), np.empty(0, dtype=np.int64)",
                "    if len(matched):",
                "        a, b = matched['__p_l'].to_numpy(dtype=np.int64), matched['__p_r'].to_numpy(dtype=np.int64)",
                "        ord_m = np.lexsort((b, a)); mlp, mrp = a[ord_m], b[ord_m]",
                "    if join_type == 'inner':",
                "        lp_out, rp_out = mlp, mrp",
                "    else:",
                "        lh, rh = np.zeros(lrows, dtype=bool), np.zeros(rrows, dtype=bool)",
                "        lh[mlp] = True; rh[mrp] = True",
                "        le = np.flatnonzero(~lh) if join_type in ('left', 'full') else np.empty(0, dtype=np.int64)",
                "        re = np.flatnonzero(~rh) if join_type in ('right', 'full') else np.empty(0, dtype=np.int64)",
                "        lp_out = np.concatenate([mlp, le, np.full(len(re), -1, dtype=np.int64)])",
                "        rp_out = np.concatenate([mrp, np.full(len(le), -1, dtype=np.int64), re])",
                "        ord_all = np.lexsort((rp_out, np.where(lp_out >= 0, lp_out, lrows + rp_out)))",
                "        lp_out, rp_out = lp_out[ord_all], rp_out[ord_all]",
            ]
        )
        if has_coalesce:
            lines.extend(
                [
                    "    def coal(ls, lp, rs, rp, k):",
                    '        """Coalesce left and right key values for unmatched right/full rows."""',
                    (
                        "        la, ra = ls.astype(object).to_numpy(dtype=object, na_value=None), "
                        "rs.astype(object).to_numpy(dtype=object, na_value=None)"
                    ),
                    "        if k == 'date':",
                    "            la = np.array([v.date() if isinstance(v, datetime) else v for v in la], dtype=object)",
                    "            ra = np.array([v.date() if isinstance(v, datetime) else v for v in ra], dtype=object)",
                    "        arr = np.where(lp >= 0, la[np.maximum(lp, 0)], ra[np.maximum(rp, 0)])",
                    (
                        "        miss = any(v is None or v is pd.NA or (isinstance(v, float) and np.isnan(v)) "
                        "for v in arr)"
                    ),
                    (
                        "        tgts = ['Int64'] if k == 'integer' else ['boolean'] if k == 'boolean' else "
                        "([ls.dtype] if k in ('date', 'string') and ls.dtype == rs.dtype and isinstance(ls.dtype,"
                        " pd.api.extensions.ExtensionDtype) and (k == 'date' or not miss) else [])"
                    ),
                    "        for dt in (*tgts, object):",
                    "            try: return pd.Series(pd.array(arr, dtype=dt)).reset_index(drop=True)",
                    "            except (TypeError, ValueError, OverflowError): continue",
                    "        return pd.Series(arr, dtype=object).reset_index(drop=True)",
                    "    kmap = dict(keys)",
                    (
                        "    out = {n: coal(lser[n], lp_out, rser[kmap[n]], rp_out, lk[n]) if join_type in "
                        "('right', 'full') and n in kmap and np.any(lp_out < 0) else take(lser[n], lp_out) for n "
                        "in lnames}"
                    ),
                ]
            )
        else:
            lines.append("    out = {n: take(lser[n], lp_out) for n in lnames}")
        lines.extend(
            [
                "    for rn, col in outputs: out[col] = take(rser[rn], rp_out)",
                "    return pd.DataFrame(out).reset_index(drop=True)",
            ]
        )
    script.helpers["join_rows"] = lines


def _add_pandas_bin_helper(script: GeneratedScript, method: str) -> None:
    script.add_import("import math")
    script.add_import("from bisect import bisect_left")
    script.add_import("from decimal import Decimal")
    script.add_import("from fractions import Fraction")
    parse_lines = [
        "    def to_num(v):",
        '        """Return one finite numeric value in exact or float domain, or None."""',
        "        if v is None or isinstance(v, bool): return None",
        "        if exact:",
        "            if isinstance(v, Fraction): return v",
        "            if isinstance(v, Decimal): return Fraction(v) if v.is_finite() else None",
        "            if isinstance(v, float): return Fraction(v) if math.isfinite(v) else None",
        "            if isinstance(v, int): return Fraction(v)",
        "            try: return Fraction(int(v))",
        "            except (TypeError, ValueError, OverflowError): return None",
        "        try: f = float(v)",
        "        except (TypeError, ValueError, OverflowError): return None",
        "        return f if math.isfinite(f) else None",
    ]
    if method == "custom":
        script.add_helper(
            "bin_custom_values",
            [
                "def bin_custom_values(values, thresholds, exact):",
                '    """Assign 1-based bins using ordered custom cut thresholds."""',
                *parse_lines,
                (
                    "    cuts = [Fraction(t) if exact and isinstance(t, int) and not isinstance(t, bool) else "
                    "Fraction(str(float(t))) if exact else float(t) for t in thresholds]"
                ),
                "    return [None if (x := to_num(v)) is None else 1 + bisect_left(cuts, x) for v in values]",
            ],
        )
        return
    if method == "equalWidth":
        script.add_helper(
            "bin_equal_width_values",
            [
                "def bin_equal_width_values(values, count, exact):",
                '    """Assign 1-based equal-width bins across finite values."""',
                *parse_lines,
                "    parsed = [to_num(v) for v in values]",
                "    nums = [x for x in parsed if x is not None]",
                "    if not nums: return [None] * len(values)",
                "    lo, hi = min(nums), max(nums)",
                (
                    "    cuts = [] if lo == hi else [lo + (hi - lo) * Fraction(i, count) if exact else lo * (1.0 "
                    "- i / count) + hi * (i / count) for i in range(1, count)]"
                ),
                "    return [None if x is None else 1 + bisect_left(cuts, x) for x in parsed]",
            ],
        )
        return
    script.add_helper(
        "bin_quantile_values",
        [
            "def bin_quantile_values(values, count, exact):",
            '    """Assign 1-based quantile bins across finite values."""',
            *parse_lines,
            "    parsed = [to_num(v) for v in values]",
            "    ordered = sorted(x for x in parsed if x is not None)",
            "    if not ordered: return [None] * len(values)",
            "    n = len(ordered)",
            "    cuts = []",
            "    for i in range(1, count):",
            "        pos = Fraction((n - 1) * i, count)",
            "        lo = pos.numerator // pos.denominator",
            "        rem = pos - lo",
            "        a, b = ordered[lo], ordered[lo + 1] if rem else ordered[lo]",
            "        cuts.append(a + (b - a) * rem if exact else a * (1.0 - float(rem)) + b * float(rem))",
            "    return [None if x is None else 1 + bisect_left(cuts, x) for x in parsed]",
        ],
    )


def _add_pandas_window_helper(script: GeneratedScript, *, function: str, has_partition: bool, has_order: bool) -> None:
    state = script.helper_state.setdefault(
        "window_function", {"funcs": set(), "has_partition": False, "has_order": False}
    )
    state["funcs"].add(function)
    if has_partition:
        state["has_partition"] = True
    if has_order:
        state["has_order"] = True
    funcs: set[str] = state["funcs"]
    needs_partition: bool = state["has_partition"]
    needs_order: bool = state["has_order"]
    needs_take = bool(funcs & {"lag", "lead"})
    needs_numeric = bool(funcs - {"row_number", "rank", "dense_rank", "lag", "lead"})

    lines: list[str] = [
        "def window_function(index, function, values=None, partition_by=(), order_by=(), offset=1, window=None):",
        '    """Calculate a window function within partitions using the requested sort order."""',
        "    from decimal import Decimal",
    ]
    if needs_order:
        lines.append("    from functools import cmp_to_key")
    lines.extend(
        [
            "    import numpy as np",
            "    import pandas as pd",
            "    n = len(index)",
            "    def scalar(value):",
            '        """Normalize one scalar, mapping missing and NaN values to None."""',
            "        try:",
            "            absent = pd.isna(value)",
            "        except (TypeError, ValueError):",
            "            absent = False",
            "        if isinstance(absent, (bool, np.bool_)) and bool(absent):",
            "            return None",
            "        if isinstance(value, np.generic):",
            "            value = value.item()",
            "        if isinstance(value, Decimal) and value.is_nan():",
            "            return None",
            "        return 0.0 if isinstance(value, float) and value == 0 else value",
        ]
    )
    if needs_partition:
        lines.extend(
            [
                "    partition_values = [[scalar(v) for v in series] for series in partition_by]",
                "    groups = {}",
                "    for row in range(n):",
                "        groups.setdefault(tuple(col[row] for col in partition_values), []).append(row)",
                "    raw_groups = list(groups.values())",
            ]
        )
    else:
        lines.append("    raw_groups = [list(range(n))] if n else []")
    if needs_order:
        lines.extend(
            [
                "    order_values = [([scalar(v) for v in s], d, nu) for s, d, nu in order_by]",
                "    def compare_rows(left, right):",
                '        """Compare two rows by the requested ordering rules."""',
                "        for vals, direction, nulls in order_values:",
                "            lv, rv = vals[left], vals[right]",
                "            if lv is None or rv is None:",
                "                if lv is None and rv is None:",
                "                    continue",
                "                return -1 if (lv is None) == (nulls == 'first') else 1",
                "            if lv == rv:",
                "                continue",
                "            less = lv < rv",
                "            return -1 if (not less if direction == 'desc' else less) else 1",
                "        return 0",
                "    order_key = cmp_to_key(compare_rows)",
                "    ordered_groups = [sorted(rows, key=order_key) if len(rows) > 1 else rows for rows in raw_groups]",
            ]
        )
    else:
        lines.append("    ordered_groups = raw_groups")

    if needs_numeric:
        lines.extend(
            [
                "    def numeric_values(series):",
                '        """Convert a numeric Series to floats with missing values as None."""',
                "        out = []",
                "        for raw in series:",
                "            val = scalar(raw)",
                "            if val is None:",
                "                out.append(None)",
                "                continue",
                "            try:",
                "                num = float(val)",
                "            except (TypeError, ValueError) as error:",
                "                raise ValueError('Window function requires a numeric column.') from error",
                "            out.append(0.0 if num == 0 else num)",
                "        return out",
            ]
        )
    if needs_take:
        lines.extend(
            [
                "    def take_source(series, positions):",
                '        """Select rows by position with negative positions as typed missing values."""',
                "        dtype = series.dtype",
                "        pos = np.asarray(positions, dtype=np.intp)",
                "        missing = pos < 0",
                "        if not missing.any():",
                "            return series.take(pos).set_axis(index)",
                "        safe = np.where(missing, 0, pos)",
                "        if isinstance(dtype, pd.api.extensions.ExtensionDtype):",
                "            taken = series.take(safe).set_axis(index)",
                "            return taken.mask(missing, pd.NA)",
                "        if pd.api.types.is_integer_dtype(dtype):",
                "            taken = series.take(safe).astype('Int64').set_axis(index)",
                "            return taken.mask(missing, pd.NA)",
                "        if pd.api.types.is_bool_dtype(dtype):",
                "            taken = series.take(safe).astype('boolean').set_axis(index)",
                "            return taken.mask(missing, pd.NA)",
                "        taken = series.take(safe).set_axis(index)",
                "        return taken.mask(missing, None) if dtype == object else taken.mask(missing)",
            ]
        )

    single_func = len(funcs) == 1
    if funcs & {"row_number", "rank", "dense_rank"}:
        rank_funcs = funcs & {"row_number", "rank", "dense_rank"}
        indent = "    " if single_func else "        "
        if not single_func:
            lines.append(f"    if function in {sorted(rank_funcs)!r}:")
        lines.append(f"{indent}result = [1] * n")
        lines.append(f"{indent}for rows in ordered_groups:")
        if rank_funcs == {"row_number"}:
            lines.append(f"{indent}    for position, row in enumerate(rows):")
            lines.append(f"{indent}        result[row] = position + 1")
        else:
            if "row_number" in rank_funcs:
                lines.append(f"{indent}    if function == 'row_number':")
                lines.append(f"{indent}        for position, row in enumerate(rows):")
                lines.append(f"{indent}            result[row] = position + 1")
                lines.append(f"{indent}        continue")
            if needs_order:
                lines.extend(
                    [
                        f"{indent}    if not order_values:",
                        f"{indent}        continue",
                        f"{indent}    previous_key, current = None, 0",
                        f"{indent}    for position, row in enumerate(rows):",
                        f"{indent}        key = tuple(col[row] for col, _, _ in order_values)",
                        f"{indent}        if position == 0 or key != previous_key:",
                        (
                            f"{indent}            current = position + 1"
                            if rank_funcs == {"rank"}
                            else (
                                f"{indent}            current = current + 1"
                                if rank_funcs == {"dense_rank"}
                                else (
                                    f"{indent}            current = position + 1 if function == 'rank' else current + 1"
                                )
                            )
                        ),
                        f"{indent}            previous_key = key",
                        f"{indent}        result[row] = current",
                    ]
                )
        lines.append(f"{indent}return pd.Series(pd.array(result, dtype='Int64'), index=index)")

    if needs_take:
        take_funcs = funcs & {"lag", "lead"}
        indent = "    " if single_func else "        "
        if not single_func:
            lines.append(f"    if function in {sorted(take_funcs)!r}:")
        src_expr = (
            "position - offset"
            if take_funcs == {"lag"}
            else "position + offset"
            if take_funcs == {"lead"}
            else "position - offset if function == 'lag' else position + offset"
        )
        lines.extend(
            [
                f"{indent}source_positions = [-1] * n",
                f"{indent}for rows in ordered_groups:",
                f"{indent}    for position, row in enumerate(rows):",
                f"{indent}        source = {src_expr}",
                f"{indent}        if 0 <= source < len(rows):",
                f"{indent}            source_positions[row] = rows[source]",
                f"{indent}return take_source(values, source_positions)",
            ]
        )

    if needs_numeric:
        num_funcs = funcs - {"row_number", "rank", "dense_rank", "lag", "lead"}
        lines.extend(["    converted = numeric_values(values)", "    output = [None] * n"])
        single_num = len(num_funcs) == 1
        first_num = True

        def num_branch(cond: str, body: list[str]) -> None:
            nonlocal first_num
            if single_num:
                lines.extend(f"    {line}" for line in body)
            else:
                kw = "if" if first_num else "elif"
                lines.append(f"    {kw} {cond}:")
                lines.extend(f"        {line}" for line in body)
                first_num = False

        if "cumsum" in num_funcs:
            num_branch(
                "function == 'cumsum'",
                [
                    "for rows in ordered_groups:",
                    "    total = 0.0",
                    "    for row in rows:",
                    "        if (value := converted[row]) is not None:",
                    "            total += value",
                    "            output[row] = total",
                ],
            )
        if "cummean" in num_funcs:
            num_branch(
                "function == 'cummean'",
                [
                    "for rows in ordered_groups:",
                    "    total, count = 0.0, 0",
                    "    for row in rows:",
                    "        if (value := converted[row]) is not None:",
                    "            total += value",
                    "            count += 1",
                    "            output[row] = total / count",
                ],
            )
        if num_funcs & {"cummin", "cummax"}:
            cmp_expr = (
                "value < current"
                if (num_funcs & {"cummin", "cummax"}) == {"cummin"}
                else "value > current"
                if (num_funcs & {"cummin", "cummax"}) == {"cummax"}
                else "(value < current if function == 'cummin' else value > current)"
            )
            num_branch(
                f"function in {sorted(num_funcs & {'cummin', 'cummax'})!r}",
                [
                    "for rows in ordered_groups:",
                    "    current = None",
                    "    for row in rows:",
                    "        value = converted[row]",
                    "        if value is not None:",
                    f"            if current is None or {cmp_expr}:",
                    "                current = value",
                    "            output[row] = current",
                ],
            )
        if num_funcs & {"rolling_sum", "rolling_mean"}:
            roll_funcs = num_funcs & {"rolling_sum", "rolling_mean"}
            out_expr = (
                "running"
                if roll_funcs == {"rolling_sum"}
                else "running / count"
                if roll_funcs == {"rolling_mean"}
                else "running if function == 'rolling_sum' else running / count"
            )
            num_branch(
                f"function in {sorted(roll_funcs)!r}",
                [
                    "size = int(window or 1)",
                    "for rows in ordered_groups:",
                    "    running, count = 0.0, 0",
                    "    for position, row in enumerate(rows):",
                    "        value = converted[row]",
                    "        if value is not None:",
                    "            running += value",
                    "            count += 1",
                    (
                        "        if (expired_pos := position - size) >= 0 and "
                        "(expired := converted[rows[expired_pos]]) is not None:"
                    ),
                    "            running -= expired",
                    "            count -= 1",
                    "        if count:",
                    f"            output[row] = {out_expr}",
                ],
            )
        if "pct_change" in num_funcs:
            num_branch(
                "function == 'pct_change'",
                [
                    "for rows in ordered_groups:",
                    "    previous = None",
                    "    for position, row in enumerate(rows):",
                    "        value = converted[row]",
                    "        if position > 0 and previous is not None and value is not None and previous != 0:",
                    "            output[row] = (value - previous) / previous",
                    "        previous = value",
                ],
            )
        if "percent_of_group" in num_funcs:
            num_branch(
                "function == 'percent_of_group'",
                [
                    "for rows in ordered_groups:",
                    "    present = [float(value) for row in rows if (value := converted[row]) is not None]",
                    "    total = sum(present)",
                    "    if present and total != 0:",
                    "        for row in rows:",
                    "            if (value := converted[row]) is not None:",
                    "                output[row] = value * 100.0 / total",
                ],
            )
        lines.append(
            "    return pd.Series([float('nan') if value is None else value for value in output], "
            "index=index, dtype='float64')"
        )

    script.helpers["window_function"] = lines


def _add_one_hot_duration_label_helper(script: GeneratedScript) -> None:
    script.add_import("from datetime import timedelta")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "one_hot_label",
        [
            "def one_hot_label(value):",
            '    """Format a one-hot category label, using Python timedelta text for durations."""',
            "    if isinstance(value, pd.Timedelta):",
            "        value = value.asm8",
            "    if isinstance(value, timedelta):",
            "        ticks, scale = (value.days * 86400 + value.seconds) * 1_000_000 + value.microseconds, 1_000_000",
            "    elif isinstance(value, np.timedelta64):",
            "        unit, mult = np.datetime_data(value.dtype)",
            (
                "        scales = {'W': (604800, 1), 'D': (86400, 1), 'h': (3600, 1), 'm': (60, 1), 's': (1, 1), "
                "'ms': (1, 1_000), 'us': (1, 1_000_000), 'ns': (1, 1_000_000_000)}"
            ),
            "        if unit not in scales:",
            "            return str(value)",
            "        factor, scale = scales[unit]",
            "        ticks = int(value.view(np.int64)) * mult * factor",
            "    else:",
            "        return f'{value}'",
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
    script.add_import("from datetime import timedelta")
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "duration_to_text",
        [
            "def duration_to_text(series):",
            '    """Format duration values as Python timedelta text, adding nanoseconds when needed."""',
            "    scales = {",
            "        'W': (604800, 1), 'D': (86400, 1), 'h': (3600, 1), 'm': (60, 1), 's': (1, 1),",
            "        'ms': (1, 1_000), 'us': (1, 1_000_000), 'ns': (1, 1_000_000_000),",
            "        'ps': (1, 10**12), 'fs': (1, 10**15), 'as': (1, 10**18),",
            "    }",
            "    out = []",
            "    for value in series.tolist():",
            "        if pd.isna(value):",
            "            out.append(None)",
            "            continue",
            "        if isinstance(value, pd.Timedelta):",
            "            value = value.asm8",
            "        if isinstance(value, timedelta):",
            (
                "            ticks, scale = (value.days * 86400 + value.seconds) * 1_000_000 "
                "+ value.microseconds, 1_000_000"
            ),
            "        elif isinstance(value, np.timedelta64):",
            "            unit, mult = np.datetime_data(value.dtype)",
            "            factor, scale = scales[unit]",
            "            ticks = int(value.view(np.int64)) * mult * factor",
            "        else:",
            "            out.append(str(value))",
            "            continue",
            "        days, rem = divmod(ticks, 86_400 * scale)",
            "        secs, frac = divmod(rem, scale)",
            "        mins, sec = divmod(secs, 60)",
            "        hr, mn = divmod(mins, 60)",
            "        text = f'{hr}:{mn:02d}:{sec:02d}'",
            "        if frac:",
            "            digits = 6",
            "            while frac * 10**digits % scale:",
            "                digits += 3",
            "            text += '.' + str(frac * 10**digits // scale).rjust(digits, '0')",
            "        out.append(f\"{days} day{'' if abs(days) == 1 else 's'}, {text}\" if days else text)",
            "    return pd.Series(out, index=series.index, name=series.name, dtype='string')",
        ],
    )


def _add_compact_cast_helper(script: GeneratedScript, helper_name: str) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    if helper_name == "cast_text_to_float":
        script.add_helper(
            "cast_text_to_float",
            [
                "def cast_text_to_float(series):",
                '    """Parse numeric strings into nullable Float64, leaving invalid or non-finite values missing."""',
                "    text = series.astype('string').str.strip(' \\t\\r\\n')",
                (
                    "    valid = text.str.fullmatch("
                    "r'[+-]?(?:[0-9]+\\.?[0-9]*|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?').fillna(False)"
                ),
                "    parsed = text.where(valid).astype('Float64')",
                "    return parsed.where(np.isfinite(parsed.to_numpy(dtype=np.float64, na_value=np.nan)))",
            ],
        )
    elif helper_name == "cast_text_to_integer":
        script.add_helper(
            "cast_text_to_integer",
            [
                "def cast_text_to_integer(series):",
                '    """Parse base-10 integer strings into nullable Int64 within signed 64-bit bounds."""',
                "    text = series.astype('string').str.strip(' \\t\\r\\n')",
                "    valid = text.str.fullmatch(r'[+-]?[0-9]+').fillna(False).to_numpy(dtype=bool)",
                "    digits = text.str.lstrip('+-').str.lstrip('0').str.len().fillna(0).to_numpy(dtype=np.int64)",
                "    data, missing = np.zeros(len(series), dtype=np.int64), np.ones(len(series), dtype=bool)",
                "    short = valid & (digits <= 18)",
                "    data[short] = text[short].str.lstrip('+').astype('Int64').to_numpy(dtype=np.int64)",
                "    missing[short] = False",
                "    for pos in np.flatnonzero(valid & (digits == 19)):",
                "        number = int(text.iloc[pos])",
                "        if -(2**63) <= number < 2**63:",
                "            data[pos], missing[pos] = number, False",
                "    return pd.Series(pd.arrays.IntegerArray(data, missing), index=series.index, name=series.name)",
            ],
        )
    elif helper_name == "cast_text_to_boolean":
        script.add_helper(
            "cast_text_to_boolean",
            [
                "def cast_text_to_boolean(series):",
                '    """Parse true/false text values into nullable boolean."""',
                "    text = series.astype('string').str.strip(' \\t\\r\\n')",
                "    out = pd.Series(pd.NA, index=series.index, name=series.name, dtype='boolean')",
                "    out[text.str.fullmatch(r'[Tt][Rr][Uu][Ee]').fillna(False)] = True",
                "    out[text.str.fullmatch(r'[Ff][Aa][Ll][Ss][Ee]').fillna(False)] = False",
                "    return out",
            ],
        )
    elif helper_name == "cast_float_to_integer":
        script.add_helper(
            "cast_float_to_integer",
            [
                "def cast_float_to_integer(series):",
                '    """Truncate finite floats within signed 64-bit bounds into nullable Int64."""',
                "    numbers = series.to_numpy(dtype=np.float64, na_value=np.nan)",
                "    truncated = np.trunc(numbers)",
                (
                    "    present = (series.notna().to_numpy(dtype=bool) & np.isfinite(numbers)"
                    " & (truncated >= -(2.0**63)) & (truncated < 2.0**63))"
                ),
                "    data = np.zeros(len(series), dtype=np.int64)",
                "    data[present] = truncated[present].astype(np.int64)",
                "    return pd.Series(pd.arrays.IntegerArray(data, ~present), index=series.index, name=series.name)",
            ],
        )
    else:
        script.add_helper(
            "cast_float_to_boolean",
            [
                "def cast_float_to_boolean(series):",
                '    """Convert non-NaN floats into nullable boolean using zero as false."""',
                "    numbers = series.to_numpy(dtype=np.float64, na_value=np.nan)",
                "    present = series.notna().to_numpy(dtype=bool) & ~np.isnan(numbers)",
                "    data = np.zeros(len(series), dtype=bool)",
                "    data[present] = numbers[present] != 0",
                "    return pd.Series(pd.arrays.BooleanArray(data, ~present), index=series.index, name=series.name)",
            ],
        )


def _add_compact_min_max_scale_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "min_max_scale",
        [
            "def min_max_scale(series):",
            '    """Scale finite numeric values linearly into [0, 1]."""',
            "    dtype = 'Float64' if isinstance(series.dtype, pd.api.extensions.ExtensionDtype) else 'float64'",
            "    numeric = series.astype(dtype)",
            "    finite = numeric.where(np.isfinite(numeric))",
            "    if not finite.notna().any():",
            "        return finite",
            "    lo, hi = float(finite.min()), float(finite.max())",
            "    span = hi - lo",
            "    if pd.isna(span) or span == 0:",
            "        return finite.where(finite.isna(), 0.0)",
            "    return (finite - lo) / span if np.isfinite(span) else (finite / 2 - lo / 2) / (hi / 2 - lo / 2)",
        ],
    )


def _add_compact_pivot_wider_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "pivot_wider",
        [
            "def pivot_wider(df, names_from, values_from, outputs):",
            '    """Pivot unique identifier-and-key rows into declared output columns."""',
            "    id_cols = [col for col in df.columns if col not in (names_from, values_from)]",
            "    keys = [key for key, _ in outputs]",
            "    out_names = [name for _, name in outputs]",
            "    def fold(v):",
            '        """Fold ASCII case and German sharp s for collision checks."""',
            "        return ''.join(",
            "            chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c for c in v",
            "        )",
            "    folded_out = [fold(name) for name in out_names]",
            "    if len(set(folded_out)) != len(folded_out) or (set(folded_out) & {fold(str(c)) for c in id_cols}):",
            "        raise ValueError('Pivot wider output names must not collide case-insensitively.')",
            "    names, values = df[names_from], df[values_from]",
            "    bad_type = names.map(lambda v: not isinstance(v, str), na_action=None).astype(bool)",
            "    if (names.isna() | bad_type | ~names.isin(keys)).any():",
            "        raise ValueError('Every Pivot wider namesFrom value must match a declared typed key.')",
            "    if id_cols:",
            "        codes = df.groupby(id_cols, sort=False, dropna=False, observed=True).ngroup()",
            "        result = df.loc[~codes.duplicated(), id_cols].reset_index(drop=True)",
            "        for id_col in id_cols:",
            "            if str(result[id_col].dtype) == 'str':",
            "                result[id_col] = result[id_col].astype('string')",
            "        group_count = len(result)",
            "    else:",
            "        group_count = 1 if len(df) else 0",
            "        codes = pd.Series([0] * len(df), dtype='int64')",
            "        result = pd.DataFrame(index=range(group_count))",
            "    if pd.DataFrame({'g': codes.to_numpy(), 'k': names.to_numpy()}).duplicated().any():",
            "        raise ValueError('Pivot wider found duplicate identifier-and-key rows.')",
            "    dtype = values.dtype",
            "    for key_val, out_name in outputs:",
            "        if isinstance(dtype, pd.CategoricalDtype):",
            "            cat = pd.Categorical(",
            "                [None] * group_count, categories=dtype.categories, ordered=dtype.ordered",
            "            )",
            "            col = pd.Series(cat, name=out_name)",
            "        elif pd.api.types.is_integer_dtype(dtype):",
            "            unsigned = pd.api.types.is_unsigned_integer_dtype(dtype)",
            "            int_dt = pd.UInt64Dtype() if unsigned else pd.Int64Dtype()",
            "            col = pd.Series(pd.array([pd.NA] * group_count, dtype=int_dt), name=out_name)",
            "        elif pd.api.types.is_bool_dtype(dtype):",
            "            col = pd.Series(pd.array([pd.NA] * group_count, dtype=pd.BooleanDtype()), name=out_name)",
            "        elif isinstance(dtype, np.dtype) and pd.api.types.is_float_dtype(dtype):",
            "            col = pd.Series(np.full(group_count, np.nan, dtype=dtype), name=out_name)",
            "        else:",
            "            col = pd.Series(pd.array([pd.NA] * group_count, dtype=dtype), name=out_name)",
            "        mask = names.eq(key_val)",
            "        target = codes.loc[mask].astype('int64').to_list()",
            "        if target:",
            "            col.iloc[target] = values.loc[mask].array",
            "        result[out_name] = col.array",
            "    result.columns = pd.Index(list(result.columns), dtype='object', tupleize_cols=False)",
            "    return result.reset_index(drop=True)",
        ],
    )


def _add_compact_read_table_helper(script: GeneratedScript, file_format: str) -> None:
    script.add_import("import pandas as pd")
    if file_format in {"csv", "tsv"}:
        sep = "\\t" if file_format == "tsv" else ","
        body = [
            "    try:",
            "        try:",
            f"            frame = pd.read_csv(path, sep='{sep}', encoding='utf-8', dtype_backend='numpy_nullable')",
            "        except pd.errors.EmptyDataError:",
            "            frame = pd.DataFrame()",
            "    except (OSError, ValueError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    return frame.reset_index(drop=True)",
        ]
    elif file_format == "parquet":
        body = [
            "    import pyarrow as pa",
            "    import pyarrow.parquet as pq",
            "    nullable = {",
            "        pa.bool_(): pd.BooleanDtype(),",
            "        pa.string(): pd.StringDtype(),",
            "        pa.large_string(): pd.StringDtype(),",
            "    }",
            "    for bits in (8, 16, 32, 64):",
            "        nullable[getattr(pa, f'int{bits}')()] = getattr(pd, f'Int{bits}Dtype')()",
            "        nullable[getattr(pa, f'uint{bits}')()] = getattr(pd, f'UInt{bits}Dtype')()",
            "    def mapper(arrow_type):",
            '        """Keep Parquet floats, decimals, and dates Arrow-backed."""',
            "        if pa.types.is_floating(arrow_type) or pa.types.is_decimal(arrow_type):",
            "            return pd.ArrowDtype(arrow_type)",
            "        if pa.types.is_date(arrow_type):",
            "            return pd.ArrowDtype(arrow_type)",
            "        return nullable.get(arrow_type)",
            "    try:",
            "        frame = pq.read_table(path).to_pandas(types_mapper=mapper)",
            "        if any(name is not None for name in frame.index.names):",
            "            frame = frame.reset_index()",
            "    except (OSError, ValueError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    return frame.reset_index(drop=True)",
        ]
    else:
        body = [
            "    try:",
            "        frame = pd.read_json(path, lines=True, dtype_backend='numpy_nullable')",
            "    except (OSError, ValueError) as error:",
            '        raise ValueError(f"Couldn\'t read the lookup file {path!r}: {error}") from error',
            "    return frame.reset_index(drop=True)",
        ]
    script.add_helper(
        "read_table",
        [
            "def read_table(path):",
            '    """Read an external table file with nullable Pandas dtypes."""',
            *body,
        ],
    )


def _add_compact_lookup_columns_helper(script: GeneratedScript) -> None:
    script.add_import("import numpy as np")
    script.add_import("import pandas as pd")
    script.add_helper(
        "lookup_columns",
        [
            "def lookup_columns(df, lookup, keys, outputs):",
            '    """Append columns matched by exact unique lookup keys while preserving row order."""',
            "    def fold(name):",
            '        """Fold ASCII case and German sharp s for collision checks."""',
            "        return ''.join(",
            "            chr(ord(c) + 32) if 'A' <= c <= 'Z' else 'ss' if c in {'ß', 'ẞ'} else c for c in name",
            "        )",
            "    def col_kind(series):",
            '        """Classify a Pandas Series into its lookup semantic type."""',
            "        dt = series.dtype",
            "        arrow = getattr(dt, 'pyarrow_dtype', None)",
            "        if arrow is not None:",
            "            import pyarrow as pa",
            "            if pa.types.is_struct(arrow): return 'struct'",
            "            if pa.types.is_list(arrow) or pa.types.is_large_list(arrow): return 'list'",
            "            if pa.types.is_date(arrow): return 'date'",
            "            if pa.types.is_timestamp(arrow): return 'datetime'",
            "            if pa.types.is_duration(arrow): return 'duration'",
            "            if pa.types.is_decimal(arrow): return 'decimal'",
            "        if dt == object:",
            "            inferred = pd.api.types.infer_dtype(series, skipna=True)",
            "            if inferred in {'string', 'unicode'}: return 'string'",
            "            if inferred == 'boolean': return 'boolean'",
            "            if inferred == 'integer': return 'integer'",
            "            if inferred in {'floating', 'mixed-integer-float'}: return 'float'",
            "            if inferred == 'date': return 'date'",
            "            sample = series.dropna()",
            "            if len(sample) and isinstance(sample.iloc[0], dict): return 'struct'",
            "            if len(sample) and isinstance(sample.iloc[0], (list, np.ndarray)): return 'list'",
            "            return 'unknown'",
            "        if pd.api.types.is_bool_dtype(dt): return 'boolean'",
            "        if pd.api.types.is_integer_dtype(dt): return 'integer'",
            "        if pd.api.types.is_float_dtype(dt): return 'float'",
            "        if pd.api.types.is_datetime64_any_dtype(dt): return 'datetime'",
            "        if pd.api.types.is_timedelta64_dtype(dt): return 'duration'",
            "        if pd.api.types.is_string_dtype(dt): return 'string'",
            "        return 'unknown'",
            "    def spell(v):",
            '        """Format a duplicate key scalar identically to live lookup errors."""',
            "        if isinstance(v, bool): return 'true' if v else 'false'",
            "        if isinstance(v, str):",
            "            return '\"' + v.replace('\\\\', '\\\\\\\\').replace('\"', '\\\\\"') + '\"'",
            "        return str(v)",
            "    label = {'string': 'text', 'boolean': 'Boolean'}",
            "    copyable = {'string', 'integer', 'float', 'decimal', 'boolean', 'date', 'datetime', 'duration'}",
            "    lookup_names = [str(name) for name in lookup.columns]",
            "    for needed in [*(rk for _, rk in keys), *(lo for lo, _ in outputs)]:",
            "        if needed not in lookup_names:",
            "            raise ValueError(f'The lookup file has no column named {needed!r}.')",
            "        if lookup_names.count(needed) > 1:",
            "            raise ValueError(f'The lookup file has more than one column named {needed!r}.')",
            "    for lo, _ in outputs:",
            "        kind = col_kind(lookup.iloc[:, lookup_names.index(lo)])",
            "        if kind not in copyable:",
            '            raise ValueError(f"Lookup column {lo!r} holds {kind} values, which can\'t be added.")',
            "    taken = {fold(str(name)): str(name) for name in df.columns}",
            "    for _, new_col in outputs:",
            "        key = fold(new_col)",
            "        if key in taken:",
            "            raise ValueError(",
            "                f'Look up columns would add {new_col!r}, '",
            "                f'but the data already has a column named {taken[key]!r}.'",
            "            )",
            "        taken[key] = new_col",
            "    key_kinds = []",
            "    for left_col, right_col in keys:",
            "        lk, rk = col_kind(df[left_col]), col_kind(lookup.iloc[:, lookup_names.index(right_col)])",
            "        if lk != rk:",
            "            raise ValueError(",
            '                f"Can\'t match {left_col!r} ({label.get(lk, lk)}) "',
            '                f"with lookup column {right_col!r} ({label.get(rk, rk)}). "',
            "                'Key columns must have the same type.'",
            "            )",
            "        key_kinds.append(rk)",
            "    def norm_part(series, kind):",
            '        """Normalize one key column to Python scalars for exact dict matching."""',
            "        vals = series.to_numpy(dtype=object, na_value=None)",
            "        present = ~np.asarray(series.isna(), dtype=bool)",
            "        if kind == 'integer':",
            "            return [int(v) if ok else None for v, ok in zip(vals, present)]",
            "        if kind == 'boolean':",
            "            return [bool(v) if ok else None for v, ok in zip(vals, present)]",
            "        return [v if ok else None for v, ok in zip(vals, present)]",
            "    right_parts = [",
            "        norm_part(lookup.iloc[:, lookup_names.index(rk)], k) for (_, rk), k in zip(keys, key_kinds)",
            "    ]",
            "    index = {}",
            "    for row_idx, row_key in enumerate(zip(*right_parts)):",
            "        if any(v is None for v in row_key):",
            "            continue",
            "        if row_key in index:",
            "            parts = ' and '.join(f'{rk} = {spell(v)}' for (_, rk), v in zip(keys, row_key))",
            "            raise ValueError(",
            "                f'The lookup file has more than one row where {parts}. '",
            "                'Each key must match at most one row.'",
            "            )",
            "        index[row_key] = row_idx",
            "    left_parts = [norm_part(df[lk], k) for (lk, _), k in zip(keys, key_kinds)]",
            "    matched_gen = (",
            "        -1 if any(v is None for v in rk) else index.get(rk, -1) for rk in zip(*left_parts)",
            "    )",
            "    positions = np.fromiter(matched_gen, dtype=np.int64, count=len(df))",
            "    matched = positions >= 0",
            "    added = []",
            "    for lo, new_col in outputs:",
            "        series = lookup.iloc[:, lookup_names.index(lo)]",
            "        dt = series.dtype",
            "        if isinstance(dt, np.dtype) and dt.kind == 'O':",
            "            vals = np.full(len(df), None, dtype=object)",
            "            vals[matched] = series.to_numpy()[positions[matched]]",
            "            added.append(pd.Series(vals, index=df.index, dtype=object, name=new_col))",
            "            continue",
            "        arr = series.array",
            "        if isinstance(dt, np.dtype) and dt.kind in 'biuf':",
            "            data, mask = series.to_numpy(), np.zeros(len(series), dtype=bool)",
            "            if dt.kind == 'b':",
            "                arr = pd.arrays.BooleanArray(data, mask)",
            "            elif dt.kind == 'f':",
            "                arr = pd.arrays.FloatingArray(",
            "                    data.astype(np.float64 if dt.itemsize > 4 else np.float32), mask",
            "                )",
            "            else:",
            "                arr = pd.arrays.IntegerArray(data, mask)",
            "        added.append(pd.Series(arr.take(positions, allow_fill=True), index=df.index, name=new_col))",
            "    return pd.concat([df, *added], axis=1)",
        ],
    )


def _add_combine_skip_nulls_helper(script: GeneratedScript) -> None:
    script.add_import("import pandas as pd")
    script.add_helper(
        "combine_skip_nulls",
        [
            "def combine_skip_nulls(parts, delimiter):",
            '    """Join text columns while skipping missing values."""',
            "    normalized = [part.astype('string') for part in parts]",
            "    result = pd.Series('', index=normalized[0].index, dtype='string')",
            "    has_value = pd.Series(False, index=normalized[0].index, dtype=bool)",
            "    for part in normalized:",
            "        present = part.notna()",
            "        values = part.fillna('')",
            (
                "        result = result.where(~present, values)"
                ".where(~(present & has_value), result + delimiter + values)"
            ),
            "        has_value = has_value | present",
            "    return result.astype('string')",
        ],
    )


def _add_replace_text_matches_helper(script: GeneratedScript, *, whole_cell: bool, has_row: bool) -> None:
    state = script.helper_state.setdefault("replace_text_matches", {"whole_cell": False, "has_row": False})
    if whole_cell:
        state["whole_cell"] = True
    if has_row:
        state["has_row"] = True
    use_whole = bool(state["whole_cell"])
    use_row = bool(state["has_row"])
    script.add_import("import re")
    script.add_import("import pandas as pd")
    sig_parts = ["series", "pattern", "replacement"]
    if use_whole:
        sig_parts.append("whole_cell=False")
    if use_row:
        sig_parts.append("row=None")
    lines = [
        f"def replace_text_matches({', '.join(sig_parts)}):",
        '    """Replace matching text in a text column while preserving its dtype."""',
    ]
    if use_row:
        lines.extend(
            [
                "    if row is not None and not 0 <= row < len(series):",
                (
                    "        raise ValueError("
                    "f'Replace targets row {row + 1:,}, but the dataframe has {len(series):,} rows.')"
                ),
            ]
        )
    lines.extend(
        [
            "    matcher = re.compile(pattern)",
            "    def update(value):",
            '        """Replace matches in a single non-missing string value."""',
            "        if value is None or value is pd.NA:",
            "            return value",
            "        text = value if isinstance(value, str) else str(value)",
        ]
    )
    if use_whole:
        lines.extend(
            [
                "        if whole_cell:",
                "            return replacement if matcher.fullmatch(text) else value",
            ]
        )
    lines.extend(
        [
            "        replaced, count = matcher.subn(lambda _: replacement, text)",
            "        return replaced if count else value",
        ]
    )
    if use_row:
        lines.extend(
            [
                "    if row is None:",
                "        updated = series.map(update, na_action='ignore')",
                "        return updated.astype(series.dtype) if updated.dtype != series.dtype else updated",
                "    result = series.copy()",
                "    result.iloc[row] = update(result.iloc[row])",
                "    return result",
            ]
        )
    else:
        lines.extend(
            [
                "    updated = series.map(update, na_action='ignore')",
                "    return updated.astype(series.dtype) if updated.dtype != series.dtype else updated",
            ]
        )
    script.helpers["replace_text_matches"] = lines
