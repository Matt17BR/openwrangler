# Contributing to Open Wrangler

Open Wrangler welcomes bug fixes, tests, documentation, and product improvements. Read `AGENTS.md`,
[Architecture](docs/architecture.md), and [Testing](docs/testing.md) before making changes.

## Prerequisites

Building the VSIX requires:

- Git.
- Node.js `24.19.0` with its bundled npm `11.17.0` is the canonical development, CI, and packaging pair. The
  supported development engine range is `^22.17.0 || ^24.0.0`; Node 23 is intentionally unsupported.

Use npm from the selected Node installation. The lockfile is authoritative; do not substitute another package
manager.

Additional requirements depend on the workflow:

- VS Code 1.106 or newer for the Extension Development Host.
- Python 3.10 through 3.14 for Python workflows and Python development checks. Python 3.12 is the recommended
  development version and runs the packaged-editor CI checks. The Python runtime contract job uses 3.10 to check
  the oldest supported interpreter.

## Clone and install

Clone the repository and install its locked Node dependencies:

```bash
git clone https://github.com/Matt17BR/openwrangler.git
cd openwrangler
node --version
npm ci --ignore-scripts
```

`node --version` should report `v24.19.0`, and `npm --version` should report `11.17.0`.

Dependency lifecycle scripts are disabled by `.npmrc`, and automation repeats `--ignore-scripts` explicitly. Use the
reviewed lock and do not substitute another package manager.

## Build and install from source

