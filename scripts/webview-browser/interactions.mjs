import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runInteractionScenarios({ browser, baseUrl }) {
  // 2. Interactive filter panel, find bar, keyboard navigation, and clipboard copy
  {
    const page = await browser.newPage();
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.addInitScript(() => {
      window.__OW_COPIED__ = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__OW_COPIED__.push(text);
          }
        }
      });
    });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=clipboard`, { waitUntil: "networkidle" });
    const firstCell = page.locator('td[data-grid-row="0"][data-grid-column="0"]');
    await firstCell.waitFor();
    assert.equal(await firstCell.textContent(), "=SUM(A1:A2)");

    // Copy cell and verify formula-injection prefixing on spreadsheet copy
    await firstCell.click();
    await page.keyboard.press("Control+C");
    await page.waitForFunction(() => window.__OW_COPIED__.length === 1);
    const copiedCell = await page.evaluate(() => window.__OW_COPIED__[0]);
    assert.equal(copiedCell, "'=SUM(A1:A2)", "Spreadsheet formula cell must be escaped on copy.");

    // Select a 2x2 range and copy it through the Copy as menu in every rich format
    const secondCell = page.locator('td[data-grid-row="1"][data-grid-column="1"]');
    await secondCell.click({ modifiers: ["Shift"] });
    assert.equal(
      await page.getByRole("status", { name: "Grid selection" }).textContent(),
      "2 rows by 2 columns selected"
    );
    const richCopyExpected = [
      {
        label: "Copy as Markdown Table",
        expected: ["| city | sales |", "| --- | --- |", "| =SUM(A1:A2) | 13.5 |", "| Berlin | 26 |"].join("\n")
      },
      {
        label: "Copy as JSON",
        expected: [
          "[",
          "  {",
          '    "city": "=SUM(A1:A2)",',
          '    "sales": 13.5',
          "  },",
          "  {",
          '    "city": "Berlin",',
          '    "sales": 26',
          "  }",
          "]"
        ].join("\n")
      },
      {
        label: "Copy as CSV",
        expected: ["city,sales", "'=SUM(A1:A2),13.5", "Berlin,26"].join("\n")
      },
      {
        label: "Copy as R tribble()",
        expected: ["tribble(", "  ~city, ~sales,", '  "=SUM(A1:A2)", 13.5,', '  "Berlin", 26', ")"].join("\n")
      },
      {
        label: "Copy as Python dict",
        expected: ["{", '    "city": ["=SUM(A1:A2)", "Berlin"],', '    "sales": [13.5, 26],', "}"].join("\n")
      }
    ];
    const copyAsButton = page.getByRole("button", { name: "Copy as", exact: true });
    for (const [index, entry] of richCopyExpected.entries()) {
      const before = await page.evaluate(() => window.__OW_COPIED__.length);
      if (index === 0) {
        await copyAsButton.focus();
        await page.keyboard.press("Enter");
      } else {
        await copyAsButton.click();
      }
      const copyAsMenu = page.getByRole("menu", { name: "Copy as", exact: true });
      await copyAsMenu.waitFor();
      if (index === 0) {
        assert.equal(
          await copyAsMenu
            .locator('[role="menuitem"]')
            .first()
            .evaluate((element) => element === document.activeElement),
          true
        );
        await runAxeAudit(page, "Copy as menu open (dark, 1280x760)");
      }
      await copyAsMenu.getByRole("menuitem", { name: entry.label, exact: true }).click();
      await page.waitForFunction((count) => window.__OW_COPIED__.length === count, before + 1);
      const copied = await page.evaluate(() => window.__OW_COPIED__.at(-1));
      assert.equal(copied, entry.expected, `Rich copy format ${entry.label}`);
      await copyAsMenu.waitFor({ state: "detached" });
      assert.equal(await copyAsButton.evaluate((element) => element === document.activeElement), true);
    }
    await copyAsButton.click();
    const openCopyAsMenu = page.getByRole("menu", { name: "Copy as", exact: true });
    await openCopyAsMenu.waitFor();
    await page.keyboard.press("Escape");
    await openCopyAsMenu.waitFor({ state: "detached" });
    assert.equal(await copyAsButton.evaluate((element) => element === document.activeElement), true);

    // Open Find bar via keyboard and dismiss with Escape
    await page.keyboard.press("Control+F");
    const findInput = page.getByRole("textbox", { name: /find/i }).first();
    await findInput.waitFor();
    await runAxeAudit(page, "find bar open (dark, 1280x760)");
    await page.keyboard.press("Escape");

    // Open Insights drawer, switch to Filters tab, and audit accessibility
    const drawerToggle = page.getByRole("button", { name: /Column profiles/i }).first();
    if ((await drawerToggle.getAttribute("aria-expanded")) !== "true") {
      await drawerToggle.click();
    }
    await page
      .getByRole("tab", { name: /Filter/i })
      .first()
      .click();
    await page.getByRole("checkbox").first().waitFor();
    await runAxeAudit(page, "filter panel open (dark, 1280x760)");

    // Open the Operation Builder dialog and audit accessibility
    await page
      .getByRole("button", { name: /Add step|Clean|Operation/i })
      .first()
      .click();
    await page.getByRole("dialog").first().waitFor();
    await runAxeAudit(page, "operation builder open (dark, 1280x760)");
    await page.close();
    console.log("PASS browser interactions: clipboard escaping, find bar, filter panel, operation builder");
  }
}
