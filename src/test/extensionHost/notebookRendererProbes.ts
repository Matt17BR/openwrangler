import * as vscode from "vscode";
import type { Browser, ConsoleMessage, ElementHandle, Frame, Page, Request, Response } from "playwright-core";
import { OPEN_WRANGLER_MIME_V2 } from "../../shared/notebookOutput";
import {
  activateExactAcceptanceElementOnce,
  ignoreRetiredRendererProbeFailure,
  isRetiredRendererTarget,
  withAcceptanceOperationDeadline
} from "./playwrightLifecycle";
import { findExactActiveNotebookRendererButton } from "./notebookRendererFrame";
import { WORKBENCH_DIAGNOSTIC_TIMEOUT_MS, WORKBENCH_PLAYWRIGHT_TIMEOUT_MS } from "./workbenchUiProbes";
import { openWranglerWebviewTargets, rendererTargetDiagnostic } from "./webviewTargetProbes";

const NOTEBOOK_RENDERER_DISCOVERY_TIMEOUT_MS = 30_000;
const NOTEBOOK_RENDERER_PROBE_TIMEOUT_MS = 1_000;
const NOTEBOOK_RENDERER_ACTION_STABLE_MS = 750;
export const NOTEBOOK_RENDERER_TARGET_LIMIT = 64;
const NOTEBOOK_RENDERER_DIAGNOSTIC_TARGET_LIMIT = 24;

export interface NotebookRendererLoadSnapshot {
  readonly rendererResponses: readonly number[];
  readonly rendererRequestFailures: readonly string[];
  readonly pageErrors: readonly string[];
  readonly consoleErrors: readonly string[];
}

export interface NotebookRendererLoadObserver {
  snapshot(): NotebookRendererLoadSnapshot;
  dispose(): void;
}

export interface NotebookRendererButton {
  readonly page: Page;
  readonly frame: Frame;
  scrollIntoViewIfNeeded(options?: { readonly timeout?: number }): Promise<void>;
  click(options?: { readonly force?: boolean; readonly timeout?: number }): Promise<void>;
  boundingBox(): Promise<{
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null>;
  evaluate<Result>(pageFunction: (element: unknown) => Result | Promise<Result>): Promise<Result>;
  dispose(): Promise<void>;
}

export async function activateNotebookRendererButtonOnce(
  workbench: Page,
  button: NotebookRendererButton,
  immediatelyBeforeClick?: () => void
): Promise<void> {
  const deadline = Date.now() + WORKBENCH_PLAYWRIGHT_TIMEOUT_MS;
  await withAcceptanceOperationDeadline(
    workbench.bringToFront(),
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
    "the private editor workbench to come to front"
  );
  const remainingMs = deadline - Date.now();
  if (remainingMs < 1) {
    throw new Error(`Timed out waiting for the notebook renderer action after ${WORKBENCH_PLAYWRIGHT_TIMEOUT_MS} ms.`);
  }
  await activateExactAcceptanceElementOnce(button, remainingMs, immediatelyBeforeClick);
}

export function observeNotebookRendererLoad(workbench: Page): NotebookRendererLoadObserver {
  const rendererResponses: number[] = [];
  const rendererRequestFailures: string[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const append = (target: string[], value: string): void => {
    if (target.length >= 8) return;
    const normalized = value.replaceAll(/\s+/gu, " ").trim();
    target.push(normalized.slice(0, 512));
  };
  const isRendererRequest = (url: string): boolean => url.includes("notebookRenderer.js");
  const onResponse = (response: Response): void => {
    if (isRendererRequest(response.url()) && rendererResponses.length < 8) {
      rendererResponses.push(response.status());
    }
  };
  const onRequestFailed = (request: Request): void => {
    if (isRendererRequest(request.url())) {
      append(rendererRequestFailures, request.failure()?.errorText ?? "unknown request failure");
    }
  };
  const onPageError = (error: Error): void => {
    append(pageErrors, `${error.name}: ${error.message}`);
  };
  const onConsole = (message: ConsoleMessage): void => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (!/(?:module|notebook|renderer|open\s*wrangler|openwrangler)/iu.test(text)) return;
    append(consoleErrors, text);
  };

  workbench.on("response", onResponse);
  workbench.on("requestfailed", onRequestFailed);
  workbench.on("pageerror", onPageError);
  workbench.on("console", onConsole);
  return {
    snapshot: () => ({
      rendererResponses: [...rendererResponses],
      rendererRequestFailures: [...rendererRequestFailures],
      pageErrors: [...pageErrors],
      consoleErrors: [...consoleErrors]
    }),
    dispose: () => {
      workbench.off("response", onResponse);
      workbench.off("requestfailed", onRequestFailed);
      workbench.off("pageerror", onPageError);
      workbench.off("console", onConsole);
    }
  };
}

export async function waitForNotebookRendererButton(
  workbench: Page,
  label: string,
  buttonName = "Open in Open Wrangler"
): Promise<NotebookRendererButton> {
  const deadline = Date.now() + NOTEBOOK_RENDERER_DISCOVERY_TIMEOUT_MS;
  discovery: do {
    const browser = workbench.context().browser();
    assertNotebookRendererLifecycle(workbench, browser);
    const targets = openWranglerWebviewTargets(workbench, browser, NOTEBOOK_RENDERER_TARGET_LIMIT);
    const nestedButtons: NotebookRendererButton[] = [];
    let returnedNestedButton: NotebookRendererButton | undefined;
    try {
      for (const target of targets) {
        if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
        try {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) break discovery;
          const probeTimeoutMs = Math.min(NOTEBOOK_RENDERER_PROBE_TIMEOUT_MS, remainingMs);
          const nested = await resolveNestedNotebookRendererButtonWithDeadline(
            target.frame,
            label,
            buttonName,
            probeTimeoutMs
          );
          if (nested) nestedButtons.push(nested);
        } catch (error) {
          const discoveryExpired = Date.now() >= deadline;
          if (!(discoveryExpired && isNestedNotebookRendererProbeDeadline(error))) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
          }
          if (discoveryExpired) break discovery;
        }
      }
      if (nestedButtons.length === 1) {
        const candidate = nestedButtons[0]!;
        const remainingMs = deadline - Date.now();
        if (remainingMs > 0) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(NOTEBOOK_RENDERER_ACTION_STABLE_MS, remainingMs))
          );
          try {
            const [ready, box] = await Promise.all([
              candidate.evaluate((element) => {
                type RendererActionElement = {
                  readonly isConnected: boolean;
                  readonly disabled?: boolean;
                  getAttribute(name: string): string | null;
                };
                const action = element as RendererActionElement;
                return (
                  action.isConnected && action.disabled !== true && action.getAttribute("aria-disabled") !== "true"
                );
              }),
              candidate.boundingBox()
            ]);
            if (ready && box && box.width > 0 && box.height > 0) {
              returnedNestedButton = candidate;
              return returnedNestedButton;
            }
          } catch (error) {
            ignoreRetiredRendererProbeFailure(
              workbench,
              workbench.context().browser(),
              candidate.page,
              candidate.frame,
              error
            );
          }
        }
      }
    } finally {
      await Promise.allSettled(
        nestedButtons.filter((button) => button !== returnedNestedButton).map((button) => button.dispose())
      );
    }

    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, Math.max(0, deadline - Date.now()))));
  } while (Date.now() < deadline);

  const browser = workbench.context().browser();
  assertNotebookRendererLifecycle(workbench, browser);
  const diagnostics = await notebookRendererDiagnostics(workbench, browser, label, buttonName);
  assertNotebookRendererLifecycle(workbench, browser);
  throw new Error(`Timed out waiting for the exact notebook renderer action: ${JSON.stringify(diagnostics)}`);
}

