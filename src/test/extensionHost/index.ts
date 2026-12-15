import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import * as vscode from "vscode";
import {
  chromium,
  type Browser,
  type ConsoleMessage,
  type ElementHandle,
  type Frame,
  type Locator,
  type Page,
  type Request,
  type Response
} from "playwright-core";
import type { PythonExtension } from "@vscode/python-extension";
import {
  DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_OPEN_TIMEOUT_MS,
  getSetting
} from "../../extension/configuration";
import { requiredDependencies } from "../../extension/pythonEnvironmentModel";
import { OPEN_WRANGLER_MIME_V2 } from "../../shared/notebookOutput";
import { R_BRIDGE_CAPABILITIES } from "../../extension/r/rKernelBridgeContract";
import type {
  ColumnReference,
  GridPage,
  LiveGridPage,
  FilterModel,
  SessionMetadata,
  SessionSource
} from "../../shared/protocol";
import {
  activateExactAcceptanceElementOnce,
  diagnoseThenReacquireAcceptanceAction,
  ignoreRetiredRendererProbeFailure,
  isRetiredRendererTarget,
  pollAcceptanceCondition,
  pressKeyboardKeyPairWithoutTransitionGap,
  probeRendererButtonReadiness,
  withAcceptanceOperationDeadline
} from "./playwrightLifecycle";
import { revealCodePreviewOperationLine, revealCodePreviewText, waitForCodePreview } from "./codePreview";
import { findCurrentWebviewAction, waitForReplaceableWebviewAction } from "./webviewActionDiscovery";
import { findExactActiveNotebookRendererButton } from "./notebookRendererFrame";
import {
  consumeLayoutCommittedRendererValue,
  exactSessionApp,
  sameRendererSynchronizationReceipt
} from "./acknowledgedRenderer";
import { verifyBackendSwitchPhysicalView } from "./backendSwitchPhysicalView";
import { assertExactBytes, ensureDeterministicDelimitedFixturePath } from "./acceptanceSourceFixture";
import { cleanupAcceptanceTemporaryDirectory } from "./acceptanceTemporaryDirectory";
import { createDependencyIsolatedPython, sameAcceptanceExecutable } from "./dependencyInstallLifecycleFixture";
import { createDependencyInstallShutdownJourney } from "./dependencyInstallShutdownJourney";
import {
  DEPENDENCY_GUARD_ACCEPTANCE_TOKEN,
  DEPENDENCY_GUARD_PARENT_CRASH_EXIT_CODE,
  DEPENDENCY_GUARD_PROTOCOL,
  type DependencyGuardRecoveryFixture
} from "./dependencyGuardRecoveryFixture";
import {
  acceptanceProcessIsAlive,
  createAcceptanceSignalExclusively,
  readAcceptanceGuardStatus,
  type AcceptanceGuardProcess
} from "./dependencyGuardAcceptanceIo";
import {
  createInstrumentedPythonEnvironment,
  instrumentedRuntimeStarts,
  verifyInstrumentedPythonEnvironmentMarker
} from "./instrumentedPythonEnvironment";
import { exerciseMultiOutputSplitJourney } from "./multiOutputSplitJourney";
import { exercisePivotLongerJourney } from "./pivotLongerJourney";
import { exercisePivotWiderJourney } from "./pivotWiderJourney";
import { exercisePandasRegexExtractionJourney } from "./regexExtractionJourney";
import { requireFreshExactSessionPanelHydration as requireFreshExactSessionPanelHydrationOwner } from "./panelHydration";
import { captureWorkbenchScreenshot } from "./evidenceSceneCapture";
import { ACCEPTANCE_PROGRESS_PROTOCOL, writeAcceptanceProgressCheckpoint } from "./progress";
import {
  assertReleasedRDocumentFixtureUnchanged,
  readReleasedRDocumentProcessId,
  releasedRProcessRoots
} from "./releasedRDocumentProcess";
import { assertReleasedNativeREditorTooling as assertReleasedNativeREditorToolingOwner } from "./releasedRTooling";
import { exerciseReleasedRCoreEditingCatalog } from "./releasedRCoreEditing";
import { exerciseReleasedRValueOperations } from "./releasedRValueOperations";
import { createReleasedRVariableDiscovery } from "./releasedRVariableDiscovery";
import { createReleasedRNotebookMedia } from "./releasedRNotebookMedia";
import { createReleasedREditingModeTransition } from "./releasedREditingModeTransition";
import { createReleasedREditingCoverage } from "./releasedREditingCoverage";
import { createReleasedRJupyterExtensionJourney } from "./releasedRJupyterExtensionJourney";
import { createReleasedPySparkJupyterJourney } from "./releasedPySparkJupyterJourney";
import { createPackagedExcelDependencyInstallJourney } from "./packagedExcelDependencyInstallJourney";
import {
  createPackagedGridColumnCopyJourney,
  createPlaywrightGridColumnCopySurface,
  packagedGridColumnCopyFixtureCsv
} from "./packagedGridColumnCopyJourney";
import { createDependencyMutationRecoveryJourney } from "./dependencyMutationRecoveryJourney";
import { createPackagedDailyCoreJourney } from "./packagedDailyCoreJourney";
import { createPackagedFirstUseInteractionJourney } from "./packagedFirstUseInteractionJourney";
import {
  createPackagedLinearInterpolationJourney,
  packagedLinearInterpolationFixtureCsv
} from "./packagedLinearInterpolationJourney";
import { createPackagedStepInspectionJourney } from "./packagedStepInspectionJourney";
import { createPackagedTrustedPickleJourney } from "./packagedTrustedPickleJourney";
import { createReleasedDataWranglerCoexistenceJourney } from "./releasedDataWranglerCoexistenceJourney";
import {
  exercisePackagedGridRangeCopyJourney,
  runPackagedGridRangeCopyLifecycle
} from "./packagedGridRangeCopyJourney";
import { createPackagedReopenAndUndoJourney } from "./packagedReopenAndUndoJourney";
import { createPackagedLinkedRendererLiveOpen } from "./packagedLinkedRendererLiveOpen";
import { createPackagedRendererProvenanceJourneys } from "./packagedRendererProvenanceJourney";
import { createPackagedSessionPanelLifecycle } from "./packagedSessionPanelLifecycle";
import { createPackagedFileLaunchSurfaces } from "./packagedFileLaunchSurfaces";
import { exercisePackagedDefaultEditors } from "./packagedDefaultEditors";
import { createLiveImportReconfiguration } from "./liveImportReconfiguration";
import { exerciseReleasedRCategoricalEditingJourney } from "./releasedRCategoricalEditing";
import { exerciseReleasedRLowercaseOperation } from "./releasedRLowercaseOperation";
import { exerciseReleasedRGroupByOperation } from "./releasedRGroupByOperation";
import { createReleasedRFormulaDatetimeOperations } from "./releasedRFormulaDatetimeOperations";
import { createReleasedRRepresentativeEditingJourney } from "./releasedRRepresentativeEditing";
import { createReleasedRValueOperationState } from "./releasedRValueOperationState";
import { createReleasedRPageBoundary } from "./releasedRPageBoundary";
import { createReleasedRCloneState } from "./releasedRCloneState";
import { createReleasedRCloneEditingJourney } from "./releasedRCloneEditing";
import { createReleasedRClonePreview } from "./releasedRClonePreview";
import { createReleasedRFillMissingJourney } from "./releasedRFillMissing";
import { createReleasedRRowReductionJourney } from "./releasedRRowReduction";
import { createReleasedRPersistentRowsJourney } from "./releasedRPersistentRows";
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
import { createReleasedRKernelRestartJourney } from "./releasedRKernelRestartJourney";
import { createReleasedREditingMediaCapture } from "./releasedREditingMediaCapture";
import { createReleasedRWorkbenchMediaCapture } from "./releasedRWorkbenchMediaCapture";
import { createReleasedRMediaWorkbench } from "./releasedRMediaWorkbench";
import { createReleasedROperationPicker } from "./releasedROperationPicker";
import { createReleasedROperationPreviews } from "./releasedROperationPreviews";
import { createReleasedRColumnActions } from "./releasedRColumnActions";
import { createReleasedRDocumentMedia } from "./releasedRDocumentMedia";
import { createReleasedRNativeFrameSessions } from "./releasedRNativeFrameSessions";
import { createReleasedRNativeFramesJourney } from "./releasedRNativeFramesJourney";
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
import { classifyRendererUrl, prioritizeNewestRendererTargets } from "./webviewTargetOrdering";
import { customEditorTabDiagnostic, findExactCustomEditorTab } from "./customEditorTabs";
import {
  dispatchExtensionHostPhase,
  dispatchPlatformSmokeJourney,
  parseExtensionHostPhaseSelection,
  PYSPARK_PRERELEASE_DENIAL_SELECTOR
} from "./phaseDispatch";
import { createFocusedReleasedRAcceptanceHandlers } from "./focusedReleasedRAcceptance";
import { releasedRAcceptanceCoverageProfile } from "./releasedRAcceptanceCoverage";
import type { ExtensionApi, TestApi } from "./extensionHostTestApi";
import { assertNumericSummarySum, exerciseNumericSummaryPandasJourney } from "./numericSummaryJourney";
import { createPackagedEditorScreenshots } from "./packagedEditorScreenshots";
import { createReleasedJupyterScreenshots } from "./releasedJupyterScreenshots";
import { createPackagedNotebookFlows } from "./packagedNotebookFlows";
import { createPackagedPersistedReplay } from "./packagedPersistedReplay";
import { createPackagedFileInputsJourney } from "./packagedFileInputsJourney";
import { createPackagedViewingAndComposedPlan } from "./packagedViewingAndComposedPlan";
import {
  RELEASED_JUPYTER_CONSENT_DETAIL,
  RELEASED_JUPYTER_CONSENT_MESSAGE,
  RELEASED_JUPYTER_EXTENSION_VERSION,
  RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND,
  createReleasedJupyterHelpers
} from "./releasedJupyterHelpers";
import { createReleasedJupyterExtension } from "./releasedJupyterExtension";

