import * as assert from "node:assert/strict";
import type { Locator, Page } from "playwright-core";
import * as vscode from "vscode";

export interface ReleasedRDocumentMediaDependencies {
  readonly activateReleasedRInteractiveTitleAction: (workbench: Page, document: vscode.TextDocument) => Promise<void>;
  readonly captureReleasedRDocumentPickerScreenshot?: (
    workbench: Page,
    picker: Locator,
    variableName: string,
    screenshotOutput: string
  ) => Promise<void>;
  readonly prepareReleasedRDocumentScreenshotWorkbench?: (
    workbench: Page,
    source: vscode.Uri,
    variableName: string
  ) => Promise<() => Promise<void>>;
  readonly releasedJupyterQuickPickRow: (picker: Locator, name: string) => Promise<Locator | undefined>;
  readonly waitFor: (predicate: () => boolean, timeoutMs: number, description: string) => Promise<void>;
}

export function createReleasedRDocumentMedia(dependencies: ReleasedRDocumentMediaDependencies) {
  const {
    activateReleasedRInteractiveTitleAction,
    captureReleasedRDocumentPickerScreenshot,
    prepareReleasedRDocumentScreenshotWorkbench,
    releasedJupyterQuickPickRow,
    waitFor
  } = dependencies;

  async function invokeReleasedRDocumentTitleAction(
    workbench: Page,
    source: vscode.Uri,
    variableName: string,
    screenshotOutput?: string
  ): Promise<void> {
    const captureScreenshot = screenshotOutput !== undefined && process.platform === "linux";
    const restore =
      captureScreenshot && prepareReleasedRDocumentScreenshotWorkbench
        ? await prepareReleasedRDocumentScreenshotWorkbench(workbench, source, variableName)
        : async () => {};
    try {
      const matches = vscode.workspace.textDocuments.filter(
        (document) => document.uri.toString() === source.toString()
      );
      assert.equal(matches.length, 1, "The R document title action requires one exact open source document.");
      const document = matches[0]!;
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        viewColumn: vscode.ViewColumn.One
      });
      const chunkLine = document
        .getText()
        .split("\n")
        .findIndex((line) => line.includes(`${variableName} <-`));
      assert.ok(chunkLine >= 0, "The R document title action requires a cursor-owned dataframe chunk.");
      editor.selection = new vscode.Selection(chunkLine, 0, chunkLine, 0);
      await waitFor(
        () => vscode.window.activeTextEditor === editor && editor.document === document,
        10_000,
        "the exact R document editor to become active before its cursor-owned action"
      );
      await workbench.bringToFront();
      await activateReleasedRInteractiveTitleAction(workbench, document);
      const title = "Open Wrangler: Choose a dataframe from the active R session";
      const picker = workbench.locator(".quick-input-widget:visible").filter({ hasText: title }).last();
      await picker.waitFor({ state: "visible", timeout: 30_000 });
      const input = picker.locator(".quick-input-box input:visible").first();
      await input.fill(variableName);
      const row = await releasedJupyterQuickPickRow(picker, variableName);
      assert.ok(row, `The R document title action did not expose ${JSON.stringify(variableName)}.`);
      if (captureScreenshot && captureReleasedRDocumentPickerScreenshot) {
        await captureReleasedRDocumentPickerScreenshot(workbench, picker, variableName, screenshotOutput);
      }
      await row.click();
      await picker.waitFor({ state: "hidden", timeout: 10_000 });
    } finally {
      await restore();
    }
  }

  return invokeReleasedRDocumentTitleAction;
}
