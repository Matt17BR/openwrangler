import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import type { Frame, Locator, Page } from "playwright-core";
import type { PythonExtension } from "@vscode/python-extension";
import { getSetting } from "../../extension/configuration";
import { R_BRIDGE_CAPABILITIES } from "../../extension/r/rKernelBridgeContract";
import type {
  ColumnReference,
  GridPage,
  LiveGridPage,
  FilterModel,
  SessionMetadata,
  SessionSource
} from "../../shared/protocol";
import { isRetiredRendererTarget, withAcceptanceOperationDeadline } from "./playwrightLifecycle";
import { revealCodePreviewOperationLine, waitForCodePreview } from "./codePreview";
import {
  consumeLayoutCommittedRendererValue,
  exactSessionApp,
  sameRendererSynchronizationReceipt
} from "./acknowledgedRenderer";
import { verifyBackendSwitchPhysicalView } from "./backendSwitchPhysicalView";
import { assertExactBytes, ensureDeterministicDelimitedFixturePath } from "./acceptanceSourceFixture";
import { cleanupAcceptanceTemporaryDirectory } from "./acceptanceTemporaryDirectory";
import { sameAcceptanceExecutable } from "./dependencyInstallLifecycleFixture";
import {
  createInstrumentedPythonEnvironment,
  instrumentedRuntimeStarts,
  verifyInstrumentedPythonEnvironmentMarker
} from "./instrumentedPythonEnvironment";
import { requireFreshExactSessionPanelHydration as requireFreshExactSessionPanelHydrationOwner } from "./panelHydration";
import { captureWorkbenchScreenshot } from "./evidenceSceneCapture";
import {
  assertReleasedRDocumentFixtureUnchanged,
  readReleasedRDocumentProcessId,
  releasedRProcessRoots
} from "./releasedRDocumentProcess";
import { assertReleasedNativeREditorTooling as assertReleasedNativeREditorToolingOwner } from "./releasedRTooling";
import { createReleasedRVariableDiscovery } from "./releasedRVariableDiscovery";
import { createReleasedREditingModeTransition } from "./releasedREditingModeTransition";
import { createReleasedRJupyterExtensionJourney } from "./releasedRJupyterExtensionJourney";
import { createPackagedExcelDependencyInstallJourney } from "./packagedExcelDependencyInstallJourney";
import { createPackagedDailyCoreJourney } from "./packagedDailyCoreJourney";
import { createPackagedFirstUseInteractionJourney } from "./packagedFirstUseInteractionJourney";
import { createPackagedReopenAndUndoJourney } from "./packagedReopenAndUndoJourney";
import { createPackagedSessionPanelLifecycle } from "./packagedSessionPanelLifecycle";
import { createPackagedFileLaunchSurfaces } from "./packagedFileLaunchSurfaces";
import { exercisePackagedDefaultEditors } from "./packagedDefaultEditors";
import { createReleasedRRepresentativeEditingJourney } from "./releasedRRepresentativeEditing";
import { createReleasedRPageBoundary } from "./releasedRPageBoundary";
import { createReleasedRGridJourney } from "./releasedRGrid";
import { createReleasedRDocumentGrid } from "./releasedRDocumentGrid";
import { createReleasedRDocumentSession } from "./releasedRDocumentSession";
import { createReleasedRDocumentVariableInvoker } from "./releasedRDocumentVariable";
import { createReleasedRDocumentJourney } from "./releasedRDocumentJourney";
import { createReleasedRLiterateDocumentJourneys } from "./releasedRLiterateDocumentJourney";
import { createReleasedPythonQuartoDocumentJourney } from "./releasedPythonQuartoDocumentJourney";
import { createReleasedRInteractiveTerminalJourney } from "./releasedRInteractiveTerminalJourney";
import { createReleasedRInteractiveTerminalSupport } from "./releasedRInteractiveTerminalSupport";
import { createReleasedRInteractiveTitleActions } from "./releasedRInteractiveTitleAction";
import { createReleasedRRuntimeBinding } from "./releasedRRuntimeBinding";
import { createReleasedRKernelLifecycle } from "./releasedRKernelLifecycleJourney";
import { createReleasedROperationPicker } from "./releasedROperationPicker";
import { createReleasedROperationPreviews } from "./releasedROperationPreviews";
import { createReleasedRColumnActions } from "./releasedRColumnActions";
import { createReleasedRDocumentMedia } from "./releasedRDocumentMedia";
import { createReleasedRNativeFrameSessions } from "./releasedRNativeFrameSessions";
import {
  findReleasedQuartoPreviewLocator,
  openReleasedNativeQuartoPreview as openReleasedNativeQuartoPreviewOwner
} from "./quartoPreview";
import {
  PACKAGED_FIRST_USE_ROW_COUNT,
  PACKAGED_PRODUCT_VIEWPORT,
  PACKAGED_SCREENSHOT_COLUMNS,
  packagedFirstUseFixtureCsv,
  packagedProductFixtureCsv,
  packagedScreenshotRow
} from "./screenshotEvidence";
import { customEditorTabDiagnostic, findExactCustomEditorTab } from "./customEditorTabs";
import {
  dispatchExtensionHostPhase,
  dispatchPlatformSmokeJourney,
  parseExtensionHostPhaseSelection
} from "./phaseDispatch";
import { createFocusedReleasedRAcceptanceHandlers } from "./focusedReleasedRAcceptance";
import { releasedRAcceptanceCoverageProfile } from "./releasedRAcceptanceCoverage";
import type { ExtensionApi, TestApi } from "./extensionHostTestApi";
import {
  arrangePackagedProductSidebar,
  clearReleasedJupyterScreenshotTransientUi,
  closeVisibleWorkbenchPart,
  releasedJupyterScreenshotTheme
} from "./workbenchLayout";
import { RELEASED_JUPYTER_EXTENSION_VERSION, createReleasedJupyterHelpers } from "./releasedJupyterHelpers";
import { createReleasedJupyterExtension } from "./releasedJupyterExtension";
import {
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
  assertOpenWranglerTabBrandIcon,
  boundedImportPromptDiagnostics,
  connectToEditorWorkbench,
  getLastAcceptanceProgressCheckpoint,
  openEditorTabContextMenu,
  openWorkbenchContextMenu,
  recordAcceptanceProgress,
  waitFor,
  waitForAutomaticDelimitedImport,
  waitForImportNaturalKeyboardFocus,
  waitForImportQuickInput,
  waitForLocatorCount,
  waitForLocatorText,
  waitForThirdPartyCustomEditorWorkbench,
  waitForVisibleEditorDialog
} from "./workbenchUiProbes";
import {
  OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT,
  OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
  OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT,
  acceptQuickPickOptionWithKeyboard,
  acceptSearchableExcelSheet,
  activeEditorTabDiagnostic,
  assertOpenWranglerWebviewLifecycle,
  excelDependencyInstallDiagnostics,
  findCurrentOpenWranglerGridTarget,
  openWranglerWebviewTargets,
  rendererTargetDiagnostic,
  waitForExactSessionWebviewButton,
  waitForOpenWranglerGridTarget,
  waitForOpenWranglerWebviewAction,
  waitForOpenWranglerWebviewButton
} from "./webviewTargetProbes";
import {
  NOTEBOOK_RENDERER_TARGET_LIMIT,
  activateNotebookRendererButtonOnce,
  observeNotebookRendererLoad,
  releasedNotebookRendererHostDiagnostics,
  waitForNotebookRendererButton
} from "./notebookRendererProbes";

const RELEASED_R_SUPPORTED_OPERATIONS = R_BRIDGE_CAPABILITIES.supportedOperations!;
const GRID_COLUMN_WINDOW = { columnOffset: 0, columnLimit: 16 } as const;
const RELEASED_JUPYTER_VARIABLE_DISCOVERY_TIMEOUT_MS = 120_000;
const PACKAGED_FILE_ACTION_MEDIA_HEIGHT = 865;
const RELEASED_JUPYTER_R_KERNEL_CELL = 0;
const RELEASED_JUPYTER_R_SETUP_CELL = 1;
const RELEASED_JUPYTER_R_BINDING_CELL = 2;
const RELEASED_JUPYTER_R_MEDIA_CELL = 3;
const RELEASED_JUPYTER_R_SHOWCASE_CELL = 4;
const RELEASED_R_CUSTOM_CODE = [
  'result <- df[df$row_id <= 3L, c("row_id", "score"), drop = FALSE]',
  "result$score_plus_one <- result$score + 1"
].join("\n");
const PINNED_REAL_PYTHON_EXTENSION_VERSION = "2026.4.0";

const exercisePackagedExcelDependencyInstall = createPackagedExcelDependencyInstallJourney({
  OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
  activeEditorTabDiagnostic,
  assertOpenWranglerWebviewLifecycle,
  closeVisibleWorkbenchPart,
  connectToEditorWorkbench,
  excelDependencyInstallDiagnostics,
  findCurrentOpenWranglerGridTarget,
  recordAcceptanceProgress,
  waitFor,
  waitForOpenWranglerWebviewAction,
  waitForVisibleEditorDialog
});
// sample.csv has only four data rows and fits in the native editor grid, so
// row zero is its only physically possible first visible row. The 80-row
// import-reconfiguration scenario separately proves nonzero row restoration.

function acceptanceProcessIsAlive(pid: number): boolean {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function columnReference(metadata: SessionMetadata, name: string): ColumnReference {
  const column = metadata.schema.find((candidate) => candidate.name === name);
  assert.ok(column, `Expected ${name} in the opened session schema.`);
  return { id: column.id, name: column.name };
}

function gridColumnCells(page: LiveGridPage, columnId: string): GridPage["rows"][number]["values"] {
  const position = page.columnIds.indexOf(columnId);
  assert.notEqual(position, -1, `Expected projected page column ${columnId}.`);
  return page.rows.map((row) => {
    const value = row.values[position];
    assert.ok(value, `Expected a cell for projected page column ${columnId}.`);
    return value;
  });
}

function gridColumnDisplays(page: LiveGridPage, columnId: string): string[] {
  return gridColumnCells(page, columnId).map((value) => value.display);
}

const {
  closeReleasedJupyterSessionTabs,
  disposePackagedSessionPanel,
  isOpenWranglerSessionTab,
  releasedJupyterSessionTabs
} = createPackagedSessionPanelLifecycle({ waitFor });

const { openReleasedROperationPicker, reacquireAcknowledgedSessionApp, releasedRSessionApp, synchronizedSessionApp } =
  createReleasedROperationPicker({
    waitFor,
    waitForOpenWranglerGridTarget
  });

const { previewReleasedRDrop, previewReleasedRRename } = createReleasedROperationPreviews({
  openReleasedROperationPicker,
  recordAcceptanceProgress,
  releasedRSessionApp,
  waitFor,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
});

const { applyReleasedRQuickSort, assertReleasedProfileStat } = createReleasedRColumnActions({
  assertOpenWranglerWebviewLifecycle,
  openWranglerWebviewTargets,
  releasedRSessionApp,
  waitFor,
  waitForLocatorText,
  waitForOpenWranglerGridTarget,
  OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT,
  WORKBENCH_OPERATION_TIMEOUT_MS
});

interface LoadedMediaCapture {
  readonly capturePackagedEditorScreenshots: (testing: TestApi, outputDirectory: string) => Promise<void>;
  readonly prepareReleasedJupyterScreenshotWorkbench: (
    workbench: Page,
    notebook: vscode.NotebookDocument,
    notebookEditor: vscode.NotebookEditor,
    options?: { readonly isolateShowcaseCell?: boolean }
  ) => Promise<() => Promise<void>>;
  readonly prepareReleasedRNotebookScreenshotWorkbench: (
    workbench: Page,
    notebook: vscode.NotebookDocument,
    notebookEditor: vscode.NotebookEditor
  ) => Promise<() => Promise<void>>;
  readonly captureReleasedRJupyterOperations: (
    workbench: Page,
    sidebar: Locator,
    outputDirectory: string
  ) => Promise<void>;
  readonly captureReleasedJupyterPandasPreview: (
    workbench: Page,
    rendererButton: Parameters<typeof waitForNotebookRendererButton>[0] extends never
      ? never
      : {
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
        },
    outputDirectory: string
  ) => Promise<void>;
  readonly captureReleasedJupyterVariablePicker: (
    workbench: Page,
    notebook: vscode.NotebookDocument,
    outputDirectory: string
  ) => Promise<void>;
  readonly captureReleasedJupyterPolarsDraft: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    outputDirectory: string
  ) => Promise<void>;
  readonly captureReleasedJupyterDuckDbRelation: (
    workbench: Page,
    testing: TestApi,
    sessionId: string,
    filterModel: FilterModel,
    outputDirectory: string
  ) => Promise<void>;
  readonly prepareReleasedRDocumentScreenshotWorkbench: (
    workbench: Page,
    source: vscode.Uri,
    variableName: string
  ) => Promise<() => Promise<void>>;
  readonly captureReleasedRDocumentPickerScreenshot: (
    workbench: Page,
    picker: Locator,
    variableName: string,
    screenshotOutput: string
  ) => Promise<void>;
  readonly exerciseReleasedRNotebookMedia: (
    testing: TestApi,
    workbench: Page,
    notebook: vscode.NotebookDocument,
    base: NonNullable<ReturnType<TestApi["activeSession"]>>,
    phase: "jupyter-r" | "jupyter-r-remote",
    screenshotOutput: string
  ) => Promise<NonNullable<ReturnType<TestApi["activeSession"]>>>;
}

