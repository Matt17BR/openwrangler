# Architecture

Open Wrangler is a VS Code extension that pairs a TypeScript host and React webviews with bundled Python and native R runtimes.

## Layer Map

| Layer            | Directory                      | Responsibility                                                                                                                                            |
| ---------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extension host   | `src/extension/`               | VS Code commands, custom editors, notebook/terminal discovery, session coordination, runtime process lifecycle, exports, and Workspace Trust checks.      |
| Shared protocol  | `src/shared/`                  | Versioned v5 schema types (`protocol/openwrangler.v5.schema.json`), validation, filter/operation models, and view-state encoding.                         |
| Webviews         | `src/webviews/`                | Virtual grid, column profiles, filters, operation builder, and notebook output renderer. No Node APIs.                                                    |
| Python runtime   | `python/openwrangler_runtime/` | Standalone record-separated JSON stdio server, session state, engine-native dataframe execution, profiling, readable code generation, and export writers. |
| Native R runtime | `r/openwrangler_runtime/`      | Native R frame contract, process/kernel/interactive agents, cleaning operations, readable R code generation, and exports.                                 |

Detailed per-operation semantics, edge cases, and regression coverage live in the owning source modules and test suites rather than duplicated here.

## Sources, sessions, and data flow

- Entry points: local/remote files (CSV, TSV, Parquet, plain JSON arrays, JSONL/NDJSON, `.gz`/`.zst` compressed
  CSV/TSV/JSONL, Excel, Arrow IPC/Feather, RDS/RData, SPSS/Stata/SAS), dataset folders and globs, local Delta Lake and
  Apache Iceberg tables, clipboard tables (CSV, TSV, Markdown, JSON), live Python/R notebook variables, saved notebook
  outputs, R terminals, DuckDB and SQLite database tables, and R/literate script documents.
- Every open source gets an isolated session bound to the exact owner that opened it (file path, interpreter, kernel, R terminal, or document). Async callbacks never recover provenance from whichever editor or kernel happens to be active after an `await`.
- **Viewing** and **Editing** are separate modes. Viewing filters, sorts, searches, and column profiles never modify
  the cleaning plan or source data. Editable files and live notebook variables can switch between Viewing and Editing
  in place (and triggering a transform from Viewing promotes cleanly to Editing). Editing maintains a versioned step
  plan with draft preview, data diff, undo/redo, and earlier-step edit/delete with suffix replay.
- Switching engines or R libraries creates an independent copy and replays applied steps against the new backend without mutating the original source.

## Protocol and publication

- Host and runtimes communicate over versioned, strict-JSON protocol v5 frames (`protocol/openwrangler.v5.schema.json`). Stdio transports terminate each UTF-8 JSON record with an ASCII Record Separator (`\x1e`) and bound frames at the read boundary; the interactive Jupyter R adapter keeps its private mailbox framing around the same canonical envelope shapes.
- Every request carries a monotonic correlation identity and session revision. Stale responses are discarded at the coordinator boundary.
- Mutations publish atomically as one confirmed snapshot or restore the prior state on failure.
- Generated protocol types and limits are produced by `npm run generate:protocol` and must stay synchronized with `protocol/openwrangler.v5.schema.json`.
- The same schema carries the operation catalog metadata and column type rules used to generate TypeScript, Python, and R catalog files. Parameter bounds, reference fields, and operator sets come from those generated definitions rather than separate hand-maintained tables.
- Shared expression and clause IR helpers in `python/openwrangler_runtime/expression_ir.py` and `r/openwrangler_runtime/expression_ir.R` lower formula chains, predicates, filter models, text transforms, datetime operations, and window clauses to one canonical shape for live execution and generated code.

## Schemas and bounded transport

- Schemas crossing runtime, host, or webview boundaries assign stable, unique, non-empty column IDs and contiguous positions, supporting duplicate and non-string column labels positionally.
- Grid pages are column-projected and row-windowed. Pages, profiles, value choices, notebook captures, and diagnostics enforce strict UTF-8 JSON and explicit byte/node/depth caps.
- User-derived keys in TypeScript belong in `Map` or `Set`, never plain object properties.

## Engine boundaries and capabilities

Every backend executes natively in its own engine:

- **No cross-engine detours:** Polars never converts through Pandas; DuckDB never converts through Pandas, Polars, or Arrow, except that `.feather` and `.ipc` export calls `to_arrow_table()` solely to serialize Arrow IPC because DuckDB has no native Feather writer. Transforms, viewing, profiling, and CSV, Parquet, JSONL, and XLSX exports stay conversion-free. Native R never routes through Python.
- **Cross-engine consistency:** View filter literals, portable regexes, Convert Type rules, duration text (`timedelta` spelling, 9 digits for nanoseconds), One-hot duration names, and CSV duration exports follow shared fixtures under `fixtures/`.
- **Custom Code:** Runs only in trusted workspaces against an isolated session copy, validates the returned dataframe before committing, and never mutates the caller's original object.

### Generated code

- Every editing engine (`pandas`, `polars`, `duckdb`, and R `base`, `dplyr`, `data.table`, `collapse`) generates standalone, readable scripts that match live execution.
- Each step binds its target column's native type privately (never persisted to saved steps) and maps it to broad type families so scripts emit only the code those families require.
- Scripts omit upfront defensive schema/type preambles so the output stays short, idiomatic, and directly editable across compatible column types. In DuckDB, `validate_result` runs only when a step emits a deferred SQL `error(...)` check.
- Helpers are emitted only when needed, with plain names and short docstrings, guarded by size and parity contract tests (`fixtures/generated-code-plans.json`).
- The host presents generated code in a native read-only `openwrangler-code:` document tab, so syntax highlighting, find, themes, and copy behavior use the editor's own text controls.

