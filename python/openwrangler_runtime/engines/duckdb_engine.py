from __future__ import annotations

import os
import re
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from decimal import Decimal
from functools import cache
from glob import escape as escape_glob
from math import copysign, frexp, inf, isfinite, isinf, isnan, ldexp, nextafter
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import RLock
from typing import Any, BinaryIO
from uuid import uuid4
from weakref import WeakSet

from ..custom_code_output import append_custom_code_output, capture_custom_code_output, custom_code_error_message
from ..custom_code_scope import (
    execute_custom_code,
)
from ..datasets import DatasetError, hive_partition_names, is_dataset_source, resolve_dataset, resolve_dataset_options
from ..duckdb_tables import (
    MAX_DATABASE_NAME_CHARACTERS,
    MAX_DATABASE_TABLES,
    validate_database_name,
    validated_database_tables,
)
from ..export_target import ExportWriterPath
from ..expression_ir import expression_node_type
from ..live_page_payload import LIVE_PAGE_TEXT_CHARACTER_LIMIT
from ..local_sources import (
    LocalSourceError,
    lakehouse_format,
    redact_remote_text,
    remote_source_options,
    resolve_lakehouse,
    validate_sqlite_table_name,
)
from ..lookup import check_lookup_columns, lookup_duplicate_message
from ..operations import formula_scalar_value, formula_terms
from ..parquet_durations import (
    ARROW_BINARY,
    ARROW_BOOL,
    ARROW_DATE,
    ARROW_SCHEMA_KEY,
    ARROW_UTF8,
    MAX_ARROW_SCHEMA_BYTES,
    ArrowType,
    arrow_decimal,
    arrow_duration,
    arrow_duration_units,
    arrow_float,
    arrow_integer,
    arrow_list,
    arrow_schema_metadata,
    arrow_struct,
    arrow_time,
    arrow_timestamp,
)
from ..pivot_longer import (
    PivotLongerContractError,
    checked_pivot_longer_row_count,
    portable_pivot_longer_name_key,
)
from ..pivot_wider import pivot_wider_key_value, portable_pivot_wider_name_key
from ..portable_regex import (
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
    portable_regex_contract,
)
from ..progress import active_request_id, check_request_cancelled, report_progress
from ..sql_query import SqlQueryError, compose_duckdb_query, validate_read_only_sql_query
from ..trusted_pickle_to_parquet import SourceFingerprint, _confirmed_source_path_fingerprint
from ._duckdb_binning_helpers import bin_column_expression as _duckdb_bin_column_expression
from ._duckdb_datetime_helpers import (
    _duckdb_convert_timezone_expression,
    _duckdb_date_add_expression,
    _duckdb_date_diff_expression,
    _duckdb_datetime_part_expression,
    _duckdb_truncate_datetime_expression,
)
from ._duckdb_window_helpers import window_function_query as _duckdb_window_function_query
from .base import (
    DEFAULT_STRIP_CHARACTERS,
    INTERNAL_ROW_ID_PREFIX,
    VIEW_COMPARABLE_TYPES,
    DataFrameEngine,
    EngineCapabilities,
    EngineError,
    ExportOptions,
    FindQuery,
    PageColumnProjection,
    SessionDataShape,
    SummaryColumnProjection,
    _open_wrangler_replace_pattern,
    bound_column_name,
    categorical_visualization,
    coerce_typed_view_value,
    counted_value,
    datetime_visualization,
    decimal_at_scale,
    decode_fill_replacement,
    ensure_encoded_result_fits,
    ensure_output_columns_available,
    exact_decimal_median,
    exact_integer_median,
    is_internal_row_id_label,
    narrow_float_cell,
    normalize_cell,
    normalize_page_projection,
    normalize_summary_projection,
    normalized_numeric_sum,
    numeric_histogram_bin_count,
    numeric_histogram_edges,
    numeric_visualization_from_bin_counts,
    require_datetime_fill_awareness,
    selected_bound_columns,
    typed_cell_selection_value,
    validate_view_predicate_operator,
)

_ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz"
_ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
_ASCII_TO_LOWER = str.maketrans(_ASCII_UPPER, _ASCII_LOWER)
_DUCKDB_EXPRESSION_TRIM_CHARACTERS = " \t\n\r\v\f"
_PORTABLE_INTEGER_MAX = 10**38 - 1
_PORTABLE_INTEGER_MIN = -_PORTABLE_INTEGER_MAX
_DUCKDB_DECIMAL_TYPE = re.compile(r"^DECIMAL\((\d+),\s*(\d+)\)$", re.IGNORECASE)
_STRUCTURAL_TRANSFORM_KINDS = frozenset({"renameColumn", "selectColumns", "dropColumns"})
# Steps that keep each remaining row's private ID and relative order, so rows read in row-ID order stay in it.
# Filter Rows may also sort, so its filter model decides.
_ROW_ORDER_KINDS = frozenset(
    {
        "byExample",
        "binColumn",
        "capitalizeText",
        "castColumn",
        "ceilNumber",
        "cloneColumn",
        "conditionalColumn",
        "denseRank",
        "dropColumns",
        "dropDuplicates",
        "dropMissingRows",
        "expression",
        "extractRegexGroup",
        "extractStructFields",
        "fillMissingValues",
        "findReplace",
        "floorNumber",
        "formatDatetime",
        "extractDatetimePart",
        "truncateDatetime",
        "dateDiff",
        "dateAdd",
        "convertTimezone",
        "formula",
        "lookupColumns",
        "lowerText",
        "markDuplicates",
        "minMaxScale",
        "multiLabelBinarize",
        "oneHotEncode",
        "renameColumn",
        "replaceMatches",
        "roundNumber",
        "selectColumns",
        "sliceRows",
        "splitText",
        "splitTextColumns",
        "stripText",
        "textLength",
        "combineColumns",
        "upperText",
        "windowFunction",
    }
)
_VIEW_SNAPSHOT = '"open_wrangler_view_snapshot"'
# DuckDB's top-N sort serves sorted pages that end within this many rows faster than numbering the whole view.
_DIRECT_SORTED_PAGE_ROWS = 10_000


@dataclass
class _DuckDBDatabaseReservation:
    path: str
    fingerprint: SourceFingerprint
    temporary: TemporaryDirectory[str]
    users: int = 1


_database_reservations: dict[str, _DuckDBDatabaseReservation] = {}
_database_reservations_lock = RLock()


def _reserve_database(path: str) -> _DuckDBDatabaseReservation:
    # SessionSource supplies the resolved path. Count pending native connects as
    # users so another engine cannot remove their configured spill directory.
    with _database_reservations_lock:
        fingerprint = _confirmed_source_path_fingerprint(Path(path))
        reservation = _database_reservations.get(path)
        if reservation is not None:
            if fingerprint != reservation.fingerprint:
                raise EngineError(
                    "The DuckDB database changed while table viewers remain open. "
                    "Close the existing table viewers, then reopen the database."
                )
            reservation.users += 1
            return reservation
        reservation = _DuckDBDatabaseReservation(path, fingerprint, TemporaryDirectory(prefix="open-wrangler-duckdb-"))
        _database_reservations[path] = reservation
        return reservation


def _release_database(reservation: _DuckDBDatabaseReservation) -> None:
    with _database_reservations_lock:
        reservation.users -= 1
        if reservation.users:
            return
        del _database_reservations[reservation.path]
    # A new reservation may now own a different directory for this path.
    reservation.temporary.cleanup()


def _literal_file_path(path: str) -> str:
    if os.name == "nt":
        if any(character in Path(path).anchor for character in "*?["):
            raise EngineError("DuckDB cannot read a Windows drive or share containing glob characters.")
        return escape_glob(path)
    if "\\" in path and any(character in path for character in "*?["):
        raise EngineError("DuckDB cannot read a Unix path containing both backslashes and glob characters.")
    if path.startswith("/"):
        # DuckDB takes the first absolute component literally and only globs its tail.
        end = path.find("/", len(path) - len(path.lstrip("/")))
        if end < 0:
            return path
        return path[:end] + escape_glob(path[end:])
    return escape_glob(path)


def _duckdb_cast_target(dtype: str) -> str:
    return {
        "string": "VARCHAR",
        "integer": "BIGINT",
        "float": "DOUBLE",
        "boolean": "BOOLEAN",
        "date": "DATE",
        "datetime": "TIMESTAMP",
    }[dtype]


@dataclass(eq=False)
class _DuckDBCheckpoint:
    temporary: TemporaryDirectory[str]
    alias: str
    ordinal: str
    # Stored fill results join the input plan's rows, so reads also attach its checkpoint.
    parent: _DuckDBCheckpoint | None = None
    closed: bool = False

    @property
    def path(self) -> str:
        return str(Path(self.temporary.name) / "rows.duckdb")

    def attach(self, connection: Any) -> None:
        if self.closed:
            raise EngineError("The captured DuckDB result is closed.")
        if self.parent is not None:
            self.parent.attach(connection)
        connection.execute(f"ATTACH {_sql_literal(self.path)} AS {_quote_ident(self.alias)} (READ_ONLY, TYPE DUCKDB)")

    def close(self) -> None:
        if not self.closed:
            self.temporary.cleanup()
            self.closed = True


@cache
def _duckdb_runtime_errors() -> tuple[type[Exception], ...]:
    import duckdb

    return (duckdb.Error, OSError, ValueError, RuntimeError)


@dataclass(frozen=True, slots=True)
class DuckDBSqlPlan:
    """Connection-free metadata for a replayable native DuckDB relation."""

    sql: str
    column_names: tuple[str, ...]
    type_names: tuple[str, ...]
    checkpoint: _DuckDBCheckpoint | None = None
    ordinal_sql: str | None = None
    ordinal: str | None = None
    unordered_sql: str | None = None
    # Rows are read in ascending private row-ID order, so the ID is a stable sort tie-break.
    row_id_order: bool = False
    unordered_row_id_order: bool = False
    # Over ``unordered_sql``, numbers each private row ID by its zero-based position in this sorted view.
    sorted_order_sql: str | None = None
    # A committed step's rows without its final sort, for reads that depend on neither row order nor its ties.
    unordered_rows_sql: str | None = None
    # ``ordinal_sql`` without its final sort.
    unordered_ordinal_sql: str | None = None

    @property
    def columns(self) -> list[str]:
        return list(self.column_names)

    @property
    def types(self) -> list[str]:
        return list(self.type_names)

    def sql_query(self) -> str:
        return self.sql


