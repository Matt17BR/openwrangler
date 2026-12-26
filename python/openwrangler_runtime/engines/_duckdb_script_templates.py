"""Standalone Python helper templates embedded in generated DuckDB scripts."""

from __future__ import annotations

_DUCKDB_INTERVAL_HELPER = '''def interval_text(identifier):
    """Build SQL text that formats a DuckDB interval like the Python timedelta display."""
    total = (
        f"((CAST(system.main.datepart('year', {identifier}) AS HUGEINT) * 12 "
        f"+ system.main.datepart('month', {identifier})) * 30 + system.main.datepart('day', {identifier})) "
        f"* 86400000000 + CAST(system.main.datepart('hour', {identifier}) AS HUGEINT) * 3600000000 "
        f"+ system.main.datepart('minute', {identifier}) * 60000000 "
        f"+ system.main.datepart('microsecond', {identifier})"
    )
    clock = f"((({total}) % 86400000000 + 86400000000) % 86400000000)"
    days = f"((({total}) - {clock}) // 86400000000)"
    seconds = f"({clock} // 1000000)"
    fraction = f"({clock} % 1000000)"
    return (
        f"CASE WHEN {days} = 0 THEN '' WHEN {days} IN (1, -1) THEN CAST({days} AS VARCHAR) || ' day, ' "
        f"ELSE CAST({days} AS VARCHAR) || ' days, ' END "
        f"|| CAST({seconds} // 3600 AS VARCHAR) "
        f"|| ':' || system.main.lpad(CAST({seconds} // 60 % 60 AS VARCHAR), 2, '0') "
        f"|| ':' || system.main.lpad(CAST({seconds} % 60 AS VARCHAR), 2, '0') "
        f"|| CASE WHEN {fraction} = 0 THEN '' ELSE '.' || system.main.lpad(CAST({fraction} AS VARCHAR), 6, '0') END"
    )'''


