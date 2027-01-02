<p align="center">
  <img src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/assets/icon.png" width="128" height="128" alt="Open Wrangler logo">
</p>

<h1 align="center">Open Wrangler</h1>

Open Wrangler is a visual dataframe editor for VS Code and compatible editors. Open a file or a live notebook
dataframe, explore and clean it visually, and keep the generated Python or R code.

<p align="center">
  <a href="https://github.com/Matt17BR/openwrangler/releases/latest"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fapi.github.com%2Frepos%2FMatt17BR%2Fopenwrangler%2Freleases%2Flatest&amp;query=%24.tag_name&amp;label=stable&amp;color=blue" alt="Latest stable GitHub release"></a>
  <a href="https://github.com/Matt17BR/openwrangler/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Matt17BR/openwrangler/ci.yml?branch=main&amp;label=CI" alt="CI status"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=Matt17BR.openwrangler"><img src="https://img.shields.io/badge/VS%20Marketplace-install-blue" alt="Install from Visual Studio Marketplace"></a>
  <a href="https://open-vsx.org/extension/Matt17BR/openwrangler"><img src="https://img.shields.io/badge/Open%20VSX-install-blue" alt="Install from Open VSX"></a>
  <a href="https://github.com/Matt17BR/openwrangler/blob/main/LICENSE"><img src="https://img.shields.io/github/license/Matt17BR/openwrangler" alt="MIT license"></a>
</p>

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/workbench-explore.gif"><img alt="Animated Open Wrangler demo pinning revenue in the Schema Rail, comparing revenue and margin with a binned scatter, opening Data Health findings, switching a histogram to Log scale, and filtering by market" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/workbench-explore.gif" width="960"></a>

_Pin columns from the Schema Rail, compare numeric columns, check Data Health, switch histogram scale, and filter live._

Use the Schema Rail to scan column types, search wide tables, pin columns while scrolling, and spot missing values.
Numeric column headers show histograms with density curves, categorical headers expand from 2 to 5 top values, and
clicking a numeric column adds subtle inline value bars in the grid. Open **Inspector** for Linear or Log scales,
median and mean lines, one-click Quick Transforms, two-column **Compare** charts, and **Health** checks with quick
fixes. Jump to a row with `Ctrl+G`, search cells with `Ctrl+F`, combine filters, order sorts, and copy selections.

## Install

