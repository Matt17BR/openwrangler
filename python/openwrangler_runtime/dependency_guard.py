"""Fail-closed uncertainty guard around dependency mutation in a selected Python environment.

This module uses the Python standard library plus Open Wrangler's bundled
``_pep440.py`` module. It can be executed directly with
``python -I dependency_guard.py <mode>``. Its JSONL protocol is consumed by
the extension host; package and import output never crosses that boundary.
"""

from __future__ import annotations

import contextlib
import errno
import importlib
import importlib.metadata
import importlib.util
import json
import os
import re
import runpy
import stat
import subprocess
import sys
import threading
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any, NamedTuple, NoReturn, cast

PROTOCOL = "openwrangler-dependency-guard-v1"
JOURNAL_NAME = ".openwrangler-dependency-journal-v1"
LOCK_NAME = "mutation.lock"
MAX_FRAME_BYTES = 65_536
MAX_MARKER_BYTES = 65_536
MAX_DEPENDENCIES = 64
VERSION_FIELD_MAX_LENGTH = 64
MAX_EXCLUDED_VERSIONS = 16
INTEGRITY_PROTOCOL = "openwrangler-dependency-integrity-v1"
INTEGRITY_CHECK_TIMEOUT_SECONDS = 20
INTEGRITY_HELPER = Path(__file__).with_name("dependency_integrity.py")
PEP440_HELPER = Path(__file__).with_name("_pep440.py")
_PEP440_MODULE: Any = None

EXIT_SUCCESS = 0
EXIT_INVALID_REQUEST = 10
EXIT_BUSY = 11
EXIT_MALFORMED_STATE = 12
EXIT_VALIDATION_FAILED = 13
EXIT_PIP_FAILED = 14
EXIT_STALE_OR_MISSING_MARKER = 15
EXIT_ENVIRONMENT_CHANGED = 16
EXIT_INTERNAL_ERROR = 17
EXIT_ENVIRONMENT_INCONSISTENT = 18
EXIT_POST_INSTALL_INCONSISTENT = 19
EXIT_INTEGRITY_CHECK_FAILED = 20

_EXIT_BY_CODE = {
    "invalid_request": EXIT_INVALID_REQUEST,
    "busy": EXIT_BUSY,
    "malformed_state": EXIT_MALFORMED_STATE,
    "validation_failed": EXIT_VALIDATION_FAILED,
    "pip_failed": EXIT_PIP_FAILED,
    "stale_or_missing_marker": EXIT_STALE_OR_MISSING_MARKER,
    "environment_changed": EXIT_ENVIRONMENT_CHANGED,
    "internal_error": EXIT_INTERNAL_ERROR,
    "environment_inconsistent": EXIT_ENVIRONMENT_INCONSISTENT,
    "post_install_inconsistent": EXIT_POST_INSTALL_INCONSISTENT,
    "integrity_check_failed": EXIT_INTEGRITY_CHECK_FAILED,
}

_MARKER_PATTERN = re.compile(r"^mutation-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$")
_TEMP_PATTERN = re.compile(r"^\.pending-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tmp$")
_MODULE_PATTERN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$")
_DISTRIBUTION_PATTERN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,127})$")
_BOUND_VERSION_PATTERN = re.compile(r"^[0-9]+(?:\.[0-9]+){0,7}$")

_ENVIRONMENT_KEYS = {
    "executable",
    "executableIdentity",
    "packageRoot",
    "packageRootIdentity",
    "pythonVersion",
}
_EXECUTABLE_IDENTITY_KEYS = {"device", "inode", "size", "mtimeNs", "ctimeNs"}
_ROOT_IDENTITY_KEYS = {"device", "inode"}
_DEPENDENCY_KEYS = {
    "importModule",
    "distribution",
    "installSpec",
    "exactVersion",
    "minimumVersion",
    "maximumVersionExclusive",
}
_LEGACY_V1_DEPENDENCY_ALLOWLIST: tuple[
    tuple[str, str, str, str | None, str | None, str | None],
    ...,
] = (
    ("polars", "polars", "polars", None, None, None),
    ("duckdb", "duckdb", "duckdb>=1.4.5,<1.6", None, "1.4.5", "1.6"),
    ("duckdb", "duckdb", "duckdb>=1.5.4,<1.6", None, "1.5.4", "1.6"),
    ("fsspec", "fsspec", "fsspec==2026.7.0", "2026.7.0", None, None),
    ("pytz", "pytz", "pytz", None, None, None),
    ("pandas", "pandas", "pandas", None, None, None),
    ("pyarrow", "pyarrow", "pyarrow", None, None, None),
    ("openpyxl", "openpyxl", "openpyxl>=3.1.5", None, "3.1.5", None),
    ("xlrd", "xlrd", "xlrd>=2.0.1", None, "2.0.1", None),
    ("fastexcel", "fastexcel", "fastexcel>=0.9", None, "0.9", None),
)


