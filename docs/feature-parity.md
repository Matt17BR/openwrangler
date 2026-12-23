# Feature parity matrix

This is the capability ledger for Open Wrangler. The generated [interface reference](reference.md) is authoritative for
command, setting, protocol, MIME, and operation names.

**Done** means implemented and verified by its owning tests. **Partial** means usable with documented limitations.
**Unavailable** means not implemented. **Out of scope** means deliberately excluded.

The Pandas and Polars rows below are required for stable releases.

| Surface                                                     | Pandas | Polars | Status | Required evidence                                                                                                                                                                                                                             |
| ----------------------------------------------------------- | -----: | -----: | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File entry points; Windows Polars JSONL excludes glob paths |    Yes |    Yes | Done   | Native readers, default editors and launch surfaces within the path limits below; test:python/tests/test_pandas_engine.py; test:python/tests/test_polars_engine.py; record:docs/testing.md                                                    |
| Notebook variable viewer and toolbar                        |    Yes |    Yes | Done   | Exact-notebook and Interactive opens; test:src/test/notebookPreviewCoordinator.unit.test.ts; record:docs/testing.md                                                                                                                           |
| Inline notebook renderer and full-view expansion            |    Yes |    Yes | Done   | Bounded MIME rendering and exact live-value expansion; test:src/test/notebookRenderer.unit.test.ts; record:docs/testing.md                                                                                                                    |
| Virtual grid, column sizing, navigation                     |    Yes |    Yes | Done   | Projected virtualization, pinned columns, keyboard navigation, range copy, and column copy; test:src/test/webview.component.test.tsx; record:docs/testing.md                                                                                  |
| Dataset summary and quick insights                          |    Yes |    Yes | Done   | Native profiles, exact sums, typed extrema and accessible charts; test:src/test/numericSummary.component.test.tsx; test:python/tests/test_polars_engine.py                                                                                    |
| Basic and advanced viewing filters                          |    Yes |    Yes | Done   | Typed filters and value-preserving history; test:python/tests/test_filter_logic.py; test:src/test/filterPanel.component.test.tsx; test:src/test/filterHistory.unit.test.ts                                                                    |
| Multi-column viewing sorts                                  |    Yes |    Yes | Done   | Ordered priorities and stable native execution; test:python/tests/test_pandas_engine.py; test:python/tests/test_polars_engine.py                                                                                                              |
| Editing mode and operation catalog                          |    Yes |    Yes | Done   | Supported catalog operations including Slice rows and Combine columns, and the installed picker; test:python/tests/test_operations.py; test:python/tests/test_slice_combine.py; test:src/test/operations.unit.test.ts; record:docs/testing.md |
| Draft preview and data diff                                 |    Yes |    Yes | Done   | Typed identity diff plus preview/apply rollback; test:src/test/dataGridDiff.component.test.tsx; record:docs/testing.md                                                                                                                        |
| Cleaning-step history, edit, discard, undo                  |    Yes |    Yes | Done   | Latest and earlier step edit/delete, suffix replay, discard, and undo; test:src/test/sessionCoordinator.planRewrite.unit.test.ts; record:docs/testing.md                                                                                      |
| Generated code preview                                      |    Yes |    Yes | Done   | Native read-only Python/R document tab and runtime-equivalent execution; test:src/test/codePreviewSynchronization.unit.test.ts; record:docs/testing.md                                                                                        |
| Sort/filter cleaning steps                                  |    Yes |    Yes | Done   | Stable-reference live and generated contracts; test:python/tests/test_operation_edges.py; record:docs/testing.md                                                                                                                              |
| Select/drop/rename/clone/cast/formula/length                |    Yes |    Yes | Done   | Stable lineage, duplicate-label handling, and generated parity; test:python/tests/test_operation_edges.py; record:docs/testing.md                                                                                                             |
| Drop missing/duplicate rows                                 |    Yes |    Yes | Done   | All public row-reduction modes and generated parity; test:python/tests/test_operation_edges.py; record:docs/testing.md                                                                                                                        |
| Mark duplicate groups                                       |    Yes |    Yes | Done   | Retained-row flags with native equality and generated parity; test:python/tests/test_mark_duplicates.py; record:docs/testing.md                                                                                                               |
| Fill missing values                                         |    Yes |    Yes | Done   | Typed global, fallback, directional, grouped, and interpolation methods; test:python/tests/test_operation_edges.py; record:docs/testing.md                                                                                                    |
| One-hot and multi-label binarization                        |    Yes |    Yes | Done   | Null, blank, collision, and generated-code parity; test:python/tests/test_operation_edges.py; record:docs/testing.md                                                                                                                          |
| Find/replace/strip/split/case transforms                    |    Yes |    Yes | Done   | Text transforms, find-bar Replace, split, and portable regex; test:python/tests/test_operation_edges.py; test:python/tests/test_replace_matches.py                                                                                            |
| Scale/rank/round/floor/ceiling/datetime format              |    Yes |    Yes | Done   | Live/generated numeric and datetime contracts; test:python/tests/test_dense_rank.py; test:python/tests/test_round_number.py; record:docs/testing.md                                                                                           |
| Group and aggregate                                         |    Yes |    Yes | Done   | Ordered groups and normalized numeric aggregation; test:python/tests/test_group_numeric_parity.py; record:docs/testing.md                                                                                                                     |
| Custom engine-native code                                   |    Yes |    Yes | Done   | Trusted isolated input, output validation, and executable native code; test:python/tests/test_pandas_engine.py; test:python/tests/test_polars_engine.py                                                                                       |
| String/datetime/new-column by example                       |    Yes |    Yes | Done   | Typed table with row prefill, JSON editor, picker, and rule chips; test:src/test/byExampleModel.unit.test.ts; test:python/tests/test_by_example.py; record:docs/testing.md                                                                    |
| Copy/script/notebook code export                            |    Yes |    Yes | Done   | Editable-buffer copy, reusable and runnable source-safe script save, and session-pinned notebook insertion; test:src/test/nativeViewExportCommands.unit.test.ts; test:python/tests/test_runnable_script.py                                    |
| CSV and Parquet data export                                 |    Yes |    Yes | Done   | Configurable serialization, Parquet compression, and host-owned publication; test:python/tests/test_configurable_export.py; test:src/test/nativeViewExportCommands.unit.test.ts                                                               |
| Runtime selection, setup, change, clear                     |    Yes |    Yes | Done   | Resource-scoped selection, dependency confirmation, engine change, and cleanup; test:src/test/runtimeCommands.unit.test.ts; record:docs/testing.md                                                                                            |
| Original icons, native views, themes, accessibility         |    N/A |    N/A | Done   | Theme-token UI, keyboard semantics, and editor views; test:src/test/webview.component.test.tsx; record:docs/testing.md                                                                                                                        |
| Runtime crash/reload/session replay                         |    Yes |    Yes | Done   | Backend-pinned replay, closure-aware follow-ups, and cleanup; test:src/test/sessionCoordinator.recovery.unit.test.ts; record:docs/testing.md                                                                                                  |
| Column-projected grid-block transport                       |    Yes |    Yes | Done   | Bounded row/column windows with native projection pushdown; test:src/test/appColumnProjection.component.test.tsx; record:docs/testing.md                                                                                                      |
| Duplicate/non-string Pandas column operations               |    Yes |    N/A | Done   | Positional binding, stable IDs, index fidelity, and replay; test:python/tests/test_pandas_engine.py; test:python/tests/test_pandas_index_fidelity.py                                                                                          |
| Restricted Mode and trust-gated execution                   |    N/A |    N/A | Done   | Untrusted execution denial and trusted installed journey; test:src/test/packageManifest.unit.test.ts; record:docs/testing.md                                                                                                                  |
| Installed-editor first-usable-grid performance              |    Yes |    Yes | Done   | Runtime benchmark harness and packaged editor smoke; test:python/tests/test_performance_harness.py; workflow:.github/workflows/performance.yml; record:docs/testing.md                                                                        |
| VS Code package acceptance and compatibility seam           |    N/A |    N/A | Done   | Packaged VSIX acceptance in VS Code and bounded Linux Cursor platform smoke; workflow:.github/workflows/release-candidate.yml; record:docs/testing.md                                                                                         |