export async function resolveNestedNotebookRendererButtonWithDeadline(
  frame: Frame,
  label: string,
  buttonName: string,
  timeoutMs: number
): Promise<NotebookRendererButton | undefined> {
  const pending = resolveNestedNotebookRendererButton(frame, label, buttonName);
  try {
    return await withAcceptanceOperationDeadline(
      pending,
      timeoutMs,
      "the nested notebook renderer action readiness probe"
    );
  } catch (error) {
    void pending.then((button) => button?.dispose()).catch(() => undefined);
    throw error;
  }
}

export async function resolveNestedNotebookRendererButton(
  frame: Frame,
  label: string,
  buttonName: string
): Promise<NotebookRendererButton | undefined> {
  const raw = await frame.evaluateHandle(findExactActiveNotebookRendererButton, {
    expectedLabel: label,
    expectedButtonName: buttonName
  });
  const element = raw.asElement() as ElementHandle<unknown> | null;
  if (!element) {
    await raw.dispose();
    return undefined;
  }
  try {
    const [visible, enabled, box] = await Promise.all([
      element.isVisible(),
      element.isEnabled(),
      element.boundingBox()
    ]);
    if (!visible || !enabled || !box || box.width <= 0 || box.height <= 0) {
      await element.dispose();
      return undefined;
    }
  } catch (error) {
    await element.dispose().catch(() => undefined);
    throw error;
  }
  return {
    page: frame.page(),
    frame,
    scrollIntoViewIfNeeded: (options) => element.scrollIntoViewIfNeeded(options),
    click: (options) => element.click(options),
    boundingBox: () => element.boundingBox(),
    evaluate: <Result>(pageFunction: (candidate: unknown) => Result | Promise<Result>) =>
      element.evaluate(pageFunction),
    dispose: () => element.dispose()
  };
}

