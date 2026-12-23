"""Shared DuckDB join validation, SQL construction, and cardinality guard helpers.

Generated DuckDB code embeds these functions directly, so they use only Python builtins and each function has a
one-line docstring.
"""

from __future__ import annotations


def join_type_family(raw):
    """Map a DuckDB type name to its join semantic family."""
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
            "uhugeint",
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


def join_type_label(kind):
    """Return the portable label for a join column type."""
    return "text" if kind == "string" else "Boolean" if kind == "boolean" else kind


def join_sql_quote(name):
    """Quote one DuckDB identifier."""
    return '"' + str(name).replace('"', '""') + '"'


def join_integer_type(left_raw, right_raw):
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
        return str(left_raw).strip().upper()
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


def join_name_fold(name):
    """Fold ASCII letters and eszett for portable output collision checks."""
    return "".join(
        chr(ord(char) + 32) if "A" <= char <= "Z" else "ss" if char in ("\u00df", "\u1e9e") else char
        for char in str(name)
    )


def join_columns_plan(left_names, left_types, right_names, right_types, keys, outputs):
    """Validate joined schemas and return the ordered SQL construction plan."""
    private_prefix = "__open_wrangler_internal_row_id_"
    for name in right_names:
        if str(name).casefold().startswith(private_prefix):
            raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    for names, side in ((left_names, "current data"), (right_names, "right table")):
        seen = set()
        for name in names:
            if name in seen:
                raise ValueError(f"Can't join rows because the {side} has more than one column named {name!r}.")
            seen.add(name)
    left_by_name = {str(name): str(kind) for name, kind in zip(left_names, left_types, strict=True)}
    right_by_name = {str(name): str(kind) for name, kind in zip(right_names, right_types, strict=True)}
    key_types = {"string", "integer", "boolean", "date"}
    output_types = {"string", "integer", "float", "decimal", "boolean", "date", "datetime", "duration"}
    key_plan = []
    for left_name, right_name in keys:
        if left_name not in left_by_name:
            raise ValueError(f"The current data has no column named {left_name!r}.")
        left_kind = join_type_family(left_by_name[left_name])
        if left_kind not in key_types:
            raise ValueError(
                f"Join tables can match text, integer, Boolean or date keys, not {join_type_label(left_kind)} "
                f"column {left_name!r}."
            )
        if right_name not in right_by_name:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        right_kind = join_type_family(right_by_name[right_name])
        if right_kind != left_kind:
            raise ValueError(
                f"Can't match {left_name!r} ({join_type_label(left_kind)}) with right column {right_name!r} "
                f"({join_type_label(right_kind)}). Key columns must have the same type."
            )
        if left_kind == "string":
            common = "VARCHAR"
        elif left_kind == "boolean":
            common = "BOOLEAN"
        elif left_kind == "date":
            common = "DATE"
        else:
            common = join_integer_type(left_by_name[left_name], right_by_name[right_name])
        key_plan.append((left_name, right_name, common))
    for index in range(len(outputs)):
        right_name = outputs[index][0]
        if right_name not in right_by_name:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        right_kind = join_type_family(right_by_name[right_name])
        if right_kind not in output_types:
            raise ValueError(
                f"Join output column {right_name!r} holds {join_type_label(right_kind)} values, which can't be added."
            )
    taken = {join_name_fold(name): name for name in left_names}
    for index in range(len(outputs)):
        new_name = outputs[index][1]
        folded = join_name_fold(new_name)
        if folded in taken:
            raise ValueError(
                f"Join tables would add {new_name!r}, but the data already has a column named {taken[folded]!r}."
            )
        taken[folded] = new_name
    used = {str(name).casefold() for name in [*left_names, *right_names]}

    def unique(base):
        """Return one temporary SQL identifier absent from both input schemas."""
        candidate = base
        suffix = 0
        while candidate.casefold() in used:
            suffix += 1
            candidate = f"{base}_{suffix}"
        used.add(candidate.casefold())
        return candidate

    return {
        "left_names": [str(name) for name in left_names],
        "right_names": [str(name) for name in right_names],
        "key_plan": key_plan,
        "outputs": [(str(right_name), str(new_name)) for right_name, new_name in outputs],
        "lpos": unique("__ow_join_lpos"),
        "rpos": unique("__ow_join_rpos"),
        "lkeys": [unique("__ow_join_lkey") for _ in key_plan],
        "rkeys": [unique("__ow_join_rkey") for _ in key_plan],
        "sort_left": unique("__ow_join_sort_left"),
        "sort_right": unique("__ow_join_sort_right"),
    }


