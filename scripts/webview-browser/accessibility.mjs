import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runAccessibilityScenarios({ browser, baseUrl }) {
  // 1. Accessibility across themes, viewports, and states
  const auditMatrix = [
    { label: "default grid (dark, 1280x760)", theme: "dark", scenario: "default", width: 1280, height: 760 },
    { label: "default grid (light, 1280x760)", theme: "light", scenario: "default", width: 1280, height: 760 },
    {
      label: "default grid (high contrast, 1280x760)",
      theme: "highContrast",
      scenario: "default",
      width: 1280,
      height: 760
    },
    { label: "compact grid (dark, 800x760)", theme: "dark", scenario: "default", width: 800, height: 760 },
    { label: "narrow pane (dark, 360x640)", theme: "dark", scenario: "default", width: 360, height: 640 },
    { label: "draft preview (dark, 1280x760)", theme: "dark", scenario: "draft", width: 1280, height: 760 },
    {
      label: "by-example draft preview (dark, 1280x760)",
      theme: "dark",
      scenario: "byExampleDraft",
      width: 1280,
      height: 760
    },
    { label: "wide 36-column grid (dark, 1280x760)", theme: "dark", scenario: "wide", width: 1280, height: 760 }
  ];

  for (const entry of auditMatrix) {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in ${entry.label}: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: entry.width, height: entry.height });
    await page.goto(`${baseUrl}/harness?theme=${entry.theme}&scenario=${entry.scenario}`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await runAxeAudit(page, entry.label);
    await page.close();
  }

  // 1b. Inferred by-example rule uses code chips instead of literal markdown backticks
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example draft rule: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=byExampleDraft`, { waitUntil: "networkidle" });
    const rule = page.locator("[data-by-example-rule]");
    await rule.waitFor();
    assert.equal(await rule.locator("code").textContent(), "city");
    assert.equal((await rule.textContent()).includes(String.fromCharCode(96)), false);
    await page.close();
  }

  // 1c. Nested struct/list explorer tree keyboard, accessibility, and operation intents
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in nested explorer: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=nested`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();

    const structTrigger = page.getByRole("button", { name: "Explore struct fields in profile at row 1" });
    await structTrigger.click();
    const structDrawer = page.getByRole("dialog", { name: "Explore struct fields in profile" });
    await structDrawer.waitFor();
    const structTree = structDrawer.getByRole("tree", { name: "profile nested values" });
    await structTree.waitFor();
    assert.equal(await structTree.locator('[role="treeitem"]').count(), 5);
    await runAxeAudit(page, "nested struct explorer open (dark, 1280x760)");

    const cityField = structTree.getByRole("treeitem", { name: 'city "Milan" Extract field' });
    await cityField.focus();
    await page.keyboard.press("ArrowDown");
    assert.equal(
      await structTree
        .getByRole("treeitem", { name: /^metadata / })
        .evaluate((element) => element === document.activeElement),
      true
    );
    await page.keyboard.press("Home");
    assert.equal(await cityField.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press("Enter");
    const extractDialog = page.getByRole("dialog", { name: "Add cleaning step" });
    await extractDialog.waitFor();
    assert.equal(await extractDialog.getByRole("heading", { name: "Extract Struct Fields" }).isVisible(), true);
    await extractDialog.getByRole("button", { name: "Close operation picker" }).click();
    await extractDialog.waitFor({ state: "detached" });

    const listTrigger = page.getByRole("button", { name: "Explore list items in tags at row 1" });
    await listTrigger.click();
    const listDrawer = page.getByRole("dialog", { name: "Explore list items in tags" });
    await listDrawer.waitFor();
    const listTree = listDrawer.getByRole("tree", { name: "tags nested values" });
    const firstItem = listTree.getByRole("treeitem", { name: '[0] "Milan" Explode list' });
    await firstItem.focus();
    await page.keyboard.press("Space");
    const explodeDialog = page.getByRole("dialog", { name: "Add cleaning step" });
    await explodeDialog.waitFor();
    assert.equal(await explodeDialog.getByRole("heading", { name: "Explode List" }).isVisible(), true);
    await runAxeAudit(page, "nested explorer explode intent dialog (dark, 1280x760)");
    await explodeDialog.getByRole("button", { name: "Close operation picker" }).click();
    await explodeDialog.waitFor({ state: "detached" });
    await page.close();
    console.log("PASS browser nested explorer: keyboard tree, accessibility, and struct/list intents");
  }
}
