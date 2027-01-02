# Testing

## Direct source checks

Run the narrowest suite while iterating, then run `npm run check` and the relevant test owners before opening a PR.

```bash
# Static checks (Prettier, ESLint, Ruff, Pyright, protocol, reference, tsc, docs, licenses)
OPEN_WRANGLER_PYTHON=/path/to/python npm run check

# Script, TypeScript, and Python unit/component tests
npm test

# Focused Vitest run
npx vitest run src/test/<file>.test.ts

# Python runtime tests
PYTHONPATH=.:python pytest python/tests

# Focused Python suite
pytest python/tests/test_pandas_engine.py

# Native R contract suites
OPEN_WRANGLER_R_FRAME_CASE=profiling Rscript r/tests/frame_contract.R
OPEN_WRANGLER_R_KERNEL_CASE=numeric-portability Rscript r/tests/kernel_agent.R
Rscript r/tests/generated_code_contract.R
npm run test:r-contract

# Webview accessibility and functional harness (runs locally with Playwright and in CI on webview changes)
npm run test:webview-acceptance
```

The standalone Playwright harness (`scripts/test-webview-browser.mjs`) covers pure-webview accessibility, grid layout, pinned-column scrolling, clipboard formats, filter panels, viewing-query promotion, and operation forms. Real VS Code host journeys stay in `src/test/extensionHost/` and focus on activation, packaged editor launch, notebook and R terminal flows, trust enforcement, export, and runtime integration.

## Focused Python notebook checks

Notebook integration and Jupyter acceptance contracts live under `src/test/notebook*.test.ts`, `src/test/kernel*.test.ts`, and `python/tests/test_notebook.py`. Full released-Jupyter journeys run in `.github/workflows/released-jupyter.yml` using the pinned environments in `scripts/remote-jupyter/`.

## Native R editor dependencies

Native R contract tests run on R 4.x (CI tests floating R `release` on PRs and R 4.4 weekly) with `jsonlite`. Optional packages unlock full feature coverage: `arrow`, `nanoparquet`, `bit64`, `clock`, `readxl`, `dplyr`, `data.table`, `collapse`, and `IRkernel` (for notebook journeys). CI installs binary packages from Posit Package Manager.

## Installed-editor & manual release scenarios

Before tagging a stable release, verify the built VSIX (`npm run build && npm run package:prepared -- --out openwrangler.vsix && npm run verify:vsix -- openwrangler.vsix`) in VS Code and Cursor:

1. **Files & engine switching:** Open CSV, Parquet, and Excel files; switch between Pandas, Polars, DuckDB, and R libraries; verify paging, sorting, filtering, profiles, and Go to Row.
2. **Editing & generated code:** Apply cleaning steps (filter, fill missing, formula, group & aggregate, custom code), inspect step diffs, edit an earlier step, undo/redo, copy/save generated code, and export CSV/Parquet to a new destination.
3. **Notebooks & R terminals:** Open a live Python dataframe variable, a DuckDB notebook relation, and an active R terminal dataframe; insert generated cleaning code into a notebook cell.
4. **Trust & recovery:** Open a workspace in Restricted Mode and confirm no runtime starts; reopen a trusted workspace and confirm recovery works after closing/reopening a file.
5. **Heavy-load check:** Verify opening, paging, sorting, and profiling on a multi-million-row Parquet file across Python and R backends.

## Artifact & diagnostic safety

Test artifacts and diagnostics must never contain credentials, private keys, user data, raw profiles, workspace storage, or unrelated logs. Never mask deterministic test failures with retries or inflated timeouts.
