# Product roadmap

[Feature parity](feature-parity.md) describes what works today and its limits. [Changelog](../CHANGELOG.md)
records delivered changes. This page records release priorities and proposals that need further review.

## Current priorities

Open Wrangler 2.8.0 shipped the redesigned workbench ([issue #1830](https://github.com/Matt17BR/openwrangler/issues/1830),
[PR #1859](https://github.com/Matt17BR/openwrangler/pull/1859)) with the collapsible Schema Rail, inline completeness
bars, fitted density curves, resizable categorical profiles, inline numeric value bars, the Column profiles inspector,
and the Floating Draft Action Dock.

Open Wrangler 2.9.0 broadened the workbench across 52 operations and more data sources. It added the **Transform by
Example** editable examples table and plain-language inferred-rule review, the read-only **SQL query** scratchpad,
**Join tables** and **Append rows**, boundedly sampled multi-column **Compare** charts, **Data Health** findings with
draft staging, per-column conditional grid formatting and direct cell actions, the pipeline row-count waterfall in
applied-step inspection, parameterized `.owplan.json` recipes, workspace recipes, **Edit in Open Wrangler** CodeLens,
cleaning reports, column pinning and reordering, and viewing query promotion. New sources cover **Database Explorer**
for local DuckDB and SQLite databases, read-only SQLite tables, Arrow IPC and Feather files, read-only local Delta
Lake and Apache Iceberg tables, opt-in read-only remote URLs, dataset folders and portable globs, and native R input
from RDS, RDA/RData, SPSS, Stata, and SAS files. PySpark support was removed. R local files and `.R`, `.Rmd`, and
`.qmd` documents are Stable on Linux, macOS, and Windows; R terminal dataframe sessions remain Preview. The
[feature parity guide](feature-parity.md) is the capability ledger for every source and engine.

After 2.8.0, [issue #1877](https://github.com/Matt17BR/openwrangler/issues/1877) completed ten simplification tracks
across PRs [#1878](https://github.com/Matt17BR/openwrangler/pull/1878) to
[#1891](https://github.com/Matt17BR/openwrangler/pull/1891). The tracker and the earlier
[simplification tracker #1829](https://github.com/Matt17BR/openwrangler/issues/1829) are closed. The work compressed the
packaged VSIX, moved generated code preview to a native read-only editor tab, replaced the embedded CodeMirror panel,
adopted native R file readers and Posit Package Manager snapshots, removed the Windows PowerShell process supervisor,
simplified packaging and release verification, and replaced screenshot-coupled browser acceptance scripts with one
standalone Playwright harness. The [Jupyter Variables issue #1498](https://github.com/Matt17BR/openwrangler/issues/1498)
closed when released-Jupyter acceptance stopped driving Jupyter's own Variables webview
([PR #1654](https://github.com/Matt17BR/openwrangler/pull/1654)). The
[troubleshooting guide](troubleshooting.md#jupyter-variables-or-previews-do-not-appear) records the alternative entry
points when that pane stays blank.

The [completed milestone](https://github.com/Matt17BR/openwrangler/milestone/16) records the delivered 2.6 scope. The
[public media and performance refresh](https://github.com/Matt17BR/openwrangler/issues/1554) delivered reviewed
screenshots and comparison results. The [large R file responsiveness corrections](https://github.com/Matt17BR/openwrangler/issues/1616)
are verified and merged. The [R viewing-performance investigation](https://github.com/Matt17BR/openwrangler/issues/1622)
shipped in [Open Wrangler 2.7.0](https://github.com/Matt17BR/openwrangler/releases/tag/v2.7.0) alongside
**Look up columns**, **Go to row**, **Find**, and **Replace**, DuckDB relation editing, and cross-engine performance
improvements.

The next priorities are practical validation of the expanded source and cleaning surfaces on real datasets, and review
of the unscheduled proposals below. Deferred work includes unifying the remaining R transport wire version and further
trimming packaged end-to-end test surfaces. Broader backend coverage, additional engines and remote or browser hosts
need a concrete user job before selection. Each deferred item needs a concrete workflow and evidence before it enters a
release milestone.

## Earlier releases

[Open Wrangler 2.5.0](https://github.com/Matt17BR/openwrangler/milestone/15) delivered
[stable R notebook support](https://github.com/Matt17BR/openwrangler/issues/1381) for the
[defined ordinary-frame scope](feature-parity.md#first-stable-r-notebook-scope) in IRkernel notebooks
in desktop VS Code on Linux, macOS and Windows.

[Open Wrangler 2.6.0](https://github.com/Matt17BR/openwrangler/releases/tag/v2.6.0) was released on 19 September 2026. It includes
the native capture correction for [DuckDB row consistency](https://github.com/Matt17BR/openwrangler/issues/1487),
including explicit notebook connection selection and its [capture costs](feature-parity.md#sessions-and-generated-code).
The [macOS import-options focus](https://github.com/Matt17BR/openwrangler/issues/1482) issue is fixed.
Custom-backed [step inspection](https://github.com/Matt17BR/openwrangler/issues/1526) now reuses its input/output pair
in Pandas, Polars, DuckDB and native R.
R profiles now provide [exact numeric histograms and low-cardinality categorical counts](https://github.com/Matt17BR/openwrangler/issues/1553)
beyond 100,000 rows, plus [exact numeric distinct counts through 10,000 distinct values](https://github.com/Matt17BR/openwrangler/issues/1558).
The [native R support guide](feature-parity.md#native-r-support) records remaining sampling and cardinality limits.

The [native R file options, plan reuse and Windows execution](https://github.com/Matt17BR/openwrangler/pull/1571)
and [bounded R List and Struct workflow](https://github.com/Matt17BR/openwrangler/pull/1572) shipped in 2.6.
R local files and `.R`, `.Rmd`, and `.qmd` documents graduated from Preview to Stable on Linux, macOS, and Windows; R terminal dataframe sessions remain Preview. The [completed milestone](https://github.com/Matt17BR/openwrangler/milestone/16)
records the delivered scope.

[R cleaning library selection](https://github.com/Matt17BR/openwrangler/issues/1583) is available in 2.6:
base R, dplyr, data.table and collapse drive built-in cleaning and matching generated code. The
[operation support guide](feature-parity.md#cleaning-operations) records the engine-specific scope of
Explode List and Extract Struct Fields.

The [architecture decision](architecture.md#viewing-and-profiling) records the retained profile owners and costs.

## Released-product comparison

The most recent checked-in [dated report](performance/2026-12-24-release-preparation/review.md) measures the final development
package prepared for Open Wrangler 2.9 and Microsoft Data Wrangler through public interfaces in an isolated local
VS Code instance. It records paired CSV routes, native R managed-document observations, an 11,674,495-row Parquet
heavy-load check across Polars, DuckDB, Pandas, and native R including bounded Compare and Data Health paths, and
the standalone runtime benchmark, with collector preflight notes and measurement limits. Earlier observations retain
their original source attribution in the linked prior report. The comparison preceded immutable
release qualification. For every stable release, rerun the advertised comparison
on the final integrated product and refresh public screenshots under
the [stable-release checklist](releasing.md#stable-release-media-and-comparison-checklist). Preserve earlier dated
reports and update this pointer when the new results are reviewed and merged. The retired
[2.4.0 attempt](https://github.com/Matt17BR/openwrangler/issues/1419) remains incomplete; its automation is not being resumed.

## Workbench design

[The selected workbench improvements](https://github.com/Matt17BR/openwrangler/issues/1397) shipped in 2.6. They retain native navigation and cleaning history
beside the central grid, the column-profile drawer, modal operation settings and native Code Preview. Draft and
inspection actions stay beside their result. Compared alternatives added scrolling or obscured useful context without
demonstrating a task advantage. At narrow widths, open native sidebars and Code Preview reduce the data area and require
scrolling or panel resizing.

The corrections, wide and narrow workflow checks, keyboard/accessibility checks and earlier media landed in
[#1539](https://github.com/Matt17BR/openwrangler/pull/1539). The refreshed public images and reviewed captions landed in
[#1574](https://github.com/Matt17BR/openwrangler/pull/1574), completing the selected design issue. The issue retains the
observations and tradeoffs; it does not require another redesign or duplicate capture.

The [v2.8 workbench redesign](https://github.com/Matt17BR/openwrangler/issues/1830) built on that foundation.

## Feature proposals

These proposals remain unscheduled. Further examples and practical constraints are
welcome in their issues. Start with useful single-source operations before taking on broader source ownership.

Broader backend coverage, additional engines and remote or browser hosts need a concrete user job before selection.
Historical ideas and their closure reasons remain in the
[archived product-expansion milestone](https://github.com/Matt17BR/openwrangler/milestone/13); they are not a promised backlog.

## Keeping plans useful

Each issue owns its proposed scope, exclusions, acceptance criteria and main cost. Milestones contain selected release
work. Keep useful deferred proposals open without a milestone; close rejected or superseded proposals with the reason.
Completed work links its implementation and relevant release evidence, then updates the capability guide or changelog.

Use existing engine, session and validation owners where they fit. New editing behavior needs matching live and
generated results, explicit support limits and source preservation. A new workflow, abstraction or test matrix needs a
demonstrated benefit; keeping the issue list empty or making modules smaller is not a product goal.
