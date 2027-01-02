import { constants as fsConstants } from "node:fs";
import { lstat, readFile, rename, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as vscode from "vscode";
import { describe, expect, it, vi } from "vitest";
import { DetachedBridgeRequestError } from "../extension/dataBridge";
import { KernelRequestCancelledError } from "../extension/notebooks/kernelLifecycle";
import { R_KERNEL_EXPORT_CHUNK_BYTES, R_KERNEL_MAX_REQUEST_BYTES } from "../extension/r/rRuntimeProtocol";
import { R_KERNEL_TRANSPORT_VERSION } from "./rKernelProtocolTestCompat";
import { RInteractiveSessionTransport } from "../extension/r/rInteractiveSessionTransport";
import { rStringExpression } from "../extension/r/rCode";
import { buildRInteractiveDispatchCode } from "../extension/r/rInteractiveRuntime";
import {
  createNodeRPrivateArtifactOperations,
  type RPrivateArtifactOperations
} from "../extension/r/rPrivateArtifactBoundary";
import { rCsvExportOptions, rExportOptions } from "./rExportTestOptions";
import type { RLibrary } from "../shared/protocol";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("interactive R session transport", () => {
  it.each(["confirmed", "mismatched"] as const)(
    "preserves the terminal source through a %s library-switch clone",
    async (confirmation) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-library-switch-unit-"));
      const sourceId = testId(200);
      const copyId = testId(201);
      const requests: KernelRequestRecord[] = [];
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        createId: sequenceIds(1, 2, 3, 4, 5, 6, 7, 8),
        runSelection: async (code) => {
          const { requestPath, responsePath } = mailboxPaths(code);
          const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
          requests.push(request);
          const response =
            request.kind === "openSession"
              ? openResponse(
                  request.requestId,
                  request.payload!.sessionId!,
                  true,
                  request.payload!.sessionId === copyId && confirmation === "mismatched"
                    ? "base"
                    : request.payload!.library!
                )
              : request.kind === "getPage"
                ? openResponse(request.requestId, request.payload!.sessionId!, false)
                : interactiveResponse(request);
          await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
        }
      });
      try {
        const options = {
          requestedSessionId: copyId,
          library: "data.table" as const,
          cloneFrom: { sessionId: sourceId, revision: 3 }
        };
        await expect(transport.open("orders", pageWindow(), options)).rejects.toThrow("no longer belongs");
        expect(requests).toEqual([]);
        await transport.open("orders", pageWindow(), { requestedSessionId: sourceId });
        if (confirmation === "confirmed") {
          await expect(transport.open("orders", pageWindow(), options)).resolves.toMatchObject({
            sessionId: copyId,
            library: "data.table"
          });
        } else {
          await expect(transport.open("orders", pageWindow(), options)).rejects.toThrow("did not confirm");
          expect(transport.isSessionMapped(copyId)).toBe(false);
          expect(
            requests.filter((request) => request.kind === "closeSession").map((request) => request.payload?.sessionId)
          ).toEqual([copyId]);
        }
        expect(
          requests.filter((request) => request.kind === "openSession").map((request) => request.payload)
        ).toMatchObject([
          { sessionId: sourceId, library: "base" },
          { sessionId: copyId, library: "data.table", cloneFromSessionId: sourceId, cloneFromRevision: 3 }
        ]);
        expect(transport.isSessionMapped(sourceId)).toBe(true);
        await transport.close(sourceId);
        expect(transport.isSessionMapped(sourceId)).toBe(false);
        if (confirmation === "confirmed") {
          expect(transport.isSessionMapped(copyId)).toBe(true);
          await expect(transport.getPage(copyId, pageWindow())).resolves.toMatchObject({ page: { totalRows: 1 } });
          await transport.close(copyId);
        }
      } finally {
        await transport.dispose();
        await rm(temporaryParent, { recursive: true, force: true });
      }
    }
  );

  it.each([
    "x".repeat(768),
    'é漢😀\\"\n\r\t\u2028\u2029'.repeat(100),
    "\u2028😀",
    "\u0001😀",
    "\u0001\u{10ffff}".repeat(129)
  ])("keeps complete bootstrap lines within canonical terminal input capacity", (component) => {
    const directory = resolve(tmpdir(), component);
    const requestId = testId(1);
    const code = buildRInteractiveDispatchCode({
      runtimeRoot: directory,
      ownerToken: "bounded-terminal-owner",
      bundleId: "1234567890abcdef",
      requestPath: resolve(directory, "requests", `${requestId}.json`),
      responsePath: resolve(directory, "responses", `${requestId}.json`),
      notificationPath: resolve(directory, "notifications.json"),
      notificationSentinelPath: resolve(directory, "sentinel.json"),
      notificationRequestId: testId(2),
      attachmentPath: resolve(directory, "attachment.json"),
      attachmentNonce: testId(3),
      expectedProcessId: 1,
      bootstrapDispatcher: true
    });
    expect(Math.max(...code.split("\n").map((line) => Buffer.byteLength(line, "utf8")))).toBeLessThan(1024);
  });

  it("keeps ordinary literals readable and distinguishes escaped backslashes from Unicode escapes", () => {
    for (const value of [
      "",
      "München 😀",
      "\u2028😀",
      "\u2029😀",
      "C:\\Users\\analyst",
      String.raw`\u2028`,
      String.raw`\\u0001`,
      'quote"\n\t'
    ]) {
      expect(rStringExpression(value)).toBe(JSON.stringify(value));
    }
    expect(rStringExpression("\u0001😀")).toBe("base::intToUtf8(base::c(1, 128512))");
    expect(rStringExpression("\\\u0001😀")).toBe("base::intToUtf8(base::c(92, 1, 128512))");
    for (const value of ["before\0after", "\ud800", "\udfff", "😀\ud800"]) {
      expect(() => rStringExpression(value)).toThrow(/valid Unicode without NUL/u);
    }
  });

  it.each(["csv", "parquet"] as const)(
    "streams one bounded %s export through the real interactive transport and closes its private artifact",
    async (format) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), `ow-r-live-${format}-export-unit-`));
      const sessionId = "22222222-2222-4222-8222-222222222222";
      const exportId = testId(4);
      const requestKinds: string[] = [];
      const requests: KernelRequestRecord[] = [];
      const chunks: Uint8Array[] = [];
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        createId: sequenceIds(1, 2, 3, 4, 5, 6, 7, 8, 9, 10),
        runSelection: async (code) => {
          const { requestPath, responsePath } = mailboxPaths(code);
          const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
          requestKinds.push(request.kind);
          requests.push(request);
          await writeFile(responsePath, exportTransportResponse(request, sessionId, exportId, format), {
            flag: "wx",
            mode: 0o600
          });
        }
      });
      try {
        await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
        await expect(
          transport.exportData(sessionId, 0, rExportOptions(format), async (chunk) => {
            chunks.push(Uint8Array.from(chunk));
          })
        ).resolves.toEqual({ sessionId, revision: 0, format, rows: 2, columns: 1 });
        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toHaveLength(R_KERNEL_EXPORT_CHUNK_BYTES);
        expect(Buffer.from(chunks[1]!).toString("utf8")).toBe("end");
        expect(requestKinds).toEqual([
          "openSession",
          "exportData",
          "readDataExport",
          "readDataExport",
          "closeDataExport"
        ]);
        expect(requests[2]?.payload).toMatchObject({ offset: 0, limit: R_KERNEL_EXPORT_CHUNK_BYTES });
        expect(requests[3]?.payload).toMatchObject({ offset: R_KERNEL_EXPORT_CHUNK_BYTES, limit: 3 });
      } finally {
        await transport.dispose();
        expect(await readdir(temporaryParent)).toEqual([]);
        await rm(temporaryParent, { recursive: true, force: true });
      }
    }
  );

  it("generates a runnable script and rejects a mismatched response", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-runnable-unit-"));
    const sessionId = "23232323-2323-4323-8323-232323232323";
    const requestKinds: string[] = [];
    let mismatched = false;
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      createId: sequenceIds(1, 2, 3, 4, 5, 6),
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
        requestKinds.push(request.kind);
        const response =
          request.kind === "openSession"
            ? openResponse(request.requestId, sessionId)
            : request.kind === "generateRunnableScript"
              ? kernelEnvelope(request.requestId, {
                  kind: "runnableScript",
                  sessionId,
                  revision: mismatched ? 1 : (request.payload?.revision ?? 0),
                  code: "clean_data <- function(df) df\n"
                })
              : interactiveResponse(request);
        await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
      }
    });
    try {
      await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
      await expect(transport.generateRunnableScript(sessionId, 0)).resolves.toEqual({
        sessionId,
        revision: 0,
        code: "clean_data <- function(df) df\n"
      });
      mismatched = true;
      await expect(transport.generateRunnableScript(sessionId, 0)).rejects.toThrow("mismatched runnable script");
      expect(requestKinds).toEqual(["openSession", "generateRunnableScript", "generateRunnableScript"]);
    } finally {
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("closes the exact private export when the host chunk writer fails", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-writer-export-unit-"));
    const sessionId = "44444444-4444-4444-8444-444444444444";
    const exportId = testId(4);
    const requestKinds: string[] = [];
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      createId: sequenceIds(1, 2, 3, 4, 5, 6, 7, 8, 9),
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
        requestKinds.push(request.kind);
        await writeFile(responsePath, exportTransportResponse(request, sessionId, exportId, "csv", true), {
          flag: "wx",
          mode: 0o600
        });
      }
    });
    try {
      await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
      await expect(
        transport.exportData(sessionId, 0, rCsvExportOptions, async () => {
          throw new Error("injected host writer failure");
        })
      ).rejects.toThrow("injected host writer failure");
      expect(requestKinds).toEqual(["openSession", "exportData", "readDataExport", "closeDataExport"]);
    } finally {
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("rejects a mismatched export chunk and still closes the exact private artifact", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-mismatched-export-unit-"));
    const sessionId = "45454545-4545-4545-8545-454545454545";
    const exportId = testId(4);
    const requestKinds: string[] = [];
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      createId: sequenceIds(1, 2, 3, 4, 5, 6, 7, 8),
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
        requestKinds.push(request.kind);
        let response = exportTransportResponse(request, sessionId, exportId, "csv", true);
        if (request.kind === "readDataExport") {
          const decoded = JSON.parse(response) as { response: Record<string, unknown> };
          decoded.response.offset = 1;
          response = JSON.stringify(decoded);
        }
        await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
      }
    });
    try {
      await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
      await expect(transport.exportData(sessionId, 0, rCsvExportOptions, async () => undefined)).rejects.toThrow(
        "mismatched data-export chunk"
      );
      expect(requestKinds).toEqual(["openSession", "exportData", "readDataExport", "closeDataExport"]);
    } finally {
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("keeps detached export settlement pending through exact artifact cleanup", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-detached-export-unit-"));
    const token = new vscode.CancellationTokenSource();
    const sessionId = "66666666-6666-4666-8666-666666666666";
    const exportId = testId(4);
    let releaseExport!: () => void;
    let beginStarted!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseExport = resolve;
    });
    const started = new Promise<void>((resolve) => {
      beginStarted = resolve;
    });
    const requestKinds: string[] = [];
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      createId: sequenceIds(1, 2, 3, 4, 5, 6, 7, 8),
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
        requestKinds.push(request.kind);
        if (request.kind === "exportData") {
          beginStarted();
          await blocked;
        }
        await writeFile(responsePath, exportTransportResponse(request, sessionId, exportId, "csv", true, 0), {
          flag: "wx",
          mode: 0o600
        });
      }
    });
    try {
      await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
      const pending = transport.exportData(sessionId, 0, rCsvExportOptions, async () => undefined, {
        cancellation: token.token
      });
      await started;
      token.cancel();
      const detached = await pending.catch((error: unknown) => error);
      expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
      let settled = false;
      void (detached as DetachedBridgeRequestError).settlement.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      releaseExport();
      await (detached as DetachedBridgeRequestError).settlement;
      expect(requestKinds).toEqual(["openSession", "exportData", "closeDataExport"]);
    } finally {
      releaseExport();
      token.dispose();
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it.each(Array.from({ length: 8 }, (_value, index) => index + 1))(
    "repeatedly waits for a timed-out export close before giving session recovery its own budget (%i)",
    async () => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-export-close-timeout-unit-"));
      const sessionId = "88888888-8888-4888-8888-888888888888";
      const exportId = testId(4);
      let releaseArtifactClose!: () => void;
      let artifactCloseStarted!: () => void;
      let releaseSessionClose!: () => void;
      let sessionCloseStarted!: () => void;
      const blocked = new Promise<void>((resolve) => {
        releaseArtifactClose = resolve;
      });
      const started = new Promise<void>((resolve) => {
        artifactCloseStarted = resolve;
      });
      const sessionBlocked = new Promise<void>((resolve) => {
        releaseSessionClose = resolve;
      });
      const sessionStarted = new Promise<void>((resolve) => {
        sessionCloseStarted = resolve;
      });
      const requestKinds: string[] = [];
      const invalidated = vi.fn();
      const timeouts = new DeterministicRequestTimeouts();
      const nextId = sequenceIds(1, 2, 3, 4, 5, 6, 7, 8);
      const createId = vi.fn(() => nextId());
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        dataExportCleanupTimeoutMs: 20,
        createId,
        waitWithTimeout: timeouts.wait,
        runSelection: async (code) => {
          const { requestPath, responsePath } = mailboxPaths(code);
          const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
          requestKinds.push(request.kind);
          if (request.kind === "closeDataExport") {
            artifactCloseStarted();
            await blocked;
          }
          if (request.kind === "closeSession") {
            sessionCloseStarted();
            await sessionBlocked;
          }
          await writeFile(responsePath, exportTransportResponse(request, sessionId, exportId, "csv", true, 0), {
            flag: "wx",
            mode: 0o600
          });
        }
      });
      const subscription = transport.onDidInvalidateKernel(invalidated);
      try {
        await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
        const exporting = transport.exportData(sessionId, 0, rCsvExportOptions, async () => undefined);
        await started;
        expect(timeouts.activeBudgets).toEqual([20]);
        const scheduledRequestCount = createId.mock.calls.length;
        timeouts.expireOnlyBudget(20);
        await applyEventLoopPressure();
        expect(requestKinds).toEqual(["openSession", "exportData", "closeDataExport"]);
        expect(createId).toHaveBeenCalledTimes(scheduledRequestCount);
        expect(timeouts.activeBudgets).toEqual([]);
        releaseArtifactClose();
        await sessionStarted;
        expect(requestKinds).toEqual(["openSession", "exportData", "closeDataExport", "closeSession"]);
        expect(createId).toHaveBeenCalledTimes(scheduledRequestCount + 1);
        expect(timeouts.activeBudgets).toEqual([20]);
        releaseSessionClose();
        await expect(exporting).rejects.toMatchObject({ reason: "timeout", dispatched: true });
        expect(requestKinds).toEqual(["openSession", "exportData", "closeDataExport", "closeSession"]);
        expect(timeouts.startedBudgets.filter((budget) => budget === 20)).toEqual([20, 20]);
        expect(invalidated).toHaveBeenCalledOnce();
        expect(transport.isSessionMapped(sessionId)).toBe(false);
      } finally {
        releaseArtifactClose();
        releaseSessionClose();
        subscription.dispose();
        await transport.dispose();
        expect(await readdir(temporaryParent)).toEqual([]);
        await rm(temporaryParent, { recursive: true, force: true });
      }
    }
  );

  it("retains an unrecovered export-cleanup failure through invalidation and disposal", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-export-cleanup-failure-unit-"));
    const sessionId = "89898989-8989-4989-8989-898989898989";
    const exportId = testId(4);
    const requestKinds: string[] = [];
    const invalidated = vi.fn();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      createId: sequenceIds(1, 2, 3, 4, 5, 6, 7, 8, 9, 10),
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
        requestKinds.push(request.kind);
        const response =
          request.kind === "closeDataExport" || request.kind === "closeSession"
            ? kernelEnvelope(request.requestId, {
                kind: "error",
                code: "runtime_error",
                message: "injected export cleanup failure",
                recoverable: false
              })
            : exportTransportResponse(request, sessionId, exportId, "csv", true, 0);
        await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
      }
    });
    const subscription = transport.onDidInvalidateKernel(invalidated);
    try {
      await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
      await expect(transport.exportData(sessionId, 0, rCsvExportOptions, async () => undefined)).rejects.toThrow(
        "injected export cleanup failure"
      );
      expect(invalidated).toHaveBeenCalledOnce();
      expect(transport.isSessionMapped(sessionId)).toBe(false);
      await expect(transport.dispose()).rejects.toThrow("completely clean up its interactive R transport");
      expect(requestKinds.filter((kind) => kind === "closeSession").length).toBeGreaterThanOrEqual(2);
      expect(await readdir(temporaryParent)).toEqual([]);
    } finally {
      subscription.dispose();
      await transport.dispose().catch(() => undefined);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("serializes requests through a mode-0700 mailbox and removes it on disposal", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-unit-"));
    let active = 0;
    let maximumActive = 0;
    const requestKinds: string[] = [];
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection: async (code) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        try {
          const { requestPath, responsePath } = mailboxPaths(code);
          expect((await stat(dirname(dirname(requestPath)))).mode & 0o777).toBe(0o700);
          const requestHandle = await open(
            requestPath,
            fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0)
          );
          let request: { requestId: string; kind: string };
          try {
            const requestMetadata = await requestHandle.stat();
            expect(requestMetadata.isFile()).toBe(true);
            expect(requestMetadata.mode & 0o777).toBe(0o600);
            expect(requestMetadata.size).toBeGreaterThan(0);
            expect(requestMetadata.size).toBeLessThanOrEqual(R_KERNEL_MAX_REQUEST_BYTES);
            request = mailboxRequest(await requestHandle.readFile("utf8")) as { requestId: string; kind: string };
          } finally {
            await requestHandle.close();
          }
          requestKinds.push(request.kind);
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
          await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
        } finally {
          active -= 1;
        }
      }
    });
    try {
      await Promise.all([transport.discoverVariables(), transport.discoverVariables()]);
      expect(maximumActive).toBe(1);
      expect((await readdir(temporaryParent)).length).toBe(1);
    } finally {
      await transport.dispose();
      expect(requestKinds).toEqual([
        "discoverInteractiveVariables",
        "discoverInteractiveVariables",
        "teardownInteractiveRuntime"
      ]);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("reads bounded dataframe descriptors published through its private mailbox", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-change-unit-"));
    let notificationPath: string | undefined;
    let notificationRequestId: string | undefined;
    let firstDispatch = true;
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection: async (code) => {
        notificationPath ??= mailboxNotificationPath(code);
        notificationRequestId ??= mailboxNotificationRequestId(code);
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        if (firstDispatch) {
          firstDispatch = false;
          await writeFile(notificationPath!, discoveryNotification(notificationRequestId!, "too_early"), {
            encoding: "utf8"
          });
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 60));
        }
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    const received: Array<{
      variables: readonly { name: string; backend: "r"; dataframeFlavor: "r.data.frame" }[];
      truncated: boolean;
    }> = [];
    let resolveChange!: (value: (typeof received)[number]) => void;
    const changed = new Promise<{
      variables: readonly { name: string; backend: "r"; dataframeFlavor: "r.data.frame" }[];
      truncated: boolean;
    }>((resolveChanged) => {
      resolveChange = resolveChanged;
    });
    const subscription = transport.onDidChangeVariables((value) => {
      received.push(value as (typeof received)[number]);
      resolveChange(value as (typeof received)[number]);
    });
    try {
      await transport.discoverVariables();
      expect(received).toEqual([]);
      expect(notificationPath).toBeDefined();
      expect(notificationRequestId).toBeDefined();
      await writeFile(notificationPath!, discoveryNotification(notificationRequestId!, "orders"), { encoding: "utf8" });
      await expect(changed).resolves.toEqual({
        variables: [{ name: "orders", backend: "r", dataframeFlavor: "r.data.frame" }],
        truncated: false
      });
    } finally {
      subscription.dispose();
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("retries the notification replacement window and coalesces rapid updates", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-replace-unit-"));
    let notificationPath: string | undefined;
    let notificationRequestId: string | undefined;
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection: async (code) => {
        notificationPath ??= mailboxNotificationPath(code);
        notificationRequestId ??= mailboxNotificationRequestId(code);
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    const received: string[] = [];
    const subscription = transport.onDidChangeVariables((value) => {
      const name = value.variables[0]?.name;
      if (name) received.push(name);
    });
    try {
      await transport.discoverVariables();
      const target = notificationPath!;
      const first = `${target}.first`;
      await writeFile(first, discoveryNotification(notificationRequestId!, "first"), { encoding: "utf8" });
      await unlink(target);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      await rename(first, target);

      const latest = `${target}.latest`;
      await writeFile(latest, discoveryNotification(notificationRequestId!, "latest"), { encoding: "utf8" });
      await unlink(target);
      await rename(latest, target);

      await vi.waitFor(() => expect(received.at(-1)).toBe("latest"));
      expect(received).not.toContain("first");
    } finally {
      subscription.dispose();
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  // Windows rejects this open-target overwrite; rPrivateArtifactBoundary.unit.test.ts owns that refusal.
  it.skipIf(process.platform === "win32").for([false, true])(
    "retains notification cleanup ownership after replacement (unsafe earlier path: %s)",
    async (unsafeEarlierPath, context) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-notification-read-unit-"));
      const unsafeLink = resolve(temporaryParent, "unsafe-link");
      if (unsafeEarlierPath) {
        const other = resolve(temporaryParent, "unowned.json");
        try {
          await writeFile(other, "unowned", { mode: 0o600 });
          await symlink(other, unsafeLink);
        } catch (error) {
          await rm(temporaryParent, { recursive: true, force: true });
          if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
            context.skip("Windows refused file-symlink creation on this host");
          throw error;
        }
      }
      let notificationPath: string | undefined;
      let notificationRequestId: string | undefined;
      let firstIdentity: { dev: bigint; ino: bigint } | undefined;
      let replaced = false;
      let unsafeObserved = false;
      const base = createNodeRPrivateArtifactOperations();
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        artifactOperations: {
          ...base,
          async lstat(filePath) {
            const metadata = await base.lstat(filePath);
            if (
              !replaced &&
              filePath === notificationPath &&
              firstIdentity?.dev === metadata.dev &&
              firstIdentity.ino === metadata.ino
            ) {
              const next = `${filePath}.next`;
              if (unsafeEarlierPath) await rename(unsafeLink, filePath);
              else {
                await writeFile(next, discoveryNotification(notificationRequestId!, "latest"), { mode: 0o600 });
                await rename(next, filePath);
              }
              replaced = true;
            } else if (filePath === notificationPath && metadata.isSymbolicLink()) {
              unsafeObserved = true;
              const next = `${filePath}.next`;
              await writeFile(next, discoveryNotification(notificationRequestId!, "latest"), { mode: 0o600 });
              await rename(next, filePath);
            }
            return metadata;
          }
        },
        runSelection: async (code) => {
          notificationPath ??= mailboxNotificationPath(code);
          notificationRequestId ??= mailboxNotificationRequestId(code);
          const { requestPath, responsePath } = mailboxPaths(code);
          const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
          await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
        }
      });
      const changed = vi.fn();
      const subscription = transport.onDidChangeVariables(changed);
      try {
        await transport.discoverVariables();
        const first = `${notificationPath!}.first`;
        await writeFile(first, discoveryNotification(notificationRequestId!, "first"), { mode: 0o600 });
        firstIdentity = await base.lstat(first);
        await rename(first, notificationPath!);
        await vi.waitFor(() =>
          expect(changed).toHaveBeenCalledWith(
            expect.objectContaining({
              variables: [{ name: "latest", backend: "r", dataframeFlavor: "r.data.frame" }]
            })
          )
        );
        expect(replaced).toBe(true);
        expect(unsafeObserved).toBe(unsafeEarlierPath);
        expect(changed.mock.calls.every(([value]) => value.variables[0]?.name === "latest")).toBe(true);
      } finally {
        subscription.dispose();
        try {
          if (unsafeEarlierPath) {
            await expect(transport.dispose()).rejects.toThrow("unowned artifact path");
            expect(await readFile(resolve(temporaryParent, "unowned.json"), "utf8")).toBe("unowned");
            expect((await readdir(temporaryParent)).length).toBeGreaterThan(1);
          } else {
            await transport.dispose();
            expect(await readdir(temporaryParent)).toEqual([]);
          }
        } finally {
          await rm(temporaryParent, { recursive: true, force: true });
        }
      }
    }
  );

  it("does not tear down an R terminal when the first public dispatch fails", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-failed-dispatch-unit-"));
    const runSelection = vi.fn(async () => {
      throw new Error("R command dispatch failed");
    });
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection
    });
    try {
      await expect(transport.discoverVariables()).rejects.toThrow("R command dispatch failed");
    } finally {
      await transport.dispose();
      expect(runSelection).toHaveBeenCalledTimes(1);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("evaluates a chunk and discovers its frames in one correlated terminal request", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-evaluate-unit-"));
    const requests: Array<{ requestId: string; kind: string; code?: string; workingDirectory?: string }> = [];
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection: async (dispatchCode) => {
        const { requestPath, responsePath } = mailboxPaths(dispatchCode);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as {
          requestId: string;
          kind: string;
          code?: string;
          workingDirectory?: string;
        };
        requests.push(request);
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    try {
      await expect(
        transport.evaluateAndDiscoverVariables("orders <- data.frame(id = 1:3)\n", {
          workingDirectory: temporaryParent
        })
      ).resolves.toEqual({ variables: [], truncated: false });
      expect(requests[0]).toMatchObject({
        kind: "evaluateAndDiscoverInteractiveVariables",
        code: "orders <- data.frame(id = 1:3)\n",
        workingDirectory: temporaryParent
      });
      expect(requests.filter((request) => request.kind === "discoverInteractiveVariables")).toEqual([]);
    } finally {
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("rejects an oversized chunk before dispatching into R", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-evaluate-size-unit-"));
    const runSelection = vi.fn();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection
    });
    try {
      await expect(transport.evaluateAndDiscoverVariables("x".repeat(1_024 * 1_024 + 1))).rejects.toThrow("1 MiB");
      expect(runSelection).not.toHaveBeenCalled();
    } finally {
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it.each(["relative/path", "/tmp/line\nbreak", `/${"x".repeat(32 * 1_024)}`])(
    "rejects an invalid chunk working directory before dispatching into R",
    async (workingDirectory) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-working-directory-unit-"));
      const runSelection = vi.fn();
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        runSelection
      });
      try {
        await expect(
          transport.evaluateAndDiscoverVariables("orders <- data.frame(id = 1:3)\n", { workingDirectory })
        ).rejects.toThrow("absolute path of at most 32 KiB");
        expect(runSelection).not.toHaveBeenCalled();
      } finally {
        await transport.dispose();
        expect(await readdir(temporaryParent)).toEqual([]);
        await rm(temporaryParent, { recursive: true, force: true });
      }
    }
  );

  it("does not dispatch a queued chunk after its document request becomes stale", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-stale-chunk-unit-"));
    let releaseFirst!: () => void;
    let markFirstDispatched!: () => void;
    const firstDispatched = new Promise<void>((resolveDispatched) => {
      markFirstDispatched = resolveDispatched;
    });
    const firstBlocked = new Promise<void>((resolveBlocked) => {
      releaseFirst = resolveBlocked;
    });
    const dispatchedKinds: string[] = [];
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection: async (dispatchCode) => {
        const { requestPath, responsePath } = mailboxPaths(dispatchCode);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        dispatchedKinds.push(request.kind);
        if (request.kind === "discoverInteractiveVariables") {
          markFirstDispatched();
          await firstBlocked;
        }
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    try {
      const first = transport.discoverVariables();
      await firstDispatched;
      let requestCurrent = true;
      const queued = transport.evaluateAndDiscoverVariables("orders <- data.frame(id = 1:3)\n", {
        workingDirectory: temporaryParent,
        isRequestCurrent: () => requestCurrent
      });
      requestCurrent = false;
      releaseFirst();

      await expect(first).resolves.toMatchObject({ truncated: false });
      await expect(queued).rejects.toBeInstanceOf(KernelRequestCancelledError);
      expect(dispatchedKinds).toEqual(["discoverInteractiveVariables"]);
    } finally {
      releaseFirst();
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("blocks queued Custom Code after trust revocation while allowing one exact terminal close", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-revoked-close-unit-"));
    const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, "isTrusted");
    const sessionId = "14141414-1414-4414-8414-141414141414";
    let trusted = true;
    let releasePage!: () => void;
    let markPageDispatched!: () => void;
    let disposed = false;
    const pageDispatched = new Promise<void>((resolveDispatched) => {
      markPageDispatched = resolveDispatched;
    });
    const pageBlocked = new Promise<void>((resolveBlocked) => {
      releasePage = resolveBlocked;
    });
    const requests: KernelRequestRecord[] = [];
    Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, get: () => trusted });
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      createId: sequenceIds(1, 2, 3, 4, 5, 6, 7, 8),
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
        requests.push(request);
        if (request.kind === "getPage") {
          markPageDispatched();
          await pageBlocked;
        }
        const response =
          request.kind === "openSession"
            ? openResponse(request.requestId, sessionId)
            : request.kind === "getPage"
              ? openResponse(request.requestId, sessionId, false)
              : request.kind === "previewStep"
                ? previewResponse(request, sessionId)
                : interactiveResponse(request);
        await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
      }
    });
    try {
      const opened = await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
      const page = transport.getPage(sessionId, pageWindow());
      await pageDispatched;
      const preview = transport.previewStep(
        sessionId,
        0,
        { id: "queued-custom", kind: "customCode", params: { code: "result <- df\n" } },
        pageWindow(),
        opened.page.schema
      );
      trusted = false;
      const previewRejection = expect(preview).rejects.toThrow("Trust this workspace");
      releasePage();

      await expect(page).resolves.toMatchObject({ page: { totalRows: 1 } });
      await previewRejection;
      expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "getPage"]);
      expect(transport.isSessionMapped(sessionId)).toBe(true);

      await expect(transport.close(sessionId, { timeoutMs: 1_000 })).resolves.toBeUndefined();
      expect(requests.map(({ kind }) => kind)).toEqual(["openSession", "getPage", "closeSession"]);
      expect(requests.filter(({ kind }) => kind === "closeSession")).toHaveLength(1);
      expect(transport.isSessionMapped(sessionId)).toBe(false);
      await expect(transport.close(sessionId, { timeoutMs: 1_000 })).resolves.toBeUndefined();
      expect(requests.filter(({ kind }) => kind === "closeSession")).toHaveLength(1);

      await expect(transport.dispose()).resolves.toBeUndefined();
      disposed = true;
      expect(requests.at(-1)?.kind).toBe("teardownInteractiveRuntime");
    } finally {
      releasePage();
      if (!disposed) await transport.dispose().catch(() => undefined);
      if (trustDescriptor) Object.defineProperty(vscode.workspace, "isTrusted", trustDescriptor);
      else Reflect.deleteProperty(vscode.workspace, "isTrusted");
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("detaches after dispatch and waits for the original R response", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-detach-unit-"));
    const token = new vscode.CancellationTokenSource();
    let release!: () => void;
    let dispatched!: () => void;
    const didDispatch = new Promise<void>((resolveDispatch) => {
      dispatched = resolveDispatch;
    });
    const allowResponse = new Promise<void>((resolveResponse) => {
      release = resolveResponse;
    });
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        dispatched();
        await allowResponse;
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    try {
      const pending = transport.discoverVariables({ cancellation: token.token });
      await didDispatch;
      token.cancel();
      const detached = await pending.catch((error: unknown) => error);
      expect(detached).toBeInstanceOf(DetachedBridgeRequestError);
      expect(detached).toMatchObject({ reason: "cancellation", dispatched: true });
      release();
      await (detached as DetachedBridgeRequestError).settlement;
    } finally {
      token.dispose();
      await transport.dispose();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it.each([false, true])("reports a missing response with bracketed paste %s", async (bracketedPaste) => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-no-response-unit-"));
    const configuration = vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: () => bracketedPaste
    } as unknown as vscode.WorkspaceConfiguration);
    let dispatched!: () => void;
    const didDispatch = new Promise<void>((resolveDispatch) => {
      dispatched = resolveDispatch;
    });
    const timeouts = new DeterministicRequestTimeouts();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      waitWithTimeout: timeouts.wait,
      runSelection: async () => {
        dispatched();
      }
    });
    try {
      const pending = transport.discoverVariables({ timeoutMs: 20 });
      await didDispatch;
      timeouts.expireOnlyBudget(20);
      const error = await pending.catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(DetachedBridgeRequestError);
      expect(error).toMatchObject({ reason: "timeout", dispatched: true });
      expect((error as Error).message).toContain("did not receive an interactive R response within 20 ms");
      expect((error as Error).message).toContain("may still be running");
      expect((error as Error).message.includes("r.bracketedPaste")).toBe(!bracketedPaste);
    } finally {
      await transport.dispose();
      configuration.mockRestore();
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("cancels during request preparation without dispatching into R", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-prepare-cancel-unit-"));
    const token = new vscode.CancellationTokenSource();
    const terminalSend = vi.fn();
    const terminal = { name: "R Interactive", sendText: terminalSend } as unknown as vscode.Terminal;
    const windowRecord = vscode.window as unknown as Record<string, unknown>;
    const terminalDescriptors = new Map(
      ["terminals", "activeTerminal", "onDidCloseTerminal"].map((key) => [
        key,
        Object.getOwnPropertyDescriptor(windowRecord, key)
      ])
    );
    Object.defineProperties(windowRecord, {
      terminals: { configurable: true, get: () => [terminal] },
      activeTerminal: { configurable: true, get: () => terminal },
      onDidCloseTerminal: {
        configurable: true,
        value: () => ({ dispose: () => undefined })
      }
    });
    let releaseActivation!: () => void;
    let activationStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      activationStarted = resolveStarted;
    });
    const blocked = new Promise<void>((resolveBlocked) => {
      releaseActivation = resolveBlocked;
    });
    const extensionSpy = vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => {
        activationStarted();
        await blocked;
      }
    } as unknown as vscode.Extension<unknown>);
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      terminal
    });
    try {
      const pending = transport.discoverVariables({ cancellation: token.token });
      await started;
      token.cancel();
      const cancelled = await pending.catch((error: unknown) => error);
      expect(cancelled).not.toBeInstanceOf(DetachedBridgeRequestError);
      releaseActivation();
      await transport.dispose();
      expect(terminalSend).not.toHaveBeenCalled();
    } finally {
      token.dispose();
      await transport.dispose();
      extensionSpy.mockRestore();
      for (const [key, descriptor] of terminalDescriptors) {
        if (descriptor) Object.defineProperty(windowRecord, key, descriptor);
        else Reflect.deleteProperty(windowRecord, key);
      }
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it.each([false, true])("pins exact terminal dispatch with paste %s", async (bracketedPaste) => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-terminal-unit-"));
    let responseWrite = Promise.resolve();
    const submittedCode: string[] = [];
    const configuration = vi.spyOn(vscode.workspace, "getConfiguration").mockReturnValue({
      get: () => bracketedPaste
    } as unknown as vscode.WorkspaceConfiguration);
    const firstSendText = vi.fn((code: string, shouldExecute: boolean) => {
      expect(shouldExecute).toBe(true);
      submittedCode.push(code);
      responseWrite = responseWrite.then(async () => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        await writeMockAttachment(code, 2_718);
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      });
    });
    const secondSendText = vi.fn();
    const firstTerminal = {
      name: "R Interactive",
      processId: Promise.resolve(2_718),
      sendText: firstSendText
    } as unknown as vscode.Terminal;
    const secondTerminal = {
      name: "R",
      processId: Promise.resolve(3_141),
      sendText: secondSendText
    } as unknown as vscode.Terminal;
    const windowRecord = vscode.window as unknown as Record<string, unknown>;
    const terminalDescriptors = new Map(
      ["terminals", "activeTerminal", "onDidCloseTerminal"].map((key) => [
        key,
        Object.getOwnPropertyDescriptor(windowRecord, key)
      ])
    );
    let activeTerminal = firstTerminal;
    let includeFirstTerminal = true;
    Object.defineProperties(windowRecord, {
      terminals: {
        configurable: true,
        get: () => (includeFirstTerminal ? [firstTerminal, secondTerminal] : [secondTerminal])
      },
      activeTerminal: { configurable: true, get: () => activeTerminal },
      onDidCloseTerminal: {
        configurable: true,
        value: () => ({ dispose: () => undefined })
      }
    });
    const activate = vi.fn(async () => {
      activeTerminal = secondTerminal;
    });
    const extension = { activate } as unknown as vscode.Extension<unknown>;
    const extensionSpy = vi.spyOn(vscode.extensions, "getExtension").mockReturnValue(extension);
    const commandSpy = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      terminal: firstTerminal
    });
    let invalidations = 0;
    const invalidation = transport.onDidInvalidateKernel(() => {
      invalidations += 1;
    });
    try {
      await transport.discoverVariables();
      expect(activate).toHaveBeenCalledOnce();
      expect(commandSpy).not.toHaveBeenCalled();
      expect(firstSendText).toHaveBeenCalledTimes(1);
      expect(secondSendText).not.toHaveBeenCalled();
      const bootstrapCode = submittedCode[0] ?? "";
      expect(bootstrapCode.startsWith("\x1b[200~")).toBe(bracketedPaste);
      expect(bootstrapCode.endsWith("\x1b[201~")).toBe(bracketedPaste);
      const dependencyCheck = bootstrapCode.lastIndexOf(".__ow_check_native_r_dependency(");
      const dispatcherSource = bootstrapCode.indexOf("sys.source(");
      expect(dependencyCheck).toBeGreaterThanOrEqual(0);
      expect(dispatcherSource).toBeGreaterThan(dependencyCheck);
      expect(bootstrapCode).toContain("the active R session environment");
      expect(bootstrapCode).toContain("openwrangler_native_r_dependency_error");

      activeTerminal = secondTerminal;
      await transport.discoverVariables();
      expect(firstSendText).toHaveBeenCalledTimes(2);
      expect(secondSendText).not.toHaveBeenCalled();
      expect(submittedCode[1]?.startsWith("\x1b[200~")).toBe(bracketedPaste);
      expect(submittedCode[1]?.endsWith("\x1b[201~")).toBe(bracketedPaste);
      expect(submittedCode[1]).not.toContain("sys.source(");
      expect(submittedCode[1]).not.toContain('minimum = "1.0"');
      expect(submittedCode[1]!.length).toBeLessThan(submittedCode[0]!.length);

      includeFirstTerminal = false;
      await expect(transport.discoverVariables()).rejects.toThrow("The active R terminal changed");
      expect(invalidations).toBe(1);
    } finally {
      includeFirstTerminal = false;
      invalidation.dispose();
      await expect(transport.dispose()).rejects.toThrow("active R terminal changed");
      await responseWrite;
      includeFirstTerminal = true;
      activeTerminal = firstTerminal;
      configuration.mockRestore();
      commandSpy.mockRestore();
      extensionSpy.mockRestore();
      for (const [key, descriptor] of terminalDescriptors) {
        if (descriptor) Object.defineProperty(windowRecord, key, descriptor);
        else Reflect.deleteProperty(windowRecord, key);
      }
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("fails instead of guessing when more than one inactive R terminal exists", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-ambiguous-terminal-unit-"));
    const firstTerminal = { name: "R", sendText: vi.fn() } as unknown as vscode.Terminal;
    const secondTerminal = { name: "R Interactive", sendText: vi.fn() } as unknown as vscode.Terminal;
    const windowRecord = vscode.window as unknown as Record<string, unknown>;
    const terminalDescriptors = replaceWindowTerminals(windowRecord, [firstTerminal, secondTerminal], undefined);
    const extensionSpy = vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => undefined
    } as unknown as vscode.Extension<unknown>);
    const commandSpy = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent
    });
    try {
      await expect(transport.discoverVariables()).rejects.toThrow("Select the R terminal that owns the dataframe");
      expect(commandSpy).not.toHaveBeenCalled();
      expect(firstTerminal.sendText).not.toHaveBeenCalled();
      expect(secondTerminal.sendText).not.toHaveBeenCalled();
    } finally {
      await transport.dispose();
      commandSpy.mockRestore();
      extensionSpy.mockRestore();
      restoreDescriptors(windowRecord, terminalDescriptors);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("binds discovery to the exact active R terminal when active-only mode is requested", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-active-only-unit-"));
    const firstSendText = vi.fn();
    let responseWrite = Promise.resolve();
    const secondSendText = vi.fn((code: string) => {
      responseWrite = responseWrite.then(async () => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        await writeMockAttachment(code, 3_141);
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      });
    });
    const firstTerminal = {
      name: "R",
      processId: Promise.resolve(2_718),
      sendText: firstSendText
    } as unknown as vscode.Terminal;
    const secondTerminal = {
      name: "R Interactive",
      processId: Promise.resolve(3_141),
      sendText: secondSendText
    } as unknown as vscode.Terminal;
    const windowRecord = vscode.window as unknown as Record<string, unknown>;
    const terminalDescriptors = replaceWindowTerminals(windowRecord, [firstTerminal, secondTerminal], secondTerminal);
    const extensionSpy = vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => undefined
    } as unknown as vscode.Extension<unknown>);
    const commandSpy = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      terminalMode: "active"
    });
    try {
      await expect(transport.discoverVariables()).resolves.toEqual({ variables: [], truncated: false });
      expect(firstSendText).not.toHaveBeenCalled();
      expect(secondSendText).toHaveBeenCalledTimes(1);
      expect(commandSpy).not.toHaveBeenCalled();
    } finally {
      await transport.dispose();
      await responseWrite;
      commandSpy.mockRestore();
      extensionSpy.mockRestore();
      restoreDescriptors(windowRecord, terminalDescriptors);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("does not fall back to or create an R terminal in active-only mode", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-active-only-missing-unit-"));
    const terminal = { name: "R", sendText: vi.fn() } as unknown as vscode.Terminal;
    const windowRecord = vscode.window as unknown as Record<string, unknown>;
    const terminalDescriptors = replaceWindowTerminals(windowRecord, [terminal], undefined);
    const extensionSpy = vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate: async () => undefined
    } as unknown as vscode.Extension<unknown>);
    const commandSpy = vi.spyOn(vscode.commands, "executeCommand").mockResolvedValue(undefined);
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      terminalMode: "active"
    });
    try {
      await expect(transport.discoverVariables()).rejects.toThrow(
        "Select an active R terminal before refreshing Open Wrangler dataframes"
      );
      expect(terminal.sendText).not.toHaveBeenCalled();
      expect(commandSpy).not.toHaveBeenCalled();
    } finally {
      await transport.dispose();
      commandSpy.mockRestore();
      extensionSpy.mockRestore();
      restoreDescriptors(windowRecord, terminalDescriptors);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("starts one official R terminal for active-or-create discovery", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-create-terminal-unit-"));
    const requestKinds: string[] = [];
    let responseWrite = Promise.resolve();
    const sendText = vi.fn((code: string) => {
      responseWrite = responseWrite.then(async () => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        requestKinds.push(request.kind);
        await writeMockAttachment(code, 2_718);
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      });
    });
    const createdTerminal = {
      name: "R Interactive",
      processId: Promise.resolve(2_718),
      sendText
    } as unknown as vscode.Terminal;
    let terminals: readonly vscode.Terminal[] = [];
    let activeTerminal: vscode.Terminal | undefined;
    const windowRecord = vscode.window as unknown as Record<string, unknown>;
    const terminalDescriptors = new Map(
      ["terminals", "activeTerminal", "onDidCloseTerminal"].map((key) => [
        key,
        Object.getOwnPropertyDescriptor(windowRecord, key)
      ])
    );
    Object.defineProperties(windowRecord, {
      terminals: { configurable: true, get: () => terminals },
      activeTerminal: { configurable: true, get: () => activeTerminal },
      onDidCloseTerminal: { configurable: true, value: () => ({ dispose: () => undefined }) }
    });
    const activate = vi.fn(async () => undefined);
    const extensionSpy = vi.spyOn(vscode.extensions, "getExtension").mockReturnValue({
      activate
    } as unknown as vscode.Extension<unknown>);
    const commandSpy = vi.spyOn(vscode.commands, "executeCommand").mockImplementation(async (command, ...args) => {
      expect(command).toBe("r.createRTerm");
      expect(args).toEqual([true]);
      terminals = [createdTerminal];
      activeTerminal = createdTerminal;
      return undefined;
    });
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent
    });
    try {
      await expect(transport.discoverVariables()).resolves.toEqual({ variables: [], truncated: false });
      expect(activate).toHaveBeenCalledOnce();
      expect(commandSpy).toHaveBeenCalledOnce();
      expect(sendText).toHaveBeenCalledOnce();
    } finally {
      await transport.dispose();
      await responseWrite;
      commandSpy.mockRestore();
      extensionSpy.mockRestore();
      restoreDescriptors(windowRecord, terminalDescriptors);
      expect(requestKinds).toEqual(["discoverInteractiveVariables", "teardownInteractiveRuntime"]);
      expect(await readdir(temporaryParent)).toEqual([]);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("returns a bounded disposal diagnostic but finishes exact cleanup after a hung dispatch settles", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-deferred-dispose-unit-"));
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolveBlocked) => {
      release = resolveBlocked;
    });
    const dispatched = new Promise<void>((resolveStarted) => {
      started = resolveStarted;
    });
    const requestKinds: string[] = [];
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        requestKinds.push(request.kind);
        if (request.kind === "discoverInteractiveVariables") {
          started();
          await blocked;
        }
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    const discovery = transport.discoverVariables();
    try {
      await dispatched;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const disposal = expect(transport.dispose()).rejects.toThrow(
        "will finish cleanup when that exact request returns"
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await disposal;
      vi.useRealTimers();
      expect(await readdir(temporaryParent)).toHaveLength(1);

      release();
      await expect(discovery).resolves.toEqual({ variables: [], truncated: false });
    } finally {
      vi.useRealTimers();
      release();
      await discovery.catch(() => undefined);
      await transport.dispose().catch(() => undefined);
      // The cached disposal rejection does not join the deferred filesystem cleanup.
      await vi.waitFor(async () => expect(await readdir(temporaryParent)).toEqual([]));
      await rm(temporaryParent, { recursive: true, force: true });
    }
    expect(requestKinds).toEqual(["discoverInteractiveVariables", "teardownInteractiveRuntime"]);
  });

  it("returns an authoritative response before reporting response-artifact cleanup failure on disposal", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-cleanup-failure-unit-"));
    let failResponseRemoval = true;
    const base = createNodeRPrivateArtifactOperations();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      artifactOperations: {
        ...base,
        async unlink(filePath) {
          if (failResponseRemoval && basename(dirname(filePath)) === "responses") {
            failResponseRemoval = false;
            throw new Error("simulated response unlink failure");
          }
          await base.unlink(filePath);
        }
      },
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    try {
      await expect(transport.discoverVariables()).resolves.toEqual({ variables: [], truncated: false });
      let disposalError: unknown;
      try {
        await transport.dispose();
      } catch (error) {
        disposalError = error;
      }
      expect(disposalError).toBeInstanceOf(AggregateError);
      expect((disposalError as AggregateError).errors).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("private interactive R response artifact")
        }),
        expect.objectContaining({
          message: expect.stringContaining("unowned artifact path")
        })
      ]);
      expect(await readdir(temporaryParent)).toHaveLength(1);
    } finally {
      await transport.dispose().catch(() => undefined);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("retains a same-size response replacement when identified cleanup loses the pathname", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-cleanup-replacement-unit-"));
    let replacementPath: string | undefined;
    let displacedPath: string | undefined;
    const base = createNodeRPrivateArtifactOperations();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      artifactOperations: {
        ...base,
        async open(filePath, flags) {
          const handle = await base.open(filePath, flags);
          if (replacementPath || basename(dirname(filePath)) !== "responses") return handle;
          return {
            stat: (options) => handle.stat(options),
            read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
            async close() {
              await handle.close();
              const contents = await readFile(filePath);
              displacedPath = resolve(dirname(filePath), "displaced-owned-response.json");
              await rename(filePath, displacedPath);
              await writeFile(filePath, Buffer.alloc(contents.byteLength, 0x78), { mode: 0o600 });
              replacementPath = filePath;
            }
          };
        }
      },
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });

    try {
      await expect(transport.discoverVariables()).resolves.toEqual({ variables: [], truncated: false });
      await expect(transport.dispose()).rejects.toThrow("could not completely clean up");
      expect(replacementPath).toBeDefined();
      expect(displacedPath).toBeDefined();
      expect((await readFile(replacementPath!)).every((byte) => byte === 0x78)).toBe(true);
      expect((await readFile(displacedPath!, "utf8")).startsWith("{")).toBe(true);
    } finally {
      await transport.dispose().catch(() => undefined);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("retains the mailbox after a request artifact is swapped during identified cleanup", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-request-swap-unit-"));
    let replacementPath: string | undefined;
    let displacedPath: string | undefined;
    let seenRequestCreate = false;
    const base = createNodeRPrivateArtifactOperations();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      artifactOperations: {
        ...base,
        async lstat(filePath) {
          const current = await base.lstat(filePath);
          if (!replacementPath && basename(dirname(filePath)) === "requests" && seenRequestCreate) {
            displacedPath = resolve(dirname(filePath), "displaced-owned-request.json");
            await rename(filePath, displacedPath);
            await writeFile(filePath, "replacement", { mode: 0o600 });
            replacementPath = filePath;
            return base.lstat(filePath);
          }
          if (basename(dirname(filePath)) === "requests") seenRequestCreate = true;
          return current;
        }
      },
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });

    try {
      await expect(transport.discoverVariables()).resolves.toEqual({ variables: [], truncated: false });
      await expect(transport.dispose()).rejects.toThrow("could not completely clean up");
      expect(replacementPath).toBeDefined();
      expect(displacedPath).toBeDefined();
      expect(await readFile(replacementPath!, "utf8")).toBe("replacement");
      expect((await readFile(displacedPath!, "utf8")).startsWith("{")).toBe(true);
      expect(await readdir(temporaryParent)).toHaveLength(1);
    } finally {
      await transport.dispose().catch(() => undefined);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("retains the mailbox after an ordinary request-artifact cleanup error", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-request-cleanup-error-unit-"));
    let failedRequestRemoval = false;
    const base = createNodeRPrivateArtifactOperations();
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      artifactOperations: {
        ...base,
        async unlink(filePath) {
          if (!failedRequestRemoval && basename(dirname(filePath)) === "requests") {
            failedRequestRemoval = true;
            throw new Error("simulated ordinary request cleanup error");
          }
          await base.unlink(filePath);
        }
      },
      runSelection: async (code) => {
        const { requestPath, responsePath } = mailboxPaths(code);
        const request = mailboxRequest(await readFile(requestPath, "utf8")) as { requestId: string; kind: string };
        await writeFile(responsePath, interactiveResponse(request), { flag: "wx", mode: 0o600 });
      }
    });
    try {
      await expect(transport.discoverVariables()).resolves.toEqual({ variables: [], truncated: false });
      await expect(transport.dispose()).rejects.toThrow("could not completely clean up");
      expect(failedRequestRemoval).toBe(true);
      expect(await readdir(temporaryParent)).toHaveLength(1);
    } finally {
      await transport.dispose().catch(() => undefined);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it("rejects a same-length request pathname replacement before dispatch", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-request-create-swap-unit-"));
    let replacementPath: string | undefined;
    let displacedPath: string | undefined;
    const base = createNodeRPrivateArtifactOperations();
    const operations: RPrivateArtifactOperations = {
      ...base,
      async lstat(filePath) {
        if (!replacementPath && basename(dirname(filePath)) === "requests") {
          const contents = await readFile(filePath);
          replacementPath = filePath;
          displacedPath = resolve(dirname(filePath), "displaced-created-request.json");
          await rename(filePath, displacedPath);
          await writeFile(filePath, Buffer.alloc(contents.byteLength, 0x78), { mode: 0o600 });
        }
        return base.lstat(filePath);
      }
    };
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      artifactOperations: operations,
      runSelection: async () => {
        throw new Error("request replacement must fail before dispatch");
      }
    });

    try {
      await expect(transport.discoverVariables()).rejects.toThrow("changing interactive R request artifact");
      await expect(transport.dispose()).rejects.toThrow("could not completely clean up");
      expect(replacementPath).toBeDefined();
      expect(displacedPath).toBeDefined();
      const replacement = await readFile(replacementPath!);
      const displaced = await readFile(displacedPath!);
      expect(replacement.byteLength).toBe(displaced.byteLength);
      expect(replacement.every((byte) => byte === 0x78)).toBe(true);
      expect(displaced.toString("utf8").startsWith("{")).toBe(true);
      expect(await readdir(temporaryParent)).toHaveLength(1);
    } finally {
      await transport.dispose().catch(() => undefined);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects a request symlink substitution before dispatch", async () => {
    const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-request-create-symlink-unit-"));
    const attackerPath = resolve(temporaryParent, "attacker.json");
    let requestPath: string | undefined;
    let displacedPath: string | undefined;
    await writeFile(attackerPath, '{"attacker":true}', { mode: 0o600 });
    const base = createNodeRPrivateArtifactOperations();
    const operations: RPrivateArtifactOperations = {
      ...base,
      async lstat(filePath) {
        if (!requestPath && basename(dirname(filePath)) === "requests") {
          requestPath = filePath;
          displacedPath = resolve(dirname(filePath), "displaced-created-request.json");
          await rename(filePath, displacedPath);
          await symlink(attackerPath, filePath);
        }
        return base.lstat(filePath);
      }
    };
    const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
      temporaryParent,
      artifactOperations: operations,
      runSelection: async () => {
        throw new Error("request symlink substitution must fail before dispatch");
      }
    });

    try {
      await expect(transport.discoverVariables()).rejects.toThrow("invalid interactive R request artifact");
      await expect(transport.dispose()).rejects.toThrow("could not completely clean up");
      expect(requestPath).toBeDefined();
      expect(displacedPath).toBeDefined();
      expect((await lstat(requestPath!)).isSymbolicLink()).toBe(true);
      expect((await readFile(displacedPath!, "utf8")).startsWith("{")).toBe(true);
      expect(await readFile(attackerPath, "utf8")).toBe('{"attacker":true}');
      expect(await readdir(temporaryParent)).toHaveLength(2);
    } finally {
      await transport.dispose().catch(() => undefined);
      await rm(temporaryParent, { recursive: true, force: true });
    }
  });

  it.each(["malformed", "wrong-kind"] as const)(
    "invalidates a live session after an indeterminate %s mutation response",
    async (failure) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), `ow-r-live-${failure}-mutation-unit-`));
      const sessionId = "11111111-1111-4111-8111-111111111111";
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        runSelection: async (code) => {
          const { requestPath, responsePath } = mailboxPaths(code);
          const request = mailboxRequest(await readFile(requestPath, "utf8")) as {
            requestId: string;
            kind: string;
            payload?: { sessionId?: string };
          };
          let response: string;
          if (request.kind === "openSession") response = openResponse(request.requestId, sessionId);
          else if (request.kind === "previewStep") {
            response = failure === "malformed" ? "{" : openResponse(request.requestId, sessionId, false);
          } else response = interactiveResponse(request);
          await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
        }
      });
      let invalidations = 0;
      const subscription = transport.onDidInvalidateKernel(() => {
        invalidations += 1;
      });
      try {
        const opened = await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
        await expect(
          transport.previewStep(
            sessionId,
            0,
            {
              id: "lower-value",
              kind: "lowerText",
              params: { column: { id: "r:c:0", name: "value" } }
            },
            pageWindow(),
            opened.page.schema
          )
        ).rejects.toThrow();
        expect(invalidations).toBe(1);
        expect(transport.isSessionMapped(sessionId)).toBe(false);
      } finally {
        subscription.dispose();
        await transport.dispose();
        expect(await readdir(temporaryParent)).toEqual([]);
        await rm(temporaryParent, { recursive: true, force: true });
      }
    }
  );

  it.each(["previewStep", "redoStep"] as const)(
    "forwards custom effective views and retained by-example steps through interactive %s",
    async (kind) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), "ow-r-live-preview-fields-unit-"));
      const sessionId = "12121212-1212-4212-8212-121212121212";
      let expectedStep: NonNullable<NonNullable<KernelRequestRecord["payload"]>["step"]> | undefined;
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        runSelection: async (code) => {
          const { requestPath, responsePath } = mailboxPaths(code);
          const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
          if (request.kind === "redoStep") {
            expect(request.payload?.expectedStepId).toBe(expectedStep?.id);
            expect(request.payload?.step).toBeUndefined();
            if (!expectedStep) throw new Error("Missing exact expected R command.");
            const decoded = JSON.parse(
              previewResponse({ ...request, payload: { ...request.payload, step: expectedStep } }, sessionId)
            ) as { response: Record<string, unknown> };
            decoded.response.kind = "planUpdated";
            decoded.response.action = "redo";
            await writeFile(responsePath, JSON.stringify(decoded), {
              flag: "wx",
              mode: 0o600
            });
            return;
          }
          const response =
            request.kind === "openSession"
              ? openResponse(request.requestId, sessionId)
              : request.kind === "previewStep"
                ? previewResponse(request, sessionId)
                : interactiveResponse(request);
          await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
        }
      });
      try {
        const opened = await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
        const customStep = {
          id: "custom-step",
          kind: "customCode",
          params: { code: "result <- df\n" }
        } as const;
        expectedStep = customStep;
        await expect(
          transport[kind](sessionId, 0, customStep, pageWindow(), opened.page.schema)
        ).resolves.toMatchObject({
          revision: 1,
          effectiveView: { filters: [], sorts: [] }
        });

        const byExampleStep = {
          id: "by-example-step",
          kind: "byExample",
          params: {
            sourceColumns: [{ id: "r:c:0", name: "value" }],
            newColumn: "derived value",
            examples: [
              { inputs: ["A"], output: "A" },
              { inputs: ["B"], output: "B" }
            ]
          }
        } as const;
        expectedStep = byExampleStep;
        await expect(
          transport[kind](sessionId, 0, byExampleStep, pageWindow(), opened.page.schema)
        ).resolves.toMatchObject({
          revision: 1,
          retainedStep: {
            id: byExampleStep.id,
            kind: "byExample",
            params: { program: { kind: "column" }, warnings: [], candidateCount: 1 }
          }
        });
      } finally {
        await transport.dispose();
        expect(await readdir(temporaryParent)).toEqual([]);
        await rm(temporaryParent, { recursive: true, force: true });
      }
    }
  );

  it.each(["missing-custom-effective-view", "extra-noncustom-effective-view"] as const)(
    "rejects %s through the interactive preview decoder",
    async (failure) => {
      const temporaryParent = await mkdtemp(resolve(tmpdir(), `ow-r-live-${failure}-unit-`));
      const sessionId = "13131313-1313-4313-8313-131313131313";
      const transport = new RInteractiveSessionTransport({ extensionPath: repositoryRoot } as vscode.ExtensionContext, {
        temporaryParent,
        runSelection: async (code) => {
          const { requestPath, responsePath } = mailboxPaths(code);
          const request = mailboxRequest(await readFile(requestPath, "utf8")) as KernelRequestRecord;
          let response: string;
          if (request.kind === "openSession") response = openResponse(request.requestId, sessionId);
          else if (request.kind === "previewStep") {
            response = previewResponse(
              request,
              sessionId,
              failure === "missing-custom-effective-view" ? "omitEffectiveView" : "forceEffectiveView"
            );
          } else response = interactiveResponse(request);
          await writeFile(responsePath, response, { flag: "wx", mode: 0o600 });
        }
      });
      try {
        const opened = await transport.open("orders", pageWindow(), { requestedSessionId: sessionId });
        const step =
          failure === "missing-custom-effective-view"
            ? ({ id: "custom-step", kind: "customCode", params: { code: "result <- df\n" } } as const)
            : ({
                id: "lower-value",
                kind: "lowerText",
                params: { column: { id: "r:c:0", name: "value" } }
              } as const);
        await expect(transport.previewStep(sessionId, 0, step, pageWindow(), opened.page.schema)).rejects.toThrow(
          "invalid fields"
        );
        expect(transport.isSessionMapped(sessionId)).toBe(false);
      } finally {
        await transport.dispose();
        expect(await readdir(temporaryParent)).toEqual([]);
        await rm(temporaryParent, { recursive: true, force: true });
      }
    }
  );
});

