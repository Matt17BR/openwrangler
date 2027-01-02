import { arch, release } from "node:os";
import * as vscode from "vscode";
import { getSetting } from "./configuration";
import type { PythonBridge } from "./pythonBridge";
import type { SessionCoordinator } from "./sessionCoordinator";

export interface SanitizedDiagnosticsInput {
  readonly extensionVersion: string;
  readonly appName: string;
  readonly editorVersion: string;
  readonly remoteName?: string;
  readonly platform: string;
  readonly osRelease: string;
  readonly architecture: string;
  readonly nodeVersion: string;
  readonly workspaceTrusted: boolean;
  readonly workspaceFolderCount: number;
  readonly defaultBackend: string;
  readonly defaultRLibrary: string;
  readonly pythonPathConfigured: boolean;
  readonly rPathConfigured: boolean;
  readonly pythonRuntime?: Readonly<{
    readonly version: string;
    readonly source: string;
    readonly running: boolean;
  }>;
  readonly activeSession?: Readonly<{
    readonly sourceKind: string;
    readonly backend: string;
    readonly rLibrary?: string;
    readonly mode: string;
    readonly totalRows: number | null;
    readonly totalColumns: number;
    readonly appliedStepCount: number;
  }>;
  readonly openSessionCount: number;
}

/**
 * Formats a privacy-safe diagnostic summary suitable for pasting into bug reports.
 * Never includes file paths, usernames, hostnames, column names, or environment values.
 */
export function formatSanitizedDiagnostics(input: SanitizedDiagnosticsInput): string {
  const lines = [
    "### Open Wrangler Diagnostics (sanitized)",
    "",
    `- **Open Wrangler:** ${input.extensionVersion}`,
    `- **Editor:** ${input.appName} ${input.editorVersion} (${input.remoteName ? `remote: ${input.remoteName}` : "local"})`,
    `- **OS:** ${input.platform} ${input.osRelease} (${input.architecture})`,
    `- **Node:** ${input.nodeVersion}`,
    `- **Workspace:** ${input.workspaceTrusted ? "trusted" : "untrusted"}, ${input.workspaceFolderCount} folder(s)`,
    `- **Configured engine defaults:** backend=${input.defaultBackend}, rLibrary=${input.defaultRLibrary}, pythonPath=${input.pythonPathConfigured ? "configured (redacted)" : "auto"}, rPath=${input.rPathConfigured ? "configured (redacted)" : "auto"}`,
    input.pythonRuntime
      ? `- **Active Python runtime:** ${input.pythonRuntime.version} (source: ${input.pythonRuntime.source}, running: ${input.pythonRuntime.running ? "yes" : "no"})`
      : "- **Active Python runtime:** not started",
    `- **Open sessions:** ${input.openSessionCount}`
  ];

  if (input.activeSession) {
    const engine = input.activeSession.rLibrary
      ? `${input.activeSession.backend} (${input.activeSession.rLibrary})`
      : input.activeSession.backend;
    const rowLabel = input.activeSession.totalRows === null ? "unknown" : String(input.activeSession.totalRows);
    lines.push(
      `- **Active session:** kind=${input.activeSession.sourceKind}, engine=${engine}, mode=${input.activeSession.mode}, shape=${rowLabel}x${input.activeSession.totalColumns}, appliedSteps=${input.activeSession.appliedStepCount}`
    );
  } else {
    lines.push("- **Active session:** none");
  }

  return `${lines.join("\n")}\n`;
}

/** Collects redacted runtime and editor metadata without leaking local paths or user data. */
export function collectSanitizedDiagnostics(
  context: Pick<vscode.ExtensionContext, "extension">,
  bridge: Pick<PythonBridge, "runtimeEnvironment" | "runtimeRunning">,
  coordinator?: Pick<SessionCoordinator, "activeSession" | "diagnostics">
): string {
  const pkg = context.extension?.packageJSON as { version?: unknown } | undefined;
  const extensionVersion = typeof pkg?.version === "string" ? pkg.version : "unknown";
  const runtimeEnv = bridge.runtimeEnvironment?.();
  const active = coordinator?.activeSession();
  const coordinatorDiagnostics = coordinator?.diagnostics();
  const pythonPath = getSetting<string>("pythonPath", "").trim();
  const rPath = getSetting<string>("rscriptPath", "").trim();

  return formatSanitizedDiagnostics({
    extensionVersion,
    appName: vscode.env.appName ?? "VS Code",
    editorVersion: vscode.version ?? "unknown",
    remoteName: vscode.env.remoteName || undefined,
    platform: process.platform,
    osRelease: release(),
    architecture: arch(),
    nodeVersion: process.versions.node,
    workspaceTrusted: Boolean(vscode.workspace.isTrusted),
    workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
    defaultBackend: getSetting<string>("defaultBackend", "auto"),
    defaultRLibrary: getSetting<string>("defaultRLibrary", "base"),
    pythonPathConfigured: pythonPath.length > 0,
    rPathConfigured: rPath.length > 0,
    pythonRuntime: runtimeEnv
      ? {
          version: runtimeEnv.version,
          source: runtimeEnv.source,
          running: Boolean(bridge.runtimeRunning)
        }
      : undefined,
    activeSession: active
      ? {
          sourceKind: active.metadata.source.kind,
          backend: active.metadata.backend,
          rLibrary: active.metadata.rLibrary,
          mode: active.metadata.mode,
          totalRows: active.metadata.shape.rows,
          totalColumns: active.metadata.shape.columns,
          appliedStepCount: active.metadata.steps.length
        }
      : undefined,
    openSessionCount: coordinatorDiagnostics?.sessions.length ?? 0
  });
}