Complete [Clone and install](#clone-and-install), then build and verify the development VSIX:

```bash
npm run package:dev
npm run verify:vsix -- openwrangler-dev.vsix
```

`package:dev` performs a clean build and writes `openwrangler-dev.vsix`. Move any previous copy before running it
again: packaging refuses to overwrite an existing VSIX. It does not run the source test suite or installed release
qualification. Building and verifying the VSIX does not require the Python development environment below.
Do not commit the development VSIX. Follow [Releasing](docs/releasing.md) to prepare a qualified release candidate.

Install it with one of these commands:

```bash
code --install-extension openwrangler-dev.vsix --force
# or
cursor --install-extension openwrangler-dev.vsix --force
```

The VSIX bundles Open Wrangler's runtime code. Python or R workflows still need a supported interpreter and dataframe
dependencies. Runtime execution and dependency installation require Workspace Trust; see
[compatibility and limits](README.md#compatibility-and-limits).

## Python development setup

Create a checkout-local Python environment and install the runtime with its development dependencies. The `.venv`
name matters because repository commands discover that environment without shell activation.

On macOS or Linux with Bash or zsh:

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -e "python[dev]"
```

On Windows with PowerShell:

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -e "python[dev]"
```

On Windows with Command Prompt:

```bat
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install --upgrade pip
.venv\Scripts\python.exe -m pip install -e "python[dev]"
```

Python 3.10, 3.11, 3.13, and 3.14 are also supported. Use the matching executable or Windows launcher selector when
you need to reproduce a version-specific result.

### Python selection for repository commands

Commands such as `npm run lint:python`, `npm run test:python`, and `npm run reference:check` use the checkout `.venv`
by default. An active absolute `VIRTUAL_ENV` is also accepted. If the development interpreter is elsewhere, set
`OPEN_WRANGLER_PYTHON` to the absolute path of an existing Python 3.10-3.14 executable.

Linux native R contract tests also use this interpreter for process cancellation through kernel pidfds. That helper
uses only the Python standard library; R dataframe execution remains native R. See [testing](docs/testing.md) for the
platform coverage and remaining cancellation limitations.

Bash or zsh:

```bash
export OPEN_WRANGLER_PYTHON=/absolute/path/to/venv/bin/python
```

PowerShell:

```powershell
$env:OPEN_WRANGLER_PYTHON = "C:\absolute\path\to\venv\Scripts\python.exe"
```

Command Prompt:

```bat
set "OPEN_WRANGLER_PYTHON=C:\absolute\path\to\venv\Scripts\python.exe"
```

`OPEN_WRANGLER_PYTHON` selects Python for repository and visual-test commands. It does not configure the extension
running in an Extension Development Host. The extension uses the environment selected by the Python extension, then
a supported system interpreter. Set `openWrangler.pythonPath` to an absolute executable path when the development
host needs an explicit override.

## Golden path

After [Python development setup](#python-development-setup), this contributor workflow checks the build, one focused
test, an Extension Development Host and a development VSIX.

1. Build the extension and webviews:

   ```bash
   npm run build
   ```

2. Run one focused Vitest file:

   ```bash
   npx vitest run src/test/configuration.unit.test.ts
   ```

3. Open the checkout in VS Code:

   ```bash
   code .
   ```

   In **Run and Debug**, choose **Run Open Wrangler** and press F5. The tracked launch configuration runs the existing
   `npm run build` task, opens this checkout in a new Extension Development Host, and loads the extension from the
   current source tree.

   Trust the development workspace. Select the checkout `.venv` with **Python: Select Interpreter**, or set
   `openWrangler.pythonPath` to its absolute Python executable as described above. Then right-click
   `fixtures/sample.csv` and choose **Open in Open Wrangler**. A grid with the four sample columns confirms that the
   bundled Python runtime can start from the selected environment.

4. Close the development host, then follow [Build and install from source](#build-and-install-from-source) to create
   and verify a development VSIX. Install it in your normal editor when needed.

Do not commit the VSIX, `.venv`, `node_modules`, editor profiles, notebook caches, or scratch files.

## Fast feedback

Use the narrowest command that covers the change. Do not run memory-intensive suites concurrently.

- `npm run format:check`, `npm run lint`, and `npm run typecheck` run the direct JavaScript/TypeScript static owners.
- `npm run check` runs the complete static, generated-file, documentation, brand, dependency-lock, and license checks.
  It does not run the source test suites.
- `npx vitest run src/test/configuration.unit.test.ts` runs one Vitest file. Add `-t "test name"` to select one test.
- `node scripts/run-python.mjs -m pytest python/tests/test_engine_registry.py -q` runs one Pytest file through the
  repository's cross-platform Python resolver. Add `-k "test_name"` to select matching tests.
- `npx vitest --watch src/test/configuration.unit.test.ts` watches one Vitest file.
- `npm run watch:extension` watches the extension build. `npm run watch:webview:main` and
  `npm run watch:webview:renderer` watch the two webview bundles separately. Reload the Extension Development Host
  after a completed rebuild.
- `npm run package:dev` creates the development VSIX without invoking release-candidate checks.

See [Testing](docs/testing.md) for suite ownership, required editor scenarios, visual prerequisites, and CI gates. See
[Releasing](docs/releasing.md) for production packaging, candidate verification, and publication. Those release paths
are not part of the contributor golden path.

## Writing for people

Read [the writing guide](docs/writing-style.md) before editing the README, changelog, issues, pull request text,
release notes, registry listings, screenshots, or other public copy. Lead with the user-visible change, keep
architecture and test proofs in their own documents, and use a concrete commit subject. Public text needs a real
editorial read; do not rely on an AI detector or a word list.

### Public screenshots

Use deterministic, license-clean synthetic data. Capture editor integration from one verified VSIX in a disposable,
zero-window editor profile. Browser-only scenes use the matching production webview bundle and must not imply editor
integration. Keep useful product controls visible, hide private setup and temporary or acceptance-only UI, and check
readability and clipping at the rendered width. Use width-only presentation capped at 960 CSS pixels with sufficient
physical density. Compose exact accepted pixels without scaling, masking, annotations, recoloring or reconstructed UI.
The [compositor](scripts/compose-readme-media.mjs) owns sources and crops from `tmp/public-media-source/` into
`docs/images/readme/`; the [shared media contract](scripts/public-media-contract.mjs) owns capture density and lossless
size budgets. Ordinary browser baselines retain their existing density. Stage fresh raw captures in
`tmp/public-media-source/` (or set `OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS`), then run `npm run compose:readme-media`
to refresh published assets; follow [Testing](docs/testing.md) for browser and editor prerequisites.

## Pull requests

- Target `main` for all work. Use a short-lived branch and pull request for each change.
- `main` is current development. Release changes use short-lived branches; qualification and publication bind the
  exact merged commit as described in [Releasing](docs/releasing.md).
- Keep a pull request limited to one documented milestone or issue. Split unrelated work into separate pull requests.
- Give each commit one reviewable purpose. Product code may travel with its directly related tests and required docs;
  keep unrelated product slices, test-harness changes, generated media, standalone docs/metadata, and release/version
  changes separate. Use rebase merge when a pull request has several reviewable commits; squash only when the pull
  request is already one coherent commit.
- Add or update tests with every behavior change.
- Keep Pandas, Polars, and DuckDB implementations native. An operation change must include live-runtime and executable
  generated-code coverage for every editing-capable engine.
- Review user-facing text and pull request summaries against `docs/writing-style.md`.
- Add and review `docs/release-notes/<version>.md` in every release pull request; the publisher does not generate it.
- A release pull request contains only the version bump, changelog, release notes, and release metadata. Merge product,
  test-harness, media, and unrelated documentation work first.
- Run `npm run generate:reference` after changing commands, settings, operations, protocol messages, or notebook MIME
  types; never hand-edit `docs/reference.md`.
- Include screenshots for visible changes in light, dark, and high-contrast themes.
- Push independently green branch commits before opening a pull request when early review is not needed. Draft pull
  requests run checks when opened and after each pushed commit. Marking an unchanged draft ready does not rerun them.

All required checks must pass before merge. Use [Testing](docs/testing.md) for the checks required by a change;
[Releasing](docs/releasing.md) defines the separate preview and stable-candidate qualification.
