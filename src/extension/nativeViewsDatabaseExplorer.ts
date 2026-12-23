import * as path from "node:path";
import * as vscode from "vscode";
import type { OpenWranglerBridge } from "./dataBridge";
import type { DatabaseExplorerObject } from "./files/databaseExplorerDiscovery";
import {
  explorerDatabases,
  forgetExplorerDatabase,
  onDidChangeExplorerDatabases,
  type ExplorerDatabaseEntry
} from "./files/databaseExplorerStore";

const DATABASE_TREE_ID_PREFIX = "openWrangler.databaseExplorer:";

export type DatabaseExplorerNode = DatabaseRootNode | DatabaseSchemaNode | DatabaseObjectNode | DatabaseMessageNode;

class DatabaseRootNode extends vscode.TreeItem {
  readonly kind = "databaseRoot" as const;

  constructor(readonly entry: ExplorerDatabaseEntry) {
    super(entry.label, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `${DATABASE_TREE_ID_PREFIX}${entry.path}`;
    this.description = entry.backend === "duckdb" ? "DuckDB database" : "SQLite database";
    this.tooltip = entry.path;
    this.contextValue = "openWrangler.databaseRoot";
    this.iconPath = new vscode.ThemeIcon("database");
  }
}

class DatabaseSchemaNode extends vscode.TreeItem {
  readonly kind = "databaseSchema" as const;

  constructor(
    readonly entry: ExplorerDatabaseEntry,
    readonly schema: string
  ) {
    super(schema, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `${DATABASE_TREE_ID_PREFIX}${entry.path}:schema:${schema}`;
    this.description = "Schema";
    this.contextValue = "openWrangler.databaseSchema";
    this.iconPath = new vscode.ThemeIcon("symbol-namespace");
  }
}

class DatabaseObjectNode extends vscode.TreeItem {
  readonly kind = "databaseObject" as const;

  constructor(
    readonly entry: ExplorerDatabaseEntry,
    readonly object: DatabaseExplorerObject
  ) {
    super(object.name, vscode.TreeItemCollapsibleState.None);
    this.id = `${DATABASE_TREE_ID_PREFIX}${entry.path}:object:${JSON.stringify([object.schema, object.name])}`;
    const rowCount =
      object.rowCount === null
        ? undefined
        : `${object.rowCount.toLocaleString("en-US")} ${object.rowCount === 1 ? "row" : "rows"}`;
    this.description =
      object.kind === "view" ? (rowCount ? `View · ${rowCount}` : "View") : rowCount ? `Table · ${rowCount}` : "Table";
    this.tooltip = `${object.schema}.${object.name} (${object.kind})`;
    this.contextValue = object.kind === "view" ? "openWrangler.databaseView" : "openWrangler.databaseTable";
    this.iconPath = new vscode.ThemeIcon(object.kind === "view" ? "eye" : "table");
    this.command = {
      command: "openWrangler.openDatabaseTable",
      title: `Open ${object.name}`,
      arguments: [entry.path, object.schema, object.name, object.kind]
    };
  }
}

class DatabaseMessageNode extends vscode.TreeItem {
  readonly kind = "databaseMessage" as const;

  constructor(label: string, description: string, icon = "info") {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.tooltip = description;
    this.iconPath = new vscode.ThemeIcon(icon);
  }
}

export class DatabaseExplorerTreeProvider implements vscode.TreeDataProvider<DatabaseExplorerNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<DatabaseExplorerNode | undefined>();
  private readonly cache = new Map<
    string,
    { readonly objects: readonly DatabaseExplorerObject[]; readonly isCurrent: () => boolean }
  >();
  private readonly inFlight = new Map<string, Promise<readonly DatabaseExplorerObject[] | Error>>();
  private readonly subscription: vscode.Disposable;
  private disposed = false;

  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(
    private readonly workspaceState: Pick<vscode.Memento, "get" | "update">,
    private readonly bridge?: OpenWranglerBridge
  ) {
    this.subscription = onDidChangeExplorerDatabases(() => this.refresh());
  }

