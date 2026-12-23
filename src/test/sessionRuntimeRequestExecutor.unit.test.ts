import { describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import type {
  FilterModel,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionBoundRequest,
  SessionMetadata,
  TransformStep
} from "../shared/protocol";
import { DetachedBridgeRequestError, type OpenWranglerBridge } from "../extension/dataBridge";
import { SessionPersistenceStore } from "../extension/sessionPersistenceStore";
import { SessionResponseCommitter, stepInspectionKey } from "../extension/sessionResponseCommitter";
import {
  SessionRuntimeRequestExecutor,
  type RuntimeRequestHooks,
  type RuntimeRequestSession
} from "../extension/sessionRuntimeRequestExecutor";
import type { SessionRequestScheduler } from "../extension/sessionRequestScheduler";
import { stepPreviewResponse } from "./sessionCoordinatorTestFixtures";
import { initialViewingState } from "../extension/sessionRuntimeStateRestorer";

const emptyFilter: FilterModel = { filters: [], sort: [] };
const schema: SessionMetadata["schema"] = [
  { id: "c:value", name: "value", position: 0, rawType: "Int64", type: "integer", nullable: false }
];
const step: TransformStep = {
  id: "round",
  kind: "roundNumber",
  params: { column: { id: "c:value", name: "value" }, decimals: 1 }
};

describe("SessionRuntimeRequestExecutor", () => {
  it.each(["view", "cancel", "runtime", "delegate", "revision", "close"] as const)(
    "passes a current-read checkpoint that rejects changed %s ownership",
    async (change) => {
      let checkpoint: (() => boolean) | undefined;
      let cancelled = false;
      const delegate = bridge(
        requestMock(async (_request, options) => {
          checkpoint = options?.isCurrentRead;
          return datasetStatsResponse();
        })
      );
      const session = runtimeSession(delegate, {
        activeViewContextId: "view",
        latestRequestedViewContextId: "view",
        scheduler: schedulerStub(() => cancelled)
      });
      await runtimeExecutor().execute(session, statsRequest(0), { viewContextId: "view" }, hooks());
      expect(checkpoint).toBeTypeOf("function");
      expect(checkpoint!()).toBe(true);
      if (change === "view") session.latestRequestedViewContextId = "new-view";
      if (change === "cancel") cancelled = true;
      if (change === "runtime") session.runtimeId = "replacement";
      if (change === "delegate") session.delegate = bridge(vi.fn());
      if (change === "revision") session.runtimeRevision += 1;
      if (change === "close") session.closing = true;
      expect(checkpoint!()).toBe(false);
    }
  );

  it.each(["settlement", "recovery", "unknown-session"] as const)(
    "refuses Redo when trust changes during %s without dispatching another mutation",
    async (phase) => {
      const setTrust = (value: boolean): void => {
        Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, writable: true, value });
      };
      setTrust(true);
      const request: SessionBoundRequest = {
        kind: "redoStep",
        sessionId: "public-session",
        revision: 0,
        viewRequestId: "redo-trust",
        offset: 0,
        limit: 25,
        columnOffset: 0,
        columnLimit: 16
      };
      const delegate = bridge(
        requestMock(async () => ({
          kind: "error",
          code: "unknown_session",
          message: "Runtime session was lost.",
          recoverable: true,
          sessionId: "runtime-session",
          viewRequestId: "redo-trust"
        }))
      );
      const session = runtimeSession(delegate, { recoveryRequired: phase !== "unknown-session" });
      const requestHooks = hooks({
        waitForRuntimeSettlement: vi.fn(async () => {
          if (phase === "settlement") setTrust(false);
        }),
        replay: vi.fn(async () => {
          setTrust(false);
          return true;
        }),
        replayAfterRuntimeLoss: vi.fn(async () => {
          replaceRuntime(session);
          setTrust(false);
          return true;
        })
      });
      try {
        await expect(runtimeExecutor().execute(session, request, undefined, requestHooks)).resolves.toMatchObject({
          kind: "error",
          code: "workspace_untrusted",
          sessionId: "public-session",
          viewRequestId: "redo-trust"
        });
        expect(delegate.request).toHaveBeenCalledTimes(phase === "unknown-session" ? 1 : 0);
        expect(requestHooks.replay).toHaveBeenCalledTimes(phase === "recovery" ? 1 : 0);
        expect(requestHooks.replayAfterRuntimeLoss).toHaveBeenCalledTimes(phase === "unknown-session" ? 1 : 0);
        expect(requestHooks.installRuntimeSettlement).not.toHaveBeenCalled();
        expect(session.recoveryRequired).toBe(phase === "settlement");
      } finally {
        setTrust(true);
      }
    }
  );

  it.each(["duckdb", "polars"] as const)(
    "blocks untrusted SQL query preview and draft apply for %s",
    async (backend) => {
      const sqlStep: TransformStep = {
        id: "sql",
        kind: "sqlQuery",
        params: { query: "SELECT * FROM df" }
      };
      const delegate = bridge(requestMock(async () => stepPreviewResponse(0, sqlStep)));
      const session = runtimeSession(delegate, {
        metadata: metadata({ backend, draftStep: sqlStep })
      });
      const exec = runtimeExecutor();
      const trustDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, "isTrusted");
      try {
        Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, writable: true, value: false });
        await expect(
          exec.execute(session, { ...previewRequest(), step: sqlStep }, undefined, hooks())
        ).resolves.toMatchObject({
          kind: "error",
          code: "workspace_untrusted",
          message: "Trust this workspace before running a SQL query.",
          sessionId: "public-session"
        });
        await expect(
          exec.execute(session, mutationRequest("applyDraft", 0), undefined, hooks())
        ).resolves.toMatchObject({
          kind: "error",
          code: "workspace_untrusted",
          message: "Trust this workspace before running a SQL query.",
          sessionId: "public-session"
        });
        expect(delegate.request).not.toHaveBeenCalled();
      } finally {
        if (trustDescriptor) Object.defineProperty(vscode.workspace, "isTrusted", trustDescriptor);
        else Reflect.deleteProperty(vscode.workspace as unknown as { isTrusted?: unknown }, "isTrusted");
      }
    }
  );

  it("rejects stale queued work before runtime dispatch", async () => {
    const request = statsRequest(0);
    const executor = runtimeExecutor();
    const delegate = bridge(vi.fn());
    const stale = runtimeSession(delegate, { publicRevision: 1 });

    await expect(executor.execute(stale, request, undefined, hooks())).resolves.toMatchObject({
      kind: "error",
      code: "stale_request"
    });
    expect(delegate.request).not.toHaveBeenCalled();
  });

  it("restores a previously ambiguous mutation before dispatch or fails closed", async () => {
    const request = statsRequest(0);
    const response = datasetStatsResponse();
    const delegate = bridge(requestMock(async () => response));
    const failedSession = runtimeSession(delegate, { recoveryRequired: true });
    const failedHooks = hooks({ replay: vi.fn(async () => false) });
    const executor = runtimeExecutor();

    await expect(executor.execute(failedSession, request, undefined, failedHooks)).resolves.toMatchObject({
      kind: "error",
      code: "runtime_recovery_failed"
    });
    expect(delegate.request).not.toHaveBeenCalled();

    const recoveredSession = runtimeSession(delegate, { recoveryRequired: true });
    const recoveredHooks = hooks({ replay: vi.fn(async () => true) });
    await expect(executor.execute(recoveredSession, request, undefined, recoveredHooks)).resolves.toMatchObject({
      kind: "datasetStats",
      revision: 0
    });
    expect(recoveredSession.recoveryRequired).toBe(false);
    expect(recoveredHooks.replay).toHaveBeenCalledWith({ priority: "interactive" }, undefined);
  });

  it("stops initial mutation recovery for an interactive profile when a newer page is admitted", async () => {
    const delegate = bridge(vi.fn());
    const session = runtimeSession(delegate, {
      recoveryRequired: true,
      activeViewContextId: "view",
      latestRequestedViewContextId: "view"
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const heldReplay = new Promise<void>((resolve) => {
      release = resolve;
    });
    let canPublish: (() => boolean) | undefined;
    const replay: RuntimeRequestHooks["replay"] = vi.fn(async (_options, isStillCurrent) => {
      canPublish = isStillCurrent;
      entered();
      await heldReplay;
      return isStillCurrent?.() ?? true;
    });
    const work = runtimeExecutor().execute(
      session,
      statsRequest(0),
      { priority: "interactive", viewContextId: "view" },
      hooks({ replay })
    );
    await started;
    expect(canPublish?.()).toBe(true);
    // Coordinator admission updates these before the newer page can await its own recovery.
    session.latestRequestedPageRequestId = "new-page";
    session.latestRequestedViewContextId = "new-view";
    expect(canPublish?.()).toBe(false);
    release();
    await expect(work).resolves.toMatchObject({ kind: "error", code: "stale_response", sessionId: "public-session" });
    expect(delegate.request).not.toHaveBeenCalled();
    expect(session.recoveryRequired).toBe(true);
    expect(session.runtimeId).toBe("runtime-session");
  });

  it.each(["settlement", "recovery", "unknown-session"] as const)(
    "captures the confirmed view only at actual previewStep dispatch after %s",
    async (phase) => {
      const acceptedFilter: FilterModel = {
        filters: [],
        sort: [{ column: "value", direction: "desc", nulls: "last" }]
      };
      const delegate = bridge(
        requestMock(async (request) => ({
          kind: "error",
          code: "unknown_session",
          message: "Unknown session.",
          recoverable: true,
          sessionId: runtimeSessionId(request),
          ...("viewRequestId" in request ? { viewRequestId: request.viewRequestId } : {})
        }))
      );
      const session = runtimeSession(delegate, {
        metadata: metadata({ backend: "polars" }),
        viewChangeEpoch: 1,
        recoveryRequired: phase === "recovery"
      });
      const updateView = (): void => {
        session.metadata = { ...session.metadata, filterModel: acceptedFilter };
        session.viewChangeEpoch = 7;
      };
      const requestHooks = hooks({
        waitForRuntimeSettlement: vi.fn(async () => {
          if (phase === "settlement") updateView();
        }),
        replay: vi.fn(async () => {
          updateView();
          return true;
        }),
        replayAfterRuntimeLoss: vi.fn(async () => {
          if (phase !== "unknown-session") return false;
          replaceRuntime(session);
          updateView();
          return true;
        })
      });
      const options = {
        timeoutMs: 17,
        confirmedView: { filterModel: emptyFilter, viewChangeEpoch: 99 }
      };
      const request = previewRequest();
      await runtimeExecutor().execute(session, request, options, requestHooks);
      const calls = vi.mocked(delegate.request).mock.calls;
      expect(calls).toHaveLength(phase === "unknown-session" ? 2 : 1);
      expect(calls.at(-1)?.[1]).toMatchObject({
        timeoutMs: 17,
        confirmedView: { filterModel: acceptedFilter, viewChangeEpoch: 7 }
      });
      if (phase === "unknown-session")
        expect(calls[0]?.[1]?.confirmedView).toEqual({ filterModel: emptyFilter, viewChangeEpoch: 1 });
      expect(options.confirmedView.viewChangeEpoch).toBe(99);
    }
  );

  it.each(["polars", "r"] as const)("leaves confirmed-view options absent on unrelated %s reads", async (kind) => {
    const delegate = bridge(
      requestMock(async (request) => ({
        kind: "error",
        code: "runtime_error",
        message: "Read refused.",
        recoverable: true,
        sessionId: runtimeSessionId(request)
      }))
    );
    const session = runtimeSession(delegate, {
      metadata: metadata({ backend: kind })
    });
    const options = { timeoutMs: 17 };
    const request = pageRequest("ordinary-page", 0);
    await runtimeExecutor().execute(session, request, options, hooks());
    expect(delegate.request).toHaveBeenCalledTimes(1);
    expect(vi.mocked(delegate.request).mock.calls[0]?.[1]).toEqual(options);
  });

  it.each([false, true])(
    "commits the same Preview base sent to the runtime after view recovery: %s",
    async (recover) => {
      const originalFilter: FilterModel = {
        filters: [],
        sort: [{ column: "value", direction: "desc", nulls: "last" }]
      };
      const originalSchema = metadata().schema;
      const recoveredSchema = [...originalSchema];
      let calls = 0;
      const delegate = bridge(
        requestMock(async (request, options) => {
          if (request.kind !== "previewStep") throw new Error("Expected Preview.");
          calls += 1;
          if (recover && calls === 1)
            return {
              kind: "error",
              code: "unknown_session",
              message: "Lost runtime.",
              recoverable: true,
              sessionId: request.sessionId
            };
          const filterModel = options?.confirmedView?.filterModel;
          if (!filterModel) throw new Error("Expected the dispatch-owned confirmed view.");
          const next = metadata({
            sessionId: request.sessionId,
            revision: 1,
            draftStep: step,
            filterModel,
            schema: [...originalSchema]
          });
          return {
            ...stepPreviewResponse(1, step, request.sessionId),
            metadata: next,
            page: {
              ...pageResponse({ ...pageRequest("preview-page", 1), limit: request.limit, filterModel }, next).page,
              totalRows: 10
            }
          };
        })
      );
      const session = runtimeSession(delegate, {
        metadata: metadata({ filterModel: originalFilter, schema: originalSchema }),
        viewChangeEpoch: 3
      });
      const requestHooks = hooks({
        replayAfterRuntimeLoss: vi.fn(async () => {
          replaceRuntime(session);
          session.metadata = { ...session.metadata, filterModel: emptyFilter, schema: recoveredSchema };
          session.viewChangeEpoch = 4;
          return true;
        })
      });
      const expectedFilter = recover ? emptyFilter : originalFilter;
      await expect(
        runtimeExecutor().execute(session, previewRequest(), undefined, requestHooks)
      ).resolves.toMatchObject({ kind: "stepPreview", metadata: { filterModel: expectedFilter } });
      expect(session.draftBaseView).toEqual({
        filterModel: expectedFilter,
        schema: recover ? recoveredSchema : originalSchema,
        viewChangeEpoch: recover ? 4 : 3
      });
      expect(session.draftBaseView?.schema).toBe(recover ? recoveredSchema : originalSchema);
      expect(session.draftBaseView?.schema).not.toBe(session.metadata.schema);
      expect(delegate.request).toHaveBeenCalledTimes(recover ? 2 : 1);
    }
  );

  it("records detached and thrown mutation ambiguity without replaying it", async () => {
    const request = previewRequest();
    const settlement = Promise.resolve();
    const detached = new DetachedBridgeRequestError("host deadline", "timeout", true, settlement);
    const detachedSession = runtimeSession(bridge(requestMock(async () => Promise.reject(detached))));
    const detachedHooks = hooks();
    const executor = runtimeExecutor();

    await expect(executor.execute(detachedSession, request, undefined, detachedHooks)).rejects.toBe(detached);
    expect(detachedSession.recoveryRequired).toBe(true);
    expect(detachedHooks.installRuntimeSettlement).toHaveBeenCalledWith(settlement);
    expect(detachedHooks.replayAfterRuntimeLoss).not.toHaveBeenCalled();

    const transportError = new Error("connection lost");
    const thrownSession = runtimeSession(bridge(requestMock(async () => Promise.reject(transportError))));
    const thrownHooks = hooks();
    await expect(executor.execute(thrownSession, request, undefined, thrownHooks)).rejects.toBe(transportError);
    expect(thrownSession.recoveryRequired).toBe(true);
    expect(thrownHooks.replayAfterRuntimeLoss).not.toHaveBeenCalled();
  });

  it("replays an idempotent runnable-script request after transport loss", async () => {
    const request: SessionBoundRequest = { kind: "generateRunnableScript", sessionId: "public-session", revision: 0 };
    const calls: OpenWranglerRequest[] = [];
    const session = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => {
          calls.push(runtimeRequest);
          if (calls.length === 1) throw new Error("transport lost");
          return { kind: "runnableScript", revision: 0, code: "clean_data <- function(df) df\n" };
        })
      )
    );
    const replay = vi.fn(async () => {
      replaceRuntime(session);
      return true;
    });

    await expect(
      runtimeExecutor().execute(session, request, undefined, hooks({ replayAfterRuntimeLoss: replay }))
    ).resolves.toMatchObject({ kind: "runnableScript", revision: 0, code: "clean_data <- function(df) df\n" });
    expect(replay).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(2);
  });

  it("replays and reissues an idempotent read after transport loss", async () => {
    const request = statsRequest(0);
    const calls: OpenWranglerRequest[] = [];
    const session = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => {
          calls.push(runtimeRequest);
          if (calls.length === 1) throw new Error("transport lost");
          return datasetStatsResponse();
        })
      ),
      { activeViewContextId: "view", latestRequestedViewContextId: "view" }
    );
    const replay = vi.fn(async () => {
      replaceRuntime(session);
      return true;
    });
    const requestHooks = hooks({ replayAfterRuntimeLoss: replay });

    await expect(
      runtimeExecutor().execute(session, request, { viewContextId: "view" }, requestHooks)
    ).resolves.toMatchObject({ kind: "datasetStats", revision: 0 });
    expect(calls.map((candidate) => ("sessionId" in candidate ? candidate.sessionId : undefined))).toEqual([
      "runtime-session",
      "runtime-2"
    ]);
    expect(replay).toHaveBeenCalledWith(
      "runtime-session",
      { priority: "interactive", viewContextId: "view" },
      undefined,
      expect.any(Function)
    );
  });

  it("replays an exact current unknown-session response and rejects a miscorrelated one", async () => {
    const request = statsRequest(0);
    let calls = 0;
    const session = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => {
          calls += 1;
          if (calls === 1) {
            return {
              kind: "error",
              code: "unknown_session",
              message: "Unknown session",
              recoverable: true,
              sessionId: runtimeSessionId(runtimeRequest),
              viewRequestId: request.viewRequestId
            };
          }
          return datasetStatsResponse();
        })
      ),
      { activeViewContextId: "view", latestRequestedViewContextId: "view" }
    );
    const replay = vi.fn(async () => {
      replaceRuntime(session);
      return true;
    });
    const requestHooks = hooks({ replayAfterRuntimeLoss: replay });

    await expect(
      runtimeExecutor().execute(session, request, { priority: "background", viewContextId: "view" }, requestHooks)
    ).resolves.toMatchObject({ kind: "datasetStats" });
    expect(replay).toHaveBeenCalledOnce();

    const mismatched = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => ({
          kind: "error",
          code: "unknown_session",
          message: "Unknown session",
          recoverable: true,
          sessionId: runtimeSessionId(runtimeRequest),
          viewRequestId: "wrong-view"
        }))
      ),
      { activeViewContextId: "view", latestRequestedViewContextId: "view" }
    );
    const mismatchedHooks = hooks();
    await expect(
      runtimeExecutor().execute(mismatched, request, { priority: "background", viewContextId: "view" }, mismatchedHooks)
    ).resolves.toMatchObject({ kind: "error", code: "invalid_runtime_response" });
    expect(mismatchedHooks.replayAfterRuntimeLoss).not.toHaveBeenCalled();
  });

  it("returns the exact Native-R kernel-change error after replay and serves the next page from the replacement", async () => {
    const lostRequest = pageRequest("r-kernel-lost", 0);
    const recoveredRequest = pageRequest("r-kernel-recovered", 0);
    const runtimeCalls: OpenWranglerRequest[] = [];
    const draftStep: TransformStep = {
      ...step,
      id: "draft-round",
      params: { column: { id: "c:value", name: "value" }, decimals: 2 }
    };
    const session = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => {
          runtimeCalls.push(runtimeRequest);
          if (runtimeSessionId(runtimeRequest) === "runtime-session") {
            return {
              kind: "error",
              code: "r_kernel_changed",
              message: "The selected R notebook kernel changed.",
              recoverable: true,
              sessionId: runtimeSessionId(runtimeRequest),
              viewRequestId: lostRequest.viewRequestId
            };
          }
          if (runtimeRequest.kind !== "getPage") throw new Error("Expected the next request to be a page read.");
          return pageResponse(runtimeRequest, session.metadata);
        })
      ),
      {
        metadata: metadata({ backend: "r", steps: [step], draftStep }),
        code: "# confirmed generated R code",
        latestRequestedPageRequestId: lostRequest.viewRequestId,
        activeViewContextId: "view",
        latestRequestedViewContextId: "view"
      }
    );
    session.viewState = {
      ...session.viewState,
      selectedColumnId: "c:value",
      columnWidths: new Map([["c:value", 240]]),
      viewport: { firstVisibleRow: 3, scrollLeft: 17 }
    };
    const readConfirmedPublicState = () => ({
      publicId: session.publicId,
      publicRevision: session.publicRevision,
      steps: session.metadata.steps,
      draftStep: session.metadata.draftStep,
      code: session.code,
      viewState: session.viewState
    });
    const confirmedPublicState = readConfirmedPublicState();
    const replay = vi.fn(async (_id, _options, requiredSchema, isStillCurrent) => {
      expect(requiredSchema).toEqual(schema);
      expect(isStillCurrent?.()).toBe(true);
      replaceRuntime(session);
      return true;
    });

    const requestHooks = hooks({ replayAfterRuntimeLoss: replay });
    await expect(
      runtimeExecutor().execute(session, lostRequest, { viewContextId: "view" }, requestHooks)
    ).resolves.toEqual({
      kind: "error",
      code: "r_kernel_changed",
      message: "The selected R notebook kernel changed.",
      recoverable: true,
      sessionId: "public-session",
      viewRequestId: "r-kernel-lost"
    });
    expect(replay).toHaveBeenCalledWith(
      "runtime-session",
      { priority: "interactive", viewContextId: "view" },
      schema,
      expect.any(Function)
    );
    expect(runtimeCalls.map(runtimeSessionId)).toEqual(["runtime-session"]);
    expect(readConfirmedPublicState()).toEqual(confirmedPublicState);
    expect(session.runtimeId).toBe("runtime-2");

    session.latestRequestedPageRequestId = recoveredRequest.viewRequestId;
    await expect(
      runtimeExecutor().execute(session, recoveredRequest, { viewContextId: "view" }, requestHooks)
    ).resolves.toMatchObject({
      kind: "page",
      viewRequestId: "r-kernel-recovered",
      metadata: { sessionId: "public-session" }
    });
    expect(runtimeCalls.map(runtimeSessionId)).toEqual(["runtime-session", "runtime-2"]);
    expect(replay).toHaveBeenCalledOnce();
    expect(readConfirmedPublicState()).toEqual(confirmedPublicState);
  });

  it.each(["previewStep", "applyDraft", "discardDraft", "undoStep"] as const)(
    "recovers an exact Native-R %s kernel change without retrying the mutation",
    async (kind) => {
      const mutation = mutationRequest(kind, 3);
      const nextPage = pageRequest(`after-${kind}-recovery`, 3);
      const runtimeCalls: OpenWranglerRequest[] = [];
      const draftStep: TransformStep = { ...step, id: "confirmed-draft" };
      const session = runtimeSession(
        bridge(
          requestMock(async (runtimeRequest) => {
            runtimeCalls.push(runtimeRequest);
            if (runtimeSessionId(runtimeRequest) === "runtime-session") {
              return {
                kind: "error",
                code: "r_kernel_changed",
                message: `The selected R notebook kernel changed during ${kind}.`,
                recoverable: true,
                sessionId: "runtime-session"
              };
            }
            if (runtimeRequest.kind !== "getPage") throw new Error("The failed mutation must not be retried.");
            return pageResponse(runtimeRequest, session.metadata);
          })
        ),
        {
          publicRevision: 3,
          runtimeRevision: 3,
          metadata: metadata({ backend: "r", revision: 3, steps: [step], draftStep }),
          code: "# confirmed generated R code",
          latestRequestedPageRequestId: nextPage.viewRequestId
        }
      );
      const confirmed = {
        publicId: session.publicId,
        publicRevision: session.publicRevision,
        steps: session.metadata.steps,
        draftStep: session.metadata.draftStep,
        code: session.code,
        viewState: session.viewState
      };
      const replay = vi.fn(async (_id, _options, requiredSchema, isStillCurrent) => {
        expect(requiredSchema).toEqual(schema);
        expect(isStillCurrent?.()).toBe(true);
        replaceRuntime(session);
        return true;
      });
      const requestHooks = hooks({ replayAfterRuntimeLoss: replay });

      await expect(runtimeExecutor().execute(session, mutation, undefined, requestHooks)).resolves.toEqual({
        kind: "error",
        code: "r_kernel_changed",
        message: `The selected R notebook kernel changed during ${kind}.`,
        recoverable: true,
        sessionId: "public-session"
      });
      expect(runtimeCalls).toHaveLength(1);
      expect(runtimeCalls[0]).toMatchObject({ kind, sessionId: "runtime-session", revision: 3 });
      expect(replay).toHaveBeenCalledOnce();
      expect({
        publicId: session.publicId,
        publicRevision: session.publicRevision,
        steps: session.metadata.steps,
        draftStep: session.metadata.draftStep,
        code: session.code,
        viewState: session.viewState
      }).toEqual(confirmed);

      await expect(runtimeExecutor().execute(session, nextPage, undefined, requestHooks)).resolves.toMatchObject({
        kind: "page",
        viewRequestId: nextPage.viewRequestId,
        metadata: { sessionId: "public-session" }
      });
      expect(runtimeCalls).toHaveLength(2);
      expect(runtimeCalls[1]).toMatchObject({ kind: "getPage", sessionId: "runtime-2" });
      expect(replay).toHaveBeenCalledOnce();
    }
  );

  it("rejects malformed or unrelated kernel-change errors without replay", async () => {
    const request = statsRequest(0);
    const cases: Array<{ label: string; response: OpenWranglerResponse; expectedCode: string }> = [
      {
        label: "nonrecoverable",
        response: {
          kind: "error",
          code: "r_kernel_changed",
          message: "The selected R notebook kernel changed.",
          recoverable: false,
          sessionId: "runtime-session",
          viewRequestId: request.viewRequestId
        },
        expectedCode: "r_kernel_changed"
      },
      {
        label: "missing session",
        response: {
          kind: "error",
          code: "r_kernel_changed",
          message: "The selected R notebook kernel changed.",
          recoverable: true,
          viewRequestId: request.viewRequestId
        },
        expectedCode: "r_kernel_changed"
      },
      {
        label: "wrong session",
        response: {
          kind: "error",
          code: "r_kernel_changed",
          message: "The selected R notebook kernel changed.",
          recoverable: true,
          sessionId: "other-runtime",
          viewRequestId: request.viewRequestId
        },
        expectedCode: "invalid_runtime_response"
      },
      {
        label: "wrong view",
        response: {
          kind: "error",
          code: "r_kernel_changed",
          message: "The selected R notebook kernel changed.",
          recoverable: true,
          sessionId: "runtime-session",
          viewRequestId: "wrong-view"
        },
        expectedCode: "invalid_runtime_response"
      },
      {
        label: "unrelated error",
        response: {
          kind: "error",
          code: "engine_error",
          message: "An unrelated engine error.",
          recoverable: true,
          sessionId: "runtime-session",
          viewRequestId: request.viewRequestId
        },
        expectedCode: "engine_error"
      }
    ];
    for (const testCase of cases) {
      const replay = vi.fn(async () => true);
      const session = runtimeSession(bridge(requestMock(async () => testCase.response)), {
        metadata: metadata({ backend: "r" }),
        activeViewContextId: "view",
        latestRequestedViewContextId: "view"
      });
      await expect(
        runtimeExecutor().execute(
          session,
          request,
          { viewContextId: "view" },
          hooks({ replayAfterRuntimeLoss: replay })
        )
      ).resolves.toMatchObject({ kind: "error", code: testCase.expectedCode });
      expect(replay, testCase.label).not.toHaveBeenCalled();
    }

    const nonRReplay = vi.fn(async () => true);
    const nonRSession = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => ({
          kind: "error",
          code: "r_kernel_changed",
          message: "The selected R notebook kernel changed.",
          recoverable: true,
          sessionId: runtimeSessionId(runtimeRequest),
          viewRequestId: request.viewRequestId
        }))
      ),
      { activeViewContextId: "view", latestRequestedViewContextId: "view" }
    );
    await expect(
      runtimeExecutor().execute(
        nonRSession,
        request,
        { viewContextId: "view" },
        hooks({ replayAfterRuntimeLoss: nonRReplay })
      )
    ).resolves.toMatchObject({ kind: "error", code: "r_kernel_changed" });
    expect(nonRReplay).not.toHaveBeenCalled();
  });

  it("returns the exact kernel-change error when replay fails without reissuing the read", async () => {
    const request = statsRequest(0);
    const delegate = bridge(
      requestMock(async (runtimeRequest) => ({
        kind: "error",
        code: "r_kernel_changed",
        message: "The selected R notebook kernel changed.",
        recoverable: true,
        sessionId: runtimeSessionId(runtimeRequest),
        viewRequestId: request.viewRequestId
      }))
    );
    const replay = vi.fn(async () => false);
    const session = runtimeSession(delegate, {
      metadata: metadata({ backend: "r", steps: [step] }),
      code: "# unchanged",
      activeViewContextId: "view",
      latestRequestedViewContextId: "view"
    });
    const previous = {
      publicId: session.publicId,
      publicRevision: session.publicRevision,
      runtimeId: session.runtimeId,
      runtimeRevision: session.runtimeRevision,
      metadata: session.metadata,
      code: session.code,
      viewState: session.viewState
    };

    await expect(
      runtimeExecutor().execute(session, request, { viewContextId: "view" }, hooks({ replayAfterRuntimeLoss: replay }))
    ).resolves.toMatchObject({ kind: "error", code: "r_kernel_changed", sessionId: "public-session" });
    expect(replay).toHaveBeenCalledOnce();
    expect(delegate.request).toHaveBeenCalledOnce();
    expect(session).toMatchObject(previous);
  });

  it("does not replay a kernel change for a cancelled, superseded, unavailable, or closing owner", async () => {
    const request = statsRequest(0);
    for (const state of ["cancelled", "superseded", "unavailable", "closing"] as const) {
      const cancelled = state === "cancelled";
      const scheduler = schedulerStub(() => cancelled);
      const session = runtimeSession(
        bridge(
          requestMock(async (runtimeRequest) => {
            if (state === "superseded") {
              session.activeViewContextId = "new-view";
              session.latestRequestedViewContextId = "new-view";
            }
            return {
              kind: "error",
              code: "r_kernel_changed",
              message: "The selected R notebook kernel changed.",
              recoverable: true,
              sessionId: runtimeSessionId(runtimeRequest),
              viewRequestId: request.viewRequestId
            };
          })
        ),
        {
          metadata: metadata({ backend: "r" }),
          scheduler,
          closing: state === "closing",
          activeViewContextId: "view",
          latestRequestedViewContextId: "view"
        }
      );
      const delegate = session.delegate;
      const replay = vi.fn(async () => true);
      const requestHooks = hooks({
        isCoordinatorAvailable: vi.fn(() => state !== "unavailable"),
        replayAfterRuntimeLoss: replay
      });
      const response = await runtimeExecutor().execute(
        session,
        request,
        { priority: "background", viewContextId: "view" },
        requestHooks
      );
      if (state === "cancelled" || state === "superseded") {
        expect(response).toMatchObject({
          kind: "error",
          code: "stale_response",
          message: "Ignored a cancelled or superseded read before runtime dispatch or recovery."
        });
      } else {
        expect(response).toMatchObject({ kind: "error", code: "r_kernel_changed" });
      }
      expect(replay, state).not.toHaveBeenCalled();
      expect(delegate.request, state).toHaveBeenCalledOnce();
    }
  });

  it("does not recover a kernel change when the host cancellation token is already cancelled", async () => {
    const request = statsRequest(0);
    const replay = vi.fn(async () => true);
    const delegate = bridge(
      requestMock(async (runtimeRequest) => ({
        kind: "error",
        code: "r_kernel_changed",
        message: "The selected R notebook kernel changed.",
        recoverable: true,
        sessionId: runtimeSessionId(runtimeRequest),
        viewRequestId: request.viewRequestId
      }))
    );
    const session = runtimeSession(delegate, {
      metadata: metadata({ backend: "r" }),
      activeViewContextId: "view",
      latestRequestedViewContextId: "view"
    });

    await expect(
      runtimeExecutor().execute(
        session,
        request,
        { viewContextId: "view", cancellation: cancellationToken(true) },
        hooks({ replayAfterRuntimeLoss: replay })
      )
    ).resolves.toMatchObject({ kind: "error", code: "stale_response" });
    expect(delegate.request).toHaveBeenCalledOnce();
    expect(replay).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "cleared",
      supersede: (_session: RuntimeRequestSession, _request: Extract<SessionBoundRequest, { kind: "inspectStep" }>) =>
        undefined
    },
    {
      label: "replaced",
      supersede: (session: RuntimeRequestSession, request: Extract<SessionBoundRequest, { kind: "inspectStep" }>) => {
        const replacement = { ...request, stepId: "newer-inspection" };
        session.latestStepInspectionKey = stepInspectionKey(replacement);
        return session.latestStepInspectionKey;
      }
    }
  ])("does not recover a Native-R inspectStep after it is $label", async ({ supersede }) => {
    const request = inspectRequest();
    const session = runtimeSession(bridge(vi.fn()), {
      metadata: metadata({ backend: "r", steps: [step] }),
      latestStepInspectionKey: stepInspectionKey(request)
    });
    const delegate = bridge(
      requestMock(async (runtimeRequest) => {
        session.latestStepInspectionKey = supersede(session, request);
        return {
          kind: "error",
          code: "r_kernel_changed",
          message: "The selected R notebook kernel changed during inspection.",
          recoverable: true,
          sessionId: runtimeSessionId(runtimeRequest)
        };
      })
    );
    session.delegate = delegate;
    const replay = vi.fn(async () => {
      replaceRuntime(session);
      return true;
    });
    const requestHooks = hooks({ replayAfterRuntimeLoss: replay });

    await expect(runtimeExecutor().execute(session, request, undefined, requestHooks)).resolves.toMatchObject({
      kind: "error",
      code: "stale_response",
      sessionId: "public-session"
    });
    expect(delegate.request).toHaveBeenCalledOnce();
    expect(replay).not.toHaveBeenCalled();
    expect(session.runtimeId).toBe("runtime-session");
    expect(session.stepInspection).toBeUndefined();
    expect(requestHooks.responseCallbacks.publishInspection).not.toHaveBeenCalled();
  });

  it("discards Native-R recovery when host cancellation arrives before publication", async () => {
    const request = statsRequest(0);
    const cancellation = cancellationToken(false);
    const delegate = bridge(
      requestMock(async (runtimeRequest) => ({
        kind: "error",
        code: "r_kernel_changed",
        message: "The selected R notebook kernel changed.",
        recoverable: true,
        sessionId: runtimeSessionId(runtimeRequest),
        viewRequestId: request.viewRequestId
      }))
    );
    const session = runtimeSession(delegate, {
      metadata: metadata({ backend: "r" }),
      activeViewContextId: "view",
      latestRequestedViewContextId: "view"
    });
    const replay = vi.fn(async (_id, _options, _schema, isStillCurrent) => {
      expect(isStillCurrent?.()).toBe(true);
      cancellation.isCancellationRequested = true;
      expect(isStillCurrent?.()).toBe(false);
      return false;
    });

    await expect(
      runtimeExecutor().execute(
        session,
        request,
        { viewContextId: "view", cancellation },
        hooks({ replayAfterRuntimeLoss: replay })
      )
    ).resolves.toMatchObject({ kind: "error", code: "stale_response" });
    expect(delegate.request).toHaveBeenCalledOnce();
    expect(replay).toHaveBeenCalledOnce();
    expect(session.runtimeId).toBe("runtime-session");
  });

  it.each(
    (["getSummary", "getDatasetStats"] as const).flatMap((kind) =>
      (["transport-error", "unknown-session"] as const).flatMap((failure) =>
        (["superseded", "cancelled"] as const).map((state) => ({ kind, failure, state }))
      )
    )
  )("does not recover a held interactive $kind after $state ($failure)", async ({ kind, failure, state }) => {
    let release!: (response: OpenWranglerResponse) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<OpenWranglerResponse>((resolve, fail) => {
      release = resolve;
      reject = fail;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let cancelled = false;
    const delegate = bridge(
      requestMock(async (request) => {
        if (request.kind === "getPage") return pageResponse(request, session.metadata);
        entered();
        return pending;
      })
    );
    const session = runtimeSession(delegate, {
      scheduler: schedulerStub(() => cancelled),
      activeViewContextId: "view",
      latestRequestedViewContextId: "view"
    });
    const request: SessionBoundRequest =
      kind === "getSummary" ? { ...statsRequest(0), kind, columnIds: ["c:value"] } : statsRequest(0);
    const requestHooks = hooks({
      replayAfterRuntimeLoss: vi.fn(async () => {
        replaceRuntime(session);
        return true;
      })
    });
    const executor = runtimeExecutor();
    const work = executor.execute(session, request, { priority: "interactive", viewContextId: "view" }, requestHooks);
    await started;
    if (state === "cancelled") cancelled = true;
    else {
      session.activeViewContextId = "new-view";
      session.latestRequestedViewContextId = "new-view";
      session.latestRequestedPageRequestId = "new-page";
      const page = pageRequest("new-page", 0);
      page.filterModel = { filters: [], sort: [{ column: "value", direction: "desc", nulls: "last" }] };
      await expect(executor.execute(session, page, { viewContextId: "new-view" }, requestHooks)).resolves.toMatchObject(
        { kind: "page" }
      );
      expect(session.metadata.filterModel).toEqual(page.filterModel);
    }
    const confirmedView = session.metadata.filterModel;
    const failureError = new Error("Original profile transport failed.");
    if (failure === "transport-error") reject(failureError);
    else
      release({
        kind: "error",
        code: "unknown_session",
        message: "Unknown session",
        recoverable: true,
        sessionId: "runtime-session",
        viewRequestId: request.viewRequestId
      });
    if (state === "cancelled" && failure === "transport-error") await expect(work).rejects.toBe(failureError);
    else
      await expect(work).resolves.toMatchObject({
        kind: "error",
        code: state === "superseded" ? "stale_response" : "unknown_session",
        sessionId: "public-session"
      });
    expect(requestHooks.replayAfterRuntimeLoss).not.toHaveBeenCalled();
    expect(delegate.request).toHaveBeenCalledTimes(state === "superseded" ? 2 : 1);
    expect(session.runtimeId).toBe("runtime-session");
    expect(session.metadata.filterModel).toBe(confirmedView);
  });

  it.each(
    (["background", "interactive"] as const).flatMap((priority) =>
      (["unknown-session", "transport-error"] as const).flatMap((failure) => [
        { priority, failure, label: "cancelled", cancel: true, expectedCode: "unknown_session" },
        { priority, failure, label: "superseded", cancel: false, expectedCode: "stale_response" }
      ])
    )
  )(
    "guards $priority replay publication and reissue after $label ($failure)",
    async ({ priority, failure, cancel, expectedCode }) => {
      const request = statsRequest(0);
      let runtimeCalls = 0;
      let cancelled = false;
      const failureError = new Error("Original profile transport failed.");
      const session = runtimeSession(
        bridge(
          requestMock(async (runtimeRequest) => {
            if (runtimeRequest.kind === "getPage") return pageResponse(runtimeRequest, session.metadata);
            runtimeCalls += 1;
            if (failure === "transport-error") throw failureError;
            return {
              kind: "error",
              code: "unknown_session",
              message: "Unknown session",
              recoverable: true,
              sessionId: runtimeSessionId(runtimeRequest),
              viewRequestId: request.viewRequestId
            };
          })
        ),
        { scheduler: schedulerStub(() => cancelled), activeViewContextId: "view", latestRequestedViewContextId: "view" }
      );
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const heldReplay = new Promise<void>((resolve) => {
        release = resolve;
      });
      let canPublish: (() => boolean) | undefined;
      const replay: RuntimeRequestHooks["replayAfterRuntimeLoss"] = vi.fn(
        async (_failed, _options, _schema, isStillCurrent) => {
          canPublish = isStillCurrent;
          entered();
          await heldReplay;
          // Even a replay owner reporting success cannot authorize a stale reissue.
          return true;
        }
      );
      const executor = runtimeExecutor();
      const requestHooks = hooks({ replayAfterRuntimeLoss: replay });
      const work = executor.execute(session, request, { priority, viewContextId: "view" }, requestHooks);
      await started;
      expect(canPublish).toBeTypeOf("function");
      expect(canPublish?.()).toBe(true);
      if (cancel) cancelled = true;
      else {
        session.activeViewContextId = "new-view";
        session.latestRequestedViewContextId = "new-view";
        session.latestRequestedPageRequestId = "new-page";
        await expect(
          executor.execute(session, pageRequest("new-page", 0), { viewContextId: "new-view" }, requestHooks)
        ).resolves.toMatchObject({ kind: "page" });
      }
      expect(canPublish?.()).toBe(false);
      release();
      if (cancel && failure === "transport-error") await expect(work).rejects.toBe(failureError);
      else
        await expect(work).resolves.toMatchObject({ kind: "error", code: expectedCode, sessionId: "public-session" });
      expect(runtimeCalls).toBe(1);
      expect(session.runtimeId).toBe("runtime-session");
    }
  );

  it("rebinds an exact current invalidated live page with exact-kernel and schema guards", async () => {
    const request = pageRequest("page", 0);
    let calls = 0;
    const session = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => {
          calls += 1;
          if (calls === 1) {
            return {
              kind: "error",
              code: "live_source_invalidated",
              message: "The live source changed.",
              recoverable: true,
              sessionId: runtimeSessionId(runtimeRequest),
              viewRequestId: request.viewRequestId
            };
          }
          if (runtimeRequest.kind !== "getPage") throw new Error("Expected a page reissue.");
          return pageResponse(runtimeRequest, session.metadata);
        })
      ),
      {
        latestRequestedPageRequestId: "page",
        activeViewContextId: "view",
        latestRequestedViewContextId: "view"
      }
    );
    const replay = vi.fn(async (_id, _options, requiredSchema, isStillCurrent) => {
      expect(requiredSchema).toEqual(schema);
      expect(isStillCurrent?.()).toBe(true);
      replaceRuntime(session);
      return true;
    });

    await expect(
      runtimeExecutor().execute(session, request, { viewContextId: "view" }, hooks({ replayAfterRuntimeLoss: replay }))
    ).resolves.toMatchObject({ kind: "page", metadata: { sessionId: "public-session" } });
    expect(replay).toHaveBeenCalledWith(
      "runtime-session",
      { priority: "interactive", requiredKernelSessionId: "runtime-session", viewContextId: "view" },
      schema,
      expect.any(Function)
    );
    expect(calls).toBe(2);
  });

  it("rejects an invalidated page or values request once its owner is stale", async () => {
    const page = pageRequest("stale-page", 0);
    const pageSession = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => ({
          kind: "error",
          code: "live_source_invalidated",
          message: "The live source changed.",
          recoverable: true,
          sessionId: runtimeSessionId(runtimeRequest),
          viewRequestId: page.viewRequestId
        }))
      ),
      { latestRequestedPageRequestId: "newer-page", latestRequestedViewContextId: "view" }
    );
    const pageHooks = hooks();
    await expect(
      runtimeExecutor().execute(pageSession, page, { viewContextId: "view" }, pageHooks)
    ).resolves.toMatchObject({ kind: "error", code: "stale_response" });
    expect(pageHooks.replayAfterRuntimeLoss).not.toHaveBeenCalled();

    const valuesRequest: SessionBoundRequest = {
      kind: "getColumnValues",
      sessionId: "public-session",
      revision: 0,
      viewRequestId: "values",
      column: "value",
      filterModel: emptyFilter,
      limit: 10
    };
    const valuesSession = runtimeSession(
      bridge(
        requestMock(async (runtimeRequest) => ({
          kind: "error",
          code: "live_source_invalidated",
          message: "The live source changed.",
          recoverable: true,
          sessionId: runtimeSessionId(runtimeRequest),
          viewRequestId: "values"
        }))
      ),
      {
        scheduler: schedulerStub(() => true),
        activeViewContextId: "view",
        latestRequestedViewContextId: "view"
      }
    );
    await expect(
      runtimeExecutor().execute(valuesSession, valuesRequest, { viewContextId: "view" }, hooks())
    ).resolves.toMatchObject({ kind: "error", code: "stale_response" });
  });

  it("suppresses a settled cancelled ephemeral page without cancelling a visible page", async () => {
    const clipboardRequest = pageRequest("clipboard-page", 0);
    let cancelled = false;
    const clipboardDispatch = requestMock(async () => {
      cancelled = true;
      return pageResponse(clipboardRequest, metadata());
    });
    const clipboardSession = runtimeSession(bridge(clipboardDispatch), {
      scheduler: schedulerStub(() => cancelled),
      activeViewContextId: "view",
      latestRequestedViewContextId: "view",
      latestRequestedPageRequestId: "visible-page"
    });

    await expect(
      runtimeExecutor().execute(
        clipboardSession,
        clipboardRequest,
        { viewContextId: "view", ephemeralPage: true },
        hooks()
      )
    ).resolves.toMatchObject({ kind: "error", code: "stale_response", viewRequestId: "clipboard-page" });
    expect(clipboardDispatch).toHaveBeenCalledOnce();

    const visibleRequest = pageRequest("visible-page", 0);
    const visibleSession = runtimeSession(bridge(requestMock(async () => pageResponse(visibleRequest, metadata()))), {
      scheduler: schedulerStub(() => true),
      activeViewContextId: "view",
      latestRequestedViewContextId: "view",
      latestRequestedPageRequestId: "visible-page"
    });
    await expect(
      runtimeExecutor().execute(visibleSession, visibleRequest, { viewContextId: "view" }, hooks())
    ).resolves.toMatchObject({ kind: "page", viewRequestId: "visible-page" });
  });

  it("rejects a response from a runtime replaced during dispatch", async () => {
    const request = statsRequest(0);
    const session = runtimeSession(
      bridge(
        requestMock(async () => {
          replaceRuntime(session);
          return datasetStatsResponse();
        })
      )
    );

    await expect(runtimeExecutor().execute(session, request, undefined, hooks())).resolves.toMatchObject({
      kind: "error",
      code: "stale_response"
    });
  });

  it("latches invalid mutation responses", async () => {
    const mutation = previewRequest();
    const mutationSession = runtimeSession(
      bridge(
        requestMock(async () => ({
          kind: "error",
          code: "engine_error",
          message: "wrong session",
          recoverable: true,
          sessionId: "other-runtime"
        }))
      )
    );

    await expect(runtimeExecutor().execute(mutationSession, mutation, undefined, hooks())).resolves.toMatchObject({
      kind: "error",
      code: "invalid_runtime_response"
    });
    expect(mutationSession.recoveryRequired).toBe(true);
  });

  it("routes terminal close through the coordinator-owned cleanup hook", async () => {
    const session = runtimeSession(bridge(vi.fn()));
    const request: SessionBoundRequest = { kind: "closeSession", sessionId: session.publicId, revision: 0 };
    const close = vi.fn(async () => ({ kind: "sessionClosed" as const, sessionId: session.publicId }));

    await expect(runtimeExecutor().execute(session, request, { timeoutMs: 17 }, hooks({ close }))).resolves.toEqual({
      kind: "sessionClosed",
      sessionId: session.publicId
    });
    expect(close).toHaveBeenCalledWith({ timeoutMs: 17 });
    expect(session.delegate.request).not.toHaveBeenCalled();
  });
});