let cachedMediaCapture: Promise<LoadedMediaCapture> | undefined;

function loadMediaCapture(): Promise<LoadedMediaCapture> {
  if (cachedMediaCapture) return cachedMediaCapture;
  cachedMediaCapture = (async (): Promise<LoadedMediaCapture> => {
    const modulePath = path.resolve(__dirname, "..", "mediaCapture", "index.js");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let media: any;
    try {
      media = createRequire(__filename)(modulePath);
    } catch (error) {
      throw new Error(
        `Public media capture modules are not built (${error instanceof Error ? error.message : String(error)}). Run npm run build:media-capture before setting OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS.`
      );
    }
    const { assertMediaColumnTitlesUnclipped, assertOnlyCompleteMediaColumnsVisible, fitReleasedRMediaColumns } =
      media.createReleasedRMediaWorkbench({
        columnReference,
        requireFreshExactSessionPanelHydration
      });
    const {
      capturePackagedEditorScreenshots: runPackagedEditorScreenshots,
      alignPackagedSceneRowBoundary,
      assertPackagedProductSidebarGeometry
    } = media.createPackagedEditorScreenshots({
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
    });
    const jupyterMedia = media.createReleasedJupyterScreenshots({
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
      waitForOpenWranglerGridTarget,
      waitForReleasedJupyterConsent
    });
    const rDocumentScreenshot = media.createReleasedRDocumentScreenshot({
      assertReleasedNotebookVariablePickerGeometry: jupyterMedia.assertReleasedNotebookVariablePickerGeometry,
      recordAcceptanceProgress,
      releasedQuartoPreviewLocator,
      waitFor,
      withBoundedAcceptancePromise,
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      WORKBENCH_OPERATION_TIMEOUT_MS,
      WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
    });
    const captureReleasedRNotebookGroupByDraft = media.createReleasedREditingMediaCapture({
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      arrangePackagedProductSidebar,
      assertMediaColumnTitlesUnclipped,
      clearReleasedJupyterScreenshotTransientUi,
      closeVisibleWorkbenchPart,
      columnReference,
      openReleasedROperationPicker,
      recordAcceptanceProgress,
      releasedJupyterScreenshotTheme,
      releasedRSessionApp,
      waitFor
    });
    const captureReleasedRJupyterWorkbench = media.createReleasedRWorkbenchMediaCapture({
      alignPackagedSceneRowBoundary,
      applyReleasedRQuickSort,
      arrangePackagedProductSidebar,
      assertMediaColumnTitlesUnclipped,
      assertOnlyCompleteMediaColumnsVisible,
      assertReleasedProfileStat,
      clearReleasedJupyterScreenshotTransientUi,
      closeVisibleWorkbenchPart,
      columnReference,
      fitReleasedRMediaColumns,
      recordAcceptanceProgress,
      releasedJupyterScreenshotTheme,
      releasedRSessionApp,
      waitFor,
      waitForOpenWranglerGridTarget
    });
    const runReleasedRNotebookMedia = media.createReleasedRNotebookMedia({
      RELEASED_JUPYTER_R_MEDIA_CELL,
      assertReleasedRRuntimeBinding,
      assertReleasedSessionPage,
      captureReleasedRJupyterWorkbench,
      captureReleasedRNotebookGroupByDraft,
      disposePackagedSessionPanel,
      executeReleasedNotebookCell,
      invokeReleasedNotebookToolbarVariable,
      releasedNotebookJsonResult,
      showExactReleasedNotebook,
      waitForReleasedVariableSession
    });
    return {
      capturePackagedEditorScreenshots: runPackagedEditorScreenshots,
      prepareReleasedJupyterScreenshotWorkbench: jupyterMedia.prepareReleasedJupyterScreenshotWorkbench,
      prepareReleasedRNotebookScreenshotWorkbench: jupyterMedia.prepareReleasedRNotebookScreenshotWorkbench,
      captureReleasedRJupyterOperations: jupyterMedia.captureReleasedRJupyterOperations,
      captureReleasedJupyterPandasPreview: jupyterMedia.captureReleasedJupyterPandasPreview,
      captureReleasedJupyterVariablePicker: jupyterMedia.captureReleasedJupyterVariablePicker,
      captureReleasedJupyterPolarsDraft: jupyterMedia.captureReleasedJupyterPolarsDraft,
      captureReleasedJupyterDuckDbRelation: jupyterMedia.captureReleasedJupyterDuckDbRelation,
      prepareReleasedRDocumentScreenshotWorkbench: rDocumentScreenshot.prepareReleasedRDocumentScreenshotWorkbench,
      captureReleasedRDocumentPickerScreenshot: rDocumentScreenshot.captureReleasedRDocumentPickerScreenshot,
      exerciseReleasedRNotebookMedia: runReleasedRNotebookMedia
    };
  })();
  return cachedMediaCapture;
}

const capturePackagedEditorScreenshots: LoadedMediaCapture["capturePackagedEditorScreenshots"] = async (...args) =>
  (await loadMediaCapture()).capturePackagedEditorScreenshots(...args);
const prepareReleasedJupyterScreenshotWorkbench: LoadedMediaCapture["prepareReleasedJupyterScreenshotWorkbench"] =
  async (...args) => (await loadMediaCapture()).prepareReleasedJupyterScreenshotWorkbench(...args);
const prepareReleasedRNotebookScreenshotWorkbench: LoadedMediaCapture["prepareReleasedRNotebookScreenshotWorkbench"] =
  async (...args) => (await loadMediaCapture()).prepareReleasedRNotebookScreenshotWorkbench(...args);
const captureReleasedRJupyterOperations: LoadedMediaCapture["captureReleasedRJupyterOperations"] = async (...args) =>
  (await loadMediaCapture()).captureReleasedRJupyterOperations(...args);
const captureReleasedJupyterPandasPreview: LoadedMediaCapture["captureReleasedJupyterPandasPreview"] = async (
  ...args
) => (await loadMediaCapture()).captureReleasedJupyterPandasPreview(...args);
const captureReleasedJupyterVariablePicker: LoadedMediaCapture["captureReleasedJupyterVariablePicker"] = async (
  ...args
) => (await loadMediaCapture()).captureReleasedJupyterVariablePicker(...args);
const captureReleasedJupyterPolarsDraft: LoadedMediaCapture["captureReleasedJupyterPolarsDraft"] = async (...args) =>
  (await loadMediaCapture()).captureReleasedJupyterPolarsDraft(...args);
const captureReleasedJupyterDuckDbRelation: LoadedMediaCapture["captureReleasedJupyterDuckDbRelation"] = async (
  ...args
) => (await loadMediaCapture()).captureReleasedJupyterDuckDbRelation(...args);
const exerciseReleasedRNotebookMedia: LoadedMediaCapture["exerciseReleasedRNotebookMedia"] = async (...args) =>
  (await loadMediaCapture()).exerciseReleasedRNotebookMedia(...args);

const {
  activateReleasedNotebookVariableAction,
  assertExactOpenNotebookDocument,
  assertExactVisibleReleasedNotebookEditor,
  assertReleasedJupyterKernelIdentity,
  assertReleasedNotebookCodeInsertion,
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
  selectReleasedJupyterKernel,
  showExactReleasedNotebook,
  visibleOpenWranglerPanelAlert,
  visibleReleasedJupyterConsentCount,
  visibleReleasedJupyterQuickInput,
  waitForReleasedJupyterConsent,
  waitForReleasedVariableSession,
  waitForStableReleasedJupyterSessionCount,
  withBoundedAcceptancePromise
} = createReleasedJupyterHelpers({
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
});

const { exerciseReleasedJupyterExtension } = createReleasedJupyterExtension({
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
});

const exercisePackagedFirstUseInteractionJourney = createPackagedFirstUseInteractionJourney({
  clearReleasedJupyterScreenshotTransientUi,
  columnReference,
  previewApplyAndUndoGroupedRevenue,
  previewUppercaseMarket,
  reacquireAcknowledgedSessionApp,
  recordAcceptanceProgress,
  synchronizedSessionApp,
  waitFor,
  waitForLocatorText,
  webviewDiscoveryTimeoutMs: OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS
});

const exercisePackagedDailyCore = createPackagedDailyCoreJourney({
  assertOpenWranglerTabBrandIcon,
  connectToEditorWorkbench,
  recordAcceptanceProgress,
  waitFor,
  waitForAutomaticDelimitedImport,
  waitForNotebookRendererButton,
  waitForOpenWranglerGridTarget,
  withBoundedAcceptancePromise,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS
});