class GuardError(Exception):
    """A deliberately bounded protocol failure."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _fail(code: str) -> NoReturn:
    raise GuardError(code)


def _read_frame() -> dict[str, Any]:
    raw = sys.stdin.buffer.readline(MAX_FRAME_BYTES + 1)
    if not raw or len(raw) > MAX_FRAME_BYTES or not raw.endswith(b"\n") or raw.endswith(b"\r\n"):
        _fail("invalid_request")
    payload = raw[:-1]
    if not payload or b"\x00" in payload:
        _fail("invalid_request")
    try:
        decoded = json.loads(
            payload.decode("utf-8"),
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=lambda _value: _fail("invalid_request"),
        )
    except GuardError:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError):
        _fail("invalid_request")
    if not isinstance(decoded, dict):
        _fail("invalid_request")
    return decoded


def _require_input_end() -> None:
    if sys.stdin.buffer.read(1):
        _fail("invalid_request")


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            _fail("invalid_request")
        result[key] = value
    return result


def _emit(payload: dict[str, Any]) -> None:
    encoded = json.dumps(payload, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode("ascii") + b"\n"
    if len(encoded) > MAX_FRAME_BYTES:
        _fail("internal_error")
    try:
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
    except (BrokenPipeError, OSError):
        _discard_failed_stdout()
        raise


def _discard_failed_stdout() -> None:
    try:
        stdout_descriptor = sys.stdout.buffer.fileno()
        replacement_descriptor = os.open(os.devnull, os.O_WRONLY)
    except (OSError, ValueError):
        return
    try:
        if replacement_descriptor != stdout_descriptor:
            os.dup2(replacement_descriptor, stdout_descriptor)
    except (OSError, ValueError):
        pass
    finally:
        if replacement_descriptor != stdout_descriptor:
            with contextlib.suppress(OSError):
                os.close(replacement_descriptor)


def _emit_error(code: str) -> None:
    _emit({"code": code, "kind": "error", "protocol": PROTOCOL})


def _canonical_uuid(value: Any, *, code: str = "invalid_request") -> str:
    if not isinstance(value, str) or len(value) != 36:
        _fail(code)
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError):
        _fail(code)
    if str(parsed) != value:
        _fail(code)
    return value


def _bounded_string(value: Any, *, maximum: int, code: str = "invalid_request") -> str:
    if (
        not isinstance(value, str)
        or not value
        or len(value) > maximum
        or "\x00" in value
        or any(ord(character) < 0x20 for character in value)
    ):
        _fail(code)
    return value


def _decimal_identity_part(value: Any, *, bits: int, code: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 40 or not value.isascii() or not value.isdecimal():
        _fail(code)
    if len(value) > 1 and value.startswith("0"):
        _fail(code)
    number = int(value)
    if number < 0 or number >= 1 << bits:
        _fail(code)
    return value


def _signed_decimal_identity_part(value: Any, *, bits: int, code: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 41 or not value.isascii():
        _fail(code)
    negative = value.startswith("-")
    digits = value[1:] if negative else value
    if not digits or not digits.isdecimal() or (len(digits) > 1 and digits.startswith("0")) or value == "-0":
        _fail(code)
    number = int(value)
    if number < -(1 << (bits - 1)) or number >= 1 << (bits - 1):
        _fail(code)
    return value


def _normalize_root_identity(value: Any, *, code: str) -> dict[str, str]:
    if not isinstance(value, dict) or set(value) != _ROOT_IDENTITY_KEYS:
        _fail(code)
    device = _decimal_identity_part(value["device"], bits=64, code=code)
    inode = _decimal_identity_part(value["inode"], bits=128, code=code)
    if int(device) == 0 and int(inode) == 0:
        _fail(code)
    return {"device": device, "inode": inode}


def _normalize_executable_identity(value: Any, *, code: str) -> dict[str, str]:
    if not isinstance(value, dict) or set(value) != _EXECUTABLE_IDENTITY_KEYS:
        _fail(code)
    normalized = {
        "device": _decimal_identity_part(value["device"], bits=64, code=code),
        "inode": _decimal_identity_part(value["inode"], bits=128, code=code),
        "size": _decimal_identity_part(value["size"], bits=128, code=code),
        "mtimeNs": _signed_decimal_identity_part(value["mtimeNs"], bits=128, code=code),
        "ctimeNs": _signed_decimal_identity_part(value["ctimeNs"], bits=128, code=code),
    }
    if (
        (int(normalized["device"]) == 0 and int(normalized["inode"]) == 0)
        or int(normalized["size"]) == 0
        or (int(normalized["mtimeNs"]) == 0 and int(normalized["ctimeNs"]) == 0)
    ):
        _fail(code)
    return normalized


def _stat_root_identity(result: os.stat_result) -> dict[str, str]:
    return {"device": str(result.st_dev), "inode": str(result.st_ino)}


def _stat_executable_identity(result: os.stat_result) -> dict[str, str]:
    return {
        "device": str(result.st_dev),
        "inode": str(result.st_ino),
        "size": str(result.st_size),
        "mtimeNs": str(result.st_mtime_ns),
        "ctimeNs": str(result.st_ctime_ns),
    }


def _path_key(value: str) -> str:
    return os.path.normcase(os.path.normpath(os.path.abspath(value)))


def _actual_environment() -> dict[str, Any]:
    executable = os.path.abspath(sys.executable)
    package_root = os.path.realpath(os.path.abspath(sys.prefix))
    try:
        executable_stat = os.stat(executable)
        root_stat = os.stat(package_root)
    except OSError:
        _fail("environment_changed")
    if not stat.S_ISREG(executable_stat.st_mode) or not stat.S_ISDIR(root_stat.st_mode):
        _fail("environment_changed")
    return {
        "executable": executable,
        "executableIdentity": _stat_executable_identity(executable_stat),
        "packageRoot": package_root,
        "packageRootIdentity": _stat_root_identity(root_stat),
        "pythonVersion": ".".join(str(part) for part in sys.version_info[:3]),
    }


def _normalize_environment(value: Any, *, compare_actual: bool, code: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != _ENVIRONMENT_KEYS:
        _fail(code)
    executable = _bounded_string(value["executable"], maximum=4096, code=code)
    package_root = _bounded_string(value["packageRoot"], maximum=4096, code=code)
    python_version = _bounded_string(value["pythonVersion"], maximum=32, code=code)
    if not os.path.isabs(executable) or not os.path.isabs(package_root):
        _fail(code)
    if not _BOUND_VERSION_PATTERN.fullmatch(python_version):
        _fail(code)
    normalized = {
        "executable": os.path.abspath(executable),
        "executableIdentity": _normalize_executable_identity(value["executableIdentity"], code=code),
        "packageRoot": os.path.realpath(os.path.abspath(package_root)),
        "packageRootIdentity": _normalize_root_identity(value["packageRootIdentity"], code=code),
        "pythonVersion": python_version,
    }
    if _path_key(package_root) != _path_key(normalized["packageRoot"]):
        _fail(code)
    if compare_actual:
        actual = _actual_environment()
        if (
            _path_key(normalized["executable"]) != _path_key(actual["executable"])
            or _path_key(normalized["packageRoot"]) != _path_key(actual["packageRoot"])
            or normalized["executableIdentity"] != actual["executableIdentity"]
            or normalized["packageRootIdentity"] != actual["packageRootIdentity"]
            or normalized["pythonVersion"] != actual["pythonVersion"]
        ):
            _fail("environment_changed")
        return actual
    return normalized


def _normalize_dependency(value: Any, *, code: str, for_probe: bool = False) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != _DEPENDENCY_KEYS:
        _fail(code)
    import_module = _bounded_string(value["importModule"], maximum=256, code=code)
    distribution = _bounded_string(value["distribution"], maximum=128, code=code)
    install_spec = _bounded_string(value["installSpec"], maximum=2048, code=code)
    if not _MODULE_PATTERN.fullmatch(import_module) or not _DISTRIBUTION_PATTERN.fullmatch(distribution):
        _fail(code)
    exact = value["exactVersion"]
    minimum = value["minimumVersion"]
    maximum = value["maximumVersionExclusive"]
    normalized = {
        "importModule": import_module,
        "distribution": distribution,
        "installSpec": install_spec,
        "exactVersion": exact,
        "minimumVersion": minimum,
        "maximumVersionExclusive": maximum,
    }
    if for_probe:
        return normalized
    exact_version = None
    minimum_version = None
    maximum_version = None
    if exact is not None:
        exact = _bounded_string(exact, maximum=VERSION_FIELD_MAX_LENGTH, code=code)
        try:
            exact_version = _pep440_version(exact)
        except Exception:
            _fail(code)
    if minimum is not None:
        minimum = _bounded_string(minimum, maximum=VERSION_FIELD_MAX_LENGTH, code=code)
        try:
            minimum_version = _pep440_version(minimum)
        except Exception:
            _fail(code)
    if maximum is not None:
        maximum = _bounded_string(maximum, maximum=VERSION_FIELD_MAX_LENGTH, code=code)
        try:
            maximum_version = _pep440_version(maximum)
        except Exception:
            _fail(code)
    for parsed_version in (exact_version, minimum_version, maximum_version):
        if parsed_version is not None and (parsed_version.is_prerelease or parsed_version.is_devrelease):
            _fail(code)
    if exact_version is not None:
        if minimum_version is not None or maximum_version is not None:
            _fail(code)
        constraints = f"=={exact}"
    else:
        if minimum_version is None or (maximum_version is not None and minimum_version >= maximum_version):
            _fail(code)
        assert minimum is not None
        constraints = f">={minimum},<{maximum}" if maximum is not None else f">={minimum}"
    try:
        requirement = _pep440_requirement(install_spec)
        expected_specifier = _pep440_specifier(constraints)
    except Exception:
        _fail(code)
    if (
        requirement.extras
        or requirement.marker is not None
        or requirement.url is not None
        or _canonical_distribution_name(requirement.name) != _canonical_distribution_name(distribution)
    ):
        _fail(code)
    if exact_version is not None:
        if requirement.specifier != expected_specifier:
            _fail(code)
    else:
        assert minimum_version is not None
        actual_specifiers = set(requirement.specifier)
        envelope_specifiers = set(expected_specifier)
        exclusions = actual_specifiers - envelope_specifiers
        if not envelope_specifiers.issubset(actual_specifiers) or len(exclusions) > MAX_EXCLUDED_VERSIONS:
            _fail(code)
        for exclusion in exclusions:
            if exclusion.operator != "!=" or "*" in exclusion.version:
                _fail(code)
            try:
                excluded_version = _pep440_version(exclusion.version)
            except Exception:
                _fail(code)
            if (
                str(excluded_version) != exclusion.version
                or excluded_version.is_prerelease
                or excluded_version.is_devrelease
                or excluded_version.local is not None
                or excluded_version <= minimum_version
                or (maximum_version is not None and excluded_version >= maximum_version)
            ):
                _fail(code)
    return normalized


def _normalize_legacy_journal_dependency(value: Any, *, code: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != _DEPENDENCY_KEYS:
        _fail(code)
    dependency = (
        value["importModule"],
        value["distribution"],
        value["installSpec"],
        value["exactVersion"],
        value["minimumVersion"],
        value["maximumVersionExclusive"],
    )
    if dependency not in _LEGACY_V1_DEPENDENCY_ALLOWLIST:
        _fail(code)
    return cast(dict[str, Any], value)


def _normalize_dependencies(
    value: Any, *, code: str, allow_legacy: bool = False, for_probe: bool = False
) -> list[dict[str, Any]]:
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_DEPENDENCIES:
        _fail(code)
    try:
        dependencies = [_normalize_dependency(dependency, code=code, for_probe=for_probe) for dependency in value]
    except GuardError:
        if not allow_legacy:
            raise
        dependencies = [_normalize_legacy_journal_dependency(dependency, code=code) for dependency in value]
    modules = {dependency["importModule"] for dependency in dependencies}
    if len(modules) != len(dependencies):
        _fail(code)
    return dependencies


def _normalize_request(mode: str, request: dict[str, Any]) -> dict[str, Any]:
    if mode == "install":
        if set(request) != {"protocol", "kind", "token", "environment", "dependencies"}:
            _fail("invalid_request")
        token = _canonical_uuid(request["token"])
        dependencies = _normalize_dependencies(request["dependencies"], code="invalid_request")
        normalized = {
            "protocol": request["protocol"],
            "kind": request["kind"],
            "token": token,
            "environment": _normalize_environment(request["environment"], compare_actual=True, code="invalid_request"),
            "dependencies": dependencies,
        }
    elif mode == "probe":
        if set(request) != {"protocol", "kind", "environment", "dependencies"}:
            _fail("invalid_request")
        normalized = {
            "protocol": request["protocol"],
            "kind": request["kind"],
            "environment": _normalize_environment(request["environment"], compare_actual=True, code="invalid_request"),
            "dependencies": _normalize_dependencies(request["dependencies"], code="invalid_request", for_probe=True),
        }
    elif mode == "status":
        if set(request) != {"protocol", "kind", "environment"}:
            _fail("invalid_request")
        normalized = {
            "protocol": request["protocol"],
            "kind": request["kind"],
            "environment": _normalize_environment(request["environment"], compare_actual=True, code="invalid_request"),
        }
    elif mode == "validate":
        if set(request) != {"protocol", "kind", "environment", "expectedToken"}:
            _fail("invalid_request")
        expected_token = _canonical_uuid(request["expectedToken"])
        normalized = {
            "protocol": request["protocol"],
            "kind": request["kind"],
            "environment": _normalize_environment(request["environment"], compare_actual=True, code="invalid_request"),
            "expectedToken": expected_token,
        }
    else:
        _fail("invalid_request")
    if normalized["protocol"] != PROTOCOL or normalized["kind"] != mode:
        _fail("invalid_request")
    return normalized


def _is_reparse_point(result: os.stat_result) -> bool:
    attributes = getattr(result, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
    return bool(attributes & reparse_flag)


def _validate_private_directory(
    path: Path,
    expected_identity: tuple[int, int] | None = None,
    *,
    code: str = "malformed_state",
) -> tuple[int, int]:
    try:
        result = path.lstat()
    except OSError:
        _fail(code)
    if not stat.S_ISDIR(result.st_mode) or stat.S_ISLNK(result.st_mode) or _is_reparse_point(result):
        _fail(code)
    if os.name != "nt" and (stat.S_IMODE(result.st_mode) & 0o077 != 0 or result.st_uid != os.geteuid()):
        _fail(code)
    identity = (result.st_dev, result.st_ino)
    if expected_identity is not None and identity != expected_identity:
        _fail(code)
    return identity


def _validate_private_file(result: os.stat_result, *, code: str = "malformed_state") -> None:
    if not stat.S_ISREG(result.st_mode) or stat.S_ISLNK(result.st_mode) or _is_reparse_point(result):
        _fail(code)
    if os.name != "nt" and (
        result.st_nlink != 1 or stat.S_IMODE(result.st_mode) & 0o077 != 0 or result.st_uid != os.geteuid()
    ):
        _fail(code)


def _lstat_private_file(path: Path, *, code: str = "malformed_state") -> os.stat_result:
    try:
        result = path.lstat()
    except OSError:
        _fail(code)
    _validate_private_file(result, code=code)
    return result


def _same_file_identity(left: os.stat_result, right: os.stat_result) -> bool:
    return (left.st_dev, left.st_ino) == (right.st_dev, right.st_ino)


def _assert_leaf_identity_matches(path: Path, expected: os.stat_result, *, code: str) -> os.stat_result:
    current = _lstat_private_file(path, code=code)
    if not _same_file_identity(current, expected):
        _fail(code)
    return current


def _assert_leaf_absent(path: Path, *, code: str) -> None:
    try:
        path.lstat()
    except FileNotFoundError:
        return
    except OSError:
        _fail(code)
    _fail(code)


def _fsync_directory(path: Path) -> None:
    if os.name == "nt":
        return
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_CLOEXEC", 0)
    descriptor = os.open(path, flags)
    try:
        os.fsync(descriptor)
    except OSError as error:
        if error.errno not in {errno.EINVAL, errno.EBADF, errno.EROFS}:
            raise
    finally:
        os.close(descriptor)


def _revalidate_actual_environment(expected: dict[str, Any]) -> None:
    actual = _actual_environment()
    if actual != expected:
        _fail("environment_changed")


def _existing_journal(environment: dict[str, Any]) -> tuple[Path | None, tuple[int, int] | None]:
    root = Path(environment["packageRoot"])
    journal = root / JOURNAL_NAME
    try:
        journal.lstat()
    except FileNotFoundError:
        _revalidate_actual_environment(environment)
        try:
            journal.lstat()
        except FileNotFoundError:
            return None, None
        except OSError:
            _fail("malformed_state")
    except OSError:
        _fail("malformed_state")
    identity = _validate_private_directory(journal)
    _revalidate_actual_environment(environment)
    return journal, identity


def _open_or_create_journal(environment: dict[str, Any]) -> tuple[Path, tuple[int, int]]:
    root = Path(environment["packageRoot"])
    journal = root / JOURNAL_NAME
    created = False
    try:
        journal.lstat()
    except FileNotFoundError:
        try:
            journal.mkdir(mode=0o700)
            created = True
        except FileExistsError:
            pass
        except OSError:
            _fail("malformed_state")
    except OSError:
        _fail("malformed_state")
    if created:
        try:
            if os.name != "nt":
                os.chmod(journal, 0o700)
            _fsync_directory(root)
        except OSError:
            _fail("malformed_state")
    identity = _validate_private_directory(journal)
    _revalidate_actual_environment(environment)
    return journal, identity


def _prepare_status_lock(journal: Path) -> None:
    lock = journal / LOCK_NAME
    try:
        lock.lstat()
    except FileNotFoundError:
        pass
    except OSError:
        _fail("malformed_state")
    else:
        _lstat_private_file(lock, code="malformed_state")
        return
    try:
        entries = list(os.scandir(journal))
    except OSError:
        _fail("malformed_state")
    if not entries:
        return
    try:
        lock.lstat()
    except OSError:
        _fail("malformed_state")
    _lstat_private_file(lock, code="malformed_state")


class _MarkerReceipt(NamedTuple):
    token: str
    payload: bytes
    file_identity: tuple[int, int]


class _JournalLock:
    def __init__(
        self,
        journal: Path,
        journal_identity: tuple[int, int],
        *,
        create: bool,
        allow_read_only_existing: bool = False,
    ) -> None:
        self._journal = journal
        self._journal_identity = journal_identity
        self._create = create
        self._allow_read_only_existing = allow_read_only_existing
        self._descriptor = -1
        self._acquired = False

    def __enter__(self) -> _JournalLock:
        _validate_private_directory(self._journal, self._journal_identity)
        path = self._journal / LOCK_NAME
        base_flags = os.O_RDWR | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
        created = False
        before: os.stat_result | None = None
        try:
            if self._create:
                try:
                    path.lstat()
                except FileNotFoundError:
                    try:
                        self._descriptor = os.open(path, base_flags | os.O_CREAT | os.O_EXCL, 0o600)
                        created = True
                    except FileExistsError:
                        before = _lstat_private_file(path, code="malformed_state")
                        self._descriptor = self._open_existing_lock(path, base_flags)
                except OSError:
                    _fail("malformed_state")
                else:
                    before = _lstat_private_file(path, code="malformed_state")
                    self._descriptor = self._open_existing_lock(path, base_flags)
            else:
                before = _lstat_private_file(path, code="malformed_state")
                self._descriptor = self._open_existing_lock(path, base_flags)
            if created and os.name != "nt":
                os.fchmod(self._descriptor, 0o600)
            opened = os.fstat(self._descriptor)
            _validate_private_file(opened, code="malformed_state")
            if before is not None and not _same_file_identity(before, opened):
                _fail("malformed_state")
            _assert_leaf_identity_matches(path, opened, code="malformed_state")
            os.set_inheritable(self._descriptor, False)
            if created:
                os.fsync(self._descriptor)
                _fsync_directory(self._journal)
            self._acquire()
            _assert_leaf_identity_matches(path, opened, code="malformed_state")
            _validate_private_directory(self._journal, self._journal_identity)
            self._acquired = True
            return self
        except GuardError:
            self._close(suppress_errors=True)
            raise
        except OSError as error:
            self._close(suppress_errors=True)
            if error.errno in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                _fail("busy")
            _fail("malformed_state")
        except BaseException:
            self._close(suppress_errors=True)
            raise

    def _open_existing_lock(self, path: Path, read_write_flags: int) -> int:
        try:
            return os.open(path, read_write_flags)
        except OSError as error:
            if not self._allow_read_only_existing or error.errno != errno.EROFS:
                raise
        read_only_flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
        return os.open(path, read_only_flags)

    def __exit__(self, _type: Any, _value: Any, _traceback: Any) -> None:
        self._acquired = False
        if _type is not None:
            with contextlib.suppress(BaseException):
                self._release()
            with contextlib.suppress(BaseException):
                self._close(suppress_errors=True)
            return
        try:
            self._release()
        except BaseException:
            with contextlib.suppress(BaseException):
                self._close(suppress_errors=True)
            raise
        self._close()

    def _acquire(self) -> None:
        if os.name == "nt":
            import msvcrt

            os.lseek(self._descriptor, 0, os.SEEK_SET)
            try:
                msvcrt.locking(self._descriptor, msvcrt.LK_NBLCK, 1)
            except OSError as error:
                if error.errno in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                    _fail("busy")
                _fail("malformed_state")
            return
        import fcntl

        try:
            fcntl.flock(self._descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            _fail("busy")

    def _release(self) -> None:
        if self._descriptor < 0:
            return
        if os.name == "nt":
            import msvcrt

            with contextlib.suppress(OSError):
                os.lseek(self._descriptor, 0, os.SEEK_SET)
                msvcrt.locking(self._descriptor, msvcrt.LK_UNLCK, 1)
            return
        import fcntl

        with contextlib.suppress(OSError):
            fcntl.flock(self._descriptor, fcntl.LOCK_UN)

    def _close(self, *, suppress_errors: bool = False) -> None:
        self._acquired = False
        if self._descriptor < 0:
            return
        descriptor = self._descriptor
        self._descriptor = -1
        try:
            os.close(descriptor)
        except OSError:
            if not suppress_errors:
                raise

    def _require_acquired(self) -> None:
        if not self._acquired or self._descriptor < 0:
            _fail("malformed_state")

    def _marker_path(self, token: str, *, code: str) -> Path:
        return self._journal / f"mutation-{_canonical_uuid(token, code=code)}.json"

    def publish(
        self,
        token: str,
        environment: dict[str, Any],
        dependencies: list[dict[str, Any]],
    ) -> _MarkerReceipt:
        self._require_acquired()
        _validate_private_directory(self._journal, self._journal_identity)
        if self.scan(clean_temps=True):
            _fail("malformed_state")
        marker = {
            "dependencies": dependencies,
            "environment": environment,
            "protocol": PROTOCOL,
            "token": token,
        }
        payload = _marker_bytes(marker)
        temporary = self._journal / f".pending-{token}.tmp"
        destination = self._marker_path(token, code="malformed_state")
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
        descriptor = -1
        try:
            _assert_leaf_absent(temporary, code="malformed_state")
            descriptor = os.open(temporary, flags, 0o600)
            if os.name != "nt":
                os.fchmod(descriptor, 0o600)
            os.set_inheritable(descriptor, False)
            _write_all(descriptor, payload)
            os.fsync(descriptor)
            closing = descriptor
            descriptor = -1
            os.close(closing)
            _assert_leaf_absent(destination, code="malformed_state")
            os.replace(temporary, destination)
            _fsync_directory(self._journal)
            _validate_private_directory(self._journal, self._journal_identity)
            _, written_payload, file_identity = _read_marker(destination, code="malformed_state")
            if written_payload != payload:
                _fail("malformed_state")
            return _MarkerReceipt(token, payload, file_identity)
        except GuardError:
            if descriptor >= 0:
                with contextlib.suppress(OSError):
                    os.close(descriptor)
            self._remove_temporary(temporary)
            raise
        except OSError:
            if descriptor >= 0:
                with contextlib.suppress(OSError):
                    os.close(descriptor)
            self._remove_temporary(temporary)
            _fail("malformed_state")

    def scan(self, *, clean_temps: bool) -> list[tuple[dict[str, Any], _MarkerReceipt]]:
        self._require_acquired()
        _validate_private_directory(self._journal, self._journal_identity)
        marker_paths: list[Path] = []
        temporary_paths: list[Path] = []
        try:
            entries = list(os.scandir(self._journal))
        except OSError:
            _fail("malformed_state")
        if len(entries) > MAX_DEPENDENCIES + 4:
            _fail("malformed_state")
        for entry in entries:
            name = entry.name
            if name == LOCK_NAME:
                _lstat_private_file(self._journal / name, code="malformed_state")
                continue
            marker_match = _MARKER_PATTERN.fullmatch(name)
            if marker_match is not None and str(uuid.UUID(marker_match.group(1))) == marker_match.group(1):
                marker_paths.append(self._journal / name)
                continue
            temp_match = _TEMP_PATTERN.fullmatch(name)
            if temp_match is not None and str(uuid.UUID(temp_match.group(1))) == temp_match.group(1):
                temporary_paths.append(self._journal / name)
                continue
            _fail("malformed_state")
        if temporary_paths and not clean_temps:
            _fail("malformed_state")
        for temporary in temporary_paths:
            try:
                result = _lstat_private_file(temporary, code="malformed_state")
                if result.st_size > MAX_MARKER_BYTES:
                    _fail("malformed_state")
                temporary.unlink()
            except GuardError:
                raise
            except OSError:
                _fail("malformed_state")
        if temporary_paths:
            _fsync_directory(self._journal)
        if len(marker_paths) > 1:
            _fail("malformed_state")
        markers: list[tuple[dict[str, Any], _MarkerReceipt]] = []
        for path in marker_paths:
            marker, payload, file_identity = _read_marker(path, code="malformed_state")
            markers.append((marker, _MarkerReceipt(marker["token"], payload, file_identity)))
        return markers

    def assert_exact(self, receipt: _MarkerReceipt, *, code: str) -> None:
        self._require_acquired()
        _validate_private_directory(self._journal, self._journal_identity)
        marker, payload, file_identity = _read_marker(self._marker_path(receipt.token, code=code), code=code)
        if marker["token"] != receipt.token or payload != receipt.payload or file_identity != receipt.file_identity:
            _fail(code)
        _validate_private_directory(self._journal, self._journal_identity)

    def remove_exact(self, receipt: _MarkerReceipt, *, code: str) -> None:
        self.assert_exact(receipt, code=code)
        try:
            self._marker_path(receipt.token, code=code).unlink()
            _fsync_directory(self._journal)
        except OSError:
            _fail(code)

    def _remove_temporary(self, path: Path) -> None:
        self._require_acquired()
        try:
            _validate_private_directory(self._journal, self._journal_identity)
            _lstat_private_file(path, code="malformed_state")
        except GuardError:
            return
        with contextlib.suppress(OSError):
            path.unlink()


def _marker_bytes(marker: dict[str, Any]) -> bytes:
    encoded = json.dumps(marker, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode("ascii")
    if not encoded or len(encoded) > MAX_MARKER_BYTES:
        _fail("invalid_request")
    return encoded


def _write_all(descriptor: int, payload: bytes) -> None:
    view = memoryview(payload)
    written = 0
    while written < len(payload):
        count = os.write(descriptor, view[written:])
        if count <= 0:
            _fail("malformed_state")
        written += count


def _read_marker(path: Path, *, code: str) -> tuple[dict[str, Any], bytes, tuple[int, int]]:
    before = _lstat_private_file(path, code=code)
    flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = os.open(path, flags)
    except OSError:
        _fail(code)
    try:
        opened = os.fstat(descriptor)
        _validate_private_file(opened, code=code)
        if not _same_file_identity(before, opened) or opened.st_size > MAX_MARKER_BYTES:
            _fail(code)
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(descriptor, min(8192, MAX_MARKER_BYTES + 1 - total))
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_MARKER_BYTES:
                _fail(code)
            chunks.append(chunk)
    except GuardError:
        raise
    except OSError:
        _fail(code)
    finally:
        with contextlib.suppress(OSError):
            os.close(descriptor)
    payload = b"".join(chunks)
    if not payload:
        _fail(code)
    try:
        decoded = json.loads(
            payload.decode("utf-8"),
            object_pairs_hook=_reject_marker_duplicate_keys,
            parse_constant=lambda _value: _fail(code),
        )
    except GuardError:
        raise
    except (UnicodeDecodeError, json.JSONDecodeError):
        _fail(code)
    if not isinstance(decoded, dict) or set(decoded) != {"protocol", "token", "environment", "dependencies"}:
        _fail(code)
    if decoded["protocol"] != PROTOCOL:
        _fail(code)
    try:
        token = _canonical_uuid(decoded["token"])
        environment = _normalize_environment(decoded["environment"], compare_actual=False, code=code)
        dependencies = _normalize_dependencies(decoded["dependencies"], code=code, allow_legacy=True)
    except GuardError:
        _fail(code)
    marker = {
        "dependencies": dependencies,
        "environment": environment,
        "protocol": PROTOCOL,
        "token": token,
    }
    filename_match = _MARKER_PATTERN.fullmatch(path.name)
    if filename_match is None or filename_match.group(1) != token:
        _fail(code)
    return marker, payload, (opened.st_dev, opened.st_ino)


def _reject_marker_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            _fail("malformed_state")
        result[key] = value
    return result


@contextlib.contextmanager
def _silence_file_descriptors() -> Iterator[None]:
    stdout_object = sys.stdout
    stderr_object = sys.stderr
    saved_stdout = -1
    saved_stderr = -1
    devnull = -1
    try:
        try:
            stdout_object.flush()
            stderr_object.flush()
        except (OSError, ValueError):
            pass
        saved_stdout = os.dup(1)
        saved_stderr = os.dup(2)
        os.set_inheritable(saved_stdout, False)
        os.set_inheritable(saved_stderr, False)
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, 1)
        os.dup2(devnull, 2)
        yield
    finally:
        sys.stdout = stdout_object
        sys.stderr = stderr_object
        if saved_stdout >= 0:
            os.dup2(saved_stdout, 1)
        if saved_stderr >= 0:
            os.dup2(saved_stderr, 2)
        for descriptor in (devnull, saved_stdout, saved_stderr):
            if descriptor >= 0:
                with contextlib.suppress(OSError):
                    os.close(descriptor)


def _run_pip(dependencies: list[dict[str, Any]]) -> int:
    arguments = ["pip", "install", "--no-input", "--no-user", "--"]
    arguments.extend(dependency["installSpec"] for dependency in dependencies)
    prior_arguments = sys.argv
    exit_code = EXIT_PIP_FAILED
    try:
        sys.argv = arguments
        with _silence_file_descriptors():
            try:
                runpy.run_module("pip", run_name="__main__", alter_sys=True)
            except SystemExit as error:
                exit_code = EXIT_SUCCESS if error.code is None or error.code == 0 else EXIT_PIP_FAILED
            except BaseException:
                exit_code = EXIT_PIP_FAILED
            else:
                exit_code = EXIT_SUCCESS
    finally:
        sys.argv = prior_arguments
    return exit_code


def _decode_integrity_frame(raw: bytes) -> str:
    if (
        not raw
        or len(raw) > MAX_FRAME_BYTES
        or raw.count(b"\n") != 1
        or not raw.endswith(b"\n")
        or raw.endswith(b"\r\n")
        or b"\x00" in raw
    ):
        _fail("integrity_check_failed")
    try:
        decoded = json.loads(
            raw[:-1].decode("utf-8"),
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=lambda _value: _fail("integrity_check_failed"),
        )
    except GuardError:
        _fail("integrity_check_failed")
    except (UnicodeDecodeError, json.JSONDecodeError):
        _fail("integrity_check_failed")
    if (
        not isinstance(decoded, dict)
        or set(decoded) != {"kind", "protocol", "state"}
        or decoded["kind"] != "integrity"
        or decoded["protocol"] != INTEGRITY_PROTOCOL
        or decoded["state"] not in {"clean", "inconsistent", "failed"}
    ):
        _fail("integrity_check_failed")
    return cast(str, decoded["state"])


def _bounded_process_output(process: subprocess.Popen[bytes]) -> tuple[bytes, bool]:
    stream = process.stdout
    if stream is None:
        return b"", True
    output = bytearray()
    failed = False

    def read() -> None:
        nonlocal failed
        try:
            while len(output) <= MAX_FRAME_BYTES:
                chunk = stream.read(min(8192, MAX_FRAME_BYTES + 1 - len(output)))
                if not chunk:
                    return
                output.extend(chunk)
            with contextlib.suppress(OSError):
                process.kill()
        except (OSError, ValueError):
            failed = True
            with contextlib.suppress(OSError):
                process.kill()

    reader = threading.Thread(target=read, name="openwrangler-integrity-output", daemon=True)
    reader.start()
    timed_out = False
    try:
        process.wait(timeout=INTEGRITY_CHECK_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        timed_out = True
        with contextlib.suppress(OSError):
            process.kill()
        with contextlib.suppress(subprocess.TimeoutExpired):
            process.wait(timeout=5)
    reader.join(timeout=5)
    with contextlib.suppress(OSError):
        stream.close()
    return bytes(output), timed_out or failed or reader.is_alive()


def _check_environment_integrity(*, inconsistent_code: str) -> None:
    try:
        process = subprocess.Popen(
            [sys.executable, "-I", str(INTEGRITY_HELPER)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, ValueError):
        _fail("integrity_check_failed")
    raw, failed = _bounded_process_output(process)
    if failed or process.returncode != 0:
        _fail("integrity_check_failed")
    state = _decode_integrity_frame(raw)
    if state == "inconsistent":
        _fail(inconsistent_code)
    if state != "clean":
        _fail("integrity_check_failed")


def _pep440_module() -> Any:
    global _PEP440_MODULE
    if _PEP440_MODULE is not None:
        return _PEP440_MODULE
    if __package__:
        try:
            from . import _pep440
        except ImportError:
            pass
        else:
            _PEP440_MODULE = _pep440
            return _PEP440_MODULE
    spec = importlib.util.spec_from_file_location("_openwrangler_pep440", PEP440_HELPER)
    if spec is None or spec.loader is None:
        raise ImportError(f"Could not load bundled PEP 440 helper at {PEP440_HELPER}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    _PEP440_MODULE = module
    return _PEP440_MODULE


def _pep440_specifier(value: str) -> Any:
    return _pep440_module().SpecifierSet(value)


def _pep440_requirement(value: str) -> Any:
    return _pep440_module().Requirement(value)


def _canonical_distribution_name(value: str) -> str:
    return cast(str, _pep440_module().canonicalize_name(value))


def _pep440_version(value: str) -> Any:
    return _pep440_module().Version(value)


def _dependency_version_supported(dependency: dict[str, Any], observed: str) -> bool:
    try:
        requirement = _pep440_requirement(dependency["installSpec"])
        parsed = _pep440_specifier(str(requirement.specifier))
        return bool(parsed.contains(_pep440_version(observed), prereleases=False))
    except Exception:
        return False


def _is_regular_non_symlink(path: str) -> bool:
    try:
        normalized = os.path.normpath(path)
        if os.path.normcase(normalized) != os.path.normcase(path):
            return False
        result = os.lstat(normalized)
        if not stat.S_ISREG(result.st_mode) or stat.S_ISLNK(result.st_mode) or _is_reparse_point(result):
            return False
        current = Path(normalized).parent
        while True:
            ancestor = os.lstat(current)
            if not stat.S_ISDIR(ancestor.st_mode) or stat.S_ISLNK(ancestor.st_mode) or _is_reparse_point(ancestor):
                return False
            parent = current.parent
            if parent == current:
                break
            current = parent
    except OSError:
        return False
    return True


def _distribution_owns_module(distribution: Any, module: Any) -> bool:
    try:
        files = distribution.files
        origin = getattr(module, "__file__", None)
        specification = getattr(module, "__spec__", None)
        specification_origin = getattr(specification, "origin", None)
        loader = getattr(specification, "loader", None)
        if (
            files is None
            or not isinstance(origin, str)
            or not isinstance(specification_origin, str)
            or loader is None
            or not os.path.isabs(origin)
            or "\x00" in origin
            or any(ord(character) < 0x20 for character in origin)
            or os.path.normcase(os.path.abspath(origin)) != os.path.normcase(os.path.abspath(specification_origin))
            or not _is_regular_non_symlink(origin)
        ):
            return False
        origin_basename = os.path.normcase(os.path.basename(origin))
        for index, item in enumerate(files):
            if index >= 100_000:
                return False
            try:
                candidate = os.fspath(distribution.locate_file(item))
            except (OSError, TypeError, ValueError):
                continue
            if (
                not isinstance(candidate, str)
                or not os.path.isabs(candidate)
                or os.path.normcase(os.path.basename(candidate)) != origin_basename
            ):
                continue
            if _is_regular_non_symlink(candidate) and os.path.samefile(candidate, origin):
                return True
    except Exception:
        return False
    return False


def _validate_dependency(dependency: dict[str, Any]) -> None:
    for field in ("exactVersion", "minimumVersion", "maximumVersionExclusive"):
        bound = dependency.get(field)
        if bound is not None:
            _bounded_string(bound, maximum=VERSION_FIELD_MAX_LENGTH, code="validation_failed")
    try:
        distribution = importlib.metadata.distribution(dependency["distribution"])
        module = importlib.import_module(dependency["importModule"])
        observed = distribution.version
    except Exception:
        _fail("validation_failed")
    _bounded_string(observed, maximum=VERSION_FIELD_MAX_LENGTH, code="validation_failed")
    if not _dependency_version_supported(dependency, observed):
        _fail("validation_failed")
    if not _distribution_owns_module(distribution, module):
        _fail("validation_failed")


def _validate_dependencies(dependencies: list[dict[str, Any]]) -> None:
    with _silence_file_descriptors():
        for dependency in dependencies:
            _validate_dependency(dependency)


def _run_probe(request: dict[str, Any]) -> int:
    environment = request["environment"]
    _revalidate_actual_environment(environment)
    supported = []
    with _silence_file_descriptors():
        for dependency in request["dependencies"]:
            try:
                _validate_dependency(dependency)
            except GuardError as error:
                if error.code != "validation_failed":
                    raise
                supported.append(False)
            else:
                supported.append(True)
    _revalidate_actual_environment(environment)
    _emit({"kind": "probe", "protocol": PROTOCOL, "supported": supported})
    return EXIT_SUCCESS


def _run_install(request: dict[str, Any]) -> int:
    environment = request["environment"]
    token = request["token"]
    journal, journal_identity = _open_or_create_journal(environment)
    with _JournalLock(journal, journal_identity, create=True) as lock:
        _revalidate_actual_environment(environment)
        receipt = lock.publish(token, environment, request["dependencies"])
        ready_sent = False
        package_write_may_have_started = False
        try:
            _revalidate_actual_environment(environment)
            _emit({"kind": "ready", "protocol": PROTOCOL, "token": token})
            ready_sent = True
            go = _read_frame()
            _require_input_end()
            if set(go) != {"protocol", "kind", "token"}:
                _fail("invalid_request")
            if go["protocol"] != PROTOCOL or go["kind"] != "go" or go["token"] != token:
                _fail("invalid_request")
            _revalidate_actual_environment(environment)
            lock.assert_exact(receipt, code="malformed_state")
            _revalidate_actual_environment(environment)
            _check_environment_integrity(inconsistent_code="environment_inconsistent")
            _revalidate_actual_environment(environment)
            package_write_may_have_started = True
            pip_exit = _run_pip(request["dependencies"])
            if pip_exit != EXIT_SUCCESS:
                return pip_exit
            _revalidate_actual_environment(environment)
            _check_environment_integrity(inconsistent_code="post_install_inconsistent")
            _revalidate_actual_environment(environment)
            return EXIT_SUCCESS
        except GuardError as error:
            if not package_write_may_have_started:
                with contextlib.suppress(GuardError):
                    lock.remove_exact(receipt, code="malformed_state")
            if ready_sent:
                return _EXIT_BY_CODE.get(error.code, EXIT_INTERNAL_ERROR)
            raise
        except (BrokenPipeError, OSError):
            if not package_write_may_have_started:
                try:
                    lock.remove_exact(receipt, code="malformed_state")
                except GuardError:
                    return EXIT_INTERNAL_ERROR
            if ready_sent:
                return EXIT_INTERNAL_ERROR
            raise GuardError("internal_error") from None


def _run_status(request: dict[str, Any]) -> int:
    environment = request["environment"]
    journal, journal_identity = _existing_journal(environment)
    if journal is None or journal_identity is None:
        _revalidate_actual_environment(environment)
        _emit({"kind": "status", "protocol": PROTOCOL, "state": "clean", "token": None})
        return EXIT_SUCCESS
    _prepare_status_lock(journal)
    with _JournalLock(journal, journal_identity, create=True, allow_read_only_existing=True) as lock:
        _revalidate_actual_environment(environment)
        markers = lock.scan(clean_temps=True)
        if not markers:
            _emit({"kind": "status", "protocol": PROTOCOL, "state": "clean", "token": None})
            return EXIT_SUCCESS
        marker, receipt = markers[0]
        if marker["environment"] != environment:
            _fail("environment_changed")
        _emit({"kind": "status", "protocol": PROTOCOL, "state": "dirty", "token": receipt.token})
        return EXIT_SUCCESS


def _run_validate(request: dict[str, Any]) -> int:
    environment = request["environment"]
    journal, journal_identity = _existing_journal(environment)
    if journal is None or journal_identity is None:
        _fail("stale_or_missing_marker")
    with _JournalLock(journal, journal_identity, create=False) as lock:
        _revalidate_actual_environment(environment)
        markers = lock.scan(clean_temps=True)
        if not markers:
            _fail("stale_or_missing_marker")
        marker, receipt = markers[0]
        if marker["environment"] != environment:
            _fail("environment_changed")
        expected_token = request["expectedToken"]
        if expected_token != receipt.token:
            _fail("stale_or_missing_marker")
        _validate_dependencies(marker["dependencies"])
        _revalidate_actual_environment(environment)
        _check_environment_integrity(inconsistent_code="post_install_inconsistent")
        _revalidate_actual_environment(environment)
        lock.remove_exact(receipt, code="malformed_state")
        _emit({"kind": "validated", "protocol": PROTOCOL, "token": receipt.token})
        return EXIT_SUCCESS


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] not in {"install", "status", "validate", "probe"}:
        with contextlib.suppress(BrokenPipeError, GuardError, OSError):
            _emit_error("invalid_request")
        return EXIT_INVALID_REQUEST
    mode = sys.argv[1]
    try:
        raw_request = _read_frame()
        if mode != "install":
            _require_input_end()
        request = _normalize_request(mode, raw_request)
        if mode == "install":
            return _run_install(request)
        if mode == "probe":
            return _run_probe(request)
        if mode == "status":
            return _run_status(request)
        return _run_validate(request)
    except GuardError as error:
        code = error.code if error.code in _EXIT_BY_CODE else "internal_error"
        with contextlib.suppress(BrokenPipeError, GuardError, OSError):
            _emit_error(code)
        return _EXIT_BY_CODE[code]
    except (BrokenPipeError, OSError):
        return EXIT_INTERNAL_ERROR
    except BaseException:
        with contextlib.suppress(BrokenPipeError, GuardError, OSError):
            _emit_error("internal_error")
        return EXIT_INTERNAL_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
