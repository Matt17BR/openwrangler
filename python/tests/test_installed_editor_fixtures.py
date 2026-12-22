from __future__ import annotations

import hashlib
import sys
from pathlib import Path
from typing import Literal

import polars as pl
import pytest

python_root = Path(__file__).parents[1]
sys.path.insert(0, str(python_root))
try:
    from benchmarks import fixture_contract
finally:
    sys.path.remove(str(python_root))


def test_existing_invalid_fixtures_are_atomically_regenerated_and_fully_validated(tmp_path, monkeypatch) -> None:
    fixtures = fixture_contract.create_fixtures(tmp_path, smoke=True)
    specs = fixture_contract.fixture_specs(smoke=True)

    csv_spec = specs["csv"]
    invalid_csv = pl.DataFrame(
        {name: pl.int_range(column, csv_spec.rows + column, eager=True) for column, name in enumerate(csv_spec.names)}
    ).with_row_index("row")
    interior_row = csv_spec.rows // 2 + 17
    assert interior_row not in csv_spec.sentinel_rows
    invalid_csv = invalid_csv.with_columns(
        pl.when(pl.col("row") == interior_row).then(pl.lit(-1)).otherwise(pl.col("c03")).alias("c03")
    ).drop("row")
    invalid_csv.write_csv(fixtures["csv"])
    pl.DataFrame({"wrong": ["schema"]}).write_parquet(fixtures["parquet"])

    replacements: list[tuple[Path, Path]] = []
    real_replace = fixture_contract.os.replace

    def observe_replace(source: str | Path, destination: str | Path) -> None:
        replacements.append((Path(source), Path(destination)))
        real_replace(source, destination)

    monkeypatch.setattr(fixture_contract.os, "replace", observe_replace)
    repaired = fixture_contract.create_fixtures(tmp_path, smoke=True)

    assert {destination for _, destination in replacements} == {fixtures["csv"], fixtures["parquet"]}
    assert all(source.parent == tmp_path and source.name.startswith(".") for source, _ in replacements)
    for kind, path in repaired.items():
        fixture_contract.assert_fixture_contract(path, specs[kind])


@pytest.mark.parametrize("kind", ["csv", "parquet"])
def test_fixture_contract_rejects_an_interior_value_tamper(tmp_path: Path, kind: Literal["csv", "parquet"]) -> None:
    spec = fixture_contract.FixtureSpec(kind, rows=101, columns=4)
    interior_row = 37
    assert interior_row not in spec.sentinel_rows
    frame = pl.DataFrame(
        {name: pl.int_range(column, spec.rows + column, eager=True) for column, name in enumerate(spec.names)}
    ).with_row_index("row")
    frame = frame.with_columns(
        pl.when(pl.col("row") == interior_row).then(pl.lit(-1)).otherwise(pl.col("c02")).alias("c02")
    ).drop("row")
    path = tmp_path / f"tampered.{kind}"
    if kind == "csv":
        frame.write_csv(path)
    else:
        frame.write_parquet(path)

    with pytest.raises(AssertionError, match="invalid value counts by column"):
        fixture_contract.assert_fixture_contract(path, spec)


def test_semantically_equal_csv_with_different_newlines_has_different_bytes(tmp_path: Path) -> None:
    spec = fixture_contract.FixtureSpec("csv", rows=101, columns=4)
    frame = pl.DataFrame(
        {name: pl.int_range(column, spec.rows + column, eager=True) for column, name in enumerate(spec.names)}
    )
    canonical = tmp_path / "canonical.csv"
    alternate = tmp_path / "alternate.csv"
    frame.write_csv(canonical)
    alternate.write_bytes(canonical.read_bytes().replace(b"\n", b"\r\n"))

    fixture_contract.assert_fixture_contract(canonical, spec)
    fixture_contract.assert_fixture_contract(alternate, spec)
    assert hashlib.sha256(canonical.read_bytes()).digest() != hashlib.sha256(alternate.read_bytes()).digest()


def test_semantically_equal_parquet_layout_has_different_bytes(tmp_path: Path) -> None:
    spec = fixture_contract.FixtureSpec("parquet", rows=101, columns=4)
    frame = pl.DataFrame(
        {name: pl.int_range(column, spec.rows + column, eager=True) for column, name in enumerate(spec.names)}
    )
    canonical = tmp_path / "canonical.parquet"
    alternate = tmp_path / "alternate.parquet"
    frame.write_parquet(canonical)
    frame.write_parquet(alternate, compression="uncompressed", row_group_size=17)

    fixture_contract.assert_fixture_contract(canonical, spec)
    fixture_contract.assert_fixture_contract(alternate, spec)
    assert hashlib.sha256(canonical.read_bytes()).digest() != hashlib.sha256(alternate.read_bytes()).digest()