class _DuckDBNotebookRelationOwner:
    """Retain a native notebook relation without closing its caller connection.

    ``DuckDBPyRelation.sql_query()`` is not a portable serialization: a query
    can refer to tables, views, or registered objects that exist only in the
    relation's originating connection. Bounded captures retain the existing
    ``relation.query`` path; retained full results use their explicit connection.
    Closing an Open Wrangler session only releases our strong reference; it
    never closes or otherwise mutates the user's relation.
    """

    def __init__(self, relation: Any, connection: Any | None = None) -> None:
        self.alias = f"__open_wrangler_notebook_source_{uuid4().hex}"
        self._relation: Any | None = relation
        self._closed = False
        self.connection = connection

    @contextmanager
    def terminal(self) -> Iterator[_DuckDBNotebookTerminal]:
        # Jupyter serializes code execution, but runtime profile/read paths can
        # still overlap in direct tests. DuckDB relations retain their owning
        # connection, so serialize only live-notebook relation access. File
        # sessions continue to use independent short-lived connections.
        with _DUCKDB_NOTEBOOK_RELATION_LOCK:
            if self._closed or self._relation is None:
                raise EngineError("The live DuckDB notebook relation is closed.")
            if self.connection is not None:
                with _registered_native_relation(self.connection, self._relation, alias=self.alias):
                    yield self.connection
                return
            terminal = _DuckDBNotebookTerminal(self._relation, self.alias)
            try:
                yield terminal
            except BaseException:
                with suppress(BaseException):
                    terminal.close()
                raise
            else:
                terminal.close()

    def describe(self, sql: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
        with self.terminal() as terminal:
            relation = terminal.sql(sql)
            try:
                return (
                    tuple(str(column) for column in relation.columns),
                    tuple(str(column_type) for column_type in relation.types),
                )
            finally:
                relation = None

    def close(self) -> None:
        with _DUCKDB_NOTEBOOK_RELATION_LOCK:
            if self._closed:
                return
            self._closed = True
            # The relation belongs to the notebook. Dropping our reference is
            # deterministic cleanup; calling DuckDBPyRelation.close() here
            # would close a user-owned object and can execute a lazy relation.
            self._relation = None
            self.connection = None

    @property
    def closed(self) -> bool:
        return self._closed


class _DuckDBNotebookTerminal:
    def __init__(self, relation: Any, alias: str) -> None:
        self._relation: Any | None = relation
        self._alias = alias
        self._metadata: Any | None = None
        self._view_oid: int | None = None

    def execute(self, sql: str) -> Any:
        relation = self._relation
        if relation is None:
            raise EngineError("The live DuckDB notebook terminal is closed.")
        if self._metadata is None:
            existing = self._catalog_scalar(
                "SELECT system.main.count(*) FROM ("
                "SELECT table_name AS name FROM system.main.duckdb_tables() UNION ALL "
                "SELECT view_name AS name FROM system.main.duckdb_views()) "
                f"WHERE system.main.lower(name) = {_sql_literal(self._alias.lower())}"
            )
            if existing:
                raise EngineError("The live DuckDB notebook query alias already exists.")
            # This constant relation retains only the exact connection. It can
            # inspect and remove our view even if the source disappears later.
            self._metadata = relation.query(self._alias, "SELECT 0 AS owner_metadata")
            self._view_oid = self._current_view_oid()
        elif self._current_view_oid() != self._view_oid:
            raise EngineError("The live DuckDB notebook query view is no longer owned by this request.")
        try:
            result = relation.query(self._alias, sql)
        except BaseException:
            # query can register the view before a later binding failure.
            if self._view_oid is not None:
                with suppress(BaseException):
                    self._view_oid = self._current_view_oid()
            raise
        # Each query replaces the view on DuckDB 1.5 and 2.0. Observe its new identity
        # before source execution, which could itself change the caller's catalog.
        if self._view_oid is not None:
            self._view_oid = self._current_view_oid()
        return result

    def sql(self, sql: str) -> Any:
        return self.execute(sql)

    def _catalog_scalar(self, query: str) -> Any:
        relation = self._metadata if self._metadata is not None else self._relation
        if relation is None:
            raise EngineError("The live DuckDB notebook terminal is closed.")
        row = _relation_first_row(relation.limit(0).aggregate(f"system.main.count(*), ({query})"))
        return None if row is None else row[1]

    def _current_view_oid(self) -> int | None:
        return self._catalog_scalar(
            "SELECT view_oid FROM system.main.duckdb_views() "
            "WHERE database_name = 'temp' AND schema_name = 'main' AND temporary "
            f"AND system.main.lower(view_name) = {_sql_literal(self._alias.lower())}"
        )

    def close(self) -> None:
        try:
            if self._metadata is not None and self._view_oid is not None and self._current_view_oid() == self._view_oid:
                # Keep observed caller replacements. The existing notebook lock
                # serializes our requests, not arbitrary concurrent caller DDL.
                self._metadata.query(self._alias, f"DROP VIEW temp.main.{_quote_ident(self._alias)}")
        finally:
            self._metadata = None
            self._relation = None
            self._view_oid = None


@dataclass(frozen=True, slots=True)
class DuckDBNotebookPlan:
    """A query plan rooted in the exact live DuckDB notebook relation."""

    owner: _DuckDBNotebookRelationOwner
    sql: str
    column_names: tuple[str, ...]
    type_names: tuple[str, ...]
    unordered_sql: str | None = None

    @property
    def columns(self) -> list[str]:
        return list(self.column_names)

    @property
    def types(self) -> list[str]:
        return list(self.type_names)

    def sql_query(self) -> str:
        return self.sql


_DUCKDB_NOTEBOOK_RELATION_LOCK = RLock()


class DuckDBEngine(DataFrameEngine):
    """Native, lazy DuckDB SQL-plan adapter.

    File frames retain immutable SQL, schema and optional native checkpoint ownership. Native
    DuckDBPyRelation objects exist inside one bounded connection scope and are
    released before that connection closes. Every terminal read replays the
    self-contained SQL on a fresh connection for delimited and columnar files.
    Database tables instead retain one private read-only connection and
    serialize each complete native query and fetch scope. A selected view is
    materialized once into that connection's temporary catalog.
    """

    name = "duckdb"
    runtime_modules = ("duckdb",)
    capabilities = EngineCapabilities(
        source_kinds=frozenset({"file", "notebookVariable", "notebookOutput"}),
        supports_editing=True,
        lazy_file_extensions=frozenset({".csv", ".tsv", ".parquet", ".jsonl", ".ndjson"}),
        export_formats=frozenset({"csv", "parquet", "jsonl", "xlsx", "feather"}),
        supports_shutdown_interrupt=True,
        supports_request_cancellation=True,
        supports_find=True,
    )

    def __init__(self) -> None:
        self._active_connections: set[Any] = set()
        self._request_connections: dict[str, set[Any]] = {}
        self._dataset_memory_limit_mb: int | None = None
        self._dataset_spill_directory: TemporaryDirectory[str] | None = None
        self._lifecycle_lock = RLock()
        self._closed = False
        self._empty_source_frame: DuckDBSqlPlan | None = None
        self._notebook_relation_owners: list[_DuckDBNotebookRelationOwner] = []
        self._database_query_lock = RLock()
        self._database_connection: Any | None = None
        self._database_reservation: _DuckDBDatabaseReservation | None = None
        self._checkpoints: WeakSet[_DuckDBCheckpoint] = WeakSet()
        self._sorted_order: tuple[DuckDBSqlPlan, _DuckDBCheckpoint] | None = None
        self._sorted_order_lock = RLock()
        self._lookup_copies: TemporaryDirectory[str] | None = None
        self._required_extensions: dict[str, str] = {}
        self._remote_url: str | None = None
        self._remote_timeout_seconds: int | None = None

    def detect(self, value: Any) -> bool:
        if isinstance(value, (DuckDBSqlPlan, DuckDBNotebookPlan)):
            return True
        try:
            import duckdb
        except ImportError:
            return False
        return isinstance(value, duckdb.DuckDBPyRelation)

    def normalize(self, value: Any) -> DuckDBSqlPlan | DuckDBNotebookPlan:
        if isinstance(value, (DuckDBSqlPlan, DuckDBNotebookPlan)):
            return value
        try:
            import duckdb
        except ImportError as error:
            raise EngineError("DuckDB sessions require DuckDB.") from error
        if not isinstance(value, duckdb.DuckDBPyRelation):
            raise EngineError("DuckDB sessions require a native DuckDB SQL plan or DuckDBPyRelation.")
        try:
            return _snapshot_native_relation(value)
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"DuckDB query failed: {error}") from error

    def normalize_notebook_relation(self, value: Any) -> DuckDBNotebookPlan:
        """Bind a notebook relation to its exact user-owned connection."""

        if isinstance(value, DuckDBNotebookPlan):
            return value
        try:
            import duckdb
        except ImportError as error:
            raise EngineError("DuckDB sessions require DuckDB.") from error
        if not isinstance(value, duckdb.DuckDBPyRelation):
            raise EngineError("DuckDB notebook sessions require a DuckDBPyRelation.")
        owner: _DuckDBNotebookRelationOwner | None = None
        try:
            with self._lifecycle_lock:
                if self._closed:
                    raise EngineError("The DuckDB engine is closed.")
                owner = _DuckDBNotebookRelationOwner(value)
                self._notebook_relation_owners.append(owner)
            sql = f"SELECT * FROM {_quote_ident(owner.alias)}"
            column_names, type_names = owner.describe(sql)
            return DuckDBNotebookPlan(owner, sql, column_names, type_names)
        except EngineError:
            if owner is not None:
                owner.close()
            with self._lifecycle_lock:
                if owner is not None and owner in self._notebook_relation_owners:
                    self._notebook_relation_owners.remove(owner)
            raise
        except _duckdb_runtime_errors() as error:
            if owner is not None:
                owner.close()
            with self._lifecycle_lock:
                if owner is not None and owner in self._notebook_relation_owners:
                    self._notebook_relation_owners.remove(owner)
            raise EngineError(f"DuckDB query failed: {error}") from error

    def interrupt(self) -> None:
        with self._lifecycle_lock:
            connections = list(self._active_connections)
        for connection in connections:
            try:
                connection.interrupt()
            except Exception:
                # Interrupt is best-effort. The correlated request remains the
                # authority for whether work completed or was cancelled.
                continue

    def cancel_request(self, request_id: str) -> bool:
        accepted = super().cancel_request(request_id)
        with self._lifecycle_lock:
            connections = list(self._request_connections.get(request_id, ()))
        for connection in connections:
            accepted = True
            try:
                connection.interrupt()
            except Exception:
                continue
        return accepted

    def configure_source(self, source: Mapping[str, Any]) -> None:
        super().configure_source(source)
        options = source.get("importOptions")
        with self._lifecycle_lock:
            if self._closed:
                raise EngineError("The DuckDB engine is closed.")
            self._required_extensions = {}
            self._remote_url = None
            self._remote_timeout_seconds = None
        if is_dataset_source(source):
            if not isinstance(options, Mapping):
                return
            try:
                resolved = resolve_dataset_options(options)
            except DatasetError as error:
                raise EngineError(str(error)) from error
            with self._lifecycle_lock:
                if self._closed:
                    raise EngineError("The DuckDB engine is closed.")
                self._dataset_memory_limit_mb = resolved.memory_limit_mb
                if self._dataset_spill_directory is None:
                    self._dataset_spill_directory = TemporaryDirectory(prefix="open-wrangler-duckdb-spill-")
            return
        if not isinstance(options, Mapping):
            return
        if "sqliteTable" in options:
            self._require_extension("sqlite_scanner", "SQLite tables")
        elif "lakehouse" in options:
            try:
                format_name = lakehouse_format(options)
            except LocalSourceError as error:
                raise EngineError(str(error)) from error
            if format_name is not None:
                self._require_extension(
                    "delta" if format_name == "delta" else "iceberg",
                    "Delta Lake tables" if format_name == "delta" else "Apache Iceberg tables",
                )
        elif "remoteFormat" in options or "remoteTimeoutMs" in options:
            try:
                remote = remote_source_options(source)
            except LocalSourceError as error:
                raise EngineError(str(error)) from error
            if remote is not None:
                with self._lifecycle_lock:
                    self._remote_url = remote.url
                    self._remote_timeout_seconds = remote.timeout_ms
                self._require_extension("httpfs", "remote Parquet and CSV sources")

    def capture_notebook_source(self, frame: Any, connection: Any, *, row_id_token: str) -> DuckDBNotebookPlan:
        source = self.normalize_notebook_relation(frame)
        self.validate_internal_row_id_namespace(source)
        self.validate_column_addressability(source)
        owner = source.owner
        try:
            with _DUCKDB_NOTEBOOK_RELATION_LOCK:
                if owner.closed or owner._relation is None:
                    raise EngineError("The live DuckDB notebook relation is closed.")
                _validate_capture_columns(owner._relation)
                with _registered_native_relation(connection, owner._relation, alias=owner.alias):
                    row_id = INTERNAL_ROW_ID_PREFIX + row_id_token
                    captured_sql = (
                        f'SELECT *, system.main."-"(row_number() OVER (), 1) AS {_quote_ident(row_id)} '
                        f"FROM ({source.sql}) AS captured_source"
                    )
                    if hasattr(owner._relation, "materialize"):
                        captured = connection.sql(captured_sql).materialize()
                    else:
                        captured = connection.sql(f"{captured_sql} WHERE ?::BOOLEAN", params=[True])
                captured_owner = _DuckDBNotebookRelationOwner(captured, connection)
                with self._lifecycle_lock:
                    if self._closed:
                        captured_owner.close()
                        raise EngineError("The DuckDB engine is closed.")
                    self._notebook_relation_owners.append(captured_owner)
                    if owner in self._notebook_relation_owners:
                        self._notebook_relation_owners.remove(owner)
                        owner.close()
                return DuckDBNotebookPlan(
                    captured_owner,
                    f"SELECT * FROM {_quote_ident(captured_owner.alias)}",
                    tuple(captured.columns),
                    tuple(map(str, captured.types)),
                )
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"DuckDB capture failed: {error}") from error

    def assert_editing_available(self, frame: Any) -> None:
        source = self.normalize(frame)
        if not isinstance(source, DuckDBNotebookPlan) or source.owner.connection is None:
            return
        import duckdb

        # Any failed statement, including BEGIN, aborts an open caller transaction,
        # and DuckDB has no savepoints. Autocommit gives each statement a new ID.
        with _DUCKDB_NOTEBOOK_RELATION_LOCK:
            connection = source.owner.connection
            if source.owner.closed or connection is None:
                raise EngineError("The live DuckDB notebook relation is closed.")
            try:
                first, second = (
                    connection.sql("SELECT system.main.txid_current()").limit(1).fetchall()[0][0] for _ in range(2)
                )
            except duckdb.TransactionException:
                first = second = None
            except duckdb.Error as error:
                raise EngineError(f"The relation's DuckDB connection is unavailable: {error}") from error
            if first == second:
                raise EngineError(
                    "Commit or roll back the open transaction on this relation's DuckDB connection, then try again. "
                    "Open Wrangler does not clean or export notebook data inside your transaction."
                )

    def clone_session_source(self, frame: Any) -> Any:
        if not isinstance(frame, DuckDBNotebookPlan) or frame.owner.connection is None:
            return frame
        with _DUCKDB_NOTEBOOK_RELATION_LOCK, self._lifecycle_lock:
            if self._closed or frame.owner.closed:
                raise EngineError("The live DuckDB notebook relation is closed.")
            owner = _DuckDBNotebookRelationOwner(frame.owner._relation, frame.owner.connection)
            self._notebook_relation_owners.append(owner)
            return DuckDBNotebookPlan(
                owner, f"SELECT * FROM {_quote_ident(owner.alias)}", frame.column_names, frame.type_names
            )

    def close(self) -> None:
        # A database connection owns one cursor; close follows the full query
        # and fetch scope. Interrupt deliberately does not acquire this lock.
        with self._database_query_lock:
            with self._lifecycle_lock:
                if self._closed:
                    return
                self._closed = True
                spill_directory, self._dataset_spill_directory = self._dataset_spill_directory, None
                self._empty_source_frame = None
                owners = list(self._notebook_relation_owners)
                self._notebook_relation_owners.clear()
                checkpoints = list(self._checkpoints)
                self._checkpoints.clear()
                if self._sorted_order is not None:
                    checkpoints.append(self._sorted_order[1])
                    self._sorted_order = None
                lookup_copies, self._lookup_copies = self._lookup_copies, None
            try:
                if self._database_connection is not None:
                    self._database_connection.close()
            finally:
                reservation = self._database_reservation
                self._database_reservation = None
                if reservation is not None:
                    _release_database(reservation)
        for owner in owners:
            owner.close()
        for checkpoint in checkpoints:
            checkpoint.close()
        if lookup_copies is not None:
            lookup_copies.cleanup()
        if spill_directory is not None:
            spill_directory.cleanup()

    def _lookup_source(self, path: str, file_format: str, names: tuple[str, ...]) -> str:
        """Copy a lookup file's needed columns once, so every later read of the step sees the same rows."""
        reader = _duckdb_lookup_reader(path, file_format)
        return self._lookup_file_cache().get(
            path, (path, file_format, names), lambda: self._copy_lookup(path, reader, names)
        )

    def _join_tables(self, frame: Any, params: Mapping[str, Any]) -> Any:
        """Join a lookup-style file or live DuckDB relation by typed keys with a row-explosion guard."""
        from ..join_tables import format_join_warning, resolve_join_variable
        from ._duckdb_join_helpers import (
            join_apply_summary,
            join_columns_plan,
            join_main_query,
            join_summary_query,
        )

        if "file" in params:
            path = str(params["file"]["path"])
            file_format = str(params["file"]["format"])
            right_query = f"SELECT * FROM {_duckdb_lookup_reader(path, file_format)}"
            label = f"file {path!r}"
        else:
            resolved = resolve_join_variable(self.active_session_source, str(params["variable"]))
            if isinstance(resolved, (DuckDBSqlPlan, DuckDBNotebookPlan)):
                right_query = resolved.sql_query()
            else:
                try:
                    right_query = self.normalize(resolved).sql
                except EngineError as error:
                    raise EngineError(
                        "Joining another live dataframe to a DuckDB session requires a DuckDB relation variable."
                    ) from error
            label = "joined live dataframe"
        source = self.normalize(frame)
        private_prefix = INTERNAL_ROW_ID_PREFIX.casefold()
        left_names = [str(name) for name in source.columns if not str(name).casefold().startswith(private_prefix)]
        left_types = [
            str(kind)
            for name, kind in zip(source.columns, source.types, strict=True)
            if not str(name).casefold().startswith(private_prefix)
        ]
        try:
            probe = self._relation(frame, f"SELECT * FROM ({right_query}) AS ow_join_probe LIMIT 0")
        except EngineError as error:
            raise EngineError(f"Couldn't read the {label}: {error}") from error
        right_names = [str(name) for name in probe.columns]
        right_types = [str(kind) for kind in probe.types]
        keys = [(bound_column_name(key["column"], "joinTables"), str(key["rightColumn"])) for key in params["keys"]]
        outputs = [(str(column["rightColumn"]), str(column["newColumn"])) for column in params["columns"]]
        try:
            plan = join_columns_plan(left_names, left_types, right_names, right_types, keys, outputs)
        except ValueError as error:
            raise EngineError(str(error)) from error
        summary: dict[str, int] = {}
        try:
            row = self._terminal_rows(frame, join_summary_query(plan, right_query))[0]
            join_apply_summary(
                str(params["joinType"]),
                row[0],
                row[1],
                row[2],
                row[3],
                row[4],
                row[5],
                summary,
            )
            query = join_main_query(plan, right_query, str(params["joinType"]), row[0])
        except ValueError as error:
            raise EngineError(str(error)) from error
        if summary:
            self._last_transform_warnings = [
                format_join_warning(
                    str(params["joinType"]),
                    summary["left_rows"],
                    summary["right_rows"],
                    summary["matched_left"],
                    summary["unmatched_left"],
                    summary["unmatched_right"],
                    summary["matched_pairs"],
                    summary["duplicate_right_rows"],
                )
            ]
        return self._relation(frame, query)

    def _append_file(self, frame: Any, params: Mapping[str, Any]) -> Any:
        """Append a lookup-style file or live DuckDB relation after the current rows."""
        from ..append_file import resolve_append_variable

        if "file" in params:
            path = str(params["file"]["path"])
            file_format = str(params["file"]["format"])
            right_query = f"SELECT * FROM {_duckdb_lookup_reader(path, file_format)}"
            label = f"file {path!r}"
        else:
            resolved = resolve_append_variable(self.active_session_source, str(params["variable"]))
            if isinstance(resolved, (DuckDBSqlPlan, DuckDBNotebookPlan)):
                right_query = resolved.sql_query()
            else:
                try:
                    right_query = self.normalize(resolved).sql
                except EngineError as error:
                    raise EngineError(
                        "Appending another live dataframe to a DuckDB session requires a DuckDB relation variable."
                    ) from error
            label = "appended live dataframe"
        try:
            described = self._relation(frame, f"SELECT * FROM ({right_query}) AS ow_right LIMIT 0")
        except EngineError as error:
            raise EngineError(f"Couldn't read the {label}: {error}") from error
        private_prefix = INTERNAL_ROW_ID_PREFIX.casefold()
        left_names: list[str] = []
        left_types: list[str] = []
        for name, kind in zip(self._columns(frame), self.normalize(frame).types, strict=True):
            if not name.casefold().startswith(private_prefix):
                left_names.append(name)
                left_types.append(str(kind))
        right_names = [str(name) for name in described.columns]
        right_types = [str(kind) for kind in described.types]
        probe = self._relation(frame, f"SELECT * FROM ({right_query}) AS ow_right LIMIT 1")
        right_empty = not self._terminal_rows(probe, "SELECT * FROM ow")
        from ._duckdb_append_helpers import append_query

        try:
            query = append_query(left_names, left_types, right_names, right_types, right_query, right_empty)
        except ValueError as error:
            raise EngineError(str(error)) from error
        return self._relation(frame, query)

    def _copy_lookup(self, path: str, reader: str, names: tuple[str, ...]) -> str:
        with self._lifecycle_lock:
            if self._closed:
                raise EngineError("The DuckDB engine is closed.")
            if self._lookup_copies is None:
                self._lookup_copies = TemporaryDirectory(prefix="openwrangler-lookup-")
            stem = Path(self._lookup_copies.name) / uuid4().hex
        try:
            with self._tracked_connection() as connection:
                described = connection.sql(f"SELECT * FROM {reader} AS ow_lookup LIMIT 0")
                original = dict(zip(described.columns, map(str, described.types), strict=True))
                selected = [name for name in names if name in original]
                if not selected:
                    return reader
                projection = ", ".join(_quote_ident(name) for name in selected)
                target = _sql_literal(f"{stem}.parquet")
                connection.execute(
                    f"COPY (SELECT {projection} FROM {reader} AS ow_lookup) TO {target} (FORMAT parquet)"
                )
                source = f"system.main.read_parquet({_sql_literal(_literal_file_path(f'{stem}.parquet'))})"
                copied = connection.sql(f"SELECT * FROM {source} AS ow_lookup LIMIT 0")
                if [str(item) for item in copied.types] != [original[name] for name in selected]:
                    raise EngineError(f"DuckDB couldn't copy the lookup file {path!r} without changing its types.")
                return source
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"Couldn't read the lookup file {path!r}: {error}") from error

    def describe_lookup_file(self, path: str, file_format: str) -> tuple[list[dict[str, Any]], int]:
        reader = _duckdb_lookup_reader(path, file_format)
        try:
            with self._tracked_connection() as connection:
                described = connection.sql(f"SELECT * FROM {reader} AS ow_lookup")
                columns = [
                    {"name": str(name), "rawType": str(kind), "type": _semantic_type(str(kind))}
                    for name, kind in zip(described.columns, described.types, strict=True)
                ]
                count = _relation_first_row(connection.sql(f"SELECT system.main.count(*) FROM {reader} AS ow_lookup"))
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"Couldn't read the lookup file {path!r}: {error}") from error
        return columns, int(count[0]) if count else 0

    def _open_database(self, path: str, *, allow_spill: bool = True) -> None:
        import duckdb

        with self._database_query_lock:
            with self._lifecycle_lock:
                if self._closed:
                    raise EngineError("The DuckDB engine is closed.")
                if self._database_connection is not None:
                    raise EngineError("This DuckDB engine already owns a database reader.")
            try:
                if allow_spill:
                    self._database_reservation = _reserve_database(path)
                self._database_connection = duckdb.connect(
                    path,
                    read_only=True,
                    config={
                        "enable_external_access": False,
                        "autoinstall_known_extensions": False,
                        "autoload_known_extensions": False,
                        "enable_external_file_cache": False,
                        "preserve_insertion_order": True,
                        "temp_directory": (
                            self._database_reservation.temporary.name if self._database_reservation is not None else ""
                        ),
                    },
                )
                self._database_connection.execute("SET TimeZone = 'UTC'")
            except Exception as error:
                self.close()
                if isinstance(error, EngineError):
                    raise
                if isinstance(error, duckdb.ConnectionException) and (
                    "same database file with a different configuration than existing connections" in str(error)
                ):
                    raise EngineError(
                        "DuckDB already has an incompatible connection to this database in the Python runtime. "
                        "Close the existing table viewer or database connection, then try again."
                    ) from error
                raise EngineError(f"DuckDB could not open the database read-only: {error}") from error

    def list_database_tables(self, path: str) -> list[dict[str, str]]:
        self._open_database(path, allow_spill=False)
        try:
            with self._tracked_connection() as connection:
                bound = MAX_DATABASE_NAME_CHARACTERS + 1
                rows = connection.execute(
                    f"SELECT system.main.left(schema_name, {bound}) AS schema_name, "
                    f"system.main.left(table_name, {bound}) AS object_name, 'table' AS kind "
                    "FROM system.main.duckdb_tables() WHERE NOT internal AND NOT temporary "
                    f"UNION ALL SELECT system.main.left(schema_name, {bound}), "
                    f"system.main.left(view_name, {bound}), 'view' "
                    "FROM system.main.duckdb_views() WHERE NOT internal AND NOT temporary "
                    f"ORDER BY schema_name, object_name LIMIT {MAX_DATABASE_TABLES + 1}"
                ).fetchall()
            return validated_database_tables(rows)
        except Exception:
            self.close()
            raise

    def _read_database_table(self, path: str, options: Mapping[str, Any]) -> DuckDBSqlPlan:
        base_fields = {"duckdbSchema", "duckdbTable"}
        join_fields = {"duckdbJoinSchema", "duckdbJoinTable"}
        option_keys = set(options)
        if option_keys not in (base_fields, base_fields | join_fields):
            raise EngineError(
                "DuckDB database input requires duckdbSchema and duckdbTable, "
                "with optional duckdbJoinSchema and duckdbJoinTable together."
            )
        try:
            schema = validate_database_name(options["duckdbSchema"])
            table = validate_database_name(options["duckdbTable"])
            join_schema = validate_database_name(options["duckdbJoinSchema"]) if "duckdbJoinSchema" in options else None
            join_table = validate_database_name(options["duckdbJoinTable"]) if "duckdbJoinTable" in options else None
        except ValueError as error:
            raise EngineError(str(error)) from error
        import duckdb

        self._open_database(path)
        try:
            with self._tracked_connection() as connection:

                def resolve_relation(target_schema: str, target_table: str, snapshot_name: str) -> str:
                    relation = f"{_quote_ident(target_schema)}.{_quote_ident(target_table)}"
                    selected_target = f"schema_name = {_sql_literal(target_schema)} AND "
                    matches = connection.execute(
                        "SELECT 'table' FROM system.main.duckdb_tables() "
                        "WHERE NOT internal AND NOT temporary AND "
                        f"{selected_target}table_name = {_sql_literal(target_table)} "
                        "UNION ALL SELECT 'view' FROM system.main.duckdb_views() "
                        "WHERE NOT internal AND NOT temporary AND "
                        f"{selected_target}view_name = {_sql_literal(target_table)} LIMIT 2"
                    ).fetchall()
                    if matches == [("view",)]:
                        # A view is evaluated once, so volatile or expensive definitions
                        # cannot change rows or repeat their cost between queries.
                        try:
                            connection.execute(f"CREATE TEMP TABLE {snapshot_name} AS SELECT * FROM {relation}")
                        except duckdb.Error as error:
                            raise EngineError(f"DuckDB could not run the selected view: {error}") from error
                        return f"temp.main.{snapshot_name}"
                    if matches != [("table",)]:
                        raise EngineError("The selected DuckDB table or view is no longer available. Choose it again.")
                    return relation

                relation = resolve_relation(schema, table, _VIEW_SNAPSHOT)
                if join_schema is not None and join_table is not None:
                    join_relation = resolve_relation(join_schema, join_table, '"open_wrangler_join_view_snapshot"')
                    joined_sql = f"SELECT * FROM {relation} NATURAL JOIN {join_relation}"
                    try:
                        plan = _snapshot_native_relation(connection.sql(joined_sql))
                    except duckdb.Error as error:
                        raise EngineError(
                            f"DuckDB could not join {schema}.{table} with {join_schema}.{join_table}: {error}"
                        ) from error
                    return plan
            plan = self._relation_from_sql(f"SELECT * FROM {relation}")
            if any(name.casefold() == "rowid" for name in plan.column_names):
                return plan
            # A window row number serializes every later scan of the table.
            return replace(plan, ordinal_sql=f"SELECT *, rowid FROM {relation}", ordinal="rowid")
        except Exception:
            self.close()
            raise

    def is_lazy(self, frame: Any, source: Mapping[str, Any]) -> bool:
        return self._database_connection is not None or super().is_lazy(frame, source)

    def _assert_cleaning_supported(self) -> None:
        if self._database_connection is not None:
            raise EngineError("DuckDB database tables are viewing-only; cleaning code and exports are unavailable.")

    def read_file(self, path: str, options: Mapping[str, Any] | None = None) -> Any:
        options = options or {}
        if "glob" in options:
            return self._read_dataset(path, options)
        if "duckdbSchema" in options or "duckdbTable" in options:
            return self._read_database_table(path, options)
        if "sqliteTable" in options:
            return self._read_sqlite_table(path, options)
        if "lakehouse" in options:
            return self._read_lakehouse(path, options)
        if "remoteFormat" in options or "remoteTimeoutMs" in options:
            return self._read_remote(path, options)
        self._assert_cleaning_supported()
        extension = Path(path).suffix.lower()
        if extension in {".sqlite", ".db"}:
            raise EngineError(
                "SQLite databases require an exact table selection. Use Open Wrangler: Open SQLite Table."
            )
        if extension in {".arrow", ".feather"}:
            raise EngineError(
                "DuckDB does not read Arrow IPC or Feather files natively. Use the Polars or Pandas backend."
            )
        try:
            with self._tracked_connection() as connection:
                if extension in {".csv", ".tsv"}:
                    encoding = str(options.get("encoding", "utf-8")).lower().replace("_", "-")
                    if encoding not in {"utf-8", "utf8"}:
                        raise EngineError(
                            f"DuckDB supports UTF-8 CSV input, not {encoding}. "
                            "Use the Pandas backend for this encoding."
                        )
                    # Zero-skip can still treat an initial line break as a header or null row.
                    # Reuse the empty/BOM probe to refuse that prefix before native binding.
                    with Path(path).open("rb") as source:
                        first_bytes = source.read(4).removeprefix(b"\xef\xbb\xbf")
                    if first_bytes[:1] in {b"\r", b"\n"}:
                        raise EngineError(
                            "DuckDB CSV/TSV imports do not support an initial line break. "
                            "Use the Pandas or Polars backend for this file."
                        )
                    frame = _snapshot_relation_factory(
                        lambda: connection.read_csv(
                            _literal_file_path(path),
                            delimiter=options.get("delimiter", "\t" if extension == ".tsv" else ","),
                            encoding="utf-8",
                            quotechar=options.get("quoteChar", '"'),
                            header=False if not first_bytes else options.get("hasHeader", True),
                            comment="",
                            skiprows=0,
                        )
                    )
                    if any("'" in name for name in frame.column_names):
                        raise EngineError(
                            "DuckDB CSV/TSV imports do not support column names containing apostrophes ('). "
                            "Use the Pandas or Polars backend for this file."
                        )
                    # Native binding above validates options even for empty input.
                    # Only zero bytes or one UTF-8 BOM need a zero-column schema.
                    if not first_bytes:
                        row_id = f"{INTERNAL_ROW_ID_PREFIX}empty_source"
                        frame = _snapshot_relation_factory(
                            lambda: connection.sql(f"SELECT CAST(NULL AS BIGINT) AS {_quote_ident(row_id)} WHERE FALSE")
                        )
                        self._empty_source_frame = frame
                    return frame
                if extension == ".parquet":
                    durations = _parquet_duration_replacements(connection, path)

                    def read_parquet(**options: Any) -> Any:
                        relation = connection.read_parquet(_literal_file_path(path), **options)
                        return relation.project(f"* REPLACE ({durations})") if durations else relation

                    frame = _snapshot_relation_factory(read_parquet)
                    if any(name.casefold() == "file_row_number" for name in frame.column_names):
                        return frame
                    # A window row number serializes every later scan of the source.
                    numbered = _snapshot_relation_factory(lambda: read_parquet(file_row_number=True))
                    return replace(frame, ordinal_sql=numbered.sql, ordinal="file_row_number")
                if extension in {".jsonl", ".ndjson"}:
                    try:
                        return _snapshot_relation_factory(
                            lambda: connection.read_json(_literal_file_path(path), format="newline_delimited")
                        )
                    except _duckdb_runtime_errors() as error:
                        if _json_reader_is_unavailable(error):
                            raise EngineError(
                                "DuckDB JSON support is unavailable in this interpreter. "
                                "Install a compatible DuckDB build explicitly; Open Wrangler will not fetch extensions."
                            ) from error
                        raise EngineError(f"DuckDB could not open {path} as newline-delimited JSON: {error}") from error
                if extension in {".xlsx", ".xls"}:
                    raise EngineError("DuckDB does not support Excel input. Use the Pandas or Polars backend.")
                raise EngineError(f"Unsupported file extension for DuckDB backend: {extension}")
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"DuckDB could not open {path}: {error}") from error

    def _require_extension(self, extension: str, label: str) -> None:
        with self._lifecycle_lock:
            self._required_extensions[extension] = label

    def _load_required_extensions(self, connection: Any) -> None:
        with self._lifecycle_lock:
            extensions = list(self._required_extensions.items())
            timeout = self._remote_timeout_seconds
        for extension, label in extensions:
            _ensure_duckdb_extension(connection, extension, label)
        if timeout is not None:
            seconds = max(1, (timeout + 999) // 1000)
            try:
                connection.execute(f"SET http_timeout = {int(seconds)}")
                with suppress(Exception):
                    connection.execute("SET http_retries = 0")
            except _duckdb_runtime_errors() as error:
                raise EngineError(
                    self._redact(f"DuckDB could not configure the remote network timeout: {error}")
                ) from error

    def _redact(self, message: str) -> str:
        url = self._remote_url
        return redact_remote_text(message, url) if url else message

    def _read_sqlite_table(self, path: str, options: Mapping[str, Any]) -> Any:
        if set(options) != {"sqliteTable"}:
            raise EngineError("SQLite table input requires only sqliteTable.")
        if Path(path).suffix.lower() not in {".sqlite", ".db"}:
            raise EngineError("SQLite tables require a .sqlite or .db database file.")
        try:
            table = validate_sqlite_table_name(options["sqliteTable"])
        except LocalSourceError as error:
            raise EngineError(str(error)) from error
        _validate_sqlite_table(path, table)
        self._require_extension("sqlite_scanner", "SQLite tables")
        report_progress("scan", f"Opening SQLite table {table} with DuckDB")
        try:
            with self._tracked_connection() as connection:
                relation = connection.sql(
                    f"SELECT * FROM sqlite_scan({_sql_literal(_literal_file_path(path))}, {_sql_literal(table)})"
                )
                frame = _snapshot_native_relation(relation)
                relation = None
            report_progress("scan", f"Opened SQLite table {table} with DuckDB")
            return frame
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"DuckDB could not open SQLite table {table!r}: {error}") from error

    def _read_lakehouse(self, path: str, options: Mapping[str, Any]) -> Any:
        try:
            resolution = resolve_lakehouse(path, options)
        except LocalSourceError as error:
            raise EngineError(str(error)) from error
        if resolution.format == "delta":
            extension, label, scanner = "delta", "Delta Lake tables", "delta_scan"
        else:
            extension, label, scanner = "iceberg", "Apache Iceberg tables", "iceberg_scan"
        self._require_extension(extension, label)
        report_progress("scan", f"Opening local {resolution.format} table {resolution.base_path.name} with DuckDB")
        try:
            with self._tracked_connection() as connection:
                relation = connection.sql(
                    f"SELECT * FROM {scanner}({_sql_literal(_literal_file_path(str(resolution.base_path)))})"
                )
                frame = _snapshot_native_relation(relation)
                relation = None
            report_progress("scan", f"Opened local {resolution.format} table {resolution.base_path.name} with DuckDB")
            return frame
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(
                f"DuckDB could not open the local {resolution.format} table {resolution.base_path.name}: {error}"
            ) from error

    def _read_remote(self, path: str, options: Mapping[str, Any]) -> Any:
        try:
            remote = remote_source_options({"kind": "file", "path": path, "importOptions": options})
        except LocalSourceError as error:
            raise EngineError(str(error)) from error
        if remote is None:
            raise EngineError("Remote sources require remoteFormat import options.")
        with self._lifecycle_lock:
            self._remote_url = remote.url
            self._remote_timeout_seconds = remote.timeout_ms
        self._require_extension("httpfs", "remote Parquet and CSV sources")
        report_progress(
            "scan",
            f"Connecting to remote {remote.format.upper()} source {remote.display_url} with DuckDB",
        )
        try:
            with self._tracked_connection() as connection:
                literal = _sql_literal(_literal_file_path(remote.url))
                if remote.format == "parquet":
                    relation = connection.sql(f"SELECT * FROM read_parquet({literal})")
                else:
                    delimiter = _sql_literal("\t" if remote.format == "tsv" else ",")
                    relation = connection.sql(
                        f"SELECT * FROM read_csv({literal}, delim = {delimiter}, header = true, "
                        "quote = '\"', comment = '', skip = 0)"
                    )
                frame = _snapshot_native_relation(relation)
                relation = None
            report_progress(
                "scan",
                f"Opened remote {remote.format.upper()} source {remote.display_url} with DuckDB",
            )
            return frame
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(
                self._redact(f"DuckDB could not open the remote {remote.format.upper()} source: {error}")
            ) from error

    def _read_dataset(self, path: str, options: Mapping[str, Any]) -> Any:
        try:
            resolution = resolve_dataset(path, options)
        except DatasetError as error:
            raise EngineError(str(error)) from error
        self._assert_cleaning_supported()
        if self._dataset_memory_limit_mb is None:
            self.configure_source({"kind": "file", "path": path, "importOptions": options})
        files = list(resolution.files)
        format_name = resolution.format
        report_progress(
            "scan",
            f"Opening {len(files)} {format_name.upper()} dataset files with DuckDB",
            completed=0,
            total=len(files),
        )
        try:
            with self._tracked_connection() as connection:
                if format_name == "parquet":
                    partition_columns = (
                        hive_partition_names(resolution.relative_paths) if resolution.hive_partitioning else ()
                    )

                    def read_dataset_parquet() -> Any:
                        relation = connection.read_parquet(files, hive_partitioning=resolution.hive_partitioning)
                        existing = [str(name) for name in relation.columns]
                        if partition_columns and all(name in existing for name in partition_columns):
                            ordered = [name for name in existing if name not in partition_columns]
                            ordered.extend(partition_columns)
                            if ordered != existing:
                                selected = ", ".join(_quote_ident(name) for name in ordered)
                                relation = connection.sql(
                                    f"SELECT {selected} FROM ({relation.sql_query()}) AS open_wrangler_dataset"
                                )
                        return relation

                    frame = _snapshot_relation_factory(read_dataset_parquet)
                else:
                    delimiter = "\t" if format_name == "tsv" else ","
                    frame = _snapshot_relation_factory(
                        lambda: connection.read_csv(files, delimiter=delimiter, quotechar='"', header=True)
                    )
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"DuckDB could not open the dataset {path}: {error}") from error
        report_progress(
            "scan",
            f"Opened {len(files)} {format_name.upper()} dataset files with DuckDB",
            completed=len(files),
            total=len(files),
        )
        return frame

    def shape(self, frame: Any) -> SessionDataShape:
        row_count = int(self._terminal_scalar(_unordered_rows(frame), "SELECT system.main.count(*) FROM ow") or 0)
        return {"rows": row_count, "columns": len(self._visible_columns(frame))}

    def validate_transformation_result(self, frame: Any, *, operation_kind: str | None = None) -> None:
        super().validate_transformation_result(frame, operation_kind=operation_kind)
        if operation_kind in _STRUCTURAL_TRANSFORM_KINDS:
            return
        columns = ", ".join("ow." + _quote_ident(column) for column in self._columns(frame))
        self._terminal_scalar(
            _unordered_rows(frame), f"SELECT system.main.bit_xor(system.main.hash({columns})) FROM ow"
        )

    def validate_column_addressability(self, frame: Any) -> None:
        """DuckDB SQL identifiers cannot distinguish names by case alone."""

        by_casefold: dict[str, str] = {}
        for column in self._visible_columns(self.normalize(frame)):
            folded = column.casefold()
            previous = by_casefold.get(folded)
            if previous is not None:
                raise EngineError(
                    "DuckDB cannot safely address columns whose names differ only by case: "
                    f"{previous!r} and {column!r}. Rename one column or use Pandas/Polars."
                )
            by_casefold[folded] = column

    def validate_internal_row_id_namespace(self, frame: Any, allowed_internal: Any | None = None) -> None:
        # DuckDB cannot construct a relation with no columns. A blank delimited
        # source therefore uses one engine-owned, zero-row private sentinel that
        # stays invisible to schema, shape, pages, profiling, and exports.
        if allowed_internal is None and frame is self._empty_source_frame:
            return
        super().validate_internal_row_id_namespace(frame, allowed_internal)

    def ensure_row_ids(self, frame: Any, token: str, *, owned: bool = False) -> Any:
        frame = self.normalize(frame)
        if self._row_id_column(frame) is not None:
            return frame
        row_id = f"{INTERNAL_ROW_ID_PREFIX}{token}"
        if isinstance(frame, DuckDBSqlPlan) and frame.ordinal_sql is not None:
            ordinal_name = frame.ordinal
            if ordinal_name is None:
                assert frame.checkpoint is not None
                ordinal_name = frame.checkpoint.ordinal
            ordinal = _quote_ident(ordinal_name)
            numbering = f"SELECT * EXCLUDE ({ordinal}), {ordinal} AS {_quote_ident(row_id)} FROM "
            return replace(
                self._relation_from_sql(f"{numbering}({frame.ordinal_sql}) AS captured", checkpoint=frame.checkpoint),
                row_id_order=True,
                unordered_rows_sql=None
                if frame.unordered_ordinal_sql is None
                else f"{numbering}({frame.unordered_ordinal_sql}) AS captured",
            )
        numbered = self._relation(
            frame, f'SELECT *, system.main."-"(row_number() OVER (), 1) AS {_quote_ident(row_id)} FROM ow'
        )
        return replace(numbered, row_id_order=True) if isinstance(numbered, DuckDBSqlPlan) else numbered

    def schema(self, frame: Any) -> list[dict[str, Any]]:
        frame = self.normalize(frame)
        visible = self._visible_columns(frame)
        type_by_column = dict(zip(self._columns(frame), frame.types, strict=True))
        return [
            {
                "id": f"c:{position}",
                "name": column,
                "position": position,
                "rawType": str(type_by_column[column]),
                "type": _semantic_type(str(type_by_column[column])),
                # DuckDB relation metadata does not carry reliable nullability.
                # Opening must remain metadata-only rather than profiling each
                # source column.
                "nullable": True,
            }
            for position, column in enumerate(visible)
        ]

    def apply_filter_model(self, frame: Any, model: Mapping[str, Any]) -> Any:
        frame = self.normalize(frame)
        type_by_column = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        for column_filter in model.get("filters", []):
            column = column_filter.get("column")
            if column not in type_by_column:
                continue
            actual_type = _semantic_type(type_by_column[column])
            if column_filter.get("type") != actual_type:
                raise EngineError(
                    f"DuckDB view filter for {column!r} declares {column_filter.get('type')!r}, "
                    f"but the relation column is {actual_type!r}."
                )
        for rule in model.get("sort", []):
            column = rule.get("column")
            if column not in type_by_column:
                continue
            column_type = _semantic_type(type_by_column[column])
            if column_type not in VIEW_COMPARABLE_TYPES:
                raise EngineError(f"DuckDB view sorting is unavailable for {column_type} columns.")
        row_id_order = getattr(frame, "row_id_order", False)
        row_id = self._row_id_column(frame) if row_id_order else None
        query = _filter_query(self._columns(frame), model, tiebreak=row_id)
        view = self._relation(frame, query)
        if row_id_order and isinstance(view, DuckDBSqlPlan) and _sort_clause(set(self._columns(frame)), model) is None:
            return replace(view, row_id_order=True)
        return view

    def filter_view(self, frame: Any, model: Mapping[str, Any]) -> Any:
        view = self.apply_filter_model(frame, model)
        source = self.normalize(frame)
        available = set(self._columns(source))
        order = _sort_clause(available, model)
        if order is None:
            return view
        unordered_sql = _compose_sql(source.sql, _filter_query(available, {**model, "sort": []}))
        if isinstance(view, DuckDBSqlPlan):
            row_id = self._row_id_column(source)
            return replace(
                view,
                unordered_sql=unordered_sql,
                unordered_row_id_order=getattr(source, "row_id_order", False),
                sorted_order_sql=None
                if row_id is None
                else _sorted_order_query(available, order, row_id, getattr(source, "row_id_order", False)),
            )
        return replace(view, unordered_sql=unordered_sql)

    @contextmanager
    def _sorted_page_order(
        self, frame: Any, offset: int, limit: int, row_id: str | None
    ) -> Iterator[_DuckDBCheckpoint | None]:
        """Number a sorted view's rows once, so deep pages read their rows by identity instead of re-sorting.

        The lock spans the caller's read, so a replaced order is never closed while a page still reads it.
        """

        if (
            not isinstance(frame, DuckDBSqlPlan)
            or frame.sorted_order_sql is None
            or row_id is None
            or self._database_connection is not None
            or offset + limit <= _DIRECT_SORTED_PAGE_ROWS
        ):
            yield None
            return
        with self._sorted_order_lock:
            with self._lifecycle_lock:
                if self._closed:
                    raise EngineError("The DuckDB engine is closed.")
                cached = self._sorted_order
            if cached is not None and cached[0] is frame:
                yield cached[1]
                return
            checkpoint = _DuckDBCheckpoint(
                TemporaryDirectory(prefix="open-wrangler-duckdb-order-"),
                "__open_wrangler_order_" + uuid4().hex,
                "pos",
            )
            accepted = False
            try:
                alias = _quote_ident(checkpoint.alias)
                with self._terminal_connection(_unordered_view(frame)) as (connection, source_sql):
                    connection.execute(f"ATTACH {_sql_literal(checkpoint.path)} AS {alias} (TYPE DUCKDB)")
                    connection.execute(
                        f"CREATE TABLE {alias}.main.rows AS {_compose_sql(source_sql, frame.sorted_order_sql)}"
                    )
                    connection.execute(f"DETACH {alias}")
                with self._lifecycle_lock:
                    if self._closed:
                        raise EngineError("The DuckDB engine is closed.")
                    previous, self._sorted_order = self._sorted_order, (frame, checkpoint)
                accepted = True
            finally:
                if not accepted:
                    checkpoint.close()
            if previous is not None:
                previous[1].close()
            yield checkpoint

    def unsorted_view(self, view: Any) -> Any | None:
        return _unordered_view(view) if getattr(view, "unordered_sql", None) is not None else None

    def page(
        self,
        frame: Any,
        offset: int,
        limit: int,
        *,
        total_rows: int | None = None,
        column_projection: PageColumnProjection | None = None,
    ) -> dict[str, Any]:
        frame = self.normalize(frame)
        if offset < 0 or limit < 0:
            raise EngineError("DuckDB page offset and limit must be non-negative.")
        visible = self._visible_columns(frame)
        projection = normalize_page_projection(len(visible), column_projection)
        selected_columns = [visible[position] for position, _identifier in projection]
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        column_ids = [identifier for _position, identifier in projection]
        row_id = self._row_id_column(frame)
        terminal_columns = [*([row_id] if row_id is not None else []), *selected_columns]
        # DuckDB has no empty SELECT list. Session frames always have a private
        # row identity, while this literal preserves direct zero-column paging.
        select_list = _identifier_list(terminal_columns) if terminal_columns else "1 AS __ow_page_placeholder"
        projections: dict[str, tuple[str | None, bool]] = {}
        for column in selected_columns:
            expression = _quote_ident(column)
            raw_type = types[column]
            if raw_type == "VARCHAR":
                projections[column] = (
                    f"system.main.substring({expression}, 1, {LIVE_PAGE_TEXT_CHARACTER_LIMIT + 1})",
                    False,
                )
            elif raw_type == "BLOB":
                projections[column] = (
                    f"system.main.array_slice({expression}, 1, {3 * (LIVE_PAGE_TEXT_CHARACTER_LIMIT // 4) + 1})",
                    False,
                )
            else:
                projections[column] = _duckdb_query_output(expression, raw_type)
        cardinality_positions = {
            column: len(terminal_columns) + index
            for index, column in enumerate(column for column in selected_columns if projections[column][1])
        }
        row_count = (
            int(self._terminal_scalar(_unordered_rows(frame), "SELECT system.main.count(*) FROM ow") or 0)
            if total_rows is None
            else total_rows
        )
        with self._sorted_page_order(frame, offset, limit, row_id) as order:
            if order is None:
                query = f"SELECT {select_list} FROM ow LIMIT {int(limit)} OFFSET {int(offset)}"
            else:
                query = (
                    f"SELECT {', '.join('ow.' + _quote_ident(column) for column in terminal_columns)} FROM "
                    f"(SELECT pos, rid FROM {_quote_ident(order.alias)}.main.rows "
                    f"WHERE pos >= {int(offset)} AND pos < {int(offset) + int(limit)}) AS ow_order "
                    f"JOIN ow ON ow.{_quote_ident(str(row_id))} = ow_order.rid ORDER BY ow_order.pos"
                )
            if any(output for output, _cardinality in projections.values()) or cardinality_positions:
                # Python fetch narrows timestamps, including nested values and map keys.
                # Keep one overflow code point or byte for the existing payload refusal.
                # Base64 encodes each three bytes as four characters.
                # Prepare only the selected page; source values and ordering stay native.
                formatted = []
                for column in terminal_columns:
                    output = projections.get(column, (None, False))[0]
                    formatted.append(f"{output} AS {_quote_ident(column)}" if output else _quote_ident(column))
                formatted.extend(f"system.main.cardinality({_quote_ident(column)})" for column in cardinality_positions)
                query = f"SELECT {', '.join(formatted)} FROM ({query}) AS ow_page"
            with self._terminal_connection(frame if order is None else _unordered_view(frame)) as (
                connection,
                source_sql,
            ):
                if order is not None:
                    order.attach(connection)
                records = _execute_rows(connection, source_sql, query)
        if order is not None and len(records) != max(0, min(int(limit), int(row_count) - int(offset))):
            raise EngineError("The sorted DuckDB view returned the wrong rows for this page. Reopen the file.")
        rows = []
        for row_number, record in enumerate(records, start=offset):
            identity = record[0] if row_id is not None else row_number
            value_offset = 1 if row_id is not None else 0
            rows.append(
                {
                    "id": f"r:{row_id}:{identity}" if row_id is not None else f"r:{row_number}",
                    "rowNumber": row_number,
                    "values": [
                        _duckdb_query_cell(
                            record[value_offset + index],
                            types[column],
                            record[cardinality_positions[column]] if column in cardinality_positions else None,
                        )
                        for index, column in enumerate(selected_columns)
                    ],
                }
            )
        return {
            "offset": offset,
            "limit": limit,
            "totalRows": int(row_count),
            "columnIds": column_ids,
            "rows": rows,
        }

    def summaries(
        self,
        frame: Any,
        column_projection: SummaryColumnProjection | None = None,
    ) -> list[dict[str, Any]]:
        frame = _unordered_view(self.normalize(frame))
        visible = self._visible_columns(frame)
        projection = normalize_summary_projection(len(visible), column_projection)
        selected = [(visible[position], column_id) for position, column_id in projection]
        if not selected:
            return []

        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        # Equal counts keep first-occurrence order.
        row_id = self._row_id_column(frame) if getattr(frame, "row_id_order", False) else None
        if row_id is not None:
            first_source, first_position = "ow", _quote_ident(row_id)
        else:
            first_position = _quote_ident(_unique_internal(self._columns(frame), "__ow_position"))
            first_source = f"(SELECT *, row_number() OVER () AS {first_position} FROM ow) AS ow_positions"
        summaries: list[dict[str, Any]] = []
        with self._terminal_connection(frame) as (connection, source_sql):
            pending_histograms: list[tuple[dict[str, Any], float, float, list[str], int | None]] = []
            for column, column_id in selected:
                identifier = _quote_ident(column)
                raw_type = types[column]
                semantic_type = _semantic_type(raw_type)
                nan = _nan_predicate(identifier, raw_type)
                valid = _valid_predicate(identifier, raw_type)
                metric_fields = [
                    ("total_count", "system.main.count(*)"),
                    ("null_count", f"system.main.count(*) FILTER (WHERE {identifier} IS NULL)"),
                    ("nan_count", f"system.main.count(*) FILTER (WHERE {nan})"),
                    ("distinct_count", f"system.main.count(DISTINCT {identifier}) FILTER (WHERE {valid})"),
                ]
                if semantic_type == "string":
                    text_length = f"system.main.length(CAST({identifier} AS VARCHAR))"
                    metric_fields.extend(
                        [
                            ("empty_count", f"system.main.count(*) FILTER (WHERE {valid} AND {text_length} = 0)"),
                            ("minimum_length", f"system.main.min({text_length}) FILTER (WHERE {valid})"),
                            ("maximum_length", f"system.main.max({text_length}) FILTER (WHERE {valid})"),
                            ("mean_length", f"system.main.avg({text_length}) FILTER (WHERE {valid})"),
                        ]
                    )
                elif semantic_type in {"integer", "float", "decimal"}:
                    finite = _finite_predicate(identifier, raw_type)
                    # DuckDB raises instead of returning a non-finite variance.
                    std_input = (
                        f"{finite} AND system.main.abs({identifier}) < 1e100"
                        if raw_type in {"FLOAT", "DOUBLE"}
                        else valid
                    )
                    metric_fields.extend(
                        [
                            ("minimum", f"system.main.min({identifier}) FILTER (WHERE {valid})"),
                            ("maximum", f"system.main.max({identifier}) FILTER (WHERE {valid})"),
                            ("mean", f"system.main.avg({identifier}) FILTER (WHERE {valid})"),
                            ("median", f"system.main.median({identifier}) FILTER (WHERE {valid})"),
                            ("q1", f"system.main.quantile_cont({identifier}, 0.25) FILTER (WHERE {valid})"),
                            ("q3", f"system.main.quantile_cont({identifier}, 0.75) FILTER (WHERE {valid})"),
                            ("std", f"system.main.stddev_samp({identifier}) FILTER (WHERE {std_input})"),
                            ("std_excluded", f"system.main.count(*) FILTER (WHERE {valid} AND NOT ({std_input}))"),
                            ("sum", f"system.main.sum({identifier}) FILTER (WHERE {valid})"),
                            ("finite_minimum", f"system.main.min({identifier}) FILTER (WHERE {finite})"),
                            ("finite_maximum", f"system.main.max({identifier}) FILTER (WHERE {finite})"),
                            ("finite_count", f"system.main.count(*) FILTER (WHERE {finite})"),
                            (
                                "finite_distinct_count",
                                f"system.main.count(DISTINCT CAST({identifier} AS DOUBLE)) FILTER (WHERE {finite})",
                            ),
                        ]
                    )
                elif semantic_type == "boolean":
                    metric_fields.extend(
                        [
                            ("true_count", f"system.main.count(*) FILTER (WHERE {identifier} IS TRUE)"),
                            ("false_count", f"system.main.count(*) FILTER (WHERE {identifier} IS FALSE)"),
                        ]
                    )
                elif semantic_type in {"datetime", "date"}:
                    metric_fields.extend(
                        [
                            ("minimum", f"system.main.min({identifier}) FILTER (WHERE {identifier} IS NOT NULL)"),
                            ("maximum", f"system.main.max({identifier}) FILTER (WHERE {identifier} IS NOT NULL)"),
                        ]
                    )
                metric_query = f"SELECT {', '.join(expression for _name, expression in metric_fields)} FROM ow"
                if raw_type == "TIMESTAMP_NS":
                    metric_query = (
                        "SELECT "
                        + ", ".join(f"{expression} AS {_quote_ident(name)}" for name, expression in metric_fields)
                        + " FROM ow"
                    )
                    formatted_metrics = [
                        _duckdb_timestamp_ns_text(_quote_ident(name))
                        if name in {"minimum", "maximum"}
                        else _quote_ident(name)
                        for name, _expression in metric_fields
                    ]
                    metric_query = f"SELECT {', '.join(formatted_metrics)} FROM ({metric_query}) AS ow_metrics"
                metric_row = _execute_rows(connection, source_sql, metric_query)[0]
                metrics = dict(zip((name for name, _expression in metric_fields), metric_row, strict=True))
                total_count = int(metrics["total_count"] or 0)
                null_count = int(metrics["null_count"] or 0)
                nan_count = int(metrics["nan_count"] or 0)
                distinct_count = int(metrics["distinct_count"] or 0)
                output, map_cardinality = _duckdb_query_output(identifier, raw_type)
                count_name = (
                    _quote_ident(_unique_internal(self._columns(frame), "__ow_value_count"))
                    if output is not None or map_cardinality
                    else "value_count"
                )
                top_query = (
                    f"SELECT {identifier}, system.main.count(*) AS {count_name} FROM {first_source} "
                    f"WHERE {valid} GROUP BY {identifier} "
                    f"ORDER BY {count_name} DESC, system.main.min({first_position}) ASC LIMIT 10"
                )
                if output is not None or map_cardinality:
                    extra = f", system.main.cardinality({identifier})" if map_cardinality else ""
                    top_query = f"SELECT {output or identifier}, {count_name}{extra} FROM ({top_query}) AS ow_values"
                top_rows = _execute_rows(connection, source_sql, top_query)
                top_values = []
                for row in top_rows:
                    value, count = row[:2]
                    cell = _duckdb_query_cell(counted_value(value), raw_type, row[2] if map_cardinality else None)
                    item = {"value": cell["display"], "count": int(count)}
                    if raw_type == "TIMESTAMP_NS":
                        item["selectionValue"] = typed_cell_selection_value(cell, semantic_type)
                    top_values.append(item)
                summary: dict[str, Any] = {
                    "columnId": column_id,
                    "column": column,
                    "type": semantic_type,
                    "rawType": raw_type,
                    "totalCount": total_count,
                    "nullCount": null_count,
                    "nanCount": nan_count,
                    "distinctCount": distinct_count,
                    "topValues": top_values,
                }
                if semantic_type == "string":
                    text_summary: dict[str, int | float] = {"emptyCount": int(metrics["empty_count"] or 0)}
                    if metrics["minimum_length"] is not None:
                        text_summary.update(
                            {
                                "minLength": int(metrics["minimum_length"]),
                                "maxLength": int(metrics["maximum_length"]),
                                "meanLength": float(metrics["mean_length"]),
                            }
                        )
                    summary["text"] = text_summary
                    summary["visualization"] = categorical_visualization(
                        top_values, total_count - null_count - nan_count
                    )
                elif semantic_type in {"integer", "float", "decimal"}:
                    numeric_summary: dict[str, Any] = {
                        "min": _finite_float(metrics["minimum"]),
                        "max": _finite_float(metrics["maximum"]),
                        "mean": _finite_float(metrics["mean"]),
                        "median": _finite_float(metrics["median"]),
                        "q1": _finite_float(metrics["q1"]),
                        "q3": _finite_float(metrics["q3"]),
                        "std": _finite_float(metrics["std"]),
                    }
                    finite_count = int(metrics["finite_count"] or 0)
                    if metrics["std_excluded"]:
                        numeric_summary["std"] = None
                    if metrics["std_excluded"] and finite_count == total_count - null_count - nan_count > 1:
                        # Only huge finite values were excluded. A power-of-two scale is exact, and the
                        # squared-deviation total must stay finite as it does for Pandas and Polars.
                        magnitude = max(abs(float(metrics["finite_minimum"])), abs(float(metrics["finite_maximum"])))
                        scale = ldexp(1.0, frexp(magnitude)[1])
                        scaled = _execute_rows(
                            connection,
                            source_sql,
                            f"SELECT system.main.stddev_samp({identifier} / {scale!r}) "
                            f"FILTER (WHERE {_finite_predicate(identifier, raw_type)}) FROM ow",
                        )[0][0]
                        if scaled is not None:
                            std = float(scaled) * scale
                            if isfinite(std * std * (finite_count - 1)):
                                numeric_summary["std"] = std
                    native_sum = metrics["sum"]
                    if total_count - null_count - nan_count == 0:
                        native_sum = _duckdb_numeric_zero(semantic_type, raw_type)
                    numeric_summary.update(normalized_numeric_sum(native_sum, semantic_type))
                    if semantic_type in {"integer", "decimal"} and metrics["minimum"] is not None:
                        numeric_summary["exactMin"] = normalize_cell(metrics["minimum"])
                        numeric_summary["exactMax"] = normalize_cell(metrics["maximum"])
                    summary["numeric"] = {key: value for key, value in numeric_summary.items() if value is not None}
                    visualization, minimum, maximum, count_expressions, native_bin_count = _numeric_histogram_plan(
                        identifier,
                        raw_type,
                        minimum=metrics["finite_minimum"],
                        maximum=metrics["finite_maximum"],
                        finite_count=int(metrics["finite_count"] or 0),
                        distinct_count=int(metrics["finite_distinct_count"] or 0),
                    )
                    if visualization is not None:
                        summary["visualization"] = visualization
                    else:
                        pending_histograms.append((summary, minimum, maximum, count_expressions, native_bin_count))
                elif semantic_type == "boolean":
                    summary["visualization"] = {
                        "kind": "boolean",
                        "trueCount": int(metrics["true_count"] or 0),
                        "falseCount": int(metrics["false_count"] or 0),
                    }
                elif semantic_type in {"datetime", "date"}:
                    summary["visualization"] = datetime_visualization(metrics["minimum"], metrics["maximum"])
                else:
                    summary["visualization"] = categorical_visualization(
                        top_values, total_count - null_count - nan_count
                    )
                summaries.append(summary)
            if pending_histograms:
                histogram_expressions = [
                    expression
                    for _summary, _minimum, _maximum, expressions, _native_bin_count in pending_histograms
                    for expression in expressions
                ]
                histogram_row = _execute_rows(
                    connection,
                    source_sql,
                    f"SELECT {', '.join(histogram_expressions)} FROM ow",
                )[0]
                histogram_offset = 0
                for summary, minimum, maximum, expressions, native_bin_count in pending_histograms:
                    histogram_end = histogram_offset + len(expressions)
                    histogram_counts = _numeric_histogram_counts(
                        histogram_row[histogram_offset:histogram_end],
                        native_bin_count,
                    )
                    summary["visualization"] = numeric_visualization_from_bin_counts(
                        minimum,
                        maximum,
                        histogram_counts,
                    )
                    histogram_offset = histogram_end
        return summaries

    def analytics_values(
        self,
        frame: Any,
        projection: Sequence[tuple[int, str]],
        limit: int,
    ) -> dict[str, list[Any]]:
        frame = _unordered_rows(self.normalize(frame))
        visible = self._visible_columns(frame)
        bounded_limit = max(0, int(limit))
        selected: list[tuple[str, str]] = []
        for visible_position, column_id in projection:
            if (
                not isinstance(visible_position, int)
                or isinstance(visible_position, bool)
                or visible_position < 0
                or visible_position >= len(visible)
            ):
                raise EngineError("The selected column is unavailable for analysis.")
            selected.append((visible[visible_position], column_id))
        if not selected:
            return {}
        query = f"SELECT {', '.join(_quote_ident(name) for name, _column_id in selected)} FROM ow LIMIT {bounded_limit}"
        with self._terminal_connection(frame) as (connection, source_sql):
            rows = _execute_rows(connection, source_sql, query)
        columns: dict[str, list[Any]] = {column_id: [] for _name, column_id in selected}
        for row in rows:
            for index, (_name, column_id) in enumerate(selected):
                columns[column_id].append(row[index])
        return columns

    def health_samples(
        self,
        frame: Any,
        projection: Sequence[tuple[int, str]],
        limit: int,
    ) -> dict[str, list[Any]]:
        frame = _unordered_rows(self.normalize(frame))
        visible = self._visible_columns(frame)
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        bounded_limit = max(0, int(limit))
        samples: dict[str, list[Any]] = {}
        with self._terminal_connection(frame) as (connection, source_sql):
            for visible_position, column_id in projection:
                if (
                    not isinstance(visible_position, int)
                    or isinstance(visible_position, bool)
                    or visible_position < 0
                    or visible_position >= len(visible)
                ):
                    raise EngineError("The selected column is unavailable for analysis.")
                column = visible[visible_position]
                identifier = _quote_ident(column)
                valid = _valid_predicate(identifier, types[column])
                rows = _execute_rows(
                    connection,
                    source_sql,
                    f"SELECT {identifier} FROM ow WHERE {valid} LIMIT {bounded_limit}",
                )
                samples[column_id] = [row[0] for row in rows]
        return samples

    def missing_count(self, frame: Any, column_position: int) -> int:
        columns = self._visible_columns(frame)
        if (
            not isinstance(column_position, int)
            or isinstance(column_position, bool)
            or column_position < 0
            or column_position >= len(columns)
        ):
            raise EngineError("The selected column is unavailable for missing-value counting.")
        column = columns[column_position]
        raw_types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        identifier = _quote_ident(column)
        valid = _valid_predicate(identifier, raw_types[column])
        result = self._terminal_scalar(
            _unordered_rows(frame), f"SELECT system.main.count(*) FILTER (WHERE NOT ({valid})) FROM ow"
        )
        return int(result or 0)

    def header_stats(self, frame: Any) -> dict[str, Any]:
        frame = _unordered_rows(self.normalize(frame))
        visible = self._visible_columns(frame)
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        if not visible:
            rows = int(self._terminal_scalar(frame, "SELECT system.main.count(*) FROM ow") or 0)
            return {
                "missingCells": 0,
                "missingRows": 0,
                "duplicateRows": max(0, rows - 1),
                "missingValuesByColumn": [],
            }
        missing_expressions = [
            f"({_quote_ident(column)} IS NULL OR {_nan_predicate(_quote_ident(column), types[column])})"
            for column in visible
        ]
        missing_row_expression = " OR ".join(missing_expressions)
        group_columns = ", ".join(_quote_ident(column) for column in visible)
        group_count_column = _quote_ident(f"{INTERNAL_ROW_ID_PREFIX}header_group_count")
        # Exact duplicate detection already groups every visible value. Reuse
        # each group's multiplicity for the missing counts so the source is
        # executed once and only the final fixed-size aggregate reaches Python.
        grouped_source = (
            f"SELECT {group_columns}, system.main.count(*) AS {group_count_column} FROM ow GROUP BY {group_columns}"
        )
        projections = ", ".join(
            f"coalesce(system.main.sum({group_count_column}) FILTER (WHERE {expression}), 0)"
            for expression in missing_expressions
        )
        with self._terminal_connection(frame) as (connection, source_sql):
            if isinstance(frame, DuckDBSqlPlan):
                counts = _execute_rows(
                    connection,
                    source_sql,
                    f"SELECT {projections}, "
                    f"coalesce(system.main.sum({group_count_column}) FILTER (WHERE {missing_row_expression}), 0), "
                    f'coalesce(system.main.sum(system.main."-"({group_count_column}, 1)), 0) '
                    f"FROM ({grouped_source}) AS groups",
                )[0]
            else:
                # Live notebook relations execute on the user's connection.
                # Retain the two-query shape instead of changing its settings.
                missing_projections = ", ".join(
                    f"system.main.count(*) FILTER (WHERE {expression})" for expression in missing_expressions
                )
                missing_counts = _execute_rows(
                    connection,
                    source_sql,
                    f"SELECT {missing_projections}, "
                    f"system.main.count(*) FILTER (WHERE {missing_row_expression}) FROM ow",
                )[0]
                duplicate_rows = int(
                    _execute_scalar(
                        connection,
                        source_sql,
                        'SELECT coalesce(system.main.sum(system.main."-"(group_count, 1)), 0) FROM '
                        f"(SELECT system.main.count(*) AS group_count FROM ow GROUP BY {group_columns}) AS groups",
                    )
                    or 0
                )
                counts = (*missing_counts, duplicate_rows)
        per_column = [int(value or 0) for value in counts[:-2]]
        return {
            "missingCells": sum(per_column),
            "missingRows": int(counts[-2] or 0),
            "duplicateRows": int(counts[-1] or 0),
            "missingValuesByColumn": [
                {"column": column, "count": count} for column, count in zip(visible, per_column, strict=True)
            ],
        }

    def column_values(
        self, frame: Any, column: str, search: str | None = None, limit: int = 100
    ) -> tuple[list[dict[str, Any]], bool]:
        frame = _unordered_view(self.normalize(frame))
        visible = self._visible_columns(frame)
        if column not in visible:
            raise EngineError(f"Unknown DuckDB column: {column}")
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        column_type = _semantic_type(types[column])
        raw_type = types[column]
        identifier = _quote_ident(column)
        conditions = [_valid_predicate(identifier, types[column])]
        label = _duckdb_display_text(identifier, raw_type)
        if column_type == "float":
            # Counting merges signed zeros under the label 0.0.
            label = f"CASE WHEN {identifier} = 0 THEN '0.0' ELSE {label} END"
        match = None
        if search:
            needle = str(search).translate(_ASCII_TO_LOWER)
            text = label
            if column_type == "datetime":
                # Labels separate the time with ISO T; either separator finds them.
                # A T inside a word, as in infinity, stays literal.
                needle = re.sub(r"(?<![a-z])t(?![a-z])", " ", needle)
                text = f"system.main.replace({text}, 'T', ' ')"
            match = (
                f"system.main.contains(system.main.translate({text}, "
                f"{_sql_literal(_ASCII_UPPER)}, {_sql_literal(_ASCII_LOWER)}), {_sql_literal(needle)})"
            )
        output, map_cardinality = _duckdb_query_output(identifier, raw_type)
        count_name = (
            _quote_ident(_unique_internal(self._columns(frame), "__ow_value_count"))
            if output is not None or map_cardinality
            else "value_count"
        )
        order = label if column_type in {"float", "duration"} else f"CAST({identifier} AS VARCHAR)"
        if raw_type == "TIMESTAMP_NS":
            order = identifier
        ranking = f"ORDER BY {count_name} DESC, {order} ASC LIMIT {int(limit) + 1}"
        spell_groups = match is not None and (raw_type == "FLOAT" or column_type in {"datetime", "duration"})
        if match is not None and not spell_groups:
            conditions.append(match)
        query = (
            f"SELECT {identifier}, system.main.count(*) AS {count_name} FROM ow "
            f"WHERE {' AND '.join(conditions)} GROUP BY {identifier}"
        )
        if spell_groups:
            # Spelling these types costs more than grouping, so each distinct value is spelled once.
            query = f"WITH ow_groups AS MATERIALIZED ({query}) SELECT * FROM ow_groups WHERE {match} {ranking}"
        else:
            query = f"{query} {ranking}"
        if output is not None or map_cardinality:
            extra = f", system.main.cardinality({identifier})" if map_cardinality else ""
            query = f"SELECT {output or identifier}, {count_name}{extra} FROM ({query}) AS ow_values"
        rows = self._terminal_rows(frame, query)
        values = []
        for row in rows[:limit]:
            value, count = row[:2]
            cell = _duckdb_query_cell(counted_value(value), raw_type, row[2] if map_cardinality else None)
            item: dict[str, Any] = {"value": cell["display"], "count": int(count)}
            selection = typed_cell_selection_value(cell, column_type)
            item["selectionValue"] = selection
            values.append(item)
        return values, len(rows) > limit

    def view_row_position(self, frame: Any, model: Mapping[str, Any], view: Any, row: int) -> int:
        if not model.get("filters") and not model.get("sort"):
            return row
        source = self.normalize(frame)
        position = _quote_ident(_unique_internal(self._columns(source), "__ow_find_position"))
        numbered = self._relation(source, f"SELECT *, row_number() OVER () AS {position} FROM ow")
        located = self._terminal_rows(
            self.apply_filter_model(numbered, model), f"SELECT {position} FROM ow LIMIT 1 OFFSET {int(row)}"
        )
        if not located:
            raise EngineError("The Find match is no longer in the view. Search again.")
        return int(located[0][0]) - 1

    def find_masks(self, frame: Any, positions: Sequence[int], query: FindQuery) -> list[Any | None]:
        frame = self.normalize(frame)
        visible = self._visible_columns(frame)
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        matches = {}
        for index, position in enumerate(positions):
            column = visible[position]
            match = (
                _duckdb_find_match(_quote_ident(column), types[column], query)
                if query.could_match(_semantic_type(types[column]))
                else None
            )
            if match is not None:
                matches[index] = match
        masks: list[Any | None] = [None] * len(positions)
        if not matches:
            return masks
        total = int(self._terminal_scalar(_unordered_rows(frame), "SELECT system.main.count(*) FROM ow") or 0)
        if total == 0:
            return masks
        position = _quote_ident(_unique_internal(self._columns(frame), "__ow_find_position"))
        # Each bitstring marks matching rows in view order and is null when none match.
        aggregates = ", ".join(
            f"CAST(system.main.bitstring_agg({position}, 1, {total}) FILTER (WHERE {match}) AS VARCHAR)"
            for match in matches.values()
        )
        (row,) = self._terminal_rows(
            frame, f"SELECT {aggregates} FROM (SELECT *, row_number() OVER () AS {position} FROM ow) AS ow_find"
        )
        for index, bits in zip(matches, row, strict=True):
            if bits is not None:
                masks[index] = bits.encode("ascii")
        return masks

    def apply_transform(self, frame: Any, step: Mapping[str, Any]) -> Any:
        result = self._apply_step(frame, step)
        if (
            getattr(frame, "row_id_order", False)
            and step["kind"] in _ROW_ORDER_KINDS
            and isinstance(result, DuckDBSqlPlan)
            and self._row_id_column(result) == self._row_id_column(frame)
        ):
            return replace(result, row_id_order=True)
        return result

    def _apply_step(self, frame: Any, step: Mapping[str, Any]) -> Any:
        self._assert_cleaning_supported()
        frame = self.normalize(frame)
        kind = str(step["kind"])
        params = step["params"]
        if kind == "sortRows":
            rules = [{**rule, "column": bound_column_name(rule["column"], kind)} for rule in params["rules"]]
            plan = self.apply_filter_model(frame, {"filters": [], "sort": rules})
            if not isinstance(plan, DuckDBSqlPlan):
                return plan
            # Profiles still read the sorted rows, where the new order breaks ties between equal counts.
            return replace(plan, unordered_rows_sql=_unordered_rows(frame).sql)
        if kind == "sliceRows":
            return self._slice_rows(frame, params)
        if kind == "combineColumns":
            return self._combine_columns(frame, params)
        if kind == "joinTables":
            return self._join_tables(frame, params)
        if kind == "appendFile":
            return self._append_file(frame, params)
        if kind == "filterRows":
            return self.apply_filter_model(frame, _bound_duckdb_filter_model(params["filterModel"]))
        if kind == "expression":
            columns = self._columns(frame)
            if params["newColumn"] in columns:
                raise EngineError("Expression output collides with an existing column.")
            expression, _ = _duckdb_expression_sql(
                frame, self._columns(frame), frame.types, params["expression"], params["resultType"]
            )
            target_type = {"float": "DOUBLE", "string": "VARCHAR", "boolean": "BOOLEAN"}[params["resultType"]]
            return self._assign(frame, params["newColumn"], f"CAST(({expression}) AS {target_type})")
        if kind == "conditionalColumn":
            column = bound_column_name(params["column"], kind)
            columns = self._columns(frame)
            raw_type = str(frame.types[columns.index(column)])
            if _semantic_type(raw_type) != params["columnType"]:
                raise EngineError("Conditional column input type no longer matches its declared type.")
            if params["newColumn"] in columns:
                raise EngineError("Conditional column output collides with an existing column.")
            identifier = _quote_ident(column)
            mask = _predicate_expression(identifier, params["predicate"], params["columnType"])
            dtype = "VARCHAR" if params["resultType"] == "string" else "BOOLEAN"
            arms = {
                key: f"CAST({_sql_literal(params[key])} AS {dtype})"
                for key in ("trueValue", "falseValue", "missingValue")
            }
            expression = f"CASE WHEN {mask} THEN {arms['trueValue']} ELSE {arms['falseValue']} END"
            if params["predicate"]["operator"] not in {"isNull", "isNotNull", "isNaN", "isNotNaN"}:
                expression = (
                    f"CASE WHEN {_valid_predicate(identifier, raw_type)} THEN {expression} "
                    f"ELSE {arms['missingValue']} END"
                )
            return self._assign(frame, params["newColumn"], expression)
        if kind == "dropMissingRows":
            columns = (
                [bound_column_name(column, kind) for column in params["columns"]] if params.get("columns") else None
            )
            return self._drop_missing(frame, columns, params.get("how", "any"))
        if kind == "fillMissingValues":
            for reference in selected_bound_columns(params, kind):
                frame = self._fill_missing(
                    frame,
                    bound_column_name(reference, kind),
                    params["replacement"],
                )
            return frame
        if kind == "markDuplicates":
            columns = [bound_column_name(column, kind) for column in params["columns"]]
            return self._mark_duplicates(frame, columns, params["newColumn"])
        if kind == "dropDuplicates":
            columns = (
                [bound_column_name(column, kind) for column in params["columns"]] if params.get("columns") else None
            )
            return self._drop_duplicates(frame, columns, params.get("keep", "first"))
        if kind == "selectColumns":
            row_id = self._row_id_column(frame)
            columns = [bound_column_name(value, kind) for value in params["columns"]]
            selected = [*([row_id] if row_id else []), *columns]
            return self._relation(frame, f"SELECT {_identifier_list(selected)} FROM ow")
        if kind == "dropColumns":
            columns = [bound_column_name(value, kind) for value in params["columns"]]
            return self._relation(frame, f"SELECT * EXCLUDE ({_identifier_list(columns)}) FROM ow")
        if kind == "renameColumn":
            column = bound_column_name(params["column"], kind)
            return self._relation(
                frame,
                f"SELECT * RENAME ({_quote_ident(column)} AS {_quote_ident(params['newName'])}) FROM ow",
            )
        if kind == "cloneColumn":
            column = bound_column_name(params["column"], kind)
            return self._assign(frame, params["newName"], _quote_ident(column))
        if kind == "extractStructFields":
            try:
                projection = _duckdb_struct_field_projection(
                    self._columns(frame), frame.types, bound_column_name(params["column"], kind), params["fields"]
                )
            except ValueError as error:
                raise EngineError(str(error)) from error
            return self._relation(frame, f"SELECT {projection} FROM ow")
        if kind == "castColumn":
            target_type = _duckdb_cast_target(params["dtype"])
            for reference in selected_bound_columns(params, kind):
                column = bound_column_name(reference, kind)
                raw_type = str(frame.types[self._columns(frame).index(column)])
                if params["dtype"] in {"date", "datetime"}:
                    frame = self._assign(
                        frame,
                        column,
                        _duckdb_temporal_cast_expression(
                            _quote_ident(column), raw_type, target_type, params.get("inputFormat")
                        ),
                    )
                elif params["dtype"] == "string":
                    expression = (
                        _duckdb_interval_text(_quote_ident(column))
                        if raw_type == "INTERVAL"
                        else f"try_cast({_quote_ident(column)} AS {target_type})"
                    )
                    frame = self._assign(frame, column, expression)
                else:
                    try:
                        expression = _duckdb_scalar_cast_expression(_quote_ident(column), raw_type, params["dtype"])
                    except ValueError as error:
                        raise EngineError(str(error)) from error
                    frame = self._assign(frame, column, expression)
            return frame
        if kind == "formula":
            left = bound_column_name(params["leftColumn"], kind)
            if "terms" in params:
                expression = "ow." + _quote_ident(left)
                for term in formula_terms(params):
                    operator = term["operator"]
                    if "rightColumn" in term:
                        right = "ow." + _quote_ident(bound_column_name(term["rightColumn"], kind))
                    else:
                        right = _sql_literal(_duckdb_formula_scalar(term["value"]))
                    combined = _formula_expression(expression, right, operator)
                    if operator in {"add", "subtract", "multiply", "modulo"}:
                        types = self._relation(
                            frame,
                            f"SELECT {expression} AS l, {right} AS r, {combined} AS actual FROM ow",
                        ).types
                        combined = _guard_duckdb_integer_formula(
                            expression,
                            right,
                            operator,
                            types,
                            combined,
                        )
                    expression = combined
                return self._assign(frame, params["newColumn"], expression)
            right = (
                _quote_ident(bound_column_name(params["rightColumn"], kind))
                if params.get("rightColumn")
                else _sql_literal(_duckdb_formula_scalar(params["value"]))
            )
            expression = _formula_expression(_quote_ident(left), right, params["operator"])
            if params["operator"] in {"add", "subtract", "multiply", "modulo"}:
                types = self._relation(
                    frame,
                    f"SELECT {_quote_ident(left)} AS l, {right} AS r, {expression} AS actual FROM ow",
                ).types
                expression = _guard_duckdb_integer_formula(
                    "ow." + _quote_ident(left),
                    "ow." + right if params.get("rightColumn") else right,
                    params["operator"],
                    types,
                    expression,
                )
            return self._assign(frame, params["newColumn"], expression)
        if kind == "textLength":
            column = bound_column_name(params["column"], kind)
            return self._assign(
                frame,
                params["newColumn"],
                f"length(CAST({_quote_ident(column)} AS VARCHAR))",
            )
        if kind == "denseRank":
            column = bound_column_name(params["column"], kind)
            return self._dense_rank(frame, column, params["direction"], params["newColumn"])
        if kind == "oneHotEncode":
            native_params = {
                **params,
                "columns": [bound_column_name(column, kind) for column in params["columns"]],
            }
            return self._one_hot(frame, native_params)
        if kind == "multiLabelBinarize":
            native_params = {**params, "column": bound_column_name(params["column"], kind)}
            return self._multi_label(frame, native_params)
        if kind == "splitTextColumns":
            native_params = {**params, "column": bound_column_name(params["column"], kind)}
            return self._split_text_columns(frame, native_params)
        if kind == "pivotLonger":
            selected = [bound_column_name(column, kind) for column in params["columns"]]
            outputs = [params["labelColumn"], params["valueColumn"]]
            columns = self._columns(frame)
            _ensure_duckdb_pivot_output_columns_available(columns, outputs)
            types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
            if any(types[name] != types[selected[0]] for name in selected[1:]):
                raise EngineError("Pivot-longer columns must have one exactly compatible DuckDB type.")
            source_plan = self.normalize(frame)
            row_id = self._row_id_column(source_plan)
            stride: int | None = None
            if (
                row_id is not None
                and isinstance(source_plan, DuckDBSqlPlan)
                and source_plan.row_id_order
                and self._database_connection is None
            ):
                identifier = _quote_ident(row_id)
                row_count, first_id, last_id = self._terminal_rows(
                    _unordered_rows(source_plan),
                    f"SELECT system.main.count(*), min({identifier}), max({identifier}) FROM ow",
                )[0]
                stride = 0 if last_id is None else int(last_id) + 1
                if first_id is not None and (int(first_id) < 0 or len(selected) * stride >= 2**63):
                    stride = None
            else:
                row_count = self.shape(frame)["rows"]
            if row_count is None:
                raise EngineError("Pivot longer requires an exact input row count before execution.")
            try:
                checked_pivot_longer_row_count(row_count, len(selected))
            except PivotLongerContractError as error:
                raise EngineError(str(error)) from error
            visible = self._visible_columns(frame)
            unselected = [name for name in visible if name not in set(selected)]
            reserved = [*columns, *outputs]
            label_value = [
                (
                    f"{_sql_literal(selected_name)} AS {_quote_ident(params['labelColumn'])}",
                    f"{_quote_ident(selected_name)} AS {_quote_ident(params['valueColumn'])}",
                )
                for selected_name in selected
            ]
            if stride is not None:
                identifier = _quote_ident(str(row_id))
                # Rows already read in ascending row-ID order give each output row its position arithmetically,
                # so the result sorts once and needs no numbering window before or after the pivot.
                ordinal_name = _unique_internal(reserved, "__ow_pivot_row")
                ordinal = _quote_ident(ordinal_name)
                rows = (
                    "SELECT * FROM ("
                    + " UNION ALL ".join(
                        "SELECT "
                        + ", ".join(
                            [
                                *(_quote_ident(name) for name in unselected),
                                *pair,
                                f"{identifier} + {index * stride} AS {ordinal}",
                            ]
                        )
                        + " FROM ow"
                        for index, pair in enumerate(label_value)
                    )
                    + ")"
                )
                ordered = f"{rows} ORDER BY {ordinal}"
                plan = self._relation(frame, f"SELECT * EXCLUDE ({ordinal}) FROM ({ordered})")
                return replace(
                    plan,
                    ordinal_sql=_compose_sql(source_plan.sql, ordered),
                    ordinal=ordinal_name,
                    unordered_rows_sql=_compose_sql(source_plan.sql, f"SELECT * EXCLUDE ({ordinal}) FROM ({rows})"),
                    unordered_ordinal_sql=_compose_sql(source_plan.sql, rows),
                )
            source_order = _unique_internal(reserved, "__ow_pivot_source_order")
            pivot_order = _unique_internal([*reserved, source_order], "__ow_pivot_selected_order")
            # The private row identity belongs to the source capture, so it may
            # no longer describe the current relation order after an earlier
            # committed sort. Pivoting creates fresh row identities anyway;
            # derive this transient ordinal from the current relation so live
            # execution preserves the same order as generated code.
            source = "SELECT *, row_number() OVER () - 1 AS " + _quote_ident(source_order) + " FROM ow"
            branches = []
            for ordinal, pair in enumerate(label_value):
                projections = [*(_quote_ident(name) for name in unselected)]
                projections.extend((*pair, f"{ordinal} AS {_quote_ident(pivot_order)}", _quote_ident(source_order)))
                branches.append("SELECT " + ", ".join(projections) + " FROM pivot_source")
            query = (
                "WITH pivot_source AS ("
                + source
                + "), pivot_rows AS ("
                + " UNION ALL ".join(branches)
                + ") SELECT * EXCLUDE ("
                + _identifier_list([pivot_order, source_order])
                + ") FROM pivot_rows ORDER BY "
                + _identifier_list([pivot_order, source_order])
            )
            return self._relation(frame, query)
        if kind == "pivotWider":
            identifiers, output_values, output_names, identifier_expressions = self._validate_pivot_wider(frame, params)
            names_from = bound_column_name(params["namesFrom"], kind)
            values_from = bound_column_name(params["valuesFrom"], kind)
            columns = self._columns(frame)
            types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
            reserved = [*columns, *output_names]
            source_order = _unique_internal(reserved, "__ow_pivot_wider_source_order")
            reserved.append(source_order)
            group_marker = _unique_internal(reserved, "__ow_pivot_wider_group")
            reserved.append(group_marker)
            identifier_keys = []
            for index, _identifier in enumerate(identifiers):
                key = _unique_internal(reserved, f"__ow_pivot_wider_identifier_{index}")
                reserved.append(key)
                identifier_keys.append(key)
            names_key_name = _unique_internal(reserved, "__ow_pivot_wider_names_key")
            names_key = _case_sensitive_group_value(f"CAST({_quote_ident(names_from)} AS VARCHAR)", "VARCHAR")
            group_columns = identifier_keys or [group_marker]
            source_projection = "*"
            if identifier_expressions:
                source_projection += ", " + ", ".join(
                    f"{expression} AS {_quote_ident(key)}"
                    for expression, key in zip(identifier_expressions, identifier_keys, strict=True)
                )
            source_projection += f", {names_key} AS {_quote_ident(names_key_name)}"
            if not identifiers:
                source_projection += f", 0 AS {_quote_ident(group_marker)}"
            source_projection += f", row_number() OVER () - 1 AS {_quote_ident(source_order)}"
            projections = [
                "first(CASE WHEN "
                + _valid_predicate(_quote_ident(name), types[name])
                + " THEN "
                + _quote_ident(name)
                + " ELSE NULL END ORDER BY "
                + _quote_ident(source_order)
                + ") AS "
                + _quote_ident(name)
                for name in identifiers
            ]
            projections.extend(
                (
                    "first("
                    + _quote_ident(values_from)
                    + ") FILTER (WHERE "
                    + _quote_ident(names_key_name)
                    + " = encode("
                    + _sql_literal(key_value)
                    + ")"
                    + ") AS "
                    + _quote_ident(output_name)
                )
                for key_value, output_name in zip(output_values, output_names, strict=True)
            )
            projections.append(f"min({_quote_ident(source_order)}) AS {_quote_ident(source_order)}")
            select_list = ", ".join(projections)
            query = (
                f"WITH pivot_source AS (SELECT {source_projection} FROM ow), pivot_rows AS ("
                f"SELECT {select_list} FROM pivot_source GROUP BY {_identifier_list(group_columns)}"
                f") SELECT * EXCLUDE ({_quote_ident(source_order)}) FROM pivot_rows "
                f"ORDER BY {_quote_ident(source_order)}"
            )
            return self._relation(frame, query)
        if kind == "extractRegexGroup":
            column = bound_column_name(params["column"], kind)
            _ensure_duckdb_output_columns_available(self._columns(frame), [params["newColumn"]], "Regex extraction")
            source = f"CAST({_quote_ident(column)} AS VARCHAR)"
            oversized = self._terminal_scalar(
                frame,
                f"SELECT coalesce(bool_or(length({source}) > {MAX_PORTABLE_REGEX_TEXT_CODE_POINTS} OR "
                f"octet_length(encode({source})) > {MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES}), FALSE) FROM ow",
            )
            if bool(oversized):
                raise EngineError(PORTABLE_REGEX_TEXT_LIMIT_MESSAGE)
            expression = _regex_extract_expression(column, params["pattern"], params["group"])
            return self._assign(frame, params["newColumn"], expression)
        if kind == "lookupColumns":
            keys = [(bound_column_name(key["column"], kind), key["lookupColumn"]) for key in params["keys"]]
            outputs = [(column["lookupColumn"], column["newColumn"]) for column in params["columns"]]
            names = tuple(dict.fromkeys([name for _, name in keys] + [name for name, _ in outputs]))
            lookup_sql = self._lookup_source(params["file"]["path"], params["file"]["format"], names)
            frame = self.normalize(frame)
            ordered = getattr(frame, "row_id_order", False)
            try:
                return _duckdb_lookup_columns(
                    frame,
                    self._columns(frame),
                    [str(item) for item in frame.types],
                    params["file"]["path"],
                    lookup_sql,
                    keys,
                    outputs,
                    self._relation,
                    self._terminal_rows,
                    self._row_id_column(frame) if ordered else None,
                )
            except ValueError as error:
                raise EngineError(str(error)) from error
        if kind == "replaceMatches":
            for reference in params["columns"]:
                try:
                    frame = _duckdb_replace_matches(
                        frame,
                        self._columns(frame),
                        [str(item) for item in frame.types],
                        bound_column_name(reference, kind),
                        params["find"],
                        params["matchCase"],
                        params["replacement"],
                        params["wholeCell"],
                        params.get("row"),
                        self._relation,
                        self._terminal_rows,
                    )
                except ValueError as error:
                    raise EngineError(str(error)) from error
            return frame
        if kind in {"findReplace", "stripText", "splitText", "capitalizeText", "lowerText", "upperText"}:
            references = (
                selected_bound_columns(params, kind)
                if kind in {"stripText", "capitalizeText", "lowerText", "upperText"}
                else [params["column"]]
            )
            for reference in references:
                native_params = {**params, "column": bound_column_name(reference, kind)}
                if kind == "stripText" and native_params.get("characters") is None:
                    native_params["characters"] = DEFAULT_STRIP_CHARACTERS
                frame = self._text_transform(frame, kind, native_params)
            return frame
        if kind == "minMaxScale":
            column = bound_column_name(params["column"], kind)
            return self._min_max(frame, column, params.get("newColumn", column))
        if kind in {"roundNumber", "floorNumber", "ceilNumber"}:
            references = selected_bound_columns(params, kind) if kind == "roundNumber" else [params["column"]]
            for reference in references:
                column = bound_column_name(reference, kind)
                target = params.get("newColumn", column)
                value = _quote_ident(column)
                if kind == "roundNumber":
                    decimals = int(params.get("decimals", 0))
                    raw_type = str(frame.types[self._columns(frame).index(column)])
                    expression = _duckdb_round_exact_expression(value, raw_type, decimals)
                    if expression is None:
                        expression = _duckdb_round_expression(f"try_cast({value} AS DOUBLE)", decimals)
                else:
                    raw_type = str(frame.types[self._columns(frame).index(column)]).upper()
                    if raw_type in {
                        "TINYINT",
                        "SMALLINT",
                        "INTEGER",
                        "BIGINT",
                        "HUGEINT",
                        "UTINYINT",
                        "USMALLINT",
                        "UINTEGER",
                        "UBIGINT",
                        "UHUGEINT",
                    }:
                        expression = value
                    else:
                        if re.fullmatch(r"DECIMAL\(\d+,\s*\d+\)", raw_type) is None:
                            value = f"try_cast({value} AS DOUBLE)"
                        expression = f"{'floor' if kind == 'floorNumber' else 'ceil'}({value})"
                frame = self._assign(frame, target, expression)
            return frame
        if kind == "formatDatetime":
            column = bound_column_name(params["column"], kind)
            raw_type = str(frame.types[self._columns(frame).index(column)])
            return self._assign(
                frame,
                params.get("newColumn", column),
                _duckdb_datetime_format_expression(_quote_ident(column), raw_type, _sql_literal(params["format"])),
            )
        if kind in {
            "extractDatetimePart",
            "truncateDatetime",
            "dateDiff",
            "dateAdd",
            "convertTimezone",
        }:
            try:
                if kind == "dateDiff":
                    start = _quote_ident(bound_column_name(params["startColumn"], kind))
                    end = _quote_ident(bound_column_name(params["endColumn"], kind))
                    return self._assign(
                        frame,
                        str(params["newColumn"]),
                        _duckdb_date_diff_expression(start, end, params["unit"]),
                    )
                column = bound_column_name(params["column"], kind)
                raw_type = str(frame.types[self._columns(frame).index(column)])
                identifier = _quote_ident(column)
                if kind == "extractDatetimePart":
                    expression = _duckdb_datetime_part_expression(identifier, raw_type, params["part"])
                elif kind == "truncateDatetime":
                    expression = _duckdb_truncate_datetime_expression(identifier, raw_type, params["part"])
                elif kind == "dateAdd":
                    expression = _duckdb_date_add_expression(
                        identifier, raw_type, int(params["amount"]), params["unit"]
                    )
                else:
                    expression = _duckdb_convert_timezone_expression(
                        identifier, raw_type, _sql_literal(params["timezone"])
                    )
            except ValueError as error:
                raise EngineError(str(error)) from error
            return self._assign(frame, params.get("newColumn", column), expression)
        if kind == "windowFunction":
            try:
                query = _duckdb_window_function_query(
                    self._columns(frame),
                    [str(item) for item in frame.types],
                    str(params["function"]),
                    str(params["newColumn"]),
                    [bound_column_name(reference, kind) for reference in params["partitionBy"]],
                    [
                        (
                            bound_column_name(rule["column"], kind),
                            str(rule["direction"]),
                            str(rule["nulls"]),
                        )
                        for rule in params["orderBy"]
                    ],
                    column=bound_column_name(params["column"], kind) if "column" in params else None,
                    offset=int(params.get("offset", 1)),
                    window=int(params["window"]) if "window" in params else None,
                )
            except ValueError as error:
                raise EngineError(str(error)) from error
            return self._relation(frame, query)
        if kind == "binColumn":
            column = bound_column_name(params["column"], kind)
            target = str(params["newColumn"])
            if target in self._columns(frame):
                raise EngineError("Bin values output collides with an existing column.")
            try:
                expression = _duckdb_bin_column_expression(
                    self._columns(frame),
                    [str(item) for item in frame.types],
                    column,
                    str(params["method"]),
                    params,
                    lambda query: self._terminal_rows(frame, query),
                )
            except ValueError as error:
                raise EngineError(str(error)) from error
            return self._assign(frame, target, expression)
        if kind == "groupBy":
            return self._group_by(frame, _bound_duckdb_group_params(params))
        if kind == "byExample":
            self._validate_by_example_date_examples([step])
            return self._assign(frame, params["newColumn"], _by_example_expression(params["program"]))
        if kind == "customCode":
            return self._capture_custom_result(frame, str(params["code"]))
        if kind == "sqlQuery":
            try:
                query = validate_read_only_sql_query(params["query"])
            except SqlQueryError as error:
                raise EngineError(str(error)) from error
            return self._sql_query_relation(frame, query)
        raise EngineError(f"DuckDB does not implement transformation: {kind}")

    def _validate_by_example_date_examples(self, steps: Iterable[Mapping[str, Any]]) -> None:
        parameters = [
            step["params"]
            for step in steps
            if step["kind"] == "byExample"
            and step["params"]["program"]["kind"] == "datetimeFormat"
            and any(
                token in step["params"]["program"][field]
                for field in ("inputFormat", "outputFormat")
                for token in ("%B", "%b")
            )
        ]
        if not parameters:
            return

        import duckdb

        message = "DuckDB cannot reproduce these date examples. Use numeric month values or Custom Code."
        with self._tracked_connection() as connection:
            for params in parameters:
                program = params["program"]
                reference = program["input"]["column"]
                source_index = next(
                    index for index, column in enumerate(params["sourceColumns"]) if column["id"] == reference["id"]
                )
                values = ", ".join("(CAST(? AS VARCHAR))" for _ in params["examples"])
                query = (
                    f"SELECT {_by_example_expression(program)} FROM (VALUES {values}) "
                    f"AS ow_examples({_quote_ident(reference['name'])})"
                )
                inputs = [example["inputs"][source_index] for example in params["examples"]]
                try:
                    actual = connection.execute(query, inputs).fetchall()
                except (duckdb.InvalidInputException, duckdb.ConversionException, duckdb.OutOfRangeException):
                    raise EngineError(message) from None
                if actual != [(example["output"],) for example in params["examples"]]:
                    raise EngineError(message)

    def _validate_pivot_wider(
        self,
        frame: Any,
        params: Mapping[str, Any],
    ) -> tuple[list[str], list[str], list[str], list[str]]:
        source = self.normalize(frame)
        names_from = bound_column_name(params["namesFrom"], "pivotWider")
        values_from = bound_column_name(params["valuesFrom"], "pivotWider")
        output_values = [pivot_wider_key_value(output["key"], "pivotWider.outputs.key") for output in params["outputs"]]
        output_names = [str(output["name"]) for output in params["outputs"]]
        columns = self._columns(source)
        visible = self._visible_columns(source)
        identifiers = [name for name in visible if name not in {names_from, values_from}]
        output_keys = [portable_pivot_wider_name_key(name) for name in output_names]
        existing = {portable_pivot_wider_name_key(name): name for name in identifiers}
        addressable = [name.casefold() for name in output_names]
        existing_addressable = {name.casefold(): name for name in identifiers}
        if (
            len(set(output_keys)) != len(output_keys)
            or any(key in existing for key in output_keys)
            or len(set(addressable)) != len(addressable)
            or any(key in existing_addressable for key in addressable)
        ):
            raise EngineError("Pivot wider would create a DuckDB column name that is not uniquely addressable.")
        if any(is_internal_row_id_label(name) for name in output_names):
            raise EngineError("Pivot wider would create Open Wrangler's reserved private row-identity column.")
        types = dict(zip(columns, (str(item) for item in source.types), strict=True))
        if types[names_from].upper() != "VARCHAR" and not types[names_from].upper().startswith("ENUM("):
            raise EngineError("Pivot-wider namesFrom must be a DuckDB text or enum column.")
        identifier_expressions = [_duckdb_pivot_wider_identifier_expression(name, types[name]) for name in identifiers]
        names_key = _case_sensitive_group_value(f"CAST({_quote_ident(names_from)} AS VARCHAR)", "VARCHAR")
        allowed = ", ".join(f"encode({_sql_literal(value)})" for value in output_values)
        invalid = self._terminal_scalar(
            source,
            "SELECT 1 FROM ow WHERE "
            + _quote_ident(names_from)
            + " IS NULL OR "
            + names_key
            + " NOT IN ("
            + allowed
            + ") LIMIT 1",
        )
        if invalid is not None:
            raise EngineError("Pivot wider namesFrom values must be present and match one declared typed key.")
        reserved = list(columns)
        identifier_keys = []
        for index, _identifier in enumerate(identifiers):
            key = _unique_internal(reserved, f"__ow_pivot_wider_identifier_{index}")
            reserved.append(key)
            identifier_keys.append(key)
        names_key_name = _unique_internal(reserved, "__ow_pivot_wider_names_key")
        normalized_projection = ", ".join(
            [
                *(
                    f"{expression} AS {_quote_ident(key)}"
                    for expression, key in zip(identifier_expressions, identifier_keys, strict=True)
                ),
                f"{names_key} AS {_quote_ident(names_key_name)}",
            ]
        )
        duplicate_columns = [*identifier_keys, names_key_name]
        duplicate = self._terminal_scalar(
            source,
            f"WITH normalized AS (SELECT {normalized_projection} FROM ow) SELECT 1 FROM normalized GROUP BY "
            + _identifier_list(duplicate_columns)
            + " HAVING count(*) > 1 LIMIT 1",
        )
        if duplicate is not None:
            raise EngineError("Pivot wider found duplicate identifier-and-key rows; aggregation is not supported.")
        return identifiers, output_values, output_names, identifier_expressions

    def validate_transform_preflight(
        self,
        frame: Any,
        step: Mapping[str, Any],
        input_shape: SessionDataShape,
    ) -> None:
        if step.get("kind") == "pivotWider":
            self._validate_pivot_wider(frame, step["params"])
            return
        if step.get("kind") != "pivotLonger":
            return
        source = self.normalize(frame)
        params = step["params"]
        selected = [bound_column_name(column, "pivotLonger") for column in params["columns"]]
        columns = self._columns(source)
        _ensure_duckdb_pivot_output_columns_available(
            columns,
            [params["labelColumn"], params["valueColumn"]],
        )
        types = dict(zip(columns, (str(item) for item in source.types), strict=True))
        if any(types[name] != types[selected[0]] for name in selected[1:]):
            raise EngineError("Pivot-longer columns must have one exactly compatible DuckDB type.")

    def transform_warnings(self, step: Mapping[str, Any]) -> list[str]:
        if str(step.get("kind")) != "joinTables":
            return []
        return list(vars(self).get("_last_transform_warnings", []))

    def compile_plan(self, steps: Iterable[Mapping[str, Any]], *, function_name: str = "clean_data") -> str:
        from ._duckdb_generated_code import compile_duckdb_plan

        self._assert_cleaning_supported()
        return compile_duckdb_plan(
            steps,
            function_name=function_name,
            validate_by_example=self._validate_by_example_date_examples,
            by_example_expression=_by_example_expression,
            regex_extract_expression=_regex_extract_expression,
            round_expression=_duckdb_round_expression,
            formula_scalar=_duckdb_formula_scalar,
            lookup_reader=_duckdb_lookup_reader,
        )

    def compile_runnable_script(
        self,
        steps: Iterable[Mapping[str, Any]],
        *,
        source: Mapping[str, Any],
        row_axis_policy: str | None = None,
        result_schema: Sequence[Mapping[str, Any]] | None = None,
    ) -> str:
        from ..runnable_script import (
            assemble_python_script,
            default_runnable_csv_options,
            python_literal,
            runnable_dataset_options,
            runnable_source_format,
            runnable_source_options,
            validate_runnable_script_source,
        )

        validate_runnable_script_source(source)
        dataset_options = runnable_dataset_options(source)
        del row_axis_policy
        plan = list(steps)
        from ..append_file import validate_runnable_append_steps
        from ..join_tables import validate_runnable_join_steps

        validate_runnable_append_steps(plan)
        validate_runnable_join_steps(plan)
        clean_code = self.compile_plan(plan)
        self._assert_cleaning_supported()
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
        }

        top_level: list[str] = []
        memory_limit_line = ""
        if dataset_options is not None:
            dataset_glob = str(dataset_options["glob"])
            hive = bool(dataset_options["hivePartitioning"])
            if format_name == "parquet":
                read_dataset = (
                    "    relation = connection.read_parquet(files, hive_partitioning=" + python_literal(hive) + ")\n"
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
                    "    return connection.read_csv(files, delimiter="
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
            top_level.append(
                f'''def read_input(connection, path):
    """Read the {format_labels[format_name]} input through DuckDB with the session import options."""
    if path.suffix.lower() != "{suffix}":
        raise ValueError(f"Unsupported input file extension: {{path.suffix.lower()}}")
    return connection.read_csv(str(path), {", ".join(read_args)})'''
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
    if path.suffix.lower() not in {".jsonl", ".ndjson"}:
        raise ValueError(f"Unsupported input file extension: {path.suffix.lower()}")
    return connection.read_json(str(path), format="newline_delimited")'''
            )
        elif dataset_options is None:
            raise EngineError("DuckDB runnable scripts do not support Excel input.")

        quote_and_path_helpers = '''def quote_identifier(name):
    """Quote one DuckDB identifier."""
    return '"' + str(name).replace('"', '""') + '"'


def literal_file_path(path):
    """Escape a file path for DuckDB's native readers."""
    import os
    from glob import escape as escape_glob
    from pathlib import Path
    if os.name == "nt":
        if any(character in Path(path).anchor for character in "*?["):
            raise ValueError("DuckDB cannot read a Windows drive or share containing glob characters.")
        return escape_glob(path)
    if "\\\\" in path and any(character in path for character in "*?["):
        raise ValueError("DuckDB cannot read a Unix path containing both backslashes and glob characters.")
    if path.startswith("/"):
        end = path.find("/", len(path) - len(path.lstrip("/")))
        if end < 0:
            return path
        return path[:end] + escape_glob(path[end:])
    return escape_glob(path)'''
        if has_interval or special_parquet:
            top_level.append(quote_and_path_helpers)
            top_level.append(_DUCKDB_PARQUET_SCRIPT_HELPERS)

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
            top_level.append(_DUCKDB_INTERVAL_HELPER)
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
            arrow_fields[-1] = (name, _arrow_decimal(38, 0))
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
            arrow_fields[-1] = (name, _arrow_duration("us"))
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
            f"KV_METADATA {{{sql_literal(ARROW_SCHEMA_KEY)}: {sql_literal(metadata)}}})"
        )
    else:
        relation.write_parquet(str(path), use_tmp_file=False)'''
            )
            parquet_branch = "            write_parquet(connection, result, output_path)"
        else:
            parquet_branch = "            result.write_parquet(str(output_path), use_tmp_file=False)"

        clean_lines = (
            "        frame = read_input(connection, input_path)\n"
            "        result = clean_data(frame, connection=connection)"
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
        if has_interval or special_parquet:
            imports.extend(
                [
                    "import base64",
                    "import binascii",
                    "import struct",
                    "from functools import partial",
                ]
            )
        return assemble_python_script(
            description=f"Run this Open Wrangler cleaning plan on a {format_labels[format_name]} file.",
            imports=imports,
            top_level=top_level,
            clean_code=clean_code,
        )

    def export_data(
        self,
        frame: Any,
        path: str | os.PathLike[str],
        options: ExportOptions,
    ) -> None:
        self._assert_cleaning_supported()
        normalized = self.validate_export_options(options)
        format_name = normalized["format"]
        frame = self.normalize(frame)
        row_id = self._row_id_column(frame)
        query = "SELECT * FROM ow" if row_id is None else f"SELECT * EXCLUDE ({_quote_ident(row_id)}) FROM ow"
        try:
            with self._terminal_connection(frame) as (connection, source_sql):
                _write_relation_export(connection, _compose_sql(source_sql, query), path, normalized)
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(f"DuckDB {format_name} export failed: {error}") from error

    def validate_export_options(self, options: ExportOptions) -> dict[str, Any]:
        normalized = super().validate_export_options(options)
        if normalized["format"] == "csv":
            encoding = normalized["encoding"].lower().replace("_", "-")
            if encoding not in {"utf-8", "utf8"}:
                raise EngineError("DuckDB CSV export supports UTF-8 encoding only.")
            for field in ("delimiter", "quoteChar"):
                if len(normalized[field].encode("utf-8")) != 1:
                    raise EngineError(f"DuckDB CSV export {field} must encode as exactly one UTF-8 byte.")
        return normalized

    def _configure_connection(self, connection: Any) -> None:
        with self._lifecycle_lock:
            memory_limit_mb = self._dataset_memory_limit_mb
            spill_directory = self._dataset_spill_directory
        if memory_limit_mb is not None:
            connection.execute(f"SET memory_limit = {_sql_literal(f'{memory_limit_mb}MB')}")
        if spill_directory is not None:
            connection.execute(f"SET temp_directory = {_sql_literal(spill_directory.name)}")

    def _register_connection(self, connection: Any, request_id: str | None) -> None:
        with self._lifecycle_lock:
            self._active_connections.add(connection)
            if request_id is not None:
                self._request_connections.setdefault(request_id, set()).add(connection)

    def _unregister_connection(self, connection: Any, request_id: str | None) -> None:
        with self._lifecycle_lock:
            self._active_connections.discard(connection)
            if request_id is not None:
                connections = self._request_connections.get(request_id)
                if connections is not None:
                    connections.discard(connection)
                    if not connections:
                        self._request_connections.pop(request_id, None)

    @contextmanager
    def _tracked_connection(self) -> Iterator[Any]:
        request_id = active_request_id()
        if self._database_connection is not None:
            with self._database_query_lock:
                with self._lifecycle_lock:
                    if self._closed:
                        raise EngineError("The DuckDB engine is closed.")
                    connection = self._database_connection
                self._register_connection(connection, request_id)
                try:
                    yield connection
                finally:
                    self._unregister_connection(connection, request_id)
            return
        with self._lifecycle_lock:
            if self._closed:
                raise EngineError("The DuckDB engine is closed.")
        connection = _connect()
        try:
            self._configure_connection(connection)
            self._load_required_extensions(connection)
        except Exception as error:
            connection.close()
            if isinstance(error, EngineError):
                raise
            raise EngineError(self._redact(f"DuckDB could not configure the connection: {error}")) from error
        with self._lifecycle_lock:
            if self._closed:
                connection.close()
                raise EngineError("The DuckDB engine is closed.")
        self._register_connection(connection, request_id)
        failed = False
        try:
            yield connection
        except BaseException:
            failed = True
            raise
        finally:
            self._unregister_connection(connection, request_id)
            try:
                connection.close()
            except Exception:
                if not failed:
                    raise

    def _relation(self, frame: Any, query: str) -> Any:
        source = self.normalize(frame)
        if isinstance(source, DuckDBNotebookPlan):
            sql = _compose_sql(source.sql, query)
            try:
                column_names, type_names = source.owner.describe(sql)
            except EngineError:
                raise
            except _duckdb_runtime_errors() as error:
                raise EngineError(f"DuckDB query failed: {error}") from error
            return DuckDBNotebookPlan(source.owner, sql, column_names, type_names)
        return self._relation_from_sql(_compose_sql(source.sql, query), checkpoint=source.checkpoint)

    def _relation_from_sql(
        self, sql: str, *, checkpoint: _DuckDBCheckpoint | None = None, ordinal_sql: str | None = None
    ) -> DuckDBSqlPlan:
        try:
            with self._tracked_connection() as connection:
                if checkpoint is not None:
                    checkpoint.attach(connection)
                result = _snapshot_relation_factory(lambda: connection.sql(sql))
                return DuckDBSqlPlan(result.sql, result.column_names, result.type_names, checkpoint, ordinal_sql)
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(self._redact(f"DuckDB query failed: {error}")) from error

    @contextmanager
    def _terminal_connection(self, frame: Any) -> Iterator[tuple[Any, str]]:
        source = self.normalize(frame)
        if isinstance(source, DuckDBNotebookPlan):
            try:
                with source.owner.terminal() as terminal:
                    yield terminal, source.sql
                return
            except EngineError:
                raise
            except _duckdb_runtime_errors() as error:
                raise EngineError(self._redact(f"DuckDB query failed: {error}")) from error
        try:
            with self._tracked_connection() as connection:
                if source.checkpoint is not None:
                    source.checkpoint.attach(connection)
                yield connection, source.sql
        except EngineError:
            raise
        except _duckdb_runtime_errors() as error:
            raise EngineError(self._redact(f"DuckDB query failed: {error}")) from error

    def _report_query_progress(self, message: str, *, completed: int | None = None) -> None:
        if is_dataset_source(self.configured_source):
            report_progress("execute", message, completed=completed)

    def _terminal_rows(self, frame: Any, query: str) -> list[tuple[Any, ...]]:
        check_request_cancelled()
        self._report_query_progress("Executing DuckDB query")
        with self._terminal_connection(frame) as (connection, source_sql):
            rows = _execute_rows(connection, source_sql, query)
        self._report_query_progress(f"DuckDB returned {len(rows)} rows", completed=len(rows))
        return rows

    def _terminal_scalar(self, frame: Any, query: str) -> Any:
        check_request_cancelled()
        self._report_query_progress("Executing DuckDB query")
        with self._terminal_connection(frame) as (connection, source_sql):
            result = _execute_scalar(connection, source_sql, query)
        self._report_query_progress("DuckDB query completed")
        return result

    def _capture_custom_result(self, frame: Any, code: str) -> DuckDBSqlPlan:
        import duckdb

        if isinstance(frame, DuckDBNotebookPlan):
            raise EngineError("Custom Code is not available for DuckDB notebook relations.")
        checkpoint: _DuckDBCheckpoint | None = None
        accepted = False
        result: Any = None
        captured: Any = None
        namespace: dict[str, Any] = {"duckdb": duckdb}
        with capture_custom_code_output() as output:
            try:
                visible = self._visible_relation(frame)
                with self._terminal_connection(visible) as (connection, source_sql):
                    try:
                        result = execute_custom_code(code, connection.sql(source_sql), namespace)
                        if not isinstance(result, duckdb.DuckDBPyRelation):
                            raise EngineError(
                                append_custom_code_output(
                                    "Custom DuckDB code must assign a DuckDBPyRelation to result.", output
                                )
                            )
                        _validate_capture_columns(result)
                        columns = tuple(map(str, result.columns))
                        ordinal = INTERNAL_ROW_ID_PREFIX + uuid4().hex
                        captured = _materialize_native_relation(
                            connection,
                            result,
                            f'SELECT *, system.main."-"(row_number() OVER (), 1) AS {_quote_ident(ordinal)} FROM ow',
                        )
                        # Only this context is ours. A Custom-left transaction must
                        # not be committed just to persist its captured result.
                        try:
                            connection.execute("ROLLBACK")
                        except duckdb.TransactionException as error:
                            if str(error) != "TransactionContext Error: cannot rollback - no transaction is active":
                                raise
                        checkpoint = _DuckDBCheckpoint(
                            TemporaryDirectory(prefix="open-wrangler-duckdb-capture-"),
                            "__open_wrangler_capture_" + uuid4().hex,
                            ordinal,
                        )
                        connection.execute(
                            f"ATTACH {_sql_literal(checkpoint.path)} AS {_quote_ident(checkpoint.alias)} (TYPE DUCKDB)"
                        )
                        with _registered_native_relation(connection, captured) as alias:
                            connection.execute(
                                f"CREATE TABLE {_quote_ident(checkpoint.alias)}.main.rows AS "
                                f"SELECT * FROM {_quote_ident(alias)}"
                            )
                    except EngineError:
                        raise
                    except Exception as error:
                        raise EngineError(custom_code_error_message("DuckDB", error, output)) from None
                    finally:
                        namespace.clear()
                        result = captured = None
                # The Custom context has closed before any reader opens the file.
                ordinal_sql = (
                    f"SELECT * FROM {_quote_ident(checkpoint.alias)}.main.rows ORDER BY {_quote_ident(ordinal)}"
                )
                plan = self._relation_from_sql(
                    f"SELECT {_identifier_list(columns)} FROM ({ordinal_sql}) AS captured",
                    checkpoint=checkpoint,
                    ordinal_sql=ordinal_sql,
                )
                with self._lifecycle_lock:
                    if self._closed:
                        raise EngineError("The DuckDB engine is closed.")
                    self._checkpoints.add(checkpoint)
                accepted = True
                return plan
            except EngineError:
                raise
            except Exception as error:
                raise EngineError(custom_code_error_message("DuckDB", error, output)) from None
            finally:
                if not accepted and checkpoint is not None:
                    with suppress(Exception):
                        checkpoint.close()

    def _columns(self, frame: Any) -> list[str]:
        return self.normalize(frame).columns

    def _row_id_column(self, frame: Any) -> str | None:
        return next((column for column in self._columns(frame) if column.startswith(INTERNAL_ROW_ID_PREFIX)), None)

    def _visible_columns(self, frame: Any) -> list[str]:
        return [column for column in self._columns(frame) if not column.startswith(INTERNAL_ROW_ID_PREFIX)]

    def _visible_relation(self, frame: Any) -> Any:
        row_id = self._row_id_column(frame)
        if row_id is None:
            return frame
        return self._relation(frame, f"SELECT * EXCLUDE ({_quote_ident(row_id)}) FROM ow")

    def _sql_query_relation(self, frame: Any, query: str) -> Any:
        visible = self._visible_relation(frame)
        source_sql = visible.sql_query()
        composed = compose_duckdb_query(source_sql, query)
        if isinstance(visible, DuckDBNotebookPlan):
            try:
                column_names, type_names = visible.owner.describe(composed)
            except EngineError:
                raise
            except _duckdb_runtime_errors() as error:
                raise EngineError(self._redact(f"DuckDB SQL query failed: {error}")) from error
            return DuckDBNotebookPlan(visible.owner, composed, column_names, type_names)
        assert isinstance(visible, DuckDBSqlPlan)
        try:
            return self._relation_from_sql(composed, checkpoint=visible.checkpoint)
        except EngineError as error:
            message = str(error).removeprefix("DuckDB query failed: ")
            raise EngineError(self._redact(f"DuckDB SQL query failed: {message}")) from error

    def _slice_rows(self, frame: Any, params: Mapping[str, Any]) -> Any:
        mode = str(params["mode"])
        if mode == "first":
            return self._relation(frame, f"SELECT * FROM ow LIMIT {int(params['count'])}")
        size = int(self._terminal_scalar(frame, "SELECT count(*) FROM ow") or 0)
        if mode == "last":
            count = int(params["count"])
            offset = max(0, size - count)
            return self._relation(frame, f"SELECT * FROM ow LIMIT {size - offset} OFFSET {offset}")
        import math

        count = params.get("count")
        if count is not None:
            target = min(int(count), size)
        else:
            target = min(size, math.ceil(size * float(params["percentage"]) / 100))
        if target <= 0:
            return self._relation(frame, "SELECT * FROM ow WHERE FALSE")
        if target >= size:
            return frame
        used = {name.casefold() for name in self._columns(frame)}

        def unique(base: str) -> str:
            candidate = base
            while candidate.casefold() in used:
                candidate += "_"
            used.add(candidate.casefold())
            return candidate

        position = unique("__ow_slice_pos")
        position_sql = _quote_ident(position)
        seed = int(params["seed"])
        key_expression = _duckdb_slice_key_expression(position_sql, seed)
        if "stratifyColumn" not in params:
            key = unique("__ow_slice_key")
            key_sql = _quote_ident(key)
            query = (
                f"WITH indexed AS (SELECT *, row_number() OVER () AS {position_sql} FROM ow), "
                f"keyed AS (SELECT *, {key_expression} AS {key_sql} FROM indexed) "
                f"SELECT * EXCLUDE ({position_sql}, {key_sql}) FROM ("
                f"SELECT * FROM keyed ORDER BY {key_sql}, {position_sql} LIMIT {target}) "
                f"ORDER BY {position_sql}"
            )
            return self._relation(frame, query)
        stratify = bound_column_name(params["stratifyColumn"], "sliceRows")
        stratify_sql = _quote_ident(stratify)
        groups = self._terminal_rows(
            frame,
            f"SELECT {stratify_sql}, count(*), min({position_sql}) FROM "
            f"(SELECT *, row_number() OVER () AS {position_sql} FROM ow) AS indexed "
            f"GROUP BY {stratify_sql}",
        )
        sizes = [int(row[1]) for row in groups]
        firsts = [int(row[2]) for row in groups]
        quotas = _slice_row_quotas(sizes, firsts, target, size)
        clauses = " ".join(
            f"WHEN {stratify_sql} IS NOT DISTINCT FROM {_sql_literal(row[0])} THEN {quota}"
            for row, quota in zip(groups, quotas, strict=True)
        )
        rank = unique("__ow_slice_rank")
        rank_sql = _quote_ident(rank)
        query = (
            f"WITH indexed AS (SELECT *, row_number() OVER () AS {position_sql} FROM ow), "
            f"ranked AS (SELECT *, row_number() OVER (PARTITION BY {stratify_sql} "
            f"ORDER BY {key_expression}, {position_sql}) AS {rank_sql} FROM indexed) "
            f"SELECT * EXCLUDE ({position_sql}, {rank_sql}) FROM ranked "
            f"WHERE {rank_sql} <= CASE {clauses} ELSE 0 END ORDER BY {position_sql}"
        )
        return self._relation(frame, query)

    def _combine_columns(self, frame: Any, params: Mapping[str, Any]) -> Any:
        target = str(params["newColumn"])
        if any(name.casefold() == target.casefold() for name in self._columns(frame)):
            raise EngineError("Combine columns output collides with an existing column.")
        expressions = [
            f"CAST({_quote_ident(bound_column_name(reference, 'combineColumns'))} AS VARCHAR)"
            for reference in params["columns"]
        ]
        delimiter_sql = _sql_literal(str(params["delimiter"]))
        joined = f"concat_ws({delimiter_sql}, {', '.join(expressions)})"
        null_handling = params["nullHandling"]
        if null_handling == "skipNulls":
            expression = f"coalesce({joined}, '')"
        elif null_handling == "propagateNull":
            missing = " OR ".join(f"{expression} IS NULL" for expression in expressions)
            expression = f"CASE WHEN {missing} THEN NULL ELSE {joined} END"
        else:
            filled = ", ".join(f"coalesce({expression}, '')" for expression in expressions)
            expression = f"concat_ws({delimiter_sql}, {filled})"
        return self._relation(frame, f"SELECT *, {expression} AS {_quote_ident(target)} FROM ow")

    def _assign(self, frame: Any, target: str, expression: str) -> Any:
        modifier = (
            f"* REPLACE ({expression} AS {_quote_ident(target)})"
            if target in self._columns(frame)
            else f"*, {expression} AS {_quote_ident(target)}"
        )
        return self._relation(frame, f"SELECT {modifier} FROM ow")

    def _drop_missing(self, frame: Any, columns: Any, how: str) -> Any:
        selected = list(columns) if columns else self._visible_columns(frame)
        if not selected:
            return frame
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        valid = [_valid_predicate(_quote_ident(column), types[column]) for column in selected]
        operator = " AND " if how == "any" else " OR "
        return self._relation(frame, f"SELECT * FROM ow WHERE {operator.join(f'({item})' for item in valid)}")

    def _fill_missing(self, frame: Any, column: str, replacement: Mapping[str, Any]) -> Any:
        if replacement.get("kind") == "fallbackColumns":
            return self._fill_missing_from_columns(
                frame,
                column,
                [bound_column_name(fallback, "fillMissingValues") for fallback in replacement["columns"]],
            )
        if replacement.get("kind") == "directional":
            order_rules = [
                {
                    **rule,
                    "column": bound_column_name(rule["column"], "fillMissingValues"),
                }
                for rule in replacement["orderBy"]
            ]
            return self._fill_missing_directional(
                frame,
                column,
                order_rules,
                replacement["direction"],
                replacement.get("maxGap"),
            )
        if replacement.get("kind") == "groupedStatistic":
            return self._fill_missing_grouped_statistic(
                frame,
                column,
                [bound_column_name(key, "fillMissingValues") for key in replacement["keys"]],
                replacement["statistic"],
            )
        if replacement.get("kind") == "linearInterpolation":
            return self._fill_missing_linear_interpolation(
                frame,
                column,
                bound_column_name(replacement["coordinate"], "fillMissingValues"),
                replacement.get("maxGap"),
            )
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        raw_type = types[column]
        semantic_type = _semantic_type(raw_type)
        identifier = _quote_ident(column)
        valid = _valid_predicate(identifier, raw_type)
        missing = f"NOT ({valid})"

        if replacement.get("kind") == "mean":
            if semantic_type != "float":
                raise EngineError("Mean fill requires a floating-point column.")
            missing_count = int(self._terminal_scalar(frame, f"SELECT count(*) FILTER (WHERE {missing}) FROM ow"))
            if missing_count == 0:
                return frame
            positive_infinity = "CAST('Infinity' AS DOUBLE)"
            negative_infinity = "CAST('-Infinity' AS DOUBLE)"
            stats = self._terminal_rows(
                frame,
                (
                    f"SELECT count(*) FILTER (WHERE {valid} AND {identifier} = {positive_infinity}), "
                    f"count(*) FILTER (WHERE {valid} AND {identifier} = {negative_infinity}), "
                    f"max(abs({identifier})) FILTER (WHERE {valid} AND isfinite({identifier})) FROM ow"
                ),
            )[0]
            has_positive_infinity = int(stats[0]) > 0
            has_negative_infinity = int(stats[1]) > 0
            if has_positive_infinity and has_negative_infinity:
                raise EngineError("Cannot fill with the mean because positive and negative infinity make it undefined.")
            if has_positive_infinity:
                mean = float("inf")
            elif has_negative_infinity:
                mean = float("-inf")
            else:
                scale = stats[2]
                if scale is None:
                    raise EngineError(
                        "Cannot fill with the mean because the selected column has no present numeric values."
                    )
                scale = float(scale)
                if scale == 0:
                    mean = 0.0
                else:
                    scaled_mean = float(
                        self._terminal_scalar(
                            frame,
                            (
                                f"SELECT avg({identifier} / {_sql_literal(scale)}) "
                                f"FILTER (WHERE {valid} AND isfinite({identifier})) FROM ow"
                            ),
                        )
                    )
                    mean = max(-1.0, min(1.0, scaled_mean)) * scale
            replacement_sql = f"CAST({_sql_literal(mean)} AS {raw_type})"
            expression = f"CASE WHEN {missing} THEN {replacement_sql} ELSE {identifier} END"
            return self._assign(frame, column, expression)

        if replacement.get("kind") == "mostFrequent":
            missing_count = int(self._terminal_scalar(frame, f"SELECT count(*) FILTER (WHERE {missing}) FROM ow"))
            if missing_count == 0:
                return frame
            value_name = _unique_internal(self._columns(frame), "__ow_fill_value")
            count_name = _unique_internal([*self._columns(frame), value_name], "__ow_fill_count")
            winner_name = _unique_internal([*self._columns(frame), value_name, count_name], "__ow_fill_winner")
            ties_name = _unique_internal([*self._columns(frame), value_name, count_name, winner_name], "__ow_fill_ties")
            result = self._terminal_rows(
                frame,
                (
                    f"WITH counts AS (SELECT {identifier} AS {_quote_ident(value_name)}, "
                    f"count(*) AS {_quote_ident(count_name)} FROM ow WHERE {valid} GROUP BY {identifier}), "
                    f"winners AS (SELECT {_quote_ident(value_name)} FROM counts WHERE {_quote_ident(count_name)} = "
                    f"(SELECT max({_quote_ident(count_name)}) FROM counts)) "
                    f"SELECT any_value({_quote_ident(value_name)}) AS {_quote_ident(winner_name)}, "
                    f"count(*) AS {_quote_ident(ties_name)} FROM winners"
                ),
            )
            fill_value, tie_count = result[0]
            tie_count = int(tie_count)
            if tie_count == 0:
                raise EngineError("This column has no non-missing values. Choose a specific value.")
            if tie_count != 1:
                raise EngineError(
                    f"This column has no single most common value: {tie_count} values are tied. "
                    "Choose a specific value."
                )
            literal = _sql_literal(fill_value)
            expression = f"CASE WHEN {missing} THEN CAST({literal} AS {raw_type}) ELSE {identifier} END"
            return self._assign(frame, column, expression)

        if replacement.get("kind") == "median":
            if semantic_type == "float":
                median = self._terminal_scalar(
                    frame,
                    f"SELECT median({identifier}) FILTER (WHERE {valid}) FROM ow",
                )
                if median is None or (isinstance(median, float) and isnan(median)):
                    raise EngineError(
                        "Cannot fill with the median because the selected column has no present numeric values."
                    )
            else:
                count = int(self._terminal_scalar(frame, f"SELECT count(*) FROM ow WHERE {valid}"))
                if count == 0:
                    raise EngineError(
                        "Cannot fill with the median because the selected column has no present numeric values."
                    )
                offset = (count - 1) // 2
                limit = 2 if count % 2 == 0 else 1
                middle = self._terminal_rows(
                    frame,
                    f"SELECT {identifier} FROM ow WHERE {valid} ORDER BY {identifier} LIMIT {limit} OFFSET {offset}",
                )
                if len(middle) != limit:
                    raise EngineError("DuckDB could not retrieve the exact middle values for the median fill.")
                lower, upper = middle[0][0], middle[-1][0]
                if semantic_type == "integer":
                    median = exact_integer_median(lower, upper)
                elif semantic_type == "decimal":
                    precision, scale = _duckdb_decimal_spec(raw_type)
                    median = exact_decimal_median(lower, upper, precision, scale)
                else:
                    raise EngineError(f"Cannot calculate a numeric median for DuckDB type {raw_type}.")
            median_literal = _duckdb_decimal_literal(median) if semantic_type == "decimal" else _sql_literal(median)
            replacement_sql = f"CAST({median_literal} AS {raw_type})"
            expression = f"CASE WHEN {missing} THEN {replacement_sql} ELSE {identifier} END"
            return self._assign(frame, column, expression)

        fill_value = decode_fill_replacement(replacement)
        if semantic_type == "decimal":
            precision, scale = _duckdb_decimal_spec(raw_type)
            fill_value = decimal_at_scale(Decimal(fill_value), precision, scale)
        elif semantic_type == "datetime":
            fill_value = require_datetime_fill_awareness(fill_value, _duckdb_datetime_is_aware(raw_type))
        if semantic_type == "string" and replacement.get("kind") == "string":
            missing_count = int(self._terminal_scalar(frame, f"SELECT count(*) FILTER (WHERE {missing}) FROM ow"))
            if missing_count == 0:
                return frame
        literal = _duckdb_decimal_literal(fill_value) if isinstance(fill_value, Decimal) else _sql_literal(fill_value)
        if semantic_type == "unknown":
            expression = f"CASE WHEN {identifier} IS NULL THEN {literal} ELSE {identifier} END"
        elif semantic_type == "string" and replacement.get("kind") == "string":
            expression = f"CASE WHEN {missing} THEN CAST({literal} AS VARCHAR) ELSE CAST({identifier} AS VARCHAR) END"
        else:
            expression = f"CASE WHEN {missing} THEN CAST({literal} AS {raw_type}) ELSE {identifier} END"
        try:
            return self._assign(frame, column, expression)
        except EngineError as error:
            raise EngineError(
                f"The replacement value is incompatible with the selected DuckDB column: {error}"
            ) from error

    def _fill_missing_from_columns(self, frame: Any, target: str, fallbacks: list[str]) -> Any:
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        target_type = types[target]
        target_semantic = _semantic_type(target_type)
        output_type = target_type

        fallback_types = [types[column] for column in fallbacks]
        if target_semantic == "string" and any(raw_type != target_type for raw_type in fallback_types):
            # Probe only values that can win the ordered chain. Compatible
            # public strings can stay in a closed ENUM/UUID domain, while an
            # unused later fallback must not widen an exact no-op.
            probe_target = _quote_ident(target)
            probe_remaining = f"NOT ({_valid_predicate(probe_target, target_type)})"
            widening_predicates = []
            for fallback, raw_type in zip(fallbacks, fallback_types, strict=True):
                identifier = _quote_ident(fallback)
                valid = _valid_predicate(identifier, raw_type)
                if raw_type != target_type:
                    widening_predicates.append(
                        f"(({probe_remaining}) AND ({valid}) AND try_cast({identifier} AS {target_type}) IS NULL)"
                    )
                probe_remaining = f"({probe_remaining}) AND NOT ({valid})"
            widening = " OR ".join(widening_predicates)
            if widening and bool(self._terminal_scalar(frame, f"SELECT coalesce(bool_or({widening}), FALSE) FROM ow")):
                # VARCHAR is the explicit, lossless DuckDB text widening and
                # is visible in the draft schema before apply.
                output_type = "VARCHAR"
        if target_type.lower() in {"float", "real"} and any(
            raw_type.lower() == "double" for raw_type in fallback_types
        ):
            raise EngineError(
                "A DOUBLE fallback cannot be represented exactly in a FLOAT target. "
                "Convert the target column to DOUBLE first."
            )
        if target_semantic in {"decimal", "datetime"} and any(raw_type != target_type for raw_type in fallback_types):
            raise EngineError(
                f"DuckDB {target_semantic} fallback columns must use the exact target type {target_type}. "
                "Convert the columns to one exact type before filling."
            )

        target_identifier = _quote_ident(target)
        target_missing = f"NOT ({_valid_predicate(target_identifier, target_type)})"
        remaining = target_missing
        fallback_expressions = []
        for fallback, raw_type in zip(fallbacks, fallback_types, strict=True):
            identifier = _quote_ident(fallback)
            valid = _valid_predicate(identifier, raw_type)
            fallback_expressions.append(
                f"CASE WHEN ({remaining}) AND ({valid}) THEN CAST({identifier} AS {output_type}) "
                f"ELSE NULL::{output_type} END"
            )
            remaining = f"({remaining}) AND NOT ({valid})"
        fallback_value = f"coalesce({', '.join(fallback_expressions)})"
        expression = (
            f"CASE WHEN {target_missing} AND ({fallback_value}) IS NOT NULL THEN {fallback_value} "
            f"ELSE CAST({target_identifier} AS {output_type}) END"
        )
        try:
            return self._assign(frame, target, expression)
        except EngineError as error:
            raise EngineError(
                f"A fallback column is incompatible with the selected DuckDB target column: {error}"
            ) from error

    def _fill_missing_directional(
        self,
        frame: Any,
        target: str,
        order_rules: Sequence[Mapping[str, Any]],
        direction: str,
        max_gap: int | None,
    ) -> Any:
        columns = self._columns(frame)
        types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
        target_identifier = _quote_ident(target)
        valid = _valid_predicate(target_identifier, types[target])

        reserved = list(columns)
        original_name = _unique_internal(reserved, "__ow_directional_original")
        reserved.append(original_name)
        calculation_name = _unique_internal(reserved, "__ow_directional_calculation")
        reserved.append(calculation_name)
        previous_name = _unique_internal(reserved, "__ow_directional_previous")
        reserved.append(previous_name)
        next_name = _unique_internal(reserved, "__ow_directional_next")
        reserved.append(next_name)
        total_name = _unique_internal(reserved, "__ow_directional_total")
        reserved.append(total_name)
        candidate_name = _unique_internal(reserved, "__ow_directional_candidate")

        original = _quote_ident(original_name)
        calculation = _quote_ident(calculation_name)
        previous = _quote_ident(previous_name)
        following = _quote_ident(next_name)
        total = _quote_ident(total_name)
        candidate = _quote_ident(candidate_name)
        order_expressions = []
        for rule in order_rules:
            identifier = _quote_ident(rule["column"])
            expression = (
                f"CASE WHEN {_valid_predicate(identifier, types[rule['column']])} THEN {identifier} ELSE NULL END"
                if _is_float_type(types[rule["column"]])
                else identifier
            )
            order_expressions.append(
                f"{expression} {str(rule['direction']).upper()} NULLS {str(rule['nulls']).upper()}"
            )
        order = ", ".join(order_expressions)
        calculation_order = f"{order}, {original}"
        present_value = f"CASE WHEN {valid} THEN {target_identifier} ELSE NULL END"
        if direction == "forward":
            candidate_expression = (
                f"last_value({present_value} IGNORE NULLS) OVER (ORDER BY {calculation} "
                "ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)"
            )
        else:
            candidate_expression = (
                f"first_value({present_value} IGNORE NULLS) OVER (ORDER BY {calculation} "
                "ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)"
            )
        gap_size = f"coalesce({following}, {total} + 1) - coalesce({previous}, 0) - 1"
        eligible = f"NOT ({valid}) AND {candidate} IS NOT NULL"
        gap_windows = ""
        if max_gap is not None:
            eligible += f" AND ({gap_size}) <= {int(max_gap)}"
            # A descending running minimum is the following anchor; DuckDB evaluates a frame that
            # reaches the end of a large window far more slowly, and a window over every row just to
            # count them about as slowly as all the others together.
            gap_windows = (
                f"max(CASE WHEN {valid} THEN {calculation} END) OVER (ORDER BY "
                f"{calculation} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {previous}, "
                f"min(CASE WHEN {valid} THEN {calculation} END) OVER (ORDER BY {calculation} DESC "
                f"ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {following}, "
                f"(SELECT count(*) FROM ow) AS {total}, "
            )
        replacement = f"CASE WHEN {eligible} THEN {candidate} ELSE {target_identifier} END"
        temporary_names = [calculation_name, candidate_name]
        if max_gap is not None:
            temporary_names += [previous_name, next_name, total_name]
        stages = (
            f"ordered AS (SELECT *, row_number() OVER (ORDER BY {calculation_order}) AS {calculation} "
            "FROM numbered), "
            f"filled AS (SELECT *, {gap_windows}{candidate_expression} AS {candidate} FROM ordered)"
        )
        return self._restored_order_fill(
            frame,
            target,
            [rule["column"] for rule in order_rules],
            original_name,
            stages,
            replacement,
            temporary_names,
        )

    def _restored_order_fill(
        self,
        frame: Any,
        target: str,
        inputs: Sequence[str],
        original_name: str,
        stages: str,
        replacement: str,
        temporary_names: Sequence[str],
    ) -> Any:
        """Fill ``target`` with window ``stages`` whose last CTE is ``filled``, keeping the input row order."""

        original = _quote_ident(original_name)
        fallback = (
            f"WITH numbered AS (SELECT *, row_number() OVER () AS {original} FROM ow), {stages} "
            f"SELECT * EXCLUDE ({_identifier_list([original_name, *temporary_names])}) REPLACE ("
            f"{replacement} AS {_quote_ident(target)}) FROM filled ORDER BY {original}"
        )
        return self._stored_window_step(
            frame, fallback, [target, *inputs], original_name, stages, "filled", [(target, replacement)]
        )

    def _stored_window_step(
        self,
        frame: Any,
        fallback: str,
        inputs: Sequence[str],
        original_name: str,
        stages: str,
        result: str,
        outputs: Sequence[tuple[str, str]],
        keep: str | None = None,
    ) -> Any:
        """Run window ``stages`` over every row and keep the input row order.

        ``stages`` are the CTEs after ``numbered``, which holds ``inputs`` and numbers input rows as
        ``original_name``. Each ``(column, expression)`` output is selected from the ``result`` CTE, replacing an
        existing column or adding one, and ``keep`` optionally selects the rows that remain. Window output reaches
        a table writer on one thread, so file sessions run the stages once over only the private row ID and
        ``inputs`` and store each kept row's outputs in a private checkpoint, sorted by ID because the writer takes
        sorted rows in large blocks about three times faster than the window's small ones. Reads join those values
        back to the input rows by ID instead of running the windows over every column again. Other plans run
        ``fallback``.
        """

        source = self.normalize(frame)
        row_id = self._row_id_column(source)
        if row_id is None or not isinstance(source, DuckDBSqlPlan) or self._database_connection is not None:
            return self._relation(source, fallback)
        identifier = _quote_ident(row_id)
        original = _quote_ident(original_name)
        # Rows already read in row-ID order need no window to number them, and their IDs give the order.
        numbering = identifier if source.row_id_order else "row_number() OVER ()"
        position = identifier if source.row_id_order else original
        narrow = _identifier_list(list(dict.fromkeys([row_id, *inputs])))
        stored = ", ".join(
            [
                *dict.fromkeys([identifier, position]),
                *(f"{expression} AS {_quote_ident(name)}" for name, expression in outputs),
            ]
        )
        columns = self._columns(source)
        replaced = [_quote_ident(name) for name, _ in outputs if name in columns]
        added = [_quote_ident(name) for name, _ in outputs if name not in columns]
        projection = "".join(
            [
                "ow.*",
                f" REPLACE ({', '.join(f'step.{name} AS {name}' for name in replaced)})" if replaced else "",
                *(f", step.{name}" for name in added),
            ]
        )
        checkpoint = _DuckDBCheckpoint(
            TemporaryDirectory(prefix="open-wrangler-duckdb-window-"),
            "__open_wrangler_window_" + uuid4().hex,
            original_name,
            source.checkpoint,
        )
        accepted = False
        try:
            alias = _quote_ident(checkpoint.alias)
            with self._terminal_connection(source) as (connection, source_sql):
                connection.execute(f"ATTACH {_sql_literal(checkpoint.path)} AS {alias} (TYPE DUCKDB)")
                connection.execute(
                    f"CREATE TABLE {alias}.main.step AS "
                    + _compose_sql(
                        source_sql,
                        f"WITH numbered AS (SELECT {narrow}, {numbering} AS {original} FROM ow)"
                        + (f", {stages}" if stages else "")
                        + f" SELECT {stored} FROM {result}"
                        + ("" if keep is None else f" WHERE {keep}")
                        + f" ORDER BY {identifier}",
                    )
                )
                connection.execute(f"DETACH {alias}")
            joined = (
                f"SELECT {projection} FROM ow JOIN {alias}.main.step AS step ON ow.{identifier} = step.{identifier}"
            )
            plan = replace(
                self._relation_from_sql(
                    _compose_sql(source.sql, f"{joined} ORDER BY step.{position}"), checkpoint=checkpoint
                ),
                unordered_rows_sql=_compose_sql(source.sql, joined),
            )
            with self._lifecycle_lock:
                if self._closed:
                    raise EngineError("The DuckDB engine is closed.")
                self._checkpoints.add(checkpoint)
            accepted = True
            return plan
        finally:
            if not accepted:
                checkpoint.close()

    def _fill_missing_linear_interpolation(
        self,
        frame: Any,
        target: str,
        coordinate: str,
        max_gap: int | None,
    ) -> Any:
        columns = self._columns(frame)
        types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
        target_type = types[target]
        coordinate_type = types[coordinate]
        if _semantic_type(target_type) != "float":
            raise EngineError("Linear interpolation requires a floating-point target column.")
        if "hugeint" in coordinate_type.lower():
            raise EngineError(
                "Linear interpolation does not support HUGEINT coordinates; "
                "convert the coordinate to a narrower exact type first."
            )
        if _semantic_type(coordinate_type) not in {"integer", "float", "decimal", "date", "datetime"}:
            raise EngineError("Linear interpolation coordinates must be numeric, dates, or datetimes.")
        coordinate_identifier = _quote_ident(coordinate)
        minimum_coordinate = f"min({coordinate_identifier}) OVER ()"
        numeric_coordinate, coordinate_roundtrip = _duckdb_interpolation_coordinate_projection(
            coordinate_identifier,
            coordinate_type,
            minimum_coordinate,
        )
        coordinate_finite = _finite_predicate(coordinate_identifier, coordinate_type)
        validation_name = _unique_internal(columns, "__ow_interpolation_validation_coordinate")
        validation_exact_name = _unique_internal([*columns, validation_name], "__ow_interpolation_validation_exact")
        validation_identifier = _quote_ident(validation_name)
        validation_exact = _quote_ident(validation_exact_name)
        try:
            validation = self._terminal_rows(
                frame,
                (
                    f"WITH projected AS (SELECT *, {numeric_coordinate} AS {validation_identifier}, "
                    f"{coordinate_roundtrip} AS {validation_exact} FROM ow) "
                    "SELECT count(*), "
                    f"count(*) FILTER (WHERE NOT ({coordinate_finite})), "
                    f"count(DISTINCT {coordinate_identifier}), "
                    f"count(DISTINCT {validation_identifier}), "
                    f"coalesce(bool_and(system.main.isfinite({validation_identifier})), TRUE), "
                    f"coalesce(bool_and({validation_exact}), TRUE) FROM projected"
                ),
            )[0]
        except _duckdb_runtime_errors() as error:
            raise EngineError(
                "Linear interpolation cannot represent the selected coordinate distances exactly."
            ) from error
        count = int(validation[0])
        if int(validation[1]):
            raise EngineError("Linear interpolation requires every coordinate value to be present and finite.")
        if int(validation[2]) != count:
            raise EngineError("Linear interpolation requires unique coordinate values.")
        if int(validation[3]) != count or not bool(validation[4]) or not bool(validation[5]):
            raise EngineError(
                "Linear interpolation cannot preserve the selected coordinate distances exactly enough; "
                "choose a lower-precision coordinate column."
            )

        target_identifier = _quote_ident(target)
        target_present = _valid_predicate(target_identifier, target_type)
        target_missing = f"NOT ({target_present})"
        present_target = f"CASE WHEN {target_present} THEN {target_identifier} ELSE NULL END"

        reserved = list(columns)
        temporary_names = []
        for base in (
            "__ow_interpolation_original",
            "__ow_interpolation_calculation",
            "__ow_interpolation_coordinate",
            "__ow_interpolation_previous",
            "__ow_interpolation_next",
            "__ow_interpolation_left_value",
            "__ow_interpolation_right_value",
            "__ow_interpolation_left_coordinate",
            "__ow_interpolation_right_coordinate",
            "__ow_interpolation_weight",
        ):
            name = _unique_internal(reserved, base)
            reserved.append(name)
            temporary_names.append(name)
        (
            original_name,
            calculation_name,
            numeric_name,
            previous_name,
            next_name,
            left_value_name,
            right_value_name,
            left_coordinate_name,
            right_coordinate_name,
            weight_name,
        ) = temporary_names
        original = _quote_ident(original_name)
        calculation = _quote_ident(calculation_name)
        numeric = _quote_ident(numeric_name)
        previous = _quote_ident(previous_name)
        following = _quote_ident(next_name)
        left_value = _quote_ident(left_value_name)
        right_value = _quote_ident(right_value_name)
        left_coordinate = _quote_ident(left_coordinate_name)
        right_coordinate = _quote_ident(right_coordinate_name)
        weight = _quote_ident(weight_name)
        calculation_order = f"{coordinate_identifier} ASC, {original}"
        numeric_coordinate, _coordinate_roundtrip = _duckdb_interpolation_coordinate_projection(
            coordinate_identifier,
            coordinate_type,
            f"min({coordinate_identifier}) OVER ()",
        )
        left_value_expression = (
            f"last_value({present_target} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)"
        )
        right_value_expression = (
            f"first_value({present_target} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)"
        )
        present_coordinate = f"CASE WHEN {target_present} THEN {numeric} ELSE NULL END"
        left_coordinate_expression = (
            f"last_value({present_coordinate} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)"
        )
        right_coordinate_expression = (
            f"first_value({present_coordinate} IGNORE NULLS) OVER (ORDER BY {calculation} "
            "ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)"
        )
        span = f"({right_coordinate} - {left_coordinate})"
        direct_weight = f"(({numeric} - {left_coordinate}) / {span})"
        scaled_weight = (
            f"(({numeric} / 2.0 - {left_coordinate} / 2.0) / ({right_coordinate} / 2.0 - {left_coordinate} / 2.0))"
        )
        weight_expression = f"CASE WHEN system.main.isfinite({span}) THEN {direct_weight} ELSE {scaled_weight} END"
        gap_size = f"{following} - {previous} - 1"
        eligible = (
            f"{target_missing} AND system.main.isfinite({left_value}) AND system.main.isfinite({right_value}) "
            f"AND system.main.isfinite({weight}) AND {weight} BETWEEN 0.0 AND 1.0"
        )
        if max_gap is not None:
            eligible += f" AND {gap_size} <= {int(max_gap)}"
        interpolated = (
            f"CASE WHEN {left_value} = {right_value} AND {left_value} <> 0.0 THEN {left_value} "
            f"WHEN {weight} = 0.5 AND abs({left_value}) < 2.2250738585072014e-308 "
            f"AND abs({right_value}) < 2.2250738585072014e-308 THEN ({left_value} + {right_value}) / 2.0 "
            f"ELSE (1.0 - {weight}) * {left_value} + {weight} * {right_value} END"
        )
        replacement = f"CASE WHEN {eligible} THEN CAST({interpolated} AS {target_type}) ELSE {target_identifier} END"
        temporary_names.remove(original_name)
        stages = (
            f"ordered AS (SELECT *, row_number() OVER (ORDER BY {calculation_order}) AS {calculation}, "
            f"{numeric_coordinate} AS {numeric} FROM numbered), "
            f"context AS (SELECT *, max(CASE WHEN {target_present} THEN {calculation} END) OVER "
            f"(ORDER BY {calculation} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {previous}, "
            f"min(CASE WHEN {target_present} THEN {calculation} END) OVER "
            f"(ORDER BY {calculation} DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {following}, "
            f"{left_value_expression} AS {left_value}, {right_value_expression} AS {right_value}, "
            f"{left_coordinate_expression} AS {left_coordinate}, "
            f"{right_coordinate_expression} AS {right_coordinate} FROM ordered), "
            f"filled AS (SELECT *, {weight_expression} AS {weight} FROM context)"
        )
        return self._restored_order_fill(
            frame, target, [coordinate], original_name, stages, replacement, temporary_names
        )

    def _fill_missing_grouped_statistic(
        self,
        frame: Any,
        target: str,
        keys: list[str],
        statistic: str,
    ) -> Any:
        columns = self._columns(frame)
        types = dict(zip(columns, (str(item) for item in frame.types), strict=True))
        target_type = types[target]
        target_identifier = _quote_ident(target)
        target_valid = _valid_predicate(target_identifier, target_type)
        target_missing = f"NOT ({target_valid})"

        reserved = list(columns)
        original_name = _unique_internal(reserved, "__ow_grouped_original")
        reserved.append(original_name)
        key_names = []
        for index, _key in enumerate(keys):
            name = _unique_internal(reserved, f"__ow_grouped_key_{index}")
            reserved.append(name)
            key_names.append(name)
        fill_name = _unique_internal(reserved, "__ow_grouped_fill")
        reserved.append(fill_name)
        count_name = _unique_internal(reserved, "__ow_grouped_count")
        reserved.append(count_name)
        maximum_name = _unique_internal(reserved, "__ow_grouped_maximum")
        reserved.append(maximum_name)

        original = _quote_ident(original_name)
        normalized_key_expressions = []
        for key, name in zip(keys, key_names, strict=True):
            identifier = _quote_ident(key)
            key_value = _case_sensitive_group_value(identifier, types[key])
            normalized_key_expressions.append(
                f"CASE WHEN {_valid_predicate(identifier, types[key])} THEN {key_value} ELSE NULL END "
                f"AS {_quote_ident(name)}"
            )
        normalized_keys = _identifier_list(key_names)
        partition = normalized_keys
        normalized = (
            f"normalized AS (SELECT *, row_number() OVER () AS {original}, "
            f"{', '.join(normalized_key_expressions)} FROM ow)"
        )

        if statistic == "mostFrequent":
            value_name = _unique_internal(reserved, "__ow_grouped_value")
            reserved.append(value_name)
            token_name = _unique_internal(reserved, "__ow_grouped_token")
            reserved.append(token_name)
            ties_name = _unique_internal(reserved, "__ow_grouped_ties")
            value = _quote_ident(value_name)
            token = _quote_ident(token_name)
            count = _quote_ident(count_name)
            maximum = _quote_ident(maximum_name)
            ties = _quote_ident(ties_name)
            fill = _quote_ident(fill_name)
            grouped_target = _case_sensitive_group_value(target_identifier, target_type)
            summary_ctes = (
                f"counts AS (SELECT {normalized_keys}, {grouped_target} AS {token}, "
                f"any_value({target_identifier}) AS {value}, count(*) AS {count} FROM normalized "
                f"WHERE {target_valid} GROUP BY {normalized_keys}, {grouped_target}), "
                f"ranked AS (SELECT *, max({count}) OVER (PARTITION BY {partition}) AS {maximum} FROM counts), "
                f"summary AS (SELECT {normalized_keys}, count(*) FILTER (WHERE {count} = {maximum}) AS {ties}, "
                f"CASE WHEN {ties} = 1 THEN any_value({value}) FILTER (WHERE {count} = {maximum}) "
                f"ELSE NULL END AS {fill} FROM ranked GROUP BY {normalized_keys})"
            )
        elif statistic == "mean":
            positive_name = _unique_internal(reserved, "__ow_grouped_positive")
            reserved.append(positive_name)
            negative_name = _unique_internal(reserved, "__ow_grouped_negative")
            reserved.append(negative_name)
            scale_name = _unique_internal(reserved, "__ow_grouped_scale")
            reserved.append(scale_name)
            scaled_name = _unique_internal(reserved, "__ow_grouped_scaled")
            positive = _quote_ident(positive_name)
            negative = _quote_ident(negative_name)
            scale = _quote_ident(scale_name)
            scaled = _quote_ident(scaled_name)
            fill = _quote_ident(fill_name)
            summary_ctes = (
                f"annotated AS (SELECT *, count(*) FILTER (WHERE {target_valid} AND {target_identifier} = "
                f"CAST('Infinity' AS DOUBLE)) OVER (PARTITION BY {partition}) AS {positive}, "
                f"count(*) FILTER (WHERE {target_valid} AND {target_identifier} = CAST('-Infinity' AS DOUBLE)) "
                f"OVER (PARTITION BY {partition}) AS {negative}, max(abs({target_identifier})) FILTER "
                f"(WHERE {target_valid} AND isfinite({target_identifier})) OVER (PARTITION BY {partition}) "
                f"AS {scale} FROM normalized), "
                f"scaled_rows AS (SELECT *, avg({target_identifier} / nullif({scale}, 0)) FILTER "
                f"(WHERE {target_valid} AND isfinite({target_identifier})) OVER (PARTITION BY {partition}) "
                f"AS {scaled} FROM annotated), "
                f"summary AS (SELECT DISTINCT {normalized_keys}, CASE WHEN {positive} > 0 AND {negative} > 0 "
                f"THEN NULL WHEN {positive} > 0 THEN CAST('Infinity' AS DOUBLE) WHEN {negative} > 0 THEN "
                f"CAST('-Infinity' AS DOUBLE) WHEN {scale} IS NULL THEN NULL WHEN {scale} = 0 THEN 0.0 "
                f"ELSE greatest(-1.0, least(1.0, {scaled})) * {scale} END AS {fill} FROM scaled_rows)"
            )
        else:
            lower_name = _unique_internal(reserved, "__ow_grouped_lower")
            reserved.append(lower_name)
            upper_name = _unique_internal(reserved, "__ow_grouped_upper")
            reserved.append(upper_name)
            missing_name = _unique_internal(reserved, "__ow_grouped_missing")
            lower = _quote_ident(lower_name)
            upper = _quote_ident(upper_name)
            missing_count = _quote_ident(missing_name)
            fill = _quote_ident(fill_name)
            semantic_type = _semantic_type(target_type)
            lower_aggregate = (
                f"quantile_disc({target_identifier}, 0.5 ORDER BY {target_identifier}) FILTER (WHERE {target_valid})"
            )
            upper_aggregate = (
                f"quantile_disc({target_identifier}, 0.5 ORDER BY {target_identifier} DESC) "
                f"FILTER (WHERE {target_valid})"
            )
            if semantic_type == "integer":
                fill_expression = (
                    f"CAST(({lower} // 2) + ({upper} // 2) + ((({lower} % 2) + ({upper} % 2)) // 2) AS {target_type})"
                )
                invalid = f"{missing_count} > 0 AND ((({lower} % 2) + ({upper} % 2)) % 2) <> 0"
            elif semantic_type == "decimal":
                fill_expression = f"median({target_identifier}) FILTER (WHERE {target_valid})"
                invalid = f"{missing_count} > 0 AND {fill} IS NOT NULL AND ({fill} - {lower}) <> ({upper} - {fill})"
            else:
                raw_median = f"median({target_identifier}) FILTER (WHERE {target_valid})"
                fill_expression = f"CASE WHEN isnan({raw_median}) THEN NULL ELSE {raw_median} END"
                invalid = "FALSE"
            summary_select = (
                f"SELECT {normalized_keys}, count(*) FILTER (WHERE {target_missing}) AS {missing_count}, "
                f"{lower_aggregate} AS {lower}, {upper_aggregate} AS {upper}, {fill_expression} AS {fill} "
                f"FROM normalized GROUP BY {normalized_keys}"
            )
            if invalid == "FALSE":
                summary_ctes = f"summary AS ({summary_select})"
            else:
                label = "integer" if semantic_type == "integer" else "decimal"
                message = (
                    f"A grouped {label} median cannot be represented exactly in the selected column. "
                    "Cast the column to a wider type before filling missing values."
                )
                checked_fill = f"CASE WHEN {invalid} THEN error({_sql_literal(message)}) ELSE {fill} END"
                summary_ctes = (
                    f"raw_summary AS ({summary_select}), summary AS (SELECT {normalized_keys}, "
                    f"{checked_fill} AS {fill} FROM raw_summary)"
                )

        normalized_join = " AND ".join(
            f"n.{_quote_ident(name)} IS NOT DISTINCT FROM s.{_quote_ident(name)}" for name in key_names
        )
        fill = f"s.{_quote_ident(fill_name)}"
        qualified_target = f"n.{target_identifier}"
        qualified_missing = target_missing.replace(target_identifier, qualified_target)
        replacement = (
            f"CASE WHEN {qualified_missing} AND {fill} IS NOT NULL THEN CAST({fill} AS {target_type}) "
            f"ELSE {qualified_target} END"
        )
        query = (
            f"WITH {normalized}, {summary_ctes} SELECT n.* EXCLUDE ({_identifier_list([original_name, *key_names])}) "
            f"REPLACE ({replacement} AS {target_identifier}) FROM normalized n LEFT JOIN summary s ON "
            f"{normalized_join} ORDER BY n.{original}"
        )
        return self._relation(frame, query)

    def _drop_duplicates(self, frame: Any, columns: Any, keep: str) -> Any:
        selected = list(columns) if columns else self._visible_columns(frame)
        if not selected:
            return frame
        order_name = _unique_internal(self._columns(frame), "__ow_dupe_order")
        rank_name = _unique_internal([*self._columns(frame), order_name], "__ow_dupe_rank")
        count_name = _unique_internal([*self._columns(frame), order_name, rank_name], "__ow_dupe_count")
        partition = _identifier_list(selected)
        order, rank, count = map(_quote_ident, (order_name, rank_name, count_name))
        direction = "DESC" if keep == "last" else "ASC"
        predicate = f"{count} = 1" if keep == "none" else f"{rank} = 1"
        windows = (
            f"row_number() OVER (PARTITION BY {partition} ORDER BY {order} {direction}) AS {rank}, "
            f"count(*) OVER (PARTITION BY {partition}) AS {count}"
        )
        # Window keys may normalize source values. Select original captured rows
        # by ordinal instead of publishing values from the comparison window.
        fallback = (
            f"WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS {order} FROM ow), "
            f"ranked AS (SELECT {order}, {windows} FROM numbered) "
            f"SELECT n.* EXCLUDE ({order}) FROM numbered AS n SEMI JOIN "
            f"(SELECT {order} FROM ranked WHERE {predicate}) AS kept "
            f"USING ({order}) ORDER BY n.{order}"
        )
        return self._stored_window_step(
            frame,
            fallback,
            selected,
            order_name,
            f"ranked AS (SELECT *, {windows} FROM numbered)",
            "ranked",
            [],
            predicate,
        )

    def _mark_duplicates(self, frame: Any, columns: list[str], target: str) -> Any:
        original = self._columns(frame)
        _ensure_duckdb_output_columns_available(original, [target], "Mark duplicates")
        order_name = _unique_internal([*original, target], "__ow_dupe_order")
        flag_name = _unique_internal([*original, target, order_name], "__ow_dupe_flag")
        order, flag = map(_quote_ident, (order_name, flag_name))
        membership = f"count(*) OVER (PARTITION BY {_identifier_list(columns)}) > 1"
        # Keep partition comparison separate from the original scalar/nested values.
        fallback = (
            f"WITH numbered AS MATERIALIZED (SELECT *, row_number() OVER () AS {order} FROM ow), "
            f"membership AS (SELECT {order}, {membership} "
            f"AS {flag} FROM numbered) SELECT n.* EXCLUDE ({order}), m.{flag} AS {_quote_ident(target)} "
            f"FROM numbered n JOIN membership m USING ({order}) ORDER BY n.{order}"
        )
        return self._stored_window_step(frame, fallback, columns, order_name, "", "numbered", [(target, membership)])

    def _one_hot(self, frame: Any, params: Mapping[str, Any]) -> Any:
        columns = list(params["columns"])
        separator = params.get("prefixSeparator", "_")
        generated: list[tuple[str, Any, str]] = []
        for column in columns:
            for value in self._distinct_values(frame, column):
                generated.append((column, value, f"{column}{separator}{value}"))
        generated.sort(key=lambda item: item[2])
        base_columns = [
            column for column in self._columns(frame) if not params.get("dropOriginal", True) or column not in columns
        ]
        visible = sum(not column.startswith(INTERNAL_ROW_ID_PREFIX) for column in base_columns)
        ensure_encoded_result_fits(visible + len(generated), "One-hot encoding")
        ensure_output_columns_available(base_columns, (name for _, _, name in generated), "One-hot encoding")
        projections = [_quote_ident(column) for column in base_columns]
        projections.extend(
            "CAST(CASE WHEN "
            f"{_quote_ident(column)} IS NOT DISTINCT FROM {_sql_literal(value)} THEN 1 ELSE 0 END AS TINYINT) "
            f"AS {_quote_ident(name)}"
            for column, value, name in generated
        )
        if not projections:
            raise EngineError("DuckDB cannot represent a dataframe with zero columns.")
        return self._relation(frame, f"SELECT {', '.join(projections)} FROM ow")

    def _multi_label(self, frame: Any, params: Mapping[str, Any]) -> Any:
        column = params["column"]
        delimiter = params["delimiter"]
        prefix = params.get("prefix", f"{column}_")
        identifier = "ow." + _quote_ident(column)
        labels = [
            str(row[0])
            for row in self._terminal_rows(
                frame,
                "SELECT DISTINCT values.label FROM ow, "
                f"unnest(string_split(CAST({identifier} AS VARCHAR), {_sql_literal(delimiter)})) AS values(label) "
                "WHERE values.label IS NOT NULL AND values.label <> '' ORDER BY values.label",
            )
        ]
        base_columns = [
            name for name in self._columns(frame) if not params.get("dropOriginal", False) or name != column
        ]
        generated_names = [f"{prefix}{label}" for label in labels]
        visible = sum(not name.startswith(INTERNAL_ROW_ID_PREFIX) for name in base_columns)
        ensure_encoded_result_fits(visible + len(labels), "Multi-label binarization")
        ensure_output_columns_available(base_columns, generated_names, "Multi-label binarization")
        projections = [_quote_ident(name) for name in base_columns]
        projections.extend(
            "CAST(list_contains(string_split(coalesce(CAST("
            f"{identifier} AS VARCHAR), ''), {_sql_literal(delimiter)}), {_sql_literal(label)}) AS TINYINT) "
            f"AS {_quote_ident(name)}"
            for label, name in zip(labels, generated_names, strict=True)
        )
        if not projections:
            raise EngineError("DuckDB cannot represent a dataframe with zero columns.")
        return self._relation(frame, f"SELECT {', '.join(projections)} FROM ow")

    def _distinct_values(self, frame: Any, column: str) -> list[Any]:
        identifier = _quote_ident(column)
        types = dict(zip(self._columns(frame), (str(item) for item in frame.types), strict=True))
        valid = _valid_predicate(identifier, types[column])
        rows = self._terminal_rows(
            frame,
            f"SELECT DISTINCT {identifier} FROM ow WHERE {valid} "
            f"AND CAST({identifier} AS VARCHAR) <> '' ORDER BY CAST({identifier} AS VARCHAR)",
        )
        return [row[0] for row in rows]

    def _text_transform(self, frame: Any, kind: str, params: Mapping[str, Any]) -> Any:
        column = params["column"]
        target = params.get("newColumn", column)
        value = f"CAST({_quote_ident(column)} AS VARCHAR)"
        if kind == "findReplace":
            if not params.get("regex", False) and params["find"] == "":
                replacement = _sql_literal(params["replacement"])
                expression = (
                    f"CASE WHEN {value} = '' THEN {replacement} ELSE "
                    f'system.main."||"(system.main."||"({replacement}, '
                    f"system.main.list_aggr(system.main.string_split({value}, ''), 'string_agg', {replacement})), "
                    f"{replacement}) END"
                )
            else:
                function = "system.main.regexp_replace" if params.get("regex", False) else "system.main.replace"
                suffix = ", 'g'" if params.get("regex", False) else ""
                expression = (
                    f"{function}({value}, {_sql_literal(params['find'])}, "
                    f"{_sql_literal(params['replacement'])}{suffix})"
                )
        elif kind == "stripText":
            characters = params.get("characters") or DEFAULT_STRIP_CHARACTERS
            expression = f"system.main.trim({value}, {_sql_literal(characters)})"
        elif kind == "splitText":
            expression = (
                f"system.main.list_extract(system.main.string_split({value}, {_sql_literal(params['delimiter'])}), "
                f"{int(params['index']) + 1})"
            )
        elif kind == "capitalizeText":
            expression = (
                f'system.main."||"(system.main.upper(system.main.substr({value}, 1, 1)), '
                f"system.main.lower(system.main.substr({value}, 2)))"
            )
        elif kind == "lowerText":
            expression = f"system.main.lower({value})"
        else:
            expression = f"system.main.upper({value})"
        return self._assign(frame, target, expression)

    def _split_text_columns(self, frame: Any, params: Mapping[str, Any]) -> Any:
        output_names = list(params["newColumns"])
        _ensure_duckdb_output_columns_available(self._columns(frame), output_names, "Splitting text into columns")
        value = f"CAST({_quote_ident(params['column'])} AS VARCHAR)"
        delimiter = _sql_literal(params["delimiter"])
        result = frame
        for index, name in enumerate(output_names, start=1):
            result = self._assign(
                result, name, f"system.main.list_extract(system.main.string_split({value}, {delimiter}), {index})"
            )
        return result

    def _dense_rank(self, frame: Any, column: str, direction: str, target: str) -> Any:
        columns = self._columns(frame)
        _ensure_duckdb_output_columns_available(columns, [target], "Dense rank")
        raw_type = str(frame.types[columns.index(column)])
        if not (_is_integer_type(raw_type) or _is_float_type(raw_type) or raw_type.upper().startswith("DECIMAL")):
            raise EngineError("Dense rank requires a numeric column.")
        order_name = _unique_internal([*columns, target], "__ow_rank_order")
        value_name = _unique_internal([*columns, target, order_name], "__ow_rank_value")
        order, value, source = map(_quote_ident, (order_name, value_name, column))
        prepared = f"CASE WHEN {_valid_predicate(source, raw_type)} THEN {source} ELSE NULL END"
        sort_direction = "ASC" if direction == "asc" else "DESC"
        rank = (
            f"CASE WHEN {value} IS NULL THEN NULL ELSE "
            f"dense_rank() OVER (ORDER BY {value} {sort_direction} NULLS LAST) END"
        )
        # Number the current cleaning input before the rank window reorders it.
        fallback = (
            f"SELECT * EXCLUDE ({order}, {value}), {rank} AS {_quote_ident(target)} "
            f"FROM (SELECT *, row_number() OVER () AS {order}, {prepared} AS {value} FROM ow) ORDER BY {order}"
        )
        return self._stored_window_step(
            frame,
            fallback,
            [column],
            order_name,
            f"prepared AS (SELECT *, {prepared} AS {value} FROM numbered)",
            "prepared",
            [(target, rank)],
        )

    def _min_max(self, frame: Any, column: str, target: str) -> Any:
        value_name = _unique_internal(self._columns(frame), "__ow_scale_value")
        value = _quote_ident(value_name)
        source = _quote_ident(column)
        raw_type = str(frame.types[self._columns(frame).index(column)])
        exact = _is_integer_type(raw_type) or raw_type.upper().startswith("DECIMAL")
        if exact:
            # Widen before subtracting. Only full-width integer and Decimal
            # spans need BIGNUM; every <=64-bit span fits native HUGEINT.
            unscaled = (
                f"replace(CAST({source} AS VARCHAR), '.', '')" if raw_type.upper().startswith("DECIMAL") else source
            )
            value_type = (
                "BIGNUM" if "HUGEINT" in raw_type.upper() or raw_type.upper().startswith("DECIMAL") else "HUGEINT"
            )
            prepared = f"CAST({unscaled} AS {value_type})"
            counted = ""
            missing = f"{value} IS NULL"
        else:
            value_type = "DOUBLE"
            prepared = f"try_cast({source} AS DOUBLE)"
            counted = f" FILTER (WHERE isfinite({value}))"
            missing = f"{value} IS NULL OR NOT isfinite({value})"
        plan = self.normalize(frame)
        if isinstance(plan, DuckDBSqlPlan) and self._database_connection is None:
            # A file plan is immutable, so its bounds are read once and inlined as exact literals. A whole-column
            # window would hold every row before streaming any.
            bounds = self._terminal_rows(
                plan,
                f"SELECT CAST(min({value}){counted} AS VARCHAR), CAST(max({value}){counted} AS VARCHAR) "
                f"FROM (SELECT {prepared} AS {value} FROM ow)",
            )[0]
            minimum, maximum = (
                f"CAST({'NULL' if bound is None else _sql_literal(bound)} AS {value_type})" for bound in bounds
            )
        else:
            minimum = f"min({value}){counted} OVER ()"
            maximum = f"max({value}){counted} OVER ()"
        if exact:
            ratio = f"CAST(({value} - {minimum}) AS DOUBLE) / CAST(({maximum} - {minimum}) AS DOUBLE)"
        else:
            span = f"({maximum} - {minimum})"
            ratio = (
                f"CASE WHEN isfinite({span}) THEN ({value} - {minimum}) / {span} "
                f"ELSE ({value} / 2 - {minimum} / 2) / ({maximum} / 2 - {minimum} / 2) END"
            )
        expression = f"CASE WHEN {missing} THEN NULL WHEN {minimum} = {maximum} THEN 0.0 ELSE {ratio} END"
        modifier = (
            f"* EXCLUDE ({value}) REPLACE ({expression} AS {_quote_ident(target)})"
            if target in self._columns(frame)
            else f"* EXCLUDE ({value}), {expression} AS {_quote_ident(target)}"
        )
        return self._relation(
            frame,
            f"SELECT {modifier} FROM (SELECT *, {prepared} AS {value} FROM ow)",
        )

    def _group_by(self, frame: Any, params: Mapping[str, Any]) -> Any:
        keys = list(params["keys"])
        order_name = _unique_internal(self._columns(frame), "__ow_group_order")
        types = dict(zip((str(item) for item in frame.columns), (str(item) for item in frame.types), strict=True))
        key_expressions = [
            (
                f"CASE WHEN {_valid_predicate(_quote_ident(key), types[key])} THEN {_quote_ident(key)} ELSE NULL END"
                if _is_float_type(types[key])
                else _quote_ident(key)
            )
            for key in keys
        ]
        projections = [
            f"{expression} AS {_quote_ident(key)}" for key, expression in zip(keys, key_expressions, strict=True)
        ]
        projections.extend(
            _aggregation_expression(frame, aggregation, _quote_ident(order_name))
            + f" AS {_quote_ident(aggregation['alias'])}"
            for aggregation in params["aggregations"]
        )
        query = (
            f"WITH ordered AS (SELECT *, row_number() OVER () AS {_quote_ident(order_name)} FROM ow) "
            f"SELECT {', '.join(projections)} FROM ordered GROUP BY {', '.join(key_expressions)} "
            f"ORDER BY min({_quote_ident(order_name)})"
        )
        return self._relation(frame, query)


def _duckdb_slice_key_expression(position_sql: str, seed: int) -> str:
    x = f"((((CAST({position_sql} AS BIGINT) + {seed}) % 94906249) * 48271) % 94906249)"
    return f"(({x} * {x}) % 94906249)"


def _slice_row_quotas(sizes: list[int], firsts: list[int], target: int, size: int) -> list[int]:
    quotas = [0] * len(sizes)
    remainders = [0] * len(sizes)
    assigned = 0
    for group, group_size in enumerate(sizes):
        share = target * group_size
        quotas[group] = share // size
        remainders[group] = share % size
        assigned += quotas[group]
    order = sorted(range(len(sizes)), key=lambda group: (-remainders[group], firsts[group]))
    for group in order[: target - assigned]:
        quotas[group] += 1
    return quotas


def _compose_sql(source_sql: str, query: str) -> str:
    stripped = query.lstrip()
    if stripped.upper().startswith("WITH "):
        return f"WITH ow AS ({source_sql}), {stripped[5:]}"
    return f"WITH ow AS ({source_sql}) {query}"


def _json_reader_is_unavailable(error: Exception) -> bool:
    error_type = type(error)
    if error_type.__module__ not in {"_duckdb", "duckdb"}:
        return False

    headline = str(error).splitlines()[0].strip().casefold()
    if error_type.__name__ == "CatalogException":
        return headline.startswith(
            (
                "catalog error: table function with name read_json does not exist",
                "catalog error: table function with name read_json_auto does not exist",
            )
        )

    if error_type.__name__ not in {"HTTPException", "IOException", "InvalidInputException"}:
        return False

    return headline.startswith(
        (
            "extension autoloading error: an error occurred while trying to automatically install "
            "the required extension 'json'",
            "extension autoloading error: an error occurred while trying to automatically install "
            'the required extension "json"',
            "http error: failed to load extension 'json'",
            'http error: failed to load extension "json"',
            "io error: failed to load extension 'json'",
            'io error: failed to load extension "json"',
            "invalid input error: failed to load extension 'json'",
            'invalid input error: failed to load extension "json"',
        )
    )


def _ensure_duckdb_extension(connection: Any, extension: str, label: str) -> None:
    """Explicitly load one user-installed DuckDB extension without network installation."""

    loaded = None
    with suppress(Exception):
        loaded = connection.execute(
            "SELECT loaded FROM system.main.duckdb_extensions() WHERE extension_name = ?", [extension]
        ).fetchone()
    if loaded and loaded[0]:
        return
    try:
        connection.execute(f"LOAD {extension}")
    except _duckdb_runtime_errors() as error:
        raise EngineError(
            f"DuckDB support for {label} requires the installed {extension} extension in the selected "
            "Python environment. Install that DuckDB extension with your preferred DuckDB setup, then "
            "reopen the source. Open Wrangler does not download extensions."
        ) from error


def _validate_sqlite_table(path: str, table: str) -> None:
    """Check that one exact SQLite table or view exists using a read-only standard-library connection."""

    import sqlite3

    absolute = Path(path).expanduser().absolute()
    if not absolute.is_file():
        raise EngineError(f"SQLite database file is not available: {absolute.name}")
    if table.casefold().startswith("sqlite_"):
        raise EngineError("SQLite internal tables cannot be opened.")
    connection = None
    try:
        # A read-only SQLite URI verifies the exact table or view without
        # creating a journal, schema change, or lock write.
        connection = sqlite3.connect(f"{absolute.as_uri()}?mode=ro", uri=True)
        connection.execute("PRAGMA query_only = ON")
        row = connection.execute(
            "SELECT type FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?", [table]
        ).fetchone()
    except EngineError:
        raise
    except _duckdb_runtime_errors() as error:
        raise EngineError(f"DuckDB could not read the SQLite database {absolute.name}: {error}") from error
    finally:
        if connection is not None:
            connection.close()
    if row is None:
        raise EngineError(f"SQLite table or view {table!r} is not available in {absolute.name}.")


def _connect() -> Any:
    import duckdb

    # Open Wrangler never installs or autoloads DuckDB extensions. This keeps a
    # file open deterministic, offline, and confined to dependencies the user
    # explicitly installed in the selected interpreter.
    connection = duckdb.connect(
        config={
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            # DuckDB's external-file cache can retain a Windows file handle
            # after a Parquet page completes. Live sessions fingerprint and
            # reopen their immutable source for each terminal query, so holding
            # that cache is both unnecessary and incompatible with atomic
            # source replacement detection.
            "enable_external_file_cache": False,
            "preserve_insertion_order": True,
        }
    )
    try:
        # TIMESTAMPTZ values are rendered in the connection's configured zone.
        # Pin every owned and terminal connection so pages, summaries, and
        # exports do not vary with the host's local timezone.
        connection.execute("SET TimeZone = 'UTC'")
    except Exception:
        connection.close()
        raise
    return connection


def _snapshot_native_relation(relation: Any) -> DuckDBSqlPlan:
    return DuckDBSqlPlan(
        sql=str(relation.sql_query()),
        column_names=tuple(str(column) for column in relation.columns),
        type_names=tuple(str(column_type) for column_type in relation.types),
    )


def _snapshot_relation_factory(factory: Callable[[], Any]) -> DuckDBSqlPlan:
    """Snapshot one native relation, then drop it before its owner closes."""

    relation: Any = None
    try:
        relation = factory()
        return _snapshot_native_relation(relation)
    finally:
        relation = None


def _validate_capture_columns(relation: Any) -> None:
    names = [str(name) for name in relation.columns]
    if not names:
        raise ValueError("A transformation must leave at least one visible column.")
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in names):
        raise ValueError("Column names beginning with Open Wrangler's private row-identity prefix are reserved.")
    if len({name.casefold() for name in names}) != len(names):
        raise ValueError("DuckDB cannot safely address columns whose names differ only by case.")


@contextmanager
def _registered_native_relation(connection: Any, relation: Any, *, alias: str | None = None) -> Iterator[str]:
    import duckdb

    alias = alias or "__open_wrangler_capture_input_" + uuid4().hex
    literal = "'" + alias.lower().replace("'", "''") + "'"
    view_oid = None

    def current_oid() -> Any:
        rows = (
            connection.sql(
                "SELECT view_oid FROM system.main.duckdb_views() "
                "WHERE database_name='temp' AND schema_name='main' AND temporary "
                "AND system.main.lower(view_name)=" + literal
            )
            .limit(1)
            .fetchall()
        )
        return rows[0] if rows else None

    def cleanup() -> None:
        if view_oid is not None and current_oid() == view_oid:
            connection.unregister(alias)

    if (
        connection.sql(
            "SELECT system.main.count(*) FROM (SELECT table_name AS name FROM system.main.duckdb_tables() "
            "UNION ALL SELECT view_name AS name FROM system.main.duckdb_views()) "
            "WHERE system.main.lower(name)=" + literal
        )
        .limit(1)
        .fetchall()[0][0]
    ):
        raise ValueError("The DuckDB capture alias already exists.")
    try:
        try:
            connection.register(alias, relation)
        except duckdb.InvalidInputException as error:
            message = str(error)
            if (
                "created by another Connection and can therefore not be used by this Connection" in message
                or "cannot be read on a connection to another database" in message
            ):
                raise ValueError(
                    "The DuckDB result must use the supplied connection. Return a relation derived from df."
                ) from error
            raise
        view_oid = current_oid()
        yield alias
    except BaseException:
        # Native failures can abort a caller transaction. Do not recover it or
        # remove an alias without a successful ownership lookup.
        with suppress(BaseException):
            cleanup()
        raise
    cleanup()


def _materialize_native_relation(connection: Any, relation: Any, query: str) -> Any:
    with _registered_native_relation(connection, relation) as alias:
        sql = _compose_sql(f"SELECT * FROM {_quote_ident(alias)}", query)
        if hasattr(relation, "materialize"):
            return connection.sql(sql).materialize()
        return connection.sql("SELECT * FROM (" + sql + ") AS captured WHERE ?::BOOLEAN", params=[True])


def _parquet_temporal_condition(
    expression: str,
    dtype: Any,
    utc_timetz_writer: bool | None,
    depth: int = 0,
    map_key: bool = False,
) -> str | None:
    """Reject lossy leaves without reconstructing the original nested value."""

    from duckdb.sqltypes import DuckDBPyType

    if dtype.id in {"hugeint", "uhugeint"}:
        raise EngineError(
            "DuckDB Parquet export cannot preserve nested 128-bit integers. Convert them explicitly or export CSV."
        )
    if dtype.id == "interval":
        # These parts recover only the stored micros component, without folding in months or days.
        micros = (
            f"(datepart('hour', {expression}) * 3600000000 + "
            f"datepart('minute', {expression}) * 60000000 + datepart('microsecond', {expression}))"
        )
        return f"datepart('microsecond', {expression}) % 1000 != 0 OR {micros} > 4294967295000"
    if dtype.id == "time with time zone":
        if utc_timetz_writer is None:
            raise EngineError("DuckDB Parquet TIMETZ export requires a recognized stable DuckDB version.")
        if map_key and utc_timetz_writer:
            return f"{expression} IS DISTINCT FROM timezone('UTC', {expression})"
        if map_key or not utc_timetz_writer:
            return f"datepart('timezone', {expression}) != 0"
        return None
    if dtype.id not in {"list", "array", "struct", "map", "union"}:
        return None
    children = [(name, child) for name, child in dtype.children if isinstance(child, DuckDBPyType)]
    item = _quote_ident(f"_ow_nested_{depth}")
    if dtype.id in {"list", "array"}:
        condition = _parquet_temporal_condition(item, children[0][1], utc_timetz_writer, depth + 1, map_key)
        return f"list_bool_or(list_transform({expression}, lambda {item}: ({condition})))" if condition else None
    conditions = []
    for name, child in children:
        if dtype.id == "map":
            condition = _parquet_temporal_condition(item, child, utc_timetz_writer, depth + 1, map_key or name == "key")
            if condition:
                values = f"map_{'keys' if name == 'key' else 'values'}({expression})"
                conditions.append(f"list_bool_or(list_transform({values}, lambda {item}: ({condition})))")
        else:
            field = (
                f"{'union_extract' if dtype.id == 'union' else 'struct_extract'}({expression}, {_sql_literal(name)})"
            )
            condition = _parquet_temporal_condition(field, child, utc_timetz_writer, depth + 1, map_key)
            if condition:
                conditions.append(f"({condition})")
    return " OR ".join(conditions) or None


@contextmanager
def _export_sink(path: str | os.PathLike[str]) -> Iterator[BinaryIO]:
    if isinstance(path, ExportWriterPath):
        with path.open_binary_writer() as writer:
            yield writer
        return
    with open(path, "wb") as writer:
        yield writer


def _write_relation_export(
    connection: Any,
    sql: str,
    path: str | os.PathLike[str],
    options: ExportOptions,
) -> None:
    """Write through a temporary relation that dies before connection close."""

    format_name = options["format"]
    path_string = os.fspath(path)
    relation: Any = None
    metadata: str | None = None
    try:
        relation = connection.sql(sql)
        if format_name == "jsonl":
            with _export_sink(path) as output:
                reader = connection.execute(f"SELECT to_json(export_row) AS line FROM ({sql}) AS export_row")
                while True:
                    rows = reader.fetchmany(4096)
                    if not rows:
                        break
                    for (line,) in rows:
                        output.write(str(line).encode("utf-8"))
                        output.write(b"\n")
            return
        if format_name == "xlsx":
            from ..export_helpers import write_xlsx_rows

            def relation_rows() -> Iterator[Sequence[Any]]:
                while True:
                    rows = relation.fetchmany(4096)
                    if not rows:
                        return
                    yield from rows

            with _export_sink(path) as output:
                write_xlsx_rows(output, [str(column) for column in relation.columns], relation_rows())
            return
        if format_name == "feather":
            try:
                import pyarrow.feather as feather
            except ImportError as error:
                raise EngineError(
                    "DuckDB Feather export requires PyArrow in the selected Python environment. "
                    "Install pyarrow, then try the export again."
                ) from error
            table = relation.to_arrow_table() if hasattr(relation, "to_arrow_table") else relation.fetch_arrow_table()
            with _export_sink(path) as sink:
                feather.write_feather(table, sink)
            return
        if format_name == "parquet":
            import duckdb

            # The 1.5.4 writer drops TIMETZ offsets; later supported writers normalize to UTC.
            parts = duckdb.__version__.split(".")
            release = (
                tuple(int(part) for part in parts)
                if len(parts) == 3 and all(part.isdecimal() for part in parts)
                else ()
            )
            utc_timetz_writer = False if release == (1, 5, 4) else True if release >= (1, 5, 5) else None
            expressions = []
            arrow_fields: list[tuple[str, ArrowType | None]] = []
            changed = False
            durations = False
            for name, dtype in zip(relation.columns, relation.types, strict=True):
                column = _quote_ident(name)
                arrow_fields.append((name, _parquet_arrow_type(dtype)))
                if dtype.id in {"hugeint", "uhugeint"}:
                    # DuckDB's Parquet writer otherwise stores these integers as doubles.
                    expressions.append(f"CAST({column} AS DECIMAL(38,0)) AS {column}")
                    arrow_fields[-1] = (name, arrow_decimal(38, 0))
                    changed = True
                elif dtype.id == "interval":
                    # Parquet INTERVAL refuses negative values and Pandas and Polars can't read it. Arrow writers store
                    # a duration as INT64 in its unit and mark it in ARROW:schema; a month has no fixed length.
                    months = (
                        f"system.main.datepart('month', {column}) != 0 OR system.main.datepart('year', {column}) != 0"
                    )
                    expressions.append(
                        f"CASE WHEN {months} THEN system.main.error('DuckDB Parquet export cannot preserve this "
                        f"temporal value. Convert it explicitly or export CSV.') "
                        f"ELSE system.main.epoch_us({column}) END AS {column}"
                    )
                    arrow_fields[-1] = (name, arrow_duration("us"))
                    changed = True
                    durations = True
                elif dtype.id == "time with time zone":
                    if utc_timetz_writer is None:
                        raise EngineError("DuckDB Parquet TIMETZ export requires a recognized stable DuckDB version.")
                    if not utc_timetz_writer:
                        # Preserve the legacy writer's already-correct UTC values, including 24:00.
                        expressions.append(
                            f"CASE WHEN datepart('timezone', {column}) != 0 THEN timezone('UTC', {column}) "
                            f"ELSE {column} END AS {column}"
                        )
                        changed = True
                    else:
                        expressions.append(column)
                else:
                    condition = _parquet_temporal_condition(column, dtype, utc_timetz_writer)
                    if condition:
                        expressions.append(
                            f"CASE WHEN ({condition}) THEN error('DuckDB Parquet export cannot preserve this "
                            f"temporal value. Convert it explicitly or export CSV.') ELSE {column} END AS {column}"
                        )
                        changed = True
                    else:
                        expressions.append(column)
            if changed:
                relation = relation.project(", ".join(expressions))
                sql = f"SELECT {', '.join(expressions)} FROM ({sql}) AS ow_export"
            known = [(name, arrow_type) for name, arrow_type in arrow_fields if arrow_type is not None]
            if durations and len(known) == len(arrow_fields):
                metadata = arrow_schema_metadata(known)
                if release >= (2, 0, 0):
                    # DuckDB 2+ marks zero-null top-level columns as Parquet required; keep them optional
                    # so readers like Polars agree with the nullable ARROW:schema metadata.
                    optional_columns = ", ".join(
                        f"CASE WHEN (SELECT FALSE) THEN NULL ELSE {_quote_ident(name)} END AS {_quote_ident(name)}"
                        for name in relation.columns
                    )
                    sql = f"SELECT {optional_columns} FROM ({sql}) AS ow_optional"
        elif any(dtype.id == "interval" for dtype in relation.types):
            relation = relation.project(
                ", ".join(
                    f"{_duckdb_interval_text(column)} AS {column}" if dtype.id == "interval" else column
                    for column, dtype in zip(map(_quote_ident, relation.columns), relation.types, strict=True)
                )
            )
        # The host has already reserved this exact inode. DuckDB's default
        # temporary-file publication would replace it before the host can
        # revalidate and commit the shared export transaction.
        if format_name == "csv":
            relation.write_csv(
                path_string,
                use_tmp_file=False,
                sep=options["delimiter"],
                quotechar=options["quoteChar"],
                escapechar=options["quoteChar"],
                encoding=options["encoding"],
                header=options["header"],
            )
        else:
            _write_parquet(connection, relation, sql, path_string, metadata, options.get("compression"))
    finally:
        relation = None


def _write_parquet(
    connection: Any,
    relation: Any,
    sql: str,
    destination: str,
    metadata: str | None,
    compression: Any,
) -> None:
    if metadata is None:
        if isinstance(compression, str):
            relation.write_parquet(destination, use_tmp_file=False, compression=compression)
        else:
            relation.write_parquet(destination, use_tmp_file=False)
        return
    compression_clause = f", COMPRESSION {compression.upper()}" if isinstance(compression, str) else ""
    connection.execute(
        f"COPY ({sql}) TO {_sql_literal(destination)} (FORMAT parquet, USE_TMP_FILE false{compression_clause}, "
        f"KV_METADATA {{{_sql_literal(ARROW_SCHEMA_KEY.decode('ascii'))}: {_sql_literal(metadata)}}})"
    )


# DuckDB's Parquet writer stores these types as the Arrow type that pyarrow and Polars read back.
_PARQUET_ARROW_TYPES: dict[str, ArrowType] = {
    "boolean": ARROW_BOOL,
    **{
        name: arrow_integer(bits, signed)
        for name, bits, signed in (
            ("tinyint", 8, True),
            ("smallint", 16, True),
            ("integer", 32, True),
            ("bigint", 64, True),
            ("utinyint", 8, False),
            ("usmallint", 16, False),
            ("uinteger", 32, False),
            ("ubigint", 64, False),
        )
    },
    "float": arrow_float(32),
    "double": arrow_float(64),
    "enum": ARROW_UTF8,
    "blob": ARROW_BINARY,
    "date": ARROW_DATE,
    "time": arrow_time("us"),
    "time with time zone": arrow_time("us"),
    "timestamp_s": arrow_timestamp("us"),
    "timestamp": arrow_timestamp("us"),
    "timestamp_ms": arrow_timestamp("ms"),
    "timestamp_ns": arrow_timestamp("ns"),
    "timestamp with time zone": arrow_timestamp("us", "UTC"),
}


def _parquet_arrow_type(dtype: Any) -> ArrowType | None:
    """The Arrow type of DuckDB's Parquet column for ``dtype``, or ``None`` when its Arrow reading isn't known."""

    from duckdb.sqltypes import DuckDBPyType

    if dtype.id == "varchar":
        # JSON shares the VARCHAR id and is stored as a JSON Parquet column.
        return ARROW_UTF8 if str(dtype) == "VARCHAR" else None
    if dtype.id == "decimal":
        parameters = dict(dtype.children)
        return arrow_decimal(int(parameters["precision"]), int(parameters["scale"]))
    if dtype.id in {"list", "array"}:
        child = _parquet_arrow_type(dtype.children[0][1])
        return None if child is None else arrow_list(child)
    if dtype.id == "struct":
        fields = []
        for name, child in dtype.children:
            arrow_type = _parquet_arrow_type(child) if isinstance(child, DuckDBPyType) else None
            if arrow_type is None:
                return None
            fields.append((str(name), arrow_type))
        return arrow_struct(fields)
    return _PARQUET_ARROW_TYPES.get(dtype.id)


def _execute_rows(connection: Any, source_sql: str, query: str) -> list[tuple[Any, ...]]:
    return list(connection.execute(_compose_sql(source_sql, query)).fetchall())


def _duckdb_timestamp_ns_text(identifier: str) -> str:
    # A direct TIMESTAMP_NS text cast fails at some valid lower endpoints.
    # Floor to microseconds before formatting and append the exact remainder;
    # neither Python datetime boxing nor a native narrowing cast can do this.
    ticks = f"system.main.epoch_ns({identifier})"
    micros = (
        f'system.main.make_timestamp(system.main."-"(system.main."//"({ticks}, 1000), '
        f'CASE WHEN system.main."%"({ticks}, 1000) < 0 THEN 1 ELSE 0 END))'
    )
    remainder = f'system.main."%"(system.main."+"(system.main."%"({ticks}, 1000), 1000), 1000)'
    return (
        f"CASE WHEN system.main.isfinite({identifier}) THEN "
        f'CASE WHEN system.main."%"({ticks}, 1000000000) = 0 '
        f"THEN system.main.strftime({micros}, '%Y-%m-%dT%H:%M:%S') "
        'ELSE system.main."||"('
        f"system.main.strftime({micros}, '%Y-%m-%dT%H:%M:%S.%f'), "
        f'CASE WHEN system.main."%"({ticks}, 1000) = 0 '
        f"THEN '' ELSE system.main.lpad(CAST({remainder} AS VARCHAR), 3, '0') END) END "
        f"ELSE CAST({identifier} AS VARCHAR) END"
    )


def _duckdb_timestamp_text(identifier: str, aware: bool) -> str:
    micros = f"system.main.epoch_us({identifier})"
    text = (
        f'CASE WHEN system.main."%"({micros}, 1000000) = 0 '
        f"THEN system.main.strftime({identifier}, '%Y-%m-%dT%H:%M:%S') "
        f"ELSE system.main.strftime({identifier}, '%Y-%m-%dT%H:%M:%S.%f') END"
    )
    if aware:
        # Whole-hour offsets need Python's minutes, as in +00:00.
        offset = f"system.main.regexp_replace(system.main.strftime({identifier}, '%z'), '^([+-][0-9]{{2}})$', '\\1:00')"
        text = f'system.main."||"({text}, {offset})'
    return f"CASE WHEN system.main.isfinite({identifier}) THEN {text} ELSE CAST({identifier} AS VARCHAR) END"


def _duckdb_float_text(identifier: str) -> str:
    """Single-precision text with the shortest digits that read back, spelled like a double."""
    wide = f"CAST({identifier} AS DOUBLE)"
    exponent = f"CAST(system.main.floor(system.main.log10(system.main.abs({wide}))) AS INTEGER)"

    def scale(value: str, power: str, up: bool) -> str:
        # Powers of ten are exact only when positive, so negative scales divide instead.
        grow, shrink = ("*", "/") if up else ("/", "*")
        return (
            f'CASE WHEN {power} >= 0 THEN system.main."{grow}"({value}, system.main.pow(10, {power})) '
            f'ELSE system.main."{shrink}"({value}, system.main.pow(10, system.main."-"({power}))) END'
        )

    def candidates(width: int) -> tuple[str, str]:
        power = f'system.main."-"({exponent}, {width - 1})'
        scaled = scale(wide, power, up=False)
        nearest = f"system.main.round_even({scaled}, 0)"
        # Beside a power of two the nearest digits can miss while the neighbor across the value reads back.
        across = f'system.main."+"({nearest}, system.main.sign(system.main."-"({scaled}, {nearest})))'
        return scale(nearest, power, up=True), scale(across, power, up=True)

    def reads_back(candidate: str) -> str:
        return f"TRY_CAST({candidate} AS FLOAT) = {identifier}"

    def shortest(low: int, high: int) -> str:
        # A width that reads back makes every wider width read back too.
        if low == high:
            nearest, across = candidates(low)
            return f"CASE WHEN {reads_back(nearest)} THEN CAST({nearest} AS VARCHAR) ELSE CAST({across} AS VARCHAR) END"
        middle = (low + high) // 2
        nearest, across = candidates(middle)
        return (
            f"CASE WHEN {reads_back(nearest)} OR {reads_back(across)} "
            f"THEN {shortest(low, middle)} ELSE {shortest(middle + 1, high)} END"
        )

    return f"CASE WHEN {identifier} = 0 THEN CAST({wide} AS VARCHAR) ELSE {shortest(1, 9)} END"


def _duckdb_interval_text(identifier: str) -> str:
    """SQL text spelled like ``duration_display`` for the Python timedelta a DuckDB interval fetches as."""
    # Fetching counts a month as 30 days; HUGEINT holds every interval's microseconds exactly.
    total = (
        f"((CAST(system.main.datepart('year', {identifier}) AS HUGEINT) * 12 "
        f"+ system.main.datepart('month', {identifier})) * 30 + system.main.datepart('day', {identifier})) "
        f"* 86400000000 + CAST(system.main.datepart('hour', {identifier}) AS HUGEINT) * 3600000000 "
        f"+ system.main.datepart('minute', {identifier}) * 60000000 "
        f"+ system.main.datepart('microsecond', {identifier})"
    )
    # DuckDB's % keeps the dividend's sign, so the clock starts from the floored day.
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
    )


