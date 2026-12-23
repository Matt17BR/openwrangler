import { describe, expect, it, vi } from "vitest";
import type * as vscode from "vscode";
import { commands, Uri, window, workspace } from "vscode";
import type { BridgeRequestOptions, OpenWranglerBridge } from "../extension/dataBridge";

import type { GridViewState } from "../shared/viewState";

import { promptImportOptions } from "../extension/files/importOptions";

import { OpenWranglerPanel } from "../extension/webviewPanel";
import type {
  ColumnSummary,
  GridPage,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionMetadata,
  SessionOpenedResponse,
  SessionSource
} from "../shared/protocol";

import {
  type ImportOptions,
  acknowledgeLatestRendererSynchronization,
  configureImportOptions,
  confirmLatestSnapshot,
  createPanelHarness,
  deferred,
  hostSnapshot,
  installWebviewPanelTestHooks,
  isRendererImportRequest,
  isRendererSynchronizationMessage,
  isSessionOpenedResponse,
  isSessionOpenProgressMessage,
  latestRendererSynchronization,
  metadata,
  openedResponse,
  page,
  pageMessage,
  redoMessage,
  responseForSource,
  summary
} from "./webviewPanelTestHarness";

vi.mock("../extension/files/importOptions", async (importOriginal) => {
  const original = await importOriginal<typeof import("../extension/files/importOptions")>();
  return { ...original, promptImportOptions: vi.fn<typeof original.promptImportOptions>() };
});

