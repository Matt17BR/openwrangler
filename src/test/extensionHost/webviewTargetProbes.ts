import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import type { Browser, Frame, Locator, Page } from "playwright-core";
import {
  diagnoseThenReacquireAcceptanceAction,
  ignoreRetiredRendererProbeFailure,
  isRetiredRendererTarget,
  pressKeyboardKeyPairWithoutTransitionGap,
  probeRendererButtonReadiness,
  withAcceptanceOperationDeadline
} from "./playwrightLifecycle";
import { findCurrentWebviewAction, waitForReplaceableWebviewAction } from "./webviewActionDiscovery";
import { exactSessionApp, sameRendererSynchronizationReceipt } from "./acknowledgedRenderer";
import { sameAcceptanceExecutable } from "./dependencyInstallLifecycleFixture";
import { isOpenWranglerSessionTab } from "./packagedSessionPanelLifecycle";
import type { TestApi } from "./extensionHostTestApi";
import { classifyRendererUrl, prioritizeNewestRendererTargets } from "./webviewTargetOrdering";
import {
  WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
  boundedImportOptionDiagnostics,
  recordAcceptanceProgress,
  waitForImportNaturalKeyboardFocus,
  waitForImportQuickInput
} from "./workbenchUiProbes";

export const OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS = 30_000;
export const OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT = 64;
export const OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT = 24;

export async function waitForOpenWranglerGridTarget(
  workbench: Page,
  testing: TestApi,
  expectedSessionId: string,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
): Promise<OpenWranglerWebviewTarget> {
  const deadline = Date.now() + OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS;
  do {
    const browser = workbench.context().browser();
    const target = await findCurrentOpenWranglerGridTarget(
      workbench,
      browser,
      testing,
      expectedSessionId,
      expectedRendererSynchronizationReceipt
    );
    if (target) return target;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);

  const { action: reacquiredTarget, diagnostics } = await diagnoseThenReacquireAcceptanceAction({
    timeoutMs: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
    diagnose: async (failureDeadline) => {
      const browser = workbench.context().browser();
      assertOpenWranglerWebviewLifecycle(workbench, browser);
      return openWranglerGridDiagnostics(workbench, browser, expectedSessionId, failureDeadline);
    },
    reacquire: async (failureDeadline) =>
      findCurrentOpenWranglerGridTarget(
        workbench,
        workbench.context().browser(),
        testing,
        expectedSessionId,
        expectedRendererSynchronizationReceipt,
        failureDeadline
      )
  });
  if (reacquiredTarget) return reacquiredTarget;

  assertOpenWranglerWebviewLifecycle(workbench, workbench.context().browser());
  const active = testing.activeSession();
  throw new Error(
    "The editor journey did not expose the expected live Open Wrangler grid. " +
      `State: ${JSON.stringify({
        expectedSessionId,
        activeSession:
          active === undefined
            ? undefined
            : {
                sessionId: active.sessionId,
                sourceLabel: active.metadata.source.label,
                revision: active.metadata.revision
              },
        coordinator: testing.diagnostics(),
        panelHydrated: testing.panelHydrated(expectedSessionId),
        activeTab: activeEditorTabDiagnostic(),
        webviews: diagnostics
      })}`
  );
}

export async function findCurrentOpenWranglerGridTarget(
  workbench: Page,
  browser: Browser | null,
  testing: TestApi,
  expectedSessionId: string,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>,
  deadline?: number
): Promise<OpenWranglerWebviewTarget | undefined> {
  assertOpenWranglerWebviewLifecycle(workbench, browser);
  if (deadline !== undefined && Date.now() >= deadline) return undefined;
  for (const target of openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT)) {
    if (deadline !== undefined && Date.now() >= deadline) return undefined;
    if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
    try {
      const app = await exactSessionApp(
        target.frame,
        expectedSessionId,
        expectedRendererSynchronizationReceipt?.syncId
      );
      if (deadline !== undefined && Date.now() >= deadline) return undefined;
      if (!app) continue;
      const grid = app.locator('[data-testid="data-grid-scroller"] [role="grid"]').first();
      if ((await grid.count()) === 0 || !(await grid.isVisible())) continue;
      if (deadline !== undefined && Date.now() >= deadline) return undefined;
      if (
        expectedRendererSynchronizationReceipt &&
        !sameRendererSynchronizationReceipt(
          expectedRendererSynchronizationReceipt,
          testing.panelSynchronizationReceipt(expectedSessionId)
        )
      ) {
        continue;
      }
      return target;
    } catch (error) {
      ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
    }
  }
  return undefined;
}