function runtimeExecutor(): SessionRuntimeRequestExecutor {
  return new SessionRuntimeRequestExecutor(new SessionResponseCommitter(new SessionPersistenceStore()));
}

function runtimeSession(
  delegate: OpenWranglerBridge,
  overrides: Partial<RuntimeRequestSession> = {}
): RuntimeRequestSession {
  const confirmed = overrides.metadata ?? metadata();
  return {
    publicId: "public-session",
    publicRevision: 0,
    runtimeId: confirmed.sessionId,
    runtimeRevision: confirmed.revision,
    delegate,
    metadata: confirmed,
    code: "",
    viewState: initialViewingState(confirmed),
    openRequest: {
      kind: "openSession",
      source: { kind: "file", label: "sample.csv", path: "/workspace/sample.csv" },
      backend: confirmed.backend,
      mode: confirmed.mode,
      pageSize: 100,
      columnOffset: 0,
      columnLimit: 1
    },
    scheduler: schedulerStub(),
    closing: false,
    recoveryRequired: false,
    ...overrides
  };
}

function hooks(overrides: Partial<RuntimeRequestHooks> = {}): RuntimeRequestHooks {
  return {
    isCoordinatorAvailable: vi.fn(() => true),
    waitForRuntimeSettlement: vi.fn(async () => undefined),
    installRuntimeSettlement: vi.fn(),
    replay: vi.fn(async () => false),
    replayAfterRuntimeLoss: vi.fn(async () => false),
    close: vi.fn(async () => ({ kind: "sessionClosed" as const, sessionId: "public-session" })),
    responseCallbacks: { activate: vi.fn(), publishInspection: vi.fn() },
    ...overrides
  };
}