export async function run(): Promise<void> {
  recordAcceptanceProgress("preflight:start");
  recordAcceptanceProgress("activation:start");
  const extension = vscode.extensions.getExtension<ExtensionApi>("matt17br.openwrangler");
  assert.ok(extension, "The Open Wrangler extension must be discoverable.");
  const extensionApi = await extension.activate();
  assert.ok(extensionApi, "The isolated acceptance harness must enable the test-only extension API.");
  assert.equal(extension.isActive, true, "The extension must activate successfully.");
  recordAcceptanceProgress("activation:complete");
  recordAcceptanceProgress("preflight:package");
  assert.equal(extension.packageJSON.name, "openwrangler");
  assert.equal(extension.packageJSON.displayName, "Open Wrangler");
  assert.equal(extension.packageJSON.publisher, "Matt17BR");
  assert.equal(extension.packageJSON.icon, "media/icon.png");
  await vscode.workspace.fs.stat(vscode.Uri.joinPath(extension.extensionUri, "media", "icon.png"));
  await vscode.workspace.fs.stat(vscode.Uri.joinPath(extension.extensionUri, "media", "action-icon-dark.svg"));
  await vscode.workspace.fs.stat(vscode.Uri.joinPath(extension.extensionUri, "media", "action-icon-light.svg"));
  await vscode.workspace.fs.stat(vscode.Uri.joinPath(extension.extensionUri, "media", "activity-icon.svg"));
  const phaseSelection = parseExtensionHostPhaseSelection(process.env, process.platform);
  const { phase, testPython } = phaseSelection;
  if (testPython && phase !== "python-environment") {
    await vscode.workspace
      .getConfiguration("openWrangler")
      .update("pythonPath", testPython, vscode.ConfigurationTarget.Global);
  }

  recordAcceptanceProgress("preflight:commands");
  const commands = await vscode.commands.getCommands(true);
  for (const command of [
    "openWrangler.openPath",
    "openWrangler.openFile",
    "openWrangler.saveRecipe",
    "openWrangler.applyRecipe",
    "openWrangler.renameRecipe",
    "openWrangler.deleteRecipe",
    "openWrangler.convertTrustedPickle",
    "openWrangler.changeImportOptions",
    "openWrangler.launchDataViewer",
    "openWrangler.openNotebookVariable",
    "openWrangler.runPythonCellAndOpenVariable",
    "openWrangler.refreshRInteractiveVariables",
    "openWrangler.openRDataframe",
    "openWrangler.runRDocument",
    "openWrangler.chooseNotebookPreviewProvider",
    "openWrangler.checkJupyterIntegration",
    "openWrangler.changeRuntime",
    "openWrangler.clearRuntime",
    "openWrangler.installRuntimeDependencies",
    "openWrangler.revalidateRuntimeDependencies",
    "openWrangler.startOperation",
    "openWrangler.applyStep",
    "openWrangler.discardStep",
    "openWrangler.editLatestStep",
    "openWrangler.selectStep",
    "openWrangler.undoStep",
    "openWrangler.goToRow",
    "openWrangler.find",
    "openWrangler.replace",
    "openWrangler.copyCode",
    "openWrangler.exportCode",
    "openWrangler.exportRunnableScript",
    "openWrangler.insertNotebookCode",
    "openWrangler.insertRDocumentCode",
    "openWrangler.exportData",
    "openWrangler.openSourceFile",
    "openWrangler.openWalkthrough",
    "openWrangler.openSettings",
    "openWrangler.reportIssue"
  ]) {
    assert.ok(commands.includes(command), `Expected registered command: ${command}`);
  }

  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(workspace, "The extension-host fixture workspace must be open.");
  const fixture = vscode.Uri.joinPath(workspace, "fixtures", "sample.csv");
  recordAcceptanceProgress("preflight:complete");
  const platformSmoke = async (): Promise<void> => {
    assert.ok(testPython, "The packaged platform smoke requires the runner-selected Python environment.");
    recordAcceptanceProgress("platform-smoke:start");
    const firstUseFixture = ensurePackagedFirstUseFixture(workspace);
    await dispatchPlatformSmokeJourney(phaseSelection, {
      dailyCore: async () => {
        await exercisePackagedDailyCore(extensionApi, extension, firstUseFixture);
        recordAcceptanceProgress("platform-smoke:default-editors");
        await exercisePackagedDefaultEditors(await extensionApi.getTestingApi(), workspace, testPython, {
          recordAcceptanceProgress,
          waitFor,
          sessionOpenTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS
        });
        recordAcceptanceProgress("platform-smoke:complete");
        console.log("Open Wrangler daily preview smoke passed.");
      },
      publicMedia: async () => {
        const screenshotOutput = process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS;
        assert.ok(screenshotOutput, "Public media capture requires an output directory.");
        const testing = await extensionApi.getTestingApi();
        recordAcceptanceProgress("platform-smoke:public-media:file-launch");
        await exercisePackagedFileLaunchSurfaces(testing, firstUseFixture, screenshotOutput);
        recordAcceptanceProgress("platform-smoke:public-media:gallery");
        await capturePackagedEditorScreenshots(testing, screenshotOutput);
        recordAcceptanceProgress("platform-smoke:public-media:complete");
        console.log("Open Wrangler public media capture completed.");
      },
      standard: async () => {
        const testing = await extensionApi.getTestingApi();
        await exercisePackagedPlatformSmoke(testing, extension, firstUseFixture);
        recordAcceptanceProgress("platform-smoke:default-editors");
        await exercisePackagedDefaultEditors(testing, workspace, testPython, {
          recordAcceptanceProgress,
          waitFor,
          sessionOpenTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS
        });
        recordAcceptanceProgress("platform-smoke:excel-dependency-install");
        await exercisePackagedExcelDependencyInstall(testing, workspace, testPython);
        if (process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS) {
          recordAcceptanceProgress("platform-smoke:screenshots");
          await capturePackagedEditorScreenshots(testing, process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS);
        }
        recordAcceptanceProgress("platform-smoke:complete");
        console.log("Open Wrangler packaged platform smoke passed.");
      }
    });
  };
  if (phase === "platform-smoke") {
    await platformSmoke();
    return;
  }
  const testing = await extensionApi.getTestingApi();
  const focusedReleasedRHandlers = createFocusedReleasedRAcceptanceHandlers({
    testing,
    platform: process.platform,
    screenshotOutput: process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS,
    assertNativeEditorTooling: assertReleasedNativeREditorTooling,
    connectToEditorWorkbench,
    createLiterateDirectory: () => mkdtempSync(path.join(tmpdir(), "openwrangler-r-literate-")),
    cleanupLiterateDirectory: cleanupAcceptanceTemporaryDirectory,
    exerciseInteractiveTerminalJourney: exerciseReleasedRInteractiveTerminalJourney,
    exerciseLiterateDocumentJourneys: exerciseReleasedRLiterateDocumentJourneys,
    log: console.log,
    recordProgress: recordAcceptanceProgress
  });
  const phaseDispatched = await dispatchExtensionHostPhase(phaseSelection, {
    ...focusedReleasedRHandlers,
    releasedJupyter: async (releasedPhase, releasedSelector) => {
      assert.ok(testPython, "Released Jupyter acceptance requires the runner-selected host Python environment.");
      recordAcceptanceProgress(`${releasedPhase}:start`);
      if (releasedPhase === "jupyter-r" || releasedPhase === "jupyter-r-remote") {
        const coverage = releasedRAcceptanceCoverageProfile({
          editor: phaseSelection.editor,
          phase: releasedPhase,
          platform: phaseSelection.platform,
          selector: releasedSelector
        });
        await exerciseReleasedRJupyterExtension(testing, extension, releasedPhase, coverage);
      } else {
        await exerciseReleasedJupyterExtension(testing, extension, releasedPhase, testPython);
      }
      recordAcceptanceProgress(`${releasedPhase}:complete`);
      console.log(
        `Open Wrangler released Jupyter ${
          releasedPhase === "jupyter-deny"
            ? "denial"
            : releasedPhase === "jupyter-remote"
              ? "remote"
              : releasedPhase === "jupyter-r"
                ? "R"
                : releasedPhase === "jupyter-r-remote"
                  ? "remote R"
                  : "allow"
        } acceptance passed.`
      );
    },
    pythonEnvironment: async () => {
      assert.ok(testPython, "Real Python-extension acceptance requires the runner-selected dependency environment.");
      recordAcceptanceProgress("python-environment:start");
      await exerciseRealPythonEnvironmentSelection(testing, workspace, fixture, testPython, extension.extensionPath);
      recordAcceptanceProgress("python-environment:complete");
      console.log("Open Wrangler real Python-environment selection acceptance passed.");
    },
    platformSmoke,
    seed: async () => {
      recordAcceptanceProgress("seed:start");
      recordAcceptanceProgress("seed:complete");
      console.log("Open Wrangler extension-host seed phase completed.");
    }
  });
  if (phaseDispatched) return;

  recordAcceptanceProgress("verify:custom-editor");
  await vscode.commands.executeCommand("vscode.openWith", fixture, "openWrangler.viewer", vscode.ViewColumn.One);
  await waitFor(
    () => {
      const expectedUri = fixture.toString();
      const response = testing.panelOpenResponse();
      const active = testing.activeSession();
      return Boolean(
        response?.kind === "sessionOpened" &&
        response.metadata.source.kind === "file" &&
        response.metadata.source.uri === expectedUri &&
        active?.sessionId === response.metadata.sessionId &&
        active.metadata.source.kind === "file" &&
        active.metadata.source.uri === expectedUri &&
        findExactCustomEditorTab<vscode.Tab>(vscode.window.tabGroups.all, "openWrangler.viewer", expectedUri)
      );
    },
    45_000,
    "the exact Open Wrangler custom editor, file session, and panel response",
    () => {
      const expectedUri = fixture.toString();
      const response = testing.panelOpenResponse();
      const active = testing.activeSession();
      const activeTab = activeEditorTabDiagnostic();
      return JSON.stringify({
        tabs: customEditorTabDiagnostic(vscode.window.tabGroups.all, "openWrangler.viewer", expectedUri),
        activeTab: {
          inputType: activeTab.inputType,
          viewType: activeTab.viewType,
          isOpenWranglerSession: activeTab.isOpenWranglerSession
        },
        panelResponse: {
          kind: response?.kind ?? "missing",
          sourceMatches:
            response?.kind === "sessionOpened" &&
            response.metadata.source.kind === "file" &&
            response.metadata.source.uri === expectedUri,
          sessionMatches: response?.kind === "sessionOpened" && active?.sessionId === response.metadata.sessionId
        },
        activeSession: {
          present: active !== undefined,
          sourceMatches: active?.metadata.source.kind === "file" && active.metadata.source.uri === expectedUri
        },
        coordinator: {
          sessionCount: testing.diagnostics().sessionCount,
          runtimeRunning: testing.runtimeRunning()
        }
      });
    }
  );

  const panelResponse = testing.panelOpenResponse();
  assert.equal(panelResponse?.kind, "sessionOpened");
  if (panelResponse?.kind !== "sessionOpened") return;
  assert.equal(panelResponse.metadata.source.uri, fixture.toString());
  assert.equal(testing.activeSession()?.sessionId, panelResponse.metadata.sessionId);
  const customEditorTab = findExactCustomEditorTab<vscode.Tab>(
    vscode.window.tabGroups.all,
    "openWrangler.viewer",
    fixture.toString()
  );
  assert.ok(customEditorTab, "The exact source must own an Open Wrangler custom-editor tab in one tab group.");
  await vscode.commands.executeCommand("openWrangler.openSourceFile");
  await waitFor(
    () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof vscode.TabInputText && input.uri.toString() === fixture.toString();
    },
    45_000,
    "Open Source File to reveal the active runtime session"
  );
  const sourceInput = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(sourceInput instanceof vscode.TabInputText, "Open Source File must resolve the active runtime session.");
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  const currentCustomEditorTab = findExactCustomEditorTab<vscode.Tab>(
    vscode.window.tabGroups.all,
    "openWrangler.viewer",
    fixture.toString()
  );
  assert.ok(currentCustomEditorTab, "The exact custom-editor tab must still exist immediately before cleanup.");
  await vscode.window.tabGroups.close(currentCustomEditorTab, true);
  await waitFor(
    () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
    10_000,
    "the custom-editor session to close"
  );

  recordAcceptanceProgress("verify:complete");
  console.log("Open Wrangler extension-host acceptance passed.");
}

function ensurePackagedFirstUseFixture(workspace: vscode.Uri): vscode.Uri {
  return ensureDeterministicFirstUseFixture(workspace, "[Live] regional orders 2024-2025.csv");
}

function ensureDeterministicFirstUseFixture(workspace: vscode.Uri, fileName: string): vscode.Uri {
  return ensureDeterministicDelimitedFixture(workspace, fileName, packagedFirstUseFixtureCsv(), "first-use");
}

function ensurePackagedProductSceneFixture(workspace: vscode.Uri): vscode.Uri {
  return ensureDeterministicDelimitedFixture(workspace, "orders.csv", packagedProductFixtureCsv(), "product-scene");
}

function ensureDeterministicDelimitedFixture(
  workspace: vscode.Uri,
  fileName: string,
  expected: string,
  description: string
): vscode.Uri {
  const fixture = vscode.Uri.joinPath(workspace, "fixtures", fileName);
  ensureDeterministicDelimitedFixturePath(fixture.fsPath, expected, description);
  return fixture;
}

function assertViewingDuckDbRelationCapabilities(capabilities: SessionMetadata["capabilities"], context: string): void {
  const { supportedOperations = [], ...flags } = capabilities;
  assert.deepEqual(
    flags,
    {
      editable: false,
      lazy: false,
      cancel: true,
      exportCsv: false,
      exportParquet: false,
      exportJsonl: false,
      exportExcel: false,
      exportFeather: false,
      find: true,
      notebookInsert: true,
      pairAnalysis: true,
      dataHealth: true
    },
    context
  );
  assert.equal(supportedOperations.includes("sortRows"), true, context);
  assert.equal(supportedOperations.includes("customCode"), false, context);
}

const {
  assertReleasedRPrivateLibrary,
  assertReleasedRRuntimeBinding,
  assertReleasedRSetupVersions,
  recordReleasedRAcceptanceSection,
  waitForReleasedRRuntimeBindingCleanup
} = createReleasedRRuntimeBinding({
  RELEASED_JUPYTER_R_BINDING_CELL,
  executeReleasedNotebookCell,
  recordAcceptanceProgress,
  releasedNotebookJsonResult
});

const exerciseReleasedRVariableDiscovery = createReleasedRVariableDiscovery({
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
});

const exerciseReleasedREditingModeTransition = createReleasedREditingModeTransition({
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  assertExactOpenNotebookDocument,
  recordAcceptanceProgress,
  releasedRSessionApp,
  waitFor
});

const { exerciseReleasedRCollapseFrameSessions, exerciseReleasedRNativeFrameSessions } =
  createReleasedRNativeFrameSessions({
    RELEASED_R_SUPPORTED_OPERATIONS,
    assertReleasedRRuntimeBinding,
    assertReleasedSessionPage,
    disposePackagedSessionPanel,
    invokeReleasedNotebookToolbarVariable,
    previewReleasedRDrop,
    previewReleasedRRename,
    recordAcceptanceProgress,
    recordReleasedRAcceptanceSection,
    releasedRSessionApp,
    showExactReleasedNotebook,
    waitFor,
    waitForReleasedVariableSession
  });

const { exerciseReleasedRKernelLifecycle } = createReleasedRKernelLifecycle({
  GRID_COLUMN_WINDOW,
  RELEASED_JUPYTER_R_KERNEL_CELL,
  RELEASED_JUPYTER_R_SETUP_CELL,
  assertReleasedRPrivateLibrary,
  assertReleasedRSetupVersions,
  assertReleasedSessionPage,
  disposePackagedSessionPanel,
  executeReleasedNotebookCell,
  invokeReleasedNotebookToolbarVariable,
  recordAcceptanceProgress,
  releasedNotebookJsonResult,
  restartReleasedJupyterKernelAndWait,
  showExactReleasedNotebook,
  waitForReleasedRRuntimeBindingCleanup,
  waitForReleasedVariableSession
});

const {
  activateReleasedRInteractiveTitleAction,
  assertReleasedWorkbenchHasNoBlockingDialog,
  invokeReleasedRInteractiveTitleAction
} = createReleasedRInteractiveTitleActions({
  WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
  releasedCommandOwnedAction,
  releasedJupyterQuickPickRow,
  releasedNotebookActionLabelEvidence,
  waitFor
});

