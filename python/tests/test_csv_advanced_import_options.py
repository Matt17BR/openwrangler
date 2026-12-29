"""Tests for advanced delimited import options across Pandas, Polars, and DuckDB."""

from __future__ import annotations

from pathlib import Path

import pytest

from openwrangler_runtime.protocol import ProtocolError, decode_request
from openwrangler_runtime.session import SessionManager


@pytest.mark.parametrize("backend", ["pandas", "polars", "duckdb"])
def test_csv_advanced_import_options_across_python_engines(tmp_path: Path, backend: str) -> None:
    csv_path = tmp_path / "eu_report.csv"
    csv_path.write_text(
        "Generated report metadata\n"
        "item;price;note\n"
        "alpha;12,50;NA\n"
        "# ignored comment row\n"
        "beta;3,25;ok\n"
        "gamma;7,75;-\n",
        encoding="utf-8",
    )
    manager = SessionManager()
    opened = manager.open_session(
        {
            "kind": "file",
            "path": str(csv_path),
            "label": "eu_report.csv",
            "importOptions": {
                "delimiter": ";",
                "encoding": "utf-8",
                "quoteChar": '"',
                "hasHeader": True,
                "skipRows": 1,
                "decimalSeparator": ",",
                "naValues": ["NA", "-"],
                "commentPrefix": "#",
                "rowLimit": 2,
            },
        },
        backend=backend,
        mode="viewing",
        page_size=10,
    )
    metadata = opened["metadata"]
    assert [col["name"] for col in metadata["schema"]] == ["item", "price", "note"]
    assert metadata["shape"]["rows"] == 2
    rows = [[cell["raw"] for cell in row["values"]] for row in opened["page"]["rows"]]
    assert rows == [["alpha", 12.5, None], ["beta", 3.25, "ok"]]
    manager.close_session(metadata["sessionId"], metadata["revision"])


def test_csv_advanced_import_options_protocol_validation(tmp_path: Path) -> None:
    csv_path = tmp_path / "sample.csv.gz"
    base_open = {
        "kind": "openSession",
        "pageSize": 50,
        "columnOffset": 0,
        "columnLimit": 20,
    }
    decoded = decode_request(
        {
            **base_open,
            "source": {
                "kind": "file",
                "path": str(csv_path),
                "label": "sample.csv.gz",
                "importOptions": {
                    "delimiter": ";",
                    "skipRows": 2,
                    "decimalSeparator": ",",
                    "naValues": ["N/A", "-"],
                    "commentPrefix": "#",
                    "rowLimit": 100,
                },
            },
        }
    )
    opts = decoded["source"]["importOptions"]
    assert opts["skipRows"] == 2
    assert opts["decimalSeparator"] == ","
    assert opts["naValues"] == ["N/A", "-"]
    assert opts["commentPrefix"] == "#"
    assert opts["rowLimit"] == 100

    with pytest.raises(ProtocolError, match="decimalSeparator"):
        decode_request(
            {
                **base_open,
                "source": {
                    "kind": "file",
                    "path": str(csv_path),
                    "label": "sample.csv.gz",
                    "importOptions": {"decimalSeparator": ":"},
                },
            }
        )

    with pytest.raises(ProtocolError, match="rowLimit"):
        decode_request(
            {
                **base_open,
                "source": {
                    "kind": "file",
                    "path": str(csv_path),
                    "label": "sample.csv.gz",
                    "importOptions": {"rowLimit": 0},
                },
            }
        )
