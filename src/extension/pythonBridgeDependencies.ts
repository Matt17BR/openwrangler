import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ErrorResponse } from "../shared/protocol";
import type { CancellationTokenLike } from "./dataBridge";
import { DependencyGuardCommandError } from "./dependencyGuardProtocol";
import {
  DEPENDENCY_INSTALL_TIMEOUT_MS,
  type DependencyGuardStatus,
  type DependencyGuardValidation,
  type OwnedDependencyGuardCommand,
  type OwnedDependencyInstall,
  type startDependencyGuardStatus,
  type startDependencyGuardValidation,
  type startDependencyInstall,
  type waitForDependencyInstallExit
} from "./dependencyInstaller";
import { type PythonEnvironment, type PythonEnvironmentApiBroker, resolvePythonEnvironment } from "./pythonEnvironment";
import type { PythonDependency } from "./pythonEnvironmentModel";
import {
  DependencyGuardCrossIdentityFlightError,
  type PythonDependencyProbeRegistry,
  dependencyGuardFailureReason,
  dependencyGuardRecoveryGuidance,
  pythonDependenciesEqual,
  pythonEnvironmentIdentityKey,
  pythonPackageEnvironmentKey
} from "./pythonDependencyState";

export interface MissingDependencies {
  readonly environment: PythonEnvironment;
  readonly dependencies: readonly PythonDependency[];
  readonly requirements: readonly string[];
  readonly selection: EnvironmentSelection;
  readonly selectionEpoch: number;
}

export interface EnvironmentSelection {
  readonly key: string;
  readonly epoch: number;
  readonly resource: vscode.Uri | undefined;
  readonly workspaceFolder: vscode.WorkspaceFolder | undefined;
  promise: Promise<PythonEnvironment>;
  resolutionController: AbortController;
  readonly dependencyKeys: Set<string>;
  resolvedEnvironment?: PythonEnvironment;
  retryable?: boolean;
}

export interface TrustedPicklePythonPreflight {
  readonly executable: string;
  readonly version: string;
  readonly source: PythonEnvironment["source"];
  readonly missing: readonly string[];
}

export interface TrustedPicklePreflightOwner {
  readonly selection: EnvironmentSelection;
  readonly environment: PythonEnvironment;
  readonly missingTarget?: MissingDependencies;
}

export interface ProcessSelection {
  readonly environment: PythonEnvironment;
  readonly selection: EnvironmentSelection;
}

export interface StoppingRuntimeProcess {
  readonly packageEnvironmentKey: string | undefined;
  readonly shutdown: Promise<void>;
  readonly exit: Promise<void>;
}

export interface RuntimeSlot {
  readonly key: string;
  readonly pendingIds: Set<string>;
  readonly provisionalSessionIds: Set<string>;
  readonly sessionIds: Set<string>;
  readonly stoppingProcesses: Map<ChildProcessWithoutNullStreams, StoppingRuntimeProcess>;
  leaseCount: number;
  process: ChildProcessWithoutNullStreams | undefined;
  processStart: Promise<ChildProcessWithoutNullStreams> | undefined;
  processSelection: ProcessSelection | undefined;
  processStartSelection: ProcessSelection | undefined;
  processStop: Promise<void> | undefined;
  runtimeExitError: Error | undefined;
  stderrBuffer: string;
  runtimeEpoch: number;
}

export interface DependencyInstallOperation {
  phase: "confirming" | "quiescing" | "starting" | "ready" | "mutating" | "validating" | "uncertain" | "settled";
  promise?: Promise<boolean>;
  authorizationEpoch?: number;
  authorizationSelection?: EnvironmentSelection;
  runtime?: RuntimeSlot;
  releaseRuntime?: () => void;
  executable?: string;
  dependencies?: readonly PythonDependency[];
  requirements?: readonly string[];
  mutationKey?: string;
  process?: OwnedDependencyInstall;
  quiescence?: Promise<void>;
  uncertainty?: unknown;
  boundPicklePreflight?: TrustedPicklePythonPreflight;
  cancellation?: CancellationTokenLike;
  target?: MissingDependencies;
}

export interface DependencyGuardStatusFlight {
  readonly environmentIdentityKey: string;
  readonly promise: Promise<DependencyGuardStatus>;
}

export interface DependencyRecoveryOperation {
  phase: "checking" | "confirming" | "quiescing" | "validating" | "uncertain" | "settled";
  promise?: Promise<boolean>;
  target?: DependencyRecoveryTarget;
  authorizationEpoch?: number;
  authorizationSelection?: EnvironmentSelection;
  mutation?: DependencyInstallOperation;
}

export interface DependencyEnvironmentUncertainty {
  readonly environment: PythonEnvironment;
  readonly token?: string;
  readonly selection?: EnvironmentSelection;
  readonly selectionEpoch?: number;
  readonly selectionDetached?: boolean;
  readonly reason: string;
  readonly guidance: string;
}

export type DependencyRecoveryTarget = DependencyEnvironmentUncertainty & {
  readonly token: string;
  readonly selection: EnvironmentSelection;
  readonly selectionEpoch: number;
};

