import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", async (importOriginal) => importOriginal<typeof import("./vscode.mock")>());

import * as vscode from "vscode";
import { fileCompressionSuffix, normalizedFileExtension } from "../extension/files/fileExtensions";
import { defaultImportOptions, detectImportOptions } from "../extension/files/importOptions";
import {
  confirmedFileConfiguration,
  rememberConfirmedFileConfiguration
} from "../extension/files/confirmedFileConfigurations";
import { runnableScriptUnavailableReason } from "../extension/nativeViewsRunnableScript";
import type { SessionMetadata } from "../shared/protocol";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("plain JSON and compressed file extension handling", () => {
  it("normalizes compound .gz and .zst tabular suffixes without misclassifying unrelated archives", () => {
    expect(normalizedFileExtension("/tmp/orders.csv.gz")).toBe(".csv");
    expect(fileCompressionSuffix("/tmp/orders.csv.gz")).toBe(".gz");
    expect(normalizedFileExtension("/tmp/orders.TSV.ZST")).toBe(".tsv");
    expect(fileCompressionSuffix("/tmp/orders.TSV.ZST")).toBe(".zst");
    expect(normalizedFileExtension("/tmp/events.jsonl.gz")).toBe(".jsonl");
    expect(normalizedFileExtension("/tmp/events.ndjson.zst")).toBe(".ndjson");
    expect(normalizedFileExtension("/tmp/records.json")).toBe(".json");
    expect(fileCompressionSuffix("/tmp/records.json")).toBeUndefined();
    expect(normalizedFileExtension("/tmp/archive.gz")).toBe(".gz");
    expect(fileCompressionSuffix("/tmp/archive.gz")).toBeUndefined();
  });

  it("sniffs delimiter and header on gzip-compressed CSV files and falls back to defaults for zst", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ow-gz-sniff-"));
    tempDirs.push(dir);
    const csvGz = path.join(dir, "semi.csv.gz");
    writeFileSync(csvGz, gzipSync(Buffer.from("city;revenue\nRome;10\nMilan;20\n", "utf8")));

    const detected = await detectImportOptions(vscode.Uri.file(csvGz));
    expect(detected?.delimiter).toBe(";");
    expect(detected?.hasHeader).toBe(true);

    const tsvZst = vscode.Uri.file(path.join(dir, "events.tsv.zst"));
    expect(defaultImportOptions(tsvZst)).toEqual({
      delimiter: "\t",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    expect(defaultImportOptions(vscode.Uri.file(path.join(dir, "records.json")))).toBeUndefined();
  });

  it("remembers confirmed configurations for .json and .csv.gz files and allows runnable scripts", async () => {
    const store = new Map<string, unknown>();
    const workspaceState = {
      get: <T>(key: string): T | undefined => store.get(key) as T | undefined,
      update: async (key: string, value: unknown): Promise<void> => {
        store.set(key, value);
      }
    };

    const jsonUri = vscode.Uri.file("/tmp/records.json");
    await rememberConfirmedFileConfiguration(workspaceState, jsonUri, undefined, "polars", "auto");
    expect(confirmedFileConfiguration(workspaceState, jsonUri)).toEqual({
      backend: "polars",
      backendPreference: "auto"
    });

    const csvGzUri = vscode.Uri.file("/tmp/records.csv.gz");
    const opts = { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true };
    await rememberConfirmedFileConfiguration(workspaceState, csvGzUri, opts, "duckdb", "duckdb");
    expect(confirmedFileConfiguration(workspaceState, csvGzUri)).toEqual({
      backend: "duckdb",
      backendPreference: "duckdb",
      importOptions: opts
    });

    const baseMetadata = (filePath: string): SessionMetadata =>
      ({
        sessionId: "s1",
        backend: "polars",
        mode: "editing",
        source: { kind: "file", label: path.basename(filePath), path: filePath },
        steps: [{ id: "step-1", kind: "dropColumns", params: { columns: [] } }]
      }) as unknown as SessionMetadata;

    expect(runnableScriptUnavailableReason(baseMetadata("/tmp/records.json"))).toBeUndefined();
    expect(runnableScriptUnavailableReason(baseMetadata("/tmp/records.csv.gz"))).toBeUndefined();
    expect(runnableScriptUnavailableReason(baseMetadata("/tmp/events.ndjson.zst"))).toBeUndefined();
    expect(runnableScriptUnavailableReason(baseMetadata("/tmp/archive.gz"))).toContain("do not support .gz");
  });
});
