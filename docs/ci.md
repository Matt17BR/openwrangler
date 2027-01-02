# CI and release checks

Workflows are authoritative for current inputs, schedules and pinned versions. CI is organized into three symmetric
tiers: fast PR contract checks (`ci.yml`), full cross-platform macOS and Windows acceptance (`cross-platform.yml`), and
immutable release-candidate qualification (`release-candidate.yml`).

## Pull requests

Branch protection requires CodeQL and five fast PR checks (plus conditional webview browser acceptance when webview
files change):

- **Source contracts (Node 24)** runs formatting, lint, type checks, generated protocol and reference checks,
  documentation checks, licenses, `npm run test:scripts` and Vitest, then verifies the build with Node 22.17.0.
- **Webview browser and accessibility acceptance** runs `npm run test:webview-acceptance` in headless Chromium on Ubuntu
  24.04 when webview source, shared code, dependencies, build inputs, or browser harness files change (axe
  accessibility audits, keyboard/interaction journeys, and layout/icon geometry checks).
- **Python runtime contracts** runs Ruff, Pyright and Pytest on modern Python (currently 3.15) across two Ubuntu 24.04
  shards with the declared Python dependencies.
- **Native R frame, kernel, and transport contracts** runs floating R `release` with Posit Package Manager `latest`
  binaries (monthly cached per R minor) on two Ubuntu 24.04 workers (frame, catalog, transport, native cancellation and
  kernel-agent phases).
- **Packaged VS Code smoke** builds and verifies one VSIX on Ubuntu 24.04, then opens those exact bytes with the
  `platform-smoke` and `daily-core` selector in current stable VS Code.
- **Windows filesystem and process contracts** runs fast headless Windows contracts: export paths, DuckDB local-drive
  reads, pickle job supervision, dependency guard ACLs, process shutdown, and R private artifact cleanup.

### Scoping pull request checks

`scripts/ci-docs-only.mjs` runs once in `docs-proof`, inspects the pull-request merge commit diff against `main`, and
skips unaffected runtime jobs (tested by `scripts/ci-docs-only.test.mjs`). Any unknown path, workflow change, or
mismatched merge commit fails closed and runs every check.

- **Documentation** (`README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `AGENTS.md`, `LICENSE`, `SECURITY.md`,
  `SUPPORT.md`, `THIRD_PARTY_NOTICES.md`, `docs/**/*.md`, `docs/performance/**/*.json`): skips browser acceptance,
  Python, R, Windows, ESLint, typecheck, Vitest, Node 22 build and installed VS Code launches while still running
  formatting, docs/reference checks and VSIX packaging verification.
- **Webviews, component tests and non-runtime scripts** (`src/webviews/**`, `src/test/*.component.test.tsx`,
  non-Python/R `scripts/**`): skips Python, R and Windows. Browser acceptance runs only when webview source, shared
  code, package manifests, webview build inputs, or browser harness files change.
- **Release pipeline config** (`azure-pipelines-marketplace.yml`): skips browser acceptance, Python, R and Windows
  while still running source contracts and packaged VS Code smoke.
- **Python** (`python/**`): skips R, and skips Windows contracts unless Windows-tested Python modules change.
- **R** (`r/**`): skips Python, and skips Windows contracts unless Windows process or private artifact files change.
- **Extension host** (`src/extension/**`): runs Windows contracts and triggers Python checks when Python host files
  change.
- **Shared contracts and fixtures** (`src/shared/**`, `fixtures/**`): runs Python, R and Windows checks; shared code
  changes also run browser acceptance.

Each runtime gatekeeper job (`python`, `r`, `windows`) runs with `if: always()` and succeeds only when its runtime job
either passed or was explicitly skipped by `docs-proof`.

## Local equivalents

```bash
npm run check
npm test
```

See [Testing](testing.md) for focused commands and installed-editor smoke.

## Cross-platform and release workflows

Heavy multi-OS packaged editor and Jupyter acceptance runs symmetrically across macOS and Windows outside PR gating:

- `cross-platform.yml` runs weekly and on manual dispatch across Linux, macOS and Windows: full Python suite, VSIX
  build and packaged VS Code acceptance (`full` mode), `r-macos` and `r-windows` (via `released-jupyter.yml`), Windows
  dependency guard, Python dependency cohorts, Python 3.10 compatibility, R 4.4 lock qualification, and an uncached
  live upstream canary (latest Python + R `release` against live PyPI and P3M).
- `released-jupyter.yml` runs full Linux VS Code and Cursor acceptance (`linux-all`), or targeted `linux-python`,
  `linux-r`, `macos-r` and `windows-r` lanes on manual dispatch.
- `performance.yml` runs the weekly Polars CSV and Parquet benchmark.
- `preview-release.yml` packages and publishes daily previews when protected `main` advances (GitHub Deployment
  environment `preview`).
- `release-candidate.yml` builds one canonical candidate artifact, audits dependencies, and qualifies it across pinned
  VS Code, pinned Cursor, and a Linux, macOS and Windows R notebook matrix.
- `stable-release.yml` promotes a qualified candidate without rebuilding (GitHub Deployment environment `stable`).
- `open-vsx-promotion.yml` publishes verified release artifacts to Open VSX using GitHub OIDC Trusted Publishing (no
  stored `OVSX_PAT` secret or separate `publishing` deployment environment).
