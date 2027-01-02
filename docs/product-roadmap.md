# Product roadmap

[Feature parity](feature-parity.md) is the capability ledger for every supported source and engine.
[Changelog](../CHANGELOG.md) records delivered changes. This page tracks active priorities and unscheduled proposals.

## Current priorities

Open Wrangler 2.10 covers 52 built-in cleaning operations across Pandas, Polars, DuckDB, and native R (base R, dplyr,
data.table, and collapse), with local files, notebooks, R/Quarto documents, Database Explorer (DuckDB and SQLite),
Arrow IPC/Feather, read-only Delta Lake and Apache Iceberg, opt-in remote URLs, and dataset folders.

Active release tracks:

- **2.11** ([issue #2000](https://github.com/Matt17BR/openwrangler/issues/2000)): plain `.json` and compressed
  `.gz`/`.zst` file opening, inline CSV import controls and bottom Excel sheet tabs, live auto-refresh with a
  row/column delta pill, one-click Viewing-to-Editing promotion, per-file saved-plan restore, lazy `pl.LazyFrame`
  codegen, native R `.rds` export, smaller lazy-loaded webview bundles, and cleaner Python and R generated code.
- **3.x** ([issue #2001](https://github.com/Matt17BR/openwrangler/issues/2001)): remote hosts (SSH, Dev Containers,
  WSL), `View()`/`ow()`/`%ow` live session helpers, debugger variable peeking, Pure SQL CTE export, warehouse and
  geospatial support, AI agent tools, interactive chart filtering, and direct cell editing.

## Performance notes

The latest [benchmark notes](performance/2026-12-24-release-preparation/review.md) were measured on Open Wrangler 2.9
against Microsoft Data Wrangler 1.24.3 in desktop VS Code, alongside an 11.7M-row Parquet run across Polars, DuckDB,
Pandas, and native R. Rerun benchmarks only when opening or profiling paths change (see
[Releasing](releasing.md#before-a-stable-release)).

## Unscheduled proposals

Broader backend coverage, additional dataframe engines, and browser hosts require a concrete user workflow and
evidence before entering a release milestone. Historical ideas and closure reasons live in the
[archived product-expansion milestone](https://github.com/Matt17BR/openwrangler/milestone/13).
