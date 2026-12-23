import * as path from "node:path";
import * as vscode from "vscode";
import { hasControlCharacter, isRecord } from "../../shared/runtimeGuards";

export const DATABASE_EXPLORER_STORAGE_KEY = "openWrangler.databaseExplorer.v1";
export const MAX_EXPLORER_DATABASES = 32;

export type ExplorerDatabaseBackend = "duckdb" | "sqlite";

export interface ExplorerDatabaseEntry {
  readonly path: string;
  readonly label: string;
  readonly backend: ExplorerDatabaseBackend;
}

const changeListeners = new Set<() => void>();
const writeTails = new WeakMap<object, Promise<void>>();

export function onDidChangeExplorerDatabases(listener: () => void): vscode.Disposable {
  changeListeners.add(listener);
  return {
    dispose: () => {
      changeListeners.delete(listener);
    }
  };
}

function notifyExplorerDatabasesChanged(): void {
  for (const listener of [...changeListeners]) {
    try {
      listener();
    } catch {
      // A tree refresh listener must not destabilize storage updates.
    }
  }
}

export function explorerDatabases(
  workspaceState: Pick<vscode.Memento, "get"> | undefined
): readonly ExplorerDatabaseEntry[] {
  if (!workspaceState) return [];
  return decodeExplorerDatabases(workspaceState.get<unknown>(DATABASE_EXPLORER_STORAGE_KEY));
}

export function explorerDatabaseBackend(fsPath: string): ExplorerDatabaseBackend | undefined {
  const extension = path.extname(fsPath).toLowerCase();
  if (extension === ".duckdb" || extension === ".ddb") return "duckdb";
  if (extension === ".sqlite" || extension === ".db") return "sqlite";
  return undefined;
}

export function rememberExplorerDatabase(
  workspaceState: Pick<vscode.Memento, "get" | "update"> | undefined,
  fsPath: string
): Promise<void> {
  if (!workspaceState || !path.isAbsolute(fsPath) || fsPath.includes("\0")) return Promise.resolve();
  const backend = explorerDatabaseBackend(fsPath);
  if (!backend) return Promise.resolve();
  const owner = workspaceState as object;
  const previous = writeTails.get(owner) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const existing = explorerDatabases(workspaceState).filter((entry) => entry.path !== fsPath);
      const added: ExplorerDatabaseEntry = Object.freeze({
        path: fsPath,
        label: path.basename(fsPath),
        backend
      });
      const entries = [...existing, added].slice(-MAX_EXPLORER_DATABASES);
      if (
        entries.length === explorerDatabases(workspaceState).length &&
        entries.every((entry, index) => entry.path === explorerDatabases(workspaceState)[index]?.path)
      ) {
        return;
      }
      await workspaceState.update(DATABASE_EXPLORER_STORAGE_KEY, { version: 1, entries });
      notifyExplorerDatabasesChanged();
    });
  writeTails.set(owner, next);
  void next.then(
    () => {
      if (writeTails.get(owner) === next) writeTails.delete(owner);
    },
    () => {
      if (writeTails.get(owner) === next) writeTails.delete(owner);
    }
  );
  return next;
}

export function forgetExplorerDatabase(
  workspaceState: Pick<vscode.Memento, "get" | "update"> | undefined,
  fsPath: string
): Promise<void> {
  if (!workspaceState) return Promise.resolve();
  const owner = workspaceState as object;
  const previous = writeTails.get(owner) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const current = explorerDatabases(workspaceState);
      const entries = current.filter((entry) => entry.path !== fsPath);
      if (entries.length === current.length) return;
      await workspaceState.update(DATABASE_EXPLORER_STORAGE_KEY, { version: 1, entries });
      notifyExplorerDatabasesChanged();
    });
  writeTails.set(owner, next);
  void next.then(
    () => {
      if (writeTails.get(owner) === next) writeTails.delete(owner);
    },
    () => {
      if (writeTails.get(owner) === next) writeTails.delete(owner);
    }
  );
  return next;
}

export interface ExplorerDatabaseObjectTarget {
  readonly path: string;
  readonly schema: string;
  readonly name: string;
  readonly kind: "table" | "view";
}

/** Extracts a validated database object from a Database Explorer tree node. */
export function explorerDatabaseObjectTarget(value: unknown): ExplorerDatabaseObjectTarget | undefined {
  if (!value || typeof value !== "object") return undefined;
  const node = value as { entry?: unknown; object?: unknown };
  if (!node.entry || typeof node.entry !== "object" || !node.object || typeof node.object !== "object") {
    return undefined;
  }
  const entry = node.entry as { path?: unknown };
  const object = node.object as { schema?: unknown; name?: unknown; kind?: unknown };
  if (
    typeof entry.path !== "string" ||
    entry.path.length === 0 ||
    entry.path.length > 4_096 ||
    !path.isAbsolute(entry.path) ||
    entry.path.includes("\0") ||
    typeof object.schema !== "string" ||
    object.schema.length === 0 ||
    object.schema.length > 1_024 ||
    hasControlCharacter(object.schema) ||
    typeof object.name !== "string" ||
    object.name.length === 0 ||
    object.name.length > 1_024 ||
    hasControlCharacter(object.name) ||
    (object.kind !== "table" && object.kind !== "view")
  ) {
    return undefined;
  }
  return {
    path: entry.path,
    schema: object.schema,
    name: object.name,
    kind: object.kind
  };
}

function decodeExplorerDatabases(value: unknown): readonly ExplorerDatabaseEntry[] {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.entries)) return [];
  const entries: ExplorerDatabaseEntry[] = [];
  const seen = new Set<string>();
  for (const candidate of value.entries.slice(-MAX_EXPLORER_DATABASES)) {
    if (
      !isRecord(candidate) ||
      typeof candidate.path !== "string" ||
      !path.isAbsolute(candidate.path) ||
      candidate.path.includes("\0") ||
      typeof candidate.label !== "string" ||
      candidate.label !== path.basename(candidate.path)
    ) {
      continue;
    }
    const backend = explorerDatabaseBackend(candidate.path);
    if (!backend || seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    entries.push(Object.freeze({ path: candidate.path, label: candidate.label, backend }));
  }
  return Object.freeze(entries);
}
