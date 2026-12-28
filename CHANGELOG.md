# Changelog

All notable changes to Open Wrangler are documented here. Preview builds remain unstable.

## [Unreleased]

## [2.10.0] - 2026-12-28

### Added

- **Open Wrangler: Open Sample Dataset** opens a built-in 12-row sales dataset from the Command Palette, Data Sources welcome view, or Getting Started walkthrough so you can explore profiles, Compare charts, Data Health checks, and cleaning previews immediately without downloading a file. The temporary copy is removed automatically when the editor closes.
- **Open Wrangler: Copy Sanitized Diagnostics** copies a redacted summary of extension, editor, OS, active Python runtime, and active session metadata to the clipboard with zero local paths, usernames, or workspace data for pasting into bug reports.
- **Open Table from Clipboard** now parses GitHub-flavored Markdown pipe tables (including alignment colons and escaped pipes) and JSON arrays of objects alongside CSV and TSV.
- **Transform by Example** shows live guidance on how many examples are needed (or which row to add next when rules tie) and previews both the resulting column values and the generated code directly inside the dialog.
- Headless browser layout tests now verify zero document horizontal overflow, non-overlapping Schema Rail / Data Grid / Inspector geometry, and icon-to-text vertical centering.

### Changed

- Generated Python and R scripts are substantially cleaner and more idiomatic across Pandas, Polars, DuckDB, and all four R libraries (`base`, `dplyr`, `data.table`, and `collapse`), removing defensive package preambles, `evalq` wrappers, internal row-ID leaks, and helper boilerplate while keeping live execution and generated code in lockstep.
- Lowered the minimum VS Code compatibility floor (`engines.vscode`) from `^1.106.0` to `^1.96.0` so older VS Code installs and compatible forks can install Open Wrangler directly.
- Code-split the webview bundle (`vendor-react`, `insights`, and lazy-loaded secondary dialogs/views), reducing the main `media/webview.js` chunk from 532 kB to 267 kB for faster cold panel loads.
- Renamed the right-hand **Column profiles** drawer to **Inspector**, tightened README and UI copy, and refreshed README screenshots and full-resolution demo GIFs to reflect the updated UI and generated code.
- Upgraded packaging and release tooling (`@vscode/vsce` 4.x and `ovsx` 1.5.0), clearing all transitive npm advisories and removing the custom VSIX ZIP repacker.
- Parallelized native R contract test phases and sharded Python PR checks, while decomposing oversized host, runtime, webview, and test modules.

### Fixed

- Fixed vertical icon-to-text alignment across toolbar buttons, menus, and tabs, along with WebviewPanel keybindings, Command Palette guards, double-prefixed command titles, and 200% zoom rendering.
- Applied-step inspection now preserves column display order accurately.

## [2.9.0] - 2026-12-24

### Added

- **Database Explorer** lists persisted local DuckDB and SQLite databases, their schemas, tables, views, and bounded row counts. Open a table or view read-only in DuckDB, Pandas, or native R as supported, and join a DuckDB table or view with another table in the same database on matching column names through the same read-only source boundary.
- Local **SQLite** table reading supports Pandas through Python's standard-library read-only `sqlite3` driver, DuckDB through the installed `sqlite_scanner` extension, and native R through `RSQLite`. Table selection is validated, internal `sqlite_` objects are refused, sessions stay read-only, and tables cannot be cloned for editing.
- **Arrow IPC and Feather** files (`.arrow`, `.feather`) open in Pandas through PyArrow and Polars natively, including runnable script input. Arrow support does not extend to DuckDB or native R.
- Local **Delta Lake** and **Apache Iceberg** table directories open read-only in Polars or DuckDB through their installed `delta` and `iceberg` extensions, with marker validation, bounded file discovery, symlink escape protection, and source-change detection.
- Native R reads **RDS**, **RDA/RData**, and `haven` SPSS, Stata, and SAS files (`.sav`, `.dta`, `.sas7bdat`) into ordinary data frames with ecosystem column metadata removed. `haven` and `RSQLite` join the optional R dependency allowlist with install guidance.
- Opt-in read-only **remote URL sources** open `https://`, `s3://`, and `gs://` Parquet, CSV, and TSV URLs with Polars or DuckDB in trusted workspaces when `openWrangler.allowRemoteSources` is enabled. Remote sources require bounded timeouts, cannot edit or clone, are never persisted to workspace storage, and redact entire URLs, hosts, paths, and query parameters from diagnostics and logs.
- New source kinds enforce source safety, Workspace Trust, backend compatibility, persistence, diagnostics, and explorer metadata boundaries.
- **Open Dataset Folder** and **Open Dataset by Glob** read a directory or portable relative glob (`**/*.parquet`, `**/*.csv`, `year=*/month=*/*.parquet`) as one table. Polars scans multiple Parquet, CSV, or TSV files with streaming execution, DuckDB reads them with `hive_partitioning` and applies the configured `openWrangler.datasetMemoryLimitMb` cap with disk-backed spill, and native R opens them with `arrow::open_dataset`. Dataset options validate portable relative globs, Parquet-only Hive partitioning, and 64 to 65,536 MiB caps; symlink escapes and files changed after opening are refused, and exports inside the active dataset directory are blocked. Dataset sessions emit correlated progress updates with a Cancel action for read-only requests, and exported runnable scripts read the dataset directory directly.
- **Smart Engine Auto-Advisor** offers a one-click lossless switch from Pandas to Polars or DuckDB when a read request on a large file exceeds `openWrangler.engineAdvisorThresholdMs` (default 1,500 ms). The banner keeps the confirmed cleaning plan, respects `openWrangler.engineAdvisorMinFileMb` and `openWrangler.datasetStreaming`, and still asks before replaying steps an engine cannot run.
- **Join tables** combines rows from another CSV, TSV, Parquet, or JSON Lines file or live dataframe using inner, left, right, full, semi, or anti joins. Match text, integer, Boolean, or date keys in up to 8 key pairs, choose up to 64 right columns with collision-free output names, and keep left rows in order followed by unmatched right rows in right-file order for right and full joins. Right and full joins coalesce each matching key pair into the left key column, null and NaN keys never match, duplicate right keys emit one row per match in deterministic left-major, right-minor order, and an output-size check refuses joins predicted above 5,000,000 rows before materializing. Draft preview warnings show match rate, unmatched left and right counts, fan-out, and duplicate right-key ratio. Works in Pandas, Polars, DuckDB, and all four R libraries with matching live and generated code, and dropping a supported file onto the grid offers Append rows or Join tables with that file selected.
- **Append rows** stacks rows from a CSV, TSV, Parquet, or JSON Lines file, or from another live dataframe in the same notebook, R, or DuckDB session. Columns match by exact name, duplicate names are rejected, output columns follow left-side order then right-only order, and absent columns receive typed missing values. Shared columns accept equal types or widen `integer` with `float` to `float`; other mixed pairs stop with an actionable error. Rows keep left order followed by right order, an empty second file succeeds, and live execution matches generated code in Pandas, Polars, DuckDB, and all four R libraries. Drop a supported file onto an open grid to choose **Append rows** or **Join tables** with that file selected. Live-variable appends are refused in standalone runnable scripts.
- **Expression column** adds a safe typed Expression AST and keyboard-accessible builder for arithmetic, `abs`, `round`, `clip`, `log`, `sqrt`, `coalesce`, `lower`, `upper`, `trim`, `length`, `concat`, Boolean logic, and multi-branch `CASE WHEN` across columns. Conditions can compare text, numeric, Boolean, date, datetime, and duration columns, and missing or non-finite numeric results, zero divisors, invalid logarithm and square-root domains, and missing concatenated text propagate as missing values. Generated code stays native and readable in Pandas, Polars, DuckDB, and all four R libraries, with live and generated parity across every engine. The legacy **Conditional column** step remains unchanged.
- **Datetime toolbox** adds **Extract datetime part**, **Truncate datetime**, **Date difference**, **Add to date**, and **Convert timezone** across date and datetime columns. Extraction returns integer calendar or clock parts with ISO week and weekday numbering. Truncation floors to Monday-based weeks and preserves the input date or datetime kind and timezone. Differences report elapsed days, hours, or seconds. Add to date clamps month ends, treats fixed clock intervals as elapsed duration, resolves repeated local times to the earlier instant, and shifts nonexistent local times forward. Convert timezone reads naive values as UTC and keeps the instant in the target IANA timezone. Pandas, Polars, DuckDB, and all four R libraries compile readable native code with live and generated parity.
- **Window function** adds a partition-aware, ordered calculation step with up to 8 `PARTITION BY` and 8 `ORDER BY` columns, per-column direction and null placement, and `row_number`, `rank`, `dense_rank`, `lag`, `lead`, `cumsum`, `cummean`, `cummin`, `cummax`, `rolling_mean`, `rolling_sum`, `pct_change`, and `percent_of_group`. Rows keep input order, missing and NaN partition keys form one missing group, ranking peers compare only order keys, and original row order breaks ties deterministically. Numeric outputs are floating-point, ranking outputs are integers, and lag and lead preserve the source column type. Pandas, Polars (eager and lazy), DuckDB, and all four R libraries compile native readable code with live and generated parity.
- **Bin values** adds a numerical binning step with equal-width, quartile, decile, and custom threshold methods. Live cut lines overlay the selected column histogram as settings change, custom cuts must be strictly ascending finite thresholds, and results write a nullable 1-based integer bin index where values equal to a cut stay in the lower bin. Null, NaN, and non-finite inputs become missing, and Pandas, Polars, DuckDB, and all four R libraries compile native readable code with live and generated parity.
- **Bulk multi-column transforms** let Strip text, Capitalize, Lowercase, Uppercase, Fill missing values, Convert type, and Round act on multiple selected columns in one step. Multi-column updates replace each selected column in place, a separate output column is offered only for a single target, and existing single-column plans remain valid. Fill methods come from the intersection of compatible targets, and Pandas, Polars, DuckDB, and all four R libraries keep live and generated parity.
- **Nested cell explorer** adds a tree drawer for Struct and List cells that shows bounded field and item paths with keyboard navigation and focus restoration. Clicking a top-level scalar Struct field opens Extract Struct Fields with that field selected, and clicking a List entry opens Explode List; native R structs and lists map raw nested cell values to the same tree.
- **SQL query** adds a first-class read-only SQL step and scratchpad for DuckDB and Polars sessions, reachable from the **SQL** toolbar button and operation picker. Write one `SELECT` or `WITH` statement over `df`, workspace files, or connection tables, use schema-aware `df.` column name completion, and preview the paginated result before applying it as a cleaning step. Shared validation blocks `PRAGMA`, `COPY`, DDL, DML, transaction, and administrative statements, private row IDs are stripped before queries run, and SQL previews and draft applies require Workspace Trust. Generated DuckDB and Polars code uses compact native SQL helpers and never adds Python `result = df` syntax. Pandas, native R, copied plans, and recipes exclude or reject SQL query steps.
- **Multi-column Inspector charts** compare two columns on demand using bounded server-side aggregates over at most 50,000 view rows: a binned scatter grid with Pearson and Spearman correlation for numeric pairs, grouped boxplot summaries for categorical and numeric pairs, and a contingency heatmap for categorical pairs. Analyses report whether a sample was used and its size, and the Compare view notes when statistics use a bounded sample. Python engines advertise explicit `pairAnalysis` and `dataHealth` capabilities, while native R omits them and hides Compare and Health tabs.
- **Data Health scanner** surfaces mixed date formats, leading or trailing whitespace, case inconsistencies, constant columns, near-all-null columns, extreme outliers, and candidate primary keys with examples and one-click draft step staging. Initial health findings derive from already-computed column summaries without an extra full-table scan, and deeper value-pattern checks run on demand when the Health tab opens.
- **Conditional cell formatting and direct cell actions** add per-column numeric heatmap and outlier highlighting toggles in the grid column menu, plus right-click actions for Filter to value, Exclude value, Replace all occurrences, Split column on delimiter, and Use value in Transform by Example with prefilled operation settings.
- **Pipeline waterfall debugger** adds a step-by-step row-count waterfall, null-rate delta bars, and overlaid before and after distributions to applied-step inspection.
- **Portable parameterized recipes** add **Open Wrangler: Export Recipe File (.owplan.json)** and **Open Wrangler: Open Recipe File (.owplan.json)** for git-committable version 1 recipe files. Recipes declare typed runtime parameters (`string`, `integer`, `number`, `boolean`, `date`, `datetime`) with optional defaults and descriptions, place `{$parameter: "name"}` references only in supported scalar slots, and reject unknown fields, duplicate or unused parameters, invalid defaults, invalid placeholders, and invalid static steps on load. Opening prompts for typed values and binds them to a strictly validated plan before loading; recipe files omit source paths, import options, drafts, Custom Code, and SQL queries, are bounded to 512 KiB of strict UTF-8 JSON, and require Workspace Trust.
- **Zero-clutter Edit in Open Wrangler CodeLens** recognizes generated `clean_data` functions in `.py`, `.R`, and notebook cells without adding metadata comments to generated code. It maps canonical SHA-256 hashes to validated plans in bounded workspace state and also recognizes an explicit `# openwrangler:recipe=<relative>.owplan.json` comment linked to a workspace recipe file. Choosing the CodeLens reopens the visual step list, prompts for recipe parameters when linked, and updates the recognized block in place while preserving surrounding code, indentation, and line endings; changed, missing, or duplicate blocks fail closed.
- **Cleaning reports** add **Open Wrangler: Export Cleaning Report**, which saves a clean parameterized `.ipynb` notebook or Quarto `.qmd` document with the cleaning plan, data quality summary, tracked recipe parameters, and generated code. Notebook reports validate as nbformat 4 with tagged parameter and generated code cells; Quarto reports validate as front matter with `params` and a fenced executable chunk. `.qmd` and `.Rmd` documents with simple scalar `params` front matter can run their R chunks directly through Open Wrangler alongside `.R` scripts.
- **Formula column** now supports ordered arithmetic chains of 1 to 8 terms across every operator (`add`, `subtract`, `multiply`, `divide`, `modulo`, `power`), evaluated explicitly from left to right as `((a op1 b) op2 c)`. The Formula Builder previews the readable expression live and provides keyboard-accessible controls to add, move, and remove terms. Existing single-operator formula steps remain valid and generate the same code. Pandas, Polars, DuckDB, and all four R libraries fold their existing binary arithmetic primitives, with live-vs-generated parity and a chained fixture plan.
- **Slice rows** keeps the first or last rows, or takes a deterministic seeded random sample by row count or percentage, optionally proportional across a stratify column. **Combine columns** joins 2 to 16 text columns into a new text column with a configurable delimiter and explicit missing-value handling (skip missing values, propagate missing, or treat missing values as empty text). Both work in Pandas, Polars, DuckDB, and every R library with live-vs-generated parity and accessible forms.
- Cleaned-data export adds Excel (`.xlsx`), JSON Lines (`.jsonl`), and Arrow IPC (`.feather` and `.ipc`) formats alongside CSV and Parquet in Pandas, Polars, DuckDB, and local R sessions. Save dialogs filter by the selected format, Parquet export offers `snappy`, `zstd`, or `gzip` compression, and missing Python or R export packages report install guidance.
- **Open Wrangler: Open Table from Clipboard** parses clipboard CSV or TSV into a private CSV file under workspace storage, opens it immediately in Open Wrangler, and removes the temporary file when the editor closes. Malformed input, ragged rows, unbalanced quotes, and oversized clipboards are rejected without touching user files.
- Grid **Copy as** menu formats the selected cells as a **Markdown Table**, **JSON**, **CSV**, **R `tribble()`**, or **Python dict**. Formatted copies are bounded to 500 rows, 50 columns, 10,000 cells, and 4 MiB, and show a visible truncation notice naming the copied and selected counts.
- Column pinning and reordering: **Pin left** and **Unpin** from the column header menu and Schema Rail keep pinned columns in a sticky leading group while the grid scrolls horizontally. Use the header menu's **Move left** and **Move right**, `Alt+Arrow Left` or `Alt+Arrow Right`, or drag Schema Rail rows to reorder columns. **Commit order as step** turns the current display order into a draft **Select columns** step with preview and generated code, and column order and pins persist with the session view state.
- Viewing query promotion: **Promote filters** and **Promote sort** in the viewing query bar, and the **Open Wrangler: Promote View Filters to Cleaning Step** and **Open Wrangler: Promote View Sort to Cleaning Step** commands, turn active viewing filters or sorts into a draft **Filter rows** or **Sort rows** step with preview and generated code. Applying the step clears only the promoted viewing rule so rows are not filtered or sorted twice, and discarding it keeps the view unchanged.
- **Open Wrangler: Export Runnable Script** saves a standalone Python or R script from a cleaned file session. Run the script with input and output paths; `.csv`, `.parquet`, `.jsonl`, `.xlsx`, `.feather`, or `.ipc` chooses the output format. Supported inputs are CSV, TSV, Parquet, JSON Lines, and Excel, and the script refuses to overwrite its source.
- **Open Wrangler: Save Plan as Recipe** stores a confirmed built-in file plan in workspace storage so **Open Wrangler: Apply Recipe** can reuse it on another file or preview it on the active file through the copied-plan column-matching flow, with **Open Wrangler: Rename Recipe** and **Open Wrangler: Delete Recipe** to manage saved recipes. Saving with an existing name offers to update that recipe or choose another name. Applying uses the active or configured engine when every step supports it, offers a choice between compatible Python engines, preserves R libraries, and shows concise step summaries in recipe pickers. Recipes omit source paths, import options, drafts, Custom Code, and SQL queries, are bounded to 50 recipes and 256 KiB total, and applying requires Workspace Trust.
- **Transform by Example** now uses an editable examples table with typed input cells for each source column, a Text, Number, or Boolean output selector, per-cell Null toggles, and add, reorder, clear, and remove row controls. For a new step, choose a current page row to fill an example's inputs, then edit the output cell. Preview stays disabled until row counts and cell values are valid.
- **Transform by Example** draft review now shows the inferred rule in plain language, for example `split \`code\` on "-" and take part 2`, in both the floating draft dock and the warning banner alongside ambiguity messages.