export async function waitForExactSessionWebviewButton(
  workbench: Page,
  testing: TestApi,
  expectedSessionId: string,
  name: string,
  requireEnabled = false,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
): Promise<Locator> {
  return (
    await waitForExactSessionWebviewAction(
      workbench,
      testing,
      expectedSessionId,
      name,
      requireEnabled,
      expectedRendererSynchronizationReceipt
    )
  ).action;
}

export async function waitForExactSessionWebviewAction(
  workbench: Page,
  testing: TestApi,
  expectedSessionId: string,
  name: string,
  requireEnabled = false,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
): Promise<{ target: OpenWranglerWebviewTarget; action: Locator }> {
  const deadline = Date.now() + OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS;
  do {
    const browser = workbench.context().browser();
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    for (const target of openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT)) {
      if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
      try {
        const app = await exactSessionApp(
          target.frame,
          expectedSessionId,
          expectedRendererSynchronizationReceipt?.syncId
        );
        if (!app) continue;
        const grid = app.locator('[data-testid="data-grid-scroller"] [role="grid"]').first();
        if ((await grid.count()) === 0 || !(await grid.isVisible())) continue;
        const button = app.getByRole("button", { name, exact: true }).first();
        if ((await button.count()) === 0 || !(await button.isVisible())) continue;
        if (requireEnabled && !(await button.isEnabled())) continue;
        if (
          expectedRendererSynchronizationReceipt &&
          !sameRendererSynchronizationReceipt(
            expectedRendererSynchronizationReceipt,
            testing.panelSynchronizationReceipt(expectedSessionId)
          )
        ) {
          continue;
        }
        return { target, action: button };
      } catch (error) {
        ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);

  const browser = workbench.context().browser();
  assertOpenWranglerWebviewLifecycle(workbench, browser);
  const diagnostics = await openWranglerGridDiagnostics(workbench, browser, expectedSessionId);
  throw new Error(
    `The editor journey did not expose the exact Open Wrangler session ${JSON.stringify(name)} button. ` +
      `State: ${JSON.stringify({
        expectedSessionId,
        requireEnabled,
        expectedRendererSynchronizationReceipt,
        activeSession: testing.activeSession()?.sessionId,
        coordinator: testing.diagnostics(),
        panelHydrated: testing.panelHydrated(expectedSessionId),
        activeTab: activeEditorTabDiagnostic(),
        webviews: diagnostics
      })}`
  );
}

export async function waitForOpenWranglerWebviewButton(
  workbench: Page,
  name: string,
  requireEnabled = false
): Promise<Locator> {
  return (await waitForOpenWranglerWebviewAction(workbench, name, requireEnabled)).action;
}

interface OpenWranglerWebviewAction {
  target: OpenWranglerWebviewTarget;
  action: Locator;
}

export async function waitForOpenWranglerWebviewAction(
  workbench: Page,
  name: string,
  requireEnabled = false
): Promise<OpenWranglerWebviewAction> {
  return waitForReplaceableWebviewAction({
    name,
    requireEnabled,
    discoveryTimeoutMs: OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
    diagnosticTimeoutMs: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
    findCurrent: (deadline) =>
      findCurrentOpenWranglerWebviewAction(workbench, workbench.context().browser(), name, requireEnabled, deadline),
    diagnose: async (failureDeadline) => {
      const browser = workbench.context().browser();
      assertOpenWranglerWebviewLifecycle(workbench, browser);
      return openWranglerWebviewDiagnostics(workbench, browser, name, failureDeadline);
    },
    assertLifecycle: () => assertOpenWranglerWebviewLifecycle(workbench, workbench.context().browser())
  });
}

export async function findCurrentOpenWranglerWebviewAction(
  workbench: Page,
  browser: Browser | null,
  name: string,
  requireEnabled: boolean,
  deadline: number
): Promise<OpenWranglerWebviewAction | undefined> {
  return findCurrentWebviewAction({
    name,
    requireEnabled,
    deadline,
    targets: () => openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT),
    isRetired: (target) => isRetiredRendererTarget(workbench, target.page, target.frame),
    actionForTarget: (target, accessibleName) =>
      target.frame.getByRole("button", { name: accessibleName, exact: true }).first(),
    probe: probeRendererButtonReadiness,
    withinDeadline: withAcceptanceOperationDeadline,
    assertLifecycle: () => assertOpenWranglerWebviewLifecycle(workbench, browser),
    ignoreProbeFailure: (target, error) =>
      ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error)
  });
}

interface OpenWranglerWebviewTarget {
  page: Page;
  frame: Frame;
  pageIndex: number;
  frameIndex: number;
  isWorkbenchPage: boolean;
  isMainFrame: boolean;
  protocol: string;
  isWebview: boolean;
  isOpenWranglerWebview: boolean;
}

