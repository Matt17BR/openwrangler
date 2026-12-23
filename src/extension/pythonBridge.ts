import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import type {
  DataBackend,
  OpenWranglerRequest,
  OpenWranglerResponse,
  ErrorResponse,
  SessionSource
} from "../shared/protocol";
import { isRemoteSource, isSessionBoundRequest, PROTOCOL_VERSION } from "../shared/protocol";
import type {
  BridgeRequestOptions,
  CancellationTokenLike,
  DatabaseExplorerDiscovery,
  DuckDBTableDiscovery,
  FileAutoFallback,
  OpenWranglerBridge
} from "./dataBridge";
import { getSetting } from "./configuration";
import {
  DEPENDENCY_INSTALL_SHUTDOWN_WAIT_MS,
  type DependencyGuardStatus,
  type DependencyGuardValidation,
  type OwnedDependencyGuardCommand,
  startDependencyGuardStatus,
  startDependencyGuardValidation,
  startDependencyInstall,
  waitForDependencyInstallExit
} from "./dependencyInstaller";
import {
  automaticBackends,
  PythonEnvironmentApiBroker,
  PythonEnvironmentUnavailableError,
  PythonEnvironmentResolutionCancelledError,
  PythonEnvironmentResolutionDisposedError,
  PythonEnvironmentResolutionSupersededError,
  isPythonEnvironmentResolutionTerminalError,
  requiredDependencies,
  probeDependencies,
  resolvePythonEnvironment,
  type PythonEnvironment,
  type PythonEnvironmentSelectionChangeEvent
} from "./pythonEnvironment";
import {
  backendImportCapabilityFailure,
  isFileDataBackend,
  trustedPickleConversionDependencies,
  type PythonDependency
} from "./pythonEnvironmentModel";
import { isFullyQualifiedPythonPath } from "./pythonPath";
import { buildPythonProcessEnvironment } from "./pythonProcessEnvironment";
import { stopChildProcessGracefully } from "./processShutdown";
import { discoverExcelSheetNames } from "./files/excelSheetNames";
import { discoverDuckDBTableNames } from "./files/duckdbTableNames";
import { discoverDatabaseObjects as discoverDatabaseExplorerObjects } from "./files/databaseExplorerDiscovery";
import { exportPythonDataSafely, type SafePythonDataExportOptions } from "./files/safePythonDataExport";
import {
  DetachedDependencyProbeError,
  PythonDependencyProbeRegistry,
  dependencyGuardFailureReason,
  pythonEnvironmentIdentityKey,
  pythonPackageEnvironmentKey,
  samePythonExecutable
} from "./pythonDependencyState";
import {
  assertDependencyEnvironmentAvailable,
  beginDependencyInstallationWorkflow,
  dependencyGuardErrorForEnvironment,
  dependencyGuardHelperPath,
  dependencyGuardStatusForEnvironment,
  markDependencyEnvironmentUncertain,
  revalidateRuntimeDependenciesWorkflow,
  type DependencyEnvironmentUncertainty,
  type DependencyGuardStatusFlight,
  type DependencyInstallOperation,
  type DependencyRecoveryOperation,
  type EnvironmentSelection,
  type MissingDependencies,
  type ProcessSelection,
  type PythonBridgeDependencyHost,
  type RuntimeSlot,
  type TrustedPicklePreflightOwner,
  type TrustedPicklePythonPreflight
} from "./pythonBridgeDependencies";
import { PythonSessionOwnership } from "./pythonSessionOwnership";
import { PythonRuntimeTransport } from "./pythonRuntimeTransport";
import { PythonRuntimeScopeRegistry } from "./pythonRuntimeScopeRegistry";
import { BoundedPythonStdoutLineFramer } from "./pythonStdoutLineFramer";

export type { TrustedPicklePythonPreflight } from "./pythonBridgeDependencies";

export interface PythonBridgeFileOperations {
  readonly beginTransaction?: SafePythonDataExportOptions["beginTransaction"];
}

interface PreparedRequest {
  readonly request: OpenWranglerRequest | ErrorResponse;
  readonly processSelection?: ProcessSelection;
  readonly missingTarget?: MissingDependencies;
}

const PROCESS_SHUTDOWN_AGGREGATE_MESSAGE = "Open Wrangler encountered multiple Python runtime shutdown failures.";

async function joinProcessStops(previous: Promise<void>, current: Promise<void>): Promise<void> {
  const results = await Promise.allSettled([previous, current]);
  const failures = results.flatMap((result) => {
    if (result.status === "fulfilled") return [];
    if (result.reason instanceof AggregateError && result.reason.message === PROCESS_SHUTDOWN_AGGREGATE_MESSAGE) {
      return [...result.reason.errors];
    }
    return [result.reason];
  });
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, PROCESS_SHUTDOWN_AGGREGATE_MESSAGE);
}

function createRuntimeSlot(key: string): RuntimeSlot {
  return {
    key,
    pendingIds: new Set(),
    provisionalSessionIds: new Set(),
    sessionIds: new Set(),
    stoppingProcesses: new Map(),
    leaseCount: 0,
    process: undefined,
    processStart: undefined,
    processSelection: undefined,
    processStartSelection: undefined,
    processStop: undefined,
    runtimeExitError: undefined,
    stderrBuffer: "",
    runtimeEpoch: 0
  };
}

export class PythonBridge implements OpenWranglerBridge, vscode.Disposable {
  private shutdownPromise: Promise<void> | undefined;
  private readonly sessionOwnership = new PythonSessionOwnership<RuntimeSlot>((runtime, reason) =>
    this.restartRuntime(runtime, reason)
  );
  private readonly runtimeTransport: PythonRuntimeTransport<RuntimeSlot>;
  private readonly runtimeScopes: PythonRuntimeScopeRegistry<RuntimeSlot, EnvironmentSelection>;
  private readonly output = vscode.window.createOutputChannel("Open Wrangler");
  private readonly spawnProcess = spawn;

