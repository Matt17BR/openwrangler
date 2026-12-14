from __future__ import annotations

import pytest
from pip._vendor.packaging.requirements import InvalidRequirement as RefInvalidRequirement
from pip._vendor.packaging.requirements import Requirement as RefRequirement
from pip._vendor.packaging.specifiers import InvalidSpecifier as RefInvalidSpecifier
from pip._vendor.packaging.specifiers import SpecifierSet as RefSpecifierSet
from pip._vendor.packaging.utils import canonicalize_name as ref_canonicalize_name
from pip._vendor.packaging.version import InvalidVersion as RefInvalidVersion
from pip._vendor.packaging.version import Version as RefVersion

from openwrangler_runtime._pep440 import (
    InvalidRequirement,
    InvalidSpecifier,
    InvalidVersion,
    Requirement,
    SpecifierSet,
    Version,
    canonicalize_name,
)

VERSIONS = [
    "0.1",
    "0.1.0",
    "1.0.dev0",
    "1.0.dev1",
    "1.0a0",
    "1.0alpha1",
    "1.0.a1.dev0",
    "1.0a1.post1",
    "1.0b1",
    "1.0beta2",
    "1.0c1",
    "1.0pre1",
    "1.0rc1",
    "1.0",
    "1.0.0",
    "1.0+abc",
    "1.0+abc.1",
    "1.0+1",
    "1.0+01.a",
    "1.0-1",
    "1.0.post0",
    "1.0.post1.dev0",
    "1.0.post1",
    "1.0.post1+vendor.1",
    "1.5",
    "1.5.4.dev1",
    "1.5.4rc1",
    "1.5.4",
    "1.5.4+vendor.1",
    "1.5.4.post1",
    "1.5.5rc1",
    "1.5.5",
    "1.5.5+vendor.1",
    "1.5.6",
    "1.6.dev0",
    "1.6rc1",
    "1.6",
    "1!1.0",
    "1!1.5.4",
    "v2.0.0",
    "2026.7",
    "2026.7.0",
]

INVALID_VERSIONS = [
    "",
    "not-a-version",
    "1.0.0.invalid",
    "1.0+bad!",
    "1.0.0zz1",
    "1..0",
    "1.0++a",
]

SPECIFIERS = [
    "",
    "==1.5.4",
    "==1.5.4.0",
    "==1.5.*",
    "!=1.5.5",
    "!=1.5.*",
    ">=1.5.4,!=1.5.5,<1.6",
    ">=1.0,<=1.5.4",
    ">1.0,<1.6",
    ">1.5,<1.6",
    "~=1.5.4",
    "~=1.5",
    "===1.5.4",
    ">=1.5.4rc1,<1.6",
    "==1.5.4+vendor.1",
    "!=1.5.4+vendor.1",
]


def test_versions_match_packaging_ordering_and_properties() -> None:
    parsed = [Version(raw) for raw in VERSIONS]
    ref_parsed = [RefVersion(raw) for raw in VERSIONS]

    for ours, ref in zip(parsed, ref_parsed, strict=True):
        assert str(ours) == str(ref)
        assert ours.epoch == ref.epoch
        assert ours.release == ref.release
        assert ours.pre == ref.pre
        assert ours.post == ref.post
        assert ours.dev == ref.dev
        assert ours.local == ref.local
        assert ours.public == ref.public
        assert ours.base_version == ref.base_version
        assert ours.is_prerelease == ref.is_prerelease
        assert ours.is_devrelease == ref.is_devrelease
        assert ours.is_postrelease == ref.is_postrelease

    for i, (a, ra) in enumerate(zip(parsed, ref_parsed, strict=True)):
        for j, (b, rb) in enumerate(zip(parsed, ref_parsed, strict=True)):
            assert (a < b) == (ra < rb), (VERSIONS[i], VERSIONS[j])
            assert (a == b) == (ra == rb), (VERSIONS[i], VERSIONS[j])
            if a == b:
                assert hash(a) == hash(b)


@pytest.mark.parametrize("raw", INVALID_VERSIONS)
def test_invalid_versions_match_packaging(raw: str) -> None:
    with pytest.raises(RefInvalidVersion):
        RefVersion(raw)
    with pytest.raises(InvalidVersion):
        Version(raw)


@pytest.mark.parametrize("spec", SPECIFIERS)
@pytest.mark.parametrize("prereleases", [None, False, True])
def test_specifier_sets_match_packaging(spec: str, prereleases: bool | None) -> None:
    ours = SpecifierSet(spec)
    ref = RefSpecifierSet(spec)
    for raw in VERSIONS:
        assert ours.contains(raw, prereleases=prereleases) == ref.contains(raw, prereleases=prereleases), (
            spec,
            raw,
            prereleases,
        )


@pytest.mark.parametrize("bad_spec", [">=1.0+local", "<1.5.*", "~=1", "==bad", ">>1.0"])
def test_invalid_specifiers_match_packaging(bad_spec: str) -> None:
    with pytest.raises(RefInvalidSpecifier):
        RefSpecifierSet(bad_spec)
    with pytest.raises(InvalidSpecifier):
        SpecifierSet(bad_spec)


@pytest.mark.parametrize(
    "raw",
    [
        "pandas>=2.2.3,<4",
        "polars>=1.35.2,!=1.44.0,<2",
        "openwrangler_probe[extra1, extra2]>=1.0; python_version >= '3.10'",
        "pkg @ https://example.com/pkg.whl",
        "Pkg.Name_1==2026.7.0",
    ],
)
def test_requirements_match_packaging(raw: str) -> None:
    ours = Requirement(raw)
    ref = RefRequirement(raw)
    assert ours.name == ref.name
    assert canonicalize_name(ours.name) == ref_canonicalize_name(ref.name)
    assert ours.extras == ref.extras
    assert (ours.url is None) == (ref.url is None)
    assert (ours.marker is None) == (ref.marker is None)
    assert len(ours.specifier) == len(ref.specifier)
    for candidate in VERSIONS:
        assert ours.specifier.contains(candidate, prereleases=False) == ref.specifier.contains(
            candidate, prereleases=False
        )


@pytest.mark.parametrize("bad_req", ["", "pkg;", "pkg @", "pkg>=bad", "123_invalid!"])
def test_invalid_requirements_match_packaging(bad_req: str) -> None:
    with pytest.raises(RefInvalidRequirement):
        RefRequirement(bad_req)
    with pytest.raises(InvalidRequirement):
        Requirement(bad_req)
