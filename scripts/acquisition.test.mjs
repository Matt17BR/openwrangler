import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  downloadPinnedCursorArtifact,
  PINNED_CURSOR_PRODUCT_COMMIT,
  PINNED_CURSOR_TARGETS,
  PINNED_CURSOR_VERSION,
  resolvePinnedCursorTarget,
  validatePinnedCursorInstallation,
  validatePinnedCursorTarget
} from "./cursor-acquisition.mjs";
import {
  downloadPinnedVSCodeClientArtifact,
  PINNED_VSCODE_CLIENT_TARGET,
  validatePinnedVSCodeClientTarget,
  validateTarManifest
} from "./remote-workspace-acquisition.mjs";

async function withPrivateDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "openwrangler-acq-test-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function* chunkStream(chunks) {
  for (const chunk of chunks) yield chunk;
}

test("Cursor target resolution and validation reject unsupported platforms or tampered URLs", () => {
  assert.equal(resolvePinnedCursorTarget("linux", "x64").format, "deb");
  assert.equal(resolvePinnedCursorTarget("darwin", "arm64").format, "dmg");
  assert.equal(resolvePinnedCursorTarget("win32", "x64").format, "inno");
  assert.throws(() => resolvePinnedCursorTarget("linux", "arm64"), /does not support/u);
  assert.throws(
    () =>
      validatePinnedCursorTarget({
        ...PINNED_CURSOR_TARGETS["linux-x64"],
        url: "https://example.com/cursor.deb"
      }),
    /malformed/u
  );
});

test("Cursor artifact download verifies exact bytes and SHA-256 and cleans up on mismatch", async () => {
  const payload = Buffer.from("cursor-deb-payload");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const target = {
    ...PINNED_CURSOR_TARGETS["linux-x64"],
    bytes: payload.length,
    sha256
  };

  await withPrivateDir(async (dir) => {
    const artifact = await downloadPinnedCursorArtifact(target, dir, {
      openResponse: async () => ({
        statusCode: 200,
        headers: { "content-length": String(payload.length) },
        body: chunkStream([payload.subarray(0, 6), payload.subarray(6)])
      })
    });
    assert.equal(artifact.sha256, sha256);
    assert.deepEqual(readFileSync(artifact.path), payload);

    await assert.rejects(
      () =>
        downloadPinnedCursorArtifact({ ...target, artifactName: "other.deb" }, dir, {
          openResponse: async () => ({
            statusCode: 200,
            headers: { "content-length": String(payload.length) },
            body: chunkStream([Buffer.from("corrupted-payload!")])
          })
        }),
      /checksum/u
    );
  });
});

test("Cursor installation validation verifies product identity and rejects escaping symlinks", async () => {
  await withPrivateDir((dir) => {
    const appDir = join(dir, "resources", "app");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "Cursor", version: PINNED_CURSOR_VERSION }));
    writeFileSync(
      join(appDir, "product.json"),
      JSON.stringify({
        nameLong: "Cursor",
        nameShort: "Cursor",
        applicationName: "cursor",
        version: PINNED_CURSOR_VERSION,
        commit: PINNED_CURSOR_PRODUCT_COMMIT,
        quality: "stable"
      })
    );
    writeFileSync(join(dir, "cursor"), "#!/bin/sh\n");
    writeFileSync(join(dir, "bin", "cursor"), "#!/bin/sh\n");

    const validated = validatePinnedCursorInstallation(PINNED_CURSOR_TARGETS["linux-x64"], dir);
    assert.equal(validated.executable, join(dir, "cursor"));
    assert.equal(validated.cli, join(dir, "bin", "cursor"));

    rmSync(join(dir, "cursor"));
    symlinkSync("/bin/sh", join(dir, "cursor"));
    assert.throws(() => validatePinnedCursorInstallation(PINNED_CURSOR_TARGETS["linux-x64"], dir));
  });
});

test("VS Code client target validation, tar manifest checks, and redirect download enforce pinned receipts", async () => {
  assert.equal(validatePinnedVSCodeClientTarget(PINNED_VSCODE_CLIENT_TARGET).identity, "vscode");
  assert.throws(
    () =>
      validatePinnedVSCodeClientTarget({
        ...PINNED_VSCODE_CLIENT_TARGET,
        redirectUrl: "https://example.com/code.tar.gz"
      }),
    /malformed/u
  );

  assert.equal(
    validateTarManifest(
      [
        { name: "VSCode-linux-x64", type: "directory" },
        { name: "VSCode-linux-x64/code", type: "file" }
      ],
      { archiveRoot: "VSCode-linux-x64" }
    ).entries,
    2
  );
  assert.throws(
    () =>
      validateTarManifest([{ name: "VSCode-linux-x64/link", type: "forbidden" }], { archiveRoot: "VSCode-linux-x64" }),
    /unsafe entry/u
  );
  assert.throws(
    () =>
      validateTarManifest([{ name: "VSCode-linux-x64/../escape", type: "file" }], { archiveRoot: "VSCode-linux-x64" }),
    /unsafe or duplicate/u
  );

  const payload = Buffer.from("vscode-tar-payload");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const target = {
    ...PINNED_VSCODE_CLIENT_TARGET,
    wireBytes: payload.length,
    decodedBytes: payload.length,
    wireSha256: sha256,
    decodedSha256: sha256
  };

  await withPrivateDir(async (dir) => {
    let calls = 0;
    const artifact = await downloadPinnedVSCodeClientArtifact(target, dir, {
      openResponse: async (url) => {
        calls += 1;
        if (calls === 1) {
          assert.equal(url, target.url);
          return { statusCode: 302, headers: { location: target.redirectUrl }, body: { resume() {} } };
        }
        assert.equal(url, target.redirectUrl);
        return {
          statusCode: 200,
          headers: { "content-length": String(payload.length), "content-encoding": "identity" },
          body: chunkStream([payload])
        };
      }
    });
    assert.equal(artifact.sha256, sha256);
    assert.deepEqual(readFileSync(artifact.path), payload);
  });
});
