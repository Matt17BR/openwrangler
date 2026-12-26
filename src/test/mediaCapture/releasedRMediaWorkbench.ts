import * as assert from "node:assert/strict";
import type { Locator } from "playwright-core";
import type { ColumnReference, SessionMetadata } from "../../shared/protocol";
import type { TestApi } from "../extensionHost/extensionHostTestApi";

interface ReleasedRMediaWorkbenchDependencies {
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly requireFreshExactSessionPanelHydration: (
    testing: TestApi,
    sessionId: string,
    expectation: string
  ) => Promise<void>;
}

export function createReleasedRMediaWorkbench({
  columnReference,
  requireFreshExactSessionPanelHydration
}: ReleasedRMediaWorkbenchDependencies) {
  async function fitReleasedRMediaColumns(
    testing: TestApi,
    app: Locator,
    sessionId: string,
    columnNames: readonly [string, string, string]
  ): Promise<void> {
    const scroller = app.locator(".tableScroller").first();
    await scroller.waitFor({ state: "visible", timeout: 10_000 });
    const drawerLeft = await app
      .getByRole("complementary", { name: "Column profiles and filters", exact: true })
      .evaluate((element) => element.getBoundingClientRect().left);
    const geometry = await scroller.evaluate((element) => {
      const target = element as unknown as {
        clientWidth: number;
        getBoundingClientRect(): { left: number };
        querySelector(selector: string): { getBoundingClientRect(): { width: number } } | null;
      };
      const rowHeader = target.querySelector("th.rowHeader");
      if (!rowHeader) throw new Error("The R media grid has no row header.");
      return {
        clientWidth: target.clientWidth,
        left: target.getBoundingClientRect().left,
        rowHeaderWidth: rowHeader.getBoundingClientRect().width
      };
    });
    const visibleWidth = Math.min(geometry.clientWidth, drawerLeft - geometry.left);
    const leadingWidth = 155;
    const trailingWidth = Math.floor(visibleWidth - geometry.rowHeaderWidth - leadingWidth * 2);
    assert.ok(
      trailingWidth >= 140 && trailingWidth <= 240,
      `The R media grid cannot fit three complete columns: ${JSON.stringify({ ...geometry, drawerLeft, visibleWidth, trailingWidth })}.`
    );
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId, "The R media column fit requires the exact active session.");
    assert.ok(active);
    const fittedWidths = new Map(active.viewState.columnWidths);
    for (const [index, name] of columnNames.entries()) {
      fittedWidths.set(columnReference(active.metadata, name).id, index === 2 ? trailingWidth : leadingWidth);
    }
    await testing.updateViewState(sessionId, {
      ...active.viewState,
      columnWidths: fittedWidths,
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    });
    await requireFreshExactSessionPanelHydration(
      testing,
      sessionId,
      "The fitted R media grid must be acknowledged before capture."
    );
  }

  async function assertOnlyCompleteMediaColumnsVisible(
    app: Locator,
    expectedNames: readonly string[],
    scene: string
  ): Promise<void> {
    const drawerLeft = await app
      .getByRole("complementary", { name: "Column profiles and filters", exact: true })
      .evaluate((element) => element.getBoundingClientRect().left);
    const visible = await app
      .locator(".tableScroller")
      .first()
      .evaluate((element, clipRight) => {
        type HeaderElement = {
          getAttribute(name: string): string | null;
          getBoundingClientRect(): { left: number; right: number };
        };
        type ScrollerElement = HeaderElement & {
          readonly clientLeft: number;
          readonly clientWidth: number;
          querySelectorAll(selector: string): ArrayLike<HeaderElement>;
        };
        const scroller = element as unknown as ScrollerElement;
        const bounds = scroller.getBoundingClientRect();
        const viewportLeft = bounds.left + scroller.clientLeft;
        const viewportRight = Math.min(viewportLeft + scroller.clientWidth, clipRight);
        return Array.from(scroller.querySelectorAll("th[data-column]")).flatMap((header) => {
          const rectangle = header.getBoundingClientRect();
          if (rectangle.right <= viewportLeft + 0.5 || rectangle.left >= viewportRight - 0.5) return [];
          return [
            {
              name: header.getAttribute("data-column"),
              complete: rectangle.left >= viewportLeft - 0.5 && rectangle.right <= viewportRight + 0.5,
              left: rectangle.left,
              right: rectangle.right,
              viewportLeft,
              viewportRight
            }
          ];
        });
      }, drawerLeft);
    assert.deepEqual(
      visible.map((header) => header.name),
      expectedNames,
      `${scene} must show exactly three complete columns: ${JSON.stringify(visible)}.`
    );
    assert.ok(
      visible.every((header) => header.complete),
      `${scene} contains a clipped column: ${JSON.stringify(visible)}.`
    );
  }

  async function assertMediaColumnTitlesUnclipped(
    app: Locator,
    columnNames: readonly string[],
    scene: string
  ): Promise<void> {
    for (const columnName of columnNames) {
      const title = app.locator(`th[data-column="${columnName}"] .columnTitle`).first();
      await title.waitFor({ state: "visible", timeout: 10_000 });
      const geometry = await title.evaluate((element) => {
        const target = element as unknown as {
          clientWidth: number;
          scrollWidth: number;
          textContent: string | null;
        };
        return {
          clientWidth: target.clientWidth,
          scrollWidth: target.scrollWidth,
          text: target.textContent?.trim() ?? ""
        };
      });
      assert.equal(geometry.text, columnName, `${scene} must retain the complete ${columnName} title.`);
      assert.ok(
        geometry.scrollWidth <= geometry.clientWidth + 1,
        `${scene} must not clip the ${columnName} title: ${JSON.stringify(geometry)}.`
      );
    }
  }

  return {
    assertMediaColumnTitlesUnclipped,
    assertOnlyCompleteMediaColumnsVisible,
    fitReleasedRMediaColumns
  };
}
