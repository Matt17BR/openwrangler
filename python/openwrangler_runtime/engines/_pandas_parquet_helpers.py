from __future__ import annotations

from ._pandas_values import _pandas_arrow_contains_integer, _pandas_arrow_contains_ns_temporal

_PANDAS_CSV_DURATION_HELPERS = '''def format_duration_column(series):
    """Format one duration column as Python timedelta text for CSV export."""
    scales = {
        "W": (604800, 1), "D": (86400, 1), "h": (3600, 1), "m": (60, 1), "s": (1, 1),
        "ms": (1, 1_000), "us": (1, 1_000_000), "ns": (1, 1_000_000_000),
        "ps": (1, 10**12), "fs": (1, 10**15), "as": (1, 10**18),
    }
    out = []
    for value in series.tolist():
        if pd.isna(value):
            out.append(None)
            continue
        if isinstance(value, pd.Timedelta):
            value = value.asm8
        if isinstance(value, timedelta):
            ticks, scale = (value.days * 86400 + value.seconds) * 1_000_000 + value.microseconds, 1_000_000
        elif isinstance(value, np.timedelta64):
            unit, multiplier = np.datetime_data(value.dtype)
            if unit not in scales:
                out.append(str(value))
                continue
            factor, scale = scales[unit]
            ticks = int(value.view(np.int64)) * multiplier * factor
        else:
            out.append(str(value))
            continue
        days, remainder = divmod(ticks, 86_400 * scale)
        seconds, fraction = divmod(remainder, scale)
        minutes, second = divmod(seconds, 60)
        hour, minute = divmod(minutes, 60)
        text = f"{hour}:{minute:02d}:{second:02d}"
        if fraction:
            digits = 6
            while fraction * 10**digits % scale:
                digits += 3
            text += "." + str(fraction * 10**digits // scale).rjust(digits, "0")
        out.append(f"{days} day{'' if abs(days) == 1 else 's'}, {text}" if days else text)
    return pd.Series(out, index=series.index, name=series.name, dtype="string")


def prepare_csv_frame(df, preserve_index):
    """Format duration columns and apply the selected index policy before CSV export."""
    result = df
    for position in range(df.shape[1]):
        series = df.iloc[:, position]
        dtype = series.dtype
        if isinstance(dtype, pd.SparseDtype):
            is_duration = dtype.subtype.kind == "m"
        elif isinstance(dtype, pd.DatetimeTZDtype) or isinstance(dtype, pd.ArrowDtype):
            is_duration = dtype.kind == "m"
        elif isinstance(dtype, np.dtype):
            is_duration = dtype.kind == "m"
        elif pd.api.types.is_object_dtype(dtype):
            values = series.dropna()
            is_duration = len(values) > 0 and all(
                isinstance(value, (pd.Timedelta, timedelta, np.timedelta64)) for value in values
            )
        else:
            is_duration = False
        if not is_duration:
            continue
        if result is df:
            result = df.copy(deep=False)
        result.isetitem(position, format_duration_column(series).array)
    if not preserve_index and not isinstance(result.index, pd.RangeIndex):
        if result is df:
            result = result.copy(deep=False)
        result.index = pd.RangeIndex(len(result))
    return result'''


def _pandas_parquet_read_needs_helpers(path: str) -> bool:
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq

        schema = pq.read_schema(path)
        metadata = pq.read_metadata(path)
    except Exception:
        return True
    scalar_types = (pa.Bool8Type, pa.UuidType)
    pandas_metadata = schema.pandas_metadata or {}
    pandas_types = {
        str(column.get("field_name", column.get("name"))): str(column.get("numpy_type"))
        for column in pandas_metadata.get("columns", [])
        if isinstance(column, dict)
    }
    null_counts: dict[str, int | None] = {}
    for group_index in range(metadata.num_row_groups):
        group = metadata.row_group(group_index)
        for column_index in range(group.num_columns):
            column = group.column(column_index)
            if "." in column.path_in_schema:
                continue
            statistics = column.statistics
            count = int(statistics.null_count) if statistics is not None and statistics.has_null_count else None
            previous = null_counts.get(column.path_in_schema, 0)
            null_counts[column.path_in_schema] = None if count is None or previous is None else previous + count
    nullable_pandas_integers = {"Int8", "Int16", "Int32", "Int64", "UInt8", "UInt16", "UInt32", "UInt64"}
    for field in schema:
        dtype = field.type
        if isinstance(dtype, scalar_types):
            return True
        if pa.types.is_struct(dtype) and _pandas_arrow_contains_ns_temporal(dtype, for_import=True):
            return True
        if pa.types.is_integer(dtype):
            if pandas_types.get(field.name) in nullable_pandas_integers:
                continue
            if null_counts.get(field.name) == 0:
                continue
            return True
        if _pandas_arrow_contains_integer(dtype):
            return True
    return False


