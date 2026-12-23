<p align="center">
  <img src="https://raw.githubusercontent.com/Matt17BR/openwrangler/9fc096eabb1d0b5c0a66c3371a2a8ff8ce40de22/assets/icon.png" width="128" height="128" alt="Open Wrangler logo">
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
values, and selecting a numeric column reveals subtle inline value bars in the grid. Open **Column profiles** for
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
- **Inspect nested values:** open a tree drawer for Struct and List cells and click a field or item to start Extract
  Struct Fields or Explode List.
- **Query with SQL:** open the **SQL** scratchpad in DuckDB or Polars sessions to write one read-only `SELECT` or
  `WITH` statement over `df`, workspace files, or connection tables, use schema-aware `df.` column completion, preview
  the result as a paginated grid and cleaning step, and keep native SQL generated code. SQL queries require Workspace
  Trust, and `PRAGMA`, `COPY`, DDL, DML, and administrative statements are blocked.
- **Compare and profile:** open **Column profiles** to compare two columns with a binned scatter grid, grouped boxplot
  summaries, or a categorical contingency heatmap over a bounded sample of up to 50,000 rows, and open **Health** for
  data-quality findings with one-click draft step staging. Toggle per-column numeric heatmaps and outlier highlights
  from column headers, right-click cells for Filter to value, Exclude value, Replace all occurrences, Split column on
  delimiter, or Use value in Transform by Example, and select a cleaning step to inspect its row-count waterfall,
  null-rate shifts, and overlaid before and after distributions.
- **Calculate values:** write formulas or typed expressions with arithmetic, math and text functions, and multi-branch `CASE WHEN` logic in **Expression column**; rank with ties, scale and round one or more numeric columns, format dates, extract datetime parts, truncate timestamps, measure date differences, add intervals, and convert timezones; or calculate ordered partition-aware ranking, lag, lead, cumulative, rolling, change, and group-share values in **Window function**.
- **Create labels and flags:** build Text or Boolean results with **Conditional column**.
- **Reshape and summarize:** pivot between long and wide tables, or group rows and aggregate values.
- **Combine files:** add columns from another CSV, TSV, Parquet or JSON Lines file by matching keys with **Look up
  columns**, join another file or live dataframe with **Join tables**, or stack rows with **Append rows**. Drop a
  supported file onto the grid to choose **Append rows** or **Join tables** with that file selected.

