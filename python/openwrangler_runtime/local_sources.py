"""Validation and bounded discovery helpers for local and remote non-dataset sources."""

from __future__ import annotations

import os
import re
import stat
import urllib.parse
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .progress import check_request_cancelled

REMOTE_FORMATS = {"parquet": ".parquet", "csv": ".csv", "tsv": ".tsv"}
REMOTE_SCHEMES = frozenset({"https", "s3", "gs"})
REMOTE_DEFAULT_TIMEOUT_MS = 30_000
REMOTE_MIN_TIMEOUT_MS = 1_000
REMOTE_MAX_TIMEOUT_MS = 300_000
MAX_REMOTE_URL_CHARACTERS = 2_048
LAKEHOUSE_FORMATS = frozenset({"delta", "iceberg"})
ARROW_IPC_EXTENSIONS = frozenset({".arrow", ".feather"})
SQLITE_EXTENSIONS = frozenset({".sqlite", ".db"})
MAX_SQLITE_TABLE_CHARACTERS = 1_024
MAX_LAKEHOUSE_FILES = 100_000
MAX_LAKEHOUSE_DEPTH = 64
_REMOTE_URL_PATTERN = re.compile(r"(?:https|s3|gs)://[^\s\"'<>]+", re.IGNORECASE)
_QUERY_PATTERN = re.compile(r"\?[^\s\"'<>]*")


class LocalSourceError(ValueError):
    """A local or remote source option is invalid or unavailable."""


@dataclass(frozen=True, slots=True)
class RemoteSourceOptions:
    url: str
    format: str
    timeout_ms: int

    @property
    def display_url(self) -> str:
        return redact_remote_url(self.url)

    @property
    def extension(self) -> str:
        return REMOTE_FORMATS[self.format]


@dataclass(frozen=True, slots=True)
class LakehouseResolution:
    base_path: Path
    format: str
    files: tuple[str, ...]
    signature: tuple[tuple[str, str, int, int, int, int, int], ...]


def remote_source_options(source: Mapping[str, Any]) -> RemoteSourceOptions | None:
    options = source.get("importOptions")
    if not isinstance(options, Mapping):
        return None
    if "remoteFormat" not in options and "remoteTimeoutMs" not in options:
        return None
    if set(options) - {"remoteFormat", "remoteTimeoutMs"} or "remoteFormat" not in options:
        raise LocalSourceError("Remote source import options require only remoteFormat and optional remoteTimeoutMs.")
    format_name = options.get("remoteFormat")
    if not isinstance(format_name, str) or format_name not in REMOTE_FORMATS:
        raise LocalSourceError("Remote source remoteFormat must be parquet, csv, or tsv.")
    timeout = options.get("remoteTimeoutMs", REMOTE_DEFAULT_TIMEOUT_MS)
    if (
        not isinstance(timeout, int)
        or isinstance(timeout, bool)
        or not REMOTE_MIN_TIMEOUT_MS <= timeout <= REMOTE_MAX_TIMEOUT_MS
    ):
        raise LocalSourceError(
            f"Remote source remoteTimeoutMs must be an integer from {REMOTE_MIN_TIMEOUT_MS} to {REMOTE_MAX_TIMEOUT_MS}."
        )
    path = source.get("path")
    if not isinstance(path, str) or not path:
        raise LocalSourceError("Remote sources require a source path containing the URL.")
    validate_remote_url(path, format_name)
    return RemoteSourceOptions(path, format_name, timeout)


def validate_remote_url(url: Any, format_name: str) -> str:
    if not isinstance(url, str) or not url or len(url) > MAX_REMOTE_URL_CHARACTERS:
        raise LocalSourceError("Remote source URLs must be bounded non-empty strings.")
    if any(
        character in "\\" or character.isspace() or ord(character) < 0x20 or 0x7F <= ord(character) <= 0x9F
        for character in url
    ) or any(0xD800 <= ord(character) <= 0xDFFF for character in url):
        raise LocalSourceError("Remote source URLs contain an unsupported character.")
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError as error:
        raise LocalSourceError("Remote source URL is invalid.") from error
    if parsed.scheme not in REMOTE_SCHEMES:
        raise LocalSourceError("Remote sources support only https://, s3://, and gs:// URLs.")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise LocalSourceError("Remote source URLs must not embed user names or credentials.")
    if not parsed.hostname:
        raise LocalSourceError("Remote source URLs require a host or bucket name.")
    if parsed.scheme == "https" and not parsed.path:
        raise LocalSourceError("Remote HTTPS source URLs require a file path.")
    if parsed.fragment:
        raise LocalSourceError("Remote source URLs must not include a fragment.")
    if not parsed.path.lower().endswith(REMOTE_FORMATS[format_name]):
        raise LocalSourceError(
            f"Remote {format_name} sources require a URL path ending in {REMOTE_FORMATS[format_name]}."
        )
    return url


def redact_remote_url(url: str) -> str:
    """Replace an entire remote URL, including its host, path, and query, with a fixed label."""

    return "[remote source]"


def redact_remote_text(message: str, url: str | None = None) -> str:
    """Remove remote URLs, signed query parameters, and embedded credentials from diagnostics."""

    text = str(message)
    if url:
        text = text.replace(url, redact_remote_url(url))
    text = _REMOTE_URL_PATTERN.sub(lambda match: redact_remote_url(match.group(0)), text)
    text = _QUERY_PATTERN.sub("?[redacted]", text)
    return text


def remote_timeout_seconds(options: RemoteSourceOptions) -> float:
    return options.timeout_ms / 1000.0