function replaceWindowTerminals(
  windowRecord: Record<string, unknown>,
  terminals: readonly vscode.Terminal[],
  activeTerminal: vscode.Terminal | undefined
): Map<string, PropertyDescriptor | undefined> {
  const descriptors = new Map(
    ["terminals", "activeTerminal", "onDidCloseTerminal"].map((key) => [
      key,
      Object.getOwnPropertyDescriptor(windowRecord, key)
    ])
  );
  Object.defineProperties(windowRecord, {
    terminals: { configurable: true, get: () => terminals },
    activeTerminal: { configurable: true, get: () => activeTerminal },
    onDidCloseTerminal: { configurable: true, value: () => ({ dispose: () => undefined }) }
  });
  return descriptors;
}

function restoreDescriptors(
  target: Record<string, unknown>,
  descriptors: ReadonlyMap<string, PropertyDescriptor | undefined>
): void {
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(target, key, descriptor);
    else Reflect.deleteProperty(target, key);
  }
}

function mailboxPaths(code: string): { requestPath: string; responsePath: string } {
  const encodedResponse = /\.__ow_response_path <- ("(?:\\.|[^"\\])*")/u.exec(code)?.[1];
  if (!encodedResponse) throw new Error("The R dispatcher did not contain its correlated response path.");
  const responsePath = JSON.parse(encodedResponse) as string;
  const requestPath = resolve(dirname(dirname(responsePath)), "requests", basename(responsePath));
  return { requestPath, responsePath };
}