### Changed

- File backend routing now admits SQLite tables only through Pandas, DuckDB, or native R; Arrow IPC and Feather through Pandas or Polars; local lakehouse tables and remote URLs through Polars or DuckDB; and R-only ecosystem formats through native R. Read-only sources disable editing, cleaning, code generation, cloning, and exports while preserving viewing filters, sorts, profiles, and search.
- Dataset folder, glob, and imported Parquet/CSV/TSV reads expose real progress stages (discovery, scan, execute) and cooperative cancellation for read-only page, profile, value-search, find, and session-open requests. DuckDB interrupts in-flight queries and Polars cancels background streaming collections without locking the workbench.
- The extension-host acceptance harness is slimmer: pure-webview protocol journeys moved to Vitest component coverage and the standalone Playwright harness, while the local verify phase now focuses on activation, custom-editor lifecycle, and host integration. Host and webview monoliths were split into focused modules for host message handling, panel HTML, lookup files, recipes, and panel errors. Grid hot paths move pinned offsets and inline value bars to CSS custom properties with cached cell presentation, and zero-caller test API hooks were removed.
- Operation metadata now derives from one declarative catalog in `protocol/openwrangler.v5.schema.json` and generates synchronized TypeScript, Python, and R definitions for titles, groups, parameters, reference fields, parameter bounds, column type rules, and operator sets. Shared expression and clause IR modules in TypeScript, Python, and R normalize formula chains, predicates, filters, text transforms, and datetime and window operations across live execution and generated code.
- Python and R runtimes now share the canonical version 5 transport schema and envelope shape, with ASCII Record Separator (`\x1e`) framing on stdio. The R interactive channel keeps its private mailbox files while using the same canonical request and response envelopes, and the legacy R-only protocol module was removed.
- **Transform by Example** now pre-fills inputs from current page rows when available, offers a collapsible **Edit as JSON** editor synchronized with the examples table, and renders inferred-rule column names as inline code chips instead of raw markdown backticks.
- **Export Runnable Script** now emits compact, format-specific scripts with standard engine readers and writers, keeping one-step CSV scripts under 70 lines in Python and 80 lines in R and one-step Parquet scripts under 75 lines in Python. Pandas Parquet helpers appear only when the file schema needs Arrow, nanosecond, nullable integer, or scalar extension handling, and specialized duration, exact integer, and nested schema helpers appear only when the session needs them. R standalone scripts use slimmer frame helpers. Generated scripts accept `.jsonl`, `.xlsx`, `.feather`, and `.ipc` output extensions alongside CSV and Parquet.
- Generated cleaning code is shorter across Pandas, Polars, DuckDB, and all four R libraries. Pandas uses compact native expressions and naive NumPy datetime paths, DuckDB uses a short equal-width float binning path, and join, append, window, binning, and R datetime helpers carry less boilerplate while preserving live and generated parity. Per-operation line budgets were tightened to lock these reductions in.
- **Generated code preview** now opens in a native read-only VS Code tab with syntax highlighting, theme and font settings, find, and standard editor actions. The embedded preview panel and its CodeMirror dependencies were removed.
- Packaged extension size dropped to about 1.5 MB by compressing the VSIX, bundling `js-yaml`, pruning auto-derived activation events, and removing duplicate protocol validation from the webview bundle. The inline notebook renderer now validates saved snapshots with a lean validator instead of importing runtime protocol validation, shrinking its bundle from about 134 KiB to about 34 KiB. Test-only operation parameter metadata moved out of the runtime operation catalog into a separate generated module, shrinking the webview and extension bundles.
- R CSV and TSV imports use native `utils::read.table` readers instead of a custom regex parser, preserving encoding, quoting, and multiline field handling. R test, release, and contract environments now install packages from a dated Posit Package Manager snapshot instead of custom Node lockfiles.
- Windows R file sessions and packaged acceptance launch `Rscript` directly, closing stdin for clean shutdown and using `taskkill /T /F` as a fallback for descendants instead of loading a PowerShell/C# process supervisor.
- Local R files (CSV, TSV, Parquet, JSONL/NDJSON, Excel) and `.R`, `.Rmd`, and `.qmd` document runs graduated from Preview to Stable on Linux, macOS, and Windows. R terminal dataframe sessions remain Preview.
- Browser acceptance and accessibility checks now run through one standalone Playwright harness that generates its own fixtures. The screenshot-coupled acceptance scripts and the unused installed-performance harness were removed.

### Removed

- Removed PySpark support. DuckDB and Polars cover local large-data, Delta Lake, Iceberg, and SQL workflows without a JVM. PySpark engine code, discovery and capability branches, version policy, reconnect UI, provisioning, Java 17 setup, tests, benchmarks, fixtures, and workflow jobs were removed.

### Fixed

- Reproducible VSIX packaging now reports the canonical archive SHA-256 instead of an empty value.
- R CSV and TSV inputs now keep carriage returns inside quoted fields, matching the Python engines.
- R kernel schemas and step validation share the protocol types again after the shadow TypeScript schema engine and transform logic were removed.

## [2.8.0] - 2026-12-22

### Added

- Redesigned workbench UI: collapsible Schema Rail with instant column search, type badges, completeness bars, and draft column indicator (`+NEW`); inline column completeness bars; fitted density curves on numeric histograms; vertical resize handle in categorical header profiles expanding top values from 2 to 5 rows; subtle inline value bars for selected numeric columns; actionable **Column profiles** inspector with **Linear** and **Log** scale toggles, median and mean reference markers, and one-click **Quick transforms**; and a **Floating Draft Action Dock** (`Apply step`, `Discard`).

### Changed

- Simplified DuckDB exports (removing the `fsspec` requirement and wrapper shim), export file-lock handling, dependency-guard checks, and internal TypeScript, Python, and R module boundaries.
- Removed upfront defensive schema/type preambles (`type_error` and `# Stop if the data differs...`) from generated Python (Pandas, Polars, DuckDB) and R (base, dplyr, data.table, collapse) cleaning scripts, and stopped emitting unconditional DuckDB full-table `validate_result` scans so generated code stays short, idiomatic, and lazy.
- Replaced monolithic Pandas generated-code helpers on standard `pivotWider` (714 to 61 lines), `lookupColumns` (321 to 146 lines), `castColumn` (107 to 7 lines), and `minMaxScale` (59 to 23 lines) plans with compact, self-contained equivalents while preserving parity with live execution and retaining live-adapted fallbacks for exotic dtypes.
- Replaced monolithic R generated-code dumps for `customCode` (1,388 to 81 max / 79 base lines), `extractStructFields` (1,360 to 99 max / 97 base), `explodeList` (1,360 to 113 max / 111 base), `replaceMatches` on text (729 to 177 max / 104 base), `lookupColumns` (709 to 179 max / 112 base), `groupBy` (707 to 123 max / 121 base), and non-temporal `castColumn` (351 to 153 max / 82 base), fixing `group_by_summary` parity for unordered factors, logicals, empty groups, all-missing sums, exact floating-point means, and subnormal medians while removing dead `r_step_uses_exotic` clauses.
- Switched Open VSX release publication to GitHub OIDC Trusted Publishing (removing `OVSX_PAT`) and consolidated GitHub Deployment environments to `stable` and `preview`.

### Fixed

- Fixed file-export overwrite protection on Windows with Python 3.14, where 64-bit NTFS volume serial numbers in `os.stat().st_dev` differed from Node.js 32-bit device IDs.
- Fixed standalone Windows dependency-guard execution when `dependency_guard.py` runs outside the `openwrangler_runtime` package import context.
- Fixed the Column profiles and filters drawer being covered by the grid in narrow, short editor panes.

## [2.7.0] - 2026-12-14

### Added

- **Look up columns** adds columns from another CSV, TSV, Parquet or JSON Lines file by matching key columns, like a spreadsheet lookup. Choose the file, pair up to 8 key columns of the same type and pick up to 64 columns to add; Open Wrangler suggests matching keys and new names that don't collide with existing columns. Every row keeps its place, rows without a match get missing values, and a key that appears more than once in the lookup file stops the step and names that key. It works in Pandas, Polars, DuckDB and every R library, with matching generated code.
- **Go to row** jumps to any row by number. Press `Ctrl+G`, choose **Go to row** beside the row count, or click the row count, then type a row such as `1,234,567`.
- **Find** searches the current view, after filters and sorts, in every Python and R engine except PySpark. Press `Ctrl+F` (`Cmd+F` on macOS) or choose the search button beside the row count, then use `Enter`, `Shift+Enter`, `F3` or `Shift+F3` to move between matches. Find can match case or whole cells and search all columns or only the selected column. It shows the match count and scrolls to matches anywhere in the data.
- **Replace** turns Find matches into a cleaning step, so the source stays unchanged. Press `Ctrl+H` (`Cmd+Option+F` on macOS) or open the Replace row in the find bar. **Replace** edits only the current match's cell and moves to the next match; **Replace all** edits every match in the search scope. Each column keeps its type, and a result that doesn't fit, such as text in a number column, stops the preview with a message. The step generates code for every Python and R engine except PySpark and can be undone like any other step. In Viewing mode, the Replace row offers **Switch to Editing**.
- Open DuckDB Table also lists views. A view runs once when opened, and the viewer shows a fixed copy of its rows.
- Open Another File with This Plan opens the copied plan as a read-only preview. Nothing is saved for the new file until you choose Keep plan, and Discard closes the preview.
- DuckDB notebook relations can be cleaned in Editing, with generated DuckDB code, code insertion and CSV or Parquet export on the relation's own connection. Custom Code remains available only for DuckDB files. Commit or roll back an open transaction on that connection before cleaning or exporting.
- Open Another File with This Plan works when the new file renames a column. It asks which column replaces each unmatched one and shows the complete match before copying the plan.
- Opening or switching to an Open Wrangler editor shows the Open Wrangler side bar, without moving keyboard focus out of the grid. If an Open Wrangler view is already showing, the side bar doesn't change. Turn this off with `openWrangler.revealSideBar`.

### Changed

- Parquet and Excel files (`.parquet`, `.xlsx` and `.xls`) open in Open Wrangler by default. CSV, TSV and JSON Lines
  files still open in the text editor, and **Reopen Editor With...** offers Open Wrangler for every supported type. In
  Restricted Mode these files open in VS Code's own editor, and no Python or R starts before you trust the workspace. To
  open a type in another editor again, choose **Reopen Editor With...**, then **Configure default editor**, or add
  `"workbench.editorAssociations": { "*.parquet": "default" }` to your settings, using `*.xlsx` or `*.xls` the same way.
  An association that already names another editor still wins. If you set `*.csv`, `*.tsv`, `*.jsonl` or `*.ndjson` to
  `openWrangler.viewer`, change it to `openWrangler.textDataViewer`, so **Reopen Editor With...** lists Open Wrangler
  once.
