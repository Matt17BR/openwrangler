import * as path from "path";
import * as vscode from "vscode";
import type {
  DataBackend,
  ErrorResponse,
  OpenWranglerRequest,
  OpenWranglerResponse,
  SessionMetadata,
  SessionOpenedResponse,
  SessionSource
} from "../shared/protocol";
import { engineLabel, isFileDatasetSource, isReadOnlySource, rLibraries } from "../shared/protocol";
import { stepReplaysOnEngine, type FileEngine } from "../shared/operations";
import type { RecipePlan } from "../shared/recipes";
import type {
  BridgeRequestOptions,
  FilePlanColumnMappingChooser,
  FileReconfigurationOptions,
  OpenWranglerBridge
} from "./dataBridge";
import { ImportCancelledError, promptImportOptions } from "./files/importOptions";
import { dependencyGuardRecoveryGuidance } from "./pythonDependencyState";
import { automaticBackends } from "./pythonEnvironmentModel";
import { supportsRCsvImportOptions } from "./r/rProcessTransport";
import { supportsRFileExecution } from "./r/rscriptPath";
import type { ImportActivity } from "./rendererSynchronizationCoordinator";
import { recipePanelError } from "./webviewPanelActions";
import {
  canChangeImportOptions,
  chooseEngineSwitchPlan,
  confirmCustomCodeRerun,
  engineSwitchDescription,
  fileEngine,
  fileSourceUri,
  reconfigurationCancelledResponse,
  sameEngine,
  type EngineSwitch
} from "./webviewPanelHelpers";

export interface FailedBackendChange {
  readonly source: SessionSource;
  readonly engine: FileEngine;
  readonly plan: NonNullable<FileReconfigurationOptions["plan"]>;
  readonly sessionId: string;
  readonly revision: number;
  readonly generation: number;
}

export interface WebviewPanelReconfigurationHost {
  readonly disposed: boolean;
  readonly openAttemptGeneration: number;
  readonly opening: Promise<void> | undefined;
  readonly sessionId: string | undefined;
  readonly sessionRevision: number;
  readonly snapshot: SessionOpenedResponse | undefined;
  readonly sessionModeChangeTask: Promise<void> | undefined;
  readonly hasPendingRuntimeReplacement: boolean;
  readonly cachedExcelSheets?: readonly string[];
  source: SessionSource;
  bridge: OpenWranglerBridge;
  backendPreference: DataBackend | "auto";
  changingImportOptions: boolean;
  importActivity: ImportActivity | undefined;
  importChangeCancellation: vscode.CancellationTokenSource | undefined;
  failedBackendChange: FailedBackendChange | undefined;
  engineAdvisorOfferedSession: string | undefined;
  cancelSessionOpen(): void;
  drainForwardedRequests(): Promise<void>;
  fileEngineBridge(source: SessionSource, engine: FileEngine): Promise<OpenWranglerBridge>;
  reconfigureOnBridge(
    target: OpenWranglerBridge,
    sessionId: string,
    revision: number,
    source: SessionSource,
    options: FileReconfigurationOptions
  ): Promise<OpenWranglerResponse>;
  adoptReconfiguredSession(response: SessionOpenedResponse): Promise<void>;
  subscribeToRuntimeReplacement(): void;
  finishImportChange(generation: number): Promise<void>;
  fileOpenRequest(source: SessionSource): Extract<OpenWranglerRequest, { kind: "openSession" }>;
  forward(
    request: OpenWranglerRequest,
    viewRequestId?: string,
    options?: BridgeRequestOptions,
    openAttemptGeneration?: number
  ): Promise<void>;
  postRendererMessage(message: unknown): Promise<boolean>;
  postImportResponse(response: OpenWranglerResponse): Promise<void>;
  postUnpublishedAuthoritativeSnapshot(): Promise<void>;
}

