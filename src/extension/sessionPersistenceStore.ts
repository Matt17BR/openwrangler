import { AsyncLocalStorage } from "node:async_hooks";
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

export type SessionPersistenceFailureKind = "read" | "save" | "rollback" | "runtime-replacement";

export interface SessionPersistenceFailureCause {
  readonly name: string;
  readonly code?: string;
}

export interface SessionPersistenceFailure {
  readonly kind: SessionPersistenceFailureKind;
  readonly cause: SessionPersistenceFailureCause;
  readonly epoch: number;
  readonly firstInEpoch: boolean;
}

export type SessionPersistenceCommitResult =
  | { readonly kind: "committed" }
  | { readonly kind: "stale" }
  | {
      readonly kind: "unavailable";
      readonly failure: SessionPersistenceFailure;
      readonly liveState: "committed" | "unchanged";
    };

export type SessionPersistenceAbsenceResult =
  | { readonly kind: "absent" }
  | { readonly kind: "occupied" }
  | { readonly kind: "unavailable"; readonly failure: SessionPersistenceFailure };

export type SessionPersistenceStageResult =
  | { readonly kind: "staged"; readonly transaction: SessionPersistenceTransaction }
  | {
      readonly kind: "unavailable";
      readonly failure: SessionPersistenceFailure;
      readonly liveState: "unchanged";
    };

export interface SessionPersistenceTransaction {
  readonly source: SessionSource;
  readonly backend: DataBackend;
  readonly key?: string;
  readonly token?: string;
}

export interface SessionPersistenceStatus {
  readonly degraded: boolean;
  readonly epoch: number;
  readonly failureKind?: SessionPersistenceFailureKind;
}

export interface SessionPersistenceOpeningResult<T> {
  readonly value: T;
  readonly readFailure?: SessionPersistenceFailure;
}

export class SessionPersistenceStore {
  private storageTail: Promise<void> = Promise.resolve();
  private commitOrdinal = 0;
  private readonly activeCurrentTokens = new Map<string, string>();
  private replacementOrdinal = 0;
  private readonly ownerStatuses = new Map<string, OwnerPersistenceStatus>();
  private readonly retainedOwnerKeys = new Map<string, string>();
  private readonly ownerRetentionCounts = new Map<string, number>();
  private readonly keyTaskTails = new Map<string, Promise<void>>();
  private readonly openingOwner = new AsyncLocalStorage<OpeningPersistenceOwner>();
  private readonly failureCauses = new WeakMap<SessionPersistenceFailure, unknown>();

  constructor(
    private readonly workspaceState?: Memento,
    private readonly onPersistenceFailure?: (failure: SessionPersistenceFailure) => void
  ) {}

  retainOwner(ownerId: string, source: SessionSource, backend: DataBackend, rLibrary?: RLibrary): void {
    const previousKey = this.retainedOwnerKeys.get(ownerId);
    const key = isPersistentSession(source, backend) ? persistenceKey(source, backend, rLibrary) : undefined;
    if (previousKey === key) return;
    if (previousKey) void this.scheduleOwnerKeyRelease(previousKey);
    if (!key) {
      this.retainedOwnerKeys.delete(ownerId);
      return;
    }
    this.retainedOwnerKeys.set(ownerId, key);
    this.ownerRetentionCounts.set(key, (this.ownerRetentionCounts.get(key) ?? 0) + 1);
  }

  releaseOwner(ownerId: string): Promise<void> {
    const key = this.retainedOwnerKeys.get(ownerId);
    if (!key) return Promise.resolve();
    this.retainedOwnerKeys.delete(ownerId);
    return this.scheduleOwnerKeyRelease(key);
  }

  private scheduleOwnerKeyRelease(key: string): Promise<void> {
    const tail = this.keyTaskTails.get(key);
    if (!tail) {
      this.releaseOwnerKey(key);
      return Promise.resolve();
    }
    return tail.finally(() => this.releaseOwnerKey(key));
  }

  async withOpeningOwner<T>(
    ownerId: string,
    source: SessionSource,
    backend: DataBackend | undefined,
    operation: () => Promise<T>,
    rLibrary?: RLibrary
  ): Promise<SessionPersistenceOpeningResult<T>> {
    const owner: OpeningPersistenceOwner = { ownerId, source, active: true };
    if (backend) this.retainOwner(ownerId, source, backend, rLibrary);
    return this.openingOwner.run(owner, async () => {
      try {
        const value = await operation();
        return { value, ...(owner.readFailure ? { readFailure: owner.readFailure } : {}) };
      } finally {
        owner.active = false;
      }
    });
  }