const exercisePackagedReopenAndUndoJourney = createPackagedReopenAndUndoJourney({
  recordAcceptanceProgress,
  synchronizedSessionApp,
  waitFor,
  waitForAutomaticDelimitedImport,
  waitForOpenWranglerGridTarget,
  sessionOpenAcceptanceTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS
});

const exercisePackagedFileLaunchSurfaces = createPackagedFileLaunchSurfaces({
  activateReleasedRInteractiveTitleAction,
  activeEditorTabDiagnostic,
  assertOpenWranglerTabBrandIcon,
  closeVisibleWorkbenchPart,
  connectToEditorWorkbench,
  exercisePrimarySortJourney,
  isOpenWranglerSessionTab,
  openEditorTabContextMenu,
  openWorkbenchContextMenu,
  recordAcceptanceProgress,
  waitFor,
  waitForAutomaticDelimitedImport,
  waitForLocatorCount,
  waitForOpenWranglerGridTarget,
  waitForThirdPartyCustomEditorWorkbench,
  fileActionMediaHeight: PACKAGED_FILE_ACTION_MEDIA_HEIGHT,
  sessionOpenAcceptanceTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  workbenchOperationTimeoutMs: WORKBENCH_OPERATION_TIMEOUT_MS,
  workbenchPlaywrightTimeoutMs: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
});

const invokeReleasedRDocumentTitleAction = createReleasedRDocumentMedia({
  activateReleasedRInteractiveTitleAction,
  captureReleasedRDocumentPickerScreenshot: async (...args) =>
    (await loadMediaCapture()).captureReleasedRDocumentPickerScreenshot(...args),
  prepareReleasedRDocumentScreenshotWorkbench: async (...args) =>
    (await loadMediaCapture()).prepareReleasedRDocumentScreenshotWorkbench(...args),
  releasedJupyterQuickPickRow,
  waitFor
});

const {
  assertReleasedRInteractiveProfileEditingAndExport,
  assertReleasedRInteractiveRows,
  createReleasedOfficialRTerminal,
  isReleasedOfficialRTerminal,
  releasedRInteractiveMailboxRoots,
  seedReleasedRInteractiveFrames
} = createReleasedRInteractiveTerminalSupport({
  RELEASED_R_SUPPORTED_OPERATIONS,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  assertParquetFile,
  assertReleasedProfileStat,
  assertReleasedSessionPage,
  recordAcceptanceProgress,
  releasedRSessionApp,
  waitFor,
  withBoundedAcceptancePromise: (promise, timeoutMs, description) =>
    withBoundedAcceptancePromise(promise, timeoutMs, description)
});

const exerciseReleasedRInteractiveTerminalJourney = createReleasedRInteractiveTerminalJourney({
  GRID_COLUMN_WINDOW,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  arrangePackagedProductSidebar,
  assertReleasedRInteractiveProfileEditingAndExport,
  assertReleasedRInteractiveRows,
  assertReleasedSessionPage,
  assertReleasedWorkbenchHasNoBlockingDialog,
  createReleasedOfficialRTerminal,
  disposePackagedSessionPanel,
  invokeReleasedRInteractiveTitleAction,
  isReleasedOfficialRTerminal,
  recordAcceptanceProgress,
  releasedRInteractiveMailboxRoots,
  seedReleasedRInteractiveFrames,
  waitFor,
  withBoundedAcceptancePromise: (promise, timeoutMs, description) =>
    withBoundedAcceptancePromise(promise, timeoutMs, description)
});

const invokeReleasedRDocumentVariable = createReleasedRDocumentVariableInvoker({
  boundedImportPromptDiagnostics,
  releasedJupyterQuickPickRow,
  runReleasedRDocument: (source) => vscode.commands.executeCommand<boolean>("openWrangler.runRDocument", source),
  withBoundedAcceptancePromise: (promise, timeoutMs, description) =>
    withBoundedAcceptancePromise(promise, timeoutMs, description)
});

const waitForReleasedRDocumentSession = createReleasedRDocumentSession({
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  boundedImportPromptDiagnostics,
  matchingTextDocumentCount: (uri) =>
    vscode.workspace.textDocuments.filter((candidate) => candidate.uri.toString() === uri).length,
  releasedJupyterSessionTabLabels: () => releasedJupyterSessionTabs().map((tab) => tab.label),
  visibleOpenWranglerPanelAlert,
  waitFor
});

const exerciseReleasedRDocumentGrid = createReleasedRDocumentGrid({
  GRID_COLUMN_WINDOW,
  applyReleasedRQuickSort,
  assertReleasedProfileStat,
  releasedRSessionApp,
  waitFor,
  waitForLocatorText
});

const exerciseReleasedRDocumentJourney = createReleasedRDocumentJourney({
  acceptQuickPickOptionWithKeyboard,
  acceptSearchableExcelSheet,
  waitForImportQuickInput,
  openReleasedROperationPicker,
  executeReleasedNotebookCell,
  releasedNotebookJsonResult,
  RELEASED_R_SUPPORTED_OPERATIONS,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
  acceptanceProcessIsAlive,
  assertParquetFile,
  assertReleasedRDocumentFixtureUnchanged,
  assertReleasedSessionPage,
  canonicalAcceptancePath,
  disposePackagedSessionPanel,
  exerciseReleasedRDocumentGrid,
  invokeReleasedRDocumentVariable,
  previewReleasedRRename,
  readReleasedRDocumentProcessId,
  recordAcceptanceProgress,
  releasedRProcessRoots,
  releasedRSessionApp,
  textDocumentTab,
  waitFor,
  waitForReleasedRDocumentSession,
  waitForOpenWranglerWebviewButton,
  waitForVisibleEditorDialog,
  withBoundedAcceptancePromise: (promise, timeoutMs, description) =>
    withBoundedAcceptancePromise(promise, timeoutMs, description)
});

const exerciseReleasedPythonQuartoDocumentJourney = createReleasedPythonQuartoDocumentJourney({
  RELEASED_JUPYTER_VARIABLE_DISCOVERY_TIMEOUT_MS,
  WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  activateReleasedRInteractiveTitleAction,
  arrangePackagedProductSidebar,
  assertExactOpenNotebookDocument,
  assertReleasedSessionPage,
  boundedReleasedJupyterQuickInputDiagnostics,
  closeExactReleasedPythonInteractiveWindow,
  disposePackagedSessionPanel,
  recordAcceptanceProgress,
  releasedJupyterQuickPickRow,
  releasedJupyterRouteLabel,
  releasedPythonEntrypointDiagnostics,
  releasedPythonFailureNotification,
  showExactReleasedNotebook,
  textDocumentTab,
  visibleReleasedJupyterConsentCount,
  visibleReleasedJupyterQuickInput,
  waitFor,
  waitForReleasedJupyterConsent,
  withBoundedAcceptancePromise: (promise, timeoutMs, description) =>
    withBoundedAcceptancePromise(promise, timeoutMs, description)
});

const exerciseReleasedRLiterateDocumentJourneys = createReleasedRLiterateDocumentJourneys({
  WORKBENCH_OPERATION_TIMEOUT_MS,
  acceptanceProcessIsAlive,
  assertReleasedNativeREditorTooling,
  assertReleasedRDocumentFixtureUnchanged,
  assertReleasedSessionPage,
  disposePackagedSessionPanel,
  exerciseReleasedPythonQuartoDocumentJourney,
  exerciseReleasedRDocumentJourney,
  invokeReleasedRDocumentTitleAction,
  invokeReleasedRDocumentVariable,
  isReleasedOfficialRTerminal,
  openReleasedNativeQuartoPreview,
  previewReleasedRRename,
  readReleasedRDocumentProcessId,
  recordAcceptanceProgress,
  releasedRSessionApp,
  textDocumentTab,
  waitFor,
  waitForReleasedRDocumentSession,
  withBoundedAcceptancePromise: (promise, timeoutMs, description) =>
    withBoundedAcceptancePromise(promise, timeoutMs, description)
});

async function assertReleasedNativeREditorTooling(literateDocuments = true): Promise<boolean> {
  return assertReleasedNativeREditorToolingOwner(
    {
      getExtension: (id) => vscode.extensions.getExtension(id),
      getCommands: () => vscode.commands.getCommands(true),
      getConfiguration: <T>(section: string, key: string) => vscode.workspace.getConfiguration(section).get<T>(key),
      pathIsAbsolute: path.isAbsolute,
      pathExists: existsSync,
      quartoVersion: (executable) =>
        execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 30_000 }).trim(),
      withBoundedPromise: withBoundedAcceptancePromise
    },
    literateDocuments
  );
}

async function openReleasedNativeQuartoPreview(workbench: Page, source: vscode.Uri): Promise<() => Promise<void>> {
  return openReleasedNativeQuartoPreviewOwner(workbench, source, {
    operationTimeoutMs: WORKBENCH_OPERATION_TIMEOUT_MS,
    diagnosticTimeoutMs: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
    frames: releasedWorkbenchFrames,
    recordProgress: recordAcceptanceProgress,
    waitFor: (condition, timeoutMs, description) => waitFor(condition, timeoutMs, description),
    withBoundedPromise: (promise, timeoutMs, description) =>
      withBoundedAcceptancePromise(promise, timeoutMs, description)
  });
}

async function releasedQuartoPreviewLocator(workbench: Page): Promise<Locator | undefined> {
  return findReleasedQuartoPreviewLocator(releasedWorkbenchFrames(workbench));
}

function textDocumentTab(uri: vscode.Uri): vscode.Tab | undefined {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString());
}

const exerciseReleasedRGridJourney = createReleasedRGridJourney({
  GRID_COLUMN_WINDOW,
  applyReleasedRQuickSort,
  assertReleasedProfileStat,
  columnReference,
  openWorkbenchContextMenu,
  releasedRSessionApp,
  waitFor,
  waitForLocatorText
});

const { releasedRVisibleRows, releasedRFirstVisibleRow } = createReleasedRPageBoundary({ GRID_COLUMN_WINDOW });

const exerciseReleasedRRepresentativeEditingJourney = createReleasedRRepresentativeEditingJourney({
  RELEASED_R_CUSTOM_CODE,
  RELEASED_R_SUPPORTED_OPERATIONS,
  assertReleasedRNotebookCodeInsertion,
  assertReleasedRRuntimeBinding,
  captureReleasedJupyterCodeInsertion,
  openReleasedROperationPicker,
  previewReleasedRRename,
  recordAcceptanceProgress,
  releasedRFirstVisibleRow,
  releasedRSessionApp,
  releasedRVisibleRows,
  waitFor
});

const exerciseReleasedRJupyterExtension = createReleasedRJupyterExtensionJourney({
  RELEASED_JUPYTER_EXTENSION_VERSION,
  RELEASED_JUPYTER_R_KERNEL_CELL,
  RELEASED_JUPYTER_R_SETUP_CELL,
  assertReleasedRPrivateLibrary,
  assertReleasedRRuntimeBinding,
  assertReleasedRSetupVersions,
  bestEffortReleasedJupyterCleanup,
  connectToEditorWorkbench,
  disposePackagedSessionPanel,
  executeReleasedNotebookCell,
  exerciseReleasedRCollapseFrameSessions,
  exerciseReleasedRDocumentJourney,
  exerciseReleasedRRepresentativeEditingJourney,
  exerciseReleasedREditingModeTransition,
  exerciseReleasedRGridJourney,
  exerciseReleasedRKernelLifecycle,
  exerciseReleasedRNativeFrameSessions,
  exerciseReleasedRNotebookMedia,
  exerciseReleasedRVariableDiscovery,
  getLastAcceptanceProgressCheckpoint,
  notebookCellOutputText,
  recordAcceptanceProgress,
  recordReleasedRAcceptanceSection,
  registerReleasedRemoteJupyterServer,
  releasedJupyterKernelTarget,
  releasedNotebookJsonResult,
  selectReleasedJupyterKernel
});

