import * as assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import { type Frame, type Locator, type Page } from "playwright-core";
import { R_KERNEL_RUNTIME_BINDING } from "../../extension/r/rKernelRuntimeBundle";
import type { ColumnReference, FilterModel, SessionMetadata } from "../../shared/protocol";
import { revealCodePreviewText, waitForCodePreview } from "../extensionHost/codePreview";
import { exactSessionApp } from "../extensionHost/acknowledgedRenderer";
import { RELEASED_JUPYTER_RESTART_RESULT } from "../extensionHost/releasedJupyterNotebookFixture";
import {
  captureNotebookWorkbenchScreenshot,
  captureWorkbenchScreenshot,
  publicMediaPixelRatio
} from "../extensionHost/evidenceSceneCapture";
import { packagedScreenshotFileName } from "../extensionHost/evidenceScenes";
import {
  RELEASED_JUPYTER_R_BINDING_RESULT,
  RELEASED_JUPYTER_R_KERNEL_RESULT,
  RELEASED_JUPYTER_R_MEDIA_RESULT,
  RELEASED_JUPYTER_R_SETUP_RESULT
} from "../extensionHost/releasedDocumentFixtures";
import {
  PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT,
  PACKAGED_PANDAS_NOTEBOOK_OUTPUT,
  PACKAGED_PANDAS_NOTEBOOK_VIEWPORT
} from "../extensionHost/screenshotEvidence";
import type { TestApi } from "../extensionHost/extensionHostTestApi";

