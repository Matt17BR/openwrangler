import * as assert from "node:assert/strict";
import type { Locator, Page } from "playwright-core";
import {
  acquireCurrentExactCodePreviewGeneration,
  assertExactCodePreviewReceipt,
  ensureCodePreviewHeight,
  revealCodePreviewExactLogicalLine,
  revealCodePreviewText,
  waitForCodePreview
} from "./codePreview";
import type { TestApi } from "./extensionHostTestApi";
import { codePreviewDocumentReceipt } from "./playwrightLifecycle";
import { assertReleasedRDropGeneratedCode, assertReleasedRGeneratedCode } from "./releasedRGeneratedCode";
import { bindReleasedROperationDialog } from "./releasedROperationPicker";

interface ReleasedROperationPickerResult {
  readonly app: Locator;
  readonly dialog: Locator;
}

export interface ReleasedROperationPreviewDependencies {
  readonly openReleasedROperationPicker: (
    testing: TestApi,
    workbench: Page,
    sessionId: string
  ) => Promise<ReleasedROperationPickerResult>;
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly releasedRSessionApp: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    description: string
  ) => Promise<Locator>;
  readonly waitFor: (predicate: () => boolean, timeoutMs: number, description: string) => Promise<void>;
  readonly WORKBENCH_PLAYWRIGHT_TIMEOUT_MS: number;
}

