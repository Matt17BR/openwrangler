from __future__ import annotations

import io
import os
from datetime import timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

from ..trusted_pickle_to_parquet import _source_fingerprint
from ._pandas_values import (
    _pandas_arrow_contains_integer,
    _pandas_arrow_contains_ns_temporal,
    _pandas_arrow_temporal_array,
    _pandas_dictionary_value_type,
    _pandas_integer_values,
    _pandas_is_missing_scalar,
    _pandas_require_nested_timestamp_boxing,
    _pandas_scalar_values,
    _pandas_semantic_type,
    _pandas_temporal_text,
)
from .base import (
    EngineError,
    datetime_isoformat,
    normalize_cell,
)

_INT64_MIN = -(2**63)
_INT64_MAX = (2**63) - 1
_MAX_CSV_TEMPORAL_CHUNK_VALUES = 64_000


def _pandas_csv_duration_text(series: Any) -> Any:
    """Durations spelled as the grid shows them, or ``None`` when the series holds none."""
    import numpy as np
    import pandas as pd
    import pyarrow as pa
    import pyarrow.compute as pc

    dtype = series.dtype
    if isinstance(dtype, pd.CategoricalDtype):
        categories = _pandas_csv_duration_text(pd.Series(series.cat.categories, copy=False))
        if categories is None:
            return None
        codes = series.cat.codes.to_numpy()
        text = categories.array.__arrow_array__().take(pa.array(codes, mask=codes < 0))
        return pd.Series(pd.arrays.ArrowExtensionArray(text), index=series.index, name=series.name)
    if isinstance(dtype, np.dtype) and dtype.kind == "O":
        if pd.api.types.infer_dtype(series, skipna=True) not in {"timedelta", "timedelta64", "mixed"}:
            return None
        values = series.to_numpy()
        converted = None
        for position, value in enumerate(values):
            if isinstance(value, timedelta) or (isinstance(value, np.timedelta64) and not np.isnat(value)):
                if converted is None:
                    converted = values.copy()
                converted[position] = normalize_cell(value)["display"]
        return None if converted is None else pd.Series(converted, dtype=object, index=series.index, name=series.name)
    if isinstance(dtype, pd.SparseDtype):
        if dtype.subtype.kind != "m":
            return None
        series = series.sparse.to_dense()
        dtype = series.dtype
    if isinstance(dtype, np.dtype):
        if dtype.kind != "m":
            return None
        values = series.to_numpy()
        missing = np.isnat(values)
        ticks = values.view(np.int64)
        unit = np.datetime_data(dtype)[0]
    else:
        array = _pandas_arrow_temporal_array(series)
        if array is None or not pa.types.is_duration(array.type):
            return None
        missing = np.asarray(array.is_null())
        ticks = np.asarray(pc.fill_null(array.cast(pa.int64()), 0))
        unit = array.type.unit
    # Pandas and Arrow durations, including densified Sparse ones, use only these units.
    scale = {"s": 1, "ms": 1_000, "us": 1_000_000, "ns": 1_000_000_000}[unit]
    chunks = [
        _pandas_duration_text_chunk(
            ticks[start : start + _MAX_CSV_TEMPORAL_CHUNK_VALUES],
            missing[start : start + _MAX_CSV_TEMPORAL_CHUNK_VALUES],
            scale,
        )
        for start in range(0, len(ticks), _MAX_CSV_TEMPORAL_CHUNK_VALUES)
    ]
    result = pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks, type=pa.string()))
    return pd.Series(result, index=series.index, name=series.name)