## Supported environments

- Desktop VS Code (qualified on Linux, macOS, and Windows); Cursor receives bounded Linux smoke coverage and remains experimental.
- Python 3.10 to 3.14 with Pandas 2.x/3.x, Polars 1.x, and DuckDB 1.5.4+/2.0.x. Polars and DuckDB provide local large-data and SQL execution without a JVM.
- R 4.4 and 4.5 with native `base`, `dplyr`, `data.table`, and `collapse` cleaning libraries.
- Workspace Trust is required for all runtime execution, package installation, custom code, and exports.

## Files and exports

- Supported file formats: CSV, TSV, Parquet, JSONL, and Excel (`.xlsx`, `.xls`). Parquet and Excel open in Open Wrangler by default; CSV, TSV, and JSONL remain optional viewers.
- Polars JSONL excludes glob-metacharacter paths on Windows. DuckDB does not support Excel files.
- Data exports write CSV, Parquet, JSON Lines (`.jsonl`), Excel (`.xlsx`), or Arrow IPC (`.feather` and `.ipc`) to a new user-selected destination via atomic replacement. Parquet export accepts `snappy`, `zstd`, or `gzip` compression. Python Excel export uses `openpyxl`; R Parquet and Feather export use `arrow`, R Excel export uses `writexl`, and R JSON Lines export uses `jsonlite`. Duration columns export in the shared Python `timedelta` spelling across every engine (with 9 fractional digits for nanoseconds) and stay native durations in Parquet.
- **Open Wrangler: Export Runnable Script** saves a standalone Python or R script from an editing file session with at least one applied step. The script takes `input_path` and `output_path`, chooses CSV, Parquet, JSON Lines, Excel, or Feather from the output extension, and refuses to overwrite its input. Supported inputs are CSV, TSV, Parquet, JSON Lines, and Excel where the selected engine reads them. Exported scripts use the session's input format and only include edge-case schema helpers when the session needs them.
- **Open Wrangler: Open Table from Clipboard** parses clipboard CSV or TSV into a private CSV file under workspace storage, opens it immediately in Open Wrangler, and removes the scratch file when the editor closes. Malformed input, ragged rows, unbalanced quotes, and oversized clipboards are reported without touching user files; test:src/test/clipboardTable.unit.test.ts; test:src/test/clipboardScratchTable.unit.test.ts; test:src/test/fileOpen.unit.test.ts

