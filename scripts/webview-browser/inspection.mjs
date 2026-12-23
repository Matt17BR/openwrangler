import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runInspectionScenarios({ browser, baseUrl }) {
  // 10. Pipeline waterfall and distribution shift debugger in step inspection
  {
    for (const theme of ["dark", "light"]) {
      const page = await browser.newPage();
      page.on("pageerror", (error) => {
        throw new Error(`Uncaught page error in inspection ${theme}: ${error.message}`);
      });
      page.setDefaultTimeout(15_000);
      await page.setViewportSize({ width: 1280, height: 760 });
      await page.goto(`${baseUrl}/harness?theme=${theme}&scenario=inspection`, { waitUntil: "networkidle" });
      await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
      await page.evaluate(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              kind: "editorAction",
              action: "selectStep",
              stepId: "fill-step"
            },
            origin: window.location.origin
          })
        );
      });
      await page.getByRole("heading", { name: "Pipeline row-count waterfall" }).waitFor();
      await page.getByText("20.0% → 0%", { exact: true }).waitFor();
      await page.getByText("-20 pp", { exact: true }).waitFor();
      assert.equal(await page.getByRole("img", { name: /Before and after distribution of sales/ }).isVisible(), true);
      await runAxeAudit(page, `step inspection waterfall (${theme}, 1280x760)`);
      await page.close();
      console.log(`PASS browser inspection: waterfall, null-rate shifts, overlaid histograms (${theme})`);
    }
  }
}
