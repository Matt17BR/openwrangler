def _open_wrangler_zone_info(tz_name, fallback=None):
    from zoneinfo import ZoneInfo

    if isinstance(tz_name, str) and tz_name:
        try:
            return ZoneInfo(tz_name)
        except Exception:
            pass
    if fallback is not None:
        return fallback
    raise ValueError("The selected value has no supported timezone.")


def _open_wrangler_localize_wall(wall, zone, tz_name=None):
    from datetime import timezone

    if tz_name:
        zone = _open_wrangler_zone_info(tz_name, zone)
    candidate = wall.replace(tzinfo=zone)
    return candidate.astimezone(timezone.utc).astimezone(zone)


def _open_wrangler_temporal_read(series):
    from datetime import date, datetime

    import numpy as np
    import pandas as pd

    dtype = series.dtype
    arrow_type = getattr(dtype, "pyarrow_dtype", None)
    if arrow_type is not None:
        import pyarrow as pa

        if pa.types.is_dictionary(arrow_type):
            series = series.astype(pd.ArrowDtype(arrow_type.value_type))
            dtype = series.dtype
            arrow_type = dtype.pyarrow_dtype
        if pa.types.is_date(arrow_type):
            storage, kind, aware, tz, unit = "arrow_date", "date", False, None, None
        elif pa.types.is_timestamp(arrow_type):
            storage, kind, aware, tz, unit = (
                "arrow_timestamp",
                "datetime",
                arrow_type.tz is not None,
                arrow_type.tz,
                arrow_type.unit,
            )
        else:
            raise ValueError("This operation requires a date or datetime column.")
    elif isinstance(dtype, pd.DatetimeTZDtype):
        storage, kind, aware, tz, unit = "numpy_tz", "datetime", True, str(dtype.tz), dtype.unit
    elif pd.api.types.is_datetime64_dtype(dtype):
        storage, kind, aware, tz, unit = "numpy", "datetime", False, None, np.datetime_data(dtype)[0]
    else:
        storage, kind, aware, tz, unit = "object", None, None, None, None

    values = []
    extras = []
    for value in series:
        missing = pd.isna(value)
        if isinstance(missing, (bool, np.bool_)) and bool(missing):
            values.append(None)
            extras.append(0)
            continue
        if isinstance(value, pd.Timestamp):
            extra = int(value.nanosecond)
            value = value.to_pydatetime(warn=False)  # pyright: ignore[reportCallIssue]
        elif isinstance(value, np.datetime64):
            stamp = pd.Timestamp(value)
            extra = int(stamp.nanosecond)
            value = stamp.to_pydatetime(warn=False)  # pyright: ignore[reportCallIssue]
        else:
            extra = 0
        if isinstance(value, (datetime, date)):
            values.append(value)
        else:
            raise ValueError("This operation requires a date or datetime column.")
        extras.append(extra)

    if storage == "object":
        present = [value for value in values if value is not None]
        if any(isinstance(value, datetime) for value in present):
            kind = "datetime"
            datetimes = [value for value in present if isinstance(value, datetime)]
            awareness = {value.tzinfo is not None and value.utcoffset() is not None for value in datetimes}
            if len(awareness) > 1:
                raise ValueError("The selected column mixes timezone-aware and timezone-naive values.")
            aware = awareness.pop() if awareness else False
            if aware:
                names = {
                    getattr(value.tzinfo, "key", None) or getattr(value.tzinfo, "zone", None) for value in datetimes
                }
                names = {name for name in names if isinstance(name, str) and name}
                tz = names.pop() if len(names) == 1 else None
        else:
            kind = "date"
            aware = False

    info = {
        "storage": storage,
        "kind": kind,
        "aware": aware,
        "tz": tz,
        "unit": unit,
        "arrow_type": arrow_type,
        "length": len(series),
    }
    return info, values, extras


