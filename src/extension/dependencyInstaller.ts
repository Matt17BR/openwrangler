import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PythonEnvironment } from "./pythonEnvironment";
import type { PythonDependency } from "./pythonEnvironmentModel";
import { isFullyQualifiedPythonPath } from "./pythonPath";
import { buildPythonProcessEnvironment } from "./pythonProcessEnvironment";

const execFileAsync = promisify(execFile);

export const DEPENDENCY_PROBE_TIMEOUT_MS = 15_000;
export const DEPENDENCY_INSTALL_TIMEOUT_MS = 10 * 60_000;

export type DependencyCommandExecutor = (
  executable: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    input: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export interface DependencyHelperOptions {
  readonly helperPath: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly execute?: DependencyCommandExecutor;
}

export class DependencyInstallError extends Error {
  constructor(
    message: string,
    readonly output?: string
  ) {
    super(message);
    this.name = "DependencyInstallError";
  }
}

export async function probePythonDependencies(
  environment: PythonEnvironment,
  dependencies: readonly PythonDependency[],
  options: DependencyHelperOptions
): Promise<{ supported: boolean[] }> {
  if (!isFullyQualifiedPythonPath(environment.executable)) {
    throw new Error("Python dependency probe requires an absolute executable path.");
  }
  if (dependencies.length === 0) return { supported: [] };
  const payload = JSON.stringify({ dependencies: dependencies.map(serializeDependency) });
  const execute = options.execute ?? defaultExecute;
  const result = await execute(environment.executable, ["-I", options.helperPath, "probe"], {
    env: buildPythonProcessEnvironment(options.environment),
    input: payload,
    timeoutMs: options.timeoutMs ?? DEPENDENCY_PROBE_TIMEOUT_MS,
    signal: options.signal
  });
  const parsed = parseHelperJson(result.stdout);
  if (
    !parsed ||
    parsed.ok !== true ||
    !Array.isArray(parsed.supported) ||
    parsed.supported.length !== dependencies.length ||
    !parsed.supported.every((entry): entry is boolean => typeof entry === "boolean")
  ) {
    const detail = (typeof parsed?.message === "string" && parsed.message) || result.stderr.trim() || "invalid output";
    throw new Error(`Python dependency probe failed for ${environment.executable}: ${detail}`);
  }
  return { supported: parsed.supported };
}

export async function installPythonDependencies(
  environment: PythonEnvironment,
  dependencies: readonly PythonDependency[],
  options: DependencyHelperOptions
): Promise<void> {
  if (!isFullyQualifiedPythonPath(environment.executable)) {
    throw new Error("Python dependency install requires an absolute executable path.");
  }
  if (dependencies.length === 0) {
    throw new Error("Python dependency installation requires at least one dependency.");
  }
  const payload = JSON.stringify({ dependencies: dependencies.map(serializeDependency) });
  const execute = options.execute ?? defaultExecute;
  const result = await execute(environment.executable, ["-I", options.helperPath, "install"], {
    env: buildPythonProcessEnvironment(options.environment),
    input: payload,
    timeoutMs: options.timeoutMs ?? DEPENDENCY_INSTALL_TIMEOUT_MS,
    signal: options.signal
  });
  const parsed = parseHelperJson(result.stdout);
  if (result.exitCode === 0 && parsed?.ok === true) return;
  const message =
    (typeof parsed?.message === "string" && parsed.message) ||
    `Dependency installation with ${environment.executable} failed (exit ${result.exitCode}).`;
  const output = (typeof parsed?.output === "string" && parsed.output.trim()) || result.stderr.trim() || undefined;
  throw new DependencyInstallError(message, output);
}

function serializeDependency(dependency: PythonDependency): Record<string, unknown> {
  return {
    importModule: dependency.importModule,
    distribution: dependency.distribution,
    installSpec: dependency.installSpec,
    ...(dependency.exactVersion === undefined ? {} : { exactVersion: dependency.exactVersion }),
    ...(dependency.minimumVersion === undefined ? {} : { minimumVersion: dependency.minimumVersion }),
    ...(dependency.maximumVersionExclusive === undefined
      ? {}
      : { maximumVersionExclusive: dependency.maximumVersionExclusive })
  };
}

function parseHelperJson(stdout: string): Record<string, unknown> | undefined {
  const line = stdout
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .at(-1);
  if (!line) return undefined;
  try {
    const decoded: unknown = JSON.parse(line);
    return decoded && typeof decoded === "object" && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function defaultExecute(
  executable: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    input: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const child = execFileAsync(executable, [...args], {
      env: options.env,
      maxBuffer: 2 * 1024 * 1024,
      shell: false,
      timeout: options.timeoutMs,
      signal: options.signal,
      windowsHide: true
    });
    child.child.stdin?.end(options.input, "utf8");
    const { stdout, stderr } = await child;
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    if (error && typeof error === "object" && "stdout" in error && "stderr" in error) {
      const execError = error as { stdout?: unknown; stderr?: unknown; code?: unknown };
      const exitCode = typeof execError.code === "number" ? execError.code : 1;
      return {
        stdout: typeof execError.stdout === "string" ? execError.stdout : "",
        stderr: typeof execError.stderr === "string" ? execError.stderr : "",
        exitCode
      };
    }
    throw error;
  }
}
