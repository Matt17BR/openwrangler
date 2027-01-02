from __future__ import annotations

import threading
import uuid
from collections import OrderedDict
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager, nullcontext, suppress
from copy import deepcopy
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, cast

from ._column_binding import ColumnBindingError, bind_step
from .engines import DataFrameEngine, EngineError, EngineRegistry, SessionDataShape, default_engine_registry
from .engines.base import (
    ExportOptions,
    FindQuery,
    reconcile_view_filter_model,
)
from .export_target import ExportTarget, ExportTargetError
from .find_cells import FindMatches
from .lineage import derive_lineage, schema_with_lineage, source_lineage
from .local_sources import is_lakehouse_source, is_remote_source, is_sqlite_table_source, redact_remote_text
from .lookup import MAX_LOOKUP_DESCRIBED_COLUMNS, validate_lookup_file
from .operation_catalog_generated import OPERATION_DEFINITIONS
from .operations import OperationError, validate_step
from .pivot_longer import PivotLongerContractError, checked_pivot_longer_row_count
from .pivot_wider import PivotWiderContractError, checked_pivot_wider_column_count
from .progress import check_request_cancelled
from .protocol import MAX_COLUMN_LIMIT, PROTOCOL_VERSION
from .response_framing import MAX_RESPONSE_FRAME_BYTES
from .session_access import SessionRequestAdmission
from .session_plan import compile_plan_with_limits, compile_runnable_script_with_limits, preflight_retained_plan
from .session_result import (
    MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
    column_window,
    read_live_page,
    strict_response_payload_size,
    summary_projection,
    validate_summary_projection,
)
from .session_result import ResponsePayloadError as ResponsePayloadError
from .session_source import (
    SessionSource,
    SourceChangedError,
    is_duckdb_table_source,
    resolve_duckdb_connection,
    resolve_notebook_variable,
)
from .version import __version__

if TYPE_CHECKING:
    from .engines.duckdb_engine import DuckDBEngine
    from .engines.polars_engine import PolarsEngine

PAGE_CACHE_LIMIT = 8
PAGE_CACHE_BYTE_LIMIT = 16 * 1024 * 1024

MutationResponsePreflight = Callable[[dict[str, Any]], int | None]


@dataclass(frozen=True, slots=True)
class _CachedPage:
    payload: dict[str, Any]
    size_bytes: int


class UnknownSessionError(EngineError):
    """Raised with the exact public identity when a session no longer exists."""

    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        super().__init__(f"Unknown session: {session_id}")


class RedoUnavailableError(EngineError):
    """The current runtime session no longer has a removed command to redo."""

    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        super().__init__("There is no removed step to redo in this runtime session.")


class SessionCleanupError(EngineError):
    """Terminal cleanup failure for a session already removed from the manager."""

    def __init__(self, session_id: str, message: str) -> None:
        self.session_id = session_id
        super().__init__(message)


@dataclass(frozen=True, slots=True)
class _FindCache:
    frame: Any
    revision: int
    key: tuple[str, bool, bool, tuple[int, ...]]
    matches: FindMatches


def _copy_shape(shape: SessionDataShape) -> SessionDataShape:
    return {"rows": shape["rows"], "columns": shape["columns"]}


@dataclass(frozen=True, slots=True)
class _AppliedViewRestore:
    step_id: str
    before: dict[str, Any]
    after: dict[str, Any]
    view_change_epoch: int


@dataclass(frozen=True, slots=True)
class _StepInspectionBoundary:
    revision: int
    step_id: str
    before: Any
    after: Any
    before_shape: SessionDataShape
    after_shape: SessionDataShape
    before_schema: list[dict[str, Any]]
    after_schema: list[dict[str, Any]]


@dataclass
class Session:
    session_id: str
    source: SessionSource
    backend: str
    engine: DataFrameEngine
    original: Any
    committed: Any
    filtered: Any
    filter_model: dict[str, Any]
    filtered_shape: SessionDataShape
    plan: list[dict[str, Any]]
    undone_steps: list[dict[str, Any]]
    bound_plan: list[dict[str, Any]]
    plan_input_schemas: list[list[dict[str, Any]]]
    plan_input_shapes: list[SessionDataShape]
    committed_lineage: list[dict[str, str]]
    committed_shape: SessionDataShape
    committed_schema: list[dict[str, Any]]
    draft_step: dict[str, Any] | None
    draft_bound_step: dict[str, Any] | None
    draft_frame: Any | None
    draft_base_filter_model: dict[str, Any] | None
    draft_base_view_change_epoch: int | None
    draft_base_lineage: list[dict[str, str]] | None
    draft_base_schema: list[dict[str, Any]] | None
    draft_base_shape: SessionDataShape | None
    draft_lineage: list[dict[str, str]] | None
    draft_shape: SessionDataShape | None
    draft_schema: list[dict[str, Any]] | None
    replace_step_id: str | None
    source_shape: SessionDataShape
    source_schema: list[dict[str, Any]]
    page_cache: OrderedDict[tuple[int, int, int, int, tuple[str, ...]], _CachedPage]
    page_cache_bytes: int
    view_generation: int
    view_change_epoch: int
    last_applied_view_restore: _AppliedViewRestore | None
    revision: int
    mode: str
    access: SessionRequestAdmission
    disposed: bool = False
    inspection_boundary: _StepInspectionBoundary | None = None
    find_cache: _FindCache | None = None
    inspection_pipeline: tuple[tuple[int, tuple[str, ...]], dict[str, Any]] | None = None
    metadata_snapshot: tuple[tuple[int, int, str, bool, str | None, int], dict[str, Any]] | None = None

    @property
    def display_frame(self) -> Any:
        return self.draft_frame if self.draft_frame is not None else self.committed

    @property
    def display_shape(self) -> SessionDataShape:
        if self.draft_frame is None:
            return self.committed_shape
        if self.draft_shape is None:
            raise EngineError("The draft dataframe is missing shape metadata.")
        return self.draft_shape

    @property
    def display_schema(self) -> list[dict[str, Any]]:
        if self.draft_frame is None:
            return self.committed_schema
        if self.draft_schema is None:
            raise EngineError("The draft dataframe is missing schema metadata.")
        return self.draft_schema

    def dispose(self, *, suppress_errors: bool = False) -> None:
        if self.disposed:
            return
        self.disposed = True
        self.inspection_boundary = None
        self.inspection_pipeline = None
        self.view_generation += 1
        self.clear_page_cache()
        try:
            self.engine.close()
        except Exception as error:
            if not suppress_errors:
                raise EngineError(f"Could not close the {self.backend} session: {error}") from error

    def clear_page_cache(self) -> None:
        with self.access.invalidation():
            self.page_cache.clear()
            self.page_cache_bytes = 0
            self.find_cache = None

    def invalidate_source_view(self) -> None:
        with self.access.invalidation():
            self.inspection_boundary = None
            self.inspection_pipeline = None
            self.clear_page_cache()


@dataclass(slots=True)
class _SessionMutationSnapshot:
    """Session-owned state that an edit may change before its response is complete."""

    committed: Any
    filtered: Any
    filter_model: dict[str, Any]
    filtered_shape: SessionDataShape
    plan: list[dict[str, Any]]
    undone_steps: list[dict[str, Any]]
    bound_plan: list[dict[str, Any]]
    plan_input_schemas: list[list[dict[str, Any]]]
    plan_input_shapes: list[SessionDataShape]
    committed_lineage: list[dict[str, str]]
    committed_shape: SessionDataShape
    committed_schema: list[dict[str, Any]]
    draft_step: dict[str, Any] | None
    draft_bound_step: dict[str, Any] | None
    draft_frame: Any | None
    draft_base_filter_model: dict[str, Any] | None
    draft_base_view_change_epoch: int | None
    draft_base_lineage: list[dict[str, str]] | None
    draft_base_schema: list[dict[str, Any]] | None
    draft_base_shape: SessionDataShape | None
    draft_lineage: list[dict[str, str]] | None
    draft_shape: SessionDataShape | None
    draft_schema: list[dict[str, Any]] | None
    replace_step_id: str | None
    source_shape: SessionDataShape
    source_schema: list[dict[str, Any]]
    page_cache: OrderedDict[tuple[int, int, int, int, tuple[str, ...]], _CachedPage]
    page_cache_bytes: int
    view_generation: int
    view_change_epoch: int
    last_applied_view_restore: _AppliedViewRestore | None
    revision: int
    inspection_boundary: _StepInspectionBoundary | None

    @classmethod
    def capture(cls, session: Session) -> _SessionMutationSnapshot:
        return cls(
            committed=session.committed,
            filtered=session.filtered,
            filter_model=deepcopy(session.filter_model),
            filtered_shape=_copy_shape(session.filtered_shape),
            plan=list(session.plan),
            undone_steps=list(session.undone_steps),
            bound_plan=list(session.bound_plan),
            plan_input_schemas=list(session.plan_input_schemas),
            plan_input_shapes=list(session.plan_input_shapes),
            committed_lineage=session.committed_lineage,
            committed_shape=session.committed_shape,
            committed_schema=session.committed_schema,
            draft_step=session.draft_step,
            draft_bound_step=session.draft_bound_step,
            draft_frame=session.draft_frame,
            draft_base_filter_model=deepcopy(session.draft_base_filter_model),
            draft_base_view_change_epoch=session.draft_base_view_change_epoch,
            draft_base_lineage=session.draft_base_lineage,
            draft_base_schema=session.draft_base_schema,
            draft_base_shape=session.draft_base_shape,
            draft_lineage=session.draft_lineage,
            draft_shape=session.draft_shape,
            draft_schema=session.draft_schema,
            replace_step_id=session.replace_step_id,
            source_shape=session.source_shape,
            source_schema=session.source_schema,
            # Cached payloads are immutable after insertion. Copy the bounded LRU
            # index, not the potentially multi-megabyte data blocks themselves.
            page_cache=OrderedDict(session.page_cache),
            page_cache_bytes=session.page_cache_bytes,
            view_generation=session.view_generation,
            view_change_epoch=session.view_change_epoch,
            last_applied_view_restore=session.last_applied_view_restore,
            revision=session.revision,
            inspection_boundary=session.inspection_boundary,
        )

    def restore(self, session: Session) -> None:
        session.committed = self.committed
        session.filtered = self.filtered
        session.filter_model = self.filter_model
        session.filtered_shape = self.filtered_shape
        session.plan = self.plan
        session.undone_steps = self.undone_steps
        session.bound_plan = self.bound_plan
        session.plan_input_schemas = self.plan_input_schemas
        session.plan_input_shapes = self.plan_input_shapes
        session.committed_lineage = self.committed_lineage
        session.committed_shape = self.committed_shape
        session.committed_schema = self.committed_schema
        session.draft_step = self.draft_step
        session.draft_bound_step = self.draft_bound_step
        session.draft_frame = self.draft_frame
        session.draft_base_filter_model = self.draft_base_filter_model
        session.draft_base_view_change_epoch = self.draft_base_view_change_epoch
        session.draft_base_lineage = self.draft_base_lineage
        session.draft_base_schema = self.draft_base_schema
        session.draft_base_shape = self.draft_base_shape
        session.draft_lineage = self.draft_lineage
        session.draft_shape = self.draft_shape
        session.draft_schema = self.draft_schema
        session.replace_step_id = self.replace_step_id
        session.source_shape = self.source_shape
        session.source_schema = self.source_schema
        session.page_cache = self.page_cache
        session.page_cache_bytes = self.page_cache_bytes
        session.view_generation = self.view_generation
        session.view_change_epoch = self.view_change_epoch
        session.last_applied_view_restore = self.last_applied_view_restore
        session.revision = self.revision
        session.inspection_boundary = self.inspection_boundary


