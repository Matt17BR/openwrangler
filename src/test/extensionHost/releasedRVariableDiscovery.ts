import * as assert from "node:assert/strict";
import type * as vscode from "vscode";
import type { Locator, Page } from "playwright-core";
import { R_BRIDGE_CAPABILITIES } from "../../extension/r/rKernelBridgeContract";
import type { OpenWranglerResponse } from "../../shared/protocol";
import type { TestApi } from "./extensionHostTestApi";
import type { ReleasedRAcceptanceCoverageProfile } from "./releasedRAcceptanceCoverage";

type ReleasedRActiveSession = NonNullable<ReturnType<TestApi["activeSession"]>>;
const RELEASED_R_SUPPORTED_OPERATIONS = R_BRIDGE_CAPABILITIES.supportedOperations!;
type ReleasedRPage = Extract<OpenWranglerResponse, { kind: "page" }>;

interface ReleasedRVariableExpectation {
  readonly name: string;
  readonly type: string;
  readonly backend: "r";
  readonly firstValue: string;
  readonly notebookInsert?: boolean;
  readonly rDataframeFlavor: "r.data.frame" | "r.tibble" | "r.data.table";
}

interface ReleasedRVariableDiscoveryDependencies {
  readonly activateReleasedNotebookVariableAction: (
    workbench: Page,
    notebook: vscode.NotebookDocument
  ) => Promise<Locator>;
  readonly arrangePackagedProductSidebar: (workbench: Page, section: "data-sources") => Promise<Locator>;
  readonly assertReleasedSessionPage: (
    testing: TestApi,
    active: ReleasedRActiveSession,
    firstValue: string,
    viewRequestId: string
  ) => Promise<ReleasedRPage>;
  readonly captureReleasedRJupyterOperations: (
    workbench: Page,
    sidebar: Locator,
    screenshotOutput: string
  ) => Promise<void>;
  readonly prepareReleasedRNotebookScreenshotWorkbench: (
    workbench: Page,
    notebook: vscode.NotebookDocument,
    editor: vscode.NotebookEditor
  ) => Promise<() => Promise<void>>;
  readonly recordReleasedRAcceptanceSection: (
    phase: "jupyter-r" | "jupyter-r-remote",
    coverage: ReleasedRAcceptanceCoverageProfile,
    section: "variable-discovery",
    boundary: "start" | "complete"
  ) => void;
  readonly releasedJupyterQuickPickRow: (quickInput: Locator, label: string) => Promise<Locator | undefined>;
  readonly showExactReleasedNotebook: (notebook: vscode.NotebookDocument) => Promise<vscode.NotebookEditor>;
  readonly waitForReleasedJupyterConsent: (
    workbench: Page,
    testing: TestApi
  ) => Promise<{ readonly allow: Locator; readonly dialog: Locator }>;
  readonly waitForReleasedVariableSession: (
    workbench: Page,
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    expected: ReleasedRVariableExpectation,
    description: string
  ) => Promise<ReleasedRActiveSession>;
}

