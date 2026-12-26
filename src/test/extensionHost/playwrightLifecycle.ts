import { createHash } from "node:crypto";

interface BrowserLifecycle {
  isConnected(): boolean;
}

interface FrameLifecycle {
  isDetached(): boolean;
}

interface PageLifecycle {
  isClosed(): boolean;
  mainFrame(): FrameLifecycle;
}

interface AcceptancePollOptions {
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly now?: () => number;
  readonly wait?: (durationMs: number) => Promise<void>;
}

interface PreparedAcceptanceActionOptions<T> extends AcceptancePollOptions {
  readonly acquire: () => Promise<T | undefined>;
  readonly prepare: (action: T) => Promise<void>;
  readonly dispose: (action: T) => Promise<void>;
  readonly isRetryablePreparationError: (error: unknown) => boolean;
}

interface RendererButtonProbe {
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  isEnabled(options?: { readonly timeout?: number }): Promise<boolean>;
}

interface AcceptanceFailureReacquisitionOptions<T, D> {
  readonly timeoutMs: number;
  readonly diagnose: (deadline: number) => Promise<D>;
  readonly reacquire: (deadline: number) => Promise<T | undefined>;
  readonly now?: () => number;
}

interface KeyboardKeyPair {
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
}

interface OneShotAcceptanceAction<T> {
  readonly activate: () => Promise<void>;
  readonly receipt: () => Promise<T>;
  readonly naturalDismissal?: () => Promise<void>;
  readonly description: string;
}

interface AuthoritativelyReceiptedOneShotAcceptanceAction<T> extends OneShotAcceptanceAction<T> {
  readonly authoritativeReceiptAfterActivationFailure: () => Promise<T>;
}

interface ReplaceableAcceptanceLocator {
  click(options: { readonly timeout: number }): Promise<void>;
}

interface ExactAcceptanceElement {
  scrollIntoViewIfNeeded(options: { readonly timeout: number }): Promise<void>;
  click(options: { readonly force: true; readonly timeout: number }): Promise<void>;
  evaluate<Result>(pageFunction: (element: unknown) => Result | Promise<Result>): Promise<Result>;
}

export interface CodePreviewDocumentReceipt {
  readonly utf8Length: number;
  readonly sha256: string;
}

export interface CodePreviewLogicalLineSelection {
  readonly position: number;
  readonly documentReceipt: CodePreviewDocumentReceipt;
  readonly lineReceipt: CodePreviewDocumentReceipt;
}

export interface CodePreviewDocumentCheck {
  readonly stage: string;
  readonly passed: boolean;
}

export function codePreviewDocumentReceipt(code: string): CodePreviewDocumentReceipt {
  if (typeof code !== "string") throw new TypeError("A Code Preview document receipt requires a string.");
  return {
    utf8Length: Buffer.byteLength(code, "utf8"),
    sha256: createHash("sha256").update(code, "utf8").digest("hex")
  };
}

export function codePreviewReceiptDiagnostic(receipt: CodePreviewDocumentReceipt): string {
  if (!Number.isSafeInteger(receipt.utf8Length) || receipt.utf8Length < 0 || !/^[0-9a-f]{64}$/u.test(receipt.sha256)) {
    throw new Error("A Code Preview diagnostic requires one valid bounded document receipt.");
  }
  return JSON.stringify(receipt);
}