describe("OpenWranglerPanel synchronization and recovery", () => {
  installWebviewPanelTestHooks();

  it("waits for the exact post-commit acknowledgement when the test API resynchronizes a panel", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const opened = responseForSource(source);
    const authoritativeState = {
      columnWidths: new Map([["c:0", 280]]),
      selectedColumnId: "c:0",
      viewport: { firstVisibleRow: 1, scrollLeft: 24 }
    };
    const rendererState = {
      columnWidths: [["c:0", 320]],
      selectedColumnId: "c:0",
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    };
    const serializedAuthoritativeState = {
      ...authoritativeState,
      columnWidths: [["c:0", 280]]
    };
    const updateViewState = vi.fn(async () => undefined);
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => opened),
        getViewState: vi.fn(() => authoritativeState),
        updateViewState
      },
      { source, openResponse: opened }
    );
    await harness.open();
    expect(OpenWranglerPanel.panelHydratedForSession("missing-session")).toBe(false);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession("missing-session")).toBeUndefined();
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(false);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(opened.metadata.sessionId)).toBeUndefined();
    expect(OpenWranglerPanel.panelSynchronizableForSession(opened.metadata.sessionId)).toBe(false);
    await harness.receive({ kind: "ready" });
    const initialMarker = latestRendererSynchronization(harness.posted);
    expect(OpenWranglerPanel.panelSynchronizableForSession("wrong-session")).toBe(false);
    expect(OpenWranglerPanel.panelSynchronizableForSession(opened.metadata.sessionId)).toBe(true);
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(false);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: "stale-synchronization",
      sessionId: initialMarker.sessionId,
      revision: initialMarker.revision
    });
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(false);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: initialMarker.syncId,
      sessionId: initialMarker.sessionId,
      revision: initialMarker.revision
    });
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(true);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(opened.metadata.sessionId)).toEqual({
      syncId: initialMarker.syncId,
      sessionId: initialMarker.sessionId,
      revision: initialMarker.revision,
      layoutTransitionPending: initialMarker.layoutTransitionPending
    });

    harness.posted.length = 0;
    await harness.receive({ kind: "requestSessionSnapshot" });
    const pulledMarker = latestRendererSynchronization(harness.posted);
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(false);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: initialMarker.syncId,
      sessionId: initialMarker.sessionId,
      revision: initialMarker.revision
    });
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(false);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: pulledMarker.syncId,
      sessionId: pulledMarker.sessionId,
      revision: pulledMarker.revision
    });
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(true);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(opened.metadata.sessionId)).toEqual({
      syncId: pulledMarker.syncId,
      sessionId: pulledMarker.sessionId,
      revision: pulledMarker.revision,
      layoutTransitionPending: pulledMarker.layoutTransitionPending
    });
    harness.posted.length = 0;

    const synchronization = OpenWranglerPanel.synchronizePanelForSession(opened.metadata.sessionId);
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(false);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(opened.metadata.sessionId)).toBeUndefined();
    await vi.waitFor(() => expect(harness.posted.some(isRendererSynchronizationMessage)).toBe(true));
    const marker = latestRendererSynchronization(harness.posted);
    expect(harness.posted).toContainEqual({ ...hostSnapshot(opened), viewState: serializedAuthoritativeState });
    let settled = false;
    void synchronization.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    harness.posted.length = 0;
    await harness.receive({ kind: "updateViewState", state: rendererState });
    expect(updateViewState).not.toHaveBeenCalled();
    expect(harness.posted).toEqual([]);

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: marker.syncId,
      sessionId: marker.sessionId,
      revision: marker.revision
    });
    await expect(synchronization).resolves.toBe(true);
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(true);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(opened.metadata.sessionId)).toEqual({
      syncId: marker.syncId,
      sessionId: marker.sessionId,
      revision: marker.revision,
      layoutTransitionPending: marker.layoutTransitionPending
    });

    await harness.receive({ kind: "updateViewState", state: rendererState });
    expect(updateViewState).toHaveBeenCalledOnce();
    expect(updateViewState).toHaveBeenCalledWith(opened.metadata.sessionId, {
      ...rendererState,
      columnWidths: new Map([["c:0", 320]])
    });

    harness.dispose();
    expect(OpenWranglerPanel.panelHydratedForSession(opened.metadata.sessionId)).toBe(false);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(opened.metadata.sessionId)).toBeUndefined();
    expect(OpenWranglerPanel.panelSynchronizableForSession(opened.metadata.sessionId)).toBe(false);
  });

  it("drains a synchronization requested after the current runner's final loop check", async () => {
    const heldMarker = deferred<boolean>();
    let markerCount = 0;
    const harness = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        postMessage: async (message) => {
          if (isRendererSynchronizationMessage(message)) {
            markerCount += 1;
            if (markerCount === 1) return heldMarker.promise;
          }
          return true;
        }
      }
    );
    await harness.open();

    const initialSynchronization = harness.receive({ kind: "ready" });
    await vi.waitFor(() => expect(markerCount).toBe(1));

    let pull: Promise<void> | undefined;
    heldMarker.resolve(true);
    // Cross the async postMessage wrappers and the runner's final await so
    // this pull lands after its loop condition but before the old .then cleanup.
    queueMicrotask(() =>
      queueMicrotask(() =>
        queueMicrotask(() =>
          queueMicrotask(() => {
            pull = harness.receive({ kind: "requestSessionSnapshot" });
          })
        )
      )
    );

    await initialSynchronization;
    await vi.waitFor(() => expect(pull).toBeDefined());
    await pull;
    expect(markerCount).toBe(2);
  });

  it("adopts the matching automatic synchronization before considering a replacement", async () => {
    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
    await harness.open();
    expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(false);
    await harness.receive({ kind: "ready" });
    const automaticMarker = latestRendererSynchronization(harness.posted);
    expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(true);

    const synchronization = OpenWranglerPanel.ensurePanelSynchronizedForSession(openedResponse.metadata.sessionId);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toEqual([automaticMarker]);

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: automaticMarker.syncId,
      sessionId: automaticMarker.sessionId,
      revision: automaticMarker.revision
    });
    await expect(synchronization).resolves.toBe(true);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toEqual([automaticMarker]);

    harness.dispose();
    expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(false);
  });

  it("reloads a renderer after its current synchronization acknowledgement expires", async () => {
    vi.useFakeTimers();
    try {
      const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
      await harness.open();
      await harness.receive({ kind: "ready" });
      const automaticMarker = latestRendererSynchronization(harness.posted);

      const synchronization = OpenWranglerPanel.ensurePanelSynchronizedForSession(openedResponse.metadata.sessionId);
      expect(harness.posted.filter(isRendererSynchronizationMessage)).toEqual([automaticMarker]);

      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.resolve();
      await expect(synchronization).resolves.toBe(false);
      expect(harness.htmlAssignmentCount).toBe(2);
      expect(harness.posted.filter(isRendererSynchronizationMessage)).toEqual([automaticMarker]);

      await harness.receive({ kind: "ready" });
      const replacementMarker = latestRendererSynchronization(harness.posted);
      expect(replacementMarker.syncId).not.toBe(automaticMarker.syncId);
      const recovered = OpenWranglerPanel.ensurePanelSynchronizedForSession(openedResponse.metadata.sessionId);

      await harness.receive({
        kind: "rendererSynchronized",
        syncId: replacementMarker.syncId,
        sessionId: replacementMarker.sessionId,
        revision: replacementMarker.revision
      });
      await expect(recovered).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not publish a replacement after the caller's synchronization deadline", async () => {
    vi.useFakeTimers();
    try {
      const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
      await harness.open();
      await harness.receive({ kind: "ready" });
      const automaticMarker = latestRendererSynchronization(harness.posted);

      const synchronization = OpenWranglerPanel.ensurePanelSynchronizedForSession(
        openedResponse.metadata.sessionId,
        Date.now() + 100
      );
      await vi.advanceTimersByTimeAsync(100);
      await expect(synchronization).resolves.toBe(false);
      expect(harness.posted.filter(isRendererSynchronizationMessage)).toEqual([automaticMarker]);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(harness.posted.filter(isRendererSynchronizationMessage)).toEqual([automaticMarker]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never invalidates a newer automatic synchronization that appears while it is waiting", async () => {
    const harness = createPanelHarness({ request: vi.fn(async () => openedResponse) });
    await harness.open();
    await harness.receive({ kind: "ready" });
    const firstMarker = latestRendererSynchronization(harness.posted);

    const synchronization = OpenWranglerPanel.ensurePanelSynchronizedForSession(openedResponse.metadata.sessionId);
    await harness.receive({ kind: "requestSessionSnapshot" });
    const replacementMarker = latestRendererSynchronization(harness.posted);
    expect(replacementMarker.syncId).not.toBe(firstMarker.syncId);
    await expect(synchronization).resolves.toBe(false);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toEqual([firstMarker, replacementMarker]);

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: replacementMarker.syncId,
      sessionId: replacementMarker.sessionId,
      revision: replacementMarker.revision
    });
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(2);
  });

  it("requires a fresh renderer-ready handshake after the synchronization marker cannot be delivered", async () => {
    let rejectSynchronizationMarker = true;
    const harness = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        postMessage: async (message) => !(rejectSynchronizationMarker && isRendererSynchronizationMessage(message))
      }
    );
    await harness.open();

    await harness.receive({ kind: "ready" });

    await expect(OpenWranglerPanel.synchronizePanelForSession(openedResponse.metadata.sessionId)).resolves.toBe(false);
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);

    rejectSynchronizationMarker = false;
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    const freshMarker = latestRendererSynchronization(harness.posted);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: freshMarker.syncId,
      sessionId: freshMarker.sessionId,
      revision: freshMarker.revision
    });

    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
  });

  it("retires only an exact visible hydrated renderer through the test environment without changing host ownership", async () => {
    vi.useFakeTimers();
    const previousExtensionTests = process.env.OPEN_WRANGLER_EXTENSION_TESTS;
    try {
      process.env.OPEN_WRANGLER_EXTENSION_TESTS = "1";
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "openSession") return openedResponse;
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        throw new Error(`Unexpected request ${candidate.kind}`);
      });
      const harness = createPanelHarness({ request }, { delegateOpen: true });
      await harness.open();

      expect(OpenWranglerPanel.retireRendererForSessionForTesting("missing-session")).toBe(false);
      expect(OpenWranglerPanel.retireRendererForSessionForTesting(openedResponse.metadata.sessionId)).toBe(false);
      await harness.receive({ kind: "ready" });
      const originalSynchronization = await acknowledgeLatestRendererSynchronization(harness);
      const originalReceipt = OpenWranglerPanel.panelSynchronizationReceiptForSession(
        openedResponse.metadata.sessionId
      );
      expect(originalReceipt?.syncId).toBe(originalSynchronization.syncId);
      expect(harness.htmlAssignmentCount).toBe(1);

      delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
      expect(OpenWranglerPanel.retireRendererForSessionForTesting(openedResponse.metadata.sessionId)).toBe(false);
      process.env.OPEN_WRANGLER_EXTENSION_TESTS = "1";
      harness.hide();
      expect(OpenWranglerPanel.retireRendererForSessionForTesting(openedResponse.metadata.sessionId)).toBe(false);
      harness.activate();

      expect(OpenWranglerPanel.retireRendererForSessionForTesting(openedResponse.metadata.sessionId)).toBe(true);
      expect(harness.htmlAssignmentCount).toBe(2);
      expect(harness.html).toContain("default-src 'none'");
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
      expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(openedResponse.metadata.sessionId)).toEqual(
        originalReceipt
      );
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);

      harness.posted.length = 0;
      const stalledSynchronization = OpenWranglerPanel.synchronizePanelForSession(openedResponse.metadata.sessionId);
      for (let attempt = 0; attempt < 20 && !harness.posted.some(isRendererSynchronizationMessage); attempt += 1) {
        await Promise.resolve();
      }
      const unacknowledged = latestRendererSynchronization(harness.posted);
      expect(unacknowledged.syncId).not.toBe(originalSynchronization.syncId);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(harness.htmlAssignmentCount).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.htmlAssignmentCount).toBe(3);
      await expect(stalledSynchronization).resolves.toBe(false);

      await harness.receive({ kind: "ready" });
      const recovered = latestRendererSynchronization(harness.posted);
      expect(recovered.syncId).not.toBe(unacknowledged.syncId);
      expect(recovered).toMatchObject({
        sessionId: openedResponse.metadata.sessionId,
        revision: openedResponse.metadata.revision
      });
      await harness.receive({
        kind: "rendererSynchronized",
        syncId: recovered.syncId,
        sessionId: recovered.sessionId,
        revision: recovered.revision
      });
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);
    } finally {
      if (previousExtensionTests === undefined) delete process.env.OPEN_WRANGLER_EXTENSION_TESTS;
      else process.env.OPEN_WRANGLER_EXTENSION_TESTS = previousExtensionTests;
      vi.useRealTimers();
    }
  });

  it("recovers only from the exact current hydrated renderer retirement receipt", async () => {
    vi.useFakeTimers();
    try {
      const reportDiagnostic = vi.fn();
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "openSession") return openedResponse;
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        throw new Error(`Unexpected renderer-retirement request ${candidate.kind}`);
      });
      const harness = createPanelHarness({ request, reportDiagnostic }, { delegateOpen: true });
      await harness.open();
      await harness.receive({ kind: "ready" });
      const original = await acknowledgeLatestRendererSynchronization(harness);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);

      await harness.receive({
        kind: "rendererRetiring",
        syncId: original.syncId,
        sessionId: original.sessionId,
        revision: original.revision,
        forged: true
      });
      await harness.receive({
        kind: "rendererRetiring",
        syncId: "X".repeat(32),
        sessionId: original.sessionId,
        revision: original.revision
      });
      await harness.receive({
        kind: "rendererRetiring",
        syncId: original.syncId,
        sessionId: original.sessionId,
        revision: Number(original.revision) + 1
      });
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);

      await harness.receive({ kind: "requestSessionSnapshot" });
      const current = latestRendererSynchronization(harness.posted);
      expect(current.syncId).not.toBe(original.syncId);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);
      await harness.receive({
        kind: "rendererRetiring",
        syncId: current.syncId,
        sessionId: current.sessionId,
        revision: current.revision
      });
      expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(true);
      await harness.receive({
        kind: "rendererSynchronized",
        syncId: current.syncId,
        sessionId: current.sessionId,
        revision: current.revision
      });
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);

      const initialHtmlAssignments = harness.htmlAssignmentCount;
      await harness.receive({
        kind: "rendererRetiring",
        syncId: current.syncId,
        sessionId: current.sessionId,
        revision: current.revision
      });
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);
      expect(
        OpenWranglerPanel.panelSynchronizationReceiptForSession(openedResponse.metadata.sessionId)
      ).toBeUndefined();
      expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(false);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(harness.htmlAssignmentCount).toBe(initialHtmlAssignments);
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.htmlAssignmentCount).toBe(initialHtmlAssignments + 1);
      expect(reportDiagnostic).toHaveBeenCalledOnce();

      await harness.receive({
        kind: "rendererRetiring",
        syncId: current.syncId,
        sessionId: current.sessionId,
        revision: current.revision
      });
      await harness.receive({ kind: "ready" });
      const replacement = latestRendererSynchronization(harness.posted);
      expect(replacement.syncId).not.toBe(current.syncId);
      await harness.receive({
        kind: "rendererSynchronized",
        syncId: replacement.syncId,
        sessionId: replacement.sessionId,
        revision: replacement.revision
      });
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);

      await harness.receive({
        kind: "rendererRetiring",
        syncId: current.syncId,
        sessionId: current.sessionId,
        revision: current.revision
      });
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "closeSession")).toHaveLength(0);

      const settledHtmlAssignments = harness.htmlAssignmentCount;
      harness.dispose();
      await harness.receive({
        kind: "rendererRetiring",
        syncId: replacement.syncId,
        sessionId: replacement.sessionId,
        revision: replacement.revision
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(harness.htmlAssignmentCount).toBe(settledHtmlAssignments);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not interrupt an initial renderer when its pre-ready session publication is rejected", async () => {
    vi.useFakeTimers();
    try {
      const initialSessionPublication = deferred<boolean>();
      let heldInitialSessionPublication = false;
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        return openedResponse;
      });
      const harness = createPanelHarness(
        { request },
        {
          delegateOpen: true,
          postMessage: async (message) => {
            if (!heldInitialSessionPublication && isSessionOpenedResponse(message)) {
              heldInitialSessionPublication = true;
              return initialSessionPublication.promise;
            }
            return true;
          }
        }
      );

      const opening = harness.open();
      for (let attempt = 0; attempt < 10 && !heldInitialSessionPublication; attempt += 1) await Promise.resolve();
      expect(heldInitialSessionPublication).toBe(true);

      await harness.receive({ kind: "ready" });
      const synchronization = latestRendererSynchronization(harness.posted);
      initialSessionPublication.resolve(false);
      await opening;

      expect(harness.htmlAssignmentCount).toBe(1);
      await harness.receive({
        kind: "rendererSynchronized",
        syncId: synchronization.syncId,
        sessionId: synchronization.sessionId,
        revision: synchronization.revision
      });
      await vi.advanceTimersByTimeAsync(20_000);

      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
      expect(harness.htmlAssignmentCount).toBe(1);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reloads an error renderer that starts but never acknowledges its synchronized UI", async () => {
    vi.useFakeTimers();
    try {
      const missing: OpenWranglerResponse = {
        kind: "error",
        code: "missing_dependencies",
        message: "Pandas is missing openpyxl>=3.1.5.",
        recoverable: true
      };
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        return missing;
      });
      const harness = createPanelHarness({ request }, { delegateOpen: true });
      await harness.open();
      await harness.receive({ kind: "ready" });

      const missingMarker = latestRendererSynchronization(harness.posted);
      expect(missingMarker.sessionId).toBeNull();
      expect(missingMarker.revision).toBeNull();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(harness.htmlAssignmentCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.htmlAssignmentCount).toBe(2);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);

      await harness.receive({ kind: "ready" });
      const recoveredMarker = latestRendererSynchronization(harness.posted);
      await harness.receive({
        kind: "rendererSynchronized",
        syncId: recoveredMarker.syncId,
        sessionId: recoveredMarker.sessionId,
        revision: recoveredMarker.revision
      });
      await vi.advanceTimersByTimeAsync(20_000);

      expect(harness.htmlAssignmentCount).toBe(2);
      expect(request.mock.calls.filter(([candidate]) => candidate.kind === "openSession")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a fresh recovery grace period after out-of-order panel activation events", async () => {
    vi.useFakeTimers();
    try {
      const first = createPanelHarness({ request: vi.fn(async () => openedResponse) });
      await first.open();
      await vi.advanceTimersByTimeAsync(4_999);

      const second = createPanelHarness({ request: vi.fn(async () => openedResponse) }, { active: false });
      second.activate();
      first.hide();
      await vi.advanceTimersByTimeAsync(1);
      expect(first.htmlAssignmentCount).toBe(1);

      second.hide();
      first.activate();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(first.htmlAssignmentCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(first.htmlAssignmentCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the same bounded recovery when a renderer generation rejects its synchronization marker", async () => {
    vi.useFakeTimers();
    try {
      let rejectSynchronizationMarker = true;
      const harness = createPanelHarness(
        { request: vi.fn(async () => openedResponse) },
        {
          postMessage: async (message) => !(rejectSynchronizationMarker && isRendererSynchronizationMessage(message))
        }
      );
      await harness.open();
      await harness.receive({ kind: "ready" });
      expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(false);
      expect(harness.htmlAssignmentCount).toBe(2);

      rejectSynchronizationMarker = false;
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(harness.htmlAssignmentCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never reports a renderer as hydrated while its initial host publication is still opening", async () => {
    const initialPublication = deferred<void>();
    let heldInitialPublication = false;
    const harness = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        postMessage: async (message) => {
          if (!heldInitialPublication && isSessionOpenedResponse(message)) {
            heldInitialPublication = true;
            await initialPublication.promise;
          }
          return true;
        }
      }
    );

    const opening = harness.open();
    await vi.waitFor(() => expect(heldInitialPublication).toBe(true));
    await harness.receive({ kind: "ready" });
    const acknowledgedWhileOpening = latestRendererSynchronization(harness.posted);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: acknowledgedWhileOpening.syncId,
      sessionId: acknowledgedWhileOpening.sessionId,
      revision: acknowledgedWhileOpening.revision
    });

    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);
    expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(false);

    initialPublication.resolve();
    await opening;
    await vi.waitFor(() => {
      const current = latestRendererSynchronization(harness.posted);
      expect(current.syncId).not.toBe(acknowledgedWhileOpening.syncId);
    });
    expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(true);
    await acknowledgeLatestRendererSynchronization(harness);
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
  });

  it("does not publish from an old ready handler after startup recovery replaces its renderer", async () => {
    vi.useFakeTimers();
    const initialPublication = deferred<void>();
    try {
      const openResult = deferred<OpenWranglerResponse>();
      let heldInitialPublication = false;
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "openSession") return openResult.promise;
        if (candidate.kind === "closeSession") {
          return { kind: "sessionClosed", sessionId: candidate.sessionId };
        }
        throw new Error("Unexpected panel request.");
      });
      const harness = createPanelHarness(
        { request },
        {
          delegateOpen: true,
          postMessage: async (message) => {
            if (!heldInitialPublication && isSessionOpenedResponse(message)) {
              heldInitialPublication = true;
              await initialPublication.promise;
            }
            return true;
          }
        }
      );

      const opening = harness.open();
      const firstReady = harness.receive({ kind: "ready" });
      for (let attempt = 0; attempt < 20; attempt += 1) await Promise.resolve();
      openResult.resolve(openedResponse);
      for (let attempt = 0; attempt < 10 && !heldInitialPublication; attempt += 1) await Promise.resolve();
      expect(heldInitialPublication).toBe(true);

      await vi.advanceTimersByTimeAsync(5_000);
      await opening;
      await firstReady;

      expect(harness.htmlAssignmentCount).toBe(2);
      expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([hostSnapshot(openedResponse)]);
      expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(false);

      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([
        hostSnapshot(openedResponse),
        hostSnapshot(openedResponse)
      ]);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
    } finally {
      initialPublication.resolve();
      vi.useRealTimers();
    }
  });

  it("abandons a stalled initial publication and hydrates one recovered renderer generation", async () => {
    vi.useFakeTimers();
    try {
      const initialPublication = deferred<void>();
      let heldInitialPublication = false;
      const request = vi.fn(async (): Promise<OpenWranglerResponse> => openedResponse);
      const harness = createPanelHarness(
        { request },
        {
          delegateOpen: true,
          postMessage: async (message) => {
            if (!heldInitialPublication && isSessionOpenedResponse(message)) {
              heldInitialPublication = true;
              await initialPublication.promise;
            }
            return true;
          }
        }
      );

      let openingSettled = false;
      const opening = harness.open().then(() => {
        openingSettled = true;
      });
      for (let attempt = 0; attempt < 10 && !heldInitialPublication; attempt += 1) await Promise.resolve();
      expect(heldInitialPublication).toBe(true);
      await harness.receive({ kind: "ready" });
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);
      expect(OpenWranglerPanel.panelSynchronizableForSession(openedResponse.metadata.sessionId)).toBe(false);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(openingSettled).toBe(false);
      expect(harness.htmlAssignmentCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await opening;

      expect(harness.htmlAssignmentCount).toBe(2);
      expect(request).toHaveBeenCalledOnce();
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);

      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);

      initialPublication.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
      expect(harness.htmlAssignmentCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retire a renderer that hydrated while an older publication was stalled", async () => {
    vi.useFakeTimers();
    try {
      const initialPublication = deferred<void>();
      let heldInitialPublication = false;
      const harness = createPanelHarness(
        { request: vi.fn(async (): Promise<OpenWranglerResponse> => openedResponse) },
        {
          delegateOpen: true,
          postMessage: async (message) => {
            if (!heldInitialPublication && isSessionOpenedResponse(message)) {
              heldInitialPublication = true;
              await initialPublication.promise;
            }
            return true;
          }
        }
      );

      const opening = harness.open();
      for (let attempt = 0; attempt < 10 && !heldInitialPublication; attempt += 1) await Promise.resolve();
      expect(heldInitialPublication).toBe(true);
      await harness.receive({ kind: "ready" });
      await acknowledgeLatestRendererSynchronization(harness);

      await vi.advanceTimersByTimeAsync(5_000);
      await opening;

      expect(harness.htmlAssignmentCount).toBe(1);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);

      initialPublication.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(harness.htmlAssignmentCount).toBe(1);
      expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays attempt-scoped notebook open progress to a late renderer and clears it at the terminal response", async () => {
    const openResult = deferred<OpenWranglerResponse>();
    const releaseAcquiringPublication = deferred<void>();
    let heldAcquiringPublication = false;
    let reportProgress: BridgeRequestOptions["onOpenProgress"];
    const request: OpenWranglerBridge["request"] = vi.fn(async (request, options): Promise<OpenWranglerResponse> => {
      if (request.kind === "openSession") {
        reportProgress = options?.onOpenProgress;
        return openResult.promise;
      }
      if (request.kind === "closeSession") {
        return { kind: "sessionClosed", sessionId: request.sessionId };
      }
      return {
        kind: "error",
        code: "unexpected_request",
        message: "Unexpected test request.",
        recoverable: false
      };
    });
    const bridge: OpenWranglerBridge = {
      request
    };
    const harness = createPanelHarness(bridge, {
      backend: "polars",
      backendPreference: "polars",
      delegateOpen: true,
      source: { kind: "notebookVariable", label: "notebook_df", variableName: "notebook_df" },
      postMessage: async (message) => {
        if (!heldAcquiringPublication && isSessionOpenProgressMessage(message) && message.stage === "acquiringKernel") {
          heldAcquiringPublication = true;
          await releaseAcquiringPublication.promise;
        }
        return true;
      }
    });

    const opening = harness.open();
    await vi.waitFor(() => expect(reportProgress).toEqual(expect.any(Function)));
    reportProgress?.("acquiringKernel");
    expect(harness.posted).not.toContainEqual(expect.objectContaining({ kind: "sessionOpenProgress" }));

    const rendererReady = harness.receive({ kind: "ready" });
    await vi.waitFor(() =>
      expect(harness.posted).toContainEqual({ kind: "sessionOpenProgress", stage: "acquiringKernel" })
    );
    reportProgress?.("bootstrappingRuntime");
    reportProgress?.("openingNotebookVariable");
    expect(harness.posted.filter(isSessionOpenProgressMessage)).toEqual([
      { kind: "sessionOpenProgress", stage: "acquiringKernel" }
    ]);
    releaseAcquiringPublication.resolve(undefined);
    await vi.waitFor(() =>
      expect(harness.posted.filter(isSessionOpenProgressMessage)).toEqual([
        { kind: "sessionOpenProgress", stage: "acquiringKernel" },
        { kind: "sessionOpenProgress", stage: "bootstrappingRuntime" },
        { kind: "sessionOpenProgress", stage: "openingNotebookVariable" }
      ])
    );

    const notebookOpened: SessionOpenedResponse = {
      ...openedResponse,
      metadata: {
        ...openedResponse.metadata,
        backend: "polars",
        mode: "viewing",
        source: { kind: "notebookVariable", label: "notebook_df", variableName: "notebook_df" },
        capabilities: { ...openedResponse.metadata.capabilities, editable: false }
      }
    };
    openResult.resolve(notebookOpened);
    await opening;
    await rendererReady;

    expect(harness.posted.filter(isSessionOpenProgressMessage)).toEqual([
      { kind: "sessionOpenProgress", stage: "acquiringKernel" },
      { kind: "sessionOpenProgress", stage: "bootstrappingRuntime" },
      { kind: "sessionOpenProgress", stage: "openingNotebookVariable" },
      { kind: "sessionOpenProgress", stage: null }
    ]);

    const publishedCount = harness.posted.length;
    reportProgress?.("acquiringKernel");
    expect(harness.posted).toHaveLength(publishedCount);
    harness.dispose();
    reportProgress?.("openingNotebookVariable");
    expect(harness.posted).toHaveLength(publishedCount);
  });

  it("passes a host-only disposal signal and closes a late live-notebook session exactly once", async () => {
    const openResult = deferred<OpenWranglerResponse>();
    let reportProgress: BridgeRequestOptions["onOpenProgress"];
    let openCancellation: BridgeRequestOptions["cancellation"];
    const closeRequests: OpenWranglerRequest[] = [];
    const request: OpenWranglerBridge["request"] = vi.fn((runtimeRequest, options): Promise<OpenWranglerResponse> => {
      if (runtimeRequest.kind === "closeSession") {
        closeRequests.push(runtimeRequest);
        return Promise.resolve({ kind: "sessionClosed", sessionId: runtimeRequest.sessionId });
      }
      if (runtimeRequest.kind !== "openSession") throw new Error(`Unexpected request ${runtimeRequest.kind}`);
      reportProgress = options?.onOpenProgress;
      openCancellation = options?.cancellation;
      return openResult.promise;
    });
    const harness = createPanelHarness(
      { request },
      {
        backend: null,
        backendPreference: "auto",
        delegateOpen: true,
        source: { kind: "notebookVariable", label: "auto_df", variableName: "auto_df" }
      }
    );

    const opening = harness.open();
    await vi.waitFor(() => expect(reportProgress).toEqual(expect.any(Function)));
    expect(openCancellation?.isCancellationRequested).toBe(false);
    expect(request).toHaveBeenCalledWith(
      expect.not.objectContaining({ backend: expect.anything() }),
      expect.any(Object)
    );
    reportProgress?.("acquiringKernel");
    reportProgress?.("bootstrappingRuntime");
    reportProgress?.("openingNotebookVariable");
    harness.dispose();
    expect(openCancellation?.isCancellationRequested).toBe(true);
    openResult.resolve(openedResponse);
    await opening;
    expect(closeRequests).toEqual([
      { kind: "closeSession", sessionId: openedResponse.metadata.sessionId, revision: openedResponse.metadata.revision }
    ]);
    expect(harness.posted).not.toContainEqual(expect.objectContaining({ kind: "sessionOpened" }));
  });

  it("routes draft previews through the live panel snapshot", async () => {
    const draft = {
      id: "screenshot-uppercase",
      kind: "upperText",
      params: { column: { id: "c:0", name: "city" } }
    } as const;
    const preview: OpenWranglerResponse = {
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep: draft },
      page,
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 1,
        cells: [
          {
            rowNumber: 0,
            columnId: "c:0",
            column: "city",
            before: page.rows[0]!.values[0]!,
            after: { kind: "string", raw: "BERLIN", display: "BERLIN", isNull: false, isNaN: false }
          }
        ],
        truncated: false
      },
      code: "def clean_data(df):\n    return df\n"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest) =>
      candidate.kind === "previewStep" ? preview : openedResponse
    );
    const harness = createPanelHarness({ request }, { openResponse: openedResponse });
    await harness.open();
    await harness.receive({ kind: "ready" });
    const previewRequest = {
      kind: "previewStep",
      sessionId: "session",
      revision: 0,
      step: draft,
      offset: 0,
      limit: 20,
      columnOffset: 0,
      columnLimit: 16
    } satisfies Extract<OpenWranglerRequest, { kind: "previewStep" }>;

    const snapshot = await OpenWranglerPanel.previewStepForSessionForTesting(previewRequest);

    expect(snapshot?.metadata.draftStep).toEqual(draft);
    expect(snapshot?.metadata.revision).toBe(1);
    expect(snapshot?.page.rows[0]?.values[0]?.display).toBe("Berlin");
    expect(request).toHaveBeenLastCalledWith(previewRequest, undefined);
    expect(harness.posted).toContainEqual(preview);
  });

  it("reveals Code Preview only after the exact first draft synchronization and only once per session", async () => {
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const codePreviewOpen = deferred<unknown>();
    const draft = {
      id: "acknowledged-uppercase",
      kind: "upperText",
      params: { column: { id: "c:0", name: "city" } }
    } as const;
    const secondDraft = {
      id: "second-uppercase",
      kind: "upperText",
      params: { column: { id: "c:0", name: "city" } }
    } as const;
    const preview: OpenWranglerResponse = {
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep: draft },
      page,
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 1,
        cells: [],
        truncated: false
      },
      code: "def clean_data(df):\n    return df\n"
    };
    const discarded: OpenWranglerResponse = {
      kind: "planUpdated",
      action: "discard",
      revision: 2,
      metadata: { ...metadata, revision: 2 },
      page,
      code: "def clean_data(df):\n    return df\n"
    };
    const secondPreview: OpenWranglerResponse = {
      kind: "stepPreview",
      revision: 3,
      metadata: { ...metadata, revision: 3, draftStep: secondDraft },
      page,
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 1,
        cells: [],
        truncated: false
      },
      code: "def clean_data(df):\n    return df\n"
    };
    const state: GridViewState = {
      columnWidths: new Map([["c:0", 270]]),
      viewport: { firstVisibleRow: 1, scrollLeft: 20 }
    };
    const serializedState = { ...state, columnWidths: [["c:0", 270]] };
    const harness = createPanelHarness(
      {
        getViewState: () => state,
        request: vi.fn(async (candidate: OpenWranglerRequest) => {
          if (candidate.kind === "discardDraft") return discarded;
          if (candidate.kind === "previewStep") {
            return candidate.step.id === secondDraft.id ? secondPreview : preview;
          }
          return openedResponse;
        })
      },
      { openResponse: openedResponse }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    const initialMarker = await acknowledgeLatestRendererSynchronization(harness);
    expect(initialMarker.layoutTransitionPending).toBe(false);
    executeCommand.mockClear();
    // VS Code's .focus command returns before openView completes; .open awaits it.
    executeCommand.mockImplementation((command: string) =>
      command === "openWrangler.showCodePreview" ? codePreviewOpen.promise : Promise.resolve(undefined)
    );
    harness.posted.length = 0;

    await OpenWranglerPanel.previewStepForSessionForTesting({
      kind: "previewStep",
      sessionId: metadata.sessionId,
      revision: metadata.revision,
      step: draft,
      offset: 0,
      limit: 20,
      columnOffset: 0,
      columnLimit: 16
    });
    await vi.waitFor(() => expect(harness.posted.some(isRendererSynchronizationMessage)).toBe(true));
    const draftMarker = latestRendererSynchronization(harness.posted);
    expect(draftMarker.layoutTransitionPending).toBe(true);
    expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([]);
    expect(harness.posted).toContainEqual({ ...preview, viewState: serializedState });

    expect(executeCommand).not.toHaveBeenCalled();
    expect(harness.htmlAssignmentCount).toBe(1);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(1);

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: draftMarker.syncId,
      sessionId: draftMarker.sessionId,
      revision: draftMarker.revision
    });
    await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledTimes(1));
    expect(harness.reveal).not.toHaveBeenCalled();
    expect(harness.htmlAssignmentCount).toBe(1);
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(openedResponse.metadata.sessionId)).toEqual({
      syncId: draftMarker.syncId,
      sessionId: draftMarker.sessionId,
      revision: draftMarker.revision,
      layoutTransitionPending: true
    });
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(1);

    const synchronizationDuringOpening = OpenWranglerPanel.synchronizePanelForSession(metadata.sessionId);
    await vi.waitFor(() => expect(latestRendererSynchronization(harness.posted).syncId).not.toBe(draftMarker.syncId));
    const markerDuringOpening = latestRendererSynchronization(harness.posted);
    expect(markerDuringOpening.layoutTransitionPending).toBe(true);
    expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([
      {
        ...hostSnapshot({ kind: "sessionOpened", metadata: preview.metadata, page, summaries: [] }),
        viewState: serializedState
      }
    ]);
    expect(executeCommand.mock.calls).toEqual([["openWrangler.showCodePreview", { preserveFocus: true }]]);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: markerDuringOpening.syncId,
      sessionId: markerDuringOpening.sessionId,
      revision: markerDuringOpening.revision
    });
    await expect(synchronizationDuringOpening).resolves.toBe(true);
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(2);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(metadata.sessionId)?.layoutTransitionPending).toBe(
      true
    );

    codePreviewOpen.resolve(undefined);
    await vi.waitFor(() => expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(3));
    const settledMarker = latestRendererSynchronization(harness.posted);
    expect(settledMarker).not.toEqual(draftMarker);
    expect(settledMarker.layoutTransitionPending).toBe(false);
    expect(harness.posted.filter(isSessionOpenedResponse)).toHaveLength(1);
    expect(
      harness.posted.some((message) =>
        ["viewState", "sessionPresentation"].includes((message as { kind: string }).kind)
      )
    ).toBe(false);

    // A stale duplicate acknowledgement cannot satisfy the synchronization
    // published after opening the view or reopen Code Preview.
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: draftMarker.syncId,
      sessionId: draftMarker.sessionId,
      revision: draftMarker.revision
    });
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(false);
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(harness.htmlAssignmentCount).toBe(1);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(3);

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: settledMarker.syncId,
      sessionId: settledMarker.sessionId,
      revision: settledMarker.revision
    });
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
    expect(OpenWranglerPanel.panelSynchronizationReceiptForSession(openedResponse.metadata.sessionId)).toEqual({
      syncId: settledMarker.syncId,
      sessionId: settledMarker.sessionId,
      revision: settledMarker.revision,
      layoutTransitionPending: false
    });
    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(3);

    harness.posted.length = 0;
    await harness.receive({
      kind: "runtimeRequest",
      request: {
        kind: "discardDraft",
        offset: 0,
        limit: 20,
        columnOffset: 0,
        columnLimit: 16
      }
    });
    await vi.waitFor(() => expect(harness.posted.some(isRendererSynchronizationMessage)).toBe(true));
    const discardedMarker = latestRendererSynchronization(harness.posted);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: discardedMarker.syncId,
      sessionId: discardedMarker.sessionId,
      revision: discardedMarker.revision
    });
    expect(executeCommand).toHaveBeenCalledTimes(1);

    harness.posted.length = 0;
    await OpenWranglerPanel.previewStepForSessionForTesting({
      kind: "previewStep",
      sessionId: metadata.sessionId,
      revision: 2,
      step: secondDraft,
      offset: 0,
      limit: 20,
      columnOffset: 0,
      columnLimit: 16
    });
    await vi.waitFor(() => expect(harness.posted.some(isRendererSynchronizationMessage)).toBe(true));
    const secondDraftMarker = latestRendererSynchronization(harness.posted);
    await harness.receive({
      kind: "rendererSynchronized",
      syncId: secondDraftMarker.syncId,
      sessionId: secondDraftMarker.sessionId,
      revision: secondDraftMarker.revision
    });

    expect(executeCommand).toHaveBeenCalledTimes(1);
    expect(harness.reveal).not.toHaveBeenCalled();
    expect(harness.htmlAssignmentCount).toBe(1);
    expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(1);
    expect(OpenWranglerPanel.panelHydratedForSession(openedResponse.metadata.sessionId)).toBe(true);
  });

  it.each(["disable", "deactivate"] as const)(
    "settles Code Preview canceled by %s before acknowledgement without replaying the snapshot",
    async (change) => {
      const draftStep = { id: "draft", kind: "upperText" as const, params: { column: { id: "c:0", name: "city" } } };
      const opened = { ...openedResponse, metadata: { ...metadata, draftStep } };
      const harness = createPanelHarness({ request: vi.fn() }, { openResponse: opened });
      await harness.open();
      await harness.receive({ kind: "ready" });
      const pending = latestRendererSynchronization(harness.posted);
      expect(pending.layoutTransitionPending).toBe(true);
      const executeCommand = vi.spyOn(commands, "executeCommand");
      if (change === "disable") {
        vi.spyOn(workspace, "getConfiguration").mockImplementation(
          () =>
            ({
              get: (key: string, fallback?: unknown) => (key === "panelRevealBehavior" ? "never" : fallback)
            }) as vscode.WorkspaceConfiguration
        );
      } else harness.deactivate();
      await confirmLatestSnapshot(harness);
      harness.posted.length = 0;

      await harness.receive({
        kind: "rendererSynchronized",
        syncId: pending.syncId,
        sessionId: pending.sessionId,
        revision: pending.revision
      });
      await vi.waitFor(() => expect(harness.posted.some(isRendererSynchronizationMessage)).toBe(true));
      const settled = latestRendererSynchronization(harness.posted);
      expect(settled.syncId).not.toBe(pending.syncId);
      expect(settled.layoutTransitionPending).toBe(false);
      expect(harness.posted).toEqual([{ kind: "importOptionsState", busy: false }, settled]);
      expect(executeCommand).not.toHaveBeenCalled();
      await acknowledgeLatestRendererSynchronization(harness);
      expect(OpenWranglerPanel.panelHydratedForSession(metadata.sessionId)).toBe(true);
    }
  );

  it.each(["discard", "disable", "deactivate", "dispose"] as const)(
    "retains pending Code Preview opening when the panel changes: %s",
    async (change) => {
      const opening = deferred<unknown>();
      const draft = {
        id: "pending-opening",
        kind: "upperText",
        params: { column: { id: "c:0", name: "city" } }
      } as const;
      const opened: SessionOpenedResponse = {
        ...openedResponse,
        metadata: { ...metadata, revision: 1, draftStep: draft }
      };
      const discarded: OpenWranglerResponse = {
        kind: "planUpdated",
        action: "discard",
        revision: 2,
        metadata: { ...metadata, revision: 2 },
        page,
        code: "def clean_data(df):\n    return df\n"
      };
      const harness = createPanelHarness({ request: vi.fn(async () => discarded) }, { openResponse: opened });
      await harness.open();
      await harness.receive({ kind: "ready" });
      const executeCommand = vi
        .spyOn(commands, "executeCommand")
        // A focus command would resolve immediately despite the pending opening.
        .mockImplementation((command: string) =>
          command === "openWrangler.showCodePreview" ? opening.promise : Promise.resolve(undefined)
        );
      await acknowledgeLatestRendererSynchronization(harness);

      if (change === "discard") {
        await harness.receive({
          kind: "runtimeRequest",
          request: { kind: "discardDraft", offset: 0, limit: 20, columnOffset: 0, columnLimit: 16 }
        });
      } else if (change === "disable") {
        vi.spyOn(workspace, "getConfiguration").mockImplementation(
          () =>
            ({
              get: (key: string, fallback?: unknown) => (key === "panelRevealBehavior" ? "never" : fallback)
            }) as vscode.WorkspaceConfiguration
        );
      } else if (change === "deactivate") {
        harness.deactivate();
      }

      const previousMarker = latestRendererSynchronization(harness.posted);
      const synchronization = OpenWranglerPanel.synchronizePanelForSession(metadata.sessionId);
      await vi.waitFor(() =>
        expect(latestRendererSynchronization(harness.posted).syncId).not.toBe(previousMarker.syncId)
      );
      const pendingMarker = await acknowledgeLatestRendererSynchronization(harness);
      await expect(synchronization).resolves.toBe(true);
      expect(pendingMarker.layoutTransitionPending).toBe(true);
      expect(executeCommand.mock.calls.filter(([command]) => command === "openWrangler.showCodePreview")).toHaveLength(
        1
      );

      if (change === "dispose") harness.dispose();
      opening.resolve(undefined);
      await opening.promise;
      if (change === "dispose") {
        await expect(OpenWranglerPanel.synchronizePanelForSession(metadata.sessionId)).resolves.toBe(false);
        expect(latestRendererSynchronization(harness.posted)).toEqual(pendingMarker);
      } else {
        await vi.waitFor(() =>
          expect(latestRendererSynchronization(harness.posted).syncId).not.toBe(pendingMarker.syncId)
        );
        const settledMarker = await acknowledgeLatestRendererSynchronization(harness);
        expect(settledMarker.layoutTransitionPending).toBe(false);
        expect(settledMarker.revision).toBe(change === "discard" ? 2 : 1);
        expect(
          executeCommand.mock.calls.filter(([command]) => command === "openWrangler.showCodePreview")
        ).toHaveLength(1);
      }
    }
  );

  it("publishes a settled renderer barrier when Code Preview cannot be revealed", async () => {
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const reportDiagnostic = vi.fn();
    const draft = {
      id: "failed-code-preview",
      kind: "upperText",
      params: { column: { id: "c:0", name: "city" } }
    } as const;
    const preview: OpenWranglerResponse = {
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep: draft },
      page,
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 1,
        cells: [],
        truncated: false
      },
      code: "def clean_data(df):\n    return df\n"
    };
    const harness = createPanelHarness(
      {
        request: vi.fn(async (candidate: OpenWranglerRequest) =>
          candidate.kind === "previewStep" ? preview : openedResponse
        ),
        reportDiagnostic
      },
      { openResponse: openedResponse }
    );
    await harness.open();
    await harness.receive({ kind: "ready" });
    await acknowledgeLatestRendererSynchronization(harness);
    harness.posted.length = 0;
    executeCommand.mockRejectedValueOnce(new Error("Code Preview is unavailable"));

    await OpenWranglerPanel.previewStepForSessionForTesting({
      kind: "previewStep",
      sessionId: metadata.sessionId,
      revision: metadata.revision,
      step: draft,
      offset: 0,
      limit: 20,
      columnOffset: 0,
      columnLimit: 16
    });
    await vi.waitFor(() => expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(1));
    const pendingMarker = latestRendererSynchronization(harness.posted);
    expect(pendingMarker.layoutTransitionPending).toBe(true);

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: pendingMarker.syncId,
      sessionId: pendingMarker.sessionId,
      revision: pendingMarker.revision
    });
    await vi.waitFor(() => expect(harness.posted.filter(isRendererSynchronizationMessage)).toHaveLength(2));

    expect(latestRendererSynchronization(harness.posted).layoutTransitionPending).toBe(false);
    expect(executeCommand).toHaveBeenCalledWith("openWrangler.showCodePreview", { preserveFocus: true });
    expect(reportDiagnostic).toHaveBeenCalledWith(
      "Open Wrangler could not reveal Code Preview: Code Preview is unavailable"
    );
  });

  it.each([
    ["redo_unavailable", false],
    ["engine_error", true]
  ] as const)("retains Redo availability %s across snapshot pulls and renderer remounts", async (code, canRedo) => {
    const initial: SessionOpenedResponse = {
      ...openedResponse,
      metadata: { ...metadata, canRedo: true }
    };
    const failure: OpenWranglerResponse = {
      kind: "error",
      code,
      message: "The saved command could not be executed.",
      recoverable: true,
      sessionId: metadata.sessionId,
      viewRequestId: "redo-current"
    };
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => failure);
    const harness = createPanelHarness({ request }, { openResponse: initial });
    await harness.open();
    harness.posted.length = 0;

    await harness.receive(redoMessage("redo-current"));

    expect(request).toHaveBeenCalledExactlyOnceWith(
      { ...redoMessage("redo-current").request, sessionId: metadata.sessionId, revision: metadata.revision },
      undefined
    );
    expect(harness.posted).toContainEqual(failure);
    for (const kind of ["requestSessionSnapshot", "ready"] as const) {
      harness.posted.length = 0;
      await harness.receive({ kind });
      const retained = harness.posted.find(isSessionOpenedResponse);
      expect(retained).toEqual(hostSnapshot({ ...initial, metadata: { ...initial.metadata, canRedo } }));
      expect(latestRendererSynchronization(harness.posted)).toMatchObject({
        sessionId: metadata.sessionId,
        revision: metadata.revision
      });
    }
  });

  it.each(["session identity", "request identity", "newer revision"] as const)(
    "does not clear Redo availability for a stale %s refusal",
    async (mismatch) => {
      const retainedStep = { id: "confirmed", kind: "customCode", params: { code: "result = df" } } as const;
      const initial: SessionOpenedResponse = {
        ...openedResponse,
        metadata: { ...metadata, steps: [retainedStep], latestStepInputSchema: metadata.schema, canRedo: true }
      };
      const delayed = deferred<OpenWranglerResponse>();
      const nextMetadata: SessionMetadata = { ...metadata, revision: 1, canRedo: true };
      const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "redoStep") return delayed.promise;
        if (candidate.kind === "undoStep") {
          return { kind: "planUpdated", action: "undo", revision: 1, metadata: nextMetadata, page, code: "" };
        }
        throw new Error(`Unexpected request ${candidate.kind}`);
      });
      const harness = createPanelHarness({ request }, { openResponse: initial });
      await harness.open();
      const pending = harness.receive(redoMessage("redo-old"));
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      if (mismatch === "newer revision") {
        const { viewRequestId: _viewRequestId, ...position } = redoMessage("unused").request;
        await harness.receive({ kind: "runtimeRequest", request: { ...position, kind: "undoStep" } });
      }
      delayed.resolve({
        kind: "error",
        code: "redo_unavailable",
        message: "The old runtime has no saved command.",
        recoverable: true,
        sessionId: mismatch === "session identity" ? "other-session" : metadata.sessionId,
        viewRequestId: mismatch === "request identity" ? "other-request" : "redo-old"
      });
      await pending;
      harness.posted.length = 0;
      await harness.receive({ kind: "requestSessionSnapshot" });

      const retained = harness.posted.find(isSessionOpenedResponse);
      expect(retained?.metadata).toEqual(mismatch === "newer revision" ? nextMetadata : initial.metadata);
      expect(retained?.page).toEqual(page);
      expect(request).toHaveBeenCalledTimes(mismatch === "newer revision" ? 2 : 1);
    }
  );

  it("keeps a confirmed unavailable fact while a second same-revision Redo waits", async () => {
    const initial: SessionOpenedResponse = { ...openedResponse, metadata: { ...metadata, canRedo: true } };
    const first = deferred<OpenWranglerResponse>();
    const second = deferred<OpenWranglerResponse>();
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind !== "redoStep") throw new Error(`Unexpected request ${candidate.kind}`);
      return candidate.viewRequestId === "redo-first" ? first.promise : second.promise;
    });
    const harness = createPanelHarness({ request }, { openResponse: initial });
    await harness.open();
    const firstPending = harness.receive(redoMessage("redo-first"));
    const secondPending = harness.receive(redoMessage("redo-second"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    first.resolve({
      kind: "error",
      code: "redo_unavailable",
      message: "There is no saved command.",
      recoverable: true,
      sessionId: metadata.sessionId,
      viewRequestId: "redo-first"
    });
    await firstPending;
    harness.posted.length = 0;
    await harness.receive({ kind: "requestSessionSnapshot" });
    expect(harness.posted.find(isSessionOpenedResponse)?.metadata.canRedo).toBe(false);

    second.resolve({
      kind: "error",
      code: "engine_error",
      message: "A later ordinary failure does not recreate history.",
      recoverable: true,
      sessionId: metadata.sessionId,
      viewRequestId: "redo-second"
    });
    await secondPending;
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });
    expect(harness.posted.find(isSessionOpenedResponse)?.metadata).toEqual({ ...initial.metadata, canRedo: false });
  });

  it("answers every lookup-file request with one correlated state", async () => {
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => ({
      kind: "lookupFileDescribed",
      revision: 0,
      columns: [{ name: "code", rawType: "String", type: "string" }],
      rowCount: 2
    }));
    const harness = createPanelHarness({ request });
    await harness.open();
    request.mockClear();
    const showOpenDialog = vi.fn(async (): Promise<vscode.Uri[] | undefined> => undefined);
    const mockWindow = window as unknown as { showOpenDialog?: typeof showOpenDialog };
    const trustDescriptor = Object.getOwnPropertyDescriptor(workspace, "isTrusted");
    mockWindow.showOpenDialog = showOpenDialog;
    const states = async (message: Record<string, unknown>) => {
      harness.posted.length = 0;
      await harness.receive({ kind: "lookupFile", ...message });
      return harness.posted.filter((posted) => (posted as { kind?: string }).kind === "lookupFileState");
    };
    try {
      Object.defineProperty(workspace, "isTrusted", { configurable: true, value: false });
      expect(await states({ requestId: "untrusted" })).toEqual([
        {
          kind: "lookupFileState",
          requestId: "untrusted",
          status: "failed",
          message: "Trust this workspace before looking up columns from another file."
        }
      ]);
      expect(showOpenDialog).not.toHaveBeenCalled();
      Object.defineProperty(workspace, "isTrusted", { configurable: true, value: true });

      expect(await states({ requestId: "cancelled" })).toEqual([
        { kind: "lookupFileState", requestId: "cancelled", status: "cancelled" }
      ]);
      showOpenDialog.mockResolvedValueOnce([Uri.file("/data/regions.xlsx")]);
      expect(await states({ requestId: "excel" })).toEqual([
        {
          kind: "lookupFileState",
          requestId: "excel",
          status: "failed",
          message: "Choose a saved CSV, TSV, Parquet or JSON Lines file."
        }
      ]);
      expect(request).not.toHaveBeenCalled();

      showOpenDialog.mockResolvedValueOnce([Uri.file("/data/regions.csv")]);
      const file = { path: Uri.file("/data/regions.csv").fsPath, format: "csv" };
      expect(await states({ requestId: "picked" })).toEqual([
        {
          kind: "lookupFileState",
          requestId: "picked",
          status: "described",
          file,
          columns: [{ name: "code", rawType: "String", type: "string" }],
          rowCount: 2
        }
      ]);
      expect(request).toHaveBeenCalledOnce();
      expect((request.mock.lastCall as unknown[] | undefined)?.[0]).toEqual({
        kind: "describeLookupFile",
        sessionId: metadata.sessionId,
        revision: 0,
        file
      });

      showOpenDialog.mockClear();
      request.mockRejectedValueOnce(new Error("The runtime stopped."));
      expect(await states({ requestId: "saved", file: { path: "/data/regions.parquet", format: "parquet" } })).toEqual([
        { kind: "lookupFileState", requestId: "saved", status: "failed", message: "The runtime stopped." }
      ]);
      expect(showOpenDialog).not.toHaveBeenCalled();
    } finally {
      delete mockWindow.showOpenDialog;
      if (trustDescriptor) Object.defineProperty(workspace, "isTrusted", trustDescriptor);
      else delete (workspace as unknown as { isTrusted?: unknown }).isTrusted;
    }
  });

  it("refuses untrusted Redo before bridge work and retains its correlated availability", async () => {
    const initial: SessionOpenedResponse = { ...openedResponse, metadata: { ...metadata, canRedo: true } };
    const request = vi.fn(async (): Promise<OpenWranglerResponse> => {
      throw new Error("An untrusted Redo must not reach the bridge.");
    });
    const harness = createPanelHarness({ request }, { openResponse: initial });
    await harness.open();
    harness.posted.length = 0;
    const trustDescriptor = Object.getOwnPropertyDescriptor(workspace, "isTrusted");
    try {
      Object.defineProperty(workspace, "isTrusted", { configurable: true, value: false });
      await harness.receive(redoMessage("redo-untrusted"));
      expect(request).not.toHaveBeenCalled();
      expect(harness.posted).toEqual([
        {
          kind: "error",
          code: "workspace_untrusted",
          message: "Trust this workspace before redoing a cleaning step.",
          recoverable: true,
          sessionId: metadata.sessionId,
          viewRequestId: "redo-untrusted"
        }
      ]);
      harness.posted.length = 0;
      await harness.receive({ kind: "requestSessionSnapshot" });
      expect(harness.posted.find(isSessionOpenedResponse)?.metadata).toEqual(initial.metadata);
    } finally {
      if (trustDescriptor) Object.defineProperty(workspace, "isTrusted", trustDescriptor);
      else delete (workspace as unknown as { isTrusted?: unknown }).isTrusted;
    }
  });

  it("does not let a pre-draft page replace the retained preview snapshot", async () => {
    const oldPage = deferred<OpenWranglerResponse>();
    const draft = {
      id: "uppercase-after-page",
      kind: "upperText",
      params: { column: { id: "c:0", name: "city" } }
    } as const;
    const preview: OpenWranglerResponse = {
      kind: "stepPreview",
      revision: 1,
      metadata: { ...metadata, revision: 1, draftStep: draft },
      page,
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 1,
        cells: [],
        truncated: false
      },
      code: "def clean_data(df):\n    return df\n"
    };
    const request = vi.fn(async (candidate: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
      if (candidate.kind === "getPage") return oldPage.promise;
      if (candidate.kind === "previewStep") return preview;
      throw new Error(`Unexpected request ${candidate.kind}`);
    });
    const harness = createPanelHarness({ request }, { openResponse: openedResponse });
    await harness.open();
    await confirmLatestSnapshot(harness);

    const pendingPage = harness.receive(pageMessage("pre-draft-page", "pre-draft-view"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await harness.receive({
      kind: "runtimeRequest",
      request: {
        kind: "previewStep",
        step: draft,
        offset: 0,
        limit: 20,
        columnOffset: 0,
        columnLimit: 16
      }
    });

    const stalePage: OpenWranglerResponse = {
      kind: "page",
      revision: 0,
      viewRequestId: "pre-draft-page",
      metadata,
      page
    };
    oldPage.resolve(stalePage);
    await pendingPage;
    harness.posted.length = 0;

    await harness.receive({ kind: "requestSessionSnapshot" });

    const retained = harness.posted.find(isSessionOpenedResponse);
    expect(retained?.metadata.revision).toBe(1);
    expect(retained?.metadata.draftStep).toEqual(draft);
    expect(latestRendererSynchronization(harness.posted)).toMatchObject({
      sessionId: metadata.sessionId,
      revision: 1
    });
  });

  it("replays retained state when an unhydrated renderer pulls its snapshot", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const opened = responseForSource(source);
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => opened)
      },
      { source, openResponse: opened }
    );
    await harness.open();
    harness.posted.length = 0;

    await harness.receive({ kind: "requestSessionSnapshot" });

    expect(harness.posted.slice(0, 2)).toEqual([hostSnapshot(opened), { kind: "importOptionsState", busy: false }]);
    expect(latestRendererSynchronization(harness.posted)).toMatchObject({
      sessionId: opened.metadata.sessionId,
      revision: opened.metadata.revision
    });
  });

  it("falls back exactly once when a hydrated renderer does not acknowledge a native import action", async () => {
    vi.useFakeTimers();
    try {
      const source: SessionSource = {
        kind: "file",
        label: "records.csv",
        path: "/workspace/records.csv",
        uri: "file:///workspace/records.csv",
        importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      };
      const opened = responseForSource(source);
      const configured = responseForSource(
        {
          ...source,
          importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        1
      );
      const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => configured);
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
      configureImportOptions({
        delimiter: ";",
        encoding: "utf-8",
        quoteChar: '"',
        hasHeader: true
      });
      harness.posted.length = 0;

      const command = OpenWranglerPanel.changeActiveImportOptions();
      const rendererRequest = harness.posted.find(isRendererImportRequest);
      if (!rendererRequest) throw new Error("The panel did not publish a renderer import request.");
      await vi.advanceTimersByTimeAsync(1_500);
      await command;

      expect(reconfigureFileSession).toHaveBeenCalledOnce();
      await harness.receive({ kind: "changeImportOptions", actionId: rendererRequest.actionId });
      expect(reconfigureFileSession).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces a manual renderer import intent with a pending native action", async () => {
    vi.useFakeTimers();
    try {
      const source: SessionSource = {
        kind: "file",
        label: "records.csv",
        path: "/workspace/records.csv",
        uri: "file:///workspace/records.csv",
        importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      };
      const opened = responseForSource(source);
      const configured = responseForSource(
        {
          ...source,
          importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        1
      );
      const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => configured);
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
      configureImportOptions({
        delimiter: ";",
        encoding: "utf-8",
        quoteChar: '"',
        hasHeader: true
      });
      harness.posted.length = 0;

      const command = OpenWranglerPanel.changeActiveImportOptions();
      const rendererRequest = harness.posted.find(isRendererImportRequest);
      if (!rendererRequest) throw new Error("The panel did not publish a renderer import request.");
      const manualIntent = harness.receive({ kind: "changeImportOptions" });
      await expect(command).resolves.toBe(true);
      await manualIntent;
      await vi.advanceTimersByTimeAsync(1_500);

      expect(reconfigureFileSession).toHaveBeenCalledOnce();
      await harness.receive({ kind: "changeImportOptions", actionId: rendererRequest.actionId });
      expect(reconfigureFileSession).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces a late manual intent with the active native fallback transaction", async () => {
    vi.useFakeTimers();
    try {
      const source: SessionSource = {
        kind: "file",
        label: "records.csv",
        path: "/workspace/records.csv",
        uri: "file:///workspace/records.csv",
        importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      };
      const opened = responseForSource(source);
      const configured = responseForSource(
        {
          ...source,
          importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        1
      );
      const importPrompt = deferred<ImportOptions>();
      vi.mocked(promptImportOptions).mockReturnValue(importPrompt.promise);
      const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => configured);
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
      harness.posted.length = 0;

      const command = OpenWranglerPanel.changeActiveImportOptions();
      const rendererRequest = harness.posted.find(isRendererImportRequest);
      if (!rendererRequest) throw new Error("The panel did not publish a renderer import request.");
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.waitFor(() => expect(promptImportOptions).toHaveBeenCalledOnce());

      const manualIntent = harness.receive({ kind: "changeImportOptions" });
      await Promise.resolve();
      expect(promptImportOptions).toHaveBeenCalledOnce();
      expect(reconfigureFileSession).not.toHaveBeenCalled();

      importPrompt.resolve(configured.metadata.source.importOptions!);
      await expect(Promise.all([command, manualIntent])).resolves.toEqual([true, undefined]);
      expect(reconfigureFileSession).toHaveBeenCalledOnce();
      expect(promptImportOptions).toHaveBeenCalledOnce();

      await harness.receive({ kind: "changeImportOptions", actionId: rendererRequest.actionId });
      expect(reconfigureFileSession).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces a native command with an already active manual import transaction", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const opened = responseForSource(source);
    const configured = responseForSource(
      {
        ...source,
        importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      },
      1
    );
    const importPrompt = deferred<ImportOptions>();
    vi.mocked(promptImportOptions).mockReturnValue(importPrompt.promise);
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => configured);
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
    harness.posted.length = 0;

    const manualIntent = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(promptImportOptions).toHaveBeenCalledOnce());
    const command = OpenWranglerPanel.changeActiveImportOptions();
    await Promise.resolve();
    expect(harness.posted.filter(isRendererImportRequest)).toHaveLength(0);
    expect(promptImportOptions).toHaveBeenCalledOnce();

    importPrompt.resolve(configured.metadata.source.importOptions!);
    await expect(Promise.all([manualIntent, command])).resolves.toEqual([undefined, true]);
    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(promptImportOptions).toHaveBeenCalledOnce();
  });

  it("runs the native import command in the host before the renderer first becomes ready", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const opened = responseForSource(source);
    const configured = responseForSource(
      {
        ...source,
        importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
      },
      1
    );
    const reconfigureFileSession = vi.fn(
      async (
        _sessionId: string,
        _revision: number,
        _nextSource: SessionSource,
        _options?: BridgeRequestOptions
      ): Promise<OpenWranglerResponse> => configured
    );
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => opened),
        reconfigureFileSession
      },
      { source, openResponse: opened }
    );
    await harness.open();
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    harness.posted.length = 0;

    await expect(OpenWranglerPanel.changeActiveImportOptions()).resolves.toBe(true);

    expect(promptImportOptions).toHaveBeenCalledOnce();
    expect(reconfigureFileSession).toHaveBeenCalledOnce();
    expect(reconfigureFileSession.mock.calls[0]?.[2].importOptions).toEqual(configured.metadata.source.importOptions);
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      hostSnapshot(configured),
      { kind: "importOptionsState", busy: false }
    ]);
    expect(harness.posted).not.toContainEqual({ kind: "requestImportOptionsChange" });

    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });

    expect(harness.posted.slice(0, 2)).toEqual([
      { kind: "stepInspectionCleared", resumeProfiling: false },
      hostSnapshot(configured)
    ]);
    expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: false });
    expect(latestRendererSynchronization(harness.posted)).toMatchObject({
      sessionId: configured.metadata.sessionId,
      revision: configured.metadata.revision
    });
  });

  it("replays a pre-renderer native import failure after restoring the confirmed snapshot", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "records.csv",
      path: "/workspace/records.csv",
      uri: "file:///workspace/records.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const opened = responseForSource(source);
    const failure: OpenWranglerResponse = {
      kind: "error",
      code: "invalid_import_options",
      message: "The selected delimiter does not match this file.",
      recoverable: true
    };
    const reconfigureFileSession = vi.fn(async (): Promise<OpenWranglerResponse> => failure);
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => opened),
        reconfigureFileSession
      },
      { source, openResponse: opened }
    );
    await harness.open();
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    harness.posted.length = 0;

    await expect(OpenWranglerPanel.changeActiveImportOptions()).resolves.toBe(true);

    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" },
      failure,
      { kind: "importOptionsState", busy: false }
    ]);

    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });

    expect(harness.posted.slice(0, 3)).toEqual([
      { kind: "stepInspectionCleared", resumeProfiling: false },
      hostSnapshot(opened),
      failure
    ]);
    expect(harness.posted).toContainEqual({ kind: "importOptionsState", busy: false });
    expect(latestRendererSynchronization(harness.posted)).toMatchObject({
      sessionId: opened.metadata.sessionId,
      revision: opened.metadata.revision
    });
  });

  it("does not let an initially hidden panel replace the active command target", async () => {
    const executeCommand = vi.spyOn(commands, "executeCommand");
    const active = createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        source: {
          kind: "file",
          label: "records.csv",
          path: "/workspace/records.csv"
        }
      }
    );
    await active.open();
    executeCommand.mockClear();

    createPanelHarness(
      { request: vi.fn(async () => openedResponse) },
      {
        active: false,
        source: {
          kind: "file",
          label: "other.parquet",
          path: "/workspace/other.parquet"
        }
      }
    );

    expect(executeCommand).not.toHaveBeenCalledWith("setContext", "openWrangler.canChangeImportOptions", false);
  });

  it("falls back from an out-of-range horizontal block setting before exposing or requesting it", async () => {
    vi.spyOn(workspace, "getConfiguration").mockImplementation(
      () =>
        ({
          get: (key: string, fallback?: unknown): unknown => (key === "fetchColumnBlockSize" ? 999 : fallback)
        }) as vscode.WorkspaceConfiguration
    );
    const request = vi.fn(async (_request: OpenWranglerRequest): Promise<OpenWranglerResponse> => openedResponse);
    const harness = createPanelHarness({ request }, { delegateOpen: true });

    expect(harness.html).toContain('data-fetch-column-block-size="16"');
    expect(request).not.toHaveBeenCalled();
    await harness.open();
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      kind: "openSession",
      columnOffset: 0,
      columnLimit: 16
    });
  });

  it("caps the maximum configured grid block before exposing or requesting it", async () => {
    vi.spyOn(workspace, "getConfiguration").mockReturnValue({
      get: (key: string, fallback?: unknown): unknown =>
        key === "fetchBlockSize" ? 2_000 : key === "fetchColumnBlockSize" ? 256 : fallback
    } as vscode.WorkspaceConfiguration);
    const request = vi.fn(async (_request: OpenWranglerRequest): Promise<OpenWranglerResponse> => openedResponse);
    const harness = createPanelHarness({ request }, { delegateOpen: true });

    expect(harness.html).toContain('data-fetch-block-size="390" data-fetch-column-block-size="256"');
    expect(request).not.toHaveBeenCalled();
    await harness.open();
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      kind: "openSession",
      pageSize: 390,
      columnOffset: 0,
      columnLimit: 256
    });
  });

  it("forwards validated profile priority and rejects unsupported values", async () => {
    const request = vi.fn(
      async (candidate: OpenWranglerRequest, _options?: BridgeRequestOptions): Promise<OpenWranglerResponse> => {
        if (candidate.kind === "getSummary") {
          return {
            kind: "summary",
            revision: metadata.revision,
            viewRequestId: candidate.viewRequestId,
            summaries: [summary]
          };
        }
        throw new Error(`Unexpected request ${candidate.kind}`);
      }
    );
    const prioritizeViewRequest = vi.fn();
    const harness = createPanelHarness({ request, prioritizeViewRequest });
    await harness.open();
    await harness.send({ kind: "setViewContext", viewContextId: "priority-view" });

    await harness.send({ kind: "prioritizeViewRequest", viewRequestId: "selected-summary" });
    expect(prioritizeViewRequest).toHaveBeenCalledWith("session", "selected-summary");
    await harness.send({ kind: "prioritizeViewRequest", viewRequestId: "selected-summary", priority: "interactive" });
    expect(prioritizeViewRequest).toHaveBeenCalledOnce();

    await harness.send({
      kind: "runtimeRequest",
      priority: "interactive",
      viewContextId: "priority-view",
      request: {
        kind: "getSummary",
        viewRequestId: "selected-summary",
        filterModel: metadata.filterModel,
        columnIds: ["c:0"]
      }
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "getSummary", viewRequestId: "selected-summary" }),
      expect.objectContaining({
        priority: "interactive",
        viewContextId: "priority-view",
        onProgress: expect.any(Function),
        cancellation: expect.objectContaining({ isCancellationRequested: false })
      })
    );

    request.mockClear();
    await harness.send({
      kind: "runtimeRequest",
      priority: "urgent",
      viewContextId: "priority-view",
      request: {
        kind: "getSummary",
        viewRequestId: "invalid-priority",
        filterModel: metadata.filterModel,
        columnIds: ["c:0"]
      }
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects a stale profile from an older opaque view even when metadata and filters match", async () => {
    let resolveStaleSummary: ((response: OpenWranglerResponse) => void) | undefined;
    let resolveStaleStats: ((response: OpenWranglerResponse) => void) | undefined;
    const bridge: OpenWranglerBridge = {
      request: vi.fn((request: OpenWranglerRequest) => {
        if (request.kind === "getSummary") {
          return new Promise<OpenWranglerResponse>((resolve) => {
            resolveStaleSummary = resolve;
          });
        }
        if (request.kind === "getDatasetStats") {
          return new Promise<OpenWranglerResponse>((resolve) => {
            resolveStaleStats = resolve;
          });
        }
        if (request.kind === "getPage") {
          return Promise.resolve<OpenWranglerResponse>({
            kind: "page",
            revision: metadata.revision,
            viewRequestId: request.viewRequestId,
            metadata,
            page
          });
        }
        throw new Error(`Unexpected request ${request.kind}`);
      }),
      setViewContext: vi.fn()
    };
    const harness = createPanelHarness(bridge);
    await harness.open();

    await confirmLatestSnapshot(harness);
    await harness.send({ kind: "setViewContext", viewContextId: "view-a" });
    const stale = harness.send({
      kind: "runtimeRequest",
      viewContextId: "view-a",
      request: {
        kind: "getSummary",
        viewRequestId: "summary-a",
        filterModel: metadata.filterModel,
        columnIds: ["c:0"]
      }
    });
    const staleStats = harness.send({
      kind: "runtimeRequest",
      viewContextId: "view-a",
      request: {
        kind: "getDatasetStats",
        viewRequestId: "stats-a",
        filterModel: metadata.filterModel
      }
    });

    await harness.send(pageMessage("page-b", "view-b"));
    await harness.send({ kind: "setViewContext", viewContextId: "view-b" });
    await harness.send(pageMessage("page-a-again", "view-a-again"));
    await harness.send({ kind: "setViewContext", viewContextId: "view-a-again" });
    resolveStaleSummary?.({
      kind: "summary",
      revision: metadata.revision,
      viewRequestId: "summary-a",
      summaries: [summary]
    });
    resolveStaleStats?.({
      kind: "datasetStats",
      revision: metadata.revision,
      viewRequestId: "stats-a",
      stats: { missingCells: 1, missingRows: 1, duplicateRows: 0, missingValuesByColumn: [] }
    });
    await Promise.all([stale, staleStats]);

    await harness.send({ kind: "ready" });
    const retained = [...harness.posted]
      .reverse()
      .find((message): message is SessionOpenedResponse => isSessionOpenedResponse(message));
    if (!retained) throw new Error("The panel did not retain the opened session response.");
    expect(retained.kind).toBe("sessionOpened");
    expect(retained.summaries).toEqual([]);
    expect(retained.metadata.stats).toBeUndefined();
    expect(bridge.setViewContext).toHaveBeenCalledWith("session", "view-a-again");
    expect(bridge.setViewContext).toHaveBeenLastCalledWith("session", undefined);
  });

  it("retains profiles only while subsequent pages stay in the same opaque view", async () => {
    const bridge: OpenWranglerBridge = {
      request: vi.fn(async (request: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (request.kind === "getSummary") {
          return {
            kind: "summary",
            revision: metadata.revision,
            viewRequestId: request.viewRequestId,
            summaries: [summary]
          };
        }
        if (request.kind === "getDatasetStats") {
          return {
            kind: "datasetStats",
            revision: metadata.revision,
            viewRequestId: request.viewRequestId,
            stats: { missingCells: 0, missingRows: 0, duplicateRows: 0, missingValuesByColumn: [] }
          };
        }
        if (request.kind === "getPage") {
          return {
            kind: "page",
            revision: metadata.revision,
            viewRequestId: request.viewRequestId,
            metadata,
            page: { ...page, offset: 200 }
          };
        }
        throw new Error(`Unexpected request ${request.kind}`);
      })
    };
    const harness = createPanelHarness(bridge);
    await harness.open();
    await confirmLatestSnapshot(harness);
    await harness.send({ kind: "setViewContext", viewContextId: "current-view" });
    await harness.send({
      kind: "runtimeRequest",
      viewContextId: "current-view",
      request: {
        kind: "getSummary",
        viewRequestId: "current-summary",
        filterModel: metadata.filterModel,
        columnIds: ["c:0"]
      }
    });
    await harness.send({
      kind: "runtimeRequest",
      viewContextId: "current-view",
      request: {
        kind: "getDatasetStats",
        viewRequestId: "current-stats",
        filterModel: metadata.filterModel
      }
    });
    await harness.send(pageMessage("same-view-next-page", "current-view"));
    await harness.send({ kind: "ready" });

    const retained = [...harness.posted]
      .reverse()
      .find((message): message is SessionOpenedResponse => isSessionOpenedResponse(message));
    if (!retained) throw new Error("The panel did not retain the opened session response.");
    expect(retained.summaries).toEqual([summary]);
    expect(retained.metadata.stats?.missingCells).toBe(0);
    expect(retained.page.offset).toBe(200);
  });

  it("retains duplicate-label profiles by stable ID and republishes them in schema order", async () => {
    const duplicateMetadata: SessionMetadata = {
      ...metadata,
      backend: "pandas",
      shape: { rows: 2, columns: 2 },
      filteredShape: { rows: 2, columns: 2 },
      schema: [
        { id: "c:left", name: "duplicate", position: 0, rawType: "Int64", type: "integer", nullable: false },
        { id: "c:right", name: "duplicate", position: 1, rawType: "Float64", type: "float", nullable: false }
      ]
    };
    const duplicatePage: GridPage = { ...page, columnIds: ["c:left", "c:right"], rows: [] };
    const summariesById = new Map<string, ColumnSummary>([
      [
        "c:left",
        {
          ...summary,
          columnId: "c:left",
          column: "duplicate",
          type: "integer",
          rawType: "Int64",
          numeric: { min: 1, max: 1 }
        }
      ],
      [
        "c:right",
        {
          ...summary,
          columnId: "c:right",
          column: "duplicate",
          type: "float",
          rawType: "Float64",
          numeric: { min: 10, max: 20 }
        }
      ]
    ]);
    const bridge: OpenWranglerBridge = {
      request: vi.fn(async (request: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (request.kind !== "getSummary") throw new Error(`Unexpected request ${request.kind}`);
        const columnId = request.columnIds?.[0];
        const columnSummary = columnId ? summariesById.get(columnId) : undefined;
        if (!columnSummary) throw new Error("Expected a known duplicate-label summary ID.");
        return {
          kind: "summary",
          revision: duplicateMetadata.revision,
          viewRequestId: request.viewRequestId,
          summaries: [columnSummary]
        };
      }),
      setViewContext: vi.fn()
    };
    const harness = createPanelHarness(bridge, {
      openResponse: { kind: "sessionOpened", metadata: duplicateMetadata, page: duplicatePage, summaries: [] }
    });
    await harness.open();
    await confirmLatestSnapshot(harness);
    await harness.send({ kind: "setViewContext", viewContextId: "duplicate-view" });
    for (const columnId of ["c:right", "c:left"]) {
      await harness.send({
        kind: "runtimeRequest",
        viewContextId: "duplicate-view",
        request: {
          kind: "getSummary",
          viewRequestId: `summary-${columnId}`,
          filterModel: duplicateMetadata.filterModel,
          columnIds: [columnId]
        }
      });
    }
    await harness.send({ kind: "ready" });

    const retained = [...harness.posted]
      .reverse()
      .find((message): message is SessionOpenedResponse => isSessionOpenedResponse(message));
    if (!retained) throw new Error("The panel did not retain duplicate-label profiles.");
    expect(retained.summaries.map((item) => [item.columnId, item.numeric?.min])).toEqual([
      ["c:left", 1],
      ["c:right", 10]
    ]);
  });

  it("forwards only validated queued-view cancellation messages", async () => {
    const bridge: OpenWranglerBridge = {
      request: vi.fn(async () => openedResponse),
      cancelViewRequests: vi.fn()
    };
    const harness = createPanelHarness(bridge);
    await harness.open();

    await harness.send({ kind: "cancelViewRequests", viewRequestIds: ["summary-a", "stats-a"] });
    await harness.send({ kind: "cancelViewRequests", viewRequestIds: ["", 3] });

    expect(bridge.cancelViewRequests).toHaveBeenCalledTimes(1);
    expect(bridge.cancelViewRequests).toHaveBeenCalledWith("session", ["summary-a", "stats-a"]);
  });

  it.each(["matching", "different session", "different revision"] as const)(
    "binds the initial draft presentation to its snapshot (%s)",
    async (identity) => {
      const draftStep = { id: "draft", kind: "lowerText" as const, params: { column: { id: "c:0", name: "city" } } };
      const opened = { ...openedResponse, metadata: { ...metadata, draftStep } };
      const draft = {
        diff: {
          addedRows: 0,
          removedRows: 0,
          addedColumns: [],
          removedColumns: [],
          changedCells: 1,
          cells: [],
          truncated: false
        },
        warnings: ["Review the draft"],
        beforeSchema: metadata.schema
      };
      const state: GridViewState = {
        columnWidths: new Map([["c:0", 260]]),
        selectedColumnId: "c:0",
        viewport: { firstVisibleRow: 1, scrollLeft: 44 }
      };
      const harness = createPanelHarness(
        {
          request: vi.fn(),
          getViewState: () => state,
          getSessionPresentation: () => ({
            sessionId: identity === "different session" ? "other-session" : metadata.sessionId,
            revision: identity === "different revision" ? 1 : metadata.revision,
            code: "clean_df = df",
            draft
          })
        },
        { openResponse: opened }
      );
      await harness.open();
      expect(harness.posted).toEqual([
        { kind: "stepInspectionCleared", resumeProfiling: true },
        {
          ...hostSnapshot(opened),
          viewState: { ...state, columnWidths: [["c:0", 260]] },
          ...(identity === "matching" ? { presentation: { sessionId: metadata.sessionId, revision: 0, draft } } : {})
        }
      ]);
    }
  );

  it("refuses an atomic snapshot whose host-owned viewport cannot be serialized", async () => {
    const state: GridViewState = {
      columnWidths: new Map([["c:0", 20]]),
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    };
    const harness = createPanelHarness({ request: vi.fn(), getViewState: () => state });
    await harness.open();
    expect(harness.posted).toEqual([{ kind: "stepInspectionCleared", resumeProfiling: true }]);
    expect(OpenWranglerPanel.panelHydratedForSession(metadata.sessionId)).toBe(false);

    state.columnWidths = new Map([["c:0", 260]]);
    await harness.receive({ kind: "ready" });
    expect(harness.posted.filter(isSessionOpenedResponse)).toEqual([
      {
        ...hostSnapshot(openedResponse),
        viewState: { ...state, columnWidths: [["c:0", 260]] }
      }
    ]);
    await acknowledgeLatestRendererSynchronization(harness);
    expect(OpenWranglerPanel.panelHydratedForSession(metadata.sessionId)).toBe(true);
  });

  it("round-trips only validated host-owned grid presentation state", async () => {
    const state = {
      columnWidths: new Map([["c:0", 260]]),
      selectedColumnId: "c:0",
      viewport: { firstVisibleRow: 1, scrollLeft: 44 }
    };
    const serializedState = { ...state, columnWidths: [["c:0", 260]] };
    const bridge: OpenWranglerBridge = {
      request: vi.fn(async (request: OpenWranglerRequest): Promise<OpenWranglerResponse> => {
        if (request.kind === "getPage") {
          return {
            kind: "page",
            revision: metadata.revision + 1,
            viewRequestId: request.viewRequestId,
            metadata: { ...metadata, revision: metadata.revision + 1 },
            page
          };
        }
        return openedResponse;
      }),
      getViewState: vi.fn(() => state),
      updateViewState: vi.fn(async () => undefined)
    };
    const harness = createPanelHarness(bridge);
    await harness.open();

    await harness.send({ kind: "ready" });
    expect(harness.posted).toContainEqual({ ...hostSnapshot(openedResponse), viewState: serializedState });

    const synchronization = latestRendererSynchronization(harness.posted);
    const staleSyncId = `${synchronization.syncId.startsWith("A") ? "B" : "A"}${synchronization.syncId.slice(1)}`;
    harness.posted.length = 0;
    await harness.send({ kind: "updateViewState", state: serializedState });
    expect(bridge.updateViewState).not.toHaveBeenCalled();
    expect(harness.posted).toEqual([]);

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: staleSyncId,
      sessionId: synchronization.sessionId,
      revision: synchronization.revision
    });
    await harness.send({ kind: "updateViewState", state: serializedState });
    expect(bridge.updateViewState).not.toHaveBeenCalled();

    await harness.receive({
      kind: "rendererSynchronized",
      syncId: synchronization.syncId,
      sessionId: synchronization.sessionId,
      revision: synchronization.revision
    });
    await harness.send({ kind: "updateViewState", state: serializedState });
    await harness.send({
      kind: "updateViewState",
      state: { ...serializedState, columnWidths: [["c:0", 20]] }
    });
    await harness.send({
      kind: "updateViewState",
      state: { ...state, viewport: { firstVisibleRow: Number.NaN, scrollLeft: 0 } }
    });

    expect(bridge.updateViewState).toHaveBeenCalledOnce();
    expect(bridge.updateViewState).toHaveBeenCalledWith("session", state);

    await harness.send(pageMessage("next-page", "current-view"));
    const stateAfterPageRevision = {
      ...serializedState,
      columnWidths: [["c:0", 261]]
    };
    await harness.send({ kind: "updateViewState", state: stateAfterPageRevision });
    expect(bridge.updateViewState).toHaveBeenCalledTimes(2);
    expect(bridge.updateViewState).toHaveBeenLastCalledWith("session", {
      ...stateAfterPageRevision,
      columnWidths: new Map([["c:0", 261]])
    });
  });

  it("rejects a late renderer view-state write while import reconfiguration owns the session", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source, 2);
    const replacement = deferred<OpenWranglerResponse>();
    const authoritativeState = {
      columnWidths: new Map([["c:0", 245]]),
      selectedColumnId: "c:0",
      viewport: { firstVisibleRow: 1, scrollLeft: 18 }
    };
    const updateViewState = vi.fn(async () => undefined);
    const reconfigureFileSession = vi.fn(async () => replacement.promise);
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => initial),
        reconfigureFileSession,
        getViewState: vi.fn(() => authoritativeState),
        updateViewState
      },
      { source, openResponse: initial }
    );
    await harness.open();
    await confirmLatestSnapshot(harness);
    harness.posted.length = 0;
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });

    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    await harness.receive({
      kind: "updateViewState",
      state: {
        columnWidths: [["c:0", 310]],
        selectedColumnId: "c:0",
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      }
    });

    expect(updateViewState).not.toHaveBeenCalled();
    expect(harness.posted).toEqual([
      { kind: "importOptionsState", busy: true },
      { kind: "importOptionsState", busy: true, activity: "Reopening with the new import options…" }
    ]);

    replacement.resolve(
      responseForSource(
        {
          ...source,
          importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        3
      )
    );
    await changing;
  });

  it("re-publishes the import lock after restoring a recreated renderer", async () => {
    const source: SessionSource = {
      kind: "file",
      label: "sample.csv",
      path: "/workspace/sample.csv",
      uri: "file:///workspace/sample.csv",
      importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
    };
    const initial = responseForSource(source, 2);
    const replacement = deferred<OpenWranglerResponse>();
    const reconfigureFileSession = vi.fn(async () => replacement.promise);
    const harness = createPanelHarness(
      {
        request: vi.fn(async () => initial),
        reconfigureFileSession
      },
      { source, openResponse: initial }
    );
    await harness.open();
    configureImportOptions({
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });

    const changing = harness.receive({ kind: "changeImportOptions" });
    await vi.waitFor(() => expect(reconfigureFileSession).toHaveBeenCalledOnce());
    harness.posted.length = 0;
    await harness.receive({ kind: "ready" });

    expect(harness.posted).toContainEqual(hostSnapshot(initial));
    expect(harness.posted).toContainEqual({
      kind: "importOptionsState",
      busy: true,
      activity: "Reopening with the new import options…"
    });
    expect(latestRendererSynchronization(harness.posted)).toMatchObject({
      sessionId: initial.metadata.sessionId,
      revision: initial.metadata.revision
    });

    replacement.resolve(
      responseForSource(
        {
          ...source,
          importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
        },
        3
      )
    );
    await changing;
  });

  it("forwards only validated applied-step inspection and host-clear messages with correlation", async () => {
    const inspectionPage = {
      ...page,
      offset: 200,
      rows: [{ ...page.rows[0], id: "r:200", rowNumber: 200 }]
    };
    const inspection: OpenWranglerResponse = {
      kind: "stepInspection",
      revision: 0,
      stepId: "round-sales",
      stepIndex: 0,
      inputPage: inspectionPage,
      outputPage: inspectionPage,
      inputRowAxis: { kind: "positional", levelNames: [] },
      outputRowAxis: { kind: "positional", levelNames: [] },
      inputSchema: metadata.schema,
      outputSchema: metadata.schema,
      diff: {
        addedRows: 0,
        removedRows: 0,
        addedColumns: [],
        removedColumns: [],
        changedCells: 0,
        cells: [],
        truncated: false
      },
      code: "# selected prefix"
    };
    const bridge: OpenWranglerBridge = {
      request: vi.fn(async () => inspection),
      clearStepInspection: vi.fn()
    };
    const harness = createPanelHarness(bridge);
    await harness.open();

    await harness.send({
      kind: "runtimeRequest",
      request: {
        kind: "inspectStep",
        stepId: "round-sales",
        offset: 200,
        limit: 200,
        columnOffset: 0,
        columnLimit: 16
      }
    });
    await harness.send({ kind: "clearStepInspection" });
    await harness.send({
      kind: "runtimeRequest",
      request: { kind: "inspectStep", stepId: "", offset: 0, limit: 200, columnOffset: 0, columnLimit: 16 }
    });

    expect(bridge.request).toHaveBeenCalledOnce();
    expect(bridge.request).toHaveBeenCalledWith(
      {
        kind: "inspectStep",
        sessionId: "session",
        revision: 0,
        stepId: "round-sales",
        offset: 200,
        limit: 200,
        columnOffset: 0,
        columnLimit: 16
      },
      expect.objectContaining({
        onProgress: expect.any(Function),
        cancellation: expect.objectContaining({ isCancellationRequested: false })
      })
    );
    expect(bridge.clearStepInspection).toHaveBeenCalledOnce();
    expect(bridge.clearStepInspection).toHaveBeenCalledWith("session");
    expect(harness.posted).toContainEqual({
      kind: "stepInspectionResult",
      stepId: "round-sales",
      offset: 200,
      limit: 200,
      columnOffset: 0,
      columnLimit: 16,
      response: inspection
    });
  });

  it("clears retained and recreated inspection state when the active panel changes", async () => {
    const firstBridge: OpenWranglerBridge = {
      request: vi.fn(async () => openedResponse),
      clearStepInspection: vi.fn(),
      setActiveSession: vi.fn()
    };
    const secondResponse: SessionOpenedResponse = {
      ...openedResponse,
      metadata: { ...metadata, sessionId: "second-session" }
    };
    const secondBridge: OpenWranglerBridge = {
      request: vi.fn(async () => secondResponse),
      clearStepInspection: vi.fn(),
      setActiveSession: vi.fn()
    };
    const first = createPanelHarness(firstBridge);
    await first.open();
    first.posted.length = 0;
    const second = createPanelHarness(secondBridge, { openResponse: secondResponse });
    await second.open();

    expect(first.posted).toContainEqual({ kind: "stepInspectionCleared", resumeProfiling: false });
    expect(second.posted).toContainEqual({ kind: "stepInspectionCleared", resumeProfiling: true });
    expect(secondBridge.setActiveSession).toHaveBeenLastCalledWith("second-session");

    first.posted.length = 0;
    second.posted.length = 0;
    first.activate();

    expect(second.posted).toContainEqual({ kind: "stepInspectionCleared", resumeProfiling: false });
    expect(first.posted).toContainEqual({ kind: "stepInspectionCleared", resumeProfiling: true });
    expect(firstBridge.setActiveSession).toHaveBeenLastCalledWith("session");

    vi.mocked(firstBridge.clearStepInspection!).mockClear();
    first.posted.length = 0;
    await first.send({ kind: "ready" });

    expect(firstBridge.clearStepInspection).toHaveBeenCalledWith("session");
    expect(first.posted[0]).toEqual({ kind: "stepInspectionCleared", resumeProfiling: false });
    expect(first.posted).toContainEqual(hostSnapshot(openedResponse));
  });
});
