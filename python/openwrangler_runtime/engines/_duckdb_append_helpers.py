"""Shared DuckDB append validation and SQL query construction.

The generated DuckDB compiler embeds these functions directly, so they use only Python builtins and each function has a
one-line docstring.
"""

from __future__ import annotations


def append_type_family(raw):
    """Map a DuckDB type name to its append semantic family."""
    lowered = str(raw).strip().lower()
    if lowered.endswith("]"):
        return "list"
    base = lowered.split("(", 1)[0].strip()
    if base.startswith(("struct", "map", "union")):
        return "struct"
    if any(
        token in base
        for token in (
            "tinyint",
            "smallint",
            "integer",
            "bigint",
            "hugeint",
            "utinyint",
            "usmallint",
            "uinteger",
            "ubigint",
        )
    ):
        return "integer"
    if "decimal" in base:
        return "decimal"
    if any(token in base for token in ("float", "double", "real")):
        return "float"
    if "bool" in base:
        return "boolean"
    if "timestamp" in base:
        return "datetime"
    if base == "date":
        return "date"
    if "interval" in base:
        return "duration"
    if base in ("blob", "bit"):
        return "binary"
    if any(token in base for token in ("varchar", "char", "enum", "uuid")):
        return "string"
    return "unknown"


def append_type_label(kind):
    """Return the portable label used in append errors."""
    return {"string": "text", "boolean": "Boolean"}.get(kind, kind)


def append_sql_quote(name):
    """Quote one DuckDB identifier."""
    return '"' + str(name).replace('"', '""') + '"'


def append_integer_type(left_raw, right_raw):
    """Choose a DuckDB integer type that holds both integer ranges."""
    widths = {
        "tinyint": (8, True),
        "smallint": (16, True),
        "integer": (32, True),
        "bigint": (64, True),
        "hugeint": (128, True),
        "utinyint": (8, False),
        "usmallint": (16, False),
        "uinteger": (32, False),
        "ubigint": (64, False),
        "uhugeint": (128, False),
    }
    left_name = str(left_raw).strip().lower()
    right_name = str(right_raw).strip().lower()
    if left_name == right_name:
        return str(left_raw)
    left_bits, left_signed = widths.get(left_name, (64, True))
    right_bits, right_signed = widths.get(right_name, (64, True))
    signed = left_signed or right_signed
    bits = max(left_bits, right_bits)
    if signed and not (left_signed and right_signed):
        bits = max(bits, max(left_bits + (0 if left_signed else 1), right_bits + (0 if right_signed else 1)))
    if signed:
        if bits <= 8:
            return "TINYINT"
        if bits <= 16:
            return "SMALLINT"
        if bits <= 32:
            return "INTEGER"
        if bits <= 64:
            return "BIGINT"
        return "HUGEINT"
    if bits <= 8:
        return "UTINYINT"
    if bits <= 16:
        return "USMALLINT"
    if bits <= 32:
        return "UINTEGER"
    if bits <= 64:
        return "UBIGINT"
    return "UHUGEINT"


def append_columns_plan(left_names, left_types, right_names, right_types, right_empty=False):
    """Validate both schemas and return (name, target type, left raw, right raw) entries."""
    private_prefix = "__open_wrangler_internal_row_id_"
    for name in right_names:
        if str(name).casefold().startswith(private_prefix):
            raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    for names, side in ((left_names, "current data"), (right_names, "appended data")):
        seen = set()
        for name in names:
            if name in seen:
                raise ValueError(f"Can't append rows because the {side} has more than one column named {name!r}.")
            seen.add(name)
    left_index = {name: index for index, name in enumerate(left_names)}
    right_index = {name: index for index, name in enumerate(right_names)}
    ordered = [*left_names, *(name for name in right_names if name not in left_index)]
    if len({name.casefold() for name in ordered}) != len(ordered):
        raise ValueError("DuckDB cannot safely address columns whose names differ only by case.")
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
    plan = []
    for name in ordered:
        left_position = left_index.get(name)
        right_position = right_index.get(name)
        left_raw = left_types[left_position] if left_position is not None else None
        right_raw = right_types[right_position] if right_position is not None else None
        left_kind = append_type_family(left_raw) if left_raw is not None else None
        right_kind = append_type_family(right_raw) if right_raw is not None else None
        if right_empty and left_raw is not None:
            plan.append((name, str(left_raw), left_raw, right_raw))
            continue
        if left_kind is not None and right_kind is not None:
            if left_kind in supported and left_kind == right_kind:
                common = left_kind
            elif {left_kind, right_kind} == {"integer", "float"}:
                common = "float"
            else:
                raise ValueError(
                    f"Can't append column {name!r}: incompatible types "
                    f"{append_type_label(left_kind)} (current data) and "
                    f"{append_type_label(right_kind)} (appended data). "
                    "Convert one side to a compatible type first."
                )
        else:
            common = left_kind if left_kind is not None else right_kind
            if common not in supported:
                raise ValueError(f"Can't append column {name!r}: unsupported column type {append_type_label(common)}.")
        if left_raw is not None and right_raw is not None:
            if left_kind != right_kind:
                target = "DOUBLE"
            elif str(left_raw) == str(right_raw):
                target = str(left_raw)
            elif common == "string":
                target = "VARCHAR"
            elif common == "integer":
                target = append_integer_type(left_raw, right_raw)
            elif common == "float":
                target = "DOUBLE"
            elif common == "boolean":
                target = "BOOLEAN"
            elif common == "date":
                target = "DATE"
            elif common == "duration":
                target = "INTERVAL"
            elif common == "binary":
                target = "BLOB"
            else:
                target = str(left_raw)
        else:
            target = str(left_raw if left_raw is not None else right_raw)
        plan.append((name, target, left_raw, right_raw))
    return plan


