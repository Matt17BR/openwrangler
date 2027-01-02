"""Shared helpers for standalone Python scripts that run an Open Wrangler plan."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from .datasets import DatasetError, resolve_dataset_options
from .engines import EngineError
from .local_sources import (
    is_lakehouse_source,
    is_remote_source,
    is_sqlite_table_source,
    normalized_file_extension,
)
from .session_source import is_duckdb_table_source

RUNNABLE_INPUT_SUFFIXES = frozenset(
    {".csv", ".tsv", ".parquet", ".jsonl", ".ndjson", ".json", ".xlsx", ".xls", ".arrow", ".feather"}
)
RUNNABLE_INPUT_FORMATS = {
    ".csv": "csv",
    ".tsv": "tsv",
    ".parquet": "parquet",
    ".jsonl": "jsonl",
    ".ndjson": "jsonl",
    ".json": "json",
    ".xlsx": "excel",
    ".xls": "excel",
    ".arrow": "arrow",
    ".feather": "arrow",
}


def runnable_dataset_options(source: Mapping[str, Any]) -> dict[str, Any] | None:
    """Return normalized options for a directory/glob dataset source, if this is one."""

    options = source.get("importOptions")
    if not isinstance(options, Mapping) or "glob" not in options:
        return None
    try:
        resolved = resolve_dataset_options(options)
    except DatasetError as error:
        raise EngineError(str(error)) from error
    return {
        "glob": resolved.glob,
        "format": resolved.format,
        "hivePartitioning": resolved.hive_partitioning,
        "streaming": resolved.streaming,
        "memoryLimitMb": resolved.memory_limit_mb,
    }


def validate_runnable_script_source(source: Mapping[str, Any]) -> str:
    """Return the source path for one file session eligible for runnable export."""

    if source.get("kind") != "file":
        raise EngineError(
            "Runnable scripts require a file source. Notebook, document, and live variable sessions "
            "cannot be exported as standalone scripts."
        )
    if is_duckdb_table_source(source):
        raise EngineError(
            "Runnable scripts do not support DuckDB database tables. "
            "Open a CSV, TSV, Parquet, JSON Lines, Excel, or Arrow IPC file."
        )
    if is_sqlite_table_source(source):
        raise EngineError("Runnable scripts do not support SQLite tables.")
    if is_remote_source(source):
        raise EngineError("Runnable scripts do not support remote URL sources.")
    if is_lakehouse_source(source):
        raise EngineError("Runnable scripts do not support local Delta Lake or Apache Iceberg tables.")
    path = source.get("path")
    if not isinstance(path, str) or not path:
        raise EngineError("Runnable scripts require a file source with a path.")
    dataset = runnable_dataset_options(source)
    if dataset is not None:
        return path
    suffix, _ = normalized_file_extension(path)
    if suffix not in RUNNABLE_INPUT_SUFFIXES:
        raise EngineError(
            f"Runnable scripts do not support {suffix or 'pathless'} file inputs. "
            "Supported inputs are CSV, TSV, Parquet, JSON, JSON Lines, Excel, and Arrow IPC files."
        )
    return path


def runnable_source_format(source: Mapping[str, Any]) -> str:
    """Return the canonical input format for one validated runnable source."""

    dataset = runnable_dataset_options(source)
    if dataset is not None:
        return str(dataset["format"])
    suffix, _ = normalized_file_extension(validate_runnable_script_source(source))
    return RUNNABLE_INPUT_FORMATS[suffix]


def runnable_source_options(source: Mapping[str, Any]) -> dict[str, Any]:
    """Copy the source import options that standalone readers honor."""

    options = source.get("importOptions")
    if not isinstance(options, Mapping):
        return {}
    copied: dict[str, Any] = {}
    for key, value in options.items():
        if isinstance(value, (str, bool, int)):
            copied[str(key)] = value
        elif isinstance(value, list) and all(isinstance(item, str) for item in value):
            copied[str(key)] = list(value)
    return copied


def python_literal(value: Any) -> str:
    """Render one plain configuration value as readable Python source."""

    if value is None:
        return "None"
    if isinstance(value, bool):
        return "True" if value else "False"
    if isinstance(value, int):
        return repr(value)
    if isinstance(value, float):
        return repr(value)
    if isinstance(value, str):
        return repr(value)
    if isinstance(value, Mapping):
        items = [f"{python_literal(str(key))}: {python_literal(item)}" for key, item in value.items()]
        return "{" + ", ".join(items) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(python_literal(item) for item in value) + "]"
    raise EngineError("Runnable script options must contain plain text, Boolean, or integer values.")


def default_runnable_csv_options(backend: str, source: Mapping[str, Any]) -> dict[str, Any]:
    """Match the host's default CSV export settings for the selected backend."""

    options = runnable_source_options(source)
    unicode_delimiter = backend == "pandas"
    unicode_quote = backend == "pandas"
    source_path = str(source.get("path") or "")
    source_format = runnable_source_format(source)
    fallback_delimiter = "\t" if source_format == "tsv" or Path(source_path).suffix.lower() == ".tsv" else ","
    delimiter = (
        _valid_export_character(
            options.get("delimiter"),
            unicode=unicode_delimiter,
        )
        or fallback_delimiter
    )
    quote_char = _valid_export_character(options.get("quoteChar"), unicode=unicode_quote) or '"'
    if delimiter == quote_char:
        quote_char = "'" if quote_char == '"' else '"'
    encoding = "utf-8"
    if backend == "pandas":
        configured = options.get("encoding")
        if (
            isinstance(configured, str)
            and configured.strip()
            and len(configured) <= 64
            and configured.lower().replace("_", "-") != "utf8-lossy"
        ):
            encoding = configured
    has_header = options.get("hasHeader")
    return {
        "delimiter": delimiter,
        "quoteChar": quote_char,
        "encoding": encoding,
        "header": has_header if isinstance(has_header, bool) else True,
    }