def _duckdb_display_text(identifier: str, raw_type: str) -> str:
    """SQL text spelled like the published cell display."""
    if raw_type == "INTERVAL":
        return _duckdb_interval_text(identifier)
    if raw_type == "TIMESTAMP_NS":
        return _duckdb_timestamp_ns_text(identifier)
    if raw_type in {"TIMESTAMP", "TIMESTAMP_MS", "TIMESTAMP_S"} or _duckdb_datetime_is_aware(raw_type):
        return _duckdb_timestamp_text(identifier, _duckdb_datetime_is_aware(raw_type))
    if raw_type in {"FLOAT", "DOUBLE"}:
        text = f"CAST({identifier} AS VARCHAR)"
        if raw_type == "FLOAT":
            text = _duckdb_float_text(identifier)
        return (
            f"CASE WHEN system.main.isinf({identifier}) THEN "
            f"CASE WHEN {identifier} > 0 THEN 'Infinity' ELSE '-Infinity' END "
            f"ELSE {text} END"
        )
    if raw_type == "BOOLEAN":
        return f"CASE WHEN {identifier} THEN 'True' WHEN NOT {identifier} THEN 'False' END"
    if raw_type == "BLOB":
        return f"system.main.to_base64({identifier})"
    return f"CAST({identifier} AS VARCHAR)"