function schedulerStub(isCancelled: () => boolean = () => false): SessionRequestScheduler {
  return {
    isCancelled: vi.fn(isCancelled),
    cancelBackground: vi.fn()
  } as unknown as SessionRequestScheduler;
}

function bridge(request: OpenWranglerBridge["request"]): OpenWranglerBridge {
  return { request };
}

function requestMock(implementation: OpenWranglerBridge["request"]) {
  return vi.fn(implementation);
}

function runtimeSessionId(request: OpenWranglerRequest): string {
  if (!("sessionId" in request)) throw new Error(`Expected a session-bound request, received ${request.kind}.`);
  return request.sessionId;
}

function replaceRuntime(session: RuntimeRequestSession): void {
  session.runtimeId = "runtime-2";
  session.runtimeRevision = 0;
  session.metadata = { ...session.metadata, sessionId: "runtime-2", revision: 0 };
}

function metadata(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    protocolVersion: 5,
    sessionId: "runtime-session",
    revision: 0,
    backend: "polars",
    mode: "editing",
    source: { kind: "file", label: "sample.csv", path: "/workspace/sample.csv" },
    capabilities: {
      editable: true,
      lazy: true,
      cancel: true,
      exportCsv: true,
      exportParquet: true,
      notebookInsert: false
    },
    shape: { rows: 10, columns: 1 },
    filteredShape: { rows: 10, columns: 1 },
    schema,
    filterModel: emptyFilter,
    steps: [],
    ...overrides
  };
}