_PANDAS_PARQUET_READ_HELPERS = '''def arrow_contains_integer(dtype):
    """Return whether an Arrow type contains an integer field at any depth."""
    import pyarrow as pa

    if pa.types.is_integer(dtype):
        return True
    if pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype):
        return arrow_contains_integer(dtype.value_type)
    if pa.types.is_struct(dtype):
        return any(arrow_contains_integer(field.type) for field in dtype)
    if pa.types.is_map(dtype):
        return arrow_contains_integer(dtype.key_type) or arrow_contains_integer(dtype.item_type)
    return False


def arrow_contains_ns_temporal(dtype, for_import=False):
    """Return whether an Arrow type contains a nanosecond timestamp or duration."""
    import pyarrow as pa

    if pa.types.is_timestamp(dtype) or (not for_import and pa.types.is_duration(dtype)):
        return dtype.unit == "ns"
    if pa.types.is_struct(dtype):
        return any(arrow_contains_ns_temporal(field.type, for_import=for_import) for field in dtype)
    if not for_import and pa.types.is_map(dtype):
        return arrow_contains_ns_temporal(dtype.field(0).type)
    if pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype):
        return arrow_contains_ns_temporal(dtype.value_type, for_import=for_import)
    return False


def arrow_has_ns_minimum(array):
    """Return whether an Arrow array contains the minimum nanosecond tick."""
    import pyarrow as pa
    import pyarrow.compute as pc

    dtype = array.type
    if pa.types.is_timestamp(dtype) or pa.types.is_duration(dtype):
        return dtype.unit == "ns" and pc.call_function("min", [array.cast(pa.int64())]).as_py() == -(2**63)
    if pa.types.is_struct(dtype):
        return any(
            arrow_has_ns_minimum(pc.call_function("struct_field", [array], options=pc.StructFieldOptions(position)))
            for position, field in enumerate(dtype)
            if arrow_contains_ns_temporal(field.type)
        )
    if pa.types.is_map(dtype):
        array = array.cast(pa.list_(dtype.field(0)))
        dtype = array.type
    if (
        pa.types.is_list(dtype) or pa.types.is_large_list(dtype) or pa.types.is_fixed_size_list(dtype)
    ) and arrow_contains_ns_temporal(dtype.value_type):
        return arrow_has_ns_minimum(pc.call_function("list_flatten", [array]))
    return False


def scalar_arrow_values(series, arrow_type):
    """Convert an Arrow scalar field back to the column type Open Wrangler uses."""
    import pandas as pd
    import pyarrow as pa

    if isinstance(arrow_type, pa.Bool8Type):
        return series.astype(pd.ArrowDtype(pa.bool_()))
    values = pd.array(series.array.__arrow_array__().to_pylist(), dtype=pd.StringDtype(storage="python"))
    return pd.Series(values, index=series.index, name=series.name)


def read_parquet_input(path):
    """Read a Parquet file while preserving exact nullable integer and scalar columns."""
    import json

    import pandas as pd
    import pyarrow as pa
    import pyarrow.parquet as pq

    with open(path, "rb") as source:
        schema = pq.ParquetFile(source).schema_arrow
        scalar_types = (pa.Bool8Type, pa.UuidType)
        has_scalar_fields = any(isinstance(field.type, scalar_types) for field in schema)
        pandas_metadata = schema.pandas_metadata or {}
        if has_scalar_fields:
            metadata = dict(schema.metadata or {})
            if pandas_metadata:
                for column in pandas_metadata["columns"]:
                    name = column.get("field_name", column.get("name"))
                    position = schema.get_field_index(name) if isinstance(name, str) else -1
                    if (
                        position >= 0
                        and isinstance(schema.field(position).type, scalar_types)
                        and column.get("numpy_type") == str(pd.ArrowDtype(schema.field(position).type))
                    ):
                        column["numpy_type"] = "object"
                metadata[b"pandas"] = json.dumps(pandas_metadata).encode()
            frame = pd.read_parquet(source, schema=schema.with_metadata(metadata))
        else:
            frame = pd.read_parquet(source)
    levels = [frame.index.get_level_values(level) for level in range(frame.index.nlevels)]
    effective_fields = []
    index_positions = set()
    for item in pandas_metadata.get("index_columns", []):
        if isinstance(item, str):
            position = schema.get_field_index(item)
            if position >= 0:
                effective_fields.append(schema.field(position))
                index_positions.add(position)
        elif item["kind"] == "range":
            index = pd.RangeIndex(item["start"], item["stop"], step=item["step"], name=item["name"])
            if len(index) == len(frame):
                effective_fields.append(None)
    data_fields = [field for position, field in enumerate(schema) if position not in index_positions]
    if len(data_fields) != len(frame.columns):
        raise ValueError("Could not match Parquet column metadata to the loaded frame.")
    selected_data = [
        (position, field)
        for position, field in enumerate(data_fields)
        if (pa.types.is_integer(field.type) and pd.api.types.is_float_dtype(frame.iloc[:, position].dtype))
        or (
            frame.iloc[:, position].dtype == object
            and not pa.types.is_integer(field.type)
            and (
                arrow_contains_integer(field.type)
                or pa.types.is_struct(field.type)
                and arrow_contains_ns_temporal(field.type, for_import=True)
            )
        )
    ]
    if (
        not has_scalar_fields
        and not selected_data
        and not any(field is not None and pa.types.is_integer(field.type) for field in effective_fields)
    ):
        return frame
    if effective_fields and len(effective_fields) != len(levels):
        raise ValueError("Could not match Parquet index metadata to the loaded frame.")
    selected = [
        (level, field)
        for level, field in enumerate(effective_fields)
        if field is not None and pa.types.is_integer(field.type) and pd.api.types.is_float_dtype(levels[level].dtype)
    ]
    changed_index = bool(selected)
    selected_fields = [field for _, field in [*selected, *selected_data]]
    table = (
        pq.read_table(path, columns=[field.name for field in selected_fields], use_pandas_metadata=False)
        if selected_fields
        else None
    )
    if table is not None:
        if len(table) != len(frame):
            raise ValueError("Could not match Parquet rows to the loaded frame.")
        if table.column_names != [field.name for field in selected_fields] or any(
            actual.type != expected.type for actual, expected in zip(table.schema, selected_fields, strict=True)
        ):
            raise ValueError("Could not match the selected Parquet fields to the loaded frame.")
        for level, field in selected:
            levels[level] = pd.Index(
                table.column(field.name), dtype=pd.ArrowDtype(field.type), name=frame.index.names[level]
            )
        for position, field in selected_data:
            frame.isetitem(position, pd.arrays.ArrowExtensionArray(table.column(field.name)))
    if has_scalar_fields:
        for position, field in enumerate(data_fields):
            if isinstance(field.type, scalar_types):
                array = pa.array(frame.iloc[:, position], type=field.type, from_pandas=True)
                logical = scalar_arrow_values(pd.Series(pd.arrays.ArrowExtensionArray(array)), field.type)
                frame.isetitem(position, logical.array)
        for level, field in enumerate(effective_fields):
            if field is not None and isinstance(field.type, scalar_types):
                array = pa.array(levels[level], type=field.type, from_pandas=True)
                logical = scalar_arrow_values(pd.Series(pd.arrays.ArrowExtensionArray(array)), field.type)
                levels[level] = pd.Index(logical.array, name=frame.index.names[level])
                changed_index = True
    if changed_index:
        frame.index = levels[0] if len(levels) == 1 else pd.MultiIndex.from_arrays(levels, names=frame.index.names)
    return frame'''