# Equal values of these types always share one display, so each distinct value can be spelled once.
_DUCKDB_FIND_DISTINCT_TYPES = frozenset(
    {
        "VARCHAR",
        "BOOLEAN",
        "TINYINT",
        "SMALLINT",
        "INTEGER",
        "BIGINT",
        "HUGEINT",
        "UTINYINT",
        "USMALLINT",
        "UINTEGER",
        "UBIGINT",
        "UHUGEINT",
        "FLOAT",
        "DOUBLE",
        "DATE",
        "TIMESTAMP",
        "TIMESTAMP_S",
        "TIMESTAMP_MS",
        "TIMESTAMP_NS",
        "INTERVAL",
    }
)
# Displays of these types are ASCII, where lower() is the same ASCII folding and much cheaper than translate().
_DUCKDB_FIND_ASCII_SEMANTIC_TYPES = frozenset(
    {"integer", "float", "decimal", "boolean", "date", "datetime", "duration"}
)


def _duckdb_find_text_match(identifier: str, raw_type: str, query: FindQuery) -> str:
    text = _duckdb_display_text(identifier, raw_type)
    semantic_type = _semantic_type(raw_type)
    if not query.match_case:
        text = (
            f"system.main.lower({text})"
            if semantic_type in _DUCKDB_FIND_ASCII_SEMANTIC_TYPES
            else f"system.main.translate({text}, {_sql_literal(_ASCII_UPPER)}, {_sql_literal(_ASCII_LOWER)})"
        )
    datetime = semantic_type == "datetime"
    if datetime:
        text = f"system.main.replace({text}, {_sql_literal('T' if query.match_case else 't')}, ' ')"
    needle = _sql_literal(query.needle(datetime=datetime))
    match = f"{text} = {needle}" if query.whole_cell else f"system.main.contains({text}, {needle})"
    return f"({_valid_predicate(identifier, raw_type)} AND {match})"


