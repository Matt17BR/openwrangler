import { describe, expect, it, vi } from "vitest";
import type { FilterModel, OpenWranglerResponse, SessionBoundRequest } from "../shared/protocol";
import type { BridgeRequestOptions } from "../extension/dataBridge";
import { SessionRequestScheduler, sessionRequestPriority } from "../extension/sessionRequestScheduler";

const filterModel: FilterModel = { filters: [], sort: [] };

describe("SessionRequestScheduler", () => {
  it.each(["background", "selected"] as const)(
    "admits queued pages alongside selected profiles and keeps mutations exclusive when %s settles first",
    async (first) => {
      const execution = controlledExecution();
      const scheduler = new SessionRequestScheduler(execution.execute);
      const background = scheduler.enqueue(datasetStats("background"));
      const initialPage = scheduler.enqueue(pageRequest("initial-page"));
      const selected = scheduler.enqueue(summary("selected"), { priority: "interactive" });
      const page = scheduler.enqueue(pageRequest("page"));
      expect(execution.order).toEqual(["background", "initial-page"]);

      execution.resolve("initial-page");
      await initialPage;
      await Promise.resolve();
      expect(execution.order).toEqual(["background", "initial-page", "selected", "page"]);
      expect(scheduler.checkpoint("getSummary", "selected")).toMatchObject({
        state: "active",
        lane: "foreground"
      });
      expect(scheduler.hasPendingRequest((request) => request.kind === "getSummary")).toBe(true);

      const mutation = scheduler.enqueue(applyDraft());
      const laterPage = scheduler.enqueue(pageRequest("after-mutation"));
      execution.resolve("page");
      await page;
      execution.resolve(first);
      await (first === "background" ? background : selected);
      await Promise.resolve();
      expect(execution.order).toEqual(["background", "initial-page", "selected", "page"]);
      expect(scheduler.snapshot().quiescent).toBe(false);

      const last = first === "background" ? "selected" : "background";
      execution.resolve(last);
      await (last === "background" ? background : selected);
      await vi.waitFor(() => expect(execution.order.at(-1)).toBe("applyDraft"));
      execution.resolve("applyDraft");
      await mutation;
      await vi.waitFor(() => expect(execution.order.at(-1)).toBe("after-mutation"));
      execution.resolve("after-mutation");
      await laterPage;
      await scheduler.waitForIdle();
    }
  );

  it("retains an active selected profile through cancellation and close while another selected profile waits", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);
    const selected = scheduler.enqueue(summary("selected"), { priority: "interactive" });
    const queued = scheduler.enqueue(summary("queued"), { priority: "interactive" });
    const page = scheduler.enqueue(pageRequest("page"));
    const close = scheduler.enqueue(closeSession());
    let idle = false;
    void scheduler.waitForIdle().then(() => {
      idle = true;
    });
    scheduler.cancelViewRequests(["selected", "queued"]);
    await expect(queued).resolves.toMatchObject({ kind: "cancelled", viewRequestId: "queued" });
    expect(execution.order).toEqual(["selected", "page"]);
    expect(scheduler.isCancelled("selected")).toBe(true);
    execution.resolve("page");
    await page;
    await Promise.resolve();
    expect(scheduler.snapshot()).toMatchObject({ activeForegroundOperation: true, terminalOperation: true });
    expect(idle).toBe(false);
    expect(execution.order).not.toContain("closeSession");
    execution.resolve("selected");
    await selected;
    await vi.waitFor(() => expect(execution.order.at(-1)).toBe("closeSession"));
    expect(scheduler.isCancelled("selected")).toBe(false);
    expect(idle).toBe(false);
    execution.resolve("closeSession");
    await close;
    await vi.waitFor(() => expect(idle).toBe(true));
  });

  it("runs a runnable-script request beside an active background profile", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);
    const profile = scheduler.enqueue(summary("profile-active"));
    await vi.waitFor(() => expect(execution.order).toEqual(["profile-active"]));
    const runnable = scheduler.enqueue({ kind: "generateRunnableScript", sessionId: "session", revision: 0 });
    await vi.waitFor(() => expect(execution.order).toEqual(["profile-active", "generateRunnableScript"]));
    execution.resolve("generateRunnableScript");
    await runnable;
    execution.resolve("profile-active");
    await profile;
    await expect(scheduler.waitForIdle()).resolves.toBeUndefined();
  });

  it("lets interactive reads overtake queued profiling while mutations remain exclusive", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);

    const activeProfile = scheduler.enqueue(summary("profile-active"));
    await vi.waitFor(() => expect(execution.order).toEqual(["profile-active"]));
    const queuedProfile = scheduler.enqueue(summary("profile-queued"));
    const page = scheduler.enqueue(pageRequest("page"));

    await vi.waitFor(() => expect(execution.order).toEqual(["profile-active", "page"]));
    expect(scheduler.snapshot()).toEqual({
      quiescent: false,
      activeForegroundOperation: true,
      activeBackgroundOperation: true,
      interactiveQueueLength: 0,
      backgroundQueueLength: 1,
      terminalOperation: false
    });

    const mutation = scheduler.enqueue(applyDraft());
    execution.resolve("page");
    await page;
    expect(execution.order).toEqual(["profile-active", "page"]);

    execution.resolve("profile-active");
    await activeProfile;
    await vi.waitFor(() => expect(execution.order).toEqual(["profile-active", "page", "applyDraft"]));
    execution.resolve("applyDraft");
    await mutation;
    await vi.waitFor(() => expect(execution.order).toEqual(["profile-active", "page", "applyDraft", "profile-queued"]));
    execution.resolve("profile-queued");
    await queuedProfile;
    await expect(scheduler.waitForIdle()).resolves.toBeUndefined();
    expect(scheduler.snapshot().quiescent).toBe(true);
  });

  it("promotes one selected profile, preserves its options, and cancels only cancellable view work", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);

    const stats = scheduler.enqueue(datasetStats("stats-active"));
    await vi.waitFor(() => expect(execution.order).toEqual(["stats-active"]));
    const selected = scheduler.enqueue(summary("summary-selected"), { priority: "background", timeoutMs: 12_000 });

    scheduler.prioritizeViewRequest("summary-selected");
    await vi.waitFor(() => expect(execution.order).toEqual(["stats-active", "summary-selected"]));
    const activePage = scheduler.enqueue(pageRequest("page-active"));
    const obsoleteProfile = scheduler.enqueue(summary("profile-obsolete"));
    const obsolete = scheduler.enqueue(columnValues("values-obsolete"));
    const retainedPage = scheduler.enqueue(pageRequest("page-retained"));
    const obsoleteClipboardPage = scheduler.enqueue(pageRequest("clipboard-obsolete"), { ephemeralPage: true });
    expect(execution.options.get("summary-selected")).toEqual({ priority: "interactive", timeoutMs: 12_000 });
    expect(scheduler.checkpoint("getSummary", "summary-selected")).toEqual({
      state: "active",
      lane: "foreground",
      requestKind: "getSummary",
      viewRequestId: "summary-selected"
    });
    expect(scheduler.checkpoint("getColumnValues", "values-obsolete")).toMatchObject({
      state: "queued",
      lane: "foreground"
    });

    scheduler.cancelViewRequests([
      "summary-selected",
      "profile-obsolete",
      "values-obsolete",
      "page-retained",
      "clipboard-obsolete"
    ]);
    expect(scheduler.isCancelled("summary-selected")).toBe(true);
    await expect(obsolete).resolves.toEqual({
      kind: "cancelled",
      targetRequestId: "session-queue:getColumnValues",
      viewRequestId: "values-obsolete"
    });
    await expect(obsoleteProfile).resolves.toEqual({
      kind: "cancelled",
      targetRequestId: "session-queue:getSummary",
      viewRequestId: "profile-obsolete"
    });
    await expect(obsoleteClipboardPage).resolves.toEqual({
      kind: "cancelled",
      targetRequestId: "session-queue:getPage",
      viewRequestId: "clipboard-obsolete"
    });
    expect(scheduler.checkpoint("getPage", "page-retained")).toMatchObject({ state: "queued" });
    expect(scheduler.checkpoint("getPage", "clipboard-obsolete")).toBeUndefined();

    execution.resolve("page-active");
    await activePage;
    execution.resolve("summary-selected");
    await selected;
    await vi.waitFor(() => expect(scheduler.isCancelled("summary-selected")).toBe(false));
    execution.resolve("stats-active");
    await stats;
    await vi.waitFor(() => expect(execution.order.at(-1)).toBe("page-retained"));
    execution.resolve("page-retained");
    await retainedPage;
    expect(execution.order).not.toContain("clipboard-obsolete");
  });

  it("marks only an active ephemeral page as cancelled", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);

    const visiblePage = scheduler.enqueue(pageRequest("visible-page"));
    await vi.waitFor(() => expect(execution.order).toEqual(["visible-page"]));
    scheduler.cancelViewRequests(["visible-page"]);
    expect(scheduler.isCancelled("visible-page")).toBe(false);
    execution.resolve("visible-page");
    await visiblePage;

    const clipboardPage = scheduler.enqueue(pageRequest("clipboard-page"), { ephemeralPage: true });
    await vi.waitFor(() => expect(execution.order).toEqual(["visible-page", "clipboard-page"]));
    scheduler.cancelViewRequests(["clipboard-page"]);
    expect(scheduler.isCancelled("clipboard-page")).toBe(true);
    execution.resolve("clipboard-page");
    await clipboardPage;
    await vi.waitFor(() => expect(scheduler.isCancelled("clipboard-page")).toBe(false));
  });

  it("holds terminal close behind accepted work and resolves idle waiters only after close", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);

    const active = scheduler.enqueue(applyDraft());
    await vi.waitFor(() => expect(execution.order).toEqual(["applyDraft"]));
    const queuedPage = scheduler.enqueue(pageRequest("page-before-close"));
    const queuedProfile = scheduler.enqueue(summary("profile-cancelled"));
    scheduler.cancelBackground();
    await expect(queuedProfile).resolves.toEqual({
      kind: "cancelled",
      targetRequestId: "session-queue:getSummary",
      viewRequestId: "profile-cancelled"
    });
    const close = scheduler.enqueue(closeSession());
    let idle = false;
    void scheduler.waitForIdle().then(() => {
      idle = true;
    });
    expect(scheduler.snapshot()).toMatchObject({
      interactiveQueueLength: 1,
      terminalOperation: true,
      quiescent: false
    });

    execution.resolve("applyDraft");
    await active;
    await vi.waitFor(() => expect(execution.order).toEqual(["applyDraft", "page-before-close"]));
    expect(idle).toBe(false);
    execution.resolve("page-before-close");
    await queuedPage;
    await vi.waitFor(() => expect(execution.order).toEqual(["applyDraft", "page-before-close", "closeSession"]));
    expect(idle).toBe(false);
    execution.resolve("closeSession");
    await close;
    await vi.waitFor(() => expect(idle).toBe(true));
    expect(scheduler.snapshot().quiescent).toBe(true);
  });

  it("rejects an ambiguous checkpoint rather than guessing between duplicate correlations", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);
    const active = scheduler.enqueue(summary("duplicate"));
    await vi.waitFor(() => expect(execution.order).toEqual(["duplicate"]));
    const queued = scheduler.enqueue(summary("duplicate"));

    expect(() => scheduler.checkpoint("getSummary", "duplicate")).toThrow("ambiguous");

    execution.resolve("duplicate");
    await active;
    await vi.waitFor(() => expect(execution.order).toHaveLength(2));
    execution.resolve("duplicate");
    await queued;
  });

  it("scans Find beside pages, replaces a queued Find, and never lets reads overtake a mutation", async () => {
    const execution = controlledExecution();
    const scheduler = new SessionRequestScheduler(execution.execute);
    const active = scheduler.enqueue(find("find-active"));
    const superseded = scheduler.enqueue(find("find-superseded"));
    const latest = scheduler.enqueue(find("find-latest"));
    await expect(superseded).resolves.toMatchObject({ kind: "cancelled", viewRequestId: "find-superseded" });

    const page = scheduler.enqueue(pageRequest("page"));
    const values = scheduler.enqueue(columnValues("values"));
    expect(execution.order).toEqual(["find-active", "page"]);
    execution.resolve("page");
    await page;
    await vi.waitFor(() => expect(execution.order).toEqual(["find-active", "page", "values"]));
    execution.resolve("values");
    await values;

    const mutation = scheduler.enqueue(applyDraft());
    const afterMutation = scheduler.enqueue(pageRequest("after-mutation"));
    await Promise.resolve();
    expect(execution.order).toEqual(["find-active", "page", "values"]);
    scheduler.cancelViewRequests(["find-active"]);
    expect(scheduler.isCancelled("find-active")).toBe(true);
    execution.resolve("find-active");
    await active;
    await vi.waitFor(() => expect(execution.order.at(-1)).toBe("find-latest"));
    execution.resolve("find-latest");
    await latest;
    await vi.waitFor(() => expect(execution.order.at(-1)).toBe("applyDraft"));
    execution.resolve("applyDraft");
    await mutation;
    await vi.waitFor(() => expect(execution.order.at(-1)).toBe("after-mutation"));
    execution.resolve("after-mutation");
    await afterMutation;
    await scheduler.waitForIdle();
  });

  it("uses explicit priority before the request-kind default", () => {
    expect(sessionRequestPriority(summary("default"))).toBe("background");
    expect(sessionRequestPriority(summary("selected"), { priority: "interactive" })).toBe("interactive");
    expect(sessionRequestPriority(pageRequest("page"), { priority: "background" })).toBe("background");
  });
});

