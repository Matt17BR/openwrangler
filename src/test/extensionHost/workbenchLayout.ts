import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import type { Locator, Page } from "playwright-core";
import { pollAcceptanceCondition } from "./playwrightLifecycle";
import { PACKAGED_SCREENSHOT_VIEWPORT } from "./screenshotEvidence";

export type PackagedProductSidebarScene =
  "explore" | "filter-result" | "workflow" | "sidebar-overview" | "operation-catalog" | "data-sources" | "inspection";

export async function ensurePackagedProductSidebarWidth(workbench: Page, sidebar: Locator): Promise<void> {
  const targetWidth = 400;
  const initial = await sidebar.boundingBox();
  assert.ok(initial, "The packaged product scene requires measurable native sidebar geometry.");
  if (initial.width >= targetWidth - 2) return;
  const boundaryX = Math.floor(initial.x + initial.width);
  const boundaryY = Math.floor(initial.y + initial.height / 2);
  await workbench.mouse.move(boundaryX, boundaryY);
  await workbench.mouse.down();
  await workbench.mouse.move(Math.floor(initial.x + targetWidth), boundaryY, { steps: 8 });
  await workbench.mouse.up();
  assert.equal(
    await pollAcceptanceCondition(
      async () => {
        const current = await sidebar.boundingBox();
        return Boolean(current && current.width >= targetWidth - 2);
      },
      { timeoutMs: 3_000, intervalMs: 50 }
    ),
    true,
    "The packaged product scene must widen the native sidebar enough to show complete descriptions."
  );
}