export interface PythonBridgeDependencyHost {
  readonly context: vscode.ExtensionContext;
  readonly output: vscode.OutputChannel;
  readonly environmentApiBroker: PythonEnvironmentApiBroker;
  readonly disposed: boolean;
  readonly dependencyAuthorizationEpoch: number;
  readonly environmentSelections: Map<string, EnvironmentSelection>;
  readonly runtimeSlots: Map<string, RuntimeSlot>;
  readonly trustedPicklePreflights: WeakMap<TrustedPicklePythonPreflight, TrustedPicklePreflightOwner>;
  readonly dependencyProbes: PythonDependencyProbeRegistry;
  readonly dependencyGuardStatusFlights: Map<string, DependencyGuardStatusFlight>;
  activeDependencyGuardCommands:
    Set<OwnedDependencyGuardCommand<DependencyGuardStatus | DependencyGuardValidation>> | undefined;
  readonly dependencyEnvironmentUncertainty: Map<string, DependencyEnvironmentUncertainty>;
  lastMissingDependencies: MissingDependencies | undefined;
  dependencyInstallOperation: DependencyInstallOperation | undefined;
  dependencyRecoveryOperation: DependencyRecoveryOperation | undefined;
  readonly dependencyMutations: Map<string, DependencyInstallOperation>;
  readonly pythonEnvironmentReadLeases: Map<string, number> | undefined;
  readonly launchDependencyInstall: typeof startDependencyInstall;
  readonly launchDependencyGuardStatus: typeof startDependencyGuardStatus;
  readonly launchDependencyGuardValidation: typeof startDependencyGuardValidation;
  readonly waitForDependencyInstallExit: typeof waitForDependencyInstallExit;
  runtimeSlot(key: string): RuntimeSlot;
  retainRuntime(runtime: RuntimeSlot): () => void;
  invalidateSelectionScopes(keys: ReadonlySet<string>, reason: string, force?: boolean): void;
  isCurrentEnvironmentSelection(selection: EnvironmentSelection): boolean;
  isTrustedPicklePreflightOwnerCurrent(owner: TrustedPicklePreflightOwner): boolean;
  runtimeSelectionChangedError(): ErrorResponse;
  dependencyGuardStatusForEnvironment(environment: PythonEnvironment): Promise<DependencyGuardStatus>;
  markDependencyEnvironmentUncertain(
    environment: PythonEnvironment,
    token: string | undefined,
    reason: unknown,
    selection?: EnvironmentSelection,
    selectionDetached?: boolean
  ): void;
}

const MAX_RETAINED_DEPENDENCY_UNCERTAINTIES = 128;

export function dependencyGuardHelperPath(context: vscode.ExtensionContext): string {
  return context.asAbsolutePath(path.join("python", "openwrangler_runtime", "dependency_guard.py"));
}

export function revalidateRuntimeDependenciesWorkflow(host: PythonBridgeDependencyHost): Promise<boolean> {
  if (host.disposed) {
    return Promise.reject(new Error("Open Wrangler cannot revalidate dependencies after its runtime bridge disposed."));
  }
  if (host.dependencyInstallOperation && host.dependencyInstallOperation.phase !== "settled") {
    return Promise.resolve(false);
  }
  const existing = host.dependencyRecoveryOperation;
  if (existing?.promise) return existing.promise;

  const operation: DependencyRecoveryOperation = { phase: "checking" };
  host.dependencyRecoveryOperation = operation;
  const recovery = revalidateRuntimeDependenciesWithDecision(host, operation);
  operation.promise = recovery;
  const finish = (): void => finishDependencyRecoveryOperation(host, operation);
  void recovery.then(finish, finish);
  return recovery;
}

export function beginDependencyInstallationWorkflow(
  host: PythonBridgeDependencyHost,
  bound?: {
    preflight?: TrustedPicklePythonPreflight;
    cancellation?: CancellationTokenLike;
    target: MissingDependencies;
  }
): Promise<boolean> {
  if (host.disposed) {
    return Promise.reject(new Error("Open Wrangler cannot install dependencies after its runtime bridge disposed."));
  }
  if (host.dependencyRecoveryOperation && host.dependencyRecoveryOperation.phase !== "settled") {
    return Promise.resolve(false);
  }
  const existing = host.dependencyInstallOperation;
  if (existing?.promise) {
    return !bound || (bound.preflight && existing.boundPicklePreflight === bound.preflight)
      ? existing.promise
      : Promise.resolve(false);
  }
  const operation: DependencyInstallOperation = {
    phase: "confirming",
    boundPicklePreflight: bound?.preflight,
    cancellation: bound?.cancellation,
    target: bound?.target
  };
  host.dependencyInstallOperation = operation;
  const installation = installMissingDependenciesWithDecision(host, operation);
  operation.promise = installation;
  const finish = (): void => finishDependencyInstallOperation(host, operation);
  void installation.then(finish, finish);
  return installation;
}

export function dependencyGuardStatusForEnvironment(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment
): Promise<DependencyGuardStatus> {
  const key = pythonPackageEnvironmentKey(environment);
  const environmentIdentityKey = pythonEnvironmentIdentityKey(environment);
  const existing = host.dependencyGuardStatusFlights.get(key);
  if (existing) {
    if (existing.environmentIdentityKey === environmentIdentityKey) return existing.promise;
    return existing.promise.then(
      () => Promise.reject(new DependencyGuardCrossIdentityFlightError()),
      () => Promise.reject(new DependencyGuardCrossIdentityFlightError())
    );
  }

  const promise = runOwnedDependencyGuardCommand(host, () =>
    host.launchDependencyGuardStatus(environment, { helperPath: dependencyGuardHelperPath(host.context) })
  );
  const flight = { environmentIdentityKey, promise };
  host.dependencyGuardStatusFlights.set(key, flight);
  const release = (): void => {
    if (host.dependencyGuardStatusFlights.get(key) === flight) {
      host.dependencyGuardStatusFlights.delete(key);
    }
  };
  void promise.then(release, release);
  return promise;
}