async function exercisePackagedPlatformSmoke(
  testing: TestApi,
  extension: vscode.Extension<ExtensionApi>,
  fixture: vscode.Uri
): Promise<void> {
  const editorKey = process.env.OPEN_WRANGLER_TEST_EDITOR;
  assert.equal(
    editorKey === "vscode" || editorKey === "cursor",
    true,
    "The bounded packaged journey requires VS Code or Cursor."
  );
  const editorName = editorKey === "cursor" ? "Cursor" : "VS Code";
  const sourceBytes = await vscode.workspace.fs.readFile(fixture);
  const page = await connectToEditorWorkbench();
  const activeEditorGroup = page.locator(".part.editor .editor-group-container.active");

  recordAcceptanceProgress("platform-smoke:gallery-icon");
  await vscode.commands.executeCommand("workbench.view.extensions");
  const installedExtension = page.locator('.part.sidebar [data-extension-id="matt17br.openwrangler" i]:visible');
  const galleryDeadline = Date.now() + 10_000;
  let galleryState;
  let galleryIconReady = false;
  do {
    galleryState = await withBoundedAcceptancePromise(
      installedExtension.evaluateAll((rows) => {
        const row = rows.length === 1 ? rows[0] : undefined;
        const icons = row?.querySelectorAll("img.icon");
        const icon = (icons?.length === 1 ? icons[0] : undefined) as
          | (NonNullable<typeof row> & {
              complete: boolean;
              naturalWidth: number;
              src: string;
              currentSrc: string;
            })
          | undefined;
        const bounds = icon?.getBoundingClientRect();
        const style = icon && icon.ownerDocument.defaultView?.getComputedStyle(icon);
        return {
          expectedExtensionId: "matt17br.openwrangler",
          matchingRows: Math.min(rows.length, 2),
          matchingIcons: Math.min(icons?.length ?? 0, 2),
          exactRow: row?.getAttribute("data-extension-id")?.toLowerCase() === "matt17br.openwrangler",
          connected: row?.isConnected === true && icon?.isConnected === true && row.contains(icon),
          imageTag: icon?.tagName === "IMG",
          visible:
            !!bounds &&
            bounds.width > 0 &&
            bounds.height > 0 &&
            !!style &&
            style.visibility !== "hidden" &&
            style.visibility !== "collapse" &&
            style.display !== "none",
          complete: icon?.complete === true,
          naturalWidthPositive: (icon?.naturalWidth ?? 0) > 0,
          requestedSourcePresent: !!icon?.src,
          currentSourceMatches: !!icon?.currentSrc && icon.currentSrc === icon.src,
          localSource: !!icon?.src && /^(?:file|vscode-file):/.test(icon.src),
          remoteSource: !!icon?.src && /^https?:/.test(icon.src)
        };
      }),
      Math.max(1, galleryDeadline - Date.now()),
      "the installed Open Wrangler gallery icon state"
    );
    galleryIconReady =
      galleryState.matchingRows === 1 &&
      galleryState.matchingIcons === 1 &&
      galleryState.exactRow &&
      galleryState.connected &&
      galleryState.imageTag &&
      galleryState.visible &&
      galleryState.complete &&
      galleryState.naturalWidthPositive &&
      galleryState.requestedSourcePresent &&
      galleryState.currentSourceMatches;
    if (galleryIconReady || Date.now() >= galleryDeadline) break;
    await page.waitForTimeout(Math.min(50, galleryDeadline - Date.now()));
  } while (Date.now() < galleryDeadline);
  assert.equal(
    galleryIconReady,
    true,
    `The installed Open Wrangler gallery entry must render its icon. ${JSON.stringify(galleryState)}`
  );

  const screenshotOutput = process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS;
  if (screenshotOutput) {
    const commands = new Set(await vscode.commands.getCommands(true));
    const auxiliaryBar = page.locator(".part.auxiliarybar");
    if ((await auxiliaryBar.count()) > 0 && (await auxiliaryBar.isVisible())) {
      const closeAuxiliaryBar = commands.has("workbench.action.closeAuxiliaryBar")
        ? "workbench.action.closeAuxiliaryBar"
        : commands.has("workbench.action.toggleAuxiliaryBar")
          ? "workbench.action.toggleAuxiliaryBar"
          : undefined;
      if (closeAuxiliaryBar) {
        await vscode.commands.executeCommand(closeAuxiliaryBar);
        await auxiliaryBar.waitFor({ state: "hidden", timeout: 10_000 });
      }
    }
    const sidebar = page.locator(".part.sidebar");
    if ((await sidebar.count()) > 0 && (await sidebar.isVisible())) {
      const closeSidebar = commands.has("workbench.action.closeSidebar")
        ? "workbench.action.closeSidebar"
        : commands.has("workbench.action.toggleSidebarVisibility")
          ? "workbench.action.toggleSidebarVisibility"
          : undefined;
      if (closeSidebar) {
        await vscode.commands.executeCommand(closeSidebar);
        await sidebar.waitFor({ state: "hidden", timeout: 10_000 });
      }
    }
    await clearReleasedJupyterScreenshotTransientUi(page);
  }

  recordAcceptanceProgress("platform-smoke:file-action");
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
    `the CSV source editor before the ${editorName} title action`
  );
  await page.bringToFront();
  const titleAction = activeEditorGroup.locator('.editor-actions [aria-label="Open in Open Wrangler"]:visible').first();
  await titleAction.waitFor({ state: "visible", timeout: 10_000 });
  if (screenshotOutput) {
    recordAcceptanceProgress("platform-smoke:file-action:screenshots");
    mkdirSync(screenshotOutput, { recursive: true });
    await page.setViewportSize(PACKAGED_PRODUCT_VIEWPORT);
    assert.deepEqual(
      await page.evaluate(() => {
        const pageWindow = globalThis as unknown as { innerHeight: number; innerWidth: number };
        return { width: pageWindow.innerWidth, height: pageWindow.innerHeight };
      }),
      PACKAGED_PRODUCT_VIEWPORT,
      "File-action public media requires the dedicated 1440 by 900 logical editor viewport."
    );
    await titleAction.hover();
    await page
      .locator(".monaco-hover:visible")
      .filter({ hasText: "Open in Open Wrangler" })
      .waitFor({ state: "visible", timeout: 2_000 })
      .catch(() => {});
    await captureWorkbenchScreenshot(
      page,
      path.resolve(screenshotOutput, `${editorKey}-file-title-action.png`),
      PACKAGED_FILE_ACTION_MEDIA_HEIGHT
    );
    await page.keyboard.press("Escape");

    const sourceTab = activeEditorGroup
      .locator(".tabs-container .tab.active")
      .filter({ hasText: path.basename(fixture.fsPath) })
      .last();
    const { menu } = await openEditorTabContextMenu(page, sourceTab, "Open in Open Wrangler");
    await captureWorkbenchScreenshot(
      page,
      path.resolve(screenshotOutput, `${editorKey}-tab-context-menu.png`),
      PACKAGED_FILE_ACTION_MEDIA_HEIGHT
    );
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden", timeout: 3_000 });
    await titleAction.waitFor({ state: "visible", timeout: 3_000 });
  }
  await vscode.commands.executeCommand("workbench.view.explorer");
  await titleAction.click();
  await waitForAutomaticDelimitedImport(page, testing, fixture, "platform-smoke:import");
  await waitFor(
    () => testing.activeSession()?.metadata.source.uri === fixture.toString(),
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    `the ${editorName} CSV action to open a dataframe session`
  );
  const active = testing.activeSession();
  assert.ok(active, `The ${editorName} journey must publish an active dataframe session.`);
  assert.equal(active.metadata.source.path, fixture.fsPath);
  assert.deepEqual(active.metadata.shape, {
    rows: PACKAGED_FIRST_USE_ROW_COUNT,
    columns: PACKAGED_SCREENSHOT_COLUMNS.length
  });
  assert.equal(active.metadata.backend, "polars");
  assert.deepEqual(active.metadata.source.importOptions, {
    delimiter: ";",
    encoding: "utf-8",
    quoteChar: '"',
    hasHeader: true
  });

  recordAcceptanceProgress("platform-smoke:grid");
  const gridTarget = await waitForOpenWranglerGridTarget(page, testing, active.metadata.sessionId);
  const grid = gridTarget.frame.getByRole("grid", { name: `Data grid for ${active.metadata.source.label}` });
  await grid.waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(await grid.getAttribute("aria-colcount"), String(PACKAGED_SCREENSHOT_COLUMNS.length + 1));
  const firstCell = gridTarget.frame.locator('td[data-grid-row="0"][data-grid-column="0"]').first();
  await firstCell.waitFor({ state: "visible", timeout: 10_000 });
  assert.equal((await firstCell.innerText()).trim(), "2400001");
  recordAcceptanceProgress("platform-smoke:side-bar-reveal");
  const revealedSidebar = page.locator(".part.sidebar:visible");
  for (const label of ["Data sources", "Operations", "Summary", "Filters / Sorts", "Cleaning Steps"]) {
    await revealedSidebar.getByText(label, { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
  }
  assert.equal(
    await page.evaluate(() => {
      const pageDocument = (
        globalThis as unknown as { document: { activeElement: { closest(selector: string): unknown } | null } }
      ).document;
      return Boolean(pageDocument.activeElement?.closest(".part.sidebar"));
    }),
    false,
    `${editorName} must reveal the Open Wrangler side bar without moving keyboard focus into it.`
  );
  await firstCell.focus();
  await firstCell.press("ArrowRight");
  await gridTarget.frame
    .locator('td[data-grid-row="0"][data-grid-column="1"]:focus')
    .waitFor({ state: "visible", timeout: 5_000 });

  await exercisePrimarySortJourney(testing, gridTarget.frame, "platform-smoke:sort-journey");
  await exercisePackagedBackendSwitchJourney(testing, page, active.metadata.sessionId, fixture, sourceBytes);
  await exercisePackagedFirstUseInteractionJourney(testing, page, active.metadata.sessionId, fixture, sourceBytes);

  recordAcceptanceProgress("platform-smoke:theme");
  const themedGridTarget = await waitForOpenWranglerGridTarget(page, testing, active.metadata.sessionId);
  const themeAttestation = await themedGridTarget.frame.locator("main.app").evaluate((element) => {
    const window = element.ownerDocument.defaultView;
    if (!window) throw new Error("The packaged editor webview did not expose a live window.");
    const computed = window.getComputedStyle(element);
    const root = window.getComputedStyle(element.ownerDocument.documentElement);
    const probe = element.ownerDocument.createElement("span");
    probe.style.color = "var(--vscode-foreground)";
    probe.style.backgroundColor = "var(--vscode-editor-background)";
    element.appendChild(probe);
    const expected = window.getComputedStyle(probe);
    const result = {
      color: computed.color,
      background: root.backgroundColor,
      expectedColor: expected.color,
      expectedBackground: expected.backgroundColor,
      foregroundToken: root.getPropertyValue("--vscode-foreground").trim(),
      backgroundToken: root.getPropertyValue("--vscode-editor-background").trim(),
      fontToken: root.getPropertyValue("--vscode-font-family").trim(),
      fontFamily: computed.fontFamily
    };
    probe.remove();
    return result;
  });
  assert.ok(themeAttestation.foregroundToken, `${editorName} must provide the VS Code foreground token.`);
  assert.ok(themeAttestation.backgroundToken, `${editorName} must provide the VS Code editor-background token.`);
  assert.ok(themeAttestation.fontToken, `${editorName} must provide the VS Code font token.`);
  assert.equal(themeAttestation.color, themeAttestation.expectedColor);
  assert.equal(themeAttestation.background, themeAttestation.expectedBackground);
  assert.ok(themeAttestation.fontFamily);

  recordAcceptanceProgress("platform-smoke:native-views");
  await vscode.commands.executeCommand("workbench.view.extension.openWrangler");
  const activityAction = page.getByRole("tab", { name: /Open Wrangler/iu }).first();
  await activityAction.waitFor({ state: "visible", timeout: 10_000 });
  const sidebar = page.locator(".part.sidebar:visible");
  for (const label of ["Data sources", "Operations", "Summary", "Filters / Sorts", "Cleaning Steps"]) {
    await sidebar.getByText(label, { exact: true }).first().waitFor({ state: "visible", timeout: 10_000 });
  }
  assert.equal(extension.isActive, true);

  await exercisePackagedReopenAndUndoJourney(testing, page, fixture, sourceBytes, editorName);

  recordAcceptanceProgress("platform-smoke:cleanup");
  assertExactBytes(
    await vscode.workspace.fs.readFile(fixture),
    sourceBytes,
    `${editorName} platform-smoke cleanup must preserve its source bytes.`
  );
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await waitFor(
    () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
    10_000,
    `the ${editorName} journey session and Python runtime to terminate`
  );
  assert.deepEqual(testing.diagnostics().sessions, []);
}

async function exercisePackagedBackendSwitchJourney(
  testing: TestApi,
  workbench: Page,
  sessionId: string,
  fixture: vscode.Uri,
  sourceBytes: Uint8Array
): Promise<void> {
  recordAcceptanceProgress("platform-smoke:backend-switch");
  const initial = testing.activeSession();
  assert.equal(initial?.sessionId, sessionId, "The backend switch must start from the active file session.");
  assert.ok(initial, "The backend switch requires one active file session.");
  assert.equal(initial.metadata.source.kind, "file");
  assert.equal(initial.metadata.backend, "polars");
  const initialRevision = initial.metadata.revision;
  const initialSource = initial.metadata.source;
  const selectedColumn = columnReference(initial.metadata, "market");
  // Drain any debounced viewState postMessage from the prior sort journey before writing the custom backend-switch view.
  assert.equal(
    await testing.synchronizePanel(sessionId),
    true,
    "The backend-switch journey must settle the active panel before updating its view state."
  );
  const settled = testing.activeSession();
  assert.ok(settled, "The backend-switch journey requires the settled active session.");
  await testing.updateViewState(sessionId, {
    ...settled.viewState,
    columnWidths: new Map([...settled.viewState.columnWidths, [selectedColumn.id, 287]]),
    selectedColumnId: selectedColumn.id,
    viewport: { firstVisibleRow: 37, scrollLeft: 113 }
  });
  assert.equal(
    await testing.synchronizePanel(sessionId),
    true,
    "The backend-switch journey must publish its non-default view before changing engines."
  );
  const expectedViewState = testing.activeSession()?.viewState;
  assert.ok(expectedViewState, "The backend-switch journey must retain its confirmed view state.");
  assert.equal(
    expectedViewState.columnWidths.get(selectedColumn.id),
    287,
    "The backend-switch journey must retain its custom column width after panel synchronization."
  );
  assert.deepEqual(
    expectedViewState.viewport,
    { firstVisibleRow: 37, scrollLeft: 113 },
    "The backend-switch journey must retain its custom viewport after panel synchronization."
  );

  const chooseBackend = async (current: "Polars" | "Pandas", next: "Polars" | "Pandas"): Promise<void> => {
    const before = testing.activeSession();
    assert.equal(before?.sessionId, sessionId);
    assert.ok(before, `Switching from ${current} requires the active file session.`);
    const app = await synchronizedSessionApp(
      workbench,
      testing,
      sessionId,
      `The ${current} renderer must acknowledge the current session before its engine badge is clicked.`
    );
    const badge = app.getByRole("button", {
      name: `Change dataframe engine. Current engine: Python · ${current}`,
      exact: true
    });
    await badge.waitFor({ state: "visible", timeout: 10_000 });
    await badge.click();

    const picker = workbench.locator(".quick-input-widget:visible").filter({ hasText: "Dataframe engine" }).last();
    await picker.waitFor({ state: "visible", timeout: 10_000 });
    const labels = picker.locator(".quick-input-list [role='option'] .label-name:visible");
    const matchingLabels = labels.filter({ hasText: new RegExp(`^Python · ${next}$`, "u") });
    assert.equal(await matchingLabels.count(), 1, `The engine picker must expose one exact ${next} option.`);
    await matchingLabels.first().click();
    await picker.waitFor({ state: "hidden", timeout: 10_000 });
    await waitFor(
      () => {
        const active = testing.activeSession();
        return (
          active?.sessionId === sessionId &&
          active.metadata.backend === next.toLowerCase() &&
          active.metadata.revision > before.metadata.revision
        );
      },
      SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
      `the file session to switch from ${current} to ${next}`
    );
    const switched = testing.activeSession();
    assert.equal(switched?.sessionId, sessionId, "Changing engines must retain the public session ID.");
    assert.ok(switched, `The ${next} file session must remain active.`);
    assert.equal(switched.metadata.source.uri, fixture.toString());
    assert.deepEqual(switched.metadata.source, initialSource);
    assert.deepEqual(switched.viewState, expectedViewState);
    assertExactBytes(
      await vscode.workspace.fs.readFile(fixture),
      sourceBytes,
      `Switching the file session to ${next} must not modify its source.`
    );
    await verifyBackendSwitchPhysicalView({
      sessionId,
      backend: next,
      expectedRevision: switched.metadata.revision,
      discoveryTimeoutMs: OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
      activeSession: () => testing.activeSession(),
      currentReceipt: () => testing.panelSynchronizationReceipt(sessionId),
      panelHydrated: () => testing.panelHydrated(sessionId),
      requireHydration: async (_expectation, timeoutMs) => {
        await consumeLayoutCommittedRendererValue(
          testing,
          sessionId,
          switched.metadata.revision,
          (predicate, _layoutTimeoutMs, description) => waitFor(predicate, timeoutMs, description),
          async () => undefined
        );
      },
      assertLifecycle: () => assertOpenWranglerWebviewLifecycle(workbench, workbench.context().browser()),
      findCurrentTarget: (receipt, deadline) =>
        findCurrentOpenWranglerGridTarget(
          workbench,
          workbench.context().browser(),
          testing,
          sessionId,
          receipt,
          deadline
        ),
      bindExactApp: (target, synchronizationId) => exactSessionApp(target.frame, sessionId, synchronizationId),
      targetIsRetired: (target) => isRetiredRendererTarget(workbench, target.page, target.frame),
      withDeadline: withAcceptanceOperationDeadline,
      wait: (durationMs) => workbench.waitForTimeout(durationMs)
    });
  };

  await chooseBackend("Polars", "Pandas");
  await chooseBackend("Pandas", "Polars");
  const restored = testing.activeSession();
  assert.equal(restored?.metadata.backend, "polars");
  assert.ok((restored?.metadata.revision ?? initialRevision) > initialRevision);
}

async function exercisePrimarySortJourney(testing: TestApi, frame: Frame, checkpoint: string): Promise<void> {
  recordAcceptanceProgress(checkpoint);
  const sessionId = testing.activeSession()?.sessionId;
  assert.ok(sessionId, "The quick-sort journey requires an active session.");
  const pinnedRenderer = testing.panelSynchronizationReceipt(sessionId);
  const sortState = (sort: FilterModel["sort"] | undefined) => ({
    count: sort?.length,
    rules: sort?.slice(0, 4).map((rule) => ({
      column: rule.column === "market" || rule.column === "revenue" ? rule.column : "other",
      direction: rule.direction,
      nulls: rule.nulls
    }))
  });
  const sortDiagnostics = async () => {
    const exact = testing.sessionSnapshot(sessionId);
    const renderer = testing.panelSynchronizationReceipt(sessionId);
    return JSON.stringify({
      activeSessionMatches: testing.activeSession()?.sessionId === sessionId,
      sessionPresent: exact !== undefined,
      revision: exact?.metadata.revision,
      metadataSort: sortState(exact?.metadata.filterModel.sort),
      viewingSort: sortState(exact?.viewState.filterModel.sort),
      scheduler: testing.sessionSchedulerState(sessionId),
      panelHydrated: testing.panelHydrated(sessionId),
      rendererReceiptPresent: renderer !== undefined,
      rendererStillPinned: pinnedRenderer !== undefined && sameRendererSynchronizationReceipt(pinnedRenderer, renderer),
      stalePageErrorPresent: await withAcceptanceOperationDeadline(
        (async () => {
          if (!pinnedRenderer) return "unavailable";
          const app = await exactSessionApp(frame, sessionId, pinnedRenderer.syncId);
          if (!app) return "owner-mismatch";
          return (
            (await app
              .getByRole("alert")
              .filter({ hasText: "Ignored a page superseded while its viewing state was being saved." })
              .count()) > 0
          );
        })(),
        1_000,
        "one observation of the original quick-sort app"
      ).catch(() => "unavailable")
    });
  };
  const marketHeader = frame.locator('th[data-column="market"]').first();
  const marketMenu = marketHeader.locator("details.columnMenu").first();
  await marketMenu.getByLabel("Column actions for market").click();
  await marketMenu.getByRole("button", { name: "Sort descending", exact: true }).click();
  assert.equal(
    await marketMenu.evaluate((element) => element.hasAttribute("open")),
    false,
    "A quick-sort choice must close its column menu."
  );
  await waitFor(
    () => {
      const sort = testing.activeSession()?.viewState.filterModel.sort;
      return (
        sort?.length === 1 && sort[0]?.column === "market" && sort[0].direction === "desc" && sort[0].nulls === "last"
      );
    },
    10_000,
    "the market quick sort to become the highest-priority viewing sort",
    sortDiagnostics
  );
  await frame
    .locator('td[data-grid-row="0"][data-grid-column="1"]')
    .filter({ hasText: "UK & Ireland" })
    .waitFor({ state: "visible", timeout: 10_000 });
  await frame
    .locator('td[data-grid-row="0"][data-grid-column="0"]')
    .filter({ hasText: "2400005" })
    .waitFor({ state: "visible", timeout: 10_000 });
  await marketHeader.getByRole("button", { name: /Clear sort for market; currently descending/u }).waitFor({
    state: "visible",
    timeout: 10_000
  });

  const revenueHeader = frame.locator('th[data-column="revenue"]').first();
  const revenueMenu = revenueHeader.locator("details.columnMenu").first();
  await revenueMenu.getByLabel("Column actions for revenue").click();
  await revenueMenu.getByRole("button", { name: "Sort descending", exact: true }).click();
  assert.equal(
    await revenueMenu.evaluate((element) => element.hasAttribute("open")),
    false,
    "A later quick sort must also close its column menu."
  );
  await waitFor(
    () => {
      const sort = testing.activeSession()?.viewState.filterModel.sort;
      return (
        sort?.length === 2 &&
        sort[0]?.column === "revenue" &&
        sort[0].direction === "desc" &&
        sort[0].nulls === "last" &&
        sort[1]?.column === "market" &&
        sort[1].direction === "desc" &&
        sort[1].nulls === "last"
      );
    },
    10_000,
    "the revenue quick sort to become priority 1 while retaining market as its tie-breaker",
    sortDiagnostics
  );
  await frame
    .locator('td[data-grid-row="0"][data-grid-column="0"]')
    .filter({ hasText: "2409089" })
    .waitFor({ state: "visible", timeout: 10_000 });
  await marketHeader
    .getByRole("button", { name: /Clear sort for market; currently descending, priority 2 of 2/u })
    .waitFor({ state: "visible", timeout: 10_000 });
  const clearRevenueSort = revenueHeader.getByRole("button", {
    name: /Clear sort for revenue; currently descending, priority 1 of 2/u
  });
  await clearRevenueSort.waitFor({ state: "visible", timeout: 10_000 });

  await clearRevenueSort.click();
  await waitFor(
    () => {
      const sort = testing.activeSession()?.viewState.filterModel.sort;
      return sort?.length === 1 && sort[0]?.column === "market" && sort[0].direction === "desc";
    },
    10_000,
    "clearing the primary revenue sort to retain the market tie-breaker as priority 1",
    sortDiagnostics
  );
  const revenueSortIndicator = revenueHeader.getByRole("button", { name: /Clear sort for revenue/u });
  await revenueSortIndicator.waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(
    await revenueSortIndicator.count(),
    0,
    "Clearing one sort key must remove only that column's indicator."
  );
  const clearMarketSort = marketHeader.getByRole("button", {
    name: "Clear sort for market; currently descending",
    exact: true
  });
  await clearMarketSort.waitFor({ state: "visible", timeout: 10_000 });
  await frame
    .locator('td[data-grid-row="0"][data-grid-column="0"]')
    .filter({ hasText: "2400005" })
    .waitFor({ state: "visible", timeout: 10_000 });
  await clearMarketSort.click();
  await waitFor(
    () => testing.activeSession()?.viewState.filterModel.sort.length === 0,
    10_000,
    "clearing the final market sort",
    sortDiagnostics
  );
  await frame
    .locator('td[data-grid-row="0"][data-grid-column="0"]')
    .filter({ hasText: "2400001" })
    .waitFor({ state: "visible", timeout: 10_000 });
}

async function previewApplyAndUndoGroupedRevenue(
  app: Locator,
  workbench: Page,
  testing: TestApi,
  sessionId: string,
  revenue: ColumnReference
): Promise<Locator> {
  const active = testing.activeSession();
  assert.ok(active, "The grouped-median preview requires one active dataframe session.");
  const market = columnReference(active.metadata, "market");
  const segment = columnReference(active.metadata, "segment");
  const revenuePosition = active.metadata.schema.findIndex((column) => column.id === revenue.id);
  assert.notEqual(revenuePosition, -1);
  const revenueGapIndex = 84;
  const gapRow = packagedScreenshotRow(revenueGapIndex);
  assert.equal(gapRow[2], "", "The installed-editor fixture must retain its grouped-fill revenue gap.");
  const groupedRevenue = Array.from({ length: PACKAGED_FIRST_USE_ROW_COUNT }, (_, index) =>
    packagedScreenshotRow(index)
  )
    .filter((row) => row[1] === gapRow[1] && row[5] === gapRow[5] && row[2] !== "")
    .map((row) => Number(row[2]))
    .sort((left, right) => left - right);
  assert.ok(groupedRevenue.length > 0, "The grouped-fill fixture must have usable values in the target group.");
  const midpoint = Math.floor(groupedRevenue.length / 2);
  const expectedMedian =
    groupedRevenue.length % 2 === 1
      ? groupedRevenue[midpoint]!
      : (groupedRevenue[midpoint - 1]! + groupedRevenue[midpoint]!) / 2;

  const sourceGap = await testing.request(
    {
      kind: "getPage",
      sessionId,
      revision: active.metadata.revision,
      viewRequestId: "platform-smoke-fill-grouped-source-gap",
      offset: revenueGapIndex,
      limit: 1,
      filterModel: active.viewState.filterModel,
      columnOffset: revenuePosition,
      columnLimit: 1
    },
    { ephemeralPage: true }
  );
  assert.equal(sourceGap.kind, "page");
  if (sourceGap.kind !== "page") throw new Error("The grouped-median source gap did not resolve.");
  assert.deepEqual(sourceGap.page.columnIds, [revenue.id]);
  assert.equal(sourceGap.page.rows[0]?.values[0]?.isNull, true);
  const sourceRowId = sourceGap.page.rows[0]?.id;

  await app.getByRole("button", { name: "Add step", exact: true }).click();
  const dialog = app.getByRole("dialog", { name: "Add cleaning step" });
  await dialog.waitFor({ state: "visible", timeout: 10_000 });
  await dialog.getByPlaceholder("Search operations").fill("fill missing");
  await dialog.getByRole("button", { name: /^Fill missing values/u }).click();
  const fillColumns = dialog.getByRole("group", { name: "Columns", exact: true });
  const selectedFillColumns = fillColumns.getByRole("checkbox", { checked: true });
  for (let index = (await selectedFillColumns.count()) - 1; index >= 0; index -= 1) {
    await selectedFillColumns.nth(index).uncheck();
  }
  await fillColumns.getByRole("checkbox", { name: revenue.name, exact: true }).check();
  await dialog.getByLabel("Method", { exact: true }).selectOption("groupedMedian");
  const groupBy = dialog.getByRole("group", { name: "Group by", exact: true });
  const selectedKeys = groupBy.getByRole("checkbox", { checked: true });
  for (let index = (await selectedKeys.count()) - 1; index >= 0; index -= 1) {
    await selectedKeys.nth(index).uncheck();
  }
  await groupBy.getByRole("checkbox", { name: "market", exact: true }).check();
  await groupBy.getByRole("checkbox", { name: "segment", exact: true }).check();
  await dialog
    .getByText("Computed per group across the cleaning plan, ignoring view filters.", { exact: false })
    .waitFor({ state: "visible", timeout: 10_000 });
  await dialog.getByRole("button", { name: "Preview changes", exact: true }).click();
  await waitFor(
    () => {
      const draft = testing.activeSession()?.metadata.draftStep;
      return (
        draft?.kind === "fillMissingValues" &&
        draft.params.columns?.[0]?.id === revenue.id &&
        isDeepStrictEqual(draft.params.replacement, {
          kind: "groupedStatistic",
          statistic: "median",
          keys: [market, segment]
        })
      );
    },
    30_000,
    "the grouped-median revenue preview"
  );
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });

  const code = testing.activeSession()?.code ?? "";
  assert.match(code, /import polars as pl/u);
  assert.match(code, /fill_grouped_median\(df, ['"]revenue['"], \[['"]market['"], ['"]segment['"]\]\)/u);
  const codePreview = await waitForCodePreview(workbench, "import polars as pl");
  await revealCodePreviewOperationLine(
    codePreview,
    "fill_grouped_median(df, 'revenue', ['market', 'segment'])",
    "return df"
  );
  const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
  const refreshedApp = await exactSessionApp(target.frame, sessionId);
  assert.ok(refreshedApp, "The grouped-median preview must retain the exact Open Wrangler renderer.");
  const preview = testing.activeSession();
  assert.ok(preview?.metadata.draftStep?.kind === "fillMissingValues");
  const previewGap = await testing.request(
    {
      kind: "getPage",
      sessionId,
      revision: preview.metadata.revision,
      viewRequestId: "platform-smoke-fill-grouped-preview-gap",
      offset: revenueGapIndex,
      limit: 1,
      filterModel: preview.viewState.filterModel,
      columnOffset: revenuePosition,
      columnLimit: 1
    },
    { ephemeralPage: true }
  );
  assert.equal(previewGap.kind, "page");
  if (previewGap.kind !== "page") throw new Error("The grouped-median preview gap did not resolve.");
  assert.deepEqual(previewGap.page.columnIds, [revenue.id]);
  assert.equal(previewGap.page.rows[0]?.id, sourceRowId, "Grouped filling must not reorder the source rows.");
  const previewValue = previewGap.page.rows[0]?.values[0];
  assert.ok(previewValue?.kind === "number" && previewValue.isNull === false && previewValue.isNaN === false);
  assert.ok(
    Math.abs(Number(previewValue.raw) - expectedMedian) < 1e-9,
    `Expected grouped median ${expectedMedian}, received ${String(previewValue.raw)}.`
  );

  const review = refreshedApp.getByRole("region", { name: "Draft review" });
  await review.waitFor({ state: "visible", timeout: 10_000 });
  await review
    .locator('[aria-label="Data diff summary"]')
    .getByText(/^[1-9][\d,]* existing cells? changed(?: in this block)?$/u)
    .waitFor({ state: "visible", timeout: 10_000 });
  await review.getByRole("button", { name: "Apply step", exact: true }).click();
  await waitFor(
    () => {
      const current = testing.activeSession();
      const step = current?.metadata.steps[0];
      return (
        current?.metadata.draftStep === undefined &&
        current?.metadata.steps.length === 1 &&
        step?.kind === "fillMissingValues" &&
        isDeepStrictEqual(step.params.replacement, {
          kind: "groupedStatistic",
          statistic: "median",
          keys: [market, segment]
        })
      );
    },
    30_000,
    "applying the grouped-median revenue fill"
  );
  const applied = testing.activeSession();
  assert.ok(applied, "The applied grouped-median step must keep its session active.");
  const appliedGap = await testing.request(
    {
      kind: "getPage",
      sessionId,
      revision: applied.metadata.revision,
      viewRequestId: "platform-smoke-fill-grouped-applied-gap",
      offset: revenueGapIndex,
      limit: 1,
      filterModel: applied.viewState.filterModel,
      columnOffset: revenuePosition,
      columnLimit: 1
    },
    { ephemeralPage: true }
  );
  assert.equal(
    appliedGap.kind,
    "page",
    JSON.stringify({
      errorCode:
        appliedGap.kind === "error"
          ? [
              "stale_request",
              "stale_response",
              "unknown_session",
              "engine_error",
              "invalid_runtime_response",
              "runtime_recovery_failed",
              "persistence_unavailable"
            ].includes(appliedGap.code)
            ? appliedGap.code
            : "unclassified"
          : undefined,
      recoverable: appliedGap.kind === "error" ? appliedGap.recoverable : undefined,
      requestedRevision: applied.metadata.revision,
      currentRevision: testing.activeSession()?.metadata.revision,
      currentSessionMatches: testing.activeSession()?.sessionId === sessionId,
      errorSessionMatches: appliedGap.kind === "error" ? appliedGap.sessionId === sessionId : undefined,
      responseViewMatches:
        "viewRequestId" in appliedGap && appliedGap.viewRequestId === "platform-smoke-fill-grouped-applied-gap"
    })
  );
  if (appliedGap.kind !== "page") throw new Error("The applied grouped-median gap did not resolve.");
  assert.equal(appliedGap.page.rows[0]?.id, sourceRowId);
  assert.ok(Math.abs(Number(appliedGap.page.rows[0]?.values[0]?.raw) - expectedMedian) < 1e-9);

  await refreshedApp.getByRole("button", { name: "Undo", exact: true }).click();
  await waitFor(
    () => {
      const current = testing.activeSession();
      return (
        current?.metadata.steps.length === 0 &&
        current.metadata.draftStep === undefined &&
        current.metadata.schema.find((column) => column.id === revenue.id)?.nullable === true &&
        (current.code ?? "") === ""
      );
    },
    30_000,
    "undoing the grouped-median revenue fill"
  );
  const restored = testing.activeSession();
  assert.ok(restored, "Undoing grouped median must keep its session active.");
  const restoredGap = await testing.request(
    {
      kind: "getPage",
      sessionId,
      revision: restored.metadata.revision,
      viewRequestId: "platform-smoke-fill-grouped-restored-gap",
      offset: revenueGapIndex,
      limit: 1,
      filterModel: restored.viewState.filterModel,
      columnOffset: revenuePosition,
      columnLimit: 1
    },
    { ephemeralPage: true }
  );
  assert.equal(restoredGap.kind, "page");
  if (restoredGap.kind !== "page") throw new Error("The undone grouped-median gap did not resolve.");
  assert.equal(restoredGap.page.rows[0]?.id, sourceRowId);
  assert.equal(restoredGap.page.rows[0]?.values[0]?.isNull, true);
  return refreshedApp;
}

