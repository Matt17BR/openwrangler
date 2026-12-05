from __future__ import annotations

import base64
import gzip
import sys
from pathlib import Path

import pandas as pd
import pytest

from openwrangler_runtime.excel_sheets import ExcelBackend, list_excel_sheet_names
from openwrangler_runtime.session import SessionManager

ROOT = Path(__file__).resolve().parents[2]


def _write_legacy_xls(path: Path) -> None:
    encoded = (ROOT / "fixtures" / "legacy.xls.gz.base64").read_text(encoding="ascii")
    path.write_bytes(gzip.decompress(base64.b64decode(encoded)))


def test_pandas_legacy_excel_opens_without_pyarrow(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "legacy.xls"
    _write_legacy_xls(path)
    monkeypatch.setitem(sys.modules, "pyarrow", None)
    with pd.option_context("mode.string_storage", "python"):
        manager = SessionManager()
        try:
            opened = manager.open_session(
                {"kind": "file", "label": path.name, "path": str(path)},
                backend="pandas",
                page_size=10,
            )
            assert opened["metadata"]["shape"] == {"rows": 1, "columns": 3}
            assert [column["name"] for column in opened["metadata"]["schema"]] == ["name", "value", "active"]
            assert opened["page"]["rows"][0]["values"][0]["raw"] == "first"
        finally:
            manager.close_all()


@pytest.mark.parametrize("backend", ["pandas", "polars"])
@pytest.mark.parametrize("extension", ["xlsx", "xls"])
def test_lists_actual_workbook_sheet_names_in_order(backend: ExcelBackend, extension: str, tmp_path: Path) -> None:
    path = tmp_path / f"workbook.{extension}"
    if extension == "xls":
        _write_legacy_xls(path)
        expected = ["first", "second"]
    else:
        with pd.ExcelWriter(path) as writer:
            pd.DataFrame({"value": [1]}).to_excel(writer, sheet_name="Overview", index=False)
            pd.DataFrame({"value": [2]}).to_excel(writer, sheet_name="Sales", index=False)
            pd.DataFrame({"value": [3]}).to_excel(writer, sheet_name="2024", index=False)
        expected = ["Overview", "Sales", "2024"]

    assert list_excel_sheet_names(path, backend) == expected


def test_rejects_non_excel_sources(tmp_path: Path) -> None:
    source = tmp_path / "rows.csv"
    source.write_text("value\n1\n", encoding="utf-8")

    with pytest.raises(ValueError, match="only .xls or .xlsx"):
        list_excel_sheet_names(source, "pandas")
