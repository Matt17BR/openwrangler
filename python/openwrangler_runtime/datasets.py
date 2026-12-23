from __future__ import annotations

import fnmatch
import os
import stat
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .progress import check_request_cancelled, report_progress

MAX_DATASET_GLOB_CHARACTERS = 1_024
MIN_DATASET_MEMORY_LIMIT_MB = 64
MAX_DATASET_MEMORY_LIMIT_MB = 65_536
DEFAULT_DATASET_MEMORY_LIMIT_MB = 2_048
DATASET_FORMATS = ("parquet", "csv", "tsv")
_DATASET_GLOB_EXTENSION = (".parquet", ".csv", ".tsv")


class DatasetError(ValueError):
    """Invalid dataset options or an unsafe/unreadable dataset selection."""


@dataclass(frozen=True, slots=True)
class DatasetOptions:
    glob: str
    format: str
    hive_partitioning: bool
    streaming: bool
    memory_limit_mb: int


@dataclass(frozen=True, slots=True)
class DatasetResolution:
    requested_base: str
    base_path: Path
    options: DatasetOptions
    relative_paths: tuple[str, ...]
    files: tuple[str, ...]
    signature: tuple[tuple[str, str, int, int, int, int, int], ...]

    @property
    def glob(self) -> str:
        return self.options.glob

    @property
    def format(self) -> str:
        return self.options.format

    @property
    def hive_partitioning(self) -> bool:
        return self.options.hive_partitioning

    @property
    def streaming(self) -> bool:
        return self.options.streaming

    @property
    def memory_limit_mb(self) -> int:
        return self.options.memory_limit_mb


def is_dataset_source(source: Mapping[str, Any]) -> bool:
    options = source.get("importOptions")
    return source.get("kind") == "file" and isinstance(options, Mapping) and "glob" in options


def dataset_glob_format(glob: Any) -> str:
    if not isinstance(glob, str) or not glob or len(glob) > MAX_DATASET_GLOB_CHARACTERS:
        raise DatasetError("source.importOptions.glob must be a bounded relative glob pattern.")
    if any(character in "\0\r\n\\" for character in glob) or any(
        0xD800 <= ord(character) <= 0xDFFF for character in glob
    ):
        raise DatasetError("source.importOptions.glob contains an unsupported character.")
    if glob.startswith("/") or (len(glob) >= 2 and glob[0].isalpha() and glob[1] == ":"):
        raise DatasetError("source.importOptions.glob must be relative to the dataset directory.")
    if glob.endswith("/"):
        raise DatasetError("source.importOptions.glob must identify files rather than a directory.")
    segments = glob.split("/")
    if any(segment in {"", ".", ".."} for segment in segments):
        raise DatasetError("source.importOptions.glob must contain only portable path segments.")
    lowered = glob.lower()
    for extension in _DATASET_GLOB_EXTENSION:
        if lowered.endswith(extension):
            return extension[1:]
    raise DatasetError("source.importOptions.glob must select .parquet, .csv, or .tsv files.")


def validate_dataset_glob(glob: Any) -> str:
    return dataset_glob_format(glob)


def resolve_dataset_options(options: Mapping[str, Any]) -> DatasetOptions:
    if "glob" not in options:
        raise DatasetError("Dataset import options require a glob pattern.")
    glob = options["glob"]
    format_name = validate_dataset_glob(glob)
    hive_partitioning = options.get("hivePartitioning", format_name == "parquet")
    if not isinstance(hive_partitioning, bool):
        raise DatasetError("source.importOptions.hivePartitioning must be a boolean.")
    if hive_partitioning and format_name != "parquet":
        raise DatasetError("Hive partitioning is supported for Parquet datasets only.")
    streaming = options.get("streaming", True)
    if not isinstance(streaming, bool):
        raise DatasetError("source.importOptions.streaming must be a boolean.")
    memory_limit_mb = options.get("memoryLimitMb", DEFAULT_DATASET_MEMORY_LIMIT_MB)
    if (
        not isinstance(memory_limit_mb, int)
        or isinstance(memory_limit_mb, bool)
        or not MIN_DATASET_MEMORY_LIMIT_MB <= memory_limit_mb <= MAX_DATASET_MEMORY_LIMIT_MB
    ):
        raise DatasetError(
            "source.importOptions.memoryLimitMb must be an integer between "
            f"{MIN_DATASET_MEMORY_LIMIT_MB} and {MAX_DATASET_MEMORY_LIMIT_MB}."
        )
    return DatasetOptions(
        glob=str(glob),
        format=format_name,
        hive_partitioning=hive_partitioning,
        streaming=streaming,
        memory_limit_mb=memory_limit_mb,
    )