export async function dependencyGuardErrorForEnvironment(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment,
  selection: EnvironmentSelection
): Promise<ErrorResponse | undefined> {
  let status: DependencyGuardStatus;
  try {
    status = await host.dependencyGuardStatusForEnvironment(environment);
  } catch (error) {
    if (host.disposed) return host.runtimeSelectionChangedError();
    host.markDependencyEnvironmentUncertain(environment, undefined, error, selection);
    return dependencyEnvironmentUncertainError(dependencyEnvironmentBlocker(host, environment)!);
  }

  if (status.state === "dirty") {
    host.markDependencyEnvironmentUncertain(
      environment,
      status.token,
      "A durable dependency-mutation journal requires exact validation.",
      selection
    );
    return dependencyEnvironmentUncertainError(dependencyEnvironmentBlocker(host, environment)!);
  }

  host.dependencyEnvironmentUncertainty.delete(pythonEnvironmentIdentityKey(environment));
  const retained = dependencyEnvironmentBlocker(host, environment);
  if (retained) return dependencyEnvironmentUncertainError(retained);
  return undefined;
}

export function markDependencyEnvironmentUncertain(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment,
  token: string | undefined,
  reason: unknown,
  selection?: EnvironmentSelection,
  selectionDetached = false
): void {
  const key = pythonEnvironmentIdentityKey(environment);
  const retained = host.dependencyEnvironmentUncertainty.get(key);
  host.dependencyEnvironmentUncertainty.delete(key);
  host.dependencyEnvironmentUncertainty.set(key, {
    environment: {
      ...environment,
      executableIdentity: { ...environment.executableIdentity },
      packageRootIdentity: { ...environment.packageRootIdentity }
    },
    token: token ?? retained?.token,
    selection: selection ?? retained?.selection,
    selectionEpoch: selection?.epoch ?? retained?.selectionEpoch,
    selectionDetached: selection ? selectionDetached : retained?.selectionDetached,
    reason: dependencyGuardFailureReason(reason),
    guidance: dependencyGuardRecoveryGuidance(reason)
  });
  while (host.dependencyEnvironmentUncertainty.size > MAX_RETAINED_DEPENDENCY_UNCERTAINTIES) {
    const oldest = host.dependencyEnvironmentUncertainty.keys().next().value;
    if (oldest === undefined) break;
    host.dependencyEnvironmentUncertainty.delete(oldest);
  }
}

export function assertDependencyEnvironmentAvailable(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment
): void {
  const key = pythonPackageEnvironmentKey(environment);
  if (!host.dependencyMutations.has(key) && !dependencyEnvironmentBlocker(host, environment)) return;
  throw new Error(
    `Open Wrangler cannot start or reuse ${environment.executable} while its Python dependencies are being changed or their state is uncertain.`
  );
}

