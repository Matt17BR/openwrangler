import * as vscode from "vscode";
import { describe, expect, it, vi } from "vitest";
import type { OpenSessionRequest, SessionSource } from "../shared/protocol";
import { isOpenWranglerResponse } from "../shared/protocolValidation";
import { RKernelBridge } from "../extension/r/rKernelBridge";
import type { RKernelBridgeTransport } from "../extension/r/rKernelBridgeTransport";
import { R_KERNEL_TRANSPORT_VERSION, type RKernelRunnableScriptResult } from "../extension/r/rKernelProtocol";
import { RKernelDiagnosticError } from "../extension/r/rKernelTransport";
import type { RFramePageContract } from "../extension/r/rFrameContract";
import {
  createRKernelBridge as createBridge,
  deferred,
  fakeRKernelTransport as fakeTransport,
  rKernelBridgeSessionId as sessionId,
  rKernelDocumentOpenRequest as documentOpenRequest,
  rKernelFrameContract as frameContract,
  rKernelPlanRequest as planRequest,
  rKernelRenameContract as renameContract,
  rKernelRenameDiff as renameDiff,
  rKernelRenamePreviewRequest as renamePreviewRequest
} from "./rKernelBridgeTestFixtures";

const fileSource: SessionSource = {
  kind: "file",
  label: "orders.csv",
  path: "/workspace/orders.csv",
  uri: "file:///workspace/orders.csv"
};
const context = {
  extension: { packageJSON: { version: "2.0.0-preview.1" } },
  subscriptions: []
} as unknown as vscode.ExtensionContext;

function fileOpenRequest(mode: OpenSessionRequest["mode"] = "editing"): OpenSessionRequest {
  return {
    kind: "openSession",
    source: fileSource,
    requestedSessionId: sessionId,
    backend: "r",
    mode,
    pageSize: 20,
    columnOffset: 0,
    columnLimit: 8
  };
}

function createFileBridge(transport: RKernelBridgeTransport): RKernelBridge {
  return new RKernelBridge(context, transport, () => sessionId, undefined, undefined, {}, undefined, fileSource);
}

async function applyRenameStep(
  bridge: RKernelBridge,
  transport: ReturnType<typeof fakeTransport>,
  source: RFramePageContract
): Promise<number> {
  const renamed = renameContract(source, "r:c:0", "amount");
  transport.queuePreview({
    sessionId,
    revision: 1,
    page: renamed,
    diff: renameDiff(),
    code: "open_wrangler_result <- orders"
  });
  await expect(bridge.request(renamePreviewRequest(0))).resolves.toMatchObject({ kind: "stepPreview" });
  transport.applyDraft.mockResolvedValueOnce({
    sessionId,
    action: "apply",
    revision: 2,
    page: renamed,
    code: "open_wrangler_result <- orders"
  });
  await expect(bridge.request(planRequest("applyDraft", 1))).resolves.toMatchObject({ kind: "planUpdated" });
  return 2;
}

