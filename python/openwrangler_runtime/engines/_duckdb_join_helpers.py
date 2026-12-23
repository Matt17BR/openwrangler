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
    left_name, right_name = str(left_raw).strip().lower(), str(right_raw).strip().lower()
    if left_name == right_name:
        return str(left_raw).strip().upper()
    left_bits, left_signed = widths.get(left_name, (64, True))
    right_bits, right_signed = widths.get(right_name, (64, True))
    signed = left_signed or right_signed
    bits = max(left_bits, right_bits)
    if signed and not (left_signed and right_signed):
        bits = max(bits, left_bits if left_signed else left_bits + 1, right_bits if right_signed else right_bits + 1)
    names = (
        ("TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT")
        if signed
        else ("UTINYINT", "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT")
    )
    index = next((position for position, limit in enumerate((8, 16, 32, 64)) if bits <= limit), 4)
    return names[index]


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
        if len(set(names)) != len(names):
            duplicate = next(name for index, name in enumerate(names) if name in names[:index])
            raise ValueError(f"Can't join rows because the {side} has more than one column named {duplicate!r}.")
    left_by_name = {str(name): str(kind) for name, kind in zip(left_names, left_types, strict=True)}
    right_by_name = {str(name): str(kind) for name, kind in zip(right_names, right_types, strict=True)}
    key_types = {"string", "integer", "boolean", "date"}
    output_types = {"string", "integer", "float", "decimal", "boolean", "date", "datetime", "duration"}
    key_plan = []
    common_types = {"string": "VARCHAR", "boolean": "BOOLEAN", "date": "DATE"}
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
        common = common_types.get(left_kind) or join_integer_type(left_by_name[left_name], right_by_name[right_name])
        key_plan.append((left_name, right_name, common))
    for output in outputs:
        right_name = output[0]
        if right_name not in right_by_name:
            raise ValueError(f"The right table has no column named {right_name!r}.")
        right_kind = join_type_family(right_by_name[right_name])
        if right_kind not in output_types:
            raise ValueError(
                f"Join output column {right_name!r} holds {join_type_label(right_kind)} values, which can't be added."
            )
    taken = {join_name_fold(name): name for name in left_names}
    for output in outputs:
        new_name = output[1]
        folded = join_name_fold(new_name)
        if folded in taken:
            raise ValueError(
                f"Join tables would add {new_name!r}, but the data already has a column named {taken[folded]!r}."
            )
        taken[folded] = new_name
    used = {str(name).casefold() for name in [*left_names, *right_names]}

    def unique(base):
        """Return one temporary SQL identifier absent from both input schemas."""
        candidate, suffix = base, 0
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
    left_casts, left_present, right_casts, right_present = [], [], [], []
    for index, (left_name, right_name, common) in enumerate(key_plan):
        quoted_left, quoted_right = join_sql_quote(left_name), join_sql_quote(right_name)
        left_casts.append(f"CAST({quoted_left} AS {common}) AS {key_names[index]}")
        left_present.append(f"{quoted_left} IS NOT NULL")
        right_casts.append(f"CAST({quoted_right} AS {common}) AS {key_names[index]}")
        right_present.append(f"{quoted_right} IS NOT NULL")
    key_list = ", ".join(key_names)
    join_condition = " AND ".join(f"left_counts.{name} = right_counts.{name}" for name in key_names)
    return (
        f"WITH left_keys AS (SELECT {', '.join(left_casts)} FROM ow WHERE {' AND '.join(left_present)}), "
        f"right_keys AS (SELECT {', '.join(right_casts)} FROM ({right_query}) AS ow_join_input "
        f"WHERE {' AND '.join(right_present)}), "
        f"left_counts AS (SELECT {key_list}, count(*) AS left_count FROM left_keys GROUP BY {key_list}), "
        f"right_counts AS (SELECT {key_list}, count(*) AS right_count FROM right_keys GROUP BY {key_list}), "
        f"common AS (SELECT left_counts.left_count, right_counts.right_count FROM left_counts "
        f"JOIN right_counts ON {join_condition}) "
        f"SELECT (SELECT count(*) FROM ow) AS left_rows, "
        f"(SELECT count(*) FROM ({right_query}) AS ow_join_counted) AS right_rows, "
        "coalesce((SELECT sum(left_count * right_count) FROM common), 0) AS matched_pairs, "
        "coalesce((SELECT sum(left_count) FROM common), 0) AS matched_left, "
        "coalesce((SELECT sum(right_count) FROM common), 0) AS matched_right, "
        "coalesce((SELECT sum(right_count) FROM right_counts WHERE right_count > 1), 0) AS duplicate_right_rows"
    )


