import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClipboardScratchTableIn } from "../extension/files/clipboardScratchTable";

describe("clipboard scratch table", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openwrangler-clipboard-scratch-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("writes a private CSV under workspace-temp without overwriting existing files", async () => {
    const scratch = await createClipboardScratchTableIn(root, [
      ["name", "note"],
      ["Milan", 'a, "b"']
    ]);

    expect(existsSync(join(root, "workspace-temp", "clipboard-tables"))).toBe(true);
    expect(scratch.source).toEqual({
      kind: "file",
      label: "Clipboard Table",
      path: scratch.filePath,
      uri: `file://${scratch.filePath}`,
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    });
    expect(scratch.filePath).toContain(join(root, "workspace-temp", "clipboard-tables"));
    expect(existsSync(scratch.filePath)).toBe(true);
    expect(readFileSync(scratch.filePath, "utf8")).toBe('name,note\nMilan,"a, ""b"""\n');
    if (process.platform !== "win32") {
      expect(statSync(scratch.filePath).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(scratch.filePath)).mode & 0o777).toBe(0o700);
    }

    const second = await createClipboardScratchTableIn(root, [["value"], ["other"]]);
    expect(second.filePath).not.toBe(scratch.filePath);
    expect(readFileSync(scratch.filePath, "utf8")).toBe('name,note\nMilan,"a, ""b"""\n');
    expect(readFileSync(second.filePath, "utf8")).toBe("value\nother\n");

    await scratch.cleanup();
    await scratch.cleanup();
    expect(existsSync(scratch.filePath)).toBe(false);
    expect(existsSync(dirname(scratch.filePath))).toBe(false);
    expect(existsSync(second.filePath)).toBe(true);
    await second.cleanup();
  });

  it("leaves a pre-existing file untouched when writing the unique scratch CSV", async () => {
    const rootFile = join(root, "clipboard.csv");
    writeFileSync(rootFile, "user data", "utf8");

    const scratch = await createClipboardScratchTableIn(root, [["a"], ["b"]]);

    expect(scratch.filePath).not.toBe(rootFile);
    expect(readFileSync(rootFile, "utf8")).toBe("user data");
    await scratch.cleanup();
    expect(readFileSync(rootFile, "utf8")).toBe("user data");
  });
});