  ownershipCardinality(): {
    readonly retainedOwners: number;
    readonly retainedKeys: number;
    readonly degradedKeys: number;
  } {
    return {
      retainedOwners: this.retainedOwnerKeys.size,
      retainedKeys: this.ownerRetentionCounts.size,
      degradedKeys: this.ownerStatuses.size
    };
  }

  status(source: SessionSource, backend: DataBackend, rLibrary?: RLibrary): SessionPersistenceStatus {
    const status = this.ownerStatuses.get(persistenceKey(source, backend, rLibrary));
    return {
      degraded: status?.degraded ?? false,
      epoch: status?.epoch ?? 0,
      ...(status?.failureKind ? { failureKind: status.failureKind } : {})
    };
  }

  load(source: SessionSource, backend: DataBackend, rLibrary?: RLibrary): DecodedPersistedSessionState | undefined {
    if (!this.workspaceState || !isPersistentSession(source, backend)) return undefined;
    const openingOwner = this.bindOpeningOwner(source, backend, rLibrary);
    const key = persistenceKey(source, backend, rLibrary);
    const stored = this.readStored(key);
    if (!stored.ok) {
      if (openingOwner && !openingOwner.readFailure) openingOwner.readFailure = stored.failure;
      return undefined;
    }
    const state = decodePersistedSession(loadableSessionValue(stored.value[key]));
    return state?.backend === backend && (backend !== "r" || (state.rLibrary ?? "base") === (rLibrary ?? "base"))
      ? state
      : undefined;
  }

  checkAbsent(source: SessionSource, backend: DataBackend, rLibrary?: RLibrary): SessionPersistenceAbsenceResult {
    const key = persistenceKey(source, backend, rLibrary);
    if (!this.workspaceState || !isPersistentSession(source, backend)) {
      return {
        kind: "unavailable",
        failure: this.recordFailure(key, "read", { code: "STORAGE_UNAVAILABLE" })
      };
    }
    const stored = this.readStored(key);
    if (!stored.ok) return { kind: "unavailable", failure: stored.failure };
    return { kind: Object.hasOwn(stored.value, key) ? "occupied" : "absent" };
  }

  async save(
    source: SessionSource,
    backend: DataBackend,
    getState: () => PersistedSessionState | undefined,
    rLibrary?: RLibrary
  ): Promise<SessionPersistenceCommitResult> {
    if (!this.workspaceState || !isPersistentSession(source, backend)) return { kind: "committed" };
    const key = persistenceKey(source, backend, rLibrary);
    let result: SessionPersistenceCommitResult = { kind: "committed" };
    await this.enqueue(key, async () => {
      const state = getState();
      if (!state) {
        result = { kind: "stale" };
        return;
      }
      if (state.backend !== backend) throw new Error("A presentation save cannot change its backend.");
      if (backend === "r" && (state.rLibrary ?? "base") !== (rLibrary ?? "base"))
        throw new Error("A presentation save cannot change its R library.");
      const serialized = serializePersistedSession(state);
      if (!serialized) return;
      const stored = this.readStored(key);
      if (!stored.ok) {
        result = unavailable(stored.failure, "unchanged");
        return;
      }
      const pending = pendingCurrentCommit(stored.value[key]);
      const activePending = pending && this.activeCurrentTokens.get(key) === pending.token;
      let value: unknown = serialized;
      if (activePending) {
        const previous = pending.hadPreviousState ? decodePersistedSession(pending.previousState) : undefined;
        // Presentation must neither publish the candidate nor invent a confirmed
        // state when this transaction has no valid previous recovery snapshot.
        if (
          !previous?.view ||
          previous.backend !== backend ||
          (backend === "r" && (previous.rLibrary ?? "base") !== (rLibrary ?? "base"))
        )
          return;
        value = {
          pendingCurrentCommit: {
            ...pending,
            previousState: {
              backend,
              ...(backend === "r" ? { rLibrary: previous.rLibrary ?? "base" } : {}),
              cleaning: previous.cleaning,
              view: { ...serialized.view, filterModel: previous.view.filterModel }
            }
          }
        };
      }
      const written = await this.writeStored(key, { ...stored.value, [key]: value }, "save");
      if (written.ok) {
        if (!activePending) this.confirmPersistence(key);
      } else result = unavailable(written.failure, "unchanged");
    });
    return result;
  }