function mailboxNotificationPath(code: string): string {
  const encodedPath = /notification_path = ("(?:\\.|[^"\\])*")/u.exec(code)?.[1];
  if (!encodedPath) throw new Error("The R dispatcher did not contain its workspace notification path.");
  return JSON.parse(encodedPath) as string;
}

function mailboxNotificationRequestId(code: string): string {
  const encoded = /notification_request_id = ("(?:\\.|[^"\\])*")/u.exec(code)?.[1];
  if (!encoded) throw new Error("The R dispatcher did not contain its workspace notification identity.");
  return JSON.parse(encoded) as string;
}

function discoveryNotification(requestId: string, variableName: string): string {
  return JSON.stringify({
    protocolVersion: R_KERNEL_TRANSPORT_VERSION,
    requestId,
    status: "ready",
    truncated: false,
    variables: [{ name: variableName, dataframeFlavor: "r.data.frame" }]
  });
}

async function writeMockAttachment(code: string, processId: number): Promise<void> {
  const encodedPath = /attachment_path = ("(?:\\.|[^"\\])*")/u.exec(code)?.[1];
  if (!encodedPath) return;
  const encodedNonce = /attachment_nonce = ("(?:\\.|[^"\\])*")/u.exec(code)?.[1];
  const encodedBundleId = /bundle_id = ("[a-f0-9]{16}")/u.exec(code)?.[1];
  if (!encodedNonce || !encodedBundleId)
    throw new Error("The R dispatcher did not contain its attachment receipt fields.");
  await writeFile(
    JSON.parse(encodedPath) as string,
    JSON.stringify({
      protocolVersion: R_KERNEL_TRANSPORT_VERSION,
      nonce: JSON.parse(encodedNonce) as string,
      bundleId: JSON.parse(encodedBundleId) as string,
      processId
    }),
    { encoding: "utf8" }
  );
}