def _valid_export_character(value: Any, *, unicode: bool) -> str | None:
    if not isinstance(value, str) or len(value) != 1 or value in {"\0", "\r", "\n"}:
        return None
    if not unicode and len(value.encode("utf-8")) != 1:
        return None
    return value


def assemble_python_script(
    *,
    description: str,
    imports: Sequence[str],
    top_level: Sequence[str],
    clean_code: str,
) -> str:
    """Compose the module docstring, imports, helpers, cleaning function, and CLI."""

    sections: list[str] = [f'"""{description}"""', "from __future__ import annotations"]
    if imports:
        sections[1] = sections[1] + "\n\n" + "\n".join(imports)
    cleaned = clean_code.rstrip("\n")
    if cleaned:
        sections.append(cleaned)
    for block in top_level:
        stripped = block.strip("\n")
        if stripped:
            sections.append(stripped)
    sections.append(_MAIN_FUNCTION)
    sections.append('if __name__ == "__main__":\n    raise SystemExit(main())')
    return "\n\n".join(sections) + "\n"


_MAIN_FUNCTION = '''def main(argv=None):
    """Run the exported cleaning plan from input_path to output_path."""
    parser = argparse.ArgumentParser(description="Run an Open Wrangler cleaning plan on a file.")
    parser.add_argument("input_path", type=Path, help="Input data file")
    parser.add_argument("output_path", type=Path, help="Output .csv, .parquet, .jsonl, .xlsx, .feather, or .ipc file")
    args = parser.parse_args(argv)
    input_path, output_path = (path.expanduser().resolve() for path in (args.input_path, args.output_path))
    if input_path == output_path: parser.error("output_path must differ from input_path")
    try:
        run_plan(input_path, output_path)
    except Exception as error:
        parser.exit(1, f"Error: {error}\\n")'''
