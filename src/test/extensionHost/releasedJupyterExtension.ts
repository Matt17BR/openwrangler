import * as assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { Frame, Locator, Page } from "playwright-core";
import type { Jupyter, JupyterServerCollection } from "@vscode/jupyter-extension";
import { normalizeNotebookOutputPayload, OPEN_WRANGLER_MIME_V2 } from "../../shared/notebookOutput";
import type { ColumnReference, FilterModel, SessionMetadata } from "../../shared/protocol";
import type { GridViewState } from "../../shared/viewState";
import { cleanupAcceptanceTemporaryDirectory } from "./acceptanceTemporaryDirectory";
import { failedAcceptanceProgressCheckpoint } from "./progress";
import {
  RELEASED_JUPYTER_DUCKDB_ALIVE_RESULT,
  RELEASED_JUPYTER_RESTART_RESULT,
  RELEASED_JUPYTER_SESSION_COUNT_RESULT,
  writeReleasedJupyterNotebook
} from "./releasedJupyterNotebookFixture";
import { RELEASED_JUPYTER_VARIABLES_PANDAS } from "./releasedJupyterVariables";
import { createReleasedPythonFileEntrypointJourney } from "./releasedPythonFileEntrypointJourney";
import { createReleasedPythonSourceCellJourney } from "./releasedPythonSourceCellJourney";
import type { ExtensionApi, TestApi } from "./extensionHostTestApi";
import type { PackagedProductSidebarScene } from "./workbenchLayout";
import {
  RELEASED_JUPYTER_EXTENSION_VERSION,
  type createReleasedJupyterHelpers,
  type ReleasedDuckDbRecoverySession,
  type ReleasedJupyterPhase
} from "./releasedJupyterHelpers";

interface NotebookRendererLoadSnapshot {
  readonly rendererResponses: readonly number[];
  readonly rendererRequestFailures: readonly string[];
  readonly pageErrors: readonly string[];
  readonly consoleErrors: readonly string[];
}

interface NotebookRendererLoadObserver {
  snapshot(): NotebookRendererLoadSnapshot;
  dispose(): void;
}

interface NotebookRendererButton {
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

type ReleasedJupyterHelpers = ReturnType<typeof createReleasedJupyterHelpers>;

export interface ReleasedJupyterExtensionDependencies extends Pick<
  ReleasedJupyterHelpers,
  | "assertExactOpenNotebookDocument"
  | "assertExactVisibleReleasedNotebookEditor"
  | "assertReleasedJupyterKernelIdentity"
  | "assertReleasedNotebookCodeInsertion"
  | "assertReleasedRemoteRuntimeTransfer"
  | "assertReleasedSessionPage"
  | "bestEffortReleasedJupyterCleanup"
  | "closeExactReleasedPythonInteractiveWindow"
  | "completedReleasedPythonSourceCells"
  | "dispatchReleasedJupyterVariableAction"
  | "executeReleasedNotebookCell"
  | "exerciseFirstNotebookResultBeforeFormatterConsent"
  | "exerciseReleasedJupyterRestartReplay"
  | "invokeReleasedNotebookToolbarVariable"
  | "notebookCellOutputText"
  | "openReleasedRendererVariableSession"
  | "openReleasedVariableSession"
  | "registerReleasedRemoteJupyterServer"
  | "releasedJupyterKernelTarget"
  | "releasedJupyterQuickInputDiagnostics"
  | "releasedJupyterQuickPickRow"
  | "releasedJupyterRouteLabel"
  | "releasedNotebookJsonResult"
  | "releasedNotebookSetupResult"
  | "releasedPythonEntrypointDiagnostics"
  | "releasedPythonFailureNotification"
  | "releasedPythonSourceCells"
  | "selectReleasedJupyterKernel"
  | "showExactReleasedNotebook"
  | "visibleReleasedJupyterConsentCount"
  | "visibleReleasedJupyterQuickInput"
  | "waitForReleasedJupyterConsent"
  | "waitForReleasedVariableSession"
  | "waitForStableReleasedJupyterSessionCount"
  | "withBoundedAcceptancePromise"
> {
  readonly arrangePackagedProductSidebar: (workbench: Page, scene: PackagedProductSidebarScene) => Promise<Locator>;
  readonly captureReleasedJupyterDuckDbRelation: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    filterModel: FilterModel,
    outputDirectory: string
  ) => Promise<void>;
  readonly captureReleasedJupyterPandasPreview: (
    workbench: Page,
    rendererButton: NotebookRendererButton,
    outputDirectory: string
  ) => Promise<void>;
  readonly captureReleasedJupyterPolarsDraft: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string
  ) => Promise<void>;
  readonly captureReleasedJupyterVariablePicker: (
    workbench: Page,
    notebook: vscode.NotebookDocument,
    outputDirectory: string
  ) => Promise<void>;
  readonly prepareReleasedJupyterScreenshotWorkbench: (
    workbench: Page,
    notebook: vscode.NotebookDocument,
    notebookEditor: vscode.NotebookEditor,
    options?: { readonly isolateShowcaseCell?: boolean }
  ) => Promise<() => Promise<void>>;
  readonly GRID_COLUMN_WINDOW: Readonly<{ columnOffset: number; columnLimit: number }>;
  readonly OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS: number;
  readonly RELEASED_JUPYTER_VARIABLE_DISCOVERY_TIMEOUT_MS: number;
  readonly SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS: number;
  readonly WORKBENCH_PLAYWRIGHT_TIMEOUT_MS: number;
  readonly activeEditorTabDiagnostic: () => Record<string, boolean | string>;
  readonly assertViewingDuckDbRelationCapabilities: (
    capabilities: SessionMetadata["capabilities"],
    context: string
  ) => void;
  readonly closeReleasedJupyterSessionTabs: () => Promise<void>;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly connectToEditorWorkbench: () => Promise<Page>;
  readonly disposePackagedSessionPanel: (testing: TestApi, sessionId: string, description: string) => Promise<void>;
  readonly getLastAcceptanceProgressCheckpoint: () => string | undefined;
  readonly observeNotebookRendererLoad: (workbench: Page) => NotebookRendererLoadObserver;
  readonly prepareVisibleApplyDiagnostics: (
    testing: TestApi,
    app: Locator,
    expected: Readonly<{ sessionId: string; revision: number; stepId: string }>
  ) => Promise<() => Promise<string>>;
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly releasedJupyterSessionTabs: () => vscode.Tab[];
  readonly releasedNotebookRendererHostDiagnostics: (
    notebook: vscode.NotebookDocument,
    cellIndex: number
  ) => Record<string, boolean | number>;
  readonly synchronizedSessionApp: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    context: string,
    timeoutMs?: number
  ) => Promise<Locator>;
  readonly textDocumentTab: (uri: vscode.Uri) => vscode.Tab | undefined;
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
}

