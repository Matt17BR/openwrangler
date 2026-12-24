import * as assert from "node:assert/strict";
import type { Locator } from "playwright-core";
import type { TestApi } from "./extensionHostTestApi";

export type WaitForAcceptanceCondition = (
  predicate: () => boolean,
  timeoutMs: number,
  expectation: string,
  diagnostics?: () => string
) => Promise<void>;

export interface CleaningPlanActionReadinessOptions {
  readonly testing: TestApi;
  readonly sessionId: string;
  readonly phase: string;
  readonly expectedRevision: number;
  readonly expectedSelectedColumnId?: string;
  readonly timeoutMs: number;
  readonly waitFor: WaitForAcceptanceCondition;
  readonly reacquire: (phase: string) => Promise<Locator>;
}

export interface DraftPreviewActionReadinessOptions {
  readonly testing: TestApi;
  readonly sessionId: string;
  readonly phase: string;
  readonly preview: NonNullable<ReturnType<TestApi["activeSession"]>>;
  readonly addedColumnName?: string;
  readonly timeoutMs: number;
  readonly waitFor: WaitForAcceptanceCondition;
  readonly reacquire: (phase: string) => Promise<Locator>;
}

export function cleaningPlanActionDiagnostics(testing: TestApi, sessionId: string): string {
  const active = testing.activeSession();
  return JSON.stringify({
    activeSessionId: active?.sessionId,
    revision: active?.metadata.revision,
    draft: active?.metadata.draftStep?.kind,
    stepCount: active?.metadata.steps.length,
    selectedColumnId: active?.viewState.selectedColumnId,
    scheduler: testing.sessionSchedulerState(sessionId),
    panel: {
      hydrated: testing.panelHydrated(sessionId),
      synchronizable: testing.panelSynchronizable(sessionId),
      receipt: testing.panelSynchronizationReceipt(sessionId)
    }
  });
}

export async function waitForCleaningPlanActionReady(options: CleaningPlanActionReadinessOptions): Promise<Locator> {
  const { testing, sessionId, phase, expectedRevision, expectedSelectedColumnId, timeoutMs, waitFor, reacquire } =
    options;
  const diagnostics = () => cleaningPlanActionDiagnostics(testing, sessionId);
  const ready = (): boolean => {
    const active = testing.activeSession();
    const receipt = testing.panelSynchronizationReceipt(sessionId);
    const scheduler = testing.sessionSchedulerState(sessionId);
    return (
      active?.sessionId === sessionId &&
      active.metadata.revision === expectedRevision &&
      testing.panelHydrated(sessionId) &&
      receipt?.sessionId === sessionId &&
      receipt.revision === expectedRevision &&
      receipt.layoutTransitionPending === false &&
      (expectedSelectedColumnId === undefined || active.viewState.selectedColumnId === expectedSelectedColumnId) &&
      scheduler !== undefined &&
      !scheduler.activeForegroundOperation &&
      scheduler.interactiveQueueLength === 0
    );
  };
  await waitFor(ready, timeoutMs, `${phase} to settle before its cleaning plan action`, diagnostics);
  let app = await reacquire(phase);
  // A committed column reveal can trigger its foreground projection on the
  // following frame. Let those renderer effects dispatch before asserting the
  // foreground lane stayed idle for the plan action.
  await app.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const pageWindow = globalThis as unknown as {
          requestAnimationFrame?: (callback: () => void) => number;
          setTimeout(callback: () => void, delay: number): number;
          clearTimeout(identifier: number): void;
        };
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          pageWindow.clearTimeout(timer);
          resolve();
        };
        const timer = pageWindow.setTimeout(finish, 250);
        const requestAnimationFrame = pageWindow.requestAnimationFrame;
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => requestAnimationFrame(finish));
        }
      })
  );
  await waitFor(ready, timeoutMs, `${phase} to remain settled before its cleaning plan action`, diagnostics);
  app = await reacquire(`${phase} after reveal settlement`);
  return app;
}

export async function waitForDraftPreviewActionReady(options: DraftPreviewActionReadinessOptions): Promise<Locator> {
  const { addedColumnName, preview, ...readiness } = options;
  let expectedSelectedColumnId: string | undefined;
  if (addedColumnName !== undefined) {
    const addedColumn = preview.metadata.schema.find((column) => column.name === addedColumnName);
    assert.ok(addedColumn, `${options.phase} must expose its added output column ${addedColumnName}.`);
    expectedSelectedColumnId = addedColumn.id;
  }
  return waitForCleaningPlanActionReady({
    ...readiness,
    expectedRevision: preview.metadata.revision,
    ...(expectedSelectedColumnId === undefined ? {} : { expectedSelectedColumnId })
  });
}
