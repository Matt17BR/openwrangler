import type { Kernel } from "@vscode/jupyter-extension";
import * as vscode from "vscode";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DetachedBridgeRequestError } from "../extension/dataBridge";
import { R_KERNEL_EXPORT_CHUNK_BYTES } from "../extension/r/rRuntimeProtocol";
import { type LegacyRKernelRequest as RKernelRequest } from "./rKernelProtocolTestCompat";
import { rCsvExportOptions, rExportOptions } from "./rExportTestOptions";
import {
  applyRequestId,
  cancellationSource,
  cleanupAttempts,
  closeRequestId,
  controlledRKernel,
  createTransport,
  deferred,
  discardRequestId,
  emptyOutput,
  emptyView,
  exportChunkRequestId,
  exportCloseRequestId,
  exportId,
  exportRequestId,
  exportSecondChunkRequestId,
  inspectOutputRequestId,
  inspectRequestId,
  inspectSecondPageRequestId,
  inspectionWirePage,
  invalidateCurrentKernel,
  mappedSessions,
  minimalColumnValue,
  minimalDatasetStats,
  minimalFramePage,
  minimalRenameDiff,
  minimalSummary,
  mockKernel,
  notebookDocument,
  openRequestId,
  pageRequestId,
  pageWindow,
  previewRequestId,
  renameStep,
  response,
  selectionBinding,
  sessionId,
  setOpenNotebookDocuments,
  sortRule,
  statsRequestId,
  summaryRequestId,
  undoRequestId,
  valuesRequestId
} from "./rKernelTransportTestSupport";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setOpenNotebookDocuments();
});