export function buildEngineSwitch(
  bridge: OpenWranglerBridge,
  source: SessionSource,
  metadata: SessionMetadata,
  from: FileEngine,
  engine: FileEngine
): EngineSwitch {
  if (sameEngine(from, engine))
    return { engine, current: true, saved: undefined, portableSteps: metadata.steps.length, blocked: undefined };
  const blockedIndex = metadata.steps.findIndex((step) => !stepReplaysOnEngine(step, from, engine));
  const draft = metadata.draftStep;
  return {
    engine,
    current: false,
    saved: bridge.savedFileWork?.(source, engine),
    portableSteps: blockedIndex < 0 ? metadata.steps.length : blockedIndex,
    blocked:
      blockedIndex >= 0
        ? metadata.steps[blockedIndex]
        : draft && !stepReplaysOnEngine(draft, from, engine)
          ? draft
          : undefined
  };
}

export function isCurrentBackendChange(host: WebviewPanelReconfigurationHost, attempt: FailedBackendChange): boolean {
  return (
    !host.disposed &&
    attempt.generation === host.openAttemptGeneration &&
    attempt.source === host.source &&
    attempt.sessionId === host.sessionId &&
    attempt.revision === host.sessionRevision
  );
}

function isCurrentRecipeApply(
  host: WebviewPanelReconfigurationHost,
  sessionId: string,
  revision: number,
  generation: number
): boolean {
  return (
    !host.disposed &&
    host.openAttemptGeneration === generation &&
    host.sessionId === sessionId &&
    host.sessionRevision === revision &&
    host.snapshot?.metadata.sessionId === sessionId
  );
}

async function switchLiveRLibrary(
  bridge: OpenWranglerBridge,
  attempt: FailedBackendChange,
  cancellation: vscode.CancellationToken
): Promise<OpenWranglerResponse> {
  const { rLibrary } = attempt.engine;
  if (!bridge.switchLiveRLibrary || !rLibrary || attempt.plan === "saved") {
    return {
      kind: "error",
      code: "import_reconfiguration_unavailable",
      message: "This R session cannot change its library.",
      recoverable: true
    };
  }
  return bridge.switchLiveRLibrary(attempt.sessionId, attempt.revision, rLibrary, {
    cancellation,
    plan: attempt.plan
  });
}

export async function runImportOptionsChange(
  host: WebviewPanelReconfigurationHost,
  generation: number,
  directImportOptions?: NonNullable<SessionSource["importOptions"]>
): Promise<void> {
  if (host.disposed || generation !== host.openAttemptGeneration || !canChangeImportOptions(host.source)) {
    return;
  }
  if (host.opening) {
    host.cancelSessionOpen();
    await host.opening.catch(() => undefined);
    if (host.disposed || generation !== host.openAttemptGeneration) return;
  }

  const cancellation = new vscode.CancellationTokenSource();
  host.importChangeCancellation?.dispose();
  host.importChangeCancellation = cancellation;
  const announceBusy = !host.changingImportOptions;
  host.changingImportOptions = true;
  let targetBridge: OpenWranglerBridge | undefined;
  try {
    if (announceBusy) {
      await host.postRendererMessage({ kind: "importOptionsState", busy: true });
    }
    const uri = fileSourceUri(host.source);
    if (!uri) {
      await host.postUnpublishedAuthoritativeSnapshot();
      await host.postImportResponse({
        kind: "error",
        code: "invalid_import_source",
        message: "Open Wrangler cannot resolve the file behind this session.",
        recoverable: true
      });
      return;
    }

    let importOptions: NonNullable<SessionSource["importOptions"]> | undefined;
    if (directImportOptions !== undefined) {
      importOptions = directImportOptions;
    } else {
      try {
        const extension = path.extname(uri.fsPath).toLowerCase();
        const isExcelSource = extension === ".xlsx" || extension === ".xls";
        const sheetNames =
          isExcelSource && host.sessionId && host.snapshot?.metadata.backend
            ? (host.cachedExcelSheets ??
              (await host.bridge.listExcelSheets?.(host.sessionId, host.source, host.snapshot.metadata.backend, {
                cancellation: cancellation.token
              })))
            : undefined;
        if (host.disposed || generation !== host.openAttemptGeneration) return;
        if (cancellation.token.isCancellationRequested) throw new ImportCancelledError();
        importOptions = await promptImportOptions(uri, host.source.importOptions, cancellation.token, sheetNames);
      } catch (error) {
        if (error instanceof ImportCancelledError) {
          if (host.disposed || generation !== host.openAttemptGeneration) return;
          await host.postUnpublishedAuthoritativeSnapshot();
          await host.postImportResponse(reconfigurationCancelledResponse());
          return;
        }
        throw error;
      }
    }
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    if (cancellation.token.isCancellationRequested) {
      await host.postUnpublishedAuthoritativeSnapshot();
      await host.postImportResponse(reconfigurationCancelledResponse());
      return;
    }
    if (host.sessionId) {
      await host.drainForwardedRequests();
      if (host.disposed || generation !== host.openAttemptGeneration) return;
      if (cancellation.token.isCancellationRequested) {
        await host.postUnpublishedAuthoritativeSnapshot();
        await host.postImportResponse(reconfigurationCancelledResponse());
        return;
      }
    }

    const nextSource: SessionSource = {
      ...host.source,
      ...(importOptions === undefined ? { importOptions: undefined } : { importOptions })
    };
    if (!host.sessionId) {
      const previousSource = host.source;
      host.source = nextSource;
      await host.forward(
        host.fileOpenRequest(nextSource),
        undefined,
        { cancellation: cancellation.token, backendPreference: host.backendPreference },
        generation
      );
      if (!host.sessionId) host.source = previousSource;
      return;
    }

    const metadata = host.snapshot?.metadata;
    const engine = metadata && fileEngine(metadata);
    if (!engine) return;
    host.importActivity = { activity: "Reopening with the new import options…" };
    await host.postRendererMessage({ kind: "importOptionsState", busy: true, ...host.importActivity });
    targetBridge = await host.fileEngineBridge(nextSource, engine);
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    const response = await host.reconfigureOnBridge(targetBridge, host.sessionId, host.sessionRevision, nextSource, {
      cancellation: cancellation.token
    });
    if (response.kind === "sessionOpened") await host.adoptReconfiguredSession(response);
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    if (response.kind !== "sessionOpened") await host.postUnpublishedAuthoritativeSnapshot();
    await host.postImportResponse(response);
  } catch (error) {
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    await host.postUnpublishedAuthoritativeSnapshot();
    await host.postImportResponse({
      kind: "error",
      code: "bridge_error",
      message: error instanceof Error ? error.message : String(error),
      recoverable: true
    });
  } finally {
    if (targetBridge && targetBridge !== host.bridge) targetBridge.onIdle?.();
    if (host.importChangeCancellation === cancellation) {
      host.importChangeCancellation = undefined;
      cancellation.dispose();
    }
    await host.finishImportChange(generation);
  }
}