def lakehouse_format(options: Mapping[str, Any] | None) -> str | None:
    if not isinstance(options, Mapping) or "lakehouse" not in options:
        return None
    if set(options) != {"lakehouse"}:
        raise LocalSourceError("Lakehouse sources accept only the lakehouse import option.")
    format_name = options.get("lakehouse")
    if not isinstance(format_name, str) or format_name not in LAKEHOUSE_FORMATS:
        raise LocalSourceError("Lakehouse import option must be delta or iceberg.")
    return format_name


def is_lakehouse_source(source: Mapping[str, Any]) -> bool:
    options = source.get("importOptions")
    return source.get("kind") == "file" and isinstance(options, Mapping) and "lakehouse" in options


def is_remote_source(source: Mapping[str, Any]) -> bool:
    options = source.get("importOptions")
    return isinstance(options, Mapping) and ("remoteFormat" in options or "remoteTimeoutMs" in options)


def is_sqlite_table_source(source: Mapping[str, Any]) -> bool:
    options = source.get("importOptions")
    return source.get("kind") == "file" and isinstance(options, Mapping) and "sqliteTable" in options


def is_arrow_ipc_path(path: str) -> bool:
    return Path(path).suffix.lower() in ARROW_IPC_EXTENSIONS


def sqlite_table_option(options: Mapping[str, Any] | None) -> str | None:
    if not isinstance(options, Mapping) or "sqliteTable" not in options:
        return None
    if set(options) != {"sqliteTable"}:
        raise LocalSourceError("SQLite sources accept only the sqliteTable import option.")
    return validate_sqlite_table_name(options.get("sqliteTable"))


def validate_sqlite_table_name(value: Any) -> str:
    if not isinstance(value, str) or not value or len(value) > MAX_SQLITE_TABLE_CHARACTERS:
        raise LocalSourceError("SQLite table names must be bounded non-empty strings.")
    if any(character == "\0" or ord(character) < 0x20 for character in value):
        raise LocalSourceError("SQLite table names must not contain control characters.")
    if any(0xD800 <= ord(character) <= 0xDFFF for character in value):
        raise LocalSourceError("SQLite table names must contain valid Unicode.")
    return value


def resolve_lakehouse(path: str, options: Mapping[str, Any]) -> LakehouseResolution:
    format_name = lakehouse_format(options)
    if format_name is None:
        raise LocalSourceError("Lakehouse sources require a lakehouse format.")
    requested = Path(path).expanduser().absolute()
    try:
        base = requested.resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise LocalSourceError(f"The lakehouse directory is not available: {path}") from error
    if not base.is_dir():
        raise LocalSourceError(f"The lakehouse path is not a directory: {path}")
    marker = "_delta_log" if format_name == "delta" else "metadata"
    marker_path = base / marker
    try:
        if marker_path.is_symlink():
            raise LocalSourceError(f"The {format_name} marker directory must be a regular directory.")
        resolved_marker = marker_path.resolve(strict=True)
        resolved_marker.relative_to(base)
    except LocalSourceError:
        raise
    except (OSError, RuntimeError, ValueError) as error:
        raise LocalSourceError(
            f"Expected a {format_name} table with a {marker!r} directory under {base.name}."
        ) from error
    if not resolved_marker.is_dir():
        raise LocalSourceError(f"Expected a {format_name} table with a {marker!r} directory under {base.name}.")
    files: list[str] = []
    signature: list[tuple[str, str, int, int, int, int, int]] = []
    seen = 0
    for root, directories, filenames in os.walk(base, followlinks=False):
        check_request_cancelled()
        relative_root = Path(root).relative_to(base)
        if len(relative_root.parts) > MAX_LAKEHOUSE_DEPTH:
            raise LocalSourceError("The lakehouse directory is nested too deeply to explore safely.")
        directories[:] = sorted(
            name
            for name in directories
            if not (Path(root) / name).is_symlink() and len(relative_root.parts) < MAX_LAKEHOUSE_DEPTH
        )
        for name in sorted(filenames):
            candidate = Path(root) / name
            relative = candidate.relative_to(base).as_posix()
            seen += 1
            if seen > MAX_LAKEHOUSE_FILES:
                raise LocalSourceError(
                    f"The lakehouse table has more than {MAX_LAKEHOUSE_FILES:,} files; split it into smaller tables."
                )
            try:
                resolved = candidate.resolve(strict=True)
            except (OSError, RuntimeError) as error:
                raise LocalSourceError(f"The lakehouse file is no longer readable: {relative}") from error
            try:
                resolved.relative_to(base)
            except ValueError as error:
                raise LocalSourceError(
                    f"Lakehouse file {relative} resolves outside the selected directory; remove that link and reopen."
                ) from error
            details = resolved.stat()
            if not stat.S_ISREG(details.st_mode):
                if resolved.is_dir():
                    continue
                raise LocalSourceError(f"Lakehouse file {relative} is not a regular file.")
            signature.append(
                (
                    relative,
                    str(resolved),
                    int(details.st_dev),
                    int(details.st_ino),
                    int(details.st_size),
                    int(details.st_mtime_ns),
                    int(details.st_ctime_ns),
                )
            )
            if resolved.suffix.lower() == ".parquet" and not any(
                part in {"_delta_log", "metadata"} for part in Path(relative).parts[:-1]
            ):
                files.append(str(resolved))
    if not files:
        raise LocalSourceError(f"No Parquet data files were found in the {format_name} table {base.name}.")
    return LakehouseResolution(base, format_name, tuple(files), tuple(signature))


def validate_arrow_ipc_extension(path: str) -> None:
    if Path(path).suffix.lower() not in ARROW_IPC_EXTENSIONS:
        raise LocalSourceError("Arrow IPC sources require an .arrow or .feather file.")


def validate_sqlite_extension(path: str) -> None:
    if Path(path).suffix.lower() not in SQLITE_EXTENSIONS:
        raise LocalSourceError("SQLite sources require a .sqlite or .db file.")