def _duckdb_find_match(identifier: str, raw_type: str, query: FindQuery) -> str | None:
    """SQL marking the rows of ``ow`` whose displayed cell text matches ``query``, or None when no row can match."""
    semantic_type = _semantic_type(raw_type)
    if query.whole_cell and (semantic_type == "integer" or raw_type.strip().upper() == "DOUBLE"):
        number = query.whole_cell_number(semantic_type)
        if number is None:
            return None
        # TRY_CAST gives NULL for an integer outside the column's type, which no row equals.
        match = f"{identifier} = TRY_CAST({_sql_literal(repr(number))} AS {raw_type})"
        if isinstance(number, float) and number == 0:
            # Equality merges signed zeros, which the grid spells as 0.0 and -0.0.
            sign = f"system.main.signbit({identifier})"
            match = f"({match} AND {sign if copysign(1.0, number) < 0 else f'NOT {sign}'})"
        return match
    if not (
        raw_type in _DUCKDB_FIND_DISTINCT_TYPES
        or raw_type.startswith("DECIMAL(")
        or _duckdb_datetime_is_aware(raw_type)
    ):
        return _duckdb_find_text_match(identifier, raw_type, query)
    value = _quote_ident("value")
    floating = _is_float_type(raw_type)
    labelled = _duckdb_find_text_match(value, raw_type, query) + (f" AND {value} <> 0" if floating else "")
    # The LIMIT keeps DuckDB from pushing the label filter below DISTINCT, which would spell every row.
    match = (
        f"{identifier} IN (SELECT {value} FROM (SELECT DISTINCT {identifier} AS {value} FROM ow "
        f"LIMIT {2**63 - 1}) AS ow_distinct WHERE {labelled})"
    )
    if floating:
        # DISTINCT merges signed zeros, which the grid spells as 0.0 and -0.0.
        positive, negative = query.label_matches(["0.0", "-0.0"])
        if positive or negative:
            sign = f"system.main.signbit({identifier})"
            zero = "TRUE" if positive and negative else sign if negative else f"NOT {sign}"
            match = f"CASE WHEN {identifier} = 0 THEN {zero} ELSE {match} END"
    return match