def resolve_dataset(
    base_path: str | os.PathLike[str],
    options: Mapping[str, Any],
    *,
    emit_progress: bool = True,
) -> DatasetResolution:
    resolved_options = resolve_dataset_options(options)
    requested = Path(base_path).expanduser()
    requested_absolute = requested.absolute()
    try:
        base = requested_absolute.resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise DatasetError(f"The dataset directory is not available: {base_path}") from error
    if not base.is_dir():
        raise DatasetError(f"The dataset path is not a directory: {base_path}")

    segments = tuple(resolved_options.glob.split("/"))
    matches: dict[str, tuple[Path, Path]] = {}

    def progress(completed: int | None, total: int | None, message: str) -> None:
        if emit_progress:
            report_progress("discover", message, completed=completed, total=total)

    progress(0, None, f"Scanning {base.name} for {resolved_options.glob}")
    try:
        _match_segments(base, segments, 0, (), matches, emit_progress=emit_progress)
    except OSError as error:
        raise DatasetError(f"Could not scan the dataset directory {base_path}: {error}") from error
    if not matches:
        raise DatasetError(
            f"No files match {resolved_options.glob!r} under {base.name}. Check the dataset folder and glob pattern."
        )

    relative_paths: list[str] = []
    files: list[str] = []
    signature: list[tuple[str, str, int, int, int, int, int]] = []
    for relative, (matched_path, logical_path) in sorted(matches.items()):
        check_request_cancelled()
        try:
            resolved_file = matched_path.resolve(strict=True)
            details = resolved_file.stat()
        except (OSError, RuntimeError) as error:
            raise DatasetError(f"The dataset file is no longer readable: {logical_path}") from error
        if not stat.S_ISREG(details.st_mode):
            continue
        if not _is_within(resolved_file, base):
            raise DatasetError(
                f"Dataset file {logical_path} resolves outside the selected directory; "
                "remove or replace that symbolic link and reopen the dataset."
            )
        relative_paths.append(relative)
        files.append(str(resolved_file))
        signature.append(
            (
                relative,
                str(resolved_file),
                int(details.st_dev),
                int(details.st_ino),
                int(details.st_size),
                int(details.st_mtime_ns),
                int(details.st_ctime_ns),
            )
        )
    if not files:
        raise DatasetError(
            f"No regular files match {resolved_options.glob!r} under {base.name}. "
            "Check the dataset folder and glob pattern."
        )
    progress(len(files), len(files), f"Matched {len(files)} dataset files")
    return DatasetResolution(
        requested_base=str(requested_absolute),
        base_path=base,
        options=resolved_options,
        relative_paths=tuple(relative_paths),
        files=tuple(files),
        signature=tuple(signature),
    )


def _is_within(path: Path, base: Path) -> bool:
    try:
        path.relative_to(base)
    except ValueError:
        return False
    return True


def _match_segments(
    base: Path,
    segments: tuple[str, ...],
    index: int,
    prefix: tuple[str, ...],
    matches: dict[str, tuple[Path, Path]],
    *,
    emit_progress: bool,
) -> None:
    check_request_cancelled()
    directory = base.joinpath(*prefix)
    segment = segments[index]
    last = index == len(segments) - 1
    try:
        with os.scandir(directory) as iterator:
            entries = sorted(iterator, key=lambda entry: entry.name)
    except (FileNotFoundError, NotADirectoryError):
        return
    if last:
        for entry in entries:
            if entry.name.startswith(".") and not segment.startswith("."):
                continue
            if not fnmatch.fnmatchcase(entry.name, segment):
                continue
            if entry.is_symlink():
                try:
                    if not entry.is_file(follow_symlinks=True):
                        continue
                except OSError:
                    continue
            elif not entry.is_file(follow_symlinks=False):
                continue
            relative = "/".join((*prefix, entry.name))
            matches[relative] = (Path(entry.path), Path(relative))
            if emit_progress and len(matches) % 32 == 0:
                report_progress(
                    "discover",
                    f"Scanning {base.name}: {len(matches)} files matched",
                    completed=len(matches),
                )
        return
    if segment == "**":
        _match_segments(base, segments, index + 1, prefix, matches, emit_progress=emit_progress)
        for entry in entries:
            if entry.name.startswith("."):
                continue
            try:
                is_directory = entry.is_dir(follow_symlinks=False)
            except OSError:
                continue
            if is_directory:
                _match_segments(base, segments, index, (*prefix, entry.name), matches, emit_progress=emit_progress)
        return
    for entry in entries:
        if entry.name.startswith(".") and not segment.startswith("."):
            continue
        if not fnmatch.fnmatchcase(entry.name, segment):
            continue
        try:
            is_directory = entry.is_dir(follow_symlinks=False)
        except OSError:
            continue
        if is_directory:
            _match_segments(base, segments, index + 1, (*prefix, entry.name), matches, emit_progress=emit_progress)


def iter_dataset_files(resolution: DatasetResolution) -> Iterator[str]:
    yield from resolution.files


def hive_partition_names(relative_paths: Iterable[str]) -> tuple[str, ...]:
    names: list[str] = []
    for relative in relative_paths:
        for segment in relative.split("/")[:-1]:
            if "=" not in segment:
                continue
            key = segment.split("=", 1)[0]
            if key and key not in names:
                names.append(key)
    return tuple(names)


def hive_partition_values(relative_path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for segment in relative_path.split("/")[:-1]:
        if "=" not in segment:
            continue
        key, value = segment.split("=", 1)
        if key and key not in values:
            values[key] = value
    return values


def dataset_metadata(resolution: DatasetResolution) -> dict[str, Any]:
    return {
        "basePath": str(resolution.base_path),
        "glob": resolution.options.glob,
        "format": resolution.options.format,
        "files": len(resolution.files),
        "hivePartitioning": resolution.options.hive_partitioning,
        "streaming": resolution.options.streaming,
        "memoryLimitMb": resolution.options.memory_limit_mb,
    }