export function selectUniqueCodePreviewLogicalLine(
  code: string,
  expectedLine: string
): CodePreviewLogicalLineSelection {
  if (typeof code !== "string" || typeof expectedLine !== "string") {
    throw new TypeError("Code Preview logical-line selection requires string inputs.");
  }
  const fail = (stage: "empty" | "multiline" | "missing" | "duplicate"): never => {
    throw new Error(
      `Code Preview logical-line selection failed: ${JSON.stringify({
        stage,
        documentReceipt: codePreviewDocumentReceipt(code),
        lineReceipt: codePreviewDocumentReceipt(expectedLine)
      })}.`
    );
  };
  if (expectedLine.length === 0) fail("empty");
  if (/[\r\n\u2028\u2029]/u.test(expectedLine)) fail("multiline");

  let position = -1;
  let matches = 0;
  let lineStart = 0;
  for (let cursor = 0; cursor <= code.length; cursor += 1) {
    const character = code.charCodeAt(cursor);
    if (cursor < code.length && character !== 10 && character !== 13) continue;
    if (cursor - lineStart === expectedLine.length && code.startsWith(expectedLine, lineStart)) {
      matches += 1;
      if (matches === 1) position = lineStart;
    }
    if (character === 13 && code.charCodeAt(cursor + 1) === 10) cursor += 1;
    lineStart = cursor + 1;
  }
  if (matches === 0) fail("missing");
  if (matches !== 1) fail("duplicate");
  return {
    position,
    documentReceipt: codePreviewDocumentReceipt(code),
    lineReceipt: codePreviewDocumentReceipt(expectedLine)
  };
}

export function assertCodePreviewDocumentChecks(code: string, checks: readonly CodePreviewDocumentCheck[]): void {
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > 32) {
    throw new Error("A Code Preview document assertion requires between one and 32 bounded checks.");
  }
  const receipt = codePreviewDocumentReceipt(code);
  for (const check of checks) {
    if (
      typeof check !== "object" ||
      check === null ||
      typeof check.stage !== "string" ||
      !/^[a-z0-9](?:[a-z0-9:-]{0,94}[a-z0-9])?$/u.test(check.stage) ||
      typeof check.passed !== "boolean"
    ) {
      throw new Error("A Code Preview document assertion requires one fixed ASCII stage and a boolean result.");
    }
    if (!check.passed) {
      throw new Error(`Code Preview document assertion failed: ${JSON.stringify({ stage: check.stage, ...receipt })}.`);
    }
  }
}

export class IndeterminateAcceptanceActionError extends Error {
  constructor(description: string, cause: unknown) {
    super(`${description} may have been dispatched, but its one-shot user activation did not settle.`, { cause });
    this.name = "IndeterminateAcceptanceActionError";
  }
}

const ACCEPTANCE_ACTION_SAFE_FINAL_REASONS = [
  "covered",
  "click-deadline",
  "disabled",
  "disconnected",
  "geometry",
  "invalid-receipt",
  "probe-error",
  "probe-timeout",
  "unavailable"
] as const;

type AcceptanceActionSafeFinalReason = (typeof ACCEPTANCE_ACTION_SAFE_FINAL_REASONS)[number];

function acceptanceActionSafeFinalReason(value: unknown): AcceptanceActionSafeFinalReason {
  return ACCEPTANCE_ACTION_SAFE_FINAL_REASONS.includes(value as AcceptanceActionSafeFinalReason)
    ? (value as AcceptanceActionSafeFinalReason)
    : "unavailable";
}

export class AcceptanceActionNotDispatchedError extends Error {
  constructor(description: string, cause: unknown, finalReason?: unknown) {
    const reasonSuffix =
      finalReason === undefined ? "" : ` Final reason: ${acceptanceActionSafeFinalReason(finalReason)}.`;
    super(`${description} failed before its click boundary.${reasonSuffix}`, { cause });
    this.name = "AcceptanceActionNotDispatchedError";
  }
}

export async function invokeAcceptanceActionOnceWithAuthoritativeReceipt<T>({
  activate,
  receipt,
  authoritativeReceiptAfterActivationFailure,
  naturalDismissal,
  description
}: AuthoritativelyReceiptedOneShotAcceptanceAction<T>): Promise<T> {
  try {
    await activate();
  } catch (error) {
    if (error instanceof AcceptanceActionNotDispatchedError) throw error;
    const indeterminate = new IndeterminateAcceptanceActionError(description, error);
    try {
      return await authoritativeReceiptAfterActivationFailure();
    } catch (receiptError) {
      throw new AggregateError(
        [indeterminate, receiptError],
        `${description} did not settle and its authoritative receipt could not prove dispatch.`
      );
    }
  }

  return observeAcceptanceActionReceipt(receipt, naturalDismissal, description);
}

