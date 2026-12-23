import type { OpenWranglerRequest, OpenWranglerResponse, SessionBoundRequest } from "../shared/protocol";
import type { BridgeRequestOptions } from "./dataBridge";

export type SessionRequestExecutionLane = "foreground" | "background";

export interface ScheduledRequestCheckpoint {
  readonly state: "active" | "queued";
  readonly lane: SessionRequestExecutionLane;
  readonly requestKind: SessionBoundRequest["kind"];
  readonly viewRequestId: string;
}

export interface SessionRequestSchedulerSnapshot {
  readonly quiescent: boolean;
  readonly activeForegroundOperation: boolean;
  readonly activeBackgroundOperation: boolean;
  readonly interactiveQueueLength: number;
  readonly backgroundQueueLength: number;
  readonly terminalOperation: boolean;
}

interface QueuedSessionOperation {
  request: SessionBoundRequest;
  options?: BridgeRequestOptions;
  resolve(response: OpenWranglerResponse): void;
  reject(error: unknown): void;
}

type ExecuteSessionRequest = (
  request: SessionBoundRequest,
  options?: BridgeRequestOptions
) => Promise<OpenWranglerResponse>;

export class SessionRequestScheduler {
  private activeForegroundOperation: QueuedSessionOperation | undefined;
  private activeInteractiveScan: QueuedSessionOperation | undefined;
  private activeBackgroundOperation: QueuedSessionOperation | undefined;
  private interactiveQueue: QueuedSessionOperation[] = [];
  private backgroundQueue: QueuedSessionOperation[] = [];
  private terminalOperation: QueuedSessionOperation | undefined;
  private readonly idleWaiters = new Set<() => void>();
  private readonly cancelledActiveViewRequestIds = new Set<string>();

  constructor(private readonly execute: ExecuteSessionRequest) {}

  enqueue(request: SessionBoundRequest, options?: BridgeRequestOptions): Promise<OpenWranglerResponse> {
    return new Promise((resolve, reject) => {
      const operation: QueuedSessionOperation = { request, options, resolve, reject };
      if (request.kind === "closeSession") {
        // Closing is a terminal barrier. The coordinator discards queued
        // background work first; accepted foreground work still settles in order.
        this.terminalOperation = operation;
      } else if (request.kind === "findCells") {
        const superseded = this.interactiveQueue.filter((queued) => queued.request.kind === "findCells");
        this.interactiveQueue = this.interactiveQueue.filter((queued) => queued.request.kind !== "findCells");
        this.cancelOperations(superseded);
        this.interactiveQueue.push(operation);
      } else if (sessionRequestPriority(request, options) === "background") {
        this.backgroundQueue.push(operation);
      } else {
        this.interactiveQueue.push(operation);
      }
      this.startNext();
    });
  }

  waitForIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  cancelBackground(): void {
    this.cancelOperations(this.backgroundQueue.splice(0));
  }

  cancelAll(): void {
    this.cancelOperations(this.interactiveQueue.splice(0));
    this.cancelOperations(this.backgroundQueue.splice(0));
    this.startNext();
  }

  cancelViewRequests(viewRequestIds: readonly string[]): void {
    if (viewRequestIds.length === 0) return;
    const cancelled = new Set(viewRequestIds);
    for (const active of [this.activeForegroundOperation, this.activeInteractiveScan, this.activeBackgroundOperation]) {
      const viewRequestId = active ? requestViewId(active.request) : undefined;
      if (
        active &&
        viewRequestId &&
        cancelled.has(viewRequestId) &&
        isCancellableViewRequest(active.request, active.options)
      ) {
        this.cancelledActiveViewRequestIds.add(viewRequestId);
      }
    }
    const discarded: QueuedSessionOperation[] = [];
    const retainUncancelled = (queue: QueuedSessionOperation[]): QueuedSessionOperation[] =>
      queue.filter((operation) => {
        const viewRequestId = requestViewId(operation.request);
        if (
          viewRequestId &&
          cancelled.has(viewRequestId) &&
          isCancellableViewRequest(operation.request, operation.options)
        ) {
          discarded.push(operation);
          return false;
        }
        return true;
      });
    this.interactiveQueue = retainUncancelled(this.interactiveQueue);
    this.backgroundQueue = retainUncancelled(this.backgroundQueue);
    this.cancelOperations(discarded);
    this.startNext();
  }

