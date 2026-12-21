# pyright: strict

from __future__ import annotations

import os
import stat
import sys
from collections.abc import Generator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

from .error_causality import add_exception_note


class ExportTargetError(RuntimeError):
    """Raised when the host-owned unpublished export target is not intact."""


@dataclass(frozen=True, slots=True)
class ExportWriterPath(os.PathLike[str]):
    path: Path
    device: int
    inode: int

    def __fspath__(self) -> str:
        return str(self.path)

    def __str__(self) -> str:
        return str(self.path)

    @contextmanager
    def open_binary_writer(self) -> Generator[BinaryIO, None, None]:
        descriptor = _open_regular_file(self.path)
        try:
            if _descriptor_identity(descriptor) != (self.device, self.inode):
                raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.")
            os.ftruncate(descriptor, 0)
            writer = os.fdopen(descriptor, "wb", closefd=True)
        except BaseException as error:
            try:
                os.close(descriptor)
            except BaseException as close_error:
                _raise_with_cleanup(error, close_error, "Export descriptor cleanup")
            raise
        try:
            yield writer
            writer.flush()
        except BaseException as error:
            try:
                writer.close()
            except BaseException as close_error:
                _raise_with_cleanup(error, close_error, "Export writer cleanup")
            raise
        else:
            writer.close()


@dataclass(frozen=True, slots=True)
class ExportTarget:
    path: Path
    device: int
    inode: int

    @classmethod
    def from_request(cls, path: str, identity: Mapping[str, object] | None) -> ExportTarget:
        target = Path(path)
        if not target.is_absolute():
            raise ExportTargetError("Python data export requires an absolute host-owned target path.")
        if not isinstance(identity, Mapping) or set(identity) != {"device", "inode"}:
            raise ExportTargetError("Python data export requires the host-owned target identity.")
        device = _identity_component(identity["device"], "device")
        inode = _identity_component(identity["inode"], "inode")
        if device == 0 and inode == 0:
            raise ExportTargetError("Python data export requires a usable host-owned target identity.")
        if sys.platform == "win32":
            # Python 3.14 reports 64-bit NTFS VolumeSerialNumber in st_dev while Node.js libuv
            # reports the matching 32-bit dwVolumeSerialNumber (the low 32 bits).
            device &= 0xFFFFFFFF
        result = cls(target, device, inode)
        result.assert_unchanged()
        return result

    def assert_unchanged(self) -> None:
        try:
            identity = _regular_file_identity(self.path)
        except (OSError, ValueError) as error:
            raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.") from error
        if identity != (self.device, self.inode):
            raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.")

    @contextmanager
    def pinned_writer_path(self) -> Generator[ExportWriterPath, None, None]:
        writer_path = ExportWriterPath(self.path, self.device, self.inode)
        if sys.platform == "win32":
            # Avoid holding a concurrent Win32 handle while native writers (such as DuckDB)
            # open the reserved temporary file directly; verify identity before and after.
            self.assert_unchanged()
            yield writer_path
            self._sync_and_verify()
            return

        descriptor = _open_regular_file(self.path)
        try:
            if _descriptor_identity(descriptor) != (self.device, self.inode):
                raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.")
            self.assert_unchanged()
            yield writer_path
            if _descriptor_identity(descriptor) != (self.device, self.inode):
                raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.")
            self.assert_unchanged()
            os.fsync(descriptor)
            self.assert_unchanged()
        except BaseException as error:
            try:
                os.close(descriptor)
            except BaseException as close_error:
                _raise_with_cleanup(error, close_error, "Pinned export descriptor cleanup")
            raise
        else:
            os.close(descriptor)

    def _sync_and_verify(self) -> None:
        try:
            descriptor = _open_regular_file(self.path)
        except (OSError, ValueError) as error:
            raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.") from error
        try:
            if _descriptor_identity(descriptor) != (self.device, self.inode):
                raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.")
            os.fsync(descriptor)
            if _descriptor_identity(descriptor) != (self.device, self.inode):
                raise ExportTargetError("Open Wrangler's host-owned temporary export file changed unexpectedly.")
        except BaseException as error:
            try:
                os.close(descriptor)
            except BaseException as close_error:
                _raise_with_cleanup(error, close_error, "Export sync descriptor cleanup")
            raise
        else:
            os.close(descriptor)
        self.assert_unchanged()


def _identity_component(value: object, label: str) -> int:
    if not isinstance(value, str) or not value or len(value) > 39:
        raise ExportTargetError(f"The host-owned export target {label} is invalid.")
    if value != "0" and (value[0] == "0" or not value.isascii() or not value.isdecimal()):
        raise ExportTargetError(f"The host-owned export target {label} is invalid.")
    result = int(value, 10)
    if result < 0 or result > (1 << 128) - 1:
        raise ExportTargetError(f"The host-owned export target {label} is invalid.")
    return result


def _open_regular_file(path: Path) -> int:
    details = path.lstat()
    if not stat.S_ISREG(details.st_mode) or stat.S_ISLNK(details.st_mode) or details.st_nlink != 1:
        raise ExportTargetError("Python data export accepts only the host's singly linked regular temporary file.")
    flags = os.O_RDWR | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOINHERIT", 0)
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    descriptor = os.open(path, flags)
    try:
        descriptor_details = os.fstat(descriptor)
        if not stat.S_ISREG(descriptor_details.st_mode) or descriptor_details.st_nlink != 1:
            raise ExportTargetError("Python data export accepts only the host's singly linked regular temporary file.")
        return descriptor
    except BaseException as error:
        try:
            os.close(descriptor)
        except BaseException as close_error:
            _raise_with_cleanup(error, close_error, "Export descriptor cleanup")
        raise


def _raise_with_cleanup(error: BaseException, cleanup_error: BaseException, label: str) -> None:
    if error.__cause__ is None:
        raise error from cleanup_error
    _add_cleanup_note(error, cleanup_error, label)
    raise error


def _add_cleanup_note(error: BaseException, cleanup_error: BaseException, label: str) -> None:
    detail = f"{type(cleanup_error).__name__}: {cleanup_error}"[:512]
    add_exception_note(error, f"{label} also failed: {detail}")


def _regular_file_identity(path: Path) -> tuple[int, int]:
    descriptor = _open_regular_file(path)
    try:
        return _descriptor_identity(descriptor)
    finally:
        os.close(descriptor)


def _descriptor_identity(descriptor: int) -> tuple[int, int]:
    details = os.fstat(descriptor)
    device = int(details.st_dev)
    if sys.platform == "win32":
        device &= 0xFFFFFFFF
    return device, int(details.st_ino)