export function activateReplaceableAcceptanceLocator(
  locator: ReplaceableAcceptanceLocator,
  timeoutMs: number
): Promise<void> {
  return locator.click({ timeout: timeoutMs });
}

export async function activateExactAcceptanceElementOnce(
  target: ExactAcceptanceElement,
  timeoutMs: number,
  immediatelyBeforeClick?: () => void
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Exact acceptance-element activation requires a positive safe-integer timeout.");
  }
  if (immediatelyBeforeClick !== undefined && typeof immediatelyBeforeClick !== "function") {
    throw new TypeError("An acceptance click-boundary callback must be a function.");
  }
  const deadline = Date.now() + timeoutMs;
  const remaining = (description: string): number => {
    const remainingMs = deadline - Date.now();
    if (remainingMs < 1) {
      throw new Error(`Timed out waiting for ${description} after ${timeoutMs} ms.`);
    }
    return remainingMs;
  };

  const viewportDescription = "the exact acceptance element outer-viewport placement";
  try {
    const viewportTimeoutMs = remaining(viewportDescription);
    await withAcceptanceOperationDeadline(
      target.scrollIntoViewIfNeeded({ timeout: viewportTimeoutMs }),
      viewportTimeoutMs,
      viewportDescription
    );
  } catch (error) {
    throw new AcceptanceActionNotDispatchedError("The exact acceptance element", error);
  }

  const readinessDescription = "the exact acceptance element readiness";
  const readinessPollIntervalMs = 50;
  let finalReadinessReason: AcceptanceActionSafeFinalReason = "probe-error";
  try {
    for (;;) {
      if (Date.now() >= deadline) {
        throw new Error(
          `The exact acceptance element remained ${finalReadinessReason} after ${timeoutMs} ms of bounded readiness polling.`
        );
      }
      finalReadinessReason = "probe-error";
      const readinessReceipt = await probeAcceptanceBeforeDeadline(
        () =>
          target.evaluate((candidate) => {
            type ClickableElement = {
              readonly disabled?: boolean;
              readonly isConnected: boolean;
              readonly ownerDocument: {
                elementFromPoint(x: number, y: number): ClickableElement | null;
              };
              dataset: Record<string, string | undefined>;
              addEventListener(
                type: "click",
                listener: (event: { readonly isTrusted: boolean }) => void,
                options: { once: boolean }
              ): void;
              matches(selector: string): boolean;
              contains(node: ClickableElement | null): boolean;
              getAttribute(name: string): string | null;
              getBoundingClientRect(): {
                readonly left: number;
                readonly top: number;
                readonly width: number;
                readonly height: number;
              };
            };
            const element = candidate as ClickableElement;
            if (!element.isConnected) return "disconnected";
            if (
              element.disabled === true ||
              element.matches(":disabled") ||
              element.getAttribute("aria-disabled") === "true"
            )
              return "disabled";
            const rect = element.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return "geometry";
            const hit = element.ownerDocument.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            if (hit !== element && !element.contains(hit)) return "covered";
            element.dataset.openWranglerAcceptanceActivation = "pending";
            element.addEventListener(
              "click",
              (event) => {
                if (event.isTrusted) element.dataset.openWranglerAcceptanceActivation = "seen";
              },
              { once: true }
            );
            return "ready";
          }),
        deadline
      );
      if (readinessReceipt === undefined) {
        finalReadinessReason = "probe-timeout";
        throw new Error(`Timed out waiting for ${readinessDescription} after ${timeoutMs} ms.`);
      }
      if (
        readinessReceipt !== "ready" &&
        readinessReceipt !== "covered" &&
        readinessReceipt !== "disabled" &&
        readinessReceipt !== "disconnected" &&
        readinessReceipt !== "geometry"
      ) {
        finalReadinessReason = "invalid-receipt";
        throw new Error("The exact acceptance element returned an invalid bounded readiness receipt.");
      }
      if (readinessReceipt === "ready") break;
      finalReadinessReason = readinessReceipt;
      if (readinessReceipt === "disconnected") {
        throw new Error("The exact acceptance element disconnected before its click boundary.");
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs < 1) continue;
      await waitForPollInterval(Math.min(readinessPollIntervalMs, remainingMs));
    }
  } catch (error) {
    throw new AcceptanceActionNotDispatchedError("The exact acceptance element", error, finalReadinessReason);
  }

  immediatelyBeforeClick?.();
  let clickTimeoutMs: number;
  try {
    clickTimeoutMs = remaining("the exact acceptance element trusted click");
  } catch (error) {
    throw new AcceptanceActionNotDispatchedError("The exact acceptance element", error, "click-deadline");
  }
  await target.click({ force: true, timeout: clickTimeoutMs });
  const receiptDescription = "the exact acceptance element trusted-click receipt";
  const activation = await withAcceptanceOperationDeadline(
    target.evaluate(
      (element) =>
        (element as { readonly dataset: Record<string, string | undefined> }).dataset.openWranglerAcceptanceActivation
    ),
    remaining(receiptDescription),
    receiptDescription
  );
  if (activation !== "seen") {
    throw new Error("The exact acceptance element did not receive one trusted click.");
  }
}