_DUCKDB_PARQUET_SCRIPT_HELPERS = """ARROW_SCHEMA_KEY = "ARROW:schema"
MAX_ARROW_SCHEMA_BYTES = 8 * 1024 * 1024
_CONTINUATION = 0xFFFFFFFF
_METADATA_VERSION_V5 = 4
_MESSAGE_HEADER_SCHEMA = 1
_TYPE_INT = 2
_TYPE_FLOATING_POINT = 3
_TYPE_BINARY = 4
_TYPE_UTF8 = 5
_TYPE_BOOL = 6
_TYPE_DECIMAL = 7
_TYPE_DATE = 8
_TYPE_TIME = 9
_TYPE_TIMESTAMP = 10
_TYPE_LIST = 12
_TYPE_STRUCT = 13
_TYPE_DURATION = 18
_TIME_UNITS = {0: "s", 1: "ms", 2: "us", 3: "ns"}
_TIME_UNIT_CODES = {unit: code for code, unit in _TIME_UNITS.items()}
_DEFAULT_TIME_UNIT = 1
_FLOAT_PRECISIONS = {16: 0, 32: 1, 64: 2}


class _FlatBuffer:
    def __init__(self, data):
        self._data = data

    def _read(self, layout, position):
        if position < 0 or position + struct.calcsize(layout) > len(self._data):
            raise ValueError("The Arrow schema metadata is truncated.")
        return struct.unpack_from(layout, self._data, position)[0]

    def u8(self, position):
        return self._read("<B", position)

    def i16(self, position):
        return self._read("<h", position)

    def u32(self, position):
        return self._read("<I", position)

    def target(self, position):
        return position + self.u32(position)

    def field(self, table, index):
        vtable = table - self._read("<i", table)
        entry = 4 + 2 * index
        if entry + 2 > self._read("<H", vtable):
            return None
        offset = self._read("<H", vtable + entry)
        return table + offset if offset else None

    def text(self, position):
        length = self.u32(position)
        if position + 4 + length > len(self._data):
            raise ValueError("The Arrow schema metadata is truncated.")
        return self._data[position + 4 : position + 4 + length].decode("utf-8")

    def vector(self, position):
        count = self.u32(position)
        if position + 4 + 4 * count > len(self._data):
            raise ValueError("The Arrow schema metadata is truncated.")
        return [self.target(position + 4 + 4 * index) for index in range(count)]


def _top_level_fields(message):
    envelope = _FlatBuffer(message)
    start = 4 if envelope.u32(0) == _CONTINUATION else 0
    length = envelope.u32(start)
    start += 4
    if length == 0 or start + length > len(message):
        raise ValueError("The Arrow schema metadata is truncated.")
    buffer = _FlatBuffer(message[start : start + length])
    root = buffer.target(0)
    header_type = buffer.field(root, 1)
    header = buffer.field(root, 2)
    if header_type is None or header is None or buffer.u8(header_type) != _MESSAGE_HEADER_SCHEMA:
        raise ValueError("The Arrow schema metadata is not a schema message.")
    schema = buffer.target(header)
    fields = buffer.field(schema, 1)
    if fields is None:
        return []
    result = []
    for field in buffer.vector(buffer.target(fields)):
        name = buffer.field(field, 0)
        type_type = buffer.field(field, 2)
        unit = None
        if type_type is not None and buffer.u8(type_type) == _TYPE_DURATION and buffer.field(field, 4) is None:
            duration_type = buffer.field(field, 3)
            if duration_type is None:
                raise ValueError("The Arrow schema metadata has a Duration field without a type.")
            unit_field = buffer.field(buffer.target(duration_type), 0)
            code = _DEFAULT_TIME_UNIT if unit_field is None else buffer.i16(unit_field)
            if code not in _TIME_UNITS:
                raise ValueError("The Arrow schema metadata has an unknown Duration unit.")
            unit = _TIME_UNITS[code]
        result.append(("" if name is None else buffer.text(buffer.target(name)), unit))
    return result


def arrow_duration_units(metadata, column_names):
    if len(metadata) > MAX_ARROW_SCHEMA_BYTES:
        return {}
    try:
        fields = _top_level_fields(base64.b64decode(metadata, validate=True))
    except (binascii.Error, ValueError):
        return {}
    if [name for name, _unit in fields] != list(column_names):
        return {}
    return {name: unit for name, unit in fields if unit is not None}


def _arrow_type(code, slots=(), children=()):
    return (code, slots, children)


def _arrow_integer(bits, signed):
    return _arrow_type(_TYPE_INT, (("i", bits), ("?", signed)))


def _arrow_float(bits):
    return _arrow_type(_TYPE_FLOATING_POINT, (("h", _FLOAT_PRECISIONS[bits]),))


def _arrow_decimal(precision, scale):
    return _arrow_type(_TYPE_DECIMAL, (("i", precision), ("i", scale), ("i", 128)))


def _arrow_time(unit):
    return _arrow_type(_TYPE_TIME, (("h", _TIME_UNIT_CODES[unit]), ("i", 64 if unit in {"us", "ns"} else 32)))


def _arrow_timestamp(unit, timezone=None):
    slots = (("h", _TIME_UNIT_CODES[unit]),)
    return _arrow_type(_TYPE_TIMESTAMP, slots if timezone is None else (*slots, ("str", timezone)))


def _arrow_duration(unit):
    return _arrow_type(_TYPE_DURATION, (("h", _TIME_UNIT_CODES[unit]),))


def _arrow_list(child):
    return _arrow_type(_TYPE_LIST, children=(("element", child),))


def _arrow_struct(fields):
    return _arrow_type(_TYPE_STRUCT, children=tuple(fields))


class _FlatBufferWriter:
    _SIZES = {"ref": 4, "str": 4, "i": 4, "h": 2, "B": 1, "?": 1}

    def __init__(self):
        self.data = bytearray(4)

    def _align(self, size):
        self.data.extend(bytes(-len(self.data) % size))

    def _point(self, slot, target):
        struct.pack_into("<I", self.data, slot, target - slot)

    def root(self, write):
        self._point(0, write())
        return bytes(self.data)

    def table(self, slots):
        present = [(index, slot) for index, slot in enumerate(slots) if slot is not None]
        offsets = {}
        size = 4
        for index, (layout, _value) in sorted(present, key=lambda item: -self._SIZES[item[1][0]]):
            offsets[index] = size
            size += self._SIZES[layout]
        self._align(4)
        vtable = len(self.data)
        self.data += struct.pack(
            f"<HH{len(slots)}H", 4 + 2 * len(slots), size, *(offsets.get(index, 0) for index in range(len(slots)))
        )
        self._align(4)
        table = len(self.data)
        self.data += struct.pack("<i", table - vtable) + bytes(size - 4)
        references = []
        for index, (layout, value) in present:
            if layout == "ref":
                references.append((table + offsets[index], value))
            elif layout == "str":
                references.append((table + offsets[index], partial(self.string, value)))
            else:
                struct.pack_into("<" + layout, self.data, table + offsets[index], value)
        for slot, write in references:
            self._point(slot, write())
        return table

    def string(self, text):
        encoded = text.encode("utf-8")
        self._align(4)
        position = len(self.data)
        self.data += struct.pack("<I", len(encoded)) + encoded + b"\\0"
        return position

    def vector(self, writers):
        self._align(4)
        position = len(self.data)
        self.data += struct.pack("<I", len(writers)) + bytes(4 * len(writers))
        for index, write in enumerate(writers):
            self._point(position + 4 + 4 * index, write())
        return position

    def field(self, name, arrow_type):
        code, slots, children = arrow_type
        child_writers = [partial(self.field, child_name, child) for child_name, child in children]
        return self.table(
            [
                ("str", name),
                ("?", True),
                ("B", code),
                ("ref", partial(self.table, slots)),
                None,
                ("ref", partial(self.vector, child_writers)),
            ]
        )


def arrow_schema_metadata(fields):
    writer = _FlatBufferWriter()
    columns = [partial(writer.field, name, arrow_type) for name, arrow_type in fields]
    schema = partial(writer.table, [("h", 0), ("ref", partial(writer.vector, columns))])
    message = writer.root(
        partial(writer.table, [("h", _METADATA_VERSION_V5), ("B", _MESSAGE_HEADER_SCHEMA), ("ref", schema)])
    )
    message += bytes(-len(message) % 8)
    return base64.b64encode(struct.pack("<Ii", _CONTINUATION, len(message)) + message).decode("ascii")


_PARQUET_ARROW_TYPES = {
    "boolean": _arrow_type(_TYPE_BOOL),
    "tinyint": _arrow_integer(8, True),
    "smallint": _arrow_integer(16, True),
    "integer": _arrow_integer(32, True),
    "bigint": _arrow_integer(64, True),
    "utinyint": _arrow_integer(8, False),
    "usmallint": _arrow_integer(16, False),
    "uinteger": _arrow_integer(32, False),
    "ubigint": _arrow_integer(64, False),
    "float": _arrow_float(32),
    "double": _arrow_float(64),
    "enum": _arrow_type(_TYPE_UTF8),
    "blob": _arrow_type(_TYPE_BINARY),
    "date": _arrow_type(_TYPE_DATE, (("h", 0),)),
    "time": _arrow_time("us"),
    "time with time zone": _arrow_time("us"),
    "timestamp_s": _arrow_timestamp("us"),
    "timestamp": _arrow_timestamp("us"),
    "timestamp_ms": _arrow_timestamp("ms"),
    "timestamp_ns": _arrow_timestamp("ns"),
    "timestamp with time zone": _arrow_timestamp("us", "UTC"),
}


def parquet_arrow_type(dtype):
    from duckdb.sqltypes import DuckDBPyType

    if dtype.id == "varchar":
        return _arrow_type(_TYPE_UTF8) if str(dtype) == "VARCHAR" else None
    if dtype.id == "decimal":
        parameters = dict(dtype.children)
        return _arrow_decimal(int(parameters["precision"]), int(parameters["scale"]))
    if dtype.id in {"list", "array"}:
        child = parquet_arrow_type(dtype.children[0][1])
        return None if child is None else _arrow_list(child)
    if dtype.id == "struct":
        fields = []
        for name, child in dtype.children:
            arrow_type = parquet_arrow_type(child) if isinstance(child, DuckDBPyType) else None
            if arrow_type is None:
                return None
            fields.append((str(name), arrow_type))
        return _arrow_struct(fields)
    return _PARQUET_ARROW_TYPES.get(dtype.id)


def parquet_temporal_condition(expression, dtype, utc_timetz_writer, depth=0, map_key=False):
    from duckdb.sqltypes import DuckDBPyType

    if dtype.id in {"hugeint", "uhugeint"}:
        raise ValueError(
            "DuckDB Parquet export cannot preserve nested 128-bit integers. Convert them explicitly or export CSV."
        )
    if dtype.id == "interval":
        micros = (
            f"(datepart('hour', {expression}) * 3600000000 + "
            f"datepart('minute', {expression}) * 60000000 + datepart('microsecond', {expression}))"
        )
        return f"datepart('microsecond', {expression}) % 1000 != 0 OR {micros} > 4294967295000"
    if dtype.id == "time with time zone":
        if utc_timetz_writer is None:
            raise ValueError("DuckDB Parquet TIMETZ export requires a recognized stable DuckDB version.")
        if map_key and utc_timetz_writer:
            return f"{expression} IS DISTINCT FROM timezone('UTC', {expression})"
        if map_key or not utc_timetz_writer:
            return f"datepart('timezone', {expression}) != 0"
        return None
    if dtype.id not in {"list", "array", "struct", "map", "union"}:
        return None
    children = [(name, child) for name, child in dtype.children if isinstance(child, DuckDBPyType)]
    item = quote_identifier(f"_ow_nested_{depth}")
    if dtype.id in {"list", "array"}:
        condition = parquet_temporal_condition(item, children[0][1], utc_timetz_writer, depth + 1, map_key)
        return f"list_bool_or(list_transform({expression}, lambda {item}: ({condition})))" if condition else None
    conditions = []
    for name, child in children:
        if dtype.id == "map":
            condition = parquet_temporal_condition(item, child, utc_timetz_writer, depth + 1, map_key or name == "key")
            if condition:
                values = f"map_{'keys' if name == 'key' else 'values'}({expression})"
                conditions.append(f"list_bool_or(list_transform({values}, lambda {item}: ({condition})))")
        else:
            field = f"{'union_extract' if dtype.id == 'union' else 'struct_extract'}({expression}, {sql_literal(name)})"
            condition = parquet_temporal_condition(field, child, utc_timetz_writer, depth + 1, map_key)
            if condition:
                conditions.append(f"({condition})")
    return " OR ".join(conditions) or None


def sql_literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def parquet_duration_replacements(connection, path_text):
    literal = sql_literal(literal_file_path(path_text))
    metadata_rows = connection.execute(
        f"SELECT value FROM system.main.parquet_kv_metadata({literal}) WHERE key = ? "
        f"AND system.main.octet_length(value) <= {MAX_ARROW_SCHEMA_BYTES}",
        [ARROW_SCHEMA_KEY.encode("ascii")],
    ).fetchall()
    metadata = metadata_rows[0] if metadata_rows else None
    if metadata is None:
        return ""
    described = connection.sql(f"SELECT * FROM system.main.read_parquet({literal}) LIMIT 0")
    names = [str(name) for name in described.columns]
    units = arrow_duration_units(bytes(metadata[0]), names)
    patterns = {
        "s": "system.main.to_microseconds({} * 1000000)",
        "ms": "system.main.to_microseconds({} * 1000)",
        "us": "system.main.to_microseconds({})",
        "ns": "system.main.to_microseconds({} // 1000)",
    }
    return ", ".join(
        f"{patterns[units[name]].format(quote_identifier(name))} AS {quote_identifier(name)}"
        for name, kind in zip(names, described.types, strict=True)
        if name in units and str(kind) == "BIGINT"
    )
"""