function kernelEnvelope(requestId: string, body: Record<string, unknown>): string {
  return JSON.stringify({
    protocolVersion: R_KERNEL_TRANSPORT_VERSION,
    requestId,
    response: body
  });
}

function mailboxRequest(raw: string): KernelRequestRecord {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const request = parsed.request;
  if (typeof request === "object" && request !== null && !Array.isArray(request)) {
    const { kind, ...payload } = request as { kind: string; [key: string]: unknown };
    return { requestId: parsed.requestId as string, kind, payload };
  }
  return parsed as unknown as KernelRequestRecord;
}

interface KernelRequestRecord {
  readonly requestId: string;
  readonly kind: string;
  readonly payload?: Readonly<{
    sessionId?: string;
    library?: RLibrary;
    cloneFromSessionId?: string;
    cloneFromRevision?: number;
    revision?: number;
    exportId?: string;
    format?: "csv" | "parquet";
    offset?: number;
    limit?: number;
    expectedStepId?: string;
    step?: Readonly<{ id: string; kind: string; params: Readonly<Record<string, unknown>> }>;
  }>;
}

function testId(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

function sequenceIds(...values: readonly number[]): () => string {
  let index = 0;
  return () => {
    const value = values[index] ?? 1_000 + index;
    index += 1;
    return testId(value);
  };
}

interface DeterministicTimeoutRecord {
  readonly timeoutMs: number;
  readonly expire: () => void;
}

class DeterministicRequestTimeouts {
  readonly startedBudgets: number[] = [];
  private readonly active = new Set<DeterministicTimeoutRecord>();

  readonly wait = async <TResult>(
    work: Promise<TResult>,
    timeoutMs: number,
    onTimeout: () => void,
    cancellation?: {
      readonly isCancellationRequested: boolean;
      onCancellationRequested(listener: () => void): { dispose(): void };
    },
    onCancellation: () => void = () => undefined
  ): Promise<TResult> => {
    let rejectTimeout!: (error: Error) => void;
    let rejectCancellation!: (error: Error) => void;
    let aborted = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      rejectTimeout = reject;
    });
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    const record: DeterministicTimeoutRecord = {
      timeoutMs,
      expire: () => {
        if (aborted) return;
        aborted = true;
        onTimeout();
        rejectTimeout(new Error(`Open Wrangler kernel request timed out after ${timeoutMs} ms.`));
      }
    };
    this.startedBudgets.push(timeoutMs);
    this.active.add(record);
    const subscription = cancellation?.onCancellationRequested(() => {
      if (aborted) return;
      aborted = true;
      onCancellation();
      rejectCancellation(new KernelRequestCancelledError());
    });
    if (!aborted && cancellation?.isCancellationRequested) {
      aborted = true;
      onCancellation();
      rejectCancellation(new KernelRequestCancelledError());
    }
    try {
      return await Promise.race([work, timeout, cancelled]);
    } finally {
      this.active.delete(record);
      subscription?.dispose();
    }
  };

  get activeBudgets(): readonly number[] {
    return [...this.active].map(({ timeoutMs }) => timeoutMs);
  }

  expireOnlyBudget(expectedTimeoutMs: number): void {
    expect(this.activeBudgets).toEqual([expectedTimeoutMs]);
    [...this.active][0]!.expire();
  }
}

