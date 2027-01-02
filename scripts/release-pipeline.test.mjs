import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ZipFile } from "yazl";
import { packageVsix, parsePackageVsixArgs } from "./package-vsix.mjs";
import { prepareDailyPreview } from "./prepare-daily-preview.mjs";
import {
  classifyNumericReleaseVersion,
  dailyPreviewVersionFromDate,
  inspectReleaseMetadata
} from "./release-metadata.mjs";
import { verifyPublishedExtension } from "./verify-published-extension.mjs";
import { requiredVsixEntries } from "./vsix-contents.mjs";

function makeMinimalVsix(manifest, previewProperty = "") {
  const zip = new ZipFile();
  const entries = [
    ["[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'],
    [
      "extension.vsixmanifest",
      `<?xml version="1.0" encoding="utf-8"?><PackageManifest xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011"><Metadata><Identity Id="openwrangler" Publisher="Matt17BR" Version="${manifest.version}" /><Properties>${previewProperty}</Properties></Metadata></PackageManifest>`
    ],
    ["extension/package.json", JSON.stringify(manifest)],
    ["extension/LICENSE.txt", "MIT License\n"],
    ["extension/readme.md", "# Open Wrangler\n"],
    ["extension/changelog.md", "# Changelog\n"],
    ["extension/THIRD_PARTY_NOTICES.md", "# Third-party notices\n"],
    ["extension/dist/extension/activate.js", 'const p = `font-src ${webview.cspSource};`; require("vscode");'],
    ["extension/media/webview.js", "export {};"],
    ["extension/media/webview.css", "@font-face{src:url('./codicon.ttf')}"],
    ["extension/media/codicon.ttf", "font"],
    ["extension/media/notebookRenderer.js", "export function activate() {}"],
    ["extension/media/action-icon-dark.svg", "<svg></svg>"],
    ["extension/media/action-icon-light.svg", "<svg></svg>"],
    ["extension/media/activity-icon.svg", "<svg></svg>"],
    ["extension/media/icon.png", "icon"],
    ...requiredVsixEntries
      .filter((entry) => entry.startsWith("extension/r/openwrangler_runtime/"))
      .map((entry) => [entry, "x <- 1\n"]),
    ["extension/python/openwrangler_runtime/dependency_guard.py", "pass\n"],
    ["extension/python/openwrangler_runtime/dependency_integrity.py", "pass\n"],
    ["extension/python/openwrangler_runtime/trusted_pickle_to_parquet.py", "pass\n"],
    ["extension/python/openwrangler_runtime/server.py", "pass\n"],
    ["extension/python/openwrangler_runtime/version.py", `__version__ = "${manifest.version}"\n`]
  ];
  for (const [name, content] of entries) {
    zip.addBuffer(Buffer.from(content), name, {
      compress: true,
      forceDosTimestamp: true,
      mode: 0o100600,
      mtime: new Date(2024, 6, 5, 4, 3, 2)
    });
  }
  return new Promise((resolveBytes, rejectBytes) => {
    const chunks = [];
    zip.outputStream.on("data", (chunk) => chunks.push(chunk));
    zip.outputStream.once("error", rejectBytes);
    zip.outputStream.once("end", () => resolveBytes(Buffer.concat(chunks)));
    zip.end();
  });
}

test("release-metadata classifies stable and daily preview versions", () => {
  assert.deepEqual(classifyNumericReleaseVersion("2.8.0"), { channel: "stable", version: "2.8.0" });
  assert.deepEqual(classifyNumericReleaseVersion("2.8.20261222"), { channel: "preview", version: "2.8.20261222" });
  assert.equal(dailyPreviewVersionFromDate("20261222", "2.8.0"), "2.8.20261222");
  assert.equal(dailyPreviewVersionFromDate("20260230", "2.8.0"), undefined);

  const ok = inspectReleaseMetadata({
    releaseTag: "v2.8.0",
    packageJson: JSON.stringify({ version: "2.8.0", preview: false })
  });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.prerelease, false);

  const mismatched = inspectReleaseMetadata({
    releaseTag: "v2.8.1",
    packageJson: JSON.stringify({ version: "2.8.0", preview: true })
  });
  assert.equal(mismatched.problems.length, 2);
});

