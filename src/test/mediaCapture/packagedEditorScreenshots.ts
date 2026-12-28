import * as assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { type Frame, type Locator, type Page } from "playwright-core";
import type { ColumnReference, SessionMetadata } from "../../shared/protocol";
import { pollAcceptanceCondition } from "../extensionHost/playwrightLifecycle";
import { revealCodePreviewText, waitForCodePreview } from "../extensionHost/codePreview";
import { exactSessionApp } from "../extensionHost/acknowledgedRenderer";
import { assertExactBytes } from "../extensionHost/acceptanceSourceFixture";
import { exportCleanedDataThroughWorkbench } from "../extensionHost/cleanedDataExport";
import { captureWorkbenchScreenshot } from "../extensionHost/evidenceSceneCapture";
import { packagedScreenshotFileName } from "../extensionHost/evidenceScenes";
import {
  PACKAGED_OPERATION_DIALOG_VIEWPORT,
  PACKAGED_PRODUCT_VIEWPORT,
  PACKAGED_SCREENSHOT_COLUMNS,
  PACKAGED_SCREENSHOT_ROW_COUNT,
  PACKAGED_SCREENSHOT_VIEWPORT,
  PACKAGED_WIDE_SCHEMA_COLUMN_COUNT,
  PACKAGED_WIDE_SCHEMA_ROW_COUNT,
  packagedViewportHeightWithoutPartialBottomRow,
  packagedScreenshotRow,
  packagedWideSchemaColumns,
  packagedWideSchemaFixtureCsv
} from "../extensionHost/screenshotEvidence";
import type { TestApi } from "../extensionHost/extensionHostTestApi";
import { arrangePackagedProductSidebar, ensurePackagedProductSidebarWidth } from "../extensionHost/workbenchLayout";

export interface PackagedEditorScreenshotsDependencies {
  readonly OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS: number;
  readonly SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS: number;
  readonly WORKBENCH_PLAYWRIGHT_TIMEOUT_MS: number;
  readonly closeVisibleWorkbenchPart: (
    workbench: Page,
    selector: string,
    commandCandidates: readonly string[]
  ) => Promise<void>;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly connectToEditorWorkbench: () => Promise<Page>;
  readonly ensureDeterministicDelimitedFixture: (
    workspace: vscode.Uri,
    fileName: string,
    expected: string,
    description: string
  ) => vscode.Uri;
  readonly ensurePackagedProductSceneFixture: (workspace: vscode.Uri) => vscode.Uri;
  readonly openWorkbenchContextMenu: (
    page: Page,
    target: Locator,
    requiredActionName: string | undefined,
    surface: string
  ) => Promise<{ menu: Locator; action?: Locator }>;
  readonly previewRevenueProjection: (app: Locator, testing: TestApi, newColumn: string) => Promise<void>;
  readonly previewUppercaseMarket: (app: Locator, testing: TestApi, newColumn: string) => Promise<void>;
  readonly reacquireAcknowledgedSessionApp: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    context: string
  ) => Promise<Locator>;
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly synchronizedSessionApp: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    context: string,
    timeoutMs?: number
  ) => Promise<Locator>;
  readonly waitFor: (
    predicate: () => boolean,
    timeoutMs: number,
    expectation: string,
    diagnostics?: () => string | Promise<string>
  ) => Promise<void>;
  readonly waitForAutomaticDelimitedImport: (
    page: Page,
    testing: TestApi,
    expectedSource: vscode.Uri,
    checkpointPrefix: string
  ) => Promise<void>;
  readonly waitForExactSessionWebviewButton: (
    workbench: Page,
    testing: TestApi,
    expectedSessionId: string,
    name: string,
    requireEnabled?: boolean,
    expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
  ) => Promise<Locator>;
  readonly waitForImportNaturalKeyboardFocus: (
    target: Locator,
    title: string,
    relationship: "contains" | "exact"
  ) => Promise<void>;
  readonly waitForImportQuickInput: (
    page: Page,
    testing: TestApi,
    expectedSource: vscode.Uri,
    title: string,
    existingSessionId?: string
  ) => Promise<Locator>;
  readonly waitForLocatorCount: (
    locator: Locator,
    expectedCount: number,
    timeoutMs: number,
    expectation: string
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
}