def _pandas_duration_text_chunk(ticks: Any, missing: Any, scale: int) -> Any:
    """``duration_display`` for integer ticks at a scale of at most nanoseconds, in native string kernels."""
    import numpy as np
    import pyarrow as pa
    import pyarrow.compute as pc

    days, remainder = np.divmod(ticks, 86_400 * scale)
    seconds, fraction = np.divmod(remainder, scale)
    nanoseconds = fraction * (1_000_000_000 // scale)

    def text(values: Any) -> Any:
        return pc.cast(pa.array(values), pa.string())

    def digits(values: Any, width: int) -> Any:
        return pc.call_function("utf8_lpad", [text(values)], pc.PadOptions(width, "0"))

    def join(*parts: Any, separator: str = "") -> Any:
        return pc.call_function("binary_join_element_wise", [*parts, pa.scalar(separator)])

    def choose(condition: Any, chosen: Any, otherwise: Any) -> Any:
        return pc.call_function("if_else", [pa.array(condition), chosen, otherwise])

    clock = join(text(seconds // 3_600), digits(seconds // 60 % 60, 2), digits(seconds % 60, 2), separator=":")
    day_word = choose(np.abs(days) == 1, pa.scalar(" day, "), pa.scalar(" days, "))
    day_text = choose(days == 0, pa.scalar(""), join(text(days), day_word))
    fraction_digits = choose(nanoseconds % 1_000 == 0, digits(nanoseconds // 1_000, 6), digits(nanoseconds, 9))
    fraction_text = choose(nanoseconds == 0, pa.scalar(""), join(pa.scalar("."), fraction_digits))
    return choose(missing, pa.scalar(None, pa.string()), join(day_text, clock, fraction_text))


def _pandas_csv_temporal_values(series: Any, *, format_category_values: bool = False) -> Any:
    import pandas as pd

    categorical = isinstance(series.dtype, pd.CategoricalDtype)
    values = pd.Series(series.cat.categories.array, copy=False) if categorical else series
    array = _pandas_arrow_temporal_array(values)
    if array is None:
        return series
    import numpy as np
    import pyarrow as pa
    import pyarrow.compute as pc

    ticks = array.cast(pa.int64())
    bounds = pc.call_function("min_max", [ticks]).as_py()
    if bounds["min"] is None and not categorical and not format_category_values:
        return series
    duration = pa.types.is_duration(array.type)
    coarse_timestamp = not duration and array.type.unit != "ns"
    calendar_bounds: tuple[int, int] | None = None
    coarse_zone = None
    day_ns = 86_400_000_000_000
    if bounds["min"] is None:
        needs_preparation = False
    elif duration:
        needs_preparation = bounds["min"] == _INT64_MIN
    elif coarse_timestamp:
        scale = {"s": 1, "ms": 1000, "us": 1_000_000}[array.type.unit]
        lower, upper = -62_135_596_800 * scale, 253_402_300_800 * scale
        calendar_bounds = lower, upper
        margin = 86_400 * scale if array.type.tz is not None else 0
        needs_preparation = bounds["min"] < lower + margin or bounds["max"] >= upper - margin
    else:
        # Native boxing can wrap local timestamps near either ns endpoint.
        needs_preparation = bounds["min"] <= _INT64_MIN + day_ns or bounds["max"] >= _INT64_MAX - day_ns
        if not needs_preparation and array.type.tz is not None:
            for start in range(0, len(array), _MAX_CSV_TEMPORAL_CHUNK_VALUES):
                part = array.slice(start, _MAX_CSV_TEMPORAL_CHUNK_VALUES)
                try:
                    local = pc.call_function("local_timestamp", [part])
                except pa.ArrowInvalid:
                    # Native Pandas accepts timezone names outside Arrow's namespace.
                    needs_preparation = True
                    break
                local_seconds = pc.call_function("second", [local])
                utc_seconds = pc.call_function("second", [part.cast(pa.timestamp("ns"))])
                # Pandas can insert submicrosecond digits into historical offset seconds.
                historical_fraction = pc.call_function(
                    "and",
                    [
                        pc.call_function("not_equal", [local_seconds, utc_seconds]),
                        pc.call_function("not_equal", [pc.call_function("nanosecond", [part]), 0]),
                    ],
                )
                if pc.call_function("any", [historical_fraction]).as_py():
                    needs_preparation = True
                    break
    if categorical:
        missing_codes = (series.cat.codes < 0).any()
        if not needs_preparation and not missing_codes:
            return series
        retained = series.cat.remove_unused_categories() if needs_preparation else series
        # Native temporal category filling cannot use the CSV writer's empty-string null value.
        logical = _pandas_csv_temporal_values(
            pd.Series(retained.cat.categories.array, copy=False), format_category_values=True
        )
        categorical_result = pd.Categorical.from_codes(
            retained.cat.codes, categories=pd.Index(logical.array), ordered=retained.cat.ordered
        )
        return pd.Series(categorical_result, index=series.index, name=series.name)
    if calendar_bounds is not None and needs_preparation:
        lower, upper = calendar_bounds
        if bounds["min"] < lower or bounds["max"] >= upper:
            raise EngineError("CSV export requires Arrow timestamps within years 1 through 9999.")
        try:
            local = pc.call_function("local_timestamp", [array])
        except pa.ArrowInvalid:
            coarse_zone = pd.Timestamp(0, unit="s", tz=array.type.tz).tzinfo
        else:
            local_bounds = pc.call_function("min_max", [local.cast(pa.int64())]).as_py()
            if local_bounds["min"] < lower or local_bounds["max"] >= upper:
                raise EngineError("CSV export requires local Arrow timestamps within years 1 through 9999.")
        if not format_category_values and coarse_zone is None:
            return series
    if not needs_preparation and not format_category_values:
        return series

    # Retain native string chunks; Python boxing and strings live for only one slice.
    endpoint_zone = None
    if not duration and not coarse_timestamp:
        from pytz import UnknownTimeZoneError

        try:
            _pandas_temporal_text(pd.NaT, pa.scalar(0, type=array.type))
        except UnknownTimeZoneError:
            endpoint_zone = pd.Timestamp(0, unit="s", tz=array.type.tz).tzinfo
    chunks = []
    sentinel_text = (
        _pandas_temporal_text(pd.NaT, pa.scalar(_INT64_MIN, type=array.type))
        if duration and needs_preparation
        else None
    )
    for start in range(0, len(series), _MAX_CSV_TEMPORAL_CHUNK_VALUES):
        part = array.slice(start, _MAX_CSV_TEMPORAL_CHUNK_VALUES)
        valid = part.is_valid().to_numpy()
        forced_mask = None
        if coarse_timestamp:
            forced = np.zeros(len(part), dtype=bool)
        else:
            part_ticks = part.cast(pa.int64())
            mask = (
                pc.call_function("equal", [part_ticks, _INT64_MIN])
                if duration
                else pc.call_function(
                    "or",
                    [
                        pc.call_function("less_equal", [part_ticks, _INT64_MIN + day_ns]),
                        pc.call_function("greater_equal", [part_ticks, _INT64_MAX - day_ns]),
                    ],
                )
            )
            forced_mask = pc.fill_null(mask, False)
            forced = forced_mask.to_numpy()
        if coarse_zone is None:
            if not duration and not coarse_timestamp and forced_mask is not None and forced.any():
                # Mask extreme timestamps before boxing so Pandas 3.1's timezone localizer cannot overflow endpoints.
                safe_part = pc.call_function("if_else", [forced_mask, pa.scalar(None, type=part.type), part])
                boxed = pd.Series(pd.arrays.ArrowExtensionArray(safe_part)).astype(object)
            else:
                boxed = series.iloc[start : start + len(part)].astype(object)
        else:
            boxed = None
        text = []
        values = boxed.array if boxed is not None else part.cast(pa.timestamp(array.type.unit))
        for position, value in enumerate(values):
            if not valid[position]:
                text.append(None)
            elif coarse_zone is not None:
                utc = value.as_py().replace(tzinfo=timezone.utc)
                try:
                    text.append(datetime_isoformat(utc.astimezone(coarse_zone), sep=" "))
                except OverflowError as error:
                    raise EngineError(
                        "CSV export requires local Arrow timestamps within years 1 through 9999."
                    ) from error
            elif forced[position]:
                if endpoint_zone is not None:
                    seconds, nanoseconds = divmod(part[position].value, 1_000_000_000)
                    utc = pa.scalar(seconds, type=pa.timestamp("s")).as_py().replace(tzinfo=timezone.utc)
                    text.append(datetime_isoformat(utc.astimezone(endpoint_zone), sep=" ", nanoseconds=nanoseconds))
                else:
                    text.append(
                        sentinel_text
                        if duration
                        else _pandas_temporal_text(pd.NaT, part[position]).replace("T", " ", 1)
                    )
            else:
                text.append(_pandas_temporal_text(value, None))
        chunks.append(pa.array(text, type=pa.string()))
        del boxed, text, values
    result = pd.arrays.ArrowExtensionArray(pa.chunked_array(chunks, type=pa.string()))
    return pd.Series(result, index=series.index, name=series.name)


def _pandas_xlsx_rows(
    df: Any,
    *,
    preserve_index: bool,
) -> tuple[list[str], Any]:
    if preserve_index:
        try:
            frame = df.reset_index()
        except ValueError as error:
            raise EngineError(f"Pandas Excel export cannot preserve this index: {error}") from error
        columns = list(frame.columns)
        if df.index.nlevels == 1 and df.index.name is None:
            columns[0] = ""
    else:
        frame = df
        columns = list(frame.columns)

    def rows() -> Any:
        column_lists = []
        for idx in range(frame.shape[1]):
            series = frame.iloc[:, idx]
            values = series.astype(object).where(series.notna(), None).tolist()
            if series.dtype == object:
                values = [None if _pandas_is_missing_scalar(value) else value for value in values]
            column_lists.append(values)
        yield from zip(*column_lists, strict=True)

    return [str(column) for column in columns], rows()


def _pandas_write_jsonl(
    df: Any,
    destination: Any,
    *,
    preserve_index: bool,
) -> None:
    if preserve_index:
        try:
            frame = df.reset_index()
        except ValueError as error:
            raise EngineError(f"Pandas JSON Lines export cannot preserve this index: {error}") from error
    else:
        frame = df
    options: dict[str, Any] = {
        "orient": "records",
        "lines": True,
        "date_format": "iso",
        "force_ascii": False,
    }
    if not isinstance(destination, (str, os.PathLike)):
        text_writer = io.TextIOWrapper(destination, encoding="utf-8", newline="")
        try:
            frame.to_json(text_writer, **options)
            text_writer.flush()
        except (TypeError, ValueError) as error:
            raise EngineError(f"Pandas JSON Lines export failed: {error}") from error
        finally:
            text_writer.detach()
        return
    try:
        frame.to_json(destination, **options)
    except (TypeError, ValueError) as error:
        raise EngineError(f"Pandas JSON Lines export failed: {error}") from error


def _pandas_scalar_export_frame(df: Any, preserve_index: bool, *, for_csv: bool = False) -> Any:
    import numpy as np
    import pandas as pd

    if for_csv and len(df) == 0:
        return df

    def negative_decimal_type(values: Any) -> Any:
        if not isinstance(values.dtype, pd.ArrowDtype):
            return None
        import pyarrow as pa

        native = _pandas_dictionary_value_type(values) or values.dtype.pyarrow_dtype
        return native if pa.types.is_decimal(native) and native.scale < 0 else None

    def export_values(series: Any) -> Any:
        if (
            for_csv
            and len(df)
            and isinstance(series.dtype, pd.SparseDtype)
            and series.dtype.subtype.kind == "m"
            and np.datetime_data(series.dtype.subtype)[1] != 1
        ):
            raise EngineError("CSV export does not support Sparse duration unit multipliers.")
        logical = _pandas_scalar_values(series)
        if for_csv:
            _pandas_require_nested_timestamp_boxing(logical)
            text = _pandas_csv_duration_text(logical)
            if text is not None:
                return text
        dtype = None if for_csv else negative_decimal_type(logical)
        if dtype is not None:
            import pyarrow as pa
            import pyarrow.compute as pc

            if dtype.scale < -76:
                raise EngineError("Parquet export supports Arrow Decimal scales down to -76.")
            precision = dtype.precision - dtype.scale
            values = logical.array.__arrow_array__()
            values.validate(full=True)
            if precision > 76 and dtype.bit_width < 128:
                raise EngineError(
                    "Negative-scale Decimal32/64 Parquet export requires a declared range of at most 76 digits."
                )
            if dtype.bit_width >= 128:
                # Native validation and safe rescaling both miss some signed overflow cases.
                # Widen only the extrema at the same scale to avoid narrow scalar formatting limits.
                extrema = pc.call_function("min_max", [values])
                scalar_type = pa.decimal256(dtype.precision, dtype.scale)
                bounds = [pc.cast(extrema[name], scalar_type, safe=True).as_py() for name in ("min", "max")]
                capacity = Decimal(10 ** min(precision, 76) - 1)
                if any(value is not None and value.copy_abs() > capacity for value in bounds):
                    raise EngineError("Parquet export supports Arrow Decimal values up to 76 digits.")
            precision = min(precision, 76)
            target = pa.decimal128(precision, 0) if precision <= 38 else pa.decimal256(precision, 0)
            converted = pc.cast(values, target, safe=True)
            logical = pd.Series(pd.arrays.ArrowExtensionArray(converted), index=logical.index, name=logical.name)
        return _pandas_csv_temporal_values(logical) if for_csv else logical

    result = df
    for position in range(df.shape[1]):
        series = df.iloc[:, position]
        logical = export_values(series)
        if logical is series:
            continue
        if result is df:
            result = df.copy(deep=False)
        result.isetitem(position, logical)
    if preserve_index:
        index = df.index
        if isinstance(index, pd.MultiIndex) and (
            for_csv or any(negative_decimal_type(level) is not None for level in index.levels)
        ):
            index = index.remove_unused_levels()
        levels = list(index.levels) if isinstance(index, pd.MultiIndex) else [index]
        changed: dict[int, Any] = {}
        for position, level in enumerate(levels):
            if isinstance(level, pd.RangeIndex):
                continue
            series = pd.Series(level.array, copy=False)
            logical = export_values(series)
            if logical is not series:
                changed[position] = logical.array
        if changed:
            if result is df:
                result = df.copy(deep=False)
            if isinstance(index, pd.MultiIndex):
                # Distinct storage entries can have the same logical value.
                # Rebuild native levels/codes from the actual row labels.
                arrays = [
                    changed[position].take(index.codes[position], allow_fill=True)
                    if position in changed
                    else index.get_level_values(position).array
                    for position in range(index.nlevels)
                ]
                result.index = pd.MultiIndex.from_arrays(arrays, names=index.names)
            else:
                result.index = pd.Index(changed[0], name=index.name)
    elif for_csv and not isinstance(result.index, pd.RangeIndex):
        # Pandas 2 formats the index even when CSV output omits it.
        if result is df:
            result = df.copy(deep=False)
        result.index = pd.RangeIndex(len(result))
    return result


def _pandas_read_sqlite_table(path: str, table: str) -> tuple[list[str], list[tuple[Any, ...]]]:
    import sqlite3

    absolute = Path(path).expanduser().absolute()
    if not absolute.is_file():
        raise EngineError(f"SQLite database file is not available: {absolute.name}")
    if table.casefold().startswith("sqlite_"):
        raise EngineError("SQLite internal tables cannot be opened.")
    connection = None
    try:
        sqlite_uri = absolute.as_uri()
        if sqlite_uri.startswith("file://") and not sqlite_uri.startswith("file:///"):
            sqlite_uri = "file:////" + sqlite_uri[len("file://") :]
        connection = sqlite3.connect(f"{sqlite_uri}?mode=ro", uri=True)
        connection.execute("PRAGMA query_only = ON")
        exists = connection.execute(
            "SELECT type FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?", [table]
        ).fetchone()
        if exists is None:
            raise EngineError(f"SQLite table or view {table!r} is not available in {absolute.name}.")
        quoted = '"' + table.replace('"', '""') + '"'
        cursor = connection.execute(f"SELECT * FROM {quoted}")
        columns = [str(description[0]) for description in cursor.description or ()]
        rows = cursor.fetchall()
        return columns, rows
    except EngineError:
        raise
    except Exception as error:
        raise EngineError(f"Pandas could not open SQLite table {table!r}: {error}") from error
    finally:
        if connection is not None:
            connection.close()


def _pandas_read_parquet(path: str) -> Any:
    import json

    import pandas as pd
    import pyarrow as pa
    import pyarrow.parquet as pq

    with open(path, "rb") as source:
        descriptor = source.fileno()
        before = _source_fingerprint(os.fstat(descriptor), descriptor)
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
                        # Pandas cannot parse these extension dtype names. Its
                        # ordinary decoder preserves exact int8/16-byte storage.
                        column["numpy_type"] = "object"
                metadata[b"pandas"] = json.dumps(pandas_metadata).encode()
            frame = pd.read_parquet(source, schema=schema.with_metadata(metadata))
        else:
            frame = pd.read_parquet(source)
        levels = [frame.index.get_level_values(level) for level in range(frame.index.nlevels)]
        effective_fields: list[Any | None] = []
        index_positions: set[int] = set()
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
            raise EngineError("Could not match Parquet column metadata to the loaded frame.")
        selected_data = [
            (position, field)
            for position, field in enumerate(data_fields)
            if (pa.types.is_integer(field.type) and pd.api.types.is_float_dtype(frame.iloc[:, position].dtype))
            or (
                frame.iloc[:, position].dtype == object
                and not pa.types.is_integer(field.type)
                and (
                    _pandas_arrow_contains_integer(field.type)
                    or pa.types.is_struct(field.type)
                    and _pandas_arrow_contains_ns_temporal(field.type, for_import=True)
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
            raise EngineError("Could not match Parquet index metadata to the loaded frame.")
        selected = [
            (level, field)
            for level, field in enumerate(effective_fields)
            if field is not None
            and pa.types.is_integer(field.type)
            and pd.api.types.is_float_dtype(levels[level].dtype)
        ]
        changed_index = bool(selected)
        # Read affected data and index fields together. Other columns keep
        # Pandas' native metadata, string options and dtype conversion.
        selected_fields = [field for _, field in [*selected, *selected_data]]
        table = (
            pq.read_table(source, columns=[field.name for field in selected_fields], use_pandas_metadata=False)
            if selected_fields
            else None
        )
        if (selected_fields or has_scalar_fields) and _source_fingerprint(os.fstat(descriptor), descriptor) != before:
            raise EngineError("The Parquet source changed while it was being read. Open it again.")
        if table is not None:
            if len(table) != len(frame):
                raise EngineError("Could not match Parquet rows to the loaded frame.")
            if table.column_names != [field.name for field in selected_fields] or any(
                actual.type != expected.type for actual, expected in zip(table.schema, selected_fields, strict=True)
            ):
                raise EngineError("Could not match the selected Parquet fields to the loaded frame.")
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
                    logical = _pandas_scalar_values(pd.Series(pd.arrays.ArrowExtensionArray(array)))
                    frame.isetitem(position, logical.array)
            for level, field in enumerate(effective_fields):
                if field is not None and isinstance(field.type, scalar_types):
                    array = pa.array(levels[level], type=field.type, from_pandas=True)
                    logical = _pandas_scalar_values(pd.Series(pd.arrays.ArrowExtensionArray(array)))
                    levels[level] = pd.Index(logical.array, name=frame.index.names[level])
                    changed_index = True
        if changed_index:
            frame.index = levels[0] if len(levels) == 1 else pd.MultiIndex.from_arrays(levels, names=frame.index.names)
        return frame


def _pandas_parquet_frame(df: Any, preserve_index: bool) -> Any:
    import pandas as pd

    result = df.copy()
    if not preserve_index:
        result.index = pd.RangeIndex(len(result))
    for position in range(result.shape[1]):
        series = result.iloc[:, position]
        if series.dtype != object or _pandas_semantic_type(series) != "integer":
            continue
        integer_values = _pandas_integer_values(series)
        if not integer_values or all(_INT64_MIN <= number <= _INT64_MAX for number in integer_values):
            continue
        precision = max(len(str(abs(number))) for number in integer_values)
        if precision > 76:
            raise EngineError("Pandas Parquet export supports integer results up to 76 decimal digits.")
        try:
            import pyarrow as pa
        except ImportError as error:
            raise EngineError("Pandas Parquet export requires PyArrow for widened integer columns.") from error
        arrow_type = pa.decimal128(precision, 0) if precision <= 38 else pa.decimal256(precision, 0)
        decimal_values = [None if _pandas_is_missing_scalar(item) else Decimal(int(item)) for item in series.array]
        converted = pd.Series(
            pd.array(decimal_values, dtype=pd.ArrowDtype(arrow_type)),
            index=series.index,
            name=series.name,
        )
        result.isetitem(position, converted)
    return result
