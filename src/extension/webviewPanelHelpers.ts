import * as vscode from "vscode";
import type {
  DataBackend,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionMetadata,
  SessionMode,
  SessionSource,
  TransformStep
} from "../shared/protocol";
import { engineLabel, isFileDatasetSource, isReadOnlySource, isRemoteSource } from "../shared/protocol";
import type { SessionRecoveryContext } from "../shared/sessionRecovery";
import { operationByKind, type FileEngine } from "../shared/operations";
import type { BridgeRequestOptions, FileReconfigurationOptions, SavedFileWork } from "./dataBridge";
import { readWebviewBootstrapSettings, type WebviewBootstrapSettings } from "./configuration";
import { escapeHtml } from "./escapeHtml";
import { normalizedFileExtension } from "./files/fileExtensions";

export const PANEL_RUNTIME_CLEANUP_TIMEOUT_MS = 2_000;

/** What switching this tab to one engine would do with its cleaning work. */
export interface EngineSwitch {
  readonly engine: FileEngine;
  readonly current: boolean;
  readonly saved: SavedFileWork | undefined;
  /** Applied steps before the first one the engine cannot replay. */
  readonly portableSteps: number;
  /** The first applied step, or the draft, that the engine cannot replay. */
  readonly blocked: TransformStep | undefined;
}

export function fileEngine(metadata: SessionMetadata): FileEngine | undefined {
  const { backend, rLibrary } = metadata;
  if (backend === "r") return { backend, rLibrary: rLibrary ?? "base" };
  return backend === "pandas" || backend === "polars" || backend === "duckdb" ? { backend } : undefined;
}

export function sameEngine(left: FileEngine, right: FileEngine): boolean {
  return left.backend === right.backend && (left.backend !== "r" || left.rLibrary === right.rLibrary);
}

function countText(count: number, noun: string): string {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

function stepsText(count: number): string {
  return count === 1 ? "step" : countText(count, "step");
}

function workText(steps: number, draft: boolean): string {
  return [steps > 0 ? countText(steps, "applied step") : undefined, draft ? "a draft" : undefined]
    .filter((part): part is string => part !== undefined)
    .join(" and ");
}

/** Applying a draft keeps its step ID, so saved work that this tab has built on is a prefix of the tab's work. */
export function tabContainsSavedWork(metadata: SessionMetadata, saved: SavedFileWork): boolean {
  const { draftStep } = saved;
  return (
    saved.steps.every((step, index) => metadata.steps[index]?.id === step.id) &&
    (draftStep === undefined ||
      draftStep.id === metadata.steps[saved.steps.length]?.id ||
      (saved.steps.length === metadata.steps.length && draftStep.id === metadata.draftStep?.id))
  );
}

/** Edit latest keeps a step's ID, so restoring saved work over this tab needs every tab step to match a saved one. */
export function savedWorkContainsTab(metadata: SessionMetadata, saved: SavedFileWork): boolean {
  const same = (step: TransformStep, other: TransformStep | undefined) =>
    other !== undefined && stepSignature(step) === stepSignature(other);
  const { steps, draftStep } = metadata;
  return (
    steps.every((step, index) => same(step, saved.steps[index])) &&
    (draftStep === undefined ||
      same(draftStep, saved.steps[steps.length]) ||
      (steps.length === saved.steps.length && same(draftStep, saved.draftStep)))
  );
}

const sourceColumnId = /^(?:c:source:|r:c:)(0|[1-9][0-9]*)$/u;

/** Python engines name a file's source columns `c:source:N` and R `r:c:N`, so source references compare by position. */
function stepSignature(value: unknown, key?: string): string {
  if (Array.isArray(value)) return `[${value.map((item) => stepSignature(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${fields.map(([name, field]) => `${JSON.stringify(name)}:${stepSignature(field, name)}`).join(",")}}`;
  }
  return JSON.stringify(key === "id" && typeof value === "string" ? value.replace(sourceColumnId, "source:$1") : value);
}

export function engineSwitchDescription(metadata: SessionMetadata, target: EngineSwitch): string | undefined {
  if (target.current) return "Current";
  const { saved, blocked } = target;
  const otherSaved = saved && !tabContainsSavedWork(metadata, saved) ? saved : undefined;
  if (otherSaved && savedWorkContainsTab(metadata, otherSaved))
    return `Restores ${workText(otherSaved.steps.length, otherSaved.draftStep !== undefined)}`;
  if (blocked) return `${operationByKind(blocked.kind).title} can't move`;
  if (otherSaved) return "Has other saved work";
  const hasWork = metadata.steps.length > 0 || metadata.draftStep !== undefined;
  return hasWork ? `Replays ${workText(metadata.steps.length, metadata.draftStep !== undefined)}` : undefined;
}

