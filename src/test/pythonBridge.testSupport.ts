import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import * as vscode from "vscode";
import { expect, vi } from "vitest";
import type {
  ErrorResponse,
  OpenWranglerRequest,
  OpenWranglerResponse,
  RuntimeRequestEnvelope,
  RuntimeResponseEnvelope,
  SessionMetadata,
  SessionOpenedResponse,
  SessionSource
} from "../shared/protocol";
import type { CancellationTokenLike } from "../extension/dataBridge";
import {
  DEPENDENCY_GUARD_PROTOCOL,
  type DependencyGuardStatus,
  type DependencyGuardValidation,
  type OwnedDependencyGuardCommand,
  type OwnedDependencyInstall,
  startDependencyGuardStatus,
  startDependencyGuardValidation,
  waitForDependencyInstallExit
} from "../extension/dependencyInstaller";
import * as pythonEnvironment from "../extension/pythonEnvironment";
import { PythonBridge } from "../extension/pythonBridge";
import { PythonDependencyProbeRegistry } from "../extension/pythonDependencyState";
import { requiredDependencies, type PythonDependency } from "../extension/pythonEnvironmentModel";
import { PythonRuntimeScopeRegistry } from "../extension/pythonRuntimeScopeRegistry";
import { PythonRuntimeTransport } from "../extension/pythonRuntimeTransport";
import { PythonSessionOwnership } from "../extension/pythonSessionOwnership";

export function resetDependencyGuardMocks(): void {
  vi.mocked(startDependencyGuardStatus)
    .mockReset()
    .mockImplementation((environment) =>
      ownedDependencyGuardCommand<DependencyGuardStatus>(
        "status",
        environment.executable,
        Promise.resolve({ protocol: DEPENDENCY_GUARD_PROTOCOL, kind: "status", state: "clean", token: null })
      )
    );
  vi.mocked(startDependencyGuardValidation)
    .mockReset()
    .mockImplementation((environment, expectedToken) =>
      ownedDependencyGuardCommand<DependencyGuardValidation>(
        "validate",
        environment.executable,
        Promise.resolve({ protocol: DEPENDENCY_GUARD_PROTOCOL, kind: "validated", token: expectedToken })
      )
    );
}

export function parseRuntimeWrites(value: string): RuntimeRequestEnvelope {
  const text = value.endsWith("\x1e") ? value.slice(0, -1) : value;
  return JSON.parse(text) as RuntimeRequestEnvelope;
}

export const initializeRequest: OpenWranglerRequest = { kind: "initialize" };
export const TEST_PACKAGE_ROOT_IDENTITY = testPackageRootIdentity("/env");
export const TEST_EXECUTABLE_IDENTITY = testExecutableIdentity("/env/bin/python");
export const TEST_DEPENDENCY_TOKEN = "11111111-1111-4111-8111-111111111111";
export const TEST_DEPENDENCIES: readonly PythonDependency[] = requiredDependencies("pandas", {
  kind: "file",
  label: "legacy.xls",
  path: testPythonExecutablePath("/data/legacy.xls")
});
export const TEST_DEPENDENCY_REQUIREMENTS = TEST_DEPENDENCIES.map((dependency) => dependency.installSpec);

export function testPackageRootIdentity(packageRoot: string): { device: string; inode: string } {
  let hash = 2_166_136_261;
  for (const codePoint of packageRoot) {
    hash ^= codePoint.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16_777_619);
  }
  return { device: "1", inode: String(hash >>> 0) };
}

export function testExecutableIdentity(executable: string): {
  device: string;
  inode: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
} {
  const inode = testPackageRootIdentity(`executable:${executable}`).inode;
  return {
    device: "2",
    inode,
    size: String(16_384 + (Number(inode) % 4096)),
    mtimeNs: String(1_700_000_000_000_000_000n + BigInt(inode)),
    ctimeNs: String(1_700_000_100_000_000_000n + BigInt(inode))
  };
}

export function testPythonExecutablePath(posixPath: string): string {
  return process.platform === "win32" ? win32.join("C:\\", ...posixPath.split("/").filter(Boolean)) : posixPath;
}

export function testExtensionContext(): vscode.ExtensionContext {
  return {
    extensionPath: "/extension",
    asAbsolutePath: (relativePath: string) => join("/extension", relativePath)
  } as vscode.ExtensionContext;
}

export class ManualCancellation implements CancellationTokenLike {
  isCancellationRequested = false;
  private listener: (() => void) | undefined;
  readonly dispose = vi.fn();

  onCancellationRequested(listener: () => void): { dispose(): void } {
    this.listener = listener;
    return { dispose: this.dispose };
  }

  cancel(): void {
    if (this.isCancellationRequested) return;
    this.isCancellationRequested = true;
    this.listener?.();
  }
}

export interface TestEnvironmentSelection {
  readonly key: string;
  readonly epoch: number;
  readonly resource: vscode.Uri | undefined;
  readonly workspaceFolder: vscode.WorkspaceFolder | undefined;
  readonly promise: Promise<TestPythonEnvironment>;
  readonly resolutionController: AbortController;
  readonly dependencyKeys: Set<string>;
  resolvedEnvironment?: TestPythonEnvironment;
}

export interface TestProcessSelection {
  readonly selection: TestEnvironmentSelection;
  readonly environment: TestPythonEnvironment;
}