  prioritizeViewRequest(viewRequestId: string): void {
    const index = this.backgroundQueue.findIndex(
      (operation) =>
        requestViewId(operation.request) === viewRequestId &&
        isCancellableViewRequest(operation.request, operation.options)
    );
    if (index < 0) return;
    const [operation] = this.backgroundQueue.splice(index, 1);
    if (!operation) return;
    operation.options = { ...operation.options, priority: "interactive" };
    // Preserve the original request and correlation ID while moving only its
    // scheduling lane.
    this.interactiveQueue.push(operation);
    this.startNext();
  }

  isCancelled(viewRequestId: string | undefined): boolean {
    return Boolean(viewRequestId && this.cancelledActiveViewRequestIds.has(viewRequestId));
  }

  hasPendingRequest(predicate: (request: SessionBoundRequest) => boolean): boolean {
    return (
      (this.activeForegroundOperation !== undefined && predicate(this.activeForegroundOperation.request)) ||
      (this.activeInteractiveScan !== undefined && predicate(this.activeInteractiveScan.request)) ||
      (this.activeBackgroundOperation !== undefined && predicate(this.activeBackgroundOperation.request)) ||
      this.interactiveQueue.some(({ request }) => predicate(request)) ||
      this.backgroundQueue.some(({ request }) => predicate(request)) ||
      (this.terminalOperation !== undefined && predicate(this.terminalOperation.request))
    );
  }

  checkpoint(requestKind: SessionBoundRequest["kind"], viewRequestId: string): ScheduledRequestCheckpoint | undefined {
    if (viewRequestId.length === 0) return undefined;
    const checkpoints: ScheduledRequestCheckpoint[] = [];
    const append = (
      request: SessionBoundRequest | undefined,
      state: ScheduledRequestCheckpoint["state"],
      lane: SessionRequestExecutionLane
    ): void => {
      if (request?.kind !== requestKind || requestViewId(request) !== viewRequestId) return;
      checkpoints.push({ state, lane, requestKind, viewRequestId });
    };
    append(this.activeForegroundOperation?.request, "active", "foreground");
    append(this.activeInteractiveScan?.request, "active", "foreground");
    append(this.activeBackgroundOperation?.request, "active", "background");
    for (const operation of this.interactiveQueue) append(operation.request, "queued", "foreground");
    for (const operation of this.backgroundQueue) append(operation.request, "queued", "background");
    if (checkpoints.length > 1) {
      throw new Error(`The test-only scheduler checkpoint is ambiguous for ${requestKind}/${viewRequestId}.`);
    }
    return checkpoints[0];
  }

  snapshot(): SessionRequestSchedulerSnapshot {
    return {
      quiescent: this.isIdle(),
      activeForegroundOperation:
        this.activeForegroundOperation !== undefined || this.activeInteractiveScan !== undefined,
      activeBackgroundOperation: this.activeBackgroundOperation !== undefined,
      interactiveQueueLength: this.interactiveQueue.length,
      backgroundQueueLength: this.backgroundQueue.length,
      terminalOperation: this.terminalOperation !== undefined
    };
  }

  private startNext(): void {
    while (!this.activeForegroundOperation && this.interactiveQueue.length > 0) {
      const index = this.nextRunnableInteractiveIndex();
      if (index < 0) break;
      const [next] = this.interactiveQueue.splice(index, 1);
      this.startOperation(
        next,
        isInteractiveScan(next.request) ? "activeInteractiveScan" : "activeForegroundOperation"
      );
    }

    if (
      !this.activeForegroundOperation &&
      !this.activeInteractiveScan &&
      !this.activeBackgroundOperation &&
      this.interactiveQueue.length === 0 &&
      this.backgroundQueue.length === 0
    ) {
      const terminal = this.terminalOperation;
      this.terminalOperation = undefined;
      if (terminal) this.startOperation(terminal, "activeForegroundOperation");
    }

    if (
      !this.activeForegroundOperation &&
      !this.activeInteractiveScan &&
      !this.activeBackgroundOperation &&
      this.interactiveQueue.length === 0 &&
      this.backgroundQueue.length > 0
    ) {
      const background = this.backgroundQueue.shift();
      if (background) this.startOperation(background, "activeBackgroundOperation");
    }

    this.resolveIdleWaiters();
  }