function blockedReason(step: TransformStep, from: FileEngine): string {
  const title = operationByKind(step.kind).title;
  switch (step.kind) {
    case "customCode":
      return `${title} is written for ${from.backend === "r" ? "R" : engineLabel(from.backend)} dataframes.`;
    case "sqlQuery":
      return `${title} is written for ${from.backend === "duckdb" ? "DuckDB" : "Polars"} SQL.`;
    case "extractStructFields":
      return `${title} needs Python · Polars, Python · DuckDB or R.`;
    case "explodeList":
      return `${title} needs Python · Polars or R.`;
    default:
      return `${title} can't run with the selected engine.`;
  }
}

/**
 * Asks only when the switch would lose work: the target has saved work that differs from this tab's, or a step cannot
 * replay there. The source engine keeps its own saved work either way.
 */
export async function chooseEngineSwitchPlan(
  metadata: SessionMetadata,
  from: FileEngine,
  target: EngineSwitch
): Promise<FileReconfigurationOptions["plan"] | undefined> {
  const hasDraft = metadata.draftStep !== undefined;
  const conflicting = target.saved && !tabContainsSavedWork(metadata, target.saved) ? target.saved : undefined;
  const { blocked } = target;
  if (!conflicting && !blocked) return "current";
  if (conflicting && savedWorkContainsTab(metadata, conflicting)) return "saved";

  const toLabel = engineLabel(target.engine.backend, target.engine.rLibrary);
  const restoresSource = `Switching back to ${engineLabel(from.backend, from.rLibrary)} restores this tab's work.`;
  const draftOnly = target.portableSteps === metadata.steps.length;
  const keep = draftOnly
    ? { label: "Switch without the draft", plan: { steps: target.portableSteps } }
    : target.portableSteps > 0
      ? { label: `Replay the first ${stepsText(target.portableSteps)}`, plan: { steps: target.portableSteps } }
      : undefined;
  if (!conflicting && blocked) {
    const fresh = "Start without steps";
    const choices = draftOnly
      ? metadata.steps.length > 0
        ? "The applied steps can move without the draft."
        : `${toLabel} can start without the draft.`
      : keep
        ? `You can replay the ${stepsText(target.portableSteps)} before it or start without steps.`
        : `${toLabel} can start without steps.`;
    const choice = await vscode.window.showWarningMessage(
      `${operationByKind(blocked.kind).title} can't run with ${toLabel}`,
      { modal: true, detail: `${blockedReason(blocked, from)} ${choices} ${restoresSource}` },
      ...(keep ? [keep.label] : []),
      ...(draftOnly ? [] : [fresh])
    );
    if (keep && choice === keep.label) return keep.plan;
    return choice === fresh ? { steps: 0 } : undefined;
  }
  if (!conflicting) return "current";
  const restore = "Restore saved work";
  const carry = blocked ? keep : { label: "Use this tab's work", plan: "current" as const };
  const choice = await vscode.window.showWarningMessage(
    `${toLabel} has other saved work for this file`,
    {
      modal: true,
      detail: [
        `It has ${workText(conflicting.steps.length, conflicting.draftStep !== undefined)}.`,
        `This tab has ${workText(metadata.steps.length, hasDraft)}.`,
        ...(blocked ? [blockedReason(blocked, from)] : []),
        restoresSource
      ].join(" ")
    },
    restore,
    ...(carry ? [carry.label] : [])
  );
  if (choice === restore) return "saved";
  return carry && choice === carry.label ? carry.plan : undefined;
}

/** A live R dataframe replays its steps in the user's R session, where Custom Code may have side effects. */
export async function confirmCustomCodeRerun(
  metadata: SessionMetadata,
  plan: NonNullable<FileReconfigurationOptions["plan"]>,
  target: FileEngine
): Promise<boolean> {
  const replayed =
    typeof plan === "object"
      ? metadata.steps.slice(0, plan.steps)
      : [...metadata.steps, ...(metadata.draftStep ? [metadata.draftStep] : [])];
  if (!replayed.some((step) => step.kind === "customCode")) return true;
  const toLabel = engineLabel(target.backend, target.rLibrary);
  const confirm = `Switch to ${toLabel}`;
  const choice = await vscode.window.showWarningMessage(
    `Run Custom Code again to switch to ${toLabel}?`,
    {
      modal: true,
      detail:
        "The switch replays this tab's steps from the dataframe it opened. Custom Code runs again in the R session and may have side effects."
    },
    confirm
  );
  return choice === confirm;
}

export function fetchGridBlockSize(
  backend?: DataBackend,
  settings = readWebviewBootstrapSettings()
): { pageSize: number; columnLimit: number } {
  const columnLimit = settings.fetchColumnBlockSize;
  const transportRowLimit = Math.floor(100_000 / columnLimit);
  const pageSize = Math.min(settings.fetchBlockSize, transportRowLimit);
  return {
    pageSize: backend === "r" ? Math.min(pageSize, 1_000) : pageSize,
    columnLimit
  };
}