export function isNestedNotebookRendererProbeDeadline(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("Timed out waiting for the nested notebook renderer action readiness probe after ")
  );
}

export function assertNotebookRendererLifecycle(workbench: Page, browser: Browser | null): void {
  if (workbench.isClosed()) throw new Error("The editor workbench closed during notebook renderer discovery.");
  if (browser !== null && !browser.isConnected()) {
    throw new Error("The editor CDP browser disconnected during notebook renderer discovery.");
  }
}

export async function notebookRendererDiagnostics(
  workbench: Page,
  browser: Browser | null,
  label: string,
  buttonName: string
): Promise<unknown> {
  const targets = openWranglerWebviewTargets(workbench, browser, NOTEBOOK_RENDERER_DIAGNOSTIC_TARGET_LIMIT);
  try {
    const diagnostics = await withAcceptanceOperationDeadline(
      Promise.all(
        targets.map(async (target) => {
          if (isRetiredRendererTarget(workbench, target.page, target.frame)) {
            return rendererTargetDiagnostic(target, { retired: true });
          }
          try {
            const preview = target.frame.locator("section.openwrangler-notebook").filter({
              hasText: `Open Wrangler preview: ${label}`
            });
            const button = preview.getByRole("button", { name: buttonName, exact: true });
            const [
              previewCount,
              buttonCount,
              readyState,
              bodyChildren,
              bodyDescendants,
              alerts,
              tables,
              preformatted,
              moduleScripts,
              selectedOutputMimes,
              notebookBacklayerContainers,
              notebookBacklayerCells,
              notebookBacklayerOutputs,
              notebookBacklayerRenderedOutputs,
              notebookBacklayerRendererErrors,
              selectedOutputGeometry
            ] = await Promise.all([
              preview.count(),
              button.count(),
              target.frame.locator(":root").evaluate((root) => root.ownerDocument.readyState),
              target.frame.locator("body > *").count(),
              target.frame.locator("body *").count(),
              target.frame.locator('[role="alert"]').count(),
              target.frame.locator("table").count(),
              target.frame.locator("pre").count(),
              target.frame.locator('script[type="module"]').count(),
              target.frame.locator(".output-inner-container[output-mime-type]").evaluateAll((elements) =>
                elements
                  .slice(0, 16)
                  .map((element) => element.getAttribute("output-mime-type"))
                  .filter((mime): mime is string => typeof mime === "string")
              ),
              target.frame.locator("#container").count(),
              target.frame.locator(".cell_container").count(),
              target.frame.locator(".output_container").count(),
              target.frame.locator(".output").count(),
              target.frame.locator(".no-renderer-error").count(),
              target.frame.locator(".output-inner-container[output-mime-type]").evaluateAll((elements) =>
                elements.slice(0, 16).map((element) => {
                  const rect = element.getBoundingClientRect();
                  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
                  const mime = element.getAttribute("output-mime-type") ?? "missing";
                  return [
                    mime,
                    Math.round(rect.width),
                    Math.round(rect.height),
                    Math.round(rect.left),
                    Math.round(rect.top),
                    style?.display ?? "unknown",
                    style?.visibility ?? "unknown",
                    element.isConnected ? "connected" : "detached"
                  ].join(":");
                })
              )
            ]);
            const [firstButtonVisible, firstButtonEnabled] =
              buttonCount > 0
                ? await Promise.all([
                    button.first().isVisible(),
                    button.first().isEnabled({ timeout: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS })
                  ])
                : [false, false];
            const nestedGuest = await nestedNotebookRendererDiagnostics(target.frame, label, buttonName);
            return rendererTargetDiagnostic(target, {
              retired: false,
              previewCount,
              buttonCount,
              readyState:
                readyState === "loading" || readyState === "interactive" || readyState === "complete"
                  ? readyState
                  : "unavailable",
              bodyChildren,
              bodyDescendants,
              alerts,
              tables,
              preformatted,
              moduleScripts,
              selectedOutputMimes: selectedOutputMimes.join(","),
              notebookBacklayerContainers,
              notebookBacklayerCells,
              notebookBacklayerOutputs,
              notebookBacklayerRenderedOutputs,
              notebookBacklayerRendererErrors,
              selectedOutputGeometry: selectedOutputGeometry.join(","),
              firstButtonVisible,
              firstButtonEnabled,
              ...nestedGuest
            });
          } catch (error) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
            return rendererTargetDiagnostic(target, { retired: true });
          }
        })
      ),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "bounded notebook renderer diagnostics"
    );
    assertNotebookRendererLifecycle(workbench, browser);
    return diagnostics;
  } catch (error) {
    assertNotebookRendererLifecycle(workbench, browser);
    if (error instanceof Error && error.message.startsWith("Timed out waiting for bounded notebook renderer")) {
      return "unavailable within the diagnostics deadline";
    }
    throw error;
  }
}

