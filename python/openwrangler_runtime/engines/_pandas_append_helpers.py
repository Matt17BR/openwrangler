"""Pandas helpers for appending rows from another dataframe or a lookup-style file."""

from __future__ import annotations


def _open_wrangler_append_rows(left, right):
    """Append rows from right after left with exact column names and strict type widening."""
    from datetime import date, datetime, timedelta
    from decimal import Decimal

    import numpy as np
    import pandas as pd

    def col_kind(series):
        """Classify a Pandas Series into its append semantic type."""
        dtype = series.dtype
        arrow = getattr(dtype, "pyarrow_dtype", None)
        if arrow is not None:
            import pyarrow as pa

            if pa.types.is_struct(arrow):
                return "struct"
            if pa.types.is_list(arrow) or pa.types.is_large_list(arrow):
                return "list"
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
                "timedelta64": "duration",
                "bytes": "binary",
            }.get(inferred)
            if mapped is not None:
                return mapped
            if not len(series):
                return "string"

            def missing(value):
                """Return whether one object-column scalar counts as missing."""
                if value is None or value is pd.NA or value is pd.NaT:
                    return True
                return isinstance(value, float) and np.isnan(value)

            values = series.array
            if inferred == "date":
                values = values.unique()
            values = [value for value in values if not missing(value)]
            if values and all(isinstance(value, bool) for value in values):
                return "boolean"
            if values and all(isinstance(value, (int, np.integer)) and not isinstance(value, bool) for value in values):
                return "integer"
            if values and all(isinstance(value, (float, np.floating)) for value in values):
                return "float"
            if values and all(isinstance(value, Decimal) for value in values):
                return "decimal"
            if values and all(isinstance(value, datetime) for value in values):
                return "datetime"
            if values and all(isinstance(value, date) for value in values):
                return "date"
            if values and all(isinstance(value, (timedelta, np.timedelta64)) for value in values):
                return "duration"
            if values and all(isinstance(value, (bytes, bytearray)) for value in values):
                return "binary"
            if values and all(isinstance(value, (list, tuple)) for value in values):
                return "list"
            if values and all(isinstance(value, dict) for value in values):
                return "struct"
            return "string"
        if pd.api.types.is_string_dtype(dtype):
            return "string"
        return "unknown"

    def label(name):
        """Return one portable type label for append error messages."""
        return {"string": "text", "boolean": "Boolean"}.get(name, name)

    private_prefix = "__open_wrangler_internal_row_id_"
    left_positions = [
        position for position, name in enumerate(left.columns) if not str(name).casefold().startswith(private_prefix)
    ]
    left_names = [str(left.columns[position]) for position in left_positions]
    right_names = [str(name) for name in right.columns]
    for name in right_names:
        if name.casefold().startswith(private_prefix):
            raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    for names, side in ((left_names, "current data"), (right_names, "appended data")):
        seen = set()
        for name in names:
            if name in seen:
                raise ValueError(f"Can't append rows because the {side} has more than one column named {name!r}.")
            seen.add(name)

    left_series = {name: left.iloc[:, position] for name, position in zip(left_names, left_positions, strict=True)}
    right_series = {name: right.iloc[:, position] for position, name in enumerate(right_names)}
    if len(right) == 0:
        output = {name: left_series[name].reset_index(drop=True) for name in left_names}
        for name in right_names:
            if name in output:
                continue
            dtype = right_series[name].dtype
            if isinstance(dtype, np.dtype) and dtype.kind in "iu":
                dtype = pd.Int64Dtype()
            elif isinstance(dtype, np.dtype) and dtype.kind == "b":
                dtype = pd.BooleanDtype()
            if len(left) == 0:
                output[name] = pd.Series([], dtype=dtype)
            elif isinstance(dtype, pd.CategoricalDtype):
                output[name] = pd.Series(
                    pd.Categorical([None] * len(left), categories=dtype.categories, ordered=dtype.ordered)
                )
            else:
                output[name] = pd.Series([None] * len(left), dtype=dtype)
        return pd.DataFrame(output).reset_index(drop=True)
    left_kinds = {name: col_kind(series) for name, series in left_series.items()}
    right_kinds = {name: col_kind(series) for name, series in right_series.items()}
    supported = {
        "string",
        "integer",
        "float",
        "decimal",
        "boolean",
        "datetime",
        "date",
        "duration",
        "binary",
        "list",
        "struct",
    }
    ordered = [*left_names, *(name for name in right_names if name not in left_series)]
    plan = []
    for name in ordered:
        left_type = left_kinds.get(name)
        right_type = right_kinds.get(name)
        if left_type is not None and right_type is not None:
            if left_type == right_type:
                common = left_type
            elif {left_type, right_type} == {"integer", "float"}:
                common = "float"
            else:
                raise ValueError(
                    f"Can't append column {name!r}: incompatible types "
                    f"{label(left_type)} (current data) and {label(right_type)} (appended data). "
                    "Convert one side to a compatible type first."
                )
        else:
            common = left_type if left_type is not None else right_type
            if common not in supported:
                raise ValueError(f"Can't append column {name!r}: unsupported column type {label(common)}.")
        plan.append((name, common, left_type, right_type))

    def nullable_target(dtype):
        """Return a dtype that can hold missing values for padding rows."""
        if isinstance(dtype, pd.api.extensions.ExtensionDtype):
            return dtype
        if isinstance(dtype, np.dtype):
            if dtype.kind in "iu":
                return pd.Int64Dtype()
            if dtype.kind == "b":
                return pd.BooleanDtype()
        return dtype

    def missing_part(length, dtype):
        """Create a missing-value Series of the requested length and dtype."""
        if length == 0:
            return pd.Series([], dtype=dtype)
        if dtype == np.dtype(object):
            return pd.Series([None] * length, dtype=object)
        if isinstance(dtype, pd.CategoricalDtype):
            return pd.Series(pd.Categorical([None] * length, categories=dtype.categories, ordered=dtype.ordered))
        return pd.Series(pd.array([None] * length, dtype=dtype))

    def canonical_dtype(kind, left_dtype, right_dtype):
        """Choose the target dtype for equal semantic types with different raw dtypes."""
        if left_dtype == right_dtype:
            return left_dtype
        if kind == "string":
            return np.dtype(object)
        if kind == "integer":
            return pd.Int64Dtype()
        if kind == "float":
            return np.dtype("float64")
        if kind == "boolean":
            return pd.BooleanDtype()
        if kind in {"date", "decimal", "list", "struct", "binary"}:
            return np.dtype(object)
        if kind in {"datetime", "duration"}:
            if isinstance(left_dtype, pd.ArrowDtype) or isinstance(right_dtype, pd.ArrowDtype):
                return np.dtype("datetime64[us]" if kind == "datetime" else "timedelta64[us]")
            return left_dtype
        return left_dtype

    def cast_part(series, target, name):
        """Cast one side to the target dtype while keeping missing values explicit."""
        if series.dtype == target:
            return series.reset_index(drop=True)
        try:
            if target == np.dtype(object):
                values = []
                for value in series.astype(object).tolist():
                    if value is pd.NA or value is pd.NaT:
                        values.append(None)
                    else:
                        values.append(value)
                return pd.Series(values, dtype=object)
            if isinstance(target, np.dtype) and target.kind in "mM":
                converted = pd.to_datetime(series) if target.kind == "M" else pd.to_timedelta(series)
                return converted.astype(target).reset_index(drop=True)
            return series.astype(target).reset_index(drop=True)
        except (TypeError, ValueError) as error:
            raise ValueError(f"Can't append column {name!r}: {error}") from error

    left_length = len(left)
    right_length = len(right)
    output = {}
    for name, common, left_type, right_type in plan:
        left_part = left_series.get(name)
        right_part = right_series.get(name)
        if left_part is not None and right_part is not None:
            if left_type != right_type:
                target = np.dtype("float64")
            else:
                target = canonical_dtype(common, left_part.dtype, right_part.dtype)
        elif left_part is not None:
            target = nullable_target(left_part.dtype) if right_length else left_part.dtype
        else:
            assert right_part is not None
            target = nullable_target(right_part.dtype) if left_length else right_part.dtype
        converted_left = (
            cast_part(left_part, target, name) if left_part is not None else missing_part(left_length, target)
        )
        converted_right = (
            cast_part(right_part, target, name) if right_part is not None else missing_part(right_length, target)
        )
        output[name] = pd.concat([converted_left, converted_right], ignore_index=True)
    result = pd.DataFrame(output)
    return result.reset_index(drop=True)
