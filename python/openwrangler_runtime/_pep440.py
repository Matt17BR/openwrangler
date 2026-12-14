# pyright: strict

"""Stdlib-only PEP 440 / PEP 503 / PEP 508 version and requirement rules.

Used by ``dependency_guard.py`` and ``scripts/python_runtime_dependency_authority.py``
so Python environments without ``pip`` or ``packaging`` (such as minimal ``uv`` venvs)
still get deterministic PEP 440 version matching.
"""

from __future__ import annotations

import itertools
import re
from collections.abc import Iterator
from functools import total_ordering
from typing import Any


class InvalidVersion(ValueError):
    """Raised when a version string does not conform to PEP 440."""


class InvalidSpecifier(ValueError):
    """Raised when a version specifier does not conform to PEP 440."""


class InvalidRequirement(ValueError):
    """Raised when a requirement string cannot be parsed."""


class _InfinityType:
    def __repr__(self) -> str:
        return "Infinity"

    def __hash__(self) -> int:
        return hash(repr(self))

    def __lt__(self, other: object) -> bool:
        return False

    def __le__(self, other: object) -> bool:
        return isinstance(other, _InfinityType)

    def __eq__(self, other: object) -> bool:
        return isinstance(other, _InfinityType)

    def __gt__(self, other: object) -> bool:
        return not isinstance(other, _InfinityType)

    def __ge__(self, other: object) -> bool:
        return True


class _NegativeInfinityType:
    def __repr__(self) -> str:
        return "-Infinity"

    def __hash__(self) -> int:
        return hash(repr(self))

    def __lt__(self, other: object) -> bool:
        return not isinstance(other, _NegativeInfinityType)

    def __le__(self, other: object) -> bool:
        return True

    def __eq__(self, other: object) -> bool:
        return isinstance(other, _NegativeInfinityType)

    def __gt__(self, other: object) -> bool:
        return False

    def __ge__(self, other: object) -> bool:
        return isinstance(other, _NegativeInfinityType)


_INF = _InfinityType()
_NEG_INF = _NegativeInfinityType()

_CANONICALIZE_RE = re.compile(r"[-_.]+")
_LOCAL_SPLIT_RE = re.compile(r"[-_.]")

_VERSION_RE = re.compile(
    r"""
    ^\s*
    v?
    (?:
        (?:(?P<epoch>[0-9]+)!)?
        (?P<release>[0-9]+(?:\.[0-9]+)*)
        (?P<pre>
            [-_\.]?
            (?P<pre_l>alpha|a|beta|b|preview|pre|c|rc)
            [-_\.]?
            (?P<pre_n>[0-9]+)?
        )?
        (?P<post>
            (?:-(?P<post_n1>[0-9]+))
            |
            (?:
                [-_\.]?
                (?P<post_l>post|rev|r)
                [-_\.]?
                (?P<post_n2>[0-9]+)?
            )
        )?
        (?P<dev>
            [-_\.]?
            (?P<dev_l>dev)
            [-_\.]?
            (?P<dev_n>[0-9]+)?
        )?
    )
    (?:\+(?P<local>[a-z0-9]+(?:[-_\.][a-z0-9]+)*))?
    \s*$
    """,
    re.VERBOSE | re.IGNORECASE,
)

_PRE_NORMALIZE = {
    "a": "a",
    "alpha": "a",
    "b": "b",
    "beta": "b",
    "c": "rc",
    "pre": "rc",
    "preview": "rc",
    "rc": "rc",
}

_SPECIFIER_RE = re.compile(r"^\s*(?P<operator>===|==|!=|<=|>=|<|>|~=)\s*(?P<version>[^\s,;]+)\s*$")
_WILDCARD_VERSION_RE = re.compile(r"^(?:(?P<epoch>[0-9]+)!)?(?P<release>[0-9]+(?:\.[0-9]+)*)\.\*$")
_DIST_NAME_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$")
_REQUIREMENT_HEAD_RE = re.compile(
    r"^\s*(?P<name>[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[(?P<extras>[^\]]*)\])?\s*(?P<rest>.*)$"
)


def canonicalize_name(name: str) -> str:
    return _CANONICALIZE_RE.sub("-", name).lower()


def _parse_local(local: str | None) -> tuple[int | str, ...] | None:
    if local is None:
        return None
    return tuple(int(part) if part.isdigit() else part.lower() for part in _LOCAL_SPLIT_RE.split(local))


def _cmpkey(
    epoch: int,
    release: tuple[int, ...],
    pre: tuple[str, int] | None,
    post: int | None,
    dev: int | None,
    local: tuple[int | str, ...] | None,
) -> tuple[Any, ...]:
    trimmed_release = tuple(reversed(list(itertools.dropwhile(lambda x: x == 0, reversed(release)))))
    if pre is None and post is None and dev is not None:
        pre_key: Any = _NEG_INF
    elif pre is None:
        pre_key = _INF
    else:
        pre_key = pre
    post_key: Any = _NEG_INF if post is None else ("post", post)
    dev_key: Any = _INF if dev is None else ("dev", dev)
    if local is None:
        local_key: Any = _NEG_INF
    else:
        local_key = tuple((seg, "") if isinstance(seg, int) else (_NEG_INF, seg) for seg in local)
    return (epoch, trimmed_release, pre_key, post_key, dev_key, local_key)


