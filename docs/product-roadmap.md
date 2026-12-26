# Product roadmap

[Feature parity](feature-parity.md) is the capability ledger for every supported source and engine.
[Changelog](../CHANGELOG.md) records delivered changes. This page tracks active priorities and unscheduled proposals.

## Current priorities

Open Wrangler 2.9.0 covers 52 built-in cleaning operations across Pandas, Polars, DuckDB, and native R (base R,
dplyr, data.table, and collapse), with local files, notebooks, R/Quarto documents, Database Explorer (DuckDB and
SQLite), Arrow IPC/Feather, read-only Delta Lake and Apache Iceberg, opt-in remote URLs, and dataset folders.

Active post-2.9 engineering tracks ([issue #1942](https://github.com/Matt17BR/openwrangler/issues/1942)):

- Simplify generated Python and R scripts and keep runtime, protocol, and webview bundles lean.
- Converge native R wire payloads onto canonical protocol `v5` and reduce transport duplication.
- Keep packaged editor acceptance focused on real host integration rather than per-operation UI choreography.
- Validate the expanded source and cleaning surfaces on large real-world datasets before each stable release.

## Released-product comparison

The latest checked-in [comparison report](performance/2026-12-24-release-preparation/review.md) measures the final
development package prepared for Open Wrangler 2.9 against Microsoft Data Wrangler in an isolated local VS Code
instance, alongside an 11.7M-row Parquet heavy-load check across Polars, DuckDB, Pandas, and native R.

For every stable release, rerun the comparison on the final integrated package and refresh public screenshots under the
[stable-release checklist](releasing.md#stable-release-media-and-comparison-checklist).

## Unscheduled proposals

Broader backend coverage, additional dataframe engines, and remote or browser hosts require a concrete user workflow
and evidence before entering a release milestone. Start with focused single-source operations before expanding source
ownership. Historical ideas and closure reasons live in the
[archived product-expansion milestone](https://github.com/Matt17BR/openwrangler/milestone/13).

## Keeping plans useful

Each issue owns its scope, exclusions, acceptance criteria, and main cost. Milestones hold selected release work;
deferred proposals stay open without a milestone. Use existing engine, session, and validation owners where they fit,
and keep live execution and generated code in lockstep across every supporting engine.
