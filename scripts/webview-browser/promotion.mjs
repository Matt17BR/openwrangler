import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runPromotionScenarios({ browser, baseUrl }) {
  // 6. Promote active viewing filters and sorts into draft steps and clear only the applied view rule
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in viewing query promotion: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=promotion`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();

    const bar = page.getByRole("region", { name: "Viewing filters" });
    await bar.waitFor();
    assert.match(await bar.locator("[data-view-filter-rule]").textContent(), /contains "a"/);
    assert.equal(await bar.locator("[data-view-sort-rule]").textContent(), "1. sales: descending, nulls last");
    assert.equal(await bar.getByRole("button", { name: "Promote filters" }).isEnabled(), true);
    assert.equal(await bar.getByRole("button", { name: "Promote sort" }).isEnabled(), true);
    await runAxeAudit(page, "viewing query promotion actions (dark, 1280x760)");

    await bar.getByRole("button", { name: "Promote filters" }).click();
    await page.waitForFunction(() => window.__OW_POSTED__.some((message) => message.request?.kind === "previewStep"));
    const filterPreview = await page.evaluate(
      () => window.__OW_POSTED__.filter((message) => message.request?.kind === "previewStep").at(-1).request
    );
    assert.equal(filterPreview.step.kind, "filterRows");
    assert.match(filterPreview.step.id, /^filterRows-/u);
    assert.deepEqual(filterPreview.step.params, {
      filterModel: {
        logic: "and",
        filters: [
          {
            column: { id: "c:0", name: "city" },
            type: "string",
            logic: "and",
            predicates: [{ kind: "predicate", operator: "contains", value: "a" }]
          }
        ],
        sort: []
      }
    });
    const draftReview = page.getByRole("region", { name: "Draft review" });
    await draftReview.waitFor();
    assert.match(await draftReview.textContent(), /Filter rows/);
    const filterPreviewResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(filterPreviewResponse.code, /pl\.col\("city"\)\.str\.contains\("a"\)/);

    await draftReview.getByRole("button", { name: "Apply step" }).click();
    await page.waitForFunction(() => {
      const posted = window.__OW_POSTED__;
      const applyIndex = posted.findIndex((message) => message.request?.kind === "applyDraft");
      return (
        applyIndex >= 0 &&
        posted
          .slice(applyIndex + 1)
          .some((message) => message.request?.kind === "getPage" && message.request.filterModel?.filters?.length === 0)
      );
    });
    const clearedFilterPage = await page.evaluate(() => {
      const posted = window.__OW_POSTED__;
      const applyIndex = posted.findIndex((message) => message.request?.kind === "applyDraft");
      return posted
        .slice(applyIndex + 1)
        .filter((message) => message.request?.kind === "getPage")
        .at(-1).request;
    });
    assert.deepEqual(clearedFilterPage.filterModel, {
      logic: "and",
      filters: [],
      sort: [{ column: "sales", direction: "desc", nulls: "last" }]
    });
    await page.getByText("No active filters").waitFor();
    assert.equal(await page.locator("[data-view-sort-rule]").textContent(), "1. sales: descending, nulls last");
    const filterApplied = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "planUpdated").at(-1)
    );
    assert.equal(filterApplied.action, "apply");
    assert.equal(filterApplied.code, filterPreviewResponse.code);
    assert.equal(filterApplied.metadata.steps.at(-1).kind, "filterRows");

    await page.getByRole("button", { name: "Promote sort" }).click();
    await page.waitForFunction(
      () => window.__OW_POSTED__.filter((message) => message.request?.kind === "previewStep").length >= 2
    );
    const sortPreview = await page.evaluate(
      () => window.__OW_POSTED__.filter((message) => message.request?.kind === "previewStep").at(-1).request
    );
    assert.equal(sortPreview.step.kind, "sortRows");
    assert.match(sortPreview.step.id, /^sortRows-/u);
    assert.deepEqual(sortPreview.step.params, {
      rules: [{ column: { id: "c:1", name: "sales" }, direction: "desc", nulls: "last" }]
    });
    await draftReview.waitFor();
    assert.match(await draftReview.textContent(), /Sort rows/);
    const sortPreviewResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(sortPreviewResponse.code, /df\.sort\(\["sales"\]/);

    await draftReview.getByRole("button", { name: "Apply step" }).click();
    await page.waitForFunction(() => {
      const posted = window.__OW_POSTED__;
      const applyCount = posted.filter((message) => message.request?.kind === "applyDraft").length;
      if (applyCount < 2) return false;
      const lastApplyIndex = posted.map((message) => message.request?.kind).lastIndexOf("applyDraft");
      return posted
        .slice(lastApplyIndex + 1)
        .some((message) => message.request?.kind === "getPage" && message.request.filterModel?.sort?.length === 0);
    });
    const clearedSortPage = await page.evaluate(() => {
      const posted = window.__OW_POSTED__;
      const lastApplyIndex = posted.map((message) => message.request?.kind).lastIndexOf("applyDraft");
      return posted
        .slice(lastApplyIndex + 1)
        .filter((message) => message.request?.kind === "getPage")
        .at(-1).request;
    });
    assert.deepEqual(clearedSortPage.filterModel, { logic: "and", filters: [], sort: [] });
    const sortApplied = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "planUpdated").at(-1)
    );
    assert.equal(sortApplied.action, "apply");
    assert.equal(sortApplied.code, sortPreviewResponse.code);
    assert.deepEqual(
      sortApplied.metadata.steps.map((step) => step.kind),
      ["filterRows", "sortRows"]
    );
    await bar.waitFor({ state: "detached" });
    await page.close();
    console.log("PASS browser viewing query promotion: filters and sort draft, apply, view clearing, generated code");
  }
}
