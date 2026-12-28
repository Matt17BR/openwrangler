<p align="center">
  <img src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/assets/icon.png" width="128" height="128" alt="Open Wrangler logo">
</p>

<h1 align="center">Open Wrangler</h1>

Open Wrangler is a visual dataframe editor for VS Code and editors based on it. Open files or live notebook data,
make changes visually, and keep the generated Python or R code.

<p align="center">
  <a href="https://github.com/Matt17BR/openwrangler/releases/latest"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.github.com%2Frepos%2FMatt17BR%2Fopenwrangler%2Freleases%2Flatest&amp;query=%24.tag_name&amp;label=stable&amp;color=blue" alt="Latest stable GitHub release"></a>
  <a href="https://github.com/Matt17BR/openwrangler/actions/workflows/ci.yml"><img src="https://github.com/Matt17BR/openwrangler/actions/workflows/ci.yml/badge.svg?event=pull_request" alt="Pull request CI status"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=Matt17BR.openwrangler"><img src="https://img.shields.io/badge/VS%20Marketplace-install-blue" alt="Install from Visual Studio Marketplace"></a>
  <a href="https://open-vsx.org/extension/Matt17BR/openwrangler"><img src="https://img.shields.io/badge/Open%20VSX-install-blue" alt="Install from Open VSX"></a>
  <a href="https://github.com/Matt17BR/openwrangler/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Matt17BR/openwrangler" alt="MIT license"></a>
</p>

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/workbench-explore.gif"><img alt="Animated Open Wrangler demo pinning revenue in the Schema Rail, comparing revenue and margin with a binned scatter, opening Data Health findings, switching a histogram to Log scale, and filtering by market" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/workbench-explore.gif" width="960"></a>

_Pin columns from the Schema Rail, compare numeric columns, scan Data Health, switch histogram scaling, and filter live._

Open the Schema Rail to scan column types, search wide schemas, pin columns in place, and check missing-value bars.
Numeric headers plot histograms with fitted density curves, categorical headers resize vertically from 2 to 5 top
values, and selecting a numeric column reveals subtle inline value bars in the grid. Open **Inspector** for
Linear or Log histogram scaling, median and mean markers, one-click Quick Transforms, side-by-side **Compare** charts
over a bounded sample, and **Health** findings with draft staging. Jump to a row with `Ctrl+G`, find cells with
`Ctrl+F`, combine filters, order sort keys, and copy selections.

## Install