def append_query(left_names, left_types, right_names, right_types, right_query, right_empty=False):
    """Build one ordered DuckDB UNION ALL query reading the left CTE as ow."""
    plan = append_columns_plan(left_names, left_types, right_names, right_types, right_empty)
    if right_empty:
        expressions = []
        for name, target, left_raw, _ in plan:
            quoted = append_sql_quote(name)
            if left_raw is None:
                expressions.append(f"CAST(NULL AS {target}) AS {quoted}")
            elif str(left_raw) != target:
                expressions.append(f"CAST(ow.{quoted} AS {target}) AS {quoted}")
            else:
                expressions.append(f"ow.{quoted} AS {quoted}")
        return "SELECT " + ", ".join(expressions) + " FROM ow"
    output_names = [entry[0] for entry in plan]
    used_names = {name.casefold() for name in output_names}
    split_name = "__ow_append_split"
    while split_name.casefold() in used_names:
        split_name += "_"
    used_names.add(split_name.casefold())
    position_name = "__ow_append_pos"
    while position_name.casefold() in used_names:
        position_name += "_"
    left_expressions = []
    right_expressions = []
    for name, target, left_raw, right_raw in plan:
        quoted_name = append_sql_quote(name)
        if left_raw is None:
            left_expressions.append(f"CAST(NULL AS {target}) AS {quoted_name}")
        else:
            value = "ow." + quoted_name
            if str(left_raw) != target:
                value = f"CAST({value} AS {target})"
            left_expressions.append(f"{value} AS {quoted_name}")
        if right_raw is None:
            right_expressions.append(f"CAST(NULL AS {target}) AS {quoted_name}")
        else:
            value = "ow_right." + quoted_name
            if str(right_raw) != target:
                value = f"CAST({value} AS {target})"
            right_expressions.append(f"{value} AS {quoted_name}")
    split_quoted = append_sql_quote(split_name)
    position_quoted = append_sql_quote(position_name)
    left_select = ", ".join([*left_expressions, f"0 AS {split_quoted}", f"row_number() OVER () AS {position_quoted}"])
    right_select = ", ".join([*right_expressions, f"1 AS {split_quoted}", f"row_number() OVER () AS {position_quoted}"])
    ordered_names = ", ".join(append_sql_quote(name) for name in output_names)
    return (
        f"SELECT {ordered_names} FROM (SELECT {left_select} FROM ow UNION ALL "
        f"SELECT {right_select} FROM ({right_query}) AS ow_right) AS ow_appended "
        f"ORDER BY {split_quoted}, {position_quoted}"
    )


def append_rows(frame, right_query, run_query):
    """Append rows from a SQL source after frame with exact names and strict widening."""
    probe = run_query(frame, "SELECT * FROM (" + right_query + ") AS ow_right LIMIT 1")
    right_names = [str(name) for name in probe.columns]
    right_types = [str(kind) for kind in probe.types]
    right_empty = not probe.fetchall()
    private_prefix = "__open_wrangler_internal_row_id_"
    left_names = []
    left_types = []
    for name, kind in zip(frame.columns, frame.types, strict=True):
        text = str(name)
        if not text.casefold().startswith(private_prefix):
            left_names.append(text)
            left_types.append(str(kind))
    query = append_query(left_names, left_types, right_names, right_types, right_query, right_empty)
    return run_query(frame, query)