_PANDAS_PARQUET_WRITE_HELPERS = '''def is_missing_scalar(value):
    """Return whether a scalar is missing for Parquet export."""
    from decimal import Decimal

    import numpy as np
    import pandas as pd

    if value is None or value is pd.NA or value is pd.NaT:
        return True
    if isinstance(value, (float, np.floating)) and np.isnan(value):
        return True
    return isinstance(value, Decimal) and value.is_nan()


def prepare_parquet_frame(df, preserve_index):
    """Write safe scalar values and omit or preserve the index like live export."""
    from decimal import Decimal

    import pandas as pd

    result = df.copy()
    if not preserve_index:
        result.index = pd.RangeIndex(len(result))
    for position in range(result.shape[1]):
        series = result.iloc[:, position]
        if series.dtype != object:
            continue
        values = [value for value in series.array if not is_missing_scalar(value)]
        if not values or not all(isinstance(value, int) and not isinstance(value, bool) for value in values):
            continue
        if all(-(2**63) <= value <= (2**63) - 1 for value in values):
            continue
        precision = max(len(str(abs(value))) for value in values)
        if precision > 76:
            raise ValueError("Pandas Parquet export supports integer results up to 76 decimal digits.")
        import pyarrow as pa

        arrow_type = pa.decimal128(precision, 0) if precision <= 38 else pa.decimal256(precision, 0)
        decimal_values = [None if is_missing_scalar(value) else Decimal(int(value)) for value in series.array]
        converted = pd.Series(
            pd.array(decimal_values, dtype=pd.ArrowDtype(arrow_type)),
            index=series.index,
            name=series.name,
        )
        result.isetitem(position, converted)
    return result'''


def _pandas_parquet_read_helpers_source() -> str:
    return _PANDAS_PARQUET_READ_HELPERS


def _pandas_parquet_write_helpers_source() -> str:
    return _PANDAS_PARQUET_WRITE_HELPERS