export async function runExcelSheetSwitch(
  host: WebviewPanelReconfigurationHost,
  generation: number,
  sheetName: string
): Promise<void> {
  if (host.disposed || generation !== host.openAttemptGeneration || !canChangeImportOptions(host.source)) {
    return;
  }
  const uri = fileSourceUri(host.source);
  const extension = uri ? path.extname(uri.fsPath).toLowerCase() : "";
  if (!uri || (extension !== ".xlsx" && extension !== ".xls")) return;
  const nextSource: SessionSource = {
    ...host.source,
    importOptions: { sheetName }
  };
  await runDirectFileReconfiguration(host, generation, nextSource, `Switching to sheet ${sheetName}…`);
}

export async function runSourceFileReload(host: WebviewPanelReconfigurationHost, generation: number): Promise<void> {
  if (
    host.disposed ||
    generation !== host.openAttemptGeneration ||
    host.source.kind !== "file" ||
    isReadOnlySource(host.source)
  ) {
    return;
  }
  await runDirectFileReconfiguration(host, generation, host.source, "Reloading file from disk…", true);
}

async function runDirectFileReconfiguration(
  host: WebviewPanelReconfigurationHost,
  generation: number,
  nextSource: SessionSource,
  activity: string,
  forceReload = false
): Promise<void> {
  if (host.opening) {
    host.cancelSessionOpen();
    await host.opening.catch(() => undefined);
    if (host.disposed || generation !== host.openAttemptGeneration) return;
  }

  const cancellation = new vscode.CancellationTokenSource();
  host.importChangeCancellation?.dispose();
  host.importChangeCancellation = cancellation;
  const announceBusy = !host.changingImportOptions;
  host.changingImportOptions = true;
  let targetBridge: OpenWranglerBridge | undefined;
  try {
    if (announceBusy) {
      host.importActivity = { activity };
      await host.postRendererMessage({ kind: "importOptionsState", busy: true, ...host.importActivity });
    }
    if (host.sessionId) {
      await host.drainForwardedRequests();
      if (host.disposed || generation !== host.openAttemptGeneration) return;
      if (cancellation.token.isCancellationRequested) {
        await host.postUnpublishedAuthoritativeSnapshot();
        await host.postImportResponse(reconfigurationCancelledResponse());
        return;
      }
    } else {
      const previousSource = host.source;
      host.source = nextSource;
      await host.forward(
        host.fileOpenRequest(nextSource),
        undefined,
        { cancellation: cancellation.token, backendPreference: host.backendPreference },
        generation
      );
      if (!host.sessionId) host.source = previousSource;
      return;
    }

    const metadata = host.snapshot?.metadata;
    const engine = metadata && fileEngine(metadata);
    if (!engine) return;
    host.importActivity = { activity };
    await host.postRendererMessage({ kind: "importOptionsState", busy: true, ...host.importActivity });
    targetBridge = await host.fileEngineBridge(nextSource, engine);
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    const response = await host.reconfigureOnBridge(targetBridge, host.sessionId, host.sessionRevision, nextSource, {
      cancellation: cancellation.token,
      ...(forceReload ? { forceReload: true } : {})
    });
    if (response.kind === "sessionOpened") await host.adoptReconfiguredSession(response);
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    if (response.kind !== "sessionOpened") await host.postUnpublishedAuthoritativeSnapshot();
    await host.postImportResponse(response);
  } catch (error) {
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    await host.postUnpublishedAuthoritativeSnapshot();
    await host.postImportResponse({
      kind: "error",
      code: "bridge_error",
      message: error instanceof Error ? error.message : String(error),
      recoverable: true
    });
  } finally {
    if (targetBridge && targetBridge !== host.bridge) targetBridge.onIdle?.();
    if (host.importChangeCancellation === cancellation) {
      host.importChangeCancellation = undefined;
      cancellation.dispose();
    }
    await host.finishImportChange(generation);
  }
}

