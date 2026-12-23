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

            for names, kind in (
                ("is_struct", "struct"),
                ("is_boolean", "boolean"),
                ("is_integer", "integer"),
                ("is_floating", "float"),
                ("is_decimal", "decimal"),
                ("is_date", "date"),
                ("is_timestamp", "datetime"),
                ("is_duration", "duration"),
                ("is_binary|is_large_binary", "binary"),
                ("is_string|is_large_string", "string"),
                ("is_list|is_large_list", "list"),
            ):
                if any(getattr(pa.types, name)(arrow) for name in names.split("|")):
                    return kind
        if isinstance(dtype, pd.CategoricalDtype):
            return "string"
        for name, kind in (
            ("is_bool_dtype", "boolean"),
            ("is_integer_dtype", "integer"),
            ("is_float_dtype", "float"),
            ("is_datetime64_any_dtype", "datetime"),
            ("is_timedelta64_dtype", "duration"),
        ):
            if getattr(pd.api.types, name)(dtype):
                return kind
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
                return (
                    value is None or value is pd.NA or value is pd.NaT or (isinstance(value, float) and np.isnan(value))
                )

            values = series.array
            if inferred == "date":
                values = values.unique()
            values = [value for value in values if not missing(value)]
            checks = (
                (bool, (), "boolean"),
                ((int, np.integer), (bool,), "integer"),
                ((float, np.floating), (), "float"),
                (Decimal, (), "decimal"),
                (datetime, (), "datetime"),
                (date, (), "date"),
                ((timedelta, np.timedelta64), (), "duration"),
                ((bytes, bytearray), (), "binary"),
                ((list, tuple), (), "list"),
                (dict, (), "struct"),
            )
            for types, excluded, kind in checks:
                if values and all(
                    isinstance(value, types) and not (excluded and isinstance(value, excluded)) for value in values
                ):
                    return kind
            return "string"
        return "string" if pd.api.types.is_string_dtype(dtype) else "unknown"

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
        if len(set(names)) != len(names):
            duplicate = next(name for index, name in enumerate(names) if name in names[:index])
            raise ValueError(f"Can't append rows because the {side} has more than one column named {duplicate!r}.")
    left_series = {name: left.iloc[:, position] for name, position in zip(left_names, left_positions, strict=True)}
    right_series = {name: right.iloc[:, position] for position, name in enumerate(right_names)}
    if len(right) == 0:
        output = {name: left_series[name].reset_index(drop=True) for name in left_names}
        for name in right_names:
            if name in output:
                continue
            dtype = right_series[name].dtype
            dtype = pd.Int64Dtype() if isinstance(dtype, np.dtype) and dtype.kind in "iu" else dtype
            dtype = pd.BooleanDtype() if isinstance(dtype, np.dtype) and dtype.kind == "b" else dtype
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
        left_type, right_type = left_kinds.get(name), right_kinds.get(name)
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
            return pd.Int64Dtype() if dtype.kind in "iu" else pd.BooleanDtype() if dtype.kind == "b" else dtype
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
        mapping = {
            "string": np.dtype(object),
            "integer": pd.Int64Dtype(),
            "float": np.dtype("float64"),
            "boolean": pd.BooleanDtype(),
            "date": np.dtype(object),
            "decimal": np.dtype(object),
            "list": np.dtype(object),
            "struct": np.dtype(object),
            "binary": np.dtype(object),
        }
        if kind in mapping:
            return mapping[kind]
        if kind in {"datetime", "duration"} and (
            isinstance(left_dtype, pd.ArrowDtype) or isinstance(right_dtype, pd.ArrowDtype)
        ):
            return np.dtype("datetime64[us]" if kind == "datetime" else "timedelta64[us]")
        return left_dtype

    def cast_part(series, target, name):
        """Cast one side to the target dtype while keeping missing values explicit."""
        if series.dtype == target:
            return series.reset_index(drop=True)
        try:
            if target == np.dtype(object):
                return pd.Series(
                    [None if value is pd.NA or value is pd.NaT else value for value in series.astype(object)],
                    dtype=object,
                )
            if isinstance(target, np.dtype) and target.kind in "mM":
                converted = pd.to_datetime(series) if target.kind == "M" else pd.to_timedelta(series)
                return converted.astype(target).reset_index(drop=True)
            return series.astype(target).reset_index(drop=True)
        except (TypeError, ValueError) as error:
            raise ValueError(f"Can't append column {name!r}: {error}") from error

    left_length, right_length = len(left), len(right)
    output = {}
    for name, common, left_type, right_type in plan:
        left_part, right_part = left_series.get(name), right_series.get(name)
        if left_part is not None and right_part is not None:
            target = (
                np.dtype("float64")
                if left_type != right_type
                else canonical_dtype(common, left_part.dtype, right_part.dtype)
            )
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
    return pd.DataFrame(output).reset_index(drop=True)