async function revalidateRuntimeDependenciesWithDecision(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation
): Promise<boolean> {
  if (!vscode.workspace.isTrusted) {
    if (!host.disposed) {
      void vscode.window.showErrorMessage("Trust this workspace before revalidating Python dependencies.");
    }
    return false;
  }
  const target = exactDependencyRecoveryTarget(host);
  if (!target) {
    if (!host.disposed) {
      void vscode.window.showInformationMessage(
        "Open Wrangler has no exact dependency recovery target. Reopen the affected source and try again."
      );
    }
    return false;
  }
  operation.target = target;

  const initialEnvironment = await freshDependencyRecoveryEnvironment(host, operation, true);
  if (!initialEnvironment) return false;
  const initialStatus = await readDependencyRecoveryStatus(host, operation, initialEnvironment);
  if (!initialStatus || !isCurrentDependencyRecoveryTarget(host, operation, true)) return false;
  if (!isSameDirtyDependencyRecoveryStatus(operation, initialStatus)) {
    retainChangedDependencyRecoveryStatus(host, operation, initialStatus);
    return false;
  }

  operation.phase = "confirming";
  const choice = await vscode.window.showWarningMessage(
    `Revalidate runtime dependencies in ${target.environment.executable}?`,
    {
      modal: true,
      detail:
        "Open Wrangler found an interrupted dependency change. Revalidation waits for any package writer to exit, imports and version-checks the recorded dependencies, and clears the retained recovery marker only if every check succeeds. It does not install, remove, or overwrite packages."
    },
    "Revalidate"
  );
  if (choice !== "Revalidate") return false;

  const confirmedEnvironment = await freshDependencyRecoveryEnvironment(host, operation, true);
  if (!confirmedEnvironment) return false;
  operation.authorizationEpoch = host.dependencyAuthorizationEpoch;
  operation.authorizationSelection = target.selection;
  const mutation: DependencyInstallOperation = {
    phase: "quiescing",
    authorizationEpoch: operation.authorizationEpoch,
    authorizationSelection: target.selection
  };
  operation.mutation = mutation;
  operation.phase = "quiescing";
  try {
    await beginDependencyMutation(host, mutation, confirmedEnvironment);
  } catch (error) {
    mutation.phase = "uncertain";
    mutation.uncertainty = error;
    operation.phase = "uncertain";
    retainDependencyRecoveryFailure(host, operation, error);
    if (!host.disposed) void vscode.window.showErrorMessage(dependencyGuardRecoveryGuidance(error));
    return false;
  }

  const quiescedEnvironment = await freshAuthorizedDependencyRecoveryEnvironment(host, operation);
  if (!quiescedEnvironment) return false;
  const quiescedStatus = await readDependencyRecoveryStatus(host, operation, quiescedEnvironment);
  if (!quiescedStatus || !isAuthorizedDependencyRecoveryOperation(host, operation, quiescedEnvironment)) {
    return false;
  }
  if (!isSameDirtyDependencyRecoveryStatus(operation, quiescedStatus)) {
    retainChangedDependencyRecoveryStatus(host, operation, quiescedStatus);
    return false;
  }

  operation.phase = "validating";
  mutation.phase = "validating";
  let validation: DependencyGuardValidation;
  try {
    validation = await runDependencyGuardValidation(host, target.environment, target.token);
  } catch (error) {
    operation.phase = "uncertain";
    const report = isAuthorizedDependencyRecoveryOperation(host, operation, target.environment);
    retainDependencyRecoveryFailure(host, operation, error);
    if (!host.disposed && report) {
      void vscode.window.showErrorMessage(dependencyGuardRecoveryGuidance(error));
    }
    return false;
  }
  if (
    validation.token !== target.token ||
    !isAuthorizedDependencyRecoveryOperation(host, operation, target.environment)
  ) {
    return false;
  }
  if (!clearExactDependencyEnvironmentUncertainty(host, target)) return false;
  if (host.disposed) return false;
  void vscode.window.showInformationMessage("Open Wrangler runtime dependencies were revalidated.");
  return true;
}

function exactDependencyRecoveryTarget(host: PythonBridgeDependencyHost): DependencyRecoveryTarget | undefined {
  const retained = [...host.dependencyEnvironmentUncertainty.values()].filter(
    (uncertainty): uncertainty is DependencyRecoveryTarget =>
      uncertainty.token !== undefined && uncertainty.selection !== undefined && uncertainty.selectionEpoch !== undefined
  );
  for (const target of retained.reverse()) {
    const currentSelection = host.environmentSelections.get(target.selection.key);
    if (
      host.dependencyEnvironmentUncertainty.get(pythonEnvironmentIdentityKey(target.environment)) === target &&
      (currentSelection === target.selection ||
        (target.selectionDetached === true && currentSelection === undefined)) &&
      target.selection.epoch === target.selectionEpoch &&
      target.selection.resolvedEnvironment !== undefined &&
      pythonEnvironmentIdentityKey(target.selection.resolvedEnvironment) ===
        pythonEnvironmentIdentityKey(target.environment)
    ) {
      return target;
    }
  }
  return undefined;
}

function isCurrentDependencyRecoveryTarget(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation,
  requireCurrentSelection: boolean
): boolean {
  const target = operation.target;
  if (
    !target ||
    host.disposed ||
    !vscode.workspace.isTrusted ||
    host.dependencyRecoveryOperation !== operation ||
    target.selection.epoch !== target.selectionEpoch ||
    host.dependencyEnvironmentUncertainty.get(pythonEnvironmentIdentityKey(target.environment)) !== target ||
    target.selection.resolvedEnvironment === undefined ||
    pythonEnvironmentIdentityKey(target.selection.resolvedEnvironment) !==
      pythonEnvironmentIdentityKey(target.environment)
  ) {
    return false;
  }
  const currentSelection = host.environmentSelections.get(target.selection.key);
  return requireCurrentSelection
    ? currentSelection === target.selection || (target.selectionDetached === true && currentSelection === undefined)
    : currentSelection === undefined || currentSelection === target.selection;
}

async function freshDependencyRecoveryEnvironment(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation,
  requireCurrentSelection: boolean
): Promise<PythonEnvironment | undefined> {
  const target = operation.target;
  if (!target || !isCurrentDependencyRecoveryTarget(host, operation, requireCurrentSelection)) return undefined;
  let environment: PythonEnvironment;
  try {
    environment = await resolvePythonEnvironment(host.context, target.selection.resource, host.environmentApiBroker, {
      isCurrent: () => isCurrentDependencyRecoveryTarget(host, operation, requireCurrentSelection),
      isTrusted: () => vscode.workspace.isTrusted
    });
  } catch {
    return undefined;
  }
  if (
    !isCurrentDependencyRecoveryTarget(host, operation, requireCurrentSelection) ||
    pythonEnvironmentIdentityKey(environment) !== pythonEnvironmentIdentityKey(target.environment)
  ) {
    return undefined;
  }
  return environment;
}