async function applyEventLoopPressure(): Promise<void> {
  const chains = Array.from({ length: 32 }, async () => {
    for (let index = 0; index < 32; index += 1) await Promise.resolve();
  });
  await Promise.all(chains);
  await new Promise<void>((resolvePressure) => setImmediate(resolvePressure));
}

function exportTransportResponse(
  request: KernelRequestRecord,
  sessionId: string,
  exportId: string,
  format: "csv" | "parquet",
  singleChunk = false,
  totalBytes = R_KERNEL_EXPORT_CHUNK_BYTES + 3
): string {
  if (request.kind === "openSession") return openResponse(request.requestId, sessionId);
  if (request.kind === "exportData") {
    expect(request.payload).toMatchObject({ sessionId, revision: 0, exportId, options: rExportOptions(format) });
    return kernelEnvelope(request.requestId, {
      kind: "dataExported",
      sessionId,
      revision: 0,
      exportId,
      format,
      rows: 2,
      columns: 1,
      bytes: totalBytes
    });
  }
  if (request.kind === "readDataExport") {
    const offset = request.payload?.offset ?? -1;
    const limit = request.payload?.limit ?? -1;
    expect(request.payload).toMatchObject({ sessionId, revision: 0, exportId });
    const data =
      singleChunk || totalBytes <= 3 || offset > 0
        ? Buffer.from("end", "utf8").subarray(0, Math.max(0, totalBytes - offset))
        : Buffer.alloc(R_KERNEL_EXPORT_CHUNK_BYTES, 0x61);
    expect(data.byteLength).toBeLessThanOrEqual(limit);
    return kernelEnvelope(request.requestId, {
      kind: "dataExportChunk",
      sessionId,
      revision: 0,
      exportId,
      offset,
      bytes: data.byteLength,
      data: data.toString("base64")
    });
  }
  if (request.kind === "closeDataExport") {
    expect(request.payload).toMatchObject({ sessionId, revision: 0, exportId });
    return kernelEnvelope(request.requestId, {
      kind: "dataExportClosed",
      sessionId,
      revision: 0,
      exportId
    });
  }
  return interactiveResponse(request);
}

