# Releasing

Daily previews, release-candidate qualification, and stable publication are separate stages. Once an artifact enters
qualification, do not rebuild it, replace it, or move its tag.

## Release change

A release pull request contains only:

- the `package.json` version and channel metadata;
- the PEP 440-equivalent `python/openwrangler_runtime/version.py` value;
- `CHANGELOG.md`; and
- `docs/release-notes/<version>.md`.

Use [the writing guide](writing-style.md) for release notes. Land product changes, tests, generated media, and unrelated
documentation before the release pull request.

## Stable-release media and comparison checklist

Complete this checklist for every stable release, including fixes-only releases. Automated daily previews are excluded.
Use the final integrated product behavior before preparing release-only metadata or freezing a candidate.

1. Build and verify a development VSIX from the final source. Record its commit and checksum with the captures and
   measurements; this is not the later release candidate.
2. Recapture the relevant README, gallery, and store-facing images with the existing example data and
   [public screenshot tools](../CONTRIBUTING.md#public-screenshots). Inspect legibility, clipping, settled content, and
   captions, then compose and verify the README media.
3. Repeat the advertised public-UI tasks against the identified public Data Wrangler version, using the inputs,
   fixed attempts, and timing boundaries in the [latest reviewed comparison](product-roadmap.md#released-product-comparison).
   Use one isolated local editor and public controls. Keep engine routes and loading/conversion costs distinct;
   preserve failed attempts without replacement. Do not inspect Microsoft Data Wrangler package contents.
4. Publish a new dated report with a small table or chart, readable conclusions, and linked raw measurements. Record
   versions, date, machine, and sample count, including slower results and limitations. Preserve earlier reports,
   update the latest-reviewed pointer and README summary/link, and merge product, media, and report changes before
   release-only metadata.

If later product changes affect the images or measurements, refresh the affected evidence before candidate freeze.

## Version and channel policy

Automatic daily previews use `x.y.YYYYMMDD`, where `x.y` comes from the current stable `package.json` version on
`main` (for example, `2.8.20261222` after `2.8.0`).

Stable releases use `x.y.0` (or `x.y.z` for patch releases). This keeps updates ordered:
`2.8.0 < 2.8.20261222 < 2.9.0`.

VS Code updates preview users to a higher stable version while keeping their eligibility for later, higher previews
([VS Code publishing documentation](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#pre-release-extensions)).

Every preview requires `package.json.preview` to be `true`; every stable release requires it to be `false`. Package
verification rejects a VSIX whose embedded manifest uses the wrong channel.

## Source and package commands

Use the Node and npm versions in `.node-version` and `package.json`. Install dependencies without lifecycle scripts:

```bash
npm ci --ignore-scripts
python3 -m venv .venv
.venv/bin/python -m pip install -e "python[dev]"
```

Run the source checks, then create and verify one package:

```bash
npm run check:pr
npm run clean
npm run build
npm run package:prepared -- --out openwrangler.vsix
npm run verify:vsix -- openwrangler.vsix
```

`npm run check:pr` runs `npm run check` and `npm test`. `package:prepared` invokes `scripts/package-vsix.mjs` to pack,
canonicalize with deterministic DEFLATE (`scripts/reproducible-vsix.mjs`), and validate VSIX inventory and channel
metadata. `verify:vsix` additionally enforces size ceilings for the compressed VSIX and the extension host, webview,
and notebook renderer bundles, and rejects archives that omit one of those bundles. `npm run package:dev` builds and writes `openwrangler-dev.vsix` for local development
(never commit it).

## Daily preview

`.github/workflows/preview-release.yml` runs daily on schedule. It skips packaging and publication when `main` matches
either the last successful scheduled preview run or the latest published stable release (pre-release users receive the
higher stable version automatically through registry version ordering).

When `main` has new commits:

1. `scripts/prepare-daily-preview.mjs` computes `x.y.YYYYMMDD` and updates `package.json` (`preview: true`) and
   `python/openwrangler_runtime/version.py`.
2. The `package` job builds and verifies one deterministic VSIX, writes `openwrangler.vsix.sha256`, attests SLSA build
   provenance with `actions/attest-build-provenance`, runs the packaged VS Code smoke check (`daily-core`), and uploads
   the VSIX and checksum as workflow artifacts.
3. The `release` job (environment `preview`) downloads the artifact, verifies `sha256sum -c openwrangler.vsix.sha256`,
   publishes the GitHub Pre-release with `gh release create --prerelease --generate-notes`, and dispatches
   `.github/workflows/open-vsx-promotion.yml`. The created `v*` tag triggers `azure-pipelines-marketplace.yml`.

## Release candidate

From `main`, dispatch `.github/workflows/release-candidate.yml` with `release_tag` set to the reviewed stable tag
(for example `v2.9.0`).

The workflow:

1. Validates `package.json` stable metadata (`scripts/release-metadata.mjs --stable-only`).
2. Builds, packages, and verifies `canonical-release/openwrangler.vsix` once, writes `openwrangler.vsix.sha256`, and
   attests SLSA build provenance with `actions/attest-build-provenance`.
3. Audits production Node dependencies (`npm run audit:node`) and Python dependencies (`npm run audit:python` plus
   optional runtime packages).
4. Qualifies that exact VSIX in VS Code, Cursor, and local R Jupyter notebooks across Linux, macOS, and Windows.
5. Uploads `openwrangler-release-candidate` (`openwrangler.vsix` and `openwrangler.vsix.sha256`).

Keep the successful workflow run ID for stable publication.

## Stable publication

From `main`, dispatch `.github/workflows/stable-release.yml` with `candidate_run_id` set to the successful
`release-candidate.yml` run ID and `release_tag` set to its matching stable tag.

The `promote` job (environment `stable`) validates the candidate run, checks out its exact commit, downloads
`openwrangler-release-candidate`, verifies `sha256sum -c openwrangler.vsix.sha256` and `npm run verify:vsix`, publishes
the GitHub Release with `gh release create` using `docs/release-notes/<version>.md`, and dispatches
`.github/workflows/open-vsx-promotion.yml`. The created `v*` tag starts `azure-pipelines-marketplace.yml`.

## Recovery

Treat an existing release tag and its GitHub Release assets as immutable. Never rebuild historical bytes or move a tag.

- **Open VSX:** Dispatch `.github/workflows/open-vsx-promotion.yml` from `main` with `release_tag` set to the existing
  tag. It downloads `openwrangler.vsix` and `openwrangler.vsix.sha256` from GitHub, verifies the checksum and VSIX
  inventory, publishes via OIDC Trusted Publishing (`ovsx publish --trusted-publishing --skip-duplicate`), and verifies
  the live registry entry via `scripts/verify-published-extension.mjs --open-vsx`.
- **VS Code Marketplace:** Run `azure-pipelines-marketplace.yml` manually with `existingReleaseTag` set to the existing
  tag. It downloads and verifies the GitHub Release VSIX and checksum, publishes via Azure Workload Identity Federation
  (`vsce publish --azure-credential --skip-duplicate`), and verifies the live Marketplace entry via
  `scripts/verify-published-extension.mjs --marketplace`.

Release workflows report two GitHub Deployment environments:

- `stable`: used by `.github/workflows/stable-release.yml` and linked to the stable GitHub Release.
- `preview`: used by `.github/workflows/preview-release.yml` and linked to the prerelease GitHub Release.

`.github/workflows/open-vsx-promotion.yml` authenticates to Open VSX via GitHub OIDC Trusted Publishing rather than a
long-lived PAT, so it creates no separate deployment environment.