export function createReleasedJupyterExtension(deps: ReleasedJupyterExtensionDependencies) {
  const {
    GRID_COLUMN_WINDOW,
    OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
    RELEASED_JUPYTER_VARIABLE_DISCOVERY_TIMEOUT_MS,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
    activeEditorTabDiagnostic,
    arrangePackagedProductSidebar,
    assertExactOpenNotebookDocument,
    assertExactVisibleReleasedNotebookEditor,
    assertReleasedJupyterKernelIdentity,
    assertReleasedNotebookCodeInsertion,
    assertReleasedRemoteRuntimeTransfer,
    assertReleasedSessionPage,
    assertViewingDuckDbRelationCapabilities,
    bestEffortReleasedJupyterCleanup,
    captureReleasedJupyterDuckDbRelation,
    captureReleasedJupyterPandasPreview,
    captureReleasedJupyterPolarsDraft,
    captureReleasedJupyterVariablePicker,
    closeExactReleasedPythonInteractiveWindow,
    closeReleasedJupyterSessionTabs,
    columnReference,
    completedReleasedPythonSourceCells,
    connectToEditorWorkbench,
    dispatchReleasedJupyterVariableAction,
    disposePackagedSessionPanel,
    executeReleasedNotebookCell,
    exerciseFirstNotebookResultBeforeFormatterConsent,
    exerciseReleasedJupyterRestartReplay,
    getLastAcceptanceProgressCheckpoint,
    invokeReleasedNotebookToolbarVariable,
    notebookCellOutputText,
    observeNotebookRendererLoad,
    openReleasedRendererVariableSession,
    openReleasedVariableSession,
    prepareReleasedJupyterScreenshotWorkbench,
    prepareVisibleApplyDiagnostics,
    recordAcceptanceProgress,
    registerReleasedRemoteJupyterServer,
    releasedJupyterKernelTarget,
    releasedJupyterQuickInputDiagnostics,
    releasedJupyterQuickPickRow,
    releasedJupyterRouteLabel,
    releasedJupyterSessionTabs,
    releasedNotebookJsonResult,
    releasedNotebookRendererHostDiagnostics,
    releasedNotebookSetupResult,
    releasedPythonEntrypointDiagnostics,
    releasedPythonFailureNotification,
    releasedPythonSourceCells,
    selectReleasedJupyterKernel,
    showExactReleasedNotebook,
    synchronizedSessionApp,
    textDocumentTab,
    visibleReleasedJupyterConsentCount,
    visibleReleasedJupyterQuickInput,
    waitFor,
    waitForNotebookRendererButton,
    waitForReleasedJupyterConsent,
    waitForReleasedVariableSession,
    waitForStableReleasedJupyterSessionCount,
    withBoundedAcceptancePromise
  } = deps;

  async function exerciseReleasedJupyterExtension(
    testing: TestApi,
    extension: vscode.Extension<ExtensionApi>,
    phase: ReleasedJupyterPhase,
    testPython: string
  ): Promise<void> {
    assert.equal(
      testing.diagnostics().sessionCount,
      0,
      "Released Jupyter acceptance must start without a retained Open Wrangler session."
    );
    assert.ok(
      !((extension.packageJSON.extensionDependencies as string[] | undefined) ?? []).includes("ms-toolsai.jupyter"),
      "File-backed Open Wrangler use must not acquire a hard Jupyter extension dependency."
    );
    const jupyterExtension = vscode.extensions.getExtension<Jupyter>("ms-toolsai.jupyter");
    assert.ok(jupyterExtension, "The pinned released Microsoft Jupyter extension must be installed.");
    assert.equal(jupyterExtension.packageJSON.publisher, "ms-toolsai");
    assert.equal(jupyterExtension.packageJSON.name, "jupyter");
    assert.equal(
      jupyterExtension.packageJSON.version,
      RELEASED_JUPYTER_EXTENSION_VERSION,
      "Released-kernel acceptance must not float to an unreviewed Jupyter build."
    );
    assert.notEqual(
      jupyterExtension.packageJSON.displayName,
      "Open Wrangler stable Jupyter API acceptance double",
      "The released-Jupyter phases must never load the local API double."
    );

    const kernelTarget = releasedJupyterKernelTarget(phase);
    const directory = mkdtempSync(path.join(tmpdir(), `openwrangler-released-jupyter-${phase}-`));
    const notebookPath = path.join(
      directory,
      phase === "jupyter-allow" && process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS
        ? "orders-analysis.ipynb"
        : `${phase}.ipynb`
    );
    const notebookUri = vscode.Uri.file(notebookPath);
    const setupMarker = `OPEN_WRANGLER_SETUP_${phase.replace("jupyter-", "").toUpperCase()}`;
    writeReleasedJupyterNotebook(notebookPath, setupMarker, kernelTarget, extension.extensionPath);
    const configuration = vscode.workspace.getConfiguration("openWrangler");
    const originalNotebookStartMode = configuration.get<"viewing" | "editing">("notebookStartMode", "viewing");
    const originalNotebookPreviewProvider = configuration.inspect<"ask" | "openWrangler" | "dataWrangler" | "disabled">(
      "notebookPreviewProvider"
    )?.workspaceValue;

    let notebook: vscode.NotebookDocument | undefined;
    let rendererLoadObserver: NotebookRendererLoadObserver | undefined;
    let remoteServerCollection: JupyterServerCollection | undefined;
    let duckdbRecoverySession: ReleasedDuckDbRecoverySession | undefined;
    let failureCheckpoint: string | undefined;
    try {
      await configuration.update("notebookPreviewProvider", "disabled", vscode.ConfigurationTarget.Workspace);
      recordAcceptanceProgress(`${phase}:notebook-open`);
      notebook = await vscode.workspace.openNotebookDocument(notebookUri);
      assertExactOpenNotebookDocument(notebook, "after opening the released-Jupyter fixture");
      const notebookEditor = await vscode.window.showNotebookDocument(notebook, { viewColumn: vscode.ViewColumn.One });
      assert.equal(
        notebookEditor.notebook,
        notebook,
        "The released-Jupyter fixture must retain its exact visible editor."
      );
      assertExactOpenNotebookDocument(notebook, "after showing the released-Jupyter fixture");

      const workbench = await connectToEditorWorkbench();
      rendererLoadObserver = observeNotebookRendererLoad(workbench);
      recordAcceptanceProgress(`${phase}:kernel-discovery`);
      const jupyterApi = await jupyterExtension.activate();
      assertExactOpenNotebookDocument(notebook, "after activating released Jupyter for kernel discovery");
      if (kernelTarget.remote) {
        remoteServerCollection = registerReleasedRemoteJupyterServer(jupyterApi, kernelTarget);
      }
      recordAcceptanceProgress(`${phase}:kernel-select`);
      await selectReleasedJupyterKernel(workbench, notebook, notebookEditor, phase, kernelTarget);
      recordAcceptanceProgress(`${phase}:kernel-selected`);

      const variableNotebookEditor = await showExactReleasedNotebook(notebook);
      recordAcceptanceProgress(`${phase}:kernel-start`);
      await executeReleasedNotebookCell(
        notebook,
        3,
        RELEASED_JUPYTER_RESTART_RESULT,
        `${phase}:kernel-warmup-cell`,
        variableNotebookEditor
      );
      const warmKernel = releasedNotebookJsonResult(
        notebook.cellAt(3),
        RELEASED_JUPYTER_RESTART_RESULT,
        "kernel warmup"
      );
      assert.equal(warmKernel.runtime, false, "The private kernel must not inherit Open Wrangler before bootstrap.");
      assert.equal(warmKernel.bootstrap, false, "The private kernel must not inherit Open Wrangler bootstrap state.");
      assert.equal(warmKernel.setup, null, "The private kernel warmup must run before the dataframe setup cell.");
      if (kernelTarget.remote) {
        assert.equal(warmKernel.remoteRunId, kernelTarget.remote.runId);
        assert.equal(warmKernel.hostname, kernelTarget.remote.hostname);
        assert.equal(warmKernel.hostExtensionVisible, false);
      }

      let initialKernelBeforeFormatter: Record<string, unknown> | undefined;
      if (phase === "jupyter-allow") {
        await executeReleasedNotebookCell(
          notebook,
          0,
          setupMarker,
          `${phase}:setup-cell-before-formatter`,
          variableNotebookEditor
        );
        initialKernelBeforeFormatter = releasedNotebookSetupResult(notebook.cellAt(0));
        assertReleasedJupyterKernelIdentity(initialKernelBeforeFormatter, kernelTarget, testPython);
        assert.equal(
          initialKernelBeforeFormatter.pid,
          warmKernel.pid,
          "Setup before formatter consent must retain the exact warmed kernel."
        );
        assert.equal(initialKernelBeforeFormatter.setup, setupMarker);
        assert.equal(initialKernelBeforeFormatter.duckdbConversionGuards, true);
        await exerciseFirstNotebookResultBeforeFormatterConsent(
          workbench,
          testing,
          notebook,
          variableNotebookEditor,
          jupyterApi
        );
      }

      assert.equal(
        releasedJupyterSessionTabs().length,
        0,
        "Automatic notebook-preview preparation must begin without creating an Open Wrangler session panel."
      );
      recordAcceptanceProgress(`${phase}:proactive-formatter`);
      await configuration.update("notebookPreviewProvider", "openWrangler", vscode.ConfigurationTarget.Workspace);

      if (phase === "jupyter-deny") {
        const consent = await waitForReleasedJupyterConsent(workbench, testing);
        assertExactOpenNotebookDocument(notebook, "while proactive formatter consent belongs to the fixture notebook");
        recordAcceptanceProgress("jupyter-deny:consent");
        await consent.deny.click();
        await consent.dialog.waitFor({ state: "hidden", timeout: 10_000 });
        await waitForStableReleasedJupyterSessionCount(testing, 0, 2_000, 10_000);
        assert.equal(testing.diagnostics().sessionCount, 0);
        assert.equal(
          releasedJupyterSessionTabs().length,
          0,
          "Denying proactive formatter access must not leave a session panel."
        );

        recordAcceptanceProgress("jupyter-deny:persisted-denial");
        assertExactOpenNotebookDocument(notebook, "before retrying the denied released Jupyter permission");
        await withBoundedAcceptancePromise(
          vscode.commands.executeCommand("openWrangler.launchDataViewer", {
            name: "duckdb_relation",
            type: "_duckdb.DuckDBPyRelation",
            fileName: notebook.uri
          }),
          SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
          "the persisted released-Jupyter denial retry"
        );
        assertExactOpenNotebookDocument(notebook, "after retrying the denied released Jupyter permission");
        const denialWarning = workbench
          .locator(
            ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible"
          )
          .filter({ hasText: "Open Wrangler could not prepare this notebook dataframe." })
          .first();
        await denialWarning.waitFor({ state: "visible", timeout: OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS });
        assert.match(await denialWarning.innerText(), /Check notebook kernel access, then open the dataframe again/u);
        assert.equal(releasedJupyterSessionTabs().length, 0, "Denied preparation must not create a live panel.");
        await waitForStableReleasedJupyterSessionCount(testing, 0, 2_000, 10_000);
        assert.equal(
          await visibleReleasedJupyterConsentCount(workbench),
          0,
          "A persisted Jupyter denial must fail without prompting again in the same isolated profile."
        );
        await closeReleasedJupyterSessionTabs();
        assert.equal(testing.diagnostics().sessionCount, 0);
        return;
      }

      if (phase !== "jupyter-allow") {
        const consent = await waitForReleasedJupyterConsent(workbench, testing);
        assertExactOpenNotebookDocument(notebook, "while proactive formatter consent belongs to the fixture notebook");
        recordAcceptanceProgress(`${phase}:consent`);
        await consent.allow.click();
        await consent.dialog.waitFor({ state: "hidden", timeout: 10_000 });
      } else {
        assert.equal(
          await visibleReleasedJupyterConsentCount(workbench),
          0,
          "The first-result action must settle kernel consent before the later formatter checks."
        );
      }
      assert.equal(
        releasedJupyterSessionTabs().length,
        0,
        "Allowing proactive formatter access must not create an Open Wrangler session panel."
      );

      if (initialKernelBeforeFormatter === undefined) {
        await executeReleasedNotebookCell(notebook, 0, setupMarker, `${phase}:setup-cell`, variableNotebookEditor);
      }
      assert.equal(
        jupyterExtension.isActive,
        true,
        "Executing the fixture must activate the released Jupyter extension."
      );
      const initialKernel = initialKernelBeforeFormatter ?? releasedNotebookSetupResult(notebook.cellAt(0));
      assertReleasedJupyterKernelIdentity(initialKernel, kernelTarget, testPython);
      assert.equal(initialKernel.pid, warmKernel.pid, "The formatter must remain on the exact warmed kernel.");
      assert.equal(initialKernel.setup, setupMarker);
      assert.equal(initialKernel.duckdbConversionGuards, true);

      recordAcceptanceProgress(`${phase}:proactive-mime-v2`);
      const renderedCell = new vscode.NotebookRange(1, 2);
      const executionEditor = await showExactReleasedNotebook(notebook);
      executionEditor.selection = renderedCell;
      executionEditor.selections = [renderedCell];
      executionEditor.revealRange(renderedCell, vscode.NotebookEditorRevealType.InCenter);
      await waitFor(
        () => executionEditor.visibleRanges.some((range) => range.start <= 1 && range.end > 1),
        WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
        "the released-Jupyter MIME cell to become visible before execution"
      );
      await executeReleasedNotebookCell(notebook, 1, undefined, `${phase}:proactive-mime-cell`, executionEditor);
      const pandasOutputMimes = notebook.cellAt(1).outputs.flatMap((output) => output.items.map((item) => item.mime));
      assert.ok(
        pandasOutputMimes.includes(OPEN_WRANGLER_MIME_V2),
        "Proactive formatter installation must emit Open Wrangler MIME v2 on the first cell run after it is enabled. " +
          `Actual MIME types: ${JSON.stringify(pandasOutputMimes)}. ` +
          `Output: ${JSON.stringify(notebookCellOutputText(notebook.cellAt(1)).slice(0, 2_000))}.`
      );
      assert.equal(
        pandasOutputMimes.includes("text/html"),
        false,
        `Formatter registration must suppress competing default dataframe HTML. Actual MIME types: ${JSON.stringify(
          pandasOutputMimes
        )}.`
      );
      const pandasMimeItem = notebook
        .cellAt(1)
        .outputs.flatMap((output) => output.items)
        .find((item) => item.mime === OPEN_WRANGLER_MIME_V2);
      assert.ok(pandasMimeItem, "The released-Jupyter dataframe output must retain its MIME v2 item.");
      const pandasMimePayload = normalizeNotebookOutputPayload(
        JSON.parse(new TextDecoder().decode(pandasMimeItem.data)) as unknown
      );
      assert.ok(pandasMimePayload, "The released-Jupyter MIME v2 item must satisfy the saved-output contract.");
      assert.equal(pandasMimePayload.metadata.source.label, "orders_preview_df");
      assert.equal(pandasMimePayload.metadata.source.variableName, "orders_preview_df");
      assert.deepEqual(pandasMimePayload.metadata.shape, { rows: 100_000, columns: 12 });
      assert.ok(
        pandasMimePayload.page.rows.length > 0 && pandasMimePayload.page.rows.length < 100_000,
        "The portable MIME output must retain a bounded captured preview instead of embedding the complete live frame."
      );
      const capturedShowcaseFirstValue = pandasMimePayload.page.rows[0]?.values[0]?.display;
      assert.equal(capturedShowcaseFirstValue, "2400001");
      assert.deepEqual(
        pandasMimePayload.metadata.schema.map((column) => column.name),
        [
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
        ]
      );
      assert.equal(
        testing.diagnostics().sessionCount,
        0,
        "Producing an automatic notebook preview must not implicitly open a dataframe session."
      );
      recordAcceptanceProgress(`${phase}:temporary-result-mime-v2`);
      const temporaryResultKernel = await jupyterApi.kernels.getKernel(notebook.uri);
      assert.ok(temporaryResultKernel, "The temporary-result check requires the exact active notebook kernel.");
      const temporaryResultCell = new vscode.NotebookRange(2, 3);
      executionEditor.selection = temporaryResultCell;
      executionEditor.selections = [temporaryResultCell];
      executionEditor.revealRange(temporaryResultCell, vscode.NotebookEditorRevealType.InCenter);
      await waitFor(
        () => executionEditor.visibleRanges.some((range) => range.start <= 2 && range.end > 2),
        WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
        "the temporary Pandas expression cell to become visible before its single execution"
      );
      await executeReleasedNotebookCell(notebook, 2, undefined, `${phase}:temporary-result-cell`, executionEditor);
      const temporaryMimeItem = notebook
        .cellAt(2)
        .outputs.flatMap((output) => output.items)
        .find((item) => item.mime === OPEN_WRANGLER_MIME_V2);
      assert.ok(
        temporaryMimeItem,
        "A single execution of an unassigned dataframe expression must emit Open Wrangler MIME v2."
      );
      const temporaryMimePayload = normalizeNotebookOutputPayload(
        JSON.parse(new TextDecoder().decode(temporaryMimeItem.data)) as unknown
      );
      assert.ok(temporaryMimePayload, "The temporary dataframe MIME item must satisfy the saved-output contract.");
      assert.equal(temporaryMimePayload.metadata.backend, "pandas");
      assert.equal(temporaryMimePayload.metadata.source.label, "DataFrame");
      assert.equal(temporaryMimePayload.metadata.source.kind, "notebookOutput");
      const temporaryResultHandle = temporaryMimePayload.metadata.source.variableName;
      assert.equal(typeof temporaryResultHandle, "string");
      if (typeof temporaryResultHandle !== "string") {
        throw new Error("The temporary dataframe MIME item did not include its live-result handle.");
      }
      assert.match(
        temporaryResultHandle,
        /^__openwrangler_live_result_[0-9a-f]{32}$/u,
        "An unassigned dataframe expression must publish an opaque live-result handle."
      );
      assert.deepEqual(temporaryMimePayload.metadata.shape, { rows: 3, columns: 12 });
      assert.equal(temporaryMimePayload.page.totalRows, 3);
      assert.equal(temporaryMimePayload.page.rows[0]?.values[0]?.display, "2499998");
      assert.equal(temporaryMimePayload.page.rows[2]?.values[0]?.display, "2500000");
      assert.equal(
        testing.diagnostics().sessionCount,
        0,
        "Rendering a temporary dataframe result must not open a session before the user clicks its action."
      );

      let temporaryRendererButton: NotebookRendererButton;
      try {
        temporaryRendererButton = await waitForNotebookRendererButton(workbench, "DataFrame", "Open in Open Wrangler");
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} Host: ${JSON.stringify(
            releasedNotebookRendererHostDiagnostics(notebook, 2)
          )} Browser: ${JSON.stringify(rendererLoadObserver.snapshot())}`
        );
      }
      let temporaryResultSession: NonNullable<ReturnType<TestApi["activeSession"]>>;
      try {
        temporaryResultSession = await openReleasedRendererVariableSession(
          temporaryRendererButton,
          workbench,
          testing,
          notebook,
          {
            name: temporaryResultHandle,
            type: "DataFrame",
            backend: "pandas",
            firstValue: "2499998"
          },
          "the exact temporary Pandas expression opened from its physical renderer action",
          `${phase}:temporary-result-inline`
        );
      } finally {
        await temporaryRendererButton.dispose();
      }
      try {
        assert.equal(temporaryResultSession.metadata.source.kind, "notebookVariable");
        assert.equal(temporaryResultSession.metadata.source.variableName, temporaryResultHandle);
        assert.equal(temporaryResultSession.metadata.source.label, "DataFrame");
        assert.equal(temporaryResultSession.metadata.source.uri, notebook.uri.toString());
        assert.notEqual(
          temporaryResultSession.sessionId,
          temporaryMimePayload.metadata.sessionId,
          "The primary renderer action must open a live kernel session rather than its saved inline snapshot."
        );
        assert.deepEqual(temporaryResultSession.metadata.shape, { rows: 3, columns: 12 });
        assert.deepEqual(temporaryResultSession.metadata.filteredShape, { rows: 3, columns: 12 });
        const temporaryPage = await testing.request(
          {
            kind: "getPage",
            columnOffset: 0,
            columnLimit: 12,
            viewRequestId: "released-jupyter-temporary-result-page",
            sessionId: temporaryResultSession.sessionId,
            revision: temporaryResultSession.metadata.revision,
            offset: 0,
            limit: 3,
            filterModel: temporaryResultSession.metadata.filterModel
          },
          { ephemeralPage: true }
        );
        assert.equal(
          temporaryPage.kind,
          "page",
          temporaryPage.kind === "error"
            ? `Temporary-result page failed (${temporaryPage.code.slice(0, 80)}, recoverable=${temporaryPage.recoverable}).`
            : "The temporary-result live page must resolve."
        );
        if (temporaryPage.kind !== "page") throw new Error("The temporary-result live page did not resolve.");
        assert.equal(temporaryPage.page.totalRows, 3);
        assert.equal(temporaryPage.page.rows[0]?.values[0]?.display, "2499998");
        assert.equal(temporaryPage.page.rows[2]?.values[0]?.display, "2500000");
        assertExactOpenNotebookDocument(notebook, "after opening its temporary dataframe result");
        assert.equal(
          await jupyterApi.kernels.getKernel(notebook.uri),
          temporaryResultKernel,
          "Opening a temporary result must retain the exact originating notebook kernel."
        );
      } finally {
        await disposePackagedSessionPanel(
          testing,
          temporaryResultSession.sessionId,
          "the released-Jupyter temporary dataframe session"
        );
      }

      await showExactReleasedNotebook(notebook);
      assertExactVisibleReleasedNotebookEditor(
        notebook,
        variableNotebookEditor,
        "immediately before opening Jupyter Variables actions"
      );
      await configuration.update("notebookStartMode", "editing", vscode.ConfigurationTarget.Workspace);

      // The remote journey exercises the DuckDB relation below.
      if (!kernelTarget.remote) {
        recordAcceptanceProgress(`${phase}:duckdb-variables-action`);
        const duckdbRelation = {
          name: "duckdb_relation",
          type: "_duckdb.DuckDBPyRelation",
          backend: "duckdb",
          firstValue: "3400001"
        } as const;
        await dispatchReleasedJupyterVariableAction(workbench, notebook, duckdbRelation, `${phase}:duckdb-variables`);
        const duckdbVariablesRelation = await waitForReleasedVariableSession(
          workbench,
          testing,
          notebook,
          duckdbRelation,
          "the exact DuckDB relation opened from Jupyter Variables"
        );
        assert.equal(
          duckdbVariablesRelation.metadata.mode,
          "editing",
          "A DuckDB relation opened from Jupyter Variables must follow the Editing start mode."
        );
        assert.deepEqual(duckdbVariablesRelation.metadata.shape, { rows: 100_000, columns: 4 });
        await assertReleasedSessionPage(
          testing,
          duckdbVariablesRelation,
          "3400001",
          "released-jupyter-duckdb-variables-native-page"
        );
        const duckdbSortPreview = await testing.request({
          kind: "previewStep",
          ...GRID_COLUMN_WINDOW,
          sessionId: duckdbVariablesRelation.sessionId,
          revision: duckdbVariablesRelation.metadata.revision,
          step: {
            id: "released-jupyter-duckdb-sort",
            kind: "sortRows",
            params: {
              rules: [
                {
                  column: columnReference(duckdbVariablesRelation.metadata, "order_id"),
                  direction: "desc",
                  nulls: "last"
                }
              ]
            }
          },
          offset: 0,
          limit: 10
        });
        assert.equal(duckdbSortPreview.kind, "stepPreview");
        if (duckdbSortPreview.kind !== "stepPreview") throw new Error("The native DuckDB sort did not preview.");
        const duckdbSorted = await testing.request({
          kind: "applyDraft",
          ...GRID_COLUMN_WINDOW,
          sessionId: duckdbVariablesRelation.sessionId,
          revision: duckdbSortPreview.revision,
          offset: 0,
          limit: 10
        });
        assert.equal(duckdbSorted.kind, "planUpdated");
        if (duckdbSorted.kind !== "planUpdated") throw new Error("The native DuckDB sort did not apply.");
        assert.equal(duckdbSorted.page.rows[0]?.values[0]?.display, "3500000");
        assert.match(duckdbSorted.code, /def clean_data\(df\):/u);
        assert.equal(duckdbSorted.code.includes("pandas"), false, "DuckDB cleaning code must stay native.");
        const duckdbUnsorted = await testing.request({
          kind: "undoStep",
          ...GRID_COLUMN_WINDOW,
          sessionId: duckdbVariablesRelation.sessionId,
          revision: duckdbSorted.revision,
          offset: 0,
          limit: 10
        });
        assert.equal(duckdbUnsorted.kind, "planUpdated");
        if (duckdbUnsorted.kind !== "planUpdated") throw new Error("The native DuckDB sort did not undo.");
        assert.deepEqual(duckdbUnsorted.metadata.steps, [], "The inline Viewing open below requires no saved steps.");
        await disposePackagedSessionPanel(
          testing,
          duckdbVariablesRelation.sessionId,
          "the released-Jupyter DuckDB relation opened from Jupyter Variables"
        );
      }

      assertExactOpenNotebookDocument(
        notebook,
        `before resolving the ${RELEASED_JUPYTER_VARIABLES_PANDAS.name} action from Jupyter Variables`
      );

      recordAcceptanceProgress(`${phase}:variables-action`);
      await dispatchReleasedJupyterVariableAction(
        workbench,
        notebook,
        RELEASED_JUPYTER_VARIABLES_PANDAS,
        `${phase}:variables`
      );
      recordAcceptanceProgress(`${phase}:variables-delegation-dispatched`);
      recordAcceptanceProgress(`${phase}:variables-panel-created`);
      const pandasFrame = await waitForReleasedVariableSession(
        workbench,
        testing,
        notebook,
        RELEASED_JUPYTER_VARIABLES_PANDAS,
        "the complete canonical orders_df opened from Jupyter Variables"
      );
      assert.equal(pandasFrame.metadata.mode, "editing");

      recordAcceptanceProgress(`${phase}:pandas-dataframe`);
      await assertReleasedSessionPage(
        testing,
        pandasFrame,
        RELEASED_JUPYTER_VARIABLES_PANDAS.firstValue,
        "released-jupyter-pandas-dataframe"
      );
      if (kernelTarget.remote) {
        await assertReleasedRemoteRuntimeTransfer(notebook, kernelTarget, extension.extensionPath, phase);
      }
      await assertReleasedNotebookCodeInsertion(
        testing,
        notebook,
        pandasFrame,
        RELEASED_JUPYTER_VARIABLES_PANDAS.name,
        RELEASED_JUPYTER_VARIABLES_PANDAS.insertionInputColumn,
        RELEASED_JUPYTER_VARIABLES_PANDAS.insertionOutputColumn,
        phase
      );
      await disposePackagedSessionPanel(
        testing,
        pandasFrame.sessionId,
        "the released-Jupyter Pandas DataFrame session"
      );
      await configuration.update("notebookStartMode", originalNotebookStartMode, vscode.ConfigurationTarget.Workspace);

      recordAcceptanceProgress(`${phase}:polars-series-toolbar`);
      await showExactReleasedNotebook(notebook);
      await invokeReleasedNotebookToolbarVariable(workbench, notebook, "polars_series");
      const polarsSeries = await waitForReleasedVariableSession(
        workbench,
        testing,
        notebook,
        { name: "polars_series", type: "polars.series.series.Series", backend: "polars", firstValue: "7" },
        "the Polars Series opened from the real Open Wrangler notebook toolbar"
      );
      await assertReleasedSessionPage(testing, polarsSeries, "7", "released-jupyter-polars-series");
      assert.equal(polarsSeries.metadata.mode, "viewing", "Released notebook sessions must default to viewing mode.");
      await disposePackagedSessionPanel(testing, polarsSeries.sessionId, "the released-Jupyter Polars Series");

      const rendererEditor = await showExactReleasedNotebook(notebook);
      rendererEditor.selection = renderedCell;
      rendererEditor.selections = [renderedCell];
      rendererEditor.revealRange(renderedCell, vscode.NotebookEditorRevealType.InCenter);
      assertExactVisibleReleasedNotebookEditor(
        notebook,
        rendererEditor,
        "after revealing the released-Jupyter MIME renderer"
      );
      recordAcceptanceProgress(`${phase}:mime-renderer-revealed`);
      const screenshotOutput = process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS;
      const restoreScreenshotWorkbench =
        phase === "jupyter-allow" && screenshotOutput
          ? await prepareReleasedJupyterScreenshotWorkbench(workbench, notebook, rendererEditor, {
              isolateShowcaseCell: true
            })
          : undefined;
      try {
        if (phase === "jupyter-allow" && screenshotOutput) {
          await captureReleasedJupyterVariablePicker(workbench, notebook, screenshotOutput);
        }
        let rendererButton: NotebookRendererButton;
        try {
          rendererButton = await waitForNotebookRendererButton(workbench, "orders_preview_df", "Open in Open Wrangler");
        } catch (error) {
          throw new Error(
            `${error instanceof Error ? error.message : String(error)} Host: ${JSON.stringify(
              releasedNotebookRendererHostDiagnostics(notebook, 1)
            )} Browser: ${JSON.stringify(rendererLoadObserver.snapshot())}`
          );
        }
        if (phase === "jupyter-allow" && screenshotOutput) {
          await captureReleasedJupyterPandasPreview(workbench, rendererButton, screenshotOutput);
        }
        let liveShowcase: NonNullable<ReturnType<TestApi["activeSession"]>>;
        try {
          liveShowcase = await openReleasedRendererVariableSession(
            rendererButton,
            workbench,
            testing,
            notebook,
            { name: "orders_preview_df", type: "DataFrame", backend: "pandas", firstValue: "2400001" },
            "the complete current orders_preview_df opened from the primary MIME-v2 renderer action",
            `${phase}:orders-inline`
          );
        } finally {
          await rendererButton.dispose();
        }
        assert.equal(liveShowcase.metadata.mode, "viewing");
        assert.deepEqual(liveShowcase.metadata.shape, { rows: 100_000, columns: 12 });
        assert.deepEqual(liveShowcase.metadata.filteredShape, liveShowcase.metadata.shape);
        assert.equal(liveShowcase.metadata.capabilities.notebookInsert, true);
        await assertReleasedSessionPage(
          testing,
          liveShowcase,
          capturedShowcaseFirstValue,
          "released-jupyter-renderer-live-notebook-showcase"
        );
        await disposePackagedSessionPanel(
          testing,
          liveShowcase.sessionId,
          "the released-Jupyter live MIME-linked dataframe session"
        );
      } finally {
        await restoreScreenshotWorkbench?.();
      }

      recordAcceptanceProgress(`${phase}:duckdb-inline`);
      const duckdbCellRange = new vscode.NotebookRange(5, 6);
      const duckdbRendererEditor = await showExactReleasedNotebook(notebook);
      duckdbRendererEditor.selection = duckdbCellRange;
      duckdbRendererEditor.selections = [duckdbCellRange];
      duckdbRendererEditor.revealRange(duckdbCellRange, vscode.NotebookEditorRevealType.InCenter);
      await waitFor(
        () => duckdbRendererEditor.visibleRanges.some((range) => range.start <= 5 && range.end > 5),
        WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
        "the native DuckDB MIME cell to become visible before execution"
      );
      await executeReleasedNotebookCell(notebook, 5, undefined, `${phase}:duckdb-mime-cell`, duckdbRendererEditor);
      const duckdbOutputMimes = notebook.cellAt(5).outputs.flatMap((output) => output.items.map((item) => item.mime));
      assert.ok(
        duckdbOutputMimes.includes(OPEN_WRANGLER_MIME_V2),
        `The exact DuckDB relation must emit Open Wrangler MIME v2. Actual MIME types: ${JSON.stringify(
          duckdbOutputMimes
        )}.`
      );
      assert.equal(
        duckdbOutputMimes.includes("text/html"),
        false,
        "The native DuckDB formatter must suppress the competing default HTML representation."
      );
      const duckdbMimeItem = notebook
        .cellAt(5)
        .outputs.flatMap((output) => output.items)
        .find((item) => item.mime === OPEN_WRANGLER_MIME_V2);
      assert.ok(duckdbMimeItem, "The exact DuckDB relation output must retain its MIME-v2 item.");
      const duckdbMimePayload = normalizeNotebookOutputPayload(
        JSON.parse(new TextDecoder().decode(duckdbMimeItem.data)) as unknown
      );
      assert.ok(duckdbMimePayload, "The DuckDB MIME-v2 item must satisfy the saved-output contract.");
      assert.equal(duckdbMimePayload.metadata.backend, "duckdb");
      assert.equal(duckdbMimePayload.metadata.source.label, "duckdb_relation");
      assert.equal(duckdbMimePayload.metadata.source.variableName, "duckdb_relation");
      assert.deepEqual(duckdbMimePayload.metadata.shape, { rows: 100_000, columns: 4 });
      assert.ok(
        duckdbMimePayload.page.rows.length > 0 && duckdbMimePayload.page.rows.length < 100_000,
        "The portable DuckDB table must remain a bounded inline preview before its live action is used."
      );

      await configuration.update("notebookStartMode", "viewing", vscode.ConfigurationTarget.Workspace);
      try {
        const duckdbRendererButton = await waitForNotebookRendererButton(
          workbench,
          "duckdb_relation",
          "Open in Open Wrangler"
        );
        let duckdbRelation: NonNullable<ReturnType<TestApi["activeSession"]>>;
        try {
          duckdbRelation = await openReleasedRendererVariableSession(
            duckdbRendererButton,
            workbench,
            testing,
            notebook,
            {
              name: "duckdb_relation",
              type: "_duckdb.DuckDBPyRelation",
              backend: "duckdb",
              firstValue: "3400001"
            },
            "the complete connection-private DuckDB relation opened from its primary inline action",
            `${phase}:duckdb-inline`
          );
        } finally {
          await duckdbRendererButton.dispose();
        }
        assert.equal(
          duckdbRelation.metadata.mode,
          "viewing",
          "A live DuckDB relation must follow the Viewing start mode."
        );
        assert.deepEqual(duckdbRelation.metadata.shape, { rows: 100_000, columns: 4 });
        assert.deepEqual(duckdbRelation.metadata.filteredShape, duckdbRelation.metadata.shape);
        assertViewingDuckDbRelationCapabilities(
          duckdbRelation.metadata.capabilities,
          "The inline DuckDB relation must offer Editing without enabling cleaning in Viewing."
        );
        await assertReleasedSessionPage(testing, duckdbRelation, "3400001", "released-jupyter-duckdb-native-page");
        await synchronizedSessionApp(
          workbench,
          testing,
          duckdbRelation.sessionId,
          "The released-Jupyter DuckDB panel must finish opening before its view changes.",
          OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS
        );

        const farDuckdbPage = await testing.request(
          {
            kind: "getPage",
            columnOffset: 0,
            columnLimit: 4,
            viewRequestId: "released-jupyter-duckdb-native-far-page",
            sessionId: duckdbRelation.sessionId,
            revision: duckdbRelation.metadata.revision,
            offset: 99_990,
            limit: 10,
            filterModel: duckdbRelation.metadata.filterModel
          },
          { ephemeralPage: true }
        );
        assert.equal(
          farDuckdbPage.kind,
          "page",
          farDuckdbPage.kind === "error"
            ? `Far native DuckDB page failed (${farDuckdbPage.code.slice(0, 80)}, recoverable=${farDuckdbPage.recoverable}).`
            : "Far native DuckDB page must resolve."
        );
        if (farDuckdbPage.kind !== "page") throw new Error("The far native DuckDB page did not resolve.");
        assert.equal(farDuckdbPage.page.totalRows, 100_000);
        assert.equal(farDuckdbPage.page.rows[0]?.values[0]?.display, "3499991");
        assert.equal(farDuckdbPage.page.rows[9]?.values[0]?.display, "3500000");

        const filteredDuckdbModel: FilterModel = {
          logic: "and",
          filters: [
            {
              column: "market",
              type: "string",
              logic: "and",
              predicates: [{ kind: "predicate", operator: "equals", value: "DACH" }]
            }
          ],
          sort: [
            { column: "order_id", direction: "desc", nulls: "last" },
            { column: "revenue", direction: "asc", nulls: "last" }
          ]
        };
        const filteredDuckdbPage = await testing.request({
          kind: "getPage",
          columnOffset: 0,
          columnLimit: 4,
          viewRequestId: "released-jupyter-duckdb-native-filter-sort",
          sessionId: duckdbRelation.sessionId,
          revision: farDuckdbPage.revision,
          offset: 0,
          limit: 10,
          filterModel: filteredDuckdbModel
        });
        assert.equal(
          filteredDuckdbPage.kind,
          "page",
          filteredDuckdbPage.kind === "error"
            ? `Filtered native DuckDB page failed (${filteredDuckdbPage.code.slice(0, 80)}, recoverable=${filteredDuckdbPage.recoverable}).`
            : "Filtered native DuckDB page must resolve."
        );
        if (filteredDuckdbPage.kind !== "page") {
          throw new Error("The filtered and sorted native DuckDB page did not resolve.");
        }
        assert.equal(filteredDuckdbPage.page.totalRows, 25_000);
        assert.equal(filteredDuckdbPage.page.rows[0]?.values[0]?.display, "3499997");
        assert.equal(filteredDuckdbPage.page.rows[0]?.values[1]?.display, "DACH");

        const duckdbRevenue = columnReference(duckdbRelation.metadata, "revenue");
        const duckdbSummary = await testing.request({
          kind: "getSummary",
          sessionId: duckdbRelation.sessionId,
          revision: filteredDuckdbPage.revision,
          viewRequestId: "released-jupyter-duckdb-native-summary",
          filterModel: filteredDuckdbModel,
          columnIds: [duckdbRevenue.id]
        });
        assert.equal(duckdbSummary.kind, "summary");
        if (duckdbSummary.kind !== "summary") throw new Error("The native DuckDB summary did not resolve.");
        assert.equal(duckdbSummary.summaries[0]?.totalCount, 25_000);
        assert.equal(duckdbSummary.summaries[0]?.numeric?.min, 100.5);
        assert.equal(duckdbSummary.summaries[0]?.numeric?.max, 5_099.94);
        if (phase === "jupyter-allow" && screenshotOutput) {
          await captureReleasedJupyterDuckDbRelation(
            workbench,
            testing,
            duckdbRelation.sessionId,
            filteredDuckdbModel,
            screenshotOutput
          );
        }

        await disposePackagedSessionPanel(
          testing,
          duckdbRelation.sessionId,
          "the released-Jupyter native DuckDB relation session"
        );
        const duckdbAliveEditor = await showExactReleasedNotebook(notebook);
        await executeReleasedNotebookCell(
          notebook,
          6,
          RELEASED_JUPYTER_DUCKDB_ALIVE_RESULT,
          `${phase}:duckdb-user-relation-after-close`,
          duckdbAliveEditor
        );
        const duckdbAlive = releasedNotebookJsonResult(
          notebook.cellAt(6),
          RELEASED_JUPYTER_DUCKDB_ALIVE_RESULT,
          "DuckDB user relation after Open Wrangler close"
        );
        assert.equal(duckdbAlive.count, 100_000);
        assert.equal(duckdbAlive.connectionCount, 100_000);
        assert.equal(duckdbAlive.first, 3_400_001);
        assert.equal(duckdbAlive.conversionGuards, true);

        recordAcceptanceProgress(`${phase}:duckdb-toolbar-reopen`);
        await showExactReleasedNotebook(notebook);
        await invokeReleasedNotebookToolbarVariable(workbench, notebook, "duckdb_relation");
        const reopenedDuckdbRelation = await waitForReleasedVariableSession(
          workbench,
          testing,
          notebook,
          {
            name: "duckdb_relation",
            type: "_duckdb.DuckDBPyRelation",
            backend: "duckdb",
            firstValue: "3400001"
          },
          "the exact DuckDB relation reopened from the Open Wrangler notebook toolbar"
        );
        assert.equal(reopenedDuckdbRelation.metadata.mode, "viewing");
        assert.deepEqual(
          reopenedDuckdbRelation.metadata.filterModel,
          filteredDuckdbModel,
          "Reopening the same live DuckDB variable must restore its confirmed viewing state."
        );
        assert.deepEqual(reopenedDuckdbRelation.metadata.filteredShape, { rows: 25_000, columns: 4 });
        await assertReleasedSessionPage(
          testing,
          reopenedDuckdbRelation,
          "3499997",
          "released-jupyter-duckdb-toolbar-restored-page"
        );
        await synchronizedSessionApp(
          workbench,
          testing,
          reopenedDuckdbRelation.sessionId,
          "The reopened DuckDB panel must finish restoring its view before the filter is cleared.",
          OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS
        );

        const unfilteredReopenedDuckdbPage = await testing.request({
          kind: "getPage",
          columnOffset: 0,
          columnLimit: 4,
          viewRequestId: "released-jupyter-duckdb-toolbar-complete-page",
          sessionId: reopenedDuckdbRelation.sessionId,
          revision: reopenedDuckdbRelation.metadata.revision,
          offset: 0,
          limit: 10,
          filterModel: { logic: "and", filters: [], sort: [] }
        });
        assert.equal(
          unfilteredReopenedDuckdbPage.kind,
          "page",
          unfilteredReopenedDuckdbPage.kind === "error"
            ? `Reopened native DuckDB page failed (${unfilteredReopenedDuckdbPage.code.slice(0, 80)}, recoverable=${unfilteredReopenedDuckdbPage.recoverable}).`
            : "Reopened native DuckDB page must resolve."
        );
        if (unfilteredReopenedDuckdbPage.kind !== "page") {
          throw new Error("The complete native DuckDB toolbar page did not resolve.");
        }
        assert.equal(unfilteredReopenedDuckdbPage.page.totalRows, 100_000);
        assert.equal(unfilteredReopenedDuckdbPage.page.rows[0]?.values[0]?.display, "3400001");

        const recoveryDuckdbPage = await testing.request({
          kind: "getPage",
          columnOffset: 0,
          columnLimit: 4,
          viewRequestId: "released-jupyter-duckdb-native-recovery-view",
          sessionId: reopenedDuckdbRelation.sessionId,
          revision: unfilteredReopenedDuckdbPage.revision,
          offset: 0,
          limit: 10,
          filterModel: filteredDuckdbModel
        });
        assert.equal(
          recoveryDuckdbPage.kind,
          "page",
          recoveryDuckdbPage.kind === "error"
            ? `Native DuckDB recovery page failed (${recoveryDuckdbPage.code.slice(0, 80)}, recoverable=${recoveryDuckdbPage.recoverable}).`
            : "Native DuckDB recovery page must resolve."
        );
        if (recoveryDuckdbPage.kind !== "page") {
          throw new Error("The native DuckDB recovery view did not resolve.");
        }
        assert.deepEqual(recoveryDuckdbPage.metadata.filterModel, filteredDuckdbModel);
        assert.deepEqual(recoveryDuckdbPage.metadata.filteredShape, { rows: 25_000, columns: 4 });
        assert.equal(recoveryDuckdbPage.page.rows[0]?.values[0]?.display, "3499997");
        assert.equal(recoveryDuckdbPage.page.rows[0]?.values[1]?.display, "DACH");
        const duckdbDiagnostic = testing
          .diagnostics()
          .sessions.find((session) => session.publicId === reopenedDuckdbRelation.sessionId);
        assert.ok(duckdbDiagnostic, "The native DuckDB session must remain coordinated before kernel restart.");
        const recoveryDuckdbRevenue = columnReference(recoveryDuckdbPage.metadata, "revenue");
        const recoveryDuckdbViewState: GridViewState = {
          columnWidths: new Map(
            recoveryDuckdbPage.metadata.schema.map(
              (column) => [column.id, column.id === recoveryDuckdbRevenue.id ? 310 : 640] as const
            )
          ),
          selectedColumnId: recoveryDuckdbRevenue.id,
          viewport: { firstVisibleRow: 123, scrollLeft: 120 }
        };
        await waitFor(
          () => testing.panelHydrated(reopenedDuckdbRelation.sessionId),
          SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
          "the native DuckDB recovery panel to hydrate before presentation injection"
        );
        assert.equal(
          await testing.synchronizePanel(reopenedDuckdbRelation.sessionId),
          true,
          "The native DuckDB recovery panel must settle its default presentation before injection."
        );
        await testing.updateViewState(reopenedDuckdbRelation.sessionId, recoveryDuckdbViewState);
        assert.equal(
          await testing.synchronizePanel(reopenedDuckdbRelation.sessionId),
          true,
          "The native DuckDB recovery presentation must commit through the real renderer before restart."
        );
        assert.deepEqual(testing.activeSession()?.viewState, {
          ...recoveryDuckdbViewState,
          filterModel: filteredDuckdbModel
        });
        duckdbRecoverySession = {
          sessionId: reopenedDuckdbRelation.sessionId,
          revision: recoveryDuckdbPage.revision,
          filterModel: filteredDuckdbModel,
          runtimeId: duckdbDiagnostic.runtimeId,
          schema: recoveryDuckdbPage.metadata.schema.map((column) => ({ ...column })),
          viewState: recoveryDuckdbViewState
        };
      } finally {
        await configuration.update(
          "notebookStartMode",
          originalNotebookStartMode,
          vscode.ConfigurationTarget.Workspace
        );
      }

      recordAcceptanceProgress(`${phase}:pandas-series`);
      const pandasSeries = await openReleasedVariableSession(
        workbench,
        testing,
        notebook,
        { name: "pandas_series", type: "Series", backend: "pandas", firstValue: "5" },
        "the Pandas Series opened through the released viewer argument"
      );
      await assertReleasedSessionPage(testing, pandasSeries, "5", "released-jupyter-pandas-series");
      await disposePackagedSessionPanel(testing, pandasSeries.sessionId, "the released-Jupyter Pandas Series");

      recordAcceptanceProgress(`${phase}:polars-dataframe`);
      await configuration.update("notebookStartMode", "editing", vscode.ConfigurationTarget.Workspace);
      const polarsFrame = await openReleasedVariableSession(
        workbench,
        testing,
        notebook,
        {
          name: "polars_frame",
          type: "polars.dataframe.frame.DataFrame",
          backend: "polars",
          firstValue: "3"
        },
        "the Polars DataFrame opened through the released viewer argument"
      );
      assert.equal(
        polarsFrame.metadata.mode,
        "editing",
        "Changing the notebook start mode must make the next released-Jupyter session editable."
      );
      const polarsPage = await assertReleasedSessionPage(
        testing,
        polarsFrame,
        "3",
        "released-jupyter-polars-dataframe"
      );
      await waitFor(
        () => testing.panelHydrated(polarsFrame.sessionId),
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the exact released-Jupyter Polars panel to hydrate before its live preview",
        () =>
          JSON.stringify({
            sessionId: polarsFrame.sessionId,
            coordinator: testing.diagnostics(),
            activeTab: activeEditorTabDiagnostic()
          })
      );
      await synchronizedSessionApp(
        workbench,
        testing,
        polarsFrame.sessionId,
        "The released-Jupyter Polars panel must publish before preview.",
        OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS
      );

      recordAcceptanceProgress(`${phase}:polars-plan`);
      const preview = await testing.previewPanelStep({
        kind: "previewStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: polarsFrame.sessionId,
        revision: polarsPage.revision,
        step: {
          id: "released-jupyter-double",
          kind: "formula",
          params: {
            leftColumn: columnReference(polarsFrame.metadata, "units"),
            operator: "multiply",
            value: 2,
            newColumn: "double_units"
          }
        },
        offset: 0,
        limit: 10
      });
      assert.ok(preview, "The released-Jupyter Polars preview must publish through the live dataframe panel.");
      assert.equal(preview.metadata.draftStep?.id, "released-jupyter-double");
      if (phase === "jupyter-allow" && screenshotOutput) {
        await captureReleasedJupyterPolarsDraft(workbench, testing, polarsFrame.sessionId, screenshotOutput);
      }
      const reviewApp = await synchronizedSessionApp(
        workbench,
        testing,
        polarsFrame.sessionId,
        "The ordinary Polars Formula preview must reach its renderer before apply."
      );
      const ordinaryApplyDiagnostics = await prepareVisibleApplyDiagnostics(testing, reviewApp, {
        sessionId: polarsFrame.sessionId,
        revision: preview.metadata.revision,
        stepId: "released-jupyter-double"
      });
      await reviewApp
        .getByRole("region", { name: "Draft review" })
        .getByRole("button", { name: "Apply step", exact: true })
        .click();
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.sessionId === polarsFrame.sessionId &&
            active.metadata.revision > preview.metadata.revision &&
            active.metadata.draftStep === undefined &&
            active.metadata.steps.length === 1 &&
            active.metadata.steps[0]?.id === "released-jupyter-double"
          );
        },
        30_000,
        "the visible ordinary Polars Formula apply",
        ordinaryApplyDiagnostics
      );
      const applied = testing.activeSession();
      assert.ok(applied, "The applied Polars Formula must retain its session.");
      assert.equal(applied.sessionId, polarsFrame.sessionId);
      assert.deepEqual(applied.metadata.steps, [preview.metadata.draftStep]);
      const appliedPage = await testing.request(
        {
          kind: "getPage",
          ...GRID_COLUMN_WINDOW,
          sessionId: polarsFrame.sessionId,
          revision: applied.metadata.revision,
          viewRequestId: "released-jupyter-polars-ordinary-applied",
          filterModel: applied.metadata.filterModel,
          offset: 0,
          limit: 10
        },
        { ephemeralPage: true }
      );
      assert.equal(appliedPage.kind, "page");
      if (appliedPage.kind !== "page") throw new Error("The applied Polars Formula did not return a page.");
      assert.equal(appliedPage.metadata.sessionId, applied.sessionId);
      assert.equal(appliedPage.revision, applied.metadata.revision);

      recordAcceptanceProgress(`${phase}:polars-exact-formula`);
      const literal = "9007199254740993";
      const literalName = "exact_units";
      const literalApp = await synchronizedSessionApp(
        workbench,
        testing,
        polarsFrame.sessionId,
        "The Polars integer-literal form requires its acknowledged renderer."
      );
      await literalApp.getByRole("button", { name: "Add step", exact: true }).click();
      const literalDialog = literalApp.getByRole("dialog", { name: "Add cleaning step" });
      await literalDialog.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      await literalDialog.getByPlaceholder("Search operations").fill("formula");
      await literalDialog.getByRole("button", { name: /^Formula column\b/u }).click();
      await literalDialog
        .getByLabel("Left column", { exact: true })
        .selectOption(columnReference(applied.metadata, "units").id);
      await literalDialog.getByLabel("Operator", { exact: true }).selectOption("add");
      await literalDialog.getByLabel("Numeric value", { exact: true }).fill(literal);
      await literalDialog.getByLabel("New column", { exact: true }).fill(literalName);
      await literalDialog.getByRole("button", { name: "Preview changes", exact: true }).click();
      await waitFor(
        () => {
          const active = testing.activeSession();
          const draft = active?.metadata.draftStep;
          return (
            active?.sessionId === polarsFrame.sessionId &&
            draft?.kind === "formula" &&
            draft.params.newColumn === literalName
          );
        },
        30_000,
        "the visible Polars integer-literal preview"
      );
      await literalDialog.waitFor({ state: "hidden", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      const literalPreview = testing.activeSession();
      assert.ok(literalPreview?.metadata.draftStep?.kind === "formula");
      assert.equal(literalPreview.metadata.draftStep.params.value, literal);
      const literalStepId = literalPreview.metadata.draftStep.id;
      const literalOutput = literalPreview.metadata.schema.find((column) => column.name === literalName);
      assert.ok(literalOutput);
      assert.equal(literalOutput.type, "integer");
      const assertLiteralPage = async (revision: number, viewRequestId: string): Promise<void> => {
        const result = await testing.request(
          {
            kind: "getPage",
            sessionId: polarsFrame.sessionId,
            revision,
            viewRequestId,
            offset: 0,
            limit: 2,
            filterModel: applied.metadata.filterModel,
            columnOffset: literalOutput.position,
            columnLimit: 1
          },
          { ephemeralPage: true }
        );
        const current = testing.activeSession();
        assert.equal(
          result.kind,
          "page",
          JSON.stringify({
            errorCode:
              result.kind === "error"
                ? [
                    "stale_request",
                    "stale_response",
                    "unknown_session",
                    "engine_error",
                    "invalid_runtime_response",
                    "runtime_recovery_failed"
                  ].includes(result.code)
                  ? result.code
                  : "unclassified"
                : undefined,
            recoverable: result.kind === "error" ? result.recoverable : undefined,
            requestedRevision: revision,
            currentRevision: current?.metadata.revision,
            currentSessionMatches: current?.sessionId === polarsFrame.sessionId,
            errorSessionMatches: result.kind === "error" ? result.sessionId === polarsFrame.sessionId : undefined,
            responseViewMatches: "viewRequestId" in result ? result.viewRequestId === viewRequestId : false,
            currentHasDraft: current?.metadata.draftStep !== undefined,
            currentDraftMatchesLiteral: current?.metadata.draftStep?.id === literalStepId
          })
        );
        if (result.kind !== "page") throw new Error("The exact Polars Formula result did not return a page.");
        assert.deepEqual(result.page.columnIds, [literalOutput.id]);
        assert.deepEqual(
          result.page.rows.map((row) => row.id),
          polarsPage.page.rows.slice(0, 2).map((row) => row.id)
        );
        assert.deepEqual(
          result.page.rows.map((row) => ({
            kind: row.values[0]?.kind,
            raw: row.values[0]?.raw,
            isNull: row.values[0]?.isNull
          })),
          [
            { kind: "integer", raw: "9007199254740996", isNull: false },
            { kind: "integer", raw: "9007199254741003", isNull: false }
          ]
        );
      };
      await assertLiteralPage(literalPreview.metadata.revision, "released-jupyter-polars-literal-preview");
      const literalReviewApp = await synchronizedSessionApp(
        workbench,
        testing,
        polarsFrame.sessionId,
        "The exact Polars Formula preview must reach its renderer before apply."
      );
      const literalApplyDiagnostics = await prepareVisibleApplyDiagnostics(testing, literalReviewApp, {
        sessionId: polarsFrame.sessionId,
        revision: literalPreview.metadata.revision,
        stepId: literalStepId
      });
      await literalReviewApp
        .getByRole("region", { name: "Draft review" })
        .getByRole("button", { name: "Apply step", exact: true })
        .click();
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.sessionId === polarsFrame.sessionId &&
            active.metadata.draftStep === undefined &&
            active.metadata.steps.at(-1)?.id === literalStepId
          );
        },
        30_000,
        "the visible Polars integer-literal apply",
        literalApplyDiagnostics
      );
      const literalApplied = testing.activeSession();
      assert.ok(literalApplied);
      assert.equal(literalApplied.metadata.steps.length, 2);
      const literalStep = literalApplied.metadata.steps.at(-1);
      assert.ok(literalStep?.kind === "formula");
      assert.equal(literalStep.params.value, literal);
      await assertLiteralPage(literalApplied.metadata.revision, "released-jupyter-polars-literal-applied");
      const literalUndoApp = await synchronizedSessionApp(
        workbench,
        testing,
        polarsFrame.sessionId,
        "The applied exact Polars Formula must reach its renderer before Undo."
      );
      await literalUndoApp.getByRole("button", { name: "Undo", exact: true }).click();
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.sessionId === polarsFrame.sessionId &&
            active.metadata.revision === literalApplied.metadata.revision + 1 &&
            active.metadata.draftStep === undefined &&
            active.metadata.steps.length === 1
          );
        },
        30_000,
        "Undo of the exact Polars Formula before Redo"
      );
      const literalUndone = testing.activeSession();
      assert.ok(literalUndone);
      assert.equal(literalUndone.metadata.canRedo, true);
      assert.deepEqual(literalUndone.metadata.steps, applied.metadata.steps);
      assert.deepEqual(literalUndone.metadata.schema, applied.metadata.schema);
      assert.equal(literalUndone.code, applied.code);

      recordAcceptanceProgress(`${phase}:polars-exact-formula:redo`);
      const literalRedoApp = await synchronizedSessionApp(
        workbench,
        testing,
        polarsFrame.sessionId,
        "The undone exact Polars Formula must expose Redo in its acknowledged renderer."
      );
      await literalRedoApp.getByRole("button", { name: "Redo", exact: true }).click();
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.sessionId === polarsFrame.sessionId &&
            active.metadata.revision === literalUndone.metadata.revision + 1 &&
            active.metadata.draftStep === undefined &&
            active.metadata.steps.length === 2 &&
            active.metadata.steps.at(-1)?.id === literalStepId
          );
        },
        30_000,
        "Redo of the exact Polars Formula in the live kernel"
      );
      const literalRedone = testing.activeSession();
      assert.ok(literalRedone);
      assert.equal(literalRedone.metadata.canRedo, false);
      assert.deepEqual(literalRedone.metadata.steps, literalApplied.metadata.steps);
      assert.deepEqual(literalRedone.metadata.schema, literalApplied.metadata.schema);
      assert.deepEqual(literalRedone.metadata.source, literalApplied.metadata.source);
      assert.equal(literalRedone.code, literalApplied.code);
      await assertLiteralPage(literalRedone.metadata.revision, "released-jupyter-polars-literal-redone");

      const restoredPolars = await testing.request({
        kind: "undoStep",
        ...GRID_COLUMN_WINDOW,
        sessionId: polarsFrame.sessionId,
        revision: literalRedone.metadata.revision,
        offset: 0,
        limit: 10
      });
      assert.equal(restoredPolars.kind, "planUpdated");
      if (restoredPolars.kind !== "planUpdated") throw new Error("The exact Polars Formula did not undo.");
      assert.equal(restoredPolars.revision, literalRedone.metadata.revision + 1);
      assert.equal(restoredPolars.metadata.canRedo, true);
      assert.deepEqual(restoredPolars.metadata.steps, applied.metadata.steps);
      assert.deepEqual(restoredPolars.metadata.schema, applied.metadata.schema);
      assert.deepEqual(restoredPolars.metadata.source, polarsFrame.metadata.source);
      assert.deepEqual(
        restoredPolars.page,
        appliedPage.page,
        "Undo must restore the prior source cells and derived values."
      );
      assert.equal(restoredPolars.code, applied.code);

      recordAcceptanceProgress(`${phase}:pandas-recovery-session`);
      const pandasRecovery = await openReleasedVariableSession(
        workbench,
        testing,
        notebook,
        { name: "pandas_frame", type: "DataFrame", backend: "pandas", firstValue: "1" },
        "the concurrent Pandas DataFrame retained for released-Jupyter recovery"
      );
      const pandasRecoveryPage = await assertReleasedSessionPage(
        testing,
        pandasRecovery,
        "1",
        "released-jupyter-pandas-concurrent-recovery"
      );
      const duckdbRestartSession = duckdbRecoverySession;
      assert.ok(duckdbRestartSession, "The native DuckDB session must remain open for kernel restart recovery.");
      assert.equal(
        testing.diagnostics().sessionCount,
        3,
        "The Polars, Pandas, and DuckDB sessions must all remain open before restart."
      );

      recordAcceptanceProgress(`${phase}:restart`);
      await exerciseReleasedJupyterRestartReplay(
        testing,
        notebook,
        polarsFrame.sessionId,
        restoredPolars,
        {
          sessionId: pandasRecovery.sessionId,
          revision: pandasRecoveryPage.revision,
          filterModel: pandasRecovery.metadata.filterModel
        },
        duckdbRestartSession,
        Number(initialKernel.pid),
        setupMarker,
        phase,
        kernelTarget,
        extension.extensionPath
      );
      await disposePackagedSessionPanel(
        testing,
        polarsFrame.sessionId,
        "the recovered released-Jupyter Polars session"
      );
      await disposePackagedSessionPanel(
        testing,
        pandasRecovery.sessionId,
        "the recovered released-Jupyter Pandas session"
      );
      await disposePackagedSessionPanel(
        testing,
        duckdbRestartSession.sessionId,
        "the recovered released-Jupyter DuckDB relation session"
      );
      const recoveredDuckdbAliveEditor = await showExactReleasedNotebook(notebook);
      await executeReleasedNotebookCell(
        notebook,
        6,
        RELEASED_JUPYTER_DUCKDB_ALIVE_RESULT,
        `${phase}:duckdb-replacement-relation-after-close`,
        recoveredDuckdbAliveEditor
      );
      const recoveredDuckdbAlive = releasedNotebookJsonResult(
        notebook.cellAt(6),
        RELEASED_JUPYTER_DUCKDB_ALIVE_RESULT,
        "DuckDB replacement relation after Open Wrangler recovery cleanup"
      );
      assert.equal(recoveredDuckdbAlive.count, 100_000);
      assert.equal(recoveredDuckdbAlive.connectionCount, 100_000);
      assert.equal(recoveredDuckdbAlive.first, 3_400_001);
      assert.equal(recoveredDuckdbAlive.conversionGuards, true);
      await executeReleasedNotebookCell(
        notebook,
        7,
        RELEASED_JUPYTER_SESSION_COUNT_RESULT,
        `${phase}:replacement-runtime-session-count`,
        await showExactReleasedNotebook(notebook)
      );
      const replacementRuntimeSessions = releasedNotebookJsonResult(
        notebook.cellAt(7),
        RELEASED_JUPYTER_SESSION_COUNT_RESULT,
        "replacement kernel runtime sessions after terminal cleanup"
      );
      assert.equal(
        replacementRuntimeSessions.count,
        0,
        "Terminal cleanup must leave no Open Wrangler session in the replacement kernel."
      );
      assert.equal(testing.diagnostics().sessionCount, 0);
      if (phase === "jupyter-allow") {
        await exerciseReleasedPythonFileEntrypoint(testing, workbench, directory, kernelTarget);
        await exerciseReleasedPythonSourceCellDiscovery(testing, workbench, directory, kernelTarget);
      }
    } catch (error) {
      failureCheckpoint = failedAcceptanceProgressCheckpoint(phase, getLastAcceptanceProgressCheckpoint());
      throw error;
    } finally {
      try {
        rendererLoadObserver?.dispose();
        await bestEffortReleasedJupyterCleanup(testing, notebook, phase);
        remoteServerCollection?.dispose();
        await configuration.update(
          "notebookStartMode",
          originalNotebookStartMode,
          vscode.ConfigurationTarget.Workspace
        );
        await configuration.update(
          "notebookPreviewProvider",
          originalNotebookPreviewProvider,
          vscode.ConfigurationTarget.Workspace
        );
        cleanupAcceptanceTemporaryDirectory(directory);
      } finally {
        if (failureCheckpoint) recordAcceptanceProgress(failureCheckpoint);
      }
    }
  }

  const exerciseReleasedPythonFileEntrypoint = createReleasedPythonFileEntrypointJourney({
    RELEASED_JUPYTER_VARIABLE_DISCOVERY_TIMEOUT_MS,
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
    arrangePackagedProductSidebar,
    assertExactOpenNotebookDocument,
    assertExactVisibleReleasedNotebookEditor,
    assertReleasedSessionPage,
    closeExactReleasedPythonInteractiveWindow,
    disposePackagedSessionPanel,
    invokeReleasedNotebookToolbarVariable,
    recordAcceptanceProgress,
    releasedJupyterQuickInputDiagnostics,
    releasedJupyterQuickPickRow,
    releasedJupyterRouteLabel,
    releasedPythonEntrypointDiagnostics,
    releasedPythonFailureNotification,
    showExactReleasedNotebook,
    textDocumentTab,
    visibleReleasedJupyterQuickInput,
    waitFor,
    waitForReleasedVariableSession,
    withBoundedAcceptancePromise
  });

  const exerciseReleasedPythonSourceCellDiscovery = createReleasedPythonSourceCellJourney({
    RELEASED_JUPYTER_VARIABLE_DISCOVERY_TIMEOUT_MS,
    arrangePackagedProductSidebar,
    assertExactOpenNotebookDocument,
    assertExactVisibleReleasedNotebookEditor,
    assertReleasedSessionPage,
    closeExactReleasedPythonInteractiveWindow,
    completedReleasedPythonSourceCells,
    disposePackagedSessionPanel,
    invokeReleasedNotebookToolbarVariable,
    recordAcceptanceProgress,
    releasedJupyterQuickPickRow,
    releasedJupyterRouteLabel,
    releasedPythonSourceCells,
    selectReleasedJupyterKernel,
    showExactReleasedNotebook,
    textDocumentTab,
    visibleReleasedJupyterQuickInput,
    waitFor,
    waitForReleasedVariableSession,
    withBoundedAcceptancePromise
  });

  return { exerciseReleasedJupyterExtension };
}
