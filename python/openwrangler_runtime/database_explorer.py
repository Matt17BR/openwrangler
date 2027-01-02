"""Bounded schema, table, view, and row-count discovery for local databases."""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path
from typing import Any

from .duckdb_tables import (
    DATABASE_OBJECT_KINDS,
    MAX_DATABASE_DISCOVERY_BYTES,
    MAX_DATABASE_NAME_BYTES,
    MAX_DATABASE_TABLES,
    validate_database_name,
)
from .local_sources import SQLITE_EXTENSIONS

MAX_ROW_COUNT_TABLES = 512


def _encode_objects(rows: list[tuple[Any, ...]]) -> list[dict[str, Any]]:
    if len(rows) > MAX_DATABASE_TABLES:
        raise ValueError("The database contains too many tables and views to list.")
    objects: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    total_bytes = 0
    for row in rows:
        if len(row) != 3 or row[2] not in DATABASE_OBJECT_KINDS:
            raise ValueError("The database returned invalid table metadata.")
        schema, name = (validate_database_name(value) for value in row[:2])
        total_bytes += len(schema.encode("utf-8")) + len(name.encode("utf-8"))
        if total_bytes > MAX_DATABASE_NAME_BYTES:
            raise ValueError("The database returned too much table-name data.")
        if (schema, name) in seen:
            raise ValueError("The database returned duplicate table names.")
        seen.add((schema, name))
        objects.append({"schema": schema, "name": name, "kind": row[2], "rowCount": None})
    return objects


def _attach_row_counts(objects: list[dict[str, Any]], count: Any) -> None:
    counted = 0
    for item in objects:
        if item["kind"] != "table" or counted >= MAX_ROW_COUNT_TABLES:
            continue
        counted += 1
        try:
            value = count(item)
        except Exception:
            continue
        if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            item["rowCount"] = value


def list_database_objects(source: str | Path, backend: str, *, include_row_counts: bool = True) -> list[dict[str, Any]]:
    path = Path(source).expanduser().absolute()
    if backend == "duckdb":
        from .engines.duckdb_engine import DuckDBEngine

        lister = DuckDBEngine()
        try:
            names = lister.list_database_tables(str(path))
        finally:
            lister.close()
        objects = _encode_objects([(item["schema"], item["name"], item["kind"]) for item in names])
        if not objects or not include_row_counts:
            return objects
        counter = DuckDBEngine()
        try:
            counter._open_database(str(path), allow_spill=False)
            with counter._tracked_connection() as connection:
                assert connection is not None

                def count_duckdb(item: dict[str, Any]) -> int:
                    schema = '"' + item["schema"].replace('"', '""') + '"'
                    table = '"' + item["name"].replace('"', '""') + '"'
                    row = connection.execute(f"SELECT system.main.count(*) FROM {schema}.{table}").fetchone()
                    return int(row[0])

                _attach_row_counts(objects, count_duckdb)
            return objects
        finally:
            counter.close()
    if backend == "sqlite":
        if path.suffix.lower() not in SQLITE_EXTENSIONS:
            raise ValueError("SQLite database discovery requires a .sqlite or .db file.")
        if not path.is_file():
            raise ValueError(f"SQLite database file is not available: {path.name}")
        connection: sqlite3.Connection | None = None
        try:
            sqlite_uri = path.as_uri()
            if sqlite_uri.startswith("file://") and not sqlite_uri.startswith("file:///"):
                sqlite_uri = "file:////" + sqlite_uri[len("file://") :]
            connection = sqlite3.connect(f"{sqlite_uri}?mode=ro", uri=True)
            connection.execute("PRAGMA query_only = ON")
            rows = connection.execute(
                "SELECT 'main', name, CASE type WHEN 'view' THEN 'view' ELSE 'table' END "
                "FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' "
                f"ORDER BY name LIMIT {MAX_DATABASE_TABLES + 1}"
            ).fetchall()
            objects = _encode_objects(rows)
            if not include_row_counts:
                return objects
            assert connection is not None

            def count_sqlite(item: dict[str, Any]) -> int:
                quoted = '"' + item["name"].replace('"', '""') + '"'
                row = connection.execute(f"SELECT COUNT(*) FROM {quoted}").fetchone()
                return int(row[0])

            _attach_row_counts(objects, count_sqlite)
            return objects
        except sqlite3.Error as error:
            raise ValueError(f"SQLite could not browse the database: {error}") from error
        finally:
            if connection is not None:
                connection.close()
    raise ValueError("Database explorer supports only duckdb and sqlite sources.")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", required=True, choices=["duckdb", "sqlite"])
    parser.add_argument("--source", required=True)
    parser.add_argument("--no-row-counts", action="store_true")
    arguments = parser.parse_args()
    try:
        objects = list_database_objects(
            arguments.source, arguments.backend, include_row_counts=not arguments.no_row_counts
        )
        encoded = json.dumps(objects, ensure_ascii=False, separators=(",", ":"))
        if len(encoded.encode("utf-8")) + 1 > MAX_DATABASE_DISCOVERY_BYTES:
            raise ValueError("The database table list is too large to return.")
    except Exception as error:
        print(str(error)[:2_048], file=sys.stderr)
        raise SystemExit(1) from None
    print(encoded)


if __name__ == "__main__":
    main()