function statsRequest(revision: number): Extract<SessionBoundRequest, { kind: "getDatasetStats" }> {
  return {
    kind: "getDatasetStats",
    sessionId: "public-session",
    revision,
    viewRequestId: "stats",
    filterModel: emptyFilter
  };
}

function datasetStatsResponse(): Extract<OpenWranglerResponse, { kind: "datasetStats" }> {
  return {
    kind: "datasetStats",
    revision: 0,
    viewRequestId: "stats",
    stats: { missingCells: 0, missingRows: 0, duplicateRows: 0, missingValuesByColumn: [] }
  };
}

function pageRequest(viewRequestId: string, revision: number): Extract<SessionBoundRequest, { kind: "getPage" }> {
  return {
    kind: "getPage",
    sessionId: "public-session",
    revision,
    viewRequestId,
    offset: 0,
    limit: 100,
    columnOffset: 0,
    columnLimit: 1,
    filterModel: emptyFilter
  };
}

function inspectRequest(): Extract<SessionBoundRequest, { kind: "inspectStep" }> {
  return {
    kind: "inspectStep",
    sessionId: "public-session",
    revision: 0,
    stepId: step.id,
    offset: 0,
    limit: 10,
    columnOffset: 0,
    columnLimit: 1
  };
}

function pageResponse(
  request: Extract<OpenWranglerRequest, { kind: "getPage" }>,
  confirmed: SessionMetadata
): Extract<OpenWranglerResponse, { kind: "page" }> {
  return {
    kind: "page",
    revision: request.revision,
    viewRequestId: request.viewRequestId,
    metadata: { ...confirmed, revision: request.revision, filterModel: request.filterModel },
    page: {
      offset: request.offset,
      limit: request.limit,
      totalRows: 10,
      columnIds: ["c:value"],
      rows: []
    }
  };
}

function previewRequest(): Extract<SessionBoundRequest, { kind: "previewStep" }> {
  return {
    kind: "previewStep",
    sessionId: "public-session",
    revision: 0,
    step,
    offset: 0,
    limit: 10,
    columnOffset: 0,
    columnLimit: 1
  };
}

function mutationRequest(
  kind: "previewStep" | "applyDraft" | "discardDraft" | "undoStep",
  revision: number
): Extract<SessionBoundRequest, { kind: typeof kind }> {
  const request = {
    kind,
    sessionId: "public-session",
    revision,
    offset: 0,
    limit: 10,
    columnOffset: 0,
    columnLimit: 1,
    ...(kind === "previewStep" ? { step } : {})
  };
  return request as Extract<SessionBoundRequest, { kind: typeof kind }>;
}

function cancellationToken(isCancellationRequested: boolean) {
  return {
    isCancellationRequested,
    onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() }))
  };
}