export function openWranglerWebviewTargets(
  workbench: Page,
  browser: Browser | null,
  limit: number
): OpenWranglerWebviewTarget[] {
  const discovered = browser?.contexts().flatMap((context) => context.pages()) ?? [workbench];
  const pages = [workbench, ...discovered.filter((candidate) => candidate !== workbench && !candidate.isClosed())];
  const uniquePages = pages.filter((candidate, index) => pages.indexOf(candidate) === index);
  const targets: OpenWranglerWebviewTarget[] = [];
  for (const [pageIndex, candidate] of uniquePages.entries()) {
    if (candidate !== workbench && candidate.isClosed()) continue;
    const frames = candidate
      .frames()
      .map((frame, frameIndex) => ({ frame, frameIndex, classification: classifyRendererUrl(frame.url()) }));
    for (const { frame, frameIndex, classification } of frames) {
      targets.push({
        page: candidate,
        frame,
        pageIndex,
        frameIndex,
        isWorkbenchPage: candidate === workbench,
        isMainFrame: frame === candidate.mainFrame(),
        ...classification
      });
    }
  }
  return prioritizeNewestRendererTargets(targets, limit);
}

export function assertOpenWranglerWebviewLifecycle(workbench: Page, browser: Browser | null): void {
  if (workbench.isClosed()) throw new Error("The editor workbench closed during Open Wrangler webview discovery.");
  if (browser !== null && !browser.isConnected()) {
    throw new Error("The editor CDP browser disconnected during Open Wrangler webview discovery.");
  }
}

export function activeEditorTabDiagnostic(): Record<string, boolean | string> {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab?.input;
  const constructorName =
    typeof input === "object" && input !== null
      ? (input as { constructor?: { name?: unknown } }).constructor?.name
      : undefined;
  const viewType =
    typeof input === "object" &&
    input !== null &&
    "viewType" in input &&
    typeof (input as { viewType?: unknown }).viewType === "string"
      ? (input as { viewType: string }).viewType
      : "";
  return {
    label: tab?.label ?? "",
    inputType: typeof constructorName === "string" ? constructorName : typeof input,
    viewType,
    isOpenWranglerSession: tab ? isOpenWranglerSessionTab(tab) : false
  };
}

export async function openWranglerGridDiagnostics(
  workbench: Page,
  browser: Browser | null,
  expectedSessionId: string,
  deadline?: number
): Promise<unknown> {
  const allTargets = openWranglerWebviewTargets(workbench, browser, Number.MAX_SAFE_INTEGER);
  const targets = allTargets.slice(0, OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT);
  const summary = {
    totalTargets: allTargets.length,
    openWranglerTargets: allTargets.filter((target) => target.isOpenWranglerWebview).length,
    diagnosedTargets: targets.length
  };
  const remainingMs = deadline === undefined ? WORKBENCH_DIAGNOSTIC_TIMEOUT_MS : deadline - Date.now();
  if (remainingMs <= 0) return { ...summary, targets: "unavailable within the diagnostics deadline" };
  try {
    const targetsState = await withAcceptanceOperationDeadline(
      Promise.all(
        targets.map(async (target) => {
          if (isRetiredRendererTarget(workbench, target.page, target.frame)) {
            return rendererTargetDiagnostic(target, { retired: true, attached: false });
          }
          try {
            const apps = target.frame.locator("main.app");
            const sessionIds = (
              await target.frame.locator("main.app[data-session-id]").evaluateAll((elements) =>
                elements
                  .map((element) => element.getAttribute("data-session-id") ?? "")
                  .filter((sessionId) => sessionId.length > 0)
                  .slice(0, 4)
              )
            ).join(",");
            const exactApp = await exactSessionApp(target.frame, expectedSessionId);
            const exactGrid = exactApp?.locator('[data-testid="data-grid-scroller"] [role="grid"]').first();
            const [roots, appCount, gridCount, exactAppVisible, exactGridCount, exactGridVisible] = await Promise.all([
              target.frame.locator("#root").count(),
              apps.count(),
              target.frame.locator('[data-testid="data-grid-scroller"] [role="grid"]').count(),
              exactApp?.isVisible() ?? Promise.resolve(false),
              exactGrid?.count() ?? Promise.resolve(0),
              exactGrid?.isVisible() ?? Promise.resolve(false)
            ]);
            return rendererTargetDiagnostic(target, {
              retired: false,
              attached: !target.frame.isDetached(),
              roots,
              apps: appCount,
              grids: gridCount,
              sessionIds,
              exactAppVisible,
              exactGridCount,
              exactGridVisible
            });
          } catch (error) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
            return rendererTargetDiagnostic(target, { retired: true, attached: false });
          }
        })
      ),
      remainingMs,
      "bounded exact-session Open Wrangler grid diagnostics"
    );
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    return { ...summary, targets: targetsState };
  } catch (error) {
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    if (error instanceof Error && error.message.startsWith("Timed out waiting for bounded exact-session")) {
      return { ...summary, targets: "unavailable within the diagnostics deadline" };
    }
    throw error;
  }
}