function isAuthorizedDependencyRecoveryOperation(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation,
  environment: PythonEnvironment
): boolean {
  const target = operation.target;
  const mutation = operation.mutation;
  return (
    target !== undefined &&
    mutation !== undefined &&
    operation.authorizationEpoch !== undefined &&
    operation.authorizationSelection === target.selection &&
    host.dependencyAuthorizationEpoch === operation.authorizationEpoch &&
    isCurrentDependencyRecoveryTarget(host, operation, false) &&
    pythonEnvironmentIdentityKey(environment) === pythonEnvironmentIdentityKey(target.environment) &&
    mutation.mutationKey === pythonPackageEnvironmentKey(target.environment) &&
    host.dependencyMutations.get(mutation.mutationKey) === mutation
  );
}

async function freshAuthorizedDependencyRecoveryEnvironment(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation
): Promise<PythonEnvironment | undefined> {
  const target = operation.target;
  if (!target || !isAuthorizedDependencyRecoveryOperation(host, operation, target.environment)) return undefined;
  let environment: PythonEnvironment;
  try {
    environment = await resolvePythonEnvironment(host.context, target.selection.resource, host.environmentApiBroker, {
      isCurrent: () => isAuthorizedDependencyRecoveryOperation(host, operation, target.environment),
      isTrusted: () => vscode.workspace.isTrusted
    });
  } catch {
    return undefined;
  }
  return isAuthorizedDependencyRecoveryOperation(host, operation, environment) ? environment : undefined;
}

async function readDependencyRecoveryStatus(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation,
  environment: PythonEnvironment
): Promise<DependencyGuardStatus | undefined> {
  try {
    return await host.dependencyGuardStatusForEnvironment(environment);
  } catch (error) {
    const report =
      operation.authorizationEpoch === undefined
        ? isCurrentDependencyRecoveryTarget(host, operation, true)
        : isAuthorizedDependencyRecoveryOperation(host, operation, environment);
    if (report) retainDependencyRecoveryFailure(host, operation, error);
    if (report && !host.disposed) {
      void vscode.window.showErrorMessage(dependencyGuardRecoveryGuidance(error));
    }
    return undefined;
  }
}

function isSameDirtyDependencyRecoveryStatus(
  operation: DependencyRecoveryOperation,
  status: DependencyGuardStatus
): boolean {
  return Boolean(operation.target && status.state === "dirty" && status.token === operation.target.token);
}

function retainChangedDependencyRecoveryStatus(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation,
  status: DependencyGuardStatus
): void {
  const target = operation.target;
  if (
    !target ||
    host.dependencyEnvironmentUncertainty.get(pythonEnvironmentIdentityKey(target.environment)) !== target
  ) {
    return;
  }
  if (status.state === "clean") {
    host.dependencyEnvironmentUncertainty.delete(pythonEnvironmentIdentityKey(target.environment));
    return;
  }
  if (status.token === target.token) return;
  host.markDependencyEnvironmentUncertain(
    target.environment,
    status.token,
    "The dependency recovery marker changed before validation.",
    target.selection,
    operation.authorizationEpoch !== undefined
  );
}

function retainDependencyRecoveryFailure(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation,
  error: unknown
): void {
  const target = operation.target;
  if (
    !target ||
    host.dependencyEnvironmentUncertainty.get(pythonEnvironmentIdentityKey(target.environment)) !== target
  ) {
    return;
  }
  host.markDependencyEnvironmentUncertain(
    target.environment,
    target.token,
    error,
    target.selection,
    operation.authorizationEpoch !== undefined
  );
}

function clearExactDependencyEnvironmentUncertainty(
  host: PythonBridgeDependencyHost,
  target: DependencyRecoveryTarget
): boolean {
  const key = pythonEnvironmentIdentityKey(target.environment);
  if (host.dependencyEnvironmentUncertainty.get(key) !== target) return false;
  host.dependencyEnvironmentUncertainty.delete(key);
  return true;
}

function finishDependencyRecoveryOperation(
  host: PythonBridgeDependencyHost,
  operation: DependencyRecoveryOperation
): void {
  if (operation.phase === "settled") return;
  const mutation = operation.mutation;
  const release = (): void => {
    if (mutation) releaseDependencyInstallOperation(host, mutation);
    operation.phase = "settled";
    if (host.dependencyRecoveryOperation === operation) host.dependencyRecoveryOperation = undefined;
  };
  if (mutation?.phase === "uncertain" && mutation.quiescence) {
    void mutation.quiescence.then(release);
    return;
  }
  release();
}

