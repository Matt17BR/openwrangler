import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";
import type { CancellationTokenLike } from "./dataBridge";
import { DependencyInstallError, installPythonDependencies } from "./dependencyInstaller";
import type { PythonEnvironment, PythonEnvironmentApiBroker } from "./pythonEnvironment";
import type { PythonDependency } from "./pythonEnvironmentModel";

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

export interface PythonBridgeDependencyHost {
  readonly context: vscode.ExtensionContext;
  readonly output: vscode.OutputChannel;
  readonly environmentApiBroker: PythonEnvironmentApiBroker;
  readonly disposed: boolean;
  readonly environmentSelections: Map<string, EnvironmentSelection>;
  readonly runtimeSlots: Map<string, RuntimeSlot>;
  readonly trustedPicklePreflights: WeakMap<TrustedPicklePythonPreflight, TrustedPicklePreflightOwner>;
  lastMissingDependencies: MissingDependencies | undefined;
  dependencyInstallPromise: Promise<boolean> | undefined;
  readonly dependencyMutations: Set<string>;
  readonly pythonEnvironmentReadLeases: Map<string, number> | undefined;
  readonly installDependencies: typeof installPythonDependencies;
  isCurrentEnvironmentSelection(selection: EnvironmentSelection): boolean;
  stopRuntime(runtime: RuntimeSlot, reason: string): void;
}

export function pythonPackageEnvironmentKey(
  environment: Pick<PythonEnvironment, "packageRoot">,
  platform: NodeJS.Platform = process.platform
): string {
  const normalized =
    platform === "win32"
      ? path.win32.normalize(environment.packageRoot)
      : path.posix.normalize(environment.packageRoot);
  return platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

export function pythonEnvironmentIdentityKey(
  environment: Pick<PythonEnvironment, "executable" | "version" | "packageRoot">,
  platform: NodeJS.Platform = process.platform
): string {
  const executable =
    platform === "win32"
      ? path.win32.normalize(environment.executable).toLocaleLowerCase("en-US")
      : path.posix.normalize(environment.executable);
  return `${executable}\0${environment.version}\0${pythonPackageEnvironmentKey(environment, platform)}`;
}

export function samePythonExecutable(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === "win32") {
    return (
      path.win32.normalize(left).toLocaleLowerCase("en-US") === path.win32.normalize(right).toLocaleLowerCase("en-US")
    );
  }
  return path.posix.normalize(left) === path.posix.normalize(right);
}

export function dependencyGuardHelperPath(context: vscode.ExtensionContext): string {
  return path.join(context.extensionPath, "python", "openwrangler_runtime", "dependency_guard.py");
}

export function assertDependencyEnvironmentAvailable(
  host: Pick<PythonBridgeDependencyHost, "dependencyMutations">,
  environment: PythonEnvironment
): void {
  if (host.dependencyMutations.has(pythonPackageEnvironmentKey(environment))) {
    throw new Error(`Open Wrangler is updating Python dependencies in ${environment.executable}.`);
  }
}

export function beginDependencyInstallationWorkflow(
  host: PythonBridgeDependencyHost,
  bound?: {
    preflight?: TrustedPicklePythonPreflight;
    cancellation?: CancellationTokenLike;
    target: MissingDependencies;
  }
): Promise<boolean> {
  if (host.dependencyInstallPromise) return host.dependencyInstallPromise;
  const promise = runDependencyInstallation(host, bound).finally(() => {
    if (host.dependencyInstallPromise === promise) host.dependencyInstallPromise = undefined;
  });
  host.dependencyInstallPromise = promise;
  return promise;
}

async function runDependencyInstallation(
  host: PythonBridgeDependencyHost,
  bound?: {
    preflight?: TrustedPicklePythonPreflight;
    cancellation?: CancellationTokenLike;
    target: MissingDependencies;
  }
): Promise<boolean> {
  if (host.disposed || bound?.cancellation?.isCancellationRequested) return false;
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage("Trust this workspace before installing Python dependencies.");
    return false;
  }
  const target = bound?.target ?? host.lastMissingDependencies;
  if (!target || target.requirements.length === 0 || target.dependencies.length === 0) {
    void vscode.window.showInformationMessage("Open Wrangler has no unresolved runtime dependencies.");
    return false;
  }
  if (!host.isCurrentEnvironmentSelection(target.selection)) {
    void vscode.window.showWarningMessage(
      "The selected Python runtime changed. Reopen the data source to check its dependencies again."
    );
    return false;
  }
  const packageKey = pythonPackageEnvironmentKey(target.environment);
  if (host.dependencyMutations.has(packageKey) || (host.pythonEnvironmentReadLeases?.get(packageKey) ?? 0) > 0) {
    void vscode.window.showInformationMessage(
      `Open Wrangler is already using ${target.environment.executable}. Wait for the current operation to finish, then try again.`
    );
    return false;
  }

  const requirementList = target.requirements.join(", ");
  const choice = await vscode.window.showWarningMessage(
    `Install ${requirementList} into ${target.environment.executable}?`,
    {
      modal: true,
      detail: "Open Wrangler never installs packages without this confirmation."
    },
    "Install"
  );
  if (choice !== "Install" || host.disposed || bound?.cancellation?.isCancellationRequested) return false;
  if (!vscode.workspace.isTrusted || !host.isCurrentEnvironmentSelection(target.selection)) return false;

  host.dependencyMutations.add(packageKey);
  try {
    await stopMatchingRuntimes(host, packageKey);
    const controller = new AbortController();
    const cancelSub = bound?.cancellation?.onCancellationRequested(() => controller.abort());
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Installing Open Wrangler Python dependencies (${requirementList})`,
          cancellable: true
        },
        async (_progress, token) => {
          const progressCancel = token?.onCancellationRequested?.(() => controller.abort());
          try {
            await host.installDependencies(target.environment, target.dependencies, {
              helperPath: dependencyGuardHelperPath(host.context),
              signal: controller.signal
            });
          } finally {
            progressCancel?.dispose();
          }
        }
      );
    } finally {
      cancelSub?.dispose();
    }

    if (host.lastMissingDependencies?.selection.key === target.selection.key) {
      host.lastMissingDependencies = undefined;
    }
    return true;
  } catch (error) {
    if (error instanceof DependencyInstallError && error.output) {
      host.output.appendLine(`Dependency install output for ${target.environment.executable}:\n${error.output}`);
    }
    throw error;
  } finally {
    host.dependencyMutations.delete(packageKey);
  }
}

async function stopMatchingRuntimes(host: PythonBridgeDependencyHost, packageKey: string): Promise<void> {
  const stops: Promise<unknown>[] = [];
  for (const runtime of host.runtimeSlots.values()) {
    const activeEnv = runtime.processSelection?.environment ?? runtime.processStartSelection?.environment;
    if (activeEnv && pythonPackageEnvironmentKey(activeEnv) === packageKey) {
      host.stopRuntime(runtime, "Stopping Python runtime before installing packages.");
      if (runtime.processStop) stops.push(runtime.processStop);
    }
    for (const stopping of runtime.stoppingProcesses.values()) {
      if (stopping.packageEnvironmentKey === packageKey) stops.push(stopping.exit);
    }
  }
  await Promise.allSettled(stops);
}