describe("exact IRkernel session transport", () => {
  it("never retargets a verified picker selection to a replacement kernel", async () => {
    const original = controlledRKernel(async (request) =>
      response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() })
    );
    const replacement = controlledRKernel(async (request) =>
      response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() })
    );
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const jupyter = mockKernel(original.kernel, async () => replacement.kernel);
    const binding = selectionBinding(document, jupyter, original.kernel);
    const transport = createTransport(document, [sessionId, openRequestId], binding);

    await expect(transport.open("frame", pageWindow())).rejects.toThrow("verified R notebook kernel changed");
    await expect(transport.dispose()).resolves.toBeUndefined();

    expect(original.bootstrapExecutions()).toBe(0);
    expect(original.dispatchExecutions()).toBe(0);
    expect(replacement.bootstrapExecutions()).toBe(0);
    expect(replacement.dispatchExecutions()).toBe(0);
    expect(binding.dispose).toHaveBeenCalledOnce();
  });

  it("rejects a verified kernel that restarted after bridge construction but before open", async () => {
    const controller = controlledRKernel(async (request) =>
      response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() })
    );
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const jupyter = mockKernel(controller.kernel);
    let invalidated = false;
    const binding = selectionBinding(document, jupyter, controller.kernel, "r.data.frame", () => invalidated);
    const transport = createTransport(document, [sessionId, openRequestId], binding);

    invalidated = true;

    await expect(transport.open("frame", pageWindow())).rejects.toThrow("verified R notebook kernel changed");
    expect(controller.bootstrapExecutions()).toBe(0);
    expect(controller.dispatchExecutions()).toBe(0);
    await expect(transport.dispose()).resolves.toBeUndefined();
  });

  it("rejects a frame whose flavor no longer matches the verified picker selection", async () => {
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "closeSession") {
        return response(request, { kind: "closed", sessionId: request.payload.sessionId });
      }
      return response(request, {
        kind: "page",
        sessionId: request.payload.sessionId,
        page: minimalFramePage()
      });
    });
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const jupyter = mockKernel(controller.kernel);
    const binding = selectionBinding(document, jupyter, controller.kernel, "r.tibble");
    const transport = createTransport(document, [sessionId, openRequestId, closeRequestId], binding);

    await expect(transport.open("frame", pageWindow())).rejects.toThrow("dataframe changed");
    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);
    expect(mappedSessions(transport)).toEqual(new Map());
    await expect(transport.dispose()).resolves.toBeUndefined();
  });

  it("opens, pages, profiles, retrieves values, and closes one immutable R session on its exact kernel", async () => {
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "openSession") {
        expect(request.payload.library).toBe("collapse");
        return response(request, { kind: "page", sessionId, library: "collapse", page: minimalFramePage() });
      }
      if (request.kind === "closeSession") {
        return response(request, { kind: "closed", sessionId: request.payload.sessionId });
      }
      if (request.kind === "getSummary") {
        return response(request, {
          kind: "summary",
          sessionId: request.payload.sessionId,
          summaries: [minimalSummary()]
        });
      }
      if (request.kind === "getDatasetStats") {
        return response(request, {
          kind: "datasetStats",
          sessionId: request.payload.sessionId,
          totalRows: 1,
          stats: minimalDatasetStats()
        });
      }
      if (request.kind === "getColumnValues") {
        return response(request, {
          kind: "columnValues",
          sessionId: request.payload.sessionId,
          column: "value",
          values: [minimalColumnValue()],
          hasMore: false
        });
      }
      return response(request, {
        kind: "page",
        sessionId: request.payload.sessionId,
        page: minimalFramePage()
      });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [
      sessionId,
      openRequestId,
      pageRequestId,
      summaryRequestId,
      statsRequestId,
      valuesRequestId,
      closeRequestId
    ]);

    await expect(transport.open("frame", pageWindow(), { library: "collapse" })).resolves.toMatchObject({
      library: "collapse",
      sessionId,
      exportFormats: ["csv"],
      page: { dataframeFlavor: "r.data.frame" }
    });
    await expect(transport.getPage(sessionId, pageWindow([sortRule()]))).resolves.toMatchObject({
      page: { rows: [{ id: "r:r:0" }] }
    });
    await expect(transport.getSummary(sessionId, [{ id: "r:c:0", name: "value" }], emptyView())).resolves.toMatchObject(
      [{ columnId: "r:c:0", totalCount: 1 }]
    );
    await expect(transport.getDatasetStats(sessionId, emptyView())).resolves.toEqual({
      totalRows: 1,
      stats: minimalDatasetStats()
    });
    await expect(
      transport.getColumnValues(sessionId, { id: "r:c:0", name: "value" }, emptyView(), "1", 25)
    ).resolves.toMatchObject({ column: "value", values: [{ value: "1", count: 1 }], hasMore: false });
    await expect(transport.close(sessionId)).resolves.toBeUndefined();
    await expect(transport.dispose()).resolves.toBeUndefined();

    expect(controller.bootstrapExecutions()).toBe(1);
    expect(controller.teardownExecutions()).toBe(1);
    expect(requests.map((request) => request.kind)).toEqual([
      "openSession",
      "getPage",
      "getSummary",
      "getDatasetStats",
      "getColumnValues",
      "closeSession"
    ]);
    expect(requests[1]).toMatchObject({
      payload: { page: { view: { sorts: [{ column: { id: "r:c:0", name: "value" } }] } } }
    });
  });

  it.each(["csv", "parquet"] as const)(
    "streams a bounded %s export from the exact IRkernel and closes its private artifact",
    async (format) => {
      const requests: RKernelRequest[] = [];
      const controller = controlledRKernel(async (request) => {
        requests.push(request);
        if (request.kind === "exportData") {
          return response(request, {
            kind: "dataExported",
            sessionId,
            revision: request.payload.revision,
            exportId: request.payload.exportId,
            format,
            rows: 1,
            columns: 1,
            bytes: R_KERNEL_EXPORT_CHUNK_BYTES + 3
          });
        }
        if (request.kind === "readDataExport") {
          const data =
            request.payload.offset === 0 ? Buffer.alloc(R_KERNEL_EXPORT_CHUNK_BYTES, 0x61) : Buffer.from("end", "utf8");
          return response(request, {
            kind: "dataExportChunk",
            sessionId,
            revision: request.payload.revision,
            exportId: request.payload.exportId,
            offset: request.payload.offset,
            bytes: data.byteLength,
            data: data.toString("base64")
          });
        }
        if (request.kind === "closeDataExport") {
          return response(request, {
            kind: "dataExportClosed",
            sessionId,
            revision: request.payload.revision,
            exportId: request.payload.exportId
          });
        }
        if (request.kind === "closeSession") {
          return response(request, { kind: "closed", sessionId: request.payload.sessionId });
        }
        return response(request, {
          library: "base" as const,
          kind: "page",
          sessionId: request.payload.sessionId,
          exportFormats: ["csv", "parquet"],
          page: minimalFramePage()
        });
      });
      mockKernel(controller.kernel);
      const document = notebookDocument();
      setOpenNotebookDocuments(document);
      const transport = createTransport(document, [
        sessionId,
        openRequestId,
        exportId,
        exportRequestId,
        exportChunkRequestId,
        exportSecondChunkRequestId,
        exportCloseRequestId,
        closeRequestId
      ]);
      const chunks: Uint8Array[] = [];

      await transport.open("frame", pageWindow());
      await expect(
        transport.exportData(sessionId, 0, rExportOptions(format), async (chunk) => {
          chunks.push(chunk);
        })
      ).resolves.toEqual({ sessionId, revision: 0, format, rows: 1, columns: 1 });
      await transport.close(sessionId);
      await transport.dispose();

      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toHaveLength(R_KERNEL_EXPORT_CHUNK_BYTES);
      expect(Buffer.from(chunks[1]!).toString("utf8")).toBe("end");
      expect(requests.map(({ kind }) => kind)).toEqual([
        "openSession",
        "exportData",
        "readDataExport",
        "readDataExport",
        "closeDataExport",
        "closeSession"
      ]);
      expect(requests[2]).toMatchObject({ payload: { offset: 0, limit: R_KERNEL_EXPORT_CHUNK_BYTES } });
      expect(requests[3]).toMatchObject({ payload: { offset: R_KERNEL_EXPORT_CHUNK_BYTES, limit: 3 } });
    }
  );

  it("closes a private IRkernel export after a timed-out begin request settles", async () => {
    vi.useFakeTimers();
    const beginStarted = deferred<void>();
    const releaseBegin = deferred<void>();
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "exportData") {
        beginStarted.resolve();
        await releaseBegin.promise;
        return response(request, {
          kind: "dataExported",
          sessionId,
          revision: request.payload.revision,
          exportId: request.payload.exportId,
          format: "csv",
          rows: 0,
          columns: 1,
          bytes: 0
        });
      }
      if (request.kind === "closeDataExport") {
        return response(request, {
          kind: "dataExportClosed",
          sessionId,
          revision: request.payload.revision,
          exportId: request.payload.exportId
        });
      }
      if (request.kind === "closeSession") {
        return response(request, { kind: "closed", sessionId: request.payload.sessionId });
      }
      return response(request, {
        kind: "page",
        sessionId: request.payload.sessionId,
        page: minimalFramePage()
      });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [
      sessionId,
      openRequestId,
      exportId,
      exportRequestId,
      exportCloseRequestId,
      closeRequestId
    ]);

    await transport.open("frame", pageWindow());
    const exporting = transport
      .exportData(sessionId, 0, rCsvExportOptions, async () => undefined, { timeoutMs: 30 })
      .catch((error: unknown) => error);
    await beginStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    const detached = await exporting;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
    expect(detached).toMatchObject({ reason: "timeout", dispatched: true });

    releaseBegin.resolve();
    vi.useRealTimers();
    await (detached as DetachedBridgeRequestError).settlement;
    expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "exportData", "closeDataExport"]);
    await transport.close(sessionId);
    await transport.dispose();
  });

  it("cleans a detached export on its captured kernel after the public mapping is invalidated", async () => {
    vi.useFakeTimers();
    const beginStarted = deferred<void>();
    const releaseBegin = deferred<void>();
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "exportData") {
        beginStarted.resolve();
        await releaseBegin.promise;
        invalidateCurrentKernel(transport);
        return response(request, {
          kind: "dataExported",
          sessionId,
          revision: request.payload.revision,
          exportId: request.payload.exportId,
          format: "csv",
          rows: 0,
          columns: 1,
          bytes: 0
        });
      }
      if (request.kind === "closeDataExport") {
        return response(request, {
          kind: "dataExportClosed",
          sessionId,
          revision: request.payload.revision,
          exportId: request.payload.exportId
        });
      }
      return response(request, {
        kind: "page",
        sessionId: request.payload.sessionId,
        page: minimalFramePage()
      });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [
      sessionId,
      openRequestId,
      exportId,
      exportRequestId,
      exportCloseRequestId
    ]);

    await transport.open("frame", pageWindow());
    const exporting = transport
      .exportData(sessionId, 0, rCsvExportOptions, async () => undefined, { timeoutMs: 30 })
      .catch((error: unknown) => error);
    await beginStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    const detached = await exporting;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);

    releaseBegin.resolve();
    vi.useRealTimers();
    await (detached as DetachedBridgeRequestError).settlement;
    expect(mappedSessions(transport).size).toBe(0);
    expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "exportData", "closeDataExport"]);
    await transport.dispose();
  });

  it("terminally invalidates a session and reports an unrecovered detached export cleanup", async () => {
    vi.useFakeTimers();
    const beginStarted = deferred<void>();
    const releaseBegin = deferred<void>();
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "exportData") {
        beginStarted.resolve();
        await releaseBegin.promise;
        return response(request, {
          kind: "dataExported",
          sessionId,
          revision: request.payload.revision,
          exportId: request.payload.exportId,
          format: "csv",
          rows: 0,
          columns: 1,
          bytes: 0
        });
      }
      if (request.kind === "closeDataExport" || request.kind === "closeSession") {
        return response(request, {
          kind: "error",
          code: "runtime_error",
          message: "injected cleanup failure",
          recoverable: false
        });
      }
      return response(request, {
        kind: "page",
        sessionId: request.payload.sessionId,
        page: minimalFramePage()
      });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [
      sessionId,
      openRequestId,
      exportId,
      exportRequestId,
      exportCloseRequestId,
      closeRequestId
    ]);
    const invalidated = vi.fn();
    transport.onDidInvalidateKernel(invalidated);

    await transport.open("frame", pageWindow());
    const exporting = transport
      .exportData(sessionId, 0, rCsvExportOptions, async () => undefined, { timeoutMs: 30 })
      .catch((error: unknown) => error);
    await beginStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    const detached = await exporting;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);

    releaseBegin.resolve();
    vi.useRealTimers();
    await (detached as DetachedBridgeRequestError).settlement;
    expect(invalidated).toHaveBeenCalledOnce();
    expect(mappedSessions(transport).size).toBe(0);
    expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "exportData", "closeDataExport", "closeSession"]);
    await expect(transport.dispose()).rejects.toThrow("could not close a private R notebook export");
  });

  it("rejects a replacement document with the same URI before dispatch", async () => {
    const controller = controlledRKernel(async (request) =>
      response(request, { kind: "page", sessionId, page: minimalFramePage() })
    );
    let lookup = 0;
    const original = notebookDocument();
    const replacement = notebookDocument();
    setOpenNotebookDocuments(original);
    mockKernel(controller.kernel, async () => {
      lookup += 1;
      if (lookup === 2) setOpenNotebookDocuments(replacement);
      return controller.kernel;
    });
    const transport = createTransport(original, [sessionId, openRequestId]);

    await expect(transport.open("frame", pageWindow())).rejects.toThrow("no longer the sole open document");
    expect(controller.dispatchExecutions()).toBe(0);
  });

  it("keeps native R rename mutations on the exact mapped kernel", async () => {
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "previewStep") {
        return response(request, {
          kind: "stepPreview",
          sessionId,
          revision: 1,
          page: minimalFramePage(),
          diff: minimalRenameDiff(),
          code: "open_wrangler_result <- frame\n"
        });
      }
      if (request.kind === "applyDraft" || request.kind === "discardDraft" || request.kind === "undoStep") {
        const action = request.kind === "applyDraft" ? "apply" : request.kind === "discardDraft" ? "discard" : "undo";
        return response(request, {
          kind: "planUpdated",
          sessionId,
          action,
          revision: request.payload.revision + 1,
          page: minimalFramePage(),
          code: "open_wrangler_result <- frame\n"
        });
      }
      if (request.kind === "inspectStepInfo") {
        return response(request, {
          kind: "stepInspectionInfo",
          sessionId,
          revision: request.payload.revision,
          stepId: request.payload.stepId,
          stepIndex: 0,
          code: "open_wrangler_result <- frame\n"
        });
      }
      if (request.kind === "inspectStepPage") {
        const frame = minimalFramePage();
        return response(request, {
          kind: "stepInspectionPage",
          sessionId,
          revision: request.payload.revision,
          stepId: request.payload.stepId,
          stepIndex: 0,
          side: request.payload.side,
          page: inspectionWirePage(frame)
        });
      }
      if (request.kind === "closeSession") {
        return response(request, { kind: "closed", sessionId });
      }
      return response(request, { kind: "page", sessionId, page: minimalFramePage() });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [
      sessionId,
      openRequestId,
      previewRequestId,
      applyRequestId,
      discardRequestId,
      undoRequestId,
      inspectRequestId,
      inspectOutputRequestId,
      inspectSecondPageRequestId,
      closeRequestId
    ]);

    await transport.open("frame", pageWindow());
    await expect(
      transport.previewStep(sessionId, 0, renameStep(), pageWindow(), minimalFramePage().schema)
    ).resolves.toMatchObject({
      sessionId,
      revision: 1,
      diff: { changedCells: 0 }
    });
    await expect(transport.applyDraft(sessionId, 1, pageWindow())).resolves.toMatchObject({
      action: "apply",
      revision: 2
    });
    await expect(transport.discardDraft(sessionId, 2, pageWindow())).resolves.toMatchObject({
      action: "discard",
      revision: 3
    });
    await expect(transport.undoStep(sessionId, 3, pageWindow())).resolves.toMatchObject({
      action: "undo",
      revision: 4
    });
    await expect(
      transport.inspectStep(
        sessionId,
        4,
        "rename-step",
        pageWindow(),
        minimalFramePage().schema,
        minimalFramePage().schema
      )
    ).resolves.toMatchObject({
      stepId: "rename-step",
      stepIndex: 0,
      revision: 4
    });
    await transport.close(sessionId);
    await transport.dispose();

    expect(requests.map((request) => request.kind)).toEqual([
      "openSession",
      "previewStep",
      "applyDraft",
      "discardDraft",
      "undoStep",
      "inspectStepInfo",
      "inspectStepPage",
      "inspectStepPage",
      "closeSession"
    ]);
  });

  it.each(["previewStep", "redoStep"] as const)(
    "returns a correlated %s without a post-response kernel lookup",
    async (kind) => {
      let kernelLookups = 0;
      const controller = controlledRKernel(async (request) => {
        if (request.kind === "previewStep" || request.kind === "redoStep") {
          if (request.kind === "redoStep") expect(request.payload.expectedStepId).toBe(renameStep().id);
          return response(request, {
            ...(request.kind === "redoStep" ? { kind: "planUpdated", action: "redo" } : { kind: "stepPreview" }),
            sessionId,
            revision: 1,
            page: minimalFramePage(),
            diff: minimalRenameDiff(),
            code: "open_wrangler_result <- frame\n"
          });
        }
        if (request.kind === "closeSession") {
          return response(request, { kind: "closed", sessionId });
        }
        return response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() });
      });
      mockKernel(controller.kernel, async () => {
        kernelLookups += 1;
        if (kernelLookups > 6) throw new Error("unexpected post-response kernel lookup");
        return controller.kernel;
      });
      const document = notebookDocument();
      setOpenNotebookDocuments(document);
      const transport = createTransport(document, [sessionId, openRequestId, previewRequestId, closeRequestId]);

      await transport.open("frame", pageWindow());
      await expect(
        transport[kind](sessionId, 0, renameStep(), pageWindow(), minimalFramePage().schema)
      ).resolves.toMatchObject({
        sessionId,
        revision: 1
      });
      expect(kernelLookups).toBe(6);
      await transport.close(sessionId);
      await transport.dispose();
    }
  );

  it("invalidates mapped sessions when the exact IRkernel restarts", async () => {
    const controller = controlledRKernel(async (request) =>
      response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() })
    );
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, pageRequestId]);
    const invalidated = vi.fn();
    transport.onDidInvalidateKernel(invalidated);

    await transport.open("frame", pageWindow());
    controller.setStatus("restarting");

    expect(invalidated).toHaveBeenCalledOnce();
    await expect(transport.getPage(sessionId, pageWindow())).rejects.toThrow("no live R kernel session");
    await expect(transport.dispose()).resolves.toBeUndefined();
    expect(controller.teardownExecutions()).toBe(0);
  });

  it.each(["session", "library"] as const)(
    "closes only the host-created candidate when an open response has the wrong %s",
    async (mismatch) => {
      const wrongSessionId = "55555555-5555-4555-8555-555555555555";
      const requests: RKernelRequest[] = [];
      const controller = controlledRKernel(async (request) => {
        requests.push(request);
        if (request.kind === "openSession") {
          return response(request, {
            kind: "page",
            sessionId: mismatch === "session" ? wrongSessionId : sessionId,
            library: mismatch === "library" ? "dplyr" : "base",
            page: minimalFramePage()
          });
        }
        return response(request, { kind: "closed", sessionId: request.payload.sessionId });
      });
      mockKernel(controller.kernel);
      const document = notebookDocument();
      setOpenNotebookDocuments(document);
      const transport = createTransport(document, [sessionId, openRequestId, closeRequestId]);

      await expect(transport.open("frame", pageWindow())).rejects.toThrow(
        mismatch === "session" ? "mismatched session identity" : "did not confirm"
      );
      expect(
        requests.map((request) =>
          request.kind === "openSession" ? `open:${request.payload.sessionId}` : `close:${request.payload.sessionId}`
        )
      ).toEqual([`open:${sessionId}`, `close:${sessionId}`]);
      const attempts = (
        transport as unknown as {
          cleanupAttempts: WeakMap<Kernel, ReadonlyMap<string, Promise<boolean>>>;
        }
      ).cleanupAttempts.get(controller.kernel);
      expect(attempts?.size ?? 0).toBe(0);
    }
  );

  it("retires a normal close that succeeds after the host deadline", async () => {
    vi.useFakeTimers();
    const closeStarted = deferred<void>();
    const releaseClose = deferred<void>();
    let closeRequests = 0;
    const controller = controlledRKernel(async (request) => {
      if (request.kind === "closeSession") {
        closeRequests += 1;
        closeStarted.resolve();
        await releaseClose.promise;
        return response(request, { kind: "closed", sessionId: request.payload.sessionId });
      }
      return response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, closeRequestId]);

    await transport.open("frame", pageWindow());
    const closing = transport.close(sessionId, { timeoutMs: 30 }).catch((error: unknown) => error);
    await closeStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    const detached = await closing;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
    expect(detached).toMatchObject({ reason: "timeout", dispatched: true });
    expect(mappedSessions(transport).has(sessionId)).toBe(true);

    const repeatedClose = transport.close(sessionId, { timeoutMs: 1_000 });
    await Promise.resolve();
    expect(closeRequests).toBe(1);
    releaseClose.resolve();
    vi.useRealTimers();
    await (detached as DetachedBridgeRequestError).settlement;
    await expect(repeatedClose).resolves.toBeUndefined();
    await vi.waitFor(() => expect(mappedSessions(transport).has(sessionId)).toBe(false));
    expect(closeRequests).toBe(1);
  });

  it("keeps failed-open cleanup deduplicated until a late exact close settles", async () => {
    vi.useFakeTimers();
    const wrongSessionId = "55555555-5555-4555-8555-555555555555";
    const closeStarted = deferred<void>();
    const releaseClose = deferred<void>();
    const controller = controlledRKernel(async (request) => {
      if (request.kind === "openSession") {
        return response(request, { kind: "page", sessionId: wrongSessionId, page: minimalFramePage() });
      }
      closeStarted.resolve();
      await releaseClose.promise;
      return response(request, { kind: "closed", sessionId: request.payload.sessionId });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, closeRequestId]);

    const opening = transport.open("frame", pageWindow());
    const openRejection = expect(opening).rejects.toThrow("mismatched session identity");
    await closeStarted.promise;
    await vi.advanceTimersByTimeAsync(5_000);
    await openRejection;
    expect(cleanupAttempts(transport, controller.kernel)?.size).toBe(1);
    expect(mappedSessions(transport).has(sessionId)).toBe(true);

    releaseClose.resolve();
    vi.useRealTimers();
    await vi.waitFor(() => expect(mappedSessions(transport).has(sessionId)).toBe(false));
    expect(cleanupAttempts(transport, controller.kernel)?.size ?? 0).toBe(0);
  });

  it("bounds retired session identity bookkeeping", () => {
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, []);
    const internals = transport as unknown as {
      rememberRetiredSessionId(sessionId: string): void;
      retiredSessionIds: ReadonlySet<string>;
    };

    for (let index = 0; index < 1_025; index += 1) {
      internals.rememberRetiredSessionId(`00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`);
    }

    expect(internals.retiredSessionIds.size).toBe(1_024);
    expect(internals.retiredSessionIds.has("00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(internals.retiredSessionIds.has("00000000-0000-4000-8000-000000000001")).toBe(true);
  });

  it("bounds pending failed-open cleanup bookkeeping", () => {
    const controller = controlledRKernel(async () => {
      throw new Error("should not dispatch");
    });
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, []);
    const internals = transport as unknown as {
      rememberCleanupAttempt(kernel: Kernel, sessionId: string, attempt: Promise<boolean>): void;
      cleanupAttempts: WeakMap<Kernel, ReadonlyMap<string, Promise<boolean>>>;
    };

    for (let index = 0; index < 65; index += 1) {
      internals.rememberCleanupAttempt(
        controller.kernel,
        `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
        new Promise<boolean>(() => undefined)
      );
    }

    const attempts = internals.cleanupAttempts.get(controller.kernel);
    expect(attempts?.size).toBe(64);
    expect(attempts?.has("00000000-0000-4000-8000-000000000000")).toBe(false);
    expect(attempts?.has("00000000-0000-4000-8000-000000000001")).toBe(true);
  });

  it("detaches host cancellation without interrupting IRkernel and cleans the candidate after settlement", async () => {
    const pending = deferred<unknown>();
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "openSession") return pending.promise;
      return response(request, { kind: "closed", sessionId: request.payload.sessionId });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const ids = [sessionId, openRequestId, closeRequestId];
    const transport = createTransport(document, ids);
    const cancellation = cancellationSource();
    const opening = transport
      .open("frame", pageWindow(), { cancellation: cancellation.token })
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    cancellation.cancel();
    const detached = await opening;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
    expect(detached).toMatchObject({ reason: "cancellation", dispatched: true });
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);

    const disposal = transport.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(requests.map((request) => request.kind)).toEqual(["openSession"]);
    pending.resolve(response(requests[0]!, { kind: "page", sessionId, page: minimalFramePage() }));
    await (detached as DetachedBridgeRequestError).settlement;
    await expect(disposal).resolves.toBeUndefined();
    await vi.waitFor(() => expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]));
    expect(requests.filter((request) => request.kind === "closeSession")).toHaveLength(1);
  });

  it("does not duplicate a detached-open cleanup when its bounded close remains pending", async () => {
    vi.useFakeTimers();
    const openStarted = deferred<void>();
    const releaseOpen = deferred<void>();
    const closeStarted = deferred<void>();
    const releaseClose = deferred<void>();
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "openSession") {
        openStarted.resolve();
        await releaseOpen.promise;
        return response(request, { kind: "page", sessionId, page: minimalFramePage() });
      }
      closeStarted.resolve();
      await releaseClose.promise;
      return response(request, { kind: "closed", sessionId: request.payload.sessionId });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, closeRequestId]);

    const opening = transport.open("frame", pageWindow(), { timeoutMs: 30 }).catch((error: unknown) => error);
    await openStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    const detached = await opening;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);

    const disposal = transport.dispose().catch((error: unknown) => error);
    releaseOpen.resolve();
    await closeStarted.promise;
    expect(requests.map((request) => request.kind)).toEqual(["openSession", "closeSession"]);

    await vi.advanceTimersByTimeAsync(5_000);
    await (detached as DetachedBridgeRequestError).settlement;
    const disposalError = await disposal;
    expect(disposalError).toBeInstanceOf(AggregateError);
    expect(disposalError).toHaveProperty("message", "Open Wrangler could not close every R kernel session.");
    expect(requests.filter((request) => request.kind === "closeSession")).toHaveLength(1);

    releaseClose.resolve();
    vi.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("parks the next page request behind a cancelled page execution", async () => {
    const pendingPage = deferred<unknown>();
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "getPage" && request.requestId === pageRequestId) return pendingPage.promise;
      return response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, pageRequestId, closeRequestId]);
    await transport.open("frame", pageWindow());

    const cancellation = cancellationSource();
    const firstPage = transport.getPage(sessionId, pageWindow(), { cancellation: cancellation.token }).then(
      (result) => result,
      (error: unknown) => error
    );
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    cancellation.cancel();
    const detached = await firstPage;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
    expect(detached).toMatchObject({ reason: "cancellation", dispatched: true });

    const nextPage = transport.getPage(sessionId, pageWindow());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(requests).toHaveLength(2);

    pendingPage.resolve(response(requests[1]!, { kind: "page", sessionId, page: minimalFramePage() }));
    await (detached as DetachedBridgeRequestError).settlement;
    await expect(nextPage).resolves.toMatchObject({ page: { rows: [{ id: "r:r:0" }] } });
    expect(requests.map((request) => request.requestId)).toEqual([openRequestId, pageRequestId, closeRequestId]);
    expect(controller.executionTokens().every((token) => !token.isCancellationRequested)).toBe(true);
  });

  it("revokes queued Custom Code and opens after settlement while still allowing exact close cleanup", async () => {
    const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, "isTrusted");
    let trusted = true;
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, get: () => trusted });
    const pendingPage = deferred<unknown>();
    const requests: RKernelRequest[] = [];
    let kernelLookups = 0;
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "getPage") return pendingPage.promise;
      if (request.kind === "previewStep") {
        return response(request, {
          kind: "stepPreview",
          sessionId,
          revision: request.payload.revision + 1,
          page: minimalFramePage(),
          diff: {
            addedRows: 1,
            removedRows: 1,
            addedColumns: [],
            removedColumns: [],
            changedCells: 0,
            cells: [],
            truncated: false
          },
          code: "open_wrangler_result <- frame\n",
          effectiveView: emptyView()
        });
      }
      if (request.kind === "closeSession") {
        return response(request, { kind: "closed", sessionId: request.payload.sessionId });
      }
      return response(request, {
        kind: "page",
        sessionId: request.payload.sessionId,
        page: minimalFramePage()
      });
    });
    mockKernel(controller.kernel, async () => {
      kernelLookups += 1;
      return controller.kernel;
    });
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [
      sessionId,
      openRequestId,
      pageRequestId,
      previewRequestId,
      applyRequestId,
      closeRequestId
    ]);

    try {
      await transport.open("frame", pageWindow());
      const cancellation = cancellationSource();
      const page = transport
        .getPage(sessionId, pageWindow(), { cancellation: cancellation.token })
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "getPage"]));
      cancellation.cancel();
      const detached = await page;
      expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
      expect(detached).toMatchObject({ reason: "cancellation", dispatched: true });

      const lookupsBeforePreview = kernelLookups;
      const customStep = {
        id: "queued-custom",
        kind: "customCode",
        params: { code: "result <- df\n" }
      } as const;
      const preview = transport.previewStep(sessionId, 0, customStep, pageWindow(), minimalFramePage().schema);
      const queuedSessionId = "55555555-5555-4555-8555-555555555555";
      const queuedOpen = transport.open("frame", pageWindow(), { requestedSessionId: queuedSessionId });
      await vi.waitFor(() => expect(kernelLookups).toBeGreaterThanOrEqual(lookupsBeforePreview + 3));
      await Promise.resolve();
      trusted = false;
      const previewRejection = expect(preview).rejects.toThrow("Trust this workspace");
      const openRejection = expect(queuedOpen).rejects.toThrow("Trust this workspace");

      pendingPage.resolve(response(requests[1]!, { kind: "page", sessionId, page: minimalFramePage() }));
      await (detached as DetachedBridgeRequestError).settlement;
      await previewRejection;
      await openRejection;
      expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "getPage"]);
      expect(mappedSessions(transport).has(queuedSessionId)).toBe(false);

      await expect(transport.close(sessionId)).resolves.toBeUndefined();
      expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "getPage", "closeSession"]);
      await expect(transport.dispose()).resolves.toBeUndefined();
    } finally {
      trusted = true;
      await transport.dispose().catch(() => undefined);
      if (trustDescriptor) Object.defineProperty(vscode.workspace, "isTrusted", trustDescriptor);
      else Reflect.deleteProperty(vscode.workspace, "isTrusted");
    }
  });

  it("parks the next page request behind a timed-out page execution", async () => {
    vi.useFakeTimers();
    const pageStarted = deferred<void>();
    const pendingPage = deferred<unknown>();
    const requests: RKernelRequest[] = [];
    const controller = controlledRKernel(async (request) => {
      requests.push(request);
      if (request.kind === "getPage" && request.requestId === pageRequestId) {
        pageStarted.resolve();
        return pendingPage.promise;
      }
      return response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, pageRequestId, closeRequestId]);
    await transport.open("frame", pageWindow());

    const firstPage = transport.getPage(sessionId, pageWindow(), { timeoutMs: 30 }).then(
      (result) => result,
      (error: unknown) => error
    );
    await pageStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    const detached = await firstPage;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
    expect(detached).toMatchObject({ reason: "timeout", dispatched: true });

    const nextPage = transport.getPage(sessionId, pageWindow(), { timeoutMs: 1_000 });
    await Promise.resolve();
    expect(requests).toHaveLength(2);

    pendingPage.resolve(response(requests[1]!, { kind: "page", sessionId, page: minimalFramePage() }));
    await (detached as DetachedBridgeRequestError).settlement;
    await expect(nextPage).resolves.toMatchObject({ page: { rows: [{ id: "r:r:0" }] } });
    expect(requests.map((request) => request.requestId)).toEqual([openRequestId, pageRequestId, closeRequestId]);
  });

  it("rejects non-R kernels before bootstrap", async () => {
    const controller = controlledRKernel(async () => {
      throw new Error("should not dispatch");
    }, "python");
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);

    await expect(createTransport(document, [sessionId, openRequestId]).open("frame", pageWindow())).rejects.toThrow(
      "requires an R notebook kernel"
    );
    expect(controller.bootstrapExecutions()).toBe(0);
  });

  it.each([2_147_483_648, 1_000.5])(
    "rejects an invalid explicit host deadline %s before touching Jupyter",
    async (timeoutMs) => {
      const getExtension = vi.spyOn(vscode.extensions, "getExtension");
      const document = notebookDocument();
      setOpenNotebookDocuments(document);

      await expect(createTransport(document, [sessionId]).open("frame", pageWindow(), { timeoutMs })).rejects.toThrow(
        "outside the supported integer range"
      );
      expect(getExtension).not.toHaveBeenCalled();
    }
  );

  it("makes disposal single-flight and rejects an open that is still preparing", async () => {
    const secondLookupStarted = deferred<void>();
    const releaseSecondLookup = deferred<Kernel>();
    const controller = controlledRKernel(async (request) =>
      response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() })
    );
    let lookups = 0;
    mockKernel(controller.kernel, async () => {
      lookups += 1;
      if (lookups === 2) {
        secondLookupStarted.resolve();
        return releaseSecondLookup.promise;
      }
      return controller.kernel;
    });
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId]);

    const opening = transport.open("frame", pageWindow());
    await secondLookupStarted.promise;
    const firstDisposal = transport.dispose();
    const secondDisposal = transport.dispose();
    expect(firstDisposal).toBe(secondDisposal);
    releaseSecondLookup.resolve(controller.kernel);

    await expect(opening).rejects.toThrow("transport is disposed");
    await expect(firstDisposal).resolves.toBeUndefined();
    expect(controller.dispatchExecutions()).toBe(0);
    await expect(transport.open("frame", pageWindow())).rejects.toThrow("transport is disposed");
  });

  it("does not install a kernel observer after pre-dispatch timeout and disposal", async () => {
    vi.useFakeTimers();
    const lookupStarted = deferred<void>();
    const releaseLookup = deferred<Kernel>();
    const controller = controlledRKernel(async () => {
      throw new Error("should not dispatch");
    });
    mockKernel(controller.kernel, async () => {
      lookupStarted.resolve();
      return releaseLookup.promise;
    });
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId]);

    const opening = transport.open("frame", pageWindow(), { timeoutMs: 30 });
    const openRejection = expect(opening).rejects.toThrow("timed out after 30 ms");
    await lookupStarted.promise;
    await vi.advanceTimersByTimeAsync(30);
    await openRejection;
    let disposalSettled = false;
    const disposal = transport.dispose().finally(() => {
      disposalSettled = true;
    });
    await Promise.resolve();
    expect(disposalSettled).toBe(false);

    releaseLookup.resolve(controller.kernel);
    await expect(disposal).resolves.toBeUndefined();
    vi.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(controller.statusListenerCount()).toBe(0);
    expect(controller.bootstrapExecutions()).toBe(0);
  });

  it("waits for a timed-out bootstrap before disposal removes its late runtime bindings", async () => {
    vi.useFakeTimers();
    const bootstrapStarted = deferred<void>();
    const releaseBootstrap = deferred<void>();
    const controller = controlledRKernel(
      async (request) =>
        response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() }),
      "r",
      async function* () {
        bootstrapStarted.resolve();
        await releaseBootstrap.promise;
        yield* emptyOutput();
      }
    );
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId]);

    const opening = transport.open("frame", pageWindow(), { timeoutMs: 30 }).catch((error: unknown) => error);
    await bootstrapStarted.promise;
    await vi.advanceTimersByTimeAsync(30);

    const detached = await opening;
    expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
    expect(detached).toMatchObject({ reason: "timeout", dispatched: false });

    let disposalSettled = false;
    const disposal = transport.dispose().finally(() => {
      disposalSettled = true;
    });
    await Promise.resolve();
    expect(disposalSettled).toBe(false);
    expect(controller.bootstrapExecutions()).toBe(1);
    expect(controller.teardownExecutions()).toBe(0);
    expect(controller.dispatchExecutions()).toBe(0);

    releaseBootstrap.resolve();
    await (detached as DetachedBridgeRequestError).settlement;
    await expect(disposal).resolves.toBeUndefined();
    expect(controller.teardownExecutions()).toBe(1);
    expect(controller.statusListenerCount()).toBe(0);
  });

  it("finishes host disposal even when the kernel close reports an error", async () => {
    const controller = controlledRKernel(async (request) => {
      if (request.kind === "closeSession") {
        return response(request, {
          kind: "error",
          code: "runtime_error",
          message: "close failed",
          recoverable: false
        });
      }
      return response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() });
    });
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, closeRequestId]);

    await transport.open("frame", pageWindow());
    const disposal = transport.dispose();
    await expect(disposal).rejects.toThrow("could not close every R kernel session");

    expect(controller.statusListenerCount()).toBe(0);
    expect(controller.teardownExecutions()).toBe(1);
    expect(mappedSessions(transport).size).toBe(0);
    expect(transport.dispose()).toBe(disposal);
    await expect(transport.open("frame", pageWindow())).rejects.toThrow("transport is disposed");
  });

  it("preserves close and teardown failures from one terminal disposal", async () => {
    const controller = controlledRKernel(
      async (request) => {
        if (request.kind === "closeSession") {
          return response(request, {
            kind: "error",
            code: "runtime_error",
            message: "close failed",
            recoverable: false
          });
        }
        return response(request, { kind: "page", sessionId: request.payload.sessionId, page: minimalFramePage() });
      },
      "r",
      emptyOutput,
      async function* () {
        yield* emptyOutput();
        throw new Error("teardown failed");
      }
    );
    mockKernel(controller.kernel);
    const document = notebookDocument();
    setOpenNotebookDocuments(document);
    const transport = createTransport(document, [sessionId, openRequestId, closeRequestId]);

    await transport.open("frame", pageWindow());
    const disposal = transport.dispose();
    const error = await disposal.catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AggregateError);
    expect(error).toHaveProperty("message", "Open Wrangler could not finish R kernel cleanup.");
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as AggregateError).errors[0]).toHaveProperty(
      "message",
      "Open Wrangler could not close every R kernel session."
    );
    expect((error as AggregateError).errors[1]).toHaveProperty(
      "message",
      "Open Wrangler could not remove every private R kernel runtime binding."
    );
    expect(controller.teardownExecutions()).toBe(1);
    expect(transport.dispose()).toBe(disposal);
    await expect(transport.open("frame", pageWindow())).rejects.toThrow("transport is disposed");
  });
});
