from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import cast

import pytest

from openwrangler_runtime.error_causality import add_exception_note
from openwrangler_runtime.export_target import (
    ExportTarget,
    ExportTargetError,
    ExportWriterPath,
    _add_cleanup_note,
    _regular_file_identity,
)


def exception_notes(error: BaseException) -> list[str]:
    notes = getattr(error, "__notes__", None)
    assert isinstance(notes, list)
    assert all(isinstance(note, str) for note in notes)
    return cast(list[str], notes)


def test_add_cleanup_note_bounds_message_and_preserves_prior_notes() -> None:
    export_error = ExportTargetError("Export target changed")
    add_exception_note(export_error, "prior cleanup evidence")
    _add_cleanup_note(export_error, OSError("writer cleanup failed"), "Export writer cleanup")
    _add_cleanup_note(export_error, OSError("x" * 700), "Export pin cleanup")
    notes = exception_notes(export_error)
    assert notes == [
        "prior cleanup evidence",
        "Export writer cleanup also failed: OSError: writer cleanup failed",
        "Export pin cleanup also failed: OSError: " + "x" * 471,
    ]
    assert len(notes[-1]) == 512


def test_node_reserved_identity_authorizes_only_the_matching_pinned_writer(tmp_path: Path) -> None:
    node = shutil.which("node")
    assert node is not None
    path = tmp_path / "host-reserved.csv"
    result = subprocess.run(
        [
            node,
            "-e",
            "const fs = require('node:fs');"
            "const fd = fs.openSync(process.argv[1], 'wx', 0o600);"
            "let receipt;"
            "try {"
            "  fs.writeFileSync(fd, 'host-reserved stale bytes');"
            "  fs.fsyncSync(fd);"
            "  const stat = fs.fstatSync(fd, {bigint:true});"
            "  receipt = {device:stat.dev.toString(), inode:stat.ino.toString()};"
            "} finally { fs.closeSync(fd); }"
            "process.stdout.write(JSON.stringify(receipt));",
            str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    receipt = json.loads(result.stdout)
    identity = (int(receipt["device"]), int(receipt["inode"]))
    assert _regular_file_identity(path) == identity
    with pytest.raises(ExportTargetError, match="temporary export file changed"):
        ExportTarget.from_request(str(path), {**receipt, "inode": str(identity[1] + 1)})
    assert path.read_bytes() == b"host-reserved stale bytes"

    target = ExportTarget.from_request(str(path), receipt)
    with target.pinned_writer_path() as writer_path, writer_path.open_binary_writer() as writer:
        writer.write(b"native-stream")

    assert path.read_bytes() == b"native-stream"
    assert _regular_file_identity(path) == identity


def test_windows_64bit_volume_serial_matches_node_32bit_device(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import os

    path = tmp_path / "host-reserved.csv"
    path.touch()
    full_serial = (0x7E728B42 << 32) | 0x70921A9D
    low_serial = full_serial & 0xFFFFFFFF
    fake_stat = type("FakeStat", (), {"st_dev": full_serial, "st_ino": 281474978149682})()
    real_fstat = os.fstat
    real_close = os.close
    monkeypatch.setattr("openwrangler_runtime.export_target.sys.platform", "win32")
    monkeypatch.setattr("openwrangler_runtime.export_target._open_regular_file", lambda _path: 999999)
    monkeypatch.setattr(
        "openwrangler_runtime.export_target.os.fstat",
        lambda fd: fake_stat if fd == 999999 else real_fstat(fd),
    )
    monkeypatch.setattr(
        "openwrangler_runtime.export_target.os.close",
        lambda fd: None if fd == 999999 else real_close(fd),
    )

    assert _regular_file_identity(path) == (low_serial, 281474978149682)
    target = ExportTarget.from_request(str(path), {"device": str(low_serial), "inode": "281474978149682"})
    assert (target.device, target.inode) == (low_serial, 281474978149682)


def test_export_target_rejects_relative_and_invalid_identity(tmp_path: Path) -> None:
    with pytest.raises(ExportTargetError, match="absolute"):
        ExportTarget.from_request("relative.csv", {"device": "1", "inode": "2"})

    path = tmp_path / "host-reserved.csv"
    path.touch()
    with pytest.raises(ExportTargetError, match="target identity"):
        ExportTarget.from_request(str(path), None)
    with pytest.raises(ExportTargetError, match="usable"):
        ExportTarget.from_request(str(path), {"device": "0", "inode": "0"})
    with pytest.raises(ExportTargetError, match="invalid"):
        ExportTarget.from_request(str(path), {"device": "01", "inode": "1"})


def test_binary_writer_truncates_and_keeps_the_reserved_identity(tmp_path: Path) -> None:
    path = tmp_path / "host-reserved.parquet"
    path.write_bytes(b"stale")
    identity = _regular_file_identity(path)
    writer_path = ExportWriterPath(path, *identity)

    with writer_path.open_binary_writer() as writer:
        writer.write(b"native-stream")

    assert path.read_bytes() == b"native-stream"
    assert _regular_file_identity(path) == identity


class FailedCloseWriter:
    def flush(self) -> None:
        return

    def close(self) -> None:
        raise OSError("writer cleanup failed")


def install_failed_close_writer(monkeypatch: pytest.MonkeyPatch) -> FailedCloseWriter:
    writer = FailedCloseWriter()
    monkeypatch.setattr("openwrangler_runtime.export_target._open_regular_file", lambda _path: 73)
    monkeypatch.setattr("openwrangler_runtime.export_target._descriptor_identity", lambda _descriptor: (5, 7))
    monkeypatch.setattr("openwrangler_runtime.export_target.os.ftruncate", lambda _descriptor, _size: None)
    monkeypatch.setattr("openwrangler_runtime.export_target.os.fdopen", lambda *_args, **_kwargs: writer)
    return writer


@pytest.mark.parametrize("close_fails", [False, True])
def test_binary_writer_rejects_identity_mismatch_before_truncate_or_fdopen(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    close_fails: bool,
) -> None:
    descriptor_closes: list[int] = []
    monkeypatch.setattr("openwrangler_runtime.export_target._open_regular_file", lambda _path: 73)
    monkeypatch.setattr("openwrangler_runtime.export_target._descriptor_identity", lambda _descriptor: (5, 8))
    monkeypatch.setattr(
        "openwrangler_runtime.export_target.os.ftruncate",
        lambda *_args: pytest.fail("identity must be checked before truncation"),
    )
    monkeypatch.setattr(
        "openwrangler_runtime.export_target.os.fdopen",
        lambda *_args, **_kwargs: pytest.fail("identity must be checked before fdopen"),
    )

    def close_descriptor(descriptor: int) -> None:
        descriptor_closes.append(descriptor)
        if close_fails:
            raise OSError("descriptor cleanup failed")

    monkeypatch.setattr("openwrangler_runtime.export_target.os.close", close_descriptor)
    writer_path = ExportWriterPath(tmp_path / "host-reserved.csv", 5, 7)

    with (
        pytest.raises(ExportTargetError, match="temporary export file changed") as raised,
        writer_path.open_binary_writer(),
    ):
        pytest.fail("an identity-mismatched writer must not be yielded")

    assert descriptor_closes == [73]
    if close_fails:
        assert isinstance(raised.value.__cause__, OSError)
        assert str(raised.value.__cause__) == "descriptor cleanup failed"


def test_binary_writer_cleanup_failure_surfaces_after_success(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    install_failed_close_writer(monkeypatch)
    writer_path = ExportWriterPath(tmp_path / "host-reserved.csv", 5, 7)

    with pytest.raises(OSError, match="writer cleanup failed"), writer_path.open_binary_writer():
        pass


def test_binary_writer_failure_remains_primary_when_cleanup_also_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    install_failed_close_writer(monkeypatch)
    writer_path = ExportWriterPath(tmp_path / "host-reserved.csv", 5, 7)

    with pytest.raises(RuntimeError, match="engine failed") as raised, writer_path.open_binary_writer():
        raise RuntimeError("engine failed")

    assert isinstance(raised.value.__cause__, OSError)
    assert str(raised.value.__cause__) == "writer cleanup failed"


def test_writer_target_detects_replacement_after_native_write(tmp_path: Path) -> None:
    target_path = tmp_path / "host-reserved.csv"
    target_path.touch()
    identity = _regular_file_identity(target_path)
    target = ExportTarget(target_path, *identity)
    displaced = tmp_path / "displaced.csv"

    with (
        pytest.raises(ExportTargetError, match="temporary export file changed"),
        target.pinned_writer_path() as writer_path,
    ):
        Path(writer_path).rename(displaced)
        Path(writer_path).write_bytes(b"foreign replacement")
        displaced.write_bytes(b"cleaned export")

    assert target.path.read_bytes() == b"foreign replacement"
    assert displaced.read_bytes() == b"cleaned export"


def test_writer_target_rejects_hardlink_added_before_sync(tmp_path: Path) -> None:
    target_path = tmp_path / "host-reserved.csv"
    target_path.touch()
    identity = _regular_file_identity(target_path)
    target = ExportTarget(target_path, *identity)
    alias = tmp_path / "target-alias.csv"

    with (
        pytest.raises(ExportTargetError, match="temporary export file changed|singly linked"),
        target.pinned_writer_path() as writer_path,
    ):
        alias.hardlink_to(Path(writer_path))

    assert alias.samefile(target_path)


def test_windows_sync_and_verify_detects_identity_change(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target_path = tmp_path / "host-reserved.csv"
    target_path.write_bytes(b"reserved")
    identity = _regular_file_identity(target_path)
    target = ExportTarget(target_path, *identity)
    displaced = tmp_path / "displaced.csv"
    monkeypatch.setattr(sys, "platform", "win32")

    with (
        pytest.raises(ExportTargetError, match="temporary export file changed"),
        target.pinned_writer_path() as writer_path,
    ):
        Path(writer_path).rename(displaced)
        Path(writer_path).write_bytes(b"foreign replacement")

    assert target_path.read_bytes() == b"foreign replacement"
    assert displaced.read_bytes() == b"reserved"


def test_windows_sync_and_verify_allows_in_place_update(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    target_path = tmp_path / "host-reserved.csv"
    target_path.write_bytes(b"reserved")
    identity = _regular_file_identity(target_path)
    target = ExportTarget(target_path, *identity)
    monkeypatch.setattr(sys, "platform", "win32")

    with target.pinned_writer_path() as writer_path:
        Path(writer_path).write_bytes(b"updated")

    assert target_path.read_bytes() == b"updated"
