import * as vscode from "vscode";
import { describe, expect, it, vi } from "vitest";
import { isOpenWranglerRequest } from "../shared/protocolValidation";
import type { SessionMetadata, SessionSource } from "../shared/protocol";
import {
  isLakehouseSource,
  isReadOnlySource,
  isRemoteSource,
  isSQLiteTableSource,
  sourceDiagnosticLabel,
  sourceDisplayLabel
} from "../shared/protocol";
import {
  DEFAULT_REMOTE_TIMEOUT_MS,
  isAllowedRemoteUrlForFormat,
  remoteSourceLabel,
  validateRemoteSourceInput
} from "../shared/remoteSources";
import { cleaningUnavailableReason, sessionModeDescription, sessionModeLabel } from "../shared/sessionMode";
import { DatabaseExplorerTreeProvider } from "../extension/nativeViewsDatabaseExplorer";
import {
  decodeDatabaseExplorerObjects,
  type DatabaseExplorerObject
} from "../extension/files/databaseExplorerDiscovery";
import {
  DATABASE_EXPLORER_STORAGE_KEY,
  explorerDatabaseObjectTarget,
  explorerDatabases,
  forgetExplorerDatabase,
  rememberExplorerDatabase
} from "../extension/files/databaseExplorerStore";
import type { OpenWranglerBridge } from "../extension/dataBridge";

const remoteUrl = "https://private.example.test/vault/orders.parquet?signature=top-secret";
const remoteSource: SessionSource = {
  kind: "file",
  label: "Remote Parquet source",
  path: remoteUrl,
  importOptions: { remoteFormat: "parquet", remoteTimeoutMs: DEFAULT_REMOTE_TIMEOUT_MS }
};
const sqliteSource: SessionSource = {
  kind: "file",
  label: "orders.sqlite",
  path: "/workspace/orders.sqlite",
  importOptions: { sqliteTable: "orders" }
};
const lakehouseSource: SessionSource = {
  kind: "file",
  label: "events",
  path: "/workspace/events",
  uri: "file:///workspace/events",
  importOptions: { lakehouse: "delta" }
};
const databaseJoinSource: SessionSource = {
  kind: "file",
  label: "analytics.duckdb",
  path: "/workspace/analytics.duckdb",
  uri: "file:///workspace/analytics.duckdb",
  importOptions: {
    duckdbSchema: "main",
    duckdbTable: "orders",
    duckdbJoinSchema: "main",
    duckdbJoinTable: "customers"
  }
};

function openRequest(source: SessionSource, overrides: Record<string, unknown> = {}) {
  return {
    kind: "openSession",
    source,
    backend: "polars",
    mode: "viewing",
    pageSize: 50,
    columnOffset: 0,
    columnLimit: 32,
    ...overrides
  };
}

function memento(initial: Record<string, unknown> = {}) {
  let stored: Record<string, unknown> = initial;
  return {
    get<T>(key: string): T | undefined {
      return stored[key] as T | undefined;
    },
    async update(key: string, value: unknown): Promise<void> {
      stored = { ...stored, [key]: value };
    }
  };
}

