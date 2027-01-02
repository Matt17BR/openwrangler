from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from ._duckdb_script_templates import (
    duckdb_interval_helper_source,
    duckdb_parquet_script_helpers_source,
)
from .base import EngineError


def compile_duckdb_runnable_script(
    clean_code: str,
    plan: list[Mapping[str, Any]],
    *,
    source: Mapping[str, Any],
    dataset_options: Mapping[str, Any] | None,
    result_schema: Sequence[Mapping[str, Any]] | None = None,
) -> str:
    from ..runnable_script import (
        assemble_python_script,
        default_runnable_csv_options,
        python_literal,
        runnable_source_format,
        runnable_source_options,
    )

    format_name = runnable_source_format(source)
    source_options = runnable_source_options(source)
    csv_options = default_runnable_csv_options("duckdb", source)
    columns = list(result_schema or [])
    has_interval = any(
        str(column.get("type")) == "duration" or str(column.get("rawType")) == "INTERVAL" for column in columns
    )
    special_parquet = any(
        token in str(column.get("rawType", "")).upper()
        for column in columns
        for token in ("INTERVAL", "HUGEINT", "TIME WITH TIME ZONE")
    )
    raw_types = [str(column.get("rawType", "")).upper() for column in columns]
    if any("TIME WITH TIME ZONE" in raw or raw.endswith(" TIME ZONE") for raw in raw_types):
        special_parquet = True
    needs_connection = any(step.get("kind") in {"customCode", "sqlQuery"} for step in plan)
    if format_name == "arrow":
        raise EngineError("DuckDB runnable scripts do not support Arrow IPC input; use Polars or Pandas.")
    format_labels = {
        "csv": "CSV",
        "tsv": "TSV",
        "parquet": "Parquet",
        "jsonl": "JSON Lines",
        "json": "JSON",
    }

    top_level: list[str] = []
    memory_limit_line = ""
    if dataset_options is not None:
        dataset_glob = str(dataset_options["glob"])
        hive = bool(dataset_options["hivePartitioning"])
        if format_name == "parquet":
            read_dataset = (
                "    escaped_files = [glob.escape(item) for item in files]\n"
                "    relation = connection.read_parquet(escaped_files, hive_partitioning="
                + python_literal(hive)
                + ")\n"
                "    names = list(relation.columns)\n"
                "    if partition_columns and all(name in names for name in partition_columns):\n"
                "        ordered = [name for name in names if name not in partition_columns]\n"
                "        ordered.extend(name for name in partition_columns if name in names)\n"
                "        if ordered != names:\n"
                "            quoted = \", \".join('\"' + name.replace('\"', '\"\"') + '\"' for name in ordered)\n"
                "            relation = connection.sql(\n"
                '                f"SELECT {quoted} FROM ({relation.sql_query()}) AS dataset"\n'
                "            )\n"
                "    return relation"
            )
            format_label_text = "Parquet dataset"
        else:
            delimiter = source_options.get("delimiter")
            if not isinstance(delimiter, str) or not delimiter:
                delimiter = "\t" if format_name == "tsv" else ","
            quote_char = source_options.get("quoteChar")
            if not isinstance(quote_char, str) or not quote_char:
                quote_char = '"'
            header = "False" if source_options.get("hasHeader") is False else "True"
            read_dataset = (
                "    escaped_files = [glob.escape(item) for item in files]\n"
                "    return connection.read_csv(escaped_files, delimiter="
                + python_literal(delimiter)
                + ", quotechar="
                + python_literal(quote_char)
                + ", header="
                + header
                + ")"
            )
            format_label_text = "CSV dataset" if format_name == "csv" else "TSV dataset"
        top_level.append(
            f'''def dataset_files(path, pattern):
    """Return sorted regular files inside one dataset directory matching a relative glob."""
    if not path.is_dir():
        raise ValueError(f"Expected a dataset directory: {{path}}")
    base = path.resolve()
    matched = []
    for item in base.glob(pattern):
        resolved = item.resolve()
        if item.is_file() and resolved.is_relative_to(base):
            relative = resolved.relative_to(base).as_posix()
            matched.append((relative, str(resolved)))
    if not matched:
        raise ValueError("No files match the dataset glob.")
    return [path for _, path in sorted(matched)], [relative for relative, _ in sorted(matched)]


def read_input(connection, path):
    """Read the {format_label_text} directory through DuckDB with the session options."""
    files, relative_paths = dataset_files(path, {python_literal(dataset_glob)})
    partition_columns = []
    for relative in relative_paths:
        for segment in relative.split("/")[:-1]:
            if "=" in segment:
                key = segment.split("=", 1)[0]
                if key and key not in partition_columns:
                    partition_columns.append(key)
{read_dataset}'''
        )
        memory_limit_line = (
            f'        connection.execute("SET memory_limit = '
            f'{python_literal(str(int(dataset_options["memoryLimitMb"])) + "MB")}")\n'
        )
    if dataset_options is None and format_name in {"csv", "tsv"}:
        suffix = f".{format_name}"
        delimiter = source_options.get("delimiter")
        if not isinstance(delimiter, str) or not delimiter:
            delimiter = "\t" if format_name == "tsv" else ","
        quote_char = source_options.get("quoteChar")
        if not isinstance(quote_char, str) or not quote_char:
            quote_char = '"'
        header_value = "True" if source_options.get("hasHeader") is not False else "False"
        read_args = [f"delimiter={python_literal(delimiter)}", f"header={header_value}"]
        if quote_char != '"':
            read_args.append(f"quotechar={python_literal(quote_char)}")
        decimal_separator = source_options.get("decimalSeparator")
        if isinstance(decimal_separator, str) and decimal_separator != ".":
            read_args.append(f"decimal={python_literal(decimal_separator)}")
        skip_rows = source_options.get("skipRows")
        if isinstance(skip_rows, int) and not isinstance(skip_rows, bool) and skip_rows > 0:
            read_args.append(f"skiprows={skip_rows}")
        comment_prefix = source_options.get("commentPrefix")
        if isinstance(comment_prefix, str) and len(comment_prefix) == 1:
            read_args.append(f"comment={python_literal(comment_prefix)}")
        na_values = source_options.get("naValues")
        if isinstance(na_values, list):
            read_args.append(f"na_values={python_literal(na_values)}")
        row_limit = source_options.get("rowLimit")
        read_expr = f"connection.read_csv(str(path), {', '.join(read_args)})"
        if isinstance(row_limit, int) and not isinstance(row_limit, bool) and row_limit > 0:
            read_expr = f"{read_expr}.limit({row_limit})"
        allowed_literal = f'("{suffix}", "{suffix}.gz", "{suffix}.zst")'
        top_level.append(
            f'''def read_input(connection, path):
    """Read the {format_labels[format_name]} input through DuckDB with the session import options."""
    if not path.name.lower().endswith({allowed_literal}):
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return {read_expr}'''
        )
    elif dataset_options is None and format_name == "parquet":
        if has_interval:
            top_level.append(
                '''def read_input(connection, path):
    """Read the Parquet input through DuckDB with duration columns restored."""
    if path.suffix.lower() != ".parquet":
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    relation = connection.read_parquet(str(path))
    replacements = parquet_duration_replacements(connection, str(path))
    return relation.project(f"* REPLACE ({replacements})") if replacements else relation'''
            )
        else:
            top_level.append(
                '''def read_input(connection, path):
    """Read the Parquet input through DuckDB."""
    if path.suffix.lower() != ".parquet":
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return connection.read_parquet(str(path))'''
            )
    elif dataset_options is None and format_name == "jsonl":
        top_level.append(
            '''def read_input(connection, path):
    """Read the JSON Lines input through DuckDB."""
    if not path.name.lower().endswith((".jsonl", ".ndjson", ".jsonl.gz", ".ndjson.gz", ".jsonl.zst", ".ndjson.zst")):
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return connection.read_json(str(path), format="newline_delimited")'''
        )
    elif dataset_options is None and format_name == "json":
        top_level.append(
            '''def read_input(connection, path):
    """Read the JSON array input through DuckDB."""
    if path.suffix.lower() != ".json":
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    raw = path.read_text(encoding="utf-8-sig").strip()
    if raw == "[]":
        return connection.sql("SELECT 1 WHERE FALSE")
    return connection.read_json(str(path), format="array")'''
        )
    elif dataset_options is None:
        raise EngineError("DuckDB runnable scripts do not support Excel input.")

    if has_interval or special_parquet:
        top_level.append(duckdb_parquet_script_helpers_source())

    csv_args: list[str] = []
    if csv_options["delimiter"] != ",":
        csv_args.append(f"sep={python_literal(csv_options['delimiter'])}")
    if csv_options["quoteChar"] != '"':
        csv_args.append(f"quotechar={python_literal(csv_options['quoteChar'])}")
        csv_args.append(f"escapechar={python_literal(csv_options['quoteChar'])}")
    if not csv_options["header"]:
        csv_args.append("header=False")
    csv_arg_text = ", " + ", ".join(csv_args) if csv_args else ""
    if has_interval:
        top_level.append(duckdb_interval_helper_source())
        top_level.append(
            '''def write_csv(relation, path):
    """Write the DuckDB relation as CSV with Open Wrangler export conventions."""
    names = relation.columns
    types = relation.types
    if any(dtype.id == "interval" for dtype in types):
        relation = relation.project(
            ", ".join(
                f"{interval_text(quote_identifier(name))} AS {quote_identifier(name)}"
                if dtype.id == "interval"
                else quote_identifier(name)
                for name, dtype in zip(names, types)
            )
        )
    relation.write_csv(
        str(path),
        use_tmp_file=False,
'''
            + "".join(f"        {arg},\n" for arg in csv_args)
            + "    )"
        )
        csv_branch = "            write_csv(result, output_path)"
    else:
        csv_branch = f"            result.write_csv(str(output_path), use_tmp_file=False{csv_arg_text})"

    if special_parquet:
        top_level.append(
            '''def write_parquet(connection, relation, path):
    """Write the DuckDB relation as Parquet with Open Wrangler export conventions."""
    import duckdb
    release_parts = duckdb.__version__.split(".")
    release = (
        tuple(int(part) for part in release_parts)
        if len(release_parts) == 3 and all(part.isdecimal() for part in release_parts)
        else ()
    )
    utc_timetz_writer = False if release == (1, 5, 4) else True if release >= (1, 5, 5) else None
    names = relation.columns
    types = relation.types
    sql = relation.sql_query()
    expressions = []
    arrow_fields = []
    changed = False
    durations = False
    for name, dtype in zip(names, types):
        quoted = quote_identifier(name)
        arrow_fields.append((name, parquet_arrow_type(dtype)))
        if dtype.id in {"hugeint", "uhugeint"}:
            expressions.append(f"CAST({quoted} AS DECIMAL(38,0)) AS {quoted}")
            arrow_fields[-1] = (name, arrow_decimal(38, 0))
            changed = True
        elif dtype.id == "interval":
            months = (
                f"system.main.datepart('month', {quoted}) != 0 OR "
                f"system.main.datepart('year', {quoted}) != 0"
            )
            expressions.append(
                f"CASE WHEN {months} THEN system.main.error('DuckDB Parquet export cannot preserve this "
                f"temporal value. Convert it explicitly or export CSV.') "
                f"ELSE system.main.epoch_us({quoted}) END AS {quoted}"
            )
            arrow_fields[-1] = (name, arrow_duration("us"))
            changed = True
            durations = True
        elif dtype.id == "time with time zone":
            if utc_timetz_writer is None:
                raise ValueError("DuckDB Parquet TIMETZ export requires a recognized stable DuckDB version.")
            if not utc_timetz_writer:
                expressions.append(
                    f"CASE WHEN datepart('timezone', {quoted}) != 0 THEN timezone('UTC', {quoted}) "
                    f"ELSE {quoted} END AS {quoted}"
                )
                changed = True
            else:
                expressions.append(quoted)
        else:
            condition = parquet_temporal_condition(quoted, dtype, utc_timetz_writer)
            if condition:
                expressions.append(
                    f"CASE WHEN ({condition}) THEN error('DuckDB Parquet export cannot preserve this "
                    f"temporal value. Convert it explicitly or export CSV.') ELSE {quoted} END AS {quoted}"
                )
                changed = True
            else:
                expressions.append(quoted)
    if changed:
        relation = relation.project(", ".join(expressions))
        sql = f"SELECT {', '.join(expressions)} FROM ({sql}) AS ow_export"
    known = [(name, arrow_type) for name, arrow_type in arrow_fields if arrow_type is not None]
    metadata = None
    if durations and len(known) == len(arrow_fields):
        metadata = arrow_schema_metadata(known)
        if release >= (2, 0, 0):
            optional_columns = ", ".join(
                f"CASE WHEN (SELECT FALSE) THEN NULL ELSE {quote_identifier(name)} END AS {quote_identifier(name)}"
                for name in relation.columns
            )
            sql = f"SELECT {optional_columns} FROM ({sql}) AS ow_optional"
    if metadata is not None:
        connection.execute(
            f"COPY ({sql}) TO {sql_literal(str(path))} (FORMAT parquet, USE_TMP_FILE false, "
            f"KV_METADATA {{{sql_literal(ARROW_SCHEMA_KEY.decode('ascii'))}: {sql_literal(metadata)}}})"
        )
    else:
        relation.write_parquet(str(path), use_tmp_file=False)'''
        )
        parquet_branch = "            write_parquet(connection, result, output_path)"
    else:
        parquet_branch = "            result.write_parquet(str(output_path), use_tmp_file=False)"

    clean_lines = (
        "        frame = read_input(connection, input_path)\n        result = clean_data(frame, connection=connection)"
        if needs_connection
        else "        result = clean_data(read_input(connection, input_path))"
    )
    connect_line = (
        '    with duckdb.connect(config={"autoinstall_known_extensions": False, '
        '"autoload_known_extensions": False, "enable_external_file_cache": False, '
        '"preserve_insertion_order": True}) as connection:'
    )
    xlsx_row_line = (
        "            for row in result.fetchall(): sheet.append([json.dumps(v, default=str) "
        "if isinstance(v, (list, dict, tuple)) else v for v in row])"
    )
    top_level.append(
        f'''def run_plan(input_path, output_path):
    """Read the input file, run clean_data, and write the result."""
{connect_line}
        connection.execute("SET TimeZone = 'UTC'")
{memory_limit_line}{clean_lines}
        suffix = output_path.suffix.lower()
        if suffix == ".csv":
{csv_branch}
        elif suffix == ".parquet":
{parquet_branch}
        elif suffix == ".jsonl":
            sql_path = str(output_path).replace("'", "''")
            connection.execute(f"COPY ({{result.sql_query()}}) TO '{{sql_path}}' (FORMAT JSON, ARRAY false)")
        elif suffix == ".xlsx":
            from openpyxl import Workbook
            import json
            workbook = Workbook(write_only=True)
            sheet = workbook.create_sheet("Data")
            sheet.append(result.columns)
{xlsx_row_line}
            workbook.save(str(output_path))
        elif suffix in {{".feather", ".ipc"}}:
            import pyarrow.feather as feather
            feather.write_feather(result.to_arrow_table(), str(output_path))
        else:
            raise ValueError("output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, or .ipc")'''
    )

    imports = [
        "import argparse",
        "from pathlib import Path",
        "import duckdb",
    ]
    if dataset_options is not None:
        imports.insert(1, "import glob")
    if has_interval or special_parquet:
        imports.extend(
            [
                "import base64",
                "import binascii",
                "import os",
                "import struct",
                "from dataclasses import dataclass",
                "from functools import partial",
                "from glob import escape as escape_glob",
            ]
        )
    return assemble_python_script(
        description=f"Run this Open Wrangler cleaning plan on a {format_labels[format_name]} file.",
        imports=imports,
        top_level=top_level,
        clean_code=clean_code,
    )