def _duckdb_replace_matches_sql(value, raw_type, column, pattern, replacement, whole_cell, text):
    """SQL for Replace in one column: the new text of ``value`` (NULL when it doesn't change), its value converted
    from the ``text`` column, and the checks naming each text the column's type refuses."""
    import re

    def literal(item):
        return "'" + item.replace("'", "''") + "'"

    upper = raw_type.upper()
    bounds = {
        "TINYINT": (-(2**7), 2**7 - 1),
        "SMALLINT": (-(2**15), 2**15 - 1),
        "INTEGER": (-(2**31), 2**31 - 1),
        "BIGINT": (-(2**63), 2**63 - 1),
        "HUGEINT": (-(2**127), 2**127 - 1),
        "UTINYINT": (0, 2**8 - 1),
        "USMALLINT": (0, 2**16 - 1),
        "UINTEGER": (0, 2**32 - 1),
        "UBIGINT": (0, 2**64 - 1),
        "UHUGEINT": (0, 2**128 - 1),
    }
    fraction_digits = {
        "TIMESTAMP_S": 0,
        "TIMESTAMP_MS": 3,
        "TIMESTAMP": 6,
        "TIMESTAMP_NS": 9,
        "TIMESTAMP WITH TIME ZONE": 6,
    }
    decimal = re.fullmatch(r"DECIMAL\((\d+),\s*(\d+)\)", upper)
    if not (
        upper in {"VARCHAR", "UUID", "BOOLEAN", "FLOAT", "DOUBLE", "DATE"}
        or upper in bounds
        or upper in fraction_digits
        or decimal
        or upper.startswith("ENUM(")
    ):
        raise ValueError(f"Replace can't write text back into {raw_type} column {column!r}.")
    label = value if upper == "VARCHAR" else _duckdb_display_text(value, raw_type)
    if upper == "TIMESTAMP WITH TIME ZONE":
        # The grid shows UTC whatever the TimeZone of the connection running the generated code.
        wall = _duckdb_timestamp_text(f"system.main.timezone('UTC', {value})", False)
        label = (
            f"CASE WHEN system.main.isfinite({value}) THEN system.main.concat({wall}, '+00:00') "
            f"ELSE CAST({value} AS VARCHAR) END"
        )
    if upper in {"FLOAT", "DOUBLE"}:
        label = f"CASE WHEN system.main.isnan({value}) THEN NULL ELSE {label} END"
    if whole_cell:
        changed = (
            f"CASE WHEN system.main.regexp_full_match({label}, {literal(pattern)}) THEN {literal(replacement)} END"
        )
    else:
        rewrite = literal(replacement.replace("\\", "\\\\"))
        changed = (
            f"CASE WHEN system.main.regexp_matches({label}, {literal(pattern)}) "
            f"THEN system.main.regexp_replace({label}, {literal(pattern)}, {rewrite}, 'g') END"
        )
    changed = f"CASE WHEN ({changed}) IS DISTINCT FROM ({label}) THEN {changed} END"

    problems = []
    if upper == "BOOLEAN":
        typed = f"CASE system.main.lower({text}) WHEN 'true' THEN TRUE WHEN 'false' THEN FALSE END"
        problems.append((f"{typed} IS NULL", "True or False"))
    elif upper in bounds:
        typed = f"TRY_CAST({text} AS {upper})"
        low, high = bounds[upper]
        problems.append((f"NOT system.main.regexp_full_match({text}, '[+-]?[0-9]+')", "a whole number"))
        problems.append((f"{typed} IS NULL", f"a whole number from {low} to {high}"))
    elif upper in {"FLOAT", "DOUBLE"}:
        typed = f"TRY_CAST({text} AS {upper})"
        number = r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|(?i:[+-]?inf(?:inity)?|nan)"
        problems.append((f"NOT system.main.regexp_full_match({text}, {literal(number)})", "a number"))
        overflow = f"system.main.isinf({typed}) AND NOT system.main.contains(system.main.lower({text}), 'inf')"
        problems.append((overflow, "a number this column can store"))
    elif decimal:
        precision, scale = int(decimal.group(1)), int(decimal.group(2))
        typed = f"TRY_CAST({text} AS {upper})"
        grammar = r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)"
        problems.append((f"NOT system.main.regexp_full_match({text}, {literal(grammar)})", "a decimal number"))
        places = literal(r"\.[0-9]{" + str(scale) + r"}[0-9]*[1-9]")
        problems.append(
            (f"system.main.regexp_matches({text}, {places})", f"a decimal number with at most {scale} decimal places")
        )
        problems.append((f"{typed} IS NULL", f"a decimal number with at most {precision} digits"))
    elif upper == "DATE":
        shaped = f"system.main.regexp_full_match({text}, '[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}')"
        typed = f"TRY_CAST(CASE WHEN {shaped} THEN {text} END AS DATE)"
        problems.append((f"{typed} IS NULL", "a date like 2024-01-31"))
    elif upper in fraction_digits:
        grammar = (
            r"^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]{1,9}))?)?)?"
            r"(Z|[+-][0-9]{2}:[0-9]{2})?$"
        )
        parts = (
            f"system.main.regexp_extract({text}, {literal(grammar)}, "
            "['date', 'hour', 'minute', 'second', 'fraction', 'offset'])"
        )

        def part(name, default=""):
            field = f"system.main.struct_extract({parts}, '{name}')"
            return f"COALESCE(system.main.nullif({field}, ''), '{default}')" if default else field

        digits = fraction_digits[upper]
        fraction = f"system.main.rpad({part('fraction')}, 9, '0')"
        canonical = (
            f"system.main.concat({part('date')}, ' ', {part('hour', '00')}, ':', {part('minute', '00')}, ':', "
            f"{part('second', '00')}, '.', " + (fraction if digits == 9 else f"system.main.left({fraction}, 6)") + ")"
        )
        offset = part("offset")
        problems.append((f"{part('date')} = ''", "a date and time like 2024-01-31T09:30:00"))
        extra = literal("^[0-9]{" + str(digits) + "}[0-9]*[1-9]")
        problems.append(
            (
                f"system.main.regexp_matches({fraction}, {extra})",
                f"a time with at most {digits} decimal places" if digits else "a time in whole seconds",
            )
        )
        if upper == "TIMESTAMP WITH TIME ZONE":
            problems.append((f"{offset} = ''", "a date and time with a UTC offset such as +00:00"))
            zone = f"CASE WHEN {offset} = 'Z' THEN '+00:00' ELSE {offset} END"
            typed = f"TRY_CAST(system.main.concat({canonical}, {zone}) AS TIMESTAMPTZ)"
        else:
            problems.append((f"{offset} <> ''", "a date and time without a UTC offset"))
            typed = f"TRY_CAST({canonical} AS {'TIMESTAMP_NS' if digits == 9 else 'TIMESTAMP'})"
            if digits < 6:
                typed = f"CAST({typed} AS {upper})"
        problems.append((f"{typed} IS NULL", "a valid date and time"))
    elif upper.startswith("ENUM("):
        typed = f"TRY_CAST({text} AS {raw_type})"
        problems.append((f"{typed} IS NULL", "one of the column's categories"))
    elif upper == "UUID":
        typed = f"TRY_CAST({text} AS UUID)"
        problems.append((f"{typed} IS NULL", "a UUID like 123e4567-e89b-12d3-a456-426614174000"))
    else:
        typed = text
    return changed, typed, problems