describe("local ecosystem source validation", () => {
  it("validates and labels explicit remote URLs without exposing host, path, or query", () => {
    expect(validateRemoteSourceInput(remoteUrl)).toEqual({ ok: true, url: remoteUrl, format: "parquet" });
    expect(validateRemoteSourceInput("s3://bucket/data.csv?sig=secret")).toMatchObject({ ok: true, format: "csv" });
    expect(validateRemoteSourceInput("gs://bucket/data.tsv")).toMatchObject({ ok: true, format: "tsv" });
    expect(remoteSourceLabel("csv")).toBe("Remote CSV source");
    expect(isAllowedRemoteUrlForFormat(remoteUrl, "parquet")).toBe(true);
    expect(isAllowedRemoteUrlForFormat(remoteUrl, "csv")).toBe(false);
    for (const invalid of [
      "",
      "http://example.test/data.parquet",
      "https://user:secret@example.test/data.parquet",
      "https://example.test/data.parquet#fragment",
      "https://example.test/data.parquet?query=has\\backslash",
      "https://example.test/",
      "https://example.test/data.csv?bad=space with space",
      "https://example.test/" + "a".repeat(2050) + ".parquet",
      "s3:///data.parquet"
    ]) {
      expect(validateRemoteSourceInput(invalid).ok, invalid).toBe(false);
    }
    expect(sourceDisplayLabel(remoteSource)).toBe("Remote Parquet source");
    expect(sourceDiagnosticLabel(remoteSource)).toBe("Remote Parquet source");
    expect(JSON.stringify([sourceDisplayLabel(remoteSource), sourceDiagnosticLabel(remoteSource)])).not.toMatch(
      /private|vault|signature|top-secret|https:/u
    );
  });

  it("admits every new source only through compatible read-only or engine constraints", () => {
    expect(isRemoteSource(remoteSource)).toBe(true);
    expect(isReadOnlySource(remoteSource)).toBe(true);
    expect(isSQLiteTableSource(sqliteSource)).toBe(true);
    expect(isReadOnlySource(sqliteSource)).toBe(true);
    expect(isLakehouseSource(lakehouseSource)).toBe(true);
    expect(isReadOnlySource(lakehouseSource)).toBe(false);
    expect(sourceDisplayLabel(databaseJoinSource)).toContain("NATURAL JOIN");
    expect(isReadOnlySource(databaseJoinSource)).toBe(true);

    expect(isOpenWranglerRequest(openRequest(remoteSource, { backend: "duckdb" }))).toBe(true);
    const { backend: _omittedBackend, ...automaticRemote } = openRequest(remoteSource);
    expect(isOpenWranglerRequest(automaticRemote)).toBe(true);
    for (const overrides of [
      { mode: "editing" },
      { backend: "pandas" },
      { backend: "r" },
      { source: { ...remoteSource, uri: "file:///tmp/orders.parquet" } }
    ]) {
      expect(isOpenWranglerRequest(openRequest(remoteSource, overrides)), JSON.stringify(overrides)).toBe(false);
    }
    expect(
      isOpenWranglerRequest(
        openRequest(remoteSource, {
          source: { ...remoteSource, path: "https://example.test/data.csv", importOptions: { remoteFormat: "parquet" } }
        })
      )
    ).toBe(false);
    expect(
      isOpenWranglerRequest(
        openRequest(remoteSource, {
          source: { ...remoteSource, importOptions: { remoteFormat: "parquet", remoteTimeoutMs: 999 } }
        })
      )
    ).toBe(false);
    expect(
      isOpenWranglerRequest(
        openRequest(remoteSource, {
          source: { ...remoteSource, importOptions: { remoteFormat: "parquet", delimiter: "," } }
        })
      )
    ).toBe(false);

    for (const backend of ["pandas", "duckdb", "r"]) {
      expect(isOpenWranglerRequest(openRequest(sqliteSource, { backend }))).toBe(true);
    }
    expect(isOpenWranglerRequest(openRequest(sqliteSource, { mode: "editing" }))).toBe(false);
    expect(isOpenWranglerRequest(openRequest(sqliteSource, { backend: "polars" }))).toBe(false);
    expect(
      isOpenWranglerRequest(
        openRequest(sqliteSource, {
          source: { ...sqliteSource, path: "https://example.test/orders.sqlite" }
        })
      )
    ).toBe(false);
    expect(
      isOpenWranglerRequest(
        openRequest(sqliteSource, {
          source: { ...sqliteSource, path: "/workspace/orders.txt" }
        })
      )
    ).toBe(false);

    for (const backend of ["polars", "duckdb"]) {
      expect(isOpenWranglerRequest(openRequest(lakehouseSource, { backend })), backend).toBe(true);
    }
    const { backend: _lakehouseBackend, ...automaticLakehouse } = openRequest(lakehouseSource);
    expect(isOpenWranglerRequest(automaticLakehouse)).toBe(true);
    expect(isOpenWranglerRequest(openRequest(lakehouseSource, { backend: "pandas" }))).toBe(false);
    expect(isOpenWranglerRequest(openRequest(lakehouseSource, { backend: "r" }))).toBe(false);
    expect(
      isOpenWranglerRequest(
        openRequest(lakehouseSource, {
          source: { ...lakehouseSource, path: "https://example.test/events" }
        })
      )
    ).toBe(false);
    expect(
      isOpenWranglerRequest(
        openRequest(lakehouseSource, {
          source: { ...lakehouseSource, importOptions: { lakehouse: "hudi" } }
        })
      )
    ).toBe(false);

    for (const suffix of [".arrow", ".feather", ".rds", ".rda", ".RData", ".sav", ".dta", ".sas7bdat"]) {
      const source: SessionSource = { kind: "file", label: `data${suffix}`, path: `/workspace/data${suffix}` };
      expect(isOpenWranglerRequest(openRequest(source, { backend: "pandas" })), suffix).toBe(true);
    }
    expect(isOpenWranglerRequest(openRequest(databaseJoinSource, { backend: "duckdb" }))).toBe(true);
    expect(isOpenWranglerRequest(openRequest(databaseJoinSource, { backend: "polars" }))).toBe(false);
    expect(
      isOpenWranglerRequest(
        openRequest(databaseJoinSource, {
          backend: "duckdb",
          source: {
            ...databaseJoinSource,
            importOptions: {
              duckdbSchema: "main",
              duckdbTable: "orders",
              duckdbJoinTable: "customers"
            }
          }
        })
      )
    ).toBe(false);
  });

  it("describes read-only remote and SQLite sessions without offering mode switching", () => {
    const metadata = (source: SessionSource): SessionMetadata => ({
      protocolVersion: 5,
      sessionId: "session",
      revision: 0,
      backend: "polars",
      mode: "viewing",
      source,
      capabilities: {
        editable: false,
        lazy: false,
        cancel: false,
        exportCsv: false,
        exportParquet: false,
        notebookInsert: false
      },
      shape: { rows: 1, columns: 1 },
      filteredShape: { rows: 1, columns: 1 },
      schema: [],
      filterModel: { filters: [], sort: [] },
      steps: []
    });
    expect(sessionModeLabel(metadata(remoteSource))).toBe("Viewing only");
    expect(sessionModeDescription(metadata(remoteSource))).toContain("Remote URL sources are read-only");
    expect(cleaningUnavailableReason(metadata(remoteSource))).toContain("Remote URL sources are read-only");
    expect(sessionModeLabel(metadata(sqliteSource))).toBe("Viewing only");
    expect(sessionModeDescription(metadata(sqliteSource))).toContain("SQLite table");
    expect(cleaningUnavailableReason(metadata(sqliteSource))).toContain("SQLite tables are read-only");
    expect(sessionModeDescription(metadata(sqliteSource))).not.toContain(remoteUrl);
  });
});

