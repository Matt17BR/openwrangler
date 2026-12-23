import * as vscode from "vscode";
import { isDuckDBTableSource, isReadOnlySource, type SessionMetadata } from "../shared/protocol";
import { runtimeIdentityForSessionMetadata } from "../shared/runtimeIdentity";
import type { ActiveSessionSnapshot, SessionCoordinator } from "./sessionCoordinator";
import { captureExportSourceProtection, exportFileSafely, type ExportSourceProtection } from "./files/safeFileExport";
import { sessionSourceFileUris } from "./sessionOrigin";

const RUNNABLE_INPUT_SUFFIXES = new Set([
  ".csv",
  ".tsv",
  ".parquet",
  ".jsonl",
  ".ndjson",
  ".xlsx",
  ".xls",
  ".arrow",
  ".feather"
]);

export interface NativeRunnableScriptExportDependencies {
  readonly defaultExportUri: (snapshot: ActiveSessionSnapshot, suffix: string) => vscode.Uri;
  readonly requireTrustedWorkspace: (action: string) => Promise<boolean>;
  readonly recordCode?: (snapshot: ActiveSessionSnapshot, code: string) => Promise<void> | void;
}

export function runnableScriptUnavailableReason(metadata: SessionMetadata): string | undefined {
  const source = metadata.source;
  if (source.kind !== "file") {
    return "Runnable scripts require a file source. Open a local CSV, TSV, Parquet, JSON Lines, or Excel file before exporting a runnable script.";
  }
  if (isDuckDBTableSource(source)) {
    return "Runnable scripts do not support DuckDB database tables. Open a CSV, TSV, Parquet, JSON Lines, Excel, or Arrow IPC file.";
  }
  if (isReadOnlySource(source)) {
    return "Runnable scripts are unavailable for read-only sources.";
  }
  if (source.importOptions?.lakehouse !== undefined) {
    return "Runnable scripts do not support local Delta Lake or Apache Iceberg tables.";
  }
  if (!source.path) return "Runnable scripts require a file source with a path.";
  const suffix = fileSuffix(source.path);
  if (!RUNNABLE_INPUT_SUFFIXES.has(suffix)) {
    return `Runnable scripts do not support ${suffix || "pathless"} file inputs. Supported inputs are CSV, TSV, Parquet, JSON Lines, Excel, and Arrow IPC files.`;
  }
  if (metadata.mode !== "editing") {
    return "Change this session to Editing mode before exporting a runnable script.";
  }
  if (metadata.draftStep !== undefined) {
    return "Apply or discard the current draft before exporting a runnable script.";
  }
  if (metadata.steps.length === 0) {
    return "Add a cleaning step before exporting a runnable script.";
  }
  return undefined;
}

export function createNativeViewsRunnableScriptExport(
  coordinator: SessionCoordinator,
  dependencies: NativeRunnableScriptExportDependencies
): () => Promise<boolean> {
  const { defaultExportUri, requireTrustedWorkspace, recordCode } = dependencies;
  return () => exportActiveRunnableScript(coordinator, defaultExportUri, requireTrustedWorkspace, recordCode);
}

export function runnableScriptSaveOptions(
  snapshot: ActiveSessionSnapshot,
  defaultExportUri: (snapshot: ActiveSessionSnapshot, suffix: string) => vscode.Uri
): vscode.SaveDialogOptions {
  const runtimeIdentity = runtimeIdentityForSessionMetadata(snapshot.metadata);
  if (runtimeIdentity.runtimeLanguage === "r") {
    return {
      title: "Export Runnable R Script",
      defaultUri: defaultExportUri(snapshot, ".runnable.R"),
      filters: { "R script": ["R", "r"] },
      saveLabel: "Export script"
    };
  }
  return {
    title: "Export Runnable Python Script",
    defaultUri: defaultExportUri(snapshot, ".runnable.py"),
    filters: { "Python script": ["py"] },
    saveLabel: "Export script"
  };
}