export async function nestedNotebookRendererDiagnostics(
  frame: Frame,
  label: string,
  buttonName: string
): Promise<Record<string, boolean | number | string>> {
  return frame.evaluate(
    ({ expectedLabel, expectedButtonName }) => {
      type Rect = { readonly width: number; readonly height: number };
      type NestedDocument = NestedElement & { readonly readyState: string };
      type NestedElement = {
        readonly contentDocument?: NestedDocument | null;
        readonly isConnected: boolean;
        readonly textContent: string | null;
        getBoundingClientRect(): Rect;
        querySelector(selector: string): NestedElement | null;
        querySelectorAll(selector: string): ArrayLike<NestedElement>;
      };
      const outerDocument = (globalThis as unknown as { readonly document: NestedDocument }).document;
      const activeFrames = Array.from(outerDocument.querySelectorAll("iframe#active-frame"));
      const pendingFrames = Array.from(outerDocument.querySelectorAll("iframe#pending-frame"));
      const innerDocument = activeFrames.length === 1 ? activeFrames[0]?.contentDocument : undefined;
      const empty = {
        nestedActiveFrames: activeFrames.length,
        nestedPendingFrames: pendingFrames.length,
        nestedGuestAccessible: false,
        nestedGuestReadyState: "unavailable",
        nestedContainers: 0,
        nestedCells: 0,
        nestedOutputs: 0,
        nestedRenderedOutputs: 0,
        nestedRendererErrors: 0,
        nestedPreviewCount: 0,
        nestedButtonCount: 0,
        nestedPreviewWidth: 0,
        nestedPreviewHeight: 0,
        nestedButtonWidth: 0,
        nestedButtonHeight: 0
      };
      if (!innerDocument) return empty;

      const titlePrefix = `Open Wrangler preview: ${expectedLabel} (`;
      const previews = Array.from(innerDocument.querySelectorAll("section.openwrangler-notebook")).filter((section) =>
        (section.querySelector("header > span")?.textContent ?? "").startsWith(titlePrefix)
      );
      const buttons = previews.flatMap((section) =>
        Array.from(section.querySelectorAll("button")).filter(
          (button) => button.isConnected && (button.textContent ?? "").trim() === expectedButtonName
        )
      );
      const previewRect = previews.length === 1 ? previews[0]!.getBoundingClientRect() : undefined;
      const buttonRect = buttons.length === 1 ? buttons[0]!.getBoundingClientRect() : undefined;
      return {
        nestedActiveFrames: activeFrames.length,
        nestedPendingFrames: pendingFrames.length,
        nestedGuestAccessible: true,
        nestedGuestReadyState:
          innerDocument.readyState === "loading" ||
          innerDocument.readyState === "interactive" ||
          innerDocument.readyState === "complete"
            ? innerDocument.readyState
            : "unavailable",
        nestedContainers: innerDocument.querySelectorAll("#container").length,
        nestedCells: innerDocument.querySelectorAll(".cell_container").length,
        nestedOutputs: innerDocument.querySelectorAll(".output_container").length,
        nestedRenderedOutputs: innerDocument.querySelectorAll(".output").length,
        nestedRendererErrors: innerDocument.querySelectorAll(".no-renderer-error").length,
        nestedPreviewCount: previews.length,
        nestedButtonCount: buttons.length,
        nestedPreviewWidth: Math.round(previewRect?.width ?? 0),
        nestedPreviewHeight: Math.round(previewRect?.height ?? 0),
        nestedButtonWidth: Math.round(buttonRect?.width ?? 0),
        nestedButtonHeight: Math.round(buttonRect?.height ?? 0)
      };
    },
    { expectedLabel: label, expectedButtonName: buttonName }
  );
}

export function releasedNotebookRendererHostDiagnostics(
  notebook: vscode.NotebookDocument,
  cellIndex: number
): Record<string, boolean | number> {
  const mimes = notebook.cellAt(cellIndex).outputs.flatMap((output) => output.items.map((item) => item.mime));
  const displayOrder = vscode.workspace
    .getConfiguration("notebook", notebook.uri)
    .get<unknown[]>("displayOrder", [])
    .filter((item): item is string => typeof item === "string");
  return {
    outputMimeCount: mimes.length,
    customMimeIndex: mimes.indexOf(OPEN_WRANGLER_MIME_V2),
    htmlMimeIndex: mimes.indexOf("text/html"),
    plainMimeIndex: mimes.indexOf("text/plain"),
    displayOrderCount: displayOrder.length,
    customDisplayOrderIndex: displayOrder.indexOf(OPEN_WRANGLER_MIME_V2),
    htmlDisplayOrderIndex: displayOrder.indexOf("text/html"),
    plainDisplayOrderIndex: displayOrder.indexOf("text/plain")
  };
}
