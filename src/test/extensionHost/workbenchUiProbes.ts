import * as assert from "node:assert/strict";
import * as path from "node:path";
import * as vscode from "vscode";
import { chromium, type Locator, type Page } from "playwright-core";
import { DEFAULT_SESSION_OPEN_TIMEOUT_MS } from "../../extension/configuration";
import { pollAcceptanceCondition, withAcceptanceOperationDeadline } from "./playwrightLifecycle";
import { ACCEPTANCE_PROGRESS_PROTOCOL, writeAcceptanceProgressCheckpoint } from "./progress";
import type { TestApi } from "./extensionHostTestApi";

export const SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS = DEFAULT_SESSION_OPEN_TIMEOUT_MS + 15_000;
export const WORKBENCH_PLAYWRIGHT_TIMEOUT_MS = 10_000;
export const WORKBENCH_OPERATION_TIMEOUT_MS = 12_000;
export const WORKBENCH_DIAGNOSTIC_TIMEOUT_MS = 5_000;
const IMPORT_FOCUS_POLL_TIMEOUT_MS = WORKBENCH_PLAYWRIGHT_TIMEOUT_MS;
const IMPORT_FOCUS_POLL_INTERVAL_MS = 50;
const IMPORT_FOCUS_PROBE_TIMEOUT_MS = 1_000;

let lastAcceptanceProgressCheckpoint: string | undefined;

export function getLastAcceptanceProgressCheckpoint(): string | undefined {
  return lastAcceptanceProgressCheckpoint;
}