- Large files open faster in Python · Pandas with Pandas 3. On an 11.7-million-row Parquet file, opening takes about 1 second instead of 1.2.
- Scrolling, previews, Find and value search in Python · Pandas are much faster on large files with Pandas 2. On an 11.7-million-row Parquet file, each page loads in under 0.1 seconds instead of 0.4, Find takes 2.7 seconds instead of 18, and searching a text column's values takes 0.7 seconds instead of 10.
- Cleaning steps preview much faster on large files in Python · Pandas, because a step no longer copies the columns it doesn't change. On an 11.7-million-row Parquet file with Pandas 3, Select Columns, Drop Columns, Rename Column, Clone Column, Fill Missing Values and Formula Column preview in about 0.2 seconds instead of 0.8 to 1.1, and Pivot longer in 1.1 seconds instead of 4. With Pandas 2, most steps take about half as long, and Pivot longer takes 3.5 seconds instead of 25.
- With Pandas 2, most cleaning steps preview much faster again on large files in Python · Pandas, because a step no longer checks every text column it leaves unchanged or copies other columns when it adds one. On an 11.7-million-row Parquet file, Rename Column previews in about 0.1 seconds instead of 2.4, Fill Missing Values, Convert Type to a number, Formula Column, Min-max Scale and Round Number in about 0.2 seconds instead of 1.1 to 1.6, Clone Column and Dense Rank in under 0.5 seconds instead of 1.6 to 1.9, and Format Datetime in 0.7 seconds instead of 2.8. Mark Duplicates, Multi-label Binarize, Pivot longer and By Example take about half as long.
- One-hot Encode previews faster on large files in Python · Pandas when the column holds text, integers or datetimes, because it finds each row's category once instead of comparing the column with every category. On an 11.7-million-row Parquet file, encoding a text column takes about 1.3 seconds instead of 5.8 with Pandas 2 and 0.4 seconds instead of 1 with Pandas 3.
- One-hot Encode and Multi-label Binarize stop with a message in Python · Pandas, Python · Polars and Python · DuckDB when the result would have more than 2,048 columns, as they already did in R, instead of building every column first. On an 11.7-million-row file, encoding a column with about 8,000 distinct values needed more memory than the machine had, and now stops in under a second.
- Sort Rows previews faster in Python · Pandas with Pandas 2 when the data has text columns, because the sorted result no longer checks each text column's type and missing values again. On an 11.7-million-row Parquet file it takes about 3.4 seconds instead of 5.1.
- Pivot longer, Split Text into Columns, Look up columns and One-hot Encode preview faster in Python · Pandas with Pandas 2 when the data has text columns, because the result no longer checks the text columns it keeps again. On an 11.7-million-row Parquet file, Pivot longer takes about 1.1 seconds instead of 3, Split Text into Columns 1.2 seconds instead of 3, Look up columns 2 seconds instead of 3, and One-hot Encode 1.1 seconds instead of 1.4 to 1.9.
- Text column profiles load about twice as fast in Python · Pandas on large data, because each distinct value's length is measured once. On an 11.7-million-row Parquet file, a text column's profile takes about 0.5 seconds instead of 1.1 with Pandas 2, and 0.1 to 0.3 seconds instead of 0.2 to 0.7 with Pandas 3.
- Sorting by a decimal number or datetime column is faster on large files in Python · Pandas, because the column is sorted in parts on several threads. On an 11.7-million-row Parquet file, a page five million rows into a view sorted by a decimal column loads in 0.4 seconds instead of 1.1, and by a datetime in 0.3 seconds instead of 0.5. Sort Rows by a decimal column previews in about 1.2 seconds instead of 1.9.
- Sort Rows, Pivot longer, Dense Rank and Mark Duplicates preview faster on large files in Python · DuckDB, because row counts, dataset statistics and the check of each step result no longer sort every row. On an 11.7-million-row Parquet file, Sort Rows previews in 0.6 seconds instead of 1.5, Pivot longer in 2.6 seconds instead of 4.8, and dataset statistics after Sort Rows take 1.3 seconds instead of 1.9.
- Opening and scrolling large files in Python · Polars is faster, and a sorted view no longer sorts the file again for every page. On an 11.7-million-row Parquet file, the file opens in about 0.1 seconds instead of 0.3, a page one million rows down loads in 0.08 seconds instead of 0.16, and each page of a sorted view after the second loads in about 0.2 seconds instead of 0.46.
- Dataset statistics are faster on large files in Python · Pandas and Python · DuckDB. On an 11.7-million-row file they take about 2 seconds instead of 4.5 in Pandas, and about 1 second instead of 4.4 in DuckDB, where they no longer run on a single thread.
- Drop Duplicates, Mark Duplicates, Dense Rank, Min-max Scale and Pivot longer are much faster on large files in Python · DuckDB. On an 11.7-million-row Parquet file, the first four preview in 0.3 to 1.7 seconds instead of 3.5 to 10, and Pivot longer in 3.3 seconds instead of 7.8.
- Fill Missing Values with **Previous value** or **Next value** is much faster on large files in Python · Pandas and Python · DuckDB. On an 11.7-million-row Parquet file, the preview takes 1.5 seconds instead of 8 in Pandas and about 2 seconds instead of nearly 4 minutes in DuckDB, or about 3 seconds with a maximum gap. In DuckDB, pages after the step, and after a **Linear interpolation** step, load in under a second instead of repeating the fill.
- Fill Missing Values with **Linear interpolation** is much faster on large files in Python · Pandas when the target is a float64 column and the coordinates are numbers or datetimes. On 11.7 million rows it takes about 3 seconds instead of 43, and on an 11.7-million-row Parquet file with repeated coordinates, refusing the step takes under a second instead of 22 with Pandas 3 and 41 with Pandas 2.
- Text and datetime steps are much faster on large files in Python · Pandas when values repeat. On an 11.7-million-row Parquet file, Format Datetime previews in 0.7 seconds instead of 26, Find and Replace with a regular expression in 1.1 seconds instead of 15, Multi-label Binarize and Extract Regex Group in about 1 second instead of 12, Convert Type to date in 1.1 seconds instead of 7, and Split Text, Split Text into Columns, Capitalize, Lowercase and Uppercase in about 1 second instead of 2.5 to 6.5.
- **Convert type** works the same way in every editing engine. It offers only the types a column can convert to: Text, number and Boolean columns convert to Text, Integer, Float or Boolean, and Text, Date and Datetime columns convert to Date or Datetime. Text becomes a number or Boolean only when, after trimming spaces, tabs and line breaks, it is a plain number or `true` or `false` in any letter case. Anything else, such as `1.5` for Integer, `NaN` or `yes`, becomes missing, as do numbers too large for the target. Previously each engine parsed text, truncated numbers and handled large values differently, and Pandas stopped the step instead. List and Struct columns are no longer offered (Duration converts to Text).
- Cleaning large dataframes in R is much faster in every R library. On an 11.7-million-row file, most steps now preview in 2 to 7 seconds instead of 20 to 45, and Find and Replace, Strip Text, Split Text, Extract Regex Group and Capitalize take about 3 seconds instead of 3 to 12 minutes. Conditional Column, One-hot Encode, Multi-label Binarize, Format Datetime, By Example and Custom Code no longer stop at a 64 MiB output limit on large dataframes; each text value must still be valid UTF-8 of at most 8,192 bytes.
- R cleaning steps on large files take about a third less time in every R library. On an 11.7-million-row Parquet file, the first step after opening previews in about 1 second instead of 6.5, Rename and Clone Column in about 0.1 to 0.2 seconds instead of 2.5, and Drop Columns, Mark Duplicates and Dense Rank in under 1.3 seconds instead of 2 to 4.
- Steps that change or add whole columns preview much faster on large data in every R library, because they no longer copy every other column first. On an 11.7-million-row Parquet file, Convert Type, Fill Missing Values, Find and Replace and the text and number steps preview in 0.1 to 0.9 seconds instead of 1.4 to 2.4, Text Length and Formula Column in about 1.2 seconds instead of 2.1 to 2.7, and Format Datetime in 1.5 to 2 seconds instead of 2.6 to 4.7.
- One-hot Encode and Multi-label Binarize preview about three times as fast on large data in every R library. On an 11.7-million-row Parquet file, One-hot Encode previews in 2 to 3.6 seconds instead of 6.8 to 9.4, and Multi-label Binarize in 1.9 to 3.8 seconds instead of 5.6 to 7.5.
- Custom Code previews faster on large data in every R library, because it no longer rechecks the values in columns the code leaves unchanged. On an 11.7-million-row Parquet file, adding one column with Custom Code previews in 3.9 to 4.7 seconds instead of 6.3 to 7.8. Custom Code also no longer fails when a column it leaves unchanged holds text longer than 8 KiB.
- Scrolling a large dataframe after Sort Rows, Drop Missing Rows or another step that reorders or removes rows is much faster in every R library, because each page no longer hashes every row's identity. On an 11.7-million-row Parquet file, each page after Sort Rows loads in about 0.12 seconds instead of 0.5 to 0.7, applying the step takes about 0.13 seconds instead of 0.55, and Sort Rows and Drop Missing Rows preview 0.2 to 0.7 seconds faster.
- Sort Rows previews faster on large dataframes in every R library, and so does Pivot longer in R · base. On an 11.7-million-row Parquet file, Sort Rows takes about 3.4 to 4.2 seconds instead of 4.1 to 4.7, and Pivot longer in R · base about 4.2 seconds instead of 5.3.
- Sorted views of large files are much faster in every R library. On an 11.7-million-row Parquet file, sorting by one column takes about 0.3 seconds instead of 3, sorting by five columns takes about 2 seconds instead of 9, and each later page of a sorted view loads in about 0.1 seconds instead of sorting every row again.
- The first steps in a new R session no longer pause while R compiles Open Wrangler's runtime. On a small file, opening it and previewing each of the first steps took up to 0.75 seconds and now take about 20 milliseconds. Custom Code still runs with your R session's byte-code compiler setting.
- R · data.table and R · collapse can clean dataframes with precise timestamps, with the same operations as R · base and R · dplyr. Previously they only viewed and exported them.
- In R · data.table, Fill Missing Values, Replace, Convert Type and the text, number and datetime steps can change a key column in place. As with data.table's own `:=`, the key then keeps only the columns before the changed one. Previously these steps stopped and asked you to write the result to a new column, and live R sessions and generated code refused them too.
- Format Datetime, Convert Type, Fill Missing Values, Group By, Pivot longer, Pivot wider and By Example work on precise R timestamps, such as nanosecond Parquet timestamps, in every R library. Previously they refused these columns. As in the Python engines, Group By can't average or sum timestamps, and Fill can't replace a missing timestamp with a mean, median or most frequent value.
- Switching engines happens in the same tab and replays the cleaning steps and draft, for files (between Python and R and between R libraries) and for live R dataframes (between R libraries), which no longer open an editing copy. The engine picker says when a step can't move or the new engine has other saved work for the file, and a dialog offers the choices. Switching a file back restores the previous engine's work. A live R dataframe asks first only when the switch would run Custom Code again in its R session. Changing R import options also stays in the same tab.
- Engine switches and import-option changes show their progress with a Cancel button. The previous data stays dimmed until the new engine is ready, and the engine badge shows the engine being opened.
- **Copy column** works on columns longer than the clipboard holds. It copies the leading values that fit in 100,000 cells or 4 MiB, reads **Copy first N values**, and says how many values it copied. The footer button copies the focused cell's column when no header is selected.
- Column header profiles, histogram ranges, category counts and badges use larger text, and no label is smaller than 11 px. The Operations view lists operations under the same groups as Add step, with each operation's description in its tooltip. The row-number column widens to fit row numbers in the millions.
- Engines are named the same way everywhere: **Python · Pandas**, **Python · Polars**, **Python · DuckDB**, **R · base**, **R · dplyr**, **R · data.table** and **R · collapse**, in the engine picker, engine badge, panel title and Data Sources view.
- DuckDB exports now require fsspec 2026.9.0 in the selected Python environment.
- Local R files reuse unchanged filtered sort order across grid pages.
- Scrolling deep into a sorted DuckDB file view no longer sorts the whole view again for every page. On an 11.7-million-row file, 20 pages around row 5 million took 17 seconds and now take about 3.
- R text filters and value search reuse case conversion for repeated values within bounded batches.
- R comparison filters and Conditional Column compare integer and Date values without formatting each source row as text.
- R compound filters combine row masks incrementally instead of retaining every condition's mask.
- Large Pandas files page, filter and sort without copying the whole filtered result. Text filters, text sorts and value search evaluate each distinct value once.
- DuckDB Parquet profiles, statistics and sorted pages no longer wait on a serialized row numbering scan; sorted views profile the unsorted rows.
- R Parquet files open about twice as fast, and later text filters, sorts and profiles no longer rebuild every string.
- R text filters and profiles evaluate each distinct value once.
- Value search on large Pandas columns, and on DuckDB single-precision and datetime columns, labels each distinct value once instead of every row.
- R profiles of large numeric columns take about half as long, with the same exact means, sums and distinct counts.
- R opens Parquet files with nanosecond or timezone-free timestamps and 64-bit integers faster; an 11.7-million-row file now opens in about 5.5 seconds instead of 6.5.
- R profiles, duplicate-row counts and value choices are exact on dataframes of any size. Large columns now show exact distinct counts, top values and medians instead of sampled charts or `n/a`, and Filters lists exact counts without a sample note.
- DuckDB database tables sort and profile about three times faster. Profiling every column of an 11.7-million-row table now takes about 3 seconds instead of 11.5, and dataset statistics no longer leave later queries on that database single-threaded.
- R grid pages load about six times faster. Scrolling to a new 200-row block of an 11.7-million-row file now takes about 0.07 seconds instead of 0.43.
- Sorting a large Pandas dataframe by one number, Boolean, datetime or duration column shows the first pages much sooner. On an 11.7-million-row file the first sorted page now takes about 0.1 seconds instead of 1.5.
- Sort Rows is much faster on large files in Python · Pandas. It orders rows the way a sorted view does, so sorting by text no longer compares every row, and the rows move once however many columns you sort by. On an 11.7-million-row Parquet file with Pandas 3, sorting by a text column previews in 1.4 seconds instead of 8.5, by a number in 1.9 seconds instead of 3.6, and by three columns in 3.2 seconds instead of 17. With Pandas 2, sorting by text takes 3.4 seconds instead of 10 and by three columns 5.5 seconds instead of 16, and a view sorted by a text column shows its pages in about 1 second instead of 5 to 7.
- Multi-label Binarize previews about four times faster in Python · Polars when values repeat, because it splits each distinct value once instead of every row once per label. On an 11.7-million-row Parquet file, splitting a region column into 19 labels takes 0.9 seconds instead of 3.9.
- R profiles take about a third less time. Profiling every column of an 11.7-million-row file now takes about 12 seconds instead of 17, with the same exact counts, medians and histograms.
- R opens Parquet files with repeated text values about twice as fast. An 11.7-million-row file now opens in about 3 seconds instead of 6, and its first full profile finishes about 1.5 seconds sooner.
- Data Sources and the R variable picker list every R dataframe, including grouped and rowwise tibbles, collapse grouped and indexed frames and other `data.frame` subclasses. Each opens as an R data.table, tibble or data.frame without its grouping or index, and the R variable keeps them. Custom Code can return any of them.
- Data Sources lists the dataframes of an open R terminal even while another terminal has focus, and the **Start R and show dataframes…** entry is gone. With no R terminal open, **Open Dataframe from Active R Session** asks you to start R instead of starting an empty R session.
- Notebook Data Sources and the variable picker list subclasses of Pandas, Polars and PySpark dataframes as the type they extend. Previously only the exact classes were listed.
- Generated Python and R cleaning scripts emit concise, idiomatic code directly instead of boilerplate helper preludes.
- Python response framing, native R profiling and webview grid scrolling are faster: strict-JSON page encoding runs about four times faster, 11.7-million-row R profiling takes about 7.5 seconds instead of 11, and active grid scrolling avoids re-rendering the root workbench until scroll settles.

### Fixed

- Reopening a source after installing its missing Python packages now checks the environment again instead of reusing the earlier missing-dependency result (thanks to `@hxzhao527`).
- Python dependency checks use Open Wrangler's bundled stdlib PEP 440 parser, so minimal `uv` environments without `pip` or `packaging` work without false missing-dependency errors (thanks to `@hxzhao527`).
- Pandas 3 opens legacy `.xls` files without `pyarrow` when their text columns use Python-backed string storage (thanks to `@hxzhao527`).
- Python · DuckDB works with DuckDB 2.0.x alongside DuckDB 1.5.4 and later (reported by `@dylanmeysmans`). Notebook previews, live sessions, generated DuckDB code, nested-type checks, empty CSV imports and duration Parquet exports no longer rely on removed `DuckDBPyRelation.fetchone()` calls or deprecated SQL lambda arrows.
- With Pandas 2, generated Python · Pandas code no longer prints a FutureWarning when **Replace** in the find bar edits a number or Boolean column, or when Filter Rows, Conditional Column, **Replace**, **Look up columns** or Pivot wider checks a column of Python dates.
- Python · DuckDB opens Duration columns in Parquet files written by Pandas, Polars, R or pyarrow as durations, as the other engines do. Previously it showed them as integers, so switching engines changed the column's type. DuckDB keeps microseconds, so nanosecond durations lose their last three digits.
- Python · DuckDB exports durations to Parquet in the format Pandas, Polars and R read as durations. Previously it wrote Parquet intervals, which Pandas opened as binary, Polars couldn't open, and DuckDB refused to write for negative values. Plain DuckDB reads these columns as microseconds. Intervals with months still can't be exported to Parquet.
- Durations look the same in Pandas, Polars and DuckDB, written as Python writes them, such as `1 day, 2:03:04.500000`, in the grid, profiles, value choices, value search and Find. Previously Pandas showed `1 days 02:03:04.500000` and Polars `1d 2h 3m 4s 500ms`, so a file looked different after switching engines, and Find didn't match DuckDB durations. Nanosecond fractions show nine digits.
- CSV export writes durations as the grid shows them, such as `1 day, 2:03:04.500000`, in Pandas, Polars, DuckDB and every R library. R also shows durations this way in the grid, profiles, value choices, value search and Find, instead of text such as `90 secs`, and profiles them by value as the Python engines do. Previously Pandas and DuckDB each wrote their own spelling, R wrote bare numbers in the column's unit and Polars couldn't export durations to CSV at all. Values stay durations in the data and in Parquet exports. Pandas also writes duration columns to CSV about three times faster, and R refuses infinite durations in CSV, as it already refused NaN. R also refuses durations of about 285 million years or more, which it can't show exactly, instead of showing a wrong clock.
- R files and dataframes whose text ends in a line break open and page in every R library. Previously the grid failed to load them. R filters, Fill Missing Values and whole-cell Replace also no longer ignore a trailing line break in a value, matching the Python engines.
- Python filters now read number, date and duration values only from the digits 0 to 9, as R does. Previously Pandas, Polars and DuckDB also accepted digits from other scripts, such as Arabic-Indic or full-width digits, so the same saved filter worked in Python and failed in R.
- Split Text into Columns previews work in R. Previously every R preview of this step failed with "The R kernel returned a mutation diff for the wrong columns or cells."
- R says when a CSV or TSV file has more than 2,048 columns. Previously it reported such a file as having invalid text, quoting or field counts.
- R · base Pivot wider keeps the names of named identifier values, as R · dplyr does. Previously it dropped them.
- A data.table that has been filtered, which gives it an automatic index, now opens. Previously it failed with "the dataframe has unsupported attributes: index".
- Histogram ranges and bin labels now show exact edges. The first and last edges match the column's Min and Max, and inner edges are no longer rounded to 5 significant digits, so a column starting at `-406,851` no longer reads as starting at `-406,850`. Bin labels use "to" instead of a hyphen, so negative ranges read clearly.
- A dataframe or file with saved cleaning steps now reopens in Editing and restores them, even when the start mode is Viewing. Previously the panel stopped with instructions to change the start-mode setting and reopen.
- Scrolling views with millions of rows no longer skips rows. A mouse-wheel notch moves about three rows and Page Down moves one screen, however large the view.
- Pandas opens large files faster and with less memory. With pandas 3, adding Open Wrangler's row identity no longer copies every column when a file opens or a cleaning step applies; an 11.7-million-row Parquet file now opens in about 3 seconds instead of 7.
- Native R shows values like the Python engines: doubles use their shortest round-trip digits (`0.1`, `100.0`, `1e-07`), datetimes omit zero fractions and show their UTC offset, and Parquet timestamps keep their time zone. On Linux, R dates before year 1000 no longer fail to open, and Cast accepts them as on other platforms.
- Value choices and top values show the grid's text in Pandas, Polars and DuckDB, including datetimes and single-precision floats such as `0.1`. Polars datetime cells now match the other engines, without trailing zero fractions.
- Datetime value searches find a `T` or space between the date and time, including at the start of the search.
- Pandas counts missing text, missing categories and NaN in non-float columns as missing values rather than NaN, as Polars and DuckDB do.
- Value choices no longer list unused Pandas categories. Positive and negative zero share one `0.0` choice in every engine.
- Pandas profiles no longer fail on sparse numeric columns.
- Python profiles, statistics and value choices no longer change when you sort the view. Equal top-value counts appear in first-occurrence order in every engine, as they do in R.
- DuckDB profiles no longer fail on columns with doubles near the floating-point limit.
- Pandas and Polars compute single-precision float statistics in double precision, as DuckDB and R do. Means and sums match across engines, and Pandas no longer omits the standard deviation when single-precision arithmetic would overflow.
- Pandas profiles no longer list unused categories as top values.
- R refuses a Parquet import when file replacement changes a timestamp's timezone meaning between the metadata and data reads.
- Opening a local R file column's unfiltered value picker preserves the grid's cached filter and sort order.
- Generated R Filter Rows and Conditional Column agree with live integer64 comparisons at the minimum signed 64-bit bound.
- Live R viewing sorts refresh after integer64 values change, including by-reference data.table updates and changes between zero and missing values.
- R Date value selections keep all rows for 1970-01-01, including dates stored as negative zero. Pickers and profiles count those dates together.
- Column menus, opened with **…** in a column header, appear after you scroll far down or sideways. Previously, in VS Code 1.139, such a menu could open invisibly, so Filter, Sort and Copy column were out of reach until you scrolled back to the top.