function controlledExecution(): {
  readonly execute: (request: SessionBoundRequest, options?: BridgeRequestOptions) => Promise<OpenWranglerResponse>;
  readonly order: string[];
  readonly options: Map<string, BridgeRequestOptions | undefined>;
  resolve(key: string): void;
} {
  const order: string[] = [];
  const options = new Map<string, BridgeRequestOptions | undefined>();
  const pending = new Map<string, Array<(response: OpenWranglerResponse) => void>>();
  return {
    order,
    options,
    execute: (request, requestOptions) => {
      const key = requestKey(request);
      order.push(key);
      options.set(key, requestOptions);
      return new Promise((resolve) => {
        const owners = pending.get(key) ?? [];
        owners.push(resolve);
        pending.set(key, owners);
      });
    },
    resolve: (key) => {
      const owners = pending.get(key);
      const resolve = owners?.shift();
      if (!resolve) throw new Error(`No active scheduler request named ${key}.`);
      if (owners?.length === 0) pending.delete(key);
      resolve({ kind: "cancelled", targetRequestId: `test:${key}` });
    }
  };
}

function summary(viewRequestId: string): SessionBoundRequest {
  return { kind: "getSummary", sessionId: "session", revision: 0, viewRequestId, filterModel };
}

function datasetStats(viewRequestId: string): SessionBoundRequest {
  return { kind: "getDatasetStats", sessionId: "session", revision: 0, viewRequestId, filterModel };
}