export async function arrangePackagedProductSidebar(
  workbench: Page,
  scene: PackagedProductSidebarScene
): Promise<Locator> {
  await vscode.commands.executeCommand("workbench.view.extension.openWrangler");
  if ((process.env.OPEN_WRANGLER_TEST_EDITOR ?? "vscode") !== "cursor") {
    const activityBar = workbench.locator(".part.activitybar:visible, .activitybar:visible").first();
    await activityBar.waitFor({ state: "visible", timeout: 10_000 });
    const activityAction = activityBar.locator('[aria-label*="Open Wrangler" i], [title*="Open Wrangler" i]').first();
    await activityAction.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await activityAction.evaluate((element) => {
        type ActivityElement = {
          readonly classList: { contains(name: string): boolean };
          readonly parentElement: ActivityElement | null;
          getAttribute(name: string): string | null;
        };
        let current = element as unknown as ActivityElement | null;
        for (let depth = 0; current && depth < 5; depth += 1, current = current.parentElement) {
          const selected = current.getAttribute("aria-selected") ?? current.getAttribute("aria-checked");
          if (selected === "true" || current.classList.contains("checked")) return true;
        }
        return false;
      }),
      true,
      "The packaged product scene must visibly select the native Open Wrangler Activity Bar item."
    );
  }
  const sidebar = workbench.locator(".part.sidebar:visible").first();
  await sidebar.waitFor({ state: "visible", timeout: 10_000 });
  await ensurePackagedProductSidebarWidth(workbench, sidebar);
  const sections = [
    ["Data sources", /Data sources/u],
    ["Database explorer", /Database explorer/u],
    ["Operations", /Operations/u],
    ["Summary", /Summary/u],
    ["Filters / Sorts", /Filters\s*\/\s*Sorts/u],
    ["Cleaning Steps", /Cleaning Steps/u]
  ] as const;
  for (const [label] of sections) {
    await sidebar.getByText(label, { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
  }
  const expanded =
    scene === "explore" || scene === "sidebar-overview"
      ? new Set(["Operations", "Summary", "Filters / Sorts", "Cleaning Steps"])
      : scene === "data-sources"
        ? new Set(["Data sources"])
        : scene === "operation-catalog"
          ? new Set(["Operations"])
          : scene === "filter-result"
            ? new Set(["Filters / Sorts"])
            : new Set(["Filters / Sorts", "Cleaning Steps"]);
  for (const [label, treeName] of sections) {
    const tree = sidebar.getByRole("tree", { name: treeName }).first();
    const isExpanded = await tree.isVisible().catch(() => false);
    if (isExpanded !== expanded.has(label)) {
      await sidebar.getByText(label, { exact: true }).first().click();
      if (expanded.has(label)) await tree.waitFor({ state: "visible", timeout: 10_000 });
      else await tree.waitFor({ state: "hidden", timeout: 10_000 });
    }
  }
  for (const [label] of sections) {
    await sidebar.getByText(label, { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
  }
  return sidebar;
}

export async function closeVisibleWorkbenchPart(
  workbench: Page,
  selector: string,
  commandCandidates: readonly string[]
): Promise<void> {
  const part = workbench.locator(selector).first();
  if ((await part.count()) === 0 || !(await part.isVisible())) return;
  const commands = new Set(await vscode.commands.getCommands(true));
  const command = commandCandidates.find((candidate) => commands.has(candidate));
  assert.ok(command, `The screenshot workbench cannot close visible part ${selector}.`);
  await vscode.commands.executeCommand(command);
  await part.waitFor({ state: "hidden", timeout: 10_000 });
}

export async function clearReleasedJupyterScreenshotTransientUi(
  workbench: Page,
  options: { readonly sendEscape?: boolean } = {}
): Promise<void> {
  const sendEscape = options.sendEscape ?? true;
  const commands = new Set(await vscode.commands.getCommands(true));
  if (commands.has("notifications.clearAll")) await vscode.commands.executeCommand("notifications.clearAll");
  if (commands.has("notifications.hideList")) await vscode.commands.executeCommand("notifications.hideList");
  await workbench.mouse.move(
    Math.floor(PACKAGED_SCREENSHOT_VIEWPORT.width * 0.5),
    PACKAGED_SCREENSHOT_VIEWPORT.height - 24
  );
  await workbench.evaluate((shouldSendEscape) => {
    type EventDocument = {
      readonly body: { dispatchEvent(event: unknown): boolean };
      readonly defaultView: {
        readonly MouseEvent: new (type: string, init: Record<string, unknown>) => unknown;
        readonly KeyboardEvent: new (type: string, init: Record<string, unknown>) => unknown;
      };
    };
    const eventDocument = (globalThis as unknown as { readonly document: EventDocument }).document;
    eventDocument.body.dispatchEvent(
      new eventDocument.defaultView.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })
    );
    if (shouldSendEscape) {
      eventDocument.body.dispatchEvent(
        new eventDocument.defaultView.KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          which: 27,
          bubbles: true,
          cancelable: true
        })
      );
    }
  }, sendEscape);
  const hoversDismissed = await pollAcceptanceCondition(
    async () => (await workbench.locator(".monaco-hover:visible").count()) === 0,
    { timeoutMs: 3_000, intervalMs: 50 }
  );
  const remainingHovers = await workbench.locator(".monaco-hover:visible").allInnerTexts();
  assert.equal(
    hoversDismissed,
    true,
    `Notebook screenshot capture must dismiss every workbench hover: ${JSON.stringify(remainingHovers)}`
  );
  const transientUi = workbench.locator(
    ".quick-input-widget:visible, .monaco-dialog-box:visible, .context-view.monaco-menu-container:visible, " +
      ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible"
  );
  await pollAcceptanceCondition(async () => (await transientUi.count()) === 0, {
    timeoutMs: 3_000,
    intervalMs: 50
  });
  const transient = await transientUi.allInnerTexts();
  assert.deepEqual(
    transient.map((text) => text.replace(/\s+/gu, " ").trim().slice(0, 500)),
    [],
    "Notebook screenshot capture must not retain transient workbench UI."
  );
}

export function releasedJupyterScreenshotTheme(): string {
  return "Default Dark Modern";
}