describe("R runnable script generation", () => {
  it("generates a runnable script for the committed editing plan", async () => {
    const transport = fakeTransport(frameContract());
    const script: RKernelRunnableScriptResult = {
      sessionId,
      revision: 2,
      code: "clean_data <- function(df) {\n    df\n}\n"
    };
    transport.generateRunnableScript.mockResolvedValueOnce(script);
    const bridge = createFileBridge(transport);
    try {
      await expect(bridge.request(fileOpenRequest())).resolves.toMatchObject({ kind: "sessionOpened" });
      await applyRenameStep(bridge, transport, frameContract());
      const response = await bridge.request({
        kind: "generateRunnableScript",
        sessionId,
        revision: 2
      });
      expect(response).toEqual({ kind: "runnableScript", revision: 2, code: script.code });
      expect(isOpenWranglerResponse(response)).toBe(true);
      expect(transport.generateRunnableScript).toHaveBeenCalledExactlyOnceWith(
        sessionId,
        2,
        expect.objectContaining({ timeoutMs: expect.any(Number) })
      );
    } finally {
      await bridge.dispose();
    }
  });

  it("rejects sessions that are unknown, viewing, stale, drafting, empty, or kernel-invalidated", async () => {
    const unknownTransport = fakeTransport(frameContract());
    const unknownBridge = createFileBridge(unknownTransport);
    const missing = await unknownBridge.request({
      kind: "generateRunnableScript",
      sessionId: "missing-session",
      revision: 0
    });
    expect(missing).toMatchObject({ kind: "error", code: "unknown_session" });
    expect(unknownTransport.generateRunnableScript).not.toHaveBeenCalled();
    await unknownBridge.dispose();

    const viewingTransport = fakeTransport(frameContract());
    const viewingBridge = createFileBridge(viewingTransport);
    try {
      await viewingBridge.request(fileOpenRequest("viewing"));
      await expect(
        viewingBridge.request({ kind: "generateRunnableScript", sessionId, revision: 0 })
      ).resolves.toMatchObject({ kind: "error", code: "unsupported_mode" });
      expect(viewingTransport.generateRunnableScript).not.toHaveBeenCalled();
    } finally {
      await viewingBridge.dispose();
    }

    const emptyTransport = fakeTransport(frameContract());
    const emptyBridge = createFileBridge(emptyTransport);
    try {
      await emptyBridge.request(fileOpenRequest());
      await expect(
        emptyBridge.request({ kind: "generateRunnableScript", sessionId, revision: 0 })
      ).resolves.toMatchObject({
        kind: "error",
        code: "invalid_request",
        message: expect.stringContaining("Add a cleaning step")
      });
      expect(emptyTransport.generateRunnableScript).not.toHaveBeenCalled();
    } finally {
      await emptyBridge.dispose();
    }

    const draftTransport = fakeTransport(frameContract());
    const draftBridge = createFileBridge(draftTransport);
    try {
      await draftBridge.request(fileOpenRequest());
      draftTransport.queuePreview({
        sessionId,
        revision: 1,
        page: renameContract(frameContract(), "r:c:0", "amount"),
        diff: renameDiff(),
        code: "open_wrangler_result <- orders"
      });
      await expect(draftBridge.request(renamePreviewRequest(0))).resolves.toMatchObject({ kind: "stepPreview" });
      await expect(
        draftBridge.request({ kind: "generateRunnableScript", sessionId, revision: 1 })
      ).resolves.toMatchObject({
        kind: "error",
        code: "invalid_request",
        message: expect.stringContaining("Apply or discard")
      });
      expect(draftTransport.generateRunnableScript).not.toHaveBeenCalled();
    } finally {
      await draftBridge.dispose();
    }

    const appliedTransport = fakeTransport(frameContract());
    const appliedBridge = createFileBridge(appliedTransport);
    try {
      await appliedBridge.request(fileOpenRequest());
      await applyRenameStep(appliedBridge, appliedTransport, frameContract());
      await expect(
        appliedBridge.request({ kind: "generateRunnableScript", sessionId, revision: 1 })
      ).resolves.toMatchObject({ kind: "error", code: "stale_revision" });
      appliedTransport.invalidate();
      await expect(
        appliedBridge.request({ kind: "generateRunnableScript", sessionId, revision: 2 })
      ).resolves.toMatchObject({ kind: "error", code: "r_kernel_changed" });
      expect(appliedTransport.generateRunnableScript).not.toHaveBeenCalled();
    } finally {
      await appliedBridge.dispose();
    }
  });

  it("rejects non-file R sources with a clear standalone-script requirement", async () => {
    const transport = fakeTransport(frameContract());
    const bridge = createBridge(transport);
    try {
      await expect(bridge.request(documentOpenRequest("editing"))).resolves.toMatchObject({ kind: "sessionOpened" });
      await expect(bridge.request({ kind: "generateRunnableScript", sessionId, revision: 0 })).resolves.toMatchObject({
        kind: "error",
        code: "unsupported_source",
        message: expect.stringContaining("file source")
      });
      expect(transport.generateRunnableScript).not.toHaveBeenCalled();
    } finally {
      await bridge.dispose();
    }
  });

  it("rejects mismatched kernel responses and kernel changes during generation", async () => {
    const mismatchTransport = fakeTransport(frameContract());
    const mismatchBridge = createFileBridge(mismatchTransport);
    try {
      await mismatchBridge.request(fileOpenRequest());
      await applyRenameStep(mismatchBridge, mismatchTransport, frameContract());
      mismatchTransport.generateRunnableScript.mockResolvedValueOnce({
        sessionId,
        revision: 3,
        code: "clean_data <- function(df) df"
      });
      await expect(mismatchBridge.request({ kind: "generateRunnableScript", sessionId, revision: 2 })).rejects.toThrow(
        "mismatched runnable script"
      );
    } finally {
      await mismatchBridge.dispose();
    }

    const invalidatedTransport = fakeTransport(frameContract());
    const invalidatedBridge = createFileBridge(invalidatedTransport);
    const pending = deferred<RKernelRunnableScriptResult>();
    try {
      await invalidatedBridge.request(fileOpenRequest());
      await applyRenameStep(invalidatedBridge, invalidatedTransport, frameContract());
      invalidatedTransport.generateRunnableScript.mockReturnValueOnce(pending.promise);
      const generation = invalidatedBridge.request({
        kind: "generateRunnableScript",
        sessionId,
        revision: 2
      });
      await vi.waitFor(() => expect(invalidatedTransport.generateRunnableScript).toHaveBeenCalledOnce());
      invalidatedTransport.invalidate();
      pending.resolve({ sessionId, revision: 2, code: "clean_data <- function(df) df" });
      await expect(generation).resolves.toMatchObject({ kind: "error", code: "r_kernel_changed" });
    } finally {
      await invalidatedBridge.dispose();
    }
  });

  it("surfaces native R diagnostics as error responses", async () => {
    const transport = fakeTransport(frameContract());
    const bridge = createFileBridge(transport);
    try {
      await bridge.request(fileOpenRequest());
      await applyRenameStep(bridge, transport, frameContract());
      transport.generateRunnableScript.mockRejectedValueOnce(
        new RKernelDiagnosticError({
          transportVersion: R_KERNEL_TRANSPORT_VERSION,
          requestId: "request-1",
          kind: "error",
          code: "missing_package",
          message: "Missing package required for portable output.",
          recoverable: false
        })
      );
      await expect(bridge.request({ kind: "generateRunnableScript", sessionId, revision: 2 })).resolves.toMatchObject({
        kind: "error",
        code: "missing_package",
        message: "Missing package required for portable output.",
        recoverable: false
      });
    } finally {
      await bridge.dispose();
    }
  });
});