  async stageCurrent(source: SessionSource, state: PersistedSessionState): Promise<SessionPersistenceStageResult> {
    const transaction: SessionPersistenceTransaction = { source, backend: state.backend };
    if (!this.workspaceState || !isPersistentSession(source, state.backend)) {
      return { kind: "staged", transaction };
    }
    const serialized = serializePersistedSession(state);
    if (!serialized) return { kind: "staged", transaction };

    const key = persistenceKey(source, state.backend, state.rLibrary);
    const token = `current-commit:${++this.commitOrdinal}`;
    let result: SessionPersistenceStageResult = {
      kind: "staged",
      transaction: { source, backend: state.backend, key, token }
    };
    await this.enqueue(key, async () => {
      const stored = this.readStored(key);
      if (!stored.ok) {
        result = { kind: "unavailable", failure: stored.failure, liveState: "unchanged" };
        return;
      }
      const previousState = loadableSessionValue(stored.value[key]);
      const hadPreviousState = previousState !== undefined;
      const pending = {
        pendingCurrentCommit: {
          token,
          candidate: serialized,
          hadPreviousState,
          ...(hadPreviousState ? { previousState } : {})
        }
      };
      const pendingWrite = await this.writeStored(key, { ...stored.value, [key]: pending }, "save");
      if (!pendingWrite.ok) {
        result = { kind: "unavailable", failure: pendingWrite.failure, liveState: "unchanged" };
      } else this.activeCurrentTokens.set(key, token);
    });
    return result;
  }

  async commitCurrent(
    source: SessionSource,
    getState: () => PersistedSessionState,
    isCurrent: () => boolean,
    commit: (state: PersistedSessionState) => void | (() => boolean | void)
  ): Promise<SessionPersistenceCommitResult> {
    if (!isCurrent()) return { kind: "stale" };
    const staged = await this.stageCurrent(source, getState());
    if (staged.kind === "unavailable") return staged;
    return this.commitStagedCurrent(staged.transaction, getState, isCurrent, commit);
  }

  async commitStagedCurrent(
    transaction: SessionPersistenceTransaction,
    getState: () => PersistedSessionState,
    isCurrent: () => boolean,
    commit: (state: PersistedSessionState) => void | (() => boolean | void)
  ): Promise<SessionPersistenceCommitResult> {
    if (!transaction.key || !transaction.token) {
      if (!isCurrent()) return { kind: "stale" };
      commit(getState());
      return { kind: "committed" };
    }
    const key = transaction.key;
    const token = transaction.token;
    let result: SessionPersistenceCommitResult = { kind: "stale" };
    await this.enqueue(key, async () => {
      try {
        if (!isCurrent()) {
          result = await this.restorePendingCommit(key, token);
          return;
        }
        const latest = this.readStored(key);
        if (!latest.ok) {
          result = unavailable(latest.failure, "unchanged");
          return;
        }
        const latestPending = pendingCurrentCommit(latest.value[key], token);
        if (!latestPending) return;
        if (!isCurrent()) {
          result = await this.restorePending(key, latest.value, latestPending);
          return;
        }
        const state = getState();
        if (
          transaction.backend !== state.backend ||
          persistenceKey(transaction.source, state.backend, state.rLibrary) !== key
        ) {
          throw new Error(
            "A persistence transaction cannot be committed for a different source, backend or R library."
          );
        }
        const serialized = serializePersistedSession(state);
        if (!serialized) {
          result = await this.restorePending(key, latest.value, latestPending);
          return;
        }
        let rollback: void | (() => boolean | void);
        try {
          rollback = commit(state);
        } catch (error) {
          const restored = await this.restorePending(key, latest.value, latestPending);
          if (restored.kind === "unavailable") {
            throw this.combinedFailure(error, restored.failure, "Publication and persistence rollback both failed.");
          }
          throw error;
        }
        const candidateWrite = await this.writeStored(key, { ...latest.value, [key]: serialized }, "save");
        if (!candidateWrite.ok) {
          const rolledBack = this.rollbackPublished(candidateWrite.failure, rollback);
          result = unavailable(candidateWrite.failure, rolledBack ? "unchanged" : "committed");
          return;
        }
        this.confirmPersistence(key);
        result = { kind: "committed" };
      } finally {
        this.releaseCurrentTransaction(key, token);
      }
    });
    return result;
  }