export function createPackagedEditorScreenshots(deps: PackagedEditorScreenshotsDependencies) {
  const {
    OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
    closeVisibleWorkbenchPart,
    columnReference,
    connectToEditorWorkbench,
    ensureDeterministicDelimitedFixture,
    ensurePackagedProductSceneFixture,
    openWorkbenchContextMenu,
    previewRevenueProjection,
    previewUppercaseMarket,
    reacquireAcknowledgedSessionApp,
    recordAcceptanceProgress,
    synchronizedSessionApp,
    waitFor,
    waitForAutomaticDelimitedImport,
    waitForExactSessionWebviewButton,
    waitForImportNaturalKeyboardFocus,
    waitForImportQuickInput,
    waitForLocatorCount,
    waitForLocatorText,
    waitForOpenWranglerGridTarget
  } = deps;

  function generatedCodeTab(workbench: Page, label = "Generated Code.py"): Locator {
    return workbench.locator(".editor-group-container .tab:visible").filter({ hasText: label }).first();
  }

  async function closeGeneratedCodePreview(workbench: Page): Promise<void> {
    const tab = generatedCodeTab(workbench);
    if ((await tab.count()) === 0) return;
    await vscode.commands.executeCommand("workbench.action.closeEditorsInOtherGroups");
    await tab.waitFor({ state: "hidden", timeout: 10_000 });
  }

  async function capturePackagedEditorScreenshots(testing: TestApi, outputDirectory: string): Promise<void> {
    if (process.platform !== "linux") return;
    await capturePackagedFileWorkflowScenes(testing, outputDirectory);
    await capturePackagedWideSchemaColumnSearchScene(testing, outputDirectory);
    recordAcceptanceProgress("verify:screenshots:complete");
  }

  async function capturePackagedFileWorkflowScenes(testing: TestApi, outputDirectory: string): Promise<void> {
    if (process.platform !== "linux") return;
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(workspace, "Packaged product scenes require the isolated acceptance workspace.");
    assert.equal(workspace.scheme, "file", "Packaged product scenes require one local isolated workspace.");
    const fixture = ensurePackagedProductSceneFixture(workspace);
    const sourceBytes = readFileSync(fixture.fsPath);
    const workbench = vscode.workspace.getConfiguration("workbench");
    const breadcrumbs = vscode.workspace.getConfiguration("breadcrumbs");
    const editorConfiguration = vscode.workspace.getConfiguration("editor");
    const windowConfiguration = vscode.workspace.getConfiguration("window");
    const scm = vscode.workspace.getConfiguration("scm");
    const originalTheme = workbench.get<string>("colorTheme");
    const originalStatusBarVisible = workbench.get<boolean>("statusBar.visible");
    const originalActivityBarLocation = workbench.get<string>("activityBar.location");
    const originalBreadcrumbsEnabled = breadcrumbs.get<boolean>("enabled");
    const originalMinimapEnabled = editorConfiguration.inspect<boolean>("minimap.enabled")?.globalValue;
    const originalStickyScrollEnabled = editorConfiguration.inspect<boolean>("stickyScroll.enabled")?.globalValue;
    const originalWordWrap = editorConfiguration.inspect<string>("wordWrap")?.globalValue;
    const originalZoom = windowConfiguration.get<number>("zoomLevel");
    const originalCommandCenter = windowConfiguration.get<boolean>("commandCenter");
    const originalAutoDetectColorScheme = windowConfiguration.get<boolean>("autoDetectColorScheme");
    const originalAutoDetectHighContrast = windowConfiguration.get<boolean>("autoDetectHighContrast");
    const originalScmCountBadge = scm.get<string>("countBadge");
    const editor = process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor";
    const capturePage = await connectToEditorWorkbench();
    const originalViewport = await capturePage.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    let sessionId: string | undefined;

    try {
      recordAcceptanceProgress("verify:screenshots:file-scenes:prepare");
      await capturePage.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
      assert.deepEqual(
        await capturePage.evaluate(() => {
          const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
          return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
        }),
        PACKAGED_PRODUCT_VIEWPORT,
        "Packaged file scenes require the standard 1440 by 900 product viewport."
      );
      await workbench.update(
        "colorTheme",
        contributedProductSceneTheme(editor, "vs-dark", "Default Dark Modern"),
        vscode.ConfigurationTarget.Global
      );
      await workbench.update("statusBar.visible", true, vscode.ConfigurationTarget.Global);
      await workbench.update("activityBar.location", "default", vscode.ConfigurationTarget.Global);
      await breadcrumbs.update("enabled", false, vscode.ConfigurationTarget.Global);
      await editorConfiguration.update("minimap.enabled", false, vscode.ConfigurationTarget.Global);
      await editorConfiguration.update("stickyScroll.enabled", false, vscode.ConfigurationTarget.Global);
      await editorConfiguration.update("wordWrap", "on", vscode.ConfigurationTarget.Global);
      await windowConfiguration.update("zoomLevel", 0, vscode.ConfigurationTarget.Global);
      await windowConfiguration.update("commandCenter", false, vscode.ConfigurationTarget.Global);
      await windowConfiguration.update("autoDetectColorScheme", false, vscode.ConfigurationTarget.Global);
      await windowConfiguration.update("autoDetectHighContrast", false, vscode.ConfigurationTarget.Global);
      await scm.update("countBadge", "off", vscode.ConfigurationTarget.Global);
      await waitFor(
        () => vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark,
        10_000,
        "the packaged product-scene dark theme"
      );
      await closeVisibleWorkbenchPart(capturePage, ".part.auxiliarybar", [
        "workbench.action.closeAuxiliaryBar",
        "workbench.action.toggleAuxiliaryBar"
      ]);
      await closeVisibleWorkbenchPart(capturePage, ".part.panel", [
        "workbench.action.closePanel",
        "workbench.action.togglePanel"
      ]);
      await clearPackagedProductSceneTransientUi(capturePage);

      recordAcceptanceProgress("verify:screenshots:file-scenes:open");
      await openPackagedProductFixtureThroughExplorer(capturePage, fixture, outputDirectory, editor);
      await waitForAutomaticDelimitedImport(capturePage, testing, fixture, "verify:screenshots:file-scenes:import");
      await waitFor(
        () => testing.activeSession()?.metadata.source.uri === fixture.toString(),
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the deterministic full-size fixture to open for packaged product scenes"
      );
      const opened = testing.activeSession();
      assert.ok(opened, "Packaged product scenes require one active full-size session.");
      sessionId = opened.sessionId;
      assert.equal(opened.metadata.backend, "polars");
      assert.deepEqual(opened.metadata.shape, {
        rows: PACKAGED_SCREENSHOT_ROW_COUNT,
        columns: PACKAGED_SCREENSHOT_COLUMNS.length
      });
      assert.deepEqual(opened.metadata.source.importOptions, {
        delimiter: ";",
        encoding: "utf-8",
        quoteChar: '"',
        hasHeader: true
      });
      await waitFor(
        () => testing.panelHydrated(opened.sessionId),
        OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
        "the full-size product-scene panel to hydrate"
      );
      assert.equal(
        await testing.synchronizePanel(opened.sessionId),
        true,
        "The full-size product scene must synchronize with its exact renderer."
      );

      const revenue = columnReference(opened.metadata, "revenue");
      let target = await waitForOpenWranglerGridTarget(capturePage, testing, opened.sessionId);
      let app = await exactSessionApp(target.frame, opened.sessionId);
      assert.ok(app, "The Explore scene requires the exact production Open Wrangler renderer.");
      const columnSearch = app.getByRole("combobox", { name: "Column", exact: true });
      await columnSearch.fill("revenue");
      await app.getByRole("option", { name: "revenue, Number column", exact: true }).waitFor({
        state: "visible",
        timeout: 10_000
      });
      await columnSearch.press("Enter");
      await waitFor(
        () => testing.activeSession()?.viewState.selectedColumnId === revenue.id,
        10_000,
        "the Explore scene to select revenue through the production column search"
      );
      const profilesToggle = app.getByRole("button", { name: "Inspector and filters" });
      if ((await profilesToggle.getAttribute("aria-expanded")) !== "true") await profilesToggle.click();
      let profiles = app.getByRole("complementary", { name: "Inspector and filters" });
      await profiles.waitFor({ state: "visible", timeout: 10_000 });
      await waitForLocatorText(
        profiles,
        (text) => {
          const normalized = text.toLowerCase();
          return (
            !normalized.includes("profiling selected column") &&
            ["min", "max", "mean", "median", "distribution", "counts"].every((label) => normalized.includes(label))
          );
        },
        30_000,
        "the initial complete Explore revenue profile"
      );
      await profiles.getByRole("tab", { name: "Dataset", exact: true }).click();
      await waitFor(
        () => testing.activeSession()?.metadata.stats !== undefined,
        30_000,
        "the Explore sidebar to receive exact dataset statistics"
      );
      await profiles.getByRole("tab", { name: "Column", exact: true }).click();
      await waitForLocatorText(
        profiles,
        (text) => {
          const normalized = text.toLowerCase();
          return (
            !normalized.includes("profiling selected column") &&
            ["min", "max", "mean", "median", "distribution", "counts"].every((label) => normalized.includes(label))
          );
        },
        30_000,
        "the complete Explore revenue profile"
      );
      const exploreSidebar = await arrangePackagedProductSidebar(capturePage, "explore");
      await fitPackagedProductSceneGrid(testing, capturePage, opened.sessionId, revenue.id);
      await assertPackagedExploreScene(capturePage, testing, opened.sessionId, exploreSidebar);
      await clearPackagedProductSceneTransientUi(capturePage);
      recordAcceptanceProgress("verify:screenshots:file-scenes:explore");
      mkdirSync(outputDirectory, { recursive: true });
      await captureWorkbenchScreenshot(
        capturePage,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "explore", "dark"))
      );
      await capturePackagedHighContrastExploreScene(capturePage, testing, opened.sessionId, outputDirectory, editor);
      await capturePackagedImportOptionsScene(capturePage, testing, opened.sessionId, fixture, outputDirectory, editor);
      target = await waitForOpenWranglerGridTarget(capturePage, testing, opened.sessionId);
      app = await exactSessionApp(target.frame, opened.sessionId);
      assert.ok(app, "Histogram capture requires the restored dark-theme renderer.");
      profiles = app.getByRole("complementary", { name: "Inspector and filters" });
      await capturePackagedHistogramInteractionScene(capturePage, profiles, outputDirectory, editor);
      await capturePackagedFilterResultScene(capturePage, testing, opened.sessionId, outputDirectory, editor);
      await capturePackagedOperationDialogScenes(capturePage, testing, opened.sessionId, outputDirectory, editor);

      recordAcceptanceProgress("verify:screenshots:file-scenes:workflow");
      target = await waitForOpenWranglerGridTarget(capturePage, testing, opened.sessionId);
      app = await exactSessionApp(target.frame, opened.sessionId);
      assert.ok(app, "The Workflow scene requires the exact production Open Wrangler renderer.");
      profiles = app.getByRole("complementary", { name: "Inspector and filters" });
      if (await profiles.isVisible().catch(() => false)) {
        await profiles.getByRole("button", { name: "Close panel" }).click();
        await profiles.waitFor({ state: "hidden", timeout: 10_000 });
      }
      await fitPackagedProductSceneGrid(testing, capturePage, opened.sessionId, revenue.id);
      target = await waitForOpenWranglerGridTarget(capturePage, testing, opened.sessionId);
      app = await exactSessionApp(target.frame, opened.sessionId);
      assert.ok(app, "The Workflow scene must retain its renderer before adding its first cleaning step.");
      await previewUppercaseMarket(app, testing, "market_upper");
      target = await waitForOpenWranglerGridTarget(capturePage, testing, opened.sessionId);
      app = await exactSessionApp(target.frame, opened.sessionId);
      assert.ok(app, "The Workflow scene must retain its renderer while applying its first cleaning step.");
      await app
        .getByRole("region", { name: "Draft review" })
        .getByRole("button", { name: "Apply step", exact: true })
        .click();
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.metadata.steps.length === 1 &&
            active.metadata.draftStep === undefined &&
            active.metadata.schema.some((column) => column.name === "market_upper")
          );
        },
        30_000,
        "the Workflow scene's applied uppercase step"
      );
      await addPackagedProductSceneSorts(testing, capturePage, opened.sessionId);
      target = await waitForOpenWranglerGridTarget(capturePage, testing, opened.sessionId);
      app = await exactSessionApp(target.frame, opened.sessionId);
      assert.ok(app, "The Workflow scene must retain its renderer after adding ordered sorts.");
      await previewRevenueProjection(app, testing, "projected_revenue");
      let workflowSidebar = await arrangePackagedProductSidebar(capturePage, "workflow");
      await assertPackagedWorkflowSidebar(workflowSidebar);
      await closeVisibleWorkbenchPart(capturePage, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
      const codePreview = await waitForCodePreview(capturePage, "projected_revenue");
      await fitPackagedPairedCodegenGrid(testing, capturePage, opened.sessionId, [
        "market",
        "market_upper",
        "revenue",
        "projected_revenue"
      ]);
      await assertPackagedWorkflowScene(capturePage, testing, opened.sessionId, codePreview);
      await clearPackagedProductSceneTransientUi(capturePage);
      await captureWorkbenchScreenshot(
        capturePage,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "workflow", "dark"))
      );
      await vscode.commands.executeCommand("vscode.setEditorLayout", {
        orientation: 0,
        groups: [{ size: 0.5 }, { size: 0.5 }]
      });
      await testing.updateViewState(opened.sessionId, {
        ...testing.activeSession()!.viewState,
        columnOrder: undefined,
        selectedColumnId: revenue.id,
        viewport: { ...testing.activeSession()!.viewState.viewport, scrollLeft: 0 }
      });
      await testing.synchronizePanel(opened.sessionId);
      workflowSidebar = await arrangePackagedProductSidebar(capturePage, "workflow");
      await capturePackagedSortPriorityScene(capturePage, workflowSidebar, outputDirectory, editor);
      await capturePackagedSidebarOverviewScene(capturePage, testing, opened.sessionId, outputDirectory, editor);
      await capturePackagedExportOutcomeScenes(
        capturePage,
        testing,
        opened.sessionId,
        workspace,
        fixture,
        sourceBytes,
        outputDirectory,
        editor
      );
      assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Product-scene capture must not modify its source.");
    } finally {
      try {
        if (sessionId && testing.diagnostics().sessionCount > 0) {
          await vscode.commands.executeCommand("workbench.action.closeAllEditors");
          await waitFor(
            () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
            15_000,
            "the packaged product-scene session and runtime to close"
          );
        }
        assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Product-scene cleanup must preserve its source.");
      } finally {
        await workbench.update("colorTheme", originalTheme, vscode.ConfigurationTarget.Global);
        await workbench.update("statusBar.visible", originalStatusBarVisible, vscode.ConfigurationTarget.Global);
        await workbench.update("activityBar.location", originalActivityBarLocation, vscode.ConfigurationTarget.Global);
        await breadcrumbs.update("enabled", originalBreadcrumbsEnabled, vscode.ConfigurationTarget.Global);
        await editorConfiguration.update("minimap.enabled", originalMinimapEnabled, vscode.ConfigurationTarget.Global);
        await editorConfiguration.update(
          "stickyScroll.enabled",
          originalStickyScrollEnabled,
          vscode.ConfigurationTarget.Global
        );
        await editorConfiguration.update("wordWrap", originalWordWrap, vscode.ConfigurationTarget.Global);
        await windowConfiguration.update("zoomLevel", originalZoom, vscode.ConfigurationTarget.Global);
        await windowConfiguration.update("commandCenter", originalCommandCenter, vscode.ConfigurationTarget.Global);
        await windowConfiguration.update(
          "autoDetectColorScheme",
          originalAutoDetectColorScheme,
          vscode.ConfigurationTarget.Global
        );
        await windowConfiguration.update(
          "autoDetectHighContrast",
          originalAutoDetectHighContrast,
          vscode.ConfigurationTarget.Global
        );
        await scm.update("countBadge", originalScmCountBadge, vscode.ConfigurationTarget.Global);
        await capturePage.setViewportSize(originalViewport);
      }
    }
  }

  async function openPackagedProductFixtureThroughExplorer(
    workbench: Page,
    fixture: vscode.Uri,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:explorer-action:source");
    await vscode.commands.executeCommand("vscode.open", fixture, {
      preview: false,
      viewColumn: vscode.ViewColumn.One
    });
    await waitFor(
      () => {
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        return input instanceof vscode.TabInputText && input.uri.toString() === fixture.toString();
      },
      10_000,
      "the realistic product fixture text editor before its Explorer action"
    );
    const commands = new Set(await vscode.commands.getCommands(true));
    assert.ok(
      commands.has("workbench.files.action.showActiveFileInExplorer"),
      "The packaged product scene requires the native active-file Explorer reveal command."
    );
    await vscode.commands.executeCommand("workbench.files.action.showActiveFileInExplorer");
    await workbench.bringToFront();
    const sidebar = workbench.locator(".part.sidebar:visible").first();
    await sidebar.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    await ensurePackagedProductSidebarWidth(workbench, sidebar);
    const explorer = sidebar.locator(".explorer-folders-view:visible").first();
    await explorer.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    const rows = explorer
      .locator('.monaco-list-row[role="treeitem"]:visible')
      .filter({ hasText: path.basename(fixture.fsPath) });
    await waitForLocatorCount(
      rows,
      1,
      WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
      "one exact realistic product fixture row in Explorer"
    );
    const row = rows.first();
    assert.equal((await row.innerText()).replace(/\s+/gu, " ").trim(), path.basename(fixture.fsPath));
    const rowGeometry = await row.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        clipped: element.scrollWidth > element.clientWidth + 1,
        left: bounds.left,
        right: bounds.right,
        viewportWidth: element.ownerDocument.defaultView?.innerWidth ?? 0
      };
    });
    assert.equal(rowGeometry.clipped, false, "The Explorer entry-point scene must show the complete source name.");
    assert.ok(rowGeometry.left >= -1 && rowGeometry.right <= rowGeometry.viewportWidth + 1);

    recordAcceptanceProgress("verify:screenshots:file-scenes:explorer-action:menu");
    const { menu, action } = await openWorkbenchContextMenu(
      workbench,
      row,
      "Open in Open Wrangler",
      "realistic Explorer row"
    );
    assert.ok(action, "The realistic Explorer row must expose Open in Open Wrangler.");
    assert.equal(
      await menu.getByRole("menuitem", { name: "Open in Open Wrangler", exact: true }).count(),
      1,
      "The Explorer entry-point scene must expose one canonical Open Wrangler action."
    );
    assert.equal((await action.innerText()).trim(), "Open in Open Wrangler");
    const menuGeometry = await menu.evaluate((element) => {
      type ExplorerMenuElement = {
        readonly clientWidth: number;
        readonly scrollWidth: number;
        readonly textContent: string | null;
        getBoundingClientRect(): { bottom: number; left: number; right: number; top: number };
        querySelectorAll(selector: string): ArrayLike<ExplorerMenuElement>;
      };
      const root = element as unknown as ExplorerMenuElement;
      const bounds = element.getBoundingClientRect();
      const viewport = element.ownerDocument.defaultView;
      const items = Array.from(root.querySelectorAll('[role="menuitem"]'));
      return {
        clippedItems: items
          .filter((item) => item.scrollWidth > item.clientWidth + 1)
          .map((item) => item.textContent?.replace(/\s+/gu, " ").trim() ?? ""),
        insideViewport:
          bounds.left >= -1 &&
          bounds.top >= -1 &&
          bounds.right <= (viewport?.innerWidth ?? 0) + 1 &&
          bounds.bottom <= (viewport?.innerHeight ?? 0) + 1
      };
    });
    assert.deepEqual(menuGeometry.clippedItems, []);
    assert.equal(menuGeometry.insideViewport, true, "The Explorer context menu must remain inside the workbench.");
    mkdirSync(outputDirectory, { recursive: true });
    await captureWorkbenchScreenshot(
      workbench,
      path.resolve(outputDirectory, packagedScreenshotFileName(editor, "file-explorer-action", "dark"))
    );

    recordAcceptanceProgress("verify:screenshots:file-scenes:explorer-action:open");
    if (await menu.isVisible().catch(() => false)) {
      await workbench.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    }
    const { menu: liveMenu, action: liveAction } = await openWorkbenchContextMenu(
      workbench,
      rows.first(),
      "Open in Open Wrangler",
      "realistic Explorer row after public media capture"
    );
    assert.ok(liveAction, "The live Explorer row must still expose Open in Open Wrangler after capture.");
    await liveAction.click();
    await liveMenu.waitFor({ state: "hidden", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
  }

  async function capturePackagedHighContrastExploreScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:high-contrast-explore");
    const configuration = vscode.workspace.getConfiguration("workbench");
    const windowConfiguration = vscode.workspace.getConfiguration("window");
    const originalZoom = windowConfiguration.get<number>("zoomLevel");
    const darkTheme = contributedProductSceneTheme(editor, "vs-dark", "Default Dark Modern");
    const highContrastTheme = contributedProductSceneTheme(editor, "hc-black", "Default High Contrast");
    try {
      await configuration.update("colorTheme", highContrastTheme, vscode.ConfigurationTarget.Global);
      await waitFor(
        () => vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast,
        10_000,
        "the realistic high-contrast product theme"
      );
      const sidebar = await arrangePackagedProductSidebar(workbench, "explore");
      await assertPackagedExploreScene(workbench, testing, sessionId, sidebar);
      const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "High-contrast capture requires the exact production renderer.");
      const contrast = await app.evaluate((root) => {
        const styles = root.ownerDocument.defaultView?.getComputedStyle(root.ownerDocument.documentElement);
        return {
          foreground: styles?.getPropertyValue("--vscode-foreground").trim() ?? "",
          background: styles?.getPropertyValue("--vscode-editor-background").trim() ?? "",
          contrastBorder: styles?.getPropertyValue("--vscode-contrastBorder").trim() ?? ""
        };
      });
      assert.ok(contrast.foreground && contrast.background && contrast.contrastBorder);
      assert.notEqual(contrast.foreground, contrast.background);
      await alignPackagedSceneRowBoundary(workbench, app);
      const rowBoundary = await measurePackagedSceneRowBoundary(app);
      assert.equal(rowBoundary.partialTopRows, 0);
      assert.deepEqual(
        rowBoundary.partialBottomRows,
        [],
        "The realistic high-contrast scene must show only complete data rows."
      );
      await clearPackagedProductSceneTransientUi(workbench);
      mkdirSync(outputDirectory, { recursive: true });
      await captureWorkbenchScreenshot(
        workbench,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "high-contrast-explore", "high-contrast"))
      );
      recordAcceptanceProgress("verify:screenshots:file-scenes:high-contrast-zoom-200");
      await workbench.setViewportSize(PACKAGED_SCREENSHOT_VIEWPORT);
      await closeVisibleWorkbenchPart(workbench, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
      await windowConfiguration.update("zoomLevel", 4, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
      await new Promise((resolve) => setTimeout(resolve, 800));
      await assertResponsivePackagedControls(workbench, testing, sessionId);
    } finally {
      await windowConfiguration.update("zoomLevel", originalZoom, vscode.ConfigurationTarget.Global);
      await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
      await configuration.update("colorTheme", darkTheme, vscode.ConfigurationTarget.Global);
      await waitFor(
        () => vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark,
        10_000,
        "the dark product theme to return after high-contrast capture"
      );
      await arrangePackagedProductSidebar(workbench, "explore");
    }
  }

  async function assertResponsivePackagedControls(workbench: Page, testing: TestApi, sessionId: string): Promise<void> {
    assert.equal(
      testing.activeSession()?.sessionId,
      sessionId,
      "Responsive screenshot geometry requires the exact packaged dataframe session."
    );
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Responsive screenshot geometry requires the exact live Open Wrangler renderer.");
    const measurement = await app.evaluate((root) => {
      const appBounds = root.getBoundingClientRect();
      const toolbar = root.querySelector(".toolbar");
      const toolbarActions = root.querySelector(".toolbarActions");
      const gridStatusBar = root.querySelector(".gridStatusBar");
      if (!toolbar || !toolbarActions || !gridStatusBar) {
        throw new Error("Responsive screenshot controls are incomplete.");
      }
      const clippedChildren = (containerSelector: string, selector: string): string[] => {
        const container = root.querySelector(containerSelector);
        if (!container) return [`Missing ${containerSelector}`];
        const containerBounds = container.getBoundingClientRect();
        return [...container.querySelectorAll(selector)]
          .filter((element) => {
            const style = element.ownerDocument.defaultView?.getComputedStyle(element);
            if (!style || style.display === "none" || style.visibility === "hidden") return false;
            const bounds = element.getBoundingClientRect();
            return (
              bounds.left < Math.max(appBounds.left, containerBounds.left) - 1 ||
              bounds.right > Math.min(appBounds.right, containerBounds.right) + 1 ||
              bounds.top < containerBounds.top - 1 ||
              bounds.bottom > containerBounds.bottom + 1
            );
          })
          .map(
            (element) =>
              element.getAttribute("aria-label") ?? element.textContent?.replace(/\s+/gu, " ").trim() ?? element.tagName
          );
      };
      return {
        appOverflow: root.scrollWidth - root.clientWidth,
        toolbarOverflow: toolbar.scrollWidth - toolbar.clientWidth,
        gridStatusBarOverflow: gridStatusBar.scrollWidth - gridStatusBar.clientWidth,
        clippedToolbarControls: clippedChildren(".toolbar", ":scope > .toolbarActions > *"),
        clippedGridStatusBar: clippedChildren(".gridStatusBar", ":scope > *")
      };
    });
    assert.ok(
      measurement.appOverflow <= 1 && measurement.toolbarOverflow <= 1 && measurement.gridStatusBarOverflow <= 1,
      `The 200% zoom layout must not overflow horizontally: ${JSON.stringify(measurement)}`
    );
    assert.deepEqual(
      measurement.clippedToolbarControls,
      [],
      "Every toolbar action must remain completely visible at 200% zoom."
    );
    assert.deepEqual(
      measurement.clippedGridStatusBar,
      [],
      "Every grid status control and the visible-row range must remain completely visible at 200% zoom."
    );
  }

  async function capturePackagedHistogramInteractionScene(
    workbench: Page,
    profiles: Locator,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:histogram-hover");
    const counts = profiles.getByRole("button", { name: "Counts", exact: true });
    const percent = profiles.getByRole("button", { name: "%", exact: true });
    await counts.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    await percent.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    assert.equal(await counts.getAttribute("aria-pressed"), "true");
    assert.equal(await percent.getAttribute("aria-pressed"), "false");
    const histogramControl = profiles.locator(".numericHistogramHitTarget");
    const histogramStatus = profiles.locator(".summaryDistributionChart .miniChartCaption");
    assert.equal(await histogramControl.count(), 1, "The product histogram must expose one full-chart control.");
    const restingStatus = (await histogramStatus.innerText()).trim();
    await histogramControl.focus();
    await histogramControl.press("Home");
    for (let index = 0; index < 17; index += 1) await histogramControl.press("ArrowRight");
    const label = await histogramControl.getAttribute("aria-label");
    assert.equal(
      label,
      "20,173.8295 to 21,356.683: 398 rows (0.4%); lower bound included, upper bound excluded",
      "The focused histogram bin must expose its interval, row count, and percentage."
    );
    assert.equal((await histogramStatus.innerText()).trim(), "20,173.8295 to 21,356.683: 398 rows");
    assert.ok(label?.startsWith(`${(await histogramStatus.innerText()).trim()} (`));
    assert.equal(await histogramStatus.getAttribute("title"), label);
    assert.equal(await profiles.getByRole("tooltip").count(), 0);
    mkdirSync(outputDirectory, { recursive: true });
    await captureWorkbenchScreenshot(workbench, path.resolve(outputDirectory, `${editor}-histogram-hover-dark.png`));

    await percent.click();
    assert.equal(await counts.getAttribute("aria-pressed"), "false");
    assert.equal(await percent.getAttribute("aria-pressed"), "true");
    await histogramControl.focus();
    await histogramControl.press("Home");
    for (let index = 0; index < 17; index += 1) await histogramControl.press("ArrowRight");
    const percentLabel = await histogramControl.getAttribute("aria-label");
    assert.equal(
      percentLabel,
      "20,173.8295 to 21,356.683: 0.4% (398 rows); lower bound included, upper bound excluded",
      "The percentage-mode histogram must lead with the selected value mode while retaining its exact row count."
    );
    assert.equal((await histogramStatus.innerText()).trim(), "20,173.8295 to 21,356.683: 0.4%");
    assert.ok(percentLabel?.startsWith(`${(await histogramStatus.innerText()).trim()} (`));
    assert.equal(await histogramStatus.getAttribute("title"), percentLabel);
    await captureWorkbenchScreenshot(
      workbench,
      path.resolve(outputDirectory, `${editor}-histogram-hover-percent-dark.png`)
    );
    await histogramControl.evaluate((element) => {
      (element as unknown as { blur(): void }).blur();
    });
    assert.equal((await histogramStatus.innerText()).trim(), restingStatus);
    await counts.click();
    assert.equal(await counts.getAttribute("aria-pressed"), "true");
  }

  async function capturePackagedFilterResultScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:filter-result");
    const originalViewport = await workbench.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    assert.deepEqual(
      originalViewport,
      PACKAGED_PRODUCT_VIEWPORT,
      "The filter-result scene must begin at the standard packaged product viewport."
    );
    const filterValue = "Benelux";
    const expectedRows = Array.from({ length: PACKAGED_SCREENSHOT_ROW_COUNT }, (_, index) => index).filter(
      (index) => packagedScreenshotRow(index)[1] === filterValue
    ).length;
    assert.ok(expectedRows > 0 && expectedRows < PACKAGED_SCREENSHOT_ROW_COUNT);
    const marketColumnId = testing.activeSession()?.metadata.schema.find((column) => column.name === "market")?.id;
    assert.ok(marketColumnId, "The filter-result scene requires the market column identity.");
    let captureError: unknown;

    try {
      let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      let app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "The filter-result scene requires the exact production renderer.");
      let drawer = app.getByRole("complementary", { name: "Inspector and filters" });
      if (await drawer.isVisible().catch(() => false)) {
        await drawer.getByRole("button", { name: "Close panel", exact: true }).click();
        await drawer.waitFor({ state: "hidden", timeout: 10_000 });
      }
      const profileCategory = app.getByRole("button", {
        name: `Filter market to ${filterValue}; ${filterValue}: ${expectedRows.toLocaleString()} (${new Intl.NumberFormat(
          undefined,
          { style: "percent", maximumFractionDigits: 1 }
        ).format(expectedRows / PACKAGED_SCREENSHOT_ROW_COUNT)})`,
        exact: true
      });
      await profileCategory.waitFor({ state: "visible", timeout: 30_000 });
      await profileCategory.click();
      await drawer.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await drawer.getByRole("tab", { name: "Column", exact: true }).getAttribute("aria-selected"),
        "true"
      );
      await drawer.getByRole("heading", { name: "market", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await drawer.getByText(`Filter: ${filterValue}`, { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await drawer.getByRole("button", { name: "Clear filter for market", exact: true }).waitFor({
        state: "visible",
        timeout: 10_000
      });
      await waitFor(
        () => {
          const active = testing.activeSession();
          const filter = active?.viewState.filterModel.filters[0];
          return (
            active?.sessionId === sessionId &&
            active.viewState.selectedColumnId === marketColumnId &&
            active.metadata.filteredShape.rows === expectedRows &&
            active.viewState.filterModel.filters.length === 1 &&
            active.viewState.filterModel.sort.length === 0 &&
            filter?.column === "market" &&
            filter.predicates.length === 0 &&
            filter.valueFilter?.kind === "values" &&
            isDeepStrictEqual(filter.valueFilter.selectedValues, [
              {
                kind: "typedSelection",
                version: 1,
                columnType: "string",
                cell: { kind: "string", raw: filterValue, display: filterValue, isNull: false, isNaN: false }
              }
            ]) &&
            filter.valueFilter.includeNulls === false &&
            filter.valueFilter.includeNaN === false
          );
        },
        30_000,
        "the Benelux header-profile filter to publish its exact file-session result"
      );
      assert.equal(await testing.synchronizePanel(sessionId), true);
      await testing.updateViewState(sessionId, {
        ...testing.activeSession()!.viewState,
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      });
      assert.equal(await testing.synchronizePanel(sessionId), true);

      const sidebar = await arrangePackagedProductSidebar(workbench, "filter-result");
      const filtersTree = sidebar.getByRole("tree", { name: /Filters\s*\/\s*Sorts/u }).first();
      const nativeFilter = filtersTree.getByRole("treeitem", { name: /^market, 1 selected value/u }).first();
      await nativeFilter.waitFor({ state: "visible", timeout: 10_000 });
      await fitPackagedProductSceneGrid(testing, workbench, sessionId, marketColumnId);

      target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "The filter-result scene must retain its renderer after arranging the native sidebar.");
      drawer = app.getByRole("complementary", { name: "Inspector and filters" });
      assert.equal(
        await drawer.getByRole("tab", { name: "Column", exact: true }).getAttribute("aria-selected"),
        "true"
      );
      await drawer.getByRole("heading", { name: "market", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      await drawer.getByText(`Filter: ${filterValue}`, { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      const clearMarket = drawer.getByRole("button", { name: "Clear filter for market", exact: true });
      await clearMarket.waitFor({ state: "visible", timeout: 10_000 });
      await drawer.getByRole("button", { name: "Counts", exact: true }).waitFor({ state: "visible", timeout: 30_000 });
      const visibleRows = app.getByRole("status", { name: "Loaded rows" });
      await visibleRows.waitFor({ state: "visible", timeout: 10_000 });
      assert.match(
        (await visibleRows.innerText()).trim(),
        new RegExp(`^Rows 1 to \\d+ of ${expectedRows.toLocaleString()}$`, "u")
      );
      await app
        .locator('td[data-grid-row="0"][data-grid-column="1"]')
        .filter({ hasText: filterValue })
        .waitFor({ state: "visible", timeout: 10_000 });
      await clearPackagedProductSceneTransientUi(workbench);
      await alignPackagedSceneRowBoundary(workbench, app);
      await assertPackagedFilterResultGeometry(app, sidebar);
      mkdirSync(outputDirectory, { recursive: true });
      await captureWorkbenchScreenshot(
        workbench,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "filter-result", "dark"))
      );
      await clearMarket.click();
      await waitFor(
        () => {
          const current = testing.activeSession();
          return (
            current?.sessionId === sessionId &&
            current.viewState.filterModel.filters.length === 0 &&
            current.viewState.filterModel.sort.length === 0 &&
            current.metadata.filteredShape.rows === PACKAGED_SCREENSHOT_ROW_COUNT
          );
        },
        30_000,
        "the Column-profile Clear action to restore the complete file session"
      );
      assert.equal(await testing.synchronizePanel(sessionId), true);
    } catch (error) {
      captureError = error;
    }

    let cleanupError: unknown;
    try {
      const active = testing.activeSession();
      if (active?.sessionId === sessionId && active.viewState.filterModel.filters.length > 0) {
        const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
        const app = await exactSessionApp(target.frame, sessionId);
        assert.ok(app, "Filter-result cleanup requires the exact production renderer.");
        const drawer = app.getByRole("complementary", { name: "Inspector and filters" });
        if (!(await drawer.isVisible().catch(() => false))) {
          await app.getByRole("button", { name: "Inspector and filters" }).click();
          await drawer.waitFor({ state: "visible", timeout: 10_000 });
        }
        await drawer.getByRole("tab", { name: "Filters / Sorts", exact: true }).click();
        await drawer.getByRole("button", { name: "Clear all", exact: true }).click();
        await waitFor(
          () => {
            const current = testing.activeSession();
            return (
              current?.sessionId === sessionId &&
              current.viewState.filterModel.filters.length === 0 &&
              current.viewState.filterModel.sort.length === 0 &&
              current.metadata.filteredShape.rows === PACKAGED_SCREENSHOT_ROW_COUNT
            );
          },
          30_000,
          "filter-result emergency cleanup to restore the complete file session"
        );
        assert.equal(await testing.synchronizePanel(sessionId), true);
      }
    } catch (error) {
      cleanupError = error;
    }

    let viewportError: unknown;
    try {
      await workbench.setViewportSize(originalViewport);
      assert.deepEqual(
        await workbench.evaluate(() => {
          const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
          return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
        }),
        PACKAGED_PRODUCT_VIEWPORT,
        "The filter-result scene must restore the standard packaged product viewport."
      );
    } catch (error) {
      viewportError = error;
    }

    const errors = [captureError, cleanupError, viewportError].filter((error) => error !== undefined);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "The filter-result capture or its cleanup failed.");
  }

  async function alignPackagedSceneRowBoundary(
    workbench: Page,
    app: Locator
  ): Promise<{ width: number; height: number }> {
    const maximumAttempts = 4;
    let lastMeasurement: Awaited<ReturnType<typeof measurePackagedSceneRowBoundary>> | undefined;
    for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
      const viewport = await workbench.evaluate(() => {
        const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
        return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
      });
      const measurement = await measurePackagedSceneRowBoundary(app);
      lastMeasurement = measurement;
      assert.equal(
        measurement.partialTopRows,
        0,
        "A packaged product screenshot may align only a bottom partial row, never hide a clipped top row."
      );
      if (measurement.partialBottomRows.length === 0) return viewport;
      assert.equal(
        measurement.partialBottomRows.length,
        1,
        "A packaged product screenshot must expose at most one measurable bottom partial row."
      );
      const partial = measurement.partialBottomRows[0]!;
      const alignedHeight = packagedViewportHeightWithoutPartialBottomRow(
        viewport.height,
        partial.visibleHeight,
        partial.rowHeight
      );
      await workbench.setViewportSize({ width: viewport.width, height: alignedHeight });
      await app.evaluate(() => {
        const frameWindow = globalThis as unknown as {
          requestAnimationFrame(callback: () => void): number;
        };
        return new Promise<void>((resolve) => {
          frameWindow.requestAnimationFrame(() => frameWindow.requestAnimationFrame(() => resolve()));
        });
      });
    }
    throw new Error(
      `The packaged product screenshot could not align its bottom row after ${maximumAttempts} measured viewport adjustments: ${JSON.stringify(lastMeasurement)}`
    );
  }

  async function measurePackagedSceneRowBoundary(app: Locator): Promise<{
    partialTopRows: number;
    partialBottomRows: Array<{ rowHeight: number; visibleHeight: number }>;
  }> {
    return app.evaluate((root) => {
      type RowBoundaryRect = { bottom: number; top: number };
      type RowBoundaryElement = {
        readonly clientHeight: number;
        readonly clientTop: number;
        getBoundingClientRect(): RowBoundaryRect & { height: number };
        querySelector(selector: string): RowBoundaryElement | null;
        querySelectorAll(selector: string): ArrayLike<RowBoundaryElement>;
      };
      const appRoot = root as unknown as RowBoundaryElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      if (!scroller) throw new Error("The packaged product row-boundary scroller is unavailable.");
      const headers = Array.from(scroller.querySelectorAll("thead th"));
      if (headers.length === 0) throw new Error("The packaged product row-boundary headers are unavailable.");
      const bodyTop = Math.max(...headers.map((header) => header.getBoundingClientRect().bottom));
      const scrollerBounds = scroller.getBoundingClientRect();
      // The outer rect includes the horizontal scrollbar; clientHeight does not.
      // Rows hidden beneath that scrollbar must therefore count as partial.
      const scrollerBottom = Math.min(
        scrollerBounds.bottom,
        scrollerBounds.top + scroller.clientTop + scroller.clientHeight
      );
      // VS Code can place the grid content box on fractional CSS-pixel
      // boundaries, especially with high-contrast borders. A subpixel edge
      // cannot expose independently readable row content in the rasterized
      // screenshot; keep rejecting every visibly partial row beyond one CSS
      // pixel without oscillating between adjacent integer viewport heights.
      const boundaryTolerance = 1;
      const visibleRows = Array.from(scroller.querySelectorAll("tbody tr")).filter((row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > bodyTop && bounds.top < scrollerBottom;
      });
      return {
        partialTopRows: visibleRows.filter((row) => row.getBoundingClientRect().top < bodyTop - boundaryTolerance)
          .length,
        partialBottomRows: visibleRows
          .filter((row) => row.getBoundingClientRect().bottom > scrollerBottom + boundaryTolerance)
          .map((row) => {
            const bounds = row.getBoundingClientRect();
            return {
              rowHeight: bounds.height,
              visibleHeight: scrollerBottom - Math.max(bodyTop, bounds.top)
            };
          })
      };
    });
  }

  async function assertPackagedFilterResultGeometry(app: Locator, sidebar: Locator): Promise<void> {
    await assertPackagedProductSidebarGeometry(sidebar);
    const geometry = await app.evaluate((root) => {
      type SceneRect = { bottom: number; left: number; right: number; top: number };
      type SceneElement = {
        readonly clientHeight: number;
        readonly clientTop: number;
        readonly clientLeft: number;
        readonly clientWidth: number;
        readonly scrollWidth: number;
        readonly textContent: string | null;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): SceneRect & { height: number; width: number };
        querySelector(selector: string): SceneElement | null;
        querySelectorAll(selector: string): ArrayLike<SceneElement>;
      };
      const appRoot = root as unknown as SceneElement;
      const layout = appRoot.querySelector(".layout");
      const drawer = appRoot.querySelector('#openwrangler-insights-panel[aria-label="Inspector and filters"]');
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      if (!layout || !drawer || !scroller || !rowHeader) {
        throw new Error("The filter-result layout is incomplete.");
      }
      const scrollerBounds = scroller.getBoundingClientRect();
      // Match the alignment probe's actual content box rather than accepting a
      // row that merely extends into the horizontal scrollbar track.
      const scrollerContentBottom = Math.min(
        scrollerBounds.bottom,
        scrollerBounds.top + scroller.clientTop + scroller.clientHeight
      );
      const drawerBounds = drawer.getBoundingClientRect();
      const dataLeft = rowHeader.getBoundingClientRect().right;
      const visibleRight = Math.min(
        scrollerBounds.left + scroller.clientLeft + scroller.clientWidth,
        drawerBounds.left
      );
      const visibleHeaders = Array.from(appRoot.querySelectorAll("th[data-column]")).filter((header) => {
        const bounds = header.getBoundingClientRect();
        return bounds.right > dataLeft + 1 && bounds.left < visibleRight - 1;
      });
      const bodyTop = Math.max(
        ...Array.from(scroller.querySelectorAll("thead th")).map((header) => header.getBoundingClientRect().bottom)
      );
      const boundaryTolerance = 1;
      const visibleRows = Array.from(scroller.querySelectorAll("tbody tr")).filter((row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > bodyTop && bounds.top < scrollerContentBottom;
      });
      const visibleCells = Array.from(scroller.querySelectorAll("tbody td")).filter((cell) => {
        const bounds = cell.getBoundingClientRect();
        return (
          bounds.right > dataLeft + 1 &&
          bounds.left < visibleRight - 1 &&
          bounds.bottom > bodyTop &&
          bounds.top < scrollerContentBottom
        );
      });
      const controls = Array.from(
        drawer.querySelectorAll(".panelHeader button, .profileFilterStatus button, .distributionValueControls button")
      ).filter((control) => control.getBoundingClientRect().height > 0);
      return {
        layoutOverflow: layout.scrollWidth - layout.clientWidth,
        drawerOverflow: drawer.scrollWidth - drawer.clientWidth,
        drawerText: drawer.textContent?.replace(/\s+/gu, " ").trim() ?? "",
        partialHeaders: visibleHeaders
          .filter((header) => {
            const bounds = header.getBoundingClientRect();
            return bounds.left < dataLeft - 1 || bounds.right > visibleRight + 1;
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        clippedTitles: visibleHeaders
          .filter((header) => {
            const title = header.querySelector(".columnTitle");
            return Boolean(title && title.scrollWidth > title.clientWidth + 1);
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        partialRows: visibleRows.filter((row) => {
          const bounds = row.getBoundingClientRect();
          return bounds.top < bodyTop - boundaryTolerance || bounds.bottom > scrollerContentBottom + boundaryTolerance;
        }).length,
        clippedCells: visibleCells
          .filter((cell) => cell.scrollWidth > cell.clientWidth + 1)
          .map((cell) => cell.textContent?.replace(/\s+/gu, " ").trim() ?? ""),
        clippedControls: controls
          .filter((control) => {
            const bounds = control.getBoundingClientRect();
            return (
              control.scrollWidth > control.clientWidth + 1 ||
              bounds.left < drawerBounds.left - 1 ||
              bounds.right > drawerBounds.right + 1
            );
          })
          .map((control) => control.textContent?.replace(/\s+/gu, " ").trim() ?? "")
      };
    });
    assert.ok(geometry.layoutOverflow <= 1, "The filter-result workspace must not overflow horizontally.");
    assert.ok(geometry.drawerOverflow <= 1, "The filter-result editor must not overflow horizontally.");
    for (const label of ["Selected column", "market", "Filter: Benelux", "Counts", "%", "Top values"]) {
      assert.ok(geometry.drawerText.includes(label), `The filter-result editor must visibly include ${label}.`);
    }
    assert.deepEqual(geometry.partialHeaders, [], "The filter-result grid must show only complete columns.");
    assert.deepEqual(geometry.clippedTitles, [], "The filter-result grid must not clip visible column names.");
    assert.equal(geometry.partialRows, 0, "The filter-result grid must show only complete visible rows.");
    assert.deepEqual(geometry.clippedCells, [], "The filter-result grid must not clip visible cell values.");
    assert.deepEqual(geometry.clippedControls, [], "The filter-result editor must not clip profile controls.");
  }

  async function capturePackagedSortPriorityScene(
    workbench: Page,
    sidebar: Locator,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:sort-priority");
    const filters = sidebar.getByRole("tree", { name: /Filters\s*\/\s*Sorts/u }).first();
    const priorityOne = filters.getByRole("treeitem", {
      name: /^revenue, Priority 1 · Descending · nulls last/u
    });
    await priorityOne.hover();
    await sidebar
      .getByRole("button", { name: /Move View Sort Down/iu })
      .first()
      .waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    await sidebar
      .getByRole("button", { name: /Remove View Sort/iu })
      .first()
      .waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    mkdirSync(outputDirectory, { recursive: true });
    await captureWorkbenchScreenshot(workbench, path.resolve(outputDirectory, `${editor}-sort-priority-dark.png`));
    await workbench.mouse.move(Math.floor(PACKAGED_PRODUCT_VIEWPORT.width * 0.72), 34);
  }

  async function capturePackagedSidebarOverviewScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:sidebar-overview");
    assert.deepEqual(testing.activeSession()?.viewState.filterModel.sort, [
      { column: "revenue", direction: "desc", nulls: "last" },
      { column: "market", direction: "desc", nulls: "last" }
    ]);
    assert.equal(testing.activeSession()?.metadata.steps.length, 1);
    assert.equal(testing.activeSession()?.metadata.draftStep?.kind, "formula");

    try {
      await closeVisibleWorkbenchPart(workbench, ".part.panel", [
        "workbench.action.closePanel",
        "workbench.action.togglePanel"
      ]);
      await closeGeneratedCodePreview(workbench);
      await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
      assert.deepEqual(
        await workbench.evaluate(() => {
          const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
          return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
        }),
        PACKAGED_PRODUCT_VIEWPORT,
        "The native-view overview requires its deterministic 1440 by 900 product viewport."
      );
      const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "The native-view overview requires the exact production renderer for dataset profiling.");
      const profilesToggle = app.getByRole("button", { name: "Inspector and filters" });
      if ((await profilesToggle.getAttribute("aria-expanded")) !== "true") await profilesToggle.click();
      const profiles = app.getByRole("complementary", { name: "Inspector and filters" });
      await profiles.waitFor({ state: "visible", timeout: 10_000 });
      await profiles.getByRole("tab", { name: "Dataset", exact: true }).click();
      await waitForLocatorText(
        profiles,
        (text) =>
          !text.includes("Profiling dataset statistics") &&
          ["Missing cells", "Rows with missing values", "Duplicate rows"].every((label) => text.includes(label)),
        30_000,
        "the current sorted draft view to publish exact dataset statistics through Column profiles"
      );
      await waitFor(
        () => testing.activeSession()?.metadata.stats !== undefined,
        10_000,
        "the native Summary view to receive the exact profiled dataset statistics"
      );
      await profiles.getByRole("button", { name: "Close panel" }).click();
      await profiles.waitFor({ state: "hidden", timeout: 10_000 });
      const sidebar = await arrangePackagedProductSidebar(workbench, "sidebar-overview");
      await fitPackagedSidebarOverviewGrid(testing, workbench, sessionId);
      assert.equal(await testing.synchronizePanel(sessionId), true);
      await assertPackagedSidebarOverviewScene(workbench, testing, sessionId, sidebar);
      await clearPackagedProductSceneTransientUi(workbench);
      mkdirSync(outputDirectory, { recursive: true });
      await captureWorkbenchScreenshot(
        workbench,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "sidebar-overview", "dark"))
      );
    } finally {
      await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
      await vscode.commands.executeCommand("openWrangler.showCodePreview", { preserveFocus: true });
      await waitForCodePreview(workbench, "projected_revenue");
      await arrangePackagedProductSidebar(workbench, "workflow");
    }
  }

  async function capturePackagedOperationDialogScenes(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:operation-catalog");
    assert.equal(testing.activeSession()?.metadata.steps.length, 0);
    assert.equal(testing.activeSession()?.metadata.draftStep, undefined);
    let dialog: Locator | undefined;
    try {
      const initialTarget = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const initialApp = await exactSessionApp(initialTarget.frame, sessionId);
      assert.ok(initialApp, "Operation-catalog capture requires the exact production renderer.");
      const profiles = initialApp.getByRole("complementary", { name: "Inspector and filters" });
      if (await profiles.isVisible().catch(() => false)) {
        await profiles.getByRole("button", { name: "Close panel" }).click();
        await profiles.waitFor({ state: "hidden", timeout: 10_000 });
      }
      await workbench.setViewportSize(PACKAGED_OPERATION_DIALOG_VIEWPORT);
      await arrangePackagedProductSidebar(workbench, "operation-catalog");
      const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "Operation-catalog capture must retain its exact production renderer.");
      await app.getByRole("button", { name: "Add step", exact: true }).click();
      dialog = app.getByRole("dialog", { name: "Add cleaning step" });
      await dialog.waitFor({ state: "visible", timeout: 10_000 });
      await assertPackagedOperationDialogGeometry(dialog, "catalog");
      await dialog.getByRole("navigation", { name: "Operation catalog" }).waitFor({ state: "visible" });
      for (const label of ["Rows / order", "Columns / types", "Categorical / text", "Numeric / datetime"]) {
        await dialog.getByRole("heading", { name: label, exact: true }).waitFor({ state: "visible", timeout: 10_000 });
      }
      await dialog.getByRole("heading", { name: "Choose an operation", exact: true }).waitFor({ state: "visible" });
      await clearPackagedProductSceneTransientUi(workbench);
      mkdirSync(outputDirectory, { recursive: true });
      await captureWorkbenchScreenshot(
        workbench,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "operation-catalog", "dark"))
      );

      recordAcceptanceProgress("verify:screenshots:file-scenes:operation-configuration");
      const configurationApp = await synchronizedSessionApp(
        workbench,
        testing,
        sessionId,
        "Operation-configuration capture must use the acknowledged renderer after catalog capture."
      );
      dialog = configurationApp.getByRole("dialog", { name: "Add cleaning step" });
      if (await dialog.isVisible().catch(() => false)) {
        await dialog.getByRole("button", { name: "Close operation picker" }).click();
        await dialog.waitFor({ state: "hidden", timeout: 10_000 });
      }
      await configurationApp.getByRole("button", { name: "Add step", exact: true }).click();
      dialog = configurationApp.getByRole("dialog", { name: "Add cleaning step" });
      await dialog.waitFor({ state: "visible", timeout: 10_000 });
      const search = dialog.getByPlaceholder("Search operations");
      await search.fill("fill missing");
      await dialog.getByRole("button", { name: /^Fill missing values/u }).click();
      await dialog.getByRole("heading", { name: "Fill missing values", exact: true }).waitFor({ state: "visible" });
      const active = testing.activeSession();
      assert.ok(active, "The missing-value configuration capture requires one active session.");
      const revenue = columnReference(active.metadata, "revenue");
      const fillColumns = dialog.getByRole("group", { name: "Columns", exact: true });
      const selectedFillColumns = fillColumns.getByRole("checkbox", { checked: true });
      for (let index = (await selectedFillColumns.count()) - 1; index >= 0; index -= 1) {
        await selectedFillColumns.nth(index).uncheck();
      }
      await fillColumns.getByRole("checkbox", { name: revenue.name, exact: true }).check();
      await dialog.getByLabel("Method", { exact: true }).selectOption("groupedMean");
      const groupBy = dialog.getByRole("group", { name: "Group by", exact: true });
      const selectedKeys = groupBy.getByRole("checkbox", { checked: true });
      for (let index = (await selectedKeys.count()) - 1; index >= 0; index -= 1) {
        await selectedKeys.nth(index).uncheck();
      }
      await groupBy.getByRole("checkbox", { name: "market", exact: true }).check();
      await groupBy.getByRole("checkbox", { name: "segment", exact: true }).check();
      await groupBy.getByText("Selected (2): market, segment", { exact: true }).waitFor({ state: "visible" });
      await dialog.getByLabel("Search group columns", { exact: true }).fill("market");
      await groupBy.getByRole("checkbox", { name: "market", exact: true }).waitFor({ state: "visible" });
      await groupBy.getByText("Selected (2): market, segment", { exact: true }).waitFor({ state: "visible" });
      await dialog
        .getByText("Computed per group across the cleaning plan, ignoring view filters.", { exact: false })
        .waitFor({ state: "visible" });
      await dialog.getByRole("heading", { name: "Fill missing values", exact: true }).waitFor({ state: "visible" });
      await dialog.getByRole("button", { name: "Preview changes", exact: true }).waitFor({ state: "visible" });
      await assertPackagedOperationDialogGeometry(dialog, "catalog");
      const chooseOperation = dialog.getByRole("button", { name: "Choose operation", exact: true });
      assert.equal(await chooseOperation.getAttribute("aria-expanded"), "true");
      await chooseOperation.click();
      assert.equal(await chooseOperation.getAttribute("aria-expanded"), "false");
      await dialog
        .getByRole("navigation", { name: "Operation catalog", includeHidden: true })
        .waitFor({ state: "hidden" });
      const configurationColumns = dialog.getByRole("group", { name: "Columns", exact: true });
      assert.equal(
        await configurationColumns.getByRole("checkbox", { name: "revenue", exact: true }).isChecked(),
        true
      );
      assert.equal(await dialog.getByLabel("Method", { exact: true }).inputValue(), "groupedMean");
      assert.equal(await dialog.getByLabel("Search group columns", { exact: true }).inputValue(), "market");
      assert.equal(await groupBy.getByRole("checkbox", { name: "market", exact: true }).isChecked(), true);
      await groupBy.getByText("Selected (2): market, segment", { exact: true }).waitFor({ state: "visible" });
      assert.equal(await dialog.getByRole("button", { name: "Preview changes", exact: true }).isEnabled(), true);
      await assertPackagedOperationDialogGeometry(dialog, "configuration");
      await clearPackagedProductSceneTransientUi(workbench);
      await captureWorkbenchScreenshot(
        workbench,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "operation-configuration", "dark"))
      );
      const cleanupApp = await reacquireAcknowledgedSessionApp(
        workbench,
        testing,
        sessionId,
        "Operation-configuration cleanup must use the acknowledged renderer after capture."
      );
      dialog = cleanupApp.getByRole("dialog", { name: "Add cleaning step" });
      await dialog.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 10_000 });
      dialog = undefined;
    } finally {
      if (dialog && (await dialog.isVisible().catch(() => false))) {
        await dialog
          .getByRole("button", { name: "Close operation picker" })
          .click()
          .catch(() => undefined);
      }
      await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
    }
  }

  async function assertPackagedOperationDialogGeometry(
    dialog: Locator,
    scene: "catalog" | "configuration" | "saved-step"
  ): Promise<void> {
    const geometry = await dialog.evaluate((element) => {
      type DialogElement = {
        readonly clientWidth: number;
        readonly scrollWidth: number;
        readonly ownerDocument: { readonly defaultView: { readonly innerHeight: number; readonly innerWidth: number } };
        getBoundingClientRect(): { bottom: number; left: number; right: number; top: number; width: number };
        querySelector(selector: string): DialogElement | null;
      };
      const root = element as unknown as DialogElement;
      const body = root.querySelector(".operationDialogBody");
      const catalog = root.querySelector(".operationCatalog");
      const form = root.querySelector(".operationForm");
      const header = root.querySelector(".operationDialogHeader");
      const searchIcon = root.querySelector(".operationSearch > span");
      const searchInput = root.querySelector(".operationSearch input");
      if (!body || !catalog || !form || !header || !searchIcon || !searchInput) {
        throw new Error("The operation dialog layout is incomplete.");
      }
      const bounds = root.getBoundingClientRect();
      const searchIconBounds = searchIcon.getBoundingClientRect();
      const searchInputBounds = searchInput.getBoundingClientRect();
      return {
        bounds: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom },
        bodyOverflow: body.scrollWidth - body.clientWidth,
        headerOverflow: header.scrollWidth - header.clientWidth,
        catalogVisible: catalog.getBoundingClientRect().width > 0,
        formVisible: form.getBoundingClientRect().width > 0,
        formWidth: form.getBoundingClientRect().width,
        bodyWidth: body.getBoundingClientRect().width,
        searchIconContained:
          searchIconBounds.left >= searchInputBounds.left - 1 &&
          searchIconBounds.right <= searchInputBounds.right + 1 &&
          searchIconBounds.top >= searchInputBounds.top - 1 &&
          searchIconBounds.bottom <= searchInputBounds.bottom + 1,
        searchIconCenterDelta: Math.abs(
          (searchIconBounds.top + searchIconBounds.bottom) / 2 - (searchInputBounds.top + searchInputBounds.bottom) / 2
        ),
        viewport: {
          width: root.ownerDocument.defaultView.innerWidth,
          height: root.ownerDocument.defaultView.innerHeight
        }
      };
    });
    assert.ok(
      geometry.bounds.left >= -1 && geometry.bounds.top >= -1,
      `${scene} dialog must stay inside its renderer.`
    );
    assert.ok(
      geometry.bounds.right <= geometry.viewport.width + 1 && geometry.bounds.bottom <= geometry.viewport.height + 1,
      `${scene} dialog must stay inside its renderer.`
    );
    assert.ok(geometry.bodyOverflow <= 1, `${scene} operation dialog must not overflow horizontally.`);
    assert.ok(geometry.headerOverflow <= 1, `${scene} operation dialog header must not clip.`);
    assert.equal(geometry.catalogVisible, scene === "catalog");
    assert.equal(geometry.formVisible, true);
    if (scene === "catalog") {
      assert.equal(geometry.searchIconContained, true, `${scene} search icon must stay inside its input.`);
      assert.ok(geometry.searchIconCenterDelta <= 1, `${scene} search icon must be vertically centered in its input.`);
    } else if (scene === "configuration") {
      assert.ok(
        Math.abs(geometry.formWidth - geometry.bodyWidth) <= 1,
        `${scene} form must use the complete dialog body.`
      );
    }
  }

  async function capturePackagedImportOptionsScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    fixture: vscode.Uri,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:import-options");
    const before = testing.activeSession();
    assert.equal(before?.sessionId, sessionId, "Import-options capture requires the exact active session.");
    assert.deepEqual(before?.metadata.source.importOptions, {
      delimiter: ";",
      encoding: "utf-8",
      quoteChar: '"',
      hasHeader: true
    });
    const importAction = await waitForExactSessionWebviewButton(workbench, testing, sessionId, "Import options", true);
    await importAction.click();
    const prompt = await waitForImportQuickInput(workbench, testing, fixture, "Delimiter", sessionId);
    const semicolon = prompt.getByRole("option", { name: "Semicolon" }).first();
    await semicolon.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    assert.match(
      (await semicolon.getAttribute("class")) ?? "",
      /(?:^|\s)focused(?:\s|$)/u,
      "The advanced override must open on the automatically inferred semicolon delimiter."
    );
    const notifications = workbench.locator(
      ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible"
    );
    const notificationTexts = (await notifications.allInnerTexts()).map((text) => text.replace(/\s+/gu, " ").trim());
    const permittedNotification =
      "Instructions Unable to watch for file changes. Please follow the instructions link to resolve this issue.";
    assert.deepEqual(
      notificationTexts.filter((text) => text !== permittedNotification),
      [],
      `The import-options scene exposed an unexpected notification: ${JSON.stringify(notificationTexts)}`
    );
    const commands = new Set(await vscode.commands.getCommands(true));
    if (commands.has("notifications.clearAll")) await vscode.commands.executeCommand("notifications.clearAll");
    if (commands.has("notifications.hideList")) await vscode.commands.executeCommand("notifications.hideList");
    const notificationUi = workbench.locator(
      ".notifications-toasts .notification-toast:visible, .notifications-center:visible"
    );
    assert.equal(
      await pollAcceptanceCondition(async () => (await notificationUi.count()) === 0, {
        timeoutMs: 3_000,
        intervalMs: 50
      }),
      true,
      "The import-options scene must dismiss unrelated workbench notifications without closing its prompt."
    );
    await prompt.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    await waitForImportNaturalKeyboardFocus(prompt, "Delimiter import prompt", "contains");
    assert.match(
      (await semicolon.getAttribute("class")) ?? "",
      /(?:^|\s)focused(?:\s|$)/u,
      "Notification cleanup must preserve the inferred delimiter option's natural focus."
    );
    await captureWorkbenchScreenshot(workbench, path.resolve(outputDirectory, `${editor}-import-options-dark.png`));
    await workbench.keyboard.press("Escape");
    await prompt.waitFor({ state: "hidden", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    assert.deepEqual(
      testing.activeSession()?.metadata.source.importOptions,
      before?.metadata.source.importOptions,
      "Cancelling the showcase override must preserve the inferred import configuration."
    );
  }

  async function capturePackagedExportOutcomeScenes(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    workspace: vscode.Uri,
    fixture: vscode.Uri,
    sourceBytes: Buffer,
    outputDirectory: string,
    editor: string
  ): Promise<void> {
    assert.equal(workspace.scheme, "file", "Product export captures require a local disposable workspace.");
    assert.equal(testing.activeSession()?.sessionId, sessionId, "Export capture requires the exact active session.");
    assert.equal(path.relative(workspace.fsPath, fixture.fsPath).startsWith(`..${path.sep}`), false);
    await vscode.commands.executeCommand("openWrangler.showCodePreview", { preserveFocus: false });
    const codePreview = await waitForCodePreview(workbench, "projected_revenue");
    await generatedCodeTab(workbench).waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    await workbench
      .locator(
        '.part.editor .editor-group-container.active .editor-actions [aria-label*="Export Generated Script"]:visible'
      )
      .first()
      .waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });

    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Export capture requires the exact production Open Wrangler renderer.");
    await app
      .getByRole("region", { name: "Draft review" })
      .getByRole("button", { name: "Apply step", exact: true })
      .click();
    await waitFor(
      () => {
        const active = testing.activeSession();
        return (
          active?.sessionId === sessionId &&
          active.metadata.steps.length === 2 &&
          active.metadata.draftStep === undefined &&
          active.metadata.schema.some((column) => column.name === "market_upper") &&
          active.metadata.schema.some((column) => column.name === "projected_revenue")
        );
      },
      30_000,
      "the complete two-step product workflow before export"
    );
    assertExactBytes(
      readFileSync(fixture.fsPath),
      sourceBytes,
      "Applying the product workflow must preserve the source."
    );
    await synchronizedSessionApp(
      workbench,
      testing,
      sessionId,
      "Export capture must observe the applied plan's production publication.",
      10_000
    );
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId);
    const generatedCode = active?.code ?? "";
    assert.match(generatedCode, /import polars as pl/u);
    assert.match(generatedCode, /market_upper/u);
    assert.match(generatedCode, /projected_revenue/u);
    assert.match(generatedCode, /pl\.col\('revenue'\) \+ 500/u);
    await capturePackagedAppliedStepInspectionScene(
      workbench,
      testing,
      sessionId,
      outputDirectory,
      editor,
      codePreview
    );
    await capturePackagedEditAndUndoScenes(
      workbench,
      testing,
      sessionId,
      outputDirectory,
      editor,
      fixture,
      sourceBytes
    );
    const restoredAfterEditAndUndo = testing.activeSession();
    assert.equal(restoredAfterEditAndUndo?.sessionId, sessionId);
    assert.equal(restoredAfterEditAndUndo?.code, generatedCode);
    const restoredTarget = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const restoredApp = await exactSessionApp(restoredTarget.frame, sessionId);
    assert.ok(restoredApp, "Export capture requires the restored post-edit Open Wrangler renderer.");

    const exportDirectory = path.join(workspace.fsPath, "exports");
    mkdirSync(exportDirectory, { recursive: true });
    assert.deepEqual(readdirSync(exportDirectory), [], "The disposable product export directory must start empty.");
    const scriptPath = path.join(exportDirectory, "orders.clean.py");
    const cleanedDataPath = path.join(exportDirectory, "orders.cleaned.csv");
    for (const destination of [scriptPath, cleanedDataPath]) {
      const relative = path.relative(workspace.fsPath, destination);
      assert.equal(path.isAbsolute(relative), false);
      assert.equal(relative === ".." || relative.startsWith(`..${path.sep}`), false);
      assert.equal(existsSync(destination), false, `The product export destination must not pre-exist: ${destination}`);
    }

    recordAcceptanceProgress("verify:screenshots:file-scenes:export-code:save");
    const scriptOutcome = vscode.commands.executeCommand<boolean>("openWrangler.exportCode");
    const scriptSavePrompt = workbench
      .locator(".quick-input-widget:visible")
      .filter({ hasText: "Export Open Wrangler Python Code" })
      .last();
    await scriptSavePrompt.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    const scriptDestination = scriptSavePrompt.locator(".quick-input-box input").first();
    await scriptDestination.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    assert.match(await scriptDestination.inputValue(), /\.clean\.py$/u);
    await scriptDestination.fill(scriptPath);
    await scriptDestination.press("Enter");
    await scriptSavePrompt.waitFor({ state: "hidden", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    assert.equal(await scriptOutcome, true, "The product-media script export must complete successfully.");
    await waitFor(() => existsSync(scriptPath), 10_000, "the generated product-media Python script to appear");
    assert.equal(readFileSync(scriptPath, "utf8"), generatedCode);
    assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Python export must preserve the source bytes.");

    await clearPackagedProductSceneTransientUi(workbench);
    recordAcceptanceProgress("verify:screenshots:file-scenes:export-data:save");
    await exportCleanedDataThroughWorkbench(restoredApp, workbench, cleanedDataPath);
    await waitFor(() => existsSync(cleanedDataPath), 30_000, "the complete cleaned product CSV to appear");
    const exportedData = readFileSync(cleanedDataPath, "utf8");
    const exportedLines = exportedData.trimEnd().split(/\r?\n/u);
    assert.equal(exportedLines.length, PACKAGED_SCREENSHOT_ROW_COUNT + 1);
    assert.match(exportedLines[0] ?? "", /(?:^|;)market_upper(?:;|$)/u);
    assert.match(exportedLines[0] ?? "", /(?:^|;)projected_revenue(?:;|$)/u);
    assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Cleaned-data export must preserve the source bytes.");

    await closeVisibleWorkbenchPart(workbench, ".part.panel", [
      "workbench.action.closePanel",
      "workbench.action.togglePanel"
    ]);
    recordAcceptanceProgress("verify:screenshots:file-scenes:export-data:open");
    await openPackagedCleanedDataInOpenWrangler(
      workbench,
      testing,
      vscode.Uri.file(cleanedDataPath),
      workspace,
      exportedData
    );
    await clearPackagedProductSceneTransientUi(workbench);
    await captureWorkbenchScreenshot(workbench, path.resolve(outputDirectory, `${editor}-export-data-dark.png`));

    recordAcceptanceProgress("verify:screenshots:file-scenes:export-code:open");
    await openPackagedProductExportInEditor(workbench, vscode.Uri.file(scriptPath), "import polars as pl", [
      "import polars as pl",
      "market_upper",
      "projected_revenue"
    ]);
    await clearPackagedProductSceneTransientUi(workbench);
    await captureWorkbenchScreenshot(workbench, path.resolve(outputDirectory, `${editor}-export-code-dark.png`));
    assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Opening exported outcomes must preserve the source.");
  }

  async function capturePackagedAppliedStepInspectionScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string,
    editor: string,
    codePreview: Locator
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:applied-step-inspection");
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId);
    assert.equal(active?.metadata.steps.length, 2);
    assert.equal(active?.metadata.draftStep, undefined);
    const latestStep = active?.metadata.steps.at(-1);
    assert.equal(latestStep?.kind, "formula");
    assert.ok(latestStep, "Applied-step capture requires the latest formula step.");

    try {
      await closeVisibleWorkbenchPart(workbench, ".part.panel", [
        "workbench.action.closePanel",
        "workbench.action.togglePanel"
      ]);
      await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
      await closeVisibleWorkbenchPart(workbench, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
      await vscode.commands.executeCommand("openWrangler.showCodePreview", { preserveFocus: true });
      await fitPackagedPairedCodegenGrid(testing, workbench, sessionId, [
        "market",
        "market_upper",
        "revenue",
        "projected_revenue"
      ]);
      const sidebar = await arrangePackagedProductSidebar(workbench, "inspection");
      const steps = sidebar.getByRole("tree", { name: /Cleaning Steps/u }).first();
      const latest = steps.getByRole("treeitem", { name: /^2\. Formula column/u });
      await latest.waitFor({ state: "visible", timeout: 10_000 });
      await latest.click();
      await waitFor(
        () => testing.activeSession()?.stepInspection?.stepId === latestStep.id,
        30_000,
        "the exact latest applied-step inspection"
      );
      await assertPackagedAppliedStepSidebar(testing, sidebar, sessionId, latestStep.id);
      await closeVisibleWorkbenchPart(workbench, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
      await vscode.commands.executeCommand("openWrangler.showCodePreview", { preserveFocus: true });
      await vscode.commands.executeCommand("vscode.setEditorLayout", {
        orientation: 0,
        groups: [{ size: 0.62 }, { size: 0.38 }]
      });
      await workbench.waitForTimeout(300);
      const inspectedCode = await waitForCodePreview(workbench, "projected_revenue");
      await generatedCodeTab(workbench).waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(
        await revealCodePreviewText(inspectedCode, "pl.col('revenue') + 500"),
        testing.activeSession()?.stepInspection?.code,
        "Applied-step capture must expose the exact inspected code and its Formula expression."
      );
      await assertPackagedAppliedStepInspectionScene(workbench, testing, sessionId, latestStep.id, inspectedCode);
      await clearPackagedProductSceneTransientUi(workbench);
      mkdirSync(outputDirectory, { recursive: true });
      await captureWorkbenchScreenshot(
        workbench,
        path.resolve(outputDirectory, packagedScreenshotFileName(editor, "applied-step-inspection", "dark"))
      );
      const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "Applied-step capture must retain its exact renderer while restoring confirmed data.");
      await app.getByRole("button", { name: "Show confirmed data", exact: true }).click();
      await waitFor(
        () => testing.activeSession()?.stepInspection === undefined,
        10_000,
        "the applied-step capture to restore confirmed data"
      );
      await vscode.commands.executeCommand("vscode.setEditorLayout", {
        orientation: 0,
        groups: [{ size: 0.5 }, { size: 0.5 }]
      });
      await testing.updateViewState(sessionId, {
        ...testing.activeSession()!.viewState,
        columnOrder: undefined,
        selectedColumnId: columnReference(testing.activeSession()!.metadata, "revenue").id,
        viewport: { ...testing.activeSession()!.viewState.viewport, scrollLeft: 0 }
      });
      await testing.synchronizePanel(sessionId);
    } finally {
      if (testing.activeSession()?.stepInspection !== undefined) {
        await vscode.commands.executeCommand("openWrangler.selectStep");
        await waitFor(
          () => testing.activeSession()?.stepInspection === undefined,
          10_000,
          "the failed applied-step capture to clear inspection"
        );
      }
      await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
      await vscode.commands.executeCommand("openWrangler.showCodePreview", { preserveFocus: true });
      await waitForCodePreview(workbench, "projected_revenue");
      await arrangePackagedProductSidebar(workbench, "workflow");
      assert.equal(await codePreview.isVisible(), true, "Applied-step capture must restore the generated code panel.");
    }
  }

  async function capturePackagedEditAndUndoScenes(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string,
    editor: string,
    fixture: vscode.Uri,
    sourceBytes: Buffer
  ): Promise<void> {
    recordAcceptanceProgress("verify:screenshots:file-scenes:latest-step-edit");
    const before = testing.activeSession();
    assert.equal(before?.sessionId, sessionId);
    assert.equal(before?.metadata.steps.length, 2);
    assert.equal(before?.metadata.draftStep, undefined);
    const latest = before?.metadata.steps.at(-1);
    assert.equal(latest?.kind, "formula");
    assert.ok(latest, "Latest-step media requires one committed formula step.");
    const originalStepId = latest.id;
    await closeGeneratedCodePreview(workbench);
    let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    let app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Latest-step media requires the exact production renderer.");
    await app.getByRole("button", { name: "Edit latest", exact: true }).click();
    const dialog = app.getByRole("dialog", { name: "Edit cleaning step" });
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
    assert.match(
      (await dialog.getByLabel("Left column", { exact: true }).locator("option:checked").innerText()).trim(),
      /^revenue$/u
    );
    assert.equal(await dialog.getByLabel("Numeric value", { exact: true }).inputValue(), "500");
    assert.equal(await dialog.getByLabel("New column", { exact: true }).inputValue(), "projected_revenue");
    await assertPackagedOperationDialogGeometry(dialog, "saved-step");
    await dialog.getByLabel("Numeric value", { exact: true }).fill("750");
    await dialog.getByRole("button", { name: "Preview changes", exact: true }).click();
    await waitFor(
      () => {
        const active = testing.activeSession();
        const draft = active?.metadata.draftStep;
        return (
          active?.sessionId === sessionId &&
          active.metadata.steps.length === 2 &&
          active.metadata.steps.at(-1)?.id === originalStepId &&
          active.metadata.draftReplacesStepId === originalStepId &&
          draft?.id === originalStepId &&
          draft.kind === "formula" &&
          draft.params.value === 750 &&
          draft.params.newColumn === "projected_revenue"
        );
      },
      30_000,
      "the edited formula to preview as a stable latest-step replacement"
    );
    await dialog.waitFor({ state: "hidden", timeout: 10_000 });
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Latest-step media requires the replacement preview renderer.");
    await app
      .getByRole("region", { name: "Draft review" })
      .getByRole("button", { name: "Apply step", exact: true })
      .click();
    await waitFor(
      () => {
        const active = testing.activeSession();
        const edited = active?.metadata.steps.at(-1);
        return (
          active?.sessionId === sessionId &&
          active.metadata.steps.length === 2 &&
          active.metadata.draftStep === undefined &&
          active.metadata.draftReplacesStepId === undefined &&
          edited?.id === originalStepId &&
          edited.kind === "formula" &&
          edited.params.value === 750 &&
          active.metadata.schema.some((column) => column.name === "projected_revenue")
        );
      },
      30_000,
      "the edited latest step to apply without appending another plan entry"
    );
    assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Editing the latest step must preserve the source.");
    await synchronizedSessionApp(
      workbench,
      testing,
      sessionId,
      "Latest-step capture must observe the edited plan's production publication.",
      10_000
    );
    let sidebar = await arrangePackagedProductSidebar(workbench, "workflow");
    await fitPackagedWorkflowFormulaDraftGrid(testing, workbench, sessionId);
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Edited latest-step capture requires its exact renderer.");
    await assertPackagedCommittedPlanScene(
      testing,
      sessionId,
      app,
      sidebar,
      2,
      "projected_revenue",
      "pl.col('revenue') + 750"
    );
    await clearPackagedProductSceneTransientUi(workbench);
    await alignPackagedSceneRowBoundary(workbench, app);
    mkdirSync(outputDirectory, { recursive: true });
    await captureWorkbenchScreenshot(
      workbench,
      path.resolve(outputDirectory, packagedScreenshotFileName(editor, "latest-step-edited", "dark"))
    );
    await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);

    recordAcceptanceProgress("verify:screenshots:file-scenes:latest-step-undo");
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Undo media requires the exact edited-plan renderer.");
    await app.getByRole("button", { name: "Undo", exact: true }).click();
    await waitFor(
      () => {
        const active = testing.activeSession();
        return (
          active?.sessionId === sessionId &&
          active.metadata.steps.length === 1 &&
          active.metadata.steps[0]?.kind === "upperText" &&
          active.metadata.draftStep === undefined &&
          active.metadata.schema.some((column) => column.name === "market_upper") &&
          !active.metadata.schema.some((column) => column.name === "projected_revenue")
        );
      },
      30_000,
      "Undo to remove exactly the edited latest formula step"
    );
    assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Undoing the latest step must preserve the source.");
    await synchronizedSessionApp(
      workbench,
      testing,
      sessionId,
      "Undo capture must observe the remaining plan's production publication.",
      10_000
    );
    sidebar = await arrangePackagedProductSidebar(workbench, "workflow");
    await fitPackagedUppercasePlanGrid(testing, workbench, sessionId);
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Undone latest-step capture requires its exact renderer.");
    const undoneCode = await assertPackagedCommittedPlanScene(
      testing,
      sessionId,
      app,
      sidebar,
      1,
      "market_upper",
      "market_upper"
    );
    assert.doesNotMatch(undoneCode, /projected_revenue|\+ 750/u);
    await clearPackagedProductSceneTransientUi(workbench);
    await alignPackagedSceneRowBoundary(workbench, app);
    await captureWorkbenchScreenshot(
      workbench,
      path.resolve(outputDirectory, packagedScreenshotFileName(editor, "latest-step-undone", "dark"))
    );
    await workbench.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);

    recordAcceptanceProgress("verify:screenshots:file-scenes:latest-step-restore");
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Latest-step media restoration requires the exact undone renderer.");
    await previewRevenueProjection(app, testing, "projected_revenue");
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Latest-step media restoration requires the formula preview renderer.");
    await app
      .getByRole("region", { name: "Draft review" })
      .getByRole("button", { name: "Apply step", exact: true })
      .click();
    await waitFor(
      () => {
        const active = testing.activeSession();
        const restored = active?.metadata.steps.at(-1);
        return (
          active?.sessionId === sessionId &&
          active.metadata.steps.length === 2 &&
          active.metadata.draftStep === undefined &&
          restored?.kind === "formula" &&
          restored.params.value === 500 &&
          restored.params.newColumn === "projected_revenue"
        );
      },
      30_000,
      "the original 500-unit formula to return after edit and undo media"
    );
    await synchronizedSessionApp(
      workbench,
      testing,
      sessionId,
      "Media restoration must observe the restored plan's production publication.",
      10_000
    );
    await fitPackagedWorkflowFormulaDraftGrid(testing, workbench, sessionId);
    await arrangePackagedProductSidebar(workbench, "workflow");
    assertExactBytes(readFileSync(fixture.fsPath), sourceBytes, "Media restoration must preserve the source.");
  }

  async function assertPackagedCommittedPlanScene(
    testing: TestApi,
    sessionId: string,
    app: Locator,
    sidebar: Locator,
    stepCount: number,
    expectedOutput: string,
    expectedCode: string
  ): Promise<string> {
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId);
    assert.equal(active?.metadata.steps.length, stepCount);
    assert.equal(active?.metadata.draftStep, undefined);
    await app
      .getByRole("group", { name: "Cleaning plan" })
      .getByText(`${stepCount} applied ${stepCount === 1 ? "step" : "steps"}`, { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await app.getByRole("button", { name: "Edit latest", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    await app.getByRole("button", { name: "Undo", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await app.getByRole("region", { name: "Draft review" }).count(), 0);
    const steps = sidebar.getByRole("tree", { name: /Cleaning Steps/u }).first();
    await steps
      .getByRole("treeitem", { name: /Current view/u })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    await steps
      .getByRole("treeitem", { name: /1\. Uppercase/u })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    if (stepCount === 2) {
      await steps
        .getByRole("treeitem", { name: /2\. Formula column/u })
        .first()
        .waitFor({
          state: "visible",
          timeout: 10_000
        });
    } else {
      assert.equal(await steps.getByRole("treeitem", { name: /Formula column/u }).count(), 0);
    }
    await assertPackagedProductSidebarGeometry(sidebar);
    await app.locator(`th[data-column="${expectedOutput}"]`).waitFor({ state: "visible", timeout: 10_000 });
    const geometry = await app.evaluate((root) => {
      type PlanSceneElement = {
        readonly clientWidth: number;
        readonly scrollWidth: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; right: number };
        querySelector(selector: string): PlanSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<PlanSceneElement>;
      };
      const appRoot = root as unknown as PlanSceneElement;
      const layout = appRoot.querySelector(".layout");
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      if (!layout || !scroller || !rowHeader) throw new Error("The committed-plan scene geometry is incomplete.");
      const bounds = scroller.getBoundingClientRect();
      const dataLeft = rowHeader.getBoundingClientRect().right;
      const visible = Array.from(appRoot.querySelectorAll("th[data-column]")).filter((header) => {
        const headerBounds = header.getBoundingClientRect();
        return headerBounds.right > dataLeft + 1 && headerBounds.left < bounds.right - 1;
      });
      return {
        layoutOverflow: layout.scrollWidth - layout.clientWidth,
        partialHeaders: visible
          .filter((header) => {
            const headerBounds = header.getBoundingClientRect();
            return headerBounds.left < dataLeft - 1 || headerBounds.right > bounds.right + 1;
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        clippedTitles: visible
          .filter((header) => {
            const title = header.querySelector(".columnTitle");
            return Boolean(title && title.scrollWidth > title.clientWidth + 1);
          })
          .map((header) => header.getAttribute("data-column") ?? "")
      };
    });
    assert.ok(geometry.layoutOverflow <= 1);
    assert.deepEqual(geometry.partialHeaders, []);
    assert.deepEqual(geometry.clippedTitles, []);
    const code = active?.code ?? "";
    assert.match(code, /import polars as pl/u);
    assert.ok(code.includes(expectedCode), "Committed-plan capture must retain its exact generated code.");
    return code;
  }

  async function openPackagedCleanedDataInOpenWrangler(
    workbench: Page,
    testing: TestApi,
    destination: vscode.Uri,
    workspace: vscode.Uri,
    exportedData: string
  ): Promise<void> {
    await vscode.commands.executeCommand("vscode.openWith", destination, "openWrangler.viewer", vscode.ViewColumn.One);
    await waitForAutomaticDelimitedImport(
      workbench,
      testing,
      destination,
      "verify:screenshots:file-scenes:export-data:import"
    );
    await waitFor(
      () => testing.activeSession()?.metadata.source.uri === destination.toString(),
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      "the separate cleaned output to open in Open Wrangler"
    );
    const outputSession = testing.activeSession();
    assert.ok(outputSession, "The cleaned-output capture requires one active Open Wrangler session.");
    assert.equal(outputSession.metadata.backend, "polars");
    assert.deepEqual(outputSession.metadata.shape, {
      rows: PACKAGED_SCREENSHOT_ROW_COUNT,
      columns: PACKAGED_SCREENSHOT_COLUMNS.length + 2
    });
    await waitFor(
      () => testing.panelHydrated(outputSession.sessionId),
      OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
      "the cleaned-output renderer to hydrate"
    );
    assert.equal(await testing.synchronizePanel(outputSession.sessionId), true);
    await fitPackagedWorkflowFormulaDraftGrid(testing, workbench, outputSession.sessionId);
    const active = testing.activeSession();
    assert.equal(active?.sessionId, outputSession.sessionId);
    assert.ok(active, "The cleaned-output capture must retain its exact active session.");
    assert.equal(active.metadata.schema.at(-2)?.name, "market_upper");
    assert.equal(active.metadata.schema.at(-1)?.name, "projected_revenue");
    assert.equal(readFileSync(destination.fsPath, "utf8"), exportedData);
    assert.equal(path.relative(workspace.fsPath, destination.fsPath).startsWith(`..${path.sep}`), false);

    await vscode.commands.executeCommand("workbench.files.action.showActiveFileInExplorer");
    await workbench.bringToFront();
    const explorer = workbench.locator(".part.sidebar .explorer-folders-view:visible").first();
    await explorer.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    await waitForLocatorCount(
      explorer
        .locator('.monaco-list-row[role="treeitem"]:visible')
        .filter({ hasText: path.basename(destination.fsPath) }),
      1,
      WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
      `one exact ${path.basename(destination.fsPath)} row in Explorer`
    );
  }

  async function openPackagedProductExportInEditor(
    workbench: Page,
    destination: vscode.Uri,
    revealText: string,
    visibleText: readonly string[]
  ): Promise<void> {
    const document = await vscode.workspace.openTextDocument(destination);
    assert.equal(document.uri.toString(), destination.toString());
    const documentText = document.getText();
    for (const expected of visibleText) {
      assert.ok(
        documentText.includes(expected),
        `The opened ${path.basename(destination.fsPath)} document must contain ${expected}.`
      );
    }
    const textEditor = await vscode.window.showTextDocument(document, {
      preview: false,
      viewColumn: vscode.ViewColumn.One
    });
    const revealOffset = document.getText().indexOf(revealText);
    assert.notEqual(revealOffset, -1, `The exported ${path.basename(destination.fsPath)} must contain ${revealText}.`);
    const revealStart = document.positionAt(revealOffset);
    const revealEnd = document.positionAt(revealOffset + revealText.length);
    textEditor.revealRange(new vscode.Range(revealStart, revealEnd), vscode.TextEditorRevealType.InCenter);
    await waitFor(
      () => {
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        return input instanceof vscode.TabInputText && input.uri.toString() === destination.toString();
      },
      10_000,
      `the exported ${path.basename(destination.fsPath)} text editor to become active`
    );
    const commands = new Set(await vscode.commands.getCommands(true));
    assert.ok(
      commands.has("workbench.files.action.showActiveFileInExplorer"),
      "Product export capture requires the native active-file Explorer reveal command."
    );
    await vscode.commands.executeCommand("workbench.files.action.showActiveFileInExplorer");
    await workbench.bringToFront();
    const explorer = workbench.locator(".part.sidebar .explorer-folders-view:visible").first();
    await explorer.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    const exportRow = explorer
      .locator('.monaco-list-row[role="treeitem"]:visible')
      .filter({ hasText: path.basename(destination.fsPath) });
    await waitForLocatorCount(
      exportRow,
      1,
      WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
      `one exact ${path.basename(destination.fsPath)} row in Explorer`
    );
    const activeTab = workbench.locator(".part.editor .tab.active:visible").last();
    await waitForLocatorText(
      activeTab,
      (text) => text.replace(/\s+/gu, " ").includes(path.basename(destination.fsPath)),
      WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
      `the active ${path.basename(destination.fsPath)} editor tab`
    );
    await workbench
      .locator(".part.editor .editor-instance:visible .view-lines:visible")
      .first()
      .waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
  }

  async function capturePackagedWideSchemaColumnSearchScene(testing: TestApi, outputDirectory: string): Promise<void> {
    if (process.platform !== "linux") return;
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(workspace, "Wide-schema capture requires the disposable acceptance workspace.");
    assert.equal(workspace.scheme, "file", "Wide-schema capture requires a local disposable workspace.");
    const expectedColumns = packagedWideSchemaColumns();
    const source = packagedWideSchemaFixtureCsv();
    const fixture = ensureDeterministicDelimitedFixture(
      workspace,
      "enterprise-account-model-417-columns.csv",
      source,
      "wide-schema"
    );
    assert.equal(path.relative(workspace.fsPath, fixture.fsPath).startsWith(`..${path.sep}`), false);
    const workbench = vscode.workspace.getConfiguration("workbench");
    const windowConfiguration = vscode.workspace.getConfiguration("window");
    const originalTheme = workbench.get<string>("colorTheme");
    const originalZoom = windowConfiguration.get<number>("zoomLevel");
    const editor = process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor";
    const page = await connectToEditorWorkbench();
    const originalViewport = await page.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    let sessionId: string | undefined;
    try {
      recordAcceptanceProgress("verify:screenshots:wide-schema:prepare");
      await page.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
      await workbench.update(
        "colorTheme",
        contributedProductSceneTheme(editor, "vs-dark", "Default Dark Modern"),
        vscode.ConfigurationTarget.Global
      );
      await windowConfiguration.update("zoomLevel", 0, vscode.ConfigurationTarget.Global);
      await waitFor(
        () => vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark,
        10_000,
        "the wide-schema showcase dark theme"
      );
      await closeVisibleWorkbenchPart(page, ".part.auxiliarybar", [
        "workbench.action.closeAuxiliaryBar",
        "workbench.action.toggleAuxiliaryBar"
      ]);
      await closeVisibleWorkbenchPart(page, ".part.panel", [
        "workbench.action.closePanel",
        "workbench.action.togglePanel"
      ]);
      await closeVisibleWorkbenchPart(page, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
      await clearPackagedProductSceneTransientUi(page);
      await vscode.commands.executeCommand("vscode.openWith", fixture, "openWrangler.viewer", vscode.ViewColumn.One);
      await waitForAutomaticDelimitedImport(page, testing, fixture, "verify:screenshots:wide-schema:import");
      await waitFor(
        () => testing.activeSession()?.metadata.source.uri === fixture.toString(),
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the wide-schema showcase fixture to open"
      );
      const opened = testing.activeSession();
      assert.ok(opened, "Wide-schema showcase capture requires one active session.");
      sessionId = opened.sessionId;
      assert.deepEqual(opened.metadata.shape, {
        rows: PACKAGED_WIDE_SCHEMA_ROW_COUNT,
        columns: PACKAGED_WIDE_SCHEMA_COLUMN_COUNT
      });
      assert.deepEqual(
        opened.metadata.schema.map((column) => column.name),
        expectedColumns,
        "The wide-schema showcase must retain every source column."
      );
      await waitFor(
        () => testing.panelHydrated(opened.sessionId),
        OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
        "the wide-schema showcase renderer to hydrate"
      );
      assert.equal(await testing.synchronizePanel(opened.sessionId), true);
      const target = await waitForOpenWranglerGridTarget(page, testing, opened.sessionId);
      const app = await exactSessionApp(target.frame, opened.sessionId);
      assert.ok(app, "Wide-schema capture requires the exact production renderer.");
      const search = app.getByRole("combobox", { name: "Column", exact: true });
      await search.focus();
      const listbox = app.getByRole("listbox", { name: "Matching columns" });
      await listbox.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      const firstOption = listbox.getByRole("option").first();
      assert.equal(await firstOption.getAttribute("aria-setsize"), String(PACKAGED_WIDE_SCHEMA_COLUMN_COUNT));
      assert.equal(
        await app.getByText(/Showing 100 of/u).count(),
        0,
        "Wide-schema search must not expose the retired cap."
      );
      await search.press("End");
      const lastOption = listbox.locator(`[role="option"][aria-posinset="${PACKAGED_WIDE_SCHEMA_COLUMN_COUNT}"]`);
      await lastOption.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      assert.equal(await lastOption.getAttribute("aria-setsize"), String(PACKAGED_WIDE_SCHEMA_COLUMN_COUNT));
      assert.match((await lastOption.innerText()).replace(/\s+/gu, " ").trim(), new RegExp(expectedColumns.at(-1)!));
      const popupGeometry = await listbox.evaluate((element) => {
        type WideSearchElement = {
          readonly clientWidth: number;
          readonly scrollWidth: number;
          readonly ownerDocument: { readonly documentElement: WideSearchElement };
          getBoundingClientRect(): {
            readonly bottom: number;
            readonly right: number;
            readonly top: number;
            readonly width: number;
          };
          querySelector(selector: string): WideSearchElement | null;
          querySelectorAll(selector: string): ArrayLike<WideSearchElement>;
        };
        const list = element as WideSearchElement;
        const bounds = list.getBoundingClientRect();
        const viewport = list.ownerDocument.documentElement.getBoundingClientRect();
        const options = Array.from(list.querySelectorAll('[role="option"]'));
        const clipped = options.filter((option) => {
          const optionBounds = option.getBoundingClientRect();
          const name = option.querySelector(".columnSearchName");
          return (
            optionBounds.width > 0 &&
            (option.scrollWidth > option.clientWidth + 1 ||
              optionBounds.right > viewport.right + 1 ||
              Boolean(name && name.scrollWidth > name.clientWidth + 1))
          );
        }).length;
        const partiallyVisible = options.filter((option) => {
          const optionBounds = option.getBoundingClientRect();
          const intersects = optionBounds.bottom > bounds.top + 1 && optionBounds.top < bounds.bottom - 1;
          return intersects && (optionBounds.top < bounds.top - 1 || optionBounds.bottom > bounds.bottom + 1);
        }).length;
        return { popupRight: bounds.right, viewportRight: viewport.right, clipped, partiallyVisible };
      });
      assert.equal(popupGeometry.clipped, 0, "Visible wide-schema search results must remain readable.");
      assert.equal(
        popupGeometry.partiallyVisible,
        0,
        "Wide-schema evidence must show only complete column-search rows."
      );
      assert.ok(popupGeometry.popupRight <= popupGeometry.viewportRight + 1);
      const breadcrumbText = (
        await page.locator(".breadcrumbs-control:visible, .breadcrumbs-below-tabs:visible").allInnerTexts()
      )
        .join(" ")
        .replace(/\s+/gu, " ")
        .trim();
      assert.match(breadcrumbText, /fixtures.*enterprise-account-model-417-columns\.csv/iu);
      assert.doesNotMatch(
        breadcrumbText,
        /openwrangler-wide-schema-showcase-|(?:^|\s)(?:tmp|x-[a-z0-9-]+)(?:\s|$)/iu,
        "Public wide-schema evidence must not expose random acceptance paths."
      );
      mkdirSync(outputDirectory, { recursive: true });
      recordAcceptanceProgress("verify:screenshots:wide-schema:capture");
      await clearPackagedProductSceneTransientUi(page);
      await captureWorkbenchScreenshot(page, path.resolve(outputDirectory, `${editor}-column-search-wide-dark.png`));
      await search.press("Escape");
      assertExactBytes(
        readFileSync(fixture.fsPath),
        Buffer.from(source, "utf8"),
        "The wide-schema showcase must preserve its source bytes."
      );
    } finally {
      try {
        if (sessionId && testing.diagnostics().sessionCount > 0) {
          await vscode.commands.executeCommand("workbench.action.closeAllEditors");
          await waitFor(
            () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
            15_000,
            "the wide-schema showcase session to close"
          );
        }
      } finally {
        await workbench.update("colorTheme", originalTheme, vscode.ConfigurationTarget.Global);
        await windowConfiguration.update("zoomLevel", originalZoom, vscode.ConfigurationTarget.Global);
        await page.setViewportSize(originalViewport);
      }
    }
  }

  function contributedProductSceneTheme(editor: string, uiTheme: string, fallback: string): string {
    const themes = vscode.extensions.all.flatMap(
      (extension) =>
        (extension.packageJSON.contributes?.themes ?? []) as Array<{
          id?: string;
          label?: string;
          uiTheme?: string;
        }>
    );
    const candidates = themes.filter((theme) => theme.uiTheme === uiTheme);
    if (editor === "cursor") {
      const cursorTheme = candidates.find((theme) =>
        uiTheme === "vs-dark"
          ? theme.label === "Cursor Dark"
          : uiTheme === "vs"
            ? theme.label === "Cursor Light"
            : theme.label === "Cursor Dark High Contrast"
      );
      if (cursorTheme) return cursorTheme.id ?? cursorTheme.label ?? fallback;
    }
    const preferred = candidates.find((theme) => /default|modern/i.test(theme.label ?? theme.id ?? ""));
    return preferred?.id ?? preferred?.label ?? candidates[0]?.id ?? candidates[0]?.label ?? fallback;
  }

  async function fitPackagedProductSceneGrid(
    testing: TestApi,
    workbench: Page,
    sessionId: string,
    selectedColumnId: string
  ): Promise<void> {
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId, "Product-scene grid fitting requires the exact active session.");
    assert.ok(active, "Product-scene grid fitting requires one active dataframe session.");
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Product-scene grid fitting requires the exact production renderer.");
    const dimensions = await app.locator('[data-testid="data-grid-scroller"]').evaluate((scroller) => {
      const rowHeader = scroller.querySelector("th.rowHeader");
      if (!rowHeader) throw new Error("The product-scene row header is unavailable.");
      const drawer = scroller.ownerDocument.querySelector(
        '#openwrangler-insights-panel[aria-label="Inspector and filters"]'
      );
      const scrollerBounds = scroller.getBoundingClientRect();
      const scrollerLeft = scrollerBounds.left + scroller.clientLeft;
      const scrollerRight = scrollerLeft + scroller.clientWidth;
      const drawerBounds = drawer?.getBoundingClientRect();
      const visibleRight =
        drawerBounds && drawerBounds.width > 0 && drawerBounds.left > scrollerLeft && drawerBounds.left < scrollerRight
          ? drawerBounds.left
          : scrollerRight;
      return {
        visibleWidth: visibleRight - scrollerLeft,
        rowHeaderWidth: rowHeader.getBoundingClientRect().width
      };
    });
    const available = Math.floor(dimensions.visibleWidth - dimensions.rowHeaderWidth);
    assert.ok(
      available >= 510,
      `The 1440-pixel product viewport must fit three complete featured columns (got available=${available}).`
    );
    const orderWidth = Math.max(160, Math.floor(available * 0.28));
    const marketWidth = Math.max(150, Math.floor(available * 0.28));
    const revenueWidth = available - orderWidth - marketWidth;
    assert.ok(revenueWidth >= 200, "The product viewport must retain a readable revenue profile column.");
    const widthsByName = {
      order_id: orderWidth,
      market: marketWidth,
      revenue: revenueWidth
    } as const;
    let columnWidths = new Map(
      active.metadata.schema
        .filter((column) => column.name in widthsByName)
        .map((column) => [column.id, widthsByName[column.name as keyof typeof widthsByName]] as const)
    );
    await testing.updateViewState(sessionId, {
      ...active.viewState,
      columnWidths,
      selectedColumnId,
      viewport: { firstVisibleRow: 0, scrollLeft: 0 }
    });
    assert.equal(
      await testing.synchronizePanel(sessionId),
      true,
      "The fitted product grid must synchronize with its exact renderer."
    );
    const revenue = columnReference(active.metadata, "revenue");
    const trailingGap = await app.evaluate((root, columnName) => {
      type ProductSceneElement = {
        readonly clientLeft: number;
        readonly clientWidth: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; right: number; width: number };
        querySelector(selector: string): ProductSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<ProductSceneElement>;
      };
      const appRoot = root as unknown as ProductSceneElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const drawer = appRoot.querySelector('#openwrangler-insights-panel[aria-label="Inspector and filters"]');
      const header = Array.from(appRoot.querySelectorAll("th[data-column]")).find(
        (candidate) => candidate.getAttribute("data-column") === columnName
      );
      if (!scroller || !header) throw new Error("The product-scene grid fit geometry is incomplete.");
      const scrollerBounds = scroller.getBoundingClientRect();
      const scrollerLeft = scrollerBounds.left + scroller.clientLeft;
      const scrollerRight = scrollerLeft + scroller.clientWidth;
      const drawerBounds = drawer?.getBoundingClientRect();
      const visibleRight =
        drawerBounds && drawerBounds.width > 0 && drawerBounds.left > scrollerLeft && drawerBounds.left < scrollerRight
          ? drawerBounds.left
          : scrollerRight;
      return visibleRight - header.getBoundingClientRect().right;
    }, revenue.name);
    if (Math.abs(trailingGap) > 1) {
      const adjusted = (columnWidths.get(revenue.id) ?? revenueWidth) + Math.floor(trailingGap);
      assert.ok(adjusted >= 200 && adjusted <= 640, "The fitted revenue column must remain readable.");
      columnWidths = new Map([...columnWidths, [revenue.id, adjusted]]);
      await testing.updateViewState(sessionId, {
        ...testing.activeSession()!.viewState,
        columnWidths,
        selectedColumnId,
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      });
      assert.equal(
        await testing.synchronizePanel(sessionId),
        true,
        "The final product grid width adjustment must synchronize with its exact renderer."
      );
    }
  }

  async function revealPackagedProductSceneColumn(
    testing: TestApi,
    workbench: Page,
    sessionId: string,
    columnName: string
  ): Promise<void> {
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId, "Product-scene column reveal requires the exact active session.");
    assert.ok(active, "Product-scene column reveal requires one active dataframe session.");
    const column = columnReference(active.metadata, columnName);
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Product-scene column reveal requires the exact production renderer.");
    const search = app.getByRole("combobox", { name: "Column", exact: true });
    const escapedColumnName = columnName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    await search.fill(columnName);
    await app
      .getByRole("option", { name: new RegExp(`^${escapedColumnName},`, "u") })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    await search.press("Enter");
    await waitFor(
      () =>
        testing.activeSession()?.viewState.selectedColumnId === column.id &&
        (testing.activeSession()?.viewState.viewport.scrollLeft ?? 0) > 0,
      10_000,
      `column search to reveal ${columnName} for the packaged product scene`
    );
  }

  async function fitPackagedUppercasePlanGrid(testing: TestApi, workbench: Page, sessionId: string): Promise<void> {
    await revealPackagedProductSceneColumn(testing, workbench, sessionId, "market_upper");
    let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    let app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The uppercase-plan grid fit requires the exact production renderer.");
    const dimensions = await app.locator('[data-testid="data-grid-scroller"]').evaluate((scroller) => {
      const rowHeader = scroller.querySelector("th.rowHeader");
      if (!rowHeader) throw new Error("The uppercase-plan row header is unavailable.");
      return {
        clientWidth: scroller.clientWidth,
        rowHeaderWidth: rowHeader.getBoundingClientRect().width
      };
    });
    const available = Math.floor(dimensions.clientWidth - dimensions.rowHeaderWidth);
    assert.ok(available >= 840, "The uppercase-plan viewport must fit five complete comparison columns.");
    const names = ["gross_margin", "priority", "renewal_date", "account_note", "market_upper"] as const;
    const widths = [
      Math.max(140, Math.floor(available * 0.16)),
      Math.max(140, Math.floor(available * 0.16)),
      Math.floor(available * 0.19),
      Math.floor(available * 0.27)
    ];
    widths.push(available - widths.reduce((sum, width) => sum + width, 0));
    assert.ok(
      widths.every((width) => width >= 140),
      "Every uppercase-plan comparison column must remain readable."
    );
    const current = testing.activeSession();
    assert.equal(current?.sessionId, sessionId);
    assert.ok(current, "The uppercase-plan grid fit requires one active dataframe session.");
    const marketUpper = columnReference(current.metadata, "market_upper");
    let columnWidths = new Map([
      ...current.viewState.columnWidths,
      ...names.map((name, index) => [columnReference(current.metadata, name).id, widths[index]!] as const)
    ]);
    await testing.updateViewState(sessionId, {
      ...current.viewState,
      columnWidths,
      selectedColumnId: marketUpper.id
    });
    assert.equal(
      await testing.synchronizePanel(sessionId),
      true,
      "The fitted uppercase-plan grid must synchronize with its exact renderer."
    );
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The uppercase-plan viewport alignment requires the exact production renderer.");
    const alignment = await app.evaluate((root, firstColumnName) => {
      type UppercaseSceneRect = { left: number };
      type UppercaseSceneElement = {
        readonly scrollLeft: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): UppercaseSceneRect & { width: number };
        querySelector(selector: string): UppercaseSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<UppercaseSceneElement>;
      };
      const appRoot = root as unknown as UppercaseSceneElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      const firstHeader = Array.from(appRoot.querySelectorAll("th[data-column]")).find(
        (candidate) => candidate.getAttribute("data-column") === firstColumnName
      );
      if (!scroller || !rowHeader || !firstHeader) {
        throw new Error("The uppercase-plan viewport-alignment geometry is incomplete.");
      }
      const scrollerBounds = scroller.getBoundingClientRect();
      return {
        currentScrollLeft: scroller.scrollLeft,
        offset:
          firstHeader.getBoundingClientRect().left - (scrollerBounds.left + rowHeader.getBoundingClientRect().width)
      };
    }, names[0]);
    const alignedScrollLeft = Math.max(0, Math.round(alignment.currentScrollLeft + alignment.offset));
    await testing.updateViewState(sessionId, {
      ...testing.activeSession()!.viewState,
      columnWidths,
      selectedColumnId: marketUpper.id,
      viewport: {
        ...testing.activeSession()!.viewState.viewport,
        scrollLeft: alignedScrollLeft
      }
    });
    assert.equal(
      await testing.synchronizePanel(sessionId),
      true,
      "The aligned uppercase-plan viewport must synchronize with its exact renderer."
    );
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The final uppercase-plan width adjustment requires the exact production renderer.");
    const trailingGap = await app.evaluate((root, columnName) => {
      type UppercaseSceneElement = {
        readonly clientLeft: number;
        readonly clientWidth: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; right: number };
        querySelector(selector: string): UppercaseSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<UppercaseSceneElement>;
      };
      const appRoot = root as unknown as UppercaseSceneElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const header = Array.from(appRoot.querySelectorAll("th[data-column]")).find(
        (candidate) => candidate.getAttribute("data-column") === columnName
      );
      if (!scroller || !header) throw new Error("The uppercase-plan fit geometry is incomplete.");
      return (
        scroller.getBoundingClientRect().left +
        scroller.clientLeft +
        scroller.clientWidth -
        header.getBoundingClientRect().right
      );
    }, marketUpper.name);
    if (Math.abs(trailingGap) > 1) {
      const adjusted = (columnWidths.get(marketUpper.id) ?? widths.at(-1)!) + Math.floor(trailingGap);
      assert.ok(adjusted >= 140 && adjusted <= 640, "The fitted uppercase output column must remain readable.");
      columnWidths = new Map([...columnWidths, [marketUpper.id, adjusted]]);
      await testing.updateViewState(sessionId, {
        ...testing.activeSession()!.viewState,
        columnWidths,
        selectedColumnId: marketUpper.id
      });
      assert.equal(
        await testing.synchronizePanel(sessionId),
        true,
        "The final uppercase output-column width adjustment must synchronize with its exact renderer."
      );
    }
  }

  async function addPackagedProductSceneSorts(testing: TestApi, workbench: Page, sessionId: string): Promise<void> {
    let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    for (const column of ["market", "revenue"] as const) {
      const app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, `The ${column} product-scene sort requires the exact production renderer.`);
      const search = app.getByRole("combobox", { name: "Column", exact: true });
      await search.fill(column);
      await app
        .getByRole("option", { name: new RegExp(`^${column},`, "u") })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
      await search.press("Enter");
      await waitFor(
        () =>
          testing.activeSession()?.viewState.selectedColumnId ===
          columnReference(testing.activeSession()!.metadata, column).id,
        10_000,
        `column search to reveal ${column} for the product-scene sort`
      );
      target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const frame = target.frame;
      const menu = frame.locator(`th[data-column="${column}"] details.columnMenu`).first();
      await menu.waitFor({ state: "visible", timeout: 10_000 });
      await menu.getByLabel(`Column actions for ${column}`).click();
      await menu.getByRole("button", { name: "Sort descending", exact: true }).click();
      assert.equal(
        await menu.evaluate((element) => element.hasAttribute("open")),
        false,
        `The ${column} quick-sort menu must close before capture.`
      );
      await waitFor(
        () => testing.activeSession()?.viewState.filterModel.sort[0]?.column === column,
        10_000,
        `${column} to become the newest product-scene sort`
      );
      target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    }
    assert.deepEqual(testing.activeSession()?.viewState.filterModel.sort, [
      { column: "revenue", direction: "desc", nulls: "last" },
      { column: "market", direction: "desc", nulls: "last" }
    ]);
  }

  async function fitPackagedPairedCodegenGrid(
    testing: TestApi,
    workbench: Page,
    sessionId: string,
    pairedNames: readonly string[]
  ): Promise<void> {
    await vscode.commands.executeCommand("vscode.setEditorLayout", {
      orientation: 0,
      groups: [{ size: 0.62 }, { size: 0.38 }]
    });
    await workbench.waitForTimeout(300);
    let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    let app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Paired codegen grid fit requires the exact production renderer.");
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId);
    assert.ok(active, "Paired codegen grid fit requires an active dataframe session.");
    const pairedRefs = pairedNames.map((name) => columnReference(active.metadata, name));
    const pairedIds = new Set(pairedRefs.map((ref) => ref.id));
    const columnOrder = [
      ...pairedRefs.map((ref) => ref.id),
      ...active.metadata.schema.filter((column) => !pairedIds.has(column.id)).map((column) => column.id)
    ];
    const selected = pairedRefs.at(-1)!;
    const dimensions = await app.locator('[data-testid="data-grid-scroller"]').evaluate((scroller) => {
      const rowHeader = scroller.querySelector("th.rowHeader");
      if (!rowHeader) throw new Error("Paired codegen row header is unavailable.");
      return {
        clientWidth: scroller.clientWidth,
        rowHeaderWidth: rowHeader.getBoundingClientRect().width
      };
    });
    const available = Math.floor(dimensions.clientWidth - dimensions.rowHeaderWidth);
    const baseWidth = Math.floor(available / pairedRefs.length);
    const remainder = available - baseWidth * pairedRefs.length;
    assert.ok(
      baseWidth >= 130,
      `Paired codegen viewport must fit all ${pairedRefs.length} columns: available=${available}.`
    );
    const columnWidths = new Map(active.viewState.columnWidths);
    for (const [index, ref] of pairedRefs.entries()) {
      columnWidths.set(ref.id, baseWidth + Number(index < remainder));
    }
    await testing.updateViewState(sessionId, {
      ...active.viewState,
      columnOrder,
      columnWidths,
      selectedColumnId: selected.id,
      viewport: { ...active.viewState.viewport, scrollLeft: 0 }
    });
    assert.equal(
      await testing.synchronizePanel(sessionId),
      true,
      "Paired codegen grid must synchronize with its exact renderer."
    );
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Paired codegen grid must retain its renderer after alignment.");
    const widthCorrection = await app.evaluate((root, columnNames) => {
      type ProductSceneElement = {
        readonly clientWidth: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; right: number; width: number };
        querySelector(selector: string): ProductSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<ProductSceneElement>;
      };
      const appRoot = root as unknown as ProductSceneElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      const headers = Array.from(appRoot.querySelectorAll("th[data-column]"));
      const firstHeader = headers.find((header) => header.getAttribute("data-column") === columnNames[0]);
      const lastHeader = headers.find((header) => header.getAttribute("data-column") === columnNames.at(-1));
      if (!scroller || !rowHeader || !firstHeader || !lastHeader) return 0;
      const availableWidth = scroller.clientWidth - rowHeader.getBoundingClientRect().width;
      const columnSpan = lastHeader.getBoundingClientRect().right - firstHeader.getBoundingClientRect().left;
      return availableWidth - columnSpan;
    }, pairedNames);
    if (Math.abs(widthCorrection) > 1) {
      const adjusted = (columnWidths.get(selected.id) ?? baseWidth) + Math.floor(widthCorrection);
      if (adjusted >= 130 && adjusted <= 640) {
        columnWidths.set(selected.id, adjusted);
        await testing.updateViewState(sessionId, {
          ...testing.activeSession()!.viewState,
          columnOrder,
          columnWidths,
          selectedColumnId: selected.id,
          viewport: { ...testing.activeSession()!.viewState.viewport, scrollLeft: 0 }
        });
        await testing.synchronizePanel(sessionId);
        target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
        app = await exactSessionApp(target.frame, sessionId);
        assert.ok(app, "Paired codegen grid must retain its renderer after exact width correction.");
      }
    }
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const texts = await Promise.all(pairedNames.map((name) => app.locator(`th[data-column="${name}"]`).innerText()));
      if (texts.every((text) => !text.includes("Profiling"))) break;
      await workbench.waitForTimeout(100);
    }
  }

  async function fitPackagedWorkflowFormulaDraftGrid(
    testing: TestApi,
    workbench: Page,
    sessionId: string
  ): Promise<void> {
    let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    let app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The Workflow draft fit requires the exact production renderer.");
    const search = app.getByRole("combobox", { name: "Column", exact: true });
    await search.fill("projected_revenue");
    await app
      .getByRole("option", { name: /^projected_revenue,/u })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    await search.press("Enter");
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId, "The Workflow draft fit requires the exact active session.");
    assert.ok(active, "The Workflow draft fit requires one active dataframe session.");
    const projectedRevenue = columnReference(active.metadata, "projected_revenue");
    await waitFor(
      () =>
        testing.activeSession()?.viewState.selectedColumnId === projectedRevenue.id &&
        (testing.activeSession()?.viewState.viewport.scrollLeft ?? 0) > 0,
      10_000,
      "column search to reveal the Workflow draft output"
    );
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The Workflow draft fit must retain the exact production renderer.");
    const dimensions = await app.locator('[data-testid="data-grid-scroller"]').evaluate((scroller) => {
      const rowHeader = scroller.querySelector("th.rowHeader");
      if (!rowHeader) throw new Error("The Workflow draft row header is unavailable.");
      return {
        clientWidth: scroller.clientWidth,
        rowHeaderWidth: rowHeader.getBoundingClientRect().width
      };
    });
    const available = Math.floor(dimensions.clientWidth - dimensions.rowHeaderWidth);
    const wideLayout = available >= 840;
    const names = wideLayout
      ? (["priority", "renewal_date", "account_note", "market_upper", "projected_revenue"] as const)
      : (["account_note", "market_upper", "projected_revenue"] as const);
    const widths = wideLayout
      ? [
          Math.max(140, Math.floor(available * 0.16)),
          Math.floor(available * 0.19),
          Math.floor(available * 0.24),
          Math.floor(available * 0.19)
        ]
      : [];
    if (wideLayout) widths.push(available - widths.reduce((sum, width) => sum + width, 0));
    else {
      const base = Math.floor(available / names.length);
      const remainder = available - base * names.length;
      for (let index = 0; index < names.length; index += 1) widths.push(base + Number(index < remainder));
    }
    assert.ok(
      widths.every((width) => width >= 130),
      wideLayout
        ? "Every Workflow comparison column must remain readable."
        : `The split Workflow viewport must fit three complete comparison columns: ${JSON.stringify(dimensions)} available=${available}.`
    );
    const current = testing.activeSession()!;
    let columnWidths = new Map([
      ...current.viewState.columnWidths,
      ...names.map((name, index) => [columnReference(current.metadata, name).id, widths[index]!] as const)
    ]);
    await testing.updateViewState(sessionId, {
      ...current.viewState,
      columnWidths,
      selectedColumnId: projectedRevenue.id
    });
    assert.equal(
      await testing.synchronizePanel(sessionId),
      true,
      "The fitted Workflow draft grid must synchronize with its exact renderer."
    );
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The final Workflow draft width adjustment requires the exact production renderer.");
    const widthCorrection = await app.evaluate((root, columnNames) => {
      type ProductSceneElement = {
        readonly clientWidth: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; right: number; width: number };
        querySelector(selector: string): ProductSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<ProductSceneElement>;
      };
      const appRoot = root as unknown as ProductSceneElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      const headers = Array.from(appRoot.querySelectorAll("th[data-column]"));
      const firstHeader = headers.find((header) => header.getAttribute("data-column") === columnNames[0]);
      const lastHeader = headers.find((header) => header.getAttribute("data-column") === columnNames.at(-1));
      if (!scroller || !rowHeader || !firstHeader || !lastHeader) {
        throw new Error("The Workflow draft fit geometry is incomplete.");
      }
      const availableWidth = scroller.clientWidth - rowHeader.getBoundingClientRect().width;
      const columnSpan = lastHeader.getBoundingClientRect().right - firstHeader.getBoundingClientRect().left;
      return availableWidth - columnSpan;
    }, names);
    if (Math.abs(widthCorrection) > 1) {
      const adjusted = (columnWidths.get(projectedRevenue.id) ?? widths.at(-1)!) + Math.floor(widthCorrection);
      assert.ok(adjusted >= 130 && adjusted <= 640, "The fitted Workflow output column must remain readable.");
      columnWidths = new Map([...columnWidths, [projectedRevenue.id, adjusted]]);
      await testing.updateViewState(sessionId, {
        ...testing.activeSession()!.viewState,
        columnWidths,
        selectedColumnId: projectedRevenue.id
      });
      assert.equal(
        await testing.synchronizePanel(sessionId),
        true,
        "The final Workflow output-column width adjustment must synchronize with its exact renderer."
      );
    }
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The Workflow draft viewport alignment requires the exact production renderer.");
    const alignment = await app.evaluate((root, firstColumnName) => {
      type ProductSceneRect = { left: number; right: number };
      type ProductSceneElement = {
        readonly scrollLeft: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): ProductSceneRect;
        querySelector(selector: string): ProductSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<ProductSceneElement>;
      };
      const appRoot = root as unknown as ProductSceneElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      const firstHeader = Array.from(appRoot.querySelectorAll("th[data-column]")).find(
        (candidate) => candidate.getAttribute("data-column") === firstColumnName
      );
      if (!scroller || !rowHeader || !firstHeader) {
        throw new Error("The Workflow draft viewport-alignment geometry is incomplete.");
      }
      const firstBounds = firstHeader.getBoundingClientRect();
      return {
        currentScrollLeft: scroller.scrollLeft,
        offset: firstBounds.left - rowHeader.getBoundingClientRect().right
      };
    }, names[0]);
    const alignedScrollLeft = Math.max(0, Math.round(alignment.currentScrollLeft + alignment.offset));
    await testing.updateViewState(sessionId, {
      ...testing.activeSession()!.viewState,
      columnWidths,
      selectedColumnId: projectedRevenue.id,
      viewport: {
        ...testing.activeSession()!.viewState.viewport,
        scrollLeft: alignedScrollLeft
      }
    });
    assert.equal(
      await testing.synchronizePanel(sessionId),
      true,
      "The aligned Workflow draft viewport must synchronize with its exact renderer."
    );
  }

  async function fitPackagedSidebarOverviewGrid(testing: TestApi, workbench: Page, sessionId: string): Promise<void> {
    let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    let app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The native-view overview grid fit requires the exact production renderer.");
    const active = testing.activeSession();
    assert.equal(active?.sessionId, sessionId);
    assert.ok(active, "The native-view overview requires one active dataframe session.");
    const names = ["account_note", "market_upper", "projected_revenue"] as const;
    const selected = columnReference(active.metadata, "projected_revenue");
    const search = app.getByRole("combobox", { name: "Column", exact: true });
    await search.fill(selected.name);
    await app
      .getByRole("option", { name: /^projected_revenue,/u })
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    await search.press("Enter");
    await waitFor(
      () => testing.activeSession()?.viewState.selectedColumnId === selected.id,
      10_000,
      "column search to reveal the overview's computed output"
    );
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The native-view overview must retain its renderer after column navigation.");
    const dimensions = await app.locator('[data-testid="data-grid-scroller"]').evaluate((scroller) => {
      const rowHeader = scroller.querySelector("th.rowHeader");
      if (!rowHeader) throw new Error("The native-view overview row header is unavailable.");
      return {
        clientWidth: scroller.clientWidth,
        rowHeaderWidth: rowHeader.getBoundingClientRect().width
      };
    });
    const available = Math.floor(dimensions.clientWidth - dimensions.rowHeaderWidth);
    assert.ok(available >= 390, "The native-view overview must fit three complete workflow columns.");
    const widths = available >= 600 ? [Math.floor(available * 0.4), Math.floor(available * 0.27)] : [];
    if (available >= 600) widths.push(available - widths.reduce((sum, width) => sum + width, 0));
    else {
      const base = Math.floor(available / 3);
      const remainder = available - base * 3;
      for (let index = 0; index < 3; index += 1) widths.push(base + Number(index < remainder));
    }
    assert.ok(
      widths.every((width) => width >= 130),
      "Every overview column must remain readable."
    );
    let columnWidths = new Map([
      ...testing.activeSession()!.viewState.columnWidths,
      ...names.map(
        (name, index) => [columnReference(testing.activeSession()!.metadata, name).id, widths[index]!] as const
      )
    ]);
    await testing.updateViewState(sessionId, {
      ...testing.activeSession()!.viewState,
      columnWidths,
      selectedColumnId: selected.id
    });
    assert.equal(await testing.synchronizePanel(sessionId), true);
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The native-view overview must retain its renderer while aligning its columns.");
    const alignment = await app.evaluate((root, firstColumnName) => {
      type OverviewElement = {
        readonly scrollLeft: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; width: number };
        querySelector(selector: string): OverviewElement | null;
        querySelectorAll(selector: string): ArrayLike<OverviewElement>;
      };
      const appRoot = root as unknown as OverviewElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      const firstHeader = Array.from(appRoot.querySelectorAll("th[data-column]")).find(
        (candidate) => candidate.getAttribute("data-column") === firstColumnName
      );
      if (!scroller || !rowHeader || !firstHeader) throw new Error("The overview grid alignment is incomplete.");
      return {
        currentScrollLeft: scroller.scrollLeft,
        offset:
          firstHeader.getBoundingClientRect().left -
          (scroller.getBoundingClientRect().left + rowHeader.getBoundingClientRect().width)
      };
    }, names[0]);
    await testing.updateViewState(sessionId, {
      ...testing.activeSession()!.viewState,
      columnWidths,
      selectedColumnId: selected.id,
      viewport: {
        ...testing.activeSession()!.viewState.viewport,
        scrollLeft: Math.max(0, Math.round(alignment.currentScrollLeft + alignment.offset))
      }
    });
    assert.equal(await testing.synchronizePanel(sessionId), true);
    target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "The native-view overview must retain its renderer for its final width adjustment.");
    const trailingGap = await app.evaluate((root, finalColumnName) => {
      type OverviewElement = {
        readonly clientLeft: number;
        readonly clientWidth: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; right: number };
        querySelector(selector: string): OverviewElement | null;
        querySelectorAll(selector: string): ArrayLike<OverviewElement>;
      };
      const appRoot = root as unknown as OverviewElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const finalHeader = Array.from(appRoot.querySelectorAll("th[data-column]")).find(
        (candidate) => candidate.getAttribute("data-column") === finalColumnName
      );
      if (!scroller || !finalHeader) throw new Error("The overview grid width geometry is incomplete.");
      return (
        scroller.getBoundingClientRect().left +
        scroller.clientLeft +
        scroller.clientWidth -
        finalHeader.getBoundingClientRect().right
      );
    }, names.at(-1)!);
    if (Math.abs(trailingGap) > 1) {
      const adjusted = (columnWidths.get(selected.id) ?? widths.at(-1)!) + Math.floor(trailingGap);
      assert.ok(adjusted >= 130 && adjusted <= 640, "The overview's computed output must remain readable.");
      columnWidths = new Map([...columnWidths, [selected.id, adjusted]]);
      await testing.updateViewState(sessionId, {
        ...testing.activeSession()!.viewState,
        columnWidths,
        selectedColumnId: selected.id
      });
      assert.equal(await testing.synchronizePanel(sessionId), true);
    }
  }

  async function assertPackagedSidebarOverviewScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    sidebar: Locator
  ): Promise<void> {
    const operations = sidebar.getByRole("tree", { name: /Operations/u }).first();
    const summary = sidebar.getByRole("tree", { name: /Summary/u }).first();
    const filters = sidebar.getByRole("tree", { name: /Filters\s*\/\s*Sorts/u }).first();
    const steps = sidebar.getByRole("tree", { name: /Cleaning Steps/u }).first();
    await operations.getByRole("treeitem", { name: /^Sort rows/u }).waitFor({ state: "visible", timeout: 10_000 });
    for (const expected of [
      /orders\.csv, Python · Polars · editing/iu,
      /Shape, 100,000 × 17/u,
      /Selected column, projected_revenue/u,
      /^Missing cells, (?!Profiling)/u,
      /^Duplicate rows, (?!Profiling)/u
    ]) {
      await summary.getByRole("treeitem", { name: expected }).waitFor({ state: "visible", timeout: 10_000 });
    }
    await filters
      .getByRole("treeitem", { name: /^revenue, Priority 1 · Descending · nulls last/u })
      .waitFor({ state: "visible", timeout: 10_000 });
    await filters
      .getByRole("treeitem", { name: /^market, Priority 2 · Descending · nulls last/u })
      .waitFor({ state: "visible", timeout: 10_000 });
    for (const expected of [/Current view/u, /1\. Uppercase/u, /Draft · Formula column/u]) {
      await steps.getByRole("treeitem", { name: expected }).first().waitFor({ state: "visible", timeout: 10_000 });
    }
    await assertPackagedProductSidebarGeometry(sidebar);
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Native-view overview geometry requires the exact production renderer.");
    await assertPackagedProductToolbarIdentity(app);
    await app.getByRole("region", { name: "Draft review" }).waitFor({ state: "visible", timeout: 10_000 });
    const geometry = await measurePackagedOverviewGrid(app);
    assert.deepEqual(geometry.partialHeaders, []);
    assert.deepEqual(geometry.clippedTitles, []);
    assert.deepEqual(geometry.visibleColumns, ["account_note", "market_upper", "projected_revenue"]);
    assert.equal(await workbench.locator(".part.panel:visible").count(), 0);
    assert.equal(await generatedCodeTab(workbench).count(), 0);
    assert.equal(await workbench.locator(".monaco-editor:visible").count(), 0);
  }

  async function assertPackagedAppliedStepSidebar(
    testing: TestApi,
    sidebar: Locator,
    sessionId: string,
    stepId: string
  ): Promise<void> {
    assert.equal(testing.activeSession()?.sessionId, sessionId);
    assert.equal(testing.activeSession()?.stepInspection?.stepId, stepId);
    const filters = sidebar.getByRole("tree", { name: /Filters\s*\/\s*Sorts/u }).first();
    const steps = sidebar.getByRole("tree", { name: /Cleaning Steps/u }).first();
    await filters
      .getByRole("treeitem", { name: /Filters and sorts paused, Inspecting an applied step/u })
      .waitFor({ state: "visible", timeout: 10_000 });
    for (const expected of [
      /Current view/u,
      /1\. Uppercase/u,
      /^2\. Formula column, Output at this step: projected_revenue · Selected · latest applied step$/u
    ]) {
      await steps.getByRole("treeitem", { name: expected }).first().waitFor({ state: "visible", timeout: 10_000 });
    }
    await assertPackagedProductSidebarGeometry(sidebar);
  }

  async function assertPackagedAppliedStepInspectionScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    stepId: string,
    codePreview: Locator
  ): Promise<void> {
    assert.equal(testing.activeSession()?.sessionId, sessionId);
    assert.equal(testing.activeSession()?.stepInspection?.stepId, stepId);
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Applied-step inspection geometry requires the exact production renderer.");
    await assertPackagedProductToolbarIdentity(app);
    const inspection = app.getByRole("region", { name: "Selected applied-step inspection" });
    await waitForLocatorText(
      inspection,
      (text) => text.includes("Inspecting Formula column") && !text.includes("Loading Formula column"),
      30_000,
      "the applied-step inspection projection to settle"
    );
    await inspection.getByText("+1 columns", { exact: true }).waitFor({ state: "visible" });
    await inspection.getByRole("button", { name: "Show confirmed data", exact: true }).waitFor({ state: "visible" });
    await inspection.getByRole("button", { name: "Edit step", exact: true }).waitFor({ state: "visible" });
    await inspection.getByRole("button", { name: "Delete step", exact: true }).waitFor({ state: "visible" });
    await app.getByRole("button", { name: "Edit latest", exact: true }).waitFor({ state: "visible" });
    await app.getByRole("button", { name: "Undo", exact: true }).waitFor({ state: "visible" });
    const geometry = await measurePackagedOverviewGrid(app);
    assert.deepEqual(geometry.partialHeaders, []);
    assert.deepEqual(geometry.clippedTitles, []);
    assert.deepEqual(geometry.visibleColumns, ["market", "market_upper", "revenue", "projected_revenue"]);
    assert.ok(geometry.completeVisibleRows > 0, "Inspection must retain complete visible data rows beside its code.");
    assert.equal(await workbench.locator(".part.panel:visible").count(), 0);
    await generatedCodeTab(workbench).waitFor({ state: "visible", timeout: 10_000 });
    const codeBounds = await codePreview.boundingBox();
    assert.ok(codeBounds && codeBounds.width > 0 && codeBounds.height > 0, "Inspected code must remain visible.");
    const viewport = await workbench.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerWidth: number; innerHeight: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    assert.ok(codeBounds.x >= -1 && codeBounds.y >= -1);
    assert.ok(codeBounds.x + codeBounds.width <= viewport.width + 1);
    assert.ok(codeBounds.y + codeBounds.height <= viewport.height + 1);
    assert.equal(testing.activeSession()?.sessionId, sessionId);
    assert.equal(testing.activeSession()?.stepInspection?.stepId, stepId);
  }

  async function assertPackagedProductToolbarIdentity(app: Locator): Promise<void> {
    const identity = app.locator(".toolbarIdentity");
    await identity.waitFor({ state: "visible", timeout: 10_000 });
    const measurement = await identity.evaluate((root) => {
      const title = root.querySelector("strong");
      const shape = root.querySelector("span");
      if (!title || !shape) throw new Error("The product-scene toolbar identity is incomplete.");
      return {
        title: title.textContent?.trim() ?? "",
        shape: shape.textContent?.trim() ?? "",
        titleClipped: title.scrollWidth > title.clientWidth + 1,
        shapeClipped: shape.scrollWidth > shape.clientWidth + 1
      };
    });
    assert.equal(measurement.title, "orders.csv");
    assert.equal(measurement.shape, "100,000 × 17");
    assert.equal(measurement.titleClipped, false, "The public product screenshot must show the complete source title.");
    assert.equal(
      measurement.shapeClipped,
      false,
      "The public product screenshot must show the complete dataset shape."
    );
  }

  async function measurePackagedOverviewGrid(app: Locator): Promise<{
    partialHeaders: string[];
    clippedTitles: string[];
    visibleColumns: string[];
    completeVisibleRows: number;
  }> {
    return app.evaluate((root) => {
      type OverviewElement = {
        readonly clientWidth: number;
        readonly clientHeight: number;
        readonly clientLeft: number;
        readonly clientTop: number;
        readonly scrollWidth: number;
        readonly ownerDocument: { readonly defaultView: { readonly innerWidth: number; readonly innerHeight: number } };
        getAttribute(name: string): string | null;
        getBoundingClientRect(): { left: number; right: number; top: number; bottom: number; height: number };
        querySelector(selector: string): OverviewElement | null;
        querySelectorAll(selector: string): ArrayLike<OverviewElement>;
      };
      const appRoot = root as unknown as OverviewElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const rowHeader = scroller?.querySelector("th.rowHeader");
      if (!scroller || !rowHeader) throw new Error("The overview grid geometry is incomplete.");
      const bounds = scroller.getBoundingClientRect();
      const dataLeft = rowHeader.getBoundingClientRect().right;
      const scrollerRight = bounds.left + scroller.clientLeft + scroller.clientWidth;
      const visible = Array.from(appRoot.querySelectorAll("th[data-column]")).filter((header) => {
        const headerBounds = header.getBoundingClientRect();
        return headerBounds.right > dataLeft + 1 && headerBounds.left < scrollerRight - 1;
      });
      const appBounds = appRoot.getBoundingClientRect();
      const viewport = appRoot.ownerDocument.defaultView;
      const scrollerTop = bounds.top + scroller.clientTop;
      const appTop = appBounds.top + appRoot.clientTop;
      const scrollerLeft = bounds.left + scroller.clientLeft;
      const appLeft = appBounds.left + appRoot.clientLeft;
      // Sticky cells, rather than the scrolling thead box, cover the first rows.
      const visibleTop = Math.max(
        0,
        scrollerTop,
        appTop,
        rowHeader.getBoundingClientRect().bottom,
        ...visible.map((header) => header.getBoundingClientRect().bottom)
      );
      const visibleBottom = Math.min(
        viewport.innerHeight,
        scrollerTop + scroller.clientHeight,
        appTop + appRoot.clientHeight
      );
      const visibleLeft = Math.max(0, scrollerLeft, appLeft, dataLeft);
      const visibleRight = Math.min(
        viewport.innerWidth,
        scrollerLeft + scroller.clientWidth,
        appLeft + appRoot.clientWidth
      );
      return {
        completeVisibleRows: Array.from(scroller.querySelectorAll("tbody tr[aria-rowindex]")).filter((row) => {
          const rowBounds = row.getBoundingClientRect();
          return (
            visibleRight > visibleLeft &&
            visibleBottom > visibleTop &&
            rowBounds.height > 0 &&
            rowBounds.top >= visibleTop - 1 &&
            rowBounds.bottom <= visibleBottom + 1
          );
        }).length,
        partialHeaders: visible
          .filter((header) => {
            const headerBounds = header.getBoundingClientRect();
            return headerBounds.left < dataLeft - 1 || headerBounds.right > scrollerRight + 1;
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        clippedTitles: visible
          .filter((header) => {
            const title = header.querySelector(".columnTitle");
            return Boolean(title && title.scrollWidth > title.clientWidth + 1);
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        visibleColumns: visible.map((header) => header.getAttribute("data-column") ?? "")
      };
    });
  }

  async function assertPackagedExploreScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    sidebar: Locator
  ): Promise<void> {
    const summaryTree = sidebar.getByRole("tree", { name: /Summary/u }).first();
    const operationsTree = sidebar.getByRole("tree", { name: /Operations/u }).first();
    const filtersTree = sidebar.getByRole("tree", { name: /Filters\s*\/\s*Sorts/u }).first();
    const stepsTree = sidebar.getByRole("tree", { name: /Cleaning Steps/u }).first();
    await operationsTree.getByRole("treeitem").first().waitFor({ state: "visible", timeout: 10_000 });
    await filtersTree.getByRole("treeitem", { name: /No filters or sorts/u }).waitFor({
      state: "visible",
      timeout: 10_000
    });
    await stepsTree.getByRole("treeitem", { name: /Current view/u }).waitFor({
      state: "visible",
      timeout: 10_000
    });
    await summaryTree.waitFor({ state: "visible", timeout: 10_000 });
    for (const expected of [
      /orders\.csv, Python · Polars · editing/iu,
      /Shape, 100,000 × 15/u,
      /Columns, 15/u,
      /Selected column, revenue/u,
      /^Missing cells, (?!Profiling)/u,
      /^Duplicate rows, (?!Profiling)/u
    ]) {
      await summaryTree.getByRole("treeitem", { name: expected }).waitFor({ state: "visible", timeout: 10_000 });
    }
    await assertPackagedProductSidebarGeometry(sidebar);
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Explore geometry requires the exact production renderer.");
    const measurement = await app.evaluate((root) => {
      type ProductSceneRect = { left: number; right: number; width: number };
      type ProductSceneElement = {
        readonly clientLeft: number;
        readonly clientWidth: number;
        readonly scrollLeft: number;
        readonly scrollWidth: number;
        readonly textContent: string | null;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): ProductSceneRect;
        querySelector(selector: string): ProductSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<ProductSceneElement>;
      };
      const appRoot = root as unknown as ProductSceneElement;
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const drawer = appRoot.querySelector('#openwrangler-insights-panel[aria-label="Inspector and filters"]');
      const layout = appRoot.querySelector(".layout");
      const sourceLabel = appRoot.querySelector(".toolbarIdentity strong");
      const shapeLabel = appRoot.querySelector(".toolbarIdentity span");
      const rowHeader = scroller?.querySelector("th.rowHeader");
      if (!scroller || !drawer || !layout || !sourceLabel || !shapeLabel || !rowHeader) {
        throw new Error("The Explore product layout is incomplete.");
      }
      const scrollerBounds = scroller.getBoundingClientRect();
      const scrollerLeft = scrollerBounds.left + scroller.clientLeft;
      const scrollerRight = scrollerLeft + scroller.clientWidth;
      const dataLeft = rowHeader.getBoundingClientRect().right;
      const drawerBounds = drawer.getBoundingClientRect();
      const visibleRight =
        drawerBounds.width > 0 && drawerBounds.left > scrollerLeft && drawerBounds.left < scrollerRight
          ? drawerBounds.left
          : scrollerRight;
      const visibleHeaders = Array.from(appRoot.querySelectorAll("th[data-column]")).filter((header) => {
        const bounds = header.getBoundingClientRect();
        return bounds.right > dataLeft + 1 && bounds.left < visibleRight - 1;
      });
      return {
        layoutOverflow: layout.scrollWidth - layout.clientWidth,
        clippedToolbarIdentity:
          sourceLabel.scrollWidth > sourceLabel.clientWidth + 1 || shapeLabel.scrollWidth > shapeLabel.clientWidth + 1,
        drawerOverflow: drawer.scrollWidth - drawer.clientWidth,
        drawerText: drawer.textContent ?? "",
        gridOverflow: scroller.scrollWidth - scroller.clientWidth,
        gridScrollLeft: scroller.scrollLeft,
        partialHeaders: visibleHeaders
          .filter((header) => {
            const bounds = header.getBoundingClientRect();
            return bounds.left < dataLeft - 1 || bounds.right > visibleRight + 1;
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        clippedTitles: visibleHeaders
          .filter((header) => {
            const title = header.querySelector(".columnTitle");
            return Boolean(title && title.scrollWidth > title.clientWidth + 1);
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        visibleColumns: visibleHeaders.map((header) => header.getAttribute("data-column") ?? "")
      };
    });
    assert.ok(measurement.gridOverflow > 0, "Explore must retain real horizontal grid virtualization.");
    assert.ok(measurement.gridScrollLeft <= 1, "Explore must begin at the first complete grid column.");
    assert.ok(measurement.layoutOverflow <= 1, "Explore must not overflow the production workspace.");
    assert.equal(measurement.clippedToolbarIdentity, false, "Explore must show its complete source name and shape.");
    assert.ok(measurement.drawerOverflow <= 1, "Explore Column profiles must not clip horizontally.");
    assert.deepEqual(measurement.partialHeaders, []);
    assert.deepEqual(measurement.clippedTitles, []);
    assert.deepEqual(measurement.visibleColumns, ["order_id", "market", "revenue"]);
    for (const label of ["Min", "Max", "Mean", "Median", "Distribution", "Counts"]) {
      assert.ok(measurement.drawerText.includes(label), `Explore Column profiles must show ${label}.`);
    }
    assert.equal(
      await workbench.locator(".part.panel:visible").count(),
      0,
      "Explore must keep the native bottom panel closed."
    );
  }

  async function assertPackagedWorkflowSidebar(sidebar: Locator): Promise<void> {
    const filters = sidebar.getByRole("tree", { name: /Filters\s*\/\s*Sorts/u }).first();
    const steps = sidebar.getByRole("tree", { name: /Cleaning Steps/u }).first();
    await filters.getByRole("treeitem", { name: /^revenue, Priority 1 · Descending · nulls last/u }).waitFor({
      state: "visible",
      timeout: 10_000
    });
    await filters.getByRole("treeitem", { name: /^market, Priority 2 · Descending · nulls last/u }).waitFor({
      state: "visible",
      timeout: 10_000
    });
    for (const expected of [/Current view/u, /1\. Uppercase/u, /Draft · Formula column/u]) {
      await steps.getByRole("treeitem", { name: expected }).first().waitFor({ state: "visible", timeout: 10_000 });
    }
    await assertPackagedProductSidebarGeometry(sidebar);
  }

  async function assertPackagedWorkflowScene(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    codePreview: Locator
  ): Promise<void> {
    assert.deepEqual(testing.activeSession()?.viewState.filterModel.sort, [
      { column: "revenue", direction: "desc", nulls: "last" },
      { column: "market", direction: "desc", nulls: "last" }
    ]);
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    const app = await exactSessionApp(target.frame, sessionId);
    assert.ok(app, "Workflow geometry requires the exact production renderer.");
    const review = app.getByRole("region", { name: "Draft review" });
    await review.waitFor({ state: "visible", timeout: 10_000 });
    await review.getByText("Formula column", { exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    await review
      .locator('[aria-label="Data diff summary"]')
      .getByText("+1 column", { exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    await review.getByRole("button", { name: "Discard", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
    await review
      .getByRole("button", { name: "Apply step", exact: true })
      .waitFor({ state: "visible", timeout: 10_000 });
    const active = testing.activeSession();
    assert.ok(active, "The Workflow scene requires the exact active dataframe session.");
    assert.equal(active?.metadata.steps.length, 1);
    assert.equal(active?.metadata.steps[0]?.kind, "upperText");
    const draft = active?.metadata.draftStep;
    assert.equal(draft?.kind, "formula");
    if (!draft || draft.kind !== "formula") throw new Error("The Workflow scene requires one numeric formula draft.");
    assert.deepEqual(draft.params, {
      leftColumn: columnReference(active.metadata, "revenue"),
      operator: "add",
      value: 500,
      newColumn: "projected_revenue"
    });
    const measurement = await app.evaluate((root) => {
      type ProductSceneRect = {
        bottom: number;
        height: number;
        left: number;
        right: number;
        top: number;
        width: number;
      };
      type ProductSceneElement = {
        readonly clientLeft: number;
        readonly clientWidth: number;
        readonly scrollLeft: number;
        readonly scrollWidth: number;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): ProductSceneRect;
        querySelector(selector: string): ProductSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<ProductSceneElement>;
      };
      const appRoot = root as unknown as ProductSceneElement;
      const layout = appRoot.querySelector(".layout");
      const review = appRoot.querySelector('.draftReview[aria-label="Draft review"]');
      const scroller = appRoot.querySelector('[data-testid="data-grid-scroller"]');
      const grid = scroller?.querySelector('[role="grid"]');
      const sourceLabel = appRoot.querySelector(".toolbarIdentity strong");
      const shapeLabel = appRoot.querySelector(".toolbarIdentity span");
      const rowHeader = scroller?.querySelector("th.rowHeader");
      if (!layout || !review || !scroller || !grid || !sourceLabel || !shapeLabel || !rowHeader) {
        throw new Error("The Workflow product layout is incomplete.");
      }
      const scrollerBounds = scroller.getBoundingClientRect();
      const scrollerRight = scrollerBounds.left + scroller.clientLeft + scroller.clientWidth;
      const dataLeft = rowHeader.getBoundingClientRect().right;
      const visibleHeaders = Array.from(appRoot.querySelectorAll("th[data-column]")).filter((header) => {
        const bounds = header.getBoundingClientRect();
        return bounds.right > dataLeft + 1 && bounds.left < scrollerRight - 1;
      });
      return {
        layoutOverflow: layout.scrollWidth - layout.clientWidth,
        clippedToolbarIdentity:
          sourceLabel.scrollWidth > sourceLabel.clientWidth + 1 || shapeLabel.scrollWidth > shapeLabel.clientWidth + 1,
        reviewOverflow: review.scrollWidth - review.clientWidth,
        reviewBounds: review.getBoundingClientRect(),
        appBounds: appRoot.getBoundingClientRect(),
        gridVisible: grid.getBoundingClientRect().height > 0,
        gridScrollLeft: scroller.scrollLeft,
        partialHeaders: visibleHeaders
          .filter((header) => {
            const bounds = header.getBoundingClientRect();
            return bounds.left < dataLeft - 1 || bounds.right > scrollerRight + 1;
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        clippedTitles: visibleHeaders
          .filter((header) => {
            const title = header.querySelector(".columnTitle");
            return Boolean(title && title.scrollWidth > title.clientWidth + 1);
          })
          .map((header) => header.getAttribute("data-column") ?? ""),
        visibleColumns: visibleHeaders.map((header) => header.getAttribute("data-column") ?? "")
      };
    });
    assert.ok(measurement.layoutOverflow <= 1, "Workflow must not overflow the production workspace.");
    assert.equal(measurement.clippedToolbarIdentity, false, "Workflow must show its complete source name and shape.");
    assert.ok(measurement.reviewOverflow <= 1, "Workflow Draft review must not clip controls or diff labels.");
    assert.ok(measurement.reviewBounds.left >= measurement.appBounds.left - 1);
    assert.ok(measurement.reviewBounds.right <= measurement.appBounds.right + 1);
    assert.equal(measurement.gridVisible, true);
    assert.deepEqual(measurement.partialHeaders, []);
    assert.deepEqual(measurement.clippedTitles, []);
    assert.deepEqual(measurement.visibleColumns, ["market", "market_upper", "revenue", "projected_revenue"]);
    const code = await revealCodePreviewText(codePreview, "pl.col('revenue') + 500");
    assert.equal(code, active.code, "Workflow capture must expose the exact current draft code.");
    assert.match(code, /import polars as pl/u);
    assert.match(code, /market_upper/u);
    assert.match(code, /projected_revenue/u);
    assert.match(code, /pl\.col\('revenue'\) \+ 500/u);
    assert.equal(await codePreview.isVisible(), true, "Workflow must keep the generated Polars code visible.");
    const codeBounds = await codePreview.boundingBox();
    assert.ok(
      codeBounds && codeBounds.width > 0 && codeBounds.height > 0,
      "Workflow Code Preview must remain legible."
    );
    await generatedCodeTab(workbench).waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await generatedCodeTab(workbench).count(),
      1,
      "Workflow must keep its native Generated Code.py editor tab open."
    );
  }

  async function assertPackagedProductSidebarGeometry(sidebar: Locator): Promise<void> {
    const geometry = await sidebar.evaluate((root) => {
      type ProductSceneRect = { left: number; right: number };
      type ProductSceneElement = {
        readonly clientWidth: number;
        readonly scrollWidth: number;
        readonly textContent: string | null;
        getBoundingClientRect(): ProductSceneRect & { height: number };
        querySelector(selector: string): ProductSceneElement | null;
        querySelectorAll(selector: string): ArrayLike<ProductSceneElement>;
      };
      const sidebarRoot = root as unknown as ProductSceneElement;
      const bounds = sidebarRoot.getBoundingClientRect();
      const headings = Array.from(sidebarRoot.querySelectorAll(".pane-header")).filter(
        (heading) => heading.getBoundingClientRect().height > 0
      );
      const treeLabels = Array.from(
        sidebarRoot.querySelectorAll(".monaco-list-row .label-name, .monaco-list-row .label-description")
      ).filter(
        (label) => label.getBoundingClientRect().height > 0 && Boolean(label.textContent?.replace(/\s+/gu, " ").trim())
      );
      return {
        headingCount: headings.length,
        clippedHeadings: headings
          .filter((heading) => {
            const item = heading.querySelector(".title");
            const itemBounds = item?.getBoundingClientRect();
            return Boolean(
              !item ||
              !itemBounds ||
              item.scrollWidth > item.clientWidth + 1 ||
              itemBounds.left < bounds.left - 1 ||
              itemBounds.right > bounds.right + 1
            );
          })
          .map((heading) => heading.textContent?.replace(/\s+/gu, " ").trim() ?? ""),
        clippedRows: treeLabels
          .filter((label) => {
            const labelBounds = label.getBoundingClientRect();
            return (
              label.scrollWidth > label.clientWidth + 1 ||
              labelBounds.left < bounds.left - 1 ||
              labelBounds.right > bounds.right + 1
            );
          })
          .map((label) => label.textContent?.replace(/\s+/gu, " ").trim() ?? "")
      };
    });
    assert.ok(geometry.headingCount >= 5, "The Open Wrangler sidebar must show all five native view headings.");
    assert.deepEqual(geometry.clippedHeadings, []);
    assert.deepEqual(geometry.clippedRows, []);
  }

  async function clearPackagedProductSceneTransientUi(workbench: Page): Promise<void> {
    const commands = new Set(await vscode.commands.getCommands(true));
    if (commands.has("notifications.clearAll")) await vscode.commands.executeCommand("notifications.clearAll");
    if (commands.has("notifications.hideList")) await vscode.commands.executeCommand("notifications.hideList");
    await workbench.mouse.move(Math.floor(PACKAGED_PRODUCT_VIEWPORT.width * 0.72), 34);
    const transient = workbench.locator(
      ".quick-input-widget:visible, .monaco-dialog-box:visible, .context-view.monaco-menu-container:visible, " +
        ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible, " +
        ".monaco-hover:visible"
    );
    assert.equal(
      await pollAcceptanceCondition(async () => (await transient.count()) === 0, {
        timeoutMs: 3_000,
        intervalMs: 50
      }),
      true,
      "Packaged product-scene capture must not retain transient workbench UI."
    );
  }

  return {
    capturePackagedEditorScreenshots,
    alignPackagedSceneRowBoundary,
    assertPackagedProductSidebarGeometry
  };
}