function interactiveResponse(request: { requestId: string; kind: string }): string {
  if (request.kind === "teardownInteractiveRuntime") {
    return JSON.stringify({
      protocolVersion: R_KERNEL_TRANSPORT_VERSION,
      requestId: request.requestId,
      status: "closed"
    });
  }
  if (request.kind === "closeSession") {
    const sessionId = (request as { payload?: { sessionId?: string } }).payload?.sessionId;
    return kernelEnvelope(request.requestId, { kind: "closed", sessionId });
  }
  return JSON.stringify({
    protocolVersion: R_KERNEL_TRANSPORT_VERSION,
    requestId: request.requestId,
    status: "ready",
    truncated: false,
    variables: []
  });
}

function pageWindow() {
  return { rowOffset: 0, rowLimit: 20, columnOffset: 0, columnLimit: 20, view: { filters: [], sorts: [] } };
}

function openResponse(requestId: string, sessionId: string, includeFormats = true, library: RLibrary = "base"): string {
  return kernelEnvelope(requestId, {
    kind: "page",
    sessionId,
    ...(includeFormats ? { library, exportFormats: ["csv"] } : {}),
    page: {
      contractVersion: 7,
      dataframeFlavor: "r.data.frame",
      shape: { rows: 1, columns: 1 },
      frameSemantics: { classes: ["data.frame"], rowNames: "positional", keyColumnIds: [] },
      schema: [
        {
          id: "r:c:0",
          name: "value",
          position: 0,
          rawType: "character",
          type: "string",
          nullable: false,
          semantics: { kind: "character", storageMode: "character", classes: ["character"] }
        }
      ],
      page: {
        offset: 0,
        limit: 20,
        totalRows: 1,
        columnOffset: 0,
        columnLimit: 1,
        columnIds: ["r:c:0"],
        rows: [
          {
            id: "r:r:0",
            rowNumber: 0,
            values: [{ kind: "string", raw: "A", display: "A", isNull: false, isNaN: false }]
          }
        ]
      }
    }
  });
}

