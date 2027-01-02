"""Lightweight Python dependency probe and pip installer helper.

Runs standalone via ``python -I dependency_guard.py (probe|install)`` using only
the Python standard library and the sibling ``_pep440.py`` module.
"""

from __future__ import annotations

import contextlib
import hashlib
import importlib.metadata
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any

PEP440_HELPER = Path(__file__).with_name("_pep440.py")
MAX_OUTPUT_CHARS = 8_192
VERSION_FIELD_MAX_LENGTH = 64
_PEP440_MODULE: Any = None


def _pep440() -> Any:
    global _PEP440_MODULE
    if _PEP440_MODULE is None:
        spec = importlib.util.spec_from_file_location("openwrangler_runtime._pep440", PEP440_HELPER)
        if spec is None or spec.loader is None:
            raise RuntimeError("Missing bundled _pep440 helper.")
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        _PEP440_MODULE = module
    return _PEP440_MODULE


def _dependency_version_supported(dependency: dict[str, Any], installed_raw: str) -> bool:
    if not installed_raw or len(installed_raw) > VERSION_FIELD_MAX_LENGTH:
        return False
    pep440 = _pep440()
    try:
        installed = pep440.Version(installed_raw)
    except pep440.InvalidVersion:
        return False

    exact_version = dependency.get("exactVersion")
    minimum_version = dependency.get("minimumVersion")
    maximum_exclusive = dependency.get("maximumVersionExclusive")
    excluded_versions = dependency.get("excludedVersions") or []
    install_spec = dependency.get("installSpec")

    clauses: list[str] = []
    if exact_version is not None:
        clauses.append(f"=={exact_version}")
    if minimum_version is not None:
        clauses.append(f">={minimum_version}")
    if maximum_exclusive is not None:
        clauses.append(f"<{maximum_exclusive}")
    for excluded in excluded_versions:
        clauses.append(f"!={excluded}")

    try:
        specifiers: list[Any] = []
        if isinstance(install_spec, str) and install_spec.strip():
            specifiers.extend(pep440.Requirement(install_spec).specifier)
        if clauses:
            specifiers.extend(pep440.SpecifierSet(",".join(clauses)))
        allow_pre = any(
            spec.operator in {"==", ">=", "<=", "~="} and spec._parsed is not None and spec._parsed.is_prerelease
            for spec in specifiers
        )
        if installed.is_prerelease and not allow_pre:
            return False
        return all(spec.contains(installed, prereleases=True) for spec in specifiers)
    except (pep440.InvalidVersion, pep440.InvalidSpecifier, pep440.InvalidRequirement):
        return False


def _is_dependency_supported(dependency: dict[str, Any]) -> bool:
    import_module = dependency.get("importModule")
    distribution = dependency.get("distribution")
    if not isinstance(import_module, str) or not import_module or not isinstance(distribution, str) or not distribution:
        return False
    try:
        installed_raw = importlib.metadata.version(distribution)
    except Exception:
        return False
    if not isinstance(installed_raw, str) or not _dependency_version_supported(dependency, installed_raw):
        return False

    try:
        return importlib.util.find_spec(import_module) is not None
    except Exception:
        return False


def _probe_dependencies(dependencies: list[dict[str, Any]]) -> list[bool]:
    importlib.invalidate_caches()
    return [_is_dependency_supported(dep) for dep in dependencies]


@contextlib.contextmanager
def _prefix_lock() -> Iterator[None]:
    prefix_key = os.path.realpath(sys.prefix)
    if os.name == "nt":
        prefix_key = os.path.normcase(prefix_key)
    digest = hashlib.sha256(prefix_key.encode("utf-8")).hexdigest()[:16]
    lock_path = Path(tempfile.gettempdir()) / f"openwrangler-pip-{digest}.lock"
    with lock_path.open("a+b") as handle:
        if os.name == "nt":
            import msvcrt

            handle.seek(0)
            if handle.tell() == 0 and lock_path.stat().st_size == 0:
                handle.write(b"\0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                import msvcrt

                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _bounded_output(stdout: str, stderr: str) -> str:
    combined = "\n".join(part.strip() for part in (stderr, stdout) if part and part.strip())
    if len(combined) > MAX_OUTPUT_CHARS:
        return combined[-MAX_OUTPUT_CHARS:]
    return combined


def _install_dependencies(dependencies: list[dict[str, Any]]) -> dict[str, Any]:
    specs = [
        str(dep["installSpec"])
        for dep in dependencies
        if isinstance(dep.get("installSpec"), str) and dep["installSpec"]
    ]
    if not specs:
        return {"ok": False, "code": "invalid_request", "message": "No install specifications were provided."}

    with _prefix_lock():
        completed = subprocess.run(
            [sys.executable, "-I", "-m", "pip", "install", "--no-input", "--no-user", "--", *specs],
            capture_output=True,
            text=True,
            check=False,
        )
        if completed.returncode != 0:
            return {
                "ok": False,
                "code": "pip_failed",
                "message": f"pip install exited with code {completed.returncode}.",
                "output": _bounded_output(completed.stdout, completed.stderr),
            }

        supported = _probe_dependencies(dependencies)
        if not all(supported):
            missing = [
                str(dep.get("installSpec") or dep.get("distribution") or "package")
                for dep, ok in zip(dependencies, supported, strict=True)
                if not ok
            ]
            return {
                "ok": False,
                "code": "validation_failed",
                "message": f"Packages remained missing or incompatible after install: {', '.join(missing)}.",
            }

        pip_check = subprocess.run(
            [sys.executable, "-I", "-m", "pip", "check"],
            capture_output=True,
            text=True,
            check=False,
        )
        if pip_check.returncode != 0:
            return {
                "ok": False,
                "code": "environment_inconsistent",
                "message": "pip check reported incompatible packages after installation.",
                "output": _bounded_output(pip_check.stdout, pip_check.stderr),
            }
    return {"ok": True}


def _emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1 or args[0] not in {"probe", "install"}:
        _emit({"ok": False, "code": "invalid_request", "message": "Expected mode: probe or install."})
        return 1
    mode = args[0]
    try:
        request = json.loads(sys.stdin.read())
    except Exception as error:
        _emit({"ok": False, "code": "invalid_request", "message": f"Malformed JSON request: {error}"})
        return 1
    if not isinstance(request, dict) or not isinstance(request.get("dependencies"), list):
        _emit({"ok": False, "code": "invalid_request", "message": "Request must include a dependencies list."})
        return 1
    dependencies = request["dependencies"]

    if mode == "probe":
        _emit({"ok": True, "supported": _probe_dependencies(dependencies)})
        return 0

    result = _install_dependencies(dependencies)
    _emit(result)
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
