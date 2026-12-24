import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import type { Locator, Page } from "playwright-core";
import {
  codePreviewDocumentReceipt,
  codePreviewReceiptDiagnostic,
  selectUniqueCodePreviewLogicalLine
} from "./playwrightLifecycle";

const WORKBENCH_TIMEOUT_MS = 10_000;

export type DisposableCodePreviewHandle = Readonly<{ dispose(): Promise<void> }>;

function activeCodePreviewEditor(): vscode.TextEditor | undefined {
  return vscode.window.visibleTextEditors.find((editor) => editor.document.uri.scheme === "openwrangler-code");
}

async function readNativeCodePreview(language: "Python" | "R" = "Python"): Promise<string | undefined> {
  const expectedExtension = language === "R" ? ".R" : ".py";
  const editor = vscode.window.visibleTextEditors.find(
    (candidate) =>
      candidate.document.uri.scheme === "openwrangler-code" && candidate.document.uri.path.endsWith(expectedExtension)
  );
  if (editor) return editor.document.getText();
  const openDoc = vscode.workspace.textDocuments.find(
    (doc) => doc.uri.scheme === "openwrangler-code" && doc.uri.path.endsWith(expectedExtension)
  );
  return openDoc?.getText();
}

function generatedCodePreviewEditor(workbench: Page, language: "Python" | "R"): Locator {
  const label = language === "R" ? "Generated Code.R" : "Generated Code.py";
  const tab = workbench.locator(".editor-group-container .tab:visible").filter({ hasText: label }).first();
  return tab
    .locator("xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' editor-group-container ')][1]")
    .locator(".monaco-editor:visible")
    .first();
}

export async function waitForCodePreview(
  workbench: Page,
  expectedCode: string | undefined,
  language: "Python" | "R" = "Python"
): Promise<Locator> {
  const deadline = Date.now() + WORKBENCH_TIMEOUT_MS;
  do {
    const text = await readNativeCodePreview(language);
    if (text !== undefined && (expectedCode === undefined || text.includes(expectedCode))) {
      const editor = generatedCodePreviewEditor(workbench, language);
      if ((await editor.count()) > 0 && (await editor.isVisible().catch(() => false))) return editor;
    }
    await workbench.waitForTimeout(50);
  } while (Date.now() < deadline);
  if (expectedCode === undefined) throw new Error(`The generated ${language} code preview did not become visible.`);
  throw new Error(
    `The generated code preview did not expose expected text ${codePreviewReceiptDiagnostic(codePreviewDocumentReceipt(expectedCode))}.`
  );
}

export async function acquireCurrentExactCodePreviewGeneration(
  workbench: Page,
  language: "Python" | "R" = "Python",
  expectedCodeReceipt?: ReturnType<typeof codePreviewDocumentReceipt>,
  deadline?: number
): Promise<Locator> {
  const limit = deadline ?? Date.now() + WORKBENCH_TIMEOUT_MS;
  do {
    const text = await readNativeCodePreview(language);
    if (text !== undefined) {
      if (!expectedCodeReceipt || codePreviewDocumentReceipt(text).sha256 === expectedCodeReceipt.sha256) {
        const editor = generatedCodePreviewEditor(workbench, language);
        if ((await editor.count()) > 0 && (await editor.isVisible().catch(() => false))) return editor;
      }
    }
    await workbench.waitForTimeout(50);
  } while (Date.now() < limit);
  throw new Error(`The generated ${language} code preview did not settle to the expected document.`);
}

export function assertExactCodePreviewReceipt(
  actual: ReturnType<typeof codePreviewDocumentReceipt>,
  expected: ReturnType<typeof codePreviewDocumentReceipt>,
  label = "Code Preview document"
): void {
  assert.equal(
    actual.sha256,
    expected.sha256,
    `${label} changed: expected ${codePreviewReceiptDiagnostic(expected)}, got ${codePreviewReceiptDiagnostic(actual)}.`
  );
}

export async function revealCodePreviewOperationLine(
  _codePreview: Locator,
  expectedLine: string,
  expectedResult?: string
): Promise<string> {
  const deadline = Date.now() + WORKBENCH_TIMEOUT_MS;
  let code = "";
  let index = -1;
  do {
    const editor = activeCodePreviewEditor();
    code =
      editor?.document.getText() ?? (await readNativeCodePreview("Python")) ?? (await readNativeCodePreview("R")) ?? "";
    const lines = code.split("\n");
    index = -1;
    for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex -= 1) {
      if (lines[lineIndex]?.includes(expectedLine)) {
        index = lineIndex;
        break;
      }
    }
    if (index >= 0 && (expectedResult === undefined || code.includes(expectedResult))) {
      if (editor) {
        const position = new vscode.Position(index, 0);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
      }
      return code;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.ok(index >= 0, `The generated code preview did not contain ${JSON.stringify(expectedLine)}.`);
  assert.ok(
    expectedResult === undefined || code.includes(expectedResult),
    `The generated code preview did not contain ${JSON.stringify(expectedResult)}.`
  );
  return code;
}

export async function revealCodePreviewText(_codePreview: Locator, expectedText: string): Promise<string> {
  return revealCodePreviewOperationLine(_codePreview, expectedText);
}

export async function revealCodePreviewExactLogicalLine(_codePreview: Locator, expectedLine: string): Promise<string> {
  const deadline = Date.now() + WORKBENCH_TIMEOUT_MS;
  let lastError: unknown;
  do {
    const editor = activeCodePreviewEditor();
    const code =
      editor?.document.getText() ?? (await readNativeCodePreview("Python")) ?? (await readNativeCodePreview("R")) ?? "";
    try {
      const selection = selectUniqueCodePreviewLogicalLine(code, expectedLine);
      if (editor) {
        const position = new vscode.Position(selection.position, 0);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
      }
      return code;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('"stage":"missing"')) throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw lastError instanceof Error
    ? lastError
    : new Error("The generated code preview did not contain the expected line.");
}

export async function releaseExactCodePreviewHandlesAfterFailure(
  handles: readonly (DisposableCodePreviewHandle | undefined)[]
): Promise<void> {
  for (const handle of handles) {
    if (handle) await handle.dispose();
  }
}

export async function ensureCodePreviewHeight(
  _workbench: Page,
  codePreview: Locator,
  _minimumHeight = 180
): Promise<Locator> {
  await vscode.commands.executeCommand("openWrangler.showCodePreview", { preserveFocus: true });
  return codePreview;
}