async function observeAcceptanceActionReceipt<T>(
  receipt: () => Promise<T>,
  naturalDismissal: (() => Promise<void>) | undefined,
  description: string
): Promise<T> {
  const receiptResult = receipt();
  if (!naturalDismissal) return receiptResult;

  const [receiptOutcome, dismissalOutcome] = await Promise.allSettled([receiptResult, naturalDismissal()]);
  if (receiptOutcome.status === "rejected" && dismissalOutcome.status === "rejected") {
    throw new AggregateError(
      [receiptOutcome.reason, dismissalOutcome.reason],
      `${description} did not publish its receipt or dismiss its launch surface naturally.`
    );
  }
  if (receiptOutcome.status === "rejected") throw receiptOutcome.reason;
  if (dismissalOutcome.status === "rejected") throw dismissalOutcome.reason;
  return receiptOutcome.value;
}

export async function withAcceptanceOperationDeadline<T>(
  operation: PromiseLike<T>,
  timeoutMs: number,
  description: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${description} after ${timeoutMs} ms.`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function probeAcceptanceBeforeDeadline<T>(
  probe: () => PromiseLike<T>,
  deadline: number,
  now: () => number = Date.now
): Promise<T | undefined> {
  const remainingMs = deadline - now();
  if (remainingMs <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      Promise.resolve()
        .then(probe)
        .then(
          (value) => ({ kind: "fulfilled" as const, value }),
          (error: unknown) => ({ kind: "rejected" as const, error })
        ),
      new Promise<{ readonly kind: "timedOut" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timedOut" }), remainingMs);
      })
    ]);
    if (outcome.kind === "rejected") throw outcome.error;
    return outcome.kind === "fulfilled" ? outcome.value : undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function pollAcceptanceCondition(
  probe: () => Promise<boolean>,
  { timeoutMs, intervalMs, now = Date.now, wait = waitForPollInterval }: AcceptancePollOptions
): Promise<boolean> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Acceptance polling requires a positive safe-integer timeout.");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw new Error("Acceptance polling requires a positive safe-integer interval.");
  }

  const deadline = now() + timeoutMs;
  while (true) {
    if (await probe()) return true;
    const remainingMs = deadline - now();
    if (remainingMs <= 0) return false;
    await wait(Math.min(intervalMs, remainingMs));
  }
}

export async function acquirePreparedAcceptanceAction<T>({
  acquire,
  prepare,
  dispose,
  isRetryablePreparationError,
  timeoutMs,
  intervalMs,
  now = Date.now,
  wait = waitForPollInterval
}: PreparedAcceptanceActionOptions<T>): Promise<T | undefined> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Acceptance-action preparation requires a positive safe-integer timeout.");
  }
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw new Error("Acceptance-action preparation requires a positive safe-integer interval.");
  }

  const deadline = now() + timeoutMs;
  let firstAttempt = true;
  while (true) {
    if (!firstAttempt && now() >= deadline) return undefined;
    firstAttempt = false;

    let candidate: T | undefined;
    try {
      candidate = await acquire();
    } catch (error) {
      if (!isRetryablePreparationError(error)) throw error;
    }

    if (candidate !== undefined) {
      let transferred = false;
      try {
        await prepare(candidate);
        transferred = true;
        return candidate;
      } catch (error) {
        if (!isRetryablePreparationError(error)) throw error;
      } finally {
        if (!transferred) await dispose(candidate);
      }
    }

    const remainingMs = deadline - now();
    if (remainingMs <= 0) return undefined;
    await wait(Math.min(intervalMs, remainingMs));
  }
}

export async function probeRendererButtonReadiness(
  button: RendererButtonProbe,
  enabledProbeTimeoutMs: number,
  requireEnabled = true
): Promise<boolean> {
  if ((await button.count()) !== 1) return false;
  if (!(await button.isVisible())) return false;
  return !requireEnabled || button.isEnabled({ timeout: enabledProbeTimeoutMs });
}

export async function diagnoseThenReacquireAcceptanceAction<T, D>({
  timeoutMs,
  diagnose,
  reacquire,
  now = Date.now
}: AcceptanceFailureReacquisitionOptions<T, D>): Promise<{
  readonly action: T | undefined;
  readonly diagnostics: D;
}> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("Acceptance failure reacquisition requires a positive safe-integer timeout.");
  }
  const deadline = now() + timeoutMs;
  const diagnostics = await diagnose(deadline);
  const action = await reacquire(deadline);
  return { action, diagnostics };
}

export async function pressKeyboardKeyPairWithoutTransitionGap(keyboard: KeyboardKeyPair, key: string): Promise<void> {
  // Playwright's press() awaits key-down before it queues key-up. A transitioning
  // QuickInput can close and show its successor during that acknowledgement, so
  // queue both genuine keyboard events first and then await both responses.
  const keyDown = keyboard.down(key);
  const keyUp = keyboard.up(key);
  const [keyDownResult, keyUpResult] = await Promise.allSettled([keyDown, keyUp]);
  if (keyDownResult.status === "rejected" && keyUpResult.status === "rejected") {
    throw new AggregateError(
      [keyDownResult.reason, keyUpResult.reason],
      "Both transitioning-QuickInput keyboard events failed."
    );
  }
  if (keyDownResult.status === "rejected") throw keyDownResult.reason;
  if (keyUpResult.status === "rejected") throw keyUpResult.reason;
}

export function isRetiredRendererTarget(workbench: PageLifecycle, page: PageLifecycle, frame: FrameLifecycle): boolean {
  return (page !== workbench && page.isClosed()) || (frame !== workbench.mainFrame() && frame.isDetached());
}

export function ignoreRetiredRendererProbeFailure(
  workbench: PageLifecycle,
  browser: BrowserLifecycle | null,
  page: PageLifecycle,
  frame: FrameLifecycle,
  error: unknown
): void {
  if (
    workbench.isClosed() ||
    (browser !== null && !browser.isConnected()) ||
    !isRetiredRendererTarget(workbench, page, frame)
  ) {
    throw error;
  }
}

function waitForPollInterval(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}
