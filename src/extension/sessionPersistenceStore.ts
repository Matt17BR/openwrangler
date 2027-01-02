import type { Memento } from "vscode";
import type { DataBackend, RLibrary, SessionSource } from "../shared/protocol";
import { isRemoteSource } from "../shared/protocol";
import {
  decodePersistedSession,
  persistenceKey,
  serializePersistedSession,
  SESSION_STORAGE_KEY,
  type DecodedPersistedSessionState,
  type PersistedSessionState,
  type SerializedPersistedSessionState
} from "./sessionPersistence";
import { isRecord } from "../shared/runtimeGuards";

export type SessionPersistenceFailureKind = "read" | "save";

export interface SessionPersistenceFailure {
  readonly kind: SessionPersistenceFailureKind;
  readonly detail: string;
}

export class SessionPersistenceStore {
  private readonly pendingWrites = new Map<string, SerializedPersistedSessionState>();
  private writeChain: Promise<void> = Promise.resolve();
  private flushScheduled = false;
  private readonly reportedFailures = new Set<SessionPersistenceFailureKind>();

  constructor(
    private readonly workspaceState?: Memento,
    private readonly onPersistenceFailure?: (failure: SessionPersistenceFailure) => void
  ) {}

  load(source: SessionSource, backend: DataBackend, rLibrary?: RLibrary): DecodedPersistedSessionState | undefined {
    if (!this.workspaceState || !isPersistentSession(source, backend)) return undefined;
    const key = persistenceKey(source, backend, rLibrary);
    const raw = this.pendingWrites.get(key) ?? this.readRoot()?.[key];
    if (raw === undefined) return undefined;
    const state = decodePersistedSession(raw);
    return state?.backend === backend && (backend !== "r" || (state.rLibrary ?? "base") === (rLibrary ?? "base"))
      ? state
      : undefined;
  }

  hasSavedState(source: SessionSource, backend: DataBackend, rLibrary?: RLibrary): boolean {
    if (!this.workspaceState || !isPersistentSession(source, backend)) return false;
    const key = persistenceKey(source, backend, rLibrary);
    if (this.pendingWrites.has(key)) return true;
    const root = this.readRoot();
    return root !== undefined && Object.hasOwn(root, key);
  }

  save(source: SessionSource, state: PersistedSessionState): Promise<void> {
    if (!this.workspaceState || !isPersistentSession(source, state.backend)) return Promise.resolve();
    const serialized = serializePersistedSession(state);
    if (!serialized) return Promise.resolve();
    const key = persistenceKey(source, state.backend, state.rLibrary);
    this.pendingWrites.set(key, serialized);
    return this.scheduleFlush();
  }

  flush(): Promise<void> {
    if (this.pendingWrites.size > 0 && !this.flushScheduled) return this.scheduleFlush();
    return this.writeChain;
  }

  private scheduleFlush(): Promise<void> {
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      const next = this.writeChain.catch(() => undefined).then(() => this.drainPendingWrites());
      this.writeChain = next.catch(() => undefined);
    }
    return this.writeChain;
  }

  private async drainPendingWrites(): Promise<void> {
    this.flushScheduled = false;
    if (!this.workspaceState || this.pendingWrites.size === 0) return;
    const batch = new Map(this.pendingWrites);
    this.pendingWrites.clear();
    const current = this.readRoot() ?? {};
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of batch) {
      merged[key] = value;
    }
    try {
      await this.workspaceState.update(SESSION_STORAGE_KEY, merged);
      this.reportedFailures.delete("save");
    } catch (error) {
      this.reportFailure("save", error);
    }
    if (this.pendingWrites.size > 0) {
      await this.drainPendingWrites();
    }
  }

  private readRoot(): Record<string, unknown> | undefined {
    try {
      const value = this.workspaceState?.get<unknown>(SESSION_STORAGE_KEY, undefined);
      if (value === undefined) return {};
      if (!isRecord(value)) {
        this.reportFailure("read", new Error("Invalid workspace persistence root."));
        return undefined;
      }
      this.reportedFailures.delete("read");
      return value;
    } catch (error) {
      this.reportFailure("read", error);
      return undefined;
    }
  }

  private reportFailure(kind: SessionPersistenceFailureKind, error: unknown): void {
    if (this.reportedFailures.has(kind)) return;
    this.reportedFailures.add(kind);
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    try {
      this.onPersistenceFailure?.({ kind, detail });
    } catch {
      // Diagnostics must not destabilize live sessions.
    }
  }
}

function isPersistentSession(source: SessionSource, backend: DataBackend): boolean {
  // Remote sources are never written to workspace storage: their URLs can carry
  // private host names, paths, or signed query parameters.
  if (isRemoteSource(source)) return false;
  // Saved notebook outputs are bounded value snapshots, not reopenable source
  // data. Live native R frames belong to one exact execution owner. Only
  // native R files can be reacquired for workspace replay.
  return backend === "r" ? source.kind === "file" : source.kind !== "notebookOutput";
}
