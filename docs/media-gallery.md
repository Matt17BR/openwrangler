# Product gallery

Open Wrangler targets VS Code and editors based on it. These scenes use generated business data and show the product
in VS Code, with Cursor as one concrete compatibility example. Dataset sizes in the images describe the example, not
a row or column limit.

[Demos](#interactive-demos) · [Workbench](#grid-and-sidebar) · [Files](#file-entry-points) ·
[Explore](#filters-profiles-sorts-and-column-search) · [Clean](#cleaning-drafts-and-history) ·
[Export](#export-code-and-cleaned-data) · [Notebooks](#notebook-dataframes) ·
[R](#r-notebooks-and-documents) ·
[Editors](#editor-and-theme-support)

## Interactive demos

<a href="images/readme/workbench-explore.gif"><img alt="Animated Open Wrangler demo showing the Schema Rail, completeness bars, fitted density curves, resizable top categories, inline numeric value bars, and actionable Column profiles inspector" src="images/readme/workbench-explore.gif" width="960"></a>

Select a numeric column in the Schema Rail to show subtle inline value bars, drag a header profile handle to expand top
categories from 2 to 5 rows, toggle histogram scale between **Linear** and **Log**, and click a category to filter the
grid live.

<a href="images/readme/workbench-clean.gif"><img alt="Animated Open Wrangler demo launching Formula column from Quick Transforms, previewing +NEW in the Schema Rail and Floating Draft Action Dock, applying, and viewing generated Polars code" src="images/readme/workbench-clean.gif" width="960"></a>

Start a **Formula column** from **Quick transforms** in **Column profiles**, preview the new column with its `+NEW`
Schema Rail badge and **Floating Draft Action Dock**, apply the step, and review the generated Polars Python code.

## Grid and sidebar

<a href="images/readme/explore.png"><img alt="Open Wrangler in VS Code with a Polars dataframe, column summaries, profiles, and native Activity Bar views" src="images/readme/explore.png" width="960"></a>

The workbench places the collapsible Schema Rail, data grid with completeness bars and fitted density curves,
actionable **Column profiles** inspector, and native Activity Bar views together.

<a href="images/readme/gallery/sidebar-overview.png"><img alt="Operations, Summary, Filters and Sorts, and Cleaning Steps beside a dataframe draft" src="images/readme/gallery/sidebar-overview.png" width="960"></a>

Native views hold operation shortcuts, summary, viewing state, and cleaning history beside the grid. The Schema Rail
shows column types, search, completeness bars, and `+NEW` draft badges for added columns; it yields
automatically below 1340px when **Column profiles** opens so the grid stays roomy. Open sidebars and Code Preview reduce
the data area, so smaller windows require scrolling or panel resizing. Viewing filters and sorts remain separate from
cleaning steps.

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

## Cleaning drafts and history

<a href="images/readme/gallery/operation-catalog.png"><img alt="The grouped Open Wrangler cleaning-operation catalog" src="images/readme/gallery/operation-catalog.png" width="960"></a>

Search or browse operations, including text splitting, regular-expression extraction, Pivot longer and Pivot wider,
custom code, and transformations inferred from examples.

<a href="images/readme/gallery/operation-configuration.png"><img alt="Filling missing revenue values with the mean for each market and segment, using the full dialog width" src="images/readme/gallery/operation-configuration-detail.png" width="780"></a>

Configure the selected operation at full dialog width. **Choose operation** restores the catalog without clearing
unfinished fields.

<a href="images/readme/workflow.png"><img alt="A Polars formula draft with ordered viewing sorts, highlighted added values, Apply and Discard, and generated code" src="images/readme/workflow.png" width="960"></a>

Every operation follows draft -> preview -> apply or discard. During preview, the **Floating Draft Action Dock** keeps
**Apply step** and **Discard** anchored at the bottom of the grid while the Schema Rail marks added columns
(`+NEW`). The visible result and executable engine-native code are available before a step joins
the plan.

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

<a href="images/readme/gallery/applied-step-inspection.png"><img alt="Applied Formula-step inspection with projected_revenue highlighted, Edit and Delete controls, and Code Preview labeled Inspecting step 2 of 2" src="images/readme/gallery/applied-step-inspection-detail.png" width="960"></a>

Inspect an applied step’s changes and scoped code, then edit or delete that step or return to confirmed data.
Copy or save the displayed code; cleaned-data export uses all applied steps and excludes viewing filters and sorts.

<table>
  <tr>
    <td width="50%"><a href="images/readme/gallery/by-example-setup.png"><img alt="Teaching a structured account-code transformation with two examples" src="images/readme/gallery/by-example-setup-detail.png" width="660"></a></td>
    <td width="50%"><a href="images/readme/gallery/by-example-preview.png"><img alt="Previewing the learned country-code transformation on unseen values" src="images/readme/gallery/by-example-preview-detail.png" width="700"></a></td>
  </tr>
  <tr>
    <td>Enter exact input and output examples for the account-code transformation.</td>
    <td>Preview the inferred transformation on unseen rows before applying it.</td>
  </tr>
</table>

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
    <td width="50%"><a href="images/readme/gallery/notebook-polars.png"><img alt="A native Polars notebook session with a formula draft and generated Polars code" src="images/readme/gallery/notebook-polars-detail.png" width="884"></a></td>
  </tr>
  <tr>
    <td>Pandas outputs open as live Pandas dataframes.</td>
    <td>Polars dataframes stay native and generate Polars code.</td>
  </tr>
  <tr>
    <td width="50%"><a href="images/readme/gallery/notebook-duckdb.png"><img alt="A native DuckDB relation with filtering, paging, profiles, and ordered sorts" src="images/readme/gallery/notebook-duckdb-detail.png" width="872"></a></td>
    <td width="50%"><a href="images/readme/gallery/notebook-pyspark.png"><img alt="PySpark dataframe grid beside the revenue profile, with Source Order, Viewing Only, and PySpark badges" src="images/readme/gallery/notebook-pyspark-detail.png" width="820"></a></td>
  </tr>
  <tr>
    <td>Experimental DuckDB relations stay native and never convert to another dataframe library.</td>
    <td>Local PySpark 4.2.x Classic and Connect batch DataFrames support viewing, filtering, sorting, paging, and profiles.</td>
  </tr>
</table>

PySpark support is notebook-only and view-only. It uses an existing local 4.2 Classic or Connect session. The first
page loads without counting or caching the entire DataFrame, and the exact row total appears after the last page. The
ordering badge distinguishes Spark source order from an explicit sort and explains why repeatable rows need a unique
final sort key.

## R notebooks and documents

R notebook support is stable for ordinary base `data.frame`, tibble and `data.table` objects in IRkernel notebooks
in desktop VS Code on Linux, macOS and Windows. Terminal and managed-document support remain Preview;
Cursor remains experimental. [Support by entry path](feature-parity.md#native-r-support) defines the qualified scope.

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

<a href="images/readme/gallery/notebook-r-editing.png"><img alt="An R cleaning draft with history, Apply and Discard controls, and generated R" src="images/readme/gallery/notebook-r-editing.png" width="960"></a>

Editing follows the same draft, preview, code, and apply workflow as the Python engines. This example groups regional
orders and shows the changed data, cleaning history, and generated R before applying the step.

Generated R can be copied, saved as a script, or inserted into the notebook or R document that opened the dataframe.
See the [operation and command reference](reference.md) for the current R operation and export support.

Every R dataframe opens, including grouped and indexed dplyr and collapse frames, which open without their grouping or
index. R notebooks work on Windows; direct document
runs currently require macOS or Linux.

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