- **Stable:** [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=Matt17BR.openwrangler),
  [Open VSX](https://open-vsx.org/extension/Matt17BR/openwrangler), or the
  [latest GitHub release](https://github.com/Matt17BR/openwrangler/releases/latest).
- **Preview:** pick **Install Pre-Release Version** in your editor, or grab a
  [GitHub prerelease](https://github.com/Matt17BR/openwrangler/releases).
- **From source:** [build and install from main](https://github.com/Matt17BR/openwrangler/blob/main/CONTRIBUTING.md#build-and-install-from-source).

To install a downloaded `.vsix` file, open the Extensions view and choose **Views and More Actions > Install from
VSIX...**. See [CHANGELOG.md](https://github.com/Matt17BR/openwrangler/blob/main/CHANGELOG.md) for what changed in
each version.

## What you can do

- **Clean rows:** drop missing rows or duplicates, or flag repeated records with **Mark duplicates**.
- **Fill gaps:** fill missing values with a constant, a column or group statistic, a fallback column, forward or
  backward fill, or interpolation.
- **Organize columns:** select, drop, rename, clone, and cast one or more columns at once.
- **Clean text and categories:** trim whitespace, find and replace (`Ctrl+H`), change case, split, extract with regex,
  and encode categories.
- **Bin numeric values:** split a numeric column into equal-width, quartile, decile, or custom bins while previewing
  cut lines right on its histogram.
- **Inspect nested data:** open a tree drawer for Struct and List cells and click a field or item to start **Extract
  struct fields** or **Explode list**.
- **Query with SQL:** run read-only `SELECT` or `WITH` queries over `df`, workspace files, or database tables in DuckDB
  or Polars with column completion and native SQL codegen.
- **Compare and check data health:** open **Inspector** for two-column charts (binned scatter, grouped boxplots,
  contingency heatmaps) and **Health** checks for whitespace, mixed date formats, case issues, and outliers. Toggle
  numeric heatmaps or outlier highlights from column headers, right-click any cell for quick filters or replacements,
  and click any applied step to see its row-count waterfall and before/after histograms.
- **Calculate values:** build formulas, `CASE WHEN` expressions (**Expression column**), datetime transforms (extract,
  truncate, diff, add, timezone conversion), and **Window functions** (ranking, lag/lead, cumulative, rolling, percent
  change).
- **Create labels and flags:** build text or boolean columns with **Conditional column**.
- **Reshape and summarize:** pivot between long and wide tables, or group and aggregate values.
- **Combine files and tables:** match columns from another file with **Look up columns**, join a file or live dataframe
  with **Join tables**, or stack rows with **Append rows**. Drag and drop a supported file onto the grid to start an
  append or join right away.

**Transform by Example** infers a rule as you type example outputs, tells you when you have enough examples (or which
row to add next if two rules tie), and previews both the new column and the generated code inside the dialog. **Custom
Code** runs arbitrary code directly in your active engine. See the
[operation support guide](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#cleaning-operations)
for full engine coverage.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/operation-catalog.png"><img alt="The searchable cleaning-operation picker in Open Wrangler" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/operation-catalog.png" width="960"></a>

_Search or browse cleaning operations, then configure the step._

## From data to code

1. **Open a dataset.** Run **Open Wrangler: Open Sample Dataset** from the Command Palette (or the Data Sources welcome
   view) to try the built-in 12-row sample table right away, or choose **Open in Open Wrangler** on any CSV, TSV,
   Parquet, JSON array, JSONL/NDJSON (including `.gz` and `.zst` compressed text files), or Excel file. You can also
   copy a CSV, TSV, Markdown pipe table, or JSON array of objects and run **Open Wrangler: Open Table from Clipboard**.
2. **Preview a step.** Click **Add step**, pick **Drop missing rows** on **sales**, and click **Preview changes**.
   Paris and Prague drop out of the preview, leaving 10 rows. Check the diff and generated code, then click
   **Apply step** or **Discard**.
3. **Keep the result and code.** Copy the code, save it as a reusable function (**Export Generated Script**) or a
   standalone CLI script (**Export Runnable Script**), or insert it into the notebook or R document that opened the
   data. Exports always write to a new file so source files stay untouched.

For repeatable pipelines, save `.owplan.json` recipe files (**Export Recipe File (.owplan.json)** / **Open Recipe File
(.owplan.json)**) or export a parameterized `.ipynb` or Quarto `.qmd` report (**Export Cleaning Report**). Generated
`clean_data` functions in `.py`, `.R`, and notebook cells show an **Edit in Open Wrangler** CodeLens so you can reopen
the visual steps and update the code in place.

Parquet, Excel, Arrow IPC/Feather, RDS/RData, and SPSS/Stata/SAS files open in Open Wrangler by default (change this
any time with **Reopen Editor With...** or `workbench.editorAssociations`). CSV and TSV files show an inline import
options bar (delimiter, header, skip rows, decimal separator, NA values, comments, row limit), and multi-sheet Excel
workbooks show sheet tabs along the bottom bar. Browse local DuckDB and SQLite databases in **Database Explorer**, open
local **Delta Lake** and **Apache Iceberg** folders in Polars or DuckDB, or enable `openWrangler.allowRemoteSources` in
trusted workspaces for read-only `https://`, `s3://`, and `gs://` URLs.

Files open in Editing mode unless `openWrangler.fileStartMode` is set to `viewing`, and editable files can switch
between Viewing and Editing in place (clicking any Quick Transform, cell action, or **Promote** button promotes a
Viewing tab to Editing automatically). When a watched file or notebook variable changes while no cleaning steps are
active, Open Wrangler refreshes the view in place and shows a row/column delta pill with a **Freeze snapshot** toggle;
when steps exist, a banner offers one-click **Reload & replay plan** or **Refresh variable**. Confirmed file plans are
also remembered per file so you can restore them when reopening the same file. Switch a file between Pandas, Polars,
DuckDB, and R from the toolbar engine picker at any time; Open Wrangler replays your confirmed steps in the new engine
and asks before dropping any step that engine doesn't support.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/workbench-clean.gif"><img alt="Animated Open Wrangler demo teaching Transform by Example with live disambiguation, column and Polars code preview inside the dialog, applying the draft, and keeping generated Polars code in the Generated Code.py split editor" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/workbench-clean.gif" width="960"></a>

_Teach Transform by Example with live rule guidance, column preview, and Polars code preview, then apply the step and keep the generated code._

Viewing filters and sorts only change what you see in the grid. Click **Promote filters** or **Promote sort** in the
filter bar whenever you want to turn them into real cleaning steps.

## Review and revise your steps

Click any applied step in **Cleaning Steps** to inspect what it changed, then click **Show confirmed data** to return.
You can edit or delete earlier steps, or use **Undo** and **Redo**; later steps replay automatically so the grid and
generated code stay in sync.

Use **Open Another File with This Plan** to replay your steps on a different file, or save reusable workspace plans
with **Save Plan as Recipe** and **Apply Recipe** (see the
[reference](https://github.com/Matt17BR/openwrangler/blob/main/docs/reference.md) for recipe commands and limits).

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/applied-step-inspection.png"><img alt="Applied Formula-step inspection showing market, market_upper, revenue, and projected_revenue side by side with a row-count waterfall, Edit and Delete controls, and generated Polars code in a split editor tab" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/applied-step-inspection.png" width="960"></a>

_Inspect an applied step's changes, row-count waterfall, and generated Polars code._

## Use notebook data

Run the cell that creates your dataframe, click **Open in Open Wrangler** in the notebook toolbar, and pick the
variable. Dataframe cell outputs also render an inline preview with an **Open in Open Wrangler** button, and the
**Data Sources** sidebar lists every Python and R dataframe in your active kernels.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/notebook-pandas.png"><img alt="A Pandas dataframe previewed inline below a notebook cell, with Rows, Previous and Next controls and an Open in Open Wrangler button" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/notebook-pandas.png" width="960"></a>

_Notebook outputs preview dataframes inline and open directly in the full workbench._

Pandas and Polars notebook dataframes support the same viewing and cleaning workflow as files, generating a
`clean_data(df)` function in the same library. DuckDB plans with Custom Code or SQL query also accept `connection=con`.

- **DuckDB relations** support native cleaning, code generation, and export (except Custom Code and Explode list). Keep
  the DuckDB connection open and commit or roll back open transactions before cleaning or exporting.
- **Polars LazyFrames** stay lazy on open and keep generated `clean_data(lf)` pipelines lazy when all steps support lazy
  execution (only plans with opaque Python UDFs collect once in memory).

See the
[capture notes](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#sessions-and-generated-code)
for details.

## Work with R

Open Wrangler runs directly in R, without converting through Python. Base `data.frame`, tibble, and `data.table`
objects work in IRkernel notebooks, local R files, and `.R`, `.Rmd`, and `.qmd` documents on Linux, macOS, and Windows.

Pick **R · base**, **R · dplyr**, **R · data.table**, or **R · collapse** in the toolbar engine picker (or via
`openWrangler.defaultRLibrary`) to control how steps run and what R code gets generated. Custom Code can call any
installed package and return a `data.frame`, tibble, or `data.table`.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/notebook-r-editing.png"><img alt="An R collapse Group and aggregate draft showing grouped regional totals beside the generated collapse R code in a split editor tab" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/notebook-r-editing.png" width="960"></a>

_Group and aggregate a live R dataframe and keep clean `collapse` code in the split editor._

To open CSV, TSV, Parquet, JSONL/NDJSON, Excel, RDS/RData, SPSS, Stata, SAS, or SQLite files using only `Rscript`,
choose R in the engine picker or set `openWrangler.defaultBackend` to `r`. If an optional package like `arrow`,
`readxl`, `haven`, or `RSQLite` is missing, Open Wrangler offers to install it for you. See the
[native R guide](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#native-r-support) for
per-library operation coverage.

R terminal dataframe sessions on Linux are Preview, and Cursor support is experimental.

## Supported dataframes

| Source                                                         | View                   | Cleaning and codegen                                 | Export                                   |
| -------------------------------------------------------------- | ---------------------- | ---------------------------------------------------- | ---------------------------------------- |
| Pandas files and live dataframes                               | Yes                    | Pandas Python                                        | CSV, Parquet, JSONL, Excel, Feather      |
| Polars files and live dataframes                               | Yes                    | Polars Python                                        | CSV, Parquet, JSONL, Excel, Feather      |
| Arrow IPC and Feather (`.arrow`, `.feather`)                   | Yes                    | Pandas or Polars Python                              | CSV, Parquet, JSONL, Excel, Feather      |
| DuckDB CSV / TSV / Parquet / JSON / JSONL                      | Yes                    | DuckDB Python                                        | CSV, Parquet, JSONL, Excel, Feather      |
| DuckDB tables and views                                        | Yes                    | Read-only                                            | Read-only                                |
| SQLite tables (read-only)                                      | Yes                    | Read-only                                            | Read-only                                |
| DuckDB notebook relations                                      | Yes                    | DuckDB Python (no Custom Code or Explode list)       | CSV, Parquet, JSONL, Excel, Feather      |
| R files, documents, live dataframes, RDS/RData, SPSS/Stata/SAS | Yes                    | Native R (`base`, `dplyr`, `data.table`, `collapse`) | CSV, Parquet, JSONL, Excel, Feather, RDS |
| Local dataset folders and globs (Parquet, CSV, TSV)            | Yes                    | Polars, DuckDB, or native R                          | CSV, Parquet, JSONL, Excel, Feather, RDS |
| Local Delta Lake and Apache Iceberg folders                    | Yes                    | Read-only                                            | Read-only                                |
| Remote `https://`, `s3://`, and `gs://` URLs (opt-in)          | Yes (Polars or DuckDB) | Read-only                                            | Read-only                                |

Use **Database Explorer** to browse local DuckDB and SQLite tables, views, and row counts (close open database viewers
before writing to the database). Use **Open Wrangler: Open Dataset Folder...** or **Open Wrangler: Open Dataset by
Glob...** to read multi-file Parquet, CSV, or TSV folders as one table, including Hive-partitioned Parquet folders
(`year=*/month=*`). Long reads can be cancelled, and slow Pandas reads on large files offer a one-click switch to
Polars or DuckDB.

## Performance

Measured in desktop VS Code on Open Wrangler v2.9.0 against Microsoft Data Wrangler 1.24.3 (medians of 3 runs on
6-column CSVs):

| Dataset   | Engine                  | Grid ready | Column profile |
| --------- | ----------------------- | ---------: | -------------: |
| 100k rows | Open Wrangler (Polars)  |     0.59 s |         1.00 s |
| 100k rows | Open Wrangler (Pandas)  |     0.98 s |         1.34 s |
| 100k rows | Microsoft Data Wrangler |     1.10 s |         1.70 s |
| 1M rows   | Open Wrangler (Polars)  |     0.67 s |         1.34 s |
| 1M rows   | Open Wrangler (Pandas)  |     1.01 s |         1.40 s |
| 1M rows   | Microsoft Data Wrangler |     1.70 s |         2.22 s |

On an 11.7M-row Parquet file, Polars opens the grid in 0.69 s and DuckDB in 0.73 s. See the
[v2.9 benchmark notes](https://github.com/Matt17BR/openwrangler/blob/main/docs/performance/2026-12-24-release-preparation/review.md)
for native R numbers, memory usage, and test setup.

## Requirements and limits

- **VS Code 1.96 or newer.** Workspace Trust is required before opening files, running code, or exporting (Open
  Wrangler stays inactive in Restricted Mode).
- **Python 3.10 or newer** for Python engines. Missing packages are listed before Open Wrangler offers to install them.
  On Windows, notebooks need CPython 3.10.15+, 3.11.10+, 3.12.4+, or 3.13+.
- **R 4.x** for native R workflows (no hard R version ceiling; CI tests R 4.4 and the current R release).
- Other VS Code-based desktop editors have limited coverage. Browser-hosted editors and Remote SSH are not yet
  supported.

See [supported environments](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#supported-environments),
[file and export limits](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#files-and-exports),
and the [command and settings reference](https://github.com/Matt17BR/openwrangler/blob/main/docs/reference.md).

## More links

- [Product gallery](https://github.com/Matt17BR/openwrangler/blob/main/docs/media-gallery.md)
- [Accessibility and keyboard shortcuts](https://github.com/Matt17BR/openwrangler/blob/main/docs/accessibility.md)
- [Roadmap](https://github.com/Matt17BR/openwrangler/blob/main/docs/product-roadmap.md)
- [Contributing](https://github.com/Matt17BR/openwrangler/blob/main/CONTRIBUTING.md)
- [Issues](https://github.com/Matt17BR/openwrangler/issues) and
  [Security](https://github.com/Matt17BR/openwrangler/blob/main/SECURITY.md)

Open Wrangler was inspired by [Microsoft Data Wrangler](https://github.com/microsoft/vscode-data-wrangler) and built
independently as an open-source project with native Pandas, Polars, DuckDB, and R support. It is not affiliated with
Microsoft. MIT licensed ([LICENSE](https://github.com/Matt17BR/openwrangler/blob/main/LICENSE)).