export async function runBackendChange(
  host: WebviewPanelReconfigurationHost,
  generation: number,
  retry?: FailedBackendChange,
  preferredEngine?: FileEngine
): Promise<void> {
  if (
    host.disposed ||
    generation !== host.openAttemptGeneration ||
    (host.source.kind !== "file" && host.snapshot?.metadata.backend !== "r") ||
    isReadOnlySource(host.source) ||
    !host.sessionId ||
    !host.snapshot ||
    (retry !== undefined && !isCurrentBackendChange(host, retry))
  ) {
    return;
  }
  if (host.opening) {
    await host.opening.catch(() => undefined);
    if (host.disposed || generation !== host.openAttemptGeneration || !host.sessionId || !host.snapshot) return;
  }

  const cancellation = new vscode.CancellationTokenSource();
  host.importChangeCancellation?.dispose();
  host.importChangeCancellation = cancellation;
  host.changingImportOptions = true;
  let targetBridge: OpenWranglerBridge | undefined;
  try {
    await host.postRendererMessage({ kind: "importOptionsState", busy: true });
    const source = host.source;
    const sessionId = host.sessionId;
    const revision = host.sessionRevision;
    const current = (): boolean =>
      !host.disposed &&
      generation === host.openAttemptGeneration &&
      source === host.source &&
      sessionId === host.sessionId &&
      revision === host.sessionRevision &&
      !cancellation.token.isCancellationRequested;
    const metadata = host.snapshot.metadata;
    const from = fileEngine(metadata);
    if (!from) return;
    const engines: FileEngine[] =
      source.kind === "file" ? automaticBackends(source).map((backend) => ({ backend })) : [];
    const csvOptions = source.importOptions ?? {};
    const rCsvCompatible =
      supportsRCsvImportOptions(
        csvOptions.delimiter ?? (/\.tsv$/iu.test(source.path ?? "") ? "\t" : ","),
        csvOptions.quoteChar ?? '"',
        csvOptions.encoding ?? "utf-8"
      ) &&
      (csvOptions.commentPrefix === undefined || /^[\t\x20-\x7e]$/u.test(csvOptions.commentPrefix));
    const isSupportedRFileSource =
      fileSourceUri(source)?.scheme === "file" &&
      supportsRFileExecution() &&
      (isFileDatasetSource(source) ||
        (/\.(csv|tsv|parquet|jsonl|ndjson|xlsx|xls)$/iu.test(source.path ?? "") &&
          (!/\.(csv|tsv)$/iu.test(source.path ?? "") || rCsvCompatible)));
    if (from.backend === "r" || isSupportedRFileSource) {
      engines.push(...rLibraries.map((rLibrary) => ({ backend: "r" as const, rLibrary })));
    }
    const switches = engines.map((engine) => buildEngineSwitch(host.bridge, host.source, metadata, from, engine));
    const preferred = preferredEngine && switches.find((candidate) => sameEngine(candidate.engine, preferredEngine));
    if (preferredEngine && !preferred) return;
    const picked =
      retry?.engine ??
      preferred?.engine ??
      (await vscode.window.showQuickPick(
        switches.map((candidate) => ({
          label: engineLabel(candidate.engine.backend, candidate.engine.rLibrary),
          description: engineSwitchDescription(metadata, candidate),
          ...candidate.engine
        })),
        {
          title: "Dataframe engine",
          placeHolder: `Current: ${engineLabel(from.backend, from.rLibrary)}`,
          matchOnDescription: true
        },
        cancellation.token
      ));
    const selected = picked && switches.find((candidate) => sameEngine(candidate.engine, picked));
    if (!selected || selected.current || !current()) return;
    const plan = retry?.plan ?? (await chooseEngineSwitchPlan(metadata, from, selected));
    if (!plan || !current()) return;
    if (source.kind !== "file" && !(await confirmCustomCodeRerun(metadata, plan, selected.engine))) return;
    if (!current()) return;

    await host.drainForwardedRequests();
    if (!current() || (retry !== undefined && !isCurrentBackendChange(host, retry))) return;
    const attempt: FailedBackendChange = retry ?? {
      source,
      engine: selected.engine,
      plan,
      sessionId,
      revision,
      generation
    };
    const pendingEngine = engineLabel(attempt.engine.backend, attempt.engine.rLibrary);
    host.importActivity = { activity: `Switching to ${pendingEngine}…`, pendingEngine };
    await host.postRendererMessage({ kind: "importOptionsState", busy: true, ...host.importActivity });
    targetBridge = await host.fileEngineBridge(attempt.source, attempt.engine);
    if (!isCurrentBackendChange(host, attempt) || cancellation.token.isCancellationRequested) return;
    if (retry) {
      await host.postRendererMessage({ kind: "runtimeDependencyInstallState", busy: true });
      if (!isCurrentBackendChange(host, attempt) || cancellation.token.isCancellationRequested) return;
      const ready = await targetBridge.installFileDependencies?.(attempt.source, attempt.engine.backend, {
        cancellation: cancellation.token
      });
      if (!ready || !isCurrentBackendChange(host, attempt) || cancellation.token.isCancellationRequested) return;
      if (ready !== true) {
        await host.postImportResponse(ready);
        return;
      }
    }
    const response =
      attempt.source.kind === "file"
        ? await host.reconfigureOnBridge(targetBridge, attempt.sessionId, attempt.revision, attempt.source, {
            cancellation: cancellation.token,
            backendPreference: attempt.engine.backend,
            ...(attempt.engine.rLibrary ? { rLibrary: attempt.engine.rLibrary } : {}),
            plan: attempt.plan
          })
        : await switchLiveRLibrary(host.bridge, attempt, cancellation.token);
    if (!isCurrentBackendChange(host, attempt) || cancellation.token.isCancellationRequested) return;
    host.failedBackendChange =
      response.kind === "error" && response.code === "missing_dependencies" ? attempt : undefined;
    if (response.kind === "sessionOpened") {
      host.backendPreference = attempt.engine.backend;
      host.engineAdvisorOfferedSession = undefined;
      await host.adoptReconfiguredSession(response);
      await host.postRendererMessage({ kind: "engineAdvisor", advisor: null });
    } else {
      await host.postUnpublishedAuthoritativeSnapshot();
    }
    if (host.disposed || generation !== host.openAttemptGeneration) return;
    await host.postImportResponse(response);
  } catch (error) {
    if (host.disposed || generation !== host.openAttemptGeneration || (retry && !isCurrentBackendChange(host, retry)))
      return;
    await host.postUnpublishedAuthoritativeSnapshot();
    await host.postImportResponse({
      kind: "error",
      code: retry ? "dependency_install_failed" : "bridge_error",
      message: retry ? dependencyGuardRecoveryGuidance(error) : error instanceof Error ? error.message : String(error),
      recoverable: true,
      sessionId: host.sessionId
    });
  } finally {
    if (targetBridge && targetBridge !== host.bridge) targetBridge.onIdle?.();
    if (host.importChangeCancellation === cancellation) {
      host.importChangeCancellation = undefined;
      cancellation.dispose();
    }
    await host.finishImportChange(generation);
  }
}