  async restoreStagedCurrent(transaction: SessionPersistenceTransaction): Promise<SessionPersistenceCommitResult> {
    if (!transaction.key || !transaction.token) return { kind: "stale" };
    const { key, token } = transaction;
    let result: SessionPersistenceCommitResult = { kind: "stale" };
    await this.enqueue(key, async () => {
      try {
        result = await this.restorePendingCommit(key, token);
      } finally {
        this.releaseCurrentTransaction(key, token);
      }
    });
    return result;
  }

  private releaseCurrentTransaction(key: string, token: string): void {
    if (this.activeCurrentTokens.get(key) === token) this.activeCurrentTokens.delete(key);
  }

  async commitRuntimeReplacement(
    source: SessionSource,
    state: PersistedSessionState,
    isCurrent: () => boolean,
    commit: () => () => boolean | void,
    options?: { readonly requireAbsent?: boolean }
  ): Promise<SessionPersistenceCommitResult> {
    if (!this.workspaceState || !isPersistentSession(source, state.backend)) {
      if (options?.requireAbsent) {
        return unavailable(
          this.recordFailure(persistenceKey(source, state.backend, state.rLibrary), "read", {
            code: "STORAGE_UNAVAILABLE"
          }),
          "unchanged"
        );
      }
      if (!isCurrent()) return { kind: "stale" };
      commit();
      return { kind: "committed" };
    }
    const serialized = serializePersistedSession(state);
    if (!serialized) return { kind: "stale" };

    const key = persistenceKey(source, state.backend, state.rLibrary);
    const token = `runtime-replacement:${++this.replacementOrdinal}`;
    let result: SessionPersistenceCommitResult = { kind: "stale" };
    await this.enqueue(key, async () => {
      if (!isCurrent()) return;
      const stored = this.readStored(key);
      if (!stored.ok) {
        result = unavailable(stored.failure, "unchanged");
        return;
      }
      if (options?.requireAbsent && Object.hasOwn(stored.value, key)) return;
      const previousState = options?.requireAbsent ? undefined : loadableSessionValue(stored.value[key]);
      const hadPreviousState = previousState !== undefined;
      const pending = {
        pendingRuntimeReplacement: {
          token,
          candidate: serialized,
          hadPreviousState,
          ...(hadPreviousState ? { previousState } : {})
        }
      };
      const pendingWrite = await this.writeStored(key, { ...stored.value, [key]: pending }, "runtime-replacement");
      if (!pendingWrite.ok) {
        result = unavailable(pendingWrite.failure, "unchanged");
        return;
      }
      if (!isCurrent()) {
        result = await this.restorePendingReplacement(key, token);
        return;
      }

      // Publishing is synchronous once the ignored-on-load candidate record is
      // durable. The returned rollback remains generation-bound by its owner.
      let rollback: () => boolean | void;
      try {
        rollback = commit();
      } catch (error) {
        const restored = await this.restorePendingReplacement(key, token);
        if (restored.kind === "unavailable") {
          throw this.combinedFailure(
            error,
            restored.failure,
            "Runtime publication and persistence rollback both failed."
          );
        }
        throw error;
      }
      const latest = this.readStored(key);
      if (!latest.ok) {
        const rolledBack = this.rollbackPublished(latest.failure, rollback);
        if (options?.requireAbsent && rolledBack) {
          const restored = await this.restorePendingReplacement(key, token);
          if (restored.kind === "unavailable") {
            result = restored;
            return;
          }
        }
        result = unavailable(latest.failure, rolledBack ? "unchanged" : "committed");
        return;
      }
      if (!isPendingReplacement(latest.value[key], token)) {
        this.rollbackPublished(undefined, rollback);
        return;
      }
      const candidateWrite = await this.writeStored(key, { ...latest.value, [key]: serialized }, "runtime-replacement");
      if (!candidateWrite.ok) {
        const rolledBack = this.rollbackPublished(candidateWrite.failure, rollback);
        if (options?.requireAbsent && rolledBack) {
          // This unpublished target began absent. Remove only our still-owned
          // pending record so a later retry can prove absence again.
          const restored = await this.restorePendingReplacement(key, token);
          if (restored.kind === "unavailable") {
            result = restored;
            return;
          }
        }
        // A pending record always decodes to the previously confirmed state,
        // matching the synchronously restored live runtime.
        result = unavailable(candidateWrite.failure, rolledBack ? "unchanged" : "committed");
        return;
      }
      this.confirmPersistence(key);
      result = { kind: "committed" };
    });
    return result;
  }