test("prepareDailyPreview updates package.json and version.py", (context) => {
  const dir = mkdtempSync(join(tmpdir(), "ow-preview-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "python", "openwrangler_runtime"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "openwrangler", version: "2.8.0", preview: false }));
  writeFileSync(join(dir, "python", "openwrangler_runtime", "version.py"), '__version__ = "2.8.0"\n');

  const result = prepareDailyPreview({ cwd: dir, date: "20261222" });
  assert.equal(result.version, "2.8.20261222");
  assert.equal(result.releaseTag, "v2.8.20261222");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.version, "2.8.20261222");
  assert.equal(pkg.preview, true);
  assert.equal(
    readFileSync(join(dir, "python", "openwrangler_runtime", "version.py"), "utf8"),
    '__version__ = "2.8.20261222"\n'
  );
});

test("parsePackageVsixArgs handles --out and rejects unknown flags", () => {
  assert.equal(parsePackageVsixArgs([]).outPath, undefined);
  assert.equal(parsePackageVsixArgs(["--out", "dist.vsix"], "/tmp").outPath, "/tmp/dist.vsix");
  assert.throws(() => parsePackageVsixArgs(["--unknown"]), /Unknown package-vsix option/u);
});

test("packageVsix returns the packaged SHA-256", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "ow-package-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "2.8.0", preview: false }));
  const rawVsix = await makeMinimalVsix({
    publisher: "Matt17BR",
    name: "openwrangler",
    version: "2.8.0",
    preview: false
  });
  const outputPath = join(dir, "openwrangler-2.8.0.vsix");
  const result = await packageVsix({
    cwd: dir,
    outPath: outputPath,
    createVsix: async ({ packagePath }) => writeFileSync(packagePath, rawVsix)
  });
  const output = readFileSync(outputPath);
  assert.match(result.sha256, /^[0-9a-f]{64}$/u);
  assert.equal(result.sha256, createHash("sha256").update(output).digest("hex"));
  assert.equal(result.bytes, output.length);
  assert.equal(result.version, "2.8.0");
  assert.equal(result.prerelease, false);
});

test("verifyPublishedExtension verifies Open VSX and Marketplace responses", async () => {
  const manifest = { publisher: "Matt17BR", name: "openwrangler", version: "2.8.0", preview: false };
  const vsixBytes = await makeMinimalVsix(manifest);

  const openVsxResult = await verifyPublishedExtension({
    registry: "open-vsx",
    candidateBytes: vsixBytes,
    attempts: 1,
    sleep: async () => undefined,
    fetchImpl: async (url) => {
      if (String(url).includes("/api/Matt17BR/openwrangler/2.8.0")) {
        return new Response(
          JSON.stringify({ version: "2.8.0", preRelease: false, files: { download: "https://open-vsx.org/dl.vsix" } }),
          { status: 200 }
        );
      }
      return new Response(vsixBytes, { status: 200 });
    }
  });
  assert.equal(openVsxResult.version, "2.8.0");
  assert.equal(openVsxResult.preRelease, false);

  const previewManifest = { publisher: "Matt17BR", name: "openwrangler", version: "2.8.20261222", preview: true };
  const previewVsix = await makeMinimalVsix(
    previewManifest,
    '<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true" />'
  );
  const marketplaceResult = await verifyPublishedExtension({
    registry: "marketplace",
    candidateBytes: previewVsix,
    attempts: 1,
    sleep: async () => undefined,
    fetchImpl: async (url) => {
      if (String(url).includes("extensionquery")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                extensions: [
                  {
                    versions: [
                      {
                        version: "2.8.20261222",
                        properties: [{ key: "Microsoft.VisualStudio.Code.PreRelease", value: "true" }],
                        files: [
                          {
                            assetType: "Microsoft.VisualStudio.Services.VSIXPackage",
                            source: "https://marketplace.visualstudio.com/dl.vsix"
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }),
          { status: 200 }
        );
      }
      return new Response(previewVsix, { status: 200 });
    }
  });
  assert.equal(marketplaceResult.version, "2.8.20261222");
  assert.equal(marketplaceResult.preRelease, true);
});

test("verifyPublishedExtension fails immediately on deterministic contract errors and backs off on 404", async () => {
  const manifest = { publisher: "Matt17BR", name: "openwrangler", version: "2.8.0", preview: false };
  const vsixBytes = await makeMinimalVsix(manifest);

  const mismatchSleeps = [];
  await assert.rejects(
    verifyPublishedExtension({
      registry: "open-vsx",
      candidateBytes: vsixBytes,
      attempts: 5,
      delayMs: 20_000,
      sleep: async (ms) => mismatchSleeps.push(ms),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ version: "2.8.0", preRelease: true, files: { download: "https://open-vsx.org/dl.vsix" } }),
          { status: 200 }
        )
    }),
    /metadata mismatch/
  );
  assert.deepEqual(mismatchSleeps, []);

  const forbiddenSleeps = [];
  await assert.rejects(
    verifyPublishedExtension({
      registry: "open-vsx",
      candidateBytes: vsixBytes,
      attempts: 5,
      delayMs: 20_000,
      sleep: async (ms) => forbiddenSleeps.push(ms),
      fetchImpl: async () => new Response("forbidden", { status: 403 })
    }),
    /HTTP 403/
  );
  assert.deepEqual(forbiddenSleeps, []);

  const retrySleeps = [];
  let calls = 0;
  const result = await verifyPublishedExtension({
    registry: "open-vsx",
    candidateBytes: vsixBytes,
    attempts: 5,
    delayMs: 20_000,
    sleep: async (ms) => retrySleeps.push(ms),
    fetchImpl: async (url) => {
      if (String(url).includes("/api/Matt17BR/openwrangler/2.8.0")) {
        calls += 1;
        if (calls < 3) return new Response("not found", { status: 404 });
        return new Response(
          JSON.stringify({ version: "2.8.0", preRelease: false, files: { download: "https://open-vsx.org/dl.vsix" } }),
          { status: 200 }
        );
      }
      return new Response(vsixBytes, { status: 200 });
    }
  });
  assert.equal(result.attempt, 3);
  assert.deepEqual(retrySleeps, [2_000, 4_000]);
});