@total_ordering
class Version:
    """PEP 440 version."""

    __slots__ = ("epoch", "release", "pre", "post", "dev", "_local", "_key")

    def __init__(self, version: str) -> None:
        match = _VERSION_RE.match(version)
        if not match:
            raise InvalidVersion(f"Invalid version: {version!r}")
        self.epoch = int(match.group("epoch")) if match.group("epoch") else 0
        self.release = tuple(int(part) for part in match.group("release").split("."))
        pre_label = match.group("pre_l")
        self.pre: tuple[str, int] | None = (
            (_PRE_NORMALIZE[pre_label.lower()], int(match.group("pre_n") or 0)) if pre_label else None
        )
        post_n1 = match.group("post_n1")
        post_label = match.group("post_l")
        if post_n1 is not None:
            self.post: int | None = int(post_n1)
        elif post_label is not None:
            self.post = int(match.group("post_n2") or 0)
        else:
            self.post = None
        dev_label = match.group("dev_l")
        self.dev: int | None = int(match.group("dev_n") or 0) if dev_label else None
        self._local = _parse_local(match.group("local"))
        self._key = _cmpkey(self.epoch, self.release, self.pre, self.post, self.dev, self._local)

    @property
    def local(self) -> str | None:
        if self._local is None:
            return None
        return ".".join(str(part) for part in self._local)

    @property
    def base_version(self) -> str:
        prefix = f"{self.epoch}!" if self.epoch else ""
        return f"{prefix}{'.'.join(str(part) for part in self.release)}"

    @property
    def public(self) -> str:
        parts = [self.base_version]
        if self.pre is not None:
            parts.append(f"{self.pre[0]}{self.pre[1]}")
        if self.post is not None:
            parts.append(f".post{self.post}")
        if self.dev is not None:
            parts.append(f".dev{self.dev}")
        return "".join(parts)

    @property
    def is_prerelease(self) -> bool:
        return self.pre is not None or self.dev is not None

    @property
    def is_devrelease(self) -> bool:
        return self.dev is not None

    @property
    def is_postrelease(self) -> bool:
        return self.post is not None

    def without_local(self) -> Version:
        return self if self._local is None else Version(self.public)

    def __str__(self) -> str:
        return f"{self.public}+{self.local}" if self._local is not None else self.public

    def __repr__(self) -> str:
        return f"<Version('{self}')>"

    def __hash__(self) -> int:
        return hash(self._key)

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, Version):
            return NotImplemented
        return self._key == other._key

    def __lt__(self, other: object) -> bool:
        if not isinstance(other, Version):
            return NotImplemented
        return self._key < other._key


def _pad_release(release: tuple[int, ...], length: int) -> tuple[int, ...]:
    if len(release) >= length:
        return release[:length]
    return release + (0,) * (length - len(release))