  private async restorePendingCommit(key: string, token: string): Promise<SessionPersistenceCommitResult> {
    const latest = this.readStored(key);
    if (!latest.ok) return unavailable(latest.failure, "unchanged");
    const pending = pendingCurrentCommit(latest.value[key], token);
    if (!pending) return { kind: "stale" };
    return this.restorePending(key, latest.value, pending);
  }

  private async restorePendingReplacement(key: string, token: string): Promise<SessionPersistenceCommitResult> {
    const latest = this.readStored(key);
    if (!latest.ok) return unavailable(latest.failure, "unchanged");
    const pending = pendingReplacement(latest.value[key], token);
    if (!pending) return { kind: "stale" };
    return this.restorePending(key, latest.value, pending);
  }

  private async restorePending(
    key: string,
    latest: Record<string, unknown>,
    pending: PendingPersistenceCommit
  ): Promise<SessionPersistenceCommitResult> {
    const restored = { ...latest };
    if (pending.hadPreviousState) restored[key] = pending.previousState;
    else delete restored[key];
    const rollback = await this.writeStored(key, restored, "rollback");
    return rollback.ok ? { kind: "stale" } : unavailable(rollback.failure, "unchanged");
  }

  private readStored(ownerKey: string): StorageResult<Record<string, unknown>> {
    try {
      const value = this.workspaceState?.get<unknown>(SESSION_STORAGE_KEY, undefined);
      if (value === undefined) return { ok: true, value: {} };
      if (!isPersistenceRoot(value)) {
        return {
          ok: false,
          failure: this.recordFailure(ownerKey, "read", { code: "INVALID_ROOT" })
        };
      }
      return { ok: true, value };
    } catch (error) {
      return { ok: false, failure: this.recordFailure(ownerKey, "read", error) };
    }
  }

  private async writeStored(
    ownerKey: string,
    value: Record<string, unknown>,
    kind: Exclude<SessionPersistenceFailureKind, "read">
  ): Promise<StorageResult<void>> {
    try {
      await this.workspaceState?.update(SESSION_STORAGE_KEY, value);
      return { ok: true, value: undefined };
    } catch (error) {
      return { ok: false, failure: this.recordFailure(ownerKey, kind, error) };
    }
  }

  private recordFailure(
    ownerKey: string,
    kind: SessionPersistenceFailureKind,
    error: unknown
  ): SessionPersistenceFailure {
    const previous = this.ownerStatuses.get(ownerKey);
    const firstInEpoch = previous === undefined;
    const shouldReport = firstInEpoch || !previous.reportedKinds.has(kind);
    const reportedKinds = new Set(previous?.reportedKinds);
    reportedKinds.add(kind);
    const status: OwnerPersistenceStatus = {
      degraded: true,
      epoch: previous?.epoch ?? 1,
      failureKind: kind,
      reportedKinds
    };
    this.ownerStatuses.set(ownerKey, status);
    const failure: SessionPersistenceFailure = {
      kind,
      cause: boundedFailureCause(error),
      epoch: status.epoch,
      firstInEpoch
    };
    this.failureCauses.set(failure, error);
    if (shouldReport) {
      try {
        this.onPersistenceFailure?.(failure);
      } catch {
        // Diagnostics must not change live-session or persistence queue behavior.
      }
    }
    return failure;
  }

  private rollbackPublished(
    primary: SessionPersistenceFailure | undefined,
    rollback: void | (() => boolean | void)
  ): boolean {
    if (!rollback) return false;
    try {
      return rollback() !== false;
    } catch (rollbackError) {
      if (!primary) throw rollbackError;
      throw this.combinedFailure(
        this.failureCauses.get(primary) ?? primary,
        rollbackError,
        "Persistence and live-state rollback both failed."
      );
    }
  }

  private combinedFailure(primary: unknown, rollback: unknown, message: string): AggregateError {
    return new AggregateError([this.failureCause(primary), this.failureCause(rollback)], message);
  }

  private failureCause(value: unknown): unknown {
    if (typeof value === "object" && value !== null) {
      return this.failureCauses.get(value as SessionPersistenceFailure) ?? value;
    }
    return value;
  }

  private confirmPersistence(ownerKey: string): void {
    this.ownerStatuses.delete(ownerKey);
  }

  private releaseOwnerKey(ownerKey: string): void {
    const remaining = (this.ownerRetentionCounts.get(ownerKey) ?? 1) - 1;
    if (remaining > 0) {
      this.ownerRetentionCounts.set(ownerKey, remaining);
      return;
    }
    this.ownerRetentionCounts.delete(ownerKey);
    this.ownerStatuses.delete(ownerKey);
  }

