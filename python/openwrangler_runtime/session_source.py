from __future__ import annotations

import importlib
import os
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .datasets import DatasetError, is_dataset_source, resolve_dataset
from .engines import DataFrameEngine, EngineError
from .local_sources import (
    LocalSourceError,
    is_lakehouse_source,
    is_remote_source,
    normalized_file_extension,
    remote_source_options,
    resolve_lakehouse,
)
from .protocol import ProtocolError, validate_duckdb_connection_source
from .trusted_pickle_to_parquet import _confirmed_source_path_fingerprint


class SourceChangedError(EngineError):
    """Recoverable source invalidation that must invalidate session caches."""


def is_duckdb_table_source(source: Mapping[str, Any]) -> bool:
    options = source.get("importOptions")
    return (
        source.get("kind") == "file"
        and isinstance(options, Mapping)
        and ("duckdbSchema" in options or "duckdbTable" in options)
    )


@dataclass(frozen=True, slots=True)
class _SourceFingerprint:
    requested_path: str
    resolved_path: str
    device: int
    inode: int
    size: int
    modified_ns: int
    changed_ns: int


@dataclass(frozen=True, slots=True)
class _DatasetFingerprint:
    requested_base: str
    resolved_base: str
    signature: tuple[tuple[str, str, int, int, int, int, int], ...]


@dataclass(slots=True)
class SessionSource:
    """Own the exact source version bound to one live runtime session."""

    session_id: str
    metadata: dict[str, Any]
    _fingerprint: _SourceFingerprint | None
    _dataset: _DatasetFingerprint | None = None

    @classmethod
    def capture(
        cls,
        session_id: str,
        source: Mapping[str, Any],
        engine: DataFrameEngine,
    ) -> SessionSource:
        metadata = dict(source)
        if isinstance(metadata.get("duckdbConnection"), Mapping):
            metadata["duckdbConnection"] = dict(metadata["duckdbConnection"])
        if is_dataset_source(metadata):
            return cls(session_id, metadata, None, cls._capture_dataset(metadata))
        if is_lakehouse_source(metadata):
            return cls(session_id, metadata, None, cls._capture_lakehouse(metadata))
        if is_remote_source(metadata):
            try:
                remote_source_options(metadata)
            except LocalSourceError as error:
                raise EngineError(str(error)) from error
            return cls(session_id, metadata, None, None)
        return cls(session_id, metadata, cls._capture_fingerprint(metadata, engine), None)

    def clone_for(self, session_id: str) -> SessionSource:
        return SessionSource(session_id, dict(self.metadata), self._fingerprint, self._dataset)

    @property
    def kind(self) -> str:
        return str(self.metadata.get("kind", ""))

    @property
    def resolved_metadata(self) -> dict[str, Any]:
        resolved = dict(self.metadata)
        if self._fingerprint is not None:
            resolved["path"] = self._fingerprint.resolved_path
        elif self._dataset is not None:
            resolved["path"] = self._dataset.resolved_base
        return resolved

    def validate(self, engine: DataFrameEngine) -> None:
        if is_remote_source(self.metadata):
            try:
                remote_source_options(self.metadata)
            except LocalSourceError as error:
                raise EngineError(str(error)) from error
            return
        expected = self._dataset
        if expected is not None:
            options = self.metadata.get("importOptions")
            if not isinstance(options, Mapping):
                raise self._changed_error()
            try:
                if is_lakehouse_source(self.metadata):
                    current_base = resolve_lakehouse(expected.requested_base, options)
                    current_base_path = str(current_base.base_path)
                    current_signature = current_base.signature
                else:
                    current = resolve_dataset(expected.requested_base, options, emit_progress=False)
                    current_base_path = str(current.base_path)
                    current_signature = current.signature
            except (DatasetError, LocalSourceError, OSError, ValueError) as error:
                raise self._changed_error() from error
            if current_base_path != expected.resolved_base or current_signature != expected.signature:
                raise self._changed_error()
            return
        expected = self._fingerprint
        if expected is None:
            return
        try:
            current = self._fingerprint_path(expected.requested_path)
        except (OSError, ValueError) as error:
            raise self._changed_error() from error
        if current != expected:
            raise self._changed_error()

    @contextmanager
    def validated_read(self, engine: DataFrameEngine) -> Iterator[None]:
        self.validate(engine)
        try:
            yield
        except BaseException as error:
            try:
                self.validate(engine)
            except EngineError as source_error:
                raise source_error from error
            raise
        else:
            self.validate(engine)

    def matches_public_source(self, source: Mapping[str, Any]) -> bool:
        return dict(source) == self.metadata

    def is_same_path(self, path: str) -> bool:
        source_path = self.metadata.get("path")
        if is_remote_source(self.metadata):
            return isinstance(source_path, str) and str(path) == source_path
        return bool(source_path) and Path(path).absolute() == Path(str(source_path)).absolute()

    def contains_dataset_path(self, path: str | os.PathLike[str]) -> bool:
        expected = self._dataset
        if expected is None:
            return False
        candidate = Path(path).expanduser().resolve(strict=False)
        try:
            candidate.relative_to(Path(expected.resolved_base))
        except ValueError:
            return False
        return True

    def matches_file_identity(self, device: int, inode: int) -> bool:
        expected = self._dataset
        if expected is not None:
            return any(entry[2] == device and entry[3] == inode for entry in expected.signature)
        fingerprint = self._fingerprint
        return fingerprint is not None and (device, inode) == (fingerprint.device, fingerprint.inode)

    def _changed_error(self) -> SourceChangedError:
        label = self.metadata.get("label") or self.metadata.get("path") or "source file"
        return SourceChangedError(
            f"The source file for {label} changed or is no longer available. Reopen the file to refresh this session."
        )

    @classmethod
    def _capture_lakehouse(cls, source: Mapping[str, Any]) -> _DatasetFingerprint:
        path = source.get("path")
        options = source.get("importOptions")
        if not isinstance(path, str) or not path or not isinstance(options, Mapping):
            raise EngineError("Lakehouse sources require a directory path and lakehouse option.")
        try:
            resolution = resolve_lakehouse(path, options)
        except (LocalSourceError, OSError, ValueError) as error:
            label = source.get("label") or path
            raise EngineError(f"Could not read {label}: {error}") from error
        return _DatasetFingerprint(
            requested_base=str(Path(path).expanduser().absolute()),
            resolved_base=str(resolution.base_path),
            signature=resolution.signature,
        )

    @classmethod
    def _capture_dataset(cls, source: Mapping[str, Any]) -> _DatasetFingerprint:
        path = source.get("path")
        options = source.get("importOptions")
        if not isinstance(path, str) or not path or not isinstance(options, Mapping):
            raise EngineError("Dataset sources require a directory path and import options.")
        try:
            resolution = resolve_dataset(path, options, emit_progress=False)
        except (DatasetError, OSError, ValueError) as error:
            label = source.get("label") or path
            raise EngineError(f"Could not read {label}: {error}") from error
        return _DatasetFingerprint(
            requested_base=str(Path(path).expanduser().absolute()),
            resolved_base=str(resolution.base_path),
            signature=resolution.signature,
        )

    @classmethod
    def _capture_fingerprint(
        cls,
        source: Mapping[str, Any],
        engine: DataFrameEngine,
    ) -> _SourceFingerprint | None:
        if source.get("kind") != "file":
            return None
        path = source.get("path")
        if not path:
            return None
        suffix, _ = normalized_file_extension(str(path))
        fingerprint_format = suffix in {
            ".sqlite",
            ".db",
            ".arrow",
            ".feather",
        }
        if (
            not fingerprint_format
            and not (engine.name == "duckdb" and is_duckdb_table_source(source))
            and (suffix not in engine.capabilities.lazy_file_extensions)
        ):
            return None
        try:
            return cls._fingerprint_path(str(path))
        except (OSError, ValueError) as error:
            label = source.get("label") or path
            raise EngineError(f"Could not read {label}: {error}") from error

    @staticmethod
    def _fingerprint_path(path: str) -> _SourceFingerprint:
        requested = Path(path).expanduser().absolute()
        resolved = requested.resolve(strict=True)
        fingerprint = _confirmed_source_path_fingerprint(resolved)
        return _SourceFingerprint(
            requested_path=str(requested),
            resolved_path=str(resolved),
            device=fingerprint.device,
            inode=fingerprint.inode,
            size=fingerprint.size,
            modified_ns=fingerprint.modified_time_ns,
            changed_ns=fingerprint.changed_time_ns,
        )