const DUCKDB_FOREIGN_ENGINE_CONVERSION =
  /\b(?:pandas|polars|pyarrow)\b|(?:to|from)_(?:pandas|polars|arrow)\b|fetch_(?:df|pandas|arrow)\b|\.(?:arrow|df|pl)\s*\(/iu;
const RELEASED_R_SUPPORTED_OPERATIONS = R_BRIDGE_CAPABILITIES.supportedOperations!;
const GRID_COLUMN_WINDOW = { columnOffset: 0, columnLimit: 16 } as const;
const SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS = DEFAULT_SESSION_OPEN_TIMEOUT_MS + 15_000;
const QUEUED_RUNTIME_MUTATION_ACCEPTANCE_TIMEOUT_MS = DEFAULT_RUNTIME_REQUEST_TIMEOUT_MS * 2 + 15_000;
const WORKBENCH_PLAYWRIGHT_TIMEOUT_MS = 10_000;
const WORKBENCH_OPERATION_TIMEOUT_MS = 12_000;
const WORKBENCH_DIAGNOSTIC_TIMEOUT_MS = 5_000;
const IMPORT_FOCUS_POLL_TIMEOUT_MS = WORKBENCH_PLAYWRIGHT_TIMEOUT_MS;
const IMPORT_FOCUS_POLL_INTERVAL_MS = 50;
const IMPORT_FOCUS_PROBE_TIMEOUT_MS = 1_000;
const NOTEBOOK_RENDERER_DISCOVERY_TIMEOUT_MS = 30_000;
const NOTEBOOK_RENDERER_PROBE_TIMEOUT_MS = 1_000;
const NOTEBOOK_RENDERER_ACTION_STABLE_MS = 750;
const NOTEBOOK_RENDERER_TARGET_LIMIT = 64;
const NOTEBOOK_RENDERER_DIAGNOSTIC_TARGET_LIMIT = 24;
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
const OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS = 30_000;
const OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT = 64;
const OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT = 24;
const DEPENDENCY_GUARD_HOSTILE_TOKEN = "33333333-3333-4333-8333-333333333333";
// sample.csv has only four data rows and fits in the native editor grid, so
// row zero is its only physically possible first visible row. The 80-row
// import-reconfiguration scenario separately proves nonzero row restoration.
const SHORT_FIXTURE_FIRST_VISIBLE_ROW = 0;
const PERSISTED_PANEL_STEP_ID = "packaged-visible-recovery-score";
const PERSISTED_PANEL_OUTPUT_COLUMN = "recovery_score";
const PERSISTED_PANEL_SELECTED_COLUMN = "gross_margin";
const PERSISTED_PANEL_COLUMN_WIDTH = 333;
const PERSISTED_PANEL_FIRST_VISIBLE_ROW = 400;
const PERSISTED_PANEL_SCROLL_LEFT = 1_400;

function persistedPanelFilterModel(): FilterModel {
  return {
    logic: "and",
    filters: [],
    sort: [
      { column: "revenue", direction: "desc", nulls: "last" },
      { column: "market", direction: "desc", nulls: "last" }
    ]
  };
}

function columnReference(metadata: SessionMetadata, name: string): ColumnReference {
  const column = metadata.schema.find((candidate) => candidate.name === name);
  assert.ok(column, `Expected ${name} in the opened session schema.`);
  return { id: column.id, name: column.name };
}

function columnReferenceAt(metadata: SessionMetadata, position: number): ColumnReference {
  const column = metadata.schema[position];
  assert.ok(column, `Expected a column at position ${position} in the opened session schema.`);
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

const exerciseDependencyInstallShutdownLifecycle = createDependencyInstallShutdownJourney({
  connectToEditorWorkbench,
  gridColumnWindow: GRID_COLUMN_WINDOW,
  recordAcceptanceProgress,
  waitFor,
  waitForVisibleEditorDialog,
  workbenchOperationTimeoutMs: WORKBENCH_OPERATION_TIMEOUT_MS
});

const { openReleasedROperationPicker, reacquireAcknowledgedSessionApp, releasedRSessionApp, synchronizedSessionApp } =
  createReleasedROperationPicker({
    waitFor,
    waitForOpenWranglerGridTarget
  });

const {
  previewReleasedRDrop,
  previewReleasedRDropDuplicates,
  previewReleasedRDropMissingRows,
  previewReleasedRFilterRows,
  previewReleasedRFindReplace,
  previewReleasedRRename,
  previewReleasedRSelect,
  previewReleasedRSortRows,
  previewReleasedRTextLength
} = createReleasedROperationPreviews({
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

const {
  assertMediaColumnTitlesUnclipped,
  assertOnlyCompleteMediaColumnsVisible,
  clearReleasedJupyterScreenshotTransientUi,
  closeVisibleWorkbenchPart,
  fitReleasedRMediaColumns,
  releasedJupyterScreenshotTheme
} = createReleasedRMediaWorkbench({
  columnReference,
  requireFreshExactSessionPanelHydration
});

const {
  capturePackagedEditorScreenshots,
  alignPackagedSceneRowBoundary,
  arrangePackagedProductSidebar,
  assertPackagedProductSidebarGeometry
} = createPackagedEditorScreenshots({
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

const {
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
  prepareReleasedJupyterScreenshotWorkbench: (...args) => prepareReleasedJupyterScreenshotWorkbench(...args),
  recordAcceptanceProgress,
  releasedJupyterSessionTabs,
  rendererTargetDiagnostic,
  waitFor
});

const {
  prepareReleasedJupyterScreenshotWorkbench,
  prepareReleasedRNotebookScreenshotWorkbench,
  captureReleasedRJupyterOperations,
  captureReleasedJupyterPandasPreview,
  captureReleasedJupyterVariablePicker,
  assertReleasedNotebookVariablePickerGeometry,
  captureReleasedJupyterPySparkPicker,
  captureReleasedJupyterPolarsDraft,
  captureReleasedJupyterDuckDbRelation,
  captureReleasedJupyterPySparkLive
} = createReleasedJupyterScreenshots({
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
  getLastAcceptanceProgressCheckpoint: () => lastAcceptanceProgressCheckpoint,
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
  exerciseMultiOutputSplitJourney: (app, testing, sessionId, synchronizeApp) =>
    exerciseMultiOutputSplitJourney(app, testing, sessionId, synchronizeApp, { recordAcceptanceProgress, waitFor }),
  exercisePivotLongerJourney: (app, testing, sessionId, selectedColumnNames, synchronizeApp) =>
    exercisePivotLongerJourney(app, testing, sessionId, selectedColumnNames, synchronizeApp, {
      recordAcceptanceProgress,
      waitFor
    }),
  exercisePivotWiderJourney: (
    app,
    testing,
    sessionId,
    namesFromName,
    valuesFromName,
    keys,
    synchronizeApp,
    reacquireApp
  ) =>
    exercisePivotWiderJourney(
      app,
      testing,
      sessionId,
      namesFromName,
      valuesFromName,
      keys,
      synchronizeApp,
      reacquireApp,
      {
        recordAcceptanceProgress,
        waitFor
      }
    ),
  previewApplyAndUndoGroupedRevenue,
  previewUppercaseMarket,
  reacquireAcknowledgedSessionApp,
  recordAcceptanceProgress,
  synchronizedSessionApp,
  waitFor,
  waitForLocatorText,
  webviewDiscoveryTimeoutMs: OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS
});

const exercisePackagedLinearInterpolationJourney = createPackagedLinearInterpolationJourney({
  columnReference,
  recordAcceptanceProgress,
  waitFor,
  waitForAutomaticDelimitedImport,
  waitForOpenWranglerGridTarget
});

const exercisePackagedTrustedPickleConversion = createPackagedTrustedPickleJourney({
  recordAcceptanceProgress,
  waitFor,
  waitForOpenWranglerGridTarget,
  waitForVisibleEditorDialog,
  withBoundedAcceptancePromise,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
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

const exercisePackagedStepInspection = createPackagedStepInspectionJourney({
  waitFor,
  waitForSettledViewState,
  columnReference,
  gridColumnDisplays,
  GRID_COLUMN_WINDOW
});

const exercisePackagedGridColumnCopyJourney = createPackagedGridColumnCopyJourney({
  closeAllEditors: async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  },
  connectToEditorWorkbench,
  createSurface: async (workbench, testing, sessionId) => {
    const target = await waitForOpenWranglerGridTarget(workbench, testing, sessionId);
    return createPlaywrightGridColumnCopySurface(workbench, target.frame);
  },
  openFixture: async (fixture) => {
    await vscode.commands.executeCommand("vscode.openWith", fixture, "openWrangler.viewer", vscode.ViewColumn.One);
  },
  readClipboardText: async () => vscode.env.clipboard.readText(),
  readFixture: async (fixture) => vscode.workspace.fs.readFile(fixture),
  recordProgress: recordAcceptanceProgress,
  waitFor,
  writeClipboardText: async (text) => vscode.env.clipboard.writeText(text),
  sessionTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS
});

const exerciseReleasedDataWranglerCoexistence = createReleasedDataWranglerCoexistenceJourney({
  NOTEBOOK_RENDERER_DISCOVERY_TIMEOUT_MS,
  NOTEBOOK_RENDERER_PROBE_TIMEOUT_MS,
  NOTEBOOK_RENDERER_TARGET_LIMIT,
  OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
  RELEASED_JUPYTER_CONSENT_DETAIL,
  RELEASED_JUPYTER_CONSENT_MESSAGE,
  RELEASED_JUPYTER_EXTENSION_VERSION,
  assertExactOpenNotebookDocument,
  assertExactVisibleReleasedNotebookEditor,
  assertNotebookRendererLifecycle,
  bestEffortReleasedJupyterCleanup,
  boundedImportPromptDiagnostics,
  canonicalAcceptancePath,
  connectToEditorWorkbench,
  executeReleasedNotebookCell,
  openWranglerWebviewTargets,
  recordAcceptanceProgress,
  releasedJupyterKernelTarget,
  releasedNotebookJsonResult,
  restartReleasedJupyterKernelAndWait,
  selectReleasedJupyterKernel,
  visibleReleasedJupyterConsentCount,
  waitFor,
  waitForReleasedJupyterConsent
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

  const packagedManifestBytes = await vscode.workspace.fs.readFile(
    vscode.Uri.joinPath(extension.extensionUri, "package.json")
  );
  assert.ok(packagedManifestBytes.byteLength <= 1024 * 1024, "The packaged extension manifest must remain bounded.");
  const packagedManifest = JSON.parse(Buffer.from(packagedManifestBytes).toString("utf8")) as {
    contributes?: unknown;
  };
  const contributions = packagedManifest.contributes as {
    configurationDefaults?: Record<string, unknown>;
    commands?: Array<{
      command?: string;
      title?: string;
      shortTitle?: string;
      icon?: string | { light?: string; dark?: string };
    }>;
    viewsContainers?: {
      activitybar?: Array<{ id?: string; icon?: string }>;
      panel?: Array<{ id?: string; icon?: string }>;
    };
    views?: Record<string, Array<{ id?: string }>>;
    configuration?: { properties?: Record<string, unknown> };
    notebookRenderer?: Array<{ mimeTypes?: string[]; requiresMessaging?: string }>;
    keybindings?: Array<{ command?: string; key?: string; mac?: string; when?: string }>;
    menus?: Record<string, Array<{ command?: string; when?: string; group?: string }>>;
  };
  recordAcceptanceProgress("preflight:contributions");
  assert.ok(
    contributions.viewsContainers?.activitybar?.some(
      (container) => container.id === "openWrangler" && container.icon === "media/activity-icon.svg"
    )
  );
  assert.ok(
    contributions.viewsContainers?.panel?.some(
      (container) => container.id === "openWranglerCode" && container.icon === "media/activity-icon.svg"
    )
  );
  assert.deepEqual(
    contributions.views?.openWrangler?.map((view) => view.id),
    [
      "openWrangler.dataSources",
      "openWrangler.operations",
      "openWrangler.summary",
      "openWrangler.filters",
      "openWrangler.cleaningSteps"
    ]
  );
  assert.ok(contributions.configuration?.properties?.["openWrangler.fetchBlockSize"]);
  assert.ok(contributions.configuration?.properties?.["openWrangler.fetchColumnBlockSize"]);
  assert.ok(contributions.configuration?.properties?.["openWrangler.filterMode"]);
  assert.ok(contributions.configuration?.properties?.["openWrangler.sessionOpenTimeoutMs"]);
  assert.ok(contributions.configuration?.properties?.["openWrangler.rscriptPath"]);
  const enabledFileTypes = contributions.configuration?.properties?.["openWrangler.enabledFileTypes"] as
    { items?: { enum?: string[] }; default?: string[] } | undefined;
  assert.ok(enabledFileTypes?.items?.enum?.includes("xls"));
  assert.ok(enabledFileTypes?.default?.includes("xls"));
  assert.deepEqual(contributions.configurationDefaults?.["cursor.general.pinnedTitleActions"], [
    "openWrangler.openFile",
    "openWrangler.changeImportOptions",
    "openWrangler.openNotebookVariable",
    "openWrangler.runPythonCellAndOpenVariable",
    "openWrangler.openRDataframe"
  ]);
  assert.deepEqual(
    contributions.commands?.find((command) => command.command === "openWrangler.openFile"),
    {
      command: "openWrangler.openFile",
      title: "Open in Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    }
  );
  assert.deepEqual(
    contributions.commands?.find((command) => command.command === "openWrangler.openRDataframe"),
    {
      command: "openWrangler.openRDataframe",
      title: "Open Wrangler: Open R Dataframe",
      shortTitle: "Open in Open Wrangler",
      category: "Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    }
  );
  assert.deepEqual(
    contributions.commands?.find((command) => command.command === "openWrangler.runRDocument"),
    {
      command: "openWrangler.runRDocument",
      title: "Run R Document in Open Wrangler…",
      shortTitle: "Run in Open Wrangler…",
      category: "Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    }
  );
  assert.deepEqual(
    contributions.commands?.find((command) => command.command === "openWrangler.changeImportOptions"),
    {
      command: "openWrangler.changeImportOptions",
      title: "Open Wrangler: Change Import Options",
      shortTitle: "Change Import Options",
      icon: "$(settings-gear)"
    }
  );
  assert.deepEqual(
    contributions.commands?.find((command) => command.command === RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND),
    {
      command: RELEASED_JUPYTER_NOTEBOOK_TOOLBAR_COMMAND,
      title: "Open in Open Wrangler",
      shortTitle: "Open in Open Wrangler",
      category: "Open Wrangler",
      icon: {
        light: "media/action-icon-light.svg",
        dark: "media/action-icon-dark.svg"
      }
    }
  );
  const fileResourcePredicate =
    "resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.(csv|tsv|parquet|jsonl|ndjson|xlsx|xls)$/i";
  const activeOpenWranglerEditor = "activeCustomEditorId =~ /^openWrangler\\.(viewer|textDataViewer)$/";
  const rDocumentPredicate =
    "isWorkspaceTrusted && (resourceScheme == vscode-remote || isLinux || isMac) && resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.([Rr]|[Rr][Mm][Dd]|[Qq][Mm][Dd])$/";
  const rTitlePredicate =
    "isWorkspaceTrusted && resourceScheme =~ /^(file|vscode-remote)$/ && resourceExtname =~ /\\.([Rr]|[Rr][Mm][Dd]|[Qq][Mm][Dd])$/";
  const explorerContextItems = contributions.menus?.["explorer/context"] ?? [];
  assert.ok(
    explorerContextItems.some(
      (item) =>
        item.command === "openWrangler.runRDocument" &&
        item.when === `!explorerResourceIsFolder && ${rDocumentPredicate}` &&
        item.group === "navigation@49"
    ),
    `Explorer R documents must expose Run in Open Wrangler. Loaded: ${JSON.stringify(explorerContextItems)}`
  );
  assert.ok(
    explorerContextItems.some(
      (item) =>
        item.command === "openWrangler.openFile" &&
        item.when === `!explorerResourceIsFolder && ${fileResourcePredicate}` &&
        item.group === "navigation@50"
    ),
    `Explorer data files must expose the canonical Open in Open Wrangler action. Loaded: ${JSON.stringify(explorerContextItems)}`
  );
  assert.ok(
    contributions.menus?.["editor/title"]?.some(
      (item) =>
        item.command === "openWrangler.openRDataframe" && item.when === rTitlePredicate && item.group === "navigation@1"
    ),
    "R document editors must expose the Open Wrangler title action."
  );
  assert.doesNotMatch(
    rTitlePredicate,
    /isLinux|isMac|editorLangId|resourceLangId/u,
    "The stable R title action must not depend on platform or language-extension context."
  );
  assert.ok(
    contributions.menus?.["editor/title"]?.some(
      (item) =>
        item.command === "openWrangler.openFile" &&
        item.when === `${fileResourcePredicate} && !(${activeOpenWranglerEditor})` &&
        item.group === "navigation@1"
    ),
    "Supported source editors must expose the Open Wrangler title action."
  );
  assert.ok(
    contributions.menus?.["editor/title"]?.some(
      (item) =>
        item.command === "openWrangler.changeImportOptions" &&
        item.when ===
          `openWrangler.canChangeImportOptions && (activeWebviewPanelId == openWrangler.session || ${activeOpenWranglerEditor})` &&
        item.group === "navigation@2"
    ),
    "Configurable Open Wrangler file editors must expose the Change Import Options title action."
  );
  assert.ok(
    contributions.menus?.["editor/title/context"]?.some(
      (item) =>
        item.command === "openWrangler.runRDocument" &&
        item.when === rDocumentPredicate &&
        item.group === "navigation@49"
    ),
    "R document tabs must expose Run in Open Wrangler in their context menu."
  );
  assert.equal(
    contributions.menus?.commandPalette?.some((item) => item.command === "openWrangler.runRDocument"),
    false,
    "The R document command must remain available from the Command Palette for supported remote hosts."
  );
  assert.ok(
    contributions.menus?.["editor/title/context"]?.some(
      (item) =>
        item.command === "openWrangler.openFile" &&
        item.when === `${fileResourcePredicate} && !(${activeOpenWranglerEditor})` &&
        item.group === "navigation@50"
    ),
    "Supported source tabs must expose Open in Open Wrangler in their context menu."
  );
  assert.ok(
    contributions.menus?.["editor/title/context"]?.some(
      (item) =>
        item.command === "openWrangler.changeImportOptions" &&
        item.when ===
          `openWrangler.canChangeImportOptions && (activeWebviewPanelId == openWrangler.session || ${activeOpenWranglerEditor})` &&
        item.group === "navigation@51"
    ),
    "Configurable Open Wrangler tabs must expose Change Import Options in their context menu."
  );
  assert.ok(
    contributions.menus?.commandPalette?.some(
      (item) => item.command === "openWrangler.launchDataViewer" && item.when === "false"
    ),
    "The argument-only Jupyter viewer command must stay out of the Command Palette."
  );
  assert.ok(
    contributions.menus?.["view/title"]?.some(
      (item) =>
        item.command === "openWrangler.insertRDocumentCode" &&
        item.when === "view == openWrangler.codePreview && openWrangler.canInsertRDocumentCode" &&
        item.group === "navigation@12"
    ),
    "R document sessions must expose generated-code insertion only when their exact source is active."
  );
  const notebookVariableWhen = "notebookType == 'jupyter-notebook' && isWorkspaceTrusted";
  const notebookVariableToolbarWhen =
    `${notebookVariableWhen} && config.notebook.globalToolbar == true && ` +
    "!openWrangler.forceNotebookEditorTitleAction";
  const notebookVariableWhenCompact =
    "isWorkspaceTrusted && ((notebookType == 'jupyter-notebook' && " +
    "(config.notebook.globalToolbar != true || openWrangler.forceNotebookEditorTitleAction)) || " +
    "(activeEditor == workbench.editor.interactive && openWrangler.forceNotebookEditorTitleAction))";
  for (const [menu, when] of [
    ["editor/title", notebookVariableWhenCompact],
    ["notebook/toolbar", notebookVariableToolbarWhen]
  ] as const) {
    const entries: Array<{ command?: string; when?: string; group?: string }> | undefined = contributions.menus?.[
      menu
    ]?.filter((item) => item.command === "openWrangler.openNotebookVariable");
    assert.equal(entries?.length, 1, `${menu} must expose exactly one Open Wrangler variable action.`);
    assert.deepEqual(entries?.[0], {
      command: "openWrangler.openNotebookVariable",
      when,
      group: "navigation@50"
    });
  }
  const interactiveEntries = contributions.menus?.["interactive/toolbar"]?.filter(
    (item) => item.command === "openWrangler.openNotebookVariable"
  );
  assert.deepEqual(interactiveEntries, [
    {
      command: "openWrangler.openNotebookVariable",
      when: "isWorkspaceTrusted && !openWrangler.forceNotebookEditorTitleAction",
      group: "navigation@2"
    }
  ]);
  assert.deepEqual(
    contributions.keybindings?.map((binding) => ({
      command: binding.command,
      key: binding.key,
      mac: binding.mac,
      when: binding.when
    })),
    [
      {
        command: "openWrangler.applyStep",
        key: "ctrl+enter",
        mac: "cmd+enter",
        when: `${activeOpenWranglerEditor} && openWrangler.hasDraft`
      },
      {
        command: "openWrangler.discardStep",
        key: "escape",
        mac: undefined,
        when: `${activeOpenWranglerEditor} && openWrangler.hasDraft`
      },
      {
        command: "openWrangler.editLatestStep",
        key: "ctrl+shift+e",
        mac: "cmd+shift+e",
        when: `${activeOpenWranglerEditor} && openWrangler.canChangePlan`
      },
      {
        command: "openWrangler.undoStep",
        key: "ctrl+alt+z",
        mac: "cmd+alt+z",
        when: `${activeOpenWranglerEditor} && openWrangler.canChangePlan`
      },
      {
        command: "openWrangler.goToRow",
        key: "ctrl+g",
        mac: undefined,
        when: activeOpenWranglerEditor
      },
      {
        command: "openWrangler.find",
        key: "ctrl+f",
        mac: "cmd+f",
        when: `${activeOpenWranglerEditor} && !editorTextFocus && !inputFocus && !sideBarFocus && !panelFocus && !auxiliaryBarFocus`
      },
      {
        command: "openWrangler.replace",
        key: "ctrl+h",
        mac: "cmd+alt+f",
        when: `${activeOpenWranglerEditor} && !editorTextFocus && !inputFocus && !sideBarFocus && !panelFocus && !auxiliaryBarFocus`
      }
    ]
  );
  assert.ok(
    contributions.menus?.["view/item/context"]?.some(
      (item) =>
        item.command === "openWrangler.editLatestStep" &&
        item.when ===
          "view == openWrangler.cleaningSteps && viewItem == openWrangler.latestCleaningStep && openWrangler.canChangePlan" &&
        item.group === "inline@10"
    ),
    "Edit Latest Step must be unavailable from the Cleaning Steps menu while a draft blocks plan changes."
  );
  assert.deepEqual(contributions.notebookRenderer?.[0]?.mimeTypes, ["application/vnd.openwrangler.viewer.v2+json"]);
  assert.equal(contributions.notebookRenderer?.[0]?.requiresMessaging, "optional");
  assert.ok(
    (extension.packageJSON.activationEvents as string[] | undefined)?.includes("onRenderer:openWrangler.renderer"),
    "The extension host must activate before optional renderer messages are delivered."
  );
  assert.ok(
    (extension.packageJSON.activationEvents as string[] | undefined)?.includes(
      "onCommand:openWrangler.changeImportOptions"
    ),
    "The Change Import Options command must activate the extension host."
  );
  assert.ok(
    extension.packageJSON.contributes.walkthroughs?.some(
      (walkthrough: { id?: string }) => walkthrough.id === "gettingStarted"
    )
  );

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
      gridRangeCopy: async () => {
        const testing = await extensionApi.getTestingApi();
        await exercisePackagedGridRangeCopyAcceptance(testing, firstUseFixture);
        recordAcceptanceProgress("platform-smoke:complete");
        console.log("Open Wrangler packaged grid range-copy acceptance passed.");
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
        await exercisePackagedPlatformSmoke(testing, extension, firstUseFixture, testPython);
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
    dataWranglerCoexistence: async (coexistencePhase) => {
      assert.ok(testPython, "Real Data Wrangler coexistence acceptance requires the private Jupyter environment.");
      recordAcceptanceProgress(`${coexistencePhase}:start`);
      await exerciseReleasedDataWranglerCoexistence(testing, extension, coexistencePhase, testPython);
      recordAcceptanceProgress(`${coexistencePhase}:complete`);
      console.log(`Open Wrangler real Data Wrangler coexistence ${coexistencePhase} acceptance passed.`);
    },
    releasedJupyter: async (releasedPhase, releasedSelector) => {
      assert.ok(testPython, "Released Jupyter acceptance requires the runner-selected host Python environment.");
      recordAcceptanceProgress(`${releasedPhase}:start`);
      if (releasedPhase === "jupyter-pyspark") {
        await exerciseReleasedPySparkJupyterExtension(
          testing,
          extension,
          testPython,
          releasedSelector === PYSPARK_PRERELEASE_DENIAL_SELECTOR ? "prerelease-denial" : "stable-qualification"
        );
      } else if (releasedPhase === "jupyter-r" || releasedPhase === "jupyter-r-remote") {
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
              : releasedPhase === "jupyter-pyspark"
                ? "PySpark"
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
    packagedGridColumnCopy: async () => {
      recordAcceptanceProgress("grid-column-copy:start");
      const gridColumnCopyFixture = ensureDeterministicDelimitedFixture(
        workspace,
        "[Copy] filtered and sorted whole column.csv",
        packagedGridColumnCopyFixtureCsv(),
        "packaged whole-column copy"
      );
      await exercisePackagedGridColumnCopyJourney(testing, gridColumnCopyFixture);
      recordAcceptanceProgress("grid-column-copy:phase-complete");
      console.log("Open Wrangler packaged whole-column copy acceptance passed.");
    },
    seed: async () => {
      recordAcceptanceProgress("seed:start");
      await seedPersistedPlan(testing, fixture, ensurePersistedRecoveryFixture(workspace));
      recordAcceptanceProgress("seed:complete");
      console.log("Open Wrangler extension-host persistence seed passed.");
    }
  });
  if (phaseDispatched) return;

  const persistedRecoveryFixture = ensurePersistedRecoveryFixture(workspace);
  if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
    recordAcceptanceProgress("verify:visible-replay-recovery");
    await verifyVisiblePersistedReplayAndRecovery(testing, persistedRecoveryFixture);
  }
  recordAcceptanceProgress("verify:replay-recovery");
  await verifyPersistedReplayAndRecovery(testing, workspace, fixture);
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
  await exercisePackagedStepInspection(testing, fixture);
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

  if (testPython) {
    recordAcceptanceProgress("verify:runtime-and-file-inputs");
    await exerciseRuntimeSelectionCommands(testing, fixture, testPython);
    await exercisePackagedFileInputs(testing, workspace, testPython);
    if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
      await exerciseNumericSummaryPandasJourney({
        testing,
        createTemporaryDirectory: () => mkdtempSync(path.join(tmpdir(), "openwrangler-numeric-summary-")),
        cleanupTemporaryDirectory: cleanupAcceptanceTemporaryDirectory,
        sessionApp: async (sessionId, description) =>
          synchronizedSessionApp(
            await connectToEditorWorkbench(),
            testing,
            sessionId,
            `${description} must render its confirmed shared-webview state.`
          ),
        recordProgress: recordAcceptanceProgress
      });
      await exercisePandasRegexExtractionJourney({
        testing,
        createTemporaryDirectory: () => mkdtempSync(path.join(tmpdir(), "openwrangler-regex-extraction-")),
        cleanupTemporaryDirectory: cleanupAcceptanceTemporaryDirectory,
        sessionApp: async (sessionId, description) =>
          synchronizedSessionApp(
            await connectToEditorWorkbench(),
            testing,
            sessionId,
            `${description} must render its confirmed shared-webview state.`
          ),
        recordProgress: recordAcceptanceProgress
      });
    }
  }
  recordAcceptanceProgress("verify:viewing-queries");
  await exercisePackagedViewingQueries(testing, fixture);
  recordAcceptanceProgress("verify:wide-projection");
  await exerciseWideColumnProjection(testing);
  recordAcceptanceProgress("verify:composed-plan");
  await exercisePackagedComposedPlan(testing, fixture);
  recordAcceptanceProgress("verify:notebook-flows");
  await exercisePackagedNotebookFlows(testing);
  if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
    recordAcceptanceProgress("verify:file-launch-surfaces");
    const firstUseFixture = ensurePackagedFirstUseFixture(workspace);
    await exercisePackagedFileLaunchSurfaces(
      testing,
      firstUseFixture,
      process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS
    );
  }
  if (process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS) {
    recordAcceptanceProgress("verify:screenshots");
    await capturePackagedEditorScreenshots(testing, process.env.OPEN_WRANGLER_CAPTURE_EDITOR_SCREENSHOTS);
  }
  if (testPython && process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
    recordAcceptanceProgress("verify:excel-dependency-install");
    await exercisePackagedExcelDependencyInstall(testing, workspace, testPython);
    recordAcceptanceProgress("verify:dependency-recovery");
    await exerciseDependencyMutationRecovery(
      testing,
      fixture,
      testPython,
      path.join(extension.extensionPath, "python", "openwrangler_runtime", "dependency_guard.py")
    );
    recordAcceptanceProgress("verify:dependency-install-shutdown");
    await exerciseDependencyInstallShutdownLifecycle(testing, testPython);
  }

  recordAcceptanceProgress("verify:complete");
  console.log("Open Wrangler extension-host acceptance passed.");
}

function ensurePackagedFirstUseFixture(workspace: vscode.Uri): vscode.Uri {
  return ensureDeterministicFirstUseFixture(workspace, "[Live] regional orders 2024-2025.csv");
}

function ensurePersistedRecoveryFixture(workspace: vscode.Uri): vscode.Uri {
  return ensureDeterministicFirstUseFixture(workspace, "[Recovery] persisted panel state.csv");
}

function ensureDeterministicFirstUseFixture(workspace: vscode.Uri, fileName: string): vscode.Uri {
  return ensureDeterministicDelimitedFixture(workspace, fileName, packagedFirstUseFixtureCsv(), "first-use");
}

function ensurePackagedProductSceneFixture(workspace: vscode.Uri): vscode.Uri {
  return ensureDeterministicDelimitedFixture(workspace, "orders.csv", packagedProductFixtureCsv(), "product-scene");
}

function ensurePackagedLinearInterpolationFixture(workspace: vscode.Uri): vscode.Uri {
  return ensureDeterministicDelimitedFixture(
    workspace,
    "linear-interpolation.csv",
    packagedLinearInterpolationFixtureCsv(),
    "linear-interpolation"
  );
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

let lastAcceptanceProgressCheckpoint: string | undefined;

function recordAcceptanceProgress(checkpoint: string): void {
  const progressPath = process.env.OPEN_WRANGLER_TEST_PROGRESS;
  if (!progressPath) {
    lastAcceptanceProgressCheckpoint = checkpoint;
    return;
  }
  const runId = process.env.OPEN_WRANGLER_TEST_RUN_ID;
  const phase = process.env.OPEN_WRANGLER_TEST_PHASE;
  if (!runId || !phase) {
    throw new Error("Editor acceptance progress requires the launched run ID and phase.");
  }
  writeAcceptanceProgressCheckpoint(progressPath, {
    protocol: ACCEPTANCE_PROGRESS_PROTOCOL,
    runId,
    phase,
    checkpoint
  });
  lastAcceptanceProgressCheckpoint = checkpoint;
}

function assertViewingDuckDbRelationCapabilities(capabilities: SessionMetadata["capabilities"], context: string): void {
  const { supportedOperations = [], ...flags } = capabilities;
  assert.deepEqual(
    flags,
    {
      editable: false,
      lazy: false,
      cancel: false,
      exportCsv: false,
      exportParquet: false,
      find: true,
      notebookInsert: true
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

const {
  exerciseReleasedRCollapseFrameSessions,
  exerciseReleasedRNativeFrameSessions,
  recordReleasedRNativeFrameCheckpoint
} = createReleasedRNativeFrameSessions({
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

const exerciseReleasedRNativeFramesExtension = createReleasedRNativeFramesJourney({
  RELEASED_JUPYTER_EXTENSION_VERSION,
  RELEASED_JUPYTER_R_KERNEL_CELL,
  RELEASED_JUPYTER_R_SETUP_CELL,
  assertReleasedRPrivateLibrary,
  assertReleasedRSetupVersions,
  bestEffortReleasedJupyterCleanup,
  connectToEditorWorkbench,
  executeReleasedNotebookCell,
  exerciseReleasedRCollapseFrameSessions,
  exerciseReleasedRNativeFrameSessions,
  getLastAcceptanceProgressCheckpoint: () => lastAcceptanceProgressCheckpoint,
  notebookCellOutputText,
  recordAcceptanceProgress,
  recordReleasedRAcceptanceSection,
  recordReleasedRNativeFrameCheckpoint,
  releasedJupyterKernelTarget,
  releasedNotebookJsonResult,
  selectReleasedJupyterKernel,
  showExactReleasedNotebook,
  waitForReleasedJupyterConsent,
  waitForReleasedRRuntimeBindingCleanup
});

const { exerciseReleasedRKernelLifecycle, recordReleasedRKernelLifecycleCheckpoint } = createReleasedRKernelLifecycle({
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

const exerciseReleasedRKernelRestartExtension = createReleasedRKernelRestartJourney({
  RELEASED_JUPYTER_EXTENSION_VERSION,
  RELEASED_JUPYTER_R_KERNEL_CELL,
  RELEASED_JUPYTER_R_SETUP_CELL,
  assertReleasedRPrivateLibrary,
  assertReleasedRSetupVersions,
  bestEffortReleasedJupyterCleanup,
  connectToEditorWorkbench,
  executeReleasedNotebookCell,
  exerciseReleasedRKernelLifecycle,
  getLastAcceptanceProgressCheckpoint: () => lastAcceptanceProgressCheckpoint,
  notebookCellOutputText,
  recordAcceptanceProgress,
  recordReleasedRAcceptanceSection,
  recordReleasedRKernelLifecycleCheckpoint,
  releasedJupyterKernelTarget,
  releasedNotebookJsonResult,
  selectReleasedJupyterKernel,
  waitForReleasedJupyterConsent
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

const exercisePackagedLinkedRendererLiveOpen = createPackagedLinkedRendererLiveOpen({
  columnReference,
  connectToEditorWorkbench,
  disposePackagedSessionPanel,
  isOpenWranglerSessionTab,
  recordAcceptanceProgress,
  waitFor,
  waitForNotebookRendererButton,
  sessionOpenAcceptanceTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS
});

const { exercisePackagedRendererProvenance, exercisePackagedSameGroupRendererSwitch } =
  createPackagedRendererProvenanceJourneys({
    connectToEditorWorkbench,
    disposePackagedSessionPanel,
    isOpenWranglerSessionTab,
    recordAcceptanceProgress,
    releasedJupyterSessionTabs,
    waitFor,
    waitForNotebookRendererButton,
    waitForNotebookRendererPreviewOnly,
    gridColumnWindow: GRID_COLUMN_WINDOW,
    sessionOpenAcceptanceTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    workbenchPlaywrightTimeoutMs: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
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

const exerciseLiveImportReconfiguration = createLiveImportReconfiguration({
  acceptQuickPickOptionWithKeyboard,
  activeEditorTabDiagnostic,
  connectToEditorWorkbench,
  fileSourceIdentity,
  isOpenWranglerSessionTab,
  openEditorTabContextMenu,
  recordAcceptanceProgress,
  waitFor,
  waitForAutomaticDelimitedImport,
  waitForExactSessionWebviewAction,
  waitForExactSessionWebviewButton,
  waitForImportNaturalKeyboardFocus,
  waitForImportQuickInput,
  waitForOpenWranglerWebviewButton,
  sessionOpenAcceptanceTimeoutMs: SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  workbenchOperationTimeoutMs: WORKBENCH_OPERATION_TIMEOUT_MS,
  workbenchPlaywrightTimeoutMs: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
});

const invokeReleasedRDocumentTitleAction = createReleasedRDocumentMedia({
  activateReleasedRInteractiveTitleAction,
  assertReleasedNotebookVariablePickerGeometry,
  clearReleasedJupyterScreenshotTransientUi,
  closeVisibleWorkbenchPart,
  recordAcceptanceProgress,
  releasedJupyterQuickPickRow,
  releasedJupyterScreenshotTheme,
  releasedQuartoPreviewLocator,
  waitFor,
  withBoundedAcceptancePromise,
  WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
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
  assertNumericSummarySum,
  assertReleasedProfileStat,
  columnReference,
  openWorkbenchContextMenu,
  releasedRSessionApp,
  waitFor,
  waitForLocatorText
});

const exerciseReleasedRFillMissingJourney = createReleasedRFillMissingJourney({
  openReleasedROperationPicker,
  recordAcceptanceProgress,
  releasedRSessionApp,
  waitFor
});

const { releasedRCloneFailureSnapshot, releasedRCloneMutationRevisionAdvanced, waitForReleasedRCloneState } =
  createReleasedRCloneState({ visibleOpenWranglerPanelAlert, waitFor });

const previewReleasedRClone = createReleasedRClonePreview({
  openReleasedROperationPicker,
  releasedRSessionApp,
  revealCodePreviewText,
  waitFor,
  waitForCodePreview
});

const exerciseReleasedRCloneEditingLifecycle = createReleasedRCloneEditingJourney({
  arrangePackagedProductSidebar,
  disposePackagedSessionPanel,
  previewReleasedRClone,
  recordAcceptanceProgress,
  releasedRCloneFailureSnapshot,
  releasedRCloneMutationRevisionAdvanced,
  releasedRSessionApp,
  waitFor,
  waitForReleasedRCloneState
});

const { releasedRVisibleRows, releasedRFirstVisibleRow } = createReleasedRPageBoundary({ GRID_COLUMN_WINDOW });

const exerciseReleasedRPersistentRowsJourney = createReleasedRPersistentRowsJourney({
  applyReleasedRQuickSort,
  previewReleasedRFilterRows,
  previewReleasedRSortRows,
  recordAcceptanceProgress,
  releasedRFirstVisibleRow,
  releasedRSessionApp,
  waitFor
});

const exerciseReleasedRRowReductionJourney = createReleasedRRowReductionJourney({
  previewReleasedRDropDuplicates,
  previewReleasedRDropMissingRows,
  recordAcceptanceProgress,
  releasedRFirstVisibleRow,
  releasedRSessionApp,
  releasedRVisibleRows,
  waitFor
});

const { assertReleasedRValueOperationsCleanState, recordReleasedRValueOperationCheckpoint } =
  createReleasedRValueOperationState({
    RELEASED_R_SUPPORTED_OPERATIONS,
    recordAcceptanceProgress,
    releasedRSessionApp,
    waitFor
  });

const exerciseReleasedRRepresentativeEditingJourney = createReleasedRRepresentativeEditingJourney({
  RELEASED_R_CUSTOM_CODE,
  RELEASED_R_SUPPORTED_OPERATIONS,
  assertReleasedRRuntimeBinding,
  openReleasedROperationPicker,
  previewReleasedRRename,
  recordAcceptanceProgress,
  releasedRFirstVisibleRow,
  releasedRSessionApp,
  releasedRVisibleRows,
  waitFor
});

const { exerciseReleasedRFormulaJourney, exerciseReleasedRFormatDatetimeJourney } =
  createReleasedRFormulaDatetimeOperations({
    RELEASED_R_SUPPORTED_OPERATIONS,
    openReleasedROperationPicker,
    recordAcceptanceProgress,
    releasedRSessionApp,
    waitFor,
    waitForLocatorText
  });

const releasedRValueOperationDependencies = {
  assertReleasedRValueOperationsCleanState,
  exerciseReleasedRFormulaJourney,
  exerciseReleasedRFormatDatetimeJourney,
  openReleasedROperationPicker,
  previewReleasedRFindReplace,
  recordAcceptanceProgress,
  recordReleasedRValueOperationCheckpoint,
  releasedRSessionApp,
  waitFor,
  waitForLocatorText
} as const;

const exerciseReleasedREditingCoverage = createReleasedREditingCoverage({
  assertReleasedRRuntimeBinding,
  categoricalDependencies: {
    openReleasedROperationPicker,
    reacquireAcknowledgedSessionApp,
    recordAcceptanceProgress,
    releasedRSessionApp,
    waitFor,
    waitForLocatorText,
    QUEUED_RUNTIME_MUTATION_ACCEPTANCE_TIMEOUT_MS,
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS
  },
  disposePackagedSessionPanel,
  exerciseReleasedREditingJourney,
  exerciseReleasedRCategoricalEditingJourney,
  exerciseReleasedRPivotWiderJourney: async (testing, workbench, sessionId) => {
    const app = await releasedRSessionApp(workbench, testing, sessionId, "the focused native R Pivot wider session");
    await exercisePivotWiderJourney(
      app,
      testing,
      sessionId,
      "group",
      "score",
      ["A", "B"],
      (description) => releasedRSessionApp(workbench, testing, sessionId, description),
      (description) => reacquireAcknowledgedSessionApp(workbench, testing, sessionId, description),
      { recordAcceptanceProgress, waitFor }
    );
  },
  exerciseReleasedRRepresentativeEditingJourney,
  recordReleasedRAcceptanceSection
});

async function exerciseReleasedREditingJourney(
  testing: TestApi,
  workbench: Page,
  sessionId: string,
  notebook: vscode.NotebookDocument,
  notebookPath: string,
  outputDirectory: string,
  phase: "jupyter-r" | "jupyter-r-remote",
  screenshotOutput?: string,
  editingCatalog: "clone-lifecycle" | "core-catalog" | "platform-lifecycle" | "value-operations" = "core-catalog"
): Promise<void> {
  recordAcceptanceProgress(`${phase}:editing:${editingCatalog}:open`);
  let app = await releasedRSessionApp(workbench, testing, sessionId, "the editable R session");
  const opened = testing.activeSession();
  assert.ok(opened, "The native R editing journey requires one active session.");
  assert.equal(opened.sessionId, sessionId);
  assert.equal(opened.metadata.backend, "r");
  assert.equal(opened.metadata.rDataframeFlavor, "r.data.frame");
  assert.equal(opened.metadata.mode, "editing");
  assert.deepEqual(opened.metadata.capabilities, {
    editable: true,
    lazy: false,
    cancel: false,
    exportCsv: true,
    exportParquet: true,
    notebookInsert: true,
    filter: true,
    sort: true,
    profile: true,
    columnValues: true,
    find: true,
    supportedOperations: RELEASED_R_SUPPORTED_OPERATIONS
  });
  assert.deepEqual(
    opened.metadata.schema.slice(0, 4).map((column) => column.name),
    ["row_id", "group", "score", "label"]
  );
  assert.equal((await app.locator('[data-session-badge="backend"]').innerText()).trim(), "R · base");
  assert.equal((await app.locator('[data-session-badge="mode"]').innerText()).trim(), "EDITING");
  await app.getByRole("button", { name: "Add step", exact: true }).waitFor({ state: "visible", timeout: 10_000 });
  await app.getByRole("button", { name: "Export", exact: true }).waitFor({ state: "visible", timeout: 10_000 });

  if (editingCatalog === "clone-lifecycle") {
    await exerciseReleasedRCloneEditingLifecycle(testing, workbench, sessionId, phase);
    return;
  }

  if (editingCatalog === "value-operations") {
    await assertReleasedRValueOperationsCleanState(testing, workbench, sessionId, "entry");
  }

  let coreScreenshot: Readonly<{ insertedRCellIndex: number; generatedCode: string }> | undefined;
  if (editingCatalog === "core-catalog" || editingCatalog === "platform-lifecycle") {
    const core = await exerciseReleasedRCoreEditingCatalog(
      {
        testing,
        workbench,
        sessionId,
        notebook,
        notebookPath,
        outputDirectory,
        phase,
        initialApp: app,
        editingCatalog
      },
      {
        GRID_COLUMN_WINDOW,
        QUEUED_RUNTIME_MUTATION_ACCEPTANCE_TIMEOUT_MS,
        WORKBENCH_OPERATION_TIMEOUT_MS,
        applyReleasedRQuickSort,
        assertParquetFile,
        assertReleasedRNotebookCodeInsertion,
        exerciseRealScriptSaveDialog,
        exerciseReleasedRCloneEditingLifecycle,
        exerciseReleasedRFillMissingJourney,
        exerciseReleasedRPersistentRowsJourney,
        exerciseReleasedRRowReductionJourney,
        openReleasedROperationPicker,
        previewReleasedRDrop,
        previewReleasedRRename,
        previewReleasedRSelect,
        previewReleasedRTextLength,
        recordAcceptanceProgress,
        reacquireAcknowledgedSessionApp,
        releasedRSessionApp,
        waitFor
      }
    );
    app = core.app;
    coreScreenshot = core.coreScreenshot;
  }

  if (phase === "jupyter-r" && editingCatalog === "value-operations") {
    await exerciseReleasedRValueOperations(
      { testing, workbench, sessionId, phase, initialApp: app },
      releasedRValueOperationDependencies
    );
  }

  if (phase === "jupyter-r" && editingCatalog === "core-catalog") {
    await exerciseReleasedRGroupByOperation(
      { testing, workbench, sessionId },
      {
        openReleasedROperationPicker,
        recordAcceptanceProgress,
        releasedRSessionApp,
        waitFor,
        waitForLocatorText
      }
    );
  }

  if (phase === "jupyter-r" && editingCatalog === "value-operations") {
    const pivotApp = await releasedRSessionApp(workbench, testing, sessionId, "the native R Pivot longer session");
    await exercisePivotLongerJourney(
      pivotApp,
      testing,
      sessionId,
      ["score", "fractional_score"],
      (description) => releasedRSessionApp(workbench, testing, sessionId, description),
      {
        recordAcceptanceProgress,
        waitFor
      }
    );
    const widerApp = await releasedRSessionApp(workbench, testing, sessionId, "the native R Pivot wider session");
    await exercisePivotWiderJourney(
      widerApp,
      testing,
      sessionId,
      "group",
      "score",
      ["A", "B"],
      (description) => releasedRSessionApp(workbench, testing, sessionId, description),
      (description) => reacquireAcknowledgedSessionApp(workbench, testing, sessionId, description),
      { recordAcceptanceProgress, waitFor }
    );
  }

  // This direct request sequence qualifies the separate remote R transport.
  if (phase === "jupyter-r-remote" && editingCatalog === "core-catalog") {
    await exerciseReleasedRLowercaseOperation({
      testing,
      sessionId,
      phase,
      recordProgress: recordAcceptanceProgress
    });
  }

  if (
    phase === "jupyter-r" &&
    (editingCatalog === "core-catalog" || editingCatalog === "platform-lifecycle") &&
    screenshotOutput
  ) {
    assert.ok(coreScreenshot, "The core R editing catalog must retain its code-insertion screenshot receipt.");
    await captureReleasedJupyterCodeInsertion(
      workbench,
      notebook,
      coreScreenshot.insertedRCellIndex,
      "orders_frame",
      coreScreenshot.generatedCode,
      screenshotOutput,
      {
        languageId: "r",
        scene: "notebook-r-code-insertion",
        progress: "jupyter-r:screenshot:code-insertion"
      }
    );
  }

  if (editingCatalog === "value-operations") {
    await assertReleasedRValueOperationsCleanState(testing, workbench, sessionId, "exit");
  }
}

const captureReleasedRNotebookGroupByDraft = createReleasedREditingMediaCapture({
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

const captureReleasedRJupyterWorkbench = createReleasedRWorkbenchMediaCapture({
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

const exerciseReleasedRNotebookMedia = createReleasedRNotebookMedia({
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

const exerciseReleasedRJupyterExtension = createReleasedRJupyterExtensionJourney({
  RELEASED_JUPYTER_EXTENSION_VERSION,
  RELEASED_JUPYTER_R_KERNEL_CELL,
  RELEASED_JUPYTER_R_SETUP_CELL,
  assertReleasedRPrivateLibrary,
  assertReleasedRRuntimeBinding,
  assertReleasedRSetupVersions,
  bestEffortReleasedJupyterCleanup,
  connectToEditorWorkbench,
  executeReleasedNotebookCell,
  exerciseReleasedRCollapseFrameSessions,
  exerciseReleasedRDocumentJourney,
  exerciseReleasedREditingCoverage,
  exerciseReleasedREditingModeTransition,
  exerciseReleasedRGridJourney,
  exerciseReleasedRKernelLifecycle,
  exerciseReleasedRKernelRestartExtension,
  exerciseReleasedRNativeFrameSessions,
  exerciseReleasedRNativeFramesExtension,
  exerciseReleasedRNotebookMedia,
  exerciseReleasedRVariableDiscovery,
  getLastAcceptanceProgressCheckpoint: () => lastAcceptanceProgressCheckpoint,
  notebookCellOutputText,
  recordAcceptanceProgress,
  recordReleasedRAcceptanceSection,
  registerReleasedRemoteJupyterServer,
  releasedJupyterKernelTarget,
  releasedNotebookJsonResult,
  selectReleasedJupyterKernel
});

const exerciseReleasedPySparkJupyterExtension = createReleasedPySparkJupyterJourney({
  GRID_COLUMN_WINDOW,
  RELEASED_JUPYTER_EXTENSION_VERSION,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  assertExactOpenNotebookDocument,
  assertReleasedJupyterKernelIdentity,
  assertReleasedPySparkPanelAndQueries,
  bestEffortReleasedJupyterCleanup,
  captureReleasedJupyterPySparkLive,
  captureReleasedJupyterPySparkPicker,
  closeReleasedJupyterSessionTabs,
  connectToEditorWorkbench,
  dispatchReleasedJupyterVariableAction,
  disposePackagedSessionPanel,
  executeReleasedNotebookCell,
  getLastAcceptanceProgressCheckpoint: () => lastAcceptanceProgressCheckpoint,
  gridColumnDisplays,
  recordAcceptanceProgress,
  releasedJupyterKernelTarget,
  releasedJupyterSessionTabs,
  releasedNotebookJsonResult,
  restartReleasedJupyterKernelAndWait,
  selectReleasedJupyterKernel,
  showExactReleasedNotebook,
  waitForReleasedJupyterConsent,
  waitForReleasedJupyterTerminalPanelError,
  waitForReleasedVariableSession,
  waitForStableReleasedJupyterSessionCount,
  withBoundedAcceptancePromise
});

async function exercisePackagedGridRangeCopyAcceptance(testing: TestApi, fixture: vscode.Uri): Promise<void> {
  let sourceBytes: Uint8Array | undefined;
  let editorMayBeOpen = false;
  await runPackagedGridRangeCopyLifecycle(
    async () => {
      assert.equal(
        testing.diagnostics().sessionCount,
        0,
        "The focused packaged grid range-copy journey must start without another dataframe session."
      );
      sourceBytes = await vscode.workspace.fs.readFile(fixture);
      const workbench = await connectToEditorWorkbench();
      recordAcceptanceProgress("platform-smoke:grid-range-copy:open");
      editorMayBeOpen = true;
      await withBoundedAcceptancePromise(
        vscode.commands.executeCommand("vscode.openWith", fixture, "openWrangler.viewer", vscode.ViewColumn.One),
        10_000,
        "the focused packaged grid range-copy editor to open"
      );
      await waitForAutomaticDelimitedImport(workbench, testing, fixture, "platform-smoke:grid-range-copy:import");
      const active = testing.activeSession();
      assert.ok(active, "The focused packaged grid range-copy journey must publish one live session.");
      assert.equal(active.metadata.source.uri, fixture.toString());
      assert.deepEqual(active.metadata.shape, {
        rows: PACKAGED_FIRST_USE_ROW_COUNT,
        columns: PACKAGED_SCREENSHOT_COLUMNS.length
      });
      const target = await waitForOpenWranglerGridTarget(workbench, testing, active.metadata.sessionId);
      await exercisePackagedGridRangeCopyJourney({
        frame: target.frame,
        hostClipboard: vscode.env.clipboard,
        platform: process.platform,
        recordProgress: recordAcceptanceProgress
      });
      assertExactBytes(
        await vscode.workspace.fs.readFile(fixture),
        sourceBytes,
        "The packaged grid range-copy journey must not modify its source."
      );
    },
    async () => {
      const failures: unknown[] = [];
      if (editorMayBeOpen) {
        try {
          recordAcceptanceProgress("platform-smoke:grid-range-copy:cleanup");
        } catch (error) {
          failures.push(error);
        }
        try {
          await withBoundedAcceptancePromise(
            vscode.commands.executeCommand("workbench.action.closeAllEditors"),
            10_000,
            "the focused packaged grid range-copy editors to close"
          );
        } catch (error) {
          failures.push(error);
        }
        try {
          await waitFor(
            () => testing.diagnostics().sessionCount === 0 && !testing.runtimeRunning(),
            10_000,
            "the focused packaged grid range-copy session and runtime to terminate"
          );
        } catch (error) {
          failures.push(error);
        }
      }
      if (sourceBytes) {
        try {
          assertExactBytes(
            await vscode.workspace.fs.readFile(fixture),
            sourceBytes,
            "The packaged grid range-copy cleanup must preserve its source."
          );
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) {
        throw new AggregateError(failures, "The packaged grid range-copy journey had multiple cleanup failures.");
      }
    }
  );
}

async function exercisePackagedPlatformSmoke(
  testing: TestApi,
  extension: vscode.Extension<ExtensionApi>,
  fixture: vscode.Uri,
  testPython: string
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
  recordAcceptanceProgress("platform-smoke:trusted-pickle");
  await exercisePackagedTrustedPickleConversion(testing, page, testPython);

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
  const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
  assert.ok(workspace, "The interpolation journey requires the isolated acceptance workspace.");
  await exercisePackagedLinearInterpolationJourney(
    testing,
    page,
    ensurePackagedLinearInterpolationFixture(workspace),
    editorName
  );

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

async function waitForOpenWranglerGridTarget(
  workbench: Page,
  testing: TestApi,
  expectedSessionId: string,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
): Promise<OpenWranglerWebviewTarget> {
  const deadline = Date.now() + OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS;
  do {
    const browser = workbench.context().browser();
    const target = await findCurrentOpenWranglerGridTarget(
      workbench,
      browser,
      testing,
      expectedSessionId,
      expectedRendererSynchronizationReceipt
    );
    if (target) return target;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);

  const { action: reacquiredTarget, diagnostics } = await diagnoseThenReacquireAcceptanceAction({
    timeoutMs: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
    diagnose: async (failureDeadline) => {
      const browser = workbench.context().browser();
      assertOpenWranglerWebviewLifecycle(workbench, browser);
      return openWranglerGridDiagnostics(workbench, browser, expectedSessionId, failureDeadline);
    },
    reacquire: async (failureDeadline) =>
      findCurrentOpenWranglerGridTarget(
        workbench,
        workbench.context().browser(),
        testing,
        expectedSessionId,
        expectedRendererSynchronizationReceipt,
        failureDeadline
      )
  });
  if (reacquiredTarget) return reacquiredTarget;

  assertOpenWranglerWebviewLifecycle(workbench, workbench.context().browser());
  const active = testing.activeSession();
  throw new Error(
    "The editor journey did not expose the expected live Open Wrangler grid. " +
      `State: ${JSON.stringify({
        expectedSessionId,
        activeSession:
          active === undefined
            ? undefined
            : {
                sessionId: active.sessionId,
                sourceLabel: active.metadata.source.label,
                revision: active.metadata.revision
              },
        coordinator: testing.diagnostics(),
        panelHydrated: testing.panelHydrated(expectedSessionId),
        activeTab: activeEditorTabDiagnostic(),
        webviews: diagnostics
      })}`
  );
}

async function findCurrentOpenWranglerGridTarget(
  workbench: Page,
  browser: Browser | null,
  testing: TestApi,
  expectedSessionId: string,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>,
  deadline?: number
): Promise<OpenWranglerWebviewTarget | undefined> {
  assertOpenWranglerWebviewLifecycle(workbench, browser);
  if (deadline !== undefined && Date.now() >= deadline) return undefined;
  for (const target of openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT)) {
    if (deadline !== undefined && Date.now() >= deadline) return undefined;
    if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
    try {
      const app = await exactSessionApp(
        target.frame,
        expectedSessionId,
        expectedRendererSynchronizationReceipt?.syncId
      );
      if (deadline !== undefined && Date.now() >= deadline) return undefined;
      if (!app) continue;
      const grid = app.locator('[data-testid="data-grid-scroller"] [role="grid"]').first();
      if ((await grid.count()) === 0 || !(await grid.isVisible())) continue;
      if (deadline !== undefined && Date.now() >= deadline) return undefined;
      if (
        expectedRendererSynchronizationReceipt &&
        !sameRendererSynchronizationReceipt(
          expectedRendererSynchronizationReceipt,
          testing.panelSynchronizationReceipt(expectedSessionId)
        )
      ) {
        continue;
      }
      return target;
    } catch (error) {
      ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
    }
  }
  return undefined;
}

async function waitForExactSessionWebviewButton(
  workbench: Page,
  testing: TestApi,
  expectedSessionId: string,
  name: string,
  requireEnabled = false,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
): Promise<Locator> {
  return (
    await waitForExactSessionWebviewAction(
      workbench,
      testing,
      expectedSessionId,
      name,
      requireEnabled,
      expectedRendererSynchronizationReceipt
    )
  ).action;
}

async function waitForExactSessionWebviewAction(
  workbench: Page,
  testing: TestApi,
  expectedSessionId: string,
  name: string,
  requireEnabled = false,
  expectedRendererSynchronizationReceipt?: Readonly<{ syncId: string; sessionId: string; revision: number }>
): Promise<{ target: OpenWranglerWebviewTarget; action: Locator }> {
  const deadline = Date.now() + OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS;
  do {
    const browser = workbench.context().browser();
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    for (const target of openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT)) {
      if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
      try {
        const app = await exactSessionApp(
          target.frame,
          expectedSessionId,
          expectedRendererSynchronizationReceipt?.syncId
        );
        if (!app) continue;
        const grid = app.locator('[data-testid="data-grid-scroller"] [role="grid"]').first();
        if ((await grid.count()) === 0 || !(await grid.isVisible())) continue;
        const button = app.getByRole("button", { name, exact: true }).first();
        if ((await button.count()) === 0 || !(await button.isVisible())) continue;
        if (requireEnabled && !(await button.isEnabled())) continue;
        if (
          expectedRendererSynchronizationReceipt &&
          !sameRendererSynchronizationReceipt(
            expectedRendererSynchronizationReceipt,
            testing.panelSynchronizationReceipt(expectedSessionId)
          )
        ) {
          continue;
        }
        return { target, action: button };
      } catch (error) {
        ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);

  const browser = workbench.context().browser();
  assertOpenWranglerWebviewLifecycle(workbench, browser);
  const diagnostics = await openWranglerGridDiagnostics(workbench, browser, expectedSessionId);
  throw new Error(
    `The editor journey did not expose the exact Open Wrangler session ${JSON.stringify(name)} button. ` +
      `State: ${JSON.stringify({
        expectedSessionId,
        requireEnabled,
        expectedRendererSynchronizationReceipt,
        activeSession: testing.activeSession()?.sessionId,
        coordinator: testing.diagnostics(),
        panelHydrated: testing.panelHydrated(expectedSessionId),
        activeTab: activeEditorTabDiagnostic(),
        webviews: diagnostics
      })}`
  );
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
  await testing.updateViewState(sessionId, {
    ...initial.viewState,
    columnWidths: new Map([...initial.viewState.columnWidths, [selectedColumn.id, 287]]),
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
  await dialog.getByLabel("Column", { exact: true }).selectOption(revenue.id);
  await dialog.getByLabel("Method", { exact: true }).selectOption("groupedMedian");
  const groupBy = dialog.getByRole("group", { name: "Group by", exact: true });
  const selectedKeys = groupBy.getByRole("checkbox", { checked: true });
  for (let index = (await selectedKeys.count()) - 1; index >= 0; index -= 1) {
    await selectedKeys.nth(index).uncheck();
  }
  await groupBy.getByRole("checkbox", { name: "market", exact: true }).check();
  await groupBy.getByRole("checkbox", { name: "segment", exact: true }).check();
  await dialog
    .getByText("Filters and sorts in the current view are ignored", { exact: false })
    .waitFor({ state: "visible", timeout: 10_000 });
  await dialog.getByRole("button", { name: "Preview changes", exact: true }).click();
  await waitFor(
    () => {
      const draft = testing.activeSession()?.metadata.draftStep;
      return (
        draft?.kind === "fillMissingValues" &&
        draft.params.column.id === revenue.id &&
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
  const textColumn = dialog.getByLabel("Text column", { exact: true });
  await textColumn.waitFor({ state: "visible", timeout: 10_000 });
  assert.match(
    (await textColumn.locator("option:checked").innerText()).trim(),
    /^market$/u,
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

async function waitForLocatorText(
  locator: Locator,
  predicate: (text: string) => boolean,
  timeoutMs: number,
  expectation: string,
  diagnostics?: (lastText: string) => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastText = "";
  do {
    lastText = await locator.innerText();
    if (predicate(lastText)) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  const state = diagnostics?.(lastText);
  throw new Error(`Timed out waiting for ${expectation}.${state ? ` State: ${state}` : ""}`);
}

async function waitForLocatorCount(
  locator: Locator,
  expectedCount: number,
  timeoutMs: number,
  expectation: string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  do {
    if ((await locator.count()) === expectedCount) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${expectation}; found ${await locator.count()}.`);
}

async function waitForSettledViewState(testing: TestApi, expectation: string): Promise<void> {
  const started = Date.now();
  // The coordinator snapshot can become active before the newly mounted Electron
  // webview reports its browser-quantized physical scroll position. Wait across
  // the webview debounce and a full render quiet period so inspection compares
  // two confirmed UI states rather than racing that initial report.
  const stableForMs = 1_200;
  let previous = "";
  let unchangedSince = started;
  while (Date.now() - started <= 10_000) {
    const active = testing.activeSession();
    const current = active
      ? JSON.stringify({
          ...active.viewState,
          columnWidths: [...active.viewState.columnWidths]
        })
      : "";
    if (current !== previous) {
      previous = current;
      unchangedSince = Date.now();
    } else if (active && Date.now() - unchangedSince >= stableForMs) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${expectation}.`);
}

async function assertOpenWranglerTabBrandIcon(tab: Locator): Promise<void> {
  await tab.waitFor({ state: "visible", timeout: WORKBENCH_OPERATION_TIMEOUT_MS });
  const expectedFileName =
    vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light ||
    vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrastLight
      ? "action-icon-light.svg"
      : "action-icon-dark.svg";
  const iconReferences = await tab.evaluate((root, expectedIcon) => {
    const references: Array<{
      reference: string;
      visible: boolean;
      source: string;
      matchesExpectedIcon: boolean;
      className: string;
    }> = [];
    const browserWindow = root.ownerDocument.defaultView;
    if (!browserWindow) return references;
    for (const element of [root, ...root.querySelectorAll("*")]) {
      const bounds = element.getBoundingClientRect();
      const elementStyle = browserWindow.getComputedStyle(element);
      const elementIsVisible =
        bounds.width > 0 &&
        bounds.height > 0 &&
        elementStyle.display !== "none" &&
        elementStyle.visibility !== "hidden" &&
        Number.parseFloat(elementStyle.opacity || "1") > 0;
      const imageSource = element.tagName.toLowerCase() === "img" ? element.getAttribute("src") : null;
      if (imageSource) {
        references.push({
          reference: imageSource,
          visible: elementIsVisible,
          source: "image",
          matchesExpectedIcon: imageSource.includes(expectedIcon),
          className: element.className
        });
      }
      for (const pseudo of [undefined, "::before", "::after"] as const) {
        const style = browserWindow.getComputedStyle(element, pseudo);
        for (const value of [style.backgroundImage, style.maskImage]) {
          if (value && value !== "none") {
            references.push({
              reference: value,
              visible:
                elementIsVisible &&
                style.display !== "none" &&
                style.visibility !== "hidden" &&
                Number.parseFloat(style.opacity || "1") > 0,
              source: pseudo ?? "element",
              matchesExpectedIcon: value.includes(expectedIcon),
              className: element.className
            });
          }
        }
      }
    }
    return references;
  }, expectedFileName);
  assert.ok(
    iconReferences.some(({ visible, matchesExpectedIcon }) => visible && matchesExpectedIcon),
    `The Open Wrangler custom-editor tab must visibly use ${expectedFileName} for the active theme, not a generic or wrong-theme file glyph. Observed matching references: ${JSON.stringify(iconReferences)}.`
  );
}

interface ContextMenuDiagnostic {
  attempt: number;
  menus: Array<{
    text: string;
    items: Array<{ role: string | null; text: string; ariaLabel: string | null; labelAriaLabel: string | null }>;
  }>;
}

async function openEditorTabContextMenu(
  page: Page,
  tab: Locator,
  requiredActionName?: string
): Promise<{ menu: Locator; action?: Locator }> {
  return openWorkbenchContextMenu(page, tab, requiredActionName, "editor tab");
}

async function openWorkbenchContextMenu(
  page: Page,
  target: Locator,
  requiredActionName: string | undefined,
  surface: string
): Promise<{ menu: Locator; action?: Locator }> {
  const diagnostics: ContextMenuDiagnostic[] = [];
  let lastError: unknown;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await page.keyboard.press("Escape");
    const visibleMenus = page.locator(".context-view.monaco-menu-container:visible");
    await visibleMenus.waitFor({ state: "hidden", timeout: 1_000 }).catch(() => {});
    await target.click({ button: "right" });

    const menu = visibleMenus.last();
    const action = requiredActionName
      ? menu.getByRole("menuitem", { name: requiredActionName, exact: true }).last()
      : undefined;
    try {
      await menu.waitFor({ state: "visible", timeout: 3_000 });
      if (action) await action.waitFor({ state: "visible", timeout: 3_000 });
      // VS Code intentionally attaches a menu item's mouse-up handler after a
      // 100 ms guard so the click that opened the menu cannot also invoke it.
      await page.waitForTimeout(200);
      return { menu, action };
    } catch (error) {
      lastError = error;
      diagnostics.push({ attempt, menus: await inspectVisibleContextMenus(page) });
    }
  }

  throw new Error(
    `The ${surface} context menu did not expose ${
      requiredActionName ? JSON.stringify(requiredActionName) : "a visible HTML menu"
    } after two right-click attempts. Visible menu diagnostics: ${JSON.stringify(diagnostics)}`,
    { cause: lastError }
  );
}

async function inspectVisibleContextMenus(page: Page): Promise<ContextMenuDiagnostic["menus"]> {
  return page.locator(".context-view.monaco-menu-container:visible").evaluateAll((menus) =>
    menus.map((menu) => ({
      text: (menu.textContent ?? "").replace(/\s+/gu, " ").trim(),
      items: Array.from(menu.querySelectorAll('[role^="menuitem"]')).map((item) => {
        const element = item as typeof menu;
        return {
          role: element.getAttribute("role"),
          text: (element.textContent ?? "").replace(/\s+/gu, " ").trim(),
          ariaLabel: element.getAttribute("aria-label"),
          labelAriaLabel: element.querySelector(".action-label")?.getAttribute("aria-label") ?? null
        };
      })
    }))
  );
}

interface CustomEditorFrameDiagnostic {
  page: string;
  frame: string;
  markerCount: number;
  visibleMarkerCount: number;
}

async function waitForThirdPartyCustomEditorWorkbench(
  page: Page,
  activeEditorGroup: Locator,
  fixture: vscode.Uri
): Promise<Locator> {
  const activeTab = activeEditorGroup
    .locator(".tabs-container .tab.active")
    .filter({ hasText: path.basename(fixture.fsPath) })
    .last();
  const titleAction = activeEditorGroup.locator('.editor-actions [aria-label="Open in Open Wrangler"]:visible');
  const deadline = Date.now() + 10_000;
  do {
    const frames = await inspectThirdPartyCustomEditorFrames(page);
    if (
      (await activeTab.isVisible().catch(() => false)) &&
      frames.some((frame) => frame.visibleMarkerCount === 1) &&
      (await titleAction.count()) === 1
    ) {
      return titleAction.first();
    }
    await page.waitForTimeout(50);
  } while (Date.now() < deadline);

  const activeTabs = await page
    .locator(".part.editor .tabs-container .tab.active:visible")
    .allInnerTexts()
    .catch(() => []);
  const visibleEditorLabels = await activeEditorGroup
    .locator("[aria-label]:visible")
    .evaluateAll((elements) => elements.slice(0, 64).map((element) => element.getAttribute("aria-label")))
    .catch(() => []);
  throw new Error(
    `The third-party CSV editor did not become renderer-active before its title action was used. ` +
      `Expected URI: ${JSON.stringify(fixture.toString())}. Active workbench tabs: ${JSON.stringify(activeTabs)}. ` +
      `Visible editor labels: ${JSON.stringify(visibleEditorLabels)}. Webview frames: ${JSON.stringify(await inspectThirdPartyCustomEditorFrames(page))}.`
  );
}

async function inspectThirdPartyCustomEditorFrames(page: Page): Promise<CustomEditorFrameDiagnostic[]> {
  const browser = page.context().browser();
  const pages = browser?.contexts().flatMap((context) => context.pages()) ?? [page];
  const diagnostics = await Promise.all(
    pages.slice(0, 16).flatMap((candidate) =>
      candidate
        .frames()
        .slice(0, 32)
        .map(async (frame) => {
          const markers = frame.locator('[aria-label="Acceptance CSV Editor"]');
          const markerCount = await markers.count().catch(() => 0);
          let visibleMarkerCount = 0;
          for (let index = 0; index < markerCount; index += 1) {
            if (
              await markers
                .nth(index)
                .isVisible()
                .catch(() => false)
            )
              visibleMarkerCount += 1;
          }
          return {
            page: candidate.url(),
            frame: frame.url(),
            markerCount,
            visibleMarkerCount
          };
        })
    )
  );
  return diagnostics.filter((diagnostic) => diagnostic.markerCount > 0);
}

async function waitForAutomaticDelimitedImport(
  page: Page,
  testing: TestApi,
  expectedSource: vscode.Uri,
  checkpointPrefix: string
): Promise<void> {
  recordAcceptanceProgress(`${checkpointPrefix}:automatic-detection`);
  const deadline = Date.now() + SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS;
  do {
    const quickInputs = page.locator(".quick-input-widget:visible");
    const count = await quickInputs.count().catch(() => 0);
    if (count > 0) {
      const labels = await quickInputs
        .allInnerTexts()
        .then((values) => values.slice(0, 8).map((value) => value.replace(/\s+/gu, " ").trim()))
        .catch(() => []);
      throw new Error(
        `Opening ${JSON.stringify(expectedSource.toString())} exposed an initial Quick Input instead of using automatic import detection. Visible Quick Inputs: ${JSON.stringify(labels)}.`
      );
    }
    if (testing.activeSession()?.metadata.source.uri === expectedSource.toString()) {
      recordAcceptanceProgress(`${checkpointPrefix}:automatic-detection-complete`);
      return;
    }
    await page.waitForTimeout(25);
  } while (Date.now() < deadline);
  throw new Error(
    `Automatic import detection did not open ${JSON.stringify(expectedSource.toString())} before the launch deadline.`
  );
}

async function boundedImportOptionDiagnostics(quickInput: Locator): Promise<unknown> {
  try {
    return await withAcceptanceOperationDeadline(
      quickInput.getByRole("option").evaluateAll((options) =>
        options.map((candidate) => ({
          label: candidate.getAttribute("aria-label"),
          className: candidate.getAttribute("class")
        }))
      ),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "import-option diagnostics"
    );
  } catch {
    return "unavailable within the diagnostics deadline";
  }
}

type ImportFocusRelationship = "contains" | "exact";

async function waitForImportNaturalKeyboardFocus(
  target: Locator,
  title: string,
  relationship: ImportFocusRelationship
): Promise<void> {
  const focused = await withAcceptanceOperationDeadline(
    pollAcceptanceCondition(
      () =>
        target.evaluate(
          (element, expectedRelationship) => {
            const activeElement = element.ownerDocument.activeElement;
            return expectedRelationship === "exact" ? element === activeElement : element.contains(activeElement);
          },
          relationship,
          { timeout: IMPORT_FOCUS_PROBE_TIMEOUT_MS }
        ),
      {
        timeoutMs: IMPORT_FOCUS_POLL_TIMEOUT_MS,
        intervalMs: IMPORT_FOCUS_POLL_INTERVAL_MS
      }
    ),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} natural keyboard focus`
  );
  if (focused) return;

  const diagnostics = await boundedImportFocusDiagnostics(target, relationship);
  throw new Error(
    `${title} did not naturally receive keyboard focus within ${IMPORT_FOCUS_POLL_TIMEOUT_MS} ms. ` +
      `Structural focus diagnostics: ${JSON.stringify(diagnostics)}`
  );
}

async function boundedImportFocusDiagnostics(target: Locator, relationship: ImportFocusRelationship): Promise<unknown> {
  try {
    return await withAcceptanceOperationDeadline(
      target.evaluate(
        (element, expectedRelationship) => {
          const activeElement = element.ownerDocument.activeElement;
          return {
            targetConnected: element.isConnected,
            targetOwnsFocus:
              expectedRelationship === "exact" ? element === activeElement : element.contains(activeElement),
            activeElement:
              activeElement === null
                ? null
                : {
                    tagName: activeElement.tagName.slice(0, 32),
                    role: activeElement.getAttribute("role")?.slice(0, 64) ?? null,
                    classTokens: Array.from(activeElement.classList as ArrayLike<string>)
                      .slice(0, 8)
                      .map((token) => token.slice(0, 64))
                  }
          };
        },
        relationship,
        { timeout: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS }
      ),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "import focus diagnostics"
    );
  } catch {
    return "unavailable within the diagnostics deadline";
  }
}

async function waitForImportQuickInput(
  page: Page,
  testing: TestApi,
  expectedSource: vscode.Uri,
  title: string,
  existingSessionId?: string
): Promise<Locator> {
  const quickInput = page.locator(".quick-input-widget:visible").filter({ hasText: title }).last();
  const deadline = Date.now() + 10_000;
  do {
    if (
      await withAcceptanceOperationDeadline(
        quickInput.isVisible(),
        WORKBENCH_OPERATION_TIMEOUT_MS,
        `${title} prompt visibility`
      )
    ) {
      return quickInput;
    }
    const active = testing.activeSession();
    if (active && active.sessionId !== existingSessionId) {
      throw new Error(
        `The import-options action created a dataframe session before the ${JSON.stringify(title)} prompt appeared. ` +
          `Expected source: ${JSON.stringify(expectedSource.fsPath)}. Actual source: ${JSON.stringify(active.metadata.source.path)}.`
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);

  const compactText = (value: string): string => value.replace(/\s+/gu, " ").trim().slice(0, 1_000);
  const diagnostics = await boundedImportPromptDiagnostics(page);
  const hostInput = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  const activeSession = testing.activeSession();
  throw new Error(
    `The ${JSON.stringify(title)} import prompt did not appear after the import-options action. ` +
      `Expected source: ${JSON.stringify(expectedSource.toString())}. ` +
      `Active host input: ${JSON.stringify(describeTabInput(hostInput))}. ` +
      `Active dataframe source: ${JSON.stringify(activeSession?.metadata.source.uri)}. ` +
      `Visible quick inputs: ${JSON.stringify(diagnostics.quickInputs.map(compactText))}. ` +
      `Notifications: ${JSON.stringify(diagnostics.notifications.map(compactText))}. ` +
      `Dialogs: ${JSON.stringify(diagnostics.dialogs.map(compactText))}. ` +
      `Active workbench tabs: ${JSON.stringify(diagnostics.activeTabs.map(compactText))}. ` +
      `Webview frames: ${JSON.stringify(diagnostics.frames)}.`
  );
}

interface ImportPromptDiagnostics {
  quickInputs: string[];
  notifications: string[];
  dialogs: string[];
  activeTabs: string[];
  frames: CustomEditorFrameDiagnostic[] | string;
}

async function boundedImportPromptDiagnostics(page: Page): Promise<ImportPromptDiagnostics> {
  const unavailable: ImportPromptDiagnostics = {
    quickInputs: [],
    notifications: [],
    dialogs: [],
    activeTabs: [],
    frames: "unavailable within the diagnostics deadline"
  };
  try {
    return await withAcceptanceOperationDeadline(
      Promise.all([
        page.locator(".quick-input-widget:visible").allInnerTexts(),
        page
          .locator(
            ".notifications-toasts .notification-toast:visible, .notifications-center .notification-list-item:visible"
          )
          .allInnerTexts(),
        page.locator(".monaco-dialog-box:visible").allInnerTexts(),
        page.locator(".part.editor .tabs-container .tab.active:visible").allInnerTexts(),
        inspectThirdPartyCustomEditorFrames(page)
      ]).then(([quickInputs, notifications, dialogs, activeTabs, frames]) => ({
        quickInputs: quickInputs.slice(0, 8),
        notifications: notifications.slice(0, 8),
        dialogs: dialogs.slice(0, 8),
        activeTabs: activeTabs.slice(0, 8),
        frames
      })),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "import-prompt diagnostics"
    );
  } catch {
    return unavailable;
  }
}

function describeTabInput(input: unknown): unknown {
  if (input instanceof vscode.TabInputText) return { kind: "text", uri: input.uri.toString() };
  if (input instanceof vscode.TabInputTextDiff) {
    return { kind: "textDiff", original: input.original.toString(), modified: input.modified.toString() };
  }
  if (input instanceof vscode.TabInputCustom) {
    return { kind: "custom", viewType: input.viewType, uri: input.uri.toString() };
  }
  return input === undefined ? undefined : { kind: typeof input };
}

let editorWorkbenchPage: Promise<Page> | undefined;

async function connectToEditorWorkbench(): Promise<Page> {
  editorWorkbenchPage ??= connectToEditorWorkbenchOnce();
  return editorWorkbenchPage;
}

async function connectToEditorWorkbenchOnce(): Promise<Page> {
  const cdpPort = Number(process.env.OPEN_WRANGLER_EDITOR_CDP_PORT);
  assert.ok(Number.isInteger(cdpPort) && cdpPort > 0, "Editor workbench interaction requires a CDP port.");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const pages = browser.contexts().flatMap((context) => context.pages());
  for (const page of pages) {
    if ((await page.locator(".monaco-workbench").count()) > 0) return page;
  }
  const workbench = pages.find((page) => page.url().includes("workbench"));
  assert.ok(workbench, "The editor CDP endpoint must expose its workbench page.");
  return workbench;
}

async function waitForVisibleEditorDialog(workbench: Page, text: string): Promise<{ page: Page; dialog: Locator }> {
  const deadline = Date.now() + 10_000;
  do {
    const browser = workbench.context().browser();
    const pages = browser?.contexts().flatMap((context) => context.pages()) ?? [workbench];
    for (const page of pages) {
      const dialog = page.locator(".monaco-dialog-box:visible").filter({ hasText: text }).last();
      if ((await dialog.count()) > 0 && (await dialog.isVisible())) return { page, dialog };
    }
    await workbench.waitForTimeout(50);
  } while (Date.now() < deadline);

  const browser = workbench.context().browser();
  const pages = browser?.contexts().flatMap((context) => context.pages()) ?? [workbench];
  const diagnostics = await Promise.all(
    pages.map(async (page) => ({
      url: page.url(),
      title: await page.title().catch(() => ""),
      dialogs: await page.locator(".monaco-dialog-box:visible").allInnerTexts()
    }))
  );
  throw new Error(
    `Timed out waiting for the real editor dialog containing ${JSON.stringify(text)}: ${JSON.stringify(diagnostics)}`
  );
}

const { exercisePackagedNotebookFlows } = createPackagedNotebookFlows({
  GRID_COLUMN_WINDOW,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  columnReference,
  columnReferenceAt,
  connectToEditorWorkbench,
  disposePackagedSessionPanel,
  exercisePackagedLinkedRendererLiveOpen,
  exercisePackagedRendererProvenance,
  exercisePackagedSameGroupRendererSwitch,
  gridColumnCells,
  gridColumnDisplays,
  recordAcceptanceProgress,
  synchronizedSessionApp,
  waitFor
});

const { seedPersistedPlan, verifyVisiblePersistedReplayAndRecovery, verifyPersistedReplayAndRecovery } =
  createPackagedPersistedReplay({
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
  });

const { exercisePackagedFileInputs } = createPackagedFileInputsJourney({
  GRID_COLUMN_WINDOW,
  SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
  acceptSearchableExcelSheet,
  columnReference,
  connectToEditorWorkbench,
  exerciseLiveImportReconfiguration,
  fileSourceIdentity,
  gridColumnCells,
  gridColumnDisplays,
  isOpenWranglerSessionTab,
  packagedFileOpenDiagnostics,
  recordAcceptanceProgress,
  waitFor,
  waitForOpenWranglerGridTarget,
  withBoundedAcceptancePromise
});

const { exercisePackagedViewingQueries, exerciseWideColumnProjection, exercisePackagedComposedPlan } =
  createPackagedViewingAndComposedPlan({
    DUCKDB_FOREIGN_ENGINE_CONVERSION,
    GRID_COLUMN_WINDOW,
    SESSION_OPEN_ACCEPTANCE_TIMEOUT_MS,
    columnReference,
    connectToEditorWorkbench,
    csvSource,
    disposePackagedSessionPanel,
    exerciseRealScriptSaveDialog,
    packagedFileOpenDiagnostics,
    recordAcceptanceProgress,
    waitFor,
    waitForOpenWranglerGridTarget
  });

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

async function activateNotebookRendererButtonOnce(
  workbench: Page,
  button: NotebookRendererButton,
  immediatelyBeforeClick?: () => void
): Promise<void> {
  const deadline = Date.now() + WORKBENCH_PLAYWRIGHT_TIMEOUT_MS;
  await withAcceptanceOperationDeadline(
    workbench.bringToFront(),
    WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
    "the private editor workbench to come to front"
  );
  const remainingMs = deadline - Date.now();
  if (remainingMs < 1) {
    throw new Error(`Timed out waiting for the notebook renderer action after ${WORKBENCH_PLAYWRIGHT_TIMEOUT_MS} ms.`);
  }
  await activateExactAcceptanceElementOnce(button, remainingMs, immediatelyBeforeClick);
}

function observeNotebookRendererLoad(workbench: Page): NotebookRendererLoadObserver {
  const rendererResponses: number[] = [];
  const rendererRequestFailures: string[] = [];
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const append = (target: string[], value: string): void => {
    if (target.length >= 8) return;
    const normalized = value.replaceAll(/\s+/gu, " ").trim();
    target.push(normalized.slice(0, 512));
  };
  const isRendererRequest = (url: string): boolean => url.includes("notebookRenderer.js");
  const onResponse = (response: Response): void => {
    if (isRendererRequest(response.url()) && rendererResponses.length < 8) {
      rendererResponses.push(response.status());
    }
  };
  const onRequestFailed = (request: Request): void => {
    if (isRendererRequest(request.url())) {
      append(rendererRequestFailures, request.failure()?.errorText ?? "unknown request failure");
    }
  };
  const onPageError = (error: Error): void => {
    append(pageErrors, `${error.name}: ${error.message}`);
  };
  const onConsole = (message: ConsoleMessage): void => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (!/(?:module|notebook|renderer|open\s*wrangler|openwrangler)/iu.test(text)) return;
    append(consoleErrors, text);
  };

  workbench.on("response", onResponse);
  workbench.on("requestfailed", onRequestFailed);
  workbench.on("pageerror", onPageError);
  workbench.on("console", onConsole);
  return {
    snapshot: () => ({
      rendererResponses: [...rendererResponses],
      rendererRequestFailures: [...rendererRequestFailures],
      pageErrors: [...pageErrors],
      consoleErrors: [...consoleErrors]
    }),
    dispose: () => {
      workbench.off("response", onResponse);
      workbench.off("requestfailed", onRequestFailed);
      workbench.off("pageerror", onPageError);
      workbench.off("console", onConsole);
    }
  };
}

async function waitForNotebookRendererButton(
  workbench: Page,
  label: string,
  buttonName = "Open in Open Wrangler"
): Promise<NotebookRendererButton> {
  const deadline = Date.now() + NOTEBOOK_RENDERER_DISCOVERY_TIMEOUT_MS;
  discovery: do {
    const browser = workbench.context().browser();
    assertNotebookRendererLifecycle(workbench, browser);
    const targets = openWranglerWebviewTargets(workbench, browser, NOTEBOOK_RENDERER_TARGET_LIMIT);
    const nestedButtons: NotebookRendererButton[] = [];
    let returnedNestedButton: NotebookRendererButton | undefined;
    try {
      for (const target of targets) {
        if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
        try {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) break discovery;
          const probeTimeoutMs = Math.min(NOTEBOOK_RENDERER_PROBE_TIMEOUT_MS, remainingMs);
          const nested = await resolveNestedNotebookRendererButtonWithDeadline(
            target.frame,
            label,
            buttonName,
            probeTimeoutMs
          );
          if (nested) nestedButtons.push(nested);
        } catch (error) {
          const discoveryExpired = Date.now() >= deadline;
          if (!(discoveryExpired && isNestedNotebookRendererProbeDeadline(error))) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
          }
          if (discoveryExpired) break discovery;
        }
      }
      if (nestedButtons.length === 1) {
        const candidate = nestedButtons[0]!;
        const remainingMs = deadline - Date.now();
        if (remainingMs > 0) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(NOTEBOOK_RENDERER_ACTION_STABLE_MS, remainingMs))
          );
          try {
            const [ready, box] = await Promise.all([
              candidate.evaluate((element) => {
                type RendererActionElement = {
                  readonly isConnected: boolean;
                  readonly disabled?: boolean;
                  getAttribute(name: string): string | null;
                };
                const action = element as RendererActionElement;
                return (
                  action.isConnected && action.disabled !== true && action.getAttribute("aria-disabled") !== "true"
                );
              }),
              candidate.boundingBox()
            ]);
            if (ready && box && box.width > 0 && box.height > 0) {
              returnedNestedButton = candidate;
              return returnedNestedButton;
            }
          } catch (error) {
            ignoreRetiredRendererProbeFailure(
              workbench,
              workbench.context().browser(),
              candidate.page,
              candidate.frame,
              error
            );
          }
        }
      }
    } finally {
      await Promise.allSettled(
        nestedButtons.filter((button) => button !== returnedNestedButton).map((button) => button.dispose())
      );
    }

    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(50, Math.max(0, deadline - Date.now()))));
  } while (Date.now() < deadline);

  const browser = workbench.context().browser();
  assertNotebookRendererLifecycle(workbench, browser);
  const diagnostics = await notebookRendererDiagnostics(workbench, browser, label, buttonName);
  assertNotebookRendererLifecycle(workbench, browser);
  throw new Error(`Timed out waiting for the exact notebook renderer action: ${JSON.stringify(diagnostics)}`);
}

async function waitForNotebookRendererPreviewOnly(workbench: Page, label: string): Promise<void> {
  const removedHint = "Run this cell again to open the current dataframe in Open Wrangler.";
  const deadline = Date.now() + NOTEBOOK_RENDERER_DISCOVERY_TIMEOUT_MS;
  do {
    const browser = workbench.context().browser();
    assertNotebookRendererLifecycle(workbench, browser);
    for (const target of openWranglerWebviewTargets(workbench, browser, NOTEBOOK_RENDERER_TARGET_LIMIT)) {
      if (isRetiredRendererTarget(workbench, target.page, target.frame)) continue;
      try {
        const preview = target.frame.locator("section.openwrangler-notebook").filter({
          hasText: `Open Wrangler preview: ${label}`
        });
        if ((await preview.count()) === 1) {
          const action = preview.getByRole("button", { name: "Open in Open Wrangler", exact: true });
          const previewText = await preview.textContent();
          if ((await action.count()) === 0 && !previewText?.includes(removedHint)) return;
        }

        const nestedMatches = await target.frame.evaluate(
          ({ expectedLabel, forbiddenNote }) => {
            type NestedDocument = NestedElement & { readonly readyState: string };
            type NestedElement = {
              readonly contentDocument?: NestedDocument | null;
              readonly isConnected: boolean;
              readonly textContent: string | null;
              querySelector(selector: string): NestedElement | null;
              querySelectorAll(selector: string): ArrayLike<NestedElement>;
            };
            const outerDocument = (globalThis as unknown as { readonly document: NestedDocument }).document;
            const innerDocument = outerDocument.querySelector("iframe#active-frame")?.contentDocument;
            if (!innerDocument || innerDocument.readyState === "loading") return false;
            const titlePrefix = `Open Wrangler preview: ${expectedLabel} (`;
            const previews = Array.from(innerDocument.querySelectorAll("section.openwrangler-notebook")).filter(
              (section) => (section.querySelector("header > span")?.textContent ?? "").startsWith(titlePrefix)
            );
            if (previews.length !== 1) return false;
            const preview = previews[0]!;
            const openActions = Array.from(preview.querySelectorAll("button")).filter(
              (button) => button.isConnected && (button.textContent ?? "").trim() === "Open in Open Wrangler"
            );
            return openActions.length === 0 && !(preview.textContent ?? "").includes(forbiddenNote);
          },
          { expectedLabel: label, forbiddenNote: removedHint }
        );
        if (nestedMatches) return;
      } catch (error) {
        ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
      }
    }
    await workbench.waitForTimeout(50);
  } while (Date.now() < deadline);

  const browser = workbench.context().browser();
  assertNotebookRendererLifecycle(workbench, browser);
  const diagnostics = await notebookRendererDiagnostics(workbench, browser, label, "Open in Open Wrangler");
  throw new Error(`Timed out waiting for the exact preview-only notebook output: ${JSON.stringify(diagnostics)}`);
}

async function resolveNestedNotebookRendererButtonWithDeadline(
  frame: Frame,
  label: string,
  buttonName: string,
  timeoutMs: number
): Promise<NotebookRendererButton | undefined> {
  const pending = resolveNestedNotebookRendererButton(frame, label, buttonName);
  try {
    return await withAcceptanceOperationDeadline(
      pending,
      timeoutMs,
      "the nested notebook renderer action readiness probe"
    );
  } catch (error) {
    void pending.then((button) => button?.dispose()).catch(() => undefined);
    throw error;
  }
}

async function resolveNestedNotebookRendererButton(
  frame: Frame,
  label: string,
  buttonName: string
): Promise<NotebookRendererButton | undefined> {
  const raw = await frame.evaluateHandle(findExactActiveNotebookRendererButton, {
    expectedLabel: label,
    expectedButtonName: buttonName
  });
  const element = raw.asElement() as ElementHandle<unknown> | null;
  if (!element) {
    await raw.dispose();
    return undefined;
  }
  try {
    const [visible, enabled, box] = await Promise.all([
      element.isVisible(),
      element.isEnabled(),
      element.boundingBox()
    ]);
    if (!visible || !enabled || !box || box.width <= 0 || box.height <= 0) {
      await element.dispose();
      return undefined;
    }
  } catch (error) {
    await element.dispose().catch(() => undefined);
    throw error;
  }
  return {
    page: frame.page(),
    frame,
    scrollIntoViewIfNeeded: (options) => element.scrollIntoViewIfNeeded(options),
    click: (options) => element.click(options),
    boundingBox: () => element.boundingBox(),
    evaluate: <Result>(pageFunction: (candidate: unknown) => Result | Promise<Result>) =>
      element.evaluate(pageFunction),
    dispose: () => element.dispose()
  };
}

function isNestedNotebookRendererProbeDeadline(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.startsWith("Timed out waiting for the nested notebook renderer action readiness probe after ")
  );
}

function assertNotebookRendererLifecycle(workbench: Page, browser: Browser | null): void {
  if (workbench.isClosed()) throw new Error("The editor workbench closed during notebook renderer discovery.");
  if (browser !== null && !browser.isConnected()) {
    throw new Error("The editor CDP browser disconnected during notebook renderer discovery.");
  }
}

async function notebookRendererDiagnostics(
  workbench: Page,
  browser: Browser | null,
  label: string,
  buttonName: string
): Promise<unknown> {
  const targets = openWranglerWebviewTargets(workbench, browser, NOTEBOOK_RENDERER_DIAGNOSTIC_TARGET_LIMIT);
  try {
    const diagnostics = await withAcceptanceOperationDeadline(
      Promise.all(
        targets.map(async (target) => {
          if (isRetiredRendererTarget(workbench, target.page, target.frame)) {
            return rendererTargetDiagnostic(target, { retired: true });
          }
          try {
            const preview = target.frame.locator("section.openwrangler-notebook").filter({
              hasText: `Open Wrangler preview: ${label}`
            });
            const button = preview.getByRole("button", { name: buttonName, exact: true });
            const [
              previewCount,
              buttonCount,
              readyState,
              bodyChildren,
              bodyDescendants,
              alerts,
              tables,
              preformatted,
              moduleScripts,
              selectedOutputMimes,
              notebookBacklayerContainers,
              notebookBacklayerCells,
              notebookBacklayerOutputs,
              notebookBacklayerRenderedOutputs,
              notebookBacklayerRendererErrors,
              selectedOutputGeometry
            ] = await Promise.all([
              preview.count(),
              button.count(),
              target.frame.locator(":root").evaluate((root) => root.ownerDocument.readyState),
              target.frame.locator("body > *").count(),
              target.frame.locator("body *").count(),
              target.frame.locator('[role="alert"]').count(),
              target.frame.locator("table").count(),
              target.frame.locator("pre").count(),
              target.frame.locator('script[type="module"]').count(),
              target.frame.locator(".output-inner-container[output-mime-type]").evaluateAll((elements) =>
                elements
                  .slice(0, 16)
                  .map((element) => element.getAttribute("output-mime-type"))
                  .filter((mime): mime is string => typeof mime === "string")
              ),
              target.frame.locator("#container").count(),
              target.frame.locator(".cell_container").count(),
              target.frame.locator(".output_container").count(),
              target.frame.locator(".output").count(),
              target.frame.locator(".no-renderer-error").count(),
              target.frame.locator(".output-inner-container[output-mime-type]").evaluateAll((elements) =>
                elements.slice(0, 16).map((element) => {
                  const rect = element.getBoundingClientRect();
                  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
                  const mime = element.getAttribute("output-mime-type") ?? "missing";
                  return [
                    mime,
                    Math.round(rect.width),
                    Math.round(rect.height),
                    Math.round(rect.left),
                    Math.round(rect.top),
                    style?.display ?? "unknown",
                    style?.visibility ?? "unknown",
                    element.isConnected ? "connected" : "detached"
                  ].join(":");
                })
              )
            ]);
            const [firstButtonVisible, firstButtonEnabled] =
              buttonCount > 0
                ? await Promise.all([
                    button.first().isVisible(),
                    button.first().isEnabled({ timeout: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS })
                  ])
                : [false, false];
            const nestedGuest = await nestedNotebookRendererDiagnostics(target.frame, label, buttonName);
            return rendererTargetDiagnostic(target, {
              retired: false,
              previewCount,
              buttonCount,
              readyState:
                readyState === "loading" || readyState === "interactive" || readyState === "complete"
                  ? readyState
                  : "unavailable",
              bodyChildren,
              bodyDescendants,
              alerts,
              tables,
              preformatted,
              moduleScripts,
              selectedOutputMimes: selectedOutputMimes.join(","),
              notebookBacklayerContainers,
              notebookBacklayerCells,
              notebookBacklayerOutputs,
              notebookBacklayerRenderedOutputs,
              notebookBacklayerRendererErrors,
              selectedOutputGeometry: selectedOutputGeometry.join(","),
              firstButtonVisible,
              firstButtonEnabled,
              ...nestedGuest
            });
          } catch (error) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
            return rendererTargetDiagnostic(target, { retired: true });
          }
        })
      ),
      WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
      "bounded notebook renderer diagnostics"
    );
    assertNotebookRendererLifecycle(workbench, browser);
    return diagnostics;
  } catch (error) {
    assertNotebookRendererLifecycle(workbench, browser);
    if (error instanceof Error && error.message.startsWith("Timed out waiting for bounded notebook renderer")) {
      return "unavailable within the diagnostics deadline";
    }
    throw error;
  }
}

async function nestedNotebookRendererDiagnostics(
  frame: Frame,
  label: string,
  buttonName: string
): Promise<Record<string, boolean | number | string>> {
  return frame.evaluate(
    ({ expectedLabel, expectedButtonName }) => {
      type Rect = { readonly width: number; readonly height: number };
      type NestedDocument = NestedElement & { readonly readyState: string };
      type NestedElement = {
        readonly contentDocument?: NestedDocument | null;
        readonly isConnected: boolean;
        readonly textContent: string | null;
        getBoundingClientRect(): Rect;
        querySelector(selector: string): NestedElement | null;
        querySelectorAll(selector: string): ArrayLike<NestedElement>;
      };
      const outerDocument = (globalThis as unknown as { readonly document: NestedDocument }).document;
      const activeFrames = Array.from(outerDocument.querySelectorAll("iframe#active-frame"));
      const pendingFrames = Array.from(outerDocument.querySelectorAll("iframe#pending-frame"));
      const innerDocument = activeFrames.length === 1 ? activeFrames[0]?.contentDocument : undefined;
      const empty = {
        nestedActiveFrames: activeFrames.length,
        nestedPendingFrames: pendingFrames.length,
        nestedGuestAccessible: false,
        nestedGuestReadyState: "unavailable",
        nestedContainers: 0,
        nestedCells: 0,
        nestedOutputs: 0,
        nestedRenderedOutputs: 0,
        nestedRendererErrors: 0,
        nestedPreviewCount: 0,
        nestedButtonCount: 0,
        nestedPreviewWidth: 0,
        nestedPreviewHeight: 0,
        nestedButtonWidth: 0,
        nestedButtonHeight: 0
      };
      if (!innerDocument) return empty;

      const titlePrefix = `Open Wrangler preview: ${expectedLabel} (`;
      const previews = Array.from(innerDocument.querySelectorAll("section.openwrangler-notebook")).filter((section) =>
        (section.querySelector("header > span")?.textContent ?? "").startsWith(titlePrefix)
      );
      const buttons = previews.flatMap((section) =>
        Array.from(section.querySelectorAll("button")).filter(
          (button) => button.isConnected && (button.textContent ?? "").trim() === expectedButtonName
        )
      );
      const previewRect = previews.length === 1 ? previews[0]!.getBoundingClientRect() : undefined;
      const buttonRect = buttons.length === 1 ? buttons[0]!.getBoundingClientRect() : undefined;
      return {
        nestedActiveFrames: activeFrames.length,
        nestedPendingFrames: pendingFrames.length,
        nestedGuestAccessible: true,
        nestedGuestReadyState:
          innerDocument.readyState === "loading" ||
          innerDocument.readyState === "interactive" ||
          innerDocument.readyState === "complete"
            ? innerDocument.readyState
            : "unavailable",
        nestedContainers: innerDocument.querySelectorAll("#container").length,
        nestedCells: innerDocument.querySelectorAll(".cell_container").length,
        nestedOutputs: innerDocument.querySelectorAll(".output_container").length,
        nestedRenderedOutputs: innerDocument.querySelectorAll(".output").length,
        nestedRendererErrors: innerDocument.querySelectorAll(".no-renderer-error").length,
        nestedPreviewCount: previews.length,
        nestedButtonCount: buttons.length,
        nestedPreviewWidth: Math.round(previewRect?.width ?? 0),
        nestedPreviewHeight: Math.round(previewRect?.height ?? 0),
        nestedButtonWidth: Math.round(buttonRect?.width ?? 0),
        nestedButtonHeight: Math.round(buttonRect?.height ?? 0)
      };
    },
    { expectedLabel: label, expectedButtonName: buttonName }
  );
}

function releasedNotebookRendererHostDiagnostics(
  notebook: vscode.NotebookDocument,
  cellIndex: number
): Record<string, boolean | number> {
  const mimes = notebook.cellAt(cellIndex).outputs.flatMap((output) => output.items.map((item) => item.mime));
  const displayOrder = vscode.workspace
    .getConfiguration("notebook", notebook.uri)
    .get<unknown[]>("displayOrder", [])
    .filter((item): item is string => typeof item === "string");
  return {
    outputMimeCount: mimes.length,
    customMimeIndex: mimes.indexOf(OPEN_WRANGLER_MIME_V2),
    htmlMimeIndex: mimes.indexOf("text/html"),
    plainMimeIndex: mimes.indexOf("text/plain"),
    displayOrderCount: displayOrder.length,
    customDisplayOrderIndex: displayOrder.indexOf(OPEN_WRANGLER_MIME_V2),
    htmlDisplayOrderIndex: displayOrder.indexOf("text/html"),
    plainDisplayOrderIndex: displayOrder.indexOf("text/plain")
  };
}

async function waitForOpenWranglerWebviewButton(
  workbench: Page,
  name: string,
  requireEnabled = false
): Promise<Locator> {
  return (await waitForOpenWranglerWebviewAction(workbench, name, requireEnabled)).action;
}

interface OpenWranglerWebviewAction {
  target: OpenWranglerWebviewTarget;
  action: Locator;
}

async function waitForOpenWranglerWebviewAction(
  workbench: Page,
  name: string,
  requireEnabled = false
): Promise<OpenWranglerWebviewAction> {
  return waitForReplaceableWebviewAction({
    name,
    requireEnabled,
    discoveryTimeoutMs: OPEN_WRANGLER_WEBVIEW_DISCOVERY_TIMEOUT_MS,
    diagnosticTimeoutMs: WORKBENCH_DIAGNOSTIC_TIMEOUT_MS,
    findCurrent: (deadline) =>
      findCurrentOpenWranglerWebviewAction(workbench, workbench.context().browser(), name, requireEnabled, deadline),
    diagnose: async (failureDeadline) => {
      const browser = workbench.context().browser();
      assertOpenWranglerWebviewLifecycle(workbench, browser);
      return openWranglerWebviewDiagnostics(workbench, browser, name, failureDeadline);
    },
    assertLifecycle: () => assertOpenWranglerWebviewLifecycle(workbench, workbench.context().browser())
  });
}

async function findCurrentOpenWranglerWebviewAction(
  workbench: Page,
  browser: Browser | null,
  name: string,
  requireEnabled: boolean,
  deadline: number
): Promise<OpenWranglerWebviewAction | undefined> {
  return findCurrentWebviewAction({
    name,
    requireEnabled,
    deadline,
    targets: () => openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_TARGET_LIMIT),
    isRetired: (target) => isRetiredRendererTarget(workbench, target.page, target.frame),
    actionForTarget: (target, accessibleName) =>
      target.frame.getByRole("button", { name: accessibleName, exact: true }).first(),
    probe: probeRendererButtonReadiness,
    withinDeadline: withAcceptanceOperationDeadline,
    assertLifecycle: () => assertOpenWranglerWebviewLifecycle(workbench, browser),
    ignoreProbeFailure: (target, error) =>
      ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error)
  });
}

interface OpenWranglerWebviewTarget {
  page: Page;
  frame: Frame;
  pageIndex: number;
  frameIndex: number;
  isWorkbenchPage: boolean;
  isMainFrame: boolean;
  protocol: string;
  isWebview: boolean;
  isOpenWranglerWebview: boolean;
}

function openWranglerWebviewTargets(
  workbench: Page,
  browser: Browser | null,
  limit: number
): OpenWranglerWebviewTarget[] {
  const discovered = browser?.contexts().flatMap((context) => context.pages()) ?? [workbench];
  const pages = [workbench, ...discovered.filter((candidate) => candidate !== workbench && !candidate.isClosed())];
  const uniquePages = pages.filter((candidate, index) => pages.indexOf(candidate) === index);
  const targets: OpenWranglerWebviewTarget[] = [];
  for (const [pageIndex, candidate] of uniquePages.entries()) {
    if (candidate !== workbench && candidate.isClosed()) continue;
    const frames = candidate
      .frames()
      .map((frame, frameIndex) => ({ frame, frameIndex, classification: classifyRendererUrl(frame.url()) }));
    for (const { frame, frameIndex, classification } of frames) {
      targets.push({
        page: candidate,
        frame,
        pageIndex,
        frameIndex,
        isWorkbenchPage: candidate === workbench,
        isMainFrame: frame === candidate.mainFrame(),
        ...classification
      });
    }
  }
  return prioritizeNewestRendererTargets(targets, limit);
}

function assertOpenWranglerWebviewLifecycle(workbench: Page, browser: Browser | null): void {
  if (workbench.isClosed()) throw new Error("The editor workbench closed during Open Wrangler webview discovery.");
  if (browser !== null && !browser.isConnected()) {
    throw new Error("The editor CDP browser disconnected during Open Wrangler webview discovery.");
  }
}

function activeEditorTabDiagnostic(): Record<string, boolean | string> {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const input = tab?.input;
  const constructorName =
    typeof input === "object" && input !== null
      ? (input as { constructor?: { name?: unknown } }).constructor?.name
      : undefined;
  const viewType =
    typeof input === "object" &&
    input !== null &&
    "viewType" in input &&
    typeof (input as { viewType?: unknown }).viewType === "string"
      ? (input as { viewType: string }).viewType
      : "";
  return {
    label: tab?.label ?? "",
    inputType: typeof constructorName === "string" ? constructorName : typeof input,
    viewType,
    isOpenWranglerSession: tab ? isOpenWranglerSessionTab(tab) : false
  };
}

async function openWranglerGridDiagnostics(
  workbench: Page,
  browser: Browser | null,
  expectedSessionId: string,
  deadline?: number
): Promise<unknown> {
  const allTargets = openWranglerWebviewTargets(workbench, browser, Number.MAX_SAFE_INTEGER);
  const targets = allTargets.slice(0, OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT);
  const summary = {
    totalTargets: allTargets.length,
    openWranglerTargets: allTargets.filter((target) => target.isOpenWranglerWebview).length,
    diagnosedTargets: targets.length
  };
  const remainingMs = deadline === undefined ? WORKBENCH_DIAGNOSTIC_TIMEOUT_MS : deadline - Date.now();
  if (remainingMs <= 0) return { ...summary, targets: "unavailable within the diagnostics deadline" };
  try {
    const targetsState = await withAcceptanceOperationDeadline(
      Promise.all(
        targets.map(async (target) => {
          if (isRetiredRendererTarget(workbench, target.page, target.frame)) {
            return rendererTargetDiagnostic(target, { retired: true, attached: false });
          }
          try {
            const apps = target.frame.locator("main.app");
            const sessionIds = (
              await target.frame.locator("main.app[data-session-id]").evaluateAll((elements) =>
                elements
                  .map((element) => element.getAttribute("data-session-id") ?? "")
                  .filter((sessionId) => sessionId.length > 0)
                  .slice(0, 4)
              )
            ).join(",");
            const exactApp = await exactSessionApp(target.frame, expectedSessionId);
            const exactGrid = exactApp?.locator('[data-testid="data-grid-scroller"] [role="grid"]').first();
            const [roots, appCount, gridCount, exactAppVisible, exactGridCount, exactGridVisible] = await Promise.all([
              target.frame.locator("#root").count(),
              apps.count(),
              target.frame.locator('[data-testid="data-grid-scroller"] [role="grid"]').count(),
              exactApp?.isVisible() ?? Promise.resolve(false),
              exactGrid?.count() ?? Promise.resolve(0),
              exactGrid?.isVisible() ?? Promise.resolve(false)
            ]);
            return rendererTargetDiagnostic(target, {
              retired: false,
              attached: !target.frame.isDetached(),
              roots,
              apps: appCount,
              grids: gridCount,
              sessionIds,
              exactAppVisible,
              exactGridCount,
              exactGridVisible
            });
          } catch (error) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
            return rendererTargetDiagnostic(target, { retired: true, attached: false });
          }
        })
      ),
      remainingMs,
      "bounded exact-session Open Wrangler grid diagnostics"
    );
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    return { ...summary, targets: targetsState };
  } catch (error) {
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    if (error instanceof Error && error.message.startsWith("Timed out waiting for bounded exact-session")) {
      return { ...summary, targets: "unavailable within the diagnostics deadline" };
    }
    throw error;
  }
}

async function openWranglerWebviewDiagnostics(
  workbench: Page,
  browser: Browser | null,
  name: string,
  deadline: number
): Promise<unknown> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return "unavailable within the diagnostics deadline";
  const targets = openWranglerWebviewTargets(workbench, browser, OPEN_WRANGLER_WEBVIEW_DIAGNOSTIC_TARGET_LIMIT);
  try {
    const diagnostics = await withAcceptanceOperationDeadline(
      Promise.all(
        targets.map(async (target) => {
          if (isRetiredRendererTarget(workbench, target.page, target.frame)) {
            return rendererTargetDiagnostic(target, { retired: true });
          }
          try {
            const button = target.frame.getByRole("button", { name, exact: true });
            const [readyState, roots, appWorkspaces, contentSecurityPolicies, scripts, buttons] = await Promise.all([
              target.frame.locator(":root").evaluate((root) => root.ownerDocument.readyState),
              target.frame.locator("#root").count(),
              target.frame.locator('[data-testid="app-workspace"]').count(),
              target.frame.locator('meta[http-equiv="Content-Security-Policy"]').count(),
              target.frame.locator("script").count(),
              button.count()
            ]);
            const firstButton = button.first();
            const firstButtonVisible = buttons > 0 ? await firstButton.isVisible() : false;
            const firstButtonEnabled = buttons > 0 ? await firstButton.isEnabled() : false;
            const firstButtonAriaBusy = buttons > 0 ? ((await firstButton.getAttribute("aria-busy")) ?? "") : "";
            return rendererTargetDiagnostic(target, {
              readyState:
                readyState === "loading" || readyState === "interactive" || readyState === "complete"
                  ? readyState
                  : "unavailable",
              roots,
              appWorkspaces,
              contentSecurityPolicies,
              scripts,
              buttons,
              firstButtonVisible,
              firstButtonEnabled,
              firstButtonAriaBusy
            });
          } catch (error) {
            ignoreRetiredRendererProbeFailure(workbench, browser, target.page, target.frame, error);
            return rendererTargetDiagnostic(target, { retired: true });
          }
        })
      ),
      remainingMs,
      "bounded Open Wrangler webview diagnostics"
    );
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    return diagnostics;
  } catch (error) {
    assertOpenWranglerWebviewLifecycle(workbench, browser);
    if (error instanceof Error && error.message.startsWith("Timed out waiting for bounded Open Wrangler")) {
      return "unavailable within the diagnostics deadline";
    }
    throw error;
  }
}

function rendererTargetDiagnostic(
  target: OpenWranglerWebviewTarget,
  detail: Record<string, boolean | number | string>
): Record<string, boolean | number | string> {
  return {
    pageIndex: target.pageIndex,
    frameIndex: target.frameIndex,
    isWorkbenchPage: target.isWorkbenchPage,
    isMainFrame: target.isMainFrame,
    protocol: target.protocol,
    isWebview: target.isWebview,
    isOpenWranglerWebview: target.isOpenWranglerWebview,
    ...detail
  };
}

function fileSourceIdentity(source: SessionSource): Pick<SessionSource, "kind" | "label" | "path" | "uri"> {
  return {
    kind: source.kind,
    label: source.label,
    path: source.path,
    uri: source.uri
  };
}

async function acceptQuickPickOptionWithKeyboard(
  page: Page,
  quickInput: Locator,
  title: string,
  option: string,
  checkpoint?: string,
  waitForPromptToHide = true
): Promise<void> {
  const selected = quickInput.getByRole("option", { name: option }).first();
  await withAcceptanceOperationDeadline(
    selected.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} option ${JSON.stringify(option)} to become visible`
  );
  await waitForImportNaturalKeyboardFocus(quickInput, title, "contains");
  const optionCount = await withAcceptanceOperationDeadline(
    quickInput.getByRole("option").count(),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} option count`
  );
  assert.ok(
    optionCount > 0 && optionCount <= 16,
    `${title} must expose between 1 and 16 bounded options; received ${optionCount}.`
  );

  let selectedIsFocused = false;
  for (let attempt = 0; attempt <= optionCount; attempt += 1) {
    const className =
      (await withAcceptanceOperationDeadline(
        selected.getAttribute("class", { timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
        WORKBENCH_OPERATION_TIMEOUT_MS,
        `${title} option ${JSON.stringify(option)} focus state`
      )) ?? "";
    selectedIsFocused = /(?:^|\s)focused(?:\s|$)/u.test(className);
    if (selectedIsFocused) break;
    if (attempt === optionCount) break;
    await withAcceptanceOperationDeadline(
      page.keyboard.press("ArrowDown"),
      WORKBENCH_OPERATION_TIMEOUT_MS,
      `${title} keyboard navigation to ${JSON.stringify(option)}`
    );
  }

  if (!selectedIsFocused) {
    const visibleOptions = await boundedImportOptionDiagnostics(quickInput);
    throw new Error(
      `${title} did not focus requested option ${JSON.stringify(option)} within ${optionCount} keyboard steps. ` +
        `Visible options: ${JSON.stringify(visibleOptions)}`
    );
  }
  if (checkpoint) recordAcceptanceProgress(`${checkpoint}:focused`);
  if (checkpoint) recordAcceptanceProgress(`${checkpoint}:accept`);
  await withAcceptanceOperationDeadline(
    pressKeyboardKeyPairWithoutTransitionGap(page.keyboard, "Enter"),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${title} option ${JSON.stringify(option)} keyboard acceptance`
  );
  if (waitForPromptToHide) {
    try {
      await withAcceptanceOperationDeadline(
        quickInput.waitFor({ state: "hidden", timeout: 3_000 }),
        WORKBENCH_OPERATION_TIMEOUT_MS,
        `${title} prompt to advance`
      );
    } catch (error) {
      const visibleOptions = await boundedImportOptionDiagnostics(quickInput);
      throw new Error(
        `${title} did not advance after accepting focused option ${JSON.stringify(option)} with Enter. ` +
          `Visible options: ${JSON.stringify(visibleOptions)}`,
        { cause: error }
      );
    }
  }
  if (checkpoint) recordAcceptanceProgress(`${checkpoint}:accepted`);
}

async function acceptSearchableExcelSheet(
  page: Page,
  testing: TestApi,
  expectedSource: vscode.Uri,
  existingSessionId: string,
  sheetName: string
): Promise<void> {
  const sheetPrompt = await waitForImportQuickInput(page, testing, expectedSource, "Excel sheet", existingSessionId);
  const field = sheetPrompt.locator(".quick-input-box input").first();
  await withAcceptanceOperationDeadline(
    field.waitFor({ state: "visible", timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    "the searchable Excel worksheet field to become visible"
  );
  await waitForImportNaturalKeyboardFocus(sheetPrompt, "Excel sheet", "contains");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const fieldOwnsFocus = await field.evaluate((element) => element === element.ownerDocument.activeElement);
    if (fieldOwnsFocus) break;
    await withAcceptanceOperationDeadline(
      page.keyboard.press("Shift+Tab"),
      WORKBENCH_OPERATION_TIMEOUT_MS,
      "keyboard traversal to the Excel worksheet search field"
    );
  }
  await waitForImportNaturalKeyboardFocus(field, "Excel sheet search", "exact");
  await withAcceptanceOperationDeadline(
    page.keyboard.type(sheetName),
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `keyboard entry for the Excel worksheet search ${JSON.stringify(sheetName)}`
  );
  assert.equal(
    await field.inputValue({ timeout: WORKBENCH_PLAYWRIGHT_TIMEOUT_MS }),
    sheetName,
    "The Excel worksheet picker must accept a searchable worksheet query."
  );
  await acceptQuickPickOptionWithKeyboard(page, sheetPrompt, "Excel sheet", sheetName);
}

function packagedFileOpenDiagnostics(
  testing: TestApi,
  expected: {
    sourceLabel: string;
    backend: "polars" | "duckdb" | "pandas";
    shape: { rows: number; columns: number };
  }
): string {
  const active = testing.activeSession();
  const diagnostics = testing.diagnostics();
  return JSON.stringify({
    expected,
    configuredOpenTimeoutMs: getSetting("sessionOpenTimeoutMs", DEFAULT_SESSION_OPEN_TIMEOUT_MS),
    runtimeRunning: testing.runtimeRunning(),
    runtimeGeneration: testing.runtimeGeneration(),
    sessionCount: diagnostics.sessionCount,
    sessions: diagnostics.sessions.map(({ sourceLabel }) => sourceLabel),
    active: active
      ? {
          sourceLabel: active.metadata.source.label,
          backend: active.metadata.backend,
          shape: active.metadata.shape
        }
      : undefined
  });
}

async function exerciseRuntimeSelectionCommands(testing: TestApi, fixture: vscode.Uri, python: string): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "openwrangler-runtime-selection-"));
  const invocationLog = path.join(directory, "python-invocations.log");
  const isolatedPython = createDependencyIsolatedPython(directory, python, invocationLog);
  const config = vscode.workspace.getConfiguration("openWrangler");
  const originalWorkspacePythonPath = config.inspect<string>("pythonPath")?.workspaceValue;
  const lossySource = {
    ...csvSource(fixture),
    importOptions: {
      delimiter: ",",
      encoding: "utf8-lossy",
      quoteChar: '"',
      hasHeader: true
    }
  } as const;
  const legacySource = {
    kind: "file",
    label: "legacy.xls",
    path: path.join(directory, "legacy.xls"),
    importOptions: { sheetIndex: 0 }
  } as const;
  const polarsRequirementList = requiredDependencies("polars", csvSource(fixture))
    .map((dependency) => dependency.installSpec)
    .join(", ");
  const duckdbRequirementList = requiredDependencies("duckdb", csvSource(fixture))
    .map((dependency) => dependency.installSpec)
    .join(", ");
  const lossyRequirement = requiredDependencies("pandas", lossySource)[0].installSpec;
  const legacyRequirements = requiredDependencies("pandas", legacySource).map((dependency) => dependency.installSpec);
  const legacyRequirementList = legacyRequirements.join(", ");

  try {
    assert.equal(await vscode.commands.executeCommand("openWrangler.changeRuntime", isolatedPython), isolatedPython);
    assert.equal(config.inspect<string>("pythonPath")?.workspaceValue, isolatedPython);

    const rejected = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: csvSource(fixture),
      backend: "polars",
      pageSize: 20,
      mode: "viewing"
    });
    assert.equal(rejected.kind, "error");
    if (rejected.kind === "error") {
      assert.equal(rejected.code, "missing_dependencies");
      assert.ok(
        rejected.message.includes(
          `cannot open this source with Polars. Missing or incompatible packages: ${polarsRequirementList}.`
        )
      );
      assert.ok(rejected.message.includes(isolatedPython));
      assert.match(rejected.detail ?? "", /Install Runtime Dependencies/);
    }
    const rejectedDuckDB = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: csvSource(fixture),
      backend: "duckdb",
      pageSize: 20,
      mode: "viewing"
    });
    assert.equal(rejectedDuckDB.kind, "error");
    if (rejectedDuckDB.kind === "error") {
      assert.equal(rejectedDuckDB.code, "missing_dependencies");
      assert.ok(
        rejectedDuckDB.message.includes(
          `cannot open this source with DuckDB. Missing or incompatible packages: ${duckdbRequirementList}.`
        )
      );
      assert.match(rejectedDuckDB.detail ?? "", /Install Runtime Dependencies/);
    }
    const rejectedLossyUtf8 = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: lossySource,
      pageSize: 20,
      mode: "viewing"
    });
    assert.equal(rejectedLossyUtf8.kind, "error");
    if (rejectedLossyUtf8.kind === "error") {
      assert.equal(rejectedLossyUtf8.code, "missing_dependencies");
      assert.ok(
        rejectedLossyUtf8.message.includes(
          `cannot open this source with Pandas. Missing or incompatible packages: ${lossyRequirement}.`
        )
      );
      assert.doesNotMatch(rejectedLossyUtf8.message, /polars|duckdb/iu);
      assert.match(rejectedLossyUtf8.detail ?? "", /Install Runtime Dependencies/);
    }
    const rejectedLegacyExcel = await testing.request({
      kind: "openSession",
      ...GRID_COLUMN_WINDOW,
      source: legacySource,
      backend: "pandas",
      pageSize: 20,
      mode: "viewing"
    });
    assert.equal(rejectedLegacyExcel.kind, "error");
    if (rejectedLegacyExcel.kind === "error") {
      assert.equal(rejectedLegacyExcel.code, "missing_dependencies");
      assert.ok(
        rejectedLegacyExcel.message.includes(
          `cannot open this source with Pandas. Missing or incompatible packages: ${legacyRequirementList}.`
        )
      );
      assert.doesNotMatch(rejectedLegacyExcel.message, /openpyxl/);
      assert.match(rejectedLegacyExcel.detail ?? "", /Install Runtime Dependencies/);
    }
    assert.equal(testing.runtimeRunning(), false, "Missing dependencies must fail before runtime startup.");
    const invocationsBeforeDecline = readFileSync(invocationLog, "utf8");
    const generationBeforeDecline = testing.runtimeGeneration();
    if (process.env.OPEN_WRANGLER_EDITOR_CDP_PORT) {
      const page = await connectToEditorWorkbench();
      const commandOutcome = vscode.commands
        .executeCommand<boolean>("openWrangler.installRuntimeDependencies", true)
        .then(
          (value) => ({ status: "fulfilled" as const, value }),
          (error: unknown) => ({ status: "rejected" as const, error })
        );
      const earlyOutcome = await Promise.race([
        commandOutcome.then((outcome) => ({ kind: "settled" as const, outcome })),
        new Promise<{ kind: "pending" }>((resolve) => setTimeout(() => resolve({ kind: "pending" }), 500))
      ]);
      assert.equal(
        earlyOutcome.kind,
        "pending",
        `The public dependency command must wait for its real modal, not settle from a caller argument: ${JSON.stringify(earlyOutcome)}`
      );
      const { page: confirmationPage, dialog: confirmation } = await waitForVisibleEditorDialog(
        page,
        `Install ${legacyRequirementList}`
      );
      try {
        await confirmationPage.bringToFront();
        const confirmationMessage = await confirmation.locator(".dialog-message-text").innerText();
        const confirmationDetail = await confirmation.locator(".dialog-message-detail").innerText();
        assert.equal(
          confirmationMessage,
          `Install ${legacyRequirementList} into ${isolatedPython}?`,
          "The real dependency confirmation must identify the exact requirements and interpreter."
        );
        assert.equal(confirmationDetail, "Open Wrangler never installs packages without this confirmation.");
        assert.equal(
          await confirmation.getByRole("button", { name: "Install", exact: true }).count(),
          1,
          "The dependency modal must expose exactly one affirmative Install action."
        );
        await confirmationPage.keyboard.press("Escape");
        await confirmation.waitFor({ state: "hidden", timeout: 10_000 });
        const outcome = await commandOutcome;
        if (outcome.status === "rejected") throw outcome.error;
        assert.equal(
          outcome.value,
          false,
          "A hostile truthy command argument must not bypass the real dependency confirmation."
        );
      } finally {
        if (await confirmation.isVisible().catch(() => false)) {
          await confirmationPage.bringToFront();
          await confirmationPage.keyboard.press("Escape");
          await confirmation.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});
        }
      }
    } else {
      assert.equal(
        await testing.declineRuntimeDependencyInstallation(),
        false,
        "The gated non-UI test path must decline without installing dependencies."
      );
    }
    assert.equal(
      readFileSync(invocationLog, "utf8"),
      invocationsBeforeDecline,
      "Declining dependency installation must not invoke the selected Python environment."
    );
    assert.equal(
      testing.runtimeGeneration(),
      generationBeforeDecline,
      "Declining dependency installation must not restart the runtime."
    );
    assert.equal(testing.runtimeRunning(), false, "Declining dependency installation must not start the runtime.");
    assert.equal(config.inspect<string>("pythonPath")?.workspaceValue, isolatedPython);

    assert.equal(await vscode.commands.executeCommand("openWrangler.clearRuntime"), true);
    assert.equal(config.inspect<string>("pythonPath")?.workspaceValue, undefined);
    assert.equal(getSetting("pythonPath", ""), python, "Clearing the workspace override must reveal the fallback.");
  } finally {
    try {
      await config.update("pythonPath", originalWorkspacePythonPath, vscode.ConfigurationTarget.Workspace);
    } finally {
      cleanupAcceptanceTemporaryDirectory(directory);
    }
  }
}

type DependencyGuardCleanupLeg = "guard" | "parent";

function dependencyGuardCleanupOrder(authorized: boolean): readonly DependencyGuardCleanupLeg[] {
  return authorized ? ["guard", "parent"] : ["parent", "guard"];
}

const exerciseDependencyMutationRecovery = createDependencyMutationRecoveryJourney({
  DEPENDENCY_GUARD_HOSTILE_TOKEN,
  GRID_COLUMN_WINDOW,
  WORKBENCH_OPERATION_TIMEOUT_MS,
  WORKBENCH_PLAYWRIGHT_TIMEOUT_MS,
  assertDependencyRecoveryDialog,
  connectToEditorWorkbench,
  crashAcceptanceGuardParent,
  csvSource,
  dependencyGuardCleanupOrder,
  settleOrphanedAcceptanceGuard,
  waitFor,
  waitForAcceptanceGuardRelease,
  waitForVisibleEditorDialog
});

async function assertDependencyRecoveryDialog(dialog: Locator, executable: string): Promise<void> {
  assert.equal(
    await dialog.locator(".dialog-message-text").innerText(),
    `Revalidate runtime dependencies in ${executable}?`
  );
  assert.equal(
    await dialog.locator(".dialog-message-detail").innerText(),
    "Open Wrangler found an interrupted dependency change. Revalidation waits for any package writer to exit, imports and version-checks the recorded dependencies, and clears the retained recovery marker only if every check succeeds. It does not install, remove, or overwrite packages."
  );
  assert.equal(
    await dialog.getByRole("button", { name: "Revalidate", exact: true }).count(),
    1,
    "The dependency-recovery modal must expose exactly one affirmative Revalidate action."
  );
}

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

function excelDependencyInstallDiagnostics(
  testing: TestApi,
  expectedSourcePath: string,
  expectedExecutable: string,
  markerExists: boolean,
  invocationExists: boolean
): string {
  const active = testing.activeSession();
  const response = testing.panelOpenResponse();
  const runtimeEnvironment = testing.runtimeEnvironment();
  return JSON.stringify({
    active:
      active === undefined
        ? null
        : {
            backend: active.metadata.backend,
            shape: active.metadata.shape,
            sourceMatches: active.metadata.source.path === expectedSourcePath
          },
    coordinator: testing.diagnostics(),
    invocationExists,
    markerExists,
    response:
      response === undefined
        ? null
        : response.kind === "sessionOpened"
          ? {
              backend: response.metadata.backend,
              kind: response.kind,
              shape: response.metadata.shape,
              sourceMatches: response.metadata.source.path === expectedSourcePath
            }
          : response.kind === "error"
            ? { code: response.code, kind: response.kind, recoverable: response.recoverable }
            : { kind: response.kind },
    runtimeEnvironment:
      runtimeEnvironment === undefined
        ? null
        : {
            executableMatches: sameAcceptanceExecutable(runtimeEnvironment.executable, expectedExecutable),
            source: runtimeEnvironment.source,
            version: runtimeEnvironment.version
          },
    runtimeRunning: testing.runtimeRunning()
  });
}

const PINNED_REAL_PYTHON_EXTENSION_VERSION = "2026.4.0";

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

async function settleOrphanedAcceptanceGuard(fixture: DependencyGuardRecoveryFixture, pid: number): Promise<void> {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  createAcceptanceSignalExclusively(fixture.pipRelease, "release\n");
  if (existsSync(fixture.pipStarted) && !existsSync(fixture.pipCompleted)) {
    await waitFor(
      () => existsSync(fixture.pipCompleted),
      WORKBENCH_OPERATION_TIMEOUT_MS,
      `the exact orphaned dependency guard ${pid} to finish its guarded writer during cleanup`
    );
  }
  await waitForAcceptanceGuardRelease(
    fixture,
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `the exact orphaned dependency guard ${pid} to release its environment during cleanup`
  );
}

async function waitForAcceptanceGuardRelease(
  fixture: DependencyGuardRecoveryFixture,
  timeoutMs: number,
  expectation: string
): Promise<Record<string, unknown>> {
  let releasedStatus: Record<string, unknown> | undefined;
  await waitFor(
    () => {
      try {
        const status = readAcceptanceGuardStatus(fixture);
        const released =
          status.protocol === DEPENDENCY_GUARD_PROTOCOL &&
          status.kind === "status" &&
          ((status.state === "dirty" && status.token === DEPENDENCY_GUARD_ACCEPTANCE_TOKEN) ||
            (status.state === "clean" && status.token === null));
        if (released) releasedStatus = status;
        return released;
      } catch {
        return false;
      }
    },
    timeoutMs,
    expectation
  );
  assert.ok(releasedStatus, "Dependency-guard release polling completed without an exact status.");
  return releasedStatus;
}

async function crashAcceptanceGuardParent(
  process: AcceptanceGuardProcess,
  crashFrame: string,
  description: string
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  if (!process.closed) {
    assert.ok(
      process.parentPid !== undefined && process.parentPid > 0,
      `${description} cannot be crashed before its exact Python PID is published.`
    );
    assert.ok(
      !process.child.stdin.destroyed && process.child.stdin.writable,
      `${description} no longer owns a writable crash channel.`
    );
    process.child.stdin.end(Buffer.from(crashFrame, "ascii"));
  }
  const result = await withAcceptanceOperationDeadline(
    process.exit,
    WORKBENCH_OPERATION_TIMEOUT_MS,
    `${description} to close`
  );
  const failureDetail = result.stderr.trim() ? ` stderr=${JSON.stringify(result.stderr.trim())}` : "";
  assert.equal(
    result.code,
    DEPENDENCY_GUARD_PARENT_CRASH_EXIT_CODE,
    `${description} did not exit through its exact crash frame.${failureDetail}`
  );
  assert.equal(result.signal, null, `${description} was terminated by an unexpected signal.`);
  return result;
}

async function exerciseRealScriptSaveDialog(
  page: Page,
  hostileDestination: vscode.Uri,
  destination: string,
  options: Readonly<{ language: "Python" | "R"; defaultSuffix: ".clean.py" | ".clean.R" }> = {
    language: "Python",
    defaultSuffix: ".clean.py"
  }
): Promise<void> {
  const commandOutcome = vscode.commands.executeCommand<boolean>("openWrangler.exportCode", hostileDestination);
  const earlyOutcome = await Promise.race([
    commandOutcome.then((value) => ({ kind: "settled" as const, value })),
    new Promise<{ kind: "pending" }>((resolve) => setTimeout(() => resolve({ kind: "pending" }), 500))
  ]);
  assert.equal(
    earlyOutcome.kind,
    "pending",
    `A caller-provided export URI must not bypass the real Save dialog: ${JSON.stringify(earlyOutcome)}`
  );
  const dialog = page
    .locator(".quick-input-widget:visible")
    .filter({ hasText: `Export Open Wrangler ${options.language} Code` })
    .last();
  await dialog.waitFor({ state: "visible", timeout: 10_000 });
  const input = dialog.locator(".quick-input-box input").first();
  await input.waitFor({ state: "visible", timeout: 10_000 });
  assert.match(
    await input.inputValue(),
    new RegExp(`${options.defaultSuffix.replaceAll(".", "\\.")}$`, "u"),
    "The hostile command argument must not become the default URI."
  );

  await input.fill(path.resolve(destination));
  await input.press("Enter");
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(await commandOutcome, true, "The real Save dialog must commit the selected script destination.");

  const cancelledDestination = `${destination}.cancelled${path.extname(options.defaultSuffix)}`;
  const cancelledOutcome = vscode.commands.executeCommand<boolean>("openWrangler.exportCode");
  await dialog.waitFor({ state: "visible", timeout: 10_000 });
  await input.fill(path.resolve(cancelledDestination));
  await input.press("Escape");
  await dialog.waitFor({ state: "hidden", timeout: 10_000 });
  assert.equal(await cancelledOutcome, false, "Cancelling the real Save dialog must not export code.");
  assert.equal(existsSync(cancelledDestination), false, "Save-dialog cancellation must not create a script.");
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

function semicolonCsvSource(uri: vscode.Uri): SessionSource {
  return {
    kind: "file",
    label: path.basename(uri.fsPath),
    path: uri.fsPath,
    uri: uri.toString(),
    importOptions: { delimiter: ";", encoding: "utf-8", quoteChar: '"', hasHeader: true }
  };
}

function tsvSource(uri: vscode.Uri): SessionSource {
  return {
    kind: "file",
    label: path.basename(uri.fsPath),
    path: uri.fsPath,
    uri: uri.toString(),
    importOptions: { delimiter: "\t", encoding: "utf-8", quoteChar: '"', hasHeader: true }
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

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  expectation: string,
  diagnostics?: () => string | Promise<string>
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      const failure = new Error(`Timed out waiting for ${expectation}.`);
      if (diagnostics) {
        try {
          failure.message += ` Last state: ${await diagnostics()}.`;
        } catch {
          // Failure diagnostics must not replace the original wait error.
        }
      }
      throw failure;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
