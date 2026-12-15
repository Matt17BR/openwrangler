// @vitest-environment node

import { link, lstat, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createNodeRPrivateArtifactOperations,
  readRPrivateArtifact,
  removeRPrivateArtifactAtPath,
  RPrivateArtifactCleanupError,
  rPrivateArtifactFailureRequiresContainerPreservation,
  streamAndRemoveRPrivateArtifact,
  type RPrivateArtifactOperations
} from "../extension/r/rPrivateArtifactBoundary";

describe("R private artifact boundary", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(resolve(tmpdir(), "ow-r-private-artifact-unit-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("reads and unlinks the verified private artifact cleanly", async () => {
    const artifactPath = resolve(directory, "response.json");
    await writeFile(artifactPath, '{"status":"ready"}', { mode: 0o600 });

    const contents = await readRPrivateArtifact({
      filePath: artifactPath,
      maximumBytes: 128,
      label: "test R response",
      removeAfterRead: "always"
    });

    expect(contents?.toString("utf8")).toBe('{"status":"ready"}');
    await expect(lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(directory)).toEqual([]);
  });

  it("returns undefined for missing artifacts when configured", async () => {
    const missingPath = resolve(directory, "missing.json");
    const contents = await readRPrivateArtifact({
      filePath: missingPath,
      maximumBytes: 128,
      label: "test R response",
      missing: "returnUndefined"
    });
    expect(contents).toBeUndefined();
  });

  it("rejects artifacts exceeding maximumBytes or mismatched expectedBytes without removing them", async () => {
    const artifactPath = resolve(directory, "large.json");
    await writeFile(artifactPath, "0123456789", { mode: 0o600 });

    await expect(
      readRPrivateArtifact({
        filePath: artifactPath,
        maximumBytes: 5,
        label: "test R response",
        removeAfterRead: "always"
      })
    ).rejects.toThrow("rejected an invalid test R response artifact");
    expect(await readFile(artifactPath, "utf8")).toBe("0123456789");

    await expect(
      readRPrivateArtifact({
        filePath: artifactPath,
        maximumBytes: 20,
        expectedBytes: 5,
        label: "test R response",
        removeAfterRead: "always"
      })
    ).rejects.toThrow("rejected an invalid test R response artifact");
    expect(await readFile(artifactPath, "utf8")).toBe("0123456789");
  });

  it("rejects hard-linked and symlinked artifacts while requiring container preservation", async (context) => {
    const targetPath = resolve(directory, "target.json");
    const hardLinkPath = resolve(directory, "hardlink.json");
    await writeFile(targetPath, "owned", { mode: 0o600 });
    await link(targetPath, hardLinkPath);

    let hardLinkError: unknown;
    try {
      await readRPrivateArtifact({
        filePath: hardLinkPath,
        maximumBytes: 16,
        label: "test R response",
        removeAfterRead: "always"
      });
    } catch (error) {
      hardLinkError = error;
    }
    expect(hardLinkError).toBeInstanceOf(Error);
    expect(rPrivateArtifactFailureRequiresContainerPreservation(hardLinkError)).toBe(true);
    expect(await readFile(targetPath, "utf8")).toBe("owned");

    const symlinkPath = resolve(directory, "symlink.json");
    try {
      await symlink(targetPath, symlinkPath);
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        context.skip("Windows refused file-symlink creation on this host");
      }
      throw error;
    }

    let symlinkError: unknown;
    try {
      await readRPrivateArtifact({
        filePath: symlinkPath,
        maximumBytes: 16,
        label: "test R response",
        removeAfterRead: "always"
      });
    } catch (error) {
      symlinkError = error;
    }
    expect(symlinkError).toBeInstanceOf(Error);
    expect(rPrivateArtifactFailureRequiresContainerPreservation(symlinkError)).toBe(true);
    expect(await readFile(targetPath, "utf8")).toBe("owned");
  });

  it("refuses to unlink a replacement file created before cleanup", async () => {
    const artifactPath = resolve(directory, "response.json");
    const replacementPath = resolve(directory, "replacement.json");
    await writeFile(artifactPath, "original", { mode: 0o600 });
    await writeFile(replacementPath, "replacement", { mode: 0o600 });

    const base = createNodeRPrivateArtifactOperations();
    const operations: RPrivateArtifactOperations = {
      ...base,
      async open(filePath, flags) {
        const handle = await base.open(filePath, flags);
        return {
          stat: (options) => handle.stat(options),
          read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
          async close() {
            await handle.close();
            await rename(replacementPath, artifactPath);
          }
        };
      }
    };

    let caught: unknown;
    try {
      await readRPrivateArtifact({
        filePath: artifactPath,
        maximumBytes: 32,
        label: "test R response",
        removeAfterRead: "always",
        operations
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(RPrivateArtifactCleanupError);
    expect(rPrivateArtifactFailureRequiresContainerPreservation(caught)).toBe(true);
    expect(await readFile(artifactPath, "utf8")).toBe("replacement");
  });

  it("streams chunks and removes the artifact even when the consumer fails", async () => {
    const artifactPath = resolve(directory, "export.csv");
    await writeFile(artifactPath, "a,b\n1,2\n3,4\n", { mode: 0o600 });

    const chunks: string[] = [];
    await streamAndRemoveRPrivateArtifact(
      {
        filePath: artifactPath,
        maximumBytes: 64,
        chunkBytes: 4,
        label: "test R export"
      },
      async (chunk) => {
        chunks.push(Buffer.from(chunk).toString("utf8"));
      }
    );
    expect(chunks.join("")).toBe("a,b\n1,2\n3,4\n");
    await expect(lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });

    const failingArtifactPath = resolve(directory, "export-fail.csv");
    await writeFile(failingArtifactPath, "a,b\n1,2\n", { mode: 0o600 });
    await expect(
      streamAndRemoveRPrivateArtifact(
        {
          filePath: failingArtifactPath,
          maximumBytes: 64,
          chunkBytes: 4,
          label: "test R export"
        },
        async () => {
          throw new Error("destination full");
        }
      )
    ).rejects.toThrow("destination full");
    await expect(lstat(failingArtifactPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes an identified artifact at path cleanly", async () => {
    const artifactPath = resolve(directory, "temp.json");
    await writeFile(artifactPath, "owned", { mode: 0o600 });

    await removeRPrivateArtifactAtPath({
      filePath: artifactPath,
      maximumBytes: 16,
      expectedBytes: 5,
      label: "test R temp"
    });
    await expect(lstat(artifactPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(directory)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "distinguishes atomic notification replacement from ownership failure",
    async () => {
      const artifactPath = resolve(directory, "notify.json");
      const nextPath = resolve(directory, "notify.next.json");
      await writeFile(artifactPath, '{"seq":1}', { mode: 0o600 });
      await writeFile(nextPath, '{"seq":2}', { mode: 0o600 });

      const base = createNodeRPrivateArtifactOperations();
      let swapped = false;
      const operations: RPrivateArtifactOperations = {
        ...base,
        async lstat(filePath) {
          if (!swapped && filePath === artifactPath) {
            swapped = true;
            await rename(nextPath, artifactPath);
          }
          return base.lstat(filePath);
        }
      };

      let caught: unknown;
      try {
        await readRPrivateArtifact({
          filePath: artifactPath,
          maximumBytes: 64,
          label: "R notification",
          allowAtomicReplacement: true,
          operations
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(rPrivateArtifactFailureRequiresContainerPreservation(caught)).toBe(false);
    }
  );
});