export async function openWranglerWebviewDiagnostics(
  workbench: Page,
  browser: Browser | null,
  name: string,
  deadline: number
): Promise<unknown> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return "unavailable within the diagnostics deadline";
  const targets = openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT);
  try {
    const diagnostics = await withAcceptanceOperationDeadline(
      Promise.all(
        targets.map(async (target) => {
          if (isRetiredRendererTarget(workbench, target.page, target.frame)) {
            return rendererTargetDiagnostic(target, { retired: true });
          }
          try {
            const button = target.frame.getByRole("button", { name, exact: true });
            const [readyState, roots, appWorkspaces, contentSecurityPolicies, scripts, buttons] = await Promise.all([
              target.frame.locator(":root").evaluate((root) => root.ownerDocument.readyState),
              target.frame.locator("#root").count(),
              target.frame.locator('[data-testid="app-workspace"]').count(),
              target.frame.locator('meta[http-equiv="Content-Security-Policy"]').count(),
              target.frame.locator("script").count(),
              button.count()
            ]);
            const firstButton = button.first();
            const firstButtonVisible = buttons > 0 ? await firstButton.isVisible() : false;
            const firstButtonEnabled = buttons > 0 ? await firstButton.isEnabled() : false;
            const firstButtonAriaBusy = buttons > 0 ? ((await firstButton.getAttribute("aria-busy")) ?? "") : "";
            return rendererTargetDiagnostic(target, {
              readyState:
                readyState === "loading" || readyState === "interactive" || readyState === "complete"
                  ? readyState
                  : "unavailable",
              roots,
              appWorkspaces,
              contentSecurityPolicies,
              scripts,
              buttons,
              firstButtonVisible,
              firstButtonEnabled,
              firstButtonAriaBusy
            });
          } catch (error) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
            return rendererTargetDiagnostic(target, { retired: true });
          }
        })
      ),
      remainingMs,
      "bounded Open Wrangler webview diagnostics"
    );
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    return diagnostics;
  } catch (error) {
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    if (error instanceof Error && error.message.startsWith("Timed out waiting for bounded Open Wrangler")) {
      return "unavailable within the diagnostics deadline";
    }
    throw error;
  }
}

export function rendererTargetDiagnostic(
  target: OpenWranglerWebviewTarget,
  detail: Record<string, boolean | number | string>
): Record<string, boolean | number | string> {
  return {
    pageIndex: target.pageIndex,
    frameIndex: target.frameIndex,
    isWorkbenchPage: target.isWorkbenchPage,
    isMainFrame: target.isMainFrame,
    protocol: target.protocol,
    isWebview: target.isWebview,
    isOpenWranglerWebview: target.isOpenWranglerWebview,
    ...detail
  };
}