function previewResponse(
  request: KernelRequestRecord,
  sessionId: string,
  mode?: "omitEffectiveView" | "forceEffectiveView"
): string {
  const step = request.payload?.step;
  const revision = request.payload?.revision;
  if (!step || revision === undefined) throw new Error("The fake R preview request is incomplete.");
  const opened = (
    JSON.parse(openResponse(request.requestId, sessionId)) as {
      response: {
        page: {
          shape: { columns: number };
          schema: Array<Record<string, unknown>>;
          page: { columnLimit: number; columnIds: string[]; rows: Array<{ values: unknown[] }> };
        };
      };
    }
  ).response;
  const response: Record<string, unknown> = {
    kind: "stepPreview",
    sessionId,
    revision: revision + 1,
    page: opened.page,
    diff: {
      addedRows: step.kind === "customCode" ? 1 : 0,
      removedRows: step.kind === "customCode" ? 1 : 0,
      addedColumns: [],
      removedColumns: [],
      changedCells: 0,
      cells: [],
      truncated: false
    },
    code: "open_wrangler_result <- frame\n"
  };
  if (step.kind === "customCode" && mode !== "omitEffectiveView") {
    response.effectiveView = { filters: [], sorts: [] };
  }
  if (step.kind !== "customCode" && mode === "forceEffectiveView") {
    response.effectiveView = { filters: [], sorts: [] };
  }
  if (step.kind === "byExample") {
    const newColumn = step.params.newColumn;
    if (typeof newColumn !== "string") throw new Error("The fake by-example column is missing.");
    opened.page.shape.columns = 2;
    opened.page.schema.push({
      ...opened.page.schema[0],
      id: `c:step:${step.id}:0`,
      name: newColumn,
      position: 1
    });
    opened.page.page.columnLimit = 2;
    opened.page.page.columnIds.push(`c:step:${step.id}:0`);
    opened.page.page.rows[0]?.values.push({ kind: "string", raw: "A", display: "A", isNull: false, isNaN: false });
    (response.diff as { addedColumns: string[] }).addedColumns.push(newColumn);
    response.retainedStep = {
      ...step,
      params: {
        ...step.params,
        program: { kind: "column", column: { id: "r:c:0", name: "value" } },
        warnings: [],
        candidateCount: 1
      }
    };
  }
  return kernelEnvelope(request.requestId, response);
}