async function previewUppercaseMarket(app: Locator, testing: TestApi, newColumn: string): Promise<void> {
  await app.getByRole("button", { name: "Add step", exact: true }).click();
  const dialog = app.getByRole("dialog", { name: "Add cleaning step" });
  await dialog.waitFor({ state: "visible", timeout: 10_000 });
  await dialog.getByPlaceholder("Search operations").fill("uppercase");
  await dialog.getByRole("button", { name: /^Uppercase/u }).click();
  const textColumns = dialog.getByRole("group", { name: "Text columns", exact: true });
  const marketColumn = textColumns.getByRole("checkbox", { name: "market", exact: true });
  await marketColumn.waitFor({ state: "visible", timeout: 10_000 });
  assert.equal(
    await marketColumn.isChecked(),
    true,
    "The Uppercase form should show the unique source name without positional noise."
  );
  await dialog.getByLabel("Output column (blank replaces in place)", { exact: true }).fill(newColumn);
  const commands = new Set(await vscode.commands.getCommands(true));
  if (commands.has("notifications.clearAll")) await vscode.commands.executeCommand("notifications.clearAll");
  if (commands.has("notifications.hideList")) await vscode.commands.executeCommand("notifications.hideList");
  await dialog.getByRole("button", { name: "Preview changes", exact: true }).click();
  await waitFor(
    () =>
      testing.activeSession()?.metadata.draftStep?.kind === "upperText" &&
      testing.activeSession()?.metadata.schema.some((column) => column.name === newColumn) === true,
    30_000,
    `the uppercase preview for ${newColumn}`
  );
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
}