async function installMissingDependenciesWithDecision(
  host: PythonBridgeDependencyHost,
  operation: DependencyInstallOperation
): Promise<boolean> {
  const missing = operation.target ?? host.lastMissingDependencies;
  if (!missing || missing.requirements.length === 0) {
    if (!host.disposed) {
      void vscode.window.showInformationMessage("Open Wrangler has no unresolved runtime dependencies.");
    }
    return false;
  }
  if (!vscode.workspace.isTrusted) {
    if (!host.disposed) {
      void vscode.window.showErrorMessage("Trust this workspace before installing Python dependencies.");
    }
    return false;
  }
  const runtime = host.runtimeSlot(missing.selection.key);
  operation.runtime = runtime;
  operation.releaseRuntime = host.retainRuntime(runtime);
  const executable = missing.environment.executable;
  const dependencies = missing.dependencies.map((dependency) => ({ ...dependency }));
  const requirements = [...missing.requirements];
  operation.executable = executable;
  operation.dependencies = dependencies;
  operation.requirements = requirements;
  if (!isCurrentDependencyInstallTarget(host, operation, missing, executable, requirements)) {
    reportInvalidDependencyInstallTarget(host);
    return false;
  }
  const choice = await vscode.window.showWarningMessage(
    `Install ${requirements.join(", ")} into ${executable}?`,
    { modal: true, detail: "Open Wrangler never installs packages without this confirmation." },
    "Install"
  );
  if (choice !== "Install") return false;
  if (!isCurrentDependencyInstallTarget(host, operation, missing, executable, requirements)) {
    reportInvalidDependencyInstallTarget(host);
    return false;
  }

  let installationStarted = false;
  const completed = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Installing Open Wrangler dependencies" },
    async () => {
      if (!isCurrentDependencyInstallTarget(host, operation, missing, executable, requirements)) return false;
      operation.authorizationEpoch = host.dependencyAuthorizationEpoch;
      operation.authorizationSelection = missing.selection;
      try {
        await beginDependencyMutation(host, operation, missing.environment);
      } catch (error) {
        if (!host.disposed) {
          operation.phase = "uncertain";
          operation.uncertainty = error;
        }
        throw error;
      }
      if (
        host.disposed ||
        !operation.mutationKey ||
        host.dependencyMutations.get(operation.mutationKey) !== operation
      ) {
        return false;
      }
      if (!(await revalidateDependencyInstallAuthorization(host, operation, missing, executable, requirements))) {
        return false;
      }

      operation.phase = "starting";
      const installProcess = host.launchDependencyInstall(missing.environment, dependencies, {
        helperPath: dependencyGuardHelperPath(host.context)
      });
      operation.process = installProcess;
      installationStarted = true;

      let writesAuthorized = false;
      let abortAttempted = false;
      const abortBeforeWrites = (): void => {
        if (writesAuthorized || abortAttempted) return;
        abortAttempted = true;
        try {
          installProcess.abortBeforeWrites();
        } catch (error) {
          host.output.appendLine(
            `Dependency guard pre-write abort failed for ${executable}: ${dependencyGuardFailureReason(error)}`
          );
        }
      };
      try {
        const ready = await installProcess.ready;
        operation.phase = "ready";
        if (ready.token !== installProcess.token) {
          throw new Error("The dependency guard READY token did not match its owned install operation.");
        }
        if (!(await revalidateDependencyInstallAuthorization(host, operation, missing, executable, requirements))) {
          return false;
        }
        installProcess.authorizeWrites();
        writesAuthorized = true;
        operation.phase = "mutating";
      } catch (error) {
        abortBeforeWrites();
        if (host.disposed) return false;
        throw error;
      } finally {
        abortBeforeWrites();
      }

      try {
        await host.waitForDependencyInstallExit(installProcess, DEPENDENCY_INSTALL_TIMEOUT_MS);
      } catch (error) {
        operation.phase = "uncertain";
        operation.uncertainty ??= error;
        if (host.disposed) return false;
        throw operation.uncertainty;
      }
      try {
        await installProcess.completion;
      } catch (error) {
        if (!(error instanceof DependencyGuardCommandError && error.code === "environment_inconsistent")) {
          host.markDependencyEnvironmentUncertain(
            missing.environment,
            installProcess.token,
            error,
            missing.selection,
            true
          );
        }
        if (host.disposed) return false;
        throw error;
      }

      operation.phase = "validating";
      host.markDependencyEnvironmentUncertain(
        missing.environment,
        installProcess.token,
        "The dependency install exited but its exact environment has not been validated yet.",
        missing.selection,
        true
      );
      if (host.disposed) return false;
      try {
        const validation = await runDependencyGuardValidation(host, missing.environment, installProcess.token);
        if (validation.token !== installProcess.token) {
          throw new Error("The dependency guard validation token did not match its owned install operation.");
        }
        clearDependencyEnvironmentUncertainty(host, missing.environment, installProcess.token);
      } catch (error) {
        operation.phase = "uncertain";
        host.markDependencyEnvironmentUncertain(
          missing.environment,
          installProcess.token,
          error,
          missing.selection,
          true
        );
        if (host.disposed) return false;
        throw error;
      }
      return !host.disposed;
    }
  );
  if (!installationStarted) {
    reportInvalidDependencyInstallTarget(host);
    return false;
  }
  if (!completed || host.disposed) return false;

  const currentTarget = operation.target ? undefined : host.lastMissingDependencies;
  releaseDependencyInstallOperation(host, operation);
  if (!currentTarget) {
    void vscode.window.showInformationMessage("Open Wrangler runtime dependencies were installed.");
  } else {
    void vscode.window.showInformationMessage(
      `Installed ${requirements.join(", ")} into ${executable}, but the dependency target changed before installation completed. Reopen the source to validate the current interpreter.`
    );
  }
  return true;
}

