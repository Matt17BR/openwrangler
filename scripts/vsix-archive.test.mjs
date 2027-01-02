import assert from "node:assert/strict";
import fs, {
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectVsixSizeBudgets, VSIX_SIZE_BUDGETS } from "./verify-vsix.mjs";
import { MAX_VSIX_BYTES, packagedOpenWranglerIdentity, readBoundedVsixFileSnapshot } from "./vsix-archive.mjs";

test("rejects VSIX artifacts and bundles above their size budgets", () => {
  const withinBudget = {
    extensionHostBundle: "x".repeat(10),
    notebookRenderer: "x".repeat(10),
    entrySizes: [["extension/media/webview.js", 10]]
  };
  assert.deepEqual(inspectVsixSizeBudgets(withinBudget, 10), []);

  const oversized = {
    extensionHostBundle: "x".repeat(VSIX_SIZE_BUDGETS.extensionHostBytes + 1),
    notebookRenderer: "x".repeat(VSIX_SIZE_BUDGETS.notebookRendererBytes + 1),
    entrySizes: [
      ["extension/media/webview.js", VSIX_SIZE_BUDGETS.webviewBytes + 1],
      ["extension/media/webview-extra.js", VSIX_SIZE_BUDGETS.webviewTotalJsBytes]
    ]
  };
  const oversizedWebviewTotal = VSIX_SIZE_BUDGETS.webviewBytes + 1 + VSIX_SIZE_BUDGETS.webviewTotalJsBytes;
  assert.deepEqual(inspectVsixSizeBudgets(oversized, VSIX_SIZE_BUDGETS.archiveBytes + 1), [
    `compressed VSIX is ${VSIX_SIZE_BUDGETS.archiveBytes + 1} bytes, over its ${VSIX_SIZE_BUDGETS.archiveBytes}-byte budget.`,
    `extension/activate.js is ${VSIX_SIZE_BUDGETS.extensionHostBytes + 1} bytes, over its ${VSIX_SIZE_BUDGETS.extensionHostBytes}-byte budget.`,
    `media/webview.js is ${VSIX_SIZE_BUDGETS.webviewBytes + 1} bytes, over its ${VSIX_SIZE_BUDGETS.webviewBytes}-byte budget.`,
    `media/webview*.js is ${oversizedWebviewTotal} bytes, over its ${VSIX_SIZE_BUDGETS.webviewTotalJsBytes}-byte budget.`,
    `media/notebookRenderer.js is ${VSIX_SIZE_BUDGETS.notebookRendererBytes + 1} bytes, over its ${VSIX_SIZE_BUDGETS.notebookRendererBytes}-byte budget.`
  ]);
});

test("rejects a VSIX missing a budgeted entry", () => {
  const missingWebview = {
    extensionHostBundle: "x".repeat(10),
    notebookRenderer: "x".repeat(10),
    entrySizes: [["extension/activate.js", 10]]
  };
  assert.deepEqual(inspectVsixSizeBudgets(missingWebview, 10), [
    "media/webview.js is missing from the VSIX archive.",
    "media/webview*.js is missing from the VSIX archive."
  ]);
});

test("uses the packaged extension version for installed-editor checks", () => {
  assert.deepEqual(
    packagedOpenWranglerIdentity(
      JSON.stringify({ name: "openwrangler", publisher: "Matt17BR", version: "0.1642098161781.14196006313" })
    ),
    {
      id: "Matt17BR.openwrangler",
      version: "0.1642098161781.14196006313",
      qualified: "matt17br.openwrangler@0.1642098161781.14196006313"
    }
  );
});

test("rejects a malformed or different packaged extension identity", () => {
  for (const manifest of [
    { name: "other", publisher: "Matt17BR", version: "1.99.7" },
    { name: "openwrangler", publisher: "other", version: "1.99.7" },
    { name: "openwrangler", publisher: "Matt17BR", version: "latest" }
  ]) {
    assert.throws(() => packagedOpenWranglerIdentity(JSON.stringify(manifest)), /invalid Open Wrangler identity/u);
  }
  assert.throws(
    () =>
      packagedOpenWranglerIdentity(
        '{"name":"openwrangler","publisher":"Matt17BR","version":"1.99.7","version":"2.0.0"}'
      ),
    /duplicate/u
  );
});

test("reads one bounded VSIX through a descriptor-bound immutable snapshot", (context) => {
  const root = mkdtempSync(join(tmpdir(), "ow-vsix-snapshot-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const candidate = join(root, "candidate.vsix");
  writeFileSync(candidate, "candidate bytes", { flag: "wx", mode: 0o600 });

  const snapshot = readBoundedVsixFileSnapshot(candidate, { requireOwner: true });
  assert.deepEqual(snapshot.bytes, Buffer.from("candidate bytes"));
  assert.equal(snapshot.identity.size, 15n);
  assert.equal(typeof snapshot.identity.dev, "bigint");
  assert.equal(typeof snapshot.identity.ino, "bigint");
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.identity));
});

test("rejects symlinked and hard-linked VSIX paths without reading them", (context) => {
  const root = mkdtempSync(join(tmpdir(), "ow-vsix-links-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const candidate = join(root, "candidate.vsix");
  const hardLink = join(root, "candidate-hard.vsix");
  const symbolicLink = join(root, "candidate-symbolic.vsix");
  writeFileSync(candidate, "candidate bytes", { flag: "wx", mode: 0o600 });
  linkSync(candidate, hardLink);
  assert.throws(() => readBoundedVsixFileSnapshot(candidate), /regular, unlinked file/u);

  symlinkSync(candidate, symbolicLink);
  assert.throws(() => readBoundedVsixFileSnapshot(symbolicLink), /regular, unlinked file|cannot be inspected/u);
});

test("rejects empty and sparse oversized VSIX files before reading payload bytes", (context) => {
  const root = mkdtempSync(join(tmpdir(), "ow-vsix-size-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const empty = join(root, "empty.vsix");
  const oversized = join(root, "oversized.vsix");
  writeFileSync(empty, "", { flag: "wx", mode: 0o600 });
  writeFileSync(oversized, "x", { flag: "wx", mode: 0o600 });
  truncateSync(oversized, MAX_VSIX_BYTES + 1);

  assert.throws(() => readBoundedVsixFileSnapshot(empty), /between 1 and/u);
  assert.throws(() => readBoundedVsixFileSnapshot(oversized), /between 1 and/u);
});

test("rejects a named-path inode swap around the descriptor read", (context) => {
  const root = mkdtempSync(join(tmpdir(), "ow-vsix-swap-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const candidate = join(root, "candidate.vsix");
  const moved = join(root, "moved.vsix");
  writeFileSync(candidate, "original candidate bytes", { flag: "wx", mode: 0o600 });

  const originalReadFileSync = readFileSync;
  let swapped = false;
  context.mock.method(fs, "readFileSync", (...args) => {
    if (!swapped && typeof args[0] === "number") {
      swapped = true;
      renameSync(candidate, moved);
      writeFileSync(candidate, "replacement candidate bytes", { flag: "wx", mode: 0o600 });
    }
    return originalReadFileSync(...args);
  });

  assert.throws(() => readBoundedVsixFileSnapshot(candidate), /changed while its descriptor snapshot was read/u);
  assert.equal(swapped, true);
});