export async function acceptQuickPickOptionWithKeyboard(
  page: Page,
  quickInput: Locator,
  title: string,
  option: string,
  checkpoint?: string,
  waitForPromptToHide = true
): Promise<void> {
  const selected = quickInput.getByRole("option", { name: option }).first();
  await withAcceptanceOperationDeadline(
    selected.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} option ${JSON.stringify(option)} to become visible`
  );
  await waitForImportNaturalKeyboardFocus(quickInput, title, "contains");
  const optionCount = await withAcceptanceOperationDeadline(
    quickInput.getByRole("option").count(),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} option count`
  );
  assert.ok(
    optionCount > 0 && optionCount <= 16,
    `${title} must expose between 1 and 16 bounded options; received ${optionCount}.`
  );

  let selectedIsFocused = false;
  for (let attempt = 0; attempt <= optionCount; attempt += 1) {
    const className =
      (await withAcceptanceOperationDeadline(
        selected.getAttribute("class", { timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
        WORKBENCH_OPERATION_TIMEOUT_MS,
        `${title} option ${JSON.stringify(option)} focus state`
      )) ?? "";
    selectedIsFocused = /(?:^|\s)focused(?:\s|$)/u.test(className);
    if (selectedIsFocused) break;
    if (attempt === optionCount) break;
    await withAcceptanceOperationDeadline(
      page.keyboard.press("ArrowDown"),
      WORKBENCH_OPERATION_TIMEOUT_MS,
      `${title} keyboard navigation to ${JSON.stringify(option)}`
    );
  }

  if (!selectedIsFocused) {
    const visibleOptions = await boundedImportOptionDiagnostics(quickInput);
    throw new Error(
      `${title} did not focus requested option ${JSON.stringify(option)} within ${optionCount} keyboard steps. ` +
        `Visible options: ${JSON.stringify(visibleOptions)}`
    );
  }
  if (checkpoint) recordAcceptanceProgress(`${checkpoint}:focused`);
  if (checkpoint) recordAcceptanceProgress(`${checkpoint}:accept`);
  await withAcceptanceOperationDeadline(
    pressKeyboardKeyPairWithoutTransitionGap(page.keyboard, "Enter"),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} option ${JSON.stringify(option)} keyboard acceptance`
  );
  if (waitForPromptToHide) {
    try {
      await withAcceptanceOperationDeadline(
        quickInput.waitFor({ state: "hidden", timeout: 3_000 }),
        WORKBENCH_OPERATION_TIMEOUT_MS,
        `${title} prompt to advance`
      );
    } catch (error) {
      const visibleOptions = await boundedImportOptionDiagnostics(quickInput);
      throw new Error(
        `${title} did not advance after accepting focused option ${JSON.stringify(option)} with Enter. ` +
          `Visible options: ${JSON.stringify(visibleOptions)}`,
        { cause: error }
      );
    }
  }
  if (checkpoint) recordAcceptanceProgress(`${checkpoint}:accepted`);
}

export async function acceptSearchableExcelSheet(
  page: Page,
  testing: TestApi,
  expectedSource: vscode.Uri,
  existingSessionId: string,
  sheetName: string
): Promise<void> {
  const sheetPrompt = await waitForImportQuickInput(page, testing, expectedSource, "Excel sheet", existingSessionId);
  const field = sheetPrompt.locator(".quick-input-box input").first();
  await withAcceptanceOperationDeadline(
    field.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    "the searchable Excel worksheet field to become visible"
  );
  await waitForImportNaturalKeyboardFocus(sheetPrompt, "Excel sheet", "contains");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const fieldOwnsFocus = await field.evaluate((element) => element === element.ownerDocument.activeElement);
    if (fieldOwnsFocus) break;
    await withAcceptanceOperationDeadline(
      page.keyboard.press("Shift+Tab"),
      WORKBENCH_OPERATION_TIMEOUT_MS,
      "keyboard traversal to the Excel worksheet search field"
    );
  }
  await waitForImportNaturalKeyboardFocus(field, "Excel sheet search", "exact");
  await withAcceptanceOperationDeadline(
    page.keyboard.type(sheetName),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `keyboard entry for the Excel worksheet search ${JSON.stringify(sheetName)}`
  );
  assert.equal(
    await field.inputValue({ timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
    sheetName,
    "The Excel worksheet picker must accept a searchable worksheet query."
  );
  await acceptQuickPickOptionWithKeyboard(page, sheetPrompt, "Excel sheet", sheetName);
}

export function excelDependencyInstallDiagnostics(
  testing: TestApi,
  expectedSourcePath: string,
  expectedExecutable: string,
  markerExists: boolean,
  invocationExists: boolean
): string {
  const active = testing.activeSession();
  const response = testing.panelOpenResponse();
  const runtimeEnvironment = testing.runtimeEnvironment();
  return JSON.stringify({
    active:
      active === undefined
        ? null
        : {
            backend: active.metadata.backend,
            shape: active.metadata.shape,
            sourceMatches: active.metadata.source.path === expectedSourcePath
          },
    coordinator: testing.diagnostics(),
    invocationExists,
    markerExists,
    response:
      response === undefined
        ? null
        : response.kind === "sessionOpened"
          ? {
              backend: response.metadata.backend,
              kind: response.kind,
              shape: response.metadata.shape,
              sourceMatches: response.metadata.source.path === expectedSourcePath
            }
          : response.kind === "error"
            ? { code: response.code, kind: response.kind, recoverable: response.recoverable }
            : { kind: response.kind },
    runtimeEnvironment:
      runtimeEnvironment === undefined
        ? null
        : {
            executableMatches: sameAcceptanceExecutable(runtimeEnvironment.executable, expectedExecutable),
            source: runtimeEnvironment.source,
            version: runtimeEnvironment.version
          },
    runtimeRunning: testing.runtimeRunning()
  });
}