def _open_wrangler_temporal_build(series, info, values, extras, kind, tz=None):
    from datetime import datetime, timezone

    import pandas as pd

    storage = info["storage"]
    unit = info["unit"]
    if kind == "date":
        if storage == "arrow_date":
            import pyarrow as pa

            array = pa.array(values, type=info["arrow_type"])
            return pd.Series(
                pd.arrays.ArrowExtensionArray(array),
                index=series.index,
                name=series.name,
                dtype=pd.ArrowDtype(array.type),
            )
        return pd.Series(
            [None if value is None else value for value in values],
            index=series.index,
            name=series.name,
            dtype=object,
        )

    if storage == "arrow_date":
        import pyarrow as pa

        array = pa.array(values, type=pa.timestamp("us", tz=tz))
        return pd.Series(
            pd.arrays.ArrowExtensionArray(array),
            index=series.index,
            name=series.name,
            dtype=pd.ArrowDtype(array.type),
        )
    if storage == "arrow_timestamp":
        import pyarrow as pa
        import pyarrow.compute as pc

        factor = {"s": 10**9, "ms": 10**6, "us": 1000, "ns": 1}[unit]
        ticks = []
        for value, extra in zip(values, extras, strict=True):
            if value is None:
                ticks.append(None)
                continue
            if tz is not None:
                value = value.astimezone(timezone.utc).replace(tzinfo=None)
            delta = value - datetime(1970, 1, 1)
            nanoseconds = ((delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds) * 1000 + int(extra)
            ticks.append(nanoseconds // factor)
        array = pa.array(ticks, type=pa.int64())
        array = pc.cast(array, pa.timestamp(unit, tz=tz))
        return pd.Series(
            pd.arrays.ArrowExtensionArray(array),
            index=series.index,
            name=series.name,
            dtype=pd.ArrowDtype(array.type),
        )
    if storage in {"numpy", "numpy_tz"}:
        dtype = f"datetime64[{unit}]" if tz is None else f"datetime64[{unit}, {tz}]"
        prepared = []
        for value, extra in zip(values, extras, strict=True):
            if value is None:
                prepared.append(pd.NaT)
            elif extra:
                prepared.append(pd.Timestamp(value) + pd.Timedelta(nanoseconds=int(extra)))
            else:
                prepared.append(value)
        return pd.Series(prepared, index=series.index, name=series.name, dtype=dtype)
    if kind == "datetime":
        prepared = []
        for value, extra in zip(values, extras, strict=True):
            if value is None:
                prepared.append(None)
            elif extra:
                prepared.append(pd.Timestamp(value) + pd.Timedelta(nanoseconds=int(extra)))
            else:
                prepared.append(value)
        return pd.Series(prepared, index=series.index, name=series.name, dtype=object)
    return pd.Series(values, index=series.index, name=series.name, dtype=object)


def _open_wrangler_extract_datetime_part(series, part):
    import pandas as pd

    info, values, extras = _open_wrangler_temporal_read(series)
    del info, extras
    result = []
    for value in values:
        if value is None:
            result.append(None)
            continue
        if part == "year":
            result.append(value.year)
        elif part == "quarter":
            result.append((value.month - 1) // 3 + 1)
        elif part == "month":
            result.append(value.month)
        elif part == "week":
            result.append(value.isocalendar()[1])
        elif part == "day":
            result.append(value.day)
        elif part == "weekday":
            result.append(value.isoweekday())
        elif part == "hour":
            result.append(getattr(value, "hour", 0))
        elif part == "minute":
            result.append(getattr(value, "minute", 0))
        elif part == "second":
            result.append(getattr(value, "second", 0))
        else:
            raise ValueError("extractDatetimePart.part is not a supported datetime component.")
    return pd.Series(result, index=series.index, name=series.name, dtype="Int64")


def _open_wrangler_truncate_datetime(series, part):
    from datetime import date, datetime, timedelta

    info, values, extras = _open_wrangler_temporal_read(series)
    aware = info["aware"]
    tz_name = info["tz"]
    if info["kind"] == "date":
        truncated = []
        for value in values:
            if value is None:
                truncated.append(None)
            elif part == "year":
                truncated.append(date(value.year, 1, 1))
            elif part == "month":
                truncated.append(date(value.year, value.month, 1))
            elif part == "week":
                truncated.append(value - timedelta(days=value.weekday()))
            else:
                truncated.append(value)
        return _open_wrangler_temporal_build(series, info, truncated, [0] * len(truncated), "date")

    truncated = []
    next_extras = []
    for value, extra in zip(values, extras, strict=True):
        if value is None:
            truncated.append(None)
            next_extras.append(0)
            continue
        if part == "year":
            target = datetime(value.year, 1, 1)
        elif part == "month":
            target = datetime(value.year, value.month, 1)
        elif part == "week":
            day = value.date() - timedelta(days=value.weekday())
            target = datetime(day.year, day.month, day.day)
        elif part == "day":
            target = datetime(value.year, value.month, value.day)
        elif part == "hour":
            target = datetime(value.year, value.month, value.day, value.hour)
        elif part == "minute":
            target = datetime(value.year, value.month, value.day, value.hour, value.minute)
        else:
            raise ValueError("truncateDatetime.part is not a supported truncation boundary.")
        unchanged = (
            target.year == value.year
            and target.month == value.month
            and target.day == value.day
            and target.hour == value.hour
            and target.minute == value.minute
            and value.second == 0
            and value.microsecond == 0
        )
        if unchanged:
            truncated.append(value)
            next_extras.append(extra)
            continue
        if aware:
            zone = _open_wrangler_zone_info(tz_name, value.tzinfo)
            target = _open_wrangler_localize_wall(target, zone, tz_name)
        truncated.append(target)
        next_extras.append(0)
    return _open_wrangler_temporal_build(series, info, truncated, next_extras, "datetime", tz_name if aware else None)


def _open_wrangler_date_diff(start, end, unit):
    from datetime import datetime, timezone

    import pandas as pd

    start_info, start_values, _ = _open_wrangler_temporal_read(start)
    end_info, end_values, _ = _open_wrangler_temporal_read(end)
    if bool(start_info["aware"]) != bool(end_info["aware"]):
        raise ValueError("Date difference requires matching timezone awareness.")
    divisor = {"day": 86_400_000_000, "hour": 3_600_000_000, "second": 1_000_000}[unit]
    epoch = datetime(1970, 1, 1)

    def ticks(value, aware):
        if isinstance(value, datetime):
            if aware:
                value = value.astimezone(timezone.utc).replace(tzinfo=None)
            delta = value - epoch
            return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds
        value = datetime(value.year, value.month, value.day)
        delta = value - epoch
        return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds

    aware = bool(start_info["aware"])
    result = []
    for left, right in zip(start_values, end_values, strict=True):
        if left is None or right is None:
            result.append(float("nan"))
            continue
        result.append((ticks(right, aware) - ticks(left, aware)) / divisor)
    return pd.Series(result, index=start.index, name=start.name, dtype="float64")


def _open_wrangler_date_add(series, amount, unit):
    from calendar import monthrange
    from datetime import date, datetime, timedelta, timezone

    info, values, extras = _open_wrangler_temporal_read(series)
    kind = info["kind"]
    aware = bool(info["aware"])
    tz_name = info["tz"]
    delta_seconds = {"hour": 3600, "minute": 60, "second": 1}.get(unit)
    if unit == "year":
        months = amount * 12
    elif unit == "quarter":
        months = amount * 3
    elif unit == "month":
        months = amount
    else:
        months = None
    if kind == "date":
        if delta_seconds is None:
            result = []
            for value in values:
                if value is None:
                    result.append(None)
                elif months is not None:
                    index = value.year * 12 + (value.month - 1) + months
                    year, month = divmod(index, 12)
                    if not 1 <= year <= 9999:
                        raise ValueError("The date shift is outside the supported date range.")
                    month += 1
                    day = min(value.day, monthrange(year, month)[1])
                    result.append(date(year, month, day))
                else:
                    days = amount * (7 if unit == "week" else 1)
                    result.append(value + timedelta(days=days))
            return _open_wrangler_temporal_build(series, info, result, [0] * len(result), "date")
        shifted = []
        for value in values:
            if value is None:
                shifted.append(None)
            else:
                shifted.append(datetime(value.year, value.month, value.day) + timedelta(seconds=amount * delta_seconds))
        return _open_wrangler_temporal_build(series, info, shifted, [0] * len(shifted), "datetime")

    result = []
    next_extras = []
    for value, extra in zip(values, extras, strict=True):
        if value is None:
            result.append(None)
            next_extras.append(0)
            continue
        if delta_seconds is not None:
            if amount == 0:
                result.append(value)
                next_extras.append(extra)
                continue
            delta = timedelta(seconds=amount * delta_seconds)
            if aware:
                zone = _open_wrangler_zone_info(tz_name, value.tzinfo)
                shifted = (value.astimezone(timezone.utc) + delta).astimezone(zone)
            else:
                shifted = value + delta
            result.append(shifted)
            next_extras.append(extra)
            continue
        if amount == 0:
            result.append(value)
            next_extras.append(extra)
            continue
        if months is not None:
            index = value.year * 12 + (value.month - 1) + months
            year, month = divmod(index, 12)
            if not 1 <= year <= 9999:
                raise ValueError("The date shift is outside the supported date range.")
            month += 1
            day = min(value.day, monthrange(year, month)[1])
        else:
            days = amount * (7 if unit == "week" else 1)
            moved = value.date() + timedelta(days=days)
            year, month, day = moved.year, moved.month, moved.day
        wall = datetime(year, month, day, value.hour, value.minute, value.second, value.microsecond)
        if aware:
            zone = _open_wrangler_zone_info(tz_name, value.tzinfo)
            wall = _open_wrangler_localize_wall(wall, zone, tz_name)
        result.append(wall)
        next_extras.append(extra)
    return _open_wrangler_temporal_build(series, info, result, next_extras, "datetime", tz_name if aware else None)


def _open_wrangler_convert_timezone(series, target):
    from datetime import datetime, timezone
    from zoneinfo import ZoneInfo

    import pandas as pd

    info, values, extras = _open_wrangler_temporal_read(series)
    if info["kind"] != "datetime":
        raise ValueError("Timezone conversion requires a datetime column.")
    zone = ZoneInfo(target)
    if info["storage"] == "arrow_timestamp":
        import pyarrow as pa
        import pyarrow.compute as pc

        array = series.array.__arrow_array__()
        if info["tz"] is None:
            array = pc.assume_timezone(array, "UTC")  # pyright: ignore[reportAttributeAccessIssue]
        array = pc.cast(array, pa.timestamp(info["unit"], tz=target))
        return pd.Series(
            pd.arrays.ArrowExtensionArray(array),
            index=series.index,
            name=series.name,
            dtype=pd.ArrowDtype(array.type),
        )
    if info["storage"] == "arrow_date":
        raise ValueError("Timezone conversion requires a datetime column.")
    converted = []
    next_extras = []
    for value, extra in zip(values, extras, strict=True):
        if value is None:
            converted.append(None)
            next_extras.append(0)
            continue
        if not isinstance(value, datetime):
            raise ValueError("Timezone conversion requires a datetime column.")
        if value.tzinfo is None or value.utcoffset() is None:
            instant = value.replace(tzinfo=timezone.utc)
        else:
            instant = value.astimezone(timezone.utc)
        converted.append(instant.astimezone(zone))
        next_extras.append(extra)
    if info["storage"] == "object":
        info = {**info, "storage": "numpy_tz", "unit": "us", "tz": target}
    return _open_wrangler_temporal_build(series, info, converted, next_extras, "datetime", target)
