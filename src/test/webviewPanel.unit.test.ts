import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { commands, workspace } from "vscode";
import type { OpenWranglerBridge, SessionRuntimeReplacement } from "../extension/dataBridge";
import type { FileEngine } from "../shared/operations";
import type { SessionRecoveryMessage } from "../shared/sessionRecovery";
import type { GridViewState } from "../shared/viewState";
import { CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY } from "../extension/files/confirmedFileConfigurations";
import { ImportCancelledError, promptImportOptions } from "../extension/files/importOptions";

import { SessionCoordinator } from "../extension/sessionCoordinator";
import * as rscriptPath from "../extension/r/rscriptPath";
import { SESSION_STORAGE_KEY } from "../extension/sessionPersistence";
import { trackSideBarViews } from "../extension/sideBarReveal";
import { OpenWranglerPanel, restoreEditorGroupAfterQuickPick } from "../extension/webviewPanel";
import type {
  DataBackend,
  ErrorResponse,
  GridPage,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionMetadata,
  SessionOpenedResponse,
  SessionSource,
  TransformStep
} from "../shared/protocol";

import {
  type AskedEngineSwitch,
  type CarriedEngineSwitch,
  type ImportOptions,
  acknowledgeLatestRendererSynchronization,
  configureImportOptions,
  confirmLatestSnapshot,
  createPanelHarness,
  customStep,
  deferred,
  elsewhereStep,
  explodeStep,
  hostSnapshot,
  installWebviewPanelTestHooks,
  isRendererImportRequest,
  isRendererSynchronizationMessage,
  isSessionOpenedResponse,
  latestRendererSynchronization,
  lowerStep,
  metadata,
  openedResponse,
  page,
  pageMessage,
  panelPromptMocks,
  registerFileEngineBridges,
  responseForSource,
  switchFileEngine,
  upperStep
} from "./webviewPanelTestHarness";

vi.mock("../extension/files/importOptions", async (importOriginal) => {
  const original = await importOriginal<typeof import("../extension/files/importOptions")>();
  return { ...original, promptImportOptions: vi.fn<typeof original.promptImportOptions>() };
});