class SessionManager:
    def __init__(self, registry: EngineRegistry | None = None) -> None:
        self.registry = registry or default_engine_registry()
        self.sessions: dict[str, Session] = {}
        self._sessions_lock = threading.RLock()
        self._sessions_condition = threading.Condition(self._sessions_lock)
        self._opening_engines: dict[str, DataFrameEngine | None] = {}
        self._request_engines: dict[str, DataFrameEngine] = {}
        self._closed = False
        self._shutdown_in_progress = False
        self._shutdown_complete = False
        self._shutdown_error_message: str | None = None

    def initialize(self) -> dict[str, Any]:
        return {
            "kind": "initialized",
            "protocolVersion": PROTOCOL_VERSION,
            "runtimeVersion": __version__,
            "capabilities": {
                "editable": True,
                "lazy": True,
                "cancel": False,
                "exportCsv": True,
                "exportParquet": True,
                "exportJsonl": True,
                "exportExcel": True,
                "exportFeather": True,
                "notebookInsert": True,
            },
        }

    def prepare_backend(self, source: Mapping[str, Any], backend: str | None) -> None:
        selected_backend = backend
        if selected_backend is None and source.get("kind") == "file":
            selected_backend = "polars"
        if selected_backend is not None:
            self.registry.prepare(selected_backend, source)

    @contextmanager
    def request_scope(self, request_id: str, request: Mapping[str, Any]) -> Iterator[None]:
        """Bind a protocol request to the engine that owns its live session."""

        if request.get("kind") == "closeSession":
            yield
            return
        session_id = request.get("sessionId")
        if not isinstance(session_id, str):
            yield
            return
        session = self._session(session_id)
        with self._registered_request_scope(session.engine, request_id):
            yield

    @contextmanager
    def _registered_request_scope(self, engine: DataFrameEngine, request_id: str | None) -> Iterator[None]:
        if request_id is None:
            yield
            return
        with self._sessions_lock:
            previous = self._request_engines.get(request_id)
            self._request_engines[request_id] = engine
        try:
            with engine.request_scope(request_id):
                yield
        finally:
            with self._sessions_lock:
                if previous is None:
                    if self._request_engines.get(request_id) is engine:
                        self._request_engines.pop(request_id, None)
                else:
                    self._request_engines[request_id] = previous

    def cancel_request(self, request_id: str) -> bool:
        with self._sessions_lock:
            engine = self._request_engines.get(request_id)
        if engine is None or not engine.capabilities.supports_request_cancellation:
            return False
        try:
            return engine.cancel_request(request_id)
        except Exception:
            return False

    def open_session(
        self,
        source: Mapping[str, Any],
        backend: str | None = None,
        page_size: int = 200,
        mode: str | None = None,
        requested_session_id: str | None = None,
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
        clone_from: Mapping[str, Any] | None = None,
        request_id: str | None = None,
    ) -> dict[str, Any]:
        if requested_session_id is not None and (not isinstance(requested_session_id, str) or not requested_session_id):
            raise EngineError("requestedSessionId must be a non-empty string.")
        session_id = requested_session_id or str(uuid.uuid4())
        with self._sessions_condition:
            if self._closed:
                raise EngineError("The runtime session manager is closed.")
            if session_id in self.sessions or session_id in self._opening_engines:
                raise EngineError(f"Session already exists: {session_id}")
            self._opening_engines[session_id] = None

        engine: DataFrameEngine | None = None
        session: Session | None = None
        session_source: SessionSource | None = None
        cloned_row_id: Any | None = None
        duckdb_connection: Any | None = None
        try:
            source_kind = str(source.get("kind", ""))
            if clone_from is None:
                engine = self._engine_for_source(source, backend)
                self._attach_opening_engine(session_id, engine)
                if is_duckdb_table_source(source) and engine.name != "duckdb":
                    raise EngineError("DuckDB database tables require the DuckDB backend.")
                if is_remote_source(source) and mode == "editing":
                    raise EngineError("Remote sources are read-only and require viewing mode.")
                if is_remote_source(source) and engine.name not in {"polars", "duckdb"}:
                    raise EngineError("Remote sources require the Polars or DuckDB backend.")
                if is_lakehouse_source(source) and engine.name not in {"polars", "duckdb"}:
                    raise EngineError("Local Delta Lake and Iceberg sources require the Polars or DuckDB backend.")
                if is_sqlite_table_source(source) and engine.name not in {"pandas", "duckdb"}:
                    raise EngineError("SQLite tables require the Pandas or DuckDB backend.")
                engine.validate_runtime()
                with self._registered_request_scope(engine, request_id):
                    if source_kind not in engine.capabilities.source_kinds:
                        raise EngineError(
                            f"The {engine.name} backend does not support {source_kind or 'unknown'} sources."
                        )
                    session_source = SessionSource.capture(session_id, source, engine)
                    engine.configure_source(session_source.resolved_metadata)
                    frame = self._load_source(session_source.resolved_metadata, engine)
                if source.get("kind") != "file":
                    if engine.name == "duckdb":
                        duckdb_connection = resolve_duckdb_connection(session_source.resolved_metadata)
                    notebook_normalizer = getattr(engine, "normalize_notebook_relation", None)
                    frame = (
                        notebook_normalizer(frame)
                        if engine.name == "duckdb" and callable(notebook_normalizer)
                        else getattr(engine, "normalize", lambda value: value)(frame)
                    )
            else:
                clone_session_id = clone_from.get("sessionId")
                clone_revision = clone_from.get("revision")
                if not isinstance(clone_session_id, str) or not clone_session_id:
                    raise EngineError("cloneFrom.sessionId must be a non-empty string.")
                if not isinstance(clone_revision, int) or isinstance(clone_revision, bool) or clone_revision < 0:
                    raise EngineError("cloneFrom.revision must be a non-negative integer.")
                source_session = self._session(clone_session_id)
                with self._exclusive_session_read(source_session):
                    self._assert_revision(source_session, clone_revision)
                    if is_duckdb_table_source(source_session.source.metadata):
                        raise EngineError("DuckDB database table sessions cannot be cloned for editing.")
                    if is_remote_source(source_session.source.metadata):
                        raise EngineError("Remote sources are read-only and cannot be cloned for editing.")
                    if is_sqlite_table_source(source_session.source.metadata):
                        raise EngineError("SQLite table sessions are read-only and cannot be cloned for editing.")
                    if not source_session.source.matches_public_source(source):
                        raise EngineError("The clone source no longer matches the confirmed runtime source.")
                    if backend not in {None, source_session.backend}:
                        raise EngineError("The clone backend no longer matches the confirmed runtime backend.")
                    requested_mode = mode or source_session.mode
                    if requested_mode != source_session.mode:
                        raise EngineError("The clone mode no longer matches the confirmed runtime mode.")
                    engine = self.registry.create(source_session.backend)
                    self._attach_opening_engine(session_id, engine)
                    engine.validate_runtime()
                    engine.configure_source(source_session.source.metadata)
                    session_source = source_session.source.clone_for(session_id)
                    frame = engine.clone_session_source(source_session.original)
                    cloned_row_id = engine.internal_row_id_column(frame)
            engine.validate_internal_row_id_namespace(frame, cloned_row_id)
            engine.validate_column_addressability(frame)
            if clone_from is None and source_kind != "file" and engine.name == "polars":
                frame = cast("PolarsEngine", engine).capture_notebook_source(frame)
            if clone_from is None and source_kind != "file" and engine.name == "duckdb":
                frame = cast("DuckDBEngine", engine).capture_notebook_source(
                    frame, duckdb_connection, row_id_token=f"{session_id}:source"
                )
            # A file frame was just read, so nothing outside the session holds it.
            frame = engine.ensure_row_ids(
                frame, f"{session_id}:source", owned=clone_from is None and source_kind == "file"
            )
            filter_model = {"logic": "and", "filters": [], "sort": []}
            source_shape = engine.shape(frame)
            source_schema = engine.schema(frame)
            initial_lineage = source_lineage(source_schema)
            if session_source is None:
                raise EngineError("The runtime did not bind an exact session source.")
            session = Session(
                session_id=session_id,
                source=session_source,
                backend=engine.name,
                engine=engine,
                original=frame,
                committed=frame,
                filtered=frame,
                filter_model=filter_model,
                filtered_shape=source_shape,
                plan=[],
                undone_steps=[],
                bound_plan=[],
                plan_input_schemas=[],
                plan_input_shapes=[],
                committed_lineage=initial_lineage,
                committed_shape=source_shape,
                committed_schema=source_schema,
                draft_step=None,
                draft_bound_step=None,
                draft_frame=None,
                draft_base_filter_model=None,
                draft_base_view_change_epoch=None,
                draft_base_lineage=None,
                draft_base_schema=None,
                draft_base_shape=None,
                draft_lineage=None,
                draft_shape=None,
                draft_schema=None,
                replace_step_id=None,
                source_shape=source_shape,
                source_schema=source_schema,
                page_cache=OrderedDict(),
                page_cache_bytes=0,
                view_generation=0,
                view_change_epoch=0,
                last_applied_view_restore=None,
                revision=0,
                mode=(
                    "viewing"
                    if (
                        not engine.capabilities.supports_editing
                        or (engine.name == "duckdb" and is_duckdb_table_source(source))
                        or is_remote_source(source)
                        or is_sqlite_table_source(source)
                    )
                    else mode or ("editing" if source.get("kind") == "file" else "viewing")
                ),
                access=SessionRequestAdmission(),
            )
            with self._registered_request_scope(engine, request_id):
                initial_page = self._page(session, 0, page_size, column_offset, column_limit)
            response = {
                "kind": "sessionOpened",
                "metadata": self._metadata(session),
                "page": initial_page,
                "summaries": [],
            }
            check_request_cancelled()
            self._assert_source_unchanged(session)
            with self._sessions_condition:
                if self._closed:
                    raise EngineError("The runtime session manager is closed.")
                self.sessions[session_id] = session
                self._opening_engines[session_id] = None
            return response
        except EngineError:
            if engine is not None:
                self._dispose_open_failure(session, engine)
            raise
        except Exception as error:
            if engine is not None:
                self._dispose_open_failure(session, engine)
            if is_remote_source(source):
                message = redact_remote_text(f"Could not read the remote source: {error}", source.get("path"))
                raise EngineError(message) from None
            label = source.get("label") or source.get("path") or source.get("variableName") or "source"
            raise EngineError(f"Could not read {label}: {error}") from error
        except BaseException:
            if engine is not None:
                self._dispose_open_failure(session, engine)
            raise
        finally:
            with self._sessions_condition:
                self._opening_engines.pop(session_id, None)
                self._sessions_condition.notify_all()

    def _attach_opening_engine(self, session_id: str, engine: DataFrameEngine) -> None:
        with self._sessions_condition:
            if self._closed:
                raise EngineError("The runtime session manager is closed.")
            self._opening_engines[session_id] = engine

    def get_page(
        self,
        session_id: str,
        revision: int,
        offset: int,
        limit: int,
        filter_model: Mapping[str, Any],
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
        *,
        response_preflight: MutationResponsePreflight | None = None,
        request_id: str | None = None,
        confirmed_view: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with session.access.shared():
            with session.engine.page_read_scope(), self._validated_source_read(session):
                self._assert_revision(session, revision)
                # This unregistered candidate shares the exact source, engine and
                # immutable frame/history objects. Only its bounded cache index
                # and the view fields below can change during a page read.
                candidate = replace(session, page_cache=OrderedDict(session.page_cache))
                request_context = (
                    self.request_scope(request_id, {"kind": "getPage", "sessionId": session_id})
                    if request_id is not None
                    else nullcontext()
                )
                with request_context:
                    self._filtered(candidate, filter_model)
                    response = {
                        "kind": "page",
                        "revision": candidate.revision,
                        "page": self._page(candidate, offset, limit, column_offset, column_limit),
                        "metadata": self._metadata(candidate),
                    }
                    if response_preflight is not None:
                        response_preflight(response)
                    else:
                        # The page keeps its 16 MiB payload cap. Metadata may
                        # use the remaining space in the existing frame limit.
                        strict_response_payload_size(
                            response,
                            "page response",
                            "Request fewer rows or columns.",
                            maximum_size=MAX_RESPONSE_FRAME_BYTES - 1,
                        )
            # Source validation and request-scope cleanup must both succeed
            # before this view becomes the input to later page or edit requests.
            check_request_cancelled()
            session.filtered = candidate.filtered
            session.filter_model = candidate.filter_model
            session.filtered_shape = candidate.filtered_shape
            session.view_generation = candidate.view_generation
            session.view_change_epoch = candidate.view_change_epoch
            session.page_cache = candidate.page_cache
            session.page_cache_bytes = candidate.page_cache_bytes
            session.find_cache = candidate.find_cache
            session.committed_shape = candidate.committed_shape
            session.source_shape = candidate.source_shape
            return response

    def get_summary(
        self,
        session_id: str,
        revision: int,
        filter_model: Mapping[str, Any],
        column_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._profile_view(session, revision, filter_model) as filtered:
            schema = self._active_schema(session)
            projection = summary_projection(schema, column_ids)
            summaries = session.engine.summaries(filtered, projection)
            validate_summary_projection(summaries, schema, projection)
            strict_response_payload_size(
                summaries,
                "column profile",
                "Request fewer columns.",
                maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            )
            return {
                "kind": "summary",
                "revision": revision,
                "summaries": summaries,
            }

    def get_column_pair_analysis(
        self,
        session_id: str,
        revision: int,
        filter_model: Mapping[str, Any],
        column_ids: Sequence[str],
    ) -> dict[str, Any]:
        session = self._session(session_id)
        if (
            not isinstance(column_ids, (list, tuple))
            or len(column_ids) != 2
            or any(not isinstance(column_id, str) or not column_id for column_id in column_ids)
            or len(set(column_ids)) != 2
        ):
            raise EngineError("Pair analysis requires exactly two distinct column identities.")
        with self._profile_view(session, revision, filter_model) as filtered:
            schema = self._active_schema(session)
            schema_by_id = {str(column["id"]): column for column in schema}
            selected: list[dict[str, Any]] = []
            for column_id in column_ids:
                column = schema_by_id.get(column_id)
                if column is None:
                    raise EngineError(f"Unknown pair-analysis column identity: {column_id}")
                selected.append(column)
            left, right = selected
            left_meta = {
                "position": int(left["position"]),
                "id": str(left["id"]),
                "name": str(left["name"]),
                "type": str(left["type"]),
            }
            right_meta = {
                "position": int(right["position"]),
                "id": str(right["id"]),
                "name": str(right["name"]),
                "type": str(right["type"]),
            }
            analysis = session.engine.pair_analysis(filtered, left_meta, right_meta)
            response = {
                "kind": "columnPairAnalysis",
                "revision": revision,
                "columnIds": list(column_ids),
                "analysis": analysis,
            }
            strict_response_payload_size(
                response,
                "pair-analysis result",
                "Select another column pair.",
                maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            )
            return response

    def scan_data_health(
        self,
        session_id: str,
        revision: int,
        filter_model: Mapping[str, Any],
        column_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        from .analytics import (
            HEALTH_SAMPLE_LIMIT,
            build_data_health_findings,
            build_data_health_findings_from_stats,
        )

        session = self._session(session_id)
        with self._profile_view(session, revision, filter_model) as filtered:
            schema = self._active_schema(session)
            projection = summary_projection(schema, column_ids)
            summaries = session.engine.summaries(filtered, projection)
            validate_summary_projection(summaries, schema, projection)
            native_stats = session.engine.data_health_column_stats(filtered, schema, summaries, projection)
            if native_stats is not None:
                findings = build_data_health_findings_from_stats(schema, summaries, native_stats)
                sampled = False
            else:
                samples = session.engine.health_samples(filtered, projection, HEALTH_SAMPLE_LIMIT)
                findings = build_data_health_findings(schema, summaries, samples)
                sampled = any(int(summary["totalCount"]) > HEALTH_SAMPLE_LIMIT for summary in summaries)
            for finding in findings:
                suggested_step = finding.get("suggestedStep")
                if suggested_step is not None:
                    try:
                        finding["suggestedStep"] = validate_step(suggested_step)
                    except OperationError as error:
                        raise EngineError(f"Data health produced an invalid draft step: {error}") from error
            response = {
                "kind": "dataHealth",
                "revision": revision,
                "findings": findings,
                "scannedRows": max((int(summary["totalCount"]) for summary in summaries), default=0),
                "sampled": sampled,
            }
            strict_response_payload_size(
                response,
                "data-health scan result",
                "Select fewer columns.",
                maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            )
            return response

    def get_column_values(
        self,
        session_id: str,
        revision: int,
        column: str,
        filter_model: Mapping[str, Any],
        search: str | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with session.access.shared(), self._validated_source_read(session):
            self._assert_revision(session, revision)
            filtered = self._view_query_frame(session, filter_model)
            values, has_more = session.engine.column_values(filtered, column, search, limit)
            strict_response_payload_size(
                values,
                "column-values result",
                "Request fewer values or narrow the search.",
                maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            )
            return {
                "kind": "columnValues",
                "revision": session.revision,
                "column": column,
                "values": values,
                "hasMore": has_more,
            }

    def find_cells(
        self,
        session_id: str,
        revision: int,
        filter_model: Mapping[str, Any],
        text: str,
        *,
        match_case: bool = False,
        whole_cell: bool = False,
        backward: bool = False,
        column_ids: Sequence[str] | None = None,
        start: Mapping[str, Any] | None = None,
        include_start: bool = False,
        include_position: bool = False,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with session.access.shared(), self._validated_source_read(session):
            self._assert_revision(session, revision)
            if not session.engine.capabilities.supports_find:
                raise EngineError(f"Find is unavailable for {session.backend} dataframes.")
            schema = self._active_schema(session)
            positions = {column["id"]: column["position"] for column in schema}
            scope = tuple(
                sorted(self._find_position(positions, column_id) for column_id in column_ids)
                if column_ids is not None
                else range(len(schema))
            )
            frame = self._find_view(session, filter_model)
            key = (text, match_case, whole_cell, scope)
            cached = session.find_cache
            if (
                cached is not None
                and cached.frame is frame
                and cached.revision == session.revision
                and cached.key == key
            ):
                matches = cached.matches
            else:
                query = FindQuery(text, match_case=match_case, whole_cell=whole_cell)
                total_rows, row_indices = session.engine.find_row_indices(frame, list(scope), query)
                matches = FindMatches.from_row_indices(total_rows, scope, row_indices)
                session.find_cache = _FindCache(frame, session.revision, key, matches)
            origin = None if start is None else (int(start["row"]), self._find_position(positions, start["columnId"]))
            cell = matches.step(origin, backward=backward, inclusive=include_start)
            response: dict[str, Any] = {"kind": "cellsFound", "revision": session.revision, "matchCount": matches.count}
            if cell is not None:
                response["match"] = {
                    "row": cell[0],
                    "columnId": schema[cell[1]]["id"],
                    "ordinal": matches.ordinal(cell),
                }
                if include_position:
                    response["match"]["position"] = session.engine.view_row_position(
                        session.display_frame, self._normalize_filter_model(filter_model), frame, cell[0]
                    )
            return response

    def describe_lookup_file(self, session_id: str, revision: int, file: Mapping[str, Any]) -> dict[str, Any]:
        session = self._session(session_id)
        with session.access.shared():
            self._assert_revision(session, revision)
            supported = self._capabilities(session)["supportedOperations"]
            if not isinstance(supported, list) or "lookupColumns" not in supported:
                raise EngineError(f"Look up columns is unavailable for {session.backend} dataframes.")
            lookup = validate_lookup_file(file, "file")
            columns, row_count = session.engine.describe_lookup_file(lookup["path"], lookup["format"])
            if len(columns) > MAX_LOOKUP_DESCRIBED_COLUMNS:
                raise EngineError(
                    f"The lookup file has {len(columns):,} columns; Look up columns reads files with at most "
                    f"{MAX_LOOKUP_DESCRIBED_COLUMNS:,}."
                )
            return {
                "kind": "lookupFileDescribed",
                "revision": session.revision,
                "columns": columns,
                "rowCount": row_count,
            }

    def get_dataset_stats(
        self,
        session_id: str,
        revision: int,
        filter_model: Mapping[str, Any],
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._profile_view(session, revision, filter_model) as filtered:
            stats = session.engine.header_stats(filtered)
            strict_response_payload_size(
                stats,
                "dataset-statistics result",
                "Reduce the size of the active schema.",
                maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            )
            return {
                "kind": "datasetStats",
                "revision": revision,
                "stats": stats,
            }

    def preview_step(
        self,
        session_id: str,
        revision: int,
        step: Mapping[str, Any],
        offset: int,
        limit: int,
        replace_step_id: str | None = None,
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
        *,
        response_preflight: MutationResponsePreflight | None = None,
        confirmed_view: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._atomic_session_access(session), self._validated_source_read(session):
            self._assert_revision(session, revision)
            self._assert_editable(session)
            if session.draft_step is not None:
                raise EngineError("Apply or discard the current draft before previewing another step.")
            try:
                normalized = validate_step(step)
            except OperationError as error:
                raise EngineError(str(error)) from error
            self._assert_bound_history(session)

            replace_index: int | None = None
            if replace_step_id is not None:
                matches = [index for index, applied in enumerate(session.plan) if applied["id"] == replace_step_id]
                if not matches:
                    raise EngineError(f"Unknown applied step: {replace_step_id}")
                if len(matches) != 1:
                    raise EngineError(f"Applied step ID is not unique: {replace_step_id}")
                replace_index = matches[0]
                if normalized["id"] != replace_step_id:
                    raise EngineError("An edited step must retain the applied step ID it replaces.")
            candidate_public_plan = (
                [*session.plan, normalized]
                if replace_index is None
                else [*session.plan[:replace_index], normalized, *session.plan[replace_index + 1 :]]
            )
            preflight_retained_plan(candidate_public_plan)
            retained_steps = session.plan if replace_index is None else session.plan[:replace_index]
            if any(applied["id"] == normalized["id"] for applied in retained_steps):
                raise EngineError(f"Applied step IDs must be unique: {normalized['id']}")

            self._synchronize_confirmed_view(session, confirmed_view)
            diff_base = session.committed
            diff_base_lineage = session.committed_lineage
            diff_base_shape = session.committed_shape
            diff_base_schema = session.committed_schema
            diff_base_view = session.filtered
            diff_base_view_shape = session.filtered_shape
            base = session.committed
            base_lineage = session.committed_lineage
            base_shape = session.committed_shape
            base_schema = session.committed_schema
            retained_bound_steps = session.bound_plan if replace_index is None else session.bound_plan[:replace_index]
            binding_schema = session.committed_schema
            binding_lineage = session.committed_lineage
            if replace_index is not None:
                binding_schema = session.plan_input_schemas[replace_index]
                binding_lineage = self._lineage_from_schema(binding_schema)
            try:
                bound_step = bind_step(normalized, binding_schema, binding_lineage)
            except ColumnBindingError as error:
                raise EngineError(str(error)) from error
            candidate_bound_plan = [*retained_bound_steps, bound_step]
            generated_code = compile_plan_with_limits(
                session.engine, candidate_bound_plan, source=session.source.metadata
            )
            if replace_index is not None:
                base, base_lineage, base_shape, base_schema = self._replay(session, session.bound_plan[:replace_index])
                if schema_with_lineage(base_schema, base_lineage) != binding_schema:
                    raise EngineError("The applied cleaning-step history is inconsistent.")
                original_bound_step = session.bound_plan[replace_index]
                diff_base = self._apply_transform_with_row_ids(session, base, original_bound_step, base_shape)
                diff_base_shape = session.engine.shape(diff_base)
                diff_base_schema = self._schema_after_transform(session.engine.schema(diff_base), original_bound_step)
                diff_base_lineage = derive_lineage(base_lineage, diff_base_schema, original_bound_step)
                reconciled_before_filter = reconcile_view_filter_model(
                    session.filter_model, diff_base_schema, session.committed_schema
                )
                diff_base_view = (
                    session.engine.filter_view(diff_base, reconciled_before_filter)
                    if reconciled_before_filter["filters"] or reconciled_before_filter["sort"]
                    else diff_base
                )
                diff_base_view_shape = (
                    session.engine.shape(diff_base_view) if reconciled_before_filter["filters"] else diff_base_shape
                )
            draft = self._apply_transform_with_row_ids(session, base, bound_step, base_shape)
            draft_shape = session.engine.shape(draft)
            draft_schema = self._schema_after_transform(session.engine.schema(draft), bound_step)
            draft_lineage = derive_lineage(base_lineage, draft_schema, bound_step)
            session.draft_step = normalized
            session.draft_bound_step = bound_step
            session.draft_frame = draft
            session.draft_base_filter_model = deepcopy(session.filter_model)
            session.draft_base_view_change_epoch = session.view_change_epoch
            session.draft_base_lineage = base_lineage
            session.draft_base_schema = base_schema
            session.draft_base_shape = _copy_shape(base_shape)
            session.draft_lineage = draft_lineage
            session.draft_shape = draft_shape
            session.draft_schema = draft_schema
            session.replace_step_id = replace_step_id
            session.revision += 1
            session.inspection_boundary = None
            reconciled_filter_model = reconcile_view_filter_model(
                session.filter_model,
                draft_schema,
                diff_base_schema,
            )
            if reconciled_filter_model != session.filter_model:
                if reconciled_filter_model["filters"] or reconciled_filter_model["sort"]:
                    diff_base_view = session.engine.filter_view(diff_base, reconciled_filter_model)
                    diff_base_view_shape = (
                        session.engine.shape(diff_base_view) if reconciled_filter_model["filters"] else diff_base_shape
                    )
                else:
                    diff_base_view = diff_base
                    diff_base_view_shape = diff_base_shape
            self._refresh_filtered(session, reconciled_filter_model)
            preview_page = self._page(session, offset, limit, column_offset, column_limit)
            before_schema_with_lineage = schema_with_lineage(diff_base_schema, diff_base_lineage)
            before_projection = column_window(
                before_schema_with_lineage,
                column_offset,
                column_limit,
            )
            before_page = session.engine.page(
                diff_base_view,
                offset,
                limit,
                total_rows=diff_base_view_shape["rows"],
                column_projection=before_projection,
            )
            response = {
                "kind": "stepPreview",
                "revision": session.revision,
                "metadata": self._metadata(session),
                "page": preview_page,
                "diff": self._diff(
                    session,
                    diff_base,
                    draft,
                    diff_base_lineage,
                    draft_lineage,
                    diff_base_shape,
                    draft_shape,
                    diff_base_schema,
                    draft_schema,
                    normalized,
                    offset,
                    limit,
                    column_offset,
                    column_limit,
                    before_page=before_page,
                    after_page=preview_page,
                    before_view_has_filters=bool(reconciled_filter_model["filters"]),
                ),
                **(
                    {
                        "remainingMissingCells": max(
                            session.engine.missing_count(draft, int(reference["position"]))
                            for reference in (
                                bound_step["params"]["columns"]
                                if "columns" in bound_step["params"]
                                else [bound_step["params"]["column"]]
                            )
                        )
                    }
                    if normalized["kind"] == "fillMissingValues"
                    else {}
                ),
                "code": generated_code,
                "warnings": [
                    *normalized["params"].get("warnings", []),
                    *(session.engine.transform_warnings(bound_step) if normalized["kind"] == "joinTables" else []),
                ],
            }
            return self._preflight_mutation_response(response, response_preflight)

    def inspect_step(
        self,
        session_id: str,
        revision: int,
        step_id: str,
        offset: int,
        limit: int,
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
    ) -> dict[str, Any]:
        """Read one applied step's boundary without changing the live plan or revision."""
        session = self._session(session_id)
        with session.access.shared(), self._validated_source_read(session):
            self._assert_revision(session, revision)
            matches = [index for index, step in enumerate(session.plan) if step["id"] == step_id]
            if not matches:
                raise EngineError(f"Unknown applied step: {step_id}")
            if len(matches) != 1:
                raise EngineError(f"Applied step ID is not unique: {step_id}")
            self._assert_bound_history(session)

            step_index = matches[0]
            bound_step = session.bound_plan[step_index]
            generated_code = compile_plan_with_limits(
                session.engine, session.bound_plan[: step_index + 1], source=session.source.metadata
            )
            boundary = session.inspection_boundary
            if boundary is None or boundary.revision != revision or boundary.step_id != step_id:
                before, _, before_shape, before_raw_schema = self._replay(session, session.bound_plan[:step_index])
                after = self._apply_transform_with_row_ids(session, before, bound_step, before_shape)
                boundary = _StepInspectionBoundary(
                    revision=revision,
                    step_id=step_id,
                    before=before,
                    after=after,
                    before_shape=before_shape,
                    after_shape=session.engine.shape(after),
                    before_schema=before_raw_schema,
                    after_schema=self._schema_after_transform(session.engine.schema(after), bound_step),
                )
            before, after = boundary.before, boundary.after
            before_shape, after_shape = boundary.before_shape, boundary.after_shape
            before_raw_schema, after_raw_schema = boundary.before_schema, boundary.after_schema

            input_schema = [dict(column) for column in session.plan_input_schemas[step_index]]
            output_schema = (
                [dict(column) for column in session.plan_input_schemas[step_index + 1]]
                if step_index + 1 < len(session.plan_input_schemas)
                else schema_with_lineage(session.committed_schema, session.committed_lineage)
            )
            before_lineage = self._lineage_from_schema(input_schema)
            after_lineage = self._lineage_from_schema(output_schema)
            # Validate that the replayed engine frames still match the recorded
            # identity boundary before returning it to an untrusted caller.
            try:
                input_schema = schema_with_lineage(before_raw_schema, before_lineage)
                output_schema = schema_with_lineage(after_raw_schema, after_lineage)
            except ValueError as error:
                raise EngineError("The applied cleaning-step history is inconsistent.") from error
            input_projection = column_window(input_schema, column_offset, column_limit)
            output_projection = column_window(output_schema, column_offset, column_limit)
            input_page, _input_page_size = read_live_page(
                session.engine,
                before,
                offset,
                limit,
                total_rows=before_shape["rows"],
                column_projection=input_projection,
            )
            output_page, _output_page_size = read_live_page(
                session.engine,
                after,
                offset,
                limit,
                total_rows=after_shape["rows"],
                column_projection=output_projection,
            )

            response = {
                "kind": "stepInspection",
                "revision": session.revision,
                "stepId": step_id,
                "stepIndex": step_index,
                "inputPage": input_page,
                "outputPage": output_page,
                "inputSchema": input_schema,
                "outputSchema": output_schema,
                "inputRowAxis": session.engine.row_axis(before),
                "outputRowAxis": session.engine.row_axis(after),
                "diff": self._diff(
                    session,
                    before,
                    after,
                    before_lineage,
                    after_lineage,
                    before_shape,
                    after_shape,
                    before_raw_schema,
                    after_raw_schema,
                    bound_step,
                    offset,
                    limit,
                    column_offset,
                    column_limit,
                    before_page=input_page,
                    after_page=output_page,
                ),
                "code": generated_code,
            }
            pipeline = self._inspection_pipeline(session)
            if pipeline is not None:
                response["pipeline"] = pipeline
            shifts = self._inspection_shifts(session, before, after, input_schema, output_schema)
            if shifts:
                response["shifts"] = shifts
            strict_response_payload_size(
                response,
                "step-inspection result",
                "Request fewer rows or columns.",
                maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            )
            session.inspection_boundary = boundary
            return response

    def apply_draft(
        self,
        session_id: str,
        revision: int,
        offset: int,
        limit: int,
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
        *,
        response_preflight: MutationResponsePreflight | None = None,
        confirmed_view: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._atomic_session_read(session):
            self._assert_revision(session, revision)
            self._assert_editable(session)
            self._assert_bound_history(session)
            if (
                session.draft_step is None
                or session.draft_bound_step is None
                or session.draft_frame is None
                or session.draft_base_filter_model is None
                or session.draft_base_view_change_epoch is None
                or session.draft_base_lineage is None
                or session.draft_base_schema is None
                or session.draft_base_shape is None
                or session.draft_lineage is None
                or session.draft_shape is None
                or session.draft_schema is None
            ):
                raise EngineError("There is no draft step to apply.")
            self._synchronize_confirmed_view(session, confirmed_view)
            draft_step_id = session.draft_step["id"]
            filter_model_before_draft = deepcopy(session.draft_base_filter_model)
            view_change_epoch_before_draft = session.draft_base_view_change_epoch
            replace_step_id = session.replace_step_id
            if replace_step_id is not None and (not session.plan or session.plan[-1]["id"] != replace_step_id):
                raise EngineError(
                    "An earlier-step replacement must be applied through the host plan-rewrite transaction."
                )
            candidate_plan = [*session.plan, session.draft_step]
            candidate_bound_plan = [*session.bound_plan, session.draft_bound_step]
            if session.replace_step_id is not None:
                candidate_plan[-2] = session.draft_step
                candidate_plan.pop()
                candidate_bound_plan[-2] = session.draft_bound_step
                candidate_bound_plan.pop()
            preflight_retained_plan(candidate_plan)
            generated_code = compile_plan_with_limits(
                session.engine, candidate_bound_plan, source=session.source.metadata
            )
            previous_restore = session.last_applied_view_restore
            if session.replace_step_id is None:
                session.plan.append(session.draft_step)
                session.bound_plan.append(session.draft_bound_step)
                session.plan_input_schemas.append(
                    schema_with_lineage(session.draft_base_schema, session.draft_base_lineage)
                )
                session.plan_input_shapes.append(_copy_shape(session.draft_base_shape))
            else:
                session.plan[-1] = session.draft_step
                session.bound_plan[-1] = session.draft_bound_step
                session.plan_input_schemas[-1] = schema_with_lineage(
                    session.draft_base_schema, session.draft_base_lineage
                )
                session.plan_input_shapes[-1] = _copy_shape(session.draft_base_shape)
            session.committed = session.draft_frame
            session.committed_lineage = session.draft_lineage
            session.committed_shape = session.draft_shape
            session.committed_schema = session.draft_schema
            session.undone_steps.clear()
            self._clear_draft(session)
            response = self._finish_plan_change(
                session,
                "apply",
                offset,
                limit,
                column_offset,
                column_limit,
                generated_code=generated_code,
                reuse_filtered=True,
            )
            if session.view_change_epoch == view_change_epoch_before_draft:
                restore_before = filter_model_before_draft
                if (
                    replace_step_id == draft_step_id
                    and previous_restore is not None
                    and previous_restore.step_id == draft_step_id
                    and previous_restore.view_change_epoch == view_change_epoch_before_draft
                    and previous_restore.after == filter_model_before_draft
                ):
                    restore_before = previous_restore.before
                session.last_applied_view_restore = _AppliedViewRestore(
                    step_id=draft_step_id,
                    before=deepcopy(restore_before),
                    after=deepcopy(session.filter_model),
                    view_change_epoch=session.view_change_epoch,
                )
            else:
                session.last_applied_view_restore = None
            return self._preflight_mutation_response(response, response_preflight)

    def discard_draft(
        self,
        session_id: str,
        revision: int,
        offset: int,
        limit: int,
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
        *,
        response_preflight: MutationResponsePreflight | None = None,
        confirmed_view: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._atomic_session_read(session):
            self._assert_revision(session, revision)
            if (
                session.draft_step is None
                or session.draft_base_filter_model is None
                or session.draft_base_view_change_epoch is None
                or session.draft_schema is None
            ):
                raise EngineError("There is no draft step to discard.")
            self._synchronize_confirmed_view(session, confirmed_view)
            view_changed_during_draft = session.view_change_epoch != session.draft_base_view_change_epoch
            preflight_retained_plan(session.plan)
            generated_code = compile_plan_with_limits(
                session.engine, session.bound_plan, source=session.source.metadata
            )
            filter_model = deepcopy(
                session.filter_model if view_changed_during_draft else session.draft_base_filter_model
            )
            previous_schema = session.draft_schema if view_changed_during_draft else session.committed_schema
            self._clear_draft(session)
            response = self._finish_plan_change(
                session,
                "discard",
                offset,
                limit,
                column_offset,
                column_limit,
                generated_code=generated_code,
                filter_model=filter_model,
                previous_schema=previous_schema,
            )
            return self._preflight_mutation_response(response, response_preflight)

    def undo_step(
        self,
        session_id: str,
        revision: int,
        offset: int,
        limit: int,
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
        *,
        response_preflight: MutationResponsePreflight | None = None,
        confirmed_view: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._atomic_session_read(session):
            self._assert_revision(session, revision)
            self._assert_editable(session)
            self._assert_bound_history(session)
            if session.draft_step is not None:
                raise EngineError("Discard the draft step before undoing an applied step.")
            if not session.plan:
                raise EngineError("There is no applied step to undo.")
            self._synchronize_confirmed_view(session, confirmed_view)
            undone_step_id = session.plan[-1]["id"]
            restore = session.last_applied_view_restore
            restore_filter_model = (
                deepcopy(restore.before)
                if restore is not None
                and restore.step_id == undone_step_id
                and restore.view_change_epoch == session.view_change_epoch
                and restore.after == session.filter_model
                else None
            )
            candidate_bound_plan = session.bound_plan[:-1]
            preflight_retained_plan([*session.plan, *reversed(session.undone_steps)])
            generated_code = compile_plan_with_limits(
                session.engine, candidate_bound_plan, source=session.source.metadata
            )
            previous_schema = session.committed_schema
            session.undone_steps.append(session.plan.pop())
            session.bound_plan.pop()
            session.plan_input_schemas.pop()
            session.plan_input_shapes.pop()
            (
                session.committed,
                session.committed_lineage,
                session.committed_shape,
                session.committed_schema,
            ) = self._replay(session, session.bound_plan)
            response = self._finish_plan_change(
                session,
                "undo",
                offset,
                limit,
                column_offset,
                column_limit,
                generated_code=generated_code,
                filter_model=restore_filter_model,
                previous_schema=None if restore_filter_model is not None else previous_schema,
            )
            session.last_applied_view_restore = None
            return self._preflight_mutation_response(response, response_preflight)

    def redo_step(
        self,
        session_id: str,
        revision: int,
        offset: int,
        limit: int,
        column_offset: int = 0,
        column_limit: int = MAX_COLUMN_LIMIT,
        *,
        response_preflight: MutationResponsePreflight | None = None,
        confirmed_view: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._atomic_session_read(session):
            self._assert_revision(session, revision)
            self._assert_editable(session)
            self._assert_bound_history(session)
            if session.draft_step is not None:
                raise EngineError("Discard the draft step before redoing a removed step.")
            if not session.undone_steps:
                raise RedoUnavailableError(session_id)
            self._synchronize_confirmed_view(session, confirmed_view)
            step = session.undone_steps[-1]
            if any(applied["id"] == step["id"] for applied in session.plan):
                raise EngineError("The removed cleaning-step history contains an applied step identity.")
            preflight_retained_plan([*session.plan, *reversed(session.undone_steps)])
            input_schema = schema_with_lineage(session.committed_schema, session.committed_lineage)
            try:
                bound_step = bind_step(step, session.committed_schema, session.committed_lineage)
            except ColumnBindingError as error:
                raise EngineError(str(error)) from error
            generated_code = compile_plan_with_limits(
                session.engine, [*session.bound_plan, bound_step], source=session.source.metadata
            )
            previous_schema = session.committed_schema
            filter_model_before = deepcopy(session.filter_model)
            input_shape = _copy_shape(session.committed_shape)
            frame = self._apply_transform_with_row_ids(session, session.committed, bound_step, session.committed_shape)
            schema = self._schema_after_transform(session.engine.schema(frame), bound_step)
            lineage = derive_lineage(session.committed_lineage, schema, bound_step)
            shape = session.engine.shape(frame)
            session.plan.append(session.undone_steps.pop())
            session.bound_plan.append(bound_step)
            session.plan_input_schemas.append(input_schema)
            session.plan_input_shapes.append(input_shape)
            session.committed = frame
            session.committed_schema = schema
            session.committed_lineage = lineage
            session.committed_shape = shape
            response = self._finish_plan_change(
                session,
                "redo",
                offset,
                limit,
                column_offset,
                column_limit,
                generated_code=generated_code,
                previous_schema=previous_schema,
            )
            session.last_applied_view_restore = _AppliedViewRestore(
                step_id=step["id"],
                before=filter_model_before,
                after=deepcopy(session.filter_model),
                view_change_epoch=session.view_change_epoch,
            )
            return self._preflight_mutation_response(response, response_preflight)

    def export_data(
        self,
        session_id: str,
        revision: int,
        path: str,
        options: ExportOptions,
        target_identity: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        session = self._session(session_id)
        with self._exclusive_session_read(session):
            self._assert_revision(session, revision)
            self._assert_editable(session)
            if session.draft_step is not None:
                raise EngineError("Apply or discard the draft step before exporting cleaned data.")
            normalized_options = session.engine.validate_export_options(options)
            format_name = normalized_options["format"]

            if session.source.is_same_path(path):
                raise EngineError("The host-owned export target cannot be the active source file.")
            if session.source.contains_dataset_path(path):
                raise EngineError("The export target cannot be inside the active dataset directory.")
            try:
                target = ExportTarget.from_request(path, target_identity)
                if session.source.contains_dataset_path(target.path):
                    raise EngineError("The export target cannot be inside the active dataset directory.")
                if session.source.matches_file_identity(target.device, target.inode):
                    raise ExportTargetError("The host-owned export target cannot be the active source file.")
                with target.pinned_writer_path() as writer_path:
                    session.engine.export_data(
                        session.committed,
                        writer_path,
                        normalized_options,
                    )
            except ExportTargetError as error:
                raise EngineError(str(error)) from error

            return {
                "kind": "dataExported",
                "revision": session.revision,
                "path": path,
                "format": format_name,
                "shape": dict(session.committed_shape),
            }

    def generate_runnable_script(self, session_id: str, revision: int) -> dict[str, Any]:
        """Generate one standalone Python script for the committed file plan."""

        session = self._session(session_id)
        with session.access.shared(), self._validated_source_read(session):
            self._assert_revision(session, revision)
            self._assert_editable(session)
            if session.draft_step is not None:
                raise EngineError("Apply or discard the draft step before exporting a runnable script.")
            row_axis_policy: str | None = None
            if session.backend == "pandas":
                row_axis_policy = (
                    "preserve" if session.engine.row_axis(session.committed)["kind"] != "positional" else "omit"
                )
            code = compile_runnable_script_with_limits(
                session.engine,
                session.bound_plan,
                source=session.source.metadata,
                row_axis_policy=row_axis_policy,
                result_schema=session.committed_schema,
            )
            return {
                "kind": "runnableScript",
                "revision": session.revision,
                "code": code,
            }

    def close_session(self, session_id: str, revision: int) -> dict[str, Any]:
        session = self._session(session_id)
        with session.access.exclusive():
            # Closing is cleanup, not a state mutation that consumes a confirmed
            # revision. The caller may deliberately be using its last confirmed
            # revision after a timed-out or malformed mutation response, while the
            # runtime may already have committed a newer revision. Refusing that
            # close would orphan the live engine and session indefinitely.
            _ = revision
            with self._sessions_lock:
                if self.sessions.get(session_id) is not session:
                    raise UnknownSessionError(session_id)
                del self.sessions[session_id]
            try:
                session.dispose()
            except EngineError as error:
                raise SessionCleanupError(session_id, str(error)) from error
            return {"kind": "sessionClosed", "sessionId": session_id}

    def close_all(self) -> None:
        with self._sessions_condition:
            self._closed = True
            if self._shutdown_complete:
                self._raise_shutdown_error()
                return
            if self._shutdown_in_progress:
                while not self._shutdown_complete:
                    self._sessions_condition.wait()
                self._raise_shutdown_error()
                return
            self._shutdown_in_progress = True

            interruptible_engines = [
                session.engine
                for session in self.sessions.values()
                if session.engine.capabilities.supports_shutdown_interrupt and not session.disposed
            ]
            interruptible_engines.extend(
                engine
                for engine in self._opening_engines.values()
                if engine is not None and engine.capabilities.supports_shutdown_interrupt
            )

        # Interrupt must not wait for the session lock: the work that needs to be
        # interrupted owns that lock until its engine call returns.
        for engine in interruptible_engines:
            with suppress(Exception):
                engine.interrupt()

        with self._sessions_condition:
            while self._opening_engines:
                self._sessions_condition.wait()
            sessions = list(self.sessions.values())
            self.sessions.clear()
        cleanup_errors: list[str] = []
        try:
            for session in sessions:
                with session.access.exclusive():
                    try:
                        session.dispose()
                    except EngineError as error:
                        # Shutdown is terminal, so keep draining every owned
                        # engine. Report all failures in deterministic session
                        # registration order after cleanup has finished.
                        cleanup_errors.append(str(error))
        finally:
            with self._sessions_condition:
                self._shutdown_error_message = self._format_shutdown_errors(cleanup_errors)
                self._shutdown_complete = True
                self._shutdown_in_progress = False
                self._sessions_condition.notify_all()
        self._raise_shutdown_error()

    @staticmethod
    def _format_shutdown_errors(cleanup_errors: list[str]) -> str | None:
        if not cleanup_errors:
            return None
        if len(cleanup_errors) == 1:
            return cleanup_errors[0]
        details = "; ".join(f"{index}) {message}" for index, message in enumerate(cleanup_errors, start=1))
        return f"Could not close {len(cleanup_errors)} runtime sessions: {details}"

    def _raise_shutdown_error(self) -> None:
        if self._shutdown_error_message is not None:
            raise EngineError(self._shutdown_error_message)

    def _synchronize_confirmed_view(self, session: Session, confirmed_view: Mapping[str, Any] | None) -> None:
        if confirmed_view is None:
            return
        model = self._normalize_filter_model(confirmed_view["filterModel"])
        if model != session.filter_model:
            self._refresh_filtered(session, model)
        # The host advances this epoch only for accepted viewing changes. A
        # successful page that was never published must not invalidate an
        # earlier draft or Undo receipt. Run inside the edit's rollback owner.
        session.view_change_epoch = confirmed_view["viewChangeEpoch"]

    def _filtered(self, session: Session, filter_model: Mapping[str, Any]) -> Any:
        model = self._normalize_filter_model(filter_model)
        if model != session.filter_model:
            known_shape = (
                session.filtered_shape.copy()
                if session.source.kind == "file"
                and session.backend in {"polars", "duckdb"}
                and session.display_frame is session.original
                and not is_duckdb_table_source(session.source.metadata)
                and bool(model.get("filters"))
                and session.filtered_shape["rows"] is not None
                and {**model, "sort": []} == {**session.filter_model, "sort": []}
                else None
            )
            self._refresh_filtered(session, model, known_shape=known_shape)
            session.view_change_epoch += 1
        return session.filtered

    def _find_view(self, session: Session, filter_model: Mapping[str, Any]) -> Any:
        """Resolve the grid's filtered and sorted rows without changing the confirmed view."""
        model = self._normalize_filter_model(filter_model)
        if model == session.filter_model:
            return session.filtered
        if not model.get("filters") and not model.get("sort"):
            return session.display_frame
        return session.engine.filter_view(session.display_frame, model)

    @staticmethod
    def _find_position(positions: Mapping[str, int], column_id: str) -> int:
        position = positions.get(column_id)
        if position is None:
            raise EngineError("A Find column is no longer in the dataframe. Search again.")
        return position

    def _view_query_frame(self, session: Session, filter_model: Mapping[str, Any]) -> Any:
        """Resolve a profiling view without changing the confirmed grid view.

        Profiles, statistics and value choices read the filtered rows in source order, so a
        viewing sort never changes them.
        """
        model = {**self._normalize_filter_model(filter_model), "sort": []}
        if not model.get("filters"):
            return session.display_frame
        if model == {**session.filter_model, "sort": []}:
            if not session.filter_model.get("sort"):
                return session.filtered
            unsorted = session.engine.unsorted_view(session.filtered)
            if unsorted is not None:
                return unsorted
        return session.engine.filter_view(session.display_frame, model)

    def _refresh_filtered(
        self,
        session: Session,
        filter_model: Mapping[str, Any],
        *,
        known_shape: SessionDataShape | None = None,
    ) -> None:
        model = self._normalize_filter_model(filter_model)
        has_filters = bool(model.get("filters"))
        has_sort = bool(model.get("sort"))
        if not has_filters and not has_sort:
            filtered = session.display_frame
            filtered_shape = session.display_shape
        else:
            filtered = session.engine.filter_view(session.display_frame, model)
            if not has_filters:
                filtered_shape = session.display_shape
            elif known_shape is not None:
                filtered_shape = known_shape
            else:
                filtered_shape = session.engine.shape(filtered)

        session.filtered = filtered
        session.filter_model = model
        session.filtered_shape = filtered_shape
        self._invalidate_page_cache(session)

    @staticmethod
    def _invalidate_page_cache(session: Session) -> None:
        session.view_generation += 1
        session.clear_page_cache()

    @staticmethod
    def _normalize_filter_model(filter_model: Mapping[str, Any]) -> dict[str, Any]:
        model = deepcopy(dict(filter_model))
        model.setdefault("logic", "and")
        return model

    @classmethod
    def _page(
        cls,
        session: Session,
        offset: int,
        limit: int,
        column_offset: int,
        column_limit: int,
    ) -> dict[str, Any]:
        schema = cls._active_schema(session)
        projection = column_window(schema, column_offset, column_limit)
        column_ids = tuple(identifier for _position, identifier in projection)
        key = (session.view_generation, session.revision, offset, limit, column_ids)
        cached = session.page_cache.get(key)
        if cached is not None:
            session.page_cache.move_to_end(key)
            return cached.payload

        page, page_size = read_live_page(
            session.engine,
            session.filtered,
            offset,
            limit,
            total_rows=session.filtered_shape["rows"],
            column_projection=projection,
        )
        reported_total = page.get("totalRows")
        if session.filtered_shape["rows"] is None and type(reported_total) is int and reported_total >= 0:
            session.filtered_shape = {**session.filtered_shape, "rows": reported_total}
            if not session.filter_model.get("filters"):
                session.committed_shape = {**session.committed_shape, "rows": reported_total}
                if not session.plan:
                    session.source_shape = {**session.source_shape, "rows": reported_total}
            # Earlier cached pages described the same logical view with an
            # unknown total. Drop them atomically before publishing exact
            # metadata so a later cache hit cannot regress that count.
            cls._invalidate_page_cache(session)
            key = (session.view_generation, session.revision, offset, limit, column_ids)
        strict_response_payload_size(
            page,
            "page",
            "Request fewer rows or columns.",
            maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            precomputed_size=page_size,
        )
        if page_size > PAGE_CACHE_BYTE_LIMIT:
            return page

        session.page_cache[key] = _CachedPage(page, page_size)
        session.page_cache_bytes += page_size
        session.page_cache.move_to_end(key)
        while len(session.page_cache) > PAGE_CACHE_LIMIT or session.page_cache_bytes > PAGE_CACHE_BYTE_LIMIT:
            _, evicted = session.page_cache.popitem(last=False)
            session.page_cache_bytes -= evicted.size_bytes
        return page

    @classmethod
    def _preflight_mutation_response(
        cls,
        response: dict[str, Any],
        response_preflight: MutationResponsePreflight | None,
    ) -> dict[str, Any]:
        """Prove an edit response publishable before its atomic state can commit."""

        precomputed_size: int | None = None
        if response_preflight is not None:
            # Standalone and notebook transports supply the exact correlated
            # envelope check. Keep it inside the session transaction so an
            # envelope failure restores the same state as a payload failure.
            measured = response_preflight(response)
            if isinstance(measured, int) and not isinstance(measured, bool):
                precomputed_size = measured
        strict_response_payload_size(
            response,
            "mutation response",
            "Request fewer rows or columns.",
            maximum_size=MAX_STRICT_RESPONSE_PAYLOAD_BYTES,
            precomputed_size=precomputed_size,
        )
        return response

    @staticmethod
    def _active_schema(session: Session) -> list[dict[str, Any]]:
        lineage = session.draft_lineage if session.draft_frame is not None else session.committed_lineage
        if lineage is None:
            raise EngineError("The active dataframe is missing column lineage.")
        try:
            return schema_with_lineage(session.display_schema, lineage)
        except ValueError as error:
            raise EngineError("The active dataframe schema and column lineage are inconsistent.") from error

    def _metadata(self, session: Session) -> dict[str, Any]:
        cache_key = (
            session.revision,
            session.view_change_epoch,
            session.mode,
            session.draft_step is not None,
            session.replace_step_id,
            len(session.undone_steps),
        )
        cached_metadata = session.metadata_snapshot
        if cached_metadata is not None and cached_metadata[0] == cache_key:
            return cached_metadata[1]
        display_lineage = session.draft_lineage if session.draft_frame is not None else session.committed_lineage
        if display_lineage is None:
            raise EngineError("The active dataframe is missing column lineage.")
        metadata = {
            "protocolVersion": PROTOCOL_VERSION,
            "sessionId": session.session_id,
            "revision": session.revision,
            "backend": session.backend,
            "mode": session.mode,
            "source": session.source.metadata,
            "capabilities": self._capabilities(session),
            "shape": dict(session.display_shape),
            "filteredShape": dict(session.filtered_shape),
            "schema": schema_with_lineage(session.display_schema, display_lineage),
            "filterModel": session.filter_model,
            "steps": session.plan,
            "canRedo": bool(session.undone_steps),
        }
        if session.backend == "pandas":
            metadata["rowAxis"] = session.engine.row_axis(session.display_frame)
        if session.plan_input_schemas:
            input_schema_index = len(session.plan_input_schemas) - 1
            if session.replace_step_id is not None:
                matching_indexes = [
                    index for index, step in enumerate(session.plan) if step["id"] == session.replace_step_id
                ]
                if len(matching_indexes) == 1:
                    input_schema_index = matching_indexes[0]
            metadata["latestStepInputSchema"] = session.plan_input_schemas[input_schema_index]
        if session.draft_step is not None:
            metadata["draftStep"] = session.draft_step
        if session.replace_step_id is not None:
            metadata["draftReplacesStepId"] = session.replace_step_id
        # Responses are serialized after the session lock is released. Detach
        # once per state snapshot instead of deepcopying on every scroll page.
        detached = deepcopy(metadata)
        session.metadata_snapshot = (cache_key, detached)
        return detached

    def _finish_plan_change(
        self,
        session: Session,
        action: str,
        offset: int,
        limit: int,
        column_offset: int,
        column_limit: int,
        *,
        generated_code: str,
        filter_model: Mapping[str, Any] | None = None,
        previous_schema: Sequence[Mapping[str, Any]] | None = None,
        reuse_filtered: bool = False,
    ) -> dict[str, Any]:
        reconciled_filter_model = reconcile_view_filter_model(
            session.filter_model if filter_model is None else filter_model,
            session.display_schema,
            previous_schema,
        )
        session.revision += 1
        session.inspection_boundary = None
        if reuse_filtered and reconciled_filter_model == session.filter_model:
            # Apply promotes the exact draft frame that already owns this
            # filtered view. Retain it while still invalidating revision-bound
            # page blocks instead of executing the same query twice.
            self._invalidate_page_cache(session)
        else:
            self._refresh_filtered(session, reconciled_filter_model)
        return {
            "kind": "planUpdated",
            "action": action,
            "revision": session.revision,
            "metadata": self._metadata(session),
            "page": self._page(session, offset, limit, column_offset, column_limit),
            # An empty cleaning plan has no code to keep or export. This also
            # matches a newly opened session and the R runtime, instead of
            # leaving an identity-function preview behind after Discard/Undo.
            "code": generated_code,
        }

    def _inspection_pipeline(self, session: Session) -> dict[str, Any] | None:
        key = (session.revision, tuple(str(step["id"]) for step in session.plan))
        cached = session.inspection_pipeline
        if cached is not None and cached[0] == key:
            return cached[1]
        source_rows = session.source_shape["rows"]
        if source_rows is None or len(session.plan_input_shapes) != len(session.plan):
            return None
        steps: list[dict[str, Any]] = []
        for index, (step, input_shape) in enumerate(zip(session.plan, session.plan_input_shapes, strict=True)):
            input_rows = input_shape["rows"]
            output_rows = (
                session.plan_input_shapes[index + 1]["rows"]
                if index + 1 < len(session.plan_input_shapes)
                else session.committed_shape["rows"]
            )
            if input_rows is None or output_rows is None:
                return None
            steps.append(
                {
                    "stepId": str(step["id"]),
                    "stepIndex": index,
                    "kind": str(step["kind"]),
                    "inputRows": int(input_rows),
                    "outputRows": int(output_rows),
                }
            )
        pipeline = {"sourceRows": int(source_rows), "steps": steps}
        session.inspection_pipeline = (key, pipeline)
        return pipeline

    def _inspection_shifts(
        self,
        session: Session,
        before: Any,
        after: Any,
        input_schema: Sequence[Mapping[str, Any]],
        output_schema: Sequence[Mapping[str, Any]],
    ) -> list[dict[str, Any]]:
        input_by_id = {str(column["id"]): column for column in input_schema}
        common = [
            column
            for column in output_schema
            if str(column["id"]) in input_by_id and str(column.get("type", "unknown")) != "unknown"
        ][:12]
        if not common:
            return []
        input_projection = [(int(input_by_id[str(column["id"])]["position"]), str(column["id"])) for column in common]
        output_projection = [(int(column["position"]), str(column["id"])) for column in common]
        before_summaries = session.engine.summaries(before, input_projection)
        after_summaries = session.engine.summaries(after, output_projection)
        validate_summary_projection(before_summaries, [dict(column) for column in input_schema], input_projection)
        validate_summary_projection(after_summaries, [dict(column) for column in output_schema], output_projection)
        before_by_id = {str(summary["columnId"]): summary for summary in before_summaries}
        after_by_id = {str(summary["columnId"]): summary for summary in after_summaries}
        shifts: list[dict[str, Any]] = []
        for column in common:
            column_id = str(column["id"])
            input_summary = before_by_id.get(column_id)
            output_summary = after_by_id.get(column_id)
            if input_summary is None or output_summary is None:
                continue
            input_count = int(input_summary["totalCount"])
            output_count = int(output_summary["totalCount"])
            input_missing = int(input_summary["nullCount"]) + int(input_summary["nanCount"])
            output_missing = int(output_summary["nullCount"]) + int(output_summary["nanCount"])
            input_rate = input_missing / input_count if input_count > 0 else 0.0
            output_rate = output_missing / output_count if output_count > 0 else 0.0
            shift: dict[str, Any] = {
                "columnId": column_id,
                "column": str(column["name"]),
                "type": str(column["type"]),
                "inputCount": input_count,
                "outputCount": output_count,
                "inputNullRate": input_rate,
                "outputNullRate": output_rate,
                "nullRateDelta": output_rate - input_rate,
            }
            if "visualization" in input_summary:
                shift["inputDistribution"] = deepcopy(input_summary["visualization"])
            if "visualization" in output_summary:
                shift["outputDistribution"] = deepcopy(output_summary["visualization"])
            shifts.append(shift)
        return shifts

    def _replay(
        self,
        session: Session,
        bound_plan: list[dict[str, Any]],
    ) -> tuple[Any, list[dict[str, str]], SessionDataShape, list[dict[str, Any]]]:
        frame = session.original
        lineage = source_lineage(session.source_schema)
        schema = session.source_schema
        shape = session.source_shape
        for step in bound_plan:
            frame = self._apply_transform_with_row_ids(session, frame, step, shape)
            schema = self._schema_after_transform(session.engine.schema(frame), step)
            lineage = derive_lineage(lineage, schema, step)
            shape = session.engine.shape(frame)
        return frame, lineage, shape, schema

    @staticmethod
    def _apply_transform_with_row_ids(
        session: Session,
        frame: Any,
        step: Mapping[str, Any],
        input_shape: SessionDataShape,
    ) -> Any:
        kind = str(step["kind"])
        if kind == "pivotLonger":
            params = step.get("params")
            columns = params.get("columns") if isinstance(params, Mapping) else None
            if not isinstance(columns, list):
                raise EngineError("The bound pivot-longer step has invalid selected columns.")
            row_count = input_shape["rows"]
            if row_count is None:
                raise EngineError("Pivot longer requires an exact input row count before execution.")
            try:
                checked_pivot_longer_row_count(row_count, len(columns))
            except PivotLongerContractError as error:
                raise EngineError(str(error)) from error
        if kind == "pivotWider":
            params = step.get("params")
            outputs = params.get("outputs") if isinstance(params, Mapping) else None
            if not isinstance(outputs, list):
                raise EngineError("The bound pivot-wider step has invalid outputs.")
            try:
                checked_pivot_wider_column_count(input_shape["columns"], len(outputs))
            except PivotWiderContractError as error:
                raise EngineError(str(error)) from error
        session.engine.validate_transform_preflight(frame, step, input_shape)
        allowed_internal = (
            None
            if kind in {"groupBy", "customCode", "sqlQuery", "pivotLonger", "pivotWider", "explodeList", "joinTables"}
            else session.engine.internal_row_id_column(frame)
        )
        source = getattr(getattr(session, "source", None), "metadata", None)
        with session.engine.session_source(source):
            transformed = session.engine.apply_transform(frame, step)
        session.engine.validate_internal_row_id_namespace(transformed, allowed_internal)
        session.engine.validate_column_addressability(transformed)
        session.engine.validate_transformation_result(transformed, operation_kind=kind)
        # Custom Code may return a frame that other code in the kernel still holds.
        return session.engine.ensure_row_ids(
            transformed, f"{session.session_id}:{step['id']}", owned=kind != "customCode"
        )

    @staticmethod
    def _schema_after_transform(
        schema: Sequence[Mapping[str, Any]],
        step: Mapping[str, Any],
    ) -> list[dict[str, Any]]:
        result = [dict(column) for column in schema]
        if step.get("kind") != "fillMissingValues":
            return result

        params = step.get("params")
        references = (
            params.get("columns")
            if isinstance(params, Mapping) and "columns" in params
            else ([params.get("column")] if isinstance(params, Mapping) else None)
        )
        if not isinstance(references, list) or not references:
            raise EngineError("The bound fill-missing step has an invalid target column.")
        positions: list[int] = []
        for reference in references:
            position = reference.get("position") if isinstance(reference, Mapping) else None
            name = reference.get("name") if isinstance(reference, Mapping) else None
            if type(position) is not int or position < 0 or position >= len(result) or not isinstance(name, str):
                raise EngineError("The bound fill-missing step has an invalid target column.")
            if result[position].get("name") != name:
                raise EngineError("The fill-missing result does not match its target column.")
            positions.append(position)

        replacement = params.get("replacement") if isinstance(params, Mapping) else None
        if isinstance(replacement, Mapping) and replacement.get("kind") in {
            "fallbackColumns",
            "directional",
            "groupedStatistic",
            "linearInterpolation",
        }:
            # These replacements may leave cells missing.
            # Keep the engine's observed nullability (or a lazy engine's
            # conservative metadata) instead of claiming complete resolution.
            return result

        # Lazy Polars and DuckDB schemas cannot report nullability without a
        # data scan. A fill operation that returns successfully has replaced
        # every null (and every float NaN) with a non-null value, so this one
        # stronger fact can be recorded without profiling the source.
        for position in positions:
            result[position]["nullable"] = False
        return result

    def _clear_draft(self, session: Session) -> None:
        session.draft_step = None
        session.draft_bound_step = None
        session.draft_frame = None
        session.draft_base_filter_model = None
        session.draft_base_view_change_epoch = None
        session.draft_base_lineage = None
        session.draft_base_schema = None
        session.draft_base_shape = None
        session.draft_lineage = None
        session.draft_shape = None
        session.draft_schema = None
        session.replace_step_id = None

    def _diff(
        self,
        session: Session,
        before: Any,
        after: Any,
        before_lineage: list[dict[str, str]],
        after_lineage: list[dict[str, str]],
        before_shape: SessionDataShape,
        after_shape: SessionDataShape,
        before_raw_schema: list[dict[str, Any]],
        after_raw_schema: list[dict[str, Any]],
        step: Mapping[str, Any],
        offset: int,
        limit: int,
        column_offset: int,
        column_limit: int,
        *,
        before_page: Mapping[str, Any] | None = None,
        after_page: Mapping[str, Any] | None = None,
        before_view_has_filters: bool = False,
    ) -> dict[str, Any]:
        before_schema = schema_with_lineage(before_raw_schema, before_lineage)
        after_schema = schema_with_lineage(after_raw_schema, after_lineage)
        before_ids = [column["id"] for column in before_schema]
        after_ids = [column["id"] for column in after_schema]
        common_ids = [identifier for identifier in before_ids if identifier in after_ids]
        before_projection = column_window(before_schema, column_offset, column_limit)
        after_projection = column_window(after_schema, column_offset, column_limit)
        if before_page is None:
            before_page, _before_page_size = read_live_page(
                session.engine,
                before,
                offset,
                limit,
                total_rows=before_shape["rows"],
                column_projection=before_projection,
            )
        if after_page is None:
            after_page, _after_page_size = read_live_page(
                session.engine,
                after,
                offset,
                limit,
                total_rows=after_shape["rows"],
                column_projection=after_projection,
            )
        before_positions = {identifier: index for index, identifier in enumerate(before_page.get("columnIds", []))}
        after_positions = {identifier: index for index, identifier in enumerate(after_page.get("columnIds", []))}
        compared_ids = [
            identifier
            for identifier in after_page.get("columnIds", [])
            if identifier in before_positions and identifier in common_ids
        ]
        after_names = {column["id"]: column["name"] for column in after_schema}
        before_rows = {row["id"]: row for row in before_page["rows"]}
        cells: list[dict[str, Any]] = []
        changed_cells = 0
        for after_row in after_page["rows"]:
            before_row = before_rows.get(after_row["id"])
            if before_row is None:
                continue
            for identifier in compared_ids:
                old = before_row["values"][before_positions[identifier]]
                new = after_row["values"][after_positions[identifier]]
                if old != new:
                    changed_cells += 1
                    if len(cells) < 500:
                        cells.append(
                            {
                                "rowNumber": after_row["rowNumber"],
                                "columnId": identifier,
                                "column": after_names[identifier],
                                "before": old,
                                "after": new,
                            }
                        )
        replaces_rows = step["kind"] in {
            "groupBy",
            "customCode",
            "explodeList",
            "sqlQuery",
        } and not set(before_rows).intersection(row["id"] for row in after_page["rows"])
        before_row_count = self._exact_shape_rows(before_shape)
        after_row_count = self._exact_shape_rows(after_shape)
        replacement_incomplete = step["kind"] in {"customCode", "sqlQuery"} and (
            before_view_has_filters
            or before_page["totalRows"] != before_row_count
            or after_page["totalRows"] != after_row_count
        )
        return {
            "addedRows": after_row_count if replaces_rows else max(0, after_row_count - before_row_count),
            "removedRows": before_row_count if replaces_rows else max(0, before_row_count - after_row_count),
            "addedColumns": [column["name"] for column in after_schema if column["id"] not in before_ids],
            "removedColumns": [column["name"] for column in before_schema if column["id"] not in after_ids],
            "changedCells": changed_cells,
            "cells": cells,
            "truncated": changed_cells > len(cells)
            or len(compared_ids) < len(common_ids)
            or before_page["totalRows"] > len(before_page["rows"])
            or after_page["totalRows"] > len(after_page["rows"])
            or replacement_incomplete,
        }

    @staticmethod
    def _exact_shape_rows(shape: SessionDataShape) -> int:
        rows = shape["rows"]
        if rows is None:
            raise EngineError("Editing operations require an exact dataframe row count.")
        return rows

    @staticmethod
    def _lineage_from_schema(schema: list[dict[str, Any]]) -> list[dict[str, str]]:
        return [{"id": str(column["id"]), "name": str(column["name"])} for column in schema]

    def _assert_editable(self, session: Session) -> None:
        if session.mode != "editing":
            if is_duckdb_table_source(session.source.metadata):
                raise EngineError(
                    "DuckDB database table sessions are viewing-only; cleaning and exports are unavailable."
                )
            if is_remote_source(session.source.metadata):
                raise EngineError("Remote sources are read-only; cleaning and exports are unavailable.")
            if is_sqlite_table_source(session.source.metadata):
                raise EngineError("SQLite table sessions are read-only; cleaning and exports are unavailable.")
            raise EngineError("This session is in viewing mode. Change it to editing before adding steps.")
        if not session.engine.capabilities.supports_editing:
            raise EngineError(f"The {session.backend} backend does not support editing.")
        session.engine.assert_editing_available(session.original)

    @staticmethod
    def _assert_bound_history(session: Session) -> None:
        if len(session.bound_plan) != len(session.plan) or len(session.plan_input_schemas) != len(session.plan):
            raise EngineError("The applied cleaning-step history is inconsistent.")

    def _session(self, session_id: str) -> Session:
        with self._sessions_lock:
            try:
                session = self.sessions[session_id]
            except KeyError as error:
                raise UnknownSessionError(session_id) from error
            if session.disposed:
                raise UnknownSessionError(session_id)
            return session

    def _capabilities(self, session: Session) -> dict[str, bool | list[str]]:
        source_kind = session.source.kind
        engine_capabilities = session.engine.capabilities
        source_supports_editing = not (
            (session.backend == "duckdb" and is_duckdb_table_source(session.source.metadata))
            or is_remote_source(session.source.metadata)
            or is_sqlite_table_source(session.source.metadata)
        )
        editable = session.mode == "editing" and engine_capabilities.supports_editing and source_supports_editing
        return {
            "editable": editable,
            "pairAnalysis": True,
            "dataHealth": True,
            "supportedOperations": [
                definition.kind
                for definition in OPERATION_DEFINITIONS
                if engine_capabilities.supports_editing
                and source_supports_editing
                and (definition.kind != "extractStructFields" or session.backend in {"polars", "duckdb"})
                and (definition.kind != "customCode" or session.backend != "duckdb" or source_kind == "file")
                and (definition.kind != "explodeList" or session.backend == "polars")
                and (definition.kind != "sqlQuery" or session.backend in {"duckdb", "polars"})
            ],
            "lazy": session.engine.is_lazy(session.display_frame, session.source.metadata),
            "cancel": engine_capabilities.supports_request_cancellation,
            "find": engine_capabilities.supports_find,
            "exportCsv": editable and "csv" in engine_capabilities.export_formats,
            "exportParquet": editable and "parquet" in engine_capabilities.export_formats,
            "exportJsonl": editable and "jsonl" in engine_capabilities.export_formats,
            "exportExcel": editable and "xlsx" in engine_capabilities.export_formats,
            "exportFeather": editable and "feather" in engine_capabilities.export_formats,
            "notebookInsert": (
                source_kind == "notebookVariable" and engine_capabilities.supports_editing and source_supports_editing
            ),
        }

    def _assert_revision(self, session: Session, revision: int) -> None:
        if session.disposed:
            raise UnknownSessionError(session.session_id)
        if revision != session.revision:
            raise EngineError(f"Stale session revision {revision}; current revision is {session.revision}.")

    @contextmanager
    def _profile_view(
        self,
        session: Session,
        revision: int,
        filter_model: Mapping[str, Any],
    ) -> Iterator[Any]:
        """Lease an immutable view while allowing foreground reads to proceed."""

        def capture_view() -> Any:
            self._assert_source_unchanged(session)
            self._assert_revision(session, revision)
            return self._view_query_frame(session, filter_model)

        def revalidate_view() -> None:
            # Lazy readers may only discover a replacement while the profile
            # executes, so post-validation remains part of the same lease.
            self._assert_source_unchanged(session)

        with session.access.profile(capture_view, revalidate_view) as filtered:
            yield filtered

    @contextmanager
    def _atomic_session_access(self, session: Session) -> Iterator[None]:
        """Run an edit exclusively and publish its state only after it fully succeeds."""
        with session.access.exclusive():
            snapshot = _SessionMutationSnapshot.capture(session)
            try:
                yield
            except BaseException as error:
                snapshot.restore(session)
                # Roll back the edit state, but never resurrect blocks read from a
                # source version that the operation proved is no longer current.
                if isinstance(error, SourceChangedError):
                    session.invalidate_source_view()
                raise

    @contextmanager
    def _atomic_session_read(self, session: Session) -> Iterator[None]:
        """Run an atomic edit while validating its lazy source before and after."""
        with self._atomic_session_access(session), self._validated_source_read(session):
            yield

    @contextmanager
    def _exclusive_session_read(self, session: Session) -> Iterator[None]:
        """Wait for profiles, then validate the source around an exclusive read."""
        with session.access.exclusive(), self._validated_source_read(session):
            yield

    @contextmanager
    def _validated_source_read(self, session: Session) -> Iterator[None]:
        try:
            with session.source.validated_read(session.engine):
                yield
        except SourceChangedError:
            session.invalidate_source_view()
            raise

    @staticmethod
    def _assert_source_unchanged(session: Session) -> None:
        try:
            session.source.validate(session.engine)
        except SourceChangedError:
            session.invalidate_source_view()
            raise

    def _engine_for_source(self, source: Mapping[str, Any], backend: str | None) -> DataFrameEngine:
        if backend:
            return self.registry.create(backend)
        if source.get("kind") == "file":
            return self.registry.create("polars")
        value = resolve_notebook_variable(source)
        return self.registry.detect(value)

    @staticmethod
    def _dispose_open_failure(session: Session | None, engine: DataFrameEngine) -> None:
        if session is not None:
            session.dispose(suppress_errors=True)
            return
        with suppress(Exception):
            engine.close()

    def _load_source(self, source: Mapping[str, Any], engine: DataFrameEngine) -> Any:
        kind = source.get("kind")
        if kind == "file":
            path = source.get("path")
            if not path:
                raise EngineError("File source is missing a path.")
            options = source.get("importOptions")
            try:
                return engine.read_file(str(path), options if isinstance(options, Mapping) else None)
            except EngineError:
                raise
            except Exception as error:
                label = source.get("label") or path
                raise EngineError(f"Could not read {label}: {error}") from error
        if kind in {"notebookVariable", "notebookOutput"}:
            return resolve_notebook_variable(source)
        raise EngineError(f"Unsupported source kind: {kind}")