  getTreeItem(element: DatabaseExplorerNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: DatabaseExplorerNode): Promise<DatabaseExplorerNode[]> {
    if (this.disposed) return [];
    if (!element) {
      const entries = explorerDatabases(this.workspaceState);
      return entries.length > 0
        ? entries.map((entry) => new DatabaseRootNode(entry))
        : [
            new DatabaseMessageNode(
              "No databases added",
              "Use Open Database to browse a local DuckDB or SQLite database.",
              "database"
            )
          ];
    }
    if (element.kind === "databaseMessage") return [];
    if (element.kind === "databaseRoot") {
      const objects = await this.objectsFor(element.entry);
      if (objects instanceof Error) {
        return [new DatabaseMessageNode("Could not browse this database", objects.message, "warning")];
      }
      const schemas = [...new Set(objects.map((object) => object.schema))].sort((left, right) =>
        left.localeCompare(right, "en")
      );
      return schemas.length > 0
        ? schemas.map((schema) => new DatabaseSchemaNode(element.entry, schema))
        : [new DatabaseMessageNode("No tables or views", "This database has no user tables or views.", "info")];
    }
    if (element.kind === "databaseSchema") {
      const objects = await this.objectsFor(element.entry);
      if (objects instanceof Error) {
        return [new DatabaseMessageNode("Could not browse this database", objects.message, "warning")];
      }
      const matching = objects
        .filter((object) => object.schema === element.schema)
        .sort((left, right) => left.name.localeCompare(right.name, "en"));
      return matching.map((object) => new DatabaseObjectNode(element.entry, object));
    }
    return [];
  }

  refresh(): void {
    if (this.disposed) return;
    this.cache.clear();
    this.changeEmitter.fire(undefined);
  }

  async forget(pathToRemove: unknown): Promise<boolean> {
    const target = this.databasePathFromArgument(pathToRemove);
    if (!target) return false;
    await forgetExplorerDatabase(this.workspaceState, target);
    return true;
  }

  databasePathFromArgument(value: unknown): string | undefined {
    if (typeof value === "string") return path.isAbsolute(value) ? value : undefined;
    if (value instanceof DatabaseRootNode) return value.entry.path;
    if (value instanceof DatabaseSchemaNode || value instanceof DatabaseObjectNode) return value.entry.path;
    if (value && typeof value === "object") {
      const candidate = value as { entry?: unknown; databasePath?: unknown; path?: unknown };
      if (candidate.entry && typeof candidate.entry === "object") {
        const entryPath = (candidate.entry as { path?: unknown }).path;
        if (typeof entryPath === "string" && path.isAbsolute(entryPath)) return entryPath;
      }
      const direct = candidate.databasePath ?? candidate.path;
      if (typeof direct === "string" && path.isAbsolute(direct)) return direct;
    }
    return undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cache.clear();
    this.inFlight.clear();
    this.subscription.dispose();
    this.changeEmitter.dispose();
  }

  private async objectsFor(entry: ExplorerDatabaseEntry): Promise<readonly DatabaseExplorerObject[] | Error> {
    const cached = this.cache.get(entry.path);
    if (cached && cached.isCurrent()) return cached.objects;
    if (cached) this.cache.delete(entry.path);
    const existing = this.inFlight.get(entry.path);
    if (existing) return existing;
    const pending = this.loadObjects(entry);
    this.inFlight.set(entry.path, pending);
    try {
      return await pending;
    } finally {
      if (this.inFlight.get(entry.path) === pending) this.inFlight.delete(entry.path);
    }
  }

  private async loadObjects(entry: ExplorerDatabaseEntry): Promise<readonly DatabaseExplorerObject[] | Error> {
    if (!vscode.workspace.isTrusted) return new Error("Trust this workspace to browse local databases.");
    if (!this.bridge?.discoverDatabaseObjects) {
      return new Error("Database browsing is unavailable in this extension host.");
    }
    try {
      const source = {
        kind: "file" as const,
        label: entry.label,
        path: entry.path,
        uri: vscode.Uri.file(entry.path).toString()
      };
      const discovered = await this.bridge.discoverDatabaseObjects(source, { includeRowCounts: true });
      if (!discovered) return new Error("The selected Python runtime is unavailable.");
      if ("kind" in discovered) return new Error(discovered.message);
      if (!discovered.isCurrent()) return new Error("The database or Python runtime changed. Refresh and try again.");
      this.cache.set(entry.path, { objects: discovered.objects, isCurrent: discovered.isCurrent });
      return discovered.objects;
    } catch (error) {
      return new Error(error instanceof Error ? error.message : String(error));
    }
  }
}