## [2.6.0] - 2026-09-19

### Added

- R opens timezone-free Parquet timestamps without assigning a timezone and preserves nanosecond timestamps exactly. Base R and dplyr support their documented cleaning operations and matching generated R; data.table and collapse support viewing and export, with an editing copy available through the engine picker.
- Local R files with unmet package requirements offer **Install required packages**, with the selected Rscript environment and target library shown before installation. Successful validation retries the same file.
- Select base R, dplyr, data.table or collapse for built-in cleaning and generated R. Changing the library opens an editing copy with applied steps, preserving the original draft and redo history.
- Local R file support is Preview on Linux, macOS and Windows: CSV, TSV, flat Parquet and JSONL/NDJSON, and selected Excel worksheets, with native cleaning, generated R and saved plans. Choosing R from a Python file session preserves the original in a separate tab.
- R CSV/TSV imports honor UTF-8, explicitly lossy UTF-8, UTF-16LE/BE, ISO-8859-1 and Windows-1252, distinct ASCII delimiter and quote choices, headerless input and CR records, with matching generated code. Quoted text retains its embedded line endings.
- Native R displays homogeneous atomic List columns and flat scalar records. Recursive containers and mixed element types remain unsupported; CSV and Parquet exports require scalar output columns.
- R Custom Code accepts results that change between supported base data.frame, tibble and data.table classes, including transformations with installed dplyr, data.table and collapse packages. Preview, history and generated code retain the result class.
- Open DuckDB Table opens local database tables for read-only browsing, filters and profiles. Multiple tables can stay open; close their viewers before writing to the database. Views, cleaning and exports remain unavailable.
- Explode List expands one Polars List column or native R homogeneous atomic List column into rows, preserving child types and repeating the other columns. Empty or missing lists retain one row.
- Open Another File with This Plan reuses confirmed built-in steps on a compatible Pandas, Polars, DuckDB or native R file, keeping a separate editable session and preserving both sources.
- Extract Struct Fields copies selected scalar fields into new columns in Polars editing sessions, DuckDB file sessions and native R, preserving the parent column and rows. Native R admits flat records with matching scalar fields.
- Convert Type to Datetime accepts day-first, month-first and ISO text dates through an optional input layout.

### Changed

- Local R files serve grid pages between batches of large column profiles and Dataset statistics, and reuse unchanged filtered row selections within documented memory bounds. Initial or uncached filtering and profile finalization remain synchronous.
- The engine picker identifies Python and R choices consistently and shows whether a choice switches the current tab, opens a new tab or creates an editing copy.
- R Parquet import and export require `arrow`; imports and zero-column exports also need `nanoparquet`. Exact timestamp columns also require `clock`.
- Auto can open supported local files in R when no compatible Python interpreter or file engine is available.
- Data sources groups file opening and discovered Python/R dataframes; Operations contains the cleaning catalog.
- Formula steps show their saved output names in Cleaning Steps tooltips and accessible names.
- Applied-step inspection collapses paused viewing filters into a disclosure, with full rules available on demand.
- Narrow editors let the source name share a toolbar row with actions, leaving more room for data.
- Data export clarifies that it includes all applied steps and excludes viewing filters and sorts.
- DuckDB notebook opening asks for the relation's originating connection. Generated DuckDB plans with Custom Code require that connection and refuse Custom results from another connection.
- Code Preview labels the inspected step above the code.
- Operation dialogs can hide the catalog to give settings more space, preserving unfinished fields. Specific operations start collapsed; Add step keeps the catalog open.
- Open Another File with This Plan accepts reordered columns when their names and types still match the original input.
- DuckDB (`VARCHAR`, `BLOB`) and Polars (`String`) page reads bound values before Python row conversion. Polars also bounds `Binary` values when its native binary-slicing API is available; oversized cells still return the existing error.
- Dependency discovery and installation validation share one implementation of package-version and provenance checks.
- R notebook dependency and discovery tests run in the explicit native R tier instead of detecting R during ordinary unit runs.
- Generated Polars code includes only the integer helpers needed by its By Example and Group By steps.
- Generated Pandas code for a constant By Example column omits unused helpers while preserving input and output checks.

### Fixed

- R text and factor comparisons accept valid unmarked UTF-8 under the C locale. Viewing filters, Filter Rows and Conditional Column match labels consistently. Generated R preserves those matches and value selections without changing source encodings.
- Native R refusals retain their original explanation instead of becoming malformed-response errors or triggering unnecessary recovery.
- Large R integer64 profiles compute exact sums and extrema with less repeated work.
- R `POSIXct` display, copied cells and Convert Type to text use consistent microsecond rounding, including generated R. This fixes a one-microsecond display error without changing source values, explicit Format Datetime or existing One Hot column names.
- R Parquet export refuses durations that cannot convert exactly from their R units to nanoseconds, including sub-nanosecond values, NaN, infinity and overflow, instead of changing them silently.
- Applying a cleaning step preserves new grid selections and keyboard focus instead of clearing them with a delayed view restoration. Opening Code Preview also keeps the current selection.
- Normal dataframe-discovery updates no longer cause an R terminal session cleanup error.
- R text profiles and Lowercase/Uppercase avoid repeated scalar conversion, preserving error handling and generated-code behavior.
- Pandas filters and missing-value counts avoid boxing every value for built-in nullable integer, Boolean and string columns while preserving null and NaN distinctions.
- R opens supported Parquet integer columns carrying legacy annotations, including DuckDB files. Refusals identify the field and incompatible representation and suggest a compatible engine or explicit conversion.
- R startup preserves Unicode runtime paths, and reticulate chunks preserve Unicode text without expanding ordinary strings.
- Generated R preserves supplementary Unicode characters alongside escaped control characters in paths, column names and values.
- R header profiles honor the opening preference. Sampled charts identify the sample count used and full non-missing population.
- Large R numeric histograms count every finite value, and numeric profiles display exact distinct counts through 10,000 distinct values. Profiles also handle columns containing only infinities without a protocol error. Categorical profiles use exact counts within bounded memory; larger sets retain labeled sampling.
- Offscreen columns no longer trigger header profiling.
- Compact categorical headers include all omitted categories in Other.
- R terminal commands honor bracketed paste, preventing radian from interpreting private command fragments as global assignments.
- An open notebook no longer hides the action to discover dataframes in an existing R terminal.
- R row sorting and reduction accept native row-name changes, including ordinary CSV-derived frames; zero-column generated reductions match live execution.
- Ordinary sidebar icons use the theme's neutral icon color; warning and error icons retain their status colors.
- Generated DuckDB text-cleaning steps preserve their built-in behavior when caller-defined functions use the same names.
- Pandas profiles avoid per-value Python loops for bounded integer sums, native string missing counts and nonmissing object-string columns.
- Integer histogram bins create valid whole-number filters; rounded large-integer bins explain why filtering is unavailable.
- Header profiles align statistics and chart groups across mixed column types; Add step keeps its icon beside its label.
- Large Boolean profile counts wrap inside narrow columns.
- Dependency errors identify the selected Python environment, explain unmet DuckDB supporting-package requirements, and offer installation followed by retry of a failed engine change. Package setup keeps its status and install action readable beside long errors, without an overlapping loading badge.
- Open Source File reports immediately when no dataframe is active, avoiding unexpected navigation when another dataframe opens.
- Cleaning plan actions wrap in very narrow editor panes so Redo remains fully visible.
- Cleaning Steps avoids unrelated refreshes when viewing filters, column selection or profiles change.
- Native Summary opens uncalculated dataset statistics directly; failed requests stop the profiling indicator and offer a retry.
- History inspection controls ignore stale clicks after switching dataframes or changing the plan.
- Python runtime commands and troubleshooting guidance clarify that clearing the workspace override leaves User and Remote settings unchanged.
- Edit Latest Step explains whether a dataframe in Viewing mode supports cleaning.
- Numeric column profiles keep histogram padding and borders inside the panel.
- DuckDB notebook and file Custom results retain their rows and identities across pages, column windows and later cleaning steps. This captures complete native results, with additional memory, execution and storage costs.
- Valid integer operands in Polars Enum filters and their generated code no longer emit numeric-cast deprecation warnings.
- Pandas, Polars and native R keep Custom-backed step inspection consistent across pages and columns, instead of re-executing Custom Code for each request.
- Import options keep keyboard focus while moving between questions opened from a dataframe view.
- Code Preview and code commands explain cleaning availability when a Viewing session has no generated code.
- Code Preview keeps multiline filenames inside placeholder comments.
- Variable names ending in `.tsv` no longer select a tab delimiter for CSV export.
- Value Search is unavailable while a new view is loading, so enabled clicks are no longer silently ignored.
- Adding a filter while filter Undo is pending applies the new query instead of discarding the entered predicate.
- A failed viewing query preserves newer unsubmitted sort rules, sort direction and null placement.
- Column profiles and filters no longer cover keyboard-selected grid cells in narrow editor panes. Hovered row labels hide cells and filter controls that scroll underneath them.
- Polars refuses missing Excel files instead of opening similarly named workbooks.
- Excel imports preserve whitespace-only worksheet names in pickers, native reads and remembered file settings.
- File reconfiguration, cleaning-plan rewrites and live mode changes respect host cancellation during pending persistence writes, before publishing a replacement.
- DuckDB table help explains that all database viewers must close before writing, while allowing multiple tables to stay open.
- Cleaning Steps labels its return item **Current view**, matching the data shown without undoing the plan.
- Notebook helpers preserve existing user variables during discovery, opening and live requests.
- Operation rows stack when their settings pane is narrow, keeping fields and row actions visible beside the catalog.
- The standalone Python runtime releases completed request handles so discarded failure data can be garbage-collected while idle.
- Operation settings keep keyboard-focused fields visible above the persistent Cancel and Preview controls in narrow panes.
- Polars live notebook LazyFrames and lazy Custom Code results retain stable rows across pages and column projections. Opening or accepting these results now retains their complete native output in memory.
- Failed file-plan reuse reports the schema, replay or storage failure instead of a runtime-change message caused by cleaning up the failed session.
- Notebook snapshots reject reserved row-identity column names instead of silently omitting those columns.
- Grid filter and sort actions show a waiting reason while a cleaning step is pending, instead of accepting clicks that do nothing.
- Runtime shutdown requests interruption of active DuckDB work during session opening, while the opening worker retains cleanup ownership.
- Open DuckDB Table refuses a file replaced after table selection while the viewer is opening, preserving other open sessions.
- DuckDB table, Excel worksheet and R dataframe pickers display icon-like names as text while retaining exact selections.
- A page that extends beyond its reported row total now returns a recoverable error and keeps the previous view. This can occur when filtering DuckDB computed columns whose values change between queries.
- Using a focused Apply or Discard button restores keyboard focus to Add step, and step deletion confirmation keeps focus on its Cancel control. Delayed restoration respects newer sessions and focus choices.
- Opening a specific cleaning operation or editing a saved step places keyboard focus in its settings, avoiding a trip through the operation catalog.
- Failed Python and R data-export cleanup no longer repeats rollback or duplicates its failure.
- Editing saved value filters keeps raw values with different types separate, so removing Boolean `true` does not also remove the text `"true"`.
- Activating the already-selected Filters / Sorts tab keeps unfinished form input and staged sorts.
- Failed cleaning-plan restoration shows the replay step and runtime reason before offering to reset saved work.
- Polars treats column names such as `*` and `^a.*$` literally in viewing, cleaning and generated code instead of selecting other columns.
- R notebook discovery and runtime commands work when user functions share names with their implementation helpers.
- DuckDB notebook viewing keeps correct counts, filters and timestamps when the caller defines conflicting functions.
- Polars and DuckDB By Example refuse date transformations whose native month names disagree with the supplied examples.
- Converting DuckDB nanosecond timestamps before 1970 to Date preserves their calendar day.
- DuckDB Convert Type to Datetime preserves existing timestamp precision and timezone awareness.
- Polars Convert Type preserves precision and timezone for existing Datetime columns. Converting them to Date uses the local calendar day.
- Polars datetime conversion accepts date-only and space-separated text, turns invalid suffixes into null and refuses recognized timezone offsets instead of silently dropping them.
- Generated Python Filter Rows rejects changed input types instead of silently running a different query. DuckDB also refuses missing filter and sort columns.
- Editing or deleting an earlier cleaning step removes incompatible viewing filters and sorts while preserving unaffected rules. Applying a replacement retains saved filters on columns recreated by later steps.
- DuckDB refuses to display top-level Maps when distinct scalar Union keys would collapse into fewer entries.
- Pandas preserves nanosecond timestamp types inside Parquet structs through editing and export. Lossy text conversion of supported nested temporal minima is refused.
- Nested mapping output, including Pandas row labels, refuses colliding text keys instead of silently dropping entries.
- DuckDB output preserves nanosecond timestamps inside lists, arrays, structs and maps, including distinct timestamp map keys.
- Polars grid, profiles and copied cells retain exact nested timestamps and durations, including fields named `*` or `^a.*$`. Those names no longer cause incorrect values or failed file opening.
- New columns remain in view when Code Preview opens automatically.
- Automatic R dataframe discovery waits for a new terminal to replace metadata left by a previous session.
- Polars integer Group By sums return an empty typed result for empty input instead of failing, in live execution and generated code.

## [2.5.0] - 2026-09-14

### Added

- Conditional Column creates text labels or Boolean flags from one condition, with explicit results for matching, nonmatching and missing inputs.
- Pandas exports negative-scale Arrow Decimal columns and row labels to Parquet with exact values, within the documented native capacity limits.

### Changed

- R notebook support is stable for ordinary base `data.frame`, tibble and `data.table` values in IRkernel on desktop VS Code for Linux, macOS and Windows. Terminal and managed-document support remain Preview; Cursor remains experimental.
- Generated DuckDB code uses fewer helpers for simple column edits while preserving validation and source data.

### Fixed

