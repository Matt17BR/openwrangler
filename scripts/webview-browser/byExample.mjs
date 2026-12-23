import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runByExampleScenarios({ browser, baseUrl }) {
  // 3. Transform by Example table: keyboard editing, validation, nulls, and row controls
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example authoring: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("textbox", { name: "Search operations" });
    await search.fill("Transform by example");
    await dialog.getByRole("button", { name: /Transform by example/ }).click();
    const table = dialog.getByRole("table", { name: "Examples in source-column order" });
    await table.waitFor();
    assert.equal(await dialog.getByRole("combobox", { name: "Output type" }).inputValue(), "text");
    assert.equal(await dialog.getByLabel("Example 1 input city", { exact: true }).inputValue(), "Milan");
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Berlin");
    assert.equal(await dialog.getByLabel("Example 2 output", { exact: true }).inputValue(), "");
    await runAxeAudit(page, "by-example table (dark, 1280x760)");

    await dialog.getByRole("checkbox", { name: "sales" }).check();
    await dialog.getByRole("alert").waitFor();
    assert.match(
      await dialog.getByRole("alert").textContent(),
      /Example 1 input sales: Enter a number or mark it null\./
    );
    await page.waitForFunction(() => document.querySelector('button[type="submit"]')?.disabled === true);
    assert.equal(await dialog.getByRole("button", { name: "Preview changes" }).isDisabled(), true);
    await runAxeAudit(page, "by-example table with validation errors (dark, 1280x760)");

    const firstSales = dialog.getByLabel("Example 1 input sales", { exact: true });
    await firstSales.focus();
    await page.keyboard.type("12.5");
    await dialog.getByLabel("Example 2 input sales", { exact: true }).fill("25.5");
    await dialog.getByRole("alert").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector('button[type="submit"]')?.disabled === false);
    assert.equal(await dialog.getByRole("button", { name: "Preview changes" }).isEnabled(), true);

    const cityNull = dialog.getByRole("checkbox", { name: "Example 2 input city is null" });
    await cityNull.focus();
    await page.keyboard.press("Space");
    assert.equal(await cityNull.isChecked(), true);
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).isDisabled(), true);

    await dialog.getByRole("combobox", { name: "Output type" }).selectOption("number");
    await dialog.getByRole("alert").waitFor();
    await dialog.getByLabel("Example 1 output", { exact: true }).fill("1");
    await dialog.getByLabel("Example 2 output", { exact: true }).fill("2");
    await dialog.getByRole("alert").waitFor({ state: "detached" });

    const addExample = dialog.getByRole("button", { name: "Add example" });
    await addExample.focus();
    await page.keyboard.press("Enter");
    await dialog.getByLabel("Example 3 input city", { exact: true }).waitFor();
    await dialog.getByRole("alert").waitFor();
    await dialog.getByLabel("Example 3 input city", { exact: true }).fill("Paris");
    await dialog.getByLabel("Example 3 input sales", { exact: true }).fill("7.5");
    await dialog.getByLabel("Example 3 output", { exact: true }).fill("3");
    await dialog.getByRole("alert").waitFor({ state: "detached" });

    const moveUp = dialog.getByRole("button", { name: "Move example 3 up" });
    await moveUp.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      () => document.querySelector('input[aria-label="Example 2 input city"]')?.value === "Paris"
    );
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Paris");
    assert.equal(await dialog.getByLabel("Example 3 input city", { exact: true }).isDisabled(), true);
    assert.equal(
      await dialog.getByRole("group", { name: "Examples" }).evaluate((element) => element === document.activeElement),
      true
    );

    const removeExample = dialog.getByRole("button", { name: "Remove example 2" });
    await removeExample.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("table.byExampleTable tbody tr").length === 2);
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).isDisabled(), true);
    assert.equal(await dialog.getByRole("button", { name: "Remove example 1" }).isDisabled(), true);
    assert.equal(
      await dialog.getByRole("group", { name: "Examples" }).evaluate((element) => element === document.activeElement),
      true
    );
    await runAxeAudit(page, "by-example table edited (dark, 1280x760)");

    await dialog.getByRole("button", { name: "Preview changes" }).click();
    const previewHandle = await page.waitForFunction(() => {
      const message = window.__OW_POSTED__.find((candidate) => candidate.request?.kind === "previewStep");
      return message ?? false;
    });
    const previewMessage = await previewHandle.jsonValue();
    assert.equal(previewMessage.request.step.kind, "byExample");
    assert.deepEqual(previewMessage.request.step.params, {
      sourceColumns: [
        { id: "c:0", name: "city" },
        { id: "c:1", name: "sales" }
      ],
      newColumn: "example_result",
      examples: [
        { inputs: ["Milan", 12.5], output: 1 },
        { inputs: [null, 25.5], output: 2 }
      ]
    });
    await page.close();
    console.log("PASS browser by-example authoring: typed cells, validation, null toggle, row controls, preview");
  }

  // 4. Transform by Example row picker: choose current rows, edit output, preview
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example row picker: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("textbox", { name: "Search operations" });
    await search.fill("Transform by example");
    await dialog.getByRole("button", { name: /Transform by example/ }).click();
    await dialog.getByRole("table", { name: "Examples in source-column order" }).waitFor();
    await dialog.getByRole("checkbox", { name: "sales" }).check();
    await dialog.getByRole("alert").waitFor();

    const useRow = dialog.getByRole("button", { name: "Use row as example for example 1" });
    await useRow.focus();
    await page.keyboard.press("Enter");
    const picker = dialog.getByRole("region", { name: "Current rows for example 1" });
    await picker.waitFor();
    await runAxeAudit(page, "by-example row picker (dark, 1280x760)");
    await picker.getByRole("button", { name: 'Row 1 city: "Milan", sales: 13.5' }).click();
    assert.equal(await dialog.getByLabel("Example 1 input city", { exact: true }).inputValue(), "Milan");
    assert.equal(await dialog.getByLabel("Example 1 input sales", { exact: true }).inputValue(), "13.5");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Example 1 output");
    await page.keyboard.press("Control+A");
    await page.keyboard.type("MILAN");

    await dialog.getByRole("button", { name: "Use row as example for example 2" }).click();
    await dialog.getByRole("button", { name: 'Row 3 city: "Paris", sales: null' }).click();
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Paris");
    assert.equal(await dialog.getByLabel("Example 2 input sales", { exact: true }).isDisabled(), true);
    assert.equal(await dialog.getByRole("checkbox", { name: "Example 2 input sales is null" }).isChecked(), true);
    await dialog.getByRole("alert").waitFor({ state: "detached" });
    await runAxeAudit(page, "by-example row picker applied (dark, 1280x760)");

    await dialog.getByRole("button", { name: "Preview changes" }).click();
    const previewHandle = await page.waitForFunction(() => {
      const message = window.__OW_POSTED__.find((candidate) => candidate.request?.kind === "previewStep");
      return message ?? false;
    });
    const previewMessage = await previewHandle.jsonValue();
    assert.equal(previewMessage.request.step.kind, "byExample");
    assert.deepEqual(previewMessage.request.step.params, {
      sourceColumns: [
        { id: "c:0", name: "city" },
        { id: "c:1", name: "sales" }
      ],
      newColumn: "example_result",
      examples: [
        { inputs: ["Milan", 13.5], output: "MILAN" },
        { inputs: ["Paris", null], output: "" }
      ]
    });
    await page.close();
    console.log("PASS browser by-example row picker: current row, null cell, output focus, preview");
  }
  // 5. Transform by Example JSON editor: collapsible, synchronized, and keyboard accessible
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in by-example JSON editor: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    const search = dialog.getByRole("textbox", { name: "Search operations" });
    await search.fill("Transform by example");
    await dialog.getByRole("button", { name: /Transform by example/ }).click();
    await dialog.getByRole("table", { name: "Examples in source-column order" }).waitFor();

    const jsonToggle = dialog.getByRole("button", { name: "Edit as JSON" });
    assert.equal(await jsonToggle.getAttribute("aria-expanded"), "false");
    await jsonToggle.focus();
    await page.keyboard.press("Enter");
    assert.equal(await jsonToggle.getAttribute("aria-expanded"), "true");
    const jsonInput = dialog.getByLabel("Examples JSON");
    await jsonInput.waitFor();
    await page.keyboard.press("Tab");
    assert.equal(await jsonInput.evaluate((element) => element === document.activeElement), true);
    assert.deepEqual(JSON.parse(await jsonInput.inputValue()), [
      { inputs: ["Milan"], output: "" },
      { inputs: ["Berlin"], output: "" }
    ]);
    await runAxeAudit(page, "by-example JSON editor open (dark, 1280x760)");

    await jsonInput.fill(
      JSON.stringify([
        { inputs: ["Milan"], output: "M" },
        { inputs: ["Paris"], output: "P" },
        { inputs: ["Oslo"], output: "O" }
      ])
    );
    await dialog.getByLabel("Example 3 input city", { exact: true }).waitFor();
    assert.equal(await dialog.getByLabel("Example 2 input city", { exact: true }).inputValue(), "Paris");
    assert.equal(await dialog.getByLabel("Example 3 output", { exact: true }).inputValue(), "O");

    await dialog.getByLabel("Example 2 output", { exact: true }).fill("PARIS");
    await page.waitForFunction(
      () => JSON.parse(document.querySelector("textarea.byExampleJsonInput")?.value ?? "[]")[1]?.output === "PARIS"
    );

    await jsonInput.fill("{");
    await dialog.getByText("Examples JSON must be valid JSON.").waitFor();
    assert.equal(await dialog.getByLabel("Example 2 output", { exact: true }).inputValue(), "PARIS");
    await jsonToggle.click();
    assert.equal(await dialog.getByLabel("Examples JSON").count(), 0);
    await page.close();
    console.log("PASS browser by-example JSON editor: collapsible, keyboard accessible, table sync, validation");
  }
}