def resolve_notebook_variable(source: Mapping[str, Any]) -> Any:
    variable_name = source.get("variableName")
    if not variable_name:
        raise EngineError("Notebook source is missing a variable name.")

    from . import notebook as notebook_runtime

    if notebook_runtime.is_live_result_handle(variable_name):
        return notebook_runtime.resolve_live_result(variable_name)
    if notebook_runtime.is_reserved_live_result_name(variable_name):
        raise EngineError("The notebook source contains an invalid Open Wrangler live-result handle.")

    main = importlib.import_module("__main__")
    if hasattr(main, variable_name):
        return getattr(main, variable_name)
    raise EngineError(
        f"Live dataframe '{variable_name}' is not available in the selected notebook kernel. "
        "Run the cell that defines it, then choose Open in Open Wrangler again."
    )


def resolve_duckdb_connection(source: Mapping[str, Any]) -> Any:
    try:
        selected = validate_duckdb_connection_source(source.get("duckdbConnection"))
    except ProtocolError as error:
        raise EngineError(
            "Select the DuckDB connection that created this relation before opening it in Open Wrangler."
        ) from error

    import duckdb

    if selected["kind"] == "default":
        return duckdb.default_connection()
    name = selected["name"]
    connection = vars(importlib.import_module("__main__")).get(name)
    if not isinstance(connection, duckdb.DuckDBPyConnection):
        raise EngineError(
            f"DuckDB connection {name!r} is no longer available in this notebook kernel. "
            "Expose the originating connection as a variable, then open the relation again."
        )
    return connection
