import * as vscode from "vscode";
import type { RowAxisExportPolicy, SourceCapabilities } from "../shared/protocol";
import type { ActiveSessionSnapshot, SessionCoordinator } from "./sessionCoordinator";
import { selectNativeExportOptions, type NativeExportFormat } from "./nativeViewsExportOptions";
import { captureExportSourceProtection } from "./files/safeFileExport";
import { sessionSourceFileUris } from "./sessionOrigin";

interface NativeViewsDataExportDependencies {
  readonly defaultExportUri: (snapshot: ActiveSessionSnapshot, suffix: string) => vscode.Uri;
  readonly requireTrustedWorkspace: (action: string) => Promise<boolean>;
}

interface SessionExportPin {
  readonly sessionId: string;
  readonly revision: number;
}

export function createNativeViewsDataExport(
  coordinator: SessionCoordinator,
  dependencies: NativeViewsDataExportDependencies
): (sessionId: string, revision: number) => Promise<boolean> {
  const { defaultExportUri, requireTrustedWorkspace } = dependencies;
  return (sessionId, revision) =>
    exportSessionData(coordinator, { sessionId, revision }, defaultExportUri, requireTrustedWorkspace);
}

async function exportSessionData(
  coordinator: SessionCoordinator,
  pin: SessionExportPin,
  defaultExportUri: NativeViewsDataExportDependencies["defaultExportUri"],
  requireTrustedWorkspace: NativeViewsDataExportDependencies["requireTrustedWorkspace"]
): Promise<boolean> {
  if (!vscode.workspace.isTrusted) {
    await requireTrustedWorkspace("export cleaned data");
    return false;
  }
  const initial = pinnedExportSnapshot(coordinator, pin);
  if (!initial) return false;
  const backend = initial.metadata.backend;
  const choices = [
    initial.metadata.capabilities.exportCsv
      ? {
          label: "CSV",
          description:
            backend === "r" ? "POSIXct timestamps can lose precision and time-zone information" : "Delimited text",
          format: "csv" as const
        }
      : undefined,
    initial.metadata.capabilities.exportParquet
      ? { label: "Parquet", description: "Typed columnar data", format: "parquet" as const }
      : undefined,
    initial.metadata.capabilities.exportJsonl
      ? { label: "JSON Lines", description: "One JSON object per line", format: "jsonl" as const }
      : undefined,
    initial.metadata.capabilities.exportExcel
      ? { label: "Excel Workbook", description: "Excel .xlsx spreadsheet", format: "xlsx" as const }
      : undefined,
    initial.metadata.capabilities.exportFeather
      ? {
          label: "Feather",
          description: "Arrow IPC file (.feather or .ipc)",
          format: "feather" as const
        }
      : undefined,
    initial.metadata.capabilities.exportRds
      ? {
          label: "RDS",
          description: "Native R serialized object (.rds)",
          format: "rds" as const
        }
      : undefined
  ].filter((choice): choice is NonNullable<typeof choice> => Boolean(choice));
  if (!choices.length) {
    void vscode.window.showWarningMessage("This dataframe does not support cleaned-data export.");
    return false;
  }
  let sourceProtection;
  try {
    sourceProtection = await captureExportSourceProtection(
      sessionSourceFileUris(initial.metadata.source),
      initial.sourceProtection
    );
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return false;
  }
  if (!(await requireTrustedWorkspace("export cleaned data")) || !pinnedExportSnapshot(coordinator, pin, backend))
    return false;
  const selected = await vscode.window.showQuickPick(choices, {
    title: "Export Cleaned Data",
    placeHolder: "Choose a format for all applied steps. Viewing filters and sorts are excluded."
  });
  if (!selected) return false;
  const confirmedBeforePolicy = pinnedExportSnapshot(coordinator, pin, backend);
  if (!confirmedBeforePolicy) return false;
  const rowAxisPolicy = await selectPandasRowAxisExportPolicy(confirmedBeforePolicy);
  if (confirmedBeforePolicy.metadata.backend === "pandas" && rowAxisPolicy === undefined) return false;
  const confirmedBeforeOptions = pinnedExportSnapshot(coordinator, pin, backend);
  if (!confirmedBeforeOptions) return false;
  const exportOptions = await selectNativeExportOptions(confirmedBeforeOptions, selected.format, rowAxisPolicy);
  if (!exportOptions) return false;
  const confirmedBeforeSave = pinnedExportSnapshot(coordinator, pin, backend);
  if (!confirmedBeforeSave) return false;
  if (!formatSupported(confirmedBeforeSave.metadata.capabilities, selected.format)) {
    void vscode.window.showWarningMessage("The selected export format is no longer available for this dataframe.");
    return false;
  }
  const saveFormat = exportSaveFormat(selected.format);
  const destination = await vscode.window.showSaveDialog({
    title: "Export Cleaned Data",
    defaultUri: defaultExportUri(confirmedBeforeSave, saveFormat.extension),
    filters: saveFormat.filters,
    saveLabel: "Export data"
  });
  if (!destination) return false;
  if (destination.scheme !== "file") {
    void vscode.window.showErrorMessage("Cleaned-data export currently requires a file-system destination.");
    return false;
  }
  if (!(await requireTrustedWorkspace("export cleaned data"))) return false;
  const confirmedBeforeDispatch = pinnedExportSnapshot(coordinator, pin, backend);
  if (!confirmedBeforeDispatch) return false;
  if (!formatSupported(confirmedBeforeDispatch.metadata.capabilities, selected.format)) {
    void vscode.window.showWarningMessage("The selected export format is no longer available for this dataframe.");
    return false;
  }
  if (confirmedBeforeDispatch.sourceProtection !== initial.sourceProtection) return false;
  try {
    const exported = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Exporting cleaned data…", cancellable: false },
      () => coordinator.exportData(pin.sessionId, pin.revision, destination.fsPath, exportOptions, sourceProtection)
    );
    void vscode.window.showInformationMessage(
      `Exported ${exported.shape.rows.toLocaleString()} rows × ${exported.shape.columns.toLocaleString()} columns to ${exported.path}.`
    );
    return true;
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return false;
  }
}