## Sessions and generated code

- Viewing filters, sorts, find, columns, and profiles never alter the cleaning plan or underlying source.
- The grid **Copy as** menu copies the selected cells as a Markdown table, JSON, CSV, an R `tribble()`, or a Python dict, bounded to 500 rows, 50 columns, 10,000 cells, and 4 MiB with a visible truncation notice; test:src/test/gridClipboardFormats.unit.test.ts; test:src/test/dataGridClipboard.component.test.tsx; test:scripts/test-webview-browser.mjs
- Column pinning and reordering are non-destructive view state saved with the session. Pinned columns form a sticky leading group while the grid scrolls horizontally, and **Commit order as step** turns the current display order into a draft `selectColumns` step; test:src/test/appColumnLayout.component.test.tsx; test:scripts/test-webview-browser.mjs
- **Promote filters** and **Promote sort** in the viewing query bar, and **Open Wrangler: Promote View Filters to Cleaning Step** and **Open Wrangler: Promote View Sort to Cleaning Step**, turn active viewing rules into a draft `filterRows` or `sortRows` step with a preview and generated code. Applying the step clears only the promoted viewing rule so rows are not filtered or sorted twice, and discarding it keeps the view unchanged; test:src/test/appViewPromotion.component.test.tsx; test:scripts/test-webview-browser.mjs
- Every editing backend generates readable, standalone code (Python or R) matching live execution, with only the helpers needed by the plan.
- **Export Generated Script** saves the reusable `clean_data(df)` function for notebooks, documents, and libraries. **Export Runnable Script** adds the file input and CSV, Parquet, JSON Lines, Excel, or Feather output CLI for eligible file sessions.
- **Save Plan as Recipe** stores up to 50 confirmed built-in file plans (256 KiB total) in workspace storage without source paths, import options, drafts, or Custom Code. **Apply Recipe** opens another file or previews the recipe on the active file through the copied-plan column-matching flow, using the active or configured engine when every step replays while preserving R libraries, and **Rename Recipe** and **Delete Recipe** manage saved recipes; applying requires Workspace Trust; test:src/test/recipeStore.unit.test.ts; test:src/test/fileOpen.unit.test.ts
- Polars and DuckDB Custom Code captures materialize their result before paging; DuckDB file custom results may use temporary disk storage.

