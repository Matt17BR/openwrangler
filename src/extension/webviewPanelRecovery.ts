import * as vscode from "vscode";
import type {
  CancelledResponse,
  DataBackend,
  ErrorResponse,
  OpenWranglerResponse,
  SessionOpenedResponse
} from "../shared/protocol";
import {
  RECOVERY_VIEW_CONTEXT_PREFIX,
  type SessionRecoveryContext,
  type SessionRecoveryMessage
} from "../shared/sessionRecovery";
import { encodeGridViewState } from "../shared/viewState";
import type { OpenWranglerBridge, SessionRuntimeReplacement } from "./dataBridge";
import { createSecureNonce } from "./secureNonce";
import { fetchGridBlockSize, withoutDatasetStats } from "./webviewPanelHelpers";

export interface PendingRuntimeReplacement {
  replacement: SessionRuntimeReplacement;
  rendererGeneration: number;
  context: SessionRecoveryContext;
  error?: ErrorResponse | CancelledResponse;
  refresh?: Promise<void>;
  attemptedContext?: SessionRecoveryContext;
  offer?: {
    message: SessionRecoveryMessage;
    snapshot: SessionOpenedResponse;
    isCurrent: () => boolean;
  };
}

export interface WebviewPanelRecoveryHost {
  readonly bridge: OpenWranglerBridge;
  currentRuntimeReplacement(): PendingRuntimeReplacement | undefined;
  isRendererReady(): boolean;
  isSessionModeChanging(): boolean;
  hasForwardedForegroundRequests(): boolean;
  backend(): DataBackend | undefined;
  snapshot(): SessionOpenedResponse | undefined;
  latestPageViewRequestId(): string | undefined;
  post(response: OpenWranglerResponse): Promise<boolean>;
  postRendererMessage(message: unknown): Promise<boolean>;
}

export function publishPendingRecoveryOffer(host: WebviewPanelRecoveryHost): void {
  const pending = host.currentRuntimeReplacement();
  if (!pending || !host.isRendererReady() || host.isSessionModeChanging()) return;
  if (pending.offer?.isCurrent()) {
    void host.postRendererMessage(pending.offer.message);
  } else {
    pending.offer = undefined;
    scheduleRecoveryRefresh(host);
  }
}

export function scheduleRecoveryRefresh(host: WebviewPanelRecoveryHost): void {
  const pending = host.currentRuntimeReplacement();
  if (
    !pending ||
    pending.refresh ||
    pending.attemptedContext === pending.context ||
    pending.offer ||
    host.isSessionModeChanging() ||
    !host.isRendererReady() ||
    host.hasForwardedForegroundRequests()
  ) {
    return;
  }
  const context = pending.context;
  pending.attemptedContext = context;
  const { pageSize: limit, columnLimit } = fetchGridBlockSize(host.backend());
  const snapshot = host.snapshot();
  const window = {
    limit,
    columnOffset: Math.max(
      0,
      snapshot?.metadata.schema.findIndex((column) => column.id === snapshot?.page.columnIds[0]) ?? 0
    ),
    columnLimit: snapshot?.page.columnIds.length || columnLimit
  };
  const isStale = (): boolean =>
    host.currentRuntimeReplacement() !== pending ||
    pending.context !== context ||
    host.isSessionModeChanging() ||
    host.hasForwardedForegroundRequests();

  const publishFailure = async (): Promise<void> => {
    if (pending.error) {
      // A failed refresh cannot invent a complete replacement. Preserve
      // the originating terminal failure and let later user work refresh.
      const error = pending.error;
      pending.error = undefined;
      await host.post(error);
    } else {
      void vscode.window.showWarningMessage(
        "Open Wrangler recovered the runtime but could not refresh the grid. Try another page or reopen the dataset."
      );
    }
  };

  pending.refresh = (async () => {
    try {
      const read = await pending.replacement.readPage(window);
      if (isStale() || !read || !read.isCurrent()) return;
      if (read.response.kind === "page") {
        await publishRecoveryOffer(
          host,
          pending,
          { kind: "sessionOpened", metadata: read.response.metadata, page: read.response.page, summaries: [] },
          read.isCurrent
        );
      } else {
        await publishFailure();
      }
    } catch {
      if (isStale()) return;
      await publishFailure();
    }
  })().finally(() => {
    if (host.currentRuntimeReplacement() === pending) {
      pending.refresh = undefined;
      // A newer completed request can supersede this read. This is not a
      // retry of a failed read: only that newly owned outcome is scheduled.
      if (pending.context !== context) scheduleRecoveryRefresh(host);
    }
  });
}

export async function publishRecoveryOffer(
  host: WebviewPanelRecoveryHost,
  pending: PendingRuntimeReplacement,
  response: Extract<OpenWranglerResponse, { kind: "sessionOpened" | "page" | "stepPreview" | "planUpdated" }>,
  viewIsCurrent: () => boolean
): Promise<void> {
  const presentation = host.bridge.getSessionPresentation?.(pending.replacement.sessionId);
  const state = host.bridge.getViewState?.(pending.replacement.sessionId);
  const viewState = state && encodeGridViewState(state);
  if (
    !presentation ||
    !viewState ||
    presentation.sessionId !== response.metadata.sessionId ||
    presentation.revision !== response.metadata.revision ||
    host.currentRuntimeReplacement() !== pending ||
    host.isSessionModeChanging() ||
    !viewIsCurrent()
  ) {
    return;
  }
  const context = pending.context;
  const metadata = withoutDatasetStats(response.metadata);
  const snapshot: SessionOpenedResponse = { kind: "sessionOpened", metadata, page: response.page, summaries: [] };
  const { code: _code, ...rendererPresentation } = presentation;
  const message: SessionRecoveryMessage = {
    kind: "sessionRecovered",
    offeredViewContextId: `${RECOVERY_VIEW_CONTEXT_PREFIX}${createSecureNonce()}`,
    context,
    presentation: rendererPresentation,
    viewState,
    ...(response.kind === "sessionOpened" || context.request === null
      ? { snapshot, ...(pending.error ? { result: pending.error } : {}) }
      : { result: { ...response, metadata } })
  };
  pending.offer = {
    message,
    snapshot,
    isCurrent: () =>
      host.currentRuntimeReplacement() === pending &&
      pending.context === context &&
      (host.latestPageViewRequestId() ?? null) === context.lastPageRequestId &&
      viewIsCurrent()
  };
  if (host.isRendererReady()) await host.postRendererMessage(message);
  // The exact offered context, not completion of this await, owns retirement.
}