export async function exportScriptFile(
  snapshot: ActiveSessionSnapshot,
  code: string,
  destination: vscode.Uri,
  sourceProtection?: ExportSourceProtection
): Promise<void> {
  const protectedSources = sessionSourceFileUris(snapshot.metadata.source);
  const remoteSource = protectedSources.find((source) => source.scheme === "vscode-remote");
  const remoteWorkspace = vscode.workspace.workspaceFolders?.find(
    (folder) => folder.uri.scheme === "vscode-remote"
  )?.uri;
  if (remoteSource && remoteWorkspace && remoteSource.authority !== remoteWorkspace.authority) {
    throw new Error("The active source no longer belongs to the current VS Code remote workspace host.");
  }
  await exportFileSafely({
    destination,
    protectedSources,
    sourceProtection,
    contents: Buffer.from(code, "utf8"),
    remoteAuthority: remoteWorkspace?.authority ?? remoteSource?.authority
  });
}

async function exportActiveRunnableScript(
  coordinator: SessionCoordinator,
  defaultExportUri: (snapshot: ActiveSessionSnapshot, suffix: string) => vscode.Uri,
  requireTrustedWorkspace: (action: string) => Promise<boolean>,
  recordCode?: (snapshot: ActiveSessionSnapshot, code: string) => Promise<void> | void
): Promise<boolean> {
  if (!vscode.workspace.isTrusted) {
    await requireTrustedWorkspace("export a runnable script");
    return false;
  }
  const origin = coordinator.activeSession();
  if (!origin) {
    void vscode.window.showInformationMessage("Open a file in Open Wrangler before exporting a runnable script.");
    return false;
  }
  const unavailable = runnableScriptUnavailableReason(origin.metadata);
  if (unavailable) {
    void vscode.window.showWarningMessage(unavailable);
    return false;
  }

  const sessionId = origin.sessionId;
  const revision = origin.metadata.revision;
  const retainedSourceProtection = origin.sourceProtection;
  const pinnedSnapshot = (): ActiveSessionSnapshot | undefined => {
    const current = coordinator.sessionSnapshot(sessionId);
    if (!current) {
      void vscode.window.showWarningMessage("The dataframe that started this script export is no longer open.");
      return undefined;
    }
    if (current.metadata.revision !== revision) {
      void vscode.window.showWarningMessage(
        "The dataframe changed before the runnable script could be exported. Try again."
      );
      return undefined;
    }
    if (current.sourceProtection !== retainedSourceProtection) {
      void vscode.window.showWarningMessage(
        "The source changed before the runnable script could be exported. Try again."
      );
      return undefined;
    }
    return current;
  };

  let sourceProtection: ExportSourceProtection;
  try {
    sourceProtection = await captureExportSourceProtection(
      sessionSourceFileUris(origin.metadata.source),
      retainedSourceProtection
    );
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return false;
  }
  if (!(await requireTrustedWorkspace("export a runnable script"))) return false;
  if (!pinnedSnapshot()) return false;

  let generated: Awaited<ReturnType<SessionCoordinator["generateRunnableScript"]>>;
  try {
    generated = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Generating runnable script…", cancellable: false },
      () => coordinator.generateRunnableScript(sessionId, revision)
    );
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not export Open Wrangler runnable script: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
  if (generated.revision !== revision) {
    void vscode.window.showErrorMessage(
      "Could not export Open Wrangler runnable script: the runtime returned a script for a different revision."
    );
    return false;
  }

  const beforeSave = pinnedSnapshot();
  if (!beforeSave) return false;
  const destination = await vscode.window.showSaveDialog(runnableScriptSaveOptions(beforeSave, defaultExportUri));
  if (!destination) return false;
  if (!(await requireTrustedWorkspace("export a runnable script"))) return false;
  const confirmed = pinnedSnapshot();
  if (!confirmed) return false;
  try {
    await exportScriptFile(confirmed, generated.code, destination, sourceProtection);
  } catch (error) {
    void vscode.window.showErrorMessage(
      `Could not export Open Wrangler runnable script: ${error instanceof Error ? error.message : String(error)}`
    );
    return false;
  }
  try {
    await recordCode?.(confirmed, generated.code);
  } catch {
    // Recipe code tracking is best-effort workspace metadata.
  }
  const destinationLabel = destination.scheme === "file" ? destination.fsPath : destination.toString();
  void vscode.window.showInformationMessage(`Exported Open Wrangler runnable script to ${destinationLabel}.`);
  return true;
}

function fileSuffix(filePath: string): string {
  const baseName = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1);
  const dot = baseName.lastIndexOf(".");
  return dot > 0 ? baseName.slice(dot).toLowerCase() : "";
}
