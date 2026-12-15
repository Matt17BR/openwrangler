from __future__ import annotations

import importlib
import json
import sys
from pathlib import Path

import pytest

from openwrangler_runtime import dependency_guard

ROOT = Path(__file__).parents[2]


def exact_dependency(version: str = "2026.7.0") -> dict[str, object]:
    return {
        "importModule": "openwrangler_exact_probe",
        "distribution": "openwrangler-exact-probe",
        "installSpec": f"openwrangler-exact-probe=={version}",
        "exactVersion": version,
        "minimumVersion": None,
        "maximumVersionExclusive": None,
    }


def _install_owned_distribution(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    dependency: dict[str, object],
    version: str,
) -> Path:
    root = tmp_path / "owned-distribution"
    root.mkdir()
    module_name = str(dependency["importModule"])
    (root / f"{module_name}.py").write_text("VALUE = 1\n", encoding="utf-8")
    distribution_name = str(dependency["distribution"])
    metadata_name = distribution_name.replace("-", "_")
    metadata_root = root / f"{metadata_name}-0.dist-info"
    metadata_root.mkdir()
    metadata = metadata_root / "METADATA"
    _write_distribution_version(metadata, dependency, version)
    (metadata_root / "RECORD").write_text(f"{module_name}.py,,\n", encoding="utf-8")
    monkeypatch.syspath_prepend(str(root))
    importlib.invalidate_caches()
    return metadata


def _write_distribution_version(metadata: Path, dependency: dict[str, object], version: str) -> None:
    distribution_name = str(dependency["distribution"])
    metadata.write_text(
        f"Metadata-Version: 2.1\nName: {distribution_name}\nVersion: {version}\n",
        encoding="utf-8",
    )
    sys.modules.pop(str(dependency["importModule"]), None)
    importlib.invalidate_caches()


@pytest.fixture
def probe_environment(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, object]:
    root = tmp_path / "selected-environment"
    root.mkdir()
    executable = root / "python"
    executable.write_bytes(b"unexecuted fixture image")
    monkeypatch.setattr(sys, "executable", str(executable))
    monkeypatch.setattr(sys, "prefix", str(root))
    return dependency_guard._actual_environment()


@pytest.mark.parametrize("existing_journal", [False, True])
def test_probe_preserves_partial_result_order_without_touching_installation_state(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    probe_environment: dict[str, object],
    existing_journal: bool,
) -> None:
    dependency = exact_dependency()
    _install_owned_distribution(tmp_path, monkeypatch, dependency, "2026.7.0")
    journal = Path(str(probe_environment["packageRoot"])) / dependency_guard.JOURNAL_NAME
    retained = journal / "retained-state"
    if existing_journal:
        journal.mkdir()
        retained.write_bytes(b"unchanged recovery state")
    missing = {**dependency, "importModule": "ow_missing", "distribution": "ow-missing"}
    last = {**missing, "importModule": "ow_missing_last", "distribution": "ow-missing-last"}
    frames: list[dict[str, object]] = []
    monkeypatch.setattr(dependency_guard, "_emit", frames.append)
    monkeypatch.setattr(dependency_guard, "_run_pip", lambda *_args: pytest.fail("Discovery attempted installation"))
    request = dependency_guard._normalize_request(
        "probe",
        {
            "protocol": dependency_guard.PROTOCOL,
            "kind": "probe",
            "environment": probe_environment,
            "dependencies": [missing, dependency, last],
        },
    )
    assert dependency_guard._run_probe(request) == 0
    assert frames == [{"protocol": dependency_guard.PROTOCOL, "kind": "probe", "supported": [False, True, False]}]
    assert journal.exists() is existing_journal
    if existing_journal:
        assert list(journal.iterdir()) == [retained]
        assert retained.read_bytes() == b"unchanged recovery state"


@pytest.mark.parametrize("replacement_time", ["before", "during-import"])
def test_probe_refuses_a_changed_environment_before_publishing_availability(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    probe_environment: dict[str, object],
    replacement_time: str,
) -> None:
    dependency = exact_dependency()
    metadata = _install_owned_distribution(tmp_path, monkeypatch, dependency, "2026.7.0")
    executable = Path(str(probe_environment["executable"]))
    module = metadata.parent.parent / f"{dependency['importModule']}.py"
    if replacement_time == "before":
        executable.write_bytes(b"changed fixture image")
    else:
        module.write_text(
            f"from pathlib import Path\nPath({str(executable)!r}).write_bytes(b'changed fixture image')\n",
            encoding="utf-8",
        )
    frames: list[dict[str, object]] = []
    monkeypatch.setattr(dependency_guard, "_emit", frames.append)
    with pytest.raises(dependency_guard.GuardError, match="environment_changed"):
        request = dependency_guard._normalize_request(
            "probe",
            {
                "protocol": dependency_guard.PROTOCOL,
                "kind": "probe",
                "environment": probe_environment,
                "dependencies": [dependency],
            },
        )
        dependency_guard._run_probe(request)
    assert executable.read_bytes() == b"changed fixture image"
    assert frames == []
    assert not (Path(str(probe_environment["packageRoot"])) / dependency_guard.JOURNAL_NAME).exists()