export function createReleasedRVariableDiscovery({
  activateReleasedNotebookVariableAction,
  arrangePackagedProductSidebar,
  assertReleasedSessionPage,
  captureReleasedRJupyterOperations,
  prepareReleasedRNotebookScreenshotWorkbench,
  recordReleasedRAcceptanceSection,
  releasedJupyterQuickPickRow,
  showExactReleasedNotebook,
  waitForReleasedJupyterConsent,
  waitForReleasedVariableSession
}: ReleasedRVariableDiscoveryDependencies) {
  return async function exerciseReleasedRVariableDiscovery(
    testing: TestApi,
    workbench: Page,
    notebook: vscode.NotebookDocument,
    notebookEditor: vscode.NotebookEditor,
    phase: "jupyter-r" | "jupyter-r-remote",
    coverage: ReleasedRAcceptanceCoverageProfile,
    screenshotOutput?: string
  ): Promise<ReleasedRActiveSession> {
    recordReleasedRAcceptanceSection(phase, coverage, "variable-discovery", "start");

    const consent = await waitForReleasedJupyterConsent(workbench, testing);
    await consent.allow.click();
    await consent.dialog.waitFor({ state: "hidden", timeout: 10_000 });

    let sidebar = await arrangePackagedProductSidebar(workbench, "data-sources");
    let sources = sidebar.getByRole("tree", { name: /Data sources/u }).first();
    const variables: Array<readonly [string, string]> = [
      ["orders_frame", "data.frame"],
      ["orders_tibble", "tibble"],
      ["orders_table", "data.table"]
    ];
    if (coverage.focusedEditing === "none") {
      variables.push(
        ["collapse_frame", "data.frame"],
        ["collapse_tibble", "tibble"],
        ["collapse_table", "data.table"],
        ["collapse_grouped", "data.frame"],
        ["collapse_indexed", "data.frame"]
      );
    }
    for (const [name, flavor] of variables) {
      const row = sources.getByRole("treeitem", { name: new RegExp(`^${name}\\b`, "u") });
      await row.waitFor({ state: "visible", timeout: 90_000 });
      assert.match(
        (await row.innerText()).replace(/\s+/gu, " "),
        new RegExp(`${name}.*R · ${flavor}`, "u"),
        `Data sources must label ${name} with its native R dataframe flavor.`
      );
    }

    const actionNotebookEditor = await showExactReleasedNotebook(notebook);
    assert.equal(
      actionNotebookEditor,
      notebookEditor,
      "The first R toolbar action must retain the exact editor used to execute setup."
    );
    const restoreOperationsWorkbench = screenshotOutput
      ? await prepareReleasedRNotebookScreenshotWorkbench(workbench, notebook, notebookEditor)
      : undefined;
    let picker: Locator | undefined;
    try {
      if (screenshotOutput) {
        sidebar = await arrangePackagedProductSidebar(workbench, "data-sources");
        sources = sidebar.getByRole("tree", { name: /Data sources/u }).first();
        await captureReleasedRJupyterOperations(workbench, sidebar, screenshotOutput);
      }
      picker = await activateReleasedNotebookVariableAction(workbench, notebook);
      // The picker renders only the rows that fit, so each name is filtered into view.
      const input = picker.locator(".quick-input-box input:visible").first();
      for (const [name, flavor] of variables) {
        await input.fill(name);
        const deadline = Date.now() + 10_000;
        let row: Locator | undefined;
        do {
          row = await releasedJupyterQuickPickRow(picker, name);
          if (row) break;
          await workbench.waitForTimeout(50);
        } while (Date.now() < deadline);
        assert.ok(row, `The real R variable picker must expose ${name}.`);
        assert.match(
          (await row.innerText()).replace(/\s+/gu, " "),
          new RegExp(`R · ${flavor}.*Live notebook session`, "u")
        );
      }
      await workbench.keyboard.press("Escape");
      await picker.waitFor({ state: "hidden", timeout: 10_000 });
    } finally {
      await restoreOperationsWorkbench?.();
    }
    sidebar = await arrangePackagedProductSidebar(workbench, "data-sources");
    sources = sidebar.getByRole("tree", { name: /Data sources/u }).first();
    const ordersSource = sources.getByRole("treeitem", { name: /^orders_frame\b/u });
    await ordersSource.waitFor({ state: "visible", timeout: 10_000 });
    await ordersSource.click();
    recordReleasedRAcceptanceSection(phase, coverage, "variable-discovery", "complete");

    const base = await waitForReleasedVariableSession(
      workbench,
      testing,
      notebook,
      {
        name: "orders_frame",
        type: "data.frame",
        backend: "r",
        rDataframeFlavor: "r.data.frame",
        firstValue: "1",
        notebookInsert: true
      },
      "the orders R data.frame opened from Data sources"
    );
    await assertReleasedSessionPage(testing, base, "1", `${phase}-base-page`);
    assert.deepEqual(base.metadata.capabilities, {
      editable: true,
      lazy: false,
      cancel: false,
      exportCsv: false,
      exportParquet: false,
      exportJsonl: false,
      exportExcel: false,
      exportFeather: false,
      notebookInsert: true,
      filter: true,
      sort: true,
      profile: true,
      columnValues: true,
      find: true,
      supportedOperations: RELEASED_R_SUPPORTED_OPERATIONS
    });
    return base;
  };
}