export function serializeBootstrapAttributes(
  settings: WebviewBootstrapSettings & { readonly canChangeImportOptions: boolean }
): string {
  return [
    ["data-fetch-block-size", settings.fetchBlockSize],
    ["data-fetch-column-block-size", settings.fetchColumnBlockSize],
    ["data-default-column-width", settings.defaultColumnWidth],
    ["data-insights-on-open", settings.insightsOnOpen],
    ["data-filter-mode", settings.filterMode],
    ["data-can-change-import-options", settings.canChangeImportOptions]
  ]
    .map(([name, value]) => `${name}="${escapeHtml(String(value))}"`)
    .join(" ");
}

export function panelRuntimeCleanupOptions(): BridgeRequestOptions {
  return {
    priority: "interactive",
    timeoutMs: PANEL_RUNTIME_CLEANUP_TIMEOUT_MS,
    restartRuntimeOnTimeout: false,
    startRuntimeIfNeeded: false
  };
}

export function correlateViewError(request: OpenWranglerRequest, response: OpenWranglerResponse): OpenWranglerResponse {
  if ((response.kind !== "error" && response.kind !== "cancelled") || response.viewRequestId) return response;
  return { ...response, ...viewRequestIdProperty(request) };
}

export function viewRequestIdProperty(request: { kind: string; viewRequestId?: unknown }): { viewRequestId?: string } {
  return typeof request.viewRequestId === "string" && request.viewRequestId
    ? { viewRequestId: request.viewRequestId }
    : {};
}

export function isRecoveryForegroundRequest(
  request: OpenWranglerRequest,
  options?: BridgeRequestOptions
): request is Extract<OpenWranglerRequest, { kind: NonNullable<SessionRecoveryContext["request"]>["kind"] }> {
  return (
    (request.kind === "getPage" && options?.ephemeralPage !== true) ||
    request.kind === "previewStep" ||
    request.kind === "applyDraft" ||
    request.kind === "discardDraft" ||
    request.kind === "undoStep" ||
    request.kind === "redoStep"
  );
}

export function withoutDatasetStats(metadata: SessionMetadata): SessionMetadata {
  const { stats: _stats, ...rest } = metadata;
  return rest;
}

export function canChangeImportOptions(source: SessionSource): boolean {
  if (source.kind !== "file" || isReadOnlySource(source) || isFileDatasetSource(source)) return false;
  if (source.importOptions?.lakehouse !== undefined) return false;
  const extension = normalizedFileExtension(source.path ?? source.uri ?? "");
  return extension === ".csv" || extension === ".tsv" || extension === ".xlsx" || extension === ".xls";
}

export function modeName(mode: SessionMode): "Editing" | "Viewing" {
  return mode === "editing" ? "Editing" : "Viewing";
}

export function fileSourceUri(source: SessionSource): vscode.Uri | undefined {
  if (source.kind !== "file" || isRemoteSource(source)) return undefined;
  if (source.uri) return vscode.Uri.parse(source.uri);
  return source.path ? vscode.Uri.file(source.path) : undefined;
}

export function reconfigurationCancelledResponse(): OpenWranglerResponse {
  return { kind: "cancelled", targetRequestId: "change-import-options" };
}

export const DEFAULT_ENGINE_ADVISOR_THRESHOLD_MS = 1_500;
export const DEFAULT_ENGINE_ADVISOR_MIN_FILE_MB = 20;

export interface EngineAdvisorOfferInput {
  readonly backend: DataBackend;
  readonly requestKind: OpenWranglerRequest["kind"];
  readonly elapsedMs: number;
  readonly thresholdMs: number;
  readonly fileBytes: number | undefined;
  readonly minFileMb: number;
  readonly dataset: boolean;
  readonly available: readonly string[];
}

/** Decide whether one slow read on a large Pandas file should offer an engine switch. */
export function engineAdvisorTargetsFor(input: EngineAdvisorOfferInput): ("polars" | "duckdb")[] {
  const readKinds = new Set<OpenWranglerRequest["kind"]>([
    "openSession",
    "getPage",
    "getSummary",
    "getDatasetStats",
    "getColumnValues",
    "getColumnPairAnalysis",
    "scanDataHealth",
    "findCells",
    "inspectStep"
  ]);
  if (
    input.backend !== "pandas" ||
    input.dataset ||
    !readKinds.has(input.requestKind) ||
    input.elapsedMs < input.thresholdMs ||
    input.fileBytes === undefined ||
    input.fileBytes < input.minFileMb * 1024 * 1024
  ) {
    return [];
  }
  const targets = input.available.filter(
    (engine): engine is "polars" | "duckdb" => engine === "polars" || engine === "duckdb"
  );
  return [...new Set(targets)];
}
