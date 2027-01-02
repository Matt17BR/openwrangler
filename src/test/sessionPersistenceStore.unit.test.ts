import type { Memento } from "vscode";
import { describe, expect, it, vi } from "vitest";
import type { FilterModel, SessionMetadata, SessionSource, TransformStep } from "../shared/protocol";
import { emptyGridViewState } from "../shared/viewState";
import { persistedSessionState, persistenceKey, SESSION_STORAGE_KEY } from "../extension/sessionPersistence";
import { SessionPersistenceStore } from "../extension/sessionPersistenceStore";

const fileSource: SessionSource = {
  kind: "file",
  label: "orders.csv",
  path: "/workspace/orders.csv"
};

const emptyFilter: FilterModel = { filters: [], sort: [] };

const dropStep: TransformStep = {
  id: "step-1",
  kind: "dropColumns",
  params: { columns: [{ id: "c:0", name: "extra" }] }
};

function metadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    protocolVersion: 5,
    sessionId: "runtime-1",
    revision: 0,
    backend: "polars",
    mode: "editing",
    source: fileSource,
    capabilities: {
      editable: true,
      lazy: true,
      cancel: true,
      exportCsv: true,
      exportParquet: true,
      notebookInsert: false
    },
    shape: { rows: 10, columns: 2 },
    filteredShape: { rows: 10, columns: 2 },
    filterModel: emptyFilter,
    steps: [],
    schema: [
      { id: "c:0", name: "extra", position: 0, rawType: "Int64", type: "integer", nullable: false },
      { id: "c:1", name: "value", position: 1, rawType: "Float64", type: "float", nullable: true }
    ],
    ...overrides
  };
}

function memoryMemento(initial: Record<string, unknown> = {}) {
  let stored: Record<string, unknown> = { ...initial };
  const update = vi.fn(async (_key: string, value: unknown) => {
    stored = (value ?? {}) as Record<string, unknown>;
  });
  const memento = {
    keys: () => [SESSION_STORAGE_KEY],
    get: <T>(key: string, fallback?: T): T | undefined =>
      (key === SESSION_STORAGE_KEY ? stored : fallback) as T | undefined,
    update
  } as unknown as Memento;
  return { memento, update, read: () => stored };
}

describe("SessionPersistenceStore", () => {
  it("saves and reloads cleaning steps and viewing state across store instances", async () => {
    const { memento, update } = memoryMemento();
    const store = new SessionPersistenceStore(memento);
    const state = persistedSessionState(metadata({ steps: [dropStep] }), {
      ...emptyGridViewState(),
      columnWidths: new Map([["c:1", 220]]),
      viewport: { firstVisibleRow: 40, scrollLeft: 12 }
    });

    await store.save(fileSource, state);
    expect(update).toHaveBeenCalledOnce();
    expect(store.hasSavedState(fileSource, "polars")).toBe(true);

    const reloaded = new SessionPersistenceStore(memento).load(fileSource, "polars");
    expect(reloaded?.cleaning.steps).toEqual([dropStep]);
    expect(reloaded?.view?.columnWidths).toEqual(new Map([["c:1", 220]]));
    expect(reloaded?.view?.viewport).toEqual({ firstVisibleRow: 40, scrollLeft: 12 });
  });

  it("coalesces concurrent saves without clobbering unrelated keys and serves read-your-writes immediately", async () => {
    const { memento, update } = memoryMemento();
    const store = new SessionPersistenceStore(memento);
    const otherSource: SessionSource = { kind: "file", label: "sales.csv", path: "/workspace/sales.csv" };

    const first = store.save(fileSource, persistedSessionState(metadata(), emptyGridViewState()));
    const second = store.save(fileSource, persistedSessionState(metadata({ steps: [dropStep] }), emptyGridViewState()));
    const third = store.save(
      otherSource,
      persistedSessionState(metadata({ source: otherSource }), emptyGridViewState())
    );

    // Read-your-writes sees the latest queued state synchronously before flush finishes.
    expect(store.load(fileSource, "polars")?.cleaning.steps).toEqual([dropStep]);
    expect(store.hasSavedState(otherSource, "polars")).toBe(true);

    await Promise.all([first, second, third]);
    expect(update).toHaveBeenCalledOnce();

    const reloaded = new SessionPersistenceStore(memento);
    expect(reloaded.load(fileSource, "polars")?.cleaning.steps).toEqual([dropStep]);
    expect(reloaded.hasSavedState(otherSource, "polars")).toBe(true);
  });

  it("never persists remote URLs, notebook outputs, or live R frames", async () => {
    const { memento, update } = memoryMemento();
    const store = new SessionPersistenceStore(memento);
    const remote: SessionSource = {
      kind: "file",
      label: "remote.parquet",
      path: "https://example.test/private/data.parquet?token=secret",
      importOptions: { remoteFormat: "parquet" }
    };
    const notebookOutput: SessionSource = { kind: "notebookOutput", label: "Cell 1" };
    const liveR: SessionSource = { kind: "notebookVariable", label: "df", variableName: "df" };

    await store.save(remote, persistedSessionState(metadata({ source: remote }), emptyGridViewState()));
    await store.save(notebookOutput, persistedSessionState(metadata({ source: notebookOutput }), emptyGridViewState()));
    await store.save(
      liveR,
      persistedSessionState(metadata({ source: liveR, backend: "r", rLibrary: "dplyr" }), emptyGridViewState())
    );

    expect(update).not.toHaveBeenCalled();
    expect(store.hasSavedState(remote, "polars")).toBe(false);
    expect(store.load(remote, "polars")).toBeUndefined();
    expect(store.load(notebookOutput, "polars")).toBeUndefined();
    expect(store.load(liveR, "r", "dplyr")).toBeUndefined();
  });

  it("reports storage read and write failures once per kind without throwing", async () => {
    const failures: Array<{ kind: string; detail: string }> = [];
    const broken = {
      keys: () => [],
      get: () => {
        throw new Error("storage offline");
      },
      update: vi.fn(async () => {
        throw new Error("disk full");
      })
    } as unknown as Memento;

    const store = new SessionPersistenceStore(broken, (failure) => failures.push(failure));
    expect(store.load(fileSource, "polars")).toBeUndefined();
    expect(store.load(fileSource, "polars")).toBeUndefined();
    await store.save(fileSource, persistedSessionState(metadata(), emptyGridViewState()));
    await store.save(fileSource, persistedSessionState(metadata({ steps: [dropStep] }), emptyGridViewState()));

    expect(failures.map((f) => f.kind)).toEqual(["read", "save"]);
    expect(persistenceKey(fileSource, "polars")).toBeTruthy();
  });
});