async function beginDependencyMutation(
  host: PythonBridgeDependencyHost,
  operation: DependencyInstallOperation,
  environment: PythonEnvironment
): Promise<void> {
  const mutationKey = pythonPackageEnvironmentKey(environment);
  if ((host.pythonEnvironmentReadLeases?.get(mutationKey) ?? 0) > 0) {
    throw new Error("Open Wrangler cannot change Python dependencies while a file helper is using the environment.");
  }
  const existing = host.dependencyMutations.get(mutationKey);
  if (existing && existing !== operation) {
    throw new Error(`Open Wrangler is already changing Python dependencies in ${environment.executable}.`);
  }
  operation.mutationKey = mutationKey;
  host.dependencyMutations.set(mutationKey, operation);
  operation.phase = "quiescing";

  const stops = invalidateDependencyStateForEnvironment(
    host,
    environment,
    "Python dependencies are changing; stopping the Open Wrangler runtime before package writes begin."
  );
  operation.quiescence = Promise.all(stops.map((stop) => stop.exit)).then(() => undefined);
  const results = await Promise.allSettled(stops.map((stop) => stop.shutdown));
  const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      "Open Wrangler could not confirm that every runtime using the selected Python environment stopped."
    );
  }
}

function invalidateDependencyStateForEnvironment(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment,
  reason: string
): StoppingRuntimeProcess[] {
  const packageEnvironmentKey = pythonPackageEnvironmentKey(environment);
  host.dependencyProbes.invalidatePackageEnvironment(packageEnvironmentKey);
  const affected = new Set(
    [...host.environmentSelections.values()]
      .filter(
        (selection) =>
          selection.resolvedEnvironment &&
          pythonPackageEnvironmentKey(selection.resolvedEnvironment) === packageEnvironmentKey
      )
      .map((selection) => selection.key)
  );
  for (const activeRuntime of host.runtimeSlots.values()) {
    const runtimeEnvironment =
      activeRuntime.processSelection?.environment ?? activeRuntime.processStartSelection?.environment;
    if (runtimeEnvironment && pythonPackageEnvironmentKey(runtimeEnvironment) === packageEnvironmentKey) {
      affected.add(activeRuntime.key);
    }
    if (
      [...activeRuntime.stoppingProcesses.values()].some(
        (stopping) => stopping.packageEnvironmentKey === packageEnvironmentKey
      )
    ) {
      affected.add(activeRuntime.key);
    }
  }
  if (affected.size > 0) host.invalidateSelectionScopes(affected, reason, true);
  return [...host.runtimeSlots.values()].flatMap((runtime) =>
    [...runtime.stoppingProcesses.values()].filter(
      (stopping) => stopping.packageEnvironmentKey === packageEnvironmentKey
    )
  );
}

function finishDependencyInstallOperation(
  host: PythonBridgeDependencyHost,
  operation: DependencyInstallOperation
): void {
  const confirmation = operation.process?.exit ?? (operation.phase === "uncertain" ? operation.quiescence : undefined);
  if (confirmation) {
    void confirmation.then(() => releaseDependencyInstallOperation(host, operation));
    return;
  }
  releaseDependencyInstallOperation(host, operation);
}

function releaseDependencyInstallOperation(
  host: PythonBridgeDependencyHost,
  operation: DependencyInstallOperation
): void {
  if (operation.phase === "settled") return;
  operation.phase = "settled";
  if (operation.mutationKey && host.dependencyMutations.get(operation.mutationKey) === operation) {
    host.dependencyMutations.delete(operation.mutationKey);
  }
  const release = operation.releaseRuntime;
  operation.releaseRuntime = undefined;
  release?.();
  if (host.dependencyInstallOperation === operation) host.dependencyInstallOperation = undefined;
}

function isCurrentDependencyInstallTarget(
  host: PythonBridgeDependencyHost,
  operation: DependencyInstallOperation,
  missing: MissingDependencies,
  executable: string,
  requirements: readonly string[]
): boolean {
  const boundOwner = operation.boundPicklePreflight
    ? host.trustedPicklePreflights.get(operation.boundPicklePreflight)
    : undefined;
  const ownsTarget = operation.boundPicklePreflight
    ? Boolean(
        boundOwner && boundOwner.missingTarget === missing && host.isTrustedPicklePreflightOwnerCurrent(boundOwner)
      )
    : operation.target
      ? operation.target === missing
      : host.lastMissingDependencies === missing;
  return (
    !host.disposed &&
    !operation.cancellation?.isCancellationRequested &&
    vscode.workspace.isTrusted &&
    host.isCurrentEnvironmentSelection(missing.selection) &&
    missing.selectionEpoch === missing.selection.epoch &&
    ownsTarget &&
    (host.pythonEnvironmentReadLeases?.get(pythonPackageEnvironmentKey(missing.environment)) ?? 0) === 0 &&
    missing.environment.executable === executable &&
    missing.dependencies.length === requirements.length &&
    missing.dependencies.every((dependency, index) => dependency.installSpec === requirements[index]) &&
    missing.requirements.length === requirements.length &&
    missing.requirements.every((requirement, index) => requirement === requirements[index])
  );
}

