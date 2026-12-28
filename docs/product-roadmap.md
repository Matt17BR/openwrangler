# Product roadmap

[Feature parity](feature-parity.md) is the capability ledger for every supported source and engine.
[Changelog](../CHANGELOG.md) records delivered changes. This page tracks active priorities and unscheduled proposals.

## Current priorities

Open Wrangler covers 52 built-in cleaning operations across Pandas, Polars, DuckDB, and native R (base R, dplyr,
data.table, and collapse), with local files, notebooks, R/Quarto documents, Database Explorer (DuckDB and SQLite),
Arrow IPC/Feather, read-only Delta Lake and Apache Iceberg, opt-in remote URLs, and dataset folders.

Active release tracks:

- **2.10** ([issue #1999](https://github.com/Matt17BR/openwrangler/issues/1999)): faster CI and parallel merges, zero
  dependency advisories, broader VS Code/fork compatibility, one-click sample dataset and sanitized diagnostics,
  Markdown and JSON clipboard tables, webview bundle code-splitting, and headless layout checks.
- **2.11** ([issue #2000](https://github.com/Matt17BR/openwrangler/issues/2000)): native R protocol `v5` convergence,
  Python runtime modularization, acceptance-harness slimming, and import/export ergonomics.
- **3.x** ([issue #2001](https://github.com/Matt17BR/openwrangler/issues/2001)): larger product bets including
  interactive chart/distribution filtering, direct cell editing, richer notebooks/remote UX, and broader format
  coverage.

## Performance notes

The latest [benchmark notes](performance/2026-12-24-release-preparation/review.md) were measured on Open Wrangler 2.9
against Microsoft Data Wrangler 1.24.3 in desktop VS Code, alongside an 11.7M-row Parquet run across Polars, DuckDB,
Pandas, and native R. Rerun benchmarks only when opening or profiling paths change (see
[Releasing](releasing.md#before-a-stable-release)).

## Unscheduled proposals

Broader backend coverage, additional dataframe engines, and remote or browser hosts require a concrete user workflow
and evidence before entering a release milestone. Start with focused single-source operations before expanding source
ownership. Historical ideas and closure reasons live in the
[archived product-expansion milestone](https://github.com/Matt17BR/openwrangler/milestone/13).

## Keeping plans useful

Each issue owns its scope, exclusions, acceptance criteria, and main cost. Milestones hold selected release work;
deferred proposals stay open without a milestone. Use existing engine, session, and validation owners where they fit,
and keep live execution and generated code in lockstep across every supporting engine.
