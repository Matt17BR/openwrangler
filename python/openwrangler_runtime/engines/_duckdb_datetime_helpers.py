def _duckdb_datetime_shape(raw_type):
    normalized = str(raw_type).strip().upper().replace("_", " ")
    if normalized == "DATE":
        return "date"
    if "WITH TIME ZONE" in normalized or "TIMESTAMPTZ" in normalized:
        return "aware"
    if normalized.startswith("TIMESTAMP"):
        return "datetime"
    return "unknown"


def _duckdb_utc_wall(column, raw_type):
    if _duckdb_datetime_shape(raw_type) == "aware":
        return f"timezone('UTC', {column})"
    return column


def _duckdb_datetime_part_expression(column, raw_type, part):
    shape = _duckdb_datetime_shape(raw_type)
    value = _duckdb_utc_wall(column, raw_type)
    if shape == "date" and part in {"hour", "minute", "second"}:
        value = f"CAST({column} AS TIMESTAMP)"
    if part == "weekday":
        expression = f"isodow({value})"
    elif part == "week":
        expression = f"weekofyear({value})"
    else:
        expression = f"date_part('{part}', {value})"
    return f"CAST({expression} AS BIGINT)"


def _duckdb_truncate_datetime_expression(column, raw_type, part):
    shape = _duckdb_datetime_shape(raw_type)
    if shape == "date":
        if part in {"day", "hour", "minute"}:
            return column
        return f"CAST(date_trunc('{part}', {column}) AS DATE)"
    if shape == "aware":
        wall = f"timezone('UTC', {column})"
        return f"timezone('UTC', date_trunc('{part}', {wall}))"
    return f"date_trunc('{part}', {column})"


def _duckdb_date_diff_expression(start, end, unit):
    divisor = {"day": 86_400_000_000.0, "hour": 3_600_000_000.0, "second": 1_000_000.0}[unit]
    return f"(CAST(date_diff('microsecond', {start}, {end}) AS DOUBLE) / {divisor!r})"


def _duckdb_interval_literal(amount, unit):
    if unit == "quarter":
        amount, unit = amount * 3, "month"
    elif unit == "week":
        amount, unit = amount * 7, "day"
    return f"INTERVAL '{int(amount)} {unit}'"


def _duckdb_date_add_expression(column, raw_type, amount, unit):
    shape = _duckdb_datetime_shape(raw_type)
    interval = _duckdb_interval_literal(amount, unit)
    if shape == "date":
        if unit in {"hour", "minute", "second"}:
            return f"({column} + {interval})"
        return f"CAST({column} + {interval} AS DATE)"
    if shape == "aware":
        wall = f"timezone('UTC', {column})"
        return f"timezone('UTC', ({wall} + {interval}))"
    return f"({column} + {interval})"


def _duckdb_convert_timezone_expression(column, raw_type, timezone_literal):
    shape = _duckdb_datetime_shape(raw_type)
    if shape == "date":
        raise ValueError("Timezone conversion requires a datetime column.")
    if shape == "aware":
        return f"timezone({timezone_literal}, {column})"
    return f"timezone({timezone_literal}, timezone('UTC', {column}))"
