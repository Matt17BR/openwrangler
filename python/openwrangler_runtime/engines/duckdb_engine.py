from __future__ import annotations

import os
import re
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from dataclasses import dataclass, replace
from math import frexp, isfinite, ldexp
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import RLock
from typing import Any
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
from ..live_page_payload import LIVE_PAGE_TEXT_CHARACTER_LIMIT
from ..local_sources import (
    LocalSourceError,
    lakehouse_format,
    normalized_file_extension,
    redact_remote_text,
    remote_source_options,
    resolve_lakehouse,
    validate_json_array_file,
    validate_sqlite_table_name,
)
from ..operations import formula_terms
from ..pivot_longer import (
    PivotLongerContractError,
    checked_pivot_longer_row_count,
)
from ..pivot_wider import pivot_wider_key_value, portable_pivot_wider_name_key
from ..portable_regex import (
    MAX_PORTABLE_REGEX_TEXT_CODE_POINTS,
    MAX_PORTABLE_REGEX_TEXT_UTF8_BYTES,
    PORTABLE_REGEX_TEXT_LIMIT_MESSAGE,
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
from ._duckdb_engine_helpers import (
    _compose_sql,
    _duckdb_display_text,
    _duckdb_find_match,
    _duckdb_lookup_columns,
    _duckdb_replace_matches,
    _duckdb_timestamp_ns_text,
    _ensure_duckdb_extension,
    _json_reader_is_unavailable,
    _relation_first_row,
    _validate_sqlite_table,
    _write_relation_export,
)
from ._duckdb_expressions import (
    _ASCII_LOWER,
    _ASCII_TO_LOWER,
    _ASCII_UPPER,
    _aggregation_expression,
    _bound_duckdb_filter_model,
    _bound_duckdb_group_params,
    _by_example_expression,
    _duckdb_expression_sql,
    _duckdb_formula_scalar,
    _duckdb_round_exact_expression,
    _duckdb_round_expression,
    _filter_query,
    _formula_expression,
    _guard_duckdb_integer_formula,
    _predicate_expression,
    _regex_extract_expression,
    _sort_clause,
    _sorted_order_query,
)
from ._duckdb_fill_missing import _DuckDBFillMissingMixin
from ._duckdb_sql_primitives import (
    _case_sensitive_group_value,
    _duckdb_cast_target,
    _duckdb_datetime_format_expression,
    _duckdb_interval_text,
    _duckdb_numeric_zero,
    _duckdb_pivot_wider_identifier_expression,
    _duckdb_query_cell,
    _duckdb_runtime_errors,
    _duckdb_scalar_cast_expression,
    _duckdb_slice_key_expression,
    _duckdb_struct_field_projection,
    _duckdb_temporal_cast_expression,
    _ensure_duckdb_output_columns_available,
    _ensure_duckdb_pivot_output_columns_available,
    _finite_float,
    _finite_predicate,
    _identifier_list,
    _is_float_type,
    _is_integer_type,
    _literal_file_path,
    _nan_predicate,
    _numeric_histogram_counts,
    _numeric_histogram_plan,
    _parquet_duration_replacements,
    _quote_ident,
    _semantic_type,
    _slice_row_quotas,
    _sql_literal,
    _unique_internal,
    _valid_predicate,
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
    bound_column_name,
    categorical_visualization,
    counted_value,
    datetime_visualization,
    ensure_encoded_result_fits,
    ensure_output_columns_available,
    is_internal_row_id_label,
    normalize_cell,
    normalize_page_projection,
    normalize_summary_projection,
    normalized_numeric_sum,
    numeric_visualization_from_bin_counts,
    selected_bound_columns,
    typed_cell_selection_value,
)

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


class DuckDBEngine(_DuckDBFillMissingMixin, DataFrameEngine):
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
        lazy_file_extensions=frozenset({".csv", ".tsv", ".parquet", ".jsonl", ".ndjson", ".json"}),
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
        extension, compression = normalized_file_extension(path)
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
                    skip_rows = int(options.get("skipRows", 0))
                    decimal_separator = options.get("decimalSeparator", ".")
                    comment_prefix = options.get("commentPrefix")
                    na_values = options.get("naValues")
                    row_limit = options.get("rowLimit")
                    first_bytes = b"x"
                    if compression is None:
                        # Zero-skip can still treat an initial line break as a header or null row.
                        # Reuse the empty/BOM probe to refuse that prefix before native binding.
                        with Path(path).open("rb") as source:
                            first_bytes = source.read(4).removeprefix(b"\xef\xbb\xbf")
                        if skip_rows == 0 and comment_prefix is None and first_bytes[:1] in {b"\r", b"\n"}:
                            raise EngineError(
                                "DuckDB CSV/TSV imports do not support an initial line break. "
                                "Use the Pandas or Polars backend for this file."
                            )
                    read_csv_kwargs: dict[str, Any] = {
                        "delimiter": options.get("delimiter", "\t" if extension == ".tsv" else ","),
                        "encoding": "utf-8",
                        "quotechar": options.get("quoteChar", '"'),
                        "header": False if not first_bytes else options.get("hasHeader", True),
                        "comment": "" if comment_prefix is None else comment_prefix,
                        "skiprows": skip_rows,
                        "decimal": decimal_separator,
                    }
                    if na_values is not None:
                        read_csv_kwargs["na_values"] = list(na_values)

                    def _open_duckdb_csv() -> Any:
                        relation = connection.read_csv(_literal_file_path(path), **read_csv_kwargs)
                        if row_limit is not None:
                            relation = relation.limit(int(row_limit))
                        return relation

                    frame = _snapshot_relation_factory(_open_duckdb_csv)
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
                if extension == ".json":
                    try:
                        state = validate_json_array_file(path)
                    except LocalSourceError as error:
                        raise EngineError(str(error)) from error
                    if state == "empty":
                        row_id = f"{INTERNAL_ROW_ID_PREFIX}empty_source"
                        frame = _snapshot_relation_factory(
                            lambda: connection.sql(f"SELECT CAST(NULL AS BIGINT) AS {_quote_ident(row_id)} WHERE FALSE")
                        )
                        self._empty_source_frame = frame
                        return frame
                    try:
                        return _snapshot_relation_factory(
                            lambda: connection.read_json(_literal_file_path(path), format="array")
                        )
                    except _duckdb_runtime_errors() as error:
                        if _json_reader_is_unavailable(error):
                            raise EngineError(
                                "DuckDB JSON support is unavailable in this interpreter. "
                                "Install a compatible DuckDB build explicitly; Open Wrangler will not fetch extensions."
                            ) from error
                        raise EngineError(
                            f"DuckDB could not open {path} as a JSON array of objects: {error}"
                        ) from error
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
                relation = connection.sql(f"SELECT * FROM sqlite_scan({_sql_literal(path)}, {_sql_literal(table)})")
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
                scan_args = _sql_literal(str(resolution.base_path))
                if resolution.format == "iceberg":
                    scan_args = f"{scan_args}, allow_moved_paths = true"
                relation = connection.sql(f"SELECT * FROM {scanner}({scan_args})")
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
                literal = _sql_literal(remote.url)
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
        escaped_files = [_literal_file_path(item) for item in files]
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
                        relation = connection.read_parquet(
                            escaped_files, hive_partitioning=resolution.hive_partitioning
                        )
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
                        lambda: connection.read_csv(escaped_files, delimiter=delimiter, quotechar='"', header=True)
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
            column_specs: list[tuple[str, str, str, str, str, str, list[tuple[str, str]]]] = []
            all_metric_selects: list[tuple[str, str, bool]] = []
            any_timestamp_ns = False
            for col_idx, (column, column_id) in enumerate(selected):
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
                is_ts_ns = raw_type == "TIMESTAMP_NS"
                if is_ts_ns:
                    any_timestamp_ns = True
                for name, expression in metric_fields:
                    alias = f"c{col_idx}_{name}"
                    all_metric_selects.append((alias, expression, is_ts_ns and name in {"minimum", "maximum"}))
                column_specs.append((column, column_id, identifier, raw_type, semantic_type, valid, metric_fields))

            # Execute all columns' metric aggregates in ONE full-table pass instead of N separate scans.
            if any_timestamp_ns:
                inner = (
                    "SELECT "
                    + ", ".join(
                        f"{expression} AS {_quote_ident(alias)}" for alias, expression, _fmt in all_metric_selects
                    )
                    + " FROM ow"
                )
                outer_fields = [
                    _duckdb_timestamp_ns_text(_quote_ident(alias)) if fmt else _quote_ident(alias)
                    for alias, _expression, fmt in all_metric_selects
                ]
                batched_metric_query = f"SELECT {', '.join(outer_fields)} FROM ({inner}) AS ow_metrics"
            else:
                batched_metric_query = (
                    f"SELECT {', '.join(expression for _alias, expression, _fmt in all_metric_selects)} FROM ow"
                )
            batched_row = _execute_rows(connection, source_sql, batched_metric_query)[0]

            metric_offset = 0
            for column, column_id, identifier, raw_type, semantic_type, valid, metric_fields in column_specs:
                field_count = len(metric_fields)
                metric_row = batched_row[metric_offset : metric_offset + field_count]
                metric_offset += field_count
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

    def pair_analysis(
        self,
        frame: Any,
        left: Mapping[str, Any],
        right: Mapping[str, Any],
    ) -> dict[str, Any]:
        from ._native_analytics import duckdb_pair_analysis

        if str(left["id"]) == str(right["id"]):
            raise EngineError("Pair analysis requires two distinct columns.")
        return duckdb_pair_analysis(self, frame, left, right)

    def data_health_column_stats(
        self,
        frame: Any,
        schema: Sequence[Mapping[str, Any]],
        summaries: Sequence[Mapping[str, Any]],
        projection: Sequence[tuple[int, str]],
    ) -> dict[str, dict[str, Any]] | None:
        from ._native_analytics import duckdb_data_health_stats

        return duckdb_data_health_stats(self, frame, schema, summaries, projection)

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

    def find_row_indices(
        self, frame: Any, positions: Sequence[int], query: FindQuery
    ) -> tuple[int, list[Sequence[int] | None]]:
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
        indices: list[Sequence[int] | None] = [None] * len(positions)
        if not matches:
            return 0, indices
        total = int(self._terminal_scalar(_unordered_rows(frame), "SELECT system.main.count(*) FROM ow") or 0)
        if total == 0:
            return 0, indices
        position = _quote_ident(_unique_internal(self._columns(frame), "__ow_find_position"))
        aggregates = ", ".join(
            f"system.main.list({position} - 1 ORDER BY {position}) FILTER (WHERE {match})" for match in matches.values()
        )
        (row,) = self._terminal_rows(
            frame, f"SELECT {aggregates} FROM (SELECT *, row_number() OVER () AS {position} FROM ow) AS ow_find"
        )
        for index, matched in zip(matches, row, strict=True):
            if matched:
                indices[index] = matched
        return total, indices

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
        from ..append_file import validate_runnable_append_steps
        from ..join_tables import validate_runnable_join_steps
        from ..runnable_script import runnable_dataset_options, validate_runnable_script_source
        from ._duckdb_runnable_script import compile_duckdb_runnable_script

        validate_runnable_script_source(source)
        dataset_options = runnable_dataset_options(source)
        del row_axis_policy
        plan = list(steps)
        validate_runnable_append_steps(plan)
        validate_runnable_join_steps(plan)
        clean_code = self.compile_plan(plan)
        self._assert_cleaning_supported()
        return compile_duckdb_runnable_script(
            clean_code,
            plan,
            source=source,
            dataset_options=dataset_options,
            result_schema=result_schema,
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


def _execute_rows(connection: Any, source_sql: str, query: str) -> list[tuple[Any, ...]]:
    return list(connection.execute(_compose_sql(source_sql, query)).fetchall())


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


def _execute_scalar(connection: Any, source_sql: str, query: str) -> Any:
    rows = connection.execute(_compose_sql(source_sql, query)).fetchall()
    return None if not rows else rows[0][0]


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