  public runtimeEnvironment(): Readonly<Pick<PythonEnvironment, "executable" | "source" | "version">> | undefined {
    for (const runtime of this.runtimeSlots.values()) {
      const environment = runtime.processSelection?.environment;
      if (runtime.process && environment) {
        return Object.freeze({
          executable: environment.executable,
          source: environment.source,
          version: environment.version
        });
      }
    }
    return undefined;
  }
  private readonly launchDependencyInstall = startDependencyInstall;
  private readonly launchDependencyGuardStatus = startDependencyGuardStatus;
  private readonly launchDependencyGuardValidation = startDependencyGuardValidation;
  private readonly waitForDependencyInstallExit = waitForDependencyInstallExit;
  private readonly configurationSubscription: vscode.Disposable;
  private readonly environmentApiBroker: PythonEnvironmentApiBroker;
  private generation = 0;
  private selectionEpoch = 0;
  private dependencyAuthorizationEpoch = 0;
  private readonly selectionEpochs = new Map<string, number>();
  private disposed = false;
  private readonly environmentSelections = new Map<string, EnvironmentSelection>();
  private readonly trustedPicklePreflights = new WeakMap<TrustedPicklePythonPreflight, TrustedPicklePreflightOwner>();
  private readonly dependencyProbes = new PythonDependencyProbeRegistry(
    (packageEnvironmentKey) => this.disposed || this.dependencyMutations.has(packageEnvironmentKey),
    (environment, dependencies) => probeDependencies(environment, dependencies, this.dependencyGuardHelperPath())
  );
  private readonly dependencyGuardStatusFlights = new Map<string, DependencyGuardStatusFlight>();
  private activeDependencyGuardCommands:
    Set<OwnedDependencyGuardCommand<DependencyGuardStatus | DependencyGuardValidation>> | undefined = new Set();
  private readonly dependencyEnvironmentUncertainty = new Map<string, DependencyEnvironmentUncertainty>();
  private lastMissingDependencies: MissingDependencies | undefined;
  private dependencyInstallOperation: DependencyInstallOperation | undefined;
  private dependencyRecoveryOperation: DependencyRecoveryOperation | undefined;
  private readonly dependencyMutations = new Map<string, DependencyInstallOperation>();
  private readonly pythonEnvironmentReadLeases = new Map<string, number>();
  private readonly excelSheetReads = new Set<AbortController>();
  private readonly duckDBTableReads = new Set<AbortController>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly fileOperations: PythonBridgeFileOperations = {}
  ) {
    this.runtimeTransport = new PythonRuntimeTransport({
      sessionOwnership: this.sessionOwnership,
      restartRuntime: (runtime, reason) => this.restartRuntime(runtime, reason),
      stopRuntimeIfIdle: (runtime) => this.stopRuntimeIfIdle(runtime),
      runtimeUnavailableError: (runtime, error) => this.runtimeUnavailableError(runtime, error),
      reportDiagnostic: (message) => this.output.appendLine(message)
    });
    this.runtimeScopes = new PythonRuntimeScopeRegistry({
      createRuntime: createRuntimeSlot,
      environmentSelections: this.environmentSelections,
      selectionEpochs: this.selectionEpochs,
      activeMissingSelection: () => this.lastMissingDependencies?.selection,
      abortSelection: (selection) => {
        this.abortEnvironmentSelection(selection, new PythonEnvironmentResolutionSupersededError());
      },
      hasExternalOwnership: (runtime) =>
        this.runtimeTransport.hasOwnership(runtime) || this.sessionOwnership.hasClaimsFor(runtime)
    });
    this.environmentApiBroker = new PythonEnvironmentApiBroker((event) =>
      this.handlePythonEnvironmentSelectionChange(event)
    );
    this.configurationSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
      if (this.disposed || !event.affectsConfiguration("openWrangler.pythonPath")) return;
      const authorizedSelection =
        this.dependencyInstallOperation?.authorizationSelection ??
        this.dependencyRecoveryOperation?.authorizationSelection;
      const affectsAuthorizedInstall = Boolean(
        authorizedSelection && event.affectsConfiguration("openWrangler.pythonPath", authorizedSelection.resource)
      );
      const affected = new Set(
        [...this.environmentSelections.values()]
          .filter((selection) => event.affectsConfiguration("openWrangler.pythonPath", selection.resource))
          .map((selection) => selection.key)
      );
      if (affectsAuthorizedInstall) this.dependencyAuthorizationEpoch += 1;
      if (affected.size > 0) {
        this.invalidateSelectionScopes(affected, "Python runtime selection changed.", true);
      }
    });
  }

  get runtimeGeneration(): number {
    return this.generation;
  }

  private get runtimeSlots(): Map<string, RuntimeSlot> {
    return this.runtimeScopes.slots;
  }

  get runtimeRunning(): boolean {
    return [...this.runtimeSlots.values()].some((runtime) =>
      Boolean(runtime.process || runtime.processStart || runtime.processStop)
    );
  }

  captureFileSessionOwner(sessionId: string): (() => boolean) | undefined {
    const session = this.sessionOwnership.confirmedSession(sessionId);
    if (session?.source.kind !== "file") return undefined;
    const runtime = session.runtime;
    const process = runtime.process;
    const processSelection = runtime.processSelection;
    if (!process || !processSelection) return undefined;
    const isCurrent = (): boolean =>
      !this.disposed &&
      this.sessionOwnership.confirmedSession(sessionId) === session &&
      runtime.process === process &&
      runtime.processSelection === processSelection &&
      this.isCurrentEnvironmentSelection(processSelection.selection);
    return isCurrent() ? isCurrent : undefined;
  }

  async listExcelSheets(
    sessionId: string,
    source: SessionSource,
    backend: DataBackend,
    options: BridgeRequestOptions = {}
  ): Promise<readonly string[] | undefined> {
    if (
      this.disposed ||
      !vscode.workspace.isTrusted ||
      options.cancellation?.isCancellationRequested ||
      source.kind !== "file" ||
      !source.path ||
      ![".xls", ".xlsx"].includes(path.extname(source.path).toLowerCase()) ||
      (backend !== "pandas" && backend !== "polars")
    ) {
      return undefined;
    }
    const sourcePath = source.path;
    const runtime = this.sessionOwnership.confirmedOwner(sessionId);
    const processSelection = runtime?.processSelection;
    if (
      !runtime?.process ||
      !processSelection ||
      pythonSelectionScope(sourceResource(source)).key !== runtime.key ||
      !this.isCurrentEnvironmentSelection(processSelection.selection)
    ) {
      return undefined;
    }

    const release = this.retainRuntime(runtime);
    const controller = new AbortController();
    this.excelSheetReads.add(controller);
    const cancellation = options.cancellation?.onCancellationRequested(() =>
      controller.abort(new Error("Excel worksheet discovery was cancelled."))
    );
    try {
      const names = await this.withPythonEnvironmentReadLease(processSelection.environment, () =>
        discoverExcelSheetNames({
          pythonPath: processSelection.environment.executable,
          extensionPath: this.context.extensionPath,
          sourcePath,
          backend,
          signal: controller.signal
        })
      );
      if (
        controller.signal.aborted ||
        this.disposed ||
        !vscode.workspace.isTrusted ||
        this.sessionOwnership.confirmedOwner(sessionId) !== runtime ||
        runtime.processSelection !== processSelection ||
        !this.isCurrentEnvironmentSelection(processSelection.selection)
      ) {
        return undefined;
      }
      return names;
    } catch (error) {
      if (!controller.signal.aborted && !this.disposed) {
        this.output.appendLine(
          `Could not list worksheets for ${source.label}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      return undefined;
    } finally {
      cancellation?.dispose();
      this.excelSheetReads.delete(controller);
      release();
    }
  }

  async discoverDuckDBTables(
    source: SessionSource,
    options: BridgeRequestOptions = {}
  ): Promise<DuckDBTableDiscovery | ErrorResponse | undefined> {
    if (this.disposed || !vscode.workspace.isTrusted || options.cancellation?.isCancellationRequested) return undefined;
    if (source.kind !== "file" || !source.path) return undefined;
    const capturedSource = Object.freeze({ ...source });
    const selection = this.environmentSelection(sourceResource(capturedSource));
    const release = this.retainRuntime(this.runtimeSlot(selection.key));
    const controller = new AbortController();
    this.duckDBTableReads.add(controller);
    let packageEnvironmentKey: string | undefined;
    const cancellation = options.cancellation?.onCancellationRequested(() => {
      controller.abort();
      this.abortEnvironmentSelection(selection, new PythonEnvironmentResolutionCancelledError());
    });
    const isCurrent = (): boolean =>
      !this.disposed &&
      vscode.workspace.isTrusted &&
      !controller.signal.aborted &&
      !options.cancellation?.isCancellationRequested &&
      this.isCurrentEnvironmentSelection(selection) &&
      (packageEnvironmentKey === undefined || !this.dependencyMutations.has(packageEnvironmentKey));
    try {
      // Share ordinary file dependency admission without opening a runtime session.
      const prepared = await this.prepareRequestForDispatch({
        kind: "openSession",
        source: capturedSource,
        backend: "duckdb",
        mode: "viewing",
        pageSize: 1,
        columnOffset: 0,
        columnLimit: 1
      });
      if (!isCurrent()) return undefined;
      if (prepared.request.kind === "error") return prepared.request;
      const processSelection = prepared.processSelection;
      if (!processSelection || processSelection.selection !== selection) return undefined;
      packageEnvironmentKey = pythonPackageEnvironmentKey(processSelection.environment);
      const tables = await this.withPythonEnvironmentReadLease(processSelection.environment, () =>
        discoverDuckDBTableNames({
          pythonPath: processSelection.environment.executable,
          extensionPath: this.context.extensionPath,
          sourcePath: capturedSource.path!,
          signal: controller.signal
        })
      );
      if (!isCurrent()) return undefined;
      return { tables, isCurrent };
    } catch (error) {
      if (!controller.signal.aborted && !this.disposed) {
        this.output.appendLine(
          `Could not list tables in DuckDB database ${source.label}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (!isCurrent()) return undefined;
      return {
        kind: "error",
        code: "duckdb_discovery_failed",
        recoverable: true,
        message:
          "Could not list tables in this DuckDB database. Close other viewers or writers using it and check that the file is a readable DuckDB database."
      };
    } finally {
      cancellation?.dispose();
      this.duckDBTableReads.delete(controller);
      release();
    }
  }

  async discoverDatabaseObjects(
    source: SessionSource,
    options: BridgeRequestOptions & { readonly includeRowCounts?: boolean } = {}
  ): Promise<DatabaseExplorerDiscovery | ErrorResponse | undefined> {
    if (this.disposed || !vscode.workspace.isTrusted || options.cancellation?.isCancellationRequested) return undefined;
    if (source.kind !== "file" || !source.path || isRemoteSource(source)) return undefined;
    const extension = path.extname(source.path).toLowerCase();
    const backend =
      extension === ".duckdb" || extension === ".ddb"
        ? "duckdb"
        : extension === ".sqlite" || extension === ".db"
          ? "sqlite"
          : undefined;
    if (!backend) return undefined;
    const capturedSource = Object.freeze({ ...source });
    const selection = this.environmentSelection(sourceResource(capturedSource));
    const release = this.retainRuntime(this.runtimeSlot(selection.key));
    const controller = new AbortController();
    this.duckDBTableReads.add(controller);
    let packageEnvironmentKey: string | undefined;
    const cancellation = options.cancellation?.onCancellationRequested(() => {
      controller.abort();
      this.abortEnvironmentSelection(selection, new PythonEnvironmentResolutionCancelledError());
    });
    const isCurrent = (): boolean =>
      !this.disposed &&
      vscode.workspace.isTrusted &&
      !controller.signal.aborted &&
      !options.cancellation?.isCancellationRequested &&
      this.isCurrentEnvironmentSelection(selection) &&
      (packageEnvironmentKey === undefined || !this.dependencyMutations.has(packageEnvironmentKey));
    try {
      let environment: PythonEnvironment;
      if (backend === "duckdb") {
        const prepared = await this.prepareRequestForDispatch({
          kind: "openSession",
          source: capturedSource,
          backend: "duckdb",
          mode: "viewing",
          pageSize: 1,
          columnOffset: 0,
          columnLimit: 1
        });
        if (!isCurrent()) return undefined;
        if (prepared.request.kind === "error") return prepared.request;
        const processSelection = prepared.processSelection;
        if (!processSelection || processSelection.selection !== selection) return undefined;
        environment = processSelection.environment;
      } else {
        environment = await selection.promise;
        if (!isCurrent()) return undefined;
        const mutation = this.dependencyMutations.get(pythonPackageEnvironmentKey(environment));
        if (mutation) {
          return {
            kind: "error",
            code: "runtime_selection_changed",
            message: `Open Wrangler is updating dependencies in ${environment.executable}.`,
            detail: "Wait for the confirmed install process to exit, then retry the request.",
            recoverable: true
          };
        }
        const dependencyGuardError = await this.dependencyGuardErrorForEnvironment(environment, selection);
        if (dependencyGuardError) return dependencyGuardError;
        if (!isCurrent()) return undefined;
        if (this.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
          return {
            kind: "error",
            code: "runtime_selection_changed",
            message: "The selected Python runtime changed while its metadata was being checked.",
            detail: "Retry the request with the current Open Wrangler runtime selection.",
            recoverable: true
          };
        }
      }
      packageEnvironmentKey = pythonPackageEnvironmentKey(environment);
      const objects = await this.withPythonEnvironmentReadLease(environment, () =>
        discoverDatabaseExplorerObjects({
          pythonPath: environment.executable,
          extensionPath: this.context.extensionPath,
          backend,
          sourcePath: capturedSource.path!,
          includeRowCounts: options.includeRowCounts !== false,
          signal: controller.signal
        })
      );
      if (!isCurrent()) return undefined;
      return { objects, isCurrent };
    } catch (error) {
      if (!controller.signal.aborted && !this.disposed) {
        this.output.appendLine(
          `Could not browse ${backend === "sqlite" ? "SQLite" : "DuckDB"} database ${source.label}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
      if (!isCurrent()) return undefined;
      return {
        kind: "error",
        code: backend === "sqlite" ? "sqlite_discovery_failed" : "duckdb_discovery_failed",
        recoverable: true,
        message:
          backend === "sqlite"
            ? "Could not list tables in this SQLite database. Check that the file is a readable SQLite database."
            : "Could not list tables in this DuckDB database. Close other viewers or writers using it and check that the file is a readable DuckDB database."
      };
    } finally {
      cancellation?.dispose();
      this.duckDBTableReads.delete(controller);
      release();
    }
  }

  async request(request: OpenWranglerRequest, options: BridgeRequestOptions = {}): Promise<OpenWranglerResponse> {
    if (request.kind === "exportData") return this.exportData(request, options);
    if (
      request.kind === "previewStep" &&
      (request.step.kind === "customCode" || request.step.kind === "sqlQuery") &&
      !vscode.workspace.isTrusted
    ) {
      return {
        kind: "error",
        code: "workspace_untrusted",
        message:
          request.step.kind === "sqlQuery"
            ? "Trust this workspace before running a SQL query."
            : "Trust this workspace before running custom code.",
        recoverable: true
      };
    }
    if (request.kind === "openSession" && isRemoteSource(request.source)) {
      if (!vscode.workspace.isTrusted) {
        return {
          kind: "error",
          code: "workspace_untrusted",
          message: "Trust this workspace before opening a remote data source.",
          recoverable: true
        };
      }
      if (getSetting<unknown>("allowRemoteSources", false) !== true) {
        return {
          kind: "error",
          code: "remote_sources_disabled",
          message: "Remote URL sources are disabled. Enable Open Wrangler: Allow Remote Sources in Settings.",
          recoverable: true
        };
      }
    }
    return this.requestRuntime(request, options);
  }

  private async exportData(
    request: Extract<OpenWranglerRequest, { kind: "exportData" }>,
    options: BridgeRequestOptions
  ): Promise<OpenWranglerResponse> {
    if (this.disposed) throw new Error("Open Wrangler runtime bridge has been disposed.");
    if (options.cancellation?.isCancellationRequested) {
      return { kind: "cancelled", targetRequestId: "not-started" };
    }
    const session = this.sessionOwnership.confirmedSession(request.sessionId);
    if (!session) return this.unknownSessionError(request);
    return exportPythonDataSafely({
      request,
      source: session.source,
      sourceProtection: options.sourceProtection,
      beginTransaction: this.fileOperations.beginTransaction,
      dispatch: async (runtimeRequest) => {
        if (this.sessionOwnership.confirmedSession(request.sessionId) !== session) {
          return this.unknownSessionError(request);
        }
        const response = await this.requestRuntime(runtimeRequest, options);
        if (response.kind === "dataExported" && this.sessionOwnership.confirmedSession(request.sessionId) !== session) {
          throw new Error("The Python session closed or changed before cleaned data could be published.");
        }
        return response;
      }
    });
  }

  private async requestRuntime(
    request: OpenWranglerRequest,
    options: BridgeRequestOptions = {}
  ): Promise<OpenWranglerResponse> {
    if (this.disposed) {
      throw new Error("Open Wrangler runtime bridge has been disposed.");
    }
    if (options.cancellation?.isCancellationRequested) {
      return {
        kind: "cancelled",
        targetRequestId: "not-started",
        ...("viewRequestId" in request ? { viewRequestId: request.viewRequestId } : {})
      };
    }
    let runtimeRequest = request;
    let runtime: RuntimeSlot;
    let desired: ProcessSelection | undefined;
    let proc: ChildProcessWithoutNullStreams;
    let requestLease: (() => void) | undefined;
    const releaseRequestLease = (): void => {
      const release = requestLease;
      requestLease = undefined;
      release?.();
    };

    if (isSessionBoundRequest(request)) {
      const confirmedOwner = this.sessionOwnership.confirmedOwner(request.sessionId);
      const provisional =
        request.kind === "closeSession" ? this.sessionOwnership.provisionalClaim(request.sessionId) : undefined;
      const owner = confirmedOwner ?? provisional?.runtime;
      if (!owner || (!owner.process && !owner.processStart)) {
        if (confirmedOwner) this.sessionOwnership.releaseConfirmed(request.sessionId, confirmedOwner);
        if (provisional) this.sessionOwnership.terminateProvisional(request.sessionId, provisional.runtime);
        return this.unknownSessionError(request);
      }
      if (!confirmedOwner && provisional) this.sessionOwnership.markProvisionalClosing(request.sessionId, owner);
      runtime = owner;
      requestLease = this.retainRuntime(owner);
      try {
        proc = owner.process ?? (await owner.processStart!);
      } catch (error) {
        releaseRequestLease();
        throw error;
      }
    } else if (request.kind === "cancelRequest") {
      const targetRuntime = this.runtimeTransport.runtimeForCancellation(request.targetRequestId);
      if (!targetRuntime || (!targetRuntime.process && !targetRuntime.processStart)) {
        return this.runtimeTransport.cancellationUnavailable(request.targetRequestId);
      }
      runtime = targetRuntime;
      requestLease = this.retainRuntime(runtime);
      try {
        proc = runtime.process ?? (await runtime.processStart!);
      } catch (error) {
        releaseRequestLease();
        throw error;
      }
    } else {
      const preparationScope = pythonSelectionScope(
        request.kind === "openSession" ? sourceResource(request.source) : undefined
      );
      const preparationRuntime = this.runtimeSlot(preparationScope.key);
      requestLease = this.retainRuntime(preparationRuntime);
      let leasedRuntime = preparationRuntime;
      let resolutionCancellationRequested = false;
      const cancelPendingResolution = (): void => {
        resolutionCancellationRequested = true;
        const selection = this.environmentSelections.get(preparationScope.key);
        if (selection) {
          this.abortEnvironmentSelection(selection, new PythonEnvironmentResolutionCancelledError());
        }
      };
      const existingPreparationSelection = this.environmentSelections.get(preparationScope.key);
      const resolutionCancellation =
        !existingPreparationSelection?.resolvedEnvironment && options.cancellation
          ? options.cancellation.onCancellationRequested(cancelPendingResolution)
          : undefined;
      try {
        let selectionRetryAvailable = request.kind === "openSession";
        const consumeSelectionRetry = (): boolean => {
          if (
            !selectionRetryAvailable ||
            resolutionCancellationRequested ||
            options.cancellation?.isCancellationRequested
          ) {
            return false;
          }
          selectionRetryAvailable = false;
          return true;
        };
        for (;;) {
          try {
            const preparation = this.prepareRequestForDispatch(request);
            if (resolutionCancellationRequested || options.cancellation?.isCancellationRequested) {
              cancelPendingResolution();
            }
            const prepared = await preparation;
            if (prepared.request.kind === "error") {
              if (prepared.request.code === "runtime_selection_changed" && consumeSelectionRetry()) continue;
              releaseRequestLease();
              return prepared.request;
            }
            if (options.cancellation?.isCancellationRequested) {
              releaseRequestLease();
              return { kind: "cancelled", targetRequestId: "not-started" };
            }
            runtimeRequest = prepared.request;
            desired = prepared.processSelection ?? (await this.processSelectionFor(runtimeRequest));
            if (!this.isCurrentEnvironmentSelection(desired.selection)) {
              if (consumeSelectionRetry()) continue;
              releaseRequestLease();
              return this.runtimeSelectionChangedError();
            }
            runtime = this.runtimeSlot(desired.selection.key);
            if (runtime !== leasedRuntime) {
              const desiredLease = this.retainRuntime(runtime);
              releaseRequestLease();
              requestLease = desiredLease;
              leasedRuntime = runtime;
            }
            try {
              proc = await this.ensureProcess(runtime, desired);
            } catch (error) {
              if (!this.isCurrentEnvironmentSelection(desired.selection)) {
                if (consumeSelectionRetry()) continue;
                releaseRequestLease();
                return this.runtimeSelectionChangedError();
              }
              throw error;
            }
            if (!this.isCurrentEnvironmentSelection(desired.selection)) {
              if (consumeSelectionRetry()) continue;
              releaseRequestLease();
              return this.runtimeSelectionChangedError();
            }
            break;
          } catch (error) {
            if (
              !(error instanceof PythonEnvironmentResolutionCancelledError) &&
              isPythonEnvironmentResolutionTerminalError(error) &&
              error.code !== "python_environment_resolution_timeout" &&
              error.code !== "python_environment_resolution_workspace_untrusted" &&
              consumeSelectionRetry()
            ) {
              continue;
            }
            throw error;
          }
        }
      } catch (error) {
        releaseRequestLease();
        if (error instanceof PythonEnvironmentResolutionCancelledError) {
          return options.cancellation?.isCancellationRequested
            ? { kind: "cancelled", targetRequestId: "not-started" }
            : this.runtimeSelectionChangedError();
        }
        if (
          isPythonEnvironmentResolutionTerminalError(error) &&
          error.code !== "python_environment_resolution_timeout" &&
          error.code !== "python_environment_resolution_workspace_untrusted"
        ) {
          return this.runtimeSelectionChangedError();
        }
        throw error;
      } finally {
        resolutionCancellation?.dispose();
      }
    }
    if (options.cancellation?.isCancellationRequested) {
      this.stopRuntimeIfIdle(runtime);
      releaseRequestLease();
      return {
        kind: "cancelled",
        targetRequestId: "not-started",
        ...("viewRequestId" in runtimeRequest ? { viewRequestId: runtimeRequest.viewRequestId } : {})
      };
    }

    if (runtimeRequest.kind === "redoStep" && !vscode.workspace.isTrusted) {
      releaseRequestLease();
      return {
        kind: "error",
        code: "workspace_untrusted",
        message: "Trust this workspace before redoing a cleaning step.",
        recoverable: true,
        sessionId: runtimeRequest.sessionId,
        viewRequestId: runtimeRequest.viewRequestId
      };
    }
    return this.runtimeTransport.dispatch(runtime, proc, runtimeRequest, options, releaseRequestLease);
  }

  restart(reason = "Open Wrangler runtime restarted."): void {
    for (const runtime of this.runtimeSlots.values()) this.restartRuntime(runtime, reason);
  }

  reportDiagnostic(message: string): void {
    this.output.appendLine(message);
  }

  onIdle(): void {
    for (const runtime of this.runtimeSlots.values()) {
      if (runtime.process || runtime.processStart || runtime.sessionIds.size > 0) {
        this.stopRuntime(runtime, "Open Wrangler runtime stopped after its last session closed.");
      }
    }
  }

  clearRuntimeSelection(): void {
    if (
      this.dependencyInstallOperation?.authorizationSelection ||
      this.dependencyRecoveryOperation?.authorizationSelection
    ) {
      this.dependencyAuthorizationEpoch += 1;
    }
    this.invalidateRuntimeSelection("Python runtime selection changed.");
  }

  private invalidateRuntimeSelection(reason: string, force = false): void {
    const keys = new Set([
      ...this.environmentSelections.keys(),
      ...this.runtimeSlots.keys(),
      ...(this.lastMissingDependencies ? [this.lastMissingDependencies.selection.key] : [])
    ]);
    if (!force && keys.size === 0 && this.dependencyProbes.isEmpty && !this.lastMissingDependencies) {
      return;
    }
    this.dependencyProbes.invalidateAll();
    this.invalidateSelectionScopes(keys, reason, force);
  }

  private invalidateSelectionScopes(keys: ReadonlySet<string>, reason: string, force = false): void {
    const affected = [...keys].filter((key) => {
      const runtime = this.runtimeSlots.get(key);
      return (
        force ||
        this.environmentSelections.has(key) ||
        this.lastMissingDependencies?.selection.key === key ||
        Boolean(runtime && !this.isInactiveScope(runtime))
      );
    });
    if (affected.length === 0) return;

    this.selectionEpoch += 1;
    for (const key of affected) {
      this.selectionEpochs.set(key, (this.selectionEpochs.get(key) ?? 0) + 1);
      const selection = this.environmentSelections.get(key);
      const hadActiveMissingTarget = this.lastMissingDependencies?.selection === selection;
      if (selection) {
        this.abortEnvironmentSelection(selection, new PythonEnvironmentResolutionSupersededError());
        this.environmentSelections.delete(key);
        for (const dependencyKey of selection.dependencyKeys) {
          this.dependencyProbes.invalidateKey(dependencyKey);
        }
      }
      if (this.lastMissingDependencies?.selection.key === key) this.lastMissingDependencies = undefined;
      const runtime = this.runtimeSlots.get(key);
      if (runtime && !this.disposed) {
        if (hadActiveMissingTarget || !this.isInactiveScope(runtime)) {
          this.stopRuntime(runtime, reason);
        } else {
          this.evictInactiveScope(runtime);
        }
      }
    }
    this.trimInactiveScopes();
  }

  async installMissingDependencies(): Promise<boolean> {
    return this.beginDependencyInstallation();
  }

  async prepareFileAutoFallback(
    source: SessionSource,
    options: BridgeRequestOptions = {}
  ): Promise<FileAutoFallback | ErrorResponse | undefined> {
    if (source.kind !== "file") return undefined;
    if (this.disposed) throw new PythonEnvironmentResolutionDisposedError();
    if (options.cancellation?.isCancellationRequested) throw new PythonEnvironmentResolutionCancelledError();
    if (automaticBackends(source).length === 0) {
      return {
        isCurrent: () => !this.disposed && vscode.workspace.isTrusted && !options.cancellation?.isCancellationRequested
      };
    }
    const resource = sourceResource(source);
    const release = this.retainRuntime(this.runtimeSlot(pythonSelectionScope(resource).key));
    const selection = this.environmentSelection(resource);
    const current = (): boolean =>
      !this.disposed &&
      vscode.workspace.isTrusted &&
      !options.cancellation?.isCancellationRequested &&
      this.isCurrentEnvironmentSelection(selection);
    let cancellation: vscode.Disposable | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancellation = options.cancellation?.onCancellationRequested(() =>
        reject(new PythonEnvironmentResolutionCancelledError())
      );
      if (options.cancellation?.isCancellationRequested) reject(new PythonEnvironmentResolutionCancelledError());
    });
    // A caller can stop waiting without cancelling another open's shared selection.
    // Retain the scope until the underlying preparation has actually settled.
    const preparation = this.prepareRequestForDispatch({
      kind: "openSession",
      source,
      pageSize: 1,
      columnOffset: 0,
      columnLimit: 1
    }).finally(release);
    try {
      const prepared = await Promise.race([preparation, cancelled]);
      if (!current()) return this.runtimeSelectionChangedError();
      if (prepared.request.kind !== "error") return undefined;
      if (prepared.request.code !== "missing_dependencies") return prepared.request;
      return { isCurrent: current };
    } catch (error) {
      if (!(error instanceof PythonEnvironmentUnavailableError)) throw error;
      if (!current()) return this.runtimeSelectionChangedError();
      return { isCurrent: () => current() && !selection.resolvedEnvironment };
    } finally {
      cancellation?.dispose();
    }
  }

  async installFileDependencies(
    source: SessionSource,
    backend: DataBackend | undefined,
    options: BridgeRequestOptions = {}
  ): Promise<boolean | ErrorResponse> {
    if (
      source.kind !== "file" ||
      this.disposed ||
      !vscode.workspace.isTrusted ||
      options.cancellation?.isCancellationRequested
    ) {
      return false;
    }
    const release = this.retainRuntime(this.runtimeSlot(pythonSelectionScope(sourceResource(source)).key));
    try {
      const prepared = await this.prepareRequestForDispatch({
        kind: "openSession",
        source,
        backend,
        pageSize: 1,
        columnOffset: 0,
        columnLimit: 1
      });
      if (this.disposed || !vscode.workspace.isTrusted || options.cancellation?.isCancellationRequested) return false;
      if (prepared.request.kind === "openSession") return true;
      if (!prepared.missingTarget) return prepared.request.kind === "error" ? prepared.request : false;
      return await this.beginDependencyInstallation({
        target: prepared.missingTarget,
        cancellation: options.cancellation
      });
    } finally {
      release();
    }
  }

  async installTrustedPickleDependencies(preflight: TrustedPicklePythonPreflight): Promise<boolean> {
    const owner = this.trustedPicklePreflights.get(preflight);
    if (!owner?.missingTarget || !this.isTrustedPicklePreflightOwnerCurrent(owner)) return false;
    return this.beginDependencyInstallation({ preflight, target: owner.missingTarget });
  }

  async preflightTrustedPickleConversion(
    resource: vscode.Uri,
    expected?: TrustedPicklePythonPreflight
  ): Promise<TrustedPicklePythonPreflight> {
    if (this.disposed) throw new Error("Open Wrangler cannot convert a pickle after its Python bridge disposed.");
    if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before converting a pickle.");
    const expectedOwner = expected ? this.trustedPicklePreflights.get(expected) : undefined;
    if (expected && (!expectedOwner || expectedOwner.selection.key !== pythonSelectionScope(resource).key)) {
      throw new Error("The trusted pickle conversion target is no longer available.");
    }

    const runtime = this.runtimeSlot(pythonSelectionScope(resource).key);
    const release = this.retainRuntime(runtime);
    try {
      const selection = this.environmentSelection(resource);
      const environment = await selection.promise;
      if (!this.isCurrentEnvironmentSelection(selection)) throw new PythonEnvironmentResolutionSupersededError();
      if (
        expectedOwner &&
        pythonEnvironmentIdentityKey(environment) !== pythonEnvironmentIdentityKey(expectedOwner.environment)
      ) {
        throw new PythonEnvironmentResolutionSupersededError();
      }
      if (this.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
        throw new Error(`Open Wrangler is changing Python dependencies in ${environment.executable}.`);
      }
      const guardError = await this.dependencyGuardErrorForEnvironment(environment, selection);
      if (guardError) throw new Error([guardError.message, guardError.detail].filter(Boolean).join(" "));
      if (!this.isCurrentEnvironmentSelection(selection)) throw new PythonEnvironmentResolutionSupersededError();

      const dependencies = trustedPickleConversionDependencies();
      const probe = this.dependencyProbes.probe(environment, dependencies);
      selection.dependencyKeys.add(probe.key);
      const outcome = probe.result instanceof Promise ? await probe.result : probe.result;
      if (!outcome.isCurrent() || !this.isCurrentEnvironmentSelection(selection)) {
        throw new PythonEnvironmentResolutionSupersededError();
      }
      if (this.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
        throw new PythonEnvironmentResolutionSupersededError();
      }

      const missing = [...outcome.missing];
      let missingTarget: MissingDependencies | undefined;
      if (missing.length > 0) {
        const missingSet = new Set(missing);
        missingTarget = {
          environment,
          dependencies: dependencies
            .filter((dependency) => missingSet.has(dependency.installSpec))
            .map((dependency) => ({ ...dependency })),
          requirements: missing,
          selection,
          selectionEpoch: selection.epoch
        };
      }

      const preflight = Object.freeze({
        executable: environment.executable,
        version: environment.version,
        source: environment.source,
        missing: Object.freeze(missing)
      });
      this.trustedPicklePreflights.set(preflight, { selection, environment, missingTarget });
      return preflight;
    } catch (error) {
      if (error instanceof DetachedDependencyProbeError) throw new PythonEnvironmentResolutionSupersededError();
      throw error;
    } finally {
      release();
    }
  }

  isTrustedPicklePreflightCurrent(preflight: TrustedPicklePythonPreflight): boolean {
    const owner = this.trustedPicklePreflights.get(preflight);
    return Boolean(owner && this.isTrustedPicklePreflightOwnerCurrent(owner));
  }

  async revalidateTrustedPicklePreflight(preflight: TrustedPicklePythonPreflight): Promise<boolean> {
    const owner = this.trustedPicklePreflights.get(preflight);
    if (!owner || !this.isTrustedPicklePreflightOwnerCurrent(owner)) return false;
    let current: PythonEnvironment;
    try {
      current = await resolvePythonEnvironment(this.context, owner.selection.resource, this.environmentApiBroker, {
        isCurrent: () => this.isTrustedPicklePreflightOwnerCurrent(owner),
        isTrusted: () => vscode.workspace.isTrusted
      });
    } catch {
      return false;
    }
    return (
      this.isTrustedPicklePreflightOwnerCurrent(owner) &&
      pythonEnvironmentIdentityKey(current) === pythonEnvironmentIdentityKey(owner.environment)
    );
  }

  withTrustedPicklePreflightLease<T>(preflight: TrustedPicklePythonPreflight, run: () => Promise<T>): Promise<T> {
    const owner = this.trustedPicklePreflights.get(preflight);
    if (!owner || !this.isTrustedPicklePreflightOwnerCurrent(owner)) {
      return Promise.reject(new Error("The selected Python runtime changed before pickle conversion started."));
    }
    return this.withPythonEnvironmentReadLease(owner.environment, run);
  }

  private withPythonEnvironmentReadLease<T>(environment: PythonEnvironment, run: () => Promise<T>): Promise<T> {
    const key = pythonPackageEnvironmentKey(environment);
    if (this.dependencyMutations.has(key)) {
      return Promise.reject(new Error(`Open Wrangler is changing Python dependencies in ${environment.executable}.`));
    }
    this.pythonEnvironmentReadLeases.set(key, (this.pythonEnvironmentReadLeases.get(key) ?? 0) + 1);
    let task: Promise<T>;
    try {
      task = run();
    } catch (error) {
      this.releasePythonEnvironmentReadLease(key);
      return Promise.reject(error);
    }
    return task.finally(() => this.releasePythonEnvironmentReadLease(key));
  }

  private releasePythonEnvironmentReadLease(key: string): void {
    const remaining = (this.pythonEnvironmentReadLeases.get(key) ?? 1) - 1;
    if (remaining > 0) this.pythonEnvironmentReadLeases.set(key, remaining);
    else this.pythonEnvironmentReadLeases.delete(key);
  }

  private isTrustedPicklePreflightOwnerCurrent(owner: TrustedPicklePreflightOwner): boolean {
    return (
      !this.disposed &&
      vscode.workspace.isTrusted &&
      this.isCurrentEnvironmentSelection(owner.selection) &&
      owner.selection.resolvedEnvironment === owner.environment &&
      !this.dependencyMutations.has(pythonPackageEnvironmentKey(owner.environment))
    );
  }

  revalidateRuntimeDependencies(): Promise<boolean> {
    return revalidateRuntimeDependenciesWorkflow(this.dependencyHost());
  }

  async declineMissingDependencyInstallForTesting(): Promise<boolean> {
    if (process.env.OPEN_WRANGLER_EXTENSION_TESTS !== "1") {
      throw new Error("Dependency-install decline is available only to the Open Wrangler test harness.");
    }
    const missing = this.lastMissingDependencies;
    if (!missing || missing.requirements.length === 0) {
      void vscode.window.showInformationMessage("Open Wrangler has no unresolved runtime dependencies.");
      return false;
    }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showErrorMessage("Trust this workspace before installing Python dependencies.");
    }
    return false;
  }

  private beginDependencyInstallation(bound?: {
    preflight?: TrustedPicklePythonPreflight;
    cancellation?: CancellationTokenLike;
    target: MissingDependencies;
  }): Promise<boolean> {
    return beginDependencyInstallationWorkflow(this.dependencyHost(), bound);
  }

  private dependencyHost(): PythonBridgeDependencyHost {
    return this as unknown as PythonBridgeDependencyHost;
  }

  dispose(): void {
    void this.shutdown().catch(() => undefined);
  }

  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.shutdownBridge();
    return this.shutdownPromise;
  }

  private async shutdownBridge(): Promise<void> {
    this.disposed = true;
    for (const controller of [...(this.excelSheetReads ?? []), ...(this.duckDBTableReads ?? [])]) {
      controller.abort(new Error("Open Wrangler runtime bridge disposed during Python metadata discovery."));
    }
    const dependencyInstall = this.dependencyInstallOperation;
    const failures: unknown[] = [];
    const dependencyGuardCommands = [...(this.activeDependencyGuardCommands ?? [])];
    for (const command of dependencyGuardCommands) {
      try {
        command.unref();
      } catch (error) {
        failures.push(error);
      }
    }
    const selectionKeys = new Set([
      ...this.environmentSelections.keys(),
      ...(this.lastMissingDependencies ? [this.lastMissingDependencies.selection.key] : [])
    ]);
    if (selectionKeys.size > 0) {
      this.selectionEpoch += 1;
      for (const key of selectionKeys) {
        this.selectionEpochs.set(key, (this.selectionEpochs.get(key) ?? 0) + 1);
      }
    }
    for (const selection of this.environmentSelections.values()) {
      this.abortEnvironmentSelection(selection, new PythonEnvironmentResolutionDisposedError());
    }
    this.environmentSelections.clear();
    this.dependencyProbes.invalidateAll();
    this.lastMissingDependencies = undefined;

    try {
      this.configurationSubscription.dispose();
    } catch (error) {
      failures.push(error);
    }
    try {
      this.environmentApiBroker?.dispose();
    } catch (error) {
      failures.push(error);
    }
    const runtimes = [...this.runtimeSlots.values()];
    const runtimeStartFailures: unknown[] = [];
    for (const runtime of runtimes) {
      try {
        this.stopRuntime(runtime, "Open Wrangler runtime stopped.");
      } catch (error) {
        runtimeStartFailures.push(error);
      }
    }

    let dependencyInstallExit: Promise<void> | undefined;
    if (dependencyInstall?.process) {
      if (!dependencyInstall.process.didAuthorize()) {
        try {
          dependencyInstall.process.abortBeforeWrites();
        } catch (error) {
          this.output.appendLine(
            `Dependency guard pre-write abort during shutdown failed: ${dependencyGuardFailureReason(error)}`
          );
        }
      }
      if (dependencyInstall.uncertainty) {
        dependencyInstallExit = Promise.reject(dependencyInstall.uncertainty);
      } else {
        dependencyInstallExit = this.waitForDependencyInstallExit(
          dependencyInstall.process,
          DEPENDENCY_INSTALL_SHUTDOWN_WAIT_MS
        ).catch((error: unknown) => {
          dependencyInstall.phase = "uncertain";
          dependencyInstall.uncertainty ??= error;
          throw dependencyInstall.uncertainty;
        });
      }
    }
    const [dependencyInstallResult, ...runtimeStopResults] = await Promise.allSettled([
      dependencyInstallExit ?? Promise.resolve(),
      ...runtimes.map((runtime) => runtime.processStop ?? Promise.resolve())
    ]);
    if (dependencyInstallResult.status === "rejected") failures.push(dependencyInstallResult.reason);
    failures.push(...runtimeStartFailures);
    for (const result of runtimeStopResults) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    try {
      this.output.dispose();
    } catch (error) {
      failures.push(error);
    }

    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, "Open Wrangler Python bridge shutdown encountered multiple failures.");
    }
  }

  private runtimeSlot(key: string): RuntimeSlot {
    return this.runtimeScopes.runtime(key);
  }

  private retainRuntime(runtime: RuntimeSlot): () => void {
    return this.runtimeScopes.retain(runtime);
  }

  private trimInactiveScopes(): void {
    this.runtimeScopes.trimInactive();
  }

  private evictInactiveScope(runtime: RuntimeSlot): boolean {
    return this.runtimeScopes.evictInactive(runtime);
  }

  private isInactiveScope(runtime: RuntimeSlot): boolean {
    return this.runtimeScopes.isInactive(runtime);
  }

  private restartRuntime(runtime: RuntimeSlot, reason: string): void {
    this.stopRuntime(runtime, reason, 0);
  }

  private stopRuntime(runtime: RuntimeSlot, reason: string, gracefulTimeoutMs?: number): void {
    try {
      this.output.appendLine(`${reason} [Python scope: ${runtime.key}]`);
    } catch {
      // Lifecycle cleanup must continue even if the diagnostic channel is unavailable.
    }
    runtime.runtimeEpoch += 1;
    const proc = runtime.process;
    const packageEnvironmentKey = runtime.processSelection
      ? pythonPackageEnvironmentKey(runtime.processSelection.environment)
      : undefined;
    if (proc) this.trackProcessStop(runtime, proc, gracefulTimeoutMs, packageEnvironmentKey);
    runtime.process = undefined;
    runtime.processStart = undefined;
    runtime.processSelection = undefined;
    runtime.processStartSelection = undefined;
    runtime.runtimeExitError = undefined;
    this.sessionOwnership.releaseRuntime(runtime);
    this.runtimeTransport.rejectRuntime(runtime, new Error(reason));
    this.trimInactiveScopes();
  }

  private stopRuntimeIfIdle(runtime: RuntimeSlot): void {
    if (runtime.sessionIds.size > 0 || runtime.provisionalSessionIds.size > 0 || runtime.pendingIds.size > 0) {
      return;
    }
    if (runtime.process || runtime.processStart) {
      this.stopRuntime(runtime, "Open Wrangler runtime stopped after its last session closed.");
    } else {
      this.trimInactiveScopes();
    }
  }

  private async ensureProcess(
    runtime: RuntimeSlot,
    desired: ProcessSelection
  ): Promise<ChildProcessWithoutNullStreams> {
    const release = this.retainRuntime(runtime);
    try {
      return await this.ensureProcessRetained(runtime, desired);
    } finally {
      release();
    }
  }

  private async ensureProcessRetained(
    runtime: RuntimeSlot,
    desired: ProcessSelection
  ): Promise<ChildProcessWithoutNullStreams> {
    this.assertDependencyEnvironmentAvailable(desired.environment);
    const initialEpoch = runtime.runtimeEpoch;
    const stopping = runtime.processStop;
    if (stopping && !runtime.process && !runtime.processStart) {
      try {
        await stopping;
      } catch (error) {
        throw new Error(
          `Open Wrangler could not confirm shutdown of its previous Python runtime: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (this.disposed || initialEpoch !== runtime.runtimeEpoch) {
        throw new Error("Open Wrangler runtime start was cancelled.");
      }
    }
    for (;;) {
      this.assertDependencyEnvironmentAvailable(desired.environment);
      if (!this.isCurrentEnvironmentSelection(desired.selection)) {
        throw new Error("Open Wrangler runtime selection changed before process startup.");
      }
      if (runtime.process) {
        if (
          runtime.processSelection?.selection === desired.selection &&
          samePythonExecutable(runtime.processSelection.environment.executable, desired.environment.executable)
        ) {
          return runtime.process;
        }
        this.stopRuntime(
          runtime,
          `Python environment changed from ${runtime.processSelection?.environment.executable ?? "unknown"} to ${desired.environment.executable}; rotating the Open Wrangler runtime.`
        );
      }
      const pendingStart = runtime.processStart;
      if (pendingStart) {
        try {
          const proc = await pendingStart;
          if (
            runtime.processStartSelection?.selection === desired.selection ||
            runtime.processSelection?.selection === desired.selection
          ) {
            return proc;
          }
        } catch (error) {
          if (!this.isCurrentEnvironmentSelection(desired.selection)) {
            throw new Error("Open Wrangler runtime selection changed while process startup was pending.");
          }
          throw error;
        }
        continue;
      }
      if (runtime.processStop) {
        try {
          await runtime.processStop;
        } catch (error) {
          throw new Error(
            `Open Wrangler could not confirm shutdown of its previous Python runtime: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        continue;
      }

      const epoch = runtime.runtimeEpoch;
      const start = this.startProcess(runtime, epoch, desired);
      runtime.processStart = start;
      runtime.processStartSelection = desired;
      try {
        return await start;
      } finally {
        if (runtime.processStart === start) {
          runtime.processStart = undefined;
          runtime.processStartSelection = undefined;
        }
      }
    }
  }

  private async startProcess(
    runtime: RuntimeSlot,
    epoch: number,
    processSelection: ProcessSelection
  ): Promise<ChildProcessWithoutNullStreams> {
    const release = this.retainRuntime(runtime);
    try {
      return await this.startProcessRetained(runtime, epoch, processSelection);
    } finally {
      release();
    }
  }

  private async startProcessRetained(
    runtime: RuntimeSlot,
    epoch: number,
    processSelection: ProcessSelection
  ): Promise<ChildProcessWithoutNullStreams> {
    this.assertDependencyEnvironmentAvailable(processSelection.environment);
    const stopping = runtime.processStop;
    if (stopping) {
      try {
        await stopping;
      } catch (error) {
        throw new Error(
          `Open Wrangler could not confirm shutdown of its previous Python runtime: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (stopping && (this.disposed || epoch !== runtime.runtimeEpoch)) {
      throw new Error("Open Wrangler runtime start was cancelled.");
    }
    if (
      runtime.process &&
      runtime.processSelection?.selection === processSelection.selection &&
      samePythonExecutable(runtime.processSelection.environment.executable, processSelection.environment.executable)
    ) {
      return runtime.process;
    }

    runtime.runtimeExitError = undefined;
    runtime.stderrBuffer = "";

    const environment = processSelection.environment;
    if (
      this.disposed ||
      epoch !== runtime.runtimeEpoch ||
      !this.isCurrentEnvironmentSelection(processSelection.selection)
    ) {
      throw new Error("Open Wrangler runtime start was cancelled.");
    }
    this.assertDependencyEnvironmentAvailable(environment);
    if (runtime.process) {
      if (
        runtime.processSelection?.selection === processSelection.selection &&
        samePythonExecutable(runtime.processSelection.environment.executable, environment.executable)
      ) {
        return runtime.process;
      }
      throw new Error("A different Open Wrangler Python runtime became active during process startup.");
    }
    const pythonPath = environment.executable;
    if (!isFullyQualifiedPythonPath(pythonPath)) {
      throw new Error("Open Wrangler runtime startup requires an absolute Python executable path.");
    }
    const runtimeRoot = path.join(this.context.extensionPath, "python");

    const proc = this.spawnProcess(pythonPath, ["-s", "-m", "openwrangler_runtime.server"], {
      cwd: this.context.extensionPath,
      env: {
        ...buildPythonProcessEnvironment(),
        PYTHONPATH: runtimeRoot
      },
      shell: false,
      windowsHide: true
    });
    // Write callbacks and bounded shutdown own failures; retain this listener for queued errors after retirement.
    proc.stdin.on("error", () => undefined);
    this.generation += 1;
    this.output.appendLine(
      `Starting protocol v${PROTOCOL_VERSION} runtime with ${pythonPath} (Python ${environment.version}, ${environment.source}, generation ${this.generation}, scope ${runtime.key}).`
    );

    const stdout = new BoundedPythonStdoutLineFramer({
      onLine: (line) => this.runtimeTransport.handleLine(runtime, proc, line),
      onFailure: (error) => {
        if (runtime.process === proc) this.restartRuntime(runtime, error.message);
      }
    });
    proc.stdout.on("data", (chunk: unknown) => stdout.accept(chunk));
    proc.stdout.on("end", () => {
      stdout.end();
      if (runtime.process === proc) {
        this.restartRuntime(runtime, "Open Wrangler Python runtime stdout ended unexpectedly.");
      }
    });
    proc.stdout.on("error", () => stdout.streamError());
    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (runtime.process === proc) {
        runtime.stderrBuffer = `${runtime.stderrBuffer}${text}`.slice(-8000);
      }
      this.output.append(text);
    });
    proc.on("error", (error) =>
      this.handleProcessFailure(runtime, proc, this.runtimeUnavailableError(runtime, error, pythonPath))
    );
    proc.on("exit", (code, signal) => {
      stdout.dispose();
      this.handleProcessFailure(
        runtime,
        proc,
        this.runtimeUnavailableError(
          runtime,
          new Error(`Runtime exited with code ${code ?? "unknown"}${signal ? ` and signal ${signal}` : ""}.`),
          pythonPath
        )
      );
    });

    runtime.process = proc;
    runtime.processSelection = processSelection;
    return proc;
  }

  private trackProcessStop(
    runtime: RuntimeSlot,
    proc: ChildProcessWithoutNullStreams,
    gracefulTimeoutMs?: number,
    packageEnvironmentKey?: string
  ): void {
    const release = this.retainRuntime(runtime);
    const current = stopChildProcessGracefully(proc, gracefulTimeoutMs);
    const exactExit = waitForRuntimeProcessExit(proc);
    const previous = runtime.processStop;
    const stopping = previous ? joinProcessStops(previous, current) : current;
    runtime.stoppingProcesses.set(proc, { packageEnvironmentKey, shutdown: current, exit: exactExit });
    runtime.processStop = stopping;
    let owned = true;
    const releaseOwnedStop = (): void => {
      if (!owned) return;
      owned = false;
      runtime.stoppingProcesses.delete(proc);
      if (runtime.stoppingProcesses.size === 0) runtime.processStop = undefined;
      release();
    };
    void exactExit.then(releaseOwnedStop);
    void current.then(releaseOwnedStop, (error: unknown) => {
      try {
        this.output.appendLine(
          `Open Wrangler could not confirm Python runtime shutdown: ${error instanceof Error ? error.message : String(error)}`
        );
      } catch {
        // Disposal may close the output channel before a bounded shutdown settles.
      }
    });
    void stopping.catch(() => undefined);
  }

  private handleProcessFailure(runtime: RuntimeSlot, proc: ChildProcessWithoutNullStreams, error: Error): void {
    if (runtime.process !== proc) return;
    runtime.runtimeExitError = error;
    runtime.process = undefined;
    runtime.processSelection = undefined;
    this.sessionOwnership.releaseRuntime(runtime);
    this.output.appendLine(error.message);
    this.runtimeTransport.rejectRuntime(runtime, error);
    this.trimInactiveScopes();
  }

  private unknownSessionError(request: Extract<OpenWranglerRequest, { sessionId: string }>): ErrorResponse {
    return {
      kind: "error",
      code: "unknown_session",
      message: `Open Wrangler runtime session ${request.sessionId} is not available.`,
      recoverable: true,
      sessionId: request.sessionId,
      viewRequestId: "viewRequestId" in request ? request.viewRequestId : undefined
    };
  }

  private abortEnvironmentSelection(
    selection: EnvironmentSelection,
    reason:
      | PythonEnvironmentResolutionCancelledError
      | PythonEnvironmentResolutionDisposedError
      | PythonEnvironmentResolutionSupersededError
  ): boolean {
    if (selection.resolvedEnvironment || selection.resolutionController.signal.aborted) return false;
    selection.resolutionController.abort(reason);
    return true;
  }

  private environmentSelection(resource?: vscode.Uri): EnvironmentSelection {
    const scope = pythonSelectionScope(resource);
    const existing = this.environmentSelections.get(scope.key);
    if (existing && !existing.retryable) return existing;

    const resolutionController = new AbortController();
    const owner: { selection?: EnvironmentSelection } = {};
    let armed = false;
    const promise = resolvePythonEnvironment(this.context, resource, this.environmentApiBroker, {
      signal: resolutionController.signal,
      isCurrent: () =>
        !armed ||
        (!this.disposed &&
          this.environmentSelections.get(scope.key) === owner.selection &&
          owner.selection?.epoch === (this.selectionEpochs.get(scope.key) ?? 0)),
      isTrusted: () => vscode.workspace.isTrusted
    });
    const selection: EnvironmentSelection = existing ?? {
      key: scope.key,
      epoch: this.selectionEpochs.get(scope.key) ?? 0,
      resource,
      workspaceFolder: scope.workspaceFolder,
      promise,
      resolutionController,
      dependencyKeys: new Set()
    };
    selection.promise = promise;
    selection.resolutionController = resolutionController;
    selection.retryable = false;
    owner.selection = selection;
    this.environmentSelections.set(scope.key, selection);
    armed = true;
    void promise.then(
      (environment) => {
        if (!this.disposed && this.environmentSelections.get(scope.key) === selection) {
          selection.resolvedEnvironment = environment;
        }
      },
      () => {
        if (this.environmentSelections.get(scope.key) === selection) {
          // Retry an unresolved selection without retiring another open's absence
          // receipt. Real selection changes and normal scope eviction still retire it.
          if (resolutionController.signal.aborted) this.environmentSelections.delete(scope.key);
          else selection.retryable = true;
          this.trimInactiveScopes();
        }
      }
    );
    return selection;
  }

  private async processSelectionFor(request: OpenWranglerRequest): Promise<ProcessSelection> {
    const resource = request.kind === "openSession" ? sourceResource(request.source) : undefined;
    const runtime = this.runtimeSlot(pythonSelectionScope(resource).key);
    const release = this.retainRuntime(runtime);
    try {
      const selection = this.environmentSelection(resource);
      return { selection, environment: await selection.promise };
    } finally {
      release();
    }
  }

  private isCurrentEnvironmentSelection(selection: EnvironmentSelection): boolean {
    return this.environmentSelections.get(selection.key) === selection;
  }

  private handlePythonEnvironmentSelectionChange(event: PythonEnvironmentSelectionChangeEvent): void {
    if (this.disposed) return;
    const authorizedSelection =
      this.dependencyInstallOperation?.authorizationSelection ??
      this.dependencyRecoveryOperation?.authorizationSelection;
    const affectsAuthorizedInstall = Boolean(
      authorizedSelection &&
      authorizedSelection.resolvedEnvironment?.source === "pythonExtension" &&
      getSetting("pythonPath", "", authorizedSelection.resource).trim().length === 0 &&
      pythonSelectionEventAffects(event, authorizedSelection)
    );
    const affected = new Set(
      [...this.environmentSelections.values()]
        .filter(
          (selection) =>
            pythonSelectionEventAffects(event, selection) &&
            getSetting("pythonPath", "", selection.resource).trim().length === 0
        )
        .map((selection) => selection.key)
    );
    if (affectsAuthorizedInstall) this.dependencyAuthorizationEpoch += 1;
    if (affected.size > 0) {
      this.invalidateSelectionScopes(
        affected,
        "The active Python extension environment changed; restarting Open Wrangler so sessions can replay safely.",
        true
      );
    }
  }

  private async prepareRequest(request: OpenWranglerRequest): Promise<OpenWranglerRequest | ErrorResponse> {
    const runtime = this.runtimeSlot(
      pythonSelectionScope(request.kind === "openSession" ? sourceResource(request.source) : undefined).key
    );
    const release = this.retainRuntime(runtime);
    try {
      return (await this.prepareRequestForDispatch(request)).request;
    } finally {
      release();
    }
  }

  private async prepareRequestForDispatch(request: OpenWranglerRequest): Promise<PreparedRequest> {
    if (request.kind !== "openSession") return { request };
    if (request.backend) {
      if (!isFileDataBackend(request.backend)) {
        return {
          request: {
            kind: "error",
            code: "unsupported_backend",
            message: "This Python runtime does not support the selected dataframe backend.",
            detail: "Choose a supported Python engine or open the dataframe from its native runtime.",
            recoverable: true
          }
        };
      }
      const capabilityFailure = backendImportCapabilityFailure(request.backend, request.source);
      if (capabilityFailure) {
        return {
          request: {
            kind: "error",
            code: "unsupported_import_options",
            message: capabilityFailure.message,
            detail: capabilityFailure.detail,
            recoverable: true
          }
        };
      }
    }
    const selection = this.environmentSelection(sourceResource(request.source));
    const environment = await selection.promise;
    if (!this.isCurrentEnvironmentSelection(selection)) return { request: this.runtimeSelectionChangedError() };
    const mutation = this.dependencyMutations.get(pythonPackageEnvironmentKey(environment));
    if (mutation) {
      return {
        request: {
          kind: "error",
          code: "runtime_selection_changed",
          message: `Open Wrangler is updating dependencies in ${environment.executable}.`,
          detail: "Wait for the confirmed install process to exit, then retry the request.",
          recoverable: true
        }
      };
    }
    const dependencyGuardError = await this.dependencyGuardErrorForEnvironment(environment, selection);
    if (dependencyGuardError) return { request: dependencyGuardError };
    if (!this.isCurrentEnvironmentSelection(selection)) return { request: this.runtimeSelectionChangedError() };
    if (this.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
      return { request: this.runtimeSelectionChangedError() };
    }
    const processSelection = { selection, environment };
    if (request.source.kind !== "file") return { request, processSelection };

    const backends = request.backend ? [request.backend] : automaticBackends(request.source);
    if (backends.length === 0) {
      return {
        request: {
          kind: "error",
          code: "unsupported_import_options",
          message: "No compatible Python backend supports this source.",
          detail: "Use the native R backend for R ecosystem formats, or choose a supported data source.",
          recoverable: true
        }
      };
    }
    const failures: Array<{ backend: DataBackend; missing: string[]; dependencies: readonly PythonDependency[] }> = [];
    for (const backend of backends) {
      if (!this.isCurrentEnvironmentSelection(selection)) return { request: this.runtimeSelectionChangedError() };
      const dependencies = requiredDependencies(backend, request.source);
      const packageEnvironmentKey = pythonPackageEnvironmentKey(environment);
      const probe = this.dependencyProbes.probe(environment, dependencies);
      selection.dependencyKeys.add(probe.key);
      let missing: string[];
      try {
        const outcome = probe.result instanceof Promise ? await probe.result : probe.result;
        if (!outcome.isCurrent()) return { request: this.runtimeSelectionChangedError() };
        missing = [...outcome.missing];
      } catch (error) {
        if (error instanceof DetachedDependencyProbeError) {
          return { request: this.runtimeSelectionChangedError() };
        }
        throw error;
      }
      if (!this.isCurrentEnvironmentSelection(selection)) return { request: this.runtimeSelectionChangedError() };
      if (this.dependencyMutations.has(packageEnvironmentKey)) {
        return { request: this.runtimeSelectionChangedError() };
      }
      if (missing.length === 0) {
        if (this.lastMissingDependencies?.selection.key === selection.key) {
          this.lastMissingDependencies = undefined;
        }
        return { request: { ...request, backend }, processSelection };
      }
      failures.push({ backend, missing, dependencies });
    }
    if (!this.isCurrentEnvironmentSelection(selection)) return { request: this.runtimeSelectionChangedError() };
    const selectedFailure = failures[0];
    const selectedRequirements = [...(selectedFailure?.missing ?? [])];
    const selectedRequirementSet = new Set(selectedRequirements);
    const missingTarget: MissingDependencies = {
      environment,
      dependencies: (selectedFailure?.dependencies ?? [])
        .filter((dependency) => selectedRequirementSet.has(dependency.installSpec))
        .map((dependency) => ({ ...dependency })),
      requirements: selectedRequirements,
      selection,
      selectionEpoch: selection.epoch
    };
    this.lastMissingDependencies = missingTarget;
    const selectionOrigin =
      environment.source === "configuration"
        ? "openWrangler.pythonPath setting"
        : environment.source === "pythonExtension"
          ? "Python extension's active environment for this file"
          : "system Python fallback";
    const supportingPackageExplanation =
      selectedFailure?.backend === "duckdb" &&
      !missingTarget.dependencies.some((dependency) => dependency.importModule === "duckdb")
        ? " DuckDB is available. Open Wrangler also requires pytz for timezone-aware values."
        : "";
    return {
      missingTarget,
      request: {
        kind: "error",
        code: "missing_dependencies",
        message: `Open Wrangler is using Python ${environment.version} at "${environment.executable}" (${selectionOrigin}). It cannot open this source with ${backendDisplayName(selectedFailure?.backend)}. Missing or incompatible packages: ${selectedRequirements.join(", ")}.${supportingPackageExplanation} In the Command Palette, run Open Wrangler: Change Runtime to choose another interpreter, or Open Wrangler: Install Runtime Dependencies to review and confirm an installation.`,
        detail:
          "Install the required dependency from this error, or run Open Wrangler: Install Runtime Dependencies, then review and confirm the exact environment change.",
        recoverable: true
      }
    };
  }

  private runtimeSelectionChangedError(): ErrorResponse {
    return {
      kind: "error",
      code: "runtime_selection_changed",
      message: "The selected Python runtime changed while its dependencies were being checked.",
      detail: "Retry the request with the current Open Wrangler runtime selection.",
      recoverable: true
    };
  }

  private dependencyGuardHelperPath(): string {
    return dependencyGuardHelperPath(this.context);
  }

  private dependencyGuardStatusForEnvironment(environment: PythonEnvironment): Promise<DependencyGuardStatus> {
    return dependencyGuardStatusForEnvironment(this.dependencyHost(), environment);
  }

  private dependencyGuardErrorForEnvironment(
    environment: PythonEnvironment,
    selection: EnvironmentSelection
  ): Promise<ErrorResponse | undefined> {
    return dependencyGuardErrorForEnvironment(this.dependencyHost(), environment, selection);
  }

  private markDependencyEnvironmentUncertain(
    environment: PythonEnvironment,
    token: string | undefined,
    reason: unknown,
    selection?: EnvironmentSelection,
    selectionDetached = false
  ): void {
    markDependencyEnvironmentUncertain(this.dependencyHost(), environment, token, reason, selection, selectionDetached);
  }

  private assertDependencyEnvironmentAvailable(environment: PythonEnvironment): void {
    assertDependencyEnvironmentAvailable(this.dependencyHost(), environment);
  }

  private runtimeUnavailableError(runtime: RuntimeSlot, error?: unknown, pythonPath?: string): Error {
    const reason = error instanceof Error ? error.message : error ? String(error) : "runtime stream is not writable";
    const stderr = runtime.stderrBuffer.trim();
    const pathHint = pythonPath ? ` Python executable: ${pythonPath}.` : "";
    const stderrHint = stderr ? ` Runtime stderr: ${stderr}` : "";
    return new Error(
      `Open Wrangler could not talk to its Python runtime (${reason}).${pathHint}${stderrHint} ` +
        "Select a compatible Python 3.10-3.14 environment with the Open Wrangler: Change Runtime command."
    );
  }
}

function backendDisplayName(backend: DataBackend | undefined): string {
  if (backend === "duckdb") return "DuckDB";
  if (backend === "pandas") return "Pandas";
  return "Polars";
}

function sourceResource(source: SessionSource): vscode.Uri | undefined {
  if (source.uri) {
    try {
      return vscode.Uri.parse(source.uri, true);
    } catch {
      // Malformed URI metadata can still fall back to its concrete file path.
    }
  }
  return source.path ? vscode.Uri.file(source.path) : undefined;
}

function pythonSelectionScope(resource?: vscode.Uri): {
  key: string;
  workspaceFolder: vscode.WorkspaceFolder | undefined;
} {
  const workspaceFolder = resource ? vscode.workspace.getWorkspaceFolder?.(resource) : undefined;
  const scope = workspaceFolder?.uri ?? resource;
  return {
    key: scope ? scope.toString(true) : "<workspace-default>",
    workspaceFolder
  };
}

function pythonSelectionEventAffects(
  event: PythonEnvironmentSelectionChangeEvent,
  selection: EnvironmentSelection
): boolean {
  if (!event.resource) return true;
  if (isWorkspaceFolder(event.resource)) {
    return Boolean(selection.workspaceFolder && sameUri(selection.workspaceFolder.uri, event.resource.uri));
  }
  if (selection.resource && sameUri(selection.resource, event.resource)) return true;
  const eventWorkspaceFolder = vscode.workspace.getWorkspaceFolder?.(event.resource);
  return Boolean(
    selection.workspaceFolder &&
    eventWorkspaceFolder &&
    sameUri(selection.workspaceFolder.uri, eventWorkspaceFolder.uri)
  );
}

function isWorkspaceFolder(resource: vscode.Uri | vscode.WorkspaceFolder): resource is vscode.WorkspaceFolder {
  return "uri" in resource;
}

function sameUri(left: vscode.Uri, right: vscode.Uri): boolean {
  return left.toString(true) === right.toString(true);
}

function waitForRuntimeProcessExit(proc: ChildProcessWithoutNullStreams): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    proc.once("exit", () => resolve());
  });
}
