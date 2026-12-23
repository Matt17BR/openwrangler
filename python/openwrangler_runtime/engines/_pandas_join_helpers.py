from __future__ import annotations


def _open_wrangler_join_rows(left, right, join_type, keys, outputs, summary=None):
    """Join right onto left with typed keys, deterministic ordering, and a bounded output guard."""
    from datetime import date, datetime

    import numpy as np
    import pandas as pd

    def col_kind(series):
        """Classify a Pandas Series into its join semantic type."""
        dtype = series.dtype
        arrow = getattr(dtype, "pyarrow_dtype", None)
        if arrow is not None:
            import pyarrow as pa

            if pa.types.is_boolean(arrow):
                return "boolean"
            if pa.types.is_integer(arrow):
                return "integer"
            if pa.types.is_floating(arrow):
                return "float"
            if pa.types.is_decimal(arrow):
                return "decimal"
            if pa.types.is_date(arrow):
                return "date"
            if pa.types.is_timestamp(arrow):
                return "datetime"
            if pa.types.is_duration(arrow):
                return "duration"
            if pa.types.is_binary(arrow) or pa.types.is_large_binary(arrow):
                return "binary"
            if pa.types.is_string(arrow) or pa.types.is_large_string(arrow):
                return "string"
            if pa.types.is_list(arrow) or pa.types.is_large_list(arrow):
                return "list"
            if pa.types.is_struct(arrow):
                return "struct"
        if isinstance(dtype, pd.CategoricalDtype):
            return "string"
        if pd.api.types.is_bool_dtype(dtype):
            return "boolean"
        if pd.api.types.is_integer_dtype(dtype):
            return "integer"
        if pd.api.types.is_float_dtype(dtype):
            return "float"
        if pd.api.types.is_datetime64_any_dtype(dtype):
            return "datetime"
        if pd.api.types.is_timedelta64_dtype(dtype):
            return "duration"
        if dtype == np.dtype(object):
            inferred = pd.api.types.infer_dtype(series, skipna=True)
            mapped = {
                "string": "string",
                "unicode": "string",
                "boolean": "boolean",
                "integer": "integer",
                "floating": "float",
                "mixed-integer-float": "float",
                "decimal": "decimal",
                "datetime": "datetime",
                "datetime64": "datetime",
                "timedelta": "duration",
                "date": "date",
                "bytes": "binary",
            }.get(inferred)
            if mapped is not None:
                return mapped
            if inferred in {"mixed", "empty"}:
                values = [
                    value
                    for value in series
                    if value is not None and not (isinstance(value, float) and np.isnan(value))
                ]
                if not values and not len(series):
                    return "string"
                if values:
                    if all(isinstance(value, bool) for value in values):
                        return "boolean"
                    if all(isinstance(value, (int, np.integer)) and not isinstance(value, bool) for value in values):
                        return "integer"
                    if all(isinstance(value, (float, np.floating)) for value in values):
                        return "float"
                    if all(isinstance(value, date) for value in values):
                        return "date"
                    if all(isinstance(value, (list, tuple)) for value in values):
                        return "list"
                    if all(isinstance(value, dict) for value in values):
                        return "struct"
            return "unknown"
        if pd.api.types.is_string_dtype(dtype):
            return "string"
        return "unknown"

    def portable_fold(name):
        """Fold ASCII case and German sharp s like the shared lookup collision rule."""
        return "".join(
            chr(ord(char) + 32) if "A" <= char <= "Z" else "ss" if char in {"ß", "ẞ"} else char for char in name
        )

    def label(kind):
        """Return the portable type label used in join errors."""
        return "text" if kind == "string" else "Boolean" if kind == "boolean" else kind

    private_prefix = "__open_wrangler_internal_row_id_"
    left_positions = [
        position for position, name in enumerate(left.columns) if not str(name).casefold().startswith(private_prefix)
    ]
    left_names = [str(left.columns[position]) for position in left_positions]
    right_names = [str(name) for name in right.columns]
    for name in right_names:
        if name.casefold().startswith(private_prefix):
            raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    for names, side in ((left_names, "current data"), (right_names, "right table")):
        seen = set()
        for name in names:
            if name in seen:
                raise ValueError(f"Can't join rows because the {side} has more than one column named {name!r}.")
            seen.add(name)
    left_series = {name: left.iloc[:, position] for name, position in zip(left_names, left_positions, strict=True)}
    right_series = {name: right.iloc[:, position] for position, name in enumerate(right_names)}
    left_kinds = {name: col_kind(series) for name, series in left_series.items()}
    right_kinds = {name: col_kind(series) for name, series in right_series.items()}
    key_types = {"string", "integer", "boolean", "date"}
    output_types = {"string", "integer", "float", "decimal", "boolean", "date", "datetime", "duration"}
    for left_name, right_name in keys:
        if left_name not in left_kinds:
            raise ValueError(f"The current data has no column named {left_name!r}.")
        if left_kinds[left_name] not in key_types:
            raise ValueError(
                f"Join tables can match text, integer, Boolean or date keys, not {label(left_kinds[left_name])} "
                f"column {left_name!r}."
            )
        if right_name not in right_kinds:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        if right_kinds[right_name] != left_kinds[left_name]:
            raise ValueError(
                f"Can't match {left_name!r} ({label(left_kinds[left_name])}) with right column {right_name!r} "
                f"({label(right_kinds[right_name])}). Key columns must have the same type."
            )
    for index in range(len(outputs)):
        right_name = outputs[index][0]
        if right_name not in right_kinds:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        if right_kinds[right_name] not in output_types:
            raise ValueError(
                f"Join output column {right_name!r} holds {label(right_kinds[right_name])} values, "
                "which can't be added."
            )
    taken = {portable_fold(name): name for name in left_names}
    for index in range(len(outputs)):
        new_name = outputs[index][1]
        key = portable_fold(new_name)
        if key in taken:
            raise ValueError(
                f"Join tables would add {new_name!r}, but the data already has a column named {taken[key]!r}."
            )
        taken[key] = new_name

    def key_parts(series, kind):
        """Return comparable object values and a null mask for one typed key column."""
        missing = np.asarray(series.isna(), dtype=bool)
        values = series.astype(object).to_numpy(dtype=object, na_value=None)
        if kind == "date":
            normalized = np.empty(len(values), dtype=object)
            for index, value in enumerate(values):
                if value is None or missing[index]:
                    normalized[index] = None
                elif isinstance(value, datetime):
                    normalized[index] = value.date()
                elif isinstance(value, date):
                    normalized[index] = value
                else:
                    normalized[index] = pd.Timestamp(value).date()
            values = normalized
        return values, missing

    def key_frame(names, sides, mask):
        """Build one non-null key frame with row positions for joining."""
        data: dict[str, object] = {"__ow_pos": np.flatnonzero(mask).astype(np.int64)}
        for index in range(len(sides)):
            values = sides[index][1][0]
            data[f"__ow_k{index}"] = pd.Series(values[mask], dtype=object)
        return pd.DataFrame(data)

    left_key_data = []
    right_key_data = []
    left_valid = np.ones(len(left), dtype=bool)
    right_valid = np.ones(len(right), dtype=bool)
    for left_name, right_name in keys:
        kind = left_kinds[left_name]
        left_values, left_missing = key_parts(left_series[left_name], kind)
        right_values, right_missing = key_parts(right_series[right_name], kind)
        left_valid &= ~left_missing
        right_valid &= ~right_missing
        left_key_data.append((left_name, (left_values, left_missing)))
        right_key_data.append((right_name, (right_values, right_missing)))
    key_columns = [f"__ow_k{index}" for index in range(len(keys))]
    left_keys = key_frame(left_names, left_key_data, left_valid)
    right_keys = key_frame(right_names, right_key_data, right_valid)
    left_rows = len(left)
    right_rows = len(right)
    matched_pairs = 0
    matched_left = 0
    matched_right = 0
    left_freq = None
    right_freq = None
    if len(left_keys) and len(right_keys):
        left_freq = left_keys.groupby(key_columns, dropna=False, sort=False).size().to_frame("__ow_lc").reset_index()
        right_freq = right_keys.groupby(key_columns, dropna=False, sort=False).size().to_frame("__ow_rc").reset_index()
        common = left_freq.merge(right_freq, on=key_columns, how="inner", sort=False)
        if len(common):
            products = common["__ow_lc"].to_numpy(dtype=np.int64) * common["__ow_rc"].to_numpy(dtype=np.int64)
            matched_pairs = int(products.sum())
            matched_left = int(common["__ow_lc"].sum())
            matched_right = int(common["__ow_rc"].sum())
    duplicate_right_rows = 0
    if right_freq is not None:
        duplicate_right_rows = int(right_freq.loc[right_freq["__ow_rc"] > 1, "__ow_rc"].sum())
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

    def nullable_target(dtype):
        """Return a nullable dtype for filling missing rows in a numpy column."""
        if isinstance(dtype, pd.api.extensions.ExtensionDtype):
            return dtype
        if isinstance(dtype, np.dtype):
            if dtype.kind in "iu":
                return pd.Int64Dtype() if dtype.kind == "i" or dtype.itemsize < 8 else pd.UInt64Dtype()
            if dtype.kind == "b":
                return pd.BooleanDtype()
        return dtype

    def take_series(series, positions):
        """Select rows by position with -1 as a typed missing value."""
        positions = np.asarray(positions, dtype=np.int64)
        if not np.any(positions < 0):
            return series.iloc[positions].reset_index(drop=True)
        dtype = series.dtype
        if dtype == np.dtype(object):
            raw = series.to_numpy(dtype=object, na_value=None)
            output = np.empty(len(positions), dtype=object)
            present = positions >= 0
            output[present] = raw[positions[present]]
            output[~present] = None
            return pd.Series(output, dtype=object).reset_index(drop=True)
        if isinstance(dtype, np.dtype) and dtype.kind in "iub":
            target = nullable_target(dtype)
            converted = pd.Series(pd.array(series, dtype=target))
            return pd.Series(converted.array.take(positions, allow_fill=True)).reset_index(drop=True)
        taken = series.array.take(positions, allow_fill=True)
        result = pd.Series(taken)
        if isinstance(result.dtype, pd.CategoricalDtype):
            result = result.astype("category")
        return result.reset_index(drop=True)

    def coalesce_key(left_series_value, left_positions_value, right_series_value, right_positions_value, kind):
        """Build a left key column, filling unmatched right rows from the right key column."""
        lvalues = left_series_value.astype(object).to_numpy(dtype=object, na_value=None)
        rvalues = right_series_value.astype(object).to_numpy(dtype=object, na_value=None)
        if kind == "date":
            for values in (lvalues, rvalues):
                for index, value in enumerate(values):
                    if isinstance(value, datetime):
                        values[index] = value.date()
        count = len(left_positions_value)
        output = np.empty(count, dtype=object)
        present = left_positions_value >= 0
        output[present] = lvalues[left_positions_value[present]]
        output[~present] = rvalues[right_positions_value[~present]]
        missing = np.array(
            [value is None or value is pd.NA or (isinstance(value, float) and np.isnan(value)) for value in output],
            dtype=bool,
        )
        if kind == "integer":
            try:
                return pd.Series(pd.array(output, dtype="Int64")).reset_index(drop=True)
            except (TypeError, ValueError, OverflowError):
                pass
        elif kind == "boolean":
            return pd.Series(pd.array(output, dtype="boolean")).reset_index(drop=True)
        elif kind == "date":
            dtype = left_series_value.dtype
            if dtype == right_series_value.dtype and isinstance(dtype, pd.api.extensions.ExtensionDtype):
                try:
                    return pd.Series(pd.array(output, dtype=dtype)).reset_index(drop=True)
                except (TypeError, ValueError):
                    pass
            return pd.Series(output, dtype=object).reset_index(drop=True)
        if kind == "string" and not np.any(missing):
            dtype = left_series_value.dtype
            if dtype == right_series_value.dtype and isinstance(dtype, pd.api.extensions.ExtensionDtype):
                try:
                    return pd.Series(pd.array(output, dtype=dtype)).reset_index(drop=True)
                except (TypeError, ValueError):
                    pass
        return pd.Series(output, dtype=object).reset_index(drop=True)

    matched_left_positions = np.empty(0, dtype=np.int64)
    matched_right_positions = np.empty(0, dtype=np.int64)
    if join_type in {"semi", "anti"}:
        distinct_right = pd.DataFrame(right_keys[key_columns]).drop_duplicates()
        hits = left_keys[key_columns + ["__ow_pos"]].merge(
            distinct_right[key_columns], on=key_columns, how="inner", sort=False
        )
        hit_mask = np.zeros(left_rows, dtype=bool)
        if len(hits):
            hit_mask[hits["__ow_pos"].to_numpy(dtype=np.int64)] = True
        selected = np.flatnonzero(hit_mask if join_type == "semi" else ~hit_mask)
        left_positions_out = selected
        right_positions_out = np.full(len(selected), -1, dtype=np.int64)
    else:
        matched = pd.merge(
            left_keys[key_columns + ["__ow_pos"]],
            right_keys[key_columns + ["__ow_pos"]],
            on=key_columns,
            how="inner",
            suffixes=("__ow_l", "__ow_r"),
            sort=False,
        )
        if len(matched):
            lpos = matched["__ow_pos__ow_l"].to_numpy(dtype=np.int64)
            rpos = matched["__ow_pos__ow_r"].to_numpy(dtype=np.int64)
            order = np.lexsort((rpos, lpos))
            matched_left_positions = lpos[order]
            matched_right_positions = rpos[order]
        if join_type == "inner":
            left_positions_out = matched_left_positions
            right_positions_out = matched_right_positions
        elif join_type == "left":
            left_hit = np.zeros(left_rows, dtype=bool)
            left_hit[matched_left_positions] = True
            unmatched = np.flatnonzero(~left_hit)
            left_positions_out = np.concatenate([matched_left_positions, unmatched])
            right_positions_out = np.concatenate([matched_right_positions, np.full(len(unmatched), -1, dtype=np.int64)])
            order = np.lexsort((right_positions_out, left_positions_out))
            left_positions_out = left_positions_out[order]
            right_positions_out = right_positions_out[order]
        elif join_type == "right":
            right_hit = np.zeros(right_rows, dtype=bool)
            right_hit[matched_right_positions] = True
            unmatched = np.flatnonzero(~right_hit)
            left_positions_out = np.concatenate([matched_left_positions, np.full(len(unmatched), -1, dtype=np.int64)])
            right_positions_out = np.concatenate([matched_right_positions, unmatched])
            sort_left = np.where(left_positions_out >= 0, left_positions_out, left_rows + right_positions_out)
            order = np.lexsort((right_positions_out, sort_left))
            left_positions_out = left_positions_out[order]
            right_positions_out = right_positions_out[order]
        else:
            left_hit = np.zeros(left_rows, dtype=bool)
            left_hit[matched_left_positions] = True
            right_hit = np.zeros(right_rows, dtype=bool)
            right_hit[matched_right_positions] = True
            left_extra = np.flatnonzero(~left_hit)
            right_extra = np.flatnonzero(~right_hit)
            left_positions_out = np.concatenate(
                [
                    matched_left_positions,
                    left_extra,
                    np.full(len(right_extra), -1, dtype=np.int64),
                ]
            )
            right_positions_out = np.concatenate(
                [
                    matched_right_positions,
                    np.full(len(left_extra), -1, dtype=np.int64),
                    right_extra,
                ]
            )
            sort_left = np.where(left_positions_out >= 0, left_positions_out, left_rows + right_positions_out)
            order = np.lexsort((right_positions_out, sort_left))
            left_positions_out = left_positions_out[order]
            right_positions_out = right_positions_out[order]

    output = {}
    key_columns_out = {left_name: right_name for left_name, right_name in keys}
    for name in left_names:
        if join_type in {"right", "full"} and name in key_columns_out and np.any(left_positions_out < 0):
            output[name] = coalesce_key(
                left_series[name],
                left_positions_out,
                right_series[key_columns_out[name]],
                right_positions_out,
                left_kinds[name],
            )
        else:
            output[name] = take_series(left_series[name], left_positions_out)
    for right_name, new_name in outputs:
        output[new_name] = take_series(right_series[right_name], right_positions_out)
    return pd.DataFrame(output).reset_index(drop=True)
