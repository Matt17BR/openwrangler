import { link, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type { Memento, NotebookDocument } from "vscode";
import type {
  FilterModel,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionMetadata,
  SessionSource,
  TransformStep
} from "../shared/protocol";
import {
  persistedSessionState,
  serializePersistedSession,
  persistenceKey,
  SESSION_STORAGE_KEY
} from "../extension/sessionPersistence";
import type { RecipePlan } from "../shared/recipes";
import {
  type OpenWranglerBridge,
  type BridgeRequestOptions,
  type FilePlanColumnMappingChooser,
  type FilePlanColumnMappingRequest,
  DetachedBridgeRequestError
} from "../extension/dataBridge";
import {
  appliedFor,
  deferred,
  metadataFor,
  openedFor,
  pageFor,
  previewFor
} from "./sessionReconfigurationTestFixtures";
import { SessionCoordinator } from "../extension/sessionCoordinator";
import { RKernelBridge } from "../extension/r/rKernelBridge";
import { RKernelDiagnosticError } from "../extension/r/rKernelTransport";
import { fakeRKernelTransport, rKernelFrameContract } from "./rKernelBridgeTestFixtures";
import { SessionPersistenceStore } from "../extension/sessionPersistenceStore";
import { isOpenWranglerRequest, isOpenWranglerResponse } from "../shared/protocolValidation";
import {
  inspectionStep,
  openedResponse,
  openRequest,
  pageResponseForMetadata,
  planUpdatedResponse,
  setOpenNotebookDocuments,
  setOpenTextDocuments,
  stepPreviewResponse
} from "./sessionCoordinatorTestFixtures";

describe("SessionCoordinator persistence diagnostics", () => {
  it.each(["committed", "draft", "reset", "viewing-readonly", "viewing-cancelled", "viewing-disposed"] as const)(
    "preserves saved cleaning across a %s opening failure",
    async (failure) => {
      const directory = await mkdtemp(join(tmpdir(), "openwrangler-saved-retry-"));
      const sourcePath = join(directory, "source.csv");
      await writeFile(sourcePath, "sales,units\n2,20\n1,10\n");
      const modeConflict = failure.startsWith("viewing-");
      const notebookSource = failure === "viewing-readonly";
      const notebook = { uri: vscode.Uri.file(sourcePath), isClosed: false } as NotebookDocument;
      const backend = failure === "viewing-readonly" ? "duckdb" : "polars";
      const source: SessionSource = notebookSource
        ? { kind: "notebookVariable", label: "frame", variableName: "frame", uri: notebook.uri.toString() }
        : { ...openRequest.source, path: sourcePath };
      const opening: OpenWranglerRequest = {
        ...openRequest,
        source,
        backend,
        mode: modeConflict && failure !== "viewing-readonly" ? ("viewing" as const) : ("editing" as const)
      };
      const initial = presentationOpenedResponse();
      initial.metadata.source = opening.source;
      initial.metadata.backend = backend;
      initial.metadata.capabilities.notebookInsert = notebookSource && backend !== "duckdb";
      const draft = {
        id: "saved-draft",
        kind: "roundNumber" as const,
        params: { column: { id: "c:sales", name: "sales" }, decimals: 1 }
      };
      const savedCleaning = {
        steps: [inspectionStep],
        ...(failure === "viewing-readonly" ? {} : { draftStep: draft })
      };
      const saved = serializePersistedSession(
        persistedSessionState(
          { ...initial.metadata, ...savedCleaning },
          { columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
        )
      );
      if (!saved) throw new Error("Expected valid saved cleaning.");
      const key = persistenceKey(opening.source, backend);
      let stored: Record<string, unknown> = { [key]: saved };
      const savedBytes = JSON.stringify(stored);
      const workspaceState = {
        get: vi.fn(() => stored),
        update: vi.fn(async (_key: string, value: Record<string, unknown>) => {
          stored = value;
        }),
        keys: () => [SESSION_STORAGE_KEY]
      } as unknown as Memento;
      let fail = true;
      let opens = 0;
      let metadata = initial.metadata;
      const cancellation = new vscode.CancellationTokenSource();
      const wireValid: boolean[] = [];
      const request = vi.fn(async (next: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        wireValid.push(isOpenWranglerRequest(JSON.parse(JSON.stringify(next))));
        let response: OpenWranglerResponse;
        if (next.kind === "openSession") {
          const mode = failure === "viewing-readonly" ? "viewing" : (next.mode ?? "editing");
          metadata = {
            ...initial.metadata,
            sessionId: `retry-${++opens}`,
            mode,
            capabilities: {
              ...initial.metadata.capabilities,
              editable: mode === "editing",
              exportCsv: mode === "editing",
              exportParquet: mode === "editing"
            }
          };
          response = { ...initial, metadata };
        } else if (next.kind === "previewStep") {
          if (metadata.mode === "viewing" || (fail && (failure !== "draft" || next.step.id === draft.id))) {
            response = {
              kind: "error",
              code: "engine_error",
              message: "Temporary replay failure.",
              recoverable: true,
              sessionId: next.sessionId
            };
          } else {
            metadata = { ...metadata, revision: metadata.revision + 1, draftStep: next.step };
            response = {
              ...stepPreviewResponse(metadata.revision, next.step, next.sessionId, `# ${next.step.id}`),
              metadata,
              page: { ...initial.page, limit: next.limit, rows: initial.page.rows.slice(0, next.limit) }
            };
          }
        } else if (next.kind === "applyDraft") {
          const { draftStep, ...confirmed } = metadata;
          if (!draftStep) throw new Error("Expected the restored draft.");
          metadata = {
            ...confirmed,
            revision: metadata.revision + 1,
            steps: [...metadata.steps, draftStep],
            latestStepInputSchema: metadata.schema
          };
          response = {
            ...planUpdatedResponse(metadata.revision, metadata.steps, next.sessionId),
            metadata,
            page: { ...initial.page, limit: next.limit, rows: initial.page.rows.slice(0, next.limit) }
          };
        } else if (next.kind === "getPage") {
          metadata = { ...metadata, filterModel: next.filterModel };
          response = pageResponseForMetadata(next, metadata);
        } else if (next.kind === "closeSession") {
          if (failure === "viewing-cancelled") cancellation.cancel();
          if (failure === "viewing-disposed") coordinator.dispose();
          response = { kind: "sessionClosed", sessionId: next.sessionId };
        } else throw new Error(`Unexpected retry request: ${next.kind}`);
        wireValid.push(isOpenWranglerResponse(response));
        return response;
      });
      const warning = vi
        .spyOn(vscode.window, "showWarningMessage")
        .mockImplementation(async (_message, _options, ...items) => (failure === "reset" ? items[0] : undefined));
      warning.mockClear();
      if (notebookSource) setOpenNotebookDocuments(notebook);
      const coordinator = new SessionCoordinator(workspaceState);
      const bridge = coordinator.createBridge({ request }, notebookSource ? notebook : undefined);
      const published = vi.fn();
      const subscription = coordinator.onDidChangeActiveSession(published);
      try {
        let reopened = await bridge.request(opening, { cancellation: cancellation.token });
        if (failure !== "reset") {
          expect(reopened).toMatchObject(
            failure === "viewing-cancelled"
              ? { kind: "cancelled" }
              : {
                  kind: "error",
                  code:
                    failure === "viewing-disposed"
                      ? "coordinator_disposed"
                      : modeConflict
                        ? "viewing_mode_unavailable"
                        : "saved_plan_restore_failed",
                  recoverable: failure !== "viewing-disposed"
                }
          );
          expect(coordinator.activeSession()).toBeUndefined();
          expect(published).not.toHaveBeenCalled();
          expect(request.mock.calls.map(([next]) => next.kind)).toEqual([
            "openSession",
            ...(modeConflict ? [] : ["previewStep", ...(failure === "draft" ? ["applyDraft", "previewStep"] : [])]),
            "closeSession"
          ]);
          expect(request.mock.calls.at(-1)?.[0]).toEqual({
            kind: "closeSession",
            sessionId: "retry-1",
            revision: metadata.revision
          });
          expect(stored[key]).toEqual(saved);
          expect(JSON.stringify(stored)).toBe(savedBytes);
          expect(workspaceState.update).not.toHaveBeenCalled();
          expect(wireValid.every(Boolean)).toBe(true);
          if (modeConflict) {
            expect(warning).not.toHaveBeenCalled();
            if (failure === "viewing-cancelled" || failure === "viewing-disposed") return;
            if (reopened.kind !== "error") throw new Error("Expected the saved-cleaning mode conflict.");
            expect(reopened.message).toContain("supports Viewing only");
            expect(reopened.message).not.toMatch(/StartMode|reopen.*Editing/u);
            return;
          }
          fail = false;
          reopened = await bridge.request({ ...opening, mode: "editing" });
        }
        if (reopened.kind !== "sessionOpened") throw new Error("Expected recovery or retry to open.");
        const expectedCleaning = failure === "reset" ? { steps: [] } : savedCleaning;
        expect(reopened.metadata).toMatchObject(expectedCleaning);
        expect(reopened.metadata.mode).toBe("editing");
        expect(reopened.metadata.draftStep).toEqual(failure === "reset" ? undefined : savedCleaning.draftStep);
        await bridge.updateViewState?.(reopened.metadata.sessionId, {
          columnWidths: new Map([["c:sales", 180]]),
          viewport: { firstVisibleRow: 0, scrollLeft: 0 }
        });
        await expect(
          bridge.request({
            kind: "getPage",
            sessionId: reopened.metadata.sessionId,
            revision: reopened.metadata.revision,
            viewRequestId: "retry-sort",
            offset: 0,
            limit: 2,
            columnOffset: 0,
            columnLimit: 2,
            filterModel: { filters: [], sort: [{ column: "sales", direction: "desc", nulls: "last" }] }
          })
        ).resolves.toMatchObject({ kind: "page" });
        expect(new SessionPersistenceStore(workspaceState).load(opening.source, backend)?.cleaning).toMatchObject(
          expectedCleaning
        );
        expect(wireValid.every(Boolean)).toBe(true);
        expect(opens).toBe(2);
        expect(warning).toHaveBeenCalledTimes(modeConflict ? 0 : 1);
      } finally {
        subscription.dispose();
        cancellation.dispose();
        warning.mockRestore();
        await coordinator.shutdown();
        if (notebookSource) setOpenNotebookDocuments();
        await rm(directory, { recursive: true, force: true });
      }
    }
  );

  it.each([
    ["file", "committed"],
    ["notebook", "draft"]
  ] as const)("reopens a Viewing %s open in Editing to restore saved %s cleaning", async (sourceKind, saved) => {
    const directory = await mkdtemp(join(tmpdir(), "openwrangler-saved-editing-"));
    const sourcePath = join(directory, "source.csv");
    await writeFile(sourcePath, "sales,units\n2,20\n1,10\n");
    const notebookSource = sourceKind === "notebook";
    const notebook = { uri: vscode.Uri.file(sourcePath), isClosed: false } as NotebookDocument;
    const source: SessionSource = notebookSource
      ? { kind: "notebookVariable", label: "frame", variableName: "frame", uri: notebook.uri.toString() }
      : { ...openRequest.source, path: sourcePath };
    const opening: OpenWranglerRequest = {
      ...openRequest,
      source,
      mode: "viewing",
      ...(notebookSource ? { requestedSessionId: "viewing-candidate" } : {})
    };
    const initial = presentationOpenedResponse();
    initial.metadata.source = source;
    initial.metadata.capabilities.notebookInsert = notebookSource;
    const draft = {
      id: "saved-draft",
      kind: "roundNumber" as const,
      params: { column: { id: "c:sales", name: "sales" }, decimals: 1 }
    };
    const savedCleaning = saved === "committed" ? { steps: [inspectionStep] } : { steps: [], draftStep: draft };
    const serialized = serializePersistedSession(
      persistedSessionState(
        { ...initial.metadata, ...savedCleaning },
        { columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
      )
    );
    if (!serialized) throw new Error("Expected valid saved cleaning.");
    let stored: Record<string, unknown> = { [persistenceKey(source, "polars")]: serialized };
    const workspaceState = {
      get: vi.fn(() => stored),
      update: vi.fn(async (_key: string, value: Record<string, unknown>) => {
        stored = value;
      }),
      keys: () => [SESSION_STORAGE_KEY]
    } as unknown as Memento;
    let opens = 0;
    let metadata = initial.metadata;
    const request = vi.fn(async (next: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (next.kind === "openSession") {
        const mode = next.mode ?? "editing";
        metadata = {
          ...initial.metadata,
          sessionId: next.requestedSessionId ?? `open-${++opens}`,
          mode,
          capabilities: { ...initial.metadata.capabilities, editable: mode === "editing" }
        };
        return { ...initial, metadata };
      }
      if (next.kind === "previewStep") {
        metadata = { ...metadata, revision: metadata.revision + 1, draftStep: next.step };
        return {
          ...stepPreviewResponse(metadata.revision, next.step, next.sessionId, `# ${next.step.id}`),
          metadata,
          page: { ...initial.page, limit: next.limit, rows: initial.page.rows.slice(0, next.limit) }
        };
      }
      if (next.kind === "applyDraft") {
        const { draftStep, ...confirmed } = metadata;
        if (!draftStep) throw new Error("Expected the restored draft.");
        metadata = {
          ...confirmed,
          revision: metadata.revision + 1,
          steps: [...metadata.steps, draftStep],
          latestStepInputSchema: metadata.schema
        };
        return {
          ...planUpdatedResponse(metadata.revision, metadata.steps, next.sessionId),
          metadata,
          page: { ...initial.page, limit: next.limit, rows: initial.page.rows.slice(0, next.limit) }
        };
      }
      if (next.kind === "getPage") {
        metadata = { ...metadata, filterModel: next.filterModel };
        return pageResponseForMetadata(next, metadata);
      }
      if (next.kind === "closeSession") return { kind: "sessionClosed", sessionId: next.sessionId };
      throw new Error(`Unexpected request: ${next.kind}`);
    });
    const warning = vi.spyOn(vscode.window, "showWarningMessage");
    warning.mockClear();
    if (notebookSource) setOpenNotebookDocuments(notebook);
    const coordinator = new SessionCoordinator(workspaceState);
    const bridge = coordinator.createBridge({ request }, notebookSource ? notebook : undefined);
    try {
      const opened = await bridge.request(opening);
      if (opened.kind !== "sessionOpened") throw new Error(`Expected an Editing session, got ${opened.kind}.`);
      expect(opened.metadata.mode).toBe("editing");
      expect(opened.metadata).toMatchObject(savedCleaning);
      expect(coordinator.activeSession()?.metadata.mode).toBe("editing");
      const calls = request.mock.calls.map(([next]) => next);
      expect(calls.map((next) => next.kind)).toEqual([
        "openSession",
        "closeSession",
        "openSession",
        ...(saved === "committed" ? ["previewStep", "applyDraft"] : ["previewStep"]),
        "getPage"
      ]);
      const [viewingOpen, viewingClose, editingOpen] = calls;
      if (viewingOpen?.kind !== "openSession" || editingOpen?.kind !== "openSession")
        throw new Error("Expected two opens.");
      expect(viewingOpen.mode).toBe("viewing");
      expect(viewingClose).toMatchObject({
        kind: "closeSession",
        sessionId: notebookSource ? "viewing-candidate" : "open-1"
      });
      expect(editingOpen.mode).toBe("editing");
      if (notebookSource) {
        expect(editingOpen.requestedSessionId).toEqual(expect.any(String));
        expect(editingOpen.requestedSessionId).not.toBe("viewing-candidate");
      } else {
        expect(editingOpen.requestedSessionId).toBeUndefined();
      }
      expect(new SessionPersistenceStore(workspaceState).load(source, "polars")?.cleaning).toMatchObject(savedCleaning);
      expect(warning).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
      await coordinator.shutdown();
      if (notebookSource) setOpenNotebookDocuments();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    "reset",
    "dismiss",
    "cancel",
    "newer-plan",
    "open-error",
    "source-mismatch",
    "detached",
    "factory-cancel",
    "source-replacement"
  ] as const)("uses a fresh native R file delegate for saved-plan %s", async (outcome) => {
    const directory = await mkdtemp(join(tmpdir(), "openwrangler-r-file-reset-"));
    const sourcePath = join(directory, "source.csv");
    await writeFile(sourcePath, "sales,units\n2,20\n1,10\n");
    const opening = { ...openRequest, backend: "r" as const, source: { ...openRequest.source, path: sourcePath } };
    const initial = presentationOpenedResponse();
    initial.metadata = { ...initial.metadata, backend: "r", rLibrary: "base", source: opening.source };
    const saved = {
      ...serializePersistedSession(
        persistedSessionState(
          { ...initial.metadata, backend: "polars", steps: [inspectionStep] },
          { columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
        )
      )!,
      backend: "r"
    };
    const key = persistenceKey(opening.source, "r");
    let stored: Record<string, unknown> = { [key]: saved };
    const workspaceState = {
      get: vi.fn(() => stored),
      update: vi.fn(async (_key: string, value: Record<string, unknown>) => {
        stored = value;
      }),
      keys: () => [SESSION_STORAGE_KEY]
    } as unknown as Memento;
    const coordinator = new SessionCoordinator(workspaceState);
    const cancellation = new vscode.CancellationTokenSource();
    let closed = false;
    const originalRequest = vi.fn(async (request: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (closed) throw new Error("The managed R transport is disposed.");
      if (request.kind === "openSession") return initial;
      if (request.kind === "previewStep")
        return {
          kind: "error",
          code: "engine_error",
          message: "Saved plan no longer applies.",
          recoverable: true,
          sessionId: request.sessionId
        };
      if (request.kind === "closeSession") {
        closed = true;
        return { kind: "sessionClosed", sessionId: request.sessionId };
      }
      throw new Error(`Unexpected original request: ${request.kind}`);
    });
    const settlement = deferred<void>();
    const disposeCandidate = vi.fn(async () => undefined);
    const candidateIdle = vi.fn();
    const candidateRequest = vi.fn(async (request: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (request.kind === "openSession") {
        expect(request.source).toEqual(opening.source);
        expect(request.backend).toBe("r");
        if (outcome === "open-error")
          return { kind: "error", code: "engine_error", message: "Open failed.", recoverable: true };
        if (outcome === "detached")
          throw new DetachedBridgeRequestError("Held R open.", "timeout", true, settlement.promise);
        if (outcome === "source-replacement") {
          await rename(sourcePath, join(directory, "original.csv"));
          await writeFile(sourcePath, "sales,units\n200,20\n1,10\n");
        }
        return {
          ...initial,
          metadata: {
            ...initial.metadata,
            sessionId: "fresh-r-runtime",
            ...(outcome === "source-mismatch"
              ? { source: { ...opening.source, path: join(directory, "other.csv") } }
              : {})
          }
        };
      }
      if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
      if (request.kind === "getPage")
        return pageResponseForMetadata(request, { ...initial.metadata, sessionId: request.sessionId });
      throw new Error(`Unexpected fresh request: ${request.kind}`);
    });
    const candidate = { request: candidateRequest, onIdle: candidateIdle };
    const createRuntimeRecoveryDelegate = vi.fn(async () => {
      if (outcome === "factory-cancel") cancellation.cancel();
      return { delegate: candidate, dispose: disposeCandidate };
    });
    const warningWindow: {
      showWarningMessage(
        message: string,
        options: vscode.MessageOptions,
        ...items: string[]
      ): Thenable<string | undefined>;
    } = vscode.window;
    const warning = vi
      .spyOn(warningWindow, "showWarningMessage")
      .mockImplementation(async (_message, _options, ...items) => {
        expect(closed).toBe(true);
        if (outcome === "cancel") cancellation.cancel();
        if (outcome === "newer-plan") stored = { [key]: { ...saved, cleaning: { steps: [] } } };
        return outcome === "dismiss" ? undefined : items[0];
      });
    const bridge = coordinator.createBridge({
      request: originalRequest,
      ...{ supportsVerifiedRuntimeRecoveryDelegate: true, createRuntimeRecoveryDelegate }
    });
    try {
      const result = await bridge.request(opening, { cancellation: cancellation.token });
      expect(originalRequest.mock.calls.map(([request]) => request.kind)).toEqual([
        "openSession",
        "previewStep",
        "closeSession"
      ]);
      expect(
        warning.mock.calls.filter(([, , ...items]) => items.includes("Open Original and Reset Plan"))
      ).toHaveLength(1);
      const neverCreated = ["dismiss", "cancel", "newer-plan"].includes(outcome);
      expect(createRuntimeRecoveryDelegate).toHaveBeenCalledTimes(neverCreated ? 0 : 1);
      if (outcome === "reset") {
        expect(result.kind).toBe("sessionOpened");
        if (result.kind !== "sessionOpened") throw new Error("Expected fresh original R file.");
        const current = coordinator["sessions"].get(result.metadata.sessionId)!;
        expect(current.delegate).toBe(candidate);
        expect(current.sourceSchema).toEqual(initial.metadata.schema);
        expect(current.sourceSchema).not.toBe(initial.metadata.schema);
        expect(result.metadata.steps).toEqual([]);
        expect(coordinator["persistence"].load(opening.source, "r")?.cleaning.steps).toEqual([]);
        await expect(
          bridge.request({
            kind: "getPage",
            sessionId: result.metadata.sessionId,
            revision: result.metadata.revision,
            viewRequestId: "after-reset",
            offset: 0,
            limit: 2,
            columnOffset: 0,
            columnLimit: 2,
            filterModel: result.metadata.filterModel
          })
        ).resolves.toMatchObject({ kind: "page" });
        expect(disposeCandidate).not.toHaveBeenCalled();
        expect(candidateIdle).not.toHaveBeenCalled();
      } else {
        expect(result.kind).toBe(outcome === "cancel" || outcome === "factory-cancel" ? "cancelled" : "error");
        expect(coordinator.activeSession()).toBeUndefined();
        expect(stored[key]).toEqual(outcome === "newer-plan" ? { ...saved, cleaning: { steps: [] } } : saved);
        expect(workspaceState.update).not.toHaveBeenCalled();
        if (outcome === "factory-cancel") expect(candidateRequest).not.toHaveBeenCalled();
        if (outcome === "detached") {
          expect(disposeCandidate).not.toHaveBeenCalled();
          settlement.resolve();
          await coordinator["runtimeCleanup"].waitForTracked();
        }
        expect(disposeCandidate).toHaveBeenCalledTimes(neverCreated ? 0 : 1);
      }
    } finally {
      settlement.resolve();
      warning.mockRestore();
      cancellation.dispose();
      await coordinator.shutdown();
      if (outcome === "reset") {
        expect(candidateRequest.mock.calls.filter(([request]) => request.kind === "closeSession")).toHaveLength(1);
        expect(candidateIdle).toHaveBeenCalledOnce();
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("warns once on storage failure while keeping live presentation and edits active", async () => {
    const runtimeOpened = presentationOpenedResponse();
    const filterModel: FilterModel = {
      filters: [],
      sort: [{ column: "units", direction: "desc", nulls: "last" }]
    };
    const update = vi.fn(async () => {
      throw new Error("disk full");
    });
    const workspaceState = {
      get: vi.fn(() => ({})),
      update,
      keys: () => [SESSION_STORAGE_KEY]
    } as unknown as Memento;
    const diagnostics: string[] = [];
    const warning = vi.spyOn(vscode.window, "showWarningMessage").mockResolvedValue(undefined);
    const coordinator = new SessionCoordinator(workspaceState, (message) => diagnostics.push(message));
    const bridge = coordinator.createBridge({
      request: async (request): Promise<OpenWranglerResponse> => {
        if (request.kind === "openSession") return runtimeOpened;
        if (request.kind === "getPage") {
          return pageResponseForMetadata(request, { ...runtimeOpened.metadata, filterModel });
        }
        if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
        throw new Error(`Unexpected request: ${request.kind}`);
      }
    });
    try {
      const opened = await bridge.request(openRequest);
      if (opened.kind !== "sessionOpened") throw new Error(JSON.stringify(opened));
      const paged = await bridge.request({
        kind: "getPage",
        sessionId: opened.metadata.sessionId,
        revision: opened.metadata.revision,
        viewRequestId: "sort-1",
        offset: 0,
        limit: openRequest.pageSize,
        columnOffset: 0,
        columnLimit: 2,
        filterModel
      });
      expect(paged).toMatchObject({ kind: "page", metadata: { filterModel } });
      await bridge.updateViewState?.(opened.metadata.sessionId, {
        columnWidths: new Map([["c:sales", 240]]),
        viewport: { firstVisibleRow: 0, scrollLeft: 12 }
      });
      await coordinator["persistence"].flush();

      expect(bridge.getViewState?.(opened.metadata.sessionId)?.columnWidths).toEqual(new Map([["c:sales", 240]]));
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toContain("workspace persistence save failed");
      expect(warning).toHaveBeenCalledOnce();
    } finally {
      warning.mockRestore();
      await coordinator.shutdown();
    }
  });
});

function rejectingDeferred<T>(): {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function presentationOpenedResponse(): ReturnType<typeof openedResponse> {
  const opened = openedResponse();
  return {
    ...opened,
    metadata: {
      ...opened.metadata,
      shape: { rows: 2, columns: 2 },
      filteredShape: { rows: 2, columns: 2 },
      schema: [
        { id: "c:sales", name: "sales", position: 0, rawType: "Int64", type: "integer", nullable: false },
        { id: "c:units", name: "units", position: 1, rawType: "Int64", type: "integer", nullable: false }
      ]
    },
    page: {
      offset: 0,
      limit: openRequest.pageSize,
      totalRows: 2,
      columnIds: ["c:sales", "c:units"],
      rows: [
        {
          id: "r:0",
          rowNumber: 0,
          values: [2, 20].map((value) => ({
            kind: "integer",
            raw: value,
            display: String(value),
            isNull: false,
            isNaN: false
          }))
        },
        {
          id: "r:1",
          rowNumber: 1,
          values: [1, 10].map((value) => ({
            kind: "integer",
            raw: value,
            display: String(value),
            isNull: false,
            isNaN: false
          }))
        }
      ]
    }
  };
}

describe("SessionCoordinator live R library switch", () => {
  it.each(["rInteractiveVariable", "documentVariable"] as const)(
    "switches a viewing %s to another library in place from its captured frame",
    async (kind) => {
      const coordinator = new SessionCoordinator();
      const document = {
        uri: vscode.Uri.parse("untitled:library-switch.R"),
        isClosed: false,
        version: 1
      } as vscode.TextDocument;
      const source: SessionSource = {
        kind,
        label: "df",
        variableName: "df",
        ...(kind === "documentVariable" ? { uri: document.uri.toString() } : {})
      };
      const contract = rKernelFrameContract();
      const transport = fakeRKernelTransport(contract);
      transport.open.mockImplementation(async (_name, page, options) => ({
        sessionId: options!.requestedSessionId!,
        library: options!.library!,
        exportFormats: ["csv"],
        page: {
          ...contract,
          page: {
            ...contract.page,
            offset: page.rowOffset,
            limit: page.rowLimit,
            columnOffset: page.columnOffset,
            columnLimit: page.columnLimit
          }
        }
      }));
      transport.getPage.mockImplementation(async (_id, page) => ({
        ...contract,
        page: {
          ...contract.page,
          offset: page.rowOffset,
          limit: page.rowLimit,
          columnOffset: page.columnOffset,
          columnLimit: page.columnLimit
        }
      }));
      if (kind === "documentVariable") setOpenTextDocuments(document);
      try {
        const delegate = new RKernelBridge({ subscriptions: [] } as unknown as vscode.ExtensionContext, transport);
        const bridge = coordinator.createBridge(
          delegate,
          kind === "documentVariable" ? { kind: "textDocument", document, version: document.version } : undefined
        );
        const opened = await bridge.request({
          ...openRequest,
          source,
          backend: "r",
          rLibrary: "base",
          mode: "viewing",
          pageSize: 100,
          columnLimit: 100
        });
        if (opened.kind !== "sessionOpened") throw new Error(JSON.stringify(opened));

        const switched = await bridge.switchLiveRLibrary!(opened.metadata.sessionId, opened.metadata.revision, "dplyr");

        expect(switched, switched.kind === "error" ? `${switched.code}: ${switched.message}` : undefined).toMatchObject(
          {
            kind: "sessionOpened",
            metadata: { sessionId: opened.metadata.sessionId, rLibrary: "dplyr", mode: "viewing" }
          }
        );
        const [original, replacement] = transport.open.mock.calls.map(([, , options]) => options);
        expect(replacement).toMatchObject({
          library: "dplyr",
          cloneFrom: { sessionId: original?.requestedSessionId, revision: 0 }
        });
        await vi.waitFor(() =>
          expect(transport.close).toHaveBeenCalledWith(original?.requestedSessionId, expect.anything())
        );
        expect(coordinator.diagnostics().sessionCount).toBe(1);
      } finally {
        await coordinator.shutdown();
        if (kind === "documentVariable") setOpenTextDocuments();
      }
    }
  );

  it.each([
    { plan: "current" as const, keepsWork: true },
    { plan: { steps: 0 }, keepsWork: false }
  ])("replays the chosen work ($plan) in the new library and retires the old runtime", async ({ plan, keepsWork }) => {
    const fixture = await liveRFixture();
    try {
      const before = fixture.snapshot().metadata;
      const switched = await fixture.bridge.switchLiveRLibrary!(before.sessionId, 0, "dplyr", { plan });

      expect(switched).toMatchObject({
        kind: "sessionOpened",
        metadata: {
          sessionId: before.sessionId,
          revision: 1,
          rLibrary: "dplyr",
          steps: keepsWork ? before.steps : []
        }
      });
      if (switched.kind !== "sessionOpened") throw new Error(JSON.stringify(switched));
      expect(switched.metadata.draftStep).toEqual(keepsWork ? before.draftStep : undefined);
      const [candidate, options] =
        fixture.request.mock.calls.find(
          ([request]) => request.kind === "openSession" && request.rLibrary === "dplyr"
        ) ?? [];
      expect(candidate).toMatchObject({
        source: fixture.source,
        cloneFrom: { sessionId: "original-runtime", revision: 0 }
      });
      expect(options).toMatchObject({ requiredKernelSessionId: "original-runtime" });
      await vi.waitFor(() => expect(fixture.closed()).toEqual(["original-runtime"]));
      expect(fixture.coordinator.diagnostics().sessionCount).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it("refuses an unchanged or stale library switch without opening a runtime", async () => {
    const fixture = await liveRFixture();
    try {
      const { sessionId } = fixture.original.metadata;
      await expect(fixture.bridge.switchLiveRLibrary!(sessionId, 0, "base")).resolves.toMatchObject({
        kind: "error",
        code: "import_options_unchanged"
      });
      await expect(fixture.bridge.switchLiveRLibrary!(sessionId, 1, "dplyr")).resolves.toMatchObject({
        kind: "error",
        code: "stale_request"
      });
      expect(fixture.request.mock.calls.filter(([request]) => request.kind === "openSession")).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  it("keeps the original runtime and closes only the candidate when replay fails", async () => {
    const fixture = await liveRFixture();
    try {
      fixture.driftOnPreview = true;
      const before = fixture.snapshot();
      await expect(
        fixture.bridge.switchLiveRLibrary!(fixture.original.metadata.sessionId, 0, "dplyr")
      ).resolves.toMatchObject({ kind: "error" });
      expect(fixture.snapshot()).toEqual(before);
      expect(fixture.closed()).toEqual([fixture.candidateId()]);
      expect(fixture.idle).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });

  it("keeps the original runtime and closes only the candidate when the switch is cancelled", async () => {
    const fixture = await liveRFixture();
    const entered = deferred<void>();
    const released = deferred<void>();
    const cancellation = new vscode.CancellationTokenSource();
    try {
      fixture.beforeCandidateOpen = async () => {
        entered.resolve();
        await released.promise;
      };
      const before = fixture.snapshot();
      const switching = fixture.bridge.switchLiveRLibrary!(fixture.original.metadata.sessionId, 0, "dplyr", {
        cancellation: cancellation.token
      });
      await entered.promise;
      cancellation.cancel();
      released.resolve();
      await expect(switching).resolves.toMatchObject({ kind: "cancelled" });
      expect(fixture.snapshot()).toEqual(before);
      expect(fixture.closed()).toEqual([fixture.candidateId()]);
    } finally {
      released.resolve();
      cancellation.dispose();
      await fixture.close();
    }
  });

  it("rejects a valid ordinary page from another R library without changing confirmed state", async () => {
    const fixture = await liveRFixture();
    try {
      const before = fixture.snapshot();
      fixture.driftOnPage = true;
      await expect(
        fixture.bridge.request({
          kind: "getPage",
          sessionId: fixture.original.metadata.sessionId,
          revision: 0,
          viewRequestId: "wrong-library",
          filterModel: fixture.original.metadata.filterModel,
          offset: 0,
          limit: 2,
          columnOffset: 0,
          columnLimit: 16
        })
      ).resolves.toMatchObject({
        kind: "error",
        code: "invalid_runtime_response",
        message: expect.stringContaining("confirmed R library")
      });
      expect(fixture.snapshot()).toEqual(before);
      expect(fixture.idle).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
});

async function liveRFixture() {
  const source: SessionSource = { kind: "rInteractiveVariable", label: "frame", variableName: "frame" };
  const controls = {
    stored: {} as Record<string, unknown>,
    beforeCandidateOpen: undefined as (() => Promise<void>) | undefined,
    driftOnPreview: false,
    driftOnPage: false
  };
  const coordinator = new SessionCoordinator({
    get: <T>() => controls.stored as T,
    update: async (_key, value) => {
      controls.stored = value;
    },
    keys: () => [SESSION_STORAGE_KEY]
  });
  const sessions = new Map<string, SessionMetadata>();
  let ordinal = 0;
  const idle = vi.fn();
  const request = vi.fn(
    async (request: OpenWranglerRequest, _options?: BridgeRequestOptions): Promise<OpenWranglerResponse> => {
      if (request.kind === "openSession") {
        const library = request.rLibrary ?? "base";
        if (library !== "base") await controls.beforeCandidateOpen?.();
        const id = request.requestedSessionId ?? (++ordinal === 1 ? "original-runtime" : `runtime-${ordinal}`);
        const metadata = metadataFor({ runtimeId: id, source: request.source, backend: "r" });
        metadata.rLibrary = library;
        metadata.mode = request.mode ?? "editing";
        metadata.capabilities.editable = metadata.mode === "editing";
        if (id === "original-runtime") {
          metadata.steps = [{ id: "custom", kind: "customCode", params: { code: "df" } }];
          metadata.latestStepInputSchema = metadata.schema;
          metadata.draftStep = {
            id: "draft",
            kind: "roundNumber",
            params: { column: { id: "c:value", name: "value" }, decimals: 1 }
          };
          metadata.canRedo = true;
        }
        sessions.set(id, metadata);
        return openedFor(request, structuredClone(metadata));
      }
      if (!("sessionId" in request)) throw new Error("Expected session request");
      const metadata = sessions.get(request.sessionId)!;
      if (request.kind === "closeSession") {
        sessions.delete(request.sessionId);
        return { kind: "sessionClosed", sessionId: request.sessionId };
      }
      if (request.kind === "getPage") {
        return pageFor(request, {
          ...structuredClone(metadata),
          ...(controls.driftOnPage ? { rLibrary: "collapse" as const } : {})
        });
      }
      if (request.kind === "previewStep") {
        metadata.revision++;
        metadata.draftStep = request.step;
        const response = previewFor(request, structuredClone(metadata), "# selected library");
        if (controls.driftOnPreview) response.metadata.rLibrary = "collapse";
        return response;
      }
      if (request.kind === "applyDraft") {
        metadata.revision++;
        metadata.steps.push(metadata.draftStep!);
        delete metadata.draftStep;
        metadata.latestStepInputSchema = metadata.schema;
        return appliedFor(request, structuredClone(metadata), "# selected library");
      }
      throw new Error(`Unexpected live R request: ${request.kind}`);
    }
  );
  const bridge = coordinator.createBridge({ request, onIdle: idle });
  const original = await bridge.request({ ...openRequest, source, backend: "r", rLibrary: "base", mode: "editing" });
  if (original.kind !== "sessionOpened") throw new Error(JSON.stringify(original));
  return Object.assign(controls, {
    source,
    coordinator,
    bridge,
    request,
    idle,
    original,
    snapshot() {
      const snapshot = coordinator.sessionSnapshot(original.metadata.sessionId)!;
      return {
        ...snapshot,
        metadata: structuredClone(snapshot.metadata),
        viewState: structuredClone(snapshot.viewState)
      };
    },
    candidateId() {
      const candidate = request.mock.calls
        .map(([sent]) => sent)
        .find((sent) => sent.kind === "openSession" && sent.rLibrary === "dplyr");
      return candidate?.kind === "openSession" ? candidate.requestedSessionId : undefined;
    },
    closed() {
      return request.mock.calls
        .map(([sent]) => sent)
        .filter((sent) => sent.kind === "closeSession")
        .map((sent) => sent.sessionId);
    },
    async close() {
      await coordinator.shutdown();
    }
  });
}

describe("SessionCoordinator file-plan reuse", () => {
  it.each(["ordinary", "detached"] as const)(
    "disposes only the abandoned R file target after %s close failure settles",
    async (failure) => {
      const fixture = await filePlanFixture(false, "r");
      const sample = rKernelFrameContract();
      const schema = ["value", "other"].map((name, position) => ({
        ...sample.schema[0],
        id: `r:c:${position}`,
        name,
        position
      }));
      const contract = {
        ...sample,
        schema,
        shape: { ...sample.shape, columns: 2 },
        page: {
          ...sample.page,
          limit: fixture.targetRequest.pageSize,
          columnLimit: fixture.targetRequest.columnLimit,
          columnIds: schema.map(({ id }) => id),
          rows: sample.page.rows.map((row) => ({ ...row, values: [row.values[0], row.values[0]] }))
        }
      };
      const transport = fakeRKernelTransport(contract);
      transport.open.mockImplementation(async (_variable, _page, options) => ({
        sessionId: options!.requestedSessionId!,
        page: contract,
        exportFormats: ["csv"],
        library: "base"
      }));
      transport.previewStep.mockRejectedValueOnce(
        new RKernelDiagnosticError({
          kind: "error",
          code: "runtime_error",
          message: "target replay failed",
          recoverable: true
        })
      );
      const close = rejectingDeferred<void>();
      const settlement = deferred<void>();
      transport.close.mockImplementationOnce(() =>
        failure === "detached"
          ? Promise.reject(new DetachedBridgeRequestError("target close detached", "timeout", true, settlement.promise))
          : close.promise
      );
      const diagnostics = vi.fn();
      const target = new RKernelBridge(
        {} as vscode.ExtensionContext,
        transport,
        undefined,
        diagnostics,
        undefined,
        {},
        undefined,
        fixture.targetRequest.source
      );
      try {
        const pending = fixture.capture(target).bridge.request(fixture.targetRequest);
        await vi.waitFor(() => expect(transport.close).toHaveBeenCalledTimes(1));
        expect(transport.previewStep).toHaveBeenCalledTimes(1);
        expect(transport.dispose).not.toHaveBeenCalled();
        expect(fixture.coordinator.diagnostics().sessionCount).toBe(1);
        if (failure === "detached") settlement.resolve();
        else close.reject(new Error("target close failed"));
        await expect(pending).resolves.toMatchObject({ kind: "error", code: "file_plan_replay_failed" });
        await vi.waitFor(() => expect(transport.dispose).toHaveBeenCalledTimes(1));
        expect(fixture.coordinator.activeSession()?.sessionId).toBe(fixture.originId);
        expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toEqual(fixture.originSnapshot);
        expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
        expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
        expect(await readFile(fixture.originPath, "utf8")).toBe("value,other\n1.2,10\n2.3,20\n");
        expect(await readFile(fixture.targetPath, "utf8")).toBe("value,other\n4.5,30\n6.7,40\n");
      } finally {
        close.resolve();
        settlement.resolve();
        await target.dispose();
        await fixture.close();
      }
    }
  );

  it.each(["compatible", "schema", "replay failure", "cancellation", "target replacement"] as const)(
    "reuses the exact active R file through a separate target delegate: %s",
    async (outcome) => {
      const fixture = await filePlanFixture(true, "r");
      const cancellation = new vscode.CancellationTokenSource();
      try {
        const captured = fixture.capture();
        if (outcome === "schema") fixture.targetSchemaMismatch = true;
        fixture.beforeTargetPreview = async () => {
          if (outcome === "cancellation") cancellation.cancel();
          if (outcome === "target replacement") fixture.targetRuntimeOwnerCurrent = false;
          if (outcome === "replay failure")
            return { kind: "error", code: "engine_error", message: "Cannot replay", recoverable: true };
          return undefined;
        };
        const result = await captured.bridge.request(fixture.targetRequest, { cancellation: cancellation.token });
        if (outcome === "compatible") {
          expect(result).toMatchObject({
            kind: "sessionOpened",
            metadata: { backend: "r", source: fixture.targetRequest.source }
          });
          expect(fixture.coordinator.activeSession()?.metadata.schema.map(({ id, name }) => [id, name])).toEqual([
            ["r:c:0", "other"],
            ["r:c:1", "amount"],
            ["c:step:total:0", "total"]
          ]);
          expect(fixture.coordinator.activeSession()?.metadata.steps[1]).toMatchObject({
            params: { leftColumn: { id: "r:c:1", name: "amount" }, rightColumn: { id: "r:c:0", name: "other" } }
          });
          expect(fixture.coordinator.activeSession()?.code).toBe("# target.csv");
        } else {
          expect(result.kind).toBe(outcome === "cancellation" ? "cancelled" : "error");
          expect(fixture.coordinator.activeSession()?.sessionId).toBe(fixture.originId);
          expect(fixture.targetRequests.filter(({ kind }) => kind === "closeSession")).toHaveLength(1);
          expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
        }
        expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toEqual(fixture.originSnapshot);
        expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
        expect(await readFile(fixture.originPath, "utf8")).toBe("value,other\n1.2,10\n2.3,20\n");
        expect(await readFile(fixture.targetPath, "utf8")).toBe("other,value\n30,4.5\n40,6.7\n");
      } finally {
        cancellation.dispose();
        await fixture.close();
      }
    }
  );

  it.each([false, true])(
    "shows a copied plan without saving it until kept, with reordered input %s",
    async (reordered) => {
      const fixture = await filePlanFixture(reordered);
      try {
        const selected = fixture.capture();
        const result = await selected.bridge.request(fixture.targetRequest);
        expect(fixture.targetRequests.map((request) => request.kind)).toEqual([
          "openSession",
          "previewStep",
          "applyDraft",
          "previewStep",
          "applyDraft",
          "previewStep",
          "applyDraft",
          "getPage"
        ]);
        const copiedSteps: TransformStep[] = [
          {
            id: "rename-value",
            kind: "renameColumn",
            params: { column: { id: `c:source:${reordered ? 1 : 0}`, name: "value" }, newName: "amount" }
          },
          {
            id: "total",
            kind: "formula",
            params: {
              leftColumn: { id: `c:source:${reordered ? 1 : 0}`, name: "amount" },
              rightColumn: { id: `c:source:${reordered ? 0 : 1}`, name: "other" },
              operator: "add",
              newColumn: "total"
            }
          },
          { id: "floor-total", kind: "floorNumber", params: { column: { id: "c:step:total:0", name: "total" } } }
        ];
        expect(
          fixture.targetRequests.filter((request) => request.kind === "previewStep").map((request) => request.step)
        ).toEqual(copiedSteps);
        if (result.kind !== "sessionOpened") throw new Error(JSON.stringify(result));
        const targetId = result.metadata.sessionId;
        expect(result.metadata.source).toEqual(fixture.targetRequest.source);
        expect(result.metadata.steps).toEqual(copiedSteps);
        expect(result.metadata.schema.map((column) => [column.id, column.name])).toEqual([
          ["c:source:0", reordered ? "other" : "amount"],
          ["c:source:1", reordered ? "amount" : "other"],
          ["c:step:total:0", "total"]
        ]);
        expect(fixture.coordinator["sessions"].get(targetId)?.sourceSchema?.map((column) => column.name)).toEqual(
          reordered ? ["other", "value"] : ["value", "other"]
        );
        expect(targetId).not.toBe(fixture.originId);
        expect(fixture.coordinator.activeSession()?.sessionId).toBe(targetId);
        expect(selected.bridge.getSessionPresentation?.(targetId)).toMatchObject({ copiedPlanPending: true });
        await selected.bridge.updateViewState?.(targetId, {
          columnWidths: new Map([["c:source:0", 180]]),
          viewport: { firstVisibleRow: 1, scrollLeft: 0 }
        });
        expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
        expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toEqual(fixture.originSnapshot);
        expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);

        await expect(selected.bridge.keepCopiedPlan!(targetId)).resolves.toBeUndefined();
        expect(fixture.stored[fixture.targetKey]).toMatchObject({
          cleaning: { steps: copiedSteps },
          view: { viewport: { firstVisibleRow: 1 } }
        });
        expect(selected.bridge.getSessionPresentation?.(targetId)).not.toHaveProperty("copiedPlanPending");
        await expect(selected.bridge.keepCopiedPlan!(targetId)).resolves.toBeUndefined();
        expect(fixture.coordinator.activeSession()?.code).toBe("# target.csv");
        await fixture.bridge.request({
          kind: "closeSession",
          sessionId: fixture.originId,
          revision: fixture.originSnapshot!.metadata.revision
        });
        await expect(
          selected.bridge.request({
            kind: "getPage",
            sessionId: targetId,
            revision: result.metadata.revision,
            offset: 0,
            limit: 10,
            columnOffset: 0,
            columnLimit: 16,
            viewRequestId: "independent-target",
            filterModel: { filters: [], sort: [] }
          })
        ).resolves.toMatchObject({ kind: "page" });
        expect(await readFile(fixture.originPath, "utf8")).toBe("value,other\n1.2,10\n2.3,20\n");
        expect(await readFile(fixture.targetPath, "utf8")).toBe(
          reordered ? "other,value\n30,4.5\n40,6.7\n" : "value,other\n4.5,30\n6.7,40\n"
        );
        expect(fixture.mappingRequests).toEqual([]);
      } finally {
        await fixture.close();
      }
    }
  );

  it("copies a plan onto a renamed column after the user matches it", async () => {
    const fixture = await filePlanFixture();
    try {
      fixture.targetColumnNames = ["other", "price"];
      fixture.chooseColumnMapping = async ({ unmatched, candidates }) => new Map([[unmatched[0].id, candidates[0].id]]);
      const selected = fixture.capture();
      const result = await selected.bridge.request(fixture.targetRequest);
      expect(fixture.mappingRequests).toEqual([
        {
          unmatched: [expect.objectContaining({ id: "c:source:0", name: "value" })],
          candidates: [expect.objectContaining({ id: "c:source:1", name: "price" })]
        }
      ]);
      if (result.kind !== "sessionOpened") throw new Error(JSON.stringify(result));
      const copiedSteps: TransformStep[] = [
        {
          id: "rename-value",
          kind: "renameColumn",
          params: { column: { id: "c:source:1", name: "price" }, newName: "amount" }
        },
        {
          id: "total",
          kind: "formula",
          params: {
            leftColumn: { id: "c:source:1", name: "amount" },
            rightColumn: { id: "c:source:0", name: "other" },
            operator: "add",
            newColumn: "total"
          }
        },
        fixture.steps[2]
      ];
      expect(result.metadata.steps).toEqual(copiedSteps);
      expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
      await expect(selected.bridge.keepCopiedPlan!(result.metadata.sessionId)).resolves.toBeUndefined();
      expect(fixture.stored[fixture.targetKey]).toMatchObject({ cleaning: { steps: copiedSteps } });
      expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toEqual(fixture.originSnapshot);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    "saved target",
    "hard-link alias",
    "retired origin",
    "runtime replacement",
    "changed import options"
  ] as const)("refuses %s before opening a target runtime", async (failure) => {
    const fixture = await filePlanFixture();
    try {
      const selected = fixture.capture();
      const request = structuredClone(fixture.targetRequest);
      if (failure === "saved target") fixture.stored[fixture.targetKey] = { unknownWork: true };
      if (failure === "runtime replacement") fixture.runtimeOwnerCurrent = false;
      if (failure === "hard-link alias") {
        const alias = join(fixture.directory, "alias.csv");
        await link(fixture.originPath, alias);
        request.source = { kind: "file", label: "alias.csv", path: alias, uri: vscode.Uri.file(alias).toString() };
      }
      if (failure === "retired origin")
        await fixture.bridge.request({
          kind: "closeSession",
          sessionId: fixture.originId,
          revision: fixture.originSnapshot!.metadata.revision
        });
      if (failure === "changed import options") request.source.importOptions = { delimiter: ";" };
      await expect(selected.bridge.request(request)).resolves.toMatchObject({ kind: "error" });
      expect(fixture.targetRequests).toEqual([]);
      if (failure === "saved target") expect(fixture.stored[fixture.targetKey]).toEqual({ unknownWork: true });
      else expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it.each([
    "schema",
    "ambiguous schema",
    "extra column",
    "declined mapping",
    "invalid mapping",
    "origin change during mapping",
    "incomplete plan",
    "page source drift",
    "unsupported operation",
    "target runtime unavailable",
    "target runtime replacement",
    "runtime refusal",
    "cancellation",
    "detached cancellation",
    "retired origin"
  ] as const)("abandons a private target on %s without replacing saved work", async (failure) => {
    const fixture = await filePlanFixture(failure === "schema");
    const cancellation = new vscode.CancellationTokenSource();
    const settlement = deferred<void>();
    try {
      const selected = fixture.capture();
      if (failure === "schema") fixture.targetSchemaMismatch = true;
      if (failure === "ambiguous schema") fixture.targetColumnNames = ["value", "value"];
      if (failure === "extra column") fixture.targetColumnNames = ["value", "other", "extra"];
      if (failure.includes("mapping")) fixture.targetColumnNames = ["value", "absent"];
      if (failure === "invalid mapping")
        fixture.chooseColumnMapping = async () => new Map([["c:source:1", "c:source:0"]]);
      if (failure === "origin change during mapping")
        fixture.chooseColumnMapping = async () => {
          fixture.runtimeOwnerCurrent = false;
          return new Map([["c:source:1", "c:source:1"]]);
        };
      if (failure === "incomplete plan") fixture.targetIncompletePlan = true;
      if (failure === "page source drift") fixture.targetPageSourceDrift = true;
      if (failure === "unsupported operation") fixture.targetUnsupported = true;
      if (failure === "target runtime unavailable") fixture.targetRuntimeOwnerCurrent = false;
      fixture.beforeTargetPreview = async () => {
        if (failure === "target runtime replacement") fixture.targetRuntimeOwnerCurrent = false;
        if (failure === "runtime refusal")
          return { kind: "error", code: "engine_error", message: "Cannot replay this value.", recoverable: true };
        if (failure === "cancellation") cancellation.cancel();
        if (failure === "detached cancellation")
          throw new DetachedBridgeRequestError("cancelled", "cancellation", true, settlement.promise);
        if (failure === "retired origin")
          await fixture.bridge.request({
            kind: "closeSession",
            sessionId: fixture.originId,
            revision: fixture.originSnapshot!.metadata.revision
          });
        return undefined;
      };
      const result = await selected.bridge.request(fixture.targetRequest, { cancellation: cancellation.token });
      expect(result.kind).toBe(failure === "cancellation" ? "cancelled" : "error");
      expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
      expect(fixture.coordinator.diagnostics().sessionCount).toBe(failure === "retired origin" ? 0 : 1);
      if (failure === "detached cancellation") {
        expect(fixture.targetRequests.some((request) => request.kind === "closeSession")).toBe(false);
        settlement.resolve();
        await vi.waitFor(() =>
          expect(fixture.targetRequests.filter((request) => request.kind === "closeSession")).toHaveLength(1)
        );
      } else expect(fixture.targetRequests.filter((request) => request.kind === "closeSession")).toHaveLength(1);
      expect(fixture.targetRequests.filter((request) => request.kind === "applyDraft")).toHaveLength(
        failure === "incomplete plan" || failure === "page source drift" ? 3 : 0
      );
      expect(fixture.mappingRequests.map(({ unmatched, candidates }) => [unmatched, candidates])).toEqual(
        failure.includes("mapping")
          ? [[[expect.objectContaining({ name: "other" })], [expect.objectContaining({ name: "absent" })]]]
          : []
      );
      const messages = new Map<typeof failure, [code: string, message?: string]>([
        [
          "schema",
          ["file_plan_replay_failed", "The selected file has no remaining column with the same type as “other”."]
        ],
        [
          "extra column",
          ["file_plan_replay_failed", "The selected file has 3 columns, but the plan's original input has 2."]
        ],
        ["declined mapping", ["file_plan_mapping_declined"]],
        ["invalid mapping", ["file_plan_replay_failed", "The chosen columns do not match the plan's original input."]],
        ["origin change during mapping", ["file_plan_changed"]]
      ]);
      const expected = messages.get(failure);
      if (expected)
        expect(result).toMatchObject({
          kind: "error",
          code: expected[0],
          recoverable: true,
          ...(expected[1] ? { message: expected[1] } : {})
        });
      if (failure === "target runtime replacement")
        expect(result).toMatchObject({
          kind: "error",
          code: "file_plan_target_runtime_changed",
          recoverable: true
        });
      if (failure === "runtime refusal") {
        fixture.beforeTargetPreview = undefined;
        await expect(selected.bridge.request(fixture.targetRequest)).resolves.toMatchObject({
          kind: "sessionOpened",
          metadata: { steps: fixture.steps }
        });
      }
    } finally {
      settlement.resolve();
      cancellation.dispose();
      await fixture.close();
    }
  });

  it("closes a copied plan when its target gains saved work during replay", async () => {
    const fixture = await filePlanFixture();
    try {
      const selected = fixture.capture();
      fixture.beforeTargetPreview = async () => {
        fixture.stored = { ...fixture.stored, [fixture.targetKey]: { unknownWork: true } };
        return undefined;
      };
      await expect(selected.bridge.request(fixture.targetRequest)).resolves.toMatchObject({
        kind: "error",
        code: "file_plan_target_changed",
        message: "The target's saved state changed before the plan could be shown. Choose another file."
      });
      expect(fixture.stored[fixture.targetKey]).toEqual({ unknownWork: true });
      expect(fixture.targetRequests.filter((request) => request.kind === "closeSession")).toHaveLength(1);
      expect(fixture.coordinator.activeSession()?.sessionId).toBe(fixture.originId);
      expect(fixture.coordinator.diagnostics().sessionCount).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it("refuses changes to a copied plan until it is kept", async () => {
    const fixture = await filePlanFixture();
    try {
      const selected = fixture.capture();
      const opened = await selected.bridge.request(fixture.targetRequest);
      if (opened.kind !== "sessionOpened") throw new Error(JSON.stringify(opened));
      const { sessionId, revision } = opened.metadata;
      const window = { offset: 0, limit: 10, columnOffset: 0, columnLimit: 16 };
      const refused = {
        kind: "error",
        code: "copied_plan_pending",
        recoverable: true,
        message: "Keep the copied plan before changing it. Nothing is saved for this file until you keep it."
      };
      const step: TransformStep = {
        id: "round-other",
        kind: "roundNumber",
        params: { column: { id: "c:source:1", name: "other" } }
      };
      const previews = () => fixture.targetRequests.filter((request) => request.kind === "previewStep").length;
      await expect(
        selected.bridge.request({ kind: "previewStep", sessionId, revision, step, ...window })
      ).resolves.toMatchObject(refused);
      await expect(
        selected.bridge.request({ kind: "undoStep", sessionId, revision, ...window })
      ).resolves.toMatchObject(refused);
      await expect(
        selected.bridge.rewriteCleaningPlan!(sessionId, revision, "rename-value", "deleteStep", window)
      ).resolves.toMatchObject(refused);
      await expect(
        selected.bridge.reconfigureFileSession!(sessionId, revision, {
          ...fixture.targetRequest.source,
          importOptions: { delimiter: ";" }
        })
      ).resolves.toMatchObject(refused);
      expect(fixture.bridge.captureActiveFilePlan!(async () => undefined)).toMatchObject({
        kind: "error",
        code: "file_plan_unavailable",
        message: "Keep the copied plan before using it on another file."
      });
      expect(previews()).toBe(3);
      expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);

      await expect(selected.bridge.keepCopiedPlan!(sessionId)).resolves.toBeUndefined();
      await expect(
        selected.bridge.request({ kind: "previewStep", sessionId, revision, step, ...window })
      ).resolves.toMatchObject({ kind: "stepPreview" });
      expect(previews()).toBe(4);
    } finally {
      await fixture.close();
    }
  });

  it("leaves a copied plan pending when the target gains saved work before it is kept", async () => {
    const fixture = await filePlanFixture();
    try {
      const selected = fixture.capture();
      const opened = await selected.bridge.request(fixture.targetRequest);
      if (opened.kind !== "sessionOpened") throw new Error(JSON.stringify(opened));
      const sessionId = opened.metadata.sessionId;
      fixture.stored = { ...fixture.stored, [fixture.targetKey]: { unknownWork: true } };

      await expect(selected.bridge.keepCopiedPlan!(sessionId)).resolves.toMatchObject({
        code: "file_plan_target_changed",
        message:
          "target.csv now has other saved Open Wrangler work, so the copied plan was not saved. Discard this copy to keep that work."
      });
      expect(fixture.stored[fixture.targetKey]).toEqual({ unknownWork: true });
      expect(selected.bridge.getSessionPresentation?.(sessionId)).toMatchObject({ copiedPlanPending: true });
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
    } finally {
      await fixture.close();
    }
  });

  it("saves nothing when a copied plan is closed before it is kept", async () => {
    const fixture = await filePlanFixture();
    try {
      const selected = fixture.capture();
      const opened = await selected.bridge.request(fixture.targetRequest);
      if (opened.kind !== "sessionOpened") throw new Error(JSON.stringify(opened));
      await expect(
        selected.bridge.request({
          kind: "closeSession",
          sessionId: opened.metadata.sessionId,
          revision: opened.metadata.revision
        })
      ).resolves.toMatchObject({ kind: "sessionClosed" });
      expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
      await expect(selected.bridge.keepCopiedPlan!(opened.metadata.sessionId)).resolves.toMatchObject({
        code: "unknown_session"
      });
    } finally {
      await fixture.close();
    }
  });

  it("captures the original source schema and confirmed steps for a recipe", async () => {
    const fixture = await filePlanFixture();
    try {
      const captured = fixture.bridge.captureActiveRecipe!();
      if ("kind" in captured) throw new Error(captured.message);
      expect(captured.backend).toBe("polars");
      expect(captured.sourceSchema.map(({ id, name }) => [id, name])).toEqual([
        ["c:source:0", "value"],
        ["c:source:1", "other"]
      ]);
      expect(captured.steps).toEqual(fixture.steps);
      expect(captured.rLibrary).toBeUndefined();
      expect(captured).not.toHaveProperty("importOptions");
      expect(captured).not.toHaveProperty("path");
    } finally {
      await fixture.close();
    }
  });

  it("explains unavailable recipe capture for missing steps, drafts, and Custom Code", async () => {
    const fixture = await filePlanFixture();
    try {
      const unavailable =
        "Open a file with confirmed built-in cleaning steps and no draft before saving a recipe. Custom Code, SQL queries, and notebook plans are not supported.";
      const target = await fixture.bridge.request(fixture.targetRequest);
      if (target.kind !== "sessionOpened") throw new Error(JSON.stringify(target));
      expect(fixture.bridge.captureActiveRecipe!()).toMatchObject({
        kind: "error",
        code: "recipe_unavailable",
        message: unavailable
      });
      const window = {
        offset: 0,
        limit: target.page.limit,
        columnOffset: 0,
        columnLimit: fixture.targetRequest.columnLimit
      };
      const draft = { id: "drop", kind: "dropMissingRows" as const, params: {} };
      const preview = await fixture.bridge.request({
        kind: "previewStep",
        sessionId: target.metadata.sessionId,
        revision: target.metadata.revision,
        step: draft,
        ...window
      });
      if (preview.kind !== "stepPreview") throw new Error(JSON.stringify(preview));
      expect(fixture.bridge.captureActiveRecipe!()).toMatchObject({
        kind: "error",
        code: "recipe_unavailable",
        message: unavailable
      });
      const applied = await fixture.bridge.request({
        kind: "applyDraft",
        sessionId: preview.metadata.sessionId,
        revision: preview.metadata.revision,
        ...window
      });
      if (applied.kind !== "planUpdated") throw new Error(JSON.stringify(applied));
      expect(fixture.bridge.captureActiveRecipe!()).toMatchObject({ backend: "polars", steps: [draft] });

      const customDraft = { id: "custom", kind: "customCode" as const, params: { code: "df = df" } };
      const customPreview = await fixture.bridge.request({
        kind: "previewStep",
        sessionId: applied.metadata.sessionId,
        revision: applied.metadata.revision,
        step: customDraft,
        ...window
      });
      if (customPreview.kind !== "stepPreview") throw new Error(JSON.stringify(customPreview));
      const customApplied = await fixture.bridge.request({
        kind: "applyDraft",
        sessionId: customPreview.metadata.sessionId,
        revision: customPreview.metadata.revision,
        ...window
      });
      if (customApplied.kind !== "planUpdated") throw new Error(JSON.stringify(customApplied));
      expect(fixture.bridge.captureActiveRecipe!()).toMatchObject({
        kind: "error",
        code: "recipe_unavailable",
        message: unavailable
      });
    } finally {
      await fixture.close();
    }
  });

  it("rejects recipe capture while a copied plan is pending or the workspace is untrusted", async () => {
    const fixture = await filePlanFixture();
    const trust = Object.getOwnPropertyDescriptor(vscode.workspace, "isTrusted");
    try {
      const selected = fixture.capture();
      const opened = await selected.bridge.request(fixture.targetRequest);
      if (opened.kind !== "sessionOpened") throw new Error(JSON.stringify(opened));
      expect(fixture.bridge.captureActiveRecipe!()).toMatchObject({
        kind: "error",
        code: "recipe_unavailable",
        message: "Keep the copied plan before saving it as a recipe."
      });
      await selected.bridge.request({
        kind: "closeSession",
        sessionId: opened.metadata.sessionId,
        revision: opened.metadata.revision
      });
      fixture.coordinator.setActive(fixture.originId);
      Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: false });
      expect(fixture.bridge.captureActiveRecipe!()).toMatchObject({
        kind: "error",
        code: "workspace_untrusted",
        message: "Trust this workspace before saving a cleaning plan as a recipe."
      });
    } finally {
      if (trust) Object.defineProperty(vscode.workspace, "isTrusted", trust);
      else Reflect.deleteProperty(vscode.workspace, "isTrusted");
      await fixture.close();
    }
  });

  it("applies a saved recipe to a new file after the original session closes", async () => {
    const fixture = await filePlanFixture();
    try {
      const captured = fixture.bridge.captureActiveRecipe!();
      if ("kind" in captured) throw new Error(captured.message);
      await expect(
        fixture.bridge.request({
          kind: "closeSession",
          sessionId: fixture.originId,
          revision: fixture.originSnapshot.metadata.revision
        })
      ).resolves.toMatchObject({ kind: "sessionClosed" });
      expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toBeUndefined();
      const mappingRequests: FilePlanColumnMappingRequest[] = [];
      const selected = fixture.bridge.createRecipePlan!(captured, fixture.targetRequest.source, async (request) => {
        mappingRequests.push(structuredClone(request));
        return undefined;
      });
      if ("kind" in selected) throw new Error(selected.message);
      const targetBridge = selected.createBridge();
      const result = await targetBridge.request(fixture.targetRequest);
      expect(result).toMatchObject({
        kind: "sessionOpened",
        metadata: { backend: "polars", steps: fixture.steps, source: fixture.targetRequest.source }
      });
      if (result.kind !== "sessionOpened") throw new Error(JSON.stringify(result));
      expect(mappingRequests).toEqual([]);
      expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(false);
      await expect(targetBridge.keepCopiedPlan!(result.metadata.sessionId)).resolves.toBeUndefined();
      expect(Object.hasOwn(fixture.stored, fixture.targetKey)).toBe(true);
      expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toBeUndefined();
    } finally {
      await fixture.close();
    }
  });

  it("uses the copy-plan column mapping flow when applying a recipe to a file with renamed columns", async () => {
    const fixture = await filePlanFixture();
    try {
      fixture.targetColumnNames = ["amount", "other"];
      const captured = fixture.bridge.captureActiveRecipe!();
      if ("kind" in captured) throw new Error(captured.message);
      const mappingRequests: FilePlanColumnMappingRequest[] = [];
      const selected = fixture.bridge.createRecipePlan!(captured, fixture.targetRequest.source, async (request) => {
        mappingRequests.push(structuredClone(request));
        return new Map(request.unmatched.map((original, index) => [original.id, request.candidates[index]!.id]));
      });
      if ("kind" in selected) throw new Error(selected.message);
      const result = await selected.createBridge().request(fixture.targetRequest);
      if (result.kind !== "sessionOpened") throw new Error(JSON.stringify(result));
      expect(mappingRequests).toHaveLength(1);
      expect(mappingRequests[0]!.unmatched.map(({ name }) => name)).toEqual(["value"]);
      expect(mappingRequests[0]!.candidates.map(({ name }) => name)).toEqual(["amount"]);
      expect(result.metadata.steps[1]).toMatchObject({
        kind: "formula",
        params: {
          leftColumn: { id: "c:source:0", name: "amount" },
          rightColumn: { id: "c:source:1", name: "other" }
        }
      });
    } finally {
      await fixture.close();
    }
  });

  it("rejects invalid recipe targets, invalid plans, and untrusted applies before opening a panel", async () => {
    const fixture = await filePlanFixture();
    const trust = Object.getOwnPropertyDescriptor(vscode.workspace, "isTrusted");
    try {
      const captured = fixture.bridge.captureActiveRecipe!();
      if ("kind" in captured) throw new Error(captured.message);
      const chooser = async () => undefined;
      expect(
        fixture.bridge.createRecipePlan!(
          captured,
          { kind: "notebookVariable", label: "frame", variableName: "frame" },
          chooser
        )
      ).toMatchObject({ kind: "error", code: "invalid_recipe_target" });
      expect(
        fixture.bridge.createRecipePlan!(
          {
            ...captured,
            steps: [{ id: "bad", kind: "lowerText", params: { column: { id: "c:missing", name: "value" } } }]
          },
          fixture.targetRequest.source,
          chooser
        )
      ).toMatchObject({ kind: "error", code: "invalid_recipe" });
      Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: false });
      expect(fixture.bridge.createRecipePlan!(captured, fixture.targetRequest.source, chooser)).toMatchObject({
        kind: "error",
        code: "workspace_untrusted"
      });
    } finally {
      if (trust) Object.defineProperty(vscode.workspace, "isTrusted", trust);
      else Reflect.deleteProperty(vscode.workspace, "isTrusted");
      await fixture.close();
    }
  });

  it("previews an active-file recipe without saving and overwrites its saved plan only when kept", async () => {
    const fixture = await filePlanFixture();
    try {
      const recipe = activeRenameRecipePlan();
      expect(fixture.steps).not.toEqual(recipe.steps);
      const response = await fixture.bridge.applyRecipeToFileSession!(
        fixture.originId,
        fixture.originSnapshot.metadata.revision,
        recipe,
        { backend: "polars", chooseColumnMapping: async () => undefined }
      );
      expect(response.kind).toBe("sessionOpened");
      if (response.kind !== "sessionOpened") throw new Error(JSON.stringify(response));
      expect(response.metadata).toMatchObject({
        sessionId: fixture.originId,
        revision: fixture.originSnapshot.metadata.revision + 1,
        backend: "polars",
        steps: recipe.steps
      });
      expect(fixture.coordinator.activeSession()?.metadata).toMatchObject({
        sessionId: fixture.originId,
        backend: "polars",
        steps: recipe.steps
      });
      expect(fixture.bridge.getSessionPresentation?.(fixture.originId)).toMatchObject({
        copiedPlanPending: true
      });
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);

      await expect(fixture.bridge.keepCopiedPlan!(fixture.originId)).resolves.toBeUndefined();
      expect(fixture.stored[fixture.originKey]).toMatchObject({
        backend: "polars",
        cleaning: { steps: recipe.steps }
      });
      expect(fixture.stored[fixture.originKey]).not.toEqual(fixture.savedOrigin);
      expect(fixture.bridge.getSessionPresentation?.(fixture.originId)).not.toHaveProperty("copiedPlanPending");
      expect(fixture.coordinator.activeSession()?.code).toBe("# origin.csv");
    } finally {
      await fixture.close();
    }
  });

  it("applies an active-file recipe on the configured Python engine and saves it there", async () => {
    const fixture = await filePlanFixture();
    try {
      const recipe = activeRenameRecipePlan();
      const response = await fixture.bridge.applyRecipeToFileSession!(
        fixture.originId,
        fixture.originSnapshot.metadata.revision,
        recipe,
        { backend: "duckdb", chooseColumnMapping: async () => undefined }
      );
      expect(response).toMatchObject({
        kind: "sessionOpened",
        metadata: {
          sessionId: fixture.originId,
          revision: fixture.originSnapshot.metadata.revision + 1,
          backend: "duckdb",
          steps: recipe.steps
        }
      });
      expect(fixture.bridge.getSessionPresentation?.(fixture.originId)).toMatchObject({
        copiedPlanPending: true
      });
      const duckdbKey = persistenceKey(fixture.originSnapshot.metadata.source, "duckdb");
      expect(Object.hasOwn(fixture.stored, duckdbKey)).toBe(false);
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);

      await expect(fixture.bridge.keepCopiedPlan!(fixture.originId)).resolves.toBeUndefined();
      expect(fixture.stored[duckdbKey]).toMatchObject({
        backend: "duckdb",
        cleaning: { steps: recipe.steps }
      });
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
      expect(fixture.coordinator.activeSession()?.metadata.backend).toBe("duckdb");
    } finally {
      await fixture.close();
    }
  });

  it("enforces trust and cross-engine compatibility for active-file recipes", async () => {
    const fixture = await filePlanFixture();
    const trust = Object.getOwnPropertyDescriptor(vscode.workspace, "isTrusted");
    try {
      const recipe = activeRenameRecipePlan();
      Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: false });
      await expect(
        fixture.bridge.applyRecipeToFileSession!(fixture.originId, fixture.originSnapshot.metadata.revision, recipe, {
          backend: "polars",
          chooseColumnMapping: async () => undefined
        })
      ).resolves.toMatchObject({ kind: "error", code: "workspace_untrusted" });
      expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toEqual(fixture.originSnapshot);
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
      expect(fixture.bridge.getSessionPresentation?.(fixture.originId)).not.toHaveProperty("copiedPlanPending");

      Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value: true });
      const explodeRecipe: RecipePlan = {
        ...recipe,
        steps: [
          {
            id: "explode",
            kind: "explodeList",
            params: { column: { id: "c:source:0", name: "value" } }
          }
        ]
      };
      await expect(
        fixture.bridge.applyRecipeToFileSession!(
          fixture.originId,
          fixture.originSnapshot.metadata.revision,
          explodeRecipe,
          { backend: "pandas", chooseColumnMapping: async () => undefined }
        )
      ).resolves.toMatchObject({ kind: "error", code: "recipe_incompatible" });
      expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toEqual(fixture.originSnapshot);
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);
    } finally {
      if (trust) Object.defineProperty(vscode.workspace, "isTrusted", trust);
      else Reflect.deleteProperty(vscode.workspace, "isTrusted");
      await fixture.close();
    }
  });

  it("asks for column matches when an active-file recipe targets renamed columns", async () => {
    const fixture = await filePlanFixture();
    try {
      const recipe: RecipePlan = {
        backend: "polars",
        sourceSchema: [
          { id: "c:recipe:0", name: "amount", position: 0, type: "float", rawType: "Float64", nullable: false },
          { id: "c:recipe:1", name: "other", position: 1, type: "float", rawType: "Float64", nullable: false }
        ],
        steps: [
          {
            id: "rename-amount",
            kind: "renameColumn",
            params: { column: { id: "c:recipe:0", name: "amount" }, newName: "total" }
          }
        ]
      };
      const requests: FilePlanColumnMappingRequest[] = [];
      const declined = await fixture.bridge.applyRecipeToFileSession!(
        fixture.originId,
        fixture.originSnapshot.metadata.revision,
        recipe,
        {
          backend: "polars",
          chooseColumnMapping: async (request) => {
            requests.push(structuredClone(request));
            return undefined;
          }
        }
      );
      expect(declined).toMatchObject({ kind: "error", code: "file_plan_mapping_declined" });
      expect(requests).toEqual([
        {
          unmatched: [expect.objectContaining({ id: "c:recipe:0", name: "amount" })],
          candidates: [expect.objectContaining({ id: "c:source:0", name: "value" })]
        }
      ]);
      expect(fixture.coordinator.sessionSnapshot(fixture.originId)).toEqual(fixture.originSnapshot);
      expect(fixture.stored[fixture.originKey]).toEqual(fixture.savedOrigin);

      const applied = await fixture.bridge.applyRecipeToFileSession!(
        fixture.originId,
        fixture.originSnapshot.metadata.revision,
        recipe,
        {
          backend: "polars",
          chooseColumnMapping: async ({ unmatched, candidates }) => new Map([[unmatched[0]!.id, candidates[0]!.id]])
        }
      );
      expect(applied.kind).toBe("sessionOpened");
      if (applied.kind !== "sessionOpened") throw new Error(JSON.stringify(applied));
      expect(applied.metadata.steps).toEqual([
        {
          id: "rename-amount",
          kind: "renameColumn",
          params: { column: { id: "c:source:0", name: "value" }, newName: "total" }
        }
      ]);
      expect(fixture.coordinator.activeSession()?.code).toBe("# origin.csv");
    } finally {
      await fixture.close();
    }
  });

  it("selects compatible recipe engine targets in createRecipePlan and rejects incompatible ones", async () => {
    const fixture = await filePlanFixture();
    try {
      const recipe = activeRenameRecipePlan();
      const chooser = async () => undefined;
      expect(
        fixture.bridge.createRecipePlan!(recipe, fixture.targetRequest.source, chooser, { backend: "duckdb" })
      ).toMatchObject({ backend: "duckdb" });
      expect(
        fixture.bridge.createRecipePlan!(recipe, fixture.targetRequest.source, chooser, { backend: "pandas" })
      ).toMatchObject({ backend: "pandas" });
      expect(
        fixture.bridge.createRecipePlan!(recipe, fixture.targetRequest.source, chooser, {
          backend: "r",
          rLibrary: "base"
        })
      ).toMatchObject({ kind: "error", code: "recipe_incompatible" });

      const rRecipe: RecipePlan = {
        backend: "r",
        rLibrary: "dplyr",
        sourceSchema: [
          { id: "r:c:0", name: "value", position: 0, type: "float", rawType: "double", nullable: false },
          { id: "r:c:1", name: "other", position: 1, type: "float", rawType: "double", nullable: false }
        ],
        steps: [
          {
            id: "rename-value",
            kind: "renameColumn",
            params: { column: { id: "r:c:0", name: "value" }, newName: "amount" }
          }
        ]
      };
      expect(
        fixture.bridge.createRecipePlan!(rRecipe, fixture.targetRequest.source, chooser, {
          backend: "r",
          rLibrary: "base"
        })
      ).toMatchObject({ kind: "error", code: "recipe_incompatible" });
      expect(
        fixture.bridge.createRecipePlan!(rRecipe, fixture.targetRequest.source, chooser, {
          backend: "r",
          rLibrary: "dplyr"
        })
      ).toMatchObject({ backend: "r", rLibrary: "dplyr" });
    } finally {
      await fixture.close();
    }
  });
});

function activeRenameRecipePlan(): RecipePlan {
  return {
    backend: "polars",
    sourceSchema: [
      { id: "c:source:0", name: "value", position: 0, type: "float", rawType: "Float64", nullable: false },
      { id: "c:source:1", name: "other", position: 1, type: "float", rawType: "Float64", nullable: false }
    ],
    steps: [
      {
        id: "rename-value",
        kind: "renameColumn",
        params: { column: { id: "c:source:0", name: "value" }, newName: "amount" }
      }
    ]
  };
}

async function filePlanFixture(reordered = false, backend: "polars" | "r" = "polars") {
  const columnId = (position: number): string => `${backend === "r" ? "r:c" : "c:source"}:${position}`;
  const directory = await mkdtemp(join(tmpdir(), "openwrangler-file-plan-"));
  const originPath = join(directory, "origin.csv");
  const targetPath = join(directory, "target.csv");
  await writeFile(originPath, "value,other\n1.2,10\n2.3,20\n");
  await writeFile(targetPath, reordered ? "other,value\n30,4.5\n40,6.7\n" : "value,other\n4.5,30\n6.7,40\n");
  const source = (path: string, label: string): SessionSource => ({
    kind: "file",
    label,
    path,
    uri: vscode.Uri.file(path).toString()
  });
  const originSource = source(originPath, "origin.csv");
  const targetSource = source(targetPath, "target.csv");
  const steps: TransformStep[] = [
    {
      id: "rename-value",
      kind: "renameColumn",
      params: { column: { id: columnId(0), name: "value" }, newName: "amount" }
    },
    {
      id: "total",
      kind: "formula",
      params: {
        leftColumn: { id: columnId(0), name: "amount" },
        rightColumn: { id: columnId(1), name: "other" },
        operator: "add",
        newColumn: "total"
      }
    },
    { id: "floor-total", kind: "floorNumber", params: { column: { id: "c:step:total:0", name: "total" } } }
  ];
  const originKey = persistenceKey(originSource, backend);
  const targetKey = persistenceKey(targetSource, backend);
  const originMetadata = { ...metadataFor({ runtimeId: "seed", source: originSource, steps }), backend };
  const savedOrigin = serializePersistedSession(
    persistedSessionState(originMetadata, { columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
  );
  if (!savedOrigin) throw new Error("Expected saved origin fixture.");
  const controls: {
    stored: Record<string, unknown>;
    beforeSave?: (value: Record<string, unknown>) => Promise<void>;
    beforeTargetPreview?: () => Promise<OpenWranglerResponse | undefined>;
    runtimeOwnerCurrent: boolean;
    targetRuntimeOwnerCurrent: boolean;
    targetSchemaMismatch: boolean;
    targetColumnNames?: string[];
    targetIncompletePlan: boolean;
    targetPageSourceDrift: boolean;
    targetUnsupported: boolean;
    chooseColumnMapping?: FilePlanColumnMappingChooser;
    mappingRequests: FilePlanColumnMappingRequest[];
  } = {
    stored: { [originKey]: savedOrigin },
    mappingRequests: [],
    runtimeOwnerCurrent: true,
    targetRuntimeOwnerCurrent: true,
    targetSchemaMismatch: false,
    targetIncompletePlan: false,
    targetPageSourceDrift: false,
    targetUnsupported: false
  };
  const memory: Memento = {
    get: <T>() => controls.stored as T,
    keys: () => [SESSION_STORAGE_KEY],
    update: async (_key, value) => {
      await controls.beforeSave?.(value);
      controls.stored = value;
    }
  };
  const coordinator = new SessionCoordinator(memory);
  const sessions = new Map<string, SessionMetadata>();
  const targetRequests: OpenWranglerRequest[] = [];
  let ordinal = 0;
  const delegate: OpenWranglerBridge = {
    captureFileSessionOwner: (sessionId) => {
      const owner = sessions.get(sessionId);
      const available = () =>
        Boolean(owner) &&
        controls.runtimeOwnerCurrent &&
        sessions.get(sessionId) === owner &&
        (owner?.source.path === originPath || controls.targetRuntimeOwnerCurrent);
      return available() ? available : undefined;
    },
    request: async (request: OpenWranglerRequest, _options?: BridgeRequestOptions): Promise<OpenWranglerResponse> => {
      if (request.kind === "openSession") {
        const ordinalValue = ++ordinal;
        const sessionBackend = request.backend ?? backend;
        const metadata = {
          ...metadataFor({
            runtimeId: request.requestedSessionId ?? `runtime-${ordinalValue}`,
            source: request.source,
            backend: sessionBackend
          })
        };
        if (sessionBackend === "r") metadata.rLibrary = request.rLibrary ?? "base";
        const idPrefix = sessionBackend === "r" ? "r:c" : "c:source";
        metadata.schema = (
          request.source.path !== originPath
            ? (controls.targetColumnNames ?? (reordered ? ["other", "value"] : ["value", "other"]))
            : ["value", "other"]
        ).map((name, position) => ({
          ...metadata.schema[0],
          rawType: sessionBackend === "r" ? "double" : metadata.schema[0].rawType,
          id: `${idPrefix}:${position}`,
          name,
          position
        }));
        metadata.shape.columns = metadata.filteredShape.columns = metadata.schema.length;
        if (request.source.path !== originPath) {
          targetRequests.push(request);
          if (controls.targetSchemaMismatch) metadata.schema[0].rawType = "Int64";
          if (controls.targetUnsupported) metadata.capabilities.supportedOperations = [];
        }
        sessions.set(metadata.sessionId, metadata);
        const opened = openedFor(request, metadata);
        opened.page.columnIds = metadata.schema.map((column) => column.id);
        return opened;
      }
      if (!("sessionId" in request)) throw new Error(`Unexpected request ${request.kind}`);
      const metadata = sessions.get(request.sessionId);
      if (!metadata) throw new Error("Unknown fixture runtime.");
      const target = metadata.source.path !== originPath;
      if (target) targetRequests.push(request);
      if (request.kind === "closeSession") {
        sessions.delete(request.sessionId);
        return { kind: "sessionClosed", sessionId: request.sessionId };
      }
      if (request.kind === "getPage")
        return pageFor(
          request,
          target && controls.targetPageSourceDrift
            ? { ...metadata, source: { ...metadata.source, path: join(directory, "unselected.csv") } }
            : metadata
        );
      if (request.kind === "previewStep") {
        if (target) {
          const refused = await controls.beforeTargetPreview?.();
          if (refused) return refused;
        }
        metadata.revision++;
        metadata.draftStep = request.step;
        return previewFor(request, structuredClone(metadata), `# ${metadata.source.label}`);
      }
      if (request.kind === "applyDraft") {
        if (!metadata.draftStep) throw new Error("Expected fixture draft.");
        metadata.revision++;
        metadata.steps.push(metadata.draftStep);
        metadata.latestStepInputSchema = structuredClone(metadata.schema);
        if (metadata.draftStep.kind === "renameColumn") {
          const { column, newName } = metadata.draftStep.params;
          metadata.schema = metadata.schema.map((item) => (item.id === column.id ? { ...item, name: newName } : item));
        } else if (metadata.draftStep.kind === "formula") {
          metadata.schema.push({
            ...metadata.schema[0],
            id: `c:step:${metadata.draftStep.id}:0`,
            name: metadata.draftStep.params.newColumn,
            position: metadata.schema.length
          });
        }
        metadata.shape.columns = metadata.filteredShape.columns = metadata.schema.length;
        if (target && controls.targetIncompletePlan && metadata.steps.length === steps.length) metadata.steps.pop();
        delete metadata.draftStep;
        return appliedFor(request, structuredClone(metadata), `# ${metadata.source.label}`);
      }
      throw new Error(`Unexpected fixture request ${request.kind}`);
    }
  };
  const bindSource = (source: SessionSource): OpenWranglerBridge => ({
    ...delegate,
    request: (request, options) => {
      if (request.kind === "openSession" && request.source.path !== source.path)
        throw new Error("R delegate received another file");
      return delegate.request(request, options);
    }
  });
  const originDelegate = backend === "r" ? bindSource(originSource) : delegate;
  const targetDelegate = backend === "r" ? bindSource(targetSource) : undefined;
  const bridge = coordinator.createBridge(originDelegate);
  const commandBridge = backend === "r" ? coordinator.createBridge({ request: vi.fn() }) : bridge;
  const originRequest = { ...openRequest, source: originSource, backend };
  const origin = await bridge.request(originRequest);
  if (origin.kind !== "sessionOpened") {
    await coordinator.shutdown();
    await rm(directory, { recursive: true, force: true });
    throw new Error(`Origin failed: ${JSON.stringify(origin)}`);
  }
  const snapshot = coordinator.activeSession()!;
  const originSnapshot = {
    ...snapshot,
    metadata: structuredClone(snapshot.metadata),
    viewState: structuredClone(snapshot.viewState)
  };
  return Object.assign(controls, {
    directory,
    originPath,
    targetPath,
    targetKey,
    originKey,
    savedOrigin: structuredClone(controls.stored[originKey]),
    steps,
    coordinator,
    bridge,
    originId: origin.metadata.sessionId,
    originSnapshot,
    targetRequests,
    targetRequest: { ...openRequest, source: targetSource, backend },
    capture(delegate = targetDelegate) {
      const selected = commandBridge.captureActiveFilePlan!(async (request) => {
        controls.mappingRequests.push(structuredClone(request));
        return controls.chooseColumnMapping?.(request);
      });
      if ("kind" in selected) throw new Error(selected.message);
      return { ...selected, bridge: selected.createBridge(delegate) };
    },
    async close() {
      await coordinator.shutdown();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