export function recordAcceptanceProgress(checkpoint: string): void {
  const progressPath = process.env.OPEN_WRANGLER_TEST_PROGRESS;
  if (!progressPath) {
    lastAcceptanceProgressCheckpoint = checkpoint;
    return;
  }
  const runId = process.env.OPEN_WRANGLER_TEST_RUN_ID;
  const phase = process.env.OPEN_WRANGLER_TEST_PHASE;
  if (!runId || !phase) {
    throw new Error("Editor acceptance progress requires the launched run ID and phase.");
  }
  writeAcceptanceProgressCheckpoint(progressPath, {
    protocol: ACCEPTANCE_PROGRESS_PROTOCOL,
    runId,
    phase,
    checkpoint
  });
  lastAcceptanceProgressCheckpoint = checkpoint;
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  expectation: string,
  diagnostics?: () => string | Promise<string>
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      const failure = new Error(`Timed out waiting for ${expectation}.`);
      if (diagnostics) {
        try {
          failure.message += ` Last state: ${await diagnostics()}.`;
        } catch {
          // Failure diagnostics must not replace the original wait error.
        }
      }
      throw failure;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function waitForLocatorText(
  locator: Locator,
  predicate: (text: string) => boolean,
  timeoutMs: number,
  expectation: string,
  diagnostics?: (lastText: string) => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastText = "";
  do {
    lastText = await locator.innerText();
    if (predicate(lastText)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  const state = diagnostics?.(lastText);
  throw new Error(`Timed out waiting for ${expectation}.${state ? ` State: ${state}` : ""}`);
}

export async function waitForLocatorCount(
  locator: Locator,
  expectedCount: number,
  timeoutMs: number,
  expectation: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    if ((await locator.count()) === expectedCount) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${expectation}; found ${await locator.count()}.`);
}

export async function assertOpenWranglerTabBrandIcon(tab: Locator): Promise<void> {
  await tab.waitFor({ state: "visible", timeout: WORKBENCH_OPERATION_TIMEOUT_MS });
  const expectedFileName =
    vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light ||
    vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrastLight
      ? "action-icon-light.svg"
      : "action-icon-dark.svg";
  const iconReferences = await tab.evaluate((root, expectedIcon) => {
    const references: Array<{
      reference: string;
      visible: boolean;
      source: string;
      matchesExpectedIcon: boolean;
      className: string;
    }> = [];
    const browserWindow = root.ownerDocument.defaultView;
    if (!browserWindow) return references;
    for (const element of [root, ...root.querySelectorAll("*")]) {
      const bounds = element.getBoundingClientRect();
      const elementStyle = browserWindow.getComputedStyle(element);
      const elementIsVisible =
        bounds.width > 0 &&
        bounds.height > 0 &&
        elementStyle.display !== "none" &&
        elementStyle.visibility !== "hidden" &&
        Number.parseFloat(elementStyle.opacity || "1") > 0;
      const imageSource = element.tagName.toLowerCase() === "img" ? element.getAttribute("src") : null;
      if (imageSource) {
        references.push({
          reference: imageSource,
          visible: elementIsVisible,
          source: "image",
          matchesExpectedIcon: imageSource.includes(expectedIcon),
          className: element.className
        });
      }
      for (const pseudo of [undefined, "::before", "::after"] as const) {
        const style = browserWindow.getComputedStyle(element, pseudo);
        for (const value of [style.backgroundImage, style.maskImage]) {
          if (value && value !== "none") {
            references.push({
              reference: value,
              visible:
                elementIsVisible &&
                style.display !== "none" &&
                style.visibility !== "hidden" &&
                Number.parseFloat(style.opacity || "1") > 0,
              source: pseudo ?? "element",
              matchesExpectedIcon: value.includes(expectedIcon),
              className: element.className
            });
          }
        }
      }
    }
    return references;
  }, expectedFileName);
  assert.ok(
    iconReferences.some(({ visible, matchesExpectedIcon }) => visible && matchesExpectedIcon),
    `The Open Wrangler custom-editor tab must visibly use ${expectedFileName} for the active theme, not a generic or wrong-theme file glyph. Observed matching references: ${JSON.stringify(iconReferences)}.`
  );
}

interface ContextMenuDiagnostic {
  attempt: number;
  menus: Array<{
    text: string;
    items: Array<{ role: string | null; text: string; ariaLabel: string | null; labelAriaLabel: string | null }>;
  }>;
}

export async function openEditorTabContextMenu(
  page: Page,
  tab: Locator,
  requiredActionName?: string
): Promise<{ menu: Locator; action?: Locator }> {
  return openWorkbenchContextMenu(page, tab, requiredActionName, "editor tab");
}

export async function openWorkbenchContextMenu(
  page: Page,
  target: Locator,
  requiredActionName: string | undefined,
  surface: string
): Promise<{ menu: Locator; action?: Locator }> {
  const diagnostics: ContextMenuDiagnostic[] = [];
  let lastError: unknown;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await page.keyboard.press("Escape");
    const visibleMenus = page.locator(".context-view.monaco-menu-container:visible");
    await visibleMenus.waitFor({ state: "hidden", timeout: 1_000 }).catch(() => {});
    await target.click({ button: "right" });

    const menu = visibleMenus.last();
    const action = requiredActionName
      ? menu.getByRole("menuitem", { name: requiredActionName, exact: true }).last()
      : undefined;
    try {
      await menu.waitFor({ state: "visible", timeout: 3_000 });
      if (action) await action.waitFor({ state: "visible", timeout: 3_000 });
      // VS Code intentionally attaches a menu item's mouse-up handler after a
      // 100 ms guard so the click that opened the menu cannot also invoke it.
      await page.waitForTimeout(200);
      return { menu, action };
    } catch (error) {
      lastError = error;
      diagnostics.push({ attempt, menus: await inspectVisibleContextMenus(page) });
    }
  }

  throw new Error(
    `The ${surface} context menu did not expose ${
      requiredActionName ? JSON.stringify(requiredActionName) : "a visible HTML menu"
    } after two right-click attempts. Visible menu diagnostics: ${JSON.stringify(diagnostics)}`,
    { cause: lastError }
  );
}

export async function inspectVisibleContextMenus(page: Page): Promise<ContextMenuDiagnostic["menus"]> {
  return page.locator(".context-view.monaco-menu-container:visible").evaluateAll((menus) =>
    menus.map((menu) => ({
      text: (menu.textContent ?? "").replace(/\s+/gu, " ").trim(),
      items: Array.from(menu.querySelectorAll('[role^="menuitem"]')).map((item) => {
        const element = item as typeof menu;
        return {
          role: element.getAttribute("role"),
          text: (element.textContent ?? "").replace(/\s+/gu, " ").trim(),
          ariaLabel: element.getAttribute("aria-label"),
          labelAriaLabel: element.querySelector(".action-label")?.getAttribute("aria-label") ?? null
        };
      })
    }))
  );
}

interface CustomEditorFrameDiagnostic {
  page: string;
  frame: string;
  markerCount: number;
  visibleMarkerCount: number;
}

export async function waitForThirdPartyCustomEditorWorkbench(
  page: Page,
  activeEditorGroup: Locator,
  fixture: vscode.Uri
): Promise<Locator> {
  const activeTab = activeEditorGroup
    .locator(".tabs-container .tab.active")
    .filter({ hasText: path.basename(fixture.fsPath) })
    .last();
  const titleAction = activeEditorGroup.locator('.editor-actions [aria-label="Open in Open Wrangler"]:visible');
  const deadline = Date.now() + 10_000;
  do {
    const frames = await inspectThirdPartyCustomEditorFrames(page);
    if (
      (await activeTab.isVisible().catch(() => false)) &&
      frames.some((frame) => frame.visibleMarkerCount === 1) &&
      (await titleAction.count()) === 1
    ) {
      return titleAction.first();
    }
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);

  const activeTabs = await page
    .locator(".part.editor .tabs-container .tab.active:visible")
    .allInnerTexts()
    .catch(() => []);
  const visibleEditorLabels = await activeEditorGroup
    .locator("[aria-label]:visible")
    .evaluateAll((elements) => elements.slice(0, 64).map((element) => element.getAttribute("aria-label")))
    .catch(() => []);
  throw new Error(
    `The third-party CSV editor did not become renderer-active before its title action was used. ` +
      `Expected URI: ${JSON.stringify(fixture.toString())}. Active workbench tabs: ${JSON.stringify(activeTabs)}. ` +
      `Visible editor labels: ${JSON.stringify(visibleEditorLabels)}. Webview frames: ${JSON.stringify(await inspectThirdPartyCustomEditorFrames(page))}.`
  );
}

export async function inspectThirdPartyCustomEditorFrames(page: Page): Promise<CustomEditorFrameDiagnostic[]> {
  const browser = page.context().browser();
  const pages = browser?.contexts().flatMap((context) => context.pages()) ?? [page];
  const diagnostics = await Promise.all(
    pages.slice(0, 16).flatMap((candidate) =>
      candidate
        .frames()
        .slice(0, 32)
        .map(async (frame) => {
          const markers = frame.locator('[aria-label="Acceptance CSV Editor"]');
          const markerCount = await markers.count().catch(() => 0);
          let visibleMarkerCount = 0;
          for (let index = 0; index < markerCount; index += 1) {
            if (
              await markers
                .nth(index)
                .isVisible()
                .catch(() => false)
            )
              visibleMarkerCount += 1;
          }
          return {
            page: candidate.url(),
            frame: frame.url(),
            markerCount,
            visibleMarkerCount
          };
        })
    )
  );
  return diagnostics.filter((diagnostic) => diagnostic.markerCount > 0);
}

export async function waitForAutomaticDelimitedImport(
  page: Page,
  testing: TestApi,
  expectedSource: vscode.Uri,
  checkpointPrefix: string
): Promise<void> {
  recordAcceptanceProgress(`${checkpointPrefix}:automatic-detection`);
  const deadline = Date.now() + SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS;
  do {
    const quickInputs = page.locator(".quick-input-widget:visible");
    const count = await quickInputs.count().catch(() => 0);
    if (count > 0) {
      const labels = await quickInputs
        .allInnerTexts()
        .then((values) => values.slice(0, 8).map((value) => value.replace(/\s+/gu, " ").trim()))
        .catch(() => []);
      throw new Error(
        `Opening ${JSON.stringify(expectedSource.toString())} exposed an initial Quick Input instead of using automatic import detection. Visible Quick Inputs: ${JSON.stringify(labels)}.`
      );
    }
    if (testing.activeSession()?.metadata.source.uri === expectedSource.toString()) {
      recordAcceptanceProgress(`${checkpointPrefix}:automatic-detection-complete`);
      return;
    }
    await page.waitForTimeout(25);
  } while (Date.now() < deadline);
  throw new Error(
    `Automatic import detection did not open ${JSON.stringify(expectedSource.toString())} before the launch deadline.`
  );
}

export async function boundedImportOptionDiagnostics(quickInput: Locator): Promise<unknown> {
  try {
    return await withAcceptanceOperationDeadline(
      quickInput.getByRole("option").evaluateAll((options) =>
        options.map((candidate) => ({
          label: candidate.getAttribute("aria-label"),
          className: candidate.getAttribute("class")
        }))
      ),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "import-option diagnostics"
    );
  } catch {
    return "unavailable within the diagnostics deadline";
  }
}

type ImportFocusRelationship = "contains" | "exact";

export async function waitForImportNaturalKeyboardFocus(
  target: Locator,
  title: string,
  relationship: ImportFocusRelationship
): Promise<void> {
  const focused = await withAcceptanceOperationDeadline(
    pollAcceptanceCondition(
      () =>
        target.evaluate(
          (element, expectedRelationship) => {
            const activeElement = element.ownerDocument.activeElement;
            return expectedRelationship === "exact" ? element === activeElement : element.contains(activeElement);
          },
          relationship,
          { timeout: IMPORT_FOCUS_PROBE_TIMEOUT_MS }
        ),
      {
        timeoutMs: IMPORT_FOCUS_POLL_TIMEOUT_MS,
        intervalMs: IMPORT_FOCUS_POLL_INTERVAL_MS
      }
    ),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} natural keyboard focus`
  );
  if (focused) return;

  const diagnostics = await boundedImportFocusDiagnostics(target, relationship);
  throw new Error(
    `${title} did not naturally receive keyboard focus within ${IMPORT_FOCUS_POLL_TIMEOUT_MS} ms. ` +
      `Structural focus diagnostics: ${JSON.stringify(diagnostics)}`
  );
}

export async function boundedImportFocusDiagnostics(
  target: Locator,
  relationship: ImportFocusRelationship
): Promise<unknown> {
  try {
    return await withAcceptanceOperationDeadline(
      target.evaluate(
        (element, expectedRelationship) => {
          const activeElement = element.ownerDocument.activeElement;
          return {
            targetConnected: element.isConnected,
            targetOwnsFocus:
              expectedRelationship === "exact" ? element === activeElement : element.contains(activeElement),
            activeElement:
              activeElement === null
                ? null
                : {
                    tagName: activeElement.tagName.slice(0, 32),
                    role: activeElement.getAttribute("role")?.slice(0, 64) ?? null,
                    classTokens: Array.from(activeElement.classList as ArrayLike<string>)
                      .slice(0, 8)
                      .map((token) => token.slice(0, 64))
                  }
          };
        },
        relationship,
        { timeout: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS }
      ),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "import focus diagnostics"
    );
  } catch {
    return "unavailable within the diagnostics deadline";
  }
}

export async function waitForImportQuickInput(
  page: Page,
  testing: TestApi,
  expectedSource: vscode.Uri,
  title: string,
  existingSessionId?: string
): Promise<Locator> {
  const quickInput = page.locator(".quick-input-widget:visible").filter({ hasText: title }).last();
  const deadline = Date.now() + 10_000;
  do {
    if (
      await withAcceptanceOperationDeadline(
        quickInput.isVisible(),
        WORKBENCH_OPERATION_TIMEOUT_MS,
        `${title} prompt visibility`
      )
    ) {
      return quickInput;
    }
    const active = testing.activeSession();
    if (active && active.sessionId !== existingSessionId) {
      throw new Error(
        `The import-options action created a dataframe session before the ${JSON.stringify(title)} prompt appeared. ` +
          `Expected source: ${JSON.stringify(expectedSource.fsPath)}. Actual source: ${JSON.stringify(active.metadata.source.path)}.`
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);

  const compactText = (value: string): string => value.replace(/\s+/gu, " ").trim().slice(0, 1_000);
  const diagnostics = await boundedImportPromptDiagnostics(page);
  const hostInput = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  const activeSession = testing.activeSession();
  throw new Error(
    `The ${JSON.stringify(title)} import prompt did not appear after the import-options action. ` +
      `Expected source: ${JSON.stringify(expectedSource.toString())}. ` +
      `Active host input: ${JSON.stringify(describeTabInput(hostInput))}. ` +
      `Active dataframe source: ${JSON.stringify(activeSession?.metadata.source.uri)}. ` +
      `Visible quick inputs: ${JSON.stringify(diagnostics.quickInputs.map(compactText))}. ` +
      `Notifications: ${JSON.stringify(diagnostics.notifications.map(compactText))}. ` +
      `Dialogs: ${JSON.stringify(diagnostics.dialogs.map(compactText))}. ` +
      `Active workbench tabs: ${JSON.stringify(diagnostics.activeTabs.map(compactText))}. ` +
      `Webview frames: ${JSON.stringify(diagnostics.frames)}.`
  );
}

interface ImportPromptDiagnostics {
  quickInputs: string[];
  notifications: string[];
  dialogs: string[];
  activeTabs: string[];
  frames: CustomEditorFrameDiagnostic[] | string;
}

export async function boundedImportPromptDiagnostics(page: Page): Promise<ImportPromptDiagnostics> {
  const unavailable: ImportPromptDiagnostics = {
    quickInputs: [],
    notifications: [],
    dialogs: [],
    activeTabs: [],
    frames: "unavailable within the diagnostics deadline"
  };
  try {
    return await withAcceptanceOperationDeadline(
      Promise.all([
        page.locator(".quick-input-widget:visible").allInnerTexts(),
        page
          .locator(
            ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible"
          )
          .allInnerTexts(),
        page.locator(".monaco-dialog-box:visible").allInnerTexts(),
        page.locator(".part.editor .tabs-container .tab.active:visible").allInnerTexts(),
        inspectThirdPartyCustomEditorFrames(page)
      ]).then(([quickInputs, notifications, dialogs, activeTabs, frames]) => ({
        quickInputs: quickInputs.slice(0, 8),
        notifications: notifications.slice(0, 8),
        dialogs: dialogs.slice(0, 8),
        activeTabs: activeTabs.slice(0, 8),
        frames
      })),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "import-prompt diagnostics"
    );
  } catch {
    return unavailable;
  }
}

export function describeTabInput(input: unknown): unknown {
  if (input instanceof vscode.TabInputText) return { kind: "text", uri: input.uri.toString() };
  if (input instanceof vscode.TabInputTextDiff) {
    return { kind: "textDiff", original: input.original.toString(), modified: input.modified.toString() };
  }
  if (input instanceof vscode.TabInputCustom) {
    return { kind: "custom", viewType: input.viewType, uri: input.uri.toString() };
  }
  return input === undefined ? undefined : { kind: typeof input };
}

let editorWorkbenchPage: Promise<Page> | undefined;

export async function connectToEditorWorkbench(): Promise<Page> {
  editorWorkbenchPage ??= connectToEditorWorkbenchOnce();
  return editorWorkbenchPage;
}

export async function connectToEditorWorkbenchOnce(): Promise<Page> {
  const cdpPort = Number(process.env.OPEN_WRANGLER_EDITOR_CDP_PORT);
  assert.ok(Number.isInteger(cdpPort) && cdpPort > 0, "Editor workbench interaction requires a CDP port.");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const pages = browser.contexts().flatMap((context) => context.pages());
  for (const page of pages) {
    if ((await page.locator(".monaco-workbench").count()) > 0) return page;
  }
  const workbench = pages.find((page) => page.url().includes("workbench"));
  assert.ok(workbench, "The editor CDP endpoint must expose its workbench page.");
  return workbench;
}

export async function waitForVisibleEditorDialog(
  workbench: Page,
  text: string
): Promise<{ page: Page; dialog: Locator }> {
  const deadline = Date.now() + 10_000;
  do {
    const browser = workbench.context().browser();
    const pages = browser?.contexts().flatMap((context) => context.pages()) ?? [workbench];
    for (const page of pages) {
      const dialog = page.locator(".monaco-dialog-box:visible").filter({ hasText: text }).last();
      if ((await dialog.count()) > 0 && (await dialog.isVisible())) return { page, dialog };
    }
    await workbench.waitForTimeout(50);
  } while (Date.now() < deadline);

  const browser = workbench.context().browser();
  const pages = browser?.contexts().flatMap((context) => context.pages()) ?? [workbench];
  const diagnostics = await Promise.all(
    pages.map(async (page) => ({
      url: page.url(),
      title: await page.title().catch(() => ""),
      dialogs: await page.locator(".monaco-dialog-box:visible").allInnerTexts()
    }))
  );
  throw new Error(
    `Timed out waiting for the real editor dialog containing ${JSON.stringify(text)}: ${JSON.stringify(diagnostics)}`
  );
}