describe("OpenWranglerPanel retained view state", () => {
  installWebviewPanelTestHooks();

  it("restores a selected R library's saved work in this tab when the tab has no work", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "frame.csv",
      path: "/workspace/frame.csv",
      uri: "file:///workspace/frame.csv"
    };
    const response: SessionOpenedResponse = {
      ...openedResponse,
      metadata: { ...metadata, source, backend: "r", rLibrary: "base", rDataframeFlavor: "r.data.frame" }
    };
    const restored: SessionOpenedResponse = {
      ...response,
      metadata: {
        ...response.metadata,
        revision: 1,
        rLibrary: "collapse",
        rDataframeFlavor: "r.data.table",
        steps: [{ id: "lower-city", kind: "lowerText", params: { column: { id: "r:c:0", name: "city" } } }]
      }
    };
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => restored);
    const savedFileWork = vi.fn((_source: SessionSource, engine: FileEngine) =>
      engine.rLibrary === "collapse" ? { steps: restored.metadata.steps, draftStep: undefined } : undefined
    );
    const selector = registerFileEngineBridges(() => {
      throw new Error("R libraries share one runtime for the same import options.");
    });
    const harness = createPanelHarness(
      { request: vi.fn(), reconfigureFileSession, savedFileWork },
      { source, backend: "r", openResponse: response }
    );
    await harness.open();
    panelPromptMocks.showQuickPick.mockImplementation(async (items) =>
      (items as FileEngine[]).find((item) => item.rLibrary === "collapse")
    );

    await harness.receive({ kind: "changeBackend" });

    expect(panelPromptMocks.showQuickPick).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ label: "R · base", description: "Current" }),
        expect.objectContaining({ label: "R · collapse", description: "Restores 1 applied step" }),
        expect.objectContaining({ label: "Python · Polars", description: undefined })
      ]),
      expect.objectContaining({ title: "Dataframe engine", placeHolder: "Current: R · base" }),
      expect.anything()
    );
    expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();
    expect(selector).not.toHaveBeenCalled();
    expect(reconfigureFileSession).toHaveBeenCalledExactlyOnceWith("session", 0, source, {
      cancellation: expect.anything(),
      backendPreference: "r",
      rLibrary: "collapse",
      plan: "saved"
    });
    expect(harness.posted).toContainEqual({
      kind: "importOptionsState",
      busy: true,
      activity: "Switching to R · collapse…",
      pendingEngine: "R · collapse"
    });
    expect(harness.title).toContain("R · collapse");
  });

  it("opens an explicitly selected R library directly and displays only its confirmed identity", async () => {
    const source: SessionSource = {
      kind: "rInteractiveVariable",
      label: "frame",
      variableName: "frame",
      uri: "file:///workspace/source.R"
    };
    const response: SessionOpenedResponse = {
      ...openedResponse,
      metadata: { ...metadata, source, backend: "r", rLibrary: "collapse", rDataframeFlavor: "r.data.table" }
    };
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => response);
    const harness = createPanelHarness({ request }, { source, backend: "r", rLibrary: "collapse", delegateOpen: true });
    expect(harness.title).not.toContain("collapse");
    await harness.open();
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "openSession", backend: "r", rLibrary: "collapse", source }),
      expect.anything()
    );
    expect(harness.title).toContain("R · collapse");
    expect(panelPromptMocks.showQuickPick).not.toHaveBeenCalled();
  });

  it.each([
    { step: "customCode", confirmation: "Switch to R · dplyr", switches: true },
    { step: "customCode", confirmation: undefined, switches: false },
    { step: "lowerText", confirmation: undefined, switches: true }
  ] as const)(
    "switches a live R dataframe's library in this tab after a $step step (confirmed: $confirmation)",
    async ({ step, confirmation, switches }) => {
      const source: SessionSource = { kind: "rInteractiveVariable", label: "frame", variableName: "frame" };
      const steps: TransformStep[] = [
        step === "customCode"
          ? { id: "custom", kind: "customCode", params: { code: "df" } }
          : { id: "lower", kind: "lowerText", params: { column: { id: "r:c:0", name: "city" } } }
      ];
      const response: SessionOpenedResponse = {
        ...openedResponse,
        metadata: { ...metadata, source, backend: "r", rLibrary: "base", rDataframeFlavor: "r.data.frame", steps }
      };
      const switched: SessionOpenedResponse = {
        ...response,
        metadata: { ...response.metadata, revision: 1, rLibrary: "dplyr" }
      };
      const switchLiveRLibrary = vi.fn(async (): Promise<OpenWranglerResponse> => switched);
      const reconfigureFileSession = vi.fn();
      const harness = createPanelHarness(
        { request: vi.fn(), switchLiveRLibrary, reconfigureFileSession },
        { source, backend: "r", openResponse: response }
      );
      await harness.open();
      const create = vi.spyOn(OpenWranglerPanel, "create");
      panelPromptMocks.showQuickPick.mockImplementation(async (items) => {
        expect(items).toEqual([
          expect.objectContaining({ label: "R · base", description: "Current" }),
          expect.objectContaining({ label: "R · dplyr", description: "Replays 1 applied step" }),
          expect.objectContaining({ label: "R · data.table" }),
          expect.objectContaining({ label: "R · collapse" })
        ]);
        return (items as FileEngine[]).find((item) => item.rLibrary === "dplyr");
      });
      panelPromptMocks.showWarningMessage.mockResolvedValue(confirmation);

      await harness.receive({ kind: "changeBackend" });

      if (step === "customCode")
        expect(panelPromptMocks.showWarningMessage).toHaveBeenCalledExactlyOnceWith(
          "Run Custom Code again to switch to R · dplyr?",
          expect.objectContaining({
            modal: true,
            detail: expect.stringContaining("Custom Code runs again in the R session and may have side effects.")
          }),
          "Switch to R · dplyr"
        );
      else expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(reconfigureFileSession).not.toHaveBeenCalled();
      if (switches) {
        expect(switchLiveRLibrary).toHaveBeenCalledExactlyOnceWith("session", 0, "dplyr", {
          cancellation: expect.anything(),
          plan: "current"
        });
        expect(harness.posted).toContainEqual({
          kind: "importOptionsState",
          busy: true,
          activity: "Switching to R · dplyr…",
          pendingEngine: "R · dplyr"
        });
        expect(harness.title).toContain("R · dplyr");
      } else {
        expect(switchLiveRLibrary).not.toHaveBeenCalled();
        expect(harness.title).toContain("R · base");
      }
    }
  );
  it.each([
    "runtime",
    "staged save",
    "final save",
    "final save with layout",
    "final save with queued page",
    "failed final save",
    "failed final save with layout",
    "failed final save with queued page",
    "restarted final save",
    "disposed final save"
  ] as const)("captures a coherent page and filter across %s", async (phase) => {
    const source = { kind: "file" as const, label: "sample.csv", path: "/workspace/sample.csv" };
    const nativeMetadata = { ...metadata, source };
    const changedPage: GridPage = {
      ...page,
      offset: 1,
      limit: 1,
      rows: [
        {
          ...page.rows[0],
          id: "r:1",
          rowNumber: 1,
          values: [{ kind: "string", raw: "Paris", display: "Paris", isNull: false, isNaN: false }]
        }
      ]
    };
    const entered = deferred<void>();
    const release = deferred<void>();
    const preparing = deferred<void>();
    const releaseQueuedPage = deferred<void>();
    let holding = false;
    let writes = 0;
    const stored = new Map<string, unknown>([[SESSION_STORAGE_KEY, {}]]);
    const state: vscode.Memento = {
      get: <T>(key: string, fallback?: T): T => (stored.get(key) as T | undefined) ?? (fallback as T),
      keys: () => [...stored.keys()],
      update: async (key, value) => {
        if (holding && ++writes === (phase === "staged save" ? 1 : 2)) {
          entered.resolve();
          await release.promise;
          if (phase.startsWith("failed final save")) throw new Error("Final save unavailable");
        }
        stored.set(key, value);
      }
    };
    const coordinator = new SessionCoordinator(state);
    const bridge = coordinator.createBridge({
      request: async (request) => {
        if (request.kind === "openSession") return { ...openedResponse, metadata: nativeMetadata };
        if (request.kind === "closeSession") return { kind: "sessionClosed", sessionId: request.sessionId };
        if (request.kind !== "getPage") throw new Error(`Unexpected ${request.kind}`);
        if (request.viewRequestId === "queued-page") await releaseQueuedPage.promise;
        if (phase === "runtime" && holding) {
          entered.resolve();
          await release.promise;
        }
        return {
          kind: "page",
          revision: request.revision,
          viewRequestId: request.viewRequestId,
          metadata: { ...nativeMetadata, filterModel: request.filterModel },
          page: request.viewRequestId === "queued-page" ? page : changedPage
        };
      }
    });
    const readPublication = bridge.getPagePublication!;
    bridge.getPagePublication = (sessionId) => {
      const id = readPublication(sessionId);
      if (holding) preparing.resolve();
      return id;
    };
    const harness = createPanelHarness(bridge, {
      delegateOpen: true,
      source,
      postMessage: async (message) => {
        if (holding && isSessionOpenedResponse(message)) preparing.resolve();
        return true;
      }
    });
    let pending: Promise<void> | undefined;
    let pull: Promise<void> | undefined;
    let layout: Promise<void> | undefined;
    let queuedPage: Promise<void> | undefined;
    let restarted: Promise<void> | undefined;
    try {
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      const initial = [...harness.posted].reverse().find(isSessionOpenedResponse)!;
      const sessionId = initial.metadata.sessionId;
      const oldFilter = initial.metadata.filterModel;
      const changedFilter = {
        filters: [],
        sort: [{ column: "city", direction: "desc" as const, nulls: "last" as const }]
      };
      const request = pageMessage("changing-filter", "filter-view");
      request.request = { ...request.request, offset: 1, limit: 1, filterModel: changedFilter };
      holding = true;
      pending = harness.receive(request);
      await entered.promise;
      harness.posted.length = 0;
      const nextLayout = {
        columnWidths: new Map([["c:0", 240]]),
        selectedColumnId: "c:0",
        viewport: { firstVisibleRow: 1, scrollLeft: 30 }
      };
      if (phase.endsWith("with layout")) layout = bridge.updateViewState?.(sessionId, nextLayout);
      if (phase.endsWith("with queued page")) queuedPage = harness.receive(pageMessage("queued-page", "queued-view"));
      pull = harness.receive({ kind: "requestSessionSnapshot" });
      await preparing.promise;
      const committed = phase !== "runtime" && phase !== "staged save";
      if (committed) {
        expect(harness.posted.some(isSessionOpenedResponse)).toBe(false);
        expect(coordinator.activeSession()?.metadata.filterModel).toEqual(changedFilter);
        if (phase === "disposed final save") harness.dispose();
        if (phase === "restarted final save") restarted = harness.receive({ kind: "ready" });
      } else {
        await pull;
        expect([...harness.posted].reverse().find(isSessionOpenedResponse)?.page).toEqual(page);
        expect(coordinator.activeSession()?.metadata.filterModel).toEqual(oldFilter);
      }
      release.resolve();
      await pending;
      await pull;
      await restarted;
      await layout;
      if (phase === "disposed final save") {
        expect(harness.posted.some(isSessionOpenedResponse)).toBe(false);
        return;
      }
      const snapshot = [...harness.posted].reverse().find(isSessionOpenedResponse)!;
      const succeeds = committed && phase !== "failed final save";
      expect(snapshot.page).toEqual(succeeds ? changedPage : page);
      expect(snapshot.metadata.filterModel).toEqual(succeeds ? changedFilter : oldFilter);
      expect(coordinator.activeSession()?.metadata.filterModel).toEqual(snapshot.metadata.filterModel);
      if (phase.endsWith("with layout")) expect(bridge.getViewState?.(sessionId)).toEqual(nextLayout);
      if (phase.startsWith("failed final save")) {
        expect(harness.posted).toContainEqual(
          expect.objectContaining({
            kind: "error",
            code: "persistence_unavailable",
            viewRequestId: "changing-filter"
          })
        );
        expect(panelPromptMocks.showWarningMessage).toHaveBeenCalledWith(
          "Open Wrangler could not save workspace recovery state. The current session remains open, but recent changes may not survive an editor restart."
        );
      }
      if (!committed)
        expect(harness.posted).toContainEqual(
          expect.objectContaining({
            kind: "error",
            code: "stale_response",
            viewRequestId: "changing-filter"
          })
        );
      await confirmLatestSnapshot(harness);
      releaseQueuedPage.resolve();
      await queuedPage;
      if (queuedPage)
        expect(harness.posted).toContainEqual(
          expect.objectContaining({
            kind: "error",
            code: "stale_response",
            viewRequestId: "queued-page"
          })
        );
    } finally {
      holding = false;
      release.resolve();
      releaseQueuedPage.resolve();
      await queuedPage;
      await pending;
      await pull;
      await restarted;
      await layout;
      harness.dispose();
      await coordinator.shutdown();
    }
  });

  it.each(["snapshot:older", "older-filter"])(
    "rejects a queued %s receipt and its page until the offered snapshot is accepted",
    async (oldView) => {
      const originalPage = {
        ...page,
        rows: [
          ...page.rows,
          {
            id: "r:1",
            rowNumber: 1,
            values: [{ kind: "string" as const, raw: "Paris", display: "Paris", isNull: false, isNaN: false }]
          }
        ]
      };
      const oldPage = { ...originalPage, offset: 1, limit: 1, rows: [originalPage.rows[1]!] };
      let holdSnapshot = false;
      const started = deferred<void>();
      const release = deferred<void>();
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind !== "getPage") throw new Error(`Unexpected ${candidate.kind}`);
        return { kind: "page", revision: 0, metadata, page: oldPage, viewRequestId: candidate.viewRequestId };
      });
      const harness = createPanelHarness(
        { request },
        {
          openResponse: { ...openedResponse, page: originalPage },
          postMessage: async (message) => {
            if (holdSnapshot && (message as { kind?: string }).kind === "sessionOpened") {
              started.resolve();
              await release.promise;
            }
            return true;
          }
        }
      );
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      holdSnapshot = true;
      const pull = harness.receive({ kind: "requestSessionSnapshot" });
      try {
        await started.promise;
        await harness.receive({ kind: "setViewContext", viewContextId: oldView });
        const oldRequest = pageMessage("old-projection", oldView);
        oldRequest.request.offset = 1;
        oldRequest.request.limit = 1;
        await harness.receive(oldRequest);
        expect(request).not.toHaveBeenCalled();
        expect(harness.posted.at(-1)).toMatchObject({
          kind: "error",
          code: "stale_response",
          viewRequestId: "old-projection"
        });
        await confirmLatestSnapshot(harness);
      } finally {
        holdSnapshot = false;
        release.resolve();
        await pull;
      }
      await acknowledgeLatestRendererSynchronization(harness);
      await harness.receive({ kind: "requestSessionSnapshot" });
      const restored = [...harness.posted].reverse().find(isSessionOpenedResponse)!;
      expect(restored.page).toEqual(originalPage);
      const viewContextId = await confirmLatestSnapshot(harness);
      const freshRequest = pageMessage("fresh-projection", viewContextId);
      freshRequest.request.offset = 1;
      freshRequest.request.limit = 1;
      await harness.receive(freshRequest);
      expect(request).toHaveBeenCalledOnce();
      await harness.receive({ kind: "requestSessionSnapshot" });
      expect([...harness.posted].reverse().find(isSessionOpenedResponse)?.page).toEqual(oldPage);
    }
  );

  it.each(["projection", "filter"] as const)("retains the confirmed snapshot's fresh %s page", async (query) => {
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    let holdSnapshot = false;
    const snapshotStarted = deferred<void>();
    const releaseSnapshot = deferred<void>();
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind !== "getPage") throw new Error(`Unexpected ${candidate.kind}`);
      return {
        kind: "page",
        revision: 0,
        metadata: { ...metadata, filterModel: candidate.filterModel },
        page,
        viewRequestId: candidate.viewRequestId
      };
    });
    const replacement: SessionRuntimeReplacement = {
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage: vi.fn(async () => ({
        response: { kind: "page" as const, revision: 0, metadata, page, viewRequestId: "internal-read" },
        isCurrent: () => true
      }))
    };
    const harness = createPanelHarness(
      {
        request,
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        },
        getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
        getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
      },
      {
        postMessage: async (message) => {
          if (holdSnapshot && (message as { kind?: string }).kind === "sessionOpened") {
            snapshotStarted.resolve();
            await releaseSnapshot.promise;
          }
          return true;
        }
      }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    holdSnapshot = true;
    const pull = harness.receive({ kind: "requestSessionSnapshot" });
    let confirmedViewContextId: string | undefined;
    try {
      await snapshotStarted.promise;
      const viewContextId = await confirmLatestSnapshot(harness);
      confirmedViewContextId = query === "filter" ? "fresh-filter-view" : viewContextId;
      const freshPage = pageMessage("restored-projection", confirmedViewContextId);
      if (query === "filter")
        freshPage.request.filterModel = {
          filters: [],
          sort: [{ column: "city", direction: "desc", nulls: "last" }]
        };
      await harness.receive(freshPage);
      expect(request).toHaveBeenCalledTimes(1);
      expect(harness.posted.at(-1)).toMatchObject({
        kind: "page",
        metadata: { filterModel: freshPage.request.filterModel }
      });
    } finally {
      holdSnapshot = false;
      releaseSnapshot.resolve();
      await pull;
    }
    await acknowledgeLatestRendererSynchronization(harness);
    notify(replacement);
    await vi.waitFor(() =>
      expect(harness.posted.some((message) => (message as { kind?: string }).kind === "sessionRecovered")).toBe(true)
    );
    const offer = harness.posted.find(
      (message) => (message as { kind?: string }).kind === "sessionRecovered"
    ) as SessionRecoveryMessage;
    expect(offer.context).toMatchObject({
      viewContextId: confirmedViewContextId,
      lastPageRequestId: "restored-projection",
      request: null
    });
  });

  it.each([false, true])(
    "persists the accepted recovery viewport before its marker (old full publication: %s)",
    async (oldPublication) => {
      let notify!: (replacement: SessionRuntimeReplacement) => void;
      let holdMarker = false;
      let holdSnapshot = false;
      const snapshotStarted = deferred<void>();
      const releaseSnapshot = deferred<void>();
      const markerStarted = deferred<void>();
      const releaseMarker = deferred<void>();
      let state: GridViewState = { columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } };
      const updateViewState = vi.fn(async (_sessionId: string, next: GridViewState) => {
        state = next;
      });
      const replacement: SessionRuntimeReplacement = {
        sessionId: metadata.sessionId,
        isCurrent: () => true,
        captureView: () => () => true,
        readPage: vi.fn()
      };
      const recoveredMetadata = {
        ...metadata,
        shape: { rows: 1000, columns: 1 },
        filteredShape: { rows: 1000, columns: 1 }
      };
      const recoveredPage = {
        ...page,
        offset: 200,
        totalRows: 1000,
        rows: [{ ...page.rows[0], id: "r:200", rowNumber: 200 }]
      };
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind !== "getPage") throw new Error(`Unexpected ${candidate.kind}`);
        notify(replacement);
        return {
          kind: "page",
          revision: 0,
          metadata: recoveredMetadata,
          page: recoveredPage,
          viewRequestId: candidate.viewRequestId
        };
      });
      const harness = createPanelHarness(
        {
          request,
          updateViewState,
          getViewState: () => state,
          getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
          onDidReplaceRuntime: (listener) => {
            notify = listener;
            return { dispose() {} };
          }
        },
        {
          postMessage: async (message) => {
            if (holdSnapshot && (message as { kind?: string }).kind === "sessionOpened") {
              snapshotStarted.resolve();
              await releaseSnapshot.promise;
            }
            if (holdMarker && isRendererSynchronizationMessage(message)) {
              markerStarted.resolve();
              await releaseMarker.promise;
            }
            return true;
          }
        }
      );
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      await harness.receive({ kind: "setViewContext", viewContextId: "original-view" });
      let oldPull: Promise<void> | undefined;
      let viewContextId = "original-view";
      if (oldPublication) {
        holdSnapshot = true;
        oldPull = harness.receive({ kind: "requestSessionSnapshot" });
        await snapshotStarted.promise;
        viewContextId = await confirmLatestSnapshot(harness);
      }
      harness.posted.length = 0;
      const next = pageMessage("next-page", viewContextId);
      next.request.offset = 200;
      await harness.receive(next);
      const offer = harness.posted[0] as SessionRecoveryMessage;
      expect(offer.viewState.viewport.firstVisibleRow).toBe(0);
      const receiptState = { columnWidths: [], viewport: { firstVisibleRow: 200, scrollLeft: 0 } };
      await harness.receive({
        kind: "setViewContext",
        viewContextId: "recovery:old",
        state: receiptState
      });
      await harness.receive({
        kind: "setViewContext",
        viewContextId: offer.offeredViewContextId,
        state: { ...receiptState, viewport: { firstVisibleRow: -1, scrollLeft: 0 } }
      });
      expect(updateViewState).not.toHaveBeenCalled();
      holdMarker = true;
      await harness.receive({
        kind: "setViewContext",
        viewContextId: offer.offeredViewContextId,
        state: receiptState
      });
      if (!oldPublication) await markerStarted.promise;
      expect(state.viewport.firstVisibleRow).toBe(200);
      expect(OpenWranglerPanel.panelHydratedForSession(metadata.sessionId)).toBe(false);
      await harness.receive({
        kind: "updateViewState",
        state: { ...receiptState, viewport: { firstVisibleRow: 210, scrollLeft: 0 } }
      });
      expect(state.viewport.firstVisibleRow).toBe(210);
      expect(updateViewState).toHaveBeenCalledTimes(2);
      await harness.receive({
        kind: "setViewContext",
        viewContextId: offer.offeredViewContextId,
        state: receiptState
      });
      expect(updateViewState).toHaveBeenCalledTimes(2);
      releaseSnapshot.resolve();
      await markerStarted.promise;
      releaseMarker.resolve();
      await oldPull;
      await acknowledgeLatestRendererSynchronization(harness);
      expect(state.viewport.firstVisibleRow).toBe(210);
    }
  );

  it.each(["before", "after"] as const)(
    "follows an interrupted atomic snapshot with its receipt %s settlement",
    async (receipt) => {
      let notify!: (replacement: SessionRuntimeReplacement) => void;
      let holdSnapshot = false;
      const postedSnapshot = deferred<void>();
      const releaseSnapshot = deferred<void>();
      const releaseRead = deferred<Awaited<ReturnType<SessionRuntimeReplacement["readPage"]>>>();
      const replacement: SessionRuntimeReplacement = {
        sessionId: metadata.sessionId,
        isCurrent: () => true,
        captureView: () => () => true,
        readPage: vi.fn(() => releaseRead.promise)
      };
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind !== "getPage") throw new Error(`Unexpected ${candidate.kind}`);
        return { kind: "page", revision: 0, metadata, page, viewRequestId: candidate.viewRequestId };
      });
      const harness = createPanelHarness(
        {
          request,
          onDidReplaceRuntime: (listener) => {
            notify = listener;
            return { dispose() {} };
          },
          getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
          getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
        },
        {
          postMessage: async (message) => {
            if (holdSnapshot && (message as { kind?: string }).kind === "sessionOpened") {
              postedSnapshot.resolve();
              await releaseSnapshot.promise;
            }
            return true;
          }
        }
      );
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      await harness.receive({ kind: "setViewContext", viewContextId: "original-view" });
      await harness.receive(pageMessage("previous-next", "original-view"));
      holdSnapshot = true;
      const pull = harness.receive({ kind: "requestSessionSnapshot" });
      await postedSnapshot.promise;
      notify(replacement);
      // The already-posted ordinary snapshot clears the App's page owner and confirms a new view.
      if (receipt === "before") await confirmLatestSnapshot(harness);
      releaseSnapshot.resolve();
      await pull;
      if (receipt === "after") await confirmLatestSnapshot(harness);
      releaseRead.resolve({
        response: { kind: "page", revision: 0, metadata, page, viewRequestId: "internal-read" },
        isCurrent: () => true
      });
      await vi.waitFor(() =>
        expect(harness.posted.some((message) => (message as { kind?: string }).kind === "sessionRecovered")).toBe(true)
      );
      const offer = harness.posted.find(
        (message) => (message as { kind?: string }).kind === "sessionRecovered"
      ) as SessionRecoveryMessage;
      expect(offer.context).toMatchObject({
        viewContextId: expect.stringMatching(/^snapshot:/u),
        lastPageRequestId: null,
        request: null
      });
    }
  );

  it.each([false, true])("retires an old mutation after an interrupted snapshot (new page: %s)", async (newPage) => {
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    const mutationStarted = deferred<void>();
    const releaseMutation = deferred<OpenWranglerResponse>();
    const snapshotPosted = deferred<void>();
    const releaseSnapshot = deferred<void>();
    let holdSnapshot = false;
    const replacement: SessionRuntimeReplacement = {
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage: vi.fn(async () => ({
        response: { kind: "page" as const, revision: 0, metadata, page, viewRequestId: "internal-read" },
        isCurrent: () => true
      }))
    };
    const harness = createPanelHarness(
      {
        request: async (request) => {
          if (request.kind === "previewStep") {
            mutationStarted.resolve();
            return releaseMutation.promise;
          }
          if (request.kind === "getPage")
            return { kind: "page", revision: 0, metadata, page, viewRequestId: request.viewRequestId };
          throw new Error(`Unexpected ${request.kind}`);
        },
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        },
        getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
        getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
      },
      {
        postMessage: async (message) => {
          if (holdSnapshot && isSessionOpenedResponse(message)) {
            snapshotPosted.resolve();
            await releaseSnapshot.promise;
          }
          return true;
        }
      }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    await harness.receive({ kind: "setViewContext", viewContextId: "original-view" });
    const mutation = harness.receive({
      kind: "runtimeRequest",
      request: {
        kind: "previewStep",
        offset: 0,
        limit: 200,
        columnOffset: 0,
        columnLimit: 16,
        step: { id: "old-step", kind: "lowerText", params: { column: { id: "c:0", name: "city" } } }
      }
    });
    await mutationStarted.promise;
    holdSnapshot = true;
    const pull = harness.receive({ kind: "requestSessionSnapshot" });
    await snapshotPosted.promise;
    notify(replacement);
    releaseSnapshot.resolve();
    await pull;
    if (newPage) {
      await confirmLatestSnapshot(harness);
      await harness.receive(pageMessage("new-generation-page", "new-view"));
      // A delayed ordinary snapshot receipt cannot replace the newer foreground outcome.
      await confirmLatestSnapshot(harness);
    } else await confirmLatestSnapshot(harness);
    releaseMutation.resolve({
      kind: "error",
      code: "r_kernel_changed",
      message: "Historical mutation failure",
      recoverable: true,
      sessionId: metadata.sessionId
    });
    await mutation;
    await vi.waitFor(() =>
      expect(harness.posted).toContainEqual(expect.objectContaining({ kind: "sessionRecovered" }))
    );
    const offers = harness.posted.filter(
      (message) => (message as { kind?: string }).kind === "sessionRecovered"
    ) as SessionRecoveryMessage[];
    expect(offers).toHaveLength(1);
    expect(offers[0].context).toMatchObject(
      newPage
        ? {
            lastPageRequestId: "new-generation-page",
            request: { kind: "getPage", viewRequestId: "new-generation-page" }
          }
        : { viewContextId: expect.stringMatching(/^snapshot:/u), lastPageRequestId: null, request: null }
    );
    expect(offers[0].result?.kind).toBe(newPage ? "page" : undefined);
    expect(replacement.readPage).toHaveBeenCalledTimes(newPage ? 0 : 1);
    expect(harness.posted).not.toContainEqual(expect.objectContaining({ kind: "error", code: "r_kernel_changed" }));
  });

  it("does not resume a delivered mutation's old presentation after a newer recovery is accepted", async () => {
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    const previewPosted = deferred<void>();
    const releasePreview = deferred<void>();
    let currentMetadata = metadata;
    const diff = {
      addedRows: 0,
      removedRows: 0,
      addedColumns: [],
      removedColumns: [],
      changedCells: 0,
      cells: [],
      truncated: false
    };
    const replacement: SessionRuntimeReplacement = {
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage: vi.fn()
    };
    const harness = createPanelHarness(
      {
        request: async (request) => {
          if (request.kind === "previewStep") {
            currentMetadata = { ...metadata, revision: 1, draftStep: request.step };
            return {
              kind: "stepPreview",
              revision: 1,
              metadata: currentMetadata,
              page,
              code: "clean_df = df",
              diff
            };
          }
          if (request.kind === "getPage") {
            notify(replacement);
            return { kind: "page", revision: 1, metadata: currentMetadata, page, viewRequestId: request.viewRequestId };
          }
          throw new Error(`Unexpected ${request.kind}`);
        },
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        },
        getSessionPresentation: () => ({
          sessionId: metadata.sessionId,
          revision: currentMetadata.revision,
          code: "clean_df = df",
          ...(currentMetadata.draftStep ? { draft: { diff, warnings: [], beforeSchema: metadata.schema } } : {})
        }),
        getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
      },
      {
        postMessage: async (message) => {
          if ((message as { kind?: string }).kind === "stepPreview") {
            previewPosted.resolve();
            await releasePreview.promise;
          }
          return true;
        }
      }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    const mutation = harness.receive({
      kind: "runtimeRequest",
      request: {
        kind: "previewStep",
        offset: 0,
        limit: 200,
        columnOffset: 0,
        columnLimit: 16,
        step: { id: "lower", kind: "lowerText", params: { column: { id: "c:0", name: "city" } } }
      }
    });
    await previewPosted.promise;
    // The App received the preview and can issue a new page before postMessage settles.
    await harness.receive({ kind: "setViewContext", viewContextId: "preview-view" });
    await harness.receive(pageMessage("new-page", "preview-view"));
    const offer = harness.posted.find(
      (message) => (message as { kind?: string }).kind === "sessionRecovered"
    ) as SessionRecoveryMessage;
    expect(offer.result).toMatchObject({ kind: "page", revision: 1, viewRequestId: "new-page" });
    await harness.receive({
      kind: "setViewContext",
      viewContextId: offer.offeredViewContextId
    });
    await acknowledgeLatestRendererSynchronization(harness);
    const acceptedPublications = [...harness.posted];
    releasePreview.resolve();
    await mutation;
    await Promise.resolve();
    expect(harness.posted).toEqual(acceptedPublications);
    expect(replacement.readPage).not.toHaveBeenCalled();
  });

  it.each(["offered", "reading", "successful mode"] as const)(
    "suspends recovery while a mode change settles from %s",
    async (phase) => {
      let notify!: (replacement: SessionRuntimeReplacement) => void;
      const busyPosted = deferred<void>();
      const releaseBusy = deferred<void>();
      const firstRead = deferred<Awaited<ReturnType<SessionRuntimeReplacement["readPage"]>>>();
      const modeResult = deferred<OpenWranglerResponse>();
      const source: SessionSource = {
        kind: "notebookVariable",
        label: "orders",
        variableName: "orders",
        uri: "file:///workspace/orders.ipynb"
      };
      const viewing: SessionOpenedResponse = {
        ...openedResponse,
        metadata: {
          ...metadata,
          source,
          mode: "viewing",
          capabilities: { ...metadata.capabilities, notebookInsert: true }
        }
      };
      const read = {
        response: {
          kind: "page" as const,
          revision: 0,
          metadata: viewing.metadata,
          page,
          viewRequestId: "internal-read"
        },
        isCurrent: () => true
      };
      const readPage = vi.fn<SessionRuntimeReplacement["readPage"]>(async () => read);
      if (phase === "reading") readPage.mockImplementationOnce(() => firstRead.promise);
      const replacement: SessionRuntimeReplacement = {
        sessionId: metadata.sessionId,
        isCurrent: () => true,
        captureView: () => () => true,
        readPage
      };
      const setViewContext = vi.fn();
      const reconfigureLiveSessionMode = vi.fn(() => modeResult.promise);
      const harness = createPanelHarness(
        {
          request: vi.fn(async () => viewing),
          reconfigureLiveSessionMode,
          setViewContext,
          onDidReplaceRuntime: (listener) => {
            notify = listener;
            return { dispose() {} };
          },
          getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
          getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
        },
        {
          createViaFactory: true,
          delegateOpen: true,
          source,
          postMessage: async (message) => {
            if (
              (message as { kind?: string; busy?: boolean }).kind === "sessionModeChangeState" &&
              (message as { busy?: boolean }).busy
            ) {
              busyPosted.resolve();
              await releaseBusy.promise;
            }
            return true;
          }
        }
      );
      await vi.waitFor(() =>
        expect(harness.posted).toContainEqual({
          ...hostSnapshot(viewing),
          presentation: { sessionId: metadata.sessionId, revision: 0 },
          viewState: { columnWidths: [], viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
        })
      );
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      await harness.receive({ kind: "setViewContext", viewContextId: "confirmed" });
      setViewContext.mockClear();
      harness.posted.length = 0;
      notify(replacement);
      await vi.waitFor(() => expect(readPage).toHaveBeenCalledOnce());
      if (phase !== "reading")
        await vi.waitFor(() =>
          expect(harness.posted).toContainEqual(expect.objectContaining({ kind: "sessionRecovered" }))
        );
      const firstOffer = harness.posted.find(
        (message) => (message as { kind?: string }).kind === "sessionRecovered"
      ) as SessionRecoveryMessage | undefined;
      const change = harness.receive({
        kind: "switchSessionMode",
        mode: "editing",
        state: { columnWidths: [], viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
      });
      await busyPosted.promise;
      // The task owns the transition even before the bridge starts reopening.
      expect(reconfigureLiveSessionMode).not.toHaveBeenCalled();
      if (firstOffer)
        await harness.receive({
          kind: "setViewContext",
          viewContextId: firstOffer.offeredViewContextId
        });
      else {
        firstRead.resolve(read);
        await firstRead.promise;
        await Promise.resolve();
      }
      expect(setViewContext).not.toHaveBeenCalled();
      expect(
        harness.posted.filter((message) => (message as { kind?: string }).kind === "sessionRecovered")
      ).toHaveLength(firstOffer ? 1 : 0);
      releaseBusy.resolve();
      await vi.waitFor(() => expect(reconfigureLiveSessionMode).toHaveBeenCalledOnce());
      const outcome: OpenWranglerResponse =
        phase === "successful mode"
          ? { ...viewing, metadata: { ...viewing.metadata, revision: 1, mode: "editing" } }
          : {
              kind: "error",
              code: "editing_mode_open_failed",
              message: "Mode failed",
              recoverable: true,
              sessionId: metadata.sessionId
            };
      modeResult.resolve(outcome);
      await change;
      expect(harness.posted).toContainEqual({ kind: "sessionModeChangeState", busy: false, mode: "editing" });
      expect(harness.posted).toContainEqual(
        outcome.kind === "sessionOpened"
          ? {
              ...hostSnapshot(outcome),
              viewState: { columnWidths: [], viewport: { firstVisibleRow: 0, scrollLeft: 0 } }
            }
          : outcome
      );
      if (phase === "successful mode") {
        setViewContext.mockClear();
        await harness.receive({
          kind: "setViewContext",
          viewContextId: firstOffer!.offeredViewContextId
        });
        expect(setViewContext).not.toHaveBeenCalled();
        expect(readPage).toHaveBeenCalledOnce();
      } else {
        await vi.waitFor(() =>
          expect(
            harness.posted.filter((message) => (message as { kind?: string }).kind === "sessionRecovered")
          ).toHaveLength(firstOffer ? 2 : 1)
        );
        const offer = harness.posted
          .filter((message) => (message as { kind?: string }).kind === "sessionRecovered")
          .at(-1) as SessionRecoveryMessage;
        if (firstOffer) expect(offer).toBe(firstOffer);
        expect(readPage).toHaveBeenCalledTimes(phase === "reading" ? 2 : 1);
        await harness.receive({
          kind: "setViewContext",
          viewContextId: offer.offeredViewContextId
        });
        expect(setViewContext).toHaveBeenLastCalledWith(metadata.sessionId, offer.offeredViewContextId);
      }
    }
  );

  it("reoffers runtime recovery after an import prompt releases its renderer lock", async () => {
    const source: SessionSource = {
      ...metadata.source,
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source);
    const importPrompt = deferred<void>();
    vi.mocked(promptImportOptions).mockImplementation(async () => {
      await importPrompt.promise;
      throw new ImportCancelledError();
    });
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    const replacement: SessionRuntimeReplacement = {
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage: vi.fn(async () => ({
        response: {
          kind: "page" as const,
          revision: 0,
          metadata: initial.metadata,
          page,
          viewRequestId: "recovery-read"
        },
        isCurrent: () => true
      }))
    };
    const reconfigureFileSession = vi.fn();
    const harness = createPanelHarness(
      {
        request: vi.fn(),
        reconfigureFileSession,
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        },
        getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
        getViewState: () => ({
          columnWidths: new Map([["c:0", 260]]),
          viewport: { firstVisibleRow: 0, scrollLeft: 30 }
        })
      },
      { source, openResponse: initial }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    await harness.receive({ kind: "setViewContext", viewContextId: "current-view" });
    harness.posted.length = 0;

    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(promptImportOptions).toHaveBeenCalledOnce());
    notify(replacement);
    await vi.waitFor(() =>
      expect(harness.posted.some((message) => (message as { kind: string }).kind === "sessionRecovered")).toBe(true)
    );
    const offer = harness.posted.find(
      (message) => (message as { kind: string }).kind === "sessionRecovered"
    ) as SessionRecoveryMessage;
    expect(offer.context).toEqual({
      sessionId: metadata.sessionId,
      revision: 0,
      viewContextId: "current-view",
      lastPageRequestId: null,
      request: null
    });
    expect(replacement.readPage).toHaveBeenCalledOnce();
    // The renderer cannot accept this offer while the import prompt owns its view.
    harness.posted.length = 0;
    importPrompt.resolve();
    await changing;
    expect(harness.posted).toEqual([
      { kind: "cancelled", targetRequestId: "change-import-options" },
      { kind: "importOptionsState", busy: false },
      offer
    ]);
    expect(reconfigureFileSession).not.toHaveBeenCalled();
    expect(replacement.readPage).toHaveBeenCalledOnce();
    await harness.receive({ kind: "setViewContext", viewContextId: offer.offeredViewContextId });
    await vi.waitFor(() => expect(harness.posted.some(isRendererSynchronizationMessage)).toBe(true));
    await acknowledgeLatestRendererSynchronization(harness);
    expect(OpenWranglerPanel.panelHydratedForSession(metadata.sessionId)).toBe(true);
    expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([]);
    expect(replacement.readPage).toHaveBeenCalledOnce();
  });

  it.each(["background", "foreground", "superseded"] as const)(
    "settles a recovery viewport read for its %s owner without retrying",
    async (origin) => {
      let notify!: (replacement: SessionRuntimeReplacement) => void;
      const replacement: SessionRuntimeReplacement = {
        sessionId: metadata.sessionId,
        isCurrent: () => true,
        captureView: () => () => true,
        readPage: vi.fn(async () =>
          origin === "superseded"
            ? undefined
            : {
                response: {
                  kind: "error" as const,
                  code: "page_too_large",
                  message: "Private native diagnostic",
                  recoverable: true
                },
                isCurrent: () => true
              }
        )
      };
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind !== "getPage") throw new Error(`Unexpected ${candidate.kind}`);
        notify(replacement);
        return {
          kind: "error",
          code: "r_kernel_changed",
          message: "Original page failure",
          recoverable: true,
          sessionId: metadata.sessionId,
          viewRequestId: candidate.viewRequestId
        };
      });
      const harness = createPanelHarness({
        request,
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        }
      });
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      harness.posted.length = 0;
      if (origin !== "background") await harness.receive(pageMessage("failed-page", "original-view"));
      else notify(replacement);
      await vi.waitFor(() => expect(replacement.readPage).toHaveBeenCalledOnce());
      await vi.waitFor(() => {
        if (origin === "foreground")
          expect(harness.posted).toEqual([
            expect.objectContaining({
              kind: "error",
              code: "r_kernel_changed",
              message: "Original page failure",
              viewRequestId: "failed-page"
            })
          ]);
        else if (origin === "background")
          expect(panelPromptMocks.showWarningMessage).toHaveBeenCalledExactlyOnceWith(
            "Open Wrangler recovered the runtime but could not refresh the grid. Try another page or reopen the dataset."
          );
      });
      if (origin !== "background") expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();
      if (origin !== "foreground") expect(harness.posted).toEqual([]);
      await harness.receive({ kind: "requestSessionSnapshot" });
      await Promise.resolve();
      expect(replacement.readPage).toHaveBeenCalledOnce();
      expect(harness.posted.some((message) => (message as { kind?: string }).kind === "sessionOpened")).toBe(false);
    }
  );

  it.each([
    ["newer page", "page"],
    ["newer page", "error"],
    ["close", "page"],
    ["close", "error"]
  ] as const)("does not resurrect a late recovery viewport after %s (%s)", async (winner, outcome) => {
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    const lateRead = deferred<Awaited<ReturnType<SessionRuntimeReplacement["readPage"]>>>();
    const readPage = vi.fn(() => lateRead.promise);
    const replacement: SessionRuntimeReplacement = {
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage
    };
    const setViewContext = vi.fn();
    const unsubscribe = vi.fn();
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind !== "getPage") throw new Error(`Unexpected ${candidate.kind}`);
      return { kind: "page", revision: 0, metadata, page, viewRequestId: candidate.viewRequestId };
    });
    const harness = createPanelHarness({
      request,
      setViewContext,
      onDidReplaceRuntime: (listener) => {
        notify = listener;
        return { dispose: unsubscribe };
      },
      getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
      getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
    });
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    await harness.receive({ kind: "setViewContext", viewContextId: "original-view" });
    setViewContext.mockClear();
    harness.posted.length = 0;
    notify(replacement);
    await Promise.resolve();
    expect(readPage).toHaveBeenCalledOnce();
    if (winner === "close") harness.dispose();
    else await harness.receive(pageMessage("winning-page", "original-view"));
    const publications = [...harness.posted];
    lateRead.resolve({
      response:
        outcome === "page"
          ? { kind: "page", revision: 0, metadata, page, viewRequestId: "late-internal-read" }
          : { kind: "error", code: "page_too_large", message: "Late read failure", recoverable: true },
      isCurrent: () => true
    });
    await lateRead.promise;
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.posted).toEqual(publications);
    expect(readPage).toHaveBeenCalledOnce();
    expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();
    if (winner === "close") {
      expect(harness.posted).toEqual([]);
      expect(unsubscribe).toHaveBeenCalledOnce();
    } else {
      const offer = harness.posted.find(
        (message) => (message as { kind?: string }).kind === "sessionRecovered"
      ) as SessionRecoveryMessage;
      expect(offer).toMatchObject({
        context: { lastPageRequestId: "winning-page" },
        result: { kind: "page", viewRequestId: "winning-page" }
      });
      await harness.receive({
        kind: "setViewContext",
        viewContextId: offer.offeredViewContextId
      });
      expect(setViewContext).toHaveBeenLastCalledWith(metadata.sessionId, offer.offeredViewContextId);
    }
  });

  it("rejects a superseded recovery offer without changing the winning view context", async () => {
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    let first = true;
    const lateFailure = deferred<void>();
    const lateStarted = deferred<void>();
    const setViewContext = vi.fn();
    const replacement: SessionRuntimeReplacement = {
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage: vi.fn()
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind !== "getPage") throw new Error(`Unexpected ${candidate.kind}`);
      if (candidate.viewRequestId === "late-page") {
        lateStarted.resolve();
        await lateFailure.promise;
        throw new Error("Superseded page failure");
      }
      if (first) {
        first = false;
        notify(replacement);
      }
      return { kind: "page", revision: 0, metadata, page, viewRequestId: candidate.viewRequestId };
    });
    const harness = createPanelHarness({
      request,
      setViewContext,
      onDidReplaceRuntime: (listener) => {
        notify = listener;
        return { dispose() {} };
      },
      getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
      getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
    });
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    await harness.receive({ kind: "setViewContext", viewContextId: "original-view" });
    setViewContext.mockClear();
    harness.posted.length = 0;
    await harness.receive(pageMessage("first-page", "original-view"));
    const firstOffer = harness.posted[0] as SessionRecoveryMessage;
    const late = harness.receive(pageMessage("late-page", "original-view"));
    await lateStarted.promise;
    await harness.receive(pageMessage("newer-page", "original-view"));
    const secondOffer = harness.posted[1] as SessionRecoveryMessage;
    lateFailure.resolve();
    await late;
    expect(secondOffer.context.lastPageRequestId).toBe("newer-page");
    await harness.receive({
      kind: "setViewContext",
      viewContextId: firstOffer.offeredViewContextId
    });
    expect(setViewContext).not.toHaveBeenCalled();
    await harness.receive({
      kind: "setViewContext",
      viewContextId: secondOffer.offeredViewContextId
    });
    expect(setViewContext).toHaveBeenLastCalledWith(metadata.sessionId, secondOffer.offeredViewContextId);
    await harness.receive({
      kind: "setViewContext",
      viewContextId: firstOffer.offeredViewContextId
    });
    expect(setViewContext).toHaveBeenCalledTimes(1);
    expect(replacement.readPage).not.toHaveBeenCalled();
  });

  it("publishes a recovered mutation atomically and accepts only its offered view before the next request", async () => {
    let notify!: (replacement: SessionRuntimeReplacement) => void;
    let revision = 0;
    const setViewContext = vi.fn();
    const readPage = vi.fn<SessionRuntimeReplacement["readPage"]>();
    const diff = {
      addedRows: 0,
      removedRows: 0,
      addedColumns: [],
      removedColumns: [],
      changedCells: 0,
      cells: [],
      truncated: false
    };
    const replacement: SessionRuntimeReplacement = {
      sessionId: metadata.sessionId,
      isCurrent: () => true,
      captureView: () => () => true,
      readPage
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "previewStep") {
        revision = 1;
        notify(replacement);
        return {
          kind: "stepPreview",
          revision,
          metadata: { ...metadata, revision, draftStep: candidate.step },
          page,
          code: "clean_df = df",
          diff
        };
      }
      if (candidate.kind === "getPage")
        return {
          kind: "page",
          revision,
          metadata: { ...metadata, revision },
          page,
          viewRequestId: candidate.viewRequestId
        };
      throw new Error(`Unexpected ${candidate.kind}`);
    });
    const harness = createPanelHarness({
      request,
      setViewContext,
      onDidReplaceRuntime: (listener) => {
        notify = listener;
        return { dispose() {} };
      },
      getSessionPresentation: () => ({
        sessionId: metadata.sessionId,
        revision,
        code: "clean_df = df",
        ...(revision > 0 ? { draft: { diff, warnings: [], beforeSchema: metadata.schema } } : {})
      }),
      getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
    });
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    await harness.receive({ kind: "setViewContext", viewContextId: "original-view" });
    setViewContext.mockClear();
    harness.posted.length = 0;
    await harness.receive({
      kind: "runtimeRequest",
      request: {
        kind: "previewStep",
        step: { id: "lower", kind: "lowerText", params: { column: { id: "c:0", name: "city" } } },
        offset: 0,
        limit: 200,
        columnOffset: 0,
        columnLimit: 16
      }
    });
    const offer = harness.posted.find(
      (message) => (message as { kind?: string }).kind === "sessionRecovered"
    ) as SessionRecoveryMessage;
    expect(offer).toMatchObject({
      kind: "sessionRecovered",
      context: { revision: 0, request: { kind: "previewStep" } },
      result: { kind: "stepPreview", revision: 1 }
    });
    expect("snapshot" in offer).toBe(false);
    expect(readPage).not.toHaveBeenCalled();
    expect(harness.posted).toHaveLength(1);
    await harness.receive({
      kind: "updateViewState",
      state: { columnWidths: [], viewport: { firstVisibleRow: 1, scrollLeft: 0 } }
    });
    expect(harness.posted).toHaveLength(1);
    await harness.receive({ kind: "setViewContext", viewContextId: "recovery:never-offered" });
    expect(setViewContext).not.toHaveBeenCalled();
    await harness.receive({
      kind: "setViewContext",
      viewContextId: offer.offeredViewContextId
    });
    expect(setViewContext).toHaveBeenLastCalledWith(metadata.sessionId, offer.offeredViewContextId);
    await vi.waitFor(() =>
      expect(harness.posted.some((message) => (message as { kind?: string }).kind === "rendererSynchronization")).toBe(
        true
      )
    );
    expect(harness.posted.some((message) => (message as { kind?: string }).kind === "sessionOpened")).toBe(false);
    await harness.receive(pageMessage("after-recovery", offer.offeredViewContextId));
    expect(request.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "getPage", revision: 1 });
    await harness.receive({
      kind: "setViewContext",
      viewContextId: offer.offeredViewContextId
    });
    expect(setViewContext).toHaveBeenCalledTimes(2);
    await harness.receive({
      kind: "setViewContext",
      viewContextId: "recovery:retired-other-offer"
    });
    expect(setViewContext).toHaveBeenCalledTimes(2);
  });

  it.each(["requestSessionSnapshot", "ready", "retire-then-ready"] as const)(
    "preserves the recovered failure owner across %s",
    async (signal) => {
      let notify!: (replacement: SessionRuntimeReplacement) => void;
      const release = deferred<void>();
      const started = deferred<void>();
      const replacement: SessionRuntimeReplacement = {
        sessionId: metadata.sessionId,
        isCurrent: () => true,
        captureView: () => () => true,
        readPage: vi.fn<SessionRuntimeReplacement["readPage"]>(async () => ({
          response: { kind: "page", revision: 0, metadata, page, viewRequestId: "owned-fallback" },
          isCurrent: () => true
        }))
      };
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind !== "getPage" && candidate.kind !== "previewStep")
          throw new Error(`Unexpected ${candidate.kind}`);
        if (signal !== "retire-then-ready") notify(replacement);
        started.resolve();
        await release.promise;
        return {
          kind: "error",
          code: "r_kernel_changed",
          message: "Original failure",
          recoverable: true,
          sessionId: metadata.sessionId,
          ...(candidate.kind === "getPage" ? { viewRequestId: candidate.viewRequestId } : {})
        };
      });
      const harness = createPanelHarness({
        request,
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        },
        getSessionPresentation: () => ({ sessionId: metadata.sessionId, revision: 0, code: "clean_df = df" }),
        getViewState: () => ({ columnWidths: new Map(), viewport: { firstVisibleRow: 0, scrollLeft: 0 } })
      });
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      const synchronization = latestRendererSynchronization(harness.posted);
      await harness.receive({ kind: "setViewContext", viewContextId: "original-view" });
      harness.posted.length = 0;
      const failed = harness.receive(
        signal === "retire-then-ready"
          ? {
              kind: "runtimeRequest",
              request: {
                kind: "previewStep",
                step: { id: "lower", kind: "lowerText", params: { column: { id: "c:0", name: "city" } } },
                offset: 0,
                limit: 200,
                columnOffset: 0,
                columnLimit: 16
              }
            }
          : pageMessage("failed-next", "original-view")
      );
      await started.promise;
      if (signal === "retire-then-ready") {
        await harness.receive({
          kind: "rendererRetiring",
          syncId: synchronization.syncId,
          sessionId: synchronization.sessionId,
          revision: synchronization.revision
        });
        expect(OpenWranglerPanel.panelHydratedForSession(metadata.sessionId)).toBe(false);
        notify(replacement);
        await harness.receive({ kind: "ready" });
      } else await harness.receive({ kind: signal });
      expect(harness.posted.some((message) => (message as { kind?: string }).kind === "sessionOpened")).toBe(false);
      release.resolve();
      await failed;
      await vi.waitFor(() =>
        expect(harness.posted.some((message) => (message as { kind?: string }).kind === "sessionRecovered")).toBe(true)
      );
      const offer = harness.posted.find(
        (message) => (message as { kind?: string }).kind === "sessionRecovered"
      ) as SessionRecoveryMessage;
      expect(replacement.readPage).toHaveBeenCalledOnce();
      if (signal !== "requestSessionSnapshot") {
        expect(offer.context).toMatchObject({ request: null, viewContextId: null, lastPageRequestId: null });
        expect(offer.result).toBeUndefined();
      } else {
        expect(offer.context).toMatchObject({
          request: { kind: "getPage", viewRequestId: "failed-next" },
          viewContextId: "original-view"
        });
        expect(offer.result).toMatchObject({
          kind: "error",
          code: "r_kernel_changed",
          message: "Original failure",
          viewRequestId: "failed-next"
        });
      }
      expect(offer.snapshot).toMatchObject({ kind: "sessionOpened", metadata, page, summaries: [] });
      expect(harness.posted.some((message) => (message as { kind?: string }).kind === "error")).toBe(false);
    }
  );

  it("returns focus to the editor group after a Quick Pick", async () => {
    const executeCommand = vi.spyOn(commands, "executeCommand").mockResolvedValue(undefined);

    await restoreEditorGroupAfterQuickPick();

    expect(executeCommand).toHaveBeenCalledOnce();
    expect(executeCommand).toHaveBeenCalledWith("workbench.action.focusActiveEditorGroup");
  });

  it("keeps the native Quick Pick fallback when a fork lacks the focus command", async () => {
    const executeCommand = vi.spyOn(commands, "executeCommand").mockRejectedValue(new Error("command unavailable"));

    await expect(restoreEditorGroupAfterQuickPick()).resolves.toBeUndefined();

    expect(executeCommand).toHaveBeenCalledWith("workbench.action.focusActiveEditorGroup");
  });

  it.each([
    ["react", "Open Wrangler webview rendering stopped. A renderer reload was offered."],
    ["message", "Open Wrangler webview message handling stopped. A renderer reload was offered."]
  ] as const)("records a fixed %s failure without changing the session or renderer", async (phase, expected) => {
    const request = vi.fn(async () => openedResponse);
    const reportDiagnostic = vi.fn();
    const harness = createPanelHarness({ request, reportDiagnostic });
    await harness.open();
    harness.posted.length = 0;
    const originalHtml = harness.html;
    const originalAssignments = harness.htmlAssignmentCount;
    const originalRequests = request.mock.calls.length;

    await harness.receive({ kind: "webviewFailure", phase });

    expect(reportDiagnostic).toHaveBeenCalledOnce();
    expect(reportDiagnostic).toHaveBeenCalledWith(expected);
    expect(request).toHaveBeenCalledTimes(originalRequests);
    expect(harness.html).toBe(originalHtml);
    expect(harness.htmlAssignmentCount).toBe(originalAssignments);
    expect(harness.posted).toEqual([]);
  });

  it.each([
    { code: "engine_error", sessionId: "session", expectedCode: "engine_error", matches: true, sinkThrows: false },
    { code: "private_customer_token", sessionId: undefined, expectedCode: "other", matches: null, sinkThrows: false },
    {
      code: "stale_request",
      sessionId: "private-other-session",
      expectedCode: "stale_request",
      matches: false,
      sinkThrows: true
    }
  ])("records bounded Apply failure $expectedCode without changing its response", async (scenario) => {
    const failure: OpenWranglerResponse = {
      kind: "error",
      code: scenario.code,
      message: "Private dataframe contents must not enter the diagnostic.",
      detail: "Private generated code must not enter the diagnostic.",
      recoverable: false,
      ...(scenario.sessionId === undefined ? {} : { sessionId: scenario.sessionId })
    };
    const request = vi.fn(async () => failure);
    const reportDiagnostic = vi.fn((_message: string) => {
      if (scenario.sinkThrows) throw new Error("Diagnostic sink unavailable");
    });
    const harness = createPanelHarness(
      { request, reportDiagnostic },
      { openResponse: { ...openedResponse, metadata: { ...metadata, revision: 7 } } }
    );
    await harness.open();
    harness.posted.length = 0;

    await harness.receive({
      kind: "runtimeRequest",
      request: { kind: "applyDraft", offset: 0, limit: 200, columnOffset: 0, columnLimit: 16 }
    });

    expect(request).toHaveBeenCalledOnce();
    expect(harness.posted).toEqual([failure]);
    expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith(
      `Open Wrangler Apply returned an error: ${JSON.stringify({
        code: scenario.expectedCode,
        recoverable: false,
        requestedRevision: 7,
        responseSessionMatches: scenario.matches
      })}`
    );
  });

  it.each(["Apply", "plan rewrite"] as const)(
    "publishes %s and its viewport once in the same packet",
    async (action) => {
      const step = { id: "lower-city", kind: "lowerText" as const, params: { column: { id: "c:0", name: "city" } } };
      const initial: SessionOpenedResponse = {
        ...openedResponse,
        metadata: {
          ...metadata,
          ...(action === "Apply" ? { draftStep: step } : { steps: [step], latestStepInputSchema: metadata.schema })
        }
      };
      const updated: OpenWranglerResponse = {
        kind: "planUpdated",
        action: "apply",
        revision: 1,
        metadata: {
          ...metadata,
          revision: 1,
          ...(action === "Apply" ? { steps: [step], latestStepInputSchema: metadata.schema } : {})
        },
        page,
        code: "clean_df = df"
      };
      const state: GridViewState = {
        columnWidths: new Map([["c:0", 275]]),
        selectedColumnId: "c:0",
        viewport: { firstVisibleRow: 1, scrollLeft: 35 }
      };
      const request = vi.fn(async () => updated);
      const rewriteCleaningPlan = vi.fn(async () => updated);
      const harness = createPanelHarness(
        { request, rewriteCleaningPlan, getViewState: () => state },
        { openResponse: initial }
      );
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      await vi.waitFor(() => expect(latestRendererSynchronization(harness.posted).layoutTransitionPending).toBe(false));
      await acknowledgeLatestRendererSynchronization(harness);
      harness.posted.length = 0;

      await harness.receive(
        action === "Apply"
          ? {
              kind: "runtimeRequest",
              request: { kind: "applyDraft", offset: 0, limit: 200, columnOffset: 0, columnLimit: 16 }
            }
          : {
              kind: "rewriteCleaningPlan",
              action: "deleteStep",
              stepId: step.id,
              offset: 0,
              limit: 200,
              columnOffset: 0,
              columnLimit: 16
            }
      );
      await vi.waitFor(() => expect(harness.posted.some(isRendererSynchronizationMessage)).toBe(true));
      const marker = latestRendererSynchronization(harness.posted);
      expect(marker).toMatchObject({ sessionId: metadata.sessionId, revision: 1, layoutTransitionPending: false });
      expect(harness.posted).toEqual([
        { ...updated, viewState: { ...state, columnWidths: [["c:0", 275]] } },
        { kind: "importOptionsState", busy: false },
        marker
      ]);
      expect(request).toHaveBeenCalledTimes(action === "Apply" ? 1 : 0);
      expect(rewriteCleaningPlan).toHaveBeenCalledTimes(action === "plan rewrite" ? 1 : 0);
      await acknowledgeLatestRendererSynchronization(harness);
      expect(harness.posted).toHaveLength(3);
    }
  );

  it.each(["successful Apply", "other request error", "thrown Apply"] as const)(
    "does not report a returned Apply failure for %s",
    async (scenario) => {
      const response: OpenWranglerResponse =
        scenario === "successful Apply"
          ? {
              kind: "planUpdated",
              action: "apply",
              revision: 1,
              metadata: { ...metadata, revision: 1 },
              page,
              code: "clean_df = df"
            }
          : { kind: "error", code: "engine_error", message: "Refused", recoverable: true };
      const request = vi.fn(async () => {
        if (scenario === "thrown Apply") throw new Error("Forwarding failed");
        return response;
      });
      const reportDiagnostic = vi.fn();
      const harness = createPanelHarness({ request, reportDiagnostic });
      await harness.open();
      harness.posted.length = 0;
      await harness.receive({
        kind: "runtimeRequest",
        request: {
          kind: scenario === "other request error" ? "discardDraft" : "applyDraft",
          offset: 0,
          limit: 200,
          columnOffset: 0,
          columnLimit: 16
        }
      });
      expect(request).toHaveBeenCalledOnce();
      expect(reportDiagnostic).not.toHaveBeenCalled();
      expect(harness.posted).toContainEqual(
        scenario === "thrown Apply"
          ? { kind: "error", code: "bridge_error", message: "Forwarding failed", recoverable: true }
          : response
      );
    }
  );

  it.each(["disposed", "recovery-held"] as const)(
    "records a returned Apply failure while its publication is %s",
    async (state) => {
      let notify!: (replacement: SessionRuntimeReplacement) => void;
      const result = deferred<OpenWranglerResponse>();
      const request = vi.fn(async () => result.promise);
      const reportDiagnostic = vi.fn();
      const harness = createPanelHarness({
        request,
        reportDiagnostic,
        onDidReplaceRuntime: (listener) => {
          notify = listener;
          return { dispose() {} };
        }
      });
      await harness.open();
      harness.posted.length = 0;
      const applying = harness.receive({
        kind: "runtimeRequest",
        request: { kind: "applyDraft", offset: 0, limit: 200, columnOffset: 0, columnLimit: 16 }
      });
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      if (state === "disposed") harness.dispose();
      else
        notify({
          sessionId: metadata.sessionId,
          isCurrent: () => true,
          captureView: () => () => true,
          readPage: vi.fn()
        });
      result.resolve({
        kind: "error",
        code: "engine_error",
        message: "Refused",
        recoverable: true,
        sessionId: metadata.sessionId
      });
      await applying;
      expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith(
        'Open Wrangler Apply returned an error: {"code":"engine_error","recoverable":true,"requestedRevision":0,"responseSessionMatches":true}'
      );
      expect(harness.posted.some((message) => (message as { kind?: string }).kind === "error")).toBe(false);
    }
  );

  describe("side bar reveal", () => {
    const sideBarView = { visible: false, onDidChangeVisibility: () => ({ dispose: () => undefined }) };
    let sideBarTracking: vscode.Disposable | undefined;
    const reveals = (executeCommand: { mock: { calls: readonly (readonly unknown[])[] } }) =>
      executeCommand.mock.calls.filter(([command]) => command === "openWrangler.operations.open");

    beforeEach(() => {
      sideBarView.visible = false;
      sideBarTracking = trackSideBarViews([["openWrangler.operations", sideBarView]]);
    });
    afterEach(() => sideBarTracking?.dispose());

    it("reveals the side bar without moving focus when a panel first becomes active and on each panel switch", () => {
      const executeCommand = vi.spyOn(commands, "executeCommand");
      const first = createPanelHarness({ request: vi.fn(async () => openedResponse) });
      expect(reveals(executeCommand)).toEqual([["openWrangler.operations.open", { preserveFocus: true }]]);

      const second = createPanelHarness({ request: vi.fn(async () => openedResponse) }, { active: false });
      expect(reveals(executeCommand)).toHaveLength(1);
      second.activate();
      expect(reveals(executeCommand)).toHaveLength(2);
      first.activate();
      expect(reveals(executeCommand)).toHaveLength(3);
    });

    it("does not reveal again while the same panel keeps focus or returns from another editor group", () => {
      const executeCommand = vi.spyOn(commands, "executeCommand");
      const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
      executeCommand.mockClear();

      harness.deactivate();
      harness.activate();
      harness.activate();
      expect(reveals(executeCommand)).toHaveLength(0);

      harness.hide();
      harness.activate();
      expect(reveals(executeCommand)).toHaveLength(1);
    });

    it("leaves the side bar alone while an Open Wrangler view is showing or when the setting is off", () => {
      const executeCommand = vi.spyOn(commands, "executeCommand");
      sideBarView.visible = true;
      createPanelHarness({ request: vi.fn(async () => openedResponse) });
      expect(reveals(executeCommand)).toHaveLength(0);

      sideBarView.visible = false;
      vi.spyOn(workspace, "getConfiguration").mockReturnValue({
        get: (key: string, fallback?: unknown) => (key === "revealSideBar" ? false : fallback)
      } as unknown as vscode.WorkspaceConfiguration);
      createPanelHarness({ request: vi.fn(async () => openedResponse) }, { active: false }).activate();
      expect(reveals(executeCommand)).toHaveLength(0);
    });
  });

  it("keeps native actions on the visible session after sidebar focus and clears them when hidden", async () => {
    const setActiveSession = vi.fn();
    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse), setActiveSession });
    await harness.open();
    harness.posted.length = 0;
    setActiveSession.mockClear();
    harness.deactivate();

    expect(setActiveSession).not.toHaveBeenCalledWith(undefined);
    expect(OpenWranglerPanel.sendEditorAction({ action: "openFilters", column: "city" })).toBe(true);
    expect(harness.posted).toEqual([{ kind: "editorAction", action: "openFilters", column: "city" }]);
    harness.posted.length = 0;

    const action = {
      action: "changeViewSort" as const,
      column: "city",
      sortAction: "remove" as const,
      expectedSessionId: "session",
      expectedSortModelSignature: "[]",
      expectedSortIndex: 0
    };
    expect(OpenWranglerPanel.sendEditorAction(action)).toBe(true);
    expect(harness.posted).toEqual([{ kind: "editorAction", ...action }]);

    harness.posted.length = 0;
    expect(OpenWranglerPanel.sendEditorAction({ ...action, expectedSessionId: "stale-session" })).toBe(false);
    expect(harness.posted).toEqual([]);

    harness.hide();
    expect(setActiveSession).toHaveBeenLastCalledWith(undefined);
    expect(OpenWranglerPanel.sendEditorAction({ action: "openFilters", column: "city" })).toBe(false);
  });

  it("routes applied-step selections to the exact visible session without stealing sidebar focus", async () => {
    const firstResponse: SessionOpenedResponse = {
      ...openedResponse,
      metadata: { ...openedResponse.metadata, sessionId: "session-one" }
    };
    const secondResponse: SessionOpenedResponse = {
      ...openedResponse,
      metadata: { ...openedResponse.metadata, sessionId: "session-two" }
    };
    const first = createPanelHarness({ request: vi.fn(async () => firstResponse) }, { openResponse: firstResponse });
    const second = createPanelHarness({ request: vi.fn(async () => secondResponse) }, { openResponse: secondResponse });
    await first.open();
    await second.open();
    await first.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(first);
    await second.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(second);
    first.posted.length = 0;
    second.posted.length = 0;

    expect(
      await OpenWranglerPanel.sendEditorActionForSession({
        action: "selectStep",
        expectedSessionId: "session-one",
        expectedRevision: 0,
        stepId: "clone-score"
      })
    ).toBe(true);
    expect(first.posted).toEqual([
      {
        kind: "editorAction",
        action: "selectStep",
        expectedSessionId: "session-one",
        expectedRevision: 0,
        stepId: "clone-score"
      }
    ]);
    expect(second.posted).toEqual([]);
    expect(first.reveal).not.toHaveBeenCalled();
    expect(second.reveal).not.toHaveBeenCalled();

    expect(
      await OpenWranglerPanel.sendEditorActionForSession({
        action: "selectStep",
        expectedSessionId: "retired-session",
        expectedRevision: 0,
        stepId: "clone-score"
      })
    ).toBe(false);
  });

  it.each(["openOperation", "openDatasetSummary"] as const)(
    "reveals exact-session %s after hydration",
    async (action) => {
      const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
      await harness.open();
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      harness.posted.length = 0;
      harness.reveal.mockClear();

      await expect(
        OpenWranglerPanel.sendEditorActionForSession({
          action,
          expectedSessionId: openedResponse.metadata.sessionId,
          expectedRevision: openedResponse.metadata.revision
        })
      ).resolves.toBe(true);

      expect(harness.reveal).toHaveBeenCalledWith(expect.anything(), false);
      expect(harness.posted).toEqual([
        {
          kind: "editorAction",
          action,
          expectedSessionId: openedResponse.metadata.sessionId,
          expectedRevision: openedResponse.metadata.revision
        }
      ]);
    }
  );

  it("reports a failed exact-session editor-action delivery", async () => {
    const harness = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        postMessage: async (message) =>
          !(message && typeof message === "object" && (message as { kind?: unknown }).kind === "editorAction")
      }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);

    await expect(
      OpenWranglerPanel.sendEditorActionForSession({
        action: "selectStep",
        expectedSessionId: openedResponse.metadata.sessionId,
        expectedRevision: openedResponse.metadata.revision,
        stepId: "clone-score"
      })
    ).resolves.toBe(false);
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);
    expect(harness.htmlAssignmentCount).toBe(2);
  });

  it("loads the production webview as an ES module under a restrictive nonce CSP", async () => {
    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
    await harness.open();
    const script = harness.html.match(/<script type="module" nonce="([0-9a-f]{32})" src="([^"]+)"><\/script>/u);
    const style = harness.html.match(/<link rel="stylesheet" href="([^"]+)">/u);
    const csp = harness.html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/u)?.[1];
    expect(script).not.toBeNull();
    const nonce = script?.[1];
    expect(csp).toBe(
      `default-src 'none'; img-src mock-webview; style-src mock-webview 'unsafe-inline'; font-src mock-webview; script-src mock-webview 'nonce-${nonce}';`
    );
    expect(csp).not.toContain("https:");
    expect(script?.[2].replaceAll("\\", "/")).toBe("file:///extension/media/webview.js");
    expect(style?.[1].replaceAll("\\", "/")).toBe("file:///extension/media/webview.css");
    expect(harness.html).toContain('data-fetch-column-block-size="16"');
  });

  it("falls back before malformed bootstrap settings can enter webview markup", () => {
    const dangerous =
      '"><script id="configuration-injection">globalThis.compromised = true</script>&\u2028\u2029\ud800';
    vi.spyOn(workspace, "getConfiguration").mockReturnValue({
      get: (key: string, fallback?: unknown): unknown =>
        ["fetchBlockSize", "fetchColumnBlockSize", "defaultColumnWidth", "insightsOnOpen", "filterMode"].includes(key)
          ? dangerous
          : fallback
    } as vscode.WorkspaceConfiguration);

    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });

    expect(harness.html).toContain(
      '<body data-fetch-block-size="200" data-fetch-column-block-size="16" data-default-column-width="190" data-insights-on-open="true" data-filter-mode="basic"'
    );
    expect(harness.html).not.toContain(dangerous);
    expect(harness.html).not.toContain("configuration-injection");
  });

  it("serializes valid bootstrap settings without changing the nonce CSP", () => {
    vi.spyOn(workspace, "getConfiguration").mockReturnValue({
      get: (key: string, fallback?: unknown): unknown =>
        key === "fetchBlockSize"
          ? 25
          : key === "fetchColumnBlockSize"
            ? 256
            : key === "defaultColumnWidth"
              ? 320.5
              : key === "insightsOnOpen"
                ? false
                : key === "filterMode"
                  ? "advanced"
                  : fallback
    } as vscode.WorkspaceConfiguration);

    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
    const nonce = harness.html.match(/<script type="module" nonce="([0-9a-f]{32})"/u)?.[1];
    expect(harness.html).toContain(
      '<body data-fetch-block-size="25" data-fetch-column-block-size="256" data-default-column-width="320.5" data-insights-on-open="false" data-filter-mode="advanced" data-can-change-import-options="true">'
    );
    expect(harness.html).toContain(
      `default-src 'none'; img-src mock-webview; style-src mock-webview 'unsafe-inline'; font-src mock-webview; script-src mock-webview 'nonce-${nonce}';`
    );
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 10_000])(
    "falls back before numeric bootstrap value %s reaches HTML",
    (invalid) => {
      vi.spyOn(workspace, "getConfiguration").mockReturnValue({
        get: (key: string, fallback?: unknown): unknown =>
          ["fetchBlockSize", "fetchColumnBlockSize", "defaultColumnWidth", "insightsOnOpen", "filterMode"].includes(key)
            ? invalid
            : fallback
      } as vscode.WorkspaceConfiguration);

      const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
      expect(harness.html).toContain(
        '<body data-fetch-block-size="200" data-fetch-column-block-size="16" data-default-column-width="190" data-insights-on-open="true" data-filter-mode="basic"'
      );
      expect(harness.html).not.toContain(`="${String(invalid)}"`);
    }
  );

  it("brands every workbench tab with theme-specific Open Wrangler action icons", () => {
    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });

    const iconPath = harness.iconPath as { light: vscode.Uri; dark: vscode.Uri };
    expect(iconPath.light.toString()).toBe("file:///extension/media/action-icon-light.svg");
    expect(iconPath.dark.toString()).toBe("file:///extension/media/action-icon-dark.svg");
  });

  it("exposes import reconfiguration only for configurable file formats", () => {
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const configurable = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        source: {
          kind: "file",
          label: "records.CSV",
          path: "/workspace/records.CSV"
        }
      }
    );
    const parquet = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        source: {
          kind: "file",
          label: "records.parquet",
          path: "/workspace/records.parquet"
        }
      }
    );
    const notebook = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        source: {
          kind: "notebookVariable",
          label: "frame",
          variableName: "frame",
          uri: "file:///workspace/example.ipynb"
        }
      }
    );

    expect(configurable.html).toContain('data-can-change-import-options="true"');
    expect(parquet.html).toContain('data-can-change-import-options="false"');
    expect(notebook.html).toContain('data-can-change-import-options="false"');
    expect(executeCommand).toHaveBeenCalledWith("setContext", "openWrangler.canChangeImportOptions", true);
    expect(executeCommand).toHaveBeenCalledWith("setContext", "openWrangler.canChangeImportOptions", false);
  });

  it.each([
    ["main", 'Open Wrangler: "main"."orders" (database.csv)'],
    ["archive", 'Open Wrangler: "archive"."orders" (database.csv)']
  ])("names the %s database table while keeping its import and backend controls unavailable", async (schema, title) => {
    const source: SessionSource = {
      kind: "file",
      label: "database.csv",
      path: "/workspace/database.csv",
      importOptions: { duckdbSchema: schema, duckdbTable: "orders" }
    };
    const opened: SessionOpenedResponse = {
      ...openedResponse,
      metadata: {
        ...metadata,
        source,
        backend: "duckdb",
        mode: "viewing",
        capabilities: {
          ...metadata.capabilities,
          editable: false,
          exportCsv: false,
          exportParquet: false,
          supportedOperations: []
        }
      }
    };
    const reconfigureFileSession = vi.fn(async () => opened);
    const request = vi.fn<OpenWranglerBridge["request"]>(async () => opened);
    const harness = createPanelHarness(
      { request, reconfigureFileSession },
      { source, openResponse: opened, createViaFactory: true, delegateOpen: true }
    );
    expect(harness.title).toBe(title);
    await harness.open();
    expect(request.mock.calls[0]?.[0]).toMatchObject({ kind: "openSession", source });
    expect(harness.html).toContain('data-can-change-import-options="false"');
    panelPromptMocks.showQuickPick.mockClear();
    await harness.receive({ kind: "changeImportOptions" });
    await harness.receive({ kind: "changeBackend" });
    expect(panelPromptMocks.showQuickPick).not.toHaveBeenCalled();
    expect(promptImportOptions).not.toHaveBeenCalled();
    expect(reconfigureFileSession).not.toHaveBeenCalled();
  });

  it("never routes import reconfiguration to a hidden panel", async () => {
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => openedResponse);
    const bridge: OpenWranglerBridge = {
      request: vi.fn(async () => openedResponse),
      reconfigureFileSession,
      setActiveSession: vi.fn()
    };
    const harness = createPanelHarness(bridge, {
      source: {
        kind: "file",
        label: "records.csv",
        path: "/workspace/records.csv"
      }
    });
    await harness.open();
    panelPromptMocks.showQuickPick.mockClear();
    executeCommand.mockClear();

    harness.hide();
    const handled = await OpenWranglerPanel.changeActiveImportOptions();

    expect(handled).toBe(false);
    expect(panelPromptMocks.showQuickPick).not.toHaveBeenCalled();
    expect(promptImportOptions).not.toHaveBeenCalled();
    expect(reconfigureFileSession).not.toHaveBeenCalled();
    expect(bridge.setActiveSession).toHaveBeenLastCalledWith(undefined);
    expect(executeCommand).toHaveBeenLastCalledWith("setContext", "openWrangler.canChangeImportOptions", false);
  });

  it("switches a file session through the native engine picker and remembers the confirmed choice", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const opened = responseForSource(source);
    const configured: SessionOpenedResponse = {
      ...opened,
      metadata: { ...opened.metadata, revision: 1, backend: "pandas" }
    };
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => configured);
    const workspaceState = {
      get: vi.fn(() => undefined),
      update: vi.fn(async () => undefined)
    };
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => opened),
        reconfigureFileSession
      },
      { source, openResponse: opened, backendPreference: "auto", workspaceState }
    );
    await harness.open();
    workspaceState.update.mockClear();
    panelPromptMocks.showQuickPick.mockImplementation(async (items, options) => {
      if (options?.title !== "Dataframe engine") return undefined;
      return (items as Array<{ backend: DataBackend }>).find((item) => item.backend === "pandas");
    });

    await harness.receive({ kind: "changeBackend" });

    expect(panelPromptMocks.showQuickPick).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ label: "Python · Polars", description: "Current", backend: "polars" }),
        expect.objectContaining({ label: "Python · DuckDB", description: undefined, backend: "duckdb" }),
        expect.objectContaining({ label: "Python · Pandas", description: undefined, backend: "pandas" }),
        expect.objectContaining({ label: "R · dplyr", description: undefined, backend: "r", rLibrary: "dplyr" })
      ]),
      expect.objectContaining({ title: "Dataframe engine", placeHolder: "Current: Python · Polars" }),
      expect.anything()
    );
    expect(reconfigureFileSession).toHaveBeenCalledWith("session", 0, source, {
      cancellation: expect.anything(),
      backendPreference: "pandas",
      plan: "current"
    });
    expect(workspaceState.update).toHaveBeenCalledWith(
      CONFIRMED_FILE_CONFIGURATIONS_STORAGE_KEY,
      expect.objectContaining({
        entries: [expect.objectContaining({ backend: "pandas", backendPreference: "pandas" })]
      })
    );
    expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: true });
    expect(harness.posted).toContainEqual({
      kind: "importOptionsState",
      busy: true,
      activity: "Switching to Python · Pandas…",
      pendingEngine: "Python · Pandas"
    });
    expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: false });
  });

  it.each([
    {
      name: "cancelled from the webview",
      cancel: true,
      response: { kind: "error", code: "cancelled", message: "The switch was cancelled.", recoverable: true },
      error: undefined
    },
    {
      name: "that fails",
      cancel: false,
      response: {
        kind: "error",
        code: "import_state_replay_failed",
        message: "Python · Pandas could not replay Lowercase.",
        recoverable: true
      },
      error: "Python · Pandas could not replay Lowercase."
    }
  ] as const)("keeps the previous engine after a switch $name", async ({ cancel, response, error }) => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv"
    };
    const opened = responseForSource(source);
    const reconfiguration = deferred<OpenWranglerResponse>();
    const reconfigureFileSession = vi.fn<NonNullable<OpenWranglerBridge["reconfigureFileSession"]>>(
      async () => reconfiguration.promise
    );
    const harness = createPanelHarness(
      { request: vi.fn(async () => opened), reconfigureFileSession },
      { source, openResponse: opened }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    panelPromptMocks.showQuickPick.mockImplementation(async (items) =>
      (items as FileEngine[]).find((item) => item.backend === "pandas")
    );
    const switching = harness.receive({ kind: "changeBackend" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    const cancellation = reconfigureFileSession.mock.calls[0]?.[3]?.cancellation;
    if (cancel) await harness.receive({ kind: "cancelImportChange" });
    expect(cancellation?.isCancellationRequested).toBe(cancel);

    reconfiguration.resolve({ ...response, sessionId: "session" });
    await switching;

    expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: false });
    const errors = harness.posted.filter(
      (message): message is ErrorResponse => (message as { kind?: unknown }).kind === "error"
    );
    expect([...new Set(errors.map(({ message }) => message))]).toEqual(error ? [error] : []);
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual(
      expect.objectContaining({
        kind: "sessionOpened",
        metadata: expect.objectContaining({ sessionId: "session", backend: "polars" })
      })
    );
  });

  it("shows a reloaded webview the engine switch still in progress", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv"
    };
    const opened = responseForSource(source);
    const reconfiguration = deferred<OpenWranglerResponse>();
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => reconfiguration.promise);
    const harness = createPanelHarness(
      { request: vi.fn(async () => opened), reconfigureFileSession },
      { source, openResponse: opened }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    panelPromptMocks.showQuickPick.mockImplementation(async (items) =>
      (items as FileEngine[]).find((item) => item.backend === "pandas")
    );
    const switching = harness.receive({ kind: "changeBackend" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    harness.posted.length = 0;

    await harness.receive({ kind: "ready" });

    expect(harness.posted).toContainEqual({
      kind: "importOptionsState",
      busy: true,
      activity: "Switching to Python · Pandas…",
      pendingEngine: "Python · Pandas"
    });
    reconfiguration.resolve({
      ...opened,
      metadata: { ...opened.metadata, revision: 1, backend: "pandas" }
    });
    await switching;
    expect(harness.posted.at(-1)).not.toMatchObject({ kind: "importOptionsState", busy: true });
  });

  it.each([
    ["polars", "r", "csv", "linux"],
    ["r", "pandas", "csv", "win32"],
    ["polars", "r", "parquet", "darwin"],
    ["polars", "r", "jsonl", "linux"],
    ["pandas", "r", "xlsx", "win32"]
  ] as const)(
    "switches %s files to %s in this tab and replays the plan there (%s, %s)",
    async (backend, target, extension, platform) => {
      const supportsDocument = rscriptPath.supportsRscriptExecution(platform);
      const supportsFile = rscriptPath.supportsRFileExecution(platform);
      vi.spyOn(rscriptPath, "supportsRscriptExecution").mockReturnValue(supportsDocument);
      vi.spyOn(rscriptPath, "supportsRFileExecution").mockReturnValue(supportsFile);
      const source: SessionSource = {
        kind: "file",
        label: `records.${extension}`,
        path: `/workspace/records.${extension}`,
        uri: `file:///workspace/records.${extension}`
      };
      const step: TransformStep = {
        id: "lower-city",
        kind: "lowerText",
        params: { column: { id: "c:0", name: "city" } }
      };
      const engineMetadata = (engine: typeof backend | typeof target, revision: number): SessionMetadata => ({
        ...metadata,
        source,
        revision,
        backend: engine,
        ...(engine === "r" ? { rLibrary: "base" as const } : {}),
        steps: [step],
        latestStepInputSchema: metadata.schema
      });
      const opened: SessionOpenedResponse = { ...responseForSource(source), metadata: engineMetadata(backend, 0) };
      const switched: SessionOpenedResponse = { ...opened, metadata: engineMetadata(target, 1) };
      const closed = async (): Promise<OpenWranglerResponse> => ({ kind: "sessionClosed", sessionId: "session" });
      const originalRequest = vi.fn(closed);
      const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => switched);
      const targetBridge: OpenWranglerBridge = { request: vi.fn(closed), setActiveSession: vi.fn() };
      const selector = registerFileEngineBridges(() => targetBridge);
      const harness = createPanelHarness(
        { request: originalRequest, reconfigureFileSession },
        { source, backend, backendPreference: backend, openResponse: opened }
      );
      await harness.open();
      const targetEngine: FileEngine = target === "r" ? { backend: "r", rLibrary: "base" } : { backend: target };
      panelPromptMocks.showQuickPick.mockImplementation(async (items) => {
        const choice = (items as Array<FileEngine & { label: string }>).find(
          (item) => item.backend === targetEngine.backend && item.rLibrary === targetEngine.rLibrary
        );
        expect(choice).toMatchObject({
          label: target === "r" ? "R · base" : "Python · Pandas",
          description: "Replays 1 applied step"
        });
        return choice;
      });

      await harness.receive({ kind: "changeBackend" });

      expect(selector).toHaveBeenCalledExactlyOnceWith(source, targetEngine);
      expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();
      expect(reconfigureFileSession).toHaveBeenCalledExactlyOnceWith("session", 0, source, {
        cancellation: expect.anything(),
        backendPreference: target,
        ...(target === "r" ? { rLibrary: "base" } : {}),
        plan: "current",
        targetBridge
      });
      expect(harness.title).toContain(target === "r" ? "R · base" : "Python · Pandas");
      expect(targetBridge.setActiveSession).toHaveBeenCalledWith("session");
      harness.posted.length = 0;
      await harness.receive({ kind: "ready" });
      expect(harness.posted).toContainEqual(hostSnapshot(switched));
      harness.dispose();
      expect(targetBridge.request).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "closeSession", sessionId: "session" }),
        expect.anything()
      );
      expect(originalRequest).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: "closeSession" }),
        expect.anything()
      );
    }
  );

  it("does not start a late engine selection from a closed panel", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv"
    };
    const picker = deferred<FileEngine>();
    const reconfigureFileSession = vi.fn();
    const selector = registerFileEngineBridges(() => ({ request: vi.fn() }));
    const harness = createPanelHarness(
      { request: vi.fn(), reconfigureFileSession },
      { source, openResponse: responseForSource(source) }
    );
    await harness.open();
    panelPromptMocks.showQuickPick.mockReturnValueOnce(picker.promise);

    const changing = harness.receive({ kind: "changeBackend" });
    await vi.waitFor(() => expect(panelPromptMocks.showQuickPick).toHaveBeenCalledOnce());
    harness.dispose();
    picker.resolve({ backend: "r", rLibrary: "base" });
    await changing;

    expect(selector).not.toHaveBeenCalled();
    expect(reconfigureFileSession).not.toHaveBeenCalled();
  });

  it.each([
    {
      filename: "records.csv",
      original: { delimiter: ",", hasHeader: true },
      selected: { delimiter: ";", hasHeader: false },
      sheets: undefined
    },
    {
      filename: "book.xlsx",
      original: { sheetIndex: 0 },
      selected: { sheetName: " Sales " },
      sheets: ["Overview", " Sales ", "销售"]
    }
  ])(
    "reopens changed R import options for $filename in this tab on an R runtime for those options",
    async ({ filename, original, selected, sheets }) => {
      const source: SessionSource = {
        kind: "file",
        label: filename,
        path: `/workspace/${filename}`,
        uri: `file:///workspace/${filename}`,
        importOptions: original
      };
      const nextSource: SessionSource = { ...source, importOptions: selected };
      const opened: SessionOpenedResponse = {
        ...responseForSource(source),
        metadata: { ...metadata, backend: "r", rLibrary: "base", source }
      };
      const reopened: SessionOpenedResponse = {
        ...responseForSource(nextSource, 1),
        metadata: { ...opened.metadata, revision: 1, source: nextSource }
      };
      const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => reopened);
      const listExcelSheets = vi.fn(async () => sheets);
      const nextBridge: OpenWranglerBridge = {
        request: vi.fn(async (): Promise<OpenWranglerResponse> => ({ kind: "sessionClosed", sessionId: "session" }))
      };
      const selector = registerFileEngineBridges(() => nextBridge);
      const harness = createPanelHarness(
        { request: vi.fn(), reconfigureFileSession, listExcelSheets },
        { source, backend: "r", backendPreference: "r", openResponse: opened }
      );
      await harness.open();
      configureImportOptions(selected);

      await harness.receive({ kind: "changeImportOptions" });

      if (sheets) {
        expect(listExcelSheets).toHaveBeenCalledExactlyOnceWith("session", source, "r", {
          cancellation: expect.objectContaining({ isCancellationRequested: false })
        });
        expect(promptImportOptions).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ fsPath: source.path }),
          original,
          expect.objectContaining({ isCancellationRequested: false }),
          sheets
        );
      } else expect(listExcelSheets).not.toHaveBeenCalled();
      expect(selector).toHaveBeenCalledExactlyOnceWith(nextSource, { backend: "r", rLibrary: "base" });
      expect(reconfigureFileSession).toHaveBeenCalledExactlyOnceWith("session", 0, nextSource, {
        cancellation: expect.anything(),
        targetBridge: nextBridge
      });
      harness.posted.length = 0;
      await harness.receive({ kind: "ready" });
      expect(harness.posted).toContainEqual(hostSnapshot(reopened));
      harness.dispose();
      expect(nextBridge.request).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "closeSession", sessionId: "session" }),
        expect.anything()
      );
    }
  );

  it.each(["polars", "duckdb"] as const)(
    "installs and retries the requested %s backend without reopening its picker",
    async (backend) => {
      const source = { ...metadata.source, path: "/workspace/records.csv", uri: "file:///workspace/records.csv" };
      const opened = { ...responseForSource(source), metadata: { ...metadata, source, backend: "pandas" as const } };
      const configured = { ...opened, metadata: { ...opened.metadata, backend, revision: 1 } };
      const missing: ErrorResponse = {
        kind: "error",
        code: "missing_dependencies",
        message: "Required packages are missing.",
        recoverable: true
      };
      const reconfigureFileSession = vi
        .fn<NonNullable<OpenWranglerBridge["reconfigureFileSession"]>>()
        .mockResolvedValueOnce(missing)
        .mockResolvedValueOnce(configured);
      const installFileDependencies = vi.fn(async () => true);
      const harness = createPanelHarness(
        { request: vi.fn(), reconfigureFileSession, installFileDependencies },
        { source, openResponse: opened }
      );
      await harness.open();
      panelPromptMocks.showQuickPick.mockResolvedValue({ backend });
      await harness.receive({ kind: "changeBackend" });
      expect(harness.posted).toContainEqual(missing);
      expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: false });

      await harness.receive({ kind: "installRuntimeDependencies" });

      expect(installFileDependencies).toHaveBeenCalledWith(source, backend, { cancellation: expect.anything() });
      expect(installFileDependencies).toHaveBeenCalledOnce();
      expect(panelPromptMocks.showQuickPick).toHaveBeenCalledOnce();
      expect(reconfigureFileSession).toHaveBeenCalledTimes(2);
      expect(reconfigureFileSession).toHaveBeenLastCalledWith("session", 0, source, {
        cancellation: expect.anything(),
        backendPreference: backend,
        plan: "current"
      });
      expect(harness.posted).toContainEqual(hostSnapshot(configured));
      expect(harness.posted).toContainEqual({ kind: "runtimeDependencyInstallState", busy: true });
      expect(harness.posted).toContainEqual({ kind: "runtimeDependencyInstallState", busy: false });
      await harness.receive({ kind: "installRuntimeDependencies" });
      expect(installFileDependencies).toHaveBeenCalledOnce();
      expect(harness.posted.at(-1)).toEqual({ kind: "runtimeDependencyInstallState", busy: false });
    }
  );

  it.each(["declined", "failed", "revision", "backend", "import options", "closed"] as const)(
    "settles a %s backend dependency action without an obsolete retry",
    async (outcome) => {
      const source = { ...metadata.source, path: "/workspace/records.csv", uri: "file:///workspace/records.csv" };
      const opened = { ...responseForSource(source), metadata: { ...metadata, source, backend: "pandas" as const } };
      const missing: ErrorResponse = {
        kind: "error",
        code: "missing_dependencies",
        message: "Required packages are missing.",
        recoverable: true
      };
      const reconfigureFileSession = vi.fn(async () => missing);
      const installation = deferred<boolean>();
      const installFileDependencies = vi.fn<NonNullable<OpenWranglerBridge["installFileDependencies"]>>(async () => {
        const ready = await installation.promise;
        if (outcome === "failed") throw new Error("Installer failed.");
        return ready;
      });
      const nextMetadata = { ...opened.metadata, revision: 1 };
      const request = vi.fn(async (): Promise<OpenWranglerResponse> => ({
        kind: "planUpdated",
        action: "apply",
        revision: 1,
        metadata: nextMetadata,
        page,
        code: "df"
      }));
      const harness = createPanelHarness(
        { request, reconfigureFileSession, installFileDependencies },
        { source, openResponse: opened }
      );
      await harness.open();
      panelPromptMocks.showQuickPick.mockResolvedValue({ backend: "polars" });
      await harness.receive({ kind: "changeBackend" });
      harness.posted.length = 0;

      if (outcome === "revision") {
        await harness.receive({
          kind: "runtimeRequest",
          request: { kind: "applyDraft", offset: 0, limit: 200, columnOffset: 0, columnLimit: 16 }
        });
        await harness.receive({ kind: "installRuntimeDependencies" });
        expect(installFileDependencies).not.toHaveBeenCalled();
      } else {
        const action = harness.receive({ kind: "installRuntimeDependencies" });
        await vi.waitFor(() => expect(installFileDependencies).toHaveBeenCalledOnce());
        const duplicate = harness.receive({ kind: "installRuntimeDependencies" });
        let newer: Promise<void> | undefined;
        if (outcome === "backend") {
          panelPromptMocks.showQuickPick.mockResolvedValue({ backend: "pandas" });
          newer = harness.receive({ kind: "changeBackend" });
        } else if (outcome === "import options") {
          newer = harness.receive({ kind: "changeImportOptions" });
        } else if (outcome === "closed") harness.dispose();
        installation.resolve(outcome !== "declined");
        await Promise.all([action, duplicate, newer]);
        expect(installFileDependencies).toHaveBeenCalledOnce();
        if (outcome === "backend" || outcome === "import options" || outcome === "closed") {
          expect(installFileDependencies.mock.calls[0]?.[2]?.cancellation?.isCancellationRequested).toBe(true);
        }
      }

      expect(reconfigureFileSession).toHaveBeenCalledOnce();
      if (outcome !== "closed") {
        expect(harness.posted).toContainEqual({ kind: "runtimeDependencyInstallState", busy: false });
        if (outcome !== "revision") expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: false });
        if (outcome === "failed")
          expect(harness.posted).toContainEqual(
            expect.objectContaining({
              kind: "error",
              code: "dependency_install_failed",
              message: expect.stringContaining("recovered and validated")
            })
          );
        harness.posted.length = 0;
        await harness.receive({ kind: "ready" });
        expect(harness.posted).toContainEqual(
          hostSnapshot(outcome === "revision" ? { ...opened, metadata: nextMetadata, page, summaries: [] } : opened)
        );
      }
    }
  );

  it("keeps a newer plan snapshot when a rewrite completes during dependency installation", async () => {
    const source = { ...metadata.source, path: "/workspace/records.csv", uri: "file:///workspace/records.csv" };
    const step = { id: "lower-city", kind: "lowerText" as const, params: { column: { id: "c:0", name: "city" } } };
    const opened = {
      ...responseForSource(source),
      metadata: {
        ...metadata,
        source,
        backend: "pandas" as const,
        steps: [step],
        latestStepInputSchema: metadata.schema
      }
    };
    const missing: ErrorResponse = {
      kind: "error",
      code: "missing_dependencies",
      message: "Required packages are missing.",
      recoverable: true
    };
    const reconfigureFileSession = vi.fn(async () => missing);
    const installation = deferred<boolean>();
    const installFileDependencies = vi.fn(() => installation.promise);
    const rewrite = deferred<OpenWranglerResponse>();
    const rewriteCleaningPlan = vi.fn(() => rewrite.promise);
    const harness = createPanelHarness(
      { request: vi.fn(), reconfigureFileSession, installFileDependencies, rewriteCleaningPlan },
      { source, openResponse: opened }
    );
    await harness.open();
    panelPromptMocks.showQuickPick.mockResolvedValue({ backend: "polars" });
    await harness.receive({ kind: "changeBackend" });
    const rewriting = harness.receive({
      kind: "rewriteCleaningPlan",
      action: "deleteStep",
      stepId: step.id,
      offset: 0,
      limit: 200,
      columnOffset: 0,
      columnLimit: 16
    });
    expect(rewriteCleaningPlan).toHaveBeenCalledOnce();
    const installing = harness.receive({ kind: "installRuntimeDependencies" });
    await vi.waitFor(() => expect(installFileDependencies).toHaveBeenCalledOnce());
    const updated = { ...opened.metadata, revision: 1, steps: [], latestStepInputSchema: undefined };
    rewrite.resolve({ kind: "planUpdated", action: "apply", revision: 1, metadata: updated, page, code: "df" });
    await rewriting;
    installation.resolve(true);
    await installing;

    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(harness.posted).toContainEqual({ kind: "runtimeDependencyInstallState", busy: false });
    expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: false });
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted).toContainEqual(hostSnapshot({ ...opened, metadata: updated, page, summaries: [] }));
  });

  it("offers only engines that support the current file format and import options", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.xlsx",
      path: "/workspace/records.xlsx",
      uri: "file:///workspace/records.xlsx",
      importOptions: { sheetIndex: 0 }
    };
    const opened = responseForSource(source);
    const harness = createPanelHarness(
      { request: vi.fn(async () => opened), reconfigureFileSession: vi.fn() },
      { source, openResponse: opened, backendPreference: "auto" }
    );
    await harness.open();

    await harness.receive({ kind: "changeBackend" });

    const choices = panelPromptMocks.showQuickPick.mock.calls[0]?.[0] as Array<{
      label: string;
      backend: DataBackend;
    }>;
    expect(choices.map(({ backend }) => backend)).toEqual(["polars", "pandas", "r", "r", "r", "r"]);
    expect(choices.map(({ label }) => label)).toEqual([
      "Python · Polars",
      "Python · Pandas",
      "R · base",
      "R · dplyr",
      "R · data.table",
      "R · collapse"
    ]);
  });

  it.each([
    {
      name: "portable steps and a draft",
      steps: [lowerStep],
      draftStep: upperStep,
      description: "Replays 1 applied step and a draft"
    },
    {
      name: "saved work this tab already contains",
      steps: [lowerStep, upperStep],
      saved: { steps: [lowerStep], draftStep: undefined },
      description: "Replays 2 applied steps"
    },
    {
      name: "a saved draft this tab has applied",
      steps: [lowerStep, upperStep],
      saved: { steps: [lowerStep], draftStep: upperStep },
      description: "Replays 2 applied steps"
    },
    {
      name: "Custom code between R libraries",
      from: { backend: "r", rLibrary: "base" },
      to: { backend: "r", rLibrary: "dplyr" },
      steps: [customStep],
      description: "Replays 1 applied step"
    }
  ] satisfies CarriedEngineSwitch[])("carries $name to the selected engine without asking", async (scenario) => {
    const { quickPickItem, reconfigureFileSession } = await switchFileEngine(scenario, [undefined]);

    expect(quickPickItem).toMatchObject({ description: scenario.description });
    expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();
    expect(reconfigureFileSession.mock.calls.map((call) => call[3]?.plan)).toEqual(["current"]);
  });

  it.each([
    {
      name: "saved work that continues this tab's steps",
      to: { backend: "r", rLibrary: "dplyr" },
      steps: [lowerStep],
      saved: {
        steps: [
          { params: { column: { name: "city", id: "r:c:0" } }, kind: "lowerText", id: "lower-city" },
          { id: "upper-city", kind: "upperText", params: { column: { id: "r:c:0", name: "city" } } }
        ],
        draftStep: undefined
      },
      description: "Restores 2 applied steps"
    },
    {
      name: "saved work that applied this tab's draft",
      steps: [lowerStep],
      draftStep: upperStep,
      saved: { steps: [lowerStep, upperStep], draftStep: undefined },
      description: "Restores 2 applied steps"
    },
    {
      name: "a saved draft after this tab's steps",
      steps: [lowerStep],
      saved: { steps: [lowerStep], draftStep: elsewhereStep },
      description: "Restores 1 applied step and a draft"
    }
  ] satisfies CarriedEngineSwitch[])("restores $name without asking", async (scenario) => {
    const { quickPickItem, reconfigureFileSession } = await switchFileEngine(scenario, [undefined]);

    expect(quickPickItem).toMatchObject({ description: scenario.description });
    expect(panelPromptMocks.showWarningMessage).not.toHaveBeenCalled();
    expect(reconfigureFileSession.mock.calls.map((call) => call[3]?.plan)).toEqual(["saved"]);
  });

  it.each([
    {
      name: "other saved work",
      steps: [lowerStep],
      saved: { steps: [elsewhereStep], draftStep: undefined },
      description: "Has other saved work",
      message: "Python · Pandas has other saved work for this file",
      detail:
        "It has 1 applied step. This tab has 1 applied step. Switching back to Python · Polars restores this tab's work.",
      buttons: ["Restore saved work", "Use this tab's work"],
      plans: ["saved", "current"]
    },
    {
      name: "a saved draft where this tab has another step",
      steps: [lowerStep, upperStep],
      saved: { steps: [lowerStep], draftStep: elsewhereStep },
      description: "Has other saved work",
      message: "Python · Pandas has other saved work for this file",
      detail:
        "It has 1 applied step and a draft. This tab has 2 applied steps. Switching back to Python · Polars restores this tab's work.",
      buttons: ["Restore saved work", "Use this tab's work"],
      plans: ["saved", "current"]
    },
    {
      name: "saved work that has an edited version of this tab's step",
      steps: [lowerStep],
      saved: {
        steps: [
          { id: lowerStep.id, kind: "lowerText", params: { column: { id: "c:source:1", name: "state" } } },
          upperStep
        ],
        draftStep: undefined
      },
      description: "Has other saved work",
      message: "Python · Pandas has other saved work for this file",
      detail:
        "It has 2 applied steps. This tab has 1 applied step. Switching back to Python · Polars restores this tab's work.",
      buttons: ["Restore saved work", "Use this tab's work"],
      plans: ["saved", "current"]
    },
    {
      name: "a step the engine cannot run",
      steps: [lowerStep, customStep, upperStep],
      description: "Custom code can't move",
      message: "Custom code can't run with Python · Pandas",
      detail:
        "Custom code is written for Python · Polars dataframes. You can replay the step before it or start without steps. Switching back to Python · Polars restores this tab's work.",
      buttons: ["Replay the first step", "Start without steps"],
      plans: [{ steps: 1 }, { steps: 0 }]
    },
    {
      name: "steps before one the engine cannot run",
      steps: [lowerStep, upperStep, customStep],
      description: "Custom code can't move",
      message: "Custom code can't run with Python · Pandas",
      detail:
        "Custom code is written for Python · Polars dataframes. You can replay the 2 steps before it or start without steps. Switching back to Python · Polars restores this tab's work.",
      buttons: ["Replay the first 2 steps", "Start without steps"],
      plans: [{ steps: 2 }, { steps: 0 }]
    },
    {
      name: "a first step the engine cannot run",
      from: { backend: "r", rLibrary: "base" },
      steps: [customStep],
      description: "Custom code can't move",
      message: "Custom code can't run with Python · Pandas",
      detail:
        "Custom code is written for R dataframes. Python · Pandas can start without steps. Switching back to R · base restores this tab's work.",
      buttons: ["Start without steps"],
      plans: [{ steps: 0 }]
    },
    {
      name: "a draft the engine cannot run",
      to: { backend: "duckdb" },
      steps: [lowerStep],
      draftStep: explodeStep,
      description: "Explode list can't move",
      message: "Explode list can't run with Python · DuckDB",
      detail:
        "Explode list needs Python · Polars or R. The applied steps can move without the draft. Switching back to Python · Polars restores this tab's work.",
      buttons: ["Switch without the draft"],
      plans: [{ steps: 1 }]
    },
    {
      name: "other saved work and a step the engine cannot run",
      steps: [lowerStep, customStep],
      saved: { steps: [elsewhereStep], draftStep: undefined },
      description: "Custom code can't move",
      message: "Python · Pandas has other saved work for this file",
      detail:
        "It has 1 applied step. This tab has 2 applied steps. Custom code is written for Python · Polars dataframes. Switching back to Python · Polars restores this tab's work.",
      buttons: ["Restore saved work", "Replay the first step"],
      plans: ["saved", { steps: 1 }]
    }
  ] satisfies AskedEngineSwitch[])("asks how to switch with $name", async (scenario) => {
    const { quickPickItem, reconfigureFileSession } = await switchFileEngine(scenario, [
      ...scenario.buttons,
      undefined
    ]);

    expect(quickPickItem).toMatchObject({ description: scenario.description });
    expect(panelPromptMocks.showWarningMessage).toHaveBeenCalledTimes(scenario.buttons.length + 1);
    for (const call of panelPromptMocks.showWarningMessage.mock.calls) {
      expect(call).toEqual([scenario.message, { modal: true, detail: scenario.detail }, ...scenario.buttons]);
    }
    expect(reconfigureFileSession.mock.calls.map((call) => call[3]?.plan)).toEqual(scenario.plans);
  });

  it("coalesces native import commands and keeps them pending through the renderer-prepared transaction", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const opened = responseForSource(source);
    const reconfiguration = deferred<OpenWranglerResponse>();
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => reconfiguration.promise);
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => opened),
        reconfigureFileSession
      },
      { source, openResponse: opened }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    const importPrompt = deferred<ImportOptions>();
    vi.mocked(promptImportOptions).mockReturnValue(importPrompt.promise);
    harness.posted.length = 0;

    const command = OpenWranglerPanel.changeActiveImportOptions();
    const concurrentCommand = OpenWranglerPanel.changeActiveImportOptions();
    expect(concurrentCommand).toBe(command);
    await vi.waitFor(() => expect(harness.posted.some((message) => isRendererImportRequest(message))).toBe(true));
    expect(harness.posted.filter(isRendererImportRequest)).toHaveLength(1);
    const rendererRequest = harness.posted.find(isRendererImportRequest);
    if (!rendererRequest) throw new Error("The panel did not publish a renderer import request.");
    const rendererResponse = harness.receive({
      kind: "changeImportOptions",
      actionId: rendererRequest.actionId
    });
    await vi.waitFor(() => expect(promptImportOptions).toHaveBeenCalledOnce());
    let commandSettled = false;
    void command.then(
      () => {
        commandSettled = true;
      },
      () => {
        commandSettled = true;
      }
    );
    await Promise.resolve();
    expect(commandSettled).toBe(false);

    importPrompt.resolve(source.importOptions!);
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(commandSettled).toBe(false);
    reconfiguration.resolve(opened);
    await expect(Promise.all([command, concurrentCommand])).resolves.toEqual([true, true]);
    await rendererResponse;

    expect(rendererRequest).toEqual({
      kind: "requestImportOptionsChange",
      actionId: expect.stringMatching(/^[A-Za-z0-9]{32}$/u)
    });
    expect(promptImportOptions).toHaveBeenCalled();
    expect(reconfigureFileSession).toHaveBeenCalledOnce();
  });

  it("runs disposal cleanup after the session close settles and only once", async () => {
    const close = deferred<OpenWranglerResponse>();
    const request = vi.fn(async (message: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (message.kind === "closeSession") return close.promise;
      return openedResponse;
    });
    const onDispose = vi.fn();
    const harness = createPanelHarness({ request }, { delegateOpen: true, openResponse: openedResponse, onDispose });
    await harness.open();

    harness.dispose();

    expect(onDispose).not.toHaveBeenCalled();
    close.resolve({ kind: "sessionClosed", sessionId: "session" });
    await vi.waitFor(() => expect(onDispose).toHaveBeenCalledOnce());
    harness.dispose();
    await Promise.resolve();
    expect(onDispose).toHaveBeenCalledOnce();
  });
});
