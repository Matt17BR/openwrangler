"""Polars helpers for inner, left, right, full, semi, and anti joins with typed keys."""

from __future__ import annotations


def join_rows(frame, right, join_type, keys, outputs, summary=None):
    """Join right onto frame by typed keys, preserving deterministic order and guarding row explosion."""
    import polars as pl

    def family(dtype):
        """Map a Polars dtype to its join semantic family."""
        if dtype.is_integer():
            return "integer"
        if dtype.is_float():
            return "float"
        base = dtype.base_type()
        if base in (pl.String, pl.Categorical, pl.Enum):
            return "string"
        return {
            pl.Boolean: "boolean",
            pl.Date: "date",
            pl.Datetime: "datetime",
            pl.Decimal: "decimal",
            pl.Duration: "duration",
            pl.Binary: "binary",
            pl.Struct: "struct",
            pl.List: "list",
            pl.Array: "list",
        }.get(base, "unknown")

    def label(kind):
        """Return the portable type label used in join errors."""
        return "text" if kind == "string" else "Boolean" if kind == "boolean" else kind

    def fold(name):
        """Fold ASCII letters and eszett for portable output collision checks."""
        return "".join(
            chr(ord(char) + 32) if "A" <= char <= "Z" else "ss" if char in ("\u00df", "\u1e9e") else char
            for char in name
        )

    def integer_target(left_dtype, right_dtype):
        """Choose one integer dtype that holds both signed and unsigned ranges."""
        if left_dtype == right_dtype:
            return left_dtype
        widths = {
            "Int8": 8,
            "Int16": 16,
            "Int32": 32,
            "Int64": 64,
            "Int128": 128,
            "UInt8": 8,
            "UInt16": 16,
            "UInt32": 32,
            "UInt64": 64,
            "UInt128": 128,
        }
        names = [str(left_dtype), str(right_dtype)]
        signed = any(name.startswith("Int") for name in names)
        width = max(widths.get(name, 64) for name in names)
        if signed:
            unsigned_width = max((widths.get(name, 0) for name in names if name.startswith("UInt")), default=0)
            width = max(width, unsigned_width + 1 if unsigned_width else 0)
            if width > 64:
                return getattr(pl, "Int128", pl.Int64)
            return getattr(pl, f"Int{width}", pl.Int64)
        if width > 64:
            return getattr(pl, "UInt128", pl.UInt64)
        return getattr(pl, f"UInt{width}", pl.UInt64)

    def common_dtype(kind, left_dtype, right_dtype):
        """Choose the exact comparable dtype for one pair of join keys."""
        if kind == "string":
            return pl.String
        if kind == "integer":
            return integer_target(left_dtype, right_dtype)
        if kind == "boolean":
            return pl.Boolean
        return pl.Date

    left_lazy = isinstance(frame, pl.LazyFrame)
    left_lf = frame if left_lazy else frame.lazy()
    right_lf = right if isinstance(right, pl.LazyFrame) else right.lazy()
    left_schema = left_lf.collect_schema()
    right_schema = right_lf.collect_schema()
    private_prefix = "__open_wrangler_internal_row_id_"
    left_names = [name for name in left_schema.names() if not name.casefold().startswith(private_prefix)]
    right_names = list(right_schema.names())
    for name in right_names:
        if name.casefold().startswith(private_prefix):
            raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    for names, side in ((left_names, "current data"), (right_names, "right table")):
        seen = set()
        for name in names:
            if name in seen:
                raise ValueError(f"Can't join rows because the {side} has more than one column named {name!r}.")
            seen.add(name)
    left_types = {name: family(left_schema[name]) for name in left_names}
    right_types = {name: family(right_schema[name]) for name in right_names}
    key_types = {"string", "integer", "boolean", "date"}
    output_types = {"string", "integer", "float", "decimal", "boolean", "date", "datetime", "duration"}
    for left_name, right_name in keys:
        if left_name not in left_types:
            raise ValueError(f"The current data has no column named {left_name!r}.")
        if left_types[left_name] not in key_types:
            raise ValueError(
                f"Join tables can match text, integer, Boolean or date keys, not {label(left_types[left_name])} "
                f"column {left_name!r}."
            )
        if right_name not in right_types:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        if right_types[right_name] != left_types[left_name]:
            raise ValueError(
                f"Can't match {left_name!r} ({label(left_types[left_name])}) with right column {right_name!r} "
                f"({label(right_types[right_name])}). Key columns must have the same type."
            )
    for index in range(len(outputs)):
        right_name = outputs[index][0]
        if right_name not in right_types:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        if right_types[right_name] not in output_types:
            raise ValueError(
                f"Join output column {right_name!r} holds {label(right_types[right_name])} values, "
                "which can't be added."
            )
    taken = {fold(name): name for name in left_names}
    for index in range(len(outputs)):
        new_name = outputs[index][1]
        key = fold(new_name)
        if key in taken:
            raise ValueError(
                f"Join tables would add {new_name!r}, but the data already has a column named {taken[key]!r}."
            )
        taken[key] = new_name

    used = set(left_names) | set(right_names) | {"__ow_join_lpos", "__ow_join_rpos"}
    counter = 0

    def unique_name(prefix):
        """Return one temporary column name not used by either input."""
        nonlocal counter
        while True:
            candidate = f"{prefix}{counter}"
            counter += 1
            if candidate not in used:
                used.add(candidate)
                return candidate

    left_temp = {name: unique_name("__ow_join_left_") for name in left_names}
    right_needed = list(
        dict.fromkeys([right_name for key_pair in keys for right_name in [key_pair[1]]] + [item[0] for item in outputs])
    )
    right_temp = {name: unique_name("__ow_join_right_") for name in right_needed}
    left_pos = unique_name("__ow_join_lpos_")
    right_pos = unique_name("__ow_join_rpos_")
    left_key_names = [unique_name("__ow_join_lkey_") for _ in keys]
    right_key_names = [unique_name("__ow_join_rkey_") for _ in keys]
    key_dtypes = []
    for left_name, right_name in keys:
        key_dtypes.append(common_dtype(left_types[left_name], left_schema[left_name], right_schema[right_name]))

    left_prepared = (
        left_lf.with_row_index(left_pos)
        .select(
            [
                pl.col(left_pos).cast(pl.Int64).alias(left_pos),
                *[pl.col(name).alias(left_temp[name]) for name in left_names],
            ]
        )
        .with_columns(
            [
                pl.col(temp_name).cast(dtype).alias(key_name)
                for temp_name, key_name, dtype in zip(
                    [left_temp[left_name] for key_pair in keys for left_name in [key_pair[0]]],
                    left_key_names,
                    key_dtypes,
                    strict=True,
                )
            ]
        )
    )
    right_prepared = (
        right_lf.with_row_index(right_pos)
        .select(
            [
                pl.col(right_pos).cast(pl.Int64).alias(right_pos),
                *[pl.col(name).alias(right_temp[name]) for name in right_needed],
            ]
        )
        .with_columns(
            [
                pl.col(temp_name).cast(dtype).alias(key_name)
                for temp_name, key_name, dtype in zip(
                    [right_temp[right_name] for key_pair in keys for right_name in [key_pair[1]]],
                    right_key_names,
                    key_dtypes,
                    strict=True,
                )
            ]
        )
    )
    key_names = [f"__ow_join_summary_key_{index}" for index in range(len(keys))]
    left_key_frame = left_lf.select(
        [
            pl.col(left_name).cast(dtype).alias(key_name)
            for key_pair, dtype, key_name in zip(keys, key_dtypes, key_names, strict=True)
            for left_name in [key_pair[0]]
        ]
    ).filter(pl.all_horizontal([pl.col(name).is_not_null() for name in key_names]))
    right_key_frame = right_lf.select(
        [
            pl.col(right_name).cast(dtype).alias(key_name)
            for key_pair, dtype, key_name in zip(keys, key_dtypes, key_names, strict=True)
            for right_name in [key_pair[1]]
        ]
    ).filter(pl.all_horizontal([pl.col(name).is_not_null() for name in key_names]))
    left_rows = int(left_lf.select(pl.len()).collect().item())
    right_rows = int(right_lf.select(pl.len()).collect().item())
    left_freq = left_key_frame.group_by(key_names).len().rename({"len": "__ow_lc"})
    right_freq = right_key_frame.group_by(key_names).len().rename({"len": "__ow_rc"})
    common = left_freq.join(right_freq, on=key_names, how="inner", nulls_equal=False)
    common_rows = (
        common.select(
            [
                (pl.col("__ow_lc") * pl.col("__ow_rc")).sum().alias("pairs"),
                pl.col("__ow_lc").sum().alias("matched_left"),
                pl.col("__ow_rc").sum().alias("matched_right"),
            ]
        )
        .collect()
        .row(0, named=True)
    )
    matched_pairs = int(common_rows["pairs"] or 0)
    matched_left = int(common_rows["matched_left"] or 0)
    matched_right = int(common_rows["matched_right"] or 0)
    duplicate_right_rows = int(
        right_freq.filter(pl.col("__ow_rc") > 1).select(pl.col("__ow_rc").sum().alias("duplicates")).collect().item()
        or 0
    )
    unmatched_left = left_rows - matched_left
    unmatched_right = right_rows - matched_right
    if summary is not None:
        summary.update(
            left_rows=left_rows,
            right_rows=right_rows,
            matched_left=matched_left,
            unmatched_left=unmatched_left,
            unmatched_right=unmatched_right,
            matched_pairs=matched_pairs,
            duplicate_right_rows=duplicate_right_rows,
        )
    if join_type in {"inner", "left", "right", "full"}:
        predicted = matched_pairs
        if join_type in {"left", "full"}:
            predicted += unmatched_left
        if join_type in {"right", "full"}:
            predicted += unmatched_right
        if predicted > 5_000_000:
            raise ValueError(
                f"Join would produce {predicted:,} rows, exceeding the limit of 5,000,000. "
                "Filter the inputs or choose a different join type before trying again."
            )
    if join_type in {"semi", "anti"}:
        right_distinct = (
            right_prepared.select(
                [
                    pl.col(key_name).alias(left_key_name)
                    for key_name, left_key_name in zip(right_key_names, left_key_names, strict=True)
                ]
            )
            .unique()
            .filter(pl.all_horizontal([pl.col(name).is_not_null() for name in left_key_names]))
        )
        if join_type == "semi":
            result = left_prepared.join(right_distinct, on=left_key_names, how="semi").sort(left_pos)
        else:
            left_nonnull = left_prepared.filter(
                pl.all_horizontal([pl.col(name).is_not_null() for name in left_key_names])
            )
            left_null = left_prepared.filter(pl.any_horizontal([pl.col(name).is_null() for name in left_key_names]))
            kept = left_nonnull.join(right_distinct, on=left_key_names, how="anti")
            result = pl.concat([kept, left_null], how="diagonal_relaxed").sort(left_pos)
        result = result.select([pl.col(left_temp[name]).alias(name) for name in left_names])
        return result if left_lazy else result.collect()
    joined = left_prepared.join(
        right_prepared,
        left_on=left_key_names,
        right_on=right_key_names,
        how=join_type,
        nulls_equal=False,
        suffix=unique_name("__ow_join_suffix_"),
    )
    sort_left = unique_name("__ow_join_sort_left_")
    sort_right = unique_name("__ow_join_sort_right_")
    ordered = joined.with_columns(
        pl.when(pl.col(left_pos).is_not_null())
        .then(pl.col(left_pos))
        .otherwise(left_rows + pl.col(right_pos))
        .alias(sort_left),
        pl.col(right_pos).fill_null(-1).alias(sort_right),
    ).sort([sort_left, sort_right])
    key_lookup = {left_name: right_name for left_name, right_name in keys}
    output_expressions = []
    for name in left_names:
        if join_type in {"right", "full"} and name in key_lookup:
            right_name = key_lookup[name]
            dtype = key_dtypes[[left_name for key_pair in keys for left_name in [key_pair[0]]].index(name)]
            output_expressions.append(
                pl.coalesce(
                    [
                        pl.col(left_temp[name]).cast(dtype),
                        pl.col(right_temp[right_name]).cast(dtype),
                    ]
                ).alias(name)
            )
        else:
            output_expressions.append(pl.col(left_temp[name]).alias(name))
    for right_name, new_name in outputs:
        output_expressions.append(pl.col(right_temp[right_name]).alias(new_name))
    result = ordered.select(output_expressions)
    return result if left_lazy else result.collect()