function formatSupported(capabilities: SourceCapabilities, format: NativeExportFormat): boolean {
  switch (format) {
    case "csv":
      return capabilities.exportCsv;
    case "parquet":
      return capabilities.exportParquet;
    case "jsonl":
      return capabilities.exportJsonl === true;
    case "xlsx":
      return capabilities.exportExcel === true;
    case "feather":
      return capabilities.exportFeather === true;
    case "rds":
      return capabilities.exportRds === true;
  }
}

function exportSaveFormat(format: NativeExportFormat): {
  readonly extension: string;
  readonly filters: Record<string, string[]>;
} {
  switch (format) {
    case "csv":
      return { extension: ".cleaned.csv", filters: { CSV: ["csv"] } };
    case "parquet":
      return { extension: ".cleaned.parquet", filters: { Parquet: ["parquet"] } };
    case "jsonl":
      return { extension: ".cleaned.jsonl", filters: { "JSON Lines": ["jsonl"] } };
    case "xlsx":
      return { extension: ".cleaned.xlsx", filters: { Excel: ["xlsx"] } };
    case "feather":
      return { extension: ".cleaned.feather", filters: { Feather: ["feather", "ipc"] } };
    case "rds":
      return { extension: ".cleaned.rds", filters: { RDS: ["rds"] } };
  }
}

async function selectPandasRowAxisExportPolicy(
  snapshot: ActiveSessionSnapshot
): Promise<RowAxisExportPolicy | undefined> {
  if (snapshot.metadata.backend !== "pandas") return undefined;
  const rowAxis = snapshot.metadata.rowAxis;
  if (!rowAxis) {
    void vscode.window.showWarningMessage("The Pandas session did not provide row-index metadata for export.");
    return undefined;
  }
  const defaultPolicy: RowAxisExportPolicy = rowAxis.kind === "positional" ? "omit" : "preserve";
  const choices = (
    [
      {
        label: "Preserve index",
        description: "Write the Pandas index to the exported file",
        policy: "preserve" as const
      },
      {
        label: "Omit index",
        description: "Export only ordinary dataframe columns",
        policy: "omit" as const
      }
    ] satisfies Array<{
      label: string;
      description: string;
      policy: RowAxisExportPolicy;
    }>
  ).sort((left, right) => Number(right.policy === defaultPolicy) - Number(left.policy === defaultPolicy));
  const selected = await vscode.window.showQuickPick(choices, {
    title: "Export Pandas Index",
    placeHolder: "Choose whether to preserve the dataframe index"
  });
  return selected?.policy;
}

function pinnedExportSnapshot(
  coordinator: SessionCoordinator,
  pin: SessionExportPin,
  expectedBackend?: ActiveSessionSnapshot["metadata"]["backend"]
): ActiveSessionSnapshot | undefined {
  const snapshot = coordinator.sessionSnapshot(pin.sessionId);
  if (!snapshot) {
    void vscode.window.showWarningMessage("The dataframe that started this export is no longer open.");
    return undefined;
  }
  if (snapshot.metadata.revision !== pin.revision) {
    void vscode.window.showWarningMessage(
      "The dataframe changed while export was open. Review the current data and try again."
    );
    return undefined;
  }
  if (snapshot.metadata.draftStep) {
    void vscode.window.showWarningMessage("Apply or discard the draft step before exporting cleaned data.");
    return undefined;
  }
  if (expectedBackend !== undefined && snapshot.metadata.backend !== expectedBackend) {
    void vscode.window.showWarningMessage(
      "The dataframe backend changed while export was open. Review the current data and try again."
    );
    return undefined;
  }
  return snapshot;
}