async function previewRevenueProjection(app: Locator, testing: TestApi, newColumn: string): Promise<void> {
  const active = testing.activeSession();
  assert.ok(active, "The revenue projection preview requires one active dataframe session.");
  const revenue = columnReference(active.metadata, "revenue");
  await app.getByRole("button", { name: "Add step", exact: true }).click();
  const dialog = app.getByRole("dialog", { name: "Add cleaning step" });
  await dialog.waitFor({ state: "visible", timeout: 10_000 });
  await dialog.getByPlaceholder("Search operations").fill("formula");
  await dialog.getByRole("button", { name: /^Formula column/u }).click();
  await dialog.getByLabel("Left column", { exact: true }).selectOption(revenue.id);
  await dialog.getByLabel("Operator", { exact: true }).selectOption("add");
  await dialog.getByLabel("Numeric value", { exact: true }).fill("500");
  await dialog.getByLabel("New column", { exact: true }).fill(newColumn);
  const commands = new Set(await vscode.commands.getCommands(true));
  if (commands.has("notifications.clearAll")) await vscode.commands.executeCommand("notifications.clearAll");
  if (commands.has("notifications.hideList")) await vscode.commands.executeCommand("notifications.hideList");
  await dialog.getByRole("button", { name: "Preview changes", exact: true }).click();
  try {
    await waitFor(
      () =>
        testing.activeSession()?.metadata.draftStep?.kind === "formula" &&
        testing.activeSession()?.metadata.schema.some((column) => column.name === newColumn) === true,
      30_000,
      `the revenue projection preview for ${newColumn}`
    );
  } catch (error) {
    const state = testing.activeSession();
    const alerts = await app.getByRole("alert").allTextContents();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} State: ${JSON.stringify({
        revision: state?.metadata.revision,
        steps: state?.metadata.steps.map((step) => step.kind),
        draft: state?.metadata.draftStep?.kind,
        schema: state?.metadata.schema.map((column) => column.name),
        alerts
      })}`
    );
  }
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
}

function assertParquetFile(filePath: string, label: string): void {
  const bytes = readFileSync(filePath);
  assert.ok(bytes.byteLength >= 8, `${label} must contain a complete Parquet file.`);
  assert.equal(bytes.subarray(0, 4).toString("utf8"), "PAR1", `${label} has an invalid Parquet header.`);
  assert.equal(bytes.subarray(-4).toString("utf8"), "PAR1", `${label} has an invalid Parquet footer.`);
}

async function requireFreshExactSessionPanelHydration(
  testing: TestApi,
  sessionId: string,
  expectation: string,
  timeoutMs = OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS
): Promise<void> {
  return requireFreshExactSessionPanelHydrationOwner(testing, sessionId, expectation, {
    timeoutMs,
    diagnosticState: () => ({
      expectedSessionId: sessionId,
      activeSessionId: testing.activeSession()?.sessionId,
      activeRevision: testing.activeSession()?.metadata.revision,
      panelHydrated: testing.panelHydrated(sessionId),
      panelSynchronizable: testing.panelSynchronizable(sessionId),
      panelSynchronizationReceipt: testing.panelSynchronizationReceipt(sessionId),
      activeTab: activeEditorTabDiagnostic()
    })
  });
}

async function exerciseRealPythonEnvironmentSelection(
  testing: TestApi,
  workspace: vscode.Uri,
  fixture: vscode.Uri,
  python: string,
  openWranglerExtensionPath: string
): Promise<void> {
  const pythonExtension = vscode.extensions.getExtension<PythonExtension>("ms-python.python");
  assert.ok(pythonExtension, "The opt-in acceptance phase must install the released Python extension.");
  assert.equal(
    pythonExtension.packageJSON.version,
    PINNED_REAL_PYTHON_EXTENSION_VERSION,
    "Real environment-selection acceptance must run against the pinned stable Python extension."
  );
  const pythonApi = await pythonExtension.activate();
  await pythonApi.ready;
  assert.equal(
    typeof pythonApi.environments.updateActiveEnvironmentPath,
    "function",
    "The released Python extension must expose its stable environment-selection API."
  );
  assert.equal(
    typeof pythonApi.environments.onDidChangeActiveEnvironmentPath,
    "function",
    "The released Python extension must expose active-environment change notifications."
  );

  const workspaceFolder = vscode.workspace.getWorkspaceFolder(fixture);
  assert.ok(workspaceFolder, "The Python-environment fixture must belong to the isolated workspace.");
  assert.equal(workspaceFolder.uri.toString(), workspace.toString());
  const config = vscode.workspace.getConfiguration("openWrangler", fixture);
  await config.update("pythonPath", undefined, vscode.ConfigurationTarget.Global);
  await config.update("pythonPath", undefined, vscode.ConfigurationTarget.Workspace);
  assert.equal(
    getSetting("pythonPath", "", fixture),
    "",
    "The real Python-extension phase must not bypass environment selection with an Open Wrangler override."
  );

  const directory = mkdtempSync(path.join(tmpdir(), "openwrangler-real-python-environments-"));
  const environmentA = createInstrumentedPythonEnvironment(path.join(directory, "environment-a"), python, "a");
  const environmentB = createInstrumentedPythonEnvironment(path.join(directory, "environment-b"), python, "b");
  const runtimeRoot = path.join(openWranglerExtensionPath, "python");
  assert.equal(
    existsSync(path.join(runtimeRoot, "openwrangler_runtime", "server.py")),
    true,
    "The packaged Open Wrangler runtime must exist before instrumented environment acceptance."
  );
  verifyInstrumentedPythonEnvironmentMarker(environmentA, runtimeRoot);
  verifyInstrumentedPythonEnvironmentMarker(environmentB, runtimeRoot);
  const originalSource = readFileSync(fixture.fsPath);
  const expectedFirstRowScore = "21.0";
  let sessionId: string | undefined;
  let revision = 0;

  try {
    recordAcceptanceProgress("python-environment:select-a");
    await pythonApi.environments.updateActiveEnvironmentPath(environmentA.executable, workspaceFolder);
    await waitForSelectedPythonEnvironment(pythonApi, workspaceFolder, environmentA.executable);

    recordAcceptanceProgress("python-environment:open-a");
    const opened = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: csvSource(fixture),
      backend: "polars",
      pageSize: 20,
      mode: "editing"
    });
    assert.equal(opened.kind, "sessionOpened", `Environment A failed to open the fixture: ${JSON.stringify(opened)}`);
    if (opened.kind !== "sessionOpened") return;
    sessionId = opened.metadata.sessionId;
    revision = opened.metadata.revision;

    const preview = await testing.request({
      kind: "previewStep",
      ...GRID_COLUMN_WINDOW,
      sessionId,
      revision,
      step: {
        id: "real-python-environment-score",
        kind: "formula",
        params: {
          leftColumn: columnReference(opened.metadata, "sales"),
          operator: "multiply",
          value: 2,
          newColumn: "score"
        }
      },
      offset: 0,
      limit: 20
    });
    assert.equal(preview.kind, "stepPreview");
    if (preview.kind !== "stepPreview") return;
    revision = preview.revision;
    const applied = await testing.request({
      kind: "applyDraft",
      ...GRID_COLUMN_WINDOW,
      sessionId,
      revision,
      offset: 0,
      limit: 20
    });
    assert.equal(applied.kind, "planUpdated");
    if (applied.kind !== "planUpdated") return;
    revision = applied.revision;
    assert.equal(applied.page.rows[0]?.values[4]?.display, expectedFirstRowScore);
    await waitFor(
      () => instrumentedRuntimeStarts(environmentA) >= 1,
      10_000,
      "environment A to launch the Open Wrangler runtime"
    );
    const generationA = testing.runtimeGeneration();
    assert.ok(generationA > 0);

    recordAcceptanceProgress("python-environment:switch-b");
    await pythonApi.environments.updateActiveEnvironmentPath(environmentB.executable, workspaceFolder);
    await waitForSelectedPythonEnvironment(pythonApi, workspaceFolder, environmentB.executable);
    await waitFor(
      () => !testing.runtimeRunning(),
      30_000,
      "the environment-A runtime to stop after the workspace selection changed"
    );

    recordAcceptanceProgress("python-environment:recover-b");
    const recoveredB = await testing.request({
      kind: "getPage",
      ...GRID_COLUMN_WINDOW,
      viewRequestId: "real-python-environment-b",
      sessionId,
      revision,
      offset: 0,
      limit: 20,
      filterModel: applied.metadata.filterModel
    });
    assert.equal(recoveredB.kind, "page", `Environment B recovery failed: ${JSON.stringify(recoveredB)}`);
    if (recoveredB.kind !== "page") return;
    revision = recoveredB.revision;
    assert.deepEqual(
      recoveredB.metadata.steps.map((step) => step.id),
      ["real-python-environment-score"],
      "The committed plan must replay after the selected Python environment changes."
    );
    assert.equal(recoveredB.page.rows[0]?.values[4]?.display, expectedFirstRowScore);
    await waitFor(
      () => instrumentedRuntimeStarts(environmentB) >= 1,
      10_000,
      "environment B to launch the recovered Open Wrangler runtime"
    );
    assert.equal(
      testing.runtimeGeneration(),
      generationA + 1,
      "One workspace environment switch must create exactly one replacement runtime."
    );

    recordAcceptanceProgress("python-environment:switch-a");
    await pythonApi.environments.updateActiveEnvironmentPath(environmentA.executable, workspaceFolder);
    await waitForSelectedPythonEnvironment(pythonApi, workspaceFolder, environmentA.executable);
    await waitFor(() => !testing.runtimeRunning(), 30_000, "the environment-B runtime to stop after switching back");

    recordAcceptanceProgress("python-environment:recover-a");
    const recoveredA = await testing.request({
      kind: "getPage",
      ...GRID_COLUMN_WINDOW,
      viewRequestId: "real-python-environment-a-return",
      sessionId,
      revision,
      offset: 0,
      limit: 20,
      filterModel: recoveredB.metadata.filterModel
    });
    assert.equal(recoveredA.kind, "page", `Environment A replay failed: ${JSON.stringify(recoveredA)}`);
    if (recoveredA.kind !== "page") return;
    revision = recoveredA.revision;
    assert.deepEqual(
      recoveredA.metadata.steps.map((step) => step.id),
      ["real-python-environment-score"]
    );
    assert.equal(recoveredA.page.rows[0]?.values[4]?.display, expectedFirstRowScore);
    await waitFor(
      () => instrumentedRuntimeStarts(environmentA) >= 2,
      10_000,
      "environment A to launch the second recovered runtime"
    );
    assert.equal(
      testing.runtimeGeneration(),
      generationA + 2,
      "Switching back must create exactly one further replacement runtime."
    );
    assertExactBytes(readFileSync(fixture.fsPath), originalSource, "Environment recovery must not modify the source.");
  } finally {
    if (sessionId) {
      await testing
        .request({
          kind: "closeSession",
          sessionId,
          revision
        })
        .catch(() => undefined);
      await waitFor(
        () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
        30_000,
        "the real Python-environment session and runtime to close"
      );
    }
    cleanupAcceptanceTemporaryDirectory(directory);
  }
}

async function waitForSelectedPythonEnvironment(
  pythonApi: PythonExtension,
  resource: vscode.WorkspaceFolder,
  expectedExecutable: string
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started <= 30_000) {
    const active = pythonApi.environments.getActiveEnvironmentPath(resource);
    const resolved = await pythonApi.environments.resolveEnvironment(active);
    const selectedExecutable = resolved?.executable.uri?.fsPath ?? active.path;
    if (sameAcceptanceExecutable(selectedExecutable, expectedExecutable)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for the released Python extension to publish the selected environment.");
}

function csvSource(uri: vscode.Uri): SessionSource {
  return {
    kind: "file",
    label: path.basename(uri.fsPath),
    path: uri.fsPath,
    uri: uri.toString(),
    importOptions: { delimiter: ",", encoding: "utf-8", quoteChar: '"', hasHeader: true }
  };
}

async function prepareVisibleApplyDiagnostics(
  testing: TestApi,
  app: Locator,
  expected: Readonly<{ sessionId: string; revision: number; stepId: string }>
): Promise<() => Promise<string>> {
  const pinnedRenderer = testing.panelSynchronizationReceipt(expected.sessionId);
  assert.ok(pinnedRenderer, "Visible Apply requires its acknowledged renderer.");
  assert.equal(pinnedRenderer.sessionId === expected.sessionId, true, "Visible Apply must retain the exact session.");
  assert.equal(pinnedRenderer.revision, expected.revision, "Visible Apply must retain the exact draft revision.");
  const observe = (timeoutMs: number) =>
    withAcceptanceOperationDeadline(
      app.evaluateAll(
        (elements, identity) => {
          const root = elements.length === 1 ? elements[0] : undefined;
          const apply = root?.querySelector('[aria-label="Draft review"] button[data-operation-focus-fallback]');
          return {
            appCount: elements.length,
            appConnected: root?.isConnected === true,
            appSessionMatches: root?.getAttribute("data-session-id") === identity.sessionId,
            appRendererMatches: root?.getAttribute("data-renderer-sync-id") === identity.syncId,
            alertPresent: [...(root?.querySelectorAll('[role="alert"]') ?? [])].some(
              (alert) => !alert.closest('[hidden], [aria-hidden="true"], [inert]')
            ),
            applyPresent: apply !== undefined && apply !== null,
            applyEnabled: apply !== undefined && apply !== null && !apply.matches(":disabled")
          };
        },
        { sessionId: expected.sessionId, syncId: pinnedRenderer.syncId }
      ),
      timeoutMs,
      "one observation of the original visible Apply app"
    );
  const initial = await observe(WORKBENCH_OPERATION_TIMEOUT_MS);
  assert.equal(initial.appCount, 1, "Visible Apply requires exactly its original app.");
  assert.ok(initial.appConnected, "Visible Apply requires its connected app.");
  assert.ok(initial.appSessionMatches, "Visible Apply must retain the exact app session.");
  assert.ok(initial.appRendererMatches, "Visible Apply must retain the exact app renderer.");
  assert.equal(initial.alertPresent, false, "Visible Apply requires no existing scoped alert in its exact app.");
  assert.ok(initial.applyPresent, "Visible Apply requires its button in its exact app.");
  // The existing Locator.click owns actionability while a pending page settles.
  return async () => {
    const active = testing.activeSession();
    const current = testing.sessionSnapshot(expected.sessionId);
    const renderer = testing.panelSynchronizationReceipt(expected.sessionId);
    const scheduler = testing.sessionSchedulerState(expected.sessionId);
    const revision = (value: number | undefined) =>
      value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : null;
    const state = {
      expectedRevision: revision(expected.revision),
      activeSessionMatches: active?.sessionId === expected.sessionId,
      sessionPresent: current !== undefined,
      currentRevision: revision(current?.metadata.revision),
      currentHasDraft: current?.metadata.draftStep !== undefined,
      currentDraftMatches: current?.metadata.draftStep?.id === expected.stepId,
      committedStepCount: current?.metadata.steps.length ?? null,
      committedStepMatches: current?.metadata.steps.at(-1)?.id === expected.stepId,
      panelHydrated: testing.panelHydrated(expected.sessionId),
      panelSynchronizable: testing.panelSynchronizable(expected.sessionId),
      rendererReceiptPresent: renderer !== undefined,
      rendererSessionMatches: renderer?.sessionId === expected.sessionId,
      rendererStillPinned: renderer?.syncId === pinnedRenderer.syncId,
      rendererRevision: revision(renderer?.revision),
      rendererMatchesHostRevision: renderer !== undefined && renderer.revision === current?.metadata.revision,
      layoutTransitionPending: renderer?.layoutTransitionPending ?? null,
      schedulerPresent: scheduler !== undefined,
      schedulerQuiescent: scheduler?.quiescent ?? null,
      foregroundActive: scheduler?.activeForegroundOperation ?? null
    };
    // Keep the original frame/session/renderer selector. A retired app is not
    // replaced with whichever panel is active, and alert text is never read.
    try {
      return JSON.stringify({ ...state, domAvailable: true, dom: await observe(1_000) });
    } catch {
      return JSON.stringify({ ...state, domAvailable: false });
    }
  };
}