def _duckdb_lookup_reader(path: str, file_format: str) -> str:
    """The table expression reading a lookup file with the options DuckDB file sessions use."""
    literal = _sql_literal(_literal_file_path(path))
    if file_format in {"csv", "tsv"}:
        delimiter = _sql_literal("\t" if file_format == "tsv" else ",")
        return (
            f"system.main.read_csv({literal}, delim = {delimiter}, header = true, encoding = 'utf-8', "
            "quote = '\"', comment = '', skip = 0)"
        )
    if file_format == "parquet":
        reader = f"system.main.read_parquet({literal})"
        connection = _connect()
        try:
            durations = _parquet_duration_replacements(connection, path)
        finally:
            connection.close()
        return f"(SELECT * REPLACE ({durations}) FROM {reader})" if durations else reader
    return f"system.main.read_json({literal}, format = 'newline_delimited')"


_DURATION_MICROSECONDS = {
    "s": "system.main.to_microseconds({} * 1000000)",
    "ms": "system.main.to_microseconds({} * 1000)",
    "us": "system.main.to_microseconds({})",
    "ns": "system.main.to_microseconds({} // 1000)",
}


def _parquet_duration_replacements(connection: Any, path: str) -> str:
    """The ``* REPLACE`` list reading a Parquet file's Arrow Duration columns as INTERVAL, or ``""`` for none.

    Arrow writers store durations as plain INT64 values. Nanoseconds truncate toward zero to microseconds, as DuckDB
    casts TIMESTAMP_NS to TIMESTAMP.
    """
    literal = _sql_literal(_literal_file_path(path))
    metadata_rows = connection.execute(
        f"SELECT value FROM system.main.parquet_kv_metadata({literal}) WHERE key = ? "
        f"AND system.main.octet_length(value) <= {MAX_ARROW_SCHEMA_BYTES}",
        [ARROW_SCHEMA_KEY],
    ).fetchall()
    metadata = metadata_rows[0] if metadata_rows else None
    if metadata is None:
        return ""
    described = connection.sql(f"SELECT * FROM system.main.read_parquet({literal}) LIMIT 0")
    names = [str(name) for name in described.columns]
    units = arrow_duration_units(bytes(metadata[0]), names)
    return ", ".join(
        f"{_DURATION_MICROSECONDS[units[name]].format(_quote_ident(name))} AS {_quote_ident(name)}"
        for name, kind in zip(names, described.types, strict=True)
        if name in units and str(kind) == "BIGINT"
    )


def _duckdb_lookup_columns(frame, columns, types, path, lookup_sql, keys, outputs, relation, rows, order=None):
    """Append looked-up columns to ``frame``, keeping every row and its order.

    ``lookup_sql`` is a table expression reading the lookup data, ``keys`` lists (column, lookup column) pairs and
    ``outputs`` (lookup column, new column) pairs. ``relation`` composes SQL over ``ow`` into a new relation and
    ``rows`` fetches a query's rows. ``order`` names a column that already ascends in row order; without it the rows
    are numbered first, which is slower. A key with a missing part never matches, and a complete key may appear in
    at most one lookup row.
    """

    def ident(name):
        return '"' + name.replace('"', '""') + '"'

    try:
        described = relation(frame, "SELECT * FROM " + lookup_sql + " AS ow_lookup LIMIT 0")
    except _duckdb_runtime_errors() as error:
        raise ValueError(f"Couldn't read the lookup file {path!r}: {error}") from error
    lookup_columns = [(str(name), str(kind)) for name, kind in zip(described.columns, described.types, strict=True)]
    needed = {name for _, name in keys} | {name for name, _ in outputs}
    check_lookup_columns(
        [(name, _semantic_type(kind)) for name, kind in lookup_columns if name in needed],
        [(column, _semantic_type(types[columns.index(column)]), name) for column, name in keys],
        outputs,
        columns,
    )
    lookup_types = dict(lookup_columns)
    numbered = order is None
    if numbered:
        folded = {name.casefold() for name in columns}
        order = "__ow_lookup_order"
        while order.casefold() in folded:
            order += "_"
    matches, conditions, present = [], [], []
    for index, (column, name) in enumerate(keys):
        left_type, right_type = types[columns.index(column)], lookup_types[name]
        left, right = "ow_lookup_left." + ident(column), ident(name)
        if _semantic_type(left_type) == "string":
            left, right = "CAST(" + left + " AS VARCHAR)", "CAST(" + right + " AS VARCHAR)"
        elif left_type != right_type and _semantic_type(left_type) == "integer":
            pair = (left_type.upper(), right_type.upper())
            target = "UHUGEINT" if "UHUGEINT" in pair and all(item.startswith("U") for item in pair) else "HUGEINT"
            left, right = "CAST(" + left + " AS " + target + ")", "CAST(" + right + " AS " + target + ")"
        match = ident("__ow_lookup_match_" + str(index))
        matches.append(right + " AS " + match)
        present.append(right + " IS NOT NULL")
        conditions.append(left + " = ow_lookup_right." + match)
    values = [
        ident(name) + " AS " + ident("__ow_lookup_value_" + str(index)) for index, (name, _) in enumerate(outputs)
    ]
    lookup_rows = (
        "SELECT " + ", ".join(matches + values) + " FROM " + lookup_sql + " AS ow_lookup WHERE " + " AND ".join(present)
    )
    match_names = ", ".join(ident("__ow_lookup_match_" + str(index)) for index in range(len(keys)))
    repeated = rows(
        frame,
        "SELECT " + match_names + " FROM (SELECT *, system.main.count(*) OVER (PARTITION BY " + match_names + ") "
        "AS ow_lookup_count FROM (SELECT *, system.main.row_number() OVER () AS ow_lookup_row FROM ("
        + lookup_rows
        + ") AS ow_lookup_rows) AS ow_lookup_numbered) AS ow_lookup_counted WHERE ow_lookup_count > 1 "
        "ORDER BY ow_lookup_row LIMIT 1",
    )
    if repeated:
        raise ValueError(lookup_duplicate_message([name for _, name in keys], list(repeated[0])))
    added = ", ".join(
        "ow_lookup_right." + ident("__ow_lookup_value_" + str(index)) + " AS " + ident(new_column)
        for index, (_, new_column) in enumerate(outputs)
    )
    if numbered:
        left = "ow_lookup_left.* EXCLUDE (" + ident(order) + ")"
        source = "(SELECT *, system.main.row_number() OVER () AS " + ident(order) + " FROM ow)"
    else:
        left, source = "ow_lookup_left.*", "ow"
    return relation(
        frame,
        "SELECT "
        + left
        + ", "
        + added
        + " FROM "
        + source
        + " AS ow_lookup_left LEFT JOIN ("
        + lookup_rows
        + ") AS ow_lookup_right ON "
        + " AND ".join(conditions)
        + " ORDER BY ow_lookup_left."
        + ident(order),
    )


def _duckdb_replace_matches(
    frame, columns, types, column, find, match_case, replacement, whole_cell, row, relation, rows
):
    """Replace the text Find matches in one column's cells, then convert each new text back to the column's type.

    ``relation`` composes SQL over ``ow`` into a new relation and ``rows`` fetches a query's rows. Distinct values
    are checked before any row changes, so a refused text names itself instead of failing during a later read.
    """

    def ident(name):
        return '"' + name.replace('"', '""') + '"'

    raw_type = types[columns.index(column)]
    upper = raw_type.upper()
    pattern = _open_wrangler_replace_pattern(find, match_case, upper.startswith("TIMESTAMP"))
    value = ident(column)
    folded = {name.casefold() for name in columns}
    text_name = "__ow_replace_text"
    while text_name.casefold() in folded:
        text_name += "_"
    text = ident(text_name)
    if row is not None:
        height = rows(frame, "SELECT system.main.count(*) FROM ow")[0][0]
        if not 0 <= row < height:
            raise ValueError(f"Replace targets row {row + 1:,}, but the dataframe has {height:,} rows.")
        distinct = (
            f"SELECT {value} AS value FROM (SELECT {value}, row_number() OVER () AS __ow_position FROM ow) "
            f"AS ow_numbered WHERE __ow_position = {row + 1}"
        )
    elif upper in {"FLOAT", "DOUBLE"}:
        # DISTINCT merges signed zeros, which the grid spells as 0.0 and -0.0.
        distinct = (
            f"SELECT DISTINCT {value} AS value FROM ow WHERE NOT ({value} = 0) UNION ALL "
            f"SELECT CASE WHEN negative THEN CAST('-0.0' AS {upper}) ELSE CAST(0 AS {upper}) END FROM "
            f"(SELECT DISTINCT system.main.signbit({value}) AS negative FROM ow WHERE {value} = 0) AS ow_zeros"
        )
    else:
        distinct = f"SELECT DISTINCT {value} AS value FROM ow"
    changed, typed, problems = _duckdb_replace_matches_sql(
        '"value"', raw_type, column, pattern, replacement, whole_cell, text
    )
    if problems:
        problem = " ".join(f"WHEN {condition} THEN {index}" for index, (condition, _) in enumerate(problems))
        # The LIMIT keeps DuckDB from pushing the check below DISTINCT, which would spell every row.
        refused = rows(
            frame,
            f"SELECT {text}, problem FROM (SELECT {text}, CASE {problem} END AS problem FROM "
            f"(SELECT {changed} AS {text} FROM (SELECT * FROM ({distinct}) AS ow_distinct LIMIT {2**63 - 1}) "
            f"AS ow_values) AS ow_changes WHERE {text} IS NOT NULL) AS ow_checked "
            "WHERE problem IS NOT NULL ORDER BY problem LIMIT 1",
        )
        if refused:
            raise ValueError(
                f"Replacing in {column!r} gives {refused[0][0]!r}, which isn't {problems[refused[0][1]][1]}."
            )
    changed, typed, _ = _duckdb_replace_matches_sql(value, raw_type, column, pattern, replacement, whole_cell, text)
    if row is not None:
        changed = f"CASE WHEN row_number() OVER () = {row + 1} THEN {changed} END"
    frame = relation(frame, f"SELECT *, {changed} AS {text} FROM ow")
    return relation(
        frame,
        f"SELECT * EXCLUDE ({text}) REPLACE (CASE WHEN {text} IS NULL THEN {value} ELSE {typed} END AS {value}) "
        "FROM ow",
    )


def _duckdb_temporal_output(expression: str, dtype: Any, depth: int = 0) -> str | None:
    """Format affected output leaves before Python fetch, without changing stored types."""
    if "TIMESTAMP_NS" not in str(dtype):
        return None
    from duckdb import sqltype
    from duckdb.sqltypes import DuckDBPyType

    if isinstance(dtype, str):
        dtype = sqltype(dtype)
    if dtype.id == "timestamp_ns":
        return _duckdb_timestamp_ns_text(expression)
    # Union fetch discards its member tag.
    if dtype.id not in {"list", "array", "struct", "map"}:
        return None
    children = [(name, child) for name, child in dtype.children if isinstance(child, DuckDBPyType)]
    item = _quote_ident(f"_ow_temporal_{depth}")
    if dtype.id in {"list", "array"}:
        child = _duckdb_temporal_output(item, children[0][1], depth + 1)
        return f"system.main.list_transform({expression}, lambda {item}: ({child}))" if child else None
    fields = []
    changed = False
    for name, child_type in children:
        source = (
            f"{item}.{_quote_ident(name)}"
            if dtype.id == "map"
            else f"system.main.struct_extract({expression}, {_sql_literal(name)})"
        )
        child = _duckdb_temporal_output(source, child_type, depth + 1)
        changed |= child is not None
        fields.append(f"{_quote_ident(name)} := ({child or source})")
    if not changed:
        return None
    result = f"system.main.struct_pack({', '.join(fields)})"
    if dtype.id == "map":
        result = (
            f"system.main.map_from_entries(system.main.list_transform(system.main.map_entries({expression}), "
            f"lambda {item}: ({result})))"
        )
    return f"CASE WHEN {expression} IS NULL THEN NULL ELSE {result} END"


def _duckdb_query_output(expression: str, raw_type: str) -> tuple[str | None, bool]:
    output = _duckdb_temporal_output(expression, raw_type)
    if not raw_type.startswith("MAP(UNION("):
        return output, False
    from duckdb import sqltype

    def compound_key(dtype: Any) -> bool:
        if dtype.id == "union":
            return any(compound_key(child) for _name, child in dtype.children)
        return dtype.id in {"list", "array", "map", "struct", "variant"}

    # DuckDB uses key/value lists if any declared Union member is compound,
    # even when that member is inactive. Scalar members instead become dict keys.
    if compound_key(sqltype(raw_type).children[0][1]):
        return output, False
    return output, True


def _duckdb_query_cell(value: Any, raw_type: str, map_cardinality: int | None = None) -> dict[str, Any]:
    if map_cardinality is not None and len(value) != map_cardinality:
        raise EngineError("DuckDB Map entries cannot remain distinct when converted for display.")
    if raw_type == "FLOAT":
        return narrow_float_cell(value)
    if raw_type != "TIMESTAMP_NS" or value is None:
        return normalize_cell(value)
    return {"kind": "datetime", "raw": value, "display": value, "isNull": False, "isNaN": False}


def _relation_first_row(relation: Any) -> tuple[Any, ...] | None:
    rows = relation.limit(1).fetchall()
    return rows[0] if rows else None


def _execute_scalar(connection: Any, source_sql: str, query: str) -> Any:
    rows = connection.execute(_compose_sql(source_sql, query)).fetchall()
    return None if not rows else rows[0][0]


def _duckdb_struct_field_projection(columns: list[str], types: Any, column: str, fields: list[dict[str, str]]) -> str:
    from typing import cast

    from duckdb import sqltype
    from duckdb.sqltypes import DuckDBPyType

    if column not in columns:
        raise ValueError("Extract Struct Fields requires a current native Struct column.")
    dtype = sqltype(str(types[columns.index(column)]))
    if dtype.id != "struct":
        raise ValueError("Extract Struct Fields requires a current native Struct column.")
    selected = [field["field"] for field in fields]
    outputs = [field["newColumn"] for field in fields]
    if not 1 <= len(fields) <= 64 or len(set(selected)) != len(selected):
        raise ValueError("Extract Struct Fields requires 1 to 64 distinct direct fields.")
    keys = [name.casefold() for name in outputs]
    if len(set(keys)) != len(keys) or set(keys).intersection(name.casefold() for name in columns):
        raise ValueError("Extract Struct Fields would create duplicate DuckDB column names.")
    if any(name.casefold().startswith(INTERNAL_ROW_ID_PREFIX.casefold()) for name in [column, *outputs]):
        raise ValueError("Extract Struct Fields cannot address private row-identity columns.")
    children = cast(dict[str, DuckDBPyType], dict(dtype.children))
    for name in selected:
        if name not in children:
            raise ValueError("Extract Struct Fields requires exact current direct field names.")
        if children[name].id not in {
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
            "float",
            "double",
            "decimal",
            "varchar",
            "enum",
            "uuid",
            "boolean",
            "date",
            "timestamp",
            "timestamp_s",
            "timestamp_ms",
            "timestamp_ns",
            "timestamp with time zone",
            "interval",
            "blob",
            "bit",
        }:
            raise ValueError("Extract Struct Fields supports only native scalar fields.")
    projections = ["*"]
    for name, output in zip(selected, outputs, strict=True):
        literal = "'" + name.replace("'", "''") + "'"
        projections.append(f"system.main.struct_extract({_quote_ident(column)}, {literal}) AS {_quote_ident(output)}")
    return ", ".join(projections)


def _quote_ident(value: Any) -> str:
    return '"' + str(value).replace('"', '""') + '"'


def _identifier_list(values: Iterable[Any]) -> str:
    return ", ".join(_quote_ident(value) for value in values)


def _sql_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if isnan(value):
            return "CAST('NaN' AS DOUBLE)"
        if isinf(value):
            return "CAST('-Infinity' AS DOUBLE)" if value < 0 else "CAST('Infinity' AS DOUBLE)"
        return repr(value)
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, datetime):
        timestamp_type = "TIMESTAMPTZ" if value.tzinfo is not None and value.utcoffset() is not None else "TIMESTAMP"
        return f"{timestamp_type} {_sql_literal(value.isoformat(sep=' '))}"
    if isinstance(value, date):
        return f"DATE {_sql_literal(value.isoformat())}"
    if isinstance(value, timedelta):
        return f"INTERVAL {_sql_literal(_timedelta_seconds_text(value) + ' seconds')}"
    if isinstance(value, bytes):
        return f"system.main.from_hex({_sql_literal(value.hex())})"
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(_sql_literal(item) for item in value) + "]"
    text = str(value)
    if "\0" in text:
        return f"system.main.decode(system.main.from_hex('{text.encode('utf-8').hex()}'))"
    text = text.replace("'", "''")
    return f"'{text}'"


def _duckdb_decimal_literal(value: Any) -> str:
    decimal_value = value if isinstance(value, Decimal) else Decimal(value)
    fixed = format(decimal_value, "f")
    exponent = decimal_value.as_tuple().exponent
    if not isinstance(exponent, int):
        raise ValueError("Decimal replacement must be finite")
    scale = max(-exponent, 0)
    return f"CAST({_sql_literal(fixed)} AS DECIMAL(38, {scale}))"


def _duckdb_decimal_spec(raw_type: str) -> tuple[int, int]:
    match = _DUCKDB_DECIMAL_TYPE.fullmatch(raw_type.strip())
    if match is None:
        raise EngineError(f"DuckDB decimal type has no portable precision and scale: {raw_type}")
    return int(match.group(1)), int(match.group(2))


def _duckdb_datetime_is_aware(raw_type: str) -> bool:
    normalized = raw_type.upper().replace("_", " ")
    return "WITH TIME ZONE" in normalized or "TIMESTAMPTZ" in normalized


