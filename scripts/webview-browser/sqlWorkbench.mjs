import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runSqlWorkbenchScenarios({ browser, baseUrl }) {
  // 8. SQL query scratchpad: toolbar entry, schema-aware completion, read-only validation, and axe
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in SQL workbench: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=sql`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "SQL", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Add cleaning step" });
    await dialog.waitFor();
    assert.equal(await dialog.getByRole("heading", { name: "SQL query" }).isVisible(), true);
    const query = dialog.getByRole("combobox", { name: "SQL query" });
    assert.equal(await query.inputValue(), "SELECT * FROM df");
    await runAxeAudit(page, "SQL query scratchpad (dark, 1280x760)");

    await query.fill("SELECT * FROM df.s");
    const listbox = dialog.getByRole("listbox", { name: "SQL completions" });
    await listbox.waitFor();
    assert.deepEqual(await listbox.getByRole("option").allTextContents(), ["salesdf column · float"]);
    await runAxeAudit(page, "SQL query completions (dark, 1280x760)");
    await query.press("Enter");
    assert.equal(await query.inputValue(), "SELECT * FROM df.sales");

    await query.fill("PRAGMA show_tables");
    assert.equal(await query.getAttribute("aria-invalid"), "true");
    assert.equal(
      await dialog.getByRole("alert").textContent(),
      "SQL query is read-only; PRAGMA statements are blocked."
    );
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    assert.equal(
      await page.evaluate(() =>
        window.__OW_POSTED__.some(
          (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "sqlQuery"
        )
      ),
      false
    );

    await query.fill("SELECT city, sales FROM df WHERE sales > 20");
    assert.equal(await query.getAttribute("aria-invalid"), "false");
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "sqlQuery"
      )
    );
    const sqlRequest = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter((message) => message.request?.kind === "previewStep" && message.request.step?.kind === "sqlQuery")
          .at(-1).request
    );
    assert.deepEqual(sqlRequest.step.params, { query: "SELECT city, sales FROM df WHERE sales > 20" });
    await page.waitForFunction(() =>
      window.__OW_STEP_RESPONSES__.some(
        (response) => response.kind === "stepPreview" && response.metadata.draftStep?.kind === "sqlQuery"
      )
    );
    const sqlPreview = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__
        .filter((response) => response.kind === "stepPreview" && response.metadata.draftStep?.kind === "sqlQuery")
        .at(-1)
    );
    assert.match(sqlPreview.code, /run_sql_query\(connection, df, "SELECT city, sales FROM df WHERE sales > 20"\)/);
    await page.close();
    console.log(
      "PASS browser SQL workbench: toolbar entry, schema-aware completion, read-only validation, exact wire shape, axe"
    );
  }
}
