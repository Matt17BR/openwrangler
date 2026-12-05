from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VENDOR_ROOT = ROOT / "python" / "openwrangler_vendor"


def test_vendored_packaging_manifest_is_pinned() -> None:
    manifest = json.loads((VENDOR_ROOT / "VENDORED.json").read_text(encoding="utf-8"))
    assert manifest == {
        "packages": [
            {
                "name": "packaging",
                "version": "26.3",
                "license": "Apache-2.0 OR BSD-2-Clause",
                "source": "https://github.com/pypa/packaging/archive/refs/tags/26.3.tar.gz",
                "directory": "packaging",
                "record": "packaging/RECORD",
                "licenseFiles": ["LICENSE", "LICENSE.APACHE", "LICENSE.BSD"],
            }
        ]
    }


def test_vendored_packaging_record_matches_source_files() -> None:
    verified = 0
    for line in (VENDOR_ROOT / "packaging" / "RECORD").read_text(encoding="utf-8").splitlines():
        path, digest, size = line.split(",")
        if not path.startswith("packaging/") or not digest:
            continue
        algorithm, expected = digest.split("=", 1)
        assert algorithm == "sha256"
        content = (VENDOR_ROOT / path).read_bytes()
        actual = base64.urlsafe_b64encode(hashlib.sha256(content).digest()).rstrip(b"=").decode("ascii")
        assert actual == expected
        assert len(content) == int(size)
        verified += 1
    assert verified == 23
