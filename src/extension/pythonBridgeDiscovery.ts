import * as path from "node:path";
import * as vscode from "vscode";
import {
  isRemoteSource,
  type DataBackend,
  type ErrorResponse,
  type OpenWranglerRequest,
  type SessionSource
} from "../shared/protocol";
import type { BridgeRequestOptions, DatabaseExplorerDiscovery, DuckDBTableDiscovery } from "./dataBridge";
import { discoverDatabaseObjects as discoverDatabaseExplorerObjects } from "./files/databaseExplorerDiscovery";
import { discoverDuckDBTableNames } from "./files/duckdbTableNames";
import { discoverExcelSheetNames } from "./files/excelSheetNames";
import type {
  DependencyInstallOperation,
  EnvironmentSelection,
  MissingDependencies,
  ProcessSelection,
  RuntimeSlot,
  TrustedPicklePreflightOwner,
  TrustedPicklePythonPreflight
} from "./pythonBridgeDependencies";
import {
  DetachedDependencyProbeError,
  type PythonDependencyProbeRegistry,
  pythonEnvironmentIdentityKey,
  pythonPackageEnvironmentKey
} from "./pythonDependencyState";
import {
  PythonEnvironmentApiBroker,
  PythonEnvironmentResolutionCancelledError,
  PythonEnvironmentResolutionSupersededError,
  resolvePythonEnvironment,
  type PythonEnvironment
} from "./pythonEnvironment";
import { trustedPickleConversionDependencies } from "./pythonEnvironmentModel";
import type { PythonSessionOwnership } from "./pythonSessionOwnership";

export interface PythonBridgeDiscoveryHost {
  readonly context: vscode.ExtensionContext;
  readonly output: vscode.OutputChannel;
  readonly environmentApiBroker: PythonEnvironmentApiBroker;
  readonly sessionOwnership: PythonSessionOwnership<RuntimeSlot>;
  readonly dependencyProbes: PythonDependencyProbeRegistry;
  readonly dependencyMutations: Map<string, DependencyInstallOperation>;
  readonly excelSheetReads: Set<AbortController>;
  readonly duckDBTableReads: Set<AbortController>;
  readonly trustedPicklePreflights: WeakMap<TrustedPicklePythonPreflight, TrustedPicklePreflightOwner>;
  isDisposed(): boolean;
  runtimeSlot(key: string): RuntimeSlot;
  retainRuntime(runtime: RuntimeSlot): () => void;
  environmentSelection(resource?: vscode.Uri): EnvironmentSelection;
  isCurrentEnvironmentSelection(selection: EnvironmentSelection): boolean;
  abortEnvironmentSelection(selection: EnvironmentSelection, error: PythonEnvironmentResolutionCancelledError): void;
  prepareRequestForDispatch(request: OpenWranglerRequest): Promise<{
    readonly request: OpenWranglerRequest | ErrorResponse;
    readonly processSelection?: ProcessSelection;
  }>;
  dependencyGuardErrorForEnvironment(
    environment: PythonEnvironment,
    selection: EnvironmentSelection
  ): Promise<ErrorResponse | undefined>;
  withPythonEnvironmentReadLease<T>(environment: PythonEnvironment, run: () => Promise<T>): Promise<T>;
  isTrustedPicklePreflightOwnerCurrent(owner: TrustedPicklePreflightOwner): boolean;
  sourceResource(source: SessionSource): vscode.Uri | undefined;
  selectionScopeKey(resource?: vscode.Uri): string;
}