def join_summary_query(plan, right_query):
    """Build the bounded scalar SQL query counting matched, unmatched, and duplicate-key rows."""
    key_plan = plan["key_plan"]
    key_names = [f"k{index}" for index in range(len(key_plan))]
    left_casts = []
    left_present = []
    right_casts = []
    right_present = []
    for index, (left_name, right_name, common) in enumerate(key_plan):
        left_casts.append(f"CAST({join_sql_quote(left_name)} AS {common}) AS {key_names[index]}")
        left_present.append(f"{join_sql_quote(left_name)} IS NOT NULL")
        right_casts.append(f"CAST({join_sql_quote(right_name)} AS {common}) AS {key_names[index]}")
        right_present.append(f"{join_sql_quote(right_name)} IS NOT NULL")
    key_list = ", ".join(key_names)
    join_condition = " AND ".join(f"left_counts.{name} = right_counts.{name}" for name in key_names)
    return (
        "WITH left_keys AS (SELECT "
        + ", ".join(left_casts)
        + " FROM ow WHERE "
        + " AND ".join(left_present)
        + "), right_keys AS (SELECT "
        + ", ".join(right_casts)
        + f" FROM ({right_query}) AS ow_join_input WHERE "
        + " AND ".join(right_present)
        + f"), left_counts AS (SELECT {key_list}, count(*) AS left_count FROM left_keys GROUP BY {key_list}), "
        + f"right_counts AS (SELECT {key_list}, count(*) AS right_count FROM right_keys GROUP BY {key_list}), "
        + "common AS (SELECT left_counts.left_count, right_counts.right_count "
        + f"FROM left_counts JOIN right_counts ON {join_condition}) "
        + "SELECT (SELECT count(*) FROM ow) AS left_rows, "
        + f"(SELECT count(*) FROM ({right_query}) AS ow_join_counted) AS right_rows, "
        + "coalesce((SELECT sum(left_count * right_count) FROM common), 0) AS matched_pairs, "
        + "coalesce((SELECT sum(left_count) FROM common), 0) AS matched_left, "
        + "coalesce((SELECT sum(right_count) FROM common), 0) AS matched_right, "
        + "coalesce((SELECT sum(right_count) FROM right_counts WHERE right_count > 1), 0) AS duplicate_right_rows"
    )