  private bindOpeningOwner(
    source: SessionSource,
    backend: DataBackend,
    rLibrary?: RLibrary
  ): OpeningPersistenceOwner | undefined {
    const owner = this.openingOwner.getStore();
    if (!owner?.active || owner.source !== source) return undefined;
    this.retainOwner(owner.ownerId, source, backend, rLibrary);
    return owner;
  }

  private async enqueue(ownerKey: string, task: () => Promise<void>): Promise<void> {
    // Memento stores the complete persistence root, so its read-modify-write
    // transition stays serialized. Lifecycle settlement is tracked separately
    // per key so unrelated owners never wait for this global storage sequence.
    const pending = this.storageTail.catch(() => undefined).then(task);
    this.storageTail = pending.catch(() => undefined);
    const keyTail = pending.then(
      () => undefined,
      () => undefined
    );
    this.keyTaskTails.set(ownerKey, keyTail);
    void keyTail.finally(() => {
      if (this.keyTaskTails.get(ownerKey) === keyTail) this.keyTaskTails.delete(ownerKey);
    });
    await pending;
  }
}

interface OpeningPersistenceOwner {
  readonly ownerId: string;
  readonly source: SessionSource;
  active: boolean;
  readFailure?: SessionPersistenceFailure;
}

interface OwnerPersistenceStatus extends SessionPersistenceStatus {
  readonly degraded: boolean;
  readonly epoch: number;
  readonly reportedKinds: ReadonlySet<SessionPersistenceFailureKind>;
}

type StorageResult<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly failure: SessionPersistenceFailure };

function unavailable(
  failure: SessionPersistenceFailure,
  liveState: "committed" | "unchanged"
): SessionPersistenceCommitResult {
  return { kind: "unavailable", failure, liveState };
}

function boundedFailureCause(error: unknown): SessionPersistenceFailureCause {
  let name = "Error";
  let code: string | undefined;
  try {
    name = safeFailureToken(error instanceof Error ? error.name : undefined, "Error", 64);
    code = isRecord(error) ? safeFailureToken(error.code, undefined, 32) : undefined;
  } catch {
    // A hostile error object must not escape the bounded generic receipt.
  }
  return { name, ...(code ? { code } : {}) };
}

function safeFailureToken(value: unknown, fallback: string, limit: number): string;
function safeFailureToken(value: unknown, fallback: undefined, limit: number): string | undefined;
function safeFailureToken(value: unknown, fallback: string | undefined, limit: number): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > limit || !/^[A-Za-z0-9_.-]+$/u.test(value)) {
    return fallback;
  }
  return value;
}

interface PendingPersistenceCommit {
  token: string;
  candidate: SerializedPersistedSessionState;
  hadPreviousState: boolean;
  previousState?: unknown;
}

function pendingCurrentCommit(value: unknown, token?: string): PendingPersistenceCommit | undefined {
  return pendingCommit(value, "pendingCurrentCommit", token);
}

function pendingReplacement(value: unknown, token?: string): PendingPersistenceCommit | undefined {
  return pendingCommit(value, "pendingRuntimeReplacement", token);
}

function pendingCommit(
  value: unknown,
  property: "pendingCurrentCommit" | "pendingRuntimeReplacement",
  token?: string
): PendingPersistenceCommit | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 1 || !isRecord(value[property])) {
    return undefined;
  }
  const pending = value[property];
  const allowed = new Set(["token", "candidate", "hadPreviousState", "previousState"]);
  if (
    Object.keys(pending).some((key) => !allowed.has(key)) ||
    typeof pending.token !== "string" ||
    pending.token.length === 0 ||
    (token !== undefined && pending.token !== token) ||
    typeof pending.hadPreviousState !== "boolean" ||
    !isRecord(pending.candidate) ||
    pending.hadPreviousState !== Object.prototype.hasOwnProperty.call(pending, "previousState")
  ) {
    return undefined;
  }
  return pending as unknown as PendingPersistenceCommit;
}

function isPendingReplacement(value: unknown, token: string): boolean {
  return pendingReplacement(value, token) !== undefined;
}

function loadableSessionValue(value: unknown): unknown {
  const pending = pendingCurrentCommit(value) ?? pendingReplacement(value);
  if (!pending) return value;
  return pending.hadPreviousState ? pending.previousState : undefined;
}

function isPersistenceRoot(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every((descriptor) => "value" in descriptor);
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