class Specifier:
    """One PEP 440 version specifier."""

    __slots__ = ("operator", "version", "_parsed", "_wildcard_epoch", "_wildcard_release")

    def __init__(self, spec: str) -> None:
        match = _SPECIFIER_RE.match(spec)
        if not match:
            raise InvalidSpecifier(f"Invalid specifier: {spec!r}")
        self.operator = match.group("operator")
        self.version = match.group("version")
        self._parsed: Version | None = None
        self._wildcard_epoch: int | None = None
        self._wildcard_release: tuple[int, ...] | None = None

        if self.operator == "===":
            return

        wildcard = _WILDCARD_VERSION_RE.match(self.version)
        if wildcard:
            if self.operator not in {"==", "!="}:
                raise InvalidSpecifier(f"Wildcard not allowed for {self.operator}: {spec!r}")
            self._wildcard_epoch = int(wildcard.group("epoch")) if wildcard.group("epoch") else 0
            self._wildcard_release = tuple(int(part) for part in wildcard.group("release").split("."))
            return

        try:
            parsed = Version(self.version)
        except InvalidVersion as error:
            raise InvalidSpecifier(f"Invalid specifier: {spec!r}") from error
        if self.operator in {"<", "<=", ">", ">=", "~="} and parsed.local is not None:
            raise InvalidSpecifier(f"Local version not allowed for {self.operator}: {spec!r}")
        if self.operator == "~=" and len(parsed.release) < 2:
            raise InvalidSpecifier(f"Compatible release requires at least two release segments: {spec!r}")
        self._parsed = parsed

    @property
    def _allows_prereleases(self) -> bool:
        return self._parsed is not None and self._parsed.is_prerelease and self.operator != "!="

    def _matches_wildcard(self, candidate: Version) -> bool:
        assert self._wildcard_release is not None and self._wildcard_epoch is not None
        if candidate.epoch != self._wildcard_epoch:
            return False
        return _pad_release(candidate.release, len(self._wildcard_release)) == self._wildcard_release

    def contains(self, item: str | Version, *, prereleases: bool | None = None) -> bool:
        if self.operator == "===":
            return str(item) == self.version

        candidate = item if isinstance(item, Version) else Version(item)

        allow_pre = True if prereleases is None else prereleases
        if candidate.is_prerelease and not allow_pre:
            return False

        if self._wildcard_release is not None:
            matched = self._matches_wildcard(candidate)
            return matched if self.operator == "==" else not matched

        assert self._parsed is not None
        target = self._parsed
        candidate_public = candidate.without_local()

        if self.operator == "==":
            return candidate == target if target.local is not None else candidate_public == target
        if self.operator == "!=":
            return candidate != target if target.local is not None else candidate_public != target
        if self.operator == "<=":
            return candidate_public <= target
        if self.operator == ">=":
            return candidate_public >= target
        if self.operator == "<":
            if not candidate_public < target:
                return False
            return not (
                not target.is_prerelease
                and candidate_public.is_prerelease
                and Version(candidate_public.base_version) == Version(target.base_version)
            )
        if self.operator == ">":
            if not candidate_public > target:
                return False
            return not (
                not target.is_postrelease
                and candidate_public.is_postrelease
                and Version(candidate_public.base_version) == Version(target.base_version)
            )
        # Compatible release (~=): >= target and matching prefix of release[:-1]
        if candidate_public < target:
            return False
        prefix = target.release[:-1]
        return candidate.epoch == target.epoch and _pad_release(candidate.release, len(prefix)) == prefix

    def __str__(self) -> str:
        return f"{self.operator}{self.version}"

    def __repr__(self) -> str:
        return f"<Specifier('{self}')>"

    def _canonical_key(self) -> tuple[str, object]:
        if self._parsed is not None:
            return (self.operator, self._parsed)
        if self._wildcard_release is not None:
            return (self.operator, (self._wildcard_epoch, self._wildcard_release))
        return (self.operator, self.version)

    def __hash__(self) -> int:
        return hash(self._canonical_key())

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, Specifier):
            return NotImplemented
        return self._canonical_key() == other._canonical_key()


class SpecifierSet:
    """Set of comma-separated PEP 440 version specifiers."""

    __slots__ = ("_specs",)

    def __init__(self, specifiers: str = "") -> None:
        parts = [part.strip() for part in specifiers.split(",") if part.strip()]
        self._specs: frozenset[Specifier] = frozenset(Specifier(part) for part in parts)

    def contains(self, item: str | Version, *, prereleases: bool | None = None) -> bool:
        try:
            candidate = item if isinstance(item, Version) else Version(item)
        except InvalidVersion:
            return False
        allow_pre = True if prereleases is None else prereleases
        if candidate.is_prerelease and not allow_pre:
            return False
        return all(spec.contains(candidate, prereleases=True) for spec in self._specs)

    def __iter__(self) -> Iterator[Specifier]:
        return iter(self._specs)

    def __len__(self) -> int:
        return len(self._specs)

    def __hash__(self) -> int:
        return hash(self._specs)

    def __eq__(self, other: object) -> bool:
        if isinstance(other, str):
            other = SpecifierSet(other)
        if not isinstance(other, SpecifierSet):
            return NotImplemented
        return self._specs == other._specs

    def __str__(self) -> str:
        return ",".join(sorted(str(spec) for spec in self._specs))

    def __repr__(self) -> str:
        return f"<SpecifierSet('{self}')>"


class Requirement:
    """PEP 508 requirement parser (distribution name, extras, specifier, URL, marker)."""

    __slots__ = ("name", "extras", "specifier", "url", "marker")

    def __init__(self, requirement_string: str) -> None:
        head, sep, marker_raw = requirement_string.partition(";")
        self.marker: str | None = marker_raw.strip() if sep else None
        if sep and not self.marker:
            raise InvalidRequirement(f"Empty marker in requirement: {requirement_string!r}")
        match = _REQUIREMENT_HEAD_RE.match(head)
        if not match:
            raise InvalidRequirement(f"Invalid requirement: {requirement_string!r}")
        self.name = match.group("name")
        extras_raw = match.group("extras")
        if extras_raw is not None:
            extras = [part.strip() for part in extras_raw.split(",") if part.strip()]
            for extra in extras:
                if not _DIST_NAME_RE.match(extra):
                    raise InvalidRequirement(f"Invalid extra {extra!r} in requirement: {requirement_string!r}")
            self.extras: set[str] = set(extras)
        else:
            self.extras = set()

        rest = match.group("rest").strip()
        if rest.startswith("@"):
            url = rest[1:].strip()
            if not url:
                raise InvalidRequirement(f"Empty URL in requirement: {requirement_string!r}")
            self.url: str | None = url
            self.specifier = SpecifierSet()
        else:
            self.url = None
            if rest.startswith("(") and rest.endswith(")"):
                rest = rest[1:-1].strip()
            try:
                self.specifier = SpecifierSet(rest)
            except InvalidSpecifier as error:
                raise InvalidRequirement(str(error)) from error