def join_main_query(plan, right_query, join_type, left_rows):
    """Build the ordered DuckDB join query selecting coalesced left keys and declared right outputs."""
    left_names = plan["left_names"]
    key_plan = plan["key_plan"]
    outputs = plan["outputs"]
    lpos = plan["lpos"]
    rpos = plan["rpos"]
    lkeys = plan["lkeys"]
    rkeys = plan["rkeys"]
    sort_left = plan["sort_left"]
    sort_right = plan["sort_right"]
    left_projection = [join_sql_quote(name) for name in left_names]
    left_projection.append(f"CAST(row_number() OVER () AS BIGINT) AS {join_sql_quote(lpos)}")
    for key_entry, key_name in zip(key_plan, lkeys, strict=True):
        left_name, right_name, common = key_entry
        left_projection.append(f"CAST({join_sql_quote(left_name)} AS {common}) AS {join_sql_quote(key_name)}")
    right_needed = list(
        dict.fromkeys([key_entry[1] for key_entry in key_plan] + [outputs[index][0] for index in range(len(outputs))])
    )
    right_projection = [join_sql_quote(name) for name in right_needed]
    right_projection.append(f"CAST(row_number() OVER () AS BIGINT) AS {join_sql_quote(rpos)}")
    for key_entry, key_name in zip(key_plan, rkeys, strict=True):
        left_name, right_name, common = key_entry
        right_projection.append(f"CAST({join_sql_quote(right_name)} AS {common}) AS {join_sql_quote(key_name)}")
    conditions = " AND ".join(
        f"l.{join_sql_quote(left_key)} = r.{join_sql_quote(right_key)}"
        for left_key, right_key in zip(lkeys, rkeys, strict=True)
    )
    ctes = (
        f"WITH left_source AS (SELECT {', '.join(left_projection)} FROM ow), "
        f"right_source AS (SELECT {', '.join(right_projection)} FROM ({right_query}) AS ow_join_right)"
    )
    if join_type in {"semi", "anti"}:
        existence = "EXISTS" if join_type == "semi" else "NOT EXISTS"
        projection = ", ".join(f"l.{join_sql_quote(name)} AS {join_sql_quote(name)}" for name in left_names)
        return (
            f"{ctes} SELECT {projection} FROM left_source AS l WHERE {existence} "
            f"(SELECT 1 FROM right_source AS r WHERE {conditions}) ORDER BY l.{join_sql_quote(lpos)}"
        )
    join_keyword = {
        "inner": "INNER JOIN",
        "left": "LEFT JOIN",
        "right": "RIGHT JOIN",
        "full": "FULL OUTER JOIN",
    }[join_type]
    key_map = {left_name: (right_name, common) for left_name, right_name, common in key_plan}
    output_expressions = []
    for name in left_names:
        if join_type in {"right", "full"} and name in key_map:
            right_name, common = key_map[name]
            output_expressions.append(
                f"COALESCE(CAST(l.{join_sql_quote(name)} AS {common}), "
                f"CAST(r.{join_sql_quote(right_name)} AS {common})) AS {join_sql_quote(name)}"
            )
        else:
            output_expressions.append(f"l.{join_sql_quote(name)} AS {join_sql_quote(name)}")
    for right_name, new_name in outputs:
        output_expressions.append(f"r.{join_sql_quote(right_name)} AS {join_sql_quote(new_name)}")
    output_expressions.append(
        f"CASE WHEN l.{join_sql_quote(lpos)} IS NOT NULL THEN l.{join_sql_quote(lpos)} "
        f"ELSE {int(left_rows)} + r.{join_sql_quote(rpos)} END AS {join_sql_quote(sort_left)}"
    )
    output_expressions.append(f"COALESCE(r.{join_sql_quote(rpos)}, -1) AS {join_sql_quote(sort_right)}")
    output_names = [*left_names, *(outputs[index][1] for index in range(len(outputs)))]
    outer_projection = ", ".join(join_sql_quote(name) for name in output_names)
    return (
        f"{ctes} SELECT {outer_projection} FROM (SELECT {', '.join(output_expressions)} FROM left_source AS l "
        f"{join_keyword} right_source AS r ON {conditions}) AS ow_join_ordered "
        f"ORDER BY {join_sql_quote(sort_left)}, {join_sql_quote(sort_right)}"
    )


def join_apply_summary(
    join_type,
    left_rows,
    right_rows,
    matched_pairs,
    matched_left,
    matched_right,
    duplicate_right_rows,
    summary,
):
    """Record diagnostics and refuse joins whose predicted output exceeds the portable limit."""
    left_rows = int(left_rows or 0)
    right_rows = int(right_rows or 0)
    matched_pairs = int(matched_pairs or 0)
    matched_left = int(matched_left or 0)
    matched_right = int(matched_right or 0)
    duplicate_right_rows = int(duplicate_right_rows or 0)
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


def join_rows(frame, right_query, join_type, keys, outputs, run_query, summary=None):
    """Join a right SQL source onto frame with typed keys, deterministic ordering, and a bounded output guard."""
    private_prefix = "__open_wrangler_internal_row_id_"
    left_names = [str(name) for name in frame.columns if not str(name).casefold().startswith(private_prefix)]
    left_types = [
        str(kind)
        for name, kind in zip(frame.columns, frame.types, strict=True)
        if not str(name).casefold().startswith(private_prefix)
    ]
    try:
        probe = run_query(frame, "SELECT * FROM (" + right_query + ") AS ow_join_probe LIMIT 0")
    except Exception as error:
        raise ValueError(f"Couldn't read the right table: {error}") from error
    right_names = [str(name) for name in probe.columns]
    right_types = [str(kind) for kind in probe.types]
    plan = join_columns_plan(left_names, left_types, right_names, right_types, keys, outputs)
    row = run_query(frame, join_summary_query(plan, right_query)).fetchall()[0]
    join_apply_summary(join_type, row[0], row[1], row[2], row[3], row[4], row[5], summary)
    query = join_main_query(plan, right_query, join_type, row[0])
    return run_query(frame, query)
