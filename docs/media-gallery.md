# Product gallery

Open Wrangler targets VS Code and editors based on it. These scenes use generated business data and show the product
in VS Code, with Cursor as one concrete compatibility example. Dataset sizes in the images describe the example, not
a row or column limit.

[Demos](#interactive-demos) · [Workbench](#grid-and-sidebar) · [Files](#file-entry-points) ·
[Explore](#filters-profiles-sorts-and-column-search) · [Analytics](#compare-and-data-health) ·
[Clean](#cleaning-drafts-and-history) · [Joins and SQL](#joins-and-sql) ·
[Export](#export-code-and-cleaned-data) · [Notebooks](#notebook-dataframes) ·
[R](#r-notebooks-and-documents) · [Editors](#editor-and-theme-support)

## Interactive demos

<a href="images/readme/workbench-explore.gif"><img alt="Animated Open Wrangler demo pinning revenue in the Schema Rail, comparing revenue and margin with a binned scatter, opening Data Health findings, switching a histogram to Log scale, and filtering by market" src="images/readme/workbench-explore.gif" width="960"></a>

Select a numeric column in the Schema Rail to show subtle inline value bars, pin it in place while the grid scrolls,
open **Column profiles** to compare two columns on demand and scan **Health** findings, toggle histogram scale between
**Linear** and **Log**, and click a category to filter the grid live.

<a href="images/readme/workbench-clean.gif"><img alt="Animated Open Wrangler demo teaching Transform by Example in an editable examples table, previewing the new segment_code column in the Schema Rail and Floating Draft Action Dock, applying, and keeping generated Polars code in the native Generated Code.py split editor tab" src="images/readme/workbench-clean.gif" width="960"></a>

Teach **Transform by Example** in the editable examples table, preview the new column with its `+NEW` Schema Rail badge
and **Floating Draft Action Dock**, apply the step, and review the generated Polars Python code in the native
**Generated Code.py** split editor tab.

## Grid and sidebar

<a href="images/readme/explore.png"><img alt="Open Wrangler in VS Code with a Polars dataframe, column summaries, Column profiles with Compare and Health tabs, Quick transforms, and native Activity Bar views" src="images/readme/explore.png" width="960"></a>

The workbench places the collapsible Schema Rail, data grid with completeness bars and fitted density curves,
actionable **Column profiles** inspector with **Compare**, **Health**, and **Quick transforms**, and native Activity
Bar views together.

<a href="images/readme/gallery/sidebar-overview.png"><img alt="Operations, Summary, Filters and Sorts, and Cleaning Steps beside a dataframe draft" src="images/readme/gallery/sidebar-overview.png" width="960"></a>

Native views hold operation shortcuts, summary, viewing state, and cleaning history beside the grid. The Schema Rail
shows column types, search, completeness bars, and `+NEW` draft badges for added columns; it yields
automatically below 1340px when **Column profiles** opens so the grid stays roomy. Open sidebars and the native
**Generated Code** split editor reduce the data area, so smaller windows require scrolling or panel resizing. Viewing
filters and sorts remain separate from cleaning steps.

## File entry points

<table>
  <tr>
    <td width="62%"><a href="images/readme/gallery/file-explorer-action.png"><img alt="Opening a CSV in Open Wrangler from the VS Code Explorer context menu" src="images/readme/gallery/file-explorer-action-detail.png" width="920"></a></td>
    <td width="38%"><a href="images/readme/gallery/tab-context-menu.png"><img alt="Opening the active CSV in Open Wrangler from its editor-tab menu" src="images/readme/gallery/tab-context-menu.png" width="540"></a></td>
  </tr>
  <tr>
    <td>Use the Explorer context menu to open CSV, TSV, Parquet, JSONL, NDJSON, or Excel files.</td>
    <td>Use the editor-tab menu when the file is already open.</td>
  </tr>
</table>

<a href="images/readme/gallery/file-title-action.png"><img alt="The branded Open in Open Wrangler action in a CSV editor title bar" src="images/readme/gallery/file-title-action.png" width="960"></a>

The editor-title action is the shortest route when the source is already open. CSV and TSV inputs infer delimiter,
encoding, quote style, and header automatically. **Import options** is an explicit override for unusual sources.

<a href="images/readme/gallery/import-options.png"><img alt="Import options starting from the detected configuration for a semicolon-delimited CSV" src="images/readme/gallery/import-options.png" width="960"></a>

## Filters, profiles, sorts, and column search

<a href="images/readme/filter-result.png"><img alt="A Polars file session filtered to 14,287 Benelux rows with Filter and Clear in Column profiles and matching native sidebar state" src="images/readme/filter-result.png" width="960"></a>

Click a column header or Schema Rail entry to select it (numeric columns render subtle inline value bars), drag a
categorical header profile handle to show 2 to 5 top values, or click a category or histogram bin to filter. Numeric
histograms include fitted density curves, and **Column profiles** adds **Linear** and **Log** scale controls, median
and mean markers, and one-click **Quick transforms**. The grid, profiles, and Filters / Sorts view stay synchronized.
Above the grid, each active rule can be removed, the latest filter can be undone, or all filters can be cleared without
changing the source.

<table>
  <tr>
    <td width="50%"><a href="images/readme/gallery/histogram-hover.png"><img alt="Revenue column profile with Counts and % controls and a focused bin showing 20,173.8295 to 21,356.683: 398 rows" src="images/readme/gallery/histogram-hover.png" width="448"></a></td>
    <td width="50%"><a href="images/readme/gallery/sort-priority.png"><img alt="Two ordered sorts with priority, reorder, edit, and remove controls" src="images/readme/gallery/sort-priority.png" width="448"></a></td>
  </tr>
  <tr>
    <td>Counts / % is shared by header summaries and Column profiles. Focus a histogram bin to see its range, row count, and percentage.</td>
    <td>Reorder sort keys, change their direction and null placement, or remove them.</td>
  </tr>
</table>

When a categorical profile has more entries than fit in its summary, **More values…** opens the searchable value
list without running the profile again.

<a href="images/readme/gallery/column-search-wide.png"><img alt="Searching to the final result in a 417-column synthetic dataframe" src="images/readme/gallery/column-search-wide-detail.png" width="540"></a>

Column search reaches the complete schema and keeps type icons, full names, and keyboard navigation available even
for very wide dataframes.

## Compare and data health

<a href="images/readme/gallery/compare-columns.png"><img alt="Column profiles Compare tab showing revenue and margin in a binned scatter with 600 pairs, Pearson r 0.910, and Spearman rho 0.919" src="images/readme/gallery/compare-columns.png" width="960"></a>

**Compare** charts two columns over the current view using bounded server-side aggregates. Numeric pairs show a
12 by 12 binned scatter with Pearson and Spearman correlation, categorical and numeric pairs show grouped boxplots,
and categorical pairs show a contingency heatmap. Results state when statistics use a bounded sample of up to
50,000 rows.

<a href="images/readme/gallery/data-health.png"><img alt="Data Health tab listing 10 findings across 600 rows for analytics-health.csv, including leading or trailing whitespace, case inconsistency, and mixed date formats with examples and Stage draft step actions" src="images/readme/gallery/data-health.png" width="960"></a>

**Health** combines findings derived from existing column summaries with on-demand bounded value-pattern checks for
mixed date formats, whitespace, case inconsistencies, and extreme outliers. Each finding shows examples and can stage
a draft cleaning step. Python engines provide Compare and Health; native R hides both tabs.

## Cleaning drafts and history

<a href="images/readme/gallery/operation-catalog.png"><img alt="The grouped Open Wrangler cleaning-operation catalog" src="images/readme/gallery/operation-catalog.png" width="960"></a>

Search or browse operations, including text splitting, regular-expression extraction, Pivot longer and Pivot wider,
custom code, and transformations inferred from examples.

<a href="images/readme/gallery/operation-configuration.png"><img alt="Filling missing revenue values with the mean for each market and segment, using the full dialog width" src="images/readme/gallery/operation-configuration-detail.png" width="780"></a>

Configure the selected operation at full dialog width. **Choose operation** restores the catalog without clearing
unfinished fields.

<a href="images/readme/workflow.png"><img alt="A Polars formula draft with ordered viewing sorts, highlighted added values, Apply and Discard, and generated Polars code in a native Generated Code.py split editor tab" src="images/readme/workflow.png" width="960"></a>

Every operation follows draft -> preview -> apply or discard. During preview, the **Floating Draft Action Dock** keeps
**Apply step** and **Discard** anchored at the bottom of the grid while the Schema Rail marks added columns
(`+NEW`). The visible result and executable engine-native code are available in the native **Generated Code** split
editor tab before a step joins the plan.

<table>
  <tr>
    <td width="50%"><a href="images/readme/gallery/latest-step-edited.png"><img alt="Cleaning Steps after editing the latest formula while retaining the earlier uppercase step" src="images/readme/gallery/latest-step-edited-detail.png" width="448"></a></td>
    <td width="50%"><a href="images/readme/gallery/latest-step-undone.png"><img alt="Cleaning Steps after undoing the formula while retaining the earlier uppercase step" src="images/readme/gallery/latest-step-undone-detail.png" width="448"></a></td>
  </tr>
  <tr>
    <td>Editing the latest step updates that history entry instead of adding a duplicate.</td>
    <td>Undo removes the latest step without clearing the rest of the plan, filters, or sorts.</td>
  </tr>
</table>

<a href="images/readme/gallery/applied-step-inspection.png"><img alt="Applied Formula-step inspection with projected_revenue highlighted, a pipeline row-count waterfall, Edit and Delete controls, and generated Polars code in a native Generated Code.py split editor tab" src="images/readme/gallery/applied-step-inspection-detail.png" width="735"></a>

Inspect an applied step's changes, pipeline row-count waterfall, and scoped code in the native **Generated Code.py**
split tab, then edit or delete that step or return to confirmed data. Copy or save the displayed code; cleaned-data
export uses all applied steps and excludes viewing filters and sorts. Open the full image to see the workbench and
generated code side by side.

<table>
  <tr>
    <td width="55%"><a href="images/readme/gallery/by-example-table.png"><img alt="Transform by Example editable examples table with account_code inputs and DE and SE outputs, Null toggles, and add, reorder, and remove controls" src="images/readme/gallery/by-example-table.png" width="660"></a></td>
    <td width="45%"><a href="images/readme/gallery/by-example-preview.png"><img alt="Previewing the learned country-code transformation on unseen values" src="images/readme/gallery/by-example-preview-detail.png" width="540"></a></td>
  </tr>
  <tr>
    <td>Enter exact input and output examples in the editable table with typed cells, Null toggles, and add, reorder, and remove controls.</td>
    <td>Preview the inferred transformation on unseen rows before applying it.</td>
  </tr>
</table>

## Joins and SQL

<a href="images/readme/gallery/join-tables.png"><img alt="Join tables dialog configured for a left join against live dataframe customer_directory on the market key, adding account_manager as a new column" src="images/readme/gallery/join-tables.png" width="960"></a>

**Join tables** matches typed keys with inner, left, right, full, semi, or anti joins against another CSV, TSV,
Parquet, JSON Lines file, or live dataframe. Up to 8 key pairs and 64 right columns can be configured, and draft
preview warnings report match rate, unmatched rows, fan-out, and duplicate right keys.

<a href="images/readme/gallery/sql-scratchpad.png"><img alt="SQL query dialog with a read-only Polars SELECT statement grouping analytics by market and ordering by average revenue" src="images/readme/gallery/sql-scratchpad.png" width="960"></a>

**SQL query** opens a first-class read-only SQL scratchpad for DuckDB and Polars sessions. Write one `SELECT` or
`WITH` statement over `df`, workspace files, or connection tables, complete `df.` column names from the schema, and
preview the paginated result before applying it as a cleaning step. Write and administrative statements require
Workspace Trust.

## Export code and cleaned data

<table>
  <tr>
    <td width="50%"><a href="images/readme/gallery/export-script.png"><img alt="Generated native Polars cleaning code saved as a Python script" src="images/readme/gallery/export-script-detail.png" width="960"></a></td>
    <td width="50%"><a href="images/readme/gallery/export-data.png"><img alt="A cleaned CSV exported separately and opened in VS Code" src="images/readme/gallery/export-data-detail.png" width="960"></a></td>
  </tr>
  <tr>
    <td>Copy generated code or save it as a reusable or runnable Python or R script. Notebook sessions and Open Wrangler-managed R documents can also insert it into the source that opened the dataframe.</td>
    <td>Pandas, Polars, DuckDB, and local R editing sessions can export cleaned data without overwriting the source. Formats include CSV, Parquet, JSON Lines, Excel, and Feather. Parquet supports snappy, zstd, or gzip compression, and R uses Arrow for Parquet and Feather data and preserves exact clock timestamps.</td>
  </tr>
</table>

## Notebook dataframes

<a href="images/readme/gallery/notebook-variable-picker.png"><img alt="Notebook variable picker labeling DuckDB, Pandas, and Polars variables by engine and dataframe type" src="images/readme/gallery/notebook-variable-picker-detail.png" width="602"></a>

The notebook picker labels each live variable by engine and dataframe type. Generated code can be inserted into the
notebook that opened the dataframe.

<table>
  <tr>
    <td width="50%"><a href="images/readme/notebook-pandas.png"><img alt="A Pandas dataframe previewed inline in a VS Code notebook" src="images/readme/gallery/notebook-pandas-detail.png" width="698"></a></td>
    <td width="50%"><a href="images/readme/gallery/notebook-polars.png"><img alt="A native Polars notebook session with priority, renewal_date, account_status, and double_units columns, a formula draft in the Floating Draft Action Dock, and generated Polars code in a native Generated Code.py split editor tab" src="images/readme/gallery/notebook-polars-detail.png" width="884"></a></td>
  </tr>
  <tr>
    <td>Pandas outputs open as live Pandas dataframes.</td>
    <td>Polars dataframes stay native and generate Polars code in the native Generated Code.py split editor tab.</td>
  </tr>
  <tr>
    <td width="50%"><a href="images/readme/gallery/notebook-duckdb.png"><img alt="A native DuckDB relation with filtering, paging, profiles, and ordered sorts" src="images/readme/gallery/notebook-duckdb-detail.png" width="872"></a></td>
  </tr>
  <tr>
    <td>Experimental DuckDB relations stay native and never convert to another dataframe library.</td>
  </tr>
</table>

## R notebooks, files, and documents

R support is stable for ordinary base `data.frame`, tibble and `data.table` objects in IRkernel notebooks, local R
files, and direct `.R`, `.Rmd`, and `.qmd` document runs in desktop VS Code on Linux, macOS and Windows. R terminal
dataframe sessions remain Preview; Cursor remains experimental. [Support by entry path](feature-parity.md#native-r-support)
defines the qualified scope.

<a href="images/editor-acceptance/vscode-notebook-r-operations-dark.png"><img alt="Open Wrangler Data sources listing base data.frame, tibble, data.table, and collapse dataframes from IRkernel" src="images/editor-acceptance/vscode-notebook-r-operations-detail-dark.png" width="960"></a>

Data sources lists base `data.frame`, tibble, and `data.table` objects from the active IRkernel, including supported
collapse frames. Open Wrangler opens them without converting them to Python.

<a href="images/readme/gallery/r-quarto-variable-picker.png"><img alt="A rendered Quarto table beside the source document and Open Wrangler dataframe picker" src="images/readme/gallery/r-quarto-variable-picker-detail.png" width="960"></a>

For `.Rmd` and `.qmd` files, put the cursor in an enabled R or Python chunk and choose **Open in Open Wrangler**.
Open Wrangler runs only that chunk in its existing R or Python session, then lists the dataframes from that session.
This scene pairs the official Quarto preview with the dataframe picker; rendering remains separate from execution.

**Run R Document in Open Wrangler…** is the explicit all-R fallback for trusted `.R`, `.Rmd`, and `.qmd` files. It
runs a plain R file or the document's top-level R chunks in a separate Open Wrangler process and includes unsaved
changes. It does not replace the cursor-owned path for mixed R and Python documents.

<a href="images/editor-acceptance/vscode-notebook-r-dark.png"><img alt="An R data frame in Open Wrangler with filters, ordered sorts, and a revenue profile" src="images/editor-acceptance/vscode-notebook-r-dark.png" width="960"></a>

The workbench pages through the R object and supports filters, ordered sorts, value search, and column and dataset
profiles. Viewing changes do not alter the source object.

<a href="images/readme/gallery/notebook-r-editing.png"><img alt="An R Group and aggregate draft with regional totals, draft review chips, cleaning history, and generated R in a native Generated Code.R split editor tab" src="images/readme/gallery/notebook-r-editing.png" width="960"></a>

Editing follows the same draft, preview, code, and apply workflow as the Python engines. This example groups regional
orders and shows the changed data, draft review, cleaning history, and generated R in the native **Generated Code.R**
split editor tab before applying the step.

Generated R can be copied, saved as a script, or inserted into the notebook or R document that opened the dataframe.
See the [operation and command reference](reference.md) for the current R operation and export support.

Every R dataframe opens, including grouped and indexed dplyr and collapse frames, which open without their grouping or
index. R notebooks, local files, and direct document runs work on Linux, macOS, and Windows. Native R also reads
RDS, RDA/RData, SPSS, Stata, and SAS files into ordinary data frames, and opens SQLite tables read-only when `RSQLite`
is available.

## DuckDB nested and temporal values

<a href="images/readme/gallery/duckdb-rich-parquet.png"><img alt="A DuckDB Parquet source with decimal, time-zone, list, and struct columns" src="images/readme/gallery/duckdb-rich-parquet-detail.png" width="960"></a>

Decimal, time-zone-aware timestamp, list, and struct values remain typed through the grid and summaries.

## Editor and theme support

<table>
  <tr>
    <td width="50%"><a href="images/readme/gallery/cursor-explore.png"><img alt="Open Wrangler running in Cursor" src="images/readme/gallery/cursor-explore.png" width="960"></a></td>
    <td width="50%"><a href="images/readme/gallery/high-contrast-explore.png"><img alt="Open Wrangler in a high-contrast theme with the operations sidebar, orders grid, and revenue profile outlined in cyan" src="images/readme/gallery/high-contrast-explore.png" width="960"></a></td>
  </tr>
  <tr>
    <td>Open Wrangler is built for VS Code. Cursor is one tested Linux compatibility example that covers representative grid, cleaning, export, and recovery flows, not exhaustive editor parity.</td>
    <td>The grid, sidebars, profiles, and controls use the editor's high-contrast theme tokens.</td>
  </tr>
</table>

Support for other VS Code-based editors is currently experimental. The interface supports light, dark, and
high-contrast themes, 80% to 200% zoom, keyboard-only operation, loading and error states, empty frames, long Unicode
content, and narrow and wide layouts. The [Testing guide](testing.md) explains how these behaviors are checked.
