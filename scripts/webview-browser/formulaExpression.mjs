import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runFormulaExpressionScenarios({ browser, baseUrl }) {
  // 6. Chained Formula Builder: ordered terms, live preview, keyboard controls, and axe
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in chained formula authoring: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Search operations" }).fill("Formula");
    await dialog.getByRole("button", { name: /Formula column/ }).click();
    const preview = dialog.getByLabel("Formula preview");
    assert.equal(await dialog.getByLabel("Left column").inputValue(), "c:1");
    assert.equal(await dialog.getByLabel("Operator").inputValue(), "add");
    await dialog.getByLabel("Operator").selectOption("multiply");
    await dialog.getByLabel("Numeric value").fill("2");
    await dialog.getByLabel("New column").fill("projected_sales");
    assert.equal(await preview.textContent(), "projected_sales = (sales * 2)");
    await dialog.getByRole("button", { name: "Add term" }).click();
    await dialog.getByLabel("Operator 2").selectOption("subtract");
    await dialog.getByLabel("Right operand 2").selectOption("column");
    await dialog.getByLabel("Right column 2").selectOption("c:1");
    assert.equal(await preview.textContent(), "projected_sales = ((sales * 2) - sales)");
    await runAxeAudit(page, "chained formula builder (dark, 1280x760)");
    const moveUp = dialog.getByRole("button", { name: "Move formula term 2 up" });
    await moveUp.focus();
    await page.keyboard.press("Enter");
    assert.equal(await preview.textContent(), "projected_sales = ((sales - sales) * 2)");
    await dialog.getByRole("button", { name: "Move formula term 1 down" }).click();
    assert.equal(await preview.textContent(), "projected_sales = ((sales * 2) - sales)");
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "formula"
      )
    );
    const formulaRequest = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter((message) => message.request?.kind === "previewStep" && message.request.step?.kind === "formula")
          .at(-1).request
    );
    assert.equal(formulaRequest.step.params.operator, undefined);
    assert.equal(formulaRequest.step.params.rightColumn, undefined);
    assert.equal(formulaRequest.step.params.value, undefined);
    assert.deepEqual(formulaRequest.step.params.leftColumn, { id: "c:1", name: "sales" });
    assert.equal(formulaRequest.step.params.newColumn, "projected_sales");
    assert.deepEqual(formulaRequest.step.params.terms, [
      { operator: "multiply", value: 2 },
      { operator: "subtract", rightColumn: { id: "c:1", name: "sales" } }
    ]);
    await page.waitForFunction(() => window.__OW_STEP_RESPONSES__.some((response) => response.kind === "stepPreview"));
    const formulaResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(formulaResponse.code, /\(\(pl\.col\("sales"\) \* pl\.lit\(2\)\) - pl\.col\("sales"\)\)/);
    await page.close();
    console.log(
      "PASS browser chained formula: ordered terms, live preview, keyboard move controls, exact wire shape, axe"
    );
  }

  // 7. Expression Builder: multi-branch CASE WHEN, keyboard reordering, exact wire shape, and axe
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in expression authoring: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=default`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    await page.getByRole("button", { name: "Add step" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Search operations" }).fill("Expression");
    await dialog.getByRole("button", { name: /Expression column/ }).click();
    assert.equal(await dialog.getByRole("combobox", { name: "Result type" }).inputValue(), "float");
    assert.equal(await dialog.getByRole("combobox", { name: "Expression structure" }).inputValue(), "expression");
    assert.equal(await dialog.getByRole("combobox", { name: "Expression column" }).inputValue(), "c:1");
    await dialog.getByRole("combobox", { name: "Expression structure" }).selectOption("case");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 condition column" }).inputValue(), "c:0");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 condition operator" }).inputValue(), "isNotNull");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 result column" }).inputValue(), "c:1");
    await dialog.getByRole("combobox", { name: "Branch 1 condition operator" }).selectOption("contains");
    await dialog.getByRole("textbox", { name: "Branch 1 condition comparison value" }).fill("Mil");
    await dialog.getByRole("textbox", { name: "New column name" }).fill("expression_result");
    await dialog.getByRole("button", { name: "Add branch" }).click();
    await dialog.getByRole("combobox", { name: "Branch 2 condition operator" }).selectOption("isNull");
    await dialog.getByRole("combobox", { name: "Branch 2 result type" }).selectOption("literal");
    await dialog.getByRole("textbox", { name: "Branch 2 result number" }).fill("5");
    await runAxeAudit(page, "expression builder (dark, 1280x760)");
    const moveUp = dialog.getByRole("button", { name: "Move Branch 2 up" });
    await moveUp.focus();
    await page.keyboard.press("Enter");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 1 condition operator" }).inputValue(), "isNull");
    assert.equal(await dialog.getByRole("combobox", { name: "Branch 2 condition operator" }).inputValue(), "contains");
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "expression"
      )
    );
    const expressionRequest = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter((message) => message.request?.kind === "previewStep" && message.request.step?.kind === "expression")
          .at(-1).request
    );
    assert.deepEqual(expressionRequest.step.params, {
      newColumn: "expression_result",
      resultType: "float",
      expression: {
        kind: "case",
        branches: [
          {
            when: {
              kind: "condition",
              column: { id: "c:0", name: "city" },
              columnType: "string",
              predicate: { kind: "predicate", operator: "isNull" }
            },
            then: { kind: "literal", value: 5 }
          },
          {
            when: {
              kind: "condition",
              column: { id: "c:0", name: "city" },
              columnType: "string",
              predicate: { kind: "predicate", operator: "contains", value: "Mil" }
            },
            then: { kind: "column", column: { id: "c:1", name: "sales" }, columnType: "float" }
          }
        ],
        otherwise: { kind: "column", column: { id: "c:1", name: "sales" }, columnType: "float" }
      }
    });
    await page.waitForFunction(() => window.__OW_STEP_RESPONSES__.some((response) => response.kind === "stepPreview"));
    const expressionResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(expressionResponse.code, /expression_result/);
    await page.close();
    console.log(
      "PASS browser expression builder: multi-branch CASE WHEN, keyboard move controls, exact wire shape, axe"
    );
  }
}
