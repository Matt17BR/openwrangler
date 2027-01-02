from __future__ import annotations

from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from ._pandas_parquet_helpers import (
    _PANDAS_CSV_DURATION_HELPERS,
    _pandas_parquet_read_helpers_source,
    _pandas_parquet_read_needs_helpers,
    _pandas_parquet_write_helpers_source,
)


def compile_pandas_runnable_script(
    clean_code: str,
    *,
    source: Mapping[str, Any],
    row_axis_policy: str | None = None,
    result_schema: Sequence[Mapping[str, Any]] | None = None,
) -> str:
    from ..runnable_script import (
        assemble_python_script,
        default_runnable_csv_options,
        python_literal,
        runnable_source_format,
        runnable_source_options,
        validate_runnable_script_source,
    )

    format_name = runnable_source_format(source)
    source_options = runnable_source_options(source)
    csv_options = default_runnable_csv_options("pandas", source)
    preserve_index = row_axis_policy == "preserve"
    columns = list(result_schema or [])
    has_duration = any(str(column.get("type")) == "duration" for column in columns)
    needs_parquet_writer_helpers = any(
        str(column.get("type")) == "integer" and str(column.get("rawType")) == "object" for column in columns
    )
    format_labels = {
        "csv": "CSV",
        "tsv": "TSV",
        "parquet": "Parquet",
        "jsonl": "JSON Lines",
        "json": "JSON",
        "excel": "Excel",
        "arrow": "Arrow IPC",
    }
    imports = [
        "import argparse",
        "from pathlib import Path",
        "import pandas as pd",
    ]
    if has_duration or "np." in clean_code:
        imports.insert(1, "import numpy as np")
    if has_duration:
        imports.insert(1, "from datetime import timedelta")

    top_level: list[str] = []
    if format_name in {"csv", "tsv"}:
        suffix = f".{format_name}"
        delimiter = source_options.get("delimiter")
        if not isinstance(delimiter, str) or not delimiter:
            delimiter = "\t" if format_name == "tsv" else ","
        quote_char = source_options.get("quoteChar")
        if not isinstance(quote_char, str) or not quote_char:
            quote_char = '"'
        read_args: list[str] = []
        if delimiter != ",":
            read_args.append(f"sep={python_literal(delimiter)}")
        requested_encoding = str(source_options.get("encoding") or "utf-8")
        lossy = requested_encoding.lower() == "utf8-lossy"
        if lossy:
            read_args.extend(['encoding="utf-8"', 'encoding_errors="replace"'])
        elif requested_encoding.lower().replace("_", "-") not in {"utf-8", "utf8"}:
            read_args.append(f"encoding={python_literal(requested_encoding)}")
        if quote_char != '"':
            read_args.append(f"quotechar={python_literal(quote_char)}")
        if source_options.get("hasHeader") is False:
            read_args.append("header=None")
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
            read_args.append("keep_default_na=False")
        row_limit = source_options.get("rowLimit")
        if isinstance(row_limit, int) and not isinstance(row_limit, bool) and row_limit > 0:
            read_args.append(f"nrows={row_limit}")
        if any(
            isinstance(value, str) and len(value.encode("utf-8")) > 1
            for value in (delimiter, quote_char, comment_prefix)
        ):
            read_args.append('engine="python"')
        read_call = f"pd.read_csv(path{', ' + ', '.join(read_args) if read_args else ''})"
        allowed_literal = f'("{suffix}", "{suffix}.gz", "{suffix}.zst")'
        top_level.append(
            f'''def read_input(path):
    """Read the {format_labels[format_name]} input with the options used by the Open Wrangler session."""
    if not path.name.lower().endswith({allowed_literal}):
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    try:
        return {read_call}
    except pd.errors.EmptyDataError:
        return pd.DataFrame()'''
        )
    elif format_name == "parquet":
        needs_read_helpers = _pandas_parquet_read_needs_helpers(str(validate_runnable_script_source(source)))
        reader = "read_parquet_input(path)" if needs_read_helpers else "pd.read_parquet(path)"
        top_level.append(
            f'''def read_input(path):
    """Read the Parquet input with the options used by the Open Wrangler session."""
    if path.suffix.lower() != ".parquet":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return {reader}'''
        )
        if needs_read_helpers:
            top_level.append(_pandas_parquet_read_helpers_source())
    elif format_name == "jsonl":
        top_level.append(
            '''def read_input(path):
    """Read the JSON Lines input with the options used by the Open Wrangler session."""
    if not path.name.lower().endswith((".jsonl", ".ndjson", ".jsonl.gz", ".ndjson.gz", ".jsonl.zst", ".ndjson.zst")):
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pd.read_json(path, lines=True)'''
        )
    elif format_name == "json":
        top_level.append(
            '''def read_input(path):
    """Read the JSON array input with the options used by the Open Wrangler session."""
    if path.suffix.lower() != ".json":
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pd.read_json(path, orient="records")'''
        )
    elif format_name == "arrow":
        top_level.append(
            '''def read_input(path):
    """Read the Arrow IPC input with the options used by the Open Wrangler session."""
    if path.suffix.lower() not in {".arrow", ".feather"}:
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return pd.read_feather(path)'''
        )
    else:
        suffix = Path(str(source.get("path") or "")).suffix.lower()
        sheet = source_options["sheetName"] if "sheetName" in source_options else source_options.get("sheetIndex", 0)
        engine = "openpyxl" if suffix == ".xlsx" else "xlrd"
        top_level.append(
            f'''def read_input(path):
    """Read the Excel input with the options used by the Open Wrangler session."""
    if path.suffix.lower() != "{suffix}":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return pd.read_excel(path, sheet_name={python_literal(sheet)}, engine="{engine}")'''
        )

    if has_duration:
        top_level.append(_PANDAS_CSV_DURATION_HELPERS)

    write_args: list[str] = []
    if not preserve_index:
        write_args.append("index=False")
    if csv_options["delimiter"] != ",":
        write_args.append(f"sep={python_literal(csv_options['delimiter'])}")
    if csv_options["quoteChar"] != '"':
        write_args.append(f"quotechar={python_literal(csv_options['quoteChar'])}")
    encoding = str(csv_options["encoding"])
    if encoding.lower().replace("_", "-") not in {"utf-8", "utf8"}:
        write_args.append(f"encoding={python_literal(encoding)}")
    if not csv_options["header"]:
        write_args.append("header=False")
    csv_arg_text = ", " + ", ".join(write_args) if write_args else ""
    if has_duration:
        csv_branch = (
            f"        frame = prepare_csv_frame(df, {python_literal(preserve_index)})\n"
            f"        frame.to_csv(path{csv_arg_text})"
        )
    else:
        csv_branch = f"        df.to_csv(path{csv_arg_text})"
    reset_index = "df.reset_index()" if preserve_index else "df.reset_index(drop=True)"
    jsonl_frame = "df.reset_index()" if preserve_index else "df"
    if needs_parquet_writer_helpers:
        parquet_branch = (
            f"        frame = prepare_parquet_frame(df, {python_literal(preserve_index)})\n"
            f"        frame.to_parquet(path" + ("" if preserve_index else ", index=False") + ")"
        )
    else:
        parquet_branch = "        df.to_parquet(path" + ("" if preserve_index else ", index=False") + ")"
    top_level.append(
        f'''def write_output(df, path):
    """Write the cleaned dataframe in the format selected by the output extension."""
    suffix = path.suffix.lower()
    if suffix == ".csv":
{csv_branch}
    elif suffix == ".parquet":
{parquet_branch}
    elif suffix == ".jsonl":
        {jsonl_frame}.to_json(path, orient="records", lines=True, date_format="iso", force_ascii=False)
    elif suffix == ".xlsx":
        df.to_excel(path, index={python_literal(preserve_index)}, engine="openpyxl")
    elif suffix in {{".feather", ".ipc"}}:
        {reset_index}.to_feather(path)
    else:
        raise ValueError("output_path must end in .csv, .parquet, .jsonl, .xlsx, .feather, or .ipc")


def run_plan(input_path, output_path):
    """Read the input file, run clean_data, and write the result."""
    result = clean_data(read_input(input_path))
    write_output(result, output_path)'''
    )
    if needs_parquet_writer_helpers:
        top_level.append(_pandas_parquet_write_helpers_source())

    return assemble_python_script(
        description=f"Run this Open Wrangler cleaning plan on a {format_labels[format_name]} file.",
        imports=imports,
        top_level=top_level,
        clean_code=clean_code,
    )