def join_main_query(plan, right_query, join_type, left_rows):
    """Build the ordered DuckDB join query selecting coalesced left keys and declared right outputs."""
    left_names, key_plan, outputs = plan["left_names"], plan["key_plan"], plan["outputs"]
    lpos, rpos, lkeys, rkeys = plan["lpos"], plan["rpos"], plan["lkeys"], plan["rkeys"]
    sort_left, sort_right = plan["sort_left"], plan["sort_right"]
    quote = join_sql_quote
    left_projection = [quote(name) for name in left_names] + [f"CAST(row_number() OVER () AS BIGINT) AS {quote(lpos)}"]
    left_projection += [
        f"CAST({quote(left_name)} AS {common}) AS {quote(key_name)}"
        for (left_name, _, common), key_name in zip(key_plan, lkeys, strict=True)
    ]
    right_needed = list(dict.fromkeys([entry[1] for entry in key_plan] + [entry[0] for entry in outputs]))
    right_projection = [quote(name) for name in right_needed] + [
        f"CAST(row_number() OVER () AS BIGINT) AS {quote(rpos)}"
    ]
    right_projection += [
        f"CAST({quote(right_name)} AS {common}) AS {quote(key_name)}"
        for (_, right_name, common), key_name in zip(key_plan, rkeys, strict=True)
    ]
    conditions = " AND ".join(
        f"l.{quote(left_key)} = r.{quote(right_key)}" for left_key, right_key in zip(lkeys, rkeys, strict=True)
    )
    ctes = (
        f"WITH left_source AS (SELECT {', '.join(left_projection)} FROM ow), "
        f"right_source AS (SELECT {', '.join(right_projection)} FROM ({right_query}) AS ow_join_right)"
    )
    if join_type in {"semi", "anti"}:
        existence = "EXISTS" if join_type == "semi" else "NOT EXISTS"
        projection = ", ".join(f"l.{quote(name)} AS {quote(name)}" for name in left_names)
        return (
            f"{ctes} SELECT {projection} FROM left_source AS l WHERE {existence} "
            f"(SELECT 1 FROM right_source AS r WHERE {conditions}) ORDER BY l.{quote(lpos)}"
        )
    join_keyword = {"inner": "INNER JOIN", "left": "LEFT JOIN", "right": "RIGHT JOIN", "full": "FULL OUTER JOIN"}[
        join_type
    ]
    key_map = {left_name: (right_name, common) for left_name, right_name, common in key_plan}
    output_expressions = []
    for name in left_names:
        if join_type in {"right", "full"} and name in key_map:
            right_name, common = key_map[name]
            output_expressions.append(
                f"COALESCE(CAST(l.{quote(name)} AS {common}), CAST(r.{quote(right_name)} AS {common})) AS {quote(name)}"
            )
        else:
            output_expressions.append(f"l.{quote(name)} AS {quote(name)}")
    output_expressions += [f"r.{quote(right_name)} AS {quote(new_name)}" for right_name, new_name in outputs]
    output_expressions += [
        f"CASE WHEN l.{quote(lpos)} IS NOT NULL THEN l.{quote(lpos)} ELSE {int(left_rows)} + r.{quote(rpos)} END "
        f"AS {quote(sort_left)}",
        f"COALESCE(r.{quote(rpos)}, -1) AS {quote(sort_right)}",
    ]
    output_names = [*left_names, *(entry[1] for entry in outputs)]
    outer_projection = ", ".join(quote(name) for name in output_names)
    return (
        f"{ctes} SELECT {outer_projection} FROM (SELECT {', '.join(output_expressions)} FROM left_source AS l "
        f"{join_keyword} right_source AS r ON {conditions}) AS ow_join_ordered "
        f"ORDER BY {quote(sort_left)}, {quote(sort_right)}"
    )


def join_apply_summary(
    join_type, left_rows, right_rows, matched_pairs, matched_left, matched_right, duplicate_right_rows, summary
):
    """Record diagnostics and refuse joins whose predicted output exceeds the portable limit."""
    left_rows, right_rows = int(left_rows or 0), int(right_rows or 0)
    matched_pairs, matched_left = int(matched_pairs or 0), int(matched_left or 0)
    matched_right, duplicate_right_rows = int(matched_right or 0), int(duplicate_right_rows or 0)
    unmatched_left, unmatched_right = left_rows - matched_left, right_rows - matched_right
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
    left = [
        (str(name), str(kind))
        for name, kind in zip(frame.columns, frame.types, strict=True)
        if not str(name).casefold().startswith(private_prefix)
    ]
    try:
        probe = run_query(frame, "SELECT * FROM (" + right_query + ") AS ow_join_probe LIMIT 0")
    except Exception as error:
        raise ValueError(f"Couldn't read the right table: {error}") from error
    plan = join_columns_plan(
        [name for name, _ in left],
        [kind for _, kind in left],
        [str(name) for name in probe.columns],
        [str(kind) for kind in probe.types],
        keys,
        outputs,
    )
    row = run_query(frame, join_summary_query(plan, right_query)).fetchall()[0]
    join_apply_summary(join_type, row[0], row[1], row[2], row[3], row[4], row[5], summary)
    return run_query(frame, join_main_query(plan, right_query, join_type, row[0]))