export function createReleasedROperationPreviews(dependencies: ReleasedROperationPreviewDependencies) {
  const {
    openReleasedROperationPicker,
    recordAcceptanceProgress,
    releasedRSessionApp,
    waitFor,
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
  } = dependencies;

  async function previewReleasedRDrop(
    testing: TestApi,
    workbench: Page,
    sessionId: string,
    sourceName: string,
    variableName = "orders_frame",
    checkpointPrefix = "jupyter-r:editing:drop-code-preview"
  ): Promise<Readonly<{ app: Locator; stepId: string }>> {
    const { dialog } = await openReleasedROperationPicker(testing, workbench, sessionId);
    await dialog.getByRole("button", { name: /^Drop columns/u }).click();
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
    await dialog
      .getByRole("group", { name: "Columns to drop", exact: true })
      .getByRole("checkbox", { name: sourceName, exact: true })
      .check();
    await dialog.getByRole("button", { name: "Preview changes", exact: true }).click();
    await waitFor(
      () => {
        const active = testing.activeSession();
        const draft = active?.metadata.draftStep;
        return (
          active?.sessionId === sessionId &&
          draft?.kind === "dropColumns" &&
          draft.params.columns.some((column) => column.name === sourceName) &&
          !active.metadata.schema.some((column) => column.name === sourceName)
        );
      },
      30_000,
      "the native R Drop Columns preview"
    );
    await dialog.waitFor({ state: "hidden", timeout: 10_000 });
    const active = testing.activeSession();
    assert.ok(active?.metadata.draftStep?.kind === "dropColumns", "The native R drop preview must retain its draft.");
    const stepId = active.metadata.draftStep.id;
    assertReleasedRDropGeneratedCode(active.code ?? "", sourceName, variableName);
    recordAcceptanceProgress(`${checkpointPrefix}:locator-start`);
    const codePreview = await waitForCodePreview(workbench, undefined, "R");
    recordAcceptanceProgress(`${checkpointPrefix}:locator-ready`);
    recordAcceptanceProgress(`${checkpointPrefix}:size-start`);
    const exactCodePreview = await ensureCodePreviewHeight(workbench, codePreview, 180);
    recordAcceptanceProgress(`${checkpointPrefix}:size-ready`);
    recordAcceptanceProgress(`${checkpointPrefix}:reveal-start`);
    const sourceLine = `    keep <- setdiff(names(df), c(${JSON.stringify(sourceName)}))`;
    assertReleasedRDropGeneratedCode(
      await revealCodePreviewExactLogicalLine(exactCodePreview, sourceLine),
      sourceName,
      variableName
    );
    recordAcceptanceProgress(`${checkpointPrefix}:reveal-complete`);
    return {
      app: await releasedRSessionApp(workbench, testing, sessionId, "the native R Drop Columns preview"),
      stepId
    };
  }

  async function previewReleasedRRename(
    testing: TestApi,
    workbench: Page,
    app: Locator,
    sessionId: string,
    sourceName: string,
    newName: string,
    replacement?: Readonly<{ replaceStepId: string; previousName: string }>,
    variableName = "orders_frame"
  ): Promise<Readonly<{ app: Locator; stepId: string }>> {
    let dialog: Locator;
    if (replacement) {
      await app.getByRole("button", { name: "Edit latest", exact: true }).click();
      dialog = app.getByRole("dialog", { name: "Edit cleaning step" });
    } else {
      const opened = await openReleasedROperationPicker(testing, workbench, sessionId);
      app = opened.app;
      dialog = opened.dialog;
      await dialog.getByRole("button", { name: /^Rename column/u }).click();
    }
    const dialogDeadline = Date.now() + 10_000;
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
    if (replacement) {
      dialog = await bindReleasedROperationDialog(testing, dialog, sessionId, Math.max(1, dialogDeadline - Date.now()));
    }
    const column = dialog.getByLabel("Column", { exact: true });
    await column.waitFor({ state: "visible", timeout: 10_000 });
    if (replacement) {
      assert.equal((await column.locator("option:checked").innerText()).trim(), sourceName);
    } else {
      await column.selectOption({ label: sourceName });
    }
    const target = dialog.getByLabel("New name", { exact: true });
    if (replacement) assert.equal(await target.inputValue(), replacement.previousName);
    await target.fill(newName);
    await dialog.getByRole("button", { name: "Preview changes", exact: true }).click();
    await waitFor(
      () => {
        const active = testing.activeSession();
        const draft = active?.metadata.draftStep;
        return (
          active?.sessionId === sessionId &&
          draft?.kind === "renameColumn" &&
          draft.params.column.name === sourceName &&
          draft.params.newName === newName &&
          active.metadata.schema[0]?.name === newName &&
          (replacement
            ? active.metadata.draftReplacesStepId === replacement.replaceStepId &&
              draft.id === replacement.replaceStepId &&
              active.metadata.steps.length === 1
            : active.metadata.draftReplacesStepId === undefined && active.metadata.steps.length === 0)
        );
      },
      30_000,
      `the native R ${replacement ? "replacement" : "new"} rename preview`
    );
    await dialog.waitFor({ state: "hidden", timeout: 10_000 });
    const active = testing.activeSession();
    assert.ok(active?.metadata.draftStep, "The native R rename preview must retain its draft step.");
    const stepId = active.metadata.draftStep.id;
    if (replacement) assert.equal(stepId, replacement.replaceStepId);
    const expectedCode = active.code ?? "";
    const source = active.metadata.source;
    if (source.kind === "file") assert.ok(source.path, "The R file preview must retain its exact input path.");
    const generatedSource =
      source.kind === "file"
        ? {
            path: source.path!,
            header: source.importOptions?.hasHeader ?? true,
            delimiter: source.importOptions?.delimiter ?? (/\.tsv$/iu.test(source.path!) ? "\t" : ","),
            encoding: source.importOptions?.encoding === "utf8" ? "utf-8" : (source.importOptions?.encoding ?? "utf-8"),
            quoteChar: source.importOptions?.quoteChar ?? '"'
          }
        : variableName;
    assertReleasedRGeneratedCode(expectedCode, newName, generatedSource);
    const expectedCodeReceipt = codePreviewDocumentReceipt(expectedCode);
    await releasedRSessionApp(
      workbench,
      testing,
      sessionId,
      "The native R rename preview must be acknowledged by its exact renderer."
    );
    const acknowledged = testing.activeSession();
    assert.equal(
      acknowledged?.sessionId,
      sessionId,
      "The acknowledged R rename preview must retain its exact session."
    );
    assertExactCodePreviewReceipt(
      codePreviewDocumentReceipt(acknowledged?.code ?? ""),
      expectedCodeReceipt,
      "The acknowledged R rename host document"
    );
    const exactCodePreview = await acquireCurrentExactCodePreviewGeneration(
      workbench,
      "R",
      expectedCodeReceipt,
      Date.now() + WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
    );
    assertReleasedRGeneratedCode(await revealCodePreviewText(exactCodePreview, newName), newName, generatedSource);
    return {
      app: await releasedRSessionApp(workbench, testing, sessionId, "the native R rename preview"),
      stepId
    };
  }

  return Object.freeze({ previewReleasedRDrop, previewReleasedRRename });
}