## Cleaning operations

- All 41 cleaning operations are defined across the catalog, with these engine-specific exclusions: Pandas omits `extractStructFields` and `explodeList`; DuckDB omits `explodeList`, and retained DuckDB notebook relations exclude `customCode`. Native R (`base`, `dplyr`, `data.table`, `collapse`) supports all 41 operations, including Slice Rows, Combine Columns, Lookup Columns (join from another file by key), Pivot Wider/Longer, Mark Duplicate Groups, Fill Missing Values, One-hot and Multi-label Binarize, By Example synthesis, and Custom Code.
- **Formula column** supports a legacy single binary operation and ordered chains of 1 to 8 arithmetic terms using `add`, `subtract`, `multiply`, `divide`, `modulo`, and `power`, evaluated left to right with explicit parentheses. Pandas, Polars, DuckDB, and all four R libraries fold their existing single-operation live and generated-code primitives. The Formula Builder previews the expression live and exposes keyboard-accessible add, move, and remove term controls; test:python/tests/test_chained_formulas.py; test:src/test/operationBuilder.component.test.tsx; test:scripts/test-webview-browser.mjs
- Convert Type follows the shared contract in `fixtures/convert-type-contract.json`, including Duration to Text in the shared `timedelta` format. List and Struct to Text stay uniformly unoffered across every engine until they share a text format.
- One-hot duration column names use the shared `timedelta` spelling across every engine. Multi-label splits multi-character delimiters literally across Pandas 2, Pandas 3, Polars, DuckDB, and R.

## DuckDB experimental file support

- DuckDB supports read-only database tables, native cleaning and export for retained DuckDB notebook relations, and experimental file editing for CSV, TSV, JSONL, and Parquet (Excel is unsupported).
- DuckDB stores durations at microsecond precision (nanosecond Parquet durations truncate the last three fractional digits), and intervals with months cannot be exported to Parquet.

## Native R support

Native R executes directly in R without routing through Python; see [Architecture](architecture.md#native-r) and [Testing](testing.md#native-r-editor-dependencies).

### Stable R scope

- **Stable:** Live IRkernel notebook dataframes (ordinary `data.frame`, `tibble`, `data.table`, and `data.frame` subclasses), local managed R files (CSV, TSV, Parquet, JSONL/NDJSON, Excel), and direct `.R`, `.Rmd`, and `.qmd` document runs on Linux, macOS, and Windows in VS Code. Live notebook coverage includes viewing, exact profiling, cleaning, history, generated R code copy/save/insertion, CSV/Parquet export, and restart recovery.
- **Preview:** R terminal dataframe sessions.

### R cleaning libraries

- Users can choose `base`, `dplyr`, `data.table`, or `collapse` in the engine picker or via `openWrangler.defaultRLibrary`.
- Optional packages are required only for the library or format selected (`arrow` and `nanoparquet` for Parquet, `arrow` for Feather, `jsonlite` for JSON Lines export, `bit64` for 64-bit integers, `clock` for exact timestamps, `readxl` for Excel input, `writexl` for Excel export, and the selected cleaning library).

### Frames, cleaning, and export limits

- All four R libraries open, view, profile, clean, and export timezone-free and nanosecond Parquet timestamps (`clock`), 64-bit integers (`bit64`), and durations (`difftime`) with exact profiles and shared duration formatting.
- Grouped/indexed R frames open as ungrouped copies for cleaning while leaving the user's original R object untouched.
- R reads local files into memory; very large datasets retain copies during editing.