**Transform by Example** learns a rule from your input and output examples. Enter examples in a table, with inputs
typed from each source column and a Text, Number, or Boolean output selector, and use Null when a value is missing.
For a new step, inputs pre-fill from current page rows, and you can pick another row or edit the examples as JSON before
filling the outputs. Preview applies the rule to other rows and Draft review shows the inferred rule with column chips
and any ambiguity warning. **Custom Code** runs your own code in the
dataframe's engine. Operations and fill methods vary by engine and column type; see
the [operation support guide](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#cleaning-operations).

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/operation-catalog.png"><img alt="The searchable cleaning-operation picker in Open Wrangler" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/operation-catalog.png" width="960"></a>

_Search or browse cleaning operations, then configure the selected step._

## From data to code

1. **Open a source.** Save the [four-row sample CSV](https://raw.githubusercontent.com/Matt17BR/openwrangler/main/fixtures/sample.csv)
   in your workspace and choose **Open in Open Wrangler** from Explorer, an editor tab, or the editor toolbar. TSV,
   Parquet, JSONL/NDJSON, and Excel files open the same way.
2. **Preview a change.** Choose **Add step**, then **Drop missing rows** on **sales**, then **Preview changes**. Paris
   disappears from the draft, leaving Milan, Rome, and Berlin. Review the changed values and generated code, then
   choose **Apply step** or **Discard**.
3. **Keep the result and code.** Copy the code, save it with **Open Wrangler: Export Generated Script**, or insert it
   into the notebook or R document that opened the data. For a file session, **Open Wrangler: Export Runnable Script**
   saves a standalone Python or R script that takes input and output paths and chooses CSV, Parquet, JSON Lines,
   Excel, or Feather from the output extension; supported inputs are CSV, TSV, Parquet, JSON Lines, and Excel. A simple
   one-step CSV or Parquet script stays compact, with extra helpers only when the schema needs them. Cleaned data and
   scripts export to a new destination, so the source is never overwritten.

For repeatable pipelines, **Open Wrangler: Export Recipe File (.owplan.json)** writes a committable versioned plan, and
**Open Wrangler: Open Recipe File (.owplan.json)** validates a shared recipe and prompts for its typed parameters such
as dates, regions, or numeric thresholds. **Open Wrangler: Export Cleaning Report** saves a parameterized `.ipynb`
notebook or Quarto `.qmd` report with the cleaning plan, data quality summary, and generated code. Generated `clean_data`
blocks in `.py`, `.R`, and `.ipynb` or interactive notebook cells show a zero-clutter **Edit in Open Wrangler** CodeLens without metadata
comments: choose it to reopen the visual steps and update the block in place. You can also link a block to a workspace
recipe with `# openwrangler:recipe=<relative>.owplan.json`. Quarto `.qmd` and R Markdown `.Rmd` documents are outside the CodeLens scope even though their R chunks can run through Open Wrangler.

Parquet, Excel, Arrow IPC/Feather, RDS/RData, and SPSS/Stata/SAS files open in Open Wrangler by default. To use another editor for a file type, choose **Reopen Editor With...**, then **Configure default editor**, or add a `workbench.editorAssociations` entry such as `"*.parquet": "default"`.

Browse local DuckDB and SQLite databases in the **Database Explorer** to inspect schemas, tables, views, and row counts, open tables read-only, or join two DuckDB tables on matching columns. Local **Delta Lake** and **Apache Iceberg** table directories open read-only in Polars or DuckDB when their installed extensions are available. In trusted workspaces, enable `openWrangler.allowRemoteSources` to open read-only `https://`, `s3://`, or `gs://` Parquet, CSV, or TSV URLs with Polars or DuckDB. Remote sessions are never saved to workspace storage and URLs are redacted from diagnostics.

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

**Open Wrangler: Open Another File with This Plan** repeats the confirmed steps on another file with the same columns,
in any order. If a column was renamed, Open Wrangler asks which column replaces it. The new tab stays a preview until
you choose **Keep plan**, and neither file changes. Plans with Custom Code, SQL queries, or an unfinished draft can't be
copied.

**Open Wrangler: Save Plan as Recipe** keeps a confirmed built-in file plan in workspace storage without its source
path, import options, data, Custom Code, or SQL queries. **Open Wrangler: Apply Recipe** opens another file or previews
the recipe on the active file through the same column matching flow, using the active or configured engine when every
step supports it and offering a choice between compatible Python engines while keeping R libraries intact. **Open
Wrangler: Rename Recipe** renames a saved recipe, and **Open Wrangler: Delete Recipe** removes one. Saving with an
existing recipe name offers to update that recipe or choose another name. Up to 50 recipes and 256 KiB total are stored
per workspace, and applying requires Workspace Trust.

<a href="https://github.com/Matt17BR/openwrangler/blob/main/docs/images/readme/gallery/applied-step-inspection.png"><img alt="Applied Formula-step inspection with projected_revenue highlighted, a pipeline row-count waterfall, Edit and Delete controls, and generated Polars code in a native Generated Code.py split editor tab" src="https://raw.githubusercontent.com/Matt17BR/openwrangler/main/docs/images/readme/gallery/applied-step-inspection-detail.png" width="735"></a>

_Inspect an applied step's changes, pipeline row-count waterfall, and scoped code in the native Generated Code.py split tab without changing the confirmed data or viewing filters._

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

**R local files and documents (Stable).** Choose R in the engine picker, or set `openWrangler.defaultBackend` to `r`, to open CSV, TSV, Parquet, JSONL/NDJSON, Excel, RDS, RData, SPSS, Stata, SAS, or SQLite table sources with Rscript alone. Direct `.R`, `.Rmd`, and `.qmd` document runs are Stable on Linux, macOS, and Windows. Auto also uses R when no compatible Python engine is available. R loads the whole file into memory. Parquet and Feather need `arrow` (Parquet also uses `nanoparquet` for metadata and zero-column exports), exact timestamps need `clock`, Excel input needs `readxl`, Excel export needs `writexl`, JSON Lines export needs `jsonlite`, SPSS/Stata/SAS input needs `haven`, and SQLite tables need `RSQLite`. If a package is missing, the file view offers **Install required packages**.

R shows nanosecond and time-zone-free Parquet timestamps exactly, and displays homogeneous list columns and flat
records. Use **Explode List** or **Extract Struct Fields** to turn nested values into exportable columns. The
[native R support guide](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#native-r-support)
lists the operations each library supports, including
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
| DuckDB notebook relations                                           | Yes                    | Supported operations (except Custom Code and Explode List), DuckDB Python | CSV, Parquet, JSON Lines, Excel, Feather                     |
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
