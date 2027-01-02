from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from openwrangler_runtime import dependency_guard

HELPER = Path(dependency_guard.__file__)


def _run_helper(mode: str, payload: dict[str, object]) -> tuple[int, dict[str, object]]:
    completed = subprocess.run(
        [sys.executable, "-I", str(HELPER), mode],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        check=False,
    )
    lines = [line.strip() for line in completed.stdout.splitlines() if line.strip()]
    assert lines, f"Expected JSON output; stderr={completed.stderr!r}"
    return completed.returncode, json.loads(lines[-1])


def test_probe_reports_installed_and_missing_dependencies() -> None:
    code, result = _run_helper(
        "probe",
        {
            "dependencies": [
                {
                    "importModule": "polars",
                    "distribution": "polars",
                    "installSpec": "polars>=1.0",
                    "minimumVersion": "1.0",
                },
                {
                    "importModule": "definitely_missing_pkg_xyz",
                    "distribution": "definitely-missing-pkg-xyz",
                    "installSpec": "definitely-missing-pkg-xyz>=1.0",
                    "minimumVersion": "1.0",
                },
            ]
        },
    )
    assert code == 0
    assert result == {"ok": True, "supported": [True, False]}


def test_probe_enforces_exact_minimum_maximum_and_excluded_versions(monkeypatch) -> None:
    monkeypatch.setattr(
        dependency_guard.importlib.metadata, "version", lambda dist: "1.44.0" if dist == "polars" else "2.0.0"
    )
    monkeypatch.setattr(dependency_guard.importlib.util, "find_spec", lambda mod: object())

    supported = dependency_guard._probe_dependencies(
        [
            {
                "importModule": "polars",
                "distribution": "polars",
                "minimumVersion": "1.35.2",
                "excludedVersions": ["1.44.0"],
            },
            {"importModule": "polars", "distribution": "polars", "exactVersion": "1.44.0"},
            {"importModule": "polars", "distribution": "polars", "exactVersion": "1.45.0"},
            {
                "importModule": "duckdb",
                "distribution": "duckdb",
                "minimumVersion": "1.5.4",
                "maximumVersionExclusive": "2.0.0",
            },
            {"importModule": "duckdb", "distribution": "duckdb", "minimumVersion": "1.5.4"},
        ]
    )
    assert supported == [False, True, False, False, True]


def test_probe_rejects_unimportable_module_even_with_distribution_metadata(monkeypatch) -> None:
    monkeypatch.setattr(dependency_guard.importlib.metadata, "version", lambda _dist: "2.0.0")
    monkeypatch.setattr(dependency_guard.importlib.util, "find_spec", lambda _mod: None)

    assert dependency_guard._probe_dependencies(
        [{"importModule": "broken_pkg", "distribution": "broken-pkg", "minimumVersion": "1.0"}]
    ) == [False]


def test_install_preserves_pip_stderr_diagnostics_on_failure(monkeypatch) -> None:
    def fake_run(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        assert "-m" in cmd and "pip" in cmd and "install" in cmd
        return subprocess.CompletedProcess(
            cmd, 1, stdout="", stderr="ERROR: No matching distribution found for bogus-pkg"
        )

    monkeypatch.setattr(dependency_guard.subprocess, "run", fake_run)
    result = dependency_guard._install_dependencies(
        [{"importModule": "bogus_pkg", "distribution": "bogus-pkg", "installSpec": "bogus-pkg==999.0"}]
    )
    assert result["ok"] is False
    assert result["code"] == "pip_failed"
    assert "No matching distribution found" in str(result["output"])


def test_install_succeeds_after_pip_and_pip_check(monkeypatch) -> None:
    calls: list[list[str]] = []

    def fake_run(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="ok\n", stderr="")

    monkeypatch.setattr(dependency_guard.subprocess, "run", fake_run)
    monkeypatch.setattr(dependency_guard, "_probe_dependencies", lambda deps: [True] * len(deps))

    result = dependency_guard._install_dependencies(
        [{"importModule": "polars", "distribution": "polars", "installSpec": "polars>=1.35.2"}]
    )
    assert result == {"ok": True}
    assert len(calls) == 2
    assert calls[0][-2:] == ["--", "polars>=1.35.2"]
    assert calls[1][-2:] == ["pip", "check"]


def test_install_reports_inconsistent_environment_when_pip_check_fails(monkeypatch) -> None:
    def fake_run(cmd: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
        if cmd[-1] == "check":
            return subprocess.CompletedProcess(cmd, 1, stdout="foo 1.0 requires bar>=2.0", stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(dependency_guard.subprocess, "run", fake_run)
    monkeypatch.setattr(dependency_guard, "_probe_dependencies", lambda deps: [True] * len(deps))

    result = dependency_guard._install_dependencies(
        [{"importModule": "polars", "distribution": "polars", "installSpec": "polars>=1.35.2"}]
    )
    assert result["ok"] is False
    assert result["code"] == "environment_inconsistent"
    assert "foo 1.0 requires bar>=2.0" in str(result["output"])


def test_invalid_mode_returns_nonzero_json_error() -> None:
    code, result = _run_helper("bogus", {"dependencies": []})
    assert code == 1
    assert result["ok"] is False
    assert result["code"] == "invalid_request"