export interface TestRuntimeSlot {
  readonly key: string;
  readonly pendingIds: Set<string>;
  readonly provisionalSessionIds: Set<string>;
  readonly sessionIds: Set<string>;
  readonly stoppingProcesses: Map<
    ChildProcessWithoutNullStreams,
    { packageEnvironmentKey: string | undefined; shutdown: Promise<void>; exit: Promise<void> }
  >;
  leaseCount: number;
  process: ChildProcessWithoutNullStreams | undefined;
  processStart: Promise<ChildProcessWithoutNullStreams> | undefined;
  processSelection: TestProcessSelection | undefined;
  processStartSelection: TestProcessSelection | undefined;
  processStop: Promise<void> | undefined;
  runtimeExitError: Error | undefined;
  stderrBuffer: string;
  runtimeEpoch: number;
}

export interface RawBridgeInternals {
  disposed: boolean;
  selectionEpoch: number;
  dependencyAuthorizationEpoch: number;
  selectionEpochs: Map<string, number>;
  runtimeScopes: PythonRuntimeScopeRegistry<TestRuntimeSlot, TestEnvironmentSelection>;
  runtimeSlots: Map<string, TestRuntimeSlot>;
  sessionOwnership: PythonSessionOwnership<TestRuntimeSlot>;
  environmentSelections: Map<string, TestEnvironmentSelection>;
  dependencyProbes: PythonDependencyProbeRegistry;
  dependencyGuardStatusFlights: Map<string, unknown>;
  activeDependencyGuardCommands:
    Set<OwnedDependencyGuardCommand<DependencyGuardStatus | DependencyGuardValidation>> | undefined;
  dependencyEnvironmentUncertainty: Map<string, unknown>;
  dependencyMutations: Map<string, unknown>;
  dependencyInstallOperation:
    | {
        phase: string;
        promise?: Promise<boolean>;
        process?: OwnedDependencyInstall;
        uncertainty?: unknown;
      }
    | undefined;
  dependencyRecoveryOperation:
    | {
        phase: string;
        promise?: Promise<boolean>;
        target?: unknown;
        mutation?: { phase: string };
      }
    | undefined;
  lastMissingDependencies: TestMissingDependencies | undefined;
  runtimeTransport: PythonRuntimeTransport<TestRuntimeSlot>;
  output: { appendLine(message: string): void };
  prepareRequest(request: OpenWranglerRequest): Promise<OpenWranglerRequest | ErrorResponse>;
  prepareRequestForDispatch(request: OpenWranglerRequest): Promise<{
    request: OpenWranglerRequest | ErrorResponse;
    processSelection?: TestProcessSelection;
  }>;
  processSelectionFor(request: OpenWranglerRequest): Promise<TestProcessSelection>;
  markDependencyEnvironmentUncertain(
    environment: TestPythonEnvironment,
    token: string | undefined,
    reason: unknown,
    selection?: TestEnvironmentSelection
  ): void;
  dependencyGuardStatusForEnvironment(environment: TestPythonEnvironment): Promise<DependencyGuardStatus>;
  runtimeSlot(key: string): TestRuntimeSlot;
  retainRuntime(runtime: TestRuntimeSlot): () => void;
  ensureProcess(runtime: TestRuntimeSlot, selection: TestProcessSelection): Promise<ChildProcessWithoutNullStreams>;
  startProcess(
    runtime: TestRuntimeSlot,
    epoch: number,
    selection: TestProcessSelection
  ): Promise<ChildProcessWithoutNullStreams>;
  trackProcessStop(
    runtime: TestRuntimeSlot,
    process: ChildProcessWithoutNullStreams,
    gracefulTimeoutMs?: number,
    packageEnvironmentKey?: string
  ): void;
  handlePythonEnvironmentSelectionChange(event: pythonEnvironment.PythonEnvironmentSelectionChangeEvent): void;
  runtimeUnavailableError(runtime: TestRuntimeSlot, error?: unknown): Error;
  restartRuntime(runtime: TestRuntimeSlot, reason: string): void;
  stopRuntimeIfIdle(runtime: TestRuntimeSlot): void;
  trimInactiveScopes(): void;
}

export function bridgeInternals(bridge: PythonBridge): RawBridgeInternals {
  return bridge as unknown as RawBridgeInternals;
}

export function createDependencyProbeRegistry(raw: RawBridgeInternals): PythonDependencyProbeRegistry {
  return new PythonDependencyProbeRegistry(
    (packageEnvironmentKey) => raw.disposed || raw.dependencyMutations.has(packageEnvironmentKey),
    (environment, dependencies) =>
      pythonEnvironment.probeDependencies(
        environment,
        dependencies,
        join("/extension", "python", "openwrangler_runtime", "dependency_guard.py")
      )
  );
}

export function createSessionOwnership(raw: RawBridgeInternals): PythonSessionOwnership<TestRuntimeSlot> {
  return new PythonSessionOwnership((runtime, reason) => raw.restartRuntime(runtime, reason));
}

export function createRuntimeScopeRegistry(
  raw: RawBridgeInternals,
  options: {
    runtimeSlots?: Map<string, TestRuntimeSlot>;
    environmentSelections?: Map<string, TestEnvironmentSelection>;
    selectionEpochs?: Map<string, number>;
    scopeRecency?: Map<string, number>;
    initialUseClock?: number;
  } = {}
): PythonRuntimeScopeRegistry<TestRuntimeSlot, TestEnvironmentSelection> {
  return new PythonRuntimeScopeRegistry({
    createRuntime: testRuntimeSlot,
    slots: options.runtimeSlots,
    environmentSelections: options.environmentSelections ?? new Map(),
    selectionEpochs: options.selectionEpochs ?? new Map(),
    recency: options.scopeRecency,
    initialUseClock: options.initialUseClock,
    activeMissingSelection: () => raw.lastMissingDependencies?.selection,
    abortSelection: (selection) => selection.resolutionController.abort(),
    hasExternalOwnership: (runtime) =>
      raw.runtimeTransport.hasOwnership(runtime) || raw.sessionOwnership.hasClaimsFor(runtime)
  });
}