function columnValues(viewRequestId: string): SessionBoundRequest {
  return {
    kind: "getColumnValues",
    sessionId: "session",
    revision: 0,
    viewRequestId,
    filterModel,
    column: "sales",
    limit: 20
  };
}

function find(viewRequestId: string): SessionBoundRequest {
  return {
    kind: "findCells",
    sessionId: "session",
    revision: 0,
    viewRequestId,
    filterModel,
    query: "berlin",
    matchCase: false,
    wholeCell: false,
    direction: "next"
  };
}

function pageRequest(viewRequestId: string): SessionBoundRequest {
  return {
    kind: "getPage",
    sessionId: "session",
    revision: 0,
    viewRequestId,
    filterModel,
    offset: 0,
    limit: 100,
    columnOffset: 0,
    columnLimit: 20
  };
}

function applyDraft(): SessionBoundRequest {
  return {
    kind: "applyDraft",
    sessionId: "session",
    revision: 0,
    offset: 0,
    limit: 100,
    columnOffset: 0,
    columnLimit: 20
  };
}

function closeSession(): SessionBoundRequest {
  return { kind: "closeSession", sessionId: "session", revision: 0 };
}

function requestKey(request: SessionBoundRequest): string {
  return "viewRequestId" in request && typeof request.viewRequestId === "string" ? request.viewRequestId : request.kind;
}
