import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { formatSanitizedDiagnostics } from "../extension/diagnosticsReport";
import { BUILTIN_SAMPLE_DATASET_CSV, createSampleDatasetScratchIn } from "../extension/files/sampleDataset";
import { parseClipboardTable } from "../shared/clipboardTable";

describe("built-in sample dataset scratch file", () => {
  it("creates a valid rectangular CSV file inside storage and removes it on cleanup", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "openwrangler-sample-test-"));
    try {
      const scratch = await createSampleDatasetScratchIn(root);
      expect(scratch.source.kind).toBe("file");
      expect(scratch.source.label).toContain("Sample Dataset");
      expect(existsSync(scratch.filePath)).toBe(true);

      const content = readFileSync(scratch.filePath, "utf8");
      expect(content).toBe(BUILTIN_SAMPLE_DATASET_CSV);
      const parsed = parseClipboardTable(content);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.table.rows[0]).toEqual(["city", "region", "year", "quarter", "sales", "margin", "active"]);
        expect(parsed.table.rows.length).toBe(13);
      }

      await scratch.cleanup();
      expect(existsSync(scratch.directoryPath)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("sanitized diagnostics report", () => {
  it("formats editor, runtime, and active-session metadata with paths redacted", () => {
    const report = formatSanitizedDiagnostics({
      extensionVersion: "2.10.0",
      appName: "Cursor",
      editorVersion: "1.96.2",
      remoteName: "ssh-remote",
      platform: "linux",
      osRelease: "6.8.0",
      architecture: "x64",
      nodeVersion: "22.17.0",
      workspaceTrusted: true,
      workspaceFolderCount: 2,
      defaultBackend: "polars",
      defaultRLibrary: "dplyr",
      pythonPathConfigured: true,
      rPathConfigured: false,
      pythonRuntime: {
        version: "3.12.7",
        source: "configured",
        running: true
      },
      activeSession: {
        sourceKind: "file",
        backend: "r",
        rLibrary: "dplyr",
        mode: "editable",
        totalRows: 1200,
        totalColumns: 8,
        appliedStepCount: 3
      },
      openSessionCount: 1
    });

    expect(report).toContain("### Open Wrangler Diagnostics (sanitized)");
    expect(report).toContain("- **Editor:** Cursor 1.96.2 (remote: ssh-remote)");
    expect(report).toContain("pythonPath=configured (redacted), rPath=auto");
    expect(report).toContain(
      "- **Active session:** kind=file, engine=r (dplyr), mode=editable, shape=1200x8, appliedSteps=3"
    );
  });
});