### Pandas

- Supports Pandas 2.x and 3.x (including Copy-on-Write, Arrow-backed string/nullable dtypes, duplicate labels, non-string labels, and preserved index fidelity).
- Defers `pyarrow` imports until a frame actually uses Arrow storage, so minimal environments can open CSV or legacy `.xls` files without `pyarrow`.
- Computes single-precision float statistics in double precision to match Polars, DuckDB, and R.

### Polars

- Executes lazily where supported (`LazyFrame` scans, projection pushdown, streaming/bounded collection) while keeping live page projection and generated code native to Polars expressions.
- Uses explicit literal handling for paths and delimiters and matches shared duration, datetime, and regex contracts.

### DuckDB

- Supports DuckDB 1.5.4+ and 2.0.x alongside each other without relying on removed `DuckDBPyRelation.fetchone()` calls or deprecated SQL lambda syntax.
- Supports read-only database tables, retained notebook relations, and native file editing (CSV, TSV, JSON, JSONL, Parquet, including `.gz` and `.zst` compressed text files; Excel is not supported in DuckDB).
- Reads and writes Parquet Duration columns with standard Arrow metadata so durations round-trip across Pandas, Polars, DuckDB, and R.

### Native R

Native R has its own runtime (`r/openwrangler_runtime/`) and execution owners; see [ADR 0001](decisions/0001-native-r-runtime.md) for the boundary rationale.

- Supports four user-selectable cleaning libraries (`base`, `dplyr`, `data.table`, `collapse`) for both live execution and generated R scripts, while sharing native import, profiling, and export owners.
- Preserves exact 64-bit integers (`bit64::integer64`), timezone-aware and timezone-free nanosecond timestamps (`clock`), and `difftime` durations formatted in the shared `timedelta` text spelling.
- Supports ordinary dataframes and `data.frame` subclasses (grouped/rowwise tibbles, `data.table` with keys/indices, `collapse` frames) by operating on an ungrouped copy without mutating the user's object.

#### Local files

- Local R file sessions and `.R`, `.Rmd`, and `.qmd` document runs are Stable across Linux, macOS, and Windows. They run in a dedicated managed R process (`process_agent.R`) so cancellation and crashes stay isolated from interactive R terminals or Jupyter kernels.

#### Viewing and profiling

- Column profiles, dataset statistics, duplicate counts, and value choices are exact at every size across Python and R.
- Large R profiles yield between batches for managed local files and reuse unchanged filter membership within bounded memory limits.
- Unfiltered R numeric/date/datetime profiles use native C/vectorized passes (`collapse::GRP` when installed) and avoid redundant per-chunk rescans while preserving exact binary64 sums and means.

## Notebook, kernel, terminal, and document provenance

- Notebook variable discovery, inline MIME previews, and code-cell insertion bind strictly to the originating notebook URI, kernel/runtime identity, and session revision.
- Inline notebook outputs use bounded MIME snapshots (`application/vnd.openwrangler.viewer.v2+json` / Pandas preview MIME) and never silently run code to refresh stale outputs.
- R terminal discovery inspects open R terminals without spawning empty R sessions when none exist; managed `.R`/`.Rmd`/`.qmd` document runs remain explicit and Workspace-Trust-gated.

## Persistence and recovery

- Cleaning plans and grid view state persist per source key without storing raw dataframe cells.
- On runtime crash, reload, or engine switch, the session coordinator replays applied steps deterministically against the pinned backend and restores confirmed state, or surfaces an actionable recovery error if the source changed incompatibly.
- Host-to-renderer synchronization correlates snapshots by generation and sync ID so debounced view-state echoes from hidden or retiring webviews never overwrite restored host state.

## Trust, source integrity, and export

- **Workspace Trust:** All Python/R runtime execution, dependency installation, custom code, and data/script exports are blocked in Restricted Mode. In untrusted workspaces, VS Code keeps its default editors and no runtime starts.
- **Custom editors:** `openWrangler.viewer` is default for Parquet, Excel, Arrow IPC/Feather, RDS/RData, and
  SPSS/Stata/SAS; `openWrangler.textDataViewer` is optional for CSV, TSV, and JSONL/NDJSON. Non-file/remote diff URIs
  render a static script-free notice instead of disposing the diff panel.
- **Read-only and watched sources:** Lazy file readers verify source file identity around reads. Watched local files
  and notebook variables refresh automatically in place when no cleaning steps or drafts are active (unless paused with
  **Freeze snapshot**), and otherwise prompt for one-click reload/replay so an external change never silently alters
  an in-progress plan.
- **Atomic exports:** Data exports (CSV, Parquet, JSON Lines, Excel, Feather, and native R RDS) and generated script
  exports always require an explicit, separate destination owned by the extension host and commit via atomic
  replacement.
- **Python dependency guard:** Uses Open Wrangler's bundled stdlib PEP 440 implementation (`_pep440.py`) so minimal environments without `pip` or `packaging` validate deterministically. Availability probes cache only clean (`missing == []`) results; missing results re-probe on the next open so external installs take effect immediately. Package installation requires explicit user confirmation and journaled validation.
- **Webview security:** Webviews enforce a strict nonce-based CSP, validate all postMessage traffic against the shared schema, and never access Node APIs or the filesystem.