- Reopening a dataframe in Viewing mode no longer offers to reset a valid saved cleaning plan. The error keeps the saved work and explains how to reopen in Editing when the source supports it.
- DuckDB CSV and TSV imports no longer skip an irregular first record. Files starting with a line break are refused to prevent incorrect header or row interpretation; Pandas and Polars remain alternatives.
- DuckDB grids, filter choices and profiles retain nanoseconds in timestamp columns. Values that cannot be selected exactly no longer select a rounded neighbor.
- DuckDB datetime formatting preserves nanoseconds, wide dates and timezone information instead of narrowing values before formatting.
- The cleaning dialog keeps keyboard access to its scrollable panes while a preview is pending.
- DuckDB CSV and TSV imports refuse headers containing apostrophes before the native saved query can silently change their names. The error suggests Pandas or Polars for those files.
- Pandas Group By avoids a scalar NaN scan when restoring ordinary NumPy-backed result keys, reducing the cost of results with many groups.
- Pandas profiles and dataset statistics no longer count infinities as missing in ordinary NumPy-backed columns when the legacy `mode.use_inf_as_na` option is enabled. Numeric and temporal filters also avoid scalar missing-value scans.
- Failed saves of file import settings now warn that reopening may use a different configuration, while keeping the current session available.
- Failed cleaning-plan replay no longer lets a column resize or viewing sort silently erase saved steps and drafts. Reopening original data requires an explicit choice to replace the saved plan.
- Pandas Round checks stored Arrow Decimal values before deciding that a column rounds to zero, even when its declared precision is inconsistent.
- DuckDB CSV and TSV imports retain literal `#` values instead of inferring comments and dropping records.
- Polars Enum equality and selected-value filters no longer fail on labels outside their categories.
- Grid accessible names distinguish null, empty strings and whitespace-only strings during keyboard navigation.
- Pandas CSV export preserves extreme Arrow timestamps and durations, nanoseconds and historical timezone offsets. Temporal categories can include missing values; timestamps outside the supported calendar range are refused before writing.
- Pandas row labels retain valid extreme Arrow timestamps and durations instead of displaying and copying them as null.
- Polars filters preserve exact Decimal and temporal comparison boundaries instead of rounding operands to source precision.
- Pandas timestamp and duration value filters no longer match neighboring stored values when the requested value has finer precision.
- Pandas Pivot Wider keeps valid extreme Arrow timestamps and durations separate from null identifier groups.
- Polars Pivot Wider preserves zero rows for empty input without identifier columns.
- Successful cleaning-history changes close saved-step editors so reopening them uses the current input columns. Failed changes retain the form and its inputs.
- Native Edit Step requests resume after a pending page finishes, instead of waiting indefinitely for an inspection that never started.
- Switching a live dataframe's mode preserves a viewing filter or sort confirmed while the switch waits. Earlier-step rewrites also retain the view accepted by preceding requests.
- Pandas Convert Type and Format Datetime retain native Arrow dates such as year 2500 on the minimum runtime. Date conversion no longer wraps at timezone boundaries, and formatting honors Python `%f` and `%S` syntax.
- Switching a live dataframe's mode shows progress immediately and disables further clicks while waiting for the host. A following switch is accepted as soon as the host announces that it is ready.
- Pandas Formula multiplies Arrow Decimal128 `(38, 38)` columns exactly, returning Decimal256 `(76, 76)` results without losing fractional digits.
- Generated DuckDB One-hot encoding preserves binary categories when the input connection defines a `from_hex` macro.
- Find and Replace shows the selected engine's capture-group replacement notation and explains that regex syntax is engine-specific.
- DuckDB Split Column and literal Find/Replace accept NUL characters in text values without SQL parsing errors.
- Pandas Split avoids tokenizing discarded trailing fields when selecting one field or requesting a few output columns.
- Python Fill interpolation preserves constant anchors and midpoints between subnormal values.
- Python runtime shutdown no longer waits out its grace period for already-cancelled queued requests.
- Python Custom Code failures return an error response even when their exception message cannot be formatted.
- Pandas Formula can add or subtract integer zero from widest Arrow Decimals, including negative-scale values. Multiplication and division by integer 1 or -1 also work at those negative scales.
- Editing a viewing filter preserves other groups for the same column. Clearing a column no longer leaves stale filter rows on screen.
- Stale native filter-removal actions no longer clear a newer session's or changed column's viewing filters.
- Pandas Formula widens eligible column-to-column powers with signed bases and signed or narrow unsigned exponents. Results can use Int64, or UInt64 when all operands are nonnegative.
- Value and profile actions no longer offer filters that cannot represent the displayed value exactly. Pandas and
  Polars profiles use exact filter values where supported; unavailable values remain visible and searchable.
- Pandas Sparse duration cells, choices and selections preserve unit multipliers and missing values. Displayed
  duration labels can be searched. Unsupported counting, selection and CSV representations refuse instead of reporting altered values.
- Pandas Formula preserves wide Arrow Decimal values when multiplying or dividing by integer 1.
- Pandas Formula widens eligible signed integer additions instead of rejecting sums that fit Int64 or UInt64.
- Pandas temporal categories preserve exact values, missing counts and directional Fill anchors. Duration choices
  select the correct stored rows in live and generated filters without narrowing other categories.
- Pandas native duration categories, Arrow duration categories and Arrow duration columns, including dictionaries, search displayed labels while retaining raw-text matches.
- Pandas profiles and value choices preserve built-in Python timedelta labels so displayed values can be searched.

## [2.4.0] - 2026-09-12

### Fixed

- Pandas object duration choices and filters agree on exact counts and selected rows across NumPy, Pandas and Python values.
- Pandas Formula accepts large odd exponents for signed Arrow columns containing only -1, 0, 1 and null values.
- Pandas Formula can multiply or divide widest Arrow Decimal columns by -1 without losing precision.
- Pandas Formula supports more negative-scale Arrow Decimal arithmetic through exact rescaling within native capacity.
- Viewing-filter Undo preserves saved operand objects with keys such as `__proto__` instead of changing the filter value.
- Pandas Pivot Wider avoids a deprecation warning on empty dataframes in both live execution and generated code.
- Pandas datetime value search accepts displayed midnight labels and space-separated NumPy datetime labels.
- Pandas duration selections preserve exact microseconds and refuse unsupported finer precision instead of selecting a
  rounded neighbor. Live and generated duration filters no longer depend on notebook Decimal precision.
- Pandas durations retain their stored unit when preparing cells and choices, so valid values outside the nanosecond
  range no longer overflow during display.
- Pandas `timedelta64` value search matches the displayed whole-day and large-duration labels.
- Legacy Pandas no longer offers fixed-second choices for calendar or unitless NumPy durations.
- Pandas treats object-stored NumPy `NaT` consistently as null in profiles, filters and cleaning operations.
- Pandas Arrow durations remain readable at int64 extrema, with exact filtering for portable values and preserved
  dictionary labels.
- Polars temporal pages, value choices and profile labels retain nanoseconds and datetime offset seconds.
  Duration value choices now work; selections beyond the filter precision are refused instead of rounded.
- Refuse affected NumPy temporal profiles and value choices when legacy Pandas could narrow their count keys and
  could select the wrong source rows.

## [2.3.0] - 2026-09-11

### Changed

- Generated DuckDB code avoids repeated scans when checking output names in wide results.

### Fixed

- Native R CSV export carries rounded timestamp seconds into the correct date and time instead of emitting invalid `:60` fields.
- Native R CSV export quotes dates, timestamps and integer64 fields for custom delimiters. It refuses delimiters
  that could split ordinary numeric or logical fields; comma, tab, semicolon and pipe remain available.
- Polars CSV export refuses custom delimiter or quote characters that could split numeric, Boolean or temporal fields.
  The restriction also applies to empty and all-null columns; ordinary CSV settings remain available.

## [2.2.0] - 2026-09-11

### Changed

- Each new stable release advances the minor version, including fixes, so it sorts after the preceding daily previews.
- Generated Pandas code for constant Fill omits unused statistical helpers.
- Pandas One-hot encoding, Drop Missing Rows, Drop Duplicates and Mark Duplicates avoid repeated full-schema scans
  when binding a wide column selection.
- Pandas One-hot encoding checks output names before building each column's indicators, avoiding unnecessary work
  when names collide.

### Fixed

- Installed Python dependencies remain available when unrelated files or subdirectories change in their parent directories.
- Native R One-hot and Multi-label preserve rows when replacing every original `data.table` column.
- Generated Pandas One-hot code preserves live column names for floating-point categories, including Float32 data.
- Generated Polars One-hot and Multi-label code preserves indicator rows when every original column is dropped.
- Generated Pandas and Polars categorical code refuses results with no visible columns, matching live Preview.
- Generated Pandas Pivot Wider handles object identifiers with `NaT` and mixed scalar values like live execution.
  Generated integer helpers match live scalar admission and preserve Group By key values and dtypes.
- Pandas Pivot and Fill distinguish actual missing sentinels from same-named custom values. Group By retains exact
  integral keys with temporal-looking class names. Cell rendering uses native scalar identities and retains
  nanoseconds in Pandas `Timedelta` subclasses.
- Recognize supported Python dependencies installed with hard links instead of incorrectly reporting them as missing.

## [2.1.1] - 2026-09-11

### Added

- Mark Duplicates flags every member of a selected-value duplicate group without removing rows. Dense Rank appends
  ascending or descending ranks while preserving ties, missing values and source order. Both operations generate
  matching native code in Pandas, Polars, DuckDB and native R.
- Redo re-executes the latest undone command from the workbench or Command Palette, preserving saved settings and
  command order. Closing or recovering the runtime, or committing a new plan branch, clears Redo history.
- Multi-column cleaning forms support searching columns without losing selections hidden by the search.

### Changed

- Newly entered Formula integer literals retain their exact text through forms, saved plans and generated code.
  Engines refuse values beyond their supported capacity or precision. **Re-enter literals whose digits were already lost.**
- Restart older live Python kernels after updating to load the changed runtime protocol. Saved notebook previews
  remain readable.
- Scheduled previews skip unchanged `main` commits after a successful scheduled run; failed runs remain eligible.
- Pandas value choices retain fewer distinct-value labels. Full-column counting and search remain; reverse-ordered
  data can take longer. Native R response encoding handles quoted and multiline text more efficiently.
- Generated Polars and R Fill code includes only the helpers its plan needs. R Find and Replace and integer grouping
  reuse their existing native calculations; categorical generation prepares distinct labels once.

### Fixed

- Python notebooks verify the bundled runtime before reuse and request a kernel restart for stale imports.
  Bootstrap uses a fresh private directory and requires confirmation before runtime requests.

- File detection preserves UTF-8 characters at sample boundaries, recognizes CR-delimited CSV/TSV records and retains
  empty fields and whitespace. Import Options can explicitly select a line ending when detection is ambiguous.
- DuckDB and Polars file imports preserve literal paths instead of opening wildcard or encoded-name siblings.
  Unsupported path forms are refused. **Windows Polars JSONL/NDJSON paths containing glob characters remain unsupported**;
  see [file and engine limits](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md).
- Viewing filters, ordered sorts and Spark page continuations retain the last confirmed query after overlapping
  requests fail or are superseded. Apply, Discard and Undo use the accepted view. Empty recovery pages remain valid;
  saved Filter Rows steps restore explicit positive and negative infinity operands.
- Filter choices refresh stale counts and search state. Sidebar sort editing selects the intended column without
  clearing unfinished input. Unavailable targets remain visible until explicitly repaired; forms do not silently
  select a replacement after schema changes. Column choices distinguish whitespace and position-like names.
- Grid selection, keyboard focus and copied cells remain aligned through filtering, view restoration and interrupted
  navigation or drags. Small panes keep a usable grid row and column menus; column reveal accounts for scrolling and
  Code Preview layout changes. Histogram and column-search keys follow the visible selection.
- Escape closes the column popup before affecting a draft or profile drawer. Removing form rows preserves dialog
  focus; operation search has an accessible name. Read-only Code Preview supports keyboard navigation. Unnamed columns
  retain navigation while unsupported filter/sort actions are disabled with an explanation.
- Failed previews retain their input and show the error in the form. Changing operations clears obsolete errors;
  Undo closes an editor for a removed step, and selecting another applied step clears pending deletion confirmation.
- Recovery refreshes profiles with the restored grid and retains the originating error. Concurrent or failed state
  saves preserve newer selections, widths and viewport; unsaved-state warnings remain. Closing a recovering session
  stops further replay after active work settles.
- Notebook and terminal actions retain their original execution owner across awaits. Canceled openings stop deferred
  setup without removing existing Code Preview actions; activation survives scheduler/debugger pauses. R terminal
  discovery handles startup correctly and restores **Start R and show dataframes…** after the terminal closes.
- Python and R handle broken pipes, malformed viewing inputs and oversized responses within bounded request errors.
  Python notebook framing excludes unrelated output, bounds preflight diagnostics and waits for originating execution
  before cleanup. Retired stderr cannot become a newer process's error. Invalid timeouts use defaults; native R honors
  configured opening/request deadlines and keeps its separate export deadline.
- Generated Python preserves notebook names that resemble imports or helpers (`clean_data` uses `clean_data_1`), refuses
  output-name collisions and missing or ambiguous inputs, and preserves Custom Code strings, comments and line numbers.
  Pandas/Polars Custom Code rejects zero-column output in both live and generated execution. Polars Custom Code evaluates hidden
  lazy-expression errors; DuckDB validates computed results beyond the displayed page before accepting a cleaning step.
- DuckDB generated queries use the input relation's own connection. Temporary notebook views are released without
  closing the user's connection. Sort, Pivot and duplicate operations preserve user columns named like internal helpers;
  Multi-label Encoding accepts `label` columns, and duplicate removal retains original signed-zero values in nested keys.