export function createRuntimeTransport(raw: RawBridgeInternals): PythonRuntimeTransport<TestRuntimeSlot> {
  return new PythonRuntimeTransport({
    sessionOwnership: raw.sessionOwnership,
    restartRuntime: (runtime, reason) => raw.restartRuntime(runtime, reason),
    stopRuntimeIfIdle: (runtime) => raw.stopRuntimeIfIdle(runtime),
    runtimeUnavailableError: (runtime, error) => raw.runtimeUnavailableError(runtime, error),
    reportDiagnostic: (message) => raw.output.appendLine(message)
  });
}

export function attachRuntimeTransport(bridge: PythonBridge): void {
  const raw = bridge as unknown as RawBridgeInternals;
  Object.assign(bridge as object, { runtimeTransport: createRuntimeTransport(raw) });
}

export async function cacheDependencyProbe(
  registry: PythonDependencyProbeRegistry,
  environment: TestPythonEnvironment,
  dependencies: readonly PythonDependency[],
  missing: readonly string[]
): Promise<string> {
  vi.mocked(pythonEnvironment.probeDependencies).mockResolvedValueOnce({ missing: [...missing] });
  const probe = registry.probe(environment, dependencies);
  await probe.result;
  return probe.key;
}

export interface LifecycleBridgeInternals {
  process: ChildProcessWithoutNullStreams | undefined;
  readonly processStop: Promise<void> | undefined;
  disposed: boolean;
  readonly runtimeEpoch: number;
  readonly runtime: TestRuntimeSlot;
  readonly selection: TestEnvironmentSelection;
  spawnProcess: ReturnType<typeof vi.fn>;
  ensureProcess(request: OpenWranglerRequest): Promise<ChildProcessWithoutNullStreams>;
  trackProcessStop(
    proc: ChildProcessWithoutNullStreams,
    gracefulTimeoutMs?: number,
    packageEnvironmentKey?: string
  ): void;
}

export class LifecycleChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => {
    this.killed = true;
    return true;
  });
  readonly unref = vi.fn();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    vi.spyOn(this.stdin, "end");
  }
}