export async function listExcelSheetsDiscovery(
  host: PythonBridgeDiscoveryHost,
  sessionId: string,
  source: SessionSource,
  backend: DataBackend,
  options: BridgeRequestOptions = {}
): Promise<readonly string[] | undefined> {
  if (
    host.isDisposed() ||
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
  const runtime = host.sessionOwnership.confirmedOwner(sessionId);
  const processSelection = runtime?.processSelection;
  if (
    !runtime?.process ||
    !processSelection ||
    host.selectionScopeKey(host.sourceResource(source)) !== runtime.key ||
    !host.isCurrentEnvironmentSelection(processSelection.selection)
  ) {
    return undefined;
  }

  const release = host.retainRuntime(runtime);
  const controller = new AbortController();
  host.excelSheetReads.add(controller);
  const cancellation = options.cancellation?.onCancellationRequested(() =>
    controller.abort(new Error("Excel worksheet discovery was cancelled."))
  );
  try {
    const names = await host.withPythonEnvironmentReadLease(processSelection.environment, () =>
      discoverExcelSheetNames({
        pythonPath: processSelection.environment.executable,
        extensionPath: host.context.extensionPath,
        sourcePath,
        backend,
        signal: controller.signal
      })
    );
    if (
      controller.signal.aborted ||
      host.isDisposed() ||
      !vscode.workspace.isTrusted ||
      host.sessionOwnership.confirmedOwner(sessionId) !== runtime ||
      runtime.processSelection !== processSelection ||
      !host.isCurrentEnvironmentSelection(processSelection.selection)
    ) {
      return undefined;
    }
    return names;
  } catch (error) {
    if (!controller.signal.aborted && !host.isDisposed()) {
      host.output.appendLine(
        `Could not list worksheets for ${source.label}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    return undefined;
  } finally {
    cancellation?.dispose();
    host.excelSheetReads.delete(controller);
    release();
  }
}

async function runDatabaseDiscovery<Result>(
  host: PythonBridgeDiscoveryHost,
  source: SessionSource,
  backend: "duckdb" | "sqlite",
  options: BridgeRequestOptions,
  execute: (
    environment: PythonEnvironment,
    sourcePath: string,
    signal: AbortSignal,
    isCurrent: () => boolean
  ) => Promise<Result>,
  errorContext: {
    readonly logPrefix: string;
    readonly errorCode: "duckdb_discovery_failed" | "sqlite_discovery_failed";
    readonly errorMessage: string;
  }
): Promise<Result | ErrorResponse | undefined> {
  const capturedSource = Object.freeze({ ...source });
  const selection = host.environmentSelection(host.sourceResource(capturedSource));
  const release = host.retainRuntime(host.runtimeSlot(selection.key));
  const controller = new AbortController();
  host.duckDBTableReads.add(controller);
  let packageEnvironmentKey: string | undefined;
  const cancellation = options.cancellation?.onCancellationRequested(() => {
    controller.abort();
    host.abortEnvironmentSelection(selection, new PythonEnvironmentResolutionCancelledError());
  });
  const isCurrent = (): boolean =>
    !host.isDisposed() &&
    vscode.workspace.isTrusted &&
    !controller.signal.aborted &&
    !options.cancellation?.isCancellationRequested &&
    host.isCurrentEnvironmentSelection(selection) &&
    (packageEnvironmentKey === undefined || !host.dependencyMutations.has(packageEnvironmentKey));

  try {
    let environment: PythonEnvironment;
    if (backend === "duckdb") {
      // Share ordinary file dependency admission without opening a runtime session.
      const prepared = await host.prepareRequestForDispatch({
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
      const mutation = host.dependencyMutations.get(pythonPackageEnvironmentKey(environment));
      if (mutation) {
        return {
          kind: "error",
          code: "runtime_selection_changed",
          message: `Open Wrangler is updating dependencies in ${environment.executable}.`,
          detail: "Wait for the confirmed install process to exit, then retry the request.",
          recoverable: true
        };
      }
      const dependencyGuardError = await host.dependencyGuardErrorForEnvironment(environment, selection);
      if (dependencyGuardError) return dependencyGuardError;
      if (!isCurrent()) return undefined;
      if (host.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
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
    const result = await host.withPythonEnvironmentReadLease(environment, () =>
      execute(environment, capturedSource.path!, controller.signal, isCurrent)
    );
    if (!isCurrent()) return undefined;
    return result;
  } catch (error) {
    if (!controller.signal.aborted && !host.isDisposed()) {
      host.output.appendLine(
        `${errorContext.logPrefix} ${source.label}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (!isCurrent()) return undefined;
    return {
      kind: "error",
      code: errorContext.errorCode,
      recoverable: true,
      message: errorContext.errorMessage
    };
  } finally {
    cancellation?.dispose();
    host.duckDBTableReads.delete(controller);
    release();
  }
}

export async function discoverDuckDBTablesDiscovery(
  host: PythonBridgeDiscoveryHost,
  source: SessionSource,
  options: BridgeRequestOptions = {}
): Promise<DuckDBTableDiscovery | ErrorResponse | undefined> {
  if (host.isDisposed() || !vscode.workspace.isTrusted || options.cancellation?.isCancellationRequested)
    return undefined;
  if (source.kind !== "file" || !source.path) return undefined;
  return runDatabaseDiscovery(
    host,
    source,
    "duckdb",
    options,
    async (environment, sourcePath, signal, isCurrent) => ({
      tables: await discoverDuckDBTableNames({
        pythonPath: environment.executable,
        extensionPath: host.context.extensionPath,
        sourcePath,
        signal
      }),
      isCurrent
    }),
    {
      logPrefix: "Could not list tables in DuckDB database",
      errorCode: "duckdb_discovery_failed",
      errorMessage:
        "Could not list tables in this DuckDB database. Close other viewers or writers using it and check that the file is a readable DuckDB database."
    }
  );
}

export async function discoverDatabaseObjectsDiscovery(
  host: PythonBridgeDiscoveryHost,
  source: SessionSource,
  options: BridgeRequestOptions & { readonly includeRowCounts?: boolean } = {}
): Promise<DatabaseExplorerDiscovery | ErrorResponse | undefined> {
  if (host.isDisposed() || !vscode.workspace.isTrusted || options.cancellation?.isCancellationRequested)
    return undefined;
  if (source.kind !== "file" || !source.path || isRemoteSource(source)) return undefined;
  const extension = path.extname(source.path).toLowerCase();
  const backend =
    extension === ".duckdb" || extension === ".ddb"
      ? "duckdb"
      : extension === ".sqlite" || extension === ".db"
        ? "sqlite"
        : undefined;
  if (!backend) return undefined;
  return runDatabaseDiscovery(
    host,
    source,
    backend,
    options,
    async (environment, sourcePath, signal, isCurrent) => ({
      objects: await discoverDatabaseExplorerObjects({
        pythonPath: environment.executable,
        extensionPath: host.context.extensionPath,
        backend,
        sourcePath,
        includeRowCounts: options.includeRowCounts !== false,
        signal
      }),
      isCurrent
    }),
    {
      logPrefix: `Could not browse ${backend === "sqlite" ? "SQLite" : "DuckDB"} database`,
      errorCode: backend === "sqlite" ? "sqlite_discovery_failed" : "duckdb_discovery_failed",
      errorMessage:
        backend === "sqlite"
          ? "Could not list tables in this SQLite database. Check that the file is a readable SQLite database."
          : "Could not list tables in this DuckDB database. Close other viewers or writers using it and check that the file is a readable DuckDB database."
    }
  );
}

export async function preflightTrustedPickleConversionWorkflow(
  host: PythonBridgeDiscoveryHost,
  resource: vscode.Uri,
  expected?: TrustedPicklePythonPreflight
): Promise<TrustedPicklePythonPreflight> {
  if (host.isDisposed()) throw new Error("Open Wrangler cannot convert a pickle after its Python bridge disposed.");
  if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before converting a pickle.");
  const expectedOwner = expected ? host.trustedPicklePreflights.get(expected) : undefined;
  if (expected && (!expectedOwner || expectedOwner.selection.key !== host.selectionScopeKey(resource))) {
    throw new Error("The trusted pickle conversion target is no longer available.");
  }

  const runtime = host.runtimeSlot(host.selectionScopeKey(resource));
  const release = host.retainRuntime(runtime);
  try {
    const selection = host.environmentSelection(resource);
    const environment = await selection.promise;
    if (!host.isCurrentEnvironmentSelection(selection)) throw new PythonEnvironmentResolutionSupersededError();
    if (
      expectedOwner &&
      pythonEnvironmentIdentityKey(environment) !== pythonEnvironmentIdentityKey(expectedOwner.environment)
    ) {
      throw new PythonEnvironmentResolutionSupersededError();
    }
    if (host.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
      throw new Error(`Open Wrangler is changing Python dependencies in ${environment.executable}.`);
    }
    const guardError = await host.dependencyGuardErrorForEnvironment(environment, selection);
    if (guardError) throw new Error([guardError.message, guardError.detail].filter(Boolean).join(" "));
    if (!host.isCurrentEnvironmentSelection(selection)) throw new PythonEnvironmentResolutionSupersededError();

    const dependencies = trustedPickleConversionDependencies();
    const probe = host.dependencyProbes.probe(environment, dependencies);
    selection.dependencyKeys.add(probe.key);
    const outcome = probe.result instanceof Promise ? await probe.result : probe.result;
    if (!outcome.isCurrent() || !host.isCurrentEnvironmentSelection(selection)) {
      throw new PythonEnvironmentResolutionSupersededError();
    }
    if (host.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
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
    host.trustedPicklePreflights.set(preflight, { selection, environment, missingTarget });
    return preflight;
  } catch (error) {
    if (error instanceof DetachedDependencyProbeError) throw new PythonEnvironmentResolutionSupersededError();
    throw error;
  } finally {
    release();
  }
}

export async function revalidateTrustedPicklePreflightWorkflow(
  host: PythonBridgeDiscoveryHost,
  preflight: TrustedPicklePythonPreflight
): Promise<boolean> {
  const owner = host.trustedPicklePreflights.get(preflight);
  if (!owner || !host.isTrustedPicklePreflightOwnerCurrent(owner)) return false;
  let current: PythonEnvironment;
  try {
    current = await resolvePythonEnvironment(host.context, owner.selection.resource, host.environmentApiBroker, {
      isCurrent: () => host.isTrustedPicklePreflightOwnerCurrent(owner),
      isTrusted: () => vscode.workspace.isTrusted
    });
  } catch {
    return false;
  }
  return (
    host.isTrustedPicklePreflightOwnerCurrent(owner) &&
    pythonEnvironmentIdentityKey(current) === pythonEnvironmentIdentityKey(owner.environment)
  );
}
