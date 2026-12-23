import { describe, expect, it } from "vitest";
import {
  datasetGlobExtension,
  isValidDatasetGlob,
  isValidDatasetMemoryLimitMb,
  splitDatasetGlobPattern
} from "../shared/datasets";
import { decodeEngineAdvisorNotice } from "../shared/engineAdvisor";
import { decodeRequestProgressNotice, requestProgressDetail, requestProgressPercent } from "../shared/requestProgress";
import { decodeWebviewMessage } from "../extension/webviewMessage";
import { engineAdvisorTargetsFor } from "../extension/webviewPanelHelpers";
import { automaticBackends, backendImportCapabilityFailure } from "../extension/pythonEnvironmentModel";
import type { SessionSource } from "../shared/protocol";

describe("dataset glob contract", () => {
  it("accepts portable relative globs and recognizes their format", () => {
    expect(isValidDatasetGlob("**/*.parquet")).toBe(true);
    expect(isValidDatasetGlob("year=*/month=*/*.parquet")).toBe(true);
    expect(datasetGlobExtension("parts/**/*.CSV")).toBe("csv");
    expect(datasetGlobExtension("parts/*.tsv")).toBe("tsv");
    expect(isValidDatasetGlob("*.jsonl")).toBe(false);
  });

  it("rejects absolute, escaping, punctuated, or trailing-slash globs", () => {
    for (const glob of [
      "/tmp/*.parquet",
      "../*.parquet",
      "a/../*.parquet",
      "a//*.parquet",
      "a\\*.parquet",
      "dir/",
      ""
    ]) {
      expect(isValidDatasetGlob(glob)).toBe(false);
    }
    expect(isValidDatasetGlob("x".repeat(1_025) + ".parquet")).toBe(false);
  });

  it("bounds dataset memory caps", () => {
    expect(isValidDatasetMemoryLimitMb(64)).toBe(true);
    expect(isValidDatasetMemoryLimitMb(65_536)).toBe(true);
    expect(isValidDatasetMemoryLimitMb(63)).toBe(false);
    expect(isValidDatasetMemoryLimitMb(65_537)).toBe(false);
    expect(isValidDatasetMemoryLimitMb(1024.5)).toBe(false);
  });

  it("splits workspace-relative and absolute globs into a base directory and glob", () => {
    expect(splitDatasetGlobPattern("data/year=*/month=*/*.parquet", "/workspace")).toEqual({
      base: "/workspace/data",
      glob: "year=*/month=*/*.parquet"
    });
    expect(splitDatasetGlobPattern("/tmp/data/*.csv", undefined)).toEqual({
      base: "/tmp/data",
      glob: "*.csv"
    });
    expect(splitDatasetGlobPattern("*.parquet", "/workspace")).toEqual({
      base: "/workspace",
      glob: "*.parquet"
    });
    expect(splitDatasetGlobPattern("*.parquet", undefined)).toBeUndefined();
  });
});

describe("dataset backend selection", () => {
  const source: SessionSource = {
    kind: "file",
    label: "sales",
    path: "/tmp/sales",
    importOptions: { glob: "**/*.parquet", hivePartitioning: true }
  };

  it("routes datasets only through Polars and DuckDB", () => {
    expect(automaticBackends(source)).toEqual(["polars", "duckdb"]);
    expect(backendImportCapabilityFailure("pandas", source)).toMatchObject({ option: "glob" });
    expect(backendImportCapabilityFailure("polars", source)).toBeUndefined();
    expect(backendImportCapabilityFailure("duckdb", source)).toBeUndefined();
  });
});

describe("request progress and engine advisor messages", () => {
  it("decodes bounded progress notices and computes display details", () => {
    const progress = decodeRequestProgressNotice({
      stage: "scan",
      message: "Opened 8 files",
      completed: 8,
      total: 10
    });
    expect(progress).toEqual({ stage: "scan", message: "Opened 8 files", completed: 8, total: 10 });
    expect(requestProgressPercent(progress!)).toBe(80);
    expect(requestProgressDetail(progress!)).toBe("80%");
    expect(decodeRequestProgressNotice({ stage: "", message: "x" })).toBeUndefined();
    expect(decodeRequestProgressNotice({ stage: "scan", message: "x", completed: -1 })).toBeUndefined();
    expect(requestProgressDetail({ stage: "scan", message: "Working", completed: 12 })).toBe("12 processed");
  });

  it("decodes engine advisor notices and rejects unknown engines", () => {
    const notice = decodeEngineAdvisorNotice({
      sessionId: "session",
      revision: 2,
      current: "pandas",
      engines: ["polars", "duckdb", "polars"],
      reason: "Pandas took 3.0 s on this file."
    });
    expect(notice).toEqual({
      sessionId: "session",
      revision: 2,
      current: "pandas",
      engines: ["polars", "duckdb"],
      reason: "Pandas took 3.0 s on this file."
    });
    expect(decodeEngineAdvisorNotice({ ...notice, engines: ["spark"] })).toBeUndefined();
    expect(decodeEngineAdvisorNotice({ ...notice, current: "polars" })).toBeUndefined();
  });

  it("offers only supported engines for slow, large Pandas reads", () => {
    const base = {
      backend: "pandas" as const,
      requestKind: "getPage" as const,
      elapsedMs: 2_500,
      thresholdMs: 1_500,
      fileBytes: 30 * 1024 * 1024,
      minFileMb: 20,
      dataset: false,
      available: ["polars", "duckdb", "pandas"]
    };
    expect(engineAdvisorTargetsFor(base)).toEqual(["polars", "duckdb"]);
    expect(engineAdvisorTargetsFor({ ...base, elapsedMs: 500 })).toEqual([]);
    expect(engineAdvisorTargetsFor({ ...base, fileBytes: 1024 })).toEqual([]);
    expect(engineAdvisorTargetsFor({ ...base, backend: "polars" })).toEqual([]);
    expect(engineAdvisorTargetsFor({ ...base, requestKind: "applyDraft" })).toEqual([]);
    expect(engineAdvisorTargetsFor({ ...base, dataset: true })).toEqual([]);
    expect(engineAdvisorTargetsFor({ ...base, available: ["pandas"] })).toEqual([]);
  });

  it("decodes new webview messages with strict keys", () => {
    const context = { sessionId: "session", sessionRevision: 1, snapshot: undefined };
    expect(decodeWebviewMessage({ kind: "applyEngineAdvisor", engine: "duckdb" }, context)).toEqual({
      kind: "applyEngineAdvisor",
      engine: "duckdb"
    });
    expect(decodeWebviewMessage({ kind: "applyEngineAdvisor", engine: "spark" }, context)).toBeUndefined();
    expect(decodeWebviewMessage({ kind: "cancelActiveRequest" }, context)).toEqual({
      kind: "cancelActiveRequest"
    });
    expect(decodeWebviewMessage({ kind: "cancelActiveRequest", extra: true }, context)).toBeUndefined();
  });
});
