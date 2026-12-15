import * as assert from "node:assert/strict";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { Browser, ElementHandle, Frame, Locator, Page } from "playwright-core";
import type { Jupyter, JupyterServerCollection } from "@vscode/jupyter-extension";
import { OPEN_WRANGLER_MIME_V2 } from "../../shared/notebookOutput";
import type {
  ColumnReference,
  FilterModel,
  LiveGridPage,
  OpenWranglerResponse,
  SessionMetadata
} from "../../shared/protocol";
import type { GridViewState } from "../../shared/viewState";
import {
  activateReplaceableAcceptanceLocator,
  ignoreRetiredRendererProbeFailure,
  invokeAcceptanceActionOnceWithAuthoritativeReceipt,
  isRetiredRendererTarget
} from "./playwrightLifecycle";
import { consumeLayoutCommittedRendererValue } from "./acknowledgedRenderer";
import {
  RELEASED_JUPYTER_RESTART_RESULT,
  RELEASED_JUPYTER_RUNTIME_RESULT,
  RELEASED_JUPYTER_SETUP_RESULT
} from "./releasedJupyterNotebookFixture";
import { captureNotebookWorkbenchScreenshot } from "./evidenceSceneCapture";
import { packagedScreenshotFileName } from "./evidenceScenes";
import { readReleasedRemoteJupyterDescriptorToken } from "./remoteJupyterDescriptor";
import { assertReleasedRGeneratedCode } from "./releasedRGeneratedCode";
import {
  releasedNotebookExecutionFailureMessage,
  releasedNotebookOutputClassification,
  releasedNotebookRSetupFailureStage
} from "./releasedNotebookFailure";
import {
  restartReleasedJupyterKernelAndWait as restartReleasedJupyterKernelAndWaitOwner,
  type ReleasedJupyterKernelRestartBoundary
} from "./releasedJupyterKernelRestart";
import { notebookTab } from "./rendererProvenance";
import { PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT } from "./screenshotEvidence";
import { classifyRendererUrl } from "./webviewTargetOrdering";
import type { DataWranglerCoexistencePhase } from "./phaseDispatch";
import type { TestApi } from "./extensionHostTestApi";
import type { createReleasedJupyterScreenshots } from "./releasedJupyterScreenshots";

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

interface ImportPromptDiagnostics {
  quickInputs: string[];
  notifications: string[];
  dialogs: string[];
  activeTabs: string[];
  frames: unknown;
}

export const RELEASED_JUPYTER_EXTENSION_VERSION = "2025.9.1";
export const RELEASED_JUPYTER_CONSENT_MESSAGE =
  "Do you want to grant Kernel access to the extension Open Wrangler (Matt17BR.openwrangler)?";
export const RELEASED_JUPYTER_CONSENT_DETAIL = "This allows the extension to execute code against Jupyter Kernels.";
export const RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND = "openWrangler.openNotebookVariable";
export const RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN = /^Open in Open Wrangler$/u;
export const RELEASED_JUPYTER_EXPORT_COMMAND = "jupyter.notebookeditor.export";
export const RELEASED_JUPYTER_INTERACTIVE_EXPORT_COMMAND = "jupyter.interactive.exportasnotebook";
export const NOTEBOOK_TOOLBAR_MORE_COMMAND = "toolbar.toggle.more";
export const RELEASED_JUPYTER_NOTEBOOK_VARIABLE_PICKER_TITLE = "Open Wrangler: Open Notebook Variable";
export const RELEASED_JUPYTER_FIRST_RESULT_CELL = 8;
export const RELEASED_JUPYTER_LOCAL_KERNEL_LABEL = "Python 3.12 (Open Wrangler)";
export const RELEASED_JUPYTER_R_KERNEL_LABEL = "R (Open Wrangler)";
export const RELEASED_JUPYTER_R_KERNEL_NAME = "openwrangler-r-acceptance";
export const RELEASED_JUPYTER_REMOTE_COLLECTION_LABEL = "Open Wrangler Remote Servers";
export const RELEASED_JUPYTER_REMOTE_SERVER_LABEL = "Open Wrangler Container Server";
export const RELEASED_JUPYTER_REMOTE_KERNEL_LABEL = "Open Wrangler Remote Acceptance";
export const RELEASED_JUPYTER_REMOTE_KERNEL_NAME = "openwrangler-remote-acceptance";
export const RELEASED_JUPYTER_REMOTE_R_KERNEL_LABEL = "R (Open Wrangler Remote)";
export const RELEASED_JUPYTER_REMOTE_R_KERNEL_NAME = "openwrangler-r-remote-acceptance";
export const RELEASED_JUPYTER_REMOTE_DESCRIPTOR_PROTOCOL = "openwrangler-remote-jupyter-v1";

export type ReleasedJupyterPhase =
  | "jupyter-deny"
  | "jupyter-allow"
  | "jupyter-pyspark"
  | "jupyter-remote"
  | "jupyter-r"
  | "jupyter-r-remote"
  | DataWranglerCoexistencePhase;

export interface ReleasedJupyterKernelTarget {
  readonly label: string;
  readonly name: string;
  readonly routeLabels: readonly string[];
  readonly remote?: {
    readonly baseUrl: vscode.Uri;
    readonly token: string;
    readonly runId: string;
    readonly hostname: string;
  };
}

export interface ReleasedVariableExpectation {
  readonly name: string;
  readonly type: string;
  readonly backend: "pandas" | "polars" | "duckdb" | "pyspark" | "r";
  readonly firstValue: string;
  readonly notebookInsert?: boolean;
  readonly rDataframeFlavor?: "r.data.frame" | "r.tibble" | "r.data.table";
}

export interface ReleasedDuckDbRecoverySession {
  readonly sessionId: string;
  readonly revision: number;
  readonly filterModel: FilterModel;
  readonly runtimeId: string;
  readonly schema: SessionMetadata["schema"];
  readonly viewState: GridViewState;
}

export interface ReleasedJupyterHelpersDependencies {
  readonly GRID_COLUMN_WINDOW: Readonly<{ columnOffset: number; columnLimit: number }>;
  readonly NOTEBOOK_RENDERER_TARGET_LIMIT: number;
  readonly OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT: number;
  readonly OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS: number;
  readonly OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT: number;
  readonly SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS: number;
  readonly WORKBENCH_DIAGNOSTIC_TIMEOUT_MS: number;
  readonly WORKBENCH_PLAYWRIGHT_TIMEOUT_MS: number;
  readonly activateNotebookRendererButtonOnce: (
    workbench: Page,
    button: NotebookRendererButton,
    immediatelyBeforeClick?: () => void
  ) => Promise<void>;
  readonly assertOpenWranglerWebviewLifecycle: (workbench: Page, browser: Browser | null) => void;
  readonly assertViewingDuckDbRelationCapabilities: (
    capabilities: SessionMetadata["capabilities"],
    context: string
  ) => void;
  readonly boundedImportPromptDiagnostics: (page: Page) => Promise<ImportPromptDiagnostics>;
  readonly clearReleasedJupyterScreenshotTransientUi: (workbench: Page) => Promise<void>;
  readonly closeReleasedJupyterSessionTabs: () => Promise<void>;
  readonly columnReference: (metadata: SessionMetadata, name: string) => ColumnReference;
  readonly connectToEditorWorkbench: () => Promise<Page>;
  readonly disposePackagedSessionPanel: (testing: TestApi, sessionId: string, description: string) => Promise<void>;
  readonly gridColumnDisplays: (page: LiveGridPage, columnId: string) => string[];
  readonly openWranglerWebviewTargets: (
    workbench: Page,
    browser: Browser | null,
    limit: number
  ) => Array<{
    page: Page;
    frame: Frame;
    pageIndex: number;
    frameIndex: number;
    isWorkbenchPage: boolean;
    isMainFrame: boolean;
    protocol: string;
    isWebview: boolean;
    isOpenWranglerWebview: boolean;
  }>;
  readonly prepareReleasedJupyterScreenshotWorkbench: ReturnType<
    typeof createReleasedJupyterScreenshots
  >["prepareReleasedJupyterScreenshotWorkbench"];
  readonly recordAcceptanceProgress: (checkpoint: string) => void;
  readonly releasedJupyterSessionTabs: () => vscode.Tab[];
  readonly rendererTargetDiagnostic: (
    target: {
      page: Page;
      frame: Frame;
      pageIndex: number;
      frameIndex: number;
      isWorkbenchPage: boolean;
      isMainFrame: boolean;
      protocol: string;
      isWebview: boolean;
      isOpenWranglerWebview: boolean;
    },
    detail: Record<string, boolean | number | string>
  ) => Record<string, boolean | number | string>;
  readonly waitFor: (
    predicate: () => boolean,
    timeoutMs: number,
    expectation: string,
    diagnostics?: () => string | Promise<string>
  ) => Promise<void>;
}