describe("database explorer metadata and persistence", () => {
  it("decodes exact bounded object metadata and rejects duplicates or malformed entries", () => {
    const valid: readonly DatabaseExplorerObject[] = decodeDatabaseExplorerObjects(
      JSON.stringify([
        { schema: "main", name: "orders", kind: "table", rowCount: 3 },
        { schema: "analytics", name: "recent", kind: "view", rowCount: null }
      ])
    );
    expect(valid).toEqual([
      { schema: "main", name: "orders", kind: "table", rowCount: 3 },
      { schema: "analytics", name: "recent", kind: "view", rowCount: null }
    ]);
    for (const invalid of [
      "{}",
      JSON.stringify([{ schema: "main", name: "orders", kind: "table", rowCount: -1 }]),
      JSON.stringify([{ schema: "main", name: "orders", kind: "table", rowCount: null, extra: true }]),
      JSON.stringify([
        { schema: "main", name: "orders", kind: "table", rowCount: null },
        { schema: "main", name: "orders", kind: "view", rowCount: null }
      ]),
      JSON.stringify([{ schema: "main", name: "orders", kind: "function", rowCount: null }])
    ]) {
      expect(() => decodeDatabaseExplorerObjects(invalid)).toThrow("invalid database explorer metadata");
    }
  });

  it("remembers only unique local database paths and forgets exact entries", async () => {
    const state = memento();
    await rememberExplorerDatabase(state, "/workspace/orders.sqlite");
    await rememberExplorerDatabase(state, "/workspace/orders.sqlite");
    await rememberExplorerDatabase(state, "/workspace/events.duckdb");
    await rememberExplorerDatabase(state, "/workspace/notes.txt");
    expect(explorerDatabases(state)).toEqual([
      { path: "/workspace/orders.sqlite", label: "orders.sqlite", backend: "sqlite" },
      { path: "/workspace/events.duckdb", label: "events.duckdb", backend: "duckdb" }
    ]);
    expect(state.get<Record<string, unknown>>(DATABASE_EXPLORER_STORAGE_KEY)).toMatchObject({ version: 1 });
    await forgetExplorerDatabase(state, "/workspace/orders.sqlite");
    expect(explorerDatabases(state).map((entry) => entry.path)).toEqual(["/workspace/events.duckdb"]);
    expect(explorerDatabases(undefined)).toEqual([]);
  });

  it("extracts validated explorer tree targets and refuses arbitrary paths or names", () => {
    const node = {
      entry: { path: "/workspace/analytics.duckdb", label: "analytics.duckdb", backend: "duckdb" },
      object: { schema: "main", name: "orders", kind: "table", rowCount: 3 }
    };
    expect(explorerDatabaseObjectTarget(node)).toEqual({
      path: "/workspace/analytics.duckdb",
      schema: "main",
      name: "orders",
      kind: "table"
    });
    for (const invalid of [
      undefined,
      {},
      { ...node, entry: { path: "relative.duckdb" } },
      { ...node, object: { ...node.object, name: "" } },
      { ...node, object: { ...node.object, kind: "function" } },
      { ...node, object: { ...node.object, schema: "a\0b" } }
    ]) {
      expect(explorerDatabaseObjectTarget(invalid)).toBeUndefined();
    }
  });

  it("loads schemas, tables, views, row counts, and commands from the explorer tree", async () => {
    const state = memento();
    await rememberExplorerDatabase(state, "/workspace/analytics.duckdb");
    await rememberExplorerDatabase(state, "/workspace/orders.sqlite");
    const discoverDatabaseObjects = vi.fn(async (source: SessionSource) =>
      source.path?.endsWith(".duckdb")
        ? {
            objects: [
              { schema: "analytics", name: "events", kind: "table" as const, rowCount: 12 },
              { schema: "main", name: "orders", kind: "view" as const, rowCount: null }
            ],
            isCurrent: () => true
          }
        : {
            objects: [{ schema: "main", name: "orders", kind: "table" as const, rowCount: 4 }],
            isCurrent: () => true
          }
    );
    const provider = new DatabaseExplorerTreeProvider(state, {
      discoverDatabaseObjects
    } as unknown as OpenWranglerBridge);
    try {
      const emptyProvider = new DatabaseExplorerTreeProvider(memento());
      expect(await emptyProvider.getChildren()).toEqual([]);
      emptyProvider.dispose();
      const roots = await provider.getChildren();
      expect(roots.map((node) => node.label)).toEqual(["analytics.duckdb", "orders.sqlite"]);
      expect(roots[0]?.description).toBe("DuckDB database");
      const schemas = await provider.getChildren(roots[0]);
      expect(schemas.map((node) => node.label)).toEqual(["analytics", "main"]);
      const objects = await provider.getChildren(schemas[0]);
      expect(objects[0]).toMatchObject({
        label: "events",
        description: "Table · 12 rows",
        contextValue: "openWrangler.databaseTable",
        command: {
          command: "openWrangler.openDatabaseTable",
          arguments: ["/workspace/analytics.duckdb", "analytics", "events", "table"]
        }
      });
      const view = (await provider.getChildren(schemas[1]))[0];
      expect(view).toMatchObject({
        label: "orders",
        description: "View",
        contextValue: "openWrangler.databaseView",
        command: {
          command: "openWrangler.openDatabaseTable",
          arguments: ["/workspace/analytics.duckdb", "main", "orders", "view"]
        }
      });
      expect(await provider.forget(roots[1])).toBe(true);
      expect(explorerDatabases(state).map((entry) => entry.path)).toEqual(["/workspace/analytics.duckdb"]);
      expect(provider.databasePathFromArgument({ databasePath: "/workspace/analytics.duckdb" })).toBe(
        "/workspace/analytics.duckdb"
      );
      expect(provider.databasePathFromArgument("relative.duckdb")).toBeUndefined();
    } finally {
      provider.dispose();
    }
  });

  it("does not expose remote URLs through explorer provider diagnostics", async () => {
    const state = memento();
    await rememberExplorerDatabase(state, "/workspace/private.duckdb");
    const provider = new DatabaseExplorerTreeProvider(state, {
      discoverDatabaseObjects: undefined
    } as unknown as OpenWranglerBridge);
    try {
      const roots = await provider.getChildren();
      const schemas = await provider.getChildren(roots[0]);
      expect(schemas.map((node) => node.label)).toEqual(["Could not browse this database"]);
      expect(JSON.stringify(schemas)).not.toContain("https://");
      void vscode;
    } finally {
      provider.dispose();
    }
  });
});