export function createLifecycleHarness(): {
  bridge: PythonBridge;
  raw: RawBridgeInternals;
  internals: LifecycleBridgeInternals;
  process: LifecycleChildProcess;
  configurationSubscription: { dispose: ReturnType<typeof vi.fn> };
  output: { appendLine: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
} {
  const bridge = Object.create(PythonBridge.prototype) as PythonBridge;
  const process = new LifecycleChildProcess();
  const configurationSubscription = { dispose: vi.fn() };
  const output = { appendLine: vi.fn(), dispose: vi.fn() };
  const environment = {
    executable: testPythonExecutablePath("/env/bin/python"),
    executableIdentity: TEST_EXECUTABLE_IDENTITY,
    packageRoot: "/env",
    packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
    version: "3.12.4",
    source: "configuration" as const
  };
  const selection = testEnvironmentSelection("<workspace-default>", environment);
  const runtime = testRuntimeSlot(selection.key, process as unknown as ChildProcessWithoutNullStreams, {
    environment,
    selection
  });
  const raw = bridge as unknown as RawBridgeInternals;
  const spawnProcess = vi.fn();
  const runtimeSlots = new Map([[runtime.key, runtime]]);
  const selectionEpochs = new Map([[selection.key, 0]]);
  const environmentSelections = new Map([[selection.key, selection]]);
  const runtimeScopes = createRuntimeScopeRegistry(raw, {
    runtimeSlots,
    selectionEpochs,
    environmentSelections,
    scopeRecency: new Map([[selection.key, 1]]),
    initialUseClock: 1
  });
  vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(environment);
  Object.assign(bridge as object, {
    context: testExtensionContext(),
    shutdownPromise: undefined,
    runtimeScopes,
    sessionOwnership: createSessionOwnership(raw),
    selectionEpoch: 0,
    dependencyAuthorizationEpoch: 0,
    selectionEpochs,
    generation: 0,
    disposed: false,
    environmentSelections,
    dependencyProbes: createDependencyProbeRegistry(raw),
    dependencyGuardStatusFlights: new Map<string, unknown>(),
    dependencyEnvironmentUncertainty: new Map<string, unknown>(),
    launchDependencyGuardStatus: startDependencyGuardStatus,
    launchDependencyGuardValidation: startDependencyGuardValidation,
    dependencyMutations: new Map(),
    lastMissingDependencies: undefined,
    spawnProcess,
    configurationSubscription,
    environmentApiBroker: { dispose: vi.fn() },
    output
  });
  attachRuntimeTransport(bridge);
  const internals: LifecycleBridgeInternals = {
    get process() {
      return runtime.process;
    },
    set process(value) {
      runtime.process = value;
    },
    get processStop() {
      return runtime.processStop;
    },
    get disposed() {
      return raw.disposed;
    },
    set disposed(value) {
      raw.disposed = value;
    },
    get runtimeEpoch() {
      return runtime.runtimeEpoch;
    },
    runtime,
    selection,
    spawnProcess,
    ensureProcess: async (request) => {
      const resource =
        request.kind === "openSession" && request.source.uri ? vscode.Uri.parse(request.source.uri, true) : undefined;
      const nextEnvironment = await pythonEnvironment.resolvePythonEnvironment(
        testExtensionContext(),
        resource,
        undefined
      );
      return raw.ensureProcess(runtime, { selection, environment: nextEnvironment });
    },
    trackProcessStop: (child, gracefulTimeoutMs, packageEnvironmentKey) =>
      raw.trackProcessStop(runtime, child, gracefulTimeoutMs, packageEnvironmentKey)
  };
  return {
    bridge,
    raw,
    internals,
    process,
    configurationSubscription,
    output
  };
}

export interface EnvironmentBridgeInternals {
  readonly spawnProcess: ReturnType<typeof vi.fn>;
  dependencyProbes: PythonDependencyProbeRegistry;
  environmentSelections: Map<string, TestEnvironmentSelection>;
  lastMissingDependencies: TestMissingDependencies | undefined;
  runtimeEpoch: number;
  selectionEpoch: number;
  clearRuntimeSelection(): void;
  ensureProcess(request: OpenWranglerRequest): Promise<ChildProcessWithoutNullStreams>;
  handlePythonEnvironmentSelectionChange(event: pythonEnvironment.PythonEnvironmentSelectionChangeEvent): void;
  prepareRequest(request: OpenWranglerRequest): Promise<OpenWranglerRequest | ErrorResponse>;
  startProcess(request: OpenWranglerRequest, epoch: number): Promise<ChildProcessWithoutNullStreams>;
}

export interface DependencyBridgeInternals {
  dependencyProbes: PythonDependencyProbeRegistry;
  environmentSelections: Map<string, TestEnvironmentSelection>;
  lastMissingDependencies: TestMissingDependencies | undefined;
  runtimeEpoch: number;
  selectionEpoch: number;
  prepareRequest(request: OpenWranglerRequest): Promise<OpenWranglerRequest | ErrorResponse>;
}

export interface TestPythonEnvironment {
  executable: string;
  executableIdentity: {
    device: string;
    inode: string;
    size: string;
    mtimeNs: string;
    ctimeNs: string;
  };
  packageRoot: string;
  packageRootIdentity: { device: string; inode: string };
  version: string;
  source: "configuration" | "pythonExtension" | "system";
}

export interface TestMissingDependencies {
  environment: TestPythonEnvironment;
  dependencies: readonly PythonDependency[];
  requirements: readonly string[];
  selection: TestEnvironmentSelection;
  selectionEpoch: number;
}

export interface TestWorkspace {
  __fireDidChangeConfiguration(section: string): void;
}

export interface TestProgressWindow {
  withProgress<T>(options: unknown, task: () => Promise<T>): Promise<T>;
}

export function createEnvironmentHarness(options: { disposed?: boolean } = {}): {
  bridge: PythonBridge;
  raw: RawBridgeInternals;
  context: vscode.ExtensionContext;
  internals: EnvironmentBridgeInternals;
} {
  const context = testExtensionContext();
  const spawnProcess = vi.fn();
  const bridge = Object.create(PythonBridge.prototype) as PythonBridge;
  const raw = bridge as unknown as RawBridgeInternals;
  const runtimeSlots = new Map<string, TestRuntimeSlot>();
  const selectionEpochs = new Map<string, number>();
  const environmentSelections = new Map<string, TestEnvironmentSelection>();
  const runtimeScopes = createRuntimeScopeRegistry(raw, {
    runtimeSlots,
    selectionEpochs,
    environmentSelections
  });
  Object.assign(bridge as object, {
    context,
    runtimeScopes,
    sessionOwnership: createSessionOwnership(raw),
    selectionEpoch: 0,
    dependencyAuthorizationEpoch: 0,
    selectionEpochs,
    disposed: options.disposed ?? false,
    environmentSelections,
    dependencyProbes: createDependencyProbeRegistry(raw),
    dependencyGuardStatusFlights: new Map<string, unknown>(),
    dependencyEnvironmentUncertainty: new Map<string, unknown>(),
    launchDependencyGuardStatus: startDependencyGuardStatus,
    launchDependencyGuardValidation: startDependencyGuardValidation,
    dependencyMutations: new Map(),
    lastMissingDependencies: undefined,
    generation: 0,
    duckDBTableReads: new Set<AbortController>(),
    pythonEnvironmentReadLeases: new Map<string, number>(),
    spawnProcess,
    configurationSubscription: { dispose: vi.fn() },
    output: { appendLine: vi.fn(), dispose: vi.fn() }
  });
  attachRuntimeTransport(bridge);
  const internals: EnvironmentBridgeInternals = {
    spawnProcess,
    get dependencyProbes() {
      return raw.dependencyProbes;
    },
    get environmentSelections() {
      return raw.environmentSelections;
    },
    get lastMissingDependencies() {
      return raw.lastMissingDependencies;
    },
    set lastMissingDependencies(value) {
      raw.lastMissingDependencies = value;
    },
    get runtimeEpoch() {
      return Math.max(0, ...[...runtimeSlots.values()].map((runtime) => runtime.runtimeEpoch));
    },
    get selectionEpoch() {
      return raw.selectionEpoch;
    },
    set selectionEpoch(value) {
      raw.selectionEpoch = value;
    },
    clearRuntimeSelection: () => bridge.clearRuntimeSelection(),
    ensureProcess: async (request) => {
      const desired = await raw.processSelectionFor(request);
      return raw.ensureProcess(raw.runtimeSlot(desired.selection.key), desired);
    },
    handlePythonEnvironmentSelectionChange: (event) => raw.handlePythonEnvironmentSelectionChange(event),
    prepareRequest: (request) => raw.prepareRequest(request),
    startProcess: async (request, epoch) => {
      const desired = await raw.processSelectionFor(request);
      return raw.startProcess(raw.runtimeSlot(desired.selection.key), epoch, desired);
    }
  };
  return { bridge, raw, context, internals };
}

export function createDependencyHarness(execute: () => Promise<unknown> = async () => undefined): {
  bridge: PythonBridge;
  raw: RawBridgeInternals;
  internals: DependencyBridgeInternals;
  launchDependencyInstall: ReturnType<typeof vi.fn>;
} {
  const bridge = Object.create(PythonBridge.prototype) as PythonBridge;
  const raw = bridge as unknown as RawBridgeInternals;
  const launchDependencyInstall = vi.fn(() => fakeOwnedDependencyInstall(execute));
  const target = missingDependencies();
  vi.mocked(pythonEnvironment.resolvePythonEnvironment).mockResolvedValue(
    target.environment as pythonEnvironment.PythonEnvironment
  );
  const runtime = testRuntimeSlot(target.selection.key);
  const runtimeSlots = new Map([[runtime.key, runtime]]);
  const selectionEpochs = new Map([[target.selection.key, 0]]);
  const environmentSelections = new Map([[target.selection.key, target.selection]]);
  const runtimeScopes = createRuntimeScopeRegistry(raw, {
    runtimeSlots,
    selectionEpochs,
    environmentSelections,
    scopeRecency: new Map([[target.selection.key, 1]]),
    initialUseClock: 1
  });
  Object.assign(bridge as object, {
    context: testExtensionContext(),
    runtimeScopes,
    sessionOwnership: createSessionOwnership(raw),
    selectionEpoch: 0,
    dependencyAuthorizationEpoch: 0,
    selectionEpochs,
    disposed: false,
    environmentSelections,
    dependencyProbes: createDependencyProbeRegistry(raw),
    dependencyGuardStatusFlights: new Map<string, unknown>(),
    dependencyEnvironmentUncertainty: new Map<string, unknown>(),
    launchDependencyGuardStatus: startDependencyGuardStatus,
    launchDependencyGuardValidation: startDependencyGuardValidation,
    lastMissingDependencies: target,
    dependencyInstallOperation: undefined,
    dependencyMutations: new Map(),
    launchDependencyInstall,
    excelSheetReads: new Set<AbortController>(),
    duckDBTableReads: new Set<AbortController>(),
    pythonEnvironmentReadLeases: new Map<string, number>(),
    waitForDependencyInstallExit,
    spawnProcess: vi.fn(),
    configurationSubscription: { dispose: vi.fn() },
    environmentApiBroker: { dispose: vi.fn() },
    output: { appendLine: vi.fn(), dispose: vi.fn() }
  });
  attachRuntimeTransport(bridge);
  const internals: DependencyBridgeInternals = {
    get dependencyProbes() {
      return raw.dependencyProbes;
    },
    get environmentSelections() {
      return raw.environmentSelections;
    },
    get lastMissingDependencies() {
      return raw.lastMissingDependencies;
    },
    set lastMissingDependencies(value) {
      raw.lastMissingDependencies = value;
    },
    get runtimeEpoch() {
      return runtime.runtimeEpoch;
    },
    get selectionEpoch() {
      return raw.selectionEpoch;
    },
    prepareRequest: (request) => raw.prepareRequest(request)
  };
  return { bridge, raw, internals, launchDependencyInstall };
}

export function createRecoveryHarness(): ReturnType<typeof createDependencyHarness> & {
  target: TestMissingDependencies;
} {
  const harness = createDependencyHarness();
  const target = harness.raw.lastMissingDependencies!;
  harness.raw.markDependencyEnvironmentUncertain(
    target.environment,
    TEST_DEPENDENCY_TOKEN,
    new Error("interrupted dependency change"),
    target.selection
  );
  vi.mocked(startDependencyGuardStatus).mockImplementation((environment) =>
    ownedDependencyGuardCommand<DependencyGuardStatus>(
      "status",
      environment.executable,
      Promise.resolve({
        protocol: DEPENDENCY_GUARD_PROTOCOL,
        kind: "status",
        state: "dirty",
        token: TEST_DEPENDENCY_TOKEN
      })
    )
  );
  return { ...harness, target };
}

export function ownedDependencyGuardCommand<Result>(
  mode: "status" | "validate",
  executable: string,
  completion: Promise<Result>,
  unref = vi.fn()
): OwnedDependencyGuardCommand<Result> {
  let closed = false;
  const markClosed = (): void => {
    closed = true;
  };
  const ownershipReleased = completion.then(markClosed, markClosed);
  return {
    child: { unref } as unknown as ChildProcess,
    mode,
    executable,
    completion,
    ownershipReleased,
    didSpawn: () => true,
    didClose: () => closed,
    unref
  };
}

export function controlledDependencyGuardCommand<Result>(
  mode: "status" | "validate",
  executable: string,
  unref = vi.fn()
): {
  command: OwnedDependencyGuardCommand<Result>;
  closeSuccessfully(result: Result): void;
  closeWithFailure(error: Error): void;
  failCompletionBeforeClose(error: Error): void;
  releaseOwnershipAfterClose(): void;
} {
  let resolve!: (result: Result) => void;
  let reject!: (error: Error) => void;
  let resolveOwnershipReleased!: () => void;
  let closed = false;
  const completion = new Promise<Result>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  const ownershipReleased = new Promise<void>((innerResolve) => {
    resolveOwnershipReleased = innerResolve;
  });
  void completion.catch(() => undefined);
  const releaseOwnershipAfterClose = (): void => {
    if (closed) return;
    closed = true;
    resolveOwnershipReleased();
  };
  return {
    command: {
      child: { unref } as unknown as ChildProcess,
      mode,
      executable,
      completion,
      ownershipReleased,
      didSpawn: () => true,
      didClose: () => closed,
      unref
    },
    closeSuccessfully: (result) => {
      releaseOwnershipAfterClose();
      resolve(result);
    },
    closeWithFailure: (error) => {
      releaseOwnershipAfterClose();
      reject(error);
    },
    failCompletionBeforeClose: reject,
    releaseOwnershipAfterClose
  };
}

export function fakeOwnedDependencyInstall(execute: () => Promise<unknown>): OwnedDependencyInstall {
  const completion = Promise.resolve()
    .then(execute)
    .then(() => undefined);
  void completion.catch(() => undefined);
  let authorized = false;
  return {
    child: { unref: vi.fn() } as unknown as ChildProcess,
    executable: testPythonExecutablePath("/env/bin/python"),
    requirements: [...TEST_DEPENDENCY_REQUIREMENTS],
    token: TEST_DEPENDENCY_TOKEN,
    ready: Promise.resolve({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "ready",
      token: TEST_DEPENDENCY_TOKEN
    }),
    exit: completion.then(
      () => undefined,
      () => undefined
    ),
    completion,
    authorizeWrites: vi.fn(() => {
      authorized = true;
    }),
    abortBeforeWrites: vi.fn(),
    didSpawn: () => true,
    didAuthorize: () => authorized,
    unref: vi.fn()
  };
}

export function controlledDependencyInstall(
  executable = testPythonExecutablePath("/env/bin/python"),
  deferReady = false
): {
  operation: OwnedDependencyInstall;
  child: LifecycleChildProcess;
  publishReady(): void;
  closeSuccessfully(): void;
  closeWithFailure(error: Error): void;
} {
  const child = new LifecycleChildProcess();
  const ready = deferred<{
    protocol: typeof DEPENDENCY_GUARD_PROTOCOL;
    kind: "ready";
    token: string;
  }>();
  const exit = deferred<void>();
  const completion = deferred<void>();
  void completion.promise.catch(() => undefined);
  const unref = vi.fn(() => child.unref());
  let authorized = false;
  const authorizeWrites = vi.fn(() => {
    authorized = true;
  });
  const publishReady = (): void =>
    ready.resolve({
      protocol: DEPENDENCY_GUARD_PROTOCOL,
      kind: "ready",
      token: TEST_DEPENDENCY_TOKEN
    });
  if (!deferReady) publishReady();
  return {
    operation: {
      child: child as unknown as ChildProcess,
      executable,
      requirements: [...TEST_DEPENDENCY_REQUIREMENTS],
      token: TEST_DEPENDENCY_TOKEN,
      ready: ready.promise,
      exit: exit.promise,
      completion: completion.promise,
      authorizeWrites,
      abortBeforeWrites: vi.fn(),
      didSpawn: () => true,
      didAuthorize: () => authorized,
      unref
    },
    child,
    publishReady,
    closeSuccessfully: () => {
      exit.resolve(undefined);
      completion.resolve(undefined);
    },
    closeWithFailure: (error) => {
      exit.resolve(undefined);
      completion.reject(error);
    }
  };
}

export function missingDependencies(
  selection = testEnvironmentSelection("<workspace-default>", {
    executable: testPythonExecutablePath("/env/bin/python"),
    executableIdentity: TEST_EXECUTABLE_IDENTITY,
    packageRoot: "/env",
    packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
    version: "3.12.4",
    source: "configuration"
  })
): TestMissingDependencies {
  return {
    environment: selection.resolvedEnvironment!,
    dependencies: TEST_DEPENDENCIES.map((dependency) => ({ ...dependency })),
    requirements: [...TEST_DEPENDENCY_REQUIREMENTS],
    selection,
    selectionEpoch: selection.epoch
  };
}

export function setWorkspaceTrust(value: boolean): void {
  Object.defineProperty(vscode.workspace, "isTrusted", { configurable: true, value, writable: true });
}

export function testEnvironmentSelection(
  key: string,
  environment: TestPythonEnvironment,
  options: {
    epoch?: number;
    resource?: vscode.Uri;
    workspaceFolder?: vscode.WorkspaceFolder;
  } = {}
): TestEnvironmentSelection {
  return {
    key,
    epoch: options.epoch ?? 0,
    resource: options.resource,
    workspaceFolder: options.workspaceFolder,
    promise: Promise.resolve(environment),
    resolutionController: new AbortController(),
    dependencyKeys: new Set(),
    resolvedEnvironment: environment
  };
}

export function testRuntimeSlot(
  key: string,
  process?: ChildProcessWithoutNullStreams,
  processSelection?: TestProcessSelection
): TestRuntimeSlot {
  return {
    key,
    pendingIds: new Set(),
    provisionalSessionIds: new Set(),
    sessionIds: new Set(),
    stoppingProcesses: new Map(),
    leaseCount: 0,
    process,
    processStart: undefined,
    processSelection,
    processStartSelection: undefined,
    processStop: undefined,
    runtimeExitError: undefined,
    stderrBuffer: "",
    runtimeEpoch: 0
  };
}

export function remoteFileSource(): SessionSource {
  return {
    kind: "file",
    label: "data.csv",
    path: "/workspace/data.csv",
    uri: "vscode-remote://ssh-remote+example/workspace/data.csv"
  };
}

export function remoteSourceAt(path: string): SessionSource {
  return {
    kind: "file",
    label: path.slice(path.lastIndexOf("/") + 1),
    path,
    uri: `vscode-remote://ssh-remote+example${path}`
  };
}

export function workspaceFolder(uri: string, name: string, index: number): vscode.WorkspaceFolder {
  return {
    uri: vscode.Uri.parse(uri, true),
    name,
    index
  };
}

export function openSessionRequest(source: SessionSource): Extract<OpenWranglerRequest, { kind: "openSession" }> {
  return {
    kind: "openSession",
    source,
    backend: "polars",
    mode: "editing",
    pageSize: 100,
    columnOffset: 0,
    columnLimit: 16
  };
}

export function automaticOpenSessionRequest(
  source: SessionSource
): Extract<OpenWranglerRequest, { kind: "openSession" }> {
  return {
    kind: "openSession",
    source,
    mode: "editing",
    pageSize: 100,
    columnOffset: 0,
    columnLimit: 16
  };
}

export function openedFor(
  request: Extract<OpenWranglerRequest, { kind: "openSession" }>,
  sessionId: string
): SessionOpenedResponse {
  const metadata: SessionMetadata = {
    protocolVersion: 5,
    sessionId,
    revision: 0,
    backend: request.backend ?? "polars",
    mode: request.mode ?? "editing",
    source: request.source,
    capabilities: {
      editable: true,
      lazy: true,
      cancel: true,
      exportCsv: true,
      exportParquet: true,
      notebookInsert: false
    },
    shape: { rows: 0, columns: 1 },
    filteredShape: { rows: 0, columns: 1 },
    filterModel: { filters: [], sort: [] },
    steps: [],
    schema: [
      {
        id: "c:0",
        name: "value",
        position: 0,
        rawType: "String",
        type: "string",
        nullable: true
      }
    ]
  };
  return {
    kind: "sessionOpened",
    metadata,
    page: {
      offset: 0,
      limit: request.pageSize,
      totalRows: 0,
      columnIds: ["c:0"],
      rows: []
    },
    summaries: []
  };
}

export function createMultiScopeHarness(): {
  bridge: PythonBridge;
  runtimes: { first: TestRuntimeSlot; second: TestRuntimeSlot };
  processes: {
    first: ChildProcessWithoutNullStreams;
    second: ChildProcessWithoutNullStreams;
  };
  sessionOwnership: PythonSessionOwnership<TestRuntimeSlot>;
  restartRuntime: ReturnType<typeof vi.fn>;
  stopRuntime: ReturnType<typeof vi.fn>;
  writes(scope: "first" | "second"): RuntimeRequestEnvelope[];
  waitForWrites(scope: "first" | "second", count: number): Promise<void>;
  respond(scope: "first" | "second", requestId: string, response: OpenWranglerResponse): void;
} {
  const environment: TestPythonEnvironment = {
    executable: testPythonExecutablePath("/shared/bin/python"),
    executableIdentity: testExecutableIdentity("/shared/bin/python"),
    packageRoot: "/shared",
    packageRootIdentity: testPackageRootIdentity("/shared"),
    version: "3.12.4",
    source: "pythonExtension"
  };
  const firstSelection = testEnvironmentSelection("first", environment);
  const secondSelection = testEnvironmentSelection("second", environment);
  const writesByScope = {
    first: [] as string[],
    second: [] as string[]
  };
  const processFor = (scope: "first" | "second"): ChildProcessWithoutNullStreams =>
    ({
      killed: false,
      stdin: {
        destroyed: false,
        writable: true,
        write: vi.fn((value: string, callback?: (error?: Error | null) => void) => {
          writesByScope[scope].push(value);
          callback?.();
          return true;
        })
      },
      kill: vi.fn()
    }) as unknown as ChildProcessWithoutNullStreams;
  const processes = {
    first: processFor("first"),
    second: processFor("second")
  };
  const runtimes = {
    first: testRuntimeSlot("first", processes.first, {
      selection: firstSelection,
      environment
    }),
    second: testRuntimeSlot("second", processes.second, {
      selection: secondSelection,
      environment
    })
  };
  const bridge = Object.create(PythonBridge.prototype) as PythonBridge;
  const raw = bridge as unknown as RawBridgeInternals;
  const sessionOwnership = createSessionOwnership(raw);
  const restartRuntime = vi.fn((runtime: TestRuntimeSlot, _reason: string) => {
    sessionOwnership.releaseRuntime(runtime);
    runtime.process = undefined;
  });
  const stopRuntime = vi.fn((runtime: TestRuntimeSlot, _reason: string) => {
    sessionOwnership.releaseRuntime(runtime);
    runtime.process = undefined;
  });
  const runtimeSlots = new Map([
    [runtimes.first.key, runtimes.first],
    [runtimes.second.key, runtimes.second]
  ]);
  const selectionEpochs = new Map([
    [firstSelection.key, 0],
    [secondSelection.key, 0]
  ]);
  const environmentSelections = new Map([
    [firstSelection.key, firstSelection],
    [secondSelection.key, secondSelection]
  ]);
  const runtimeScopes = createRuntimeScopeRegistry(raw, {
    runtimeSlots,
    selectionEpochs,
    environmentSelections,
    scopeRecency: new Map([
      [firstSelection.key, 1],
      [secondSelection.key, 2]
    ]),
    initialUseClock: 2
  });
  Object.assign(bridge as object, {
    runtimeScopes,
    sessionOwnership,
    selectionEpoch: 0,
    selectionEpochs,
    disposed: false,
    environmentSelections,
    dependencyProbes: createDependencyProbeRegistry(raw),
    dependencyGuardStatusFlights: new Map<string, unknown>(),
    dependencyEnvironmentUncertainty: new Map<string, unknown>(),
    launchDependencyGuardStatus: startDependencyGuardStatus,
    launchDependencyGuardValidation: startDependencyGuardValidation,
    dependencyMutations: new Map(),
    lastMissingDependencies: undefined,
    output: { appendLine: vi.fn() },
    prepareRequestForDispatch: vi.fn(async (request: OpenWranglerRequest) => {
      const scope = request.kind === "openSession" && request.source.path?.startsWith("/second/") ? "second" : "first";
      const selection = scope === "first" ? firstSelection : secondSelection;
      return {
        request,
        processSelection: { selection, environment }
      };
    }),
    ensureProcess: vi.fn(async (runtime: TestRuntimeSlot) => runtime.process!),
    restartRuntime,
    stopRuntime,
    stopRuntimeIfIdle: vi.fn((runtime: TestRuntimeSlot) => {
      if (runtime.sessionIds.size === 0 && runtime.pendingIds.size === 0 && runtime.process) {
        stopRuntime(runtime, "Open Wrangler runtime stopped after its last session closed.");
      }
    })
  });
  attachRuntimeTransport(bridge);
  const writes = (scope: "first" | "second"): RuntimeRequestEnvelope[] => writesByScope[scope].map(parseRuntimeWrites);
  return {
    bridge,
    runtimes,
    processes,
    sessionOwnership,
    restartRuntime,
    stopRuntime,
    writes,
    waitForWrites: async (scope, count) => {
      await vi.waitFor(() => expect(writesByScope[scope]).toHaveLength(count));
    },
    respond: (scope, requestId, response) => {
      const envelope: RuntimeResponseEnvelope = { protocolVersion: 5, requestId, response };
      raw.runtimeTransport.handleLine(runtimes[scope], processes[scope], JSON.stringify(envelope));
    }
  };
}

export function createHarness(
  prepareRequest: (request: OpenWranglerRequest) => Promise<OpenWranglerRequest | ErrorResponse> = async (request) =>
    request
): {
  bridge: PythonBridge;
  ensureProcess: ReturnType<typeof vi.fn>;
  restart: ReturnType<typeof vi.fn>;
  writes(): RuntimeRequestEnvelope[];
  waitForWrites(count: number): Promise<void>;
  respond(requestId: string, response: OpenWranglerResponse): void;
  advanceSelectionEpoch(): void;
} {
  const rawWrites: string[] = [];
  const stdin = {
    destroyed: false,
    writable: true,
    write: vi.fn((value: string, callback?: (error?: Error | null) => void) => {
      rawWrites.push(value);
      callback?.();
      return true;
    })
  };
  const process = {
    killed: false,
    stdin,
    kill: vi.fn()
  } as unknown as ChildProcessWithoutNullStreams;
  const bridge = Object.create(PythonBridge.prototype) as PythonBridge;
  const environment: TestPythonEnvironment = {
    executable: testPythonExecutablePath("/env/bin/python"),
    executableIdentity: TEST_EXECUTABLE_IDENTITY,
    packageRoot: "/env",
    packageRootIdentity: TEST_PACKAGE_ROOT_IDENTITY,
    version: "3.12.4",
    source: "configuration"
  };
  const selection = testEnvironmentSelection("<workspace-default>", environment);
  const processSelection = { selection, environment };
  const runtime = testRuntimeSlot(selection.key, process, processSelection);
  const ensureProcess = vi.fn(async () => process);
  const restart = vi.fn();
  const internals = bridge as unknown as RawBridgeInternals;
  const runtimeSlots = new Map([[runtime.key, runtime]]);
  const selectionEpochs = new Map([[selection.key, 0]]);
  const environmentSelections = new Map([[selection.key, selection]]);
  const runtimeScopes = createRuntimeScopeRegistry(internals, {
    runtimeSlots,
    selectionEpochs,
    environmentSelections,
    scopeRecency: new Map([[selection.key, 1]]),
    initialUseClock: 1
  });
  Object.assign(bridge as object, {
    runtimeScopes,
    sessionOwnership: createSessionOwnership(internals),
    selectionEpoch: 0,
    selectionEpochs,
    disposed: false,
    environmentSelections,
    dependencyProbes: createDependencyProbeRegistry(internals),
    dependencyGuardStatusFlights: new Map<string, unknown>(),
    dependencyEnvironmentUncertainty: new Map<string, unknown>(),
    launchDependencyGuardStatus: startDependencyGuardStatus,
    launchDependencyGuardValidation: startDependencyGuardValidation,
    dependencyMutations: new Map(),
    lastMissingDependencies: undefined,
    output: { appendLine: vi.fn() },
    prepareRequestForDispatch: vi.fn(async (request: OpenWranglerRequest) => {
      const prepared = await prepareRequest(request);
      return prepared.kind === "error" ? { request: prepared } : { request: prepared, processSelection };
    }),
    ensureProcess,
    restartRuntime: restart,
    stopRuntimeIfIdle: vi.fn()
  });
  attachRuntimeTransport(bridge);

  const writes = (): RuntimeRequestEnvelope[] => rawWrites.map(parseRuntimeWrites);
  return {
    bridge,
    ensureProcess,
    restart,
    writes,
    waitForWrites: async (count) => {
      await vi.waitFor(() => expect(rawWrites).toHaveLength(count));
    },
    respond: (requestId, response) => {
      const envelope: RuntimeResponseEnvelope = { protocolVersion: 5, requestId, response };
      internals.runtimeTransport.handleLine(runtime, process, JSON.stringify(envelope));
    },
    advanceSelectionEpoch: () => {
      internals.selectionEpoch += 1;
      internals.selectionEpochs.set(selection.key, selection.epoch + 1);
      internals.environmentSelections.delete(selection.key);
    }
  };
}

export function addInactiveScopePressure(raw: RawBridgeInternals, count: number, prefix: string): void {
  for (let index = 0; index < count; index += 1) {
    raw.runtimeSlot(`${prefix}-${index}`);
  }
  raw.trimInactiveScopes();
}

export function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}