export function createReleasedJupyterHelpers(deps: ReleasedJupyterHelpersDependencies) {
  const {
    GRID_COLUMN_WINDOW,
    NOTEBOOK_RENDERER_TARGET_LIMIT,
    OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT,
    OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
    OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
    activateNotebookRendererButtonOnce,
    assertOpenWranglerWebviewLifecycle,
    assertViewingDuckDbRelationCapabilities,
    boundedImportPromptDiagnostics,
    clearReleasedJupyterScreenshotTransientUi,
    closeReleasedJupyterSessionTabs,
    columnReference,
    connectToEditorWorkbench,
    disposePackagedSessionPanel,
    gridColumnDisplays,
    openWranglerWebviewTargets,
    prepareReleasedJupyterScreenshotWorkbench,
    recordAcceptanceProgress,
    releasedJupyterSessionTabs,
    rendererTargetDiagnostic,
    waitFor
  } = deps;

  async function closeExactReleasedPythonInteractiveWindow(interactive: vscode.NotebookDocument): Promise<void> {
    assertExactOpenNotebookDocument(interactive, "before closing the Python entry-point Interactive Window");
    if (!vscode.window.visibleNotebookEditors.some((candidate) => candidate.notebook === interactive)) {
      await waitFor(
        () =>
          interactive.isClosed ||
          vscode.window.visibleNotebookEditors.some((candidate) => candidate.notebook === interactive),
        10_000,
        "the existing Python entry-point Interactive Window editor to become visible for cleanup"
      );
    }
    if (interactive.isClosed) return;
    const closeBudget = vscode.window.visibleNotebookEditors.filter(
      (candidate) => candidate.notebook === interactive
    ).length;
    assert.ok(closeBudget > 0, "The Python entry-point Interactive Window must have a visible editor for cleanup.");
    let closeCount = 0;
    while (!interactive.isClosed) {
      const visibleEditors = vscode.window.visibleNotebookEditors.filter(
        (candidate) => candidate.notebook === interactive
      );
      assert.ok(
        visibleEditors.length > 0,
        "The Python entry-point Interactive Window must stay visible until its final editor closes."
      );
      assert.ok(
        closeCount < closeBudget,
        "The Python entry-point Interactive Window cleanup exceeded its initial exact-editor count."
      );

      let editor = vscode.window.activeNotebookEditor;
      if (editor?.notebook !== interactive) {
        const groupCount = vscode.window.tabGroups.all.length;
        for (let groupOffset = 0; groupOffset < groupCount; groupOffset += 1) {
          await withBoundedAcceptancePromise(
            vscode.commands.executeCommand("workbench.action.focusNextGroup"),
            10_000,
            "an editor group containing the exact Python entry-point Interactive Window to receive focus"
          );
          editor = vscode.window.activeNotebookEditor;
          if (editor?.notebook === interactive) break;
        }
      }

      assert.equal(
        editor?.notebook,
        interactive,
        "Cleanup must focus the exact Python entry-point Interactive Window before closing an editor."
      );
      assert.equal(
        vscode.window.activeNotebookEditor,
        editor,
        "Cleanup must not close an editor unless the exact Python entry-point Interactive Window is active."
      );
      const visibleCountBeforeClose = visibleEditors.length;
      await withBoundedAcceptancePromise(
        vscode.commands.executeCommand("workbench.action.closeActiveEditor"),
        10_000,
        "one exact Python entry-point Interactive Window editor to close"
      );
      closeCount += 1;
      await waitFor(
        () =>
          interactive.isClosed ||
          vscode.window.visibleNotebookEditors.filter((candidate) => candidate.notebook === interactive).length <
            visibleCountBeforeClose,
        10_000,
        "the exact Python entry-point Interactive Window editor count to decrease"
      );
      if (
        !interactive.isClosed &&
        !vscode.window.visibleNotebookEditors.some((candidate) => candidate.notebook === interactive)
      ) {
        await waitFor(() => interactive.isClosed, 10_000, "the final Python Interactive Window document to close");
      }
    }
    await waitFor(() => interactive.isClosed, 10_000, "the private Python Interactive Window to close");
  }

  function releasedPythonSourceCells(interactive: vscode.NotebookDocument, source: vscode.Uri): vscode.NotebookCell[] {
    return interactive.getCells().filter((cell) => {
      const metadata = cell.metadata as {
        interactive?: { uristring?: unknown; lineIndex?: unknown };
      };
      return metadata.interactive?.uristring === source.toString();
    });
  }

  function completedReleasedPythonSourceCells(
    interactive: vscode.NotebookDocument,
    source: vscode.Uri
  ): vscode.NotebookCell[] {
    return releasedPythonSourceCells(interactive, source).filter((cell) => cell.executionSummary?.success === true);
  }

  async function releasedPythonFailureNotification(workbench: Page): Promise<string | undefined> {
    const notices = await workbench
      .locator(
        ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible"
      )
      .allInnerTexts();
    const text = notices
      .map((notice) => notice.replace(/\s+/gu, " ").trim().slice(0, 500))
      .find((notice) => notice.includes("Source: Open Wrangler"));
    if (!text) return undefined;
    if (/kernel|restored|focused after kernel/iu.test(text)) return "kernel recovery / rejected";
    if (/did not finish(?: within|\s+(?:opening|preparing))|failed\. Fix the error/iu.test(text)) {
      return "execution / failed";
    }
    if (/didn't confirm whether this Python/iu.test(text)) return "dispatch / unconfirmed";
    if (/did not produce an Interactive Window execution/iu.test(text)) return "dispatch / missing execution";
    if (/changed or closed|more than one matching cell/iu.test(text)) return "dispatch / stale or ambiguous";
    return undefined;
  }

  function releasedPythonEntrypointDiagnostics(
    interactive: vscode.NotebookDocument | undefined,
    source: vscode.TextDocument
  ): string {
    const cells =
      interactive
        ?.getCells()
        .slice(-8)
        .map((cell) => {
          const metadata = cell.metadata as {
            interactive?: { uristring?: unknown; lineIndex?: unknown };
            id?: unknown;
          };
          return {
            index: cell.index,
            language: cell.document.languageId,
            associatedSource: metadata.interactive?.uristring === source.uri.toString(),
            lineIndex: metadata.interactive?.lineIndex,
            hasId: typeof metadata.id === "string" && metadata.id.length > 0,
            success: cell.executionSummary?.success,
            executionOrder: cell.executionSummary?.executionOrder,
            ended: cell.executionSummary?.timing?.endTime !== undefined
          };
        }) ?? [];
    return JSON.stringify({
      opened: Boolean(interactive && !interactive.isClosed),
      cellCount: interactive?.cellCount ?? 0,
      visible: interactive
        ? vscode.window.visibleNotebookEditors.some((editor) => editor.notebook === interactive)
        : false,
      activeNotebook: interactive ? vscode.window.activeNotebookEditor?.notebook === interactive : false,
      sourceOpen: !source.isClosed,
      sourceActive: vscode.window.activeTextEditor?.document === source,
      cells
    });
  }

  async function dispatchReleasedJupyterVariableAction(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    variable: { readonly name: string; readonly type: string },
    checkpoint: string
  ): Promise<void> {
    const viewers = (
      vscode.extensions.getExtension("matt17br.openwrangler")?.packageJSON as {
        contributes?: { jupyterVariableViewers?: readonly { command: string; dataTypes: readonly string[] }[] };
      }
    )?.contributes?.jupyterVariableViewers;
    assert.ok(
      viewers?.some(
        (viewer) => viewer.command === "openWrangler.launchDataViewer" && viewer.dataTypes.includes(variable.type)
      ),
      `Jupyter Variables must route ${variable.type} to Open Wrangler.`
    );
    await showExactReleasedNotebook(notebook);
    assert.equal(
      releasedJupyterSessionTabs().length,
      0,
      `Opening ${variable.name} from Jupyter Variables requires a zero-tab receipt baseline.`
    );
    recordAcceptanceProgress(`${checkpoint}:dispatch`);
    let failure: unknown;
    // Jupyter's Variables view invokes the contributed viewer command with its flat variable object.
    void Promise.resolve(
      vscode.commands.executeCommand("openWrangler.launchDataViewer", {
        name: variable.name,
        type: variable.type,
        fileName: notebook.uri
      })
    ).catch((error: unknown) => {
      failure = error ?? new Error(`Opening ${variable.name} from Jupyter Variables failed.`);
    });
    if (variable.name === "duckdb_relation") await selectReleasedDuckDBConnection(workbench, notebook);
    await waitFor(
      () => failure !== undefined || releasedJupyterSessionTabs().length === 1,
      10_000,
      `the released Jupyter viewer delegation for ${variable.name}`,
      () => JSON.stringify({ tabCount: releasedJupyterSessionTabs().length })
    );
    if (failure !== undefined) throw failure;
    recordAcceptanceProgress(`${checkpoint}:receipt`);
  }

  async function assertReleasedPySparkPanelAndQueries(
    testing: TestApi,
    active: NonNullable<ReturnType<TestApi["activeSession"]>>,
    variant: "classic" | "connect"
  ): Promise<Extract<OpenWranglerResponse, { kind: "page" }>> {
    await waitFor(
      () => testing.panelHydrated(active.sessionId),
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      `the released-Jupyter PySpark ${variant} panel to hydrate`,
      () => JSON.stringify(testing.diagnostics())
    );
    await consumeLayoutCommittedRendererValue(
      testing,
      active.sessionId,
      active.metadata.revision,
      (predicate, _timeoutMs, description) =>
        waitFor(predicate, OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS, description),
      async () => undefined
    );

    const filterModel: FilterModel = {
      logic: "and",
      filters: [
        {
          column: "category",
          type: "string",
          logic: "and",
          predicates: [{ kind: "predicate", operator: "equals", value: "alpha" }]
        }
      ],
      sort: [{ column: "amount", direction: "desc", nulls: "last" }]
    };
    const first = await withBoundedAcceptancePromise(
      testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: `released-jupyter-pyspark-${variant}-page-0`,
        sessionId: active.sessionId,
        revision: active.metadata.revision,
        offset: 0,
        limit: 1,
        filterModel
      }),
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      `the released-Jupyter PySpark ${variant} filtered page`
    );
    assert.equal(first.kind, "page");
    if (first.kind !== "page") throw new Error(`The PySpark ${variant} filtered page did not resolve.`);
    assert.equal(first.page.totalRows, null);
    assert.equal("hasMore" in first.page && first.page.hasMore, true);
    assert.deepEqual(first.metadata.filterModel, filterModel);
    const recordId = first.metadata.schema.find((column) => column.name === "record_id");
    const amount = first.metadata.schema.find((column) => column.name === "amount");
    assert.ok(recordId);
    assert.ok(amount);
    assert.deepEqual(gridColumnDisplays(first.page, recordId.id), ["2"]);

    const second = await withBoundedAcceptancePromise(
      testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: `released-jupyter-pyspark-${variant}-page-1`,
        sessionId: active.sessionId,
        revision: first.revision,
        offset: 1,
        limit: 1,
        filterModel
      }),
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      `the released-Jupyter PySpark ${variant} second page`
    );
    assert.equal(second.kind, "page");
    if (second.kind !== "page") throw new Error(`The PySpark ${variant} second page did not resolve.`);
    assert.equal(second.page.totalRows, 2);
    assert.deepEqual(gridColumnDisplays(second.page, recordId.id), ["3"]);

    const summaryColumnIds = second.metadata.schema.map((column) => column.id);
    assert.ok(summaryColumnIds[0], `The PySpark ${variant} tiny fixture must retain at least one column.`);
    const summary = await withBoundedAcceptancePromise(
      testing.request({
        kind: "getSummary",
        viewRequestId: `released-jupyter-pyspark-${variant}-summary`,
        sessionId: active.sessionId,
        revision: second.revision,
        filterModel,
        columnIds: [summaryColumnIds[0], ...summaryColumnIds.slice(1)]
      }),
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      `the released-Jupyter PySpark ${variant} complete tiny-fixture summaries`
    );
    assert.equal(summary.kind, "summary");
    if (summary.kind !== "summary") throw new Error(`The PySpark ${variant} summaries did not resolve.`);
    assert.deepEqual(
      summary.summaries.map((item) => item.columnId),
      summaryColumnIds,
      `The PySpark ${variant} complete projection must retain schema order.`
    );
    assert.deepEqual(
      summary.summaries.map((item) => item.totalCount),
      [2, 2, 2]
    );
    const recordIdSummary = summary.summaries.find((item) => item.columnId === recordId.id);
    const category = second.metadata.schema.find((column) => column.name === "category");
    assert.ok(category);
    const categorySummary = summary.summaries.find((item) => item.columnId === category.id);
    const amountSummary = summary.summaries.find((item) => item.columnId === amount.id);
    assert.equal(recordIdSummary?.numeric?.min, 2);
    assert.equal(recordIdSummary?.numeric?.max, 3);
    assert.deepEqual(categorySummary?.topValues, [{ value: "alpha", count: 2 }]);
    assert.equal(amountSummary?.numeric?.min, 20);
    assert.equal(amountSummary?.numeric?.max, 30);
    return second;
  }

  function readReleasedRemoteJupyterDescriptor(runId: string): {
    readonly baseUrl: string;
    readonly token: string;
    readonly hostname: string;
  } {
    assert.equal(process.platform, "linux", "Container-isolated remote Jupyter acceptance is Linux-only.");
    const descriptorPath = process.env.OPEN_WRANGLER_TEST_REMOTE_JUPYTER_DESCRIPTOR;
    assert.ok(
      descriptorPath && path.isAbsolute(descriptorPath) && !/[\0\r\n]/u.test(descriptorPath),
      "Remote Jupyter acceptance requires one absolute private descriptor path."
    );
    const privateTemp = path.resolve(tmpdir());
    const resolvedDescriptor = path.resolve(descriptorPath);
    const contained = path.relative(privateTemp, resolvedDescriptor);
    assert.ok(
      contained.length > 0 &&
        contained !== ".." &&
        !contained.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(contained),
      "The remote Jupyter descriptor must stay inside the phase's private temporary root."
    );

    let descriptorFd: number | undefined;
    try {
      descriptorFd = openSync(
        resolvedDescriptor,
        constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)
      );
      const before = fstatSync(descriptorFd, { bigint: true });
      assert.ok(
        before.isFile() &&
          !before.isSymbolicLink() &&
          before.nlink === 1n &&
          before.size > 0n &&
          before.size <= 2_048n &&
          (before.mode & 0o777n) === 0o400n &&
          (typeof process.getuid !== "function" || before.uid === BigInt(process.getuid())),
        "The remote Jupyter descriptor must be one owned, mode-0400, single-link bounded regular file."
      );
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(descriptorFd, bytes, offset, bytes.length - offset, offset);
        assert.ok(count > 0, "The remote Jupyter descriptor ended before its recorded size.");
        offset += count;
      }
      const after = fstatSync(descriptorFd, { bigint: true });
      assert.deepEqual(
        {
          dev: after.dev,
          ino: after.ino,
          mode: after.mode,
          nlink: after.nlink,
          uid: after.uid,
          size: after.size,
          mtimeNs: after.mtimeNs
        },
        {
          dev: before.dev,
          ino: before.ino,
          mode: before.mode,
          nlink: before.nlink,
          uid: before.uid,
          size: before.size,
          mtimeNs: before.mtimeNs
        },
        "The remote Jupyter descriptor changed while it was read."
      );
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const parsed: unknown = JSON.parse(decoded);
      assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
      const record = parsed as Record<string, unknown>;
      assert.deepEqual(Object.keys(record).sort(), ["baseUrl", "hostname", "protocol", "runId", "token"]);
      assert.equal(record.protocol, RELEASED_JUPYTER_REMOTE_DESCRIPTOR_PROTOCOL);
      assert.equal(record.runId, runId);
      assert.equal(record.hostname, `owr-${runId.replaceAll("-", "").slice(0, 12)}`);
      const token = readReleasedRemoteJupyterDescriptorToken(record.token);
      assert.ok(typeof record.baseUrl === "string" && record.baseUrl.length <= 64);
      return {
        baseUrl: record.baseUrl,
        token,
        hostname: String(record.hostname)
      };
    } catch (error) {
      throw new Error("Remote Jupyter acceptance could not validate its private connection descriptor.", {
        cause: error
      });
    } finally {
      if (descriptorFd !== undefined) closeSync(descriptorFd);
    }
  }

  function releasedJupyterKernelTarget(phase: ReleasedJupyterPhase): ReleasedJupyterKernelTarget {
    if (phase === "jupyter-r") {
      return {
        label: RELEASED_JUPYTER_R_KERNEL_LABEL,
        name: RELEASED_JUPYTER_R_KERNEL_NAME,
        routeLabels: ["Jupyter Kernel...", "Jupyter", "Local Kernel Specs..."]
      };
    }
    if (phase !== "jupyter-remote" && phase !== "jupyter-r-remote") {
      return {
        label: RELEASED_JUPYTER_LOCAL_KERNEL_LABEL,
        name: "openwrangler-acceptance",
        routeLabels: ["Jupyter Kernel...", "Jupyter", "Local Kernel Specs..."]
      };
    }
    const runId = process.env.OPEN_WRANGLER_TEST_RUN_ID;
    assert.ok(
      runId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(runId),
      "Remote Jupyter acceptance requires its correlated UUID run ID."
    );
    const descriptor = readReleasedRemoteJupyterDescriptor(runId);
    const serializedBaseUrl = descriptor.baseUrl;
    const parsed = new URL(serializedBaseUrl);
    assert.equal(parsed.protocol, "http:", "Remote Jupyter acceptance permits only a loopback HTTP server.");
    assert.equal(parsed.hostname, "127.0.0.1", "Remote Jupyter acceptance permits only the IPv4 loopback host.");
    assert.match(parsed.port, /^(?:[1-9][0-9]{0,4})$/u, "Remote Jupyter acceptance requires an explicit port.");
    assert.ok(Number(parsed.port) <= 65_535, "Remote Jupyter acceptance port exceeds the TCP range.");
    assert.equal(parsed.username, "");
    assert.equal(parsed.password, "");
    assert.equal(parsed.pathname, "/");
    assert.equal(parsed.search, "");
    assert.equal(parsed.hash, "");
    assert.equal(parsed.origin, serializedBaseUrl, "The remote Jupyter base URL must be one canonical origin.");
    return {
      label:
        phase === "jupyter-r-remote" ? RELEASED_JUPYTER_REMOTE_R_KERNEL_LABEL : RELEASED_JUPYTER_REMOTE_KERNEL_LABEL,
      name: phase === "jupyter-r-remote" ? RELEASED_JUPYTER_REMOTE_R_KERNEL_NAME : RELEASED_JUPYTER_REMOTE_KERNEL_NAME,
      routeLabels: [RELEASED_JUPYTER_REMOTE_COLLECTION_LABEL, RELEASED_JUPYTER_REMOTE_SERVER_LABEL],
      remote: {
        baseUrl: vscode.Uri.parse(serializedBaseUrl, true),
        token: descriptor.token,
        runId,
        hostname: descriptor.hostname
      }
    };
  }

  function registerReleasedRemoteJupyterServer(
    jupyter: Jupyter,
    target: ReleasedJupyterKernelTarget
  ): JupyterServerCollection {
    assert.ok(target.remote, "A local released-Jupyter target cannot register the remote server collection.");
    const server = {
      id: `container-${target.remote.runId.replaceAll("-", "")}`,
      label: RELEASED_JUPYTER_REMOTE_SERVER_LABEL,
      connectionInformation: {
        baseUrl: target.remote.baseUrl,
        token: target.remote.token
      }
    } as const;
    return jupyter.createJupyterServerCollection(
      `openwrangler.remoteAcceptance.${target.remote.runId.replaceAll("-", "")}`,
      RELEASED_JUPYTER_REMOTE_COLLECTION_LABEL,
      {
        provideJupyterServers: () => [server],
        resolveJupyterServer: (candidate) => {
          assert.equal(candidate.id, server.id, "Released Jupyter resolved an unknown remote acceptance server.");
          return server;
        }
      }
    );
  }

  function assertReleasedJupyterKernelIdentity(
    result: Readonly<Record<string, unknown>>,
    target: ReleasedJupyterKernelTarget,
    hostPython: string
  ): void {
    assert.equal(result.setup === undefined, false, "The released-Jupyter setup result must include its marker.");
    if (!target.remote) {
      assert.equal(
        canonicalAcceptancePath(String(result.executable)),
        canonicalAcceptancePath(hostPython),
        "The local released Jupyter kernel must use the runner-selected private Python environment."
      );
      return;
    }
    assert.notEqual(
      canonicalAcceptancePath(String(result.executable)),
      canonicalAcceptancePath(hostPython),
      "The remote Jupyter kernel must not execute through the editor host's Python environment."
    );
    assert.equal(
      result.remoteRunId,
      target.remote.runId,
      "The selected kernel did not originate in the owned container."
    );
    assert.equal(
      result.hostname,
      target.remote.hostname,
      "The selected kernel reported an unexpected container hostname."
    );
    assert.equal(
      result.hostExtensionVisible,
      false,
      "The remote kernel must not be able to read the host extension installation."
    );
  }

  async function assertReleasedRemoteRuntimeTransfer(
    notebook: vscode.NotebookDocument,
    target: ReleasedJupyterKernelTarget,
    hostExtensionPath: string,
    phase: ReleasedJupyterPhase
  ): Promise<void> {
    assert.ok(target.remote, "Runtime-transfer attestation is reserved for the remote Jupyter phase.");
    await executeReleasedNotebookCell(notebook, 4, RELEASED_JUPYTER_RUNTIME_RESULT, `${phase}:runtime-transfer-cell`);
    const result = releasedNotebookJsonResult(notebook.cellAt(4), RELEASED_JUPYTER_RUNTIME_RESULT, "runtime transfer");
    assert.equal(result.remoteRunId, target.remote.runId);
    assert.equal(result.hostname, target.remote.hostname);
    assert.equal(result.hostExtensionVisible, false);
    const runtimeFile = String(result.runtimeFile);
    assert.match(
      runtimeFile,
      /^\/tmp\/openwrangler-runtime-[^/]+\/openwrangler_runtime\/__init__\.py$/u,
      "Open Wrangler must transfer its runtime into the remote kernel's own temporary filesystem."
    );
    assert.equal(
      runtimeFile.startsWith(canonicalAcceptancePath(hostExtensionPath)),
      false,
      "The remote runtime must not resolve from the host extension installation."
    );
  }

  function assertExactOpenNotebookDocument(notebook: vscode.NotebookDocument, checkpoint: string): void {
    const matches = vscode.workspace.notebookDocuments.filter(
      (candidate) => !candidate.isClosed && candidate.uri.toString() === notebook.uri.toString()
    );
    assert.equal(matches.length, 1, `The released-Jupyter notebook URI must identify one document ${checkpoint}.`);
    assert.equal(matches[0], notebook, `The released-Jupyter notebook object changed ${checkpoint}.`);
    assert.equal(notebook.isClosed, false, `The released-Jupyter notebook closed ${checkpoint}.`);
  }

  async function showExactReleasedNotebook(notebook: vscode.NotebookDocument): Promise<vscode.NotebookEditor> {
    assertExactOpenNotebookDocument(notebook, "before showing its exact editor");
    const existingEditors = vscode.window.visibleNotebookEditors.filter((candidate) => candidate.notebook === notebook);
    assert.ok(
      existingEditors.length <= 1,
      "A released-Jupyter notebook must not already be visible in multiple editor groups."
    );
    const existingEditor = existingEditors[0];
    const editor = await vscode.window.showNotebookDocument(notebook, {
      viewColumn: existingEditor?.viewColumn ?? vscode.ViewColumn.One,
      preserveFocus: false,
      preview: false
    });
    if (existingEditor) {
      assert.equal(editor, existingEditor, "Showing a visible released-Jupyter notebook must reuse its exact editor.");
    }
    assert.equal(editor.notebook, notebook, "Showing a released-Jupyter notebook must retain its exact editor.");
    assertExactOpenNotebookDocument(notebook, "after showing its exact editor");
    assertExactVisibleReleasedNotebookEditor(notebook, editor, "after showing its exact editor");
    return editor;
  }

  function assertExactVisibleReleasedNotebookEditor(
    notebook: vscode.NotebookDocument,
    editor: vscode.NotebookEditor,
    checkpoint: string
  ): void {
    const sameUriEditors = vscode.window.visibleNotebookEditors.filter(
      (candidate) => candidate.notebook.uri.toString() === notebook.uri.toString()
    );
    assert.equal(sameUriEditors.length, 1, `The released-Jupyter notebook must have one visible editor ${checkpoint}.`);
    assert.equal(sameUriEditors[0], editor, `The released-Jupyter visible editor changed ${checkpoint}.`);
    assert.equal(editor.notebook, notebook, `The released-Jupyter visible editor changed document ${checkpoint}.`);
    assert.equal(
      vscode.window.activeNotebookEditor,
      editor,
      `The released-Jupyter notebook was not active ${checkpoint}.`
    );
  }

  async function selectReleasedJupyterKernel(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    notebookEditor: vscode.NotebookEditor,
    phase: ReleasedJupyterPhase,
    targetKernel: ReleasedJupyterKernelTarget
  ): Promise<void> {
    assertExactOpenNotebookDocument(notebook, "before selecting its released Jupyter kernel");
    assert.equal(
      notebookEditor.notebook,
      notebook,
      "The released-Jupyter kernel picker must keep its captured editor."
    );
    const selection = vscode.commands.executeCommand("notebook.selectKernel", {
      notebookEditor
    });
    type SelectionState = { kind: "pending" } | { kind: "fulfilled" } | { kind: "rejected"; error: unknown };
    let selectionState: SelectionState = { kind: "pending" };
    const readSelectionState = (): SelectionState => selectionState;
    const observedSelection = Promise.resolve(selection).then(
      () => {
        selectionState = { kind: "fulfilled" };
        return selectionState;
      },
      (error: unknown) => {
        selectionState = { kind: "rejected", error };
        return selectionState;
      }
    );
    const deadline = Date.now() + 30_000;
    const traversed = new Set<string>();
    let filterForTarget = false;
    try {
      do {
        assertExactOpenNotebookDocument(notebook, "while selecting its released Jupyter kernel");
        const currentSelectionState = readSelectionState();
        if (currentSelectionState.kind === "rejected") throw currentSelectionState.error;
        const quickInput = await visibleReleasedJupyterQuickInput(workbench);
        if (!quickInput) {
          if (currentSelectionState.kind === "fulfilled") {
            throw new Error("The released-Jupyter kernel picker closed before the private kernel was selected.");
          }
          await workbench.waitForTimeout(50);
          continue;
        }
        const target = await releasedJupyterQuickPickRow(quickInput, targetKernel.label);
        if (target) {
          recordAcceptanceProgress(`${phase}:kernel-picker-target`);
          await target.click();
          const outcome = await withBoundedAcceptancePromise(
            observedSelection,
            60_000,
            "the released-Jupyter kernel selection"
          );
          if (outcome.kind === "rejected") throw outcome.error;
          assertExactOpenNotebookDocument(notebook, "after selecting its released Jupyter kernel");
          assert.equal(notebookEditor.notebook, notebook, "The released-Jupyter kernel selection changed its editor.");
          await waitForReleasedJupyterKernelLabel(workbench, targetKernel.label);
          return;
        }

        if (filterForTarget) {
          const stillOnRoutePicker = await releasedJupyterRouteLabel(quickInput, targetKernel.routeLabels);
          if (!stillOnRoutePicker) {
            const input = quickInput.locator(".quick-input-box input:visible").first();
            if ((await input.count()) > 0) {
              await input.fill(targetKernel.label);
              filterForTarget = false;
              await workbench.waitForTimeout(100);
              continue;
            }
          }
        }

        let advanced = false;
        for (const label of ["Select Another Kernel...", ...targetKernel.routeLabels]) {
          if (traversed.has(label)) continue;
          const row = await releasedJupyterQuickPickRow(quickInput, label);
          if (!row) continue;
          traversed.add(label);
          recordAcceptanceProgress(
            `${phase}:kernel-picker-${label
              .toLowerCase()
              .replaceAll(/[^a-z]+/gu, "-")
              .replaceAll(/^-|-$/gu, "")}`
          );
          await row.click();
          filterForTarget = targetKernel.routeLabels.includes(label);
          await workbench.waitForTimeout(100);
          advanced = true;
          break;
        }
        if (!advanced) await workbench.waitForTimeout(100);
      } while (Date.now() < deadline);

      const diagnostics = await releasedJupyterQuickInputDiagnostics(workbench);
      throw new Error(
        `Timed out selecting released-Jupyter kernel ${JSON.stringify(targetKernel.label)}. ` +
          `Quick-input labels: ${JSON.stringify(diagnostics)}`
      );
    } catch (error) {
      await dismissReleasedJupyterKernelPicker(workbench, observedSelection);
      throw error;
    }
  }

  async function releasedJupyterRouteLabel(
    quickInput: Locator,
    routeLabels: readonly string[]
  ): Promise<string | undefined> {
    for (const label of ["Select Another Kernel...", ...routeLabels]) {
      if (await releasedJupyterQuickPickRow(quickInput, label)) return label;
    }
    return undefined;
  }

  async function dismissReleasedJupyterKernelPicker(
    workbench: Page,
    selection: Promise<{ kind: "fulfilled" } | { kind: "rejected"; error: unknown }>
  ): Promise<void> {
    const quickInputs = workbench.mainFrame().locator(".quick-input-widget:visible");
    const count = Math.min(await quickInputs.count().catch(() => 0), 8);
    for (let index = 0; index < count; index += 1) {
      const quickInput = quickInputs.nth(index);
      const input = quickInput.locator(".quick-input-box input:visible").first();
      if ((await input.count().catch(() => 0)) > 0) {
        await input.press("Escape").catch(() => {});
      } else {
        await quickInput.press("Escape").catch(() => {});
      }
    }
    await Promise.race([selection, workbench.waitForTimeout(2_000)]).catch(() => {});
  }

  async function waitForReleasedJupyterKernelLabel(workbench: Page, expectedLabel: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    do {
      let exactMatches = 0;
      const labels = workbench.mainFrame().locator(".kernel-action-view-item .kernel-label:visible");
      const count = Math.min(await labels.count().catch(() => 0), 16);
      for (let index = 0; index < count; index += 1) {
        if (
          (
            await labels
              .nth(index)
              .innerText()
              .catch(() => "")
          ).trim() === expectedLabel
        )
          exactMatches += 1;
      }
      if (exactMatches === 1) return;
      assert.ok(exactMatches < 2, `The workbench exposed duplicate ${JSON.stringify(expectedLabel)} kernel labels.`);
      await workbench.waitForTimeout(50);
    } while (Date.now() < deadline);
    throw new Error(`The workbench did not confirm selected kernel ${JSON.stringify(expectedLabel)}.`);
  }

  async function visibleReleasedJupyterQuickInput(workbench: Page): Promise<Locator | undefined> {
    const quickInput = workbench.mainFrame().locator(".quick-input-widget:visible").last();
    if ((await quickInput.count().catch(() => 0)) > 0 && (await quickInput.isVisible().catch(() => false))) {
      return quickInput;
    }
    return undefined;
  }

  async function releasedJupyterQuickPickRow(quickInput: Locator, label: string): Promise<Locator | undefined> {
    const labels = quickInput.locator(".quick-input-list [role='option'] .label-name:visible");
    const visibleLabels = await labels.allInnerTexts();
    assert.ok(
      visibleLabels.length <= 256,
      "The released-Jupyter kernel picker exceeded its bounded visible option count."
    );
    const matches = visibleLabels.filter((text) => text.trim() === label).length;
    assert.ok(matches < 2, `The released-Jupyter kernel picker exposed duplicate ${JSON.stringify(label)} rows.`);
    if (matches === 0) return undefined;
    const exactLabel = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*$`, "u");
    return labels.filter({ hasText: exactLabel }).locator("xpath=ancestor::*[@role='option'][1]");
  }

  async function releasedJupyterQuickInputDiagnostics(workbench: Page): Promise<string[]> {
    const diagnostics: string[] = [];
    const labels = workbench.mainFrame().locator(".quick-input-widget:visible [role='option'] .label-name:visible");
    const count = Math.min(await labels.count().catch(() => 0), 64);
    for (let index = 0; index < count; index += 1) {
      diagnostics.push(
        (
          await labels
            .nth(index)
            .innerText()
            .catch(() => "")
        )
          .trim()
          .slice(0, 256)
      );
    }
    return diagnostics;
  }

  async function boundedReleasedJupyterQuickInputDiagnostics(workbench: Page): Promise<string[] | string> {
    try {
      return await withBoundedAcceptancePromise(
        releasedJupyterQuickInputDiagnostics(workbench),
        WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
        "released-Jupyter quick-input diagnostics"
      );
    } catch {
      return "unavailable within the diagnostics deadline";
    }
  }

  async function exerciseFirstNotebookResultBeforeFormatterConsent(
    workbench: Page,
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    notebookEditor: vscode.NotebookEditor,
    jupyterApi: Jupyter
  ): Promise<void> {
    const checkpoint = "jupyter-allow:first-result";
    const removedRerunHint = "Run this cell again to open the current dataframe in Open Wrangler.";
    const configuration = vscode.workspace.getConfiguration("openWrangler");
    assert.equal(
      configuration.get("notebookPreviewProvider"),
      "disabled",
      "The first-result fixture must begin before automatic notebook work is enabled."
    );
    const cell = notebook.cellAt(RELEASED_JUPYTER_FIRST_RESULT_CELL);
    const initialExecutionOrder = cell.executionSummary?.executionOrder;
    assert.equal(
      initialExecutionOrder,
      undefined,
      "The first-result fixture cell must not have an execution order before acceptance."
    );
    assert.equal(cell.outputs.length, 0, "The first-result fixture cell must begin without saved output.");
    const kernel = await jupyterApi.kernels.getKernel(notebook.uri);
    assert.ok(kernel, "The first-result fallback requires the exact selected notebook kernel.");

    const range = new vscode.NotebookRange(RELEASED_JUPYTER_FIRST_RESULT_CELL, RELEASED_JUPYTER_FIRST_RESULT_CELL + 1);
    notebookEditor.selection = range;
    notebookEditor.selections = [range];
    notebookEditor.revealRange(range, vscode.NotebookEditorRevealType.InCenter);
    await waitFor(
      () =>
        notebookEditor.visibleRanges.some(
          (visible) =>
            visible.start <= RELEASED_JUPYTER_FIRST_RESULT_CELL && visible.end > RELEASED_JUPYTER_FIRST_RESULT_CELL
        ),
      WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
      "the first Pandas result cell to become visible before formatter consent"
    );
    assertExactVisibleReleasedNotebookEditor(notebook, notebookEditor, "before enabling notebook previews");
    await configuration.update("notebookPreviewProvider", "openWrangler", vscode.ConfigurationTarget.Workspace);
    assert.equal(
      vscode.workspace.getConfiguration("openWrangler").get("notebookPreviewProvider"),
      "openWrangler",
      "Open Wrangler must own automatic previews before the first-result execution."
    );
    assertExactVisibleReleasedNotebookEditor(notebook, notebookEditor, "before executing the first result");
    recordAcceptanceProgress(`${checkpoint}:execute`);
    await executeReleasedNotebookCell(
      notebook,
      RELEASED_JUPYTER_FIRST_RESULT_CELL,
      undefined,
      checkpoint,
      notebookEditor
    );
    const executionOrder = cell.executionSummary?.executionOrder;
    assert.ok(
      Number.isSafeInteger(executionOrder) && Number(executionOrder) > 0,
      "The first Pandas result must publish one positive execution order before formatter consent."
    );
    const outputMimes = cell.outputs.flatMap((output) => output.items.map((item) => item.mime));
    assert.equal(
      outputMimes.includes(OPEN_WRANGLER_MIME_V2),
      false,
      "The first result must not contain Open Wrangler MIME before kernel consent."
    );
    assert.ok(
      cell.outputs.some((output) => output.metadata?.outputType === "execute_result"),
      "The first-result fallback must be exercised by a real Jupyter execute_result."
    );
    const outputText = notebookCellOutputText(cell);
    assert.equal(
      outputText.includes(removedRerunHint),
      false,
      "The first cell output must not restore the removed rerun instruction."
    );
    assert.equal(
      testing.diagnostics().sessionCount,
      0,
      "Executing the first result must not open a session by itself."
    );

    const consent = await waitForReleasedJupyterConsent(workbench, testing);
    assertExactOpenNotebookDocument(notebook, "while first-result kernel consent belongs to the fixture notebook");
    recordAcceptanceProgress(`${checkpoint}:consent`);
    await consent.allow.click();
    await consent.dialog.waitFor({ state: "hidden", timeout: 10_000 });
    assert.equal(
      vscode.workspace.getConfiguration("openWrangler").get("notebookPreviewProvider"),
      "openWrangler",
      "The first-result action must keep Open Wrangler as the automatic preview owner."
    );

    notebookEditor.selection = range;
    notebookEditor.selections = [range];
    notebookEditor.revealRange(range, vscode.NotebookEditorRevealType.AtTop);
    await waitFor(
      () =>
        notebookEditor.visibleRanges.some(
          (visible) =>
            visible.start <= RELEASED_JUPYTER_FIRST_RESULT_CELL && visible.end > RELEASED_JUPYTER_FIRST_RESULT_CELL
        ),
      WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
      "the first Pandas result cell to become visible again after kernel consent"
    );
    const action = await waitForReleasedNotebookCellResultAction(
      workbench,
      testing,
      notebook,
      notebookEditor,
      RELEASED_JUPYTER_FIRST_RESULT_CELL
    );
    const actionText = (await action.innerText()).replace(/\s+/gu, " ").trim();
    assert.equal(actionText, "Open in Open Wrangler", "The cell status fallback must use the canonical action label.");
    assert.equal(
      await workbench.getByText(removedRerunHint, { exact: true }).count(),
      0,
      "The notebook workbench must not display the removed rerun instruction."
    );

    const beforeClickOutput = notebookCellOutputText(cell);
    const receipt = async (): Promise<NonNullable<ReturnType<TestApi["activeSession"]>>> => {
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.metadata.backend === "pandas" &&
            active.metadata.source.kind === "notebookVariable" &&
            active.metadata.source.label === "DataFrame" &&
            active.metadata.source.uri === notebook.uri.toString() &&
            active.metadata.shape.rows === 3 &&
            active.metadata.shape.columns === 12
          );
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        "the first Pandas result to open from its cell status action",
        () => JSON.stringify(testing.diagnostics())
      );
      const active = testing.activeSession();
      assert.ok(active, "The first-result cell status action must publish an active session.");
      return active;
    };
    recordAcceptanceProgress(`${checkpoint}:action-ready`);
    const session = await invokeAcceptanceActionOnceWithAuthoritativeReceipt({
      description: "the first-result cell status action",
      activate: () => action.click({ timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
      receipt,
      authoritativeReceiptAfterActivationFailure: receipt
    });
    recordAcceptanceProgress(`${checkpoint}:session-open`);
    try {
      assert.match(
        session.metadata.source.variableName ?? "",
        /^__openwrangler_live_result_[0-9a-f]{32}$/u,
        "The first-result action must bind the exact live Out value through an opaque handle."
      );
      assert.deepEqual(session.metadata.shape, { rows: 3, columns: 12 });
      assert.deepEqual(session.metadata.filteredShape, { rows: 3, columns: 12 });
      const page = await testing.request({
        kind: "getPage",
        columnOffset: 0,
        columnLimit: 12,
        viewRequestId: "released-jupyter-first-result-page",
        sessionId: session.sessionId,
        revision: session.metadata.revision,
        offset: 0,
        limit: 3,
        filterModel: session.metadata.filterModel
      });
      assert.equal(page.kind, "page");
      if (page.kind !== "page") throw new Error("The first-result page did not resolve.");
      assert.equal(page.page.totalRows, 3);
      assert.equal(page.page.rows[0]?.values[0]?.display, "2499998");
      assert.equal(page.page.rows[2]?.values[0]?.display, "2500000");
      assert.equal(
        await jupyterApi.kernels.getKernel(notebook.uri),
        kernel,
        "Opening the first result must retain the exact kernel that produced it."
      );
      assert.equal(
        cell.executionSummary?.executionOrder,
        executionOrder,
        "Opening the first result must not rerun its notebook cell."
      );
      assert.equal(
        notebookCellOutputText(cell),
        beforeClickOutput,
        "Opening the first result must not replace or rerender its original output."
      );
      assert.equal(
        cell.outputs.flatMap((output) => output.items.map((item) => item.mime)).includes(OPEN_WRANGLER_MIME_V2),
        false,
        "Opening the first result must not rewrite it as Open Wrangler MIME."
      );
    } finally {
      await disposePackagedSessionPanel(testing, session.sessionId, "the first-result session");
      recordAcceptanceProgress(`${checkpoint}:session-closed`);
    }
  }

  async function waitForReleasedNotebookCellResultAction(
    workbench: Page,
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    notebookEditor: vscode.NotebookEditor,
    cellIndex: number
  ): Promise<Locator> {
    const deadline = Date.now() + OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS;
    do {
      assertExactVisibleReleasedNotebookEditor(notebook, notebookEditor, "while locating its first-result action");
      const overlays = workbench.locator(".notebookOverlay:visible");
      const overlayCount = await overlays.count().catch(() => 0);
      assert.ok(overlayCount < 2, "The workbench exposed duplicate visible notebook overlays.");
      const row = overlays
        .first()
        .locator(`.cell-list-container .monaco-list-rows > [data-index="${cellIndex}"]:visible`);
      const rowCount = await row.count().catch(() => 0);
      assert.ok(rowCount < 2, "The active notebook exposed duplicate rows for the first-result cell.");
      const action = row.locator(
        '.cell-statusbar-container:visible .cell-status-item.cell-status-item-has-command[aria-label="Open executed dataframe result in Open Wrangler"]:visible'
      );
      const actionCount = await action.count().catch(() => 0);
      assert.ok(actionCount < 2, "The active notebook exposed duplicate Open Wrangler result actions.");
      if (actionCount === 1 && (await action.isVisible().catch(() => false))) {
        const [bounds, viewport] = await Promise.all([
          action.boundingBox().catch(() => null),
          workbench.evaluate(() => {
            const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
            return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
          })
        ]);
        if (
          bounds &&
          bounds.width > 0 &&
          bounds.height > 0 &&
          bounds.x < viewport.width &&
          bounds.x + bounds.width > 0 &&
          bounds.y < viewport.height &&
          bounds.y + bounds.height > 0
        ) {
          return action;
        }
      }
      await workbench.waitForTimeout(50);
    } while (Date.now() < deadline);
    throw new Error(
      "Timed out waiting for the Open Wrangler result action in the active notebook. " +
        `Tracker: ${JSON.stringify(testing.notebookCellResultDiagnostics() ?? { stage: "unavailable" })}.`
    );
  }

  async function executeReleasedNotebookCell(
    notebook: vscode.NotebookDocument,
    index: number,
    expectedText: string | readonly string[] | undefined,
    checkpoint: string,
    expectedEditor?: vscode.NotebookEditor,
    failureDiagnostic?: "r-setup"
  ): Promise<void> {
    assertExactOpenNotebookDocument(notebook, `before executing cell ${index}`);
    if (expectedEditor) {
      assertExactVisibleReleasedNotebookEditor(notebook, expectedEditor, `before executing cell ${index}`);
    }
    assert.ok(index >= 0 && index < notebook.cellCount, `Released-Jupyter cell ${index} must exist.`);
    const cell = notebook.cellAt(index);
    let observedFreshExecutionSummary = false;
    let outputAttachmentFailure: string | undefined;
    const executionListener = vscode.workspace.onDidChangeNotebookDocument((event) => {
      if (event.notebook !== notebook) return;
      for (const change of event.cellChanges) {
        if (change.cell !== cell) continue;
        if (change.executionSummary !== undefined) observedFreshExecutionSummary = true;
        if (change.outputs !== undefined && expectedEditor) {
          try {
            assertExactVisibleReleasedNotebookEditor(notebook, expectedEditor, `while cell ${index} published output`);
          } catch (error) {
            outputAttachmentFailure = error instanceof Error ? error.message : String(error);
          }
        }
      }
    });
    try {
      const deadline = Date.now() + 120_000;
      recordAcceptanceProgress(`${checkpoint}:dispatch`);
      if (expectedEditor) {
        assertExactVisibleReleasedNotebookEditor(
          notebook,
          expectedEditor,
          `immediately before dispatching cell ${index}`
        );
      }
      const command = Promise.resolve(
        vscode.commands.executeCommand("notebook.cell.execute", {
          ranges: [{ start: index, end: index + 1 }],
          document: notebook.uri
        })
      );
      type CommandState = { kind: "pending" } | { kind: "fulfilled" } | { kind: "rejected"; error: unknown };
      let commandState: CommandState = { kind: "pending" };
      const readCommandState = (): CommandState => commandState;
      void command.then(
        () => {
          commandState = { kind: "fulfilled" };
        },
        (error: unknown) => {
          commandState = { kind: "rejected", error };
        }
      );
      recordAcceptanceProgress(`${checkpoint}:dispatched`);
      let publishedExecutionObservation = false;
      do {
        assertExactOpenNotebookDocument(notebook, `while waiting for cell ${index}`);
        if (expectedEditor) {
          assertExactVisibleReleasedNotebookEditor(notebook, expectedEditor, `while waiting for cell ${index}`);
        }
        assert.equal(outputAttachmentFailure, undefined, outputAttachmentFailure);
        const currentCommandState = readCommandState();
        if (currentCommandState.kind === "rejected") {
          recordAcceptanceProgress(`${checkpoint}:command-rejected`);
          throw currentCommandState.error;
        }
        if (observedFreshExecutionSummary && !publishedExecutionObservation) {
          publishedExecutionObservation = true;
          recordAcceptanceProgress(`${checkpoint}:execution-observed`);
        }
        if (observedFreshExecutionSummary && cell.executionSummary?.success === true) {
          const expectedTexts = typeof expectedText === "string" ? [expectedText] : expectedText;
          if (
            expectedTexts === undefined ||
            expectedTexts.some((candidate) => notebookCellOutputText(cell).includes(candidate))
          ) {
            recordAcceptanceProgress(`${checkpoint}:output-complete`);
            await withBoundedAcceptancePromise(command, 10_000, `released-Jupyter cell ${index} command completion`);
            if (expectedEditor) {
              assertExactVisibleReleasedNotebookEditor(notebook, expectedEditor, `after completing cell ${index}`);
            }
            recordAcceptanceProgress(`${checkpoint}:complete`);
            return;
          }
        }
        if (observedFreshExecutionSummary && cell.executionSummary?.success === false) {
          recordAcceptanceProgress(`${checkpoint}:execution-failed`);
          const rSetupStage =
            failureDiagnostic === "r-setup" ? releasedNotebookRSetupFailureStage(cell.outputs) : undefined;
          throw new Error(releasedNotebookExecutionFailureMessage(index, cell.outputs, rSetupStage));
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      recordAcceptanceProgress(`${checkpoint}:timeout`);
      throw new Error(
        `Timed out waiting for a fresh released-Jupyter execution of cell ${index}. ` +
          `Command: ${readCommandState().kind}. Output: ${releasedNotebookOutputClassification(cell.outputs)}.`
      );
    } finally {
      executionListener.dispose();
    }
  }

  function notebookCellOutputText(cell: vscode.NotebookCell): string {
    return cell.outputs
      .flatMap((output) => output.items)
      .map((item) => Buffer.from(item.data).toString("utf8"))
      .join("\n");
  }

  function releasedNotebookSetupResult(cell: vscode.NotebookCell): Record<string, unknown> {
    return releasedNotebookJsonResult(cell, RELEASED_JUPYTER_SETUP_RESULT, "setup");
  }

  function releasedNotebookJsonResult(
    cell: vscode.NotebookCell,
    marker: string,
    description: string
  ): Record<string, unknown> {
    const text = notebookCellOutputText(cell);
    const markerIndex = text.lastIndexOf(marker);
    assert.notEqual(markerIndex, -1, `The notebook ${description} omitted its result marker: ${JSON.stringify(text)}`);
    const serialized = text
      .slice(markerIndex + marker.length)
      .trim()
      .split(/\r?\n/u)[0];
    assert.ok(serialized, `The notebook ${description} returned an empty result.`);
    const parsed: unknown = JSON.parse(serialized);
    assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
    return parsed as Record<string, unknown>;
  }

  function canonicalAcceptancePath(candidate: string): string {
    const resolved = path.normalize(path.resolve(candidate));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  function releasedWorkbenchFrames(workbench: Page): Frame[] {
    const browser = workbench.context().browser();
    const pages = browser?.contexts().flatMap((context) => context.pages()) ?? [workbench];
    return pages.flatMap((page) => page.frames());
  }

  async function waitForReleasedJupyterConsent(
    workbench: Page,
    testing: TestApi
  ): Promise<{ dialog: Locator; allow: Locator; deny: Locator }> {
    const deadline = Date.now() + OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS;
    let dialog: Locator | undefined;
    do {
      const candidate = workbench
        .mainFrame()
        .locator(".monaco-dialog-box:visible")
        .filter({ hasText: RELEASED_JUPYTER_CONSENT_MESSAGE })
        .last();
      if ((await candidate.count().catch(() => 0)) > 0 && (await candidate.isVisible().catch(() => false))) {
        dialog = candidate;
      }
      if (dialog) break;
      const panelError = await visibleOpenWranglerPanelAlert(workbench);
      if (panelError) {
        throw new Error(`Open Wrangler failed before released Jupyter displayed kernel consent: ${panelError}`);
      }
      await workbench.waitForTimeout(50);
    } while (Date.now() < deadline);
    if (!dialog) {
      throw new Error(
        "Timed out waiting for released Jupyter kernel consent during proactive formatter preparation. " +
          `State: ${JSON.stringify({
            tabCount: releasedJupyterSessionTabs().length,
            coordinator: testing.diagnostics(),
            webviewFrames: releasedWorkbenchFrames(workbench).filter(
              (frame) => classifyRendererUrl(frame.url()).isOpenWranglerWebview
            ).length
          })}`
      );
    }
    const text = await dialog.innerText();
    assert.ok(text.includes(RELEASED_JUPYTER_CONSENT_MESSAGE), "The Jupyter consent message must name Open Wrangler.");
    assert.ok(
      text.includes(RELEASED_JUPYTER_CONSENT_DETAIL),
      "The Jupyter consent must explain kernel execution access."
    );
    const allow = dialog.getByRole("button", { name: "Allow", exact: true });
    const deny = dialog.getByRole("button", { name: "Deny", exact: true });
    const learnMore = dialog.getByRole("button", { name: "Learn more", exact: true });
    assert.equal(await allow.count(), 1, "The released Jupyter consent must expose one Allow action.");
    assert.equal(await deny.count(), 1, "The released Jupyter consent must expose one Deny action.");
    assert.equal(await learnMore.count(), 1, "The released Jupyter consent must expose one Learn More action.");
    return { dialog, allow, deny };
  }

  async function visibleReleasedJupyterConsentCount(workbench: Page): Promise<number> {
    return workbench
      .mainFrame()
      .locator(".monaco-dialog-box:visible")
      .filter({ hasText: RELEASED_JUPYTER_CONSENT_MESSAGE })
      .count()
      .catch(() => 0);
  }

  async function waitForReleasedJupyterTerminalPanelError(workbench: Page, testing: TestApi): Promise<string> {
    const deadline = Date.now() + OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS;
    do {
      const panelError = await visibleOpenWranglerPanelAlert(workbench);
      if (panelError) return panelError;
      await workbench.waitForTimeout(50);
    } while (Date.now() < deadline);
    const diagnostics = await boundedImportPromptDiagnostics(workbench);
    const browser = workbench.context().browser();
    const openWranglerFrames = openWranglerWebviewTargets(
      workbench,
      browser,
      OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT
    );
    const frameDiagnostics = await Promise.all(
      openWranglerFrames.map(async (target) => ({
        ...rendererTargetDiagnostic(target, {}),
        apps: await target.frame
          .locator("main.app")
          .count()
          .catch(() => -1),
        text: (
          await target.frame
            .locator("main.app")
            .first()
            .innerText()
            .catch(() => "")
        )
          .replace(/\s+/gu, " ")
          .trim()
          .slice(0, 2_000),
        alerts: (
          await target.frame
            .locator("main.app")
            .first()
            .getByRole("alert")
            .allInnerTexts()
            .catch(() => [])
        ).slice(0, 8)
      }))
    );
    throw new Error(
      "Timed out waiting for the persisted released-Jupyter denial to reach a terminal panel error. " +
        `State: ${JSON.stringify({
          sessionTabs: releasedJupyterSessionTabs().map((tab) => tab.label),
          coordinator: testing.diagnostics(),
          webviewFrames: frameDiagnostics,
          ui: diagnostics
        })}`
    );
  }

  async function visibleOpenWranglerPanelAlert(workbench: Page): Promise<string | undefined> {
    const browser = workbench.context().browser();
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    for (const target of openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT)) {
      if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
      try {
        const app = target.frame.locator("main.app").first();
        if ((await app.count()) === 0 || !(await app.isVisible())) continue;
        const alert = app.getByRole("alert").first();
        if ((await alert.count()) === 0 || !(await alert.isVisible())) continue;
        const message = (await alert.innerText()).trim();
        if (message.length > 0) return message;
      } catch (error) {
        ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
      }
    }
    return undefined;
  }

  async function waitForStableReleasedJupyterSessionCount(
    testing: TestApi,
    expected: number,
    stableForMs: number,
    timeoutMs: number
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let stableSince = testing.diagnostics().sessionCount === expected ? Date.now() : undefined;
    do {
      if (testing.diagnostics().sessionCount === expected) {
        stableSince ??= Date.now();
        if (Date.now() - stableSince >= stableForMs) return;
      } else {
        stableSince = undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error(
      `Timed out waiting for released-Jupyter session count ${expected}: ${JSON.stringify(testing.diagnostics())}`
    );
  }

  async function withBoundedAcceptancePromise<T>(
    promise: Thenable<T>,
    timeoutMs: number,
    description: string
  ): Promise<T> {
    let timeout: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${description}.`)), timeoutMs);
        })
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  async function waitForReleasedVariableSession(
    workbench: Page,
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    expected: ReleasedVariableExpectation,
    description: string
  ): Promise<NonNullable<ReturnType<TestApi["activeSession"]>>> {
    try {
      await waitFor(
        () => {
          const active = testing.activeSession();
          return (
            active?.metadata.source.kind === "notebookVariable" &&
            active.metadata.source.variableName === expected.name &&
            active.metadata.source.uri === notebook.uri.toString()
          );
        },
        SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
        description,
        () => JSON.stringify(testing.diagnostics())
      );
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)} ` +
          `Released-Jupyter panel state: ${JSON.stringify({
            alert: await visibleOpenWranglerPanelAlert(workbench),
            sessionTabs: releasedJupyterSessionTabs().map((tab) => tab.label),
            coordinator: testing.diagnostics(),
            ui: await boundedImportPromptDiagnostics(workbench)
          })}`
      );
    }
    assertExactOpenNotebookDocument(notebook, `after opening ${expected.name}`);
    const active = testing.activeSession();
    assert.ok(active, `${description} must publish an active session.`);
    assert.equal(active.metadata.backend, expected.backend);
    if (expected.backend === "duckdb") {
      assert.deepEqual(active.metadata.source.duckdbConnection, { kind: "variable", name: "duckdb_connection" });
    }
    if (expected.rDataframeFlavor !== undefined) {
      assert.equal(active.metadata.rDataframeFlavor, expected.rDataframeFlavor);
    }
    assert.equal(active.metadata.source.kind, "notebookVariable");
    assert.equal(active.metadata.source.variableName, expected.name);
    assert.equal(active.metadata.source.uri, notebook.uri.toString());
    assert.equal(active.metadata.capabilities.notebookInsert, expected.notebookInsert ?? true);
    return active;
  }

  async function openReleasedRendererVariableSession(
    action: NotebookRendererButton,
    workbench: Page,
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    expected: ReleasedVariableExpectation,
    description: string,
    checkpoint: string
  ): Promise<NonNullable<ReturnType<TestApi["activeSession"]>>> {
    recordAcceptanceProgress(`${checkpoint}:button-ready`);
    const receipt = async (): Promise<NonNullable<ReturnType<TestApi["activeSession"]>>> => {
      if (expected.backend === "duckdb") await selectReleasedDuckDBConnection(workbench, notebook);
      const active = await waitForReleasedVariableSession(workbench, testing, notebook, expected, description);
      recordAcceptanceProgress(`${checkpoint}:receipt`);
      return active;
    };
    return invokeAcceptanceActionOnceWithAuthoritativeReceipt({
      description,
      activate: async () => {
        recordAcceptanceProgress(`${checkpoint}:activate`);
        await activateNotebookRendererButtonOnce(workbench, action);
      },
      receipt,
      authoritativeReceiptAfterActivationFailure: receipt
    });
  }

  async function openReleasedVariableSession(
    workbench: Page,
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    expected: ReleasedVariableExpectation,
    description: string
  ): Promise<NonNullable<ReturnType<TestApi["activeSession"]>>> {
    assertExactOpenNotebookDocument(notebook, `before opening ${expected.name}`);
    const notebookEditor = await showExactReleasedNotebook(notebook);
    assertExactVisibleReleasedNotebookEditor(
      notebook,
      notebookEditor,
      `immediately before dispatching ${expected.name}`
    );
    await vscode.commands.executeCommand("openWrangler.launchDataViewer", {
      name: expected.name,
      type: expected.type,
      fileName: notebook.uri
    });
    assertExactOpenNotebookDocument(notebook, `after dispatching ${expected.name}`);
    return waitForReleasedVariableSession(workbench, testing, notebook, expected, description);
  }

  async function assertReleasedSessionPage(
    testing: TestApi,
    active: NonNullable<ReturnType<TestApi["activeSession"]>>,
    firstValue: string,
    viewRequestId: string
  ): Promise<Extract<OpenWranglerResponse, { kind: "page" }>> {
    recordAcceptanceProgress(`${viewRequestId}:request`);
    const response = await withBoundedAcceptancePromise(
      testing.request(
        {
          kind: "getPage",
          ...GRID_COLUMN_WINDOW,
          viewRequestId,
          sessionId: active.sessionId,
          revision: active.metadata.revision,
          offset: 0,
          limit: 10,
          filterModel: active.metadata.filterModel
        },
        { ephemeralPage: true }
      ),
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      `released-Jupyter page ${viewRequestId}`
    );
    recordAcceptanceProgress(`${viewRequestId}:response`);
    assert.equal(
      response.kind,
      "page",
      response.kind === "error" ? `${viewRequestId}: ${response.code}: ${response.message}` : undefined
    );
    if (response.kind !== "page") throw new Error(`Released-Jupyter page ${viewRequestId} did not resolve.`);
    assert.equal(response.page.rows[0]?.values[0]?.display, firstValue);
    return response;
  }

  async function assertReleasedRNotebookCodeInsertion(
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    active: NonNullable<ReturnType<TestApi["activeSession"]>>,
    code: string,
    variableName: string,
    phase: "jupyter-r" | "jupyter-r-remote",
    outputDirectory: string
  ): Promise<number> {
    assert.equal(active.metadata.source.kind, "notebookVariable");
    assert.equal(active.metadata.source.variableName, variableName);
    assert.equal(active.metadata.backend, "r");
    assert.equal(active.metadata.mode, "editing");
    assert.equal(active.metadata.capabilities.notebookInsert, true);
    assert.ok(code, "R notebook insertion requires native generated R code.");
    assertReleasedRGeneratedCode(code, "case_id");
    const before = Array.from({ length: notebook.cellCount }, (_, index) => ({
      text: notebook.cellAt(index).document.getText(),
      languageId: notebook.cellAt(index).document.languageId
    }));
    const decoyPath = path.join(outputDirectory, `${phase}.r-insertion-decoy.ipynb`);
    writeFileSync(
      decoyPath,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: ["decoy_value <- 99\n"]
          }
        ],
        metadata: {
          kernelspec: {
            display_name: "R (Open Wrangler)",
            language: "R",
            name: "ir"
          }
        },
        nbformat: 4,
        nbformat_minor: 5
      })
    );
    const decoy = await vscode.workspace.openNotebookDocument(vscode.Uri.file(decoyPath));
    try {
      await vscode.window.showNotebookDocument(decoy, { viewColumn: vscode.ViewColumn.One });
      assertExactOpenNotebookDocument(decoy, "after showing the native R insertion decoy");
      const decoyBefore = Array.from({ length: decoy.cellCount }, (_, index) => ({
        text: decoy.cellAt(index).document.getText(),
        languageId: decoy.cellAt(index).document.languageId
      }));

      testing.setActiveSession(active.sessionId);
      assertExactOpenNotebookDocument(notebook, "before native R insertion");
      assert.equal(
        vscode.window.activeNotebookEditor?.notebook,
        decoy,
        "Native R insertion acceptance must keep a different notebook active."
      );
      recordAcceptanceProgress(`${phase}:editing:insertion-dispatch`);
      const result = await withBoundedAcceptancePromise(
        vscode.commands.executeCommand<boolean>("openWrangler.insertNotebookCode"),
        30_000,
        "native R generated-code insertion"
      );
      assert.equal(result, true, "Native R generated-code insertion must report success.");
      assert.deepEqual(
        Array.from({ length: decoy.cellCount }, (_, index) => ({
          text: decoy.cellAt(index).document.getText(),
          languageId: decoy.cellAt(index).document.languageId
        })),
        decoyBefore,
        "Native R insertion must not target a different active notebook."
      );
      const inserted = Array.from({ length: notebook.cellCount }, (_, index) => index).filter((index) => {
        const cell = notebook.cellAt(index);
        return (
          cell.document.getText() === code &&
          cell.document.languageId === "r" &&
          cell.metadata.openWrangler?.source === variableName
        );
      });
      assert.equal(inserted.length, 1, "Native R insertion must add one uniquely marked R cell.");
      const insertedIndex = inserted[0];
      assert.notEqual(insertedIndex, undefined);
      const insertedCell = notebook.cellAt(insertedIndex);
      const marker = insertedCell.metadata.openWrangler;
      assert.deepEqual(marker, {
        source: variableName,
        backend: "r",
        languageId: "r",
        generated: true,
        insertionId: marker.insertionId
      });
      assert.equal(typeof marker.insertionId, "string");
      assert.deepEqual(
        Array.from({ length: notebook.cellCount }, (_, index) => index)
          .filter((index) => index !== insertedIndex)
          .map((index) => ({
            text: notebook.cellAt(index).document.getText(),
            languageId: notebook.cellAt(index).document.languageId
          })),
        before,
        "Native R insertion must not rewrite any existing cell."
      );
      return insertedIndex;
    } finally {
      const decoyTab = notebookTab(decoy.uri);
      if (decoyTab) await vscode.window.tabGroups.close(decoyTab, true);
      rmSync(decoyPath, { force: true });
    }
  }

  async function assertReleasedNotebookCodeInsertion(
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    active: NonNullable<ReturnType<TestApi["activeSession"]>>,
    variableName: string,
    inputColumnName: string,
    outputColumnName: string,
    phase: ReleasedJupyterPhase
  ): Promise<void> {
    assert.equal(active.metadata.source.kind, "notebookVariable");
    assert.equal(active.metadata.mode, "editing");
    assert.equal(active.metadata.steps.length, 0);
    const preview = await testing.request({
      kind: "previewStep",
      ...GRID_COLUMN_WINDOW,
      sessionId: active.sessionId,
      revision: active.metadata.revision,
      step: {
        id: "released-jupyter-insertion-formula",
        kind: "formula",
        params: {
          leftColumn: columnReference(active.metadata, inputColumnName),
          operator: "add",
          value: 10,
          newColumn: outputColumnName
        }
      },
      offset: 0,
      limit: 10
    });
    assert.equal(preview.kind, "stepPreview");
    if (preview.kind !== "stepPreview") {
      throw new Error("Released-Jupyter insertion did not preview its real formula step.");
    }
    const applied = await testing.request({
      kind: "applyDraft",
      ...GRID_COLUMN_WINDOW,
      sessionId: active.sessionId,
      revision: preview.revision,
      offset: 0,
      limit: 10
    });
    assert.equal(applied.kind, "planUpdated");
    if (applied.kind !== "planUpdated") {
      throw new Error("Released-Jupyter insertion did not apply its real formula step.");
    }
    const insertionActive = testing.activeSession();
    assert.equal(insertionActive?.sessionId, active.sessionId);
    assert.equal(insertionActive?.metadata.steps.length, 1);
    assert.equal(insertionActive?.metadata.steps[0]?.kind, "formula");
    assert.equal(
      insertionActive?.metadata.schema.some((column) => column.name === outputColumnName),
      true
    );
    const code = insertionActive?.code;
    assert.ok(code, "Released-Jupyter insertion requires the engine's real generated cleaning code.");
    assert.match(code, /import pandas as pd/u);
    assert.match(code, /def clean_data\(df\):/u);
    assert.equal(code.includes(outputColumnName), true);
    const before = Array.from({ length: notebook.cellCount }, (_, index) => notebook.cellAt(index).document.getText());
    const decoyPath = path.join(path.dirname(notebook.uri.fsPath), "released-jupyter-insertion-decoy.ipynb");
    writeFileSync(
      decoyPath,
      JSON.stringify({
        cells: [
          {
            cell_type: "code",
            execution_count: null,
            metadata: {},
            outputs: [],
            source: ["decoy_value = 99\n"]
          }
        ],
        metadata: {
          kernelspec: {
            display_name: "Python 3.12 (Open Wrangler)",
            language: "python",
            name: "openwrangler-acceptance"
          }
        },
        nbformat: 4,
        nbformat_minor: 5
      })
    );
    const decoy = await vscode.workspace.openNotebookDocument(vscode.Uri.file(decoyPath));
    let insertedIndex: number | undefined;
    try {
      recordAcceptanceProgress(`${phase}:insertion-decoy`);
      await vscode.window.showNotebookDocument(decoy, { viewColumn: vscode.ViewColumn.One });
      assertExactOpenNotebookDocument(decoy, "after showing the insertion decoy");
      const decoyBefore = Array.from({ length: decoy.cellCount }, (_, index) => decoy.cellAt(index).document.getText());

      testing.setActiveSession(active.sessionId);
      recordAcceptanceProgress(`${phase}:insertion-decoy-active`);
      assertExactOpenNotebookDocument(notebook, "before released-Jupyter generated-code insertion");
      assertExactOpenNotebookDocument(decoy, "before insertion while the decoy remained open");
      assert.equal(
        vscode.window.activeNotebookEditor?.notebook,
        decoy,
        "Released-Jupyter insertion acceptance must keep a different notebook active."
      );
      recordAcceptanceProgress(`${phase}:insertion-dispatch`);
      let insertionResult: boolean | undefined;
      try {
        insertionResult = await withBoundedAcceptancePromise(
          vscode.commands.executeCommand<boolean>("openWrangler.insertNotebookCode"),
          30_000,
          "released-Jupyter generated-code insertion"
        );
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} ` +
            `Diagnostics: ${JSON.stringify(
              await releasedNotebookInsertionDiagnostics(testing, notebook, code, variableName)
            )}`
        );
      }
      if (insertionResult !== true) {
        throw new Error(
          `Released-Jupyter generated-code insertion returned ${JSON.stringify(insertionResult)}. ` +
            `Diagnostics: ${JSON.stringify(
              await releasedNotebookInsertionDiagnostics(testing, notebook, code, variableName)
            )}`
        );
      }
      recordAcceptanceProgress(`${phase}:insertion-complete`);
      assertExactOpenNotebookDocument(notebook, "after released-Jupyter generated-code insertion");
      assertExactOpenNotebookDocument(decoy, "after insertion while the decoy remained open");
      assert.deepEqual(
        Array.from({ length: decoy.cellCount }, (_, index) => decoy.cellAt(index).document.getText()),
        decoyBefore,
        "Released-Jupyter insertion must not target a different active notebook."
      );
      const inserted = Array.from({ length: notebook.cellCount }, (_, index) => index).filter((index) => {
        const cell = notebook.cellAt(index);
        return cell.document.getText() === code && cell.metadata.openWrangler?.source === variableName;
      });
      assert.equal(inserted.length, 1, "Released-Jupyter insertion must add one uniquely marked cell.");
      insertedIndex = inserted[0];
      assert.notEqual(insertedIndex, undefined);
      assert.deepEqual(
        Array.from({ length: notebook.cellCount }, (_, index) => index)
          .filter((index) => index !== insertedIndex)
          .map((index) => notebook.cellAt(index).document.getText()),
        before,
        "Released-Jupyter insertion must not rewrite any originating cell."
      );
    } finally {
      const decoyTab = notebookTab(decoy.uri);
      if (decoyTab) await vscode.window.tabGroups.close(decoyTab, true);
    }
    const screenshotOutput = process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS;
    if (phase === "jupyter-allow" && screenshotOutput) {
      assert.notEqual(insertedIndex, undefined);
      await captureReleasedJupyterCodeInsertion(
        await connectToEditorWorkbench(),
        notebook,
        insertedIndex,
        variableName,
        code,
        screenshotOutput
      );
    }
  }

  async function captureReleasedJupyterCodeInsertion(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    insertedIndex: number,
    variableName: string,
    code: string,
    outputDirectory: string,
    options: {
      languageId: "python" | "r";
      progress: string;
      scene: Parameters<typeof packagedScreenshotFileName>[1];
    } = {
      languageId: "python",
      progress: "jupyter-allow:screenshot:code-insertion",
      scene: "notebook-code-insertion"
    }
  ): Promise<void> {
    recordAcceptanceProgress(options.progress);
    assert.equal(path.isAbsolute(outputDirectory), true);
    assert.equal(notebook.cellAt(insertedIndex).document.getText(), code);
    assert.equal(notebook.cellAt(insertedIndex).document.languageId, options.languageId);
    assert.equal(notebook.cellAt(insertedIndex).metadata.openWrangler?.source, variableName);
    assert.equal(notebook.cellAt(insertedIndex).metadata.openWrangler?.languageId, options.languageId);
    assert.equal(
      insertedIndex,
      notebook.cellCount - 1,
      "Generated-code insertion media requires the uniquely inserted cell to remain last in the notebook."
    );
    const editor = await showExactReleasedNotebook(notebook);
    const restoreWorkbench = await prepareReleasedJupyterScreenshotWorkbench(workbench, notebook, editor);
    try {
      await workbench.setViewportSize(PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT);
      assert.deepEqual(
        await workbench.evaluate(() => {
          const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
          return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
        }),
        PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT,
        "Generated-code insertion media requires the standard 1440 by 900 notebook viewport."
      );
      const range = new vscode.NotebookRange(insertedIndex, insertedIndex + 1);
      editor.selection = range;
      editor.selections = [range];
      editor.revealRange(range, vscode.NotebookEditorRevealType.AtTop);
      await waitFor(
        () => editor.visibleRanges.some((visible) => visible.start <= insertedIndex && visible.end > insertedIndex),
        WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
        "the generated Open Wrangler notebook cell to become fully visible"
      );
      const commands = new Set(await vscode.commands.getCommands(true));
      assert.equal(
        commands.has("notebook.cell.edit"),
        true,
        "Generated-code insertion media requires VS Code's built-in notebook cell edit command."
      );
      await vscode.commands.executeCommand("notebook.cell.edit");
      assertExactVisibleReleasedNotebookEditor(notebook, editor, "after entering the generated notebook cell editor");
      const insertedDocument = notebook.cellAt(insertedIndex).document;
      await waitFor(
        () => vscode.window.activeTextEditor?.document === insertedDocument,
        WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
        "the exact inserted notebook cell's text editor to become active"
      );
      const textEditor = vscode.window.activeTextEditor;
      assert.equal(textEditor?.document, insertedDocument);
      assert.ok(textEditor);
      const operationText = options.languageId === "python" ? "    df = pd.concat(" : "    df <- rename_column(";
      const operationOffset = code.lastIndexOf(operationText);
      assert.notEqual(
        operationOffset,
        -1,
        "Inserted-code media must reveal the fixture's actual native cleaning step."
      );
      const resultText = options.languageId === "python" ? "    return df" : "    df";
      const resultOffset = code.indexOf(`\n${resultText}\n`, operationOffset) + 1;
      assert.ok(resultOffset > operationOffset, "Inserted-code media must reveal the cleaning step's result.");
      const operationPosition = insertedDocument.positionAt(operationOffset);
      const resultPosition = insertedDocument.positionAt(resultOffset + resultText.length);
      const cleaningRange = new vscode.Range(operationPosition, resultPosition);
      const revealStart = new vscode.Position(
        Math.max(0, operationPosition.line - (options.languageId === "python" ? 3 : 0)),
        0
      );
      textEditor.revealRange(new vscode.Range(revealStart, resultPosition), vscode.TextEditorRevealType.AtTop);
      await waitFor(
        () => textEditor.visibleRanges.some((visible) => visible.contains(cleaningRange)),
        WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
        "the inserted native cleaning step and result to become visible"
      );
      await workbench.waitForTimeout(600);
      const notebookSurface = workbench.locator(".notebook-editor:visible").first();
      await notebookSurface.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
      assert.equal(notebook.cellAt(insertedIndex).document.getText(), code);
      assert.equal(notebook.cellAt(insertedIndex).metadata.openWrangler?.source, variableName);
      assert.equal(
        editor.visibleRanges.some((visible) => visible.start <= insertedIndex && visible.end > insertedIndex),
        true,
        "The public notebook editor must still report the inserted cell as visible immediately before capture."
      );
      await clearReleasedJupyterScreenshotTransientUi(workbench);
      assert.equal(textEditor.document, insertedDocument);
      assertExactVisibleReleasedNotebookEditor(notebook, editor, "immediately before inserted-code capture");
      assert.equal(
        textEditor.visibleRanges.some((visible) => visible.contains(cleaningRange)),
        true,
        "The exact inserted notebook cell must show its native cleaning step and result immediately before capture."
      );
      mkdirSync(outputDirectory, { recursive: true });
      await captureNotebookWorkbenchScreenshot(
        workbench,
        path.resolve(
          outputDirectory,
          packagedScreenshotFileName(process.env.OPEN_WRANGLER_TEST_EDITOR ?? "editor", options.scene, "dark")
        )
      );
    } finally {
      await restoreWorkbench();
    }
  }

  async function releasedNotebookInsertionDiagnostics(
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    code: string,
    variableName: string
  ): Promise<unknown> {
    const matchingCells = Array.from({ length: notebook.cellCount }, (_, index) => notebook.cellAt(index)).filter(
      (cell) => cell.document.getText() === code && cell.metadata.openWrangler?.source === variableName
    );
    let workbench: ImportPromptDiagnostics | string = "unavailable";
    try {
      workbench = await boundedImportPromptDiagnostics(await connectToEditorWorkbench());
    } catch {
      // The notebook state remains useful when CDP diagnostics cannot connect.
    }
    return {
      insertionStatus: testing.notebookInsertionStatus(),
      notebookVersion: notebook.version,
      notebookCellCount: notebook.cellCount,
      matchingCells: matchingCells.length,
      activeOrigin: vscode.window.activeNotebookEditor?.notebook === notebook,
      exactOpen: vscode.workspace.notebookDocuments.filter((candidate) => candidate === notebook).length,
      workbench
    };
  }

  async function selectReleasedDuckDBConnection(workbench: Page, notebook: vscode.NotebookDocument): Promise<void> {
    assertExactOpenNotebookDocument(notebook, "before selecting the DuckDB relation's connection");
    const picker = workbench.locator(".quick-input-widget:visible").filter({
      hasText: "Select the DuckDB connection that created this relation"
    });
    await picker.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    const row = await releasedJupyterQuickPickRow(picker, "duckdb_connection");
    assert.ok(row, "The fixture's explicit DuckDB connection must be offered without selecting the default.");
    await row.click();
    await picker.waitFor({ state: "hidden", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS });
    // Where the picker closed, the pointer can open a notebook path hover over the toolbar's overflow button.
    await workbench.mouse.move(Math.floor(PACKAGED_NOTEBOOK_WORKBENCH_VIEWPORT.width * 0.75), 40);
    assertExactOpenNotebookDocument(notebook, "after selecting the DuckDB relation's connection");
  }

  async function invokeReleasedNotebookToolbarVariable(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    variableName: string
  ): Promise<void> {
    assertExactOpenNotebookDocument(notebook, "before invoking the Open Wrangler notebook toolbar");
    assert.equal(
      vscode.window.activeNotebookEditor?.notebook,
      notebook,
      "The exact released-Jupyter notebook must be active before its Open Wrangler toolbar action."
    );
    const picker = await activateReleasedNotebookVariableAction(workbench, notebook);
    assertActiveNotebookTab(
      notebook,
      "The exact released-Jupyter notebook tab must remain active after its toolbar action opens the variable picker."
    );
    const input = picker.locator(".quick-input-box input:visible").first();
    await input.fill(variableName);
    const deadline = Date.now() + 10_000;
    let row: Locator | undefined;
    do {
      row = await releasedJupyterQuickPickRow(picker, variableName);
      if (row) break;
      await workbench.waitForTimeout(50);
    } while (Date.now() < deadline);
    assert.ok(row, `The Open Wrangler notebook-variable picker did not expose ${JSON.stringify(variableName)}.`);
    await row.click();
    if (variableName === "duckdb_relation") await selectReleasedDuckDBConnection(workbench, notebook);
    assertExactOpenNotebookDocument(notebook, "after submitting the Open Wrangler notebook toolbar variable");
  }

  interface ReleasedNotebookPreparedAction {
    readonly activate: () => Promise<void>;
    readonly dispose: () => Promise<void>;
    readonly overflowMenu?: ElementHandle<unknown>;
    readonly abandonBeforeDispatch?: () => Promise<void>;
    readonly description: string;
  }

  async function activateReleasedNotebookVariableAction(
    workbench: Page,
    notebook: vscode.NotebookDocument,
    afterActivation?: () => Promise<void>
  ): Promise<Locator> {
    assertReleasedNotebookActionLabelOwnership(notebook.notebookType);
    const cursorHost = process.env.OPEN_WRANGLER_TEST_EDITOR === "cursor";
    const globalToolbar = vscode.workspace.getConfiguration("notebook").get<boolean>("globalToolbar");
    if (cursorHost) {
      const pinnedTitleActions = vscode.workspace
        .getConfiguration("cursor.general")
        .inspect<string[]>("pinnedTitleActions");
      assert.ok(pinnedTitleActions, "Cursor must register its pinned-title-action setting.");
      assert.ok(
        pinnedTitleActions.defaultValue?.includes(RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND),
        "The packaged Cursor default must pin the canonical notebook-variable action."
      );
      assert.equal(
        pinnedTitleActions.globalValue,
        undefined,
        "Cursor notebook acceptance must not persist a user-level title-action setting."
      );
      assert.equal(
        pinnedTitleActions.workspaceValue,
        undefined,
        "Cursor notebook acceptance must not persist a workspace title-action setting."
      );
    }
    const prepared =
      cursorHost || (notebook.notebookType !== "interactive" && globalToolbar !== true)
        ? await resolveReleasedNotebookEditorTitleAction(workbench)
        : await resolveReleasedNotebookToolbarAction(workbench);
    let dispatchStarted = false;
    try {
      assertExactOpenNotebookDocument(notebook, "immediately before activating its Open Wrangler notebook action");
      assert.equal(
        vscode.window.activeNotebookEditor?.notebook,
        notebook,
        "The exact released-Jupyter notebook must remain active after resolving its Open Wrangler action."
      );
      assertActiveNotebookTab(
        notebook,
        "The exact released-Jupyter notebook tab must remain active before activating its Open Wrangler action."
      );
      dispatchStarted = true;
      return await invokeAcceptanceActionOnceWithAuthoritativeReceipt({
        description: prepared.description,
        activate: async () => {
          await prepared.activate();
          await afterActivation?.();
        },
        receipt: () => waitForReleasedNotebookVariablePicker(workbench),
        authoritativeReceiptAfterActivationFailure: () => waitForReleasedNotebookVariablePicker(workbench),
        naturalDismissal: prepared.overflowMenu
          ? () => prepared.overflowMenu!.waitForElementState("hidden", { timeout: 2_000 })
          : undefined
      });
    } finally {
      if (!dispatchStarted && prepared.abandonBeforeDispatch) {
        await prepared.abandonBeforeDispatch();
      } else {
        await Promise.allSettled([prepared.dispose(), prepared.overflowMenu?.dispose()]);
      }
    }
  }

  function assertReleasedNotebookActionLabelOwnership(notebookType: string): void {
    const menuId = notebookType === "interactive" ? "interactive/toolbar" : "notebook/toolbar";
    const owners: Array<{ extensionId: string; command: string }> = [];
    for (const extension of vscode.extensions.all) {
      const contributions = (
        extension.packageJSON as {
          contributes?: {
            commands?: unknown;
            menus?: Record<string, unknown>;
          };
        }
      ).contributes;
      const commands = contributions?.commands;
      if (!Array.isArray(commands)) continue;
      const toolbarItems = contributions?.menus?.[menuId];
      if (!Array.isArray(toolbarItems)) continue;
      const toolbarCommands = new Set(
        toolbarItems.flatMap((candidate) => {
          if (typeof candidate !== "object" || candidate === null) return [];
          const command = (candidate as { command?: unknown }).command;
          return typeof command === "string" ? [command] : [];
        })
      );
      for (const candidate of commands) {
        if (typeof candidate !== "object" || candidate === null) continue;
        const command = candidate as { command?: unknown; title?: unknown; shortTitle?: unknown };
        if (
          typeof command.command === "string" &&
          toolbarCommands.has(command.command) &&
          ((typeof command.title === "string" &&
            RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN.test(command.title)) ||
            (typeof command.shortTitle === "string" &&
              RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN.test(command.shortTitle)))
        ) {
          owners.push({ extensionId: extension.id.toLowerCase(), command: command.command });
        }
      }
    }
    owners.sort((left, right) =>
      left.extensionId === right.extensionId
        ? left.command.localeCompare(right.command)
        : left.extensionId.localeCompare(right.extensionId)
    );
    assert.deepEqual(
      owners,
      [{ extensionId: "matt17br.openwrangler", command: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND }],
      "The rendered notebook-action label must belong uniquely to the installed Open Wrangler command."
    );
  }

  function assertActiveNotebookTab(notebook: vscode.NotebookDocument, message: string): void {
    const activeEditor = vscode.window.activeNotebookEditor;
    const activeTabGroup = vscode.window.tabGroups.activeTabGroup;
    const activeTab = activeTabGroup.activeTab;
    assert.equal(activeEditor?.notebook, notebook, message);
    if (notebook.notebookType === "interactive") {
      assertExactOpenNotebookDocument(notebook, message);
      const matchingEditors = vscode.window.visibleNotebookEditors.filter(
        (candidate) => candidate.notebook === notebook
      );
      assert.equal(matchingEditors.length, 1, message);
      assert.equal(activeEditor, matchingEditors[0], message);
      assert.equal(activeTabGroup.isActive, true, message);
      assert.equal(activeTab?.isActive, true, message);
      if (activeEditor?.viewColumn !== undefined) {
        assert.equal(activeTabGroup.viewColumn, activeEditor.viewColumn, message);
      }
      return;
    }
    const input = activeTab?.input;
    assert.ok(input instanceof vscode.TabInputNotebook, message);
    assert.equal(input.uri.toString(), notebook.uri.toString(), message);
    assert.equal(input.notebookType, notebook.notebookType, message);
  }

  async function resolveReleasedNotebookEditorTitleAction(workbench: Page): Promise<ReleasedNotebookPreparedAction> {
    const deadline = Date.now() + 20_000;
    do {
      for (const frame of [workbench.mainFrame()]) {
        try {
          const titleActions = frame.locator(".part.editor .editor-group-container.active .editor-actions:visible");
          const commandItems = notebookToolbarCommandItems(titleActions, RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND);
          const commandCount = await commandItems.count();
          assert.ok(commandCount < 2, "The active editor title exposed duplicate Open Wrangler notebook actions.");
          const byLabel = titleActions.getByRole("button", {
            name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN
          });
          const labelCount = await byLabel.count();
          assert.ok(labelCount < 2, "The active editor title exposed duplicate labeled Open Wrangler actions.");

          const action =
            commandCount === 1
              ? releasedCommandOwnedAction(titleActions, commandItems.first(), "button")
              : labelCount === 1
                ? byLabel.first()
                : undefined;
          const actionCount = action ? await action.count() : 0;
          assert.ok(actionCount < 2, "The active editor title exposed duplicate command-owned actions.");
          if (actionCount === 1 && action && (await action.isVisible()) && (await action.isEnabled())) {
            await assertReleasedNotebookActionLabel(action, "active notebook editor title");
            const overflow = await probeReleasedNotebookToolbarOverflow(workbench);
            const surfaceMatches = await withReleasedNotebookOverflow(overflow, () =>
              releasedNotebookLaunchSurfaceMatches(workbench, "editor-title", overflow.inventory.visible)
            );
            if (!surfaceMatches) continue;
            const refreshedTitleActions = frame.locator(
              ".part.editor .editor-group-container.active .editor-actions:visible"
            );
            const refreshedItems = notebookToolbarCommandItems(
              refreshedTitleActions,
              RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND
            );
            const refreshedCommandCount = await refreshedItems.count();
            const refreshedByLabel = refreshedTitleActions.getByRole("button", {
              name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN
            });
            const refreshedLabelCount = await refreshedByLabel.count();
            if (refreshedCommandCount > 1 || refreshedLabelCount > 1) {
              throw new ReleasedNotebookSurfaceTerminalError(
                [],
                "The active editor title exposed duplicate refreshed Open Wrangler actions."
              );
            }
            const refreshedAction =
              refreshedCommandCount === 1
                ? releasedCommandOwnedAction(refreshedTitleActions, refreshedItems.first(), "button")
                : refreshedLabelCount === 1
                  ? refreshedByLabel.first()
                  : undefined;
            if (
              !refreshedAction ||
              (await refreshedAction.count()) !== 1 ||
              !(await refreshedAction.isVisible()) ||
              !(await refreshedAction.isEnabled())
            ) {
              continue;
            }
            await assertReleasedNotebookActionLabel(refreshedAction, "refreshed active notebook editor title");
            return {
              activate: () => activateReplaceableAcceptanceLocator(refreshedAction, WORKBENCH_PLAYWRIGHT_TIMEOUT_MS),
              dispose: async () => undefined,
              description: "the real Open Wrangler action in the active notebook editor title"
            };
          }
        } catch (error) {
          if (isReleasedNotebookSurfaceTerminalError(error)) throw error;
          // The active editor title can rerender after the selected kernel changes.
        }
      }
      await workbench.waitForTimeout(100);
    } while (Date.now() < deadline);

    const diagnostics = await releasedNotebookToolbarDiagnostics(workbench, "none", {
      total: 0,
      visible: 0,
      enabled: 0
    });
    throw new Error(
      "Timed out resolving the real Open Wrangler action in the active notebook editor title. " +
        `Structure: ${JSON.stringify(diagnostics)}`
    );
  }

  async function resolveReleasedNotebookToolbarAction(workbench: Page): Promise<ReleasedNotebookPreparedAction> {
    const deadline = Date.now() + 20_000;
    let lastStructuralFailure: "none" | "transient-toolbar-rerender" = "none";
    let observedOverflowAction = { total: 0, visible: 0, enabled: 0 };
    do {
      for (const frame of [workbench.mainFrame()]) {
        try {
          const toolbar = frame.locator(".notebook-editor:visible .notebook-toolbar-container:visible");
          const directItems = notebookToolbarCommandItems(toolbar, RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND);
          const directCount = await directItems.count();
          assert.ok(directCount < 2, "The notebook toolbar exposed duplicate Open Wrangler variable actions.");
          const directByLabel = toolbar.getByRole("button", {
            name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN
          });
          const directLabelCount = await directByLabel.count();
          assert.ok(directLabelCount < 2, "The notebook toolbar exposed duplicate labeled Open Wrangler actions.");
          let directAction: Locator | undefined;
          if (directCount === 1) {
            const direct = releasedCommandOwnedAction(toolbar, directItems.first(), "button");
            const directOwnedCount = await direct.count();
            assert.ok(directOwnedCount < 2, "The notebook toolbar exposed duplicate command-owned actions.");
            if (directOwnedCount === 1) directAction = direct;
          } else if (directLabelCount === 1) {
            directAction = directByLabel.first();
          }
          if (directAction && (await directAction.isVisible()) && (await directAction.isEnabled())) {
            await assertReleasedNotebookActionLabel(directAction, "released Jupyter notebook toolbar");
            const overflow = await probeReleasedNotebookToolbarOverflow(workbench);
            observedOverflowAction = {
              total: Math.max(observedOverflowAction.total, overflow.inventory.total),
              visible: Math.max(observedOverflowAction.visible, overflow.inventory.visible),
              enabled: Math.max(observedOverflowAction.enabled, overflow.inventory.enabled)
            };
            const surfaceMatches = await withReleasedNotebookOverflow(overflow, () =>
              releasedNotebookLaunchSurfaceMatches(workbench, "notebook-toolbar", overflow.inventory.visible)
            );
            if (!surfaceMatches) continue;
            const refreshedToolbar = frame.locator(".notebook-editor:visible .notebook-toolbar-container:visible");
            const refreshedItems = notebookToolbarCommandItems(
              refreshedToolbar,
              RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND
            );
            const refreshedCommandCount = await refreshedItems.count();
            const refreshedByLabel = refreshedToolbar.getByRole("button", {
              name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN
            });
            const refreshedLabelCount = await refreshedByLabel.count();
            if (refreshedCommandCount > 1 || refreshedLabelCount > 1) {
              throw new ReleasedNotebookSurfaceTerminalError(
                [],
                "The notebook toolbar exposed duplicate refreshed Open Wrangler actions."
              );
            }
            const refreshedAction =
              refreshedCommandCount === 1
                ? releasedCommandOwnedAction(refreshedToolbar, refreshedItems.first(), "button")
                : refreshedLabelCount === 1
                  ? refreshedByLabel.first()
                  : undefined;
            if (
              !refreshedAction ||
              (await refreshedAction.count()) !== 1 ||
              !(await refreshedAction.isVisible()) ||
              !(await refreshedAction.isEnabled())
            ) {
              continue;
            }
            await assertReleasedNotebookActionLabel(refreshedAction, "refreshed released Jupyter notebook toolbar");
            return {
              activate: () => activateReplaceableAcceptanceLocator(refreshedAction, WORKBENCH_PLAYWRIGHT_TIMEOUT_MS),
              dispose: async () => undefined,
              description: "the real Open Wrangler action in the released Jupyter notebook toolbar"
            };
          }

          const overflow = await probeReleasedNotebookToolbarOverflow(workbench);
          observedOverflowAction = {
            total: Math.max(observedOverflowAction.total, overflow.inventory.total),
            visible: Math.max(observedOverflowAction.visible, overflow.inventory.visible),
            enabled: Math.max(observedOverflowAction.enabled, overflow.inventory.enabled)
          };
          if (
            overflow.action &&
            overflow.menu &&
            overflow.actionState.visible === 1 &&
            overflow.actionState.enabled === 1
          ) {
            let surfaceMatches: boolean;
            try {
              surfaceMatches = await releasedNotebookLaunchSurfaceMatches(
                workbench,
                "notebook-toolbar",
                overflow.inventory.visible
              );
            } catch (error) {
              try {
                await releaseReleasedNotebookOverflowAfterInspection(overflow);
              } catch (cleanupError) {
                throw new ReleasedNotebookSurfaceTerminalError(
                  [error, cleanupError],
                  "Notebook launch-surface inspection and exact overflow cleanup both failed."
                );
              }
              throw error;
            }
            if (surfaceMatches) {
              return {
                activate: () =>
                  overflow.action!.click({
                    timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
                  }),
                dispose: () => overflow.action!.dispose(),
                overflowMenu: overflow.menu,
                abandonBeforeDispatch: () => releaseReleasedNotebookOverflowAfterInspection(overflow),
                description: "the real Open Wrangler action in the released Jupyter notebook-toolbar overflow"
              };
            }
          }
          await releaseReleasedNotebookOverflowAfterInspection(overflow);
        } catch (error) {
          if (isReleasedNotebookSurfaceTerminalError(error)) throw error;
          lastStructuralFailure = "transient-toolbar-rerender";
          // The notebook toolbar can rerender after the selected kernel changes.
        }
      }
      await workbench.waitForTimeout(100);
    } while (Date.now() < deadline);
    const diagnostics = await releasedNotebookToolbarDiagnostics(
      workbench,
      lastStructuralFailure,
      observedOverflowAction
    );
    throw new Error(
      "Timed out clicking the real Open Wrangler action in the released Jupyter notebook toolbar. " +
        `Structure: ${JSON.stringify(diagnostics)}`
    );
  }

  function notebookToolbarCommandItems(container: Locator, command: string): Locator {
    return container.locator(`.action-item[data-command-id="${command}"]`);
  }

  function notebookToolbarCommandAction(item: Locator, command: string): Locator {
    return item.locator(`:scope > .action-label[data-command-id="${command}"]`);
  }

  function releasedCommandOwnedAction(
    container: Locator,
    commandItem: Locator,
    role: "button" | "menuitem",
    includeHidden = false
  ): Locator {
    const actions = container.getByRole(role, { includeHidden });
    return commandItem.and(actions).or(commandItem.getByRole(role));
  }

  async function assertReleasedNotebookActionLabel(action: Locator, surface: string): Promise<void> {
    const evidence = await releasedNotebookActionLabelEvidence(action);
    const accessibleName = evidence.ariaLabel || evidence.title || evidence.text;
    assert.match(
      accessibleName,
      RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN,
      `The ${surface} command must expose the exact accessible name ` +
        `${JSON.stringify(RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN.source)}. ` +
        `Observed: ${JSON.stringify(evidence)}`
    );
  }

  async function releasedNotebookActionLabelEvidence(
    action: Locator
  ): Promise<{ ariaLabel: string; title: string; text: string }> {
    const bounded = (value: string | null): string => (value ?? "").trim().slice(0, 160);
    return {
      ariaLabel: bounded(await action.getAttribute("aria-label").catch(() => null)),
      title: bounded(await action.getAttribute("title").catch(() => null)),
      text: bounded(await action.textContent().catch(() => null))
    };
  }

  async function releasedNotebookLaunchSurfaceMatches(
    workbench: Page,
    expected: "notebook-toolbar" | "editor-title",
    notebookToolbarOverflow = 0
  ): Promise<boolean> {
    let notebookToolbar = 0;
    let editorTitle = 0;
    for (const frame of [workbench.mainFrame()]) {
      const toolbar = frame.locator(".notebook-editor:visible .notebook-toolbar-container:visible");
      const title = frame.locator(".part.editor .editor-group-container.active .editor-actions:visible");
      notebookToolbar += await releasedVisibleOwnedActionCount(toolbar, "button");
      editorTitle += await releasedVisibleOwnedActionCount(title, "button");
    }
    notebookToolbar += notebookToolbarOverflow;
    assert.ok(
      notebookToolbar <= 1 && editorTitle <= 1 && notebookToolbar + editorTitle <= 1,
      "Released notebook launch exposed duplicate Open Wrangler actions across native surfaces."
    );
    return expected === "notebook-toolbar"
      ? notebookToolbar === 1 && editorTitle === 0
      : notebookToolbar === 0 && editorTitle === 1;
  }

  interface ReleasedNotebookOverflowProbe {
    readonly inventory: ReleasedLocatorState;
    readonly actionState: ReleasedLocatorState;
    readonly action?: ElementHandle<unknown>;
    readonly menu?: ElementHandle<unknown>;
    close(): Promise<void>;
    dispose(): Promise<void>;
  }

  class ReleasedNotebookSurfaceTerminalError extends AggregateError {}

  function isReleasedNotebookSurfaceTerminalError(error: unknown): boolean {
    return (
      error instanceof ReleasedNotebookSurfaceTerminalError ||
      (error as { code?: unknown } | undefined)?.code === "ERR_ASSERTION"
    );
  }

  async function withReleasedNotebookOverflow<T>(
    overflow: ReleasedNotebookOverflowProbe,
    operation: () => Promise<T>
  ): Promise<T> {
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      try {
        await releaseReleasedNotebookOverflowAfterInspection(overflow);
      } catch (cleanupError) {
        throw new ReleasedNotebookSurfaceTerminalError(
          [error, cleanupError],
          "Notebook launch-surface inspection and exact overflow cleanup both failed."
        );
      }
      throw error;
    }
    try {
      await releaseReleasedNotebookOverflowAfterInspection(overflow);
    } catch (cleanupError) {
      throw new ReleasedNotebookSurfaceTerminalError(
        [cleanupError],
        "The exact notebook overflow menu could not be closed after launch-surface inspection."
      );
    }
    return result;
  }

  async function releaseReleasedNotebookOverflowAfterInspection(
    overflow: ReleasedNotebookOverflowProbe
  ): Promise<void> {
    try {
      await overflow.close();
    } finally {
      await overflow.dispose();
    }
  }

  async function probeReleasedNotebookToolbarOverflow(workbench: Page): Promise<ReleasedNotebookOverflowProbe> {
    for (const frame of [workbench.mainFrame()]) {
      const toolbar = frame.locator(".notebook-editor:visible .notebook-toolbar-container:visible");
      const moreItems = notebookToolbarCommandItems(toolbar, NOTEBOOK_TOOLBAR_MORE_COMMAND);
      const moreCount = await moreItems.count();
      assert.ok(moreCount < 2, "The notebook toolbar exposed duplicate More Actions buttons.");
      const moreByLabel = toolbar.getByRole("button", { name: /^More Actions(?:\.\.\.)?$/u });
      const moreLabelCount = moreCount === 0 ? await moreByLabel.count() : 0;
      assert.ok(moreLabelCount < 2, "The notebook toolbar exposed duplicate labeled More Actions buttons.");
      if (moreCount !== 1 && moreLabelCount !== 1) continue;

      const more =
        moreCount === 1
          ? notebookToolbarCommandAction(moreItems.first(), NOTEBOOK_TOOLBAR_MORE_COMMAND)
          : moreByLabel.first();
      if (!(await more.isVisible())) continue;
      const visibleMenus = frame.locator(".context-view.monaco-menu-container:visible");
      assert.equal(
        await visibleMenus.count(),
        0,
        "Notebook overflow discovery requires no pre-existing visible workbench menu."
      );
      await more.click({ timeout: 2_000 });
      const menuContainer = visibleMenus.first();
      let openedMenu: ElementHandle<unknown> | undefined;
      let pinnedAction: ElementHandle<unknown> | undefined;
      let closed = false;
      let disposed = false;
      const close = async (): Promise<void> => {
        if (closed) return;
        if (openedMenu && !(await openedMenu.isVisible())) {
          closed = true;
          return;
        }
        if (!openedMenu && (await visibleMenus.count()) === 0) {
          closed = true;
          return;
        }
        await frame.locator("body").press("Escape");
        if (openedMenu) {
          await openedMenu.waitForElementState("hidden", { timeout: 2_000 });
        } else {
          await visibleMenus.waitFor({ state: "hidden", timeout: 2_000 });
        }
        closed = true;
      };
      const dispose = async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        await Promise.allSettled([pinnedAction?.dispose(), openedMenu?.dispose()]);
      };
      try {
        // VS Code delays overflow-action mouseup registration for 100 ms so the
        // pointer that opened a menu cannot also invoke an action.
        await workbench.waitForTimeout(150);
        await menuContainer.waitFor({ state: "visible", timeout: 2_000 });
        const menuCount = await visibleMenus.count();
        if (menuCount === 0) throw new Error("The notebook overflow menu disappeared during discovery.");
        assert.equal(menuCount, 1, "The More Actions button must open exactly one workbench menu.");
        openedMenu = (await menuContainer.elementHandle()) ?? undefined;
        assert.ok(openedMenu, "The exact opened notebook overflow menu must remain addressable.");

        const menuItems = notebookToolbarCommandItems(menuContainer, RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND);
        const commandState = await releasedLocatorState(menuItems);
        const menuByLabel = menuContainer.getByRole("menuitem", {
          name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN
        });
        const labelState = await releasedLocatorState(menuByLabel);
        const commandOwned =
          commandState.total === 1
            ? releasedCommandOwnedAction(menuContainer, menuItems.first(), "menuitem")
            : undefined;
        const commandOwnedState = commandOwned
          ? await releasedLocatorState(commandOwned)
          : { total: 0, visible: 0, enabled: 0 };
        assert.ok(commandState.total < 2, "The notebook overflow exposed duplicate Open Wrangler variable actions.");
        assert.ok(labelState.total < 2, "The notebook overflow exposed duplicate labeled Open Wrangler actions.");
        assert.ok(commandOwnedState.total < 2, "The notebook overflow exposed duplicate command-owned actions.");
        const inventory = commandState.total === 0 ? labelState : commandState;
        const actionState = commandState.total === 0 ? labelState : commandOwnedState;
        const ownedAction =
          commandState.total === 0 ? (labelState.total === 1 ? menuByLabel.first() : undefined) : commandOwned;
        if (actionState.total === 1 && actionState.visible === 1 && actionState.enabled === 1) {
          assert.ok(ownedAction, "The manifest-owned notebook overflow action must remain addressable.");
          await assertReleasedNotebookActionLabel(ownedAction, "released Jupyter notebook-toolbar overflow");
          pinnedAction = (await ownedAction?.elementHandle()) ?? undefined;
          assert.ok(pinnedAction, "The manifest-owned notebook overflow action must remain addressable.");
          assert.equal(
            await pinnedAction.evaluate(
              (action, menu) =>
                typeof menu === "object" &&
                menu !== null &&
                "contains" in menu &&
                typeof (menu as { contains?: unknown }).contains === "function" &&
                (menu as { contains(candidate: unknown): boolean }).contains(action),
              openedMenu
            ),
            true,
            "The pinned Open Wrangler action must belong to the exact opened notebook overflow menu."
          );
        }
        return {
          inventory,
          actionState,
          action: pinnedAction,
          menu: openedMenu,
          close,
          dispose
        };
      } catch (error) {
        try {
          await close();
        } catch (cleanupError) {
          await dispose();
          throw new ReleasedNotebookSurfaceTerminalError(
            [error, cleanupError],
            "Notebook overflow inspection and exact-menu cleanup both failed."
          );
        }
        await dispose();
        throw error;
      }
    }
    return {
      inventory: { total: 0, visible: 0, enabled: 0 },
      actionState: { total: 0, visible: 0, enabled: 0 },
      close: async () => undefined,
      dispose: async () => undefined
    };
  }

  async function releasedVisibleOwnedActionCount(container: Locator, role: "button" | "menuitem"): Promise<number> {
    const commandItems = notebookToolbarCommandItems(container, RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND);
    const commandState = await releasedLocatorState(commandItems);
    if (commandState.total > 0) return commandState.visible;
    return (
      await releasedLocatorState(
        container.getByRole(role, {
          name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN
        })
      )
    ).visible;
  }

  interface ReleasedLocatorState {
    total: number;
    visible: number;
    enabled: number;
  }

  async function releasedLocatorState(locator: Locator): Promise<ReleasedLocatorState> {
    const total = await locator.count().catch(() => -1);
    if (total <= 0) return { total, visible: 0, enabled: 0 };
    let visible = 0;
    let enabled = 0;
    for (let index = 0; index < Math.min(total, 8); index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) {
        visible += 1;
        if (await candidate.isEnabled().catch(() => false)) enabled += 1;
      }
    }
    return { total, visible, enabled };
  }

  async function releasedNotebookToolbarDiagnostics(
    workbench: Page,
    lastStructuralFailure: "none" | "transient-toolbar-rerender",
    observedOverflowAction: ReleasedLocatorState
  ): Promise<unknown> {
    const registeredCommands = await vscode.commands.getCommands(true);
    const jupyter = vscode.extensions.getExtension("ms-toolsai.jupyter");
    const jupyterExportCommand =
      vscode.window.activeNotebookEditor?.notebook.notebookType === "interactive"
        ? RELEASED_JUPYTER_INTERACTIVE_EXPORT_COMMAND
        : RELEASED_JUPYTER_EXPORT_COMMAND;
    const frames = await Promise.all(
      [workbench.mainFrame()].slice(0, NOTEBOOK_RENDERER_TARGET_LIMIT).map(async (frame) => {
        const notebookEditors = frame.locator(".notebook-editor");
        const toolbars = frame.locator(".notebook-editor .notebook-toolbar-container");
        const directCommand = notebookToolbarCommandItems(toolbars, RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND);
        const directCommandState = await releasedLocatorState(directCommand);
        const directActionLocator =
          directCommandState.total === 1
            ? releasedCommandOwnedAction(toolbars, directCommand.first(), "button", true)
            : toolbars.getByRole("button", {
                name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN,
                includeHidden: true
              });
        const directAction = await releasedLocatorState(directActionLocator);
        const directActionLabel =
          directAction.total === 1 ? await releasedNotebookActionLabelEvidence(directActionLocator) : undefined;
        const editorTitles = frame.locator(".part.editor .editor-group-container.active .editor-actions");
        const editorTitleCommand = notebookToolbarCommandItems(editorTitles, RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND);
        const editorTitleCommandState = await releasedLocatorState(editorTitleCommand);
        const editorTitleActionLocator =
          editorTitleCommandState.total === 1
            ? releasedCommandOwnedAction(editorTitles, editorTitleCommand.first(), "button", true)
            : editorTitles.getByRole("button", {
                name: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN,
                includeHidden: true
              });
        const editorTitleAction = await releasedLocatorState(editorTitleActionLocator);
        const editorTitleActionLabel =
          editorTitleAction.total === 1
            ? await releasedNotebookActionLabelEvidence(editorTitleActionLocator)
            : undefined;
        const jupyterExport = notebookToolbarCommandItems(toolbars, jupyterExportCommand);
        return {
          notebookEditors: await releasedLocatorState(notebookEditors),
          toolbars: await releasedLocatorState(toolbars),
          toolbarButtons: await releasedLocatorState(toolbars.getByRole("button", { includeHidden: true })),
          directAction,
          directActionLabel,
          editorTitleAction,
          editorTitleActionLabel,
          jupyterExport: await releasedLocatorState(jupyterExport),
          tableIcons: await toolbars
            .locator(".codicon-table")
            .count()
            .catch(() => -1)
        };
      })
    );
    const totals = frames.reduce(
      (result, frame) => ({
        notebookEditors: result.notebookEditors + Math.max(frame.notebookEditors.total, 0),
        visibleNotebookEditors: result.visibleNotebookEditors + frame.notebookEditors.visible,
        toolbars: result.toolbars + Math.max(frame.toolbars.total, 0),
        visibleToolbars: result.visibleToolbars + frame.toolbars.visible,
        directActions: result.directActions + Math.max(frame.directAction.total, 0),
        visibleDirectActions: result.visibleDirectActions + frame.directAction.visible,
        enabledDirectActions: result.enabledDirectActions + frame.directAction.enabled,
        editorTitleActions: result.editorTitleActions + Math.max(frame.editorTitleAction.total, 0),
        visibleEditorTitleActions: result.visibleEditorTitleActions + frame.editorTitleAction.visible,
        enabledEditorTitleActions: result.enabledEditorTitleActions + frame.editorTitleAction.enabled,
        labelMismatches:
          result.labelMismatches +
          [frame.directActionLabel, frame.editorTitleActionLabel].filter(
            (evidence) =>
              evidence !== undefined &&
              !RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_ACTION_NAME_PATTERN.test(
                evidence.ariaLabel || evidence.title || evidence.text
              )
          ).length,
        toolbarButtons: result.toolbarButtons + Math.max(frame.toolbarButtons.total, 0),
        jupyterExports: result.jupyterExports + Math.max(frame.jupyterExport.total, 0),
        tableIcons: result.tableIcons + Math.max(frame.tableIcons, 0)
      }),
      {
        notebookEditors: 0,
        visibleNotebookEditors: 0,
        toolbars: 0,
        visibleToolbars: 0,
        directActions: 0,
        visibleDirectActions: 0,
        enabledDirectActions: 0,
        editorTitleActions: 0,
        visibleEditorTitleActions: 0,
        enabledEditorTitleActions: 0,
        labelMismatches: 0,
        toolbarButtons: 0,
        jupyterExports: 0,
        tableIcons: 0
      }
    );
    const nativeActions = totals.directActions + totals.editorTitleActions;
    const visibleNativeActions = totals.visibleDirectActions + totals.visibleEditorTitleActions;
    const enabledNativeActions = totals.enabledDirectActions + totals.enabledEditorTitleActions;
    const classification =
      totals.visibleNotebookEditors === 0
        ? "notebook-missing"
        : nativeActions + observedOverflowAction.total > 1
          ? "duplicate"
          : nativeActions > 0 && visibleNativeActions === 0
            ? "action-hidden"
            : visibleNativeActions > 0 && enabledNativeActions === 0
              ? "action-disabled"
              : totals.labelMismatches > 0
                ? "label-mismatch"
                : totals.toolbars === 0
                  ? "toolbar-missing"
                  : totals.visibleToolbars === 0
                    ? "toolbar-hidden"
                    : totals.jupyterExports === 0
                      ? "scoped-context-unavailable"
                      : totals.tableIcons > 0
                        ? "icon-only-action-unresolved"
                        : lastStructuralFailure !== "none"
                          ? "race"
                          : registeredCommands.includes("openWrangler.openNotebookVariable")
                            ? "contribution-suppressed"
                            : "ambiguous";
    return {
      classification,
      lastStructuralFailure,
      framesInspected: frames.length,
      globalToolbar: vscode.workspace.getConfiguration("notebook").get<boolean>("globalToolbar"),
      workspaceTrusted: vscode.workspace.isTrusted,
      activeNotebookType: vscode.window.activeNotebookEditor?.notebook.notebookType,
      jupyterInstalled: jupyter !== undefined,
      jupyterActive: jupyter?.isActive ?? false,
      commandRegistered: registeredCommands.includes("openWrangler.openNotebookVariable"),
      observedOverflowAction,
      totals
    };
  }

  async function waitForReleasedNotebookVariablePicker(workbench: Page): Promise<Locator> {
    const deadline = Date.now() + 10_000;
    do {
      const matches: Locator[] = [];
      for (const frame of [workbench.mainFrame()]) {
        const widgets = frame.locator(".quick-input-widget:visible");
        const count = Math.min(await widgets.count().catch(() => 0), 8);
        for (let index = 0; index < count; index += 1) {
          const widget = widgets.nth(index);
          const title = (
            await widget
              .locator(".quick-input-title")
              .first()
              .textContent()
              .catch(() => "")
          )?.trim();
          if (title !== RELEASED_JUPYTER_NOTEBOOK_VARIABLE_PICKER_TITLE) continue;
          const input = widget.locator(".quick-input-box input").first();
          if ((await input.count()) > 0 && (await input.isVisible())) matches.push(widget);
        }
      }
      if (matches.length === 1) return matches[0]!;
      assert.ok(
        matches.length < 2,
        "The notebook-toolbar action exposed multiple visible Open Wrangler variable pickers."
      );
      await workbench.waitForTimeout(50);
    } while (Date.now() < deadline);
    const diagnostics = await boundedImportPromptDiagnostics(workbench);
    throw new Error(
      "Timed out waiting for the Open Wrangler notebook-toolbar variable picker. " +
        `Quick inputs: ${JSON.stringify(diagnostics.quickInputs)}. ` +
        `Notifications: ${JSON.stringify(diagnostics.notifications)}. ` +
        `Dialogs: ${JSON.stringify(diagnostics.dialogs)}. ` +
        `Active tabs: ${JSON.stringify(diagnostics.activeTabs)}.`
    );
  }

  async function exerciseReleasedJupyterRestartReplay(
    testing: TestApi,
    notebook: vscode.NotebookDocument,
    sessionId: string,
    applied: Extract<OpenWranglerResponse, { kind: "planUpdated" }>,
    pandas: { sessionId: string; revision: number; filterModel: FilterModel },
    duckdb: ReleasedDuckDbRecoverySession,
    priorPid: number,
    setupMarker: string,
    phase: ReleasedJupyterPhase,
    target: ReleasedJupyterKernelTarget,
    hostExtensionPath: string
  ): Promise<void> {
    await restartReleasedJupyterKernelAndWait(notebook);

    recordAcceptanceProgress(`${phase}:restart-probe`);
    await showExactReleasedNotebook(notebook);
    await executeReleasedNotebookCell(notebook, 3, RELEASED_JUPYTER_RESTART_RESULT, `${phase}:restart-probe-cell`);
    const replacement = releasedNotebookJsonResult(
      notebook.cellAt(3),
      RELEASED_JUPYTER_RESTART_RESULT,
      "restart probe"
    );
    assert.notEqual(Number(replacement.pid), priorPid, "A released-Jupyter restart must replace the kernel process.");
    assert.equal(replacement.setup, null, "The replacement kernel must not retain the prior setup marker.");
    assert.equal(
      replacement.runtime,
      replacement.bootstrap,
      "Runtime availability in the replacement process must come from its own Open Wrangler bootstrap."
    );
    if (target.remote) {
      assert.equal(replacement.remoteRunId, target.remote.runId);
      assert.equal(replacement.hostname, target.remote.hostname);
      assert.equal(replacement.hostExtensionVisible, false);
    }

    recordAcceptanceProgress(`${phase}:restart-setup`);
    await executeReleasedNotebookCell(notebook, 0, setupMarker, `${phase}:restart-setup-cell`);
    const restoredSetup = releasedNotebookSetupResult(notebook.cellAt(0));
    assert.equal(restoredSetup.setup, setupMarker);
    assert.equal(
      restoredSetup.pid,
      replacement.pid,
      "The recreated DuckDB relation must belong to the exact observed replacement kernel."
    );
    assert.equal(
      restoredSetup.duckdbConversionGuards,
      true,
      "The replacement kernel must arm DuckDB conversion traps before session recovery."
    );
    if (target.remote) {
      assert.equal(restoredSetup.remoteRunId, target.remote.runId);
      assert.equal(restoredSetup.hostname, target.remote.hostname);
      assert.equal(restoredSetup.hostExtensionVisible, false);
    }

    recordAcceptanceProgress(`${phase}:restart-replay`);
    const [polarsReplayed, pandasReplayed, duckdbReplayed] = await Promise.all([
      testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "released-jupyter-polars-restart-replay",
        sessionId,
        revision: applied.revision,
        offset: 0,
        limit: 10,
        filterModel: applied.metadata.filterModel
      }),
      testing.request({
        kind: "getPage",
        ...GRID_COLUMN_WINDOW,
        viewRequestId: "released-jupyter-pandas-restart-replay",
        sessionId: pandas.sessionId,
        revision: pandas.revision,
        offset: 0,
        limit: 10,
        filterModel: pandas.filterModel
      }),
      testing.request({
        kind: "getPage",
        columnOffset: 0,
        columnLimit: 4,
        viewRequestId: "released-jupyter-duckdb-restart-replay",
        sessionId: duckdb.sessionId,
        revision: duckdb.revision,
        offset: 0,
        limit: 10,
        filterModel: duckdb.filterModel
      })
    ]);
    assert.equal(polarsReplayed.kind, "page", "The released-Jupyter Polars plan must replay after kernel replacement.");
    if (polarsReplayed.kind !== "page")
      throw new Error("Released-Jupyter Polars restart replay did not return a page.");
    const doubled = polarsReplayed.metadata.schema.find((column) => column.name === "double_units");
    assert.ok(doubled, "Recovered released-Jupyter metadata must retain the applied formula output.");
    assert.deepEqual(gridColumnDisplays(polarsReplayed.page, doubled.id), [
      "6",
      "20",
      "10",
      "24",
      "14",
      "4",
      "18",
      "8",
      "22",
      "12"
    ]);
    assert.equal(polarsReplayed.metadata.steps.length, 1);
    assert.equal(
      pandasReplayed.kind,
      "page",
      "The concurrent released-Jupyter Pandas session must recover after kernel replacement."
    );
    if (pandasReplayed.kind !== "page")
      throw new Error("Released-Jupyter Pandas restart replay did not return a page.");
    assert.deepEqual(gridColumnDisplays(pandasReplayed.page, pandasReplayed.metadata.schema[0]?.id ?? ""), ["1", "2"]);
    assert.equal(pandasReplayed.metadata.backend, "pandas");
    assert.equal(
      duckdbReplayed.kind,
      "page",
      "The concurrent native DuckDB relation must recover after kernel replacement."
    );
    if (duckdbReplayed.kind !== "page") {
      throw new Error("Released-Jupyter DuckDB restart replay did not return a page.");
    }
    assert.equal(
      duckdbReplayed.metadata.sessionId,
      duckdb.sessionId,
      "DuckDB recovery must preserve the public Open Wrangler session identity."
    );
    assert.equal(duckdbReplayed.metadata.backend, "duckdb");
    assert.equal(duckdbReplayed.metadata.mode, "viewing");
    assertViewingDuckDbRelationCapabilities(
      duckdbReplayed.metadata.capabilities,
      "The recovered DuckDB relation must keep its Viewing capabilities."
    );
    assert.deepEqual(duckdbReplayed.metadata.filterModel, duckdb.filterModel);
    assert.deepEqual(duckdbReplayed.metadata.filteredShape, { rows: 25_000, columns: 4 });
    assert.deepEqual(
      duckdbReplayed.metadata.schema,
      duckdb.schema,
      "DuckDB recovery must preserve the exact ordered public schema."
    );
    assert.equal(duckdbReplayed.page.totalRows, 25_000);
    assert.equal(duckdbReplayed.page.rows[0]?.values[0]?.display, "3499997");
    assert.equal(duckdbReplayed.page.rows[0]?.values[1]?.display, "DACH");

    const duckdbRevenue = columnReference(duckdbReplayed.metadata, "revenue");
    const duckdbSummary = await testing.request({
      kind: "getSummary",
      sessionId: duckdb.sessionId,
      revision: duckdbReplayed.revision,
      viewRequestId: "released-jupyter-duckdb-restart-summary",
      filterModel: duckdb.filterModel,
      columnIds: [duckdbRevenue.id]
    });
    assert.equal(duckdbSummary.kind, "summary");
    if (duckdbSummary.kind !== "summary") {
      throw new Error("Released-Jupyter DuckDB restart summary did not resolve.");
    }
    assert.equal(duckdbSummary.summaries[0]?.totalCount, 25_000);
    assert.equal(duckdbSummary.summaries[0]?.numeric?.min, 100.5);
    assert.equal(duckdbSummary.summaries[0]?.numeric?.max, 5_099.94);
    const recoveredDuckdbDiagnostic = testing
      .diagnostics()
      .sessions.find((session) => session.publicId === duckdb.sessionId);
    assert.ok(recoveredDuckdbDiagnostic, "The recovered native DuckDB session must remain coordinated.");
    assert.notEqual(
      recoveredDuckdbDiagnostic.runtimeId,
      duckdb.runtimeId,
      "Kernel recovery must replace DuckDB's private runtime identity."
    );
    testing.setActiveSession(duckdb.sessionId);
    const activeDuckdb = testing.activeSession();
    assert.ok(activeDuckdb, "The recovered DuckDB session must remain selectable.");
    assert.equal(activeDuckdb.sessionId, duckdb.sessionId);
    assert.deepEqual(activeDuckdb.viewState, {
      ...duckdb.viewState,
      filterModel: duckdb.filterModel
    });
    if (target.remote) {
      await assertReleasedRemoteRuntimeTransfer(notebook, target, hostExtensionPath, phase);
    }
  }

  async function restartReleasedJupyterKernelAndWait(
    notebook: vscode.NotebookDocument,
    checkpoint?: (boundary: ReleasedJupyterKernelRestartBoundary) => void
  ): Promise<void> {
    const extension = vscode.extensions.getExtension<Jupyter>("ms-toolsai.jupyter");
    assert.ok(extension, "The released Jupyter extension must remain installed for restart acceptance.");
    await restartReleasedJupyterKernelAndWaitOwner({
      notebook,
      activateJupyter: () => extension.activate(),
      getKernel: (api, exactNotebook) => api.kernels.getKernel(exactNotebook.uri),
      dispatchRestart: (exactNotebook) => vscode.commands.executeCommand("jupyter.restartkernel", exactNotebook.uri),
      assertExactNotebook: assertExactOpenNotebookDocument,
      checkpoint
    });
  }

  async function bestEffortReleasedJupyterCleanup(
    testing: TestApi,
    notebook: vscode.NotebookDocument | undefined,
    phase: ReleasedJupyterPhase
  ): Promise<void> {
    recordAcceptanceProgress(`${phase}:cleanup-start`);
    for (const session of [...testing.diagnostics().sessions]) {
      try {
        await withBoundedAcceptancePromise(
          testing.disposePanelForSession(session.publicId),
          10_000,
          `released-Jupyter session ${session.publicId} cleanup`
        );
      } catch {
        // Preserve the first released-Jupyter acceptance failure.
      }
    }
    recordAcceptanceProgress(`${phase}:cleanup-sessions`);
    try {
      await withBoundedAcceptancePromise(
        closeReleasedJupyterSessionTabs(),
        10_000,
        "released-Jupyter session-tab cleanup"
      );
    } catch {
      // The isolated editor process remains the bounded final cleanup owner.
    }
    recordAcceptanceProgress(`${phase}:cleanup-session-tabs`);
    if (notebook) {
      if (!notebook.isClosed && notebook.isDirty) {
        const saved = await withBoundedAcceptancePromise(
          notebook.save(),
          10_000,
          "saving the temporary released-Jupyter notebook before cleanup"
        );
        assert.equal(saved, true, "The temporary released-Jupyter notebook must save before its tab closes.");
        recordAcceptanceProgress(`${phase}:cleanup-notebook-saved`);
      }
      const tab = notebookTab(notebook.uri);
      if (tab) {
        try {
          await withBoundedAcceptancePromise(
            vscode.window.tabGroups.close(tab, true),
            10_000,
            "released-Jupyter notebook-tab cleanup"
          );
          await waitFor(() => notebook.isClosed, 10_000, "the released-Jupyter notebook document to close");
        } catch {
          // Preserve the first released-Jupyter acceptance failure.
        }
      }
    }
    recordAcceptanceProgress(`${phase}:cleanup-complete`);
  }

  return {
    activateReleasedNotebookVariableAction,
    assertExactOpenNotebookDocument,
    assertExactVisibleReleasedNotebookEditor,
    assertReleasedJupyterKernelIdentity,
    assertReleasedNotebookCodeInsertion,
    assertReleasedPySparkPanelAndQueries,
    assertReleasedRNotebookCodeInsertion,
    assertReleasedRemoteRuntimeTransfer,
    assertReleasedSessionPage,
    bestEffortReleasedJupyterCleanup,
    boundedReleasedJupyterQuickInputDiagnostics,
    canonicalAcceptancePath,
    captureReleasedJupyterCodeInsertion,
    closeExactReleasedPythonInteractiveWindow,
    completedReleasedPythonSourceCells,
    dispatchReleasedJupyterVariableAction,
    executeReleasedNotebookCell,
    exerciseFirstNotebookResultBeforeFormatterConsent,
    exerciseReleasedJupyterRestartReplay,
    invokeReleasedNotebookToolbarVariable,
    notebookCellOutputText,
    openReleasedRendererVariableSession,
    openReleasedVariableSession,
    registerReleasedRemoteJupyterServer,
    releasedCommandOwnedAction,
    releasedJupyterKernelTarget,
    releasedJupyterQuickInputDiagnostics,
    releasedJupyterQuickPickRow,
    releasedJupyterRouteLabel,
    releasedNotebookActionLabelEvidence,
    releasedNotebookJsonResult,
    releasedNotebookSetupResult,
    releasedPythonEntrypointDiagnostics,
    releasedPythonFailureNotification,
    releasedPythonSourceCells,
    releasedWorkbenchFrames,
    restartReleasedJupyterKernelAndWait,
    selectReleasedDuckDBConnection,
    selectReleasedJupyterKernel,
    showExactReleasedNotebook,
    visibleOpenWranglerPanelAlert,
    visibleReleasedJupyterConsentCount,
    visibleReleasedJupyterQuickInput,
    waitForReleasedJupyterConsent,
    waitForReleasedJupyterTerminalPanelError,
    waitForReleasedVariableSession,
    waitForStableReleasedJupyterSessionCount,
    withBoundedAcceptancePromise
  };
}