export async function runRecipeApply(
  host: WebviewPanelReconfigurationHost,
  recipe: RecipePlan,
  targetEngine: FileEngine,
  chooseColumnMapping: FilePlanColumnMappingChooser
): Promise<ErrorResponse | undefined> {
  const sessionId = host.sessionId;
  const revision = host.sessionRevision;
  const generation = host.openAttemptGeneration;
  if (
    host.disposed ||
    !sessionId ||
    !host.snapshot ||
    host.opening ||
    host.changingImportOptions ||
    host.sessionModeChangeTask ||
    host.hasPendingRuntimeReplacement
  )
    return recipePanelError(
      "recipe_target_busy",
      "Wait for the current file operation to finish, then apply the recipe.",
      sessionId
    );
  if (host.bridge.getSessionPresentation?.(sessionId)?.copiedPlanPending)
    return recipePanelError("copied_plan_pending", "Keep the copied plan before applying another recipe.", sessionId);
  if (host.source.kind !== "file" || isReadOnlySource(host.source))
    return recipePanelError(
      "invalid_recipe_target",
      "Saved recipes can only be applied to editable data files.",
      sessionId
    );
  const applyRecipeToFileSession = host.bridge.applyRecipeToFileSession;
  if (!applyRecipeToFileSession)
    return recipePanelError(
      "recipe_apply_unavailable",
      "Applying saved recipes to the active file is unavailable in this extension host.",
      sessionId
    );

  host.changingImportOptions = true;
  host.importActivity = { activity: "Applying recipe…" };
  await host.postRendererMessage({ kind: "importOptionsState", busy: true, ...host.importActivity });
  let targetBridge: OpenWranglerBridge | undefined;
  try {
    await host.drainForwardedRequests();
    if (!isCurrentRecipeApply(host, sessionId, revision, generation))
      return recipePanelError(
        "recipe_target_busy",
        "The active file changed before the recipe could be applied.",
        sessionId
      );
    targetBridge = await host.fileEngineBridge(host.source, targetEngine);
    if (!isCurrentRecipeApply(host, sessionId, revision, generation))
      return recipePanelError(
        "recipe_target_busy",
        "The active file changed before the recipe could be applied.",
        sessionId
      );
    const response = await applyRecipeToFileSession.call(host.bridge, sessionId, revision, recipe, {
      backend: targetEngine.backend,
      ...(targetEngine.backend === "r" ? { rLibrary: targetEngine.rLibrary ?? "base" } : {}),
      ...(targetBridge !== host.bridge ? { targetBridge } : {}),
      chooseColumnMapping
    });
    if (
      host.disposed ||
      generation !== host.openAttemptGeneration ||
      host.sessionId !== sessionId ||
      host.sessionRevision !== revision
    )
      return undefined;
    if (response.kind === "sessionOpened") {
      if (targetBridge !== host.bridge) {
        host.bridge = targetBridge;
        host.subscribeToRuntimeReplacement();
      }
      host.backendPreference = targetEngine.backend;
      await host.adoptReconfiguredSession(response);
      return undefined;
    }
    await host.postUnpublishedAuthoritativeSnapshot();
    return response.kind === "error" ? response : undefined;
  } catch (error) {
    if (!host.disposed) await host.postUnpublishedAuthoritativeSnapshot();
    return recipePanelError("recipe_apply_failed", error instanceof Error ? error.message : String(error), sessionId);
  } finally {
    if (targetBridge && targetBridge !== host.bridge) targetBridge.onIdle?.();
    await host.finishImportChange(generation);
  }
}
