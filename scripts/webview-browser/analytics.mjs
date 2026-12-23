import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runAnalyticsScenarios({ browser, baseUrl }) {
  // 9. Visual analytics, data health, conditional formatting, direct cell actions, and waterfall debugger
  {
    for (const theme of ["dark", "light"]) {
      const page = await browser.newPage();
      page.on("pageerror", (error) => {
        throw new Error(`Uncaught page error in analytics ${theme}: ${error.message}`);
      });
      page.setDefaultTimeout(15_000);
      await page.setViewportSize({ width: 1280, height: 760 });
      await page.goto(`${baseUrl}/harness?theme=${theme}&scenario=analytics`, { waitUntil: "networkidle" });
      await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
      const drawerToggle = page.getByRole("button", { name: /Column profiles/i }).first();
      if ((await drawerToggle.getAttribute("aria-expanded")) !== "true") {
        await drawerToggle.click();
      }

      await page.getByRole("tab", { name: "Compare" }).click();
      const boxplot = page.getByRole("img", { name: /Grouped boxplot/ });
      await boxplot.waitFor();
      assert.equal(await page.getByRole("table", { name: /Grouped numeric summary/ }).isVisible(), true);
      await runAxeAudit(page, `compare categorical boxplot (${theme}, 1280x760)`);
      await page.getByLabel("First comparison column").selectOption("c:1");
      await page.getByLabel("Second comparison column").selectOption("c:4");
      const scatter = page.getByRole("img", { name: /Binned scatter/ });
      await scatter.waitFor();
      assert.match(await page.locator(".compareView").textContent(), /Pearson r/);
      assert.match(await page.locator(".compareView").textContent(), /0\.920/);
      await runAxeAudit(page, `compare numeric scatter (${theme}, 1280x760)`);

      await page.getByRole("tab", { name: "Health" }).click();
      await page.getByRole("heading", { name: "Data health" }).waitFor();
      await page.getByText(/contains values that differ only by letter case/).waitFor();
      await runAxeAudit(page, `data health view (${theme}, 1280x760)`);
      await page
        .locator('article[data-health-kind="caseInconsistency"]')
        .getByRole("button", { name: "Stage draft step" })
        .click();
      await page.waitForFunction(() =>
        window.__OW_POSTED__.some(
          (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "lowerText"
        )
      );
      await page.locator("[data-cleaning-plan-draft-action]").filter({ hasText: "Discard" }).click();
      await page.waitForFunction(() =>
        window.__OW_POSTED__.some((message) => message.request?.kind === "discardDraft")
      );
      await page.locator("[data-cleaning-plan-draft-action]").filter({ hasText: "Discard" }).waitFor({
        state: "detached"
      });

      // Conditional formatting toggles on a numeric column
      const salesMenu = page.locator('th[data-column="sales"] details.columnMenu');
      await salesMenu.locator("summary").click();
      await salesMenu.getByRole("button", { name: "Numeric heatmap" }).click();
      await page.waitForFunction(
        () => document.querySelectorAll('td[data-grid-column="1"][data-heatmap="true"]').length > 0
      );
      const heatedIntensity = await page
        .locator('td[data-grid-row="5"][data-grid-column="1"]')
        .evaluate((element) => getComputedStyle(element).getPropertyValue("--ow-heat-intensity"));
      assert.notEqual(heatedIntensity.trim(), "");
      await salesMenu.locator("summary").click();
      await salesMenu.getByRole("button", { name: "Highlight outliers" }).click();
      assert.equal(
        await page.locator('td[data-grid-row="5"][data-grid-column="1"]').getAttribute("data-outlier"),
        "true"
      );
      assert.equal(
        await page.locator('td[data-grid-row="0"][data-grid-column="1"]').getAttribute("data-outlier"),
        null
      );
      await runAxeAudit(page, `conditional formatting (${theme}, 1280x760)`);

      // Direct cell actions in the cell context menu
      const cityCell = page.locator('td[data-grid-row="0"][data-grid-column="0"]');
      await cityCell.click({ button: "right" });
      const cellMenu = page.getByRole("menu", { name: "Filter city by this cell" });
      await cellMenu.waitFor();
      for (const label of [
        "Filter to value",
        "Exclude value",
        "Replace all occurrences",
        "Split column on delimiter",
        "Use value in Transform by Example"
      ]) {
        assert.equal(await cellMenu.getByRole("menuitem", { name: label, exact: true }).isEnabled(), true);
      }
      await runAxeAudit(page, `cell actions menu (${theme}, 1280x760)`);
      await cellMenu.getByRole("menuitem", { name: "Use value in Transform by Example" }).click();
      const byExampleDialog = page.getByRole("dialog", { name: "Add cleaning step" });
      await byExampleDialog.waitFor();
      assert.equal(await byExampleDialog.getByRole("heading", { name: "Transform by example" }).isVisible(), true);
      assert.equal(await byExampleDialog.getByLabel("Example 1 input city", { exact: true }).inputValue(), "Milan");
      await runAxeAudit(page, `cell by-example dialog (${theme}, 1280x760)`);
      await byExampleDialog.getByRole("button", { name: "Close operation picker" }).click();
      await byExampleDialog.waitFor({ state: "detached" });
      await page.close();
      console.log(`PASS browser analytics: compare, health, formatting, direct actions (${theme})`);
    }
  }
}