def _duckdb_temporal_cast_expression(
    column: str, raw_type: str, target_type: str, input_format: str | None = None
) -> str:
    if input_format is not None:
        if raw_type != "VARCHAR":
            raise ValueError("Datetime input format requires a text column. Convert the column to Text first.")
        format, pattern, year_start = {
            "DD/MM/YYYY": ("%d/%m/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 7),
            "MM/DD/YYYY": ("%m/%d/%Y", r"[0-9]{2}/[0-9]{2}/[0-9]{4}", 7),
            "YYYY-MM-DD": ("%Y-%m-%d", r"[0-9]{4}-[0-9]{2}-[0-9]{2}", 1),
        }[input_format]
        return (
            f"system.main.try_strptime(CASE WHEN system.main.regexp_full_match({column}, '{pattern}') "
            f"AND system.main.substr({column}, {year_start}, 4) <> '0000' THEN {column} END, '{format}')"
        )
    if target_type == "TIMESTAMP" and _semantic_type(raw_type) == "datetime":
        return column
    native_cast = f"try_cast({column} AS {target_type})"
    if target_type != "DATE" or raw_type != "TIMESTAMP_NS":
        return native_cast
    ticks = f"system.main.epoch_ns({column})"
    days = f"({ticks} // 86400000000000) - CASE WHEN {ticks} % 86400000000000 < 0 THEN 1 ELSE 0 END"
    return (
        f"CASE WHEN system.main.isfinite({column}) "
        f"THEN DATE '1970-01-01' + CAST(({days}) AS INTEGER) ELSE {native_cast} END"
    )


def _duckdb_scalar_cast_expression(column: str, raw_type: str, target: str) -> str:
    semantic_type = _semantic_type(raw_type)
    native = {"integer": "BIGINT", "float": "DOUBLE", "boolean": "BOOLEAN"}[target]
    if semantic_type == "string":
        whitespace = "system.main.concat(' ', system.main.chr(9), system.main.chr(13), system.main.chr(10))"
        text = f"system.main.trim(CAST({column} AS VARCHAR), {whitespace})"
        if target == "boolean":
            return (
                f"CASE WHEN system.main.regexp_full_match({text}, '[Tt][Rr][Uu][Ee]') THEN true "
                f"WHEN system.main.regexp_full_match({text}, '[Ff][Aa][Ll][Ss][Ee]') THEN false END"
            )
        pattern = "[+-]?[0-9]+" if target == "integer" else r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?"
        parsed = f"try_cast(CASE WHEN system.main.regexp_full_match({text}, '{pattern}') THEN {text} END AS {native})"
        return parsed if target == "integer" else f"CASE WHEN system.main.isfinite({parsed}) THEN {parsed} END"
    if semantic_type == "boolean":
        return f"CAST({column} AS {native})"
    if semantic_type not in {"integer", "float", "decimal"}:
        raise ValueError("Convert type cannot turn values of this column type into the selected type.")
    if target == "boolean":
        if semantic_type == "float":
            return f"CASE WHEN system.main.isnan({column}) THEN NULL ELSE {column} <> 0 END"
        return f"{column} <> 0"
    if target == "integer" and semantic_type != "integer":
        return f"try_cast(system.main.trunc({column}) AS BIGINT)"
    return f"try_cast({column} AS {native})"


def _duckdb_datetime_format_expression(column: str, raw_type: str, format_literal: str) -> str:
    if raw_type == "TIMESTAMP_NS":
        # The native nanosecond formatter rejects some lower endpoints that
        # remain exactly representable by the existing microsecond formatter.
        return (
            f"CASE WHEN system.main.epoch_ns({column}) % 1000 = 0 "
            f"THEN strftime(try_cast({column} AS TIMESTAMP), {format_literal}) "
            f"ELSE strftime({column}, {format_literal}) END"
        )
    value = column if _semantic_type(raw_type) in {"date", "datetime"} else f"try_cast({column} AS TIMESTAMP)"
    return f"strftime({value}, {format_literal})"


def _timedelta_seconds_text(value: timedelta) -> str:
    total_microseconds = ((value.days * 86_400) + value.seconds) * 1_000_000 + value.microseconds
    sign = "-" if total_microseconds < 0 else ""
    whole_seconds, microseconds = divmod(abs(total_microseconds), 1_000_000)
    if microseconds == 0:
        return f"{sign}{whole_seconds}"
    fraction = f"{microseconds:06d}".rstrip("0")
    return f"{sign}{whole_seconds}.{fraction}"


def _semantic_type(raw_type: str) -> str:
    lowered = raw_type.lower()
    if re.search(r"\[\d*\]$", lowered):
        return "list"
    lowered = lowered.split("(", 1)[0]
    if lowered.startswith(("list", "array")):
        return "list"
    if lowered.startswith(("struct", "map", "union")):
        return "struct"
    integer_tokens = (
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
    if any(token in lowered for token in integer_tokens):
        return "integer"
    if "decimal" in lowered:
        return "decimal"
    if any(token in lowered for token in ("float", "double", "real")):
        return "float"
    if "bool" in lowered:
        return "boolean"
    if "timestamp" in lowered:
        return "datetime"
    if lowered == "date":
        return "date"
    if "interval" in lowered:
        return "duration"
    if lowered in {"blob", "bit"}:
        return "binary"
    if any(token in lowered for token in ("varchar", "char", "enum", "uuid")):
        return "string"
    return "unknown"


def _duckdb_pivot_wider_identifier_expression(name: str, raw_type: str) -> str:
    semantic_type = _semantic_type(raw_type)
    if semantic_type not in {
        "string",
        "integer",
        "float",
        "decimal",
        "boolean",
        "datetime",
        "date",
        "duration",
        "binary",
    }:
        raise EngineError(
            "Pivot wider identifier columns must use the portable group-key scalar family; "
            f"{name!r} is {semantic_type!r}."
        )
    identifier = _quote_ident(name)
    grouped = _case_sensitive_group_value(identifier, raw_type)
    return f"CASE WHEN {_valid_predicate(identifier, raw_type)} THEN {grouped} ELSE NULL END"


def _is_float_type(raw_type: str) -> bool:
    return raw_type.strip().lower() in {"float", "double", "real"}


def _is_integer_type(raw_type: str) -> bool:
    return _semantic_type(raw_type) == "integer"


def _case_sensitive_group_value(identifier: str, raw_type: str) -> str:
    """Return a collation-free value for public exact grouping semantics."""
    lowered = raw_type.strip().lower()
    if lowered in {"varchar", "char"} or lowered.startswith(("varchar(", "char(")):
        return f"encode({identifier})"
    return identifier


def _nan_predicate(identifier: str, raw_type: str) -> str:
    return f"({identifier} IS NOT NULL AND system.main.isnan({identifier}))" if _is_float_type(raw_type) else "FALSE"


def _valid_predicate(identifier: str, raw_type: str) -> str:
    if _is_float_type(raw_type):
        return f"({identifier} IS NOT NULL AND NOT system.main.isnan({identifier}))"
    return f"{identifier} IS NOT NULL"


def _finite_predicate(identifier: str, raw_type: str) -> str:
    if _is_float_type(raw_type):
        return f"({identifier} IS NOT NULL AND system.main.isfinite({identifier}))"
    return f"{identifier} IS NOT NULL"


def _duckdb_interpolation_coordinate_projection(
    identifier: str,
    raw_type: str,
    minimum: str,
) -> tuple[str, str]:
    semantic_type = _semantic_type(raw_type)
    if semantic_type == "float":
        return f"CAST({identifier} AS DOUBLE)", "TRUE"
    if semantic_type == "integer":
        exact = f"(CAST({identifier} AS HUGEINT) - CAST({minimum} AS HUGEINT))"
        projected = f"CAST({exact} AS DOUBLE)"
        return projected, f"CAST({projected} AS HUGEINT) = {exact}"
    if semantic_type == "decimal":
        exact = f"({identifier} - {minimum})"
        projected = f"CAST({exact} AS DOUBLE)"
        return projected, f"CAST({projected} AS {raw_type}) = {exact}"
    if semantic_type == "date":
        exact = f"date_diff('day', {minimum}, {identifier})"
    elif raw_type.strip().lower().startswith("timestamp_ns"):
        exact = f"(epoch_ns({identifier}) - epoch_ns({minimum}))"
    else:
        exact = f"date_diff('microsecond', {minimum}, {identifier})"
    projected = f"CAST({exact} AS DOUBLE)"
    return projected, f"CAST({projected} AS BIGINT) = {exact}"


def _numeric_histogram_plan(
    identifier: str,
    raw_type: str,
    *,
    minimum: Any,
    maximum: Any,
    finite_count: int,
    distinct_count: int,
) -> tuple[dict[str, Any] | None, float, float, list[str], int | None]:
    finite = _finite_predicate(identifier, raw_type)
    bin_count = numeric_histogram_bin_count(finite_count, distinct_count)
    minimum_float = _finite_float(minimum)
    maximum_float = _finite_float(maximum)
    edges = numeric_histogram_edges(minimum_float, maximum_float, bin_count)
    if minimum_float is None or maximum_float is None or not edges:
        return {"kind": "numeric", "bins": []}, 0.0, 0.0, [], None
    if minimum_float == maximum_float:
        return (
            numeric_visualization_from_bin_counts(
                minimum_float,
                maximum_float,
                [finite_count],
            ),
            minimum_float,
            maximum_float,
            [],
            None,
        )

    numeric_value = f"CAST({identifier} AS DOUBLE)"
    # DuckDB's native histogram uses right-closed upper bounds. Move each
    # internal edge down by one DuckDB DOUBLE so it matches the existing
    # left-closed/right-open bins, then read the bounded counts in map order.
    # Adjacent extreme floats can collapse those boundaries; keep the exact
    # predicate fallback for that case.
    boundaries = tuple([nextafter(edge, -inf) for edge in edges[1:-1]] + [maximum_float])
    if all(left < right for left, right in zip(boundaries, boundaries[1:], strict=False)):
        boundary_sql = ", ".join(
            [
                f"system.main.nextafter(CAST({_sql_literal(edge)} AS DOUBLE), CAST('-Infinity' AS DOUBLE))"
                for edge in edges[1:-1]
            ]
            + [f"CAST({_sql_literal(maximum_float)} AS DOUBLE)"]
        )
        return (
            None,
            minimum_float,
            maximum_float,
            [
                f"system.main.map_values(system.main.histogram({numeric_value}, [{boundary_sql}]) "
                f"FILTER (WHERE {finite}))"
            ],
            len(boundaries),
        )

    count_expressions = []
    for bin_index in range(bin_count):
        if bin_index == 0:
            interval = f"{numeric_value} < {_sql_literal(edges[1])}"
        elif bin_index == bin_count - 1:
            interval = f"{numeric_value} >= {_sql_literal(edges[bin_index])}"
        else:
            interval = (
                f"{numeric_value} >= {_sql_literal(edges[bin_index])} "
                f"AND {numeric_value} < {_sql_literal(edges[bin_index + 1])}"
            )
        count_expressions.append(f"system.main.count(*) FILTER (WHERE {finite} AND ({interval}))")
    return None, minimum_float, maximum_float, count_expressions, None


def _numeric_histogram_counts(values: Sequence[Any], native_bin_count: int | None) -> list[Any]:
    if native_bin_count is None:
        return list(values)
    if len(values) != 1 or not isinstance(values[0], list) or len(values[0]) < native_bin_count:
        raise EngineError("DuckDB returned an invalid numeric histogram.")
    counts = [int(count or 0) for count in values[0][:native_bin_count]]
    counts[-1] += sum(int(count or 0) for count in values[0][native_bin_count:])
    return counts


def _finite_float(value: Any) -> float | None:
    try:
        result = None if value is None else float(value)
        return result if result is None or isfinite(result) else None
    except (TypeError, ValueError, OverflowError):
        return None


def _duckdb_numeric_zero(semantic_type: str, raw_type: str) -> int | float | Decimal:
    if semantic_type == "integer":
        return 0
    if semantic_type == "decimal":
        match = _DUCKDB_DECIMAL_TYPE.fullmatch(raw_type)
        scale = int(match.group(2)) if match is not None else 0
        return Decimal((0, (0,), -scale))
    return 0.0


def _unique_internal(existing: Iterable[str], base: str) -> str:
    names = {str(name).casefold() for name in existing}
    candidate = base
    index = 0
    while candidate.casefold() in names:
        index += 1
        candidate = f"{base}_{index}"
    return candidate


def _ensure_duckdb_output_columns_available(existing: Iterable[Any], generated: Iterable[Any], operation: str) -> None:
    existing_names = [str(name) for name in existing]
    generated_names = [str(name) for name in generated]
    ensure_output_columns_available(existing_names, generated_names, operation)
    existing_folded = {name.casefold() for name in existing_names}
    generated_by_fold: dict[str, str] = {}
    collisions: set[str] = set()
    for name in generated_names:
        folded = name.casefold()
        if folded in existing_folded:
            collisions.add(name)
        previous = generated_by_fold.get(folded)
        if previous is not None:
            collisions.update((previous, name))
        else:
            generated_by_fold[folded] = name
    if collisions:
        raise EngineError(
            f"{operation} would create DuckDB column names that differ only by case: "
            f"{', '.join(sorted(collisions))}. Choose distinct output names."
        )


def _ensure_duckdb_pivot_output_columns_available(existing: Iterable[Any], generated: Iterable[Any]) -> None:
    existing_names = [str(name) for name in existing]
    generated_names = [str(name) for name in generated]
    if any(is_internal_row_id_label(name) for name in generated_names):
        raise EngineError("Pivot longer would create Open Wrangler's reserved private row-identity column.")
    existing_by_key = {portable_pivot_longer_name_key(name): name for name in existing_names}
    generated_by_key: dict[str, str] = {}
    collisions: set[str] = set()
    for name in generated_names:
        key = portable_pivot_longer_name_key(name)
        if key in existing_by_key:
            collisions.update((existing_by_key[key], name))
        previous = generated_by_key.get(key)
        if previous is not None:
            collisions.update((previous, name))
        generated_by_key[key] = name
    if collisions:
        raise EngineError("Pivot longer would create duplicate column names: " + ", ".join(sorted(collisions)))
    _ensure_duckdb_output_columns_available(existing_names, generated_names, "Pivot longer")


def _bound_duckdb_filter_model(model: Mapping[str, Any]) -> dict[str, Any]:
    return {
        **model,
        "filters": [
            {**column_filter, "column": bound_column_name(column_filter["column"], "filterRows")}
            for column_filter in model.get("filters", [])
        ],
        "sort": [{**rule, "column": bound_column_name(rule["column"], "filterRows")} for rule in model.get("sort", [])],
    }


def _filter_query(columns: Iterable[str], model: Mapping[str, Any], *, tiebreak: str | None = None) -> str:
    available = set(columns)
    column_conditions: list[str] = []
    for column_filter in model.get("filters", []):
        column = column_filter.get("column")
        if available and column not in available:
            continue
        identifier = _quote_ident(column)
        conditions: list[str] = []
        value_filter = column_filter.get("valueFilter")
        column_type = column_filter.get("type")
        if value_filter and (
            value_filter.get("selectedValues") or value_filter.get("includeNulls") or value_filter.get("includeNaN")
        ):
            alternatives: list[str] = []
            selected = [coerce_typed_view_value(value, column_type) for value in value_filter.get("selectedValues", [])]
            if selected:
                alternatives.append(f"{identifier} IN ({', '.join(_sql_literal(value) for value in selected)})")
            if value_filter.get("includeNulls"):
                alternatives.append(f"{identifier} IS NULL")
            if value_filter.get("includeNaN") and column_filter.get("type") == "float":
                alternatives.append(f"coalesce(system.main.isnan({identifier}), FALSE)")
            if not alternatives:
                alternatives.append("FALSE")
            conditions.append("(" + " OR ".join(alternatives) + ")")
        conditions.extend(
            _predicate_expression(identifier, predicate, column_type)
            for predicate in column_filter.get("predicates", [])
        )
        if conditions:
            operator = " OR " if column_filter.get("logic") == "or" else " AND "
            column_conditions.append("(" + operator.join(conditions) + ")")

    where = ""
    if column_conditions:
        operator = " OR " if model.get("logic") == "or" else " AND "
        where = " WHERE " + operator.join(column_conditions)

    order = _sort_clause(available, model)
    if order is None:
        return f"SELECT * FROM ow{where}"
    if tiebreak is not None:
        return f"SELECT * FROM ow{where} ORDER BY {order}, {_quote_ident(tiebreak)}"
    order_name = _unique_internal(available, "__ow_sort_order")
    return (
        f"SELECT * EXCLUDE ({_quote_ident(order_name)}) FROM "
        f"(SELECT *, row_number() OVER () AS {_quote_ident(order_name)} FROM ow{where}) AS sorted "
        f"ORDER BY {order}, {_quote_ident(order_name)}"
    )


def _sorted_order_query(available: set[str], order: str, row_id: str, row_id_order: bool) -> str:
    """Number rows exactly as ``_filter_query`` sorts them, breaking ties by row ID or by source position."""

    identity = _quote_ident(row_id)
    if row_id_order:
        return (
            f'SELECT system.main."-"(row_number() OVER (ORDER BY {order}, {identity}), 1) AS pos, '
            f"{identity} AS rid FROM ow"
        )
    ordinal = _quote_ident(_unique_internal(available, "__ow_sort_order"))
    return (
        f'SELECT system.main."-"(row_number() OVER (ORDER BY {order}, {ordinal}), 1) AS pos, {identity} AS rid '
        f"FROM (SELECT *, row_number() OVER () AS {ordinal} FROM ow) AS numbered"
    )


def _sort_clause(available: set[str], model: Mapping[str, Any]) -> str | None:
    rules = [rule for rule in model.get("sort", []) if not available or rule.get("column") in available]
    if not rules:
        return None
    return ", ".join(
        f"{_quote_ident(rule['column'])} {str(rule.get('direction', 'asc')).upper()} "
        f"NULLS {str(rule.get('nulls', 'last')).upper()}"
        for rule in rules
    )


def _unordered_view(frame: Any) -> Any:
    """Order-independent reads skip a sorted view's full sort."""
    unordered_sql = getattr(frame, "unordered_sql", None)
    if unordered_sql is None:
        return frame
    if isinstance(frame, DuckDBSqlPlan):
        return replace(
            frame,
            sql=unordered_sql,
            unordered_sql=None,
            row_id_order=frame.unordered_row_id_order,
            unordered_row_id_order=False,
            sorted_order_sql=None,
            unordered_rows_sql=None,
        )
    return replace(frame, sql=unordered_sql, unordered_sql=None)


def _unordered_rows(frame: Any) -> Any:
    """Counts and checks, which ignore row order and its ties, also skip a committed step's final sort."""
    frame = _unordered_view(frame)
    rows_sql = getattr(frame, "unordered_rows_sql", None)
    if rows_sql is None:
        return frame
    return replace(frame, sql=rows_sql, row_id_order=False, sorted_order_sql=None, unordered_rows_sql=None)


def _predicate_expression(identifier: str, predicate: Mapping[str, Any], column_type: str | None) -> str:
    operator = validate_view_predicate_operator(column_type, predicate.get("operator"))
    value = (
        coerce_typed_view_value(predicate.get("value"), column_type)
        if operator not in {"contains", "startsWith", "endsWith", "isNull", "isNotNull", "isNaN", "isNotNaN"}
        else predicate.get("value")
    )
    if operator == "isNull":
        return f"{identifier} IS NULL"
    if operator == "isNotNull":
        return f"{identifier} IS NOT NULL"
    if operator == "isNaN":
        return f"coalesce(system.main.isnan({identifier}), FALSE)" if column_type == "float" else "FALSE"
    if operator == "isNotNaN":
        return f"coalesce(NOT system.main.isnan({identifier}), TRUE)" if column_type == "float" else "TRUE"
    if operator == "equals":
        result = f"{identifier} = {_sql_literal(value)}"
    elif operator == "notEquals":
        result = f"{identifier} <> {_sql_literal(value)}"
    elif operator == "contains":
        result = (
            f"system.main.contains(system.main.translate(CAST({identifier} AS VARCHAR), {_sql_literal(_ASCII_UPPER)}, "
            f"{_sql_literal(_ASCII_LOWER)}), {_sql_literal(str(value).translate(_ASCII_TO_LOWER))})"
        )
    elif operator == "startsWith":
        result = f"system.main.starts_with(CAST({identifier} AS VARCHAR), {_sql_literal(str(value))})"
    elif operator == "endsWith":
        result = f"system.main.ends_with(CAST({identifier} AS VARCHAR), {_sql_literal(str(value))})"
    elif operator in {"gt", "gte", "lt", "lte"}:
        symbol = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[operator]
        result = f"{identifier} {symbol} {_sql_literal(value)}"
    else:
        second = _sql_literal(coerce_typed_view_value(predicate.get("secondValue"), column_type))
        result = f"({identifier} >= {_sql_literal(value)} AND {identifier} <= {second})"
    valid = f"{identifier} IS NOT NULL"
    if column_type == "float":
        valid += f" AND coalesce(NOT system.main.isnan({identifier}), FALSE)"
    return f"(({result}) AND {valid})"


def _duckdb_expression_sql(
    frame: Any,
    columns: Sequence[str],
    raw_types: Sequence[Any],
    node: Mapping[str, Any],
    expected: str | None = None,
) -> tuple[str, str]:
    kind = node["kind"]
    if kind == "literal":
        value = node["value"]
        if value is None:
            dtype = expected or "number"
            sql_type = {"number": "DOUBLE", "float": "DOUBLE", "string": "VARCHAR", "boolean": "BOOLEAN"}[dtype]
            return f"CAST(NULL AS {sql_type})", "null"
        if isinstance(value, bool):
            return f"CAST({_sql_literal(value)} AS BOOLEAN)", "boolean"
        if isinstance(value, str):
            return f"CAST({_sql_literal(value)} AS VARCHAR)", "string"
        return f"CAST({_sql_literal(float(value))} AS DOUBLE)", "number"
    if kind in {"column", "condition"}:
        column = bound_column_name(node["column"], "expression")
        if column not in columns:
            raise EngineError("Expression references a column outside the active dataframe.")
        raw_type = str(raw_types[columns.index(column)])
        if _semantic_type(raw_type) != node["columnType"]:
            raise EngineError("Expression input type no longer matches its declared type.")
        identifier = _quote_ident(column)
        if kind == "condition":
            return _predicate_expression(identifier, node["predicate"], node["columnType"]), "boolean"
        if node["columnType"] in {"integer", "float", "decimal"}:
            numeric = f"CAST({identifier} AS DOUBLE)"
            return f"CASE WHEN isfinite({numeric}) THEN {numeric} ELSE CAST(NULL AS DOUBLE) END", "number"
        if node["columnType"] == "string":
            return f"CAST({identifier} AS VARCHAR)", "string"
        return f"CAST({identifier} AS BOOLEAN)", "boolean"
    if kind == "binary":
        left, _ = _duckdb_expression_sql(frame, columns, raw_types, node["left"], "number")
        right, _ = _duckdb_expression_sql(frame, columns, raw_types, node["right"], "number")
        operator = node["operator"]
        if operator == "add":
            result = f"({left} + {right})"
        elif operator == "subtract":
            result = f"({left} - {right})"
        elif operator == "multiply":
            result = f"({left} * {right})"
        elif operator == "divide":
            result = f"({left} / {right})"
        elif operator == "modulo":
            result = f"({left} - {right} * floor({left} / {right}))"
        else:
            result = f"power({left}, {right})"
        return (
            f"CASE WHEN isfinite({result}) THEN {result} ELSE CAST(NULL AS DOUBLE) END",
            "number",
        )
    if kind == "call":
        function = node["function"]
        arguments = node["arguments"]
        if function in {"abs", "round", "clip", "log", "sqrt"}:
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, arguments[0], "number")
            if function == "abs":
                return f"abs({value})", "number"
            if function == "round":
                digits = int(arguments[1]["value"]) if len(arguments) == 2 else 0
                return f"round_even({value}, {digits})", "number"
            if function == "clip":
                minimum = f"CAST({_sql_literal(float(arguments[1]['value']))} AS DOUBLE)"
                maximum = f"CAST({_sql_literal(float(arguments[2]['value']))} AS DOUBLE)"
                return (
                    f"CASE WHEN {value} < {minimum} THEN {minimum} "
                    f"WHEN {value} > {maximum} THEN {maximum} ELSE {value} END",
                    "number",
                )
            if function == "log":
                return (
                    f"CASE WHEN {value} > 0 THEN ln({value}) ELSE CAST(NULL AS DOUBLE) END",
                    "number",
                )
            return (
                f"CASE WHEN {value} >= 0 THEN sqrt({value}) ELSE CAST(NULL AS DOUBLE) END",
                "number",
            )
        if function == "coalesce":
            values = [
                _duckdb_expression_sql(frame, columns, raw_types, argument, expected)[0] for argument in arguments
            ]
            node_type = expression_node_type(node)
            return f"coalesce({', '.join(values)})", (
                "boolean" if node_type == "boolean" else "string" if node_type == "string" else "number"
            )
        if function in {"lower", "upper", "trim"}:
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, arguments[0], "string")
            if function == "lower":
                return f"lower({value})", "string"
            if function == "upper":
                return f"upper({value})", "string"
            return f"trim({value}, {_sql_literal(_DUCKDB_EXPRESSION_TRIM_CHARACTERS)})", "string"
        if function == "length":
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, arguments[0], "string")
            return f"CAST(length({value}) AS DOUBLE)", "number"
        if function == "concat":
            values = [
                _duckdb_expression_sql(frame, columns, raw_types, argument, "string")[0] for argument in arguments
            ]
            return "(" + " || ".join(values) + ")", "string"
        raise EngineError(f"Unsupported expression function: {function}")
    if kind == "logic":
        operands = [
            _duckdb_expression_sql(frame, columns, raw_types, operand, "boolean")[0] for operand in node["operands"]
        ]
        if node["operator"] == "not":
            return f"(NOT coalesce({operands[0]}, FALSE))", "boolean"
        joiner = " AND " if node["operator"] == "and" else " OR "
        return "(" + joiner.join(f"coalesce({operand}, FALSE)" for operand in operands) + ")", "boolean"
    if kind == "case":
        branches = []
        branch_type = expected or "number"
        for branch in node["branches"]:
            condition, _ = _duckdb_expression_sql(frame, columns, raw_types, branch["when"], "boolean")
            value, _ = _duckdb_expression_sql(frame, columns, raw_types, branch["then"], branch_type)
            branches.append(f"WHEN coalesce({condition}, FALSE) THEN {value}")
        otherwise, _ = _duckdb_expression_sql(frame, columns, raw_types, node["otherwise"], branch_type)
        return f"CASE {' '.join(branches)} ELSE {otherwise} END", (
            "boolean" if branch_type == "boolean" else "string" if branch_type == "string" else "number"
        )
    raise EngineError(f"Unsupported expression node: {kind}")


def _duckdb_formula_scalar(value: Any) -> int | float:
    literal = formula_scalar_value(value)
    if isinstance(value, str) and not -(2**127) <= literal < 2**128:
        raise EngineError("DuckDB Formula integer text exceeds native 128-bit literal capacity.")
    return literal


def _guard_duckdb_integer_formula(
    left: str,
    right: str,
    operator: str,
    types: "Sequence[Any]",  # noqa: UP037 - Avoid caller globals in emitted annotations.
    expression: str,
) -> str:
    left_type, right_type, result_type = map(str, types)
    integer_types = {
        "TINYINT",
        "SMALLINT",
        "INTEGER",
        "BIGINT",
        "HUGEINT",
        "UTINYINT",
        "USMALLINT",
        "UINTEGER",
        "UBIGINT",
        "UHUGEINT",
    }
    bignum = operator in {"multiply", "modulo"} and "BIGNUM" in {left_type, right_type}
    if bignum:
        integer_types.add("BIGNUM")
    if left_type not in integer_types or right_type not in integer_types or result_type != "DOUBLE":
        return expression

    def native(function: str, *arguments: str) -> str:
        # All names below are fixed guard primitives, independent of caller macros.
        return f'system.main."{function}"(' + ", ".join(arguments) + ")"

    symbol = {"add": "+", "subtract": "-", "multiply": "*", "modulo": "%"}[operator]
    # Preserve the actual Formula operator lookup. Only the guard's own
    # arithmetic uses explicit builtins, so a wrong actual result is refused.
    query = (
        f"WITH operands AS (SELECT l, r, (l {symbol} r) AS actual FROM (SELECT {left} AS l, {right} AS r) AS selected)"
    )
    relation = "operands"
    bounded = []
    magnitude_inputs = {"l": "l", "r": "r"}
    checked_inputs = {"l": "l", "r": "r"}
    if bignum:
        checks = []
        for value, raw_type in (("l", left_type), ("r", right_type)):
            if raw_type == "BIGNUM":
                # Compare BIGNUM with BIGNUM before formatting; admitted text is at most 40 bytes.
                in_range = (
                    f"{value} >= '-170141183460469231731687303715884105728'::BIGNUM AND "
                    f"{value} <= '170141183460469231731687303715884105727'::BIGNUM"
                )
                checks.append(
                    f"CASE WHEN {in_range} THEN TRY_CAST(CAST({value} AS VARCHAR) AS HUGEINT) END AS {value}_checked"
                )
                checked_inputs[value] = f"{value}_checked"
                bounded.append(f"{value}_checked IS NOT NULL")
                magnitude_inputs[value] = f"coalesce({value}_checked, 0::HUGEINT)"
        query += ", checked_inputs AS (SELECT *, " + ", ".join(checks) + " FROM operands)"
        relation = "checked_inputs"
    if operator in {"add", "subtract"}:
        exact = native(symbol, "CAST(l AS BIGNUM)", "CAST(r AS BIGNUM)")
        valid = f"CAST({exact} AS VARCHAR) = CAST(CAST(actual AS BIGNUM) AS VARCHAR)"
    else:

        def magnitude(value: str, raw_type: str) -> str:
            value = magnitude_inputs[value]
            if raw_type.startswith("U"):
                return f"CAST({value} AS UHUGEINT)"
            # -(MIN + 1) fits the signed type; the unsigned +1 restores abs(MIN).
            positive = native("-", native("+", value, "1"))
            unsigned = native("+", f"CAST({positive} AS UHUGEINT)", "1::UHUGEINT")
            return f"CASE WHEN {value}<0 THEN {unsigned} ELSE CAST({value} AS UHUGEINT) END"

        query += (
            f", magnitudes AS (SELECT *, {magnitude('l', left_type)} AS lm, "
            f"{magnitude('r', right_type)} AS rm FROM {relation})"
        )
        relation = "magnitudes"
        if operator == "modulo":
            remainder = native("%", "lm", native("nullif", "rm", "0::UHUGEINT"))
            negative = native("-", f"CAST({remainder} AS BIGNUM)")
            sign = magnitude_inputs["l"]
            exact = f"CASE WHEN {sign}<0 THEN {negative} ELSE CAST({remainder} AS BIGNUM) END"
            valid = f"CAST(({exact}) AS VARCHAR) = CAST(CAST(actual AS BIGNUM) AS VARCHAR)"
        else:

            def trailing_zeros(value: str) -> str:
                # For a positive 128-bit integer, popcount((v xor (v-1)) >> 1)
                # counts its trailing zero bits. The shifted mask fits HUGEINT.
                mask = native(">>", native("xor", value, native("-", value, "1::UHUGEINT")), "1::UHUGEINT")
                count = native("bit_count", f"CAST({mask} AS HUGEINT)")
                return f"CAST({count} AS UHUGEINT)"

            left_odd = native(">>", "lm", trailing_zeros("lm"))
            right_odd = native(">>", "rm", trailing_zeros("rm"))
            query += (
                f", odd_factors AS (SELECT *, CASE WHEN lm=0 THEN 0::UHUGEINT ELSE {left_odd} END AS lo, "
                f"CASE WHEN rm=0 THEN 0::UHUGEINT ELSE {right_odd} END AS ro FROM magnitudes)"
            )
            relation = "odd_factors"
            # Fixed 128-bit inputs have a finite DOUBLE product. It is exact
            # precisely when zero or its odd product fits 53 significant bits.
            bound = native("//", "9007199254740991::UHUGEINT", "ro")
            capacity = f"CASE WHEN lm=0 OR rm=0 THEN true ELSE lo <= {bound} END"
            # Once representable, builtin DOUBLE multiplication is an exact
            # oracle even beyond 128 bits; do not trust a caller's * macro.
            product = native("*", "CAST(l AS DOUBLE)", "CAST(r AS DOUBLE)")
            valid = f"({capacity}) AND actual = {product}"
    if operator != "multiply":
        # BIGNUM conversion alone discards fractions. Verify the represented
        # DOUBLE is integral before comparing its exact integer value.
        valid = f"(actual = CAST(CAST(actual AS BIGNUM) AS DOUBLE)) AND ({valid})"
    bypass = "l IS NULL OR r IS NULL" + (f" OR {checked_inputs['r']}=0" if operator == "modulo" else "")
    refusal = native("error", "'Open Wrangler integer Formula result is not exact.'")
    if bignum:
        # Nullable checked inputs preserve identities without formatting excluded values.
        identity = (
            f"{checked_inputs['l']}=0 OR {checked_inputs['r']}=0"
            if operator == "multiply"
            else f"{checked_inputs['r']} IN (-1, 1)"
        )
        in_range = " AND ".join(bounded)
        valid = f"CASE WHEN {in_range} THEN ({valid}) ELSE ({identity}) AND actual=0 END"
        unavailable = native(
            "error", "'Open Wrangler BIGNUM Formula exactness is unavailable outside the signed 128-bit operand range.'"
        )
        refusal = f"CASE WHEN {in_range} THEN {refusal} ELSE {unavailable} END"
    return (
        "(" + query + f" SELECT CASE WHEN {bypass} THEN actual WHEN ({valid}) THEN actual "
        "ELSE " + refusal + " END FROM " + relation + ")"
    )


def _formula_expression(left: str, right: str, operator: str) -> str:
    if operator == "power":
        return f"power({left}, {right})"
    symbol = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/", "modulo": "%"}.get(operator)
    if symbol is None:
        raise EngineError(f"Unsupported formula operator: {operator}")
    return f"({left} {symbol} {right})"


def _bound_duckdb_group_params(params: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "keys": [bound_column_name(reference, "groupBy") for reference in params["keys"]],
        "aggregations": [
            {
                **aggregation,
                "column": bound_column_name(aggregation["column"], "groupBy"),
            }
            for aggregation in params["aggregations"]
        ],
    }


def _aggregation_expression(frame: Any, aggregation: Mapping[str, Any], order: str) -> str:
    column = _quote_ident(aggregation["column"])
    types = dict(zip((str(item) for item in frame.columns), (str(item) for item in frame.types), strict=True))
    raw_type = types[aggregation["column"]]
    value = (
        f"CASE WHEN {_valid_predicate(column, raw_type)} THEN {column} ELSE NULL END"
        if _is_float_type(raw_type)
        else column
    )
    operation = aggregation["operation"]
    if operation == "sum":
        if _is_integer_type(raw_type):
            # BIGNUM keeps accumulation exact even when intermediate partial
            # sums exceed HUGEINT or the portable result envelope.  The final
            # value is checked and narrowed below, so cancellation remains
            # deterministic and independent of input order.
            total = f"coalesce(sum(CAST({value} AS BIGNUM)), 0::BIGNUM)"
            return _checked_duckdb_integer_result(total)
        return f"coalesce(sum({value}), 0)"
    if operation == "mean":
        return f"avg({value})"
    if operation in {"min", "max"}:
        return f"{operation}({value})"
    if operation == "median":
        expression = f"median({value})"
        return f"CAST({expression} AS DOUBLE)" if "decimal" in raw_type.lower() else expression
    if operation == "count":
        return f"count({value})"
    if operation == "nUnique":
        return f"count(DISTINCT {value})"
    if operation in {"first", "last"}:
        direction = "ASC" if operation == "first" else "DESC"
        return f"first({value} ORDER BY {order} {direction}) FILTER (WHERE {value} IS NOT NULL)"
    raise EngineError(f"Unsupported DuckDB aggregation: {operation}")


def _by_example_expression(program: Mapping[str, Any]) -> str:
    kind = program["kind"]
    if kind == "column":
        return _quote_ident(bound_column_name(program["column"], "byExample"))
    if kind == "literal":
        return _sql_literal(program.get("value"))
    if kind == "slice":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        start = int(program["start"])
        stop = program.get("stop")
        return f"substr({value}, {start + 1})" if stop is None else f"substr({value}, {start + 1}, {int(stop) - start})"
    if kind == "split":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        return f"string_split({value}, {_sql_literal(program['delimiter'])})[{int(program['index']) + 1}]"
    if kind == "concat":
        return " || ".join(f"CAST({_by_example_expression(part)} AS VARCHAR)" for part in program["parts"])
    if kind == "regexExtract":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        pattern = _sql_literal(program["pattern"])
        group = int(program["group"])
        return (
            f"CASE WHEN regexp_matches({value}, {pattern}) "
            f"THEN regexp_extract({value}, {pattern}, {group}) ELSE NULL END"
        )
    if kind == "regexReplace":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        replacement = str(program["replacement"]).replace("\\", "\\\\")
        return f"regexp_replace({value}, {_sql_literal(program['pattern'])}, {_sql_literal(replacement)}, 'g')"
    if kind == "case":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        if program["style"] == "lower":
            return f"translate({value}, {_sql_literal(_ASCII_UPPER)}, {_sql_literal(_ASCII_LOWER)})"
        if program["style"] == "upper":
            return f"translate({value}, {_sql_literal(_ASCII_LOWER)}, {_sql_literal(_ASCII_UPPER)})"
        return (
            f"translate(substr({value}, 1, 1), {_sql_literal(_ASCII_LOWER)}, {_sql_literal(_ASCII_UPPER)}) || "
            f"translate(substr({value}, 2), {_sql_literal(_ASCII_UPPER)}, {_sql_literal(_ASCII_LOWER)})"
        )
    if kind == "datetimeFormat":
        value = f"CAST({_by_example_expression(program['input'])} AS VARCHAR)"
        return (
            f"strftime(try_strptime({value}, {_sql_literal(program['inputFormat'])}), "
            f"{_sql_literal(program['outputFormat'])})"
        )
    if kind == "arithmetic":
        left = _by_example_expression(program["left"])
        right = _by_example_expression(program["right"])
        widens_integer = program.get("_owResultType") == "integer"
        if widens_integer:
            return _checked_duckdb_integer_formula(left, right, str(program["operator"]))
        return _formula_expression(
            left,
            right,
            program["operator"],
        )
    raise EngineError(f"Unsupported DuckDB by-example expression: {kind}")


def _checked_duckdb_integer_result(expression: str) -> str:
    minimum = f"'{_PORTABLE_INTEGER_MIN}'::BIGNUM"
    maximum = f"'{_PORTABLE_INTEGER_MAX}'::BIGNUM"
    # DuckDB 1.5 cannot cast BIGNUM directly to HUGEINT, even for small
    # values.  Its lossless VARCHAR bridge does support the full HUGEINT
    # domain, and the explicit range check runs before that narrowing cast.
    return (
        f"CAST(CASE WHEN ({expression}) IS NULL THEN NULL "
        f"WHEN ({expression}) BETWEEN {minimum} AND {maximum} "
        f"THEN CAST(({expression}) AS VARCHAR) "
        "ELSE error('Open Wrangler integer result exceeds the portable 38-digit envelope.') END AS HUGEINT)"
    )


def _checked_duckdb_integer_formula(left: str, right: str, operator: str) -> str:
    if operator not in {"add", "subtract", "multiply"}:
        raise EngineError(f"Unsupported checked DuckDB integer operator: {operator}")
    left_bignum = f"CAST({left} AS BIGNUM)"
    right_bignum = f"CAST({right} AS BIGNUM)"
    if operator == "multiply":
        # DuckDB 1.5's BIGNUM multiplication currently rounds large products
        # through scientific notation.  BIGNUM still preserves each operand
        # losslessly, though, and unlike HUGEINT it can hold the full UHUGEINT
        # domain for the exact string conversion below.
        # Normalize only in-envelope operands to DECIMAL(38, 0), then perform
        # the guarded multiplication there.  This also preserves the valid
        # UHUGEINT.max * 0 and UHUGEINT.max * NULL cases without narrowing the
        # wide operand before the zero/null guard can run.
        maximum_integer = f"{_PORTABLE_INTEGER_MAX}::HUGEINT"
        zero = "CAST(0 AS DECIMAL(38, 0))"
        # DuckDB 1.4/1.5 mis-binds some BIGNUM comparisons against column
        # expressions, while abs(BIGNUM) narrows to DOUBLE.  A lossless VARCHAR
        # bridge followed by TRY_CAST is an exact in-envelope test for integer
        # operands and safely rejects the rest of the UHUGEINT/BIGNUM domain.
        left_decimal = f"TRY_CAST(CAST({left_bignum} AS VARCHAR) AS DECIMAL(38, 0))"
        right_decimal = f"TRY_CAST(CAST({right_bignum} AS VARCHAR) AS DECIMAL(38, 0))"
        left_in_range = f"({left_decimal} IS NOT NULL)"
        right_in_range = f"({right_decimal} IS NOT NULL)"
        normalized_left = (
            f"CASE WHEN {left_bignum} IS NULL THEN NULL::DECIMAL(38, 0) ELSE coalesce({left_decimal}, {zero}) END"
        )
        normalized_right = (
            f"CASE WHEN {right_bignum} IS NULL THEN NULL::DECIMAL(38, 0) ELSE coalesce({right_decimal}, {zero}) END"
        )
        left_magnitude = f"abs(CAST({normalized_left} AS HUGEINT))"
        right_magnitude = f"abs(CAST({normalized_right} AS HUGEINT))"
        divisor = f"CASE WHEN {right_magnitude} <> 0 THEN {right_magnitude} ELSE 1::HUGEINT END"
        safe = (
            f"({left_bignum} IS NULL OR {right_bignum} IS NULL OR {left_bignum} = 0 OR {right_bignum} = 0 OR "
            f"({left_in_range} AND {right_in_range} AND "
            f"{left_magnitude} <= {maximum_integer} // ({divisor})))"
        )
        checked_left = f"CASE WHEN {safe} THEN {normalized_left} ELSE {zero} END"
        checked_right = f"CASE WHEN {safe} THEN {normalized_right} ELSE {zero} END"
        result = _formula_expression(checked_left, checked_right, operator)
        return (
            f"CAST(CASE WHEN {safe} THEN {result} "
            "ELSE error('Open Wrangler integer result exceeds the portable 38-digit envelope.') END AS HUGEINT)"
        )
    return _checked_duckdb_integer_result(_formula_expression(left_bignum, right_bignum, operator))


def _regex_extract_expression(column: str, pattern: str, group: int) -> str:
    contract = portable_regex_contract(pattern, group)
    source = f"CAST({_quote_ident(column)} AS VARCHAR)"
    extracted = f"regexp_extract({source}, {_sql_literal(pattern)}, {group})"
    if contract.participation_pattern != pattern:
        extracted = (
            f"CASE WHEN regexp_full_match(regexp_extract({source}, {_sql_literal(pattern)}, 0), "
            f"{_sql_literal(contract.participation_pattern)}) THEN {extracted} ELSE NULL END"
        )
    return (
        f"CASE WHEN {source} IS NULL THEN NULL "
        f"WHEN regexp_matches({source}, {_sql_literal(pattern)}) THEN {extracted} ELSE NULL END"
    )


def _duckdb_round_exact_expression(value: str, raw_type: str, decimals: int) -> str | None:
    integer_types = [
        (prefix + name, bits, unsigned)
        for unsigned, prefix in ((False, ""), (True, "U"))
        for name, bits in (("TINYINT", 8), ("SMALLINT", 16), ("INTEGER", 32), ("BIGINT", 64), ("HUGEINT", 128))
    ]
    raw_type = raw_type.upper()
    integer = next((item for item in integer_types if item[0] == raw_type), None)
    if integer is not None:
        if decimals >= 0:
            return value
        if decimals <= -40:
            return f"{value} * 0::{raw_type}"
        _, bits, unsigned = integer
        minimum = 0 if unsigned else -(2 ** (bits - 1))
        maximum = 2**bits - 1 if unsigned else 2 ** (bits - 1) - 1
        low, high = round(minimum, decimals), round(maximum, decimals)
        target = raw_type
        for name, width, candidate_unsigned in integer_types:
            if candidate_unsigned != unsigned or width < bits:
                continue
            minimum = 0 if unsigned else -(2 ** (width - 1))
            maximum = 2**width - 1 if unsigned else 2 ** (width - 1) - 1
            if low >= minimum and high <= maximum:
                target = name
                break
        precision, scale = 39, 0
    else:
        match = re.fullmatch(r"DECIMAL\((\d+),\s*(\d+)\)", raw_type)
        if match is None:
            return None
        precision, scale = map(int, match.groups())
        if decimals >= scale:
            return value
        target = f"DECIMAL(38,{max(decimals, 0)})"
    if decimals < -(precision - scale):
        return f"CASE WHEN {value} IS NULL THEN NULL::{target} ELSE 0::{target} END"
    # Decimal digits preserve exact coefficients and half-even ties. DuckDB's
    # native integer rounding can wrap, and native Decimal round is half-away.
    places = scale - decimals
    digits = f"replace(ltrim(CAST({value} AS VARCHAR), '-'), '.', '')"
    quotient = f"CAST(coalesce(nullif(left({digits}, greatest(length({digits}) - {places}, 0)), ''), '0') AS BIGNUM)"
    remainder = f"lpad(right({digits}, {places}), {places}, '0')"
    half = "5" + "0" * (places - 1)
    parity = f"CAST(right(CAST({quotient} AS VARCHAR), 1) AS INTEGER) % 2"
    up = f"({remainder} > '{half}' OR ({remainder} = '{half}' AND {parity} = 1))"
    coefficient = f"(CAST(({quotient} + CAST({up} AS INTEGER)) AS VARCHAR) || repeat('0', {max(-decimals, 0)}))"
    if decimals > 0:
        padded = f"lpad({coefficient}, CAST(greatest(length({coefficient}), {decimals + 1}) AS INTEGER), '0')"
        coefficient = f"(left({padded}, length({padded}) - {decimals}) || '.' || right({padded}, {decimals}))"
    result = f"CAST((CASE WHEN {value} < 0 THEN '-' ELSE '' END) || {coefficient} AS {target})"
    if target == "UHUGEINT":
        # Windows DuckDB can wrap an overflowing VARCHAR-to-UHUGEINT cast.
        return (
            f"CASE WHEN {value} IS NULL THEN NULL::{target} "
            f"WHEN CAST({coefficient} AS BIGNUM) > CAST('{2**128 - 1}' AS BIGNUM) "
            f"THEN error('Round result exceeds DuckDB UHUGEINT capacity.') ELSE {result} END"
        )
    return result


def _duckdb_round_expression(value: str, decimals: int) -> str:
    if decimals >= 324:
        return value
    if decimals <= -309:
        return f"CASE WHEN isfinite({value}) THEN {value} * 0.0 ELSE {value} END"
    if decimals >= 309:
        limit = 2**54 * float(f"1e{-decimals}")
        return (
            f"CASE WHEN isfinite({value}) AND abs({value}) < {limit!r} "
            f"THEN round_even({value} * 1e308, {decimals - 308}) / 1e308 ELSE {value} END"
        )
    if decimals >= 0:
        return f"round_even({value}, {decimals})"
    places = -decimals
    unit = float(10**places)
    upper = unit * 2**54
    upper_sql = repr(upper) if isfinite(upper) else "'inf'::DOUBLE"
    if places <= 22:
        # These decimal units are exactly representable. Native remainder keeps
        # finite inputs and half-even ties away from round_even's scaling macro.
        remainder = f"(abs({value}) % {unit!r})"
        down = (
            f"({remainder} < {unit / 2!r} OR ({remainder} = {unit / 2!r} AND abs({value}) % {unit * 2!r} < {unit!r}))"
        )
        rounded = f"(abs({value}) + CASE WHEN {down} THEN -{remainder} ELSE {unit!r} - {remainder} END)"
    else:
        # Every eligible coarse input is an integral Float64. BIGNUM captures
        # its exact integer before decimal digit rounding; a binary unit would
        # move the midpoint. Only the final rounded result converts to DOUBLE.
        digits = f"CAST(CAST(abs({value}) AS BIGNUM) AS VARCHAR)"
        quotient = (
            f"CAST(coalesce(nullif(left({digits}, greatest(length({digits}) - {places}, 0)), ''), '0') AS BIGINT)"
        )
        remainder = f"lpad(right({digits}, {places}), {places}, '0')"
        half = "5" + "0" * (places - 1)
        up = f"({remainder} > '{half}' OR ({remainder} = '{half}' AND {quotient} % 2 = 1))"
        rounded = f"CAST(CAST(({quotient} + CAST({up} AS INTEGER)) AS VARCHAR) || repeat('0', {places}) AS DOUBLE)"
    return (
        f"CASE WHEN NOT isfinite({value}) OR abs({value}) >= {upper_sql} THEN {value} "
        f"WHEN abs({value}) < {unit / 4!r} THEN {value} * 0.0 "
        f"ELSE {rounded} * CASE WHEN {value} < 0 THEN -1.0 ELSE 1.0 END END"
    )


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
