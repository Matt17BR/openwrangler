import * as assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { type Frame, type Locator, type Page } from "playwright-core";
import type { ColumnReference, FilterModel, SessionMetadata, SessionSource } from "../../shared/protocol";
import { pollAcceptanceCondition } from "./playwrightLifecycle";
import { exactSessionApp } from "./acknowledgedRenderer";
import { assertExactBytes } from "./acceptanceSourceFixture";
import { cleanupAcceptanceTemporaryDirectory } from "./acceptanceTemporaryDirectory";
import { persistedReplayExportRequest } from "./persistedReplayExport";
import { PACKAGED_FIRST_USE_ROW_COUNT, PACKAGED_SCREENSHOT_COLUMNS } from "./screenshotEvidence";
import type { TestApi } from "./extensionHostTestApi";

export interface PackagedPersistedReplayDependencies {
  readonly GRID_COLUMN_WINDOW: Readonly<{ columnOffset: number; columnLimit: number }>;
  readonly PERSISTED_PANEL_COLUMN_WIDTH: number;
  readonly PERSISTED_PANEL_FIRST_VISIBLE_ROW: number;
  readonly PERSISTED_PANEL_OUTPUT_COLUMN: string;
  readonly PERSISTED_PANEL_SCROLL_LEFT: number;
  readonly PERSISTED_PANEL_SELECTED_COLUMN: string;
  readonly PERSISTED_PANEL_STEP_ID: string;
  readonly SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS: number;
  readonly SHORT_FIXTURE_FIRST_VISIBLE_ROW: number;
  readonly closeVisibleWorkbenchPart: (
    workbench: Page,
    selector: string,
    commandCandidates: readonly string[]
  ) => Promise<void>;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly connectToEditorWorkbench: () => Promise<Page>;
  readonly csvSource: (uri: vscode.Uri) => SessionSource;
  readonly persistedPanelFilterModel: () => FilterModel;
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly semicolonCsvSource: (uri: vscode.Uri) => SessionSource;
  readonly synchronizedSessionApp: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    context: string,
    timeoutMs?: number
  ) => Promise<Locator>;
  readonly tsvSource: (uri: vscode.Uri) => SessionSource;
  readonly waitFor: (
    predicate: () => boolean,
    timeoutMs: number,
    expectation: string,
    diagnostics?: () => string | Promise<string>
  ) => Promise<void>;
  readonly waitForLocatorText: (
    locator: Locator,
    predicate: (text: string) => boolean,
    timeoutMs: number,
    expectation: string,
    diagnostics?: (lastText: string) => string
  ) => Promise<void>;
  readonly waitForOpenWranglerGridTarget: (
    workbench: Page,
    testing: TestApi,
    expectedSessionId: string,
    expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
  ) => Promise<{ page: Page; frame: Frame }>;
  readonly waitForSettledViewState: (testing: TestApi, expectation: string) => Promise<void>;
}