def test_exact_dependency_normalization_requires_matching_install_and_probe_versions() -> None:
    dependency = exact_dependency()
    assert dependency_guard._normalize_dependency(dependency, code="invalid_request") == dependency

    for invalid in (
        {**dependency, "exactVersion": None},
        {**dependency, "exactVersion": "2026.6.0"},
        {**dependency, "minimumVersion": "2026.7.0"},
        {**dependency, "maximumVersionExclusive": "2026.8.0"},
        {
            **dependency,
            "installSpec": "openwrangler-exact-probe>=2026.2.0,==2026.7.0",
            "exactVersion": None,
            "minimumVersion": "2026.2.0",
        },
    ):
        with pytest.raises(dependency_guard.GuardError, match="invalid_request"):
            dependency_guard._normalize_dependency(invalid, code="invalid_request")


@pytest.mark.parametrize("hard_linked", [False, True], ids=["copy", "hardlink"])
def test_exact_dependency_validation_uses_pep440_equality(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    hard_linked: bool,
) -> None:
    dependency = exact_dependency()
    metadata = _install_owned_distribution(tmp_path, monkeypatch, dependency, "2026.7.0")
    if hard_linked:
        module_path = metadata.parent.parent / f"{dependency['importModule']}.py"
        (tmp_path / "cached-module.py").hardlink_to(module_path)
        assert module_path.stat().st_nlink == 2
    for observed in ("2026.7", "2026.7.0", "2026.7.0+local"):
        _write_distribution_version(metadata, dependency, observed)
        dependency_guard._validate_dependencies([dependency])

    for observed in ("2026.7.0rc1", "2026.7.0.post1", "2026.8.0", "invalid"):
        _write_distribution_version(metadata, dependency, observed)
        with pytest.raises(dependency_guard.GuardError, match="validation_failed"):
            dependency_guard._validate_dependencies([dependency])

    missing = {**dependency, "distribution": "openwrangler-missing-exact-probe"}
    with pytest.raises(dependency_guard.GuardError, match="validation_failed"):
        dependency_guard._validate_dependencies([missing])


def test_dependency_validation_matches_pep440_contract(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    contract = json.loads((ROOT / "fixtures" / "dependency-version-contract.json").read_text(encoding="utf-8"))
    dependency = contract["dependency"]
    assert contract["maximumVersionLength"] == dependency_guard.VERSION_FIELD_MAX_LENGTH
    metadata = _install_owned_distribution(tmp_path, monkeypatch, dependency, "1.5.4")

    for case in contract["cases"]:
        _write_distribution_version(metadata, dependency, case["version"])
        if case["supported"]:
            dependency_guard._validate_dependencies([dependency])
        else:
            with pytest.raises(dependency_guard.GuardError, match="validation_failed"):
                dependency_guard._validate_dependencies([dependency])


def test_dependency_validation_uses_bundled_pep440_without_pip_or_packaging(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    contract = json.loads((ROOT / "fixtures" / "dependency-version-contract.json").read_text(encoding="utf-8"))
    dependency = contract["dependency"]
    _install_owned_distribution(tmp_path, monkeypatch, dependency, "1.5.4")
    monkeypatch.setitem(sys.modules, "pip", None)
    monkeypatch.setitem(sys.modules, "packaging", None)
    dependency_guard._validate_dependencies([dependency])
    assert dependency_guard._pep440_version("1.5.4").__class__.__module__.endswith("_pep440")


def test_dependency_validation_fails_closed_without_pep440_authority(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    probe_environment: dict[str, object],
) -> None:
    dependency = json.loads((ROOT / "fixtures" / "dependency-version-contract.json").read_text(encoding="utf-8"))[
        "dependency"
    ]
    _install_owned_distribution(tmp_path, monkeypatch, dependency, "1.5.4")
    monkeypatch.setattr(dependency_guard, "_pep440_specifier", lambda _specifier: (_ for _ in ()).throw(ImportError()))
    with pytest.raises(dependency_guard.GuardError, match="validation_failed"):
        dependency_guard._validate_dependencies([dependency])
    frames: list[dict[str, object]] = []
    monkeypatch.setattr(dependency_guard, "_emit", frames.append)
    request = dependency_guard._normalize_request(
        "probe",
        {
            "protocol": dependency_guard.PROTOCOL,
            "kind": "probe",
            "environment": probe_environment,
            "dependencies": [dependency],
        },
    )
    assert dependency_guard._run_probe(request) == 0
    assert frames == [{"protocol": dependency_guard.PROTOCOL, "kind": "probe", "supported": [False]}]
    assert not (Path(str(probe_environment["packageRoot"])) / dependency_guard.JOURNAL_NAME).exists()
