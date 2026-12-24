import assert from "node:assert/strict";
import { runAxeAudit } from "./harness.mjs";

export async function runLayoutScenarios({ browser, baseUrl }) {
  // 7. Pin columns, reorder columns, keep pinned columns sticky while scrolling, and commit the order as a step
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in column layout: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=wide`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();

    await page.locator('th[data-column="metric_2"] summary').click();
    await page.locator("details.columnMenu[open] .columnMenuContent").getByRole("button", { name: "Pin left" }).click();
    assert.equal(await page.locator('th[data-column="metric_2"]').getAttribute("data-pinned"), "true");
    assert.equal(await page.locator('th[data-column="metric_2"]').getAttribute("data-grid-column"), "0");
    assert.equal(await page.locator('th[data-column="metric_2"]').evaluate((el) => el.style.left), "58px");

    const schemaRail = page.locator(".schemaRail");
    if ((await schemaRail.count()) === 0) {
      await page.getByRole("button", { name: "Toggle schema rail" }).click();
    }
    const metricFiveRow = schemaRail
      .locator(".schemaRailRow")
      .filter({ has: page.locator(".schemaColumnName", { hasText: /^metric_5$/u }) });
    await metricFiveRow.getByRole("button", { name: "Pin metric_5 left" }).click();
    assert.equal(await page.locator('th[data-column="metric_5"]').getAttribute("data-pinned"), "true");
    assert.equal(await page.locator('th[data-column="metric_5"]').getAttribute("data-grid-column"), "1");
    assert.equal(await page.locator('th[data-column="metric_5"]').evaluate((el) => el.style.left), "248px");
    assert.equal(await page.locator('th[data-pinned="true"]').count(), 2);
    assert.equal(await page.locator('td[data-grid-row="0"][data-pinned="true"]').count(), 2);
    assert.equal(await page.locator('td[data-grid-row="0"][data-pinned="true"]').first().textContent(), "14.5");
    assert.equal(
      await page
        .locator('td[data-grid-row="0"][data-pinned="true"]')
        .first()
        .evaluate((el) => getComputedStyle(el).getPropertyValue("--ow-pinned-left").trim()),
      "58px"
    );

    const cityRailItem = schemaRail
      .locator(".schemaRailRow")
      .filter({ has: page.locator(".schemaColumnName", { hasText: /^city$/u }) })
      .locator(".schemaRailItem");
    await cityRailItem.focus();
    await page.keyboard.press("Alt+ArrowRight");
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll("th[data-column]"))
          .map((header) => header.dataset.column)
          .slice(0, 4)
          .join(",") === "metric_2,metric_5,metric_1,city"
    );

    const scroller = page.locator('[data-testid="data-grid-scroller"]');
    const beforeScroll = await page.evaluate(() => {
      const scrollerBounds = document.querySelector('[data-testid="data-grid-scroller"]').getBoundingClientRect();
      const headerBounds = document.querySelector('th[data-column="metric_2"]').getBoundingClientRect();
      const cellBounds = document.querySelector('td[data-grid-row="0"][data-pinned="true"]').getBoundingClientRect();
      return {
        headerLeft: headerBounds.left - scrollerBounds.left,
        cellLeft: cellBounds.left - scrollerBounds.left
      };
    });
    await scroller.evaluate((element) => {
      element.scrollLeft = 1_200;
      element.dispatchEvent(new Event("scroll"));
    });
    await page.waitForFunction(() => {
      const element = document.querySelector('[data-testid="data-grid-scroller"]');
      return (
        element &&
        element.scrollLeft > 1_000 &&
        document.querySelector('th[data-column="metric_7"]') &&
        !document.querySelector('th[data-column="city"]')
      );
    });
    const scrollState = await page.evaluate(() => {
      const scrollerElement = document.querySelector('[data-testid="data-grid-scroller"]');
      const scrollerBounds = scrollerElement.getBoundingClientRect();
      const pinnedHeader = document.querySelector('th[data-column="metric_2"]');
      const pinnedSecond = document.querySelector('th[data-column="metric_5"]');
      const pinnedCell = document.querySelector('td[data-grid-row="0"][data-pinned="true"]');
      const headerBounds = pinnedHeader.getBoundingClientRect();
      const secondBounds = pinnedSecond.getBoundingClientRect();
      const cellBounds = pinnedCell.getBoundingClientRect();
      return {
        scrollLeft: scrollerElement.scrollLeft,
        headerLeft: headerBounds.left - scrollerBounds.left,
        cellLeft: cellBounds.left - scrollerBounds.left,
        cellStyleLeft: Number.parseFloat(getComputedStyle(pinnedCell).left),
        secondLeft: secondBounds.left - scrollerBounds.left,
        headerVisible:
          headerBounds.left >= scrollerBounds.left &&
          headerBounds.right <= scrollerBounds.right &&
          headerBounds.top >= scrollerBounds.top &&
          headerBounds.bottom <= scrollerBounds.bottom,
        cellVisible:
          cellBounds.left >= scrollerBounds.left &&
          cellBounds.right <= scrollerBounds.right &&
          cellBounds.top >= scrollerBounds.top &&
          cellBounds.bottom <= scrollerBounds.bottom,
        cityRendered: Boolean(document.querySelector('th[data-column="city"]'))
      };
    });
    assert.ok(scrollState.scrollLeft > 1_000);
    assert.ok(Math.abs(scrollState.headerLeft - beforeScroll.headerLeft) < 1);
    assert.ok(Math.abs(scrollState.cellLeft - beforeScroll.cellLeft) < 1);
    assert.ok(Math.abs(scrollState.cellStyleLeft - scrollState.cellLeft) <= 1);
    assert.ok(scrollState.headerVisible);
    assert.ok(scrollState.cellVisible);
    assert.equal(scrollState.secondLeft > scrollState.headerLeft, true);
    assert.equal(scrollState.cityRendered, false);
    await runAxeAudit(page, "pinned columns horizontally scrolled (dark, 1280x760)");

    const commitButton = schemaRail.getByRole("button", { name: "Commit order as step" });
    await commitButton.click();
    await page.waitForFunction(() =>
      window.__OW_POSTED__.some(
        (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "selectColumns"
      )
    );
    const orderPreview = await page.evaluate(
      () =>
        window.__OW_POSTED__
          .filter(
            (message) => message.request?.kind === "previewStep" && message.request.step?.kind === "selectColumns"
          )
          .at(-1).request
    );
    assert.match(orderPreview.step.id, /^selectColumns-/u);
    const expectedIds = [
      "c:2",
      "c:5",
      "c:1",
      "c:0",
      "c:3",
      "c:4",
      ...Array.from({ length: 30 }, (_, index) => `c:${index + 6}`)
    ];
    assert.deepEqual(
      orderPreview.step.params.columns.map((column) => column.id),
      expectedIds
    );
    const draftReview = page.getByRole("region", { name: "Draft review" });
    await draftReview.waitFor();
    assert.match(await draftReview.textContent(), /Select columns/);
    const orderPreviewResponse = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__.filter((response) => response.kind === "stepPreview").at(-1)
    );
    assert.match(orderPreviewResponse.code, /df\.select\(\["metric_2", "metric_5", "metric_1", "city"/);

    await draftReview.getByRole("button", { name: "Apply step" }).click();
    await page.waitForFunction(() =>
      window.__OW_STEP_RESPONSES__.some(
        (response) =>
          response.kind === "planUpdated" &&
          response.action === "apply" &&
          response.metadata.steps.at(-1)?.kind === "selectColumns"
      )
    );
    const orderApplied = await page.evaluate(() =>
      window.__OW_STEP_RESPONSES__
        .filter((response) => response.kind === "planUpdated" && response.action === "apply")
        .at(-1)
    );
    assert.equal(orderApplied.code, orderPreviewResponse.code);
    await page.close();
    console.log(
      "PASS browser column layout: sticky pinned columns during horizontal scroll, keyboard reorder, commit selectColumns step, axe"
    );
  }

  // 8. Opening a column menu in a narrow pane scrolls a clipped actions button into view.
  {
    const page = await browser.newPage();
    page.on("pageerror", (error) => {
      throw new Error(`Uncaught page error in narrow column menu: ${error.message}`);
    });
    page.setDefaultTimeout(15_000);
    await page.setViewportSize({ width: 360, height: 700 });
    await page.goto(`${baseUrl}/harness?theme=dark&scenario=wide`, { waitUntil: "networkidle" });
    await page.locator('td[data-grid-row="0"][data-grid-column="0"]').waitFor();
    const summary = page.locator('th[data-column="metric_2"] summary');
    await summary.waitFor({ state: "attached" });
    const before = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="data-grid-scroller"]');
      const button = document.querySelector('th[data-column="metric_2"] summary');
      const scrollerBounds = scroller.getBoundingClientRect();
      const buttonBounds = button.getBoundingClientRect();
      scroller.scrollLeft = Math.max(0, scroller.scrollLeft + buttonBounds.left - scrollerBounds.right - 12);
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      const clippedBounds = button.getBoundingClientRect();
      return {
        scrollLeft: scroller.scrollLeft,
        scrollerRight: scroller.getBoundingClientRect().right,
        buttonRight: clippedBounds.right,
        buttonLeft: clippedBounds.left
      };
    });
    assert.ok(before.buttonLeft > before.scrollerRight, "The actions button should start clipped on the right.");
    await summary.evaluate((element) => element.focus({ preventScroll: true }));
    await page.keyboard.press("Enter");
    const menu = page.locator("details.columnMenu[open] .columnMenuContent");
    await menu.waitFor({ state: "visible" });
    const afterOpen = await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="data-grid-scroller"]');
      const button = document.querySelector('th[data-column="metric_2"] summary');
      const content = document.querySelector("details.columnMenu[open] .columnMenuContent");
      const scrollerBounds = scroller.getBoundingClientRect();
      const buttonBounds = button.getBoundingClientRect();
      const contentBounds = content.getBoundingClientRect();
      return {
        scrollLeft: scroller.scrollLeft,
        scrollerRight: scrollerBounds.right,
        buttonLeft: buttonBounds.left,
        buttonRight: buttonBounds.right,
        visibility: getComputedStyle(content).visibility,
        menuLeft: contentBounds.left,
        menuRight: contentBounds.right,
        viewportWidth: document.documentElement.clientWidth
      };
    });
    assert.ok(afterOpen.scrollLeft > before.scrollLeft);
    assert.ok(afterOpen.buttonLeft < afterOpen.scrollerRight);
    assert.ok(afterOpen.buttonRight <= afterOpen.scrollerRight + 1);
    assert.equal(afterOpen.visibility, "visible");
    assert.ok(afterOpen.menuLeft >= 0);
    assert.ok(afterOpen.menuRight <= afterOpen.viewportWidth + 1);
    await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="data-grid-scroller"]');
      scroller.scrollLeft = 0;
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await page.waitForFunction(() => {
      const content = document.querySelector("details.columnMenu[open] .columnMenuContent");
      return content && getComputedStyle(content).visibility === "hidden";
    });
    await page.close();
    console.log("PASS browser column layout: narrow pane menu scrolls clipped actions button into view");
  }
}