export interface NotebookRendererButton {
  readonly page: Page;
  readonly frame: Frame;
  scrollIntoViewIfNeeded(options?: { readonly timeout?: number }): Promise<void>;
  click(options?: { readonly force?: boolean; readonly timeout?: number }): Promise<void>;
  boundingBox(): Promise<{
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null>;
  evaluate<Result>(pageFunction: (element: unknown) => Result | Promise<Result>): Promise<Result>;
  dispose(): Promise<void>;
}

export interface ReleasedJupyterScreenshotsDependencies {
  readonly RELEASED_JUPYTER_R_BINDING_CELL: number;
  readonly RELEASED_JUPYTER_R_KERNEL_CELL: number;
  readonly RELEASED_JUPYTER_R_MEDIA_CELL: number;
  readonly RELEASED_JUPYTER_R_SETUP_CELL: number;
  readonly RELEASED_JUPYTER_R_SHOWCASE_CELL: number;
  readonly WORKBENCH_PLAYWRIGHT_TIMEOUT_MS: number;
  readonly activateReleasedNotebookVariableAction: (
    workbench: Page,
    notebook: vscode.NotebookDocument,
    afterActivation?: () => Promise<void>
  ) => Promise<Locator>;
  readonly assertExactVisibleReleasedNotebookEditor: (
    notebook: vscode.NotebookDocument,
    editor: vscode.NotebookEditor,
    checkpoint: string
  ) => void;
  readonly assertMediaColumnTitlesUnclipped: (
    app: Locator,
    columnNames: readonly string[],
    scene: string
  ) => Promise<void>;
  readonly assertPackagedProductSidebarGeometry: (sidebar: Locator) => Promise<void>;
  readonly assertViewingDuckDbRelationCapabilities: (
    capabilities: SessionMetadata["capabilities"],
    context: string
  ) => void;
  readonly clearReleasedJupyterScreenshotTransientUi: (
    workbench: Page,
    options?: { readonly sendEscape?: boolean }
  ) => Promise<void>;
  readonly closeVisibleWorkbenchPart: (
    workbench: Page,
    selector: string,
    commandCandidates: readonly string[]
  ) => Promise<void>;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly releasedJupyterQuickPickRow: (quickInput: Locator, label: string) => Promise<Locator | undefined>;
  readonly releasedJupyterScreenshotTheme: () => string;
  readonly showExactReleasedNotebook: (notebook: vscode.NotebookDocument) => Promise<vscode.NotebookEditor>;
  readonly waitFor: (
    predicate: () => boolean,
    timeoutMs: number,
    expectation: string,
    diagnostics?: () => string | Promise<string>
  ) => Promise<void>;
  readonly waitForNotebookRendererButton: (
    workbench: Page,
    label: string,
    buttonName?: string
  ) => Promise<NotebookRendererButton>;
  readonly waitForOpenWranglerGridTarget: (
    workbench: Page,
    testing: TestApi,
    expectedSessionId: string,
    expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
  ) => Promise<{ page: Page; frame: Frame }>;
  readonly waitForReleasedJupyterConsent: (
    workbench: Page,
    testing: TestApi
  ) => Promise<{ dialog: Locator; allow: Locator; deny: Locator }>;
}

export function createReleasedJupyterScreenshots(deps: ReleasedJupyterScreenshotsDependencies) {
  const {
    RELEASED_JUPYTER_R_BINDING_CELL,
    RELEASED_JUPYTER_R_KERNEL_CELL,
    RELEASED_JUPYTER_R_MEDIA_CELL,
    RELEASED_JUPYTER_R_SETUP_CELL,
    RELEASED_JUPYTER_R_SHOWCASE_CELL,
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
    activateReleasedNotebookVariableAction,
    assertExactVisibleReleasedNotebookEditor,
    assertMediaColumnTitlesUnclipped,
    assertPackagedProductSidebarGeometry,
    assertViewingDuckDbRelationCapabilities,
    clearReleasedJupyterScreenshotTransientUi,
    closeVisibleWorkbenchPart,
    columnReference,
    recordAcceptanceProgress,
    releasedJupyterQuickPickRow,
    releasedJupyterScreenshotTheme,
    showExactReleasedNotebook,
    waitFor,
    waitForNotebookRendererButton,
    waitForOpenWranglerGridTarget
  } = deps;

  async function prepareReleasedJupyterScreenshotWorkbench(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    editor: vscode.NotebookEditor,
    options: { readonly isolateShowcaseCell?: boolean } = {}
  ): Promise<() => Promise<void>> {
    if (process.platform !== "linux") return async () => {};
    const previousViewport = await workbench.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    const previousThemeKind = vscode.window.activeColorTheme.kind;
    await workbench.setViewportSize(PACKAGED_PANDAS_NOTEBOOK_VIEWPORT);
    const viewport = await workbench.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    assert.deepEqual(
      viewport,
      PACKAGED_PANDAS_NOTEBOOK_VIEWPORT,
      "Notebook README evidence requires the deterministic packaged-editor viewport."
    );

    const workbenchConfiguration = vscode.workspace.getConfiguration("workbench");
    const breadcrumbs = vscode.workspace.getConfiguration("breadcrumbs");
    const windowConfiguration = vscode.workspace.getConfiguration("window");
    const settings = [
      { configuration: windowConfiguration, key: "autoDetectColorScheme" },
      { configuration: windowConfiguration, key: "autoDetectHighContrast" },
      { configuration: windowConfiguration, key: "commandCenter" },
      { configuration: windowConfiguration, key: "title" },
      { configuration: workbenchConfiguration, key: "colorTheme" },
      { configuration: workbenchConfiguration, key: "statusBar.visible" },
      { configuration: breadcrumbs, key: "enabled" }
    ] as const;
    const previousSettings = settings.map(({ configuration, key }) => ({
      configuration,
      key,
      value: configuration.inspect(key)?.globalValue
    }));
    await windowConfiguration.update("autoDetectColorScheme", false, vscode.ConfigurationTarget.Global);
    await windowConfiguration.update("autoDetectHighContrast", false, vscode.ConfigurationTarget.Global);
    await windowConfiguration.update("commandCenter", false, vscode.ConfigurationTarget.Global);
    await windowConfiguration.update(
      "title",
      "${activeEditorShort}${separator}Open Wrangler",
      vscode.ConfigurationTarget.Global
    );
    await workbenchConfiguration.update(
      "colorTheme",
      releasedJupyterScreenshotTheme(),
      vscode.ConfigurationTarget.Global
    );
    await workbenchConfiguration.update("statusBar.visible", false, vscode.ConfigurationTarget.Global);
    await breadcrumbs.update("enabled", false, vscode.ConfigurationTarget.Global);
    await waitFor(
      () => vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark,
      10_000,
      "the dark notebook screenshot theme"
    );

    await closeVisibleWorkbenchPart(workbench, ".part.sidebar", [
      "workbench.action.closeSidebar",
      "workbench.action.toggleSidebarVisibility"
    ]);
    await closeVisibleWorkbenchPart(workbench, ".part.auxiliarybar", [
      "workbench.action.closeAuxiliaryBar",
      "workbench.action.toggleAuxiliaryBar"
    ]);
    await closeVisibleWorkbenchPart(workbench, ".part.panel", [
      "workbench.action.closePanel",
      "workbench.action.togglePanel"
    ]);
    await clearReleasedJupyterScreenshotTransientUi(workbench);
    const visibleEditor = await showExactReleasedNotebook(notebook);
    assert.equal(visibleEditor, editor, "Notebook screenshot preparation must retain the exact originating editor.");
    if (options.isolateShowcaseCell) {
      const requiredCommands = ["notebook.cell.collapseCellInput", "notebook.cell.collapseCellOutput"] as const;
      const commands = new Set(await vscode.commands.getCommands(true));
      for (const command of requiredCommands) {
        assert.ok(commands.has(command), `Notebook screenshot isolation requires the built-in ${command} command.`);
      }
      for (const internalIndex of [0, 3, 4]) {
        const internalCell = new vscode.NotebookRange(internalIndex, internalIndex + 1);
        editor.selection = internalCell;
        editor.selections = [internalCell];
        editor.revealRange(internalCell, vscode.NotebookEditorRevealType.InCenter);
        await waitFor(
          () => editor.visibleRanges.some((visible) => visible.start <= internalIndex && visible.end > internalIndex),
          WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
          `the private notebook cell ${internalIndex} to become visible before it is collapsed`
        );
        await vscode.commands.executeCommand(requiredCommands[0]);
        await vscode.commands.executeCommand(requiredCommands[1]);
      }
    }
    const renderedCell = new vscode.NotebookRange(1, 2);
    editor.selection = renderedCell;
    editor.selections = [renderedCell];
    if (options.isolateShowcaseCell) {
      assertExactVisibleReleasedNotebookEditor(notebook, editor, "before isolating the public notebook showcase cell");
    }
    editor.revealRange(renderedCell, vscode.NotebookEditorRevealType.AtTop);
    await workbench.waitForTimeout(600);
    if (options.isolateShowcaseCell) {
      assert.equal(
        editor.visibleRanges.some((visible) => visible.start <= renderedCell.start && visible.end > renderedCell.start),
        true,
        "The public notebook showcase cell must be visible before its media journey begins."
      );
    }
    return async () => {
      for (const { configuration, key, value } of previousSettings.reverse()) {
        await configuration.update(key, value, vscode.ConfigurationTarget.Global);
      }
      await workbench.setViewportSize(previousViewport);
      await waitFor(
        () => vscode.window.activeColorTheme.kind === previousThemeKind,
        10_000,
        "the notebook workbench to restore its prior color theme"
      );
      await workbench.waitForTimeout(1_000);
    };
  }

  async function prepareReleasedRNotebookScreenshotWorkbench(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    editor: vscode.NotebookEditor
  ): Promise<() => Promise<void>> {
    const restore = await prepareReleasedJupyterScreenshotWorkbench(workbench, notebook, editor);
    try {
      await workbench.setViewportSize(PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT);
      assert.deepEqual(
        await workbench.evaluate(() => {
          const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
          return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
        }),
        PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT,
        "The R notebook Data sources scene requires the standard 1440 by 900 editor viewport."
      );
      const requiredCommands = ["notebook.cell.collapseCellInput", "notebook.cell.collapseCellOutput"] as const;
      const commands = new Set(await vscode.commands.getCommands(true));
      for (const command of requiredCommands) {
        assert.ok(commands.has(command), `R notebook media requires the built-in ${command} command.`);
      }
      for (const privateIndex of [
        RELEASED_JUPYTER_R_KERNEL_CELL,
        RELEASED_JUPYTER_R_SETUP_CELL,
        RELEASED_JUPYTER_R_BINDING_CELL,
        RELEASED_JUPYTER_R_MEDIA_CELL
      ]) {
        const privateCell = new vscode.NotebookRange(privateIndex, privateIndex + 1);
        editor.selection = privateCell;
        editor.selections = [privateCell];
        editor.revealRange(privateCell, vscode.NotebookEditorRevealType.InCenter);
        await vscode.commands.executeCommand(requiredCommands[0]);
        await vscode.commands.executeCommand(requiredCommands[1]);
      }
      const publicCell = new vscode.NotebookRange(
        RELEASED_JUPYTER_R_SHOWCASE_CELL,
        RELEASED_JUPYTER_R_SHOWCASE_CELL + 1
      );
      editor.selection = publicCell;
      editor.selections = [publicCell];
      editor.revealRange(publicCell, vscode.NotebookEditorRevealType.AtTop);
      await waitFor(
        () =>
          editor.visibleRanges.some(
            (visible) =>
              visible.start <= RELEASED_JUPYTER_R_SHOWCASE_CELL && visible.end > RELEASED_JUPYTER_R_SHOWCASE_CELL
          ),
        WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
        "the public R notebook cell to be visible before Data sources capture"
      );
      await workbench.waitForTimeout(600);
      await assertReleasedRPrivateNotebookContentHidden(workbench);
      return restore;
    } catch (error) {
      await restore();
      throw error;
    }
  }

  async function captureReleasedRJupyterOperations(
    workbench: Page,
    sidebar: Locator,
    outputDirectory: string
  ): Promise<void> {
    if (process.platform !== "linux") return;
    assert.equal(
      path.isAbsolute(outputDirectory),
      true,
      "R notebook screenshot output must be one absolute directory."
    );
    const sources = sidebar.getByRole("tree", { name: /Data sources/u }).first();
    const expected = [
      ["orders_frame", "R · data.frame"],
      ["orders_tibble", "R · tibble"],
      ["orders_table", "R · data.table"],
      ["collapse_frame", "R · data.frame"],
      ["collapse_tibble", "R · tibble"],
      ["collapse_table", "R · data.table"]
    ] as const;
    for (const [name, typeLabel] of expected) {
      const row = sources.getByRole("treeitem", { name: new RegExp(`^${name}\\b`, "u") }).first();
      await row.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      const label = (await row.innerText()).replace(/\s+/gu, " ");
      assert.ok(label.includes(typeLabel), `R notebook Data sources must label ${name} as ${typeLabel}.`);
    }
    await assertPackagedProductSidebarGeometry(sidebar);
    await assertReleasedRPrivateNotebookContentHidden(workbench);
    mkdirSync(outputDirectory, { recursive: true });
    recordAcceptanceProgress("jupyter-r:screenshot:operations");
    await captureNotebookWorkbenchScreenshot(
      workbench,
      path.resolve(
        outputDirectory,
        packagedScreenshotFileName(process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor", "notebook-r-operations", "dark")
      )
    );
  }

  async function assertReleasedRPrivateNotebookContentHidden(workbench: Page): Promise<void> {
    const exposed = await workbench.locator("body").evaluate(
      (body, prohibited) => {
        type TextElement = {
          readonly children: ArrayLike<TextElement>;
          readonly textContent: string | null;
          getBoundingClientRect(): { bottom: number; height: number; left: number; top: number; width: number };
        };
        type TextBody = TextElement & { querySelectorAll(selector: string): ArrayLike<TextElement> };
        const page = globalThis as unknown as {
          getComputedStyle(element: TextElement): { display: string; visibility: string };
          innerHeight: number;
          innerWidth: number;
        };
        return Array.from((body as unknown as TextBody).querySelectorAll("*")).flatMap((element) => {
          const marker = prohibited.find((candidate) => element.textContent?.includes(candidate));
          if (!marker) return [];
          if (Array.from(element.children).some((child) => child.textContent?.includes(marker))) return [];
          const style = page.getComputedStyle(element);
          if (style.display === "none" || style.visibility === "hidden") return [];
          const bounds = element.getBoundingClientRect();
          return bounds.width > 0 &&
            bounds.height > 0 &&
            bounds.left < page.innerWidth &&
            bounds.top < page.innerHeight &&
            bounds.bottom > 0
            ? [marker]
            : [];
        });
      },
      [
        RELEASED_JUPYTER_R_KERNEL_RESULT,
        RELEASED_JUPYTER_R_SETUP_RESULT,
        RELEASED_JUPYTER_R_BINDING_RESULT,
        RELEASED_JUPYTER_R_MEDIA_RESULT,
        "orders_frame_before",
        "regional_orders_before",
        R_KERNEL_RUNTIME_BINDING
      ]
    );
    assert.deepEqual(exposed, [], "R notebook media must not expose acceptance markers or private binding probes.");
  }

  async function captureReleasedJupyterPandasPreview(
    workbench: Page,
    rendererButton: NotebookRendererButton,
    outputDirectory: string
  ): Promise<void> {
    if (process.platform !== "linux") return;
    assert.equal(path.isAbsolute(outputDirectory), true, "Notebook screenshot output must be one absolute directory.");
    const preview = await rendererButton.evaluate((element) => {
      type PreviewElement = {
        readonly clientHeight: number;
        readonly clientTop: number;
        readonly clientWidth: number;
        readonly parentElement: PreviewElement | null;
        readonly scrollLeft: number;
        readonly scrollHeight: number;
        readonly scrollWidth: number;
        readonly textContent: string | null;
        closest(selector: string): PreviewElement | null;
        getBoundingClientRect(): {
          bottom: number;
          height: number;
          left: number;
          right: number;
          top: number;
          width: number;
        };
        querySelector(selector: string): PreviewElement | null;
        querySelectorAll(selector: string): ArrayLike<PreviewElement>;
      };
      type PreviewSelectElement = PreviewElement & {
        readonly ownerDocument: {
          readonly defaultView: {
            readonly Event: new (type: string, init: { readonly bubbles: boolean }) => object;
          } | null;
        };
        value: string;
        dispatchEvent(event: object): boolean;
      };
      const button = element as PreviewElement;
      const section = button.closest("section.openwrangler-notebook");
      if (!section) return null;
      const pageSize = section.querySelector(
        'select[aria-label="Rows per notebook preview page"]'
      ) as PreviewSelectElement | null;
      if (!pageSize) return null;
      const EventConstructor = pageSize.ownerDocument.defaultView?.Event;
      if (!EventConstructor) return null;
      // Drive the renderer's real public control so the capture contains an
      // integral page instead of the first sliver of an eleventh table row.
      pageSize.value = "10";
      pageSize.dispatchEvent(new EventConstructor("change", { bubbles: true }));
      const bounds = section.getBoundingClientRect();
      const table = section.querySelector("table");
      const scroller = table?.parentElement;
      if (!table || !scroller) return null;
      const scrollerBounds = scroller.getBoundingClientRect();
      const contentTop = scrollerBounds.top + scroller.clientTop;
      const contentBottom = Math.min(scrollerBounds.bottom, contentTop + scroller.clientHeight);
      const headers = Array.from(table.querySelectorAll("thead th"));
      const bodyRows = Array.from(table.querySelectorAll("tbody tr"));
      const firstRowCells = Array.from(table.querySelectorAll("tbody tr:first-child td"));
      const isPartial = (cell: PreviewElement) => {
        const cellBounds = cell.getBoundingClientRect();
        const intersects = cellBounds.right > scrollerBounds.left + 1 && cellBounds.left < scrollerBounds.right - 1;
        return intersects && (cellBounds.left < scrollerBounds.left - 1 || cellBounds.right > scrollerBounds.right + 1);
      };
      return {
        title: section.querySelector("header > span")?.textContent?.trim() ?? "",
        pageStatus: section.querySelector('[data-testid="inline-preview-page"]')?.textContent?.trim() ?? "",
        headers: headers.map((header) => header.textContent?.trim() ?? ""),
        rows: bodyRows.length,
        pageSize: pageSize.value,
        width: bounds.width,
        height: bounds.height,
        horizontalOverflow: scroller.scrollWidth - scroller.clientWidth,
        verticalOverflow: scroller.scrollHeight - scroller.clientHeight,
        scrollLeft: scroller.scrollLeft,
        partialBodyRows: bodyRows
          .map((row, index) => {
            const rowBounds = row.getBoundingClientRect();
            const visible = rowBounds.bottom > contentTop + 1 && rowBounds.top < contentBottom - 1;
            return visible && (rowBounds.top < contentTop - 1 || rowBounds.bottom > contentBottom + 1) ? index : -1;
          })
          .filter((index) => index >= 0),
        partialHeaderColumns: headers
          .map((header, index) => (isPartial(header) ? index : -1))
          .filter((index) => index >= 0),
        partialBodyColumns: firstRowCells
          .map((cell, index) => (isPartial(cell) ? index : -1))
          .filter((index) => index >= 0),
        visibleHeaderCount: headers.filter((header) => {
          const headerBounds = header.getBoundingClientRect();
          return headerBounds.left >= scrollerBounds.left - 1 && headerBounds.right <= scrollerBounds.right + 1;
        }).length,
        actionText: button.textContent?.trim() ?? "",
        actionClipped:
          button.scrollWidth > button.clientWidth + 1 ||
          button.getBoundingClientRect().left < bounds.left - 1 ||
          button.getBoundingClientRect().right > bounds.right + 1
      };
    });
    assert.ok(preview, "The Pandas notebook action must remain inside its exact rendered preview.");
    const { width, height, horizontalOverflow, verticalOverflow, ...previewDetails } = preview;
    assert.deepEqual(previewDetails, {
      title: "Open Wrangler preview: orders_preview_df (pandas) - 100000 x 12",
      pageStatus: "1-10 of 200 captured · 100,000 total",
      headers: [
        "order_id",
        "market",
        "revenue",
        "fulfilled",
        "order_date",
        "segment",
        "channel",
        "product_family",
        "units",
        "unit_price",
        "discount_pct",
        "gross_margin"
      ],
      rows: 10,
      pageSize: "10",
      scrollLeft: 0,
      partialBodyRows: [],
      partialHeaderColumns: [],
      partialBodyColumns: [],
      visibleHeaderCount: 12,
      actionText: "Open in Open Wrangler",
      actionClipped: false
    });
    assert.ok(
      width > 0 && height > 0,
      `The Pandas notebook preview must be fully laid out: ${JSON.stringify({ width, height })}`
    );
    assert.ok(
      horizontalOverflow <= 1,
      `The Pandas README scene must fit all twelve columns without a partial next-column sliver: ${JSON.stringify({
        horizontalOverflow,
        partialHeaderColumns: preview.partialHeaderColumns,
        partialBodyColumns: preview.partialBodyColumns
      })}`
    );
    assert.ok(
      verticalOverflow <= 1,
      `The Pandas README scene must show only complete table rows: ${JSON.stringify({
        verticalOverflow,
        partialBodyRows: preview.partialBodyRows
      })}`
    );
    await assertReleasedJupyterCaptureInternalMarkerHidden(workbench);
    await clearReleasedJupyterScreenshotTransientUi(workbench);
    mkdirSync(outputDirectory, { recursive: true });
    recordAcceptanceProgress("jupyter-allow:screenshot:pandas");
    const destination = path.resolve(
      outputDirectory,
      packagedScreenshotFileName(process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor", "notebook-pandas", "dark")
    );
    await captureWorkbenchScreenshot(workbench, destination, PACKAGED_PANDAS_NOTEBOOK_OUTPUT.height);
    const screenshot = readFileSync(destination);
    assert.equal(
      screenshot.readUInt32BE(16),
      PACKAGED_PANDAS_NOTEBOOK_OUTPUT.width * publicMediaPixelRatio(),
      "The Pandas README screenshot must retain its dedicated readable width."
    );
    assert.equal(
      screenshot.readUInt32BE(20),
      PACKAGED_PANDAS_NOTEBOOK_OUTPUT.height * publicMediaPixelRatio(),
      "The Pandas README screenshot must retain its dedicated readable height."
    );
  }

  async function captureReleasedJupyterVariablePicker(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    outputDirectory: string
  ): Promise<void> {
    if (process.platform !== "linux") return;
    assert.equal(path.isAbsolute(outputDirectory), true, "Notebook screenshot output must be one absolute directory.");
    const previousViewport = await workbench.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    let picker: Locator | undefined;
    try {
      await workbench.setViewportSize(PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT);
      const previewButton = await waitForNotebookRendererButton(
        workbench,
        "orders_preview_df",
        "Open in Open Wrangler"
      );
      await previewButton.evaluate((element) => {
        (element as { scrollIntoView(options: { block: string }): void }).scrollIntoView({ block: "center" });
      });
      await assertReleasedJupyterCaptureInternalMarkerHidden(workbench);
      await previewButton.dispose();
      recordAcceptanceProgress("jupyter-allow:screenshot:variable-picker");
      picker = await activateReleasedNotebookVariableAction(workbench, notebook);
      const rows = await Promise.all(
        ["pandas_frame", "polars_frame", "duckdb_relation"].map((variableName) =>
          releasedJupyterQuickPickRow(picker!, variableName)
        )
      );
      assert.equal(
        rows.every((row) => row !== undefined),
        true,
        "The notebook-variable gallery picker must expose native Pandas, Polars, and DuckDB values together."
      );
      for (const row of rows) await row!.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      await assertReleasedNotebookVariablePickerGeometry(picker, ["pandas_frame", "polars_frame", "duckdb_relation"]);
      await assertReleasedJupyterCaptureInternalMarkerHidden(workbench);
      mkdirSync(outputDirectory, { recursive: true });
      const destination = path.resolve(
        outputDirectory,
        packagedScreenshotFileName(
          process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor",
          "notebook-variable-picker",
          "dark"
        )
      );
      await captureNotebookWorkbenchScreenshot(workbench, destination);
    } finally {
      if (picker && (await picker.isVisible().catch(() => false))) {
        await picker.locator(".quick-input-box input:visible").first().press("Escape");
        await picker.waitFor({ state: "hidden", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      }
      await workbench.setViewportSize(previousViewport);
    }
  }

  async function assertReleasedJupyterCaptureInternalMarkerHidden(workbench: Page): Promise<void> {
    const internalMarkerVisible = await workbench.locator("body").evaluate((body, marker) => {
      type TextElement = {
        readonly children: ArrayLike<TextElement>;
        readonly textContent: string | null;
        getBoundingClientRect(): {
          bottom: number;
          height: number;
          left: number;
          right: number;
          top: number;
          width: number;
        };
      };
      type TextBody = TextElement & { querySelectorAll(selector: string): ArrayLike<TextElement> };
      const page = globalThis as unknown as {
        getComputedStyle(element: TextElement): { display: string; visibility: string };
        innerHeight: number;
        innerWidth: number;
      };
      return Array.from((body as unknown as TextBody).querySelectorAll("*")).some((element) => {
        if (!element.textContent?.includes(marker)) return false;
        if (Array.from(element.children).some((child) => child.textContent?.includes(marker))) return false;
        const style = page.getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden") return false;
        const bounds = element.getBoundingClientRect();
        return (
          bounds.width > 0 &&
          bounds.height > 0 &&
          bounds.right > 0 &&
          bounds.bottom > 0 &&
          bounds.left < page.innerWidth &&
          bounds.top < page.innerHeight
        );
      });
    }, RELEASED_JUPYTER_RESTART_RESULT);
    assert.equal(
      internalMarkerVisible,
      false,
      "Public notebook screenshots must hide visible internal restart-probe source text."
    );
  }

  async function assertReleasedNotebookVariablePickerGeometry(
    picker: Locator,
    requiredLabels: readonly string[]
  ): Promise<void> {
    const geometry = await picker.evaluate((element) => {
      type PickerRect = { bottom: number; left: number; right: number; top: number };
      type PickerElement = {
        readonly clientWidth: number;
        readonly scrollWidth: number;
        readonly textContent: string | null;
        getAttribute(name: string): string | null;
        getBoundingClientRect(): PickerRect & { height: number; width: number };
        querySelector(selector: string): PickerElement | null;
        querySelectorAll(selector: string): ArrayLike<PickerElement>;
      };
      const root = element as unknown as PickerElement;
      const list = root.querySelector(".quick-input-list .monaco-list");
      if (!list) throw new Error("The notebook-variable picker list viewport is unavailable.");
      const listBounds = list.getBoundingClientRect();
      const options = Array.from(root.querySelectorAll(".quick-input-list [role='option']")).filter((option) => {
        const bounds = option.getBoundingClientRect();
        return bounds.height > 0 && bounds.bottom > listBounds.top + 1 && bounds.top < listBounds.bottom - 1;
      });
      const labels = options.map((option) => {
        const name = option.querySelector(".label-name");
        return name?.textContent?.replace(/\s+/gu, " ").trim() ?? "";
      });
      const partiallyVisible = options
        .filter((option) => {
          const bounds = option.getBoundingClientRect();
          return bounds.top < listBounds.top - 1 || bounds.bottom > listBounds.bottom + 1;
        })
        .map((option) => option.textContent?.replace(/\s+/gu, " ").trim() ?? "");
      const clippedText = options.flatMap((option) =>
        Array.from(option.querySelectorAll(".label-name, .label-description, .quick-input-list-detail"))
          .filter((item) => item.scrollWidth > item.clientWidth + 1)
          .map((item) => item.textContent?.replace(/\s+/gu, " ").trim() ?? "")
      );
      return {
        pickerOverflow: root.scrollWidth - root.clientWidth,
        labels,
        partiallyVisible,
        clippedText
      };
    });
    assert.ok(geometry.pickerOverflow <= 1, "The notebook-variable picker must not overflow horizontally.");
    assert.deepEqual(geometry.partiallyVisible, [], "The notebook-variable capture must show only complete rows.");
    assert.deepEqual(geometry.clippedText, [], "The notebook-variable capture must not clip visible row text.");
    for (const label of requiredLabels) {
      assert.ok(geometry.labels.includes(label), `The notebook-variable capture must visibly include ${label}.`);
    }
  }

  async function captureReleasedJupyterPolarsDraft(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string
  ): Promise<void> {
    if (process.platform !== "linux") return;
    const previousViewport = await workbench.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    const editorConfiguration = vscode.workspace.getConfiguration("editor");
    const previousMinimap = editorConfiguration.inspect("minimap.enabled")?.globalValue;
    const previousStickyScroll = editorConfiguration.inspect("stickyScroll.enabled")?.globalValue;
    const previousWordWrap = editorConfiguration.inspect("wordWrap")?.globalValue;
    await editorConfiguration.update("minimap.enabled", false, vscode.ConfigurationTarget.Global);
    await editorConfiguration.update("stickyScroll.enabled", false, vscode.ConfigurationTarget.Global);
    await editorConfiguration.update("wordWrap", "on", vscode.ConfigurationTarget.Global);
    try {
      await workbench.setViewportSize(PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT);
      assert.deepEqual(
        await workbench.evaluate(() => {
          const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
          return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
        }),
        PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT,
        "The Polars notebook media scene requires the standard 1440 by 900 editor viewport."
      );
      const active = testing.activeSession();
      assert.equal(active?.sessionId, sessionId, "The Polars notebook screenshot requires the exact live session.");
      assert.ok(active, "The Polars notebook screenshot requires one active dataframe session.");
      assert.equal(active.metadata.backend, "polars");
      assert.equal(active.metadata.source.kind, "notebookVariable");
      assert.equal(active.metadata.source.variableName, "polars_frame");
      assert.equal(active.metadata.draftStep?.id, "released-jupyter-double");

      const orderId = columnReference(active.metadata, "order_id");
      const market = columnReference(active.metadata, "market");
      const units = columnReference(active.metadata, "units");
      const doubleUnits = columnReference(active.metadata, "double_units");
      const baselineWidths = new Map(active.metadata.schema.map((column) => [column.id, 230] as const));
      const doubleUnitsPosition = active.metadata.schema.findIndex((column) => column.id === doubleUnits.id);
      assert.ok(doubleUnitsPosition >= 0, "The Polars notebook screenshot requires the draft output column.");
      assert.equal(
        doubleUnitsPosition,
        active.metadata.schema.length - 1,
        "The Polars notebook screenshot requires the computed draft output to remain the final column."
      );
      const visiblePrefix = [orderId, market, units, doubleUnits];
      const visiblePrefixIds = new Set(visiblePrefix.map((column) => column.id));
      const galleryColumnOrder = [
        ...visiblePrefix.map((column) => column.id),
        ...active.metadata.schema.filter((column) => !visiblePrefixIds.has(column.id)).map((column) => column.id)
      ];
      await testing.updateViewState(sessionId, {
        ...active.viewState,
        columnWidths: baselineWidths,
        selectedColumnId: units.id,
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      });
      assert.equal(await testing.synchronizePanel(sessionId), true);
      await closeVisibleWorkbenchPart(workbench, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
      await closeVisibleWorkbenchPart(workbench, ".part.auxiliarybar", [
        "workbench.action.closeAuxiliaryBar",
        "workbench.action.toggleAuxiliaryBar"
      ]);
      await vscode.commands.executeCommand("openWrangler.showCodePreview", { preserveFocus: true });
      await vscode.commands.executeCommand("vscode.setEditorLayout", {
        orientation: 0,
        groups: [{ size: 0.6 }, { size: 0.4 }]
      });
      await workbench.waitForTimeout(300);
      const codePreview = await waitForCodePreview(workbench, "double_units");
      assert.equal(
        await codePreview.count(),
        1,
        "The Polars notebook screenshot must render one native Code Preview editor."
      );
      const codeText = await revealCodePreviewText(codePreview, "double_units");
      assert.equal(codeText, active.code, "The Polars notebook screenshot must retain the exact draft code.");
      assert.ok(codeText.includes("import polars as pl"), "The generated Polars code must include its native import.");
      assert.ok(
        codeText.includes("pl.col('units') * 2"),
        "The generated Polars code must include its native formula expression."
      );
      let target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      let app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "The Polars notebook screenshot requires the exact live Open Wrangler renderer.");
      const backendBadge = app.locator('[data-session-badge="backend"]');
      const modeBadge = app.locator('[data-session-badge="mode"]');
      await backendBadge.waitFor({ state: "visible", timeout: 10_000 });
      await modeBadge.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await backendBadge.innerText()).trim(), "Python · Polars");
      assert.equal((await modeBadge.innerText()).trim().toUpperCase(), "EDITING");
      const toolbarBox = await app.locator(".toolbar").boundingBox();
      const allBadges = app.locator("[data-session-badge]");
      assert.equal(
        await allBadges.count(),
        2,
        "The Polars notebook scene must expose only its mode and backend badges."
      );
      const badgeBoxes = await Promise.all((await allBadges.all()).map((badge) => badge.boundingBox()));
      assert.ok(toolbarBox, "The Polars notebook media scene requires a measurable workbench toolbar.");
      assert.ok(
        badgeBoxes.every(
          (badge) =>
            badge !== null && badge.x >= toolbarBox.x && badge.x + badge.width <= toolbarBox.x + toolbarBox.width + 1
        ),
        "The Polars engine and editing badges must remain fully inside the workbench toolbar."
      );
      await app.getByRole("button", { name: "Apply step" }).waitFor({ state: "visible", timeout: 10_000 });
      await app.getByRole("button", { name: "Discard" }).waitFor({ state: "visible", timeout: 10_000 });
      const columnSearch = app.getByRole("combobox", { name: "Column", exact: true });
      await columnSearch.fill("double_units");
      await app.getByRole("option", { name: /^double_units,/u }).waitFor({ state: "visible", timeout: 10_000 });
      await columnSearch.press("Enter");
      await waitFor(
        () => testing.activeSession()?.viewState.selectedColumnId === doubleUnits.id,
        10_000,
        "the Polars notebook screenshot to navigate to its computed draft column"
      );
      assert.equal(
        await testing.synchronizePanel(sessionId),
        true,
        "The Polars notebook screenshot must synchronize after navigating to the draft column."
      );
      target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "The Polars notebook screenshot must retain its exact renderer after navigation.");
      const headerProfiles = app.getByRole("button", { name: "Header profiles", exact: true });
      await headerProfiles.waitFor({ state: "visible", timeout: 10_000 });
      if ((await headerProfiles.getAttribute("aria-pressed")) !== "true") await headerProfiles.click();
      assert.equal(await headerProfiles.getAttribute("aria-pressed"), "true");

      const gridScroller = app.getByTestId("data-grid-scroller");
      const measuredGrid = await gridScroller.evaluate((element) => {
        const scroller = element as {
          clientWidth: number;
          querySelector(selector: string): { getBoundingClientRect(): { width: number } } | null;
        };
        const rowHeader = scroller.querySelector("th.rowHeader");
        return {
          clientWidth: scroller.clientWidth,
          rowHeaderWidth: rowHeader?.getBoundingClientRect().width ?? 0
        };
      });
      const rowHeaderWidth = Math.round(measuredGrid.rowHeaderWidth);
      const visibleDataWidth = measuredGrid.clientWidth - rowHeaderWidth;
      const visibleColumnCount = visiblePrefix.length;
      const alignedBaseWidth = Math.floor(visibleDataWidth / visibleColumnCount);
      const alignedWidthRemainder = visibleDataWidth % visibleColumnCount;
      assert.ok(
        Number.isSafeInteger(visibleDataWidth) &&
          visibleDataWidth > 0 &&
          rowHeaderWidth > 0 &&
          alignedBaseWidth >= 100 &&
          alignedBaseWidth + Number(alignedWidthRemainder > 0) <= 640,
        `The native Polars grid cannot fit its complete gallery columns: ${JSON.stringify({
          ...measuredGrid,
          rowHeaderWidth,
          visibleDataWidth,
          visibleColumnCount,
          alignedBaseWidth,
          alignedWidthRemainder
        })}`
      );
      const alignedWidths = new Map(
        galleryColumnOrder.map((columnId, displayIndex) => {
          if (displayIndex >= visibleColumnCount) return [columnId, 230] as const;
          return [columnId, alignedBaseWidth + Number(displayIndex < alignedWidthRemainder)] as const;
        })
      );
      const alignedViewState = testing.activeSession()?.viewState;
      assert.ok(alignedViewState, "The Polars notebook screenshot requires its confirmed presentation state.");
      await testing.updateViewState(sessionId, {
        ...alignedViewState,
        columnOrder: galleryColumnOrder,
        columnWidths: alignedWidths,
        selectedColumnId: doubleUnits.id,
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      });
      assert.equal(
        await testing.synchronizePanel(sessionId),
        true,
        "The Polars notebook screenshot must synchronize its column-aligned gallery viewport."
      );
      target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "The Polars notebook screenshot must retain its exact renderer after column alignment.");
      const alignedScroller = app.getByTestId("data-grid-scroller");
      const doubleUnitsDisplayIndex = visiblePrefix.length - 1;
      const unitsDisplayIndex = visiblePrefix.length - 2;
      const unitsCells = app.locator(`td[data-grid-column="${unitsDisplayIndex}"][data-grid-row]`);
      const addedCells = app.locator(`td[data-grid-column="${doubleUnitsDisplayIndex}"][data-grid-row]`);
      await addedCells.nth(5).waitFor({ state: "visible", timeout: 10_000 });
      assert.deepEqual(
        (await unitsCells.allInnerTexts()).slice(0, 6).map((value) => value.trim()),
        ["3", "10", "5", "12", "7", "2"],
        "The Polars notebook screenshot page must display the source units values beside double_units."
      );
      assert.deepEqual(
        (await addedCells.allInnerTexts()).slice(0, 6).map((value) => value.trim()),
        ["6", "20", "10", "24", "14", "4"],
        "The Polars notebook screenshot page must contain six computed draft values."
      );
      assert.deepEqual(
        await Promise.all(
          Array.from({ length: 6 }, (_, index) => addedCells.nth(index).getAttribute("data-diff-state"))
        ),
        Array(6).fill("added"),
        "The computed Polars draft values must retain their added-column diff state."
      );
      const gridViewport = await alignedScroller.boundingBox();
      assert.ok(gridViewport, "The Polars notebook screenshot requires a measurable grid viewport.");
      const rowHeader = await app.locator("th.rowHeader").first().boundingBox();
      const firstVisibleHeader = await app.locator(`th[data-column="${orderId.name}"]`).boundingBox();
      const unitsHeader = await app.locator(`th[data-column="${units.name}"]`).boundingBox();
      const doubleUnitsHeader = await app.locator('th[data-column="double_units"]').boundingBox();
      assert.ok(rowHeader, "The Polars notebook screenshot requires a measurable row header.");
      assert.ok(firstVisibleHeader, "The first visible Polars data column must have measurable geometry.");
      assert.ok(unitsHeader, "The source units header must have measurable geometry.");
      assert.ok(doubleUnitsHeader, "The computed Polars draft header must have measurable geometry.");
      const dataViewportLeft = rowHeader.x + rowHeader.width;
      const gridViewportRight = gridViewport.x + gridViewport.width;
      assert.ok(
        Math.abs(firstVisibleHeader.x - dataViewportLeft) <= 1,
        "The Polars notebook screenshot must begin at the complete order_id column boundary."
      );
      assert.ok(
        unitsHeader.x >= dataViewportLeft - 1 && unitsHeader.x + unitsHeader.width <= doubleUnitsHeader.x + 1,
        "The source units column must sit immediately before double_units in the Polars screenshot."
      );
      assert.ok(
        doubleUnitsHeader.x >= dataViewportLeft - 1 &&
          doubleUnitsHeader.x + doubleUnitsHeader.width <= gridViewportRight + 1,
        "The complete computed double_units header must remain inside the Polars screenshot viewport."
      );
      const doubleUnitsHeaderLocator = app.locator('th[data-column="double_units"]');
      const profileDeadline = Date.now() + 30_000;
      while (Date.now() < profileDeadline) {
        const headerText = await doubleUnitsHeaderLocator.innerText();
        if (!headerText.includes("Profiling")) break;
        await workbench.waitForTimeout(100);
      }
      await assertMediaColumnTitlesUnclipped(
        app,
        visiblePrefix.map((column) => column.name),
        "The Polars notebook media scene"
      );
      for (let index = 0; index < 3; index += 1) {
        const cell = await addedCells.nth(index).boundingBox();
        assert.ok(cell, `Computed Polars draft row ${index + 1} must have measurable geometry.`);
        assert.ok(
          cell.x >= gridViewport.x &&
            cell.y >= gridViewport.y &&
            cell.x + cell.width <= gridViewport.x + gridViewport.width &&
            cell.y + cell.height <= gridViewport.y + gridViewport.height,
          `Computed Polars draft row ${index + 1} must be fully inside the captured grid viewport.`
        );
      }
      await clearReleasedJupyterScreenshotTransientUi(workbench, { sendEscape: false });
      assert.equal(
        testing.activeSession()?.metadata.draftStep?.id,
        "released-jupyter-double",
        "Screenshot cleanup must not discard the Polars draft."
      );
      mkdirSync(outputDirectory, { recursive: true });
      recordAcceptanceProgress("jupyter-allow:screenshot:polars");
      await captureNotebookWorkbenchScreenshot(
        workbench,
        path.resolve(
          outputDirectory,
          packagedScreenshotFileName(process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor", "notebook-polars", "dark")
        )
      );
      const generatedCodeTab = workbench.locator(".editor-group-container .tab:visible").filter({
        hasText: "Generated Code.py"
      });
      if ((await generatedCodeTab.count()) > 0) {
        await vscode.commands.executeCommand("workbench.action.closeEditorsInOtherGroups");
        await generatedCodeTab.first().waitFor({ state: "hidden", timeout: 10_000 });
      }
      await workbench.setViewportSize(previousViewport);
      await workbench.waitForTimeout(500);
    } finally {
      await editorConfiguration.update("minimap.enabled", previousMinimap, vscode.ConfigurationTarget.Global);
      await editorConfiguration.update("stickyScroll.enabled", previousStickyScroll, vscode.ConfigurationTarget.Global);
      await editorConfiguration.update("wordWrap", previousWordWrap, vscode.ConfigurationTarget.Global);
    }
  }

  async function captureReleasedJupyterDuckDbRelation(
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    filterModel: FilterModel,
    outputDirectory: string
  ): Promise<void> {
    if (process.platform !== "linux") return;
    assert.equal(path.isAbsolute(outputDirectory), true, "DuckDB screenshot output must be one absolute directory.");
    const previousViewport = await workbench.evaluate(() => {
      const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
      return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
    });
    const previousThemeKind = vscode.window.activeColorTheme.kind;
    const workbenchConfiguration = vscode.workspace.getConfiguration("workbench");
    const breadcrumbs = vscode.workspace.getConfiguration("breadcrumbs");
    const windowConfiguration = vscode.workspace.getConfiguration("window");
    const settings = [
      { configuration: windowConfiguration, key: "autoDetectColorScheme" },
      { configuration: windowConfiguration, key: "autoDetectHighContrast" },
      { configuration: windowConfiguration, key: "commandCenter" },
      { configuration: windowConfiguration, key: "title" },
      { configuration: workbenchConfiguration, key: "colorTheme" },
      { configuration: workbenchConfiguration, key: "statusBar.visible" },
      { configuration: breadcrumbs, key: "enabled" }
    ] as const;
    const previousSettings = settings.map(({ configuration, key }) => ({
      configuration,
      key,
      value: configuration.inspect(key)?.globalValue
    }));

    try {
      await workbench.setViewportSize(PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT);
      assert.deepEqual(
        await workbench.evaluate(() => {
          const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
          return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
        }),
        PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT,
        "The DuckDB notebook media scene requires the standard 1440 by 900 editor viewport."
      );
      await windowConfiguration.update("autoDetectColorScheme", false, vscode.ConfigurationTarget.Global);
      await windowConfiguration.update("autoDetectHighContrast", false, vscode.ConfigurationTarget.Global);
      await windowConfiguration.update("commandCenter", false, vscode.ConfigurationTarget.Global);
      await windowConfiguration.update(
        "title",
        "${activeEditorShort}${separator}Open Wrangler",
        vscode.ConfigurationTarget.Global
      );
      await workbenchConfiguration.update(
        "colorTheme",
        releasedJupyterScreenshotTheme(),
        vscode.ConfigurationTarget.Global
      );
      await workbenchConfiguration.update("statusBar.visible", false, vscode.ConfigurationTarget.Global);
      await breadcrumbs.update("enabled", false, vscode.ConfigurationTarget.Global);
      await waitFor(
        () => vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark,
        10_000,
        "the dark DuckDB notebook screenshot theme"
      );
      await closeVisibleWorkbenchPart(workbench, ".part.sidebar", [
        "workbench.action.closeSidebar",
        "workbench.action.toggleSidebarVisibility"
      ]);
      await closeVisibleWorkbenchPart(workbench, ".part.auxiliarybar", [
        "workbench.action.closeAuxiliaryBar",
        "workbench.action.toggleAuxiliaryBar"
      ]);
      await closeVisibleWorkbenchPart(workbench, ".part.panel", [
        "workbench.action.closePanel",
        "workbench.action.togglePanel"
      ]);
      await clearReleasedJupyterScreenshotTransientUi(workbench, { sendEscape: false });

      const active = testing.activeSession();
      assert.equal(active?.sessionId, sessionId, "The DuckDB notebook screenshot requires the exact live relation.");
      assert.ok(active, "The DuckDB notebook screenshot requires one active relation session.");
      assert.equal(active.metadata.backend, "duckdb");
      assert.equal(active.metadata.mode, "viewing");
      assert.equal(active.metadata.source.kind, "notebookVariable");
      assert.equal(active.metadata.source.variableName, "duckdb_relation");
      assert.deepEqual(active.metadata.shape, { rows: 100_000, columns: 4 });
      assert.deepEqual(active.metadata.filteredShape, { rows: 25_000, columns: 4 });
      assert.deepEqual(active.metadata.filterModel, filterModel);
      assert.deepEqual(active.metadata.steps, []);
      assert.equal(active.metadata.draftStep, undefined);
      assertViewingDuckDbRelationCapabilities(
        active.metadata.capabilities,
        "The DuckDB notebook screenshot requires the Viewing relation session."
      );
      // Cursor can reload the webview when the screenshot theme changes. Require
      // the exact session grid and a current host handshake before publishing
      // screenshot-only presentation state; an immediate synchronization here
      // can otherwise race the renderer's ready message.
      const readyTarget = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const readyApp = await exactSessionApp(readyTarget.frame, sessionId);
      assert.ok(readyApp, "The DuckDB notebook screenshot requires the exact live Open Wrangler renderer.");
      await waitFor(
        () => testing.panelSynchronizable(sessionId),
        10_000,
        "the reloaded DuckDB notebook renderer to complete its host handshake"
      );
      const revenue = columnReference(active.metadata, "revenue");
      await testing.updateViewState(sessionId, {
        ...active.viewState,
        columnWidths: new Map(active.metadata.schema.map((column) => [column.id, 230] as const)),
        selectedColumnId: revenue.id,
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      });
      assert.equal(
        await testing.synchronizePanel(sessionId),
        true,
        "The DuckDB notebook screenshot must synchronize its native filtered relation."
      );
      const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
      const app = await exactSessionApp(target.frame, sessionId);
      assert.ok(app, "The synchronized DuckDB screenshot requires the exact current renderer generation.");
      const backendBadge = app.locator('[data-session-badge="backend"]');
      const modeBadge = app.locator('[data-session-badge="mode"]');
      await backendBadge.waitFor({ state: "visible", timeout: 10_000 });
      await modeBadge.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await backendBadge.innerText()).trim(), "Python · DuckDB");
      assert.equal((await modeBadge.innerText()).trim().toUpperCase(), "VIEWING");
      assert.equal(await app.getByRole("button", { name: "Switch to Editing" }).count(), 1);
      const toolbarBox = await app.locator(".toolbar").boundingBox();
      const allBadges = app.locator("[data-session-badge]");
      assert.equal(
        await allBadges.count(),
        2,
        "The DuckDB notebook scene must expose only its mode and backend badges."
      );
      const badgeBoxes = await Promise.all((await allBadges.all()).map((badge) => badge.boundingBox()));
      assert.ok(toolbarBox, "The DuckDB notebook media scene requires a measurable workbench toolbar.");
      assert.ok(
        badgeBoxes.every(
          (badge) =>
            badge !== null && badge.x >= toolbarBox.x && badge.x + badge.width <= toolbarBox.x + toolbarBox.width + 1
        ),
        "The DuckDB engine and viewing badges must remain fully inside the workbench toolbar."
      );
      assert.equal(await app.getByRole("button", { name: "Add step" }).count(), 0);
      assert.equal(await app.getByRole("button", { name: "Apply step" }).count(), 0);
      assert.equal(await app.getByRole("button", { name: "Discard" }).count(), 0);
      assert.equal(await app.getByRole("button", { name: "Export", exact: true }).count(), 0);

      const insightsToggle = app.getByRole("button", { name: "Inspector and filters" });
      if ((await insightsToggle.getAttribute("aria-expanded")) !== "true") await insightsToggle.click();
      const drawer = app.getByRole("complementary", { name: "Inspector and filters" });
      await drawer.waitFor({ state: "visible", timeout: 10_000 });

      // The coordinator assertions above deliberately exercise DuckDB without
      // going through the renderer. Materialize the same view through the real
      // UI before capturing it so the panel owns the exact page and profiling
      // context a user would see.
      await drawer.getByRole("tab", { name: "Filters / Sorts", exact: true }).click();
      const filterPanel = drawer.locator(".filterSortPanel").first();
      await filterPanel.waitFor({ state: "visible", timeout: 10_000 });
      const activeDachFilter = drawer.getByRole("button", {
        name: 'Remove equals "DACH" filter from market'
      });
      if ((await activeDachFilter.count()) === 0) {
        await filterPanel.getByLabel("Filter column", { exact: true }).selectOption({ label: "market" });
        await filterPanel.getByLabel("Predicate operator").selectOption("equals");
        await filterPanel.getByLabel("equals predicate value").fill("DACH");
        await filterPanel.getByRole("button", { name: "Add predicate", exact: true }).click();
        await waitFor(
          () => {
            const current = testing.activeSession();
            const filter = current?.metadata.filterModel.filters[0];
            return (
              current?.metadata.filteredShape.rows === 25_000 &&
              current.metadata.filterModel.sort.length === 0 &&
              current.metadata.filterModel.filters.length === 1 &&
              filter?.column === "market" &&
              filter.predicates.length === 1 &&
              filter.predicates[0]?.kind === "predicate" &&
              filter.predicates[0].operator === "equals" &&
              filter.predicates[0].value === "DACH"
            );
          },
          30_000,
          "the real DuckDB filter editor to publish its filter-only intermediate view",
          () => JSON.stringify(testing.activeSession()?.metadata.filterModel)
        );
      }
      await activeDachFilter.waitFor({ state: "visible", timeout: 30_000 });

      const orderIdHeader = app.locator('th[data-column="order_id"]');
      const revenueHeader = app.locator('th[data-column="revenue"]');
      for (const [header, column] of [
        [orderIdHeader, "order_id"],
        [revenueHeader, "revenue"]
      ] as const) {
        const clearSort = header.getByRole("button", { name: new RegExp(`^Clear sort for ${column};`, "u") });
        if ((await clearSort.count()) > 0) {
          await clearSort.click();
          await clearSort.waitFor({ state: "hidden", timeout: 10_000 });
        }
      }
      const revenueMenu = revenueHeader.locator("details.columnMenu");
      await revenueMenu.getByLabel("Column actions for revenue").click();
      await revenueMenu.getByRole("button", { name: "Sort ascending", exact: true }).click();
      assert.equal(await revenueMenu.evaluate((element) => element.hasAttribute("open")), false);
      const orderIdMenu = orderIdHeader.locator("details.columnMenu");
      await orderIdMenu.getByLabel("Column actions for order_id").click();
      await orderIdMenu.getByRole("button", { name: "Sort descending", exact: true }).click();
      assert.equal(await orderIdMenu.evaluate((element) => element.hasAttribute("open")), false);
      await waitFor(
        () => {
          const current = testing.activeSession();
          return (
            current?.metadata.filteredShape.rows === 25_000 &&
            isDeepStrictEqual(current.metadata.filterModel, filterModel)
          );
        },
        30_000,
        "the real DuckDB filter and priority sorts to own the captured view"
      );

      await drawer.getByRole("tab", { name: "Column" }).click();
      const headerProfiles = app.getByRole("button", { name: "Header profiles", exact: true });
      await headerProfiles.waitFor({ state: "visible", timeout: 10_000 });
      if ((await headerProfiles.getAttribute("aria-pressed")) !== "true") await headerProfiles.click();
      assert.equal(
        await headerProfiles.getAttribute("aria-pressed"),
        "true",
        "The DuckDB notebook media scene must retain native visible-column profiles."
      );

      const gridScroller = app.getByTestId("data-grid-scroller");
      const measuredGrid = await gridScroller.evaluate((element) => {
        const scroller = element as {
          clientWidth: number;
          querySelector(selector: string): { getBoundingClientRect(): { width: number } } | null;
        };
        const rowHeader = scroller.querySelector("th.rowHeader");
        return {
          clientWidth: scroller.clientWidth,
          rowHeaderWidth: rowHeader?.getBoundingClientRect().width ?? 0
        };
      });
      const rowHeaderWidth = Math.round(measuredGrid.rowHeaderWidth);
      const visibleDataWidth = measuredGrid.clientWidth - rowHeaderWidth;
      const alignedBaseWidth = Math.floor(visibleDataWidth / active.metadata.schema.length);
      const alignedWidthRemainder = visibleDataWidth % active.metadata.schema.length;
      assert.ok(
        Number.isSafeInteger(visibleDataWidth) &&
          visibleDataWidth > 0 &&
          rowHeaderWidth > 0 &&
          alignedBaseWidth >= 80 &&
          alignedBaseWidth + Number(alignedWidthRemainder > 0) <= 640,
        `The native DuckDB grid cannot fit its complete relation schema: ${JSON.stringify({
          ...measuredGrid,
          rowHeaderWidth,
          visibleDataWidth,
          alignedBaseWidth,
          alignedWidthRemainder
        })}`
      );
      const alignedWidths = new Map(
        active.metadata.schema.map(
          (column) => [column.id, alignedBaseWidth + Number(column.position < alignedWidthRemainder)] as const
        )
      );
      const confirmedViewState = testing.activeSession()?.viewState;
      assert.ok(confirmedViewState, "The DuckDB notebook screenshot requires its confirmed presentation state.");
      await testing.updateViewState(sessionId, {
        ...confirmedViewState,
        columnWidths: alignedWidths,
        selectedColumnId: revenue.id,
        viewport: { firstVisibleRow: 0, scrollLeft: 0 }
      });
      assert.equal(
        await testing.synchronizePanel(sessionId),
        true,
        "The DuckDB notebook screenshot must synchronize its exact four-column fit."
      );

      const profileDeadline = Date.now() + 60_000;
      let revenueProfile = "";
      while (Date.now() < profileDeadline) {
        revenueProfile = await revenueHeader.innerText();
        if (
          /Min 100\.5/u.test(revenueProfile) &&
          /Max 5,?099\.94/u.test(revenueProfile) &&
          !revenueProfile.includes("Profiling")
        ) {
          break;
        }
        await workbench.waitForTimeout(50);
      }
      assert.match(revenueProfile, /Min 100\.5/u);
      assert.match(revenueProfile, /Max 5,?099\.94/u);
      assert.doesNotMatch(revenueProfile, /Profiling/u);

      await drawer.getByRole("tab", { name: "Filters / Sorts", exact: true }).click();
      await drawer.getByRole("heading", { name: "Filters / Sorts" }).waitFor({ state: "visible", timeout: 10_000 });
      const filterEditor = drawer.locator("details.filterSection").first();
      if ((await filterEditor.getAttribute("open")) !== null) {
        await filterEditor.locator("summary").click();
      }
      const activeFilters = drawer.getByRole("region", { name: "Active filters" });
      await activeFilters.waitFor({ state: "visible", timeout: 10_000 });
      await activeFilters
        .getByRole("button", { name: 'Remove equals "DACH" filter from market' })
        .waitFor({ state: "visible", timeout: 10_000 });
      const sortOrder = drawer.getByRole("list", { name: "Active sort order" });
      await sortOrder.waitFor({ state: "visible", timeout: 10_000 });
      const sortRules = (await sortOrder.getByRole("listitem").allInnerTexts()).map((text) =>
        text.replace(/\s+/gu, " ").trim()
      );
      assert.equal(sortRules.length, 2);
      assert.match(sortRules[0] ?? "", /^1\s*order_id\s*descending\s*nulls last$/u);
      assert.match(sortRules[1] ?? "", /^2\s*revenue\s*ascending\s*nulls last$/u);

      const visibleRows = app.getByRole("status", { name: "Loaded rows" });
      await visibleRows.waitFor({ state: "visible", timeout: 10_000 });
      assert.match((await visibleRows.innerText()).trim(), /^Rows 1 to \d+ of 25,000$/u);
      const gridBox = await gridScroller.boundingBox();
      const rowHeaderBox = await app.locator("th.rowHeader").first().boundingBox();
      const orderIdBox = await app.locator('th[data-column="order_id"]').boundingBox();
      const orderDateBox = await app.locator('th[data-column="order_date"]').boundingBox();
      assert.ok(gridBox, "The DuckDB notebook media scene requires a measurable grid viewport.");
      assert.ok(rowHeaderBox, "The DuckDB notebook media scene requires a measurable row header.");
      assert.ok(orderIdBox, "The DuckDB notebook media scene requires the complete order_id header.");
      assert.ok(orderDateBox, "The DuckDB notebook media scene requires the complete order_date header.");
      const dataViewportLeft = rowHeaderBox.x + rowHeaderBox.width;
      const gridContentRight = gridBox.x + measuredGrid.clientWidth;
      assert.ok(
        Math.abs(orderIdBox.x - dataViewportLeft) <= 1,
        "The DuckDB notebook media scene must begin at the complete order_id column boundary."
      );
      assert.ok(
        Math.abs(orderDateBox.x + orderDateBox.width - gridContentRight) <= 1,
        "The DuckDB notebook media scene must end at the complete order_date column boundary."
      );
      await assertMediaColumnTitlesUnclipped(
        app,
        active.metadata.schema.map((column) => column.name),
        "The DuckDB notebook media scene"
      );

      const commands = new Set(await vscode.commands.getCommands(true));
      if (commands.has("notifications.clearAll")) await vscode.commands.executeCommand("notifications.clearAll");
      if (commands.has("notifications.hideList")) await vscode.commands.executeCommand("notifications.hideList");
      await workbench.mouse.move(Math.floor(PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT.width * 0.75), 40);
      await workbench.waitForTimeout(500);
      const transient = await workbench
        .locator(
          ".quick-input-widget:visible, .monaco-dialog-box:visible, .context-view.monaco-menu-container:visible, " +
            ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible, " +
            ".monaco-hover:visible"
        )
        .allInnerTexts();
      assert.deepEqual(
        transient.map((text) => text.replace(/\s+/gu, " ").trim().slice(0, 500)),
        [],
        "DuckDB screenshot capture must not retain transient workbench UI."
      );

      mkdirSync(outputDirectory, { recursive: true });
      recordAcceptanceProgress("jupyter-allow:screenshot:duckdb");
      await captureNotebookWorkbenchScreenshot(
        workbench,
        path.resolve(
          outputDirectory,
          packagedScreenshotFileName(process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor", "notebook-duckdb", "dark")
        )
      );
    } finally {
      for (const { configuration, key, value } of previousSettings.reverse()) {
        await configuration.update(key, value, vscode.ConfigurationTarget.Global);
      }
      await workbench.setViewportSize(previousViewport);
      await waitFor(
        () => vscode.window.activeColorTheme.kind === previousThemeKind,
        10_000,
        "the DuckDB notebook workbench to restore its prior color theme"
      );
      await workbench.waitForTimeout(500);
    }
  }

  return {
    prepareReleasedJupyterScreenshotWorkbench,
    prepareReleasedRNotebookScreenshotWorkbench,
    captureReleasedRJupyterOperations,
    captureReleasedJupyterPandasPreview,
    captureReleasedJupyterVariablePicker,
    assertReleasedNotebookVariablePickerGeometry,
    captureReleasedJupyterPolarsDraft,
    captureReleasedJupyterDuckDbRelation
  };
}