- **Stable:** [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=Matt17BR.openwrangler),
  the newest non-preview version on [Open VSX](https://open-vsx.org/extension/Matt17BR/openwrangler), or the
  [latest GitHub release](https://github.com/Matt17BR/openwrangler/releases/latest).
- **Preview:** choose **Install Pre-Release Version** in your editor, or download a
  [GitHub prerelease](https://github.com/Matt17BR/openwrangler/releases).
- **From source:** [build and install the current main branch](https://github.com/Matt17BR/openwrangler/blob/main/CONTRIBUTING.md#build-and-install-from-source).

To install a downloaded VSIX, use **Views and More Actions > Install from VSIX...** in the Extensions view. The
[changelog](https://github.com/Matt17BR/openwrangler/blob/main/CHANGELOG.md) lists the changes in each release.

## What you can do

- **Clean rows:** drop missing rows or duplicates, or flag repeated records with **Mark duplicates**.
- **Fill gaps:** use a fixed value, a column or group statistic, a fallback column, forward or backward fill, or
  interpolation across one or more compatible columns.
- **Organize columns:** select, drop, rename, duplicate, and convert one or more column types at once.
- **Clean text and categories:** trim spaces, replace text, change case across one or more columns, split, extract with
  regular expressions, and encode categories. Press `Ctrl+H` to replace Find matches in one cell or across the grid.
- **Bin values:** group a numeric column into equal-width, quartile, decile, or custom threshold bins while previewing
  live cut lines on its histogram.
- **Inspect nested values:** open a tree drawer for Struct and List cells and click a field or item to start
  **Extract struct fields** or **Explode list**.
- **Query with SQL:** run read-only `SELECT` or `WITH` queries over `df`, workspace files, or connection tables in
  DuckDB or Polars with `df.` column completion, paginated previews, and native SQL codegen.
- **Compare, inspect, and check data health:** open **Inspector** for two-column charts (binned scatter, grouped
  boxplots, contingency heatmaps) and **Health** findings with draft staging. Toggle numeric heatmaps or outlier
  highlights from column headers, right-click cells for quick filters or replacements, and select any step to inspect
  its row-count waterfall and before/after distributions.
- **Calculate values:** build formulas, multi-branch `CASE WHEN` expressions (**Expression column**), datetime
  transforms (extract, truncate, diff, add, timezone conversion), and partition-aware **Window functions** (ranking,
  lag/lead, cumulative, rolling, percent change).
- **Create labels and flags:** build Text or Boolean results with **Conditional column**.
- **Reshape and summarize:** pivot between long and wide tables, or group rows and aggregate values.
- **Combine files:** add columns from another CSV, TSV, Parquet or JSON Lines file by matching keys with **Look up
  columns**, join another file or live dataframe with **Join tables**, or stack rows with **Append rows**. Drop a
  supported file onto the grid to choose **Append rows** or **Join tables** with that file selected.

**Transform by Example** infers a rule from your input/output examples, previews it on unseen rows, and explains the
inferred rule in plain language. **Custom Code** runs arbitrary code directly in the dataframe's engine. See the
[operation support guide](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#cleaning-operations)
for engine and column-type coverage.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/operation-catalog.png"><img alt="The searchable cleaning-operation picker in Open Wrangler" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/operation-catalog.png" width="960"></a>

_Search or browse cleaning operations, then configure the selected step._

## From data to code

1. **Open a source.** Save the [four-row sample CSV](https://raw.githubusercontent.com/Matt17BR/openwrangler/main/fixtures/sample.csv)
   in your workspace and choose **Open in Open Wrangler** from Explorer, an editor tab, or the editor toolbar. TSV,
   Parquet, JSONL/NDJSON, and Excel files open the same way.
2. **Preview a change.** Choose **Add step**, then **Drop missing rows** on **sales**, then **Preview changes**. Paris
   disappears from the draft, leaving Milan, Rome, and Berlin. Review the changed values and generated code, then
   choose **Apply step** or **Discard**.
3. **Keep the result and code.** Copy the code, save it as a reusable function (**Export Generated Script**) or a
   standalone CLI script (**Export Runnable Script**), or insert it into the notebook or R document that opened the
   data. Exports always write to a new destination so source files are never overwritten.

For repeatable pipelines, export parameterized `.owplan.json` recipe files (**Export Recipe File** / **Open Recipe
File**) or save a parameterized `.ipynb` or Quarto `.qmd` cleaning report (**Export Cleaning Report**). Generated
`clean_data` functions in `.py`, `.R`, and notebook cells display an **Edit in Open Wrangler** CodeLens to reopen the
visual steps and update the block in place (or link a recipe with `# openwrangler:recipe=<relative>.owplan.json`).

Parquet, Excel, Arrow IPC/Feather, RDS/RData, and SPSS/Stata/SAS files open in Open Wrangler by default (override via
**Reopen Editor With...** or `workbench.editorAssociations`). Browse local DuckDB and SQLite databases in **Database
Explorer**, open local **Delta Lake** and **Apache Iceberg** folders in Polars or DuckDB, or enable
`openWrangler.allowRemoteSources` in trusted workspaces for read-only `https://`, `s3://`, and `gs://` URLs.

Files open in Editing unless `openWrangler.fileStartMode` is set to `viewing`. The engine picker in the toolbar switches
a file between Pandas, Polars, DuckDB and the R libraries in the same tab and replays your steps. If a step can't run with
the new engine, Open Wrangler asks before leaving it behind.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/workbench-clean.gif"><img alt="Animated Open Wrangler demo teaching Transform by Example in an editable examples table, previewing the new segment_code column in the Schema Rail and Floating Draft Action Dock, applying the step, and keeping generated Polars code in the native Generated Code.py split editor tab" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/workbench-clean.gif" width="960"></a>

_Teach Transform by Example in the editable examples table, review the draft in the Floating Draft Action Dock with +NEW schema indicators, apply it, and keep the generated Polars code in the native split editor tab._

Viewing filters and sorts change only what you see. Use **Promote filters** or **Promote sort** in the viewing query bar,
or **Open Wrangler: Promote View Filters to Cleaning Step** and **Open Wrangler: Promote View Sort to Cleaning Step**,
to turn the active viewing query into a draft **Filter rows** or **Sort rows** step. Applying the draft clears only the
promoted viewing rule so rows are not filtered or sorted twice; discarding it keeps the view unchanged.

## Review and revise your steps

Choose an applied step in **Cleaning Steps** to inspect its changes, then choose **Current view** to return. You can
edit or delete earlier steps, or use **Undo** and **Redo**. Later steps replay, so the result and code follow the
updated plan.

Use **Open Another File with This Plan** to replay confirmed steps on another file (mapping renamed columns when
needed), or save reusable workspace plans with **Save Plan as Recipe** and **Apply Recipe** (excluding Custom Code and
SQL queries; see the [reference](https://github.com/Matt17BR/openwrangler/blob/main/docs/reference.md) for recipe
commands and limits).

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/applied-step-inspection.png"><img alt="Applied Formula-step inspection with projected_revenue highlighted, a pipeline row-count waterfall, Edit and Delete controls, and generated Polars code in a native Generated Code.py split editor tab" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/applied-step-inspection.png" width="960"></a>

_Inspect an applied step's changes, row-count waterfall, and scoped Polars code in the native split tab._

## Use notebook data

Run the cell that creates your dataframe, choose **Open in Open Wrangler** from the notebook toolbar, and pick the
variable. Dataframe outputs also show an inline preview with an **Open in Open Wrangler** button, and the side bar's
**Data Sources** view lists the Python and R dataframes it finds.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/notebook-pandas.png"><img alt="A Pandas dataframe previewed inline below a notebook cell, with Rows, Previous and Next controls and an Open in Open Wrangler button" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/notebook-pandas.png" width="960"></a>

_A notebook output previews the dataframe inline and opens it in the full workbench._

Pandas and Polars dataframes support the same viewing and cleaning workflow as files, and the generated code uses the
same library. The code defines a cleaning function: load the next input with the same engine and columns, then call
`result = clean_data(next_frame)`. DuckDB plans with Custom Code or SQL query also take the input's connection,
`clean_data(next_frame, connection=con)`, and their Custom Code must return a result derived from `df`.

- **DuckDB relations** support native cleaning, generated code and export, except Custom Code. Opening one captures
  its full result and asks for its connection; keep that connection open, and commit or roll back any open
  transaction before cleaning or exporting.
- **Polars LazyFrames** and lazy Custom Code results are collected in full to keep row identities stable, so they must
  fit in memory.

The [capture requirements](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#sessions-and-generated-code)
list the memory and storage cost of each capture.

## Work with R

Open Wrangler works in R directly, with no conversion through Python. Base `data.frame`, tibble and `data.table`
objects in IRkernel notebooks, local R files, and `.R`, `.Rmd`, and `.qmd` documents are supported in desktop VS Code
on Linux, macOS and Windows. Preview steps, inspect the history, and copy, save or insert the generated R.

Choose **R · base**, **R · dplyr**, **R · data.table** or **R · collapse** for cleaning and generated code, either in
the engine picker or with `openWrangler.defaultRLibrary`. The package must be installed in the R environment that owns the dataframe. Custom
Code can call any installed package and return a base `data.frame`, tibble or `data.table`.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/notebook-r-editing.png"><img alt="An R Group and aggregate draft with regional totals, draft review chips, cleaning history, and generated R in a native Generated Code.R split editor tab" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/notebook-r-editing.png" width="960"></a>

_Grouped R results alongside the draft review, cleaning history, and generated R code in the native split editor tab._

**R local files and documents (Stable).** Choose R in the engine picker (or set `openWrangler.defaultBackend` to `r`)
to open CSV, TSV, Parquet, JSONL/NDJSON, Excel, RDS/RData, SPSS, Stata, SAS, or SQLite tables with `Rscript` alone, or
run `.R`, `.Rmd`, and `.qmd` documents directly on Linux, macOS, and Windows. When an optional format package (such as
`arrow`, `readxl`, `haven`, or `RSQLite`) is missing, the file view offers **Install required packages**.

R displays nanosecond Parquet timestamps, list columns, and flat struct records, and supports **Explode list** and
**Extract struct fields**. See the
[native R support guide](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#native-r-support)
for per-library operation coverage, optional packages, and
[timestamp limits](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#frames-cleaning-and-export-limits).

R terminal dataframe sessions on Linux remain Preview, and Cursor support is experimental.

## Supported dataframes

| Dataframe or source                                                 | View                   | Cleaning and generated code                                               | Data export                                                  |
| ------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Pandas files and live dataframes                                    | Yes                    | Pandas Python                                                             | CSV, Parquet, JSON Lines, Excel, Feather                     |
| Polars files and live dataframes                                    | Yes                    | Polars Python                                                             | CSV, Parquet, JSON Lines, Excel, Feather                     |
| Arrow IPC and Feather files (`.arrow`, `.feather`)                  | Yes                    | Supported operations, Pandas or Polars Python                             | CSV, Parquet, JSON Lines, Excel, Feather                     |
| DuckDB CSV / TSV / Parquet / JSONL (experimental)                   | Yes                    | Supported operations, DuckDB Python                                       | CSV, Parquet, JSON Lines, Excel, Feather                     |
| DuckDB database tables and views (experimental)                     | Yes                    | Unavailable                                                               | Unavailable                                                  |
| SQLite tables (read-only)                                           | Yes                    | Unavailable                                                               | Unavailable                                                  |
| DuckDB notebook relations                                           | Yes                    | Supported operations (except Custom Code and Explode list), DuckDB Python | CSV, Parquet, JSON Lines, Excel, Feather                     |
| R files, documents, live dataframes, and R ecosystem files          | Yes                    | Supported operations, native R                                            | CSV, Parquet, JSON Lines, Excel, Feather, with limits        |
| Local dataset folders and portable globs (Parquet, CSV, TSV)        | Yes                    | Supported operations in Polars, DuckDB, or native R                       | CSV, Parquet, JSON Lines, Excel, Feather outside the dataset |
| Local Delta Lake and Apache Iceberg directories (read-only)         | Yes                    | Unavailable                                                               | Unavailable                                                  |
| Remote `https://`, `s3://`, and `gs://` sources (opt-in, read-only) | Yes (Polars or DuckDB) | Unavailable                                                               | Unavailable                                                  |

**Database Explorer** and **Open Wrangler: Open DuckDB Table** browse local DuckDB and SQLite databases, their
schemas, tables, views, and row counts. DuckDB tables and views can be natural-joined with another table or view in
the same database, and a DuckDB view runs once when opened as a fixed copy of its rows. SQLite tables open read-only.
Close database viewers before writing to the database.

**Open Wrangler: Open Dataset Folder** and **Open Wrangler: Open Dataset by Glob** read a folder or relative pattern
of Parquet, CSV, or TSV files as one table. Polars scans the files with streaming execution, DuckDB applies the
configured memory cap and spills to temporary storage, and R uses `arrow::open_dataset`. Hive-partitioned Parquet
folders such as `year=*/month=*/*.parquet` add their partition columns automatically. Long reads report progress and
can be cancelled, and a slow Pandas read on a large file offers a one-click switch to Polars or DuckDB that keeps the
confirmed plan.

In the latest checked-in [release-preparation performance comparison](https://github.com/Matt17BR/openwrangler/blob/main/docs/performance/2026-12-24-release-preparation/review.md),
Open Wrangler Polars had the shortest median at every reported CSV endpoint. Open Wrangler Pandas had lower medians
than Data Wrangler for grid readiness, row-click response, and the amount profile at both sizes; its 100,000-row
three-header median was slightly higher. The report also covers native R, an 11,674,495-row Parquet heavy-load check
across Polars, DuckDB, Pandas, and native R including bounded Compare and Data Health paths, the standalone runtime
benchmark, and the limits of its fixtures.

## Compatibility and limits

- Use VS Code 1.106 or newer. Opening data, running code and exporting require Workspace Trust, so Open Wrangler stays
  inactive in Restricted Mode and Parquet and Excel files open in VS Code's own editor.
- Python workflows need Python 3.10 to 3.14. Open Wrangler names any missing packages before offering to install
  them.
- Windows Python notebooks need CPython 3.10.15, 3.11.10, 3.12.4 or a later patch, or any supported 3.13 or 3.14
  release, and the default per-user temporary directory.
- Other VS Code-based desktop editors have limited coverage. Browser-hosted editors are unsupported, and Remote SSH is
  not yet covered.

See [supported environments](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#supported-environments),
[file-reader and export limits](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#files-and-exports),
and [notebook runtime recovery](https://github.com/Matt17BR/openwrangler/blob/main/docs/architecture.md#notebook-kernel-terminal-and-document-provenance).
The [reference](https://github.com/Matt17BR/openwrangler/blob/main/docs/reference.md) lists commands, settings, and
operation parameters.

## Support and project

Browse the [product gallery](https://github.com/Matt17BR/openwrangler/blob/main/docs/media-gallery.md), the
[accessibility and keyboard guide](https://github.com/Matt17BR/openwrangler/blob/main/docs/accessibility.md), or the
[product roadmap](https://github.com/Matt17BR/openwrangler/blob/main/docs/product-roadmap.md). To contribute, see
[CONTRIBUTING.md](https://github.com/Matt17BR/openwrangler/blob/main/CONTRIBUTING.md). Report bugs in
[GitHub Issues](https://github.com/Matt17BR/openwrangler/issues), and follow
[SECURITY.md](https://github.com/Matt17BR/openwrangler/blob/main/SECURITY.md) for vulnerability reports.

Open Wrangler grew out of an appreciation for [Microsoft Data Wrangler](https://github.com/microsoft/vscode-data-wrangler)
and a desire to extend the idea as an open-source project. It was built independently, supports more dataframe
engines natively, and is not affiliated with Microsoft. Licensed under the
[MIT License](https://github.com/Matt17BR/openwrangler/blob/main/LICENSE).