  /** Reads may overtake queued read-only scans that cannot start yet; every other request keeps its order. */
  private nextRunnableInteractiveIndex(): number {
    for (const [index, operation] of this.interactiveQueue.entries()) {
      const { request, options } = operation;
      const blocked =
        (this.activeInteractiveScan && request.kind !== "getPage" && request.kind !== "getColumnValues") ||
        (this.activeBackgroundOperation &&
          !canRunAlongsideBackground(request, options, this.activeBackgroundOperation.request));
      if (!blocked) return index;
      if (!isInteractiveScan(request)) return -1;
    }
    return -1;
  }

  private startOperation(
    operation: QueuedSessionOperation,
    owner: "activeForegroundOperation" | "activeInteractiveScan" | "activeBackgroundOperation"
  ): void {
    this[owner] = operation;
    void this.execute(operation.request, operation.options)
      .then(operation.resolve, operation.reject)
      .finally(() => {
        if (this[owner] === operation) this[owner] = undefined;
        const viewRequestId = requestViewId(operation.request);
        if (viewRequestId) this.cancelledActiveViewRequestIds.delete(viewRequestId);
        this.startNext();
      });
  }

  private cancelOperations(operations: QueuedSessionOperation[]): void {
    for (const operation of operations) {
      const viewRequestId = requestViewId(operation.request);
      operation.resolve({
        kind: "cancelled",
        targetRequestId: `session-queue:${operation.request.kind}`,
        ...(viewRequestId ? { viewRequestId } : {})
      });
    }
  }

  private isIdle(): boolean {
    return (
      !this.activeForegroundOperation &&
      !this.activeInteractiveScan &&
      !this.activeBackgroundOperation &&
      this.interactiveQueue.length === 0 &&
      this.backgroundQueue.length === 0 &&
      !this.terminalOperation
    );
  }

  private resolveIdleWaiters(): void {
    if (!this.isIdle()) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }
}

const backgroundScanRequestKinds: ReadonlySet<SessionBoundRequest["kind"]> = new Set([
  "getSummary",
  "getDatasetStats",
  "getColumnPairAnalysis",
  "scanDataHealth"
]);

export function sessionRequestPriority(
  request: SessionBoundRequest,
  options?: BridgeRequestOptions
): NonNullable<BridgeRequestOptions["priority"]> {
  if (options?.priority) return options.priority;
  return backgroundScanRequestKinds.has(request.kind) ? "background" : "interactive";
}

export function requestViewId(request: OpenWranglerRequest): string | undefined {
  return "viewRequestId" in request && typeof request.viewRequestId === "string" ? request.viewRequestId : undefined;
}

function isInteractiveScan(request: SessionBoundRequest): boolean {
  return backgroundScanRequestKinds.has(request.kind) || request.kind === "findCells";
}

function canRunAlongsideBackground(
  request: SessionBoundRequest,
  options: BridgeRequestOptions | undefined,
  activeBackgroundRequest: SessionBoundRequest
): boolean {
  if (!backgroundScanRequestKinds.has(activeBackgroundRequest.kind)) {
    return false;
  }
  return (
    request.kind === "getPage" ||
    request.kind === "getColumnValues" ||
    request.kind === "findCells" ||
    request.kind === "describeLookupFile" ||
    request.kind === "generateRunnableScript" ||
    (backgroundScanRequestKinds.has(request.kind) && options?.priority === "interactive")
  );
}

function isCancellableViewRequest(request: SessionBoundRequest, options?: BridgeRequestOptions): boolean {
  return (
    backgroundScanRequestKinds.has(request.kind) ||
    request.kind === "getColumnValues" ||
    request.kind === "findCells" ||
    (request.kind === "getPage" && options?.ephemeralPage === true)
  );
}