export function createPackagedPersistedReplay(deps: PackagedPersistedReplayDependencies) {
  const {
    GRID_COLUMN_WINDOW,
    PERSISTED_PANEL_COLUMN_WIDTH,
    PERSISTED_PANEL_FIRST_VISIBLE_ROW,
    PERSISTED_PANEL_OUTPUT_COLUMN,
    PERSISTED_PANEL_SCROLL_LEFT,
    PERSISTED_PANEL_SELECTED_COLUMN,
    PERSISTED_PANEL_STEP_ID,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    SHORT_FIXTURE_FIRST_VISIBLE_ROW,
    closeVisibleWorkbenchPart,
    columnReference,
    connectToEditorWorkbench,
    csvSource,
    persistedPanelFilterModel,
    recordAcceptanceProgress,
    semicolonCsvSource,
    synchronizedSessionApp,
    tsvSource,
    waitFor,
    waitForLocatorText,
    waitForOpenWranglerGridTarget,
    waitForSettledViewState
  } = deps;

  async function seedVisiblePersistedPanel(testing: TestApi, fixture: vscode.Uri): Promise<void> {
    const sourceBytes = readFileSync(fixture.fsPath);
    recordAcceptanceProgress("seed:visible-panel:open");
    const opened = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: semicolonCsvSource(fixture),
      backend: "polars",
      pageSize: 200,
      mode: "editing"
    });
    assert.equal(
      opened.kind,
      "sessionOpened",
      opened.kind === "error"
        ? `The persisted-panel seed failed to open: ${opened.code}: ${opened.message}`
        : `The persisted-panel seed returned ${opened.kind}.`
    );
    if (opened.kind !== "sessionOpened") return;
    assert.deepEqual(opened.metadata.shape, {
      rows: PACKAGED_FIRST_USE_ROW_COUNT,
      columns: PACKAGED_SCREENSHOT_COLUMNS.length
    });

    recordAcceptanceProgress("seed:visible-panel:preview");
    const preview = await testing.request({
      kind: "previewStep",
      ...GRID_COLUMN_WINDOW,
      sessionId: opened.metadata.sessionId,
      revision: opened.metadata.revision,
      step: {
        id: PERSISTED_PANEL_STEP_ID,
        kind: "formula",
        params: {
          leftColumn: columnReference(opened.metadata, "revenue"),
          operator: "multiply",
          value: 2,
          newColumn: PERSISTED_PANEL_OUTPUT_COLUMN
        }
      },
      offset: 0,
      limit: 200
    });
    assert.equal(preview.kind, "stepPreview");
    if (preview.kind !== "stepPreview") return;

    recordAcceptanceProgress("seed:visible-panel:apply");
    const applied = await testing.request({
      kind: "applyDraft",
      ...GRID_COLUMN_WINDOW,
      sessionId: opened.metadata.sessionId,
      revision: preview.revision,
      offset: 0,
      limit: 200
    });
    assert.equal(applied.kind, "planUpdated");
    if (applied.kind !== "planUpdated") return;

    recordAcceptanceProgress("seed:visible-panel:view");
    const page = await testing.request({
      kind: "getPage",
      ...GRID_COLUMN_WINDOW,
      viewRequestId: "seed-visible-persisted-panel",
      sessionId: opened.metadata.sessionId,
      revision: applied.revision,
      offset: 400,
      limit: 200,
      filterModel: persistedPanelFilterModel()
    });
    assert.equal(page.kind, "page");
    if (page.kind !== "page") return;
    assert.deepEqual(
      page.metadata.steps.map((step) => step.id),
      [PERSISTED_PANEL_STEP_ID]
    );
    assert.deepEqual(page.metadata.filterModel, persistedPanelFilterModel());
    assert.equal(page.metadata.shape.columns, PACKAGED_SCREENSHOT_COLUMNS.length + 1);
    const selected = columnReference(page.metadata, PERSISTED_PANEL_SELECTED_COLUMN);
    await testing.updateViewState(opened.metadata.sessionId, {
      columnWidths: new Map([[selected.id, PERSISTED_PANEL_COLUMN_WIDTH]]),
      selectedColumnId: selected.id,
      viewport: {
        firstVisibleRow: PERSISTED_PANEL_FIRST_VISIBLE_ROW,
        scrollLeft: PERSISTED_PANEL_SCROLL_LEFT
      }
    });

    recordAcceptanceProgress("seed:visible-panel:close");
    const closed = await testing.request({
      kind: "closeSession",
      sessionId: opened.metadata.sessionId,
      revision: page.revision
    });
    assert.equal(closed.kind, "sessionClosed");
    await waitFor(
      () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
      10_000,
      "the visible persisted-panel seed session and runtime to close"
    );
    assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Seeding visible state must not modify its source.");
  }

  async function seedPersistedPlan(
    testing: TestApi,
    fixture: vscode.Uri,
    persistedPanelFixture: vscode.Uri
  ): Promise<void> {
    await seedVisiblePersistedPanel(testing, persistedPanelFixture);
    const source = csvSource(fixture);
    const filterModel: FilterModel = {
      filters: [],
      sort: [{ column: "sales", direction: "desc", nulls: "last" }]
    };
    for (const target of [
      {
        backend: "polars" as const,
        stepId: "packaged-score",
        multiplier: 2,
        score: "24.0",
        width: 250,
        scrollLeft: 35
      },
      {
        backend: "duckdb" as const,
        stepId: "packaged-duckdb-score",
        multiplier: 3,
        score: "36.0",
        width: 310,
        scrollLeft: 75
      }
    ]) {
      recordAcceptanceProgress(`seed:${target.backend}:open`);
      const opened = await testing.request({
        kind: "openSession",
        ...GRID_COLUMN_WINDOW,
        source,
        backend: target.backend,
        pageSize: 20,
        mode: "editing"
      });
      assert.equal(
        opened.kind,
        "sessionOpened",
        `Expected ${target.backend} sessionOpened, received ${JSON.stringify(opened)}`
      );
      if (opened.kind !== "sessionOpened") continue;

      recordAcceptanceProgress(`seed:${target.backend}:preview`);
      const preview = await testing.request({
        kind: "previewStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: opened.metadata.sessionId,
        revision: opened.metadata.revision,
        step: {
          id: target.stepId,
          kind: "formula",
          params: {
            leftColumn: columnReference(opened.metadata, "sales"),
            operator: "multiply",
            value: target.multiplier,
            newColumn: "score"
          }
        },
        offset: 0,
        limit: 20
      });
      assert.equal(preview.kind, "stepPreview");
      if (preview.kind !== "stepPreview") continue;

      recordAcceptanceProgress(`seed:${target.backend}:apply`);
      const applied = await testing.request({
        kind: "applyDraft",
        ...GRID_COLUMN_WINDOW,
        sessionId: opened.metadata.sessionId,
        revision: preview.revision,
        offset: 0,
        limit: 20
      });
      assert.equal(applied.kind, "planUpdated");
      if (applied.kind !== "planUpdated") continue;

      recordAcceptanceProgress(`seed:${target.backend}:page`);
      const page = await testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: `persisted-${target.backend}-plan-page`,
        sessionId: opened.metadata.sessionId,
        revision: applied.revision,
        offset: 0,
        limit: 20,
        filterModel
      });
      assert.equal(page.kind, "page");
      if (page.kind !== "page") continue;
      assert.equal(page.page.rows[0]?.values[0]?.display, "Berlin");
      assert.equal(page.page.rows[0]?.values[4]?.display, target.score);
      assert.deepEqual(
        page.metadata.steps.map((step) => step.id),
        [target.stepId]
      );
      const salesColumnId = page.metadata.schema.find((column) => column.name === "sales")?.id;
      assert.ok(salesColumnId);
      recordAcceptanceProgress(`seed:${target.backend}:view-state`);
      await testing.updateViewState(opened.metadata.sessionId, {
        columnWidths: new Map([[salesColumnId, target.width]]),
        selectedColumnId: salesColumnId,
        viewport: { firstVisibleRow: SHORT_FIXTURE_FIRST_VISIBLE_ROW, scrollLeft: target.scrollLeft }
      });

      recordAcceptanceProgress(`seed:${target.backend}:close`);
      const closed = await testing.request({
        kind: "closeSession",
        sessionId: opened.metadata.sessionId,
        revision: page.revision
      });
      assert.equal(closed.kind, "sessionClosed");
      await waitFor(
        () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
        10_000,
        `the seeded ${target.backend} session and standalone runtime to close`
      );

      recordAcceptanceProgress(`seed:${target.backend}:readback-open`);
      const readback = await testing.request({
        kind: "openSession",
        ...GRID_COLUMN_WINDOW,
        source,
        backend: target.backend,
        pageSize: 20,
        mode: "editing"
      });
      assert.equal(readback.kind, "sessionOpened");
      if (readback.kind !== "sessionOpened") continue;
      assert.deepEqual(
        readback.metadata.steps.map((step) => step.id),
        [target.stepId]
      );
      assert.equal(readback.page.rows[0]?.values[4]?.display, target.score);
      assert.deepEqual(testing.activeSession()?.viewState, {
        filterModel: { ...filterModel, logic: "and" },
        columnWidths: new Map([[salesColumnId, target.width]]),
        selectedColumnId: salesColumnId,
        viewport: { firstVisibleRow: SHORT_FIXTURE_FIRST_VISIBLE_ROW, scrollLeft: target.scrollLeft }
      });
      recordAcceptanceProgress(`seed:${target.backend}:readback-close`);
      const readbackClosed = await testing.request({
        kind: "closeSession",
        sessionId: readback.metadata.sessionId,
        revision: readback.metadata.revision
      });
      assert.equal(readbackClosed.kind, "sessionClosed");
      await waitFor(
        () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
        10_000,
        `the ${target.backend} persistence readback session to close`
      );
      recordAcceptanceProgress(`seed:${target.backend}:complete`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  interface VisiblePersistedPanelSnapshot {
    readonly appliedStepText: string;
    readonly selectedColumnWidth: number;
    readonly selectedValues: readonly string[];
    readonly selectedColumnId: string;
    readonly sort: FilterModel["sort"];
    readonly sortLabels: readonly string[];
    readonly status: string;
    readonly viewport: { firstVisibleRow: number; scrollLeft: number };
  }

  async function persistedSelectedColumnExposure(header: Locator) {
    return header.evaluate((element) => {
      type GeometryElement = {
        readonly clientLeft: number;
        readonly clientWidth: number;
        readonly scrollLeft: number;
        closest(selector: string): GeometryElement | null;
        querySelector(selector: string): GeometryElement | null;
        getBoundingClientRect(): { left: number; right: number };
      };
      const selectedHeader = element as unknown as GeometryElement;
      const scroller = selectedHeader.closest('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      if (!scroller || !rowHeader) throw new Error("The persisted grid exposure requires its scroller and row header.");
      const headerBounds = selectedHeader.getBoundingClientRect();
      const clientLeft = scroller.getBoundingClientRect().left + scroller.clientLeft;
      const clientRight = clientLeft + scroller.clientWidth;
      const dataLeft = Math.max(clientLeft, rowHeader.getBoundingClientRect().right);
      return {
        headerLeft: headerBounds.left,
        headerRight: headerBounds.right,
        clientLeft,
        clientRight,
        dataLeft,
        scrollLeft: scroller.scrollLeft,
        exposedWidth: Math.max(0, Math.min(headerBounds.right, clientRight) - Math.max(headerBounds.left, dataLeft))
      };
    });
  }

  async function assertPersistedSortPriorityInNativeView(workbench: Page): Promise<readonly string[]> {
    const sidebarWasVisible = await workbench
      .locator(".part.sidebar")
      .first()
      .isVisible()
      .catch(() => false);
    await vscode.commands.executeCommand("workbench.view.extension.openWrangler");
    const sidebar = workbench.locator(".part.sidebar:visible");
    const filtersTree = sidebar.getByRole("tree", { name: /Filters\s*\/\s*Sorts/u }).first();
    if (!(await filtersTree.isVisible().catch(() => false))) {
      const filtersHeader = sidebar.getByText("Filters / Sorts", { exact: true }).first();
      await filtersHeader.waitFor({ state: "visible", timeout: 10_000 });
      await filtersHeader.click();
    }
    await filtersTree.waitFor({ state: "visible", timeout: 10_000 });
    const revenue = filtersTree
      .getByRole("treeitem", { name: /^revenue, Priority 1 · Descending · nulls last/u })
      .first();
    const market = filtersTree
      .getByRole("treeitem", { name: /^market, Priority 2 · Descending · nulls last/u })
      .first();
    await revenue.waitFor({ state: "visible", timeout: 10_000 });
    await market.waitFor({ state: "visible", timeout: 10_000 });
    const labels = [(await revenue.getAttribute("aria-label")) ?? "", (await market.getAttribute("aria-label")) ?? ""];
    assert.match(labels[0] ?? "", /^revenue, Priority 1 · Descending · nulls last/u);
    assert.match(labels[1] ?? "", /^market, Priority 2 · Descending · nulls last/u);
    if (!sidebarWasVisible) {
      await closeVisibleWorkbenchPart(workbench, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
    }
    const activeEditorTab = workbench
      .locator(".part.editor .editor-group-container.active .tabs-container .tab.active:visible")
      .last();
    await activeEditorTab.waitFor({ state: "visible", timeout: 10_000 });
    await activeEditorTab.click();
    return labels;
  }

  async function visiblePersistedPanelSnapshot(
    testing: TestApi,
    workbench: Page,
    sessionId: string
  ): Promise<VisiblePersistedPanelSnapshot> {
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The visible persistence assertion requires the exact rendered panel.");
    await waitForSettledViewState(testing, "the visible persisted panel to settle before physical inspection");
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId);
    assert.ok(active, "The visible persistence assertion requires its exact active session.");
    assert.deepEqual(
      active.metadata.steps.map((step) => step.id),
      [PERSISTED_PANEL_STEP_ID]
    );
    assert.equal(active.metadata.shape.columns, PACKAGED_SCREENSHOT_COLUMNS.length + 1);
    assert.ok(columnReference(active.metadata, PERSISTED_PANEL_OUTPUT_COLUMN));
    assert.match(active.code ?? "", new RegExp(PERSISTED_PANEL_OUTPUT_COLUMN, "u"));
    assert.deepEqual(active.viewState.filterModel, persistedPanelFilterModel());
    const selected = columnReference(active.metadata, PERSISTED_PANEL_SELECTED_COLUMN);
    assert.equal(active.viewState.selectedColumnId, selected.id);
    assert.equal(active.viewState.columnWidths.get(selected.id), PERSISTED_PANEL_COLUMN_WIDTH);
    assert.equal(active.viewState.viewport.firstVisibleRow, PERSISTED_PANEL_FIRST_VISIBLE_ROW);
    assert.ok(active.viewState.viewport.scrollLeft > 0, "The restored horizontal viewport must remain nonzero.");

    assert.equal((await app.locator('[data-session-badge="backend"]').innerText()).trim(), "Python · Polars");
    const cleaningPlan = app.getByRole("group", { name: "Cleaning plan" });
    await cleaningPlan.waitFor({ state: "visible", timeout: 10_000 });
    const appliedStepText = (await cleaningPlan.innerText()).replace(/\s+/gu, " ").trim();
    assert.match(appliedStepText, /\b1 applied step\b/u);

    const outputPosition = active.metadata.schema.findIndex((column) => column.name === PERSISTED_PANEL_OUTPUT_COLUMN);
    assert.equal(
      outputPosition,
      PACKAGED_SCREENSHOT_COLUMNS.length,
      "The committed recovery output must remain the final schema column."
    );
    const selectedPosition = active.metadata.schema.findIndex((column) => column.id === selected.id);
    assert.notEqual(selectedPosition, -1);
    const selectedHeader = app.locator(`th[data-grid-column="${selectedPosition}"]`).first();
    await selectedHeader.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await selectedHeader.getAttribute("data-column"), PERSISTED_PANEL_SELECTED_COLUMN);
    assert.equal(await selectedHeader.getAttribute("aria-selected"), "true");
    const exposure = await persistedSelectedColumnExposure(selectedHeader);
    assert.ok(
      exposure.exposedWidth > 0,
      `The persisted selected column must intersect the visible data lane: ${JSON.stringify(exposure)}.`
    );
    const selectedColumnWidth = Math.round((await selectedHeader.boundingBox())?.width ?? 0);
    assert.ok(
      Math.abs(selectedColumnWidth - PERSISTED_PANEL_COLUMN_WIDTH) <= 1,
      `The distinctive persisted selected-column width was not rendered: ${selectedColumnWidth}.`
    );

    const visibleRows = app.getByRole("status", { name: "Loaded rows" });
    await visibleRows.waitFor({ state: "visible", timeout: 10_000 });
    await waitForLocatorText(
      visibleRows,
      (text) => text.trim() === "Rows 401 to 600 of 10,000",
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      "the persisted 401 to 600 row block to reach the rendered grid"
    );
    const status = (await visibleRows.innerText()).trim();

    const selectedCells = app.locator(`td[data-grid-column="${selectedPosition}"][data-grid-row]`);
    await selectedCells.first().waitFor({ state: "visible", timeout: 10_000 });
    const selectedValues = (await selectedCells.allInnerTexts()).slice(0, 3).map((value) => value.trim());
    assert.equal(selectedValues.length, 3, "The selected persisted column must expose visible values.");
    assert.ok(
      selectedValues.every((value) => Number.isFinite(Number(value.replaceAll(",", "")))),
      `The selected persisted numeric column must remain numeric: ${JSON.stringify(selectedValues)}.`
    );
    assert.equal(await selectedCells.first().getAttribute("aria-selected"), "true");

    const scroller = app.getByTestId("data-grid-scroller");
    const physicalViewport = await scroller.evaluate((element) => {
      const target = element as {
        scrollLeft: number;
        scrollTop: number;
        scrollWidth: number;
        scrollHeight: number;
        clientWidth: number;
        clientHeight: number;
      };
      return {
        scrollLeft: target.scrollLeft,
        scrollTop: target.scrollTop,
        scrollWidth: target.scrollWidth,
        scrollHeight: target.scrollHeight,
        clientWidth: target.clientWidth,
        clientHeight: target.clientHeight
      };
    });
    assert.ok(physicalViewport.scrollLeft > 0, "The rendered grid must retain a nonzero horizontal scroll.");
    assert.ok(physicalViewport.scrollTop > 0, "The rendered grid must retain a nonzero vertical scroll.");
    assert.ok(physicalViewport.scrollWidth > physicalViewport.clientWidth);
    assert.ok(physicalViewport.scrollHeight > physicalViewport.clientHeight);

    assert.equal(status, "Rows 401 to 600 of 10,000");
    const sortLabels = await assertPersistedSortPriorityInNativeView(workbench);
    await waitForSettledViewState(testing, "the visible persisted panel to settle after native-view inspection");

    return {
      appliedStepText,
      selectedColumnWidth,
      selectedValues,
      selectedColumnId: selected.id,
      sort: active.viewState.filterModel.sort.map((rule) => ({ ...rule })),
      sortLabels,
      status,
      viewport: { ...active.viewState.viewport }
    };
  }

  async function verifyVisiblePersistedReplayAndRecovery(testing: TestApi, fixture: vscode.Uri): Promise<void> {
    const sourceBytes = readFileSync(fixture.fsPath);
    const insights = vscode.workspace.getConfiguration("openWrangler", fixture);
    const previousInsightsOnOpen = insights.inspect<boolean>("insightsOnOpen")?.globalValue;
    await insights.update("insightsOnOpen", false, vscode.ConfigurationTarget.Global);
    let sessionId: string | undefined;
    try {
      const workbench = await connectToEditorWorkbench();
      recordAcceptanceProgress("verify:visible-replay-recovery:open");
      await vscode.commands.executeCommand("vscode.openWith", fixture, "openWrangler.viewer", vscode.ViewColumn.One);
      await waitFor(
        () => {
          const response = testing.panelOpenResponse();
          if (response?.kind === "error") {
            throw new Error(`The persisted Polars panel failed to open: ${response.code}: ${response.message}`);
          }
          const active = testing.activeSession();
          if (
            active?.metadata.source.uri === fixture.toString() &&
            active.metadata.backend === "polars" &&
            !active.metadata.steps.some((step) => step.id === PERSISTED_PANEL_STEP_ID)
          ) {
            throw new Error("The persisted Polars panel opened without its saved cleaning step.");
          }
          return (
            active?.metadata.source.uri === fixture.toString() &&
            active.metadata.backend === "polars" &&
            active.metadata.steps.some((step) => step.id === PERSISTED_PANEL_STEP_ID)
          );
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the fresh editor process to replay the visible persisted Polars plan",
        () => {
          const response = testing.panelOpenResponse();
          const active = testing.activeSession();
          return JSON.stringify({
            openResponse:
              response === undefined
                ? undefined
                : response.kind === "error"
                  ? { kind: response.kind, code: response.code }
                  : { kind: response.kind },
            active:
              active === undefined
                ? undefined
                : {
                    sourceMatches: active.metadata.source.uri === fixture.toString(),
                    backend: active.metadata.backend,
                    stepIds: active.metadata.steps.slice(0, 16).map((step) => step.id)
                  },
            sessionCount: testing.diagnostics().sessionCount,
            runtimeGeneration: testing.runtimeGeneration(),
            runtimeRunning: testing.runtimeRunning()
          });
        }
      );
      const active = testing.activeSession();
      assert.ok(active, "The fresh editor process must publish the persisted panel session.");
      sessionId = active.sessionId;
      await waitFor(
        () => testing.panelHydrated(sessionId!),
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the fresh persisted panel renderer to acknowledge its replay"
      );
      const restoredApp = await synchronizedSessionApp(
        workbench,
        testing,
        sessionId,
        "The fresh persisted panel must synchronize before physical inspection."
      );
      await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
      await workbench.bringToFront();
      const persistedTab = workbench
        .locator(".part.editor .editor-group-container.active .tabs-container .tab.active:visible")
        .filter({ hasText: path.basename(fixture.fsPath) })
        .last();
      await persistedTab.waitFor({ state: "visible", timeout: 10_000 });
      await persistedTab.click();
      const columnSearch = restoredApp.getByRole("combobox", { name: "Column", exact: true });
      await columnSearch.fill(PERSISTED_PANEL_SELECTED_COLUMN);
      await restoredApp
        .getByRole("option", { name: `${PERSISTED_PANEL_SELECTED_COLUMN}, Number column`, exact: true })
        .waitFor({ state: "visible", timeout: 10_000 });
      await columnSearch.press("Enter");
      const initialSelectedHeader = restoredApp.locator(`th[data-column="${PERSISTED_PANEL_SELECTED_COLUMN}"]`).first();
      await initialSelectedHeader.waitFor({ state: "visible", timeout: 10_000 });
      let initialExposure = await persistedSelectedColumnExposure(initialSelectedHeader);
      assert.equal(
        await pollAcceptanceCondition(
          async () => {
            initialExposure = await persistedSelectedColumnExposure(initialSelectedHeader);
            return initialExposure.exposedWidth > 0;
          },
          { timeoutMs: 10_000, intervalMs: 50 }
        ),
        true,
        `Public column navigation must expose the selected column before the recovery baseline: ${JSON.stringify(initialExposure)}.`
      );
      recordAcceptanceProgress("verify:visible-replay-recovery:initial-visible-state");
      const initial = await visiblePersistedPanelSnapshot(testing, workbench, sessionId);
      const initialTarget = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const initialApp = await exactSessionApp(initialTarget.frame, sessionId);
      assert.ok(initialApp);
      const initialHeaderProfiles = initialApp.getByRole("button", { name: "Header profiles", exact: true });
      await initialHeaderProfiles.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await initialHeaderProfiles.getAttribute("aria-pressed"),
        "false",
        "The recovery journey must defer profiles until its renderer-owned request."
      );

      const generation = testing.runtimeGeneration();
      const runtimeId = testing.diagnostics().sessions.find((session) => session.publicId === sessionId)?.runtimeId;
      assert.ok(runtimeId);
      recordAcceptanceProgress("verify:visible-replay-recovery:restart");
      testing.restartRuntime("Injected visible panel recovery test.");
      await workbench
        .locator(".notifications-toasts.visible .notification-list-item")
        .first()
        .waitFor({ state: "visible", timeout: 2_000 })
        .catch(() => undefined);
      const availableCommands = new Set(await vscode.commands.getCommands(true));
      if (availableCommands.has("notifications.clearAll")) {
        await vscode.commands.executeCommand("notifications.clearAll");
      }
      if (availableCommands.has("notifications.hideList")) {
        await vscode.commands.executeCommand("notifications.hideList");
      }
      await workbench
        .locator(".notifications-toasts.visible .notification-list-item")
        .first()
        .waitFor({ state: "hidden", timeout: 10_000 });
      recordAcceptanceProgress("verify:visible-replay-recovery:header-profiles");
      await initialHeaderProfiles.click();
      await waitFor(
        () => testing.runtimeGeneration() === generation + 1,
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the renderer-originated Header profiles request to restart the runtime exactly once"
      );
      await waitFor(
        () => {
          const recovered = testing.diagnostics().sessions.find((session) => session.publicId === sessionId);
          return Boolean(recovered && recovered.runtimeId !== runtimeId);
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the visible panel session to bind its replacement runtime"
      );

      const recoveredTarget = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const recoveredApp = await exactSessionApp(recoveredTarget.frame, sessionId);
      assert.ok(recoveredApp);
      const recoveredHeaderProfiles = recoveredApp.getByRole("button", { name: "Header profiles", exact: true });
      await recoveredHeaderProfiles.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await recoveredHeaderProfiles.getAttribute("aria-pressed"), "true");
      const recoveredSelectedHeader = recoveredApp
        .locator(`th[data-column="${PERSISTED_PANEL_SELECTED_COLUMN}"]`)
        .first();
      await recoveredSelectedHeader.waitFor({ state: "visible", timeout: 10_000 });
      const recoveredExposure = await persistedSelectedColumnExposure(recoveredSelectedHeader);
      assert.ok(
        recoveredExposure.exposedWidth > 0,
        `Header profiling requires the recovered selected column in the visible data lane: ${JSON.stringify(recoveredExposure)}.`
      );
      const recoveredSessionId = sessionId;
      await waitForLocatorText(
        recoveredSelectedHeader,
        (text) =>
          !text.includes("Profiling\u2026") &&
          ["Missing", "Distinct", "Min", "Max"].every((label) => text.includes(label)),
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "renderer-originated Header profiles to finish on the persisted selected column",
        (text) => {
          const active = testing.activeSession();
          return JSON.stringify({
            profiling: text.includes("Profiling\u2026"),
            labels: ["Missing", "Distinct", "Min", "Max"].map((label) => [label, text.includes(label)]),
            activeRevision: active?.metadata.revision,
            selectedColumnMatches:
              active?.sessionId === recoveredSessionId &&
              active.metadata.schema.some(
                (column) =>
                  column.name === PERSISTED_PANEL_SELECTED_COLUMN && column.id === active.viewState.selectedColumnId
              ),
            hydrated: testing.panelHydrated(recoveredSessionId),
            receipt: testing.panelSynchronizationReceipt(recoveredSessionId),
            scheduler: testing.sessionSchedulerState(recoveredSessionId)
          });
        }
      );
      await synchronizedSessionApp(
        workbench,
        testing,
        sessionId,
        "The recovered renderer must acknowledge its authoritative session snapshot."
      );
      recordAcceptanceProgress("verify:visible-replay-recovery:recovered-visible-state");
      const recovered = await visiblePersistedPanelSnapshot(testing, workbench, sessionId);
      assert.deepEqual(
        recovered,
        initial,
        "Runtime recovery and renderer-originated profiling must preserve the complete visible dataframe state."
      );
      assertExactBytes(
        readFileSync(fixture.fsPath),
        sourceBytes,
        "Persisted replay and recovery must preserve the source bytes."
      );
    } finally {
      if (sessionId) {
        await testing.disposePanelForSession(sessionId);
        await waitFor(
          () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
          15_000,
          "the visible persistence session and replacement runtime to close"
        );
      }
      await insights.update("insightsOnOpen", previousInsightsOnOpen, vscode.ConfigurationTarget.Global);
      assertExactBytes(
        readFileSync(fixture.fsPath),
        sourceBytes,
        "Persisted replay cleanup must preserve the source bytes."
      );
    }
  }

  async function verifyPersistedReplayAndRecovery(
    testing: TestApi,
    workspace: vscode.Uri,
    fixture: vscode.Uri
  ): Promise<void> {
    const sourceText = readFileSync(fixture.fsPath, "utf8");
    recordAcceptanceProgress("verify:replay-recovery:polars-open");
    const restored = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: csvSource(fixture),
      backend: "polars",
      pageSize: 20,
      mode: "editing"
    });
    assert.equal(restored.kind, "sessionOpened");
    if (restored.kind !== "sessionOpened") return;
    recordAcceptanceProgress("verify:replay-recovery:polars-opened");
    assert.deepEqual(
      restored.metadata.steps.map((step) => step.id),
      ["packaged-score"]
    );
    assert.equal(restored.metadata.shape.columns, 5);
    assert.equal(restored.page.rows[0]?.values[0]?.display, "Berlin");
    assert.equal(restored.page.rows[0]?.values[4]?.display, "24.0");
    assert.deepEqual(restored.metadata.filterModel.sort, [{ column: "sales", direction: "desc", nulls: "last" }]);
    const restoredSalesId = restored.metadata.schema.find((column) => column.name === "sales")?.id;
    assert.ok(restoredSalesId);
    assert.deepEqual(testing.activeSession()?.viewState, {
      filterModel: restored.metadata.filterModel,
      columnWidths: new Map([[restoredSalesId, 250]]),
      selectedColumnId: restoredSalesId,
      viewport: { firstVisibleRow: SHORT_FIXTURE_FIRST_VISIBLE_ROW, scrollLeft: 35 }
    });

    const secondFixture = vscode.Uri.joinPath(workspace, "fixtures", "sample.tsv");
    const secondSourceText = readFileSync(secondFixture.fsPath, "utf8");
    recordAcceptanceProgress("verify:replay-recovery:pandas-open");
    const second = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: tsvSource(secondFixture),
      backend: "pandas",
      pageSize: 20,
      mode: "editing"
    });
    assert.equal(second.kind, "sessionOpened");
    if (second.kind !== "sessionOpened") return;
    recordAcceptanceProgress("verify:replay-recovery:pandas-opened");
    assert.notEqual(second.metadata.sessionId, restored.metadata.sessionId);
    recordAcceptanceProgress("verify:replay-recovery:duckdb-open");
    const third = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: csvSource(fixture),
      backend: "duckdb",
      pageSize: 20,
      mode: "editing"
    });
    assert.equal(third.kind, "sessionOpened");
    if (third.kind !== "sessionOpened") return;
    recordAcceptanceProgress("verify:replay-recovery:duckdb-opened");
    assert.deepEqual(
      third.metadata.steps.map((step) => step.id),
      ["packaged-duckdb-score"]
    );
    assert.equal(third.metadata.shape.columns, 5);
    assert.equal(third.page.rows[0]?.values[0]?.display, "Berlin");
    assert.equal(third.page.rows[0]?.values[4]?.display, "36.0");
    assert.deepEqual(third.metadata.filterModel.sort, [{ column: "sales", direction: "desc", nulls: "last" }]);
    const duckdbSalesId = third.metadata.schema.find((column) => column.name === "sales")?.id;
    assert.ok(duckdbSalesId);
    assert.deepEqual(testing.activeSession()?.viewState, {
      filterModel: third.metadata.filterModel,
      columnWidths: new Map([[duckdbSalesId, 310]]),
      selectedColumnId: duckdbSalesId,
      viewport: { firstVisibleRow: SHORT_FIXTURE_FIRST_VISIBLE_ROW, scrollLeft: 75 }
    });
    assert.notEqual(third.metadata.sessionId, restored.metadata.sessionId);
    assert.notEqual(third.metadata.sessionId, second.metadata.sessionId);
    assert.equal(testing.diagnostics().sessionCount, 3);
    testing.setActiveSession(second.metadata.sessionId);
    assert.equal(testing.activeSession()?.sessionId, second.metadata.sessionId);
    testing.setActiveSession(third.metadata.sessionId);
    assert.equal(testing.activeSession()?.sessionId, third.metadata.sessionId);
    testing.setActiveSession(restored.metadata.sessionId);
    assert.equal(testing.activeSession()?.sessionId, restored.metadata.sessionId);

    const beforeRestart = testing.diagnostics();
    const generation = testing.runtimeGeneration();
    recordAcceptanceProgress("verify:replay-recovery:restart");
    testing.restartRuntime("Injected packaged-editor recovery test.");
    recordAcceptanceProgress("verify:replay-recovery:concurrent-replay");
    const [restoredPage, secondPage, thirdPage] = await Promise.all([
      testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "restart-restored-page",
        sessionId: restored.metadata.sessionId,
        revision: restored.metadata.revision,
        offset: 0,
        limit: 20,
        filterModel: restored.metadata.filterModel
      }),
      testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "restart-second-page",
        sessionId: second.metadata.sessionId,
        revision: second.metadata.revision,
        offset: 0,
        limit: 20,
        filterModel: second.metadata.filterModel
      }),
      testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "restart-duckdb-page",
        sessionId: third.metadata.sessionId,
        revision: third.metadata.revision,
        offset: 0,
        limit: 20,
        filterModel: third.metadata.filterModel
      })
    ]);
    recordAcceptanceProgress("verify:replay-recovery:replayed");
    assert.equal(restoredPage.kind, "page", `Polars recovery returned ${JSON.stringify(restoredPage)}.`);
    assert.equal(secondPage.kind, "page", `Pandas recovery returned ${JSON.stringify(secondPage)}.`);
    assert.equal(thirdPage.kind, "page", `DuckDB recovery returned ${JSON.stringify(thirdPage)}.`);
    if (restoredPage.kind !== "page" || secondPage.kind !== "page" || thirdPage.kind !== "page") return;
    assert.equal(testing.runtimeGeneration(), generation + 1, "Concurrent recovery must start exactly one runtime.");
    assert.equal(restoredPage.page.rows[0]?.values[4]?.display, "24.0");
    assert.equal(secondPage.metadata.shape.columns, 4);
    assert.equal(thirdPage.metadata.backend, "duckdb");
    assert.equal(thirdPage.metadata.shape.columns, 5);
    assert.equal(thirdPage.page.rows[0]?.values[4]?.display, "36.0");
    const afterRestart = testing.diagnostics();
    assert.equal(afterRestart.sessionCount, 3);
    for (const before of beforeRestart.sessions) {
      const after = afterRestart.sessions.find((session) => session.publicId === before.publicId);
      assert.ok(after);
      assert.notEqual(after.runtimeId, before.runtimeId, `Expected runtime replay for ${before.sourceLabel}.`);
    }

    const exportDirectory = mkdtempSync(path.join(tmpdir(), "openwrangler-export-"));
    try {
      for (const target of [
        {
          name: "polars",
          backend: restoredPage.metadata.backend,
          sessionId: restored.metadata.sessionId,
          revision: restoredPage.revision,
          columns: 5
        },
        {
          name: "pandas",
          backend: secondPage.metadata.backend,
          sessionId: second.metadata.sessionId,
          revision: secondPage.revision,
          columns: 4
        },
        {
          name: "duckdb",
          backend: thirdPage.metadata.backend,
          sessionId: third.metadata.sessionId,
          revision: thirdPage.revision,
          columns: 5
        }
      ]) {
        const csvDestination = path.join(exportDirectory, `${target.name}.csv`);
        const csvExported = await testing.request(persistedReplayExportRequest(target, csvDestination, "csv"));
        assert.equal(csvExported.kind, "dataExported");
        if (csvExported.kind === "dataExported") assert.equal(csvExported.shape.columns, target.columns);
        assert.match(readFileSync(csvDestination, "utf8"), /city,year,sales,active/);

        const parquetDestination = path.join(exportDirectory, `${target.name}.parquet`);
        const parquetExported = await testing.request(
          persistedReplayExportRequest(target, parquetDestination, "parquet")
        );
        assert.equal(parquetExported.kind, "dataExported");
        if (parquetExported.kind === "dataExported") assert.equal(parquetExported.shape.columns, target.columns);
        assert.equal(readFileSync(parquetDestination).subarray(0, 4).toString("ascii"), "PAR1");
      }
      assertExactBytes(
        readFileSync(fixture.fsPath),
        Buffer.from(sourceText, "utf8"),
        "Export must not modify the source fixture."
      );
      assertExactBytes(
        readFileSync(secondFixture.fsPath),
        Buffer.from(secondSourceText, "utf8"),
        "Pandas export must not modify the source fixture."
      );
    } finally {
      cleanupAcceptanceTemporaryDirectory(exportDirectory);
    }

    const firstClosed = await testing.request({
      kind: "closeSession",
      sessionId: restored.metadata.sessionId,
      revision: restoredPage.revision
    });
    const secondClosed = await testing.request({
      kind: "closeSession",
      sessionId: second.metadata.sessionId,
      revision: secondPage.revision
    });
    const thirdClosed = await testing.request({
      kind: "closeSession",
      sessionId: third.metadata.sessionId,
      revision: thirdPage.revision
    });
    assert.equal(firstClosed.kind, "sessionClosed");
    assert.equal(secondClosed.kind, "sessionClosed");
    assert.equal(thirdClosed.kind, "sessionClosed");
    await waitFor(
      () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
      10_000,
      "all recovered sessions and the standalone runtime to close"
    );
  }

  return {
    seedVisiblePersistedPanel,
    seedPersistedPlan,
    verifyVisiblePersistedReplayAndRecovery,
    verifyPersistedReplayAndRecovery
  };
}