async function revalidateDependencyInstallAuthorization(
  host: PythonBridgeDependencyHost,
  operation: DependencyInstallOperation,
  missing: MissingDependencies,
  executable: string,
  requirements: readonly string[]
): Promise<boolean> {
  const authorizationEpoch = operation.authorizationEpoch;
  if (
    authorizationEpoch === undefined ||
    !isDependencyInstallOperationAuthorized(host, operation, executable, requirements, authorizationEpoch)
  ) {
    return false;
  }

  let currentEnvironment: PythonEnvironment;
  try {
    currentEnvironment = await resolvePythonEnvironment(
      host.context,
      missing.selection.resource,
      host.environmentApiBroker,
      {
        isCurrent: () =>
          authorizationEpoch !== undefined &&
          isDependencyInstallOperationAuthorized(host, operation, executable, requirements, authorizationEpoch),
        isTrusted: () => vscode.workspace.isTrusted
      }
    );
  } catch {
    return false;
  }
  return (
    isDependencyInstallOperationAuthorized(host, operation, executable, requirements, authorizationEpoch) &&
    pythonDependenciesEqual(operation.dependencies ?? [], missing.dependencies) &&
    pythonEnvironmentIdentityKey(currentEnvironment) === pythonEnvironmentIdentityKey(missing.environment) &&
    pythonPackageEnvironmentKey(currentEnvironment) === operation.mutationKey
  );
}

function isDependencyInstallOperationAuthorized(
  host: PythonBridgeDependencyHost,
  operation: DependencyInstallOperation,
  executable: string,
  requirements: readonly string[],
  authorizationEpoch: number
): boolean {
  return (
    !host.disposed &&
    !operation.cancellation?.isCancellationRequested &&
    vscode.workspace.isTrusted &&
    host.dependencyInstallOperation === operation &&
    operation.authorizationEpoch === authorizationEpoch &&
    host.dependencyAuthorizationEpoch === authorizationEpoch &&
    operation.executable === executable &&
    operation.dependencies !== undefined &&
    operation.requirements?.length === requirements.length &&
    operation.requirements.every((requirement, index) => requirement === requirements[index]) &&
    Boolean(operation.mutationKey) &&
    host.dependencyMutations.get(operation.mutationKey!) === operation
  );
}

function reportInvalidDependencyInstallTarget(host: PythonBridgeDependencyHost): void {
  if (host.disposed) return;
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage("Trust this workspace before installing Python dependencies.");
    return;
  }
  void vscode.window.showInformationMessage(
    "The selected Python runtime or its missing dependencies changed before installation. Run Install Runtime Dependencies again."
  );
}

function activeDependencyGuardCommandSet(
  host: PythonBridgeDependencyHost
): Set<OwnedDependencyGuardCommand<DependencyGuardStatus | DependencyGuardValidation>> {
  return (host.activeDependencyGuardCommands ??= new Set());
}

function runOwnedDependencyGuardCommand<Result extends DependencyGuardStatus | DependencyGuardValidation>(
  host: PythonBridgeDependencyHost,
  launch: () => OwnedDependencyGuardCommand<Result>
): Promise<Result> {
  if (host.disposed) {
    return Promise.reject(new Error("Open Wrangler cannot launch a dependency guard after its bridge disposed."));
  }
  let command: OwnedDependencyGuardCommand<Result>;
  try {
    command = launch();
  } catch (error) {
    return Promise.reject(error);
  }
  const active = activeDependencyGuardCommandSet(host);
  active.add(command);
  const release = (): void => {
    active.delete(command);
  };
  void command.ownershipReleased.then(release);
  return command.completion;
}

function runDependencyGuardValidation(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment,
  expectedToken: string
): Promise<DependencyGuardValidation> {
  return runOwnedDependencyGuardCommand(host, () =>
    host.launchDependencyGuardValidation(environment, expectedToken, {
      helperPath: dependencyGuardHelperPath(host.context)
    })
  );
}

function clearDependencyEnvironmentUncertainty(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment,
  token: string
): void {
  const key = pythonEnvironmentIdentityKey(environment);
  const retained = host.dependencyEnvironmentUncertainty.get(key);
  if (retained?.token === token) {
    host.dependencyEnvironmentUncertainty.delete(key);
  }
}

function dependencyEnvironmentBlocker(
  host: PythonBridgeDependencyHost,
  environment: PythonEnvironment
): DependencyEnvironmentUncertainty | undefined {
  const exactKey = pythonEnvironmentIdentityKey(environment);
  const exact = host.dependencyEnvironmentUncertainty.get(exactKey);
  if (exact?.token) {
    host.dependencyEnvironmentUncertainty.delete(exactKey);
    host.dependencyEnvironmentUncertainty.set(exactKey, exact);
    return exact;
  }
  const packageEnvironmentKey = pythonPackageEnvironmentKey(environment);
  const packageEntry = [...host.dependencyEnvironmentUncertainty.entries()].find(
    ([, uncertainty]) =>
      uncertainty.token !== undefined && pythonPackageEnvironmentKey(uncertainty.environment) === packageEnvironmentKey
  );
  if (packageEntry) {
    const [key, uncertainty] = packageEntry;
    host.dependencyEnvironmentUncertainty.delete(key);
    host.dependencyEnvironmentUncertainty.set(key, uncertainty);
    return uncertainty;
  }
  if (exact) {
    host.dependencyEnvironmentUncertainty.delete(exactKey);
    host.dependencyEnvironmentUncertainty.set(exactKey, exact);
  }
  return exact;
}

function dependencyEnvironmentUncertainError(uncertainty: DependencyEnvironmentUncertainty): ErrorResponse {
  return {
    kind: "error",
    code: "dependency_environment_uncertain",
    message: `Open Wrangler cannot use ${uncertainty.environment.executable} because its dependency state is uncertain.`,
    detail: uncertainty.guidance,
    recoverable: true
  };
}