- Pandas Formula rejects integer wraparound and lossy promotion. Arrow integer modulo handles signed/unsigned extrema
  and refuses present zero divisors. Exact eligible differences, products, UInt64 adjustments and scalar powers are
  accepted; eligible Decimal128 arithmetic can widen to Decimal256. Native successful types and paired nulls remain.
  [Engine precision limits](https://github.com/Matt17BR/openwrangler/blob/main/docs/architecture.md#pandas) still apply.
- Polars Formula refuses overflow, lossy mixed-integer results, newly introduced nulls and unsupported UInt128 arithmetic
  before native panics. DuckDB Formula refuses lossy signed/unsigned results; BIGNUM multiplication/modulo can still
  refuse selected operands outside signed 128-bit range. Recognized Polars panics return request errors.
- Python Floor, Ceiling, Round and Min-max Scale preserve supported integer, Decimal and extreme floating results in
  live/generated code, including negative precision and half-even ties. Windows DuckDB unsigned 128-bit Round no longer wraps. Pandas Convert Type refuses out-of-range signed integers
  and infinities instead of wrapping or producing ordinary integers. Native R scaling and rounding retain their documented limits.
- Pandas profiles, filters, sorting, duplicates, grouping, Pivot and Fill preserve supported large integer/object/Sparse
  values and exact group keys. Missing-cell counts remain available when duplicate statistics cannot be computed;
  lazy Polars Object columns likewise retain missing counts. Temporary-looking names no longer break Polars counts.
- Pandas Arrow dictionary, Boolean, UUID and date values retain their logical meaning across viewing, supported cleaning
  and export. Nullable integers and nested integer fields survive Parquet round trips; integer row labels remain exact.
  Missing Arrow floating keys and signed zeros group consistently; aggregate NaN remains distinct from empty-group null.
- Pandas temporal values retain nanoseconds, offset seconds and present extrema through pages, profiles, choices,
  duplicate detection and supported Fill methods. Extended NumPy floats that would lose display/query precision are
  refused. Python 3.10 accepts supported short datetime fractions and compact offsets; invalid offsets are rejected.
  Generated Polars datetime formatting preserves native zones and nanoseconds.
- Polars grouped median Fill, exact By Example cancellation/zero multiplication, Multi-label Encoding and lazy categorical
  Pivot Longer work across supported dependencies. Polars/DuckDB enum labels and DuckDB fixed-size arrays retain their
  proper semantic types.
- Native R filtering, Formula literals and generated numeric code retain admitted values across platform decimal parsers.
  Built-in means, medians and interpolation avoid the documented cancellation/underflow failures and ignore registered
  S3 mean methods; Custom Code retains normal R dispatch. Normal-endpoint interpolation keeps its existing precision limits.
- Native R duplicate detection keeps exact integer64 keys, including repeated data-table labels. Pivot Longer preserves
  retained IDs/nullability; generated Group By preserves empty types and integer64 values in a fresh session. Empty
  data-table results remain valid, and Custom Code can add the first column to a zero-column source. Generated steps
  follow native column-metadata rules; empty duration-to-text and categorical encoding retain the correct outputs.
- Script/data exports protect renamed sources and recheck destinations before truncation or publication. Pandas and
  Polars cannot redirect writes through replaced temporary paths; protected eager Polars Parquet output remains usable.
- Pandas CSV/Parquet exports preserve logical Arrow dictionary/Boolean/UUID values and row labels. DuckDB Parquet retains
  supported top-level 128-bit integers within Decimal's 38-digit range; larger/nested integers, interval truncation and
  time-zone map-key changes are refused instead of silently changing values.
- Native R CSV keeps UTF-8 under the C locale and fractional durations under comma `OutDec`. Duration NaN refuses export
  before writing. **CSV timestamps can still lose precision and omit their zone**; the export choice now states this.
  R Parquet refuses timestamps that cannot survive exact microsecond storage. See [native R limits](https://github.com/Matt17BR/openwrangler/blob/main/docs/feature-parity.md#native-r-support).
- Native R private-file cleanup accepts an unchanged directory after moving a response file into it. Release verification
  retries interrupted downloads within existing bounds, sanitizes transport errors and still rejects invalid packages.

## [2.1.0] - 2026-09-07

### Security

- Updated browserslist, fast-uri, and qs to address dependency advisories. The remote-Jupyter test environment uses
  patched Tornado locks.

### Changed

- Daily previews keep the `x.y.YYYYMMDD` format and take `x.y` from the latest reachable stable tag. Intended manual
  stable releases normally advance the minor version; major versions are reserved for substantially larger changes.
- Release candidates now audit the full Node lock, including development dependencies, before publication.
- Source builds now support Node.js 22.17 and newer 22.x releases, plus Node.js 24. Node.js 23 remains unsupported.

- Generated DuckDB scripts omit unused helper functions. Pandas fill scripts omit helpers for unused fill methods.
- Polars 1.44.0 is excluded from supported runtimes.
- Cancelled or invalid step inspection explains how to show confirmed data and retry.

### Fixed

- Code insertion stays bound to the notebook or R document that started the command when the active session changes.
- Native views keep their registrations while loading, preserving the first tree or Code Preview request.
- Polars Pivot Wider accepts valid column names that previously collided with internal helper columns.
- Native R live and generated medians agree for tiny and extreme values in Group By and Fill Missing Values.
- The file picker now ignores unsupported values inserted manually into `openWrangler.enabledFileTypes`. A non-array
  value restores the defaults, while an empty array still disables every file type.
- Code Preview now sends bounded incremental edits instead of retransmitting the full document after every change.
  Full snapshots still initialize the editor and recover synchronization.

## [2.0.0] - 2026-08-29

### Security

- Contributor and release installs disable dependency lifecycle scripts. The lock contains no lifecycle-script
  packages, native keytar, or `prebuild-install` fallback. VSCE accepts only the configured file or PAT credential,
  and signing uses authenticated platform packages without downloading or compiling native code at runtime.
- The Data Wrangler comparison rejects path, symlink, and hard-link substitutions before decoding a request. It
  writes each result to a new file without overwriting an existing one.

### Changed

- A supported first dataframe result gains its Open Wrangler action when formatter setup finishes, without rerunning
  the cell ([#659](https://github.com/Matt17BR/openwrangler/issues/659)).
- Named Pandas `Index` and `MultiIndex` row labels appear in the grid. Exports can preserve or omit them
  ([#844](https://github.com/Matt17BR/openwrangler/issues/844)).
- Native R notebook sessions recover after an R-kernel restart by replaying confirmed state into a new runtime while
  keeping the same public session. The interrupted read or mutation is not retried
  ([#776](https://github.com/Matt17BR/openwrangler/issues/776)).
- Open Wrangler 2 publishes one VSIX from protected `main` only after its pinned VS Code performance checks and Cursor
  smoke tests pass. Both install and test the exact VSIX bytes that are published.
- Native R remains Preview. The Data Wrangler comparison remains optional.
- Publication verifies the VSIX, its checksum and source provenance, the release channel, and the identity of the
  downloaded package. README and gallery image hosting do not block the release.
- The manual `v1.99.7` preview also tests one VSIX from protected `main` in stable VS Code, then publishes that file
  unchanged to Open VSX and the Visual Studio Marketplace.
- Pandas row labels now accept dateutil's bundled timezone implementation on Windows as well as its normal system
  timezone implementation.
- Updated js-yaml to 5.3.0. Packaging copies the installed CommonJS file and includes its MIT notice.
- Unexpected workbench render, effect, and message-handler failures now show a keyboard-focused **Reload Open
  Wrangler** action instead of leaving a blank editor. Reloading rejoins the existing session synchronization flow.
- Selecting a grid column header now makes **Copy column** use the full filtered and sorted column. The copy includes
  the header and keeps the 100,000-cell and 4 MiB limits. The footer, column menu, and platform shortcut remain; the
  duplicate inline copy icon was removed.
- The grid now selects rectangular ranges by mouse or pen drag without native text selection. Shift-modified pointer
  and keyboard selection extend the anchor; Ctrl/Cmd+click starts a new rectangle because non-contiguous selections
  are not supported.
- Development, CI, and packaging use Node.js 24.19.0 with npm 11.17.0. Supported Node versions are
  `^22.22.0 || ^24.0.0`, excluding Node 23. The extension-host floor remains VS Code `^1.106.0` with
  `@types/vscode` 1.106.0 and `@types/node` 22.20.1; the lock retains Nano ID 3.3.18.
- Supported live dataframes can return from Editing to Viewing while the cleaning plan is empty and no draft is open.
  The mode control explains what Viewing preserves and why PySpark, live DuckDB relations, and saved notebook
  snapshots do not offer cleaning.

## [1.99.7] - 2026-08-28

### Added

- **Pivot wider** reshapes one exact text/factor key and one scalar value column into 2 to 64 fixed ordered outputs.
  Every non-null key must be declared, duplicate identifier/key rows fail without aggregation, missing combinations
  become typed nulls, and Pandas, Polars, DuckDB, and Native R preserve engine-native values and generated code.
- **Pivot longer** reshapes 2 to 64 ordered, exactly compatible scalar columns into stable label/value outputs. It keeps
  unselected columns, emits selected-column-major rows, preserves native scalar metadata without common-type
  coercion, and runs natively in Pandas, Polars, DuckDB, and Native R; PySpark remains viewing-only.
- **Extract regex group** retains its source column and creates one stable output from the selected capture group in
  the first leftmost match. Pandas, Polars, DuckDB, and Native R share one bounded portable pattern contract and
  engine-native live and generated execution; PySpark remains viewing-only.
- **Split text into columns** retains its source column and creates 2 to 64 ordered output columns from one non-empty
  literal delimiter. Null and missing parts stay null, participating empty parts stay empty, and extra parts are
  ignored across Pandas, Polars, DuckDB, and Native R; PySpark remains viewing-only.

### Changed

- Active R-terminal discovery reconciles vscode-R's read-only workspace metadata every two seconds without polling the
  R process or sending terminal code. **Refresh** remains available.
- Existing-release recovery checks Marketplace bytes, metadata, and icons before authentication. A matching public
  version skips duplicate publication; conflicting bytes stop recovery.
- Product packaging now creates deterministic files-only VSIX archives with fixed entry order, storage mode,
  timestamps, permissions, and metadata. The approximately 5 MiB archive trades compression for reproducible bytes.
- Native R now exposes all 32 cleaning operations by adding **Custom Code** after **Transform by Example**. Custom Code
  accepts at most 64 KiB of UTF-8 R source, rejects NUL, blank/comment-only input, and parse failures, and requires a
  local non-active `result` with the same dataframe flavor and at least one column. It supports dynamic rows, columns,
  row names, and `data.table` keys. The operation runs trusted arbitrary R, not sandboxed code: deliberate filesystem,
  network, global-environment, or aliased-object side effects are outside the transaction. Native R remained
  **Partial** in this preview.
- Native R **Strip Text** now generates parse-safe R for default whitespace and explicit control/Unicode sets.
  **Clone Column** preserves element names and treats classed schema/dataframe-name metadata as plain data.
- Native R **Transform by Example** uses the same ordered program for live evaluation, replay, and generated R. It
  checks scalar values, UTF-8 text, program size, integer range, and signed zero before changing any supported frame.

## [1.99.6] - 2026-08-14

### Changed

- A synchronized renderer now flushes presentation state before reporting graceful retirement. The host reloads the
  current renderer without reopening or closing its runtime session. Abrupt renderer-process death that emits no
  lifecycle event remains outside this fix.
- A visible editor whose renderer disappears after **Change Import Options** now recovers its confirmed session even
  when Cursor reported the final host message as delivered. Recovery does not reopen the source or repeat the import
  transaction.
- Native R editing added Formula and Format Datetime for supported frames, including generated R. Formula accepts
  exact numeric columns or a finite scalar. Format Datetime accepts `Date` and `POSIXct` columns and respects the
  declared time zone, falling back to UTC. Generated scripts preserve a source already named
  `open_wrangler_result` by publishing the cleaned frame as `open_wrangler_result_2`.
- Native R editing also added One-hot encode and Multi-label binarize. Missing, `NaN`, blank, and unused-factor
  categories do not create indicators; generated integer columns have deterministic names, and source columns can be
  retained or dropped.
- Native R supported 26 of the then-current 28 cleaning operations. **Transform by Example** and **Custom Code** were
  unavailable.
- On Linux, active R-terminal sessions can export the committed result as CSV and, with `nanoparquet` 0.5.1 or newer,
  Parquet through the public picker and Save dialog. Packaged VS Code and Cursor R Markdown and Quarto sessions on
  Linux use the same native-R document path, while Jupyter-owned Quarto Python chunks use their originating
  Interactive Window.
- Jupyter-owned Quarto Python execution now creates or reuses the source-routed Interactive Window, requires an
  explicitly identified Python kernel, restores the source, and runs the chunk once.
  Ambiguous kernel selection or provenance stops without retry.

## [1.99.5] - 2026-08-13

### Changed

- Release candidates and pull-request checks now use the same pinned R package set and lock policy.

### Fixed

- Visual Studio Marketplace recovery retries an anonymous GitHub request only when it fails before receiving an HTTP
  response. Invalid responses, files, credentials, and publication failures are not retried.

## [1.99.4] - 2026-08-13

### Changed

- Release tags now retain the README and image revision displayed by GitHub and the registries.

### Fixed

- GitHub, Visual Studio Marketplace, and Open VSX now use the same media revision for README images and gallery links.

## [1.99.3] - 2026-08-12

### Added

- R dataframes can scale integer, double, and `integer64` columns to the 0 to 1 range, in place or into a new column.
  Preview, apply, inspection, undo, and generated R produce the same result.
- True and False counts can filter a Boolean column from either its grid-header profile or the Column profiles panel.
- Active viewing filters stay visible above the grid as typed, individually removable chips. **Clear filters** keeps
  the current sort, while **Undo latest filter** restores only the most recent confirmed filter state and remains
  separate from cleaning-plan **Undo**.

### Changed

- Quarto and R Markdown front matter now uses the vendored js-yaml 5.2.3 CommonJS file. Parsing behavior is unchanged.
- The README now distinguishes the stable release, published previews, and current `main` source.
  `npm run package:dev` builds `openwrangler-dev.vsix` from the checkout.
- Operations reads vscode-R's dataframe list without sending an automatic terminal command. Opening a listed
  dataframe or choosing **Refresh** makes the explicit native connection.
- Column profiles uses one Counts/% setting in grid headers and the profile panel. **More values…** opens the longer
  value list when a compact profile omits categories.

### Fixed

- R/Quarto tooling retries initial network transport failures. HTTP, integrity, filesystem, extraction, version, and
  editor failures are not retried.
- Short editor layouts hide header distributions when needed to expose a complete data row. Missing, Distinct, and
  numeric Min/Max values remain visible, and distributions return when space permits.
- R chunks launched from Quarto or R Markdown resolve relative paths from the document folder and restore the active
  R terminal's previous working directory, including after failure.
- Quarto and R Markdown cells reuse the R session Open Wrangler already tracks. If none exists, Open Wrangler starts
  one through the R extension and waits until execution finishes before discovering dataframes.
- A dataframe produced by the first Python notebook execution gains **Open in Open Wrangler** when automatic formatter
  setup was not ready. The action opens that exact result from the same notebook and kernel without rerunning the cell.
- Grid cells expose **Keep only this value** and **Exclude this value** through hover, context menu, and keyboard.
  Filters use typed values, distinguishing large integers, booleans, nulls, NaN, and similarly formatted text.
- Notebook expressions such as `frame.head()` and `frame.tail()` retain a live link to their exact result. Saved
  outputs without a live link remain readable but do not offer an unusable open action.
- **Open in Open Wrangler** routes `.qmd` and `.Rmd` cells by the exact cursor-owned fence and document executor.
  R-backed chunks stay in a pinned R terminal; Jupyter-owned Python chunks use an Interactive Window. Ambiguous
  metadata or replaced terminals fail, and the user chooses when both R and Python sessions are available.
- Large R dataframes retain column and dataset profiles beyond the former row/cell limits. Cheap statistics remain
  exact; sampled distributions and unavailable counts are labeled.
- Filters now opens on multi-million-row R dataframes with a labeled 100,000-row initial sample. Search scans in
  chunks for exact match counts and asks for a narrower term when distinct-match state would exceed its bound.
- R dataframes open when an atomic or classed column has an ordinary aligned `names` attribute. Malformed names
  metadata and unrelated attributes are still rejected.
- Python Interactive windows expose **Open in Open Wrangler** in the VS Code toolbar and Cursor editor title. The
  action lists dataframes from that exact live kernel, and Operations refreshes from the same window.

## [1.99.2] - 2026-08-10

### Added

- Operations lists dataframes from the active IRkernel notebook, including base data frames, tibbles, data tables, and
  ordinary frames created by `collapse::qDF()`, `qTBL()`, and `qDT()`.
- R can group by one or more columns and calculate sum, mean, median, minimum, maximum, count, distinct count, first,
  or last. Results retain the input's base data frame, tibble, or `data.table` flavor.
- Live notebook variables opened in Viewing mode have a **Switch to Editing** button that preserves filters, sorts,
  column widths, selection, and scroll position.
- Operations can list and open dataframes from a selected official VS Code R terminal. **Show R dataframes**,
  **Refresh R dataframes**, and **Start R and show dataframes…** manage that session explicitly.
- VS Code R notebooks now cover macOS and Windows. macOS VS Code also supports the `.R`, `.Rmd`, and `.qmd` document
  paths. Explicit local Windows document actions remain hidden; the stable title action can open from an active R
  terminal. Cursor remained Linux-only, and remote R-document execution remained experimental.
- Local R notebook and R document sessions can export committed results as Parquet with `nanoparquet` 0.5.1 or newer.
  R writes the file directly, and the extension streams it through the same atomic Save path used by CSV.
- Fill Missing Values previews report the exact remaining missing count for the complete cleaned dataframe.
- Fill Missing Values can use previous or next values after explicit sorting, with an optional maximum gap. The
  explicit sort is stored in the cleaning step and does not reuse viewing sorts.
- Missing numeric, text, categorical, and Boolean values can use a statistic calculated within grouping columns.
  All-missing groups and tied most-common values remain missing.
- Floating-point columns can interpolate missing runs along a numeric, date, or datetime coordinate. Leading,
  trailing, and over-limit gaps remain missing.

### Changed

- Extension and repository tags now describe support for desktop VS Code forks instead of repeating the product name.
- Clickable grid headers, column-search results, and filter values use consistent pointer, hover, and keyboard focus.
- Numeric histograms use one full-chart control. Pointer movement selects a bin; arrow keys navigate and Enter or
  Space applies the filter. Category targets remain usable at reduced zoom.
- Fill Missing Values groups its methods into column statistics, grouped statistics, ordered data, fallback columns,
  and manual replacement, and labels the selected column type.
- Generated R lays out Group and aggregate calls across multiple lines.

### Fixed

- Sort-priority actions remain accessible from each Filters / Sorts row's context menu in narrow sidebars.
- Applying a profile filter preserves the selected column, and the profile shows the active filter and **Clear**
  action while results reload.
- **Open in Open Wrangler** is visible immediately for supported `.R`, `.Rmd`, and `.qmd` tabs and can reuse the
  dataframe list already shown in Operations.
- R Markdown and Quarto keep commas inside nested chunk options, skip valid `eval=FALSE` external-content cells, and
  explain when no R cells are present.
- **Show R dataframes…** reads the selected terminal on its first invocation.
- The `.py` editor action handles an unconfigured Interactive Window, preserves source/cursor state, and waits for the
  exact new cell. Indeterminate dispatch stops instead of rerunning.
- Discarding the only Python draft or undoing the only applied step clears Code Preview.
- Notebook, Python Interactive, R-file, and active-R pickers let Quick Input return focus before opening the dataframe.
- Consecutive non-cancellable cleaning actions no longer wait behind profiling restarted after the prior step.
  The selected Column profile can also run beside an active header profile.
- Active-R dataframes opened in Viewing mode now offer **Switch to Editing**.
- **Open in Open Wrangler** appears immediately in trusted `.py` editors and runs either the ordinary file or the
  current `# %%` cell.
- The operation search icon stays inside its field, and Getting Started distinguishes editable DuckDB files from
  viewing-only notebook relations.
- Editing the latest R Group and aggregate step preserves compatible filters and sorts; undo removes rules that no
  longer exist in the restored schema.
- Release publication creates its local tag before registry checks, so Open VSX cannot miss a tag already pushed to
  GitHub.
- Visual Studio Marketplace verification now checks whether Microsoft accepted an upload when `vsce publish` exits
  with an error.

## [1.99.1] - 2026-08-07

### Added

- Fill Missing Values can now take an ordered list of fallback columns. For each missing target cell, Open Wrangler
  uses the first present value in the same row and leaves the cell missing when no fallback has a value.
- Floating-point columns can now fill missing values with their mean in Pandas, Polars, DuckDB, and R. The calculation
  ignores nulls and NaNs and is not affected by viewing filters or sorts.
- R notebook sessions opened in Editing mode can now export their committed cleaning result as CSV. R writes the
  file in the selected IRkernel, and the extension transfers it in bounded chunks into the normal atomic Save path.

### Changed

- Corrected the R gallery and Marketplace description so they match the current missing-value, notebook-export,
  R Markdown, and Quarto behavior.

### Fixed

- Cursor no longer reloads a new editor immediately when it rejects a message before the webview is ready. The
  first webview gets the normal startup grace period instead of being replaced while it is still attaching.
- A stalled editor now gets a second webview reload before giving up. The dataframe session stays open; the file is
  not reopened and the runtime is not restarted.
- A renderer's initial `ready` message no longer disables recovery before the UI acknowledges the exact snapshot or
  error it received. This prevents an intermittent blank Cursor editor during dependency setup.
- Open VSX publication now runs in the protected release job and requires an explicit success result from `ovsx`.
- Open VSX verification now uses the registry's namespace-publisher relationship instead of the removed
  `unrelatedPublisher` field.

## [1.99.0] - 2026-08-07

### Added

- Added native R support for base `data.frame`, tibble, and `data.table` variables in IRkernel notebooks. On
  macOS and Linux, Open Wrangler can also run trusted `.R` files and supported R cells from `.Rmd` and `.qmd`
  documents in its own R process.
- Added 20 R cleaning operations with data and code previews, apply/discard, history, latest-step editing, and undo.
  Generated R can be copied, saved, or inserted into the notebook or document that opened the dataframe.
- Added CSV export for local R document sessions opened in Editing mode. R notebook export and R Parquet export are
  not included in this preview.
- Added support for ordinary frames returned by `collapse::qDF()`, `qTBL()`, and `qDT()` without making
  `collapse` a runtime dependency.
- Added type-aware missing-value replacement for Pandas, Polars, DuckDB, and R. Numeric columns can use their median,
  text-like and boolean columns can use their most common value, and supported columns accept a typed value entered
  by the user.

### Changed

- PySpark opens its first page without counting or caching the whole DataFrame. Profiles use fewer Spark jobs, source
  order is labelled clearly, and stopped or replaced sessions can reconnect without hiding the last confirmed grid.
- README and gallery screenshots now keep their aspect ratio on the Visual Studio Marketplace and stop growing past
  960 CSS pixels on Open VSX. The original high-resolution PNGs are unchanged.
- Added a full-resolution R editing screenshot to the README and product gallery.
- Renamed **Export Python Script** to **Export Generated Script**. Python uses the `.clean.py` default, while R uses
  `.clean.R`.

### Fixed

- Cursor now reloads an editor whose first session message stalls, without opening the dataframe or runtime session
  a second time.
- **Add step** and **Edit latest** now wait for an in-progress grid request instead of dropping a click. Operation
  forms also keep their entered values when Cursor repeats the same renderer snapshot.
- Large R step inspections now fetch code and data blocks separately instead of combining two valid pages into one
  oversized kernel response.
- The grid now shows a final partial page when the browser has reached its maximum scroll position.
- R process responses are read through validated file descriptors, so replacing a response path cannot change the
  bytes Open Wrangler accepts.

### Security

- Updated the nested `js-yaml` copies used by development and packaging tools to 4.3.1.

## [1.2.2] - 2026-08-04

### Added

- Added **Convert Trusted Pickle to Parquet…** for local `.pkl` and `.pickle` files. The command names the selected
  interpreter, requires confirmation before loading executable pickle content, accepts Pandas DataFrames, and saves a
  separate Parquet file without overwriting the source.

### Changed

- Registry recovery now verifies public packages and screenshots against their release tags. Packages from before the
  R runtime may omit its frame-contract file; current packages and Open Wrangler 2 may not.
- Benchmark result validation now checks the bytes it read, closing a file-replacement race.

## [1.2.1] - 2026-08-04

### Changed

- Pandas profiles no longer scan ordinary numeric, Boolean, date, and duration columns in Python only to count missing
  values. Profiling the 1 million × 20 Parquet fixture dropped from about 21 seconds to 6.5 seconds.
- Open Wrangler was faster than Data Wrangler 1.24.2 in the median notebook-preview, workbench-open, and full-profile
  measurements across Pandas, Polars, CSV, and Parquet. The
  [full report](https://github.com/Matt17BR/openwrangler/blob/main/docs/performance/data-wrangler-1.2.1/review.md)
  records p95, memory, outcomes, method, and versions.
- PySpark notebook sessions show the first page without indexing, counting, and caching the entire DataFrame. The
  total appears after the final page, and a changed page boundary asks the user to reopen the variable.
- Generated columns stay in view when Cursor opens Code Preview and resizes the grid.
- Editor failure reports have memory and time limits so malformed diagnostics cannot exhaust a developer machine.
- Stable and preview publication sends the same checksummed VSIX to GitHub, Open VSX, and the Visual Studio
  Marketplace. GitHub release notes come from the tagged commit.
- Stable v1 fixes ship from `release/1.x`. Open Wrangler 2 previews use reserved `1.99.x` versions on `main` before
  the project moves to 2.x.
- The Data Wrangler comparison works with current ipykernel connection arguments, and its Python 3.12 fixture includes
  Polars.

## [1.2.0] - 2026-08-01

### Changed

- Missing-dependency panels no longer inherit stale grid-loading state, so the confirmed dependency-install action
  remains usable after a failed Cursor open while an import change or install still stays exclusive.
- Filters / Sorts priority actions use provider-owned handles, so cloned tree items work in Cursor and stale or
  ambiguous actions explain why they were not applied.
- Import-option Quick Picks and inputs reclaim workbench keyboard focus after opening, fixing Cursor 3.13.21 while
  preserving the keyboard-only flow in VS Code.
- Local PySpark Classic and Connect variables invalidate cached blocks when their dataframe is replaced or their Spark
  session stops. Recreating the variable with the same schema reopens it on the originating notebook/kernel and
  preserves view state; a changed schema asks the user to reopen.
- Unique column labels no longer show redundant positions. Duplicate and unnamed columns retain 1-based positions and
  stable identities.
- PySpark notebook launches require PySpark 4.2.x in the selected kernel. The picker and opening progress label these
  sessions **Viewing only** and explain that opening scans, indexes, and caches the complete DataFrame. External or
  authenticated Connect remains experimental.
- Notebook-kernel requests no longer send kernel-wide interrupts on host timeout or panel disposal, because PySpark's
  SIGINT handler can cancel unrelated Spark jobs. Detached opens receive bounded cleanup on their originating kernel.
- Live notebook opens show progress while connecting to the kernel, preparing the runtime, and opening the variable.
  PySpark's final stage states that it scans, indexes, and caches the complete frame to establish row positions and an
  exact total.
- The workbench uses compact `rows × columns` shape text, and Column profiles scrolls vertically without an empty
  horizontal scrollbar.
- The minimum supported VS Code version is 1.106, the first stable release whose custom-editor API displays an
  extension-supplied tab icon.
- Numeric histogram bins have equal-width, full-chart-height pointer and keyboard targets while their visible bars
  remain proportional. Hover and focus show the range and row count.
- Applied-plan status, **Edit latest**, and **Undo** share one named cleaning-plan toolbar group that remains usable at
  narrow widths, 200% zoom, and forced colors.
- Activating **Undo** from its exact button restores focus to **Add step** only when it removes the final step and the
  webview still owns focus.
- Documentation now distinguishes a native DuckDB relation from an explicit `.df()` result, which is a Pandas
  DataFrame.

### Fixed

- Cursor 3.13.21 shows one canonical **Open in Open Wrangler** action instead of duplicating it in notebook toolbar
  and editor-title surfaces.
- Native Activity Bar actions remain bound to the exact visible dataframe when sidebar focus leaves the editor.
- Restored grid rows and horizontal offsets survive simultaneous custom-editor/view hydration and delayed workbench
  layout changes; explicit user scrolling remains authoritative.
- Ordinary generated Pandas, Polars, and DuckDB plans omit unused `Counter` imports while categorical encoders retain
  them for collision checks.
- Compatible filters, selections, predicates, searches, and ordered sorts survive preview, apply, latest-step edit,
  discard, reload, and undo. Schema-changing steps remove only rules that no longer resolve safely.
- Workbench and custom-editor tabs use the theme-specific Open Wrangler icon.
- Pandas 3 `DataFrame` and `Series` discovery is restored while retaining Pandas 2 aliases and rejecting spoofed
  module/type names.
- Generated-column reveal retries with a fresh identity after renderer synchronization so Code Preview layout changes
  do not leave the grid on the previous columns.

## [1.1.9] - 2026-07-31

### Fixed

- Preserved integer and decimal minimum/maximum values without IEEE-754 rounding in Pandas, eager and lazy
  Polars, DuckDB, experimental PySpark, and saved notebook previews. Column headers and **Column profiles** now
  prefer the lossless typed values while retaining the existing numeric statistics and histograms.
- Rejected partial, malformed, type-incompatible, non-finite, or reversed exact extrema at the protocol boundary.
  Existing protocol-v2 summaries without the additive fields remain valid.
- Kept Pandas Decimal profiling native through mean, median, and standard-deviation aggregation, converting only
  final approximate scalars. Decimal infinities now omit the lossless extrema pair in Pandas and saved snapshots
  without invalidating the remaining finite statistics or histogram.
- Bounded the visible exact extrema in **Column profiles** while preserving the full protocol-bounded value in
  accessible names and hover titles.
- Bounded viewing predicate and selected-value text to 65,536 Unicode code points before arbitrary-precision decimal
  coercion in the webview, TypeScript and Python protocol decoders, canonical schema, and saved notebook previews.

## [1.1.8] - 2026-07-31

### Fixed

- A current renderer-owned **Header profiles** request can recover the confirmed session after a standalone runtime
  exit. Concurrent summary, statistics, and foreground reads share one replacement runtime; cancelled or superseded
  profiling is not reissued, and mutations remain non-retryable.
- macOS synthetic scroll events during viewport restoration or editor teardown no longer overwrite the last confirmed
  grid position. Real wheel, pointer, and touch scrolling remains authoritative.
- Restored viewports fetch their current row block instead of remaining on rows from an older editor page.
- **Change Import Options** adopts a confirmed file session before its configuration write finishes, preventing an
  immediate invocation from cancelling and reopening that source under a second session.

## [1.1.7] - 2026-07-31

### Changed

- Moved row-block navigation below the scrolling table into a slim, non-sticky status bar with transparent
  Previous/Next Codicon buttons and one exact, always-visible row-range announcement. Narrow, 200%-zoom, high
  contrast, and forced-colors layouts keep the status and native disabled states legible; very large terminal
  ranges move below the actions in a calm second row instead of overflowing the grid.
- Renamed the selected-column drawer to **Column profiles** while preserving its filter tabs, focus, Escape, and
  stable internal relationships. The separate grid-header control is now the constant pressed **Header profiles**
  toggle; `openWrangler.insightsOnOpen` keeps its existing key and behavior.

### Fixed

- Kept appended draft-column navigation pending across longer Cursor Code Preview layout transitions, so the grid
  reveals the generated column instead of retaining the previous horizontal position.

## [1.1.6] - 2026-07-31

### Changed

- Replaced the tall inline draft pane with a compact **Draft review** strip that keeps the operation, exact
  diff, warnings, and one **Discard** / **Apply step** action pair visible while preserving the grid at narrow
  widths and 200% zoom.
- Removed duplicate generated-code blocks from draft review and applied-step inspection. Native **Code Preview**
  remains the authoritative editable surface for generated cleaning code.

## [1.1.5] - 2026-07-31

### Fixed

- Column widths and selection restore before a saved viewport, preventing synchronous browser scroll events from
  combining the new viewport with stale presentation state.
- A VS Code or Cursor tab whose webview never completes its initial handshake reloads only the renderer and republishes
  the confirmed runtime snapshot instead of leaving a blank grid.
- Notebook recovery uses the runtime-confirmed mode. A viewing-only DuckDB relation therefore recovers in Viewing
  after a kernel restart even when notebook defaults request Editing.
- Same-source reload waits for VS Code to retire the prior session tab before opening the custom editor, avoiding
  cleanup races on slower macOS hosts.

## [1.1.4] - 2026-07-30

### Added

- Added native DuckDB notebook previews and viewing-only live sessions. Open Wrangler retains the originating
  `DuckDBPyRelation` for paging, filtering, sorting, and profiling, releases only its reference on close, and never
  converts through Pandas, Polars, or Arrow. Cleaning, code insertion, and export remain disabled.
- Added Visual Studio Marketplace recovery for an existing numeric release tag on protected `main`. Ordinary changes,
  merge commits, and missing tags finish before authentication; existing `v*` promotion and manual backfill remain.

### Changed

- Inline notebook **Open in Open Wrangler** now opens the complete current live dataframe from the exact visible
  notebook and kernel. Outputs without a canonical live link remain readable and ask the user to rerun the cell.

### Fixed

- Missing variables and unavailable kernels now give direct recovery steps: select or start Python, rerun the defining
  cell, and try **Open in Open Wrangler** again.
- Visual Studio Marketplace promotion treats a transient anonymous GitHub HTTP 403 as pending within its bounded poll.
- Column search covers the complete schema with a virtualized, keyboard-accessible result list.
- Native menus and Quick Input no longer overwrite the confirmed grid row and horizontal position on macOS.
- New workbench panels register activation before opening their session, preventing fast Windows activation from
  disconnecting a successfully opened dataframe.

## [1.1.3] - 2026-07-30

### Added

- Added exact empty-string and minimum, maximum, and mean text-length statistics across Pandas, Polars, DuckDB,
  PySpark, and saved notebook snapshots. Nulls remain separate and Unicode length counts code points.

### Changed

- Text profiling remains engine-native. Lazy Polars, DuckDB, and PySpark return fixed-size aggregates; Pandas
  mixed-object and non-string categorical columns measure the normalized grid text.
- Pandas semantic text profiles retain nonzero NaN counts and reject contradictory empty/length summaries.
- Inline notebook output now has one **Open in Open Wrangler** action for the captured result; the notebook toolbar is
  the explicit route to a current live variable.

### Fixed

- Editor and notebook commands use explicit light/dark SVG variants so icons remain visible on dark surfaces.
- Generated-column reveal waits for the expanded draft schema without repeatedly entering layout, preventing
  far-right columns from blanking the editor or remaining unreachable in Windows Cursor.
- Late pages or renderer snapshots no longer hide a confirmed draft, and queued renderer synchronization completes.
- Code Preview reveals once for the first draft, updates in place afterward, preserves focus, and respects manual
  closure instead of repeatedly remounting the dataframe webview.
- Column-header sorts now accumulate as an ordered multi-sort. Filters / Sorts exposes reorder, direction,
  null-placement, remove, clear, apply, and discard actions; stale native sort actions are rejected.
- Column names use a full-width header row, with compact type, sort, menu, and resize controls below so names remain
  readable at narrow widths and high zoom.

## [1.1.2] - 2026-07-30

### Added

- Added a visible **Export** action to the dataframe workbench. The extension host owns the destination picker, source
  protections, and atomic CSV or Parquet write.

### Changed

- Toolbar and grid controls reflow at narrow widths and approximately 200% zoom without clipping.

### Fixed

- **Change Import Options** remains keyboard-ready in Cursor when launched from editor title, tab menu, or Command
  Palette.
- Draft and preview UI uses operation titles instead of internal kind names.
- A draft that adds columns reveals its first result and preserves that navigation through renderer synchronization.
- Column-search navigation is consumed after use so later previews and restored views cannot repeat an old jump.
- Export remains pinned to the originating dataframe and revision across format and Save dialogs.
- Draft diffs distinguish changed existing cells from values introduced in added columns.
- The empty cleaning-plan bar disappears after the only draft is discarded or the only step is undone.

## [1.1.1] - 2026-07-30

### Added

- Added proactive Pandas and Polars previews for trusted, visible notebooks with user-started kernels. When Microsoft
  Data Wrangler is installed, the user chooses which extension owns automatic dataframe rendering.
- Added bounded notebook-variable discovery for Pandas, Polars, PySpark, and recognized DuckDB relations. Supported
  values open through a notebook action without a typed name; DuckDB relations remain visibly unavailable.
- Added 10, 20, 50, and 100-row paging across every captured notebook column. A uniquely linked live variable can open
  directly while the portable saved capture remains available.
- Added exact finite-value histograms for Pandas, Polars, DuckDB, and PySpark with pointer, keyboard, and accessible
  interval/count labels.
- Added `.ndjson` as an exact JSONL alias across file entry points and supported file engines.

### Changed

- Automatic formatter preparation is limited to exact visible notebooks. Background API-opened notebooks do not
  trigger kernel lookup.
- The responsive Insights drawer uses available workbench width without clipping statistics or distributions.
- PySpark sessions are labeled **Experimental** and **Viewing only** in the workbench.
- Python pickle files remain outside the normal file surface because deserialization can execute arbitrary code;
  unsupported `.pkl` and `.pickle` paths are rejected before runtime reading.

### Fixed

- Notebook and Cursor editor-title surfaces use the same **Open in Open Wrangler** command label.
- Live numeric summaries omit sampled-distribution labels while retaining exact tails, inclusive maxima, deterministic
  constant/empty behavior, and complete population counts.

## [1.1.0] - 2026-07-29

### Added

- Added an experimental, viewing-only PySpark 4.2 live-notebook path for Classic and local Spark Connect DataFrames.
  Projection, filtering, sorting, counts, profiles, and bounded page/value collection stay native to Spark; Open
  Wrangler never converts through a local dataframe engine or stops the user's Spark session. Editing, exports,
  saved-output formatting, external/authenticated Connect, cancellation, and generated-code insertion are not
  supported.

### Changed

- Replaced the all-column Insights drawer with focused Column, Dataset, and Filters views. Column shows one selected
  identity with numeric and typed statistics; dataset statistics and filter values run only while their view is open.
- DuckDB file sessions use UTC for deterministic rich Parquet values and require `duckdb>=1.5.4,<1.6` with `pytz`.
  JSONL parser errors remain input diagnostics. DuckDB remains a preview rather than a parity or first-class claim.
- PySpark profiles reject unsupported nested types before indexing. Base-frame opening still indexes and counts the
  complete frame, while filtered and sorted pages retain native Spark ordering.
- PySpark map, array, and struct statistics use canonical native keys. Pages, summaries, and distinct values enforce
  Spark-side transport preflight plus cell, byte, node, and depth limits before any bounded result crosses into the
  notebook process. Decimal values retain exact representation and nested schema collisions fail before indexing.

### Fixed

- DuckDB file plans no longer retain request-local relations after their owning connection closes, preventing DuckDB
  1.5 from holding Windows Parquet handles. The backend remains native and never converts through another engine or
  calls `DuckDBPyRelation.close()` for cleanup.

## [1.0.3] - 2026-07-28

### Fixed

- Stable-tag publication recognizes Git credential-store approval or rejection rewrites and removes only the
  identified credential file.

## [1.0.2] - 2026-07-28

### Added

- Added protected Open VSX and Visual Studio Marketplace publication from the GitHub Release VSIX. Both registries
  verify publisher, channel, checksum, metadata, and downloaded package contents without rebuilding.
- Introduced an original tiled open-top off-road mark for the extension gallery and Activity Bar.
- Added an accessible column-search combobox with type icons, name/type matching, duplicate-label disambiguation, and
  stable-identity navigation.

### Changed

- Open VSX publication allows up to fifteen minutes for registry propagation.
- Visual Studio Marketplace activation reports only the validated publishing-profile identifier; non-tag manual runs
  finish as explicit no-ops, and real promotions retain protected workload identity.
- Stable publication pushes a lightweight `v<package version>` tag before creating the GitHub Release. Annotated,
  conflicting, and ambiguous refs are rejected.
- Operations and Filters / Sorts use shorter descriptions, and draft code labels the selected engine consistently.

### Fixed

- VSCE can no longer rewrite issue references in the packaged README; its bytes must match the source README.

## [1.0.1] - 2026-07-28

### Changed

- Excel import uses a searchable sheet picker populated by the confirmed Pandas or Polars runtime. Initial open still
  selects the first sheet, and numeric-looking names remain distinguishable from zero-based indexes.
- File opens absorb one transient Python-environment selection before dispatch. Missing Excel dependencies name the
  preferred backend and offer the trust- and confirmation-gated **Install required dependency** action.
- CSV and TSV opens sample up to 64 KiB locally or remotely to detect common delimiters, UTF-8/BOM or Windows-1252,
  quote style, and likely headers, falling back to safe suffix defaults.
- Column headers apply one primary sort. Deliberate multi-column sorting stays in Filters / Sorts as an ordered draft
  with direction, clear, apply, and discard actions.
- Column summaries remain stable as profiling arrives and keep the selected column expanded first.
- Cleaning-operation forms use accessible checklists and individually movable/removable sort and aggregation rows;
  selectors hide schema types the operation cannot consume safely.
- Draft generated code collapses by default when Code Preview already shows the editable source.

### Fixed

- Closing Filters / Sorts restores focus to a visible control, and required checklists use valid group guidance.
- Empty CSV/TSV files open as explicit 0-row × 0-column datasets in Pandas, Polars, and DuckDB; malformed non-empty
  input still fails in its native reader.
- The installed dataframe surface uses declared VS Code foreground/background tokens.
- Polars treats CSV, TSV, Parquet, and JSONL paths literally rather than expanding glob characters.
- Multi-million-row grids map their logical range onto a bounded browser scroll canvas while preserving restored
  positions, keyboard navigation, and Previous/Next targets.
- Removing the last value or predicate removes its filter structurally. Filters / Sorts keeps remaining conditions and
  sorts visible and independently removable.

## [1.0.0] - 2026-07-28

### Added

- Added exact numeric minimum and maximum values to column-header Insights and the Summary drawer, with accessible
  numeric, categorical, Boolean, and datetime visuals.
- Added stable release packaging that builds one VSIX with its checksum and provenance receipt. Publication checks the
  tag, source, versions, package inventory, channel, changelog, documentation, and archive, then publishes those same
  bytes without rebuilding.
- Added **Change Import Options** to file grids, initial-load errors, editor actions, and the Command Palette. Success
  preserves the public session, cleaning plan, draft, and view; cancellation or failure leaves confirmed state intact.
- Added **Open in Open Wrangler** to supported-file editor toolbars and tab menus alongside Explorer and Command
  Palette entry points. Cursor receives a default pinned action that explicit user settings can override.
- Added selectable Cleaning Steps history with paged input/output inspection, stable cell and column highlighting,
  generated code through the chosen step, and **Original Data** restoration.
- Added a native lazy DuckDB backend for CSV/TSV, Parquet, and JSONL files, including viewing, profiling, all 27
  deterministic operations, generated code, draft/history, and CSV/Parquet export without converting through Pandas,
  Polars, or Arrow.
- Added opt-in Pandas and DuckDB runtime benchmarks. Polars remained the strict release-performance gate, and runtime
  timing stayed separate from editor first paint.
- Added **Revalidate Runtime Dependencies** for an environment left uncertain by an interrupted guarded dependency
  change. It validates the retained recovery marker under the package-root lock and never installs, removes,
  overwrites, ignores, or expires packages or recovery state.

### Changed

- Stable documentation links directly to Visual Studio Marketplace and Open VSX while retaining checksummed GitHub
  Releases for manual and offline installation.
- Virtual-grid scrolling now retains its listener across profiling/loading rerenders and reconciles scrolls made while
  a page is busy.
- Name-addressed Pandas filtering, sorting, and distinct-value lookup reject duplicate labels and display collisions
  such as integer `7` versus string `"7"`. Stable-ID cleaning and ordinary paging remain available.
- Import-option actions commit their disabled state before native prompts and restore focus only when the originating
  webview still owns it.
- Preview tags are handled only by the preview workflow. Stable publication uses the checked candidate bytes without
  rebuilding them.
- Package verification rejects path collisions, non-portable archive names, malformed preview metadata, unexpected
  files, unsupported compression or encryption, CRC mismatches, and source/package inventory drift.
- Open VSX and Visual Studio Marketplace publication remained disabled until their publisher accounts and agreements
  were ready.
- VS Code and Cursor were first-class, release-blocking desktop targets for this release, with full automated and
  release test matrices. Other VS Code-based desktop IDEs were experimental; Open VSX discovery did not establish
  compatibility, and browser-hosted `vscode.dev` was outside the local-runtime scope.
- Manual notebook launches stay with the visible notebook through prompts and focus changes. Code insertion checks
  that document again before editing and reports an unprovable result as indeterminate without retrying it.
- The notebook renderer is self-contained in the VSIX. Pandas and Polars formatter registration preserves
  `text/plain` and explicit user HTML formatters while suppressing only the default dataframe HTML.
- Interpreter discovery stops on cancellation, trust loss, or disposal and accepts only fully qualified executables.
  The Python extension is optional. Each workspace root owns its runtime process, so a late response from one root
  cannot replace another root's session.
- Dependency installation names the requirements and interpreter in a confirmation dialog. It stops affected runtimes
  and only its affirmative button starts isolated pip without user packages. Only configured network and index
  settings are inherited. An interrupted change blocks runtime startup until the user runs **Revalidate Runtime
  Dependencies**. Successful probes are cached for the same interpreter and requirement set; failures are not cached.
- Excel accepts one sheet name or zero-based index. Delimited-file options reject Excel fields and unsupported
  multibyte delimiter or quote combinations before startup. Changing engines restores the plan, draft, view,
  generated code, and warnings.
- Cold opens have a longer startup deadline. Backend preparation happens before request dispatch, including optional
  PyArrow setup for affected Polars Excel environments. Normal shutdown waits for the owned process; forced recovery
  can kill only that process and waits before replacing it.
- Saved notebook output originally opened a read-only view over captured rows, with a separate action for a linked live
  variable. Static output still worked without the extension host. Python and TypeScript enforce the same row, column,
  cell, byte, text, depth, and node limits. Captured filters and sorts use the same typed values as live data, and lazy
  Polars collects only the displayed page.
- Notebook actions, cleanup, and code insertion stay with the originating document and kernel. Split focus or another
  document at the same URI cannot redirect them.
- The grid requests row and column windows while keeping full-schema filtering, sorting, accessibility coordinates,
  and generated code. Each returned value stays aligned with a stable column ID.
- File actions preserve local or VS Code remote URIs, handle suffixes case-insensitively, and reject untitled, virtual,
  missing, inaccessible, directory, special, disabled, and unsupported targets before startup.
- **Export Generated Script** always uses the Save dialog. It rejects the source itself, equivalent paths, links,
  directories, and another remote host, then writes through a flushed temporary file and atomic rename.
- The first grid appears before background profiling. Interactive reads may overtake profiles, while mutations,
  exports, and close remain exclusive. Late pages and failed profiles cannot replace the current view.
- Lazy file sessions detect replacement, resize, schema change, and deletion around every read. They clear stale
  caches, ask the user to reopen, and remain closable.
- A failed mutation restores the last confirmed plan, draft, data, code, view, profiles, selection, and focus.
- Webview messages reject the wrong origin or malformed protocol data before changing state. Runtime, persistence,
  notebook-output, and transport messages also reject malformed IDs, revisions, columns, paths, and view identities.
- Cleaning operations use stable column IDs. Pandas can therefore address duplicate and non-string labels by
  position, while Polars and DuckDB use validated native names.
- Categorical encoders avoid output-name collisions and ignore the specified null or blank categories. Text, numeric,
  datetime, grouping, and by-example behavior now matches generated code across supported engines, including nulls,
  decimals, wide nullable Pandas values, and checked 38-digit integer arithmetic.
- Draft diffs use the immediately preceding committed schema, while edited latest steps use their recorded input.
  Only one draft may be open; add/edit entry points remain disabled until Apply or Discard.
- The operation builder is modal, traps focus, hides its background from assistive technology, and restores the
  opener or a stable workbench fallback.
- Operations reject transformed dataframes with no visible columns, while immutable zero-column sources remain
  viewable where supported. Empty or duplicate column IDs and noncontiguous positions are rejected before display.
- Cancelling a request waits for that request's result instead of pretending running work stopped. Ambiguous notebook
  mutations, exports, and session opens are not retried automatically, and uncertain opens receive one cleanup
  attempt.
- Cleaning and viewing state are stored separately and tied to the confirmed backend, so fallback cannot replay a plan
  through another engine.
- Dependency probes enforce supported engine/format versions, including DuckDB `>=1.4.5,<1.6`. Dependency installation
  remains an explicit, trusted user action.
- Legacy `.xls` files use `xlrd>=2.0.1` in Pandas and Calamine/`fastexcel>=0.9` in Polars. The `utf8-lossy` option is
  a Pandas replacement-decoding policy; invalid bytes become U+FFFD and bypass engines that cannot represent it.
- Distinct values with equal frequency sort by display text across Pandas, Polars, and DuckDB.
- Webview bundles use relative asset URLs and a CSP that allows their origin, so the packaged Codicon font loads
  in VS Code and Cursor.
- Preview releases use Marketplace-compatible numeric versions with `preview: true` and publish the same checksummed
  VSIX to every registry.

## [0.2.0-alpha.1] - 2026-07-15

### Added

- Added the initial 1.0 milestone, release automation, contributor documentation, and original extension and Activity
  Bar icons.
- Added protocol-v2 schemas, generated TypeScript contracts, Python validation, typed cells, correlated cancellation,
  timeouts, and structured diagnostics.
- Added concurrent session IDs, per-session serialization, stale-revision rejection, cleanup, and runtime replay.
- Added Python 3.10 to 3.14 environment resolution, engine/format probes, and confirmation before dependency install.
- Added two-axis grid virtualization, resizable columns, keyboard navigation, column search, responsive Insights, and
  progressive profiles.
- Added native Operations, Summary, Filters / Sorts, and Cleaning Steps views plus Code Preview.
- Added CSV/TSV delimiter, encoding, quote, and header options; Excel sheet selection; configurable file types and
  viewing behavior; and advanced AND/OR filters with null/NaN operators.
- Added a 27-operation Pandas/Polars registry with native execution and generated code.
- Added revision-safe preview, typed diffs, apply/discard, latest-step edit, undo, plan replay, and a searchable native
  operation builder.
- Added workspace-scoped cleaning/draft/view persistence, editable code copy/script export, and atomic Pandas/Polars
  CSV/Parquet export.
- Added deterministic Transform by Example synthesis with ambiguity warnings and matching live/generated execution.
- Added MIME-v2 notebook snapshots, permission-aware formatters, live variables, runtime transfer, kernel
  restart/replay, and exact-origin code insertion.
- Added generated command, setting, operation, protocol, and MIME reference documentation.
- Added source reopening and Getting Started commands.
- Added private row lineage and stable column identities for structural diffs, duplicate Pandas labels, grouping,
  reorder, rename, and latest-step edits.
- Added accessibility and visual coverage for light, dark, high-contrast, zoomed, responsive, Unicode, empty, loading,
  error, and recovery states.
- Added release-size Polars performance checks and cross-engine file/operation edge coverage.

### Changed

- Package publisher changed from `local` to `Matt17BR`.
- File-only use no longer declares Jupyter as a hard dependency.
- Supported Python versions are 3.10 through 3.14.
- File-backed Polars CSV/TSV, Parquet, and JSONL inputs remain lazy through filters, sorts, projections, and pages.
- Custom-editor panels now initialize consistently through the contributed editor path.
- Column actions and resizing provide zoom-safe touch targets and keyboard resizing; loading, recovery, and generated
  code expose accessible status and focus.
- Polars nested dtypes use their outer container, Excel sheet indexes are zero-based, and failed lazy opens retain no
  partial session.
- Transformation validation rejects malformed options, filters, sorts, and aliases before execution. Pandas/Polars
  runtime and generated code agree on null, category, group, numeric, and Unicode behavior.
- Standalone Python startup is single-flight, restart-safe, and stops after its final session closes.
- Code-copy and script-export notifications no longer keep commands open while waiting for a toast to close.
- Notebook kernels receive the packaged pure-Python runtime through the stable API without reading the extension
  filesystem.
- Saved notebook snapshots no longer treat null numeric cells as zero, and multi-column sorts honor explicit null
  placement.
- Webview scrollbars and multi-select states use VS Code theme tokens.

### Release status

- This version remained a preview and did not create a `1.0.0` tag. See the current feature-parity matrix for present
  support.

## [0.1.0] - 2026-06-01

- Initial Pandas/Polars viewing prototype.
