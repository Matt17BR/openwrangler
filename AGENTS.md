# Open Wrangler

VS Code extension with bundled Python and native R runtimes.

## Commands

```bash
npm run check                          # Prettier, ESLint, Ruff, Pyright, protocol, reference, tsc, docs, licenses
npm test                               # Script, Vitest, and Python tests
npm run build                          # Build extension + webviews
npm run package:dev                    # Build local openwrangler-dev.vsix
pytest python/tests                    # Python runtime tests (Python 3.10 or newer venv)
OPEN_WRANGLER_R_FRAME_CASE=profiling Rscript r/tests/frame_contract.R
```

Set `OPEN_WRANGLER_PYTHON` to an absolute Python 3.10+ executable (or prepare `.venv`) before running `npm run check`.

## Architecture

- `src/extension/`: VS Code host, commands, custom editors, notebook integration, sessions, runtime processes.
- `src/shared/`: Versioned v5 protocol types (`protocol/openwrangler.v5.schema.json`), shared models and validation.
- `src/webviews/`: React UI (zero Node APIs, strict CSP, VS Code theme tokens).
- `python/openwrangler_runtime/`: Engine-native Python backends (`pandas`, `polars`, `duckdb`), profiling, codegen, export.
- `r/openwrangler_runtime/`: Native R runtime (`base`, `dplyr`, `data.table`, `collapse`). Never routes through Python.

Keep behavior in its owning layer. Change shared contracts explicitly and regenerate derived artifacts (`npm run generate:protocol`, `npm run generate:reference`) rather than hand-editing generated files.

## Hard Boundaries

- **Independence:** Built independently. Never copy Microsoft Data Wrangler code or assets, and never inspect or retain Microsoft Data Wrangler package contents.
- **Engine-native:** Polars must not convert through Pandas. DuckDB must not convert through Pandas, Polars, or Arrow, except for writing `.feather` and `.ipc` files: DuckDB has no native Feather writer, so that export path calls `to_arrow_table()` strictly for Arrow IPC serialization. Transforms, viewing, profiling, and CSV, Parquet, JSONL, and XLSX exports stay conversion-free. R never routes through Python.
- **Source safety:** Viewing filters/sorts never mutate plans or sources. Open Wrangler never overwrites source files. Exports require explicit destinations and atomic replacement.
- **Trust & validation:** Execution, package installation, custom code, and exports require Workspace Trust. Validate every process/webview boundary, reject stale correlated results, keep payloads bounded and strict-JSON-safe, and use `Map`/`Set` for user-derived keys.
- **Live/generated parity:** Generated cleaning code and live execution must agree across every supporting engine, with readable scripts.

## Engineering Taste

- **Decision hygiene:** Classify constraints before choosing: hard constraint (correctness, safety, user requirement), reversible choice, or convention/habit. Never use repo precedent ("matches existing", "already working", "less churn") as a merits argument; list it only as a separate concrete migration cost after comparing 3+ options (including removing or replacing the incumbent) against requirements. Reopen a choice whenever the user has a hunch, a tool needs 2+ workarounds, or you catch yourself arguing from consistency.
- **Codebase over prose:** Prefer types, assertions, linters, and focused tests over long markdown instructions. Do not append bugfix diaries to architecture docs.
- **Minimal, verified diffs:** Fix root causes in the owning layer. Measure performance-sensitive changes empirically on representative inputs before keeping them.
- **Public prose:** Follow `docs/writing-style.md` (concise maintainer voice, no em dashes or en dashes).
- **Upstream version freshness:** Before auditing dependencies or cutting a release, query live upstream registries (PyPI, CRAN/R, python.org) rather than assuming version pins in the repo or model memory are current. Do not add upper version ceilings to user-facing runtime requirements unless a specific release is proven broken (prefer targeted `!=x.y.z` exclusions).
- **Release boundary:** Land product and doc changes before a release PR. Follow `docs/releasing.md` and never rebuild or retag a candidate once qualification begins.

## Docs

- `docs/architecture.md`: Layer contracts, protocol invariants, engine rules, security boundaries.
- `docs/feature-parity.md`: Supported surfaces, engine availability, current limitations.
- `docs/testing.md`: Test suites, editor scenarios, artifact safety rules.
- `docs/releasing.md`: Packaging, versioning, qualification, publication, recovery.
- `docs/reference.md`: Generated public interface reference (never edit by hand).
- `docs/writing-style.md`: Public, issue, PR, commit, and release prose rules.
